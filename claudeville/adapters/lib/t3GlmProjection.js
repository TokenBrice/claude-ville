const path = require('path');
const {
  createDetailResponse,
  safeJsonParse,
  sessionFromFiles,
  stripSessionIdPrefix,
  summarizeToolInput,
} = require('../shared');
const { pickDialogue } = require('../dialogue');
const { deriveTurnState } = require('../turnState');
const { normalizeProjectPath } = require('../gitEvents');
const { contextWindowForModel } = require('../../src/config/models.generated.js');
const { createGlmTranscript, projectT3Todos, summarizeGlmCommand } = require('./glmTranscript');
const {
  cachedStateQuery,
  readCachedAcpGlmDiscoveryRecordsForPath,
  resolveSourceDbPaths,
} = require('./t3StateDb');
const {
  T3_ACTIVE_RUN_STATUSES,
  buildAttemptCte,
  extractThoughtLevel,
  isSubagentLineage,
  normalizedIdsKey,
  parentSessionIdFor,
  parseTs,
} = require('./t3Lineage');

const T3_ACTIVE_RUN_STATUS_SET = new Set(T3_ACTIVE_RUN_STATUSES);
const T3_ACTIVE_ITEM_STATUSES = new Set(['in_progress', 'running', 'pending', 'waiting', 'started', 'queued']);
const T3_FAILED_RUN_STATUSES = new Set(['failed']);
const T3_ENDED_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'rolled_back']);

const T3_TURN_ITEM_LIMIT = 500;
const T3_MESSAGE_LIMIT = 60;

function cleanT3UserPrompt(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const reqMatches = [...text.matchAll(/<user_request>((?:(?!<user_request\b)[\s\S])*?)<\/user_request>/gi)];
  const rawBody = reqMatches.length > 0
    ? reqMatches[reqMatches.length - 1][1]
    : text;
  const body = rawBody
    .replace(
      /<(?:t3_code_instructions|hobotnica_instructions|runtime_info)\b[^>]*>[\s\S]*?<\/(?:t3_code_instructions|hobotnica_instructions|runtime_info)>/gi,
      '',
    )
    .replace(/<(?:t3_code_instructions|hobotnica_instructions)\b[^>]*>[\s\S]*$/gi, '')
    .replace(/<\/?user_request\b[^>]*>/gi, '');
  const cleaned = body.replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 200) : null;
}

function sqlEpochMsExpr(expr) {
  return `(CASE WHEN typeof(${expr}) IN ('integer', 'real') THEN (CASE WHEN ${expr} > 1e12 THEN ${expr} ELSE ${expr} * 1000.0 END) ELSE COALESCE((julianday(${expr}) - 2440587.5) * 86400000.0, 0) END)`;
}

function normalizeKeepGlmNativeIds(keepSessionIds) {
  if (!keepSessionIds) return [];
  const raw = [];
  for (const id of keepSessionIds) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!trimmed) continue;
    raw.push(stripSessionIdPrefix(trimmed, 'zai'));
  }
  return normalizedIdsKey(raw);
}

