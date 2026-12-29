/**
 * OpenCode adapter
 * Data source: ~/.local/share/opencode/opencode.db
 *
 * OpenCode stores session metadata in SQLite:
 *   session: id, parent_id, directory, title, agent, model, token totals, time_updated
 *   part: structured tool/text/reasoning/step rows keyed by session_id
 *   message: role metadata keyed by session_id
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { MODEL_REVISION, contextWindowForModel } = require('../src/config/models.generated.js');
const { frozenGitEventFields, dedupeGitEvents, extractGitEventsFromCommandSource, resolveRepoIdentity, stableHash } = require('./gitEvents');
const {
  createDetailResponse,
  normalizeCacheTokens,
  summarizeToolInput: summarizeSharedToolInput,
  noteReadFailure,
  sessionFromFiles,
  statCacheKey,
} = require('./shared');
const { createSqliteReader } = require('./lib/t3StateDb');
const { makeDialogue, pickDialogue } = require('./dialogue');
const { resumeCommand } = require('./lib/resumeCommand');
const { deriveTurnState, selectPendingTool } = require('./turnState');
const { TOOL_RESULT_LIMIT, toolResultId, toolResultLocation } = require('./toolResults');

const OPENCODE_CONFIG_DIR = process.env.CLAUDEVILLE_OPENCODE_CONFIG_DIR
  || path.join(os.homedir(), '.config', 'opencode');
const OPENCODE_STATE_DIR = process.env.CLAUDEVILLE_OPENCODE_STATE_DIR
  || path.join(os.homedir(), '.local', 'share', 'opencode');
const OPENCODE_DB = process.env.CLAUDEVILLE_OPENCODE_DB
  || path.join(OPENCODE_STATE_DIR, 'opencode.db');

const ACTIVE_SESSION_LIMIT = 1_024;
const WAL_REQUERY_MS = 2_000;
const PART_SESSION_BATCH = 16;
const RECENT_PART_LIMIT = 100;
const DETAIL_PART_LIMIT = 300;
const DETAIL_TOOL_LIMIT = 15;
const DETAIL_MESSAGE_OUTPUT_LIMIT = 5;
const DIALOGUE_CANDIDATE_LIMIT = 8;
const OPENCODE_TOOL_INPUT_FIELDS = Object.freeze([
  'description',
  'command',
  'cmd',
  'path',
  'filePath',
  'file_path',
  'pattern',
  'query',
  'prompt',
  'url',
]);
const OPENCODE_CACHE_FIELD_MAP = Object.freeze({
  cacheRead: ['tokens_cache_read'],
  cacheCreate: ['tokens_cache_write'],
});
const SESSION_FIELDS = `s.id, s.parent_id, s.directory, s.title, s.version, s.agent, s.model, s.cost,
         s.tokens_input, s.tokens_output, s.tokens_reasoning, s.tokens_cache_read,
         s.tokens_cache_write, s.time_created, s.time_updated, p.worktree`;

// Rank on clocks alone. A streaming part can promote a session from outside
// the visible set even when its parent session has not been touched.
const ACTIVE_SESSION_CANDIDATE_SQL = `
  WITH candidates AS (
    SELECT s.id FROM session s WHERE s.time_archived IS NULL AND s.time_updated >= :cutoff
    UNION
    SELECT session_id FROM part WHERE time_updated >= :cutoff
  )
  SELECT ${SESSION_FIELDS},
         COUNT(candidate_part.rowid) AS partCount, MAX(candidate_part.rowid) AS lastPart,
         MAX(candidate_part.time_updated) AS partUpdated,
         COALESCE(SUM(LENGTH(candidate_part.data)), 0) AS partBytes,
         MAX(s.time_updated, COALESCE(MAX(candidate_part.time_updated), 0)) AS latestActivity
  FROM session s
  LEFT JOIN project p ON p.id = s.project_id
  LEFT JOIN part candidate_part ON candidate_part.session_id = s.id
  WHERE s.time_archived IS NULL AND s.id IN (SELECT id FROM candidates)
  GROUP BY s.id
  ORDER BY latestActivity DESC, s.id
  LIMIT :limit
`;

const reader = createSqliteReader(OPENCODE_DB);
let hits = 0;
let misses = 0;
let activeCount = 0;
let walNotified = false;

function readDatabase(read, fallback) {
  try {
    const db = reader.sync(true);
    if (db) return db.snapshot(() => read(db));
  } catch (error) {
    reader.close();
    noteReadFailure(error, OPENCODE_DB);
  }
  activeCount = 0;
  return fallback;
}

function parseJson(value, fallback = null) {
  if (value && typeof value === 'object') return value;
  if (!value || typeof value !== 'string') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function parseModel(rawModel) {
  const parsed = typeof rawModel === 'string' ? parseJson(rawModel, null) : rawModel;
  if (!parsed || typeof parsed !== 'object') {
    return {
      providerID: null,
      modelID: String(rawModel || 'opencode'),
      variant: null,
      label: String(rawModel || 'opencode'),
    };
  }

  const providerID = parsed.providerID || parsed.providerId || parsed.provider || null;
  const modelID = parsed.id || parsed.modelID || parsed.modelId || parsed.model || null;
  return {
    providerID,
    modelID,
    variant: parsed.variant || null,
    label: providerID && modelID ? `${providerID}/${modelID}` : (modelID || providerID || 'opencode'),
  };
}

function normalizeToolName(tool) {
  const raw = String(tool || '').trim();
  const key = raw.toLowerCase().replace(/[_-]/g, '');
  const map = {
    bash: 'Bash',
    shell: 'Bash',
    todowrite: 'TodoWrite',
    todoread: 'TaskList',
    read: 'Read',
    edit: 'Edit',
    write: 'Write',
    grep: 'Grep',
    glob: 'Glob',
    list: 'LS',
    ls: 'LS',
    webfetch: 'WebFetch',
    websearch: 'WebSearch',
    patch: 'apply_patch',
  };
  return map[key] || raw || 'unknown';
}

function compactText(value, maxLength = 80) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > maxLength ? `${text.slice(0, Math.max(1, maxLength - 3))}...` : text;
}

function summarizeToolInput(input, { maxLength = 80 } = {}) {
  return summarizeSharedToolInput(input, {
    fields: OPENCODE_TOOL_INPUT_FIELDS,
    maxLength,
    missingValue: '',
    emptyObjectValue: '',
    requireTruthyField: false,
    compactWhitespace: true,
    ellipsis: true,
    falseyAsEmpty: true,
    stringFallback: 'string',
    objectFallback: 'json',
  });
}

function tokenUsageFromSession(row, parts = []) {
  const latestStep = latestStepFinish(parts);
  const contextWindow = Number(latestStep?.data?.tokens?.total) || 0;
  const turnCount = parts.filter(part => part.type === 'step-finish').length;
  const input = Number(row.tokens_input) || 0;
  const output = Number(row.tokens_output) || 0;
  const cacheTokens = normalizeCacheTokens(row, OPENCODE_CACHE_FIELD_MAP);
  const cacheRead = cacheTokens.cacheRead;
  const cacheWrite = cacheTokens.cacheCreate;

  return {
    availability: row.tokens_input != null && row.tokens_output != null ? 'observed'
      : row.tokens_input != null || row.tokens_output != null ? 'partial' : 'unavailable',
    input,
    output,
    cacheRead,
    cacheCreate: cacheWrite,
    cacheWrite,
    totalInput: input,
    totalOutput: output,
    contextWindow,
    contextWindowMax: contextLimitForModel(parseModel(row.model).label),
    turnCount,
    // OpenCode stores reasoning separately from output (message totals sum
    // input + output + reasoning + cache), so it is additional billable spend.
    reasoningTokens: Number(row.tokens_reasoning) || 0,
    reportedCost: Number(row.cost) || 0,
  };
}

function contextLimitForModel(model) {
  if (!model) return 0;
  return contextWindowForModel(model, 'opencode') || 0;
}

function latestStepFinish(parts) {
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i]?.type === 'step-finish') return parts[i];
  }
  return null;
}

function normalizePartRow(row) {
  const data = row.data ? parseJson(row.data, {}) : normalizeProjectedPartData(row);
  return {
    id: row.id,
    messageId: row.message_id,
    sessionId: row.session_id,
    role: row.role || null,
    messageCompleted: Number(row.message_completed) || null,
    timeCreated: Number(row.time_created) || 0,
    timeUpdated: Number(row.time_updated) || 0,
    type: data?.type || null,
    data,
  };
}

function normalizeProjectedPartData(row) {
  const input = {};
  const inputFields = {
    description: row.input_description,
    command: row.input_command,
    cmd: row.input_cmd,
    workdir: row.input_workdir,
    path: row.input_path,
    filePath: row.input_file_path || row.input_file_path_legacy,
    file_path: row.input_file_path_legacy || row.input_file_path,
    pattern: row.input_pattern,
    query: row.input_query,
    prompt: row.input_prompt,
    url: row.input_url,
  };
  for (const [key, value] of Object.entries(inputFields)) {
    if (value != null && value !== '') input[key] = value;
  }
  const state = {};
  if (input && Object.keys(input).length) state.input = input;
  if (row.state_status) state.status = row.state_status;
  if (row.state_output) state.output = row.state_output;
  if (row.state_exit != null || row.state_stderr) {
    state.metadata = {};
    if (row.state_exit != null) state.metadata.exit = Number(row.state_exit);
    if (row.state_stderr) state.metadata.stderr = row.state_stderr;
  }
  if (row.state_time_start != null || row.state_time_end != null) {
    state.time = {};
    if (row.state_time_start != null) state.time.start = Number(row.state_time_start);
    if (row.state_time_end != null) state.time.end = Number(row.state_time_end);
  }

  const data = {
    type: row.part_type || null,
    tool: row.tool || null,
    text: row.text || null,
    callID: row.call_id || null,
    reason: row.finish_reason || null,
  };
  if (Object.keys(state).length) data.state = state;
  if (row.tokens_total != null) data.tokens = { total: Number(row.tokens_total) || 0 };
  return data;
}

function partProjectionSelect() {
  return `
    p.id,
    p.message_id,
    p.session_id,
    p.time_created,
    p.time_updated,
    json_extract(m.data, '$.role') AS role,
    json_extract(m.data, '$.time.completed') AS message_completed,
    json_extract(p.data, '$.type') AS part_type,
    json_extract(p.data, '$.tool') AS tool,
    substr(json_extract(p.data, '$.text'), 1, 1200) AS text,
    json_extract(p.data, '$.callID') AS call_id,
    substr(json_extract(p.data, '$.state.input.description'), 1, 240) AS input_description,
    substr(json_extract(p.data, '$.state.input.command'), 1, 2400) AS input_command,
    substr(json_extract(p.data, '$.state.input.cmd'), 1, 2400) AS input_cmd,
    substr(json_extract(p.data, '$.state.input.path'), 1, 800) AS input_path,
    substr(json_extract(p.data, '$.state.input.filePath'), 1, 800) AS input_file_path,
    substr(json_extract(p.data, '$.state.input.file_path'), 1, 800) AS input_file_path_legacy,
    substr(json_extract(p.data, '$.state.input.pattern'), 1, 400) AS input_pattern,
    substr(json_extract(p.data, '$.state.input.query'), 1, 400) AS input_query,
    substr(json_extract(p.data, '$.state.input.prompt'), 1, 800) AS input_prompt,
    substr(json_extract(p.data, '$.state.input.url'), 1, 800) AS input_url,
    substr(json_extract(p.data, '$.state.input.workdir'), 1, 4096) AS input_workdir,
    substr(COALESCE(json_extract(p.data, '$.state.output'), json_extract(p.data, '$.state.metadata.output'),
      json_extract(p.data, '$.state.error')), -65536) AS state_output,
    substr(json_extract(p.data, '$.state.metadata.stderr'), 1, 200) AS state_stderr,
    json_extract(p.data, '$.state.status') AS state_status,
    json_extract(p.data, '$.state.metadata.exit') AS state_exit,
    json_extract(p.data, '$.state.time.start') AS state_time_start,
    json_extract(p.data, '$.state.time.end') AS state_time_end,
    json_extract(p.data, '$.reason') AS finish_reason,
    json_extract(p.data, '$.tokens.total') AS tokens_total
  `;
}

// Rank only keys. Large part JSON and its message join are needed for
// at most the newest 100 rows of each changed session.
function recentPartsQuery() {
  return `
    WITH ranked AS (
      SELECT p.rowid AS rid,
             ROW_NUMBER() OVER (PARTITION BY p.session_id ORDER BY p.time_created DESC, p.id DESC) AS rn
      FROM part p
      WHERE p.session_id IN (SELECT value FROM json_each(:ids))
    )
    SELECT ${partProjectionSelect()}
    FROM ranked r JOIN part p ON p.rowid = r.rid
    LEFT JOIN message m ON m.id = p.message_id
    WHERE r.rn <= :limit
    ORDER BY p.session_id ASC, p.time_created ASC, p.id ASC
  `;
}

// A failed or aborted reply may have no parts at all; the error sits on the
// message. Only the newest message of a session can still be the turn's end.
const FAILED_MESSAGE_SQL = `
  WITH ranked AS (
    SELECT m.rowid AS rid,
           ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.time_created DESC, m.id DESC) AS rn
    FROM message m
    WHERE m.session_id IN (SELECT value FROM json_each(:ids))
  )
  SELECT m.session_id, m.time_created,
         json_extract(m.data, '$.error.name') AS name,
         json_extract(m.data, '$.error.data.statusCode') AS status,
         json_extract(m.data, '$.time.completed') AS completed
  FROM ranked r JOIN message m ON m.rowid = r.rid
  WHERE r.rn = 1 AND json_extract(m.data, '$.error.name') IS NOT NULL
`;

function messageColumns(db) {
  if (!db.messageColumns) {
    db.messageColumns = new Set(db.prepare('PRAGMA table_info(message)').all().map(col => col?.name));
  }
  return db.messageColumns;
}

function getRecentPartsForSessions(db, ids) {
  const parts = new Map(ids.map(id => [id, []]));
  if (!ids.length) return parts;
  const rows = db.prepare(recentPartsQuery()).all({ ids: JSON.stringify(ids), limit: RECENT_PART_LIMIT });
  for (const row of rows) parts.get(row.session_id).push(normalizePartRow(row));
  if (!messageColumns(db).has('time_created')) return parts;
  for (const failed of db.prepare(FAILED_MESSAGE_SQL).all({ ids: JSON.stringify(ids) })) {
    parts.get(failed.session_id).push({
      type: 'message-error',
      timeCreated: Number(failed.time_created),
      data: {
        name: String(failed.name),
        status: Number(failed.status) || null,
        completedAt: Number(failed.completed) || null,
      },
    });
  }
  return parts;
}

function getAllRecentPartsForSession(db, sessionId, limit = RECENT_PART_LIMIT) {
  const rows = db.prepare(`
    SELECT ${partProjectionSelect()}
    FROM part p
    LEFT JOIN message m ON m.id = p.message_id
    WHERE p.session_id = :sessionId
    ORDER BY p.time_created DESC, p.id DESC
    LIMIT :limit
  `).all({ sessionId, limit });
  return rows.map(normalizePartRow).reverse();
}

function getLastTool(parts) {
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part.type !== 'tool') continue;
    const tool = normalizeToolName(part.data.tool);
    const stateInput = part.data.state?.input || part.data.input || {};
    return {
      lastTool: tool,
      lastToolInput: summarizeToolInput(stateInput, { maxLength: 60 }),
    };
  }
  return { lastTool: null, lastToolInput: null };
}

function getLastMessage(parts) {
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part.type !== 'text') continue;
    const text = compactText(part.data.text, 80);
    if (text) return text;
  }
  return null;
}

function getOpenCodeTurnState(parts) {
  const projectedParts = Array.isArray(parts) ? parts : [];
  if (!projectedParts.length) {
    return {
      ...deriveTurnState({ known: false }),
      apiError: null,
      turnStartedAt: null,
    };
  }

  let turnStartIndex = 0;
  let turnStartedAt = null;
  for (let i = projectedParts.length - 1; i >= 0; i--) {
    const part = projectedParts[i];
    if (String(part?.role || '').toLowerCase() !== 'user') continue;
    turnStartIndex = i;
    turnStartedAt = observedAtForPart(part);
    break;
  }

  const currentTurn = projectedParts.slice(turnStartIndex);
  const pendingCalls = [];
  for (const part of currentTurn) {
    if (part?.type !== 'tool') continue;
    const status = String(part.data?.state?.status || '').toLowerCase();
    if (status !== 'pending' && status !== 'running') continue;
    pendingCalls.push({
      tool: normalizeToolName(part.data?.tool),
      since: Number(part.data?.state?.time?.start) || observedAtForPart(part),
    });
  }
  const selectedPending = selectPendingTool(pendingCalls, 'opencode');
  let pendingTool = selectedPending?.tool || null;
  let pendingSince = selectedPending?.since || null;

  const failure = currentTurn.find(part => part?.type === 'message-error') || null;
  if (failure) pendingTool = pendingSince = null;

  let lastFinish = null;
  let lastAssistantText = null;
  for (const part of currentTurn) {
    // Message completion can close an individual tool step, not the turn.
    if (part?.type === 'step-start' || part?.type === 'tool') {
      lastFinish = null;
      lastAssistantText = null;
    }
    if (part?.type === 'step-finish') {
      lastFinish = part;
      lastAssistantText = null;
    }
    if (part?.type === 'text' && modelAuthoredRole(part.role) && compactText(part.data?.text)) {
      lastAssistantText = part;
    }
  }
  const finishReason = String(lastFinish?.data?.reason || '').toLowerCase();
  const hasTerminalFinish = Boolean(
    lastFinish && finishReason !== 'tool-calls' && finishReason !== 'tool_calls',
  );
  const hasCompletedMessage = Boolean(lastAssistantText?.messageCompleted);
  const turnEnded = !!failure || (!pendingTool && (hasTerminalFinish || hasCompletedMessage));
  const turnEndedAt = failure
    ? failure.data.completedAt || observedAtForPart(failure)
    : (hasTerminalFinish ? observedAtForPart(lastFinish) : null)
      || lastAssistantText?.messageCompleted
      || observedAtForPart(lastAssistantText);
  // An abort is the operator's own doing: the turn is over, nothing errored.
  const apiError = failure && failure.data.name !== 'MessageAbortedError'
    ? { kind: failure.data.name, status: failure.data.status, at: turnEndedAt }
    : null;

  return {
    ...deriveTurnState({
      pendingTool,
      pendingSince,
      turnEnded,
      turnEndedAt,
      provider: 'opencode',
    }),
    apiError,
    turnStartedAt,
  };
}

function providerCostFromRow(row) {
  if (row?.cost == null || row.cost === '') return null;
  const usd = Number(row.cost);
  if (!Number.isFinite(usd) || usd < 0) return null;
  return {
    usd,
    availability: 'observed',
    source: 'provider',
    rateMatch: null,
    rateRevision: MODEL_REVISION,
    unknownModel: false,
  };
}

function observedAtForPart(part) {
  if (!part || typeof part !== 'object') return null;
  for (const value of [part.timeCreated, part.timeUpdated]) {
    if (value == null || value === '') continue;
    const timestamp = Number(value);
    if (Number.isFinite(timestamp) && timestamp > 0) return timestamp;
  }
  return null;
}

function actionIdForPart(part) {
  if (!part || typeof part !== 'object') return null;
  const callId = part.data && typeof part.data === 'object' ? part.data.callID : null;
  if (callId != null && String(callId).trim()) return callId;
  if (part.id != null && String(part.id).trim()) return part.id;
  return null;
}

function modelAuthoredRole(role) {
  if (typeof role !== 'string') return false;
  const normalized = role.trim().toLowerCase();
  return normalized === 'assistant' || normalized === 'model';
}

function toolInputForPart(part) {
  if (!part || typeof part !== 'object' || !part.data || typeof part.data !== 'object') {
    return null;
  }
  const state = part.data.state;
  if (state && typeof state === 'object' && state.input && typeof state.input === 'object') {
    return state.input;
  }
  if (part.data.input && typeof part.data.input === 'object') return part.data.input;
  return null;
}

function getDialogueCandidates(parts, project) {
  const candidates = [];
  const counts = { intent: 0, thinking: 0, assistant: 0 };
  const projectedParts = Array.isArray(parts) ? parts : [];

  for (let i = projectedParts.length - 1; i >= 0; i--) {
    const part = projectedParts[i];
    if (!part || typeof part !== 'object') continue;

    let text = '';
    let kind = null;
    let source = null;
    if (part.type === 'reasoning') {
      text = part.data && typeof part.data.text === 'string' ? part.data.text : '';
      if (!text.trim()) continue;
      kind = 'thinking';
      source = 'opencode.reasoning';
    } else if (part.type === 'text') {
      if (!modelAuthoredRole(part.role)) continue;
      text = part.data && typeof part.data.text === 'string' ? part.data.text : '';
      if (!text.trim()) continue;
      kind = 'assistant';
      source = 'opencode.message';
    } else if (part.type === 'tool') {
      const input = toolInputForPart(part);
      const description = input && typeof input.description === 'string'
        ? input.description
        : '';
      if (!description.trim()) continue;
      text = description;
      kind = 'intent';
      source = 'opencode.tool.description';
    } else {
      continue;
    }

    if (counts[kind] >= DIALOGUE_CANDIDATE_LIMIT) continue;
    const observedAt = observedAtForPart(part);
    if (!observedAt) continue;
    const candidate = makeDialogue({
      text,
      kind,
      source,
      observedAt,
      actionId: actionIdForPart(part),
      project,
    });
    if (candidate) {
      candidates.push(candidate);
      counts[kind]++;
    }

    if (
      counts.intent >= DIALOGUE_CANDIDATE_LIMIT
      && counts.thinking >= DIALOGUE_CANDIDATE_LIMIT
      && counts.assistant >= DIALOGUE_CANDIDATE_LIMIT
    ) {
      break;
    }
  }

  return candidates;
}

function getTextMessages(parts, maxItems = DETAIL_MESSAGE_OUTPUT_LIMIT) {
  const messages = [];
  for (const part of parts) {
    if (part.type !== 'text') continue;
    const text = compactText(part.data.text, 200);
    if (!text) continue;
    messages.push({
      role: part.role || 'assistant',
      text,
      ts: part.timeCreated,
    });
  }
  return messages.slice(-maxItems);
}

function getToolHistory(parts, maxItems = DETAIL_TOOL_LIMIT) {
  const tools = [];
  for (const part of parts) {
    if (part.type !== 'tool') continue;
    const state = part.data.state || {};
    const stateInput = state.input || part.data.input || {};
    const item = {
      tool: normalizeToolName(part.data.tool),
      detail: summarizeToolInput(stateInput, { maxLength: 80 }),
      ts: part.timeCreated,
    };
    const exitCode = Number(state.metadata?.exit ?? state.exitCode ?? state.exit_code);
    if (Number.isFinite(exitCode)) {
      item.toolExitCode = exitCode;
      const stderr = typeof state.metadata?.stderr === 'string' ? state.metadata.stderr : '';
      if (exitCode !== 0 && stderr) item.toolStderr = stderr.trim().substring(0, 200);
    }
    tools.push(item);
  }
  return tools.slice(-maxItems);
}

// OpenCode records a command's process exit in the tool part's own state. That
// number is the only outcome evidence here: a part that merely finished, with
// no `metadata.exit`, produces no result record.
function getToolResults(parts, sessionId, project = null) {
  const results = [];
  for (const part of parts) {
    if (part.type !== 'tool') continue;
    const state = part.data.state || {};
    const rawExit = state.metadata?.exit ?? state.exitCode ?? state.exit_code;
    if (rawExit === null || rawExit === undefined || rawExit === '' || !Number.isFinite(Number(rawExit))) continue;
    const completedAt = Number(state.time?.end || part.timeUpdated || part.timeCreated) || null;
    if (!completedAt) continue;
    const startedAt = Number(state.time?.start) || null;
    const tool = normalizeToolName(part.data.tool);
    if (!tool) continue;
    const input = state.input || part.data.input || {};
    const detail = summarizeToolInput(input, { maxLength: 80 }) || '';
    const callId = part.data.callID || part.data.callId || part.id || null;
    const command = typeof input.command === 'string' ? input.command : (typeof input.cmd === 'string' ? input.cmd : null);
    const cwd = typeof input.workdir === 'string' && input.workdir.trim() ? input.workdir.trim() : project;
    results.push({
      id: toolResultId({ provider: 'opencode', sessionId, callId, tool, detail, completedAt }),
      tool,
      detail,
      exitCode: Math.trunc(Number(rawExit)),
      exitCodeSource: 'exit',
      durationMs: startedAt ? Math.max(0, completedAt - startedAt) : null,
      completedAt,
      source: 'transcript',
      location: toolResultLocation({ cwd, command }),
    });
  }
  return results.slice(-TOOL_RESULT_LIMIT).reverse();
}

function getSessionRow(db, sessionId) {
  const rows = db.prepare(`
    SELECT ${SESSION_FIELDS}
    FROM session s
    LEFT JOIN project p ON p.id = s.project_id
    WHERE s.id = :sessionId
    LIMIT 1
  `).all({ sessionId });
  return rows[0] || null;
}

function getGitEvents(parts, context) {
  const events = [];
  try {
    for (const part of parts) {
      if (part.type !== 'tool') continue;
      const tool = String(part.data.tool || '').toLowerCase();
      if (tool !== 'bash' && tool !== 'shell') continue;

      const state = part.data.state || {};
      const input = state.input || part.data.input || {};
      const command = input.command || input.cmd || '';
      if (!command) continue;

      // The completion goes into the parser so a chain's exit status lands
      // on the segment that ran last, not on every git segment.
      const rawExit = state.metadata?.exit ?? state.exitCode ?? state.exit_code;
      const exitCode = rawExit === null || rawExit === undefined ? NaN : Number(rawExit);
      const completion = {};
      if (Number.isFinite(exitCode)) {
        completion.exitCode = exitCode;
        completion.success = exitCode === 0;
      } else if (state.status === 'completed') {
        completion.success = true;
      } else if (state.status === 'error' || state.status === 'failed') {
        completion.success = false;
      }
      const completedAt = Number(state.time?.end || part.timeUpdated || part.timeCreated) || null;
      if (completedAt) completion.completedAt = completedAt;
      const output = [state.output, state.metadata?.output, state.error].filter((value) => typeof value === 'string' && value).join('\n');
      if (output) completion.output = output.length > 64 * 1024 ? output.slice(-64 * 1024) : output;
      const workdir = typeof input.workdir === 'string' && input.workdir ? input.workdir : undefined;

      events.push(...extractGitEventsFromCommandSource(command, {
        ...context,
        ts: part.timeCreated,
        sourceId: part.data.callID || part.data.callId || part.id || `${stableHash(JSON.stringify(part.data))}:0`,
        cwd: workdir,
        ...completion,
      }));
    }
  } catch { /* ignore */ }
  return dedupeGitEvents(events);
}

