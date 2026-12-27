/**
 * OpenAI Codex CLI adapter
 * Data source: ~/.codex/
 *
 * Session rollout format (JSONL):
 *   {"type":"session_meta","payload":{"id":"...","cwd":"/path","cli_version":"..."}}
 *   {"type":"response_item","payload":{"type":"function_call","name":"shell","arguments":"ls"}}
 *   {"type":"response_item","payload":{"type":"message","role":"assistant","content":[...]}}
 *   {"type":"event_msg","payload":{"type":"turn_complete","usage":{...}}}
 */
const fs = require('fs');
const { createMcpJournal } = require('./lib/mcpJournal');
const path = require('path');
const os = require('os');
const { fileURLToPath } = require('url');
const { frozenGitEventFields, dedupeGitEvents, extractCommand, extractGitEventsFromCommandSource, stableHash } = require('./gitEvents');
const {
  clearTailCache,
  createDetailResponse,
  fileSignature,
  statCacheKey,
  sessionFileReadFailed,
  registerTailProjection,
  normalizeCacheTokens,
  readLinuxProcess,
  readStateWindow,
  stateFileStat,
  parseJsonLines,
  readHeadText: readSharedHeadText,
  readJsonLineWindows: readSharedJsonLineWindows,
  createJsonlReader,
  stripShellLocationPrefix,
  summarizeToolInput: summarizeSharedToolInput,
  toolHistoryDetail,
  noteReadFailure,
  sessionFromFiles,
  parseEpochMsRaw,
  safeJsonParse,
  buildWorkingSet,
} = require('./shared');
const { WaitReason, classifyPendingTool, deriveTurnState, toEpochMs } = require('./turnState');
const { estimateCost } = require('./sessionPresentation');
const { finalMessage, makeDialogue, pickDialogue } = require('./dialogue');
const { resumeCommand } = require('./lib/resumeCommand');
const { TOOL_RESULT_LIMIT, toolResultId, toolResultLocation } = require('./toolResults');
const { readT3ActiveDelegates, readT3Lineage, readT3RenamedTitles } = require('./t3code');

const CODEX_DIR = path.join(os.homedir(), '.codex');
const SESSIONS_DIR = path.join(CODEX_DIR, 'sessions');
const SESSION_INDEX_FILE = path.join(CODEX_DIR, 'session_index.jsonl');

const MCP_STATE_DIR = path.resolve(process.env.CLAUDEVILLE_CODEX_STATE_DIR || process.env.CODEX_CC_STATE_DIR
  || path.join(os.homedir(), '.local', 'state', 'codex-cc-mcp'));
const MCP_JOURNAL = path.join(MCP_STATE_DIR, 'journal.jsonl');
const MCP_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

function applyMcpRecord(jobs, row) {
  if (typeof row?.job_id !== 'string' || !MCP_ID.test(row.job_id)
    || !['queued', 'started', 'finished'].includes(row.event) || !Number.isSafeInteger(row.ts) || row.ts <= 0) return;
  const job = jobs.get(row.job_id) || { jobId: row.job_id };
  jobs.set(row.job_id, job);
  job.updatedAt = Math.max(job.updatedAt ?? 0, row.ts);
  if (typeof row.label === 'string' && row.label.trim()) job.label = row.label.trim().slice(0, 128);
  if (row.event === 'started') {
    job.startedAt = row.ts;
    job.ownerPid = row.pid;
    job.ownerStart = typeof row.pid_start === 'string' ? row.pid_start : null;
  }
  if (row.event === 'finished') {
    job.endedAt = row.ts;
    job.status = row.status;
    job.errorKind = typeof row.error_kind === 'string' && /^[a-z0-9_-]{1,64}$/i.test(row.error_kind) ? row.error_kind : null;
    if (typeof row.session_id === 'string' && MCP_ID.test(row.session_id)) job.threadId = row.session_id;
  }
}

function readMcpTail(file, stat, maxBytes, maxLines) {
  const text = readStateWindow(file, stat, maxBytes, 'tail');
  return text === null ? null : text.split('\n').slice(-maxLines).map(safeJsonParse);
}

function mcpThreadFromEvents(jobDir, previousThread) {
  const file = path.join(jobDir, 'events.jsonl');
  const stat = stateFileStat(file);
  if (!stat) return null;
  const text = readStateWindow(file, stat, 4096, 'head');
  if (text === null) return previousThread;
  if (!text) return null;
  try {
    const event = JSON.parse(text.split('\n', 1)[0]);
    return event?.type === 'thread.started' && typeof event.thread_id === 'string' && MCP_ID.test(event.thread_id)
      ? event.thread_id : null;
  } catch { return null; }
}

// ─── Utilities ─────────────────────────────────────────────