function queryT3AcpGlmRecords(db, schema, {
  cutoffMs = null,
  keepNativeIds = [],
  includeArchived = false,
  detailTarget = null,
  dirty = null,
} = {}) {
  // A harness that has not created its tables yet has no threads.
  if (schema.tables.size === 0) return [];
  // T3 Code names a thread's agent in `default_provider`. Hobotnica dropped that
  // column and `active_provider_thread_id`, and keeps the latter in the payload.
  const threadCols = schema.columns.get('orchestration_v2_projection_threads');
  const providerCol = ['default_provider', 'provider_instance_id'].find(name => threadCols?.has(name));
  if (!providerCol) {
    throw Object.assign(new Error('Unrecognized harness thread schema'), { code: 'UNRECOGNIZED_SCHEMA' });
  }
  const activeProviderThread = threadCols.has('active_provider_thread_id')
    ? 't.active_provider_thread_id'
    : "json_extract(t.payload_json, '$.activeProviderThreadId')";

  const hasProviderThreads = schema.tables.has('orchestration_v2_projection_provider_threads');
  const ptCols = schema.columns.get('orchestration_v2_projection_provider_threads') || new Set();
  const hasRuns = schema.tables.has('orchestration_v2_projection_runs');
  const runCols = schema.columns.get('orchestration_v2_projection_runs') || new Set();
  const hasLatestRun = hasRuns && runCols.has('status');
  const hasAttempts = schema.tables.has('orchestration_v2_projection_run_attempts');
  const hasTurns = schema.tables.has('orchestration_v2_projection_provider_turns');
  const hasItems = schema.tables.has('orchestration_v2_projection_turn_items');
  const hasMessages = schema.tables.has('orchestration_v2_projection_messages');
  const hasProjects = schema.tables.has('projection_projects');

  const ptJoin = hasProviderThreads
    ? `LEFT JOIN orchestration_v2_projection_provider_threads pt
         ON pt.provider_thread_id = ${activeProviderThread}
         OR (${activeProviderThread} IS NULL AND pt.thread_id = t.thread_id)`
    : '';
  const projJoin = hasProjects
    ? 'LEFT JOIN projection_projects proj ON proj.project_id = t.project_id'
    : '';
  const glmFilter = hasProviderThreads && ptCols.has('driver')
    ? `(t.${providerCol} = 'acpRegistry_glm_agent'
        OR lower(t.${providerCol}) LIKE '%glm%'
        OR (pt.driver = 'acpRegistry' AND lower(COALESCE(json_extract(t.payload_json, '$.modelSelection.model'), '')) LIKE '%glm%'))`
    : `(t.${providerCol} = 'acpRegistry_glm_agent'
        OR lower(t.${providerCol}) LIKE '%glm%'
        OR (t.${providerCol} LIKE 'acpRegistry%' AND lower(COALESCE(json_extract(t.payload_json, '$.modelSelection.model'), '')) LIKE '%glm%'))`;

  const baseWhereParts = [glmFilter];
  if (dirty) baseWhereParts.unshift('t.thread_id IN (SELECT value FROM json_each(?))');
  if (!includeArchived) {
    const deletedExpr = threadCols.has('deleted_at')
      ? "COALESCE(t.deleted_at, json_extract(t.payload_json, '$.deletedAt'), '')"
      : "COALESCE(json_extract(t.payload_json, '$.deletedAt'), '')";
    const archivedExpr = threadCols.has('archived_at')
      ? "COALESCE(t.archived_at, json_extract(t.payload_json, '$.archivedAt'), '')"
      : "COALESCE(json_extract(t.payload_json, '$.archivedAt'), '')";
    baseWhereParts.push(`NULLIF(TRIM(${deletedExpr}), '') IS NULL`);
    baseWhereParts.push(`NULLIF(TRIM(${archivedExpr}), '') IS NULL`);
  }

  const cteParts = [`
    glm_threads AS (
      SELECT t.thread_id AS threadId,
             t.title AS title,
             t.${providerCol} AS defaultProvider,
             ${threadCols.has('updated_at') ? 't.updated_at' : 'NULL'} AS threadUpdatedAt,
             ${threadCols.has('created_at') ? 't.created_at' : 'NULL'} AS threadCreatedAt,
             ${threadCols.has('archived_at') ? 't.archived_at' : 'NULL'} AS archivedAt,
             ${threadCols.has('deleted_at') ? 't.deleted_at' : 'NULL'} AS deletedAt,
             t.payload_json AS threadPayloadJson,
             ${hasProjects ? 'proj.workspace_root' : 'NULL'} AS workspaceRoot,
             ${hasProviderThreads ? 'pt.status' : 'NULL'} AS ptStatus,
             ${hasProviderThreads && ptCols.has('updated_at') ? 'pt.updated_at' : 'NULL'} AS ptUpdatedAt,
             ${hasProviderThreads ? 'pt.payload_json' : 'NULL'} AS ptPayloadJson
      FROM orchestration_v2_projection_threads t
      ${ptJoin}
      ${projJoin}
      WHERE ${baseWhereParts.join('\n        AND ')}
    )
  `];
  if (hasLatestRun) {
    const runOrder = runCols.has('ordinal') ? 'r.ordinal DESC, r.rowid DESC' : 'r.rowid DESC';
    cteParts.push(`
      latest_run AS (
        SELECT r.run_id AS runId,
               r.thread_id AS threadId,
               ${runCols.has('ordinal') ? 'r.ordinal' : 'r.rowid'} AS ordinal,
               r.status AS status,
               ${runCols.has('requested_at') ? 'r.requested_at' : 'NULL'} AS requestedAt,
               ${runCols.has('completed_at') ? 'r.completed_at' : 'NULL'} AS completedAt,
               ${runCols.has('payload_json') ? 'r.payload_json' : 'NULL'} AS payloadJson,
               ROW_NUMBER() OVER (PARTITION BY r.thread_id ORDER BY ${runOrder}) AS rn
        FROM orchestration_v2_projection_runs r
        WHERE r.thread_id IN (SELECT threadId FROM glm_threads)
      )
    `);
  }
  if (hasAttempts) {
    const attemptCols = schema.columns.get('orchestration_v2_projection_run_attempts') || new Set();
    const hasRunId = hasRuns && attemptCols.has('run_id');
    const hasAttemptOrdinal = attemptCols.has('attempt_ordinal');
    const orderBy = hasRunId
      ? `r.ordinal DESC${hasAttemptOrdinal ? ', a.attempt_ordinal DESC' : ''}, a.rowid DESC`
      : (hasAttemptOrdinal ? 'a.attempt_ordinal DESC, a.rowid DESC' : 'a.rowid DESC');
    const joinRuns = hasRunId
      ? 'JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id'
      : '';
    cteParts.push(`
      glm_attempt AS (
        SELECT a.thread_id, a.provider, json_extract(a.payload_json, '$.nativeThreadId') AS native,
          ROW_NUMBER() OVER (PARTITION BY a.thread_id ORDER BY ${orderBy}) AS rank
        FROM orchestration_v2_projection_run_attempts a
        ${joinRuns}
        WHERE a.thread_id IN (SELECT threadId FROM glm_threads)
          AND json_extract(a.payload_json, '$.nativeThreadId') IS NOT NULL
      )
    `);
  }

  const filterParts = [];
  const params = dirty ? [JSON.stringify([...dirty])] : [];

  if (detailTarget) {
    const detailConds = ['lower(gt.threadId) = ?'];
    params.push(detailTarget);
    if (hasProviderThreads) {
      detailConds.push("lower(COALESCE(json_extract(gt.ptPayloadJson, '$.nativeThreadRef.nativeId'), '')) = ?");
      params.push(detailTarget);
    }
    if (hasAttempts) {
      detailConds.push("lower(COALESCE(att.native, '')) = ?");
      params.push(detailTarget);
    }
    filterParts.push(`(${detailConds.join(' OR ')})`);
  } else if (cutoffMs !== null) {
    const selectConds = [];
    if (hasLatestRun) {
      selectConds.push("lower(COALESCE(lr.status, '')) IN ('queued', 'preparing', 'starting', 'running', 'waiting')");
      if (hasProviderThreads) {
        selectConds.push("(lr.runId IS NULL AND lower(COALESCE(gt.ptStatus, '')) = 'active')");
      }
    } else if (hasProviderThreads) {
      selectConds.push("lower(COALESCE(gt.ptStatus, '')) = 'active'");
    }

    const sqlCutoff = cutoffMs - 2000;
    if (threadCols.has('updated_at')) {
      selectConds.push(`${sqlEpochMsExpr('gt.threadUpdatedAt')} >= ?`);
      params.push(sqlCutoff);
    }
    if (hasProviderThreads && ptCols.has('updated_at')) {
      selectConds.push(`${sqlEpochMsExpr('gt.ptUpdatedAt')} >= ?`);
      params.push(sqlCutoff);
    }
    if (hasLatestRun) {
      if (runCols.has('completed_at')) {
        selectConds.push(`${sqlEpochMsExpr('lr.completedAt')} >= ?`);
        params.push(sqlCutoff);
      }
      if (runCols.has('requested_at')) {
        selectConds.push(`${sqlEpochMsExpr('lr.requestedAt')} >= ?`);
        params.push(sqlCutoff);
      }
      if (runCols.has('payload_json')) {
        selectConds.push(`${sqlEpochMsExpr("json_extract(lr.payloadJson, '$.startedAt')")} >= ?`);
        params.push(sqlCutoff);
      }
    }

    if (keepNativeIds.length > 0) {
      const keepJson = JSON.stringify(keepNativeIds);
      selectConds.push('lower(gt.threadId) IN (SELECT value FROM json_each(?))');
      params.push(keepJson);
      if (hasProviderThreads) {
        selectConds.push("lower(COALESCE(json_extract(gt.ptPayloadJson, '$.nativeThreadRef.nativeId'), '')) IN (SELECT value FROM json_each(?))");
        params.push(keepJson);
      }
      if (hasAttempts) {
        selectConds.push("lower(COALESCE(att.native, '')) IN (SELECT value FROM json_each(?))");
        params.push(keepJson);
      }
    }

    if (selectConds.length > 0) {
      filterParts.push(`(${selectConds.join(' OR ')})`);
    }
  }

  const threadsSql = `
    WITH ${cteParts.join(',\n')}
    SELECT gt.threadId,
           gt.title,
           gt.defaultProvider,
           gt.threadUpdatedAt,
           gt.threadCreatedAt,
           gt.archivedAt,
           gt.deletedAt,
           gt.threadPayloadJson,
           gt.workspaceRoot,
           gt.ptStatus,
           gt.ptUpdatedAt,
           gt.ptPayloadJson,
           ${hasLatestRun ? 'lr.runId' : 'NULL'} AS runId,
           ${hasLatestRun ? 'lr.ordinal' : 'NULL'} AS runOrdinal,
           ${hasLatestRun ? 'lr.status' : 'NULL'} AS runStatus,
           ${hasLatestRun ? 'lr.requestedAt' : 'NULL'} AS runRequestedAt,
           ${hasLatestRun ? 'lr.completedAt' : 'NULL'} AS runCompletedAt,
           ${hasLatestRun ? 'lr.payloadJson' : 'NULL'} AS runPayloadJson,
           ${hasAttempts ? 'att.provider' : 'NULL'} AS attemptProvider,
           ${hasAttempts ? 'att.native' : 'NULL'} AS attemptNative
    FROM glm_threads gt
    ${hasLatestRun ? 'LEFT JOIN latest_run lr ON lr.threadId = gt.threadId AND lr.rn = 1' : ''}
    ${hasAttempts ? 'LEFT JOIN glm_attempt att ON att.thread_id = gt.threadId AND att.rank = 1' : ''}
    ${filterParts.length > 0 ? `WHERE ${filterParts.join('\n      AND ')}` : ''}
  `;

  const threadRows = db.prepare(threadsSql).all(...params);
  if (!threadRows.length) return [];

  // Deduplicate if a thread matched multiple provider_threads rows (keep newest).
  const threadById = new Map();
  for (const row of threadRows) {
    const prev = threadById.get(row.threadId);
    if (!prev || parseTs(row.ptUpdatedAt) >= parseTs(prev.ptUpdatedAt)) {
      threadById.set(row.threadId, row);
    }
  }

  const threadIds = [...threadById.keys()];
  const idsJson = JSON.stringify(threadIds);

  // Latest attempt nativeThreadId for parent threads (selected GLM threads already carry attemptNative)
  const parentThreadIds = new Set();
  for (const row of threadById.values()) {
    const payload = safeJsonParse(row.threadPayloadJson);
    if (isSubagentLineage(payload?.lineage)) {
      parentThreadIds.add(payload.lineage.parentThreadId.trim());
    }
  }
  const latestAttemptByThread = new Map();
  if (hasAttempts && parentThreadIds.size > 0) {
    const attemptSql = `
      WITH orchestration_v2_projection_run_attempts AS (
        SELECT rowid AS rowid, * FROM main.orchestration_v2_projection_run_attempts
        WHERE thread_id IN (SELECT value FROM json_each(?))
      )
      SELECT thread_id AS threadId, provider, native FROM (
        ${buildAttemptCte(schema)}
        SELECT * FROM attempt WHERE rank = 1
      )
    `;
    for (const row of db.prepare(attemptSql).all(JSON.stringify([...parentThreadIds]))) {
      latestAttemptByThread.set(row.threadId, row);
    }
  }

  // Aggregated token usage per selected thread from provider_turns (SQL-side)
  const tokenSummaryByThread = new Map();
  if (hasTurns) {
    const turnCols = schema.columns.get('orchestration_v2_projection_provider_turns') || new Set();
    if (turnCols.has('payload_json')) {
      const sortExpr = turnCols.has('ordinal') ? 'ordinal' : 'rowid';
      const turnsSql = `
        WITH parsed AS (
          SELECT
            thread_id AS threadId,
            ${sortExpr} AS sortOrd,
            rowid AS rid,
            MAX(0, COALESCE(
              CAST(json_extract(payload_json, '$.turnTokenUsage.inputTokens') AS REAL),
              CAST(json_extract(payload_json, '$.turnTokenUsage.input_tokens') AS REAL),
              0
            )) AS rawIn,
            MAX(0, COALESCE(
              CAST(json_extract(payload_json, '$.turnTokenUsage.cachedInputTokens') AS REAL),
              CAST(json_extract(payload_json, '$.turnTokenUsage.cached_input_tokens') AS REAL),
              CAST(json_extract(payload_json, '$.turnTokenUsage.cacheReadInputTokens') AS REAL),
              0
            )) AS cachedIn,
            MAX(0, COALESCE(
              CAST(json_extract(payload_json, '$.turnTokenUsage.outputTokens') AS REAL),
              CAST(json_extract(payload_json, '$.turnTokenUsage.output_tokens') AS REAL),
              0
            )) AS outTok,
            MAX(0, COALESCE(
              CAST(json_extract(payload_json, '$.turnTokenUsage.reasoningTokens') AS REAL),
              CAST(json_extract(payload_json, '$.turnTokenUsage.reasoning_tokens') AS REAL),
              0
            )) AS reasoningTok
          FROM orchestration_v2_projection_provider_turns
          WHERE thread_id IN (SELECT value FROM json_each(?))
            AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.turnTokenUsage') END = 'object'
        ),
        nonzero AS (
          SELECT *,
            ROW_NUMBER() OVER (PARTITION BY threadId ORDER BY sortOrd DESC, rid DESC) AS rnDesc
          FROM parsed
          WHERE rawIn > 0 OR cachedIn > 0 OR outTok > 0 OR reasoningTok > 0
        )
        SELECT
          threadId,
          SUM(MAX(0, rawIn - cachedIn)) AS totalUncachedInput,
          SUM(cachedIn) AS totalCacheRead,
          SUM(outTok) AS totalOutput,
          SUM(reasoningTok) AS totalReasoning,
          COUNT(*) AS usageTurnCount,
          MAX(CASE WHEN rnDesc = 1 THEN rawIn ELSE 0 END) AS lastTurnTotalInput
        FROM nonzero
        GROUP BY threadId
      `;
      for (const row of db.prepare(turnsSql).all(idsJson)) {
        tokenSummaryByThread.set(row.threadId, row);
      }
    }
  }

  // Bounded turn items per selected thread (newest T3_TURN_ITEM_LIMIT in SQL, returned ordinal ASC)
  const itemsByThread = new Map();
  if (hasItems) {
    const itemCols = schema.columns.get('orchestration_v2_projection_turn_items') || new Set();
    const ordCol = itemCols.has('ordinal') ? 'ordinal' : 'rowid';
    const itemSelect = `thread_id AS threadId, ${itemCols.has('run_id') ? 'run_id' : 'NULL'} AS runId, ${ordCol} AS ordinal, ${itemCols.has('type') ? 'type' : "''"} AS type, ${itemCols.has('status') ? 'status' : "''"} AS status, ${itemCols.has('updated_at') ? 'updated_at' : 'NULL'} AS updatedAt, payload_json AS payloadJson`;
    if (threadIds.length === 1) {
      const rows = db.prepare(`
        SELECT ${itemSelect}
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ?
        ORDER BY ${ordCol} DESC, rowid DESC
        LIMIT ?
      `).all(threadIds[0], T3_TURN_ITEM_LIMIT);
      rows.reverse();
      if (rows.length) itemsByThread.set(threadIds[0], rows);
    } else {
      const itemsSql = `
        WITH ranked AS (
          SELECT rowid AS rid,
                 ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY ${ordCol} DESC, rowid DESC) AS rn
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id IN (SELECT value FROM json_each(?))
        )
        SELECT ${itemSelect}
        FROM orchestration_v2_projection_turn_items
        WHERE rowid IN (SELECT rid FROM ranked WHERE rn <= ?)
        ORDER BY thread_id ASC, ${ordCol} ASC, rowid ASC
      `;
      for (const row of db.prepare(itemsSql).all(idsJson, T3_TURN_ITEM_LIMIT)) {
        let list = itemsByThread.get(row.threadId);
        if (!list) {
          list = [];
          itemsByThread.set(row.threadId, list);
        }
        list.push(row);
      }
    }
  }

  // Bounded messages per selected thread (newest T3_MESSAGE_LIMIT in SQL, returned created_at ASC)
  const messagesByThread = new Map();
  if (hasMessages) {
    const msgCols = schema.columns.get('orchestration_v2_projection_messages') || new Set();
    const createdCol = msgCols.has('created_at') ? 'created_at' : 'rowid';
    // List rows need only the role and plain text. Keep attachments and the
    // full message metadata in SQLite until a detail request.
    const messageFields = detailTarget
      ? `${msgCols.has('created_at') ? 'created_at' : 'NULL'} AS createdAt,
         ${msgCols.has('updated_at') ? 'updated_at' : 'NULL'} AS updatedAt, payload_json AS payloadJson`
      : `CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.role') END AS payloadRole,
         CASE WHEN json_valid(payload_json) THEN
           CASE WHEN json_type(payload_json, '$.text') = 'text' THEN json_extract(payload_json, '$.text') END
         END AS text`;
    const msgSelect = `thread_id AS threadId, ${msgCols.has('role') ? 'role' : "''"} AS role, ${messageFields}`;
    if (threadIds.length === 1) {
      const rows = db.prepare(`
        SELECT ${msgSelect}
        FROM orchestration_v2_projection_messages
        WHERE thread_id = ?
        ORDER BY ${createdCol} DESC, rowid DESC
        LIMIT ?
      `).all(threadIds[0], T3_MESSAGE_LIMIT);
      rows.reverse();
      if (rows.length) messagesByThread.set(threadIds[0], rows);
    } else {
      const msgSql = `
        WITH ranked AS (
          SELECT rowid AS rid,
                 ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY ${createdCol} DESC, rowid DESC) AS rn
          FROM orchestration_v2_projection_messages
          WHERE thread_id IN (SELECT value FROM json_each(?))
        )
        SELECT ${msgSelect}
        FROM orchestration_v2_projection_messages
        WHERE rowid IN (SELECT rid FROM ranked WHERE rn <= ?)
        ORDER BY thread_id ASC, ${createdCol} ASC, rowid ASC
      `;
      for (const row of db.prepare(msgSql).all(idsJson, T3_MESSAGE_LIMIT)) {
        let list = messagesByThread.get(row.threadId);
        if (!list) {
          list = [];
          messagesByThread.set(row.threadId, list);
        }
        list.push(row);
      }
    }
  }

  const records = [];
  for (const row of threadById.values()) {
    const threadPayload = safeJsonParse(row.threadPayloadJson) || {};
    const ptPayload = safeJsonParse(row.ptPayloadJson) || {};
    const latestRun = row.runId != null || row.runStatus != null
      ? {
        runId: row.runId,
        ordinal: row.runOrdinal,
        status: row.runStatus,
        requestedAt: row.runRequestedAt,
        completedAt: row.runCompletedAt,
        payloadJson: row.runPayloadJson,
      }
      : null;
    const runPayload = latestRun ? safeJsonParse(latestRun.payloadJson) || {} : {};

    const nativeId = (typeof ptPayload?.nativeThreadRef?.nativeId === 'string' && ptPayload.nativeThreadRef.nativeId.trim())
      || (typeof row.attemptNative === 'string' && row.attemptNative.trim())
      || row.threadId;
    const sessionId = `zai-${nativeId}`;

    const archivedAt = (typeof row.archivedAt === 'string' && row.archivedAt.trim())
      || (typeof threadPayload.archivedAt === 'string' && threadPayload.archivedAt.trim())
      || null;
    const deletedAt = (typeof row.deletedAt === 'string' && row.deletedAt.trim())
      || (typeof threadPayload.deletedAt === 'string' && threadPayload.deletedAt.trim())
      || null;
    const isArchivedOrDeleted = Boolean(archivedAt || deletedAt);

    // Run lifecycle: honor explicit terminal run status; only fall back to
    // provider_threads.status === 'active' when no run lifecycle row exists.
    const runStatus = latestRun && typeof latestRun.status === 'string' && latestRun.status.trim()
      ? latestRun.status.trim().toLowerCase()
      : null;
    const runActive = Boolean(runStatus && T3_ACTIVE_RUN_STATUS_SET.has(runStatus));
    const ptActive = !runStatus && String(row.ptStatus || '').toLowerCase() === 'active';
    const isLive = !isArchivedOrDeleted && (runActive || ptActive);

    const modelSelection = runPayload?.modelSelection || threadPayload?.modelSelection || null;
    const model = (typeof modelSelection?.model === 'string' && modelSelection.model.trim()) || 'glm';
    const reasoningEffort = extractThoughtLevel(modelSelection);

    const rawProject = (typeof threadPayload.worktreePath === 'string' && threadPayload.worktreePath.trim())
      || (typeof row.workspaceRoot === 'string' && row.workspaceRoot.trim())
      || null;
    const project = rawProject ? (normalizeProjectPath(rawProject) || rawProject) : null;
    const gitBranch = typeof threadPayload.branch === 'string' && threadPayload.branch.trim()
      ? threadPayload.branch.trim().slice(0, 256)
      : null;

    const rawTitle = typeof row.title === 'string' ? row.title.trim().slice(0, 128) : '';
    const userNamed = threadPayload.titleRenamed === true;

    // Parent lineage
    let parentSessionId = null;
    let agentType = 'main';
    let subagentKind = null;
    if (isSubagentLineage(threadPayload.lineage)) {
      const parentAttempt = latestAttemptByThread.get(threadPayload.lineage.parentThreadId.trim());
      const resolvedParent = parentAttempt ? parentSessionIdFor(parentAttempt.provider, parentAttempt.native) : null;
      if (resolvedParent) {
        parentSessionId = resolvedParent;
        agentType = 'sub-agent';
        subagentKind = 'delegate';
      }
    }

    // Token usage from aggregated provider_turns + contextUsage from provider_threads
    const turnSummary = tokenSummaryByThread.get(row.threadId) || null;
    const totalUncachedInput = Math.max(0, Number(turnSummary?.totalUncachedInput) || 0);
    const totalOutput = Math.max(0, Number(turnSummary?.totalOutput) || 0);
    const totalCacheRead = Math.max(0, Number(turnSummary?.totalCacheRead) || 0);
    const totalReasoning = Math.max(0, Number(turnSummary?.totalReasoning) || 0);
    const usageTurnCount = Math.max(0, Number(turnSummary?.usageTurnCount) || 0);
    const lastTurnTotalInput = Math.max(0, Number(turnSummary?.lastTurnTotalInput) || 0);

    const ctxUsage = ptPayload?.contextUsage;
    const contextWindowMax = (Number.isFinite(Number(ctxUsage?.maxTokens)) && Number(ctxUsage.maxTokens) > 0)
      ? Number(ctxUsage.maxTokens)
      : (contextWindowForModel(model, 'zai') || 1_000_000);
    const contextWindow = (Number.isFinite(Number(ctxUsage?.usedTokens)) && Number(ctxUsage.usedTokens) > 0)
      ? Number(ctxUsage.usedTokens)
      : lastTurnTotalInput;

    const tokenUsage = usageTurnCount > 0 || contextWindow > 0 ? {
      availability: usageTurnCount > 0 ? 'observed' : 'unavailable',
      input: totalUncachedInput,
      output: totalOutput,
      totalInput: totalUncachedInput,
      totalOutput: totalOutput,
      cacheRead: totalCacheRead,
      cacheCreate: 0,
      cacheWrite: 0,
      reasoningTokens: totalReasoning,
      reasoningInOutput: true,
      turnCount: usageTurnCount,
      contextWindow,
      contextWindowMax,
    } : null;

    // Turn items reduction
    const items = itemsByThread.get(row.threadId) || [];
    const transcript = createGlmTranscript({ sessionId, project, alternatePathField: 'filePath', multiEdit: true });
    let pendingTool = null;
    let pendingSince = null;
    let errorItem = null;
    let latestItemTs = 0;

    for (const itemRow of items) {
      const p = safeJsonParse(itemRow.payloadJson) || {};
      const itemType = itemRow.type || p.type || '';
      const itemStatus = String(itemRow.status || p.status || '').toLowerCase();
      const startedAt = parseTs(p.startedAt);
      const completedAt = parseTs(p.completedAt);
      const updatedAt = parseTs(itemRow.updatedAt || p.updatedAt);
      const itemTs = Math.max(completedAt, updatedAt, startedAt);
      if (itemTs > latestItemTs) latestItemTs = itemTs;

      const isActiveItem = isLive && T3_ACTIVE_ITEM_STATUSES.has(itemStatus)
        && (!latestRun || !itemRow.runId || itemRow.runId === latestRun.runId);

      const title = typeof p.title === 'string' ? p.title.slice(0, 160) : '';
      const toolTs = startedAt || itemTs || 0;
      const actionId = p.nativeItemRef?.nativeId || `item-${itemRow.ordinal}`;
      let tool;
      let summary;
      let toolMetadata;

      if (itemType === 'command_execution') {
        const command = typeof p.input === 'string' ? p.input : '';
        tool = 'run_command';
        summary = command ? summarizeGlmCommand(command) : title;
        toolMetadata = {
          ...(Number.isFinite(Number(p.exitCode)) ? { toolExitCode: Number(p.exitCode) } : {}),
          ...(startedAt && completedAt && completedAt >= startedAt ? { durationMs: completedAt - startedAt } : {}),
        };
        if (itemStatus === 'completed' || itemStatus === 'failed') {
          const hasExit = p.exitCode != null && Number.isFinite(Number(p.exitCode));
          const exitCode = hasExit ? Number(p.exitCode) : (itemStatus === 'failed' ? 1 : null);
          const doneAt = completedAt || updatedAt || startedAt;
          const output = typeof p.output === 'string' ? p.output : '';
          transcript.completeCommand({
            tool,
            summary,
            command,
            callId: p.nativeItemRef?.nativeId || p.id || `ord-${itemRow.ordinal}`,
            startedAt: startedAt || doneAt,
            completedAt: doneAt,
            exitCode,
            exitCodeSource: hasExit ? 'exit' : 'flag',
            durationMs: startedAt && doneAt >= startedAt ? doneAt - startedAt : null,
            noOutput: typeof p.output === 'string' ? output.trim().length === 0 : null,
            output,
          });
        }
      } else if (itemType === 'file_change') {
        const fileName = typeof p.fileName === 'string' ? p.fileName
          : typeof p.path === 'string' ? p.path : p.file_path;
        tool = 'write_file';
        summary = typeof fileName === 'string' && fileName ? path.basename(fileName) : title;
        if (typeof fileName === 'string') transcript.addPath(fileName, 'write', itemTs);
      } else if (itemType === 'dynamic_tool') {
        const rawToolName = typeof p.toolName === 'string' ? p.toolName.trim() : '';
        const input = p.input && typeof p.input === 'object' ? p.input : null;
        if (Array.isArray(input?.todos)) {
          tool = 'todowrite';
          summary = transcript.addTodos(input.todos, itemTs, actionId, rawToolName.slice(0, 160));
        } else {
          tool = rawToolName || 'dynamic_tool';
          transcript.addToolPath(tool.toLowerCase(), input, itemTs);
          summary = summarizeToolInput(input || p.title, { maxLength: 160 }) || title;
        }
      } else if (itemType === 'web_search') {
        const query = Array.isArray(p.patterns) && typeof p.patterns[0] === 'string'
          ? p.patterns[0]
          : (typeof p.query === 'string' ? p.query : (typeof p.title === 'string' ? p.title : ''));
        tool = 'web_search';
        summary = query.trim().slice(0, 160);
      } else if (itemType === 'reasoning') {
        transcript.addDialogue('thinking', p.text, itemTs, actionId);
      } else if (itemType === 'assistant_message') {
        transcript.addDialogue('assistant', p.text, itemTs, actionId);
      } else if (itemType === 'error' && (!latestRun || !itemRow.runId || itemRow.runId === latestRun.runId)) {
        errorItem = {
          kind: typeof p.failure?.class === 'string' && p.failure.class.trim() ? p.failure.class.trim() : 'provider_error',
          status: Number.isFinite(Number(p.failure?.code)) ? Number(p.failure.code) : null,
          at: itemTs || null,
        };
      }
      if (tool) {
        transcript.addTool(tool, summary, toolTs, toolMetadata);
        if (isActiveItem) {
          pendingTool = tool;
          pendingSince = toolTs || null;
        }
      }
    }

    const {
      dialogueCandidates, workingSet, lastResults, gitEvents, toolHistory, todos, lastTool, lastToolInput,
      lastMessage: itemMessage,
    } = transcript.finish();
    let lastMessage = itemMessage;

    // Messages & lastPrompt
    const rawMessages = messagesByThread.get(row.threadId) || [];
    let lastPrompt = null;
    const detailMessages = detailTarget ? [] : null;
    for (const msgRow of rawMessages) {
      const mp = detailTarget ? safeJsonParse(msgRow.payloadJson) || {} : msgRow;
      const role = msgRow.role || msgRow.payloadRole || mp.role || 'assistant';
      const text = typeof mp.text === 'string' ? mp.text : '';
      const ts = detailTarget ? parseTs(msgRow.updatedAt || msgRow.createdAt) : null;
      if (role === 'user') {
        const cleaned = cleanT3UserPrompt(text);
        if (cleaned) lastPrompt = cleaned;
        if (cleaned) detailMessages?.push({ role: 'user', text: cleaned.slice(0, 1200), ts });
      } else if (role === 'assistant' && text.trim()) {
        if (!lastMessage) lastMessage = text.trim().slice(0, 400);
        detailMessages?.push({ role: 'assistant', text: text.trim().slice(0, 1600), ts });
      }
    }

    // Run lifecycle & turn state
    const turnStartedAt = parseTs(runPayload.startedAt || latestRun?.requestedAt) || null;
    const runCompletedAt = parseTs(latestRun?.completedAt || runPayload.completedAt) || null;
    const runEnded = T3_ENDED_RUN_STATUSES.has(runStatus);
    const runActivity = Math.max(
      runCompletedAt || 0,
      turnStartedAt || 0,
      parseTs(latestRun?.requestedAt),
      latestItemTs,
    );
    // Thread metadata can be refreshed in bulk long after a run finishes.
    const lastActivity = runEnded
      ? runActivity
      : Math.max(runActivity, parseTs(row.threadUpdatedAt), parseTs(row.ptUpdatedAt));

    let turn;
    if (isLive && runStatus === 'waiting') {
      turn = deriveTurnState({
        pendingTool: pendingTool || lastTool || 'waiting',
        pendingSince: pendingSince || turnStartedAt || lastActivity,
      });
    } else if (isLive) {
      if (pendingTool) {
        turn = deriveTurnState({ pendingTool, pendingSince: pendingSince || turnStartedAt || lastActivity });
      } else {
        turn = deriveTurnState({ turnEnded: false });
      }
    } else if (runEnded) {
      turn = deriveTurnState({ turnEnded: true, turnEndedAt: runCompletedAt || lastActivity || null });
    } else {
      turn = deriveTurnState({ known: false });
    }

    const lastTurnDurationMs = runStatus === 'completed' && turnStartedAt && runCompletedAt && runCompletedAt >= turnStartedAt
      ? runCompletedAt - turnStartedAt
      : null;

    const apiError = runStatus && T3_FAILED_RUN_STATUSES.has(runStatus)
      ? (errorItem || { kind: 'provider_error', status: null, at: runCompletedAt || lastActivity || null })
      : null;

    records.push({
      threadId: row.threadId,
      parentThreadId: isSubagentLineage(threadPayload.lineage) ? threadPayload.lineage.parentThreadId.trim() : null,
      nativeId,
      isLive,
      isArchivedOrDeleted,
      lastActivity,
      dialogueCandidates,
      session: {
        sessionId,
        provider: 'zai',
        agentId: nativeId,
        agentType,
        agentName: rawTitle || null,
        userNamed,
        headless: Boolean(parentSessionId),
        model,
        reasoningEffort,
        status: 'active',
        lastActivity,
        project,
        gitBranch,
        ...turn,
        turnStartedAt,
        lastTurnDurationMs,
        apiError,
        lastTool,
        lastToolInput,
        lastMessage,
        lastPrompt,
        dialogue: null,
        workingSet,
        lastResults,
        gitEvents,
        todos,
        tokenUsage,
        contextWindowMax,
        parentSessionId,
        rootSessionId: parentSessionId,
        subagentKind,
        signalSource: 'transcript',
      },
      detail: detailTarget ? createDetailResponse({
        provider: 'zai',
        sessionId,
        project: project || '',
        agentName: rawTitle || null,
        toolHistory,
        messages: detailMessages.slice(-50),
        tokenUsage,
        gitEvents,
      }) : null,
    });
  }

  return records;
}