function rawSessionId(sessionId) {
  return String(sessionId || '').replace(/^opencode-/, '');
}

function resolveOpenCodeAgentName(row) {
  const title = compactText(row?.title, 80);
  if (title && !/^New session(?:\s*-\s*\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?)?$/i.test(title)) return title;
  return compactText(row?.agent, 80) || null;
}

function buildOpenCodeSessionRecord(row, parts) {
  const model = parseModel(row.model);
  const sessionId = `opencode-${row.id}`;
  const tool = getLastTool(parts);
  const project = row.directory || row.worktree || null;
  const dialogueCandidates = getDialogueCandidates(parts, project);
  const agentName = resolveOpenCodeAgentName(row);
  const turn = getOpenCodeTurnState(parts);
  const cost = providerCostFromRow(row);
  const gitEvents = getGitEvents(parts, { provider: 'opencode', sessionId, project });
  const unresolvedDirs = [...new Set(
    gitEvents.filter(event => event.unresolved).map(event => event.cwd || project).filter(Boolean),
  )];
  return {
    dialogueCandidates,
    frozenGit: gitEvents.map(event => [event.id, frozenGitEventFields(event.id)]),
    unresolvedGit: gitEvents.some(event => event.unresolved),
    unresolvedDirs,
    session: {
      sessionId,
      provider: 'opencode',
      agentId: row.id,
      agentName,
      name: agentName,
      agentType: row.parent_id ? 'sub-agent' : 'main',
      parentSessionId: row.parent_id ? `opencode-${row.parent_id}` : null,
      project,
      model: model.label,
      status: 'active',
      lastActivity: Number(row.latestActivity) || Number(row.time_updated) || 0,
      lastTool: tool.lastTool,
      lastToolInput: tool.lastToolInput,
      lastMessage: getLastMessage(parts),
      dialogue: null,
      tokenUsage: tokenUsageFromSession(row, parts),
      ...(cost ? { cost } : {}),
      ...turn,
      signalSource: 'transcript',
      lastResults: getToolResults(parts, sessionId, project),
      gitEvents,
    },
  };
}

