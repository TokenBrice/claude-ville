const fs = require('fs');
const os = require('os');
const path = require('path');
const { hobotnicaHomeDir, loadNodeSqlite, noteReadFailure, readFailures, trimCache } = require('../shared');

const T3_QUERY_FAILED = Symbol('T3_QUERY_FAILED');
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
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch (error) {
    if (failurePath) noteReadFailure(error, failurePath);
    return null;
  }
}

const _cachesByPath = new Map();

function clearT3Cache() {
  _cachesByPath.clear();
}

function syncCacheForPath(dbPath, reportFailure = false, now = Date.now) {
  const failurePath = reportFailure ? dbPath : null;
  const main = statPart(dbPath, failurePath);
  if (!main) {
    _cachesByPath.delete(dbPath);
    return null;
  }
  const wal = statPart(`${dbPath}-wal`, failurePath);
  const cached = _cachesByPath.get(dbPath);
  if (cached?.main === main && cached.wal === wal) return cached;

  const walQueriedAt = now();
  const elapsed = cached ? walQueriedAt - cached.walQueriedAt : Infinity;
  if (cached?.main === main && elapsed >= 0 && elapsed < T3_WAL_REQUERY_MS) {
    return cached;
  }
  const cache = { main, wal, walQueriedAt, entries: new Map(), schema: null, glmDiscovery: new Map() };
  _cachesByPath.set(dbPath, cache);
  return cache;
}

function withStateDb(dbPath, fn, fallback = null, reportFailure = false) {
  const sqlite = loadNodeSqlite();
  if (!sqlite?.DatabaseSync || (!reportFailure && !dbPathExists(dbPath))) return fallback;
  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    return fn(db);
  } catch (error) {
    // A missing, corrupt, or incompatible mirror must not disrupt other sources.
    if (reportFailure) noteReadFailure(error, dbPath);
    return fallback;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function cachedStateQuery(dbPath, cacheKey, compute, fallback, now = Date.now) {
  const cache = syncCacheForPath(dbPath, false, now);
  if (!cache) return fallback;
  if (cache.entries.has(cacheKey)) {
    const value = cache.entries.get(cacheKey);
    cache.entries.delete(cacheKey);
    cache.entries.set(cacheKey, value);
    return value;
  }
  const value = withStateDb(dbPath, db => {
    const schema = readSchemaInfo(db, cache);
    return compute(db, schema);
  }, T3_QUERY_FAILED);
  if (value === T3_QUERY_FAILED) return fallback;
  cache.entries.set(cacheKey, value);
  trimCache(cache.entries, T3_QUERY_CACHE_MAX);
  return value;
}

function readSchemaInfo(db, cache) {
  if (cache?.schema) return cache.schema;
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
  ];
  for (const tbl of interesting) {
    if (!tables.has(tbl)) continue;
    const cols = new Set();
    for (const info of db.prepare(`PRAGMA table_info(${tbl})`).all()) {
      if (typeof info?.name === 'string') cols.add(info.name);
    }
    columns.set(tbl, cols);
  }
  const schema = { tables, columns };
  if (cache) cache.schema = schema;
  return schema;
}

function readCachedAcpGlmDiscoveryRecordsForPath(dbPath, queryT3AcpGlmRecords, { cutoffMs = null, keepNativeIds = [] } = {}) {
  const failuresBefore = readFailures.count;
  const cache = syncCacheForPath(dbPath, true);
  if (!cache || readFailures.count !== failuresBefore) return [];
  const keepKey = JSON.stringify(keepNativeIds);
  const cached = cache.glmDiscovery.get(keepKey);
  if (cached && (cached.cutoffMs === null || (cutoffMs !== null && cutoffMs >= cached.cutoffMs))) {
    return cached.records;
  }
  const value = withStateDb(dbPath, db => {
    const schema = readSchemaInfo(db, cache);
    return queryT3AcpGlmRecords(db, schema, {
      cutoffMs,
      keepNativeIds,
      includeArchived: false,
      detailTarget: null,
    });
  }, T3_QUERY_FAILED, true);
  if (value === T3_QUERY_FAILED) return [];
  if (cache.glmDiscovery.size >= T3_DISCOVERY_CACHE_MAX) {
    cache.glmDiscovery.delete(cache.glmDiscovery.keys().next().value);
  }
  cache.glmDiscovery.set(keepKey, { cutoffMs, records: value });
  return value;
}

module.exports = {
  cachedStateQuery,
  clearT3Cache,
  hobotnicaStateDbPath,
  hobotnicaUserDataDir,
  readCachedAcpGlmDiscoveryRecordsForPath,
  resolveSourceDbPaths,
  t3StateDbExists,
  t3StateDbPath,
  t3UserDataDir,
};
