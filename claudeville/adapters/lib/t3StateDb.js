const fs = require('fs');
const os = require('os');
const path = require('path');
const { hobotnicaHomeDir, loadNodeSqlite, noteReadFailure, readFailures, trimCache } = require('../shared');
const { T3_STATE_PROVIDERS } = require('./providerIdentity');

const T3_QUERY_CACHE_MAX = 1_024;
const T3_WAL_REQUERY_MS = 2_000;
// These reads run on the server's main thread: give up on a locked database
// quickly, then leave it alone for a while and serve what was last read.
const T3_BUSY_TIMEOUT_MS = 40;
const T3_BUSY_BACKOFF_MIN_MS = 1_000;
const T3_BUSY_BACKOFF_MAX_MS = 15_000;
const T3_DISCOVERY_CACHE_MAX = 16;
const T3_MIRROR_ROW_LIMIT = 50_000;

function t3UserDataDir() {
  return path.join(os.homedir(), '.t3', 'userdata');
}

function t3StateDbPath() {
  return path.join(t3UserDataDir(), 'statev2.sqlite');
}

function hobotnicaUserDataDir() {
  return path.join(hobotnicaHomeDir(), 'userdata');
}

function hobotnicaStateDbPath() {
  return path.join(hobotnicaUserDataDir(), 'statev2.sqlite');
}

function resolveSourceDbPaths(source = 'all') {
  if (source === 't3') return [t3StateDbPath()];
  if (source === 'hobotnica') return [hobotnicaStateDbPath()];
  // Order T3 before Hobotnica so when callers merge maps by key, Hobotnica wins on overlap.
  return [...new Set([t3StateDbPath(), hobotnicaStateDbPath()])];
}

// A running orchestrator appends to its WAL many times a second, faster than
// T3_WAL_REQUERY_MS lets a reader look. `probeOnly` keeps these files away from
// `fs.watch`; `pollStateDbChanges` reports their changes instead.
function stateDbWatchPaths() {
  return resolveSourceDbPaths().filter(dbPathExists).flatMap(dbPath =>
    [dbPath, dbPath + '-wal'].map(file => ({
      // A shared transcript change refreshes all consumers while preserving
      // each adapter's directory and append caches.
      type: 'file', path: file, scope: 'discovery', kind: 'transcript', probe: true, probeOnly: true,
      providers: [...T3_STATE_PROVIDERS],
    })));
}

function dbPathExists(dbPath) {
  try {
    return fs.existsSync(dbPath);
  } catch {
    return false;
  }
}

function t3StateDbExists(source = 'all', { reportFailure = false } = {}) {
  return resolveSourceDbPaths(source).some(dbPath => reportFailure ? Boolean(statPart(dbPath, dbPath)) : dbPathExists(dbPath));
}

function statPart(filePath, failurePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return stat;
  } catch (error) {
    if (failurePath) noteReadFailure(error, failurePath);
    return null;
  }
}

function sameVersion(left, right) {
  return left === right || (left && right && left.dev === right.dev && left.ino === right.ino
    && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs);
}

function resetFile(before, after) {
  return before && (!after || before.dev !== after.dev || before.ino !== after.ino
    || after.size < before.size || after.mtimeMs < before.mtimeMs);
}