function presentOpenCodeSession(record, now = Date.now()) {
  const dialogue = pickDialogue(record.dialogueCandidates, { now });
  return sessionFromFiles({
    ...record.session,
    dialogue: dialogue ? { ...dialogue } : null,
  }, OPENCODE_DB);
}

function buildOpenCodeSession(row, parts, now = Date.now()) {
  return presentOpenCodeSession(buildOpenCodeSessionRecord(row, parts), now);
}

// Counts and rowids catch deletes and backdated inserts independently of
// the streaming clock. Older schemas have no message update clock; summing
// payload length catches in-place error/status writes on clockless rows too.
function messageMarks(db, ids) {
  const marks = new Map();
  if (!ids.length) return marks;
  const updated = messageColumns(db).has('time_updated') ? 'MAX(time_updated)' : 'NULL';
  for (const row of db.prepare(`
    SELECT session_id, COUNT(*) AS n, MAX(rowid) AS rid, ${updated} AS updated,
      COALESCE(SUM(LENGTH(data)), 0) AS bytes
    FROM message WHERE session_id IN (SELECT value FROM json_each(?))
    GROUP BY session_id
  `).all(JSON.stringify(ids))) {
    marks.set(row.session_id, `${row.n}:${row.rid}:${row.updated}:${row.bytes}`);
  }
  return marks;
}

