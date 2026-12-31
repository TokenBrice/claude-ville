const { T3_PARENT_PREFIXES: T3_PARENT_PREFIX } = require('../shared');
const { toEpochMs } = require('../turnState');
const { normalizeChiefOfStaffScope } = require('../hobotnicaPush');
const { t3ProviderAliases } = require('./providerIdentity');
const { cachedStateQuery, hobotnicaStateDbPath, resolveSourceDbPaths } = require('./t3StateDb');

const T3_ACTIVE_RUN_STATUSES = Object.freeze([
  'queued',
  'preparing',
  'starting',
  'running',
  'waiting',
]);

function parseTs(value) {
  if (value == null) return 0;
  const ms = toEpochMs(value);
  return ms != null && ms > 0 ? ms : 0;
}

function normalizedIdsKey(ids) {
  return [...new Set(
    (Array.isArray(ids) ? ids : [])
      .map(id => String(id || '').trim().toLowerCase())
      .filter(Boolean),
  )].sort();
}

function isSubagentLineage(lineage) {
  if (!lineage || typeof lineage !== 'object') return false;
  const parentThreadId = typeof lineage.parentThreadId === 'string' ? lineage.parentThreadId.trim() : '';
  if (!parentThreadId) return false;
  const rel = typeof lineage.relationshipToParent === 'string' ? lineage.relationshipToParent.trim().toLowerCase() : '';
  return !rel || rel === 'subagent';
}

const GLM_PROVIDER_HINT_RE = /(?:^|[^a-z0-9])(?:glm|zai)(?:$|[^a-z0-9])/i;

function parentSessionIdFor(provider, nativeId) {
  if (typeof provider !== 'string' || typeof nativeId !== 'string' || !nativeId.trim()) return null;
  let prefix = T3_PARENT_PREFIX[provider];
  if (prefix === undefined && GLM_PROVIDER_HINT_RE.test(provider)) {
    prefix = 'zai-';
  }
  if (prefix === undefined) return null;
  return `${prefix}${nativeId.trim()}`;
}

