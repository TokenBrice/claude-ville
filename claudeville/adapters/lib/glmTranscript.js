const fs = require('fs');
const path = require('path');
const { readTranscriptUsage } = require('./fileCursor');
const { makeDialogue } = require('../dialogue');
const { dedupeGitEvents, extractGitEventsFromCommandSource } = require('../gitEvents');
const {
  buildWorkingSet,
  fileSignature,
  noteReadFailure,
  readHeadText,
  safeJsonParse,
  sameStateVersion,
  sessionFileReadFailed,
  statCacheKey,
  stripShellLocationPrefix,
  trimCache,
} = require('../shared');
const { normalizeToolResults, toolResultId, toolResultLocation } = require('../toolResults');

const TODO_LIMIT = 64;
const READ_TOOLS = new Set(['read', 'read_file', 'view_file']);
const WRITE_TOOLS = new Set(['write', 'write_file', 'edit', 'edit_file']);
const DIALOGUE_SOURCES = {
  thinking: 'glm.reasoning',
  assistant: 'glm.assistant',
  plan: 'glm.todowrite',
};

function summarizeGlmCommand(command) {
  return stripShellLocationPrefix(command).slice(0, 200);
}

function projectT3Todos(rawTodos) {
  if (!Array.isArray(rawTodos)) return null;
  return rawTodos.slice(0, TODO_LIMIT).flatMap((todo) => {
    if (!todo || typeof todo !== 'object') return [];
    const rawSubject = typeof todo.subject === 'string' && todo.subject.trim()
      ? todo.subject
      : (typeof todo.content === 'string' && todo.content.trim()
        ? todo.content
        : (typeof todo.title === 'string' ? todo.title : ''));
    const subject = rawSubject.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!subject) return [];
    const rawStatus = typeof todo.status === 'string' ? todo.status.trim().toLowerCase() : '';
    let status = 'pending';
    if (rawStatus === 'completed' || rawStatus === 'complete' || rawStatus === 'done' || rawStatus === 'skipped') {
      status = 'completed';
    } else if (rawStatus === 'in_progress' || rawStatus === 'in-progress' || rawStatus === 'running') {
      status = 'in_progress';
    }
    return [{ subject, status, phase: null }];
  });
}