function readT3AcpGlmSessions(activeThresholdMs, { now = Date.now(), keepSessionIds = null, source = 'all' } = {}) {
  const threshold = activeThresholdMs == null ? null : Math.max(0, Number(activeThresholdMs) || 0);
  const cutoffMs = threshold == null ? null : (now - threshold);
  const keepNativeIds = normalizeKeepGlmNativeIds(keepSessionIds);
  const bySessionId = new Map();
  for (const dbPath of resolveSourceDbPaths(source)) {
    const records = readCachedAcpGlmDiscoveryRecordsForPath(dbPath, queryT3AcpGlmRecords, { cutoffMs, keepNativeIds });
    for (const record of records) {
      if (record.isArchivedOrDeleted) continue;
      const keep = record.isLive || Boolean(keepSessionIds?.has(record.session.sessionId));
      if (!keep && threshold != null && (now - record.lastActivity > threshold)) continue;
      const dialogue = pickDialogue(record.dialogueCandidates, { now });
      const session = sessionFromFiles({
        ...record.session,
        dialogue: dialogue ? { ...dialogue } : null,
        workingSet: record.session.workingSet.map(item => ({ ...item })),
        lastResults: record.session.lastResults.map(item => ({ ...item })),
        gitEvents: record.session.gitEvents.slice(),
        todos: record.session.todos.map(item => ({ ...item })),
        tokenUsage: record.session.tokenUsage ? { ...record.session.tokenUsage } : null,
      }, dbPath);
      const prev = bySessionId.get(session.sessionId);
      if (!prev || (session.lastActivity || 0) >= (prev.lastActivity || 0)) {
        bySessionId.set(session.sessionId, session);
      }
    }
  }
  return [...bySessionId.values()].sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0));
}

