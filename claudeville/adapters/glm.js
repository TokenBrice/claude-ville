/**
 * GLM agent adapter (glm-cc-mcp)
 * Data source: ~/.local/state/glm-cc-mcp/ (GLM_CC_STATE_DIR)
 *
 * The glm-cc-mcp server runs every GLM agent as a headless Claude Code
 * (`claude -p` against z.AI's Anthropic-compatible endpoint) in a jail whose
 * CLAUDE_CONFIG_DIR is private to the thread, so no transcript reaches
 * ~/.claude. Its state directory is the only record:
 *
 *   journal.jsonl                    job events (queued / started / finished /
 *                                    cancelled), framed `\n{…}\n`, shared by
 *                                    every server
 *   jobs/<job_id>/mission.txt        the prompt the caller sent
 *   threads/<thread_id>.json         the thread: Claude Code's session id and
 *                                    the cwd it runs in
 *   threads/<thread_id>/home/projects/<cwd slug>/<session>.jsonl
 *                                    Claude Code's own transcript, appended live
 *
 * One thread is one villager: `continue` resumes the same Claude Code session.
 * The journal says whether a job runs, ended or failed; the transcript is read
 * with the Claude adapter's own path-based readers, by its pathname — but the
 * pathname is validated on every use (the exact expected path under the
 * resolved state root, a regular file, no symlink anywhere on the chain) and
 * every single read is bracketed by a dev/ino check that fails closed and
 * purges the shared caches. Nothing a jailed agent plants in the thread home
 * — the one directory it may write — can steer a read anywhere else, except
 * by winning a double swap around one read: a known, accepted risk (display
 * only, local, and it must beat both checks of that one bracket).
 */
const fs = require('fs');
const { cachedStateQuery, resolveSourceDbPaths, stateDbWatchPaths } = require('./lib/t3StateDb');
const { normalizedIdsKey } = require('./lib/t3Lineage');
const { createClaudeMcpRecordApplier, createMcpJournal, groupStartedJobs } = require('./lib/mcpJournal');
const { readTranscriptUsage } = require('./lib/fileCursor');
const { t3ProviderAliases } = require('./lib/providerIdentity');
const path = require('path');
const os = require('os');
const { claudeTranscript } = require('./claude');
const { deriveTurnState, selectPendingTool, toEpochMs } = require('./turnState');
const { pickDialogue } = require('./dialogue');
const { normalizeProjectPath } = require('./gitEvents');
const { createGlmTranscript, summarizeGlmCommand } = require('./lib/glmTranscript');
const {
  cleanT3UserPrompt,
  readT3AcpGlmSessionDetail,
  readT3AcpGlmSessions,
  readT3ActiveDelegates,
  readT3Lineage,
  readT3RenamedTitles,
  t3StateDbExists,
} = require('./t3code');
const {
  createDetailResponse,
  recentMcpJobs,
  mcpJobOwnerAlive,
  noteReadFailure,
  TORN_JSON,
  sessionFileReadFailed,
  sessionFromFiles,
  readHeadText,
  statCacheKey,
  sameStateVersion,
  fileSignature,
  summarizeToolInput,
  trimCache,
  mtimeOf,
  safeJsonParse,
  stripSessionIdPrefix,
} = require('./shared');
const { contextWindowForModel } = require('../src/config/models.generated.js');

const STATE_DIR = process.env.CLAUDEVILLE_GLM_STATE_DIR
  || process.env.GLM_CC_STATE_DIR
  || path.join(os.homedir(), '.local', 'state', 'glm-cc-mcp');
const JOURNAL_FILE = path.join(STATE_DIR, 'journal.jsonl');
const JOBS_DIR = path.join(STATE_DIR, 'jobs');
const THREADS_DIR = path.join(STATE_DIR, 'threads');
// What Hobotnica calls the GLM agent whose session files are read below.
const HOBOTNICA_GLM_PROVIDERS = t3ProviderAliases('zai');
const ACP_JSON_MAX_BYTES = 16 * 1024 * 1024;
const ACP_EXIT_CODE_RE = /(?:^|\n)Exit code:\s*(\d+)\b/i;

function acpGlmSessionDir() {
  return process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR
    || path.join(os.homedir(), '.local', 'state', 'glm-acp-agent', 'sessions');
}


// Ids the server mints (`<prefix>_<base36 ms>_<8 hex>`); anything else in the
// journal never becomes a path.
const JOB_ID = /^glm_[a-z0-9]+_[0-9a-f]{8}$/;
const THREAD_ID = /^glmth_[a-z0-9]+_[0-9a-f]{8}$/;
const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MISSION_HEAD_BYTES = 4096;
// A thread file names a session id and a cwd — a few hundred bytes. 64 KiB is
// two orders of headroom, and anything larger is rejected unread instead of
// stalling the scan.
const METADATA_MAX_BYTES = 64 * 1024;
const CACHE_MAX = 256;
const FAILED_STATUSES = new Set(['failed', 'timeout', 'crashed']);

const _threadFiles = new Map();
const _missions = new Map();
const _byModelUsageCache = new Map();
const BY_MODEL_USAGE_ID_WINDOW = 64;