function createGlmTranscript({ sessionId, project, alternatePathField, multiEdit = false }) {
  const dialogueRaw = [];
  const workingSetRaw = [];
  const lastResults = [];
  const gitEvents = [];
  const toolHistory = [];
  let todos = [];
  let lastMessage = null;
  let lastTool = null;
  let lastToolInput = null;

  function addDialogue(kind, text, observedAt, actionId) {
    if (typeof text !== 'string' || !text.trim()) return;
    if (kind === 'assistant') lastMessage = text.trim().slice(0, 400);
    dialogueRaw.push({ kind, text, observedAt, actionId });
  }

  function addTodos(rawTodos, at, actionId, fallbackSummary = '') {
    const projected = projectT3Todos(rawTodos);
    if (projected) {
      todos = projected;
      const active = rawTodos.find(todo => String(todo?.status || '').toLowerCase() === 'in_progress');
      const planText = active?.activeForm || active?.active_form || active?.content || active?.subject;
      if (typeof planText === 'string') addDialogue('plan', planText.trim(), at, actionId);
    }
    const done = todos.filter(todo => todo.status === 'completed').length;
    const subject = todos.find(todo => todo.status === 'in_progress')?.subject;
    if (subject) return `${subject} (${done}/${todos.length})`.slice(0, 160);
    return todos.length ? `${done}/${todos.length} todos` : fallbackSummary;
  }

  function addPath(filePath, op, at) {
    if (filePath) workingSetRaw.push({ path: filePath, op, at });
  }

  function addToolPath(tool, args, at) {
    const filePath = typeof args?.path === 'string' ? args.path
      : typeof args?.file_path === 'string' ? args.file_path : args?.[alternatePathField];
    if (typeof filePath !== 'string') return;
    if (READ_TOOLS.has(tool)) addPath(filePath, 'read', at);
    else if (WRITE_TOOLS.has(tool) || (multiEdit && tool === 'multiedit')) addPath(filePath, 'write', at);
  }

  function addTool(tool, summary, ts, metadata) {
    lastTool = tool;
    lastToolInput = summary || null;
    toolHistory.push({ tool, detail: summary, input: summary, ts, ...metadata });
  }

  function completeCommand({
    tool, summary, command, callId, startedAt, completedAt, identityTs, exitCode,
    exitCodeSource, durationMs = null, noOutput, output,
  }) {
    const provider = 'zai';
    if (exitCode !== null && completedAt) {
      lastResults.push({
        id: toolResultId({ provider, sessionId, callId, tool, detail: summary, completedAt }),
        tool,
        detail: summary,
        exitCode,
        exitCodeSource,
        durationMs,
        completedAt,
        source: 'transcript',
        location: toolResultLocation({ cwd: project, command }),
        noOutput,
      });
    }
    if (command) {
      gitEvents.push(...extractGitEventsFromCommandSource(
        { command, cwd: project },
        {
          sessionId,
          provider,
          project: project || '',
          cwd: project || '',
          ts: startedAt,
          completedAt,
          identityTs,
          sourceId: callId,
          exitCode: exitCode ?? undefined,
          exitCodeSource,
          isError: exitCode !== null && exitCode !== 0,
          output,
        },
      ));
    }
  }

  function finish() {
    const dialogueCandidates = [];
    for (const raw of dialogueRaw.slice(-24)) {
      const candidate = makeDialogue({ ...raw, source: DIALOGUE_SOURCES[raw.kind], project });
      if (candidate) dialogueCandidates.push(candidate);
    }
    return {
      dialogueCandidates,
      workingSet: buildWorkingSet(workingSetRaw, { project, defaultAt: 0 }),
      lastResults: normalizeToolResults(lastResults),
      gitEvents: gitEvents.length ? dedupeGitEvents(gitEvents) : [],
      toolHistory: toolHistory.slice(-120),
      todos,
      lastTool,
      lastToolInput,
      lastMessage,
    };
  }

  return { addDialogue, addPath, addTodos, addTool, addToolPath, completeCommand, finish };
}

// ─── Claude Code transcripts in the GLM MCP state directory ───

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MISSION_HEAD_BYTES = 4096;
// A thread file names a session id and a cwd — a few hundred bytes. 64 KiB is
// two orders of headroom, and anything larger is rejected unread instead of
// stalling the scan.
const METADATA_MAX_BYTES = 64 * 1024;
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

// Keep the usage cursor and metadata caches local to this state directory.
// A rejected transcript must evict both the Claude and GLM usage records.
function createGlmTranscriptReader({ stateDir, threadsDir, jobsDir, cacheMax, claudeTranscript }) {
  const _threadFiles = new Map();
  const _missions = new Map();
  const _byModelUsageCache = new Map();

  // The state root as the kernel resolves it. Everything below it is written by
  // the GLM server; the only jail-writable part of it is a thread's home.
  let _stateRoot = null;
  function stateRoot() {
    if (!_stateRoot) {
      try {
        _stateRoot = fs.realpathSync(stateDir);
      } catch {
        return stateDir;
      }
    }
    return _stateRoot;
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
    const threadFile = path.join(threadsDir, `${threadId}.json`);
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
      trimCache(_threadFiles, cacheMax);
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
    const file = path.join(jobsDir, jobId, 'mission.txt');
    const key = fileSignature(file);
    const cached = _missions.get(jobId);
    if (cached?.key === key) return cached.mission;
    const text = readHeadText(file, MISSION_HEAD_BYTES).trim();
    if (sessionFileReadFailed(file)) return null;
    const mission = text ? text.slice(0, 200) : null;
    _missions.set(jobId, { key, mission });
    trimCache(_missions, cacheMax);
    return mission;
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
      cacheMax,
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

  return { transcriptLookup, readTranscript, readMission, readGlmTokenUsage };
}

module.exports = { createGlmTranscript, projectT3Todos, summarizeGlmCommand, createGlmTranscriptReader };
