/**
 * Claude Code CLI adapter
 * Data source: ~/.claude/
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { dedupeGitEvents, extractCommand, extractGitEventsFromCommandSource, frozenGitEventFields, stableHash } = require('./gitEvents');
const {
  clearTailCache,
  createDetailResponse,
  DEFAULT_TOOL_FIELDS,
  deleteTailState,
  readLinuxProcess,
  readStateWindow,
  stateFileStat,
  trimCache,
  createJsonlReader,
  statCacheKey,
  summarizeToolInput: summarizeSharedToolInput,
  toolHistoryDetail,
  noteReadFailure,
  sessionFromFiles,
  sessionReadPaths,
  TORN_JSON,
  safeExistingFile,
  buildWorkingSet,
} = require('./shared');
const { guardMatches, readGuardAt, O_RDONLY_NONBLOCK_NOFOLLOW } = require('./lib/fileCursor');
const { classifyPendingTool, selectPendingTool, deriveTurnState, toEpochMs } = require('./turnState');
const { normalizeToolResults, toolResultId, toolResultLocation } = require('./toolResults');
const { estimateCost } = require('./sessionPresentation');
const { readT3ActiveDelegates, readT3Lineage, readT3RenamedTitles } = require('./t3code');
const { boundFinalText, finalMessage, makeDialogue, pickDialogue, sanitizeDialogueText } = require('./dialogue');
const { resumeCommand } = require('./lib/resumeCommand');
const { MODEL_REVISION, contextWindowForModel } = require('../src/config/models.generated.js');

const CLAUDE_DIR = (() => {
  const root = path.join(os.homedir(), '.claude');
  try { return fs.realpathSync(root); } catch { return root; }
})();
const HISTORY_FILE = path.join(CLAUDE_DIR, 'history.jsonl');
const TEAMS_DIR = path.join(CLAUDE_DIR, 'teams');
const TASKS_DIR = path.join(CLAUDE_DIR, 'tasks');
const SESSIONS_DIR = path.join(CLAUDE_DIR, 'sessions');
const GIT_EVENT_SCAN_LINES = 5000;
const TAIL_CHUNK_BYTES = 64 * 1024;
const MAX_TAIL_BYTES = 64 * 1024 * 1024;
const MAX_HEAD_BYTES = 512 * 1024;
const SEND_MESSAGE_MAX_EDGES = 10;
const SEND_MESSAGE_RECIPIENT_FIELDS = Object.freeze([
  'recipient',
  'to',
  'recipient_name',
  'recipientName',
]);
// A single active pass can legitimately contain more than 128 Claude sessions.
// Keep the common working set warm, with the byte budget as the hard memory cap.
const TRANSCRIPT_AGGREGATE_CACHE_MAX = 512;
const TRANSCRIPT_AGGREGATE_CACHE_MAX_BYTES = Math.max(
  64 * 1024,
  Number(process.env.CLAUDEVILLE_CLAUDE_TRANSCRIPT_CACHE_MAX_BYTES || 128 * 1024 * 1024) || 128 * 1024 * 1024
);
// Evicting a transcript the active list pass reads only makes the next pass
// scan it again, so that working set may overrun both limits by this factor.
const TRANSCRIPT_AGGREGATE_OVERRUN_FACTOR = 2;
const TRANSCRIPT_AGGREGATE_HARD_MAX = TRANSCRIPT_AGGREGATE_CACHE_MAX * TRANSCRIPT_AGGREGATE_OVERRUN_FACTOR;
const TRANSCRIPT_AGGREGATE_HARD_MAX_BYTES = TRANSCRIPT_AGGREGATE_CACHE_MAX_BYTES * TRANSCRIPT_AGGREGATE_OVERRUN_FACTOR;
// A long scan batch reports progress at most this often.
const TRANSCRIPT_NOTIFY_INTERVAL_MS = 500;
const TRANSCRIPT_SCAN_CHUNK_BYTES = 64 * 1024;
const TRANSCRIPT_GUARD_BYTES = 256;
const TRANSCRIPT_MAX_LINE_BYTES = 4 * 1024 * 1024;
const TRANSCRIPT_MAX_AGENT_LAUNCHES = 2048;
// Message ids whose usage contribution is remembered so repeats (possibly
// interleaved across a few messages) replace their count instead of adding.
const USAGE_ID_WINDOW = 32;
const TRANSCRIPT_ASYNC_THRESHOLD_BYTES = Math.max(
  64 * 1024,
  Number(process.env.CLAUDEVILLE_TRANSCRIPT_ASYNC_THRESHOLD_BYTES) || 512 * 1024
);
const TRANSCRIPT_SCAN_CONCURRENCY = 1;
const TRANSCRIPT_SLICE_MS = 4;
const TRANSCRIPT_SCAN_QUEUE_MAX = TRANSCRIPT_AGGREGATE_CACHE_MAX;
const ORPHAN_SCAN_CACHE_MAX = 512;
const SUBAGENT_ACTIVITY_CACHE_MAX = 8192;
const SUBAGENT_ACTIVITY_REFRESH_MS = 30 * 1000;
const TEAM_MEMBERSHIP_WARNED_MAX = 256;
const SESSION_IDENTITY_CACHE_MAX = 4096;
const ORPHAN_DIR_MTIME_EPSILON_MS = 1;
const CLAUDE_TOOL_INPUT_FIELDS = Object.freeze([
  ...DEFAULT_TOOL_FIELDS.filter(field => !['filePath', 'path', 'description', 'prompt', 'url', 'content'].includes(field)),
  ...SEND_MESSAGE_RECIPIENT_FIELDS.slice(1),
  'summary',
  'activeForm',
  'subject',
  'type',
  'description',
  'prompt',
  'url',
]);
const TRANSCRIPT_PROJECTION_TEXT_BYTES = 200;
const TRANSCRIPT_PROJECTION_RESULT_BYTES = 32 * 1024;
const TRANSCRIPT_PROJECTION_COMMAND_BYTES = 64 * 1024;
const TRANSCRIPT_PROJECTION_FIELD_BYTES = 512;
const CLAUDE_CACHE_FIELD_MAP = Object.freeze({
  cacheRead: ['cache_read_input_tokens', 'cached_input_tokens', 'cacheReadInputTokens'],
  cacheCreate: ['cache_creation_input_tokens', 'cacheCreationInputTokens'],
});
const CLAUDE_AGENT_TYPES = new Set(['main', 'sub-agent', 'team-member', 'workflow-subagent']);
const TASK_SUMMARY_LIMIT = 12;
const TASK_SUBJECT_MAX_LENGTH = 120;
const TASK_STATUS_MAX_LENGTH = 64;
const TASK_DONE_STATUSES = new Set(['complete', 'completed', 'done', 'success', 'succeeded']);
const TASK_KNOWN_CHILD_STATUSES = new Set([
  'active',
  'completed',
  'complete',
  'done',
  'errored',
  'idle',
  'rate_limited',
  'waiting',
  'waiting_on_user',
  'working',
]);

function normalizeTaskStatus(value) {
  const status = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (status || 'unknown').slice(0, TASK_STATUS_MAX_LENGTH);
}

function sanitizeTaskSubject(value, maxLength = TASK_SUBJECT_MAX_LENGTH) {
  if (typeof value !== 'string') return '';
  let subject = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Task subjects are the only task text that leaves the adapter. Replace
  // absolute paths instead of allowing a home directory or file name to
  // become part of the client-facing session payload.
  subject = subject.replace(
    /(^|[\s"'([{=])((?:\/|[A-Za-z]:[\\/])(?:[^\s"'`<>()[\]{};,]+))/g,
    '$1[path]',
  );
  subject = subject.replace(/\s+/g, ' ').trim();
  if (subject.length <= maxLength) return subject;
  return `${subject.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

function normalizedTaskRecords(tasks) {
  return (Array.isArray(tasks) ? tasks : []).flatMap((task) => {
    if (!task || typeof task !== 'object') return [];
    const subject = sanitizeTaskSubject(task.subject);
    if (!subject) return [];
    return [{ subject, status: normalizeTaskStatus(task.status) }];
  });
}

function childIdentity(child, index) {
  const id = child?.id ?? child?.sessionId ?? child?.agentId;
  return String(id || `child-${index}`);
}

function childStatus(child) {
  return normalizeTaskStatus(child?.status);
}

// Claude lists every live session as 'active': a helper is done when its turn is.
function childIsDone(child) {
  return !child?.isDeparted && (TASK_DONE_STATUSES.has(childStatus(child))
    || (child?.turnState === 'awaiting_input' && !child.apiError && !child.backgroundPending));
}

function childIsUnknown(child) {
  return child?.isDeparted === true || !TASK_KNOWN_CHILD_STATUSES.has(childStatus(child));
}

/**
 * Derive a bounded progress shape from either Claude's task records or the
 * currently observed child sessions. Missing/departed children remain
 * unknown; absence is never promoted to completion.
 */
function deriveTaskProgress({
  tasks = [],
  children = [],
  previousChildIds = [],
  source = 'inferred',
} = {}) {
  if (source === 'exact') {
    const records = normalizedTaskRecords(tasks);
    return {
      done: records.filter(task => TASK_DONE_STATUSES.has(task.status)).length,
      total: records.length,
      source: 'exact',
    };
  }

  const current = Array.isArray(children) ? children : [];
  const currentIds = new Set(current.map(childIdentity));
  const previousIds = new Set(
    (Array.isArray(previousChildIds) ? previousChildIds : [])
      .map(value => String(value || '').trim())
      .filter(Boolean),
  );
  const disappeared = [...previousIds].filter(id => !currentIds.has(id)).length;
  const total = Math.max(current.length, currentIds.size + disappeared);
  const done = Math.min(total, current.filter(childIsDone).length);
  return {
    done,
    total,
    source: 'inferred',
    unknown: disappeared + current.filter(childIsUnknown).length,
  };
}

function summarizeTaskGroup(group) {
  const records = normalizedTaskRecords(group?.tasks);
  return {
    taskProgress: {
      done: records.filter(task => TASK_DONE_STATUSES.has(task.status)).length,
      total: records.length,
      source: 'exact',
    },
    tasks: records.slice(0, TASK_SUMMARY_LIMIT),
  };
}

/**
 * Attach only the bounded task projection to Claude sessions. The full task
 * records remain available to the diagnostic adapter method, but descriptions
 * and every other private field stay server-side.
 */
function projectClaudeExecution(sessions, taskGroups = []) {
  const source = Array.isArray(sessions) ? sessions : [];
  const groups = new Map(
    (Array.isArray(taskGroups) ? taskGroups : [])
      .filter(group => group && group.groupName !== undefined && group.groupName !== null)
      .map(group => [String(group.groupName), group]),
  );
  const crews = new Map();
  for (const child of source) {
    if (!child) continue;
    const root = String(child.rootSessionId || child.parentSessionId || '');
    if (!crews.has(root)) crews.set(root, []);
    crews.get(root).push(child);
  }
  return source.map((session) => {
    const sessionId = String(session?.sessionId || '');
    // A session's whole crew, nested children included (PV-15 `rootSessionId`).
    const children = crews.get(sessionId) || [];
    const group = groups.get(sessionId);
    if (group) {
      const summary = summarizeTaskGroup(group);
      const hasTodos = Array.isArray(session.todos) && session.todos.length > 0;
      const mirroredTodos = !hasTodos && summary.tasks.length > 0
        ? normalizedTaskRecords(group.tasks).slice(0, 64).map(task => ({
          subject: task.subject,
          status: TASK_DONE_STATUSES.has(task.status)
            ? 'completed'
            : (task.status === 'in_progress' || task.status === 'in-progress' ? 'in_progress' : 'pending'),
          phase: null,
        }))
        : null;
      if (summary.taskProgress.total > 0 || children.length === 0) {
        return { ...session, ...summary, ...(mirroredTodos ? { todos: mirroredTodos } : {}) };
      }
    }
    if (children.length > 0) {
      return {
        ...session,
        taskProgress: deriveTaskProgress({ children, source: 'inferred' }),
      };
    }
    return session;
  });
}

const _sessionProjectionStats = {
  records: 0,
  stringsTruncated: 0,
  bytesDropped: 0,
};
const _transcriptAggregateCache = new Map();
let _transcriptAggregateCacheBytes = 0;
// Paths the running list pass has read, and those the last complete one read.
let _activePassPaths = null;
let _retainedPassPaths = new Set();
const _transcriptScanQueue = [];
const _activeTranscriptStreams = new Map();
let _activeTranscriptScans = 0;
let _dataReadyCallback = null;
let _pendingDataReady = null;
let _dataReadyTimer = null;
let _transcriptScanEpoch = 0;
let _adapterShutdown = false;
const _transcriptAggregateStats = {
  bytesRead: 0,
  guardBytesRead: 0,
  fullScans: 0,
  incrementalScans: 0,
  asyncScans: 0,
  asyncCompletions: 0,
  staleAsyncScans: 0,
  scanErrors: 0,
  malformedLines: 0,
  oversizedLines: 0,
  parsedLines: 0,
  rotations: 0,
  truncations: 0,
  rewrites: 0,
  guardMismatches: 0,
  cacheEvictions: 0,
  cacheByteEvictions: 0,
  cacheEntryEvictions: 0,
  cacheRejectedEntries: 0,
  peakOverrunBytes: 0,
  dataReadyNotifications: 0,
  dataReadyCoalesced: 0,
  queueRejections: 0,
  cancelledQueuedScans: 0,
  cancelledActiveScans: 0,
};
const _teamMembershipCache = { signature: '', value: new Map(), leads: new Map() };
const _teamMembershipWarned = new Set();
const _teamsCache = { signature: '', value: [] };
const _sessionIdentityCache = new Map();
// Incremental orphan/team-member scan cache: per project directory, remember its
// mtime and the .jsonl listing so an unchanged directory skips the readdir on the
// next poll. Files are still stat'd every poll (appends don't bump the directory
// mtime), so returned sessions stay identical.
const _orphanScanCache = {
  filesByProjectDir: new Map(),
  projectDirMtimes: new Map(),
  subagentActivityBySessionDir: new Map(),
};

// ─── Utilities ─────────────────────────────────────────────

function boundedProjectionString(value, maxLength, { keepTail = false } = {}) {
  if (typeof value !== 'string' || value.length <= maxLength) return value;
  _sessionProjectionStats.stringsTruncated++;
  _sessionProjectionStats.bytesDropped += Math.max(0, (value.length - maxLength) * 2);
  if (!keepTail || maxLength < 8) return value.slice(0, maxLength);
  const headLength = Math.ceil(maxLength / 2);
  return `${value.slice(0, headLength)}\n…\n${value.slice(-(maxLength - headLength - 3))}`;
}

function normalizeClaudeAgentType(agentType, agentId = null) {
  return CLAUDE_AGENT_TYPES.has(agentType) ? agentType : (agentId ? 'sub-agent' : 'main');
}

function rememberSessionIdentity(sessionId, identity) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  const previous = _sessionIdentityCache.get(sessionId);
  _sessionIdentityCache.delete(sessionId);
  _sessionIdentityCache.set(sessionId, {
    agentType: normalizeClaudeAgentType(identity?.agentType, identity?.agentId),
    project: typeof identity?.project === 'string' && identity.project
      ? identity.project
      : previous?.project || null,
  });
  while (_sessionIdentityCache.size > SESSION_IDENTITY_CACHE_MAX) {
    _sessionIdentityCache.delete(_sessionIdentityCache.keys().next().value);
  }
}

function getSessionIdentity(sessionId) {
  const identity = _sessionIdentityCache.get(sessionId) || null;
  if (!identity) return null;
  _sessionIdentityCache.delete(sessionId);
  _sessionIdentityCache.set(sessionId, identity);
  return identity;
}

function contextWindowMaxForClaudeModel(model, provider = 'claude') {
  if (!_scan) return contextWindowForModel(model, provider) || 0;
  const key = `${provider}:${model || ''}`;
  if (!_scan.contexts.has(key)) _scan.contexts.set(key, contextWindowForModel(model, provider) || 0);
  return _scan.contexts.get(key);
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

const COMPACTION_MAX_RECORDS = 4;
const COMPACTION_PRE_TOKENS_MAX = 10_000_000;
const COMPACTION_DURATION_MAX_MS = 3_600_000;
const COMPACTION_UUID_LIMIT = 512;

function parseCompactBoundary(entry) {
  if (!entry || entry.type !== 'system' || entry.subtype !== 'compact_boundary') return null;
  const at = toEpochMs(entry.timestamp);
  if (!Number.isFinite(at) || at <= 0) return null;
  const meta = entry.compactMetadata;
  if (!meta || typeof meta !== 'object') return null;
  const preTokens = meta.preTokens;
  if (typeof preTokens !== 'number' || !Number.isInteger(preTokens)
    || preTokens < 1 || preTokens > COMPACTION_PRE_TOKENS_MAX) return null;
  const postTokens = typeof meta.postTokens === 'number'
    && Number.isInteger(meta.postTokens)
    && meta.postTokens >= 0
    && meta.postTokens <= preTokens
    ? meta.postTokens
    : null;
  const durationMs = typeof meta.durationMs === 'number'
    && Number.isInteger(meta.durationMs)
    && meta.durationMs >= 0
    && meta.durationMs <= COMPACTION_DURATION_MAX_MS
    ? meta.durationMs
    : null;
  const trigger = meta.trigger === 'manual' || meta.trigger === 'auto'
    ? meta.trigger
    : 'unknown';
  return { at, trigger, preTokens, postTokens, durationMs };
}

function recordCompactBoundary(list, countKey, uuidSet, projection, record, uuid) {
  if (uuid) {
    if (uuidSet.has(uuid)) return;
    uuidSet.add(uuid);
    while (uuidSet.size > COMPACTION_UUID_LIMIT) {
      uuidSet.delete(uuidSet.values().next().value);
    }
  }
  projection[countKey] += 1;
  list.push(record);
  if (list.length > COMPACTION_MAX_RECORDS) list.shift();
}

function createTranscriptProjection() {
  return {
    cost: null,
    lastTurnDurationMs: null,
    lastPrompt: null,
    todos: [],
    gitBranch: null,
    modelHistory: [],
    workingSet: [],
    compactions: [],
    compactionCount: 0,
    _compactionUuids: new Set(),
    _allCompactions: [],
    _allCompactionCount: 0,
    _allCompactionUuids: new Set(),
    _taskItems: [],
    _taskSeq: 0,
    _pendingTaskCreates: new Map(),
    _pendingTaskUpdates: new Map(),
    // What the transcript's own requests cost at list rates, and whether the
    // last reported total left part of that out.
    _ownUsd: 0,
    _costShort: false,
  };
}

function cloneTranscriptProjection(projection) {
  return {
    ...projection,
    todos: projection.todos.map(todo => ({ ...todo })),
    ...(projection.modelHistory ? { modelHistory: projection.modelHistory.map(item => ({ ...item })) } : {}),
    workingSet: projection.workingSet.map(item => ({ ...item })),
    cost: projection.cost ? { ...projection.cost } : null,
    compactions: Array.isArray(projection.compactions)
      ? projection.compactions.map(item => ({ ...item }))
      : projection.compactions ?? null,
    compactionCount: projection.compactionCount ?? null,
    ...(projection._compactionUuids ? { _compactionUuids: new Set(projection._compactionUuids) } : {}),
    ...(Array.isArray(projection._allCompactions)
      ? { _allCompactions: projection._allCompactions.map(item => ({ ...item })) }
      : {}),
    ...(projection._allCompactionUuids ? { _allCompactionUuids: new Set(projection._allCompactionUuids) } : {}),
    ...(Array.isArray(projection._taskItems)
      ? { _taskItems: projection._taskItems.map(item => ({ ...item })) }
      : {}),
    ...(projection._taskSeq !== undefined ? { _taskSeq: projection._taskSeq } : {}),
    ...(projection._pendingTaskUpdates ? { _pendingTaskUpdates: new Map(projection._pendingTaskUpdates) } : {}),
    ...(projection._pendingTaskCreates instanceof Map
      ? { _pendingTaskCreates: new Map([...projection._pendingTaskCreates].map(([k, v]) => [k, { ...v }])) }
      : {}),
  };
}

function normalizeTodoStatus(value) {
  const rawStatus = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (rawStatus === 'completed' || rawStatus === 'complete' || rawStatus === 'done' || rawStatus === 'skipped') {
    return 'completed';
  }
  if (rawStatus === 'in_progress' || rawStatus === 'in-progress' || rawStatus === 'running') {
    return 'in_progress';
  }
  return 'pending';
}

function projectTodos(value) {
  if (!Array.isArray(value)) return null;
  return value.slice(0, 64).flatMap((todo) => {
    if (!todo || typeof todo !== 'object') return [];
    const rawSubject = typeof todo.subject === 'string' && todo.subject.trim()
      ? todo.subject
      : (typeof todo.content === 'string' ? todo.content : '');
    const subject = rawSubject.trim();
    const status = normalizeTodoStatus(todo.status);
    return subject ? [{ subject: subject.slice(0, 200), status, phase: null }] : [];
  });
}

function addModelHistory(projection, entry, msg) {
  const model = typeof msg?.model === 'string' && msg.model.trim()
    ? msg.model.trim()
    : typeof entry?.model === 'string' && entry.model.trim()
      ? entry.model.trim()
      : null;
  if (!model || entry.isVirtual || entry.isApiErrorMessage || isClaudeModelStub(model)) return;
  const effort = typeof entry?.effort === 'string' && entry.effort.trim()
    ? entry.effort.trim()
    : typeof msg?.effort === 'string' && msg.effort.trim()
      ? msg.effort.trim()
      : null;
  const at = toEpochMs(entry?.timestamp ?? entry?.created_at);
  const previous = projection.modelHistory[projection.modelHistory.length - 1];
  if (previous?.model === model && previous?.effort === effort) return;
  projection.modelHistory.push({ model: model.slice(0, 128), effort, at });
  if (projection.modelHistory.length > 8) projection.modelHistory.shift();
}

function isToolResultOnly(content) {
  return Array.isArray(content) && content.length > 0 && content.every(block => block?.type === 'tool_result');
}

function extractTaskResultText(block) {
  if (!block || typeof block !== 'object') return '';
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content)) {
    return block.content
      .map(item => (typeof item === 'string' ? item : (item?.type === 'text' && typeof item.text === 'string' ? item.text : '')))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function normalizeTaskId(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const cleaned = String(value).trim().replace(/^#/, '');
  return cleaned && cleaned.length <= 64 ? cleaned : null;
}

function extractCreatedTaskId(toolUseResult, block) {
  if (toolUseResult && typeof toolUseResult === 'object' && !Array.isArray(toolUseResult)) {
    const structured = normalizeTaskId(
      toolUseResult.task?.id
      ?? toolUseResult.task?.taskId
      ?? toolUseResult.taskId
      ?? toolUseResult.task_id
      ?? toolUseResult.id,
    );
    if (structured) return structured;
  }

  const text = extractTaskResultText(block).trim();
  if (!text) return null;

  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text);
      const fromJson = normalizeTaskId(
        parsed?.task?.id
        ?? parsed?.task?.taskId
        ?? parsed?.taskId
        ?? parsed?.task_id
        ?? parsed?.id,
      );
      if (fromJson) return fromJson;
    } catch { /* fall through to text regexes */ }
  }

  const patterns = [
    /\bTask\s*#?\s*([A-Za-z0-9_-]+)\s+created\b/i,
    /\bCreated\s+task\s*#?\s*([A-Za-z0-9_-]+)\b/i,
    /\btask(?:_?id|\s+id)\s*[:=#]\s*["']?#?([A-Za-z0-9_-]+)["']?/i,
    /\bid\s*[:=]\s*["']?#?(\d+)["']?/i,
    /\bTask\s+#([A-Za-z0-9_-]+)\b/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    const id = normalizeTaskId(match?.[1]);
    if (id) return id;
  }
  return null;
}

// Keep confirmed fields on the task. Pending calls are patches in call
// order, so a rename never captures an earlier optimistic status.
function projectedTask(projection, item) {
  const view = { ...item };
  for (const update of projection._pendingTaskUpdates.values()) {
    if (update.id === item.id) Object.assign(view, update.patch);
  }
  return view;
}

function settleTaskUpdate(projection, toolUseId, failed) {
  const updates = projection._pendingTaskUpdates;
  const { id, patch } = updates.get(toolUseId);
  const index = projection._taskItems.findIndex(item => item.id === id);
  if (!failed && index >= 0) {
    if (patch.deleted) projection._taskItems.splice(index, 1);
    else Object.assign(projection._taskItems[index], patch);
    // A later success supersedes only the fields it wrote, even if its
    // result came first. Keep patches immutable across aggregate clones.
    for (const [key, older] of updates) {
      if (key === toolUseId) break;
      if (older.id !== id) continue;
      const remaining = { ...older.patch };
      for (const field of Object.keys(patch)) delete remaining[field];
      updates.set(key, { id, patch: remaining });
    }
  }
  updates.delete(toolUseId);
}

function syncProjectionTaskTodos(projection) {
  projection.todos = projection._taskItems.flatMap(item => {
    const { subject, status, deleted } = projectedTask(projection, item);
    return deleted ? [] : [{ subject, status, phase: null }];
  });
}

// List-rate estimates run up to 2% above a sound reported total.
const COST_TOLERANCE = 0.98;

function addTranscriptProjectionEntry(projection, entry, msg, prompt) {
  if (!entry || typeof entry !== 'object') return;
  const at = toEpochMs(entry.timestamp ?? entry.created_at);

  if (entry.type === 'cost-state') {
    const total = finiteNumber(entry.totalCostUSD);
    if (total !== null && total >= 0) {
      // A process that died before writing its total leaves its spend out of
      // the next one, so a total can only raise the running figure.
      const running = Math.max(projection.cost?.usd ?? 0, projection._ownUsd);
      projection._costShort = total < running * COST_TOLERANCE;
      projection.cost = {
        usd: Math.max(total, running),
        source: projection._costShort ? 'mixed' : 'provider',
        rateMatch: projection._costShort ? projection.cost?.rateMatch ?? null : null,
        rateRevision: MODEL_REVISION,
        unknownModel: entry.hasUnknownModelCost === true,
      };
    }
  }

  // A prompt clears the preceding turn's duration until the new one reports its own.
  if (prompt && entry.isSidechain !== true) {
    projection.lastTurnDurationMs = null;
  }
  if (entry.type === 'system' && entry.subtype === 'turn_duration') {
    const duration = finiteNumber(entry.durationMs);
    if (duration !== null && duration >= 0) projection.lastTurnDurationMs = duration;
  }
  if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
    const record = parseCompactBoundary(entry);
    if (record) {
      const uuid = typeof entry.uuid === 'string' && entry.uuid.trim() ? entry.uuid.trim() : null;
      recordCompactBoundary(
        projection._allCompactions,
        '_allCompactionCount',
        projection._allCompactionUuids,
        projection,
        record,
        uuid,
      );
      if (entry.isSidechain !== true) {
        recordCompactBoundary(
          projection.compactions,
          'compactionCount',
          projection._compactionUuids,
          projection,
          record,
          uuid,
        );
      }
    }
  }
  if (entry.type === 'last-prompt' && typeof entry.lastPrompt === 'string') {
    projection.lastPrompt = entry.lastPrompt.trim().slice(0, 200) || null;
  }
  if (typeof entry.gitBranch === 'string' && entry.gitBranch.trim()) {
    projection.gitBranch = entry.gitBranch.trim().slice(0, 256);
  }

  addModelHistory(projection, entry, msg);
  if (!Array.isArray(msg?.content)) return;

  if (msg.role === 'user') {
    if (!projection._pendingTaskCreates.size && !projection._pendingTaskUpdates.size) return;
    if (!Array.isArray(projection._taskItems)) projection._taskItems = [];
    const resultBlocks = msg.content.filter(block => block?.type === 'tool_result');
    let changed = false;
    for (const [index, block] of resultBlocks.entries()) {
      if (typeof block.tool_use_id !== 'string' || !block.tool_use_id.trim()) continue;
      const toolUseId = block.tool_use_id.trim();
      const result = toolResultMetadata(entry, resultBlocks, index);
      const failed = block.is_error === true || result?.success === false;
      if (projection._pendingTaskUpdates.has(toolUseId)) {
        settleTaskUpdate(projection, toolUseId, failed);
        changed = true;
        continue;
      }
      const pending = projection._pendingTaskCreates.get(toolUseId);
      if (!pending) continue;
      projection._pendingTaskCreates.delete(toolUseId);
      const idx = projection._taskItems.findIndex(item => item.toolUseId === toolUseId);
      if (failed) {
        if (idx >= 0) {
          projection._taskItems.splice(idx, 1);
          changed = true;
        }
        continue;
      }
      if (idx < 0) continue;
      const confirmedId = extractCreatedTaskId(result, block);
      const item = projection._taskItems[idx];
      if (confirmedId) {
        for (const [key, update] of projection._pendingTaskUpdates) {
          if (update.id === item.id) projection._pendingTaskUpdates.set(key, { ...update, id: confirmedId });
        }
        const collisionIdx = projection._taskItems.findIndex((other, i) => i !== idx && other.id === confirmedId);
        if (collisionIdx >= 0) {
          projection._taskItems[collisionIdx] = {
            id: confirmedId,
            subject: item.subject,
            status: item.status,
            toolUseId: null,
          };
          projection._taskItems.splice(idx, 1);
        } else {
          item.id = confirmedId;
          item.toolUseId = null;
        }
        const numericId = Number(confirmedId);
        if (Number.isInteger(numericId) && numericId > (projection._taskSeq || 0)) {
          projection._taskSeq = numericId;
        }
        changed = true;
      } else {
        item.toolUseId = null;
      }
    }
    if (changed) syncProjectionTaskTodos(projection);
    return;
  }

  if (msg.role !== 'assistant') return;
  for (const block of msg.content) {
    if (block?.type !== 'tool_use' || !block.input || typeof block.input !== 'object') continue;
    if (block.name === 'TodoWrite') {
      const todos = projectTodos(block.input.todos);
      if (todos) projection.todos = todos;
    } else if (block.name === 'TaskCreate') {
      const rawSubject = typeof block.input.subject === 'string' && block.input.subject.trim()
        ? block.input.subject
        : (typeof block.input.title === 'string' && block.input.title.trim()
          ? block.input.title
          : (typeof block.input.content === 'string' ? block.input.content : ''));
      const subject = rawSubject.trim().slice(0, 200);
      if (subject) {
        if (!Array.isArray(projection._taskItems)) projection._taskItems = [];
        if (!(projection._pendingTaskCreates instanceof Map)) projection._pendingTaskCreates = new Map();
        const explicitId = normalizeTaskId(block.input.taskId ?? block.input.id);
        let id = explicitId;
        if (!id) {
          do {
            projection._taskSeq = (projection._taskSeq || 0) + 1;
            id = String(projection._taskSeq);
          } while (projection._taskItems.some(item => item.id === id));
        }
        const toolUseId = typeof block.id === 'string' && block.id.trim() ? block.id.trim() : null;
        const status = normalizeTodoStatus(block.input.status);
        const existingIdx = explicitId ? projection._taskItems.findIndex(item => item.id === id) : -1;
        if (existingIdx >= 0) {
          projection._taskItems[existingIdx] = { id, subject, status, toolUseId };
        } else {
          projection._taskItems.push({ id, subject, status, toolUseId });
          if (projection._taskItems.length > 64) projection._taskItems.shift();
        }
        if (toolUseId) {
          projection._pendingTaskCreates.set(toolUseId, { id, subject, status });
          if (projection._pendingTaskCreates.size > 64) {
            projection._pendingTaskCreates.delete(projection._pendingTaskCreates.keys().next().value);
          }
        }
        syncProjectionTaskTodos(projection);
      }
    } else if (block.name === 'TaskUpdate' && Array.isArray(projection._taskItems) && projection._taskItems.length > 0) {
      const taskId = normalizeTaskId(block.input.taskId ?? block.input.id) || '';
      const rawStatus = typeof block.input.status === 'string' ? block.input.status.trim().toLowerCase() : '';
      const rawSubject = typeof block.input.subject === 'string' ? block.input.subject.trim().slice(0, 200) : '';
      const item = taskId
        ? projection._taskItems.find(item => item.id === taskId)
        : rawSubject && projection._taskItems.find(item => projectedTask(projection, item).subject === rawSubject);
      if (item) {
        const deleted = rawStatus === 'deleted' || rawStatus === 'removed';
        const patch = deleted ? { deleted: true } : {
          ...(rawStatus ? { status: normalizeTodoStatus(rawStatus) } : {}),
          ...(rawSubject ? { subject: rawSubject } : {}),
        };
        const updateId = typeof block.id === 'string' && block.id.trim();
        const updates = projection._pendingTaskUpdates;
        updates.set(updateId, { id: item.id, patch });
        // Logs without a matching result retain their optimistic state.
        if (!updateId) settleTaskUpdate(projection, updateId, false);
        if (updates.size > 64) settleTaskUpdate(projection, updates.keys().next().value, false);
        syncProjectionTaskTodos(projection);
      }
    }
    if (!['Edit', 'Write', 'Read'].includes(block.name)) continue;
    if (typeof block.input.file_path !== 'string' || !block.input.file_path.trim()) continue;
    projection.workingSet.push({
      path: block.input.file_path.trim().slice(0, 4096),
      op: block.name === 'Read' ? 'read' : 'write',
      at,
    });
    if (projection.workingSet.length > 64) projection.workingSet.shift();
  }
}