function readNumericUsageField(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of keys) {
    const val = obj[key];
    if (val != null && val !== '' && typeof val !== 'boolean') {
      const n = Number(val);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return null;
}

function isModelStub(model) {
  if (typeof model !== 'string') return false;
  const trimmed = model.trim().toLowerCase();
  return !trimmed || trimmed === '<synthetic>' || trimmed === 'synthetic';
}

function cloneByModelState(sum) {
  const byModel = Object.create(null);
  for (const [name, bucket] of Object.entries(sum.byModel)) {
    byModel[name] = { ...bucket };
  }
  return {
    byModel,
    usageById: new Map([...sum.usageById.entries()].map(([id, entry]) => [id, { ...entry }])),
    lastModel: sum.lastModel,
  };
}

function addGlmByModelLine(sum, line) {
  const entry = safeJsonParse(line);
  const msg = entry?.message;
  if (!msg?.usage || entry.isVirtual || isModelStub(msg.model || entry.model)) return;
  const usage = msg.usage;
  const input = readNumericUsageField(usage, ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens']);
  const output = readNumericUsageField(usage, ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens']);
  const cacheRead = readNumericUsageField(usage, ['cache_read_input_tokens', 'cacheReadInputTokens', 'cache_read', 'cached_input_tokens']);
  const cacheCreate = readNumericUsageField(usage, ['cache_creation_input_tokens', 'cacheCreationInputTokens', 'cache_create_tokens', 'cache_write']);
  const id = typeof msg.id === 'string' && msg.id ? msg.id : null;
  const previous = id ? sum.usageById.get(id) ?? null : null;
  const longWrites = readNumericUsageField(usage.cache_creation, ['ephemeral_1h_input_tokens']) ?? (previous?.cacheCreate1h ?? 0);
  const shortWrites = readNumericUsageField(usage.cache_creation, ['ephemeral_5m_input_tokens'])
    ?? ((previous?.cacheCreate ?? 0) - (previous?.cacheCreate1h ?? 0));
  const writes = cacheCreate ?? (shortWrites + longWrites);
  const model = (typeof msg.model === 'string' && msg.model.trim())
    || (typeof entry.model === 'string' && entry.model.trim())
    || previous?.model
    || sum.lastModel
    || null;
  if (model) sum.lastModel = model;
  const contribution = {
    model,
    input: input ?? previous?.input ?? 0,
    output: output ?? previous?.output ?? 0,
    cacheRead: cacheRead ?? previous?.cacheRead ?? 0,
    cacheCreate: writes,
    cacheCreate1h: Math.max(0, Math.min(longWrites, writes)),
  };
  if (id) {
    sum.usageById.delete(id);
    sum.usageById.set(id, contribution);
    while (sum.usageById.size > BY_MODEL_USAGE_ID_WINDOW) {
      sum.usageById.delete(sum.usageById.keys().next().value);
    }
  }
  adjustGlmBucket(sum.byModel, previous, -1);
  adjustGlmBucket(sum.byModel, contribution, 1);
}

function adjustGlmBucket(byModel, contribution, sign) {
  const model = contribution?.model;
  if (!model || model.length > 128) return;
  if (!Object.hasOwn(byModel, model)) {
    if (sign < 0 || Object.keys(byModel).length >= 64) return;
    byModel[model] = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0 };
  }
  const bucket = byModel[model];
  for (const field of Object.keys(bucket)) bucket[field] += sign * contribution[field];
  if (sign < 0 && !Object.values(bucket).some(Boolean)) delete byModel[model];
}

function readGlmByModel(filePath) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }
  const { usage } = readTranscriptUsage(
    _byModelUsageCache,
    filePath,
    stat,
    () => ({ byModel: Object.create(null), usageById: new Map(), lastModel: null }),
    addGlmByModelLine,
    CACHE_MAX,
    { clone: cloneByModelState },
  );
  if (!usage?.byModel) return null;
  const entries = Object.entries(usage.byModel).filter(([, part]) =>
    part.input >= 0 && part.output >= 0 && part.cacheRead >= 0 && part.cacheCreate >= 0
    && (part.input || part.output || part.cacheRead || part.cacheCreate));
  return entries.length ? Object.fromEntries(entries.map(([name, part]) => [name, { ...part }])) : null;
}

function readGlmTokenUsage(target, model) {
  if (!target) return null;
  return readTranscript(target, (f) => {
    const tokenUsage = claudeTranscript.tokenUsage(f, model, 'zai');
    if (!f || !tokenUsage || tokenUsage.byModel || tokenUsage.availability === 'unavailable') return tokenUsage;
    const byModel = readGlmByModel(f);
    return byModel ? { ...tokenUsage, byModel } : tokenUsage;
  });
}

// ─── Journal ────────────────────────────────────────────

const journal = createMcpJournal(JOURNAL_FILE, {
  source: 'glm',
  project: groupStartedJobs,
  applyRecord: createClaudeMcpRecordApplier({
    jobIdPattern: JOB_ID,
    threadIdPattern: THREAD_ID,
    endEvents: new Set(['finished', 'cancelled']),
    applyEnd(job, record) {
      job.status = String(record.status || record.event);
    },
  }),
});

// ─── Thread transcript ──────────────────────────────────

// The state root as the kernel resolves it. Everything below it is written by
// the GLM server; the only jail-writable part of it is a thread's home.
let _stateRoot = null;
function stateRoot() {
  if (!_stateRoot) {
    try {
      _stateRoot = fs.realpathSync(STATE_DIR);
    } catch {
      return STATE_DIR;
    }
  }
  return _stateRoot;
}