function hasUrgentWalChange(db, cutoff, sinceAt) {
  try {
    const hasMsgUpdated = messageColumns(db).has('time_updated');
    const msgCheck = hasMsgUpdated
      ? db.prepare(`
          SELECT 1 FROM message
          WHERE time_updated >= ? AND (data LIKE '%"error"%' OR data LIKE '%"question"%' OR data LIKE '%"permission"%')
          LIMIT 1
        `).get(sinceAt)
      : db.prepare(`
          SELECT 1 FROM message m
          JOIN session s ON s.id = m.session_id
          WHERE s.time_updated >= ? AND (m.data LIKE '%"error"%' OR m.data LIKE '%"question"%' OR m.data LIKE '%"permission"%')
          LIMIT 1
        `).get(Math.max(cutoff, sinceAt));
    if (msgCheck) return true;
    const partCheck = db.prepare(`
      SELECT 1 FROM part
      WHERE time_updated >= ? AND (data LIKE '%"error"%' OR data LIKE '%"question"%' OR data LIKE '%"permission"%' OR data LIKE '%"pending"%')
      LIMIT 1
    `).get(sinceAt);
    return Boolean(partCheck);
  } catch {
    return true;
  }
}

let _walDataReadyCallback = null;
let _walTrailingTimer = null;