function projectToolInput(input) {
  if (typeof input === 'string') {
    return boundedProjectionString(input, TRANSCRIPT_PROJECTION_COMMAND_BYTES, { keepTail: true });
  }
  if (Array.isArray(input)) {
    return input.slice(0, 16)
      .map((item) => {
        if (typeof item === 'string') {
          return boundedProjectionString(item, TRANSCRIPT_PROJECTION_FIELD_BYTES);
        }
        if (item == null || ['number', 'boolean'].includes(typeof item)) return item;
        return null;
      })
      .filter((item) => item !== null);
  }
  if (!input || typeof input !== 'object') {
    return input == null || ['number', 'boolean'].includes(typeof input) ? input : '';
  }

  const projected = {};
  for (const field of CLAUDE_TOOL_INPUT_FIELDS) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value === 'string') {
      const commandLike = field === 'command' || field === 'cmd';
      projected[field] = boundedProjectionString(
        value,
        commandLike ? TRANSCRIPT_PROJECTION_COMMAND_BYTES : TRANSCRIPT_PROJECTION_FIELD_BYTES,
        { keepTail: commandLike },
      );
    } else if (Array.isArray(value)) {
      projected[field] = value.slice(0, 16)
        .map((item) => {
          if (typeof item === 'string') {
            return boundedProjectionString(item, TRANSCRIPT_PROJECTION_FIELD_BYTES);
          }
          if (item == null || ['number', 'boolean'].includes(typeof item)) return item;
          return null;
        })
        .filter((item) => item !== null);
    } else if (value == null || ['number', 'boolean'].includes(typeof value)) {
      projected[field] = value;
    }
  }
  // A background call reports only that it started, never an outcome.
  if (input.run_in_background === true) projected.run_in_background = true;
  return projected;
}

function projectToolResultContent(content) {
  if (typeof content === 'string') {
    return boundedProjectionString(content, TRANSCRIPT_PROJECTION_RESULT_BYTES, { keepTail: true });
  }
  if (!Array.isArray(content)) return '';
  return content.slice(0, 16).map((item) => {
    if (typeof item === 'string') {
      return boundedProjectionString(item, TRANSCRIPT_PROJECTION_RESULT_BYTES, { keepTail: true });
    }
    if (!item || typeof item !== 'object') return item;
    if (item.type !== 'text') return { type: item.type };
    return {
      type: 'text',
      text: boundedProjectionString(
        typeof item.text === 'string' ? item.text : '',
        TRANSCRIPT_PROJECTION_RESULT_BYTES,
        { keepTail: true },
      ),
    };
  });
}

// PV-13 — narration cut at the projection bound ends in an ellipsis, so
// the dialogue `full` it feeds never passes a cut sentence off as whole.
function boundedNarration(raw, field, project) {
  // Avoid feeding megabytes of unbroken output to the dialogue matcher.
  // Retain complete words beyond the display cut so a token straddling that
  // cut reaches the sanitizer intact. Space-less prose still gets an
  // excerpt, but omit oversized runs of opaque token characters.
  const limit = 2048;
  const oversized = raw.length > limit;
  let source = raw;
  if (oversized) {
    let end = limit;
    while (end > limit / 2 && !/\s/.test(raw[end])) end--;
    source = end > limit / 2 ? boundedProjectionString(raw, end)
      : boundedProjectionString(raw, limit).replace(/[A-Za-z0-9_+/=-]{1024,}$/, '');
  }
  const { text, redacted } = sanitizeDialogueText(source, { project });
  return {
    type: field,
    [field]: text.length > TRANSCRIPT_PROJECTION_TEXT_BYTES || (oversized && text.length > 0)
      ? `${boundedProjectionString(text, TRANSCRIPT_PROJECTION_TEXT_BYTES - 1).replace(/[\ud800-\udbff]$/, '')}…` : text,
    ...(redacted ? { redacted } : {}),
  };
}

function toolResultMetadata(entry, blocks, index) {
  return blocks[index].toolUseResult ?? (Array.isArray(entry.toolUseResult)
    ? entry.toolUseResult[index] : blocks.length === 1 ? entry.toolUseResult : null);
}

function projectToolUseResult(result) {
  if (!result || typeof result !== 'object') return undefined;
  const projected = {};
  for (const field of ['stdout', 'stderr']) {
    if (typeof result[field] === 'string') {
      projected[field] = boundedProjectionString(result[field], TRANSCRIPT_PROJECTION_RESULT_BYTES, { keepTail: true });
    }
  }
  if (result.interrupted === true) projected.interrupted = true;
  if (result.isAsync === true || result.status === 'async_launched') projected.isAsync = true;
  if (typeof result.backgroundTaskId === 'string' && result.backgroundTaskId) {
    projected.backgroundTaskId = boundedProjectionString(result.backgroundTaskId, TRANSCRIPT_PROJECTION_FIELD_BYTES);
  }
  return projected;
}

function projectTranscriptContentBlock(block, project, result) {
  if (!block || typeof block !== 'object') return null;
  if (block.type === 'text' || block.type === 'thinking') {
    const raw = block[block.type];
    return boundedNarration(typeof raw === 'string' ? raw : '', block.type, project);
  }

  if (block.type === 'tool_use') {
    return {
      type: 'tool_use',
      id: boundedProjectionString(block.id, TRANSCRIPT_PROJECTION_FIELD_BYTES),
      name: boundedProjectionString(block.name, TRANSCRIPT_PROJECTION_FIELD_BYTES),
      input: projectToolInput(block.input),
    };
  }
  if (block.type === 'tool_result') {
    return {
      type: 'tool_result',
      tool_use_id: boundedProjectionString(block.tool_use_id, TRANSCRIPT_PROJECTION_FIELD_BYTES),
      is_error: typeof block.is_error === 'boolean' ? block.is_error : undefined,
      content: projectToolResultContent(block.content),
      toolUseResult: projectToolUseResult(result),
    };
  }
  return null;
}

// Only conversation records are turns. Claude Code also writes
// `api-request-blob` copies of API messages (a `message.role`, no timestamp)
// beside `api-request` and `api-request-shape` bookkeeping. Read as turns,
// a copy hides a closed turn or a pending tool behind a ghost message.
const CLAUDE_CONVERSATION_RECORD_TYPES = new Set(['user', 'assistant']);

function isClaudeConversationRecord(entry) {
  return CLAUDE_CONVERSATION_RECORD_TYPES.has(entry?.type);
}

function projectClaudeTailEntry(entry) {
  _sessionProjectionStats.records++;
  if (!entry || typeof entry !== 'object') {
    return typeof entry === 'string'
      ? boundedProjectionString(entry, TRANSCRIPT_PROJECTION_TEXT_BYTES, { keepTail: true })
      : entry;
  }
  const projected = {};
  for (const field of [
    'type',
    'timestamp',
    'created_at',
    'uuid',
    'id',
    'isSidechain',
    'isMeta',
    'isVirtual',
    'permissionMode',
    'sessionId',
    'project',
    'agentId',
    'agentType',
    'model',
    'cwd',
    'gitBranch',
    // PV-4b — Claude Code's own API-error record: `isApiErrorMessage`, its
    // `error` kind (for example 'server_error') and HTTP `apiErrorStatus`.
    'isApiErrorMessage',
    'error',
    'apiErrorStatus',
  ]) {
    if (entry[field] !== undefined) {
      const value = entry[field];
      if (typeof value === 'string') {
        projected[field] = boundedProjectionString(value, TRANSCRIPT_PROJECTION_FIELD_BYTES);
      } else if (value == null || ['number', 'boolean'].includes(typeof value)) {
        projected[field] = value;
      }
    }
  }
  if (typeof entry.display === 'string') {
    projected.display = boundedProjectionString(entry.display, TRANSCRIPT_PROJECTION_FIELD_BYTES);
  }
  if (isClaudeConversationRecord(entry) && entry.message && typeof entry.message === 'object') {
    const needsSourceHash = !entry.uuid
      && !entry.id
      && Array.isArray(entry.message.content)
      && entry.message.content.some((block) => block?.type === 'tool_use' && !block.id);
    const blocks = Array.isArray(entry.message.content) ? entry.message.content.filter(block => block?.type === 'tool_result') : [];
    let resultIndex = 0;
    const content = Array.isArray(entry.message.content)
      ? entry.message.content.map(block => projectTranscriptContentBlock(block, entry.cwd,
        block?.type === 'tool_result' ? toolResultMetadata(entry, blocks, resultIndex++) : null)).filter(Boolean)
      : boundedProjectionString(
        typeof entry.message.content === 'string' ? entry.message.content : '',
        TRANSCRIPT_PROJECTION_TEXT_BYTES,
      );
    projected.message = {
      role: boundedProjectionString(
        typeof entry.message.role === 'string' ? entry.message.role : '',
        TRANSCRIPT_PROJECTION_FIELD_BYTES,
      ),
      model: boundedProjectionString(
        typeof entry.message.model === 'string' ? entry.message.model : '',
        TRANSCRIPT_PROJECTION_FIELD_BYTES,
      ),
      stop_reason: boundedProjectionString(
        typeof entry.message.stop_reason === 'string' ? entry.message.stop_reason : '',
        TRANSCRIPT_PROJECTION_FIELD_BYTES,
      ),
      content,
    };
    if (needsSourceHash) projected._sourceHash = stableHash(JSON.stringify(entry));
  }
  return projected;
}

// History has no tool blocks. Project just the fields discovery uses.
function historyField(value) {
  return typeof value === 'string' ? boundedProjectionString(value, TRANSCRIPT_PROJECTION_FIELD_BYTES) : null;
}

const readHistory = createJsonlReader({
  count: 1000,
  source: 'claude',
  tailMaxBytes: MAX_TAIL_BYTES,
  projectionKey: 'claude-history',
  project(entry) {
    if (typeof entry?.sessionId !== 'string' && typeof entry?.project !== 'string') return {};
    return {
      sessionId: historyField(entry.sessionId),
      project: historyField(entry.project),
      agentId: historyField(entry.agentId),
      agentType: historyField(entry.agentType),
      model: historyField(entry.model),
      timestamp: typeof entry.timestamp === 'number' ? entry.timestamp : historyField(entry.timestamp),
      display: typeof entry.display === 'string' ? entry.display.substring(0, 100) : null,
    };
  },
});

const readJsonLines = createJsonlReader({
  count: GIT_EVENT_SCAN_LINES,
  headMaxBytes: MAX_HEAD_BYTES,
  tailChunkBytes: TAIL_CHUNK_BYTES,
  tailMaxBytes: MAX_TAIL_BYTES,
  source: 'claude',
}, from => from === 'end' ? {
  project: projectClaudeTailEntry,
  projectionKey: 'claude-tail-v5',
} : {});
function registryWaitReason(value) {
  if (typeof value !== 'string') return null;
  const reason = value.split(':', 1)[0].trim().toLowerCase();
  if (reason === 'approve plan') return 'plan_review';
  if (/^approve(?:\s|$)/.test(reason) || reason === 'sandbox request') return 'approval';
  if (reason === 'input needed' || reason === 'dialog open') return 'question';
  return null;
}

function readMetadata(file, stat = stateFileStat(file)) {
  const limit = 64 * 1024;
  if (!stat || stat.size > limit) return null;
  try {
    const text = readStateWindow(file, stat, limit);
    if (text === null) noteReadFailure({ code: TORN_JSON }, file);
    return JSON.parse(text);
  } catch (error) {
    noteReadFailure(error, file);
    return null;
  }
}

function readRegistryFile(file, stat, filename, now) {
  const meta = readMetadata(file, stat);
  const sessionId = typeof meta?.sessionId === 'string' ? meta.sessionId.trim() : '';
  if (!sessionId || sessionId.length > 256) return null;
  const name = typeof meta.name === 'string' ? meta.name.trim() : '';
  // `nameSource: 'user'` marks a `/rename`; other names are derived from the project,
  // or, for a session T3 Code / Hobotnica runs, its thread title at launch (`'auto'`).
  const record = {
    sessionId,
    name,
    userNamed: Boolean(name) && meta.nameSource === 'user',
    t3: meta.entrypoint === 't3-code',
    hobotnica: meta.entrypoint === 'hobotnica',
  };
  const { pid, procStart, status, statusUpdatedAt: at } = meta;
  const waitReason = registryWaitReason(meta.waitingFor);
  if (!Number.isSafeInteger(pid) || pid <= 0 || filename !== `${pid}.json`
    || typeof procStart !== 'string' || !/^\d{1,20}$/.test(procStart)
    || !Number.isSafeInteger(at) || at <= 0 || at > now
    || !['busy', 'waiting', 'idle'].includes(status) || (status === 'waiting' && !waitReason)) return record;
  const startedAt = Number.isSafeInteger(meta.startedAt) && meta.startedAt <= now ? meta.startedAt : null;
  return { ...record, pid, procStart, startedAt, status, at, waitReason };
}

// A session T3 Code runs whose thread the operator renamed takes the thread's
// current title and counts as named, like a `/rename`; a `/rename` still wins.
function sessionNaming(record, t3Titles) {
  const t3Title = record?.userNamed ? null : t3Titles.get(record?.sessionId.toLowerCase());
  return { name: t3Title || record?.name || null, userNamed: record?.userNamed === true || Boolean(t3Title) };
}

function readSessionRegistry(previousFiles, previousSessions, readProcess, now, cutoff) {
  const files = new Map();
  const byId = new Map();
  for (const [id, record] of previousSessions) {
    if (record.endedAt != null && record.endedAt >= cutoff) byId.set(id, record);
  }
  let dir;
  try {
    if (fs.realpathSync(SESSIONS_DIR) !== SESSIONS_DIR) return { files, byId };
    dir = fs.opendirSync(SESSIONS_DIR);
    for (let i = 0, entry; i < 1024 && (entry = dir.readSync()); i++) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
      const file = path.join(SESSIONS_DIR, entry.name);
      const stat = stateFileStat(file);
      if (!stat) continue;
      const key = statCacheKey(file, stat);
      const previous = previousFiles.get(file);
      const record = previous?.key === key ? previous.record : readRegistryFile(file, stat, entry.name, now);
      if (!record) continue;
      const proc = record.status ? readProcess(record.pid) : null;
      const live = Boolean(proc && !proc.dead && proc.start === record.procStart);
      const sameProcess = previous?.record.procStart === record.procStart && previous?.record.sessionId === record.sessionId;
      // A reused pid on first sight is stale metadata. After a confirmed live
      // observation its disappearance (including reuse) is an observed exit.
      const reused = proc?.start && proc.start !== record.procStart;
      const gone = (proc?.dead && !reused) || (sameProcess && previous.live && reused);
      let endedAt = null;
      let endEvidenceAt = null;
      const current = byId.get(record.sessionId);
      if (!live && sameProcess && previous.endedAt) {
        endedAt = previous.endedAt;
        endEvidenceAt = previous.endEvidenceAt;
      } else if (!live && current?.endedAt && current.pid === record.pid && current.procStart === record.procStart) {
        endedAt = current.endedAt;
        endEvidenceAt = current.endEvidenceAt;
      } else if (gone) {
        endedAt = now;
        // Cold discovery of a dead pid cannot date its exit past a later turn.
        endEvidenceAt = sameProcess && previous.live ? now : record.at;
      }
      files.set(file, { key, record, live, endedAt, endEvidenceAt });
      const observed = { ...record, file, status: live ? record.status : null, endedAt, endEvidenceAt };
      // Resuming a session can leave its previous pid file behind.
      if (current?.status && !live) continue;
      if (current?.endedAt && !live && !endedAt) continue;
      if (!current || (live && !current.status) || (record.at || 0) >= (current.at || 0)) {
        byId.set(record.sessionId, observed);
      }
    }
  } catch (error) { noteReadFailure(error, SESSIONS_DIR); }
  finally { dir?.closeSync(); }
  // Claude Code removes its file as it quits. A file that is gone, or caught
  // half written, leaves it to the process whether the session still runs.
  for (const [file, { key, record, live }] of previousFiles) {
    if (!live || files.has(file)) continue;
    const proc = readProcess(record.pid);
    const gone = proc ? proc.dead === true || proc.start !== record.procStart : !fs.existsSync(file);
    const endedAt = gone ? now : null;
    files.set(file, { key, record, live: !gone, endedAt, endEvidenceAt: endedAt });
    if (byId.get(record.sessionId)?.status) continue;
    byId.set(record.sessionId, { ...record, file, status: gone ? null : record.status, endedAt, endEvidenceAt: endedAt });
  }
  return { files, byId };
}

// Hobotnica and T3 Code stop an idle provider process between turns. Once the
// turn has closed, that exit ends the process, not the conversation.
function keepsThreadOpen(record, session) {
  return (record.hobotnica || record.t3) && session.turnState === 'awaiting_input';
}

// A live process keeps its session present, idle at the prompt too.
function registryKeepsSession(record, cutoff) {
  if (record?.status) return true;
  return record?.endedAt != null && record.endEvidenceAt >= cutoff;
}

function readClaudeTeamMembership() {
  const signature = directorySignature(TEAMS_DIR, { recursive: true, extension: '.json' });
  if (_teamMembershipCache.signature === signature) return _teamMembershipCache.value;
  const members = new Map();
  _teamMembershipCache.leads = new Map();
  if (!fs.existsSync(TEAMS_DIR)) return members;
  try {
    const teamDirs = fs.readdirSync(TEAMS_DIR, { withFileTypes: true })
      .filter(dir => dir.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
    const collisions = new Map();
    for (const teamDir of teamDirs.slice(0, 512)) {
      const config = readMetadata(path.join(TEAMS_DIR, teamDir.name, 'config.json'));
      if (Number.isSafeInteger(config?.leadProcess?.pid) && typeof config.leadProcess.procStart === 'string'
        && /^\d{1,20}$/.test(config.leadProcess.procStart)
        && typeof config.leadSessionId === 'string' && config.leadSessionId.length <= 256) {
        _teamMembershipCache.leads.set(`${config.leadProcess.pid}:${config.leadProcess.procStart}`, config.leadSessionId);
      }
    }
    for (const teamDir of teamDirs) {
      const inboxDir = path.join(TEAMS_DIR, teamDir.name, 'inboxes');
      if (!fs.existsSync(inboxDir)) continue;
      let inboxFiles;
      try {
        inboxFiles = fs.readdirSync(inboxDir)
          .filter(file => file.endsWith('.json') && !file.startsWith('.'))
          .sort();
      } catch {
        continue;
      }
      for (const file of inboxFiles) {
        const agentName = path.basename(file, '.json');
        if (!agentName) continue;
        const previous = members.get(agentName);
        if (previous && previous !== teamDir.name) {
          const list = collisions.get(agentName) || [previous];
          list.push(teamDir.name);
          collisions.set(agentName, list);
        }
        members.set(agentName, teamDir.name);
      }
    }

    for (const [agentName, teams] of collisions.entries()) {
      const winner = members.get(agentName);
      const key = `${agentName}|${teams.slice().sort().join(',')}|${winner}`;
      if (_teamMembershipWarned.has(key)) continue;
      _teamMembershipWarned.add(key);
      while (_teamMembershipWarned.size > TEAM_MEMBERSHIP_WARNED_MAX) {
        _teamMembershipWarned.delete(_teamMembershipWarned.values().next().value);
      }
      console.warn(`[claude adapter] agentName "${agentName}" appears in multiple teams: ${teams.join(', ')}; using ${winner}`);
    }
  } catch { /* ignore */ }
  _teamMembershipCache.signature = signature;
  _teamMembershipCache.value = members;
  return members;
}

const _teamDirectories = new Map();

function directorySignature(dirPath, { recursive = false, extension = '' } = {}) {
  try {
    if (!fs.existsSync(dirPath)) return 'missing';
    const parts = [];
    const walk = (current, depth = 0) => {
      const key = statCacheKey(current, fs.statSync(current));
      let cached = _teamDirectories.get(current);
      if (cached?.key !== key) {
        const entries = fs.readdirSync(current, { withFileTypes: true })
          .filter(entry => !entry.name.startsWith('.'))
          .sort((a, b) => a.name.localeCompare(b.name));
        cached = { key, entries };
        _teamDirectories.set(current, cached);
        trimCache(_teamDirectories, 2048);
      }
      parts.push(key);
      if (path.basename(current) === 'inboxes') return;
      const { entries } = cached;
      for (const entry of entries) {
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (recursive && depth < 4) walk(fullPath, depth + 1);
          continue;
        }
        if (extension && !entry.name.endsWith(extension)) continue;
        try {
          const stat = fs.statSync(fullPath);
          parts.push(statCacheKey(fullPath, stat));
        } catch { /* ignore */ }
      }
    };
    walk(dirPath);
    return parts.join('|');
  } catch {
    return 'error';
  }
}