// The thread file names Claude Code's session and the cwd it runs in (a
// worktree when the job asked for one), which together place the transcript.
// It is server-written, but it is still read defensively: a link or a device
// planted where it belongs is never opened, a regular file only, and never
// more than METADATA_MAX_BYTES — an oversized file is rejected unread and a
// type swap between lstat and open cannot block (O_NONBLOCK).
function readThreadMetadata(threadFile, lstat) {
  if (!lstat.isFile() || lstat.size > METADATA_MAX_BYTES) return null;
  let fd;
  try {
    fd = fs.openSync(threadFile, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !sameStateVersion(lstat, stat)) return null;
    const length = Math.min(stat.size, METADATA_MAX_BYTES);
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, 0);
    return JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } catch (error) {
    noteReadFailure(error, threadFile);
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// ─── Transcript validation ──────────────────────────────

// The file must be, right now, exactly the expected regular file: `lstat`
// must report a regular inode where the transcript belongs (a link or a
// device planted there is never read), and the fully resolved path must
// equal the expected path, so no symlink sits anywhere on the chain — the
// thread home is jail-writable, so any link below the state root is planted.
function transcriptIdentityAt(file) {
  try {
    const lstat = fs.lstatSync(file);
    if (!lstat.isFile()) return null;
    if (fs.realpathSync(file) !== file) return null;
    return { dev: lstat.dev, ino: lstat.ino };
  } catch (error) {
    noteReadFailure(error, file);
    return null;
  }
}

// A transcript becomes a validated target: the exact expected path under the
// resolved state root, checked on every use. Nothing about the target is
// cached across uses, so a transcript created or replaced since the last scan
// is discovered (or rejected) on the next one.
function transcriptTarget(threadId, thread) {
  const file = path.join(
    stateRoot(), 'threads', threadId, 'home', 'projects',
    claudeTranscript.encodeProjectDir(thread.cwd),
    `${thread.claude_session}.jsonl`,
  );
  const identity = transcriptIdentityAt(file);
  if (!identity) {
    // Rejection here never reaches readTranscript's brackets, so the purge
    // both of those branches perform happens now: a link or non-regular file
    // planted where the transcript belongs must not keep the cached data and
    // pending scans of the pathname it displaced.
    claudeTranscript.invalidate(file);
    _byModelUsageCache.delete(file);
    return { file, target: null };
  }
  return { file, target: { file, dev: identity.dev, ino: identity.ino } };
}

// Only the parsed thread metadata is cached; the transcript it names is
// validated on every use, so a file created or replaced since the last scan
// is discovered (or rejected) on the next one.
function transcriptLookup(threadId) {
  const threadFile = path.join(THREADS_DIR, `${threadId}.json`);
  let lstat;
  let key;
  try {
    lstat = fs.lstatSync(threadFile);
    key = statCacheKey(threadFile, lstat);
  } catch (error) {
    noteReadFailure(error, threadFile);
    return {};
  }
  const cached = _threadFiles.get(threadId);
  let thread = cached?.key === key ? cached.thread : undefined;
  if (thread === undefined) {
    thread = readThreadMetadata(threadFile, lstat);
    if (thread === undefined) return {};
    _threadFiles.delete(threadId);
    _threadFiles.set(threadId, { key, thread });
    trimCache(_threadFiles, CACHE_MAX);
  }
  if (!(SESSION_UUID.test(thread?.claude_session) && typeof thread.cwd === 'string' && thread.cwd)) return {};
  return transcriptTarget(threadId, thread);
}

// The readers take the transcript's pathname, and every single read is
// bracketed: the file's dev/ino must equal the validated identity immediately
// before and after the reader runs. A mismatch means the path was swapped
// around the read, so the read never happened — its result is dropped, every
// Claude cache entry keyed by the path is purged synchronously (a pending
// async scan for it can no longer publish), and the caller sees the readers'
// own no-file behaviour. Residual risk, known and accepted: an attacker who
// swaps the transcript aside and restores the real file inside the reader's
// own open wins that one race — the outside content is displayed, and until
// the transcript next changes it may keep being served from the shared cache
// it entered. It is display-only, local (the jailed agent has no network and
// cannot read the browser), and it must beat both checks of a single bracket;
// every read the bracket rejects is purged and never published.
function readTranscript(target, read) {
  if (!target) return read(null);
  const file = target.file;
  const intact = (identity) => identity && identity.dev === target.dev && identity.ino === target.ino;
  if (!intact(transcriptIdentityAt(file))) {
    claudeTranscript.invalidate(file);
    _byModelUsageCache.delete(file);
    return read(null);
  }
  let result;
  try {
    result = read(file);
  } catch {
    return read(null);
  }
  if (!intact(transcriptIdentityAt(file))) {
    claudeTranscript.invalidate(file);
    _byModelUsageCache.delete(file);
    return read(null);
  }
  return result;
}

function readMission(jobId) {
  const file = path.join(JOBS_DIR, jobId, 'mission.txt');
  const key = fileSignature(file);
  const cached = _missions.get(jobId);
  if (cached?.key === key) return cached.mission;
  const text = readHeadText(file, MISSION_HEAD_BYTES).trim();
  if (sessionFileReadFailed(file)) return null;
  const mission = text ? text.slice(0, 200) : null;
  _missions.set(jobId, { key, mission });
  trimCache(_missions, CACHE_MAX);
  return mission;
}

// ─── Session assembly ───────────────────────────────────

function buildSession(threadId, jobs, { now, activeThresholdMs }) {
  const job = jobs[jobs.length - 1];
  // A completed job's last activity is its end record, so its expiry is
  // decided before the thread's metadata or transcript is ever read.
  if (job.endedAt != null && now - job.endedAt > activeThresholdMs) return null;
  const live = !job.endedAt && mcpJobOwnerAlive(job);
  const { file, target } = transcriptLookup(threadId);
  const threadFile = path.join(THREADS_DIR, `${threadId}.json`);
  const lastActivity = job.endedAt || Math.max(job.startedAt, target ? mtimeOf(file) : 0);
  // A live job stays however quiet it is: a long model call or build writes
  // nothing until it ends.
  if (!live && now - lastActivity > activeThresholdMs) return null;

  const sessionId = `zai-${threadId}`;
  const project = job.workspace || null;
  const summary = readTranscript(target, f => claudeTranscript.summary(f, project));
  const model = summary.model || job.model || 'glm';
  const projection = readTranscript(target, f => claudeTranscript.projection(f, project, model, 'zai'));
  // Claude Code prices a GLM model it does not know; the registry's z.AI rate
  // estimates the cost instead.
  delete projection.cost;
  delete projection.estimatedCost;
  let turn;
  if (job.endedAt) {
    turn = { ...deriveTurnState({ turnEnded: true, turnEndedAt: job.endedAt }), turnStartedAt: job.startedAt };
  } else if (!live) {
    // No end record and no server: it stopped, and nothing says how.
    turn = { ...deriveTurnState({ known: false }), turnStartedAt: job.startedAt };
  } else {
    turn = readTranscript(target, f => claudeTranscript.turnState(f, null, now));
    // The server says the job runs; before Claude Code's first answer the
    // transcript cannot, and a continued thread still carries the previous
    // job's closed turn until the new job writes.
    if (turn.turnState === 'unknown'
      || (turn.turnState === 'awaiting_input' && turn.awaitingSince != null && turn.awaitingSince < job.startedAt)) {
      turn = { ...deriveTurnState({}), turnStartedAt: job.startedAt };
    }
  }
  const failed = FAILED_STATUSES.has(job.status);

  return sessionFromFiles({
    ...projection,
    ...turn,
    sessionId,
    provider: 'zai',
    agentId: threadId,
    agentType: 'main',
    agentName: [...jobs].reverse().find(item => item.label)?.label || null,
    headless: true,
    model,
    reasoningEffort: job.effort,
    status: 'active',
    lastActivity,
    project,
    lastTool: summary.lastTool,
    lastToolInput: summary.lastToolInput,
    lastMessage: summary.lastMessage,
    lastPrompt: projection.lastPrompt || readMission(job.jobId),
    turnStartedAt: turn.turnStartedAt || job.startedAt,
    lastTurnDurationMs: job.durationMs ?? projection.lastTurnDurationMs ?? null,
    // The server's own failure record closes the turn in error.
    apiError: failed
      ? { kind: job.errorKind || job.status, status: null, at: job.endedAt }
      : (job.endedAt ? null : turn.apiError || null),
    dialogue: summary.dialogue,
    tokenUsage: readGlmTokenUsage(target, model),
    lastResults: readTranscript(target, f => claudeTranscript.toolResults(f, sessionId)),
    gitEvents: target ? readTranscript(target, f => claudeTranscript.gitEvents(f, { provider: 'zai', sessionId, project })) : [],
    subagentKind: 'mcp',
    parentSessionId: null,
  }, JOURNAL_FILE, file, sessionFileReadFailed(threadFile, TORN_JSON) ? null : threadFile, path.join(JOBS_DIR, job.jobId, 'mission.txt'));
}

// ─── Standalone ACP GLM JSON sessions ──────────────────

const _acpJsonCache = new Map();

function parseAcpToolArgs(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === 'object') return rawArgs;
  if (typeof rawArgs === 'string') {
    const parsed = safeJsonParse(rawArgs);
    return parsed && typeof parsed === 'object' ? parsed : { raw: rawArgs };
  }
  return {};
}