function readT3AcpGlmSessionDetail(nativeId, project = null, { source = 'all' } = {}) {
  const target = String(nativeId || '').trim().toLowerCase();
  if (!target) return null;
  // Prefer Hobotnica over T3 when both exist so the active harness wins.
  const paths = resolveSourceDbPaths(source).slice().reverse();
  for (const dbPath of paths) {
    const records = cachedStateQuery(dbPath, `acpGlmDetail:${target}`, (db, schema) => queryT3AcpGlmRecords(db, schema, {
      cutoffMs: null,
      keepNativeIds: [],
      includeArchived: true,
      detailTarget: target,
    }), []);
    const match = records.find(r => r.nativeId.toLowerCase() === target || r.threadId.toLowerCase() === target);
    if (!match) continue;
    return {
      ...match.detail,
      project: match.detail.project || project || '',
      toolHistory: match.detail.toolHistory.map(item => ({ ...item })),
      messages: match.detail.messages.map(item => ({ ...item })),
      gitEvents: match.detail.gitEvents.slice(),
      tokenUsage: match.detail.tokenUsage ? { ...match.detail.tokenUsage } : null,
    };
  }
  return null;
}

module.exports = {
  cleanT3UserPrompt,
  readT3AcpGlmSessionDetail,
  readT3AcpGlmSessions,
};
