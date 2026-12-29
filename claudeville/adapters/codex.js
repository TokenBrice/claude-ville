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
const path = require('path');
const os = require('os');
const { createMcpJournal } = require('./lib/mcpJournal');
const { O_RDONLY_NONBLOCK_NOFOLLOW, guardMatches, readGuardAt: guardAt, scanReverseLines } = require('./lib/fileCursor');
const { frozenGitEventFields } = require('./gitEvents');
const {
  clearTailCache,
  createDetailResponse,
  fileSignature,
  statCacheKey,
  sessionFileReadFailed,
  registerTailProjection,
  mcpJobOwnerAlive,
  trimCache,
  stateFileStat,
  parseJsonLines,
  readHeadText: readSharedHeadText,
  readJsonLineWindows: readSharedJsonLineWindows,
  createJsonlReader,
  noteReadFailure,
  sessionFromFiles,
  buildWorkingSet,
} = require('./shared');
const { WaitReason, deriveTurnState } = require('./turnState');
const { finalMessage, pickDialogue } = require('./dialogue');
const { resumeCommand } = require('./lib/resumeCommand');
const { readT3ActiveDelegates, readT3Lineage, readT3RenamedTitles } = require('./t3code');
const {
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
} = require('./lib/codexRollout');
const {
  foldUsage,
  emptyUsageState,
  usageView,
  scanUsage,
  modelCost,
  noteCodexRateLimitsInStore,
  latestCodexRateLimitsFromStore,
} = require('./lib/codexUsage');
const {
  applyMcpRecord,
  readMcpTail,
  mcpThreadFromEvents,
  createRolloutDiscoveryStore,
} = require('./lib/codexDiscovery');

const CODEX_DIR = path.join(os.homedir(), '.codex');
const SESSIONS_DIR = path.join(CODEX_DIR, 'sessions');
const SESSION_INDEX_FILE = path.join(CODEX_DIR, 'session_index.jsonl');

const MCP_STATE_DIR = path.resolve(process.env.CLAUDEVILLE_CODEX_STATE_DIR || process.env.CODEX_CC_STATE_DIR
  || path.join(os.homedir(), '.local', 'state', 'codex-cc-mcp'));
const MCP_JOURNAL = path.join(MCP_STATE_DIR, 'journal.jsonl');

// ─── Constants & caches ───────────────────────────────────

const MAX_HEAD_BYTES = 64 * 1024;
const MAX_METADATA_BYTES = 512 * 1024;
// PV-8 — a complete head is re-validated by its opening characters (its
// first record's timestamp), read from at most this many bytes.
const HEAD_GUARD_BYTES = 256;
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
const GIT_EVENT_SCAN_LINES = 5000;
const MAX_ROLLOUT_DAY_DIRS = 8192;
const MAX_ROLLOUT_FILES = Math.max(
  1,
  Math.floor(Number(process.env.CLAUDEVILLE_CODEX_ROLLOUT_FILE_CAP || 100000) || 100000),
);
const MAX_WARM_ROLLOUT_DAY_DIRS = 4;
const ROLLOUT_DIR_MTIME_EPSILON_MS = 1;
// Read a bounded set of recent tails at boot, including older rollouts that
// may hold the previous reading or the only reading when no session is live.
const RATE_LIMIT_SEED_FILES = 8;

const _rolloutFileBySessionId = new Map();
let _sessionNamesCache = null;
const _rolloutFolds = new Map();
const _earlyMetadataCache = new Map();
const _turnMetadataCache = new Map();
const _turnTrackerCache = new Map();
// Thread totals include compaction requests omitted from token_count. The
// latter still owns the context window, which is not cumulative spend.
const _usageCache = new Map();
// PV-14 — the context window each model last reported (gpt-6-astra
// 258,400; gpt-6.1-sol 475,000, against the registry's 1.05M). A rollout
// reports none before its first `token_count`, so it borrows its model's.
const _observedContextWindows = new Map();
// SV-6 / PV-7 — the account's Codex quota as each `token_count` reports it:
// `rate_limits.primary`/`secondary` windows, `credits`, and
// `rate_limit_reached_type`. The newest observation feeds `/api/usage.codex`.
// Balance comparisons stay within a private account and limit.
const _rateLimitsByAccount = new Map();
let _rateLimitSeeded = false;
let _activeRolloutPaths = new Set();

const _rolloutDiscovery = createRolloutDiscoveryStore({
  sessionsDir: SESSIONS_DIR,
  maxRolloutDayDirs: MAX_ROLLOUT_DAY_DIRS,
  maxRolloutFiles: MAX_ROLLOUT_FILES,
  maxWarmRolloutDayDirs: MAX_WARM_ROLLOUT_DAY_DIRS,
  dirMtimeEpsilonMs: ROLLOUT_DIR_MTIME_EPSILON_MS,
});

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