function readStandaloneAcpJsonFile(filePath, lstat, detail = false) {
  if (!lstat?.isFile() || lstat.size > ACP_JSON_MAX_BYTES) return null;
  const key = statCacheKey(filePath, lstat);
  const cached = _acpJsonCache.get(filePath);
  if (cached?.key === key && (!detail || cached.parsed?.detail)) {
    _acpJsonCache.delete(filePath);
    _acpJsonCache.set(filePath, cached);
    return cached.parsed;
  }

  let data = null;
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !sameStateVersion(lstat, stat)) return null;
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buffer, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset !== stat.size || !sameStateVersion(stat, fs.fstatSync(fd))) return null;
    data = JSON.parse(buffer.toString('utf8', 0, offset));
  } catch (error) {
    noteReadFailure(error, filePath);
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }

  // Standalone ACP persists a single JSON object, not an append-only
  // journal. Keep timing hints only across growth of the same snapshot.
  const prior = cached?.stat;
  const continued = prior && prior.dev === lstat.dev && prior.ino === lstat.ino
    && prior.size <= lstat.size && prior.mtimeMs <= lstat.mtimeMs;
  const parsed = reduceStandaloneAcpJson(filePath, data, lstat.mtimeMs, continued ? cached.parsed : null, detail);
  _acpJsonCache.delete(filePath);
  _acpJsonCache.set(filePath, { key, stat: lstat, parsed });
  trimCache(_acpJsonCache, CACHE_MAX);
  return parsed;
}