// One read-only handle and statement pool per file. Never keep a transaction
// open between polls (that would pin the writer's WAL).
function createSqliteReader(dbPath, walFloor = 0, busyTimeoutMs = 250) {
  let current;
  function close() {
    try { current?.connection.close(); } catch { /* already closed */ }
    current = null;
  }
  function sync(reportFailure = false, now = Date.now) {
    const main = statPart(dbPath, reportFailure && dbPath);
    const wal = main && statPart(dbPath + '-wal', reportFailure && dbPath);
    if (!main || resetFile(current?.main, main) || resetFile(current?.wal, wal)) close();
    if (!main) return null;
    const time = now();
    if (current && sameVersion(current.main, main)) {
      const elapsed = time - current.at;
      if (elapsed >= 0 && elapsed < walFloor) return current;
      if (sameVersion(current.wal, wal)
        && current.prepare('PRAGMA data_version').get().data_version === current.dataVersion) return current;
    }
    const sqlite = loadNodeSqlite();
    if (!sqlite?.DatabaseSync) return null;
    if (!current) {
      const connection = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: busyTimeoutMs });
      // Node 22.13 accepts the options object but predates the timeout option.
      connection.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      const statements = new Map();
      current = {
        connection, revision: 0,
        prepare(sql) {
          if (!statements.has(sql)) {
            statements.set(sql, connection.prepare(sql));
            trimCache(statements, 64);
          }
          return statements.get(sql);
        },
        snapshot(read) {
          connection.exec('BEGIN');
          try {
            const result = read();
            connection.exec('COMMIT');
            return result;
          } catch (error) {
            try { connection.exec('ROLLBACK'); } catch { /* closing on error */ }
            throw error;
          }
        },
      };
    }
    // Commit both versions together: a lock between the two reads must not make
    // the next sync believe that this change was already seen.
    const dataVersion = current.prepare('PRAGMA data_version').get().data_version;
    const version = current.prepare('PRAGMA schema_version').get().schema_version;
    if (current.version != null && version !== current.version) {
      close();
      return sync(reportFailure, now);
    }
    Object.assign(current, { main, wal, dataVersion, version, at: time, revision: current.revision + 1 });
    return current;
  }
  return { sync, close, peek: () => current };
}

const _readers = new Map(); // dbPath → { reader, failures, retryAt, goodAt, error }

function clearT3Cache() {
  for (const { reader } of _readers.values()) reader.close();
  _readers.clear();
}

// Node reports the SQLite result code in `errcode`, extended codes included.
function isBusyError(error) {
  return error?.code === 'SQLITE_BUSY' || (Number(error?.errcode) & 0xff) === 5;
}

function stateDbReader(dbPath) {
  let entry = _readers.get(dbPath);
  if (!entry) {
    if (_readers.size >= 8) {
      const oldest = _readers.keys().next().value;
      _readers.get(oldest).reader.close();
      _readers.delete(oldest);
    }
    const reader = createSqliteReader(dbPath, T3_WAL_REQUERY_MS, T3_BUSY_TIMEOUT_MS);
    entry = { reader, failures: 0, retryAt: 0, goodAt: 0, error: null };
    _readers.set(dbPath, entry);
  }
  return entry;
}

function backingOff(entry, time) {
  const wait = entry.retryAt - time;
  // A longer wait than the maximum means the clock jumped backward.
  return wait > 0 && wait <= T3_BUSY_BACKOFF_MAX_MS;
}

function loadStateDb(db) {
  if (!db.loaded) db.connection.exec('PRAGMA temp_store = MEMORY');
  const { sequence, hasCursor, marks } = db;
  try {
    db.snapshot(() => {
      const schema = db.schema ??= readSchemaInfo(db);
      const changes = projectionChanges(db, schema);
      if (!changes) {
        db.glmDiscovery = new Map();
        db.nativeIndex = false;
      } else if (changes.size) {
        for (const [key, entry] of db.glmDiscovery) {
          if (entry.dirty.size > 512) db.glmDiscovery.delete(key);
          else for (const id of changes) entry.dirty.add(id);
        }
        if (db.nativeIndex) updateNativeIndex(db, changes);
      }
      if (!changes || changes.size) {
        if (db.entries?.size) db.previousEntries = db.entries;
        db.entries = new Map();
      }
      db.loaded = db.revision;
    });
  } catch (error) {
    // The connection can outlive this failure. Rewind the watermarks so the
    // next load sees the same changes again.
    Object.assign(db, { sequence, hasCursor, marks });
    throw error;
  }
}

/**
 * Run `fn` on the loaded database. `fallback` answers for a database that does
 * not exist, `unavailable` for one that could not be read. A lock keeps the
 * connection and its caches, enters exponential busy backoff
 * (`T3_BUSY_BACKOFF_MIN_MS`..`T3_BUSY_BACKOFF_MAX_MS`), and `lastGood(db)`
 * answers from them (`undefined` -> `unavailable` on a cold lock) until the
 * backoff expires or `resetT3ColdBusyBackoff()` clears a cold backoff on a
 * forced refresh.
 */