const MAX_HEAD_BYTES = 64 * 1024;
const MAX_METADATA_BYTES = 512 * 1024;
const MAX_METADATA_LINES = 24;
// PV-8 — a complete head is re-validated by its opening characters (its
// first record's timestamp), read from at most this many bytes.
const HEAD_GUARD_BYTES = 256;
const HEAD_GUARD_CHARS = 48;
const METADATA_BACKSCAN_CHUNK_BYTES = 64 * 1024;
const MAX_METADATA_BACKSCAN_BYTES = 32 * 1024 * 1024;
const ROLLOUT_CACHE_MAX = 1_024;
const UNRESOLVED_GIT_RETRY_MS = 30_000;
const TAIL_CHUNK_BYTES = 64 * 1024;
const MAX_TAIL_BYTES = 8 * 1024 * 1024;
const SUMMARY_SCAN_LINES = 50;
const TOKEN_USAGE_SCAN_LINES = 500;
// The user's last real prompt and the latest update_plan can sit well behind
// the 50-line summary window on a busy turn; scan deeper for just those two.
const PROMPT_PLAN_SCAN_LINES = 600;
// Codex injects these as user-role messages; none of them is a prompt.
const INJECTED_USER_PREFIXES = /^\s*(<environment_context>|<recommended_plugins>|<INSTRUCTIONS|<image name=|# AGENTS\.md instructions)/;
// `session_meta.source` of a run no person is attached to: `codex exec`
// (how MCP servers launch Codex) and `codex mcp-server`.
const HEADLESS_SOURCES = new Set(['exec', 'mcp']);
const GIT_EVENT_SCAN_LINES = 5000;
const MAX_CURRENT_TOOL_INPUT_CHARS = 500;
const MAX_ROLLOUT_DAY_DIRS = 8192;
const MAX_ROLLOUT_FILES = Math.max(
  1,
  Math.floor(Number(process.env.CLAUDEVILLE_CODEX_ROLLOUT_FILE_CAP || 100000) || 100000),
);
const MAX_WARM_ROLLOUT_DAY_DIRS = 4;
const ROLLOUT_DIR_MTIME_EPSILON_MS = 1;
const CODEX_TURN_CACHE_FIELD_MAP = Object.freeze({
  cacheRead: ['cached_input_tokens', 'cache_read_input_tokens', 'cacheReadInputTokens'],
  cacheCreate: ['cache_creation_input_tokens', 'cacheCreationInputTokens'],
});
const CODEX_TOTAL_CACHE_FIELD_MAP = Object.freeze({
  cacheRead: ['cached_input_tokens', 'cache_read_input_tokens', 'cacheReadInputTokens'],
  // Cumulative Codex token_count payloads have no cache-create field.
  cacheCreate: [],
});

const _rolloutFileBySessionId = new Map();
let _sessionNamesCache = null;
const _rolloutFolds = new Map();
const _earlyMetadataCache = new Map();
const _turnMetadataCache = new Map();
let _activeRolloutPaths = new Set();

function cachedRollout(cache, filePath) {
  const value = cache.get(filePath);
  if (value) {
    cache.delete(filePath);
    cache.set(filePath, value);
  }
  return value;
}

// Discovery returns newest first. Reserve space for this pass before any
// misses can displace hits later in the pass. When the whole budget is in
// use, older rollouts and detail requests can still read without admission.
function cacheRollout(cache, filePath, value) {
  cache.delete(filePath);
  if (_activeRolloutPaths.size === ROLLOUT_CACHE_MAX && !_activeRolloutPaths.has(filePath)) return;
  if (cache.size >= ROLLOUT_CACHE_MAX) {
    for (const oldest of cache.keys()) {
      if (!_activeRolloutPaths.has(oldest)) {
        cache.delete(oldest);
        break;
      }
    }
  }
  cache.set(filePath, value);
}

// The bounded historical index is revisited during reconciliation. Ordinary
// polling stats only warm files plus a small newest-day discovery frontier.
const _rolloutDiscoveryCache = {
  initialized: false,
  filesByPath: new Map(),
  dayDirMtimes: new Map(),
  warmFilePaths: new Set(),
  activeThreads: new Set(),
  reconcileRequested: true,
};
let _rolloutDiscoveryStats = {
  at: null,
  mode: null,
  activeThresholdMs: null,
  dayDirsScanned: 0,
  rolloutFilesScanned: 0,
  cachedFileStats: 0,
  resultCount: 0,
  capped: false,
  warning: null,
};

function readHeadText(filePath, maxBytes = MAX_METADATA_BYTES) {
  return readSharedHeadText(filePath, maxBytes);
}

registerTailProjection('codex', projectCodexTailEntry);

const readJsonLines = createJsonlReader({
  count: 50,
  headMaxBytes: MAX_HEAD_BYTES,
  tailChunkBytes: TAIL_CHUNK_BYTES,
  tailMaxBytes: MAX_TAIL_BYTES,
  source: 'codex',
});
function readJsonLineWindows(filePath, counts) {
  return readSharedJsonLineWindows(filePath, counts, {
    tailChunkBytes: TAIL_CHUNK_BYTES,
    tailMaxBytes: MAX_TAIL_BYTES,
    source: 'codex',
  });
}

function parseTimestampMs(value) {
  if (!value) return 0;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : 0;
}

function guardAt(fd, size) {
  const guard = Buffer.allocUnsafe(Math.min(256, size));
  return fs.readSync(fd, guard, 0, guard.length, size - guard.length) === guard.length ? guard : null;
}

function guardedGrowth(fd, cached, stat) {
  return cached?.guard && cached.dev === stat.dev && cached.ino === stat.ino
    && stat.size > cached.size && stat.mtimeMs >= cached.mtimeMs
    && guardAt(fd, cached.size)?.equals(cached.guard);
}

function readCodexSessionNames(rollouts) {
  const wanted = new Set();
  for (const { threadId, sessionId } of rollouts) {
    wanted.add(threadId);
    wanted.add(sessionId);
  }
  if (!wanted.size) {
    _sessionNamesCache = null;
    return new Map();
  }
  const signature = fileSignature(SESSION_INDEX_FILE);
  const previous = _sessionNamesCache && [...wanted].every(id => _sessionNamesCache.covered.has(id))
    ? _sessionNamesCache : null;
  if (previous && previous.covered.size > wanted.size) {
    for (const id of previous.names.keys()) {
      if (wanted.has(id)) continue;
      previous.names.delete(id);
      previous.seenAt.delete(id);
    }
    previous.covered = wanted;
  }
  if (previous?.signature === signature) return previous.names;
  _sessionNamesCache = null;
  if (signature === 'missing') return new Map();
  let fd;
  try {
    fd = fs.openSync(SESSION_INDEX_FILE, 'r');
    const stat = fs.fstatSync(fd);
    const append = previous?.complete && guardedGrowth(fd, previous, stat);
    const start = append ? previous.size : 0;
    const bytes = Buffer.allocUnsafe(stat.size - start);
    if (fs.readSync(fd, bytes, 0, bytes.length, start) !== bytes.length) return new Map();
    const covered = append ? previous.covered : wanted;
    const names = append ? previous.names : new Map();
    const seenAt = append ? previous.seenAt : new Map();
    const lines = bytes.toString('utf8').split('\n');
    for (const entry of parseJsonLines(lines, { source: 'codex', file: SESSION_INDEX_FILE })) {
      const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
      const name = typeof entry?.thread_name === 'string' ? entry.thread_name.trim() : '';
      if (!id || !name || !covered.has(id)) continue;
      const updatedAt = parseTimestampMs(entry.updated_at);
      const prior = seenAt.get(id) || 0;
      if (names.has(id) && updatedAt && prior && updatedAt < prior) continue;
      names.set(id, name);
      seenAt.set(id, updatedAt || Date.now());
    }
    if (signature === fileSignature(SESSION_INDEX_FILE)) {
      _sessionNamesCache = {
        signature, names, seenAt, covered, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs,
        guard: guardAt(fd, stat.size), complete: bytes.at(-1) === 10,
      };
    }
    return names;
  } catch { return new Map(); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

// ─── Rollout parsing ──────────────────────────────────────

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

function permissionModeFromApprovalPolicy(value) {
  if (typeof value !== 'string') return null;
  const policy = value.trim().toLowerCase().replace(/_/g, '-');
  return policy === 'full-auto' || policy === 'never-ask' || policy === 'never'
    ? 'bypassPermissions'
    : null;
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

function cacheTurnMetadata(filePath, metadata, identity) {
  cacheRollout(_turnMetadataCache, filePath, { ...identity, metadata });
  return metadata;
}

/**
 * Spawned Codex rollouts can place the child's first turn_context after a
 * large forked-parent transcript. The latest turn owns model and effort;
 * cache by file identity and scan only appended bytes on subsequent polls.
 */
function readLatestTurnMetadata(filePath) {
  const cached = cachedRollout(_turnMetadataCache, filePath);
  const identity = earlyMetadataIdentity(filePath);
  if (!identity) return null;
  if (sameEarlyMetadataIdentity(cached, identity)) return cached.metadata;
  let appended = false;

  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!sameEarlyMetadataIdentity(identity, stat)) return null;
    appended = guardedGrowth(fd, cached, stat);
    identity.guard = guardAt(fd, stat.size);
    let position = stat.size;
    // Include the old final chunk so a formerly partial JSONL record can finish.
    const scanStart = appended ? Math.max(0, cached.size - METADATA_BACKSCAN_CHUNK_BYTES) : 0;
    let bytesScanned = 0;
    const carry = [];
    while (position > scanStart && bytesScanned < MAX_METADATA_BACKSCAN_BYTES) {
      const length = Math.min(METADATA_BACKSCAN_CHUNK_BYTES, position - scanStart, MAX_METADATA_BACKSCAN_BYTES - bytesScanned);
      position -= length;
      const buffer = Buffer.allocUnsafe(length);
      if (fs.readSync(fd, buffer, 0, length, position) !== length) return cached?.metadata ?? null;
      bytesScanned += length;

      // Decode each row once, only after joining its raw UTF-8 fragments.
      let end = length;
      while (end > 0) {
        const nl = buffer.lastIndexOf(10, end - 1);
        if (nl < 0 && position > 0) {
          carry.push(buffer.subarray(0, end));
          break;
        }
        const line = joinReversedCarryLine(buffer.subarray(nl + 1, end), carry);
        carry.length = 0;
        const metadata = parseTurnMetadataLine(line.toString('utf8'));
        if (metadata) return cacheTurnMetadata(filePath, metadata, identity);
        end = nl;
      }
    }
  } catch { // Retry unreadable or concurrently rotated rollouts on the next poll.
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }

  return cacheTurnMetadata(filePath, appended ? cached.metadata : null, identity);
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
  if (!detail.permissionMode && metadata.permissionMode) detail.permissionMode = metadata.permissionMode;
}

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

function earlyMetadataIdentity(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino || 0,
      dev: stat.dev || 0,
    };
  } catch {
    return null;
  }
}

function sameEarlyMetadataIdentity(cached, identity) {
  return cached
    && !cached.dirty
    && cached.size === identity.size
    && cached.mtimeMs === identity.mtimeMs
    && cached.ctimeMs === identity.ctimeMs
    && cached.dev === identity.dev
    && cached.ino === identity.ino;
}