function reduceStandaloneAcpJson(filePath, data, mtimeMs, previous, detail) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.messages)) return null;
  // Filter out empty ~4.9 KB T3 capability probe files that contain only
  // system messages and no user/assistant conversation turns.
  const hasConversation = data.messages.some(m => m && (m.role === 'user' || m.role === 'assistant'));
  if (!hasConversation) return null;

  const fallbackId = path.basename(filePath, '.json');
  const rawNativeId = typeof data.sessionId === 'string' && data.sessionId.trim()
    ? data.sessionId.trim()
    : fallbackId;
  if (!rawNativeId || rawNativeId.includes('/') || rawNativeId.includes('\\') || rawNativeId.includes('\0')) return null;

  const nativeId = rawNativeId;
  const sessionId = `zai-${nativeId}`;
  const model = (typeof data.model === 'string' && data.model.trim()) || 'glm';
  const rawThought = typeof data.thoughtLevel === 'string' ? data.thoughtLevel.trim().toLowerCase() : '';
  const reasoningEffort = rawThought || null;
  const rawCwd = typeof data.cwd === 'string' && data.cwd.trim() ? data.cwd.trim() : null;
  const project = rawCwd ? (normalizeProjectPath(rawCwd) || rawCwd) : null;
  const agentName = typeof data.title === 'string' && data.title.trim() ? data.title.trim().slice(0, 128) : null;
  const lastActivity = Math.max(toEpochMs(data.updatedAt) || 0, Number(mtimeMs) || 0);
  const previousTimes = previous?.nativeId === nativeId ? previous.callTimes : null;
  const callTimes = new Map();

  const transcript = createGlmTranscript({ sessionId, project, alternatePathField: 'Path' });
  const detailMessages = detail ? [] : null;
  const callsById = new Map();
  const pendingCalls = new Map();

  let lastPrompt = null;
  let lastNonSystemRole = null;
  let lastAssistantHadTools = false;
  let msgSeq = 0;
  let lastCommandAt = 0;

  for (const msg of data.messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role;
    const messageTs = toEpochMs(msg.timestamp) || toEpochMs(msg.createdAt);
    if (role === 'system') continue;
    lastNonSystemRole = role;
    const ts = messageTs || lastActivity;
    msgSeq += 1;

    if (role === 'user') {
      const content = typeof msg.content === 'string'
        ? msg.content
        : (Array.isArray(msg.content)
          ? msg.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
          : '');
      const cleaned = cleanT3UserPrompt(content);
      if (cleaned) {
        lastPrompt = cleaned;
        detailMessages?.push({ role: 'user', text: cleaned.slice(0, 1200), ts });
      }
      pendingCalls.clear();
      continue;
    }

    if (role === 'assistant') {
      transcript.addDialogue('thinking', msg.reasoning_content, ts, `msg-${msgSeq}-think`);
      if (typeof msg.content === 'string' && msg.content.trim()) {
        detailMessages?.push({ role: 'assistant', text: msg.content.trim().slice(0, 1600), ts });
        transcript.addDialogue('assistant', msg.content, ts, `msg-${msgSeq}-text`);
      }

      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      lastAssistantHadTools = toolCalls.length > 0;
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i];
        const toolName = String(tc?.function?.name || tc?.name || '').trim();
        if (!toolName) continue;
        const lowerTool = toolName.toLowerCase();
        const args = parseAcpToolArgs(tc?.function?.arguments ?? tc?.arguments ?? tc?.input);
        const callId = typeof tc.id === 'string' && tc.id ? tc.id : `call-${msgSeq}-${i}`;
        let summary;
        let command = '';

        if (lowerTool === 'todowrite' && Array.isArray(args.todos)) {
          summary = transcript.addTodos(args.todos, ts, callId);
        } else if (lowerTool === 'run_command' || lowerTool === 'bash') {
          command = typeof args.command === 'string'
            ? args.command
            : (typeof args.CommandLine === 'string' ? args.CommandLine : (typeof args.cmd === 'string' ? args.cmd : ''));
          summary = command ? summarizeGlmCommand(command) : '';
          if (command) {
            const previousTime = previousTimes?.get(callId);
            const startedAt = messageTs || previousTime?.startedAt
              || Math.max(lastActivity, lastCommandAt + 1);
            callTimes.set(callId, { startedAt });
            lastCommandAt = Math.max(lastCommandAt, startedAt);
          }
        } else {
          transcript.addToolPath(lowerTool, args, ts);
          summary = summarizeToolInput(args, { maxLength: 160 }) || '';
        }

        transcript.addTool(toolName, summary, ts);
        callsById.set(callId, { toolName, command, summary, messageTs });
        pendingCalls.set(callId, { toolName, ts });
      }
      continue;
    }

    if (role === 'tool') {
      const callId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : null;
      if (callId) pendingCalls.delete(callId);
      const call = callId ? callsById.get(callId) : null;
      const content = typeof msg.content === 'string' ? msg.content : '';
      if (call && ['run_command', 'bash'].includes(call.toolName.toLowerCase())) {
        const exitMatch = content.match(ACP_EXIT_CODE_RE);
        const exitCode = exitMatch ? Number(exitMatch[1]) : null;
        const timing = callTimes.get(callId);
        const previousTime = previousTimes?.get(callId);
        const completedAt = messageTs || timing?.completedAt || previousTime?.completedAt
          || Math.max(timing?.startedAt || 0, lastActivity);
        if (timing) {
          timing.completedAt = completedAt;
          lastCommandAt = Math.max(lastCommandAt, completedAt);
        }
        transcript.completeCommand({
          tool: call.toolName,
          summary: call.summary,
          command: call.command,
          callId,
          startedAt: timing?.startedAt,
          completedAt,
          // Session activity can move on unrelated appends.
          identityTs: call.messageTs || messageTs || 0,
          exitCode,
          exitCodeSource: 'exit',
          noOutput: !content.replace(ACP_EXIT_CODE_RE, '').replace(/^(?:STDOUT|STDERR):\s*/gim, '').trim(),
          output: content,
        });
      }
    }
  }

  const {
    dialogueCandidates, workingSet, lastResults, gitEvents, toolHistory, todos, lastTool, lastToolInput, lastMessage,
  } = transcript.finish();

  let turn;
  const selectedPending = selectPendingTool(
    [...pendingCalls.values()].map(call => ({ tool: call.toolName, ts: call.ts })),
    'zai',
  );
  if (selectedPending) {
    turn = deriveTurnState({ pendingTool: selectedPending.tool, pendingSince: selectedPending.ts, provider: 'zai' });
  } else if (lastNonSystemRole === 'assistant' && !lastAssistantHadTools) {
    turn = deriveTurnState({ turnEnded: true, turnEndedAt: lastActivity });
  } else {
    turn = deriveTurnState({ turnEnded: false });
  }

  return {
    nativeId,
    callTimes,
    filePath,
    lastActivity,
    dialogueCandidates,
    session: {
      sessionId,
      provider: 'zai',
      agentId: nativeId,
      agentType: 'main',
      agentName,
      userNamed: Boolean(agentName && (data.titleRenamed === true || data.userNamed === true)),
      headless: false,
      model,
      reasoningEffort,
      status: 'active',
      lastActivity,
      project,
      ...turn,
      turnStartedAt: null,
      lastTurnDurationMs: null,
      apiError: null,
      lastTool,
      lastToolInput,
      lastMessage,
      lastPrompt,
      dialogue: null,
      workingSet,
      lastResults,
      gitEvents,
      todos,
      tokenUsage: null,
      contextWindowMax: contextWindowForModel(model, 'zai') || 1_000_000,
      parentSessionId: null,
      subagentKind: null,
      signalSource: 'transcript',
    },
    detail: detail ? createDetailResponse({
      provider: 'zai',
      sessionId,
      project: project || '',
      agentName,
      toolHistory,
      messages: detailMessages.slice(-50),
      tokenUsage: null,
      gitEvents,
    }) : null,
  };
}