function cancelWalTrailingRefresh() {
  if (_walTrailingTimer) {
    clearTimeout(_walTrailingTimer);
    _walTrailingTimer = null;
  }
}

function scheduleWalTrailingRefresh(delayMs) {
  if (_walTrailingTimer || typeof _walDataReadyCallback !== 'function') return;
  _walTrailingTimer = setTimeout(() => {
    _walTrailingTimer = null;
    walNotified = true;
    try {
      _walDataReadyCallback({ provider: 'opencode', path: `${OPENCODE_DB}-wal`, kind: 'transcript', reason: 'opencode-wal-trailing' });
    } catch { /* ignore */ }
  }, Math.max(25, Math.min(WAL_REQUERY_MS, delayMs)));
  _walTrailingTimer.unref?.();
}

function cachedGitFresh(entry, { allowUnresolvedIfMissing = false } = {}) {
  if (!entry) return false;
  if (!entry.frozenGit.every(([id, ref]) => frozenGitEventFields(id) === ref)) return false;
  if (!entry.unresolvedGit) return true;
  if (!allowUnresolvedIfMissing) return false;
  return !entry.unresolvedDirs?.some(dir => Boolean(resolveRepoIdentity(dir)?.repoRoot));
}

function activeSessions(db, threshold) {
  const now = Date.now();
  const cutoff = now - threshold;
  const prior = db.active;
  const main = statCacheKey(OPENCODE_DB, db.main);
  // Coalesce watcher bursts and large WAL-backed lists. Small direct reads
  // without a watcher still see commits immediately. Urgent errors/waits and
  // changes to the main database never wait for a WAL timer.
  const walWindowRemaining = prior ? WAL_REQUERY_MS - (now - prior.at) : 0;
  let deferWal = Boolean(db.wal && prior?.main === main && (walNotified || prior.sessions.length > 256)
    && now >= prior.at && walWindowRemaining > 0);
  if (deferWal && prior.revision !== db.revision && hasUrgentWalChange(db, cutoff, prior.at)) {
    deferWal = false;
  }
  const priorGitFresh = prior
    ? prior.orderedIds.every(id => cachedGitFresh(prior.byId.get(id), { allowUnresolvedIfMissing: true }))
    : false;
  if (prior && prior.threshold === threshold && (prior.revision === db.revision || deferWal)
    && cutoff >= prior.cutoff && cutoff <= prior.expires && priorGitFresh) {
    if (deferWal && prior.revision !== db.revision) {
      scheduleWalTrailingRefresh(walWindowRemaining);
    }
    hits++;
    return prior.orderedIds.map(id => presentOpenCodeSession(prior.byId.get(id), now));
  }
  cancelWalTrailingRefresh();
  misses++;
  walNotified = false;
  const rows = db.prepare(ACTIVE_SESSION_CANDIDATE_SQL).all({ cutoff, limit: ACTIVE_SESSION_LIMIT });
  const messages = messageMarks(db, rows.map(row => row.id));
  const byId = new Map();
  const dirty = [];
  let expires = Infinity;
  const revisionChanged = !prior || prior.revision !== db.revision;
  for (const row of rows) {
    const activity = Number(row.latestActivity) || Number(row.time_updated) || 0;
    expires = Math.min(expires, activity);
    const old = prior?.byId.get(row.id);
    const message = messages.get(row.id);
    const pendingCollisionRisk = revisionChanged && old?.session?.turnState === 'tool_pending';
    if (old && !pendingCollisionRisk && cachedGitFresh(old) && old.message === message
      && Object.keys(row).every(field => row[field] === old.row[field])) {
      byId.set(row.id, old);
    } else {
      dirty.push(row);
    }
  }

  // Output tails can be 64 KiB each. Fold one batch at a time and retain
  // only the finished sessions, including their extracted git evidence.
  for (let i = 0; i < dirty.length; i += PART_SESSION_BATCH) {
    const batch = dirty.slice(i, i + PART_SESSION_BATCH);
    const parts = getRecentPartsForSessions(db, batch.map(row => row.id));
    for (const row of batch) {
      const built = buildOpenCodeSessionRecord(row, parts.get(row.id));
      const session = sessionFromFiles(built.session, OPENCODE_DB);
      byId.set(row.id, {
        row,
        message: messages.get(row.id),
        session,
        dialogueCandidates: built.dialogueCandidates,
        frozenGit: built.frozenGit,
        unresolvedGit: built.unresolvedGit,
        unresolvedDirs: built.unresolvedDirs,
      });
    }
  }
  const orderedIds = rows.map(row => row.id);
  const sessions = orderedIds.map(id => presentOpenCodeSession(byId.get(id), now));
  db.active = { byId, orderedIds, sessions, threshold, cutoff, expires, revision: db.revision, main, at: now };
  activeCount = sessions.length;
  return sessions;
}