function estimateStringBytes(value) {
  return 16 + (String(value || '').length * 2);
}

function estimateJsonValueBytes(value) {
  const seen = new Set();
  const stack = [value];
  let bytes = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    if (current == null) {
      bytes += 8;
    } else if (typeof current === 'string') {
      bytes += estimateStringBytes(current);
    } else if (typeof current === 'number' || typeof current === 'boolean') {
      bytes += 8;
    } else if (typeof current === 'object' && !seen.has(current)) {
      seen.add(current);
      if (current instanceof Map || current instanceof Set) {
        bytes += 48 + current.size * 32;
        for (const item of current.values()) stack.push(item);
        if (current instanceof Map) for (const key of current.keys()) stack.push(key);
      } else if (Array.isArray(current)) {
        bytes += 32 + (current.length * 8);
        for (const item of current) stack.push(item);
      } else {
        bytes += 48;
        for (const key in current) {
          if (!Object.hasOwn(current, key)) continue;
          bytes += 16 + estimateStringBytes(key);
          stack.push(current[key]);
        }
      }
    }
  }
  return bytes;
}

// Scope filesystem observations to one synchronous list pass. Standalone
// readers and the async commit check always observe the path afresh.
let _scan = null;
function transcriptStat(filePath) {
  if (!_scan) return fs.statSync(filePath);
  if (_scan.stats.has(filePath)) return _scan.stats.get(filePath);
  let stat;
  try { stat = fs.statSync(filePath, { throwIfNoEntry: false }); }
  catch (error) { noteReadFailure(error, filePath); }
  _scan.stats.set(filePath, stat);
  return stat;
}

const DERIVED_MEMO_MAX = TRANSCRIPT_AGGREGATE_CACHE_MAX;
const _derivedMemo = new Map();
const _derivedMemoStats = { hits: 0, misses: 0, evictions: 0 };

function transcriptIdentity(filePath) {
  if (_scan?.identities.has(filePath)) return _scan.identities.get(filePath);
  try {
    const stat = transcriptStat(filePath);
    if (!stat) return null;
    const identity = statIdentity(stat);
    identity.key = `${identity.dev}:${identity.ino}:${identity.size}:${identity.mtimeMs}:${identity.ctimeMs}`;
    _scan?.identities.set(filePath, identity);
    return identity;
  } catch (error) {
    noteReadFailure(error, filePath);
    return null;
  }
}

function derivedMemoFor(filePath) {
  if (_scan?.memos.has(filePath)) return _scan.memos.get(filePath);
  const identity = filePath ? transcriptIdentity(filePath) : null;
  if (!identity) {
    if (filePath) _derivedMemo.delete(filePath);
    return null;
  }
  let memo = _derivedMemo.get(filePath);
  if (memo?.identity.key !== identity.key) memo = { identity, values: new Map() };
  _derivedMemo.delete(filePath);
  _derivedMemo.set(filePath, memo);
  if (_derivedMemo.size > DERIVED_MEMO_MAX) {
    _derivedMemo.delete(_derivedMemo.keys().next().value);
    _derivedMemoStats.evictions++;
  }
  _scan?.memos.set(filePath, memo);
  return memo;
}

// `derive(identity)` returns `{ value, cacheable, isCurrent }`: an
// uncacheable value is recomputed next time, and `isCurrent()` re-validates
// inputs that live outside the file (frozen git observation state).
function memoizedDerivation(filePath, field, derive) {
  const memo = derivedMemoFor(filePath);
  if (!memo) return derive(null).value;
  const cached = memo.values.get(field);
  if (cached && (!cached.isCurrent || cached.isCurrent())) {
    _derivedMemoStats.hits++;
    return cached.value;
  }
  _derivedMemoStats.misses++;
  const result = derive(memo.identity);
  if (result.cacheable === false) memo.values.delete(field);
  else memo.values.set(field, result);
  return result.value;
}

function clearDerivedMemo() {
  _derivedMemo.clear();
}

// The first stated alias value, or null when the usage states none of them:
// null keeps whatever an earlier record for the same message id counted.
function readUsageField(usage, keys) {
  for (const key of keys) {
    const value = usage?.[key];
    if ((typeof value === 'number' || (typeof value === 'string' && value.trim()))
      && Number.isFinite(+value) && +value >= 0) return +value;
  }
  return null;
}

function emptyTokenUsage() {
  return {
    availability: 'unavailable',
    input: 0,
    output: 0,
    totalInput: 0,
    totalOutput: 0,
    cacheRead: 0,
    cacheCreate: 0,
    contextWindow: 0,
    contextWindowMax: 0,
    turnCount: 0,
  };
}

// PV-2 — background work a session started and has not heard back from:
// async `Agent` launches (and `SendMessage` resumes), `Workflow` runs,
// teammates, `run_in_background` Bash and Monitor watches. Each start carries ids the
// harness later quotes in a `<task-notification>` (`<task-id>`,
// `<tool-use-id>`); a notification with a status, or a `TaskStop`, ends it.
// Folded over the whole transcript with the aggregate, so a launch far
// behind the tail window still counts. An ended agent or workflow keeps its
// item with `endedAt`, the proof that releases a helper stopped mid-call. The
// list is replaced, never mutated, so clones and provisional folds share it
// safely.
const BACKGROUND_ITEM_LIMIT = 64;
// A background shell with no notification counts at most this long, and so
// does a crew member silent inside one tool call.
const BACKGROUND_SHELL_MAX_MS = 30 * 60 * 1000;
// A crew member silent between calls may be in a long think.
const CREW_THINK_MAX_MS = 5 * 60 * 1000;
const TASK_NOTIFICATION_PATTERN = /<task-notification>([\s\S]*?)(?:<\/task-notification>|$)/g;
const TASK_STOP_TOOLS = new Set(['TaskStop', 'KillShell', 'KillBash']);

function backgroundId(value) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 256) : null;
}

// Harness notices only: a queued notification, its mid-turn delivery, or a
// user record's own text. Never an assistant quoting one or a tool result
// that read a file holding one.
function harnessNoticeText(entry) {
  if (entry.type === 'queue-operation') {
    return entry.operation === 'enqueue' && typeof entry.content === 'string' ? entry.content : '';
  }
  if (entry.type === 'attachment') {
    const attachment = entry.attachment;
    return attachment?.type === 'queued_command' && typeof attachment.prompt === 'string' ? attachment.prompt : '';
  }
  if (entry.type !== 'user') return '';
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n');
}

// The ids every finished task in `text` names. A Monitor `<event>` without
// a status is news from a watch that still runs, not its end.
function finishedTaskIds(text) {
  if (!text || !text.includes('<task-notification>')) return [];
  const ids = [];
  for (const [, body] of text.matchAll(TASK_NOTIFICATION_PATTERN)) {
    if (body.includes('<event>') && !body.includes('<status>')) continue;
    for (const tag of ['task-id', 'tool-use-id']) {
      const id = backgroundId(body.match(new RegExp(`<${tag}>([^<]{1,256})</${tag}>`))?.[1]);
      if (id) ids.push(id);
    }
  }
  return ids;
}

function foldBackgroundWork(items, entry, stops) {
  if (!entry || typeof entry !== 'object') return items;
  let next = items;
  const at = toEpochMs(entry.timestamp ?? entry.created_at);
  const end = (ids) => {
    const named = item => item.endedAt == null && item.ids.some(id => ids.includes(id));
    if (!next.some(named)) return;
    next = next.flatMap((item) => {
      if (!named(item)) return [item];
      return item.agentId || item.runId ? [{ ...item, endedAt: at ?? 0 }] : [];
    });
  };
  const start = (item) => {
    const others = next.filter(other => !other.ids.some(id => item.ids.includes(id)));
    next = [
      ...others.filter(other => other.endedAt != null).slice(-BACKGROUND_ITEM_LIMIT),
      ...[...others.filter(other => other.endedAt == null), item].slice(-BACKGROUND_ITEM_LIMIT),
    ];
  };

  if (entry.type === 'assistant' && Array.isArray(entry.message?.content)) {
    for (const block of entry.message.content) {
      if (block?.type !== 'tool_use') continue;
      if (TASK_STOP_TOOLS.has(block.name)) {
        const id = backgroundId(block.input?.task_id) || backgroundId(block.input?.shell_id) || backgroundId(block.input?.bash_id);
        const callId = backgroundId(block.id);
        if (id && callId) {
          stops.set(callId, id);
          trimCache(stops, BACKGROUND_ITEM_LIMIT);
        }
      } else if (block.name === 'Monitor' && backgroundId(block.id)) {
        start({ kind: 'monitor', ids: [backgroundId(block.id)], agentId: null, at });
      }
    }
    return next;
  }

  if (entry.type === 'user' && Array.isArray(entry.message?.content)) {
    const blocks = entry.message.content.filter(item => item?.type === 'tool_result');
    for (const [index, block] of blocks.entries()) {
      const toolUseId = backgroundId(block.tool_use_id);
      const result = toolResultMetadata(entry, blocks, index);
      const target = stops.get(toolUseId);
      stops.delete(toolUseId);
      if (block.is_error === true || result?.success === false || result?.status === 'failed' || result?.interrupted) {
        if (toolUseId) end([toolUseId]);
        continue;
      }
      if (target) {
        end([target]);
        continue;
      }
      const bashId = backgroundId(result?.backgroundTaskId);
      const teammate = result?.status === 'teammate_spawned';
      const agentId = backgroundId(result?.isAsync === true || teammate ? result.agentId : null)
        || backgroundId(result?.resumedAgentId);
      const runId = result?.status === 'async_launched' && backgroundId(result.taskId) ? backgroundId(result.runId) : null;
      if (runId) {
        start({ kind: 'workflow', ids: [backgroundId(result.taskId), toolUseId].filter(Boolean), agentId: null, runId, at });
      } else if (bashId) {
        start({ kind: 'bash', ids: [bashId, toolUseId].filter(Boolean), agentId: null, at });
      } else if (agentId) {
        start({ kind: teammate ? 'teammate' : 'agent', ids: [agentId, toolUseId].filter(Boolean), agentId, at });
      } else if (toolUseId && backgroundId(result?.taskId)
        && next.some(item => item.kind === 'monitor' && item.ids.includes(toolUseId))) {
        // A Monitor's result names the task id its notifications quote.
        next = next.map(item => (item.kind === 'monitor' && item.ids.includes(toolUseId)
          ? { ...item, ids: [...item.ids, backgroundId(result.taskId)] }
          : item));
      }
    }
  }
  end(finishedTaskIds(harnessNoticeText(entry)));
  return next;
}

function createTranscriptAggregate(filePath) {
  return {
    filePath,
    dev: 0,
    ino: 0,
    size: 0,
    mtimeMs: 0,
    guard: Buffer.alloc(0),
    trailing: Buffer.alloc(0),
    discardingLine: false,
    list: createTranscriptList(),
    headLines: 0,
    headBytes: 0,
    usage: emptyTokenUsage(),
    usageById: new Map(),
    activity: {},
    launches: [],
    projection: createTranscriptProjection(),
    background: [],
    pendingStops: new Map(),
    displayUsage: null,
    displayLaunches: null,
    displayProjection: null,
    displayBackground: null,
  };
}

function cloneTranscriptAggregate(aggregate) {
  if (!aggregate) return null;
  return {
    ...aggregate,
    guard: Buffer.from(aggregate.guard),
    trailing: Buffer.from(aggregate.trailing),
    list: cloneTranscriptList(aggregate.list),
    usage: { ...aggregate.usage },
    usageById: new Map(aggregate.usageById),
    pendingStops: new Map(aggregate.pendingStops),
    activity: cloneClaudeActivity(aggregate.activity),
    launches: aggregate.launches.map((launch) => ({ ...launch })),
    projection: cloneTranscriptProjection(aggregate.projection),
  };
}

function appendTranscriptGuard(aggregate, chunk) {
  if (chunk.length >= TRANSCRIPT_GUARD_BYTES) {
    aggregate.guard = Buffer.from(chunk.subarray(chunk.length - TRANSCRIPT_GUARD_BYTES));
    return;
  }
  const combined = aggregate.guard.length ? Buffer.concat([aggregate.guard, chunk]) : Buffer.from(chunk);
  aggregate.guard = combined.length > TRANSCRIPT_GUARD_BYTES
    ? Buffer.from(combined.subarray(combined.length - TRANSCRIPT_GUARD_BYTES))
    : combined;
}

function addTranscriptEntry(aggregate, entry) {
  if (aggregate.usageOnly) {
    // A helper's price needs its usage and the model to price it at; the
    // narration, tool and presentation folds would be thrown away.
    const msg = isClaudeConversationRecord(entry) ? entry.message : null;
    addModelHistory(aggregate.projection, entry, msg);
    foldTranscriptUsage(aggregate, entry, msg);
    return;
  }
  if (aggregate.headLines <= 200 && aggregate.headBytes <= MAX_HEAD_BYTES) {
    foldFirstPrompt(aggregate.list, entry);
  }
  foldTranscriptList(aggregate.list, entry);
  const msg = isClaudeConversationRecord(entry) ? entry.message : null;
  const prompt = msg && foldClaudeActivity(aggregate.activity, entry, msg, aggregate.projection);
  addTranscriptProjectionEntry(aggregate.projection, entry, msg, prompt);
  aggregate.background = foldBackgroundWork(aggregate.background || [], entry, aggregate.pendingStops);
  if (entry.type === 'call-started') foldStartedCall(aggregate.activity, entry);
  if (!msg) return;
  foldTranscriptUsage(aggregate, entry, msg);
  foldAgentLaunches(aggregate, msg);
}

// Provisional views share the prior usage object’s nested fields. Replace
// model buckets rather than mutating the committed fold on a torn last row.
function adjustModelUsage(usage, contribution, sign) {
  const name = contribution?.model;
  if (typeof name !== 'string' || !name || name.length > 128 || !contribution.observed) return;
  const parts = usage.byModel || {};
  const prior = Object.hasOwn(parts, name) ? parts[name] : null;
  if (!prior && (sign < 0 || Object.keys(parts).length >= 64)) return;
  const next = { turnCount: (prior?.turnCount || 0) + sign };
  for (const field of ['input', 'output', 'cacheRead', 'cacheCreate', 'cacheCreate1h']) {
    next[field] = (prior?.[field] || 0) + sign * contribution[field];
  }
  usage.byModel = { ...parts, [name]: next };
  if (!next.turnCount) delete usage.byModel[name];
}

