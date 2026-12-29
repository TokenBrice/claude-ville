/**
 * Claude Code CLI adapter
 * Data source: ~/.claude/
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  clearTailCache,
  createDetailResponse,
  deleteTailState,
  readLinuxProcess,
  readStateWindow,
  stateFileStat,
  trimCache,
  createJsonlReader,
  statCacheKey,
  noteReadFailure,
  sessionFromFiles,
  sessionReadPaths,
  safeExistingFile,
} = require('./shared');
const { guardMatches, readGuardAt, O_RDONLY_NONBLOCK_NOFOLLOW } = require('./lib/fileCursor');
const { deriveTurnState } = require('./turnState');
const { normalizeToolResults, toolResultId } = require('./toolResults');
const { readT3ActiveDelegates, readT3Lineage, readT3RenamedTitles } = require('./t3code');
const { pickDialogue } = require('./dialogue');
const { resumeCommand } = require('./lib/resumeCommand');
const { contextWindowForModel } = require('../src/config/models.generated.js');
const {
  sanitizeTaskSubject,
  deriveTaskProgress,
  summarizeTaskGroup,
  projectClaudeExecution,
  normalizeClaudeAgentType,
  isClaudeModelStub,
  isClaudeWrapper,
  isClaudeConversationRecord,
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
} = require('./lib/claudeProjection');
const {
  BACKGROUND_SHELL_MAX_MS,
  CREW_THINK_MAX_MS,
  foldBackgroundWork,
  foldAgentLaunches,
  cloneClaudeActivity,
  foldClaudeActivity,
  foldStartedCall,
  deriveClaudeTurnState,
  applyRegistryToTurnState,
  formatFinalMessage,
  createTranscriptList,
  cloneTranscriptList,
  createTranscriptListFolder,
  gitEventFrozenRefs,
  gitEventFrozenRefsCurrent,
  createToolCallGitEventsReader,
  extractGitEventsFromCalls,
  parseWorkflowJournalLines,
  summarizeWorkflowRun,
  summarizeCrew,
  isCrewItemEnded,
  parseSubAgentMeta,
  resolveSubAgentParentId,
  matchSubAgentLaunch,
  withT3Crew,
  applyT3Lineage,
} = require('./lib/claudeTurnCrew');
const {
  sessionNaming,
  readSessionRegistry,
  keepsThreadOpen,
  registryKeepsSession,
  crewProcessFloor,
  isRegistrySettled,
  hasRegistryProcessChanged,
  createClaudeTeamsStore,
  encodeClaudeProjectDir,
  createProjectDirNameResolver,
  resolveProjectPathFromMap,
  createClaudeTasksStore,
  collectClaudeWatchPaths,
} = require('./lib/claudeRegistry');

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
const SESSION_IDENTITY_CACHE_MAX = 4096;
const ORPHAN_DIR_MTIME_EPSILON_MS = 1;

const _sessionProjectionStats = {
  records: 0,
  stringsTruncated: 0,
  bytesDropped: 0,
};
const { boundedProjectionString, projectClaudeTailEntry, projectHistoryEntry } = createTailProjector(_sessionProjectionStats);
const foldTranscriptList = createTranscriptListFolder({
  boundString: boundedProjectionString,
  projectEntry: projectClaudeTailEntry,
  scanLines: GIT_EVENT_SCAN_LINES,
});
const toolCallGitEvents = createToolCallGitEventsReader();
const _teamsStore = createClaudeTeamsStore({ teamsDir: TEAMS_DIR });
const _tasksStore = createClaudeTasksStore({ tasksDir: TASKS_DIR });
const _projectDirNames = createProjectDirNameResolver({ projectsDir: path.join(CLAUDE_DIR, 'projects') });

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

const readHistory = createJsonlReader({
  count: 1000,
  source: 'claude',
  tailMaxBytes: MAX_TAIL_BYTES,
  projectionKey: 'claude-history',
  project: projectHistoryEntry,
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

// ─── Incremental Transcript Scan Engine ────────────────────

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
  _teamsStore.clear();
  _sessionIdentityCache.clear();
  _workflowJournals.clear();
  _projectDirNames.clear();
  _tasksStore.clear();
  _subAgentMetaCache.clear();

  for (const stream of streams) {
    try { stream.destroy(); } catch { /* shutdown is best effort */ }
  }
}

// ─── Crew & Workflow I/O ───────────────────────────────────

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
    parseWorkflowJournalLines(bytes.toString('utf8', 0, complete), journal);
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

function readWorkflowRun(subagentsDir, item, { ended, hosted }, activeThresholdMs, now) {
  if (!subagentsDir || path.basename(item.runId) !== item.runId) return null;
  const runPath = path.join(subagentsDir, 'workflows', item.runId);
  const journal = readWorkflowJournal(runPath);
  return summarizeWorkflowRun(journal, item, {
    ended,
    hosted,
    activeThresholdMs,
    now,
    isMemberWorking: id => crewMemberWorking(runPath, id, activeThresholdMs, now),
    getMemberTurn: id => getTranscriptTurn(path.join(runPath, `agent-${id}.jsonl`)),
  });
}