class OpenCodeAdapter {
  get name() { return 'OpenCode'; }
  get provider() { return 'opencode'; }
  get homeDir() { return OPENCODE_STATE_DIR; }

  isAvailable() {
    const available = fs.statSync(OPENCODE_DB, { throwIfNoEntry: false })?.isFile() === true;
    if (!available) this.invalidateCaches();
    return available;
  }

  getActiveSessions(activeThresholdMs) {
    if (!this.isAvailable()) return [];
    return readDatabase(db => activeSessions(db, activeThresholdMs), []);
  }

  getSessionDetail(sessionId, project) {
    const empty = createDetailResponse({ provider: 'opencode', sessionId, project });
    if (!this.isAvailable()) return empty;
    return readDatabase(db => {
      const cleanId = rawSessionId(sessionId);
      const row = getSessionRow(db, cleanId);
      if (!row) return empty;
      const parts = getAllRecentPartsForSession(db, cleanId, DETAIL_PART_LIMIT);
      return createDetailResponse({
        provider: 'opencode',
        sessionId,
        project: row.directory || row.worktree || project || '',
        agentName: resolveOpenCodeAgentName(row),
        toolHistory: getToolHistory(parts),
        messages: getTextMessages(parts),
        tokenUsage: tokenUsageFromSession(row, parts),
        gitEvents: getGitEvents(parts, {
          provider: 'opencode',
          sessionId,
          project: row.directory || row.worktree || project || null,
        }),
        resumeCommand: row.parent_id ? null : resumeCommand('opencode', cleanId, row.directory || row.worktree || project),
      });
    }, empty);
  }

