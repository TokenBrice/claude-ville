const fs = require('fs');
const os = require('os');
const path = require('path');
const { hobotnicaHomeDir, loadNodeSqlite, noteReadFailure, readFailures, trimCache } = require('../shared');

const T3_QUERY_CACHE_MAX = 128;
const T3_WAL_REQUERY_MS = 2_000;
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

function stateDbWatchPaths() {
  return resolveSourceDbPaths().filter(dbPathExists).flatMap(dbPath =>
    [dbPath, dbPath + '-wal'].map(file => ({
      // A shared transcript change refreshes all consumers while preserving
      // each adapter's directory and append caches.
      type: 'file', path: file, scope: 'discovery', kind: 'transcript', probe: true,
      providers: ['claude', 'codex', 'zai', 'antigravity', 'grok'],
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
function createSqliteReader(dbPath, walFloor = 0) {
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
      const connection = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 250 });
      // Node 22.13 accepts the options object but predates the timeout option.
      connection.exec('PRAGMA busy_timeout = 250');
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
    current.dataVersion = current.prepare('PRAGMA data_version').get().data_version;
    const version = current.prepare('PRAGMA schema_version').get().schema_version;
    if (current.version != null && version !== current.version) {
      close();
      return sync(reportFailure, now);
    }
    Object.assign(current, { main, wal, version, at: time, revision: current.revision + 1 });
    return current;
  }
  return { sync, close };
}

const _readers = new Map();

function clearT3Cache() {
  for (const reader of _readers.values()) reader.close();
  _readers.clear();
}

function withStateDb(dbPath, fn, fallback, reportFailure = false, now = Date.now) {
  let reader = _readers.get(dbPath);
  if (!reader) {
    if (_readers.size >= 8) {
      const oldest = _readers.keys().next().value;
      _readers.get(oldest).close();
      _readers.delete(oldest);
    }
    reader = createSqliteReader(dbPath, T3_WAL_REQUERY_MS);
    _readers.set(dbPath, reader);
  }
  try {
    const db = reader.sync(reportFailure, now);
    if (!db) return fallback;
    if (!db.loaded) db.connection.exec('PRAGMA temp_store = MEMORY');
    if (db.loaded !== db.revision) {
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
        if (!changes || changes.size) db.entries = new Map();
        db.loaded = db.revision;
      });
    }
    return fn(db, db.schema);
  } catch (error) {
    reader.close();
    if (reportFailure) noteReadFailure(error, dbPath);
    return fallback;
  }
}

function cachedStateQuery(dbPath, cacheKey, compute, fallback, now = Date.now) {
  return withStateDb(dbPath, (db, schema) => {
    const value = db.entries.has(cacheKey)
      ? db.entries.get(cacheKey)
      : db.snapshot(() => compute(scopeLineage(db, schema, cacheKey), schema));
    db.entries.delete(cacheKey);
    db.entries.set(cacheKey, value);
    trimCache(db.entries, T3_QUERY_CACHE_MAX);
    return value;
  }, fallback, cacheKey.startsWith('acpGlmDetail:'), now);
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
  return previous && !unexplainedDeletion && dirty.size && dirty.size <= 512 ? dirty : null;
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

function readCachedAcpGlmDiscoveryRecordsForPath(dbPath, query, { cutoffMs = null, keepNativeIds = [] } = {}) {
  const failuresBefore = readFailures.count;
  return withStateDb(dbPath, (db, schema) => {
    if (readFailures.count !== failuresBefore) return [];
    const key = JSON.stringify(keepNativeIds);
    const cached = db.glmDiscovery.get(key);
    const reuse = cached && (cached.cutoffMs === null || (cutoffMs !== null && cutoffMs >= cached.cutoffMs));
    if (reuse && !cached.dirty.size) return cached.records;
    const dirty = reuse ? cached.dirty : null;
    if (dirty) {
      for (const record of cached.records) {
        if (dirty.has(record.parentThreadId)) dirty.add(record.threadId);
      }
    }
    const fresh = db.snapshot(() => query(db, schema, { cutoffMs, keepNativeIds, dirty }));
    let records = fresh;
    if (reuse) {
      const next = new Map(cached.records.map(record => [record.threadId, record]));
      for (const record of fresh) next.set(record.threadId, record);
      const retained = new Set(fresh.map(record => record.threadId));
      for (const id of dirty) if (!retained.has(id)) next.delete(id);
      records = [...next.values()];
    }
    db.glmDiscovery.set(key, { cutoffMs, records, dirty: new Set() });
    trimCache(db.glmDiscovery, T3_DISCOVERY_CACHE_MAX);
    return records;
  }, [], true);
}

module.exports = {
  cachedStateQuery,
  createSqliteReader,
  clearT3Cache,
  hobotnicaStateDbPath,
  hobotnicaUserDataDir,
  readCachedAcpGlmDiscoveryRecordsForPath,
  resolveSourceDbPaths,
  stateDbWatchPaths,
  t3StateDbExists,
  t3StateDbPath,
  t3UserDataDir,
};
