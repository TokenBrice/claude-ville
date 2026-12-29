/**
 * Pure rollout parsing, metadata extraction, tail projection, turn-tracker and
 * turn-state folding, summary/history/message extraction, and Git-event helpers
 * for the OpenAI Codex CLI adapter.
 */
const { fileURLToPath } = require('url');
const {
  dedupeGitEvents,
  extractCommand,
  extractGitEventsFromCommandSource,
  stableHash,
} = require('../gitEvents');
const {
  stripShellLocationPrefix,
  summarizeToolInput: summarizeSharedToolInput,
  toolHistoryDetail,
  parseEpochMsRaw,
} = require('../shared');
const { selectPendingTool, deriveTurnState, toEpochMs } = require('../turnState');
const { makeDialogue } = require('../dialogue');
const { TOOL_RESULT_LIMIT, toolResultId, toolResultLocation } = require('../toolResults');

const MAX_METADATA_LINES = 24;
const HEAD_GUARD_CHARS = 48;
// Codex injects these as user-role messages; none of them is a prompt.
const INJECTED_USER_PREFIXES = /^\s*(<environment_context>|<recommended_plugins>|<INSTRUCTIONS|<image name=|# AGENTS\.md instructions)/;
// `session_meta.source` of a run no person is attached to: `codex exec`
// (how MCP servers launch Codex) and `codex mcp-server`.
const HEADLESS_SOURCES = new Set(['exec', 'mcp']);
const MAX_CURRENT_TOOL_INPUT_CHARS = 500;
const QUOTA_ERRORS = new Set([
  'usage_limit_exceeded', 'usage_limit_reached', 'rate_limit', 'rate_limited', 'rate_limit_exceeded',
  'quota', 'quota_exceeded', 'quota_exhausted', 'insufficient_quota', 'credits_exhausted', 'too_many_requests',
]);
const ASYNC_QUESTION_TOOLS = new Set(['request_user_input_async', 'functions.request_user_input_async']);
const BUF_TASK_STARTED = Buffer.from('"task_started"');
const BUF_TASK_COMPLETE = Buffer.from('"task_complete"');
const BUF_TURN_COMPLETE = Buffer.from('"turn_complete"');
const BUF_TURN_ABORTED = Buffer.from('"turn_aborted"');
const BUF_ASYNC_QUESTION = Buffer.from('request_user_input_async');
const BUF_ROLE_USER = Buffer.from('"user"');
const BUF_TYPE_MESSAGE = Buffer.from('"message"');
// Any JSON unicode escape (`\uXXXX`) could spell a boundary/question/user token;
// fall through to JSON.parse so raw byte prefiltering never drops escaped spellings.
const BUF_UNICODE_ESCAPE = Buffer.from('\\u');

// ─── Shared text & identifier helpers ─────────────────────

function parseTimestampMs(value) {
  if (!value) return 0;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : 0;
}

// `rollout-<id>.jsonl` names the session; the public id prefixes it. Both the
// list build and the result records below derive from this one place so a
// result id keeps naming the session that produced it.
function rolloutSessionId(fileName) {
  return `codex-${String(fileName || '').replace('rollout-', '').replace('.jsonl', '')}`;
}

function codexFileUriPath(value) {
  if (typeof value !== 'string' || !value) return null;
  if (!value.startsWith('file://')) return value;
  try {
    return fileURLToPath(value);
  } catch {
    return value.slice('file://'.length);
  }
}

// A slice can retain the entire output string in V8. Copy just the preview
// or Git evidence that outlives this parse, including any lone surrogates.
function detachedText(text) {
  return Buffer.from(text, 'utf16le').toString('utf16le');
}

// ─── Metadata extraction ──────────────────────────────────

function extractJsonString(text, key) {
  const match = text.match(new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`));
  if (!match) return null;
  try {
    return JSON.parse(`"${match[1]}"`);
  } catch {
    return match[1];
  }
}

function extractSessionMetadataFromText(line) {
  const metadataPrefix = line.split('"base_instructions"')[0];
  const agentId = extractJsonString(metadataPrefix, 'id');
  const agentName = extractJsonString(metadataPrefix, 'agent_nickname');
  const agentRole = extractJsonString(metadataPrefix, 'agent_role');
  const agentPath = extractJsonString(metadataPrefix, 'agent_path');
  const parentThreadId = extractJsonString(metadataPrefix, 'parent_thread_id');
  const headless = HEADLESS_SOURCES.has(extractJsonString(metadataPrefix, 'source'));
  const model = extractJsonString(metadataPrefix, 'model');
  const project = extractJsonString(metadataPrefix, 'cwd');
  const accountId = extractJsonString(metadataPrefix, 'creator_account_id');

  return {
    agentId,
    agentName,
    agentType: agentRole || null,
    agentPath,
    parentThreadId,
    headless,
    model,
    project,
    accountId,
  };
}

function permissionModeFromApprovalPolicy(value) {
  if (typeof value !== 'string') return null;
  const policy = value.trim().toLowerCase().replace(/_/g, '-');
  return policy === 'full-auto' || policy === 'never-ask' || policy === 'never'
    ? 'bypassPermissions'
    : null;
}

function extractTurnMetadataFromPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { model: null, reasoningEffort: null, project: null, permissionMode: null };
  }
  return {
    model: typeof payload.model === 'string'
      ? payload.model
      : (typeof payload.collaboration_mode?.settings?.model === 'string'
        ? payload.collaboration_mode.settings.model
        : null),
    reasoningEffort: typeof payload.effort === 'string'
      ? payload.effort
      : (typeof payload.reasoning_effort === 'string'
        ? payload.reasoning_effort
        : (typeof payload.collaboration_mode?.settings?.reasoning_effort === 'string'
          ? payload.collaboration_mode.settings.reasoning_effort
          : null)),
    project: typeof payload.cwd === 'string' ? payload.cwd : null,
    permissionMode: permissionModeFromApprovalPolicy(payload.approval_policy),
  };
}

function extractTurnMetadataFromText(line) {
  const metadataPrefix = line.split('"user_instructions"')[0];
  return {
    model: extractJsonString(metadataPrefix, 'model'),
    reasoningEffort: extractJsonString(metadataPrefix, 'effort') || extractJsonString(metadataPrefix, 'reasoning_effort'),
    project: extractJsonString(metadataPrefix, 'cwd'),
    permissionMode: permissionModeFromApprovalPolicy(extractJsonString(metadataPrefix, 'approval_policy')),
  };
}

function parseTurnMetadataLine(line) {
  // The top-level type is near the start of every rollout record. Restricting
  // the fallback check avoids matching quoted transcript content later in it.
  if (!/"type"\s*:\s*"turn_context"/.test(line.slice(0, 256))) return null;

  try {
    const entry = JSON.parse(line);
    if (entry?.type !== 'turn_context') return null;
    return extractTurnMetadataFromPayload(entry.payload);
  } catch {
    return extractTurnMetadataFromText(line);
  }
}

function applySessionMetadata(detail, metadata) {
  if (!metadata) return;
  if (!detail.agentId && metadata.agentId) detail.agentId = metadata.agentId;
  if (!detail.agentName && metadata.agentName) detail.agentName = metadata.agentName;
  if ((detail.agentType === 'main' || !detail.agentType) && metadata.agentType) detail.agentType = metadata.agentType;
  if (!detail.agentPath && metadata.agentPath) detail.agentPath = metadata.agentPath;
  if (!detail.parentThreadId && metadata.parentThreadId) detail.parentThreadId = metadata.parentThreadId;
  if (metadata.headless) detail.headless = true;
  if (!detail.model && metadata.model) detail.model = metadata.model;
  if (!detail.project && metadata.project) detail.project = metadata.project;
  if (!detail.gitBranch && metadata.gitBranch) detail.gitBranch = metadata.gitBranch;
  if (!detail.accountId && metadata.accountId) detail.accountId = metadata.accountId;
}

function applyTurnMetadata(detail, metadata, overwrite = false) {
  if (!metadata) return;
  if ((overwrite || !detail.model) && metadata.model) detail.model = metadata.model;
  if ((overwrite || !detail.reasoningEffort) && metadata.reasoningEffort) detail.reasoningEffort = metadata.reasoningEffort;
  if (!detail.project && metadata.project) detail.project = metadata.project;
  if (overwrite || !detail.permissionMode) detail.permissionMode = metadata.permissionMode ?? null;
}

function parseEarlyMetadataHead(headText, identity, maxMetadataBytes) {
  const metadata = {
    agentId: null,
    agentName: null,
    agentType: 'main',
    agentPath: null,
    parentThreadId: null,
    headless: false,
    model: null,
    reasoningEffort: null,
    permissionMode: null,
    project: null,
    gitBranch: null,
    accountId: null,
  };
  let boundary = null;

  const headLines = headText.split('\n');
  const lines = headLines.slice(0, MAX_METADATA_LINES);
  // Complete once every metadata line has its newline, or once the window
  // is full: appends can no longer change what the head says.
  const completeHead = headLines.length > MAX_METADATA_LINES || identity.size >= maxMetadataBytes
    ? { dev: identity.dev, ino: identity.ino, size: identity.size, guard: detachedText(headText.slice(0, HEAD_GUARD_CHARS)) }
    : null;
  for (const line of lines) {
    if (!line.trim()) continue;

    let entry = null;
    try { entry = JSON.parse(line); } catch { /* oversized early records may be truncated */ }

    if (entry?.type === 'session_meta' && entry.payload) {
      const subagent = entry.payload.source?.subagent?.thread_spawn;
      applySessionMetadata(metadata, {
        agentId: entry.payload.id || null,
        agentName: entry.payload.agent_nickname || subagent?.agent_nickname || null,
        agentType: entry.payload.agent_role || subagent?.agent_role || 'main',
        agentPath: entry.payload.agent_path || subagent?.agent_path || null,
        parentThreadId: subagent?.parent_thread_id || null,
        headless: HEADLESS_SOURCES.has(entry.payload.source),
        model: entry.payload.model || null,
        project: entry.payload.cwd || null,
        gitBranch: entry.payload.git?.branch || entry.payload.gitBranch || entry.payload.git_branch || null,
        accountId: entry.payload.creator_account_id || null,
      });
    } else if (line.includes('"type":"session_meta"') || line.includes('"type": "session_meta"')) {
      applySessionMetadata(metadata, extractSessionMetadataFromText(line));
    }

    if (entry?.type === 'turn_context') {
      applyTurnMetadata(metadata, extractTurnMetadataFromPayload(entry.payload));
    } else if (line.includes('"type":"turn_context"') || line.includes('"type": "turn_context"')) {
      applyTurnMetadata(metadata, extractTurnMetadataFromText(line));
    }
    boundary = foldRolloutBoundary(entry ? [entry] : [], boundary);
  }

  return { metadata, boundary, completeHead };
}

/**
 * Codex multi-agent v2 spawn rollouts inherit the parent's model in every
 * on-disk record (rollout, state DB); the child's variant survives only in
 * the orchestrator's task naming, e.g. agent_path "/root/luna_nav_responsive".
 * Infer the GPT-5.6 variant from that leaf prefix.
 */
function inferCodexModel(detail) {
  const model = detail.model;
  if (!model || !detail.agentPath || !/^gpt-5\.6/i.test(model)) return model;
  const leaf = String(detail.agentPath).split('/').filter(Boolean).pop() || '';
  const match = leaf.match(/^(sol|terra|luna)[-_]/i);
  if (!match) return model;
  return `gpt-5.6-${match[1].toLowerCase()}`;
}

// ─── Tool payload & command completions ───────────────────

// Orchestration tools (spawn_agent/send_message) carry the routed prompt as a
// long encrypted `message` blob (gAAAA…). Drop it and keep only the routing
// identifier so the UI shows e.g. {"task_name":"…"} instead of ciphertext.
function orchestrationInputSummary(raw) {
  const parsed = typeof raw === 'string' ? tryParseJsonObject(raw) : raw;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.message == null) return null;
  const compact = {};
  for (const key of ['task_name', 'target', 'recipient']) {
    if (parsed[key] != null) compact[key] = parsed[key];
  }
  return Object.keys(compact).length ? JSON.stringify(compact) : null;
}

function tryParseJsonObject(text) {
  const trimmed = String(text).trim();
  if (!trimmed.startsWith('{')) return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

function summarizeCodexToolPayload(payload, { maxLength = MAX_CURRENT_TOOL_INPUT_CHARS, missingValue = null } = {}) {
  // function_call → arguments; custom_tool_call → input (both JSON/string).
  const raw = payload.arguments || payload.input;
  if (raw) {
    const orchestration = orchestrationInputSummary(raw);
    if (orchestration) {
      return summarizeSharedToolInput(orchestration, { maxLength, missingValue, stringFallback: 'string' });
    }
    const input = typeof raw === 'string' ? raw : JSON.stringify(raw);
    return summarizeSharedToolInput(input, {
      maxLength,
      missingValue,
      stringFallback: 'string',
    });
  }
  if (payload.command) {
    // CommandExecution items carry argv (`[".../bash", "-lc", "<script>"]`):
    // summarize the script, past any `cd <dir> &&` hop, not the wrapper.
    const command = Array.isArray(payload.command)
      ? stripShellLocationPrefix(commandFromExecPayload(payload))
      : payload.command;
    return summarizeSharedToolInput(command, {
      maxLength,
      missingValue,
      stringFallback: 'string',
    });
  }
  return missingValue;
}

function normalizeCommand(command) {
  return String(command || '').trim().replace(/\s+/g, ' ');
}

function commandFromExecPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.command === 'string') return payload.command;

  if (Array.isArray(payload.command)) {
    const shellFlagIndex = payload.command.findIndex(part => part === '-lc' || part === '-ic' || part === '-c');
    if (shellFlagIndex >= 0 && typeof payload.command[shellFlagIndex + 1] === 'string') {
      return payload.command[shellFlagIndex + 1];
    }
    if (payload.command.every(part => typeof part === 'string')) return payload.command.join(' ');
  }

  if (Array.isArray(payload.parsed_cmd) && payload.parsed_cmd.length === 1) {
    const parsed = payload.parsed_cmd[0];
    if (parsed && typeof parsed.cmd === 'string') return parsed.cmd;
  }

  return null;
}

function completionFromExecEvent(entry) {
  const payload = entry?.payload;
  if (entry?.type !== 'event_msg' || payload?.type !== 'exec_command_end') return null;

  const rawExitCode = payload.exit_code ?? payload.exitCode ?? payload.code;
  const exitCode = Number.isFinite(Number(rawExitCode)) ? Number(rawExitCode) : null;
  const completedAt = parseEpochMsRaw(entry.timestamp || payload.timestamp || payload.completedAt || payload.completed_at);
  let success = null;
  if (typeof payload.success === 'boolean') {
    success = payload.success;
  } else if (exitCode !== null) {
    success = exitCode === 0;
  } else if (payload.status === 'failed' || payload.status === 'error') {
    success = false;
  }

  const stderrParts = [];
  if (typeof payload.stderr === 'string') stderrParts.push(payload.stderr);
  if (typeof payload.stdout === 'string') stderrParts.push(payload.stdout);
  if (!stderrParts.length && typeof payload.aggregated_output === 'string') stderrParts.push(payload.aggregated_output);

  return {
    callId: payload.call_id || payload.callId || payload.id || null,
    command: commandFromExecPayload(payload),
    success,
    exitCode,
    completedAt,
    stderr: stderrParts.join('\n'),
  };
}

function durationObjectToMs(value) {
  if (Number.isFinite(value)) return Math.max(0, value);
  if (!value || typeof value !== 'object') return null;
  const hasSeconds = Number.isFinite(value.secs) || Number.isFinite(value.seconds);
  const hasNanos = Number.isFinite(value.nanos) || Number.isFinite(value.nanoseconds);
  if (!hasSeconds && !hasNanos) return null;
  const seconds = Number.isFinite(value.secs) ? value.secs : (value.seconds || 0);
  const nanos = Number.isFinite(value.nanos) ? value.nanos : (value.nanoseconds || 0);
  if (!Number.isFinite(seconds) || !Number.isFinite(nanos)) return null;
  return Math.max(0, (seconds * 1000) + (nanos / 1_000_000));
}

function completionFromItemCompleted(entry) {
  const payload = entry?.payload;
  const item = payload?.item;
  if (
    entry?.type !== 'event_msg'
    || payload?.type !== 'item_completed'
    || !item
    || typeof item !== 'object'
    || item.type !== 'CommandExecution'
  ) return null;

  const rawExitCode = item.exit_code ?? item.exitCode;
  const exitCode = Number.isFinite(rawExitCode) ? rawExitCode : null;
  const startedAt = Number.isFinite(payload.started_at_ms)
    ? payload.started_at_ms
    : toEpochMs(item.started_at_ms ?? item.startedAt ?? entry.timestamp);
  const completedAt = Number.isFinite(payload.completed_at_ms)
    ? payload.completed_at_ms
    : toEpochMs(item.completed_at_ms ?? item.completedAt ?? entry.timestamp);
  let durationMs = Number.isFinite(item.duration_ms)
    ? Math.max(0, item.duration_ms)
    : (Number.isFinite(item.durationMs) ? Math.max(0, item.durationMs) : null);
  if (durationMs === null) durationMs = durationObjectToMs(item.duration);
  if (durationMs === null && startedAt !== null && completedAt !== null) {
    durationMs = Math.max(0, completedAt - startedAt);
  }

  const stderr = typeof item.stderr === 'string' ? item.stderr : '';
  const outputs = [item.aggregated_output, item.stdout, item.stderr].filter(value => typeof value === 'string');
  return {
    callId: typeof item.call_id === 'string'
      ? item.call_id
      : (typeof item.id === 'string' ? item.id : null),
    tool: typeof item.name === 'string' ? item.name : 'Bash',
    ...toolHistoryDetail(summarizeCodexToolPayload(item, { maxLength: 81, missingValue: '' })),
    exitCode,
    durationMs,
    startedAt,
    completedAt,
    stderr,
    // Where it ran (the item's cwd plus any `cd` hop the summary drops) and
    // whether it printed anything; unknown when the item carries no output.
    location: toolResultLocation({ cwd: codexFileUriPath(item.cwd), command: commandFromExecPayload(item) }),
    noOutput: Object.hasOwn(item, '_noOutput') ? item._noOutput
      : outputs.length ? outputs.every(value => !value.trim()) : null,
  };
}

function applyToolCompletion(item, completion) {
  if (!item || !completion) return;
  if (Number.isFinite(completion.exitCode)) {
    item.toolExitCode = completion.exitCode;
    if (completion.exitCode !== 0 && typeof completion.stderr === 'string' && completion.stderr.trim()) {
      item.toolStderr = completion.stderr.trim().substring(0, 200);
    }
  }
  if (Number.isFinite(completion.durationMs)) item.durationMs = completion.durationMs;
}

// Codex reports a finished command as its own `item_completed` record with an
// exit code and a duration. That record — never a `function_call`, never a call
// vanishing from the tail — is what earns a result. `exit_code` may be absent
// on an interrupted command; the outcome then stays explicitly unknown.
function appendToolResult(results, entry, sessionId) {
  const completion = completionFromItemCompleted(entry);
  if (!completion || !completion.completedAt) return;
  const detail = typeof completion.detail === 'string' ? completion.detail : '';
  results.push({
    id: toolResultId({
      provider: 'codex',
      sessionId,
      callId: completion.callId,
      tool: completion.tool,
      detail,
      completedAt: completion.completedAt,
    }),
    tool: completion.tool,
    detail,
    exitCode: completion.exitCode,
    exitCodeSource: 'exit',
    durationMs: completion.durationMs,
    completedAt: completion.completedAt,
    source: 'transcript',
    location: completion.location,
    noOutput: completion.noOutput,
  });
}

// ─── Turn boundaries & turn tracker ───────────────────────

// A turn that died on a provider error also ends in `task_complete`, with
// `error: { message, codex_error_info }`. The info is a name, or an object
// keyed by that name for errors that carry an HTTP status.
function codexTurnError(payload, at) {
  if (!payload.error) return null;
  const info = payload.error.codex_error_info;
  const kind = info && typeof info === 'object' ? Object.keys(info)[0] : info;
  const status = info?.[kind]?.http_status_code;
  const key = typeof kind === 'string' ? kind.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase() : '';
  const quota = QUOTA_ERRORS.has(key);
  return {
    kind: quota ? 'rate_limit' : typeof kind === 'string' && kind ? kind.slice(0, 64) : 'api_error',
    status: Number.isFinite(status) ? status : null,
    at,
  };
}

// A completed Codex turn's duration: the provider's own `duration_ms` on
// `task_complete`, else the span between this turn's recorded `task_started`
// and its completion. An aborted turn never has one.
function codexTurnDurationMs(payload, turnStartedAt, completedAt) {
  const reported = Number(payload?.duration_ms);
  if (payload?.duration_ms != null && Number.isFinite(reported) && reported >= 0) return Math.trunc(reported);
  if (Number.isFinite(turnStartedAt) && Number.isFinite(completedAt) && completedAt >= turnStartedAt) {
    return completedAt - turnStartedAt;
  }
  return null;
}

function boundaryFromEntry(entry, previous = null) {
  const payload = entry?.payload;
  if (entry?.type !== 'event_msg' || !payload || typeof payload.type !== 'string') return previous;

  const at = toEpochMs(entry.timestamp);
  if (payload.type === 'task_started') {
    return {
      type: payload.type,
      at,
      turnStartedAt: at,
    };
  }
  if (payload.type === 'task_complete' || payload.type === 'turn_complete' || payload.type === 'turn_aborted') {
    const turnStartedAt = previous?.turnStartedAt || null;
    return {
      type: payload.type,
      at,
      turnStartedAt,
      // RG-4 — a duration belongs to its own turn: an aborted one has none.
      lastTurnDurationMs: payload.type === 'turn_aborted'
        ? null
        : codexTurnDurationMs(payload, turnStartedAt, at),
      apiError: codexTurnError(payload, at),
    };
  }
  return previous;
}

function foldRolloutBoundary(entries, initial = null) {
  let boundary = initial;
  for (const entry of entries) {
    const candidate = boundaryFromEntry(entry, boundary);
    if (candidate === boundary) continue;
    if (
      boundary?.at
      && candidate?.at
      && candidate.at < boundary.at
    ) continue;
    boundary = candidate;
  }
  return boundary;
}

function codexMessageText(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('') : '';
}

function foldTurnTracker(state, entry) {
  const payload = entry?.payload;
  if (!payload) return state;
  const boundary = foldRolloutBoundary([entry], state.boundary);
  // Any turn boundary ends a question; the next turn asks its own.
  if (boundary !== state.boundary) return { boundary, question: null };
  if (entry.type !== 'response_item') return state;
  if (payload.type === 'function_call' && ASYNC_QUESTION_TOOLS.has(payload.name)) {
    const at = toEpochMs(entry.timestamp);
    return { boundary, question: { since: state.question?.since ?? at, count: (state.question?.count || 0) + 1 } };
  }
  if (state.question && payload.type === 'message' && payload.role === 'user'
    && !INJECTED_USER_PREFIXES.test(codexMessageText(payload.content))) {
    return { boundary, question: null };
  }
  return state;
}

function foldTurnTrackerLines(state, text) {
  let next = state;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry = null;
    try { entry = JSON.parse(line); } catch { continue; }
    next = foldTurnTracker(next, entry);
  }
  return next;
}

function lineCouldAffectTurnTracker(buf) {
  if (buf.length === 0) return false;
  return buf.includes(BUF_TASK_STARTED)
    || buf.includes(BUF_TASK_COMPLETE)
    || buf.includes(BUF_TURN_COMPLETE)
    || buf.includes(BUF_TURN_ABORTED)
    || buf.includes(BUF_ASYNC_QUESTION)
    || (buf.includes(BUF_ROLE_USER) && buf.includes(BUF_TYPE_MESSAGE))
    || buf.includes(BUF_UNICODE_ESCAPE);
}

function parseTurnTrackerEntry(buf) {
  if (!lineCouldAffectTurnTracker(buf)) return null;
  const text = buf.toString('utf-8');
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isTaskStartedEntry(entry) {
  return entry?.type === 'event_msg' && entry.payload?.type === 'task_started';
}

// ─── Rollout summary, prompt/plan, working set, turn state ─

function fileChangePaths(changes) {
  if (Array.isArray(changes)) {
    return changes.map(change => typeof change === 'string' ? change
      : typeof change?.path === 'string' ? change.path : change?.file_path);
  }
  return changes && typeof changes === 'object' ? Object.keys(changes) : [];
}

function* fileChangesNewestFirst(entries, project) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const payload = entry?.payload;
    const item = payload?.item;
    if (entry?.type !== 'event_msg' || payload?.type !== 'item_completed' || item?.type !== 'FileChange') continue;

    const at = toEpochMs(payload.completed_at_ms)
      || toEpochMs(payload.started_at_ms)
      || toEpochMs(entry.timestamp)
      || 0;
    const cwd = typeof item.cwd === 'string'
      ? item.cwd
      : (typeof payload.cwd === 'string' ? payload.cwd : project);
    for (const filePath of fileChangePaths(item.changes)) {
      yield { path: filePath, op: 'write', at, cwd };
    }
  }
}

function projectCodexTodos(value) {
  if (!Array.isArray(value)) return null;
  return value.slice(0, 64).flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const subject = typeof item.step === 'string' ? item.step.trim().slice(0, 200) : '';
    const status = ['pending', 'in_progress', 'completed'].includes(item.status)
      ? item.status
      : null;
    return subject && status ? [{ subject, status, phase: null }] : [];
  });
}

function planFromUpdatePlanPayload(payload) {
  let argumentsValue = payload.arguments;
  if (typeof argumentsValue === 'string') {
    try {
      argumentsValue = JSON.parse(argumentsValue);
    } catch {
      argumentsValue = null;
    }
  }
  return argumentsValue && Array.isArray(argumentsValue.plan) ? argumentsValue.plan : [];
}

function projectCodexPrompt(content) {
  const parts = typeof content === 'string'
    ? [content]
    : Array.isArray(content)
      ? content.flatMap(block => (
        block
        && ['input_text', 'text'].includes(block.type)
        && typeof block.text === 'string'
          ? [block.text]
          : []
      ))
      : [];
  const text = parts
    .filter(part => !INJECTED_USER_PREFIXES.test(part))
    .map((part) => {
      const reqMatches = [...part.matchAll(/<user_request>((?:(?!<user_request\b)[\s\S])*?)<\/user_request>/gi)];
      const body = reqMatches.length > 0 ? reqMatches[reqMatches.length - 1][1] : part;
      return body.replace(/<(system-reminder|advisory|hobotnica_instructions|t3_code_instructions|runtime_info)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
    })
    .join('\n')
    .trim();
  return text.slice(0, 200) || null;
}

// Second, narrower pass behind the summary window: latest genuine user prompt
// and latest update_plan only. Entries already covered by the summary window
// are skipped so a prompt found there is never overwritten by an older one.
function foldPromptAndPlanBackfill(entries, detail, coveredCount, foundPlan) {
  for (let i = entries.length - 1 - coveredCount; i >= 0; i--) {
    const entry = entries[i];
    const payload = entry?.payload;
    if (!payload) continue;
    if (!detail.lastPrompt) {
      if (entry.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
        detail.lastPrompt = projectCodexPrompt(payload.content);
      } else if (entry.type === 'event_msg' && payload.type === 'user_message') {
        detail.lastPrompt = projectCodexPrompt(payload.message ?? payload.text ?? payload.content);
      }
    }
    if (!foundPlan && entry.type === 'response_item' && payload.type === 'function_call' && payload.name === 'update_plan') {
      detail.todos = projectCodexTodos(planFromUpdatePlanPayload(payload)) || [];
      foundPlan = true;
    }
    if (detail.lastPrompt && foundPlan) return;
  }
}

function foldRolloutSummary(entries, detail, sessionId) {
  const candidates = [];
  const candidateCounts = { plan: 0, thinking: 0, assistant: 0 };
  const lastResults = [];
  let tailPermissionMode;
  let collectDialogue = true;
  let foundPlan = false;

  const addDialogue = (text, kind, source, entry, payload) => {
    if (typeof text !== 'string' || !text.trim()) return;

    if (!collectDialogue || candidateCounts[kind] >= 8) return;

    const candidate = makeDialogue({
      text,
      kind,
      source,
      observedAt: parseEpochMsRaw(entry?.timestamp),
      actionId: payload?.call_id || payload?.id || null,
      project: detail.project,
    });
    if (!candidate) return;

    candidates.push(candidate);
    candidateCounts[kind] += 1;
    if (candidateCounts.plan >= 8 && candidateCounts.thinking >= 8 && candidateCounts.assistant >= 8) {
      collectDialogue = false;
    }
  };

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const payload = entry?.payload;
    if (!payload) continue;

    // response_item
    if (entry.type === 'response_item') {
      // Tool use (function_call / custom_tool_call)
      if (!detail.lastTool && (payload.type === 'function_call' || payload.type === 'command_execution' || payload.type === 'custom_tool_call')) {
        detail.lastTool = payload.name || payload.type;
        detail.lastToolInput = summarizeCodexToolPayload(payload);
      }

      if (payload.type === 'function_call' && payload.name === 'update_plan') {
        const plan = planFromUpdatePlanPayload(payload);
        if (!foundPlan) {
          const todos = projectCodexTodos(plan);
          detail.todos = todos || [];
          foundPlan = true;
        }
        const currentStep = plan.find((step) => (
          step
          && step.status === 'in_progress'
          && typeof step.step === 'string'
          && step.step.trim()
        ));
        if (currentStep) {
          addDialogue(currentStep.step, 'plan', 'codex.plan.step', entry, payload);
        }
      }

      // Text message (assistant)
      if (!detail.lastMessage && payload.type === 'message' && payload.role === 'assistant') {
        const content = payload.content;
        if (typeof content === 'string') {
          detail.lastMessage = content.substring(0, 80);
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (typeof block?.text !== 'string') continue;
            if (block.type === 'output_text' && block.text) {
              detail.lastMessage = block.text.trim().substring(0, 80);
              break;
            }
            if (block.type === 'text' && block.text) {
              detail.lastMessage = block.text.trim().substring(0, 80);
              break;
            }
          }
        }
      }

      if (payload.type === 'message' && payload.role === 'assistant') {
        const content = payload.content;
        if (typeof content === 'string') {
          addDialogue(content, 'assistant', 'codex.message', entry, payload);
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (
              block
              && (block.type === 'output_text' || block.type === 'text')
              && typeof block.text === 'string'
            ) {
              addDialogue(block.text, 'assistant', 'codex.message', entry, payload);
            }
          }
        }
      }

      if (!detail.lastPrompt && payload.type === 'message' && payload.role === 'user') {
        detail.lastPrompt = projectCodexPrompt(payload.content);
      }
    }

    if (entry.type === 'event_msg') {
      if (!detail.lastPrompt && payload.type === 'user_message') {
        detail.lastPrompt = projectCodexPrompt(payload.message ?? payload.text ?? payload.content);
      }

      const item = payload.type === 'item_completed' && payload.item && typeof payload.item === 'object'
        ? payload.item
        : null;
      if (!detail.lastTool && item?.type === 'CommandExecution') {
        detail.lastTool = typeof item.name === 'string' ? item.name : 'Bash';
        detail.lastToolInput = summarizeCodexToolPayload(item);
      }
      if (lastResults.length < TOOL_RESULT_LIMIT) {
        appendToolResult(lastResults, entry, sessionId);
      }

      if (payload.type === 'agent_reasoning' || payload.type === 'agent_reasoning_raw_content') {
        addDialogue(
          payload.text,
          'thinking',
          payload.type === 'agent_reasoning_raw_content'
            ? 'codex.reasoning.raw'
            : 'codex.reasoning.summary',
          entry,
          payload,
        );
      }
    }

    if (entry.type === 'response_item' && payload.type === 'reasoning') {
      if (Array.isArray(payload.summary)) {
        for (const part of payload.summary) {
          if (part?.type === 'summary_text') {
            addDialogue(part.text, 'thinking', 'codex.reasoning.summary', entry, payload);
          }
        }
      }
      if (Array.isArray(payload.content)) {
        for (const part of payload.content) {
          if (part?.type === 'reasoning_text') {
            addDialogue(part.text, 'thinking', 'codex.reasoning.text', entry, payload);
          }
        }
      }
    }

    // If model is missing, try extracting it from turn_context or event_msg
    if (entry.type === 'turn_context') {
      const metadata = extractTurnMetadataFromPayload(payload);
      applyTurnMetadata(detail, metadata);
      if (tailPermissionMode === undefined) tailPermissionMode = metadata.permissionMode;
    }
    if (!detail.model && entry.type === 'event_msg' && payload.model) {
      detail.model = payload.model;
    }
    if (!detail.reasoningEffort && entry.type === 'event_msg') {
      detail.reasoningEffort = payload.effort || payload.reasoning_effort || null;
    }

    if (!detail.gitBranch) {
      const branch = payload.gitBranch ?? payload.git_branch;
      if (typeof branch === 'string' && branch.trim()) {
        detail.gitBranch = branch.trim().slice(0, 256);
      }
    }
  }

  return { candidates, lastResults, tailPermissionMode, foundPlan };
}

// Codex states its turn boundaries outright: `task_started` opens a turn and
// `task_complete` closes it, while tool calls pair by `call_id`. The summary
// tail is folded over the cached last boundary, so it costs no extra read.
function deriveCodexTurnState(entries, priorBoundary = null) {
  const pendingCalls = new Map();
  let turnEnded = priorBoundary?.type === 'task_complete'
    || priorBoundary?.type === 'turn_complete'
    || priorBoundary?.type === 'turn_aborted';
  let turnEndedAt = turnEnded ? priorBoundary?.at || null : null;
  let turnStartedAt = priorBoundary?.turnStartedAt || null;
  let lastTurnDurationMs = priorBoundary?.lastTurnDurationMs ?? null;
  let apiError = priorBoundary?.apiError ?? null;
  let sawTurnBoundary = Boolean(priorBoundary);

  for (const entry of entries) {
    const payload = entry?.payload;
    if (!payload) continue;

    if (entry.type === 'event_msg' && payload.type === 'task_started') {
      sawTurnBoundary = true;
      turnEnded = false;
      turnEndedAt = null;
      turnStartedAt = toEpochMs(entry.timestamp);
      // RG-4 — the new turn has no duration yet; the last one's is not its.
      lastTurnDurationMs = null;
      apiError = null;
      pendingCalls.clear();
    }
    if (
      entry.type === 'event_msg'
      && (payload.type === 'task_complete' || payload.type === 'turn_complete' || payload.type === 'turn_aborted')
    ) {
      sawTurnBoundary = true;
      turnEnded = true;
      turnEndedAt = toEpochMs(entry.timestamp);
      lastTurnDurationMs = payload.type === 'turn_aborted'
        ? null
        : codexTurnDurationMs(payload, turnStartedAt, turnEndedAt);
      apiError = codexTurnError(payload, turnEndedAt);
      pendingCalls.clear();
    }

    if (entry.type !== 'response_item') continue;
    if (
      (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output')
      && typeof payload.call_id === 'string'
    ) {
      pendingCalls.delete(payload.call_id);
      continue;
    }
    const isCall = payload.type === 'function_call' || payload.type === 'custom_tool_call';
    if (isCall && typeof payload.call_id === 'string') {
      pendingCalls.set(payload.call_id, {
        tool: typeof payload.name === 'string' ? payload.name : payload.type,
        since: toEpochMs(entry.timestamp),
      });
    }
  }

  const pending = selectPendingTool(pendingCalls.values(), 'codex');
  const pendingTool = pending?.tool || null;
  const pendingSince = pending?.since || null;
  if (!sawTurnBoundary && !pendingTool) {
    return { ...deriveTurnState({ known: false }), turnStartedAt: null, lastTurnDurationMs: null, apiError: null };
  }

  return {
    ...deriveTurnState({
      turnEnded,
      turnEndedAt,
      pendingTool,
      pendingSince,
      provider: 'codex',
    }),
    turnStartedAt,
    lastTurnDurationMs,
    apiError: pendingTool ? null : apiError,
  };
}

function extractToolHistory(entries, maxItems = 15) {
  const tools = [];
  const itemsByCallId = new Map();

  for (const entry of entries) {
    const itemCompletion = completionFromItemCompleted(entry);
    if (itemCompletion) {
      let item = itemCompletion.callId ? itemsByCallId.get(itemCompletion.callId) : null;
      if (!item) {
        item = {
          tool: itemCompletion.tool,
          detail: itemCompletion.detail,
          ...(itemCompletion.detailTruncated ? { detailTruncated: true } : {}),
          ts: itemCompletion.startedAt || itemCompletion.completedAt || 0,
        };
        tools.push(item);
        if (itemCompletion.callId) itemsByCallId.set(itemCompletion.callId, item);
      }
      applyToolCompletion(item, itemCompletion);
      continue;
    }

    const completion = completionFromExecEvent(entry);
    if (completion) {
      const item = completion.callId ? itemsByCallId.get(completion.callId) : null;
      if (item) applyToolCompletion(item, completion);
      continue;
    }

    if (entry?.type !== 'response_item' || !entry.payload) continue;
    const payload = entry.payload;

    if (payload.type === 'function_call' || payload.type === 'command_execution' || payload.type === 'custom_tool_call') {
      const item = {
        tool: payload.name || payload.type,
        ...toolHistoryDetail(summarizeCodexToolPayload(payload, { maxLength: 81, missingValue: '' })),
        ts: entry.timestamp ? new Date(entry.timestamp).getTime() : 0,
      };
      const callId = payload.call_id || payload.id || null;
      if (callId) itemsByCallId.set(callId, item);
      tools.push(item);
    }
  }
  return tools.slice(-maxItems);
}

function extractRecentMessages(entries, maxItems = 5) {
  const messages = [];

  for (const entry of entries) {
    if (entry?.type !== 'response_item' || !entry.payload) continue;
    const payload = entry.payload;
    if (payload.type !== 'message') continue;

    const role = payload.role || 'assistant';
    let text = '';
    if (typeof payload.content === 'string') {
      text = payload.content;
    } else if (Array.isArray(payload.content)) {
      for (const block of payload.content) {
        if (typeof block?.text !== 'string') continue;
        if ((block.type === 'output_text' || block.type === 'text') && block.text) {
          text = block.text;
          break;
        }
        if (block.type === 'input_text' && block.text && !block.text.startsWith('<environment_context>')) {
          text = block.text;
          break;
        }
      }
    }
    if (text.trim().length > 0) {
      messages.push({
        role,
        text: text.trim().substring(0, 200),
        ts: entry.timestamp ? new Date(entry.timestamp).getTime() : 0,
      });
    }
  }
  return messages.slice(-maxItems);
}

// ─── Tail projection & Git event extraction ───────────────

function mayHaveGitOutput(command) {
  // Legacy completions can carry only a call id. The command is on another row.
  return !command || /git|gh/.test(command.replace(/["'\\]/g, ''));
}

function boundedOutput(parts) {
  const output = parts.filter((part) => typeof part === 'string' && part).join('\n');
  return output.length > 64 * 1024 ? output.slice(-64 * 1024) : output;
}

function projectCodexTailEntry(entry) {
  const payload = entry?.payload;
  if (!payload || typeof payload !== 'object') return entry;
  const toolOutput = entry.type === 'response_item'
    && (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output');
  if (toolOutput || entry.type === 'session_meta' || entry.type === 'turn_context') {
    // The head owns lineage. A tool response only closes its pending call.
    // Usage and branch hints can occur on any row.
    const row = toolOutput ? { type: payload.type, call_id: payload.call_id } : {};
    if (payload.usage) row.usage = payload.usage;
    if (payload.gitBranch != null) row.gitBranch = payload.gitBranch;
    if (payload.git_branch != null) row.git_branch = payload.git_branch;
    if (entry.type === 'turn_context') {
      const meta = extractTurnMetadataFromPayload(payload);
      row.model = meta.model;
      row.effort = meta.reasoningEffort;
      row.cwd = meta.project;
      row.approval_policy = payload.approval_policy;
    }
    return { ...entry, payload: row };
  }
  const { output, aggregated_output, stdout, stderr, result, encrypted_content, ...row } = payload;
  if (entry.type === 'response_item' && (row.type === 'function_call' || row.type === 'command_execution')
    && !row.call_id && !row.id && !entry.id) {
    row._sourceHash = stableHash(JSON.stringify(entry));
  }
  if (entry.type === 'event_msg' && row.type === 'exec_command_end') {
    const completion = completionFromExecEvent(entry);
    row.stderr = detachedText(completion.stderr.trim().slice(0, 200));
    if (mayHaveGitOutput(completion.command)) row._gitOutput = detachedText(completion.stderr.slice(0, 64 * 1024));
  }
  if (entry.type === 'event_msg' && row.type === 'item_completed') {
    const item = payload.item;
    if (item?.type === 'FileChange') {
      row.item = { type: item.type, cwd: item.cwd, changes: fileChangePaths(item.changes) };
    } else if (item?.type === 'CommandExecution') {
      const { output, aggregated_output, stdout, stderr, ...command } = item;
      const outputs = [aggregated_output, stdout, stderr].filter(value => typeof value === 'string');
      command._noOutput = outputs.length ? outputs.every(value => !value.trim()) : null;
      if (typeof stderr === 'string') command.stderr = detachedText(stderr.trim().slice(0, 200));
      if (mayHaveGitOutput(commandFromExecPayload(item))) {
        command._gitOutput = detachedText(boundedOutput(outputs));
        if (!item.call_id && !item.id) row._sourceHash = stableHash(JSON.stringify(payload));
      }
      row.item = command;
    } else {
      // Other completed items can contain entire MCP results or screenshots.
      delete row.item;
    }
  }
  return { ...entry, payload: row };
}

// A finished shell command in the current rollout format: `item_completed`
// with a `CommandExecution` item (command array, `file://` cwd, exit code,
// aggregated output). It is the only record of the command: the matching
// `custom_tool_call` carries JavaScript that launched it, not the command.
function commandExecutionItem(entry) {
  const payload = entry?.payload;
  const item = payload?.item;
  if (entry?.type !== 'event_msg' || payload?.type !== 'item_completed' || item?.type !== 'CommandExecution') return null;
  const command = commandFromExecPayload(item);
  if (!command) return null;
  const rawExitCode = item.exit_code ?? item.exitCode;
  const exitCode = Number.isFinite(rawExitCode) ? rawExitCode : null;
  const status = typeof item.status === 'string' ? item.status : null;
  let success;
  if (exitCode !== null) success = exitCode === 0;
  else if (status === 'failed' || status === 'declined') success = false;
  return {
    callId: typeof item.call_id === 'string' ? item.call_id : null,
    id: typeof item.id === 'string' ? item.id : null,
    command,
    cwd: codexFileUriPath(item.cwd),
    startedAt: toEpochMs(payload.started_at_ms ?? item.started_at_ms ?? entry.timestamp),
    completedAt: toEpochMs(payload.completed_at_ms ?? item.completed_at_ms ?? entry.timestamp),
    exitCode,
    success,
    output: item._gitOutput ?? boundedOutput([item.aggregated_output, item.stdout, item.stderr]),
  };
}

function completionContext(completion) {
  if (!completion) return {};
  const context = {};
  if (typeof completion.success === 'boolean') context.success = completion.success;
  if (Number.isFinite(completion.exitCode)) context.exitCode = completion.exitCode;
  if (completion.completedAt) context.completedAt = completion.completedAt;
  if (completion.output) context.output = completion.output;
  // Where the command actually ran; a `workdir` argument still wins.
  if (completion.cwd) context.cwd = completion.cwd;
  return context;
}

function extractCodexGitEvents(entries, context) {
  const events = [];
  try {
    // Completions first, so each command is parsed once with its outcome:
    // the chain's exit status and its own output decide every segment.
    const completionsByCallId = new Map();
    const unkeyedByCommand = new Map();
    const functionCallIds = new Set();
    for (const entry of entries) {
      const legacy = completionFromExecEvent(entry);
      if (legacy) {
        const completion = {
          ...legacy,
          output: entry.payload._gitOutput ?? legacy.stderr,
          cwd: codexFileUriPath(entry.payload.cwd),
        };
        if (legacy.callId) completionsByCallId.set(legacy.callId, completion);
        else if (legacy.command) {
          const key = stableHash(normalizeCommand(legacy.command));
          unkeyedByCommand.set(key, unkeyedByCommand.has(key) ? null : completion);
        }
        continue;
      }
      const item = commandExecutionItem(entry);
      if (item?.callId) completionsByCallId.set(item.callId, item);
      const payload = entry?.type === 'response_item' ? entry.payload : null;
      if ((payload?.type === 'function_call' || payload?.type === 'command_execution') && payload.call_id) {
        functionCallIds.add(payload.call_id);
      }
    }

    entries.forEach((entry) => {
      const item = commandExecutionItem(entry);
      if (item) {
        // Older rollouts pair the item with a function_call parsed below.
        if (item.callId && functionCallIds.has(item.callId)) return;
        events.push(...extractGitEventsFromCommandSource(item.command, {
          ...context,
          ts: item.startedAt || item.completedAt || 0,
          sourceId: item.callId || item.id || `${entry.payload._sourceHash || stableHash(JSON.stringify(entry.payload))}:item`,
          cwd: item.cwd || undefined,
          ...completionContext(item),
        }));
        return;
      }

      if (entry?.type !== 'response_item' || !entry.payload) return;
      const payload = entry.payload;
      if (payload.type !== 'function_call' && payload.type !== 'command_execution') return;

      const commandSources = [];
      if (payload.command) commandSources.push(payload.command);
      if (payload.arguments) commandSources.push(payload.arguments);

      commandSources.forEach((source, sourceIndex) => {
        let completion = payload.call_id ? completionsByCallId.get(payload.call_id) : null;
        if (!completion) {
          const command = extractCommand(source);
          completion = command ? unkeyedByCommand.get(stableHash(normalizeCommand(command))) || null : null;
        }
        events.push(...extractGitEventsFromCommandSource(source, {
          ...context,
          ts: entry.timestamp || payload.timestamp || 0,
          sourceId: payload.call_id || payload.id || entry.id || `${payload._sourceHash || stableHash(JSON.stringify(entry))}:${sourceIndex}`,
          ...completionContext(completion),
        }));
      });
    });
  } catch { /* ignore */ }
  return dedupeGitEvents(events);
}

module.exports = {
  parseTimestampMs,
  rolloutSessionId,
  parseTurnMetadataLine,
  applySessionMetadata,
  applyTurnMetadata,
  parseEarlyMetadataHead,
  inferCodexModel,
  foldRolloutBoundary,
  foldTurnTracker,
  foldTurnTrackerLines,
  parseTurnTrackerEntry,
  isTaskStartedEntry,
  fileChangesNewestFirst,
  foldPromptAndPlanBackfill,
  foldRolloutSummary,
  deriveCodexTurnState,
  extractToolHistory,
  extractRecentMessages,
  projectCodexTailEntry,
  extractCodexGitEvents,
};