function readStandaloneAcpGlmSessions(activeThresholdMs, { now = Date.now(), excludeNativeIds = new Set() } = {}) {
  const dir = acpGlmSessionDir();
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    noteReadFailure(error, dir);
    return [];
  }

  const threshold = activeThresholdMs == null ? null : Math.max(0, Number(activeThresholdMs) || 0);
  const sessions = [];
  for (const entry of entries) {
    if (!entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    const baseId = entry.name.slice(0, -'.json'.length).toLowerCase();
    if (excludeNativeIds.has(baseId)) continue;
    const filePath = path.join(dir, entry.name);
    let lstat;
    try {
      lstat = fs.lstatSync(filePath);
    } catch (error) {
      noteReadFailure(error, filePath);
      continue;
    }
    if (!lstat.isFile()) continue;
    if (threshold != null && now - lstat.mtimeMs > threshold) continue;
    const record = readStandaloneAcpJsonFile(filePath, lstat);
    if (!record) continue;
    if (excludeNativeIds.has(record.nativeId.toLowerCase())) continue;
    if (threshold != null && now - record.lastActivity > threshold) continue;
    const dialogue = pickDialogue(record.dialogueCandidates, { now });
    sessions.push(sessionFromFiles({
      ...record.session,
      dialogue: dialogue ? { ...dialogue } : null,
      workingSet: record.session.workingSet.map(item => ({ ...item })),
      lastResults: record.session.lastResults.map(item => ({ ...item })),
      gitEvents: record.session.gitEvents.slice(),
      todos: record.session.todos.map(item => ({ ...item })),
    }, filePath));
  }
  // The files name no parent. Hobotnica knows which lead started each one.
  const ids = sessions.map(session => session.agentId);
  const lineage = readT3Lineage(HOBOTNICA_GLM_PROVIDERS, ids);
  const titles = readT3RenamedTitles(HOBOTNICA_GLM_PROVIDERS, ids);
  for (const session of sessions) {
    const id = session.agentId.toLowerCase();
    const link = lineage.get(id);
    if (titles.has(id)) {
      session.agentName = titles.get(id);
      session.userNamed = true;
    }
    if (!link) continue;
    session.parentSessionId = link.parentSessionId;
    session.agentType = 'sub-agent';
    session.subagentKind = 'delegate';
    session.headless = true;
    if (!session.userNamed) session.agentName = link.title || session.agentName;
  }
  return sessions;
}