function guardedGrowth(fd, cached, stat) {
  return cached?.guard && cached.dev === stat.dev && cached.ino === stat.ino
    && stat.size > cached.size && stat.mtimeMs >= cached.mtimeMs
    && guardMatches(fd, cached.size, cached.guard);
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

// ─── Session index & cached rollout readers ───────────────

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
    fd = fs.openSync(SESSION_INDEX_FILE, O_RDONLY_NONBLOCK_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    const append = previous?.complete && guardedGrowth(fd, previous, stat);
    if (!stat.isFile()) return new Map();
    const start = Math.max(append ? previous.size : 0, stat.size - MAX_TAIL_BYTES);
    const bytes = Buffer.allocUnsafe(stat.size - start);
    if (fs.readSync(fd, bytes, 0, bytes.length, start) !== bytes.length) return new Map();
    const covered = append ? previous.covered : wanted;
    const names = append ? previous.names : new Map();
    const seenAt = append ? previous.seenAt : new Map();
    const lines = bytes.toString('utf8').split('\n');
    if (start > (append ? previous.size : 0)) lines.shift();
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

function cacheTurnMetadata(filePath, metadata, identity) {
  cacheRollout(_turnMetadataCache, filePath, { ...identity, metadata });
  return metadata;
}

/**
 * Spawned Codex rollouts can place the child's first turn_context after a
 * large forked-parent transcript. The latest turn owns model and effort;
 * cache by file identity and scan only appended bytes on subsequent polls.
 */
function readLatestTurnMetadata(filePath, context) {
  const cached = cachedRollout(_turnMetadataCache, filePath);
  const identity = earlyMetadataIdentity(filePath);
  if (!identity) return null;
  if (sameEarlyMetadataIdentity(cached, identity)) return cached.metadata;
  let appended = false;

  let fd = null;
  try {
    fd = fs.openSync(filePath, O_RDONLY_NONBLOCK_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!sameEarlyMetadataIdentity(identity, stat)) return null;
    appended = guardedGrowth(fd, cached, stat);
    identity.guard = guardAt(fd, stat.size);
    const start = appended ? cached.scannedTo : 0;
    let latest = null;
    // Include the delimiter before the first appended record. An unfinished
    // turn_context may span many chunks and must be reconsidered in full.
    identity.scannedTo = start;
    const scan = scanReverseLines(fd, {
      maxBytes: Math.min(MAX_METADATA_BACKSCAN_BYTES, stat.size - start + 1),
      chunkBytes: METADATA_BACKSCAN_CHUNK_BYTES,
      skipTrailingPartial: false,
    }, (line, { byteStart, byteEnd }) => {
      if (byteEnd === stat.size) identity.scannedTo = byteStart;
      latest = parseTurnMetadataLine(line.toString('utf8'));
      return !!latest;
    });
    if (!scan.complete && !scan.truncated) throw new Error('Short rollout metadata read');
    return cacheTurnMetadata(filePath, latest || (appended ? cached.metadata : null), identity);
  } catch (error) {
    noteReadFailure(error, filePath);
    if (context) context.incomplete = true;
    return cached?.metadata ?? null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function cacheEarlyMetadata(filePath, identity, metadata, boundary = undefined, head = undefined) {
  const previous = _earlyMetadataCache.get(filePath);
  const retainedBoundary = boundary === undefined ? previous?.boundary || null : boundary;
  const retainedHead = head === undefined ? previous?.head || null : head;
  cacheRollout(_earlyMetadataCache, filePath, { ...identity, metadata, boundary: retainedBoundary, head: retainedHead });
  return metadata;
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

function clearTurnTrackerCache() {
  _turnTrackerCache.clear();
}

// PV-10 / PV-6 — the current turn, read from the file itself: cold, a
// back-scan to the newest `task_started` (as `readLatestTurnMetadata` does);
// warm, a fold of only the appended bytes. Both give the same state, so a
// restart never reads a long turn as done. It also carries a question the
// model asked without blocking (`request_user_input_async` answers
// `{accepted}` at once and the model keeps working): open until a user
// message (a `<send_user_message_question_reply` or any other) or the
// turn's end, however far behind the tail window the call is.
function readTurnTracker(filePath, context = null) {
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
    fd = fs.openSync(filePath, O_RDONLY_NONBLOCK_NOFOLLOW);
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
      if (bytesRead !== length) throw new Error('Short rollout append read');
      const lastNewline = buffer.lastIndexOf(10);
      state = cached.state;
      scannedTo = cached.scannedTo;
      if (lastNewline >= 0) {
        state = foldTurnTrackerLines(state, buffer.toString('utf-8', 0, lastNewline + 1));
        scannedTo += lastNewline + 1;
      }
    } else {
      const relevantEntries = [];
      const scan = scanReverseLines(fd, {
        maxBytes: MAX_METADATA_BACKSCAN_BYTES,
        chunkBytes: METADATA_BACKSCAN_CHUNK_BYTES,
      }, line => {
        const entry = parseTurnTrackerEntry(line);
        if (!entry) return false;
        relevantEntries.push(entry);
        return isTaskStartedEntry(entry);
      });
      if (!scan.complete && !scan.truncated) throw new Error('Short rollout tracker read');
      scannedTo = scan.scannedTo;
      for (let i = relevantEntries.length - 1; i >= 0; i--) {
        state = foldTurnTracker(state, relevantEntries[i]);
      }
    }
  } catch (error) {
    noteReadFailure(error, filePath);
    if (context) context.incomplete = true;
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

  const { metadata, boundary, completeHead } = parseEarlyMetadataHead(headText, identity, MAX_METADATA_BYTES);
  return cacheEarlyMetadata(filePath, identity, metadata, boundary, completeHead);
}

function parseEarlyMetadata(filePath, detail) {
  const metadata = readEarlyMetadata(filePath);
  applySessionMetadata(detail, metadata);
  applyTurnMetadata(detail, metadata);
}

// ─── Rollout folding & detail extraction ──────────────────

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
  if (!context.incomplete && key !== 'missing' && !sessionFileReadFailed(filePath) && key === fileSignature(filePath)) {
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

function backfillPromptAndPlan(filePath, detail, coveredCount, foundPlan, window) {
  if (detail.lastPrompt && foundPlan) return;
  const entries = window || readJsonLines(filePath, { from: 'end', count: PROMPT_PLAN_SCAN_LINES });
  foldPromptAndPlanBackfill(entries, detail, coveredCount, foundPlan);
}

/**
 * Extract session metadata/tools/messages from Codex rollout JSONL
 * Actual format: all data is inside entry.payload
 */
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
  applyTurnMetadata(detail, readLatestTurnMetadata(filePath, scanContext), true);

  // Read recent tools/messages from the end of the file
  const entries = scanContext?.summaryEntries
    || readJsonLines(filePath, { from: 'end', count: SUMMARY_SCAN_LINES });
  const sessionId = rolloutSessionId(path.basename(filePath));
  const { candidates, lastResults, tailPermissionMode, foundPlan } = foldRolloutSummary(entries, detail, sessionId);

  backfillPromptAndPlan(filePath, detail, entries.length, foundPlan, scanContext?.promptEntries);
  if (tailPermissionMode !== undefined) detail.permissionMode = tailPermissionMode;
  // The file's own newest boundary seeds the window (PV-10); the window's
  // records re-apply on top of it unchanged.
  const tracker = readTurnTracker(filePath, scanContext);
  const priorBoundary = tracker ? tracker.boundary : cachedRolloutBoundary(filePath);
  const calls = scanContext?.gitEntries || readJsonLines(filePath, { from: 'end', count: GIT_EVENT_SCAN_LINES });
  Object.assign(detail, deriveCodexTurnState(calls, priorBoundary));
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

/**
 * Extract tool history from Codex rollouts
 */
function getToolHistory(filePath, maxItems = 15) {
  try {
    const entries = readJsonLines(filePath, { from: 'end', count: 100 });
    return extractToolHistory(entries, maxItems);
  } catch { /* ignore */ }
  return [];
}

/**
 * Extract recent messages from Codex rollouts
 */
function getRecentMessages(filePath, maxItems = 5) {
  try {
    const entries = readJsonLines(filePath, { from: 'end', count: 60 });
    return extractRecentMessages(entries, maxItems);
  } catch { /* ignore */ }
  return [];
}

function getGitEvents(filePath, context, entries = null) {
  try {
    const resolvedEntries = entries || readJsonLines(filePath, { from: 'end', count: GIT_EVENT_SCAN_LINES });
    return extractCodexGitEvents(resolvedEntries, context);
  } catch { /* ignore */ }
  return [];
}

// ─── Usage & rate-limit cached orchestration ──────────────

function getTokenUsage(filePath, entries = null, tailKey = null) {
  const cached = cachedRollout(_usageCache, filePath);
  const identity = earlyMetadataIdentity(filePath);
  if (identity && sameEarlyMetadataIdentity(cached, identity)) return cached.value;
  let fd;
  try {
    fd = fs.openSync(filePath, O_RDONLY_NONBLOCK_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!identity || !sameEarlyMetadataIdentity(identity, stat) || !stat.isFile()) throw new Error('Rollout changed');
    // Never checkpoint newer EOF against rows from an older tail snapshot.
    if (entries && tailKey !== statCacheKey(filePath, stat)) entries = null;
    const append = guardedGrowth(fd, cached, stat);
    const state = append ? structuredClone(cached.state) : emptyUsageState();
    let view = state;
    if (!append && entries?.[0]?.type === 'session_meta' && entries.length < GIT_EVENT_SCAN_LINES
      && stat.size <= MAX_TAIL_BYTES && guardAt(fd, stat.size)?.at(-1) === 10) {
      for (const entry of entries) foldUsage(state, entry);
    } else {
      const { trailing, ...cursor } = scanUsage(
        fd,
        append ? cached.size : 0,
        stat.size,
        state,
        append && cached.skipping,
        MAX_TAIL_BYTES,
      );
      Object.assign(identity, cursor);
      if (trailing) {
        view = structuredClone(state);
        foldUsage(view, trailing);
      }
    }
    identity.guard = guardAt(fd, identity.size);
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

function withObservedContextWindow(tokenUsage, model) {
  if (!tokenUsage || !model) return tokenUsage;
  if (tokenUsage.contextWindowMax > 0) {
    _observedContextWindows.set(model, tokenUsage.contextWindowMax);
    trimCache(_observedContextWindows, 256);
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

function noteCodexRateLimits(accountId, entries) {
  noteCodexRateLimitsInStore(_rateLimitsByAccount, accountId, entries);
}

function seedCodexRateLimits(parsedRollouts) {
  if (_rateLimitSeeded) return;
  _rateLimitSeeded = true;
  const scanned = new Set(parsedRollouts.map(({ filePath }) => filePath));
  const newest = _rolloutDiscovery.newestFiles(RATE_LIMIT_SEED_FILES);
  for (const { filePath } of newest) {
    if (scanned.has(filePath)) continue;
    noteCodexRateLimits(
      readEarlyMetadata(filePath)?.accountId || null,
      readJsonLines(filePath, { from: 'end', count: TOKEN_USAGE_SCAN_LINES }) || [],
    );
  }
}

function latestCodexRateLimits() {
  return latestCodexRateLimitsFromStore(_rateLimitsByAccount);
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

function createCodexJournal() {
  return createMcpJournal(MCP_JOURNAL, {
    applyRecord: applyMcpRecord,
    readTail: readMcpTail,
    project: jobs => [...jobs.values()].sort((a, b) =>
      Number(a.endedAt != null) - Number(b.endedAt != null) || b.updatedAt - a.updatedAt),
  });
}

class CodexAdapter {
  mcpJournal = createCodexJournal();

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
      } else if (job.ownerStart && mcpJobOwnerAlive(job)) {
        activeThreads.add(threadId);
      }
    }
    const t3ActiveDelegates = readT3ActiveDelegates();
    for (const entry of t3ActiveDelegates.values()) {
      if (entry.parentProvider === 'codex' && typeof entry.parentNative === 'string' && entry.parentNative) {
        activeThreads.add(entry.parentNative);
      }
    }
    const rollouts = _rolloutDiscovery.scanRecentRollouts(activeThresholdMs, { force, activeThreads });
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

    const rollouts = _rolloutDiscovery.scanRecentRollouts(30 * 60 * 1000); // expand to a 30-minute range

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
    _observedContextWindows.clear();
    _rateLimitsByAccount.clear();
    _rateLimitSeeded = false;
    this.mcpJournal = createCodexJournal();
    this.mcpEventThreads = new Map();
    this.pendingMcpDirs = [];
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
      _rolloutDiscovery.markWarmFile(dirty.path);
    }
    if (dirty.kind === 'reconcile') {
      _rolloutDiscovery.requestReconcile();
    }
  }

  // The newest Codex rate-limit observation across accounts, or null (SV-6).
  getRateLimitObservation() {
    return latestCodexRateLimits();
  }

  getPerfStats() {
    return {
      rolloutDiscovery: {
        ..._rolloutDiscovery.getStats(),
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
    deriveCodexTurnState: (entries, _now, boundary) => deriveCodexTurnState(entries, boundary),
    readTurnTracker,
    clearTurnTrackerCache,
    foldTurnTracker,
    METADATA_BACKSCAN_CHUNK_BYTES,
    MAX_METADATA_BACKSCAN_BYTES,
  },
};