  getWatchPaths() {
    const paths = [];
    if (fs.existsSync(OPENCODE_STATE_DIR)) {
      paths.push({
        type: 'directory',
        path: OPENCODE_STATE_DIR,
        // SQLite readers update shared-memory lock state. Watching -shm makes
        // ClaudeVille's own read trigger another read in a tight feedback loop.
        filters: ['.db', '.db-wal'],
        scope: 'discovery',
        probe: true,
      });
      for (const filePath of [OPENCODE_DB, `${OPENCODE_DB}-wal`]) {
        if (fs.existsSync(filePath)) {
          paths.push({ type: 'file', path: filePath, scope: 'discovery', probe: true });
        }
      }
    }
    if (fs.existsSync(OPENCODE_CONFIG_DIR)) {
      paths.push({ type: 'directory', path: OPENCODE_CONFIG_DIR, filters: ['.json', 'agents'], scope: 'discovery' });
      const agentsDir = path.join(OPENCODE_CONFIG_DIR, 'agents');
      if (fs.existsSync(agentsDir)) {
        paths.push({ type: 'directory', path: agentsDir, filters: ['.md'], scope: 'discovery' });
      }
    }
    return paths;
  }

  invalidateCachesForDirty() {
    // Preserve the connection across ordinary WAL notifications. An unlink
    // can arrive before the next provider poll.
    if (!fs.existsSync(OPENCODE_DB)) this.invalidateCaches();
    else walNotified = true;
  }

  setDataReadyCallback(callback) {
    cancelWalTrailingRefresh();
    _walDataReadyCallback = typeof callback === 'function' ? callback : null;
  }

  invalidateCaches() {
    cancelWalTrailingRefresh();
    reader.close();
    walNotified = false;
    activeCount = 0;
  }

  getPerfStats() {
    return {
      activeSessionCacheHits: hits,
      activeSessionCacheMisses: misses,
      activeSessionCacheEntries: activeCount,
    };
  }
}

module.exports = {
  OpenCodeAdapter,
  _test: {
    ACTIVE_SESSION_CANDIDATE_SQL,
    buildOpenCodeSession,
    getOpenCodeTurnState,
    providerCostFromRow,
    recentPartsQuery,
  },
};
