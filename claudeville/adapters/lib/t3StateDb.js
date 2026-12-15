const fs = require('fs');
const os = require('os');
const path = require('path');
const { hobotnicaHomeDir, loadNodeSqlite, noteReadFailure, readFailures, trimCache } = require('../shared');

const T3_QUERY_CACHE_MAX = 128;
const T3_WAL_REQUERY_MS = 2_000;
const T3_DISCOVERY_CACHE_MAX = 16;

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
      const connection = new sqlite.DatabaseSync(dbPath, { readOnly: true });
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
        } else {
          for (const entry of db.glmDiscovery.values()) {
            for (const id of changes) entry.dirty.add(id);
            if (entry.dirty.size > 512) db.glmDiscovery.clear();
          }
          if (db.nativeIndex) updateNativeIndex(db, changes);
        }
        db.entries = new Map();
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
  }, fallback, false, now);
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

// Reduced mirrors may only contain projections. In that case count changes
// independently of rowid growth, and use explicit clocks for in-place edits.
// No identifiable changed row means the write could be a rewrite or delete.
function projectionRowChanges(db, schema) {
  const previous = db.marks;
  const marks = new Map();
  const dirty = new Set();
  let rebuild = !previous;
  for (const [table, columns] of schema.columns) {
    if (!table.startsWith('orchestration_v2_projection_') || !columns.has('thread_id')) continue;
    const clock = columns.has('updated_at') ? 'updated_at' : columns.has('sequence') ? 'sequence' : null;
    const mark = db.prepare(`SELECT (SELECT COUNT(*) FROM ${table}) AS n, COALESCE(MAX(rowid), 0) AS rid
      FROM ${table}`).get();
    const old = previous?.get(table);
    marks.set(table, mark);
    if (clock) {
      mark.time = db.prepare(`SELECT MAX(${clock}) AS t FROM ${table}`).get().t;
      mark.atMax = mark.time == null ? 0 : db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${clock} = ?`).get(mark.time).c;
    }
    if (!old || rebuild) continue;
    const added = db.prepare(`SELECT thread_id FROM ${table} WHERE rowid > ? LIMIT 513`).all(old.rid);
    if (mark.rid < old.rid || added.length > 512 || added.length !== mark.n - old.n) rebuild = true;
    for (const row of added) dirty.add(row.thread_id);
    if (!clock) {
      // Clockless projection tables (runs, run_attempts, provider_turns) can be
      // updated in place while another table writes; rebuild safely when populated.
      if (mark.n > 0) rebuild = true;
      continue;
    }
    if (mark.time === old.time) {
      if (mark.time != null && mark.atMax !== old.atMax) {
        const tied = db.prepare(`SELECT DISTINCT thread_id FROM ${table} WHERE ${clock} = ? LIMIT 513`).all(mark.time);
        if (tied.length > 512) rebuild = true;
        else for (const row of tied) dirty.add(row.thread_id);
      }
      continue;
    }
    if (mark.time == null || (old.time != null && mark.time < old.time)) {
      rebuild = true;
      continue;
    }
    const updated = old.time == null
      ? db.prepare(`SELECT DISTINCT thread_id FROM ${table} WHERE ${clock} IS NOT NULL LIMIT 513`).all()
      : db.prepare(`SELECT DISTINCT thread_id FROM ${table} WHERE ${clock} > ? LIMIT 513`).all(old.time);
    if (updated.length > 512) {
      rebuild = true;
      continue;
    }
    for (const row of updated) dirty.add(row.thread_id);
  }
  db.marks = marks;
  return !rebuild && dirty.size && dirty.size <= 512 ? dirty : null;
}

// Only consume events already applied to projections. A gap, prune, reset or
// unexplained write invalidates the projection instead of retaining stale rows.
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
  db.sequence = sequence;
  if (previous == null || sequence <= previous || sequence - previous > 512) return null;
  const rows = db.prepare(`SELECT sequence, ${unified ? 'stream_id AS threadId, aggregate_kind AS kind' : "thread_id AS threadId, 'thread' AS kind"}
    FROM ${table} WHERE sequence > ? AND sequence <= ?`).all(previous, sequence);
  if (rows.length !== sequence - previous || rows.some(row => !row.threadId || row.kind !== 'thread')) return null;
  return new Set(rows.map(row => row.threadId));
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
  t3StateDbExists,
  t3StateDbPath,
  t3UserDataDir,
};