function readStandaloneAcpGlmDetail(nativeId, project = null) {
  const cleanId = String(nativeId || '').trim();
  if (!cleanId || cleanId.includes('/') || cleanId.includes('\\') || cleanId.includes('\0') || cleanId === '.' || cleanId === '..') {
    return null;
  }
  const dir = acpGlmSessionDir();
  const filePath = path.join(dir, `${cleanId}.json`);
  let lstat;
  try {
    lstat = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  const record = readStandaloneAcpJsonFile(filePath, lstat, true);
  if (!record) return null;
  return {
    ...record.detail,
    project: record.detail.project || project || '',
    toolHistory: record.detail.toolHistory.map(item => ({ ...item })),
    messages: record.detail.messages.map(item => ({ ...item })),
    gitEvents: record.detail.gitEvents.slice(),
  };
}

// A bulk thread metadata refresh can make every finished job look recent.
// Scope the shared projection reader's dirty thread set before it ranks
// turn items. Schemas without run clocks use the reader's own
// thread/provider cutoff. Both paths leave detail queries unrestricted.
function scopeGlmDiscovery(dbPath, cutoffMs, key, children) {
  return cachedStateQuery(dbPath, `glmDiscoveryScope:${key}`, (db, schema) => {
    const discovery = db.glmDiscovery;
    const runs = schema.columns.get('orchestration_v2_projection_runs');
    const threads = schema.columns.get('orchestration_v2_projection_threads');
    const provider = ['default_provider', 'provider_instance_id'].find(name => threads?.has(name));
    if (!provider || !runs?.has('completed_at') || !runs.has('status')) return discovery;
    const cached = discovery.get(key);
    const reuse = cached && (cached.cutoffMs === null || cutoffMs >= cached.cutoffMs);
    const dirty = reuse ? cached.dirty : null;
    if (dirty && !dirty.size) return discovery;
    if (dirty) {
      // Refresh child links even when the parent itself just expired.
      for (const record of cached.records) if (dirty.has(record.parentThreadId)) dirty.add(record.threadId);
    }

    // Exclude a thread only if every run is terminal and expired. A quiet
    // live run or a missing completion stamp must still reach discovery.
    // A delegate can also hold a finished parent open.
    const params = dirty ? [JSON.stringify([...dirty])] : [];
    params.push(cutoffMs - 1);
    if (children.length) params.push(JSON.stringify(children));
    const candidates = db.prepare(`
      WITH candidates AS (
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE ${dirty ? 'thread_id IN (SELECT value FROM json_each(?)) AND' : ''}
          (${provider} LIKE '%glm%' OR (json_valid(payload_json) AND json_extract(payload_json, '$.modelSelection.model') LIKE '%glm%'))
      )
      SELECT thread_id FROM candidates
      EXCEPT
      SELECT thread_id FROM orchestration_v2_projection_runs
      WHERE thread_id IN (SELECT thread_id FROM candidates)
      GROUP BY thread_id
      HAVING MIN(CASE WHEN status IN ('completed','failed','cancelled','interrupted','rolled_back')
        AND (CASE WHEN typeof(completed_at) IN ('integer','real')
          THEN CASE WHEN completed_at > 1e12 THEN completed_at ELSE completed_at * 1000 END
          ELSE (julianday(completed_at) - 2440587.5) * 86400000 END) < ?
        THEN 1 ELSE 0 END) = 1
      ${children.length ? `UNION
        SELECT json_extract(payload_json, '$.lineage.parentThreadId') FROM orchestration_v2_projection_threads
        WHERE thread_id IN (SELECT value FROM json_each(?))
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.lineage.parentThreadId') IN (SELECT thread_id FROM candidates)` : ''}
    `).all(...params);
    const records = dirty ? cached.records.filter(record => !dirty.has(record.threadId)) : [];
    discovery.set(key, { cutoffMs, records, dirty: new Set(candidates.map(row => row.thread_id)) });
    return discovery;
  }, null);
}

function activeGlmProjections(threshold, now, delegates) {
  const keepSessionIds = new Set([...delegates.keys()].filter(id => id.startsWith('zai-')));
  const key = JSON.stringify(normalizedIdsKey([...keepSessionIds].map(id => stripSessionIdPrefix(id, 'zai'))));
  const children = [...keepSessionIds].flatMap(id => delegates.get(id).children.map(child => child.childThreadId));
  const cutoffMs = now - threshold;
  const caches = resolveSourceDbPaths().map(file => scopeGlmDiscovery(file, cutoffMs, key, children));
  const sessions = readT3AcpGlmSessions(threshold, { now, keepSessionIds });
  if (!sessions.length) {
    // Release only GLM records. Keep the empty watermark so an idle poll
    // doesn't restart discovery or reset another provider's SQLite reader.
    for (const cache of caches) {
      if (!cache) continue;
      for (const other of cache.keys()) if (other !== key) cache.delete(other);
      const entry = cache.get(key);
      if (entry?.records.length && !entry.dirty.size && entry.records.every(record => !record.isLive && record.lastActivity < cutoffMs)) {
        cache.set(key, { cutoffMs, records: [], dirty: new Set() });
      }
    }
  }
  return sessions;
}

// ─── Adapter class ──────────────────────────────────────

class GlmAdapter {
  get name() { return 'GLM MCP'; }
  get provider() { return 'zai'; }
  get homeDir() { return STATE_DIR; }

  isAvailable() {
    return [STATE_DIR, acpGlmSessionDir()].some(dir => {
      try {
        return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
      } catch (error) {
        noteReadFailure(error, dir);
        return false;
      }
    }) || t3StateDbExists('all', { reportFailure: true });
  }

  getActiveSessions(activeThresholdMs) {
    const now = Date.now();
    const sessions = [];
    for (const [threadId, jobs] of journal.read()) {
      const session = buildSession(threadId, jobs, { now, activeThresholdMs });
      if (session) sessions.push(session);
    }

    const t3ActiveDelegates = readT3ActiveDelegates();
    const t3Sessions = activeGlmProjections(activeThresholdMs ?? 120_000, now, t3ActiveDelegates);
    const seenNativeIds = new Set(t3Sessions.map(s => String(s.agentId || '').toLowerCase()).filter(Boolean));

    // Backfill todos from standalone ACP JSON if T3 turn_items lacked them.
    const acpDir = acpGlmSessionDir();
    for (const session of t3Sessions) {
      if (Array.isArray(session.todos) && session.todos.length > 0) continue;
      const cleanId = typeof session.agentId === 'string' ? session.agentId.trim() : '';
      if (!cleanId || cleanId.includes('/') || cleanId.includes('\\') || cleanId.includes('\0') || cleanId === '.' || cleanId === '..') continue;
      const candidatePath = path.join(acpDir, `${cleanId}.json`);
      try {
        const lstat = fs.lstatSync(candidatePath);
        const standalone = readStandaloneAcpJsonFile(candidatePath, lstat);
        if (standalone?.session?.todos?.length) {
          session.todos = standalone.session.todos.map(item => ({ ...item }));
        }
      } catch { /* optional standalone mirror */ }
    }

    const standaloneSessions = readStandaloneAcpGlmSessions(activeThresholdMs, {
      now,
      excludeNativeIds: seenNativeIds,
    });

    for (const session of [...t3Sessions, ...standaloneSessions]) {
      const delegates = t3ActiveDelegates.get(session.sessionId);
      if (delegates && delegates.count > 0) {
        session.backgroundPending = {
          count: delegates.count,
          kinds: ['agent'],
          since: delegates.since,
        };
        session.crewProgress = delegates.crewProgress;
      }
      sessions.push(session);
    }

    if (!t3Sessions.length && !standaloneSessions.length) {
      // Keep negative entries so idle capability probes are not parsed again.
      for (const [file, cached] of _acpJsonCache) if (cached.parsed) _acpJsonCache.delete(file);
    }
    return sessions.sort((a, b) => b.lastActivity - a.lastActivity);
  }

  getMcpJobs(threadId) { return journal.current.get(threadId); }

  getSessionDetail(sessionId, project) {
    const threadId = stripSessionIdPrefix(sessionId, 'zai');
    const jobs = journal.read().get(threadId);
    if (jobs) {
      const { target } = transcriptLookup(threadId);
      const latestJob = jobs[jobs.length - 1];
      return createDetailResponse({
        sessionId,
        project,
        jobs: recentMcpJobs(jobs),
        toolHistory: readTranscript(target, claudeTranscript.toolHistory),
        messages: readTranscript(target, claudeTranscript.recentMessages),
        finalMessage: readTranscript(target, f => claudeTranscript.finalMessage(f, project)),
        tokenUsage: readGlmTokenUsage(target, latestJob?.model || null),
      });
    }
    const t3Detail = readT3AcpGlmSessionDetail(threadId, project);
    if (t3Detail) return t3Detail;
    const standaloneDetail = readStandaloneAcpGlmDetail(threadId, project);
    if (standaloneDetail) return standaloneDetail;
    return createDetailResponse({ sessionId, project, jobs: [] });
  }

  getWatchPaths({ sessions = [] } = {}) {
    const paths = stateDbWatchPaths();
    if (fs.existsSync(STATE_DIR)) {
      paths.push({ type: 'directory', path: STATE_DIR, filters: ['journal.jsonl'], scope: 'discovery', kind: 'discovery' });
    }
    if (fs.existsSync(JOURNAL_FILE)) {
      paths.push({ type: 'file', path: JOURNAL_FILE, scope: 'discovery', kind: 'discovery', probe: true });
    }
    const acpDir = acpGlmSessionDir();
    if (fs.existsSync(acpDir)) {
      paths.push({ type: 'directory', path: acpDir, filters: ['.json'], scope: 'discovery', kind: 'discovery' });
    }
    const threads = journal.current;
    for (const session of sessions) {
      const threadId = stripSessionIdPrefix(session.sessionId, 'zai');
      const jobs = threads.get(threadId);
      if (jobs) {
        const job = jobs[jobs.length - 1];
        if (!job || job.endedAt) continue;
        const { target } = transcriptLookup(threadId);
        if (!target) continue;
        paths.push({
          type: 'file',
          path: target.file,
          scope: 'active',
          kind: 'transcript',
          probe: true,
          activity: session.lastActivity,
          sessionId: session.sessionId,
          project: session.project,
        });
        continue;
      }
      if (threadId && !threadId.includes('/') && !threadId.includes('\\') && fs.existsSync(acpDir)) {
        const acpFile = path.join(acpDir, `${threadId}.json`);
        if (fs.existsSync(acpFile)) {
          paths.push({
            type: 'file',
            path: acpFile,
            scope: 'active',
            kind: 'transcript',
            probe: true,
            activity: session.lastActivity,
            sessionId: session.sessionId,
            project: session.project,
          });
        }
      }
    }
    return paths;
  }
}

module.exports = { GlmAdapter };
