/**
 * Pure transcript projection, tail-record bounding, usage folding, summary/history
 * extraction, and task/execution projection helpers for the Claude Code adapter.
 */
const os = require('os');
const { stableHash } = require('../gitEvents');
const {
  DEFAULT_TOOL_FIELDS,
  buildWorkingSet,
  summarizeToolInput: summarizeSharedToolInput,
  toolHistoryDetail,
} = require('../shared');
const { toEpochMs } = require('../turnState');
const { estimateCost } = require('../sessionPresentation');
const { makeDialogue, sanitizeDialogueText } = require('../dialogue');
const { MODEL_REVISION } = require('../../src/config/models.generated.js');

const SEND_MESSAGE_RECIPIENT_FIELDS = Object.freeze([
  'recipient',
  'to',
  'recipient_name',
  'recipientName',
]);
// Message ids whose usage contribution is remembered so repeats (possibly
// interleaved across a few messages) replace their count instead of adding.
const USAGE_ID_WINDOW = 32;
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
const COMPACTION_MAX_RECORDS = 4;
const COMPACTION_PRE_TOKENS_MAX = 10_000_000;
const COMPACTION_DURATION_MAX_MS = 3_600_000;
const COMPACTION_UUID_LIMIT = 512;
// List-rate estimates run up to 2% above a sound reported total.
const COST_TOLERANCE = 0.98;
// Only conversation records are turns. Claude Code also writes
// `api-request-blob` copies of API messages (a `message.role`, no timestamp)
// beside `api-request` and `api-request-shape` bookkeeping. Read as turns,
// a copy hides a closed turn or a pending tool behind a ghost message.
const CLAUDE_CONVERSATION_RECORD_TYPES = new Set(['user', 'assistant']);

// ─── Task & Execution Folding ──────────────────────────────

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

// ─── Record Classification & Small Pure Helpers ────────────

function normalizeClaudeAgentType(agentType, agentId = null) {
  return CLAUDE_AGENT_TYPES.has(agentType) ? agentType : (agentId ? 'sub-agent' : 'main');
}

// `<synthetic>` and other `<…>` model names mark Claude Code's own text, such
// as an API error: they name no model and never speak as one.
function isClaudeModelStub(model) {
  return typeof model === 'string' && model.startsWith('<');
}

function isClaudeWrapper(name) {
  return name === 'REPL' || name === 'Poll';
}

function isClaudeConversationRecord(entry) {
  return CLAUDE_CONVERSATION_RECORD_TYPES.has(entry?.type);
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isToolResultOnly(content) {
  return Array.isArray(content) && content.length > 0 && content.every(block => block?.type === 'tool_result');
}

function toolResultMetadata(entry, blocks, index) {
  return blocks[index].toolUseResult ?? (Array.isArray(entry.toolUseResult)
    ? entry.toolUseResult[index] : blocks.length === 1 ? entry.toolUseResult : null);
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

function readSendMessageRecipient(input) {
  for (const field of SEND_MESSAGE_RECIPIENT_FIELDS) {
    const value = input?.[field];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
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

// ─── Transcript Projection Folding ─────────────────────────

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

const EMPTY_PROJECTION = {
  ...stripInternalProjectionFields(createTranscriptProjection()),
  compactions: null,
  compactionCount: null,
  reasoningEffort: null,
};

function emptyPublicTranscriptProjection(contextWindowMax) {
  return { ...EMPTY_PROJECTION, todos: [], workingSet: [], contextWindowMax };
}

function isSubagentTranscriptPath(sessionFilePath) {
  return typeof sessionFilePath === 'string' && /[/\\]subagents[/\\]/.test(sessionFilePath);
}

// Callers without a model (session detail, or a tail window that named none)
// use the transcript's own latest model, skipping `<synthetic>` stubs, so the
// limit isn't the 200K default.
function latestTranscriptModel(aggregate) {
  const projection = aggregate?.displayProjection || aggregate?.projection;
  return projection?.modelHistory.at(-1)?.model || null;
}

function buildPublicTranscriptProjection(source, {
  projectPath = null,
  provider = 'claude',
  isSubagent = false,
  usageAvailability = null,
  contextWindowMax = 0,
  home = os.homedir(),
} = {}) {
  const projection = cloneTranscriptProjection(source);
  projection.workingSet = buildWorkingSet(projection.workingSet, {
    project: projectPath,
    filesystem: 'standard',
    home,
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
    contextWindowMax,
    ...(projection.cost ? { estimatedCost: projection.cost.usd }
      : provider === 'claude' && usageAvailability === 'observed'
        ? { estimatedCost: projection._ownUsd } : {}),
  };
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

// ─── Tail Record & History Projection Factory ──────────────

function createTailProjector(stats = { records: 0, stringsTruncated: 0, bytesDropped: 0 }) {
  function boundedProjectionString(value, maxLength, { keepTail = false } = {}) {
    if (typeof value !== 'string' || value.length <= maxLength) return value;
    stats.stringsTruncated++;
    stats.bytesDropped += Math.max(0, (value.length - maxLength) * 2);
    if (!keepTail || maxLength < 8) return value.slice(0, maxLength);
    const headLength = Math.ceil(maxLength / 2);
    return `${value.slice(0, headLength)}\n…\n${value.slice(-(maxLength - headLength - 3))}`;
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

  function projectClaudeTailEntry(entry) {
    stats.records++;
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

  function projectHistoryEntry(entry) {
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
  }

  return { boundedProjectionString, projectClaudeTailEntry, projectHistoryEntry };
}

// ─── Token Usage Folding ───────────────────────────────────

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

// ─── Summary, Tool History & Recent Messages Extraction ────

function extractTranscriptSummary(list, tailCount, project = null) {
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

  if (list) {
    const entries = list.summaryTail || [];
    earlierModel = list.modelInTail || null;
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
  }

  return { detail, candidates, earlierModel };
}

function extractToolHistory(entries, outcomes, maxItems = 15) {
  const tools = [];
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
  return tools.slice(-maxItems);
}

function extractRecentMessages(entries, maxItems = 5) {
  const messages = [];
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
  return messages.slice(-maxItems);
}

module.exports = {
  TRANSCRIPT_PROJECTION_FIELD_BYTES,
  sanitizeTaskSubject,
  deriveTaskProgress,
  summarizeTaskGroup,
  projectClaudeExecution,
  normalizeClaudeAgentType,
  isClaudeModelStub,
  isClaudeWrapper,
  isClaudeConversationRecord,
  isToolResultOnly,
  toolResultMetadata,
  summarizeToolInput,
  readSendMessageRecipient,
  foldFirstPrompt,
  createTranscriptProjection,
  cloneTranscriptProjection,
  addModelHistory,
  addTranscriptProjectionEntry,
  emptyPublicTranscriptProjection,
  isSubagentTranscriptPath,
  latestTranscriptModel,
  buildPublicTranscriptProjection,
  withCrewCost,
  createTailProjector,
  emptyTokenUsage,
  foldTranscriptUsage,
  extractTranscriptSummary,
  extractToolHistory,
  extractRecentMessages,
};