function withStateDb(dbPath, fn, {
  fallback, unavailable = fallback, lastGood = () => undefined, reportFailure = false, now = Date.now,
}) {
  const entry = stateDbReader(dbPath);
  const serveLastGood = (error, value) => {
    const age = now() - entry.goodAt;
    if (reportFailure && (value === undefined || age < 0 || age > T3_BUSY_BACKOFF_MAX_MS)) {
      noteReadFailure(error, dbPath);
    }
    return value === undefined ? unavailable : value;
  };
  const cachedValue = () => {
    const db = entry.reader.peek();
    return db?.loaded ? lastGood(db) : undefined;
  };
  if (backingOff(entry, now()) && dbPathExists(dbPath)) return serveLastGood(entry.error, cachedValue());
  try {
    const db = entry.reader.sync(reportFailure, now);
    if (!db) return stateDbUnreadable(dbPath) ? unavailable : fallback;
    if (db.loaded !== db.revision) loadStateDb(db);
    const value = fn(db, db.schema);
    Object.assign(entry, { failures: 0, retryAt: 0, goodAt: now(), error: null });
    return value;
  } catch (error) {
    if (isBusyError(error)) {
      const value = cachedValue();
      const backoff = Math.min(T3_BUSY_BACKOFF_MAX_MS, T3_BUSY_BACKOFF_MIN_MS * 2 ** entry.failures);
      Object.assign(entry, { failures: entry.failures + 1, retryAt: now() + backoff, error });
      return serveLastGood(error, value);
    }
    entry.reader.close();
    if (reportFailure) noteReadFailure(error, dbPath);
    return unavailable;
  }
}

// A missing database is an answer. One that exists but cannot be examined is not.
function stateDbUnreadable(dbPath) {
  try {
    fs.statSync(dbPath);
    return false;
  } catch (error) {
    return !['ENOENT', 'ENOTDIR'].includes(error.code);
  }
}

function cachedStateQuery(dbPath, cacheKey, compute, fallback, now = Date.now, unavailable = fallback) {
  return withStateDb(dbPath, (db, schema) => {
    const value = db.entries.has(cacheKey)
      ? db.entries.get(cacheKey)
      : db.snapshot(() => compute(scopeLineage(db, schema, cacheKey), schema));
    db.entries.delete(cacheKey);
    db.entries.set(cacheKey, value);
    trimCache(db.entries, T3_QUERY_CACHE_MAX);
    return value;
  }, {
    fallback, unavailable, now,
    // Root-state queries depend on the exact batch subset and can change across
    // revisions (e.g. a reopened thread); never serve a stale previous-revision
    // rootState entry that could falsely expire a live resident.
    lastGood: db => (db.entries.has(cacheKey)
      ? db.entries.get(cacheKey)
      : (cacheKey.startsWith('rootState:') ? undefined : db.previousEntries?.get(cacheKey))),
    reportFailure: cacheKey.startsWith('acpGlmDetail:'),
  });
}

const _probes = new Map(); // dbPath → { main, wal, owed }

/**
 * State databases that changed since the previous call. Call it every
 * T3_WAL_REQUERY_MS. A change that readers cannot see yet, because of the WAL
 * floor or a lock, is reported again once they can.
 */
function pollStateDbChanges(now = Date.now) {
  const changed = [];
  for (const dbPath of resolveSourceDbPaths()) {
    const main = statPart(dbPath);
    const wal = main && statPart(dbPath + '-wal');
    const seen = _probes.get(dbPath);
    const pending = seen && (seen.owed || !sameVersion(seen.main, main) || !sameVersion(seen.wal, wal));
    const time = now();
    const entry = _readers.get(dbPath);
    const locked = Boolean(main && entry && backingOff(entry, time));
    const db = entry?.reader.peek();
    const elapsed = db ? time - db.at : -1;
    const behind = db && !(sameVersion(db.main, main) && sameVersion(db.wal, wal));
    if (pending && !locked) changed.push({ path: dbPath, providers: T3_STATE_PROVIDERS });
    _probes.set(dbPath, {
      main, wal, owed: Boolean(locked || (pending && behind && elapsed >= 0 && elapsed < T3_WAL_REQUERY_MS)),
    });
    trimCache(_probes, 8);
  }
  return changed;
}