function backgroundItems(sessionFilePath) {
  try {
    const aggregate = getTranscriptAggregate(sessionFilePath);
    return aggregate?.displayBackground || aggregate?.background || [];
  } catch {
    return [];
  }
}

function readCrew(sessionFilePath, { subagentsDir = null, activeThresholdMs = 0, now = Date.now(), processFloor = 0, hosted = false } = {}) {
  if (!sessionFilePath) return { backgroundPending: null, crewProgress: null };
  return summarizeCrew(backgroundItems(sessionFilePath), {
    activeThresholdMs,
    now,
    processFloor,
    hosted,
    readWorkflowRun: (item, flags) => readWorkflowRun(subagentsDir, item, flags, activeThresholdMs, now),
    isMemberWorking: agentId => crewMemberWorking(subagentsDir, agentId, activeThresholdMs, now),
  });
}

// ─── Session Reading & Derived Memo Facades ────────────────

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
  if (!filePath) return extractTranscriptSummary(null, tailCount, project);
  try {
    const list = transcriptList(filePath) || provisionalTranscript(filePath)?.list;
    return extractTranscriptSummary(list, tailCount, project);
  } catch {
    return extractTranscriptSummary(null, tailCount, project);
  }
}

function getSubAgentDetail(filePath, project = null) {
  return getClaudeTranscriptSummary(filePath, 20, project);
}

function getToolHistory(sessionFilePath, maxItems = 15) {
  try {
    const entries = readJsonLines(sessionFilePath, { from: 'end', count: 100 });
    const outcomes = transcriptList(sessionFilePath)?.outcomes || provisionalTranscript(sessionFilePath)?.list.outcomes;
    return extractToolHistory(entries, outcomes, maxItems);
  } catch { /* ignore */ }
  return [];
}