function cacheEarlyMetadata(filePath, identity, metadata, boundary = undefined, head = undefined) {
  const previous = _earlyMetadataCache.get(filePath);
  const retainedBoundary = boundary === undefined ? previous?.boundary || null : boundary;
  const retainedHead = head === undefined ? previous?.head || null : head;
  cacheRollout(_earlyMetadataCache, filePath, { ...identity, metadata, boundary: retainedBoundary, head: retainedHead });
  return metadata;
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

// A turn that died on a provider error also ends in `task_complete`, with
// `error: { message, codex_error_info }`. The info is a name, or an object
// keyed by that name for errors that carry an HTTP status.
function codexTurnError(payload, at) {
  if (!payload.error) return null;
  const info = payload.error.codex_error_info;
  const kind = info && typeof info === 'object' ? Object.keys(info)[0] : info;
  const status = info?.[kind]?.http_status_code;
  return {
    kind: typeof kind === 'string' && kind ? kind.slice(0, 64) : 'api_error',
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

function cachedRolloutBoundary(filePath) {
  return cachedRollout(_earlyMetadataCache, filePath)?.boundary || null;
}

function rememberRolloutBoundary(filePath, entries) {
  const cached = cachedRollout(_earlyMetadataCache, filePath);
  if (!cached) return foldRolloutBoundary(entries);
  const boundary = foldRolloutBoundary(entries, cached.boundary || null);
  cacheEarlyMetadata(filePath, cached, cached.metadata, boundary);
  return boundary;
}

// PV-10 / PV-6 — the current turn, read from the file itself: cold, a
// back-scan to the newest `task_started` (as `readLatestTurnMetadata` does);
// warm, a fold of only the appended bytes. Both give the same state, so a
// restart never reads a long turn as done. It also carries a question the
// model asked without blocking (`request_user_input_async` answers
// `{accepted}` at once and the model keeps working): open until a user
// message (a `<send_user_message_question_reply` or any other) or the
// turn's end, however far behind the tail window the call is.
const ASYNC_QUESTION_TOOLS = new Set(['request_user_input_async', 'functions.request_user_input_async']);
const _turnTrackerCache = new Map();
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

function joinReversedCarryLine(prefix, carryParts) {
  if (carryParts.length === 0) return prefix;
  const parts = new Array(carryParts.length + 1);
  parts[0] = prefix;
  for (let i = 0; i < carryParts.length; i++) {
    parts[i + 1] = carryParts[carryParts.length - 1 - i];
  }
  return Buffer.concat(parts);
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

function clearTurnTrackerCache() {
  _turnTrackerCache.clear();
}

function readTurnTracker(filePath) {
  const initialIdentity = earlyMetadataIdentity(filePath);
  if (!initialIdentity) {
    _turnTrackerCache.delete(filePath);
    return null;
  }
  const cached = cachedRollout(_turnTrackerCache, filePath);
  if (sameEarlyMetadataIdentity(cached, initialIdentity)) return cached.state;

  let fd = null;
  let identity = initialIdentity;
  let state = { boundary: null, question: null };
  let scannedTo = 0;
  try {
    fd = fs.openSync(filePath, 'r');
    const fstat = fs.fstatSync(fd);
    identity = {
      size: fstat.size,
      mtimeMs: fstat.mtimeMs,
      ctimeMs: fstat.ctimeMs,
      ino: fstat.ino || 0,
      dev: fstat.dev || 0,
    };
    if (sameEarlyMetadataIdentity(cached, identity)) return cached.state;
    const appended = guardedGrowth(fd, cached, identity)
      && identity.size - cached.scannedTo <= MAX_METADATA_BACKSCAN_BYTES;
    identity.guard = guardAt(fd, identity.size);

    if (appended) {
      const length = identity.size - cached.scannedTo;
      const buffer = Buffer.allocUnsafe(length);
      const bytesRead = fs.readSync(fd, buffer, 0, length, cached.scannedTo);
      if (bytesRead !== length) return cached.state;
      const lastNewline = buffer.lastIndexOf(10);
      state = cached.state;
      scannedTo = cached.scannedTo;
      if (lastNewline >= 0) {
        state = foldTurnTrackerLines(state, buffer.toString('utf-8', 0, lastNewline + 1));
        scannedTo += lastNewline + 1;
      }
    } else {
      // Single-pass backward scan on raw bytes: 0x0A never appears inside a
      // multi-byte UTF-8 sequence, so carrying raw slices preserves split
      // UTF-8 characters across 64 KiB boundaries without O(N^2) re-decoding.
      let position = identity.size;
      let bytesScanned = 0;
      let seenNewline = false;
      let foundTaskStarted = false;
      const carryParts = [];
      const relevantEntries = [];

      const consumeCompleteLine = (lineBuf) => {
        const entry = parseTurnTrackerEntry(lineBuf);
        if (!entry) return false;
        relevantEntries.push(entry);
        return isTaskStartedEntry(entry);
      };

      while (position > 0 && bytesScanned < MAX_METADATA_BACKSCAN_BYTES && !foundTaskStarted) {
        const bytesToRead = Math.min(METADATA_BACKSCAN_CHUNK_BYTES, position, MAX_METADATA_BACKSCAN_BYTES - bytesScanned);
        position -= bytesToRead;
        const buffer = Buffer.allocUnsafe(bytesToRead);
        const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, position);
        if (bytesRead !== bytesToRead) {
          // Concurrent truncate/rotation shrank the file mid-scan; retry cleanly next poll.
          return cached?.state ?? null;
        }
        bytesScanned += bytesRead;
        const chunk = buffer.subarray(0, bytesRead);
        let end = bytesRead;

        if (!seenNewline) {
          const lastNl = chunk.lastIndexOf(10, end - 1);
          if (lastNl < 0) continue;
          seenNewline = true;
          scannedTo = position + lastNl + 1;
          end = lastNl;
        }

        while (end > 0) {
          const nl = chunk.lastIndexOf(10, end - 1);
          if (nl >= 0) {
            const lineBuf = joinReversedCarryLine(chunk.subarray(nl + 1, end), carryParts);
            carryParts.length = 0;
            if (consumeCompleteLine(lineBuf)) {
              foundTaskStarted = true;
              break;
            }
            end = nl;
          } else {
            if (position === 0) {
              const lineBuf = joinReversedCarryLine(chunk.subarray(0, end), carryParts);
              carryParts.length = 0;
              if (consumeCompleteLine(lineBuf)) {
                foundTaskStarted = true;
              }
            } else {
              carryParts.push(chunk.subarray(0, end));
            }
            break;
          }
        }
      }

      if (seenNewline) {
        for (let i = relevantEntries.length - 1; i >= 0; i--) {
          state = foldTurnTracker(state, relevantEntries[i]);
        }
      }
    }
  } catch {
    return cached?.state ?? null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  cacheRollout(_turnTrackerCache, filePath, { ...identity, scannedTo, state });
  return state;
}

function readEarlyMetadata(filePath) {
  const identity = earlyMetadataIdentity(filePath);
  if (!identity) {
    _earlyMetadataCache.delete(filePath);
    return null;
  }

  const cached = cachedRollout(_earlyMetadataCache, filePath);
  if (sameEarlyMetadataIdentity(cached, identity)) return cached.metadata;
  // PV-8 — a rollout's head never changes once written: `session_meta` and
  // the opening turn context sit in its first lines. A complete head (all
  // MAX_METADATA_LINES lines, or the whole 512 KB window) is reused for the
  // same file while it only grows, re-reading just its first bytes to catch
  // an in-place rewrite, instead of the 512 KB head on every append.
  const head = cached?.head;
  if (
    head
    && head.dev === identity.dev
    && head.ino === identity.ino
    && identity.size > cached.size && identity.mtimeMs >= cached.mtimeMs
    && identity.size >= head.size
    && readHeadText(filePath, HEAD_GUARD_BYTES).startsWith(head.guard)
  ) {
    return cacheEarlyMetadata(filePath, identity, cached.metadata, cached.boundary || null);
  }

  const headText = readHeadText(filePath);
  if (!headText && identity.size > 0) return null;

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
  const completeHead = headLines.length > MAX_METADATA_LINES || identity.size >= MAX_METADATA_BYTES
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

  return cacheEarlyMetadata(filePath, identity, metadata, boundary, completeHead);
}

function parseEarlyMetadata(filePath, detail) {
  const metadata = readEarlyMetadata(filePath);
  applySessionMetadata(detail, metadata);
  applyTurnMetadata(detail, metadata);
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

/**
 * Extract session metadata/tools/messages from Codex rollout JSONL
 * Actual format: all data is inside entry.payload
 */
function createActiveRolloutScanContext(filePath) {
  const windows = readJsonLineWindows(filePath, [
    SUMMARY_SCAN_LINES,
    PROMPT_PLAN_SCAN_LINES,
    TOKEN_USAGE_SCAN_LINES,
    GIT_EVENT_SCAN_LINES,
  ]);
  return {
    promptEntries: windows.get(PROMPT_PLAN_SCAN_LINES) || [],
    summaryEntries: windows.get(SUMMARY_SCAN_LINES) || [],
    tokenEntries: windows.get(TOKEN_USAGE_SCAN_LINES) || [],
    gitEntries: windows.get(GIT_EVENT_SCAN_LINES) || [],
  };
}

// A newly initialized checkout can resolve an event before its next retry.
// Probe once per directory per pass, without walking refs or rereading logs.
function gitMarker(dir, markers) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return null;
  if (!markers.has(dir)) markers.set(dir, fileSignature(path.join(dir, '.git')));
  return markers.get(dir);
}

// Keep only the reduced values, never another copy of the 5,000-line
// window. Dialogue expires with time and a git scan can resolve a pending
// repository or freeze new fields without changing the rollout.
function activeRolloutFold(filePath, fullSessionId, gitMarkers) {
  const key = fileSignature(filePath);
  const cached = cachedRollout(_rolloutFolds, filePath);
  const retryGit = cached?.retryAt && (Date.now() >= cached.retryAt
    || cached.markers.some(([dir, marker]) => gitMarker(dir, gitMarkers) !== marker));
  if (cached?.key === key && !retryGit && cached.frozen.every(([id, ref]) => frozenGitEventFields(id) === ref)) {
    const usage = cachedRollout(_usageCache, filePath);
    if (usage && (usage.pending || usage.value !== cached.tokenUsage)) {
      cached.tokenUsage = getTokenUsage(filePath);
      cached.estimatedCost = modelCost(cached.tokenUsage, inferCodexModel(cached.detail));
    }
    return cached;
  }
  const context = createActiveRolloutScanContext(filePath);
  const detail = parseRollout(filePath, context);
  const gitEvents = getGitEvents(filePath, {
    provider: 'codex', sessionId: fullSessionId, project: detail.project || null,
  }, context.gitEntries);
  const tokenUsage = getTokenUsage(filePath, context.gitEntries, key);
  const fold = {
    key, detail, gitEvents,
    frozen: gitEvents.map(event => [event.id, frozenGitEventFields(event.id)]),
    tokenUsage, estimatedCost: modelCost(tokenUsage, inferCodexModel(detail)),
    limits: context.tokenEntries.filter(entry => entry?.payload?.type === 'token_count' && entry.payload.rate_limits)
      .map(entry => ({ timestamp: entry.timestamp, payload: { type: 'token_count', rate_limits: entry.payload.rate_limits } })),
  };
  _rolloutFolds.delete(filePath);
  if (key !== 'missing' && !sessionFileReadFailed(filePath) && key === fileSignature(filePath)) {
    const unresolved = gitEvents.filter(event => event.unresolved);
    if (unresolved.length) {
      const dirs = new Set(unresolved.map(event => event.cwd || detail.project).filter(Boolean));
      if (detail.project) dirs.add(detail.project);
      fold.retryAt = Date.now() + UNRESOLVED_GIT_RETRY_MS;
      fold.markers = Array.from(dirs, dir => [dir, gitMarker(dir, gitMarkers)]);
    }
    cacheRollout(_rolloutFolds, filePath, fold);
  }
  return fold;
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
function backfillPromptAndPlan(filePath, detail, coveredCount, foundPlan, window) {
  if (detail.lastPrompt && foundPlan) return;
  const entries = window || readJsonLines(filePath, { from: 'end', count: PROMPT_PLAN_SCAN_LINES });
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


function parseRollout(filePath, scanContext = null) {
  const detail = {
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
    lastTool: null,
    lastToolInput: null,
    lastMessage: null,
  };
  detail.lastPrompt = null;
  detail.todos = [];
  detail.gitBranch = null;

  parseEarlyMetadata(filePath, detail);

  applyTurnMetadata(detail, readLatestTurnMetadata(filePath), true);

  // Read recent tools/messages from the end of the file
  const entries = scanContext?.summaryEntries
    || readJsonLines(filePath, { from: 'end', count: SUMMARY_SCAN_LINES });
  const candidates = [];
  const candidateCounts = { plan: 0, thinking: 0, assistant: 0 };
  const lastResults = [];
  const sessionId = rolloutSessionId(path.basename(filePath));
  let tailPermissionMode = null;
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
      if (!tailPermissionMode && metadata.permissionMode) tailPermissionMode = metadata.permissionMode;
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

  backfillPromptAndPlan(filePath, detail, entries.length, foundPlan, scanContext?.promptEntries);
  if (tailPermissionMode) detail.permissionMode = tailPermissionMode;
  // The file's own newest boundary seeds the window (PV-10); the window's
  // records re-apply on top of it unchanged.
  const tracker = readTurnTracker(filePath);
  const priorBoundary = tracker ? tracker.boundary : cachedRolloutBoundary(filePath);
  const calls = scanContext?.gitEntries || readJsonLines(filePath, { from: 'end', count: GIT_EVENT_SCAN_LINES });
  Object.assign(detail, deriveCodexTurnState(calls, Date.now(), priorBoundary, detail.permissionMode));
  rememberRolloutBoundary(filePath, entries);
  // PV-6 — an open question keeps the agent working, and waiting on you.
  detail.openQuestion = null;
  if (tracker?.question && detail.turnState !== 'awaiting_input') {
    detail.openQuestion = { since: tracker.question.since, count: tracker.question.count };
    detail.waitReason = WaitReason.QUESTION;
    detail.awaitingSince = tracker.question.since;
  }
  detail.signalSource = 'transcript';
  detail.workingSet = buildWorkingSet(fileChangesNewestFirst(entries, detail.project), {
    newestFirst: true,
    project: detail.project,
    filesystem: 'native',
    home: path.dirname(CODEX_DIR),
  });
  detail.lastResults = lastResults;
  detail.dialogueCandidates = candidates;

  return detail;
}


// Codex states its turn boundaries outright: `task_started` opens a turn and
// `task_complete` closes it, while tool calls pair by `call_id`. The summary
// tail is folded over the cached last boundary, so it costs no extra read.
function deriveCodexTurnState(
  entries,
  now = Date.now(),
  priorBoundary = null,
  permissionMode = null,
) {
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

  const pending = [...pendingCalls.values()].find(call => classifyPendingTool(call).blocked)
    || pendingCalls.values().next().value;
  const pendingTool = pending?.tool || null;
  const pendingSince = pending?.since || null;
  if (!sawTurnBoundary && !pendingTool) {
    return { ...deriveTurnState({ known: false }, now), turnStartedAt: null, lastTurnDurationMs: null, apiError: null };
  }

  return {
    ...deriveTurnState({
      turnEnded,
      turnEndedAt,
      pendingTool,
      pendingSince,
      permissionMode,
    }, now),
    turnStartedAt,
    lastTurnDurationMs,
    apiError: pendingTool ? null : apiError,
  };
}

/**
 * Extract tool history from Codex rollouts
 */
function getToolHistory(filePath, maxItems = 15) {
  const tools = [];
  try {
    const entries = readJsonLines(filePath, { from: 'end', count: 100 });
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
  } catch { /* ignore */ }
  return tools.slice(-maxItems);
}

/**
 * Extract recent messages from Codex rollouts
 */
function getRecentMessages(filePath, maxItems = 5) {
  const messages = [];
  try {
    const entries = readJsonLines(filePath, { from: 'end', count: 60 });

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
  } catch { /* ignore */ }
  return messages.slice(-maxItems);
}

function readUsageNumber(usage, keys) {
  for (const key of keys) {
    const value = usage?.[key];
    if (Number.isFinite(Number(value))) return Number(value);
  }
  return 0;
}

// Thread totals include compaction requests omitted from token_count. The
// latter still owns the context window, which is not cumulative spend.
const _usageCache = new Map();
const USAGE_FIELDS = ['totalInput', 'totalOutput', 'cacheRead', 'cacheCreate', 'reasoningTokens'];

function usageTotals(usage, fields = CODEX_TURN_CACHE_FIELD_MAP) {
  const { cacheRead, cacheCreate } = normalizeCacheTokens(usage, fields);
  const input = readUsageNumber(usage, ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens', 'total_input_tokens']);
  return {
    totalInput: Math.max(0, input - cacheRead),
    totalOutput: readUsageNumber(usage, ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens', 'total_output_tokens']),
    cacheRead, cacheCreate,
    reasoningTokens: readUsageNumber(usage, ['reasoning_output_tokens', 'reasoningOutputTokens', 'reasoning_tokens']),
  };
}

function addUsage(total, usage) {
  for (const field of USAGE_FIELDS) total[field] += usage[field];
}

function foldUsage(state, entry) {
  const payload = entry?.payload;
  if (payload?.type === 'token_count' && payload.info?.total_token_usage) {
    const info = payload.info;
    state.count++;
    state.total = usageTotals(info.total_token_usage, CODEX_TOTAL_CACHE_FIELD_MAP);
    const last = readUsageNumber(info.last_token_usage, ['total_tokens', 'totalTokens', 'input_tokens', 'inputTokens']);
    state.max = info.model_context_window || 0;
    state.context = state.max ? Math.min(last, state.max) : last;
    return;
  }
  if ((entry?.type === 'token_usage_record' || payload?.type === 'token_usage_record') && payload?.thread_token_usage) {
    const total = usageTotals(payload.thread_token_usage, CODEX_TOTAL_CACHE_FIELD_MAP);
    const model = typeof payload.model === 'string' && payload.model.trim().slice(0, 128);
    if (model && (state.models.has(model) || state.models.size < 64)) {
      const usage = payload.usage ? usageTotals(payload.usage) : { ...total };
      if (!payload.usage && state.thread) {
        for (const field of USAGE_FIELDS) usage[field] = Math.max(0, usage[field] - state.thread[field]);
      }
      if (!state.models.has(model)) state.models.set(model, usageTotals());
      addUsage(state.models.get(model), usage);
    }
    state.thread = total;
    state.requests++;
    return;
  }
  const raw = payload?.usage || entry?.usage;
  if (!raw) return;
  const usage = usageTotals(raw);
  addUsage(state.fallback, usage);
  state.fallbackCount++;
  state.lastInput = usage.totalInput + usage.cacheRead + usage.cacheCreate;
}

function emptyUsageState() {
  return { fallback: usageTotals(), fallbackCount: 0, count: 0, requests: 0, models: new Map() };
}

function usageView(state, pending = false) {
  const observed = state.requests || state.count || state.fallbackCount;
  return {
    availability: observed ? (pending ? 'partial' : 'observed') : 'unavailable',
    ...(state.thread || state.total || state.fallback),
    contextWindow: state.context ?? state.lastInput ?? 0,
    contextWindowMax: state.max || 0,
    turnCount: observed,
    reasoningInOutput: true,
    ...(state.models.size ? { byModel: Object.fromEntries(state.models) } : {}),
  };
}

// Long rollouts need older rows for counts and model attribution. Consume at
// most one byte window per poll, then only guarded appends. Until caught up,
// use the shared tail's cumulative reading and mark the breakdown partial.
function scanUsage(fd, start, size, state, skipping) {
  const bytes = Buffer.allocUnsafe(Math.min(MAX_TAIL_BYTES, size - start));
  if (fs.readSync(fd, bytes, 0, bytes.length, start) !== bytes.length) throw new Error('Short rollout read');
  const pending = start + bytes.length < size;
  const end = pending ? bytes.lastIndexOf(10) + 1 : bytes.length;
  let offset = skipping ? bytes.indexOf(10) + 1 : 0;
  if (skipping && !offset) offset = end;
  while (offset < end) {
    const nl = bytes.indexOf(10, offset);
    const line = bytes.subarray(offset, nl < 0 ? end : nl);
    if (line.includes('"token_count"') || line.includes('"usage"') || line.includes('"token_usage_record"')) {
      foldUsage(state, safeJsonParse(line.toString('utf8')));
    }
    if (nl < 0) break;
    offset = nl + 1;
  }
  return { size: start + (end || bytes.length), skipping: pending && !end, pending };
}

function getTokenUsage(filePath, entries = null, tailKey = null) {
  const cached = cachedRollout(_usageCache, filePath);
  const identity = earlyMetadataIdentity(filePath);
  if (identity && sameEarlyMetadataIdentity(cached, identity)) return cached.value;
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!identity || !sameEarlyMetadataIdentity(identity, stat) || !stat.isFile()) throw new Error('Rollout changed');
    // Never checkpoint newer EOF against rows from an older tail snapshot.
    if (entries && tailKey !== statCacheKey(filePath, stat)) entries = null;
    const append = (cached?.pending || cached?.guard?.at(-1) === 10) && guardedGrowth(fd, cached, stat);
    const state = append ? structuredClone(cached.state) : emptyUsageState();
    if (!append && entries?.[0]?.type === 'session_meta' && entries.length < GIT_EVENT_SCAN_LINES && stat.size <= MAX_TAIL_BYTES) {
      for (const entry of entries) foldUsage(state, entry);
    } else {
      Object.assign(identity, scanUsage(fd, append ? cached.size : 0, stat.size, state, append && cached.skipping));
    }
    identity.guard = guardAt(fd, identity.size);
    let view = state;
    if (identity.pending) {
      view = emptyUsageState();
      const tail = entries || readJsonLines(filePath, { from: 'end', count: GIT_EVENT_SCAN_LINES });
      for (const entry of tail) foldUsage(view, entry);
    }
    const value = usageView(view, identity.pending);
    // The tail knows cumulative tokens, but pricing them all at the current
    // model would book the later attribution correction as new daily spend.
    // Keep the counters as a baseline and withhold pricing until caught up.
    if (identity.pending && (state.thread || view.thread)) {
      value.provisional = true;
      value.availability = 'unavailable';
    }
    cacheRollout(_usageCache, filePath, { ...identity, state, value });
    return value;
  } catch (error) {
    noteReadFailure(error, filePath);
    return cached?.value || usageView(emptyUsageState());
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

function modelCost(usage, model) {
  if (!usage.byModel || usage.availability !== 'observed') return null;
  const remaining = { ...usage };
  let usd = 0;
  for (const [name, part] of Object.entries(usage.byModel)) {
    for (const field of USAGE_FIELDS) {
      remaining[field] -= part[field];
      if (remaining[field] < 0) return null;
    }
    const estimate = estimateCost({ ...part, reasoningInOutput: true }, name, 'codex');
    if (estimate.usd == null) return null;
    usd += estimate.usd;
  }
  // Old records before a format change may carry no model.
  const rest = estimateCost(remaining, model, 'codex');
  return rest.usd == null ? null : usd + rest.usd;
}

// PV-14 — the context window each model last reported (gpt-6-astra
// 258,400; gpt-6.1-sol 475,000, against the registry's 1.05M). A rollout
// reports none before its first `token_count`, so it borrows its model's.
const _observedContextWindows = new Map();

function withObservedContextWindow(tokenUsage, model) {
  if (!tokenUsage || !model) return tokenUsage;
  if (tokenUsage.contextWindowMax > 0) {
    _observedContextWindows.set(model, tokenUsage.contextWindowMax);
    return tokenUsage;
  }
  const observed = _observedContextWindows.get(model);
  return observed ? { ...tokenUsage, contextWindowMax: observed } : tokenUsage;
}

// PV-14 on the detail path: before a rollout's first `token_count` it
// borrows its model's observed window, the model its head names (nothing
// has run yet to change it). It never records one: the head names the
// opening model, which a mid-session switch may no longer be.
function withBorrowedContextWindow(tokenUsage, filePath) {
  if (!tokenUsage || tokenUsage.contextWindowMax > 0) return tokenUsage;
  const model = inferCodexModel(readEarlyMetadata(filePath) || {});
  const observed = model ? _observedContextWindows.get(model) : null;
  return observed ? { ...tokenUsage, contextWindowMax: observed } : tokenUsage;
}

// SV-6 / PV-7 — the account's Codex quota as each `token_count` reports it:
// `rate_limits.primary`/`secondary` windows, `credits`, and
// `rate_limit_reached_type`. The newest observation feeds `/api/usage.codex`.
// Balance comparisons stay within a private account and limit.
const MAX_RATE_LIMIT_ACCOUNTS = 16;
const MAX_RATE_LIMITS_PER_ACCOUNT = 16;
const _rateLimitsByAccount = new Map();
// Read a bounded set of recent tails at boot, including older rollouts that
// may hold the previous reading or the only reading when no session is live.
const RATE_LIMIT_SEED_FILES = 8;
let _rateLimitSeeded = false;

function rateLimitWindow(window) {
  if (!window || typeof window !== 'object') return null;
  const usedPercent = Number(window.used_percent);
  if (window.used_percent === null || !Number.isFinite(usedPercent)) return null;
  const windowMinutes = Number(window.window_minutes);
  const resetsAt = Number(window.resets_at);
  return {
    usedPercent: Math.max(0, usedPercent),
    windowMinutes: Number.isFinite(windowMinutes) && windowMinutes > 0 ? windowMinutes : null,
    // Codex writes `resets_at` in epoch seconds.
    resetsAt: Number.isFinite(resetsAt) && resetsAt > 0 ? Math.round(resetsAt * 1000) : null,
  };
}

function rateLimitCredits(credits) {
  if (!credits || typeof credits !== 'object') return null;
  // `balance` is a decimal string ("2510.3272622500").
  const raw = credits.balance;
  const balance = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN;
  return {
    balance: Number.isFinite(balance) ? balance : null,
    hasCredits: typeof credits.has_credits === 'boolean' ? credits.has_credits : null,
    unlimited: typeof credits.unlimited === 'boolean' ? credits.unlimited : null,
  };
}

function creditBalanceDecimal(raw, balance) {
  if (balance === 0) return { units: 0n, exponent: 0 };
  const decimal = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;
  const [, sign, whole, fraction = '', exponent = '0'] = decimal.exec(String(raw).trim()) || decimal.exec(String(balance));
  return { units: BigInt(`${sign}${whole}${fraction}`), exponent: Number(exponent) - fraction.length };
}

function creditBalanceDifference(current, previous) {
  const exponent = Math.min(current.exponent, previous.exponent);
  const scale = reading => reading.units * 10n ** BigInt(reading.exponent - exponent);
  return { units: scale(current) - scale(previous), exponent };
}

function noteCreditReading(byLimit, limitId, { observedAt, credits, rawBalance }) {
  const balance = credits?.unlimited === true ? null : credits?.balance;
  if (balance == null && credits?.unlimited !== true) return;
  const readings = byLimit.get(limitId) || [];
  if (readings.length === 2 && observedAt < readings[1].observedAt) return;
  const decimal = balance === null ? null : creditBalanceDecimal(rawBalance, balance);
  const sameTime = readings.find(reading => reading.observedAt === observedAt);
  if (sameTime) {
    // A conflicting timestamp or unlimited reading breaks the comparison.
    if (!decimal || (sameTime.decimal && creditBalanceDifference(decimal, sameTime.decimal).units !== 0n)) {
      sameTime.decimal = null;
    }
    return;
  }
  readings.push({ observedAt, balance, decimal });
  readings.sort((a, b) => b.observedAt - a.observedAt);
  readings.length = Math.min(readings.length, 2);
  byLimit.delete(limitId);
  byLimit.set(limitId, readings);
  if (byLimit.size > MAX_RATE_LIMITS_PER_ACCOUNT) byLimit.delete(byLimit.keys().next().value);
}

function noteCodexRateLimits(accountId, entries) {
  const key = typeof accountId === 'string' ? accountId.trim() : '';
  const account = _rateLimitsByAccount.get(key) || { latest: null, limitId: null, byLimit: new Map() };
  const previous = account.latest;
  for (const entry of entries) {
    const payload = entry?.payload;
    if (payload?.type !== 'token_count') continue;
    const limits = payload.rate_limits;
    if (!limits || typeof limits !== 'object') continue;
    const observedAt = parseTimestampMs(entry.timestamp);
    if (!observedAt) continue;
    const limitId = typeof limits.limit_id === 'string' ? limits.limit_id.trim() : '';
    const credits = rateLimitCredits(limits.credits);
    if (key && limitId) noteCreditReading(account.byLimit, limitId, { observedAt, credits, rawBalance: limits.credits?.balance });
    if ((previous && observedAt <= previous.observedAt) || (account.latest && observedAt < account.latest.observedAt)) continue;
    const reached = limits.rate_limit_reached_type;
    account.limitId = limitId;
    account.latest = {
      observedAt,
      primary: rateLimitWindow(limits.primary),
      secondary: rateLimitWindow(limits.secondary),
      credits,
      reached: reached !== null && reached !== undefined && reached !== false && reached !== '',
    };
  }
  if (account.latest === previous) return;
  _rateLimitsByAccount.delete(key);
  _rateLimitsByAccount.set(key, account);
  if (_rateLimitsByAccount.size > MAX_RATE_LIMIT_ACCOUNTS) {
    _rateLimitsByAccount.delete(_rateLimitsByAccount.keys().next().value);
  }
}

function seedCodexRateLimits(parsedRollouts) {
  if (_rateLimitSeeded) return;
  _rateLimitSeeded = true;
  const scanned = new Set(parsedRollouts.map(({ filePath }) => filePath));
  const newest = Array.from(_rolloutDiscoveryCache.filesByPath, ([filePath, cached]) => ({ filePath, mtime: cached.mtime || 0 }))
    .sort((left, right) => right.mtime - left.mtime)
    .slice(0, RATE_LIMIT_SEED_FILES);
  for (const { filePath } of newest) {
    if (scanned.has(filePath)) continue;
    noteCodexRateLimits(
      readEarlyMetadata(filePath)?.accountId || null,
      readJsonLines(filePath, { from: 'end', count: TOKEN_USAGE_SCAN_LINES }) || [],
    );
  }
}

function latestCodexRateLimits() {
  let latest = null;
  for (const account of _rateLimitsByAccount.values()) {
    if (!latest || account.latest.observedAt > latest.latest.observedAt) latest = account;
  }
  if (!latest) return null;
  const observation = latest.latest;
  const [current, previous] = latest.byLimit.get(latest.limitId) || [];
  if (current?.observedAt !== observation.observedAt || !current.decimal
    || current.balance !== observation.credits?.balance || !previous?.decimal) return observation;
  // Subtract at the source precision before converting the result to a wire number.
  const { units, exponent } = creditBalanceDifference(current.decimal, previous.decimal);
  return {
    ...observation,
    creditChange: { delta: Number(`${units}e${exponent}`), intervalMs: current.observedAt - previous.observedAt },
  };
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

// `rollout-<id>.jsonl` names the session; the public id prefixes it. Both the
// list build and the result records below derive from this one place so a
// result id keeps naming the session that produced it.
function rolloutSessionId(fileName) {
  return `codex-${String(fileName || '').replace('rollout-', '').replace('.jsonl', '')}`;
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

function mayHaveGitOutput(command) {
  // Legacy completions can carry only a call id. The command is on another row.
  return !command || /git|gh/.test(command.replace(/["'\\]/g, ''));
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

function boundedOutput(parts) {
  const output = parts.filter((part) => typeof part === 'string' && part).join('\n');
  return output.length > 64 * 1024 ? output.slice(-64 * 1024) : output;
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

function getGitEvents(filePath, context, entries = null) {
  const events = [];
  try {
    entries = entries || readJsonLines(filePath, { from: 'end', count: GIT_EVENT_SCAN_LINES });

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

/**
 * Scan rollout files by file mtime, not date-directory recency.
 * Long-running sessions keep appending to their original day folder.
 */
function readSortedChildDirs(parentDir, counters) {
  try {
    return fs.readdirSync(parentDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name)
      .sort()
      .reverse();
  } catch (error) {
    noteReadFailure(error, parentDir === SESSIONS_DIR ? null : parentDir);
    if (error.code !== 'ENOENT') counters.retry = true;
    return [];
  }
}

function readRolloutFileNames(dayDir) {
  try {
    return fs.readdirSync(dayDir)
      .filter(f => f.startsWith('rollout-') && f.endsWith('.jsonl'))
      .sort()
      .reverse();
  } catch (error) {
    noteReadFailure(error, dayDir);
    return null;
  }
}

function statMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch (error) {
    noteReadFailure(error, filePath);
    return error.code === 'ENOENT' ? null : undefined;
  }
}

function rememberRolloutFile(filePath, fileName, mtime, dayDir) {
  _rolloutDiscoveryCache.filesByPath.set(filePath, { fileName, mtime, dayDir });
}

function pruneRolloutDiscoveryCache({ validateDayDirs = false } = {}) {
  if (validateDayDirs) {
    const missingDayDirs = new Set();
    for (const dayDir of _rolloutDiscoveryCache.dayDirMtimes.keys()) {
      if (statMtimeMs(dayDir) === null) missingDayDirs.add(dayDir);
    }
    for (const dayDir of missingDayDirs) {
      _rolloutDiscoveryCache.dayDirMtimes.delete(dayDir);
    }
    if (missingDayDirs.size > 0) {
      for (const [filePath, cached] of _rolloutDiscoveryCache.filesByPath) {
        if (missingDayDirs.has(cached.dayDir)) _rolloutDiscoveryCache.filesByPath.delete(filePath);
      }
      for (const filePath of _rolloutDiscoveryCache.warmFilePaths) {
        if (missingDayDirs.has(path.dirname(filePath))) {
          _rolloutDiscoveryCache.warmFilePaths.delete(filePath);
        }
      }
    }
  }

  if (_rolloutDiscoveryCache.filesByPath.size > MAX_ROLLOUT_FILES) {
    const victims = Array.from(_rolloutDiscoveryCache.filesByPath.entries())
      .sort((left, right) => {
        const leftWarm = _rolloutDiscoveryCache.warmFilePaths.has(left[0]) ? 1 : 0;
        const rightWarm = _rolloutDiscoveryCache.warmFilePaths.has(right[0]) ? 1 : 0;
        return leftWarm - rightWarm || (left[1].mtime || 0) - (right[1].mtime || 0);
      });
    const removeCount = _rolloutDiscoveryCache.filesByPath.size - MAX_ROLLOUT_FILES;
    for (let index = 0; index < removeCount; index++) {
      const [filePath] = victims[index];
      _rolloutDiscoveryCache.filesByPath.delete(filePath);
    }
  }

  const warmDayDirs = new Set(
    Array.from(_rolloutDiscoveryCache.warmFilePaths, filePath => path.dirname(filePath)),
  );
  while (_rolloutDiscoveryCache.dayDirMtimes.size > MAX_ROLLOUT_DAY_DIRS) {
    const dayDirs = Array.from(_rolloutDiscoveryCache.dayDirMtimes.keys());
    const victim = dayDirs.find(dayDir => !warmDayDirs.has(dayDir)) || dayDirs[0];
    _rolloutDiscoveryCache.dayDirMtimes.delete(victim);
  }
}

// A journal end can arrive after the rollout stopped writing. Its filename
// locates a candidate cheaply; session_meta must still confirm its thread.
function mcpRolloutCandidate(fileName, activeThreads) {
  if (!activeThreads?.size) return false;
  const thread = /^rollout-(?:\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-)?(.+)\.jsonl$/.exec(fileName)?.[1];
  return activeThreads.has(thread);
}

function collectWarmRollouts(activeCutoffMs, recentCutoffMs, counters, activeThreads) {
  const results = [];

  for (const filePath of _rolloutDiscoveryCache.warmFilePaths) {
    counters.cachedFileStats++;
    const mtime = statMtimeMs(filePath);
    if (mtime === null) {
      _rolloutDiscoveryCache.filesByPath.delete(filePath);
      _rolloutDiscoveryCache.warmFilePaths.delete(filePath);
      continue;
    }
    if (mtime === undefined) continue;

    const cached = _rolloutDiscoveryCache.filesByPath.get(filePath);
    if (cached) cached.mtime = mtime;
    const fileName = cached?.fileName || path.basename(filePath);
    const fleet = mtime < activeCutoffMs && mcpRolloutCandidate(fileName, activeThreads);
    if (mtime < recentCutoffMs && !fleet) {
      _rolloutDiscoveryCache.warmFilePaths.delete(filePath);
    }
    if (mtime < activeCutoffMs && !fleet) continue;

    results.push({
      filePath,
      mtime,
      fileName,
    });
  }

  return results;
}

function scanRolloutDayDir(dayDir, activeCutoffMs, recentCutoffMs, resultsByPath, counters, activeThreads) {
  const fileNames = readRolloutFileNames(dayDir);
  if (!fileNames) return false;
  let complete = true;

  for (const fileName of fileNames) {
    if (counters.files >= MAX_ROLLOUT_FILES) {
      counters.limited = true;
      return false;
    }

    const filePath = path.join(dayDir, fileName);
    const mtime = statMtimeMs(filePath);
    counters.files++;
    if (mtime === undefined) complete = false;
    if (mtime == null) continue;

    rememberRolloutFile(filePath, fileName, mtime, dayDir);
    const fleet = mtime < activeCutoffMs && mcpRolloutCandidate(fileName, activeThreads);
    if (mtime >= recentCutoffMs || fleet) {
      _rolloutDiscoveryCache.warmFilePaths.add(filePath);
    } else {
      _rolloutDiscoveryCache.warmFilePaths.delete(filePath);
    }
    if (mtime < activeCutoffMs && !fleet) continue;

    resultsByPath.set(filePath, { filePath, mtime, fileName });
  }
  return complete;
}

function readNewestRolloutDayDirs(counters, limit = MAX_WARM_ROLLOUT_DAY_DIRS) {
  const dayDirs = [];
  const years = readSortedChildDirs(SESSIONS_DIR, counters);

  outer:
  for (const year of years) {
    const yearDir = path.join(SESSIONS_DIR, year);
    const months = readSortedChildDirs(yearDir, counters);
    for (const month of months) {
      const monthDir = path.join(yearDir, month);
      const days = readSortedChildDirs(monthDir, counters);
      for (const day of days) {
        dayDirs.push(path.join(monthDir, day));
        if (dayDirs.length >= limit) break outer;
      }
    }
  }

  return dayDirs;
}

function collectWarmRolloutDayDirs(counters) {
  const dayDirs = new Set();
  for (const filePath of _rolloutDiscoveryCache.warmFilePaths) {
    dayDirs.add(path.dirname(filePath));
  }
  for (const dayDir of readNewestRolloutDayDirs(counters)) dayDirs.add(dayDir);
  return dayDirs;
}

function scanRecentRollouts(activeThresholdMs, { force = false, activeThreads } = {}) {
  const startedAt = Date.now();
  const normalizedThresholdMs = Number.isFinite(activeThresholdMs)
    ? Math.max(0, activeThresholdMs)
    : 0;
  const activeCutoffMs = startedAt - normalizedThresholdMs;
  const recentCutoffMs = activeCutoffMs - Math.max(normalizedThresholdMs, 60 * 1000);
  const resultsByPath = new Map();
  const counters = { dayDirs: 0, files: 0, cachedFileStats: 0, limited: false, retry: false };
  const reconcile = force
    || !_rolloutDiscoveryCache.initialized
    || _rolloutDiscoveryCache.reconcileRequested;

  const rootMtime = statMtimeMs(SESSIONS_DIR);
  if (rootMtime === undefined) return [];
  if (rootMtime === null) {
    _rolloutDiscoveryCache.initialized = false;
    _rolloutDiscoveryCache.filesByPath.clear();
    _rolloutDiscoveryCache.dayDirMtimes.clear();
    _rolloutDiscoveryCache.warmFilePaths.clear();
    _rolloutDiscoveryCache.reconcileRequested = true;
    recordRolloutDiscoveryStats(startedAt, activeThresholdMs, counters, 0, 'reconcile');
    return [];
  }

  if (!reconcile) {
    // A delegate or journal update need not touch the rollout or its day
    // directory. Re-admit matching cold files before polling the warm set.
    if (activeThreads?.size && [...activeThreads].some(id => !_rolloutDiscoveryCache.activeThreads.has(id))) {
      for (const [file, cached] of _rolloutDiscoveryCache.filesByPath) {
        if (mcpRolloutCandidate(cached.fileName, activeThreads)) _rolloutDiscoveryCache.warmFilePaths.add(file);
      }
    }
    for (const rollout of collectWarmRollouts(activeCutoffMs, recentCutoffMs, counters, activeThreads)) {
      resultsByPath.set(rollout.filePath, rollout);
    }
  }

  const scanDay = (dayDir, mtime) => {
    if (scanRolloutDayDir(dayDir, activeCutoffMs, recentCutoffMs, resultsByPath, counters, activeThreads)) {
      _rolloutDiscoveryCache.dayDirMtimes.set(dayDir, mtime);
    } else if (reconcile && !counters.limited) {
      counters.retry = true;
    }
  };

  try {
    if (!reconcile) {
      for (const dayDir of collectWarmRolloutDayDirs(counters)) {
        if (counters.dayDirs >= MAX_ROLLOUT_DAY_DIRS) {
          counters.limited = true;
          break;
        }

        const dayDirMtime = statMtimeMs(dayDir);
        if (dayDirMtime == null) continue;

        counters.dayDirs++;
        const previousDayDirMtime = _rolloutDiscoveryCache.dayDirMtimes.get(dayDir);
        if (
          previousDayDirMtime !== undefined
          && Math.abs(dayDirMtime - previousDayDirMtime) <= ROLLOUT_DIR_MTIME_EPSILON_MS
        ) {
          continue;
        }

        scanDay(dayDir, dayDirMtime);
        if (counters.limited) break;
      }
    } else {
      const years = readSortedChildDirs(SESSIONS_DIR, counters);

      yearLoop:
      for (const year of years) {
        const yearDir = path.join(SESSIONS_DIR, year);
        const months = readSortedChildDirs(yearDir, counters);

        for (const month of months) {
          const monthDir = path.join(yearDir, month);
          const days = readSortedChildDirs(monthDir, counters);

          for (const day of days) {
            const dayDir = path.join(monthDir, day);

            if (counters.dayDirs >= MAX_ROLLOUT_DAY_DIRS) {
              counters.limited = true;
              break yearLoop;
            }

            const dayDirMtime = statMtimeMs(dayDir);
            if (dayDirMtime === undefined) counters.retry = true;
            if (dayDirMtime == null) continue;

            counters.dayDirs++;
            scanDay(dayDir, dayDirMtime);
            if (counters.limited) break yearLoop;
          }
        }
      }
    }
  } catch { /* ignore */ }

  _rolloutDiscoveryCache.activeThreads = activeThreads || new Set();
  _rolloutDiscoveryCache.initialized = true;
  _rolloutDiscoveryCache.reconcileRequested = counters.retry;
  pruneRolloutDiscoveryCache({ validateDayDirs: reconcile });
  const rollouts = Array.from(resultsByPath.values()).sort((a, b) => b.mtime - a.mtime);
  recordRolloutDiscoveryStats(
    startedAt,
    activeThresholdMs,
    counters,
    rollouts.length,
    reconcile ? 'reconcile' : 'warm',
  );
  return rollouts;
}

function recordRolloutDiscoveryStats(startedAt, activeThresholdMs, counters, resultCount, mode) {
  const capped = Boolean(counters.limited);
  _rolloutDiscoveryStats = {
    at: Date.now(),
    durationMs: Date.now() - startedAt,
    mode,
    activeThresholdMs,
    dayDirsScanned: counters.dayDirs,
    rolloutFilesScanned: counters.files,
    cachedFileStats: counters.cachedFileStats,
    resultCount,
    capped,
    caps: {
      dayDirs: MAX_ROLLOUT_DAY_DIRS,
      rolloutFiles: MAX_ROLLOUT_FILES,
    },
    warning: capped
      ? `Codex rollout discovery hit scan cap after ${counters.dayDirs} day directories and ${counters.files} rollout files`
      : null,
  };
}

// The newest finished turn's own closing message. An aborted turn has none.
function getFinalMessage(filePath, project) {
  const done = readJsonLines(filePath, { from: 'end', count: PROMPT_PLAN_SCAN_LINES })
    .findLast(entry => entry?.type === 'event_msg' && ['task_complete', 'turn_complete'].includes(entry.payload?.type));
  return finalMessage(done?.payload.last_agent_message, { project });
}

function rolloutDetail(filePath, sessionId) {
  const meta = readEarlyMetadata(filePath);
  const interactive = meta && !meta.headless && !meta.parentThreadId && meta.agentType === 'main';
  return createDetailResponse({
    toolHistory: getToolHistory(filePath),
    messages: getRecentMessages(filePath),
    tokenUsage: withBorrowedContextWindow(getTokenUsage(filePath), filePath),
    sessionId,
    finalMessage: getFinalMessage(filePath, meta?.project),
    resumeCommand: interactive ? resumeCommand('codex', meta.agentId, meta.project) : null,
  });
}

// ─── Adapter class ────────────────────────────────────

class CodexAdapter {
  mcpJournal = createMcpJournal(MCP_JOURNAL, {
    applyRecord: applyMcpRecord,
    readTail: readMcpTail,
    project: jobs => [...jobs.values()].sort((a, b) =>
      Number(a.endedAt != null) - Number(b.endedAt != null) || b.updatedAt - a.updatedAt),
  });

  readMcpThreads() {
    const threads = new Map();
    const eventThreads = new Map();
    this.pendingMcpDirs = [];
    let heads = 0;
    for (const job of this.mcpJournal.read()) {
      let threadId = job.threadId;
      if (!threadId && (job.startedAt || job.endedAt)) {
        const previousThread = this.mcpEventThreads?.get(job.jobId);
        if (heads < 256) {
          heads++;
          const dir = path.join(MCP_STATE_DIR, 'jobs', job.jobId);
          threadId = mcpThreadFromEvents(dir, previousThread);
          if (!threadId && !job.endedAt && this.pendingMcpDirs.length < 64) this.pendingMcpDirs.push(dir);
        } else {
          // Preserve known threads when higher-priority jobs exhaust the read budget.
          threadId = previousThread;
        }
        if (threadId) eventThreads.set(job.jobId, threadId);
      }
      if (!threadId) continue;
      if (!threads.has(threadId)) threads.set(threadId, []);
      threads.get(threadId).push(job);
    }
    for (const jobs of threads.values()) jobs.sort((a, b) => (a.startedAt || a.endedAt) - (b.startedAt || b.endedAt));
    this.mcpEventThreads = eventThreads;
    this.mcpThreads = threads;
    return threads;
  }

  getMcpJobs(threadId) { return this.mcpThreads?.get(threadId); }

  get name() { return 'Codex CLI'; }
  get provider() { return 'codex'; }
  get homeDir() { return CODEX_DIR; }

  isAvailable() {
    return fs.statSync(CODEX_DIR, { throwIfNoEntry: false })?.isDirectory() === true;
  }

  getActiveSessions(activeThresholdMs, { force = false } = {}) {
    const mcpThreads = this.readMcpThreads();
    const activeThreads = new Set();
    const cutoff = Date.now() - activeThresholdMs;
    for (const [threadId, jobs] of mcpThreads) {
      const job = jobs.at(-1);
      if (job.endedAt) {
        if (job.endedAt >= cutoff) activeThreads.add(threadId);
      } else if (job.ownerStart) {
        const proc = readLinuxProcess(job.ownerPid);
        if (!proc?.dead && proc?.start === job.ownerStart) activeThreads.add(threadId);
      }
    }
    const t3ActiveDelegates = readT3ActiveDelegates();
    for (const entry of t3ActiveDelegates.values()) {
      if (entry.parentProvider === 'codex' && typeof entry.parentNative === 'string' && entry.parentNative) {
        activeThreads.add(entry.parentNative);
      }
    }
    const rollouts = scanRecentRollouts(activeThresholdMs, { force, activeThreads });
    _activeRolloutPaths = new Set(rollouts.slice(0, ROLLOUT_CACHE_MAX).map(row => row.filePath));
    const gitMarkers = new Map();
    const sessions = [];
    const parsedRollouts = [];
    const sessionIdByThreadId = new Map();

    for (const { filePath, mtime, fileName } of rollouts) {
      const fullSessionId = rolloutSessionId(fileName);
      const fold = activeRolloutFold(filePath, fullSessionId, gitMarkers);
      const { detail } = fold;
      if (mtime < cutoff && !activeThreads.has(detail.agentId)) continue;
      noteCodexRateLimits(detail.accountId, fold.limits);
      const sessionId = fullSessionId.slice('codex-'.length);
      _rolloutFileBySessionId.set(fullSessionId, filePath);
      const threadId = detail.agentId || sessionId;
      sessionIdByThreadId.set(threadId, fullSessionId);
      parsedRollouts.push({ filePath, mtime, detail, fold, sessionId, fullSessionId, threadId });
    }
    const sessionNames = readCodexSessionNames(parsedRollouts);
    seedCodexRateLimits(parsedRollouts);
    const activeSessionIds = new Set(parsedRollouts.map((rollout) => rollout.fullSessionId));
    for (const sessionId of _rolloutFileBySessionId.keys()) {
      if (!activeSessionIds.has(sessionId)) _rolloutFileBySessionId.delete(sessionId);
    }

    const codexThreadIds = parsedRollouts.map(rollout => rollout.threadId).filter(Boolean);
    const t3Lineage = readT3Lineage('codex', codexThreadIds);
    const t3Titles = readT3RenamedTitles('codex', codexThreadIds);

    for (const { filePath, mtime, detail, fold, sessionId, fullSessionId, threadId } of parsedRollouts) {
      const jobs = mcpThreads.get(threadId);
      const job = jobs?.at(-1);
      const finished = job?.endedAt && job.endedAt >= (detail.turnStartedAt || 0);
      const lowerThreadId = String(threadId || '').toLowerCase();
      const t3Link = !detail.parentThreadId ? (t3Lineage.get(lowerThreadId) || null) : null;
      const t3RenamedTitle = t3Titles.get(lowerThreadId) || null;
      const baseSessionName = jobs?.findLast(item => item.label)?.label || sessionNames.get(threadId) || sessionNames.get(sessionId) || detail.agentName || null;
      const sessionName = t3RenamedTitle || baseSessionName || t3Link?.title || null;
      const t3Delegates = t3ActiveDelegates.get(fullSessionId) || t3ActiveDelegates.get(`codex-${threadId}`) || null;
      const resolvedParent = detail.parentThreadId
        ? (sessionIdByThreadId.get(detail.parentThreadId) || `codex-${detail.parentThreadId}`)
        : (t3Link
          ? ((t3Link.parentProvider === 'codex' && sessionIdByThreadId.get(t3Link.parentNative)) || t3Link.parentSessionId)
          : null);
      sessions.push(sessionFromFiles({
        sessionId: fullSessionId,
        provider: 'codex',
        agentId: threadId,
        name: sessionName,
        agentName: sessionName,
        userNamed: Boolean(t3RenamedTitle),
        agentType: t3Link ? 'sub-agent' : (detail.agentType || 'main'),
        // The spawn path ("/root/composition"); its leaf is the name the
        // orchestrator's `send_message` addresses.
        agentPath: typeof detail.agentPath === 'string' && detail.agentPath ? detail.agentPath.slice(0, 512) : null,
        headless: detail.headless === true,
        model: inferCodexModel(detail) || 'codex',
        reasoningEffort: detail.reasoningEffort,
        permissionMode: detail.permissionMode,
        turnState: detail.turnState,
        signalSource: detail.signalSource,
        signalCertainty: detail.signalCertainty,
        turnStartedAt: detail.turnStartedAt,
        lastTurnDurationMs: detail.lastTurnDurationMs ?? null,
        pendingTool: detail.pendingTool,
        pendingSince: detail.pendingSince,
        awaitingSince: detail.awaitingSince,
        waitReason: detail.waitReason,
        openQuestion: detail.openQuestion ?? null,
        apiError: detail.apiError,
        status: 'active',
        lastActivity: mtime,
        project: detail.project || null,
        lastMessage: detail.lastMessage,
        lastTool: detail.lastTool,
        lastToolInput: detail.lastToolInput,
        dialogue: pickDialogue(detail.dialogueCandidates, { now: Date.now() }),
        workingSet: detail.workingSet,
        lastResults: detail.lastResults,
        lastPrompt: detail.lastPrompt,
        todos: detail.todos,
        gitBranch: detail.gitBranch,
        ...(fold.estimatedCost != null ? { estimatedCost: fold.estimatedCost } : {}),
        tokenUsage: withObservedContextWindow({ ...fold.tokenUsage }, inferCodexModel(detail)),
        gitEvents: fold.gitEvents.slice(),
        ...(job ? { subagentKind: 'mcp' } : (t3Link ? { subagentKind: 'delegate' } : {})),
        ...(t3Delegates && t3Delegates.count > 0 ? {
          backgroundPending: {
            count: t3Delegates.count,
            kinds: ['agent'],
            since: t3Delegates.since,
          },
          crewProgress: t3Delegates.crewProgress,
        } : {}),
        ...(finished ? {
          ...deriveTurnState({ turnEnded: true, turnEndedAt: job.endedAt }),
          openQuestion: null,
          signalObservedAt: job.endedAt,
          lastActivity: Math.max(mtime, job.endedAt),
          apiError: ['failed', 'timeout', 'crashed'].includes(job.status)
            ? { kind: job.errorKind || job.status, status: null, at: job.endedAt } : null,
        } : {}),
        parentSessionId: resolvedParent,
        ...(t3Link ? { rootSessionId: resolvedParent } : {}),
      }, filePath));
    }

    return sessions.sort((a, b) => b.lastActivity - a.lastActivity);
  }

  getSessionDetail(sessionId, project) {
    // sessionIdto find the file
    const cleanId = sessionId.replace('codex-', '');
    const indexedPath = _rolloutFileBySessionId.get(sessionId);
    if (indexedPath && fs.existsSync(indexedPath)) return rolloutDetail(indexedPath, sessionId);

    const rollouts = scanRecentRollouts(30 * 60 * 1000); // expand to a 30-minute range

    for (const { filePath, fileName } of rollouts) {
      const fileId = fileName.replace('rollout-', '').replace('.jsonl', '');
      if (fileId === cleanId) {
        _rolloutFileBySessionId.set(sessionId, filePath);
        return rolloutDetail(filePath, sessionId);
      }
    }

    return createDetailResponse({ sessionId });
  }

  getWatchPaths({ sessions = [] } = {}) {
    const paths = [];
    for (const dir of [MCP_STATE_DIR, ...(this.pendingMcpDirs || [])]) {
      try {
        if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) continue;
        const journal = dir === MCP_STATE_DIR;
        paths.push({ type: 'directory', path: dir, filters: [journal ? 'journal.jsonl' : 'events.jsonl'],
          scope: journal ? 'discovery' : 'recent', kind: 'metadata' });
      } catch { /* optional fleet metadata */ }
    }
    if (stateFileStat(MCP_JOURNAL)) {
      paths.push({ type: 'file', path: MCP_JOURNAL, scope: 'discovery', kind: 'metadata', probe: true });
    }
    if (fs.existsSync(CODEX_DIR)) {
      paths.push({ type: 'directory', path: CODEX_DIR, filters: ['sessions', 'session_index.jsonl'], scope: 'discovery', kind: 'discovery' });
    }
    if (fs.existsSync(SESSIONS_DIR)) {
      paths.push({ type: 'directory', path: SESSIONS_DIR, scope: 'discovery', kind: 'discovery' });
    }
    if (fs.existsSync(SESSION_INDEX_FILE)) {
      paths.push({ type: 'file', path: SESSION_INDEX_FILE, scope: 'discovery', kind: 'metadata', probe: true });
    }
    for (const session of sessions) {
      const filePath = _rolloutFileBySessionId.get(session.sessionId);
      if (!filePath || !fs.existsSync(filePath)) continue;
      const dayDir = path.dirname(filePath);
      const monthDir = path.dirname(dayDir);
      const yearDir = path.dirname(monthDir);
      const dirtyTarget = {
        sessionId: session.sessionId,
        project: session.project,
      };
      paths.push({ type: 'directory', path: yearDir, scope: 'recent', kind: 'discovery', activity: session.lastActivity });
      paths.push({ type: 'directory', path: monthDir, scope: 'recent', kind: 'discovery', activity: session.lastActivity });
      paths.push({
        type: 'directory',
        path: dayDir,
        filters: ['.jsonl'],
        scope: 'active',
        kind: 'transcript',
        probe: true,
        activity: session.lastActivity,
        ...dirtyTarget,
      });
      paths.push({
        type: 'file',
        path: filePath,
        scope: 'active',
        kind: 'transcript',
        probe: true,
        activity: session.lastActivity,
        ...dirtyTarget,
      });
    }
    return paths;
  }

  invalidateCaches() {
    clearTailCache('codex');
    _rolloutFileBySessionId.clear();
    _sessionNamesCache = null;
    _activeRolloutPaths.clear();
    _rolloutFolds.clear();
    _usageCache.clear();
    _turnMetadataCache.clear();
    _earlyMetadataCache.clear();
    _turnTrackerCache.clear();
    // Keep rollout discovery metadata across ordinary provider invalidations.
    // Watch events usually mean one file changed; dropping this cache would turn
    // every active-session refresh back into a full historical scan.
  }

  invalidateCachesForDirty(dirty = {}) {
    if (dirty.kind === 'git') {
      for (const [filePath, fold] of _rolloutFolds) {
        if (fold.retryAt && (!dirty.project || fold.detail.project === dirty.project
          || fold.markers.some(([dir]) => dir === dirty.project))) _rolloutFolds.delete(filePath);
      }
    }
    if (dirty.path) {
      const cached = _earlyMetadataCache.get(dirty.path);
      if (cached) {
        // Force a metadata refresh while retaining the last transcript
        // boundary across append notifications.
        _earlyMetadataCache.set(dirty.path, { ...cached, dirty: true });
      }
      _rolloutFolds.delete(dirty.path);
    }
    if (
      dirty.kind === 'transcript'
      && dirty.path
      && path.basename(dirty.path).startsWith('rollout-')
      && dirty.path.endsWith('.jsonl')
    ) {
      _rolloutDiscoveryCache.warmFilePaths.add(dirty.path);
    }
    if (dirty.kind === 'reconcile') {
      _rolloutDiscoveryCache.reconcileRequested = true;
    }
  }

  // The newest Codex rate-limit observation across accounts, or null (SV-6).
  getRateLimitObservation() {
    return latestCodexRateLimits();
  }

  getPerfStats() {
    return {
      rolloutDiscovery: {
        ..._rolloutDiscoveryStats,
        cachedFiles: _rolloutDiscoveryCache.filesByPath.size,
        cachedDayDirectories: _rolloutDiscoveryCache.dayDirMtimes.size,
        warmFiles: _rolloutDiscoveryCache.warmFilePaths.size,
        indexedSessions: _rolloutFileBySessionId.size,
        earlyMetadataEntries: _earlyMetadataCache.size,
        turnMetadataEntries: _turnMetadataCache.size,
      },
    };
  }
}

module.exports = {
  CodexAdapter,
  _test: {
    getGitEvents,
    deriveCodexTurnState,
    readTurnTracker,
    clearTurnTrackerCache,
    foldTurnTracker,
    METADATA_BACKSCAN_CHUNK_BYTES,
    MAX_METADATA_BACKSCAN_BYTES,
  },
};