function readSchemaInfo(db) {
  const tables = new Set();
  const columns = new Map();
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  for (const row of rows) {
    if (typeof row?.name === 'string') tables.add(row.name);
  }
  const interesting = [
    'orchestration_v2_projection_threads',
    'orchestration_v2_projection_runs',
    'orchestration_v2_projection_run_attempts',
    'orchestration_v2_projection_provider_threads',
    'orchestration_v2_projection_provider_turns',
    'orchestration_v2_projection_turn_items',
    'orchestration_v2_projection_messages',
    'projection_projects',
    'projects',
    'orchestration_events',
    'orchestration_v2_events',
    'orchestration_v2_projection_metadata',
  ];
  for (const tbl of interesting) {
    if (!tables.has(tbl)) continue;
    const cols = new Set();
    for (const info of db.prepare(`PRAGMA table_info(${tbl})`).all()) {
      if (typeof info?.name === 'string') cols.add(info.name);
    }
    columns.set(tbl, cols);
  }
  return { tables, columns };
}

// Mirrors without an applied cursor need individual row clocks:
// a writer can edit an older thread while another advances the table maximum.
function projectionRowChanges(db, schema, journal) {
  const previous = db.marks;
  const marks = new Map();
  const dirty = new Set(journal);
  let unexplainedDeletion = false;
  db.marks = null;
  const clocks = new Map();
  let remaining = T3_MIRROR_ROW_LIMIT;
  for (const [table, columns] of schema.columns) {
    if (!table.startsWith('orchestration_v2_projection_') || !columns.has('thread_id')) continue;
    const clock = columns.has('updated_at') ? 'updated_at' : columns.has('sequence') ? 'sequence' : null;
    if (!clock) {
      // An edit to an unclocked row cannot be located. Avoid collecting
      // clocks for other tables when a full refresh is already necessary.
      if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) return null;
      continue;
    }
    clocks.set(table, clock);
  }
  if (clocks.size === 0) return null;
  for (const [table, clock] of clocks) {
    // Keep the fallback bounded on large exports.
    remaining -= db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    if (remaining < 0) return null;
    const old = previous?.get(table);
    const rows = new Map();
    for (const row of db.prepare(`SELECT rowid AS rid, thread_id, ${clock} AS stamp FROM ${table}`).iterate()) {
      rows.set(row.rid, row);
      const before = old?.get(row.rid);
      if (!before || before.stamp !== row.stamp || before.thread_id !== row.thread_id) {
        dirty.add(row.thread_id);
        if (before) dirty.add(before.thread_id);
      }
    }
    if (old) {
      for (const [rid, row] of old) {
        if (rows.get(rid)?.thread_id === row.thread_id) continue;
        dirty.add(row.thread_id);
        if (journal && table === 'orchestration_v2_projection_threads' && !journal.has(row.thread_id)) {
          unexplainedDeletion = true;
        }
      }
    }
    marks.set(table, rows);
  }
  db.marks = marks;
  return previous && !unexplainedDeletion && dirty.size <= 512 ? dirty : null;
}