function getRecentMessages(sessionFilePath, maxItems = 5) {
  try {
    const entries = readJsonLines(sessionFilePath, { from: 'end', count: 60 });
    return extractRecentMessages(entries, maxItems);
  } catch { /* ignore */ }
  return [];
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

function readTranscriptProjection(sessionFilePath, projectPath, model, provider = 'claude', options = {}) {
  const contextWindowMax = contextWindowMaxForClaudeModel(model, provider);
  if (!sessionFilePath) return emptyPublicTranscriptProjection(contextWindowMax);
  try {
    const aggregate = getTranscriptAggregate(sessionFilePath);
    const source = aggregate?.displayProjection || aggregate?.projection;
    if (!source) return emptyPublicTranscriptProjection(contextWindowMax);
    const isSubagent = options?.isSubagent === true || isSubagentTranscriptPath(sessionFilePath);
    return buildPublicTranscriptProjection(source, {
      projectPath,
      provider,
      isSubagent,
      usageAvailability: aggregate.displayUsage?.availability,
      contextWindowMax: contextWindowMaxForClaudeModel(model || latestTranscriptModel(aggregate), provider),
    });
  } catch {
    return emptyPublicTranscriptProjection(contextWindowMax);
  }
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
  return deriveClaudeTurnState(turn);
}

function getFinalMessage(filePath, project = null) {
  return formatFinalMessage(getTranscriptTurn(filePath), project);
}

function getPermissionMode(filePath) {
  return transcriptList(filePath)?.permissionMode || null;
}

// Sender→recipient edges from SendMessage tool calls. The sender is the
// session carrying the edge; `recipient` is the raw alias from the tool
// input (team agent name), left unresolved so consumers can match it
// against agentName/name/agentId. Edges without a resolvable recipient
// (e.g. shutdown_response replies keyed by request_id) are skipped.
function getSendMessageEdges(filePath) {
  return transcriptList(filePath)?.edges.map(item => item.edge) || [];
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

function transcriptList(filePath) {
  return getTranscriptAggregate(filePath)?.displayList;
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
  return extractGitEventsFromCalls(transcriptList(sessionFilePath)?.gitCalls, context, contextKey, toolCallGitEvents);
}

// ─── Project & Subagent Discovery I/O ──────────────────────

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

function claudeProjectDirName(projectPath) {
  if (!_scan) return _projectDirNames.resolve(projectPath);
  if (!_scan.projects.has(projectPath)) _scan.projects.set(projectPath, _projectDirNames.resolve(projectPath));
  return _scan.projects.get(projectPath);
}

// The cwd recorded in a transcript, for project directories the history map
// does not name.
function transcriptCwd(filePath) {
  return transcriptList(filePath)?.cwds[0]?.cwd || null;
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
    meta = parseSubAgentMeta(JSON.parse(fs.readFileSync(metaPath, 'utf-8')));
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

function applyT3LineageToClaudeSessions(sessions) {
  const candidates = sessions.filter(session => session?.sessionId && !session.parentSessionId);
  if (candidates.length === 0) return sessions;
  return applyT3Lineage(sessions, readT3Lineage('claudeAgent', candidates.map(session => session.sessionId)));
}

// ─── Adapter class ────────────────────────────────────

function createListScan() {
  return {
    stats: new Map(), identities: new Map(), aggregates: new Map(), memos: new Map(),
    listings: new Map(), contexts: new Map(), projects: new Map(),
    syncFiles: 0, deadline: performance.now() + TRANSCRIPT_SLICE_MS,
  };
}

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
    return hasRegistryProcessChanged(this.registryFiles, this.readProcess);
  }

  crewProcessFloor(sessionId, turnStartedAt = 0) {
    return crewProcessFloor(this.registry, sessionId, turnStartedAt);
  }

  crewEnded({ agentId, workflowId, parentSessionId, rootSessionId, teamName, lastActivity }) {
    return isCrewItemEnded(this.crews.get(parentSessionId)?.items, {
      agentId,
      workflowId,
      teamName,
      lastActivity,
      rootProcessFloor: this.crewProcessFloor(rootSessionId, this.crews.get(rootSessionId)?.turnStartedAt),
    });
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
    return isRegistrySettled(this.registry, session, candidate => this.crewEnded(candidate));
  }

  mainTurn(file, sessionId, record) {
    const turn = getTranscriptTurn(file);
    for (const key of turn?.mcpJobs || []) this.jobLeads.set(key, sessionId);
    trimCache(this.jobLeads, 4096);
    const state = getClaudeTurnState(file, turn);
    return applyRegistryToTurnState(turn, state, record);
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
    const { files, byId: registry } = readSessionRegistry(
      SESSIONS_DIR, this.registryFiles, this.registry, this.readProcess, now, now - activeThresholdMs,
    );
    this.registryFiles = files;
    this.registry = registry;
    const t3Titles = new Map([
      ...readT3RenamedTitles('claudeAgent', [...registry.values()].filter(r => r.t3).map(r => r.sessionId), { source: 't3' }),
      ...readT3RenamedTitles('claudeAgent', [...registry.values()].filter(r => r.hobotnica).map(r => r.sessionId), { source: 'hobotnica' }),
    ]);
    const t3ActiveDelegates = readT3ActiveDelegates();
    const teamMembership = _teamsStore.readTeamMembership();
    this.processLeads = new Map(_teamsStore.getLeads());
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
    return projectClaudeExecution(sessions, _adapterShutdown ? [] : _tasksStore.readActiveTaskGroups(sessions))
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
          const decodedProject = resolveProjectPathFromMap(
            projectPathMap, encodedProject, () => transcriptCwd(parentSessionFile),
          );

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
            const parentAgentId = resolveSubAgentParentId(meta, agentId, flat.names, parents);
            const launch = matchSubAgentLaunch({
              meta,
              parentAgentId,
              agentLaunches,
              getParentLaunches: id => getAgentLaunches(path.join(subagentsDir, `agent-${id}.jsonl`)),
              getFirstPromptHash: () => transcriptList(filePath)?.firstPromptHash,
            });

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
          const project = identity?.project || resolveProjectPathFromMap(
            projectPathMap, projDir.name, () => transcriptCwd(filePath),
          );
          const detail = getSubAgentDetail(filePath, project);
          const sessionName = record?.name || null;
          const teamName = sessionName ? teamMembership.get(sessionName) || null : null;
          const naming = sessionNaming(record, t3Titles);
          const permissionMode = getPermissionMode(filePath);
          const teamLead = record && _teamsStore.getLeads().get(`${record.pid}:${record.procStart}`) === sessionId;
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
    return collectClaudeWatchPaths({
      claudeDir: CLAUDE_DIR,
      historyFile: HISTORY_FILE,
      sessionsDir: SESSIONS_DIR,
      teamsDir: TEAMS_DIR,
      sessions,
      projectDirName: claudeProjectDirName,
    });
  }

  // ─── Teams/tasks (Claude-only) ──────────────────────

  getTeams() {
    if (_adapterShutdown) return [];
    return _teamsStore.getTeams();
  }

  getTasks() {
    if (_adapterShutdown) return [];
    return _tasksStore.readTaskGroups();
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
      _teamsStore.invalidate();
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
    _tasksStore.clear();
    clearTranscriptAggregateCache();
    clearDerivedMemo();
    _orphanScanCache.filesByProjectDir.clear();
    _orphanScanCache.projectDirMtimes.clear();
    _orphanScanCache.subagentActivityBySessionDir.clear();
    _crewDirectories.clear();
    _teamsStore.invalidate();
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
      teamMembershipWarnings: _teamsStore.getWarningsCount(),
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