function normalizeEffort(raw) {
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  if (lower === 'min') return 'minimal';
  if (lower === 'extra-high' || lower === 'extra') return 'xhigh';
  if (lower === 'med') return 'medium';
  if (['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(lower)) return lower;
  return null;
}

function normalizeProviderAliases(provider) {
  if (Array.isArray(provider)) return t3ProviderAliases(provider);
  if (typeof provider !== 'string') return [];
  const trimmed = provider.trim();
  return trimmed ? [trimmed] : [];
}

function extractThoughtLevel(modelSelection) {
  const options = modelSelection?.options;
  if (Array.isArray(options)) {
    for (const opt of options) {
      if (!opt || typeof opt !== 'object') continue;
      if (['thought_level', 'reasoning_effort', 'effort'].includes(opt.id) && typeof opt.value === 'string') {
        return normalizeEffort(opt.value);
      }
    }
  } else if (options && typeof options === 'object') {
    const raw = options.thought_level ?? options.reasoning_effort ?? options.effort;
    if (typeof raw === 'string') return normalizeEffort(raw);
  }
  return null;
}

// ─── 1. Renamed titles ────────────────────────────────────

const T3_RENAMED_SQL = `
SELECT DISTINCT lower(json_extract(a.payload_json, '$.nativeThreadId')) AS native, t.title AS title
FROM orchestration_v2_projection_run_attempts a
JOIN orchestration_v2_projection_threads t ON t.thread_id = a.thread_id
WHERE a.provider IN (SELECT value FROM json_each(?))
  AND json_extract(t.payload_json, '$.titleRenamed') = 1
  AND lower(json_extract(a.payload_json, '$.nativeThreadId')) IN (SELECT value FROM json_each(?))
`;

function readT3RenamedTitles(provider, nativeIds, { source = 'all' } = {}) {
  const providers = normalizeProviderAliases(provider);
  const uniqueIds = normalizedIdsKey(nativeIds);
  if (providers.length === 0 || uniqueIds.length === 0) return new Map();
  const providersJson = JSON.stringify(providers);
  const idsJson = JSON.stringify(uniqueIds);
  const key = `renamed:${providers.join(',')}:${idsJson}`;
  const merged = new Map();
  for (const dbPath of resolveSourceDbPaths(source)) {
    const result = cachedStateQuery(dbPath, key, (db, schema) => {
      const titles = new Map();
      if (!schema.tables.has('orchestration_v2_projection_run_attempts')
        || !schema.tables.has('orchestration_v2_projection_threads')) {
        return titles;
      }
      for (const row of db.prepare(T3_RENAMED_SQL).all(providersJson, idsJson)) {
        const title = typeof row.title === 'string' ? row.title.trim().slice(0, 128) : '';
        if (title && row.native) titles.set(row.native, title);
      }
      return titles;
    }, new Map());
    for (const [native, title] of result) merged.set(native, title);
  }
  return merged;
}

// ─── 2. Lineage ───────────────────────────────────────────

function buildAttemptCteBody(schema, { name = 'attempt', threadFilter = null } = {}) {
  const runCols = schema.columns.get('orchestration_v2_projection_runs');
  const attemptCols = schema.columns.get('orchestration_v2_projection_run_attempts') || new Set();
  const hasRunId = Boolean(runCols && runCols.has('ordinal') && attemptCols.has('run_id'));
  const hasAttemptOrdinal = attemptCols.has('attempt_ordinal');
  const orderBy = hasRunId
    ? `r.ordinal DESC${hasAttemptOrdinal ? ', a.attempt_ordinal DESC' : ''}, a.rowid DESC`
    : (hasAttemptOrdinal ? 'a.attempt_ordinal DESC, a.rowid DESC' : 'a.rowid DESC');
  const joinRuns = hasRunId
    ? 'JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id'
    : '';
  const whereParts = [];
  if (threadFilter) whereParts.push(threadFilter);
  whereParts.push("json_extract(a.payload_json, '$.nativeThreadId') IS NOT NULL");
  return `
    ${name} AS (
      SELECT a.thread_id, a.provider, json_extract(a.payload_json, '$.nativeThreadId') AS native,
        ROW_NUMBER() OVER (PARTITION BY a.thread_id ORDER BY ${orderBy}) AS rank
      FROM orchestration_v2_projection_run_attempts a
      ${joinRuns}
      WHERE ${whereParts.join('\n        AND ')}
    )
  `;
}

function buildAttemptCte(schema) {
  return `WITH ${buildAttemptCteBody(schema)}`;
}

function providerThreadJoinKey(schema) {
  const providerThreads = schema.columns.get('orchestration_v2_projection_provider_threads');
  if (!providerThreads?.has('provider_thread_id') || !providerThreads.has('payload_json')) return null;
  const runs = schema.columns.get('orchestration_v2_projection_runs');
  const threads = schema.columns.get('orchestration_v2_projection_threads');
  const keys = [];
  if (runs?.has('provider_thread_id')) keys.push('r.provider_thread_id');
  if (threads?.has('active_provider_thread_id')) keys.push('t.active_provider_thread_id');
  // Hobotnica stores the active reference in the payload even on runs with a null provider_thread_id.
  if (threads?.has('payload_json')) keys.push("json_extract(t.payload_json, '$.activeProviderThreadId')");
  return keys.length > 1 ? `COALESCE(${keys.join(', ')})` : keys[0] || null;
}

function buildActiveRunNativeCte(schema) {
  const runCols = schema.columns.get('orchestration_v2_projection_runs');
  if (!runCols || !runCols.has('status')) return null;
  const attemptCols = schema.columns.get('orchestration_v2_projection_run_attempts');
  const threadCols = schema.columns.get('orchestration_v2_projection_threads');
  const hasAttempts = Boolean(attemptCols && attemptCols.has('run_id'));
  const hasThreads = Boolean(threadCols);
  const ptKeyExpr = providerThreadJoinKey(schema);
  if (!hasAttempts && !ptKeyExpr) return null;

  const attemptOrder = attemptCols?.has('attempt_ordinal')
    ? 'a.attempt_ordinal DESC, a.rowid DESC'
    : 'a.rowid DESC';
  const providerParts = [];
  if (hasAttempts) providerParts.push('ra.provider');
  if (runCols.has('provider')) providerParts.push('r.provider');
  if (ptKeyExpr && schema.columns.get('orchestration_v2_projection_provider_threads').has('provider')) providerParts.push('pt.provider');
  if (hasThreads && threadCols.has('default_provider')) providerParts.push('t.default_provider');
  const providerExpr = providerParts.length > 1
    ? `COALESCE(${providerParts.join(', ')})`
    : (providerParts[0] || 'NULL');
  const ptNativeExpr = ptKeyExpr ? "lower(json_extract(pt.payload_json, '$.nativeThreadRef.nativeId'))" : null;
  const nativeExpr = hasAttempts && ptNativeExpr
    ? `COALESCE(ra.native, ${ptNativeExpr})`
    : (hasAttempts ? 'ra.native' : ptNativeExpr);
  const deletedFilter = hasThreads && threadCols.has('deleted_at') ? 'AND t.deleted_at IS NULL' : '';

  const attemptCte = hasAttempts ? `
    active_run_attempt AS (
      SELECT a.run_id,
             a.provider,
             lower(json_extract(a.payload_json, '$.nativeThreadId')) AS native,
             ROW_NUMBER() OVER (PARTITION BY a.run_id ORDER BY ${attemptOrder}) AS rn
      FROM orchestration_v2_projection_run_attempts a
      WHERE json_extract(a.payload_json, '$.nativeThreadId') IS NOT NULL
    ),` : '';

  return `
    ${attemptCte}
    active_run_native AS (
      SELECT DISTINCT
        ${providerExpr} AS provider,
        ${nativeExpr} AS native
      FROM orchestration_v2_projection_runs r
      ${hasAttempts ? 'LEFT JOIN active_run_attempt ra ON ra.run_id = r.run_id AND ra.rn = 1' : ''}
      ${hasThreads ? 'LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id' : ''}
      ${ptKeyExpr ? `LEFT JOIN orchestration_v2_projection_provider_threads pt ON pt.provider_thread_id = ${ptKeyExpr}` : ''}
      WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        ${deletedFilter}
        AND ${nativeExpr} IS NOT NULL
    )
  `;
}

/**
 * Resolve T3 Code parent thread lineage for subagent threads of `provider`.
 * Returns Map<lowerNativeId, { parentSessionId, parentProvider, parentNative, title, titleRenamed, relationshipToParent }>.
 */
function readT3Lineage(provider, nativeIds, { source = 'all' } = {}) {
  const providers = normalizeProviderAliases(provider);
  const uniqueIds = normalizedIdsKey(nativeIds);
  if (providers.length === 0 || uniqueIds.length === 0) return new Map();
  const providersJson = JSON.stringify(providers);
  const idsJson = JSON.stringify(uniqueIds);
  const key = `lineage:${providers.join(',')}:${idsJson}`;
  const merged = new Map();
  for (const dbPath of resolveSourceDbPaths(source)) {
    const result = cachedStateQuery(dbPath, key, (db, schema) => {
      const links = new Map();
      if (!schema.tables.has('orchestration_v2_projection_run_attempts')
        || !schema.tables.has('orchestration_v2_projection_threads')) {
        return links;
      }
      const sql = `
        ${buildAttemptCte(schema)}
        SELECT lower(child.native) AS native,
               t.title AS title,
               json_extract(t.payload_json, '$.titleRenamed') AS titleRenamed,
               json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationshipToParent,
               parent.provider AS parentProvider,
               parent.native AS parentNative
        FROM attempt child
        JOIN orchestration_v2_projection_threads t ON t.thread_id = child.thread_id
        JOIN attempt parent ON parent.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId') AND parent.rank = 1
        WHERE child.provider IN (SELECT value FROM json_each(?))
          AND lower(child.native) IN (SELECT value FROM json_each(?))
      `;
      for (const row of db.prepare(sql).all(providersJson, idsJson)) {
        const rel = typeof row.relationshipToParent === 'string' ? row.relationshipToParent.trim() : null;
        if (rel && rel.toLowerCase() !== 'subagent') continue;
        const parentSessionId = parentSessionIdFor(row.parentProvider, row.parentNative);
        if (!parentSessionId || !row.native) continue;
        links.set(row.native, {
          parentSessionId,
          parentProvider: row.parentProvider,
          parentNative: row.parentNative,
          title: typeof row.title === 'string' ? row.title.trim().slice(0, 128) || null : null,
          titleRenamed: row.titleRenamed === 1 || row.titleRenamed === true,
          relationshipToParent: rel,
        });
      }
      return links;
    }, new Map());
    for (const [k, v] of result) merged.set(k, { ...v });
  }
  return merged;
}

// ─── 3. Active delegates grouped by parent session ID ─────

const CREW_BATCH_GAP_MS = 2 * 60 * 1000;
const CREW_RUN_OUTCOMES = Object.freeze({ completed: 'done', failed: 'failed', interrupted: 'failed' });
// Hobotnica indexes this exact expression; the plain path would read every thread.
const ROOT_THREAD_SQL = "CASE WHEN json_valid(c.payload_json) THEN json_extract(c.payload_json, '$.lineage.rootThreadId') END";

/**
 * `{ started, done, failed, phase, source }` for the delegates a lead has out:
 * those still active and every other one of the same batch, which a quiet gap
 * of two minutes ends. A delegate counts once, by its latest run; a cancelled
 * one does not count.
 */
function readHobotnicaCrewProgress(db, schema, parentThreadId, rootThreadId) {
  const batch = new Map();
  let busyUntil = 0;
  for (const run of db.prepare(`
    SELECT r.thread_id AS childThreadId, r.status AS status, r.requested_at AS requestedAt, r.completed_at AS completedAt
    FROM orchestration_v2_projection_threads c
    JOIN orchestration_v2_projection_runs r ON r.thread_id = c.thread_id
    WHERE ${ROOT_THREAD_SQL} = ?
      AND json_extract(c.payload_json, '$.lineage.parentThreadId') = ?
      AND COALESCE(json_extract(c.payload_json, '$.lineage.relationshipToParent'), 'subagent') = 'subagent'
      ${schema.columns.get('orchestration_v2_projection_threads').has('deleted_at') ? 'AND c.deleted_at IS NULL' : ''}
    ORDER BY r.requested_at
  `).all(rootThreadId, parentThreadId)) {
    const active = T3_ACTIVE_RUN_STATUSES.includes(run.status);
    const start = parseTs(run.requestedAt);
    if (start > busyUntil + CREW_BATCH_GAP_MS) batch.clear();
    busyUntil = Math.max(busyUntil, active ? Infinity : parseTs(run.completedAt) || start);
    batch.delete(run.childThreadId);
    if (active || CREW_RUN_OUTCOMES[run.status]) batch.set(run.childThreadId, CREW_RUN_OUTCOMES[run.status]);
  }
  const count = outcome => [...batch.values()].filter(value => value === outcome).length;
  return batch.size
    ? { started: batch.size, done: count('done'), failed: count('failed'), phase: null, source: 'hobotnica' }
    : null;
}

/**
 * Query indexed `orchestration_v2_projection_runs` for active child runs
 * (`status IN ('queued','preparing','starting','running','waiting')`),
 * grouped by parent session ID so parents waiting on cross-provider T3
 * delegates stay alive and get accurate `backgroundPending`.
 *
 * Returns Map<parentSessionId, { count, since, parentProvider, parentNative, children, crewProgress }>;
 * `crewProgress` is null outside Hobotnica.
 */
function readT3ActiveDelegates({ source = 'all' } = {}) {
  const key = 'activeDelegates';
  const merged = new Map();
  for (const dbPath of resolveSourceDbPaths(source)) {
    const result = cachedStateQuery(dbPath, key, (db, schema) => {
      const byParent = new Map();
      const runCols = schema.columns.get('orchestration_v2_projection_runs');
      const threadCols = schema.columns.get('orchestration_v2_projection_threads');
      if (!runCols || !threadCols
        || !runCols.has('status')
        || !schema.tables.has('orchestration_v2_projection_run_attempts')) {
        return byParent;
      }

      const startedExpr = runCols.has('payload_json') && runCols.has('requested_at')
        ? "COALESCE(json_extract(r.payload_json, '$.startedAt'), r.requested_at)"
        : (runCols.has('requested_at') ? 'r.requested_at' : 'NULL');
      const childDeletedFilter = threadCols.has('deleted_at') ? 'AND t.deleted_at IS NULL' : '';
      const attemptCols = schema.columns.get('orchestration_v2_projection_run_attempts') || new Set();
      const hasAttemptRunId = attemptCols.has('run_id');
      const attemptOrder = attemptCols.has('attempt_ordinal') ? 'a.attempt_ordinal DESC, a.rowid DESC' : 'a.rowid DESC';
      const ptJoinKey = providerThreadJoinKey(schema);
      const ptJoin = ptJoinKey
        ? `LEFT JOIN orchestration_v2_projection_provider_threads pt ON pt.provider_thread_id = ${ptJoinKey}`
        : '';
      const ptNativeExpr = ptJoinKey
        ? "COALESCE(child.native, json_extract(pt.payload_json, '$.nativeThreadRef.nativeId'))"
        : 'child.native';
      const childProviderExpr = runCols.has('provider')
        ? 'COALESCE(child.provider, r.provider)'
        : 'child.provider';
      const runAttemptCte = hasAttemptRunId
        ? `,
      run_attempt AS (
        SELECT a.run_id, a.provider, json_extract(a.payload_json, '$.nativeThreadId') AS native,
          ROW_NUMBER() OVER (PARTITION BY a.run_id ORDER BY ${attemptOrder}) AS rank
        FROM orchestration_v2_projection_run_attempts a
        WHERE json_extract(a.payload_json, '$.nativeThreadId') IS NOT NULL
      )`
        : '';
      const childAttemptJoin = hasAttemptRunId
        ? 'LEFT JOIN run_attempt child ON child.run_id = r.run_id AND child.rank = 1'
        : 'LEFT JOIN attempt child ON child.thread_id = r.thread_id AND child.rank = 1';

      const sql = `
      WITH ${buildAttemptCteBody(schema)}
      ${runAttemptCte}
      SELECT r.thread_id AS childThreadId,
             r.status AS runStatus,
             ${startedExpr} AS startedAt,
             ${childProviderExpr} AS childProvider,
             ${ptNativeExpr} AS childNative,
             json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationshipToParent,
             json_extract(t.payload_json, '$.lineage.parentThreadId') AS parentThreadId,
             json_extract(t.payload_json, '$.lineage.rootThreadId') AS rootThreadId,
             parent.provider AS parentProvider,
             parent.native AS parentNative
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
      JOIN attempt parent ON parent.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId') AND parent.rank = 1
      ${childAttemptJoin}
      ${ptJoin}
      WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
        ${childDeletedFilter}
    `;

      const countsCrews = dbPath === hobotnicaStateDbPath() && runCols.has('requested_at') && runCols.has('completed_at')
        && db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index'
          AND tbl_name = 'orchestration_v2_projection_threads' AND sql LIKE '%lineage.rootThreadId%'`).all().length > 0;
      const seenChildrenByParent = new Map();
      for (const row of db.prepare(sql).all()) {
        const rel = typeof row.relationshipToParent === 'string' ? row.relationshipToParent.trim().toLowerCase() : '';
        if (rel && rel !== 'subagent') continue;
        const parentSessionId = parentSessionIdFor(row.parentProvider, row.parentNative);
        if (!parentSessionId) continue;

        const startedAt = parseTs(row.startedAt) || null;
        const childSessionId = parentSessionIdFor(row.childProvider, row.childNative);

        let childrenByThread = seenChildrenByParent.get(parentSessionId);
        if (!childrenByThread) {
          childrenByThread = new Map();
          seenChildrenByParent.set(parentSessionId, childrenByThread);
        }
        const existingChild = childrenByThread.get(row.childThreadId);
        if (existingChild) {
          if (startedAt && (!existingChild.startedAt || startedAt < existingChild.startedAt)) {
            existingChild.startedAt = startedAt;
          }
          continue;
        }
        childrenByThread.set(row.childThreadId, {
          childThreadId: row.childThreadId,
          childProvider: row.childProvider || null,
          childNative: row.childNative || null,
          childSessionId,
          startedAt,
        });

        if (!byParent.has(parentSessionId)) {
          byParent.set(parentSessionId, {
            parentProvider: row.parentProvider,
            parentNative: row.parentNative,
            count: 0,
            since: null,
            children: [],
            crewProgress: countsCrews && row.rootThreadId
              ? readHobotnicaCrewProgress(db, schema, row.parentThreadId, row.rootThreadId)
              : null,
          });
        }
      }

      for (const [parentSessionId, entry] of byParent) {
        const children = [...(seenChildrenByParent.get(parentSessionId)?.values() || [])];
        const starts = children.map(c => c.startedAt).filter(ts => Number.isFinite(ts) && ts > 0);
        entry.children = children;
        entry.count = children.length;
        entry.since = starts.length > 0 ? Math.min(...starts) : null;
      }

      return byParent;
    }, new Map());

    for (const [parentSessionId, entry] of result) {
      const existing = merged.get(parentSessionId);
      if (!existing) {
        merged.set(parentSessionId, {
          ...entry,
          children: entry.children.map(c => ({ ...c })),
        });
      } else {
        const byChildId = new Map(existing.children.map(c => [c.childThreadId, c]));
        for (const child of entry.children) {
          byChildId.set(child.childThreadId, { ...child });
        }
        const children = [...byChildId.values()];
        const starts = children.map(c => c.startedAt).filter(ts => Number.isFinite(ts) && ts > 0);
        merged.set(parentSessionId, {
          ...entry,
          children,
          count: children.length,
          since: starts.length > 0 ? Math.min(...starts) : null,
          crewProgress: entry.crewProgress || existing.crewProgress,
        });
      }
    }
  }

  return merged;
}

// ─── 4. Root thread state & active run native IDs ─────────

/**
 * Return per-nativeId thread identity, project path and lifecycle state
 * from `orchestration_v2_projection_threads` + `orchestration_v2_projection_runs`.
 * A Chief of Staff thread also carries `chiefOfStaffScope`.
 */
function readT3RootThreadState(provider, nativeIds, options) {
  return readT3RootThreadStates(provider, nativeIds, options).states;
}

/**
 * The same states with `unavailable`: true when a database that exists could
 * not be read, so an id missing from `states` is unknown rather than absent.
 */
function readT3RootThreadStates(provider, nativeIds, { source = 'all' } = {}) {
  const providers = normalizeProviderAliases(provider);
  const uniqueIds = normalizedIdsKey(nativeIds);
  if (providers.length === 0 || uniqueIds.length === 0) return { states: new Map(), unavailable: false };
  const providersJson = JSON.stringify(providers);
  const idsJson = JSON.stringify(uniqueIds);
  const key = `rootState:${providers.join(',')}:${idsJson}`;
  const merged = new Map();
  let unavailable = false;
  for (const dbPath of resolveSourceDbPaths(source)) {
    const result = cachedStateQuery(dbPath, key, (db, schema) => {
      const states = new Map();
      const threadCols = schema.columns.get('orchestration_v2_projection_threads');
      if (!threadCols || !schema.tables.has('orchestration_v2_projection_run_attempts')) {
        return states;
      }
      const activeRunCte = buildActiveRunNativeCte(schema);
      const archivedExpr = threadCols.has('archived_at')
        ? "COALESCE(t.archived_at, json_extract(t.payload_json, '$.archivedAt'))"
        : "json_extract(t.payload_json, '$.archivedAt')";
      const deletedExpr = threadCols.has('deleted_at')
        ? "COALESCE(t.deleted_at, json_extract(t.payload_json, '$.deletedAt'))"
        : "json_extract(t.payload_json, '$.deletedAt')";
      const chiefOfStaffExpr = threadCols.has('chief_of_staff_scope')
        ? "COALESCE(t.chief_of_staff_scope, json_extract(t.payload_json, '$.chiefOfStaffScope'))"
        : "json_extract(t.payload_json, '$.chiefOfStaffScope')";
      const projects = threadCols.has('project_id') && ['projection_projects', 'projects'].find(table => {
        const cols = schema.columns.get(table);
        return schema.tables.has(table) && cols?.has('project_id') && cols.has('workspace_root');
      });
      const projectPaths = [
        ...(threadCols.has('worktree_path') ? ["NULLIF(trim(t.worktree_path), '')"] : []),
        "CASE WHEN json_type(t.payload_json, '$.worktreePath') = 'text' THEN NULLIF(trim(json_extract(t.payload_json, '$.worktreePath')), '') END",
        projects ? 'p.workspace_root' : 'NULL',
      ];
      const updatedOrder = threadCols.has('updated_at') ? 'ORDER BY t.updated_at ASC' : '';
      const activeRunExpr = activeRunCte
        ? `EXISTS (
          SELECT 1 FROM active_run_native arn
          WHERE arn.provider IN (SELECT value FROM json_each(?))
            AND arn.native = lower(json_extract(a.payload_json, '$.nativeThreadId'))
        )`
        : '0';

      const sql = `
      ${activeRunCte ? `WITH ${activeRunCte}` : ''}
      SELECT DISTINCT lower(json_extract(a.payload_json, '$.nativeThreadId')) AS native,
             t.thread_id AS threadId,
             COALESCE(${projectPaths.join(', ')}) AS projectPath,
             json_extract(t.payload_json, '$.settledAt') AS settledAt,
             json_extract(t.payload_json, '$.unsettledAt') AS unsettledAt,
             json_extract(t.payload_json, '$.settledOverride') AS settledOverride,
             ${archivedExpr} AS archivedAt,
             ${deletedExpr} AS deletedAt,
             ${chiefOfStaffExpr} AS chief_of_staff_scope,
             json_extract(t.payload_json, '$.lineage.parentThreadId') AS parentThreadId,
             json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationshipToParent,
             ${activeRunExpr} AS activeRun
      FROM orchestration_v2_projection_run_attempts a
      JOIN orchestration_v2_projection_threads t ON t.thread_id = a.thread_id
      ${projects ? `LEFT JOIN ${projects} p ON p.project_id = t.project_id` : ''}
      WHERE a.provider IN (SELECT value FROM json_each(?))
        AND lower(json_extract(a.payload_json, '$.nativeThreadId')) IN (SELECT value FROM json_each(?))
      ${updatedOrder}
    `;
      const sqlParams = activeRunCte ? [providersJson, providersJson, idsJson] : [providersJson, idsJson];

      for (const row of db.prepare(sql).all(...sqlParams)) {
        if (!row.native) continue;
        let settledAt = typeof row.settledAt === 'string' && row.settledAt.trim() ? row.settledAt.trim() : null;
        const unsettledAt = typeof row.unsettledAt === 'string' && row.unsettledAt.trim() ? row.unsettledAt.trim() : null;
        if (row.settledOverride === 'unsettled' || (settledAt && unsettledAt && parseTs(unsettledAt) >= parseTs(settledAt))) {
          settledAt = null;
        }
        const archivedAt = typeof row.archivedAt === 'string' && row.archivedAt.trim() ? row.archivedAt.trim() : null;
        const deletedAt = typeof row.deletedAt === 'string' && row.deletedAt.trim() ? row.deletedAt.trim() : null;
        const isSubagent = isSubagentLineage({
          parentThreadId: row.parentThreadId,
          relationshipToParent: row.relationshipToParent,
        });
        const chiefOfStaffScope = normalizeChiefOfStaffScope(row.chief_of_staff_scope);
        const threadId = typeof row.threadId === 'string' && row.threadId.trim();
        const projectPath = typeof row.projectPath === 'string' && row.projectPath.trim();
        states.set(row.native, {
          ...(threadId ? { threadId } : {}),
          ...(projectPath ? { projectPath } : {}),
          settledAt,
          archivedAt,
          deletedAt,
          isSubagent,
          activeRun: Boolean(row.activeRun),
          ...(chiefOfStaffScope ? { chiefOfStaffScope } : {}),
        });
      }
      return states;
    }, new Map(), Date.now, null);
    if (!result) unavailable = true;
    else for (const [k, v] of result) merged.set(k, { ...v });
  }

  return { states: merged, unavailable };
}

/**
 * Return lowercased nativeIds for `provider` that currently have an active run
 * in `orchestration_v2_projection_runs`. Cheap indexed scan used to keep quiet
 * running turns in candidate discovery even without `/proc/locks`.
 */
function readT3ActiveRunNativeIds(provider, { source = 'all' } = {}) {
  const providers = normalizeProviderAliases(provider);
  if (providers.length === 0) return new Set();
  const providersJson = JSON.stringify(providers);
  const key = `activeRunNatives:${providers.join(',')}`;
  const merged = new Set();
  for (const dbPath of resolveSourceDbPaths(source)) {
    const result = cachedStateQuery(dbPath, key, (db, schema) => {
      const ids = new Set();
      const activeRunCte = buildActiveRunNativeCte(schema);
      if (!activeRunCte) return ids;
      const sql = `
      WITH ${activeRunCte}
      SELECT DISTINCT native
      FROM active_run_native
      WHERE provider IN (SELECT value FROM json_each(?))
    `;
      for (const row of db.prepare(sql).all(providersJson)) {
        if (row.native) ids.add(row.native);
      }
      return ids;
    }, new Set());
    for (const id of result) merged.add(id);
  }
  return merged;
}

module.exports = {
  T3_ACTIVE_RUN_STATUSES,
  buildAttemptCte,
  buildAttemptCteBody,
  extractThoughtLevel,
  isSubagentLineage,
  normalizedIdsKey,
  parentSessionIdFor,
  parseTs,
  readT3ActiveDelegates,
  readT3ActiveRunNativeIds,
  readT3Lineage,
  readT3RenamedTitles,
  readT3RootThreadState,
  readT3RootThreadStates,
};