function foldTranscriptUsage(aggregate, entry, msg) {
  if (msg?.usage && !entry.isVirtual && !isClaudeModelStub(msg.model || entry.model)) {
    const usage = msg.usage;
    const input = readUsageField(usage, ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens']);
    const output = readUsageField(usage, ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens']);
    const cacheRead = readUsageField(usage, CLAUDE_CACHE_FIELD_MAP.cacheRead);
    const cacheCreate = readUsageField(usage, CLAUDE_CACHE_FIELD_MAP.cacheCreate);
    // Claude Code writes one record per content block, each repeating its
    // message's usage: a repeat replaces the count, never adds. A repeat may
    // re-state only some fields (the rest keep their earlier values), and a
    // few recent message ids are remembered, so repeats interleaved across
    // messages (A, B, A) still count once.
    const id = typeof msg.id === 'string' && msg.id ? msg.id : null;
    const previous = id ? aggregate.usageById.get(id) ?? null : null;
    const previousLongWrites = previous?.cacheCreate1h ?? 0;
    const long = readUsageField(usage.cache_creation, ['ephemeral_1h_input_tokens']);
    const short = readUsageField(usage.cache_creation, ['ephemeral_5m_input_tokens']);
    const longWrites = long ?? previousLongWrites;
    const shortWrites = short
      ?? (previous?.cacheCreate ?? 0) - previousLongWrites;
    const writes = cacheCreate ?? shortWrites + longWrites;
    const contribution = {
      hasInput: input !== null || !!previous?.hasInput,
      hasOutput: output !== null || !!previous?.hasOutput,
      observed: !!previous?.observed || [input, output, cacheRead, cacheCreate, long, short].some(v => v !== null),
      input: input ?? previous?.input ?? 0,
      output: output ?? previous?.output ?? 0,
      cacheRead: cacheRead ?? previous?.cacheRead ?? 0,
      cacheCreate: writes,
      cacheCreate1h: Math.max(0, Math.min(longWrites, writes)),
    };
    const delta = {
      input: contribution.input - (previous?.input ?? 0),
      output: contribution.output - (previous?.output ?? 0),
      cacheRead: contribution.cacheRead - (previous?.cacheRead ?? 0),
      cacheCreate: contribution.cacheCreate - (previous?.cacheCreate ?? 0),
      cacheCreate1h: contribution.cacheCreate1h - previousLongWrites,
    };
    // A cost-state already covers earlier blocks, even repeats of this message.
    const cost = aggregate.projection.cost;
    // Haiku 5.5 above 100K prompt tokens costs five times the registry's
    // base rate across all fields, including one-hour writes. Reprice the
    // whole request on a repeated block that crosses the threshold.
    contribution.model = msg.model || entry.model || previous?.model || aggregate.projection.modelHistory.at(-1)?.model;
    const estimate = estimateCost(contribution, contribution.model, 'claude');
    const longPrompt = estimate.rateMatch === 'haiku-5-5'
      && contribution.input + contribution.cacheRead + contribution.cacheCreate > 100_000;
    contribution.usd = (estimate.usd || 0) * (longPrompt ? 5 : 1);
    const usd = contribution.usd - (previous?.usd || 0);
    if (usd) {
      aggregate.projection._ownUsd += usd;
      if (cost) {
        cost.usd += usd;
        cost.rateMatch = cost.source === 'provider' || cost.rateMatch === estimate.rateMatch ? estimate.rateMatch : null;
        cost.source = 'mixed';
        cost.unknownModel ||= estimate.unknownModel;
      }
    }
    if (id) {
      aggregate.usageById.delete(id);
      aggregate.usageById.set(id, contribution);
      while (aggregate.usageById.size > USAGE_ID_WINDOW) {
        aggregate.usageById.delete(aggregate.usageById.keys().next().value);
      }
    }
    const incomplete = part => Number(!!part && (!part.hasInput || !part.hasOutput));
    const totals = aggregate.usage;
    totals._incomplete = (totals._incomplete || 0) + incomplete(contribution) - incomplete(previous);
    if (!contribution.observed) {
      if (totals.turnCount) totals.availability = 'partial';
      return;
    }
    adjustModelUsage(totals, previous, -1);
    adjustModelUsage(totals, contribution, 1);
    totals.availability = totals._incomplete ? 'partial' : 'observed';
    aggregate.usage.totalInput += delta.input;
    aggregate.usage.totalOutput += delta.output;
    aggregate.usage.cacheRead += delta.cacheRead;
    aggregate.usage.cacheCreate += delta.cacheCreate;
    if (delta.cacheCreate1h) aggregate.usage.cacheCreate1h = (aggregate.usage.cacheCreate1h || 0) + delta.cacheCreate1h;
    aggregate.usage.contextWindow = contribution.input + contribution.cacheRead + contribution.cacheCreate;
    if (!previous?.observed) aggregate.usage.turnCount++;
    aggregate.usage.input = aggregate.usage.totalInput;
    aggregate.usage.output = aggregate.usage.totalOutput;
  }
}

function foldAgentLaunches(aggregate, msg) {
  if (msg.role !== 'assistant' || !Array.isArray(msg.content)) return;
  for (const block of msg.content) {
    if (block?.type !== 'tool_use' || block.name !== 'Agent' || !block.input) continue;
    const prompt = typeof block.input.prompt === 'string' ? block.input.prompt : '';
    aggregate.launches.push({
      name: typeof block.input.description === 'string' ? block.input.description.substring(0, 256) : null,
      agentType: 'sub-agent',
      subagentKind: typeof block.input.subagent_type === 'string'
        ? block.input.subagent_type.substring(0, 128)
        : null,
      promptHash: prompt ? stableHash(prompt) : null,
      // PV-15 — the id a child's meta file names (`toolUseId`).
      toolUseId: typeof block.id === 'string' && block.id ? block.id.substring(0, 256) : null,
    });
    if (aggregate.launches.length > TRANSCRIPT_MAX_AGENT_LAUNCHES) {
      aggregate.launches.splice(0, aggregate.launches.length - TRANSCRIPT_MAX_AGENT_LAUNCHES);
    }
  }
}

function parseTranscriptLine(aggregate, lineBuffer) {
  if (aggregate.usageOnly && !lineBuffer.includes('"usage"')) return;
  if (aggregate.headLines <= 200) {
    aggregate.headLines++;
    aggregate.headBytes += lineBuffer.length + 1;
  }
  let line = lineBuffer;
  if (line.length > 0 && line[line.length - 1] === 13) line = line.subarray(0, line.length - 1);
  if (line.length === 0) return;
  let entry;
  try {
    entry = JSON.parse(line.toString('utf8'));
  } catch {
    _transcriptAggregateStats.malformedLines++;
    return;
  }
  if (!entry || typeof entry !== 'object') return;
  addTranscriptEntry(aggregate, entry);
  _transcriptAggregateStats.parsedLines++;
}

function appendTranscriptPartial(aggregate, segment) {
  if (aggregate.discardingLine || segment.length === 0) return;
  if (aggregate.trailing.length + segment.length > TRANSCRIPT_MAX_LINE_BYTES) {
    aggregate.trailing = Buffer.alloc(0);
    aggregate.discardingLine = true;
    aggregate.headBytes = MAX_HEAD_BYTES + 1;
    _transcriptAggregateStats.oversizedLines++;
    return;
  }
  aggregate.trailing = aggregate.trailing.length
    ? Buffer.concat([aggregate.trailing, segment])
    : Buffer.from(segment);
}

function processTranscriptChunk(aggregate, chunk, offset = 0, deadline = Infinity) {
  if (!offset) appendTranscriptGuard(aggregate, chunk);
  while (offset < chunk.length) {
    const newline = chunk.indexOf(10, offset);
    if (newline === -1) {
      appendTranscriptPartial(aggregate, chunk.subarray(offset));
      break;
    }

    const segment = chunk.subarray(offset, newline);
    if (aggregate.discardingLine) {
      aggregate.discardingLine = false;
      aggregate.trailing = Buffer.alloc(0);
    } else if (aggregate.trailing.length + segment.length > TRANSCRIPT_MAX_LINE_BYTES) {
      aggregate.trailing = Buffer.alloc(0);
      aggregate.headBytes = MAX_HEAD_BYTES + 1;
      _transcriptAggregateStats.oversizedLines++;
    } else {
      const line = aggregate.trailing.length
        ? Buffer.concat([aggregate.trailing, segment])
        : segment;
      aggregate.trailing = Buffer.alloc(0);
      parseTranscriptLine(aggregate, line);
    }
    offset = newline + 1;
    if (deadline !== Infinity && performance.now() >= deadline) return offset;
  }
  return chunk.length;
}

function statIdentity(stat) {
  return {
    dev: Number(stat.dev) || 0,
    ino: Number(stat.ino) || 0,
    size: Number(stat.size) || 0,
    mtimeMs: Number(stat.mtimeMs) || 0,
    ctimeMs: Number(stat.ctimeMs) || 0,
  };
}

function sameTranscriptTarget(left, right) {
  return Boolean(left && right)
    && left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function estimateTranscriptAggregateBytes(aggregate) {
  if (!aggregate) return 0;
  let bytes = 256
    + estimateStringBytes(aggregate.filePath)
    + (aggregate.guard?.byteLength || 0)
    + (aggregate.trailing?.byteLength || 0)
    + estimateJsonValueBytes(aggregate.usage);
  bytes += estimateJsonValueBytes([aggregate.list, aggregate.displayList, aggregate.usageById]);
  bytes += estimateJsonValueBytes(aggregate.projection);
  bytes += estimateJsonValueBytes(aggregate.activity);
  if (aggregate.displayActivity !== aggregate.activity) bytes += estimateJsonValueBytes(aggregate.displayActivity);
  if (aggregate.displayUsage && aggregate.displayUsage !== aggregate.usage) {
    bytes += estimateJsonValueBytes(aggregate.displayUsage);
  }
  if (aggregate.displayProjection && aggregate.displayProjection !== aggregate.projection) {
    bytes += estimateJsonValueBytes(aggregate.displayProjection);
  }
  bytes += estimateJsonValueBytes(aggregate.background || []);
  bytes += estimateJsonValueBytes(aggregate.pendingStops);
  if (aggregate.displayBackground && aggregate.displayBackground !== aggregate.background) {
    bytes += estimateJsonValueBytes(aggregate.displayBackground);
  }

  const seenLaunches = new Set();
  const addLaunches = (launches) => {
    if (!Array.isArray(launches)) return;
    bytes += 32 + (launches.length * 8);
    for (const launch of launches) {
      if (!launch || seenLaunches.has(launch)) continue;
      seenLaunches.add(launch);
      bytes += 64
        + estimateStringBytes(launch.name)
        + estimateStringBytes(launch.agentType)
        + estimateStringBytes(launch.subagentKind)
        + estimateStringBytes(launch.promptHash)
        + estimateStringBytes(launch.toolUseId);
    }
  };
  addLaunches(aggregate.launches);
  if (aggregate.displayLaunches !== aggregate.launches) addLaunches(aggregate.displayLaunches);
  return bytes;
}

function estimateTranscriptRecordBytes(filePath, record) {
  return 160
    + estimateStringBytes(filePath)
    + estimateTranscriptAggregateBytes(record?.aggregate)
    + (record?.pendingTarget ? 64 : 0);
}

function deleteTranscriptRecord(filePath, { evicted = false, reason = null } = {}) {
  const record = _transcriptAggregateCache.get(filePath);
  if (!record) return;
  _transcriptAggregateCache.delete(filePath);
  _transcriptAggregateCacheBytes = Math.max(
    0,
    _transcriptAggregateCacheBytes - (record.estimatedBytes || 0)
  );
  if (evicted) {
    _transcriptAggregateStats.cacheEvictions++;
    if (reason === 'bytes') _transcriptAggregateStats.cacheByteEvictions++;
    if (reason === 'entries') _transcriptAggregateStats.cacheEntryEvictions++;
  }
}

function clearTranscriptAggregateCache() {
  for (const record of _transcriptAggregateCache.values()) {
    record.generation = (record.generation || 0) + 1;
    record.pendingTarget = null;
  }
  _transcriptAggregateCache.clear();
  _transcriptAggregateCacheBytes = 0;
  _retainedPassPaths = new Set();
  _hardRejectedTargets.clear();
}

const _hardRejectedTargets = new Map();
const HARD_REJECTED_TARGETS_MAX = 512;

function rememberHardRejectedTarget(filePath, target) {
  if (!filePath || !target) return;
  _hardRejectedTargets.delete(filePath);
  _hardRejectedTargets.set(filePath, target);
  if (_hardRejectedTargets.size > HARD_REJECTED_TARGETS_MAX) {
    _hardRejectedTargets.delete(_hardRejectedTargets.keys().next().value);
  }
}

// Until a pass completes, the previous one still names transcripts this one
// has yet to reach: they are the oldest entries, and first in line otherwise.
function inActivePass(filePath) {
  return Boolean(_activePassPaths?.has(filePath)) || _retainedPassPaths.has(filePath);
}

function finishActivePass(paths) {
  _retainedPassPaths = paths;
  trimTranscriptAggregates();
}

// Least recently used first, sparing pending scans, the active working set and
// the record being touched. Past the hard limit the touched record itself goes:
// dropping the oldest instead would rescan the whole set on every pass.
function trimTranscriptAggregates(touchedPath = null) {
  const overHard = () => _transcriptAggregateCache.size > TRANSCRIPT_AGGREGATE_HARD_MAX
    || _transcriptAggregateCacheBytes > TRANSCRIPT_AGGREGATE_HARD_MAX_BYTES;
  if (_transcriptAggregateCache.size > TRANSCRIPT_AGGREGATE_CACHE_MAX
    || _transcriptAggregateCacheBytes > TRANSCRIPT_AGGREGATE_CACHE_MAX_BYTES) {
    for (const [filePath, record] of _transcriptAggregateCache) {
      const overBytes = _transcriptAggregateCacheBytes > TRANSCRIPT_AGGREGATE_CACHE_MAX_BYTES;
      if (!overBytes && _transcriptAggregateCache.size <= TRANSCRIPT_AGGREGATE_CACHE_MAX) break;
      if (record.pendingTarget || filePath === touchedPath || inActivePass(filePath)) continue;
      deleteTranscriptRecord(filePath, { evicted: true, reason: overBytes ? 'bytes' : 'entries' });
    }
    const touched = _transcriptAggregateCache.get(touchedPath);
    if (touched && !touched.pendingTarget && overHard()) {
      deleteTranscriptRecord(touchedPath, {
        evicted: true, reason: _transcriptAggregateCacheBytes > TRANSCRIPT_AGGREGATE_HARD_MAX_BYTES ? 'bytes' : 'entries',
      });
    }
    _transcriptAggregateStats.peakOverrunBytes = Math.max(_transcriptAggregateStats.peakOverrunBytes,
      _transcriptAggregateCacheBytes - TRANSCRIPT_AGGREGATE_CACHE_MAX_BYTES);
  }
  return !overHard();
}

// glm.js: a transcript read whose pre/post validation failed must leave
// nothing behind. Every cache keyed on the path is dropped synchronously;
// scans are bound to their record object, so a pending async scan for this
// path can no longer match a record re-created later, and its settle()
// cannot publish (settle() also discards a scan whose target changed).
function invalidateTranscriptPath(filePath) {
  if (!filePath) return;
  _hardRejectedTargets.delete(filePath);
  const record = _transcriptAggregateCache.get(filePath);
  if (record) {
    record.generation = (record.generation || 0) + 1;
    record.pendingTarget = null;
  }
  deleteTranscriptRecord(filePath);
  _derivedMemo.delete(filePath);
  deleteTailState(filePath);
}

function touchTranscriptRecord(filePath, record) {
  const existing = _transcriptAggregateCache.get(filePath);
  if (existing) {
    _transcriptAggregateCacheBytes = Math.max(
      0,
      _transcriptAggregateCacheBytes - (existing.estimatedBytes || 0)
    );
    _transcriptAggregateCache.delete(filePath);
  }
  // A touch that changed nothing keeps its estimate: every session reads
  // its aggregate several times per scan (SV-1).
  const pending = Boolean(record.pendingTarget);
  if (record.estimatedFor !== record.aggregate || record.estimatedPending !== pending || record.estimatedBytes === undefined) {
    record.estimatedBytes = estimateTranscriptRecordBytes(filePath, record);
    record.estimatedFor = record.aggregate;
    record.estimatedPending = pending;
  }
  _transcriptAggregateCache.set(filePath, record);
  _transcriptAggregateCacheBytes += record.estimatedBytes;
  const withinLimits = trimTranscriptAggregates(filePath);
  const retained = _transcriptAggregateCache.get(filePath) === record;
  if (!retained) _transcriptAggregateStats.cacheRejectedEntries++;
  return retained && withinLimits;
}

function transcriptWindowMatches(filePath, endOffset, window) {
  if (!window || window.length === 0) return true;
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.allocUnsafe(window.length);
    const bytesRead = fs.readSync(fd, buffer, 0, window.length, endOffset - window.length);
    _transcriptAggregateStats.guardBytesRead += bytesRead;
    return bytesRead === window.length && buffer.equals(window);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function transcriptGuardMatches(filePath, aggregate) {
  if (!aggregate) return true;
  return transcriptWindowMatches(filePath, aggregate.size, aggregate.guard);
}

function finishTranscriptAggregate(aggregate, target) {
  aggregate.dev = target.dev;
  aggregate.ino = target.ino;
  aggregate.size = target.size;
  aggregate.mtimeMs = target.mtimeMs;
  aggregate.ctimeMs = target.ctimeMs;
  aggregate.displayList = aggregate.list;
  aggregate.displayActivity = aggregate.activity;
  aggregate.displayUsage = aggregate.usage;
  aggregate.displayLaunches = aggregate.launches;
  aggregate.displayProjection = aggregate.projection;
  aggregate.displayBackground = aggregate.background;
  if (!aggregate.discardingLine && aggregate.trailing.length > 0) {
    let trailing = aggregate.trailing;
    if (trailing[trailing.length - 1] === 13) trailing = trailing.subarray(0, trailing.length - 1);
    try {
      const provisional = {
        usageOnly: aggregate.usageOnly,
        list: cloneTranscriptList(aggregate.list),
        headLines: aggregate.headLines + 1,
        headBytes: aggregate.headBytes + trailing.length,
        usage: { ...aggregate.usage },
        usageById: new Map(aggregate.usageById),
        activity: cloneClaudeActivity(aggregate.activity),
        launches: aggregate.launches.slice(),
        projection: cloneTranscriptProjection(aggregate.projection),
        background: aggregate.background,
        pendingStops: new Map(aggregate.pendingStops),
      };
      addTranscriptEntry(provisional, JSON.parse(trailing.toString('utf8')));
      aggregate.displayList = provisional.list;
      aggregate.displayActivity = provisional.activity;
      aggregate.displayUsage = provisional.usage;
      aggregate.displayLaunches = provisional.launches;
      aggregate.displayProjection = provisional.projection;
      aggregate.displayBackground = provisional.background;
    } catch {
      // An incomplete trailing record remains pending until a newline arrives.
    }
  }
  return aggregate;
}

function scanTranscriptRangeSync(filePath, target, mode, baseAggregate, start) {
  const aggregate = mode === 'append'
    ? cloneTranscriptAggregate(baseAggregate)
    : createTranscriptAggregate(filePath);
  let fd;
  let position = start;
  try {
    fd = fs.openSync(filePath, 'r');
    while (position < target.size) {
      const requested = Math.min(TRANSCRIPT_SCAN_CHUNK_BYTES, target.size - position);
      const chunk = Buffer.allocUnsafe(requested);
      const bytesRead = fs.readSync(fd, chunk, 0, requested, position);
      if (bytesRead <= 0) break;
      const value = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
      processTranscriptChunk(aggregate, value);
      position += bytesRead;
      _transcriptAggregateStats.bytesRead += bytesRead;
    }
    if (position !== target.size) throw new Error('Transcript changed during scan');
    return finishTranscriptAggregate(aggregate, target);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Every notification makes the server collect all sessions again, so scans
// that settle together share one: sent when the batch drains, or after
// TRANSCRIPT_NOTIFY_INTERVAL_MS while it is still running.
function notifyTranscriptDataReady(filePath, reason) {
  if (_adapterShutdown || typeof _dataReadyCallback !== 'function') return;
  if (_pendingDataReady) _transcriptAggregateStats.dataReadyCoalesced++;
  _pendingDataReady = { filePath, reason };
  if (!_dataReadyTimer) {
    _dataReadyTimer = setTimeout(flushTranscriptDataReady, TRANSCRIPT_NOTIFY_INTERVAL_MS);
    _dataReadyTimer.unref?.();
  }
  if (!_activeTranscriptScans && !_transcriptScanQueue.length) flushTranscriptDataReady();
}

function cancelTranscriptDataReady() {
  clearTimeout(_dataReadyTimer);
  _dataReadyTimer = null;
  _pendingDataReady = null;
}

function flushTranscriptDataReady() {
  const ready = _pendingDataReady;
  cancelTranscriptDataReady();
  if (!ready || _adapterShutdown || typeof _dataReadyCallback !== 'function') return;
  _transcriptAggregateStats.dataReadyNotifications++;
  try {
    _dataReadyCallback({
      provider: 'claude',
      path: ready.filePath,
      kind: 'transcript',
      reason: ready.reason,
    });
  } catch {
    // Completion notification must not fail the scan worker.
  }
}

// Prepare the expensive, clock-independent presentation inputs as each
// stream lands. A single poll should never pay to sanitize an entire fleet.
function prepareTranscriptView(task, aggregate) {
  const view = task.record.view;
  if (!view) return;
  const previous = _scan;
  _scan = createListScan();
  _scan.identities.set(task.filePath, task.target);
  _scan.aggregates.set(task.filePath, aggregate);
  try {
    const { filePath } = task;
    const { project, tailCount, context } = view;
    const detail = getClaudeTranscriptSummary(filePath, tailCount, project);
    getTranscriptProjection(filePath, project, detail.model);
    if (context) getClaudeToolResults(filePath, context.sessionId);
  } finally {
    _scan = previous;
  }
}

function runNextTranscriptScan() {
  if (_adapterShutdown) return;
  while (_activeTranscriptScans < TRANSCRIPT_SCAN_CONCURRENCY && _transcriptScanQueue.length > 0) {
    const task = _transcriptScanQueue.shift();
    if (task.epoch !== _transcriptScanEpoch) continue;
    const record = _transcriptAggregateCache.get(task.filePath);
    if (!record || record !== task.record || record.generation !== task.generation) continue;
    _activeTranscriptScans++;
    const aggregate = task.mode === 'append'
      ? cloneTranscriptAggregate(task.baseAggregate)
      : createTranscriptAggregate(task.filePath);
    let settled = false;
    let stream = null;
    let received = 0;
    let headGuard = null;
    // A truncate-then-regrow race can deliver the head window across several
    // small chunks, so the guard must accumulate to its full width.
    const headGuardBytes = Math.min(TRANSCRIPT_GUARD_BYTES, task.target.size - task.start);
    const settle = (err = null) => {
      if (settled) return;
      settled = true;
      if (_adapterShutdown || task.epoch !== _transcriptScanEpoch) return;
      if (stream) _activeTranscriptStreams.delete(stream);
      _activeTranscriptScans--;
      const currentRecord = _transcriptAggregateCache.get(task.filePath);
      if (currentRecord === task.record && currentRecord?.generation === task.generation) {
        currentRecord.pendingTarget = null;
        _derivedMemo.delete(task.filePath);
        if (err) {
          _transcriptAggregateStats.scanErrors++;
        } else {
          let currentTarget = null;
          try { currentTarget = statIdentity(fs.statSync(task.filePath)); } catch { /* file disappeared */ }
          const finished = finishTranscriptAggregate(aggregate, task.target);
          // The same dev/ino with a size that only grew means appends raced
          // the scan, so the scanned range is still valid and the next pass
          // appends the new bytes (SV-1); rotations, truncations and vanished
          // files still discard. A file truncated mid-read ends its stream
          // early without an error, so the scan must have received exactly
          // the requested bytes. And a rewrite that raced the stream must
          // not freeze stale content into the cache: the scanned range's
          // head and tail windows must still match the file, and an append's
          // inherited base must still match its guard.
          const commit = Boolean(currentTarget)
            && currentTarget.dev === task.target.dev
            && currentTarget.ino === task.target.ino
            && (currentTarget.size > task.target.size || sameTranscriptTarget(currentTarget, task.target))
            && received === task.target.size - task.start
            && transcriptGuardMatches(task.filePath, finished)
            && (!headGuard || transcriptWindowMatches(task.filePath, task.start + headGuard.length, headGuard))
            && (task.mode !== 'append' || transcriptGuardMatches(task.filePath, task.baseAggregate));
          if (commit) {
            currentRecord.aggregate = finished;
            if (sameTranscriptTarget(currentTarget, task.target)) {
              try { prepareTranscriptView(task, finished); } catch { /* retry derivation on the next poll */ }
            }
            _transcriptAggregateStats.asyncCompletions++;
          } else {
            _transcriptAggregateStats.staleAsyncScans++;
          }
        }
        const retained = touchTranscriptRecord(task.filePath, currentRecord);
        if (!retained && !err) {
          rememberHardRejectedTarget(task.filePath, task.target);
        }
        if (retained || err) {
          notifyTranscriptDataReady(task.filePath, err ? 'transcript-scan-error' : 'transcript-scan-complete');
        }
      } else {
        notifyTranscriptDataReady(task.filePath, err ? 'transcript-scan-error' : 'transcript-scan-complete');
      }
      setImmediate(runNextTranscriptScan);
    };

    if (task.start >= task.target.size) {
      settle();
      continue;
    }
    try {
      stream = fs.createReadStream(task.filePath, {
        start: task.start,
        end: task.target.size - 1,
        highWaterMark: TRANSCRIPT_SCAN_CHUNK_BYTES,
      });
    } catch (err) {
      settle(err);
      continue;
    }
    _activeTranscriptStreams.set(stream, { task, aggregate });
    let processing = false;
    let ended = false;
    // Streams can deliver a dense chunk or EOF while a slice is paused.
    // Never commit before the final deferred line has been folded.
    let gitIndex = 0;
    const finish = () => {
      if (processing || !ended || settled || _adapterShutdown || task.epoch !== _transcriptScanEpoch) return;
      // Warm parsed git evidence in bounded slices, so the first list poll
      // after settlement does not parse every command across all sessions.
      const context = record.view?.context;
      if (context && record.generation === task.generation) {
        const key = JSON.stringify(context);
        const deadline = performance.now() + TRANSCRIPT_SLICE_MS;
        while (gitIndex < aggregate.list.gitCalls.length) {
          const call = aggregate.list.gitCalls[gitIndex++];
          try { toolCallGitEvents(call, context, key); } catch { /* skip malformed input */ }
          if (performance.now() >= deadline) {
            setImmediate(finish);
            return;
          }
        }
      }
      settle();
    };
    const canPause = typeof stream.pause === 'function' && typeof stream.resume === 'function';
    const consume = (chunk, offset) => {
      if (settled || _adapterShutdown || task.epoch !== _transcriptScanEpoch) return;
      const deadline = canPause ? performance.now() + TRANSCRIPT_SLICE_MS : Infinity;
      const next = processTranscriptChunk(aggregate, chunk, offset, deadline);
      if (next < chunk.length) {
        processing = true;
        stream.pause();
        setImmediate(consume, chunk, next);
      } else if (processing) {
        processing = false;
        stream.resume();
        finish();
      }
    };
    stream.on('data', (chunk) => {
      received += chunk.length;
      if (_adapterShutdown || task.epoch !== _transcriptScanEpoch) return;
      if (chunk.length > 0 && (!headGuard || headGuard.length < headGuardBytes)) {
        const taken = chunk.subarray(0, headGuardBytes - (headGuard ? headGuard.length : 0));
        headGuard = headGuard ? Buffer.concat([headGuard, taken]) : Buffer.from(taken);
      }
      consume(chunk, 0);
      _transcriptAggregateStats.bytesRead += chunk.length;
    });
    stream.once('error', settle);
    stream.once('end', () => { ended = true; finish(); });
  }
  // Superseded tasks leave the queue without settling.
  if (_pendingDataReady && !_activeTranscriptScans) flushTranscriptDataReady();
}

function scheduleTranscriptScan(filePath, record, target, mode, baseAggregate, start) {
  if (_adapterShutdown || _transcriptScanQueue.length >= TRANSCRIPT_SCAN_QUEUE_MAX) {
    _transcriptAggregateStats.queueRejections++;
    return false;
  }
  const rejected = _hardRejectedTargets.get(filePath);
  if (rejected && sameTranscriptTarget(rejected, target)) {
    return false;
  }
  _hardRejectedTargets.delete(filePath);
  record.generation = (record.generation || 0) + 1;
  record.pendingTarget = target;
  if (!touchTranscriptRecord(filePath, record)) {
    record.generation++;
    record.pendingTarget = null;
    touchTranscriptRecord(filePath, record);
    _transcriptAggregateStats.queueRejections++;
    return false;
  }
  _transcriptScanQueue.push({
    filePath,
    // A task may only ever publish into the record object it was scheduled
    // for: a record re-created after invalidation restarts at generation 0,
    // so generations alone cannot tell an old task from the new one.
    record,
    target,
    mode,
    baseAggregate,
    start,
    generation: record.generation,
    epoch: _transcriptScanEpoch,
  });
  _transcriptAggregateStats.asyncScans++;
  if (!_activeTranscriptScans && _transcriptScanQueue.length === 1) setImmediate(runNextTranscriptScan);
  return true;
}

function getTranscriptAggregate(filePath) {
  if (!filePath || _adapterShutdown) return null;
  if (_scan?.aggregates.has(filePath)) return _scan.aggregates.get(filePath);
  _activePassPaths?.add(filePath);
  const aggregate = readTranscriptAggregate(filePath);
  _scan?.aggregates.set(filePath, aggregate);
  return aggregate;
}

function readTranscriptAggregate(filePath) {
  const target = transcriptIdentity(filePath);
  if (!target) {
    deleteTranscriptRecord(filePath);
    return null;
  }
  let record = _transcriptAggregateCache.get(filePath);
  if (!record) record = { aggregate: null, pendingTarget: null, generation: 0 };
  else touchTranscriptRecord(filePath, record);

  if (record.pendingTarget) {
    const pending = record.pendingTarget;
    if (sameTranscriptTarget(pending, target) ||
      (pending.dev === target.dev && pending.ino === target.ino && pending.size < target.size)) return record.aggregate;
    record.pendingTarget = null;
    record.generation++;
  }
  const cached = record.aggregate;
  if (cached && sameTranscriptTarget(cached, target)) return cached;

  let mode = 'full';
  let start = 0;
  if (cached) {
    if (cached.dev !== target.dev || cached.ino !== target.ino) {
      _transcriptAggregateStats.rotations++;
    } else if (target.size < cached.size) {
      _transcriptAggregateStats.truncations++;
    } else if (target.size === cached.size) {
      _transcriptAggregateStats.rewrites++;
    } else if (transcriptGuardMatches(filePath, cached)) {
      mode = 'append';
      start = cached.size;
    } else {
      _transcriptAggregateStats.guardMismatches++;
      _transcriptAggregateStats.rewrites++;
    }
  }

  if (mode === 'append') _transcriptAggregateStats.incrementalScans++;
  else _transcriptAggregateStats.fullScans++;
  const bytesToRead = target.size - start;
  if (bytesToRead > TRANSCRIPT_ASYNC_THRESHOLD_BYTES ||
    (_scan && (bytesToRead > TRANSCRIPT_SCAN_CHUNK_BYTES ||
      (_scan.syncFiles >= 8 && performance.now() >= _scan.deadline)))) {
    if (mode === 'full') {
      record.aggregate = null;
      touchTranscriptRecord(filePath, record);
    }
    scheduleTranscriptScan(filePath, record, target, mode, record.aggregate, start);
    return record.aggregate;
  }

  try {
    if (_scan) _scan.syncFiles++;
    record.aggregate = scanTranscriptRangeSync(filePath, target, mode, cached, start);
    _derivedMemo.delete(filePath);
    touchTranscriptRecord(filePath, record);
    return record.aggregate;
  } catch (error) {
    noteReadFailure(error, filePath);
    _transcriptAggregateStats.scanErrors++;
    if (mode === 'full') {
      deleteTranscriptRecord(filePath);
      _derivedMemo.delete(filePath);
      return null;
    }
    return cached;
  }
}

function shutdownClaudeAdapter() {
  if (_adapterShutdown) return;
  _adapterShutdown = true;
  _transcriptScanEpoch++;
  _dataReadyCallback = null;
  cancelTranscriptDataReady();

  _transcriptAggregateStats.cancelledQueuedScans += _transcriptScanQueue.length;
  _transcriptAggregateStats.cancelledActiveScans += _activeTranscriptStreams.size;
  _transcriptScanQueue.length = 0;

  const streams = Array.from(_activeTranscriptStreams.keys());
  _activeTranscriptStreams.clear();
  _activeTranscriptScans = 0;
  clearTranscriptAggregateCache();
  clearDerivedMemo();
  clearTailCache('claude');
  _orphanScanCache.filesByProjectDir.clear();
  _orphanScanCache.projectDirMtimes.clear();
  _orphanScanCache.subagentActivityBySessionDir.clear();
  _crewDirectories.clear();
  _teamMembershipWarned.clear();
  _teamMembershipCache.signature = '';
  _teamMembershipCache.value = new Map();
  _teamsCache.signature = '';
  _teamsCache.value = [];
  _sessionIdentityCache.clear();
  _workflowJournals.clear();
  _projectDirNameCache.clear();
  _taskFiles.clear();
  _teamDirectories.clear();
  _teamMembershipCache.leads.clear();
  _subAgentMetaCache.clear();

  for (const stream of streams) {
    try { stream.destroy(); } catch { /* shutdown is best effort */ }
  }
}

function summarizeToolInput(input, { maxLength = 60, basenameFile = true } = {}) {
  return summarizeSharedToolInput(input, {
    fields: CLAUDE_TOOL_INPUT_FIELDS,
    basenameFields: basenameFile ? ['file_path'] : [],
    maxLength,
    missingValue: null,
    stringFallback: 'none',
    objectFallback: 'none',
  });
}

// Older children without a launch id match by the first prompt in the
// bounded head. Retain just its hash in the same pass as the other fields.
function foldFirstPrompt(list, entry) {
  if (list.firstPromptHash || entry?.message?.role !== 'user') return;
  const content = entry.message.content;
  const prompt = Array.isArray(content)
    ? content.find(block => block?.type === 'text' && block.text)?.text
    : content;
  if (typeof prompt === 'string' && prompt) list.firstPromptHash = stableHash(prompt);
}

function getAgentLaunches(sessionFilePath) {
  try {
    const aggregate = getTranscriptAggregate(sessionFilePath);
    return aggregate?.displayLaunches || aggregate?.launches || [];
  } catch {
    return [];
  }
}

// A crew member works while its transcript is active, on the same window as
// `latestSubAgentActivity`, and through the silence of an open turn: a long
// build or render writes nothing until it returns. Stat the one file: that
// cache rescans its directory only every 30 s, so it can miss a child
// launched just now.
function crewMemberWorking(subagentsDir, agentId, activeThresholdMs, now) {
  if (!subagentsDir || !agentId || path.basename(agentId) !== agentId) return false;
  try {
    const filePath = path.join(subagentsDir, `agent-${agentId}.jsonl`);
    const quietMs = now - transcriptStat(filePath)?.mtimeMs;
    if (quietMs <= activeThresholdMs) return true;
    if (!(quietMs < BACKGROUND_SHELL_MAX_MS)) return false;
    const { turnState } = getClaudeTurnState(filePath);
    return turnState === 'tool_pending' || (turnState === 'working' && quietMs < CREW_THINK_MAX_MS);
  } catch {
    return false;
  }
}

// `<runDir>/journal.jsonl` is Claude Code's append-only log of a workflow run:
// a `started` row per agent, naming its phase, and a `result` row per agent
// that answered. Rows are read once, as they are appended.
const WORKFLOW_JOURNAL_READ_BYTES = 4 * 1024 * 1024;
const WORKFLOW_JOURNAL_CACHE_MAX = 128;
const _workflowJournals = new Map();

function readWorkflowJournal(runPath) {
  const file = path.join(runPath, 'journal.jsonl');
  let stat = null;
  try { stat = transcriptStat(file); } catch { /* not written yet */ }
  if (!stat?.isFile()) return null;
  const previous = _workflowJournals.get(file);
  if (previous?.complete && sameTranscriptTarget(previous, stat)) return previous;
  let fd;
  try {
    fd = fs.openSync(file, O_RDONLY_NONBLOCK_NOFOLLOW);
    if (!sameTranscriptTarget(stat, fs.fstatSync(fd))) throw new Error('Workflow journal changed');
    const resume = previous && previous.dev === stat.dev && previous.ino === stat.ino
      && (sameTranscriptTarget(previous, stat) || stat.size > previous.size)
      && guardMatches(fd, previous.offset, previous.guard);
    const journal = {
      ...statIdentity(stat), offset: resume ? previous.offset : 0,
      agents: resume ? new Map(previous.agents) : new Map(), phase: resume ? previous.phase : null,
    };
    const bytes = Buffer.allocUnsafe(Math.min(stat.size - journal.offset, WORKFLOW_JOURNAL_READ_BYTES));
    const length = fs.readSync(fd, bytes, 0, bytes.length, journal.offset);
    if (length !== bytes.length) throw new Error('Short workflow journal read');
    const complete = bytes.lastIndexOf(10) + 1;
    for (const line of bytes.toString('utf8', 0, complete).split('\n')) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const agentId = backgroundId(row?.agentId);
      if (!agentId) continue;
      if (row.type === 'started') {
        if (!journal.agents.has(agentId)) journal.agents.set(agentId, false);
        journal.phase = boundedMetaText(row.phase, 128) || journal.phase;
      } else if (row.type === 'result') {
        journal.agents.set(agentId, true);
      }
    }
    // A row longer than the window is skipped. A torn last one waits.
    journal.offset += complete || (length === WORKFLOW_JOURNAL_READ_BYTES ? length : 0);
    journal.complete = length < WORKFLOW_JOURNAL_READ_BYTES || journal.offset === stat.size;
    journal.guard = readGuardAt(fd, journal.offset);
    if (!journal.guard || !sameTranscriptTarget(stat, fs.fstatSync(fd))) throw new Error('Workflow journal changed');
    _workflowJournals.delete(file);
    _workflowJournals.set(file, journal);
    trimCache(_workflowJournals, WORKFLOW_JOURNAL_CACHE_MAX);
    return journal;
  } catch (error) {
    noteReadFailure(error, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}

// A workflow run whose process still runs (`hosted`) works until its end notice:
// its agents can think or build in silence for long. Without a process to ask,
// it works while its journal or an agent without a result does, and is given
// the active window to write its first row.
function readWorkflowRun(subagentsDir, item, { ended, hosted }, activeThresholdMs, now) {
  if (!subagentsDir || path.basename(item.runId) !== item.runId) return null;
  const runPath = path.join(subagentsDir, 'workflows', item.runId);
  const journal = readWorkflowJournal(runPath);
  const open = [...journal?.agents || []].flatMap(([id, done]) => (done ? [] : [id]));
  const recent = Boolean(journal) && now - journal.mtimeMs <= activeThresholdMs;
  const working = !ended && (hosted || recent || now - item.at <= activeThresholdMs
    || open.some(id => crewMemberWorking(runPath, id, activeThresholdMs, now)));
  if (!journal?.agents.size) return { working, progress: null };
  // An agent stopped, or closed by a provider error, never answers.
  const failed = ended ? open : open.filter((id) => {
    const turn = path.basename(id) === id ? getTranscriptTurn(path.join(runPath, `agent-${id}.jsonl`)) : null;
    return turn?.interrupted === true || Boolean(turn?.apiError);
  });
  return {
    working,
    progress: working || recent ? {
      started: journal.agents.size,
      done: journal.agents.size - open.length,
      failed: failed.length,
      phase: journal.phase,
      at: journal.mtimeMs,
    } : null,
  };
}

function backgroundItems(sessionFilePath) {
  try {
    const aggregate = getTranscriptAggregate(sessionFilePath);
    return aggregate?.displayBackground || aggregate?.background || [];
  } catch {
    return [];
  }
}

/**
 * PV-2 — `backgroundPending` is `{ count, kinds, since }` for the background
 * work this session still waits on, else null. An agent or teammate counts
 * while it works (`crewMemberWorking`), a workflow while its run does; a shell
 * or watch counts for at most 30 minutes. `since` is when the oldest counted
 * item started. Agents and workflows run inside their lead's process, so those
 * launched before `processFloor` (see `crewProcessFloor`) died with it, and a
 * workflow launched since then runs on.
 *
 * `crewProgress` adds up the running workflows, or shows the one that ended
 * last for as long as its journal is recent.
 */
function readCrew(sessionFilePath, { subagentsDir = null, activeThresholdMs = 0, now = Date.now(), processFloor = 0, hosted = false } = {}) {
  if (!sessionFilePath) return { backgroundPending: null, crewProgress: null };
  const runs = [];
  const counted = backgroundItems(sessionFilePath).filter((item) => {
    const ended = item.endedAt != null
      || (item.kind !== 'teammate' && item.at < processFloor);
    if (item.runId) {
      if (item.endedAt != null && now - item.endedAt > activeThresholdMs) return false;
      const run = readWorkflowRun(subagentsDir, item, { ended, hosted: hosted && !ended }, activeThresholdMs, now);
      if (run?.progress) runs.push(run);
      return run?.working === true;
    }
    if (item.agentId) return !ended && crewMemberWorking(subagentsDir, item.agentId, activeThresholdMs, now);
    return !ended && Number.isFinite(item.at) && now - item.at < BACKGROUND_SHELL_MAX_MS;
  });
  runs.sort((a, b) => b.progress.at - a.progress.at);
  const working = runs.filter(run => run.working);
  const shown = working.length ? working : runs.slice(0, 1);
  const total = field => shown.reduce((sum, run) => sum + run.progress[field], 0);
  const starts = counted.map(item => item.at).filter(Number.isFinite);
  return {
    backgroundPending: counted.length ? {
      count: counted.length,
      kinds: [...new Set(counted.map(item => item.kind))],
      since: starts.length ? Math.min(...starts) : null,
    } : null,
    crewProgress: shown.length ? {
      started: total('started'), done: total('done'), failed: total('failed'),
      phase: shown[0].progress.phase, source: 'workflow',
    } : null,
  };
}

// ─── Session parsing ────────────────────────────────────────

// `<synthetic>` and other `<…>` model names mark Claude Code's own text, such
// as an API error: they name no model and never speak as one.
function isClaudeModelStub(model) {
  return typeof model === 'string' && model.startsWith('<');
}

function getClaudeTranscriptSummary(filePath, tailCount, project = null) {
  if (_scan && filePath && !getTranscriptAggregate(filePath)) {
    const pending = _transcriptAggregateCache.get(filePath);
    if (pending?.pendingTarget) pending.view = { tailCount, project };
    return { model: null, lastTool: null, lastToolInput: null, lastMessage: null, dialogue: null };
  }
  const summary = filePath
    ? memoizedDerivation(filePath, `summary:${tailCount}:${project ?? ''}`, identity => ({
      value: readClaudeTranscriptSummary(filePath, tailCount, project),
      cacheable: aggregateSettledOn(filePath, identity),
    }))
    : readClaudeTranscriptSummary(null, tailCount, project);
  const turn = filePath ? getTranscriptTurn(filePath) : null;
  // A started call has no tool row yet, and a whole tail may consist of
  // virtual pairs or wrappers.
  const started = turn?.pending.findLast(call => call.started && !isClaudeWrapper(call.name));
  const latest = started ? { lastTool: started.name, lastToolInput: started.input }
    : summary.detail.lastTool ? summary.detail : turn;
  const model = summary.detail.model || (filePath && latestTranscriptModel(getTranscriptAggregate(filePath))) || summary.earlierModel;
  // Dialogue freshness is clock-derived, so only the candidates are memoized.
  return {
    ...summary.detail,
    model,
    lastTool: latest?.lastTool || null,
    lastToolInput: latest?.lastToolInput ?? null,
    dialogue: pickDialogue(summary.candidates, { now: Date.now() }),
  };
}

function readClaudeTranscriptSummary(filePath, tailCount, project = null) {
  let earlierModel = null;
  const detail = {
    model: null,
    lastTool: null,
    lastMessage: null,
    lastToolInput: null,
    dialogue: null,
  };
  const candidates = [];
  const candidateCounts = { intent: 0, plan: 0, thinking: 0, assistant: 0 };
  const addCandidate = ({ text, kind, source, actionId = null, observedAt, redacted }) => {
    if (typeof text !== 'string' || !text.trim()) return;

    if (candidateCounts[kind] >= 8 || !Number.isFinite(observedAt)) return;
    const candidate = makeDialogue({
      text,
      kind,
      source,
      observedAt,
      actionId,
      project,
    });
    if (!candidate) return;
    if (redacted) candidate.redacted = true;
    candidates.push(candidate);
    candidateCounts[kind]++;
  };

  if (filePath) {
    try {
      const list = transcriptList(filePath) || provisionalTranscript(filePath)?.list;
      const entries = list?.summaryTail || [];
      earlierModel = list?.modelInTail || null;
      const summaryStart = Math.max(0, entries.length - tailCount);

      for (let i = entries.length - 1; i >= 0; i--) {
        if (i < summaryStart && detail.model) break;
        const entry = entries[i];
        const msg = entry?.message;
        if (!msg || msg.role !== 'assistant') continue;

        // An API-error record is Claude Code's own text, whatever its model.
        const stub = entry.isVirtual || isClaudeModelStub(msg.model) || entry.isApiErrorMessage === true;
        if (!detail.model && msg.model && !stub) {
          if (i < summaryStart) {
            earlierModel = msg.model;
            break;
          }
          detail.model = msg.model;
        }
        if (i < summaryStart) continue;

        const content = msg.content;
        if (!Array.isArray(content)) continue;

        const observedAt = typeof entry.timestamp === 'string' || typeof entry.timestamp === 'number'
          ? toEpochMs(entry.timestamp)
          : null;
        if (!detail.lastTool) {
          const latest = content.findLast(block => block.type === 'tool_use' && block.name && !isClaudeWrapper(block.name));
          if (latest) {
            detail.lastTool = latest.name;
            detail.lastToolInput = latest.summary;
          }
        }
        for (const block of content) {
          if (!detail.lastMessage && block.type === 'text' && block.text) {
            const text = block.text.trim();
            if (text.length > 0) detail.lastMessage = text.substring(0, 80);
          }
          if (stub) continue;

          if (block.type === 'tool_use') {
            const input = block.input;
            if (input && typeof input === 'object' && !Array.isArray(input)) {
              const toolName = typeof block.name === 'string' && block.name.trim()
                ? block.name.trim().toLowerCase()
                : 'unknown';
              const activeForm = typeof input.activeForm === 'string' && input.activeForm.trim()
                ? input.activeForm
                : null;
              addCandidate({
                text: activeForm || input.subject,
                kind: 'intent',
                source: activeForm ? 'claude.task.activeform' : 'claude.task.subject',
                actionId: block.id,
                observedAt,
              });
              addCandidate({
                text: input.description,
                kind: 'intent',
                source: `claude.${toolName}.description`,
                actionId: block.id,
                observedAt,
              });
            }
          } else if (block.type === 'thinking') {
            addCandidate({
              text: block.thinking,
              kind: 'thinking',
              source: 'claude.thinking',
              redacted: block.redacted,
              actionId: null,
              observedAt,
            });
          } else if (block.type === 'text') {
            addCandidate({
              text: block.text,
              kind: 'assistant',
              source: 'claude.text',
              redacted: block.redacted,
              actionId: null,
              observedAt,
            });
          }
        }
        if (detail.model && detail.lastTool && detail.lastMessage) break;
      }
    } catch { /* ignore */ }
  }

  return { detail, candidates, earlierModel };
}

function getSubAgentDetail(filePath, project = null) {
  return getClaudeTranscriptSummary(filePath, 20, project);
}

function getToolHistory(sessionFilePath, maxItems = 15) {
  const tools = [];
  try {
    const entries = readJsonLines(sessionFilePath, { from: 'end', count: 100 });
    const outcomes = transcriptList(sessionFilePath)?.outcomes || provisionalTranscript(sessionFilePath)?.list.outcomes;

    for (const entry of entries) {
      const msg = entry?.message;
      if (!msg || msg.role !== 'assistant') continue;
      const content = msg.content;
      if (!Array.isArray(content)) continue;

      for (const block of content) {
        if (block.type !== 'tool_use') continue;
        const detail = summarizeToolInput(block.input, { maxLength: 81, basenameFile: false }) || '';
        const outcome = outcomes?.get(block.id);
        tools.push({ tool: block.name || 'unknown', ...toolHistoryDetail(detail), ts: entry.timestamp || 0, ...outcome });
      }
    }
  } catch { /* ignore */ }
  return tools.slice(-maxItems);
}

function getRecentMessages(sessionFilePath, maxItems = 5) {
  const messages = [];
  try {
    const entries = readJsonLines(sessionFilePath, { from: 'end', count: 60 });

    for (const entry of entries) {
      const msg = entry?.message;
      if (!msg) continue;
      const content = msg.content;
      if (!Array.isArray(content)) continue;

      for (const block of content) {
        if (block.type !== 'text' || !block.text) continue;
        const text = block.text.trim();
        if (text.length === 0) continue;
        messages.push({ role: msg.role, text: text.substring(0, 200), ts: entry.timestamp || 0 });
      }
    }
  } catch { /* ignore */ }
  return messages.slice(-maxItems);
}

// Callers without a model (session detail, or a tail window that named none)
// use the transcript's own latest model, skipping `<synthetic>` stubs, so the
// limit isn't the 200K default.
function latestTranscriptModel(aggregate) {
  const projection = aggregate?.displayProjection || aggregate?.projection;
  return projection?.modelHistory.at(-1)?.model || null;
}

function getTokenUsage(sessionFilePath, model = null, provider = 'claude') {
  try {
    const aggregate = getTranscriptAggregate(sessionFilePath);
    if (!aggregate) return emptyTokenUsage();
    const { _incomplete, ...usage } = aggregate.displayUsage || aggregate.usage;
    return {
      ...usage,
      contextWindowMax: contextWindowMaxForClaudeModel(model || latestTranscriptModel(aggregate), provider),
    };
  } catch { /* ignore */ }
  return emptyTokenUsage();
}

// A projection is memoized only once the aggregate has settled on the
// memo's file identity: a pending async scan, or an aggregate of an older
// size, must be read again when it lands.
function aggregateSettledOn(filePath, identity) {
  const record = _transcriptAggregateCache.get(filePath);
  return Boolean(identity && record?.aggregate && !record.pendingTarget
    && sameTranscriptTarget(record.aggregate, identity));
}

function isSubagentTranscriptPath(sessionFilePath) {
  return typeof sessionFilePath === 'string' && /[/\\]subagents[/\\]/.test(sessionFilePath);
}

function stripInternalProjectionFields(projection) {
  const {
    modelHistory,
    _compactionUuids,
    _allCompactions,
    _allCompactionCount,
    _allCompactionUuids,
    _taskItems,
    _taskSeq,
    _pendingTaskCreates,
    _pendingTaskUpdates,
    _ownUsd,
    _costShort,
    ...publicFields
  } = projection;
  return publicFields;
}

function getTranscriptProjection(sessionFilePath, projectPath, model, provider = 'claude', options = {}) {
  const isSubagent = options?.isSubagent === true || isSubagentTranscriptPath(sessionFilePath);
  if (!sessionFilePath || (_scan && !getTranscriptAggregate(sessionFilePath))) {
    return readTranscriptProjection(null, projectPath, model, provider, { isSubagent });
  }
  const projection = memoizedDerivation(sessionFilePath, `projection:${projectPath ?? ''}:${model ?? ''}:${provider ?? 'claude'}:${isSubagent ? 'sub' : 'main'}`, identity => ({
    value: readTranscriptProjection(sessionFilePath, projectPath, model, provider, { isSubagent }),
    cacheable: aggregateSettledOn(sessionFilePath, identity),
  }));
  return cloneTranscriptProjection(projection);
}

const EMPTY_PROJECTION = {
  ...stripInternalProjectionFields(createTranscriptProjection()),
  compactions: null,
  compactionCount: null,
  reasoningEffort: null,
};

function readTranscriptProjection(sessionFilePath, projectPath, model, provider = 'claude', options = {}) {
  const empty = { ...EMPTY_PROJECTION, todos: [], workingSet: [] };
  const contextWindowMax = contextWindowMaxForClaudeModel(model, provider);
  if (!sessionFilePath) return { ...empty, contextWindowMax };
  try {
    const aggregate = getTranscriptAggregate(sessionFilePath);
    const source = aggregate?.displayProjection || aggregate?.projection;
    if (!source) return { ...empty, contextWindowMax };
    const isSubagent = options?.isSubagent === true || isSubagentTranscriptPath(sessionFilePath);
    const projection = cloneTranscriptProjection(source);
    projection.workingSet = buildWorkingSet(projection.workingSet, {
      project: projectPath,
      filesystem: 'standard',
      home: os.homedir(),
    });
    const compactions = (isSubagent ? projection._allCompactions : projection.compactions) || [];
    const compactionCount = isSubagent
      ? (Number.isInteger(projection._allCompactionCount) ? projection._allCompactionCount : compactions.length)
      : (Number.isInteger(projection.compactionCount) ? projection.compactionCount : compactions.length);
    const effort = projection.modelHistory.at(-1)?.effort;
    return {
      ...stripInternalProjectionFields(projection),
      compactions,
      compactionCount,
      reasoningEffort: ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort) ? effort : null,
      contextWindowMax: contextWindowMaxForClaudeModel(model || latestTranscriptModel(aggregate), provider),
      ...(projection.cost ? { estimatedCost: projection.cost.usd }
        : provider === 'claude' && aggregate.displayUsage.availability === 'observed'
          ? { estimatedCost: projection._ownUsd } : {}),
    };
  } catch {
    return { ...empty, contextWindowMax };
  }
}

// Fold the same bounded state for the full transcript and for the provisional
// tail shown while a large transcript's first asynchronous scan is running.
const PENDING_CALL_LIMIT = 64;

function isClaudeWrapper(name) {
  return name === 'REPL' || name === 'Poll';
}

function cloneClaudeActivity(activity) {
  const clone = { ...activity };
  for (const key of ['main', 'whole']) {
    const turn = activity[key];
    if (turn) clone[key] = { ...turn, pending: turn.pending.slice(), recentResults: turn.recentResults.slice() };
  }
  return clone;
}

function foldClaudeActivity(activity, entry, msg, projection) {
  // A custom slash command may start a real model turn. Only its local
  // output proves otherwise, sometimes on a later transcript append.
  const text = msg.role === 'user' && (Array.isArray(msg.content)
    ? msg.content.find(block => block?.type === 'text')?.text : msg.content);
  if (typeof text === 'string' && /^\s*<local-command-(?:stdout|stderr)>/i.test(text)) {
    const saved = activity.beforeCommand;
    if (saved && !entry.isSidechain) {
      const previous = cloneClaudeActivity(saved.activity);
      activity.main = previous.main;
      activity.whole = previous.whole;
      if (projection) projection.lastTurnDurationMs = saved.duration;
      delete activity.beforeCommand;
    }
    return false;
  }
  if (typeof text === 'string' && /^\s*<local-command-caveat>/i.test(text)) return false;
  if (!entry.isSidechain) delete activity.beforeCommand;
  if (typeof text === 'string') {
    if (/^\s*(?:<command-name>\s*)?\/(?:effort|model|compact)(?:\s|<\/command-name>|$)/i.test(text)) return false;
    if (!entry.isSidechain && /^\s*<command-name>/i.test(text)) {
      activity.beforeCommand = { activity: cloneClaudeActivity(activity), duration: projection?.lastTurnDurationMs };
    }
  }

  // Until a main-thread assistant appears, a subagent may still be the only
  // speaker. Its unmarked prompts and results belong to the whole-file turn.
  let prompt = false;
  if (!entry.isSidechain) {
    activity.main ??= { pending: [], recentResults: [] };
    prompt = foldClaudeTurn(activity.main, entry, msg);
  }
  if (!activity.main?.hasAssistant) {
    activity.whole ??= { pending: [], recentResults: [] };
    foldClaudeTurn(activity.whole, entry, msg);
  } else if (activity.whole) {
    delete activity.whole;
  }
  return prompt;
}

// Keep only ids returned by fleet launch calls. Ordinary conversation and
// command output can mention the same id without establishing parentage.
const FLEET_LAUNCH = /^mcp__(codex|glm|deepseek)(?:-cc-mcp)?__(?:start|ask|continue|batch|review)(?:_|$)/i;

function resultJobIds(block, result) {
  const ids = new Set();
  const parts = Array.isArray(block.content) ? block.content.slice(0, 32) : [block.content];
  if (Array.isArray(result)) parts.push(...result.slice(0, 32));
  else parts.push(result?.structuredContent || result);
  for (const part of parts) {
    if (typeof part?.job_id === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(part.job_id)) ids.add(part.job_id);
    const text = typeof part === 'string' ? part : part?.text;
    if (typeof text !== 'string') continue;
    // Some start tools return a labelled field, others print the minted id in a sentence.
    const jobId = /\bjob[_ -]?id["']?\s*[:=]\s*["']?([a-z0-9][a-z0-9_-]{0,127})(?![a-z0-9_/-])|\b[a-z]{1,12}_[a-z0-9]{1,24}_[a-f0-9]{8}\b/gi;
    for (const match of text.slice(0, 32 * 1024).matchAll(jobId)) {
      ids.add(match[1] || match[0]);
      if (ids.size >= 32) return [...ids];
    }
  }
  return [...ids];
}

function recordMcpLaunch(turn, fleet, ids) {
  for (const id of ids) {
    const key = `${fleet}:${id}`;
    if (!turn.mcpJobs?.includes(key)) turn.mcpJobs = [...(turn.mcpJobs || []).slice(-255), key];
  }
}

function turnClosed(turn) {
  return ['end_turn', 'refusal', 'stop_sequence'].includes(turn?.stopReason) || Boolean(turn?.apiError) || turn?.closedAt != null;
}

// Two turns end without an `end_turn` message: an agent that answers through a
// `StructuredOutput` call, and one the user (or a stopped run) cut short.
function closeTurn(turn, at) {
  turn.closedAt = at ?? turn.lastMessageAt ?? 0;
  turn.pending = [];
  turn.recentResults = [];
  turn.replDescription = null;
}

function isInterruption(content) {
  const text = typeof content === 'string' ? content
    : (Array.isArray(content) ? content : []).flatMap(block => (block?.type === 'text' && block.text) || []).join('\n');
  return /^\[Request interrupted by user[^\]]*\]$/.test(text.trim());
}

function noteCalledTool(turn, name, input, project) {
  if (name === 'REPL') {
    const raw = input?.description;
    turn.replDescription = typeof raw === 'string'
      ? sanitizeDialogueText(raw, { project }).text.slice(0, 120) || null : null;
  } else if (name && name !== 'Poll') {
    turn.lastTool = name;
    turn.lastToolInput = summarizeToolInput(input);
  }
}

function pushPendingCall(turn, call) {
  turn.pending.push({ ...call, description: isClaudeWrapper(call.name) ? turn.replDescription : null });
  if (turn.pending.length > PENDING_CALL_LIMIT) {
    const running = turn.pending.findIndex(item => !classifyPendingTool({ tool: item.name }).blocked);
    turn.pending.splice(Math.max(0, running), 1);
  }
}

// Interactive sessions can log a `call-started` row when a call begins and its
// tool row only when it ends. The started call is pending until then.
function foldStartedCall(activity, entry) {
  const turn = activity.main;
  if (!turn || entry.isSidechain || turnClosed(turn) || typeof entry.toolUseId !== 'string' || !entry.toolUseId) return;
  const id = entry.toolUseId.slice(0, TRANSCRIPT_PROJECTION_FIELD_BYTES);
  if (turn.pending.some(call => call.id === id) || turn.recentResults.some(result => result.id === id)) return;
  const name = typeof entry.name === 'string' ? entry.name.slice(0, TRANSCRIPT_PROJECTION_FIELD_BYTES) : null;
  const at = toEpochMs(entry.timestamp);
  if (at != null) turn.lastMessageAt = Math.max(turn.lastMessageAt || 0, at);
  turn.hasAssistant = true;
  delete activity.whole;
  delete activity.beforeCommand;
  noteCalledTool(turn, name, entry.input, entry.cwd);
  pushPendingCall(turn, { id, name, at, started: true, input: summarizeToolInput(entry.input) });
}

function foldClaudeTurn(turn, entry, msg) {
  // The newest process decides: a `claude -p` run someone reopened is theirs.
  if (entry.entrypoint) turn.headless = entry.entrypoint === 'sdk-cli';
  const at = toEpochMs(entry.timestamp ?? entry.created_at);
  if (at != null) turn.lastMessageAt = Math.max(turn.lastMessageAt || 0, at);
  if (msg.role === 'user') {
    if (isInterruption(msg.content)) {
      if (turnClosed(turn)) return false;
      closeTurn(turn, at);
      turn.interrupted = true;
      // Text cut short is not a closing message.
      turn.text = turn.finalText ?? null;
      return false;
    }
    if (!isToolResultOnly(msg.content)) {
      if (entry.isMeta && at !== null && turn.assistantAt != null && at < turn.assistantAt) return false;
      if (turnClosed(turn)) turn.finalText = turn.text;
      turn.text = null;
      turn.startedAt = at;
      turn.messageId = null;
      turn.stopReason = null;
      turn.apiError = null;
      turn.closedAt = null;
      turn.interrupted = false;
      turn.replDescription = null;
      turn.pending = [];
      turn.recentResults = [];
      return true;
    }
    for (const block of msg.content) {
      if (typeof block.tool_use_id !== 'string') continue;
      const id = block.tool_use_id.slice(0, TRANSCRIPT_PROJECTION_FIELD_BYTES);
      const index = turn.pending.findIndex(call => call.id === id);
      const [call] = index >= 0 ? turn.pending.splice(index, 1) : [];
      const answered = block.is_error !== true;
      if (call) {
        const fleet = !entry.isSidechain && FLEET_LAUNCH.exec(call.name)?.[1];
        if (fleet) recordMcpLaunch(turn, fleet, resultJobIds(block, entry.toolUseResult));
        if (call.name === 'StructuredOutput' && answered) closeTurn(turn, at);
      }
      // Remember completed ids too: a delayed copy of an already paired
      // call is no more a new response than a result-before-use pair.
      turn.recentResults.push(!call || call.started
        ? { id, answered, at, jobIds: entry.isSidechain ? [] : resultJobIds(block, entry.toolUseResult) }
        : { id });
      if (turn.recentResults.length > PENDING_CALL_LIMIT) turn.recentResults.shift();
    }
    return false;
  }
  if (msg.role !== 'assistant') return false;
  turn.hasAssistant = true;
  // Resolve buffered calls before treating a message id as a new response.
  // An older row can arrive after a question that still needs an answer.
  const fresh = [];
  let delayed = false;
  for (const block of Array.isArray(msg.content) ? msg.content : []) {
    if (block?.type !== 'tool_use') continue;
    const id = typeof block.id === 'string' && block.id.slice(0, TRANSCRIPT_PROJECTION_FIELD_BYTES);
    const result = id && turn.recentResults.find(item => item.id === id);
    if (!result) {
      fresh.push(block);
      continue;
    }
    delayed = true;
    const fleet = !entry.isSidechain && FLEET_LAUNCH.exec(block.name)?.[1];
    if (fleet && result.jobIds) recordMcpLaunch(turn, fleet, result.jobIds);
    if (block.name === 'StructuredOutput' && result.answered) closeTurn(turn, result.at);
  }
  if (delayed && !fresh.length) return false;
  turn.assistantAt = at;
  turn.closedAt = null;
  turn.interrupted = false;
  // Claude emits sibling blocks under one message id. A subsequent model
  // response proves the earlier calls returned, even if a result was too
  // large to retain. Virtual REPL events are not a new model response.
  if (!entry.isVirtual && typeof msg.id === 'string' && msg.id) {
    if (turn.messageId && turn.messageId !== msg.id) {
      turn.pending = turn.pending.filter(call => call.started);
    }
    turn.messageId = msg.id;
  }
  turn.stopReason = !entry.isVirtual && ['end_turn', 'rate_limited', 'refusal', 'stop_sequence'].includes(msg.stop_reason)
    ? msg.stop_reason : null;
  turn.apiError = entry.isApiErrorMessage ? {
    kind: typeof entry.error === 'string' && entry.error ? entry.error.slice(0, 64) : 'api_error',
    status: Number.isFinite(entry.apiErrorStatus) ? entry.apiErrorStatus : null,
    at,
  } : null;
  if (!entry.isVirtual && !entry.isApiErrorMessage && !isClaudeModelStub(msg.model)) {
    const text = typeof msg.content === 'string' ? msg.content
      : (Array.isArray(msg.content) ? msg.content : []).flatMap(block => (block?.type === 'text' && block.text) || []).join('\n\n');
    if (text.trim()) turn.text = boundFinalText(text);
  }
  if (turnClosed(turn)) {
    turn.pending.length = 0;
    turn.replDescription = null;
  }
  for (const block of fresh) {
    const name = typeof block.name === 'string' ? block.name.slice(0, TRANSCRIPT_PROJECTION_FIELD_BYTES) : null;
    noteCalledTool(turn, name, block.input, entry.cwd);
    if (typeof block.id !== 'string' || !block.id) continue;
    const id = block.id.slice(0, TRANSCRIPT_PROJECTION_FIELD_BYTES);
    const known = turn.pending.findIndex(call => call.id === id);
    if (known < 0) pushPendingCall(turn, { id, name, at });
    // The tool row takes over from its `call-started` row.
    else if (turn.pending[known].started) turn.pending[known] = { ...turn.pending[known], started: false };
  }
  return false;
}

// Standalone Claude-format readers (GLM) can request a turn before the
// first stream settles. Keep that preview out of list scans and usage totals.
function provisionalTranscript(filePath) {
  if (_scan || !_transcriptAggregateCache.get(filePath)?.pendingTarget) return null;
  return memoizedDerivation(filePath, 'preview', () => {
    const stat = stateFileStat(filePath);
    const text = stat && readStateWindow(filePath, stat, TRANSCRIPT_SCAN_CHUNK_BYTES, 'tail');
    if (!text) return { value: null, cacheable: false };
    const list = createTranscriptList();
    const activity = {};
    for (const line of text.split('\n')) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      foldTranscriptList(list, entry);
      if (isClaudeConversationRecord(entry) && entry.message) foldClaudeActivity(activity, entry, entry.message);
      else if (entry?.type === 'call-started') foldStartedCall(activity, entry);
    }
    return { value: { list, activity } };
  });
}

function getTranscriptTurn(filePath) {
  if (!filePath) return null;
  try {
    const activity = getTranscriptAggregate(filePath)?.displayActivity || provisionalTranscript(filePath)?.activity;
    return activity?.main?.hasAssistant ? activity.main : activity?.whole;
  } catch {
    return null;
  }
}

function getClaudeTurnState(sessionFilePath, turn = getTranscriptTurn(sessionFilePath)) {
  const pending = selectPendingTool(turn?.pending, 'claude');
  const apiError = pending ? null : turn?.apiError ?? null;
  return {
    ...deriveTurnState({
      known: turn?.hasAssistant === true || turn?.closedAt != null,
      pendingTool: pending ? pending.name || 'unknown' : null,
      pendingSince: pending?.at,
      turnEnded: turnClosed(turn),
      turnEndedAt: turn?.closedAt ?? turn?.assistantAt,
      provider: 'claude',
    }),
    rateLimit: { enforced: turn?.stopReason === 'rate_limited' },
    apiError,
    signalSource: 'transcript',
    turnStartedAt: turn?.startedAt ?? null,
    script: isClaudeWrapper(pending?.name) && pending.at != null
      ? { tool: pending.name, description: pending.description, since: pending.at } : null,
  };
}

// The last closed turn's own closing message; a running turn keeps the previous one.
function getFinalMessage(filePath, project = null) {
  const turn = getTranscriptTurn(filePath);
  return finalMessage(turnClosed(turn) ? turn.text : turn?.finalText, { project });
}

function getPermissionMode(filePath) {
  return transcriptList(filePath)?.permissionMode || null;
}

function readSendMessageRecipient(input) {
  for (const field of SEND_MESSAGE_RECIPIENT_FIELDS) {
    const value = input?.[field];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

// Sender→recipient edges from SendMessage tool calls. The sender is the
// session carrying the edge; `recipient` is the raw alias from the tool
// input (team agent name), left unresolved so consumers can match it
// against agentName/name/agentId. Edges without a resolvable recipient
// (e.g. shutdown_response replies keyed by request_id) are skipped.
function getSendMessageEdges(filePath) {
  return transcriptList(filePath)?.edges.map(item => item.edge) || [];
}

// Claude reports a Bash failure as `is_error` with `Exit code N` leading the
// result text; a successful result carries stdout/stderr in toolUseResult.
const CLAUDE_EXIT_CODE_PATTERN = /^(?:Error: )?Exit code (\d+)/m;
// The user declining or interrupting a call is not an outcome of the call.
const CLAUDE_REJECTED_RESULT_PATTERN = /^\s*(?:The user doesn't want to proceed with this tool use|\[Request interrupted by user)/;

function claudeToolCompletion(entry, block) {
  const tur = block.toolUseResult;
  const parts = [];
  if (tur && typeof tur === 'object') {
    if (typeof tur.stdout === 'string') parts.push(tur.stdout);
    if (typeof tur.stderr === 'string') parts.push(tur.stderr);
  }
  if (typeof block.content === 'string') {
    parts.push(block.content);
  } else if (Array.isArray(block.content)) {
    for (const item of block.content) {
      if (item?.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    }
  }
  const output = parts.join('\n');
  const isError = block.is_error === true;
  const interrupted = tur && typeof tur === 'object' && tur.interrupted === true;
  const exitMatch = CLAUDE_EXIT_CODE_PATTERN.exec(output);
  const completion = {
    output: output.length > 64 * 1024 ? output.slice(-64 * 1024) : output,
    completedAt: entry.timestamp ?? entry.created_at ?? null,
  };
  if (interrupted) {
    completion.status = 'cancelled';
    completion.interrupted = true;
  } else {
    completion.success = !isError;
    if (CLAUDE_REJECTED_RESULT_PATTERN.test(output)) completion.rejected = true;
    if (exitMatch) {
      completion.exitCode = Number(exitMatch[1]);
      completion.exitCodeSource = 'exit';
    } else if (!isError) {
      completion.exitCode = 0;
      completion.exitCodeSource = 'flag';
    } else {
      completion.exitCodeSource = 'flag';
    }
  }
  return completion;
}

/**
 * Provider-reported outcomes of finished Claude tool calls, paired by
 * `tool_use_id` inside the cached transcript tail (see adapters/README.md,
 * "Command results"):
 *
 * - `is_error: true` with `Exit code N` -> N (`exitCodeSource: 'exit'`);
 *   `is_error: true` without a code -> 1 (`'flag'`); `is_error: false` -> 0
 *   (`'flag'`). No `is_error` at all is no claim, and produces no record.
 * - Background commands (`run_in_background`, `backgroundTaskId`) and async
 *   agent launches (`isAsync`) only report that something started; interrupted
 *   or user-rejected calls never ran to an end. None of them is published.
 */
function foldToolResult(list, use, { id, isError, virtual, background, completion }) {
  if (use.background || background || typeof isError !== 'boolean') return;
  if ((virtual || use.virtual) && !isError && !['Bash', 'PowerShell'].includes(use.name)) return;
  const completedAt = toEpochMs(completion.completedAt);
  if (!completedAt || completion.status === 'cancelled' || completion.rejected) return;
  const reportedExit = isError && completion.exitCodeSource === 'exit';
  const result = {
    line: use.line,
    callId: id,
    tool: use.name || 'unknown',
    detail: use.detail,
    exitCode: reportedExit ? completion.exitCode : (isError ? 1 : 0),
    exitCodeSource: reportedExit ? 'exit' : 'flag',
    durationMs: use.at ? Math.max(0, completedAt - use.at) : null,
    completedAt,
    source: 'transcript',
    location: use.location,
    noOutput: !completion.output.replace(CLAUDE_EXIT_CODE_PATTERN, '').trim(),
  };
  // Detail history is chronological and longer than either result bucket.
  list.outcomes.set(result.callId, {
    ...(!isError || reportedExit ? { toolExitCode: result.exitCode } : {}),
    exitCodeSource: result.exitCodeSource,
    ...(result.durationMs != null ? { durationMs: result.durationMs } : {}),
  });
  trimCache(list.outcomes, 100);
  const bucket = result.exitCode ? list.failures : list.successes;
  // Newest first, with the later record first on equal timestamps.
  const index = bucket.findIndex(item => item.completedAt <= completedAt);
  bucket.splice(index < 0 ? bucket.length : index, 0, result);
  if (bucket.length > 10) bucket.pop();
  list.uses.delete(id);
}

function getClaudeToolResults(filePath, sessionId) {
  const list = transcriptList(filePath);
  if (!list || (!list.failures.length && !list.successes.length)) return [];
  return memoizedDerivation(filePath, `results:${sessionId ?? ''}`, identity => {
    const results = list.failures.concat(list.successes).map(item => ({
      ...item, id: toolResultId({ provider: 'claude', sessionId, callId: item.callId }),
    }));
    return {
      value: normalizeToolResults(results),
      cacheable: aggregateSettledOn(filePath, identity),
    };
  });
}

function createTranscriptList() {
  return {
    line: 0, summaryTail: [], modelInTail: null, permissionMode: null, cwds: [],
    edges: [], uses: new Map(), outcomes: new Map(), failures: [], successes: [], gitCalls: [], early: new Map(),
  };
}

function cloneTranscriptList(list) {
  return {
    ...list, summaryTail: list.summaryTail.slice(), edges: list.edges.slice(), cwds: list.cwds.slice(),
    uses: new Map(list.uses), outcomes: new Map(list.outcomes), failures: list.failures.slice(), successes: list.successes.slice(),
    gitCalls: list.gitCalls.slice(), early: new Map(list.early),
  };
}

// Retain presentation inputs only. In particular, tool output and command
// bodies never enter the summary or pending-call windows. Git commands need
// their original evidence for later repository resolution and frozen refs.
function mayHaveGitEvent(command) {
  const possible = text => /\bgh\b/.test(text) || (/\bgit\b/.test(text) && /\b(?:commit|push|pull|fetch)\b/.test(text));
  return possible(command) || (/["'\\]/.test(command) && possible(command.replace(/["'\\]/g, '')));
}

// Output lines the git parser (lib/gitShellParser.js) reads as evidence:
// commit and push result lines, their failures, bare or logged shas, forge
// URLs, merge confirmations and check failures. Deliberately a superset.
const GIT_EVIDENCE_LINE = /^[\s+*=!-]*(?:\[|[0-9a-f]{4,40}\.\.)|^[ +*=!-]\t|^\s*!|^To \S|^(?:error|fatal|hint|remote):|nothing to commit|no changes added to commit|nothing added to commit|up-to-date|updates were rejected|^branch '.*' set up|permission denied|could not read from remote repository|authentication failed|^\s*(?:commit )?[0-9a-f]{7,40}(?:\s|$)|pull request|(?:^|\s)fail(?:\s|$)|[1-9]\d* failing|https?:\/\/(?:www\.)?github\.com\//i;
// The parser quotes at most the last 2,048 characters of an output.
const GIT_OUTPUT_TAIL_CHARS = 2048;

function compactGitOutput(output) {
  if (output.length <= GIT_OUTPUT_TAIL_CHARS * 2) return output;
  // The parser reads a JSON document's strings, not its lines.
  if (/^\s*[[{"]/.test(output)) {
    try { JSON.parse(output); return output; } catch { /* plain text */ }
  }
  const tailStart = output.lastIndexOf('\n', output.length - GIT_OUTPUT_TAIL_CHARS) + 1;
  if (!tailStart) return output;
  const lines = output.slice(0, tailStart - 1).split('\n');
  const first = lines.findIndex(line => line.trim());
  const kept = lines.filter((line, index) => index === first || GIT_EVIDENCE_LINE.test(line));
  kept.push(output.slice(tailStart));
  // The round trip copies the text: a lone slice would retain all of `output`.
  return JSON.parse(JSON.stringify(kept.join('\n')));
}

function compactGitCompletion(completion) {
  return completion && { ...completion, output: compactGitOutput(completion.output) };
}

function foldTranscriptList(list, raw) {
  const line = ++list.line;
  const cutoff = line - GIT_EVENT_SCAN_LINES;
  if (cutoff > 0) {
    for (const items of [list.edges, list.cwds, list.gitCalls]) {
      while (items[0]?.line <= cutoff) items.shift();
    }
    for (const calls of [list.uses, list.early]) {
      for (const [id, call] of calls) {
        if (call.line > cutoff) break;
        calls.delete(id);
      }
    }
    for (const bucket of [list.failures, list.successes]) {
      for (let i = bucket.length - 1; i >= 0; i--) if (bucket[i].line <= cutoff) bucket.splice(i, 1);
    }
    if (list.permissionLine <= cutoff) list.permissionMode = null;
    if (list.modelLine <= cutoff) list.modelInTail = null;
  }
  if (typeof raw?.permissionMode === 'string' && raw.permissionMode) {
    list.permissionMode = boundedProjectionString(raw.permissionMode, TRANSCRIPT_PROJECTION_FIELD_BYTES);
    list.permissionLine = line;
  }
  if (typeof raw?.cwd === 'string' && path.isAbsolute(raw.cwd)) {
    const cwd = boundedProjectionString(raw.cwd, TRANSCRIPT_PROJECTION_FIELD_BYTES);
    if (list.cwds.at(-1)?.cwd === cwd) list.cwds.pop();
    list.cwds.push({ line, cwd });
  }
  if (!isClaudeConversationRecord(raw) || !raw.message) return;
  const entry = projectClaudeTailEntry(raw);
  const msg = entry.message;
  if (msg?.role === 'assistant') {
    const { timestamp, isVirtual, isApiErrorMessage } = entry;
    if (msg.model && !isVirtual && !isApiErrorMessage && !isClaudeModelStub(msg.model)) {
      list.modelInTail = msg.model;
      list.modelLine = line;
    }
    const content = [];
    if (list.summaryTail.length === 30) list.summaryTail.shift();
    list.summaryTail.push({
      timestamp, isVirtual, isApiErrorMessage, message: { model: msg.model, role: 'assistant', content },
    });
    if (!Array.isArray(msg.content)) return;
    for (const [index, block] of msg.content.entries()) {
      if (block.type === 'text' || block.type === 'thinking') content.push(block);
      if (block.type !== 'tool_use') continue;
      const { id, name, input } = block;
      content.push({
        type: 'tool_use', id, name, summary: summarizeToolInput(input),
        input: input?.description || input?.activeForm || input?.subject
          ? { description: input.description, activeForm: input.activeForm, subject: input.subject } : null,
      });
      if (name === 'SendMessage') {
        const recipient = readSendMessageRecipient(input);
        if (recipient) {
          const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
          list.edges.push({ line, edge: {
            recipient, messageType: typeof input.type === 'string' && input.type ? input.type : 'message',
            summary: summary ? summary.substring(0, 80) : null, ts: timestamp || 0,
          } });
          if (list.edges.length > SEND_MESSAGE_MAX_EDGES) list.edges.shift();
        }
      }
      // A repeated tool row must not erase its already paired completion.
      if (id && list.outcomes.has(id)) continue;
      if (id && !isClaudeWrapper(name)) {
        list.uses.delete(id);
        list.uses.set(id, {
          line, name, at: toEpochMs(timestamp ?? entry.created_at), virtual: isVirtual, background: input?.run_in_background === true,
          detail: summarizeToolInput(input, { maxLength: 80, basenameFile: false }) || '',
          location: toolResultLocation({ cwd: entry.cwd, command: input?.command }),
        });
        trimCache(list.uses, PENDING_CALL_LIMIT);
      }
      const command = extractCommand(input);
      if (command && mayHaveGitEvent(command)) {
        const use = list.uses.get(id);
        if (use) use.git = true;
        list.gitCalls.push({
          // The parser reads only the command of a tool input.
          line, id, input: { command }, completion: compactGitCompletion(list.early.get(id)?.completion),
          ts: timestamp || entry.created_at || 0,
          sourceId: id || entry.uuid || entry.id || `${entry._sourceHash || stableHash(JSON.stringify(entry))}:${index}`,
          cwd: entry.cwd, branchHint: entry.gitBranch,
        });
      }
      const early = list.early.get(id);
      if (early && list.uses.has(id)) foldToolResult(list, list.uses.get(id), early);
      list.early.delete(id);
    }
  } else if (Array.isArray(msg?.content)) {
    for (const block of msg.content) {
      const id = block.tool_use_id;
      if (block.type !== 'tool_result' || !id) continue;
      const use = list.uses.get(id);
      const completion = claudeToolCompletion(entry, block);
      const result = {
        line, id, completion, isError: block.is_error, virtual: entry.isVirtual,
        background: Boolean(block.toolUseResult?.backgroundTaskId || block.toolUseResult?.isAsync),
      };
      if (use) foldToolResult(list, use, result);
      if (msg.role !== 'user') continue;
      const index = use && !use.git ? -1 : list.gitCalls.findLastIndex(call => call.id === id);
      if (index >= 0) list.gitCalls[index] = { ...list.gitCalls[index], completion: compactGitCompletion(completion) };
      else if (!use) {
        list.early.delete(id);
        list.early.set(id, result);
        trimCache(list.early, 8);
      }
    }
  }
}

function transcriptList(filePath) {
  return getTranscriptAggregate(filePath)?.displayList;
}

// SV-2b — git events per tool call. A call's events are a function of its
// tool_use block, its paired tool_result block and the scan context, plus
// the observation state frozen per event id (a later repository scan can
// freeze a full sha or landed shas, which a re-parse picks up). The memo is
// keyed by the projected block and re-validated against that frozen state;
// a call whose repository is unresolved is re-parsed each time, as before
// (the repository may only exist once a pending `git init` has run).
const _toolCallGitEvents = new WeakMap();

function gitEventFrozenRefs(events) {
  return events.map(event => [event.id, frozenGitEventFields(event.id)]);
}

function gitEventFrozenRefsCurrent(refs) {
  return refs.every(([id, frozen]) => frozenGitEventFields(id) === frozen);
}

function toolCallGitEvents(call, context, contextKey) {
  const cached = _toolCallGitEvents.get(call);
  if (cached?.contextKey === contextKey && gitEventFrozenRefsCurrent(cached.frozen)) return cached.events;
  const events = extractGitEventsFromCommandSource(call.input, {
    ...context, ts: call.ts, sourceId: call.sourceId,
    cwd: typeof call.cwd === 'string' && call.cwd ? call.cwd : undefined,
    branchHint: typeof call.branchHint === 'string' && call.branchHint ? call.branchHint : undefined,
    ...call.completion,
  });
  if (!events.some(event => event?.unresolved === true)) {
    _toolCallGitEvents.set(call, { contextKey, events, frozen: gitEventFrozenRefs(events) });
  }
  return events;
}

function getGitEvents(sessionFilePath, context) {
  const list = transcriptList(sessionFilePath);
  if (!list) {
    const record = _transcriptAggregateCache.get(sessionFilePath);
    if (record?.view && record.pendingTarget) record.view.context = context;
    return [];
  }
  if (!list.gitCalls.length) return [];
  const contextKey = JSON.stringify(context ?? null);
  return memoizedDerivation(sessionFilePath, `git:${contextKey}`, identity => {
    const events = readGitEvents(sessionFilePath, context, contextKey);
    return {
      value: events,
      cacheable: aggregateSettledOn(sessionFilePath, identity) && !events.some(event => event?.unresolved === true),
      isCurrent: (refs => () => gitEventFrozenRefsCurrent(refs))(gitEventFrozenRefs(events)),
    };
  });
}

function readGitEvents(sessionFilePath, context, contextKey) {
  const events = [];
  for (const call of transcriptList(sessionFilePath)?.gitCalls || []) {
    try { events.push(...toolCallGitEvents(call, context, contextKey)); } catch { /* skip malformed input */ }
  }
  return dedupeGitEvents(events, { scrubbed: true });
}

function resolveSessionFilePath(sessionId, project) {
  if (!project || project === '..' || project === '.' || typeof sessionId !== 'string'
    || sessionId === '..' || sessionId === '.' || /[\\/]/.test(sessionId)) return null;
  const encoded = claudeProjectDirName(project);
  if (encoded === '..' || encoded === '.' || path.basename(encoded) !== encoded) return null;
  const projectsDir = path.join(CLAUDE_DIR, 'projects', encoded);

  if (sessionId.startsWith('subagent-')) {
    const agentId = sessionId.replace('subagent-', '');
    try {
      const sessionDirs = fs.readdirSync(projectsDir, { withFileTypes: true })
        .filter(d => d.isDirectory());
      for (const dir of sessionDirs) {
        const subagentsDir = path.join(projectsDir, dir.name, 'subagents');
        const agentFile = safeExistingFile(path.join(subagentsDir, `agent-${agentId}.jsonl`), projectsDir);
        if (agentFile) return agentFile;

        // Workflow sub-agents are nested under subagents/workflows/<wfRunId>/.
        const workflowsDir = path.join(subagentsDir, 'workflows');
        let runDirs;
        try {
          runDirs = fs.readdirSync(workflowsDir, { withFileTypes: true })
            .filter(d => d.isDirectory());
        } catch { continue; }
        for (const runDir of runDirs) {
          const nested = safeExistingFile(path.join(workflowsDir, runDir.name, `agent-${agentId}.jsonl`), projectsDir);
          if (nested) return nested;
        }
      }
    } catch { /* ignore */ }
    return null;
  }

  return safeExistingFile(path.join(projectsDir, `${sessionId}.jsonl`), projectsDir);
}

// A direct regular-file child is already contained by the project root.
// Resolve links, unusual ids and nested subagents through the detail guard.
function historyTranscript(file, session) {
  if (!file) return null;
  const id = session.sessionId;
  if (path.basename(id) !== id || id.startsWith('subagent-')) return resolveSessionFilePath(id, session.project);
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink()) return resolveSessionFilePath(id, session.project);
    if (!stat.isFile()) return null;
    _scan.stats.set(file, stat);
    return file;
  } catch (error) {
    noteReadFailure(error, file);
    return null;
  }
}

// Claude names a project directory by replacing every non-alphanumeric
// character of its path with '-' (older versions replaced only '/'), so the
// name cannot be decoded: `.worktrees`, dots and hyphens are lost.
function encodeClaudeProjectDir(projectPath) {
  return String(projectPath || '').replace(/[^a-zA-Z0-9]/g, '-');
}

const _projectDirNameCache = new Map();

function claudeProjectDirName(projectPath) {
  if (!_scan) return resolveProjectDirName(projectPath);
  if (!_scan.projects.has(projectPath)) _scan.projects.set(projectPath, resolveProjectDirName(projectPath));
  return _scan.projects.get(projectPath);
}

function resolveProjectDirName(projectPath) {
  const encoded = encodeClaudeProjectDir(projectPath);
  const legacy = String(projectPath || '').replace(/\//g, '-');
  if (encoded === legacy) return encoded;
  const now = Date.now();
  const cached = _projectDirNameCache.get(projectPath);
  if (cached && now - cached.at < 30_000) return cached.name;
  const projectsDir = path.join(CLAUDE_DIR, 'projects');
  let name = encoded;
  if (!fs.existsSync(path.join(projectsDir, encoded)) && fs.existsSync(path.join(projectsDir, legacy))) name = legacy;
  _projectDirNameCache.set(projectPath, { at: now, name });
  if (_projectDirNameCache.size > 512) _projectDirNameCache.delete(_projectDirNameCache.keys().next().value);
  return name;
}

// The cwd recorded in a transcript, for project directories the history map
// does not name.
function transcriptCwd(filePath) {
  return transcriptList(filePath)?.cwds[0]?.cwd || null;
}

function resolveProjectPathFromMap(projectPathMap, encodedProject, transcriptPath = null) {
  return projectPathMap.get(encodedProject)
    || transcriptCwd(transcriptPath)
    || `/${encodedProject.replace(/^-/, '').replace(/-/g, '/')}`;
}

// Cached .jsonl listing for a project directory. A directory's mtime only
// changes when entries are added/removed, so an unchanged mtime lets us reuse
// the previous listing and skip the readdir. Callers still stat each returned
// file, so freshly appended (active) sessions are detected regardless.
function projectListing(projPath) {
  if (_scan?.listings.has(projPath)) return _scan.listings.get(projPath);
  const listing = listProjectSessionFiles(projPath);
  _scan?.listings.set(projPath, listing);
  return listing;
}

function listProjectSessionFiles(projPath) {
  let dirMtime;
  try {
    dirMtime = fs.statSync(projPath).mtimeMs;
  } catch (error) {
    noteReadFailure(error, projPath);
    return null;
  }
  const previous = _orphanScanCache.projectDirMtimes.get(projPath);
  const cached = _orphanScanCache.filesByProjectDir.get(projPath);
  if (
    cached
    && previous !== undefined
    && Math.abs(dirMtime - previous) <= ORPHAN_DIR_MTIME_EPSILON_MS
  ) {
    _orphanScanCache.filesByProjectDir.delete(projPath);
    _orphanScanCache.filesByProjectDir.set(projPath, cached);
    _orphanScanCache.projectDirMtimes.delete(projPath);
    _orphanScanCache.projectDirMtimes.set(projPath, previous);
    return cached;
  }
  let files;
  try {
    const names = fs.readdirSync(projPath);
    files = {
      transcripts: names.filter(f => f.endsWith('.jsonl') && !f.startsWith('.')),
      children: new Set(names.filter(f => !f.endsWith('.jsonl'))),
    };
  } catch (error) {
    noteReadFailure(error, projPath);
    return cached || null;
  }
  _orphanScanCache.projectDirMtimes.set(projPath, dirMtime);
  _orphanScanCache.filesByProjectDir.set(projPath, files);
  while (_orphanScanCache.filesByProjectDir.size > ORPHAN_SCAN_CACHE_MAX) {
    const oldest = _orphanScanCache.filesByProjectDir.keys().next().value;
    _orphanScanCache.filesByProjectDir.delete(oldest);
    _orphanScanCache.projectDirMtimes.delete(oldest);
  }
  return files;
}

// ─── Workflow sub-agents ────────────────────────────────────
// The Workflow tool spawns its sub-agents under
//   <sessionDir>/subagents/workflows/<wfRunId>/agent-<id>.jsonl
// (one level deeper than ordinary Task sub-agents) and persists the run's
// script as <sessionDir>/workflows/scripts/<workflowName>-<wfRunId>.js. The
// human-facing workflow name is only recoverable from that script filename.

// Directory changes invalidate the listing. Appends do not change directory
// mtimes, so poll active files and periodically recheck quiet ones too.
const _crewDirectories = new Map();

function crewDirectory(dir) {
  const stat = transcriptStat(dir);
  if (!stat?.isDirectory()) return null;
  const key = statCacheKey(dir, stat);
  const cached = _crewDirectories.get(dir);
  if (cached?.key === key) return cached;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const listing = {
      key, names: new Set(entries.map(item => item.name)),
      dirs: entries.filter(item => item.isDirectory()).map(item => item.name),
      agents: entries.map(item => item.name).filter(name => name.startsWith('agent-') && name.endsWith('.jsonl')),
      quiet: new Map(),
    };
    _crewDirectories.delete(dir);
    _crewDirectories.set(dir, listing);
    trimCache(_crewDirectories, SUBAGENT_ACTIVITY_CACHE_MAX);
    return listing;
  } catch (error) {
    noteReadFailure(error, dir);
    return null;
  }
}

function crewTranscriptStat(listing, file, now, threshold) {
  const quiet = listing.quiet.get(file);
  if (quiet && now - quiet.checked < SUBAGENT_ACTIVITY_REFRESH_MS
    && now - quiet.mtimeMs > threshold && !_scan?.stats.has(file)) return quiet;
  const stat = transcriptStat(file);
  if (stat && now - stat.mtimeMs > Math.max(threshold, BACKGROUND_SHELL_MAX_MS)) {
    listing.quiet.set(file, { ...statIdentity(stat), checked: now });
  } else {
    listing.quiet.delete(file);
  }
  return stat;
}

function readWorkflowName(sessionDir, wfRunId) {
  const scriptsDir = path.join(sessionDir, 'workflows', 'scripts');
  const files = crewDirectory(scriptsDir)?.names || [];
  const suffix = `-${wfRunId}.js`;
  for (const file of files) {
    if (file.endsWith(suffix)) return file.slice(0, -suffix.length);
  }
  return null;
}

// Freshest mtime across a session's ordinary and workflow sub-agent
// transcripts. A long-running orchestrator can leave its own .jsonl untouched
// for minutes while its (possibly nested workflow) children write constantly,
// so the parent's liveness must follow its children.
function cacheSubAgentActivity(sessionDir, entry) {
  _orphanScanCache.subagentActivityBySessionDir.delete(sessionDir);
  _orphanScanCache.subagentActivityBySessionDir.set(sessionDir, entry);
  while (_orphanScanCache.subagentActivityBySessionDir.size > SUBAGENT_ACTIVITY_CACHE_MAX) {
    const oldest = _orphanScanCache.subagentActivityBySessionDir.keys().next().value;
    _orphanScanCache.subagentActivityBySessionDir.delete(oldest);
  }
}

function pruneSubAgentActivityCache() {
  for (const sessionDir of _orphanScanCache.subagentActivityBySessionDir.keys()) {
    if (fs.existsSync(sessionDir)) continue;
    _orphanScanCache.subagentActivityBySessionDir.delete(sessionDir);
  }
}

function latestSubAgentActivity(sessionDir, activeThresholdMs, now = Date.now()) {
  const cached = _orphanScanCache.subagentActivityBySessionDir.get(sessionDir);
  if (cached) {
    cacheSubAgentActivity(sessionDir, cached);
    if (cached.activePaths.length) {
      let latest = 0;
      const activePaths = [];
      for (const filePath of cached.activePaths) {
        try {
          const mtimeMs = transcriptStat(filePath)?.mtimeMs;
          if (!mtimeMs) continue;
          if (now - mtimeMs > activeThresholdMs) continue;
          activePaths.push(filePath);
          if (mtimeMs > latest) latest = mtimeMs;
        } catch { /* removed children force a rescan below */ }
      }
      cached.activePaths = activePaths;
      if (activePaths.length) return latest;
    } else if (now - cached.scannedAt < SUBAGENT_ACTIVITY_REFRESH_MS) {
      return 0;
    }
  }

  let latest = 0;
  const activePaths = [];
  const subagentsDir = path.join(sessionDir, 'subagents');
  if (!fs.existsSync(subagentsDir)) {
    cacheSubAgentActivity(sessionDir, { activePaths, scannedAt: now });
    return 0;
  }
  const scan = (dir) => {
    for (const name of crewDirectory(dir)?.agents || []) {
      try {
        const filePath = path.join(dir, name);
        const mtimeMs = transcriptStat(filePath)?.mtimeMs;
        if (!mtimeMs) continue;
        if (now - mtimeMs > activeThresholdMs) continue;
        activePaths.push(filePath);
        if (mtimeMs > latest) latest = mtimeMs;
      } catch { /* ignore */ }
    }
  };
  scan(subagentsDir);
  const workflowsDir = path.join(subagentsDir, 'workflows');
  for (const dir of crewDirectory(workflowsDir)?.dirs || []) scan(path.join(workflowsDir, dir));
  cacheSubAgentActivity(sessionDir, { activePaths, scannedAt: now });
  return latest;
}

const SUBAGENT_META_MAX_BYTES = 64 * 1024;
const SUBAGENT_META_CACHE_MAX = 4096;
const _subAgentMetaCache = new Map();

function boundedMetaText(value, maxLength) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, maxLength) : null;
}

// `subagents/agent-<id>.meta.json`: the launch identity Claude records beside
// a subagent transcript (`name`, `description`, `agentType`, and for
// teammates `teamName`, `color`, `spawnedAgentType`), plus its lineage
// (PV-15): `toolUseId` names the launching `Agent` call, and `parentAgentId`
// the agent that made it when that is not the main thread. A workflow agent's
// `description` is its label, beside its `workflowPhase`. Read
// defensively: size capped, unknown shapes ignored, cached by file stamp.
function readSubAgentMeta(transcriptPath) {
  const metaPath = transcriptPath.replace(/\.jsonl$/, '.meta.json');
  let stat;
  try {
    stat = fs.statSync(metaPath, { throwIfNoEntry: false });
  } catch { /* unavailable */ }
  if (!stat) {
    _subAgentMetaCache.delete(metaPath);
    return null;
  }
  if (!stat.isFile() || stat.size > SUBAGENT_META_MAX_BYTES) return null;
  const key = statCacheKey(metaPath, stat);
  const cached = _subAgentMetaCache.get(metaPath);
  if (cached?.key === key) return cached.meta;
  let meta = null;
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      meta = {
        name: boundedMetaText(raw.name, 256),
        description: boundedMetaText(raw.description, 256),
        kind: boundedMetaText(raw.spawnedAgentType, 128) || boundedMetaText(raw.agentType, 128),
        teamName: boundedMetaText(raw.teamName, 256),
        color: boundedMetaText(raw.color, 32),
        parentAgentId: boundedMetaText(raw.parentAgentId, 256),
        toolUseId: boundedMetaText(raw.toolUseId, 256),
        workflowPhase: boundedMetaText(raw.workflowPhase, 128),
      };
    }
  } catch { /* malformed metadata is no metadata */ }
  _subAgentMetaCache.delete(metaPath);
  _subAgentMetaCache.set(metaPath, { key, meta });
  while (_subAgentMetaCache.size > SUBAGENT_META_CACHE_MAX) {
    _subAgentMetaCache.delete(_subAgentMetaCache.keys().next().value);
  }
  return meta;
}

// What one helper's transcript cost at list rates, read outside the shared
// caches: only the rows that carry usage are parsed, in short slices.
async function readHelperUsd(filePath, target, epoch) {
  const { size } = target;
  const aggregate = createTranscriptAggregate(filePath);
  aggregate.usageOnly = true;
  const file = await fs.promises.open(filePath, O_RDONLY_NONBLOCK_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !sameTranscriptTarget(stat, target)) throw new Error('Helper transcript changed');
    for (let position = 0; position < size;) {
      if (_adapterShutdown || epoch !== _transcriptScanEpoch) return null;
      const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(Math.min(HELPER_READ_CHUNK_BYTES, size - position)), 0, undefined, position);
      if (!bytesRead) throw new Error('Short helper transcript read');
      position += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      for (let offset = 0; offset < chunk.length;) {
        offset = processTranscriptChunk(aggregate, chunk, offset, performance.now() + TRANSCRIPT_SLICE_MS);
        await new Promise(resolve => setImmediate(resolve));
      }
    }
    if (!sameTranscriptTarget(await file.stat(), target) || !guardMatches(file.fd, size, aggregate.guard)) {
      throw new Error('Helper transcript changed');
    }
  } finally {
    await file.close();
  }
  const view = finishTranscriptAggregate(aggregate, target);
  return helperSpendRecord(view);
}

function helperSpendRecord(folded) {
  return {
    ...statIdentity(folded), guard: folded.guard, checked: Date.now(),
    usd: folded.displayUsage.availability === 'observed' ? folded.displayProjection._ownUsd : null,
  };
}

// Quiet helpers are not watched. Recheck a bounded suffix when their
// cached stat expires, including on filesystems with coarse timestamps.
function helperGuardMatches(filePath, spend) {
  if (!spend.guard || Date.now() - spend.checked < SUBAGENT_ACTIVITY_REFRESH_MS) return true;
  let fd;
  try {
    fd = fs.openSync(filePath, O_RDONLY_NONBLOCK_NOFOLLOW);
    if (!sameTranscriptTarget(fs.fstatSync(fd), spend) || !guardMatches(fd, spend.size, spend.guard)) return false;
    spend.checked = Date.now();
    return true;
  } catch (error) {
    noteReadFailure(error, filePath);
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Claude Code's own session total also counts its subagents, which the village
// prices as rows of their own. A total below the lead's own spend plus that of
// its subagents missed some of it and is marked partial.
function withCrewCost(lead, crew, own) {
  if (!lead.cost || !crew) return lead.cost;
  const short = crew.availability !== 'observed' || own?._costShort
    || lead.cost.usd < ((own?._ownUsd || 0) + crew.usd) * COST_TOLERANCE;
  return { ...lead.cost, ...(short ? { availability: 'partial' } : { includesSubagents: true }) };
}

// A main transcript's subagents live in `<session>/subagents/`.
function mainSubagentsDir(sessionFilePath) {
  if (!sessionFilePath || (_scan && !_scan.aggregates.get(sessionFilePath)?.displayBackground?.length)) return null;
  return path.join(sessionFilePath.replace(/\.jsonl$/, ''), 'subagents');
}

function buildSubAgentSession({ filePath, agentId, decodedProject, parentSessionId, rootSessionId, name, agentType, subagentKind = null, teamName = null, agentColor = null, workflowId = null, workflowName = null, workflowPhase = null, lastActivity, activeThresholdMs = 0, ended = false }) {
  const detail = getSubAgentDetail(filePath, decodedProject);
  const sessionId = `subagent-${agentId}`;
  const permissionMode = getPermissionMode(filePath);
  const model = detail.model || null;
  const state = getClaudeTurnState(filePath);
  return sessionFromFiles({
    ...state,
    // Stopped mid-call, with nothing in its transcript to say so.
    ...(ended && state.turnState !== 'awaiting_input'
      ? { ...deriveTurnState({ turnEnded: true, turnEndedAt: lastActivity }), script: null } : {}),
    ...getTranscriptProjection(filePath, decodedProject, model, 'claude', { isSubagent: true }),
    // A nested crew lives in the same flat `subagents/` directory.
    ...readCrew(filePath, { subagentsDir: path.dirname(filePath), activeThresholdMs, processFloor: ended ? Infinity : 0 }),
    sessionId,
    provider: 'claude',
    agentId,
    name: name || null,
    agentName: name || null,
    agentType,
    subagentKind,
    teamName,
    agentColor,
    model,
    status: 'active',
    lastActivity,
    project: decodedProject,
    lastMessage: detail.lastMessage,
    lastTool: detail.lastTool,
    lastToolInput: detail.lastToolInput,
    dialogue: detail.dialogue,
    tokenUsage: getTokenUsage(filePath, model),
    permissionMode,
    sendMessages: getSendMessageEdges(filePath),
    lastResults: getClaudeToolResults(filePath, sessionId),
    gitEvents: getGitEvents(filePath, { provider: 'claude', sessionId, project: decodedProject }),
    parentSessionId,
    rootSessionId,
    workflowId,
    workflowName,
    workflowPhase,
  }, filePath);
}

const _taskFiles = new Map();

function readClaudeTaskGroup(groupName) {
  const groupDir = path.join(TASKS_DIR, groupName);
  const tasks = [];
  try {
    const files = fs.readdirSync(groupDir).filter(f => f.endsWith('.json'));
    for (const file of files) {
      try {
        const target = path.join(groupDir, file);
        const stat = stateFileStat(target);
        if (!stat || stat.size > 64 * 1024) continue;
        const key = statCacheKey(target, stat);
        let cached = _taskFiles.get(target);
        if (cached?.key !== key) {
          const task = readMetadata(target, stat);
          if (!task || typeof task !== 'object') continue;
          cached = { key, task };
          _taskFiles.set(target, cached);
          trimCache(_taskFiles, 2048);
        }
        tasks.push(cached.task);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return {
    groupName,
    tasks: tasks.sort((a, b) => Number(a.id || 0) - Number(b.id || 0)),
    count: tasks.length,
  };
}

function readClaudeTaskGroups() {
  if (!fs.existsSync(TASKS_DIR)) return [];
  const taskGroups = [];
  try {
    const taskDirs = fs.readdirSync(TASKS_DIR, { withFileTypes: true })
      .filter(d => d.isDirectory());
    for (const dir of taskDirs) taskGroups.push(readClaudeTaskGroup(dir.name));
  } catch { /* ignore */ }
  return taskGroups;
}

// SV-4: a scan projects only groups named after its own sessions, so it
// reads just those directories. The full sweep (`getTasks`, `/api/tasks`)
// grows with every session Claude Code ever ran: it never prunes the dir.
function readActiveClaudeTaskGroups(sessions) {
  const taskGroups = [];
  if (!fs.existsSync(TASKS_DIR)) return taskGroups;
  for (const groupName of new Set(sessions.map(session => String(session?.sessionId || '')))) {
    if (!groupName || groupName === '.' || groupName === '..' || path.basename(groupName) !== groupName) continue;
    try {
      if (!fs.lstatSync(path.join(TASKS_DIR, groupName), { throwIfNoEntry: false })?.isDirectory()) continue;
    } catch { continue; }
    taskGroups.push(readClaudeTaskGroup(groupName));
  }
  return taskGroups;
}

function mergeT3BackgroundPending(local, t3Delegates) {
  if (!t3Delegates || !t3Delegates.count) return local || null;
  if (!local) {
    return {
      count: t3Delegates.count,
      kinds: ['agent'],
      since: t3Delegates.since,
    };
  }
  const starts = [local.since, t3Delegates.since].filter(Number.isFinite);
  return {
    count: (local.count || 0) + t3Delegates.count,
    kinds: [...new Set([...(local.kinds || []), 'agent'])],
    since: starts.length ? Math.min(...starts) : null,
  };
}

function withT3Crew(crew, t3Delegates) {
  return {
    backgroundPending: mergeT3BackgroundPending(crew.backgroundPending, t3Delegates),
    crewProgress: crew.crewProgress || t3Delegates?.crewProgress || null,
  };
}

function applyT3LineageToClaudeSessions(sessions) {
  const candidates = sessions.filter(session => session?.sessionId && !session.parentSessionId);
  if (candidates.length === 0) return sessions;
  const lineage = readT3Lineage('claudeAgent', candidates.map(session => session.sessionId));
  if (lineage.size === 0) return sessions;
  return sessions.map((session) => {
    if (!session?.sessionId || session.parentSessionId) return session;
    const link = lineage.get(session.sessionId.toLowerCase());
    if (!link) return session;
    const useRenamedTitle = link.titleRenamed && !session.userNamed && link.title;
    const resolvedName = useRenamedTitle
      ? link.title
      : (session.agentName || session.name || link.title || null);
    return {
      ...session,
      parentSessionId: link.parentSessionId,
      rootSessionId: session.rootSessionId || link.parentSessionId,
      agentType: 'sub-agent',
      subagentKind: 'delegate',
      name: resolvedName,
      agentName: resolvedName,
      userNamed: session.userNamed === true || Boolean(useRenamedTitle),
    };
  });
}

// ─── Adapter class ────────────────────────────────────

function createListScan() {
  return {
    stats: new Map(), identities: new Map(), aggregates: new Map(), memos: new Map(),
    listings: new Map(), contexts: new Map(), projects: new Map(),
    syncFiles: 0, deadline: performance.now() + TRANSCRIPT_SLICE_MS,
  };
}

// A `TaskStop` is logged just before the agent it stops writes its last row.
const CREW_STOP_GRACE_MS = 5000;
const CREW_CACHE_MAX = 512;
const HELPER_CACHE_MAX = 16_384;
const HELPER_READ_CHUNK_BYTES = 1024 * 1024;
// A crew with more than this still to read back stays partial (3 GB take about 5 s).
const CREW_READ_MAX_BYTES = 4 * 1024 ** 3;

class ClaudeAdapter {
  constructor({ readProcess = readLinuxProcess } = {}) {
    _adapterShutdown = false;
    this.readProcess = readProcess;
    this.registryFiles = new Map();
    this.registry = new Map();
    this.processLeads = new Map();
    this.jobLeads = new Map();
    // Per launching session: its background items and what its crew has cost.
    this.crews = new Map();
    this.crewCosts = new Map();
    // Helper transcript → spend at a verified version, kept once it is quiet.
    this.helperSpend = new Map();
    this.readingHelpers = false;
  }

  registryProcessChanged() {
    for (const { record, live } of this.registryFiles.values()) {
      if (!live) continue;
      const proc = this.readProcess(record.pid);
      if (proc?.dead || proc?.start !== record.procStart) return true;
    }
    return false;
  }

  // When the process that runs a session's crew started, or was seen gone.
  // Nothing launched or last heard from before then still runs.
  crewProcessFloor(sessionId, turnStartedAt = 0) {
    const record = this.registry.get(sessionId);
    if (record?.endedAt) return record.endEvidenceAt >= (turnStartedAt || 0) ? record.endedAt : 0;
    return record?.status ? record.startedAt || 0 : 0;
  }

  // Positive evidence that a subagent stopped: the session that launched it was
  // told so, or the process they shared is gone. Silence alone is never proof.
  crewEnded({ agentId, workflowId, parentSessionId, rootSessionId, teamName, lastActivity }) {
    const item = this.crews.get(parentSessionId)?.items
      .findLast(launch => (workflowId ? launch.runId === workflowId : launch.agentId === agentId));
    if (item?.endedAt != null && (workflowId || lastActivity <= item.endedAt + CREW_STOP_GRACE_MS)) return true;
    return !teamName && lastActivity < this.crewProcessFloor(rootSessionId, this.crews.get(rootSessionId)?.turnStartedAt);
  }

  noteCrew(sessionId, filePath) {
    this.crews.delete(sessionId);
    this.crews.set(sessionId, {
      items: backgroundItems(filePath),
      turnStartedAt: getTranscriptTurn(filePath)?.startedAt || 0,
    });
    trimCache(this.crews, CREW_CACHE_MAX);
  }

  // `{ usd, agents, availability }` for every subagent a session ever had, those
  // that left the list included. Each transcript's spend is remembered; one that
  // went quiet before this server saw it whole is read back in the background,
  // and the sum is partial until then.
  noteCrewCost(sessionId, transcripts) {
    const crew = { usd: 0, agents: 0, availability: 'observed' };
    const unread = [];
    for (const { filePath, stat, listed } of transcripts) {
      let spend = this.helperSpend.get(filePath);
      // A previously live helper may simply have been touched. The aggregate
      // can revalidate that exact snapshot without a second background scan.
      const recheck = spend && !sameTranscriptTarget(spend, stat) && spend.size === stat.size
        && _transcriptAggregateCache.has(filePath);
      const folded = listed || recheck ? getTranscriptAggregate(filePath) : null;
      if (folded) spend = helperSpendRecord(folded);
      if (spend && (!sameTranscriptTarget(spend, stat) || (!listed && !helperGuardMatches(filePath, spend)))) {
        this.helperSpend.delete(filePath);
        spend = null;
      }
      if (spend) {
        this.helperSpend.delete(filePath);
        this.helperSpend.set(filePath, spend);
      }
      if (spend?.usd != null) {
        crew.usd += spend.usd;
        crew.agents++;
      }
      if (!listed && !spend) unread.push({ filePath, ...statIdentity(stat) });
      if (spend?.usd == null) crew.availability = 'partial';
    }
    trimCache(this.helperSpend, HELPER_CACHE_MAX);
    this.crewCosts.delete(sessionId);
    this.crewCosts.set(sessionId, transcripts.length ? crew : null);
    trimCache(this.crewCosts, CREW_CACHE_MAX);
    if (unread.length && !this.readingHelpers
      && unread.reduce((sum, { size }) => sum + size, 0) <= CREW_READ_MAX_BYTES) void this.readHelpers(unread);
  }

  async readHelpers(unread) {
    this.readingHelpers = true;
    const epoch = _transcriptScanEpoch;
    try {
      for (const target of unread) {
        const { filePath } = target;
        try {
          const spend = await readHelperUsd(filePath, target, epoch);
          if (_adapterShutdown || epoch !== _transcriptScanEpoch) return;
          if (spend) this.helperSpend.set(filePath, spend);
        } catch (error) {
          if (_adapterShutdown || epoch !== _transcriptScanEpoch) return;
          noteReadFailure(error, filePath);
          if (error.code === 'EACCES' || error.code === 'EPERM') {
            this.helperSpend.set(filePath, { ...target, usd: null });
          }
        }
      }
    } finally {
      this.readingHelpers = false;
      trimCache(this.helperSpend, HELPER_CACHE_MAX);
    }
    notifyTranscriptDataReady(unread[0].filePath, 'crew-cost-complete');
  }

  registrySettled(session) {
    if (session.provider !== 'claude') return false;
    if (session.agentType !== 'main') return session.sessionId === `subagent-${session.agentId}` && this.crewEnded(session);
    const record = this.registry.get(session.sessionId);
    const since = session.pendingSince || session.turnStartedAt || 0;
    if (record?.endedAt) return !keepsThreadOpen(record, session) && record.endEvidenceAt >= since;
    return record?.status === 'idle' && record.at >= since;
  }

  mainTurn(file, sessionId, record) {
    const turn = getTranscriptTurn(file);
    for (const key of turn?.mcpJobs || []) this.jobLeads.set(key, sessionId);
    trimCache(this.jobLeads, 4096);
    const state = getClaudeTurnState(file, turn);
    if (!record) return state;
    const observed = { signalSource: 'registry', signalCertainty: 'observed', signalObservedAt: record.at };
    if (record.endedAt && record.endEvidenceAt >= (turn?.startedAt || 0)) {
      if (keepsThreadOpen(record, state)) return state;
      return {
        ...state, ...deriveTurnState({ known: false }), ...observed,
        script: null, sessionEndedAt: record.endedAt, signalObservedAt: record.endedAt,
      };
    }
    if (!record.status || record.at < (turn?.startedAt || 0)) return state;
    if (record.status === 'busy') {
      if (state.turnState === 'awaiting_input' && record.at <= state.awaitingSince) return state;
      return { ...state, ...(state.pendingTool ? {} : deriveTurnState()), ...observed };
    }
    if (record.at < (turn?.lastMessageAt || 0)) return state;
    if (record.status === 'waiting') {
      return { ...state, ...observed, turnState: 'tool_pending', waitReason: state.waitReason || record.waitReason,
        awaitingSince: record.at };
    }
    // An idle process is in no call that only logged its start, nor in one older
    // than itself: whoever made those calls died in them.
    const inCall = turn?.pending.some(call => !call.started && !(call.at < record.startedAt));
    if (inCall || state.turnState === 'awaiting_input') return state;
    return { ...state, ...deriveTurnState({ turnEnded: true, turnEndedAt: record.at }), ...observed, script: null };
  }

  get name() { return 'Claude Code'; }
  get provider() { return 'claude'; }
  get homeDir() { return CLAUDE_DIR; }

  isAvailable() {
    return !_adapterShutdown && fs.existsSync(CLAUDE_DIR);
  }

  getActiveSessions(activeThresholdMs) {
    if (_adapterShutdown) return [];
    const previous = _scan;
    _scan = createListScan();
    _activePassPaths = new Set();
    try {
      const sessions = this._scanSessions(activeThresholdMs);
      finishActivePass(_activePassPaths);
      return sessions;
    } finally {
      _scan = previous;
      _activePassPaths = null;
    }
  }

  _scanSessions(activeThresholdMs) {
    const entries = readHistory(HISTORY_FILE);
    const now = Date.now();
    const sessionsMap = new Map();
    const projectPathMap = new Map(); // Encoded directory name to real path
    const projectDirs = new Map();
    const activeSessionIdsByProject = new Map();
    const { files, byId: registry } = readSessionRegistry(this.registryFiles, this.registry, this.readProcess, now, now - activeThresholdMs);
    this.registryFiles = files;
    this.registry = registry;
    const t3Titles = new Map([
      ...readT3RenamedTitles('claudeAgent', [...registry.values()].filter(r => r.t3).map(r => r.sessionId), { source: 't3' }),
      ...readT3RenamedTitles('claudeAgent', [...registry.values()].filter(r => r.hobotnica).map(r => r.sessionId), { source: 'hobotnica' }),
    ]);
    const t3ActiveDelegates = readT3ActiveDelegates();
    const teamMembership = readClaudeTeamMembership();
    this.processLeads = new Map(_teamMembershipCache.leads);
    for (const record of registry.values()) {
      if (record.status) this.processLeads.set(`${record.pid}:${record.procStart}`, record.sessionId);
    }

    const HISTORY_SCAN_MS = 10 * 60 * 1000;
    for (const entry of entries) {
      // Build the project path map from all entries, regardless of active state
      if (entry.project && !projectDirs.has(entry.project)) {
        const encoded = claudeProjectDirName(entry.project);
        projectDirs.set(entry.project, path.join(CLAUDE_DIR, 'projects', encoded));
        projectPathMap.set(encoded, entry.project);
        projectPathMap.set(encodeClaudeProjectDir(entry.project), entry.project);
        if (!activeSessionIdsByProject.has(encoded)) {
          activeSessionIdsByProject.set(encoded, new Set());
        }
      }

      if (!entry.sessionId) continue;
      if (now - (entry.timestamp || 0) > HISTORY_SCAN_MS) {
        const record = registry.get(entry.sessionId);
        if (!record?.status && !record?.endedAt && !t3ActiveDelegates.has(entry.sessionId)) continue;
      }

      rememberSessionIdentity(entry.sessionId, entry);

      const existing = sessionsMap.get(entry.sessionId);
      if (!existing || (entry.timestamp || 0) > (existing.timestamp || 0)) {
        if (entry.project) {
          const encoded = claudeProjectDirName(entry.project);
          activeSessionIdsByProject.get(encoded).add(entry.sessionId);
        }
        sessionsMap.set(entry.sessionId, {
          sessionId: entry.sessionId,
          provider: 'claude',
          agentId: entry.agentId || null,
          agentType: normalizeClaudeAgentType(entry.agentType, entry.agentId),
          model: isClaudeModelStub(entry.model) ? null : entry.model || null,
          status: 'active',
          lastActivity: entry.timestamp || 0,
          project: entry.project || null,
          lastMessage: entry.display || null,
          dialogue: null,
        });
      }
    }

    const mainSessions = [];
    for (const session of sessionsMap.values()) {
      const projectDir = projectDirs.get(session.project);
      const expectedFile = projectDir ? path.join(projectDir, `${session.sessionId}.jsonl`) : null;
      const sessionFilePath = historyTranscript(expectedFile, session);
      const fileMtime = sessionFilePath ? transcriptStat(sessionFilePath)?.mtimeMs || 0 : 0;
      const childMtime = projectDir && projectListing(projectDir)?.children.has(session.sessionId)
        ? latestSubAgentActivity(
          path.join(projectDir, session.sessionId),
          activeThresholdMs,
          now,
        )
        : 0;
      const lastActive = Math.max(session.lastActivity, fileMtime, childMtime);
      const record = session.agentType === 'main' ? registry.get(session.sessionId) : null;
      const t3Delegates = t3ActiveDelegates.get(session.sessionId) || null;
      const quiet = now - lastActive > activeThresholdMs;
      if (quiet && !registryKeepsSession(record, now - activeThresholdMs) && !t3Delegates) continue;

      session.lastActivity = lastActive;
      const detail = getClaudeTranscriptSummary(sessionFilePath, 30, session.project);
      const sessionName = registry.get(session.sessionId)?.name || null;
      const teamName = sessionName ? teamMembership.get(sessionName) || null : null;
      const naming = sessionNaming(registry.get(session.sessionId), t3Titles);
      const permissionMode = sessionFilePath ? getPermissionMode(sessionFilePath) : null;
      const model = detail.model || session.model;
      const state = session.agentType === 'main'
        ? this.mainTurn(sessionFilePath, session.sessionId, record)
        : getClaudeTurnState(sessionFilePath);
      // A thread that outlives its process is listed once more, so that residency
      // does not keep the crew that died with it.
      if (quiet && state.signalSource !== 'registry' && !record?.status && !t3Delegates
        && !(record && keepsThreadOpen(record, state))) continue;
      mainSessions.push(sessionFromFiles({
        ...session,
        ...state,
        ...getTranscriptProjection(sessionFilePath, session.project, model),
        ...withT3Crew(readCrew(sessionFilePath, {
          subagentsDir: mainSubagentsDir(sessionFilePath),
          activeThresholdMs,
          now,
          processFloor: this.crewProcessFloor(session.sessionId, state.turnStartedAt),
          hosted: Boolean(record?.status && record.startedAt && !record.endedAt),
        }), t3Delegates),
        name: naming.name,
        agentName: naming.name,
        userNamed: naming.userNamed,
        teamName,
        model,
        lastTool: detail.lastTool,
        lastToolInput: detail.lastToolInput,
        lastMessage: detail.lastMessage || session.lastMessage,
        dialogue: detail.dialogue,
        tokenUsage: sessionFilePath ? getTokenUsage(sessionFilePath, model) : null,
        permissionMode,
        sendMessages: sessionFilePath ? getSendMessageEdges(sessionFilePath) : [],
        lastResults: getClaudeToolResults(sessionFilePath, session.sessionId),
        gitEvents: sessionFilePath ? getGitEvents(sessionFilePath, {
          provider: 'claude',
          sessionId: session.sessionId,
          project: session.project,
        }) : [],
      }, sessionFilePath || HISTORY_FILE, expectedFile, record?.file));
    }

    mainSessions.sort((a, b) => b.lastActivity - a.lastActivity);

    // Orphan sessions (active .jsonl files whose history entry is older than HISTORY_SCAN_MS).
    // Computed before subagents so their session IDs feed into the subagent scan — otherwise
    // long-running parents that haven't logged a recent prompt would have their subagents missed.
    const orphans = this._getOrphanSessions(
      activeThresholdMs,
      projectPathMap,
      new Set(sessionsMap.keys()),
      registry,
      teamMembership,
      t3Titles,
      t3ActiveDelegates,
    );
    for (const orphan of orphans) {
      if (!orphan.project || !orphan.sessionId) continue;
      const encoded = claudeProjectDirName(orphan.project);
      if (!activeSessionIdsByProject.has(encoded)) activeSessionIdsByProject.set(encoded, new Set());
      activeSessionIdsByProject.get(encoded).add(orphan.sessionId);
    }

    this.crewCosts.clear();
    const subAgents = this._getActiveSubAgents(activeThresholdMs, activeSessionIdsByProject, projectPathMap);
    for (const lead of [...mainSessions, ...orphans]) {
      const crew = this.crewCosts.get(lead.sessionId);
      lead.crewCost = crew?.agents ? crew : null;
      if (lead.cost && crew) {
        const file = sessionReadPaths.get(lead)?.[0];
        lead.cost = withCrewCost(lead, crew, _scan.aggregates.get(file)?.displayProjection);
      }
    }

    const discovered = [...mainSessions, ...subAgents, ...orphans];
    const sessions = applyT3LineageToClaudeSessions(discovered);
    return projectClaudeExecution(sessions, _adapterShutdown ? [] : readActiveClaudeTaskGroups(sessions))
      .map((session, index) => session === discovered[index]
        ? session : sessionFromFiles(session, ...sessionReadPaths.get(discovered[index])));
  }

  _getActiveSubAgents(activeThresholdMs, activeSessionIdsByProject = new Map(), projectPathMap = new Map()) {
    if (activeSessionIdsByProject.size === 0) return [];

    const projectsDir = path.join(CLAUDE_DIR, 'projects');
    if (!fs.existsSync(projectsDir)) return [];

    const now = Date.now();
    const results = [];

    for (const [encodedProject, sessionIds] of activeSessionIdsByProject.entries()) {
      const projPath = path.join(projectsDir, encodedProject);
      if (!fs.existsSync(projPath)) continue;

      const listing = projectListing(projPath);
      for (const sessionId of sessionIds) {
        try {
          if (listing && !listing.children.has(sessionId)) continue;
          const subagentsDir = path.join(projPath, sessionId, 'subagents');
          const flat = crewDirectory(subagentsDir);
          if (!flat) continue;
          const sessionDir = path.join(projPath, sessionId);
          const parentSessionFile = path.join(projPath, `${sessionId}.jsonl`);
          const agentLaunches = getAgentLaunches(parentSessionFile);
          this.noteCrew(sessionId, parentSessionFile);
          const crewTranscripts = [];
          const parents = new Map();
          const decodedProject = resolveProjectPathFromMap(projectPathMap, encodedProject, parentSessionFile);

          // Ordinary Task sub-agents live directly under subagents/.
          for (const agentFile of flat.agents) {
            const filePath = path.join(subagentsDir, agentFile);
            const stat = crewTranscriptStat(flat, filePath, now, activeThresholdMs);
            if (!stat) continue;

            const listed = now - stat.mtimeMs <= activeThresholdMs;
            crewTranscripts.push({ filePath, stat, listed });
            if (!listed) continue;

            const agentId = agentFile.replace('agent-', '').replace('.jsonl', '');
            // Claude writes the launch's own identity beside the transcript.
            const meta = flat.names.has(`agent-${agentId}.meta.json`) ? readSubAgentMeta(filePath) : null;
            // PV-15 — a nested child names its launching agent, whose
            // transcript sits in this same flat directory.
            let parentAgentId = meta?.parentAgentId
              && path.basename(meta.parentAgentId) === meta.parentAgentId
              && flat.names.has(`agent-${meta.parentAgentId}.jsonl`)
              ? meta.parentAgentId
              : null;
            for (let id = parentAgentId; id; id = parents.get(id)) {
              if (id === agentId) {
                parentAgentId = null;
                break;
              }
            }
            if (parentAgentId) parents.set(agentId, parentAgentId);
            let launch = null;
            if (meta?.toolUseId) {
              const launches = parentAgentId
                ? getAgentLaunches(path.join(subagentsDir, `agent-${parentAgentId}.jsonl`))
                : agentLaunches;
              launch = launches.find(item => item.toolUseId === meta.toolUseId) || null;
            } else if (!meta?.teamName) {
              // No launch id recorded: hash the first prompt against the
              // main thread's launches. A teammate's prompt, wrapped in a
              // <teammate-message>, never matches one.
              const hash = transcriptList(filePath)?.firstPromptHash;
              launch = hash ? agentLaunches.find(item => item.promptHash === hash) || null : null;
            }

            // A child's name can sort before its parent's. Read the actual
            // launcher before asking whether its child has already ended.
            if (parentAgentId) this.noteCrew(`subagent-${parentAgentId}`, path.join(subagentsDir, `agent-${parentAgentId}.jsonl`));
            if (backgroundItems(filePath).length) this.noteCrew(`subagent-${agentId}`, filePath);
            const lineage = {
              agentId,
              parentSessionId: parentAgentId ? `subagent-${parentAgentId}` : sessionId,
              rootSessionId: sessionId,
              teamName: meta?.teamName || null,
              lastActivity: stat.mtimeMs,
            };
            results.push(buildSubAgentSession({
              ...lineage,
              filePath,
              decodedProject,
              name: meta?.name || launch?.name || meta?.description || null,
              agentType: launch?.agentType || 'sub-agent',
              subagentKind: launch?.subagentKind || meta?.kind || null,
              agentColor: meta?.color || null,
              activeThresholdMs,
              ended: this.crewEnded(lineage),
            }));
          }

          // Workflow sub-agents live one level deeper, grouped per run id.
          const workflowsDir = path.join(subagentsDir, 'workflows');
          for (const workflowId of crewDirectory(workflowsDir)?.dirs || []) {
            const runPath = path.join(workflowsDir, workflowId);
            const run = crewDirectory(runPath);
            if (!run?.agents.length) continue;
            const workflowName = readWorkflowName(sessionDir, workflowId);

            for (const agentFile of run.agents) {
              const filePath = path.join(runPath, agentFile);
              const stat = crewTranscriptStat(run, filePath, now, activeThresholdMs);
              if (!stat) continue;

              const listed = now - stat.mtimeMs <= activeThresholdMs;
              crewTranscripts.push({ filePath, stat, listed });
              if (!listed) continue;

              const agentId = agentFile.replace('agent-', '').replace('.jsonl', '');
              const meta = run.names.has(`agent-${agentId}.meta.json`) ? readSubAgentMeta(filePath) : null;
              const lineage = {
                agentId, workflowId, parentSessionId: sessionId, rootSessionId: sessionId, lastActivity: stat.mtimeMs,
              };
              results.push(buildSubAgentSession({
                ...lineage,
                filePath,
                decodedProject,
                name: meta?.name || meta?.description || null,
                agentType: 'workflow-subagent',
                workflowName,
                workflowPhase: meta?.workflowPhase || null,
                activeThresholdMs,
                ended: this.crewEnded(lineage),
              }));
            }
          }
          this.noteCrewCost(sessionId, crewTranscripts);
        } catch (error) {
          noteReadFailure(error, path.join(projPath, sessionId, 'subagents'));
        }
      }
    }

    return results;
  }

  _getOrphanSessions(
    activeThresholdMs,
    projectPathMap = new Map(),
    knownIds = new Set(),
    registry = new Map(),
    teamMembership = new Map(),
    t3Titles = new Map(),
    t3ActiveDelegates = new Map(),
  ) {
    const projectsDir = path.join(CLAUDE_DIR, 'projects');
    const now = Date.now();
    const results = [];

    try {
      const projDirs = fs.readdirSync(projectsDir, { withFileTypes: true })
        .filter(d => d.isDirectory());
      const liveProjectDirs = new Set(projDirs.map((projDir) => path.join(projectsDir, projDir.name)));
      for (const cachedPath of _orphanScanCache.filesByProjectDir.keys()) {
        if (liveProjectDirs.has(cachedPath)) continue;
        _orphanScanCache.filesByProjectDir.delete(cachedPath);
        _orphanScanCache.projectDirMtimes.delete(cachedPath);
      }

      for (const projDir of projDirs) {
        const projPath = path.join(projectsDir, projDir.name);
        const listing = projectListing(projPath);
        if (!listing) continue;

        for (const file of listing.transcripts) {
          const sessionId = file.replace('.jsonl', '');
          // Skip sessions already known
          if (knownIds.has(sessionId)) continue;

          const filePath = path.join(projPath, file);
          const stat = transcriptStat(filePath);
          if (!stat) continue;

          // Long-running parents (e.g., orchestrating audit subagents or a workflow
          // swarm) can leave their own .jsonl untouched for minutes while children
          // write constantly. Treat the session as active if either the parent file
          // or any (possibly nested workflow) subagent file is fresh.
          const lastActivity = Math.max(
            stat.mtimeMs,
            listing.children.has(sessionId) ? latestSubAgentActivity(path.join(projPath, sessionId), activeThresholdMs, now) : 0,
          );

          const record = registry.get(sessionId);
          const t3Delegates = t3ActiveDelegates.get(sessionId) || null;
          const quiet = now - lastActivity > activeThresholdMs;
          if (quiet && !registryKeepsSession(record, now - activeThresholdMs) && !t3Delegates) continue;

          const identity = getSessionIdentity(sessionId);
          const project = identity?.project || resolveProjectPathFromMap(projectPathMap, projDir.name, filePath);
          const detail = getSubAgentDetail(filePath, project);
          const sessionName = record?.name || null;
          const teamName = sessionName ? teamMembership.get(sessionName) || null : null;
          const naming = sessionNaming(record, t3Titles);
          const permissionMode = getPermissionMode(filePath);
          const teamLead = record && _teamMembershipCache.leads.get(`${record.pid}:${record.procStart}`) === sessionId;
          const fallbackType = record?.status || record?.endedAt || t3Delegates ? 'main' : 'team-member';
          const agentType = teamName && !teamLead ? 'team-member' : identity?.agentType || fallbackType;
          const model = detail.model || null;

          const state = agentType === 'main' || (!teamName && !identity)
            ? this.mainTurn(filePath, sessionId, agentType === 'main' ? record : null)
            : getClaudeTurnState(filePath);
          if (quiet && state.signalSource !== 'registry' && !record?.status && !t3Delegates
            && !(record && keepsThreadOpen(record, state))) continue;
          results.push(sessionFromFiles({
            ...state,
            ...getTranscriptProjection(filePath, project, model),
            ...withT3Crew(readCrew(filePath, {
              subagentsDir: mainSubagentsDir(filePath),
              activeThresholdMs,
              now,
              processFloor: this.crewProcessFloor(sessionId, state.turnStartedAt),
              hosted: Boolean(record?.status && record.startedAt && !record.endedAt),
            }), t3Delegates),
            sessionId,
            provider: 'claude',
            agentId: agentType === 'main' ? null : sessionId,
            name: naming.name,
            agentName: naming.name,
            userNamed: naming.userNamed,
            teamName,
            agentType,
            model,
            status: 'active',
            lastActivity,
            project,
            lastMessage: detail.lastMessage,
            lastTool: detail.lastTool,
            lastToolInput: detail.lastToolInput,
            dialogue: detail.dialogue,
            tokenUsage: getTokenUsage(filePath, model),
            permissionMode,
            sendMessages: getSendMessageEdges(filePath),
            lastResults: getClaudeToolResults(filePath, sessionId),
            gitEvents: getGitEvents(filePath, {
              provider: 'claude',
              sessionId,
              project,
            }),
          }, filePath, record?.file));
        }
      }
    } catch (error) { noteReadFailure(error); }

    return results;
  }

  getSessionDetail(sessionId, project) {
    if (_adapterShutdown) return createDetailResponse({ sessionId });
    const filePath = resolveSessionFilePath(sessionId, project);
    if (!filePath) return createDetailResponse({ sessionId });
    return createDetailResponse({
      toolHistory: getToolHistory(filePath),
      messages: getRecentMessages(filePath),
      tokenUsage: getTokenUsage(filePath),
      sessionId,
      finalMessage: getFinalMessage(filePath, project),
      resumeCommand: isSubagentTranscriptPath(filePath) || getTranscriptTurn(filePath)?.headless
        ? null : resumeCommand('claude', sessionId, project),
    });
  }

  getWatchPaths({ sessions = [] } = {}) {
    if (_adapterShutdown) return [];
    const paths = [];
    const projectsDir = path.join(CLAUDE_DIR, 'projects');

    // Stable roots only discover immediate children. Exact active files and
    // their shallow parents below provide append and rotation coverage without
    // subscribing to every historical transcript.
    if (fs.existsSync(CLAUDE_DIR)) {
      paths.push({
        type: 'directory',
        path: CLAUDE_DIR,
        filters: ['history.jsonl', 'projects', 'sessions', 'teams'],
        scope: 'discovery',
        kind: 'discovery',
      });
    }

    if (fs.existsSync(HISTORY_FILE)) {
      paths.push({ type: 'file', path: HISTORY_FILE, scope: 'discovery', kind: 'discovery', probe: true });
    }

    if (fs.existsSync(SESSIONS_DIR)) {
      paths.push({ type: 'directory', path: SESSIONS_DIR, filters: ['.json'], scope: 'discovery', kind: 'metadata' });
    }

    if (fs.existsSync(projectsDir)) {
      paths.push({ type: 'directory', path: projectsDir, scope: 'discovery', kind: 'discovery' });
    }

    if (fs.existsSync(TEAMS_DIR)) {
      paths.push({ type: 'directory', path: TEAMS_DIR, scope: 'discovery', kind: 'teams' });
      try {
        const teamDirs = fs.readdirSync(TEAMS_DIR, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .slice(0, 64);
        for (const entry of teamDirs) {
          const teamDir = path.join(TEAMS_DIR, entry.name);
          paths.push({ type: 'directory', path: teamDir, filters: ['.json'], scope: 'recent', kind: 'teams' });
          const inboxDir = path.join(teamDir, 'inboxes');
          if (fs.existsSync(inboxDir)) {
            paths.push({ type: 'directory', path: inboxDir, filters: ['.json'], scope: 'recent', kind: 'teams' });
          }
        }
      } catch { /* ignore */ }
    }

    for (const session of sessions) {
      if (!session?.project || !session.sessionId) continue;
      const projectDir = path.join(projectsDir, claudeProjectDirName(session.project));
      const dirtyTarget = {
        kind: 'transcript',
        sessionId: session.sessionId,
        project: session.project,
      };
      paths.push({
        type: 'directory',
        path: projectDir,
        filters: ['.jsonl'],
        scope: 'recent',
        activity: session.lastActivity,
        ...dirtyTarget,
      });

      let sourcePath;
      const isNativeSubagent = (session.agentType === 'sub-agent' || session.agentType === 'workflow-subagent')
        && session.subagentKind !== 'delegate'
        && Boolean(session.agentId);
      if (isNativeSubagent) {
        const parentDir = path.join(projectDir, session.rootSessionId || session.parentSessionId || session.sessionId);
        const agentFile = `agent-${session.agentId}.jsonl`;
        sourcePath = session.workflowId
          ? path.join(parentDir, 'subagents', 'workflows', session.workflowId, agentFile)
          : path.join(parentDir, 'subagents', agentFile);
        paths.push({
          type: 'directory',
          path: path.dirname(sourcePath),
          filters: ['.jsonl'],
          scope: 'active',
          probe: true,
          activity: session.lastActivity,
          ...dirtyTarget,
        });
      } else {
        sourcePath = path.join(projectDir, `${session.sessionId}.jsonl`);
        paths.push({
          type: 'directory',
          path: path.join(projectDir, session.sessionId),
          scope: 'active',
          probe: true,
          activity: session.lastActivity,
          ...dirtyTarget,
        });
      }
      if (fs.existsSync(sourcePath)) {
        paths.push({
          type: 'file',
          path: sourcePath,
          scope: 'active',
          probe: true,
          activity: session.lastActivity,
          ...dirtyTarget,
        });
      }
    }

    return paths;
  }

  // ─── Teams/tasks (Claude-only) ──────────────────────

  getTeams() {
    if (_adapterShutdown) return [];
    const signature = directorySignature(TEAMS_DIR, { recursive: true, extension: '.json' });
    if (_teamsCache.signature === signature) return _teamsCache.value;
    if (!fs.existsSync(TEAMS_DIR)) return [];
    const teams = [];
    try {
      const teamDirs = fs.readdirSync(TEAMS_DIR, { withFileTypes: true })
        .filter(d => d.isDirectory());
      for (const dir of teamDirs) {
        const configPath = path.join(TEAMS_DIR, dir.name, 'config.json');
        try {
          if (fs.existsSync(configPath)) {
            const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
            teams.push({ teamName: dir.name, ...config });
          }
        } catch {
          teams.push({ teamName: dir.name, error: 'parse failed' });
        }
      }
    } catch { /* ignore */ }
    _teamsCache.signature = signature;
    _teamsCache.value = teams;
    return teams;
  }

  getTasks() {
    if (_adapterShutdown) return [];
    return readClaudeTaskGroups();
  }

  setDataReadyCallback(callback) {
    cancelTranscriptDataReady();
    _dataReadyCallback = !_adapterShutdown && typeof callback === 'function' ? callback : null;
  }

  invalidateCachesForDirty(dirty = {}) {
    if (_adapterShutdown) return;
    if (dirty.path) {
      _crewDirectories.get(path.dirname(dirty.path))?.quiet.delete(dirty.path);
      _crewDirectories.delete(dirty.path);
    }
    if (dirty.kind === 'transcript') return;
    if (dirty.kind === 'teams') {
      _teamDirectories.clear();
      _teamMembershipCache.signature = '';
      _teamMembershipCache.value = new Map();
      _teamsCache.signature = '';
      _teamsCache.value = [];
      return;
    }

    if (dirty.kind === 'discovery' || dirty.kind === 'reconcile') {
      for (const filePath of _transcriptAggregateCache.keys()) {
        if (!fs.existsSync(filePath)) deleteTranscriptRecord(filePath);
      }
      // Derived fields are keyed on file identity, so a reconcile keeps
      // them; only files that are gone drop theirs (SV-1).
      for (const filePath of _derivedMemo.keys()) {
        if (!fs.existsSync(filePath)) _derivedMemo.delete(filePath);
      }
    }
    if (dirty.kind === 'reconcile') {
      for (const projectDir of _orphanScanCache.filesByProjectDir.keys()) {
        if (fs.existsSync(projectDir)) continue;
        _orphanScanCache.filesByProjectDir.delete(projectDir);
        _orphanScanCache.projectDirMtimes.delete(projectDir);
      }
      pruneSubAgentActivityCache();
      _crewDirectories.clear();
    }
  }

  invalidateCaches() {
    if (_adapterShutdown) return;
    clearTailCache('claude');
    _teamDirectories.clear();
    _taskFiles.clear();
    clearTranscriptAggregateCache();
    clearDerivedMemo();
    _orphanScanCache.filesByProjectDir.clear();
    _orphanScanCache.projectDirMtimes.clear();
    _orphanScanCache.subagentActivityBySessionDir.clear();
    _crewDirectories.clear();
    _teamMembershipCache.signature = '';
    _teamMembershipCache.value = new Map();
    _teamsCache.signature = '';
    _teamsCache.value = [];
  }

  shutdown() {
    this.registryFiles.clear();
    this.registry.clear();
    this.processLeads.clear();
    this.jobLeads.clear();
    this.crews.clear();
    this.crewCosts.clear();
    this.helperSpend.clear();
    shutdownClaudeAdapter();
  }

  dispose() {
    this.shutdown();
  }

  getPerfStats() {
    let pending = 0;
    for (const record of _transcriptAggregateCache.values()) {
      if (record.pendingTarget) pending++;
    }
    let workingEstimatedBytes = 0;
    for (const { aggregate } of _activeTranscriptStreams.values()) {
      workingEstimatedBytes += estimateTranscriptAggregateBytes(aggregate);
    }
    return {
      tailProjection: { ..._sessionProjectionStats },
      derivedMemo: {
        ..._derivedMemoStats,
        entries: _derivedMemo.size,
        entryLimit: DERIVED_MEMO_MAX,
      },
      transcriptAggregate: {
        ..._transcriptAggregateStats,
        cacheEntries: _transcriptAggregateCache.size,
        estimatedBytes: _transcriptAggregateCacheBytes,
        entryLimit: TRANSCRIPT_AGGREGATE_CACHE_MAX,
        byteLimit: TRANSCRIPT_AGGREGATE_CACHE_MAX_BYTES,
        hardEntryLimit: TRANSCRIPT_AGGREGATE_HARD_MAX,
        hardByteLimit: TRANSCRIPT_AGGREGATE_HARD_MAX_BYTES,
        activePassEntries: _retainedPassPaths.size,
        overrunBytes: Math.max(0, _transcriptAggregateCacheBytes - TRANSCRIPT_AGGREGATE_CACHE_MAX_BYTES),
        evictions: _transcriptAggregateStats.cacheEvictions,
        workingEstimatedBytes,
        totalEstimatedBytes: _transcriptAggregateCacheBytes + workingEstimatedBytes,
        pending,
        queued: _transcriptScanQueue.length,
        active: _activeTranscriptScans,
        activeStreams: _activeTranscriptStreams.size,
        shutdown: _adapterShutdown,
        asyncThresholdBytes: TRANSCRIPT_ASYNC_THRESHOLD_BYTES,
        maxLineBytes: TRANSCRIPT_MAX_LINE_BYTES,
      },
      orphanScan: {
        projectDirectories: _orphanScanCache.filesByProjectDir.size,
        subagentActivityEntries: _orphanScanCache.subagentActivityBySessionDir.size,
        subagentActivityLimit: SUBAGENT_ACTIVITY_CACHE_MAX,
        subagentActivityRefreshMs: SUBAGENT_ACTIVITY_REFRESH_MS,
      },
      sessionIdentity: {
        entries: _sessionIdentityCache.size,
        entryLimit: SESSION_IDENTITY_CACHE_MAX,
      },
      teamMembershipWarnings: _teamMembershipWarned.size,
    };
  }
}

module.exports = {
  ClaudeAdapter,
  _test: { encodeClaudeProjectDir, getGitEvents, getTranscriptProjection, projectClaudeTailEntry },
  // Path-based transcript readers for Claude Code runs kept outside
  // ~/.claude (glm.js: one CLAUDE_CONFIG_DIR per glm-cc-mcp thread).
  claudeTranscript: {
    encodeProjectDir: encodeClaudeProjectDir,
    finalMessage: getFinalMessage,
    gitEvents: getGitEvents,
    invalidate: invalidateTranscriptPath,
    recentMessages: getRecentMessages,
    summary: getSubAgentDetail,
    tokenUsage: getTokenUsage,
    toolHistory: getToolHistory,
    toolResults: getClaudeToolResults,
    turnState: file => getClaudeTurnState(file),
    projection: getTranscriptProjection,
  },
  deriveTaskProgress,
  projectClaudeExecution,
  sanitizeTaskSubject,
  summarizeTaskGroup,
};