// Sequence numbers are shared with other streams. Only the applied upper
// bound and the actual changed threads matter, regardless of gaps.
function projectionChanges(db, schema) {
  const events = schema.columns.get('orchestration_events');
  const legacy = schema.columns.get('orchestration_v2_events');
  const metadata = schema.columns.get('orchestration_v2_projection_metadata');
  const unified = events?.has('sequence') && events.has('stream_id') && events.has('aggregate_kind');
  if (!unified && !(legacy?.has('sequence') && legacy.has('thread_id'))) return projectionRowChanges(db, schema);
  const table = unified ? 'orchestration_events' : 'orchestration_v2_events';
  const previous = db.sequence;
  const applied = metadata?.has('projection_name') && metadata.has('last_sequence')
    ? db.prepare("SELECT last_sequence AS seq FROM orchestration_v2_projection_metadata WHERE projection_name = 'thread-projections'").get()
    : null;
  const sequence = applied?.seq ?? db.prepare(`SELECT MAX(sequence) AS seq FROM ${table}`).get().seq;
  const hasCursor = applied?.seq != null;
  // A newly published cursor can match the journal head while applying delayed writes.
  let rebuild = db.hasCursor !== hasCursor || previous == null || sequence == null || sequence < previous;
  db.hasCursor = hasCursor;
  db.sequence = sequence;
  const journal = new Set();
  if (!rebuild && sequence > previous) {
    const rows = db.prepare(`SELECT DISTINCT ${unified ? 'stream_id, aggregate_kind' : 'thread_id AS stream_id'}
      FROM ${table} WHERE sequence > ? AND sequence <= ?
      ${unified ? "AND aggregate_kind IN ('thread', 'project')" : ''}`).all(previous, sequence);
    for (const row of rows) {
      // A project event can change the workspace root of every thread in that project.
      if (row.aggregate_kind === 'project' || !row.stream_id) rebuild = true;
      else journal.add(row.stream_id);
    }
  }
  // Journal writes can precede projection writes. Keep the row baseline current
  // even on a full rebuild, so the next poll can still refresh incrementally.
  if (hasCursor) {
    db.marks = null;
    return rebuild ? null : journal;
  }
  const changes = projectionRowChanges(db, schema, journal);
  return rebuild ? null : changes;
}

// The mirror indexes attempts by thread but native ids are buried in JSON.
// This connection-local, in-memory index never writes the provider database
// and avoids transferring the entire attempt history into JavaScript.
function updateNativeIndex(db, changes) {
  const args = changes ? [JSON.stringify([...changes])] : [];
  if (!changes) {
    db.connection.exec(`
      CREATE TEMP TABLE IF NOT EXISTS cv_native (
        thread_id TEXT, native TEXT, PRIMARY KEY(thread_id, native)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS temp.cv_native_ids ON cv_native(native);
      DELETE FROM temp.cv_native;
    `);
  } else {
    db.prepare('DELETE FROM temp.cv_native WHERE thread_id IN (SELECT value FROM json_each(?))').run(...args);
  }
  db.prepare(`INSERT OR IGNORE INTO temp.cv_native
    SELECT thread_id, lower(json_extract(payload_json, '$.nativeThreadId'))
    FROM orchestration_v2_projection_run_attempts
    ${changes ? 'WHERE thread_id IN (SELECT value FROM json_each(?))' : ''}`).run(...args);
  db.nativeIndex = true;
}

function scopeLineage(db, schema, key) {
  const attempts = schema.columns.get('orchestration_v2_projection_run_attempts');
  if (!attempts?.has('payload_json') || !attempts.has('thread_id')) return db;
  const requested = /^(renamed|lineage|rootState):[^:]+:(\[.*\])$/.exec(key);
  const active = key === 'activeDelegates' || key.startsWith('activeRunNatives:') || requested?.[1] === 'rootState';
  if (!requested && !active) return db;
  const ids = new Set();
  if (requested) {
    if (!db.nativeIndex) updateNativeIndex(db, null);
    const rows = db.prepare(`SELECT DISTINCT thread_id FROM temp.cv_native
      WHERE native IN (SELECT value FROM json_each(?))`).all(requested[2]);
    for (const row of rows) ids.add(row.thread_id);
  }
  if (active && schema.columns.get('orchestration_v2_projection_runs')?.has('status')) {
    for (const row of db.prepare(`SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs
      WHERE status IN ('queued','preparing','starting','running','waiting')`).all()) ids.add(row.thread_id);
  }
  if ((key === 'activeDelegates' || requested?.[1] === 'lineage') && schema.columns.get('orchestration_v2_projection_threads')?.has('payload_json')) {
    for (const { parent } of db.prepare(`SELECT json_extract(payload_json, '$.lineage.parentThreadId') AS parent
      FROM orchestration_v2_projection_threads WHERE thread_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...ids]))) {
      if (parent) ids.add(parent);
    }
  }
  // Scope the existing lineage SQL with a read-only CTE. Preserve rowid for
  // its ordinal tie break and bind the ids so statement text stays constant.
  const scope = JSON.stringify([...ids]);
  return {
    prepare(sql) {
      const cte = `WITH orchestration_v2_projection_run_attempts AS (
        SELECT rowid AS rowid, * FROM main.orchestration_v2_projection_run_attempts
        WHERE thread_id IN (SELECT value FROM json_each(?))
      )`;
      const statement = db.prepare(cte + (/^\s*WITH\s/i.test(sql) ? sql.replace(/^\s*WITH\s/i, ', ') : ' ' + sql));
      return { all: (...args) => statement.all(scope, ...args) };
    },
  };
}

function isExpiredDiscoveryRecord(record, cutoffMs, keepSet) {
  if (record.isLive || cutoffMs === null) return false;
  if (record.lastActivity >= cutoffMs) return false;
  if (keepSet.size) {
    if (record.threadId && keepSet.has(String(record.threadId).toLowerCase())) return false;
    if (record.nativeId && keepSet.has(String(record.nativeId).toLowerCase())) return false;
  }
  return true;
}

function readCachedAcpGlmDiscoveryRecordsForPath(dbPath, query, { cutoffMs = null, keepNativeIds = [] } = {}) {
  const failuresBefore = readFailures.count;
  const keepSet = new Set(keepNativeIds.map(id => String(id).toLowerCase()));
  return withStateDb(dbPath, (db, schema) => {
    if (readFailures.count !== failuresBefore) return [];
    const key = JSON.stringify(keepNativeIds);
    const cached = db.glmDiscovery.get(key);
    const reuse = cached && (cached.cutoffMs === null || (cutoffMs !== null && cutoffMs >= cached.cutoffMs));
    if (reuse && !cached.dirty.size) {
      if (cutoffMs !== null && (cached.cutoffMs === null || cutoffMs > cached.cutoffMs)) {
        const retained = cached.records.filter(record => !isExpiredDiscoveryRecord(record, cutoffMs, keepSet));
        if (retained.length !== cached.records.length) {
          db.glmDiscovery.set(key, { cutoffMs, records: retained, dirty: new Set() });
          return retained;
        }
      }
      return cached.records;
    }
    const dirty = reuse ? cached.dirty : null;
    if (dirty) {
      for (const record of cached.records) {
        if (dirty.has(record.parentThreadId)) dirty.add(record.threadId);
      }
    }
    const fresh = db.snapshot(() => query(db, schema, { cutoffMs, keepNativeIds, dirty }));
    let records = fresh;
    if (reuse) {
      const next = new Map();
      for (const record of cached.records) {
        if (!isExpiredDiscoveryRecord(record, cutoffMs, keepSet)) next.set(record.threadId, record);
      }
      for (const record of fresh) next.set(record.threadId, record);
      const retained = new Set(fresh.map(record => record.threadId));
      for (const id of dirty) if (!retained.has(id)) next.delete(id);
      records = [...next.values()];
    }
    db.glmDiscovery.set(key, { cutoffMs, records, dirty: new Set() });
    trimCache(db.glmDiscovery, T3_DISCOVERY_CACHE_MAX);
    return records;
  }, {
    fallback: [],
    reportFailure: true,
    lastGood: (db) => {
      const cached = db.glmDiscovery.get(JSON.stringify(keepNativeIds));
      const covers = cached && (cached.cutoffMs === null || (cutoffMs !== null && cutoffMs >= cached.cutoffMs));
      return covers ? cached.records : undefined;
    },
  });
}

function resetT3ColdBusyBackoff() {
  for (const entry of _readers.values()) {
    if (entry.goodAt === 0) {
      entry.retryAt = 0;
      entry.failures = 0;
      entry.error = null;
    }
  }
}

module.exports = {
  T3_WAL_REQUERY_MS,
  cachedStateQuery,
  createSqliteReader,
  clearT3Cache,
  hobotnicaStateDbPath,
  hobotnicaUserDataDir,
  pollStateDbChanges,
  readCachedAcpGlmDiscoveryRecordsForPath,
  resetT3ColdBusyBackoff,
  resolveSourceDbPaths,
  stateDbWatchPaths,
  t3StateDbExists,
  t3StateDbPath,
  t3UserDataDir,
};
