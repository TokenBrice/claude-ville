/**
 * DeepSeek agent adapter (deepseek-cc-mcp)
 * Data source: ~/.local/state/deepseek-cc-mcp/ (DEEPSEEK_CC_STATE_DIR)
 *
 * DeepSeek's API is only a model, with no agent CLI of its own. The
 * deepseek-cc-mcp server runs every agent as an async loop inside its own
 * process, so nothing reaches a CLI session store; its state directory is
 * the only record:
 *
 *   journal.jsonl                   job events (queued / started / finished),
 *                                   framed `\n{…}\n`, shared by every server
 *   jobs/<job_id>/mission.txt       the prompt the caller sent
 *   jobs/<job_id>/transcript.jsonl  one record per model call and per finished
 *                                   tool call, appended live
 *   jobs/<job_id>/msg.txt           the final message, once finished
 *   threads/<thread_id>.json        the whole conversation, rewritten after
 *                                   every turn
 *
 * One thread is one villager: `continue` runs another job on the same thread.
 */
const fs = require('fs');
const { createClaudeMcpRecordApplier, createMcpJournal, groupStartedJobs } = require('./lib/mcpJournal');
const path = require('path');
const os = require('os');
const { MODEL_REVISION, contextWindowForModel } = require('../src/config/models.generated.js');
const { deriveTurnState } = require('./turnState');
const { finalMessage, makeDialogue, pickDialogue } = require('./dialogue');
const {
  createDetailResponse,
  finiteOrNull,
  recentMcpJobs,
  mcpJobOwnerAlive: ownerAlive,
  noteReadFailure,
  sessionFileReadFailed,
  sessionFromFiles,
  readHeadText,
  readStateRange,
  safeJsonParse,
  tailGuard,
  statCacheKey,
  summarizeToolInput,
  trimCache,
  stripSessionIdPrefix,
} = require('./shared');

const STATE_DIR = process.env.CLAUDEVILLE_DEEPSEEK_STATE_DIR
  || process.env.DEEPSEEK_CC_STATE_DIR
  || path.join(os.homedir(), '.local', 'state', 'deepseek-cc-mcp');
const JOURNAL_FILE = path.join(STATE_DIR, 'journal.jsonl');
const JOBS_DIR = path.join(STATE_DIR, 'jobs');
const THREADS_DIR = path.join(STATE_DIR, 'threads');

// Ids the server mints (`<prefix>_<base36 ms>_<8 hex>`); anything else in the
// journal never becomes a path.
const JOB_ID = /^ds_[a-z0-9]+_[0-9a-f]{8}$/;
const THREAD_ID = /^dsth_[a-z0-9]+_[0-9a-f]{8}$/;

const TRANSCRIPT_TAIL_LINES = 2000;
const TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024;
const THREAD_TAIL_BYTES = 512 * 1024;
// A thread is one conversation rewritten after every turn: megabytes at most.
// Anything larger is not a thread file, and the scan must not even open it.
const THREAD_MAX_BYTES = 64 * 1024 * 1024;
const MISSION_HEAD_BYTES = 4096;
const FINAL_MESSAGE_BYTES = 96 * 1024;
const CACHE_MAX = 256;
const DETAIL_TOOL_LIMIT = 15;
const DETAIL_MESSAGE_LIMIT = 5;
const FAILED_STATUSES = new Set(['failed', 'timeout', 'crashed']);

// The server's tools copy Claude Code's names; its transcript keeps only the
// one argument `brief()` picked, so the tool name says which field it was.
const TOOL_ARG_FIELDS = Object.freeze({
  Bash: 'command',
  Read: 'file_path',
  Write: 'file_path',
  Edit: 'file_path',
  Glob: 'pattern',
  Grep: 'pattern',
  WebSearch: 'query',
  WebFetch: 'url',
});

const _transcripts = new Map();
const _threadTails = new Map();
const _missions = new Map();

function stateRoot() {
  try {
    return fs.realpathSync(STATE_DIR);
  } catch {
    return path.resolve(STATE_DIR);
  }
}

function jobFile(jobId, name) {
  return path.join(JOBS_DIR, jobId, name);
}

function resolvedJobFile(jobId, name) {
  return path.join(stateRoot(), 'jobs', jobId, name);
}

function resolvedJournalFile() {
  return path.join(stateRoot(), 'journal.jsonl');
}

function isNonNegativeNumber(value) {
  return value != null && value !== '' && typeof value !== 'boolean'
    && Number.isFinite(Number(value)) && Number(value) >= 0;
}

// The state dir belongs to deepseek-cc-mcp, whose agents run every command
// under bwrap with the dir masked read-only, so nothing hostile should ever
// write here. Robustness is still cheap insurance: a stray FIFO would hang a
// synchronous open, a symlink would read outside the dir, and a huge file is
// no thread at all. lstat the final path and require a regular file (no
// symlink), open with O_NONBLOCK and O_NOFOLLOW where supported, then validate
// the opened descriptor itself — still a regular file, the very file lstat
// checked (same dev/ino), within the cap — so a swap between check and read
// cannot block or redirect the read. The descriptor's own stat is the one
// callers use for offsets and cache keys.
function regularFileStat(filePath, maxBytes = Infinity) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    noteReadFailure(error, filePath);
    return null;
  }
  return stat.isFile() && stat.size <= maxBytes ? stat : null;
}

function openStateFile(filePath, maxBytes, stat) {
  let fd;
  try {
    const flags = fs.constants.O_RDONLY
      | (fs.constants.O_NONBLOCK || 0)
      | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(filePath, flags);
    const fdStat = fs.fstatSync(fd);
    // Windows reports no inode numbers, so there is no identity to compare.
    if (
      !fdStat.isFile()
      || fdStat.size > maxBytes
      || (stat.ino && (fdStat.ino !== stat.ino || fdStat.dev !== stat.dev))
    ) {
      return null;
    }
    const opened = { fd, stat: fdStat };
    fd = undefined;
    return opened;
  } catch (error) {
    if (error?.code) noteReadFailure(error, filePath);
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// ─── Journal ────────────────────────────────────────────

const journal = createMcpJournal(JOURNAL_FILE, {
  source: 'deepseek',
  project: groupStartedJobs,
  applyRecord: createClaudeMcpRecordApplier({
    jobIdPattern: JOB_ID,
    threadIdPattern: THREAD_ID,
    endEvents: new Set(['finished']),
    applyEnd(job, record) {
      job.status = String(record.status || '');
      job.usage = record.usage && typeof record.usage === 'object' ? record.usage : null;
    },
  }),
});

// ─── Job transcript ─────────────────────────────────────

function reportedCost(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  return Number(value) >= 0 ? finiteOrNull(value) : null;
}

function emptyTranscript() {
  return {
    line: 0,
    models: [],
    tools: [],
    open: null,
    pendingTool: null,
    pendingSince: null,
    usage: {
      input: 0,
      cacheRead: 0,
      output: 0,
      reasoning: 0,
      turns: 0,
      costUsd: null,
      inputCount: 0,
      outputCount: 0,
      cacheReadCount: 0,
      reasoningCount: 0,
    },
    contextTokens: 0,
  };
}

// Keep only the model contributions needed to subtract rows as they leave
// the 2,000-line window, and the calls that can reach session detail.
function foldTranscriptLine(fold, job, record) {
  const line = ++fold.line;
  const cutoff = line - TRANSCRIPT_TAIL_LINES;
  const usage = fold.usage;
  if (fold.models[0]?.line <= cutoff) {
    const expired = fold.models.shift();
    usage.input -= expired.input;
    usage.cacheRead -= expired.cacheRead;
    usage.output -= expired.output;
    usage.reasoning -= expired.reasoning;
    usage.inputCount -= expired.hasInput ? 1 : 0;
    usage.outputCount -= expired.hasOutput ? 1 : 0;
    usage.cacheReadCount -= expired.hasCacheRead ? 1 : 0;
    usage.reasoningCount -= expired.hasReasoning ? 1 : 0;
    usage.turns--;
    if (!usage.turns) {
      fold.open = null;
      usage.costUsd = null;
      fold.contextTokens = 0;
    }
  }
  if (fold.tools[0]?.line <= cutoff) fold.tools.shift();
  const at = job.startedAt + (Number(record?.t_ms) || 0);
  if (record?.type === 'model') {
    const hasPrompt = isNonNegativeNumber(record.prompt_tokens);
    const hasCacheRead = isNonNegativeNumber(record.cache_hit);
    const hasOutput = isNonNegativeNumber(record.output_tokens);
    const hasReasoning = isNonNegativeNumber(record.reasoning_tokens);
    const prompt = hasPrompt ? Number(record.prompt_tokens) : 0;
    const cacheRead = hasCacheRead ? Number(record.cache_hit) : 0;
    const input = Math.max(0, prompt - cacheRead);
    const output = hasOutput ? Number(record.output_tokens) : 0;
    const reasoning = hasReasoning ? Number(record.reasoning_tokens) : 0;
    const hasInput = hasPrompt;
    fold.models.push({ line, input, cacheRead, output, reasoning, hasInput, hasOutput, hasCacheRead, hasReasoning });
    usage.input += input;
    usage.cacheRead += cacheRead;
    usage.output += output;
    usage.reasoning += reasoning;
    if (hasInput) usage.inputCount++;
    if (hasOutput) usage.outputCount++;
    if (hasCacheRead) usage.cacheReadCount++;
    if (hasReasoning) usage.reasoningCount++;
    usage.turns++;
    usage.costUsd = reportedCost(record.cost_usd);
    fold.contextTokens = prompt;
    fold.open = Array.isArray(record.tools) && record.tools.length ? { tools: record.tools, done: 0 } : null;
  } else if (record?.type === 'tool' && record.name) {
    fold.tools.push({ line, tool: String(record.name), args: typeof record.args === 'string' ? record.args : '', at });
    if (fold.tools.length > DETAIL_TOOL_LIMIT) fold.tools.shift();
    if (fold.open) fold.open.done++;
  } else if (fold.open) {
    return;
  }
  if (fold.open && fold.open.done < fold.open.tools.length) {
    fold.pendingTool = String(fold.open.tools[fold.open.done]);
    fold.pendingSince = at;
  } else {
    fold.pendingTool = fold.pendingSince = null;
    fold.open = null;
  }
}

function readTranscript(job, stat = regularFileStat(resolvedJobFile(job.jobId, 'transcript.jsonl'))) {
  const file = resolvedJobFile(job.jobId, 'transcript.jsonl');
  if (!stat) {
    _transcripts.delete(job.jobId);
    return emptyTranscript();
  }
  const key = statCacheKey(file, stat);
  const prev = _transcripts.get(job.jobId);
  const same = prev && prev.startedAt === job.startedAt && prev.dev === stat.dev && prev.ino === stat.ino;
  if (same && prev.key === key) return prev.display;

  let fold;
  let bytes;
  let guard;
  let start = 0;
  if (same && stat.size > prev.size && stat.size - prev.size + prev.pending.length <= TRANSCRIPT_TAIL_BYTES) {
    const offset = prev.size - prev.guard.length;
    const delta = readStateRange(file, stat, offset, stat.size - offset);
    if (!delta) return prev.display;
    if (delta.subarray(0, prev.guard.length).equals(prev.guard)) {
      fold = prev.fold;
      guard = tailGuard(delta);
      bytes = Buffer.concat([prev.pending, delta.subarray(prev.guard.length)]);
    }
  }
  if (!fold) {
    const offset = Math.max(0, stat.size - TRANSCRIPT_TAIL_BYTES - 1);
    bytes = readStateRange(file, stat, offset, stat.size - offset);
    if (!bytes) return emptyTranscript();
    fold = emptyTranscript();
    if (stat.size > TRANSCRIPT_TAIL_BYTES) {
      const boundary = bytes.indexOf(10);
      start = boundary < 0 ? bytes.length : boundary + 1;
    }
  }
  const end = Math.max(start, bytes.lastIndexOf(10) + 1);
  if (end > start) {
    const lines = bytes.toString('utf8', start, end - 1).split('\n');
    for (let i = Math.max(0, lines.length - TRANSCRIPT_TAIL_LINES); i < lines.length; i++) {
      foldTranscriptLine(fold, job, safeJsonParse(lines[i]));
    }
  }
  // Publish a valid unterminated row without committing it twice when the
  // newline arrives. Keep torn UTF-8 as bytes across polls.
  const pending = Buffer.from(bytes.subarray(end));
  let display = fold;
  if (pending.length) {
    display = {
      ...fold,
      usage: { ...fold.usage },
      models: fold.models.slice(),
      tools: fold.tools.slice(),
      open: fold.open && { ...fold.open },
    };
    foldTranscriptLine(display, job, safeJsonParse(pending.toString('utf8')));
  }
  _transcripts.delete(job.jobId);
  _transcripts.set(job.jobId, {
    dev: stat.dev, ino: stat.ino, size: stat.size, key, startedAt: job.startedAt, fold, display,
    guard: guard || tailGuard(bytes), pending,
  });
  trimCache(_transcripts, CACHE_MAX);
  return display;
}

function toolInput(job, tool, args) {
  const field = TOOL_ARG_FIELDS[tool];
  if (!field) return args;
  let value = args;
  if (field === 'file_path' && job.workspace && value.startsWith(`${job.workspace}/`)) {
    value = value.slice(job.workspace.length + 1);
  }
  return { [field]: value };
}

function toolSummary(job, tool, args, options) {
  return summarizeToolInput(toolInput(job, tool, args), { compactWhitespace: true, ...options });
}

// ─── Thread tail ────────────────────────────────────────

// The thread is one JSON object whose last key is `messages`, often megabytes
// long. Inside a JSON string every quote is escaped, so these bytes only ever
// open a message: the last assistant message parses out of the file's tail.
const ASSISTANT_START = '{"role":"assistant"';
const MESSAGE_START = '{"role":"';

function readThreadTail(threadId) {
  const filePath = path.join(THREADS_DIR, `${threadId}.json`);
  const checked = regularFileStat(filePath, THREAD_MAX_BYTES);
  if (!checked) return null;
  const cached = _threadTails.get(threadId);
  if (cached?.key === statCacheKey(filePath, checked) && cached.dev === checked.dev) return cached.tail;
  const opened = openStateFile(filePath, THREAD_MAX_BYTES, checked);
  if (!opened) return null;
  const { fd, stat } = opened;
  const key = statCacheKey(filePath, stat);

  let tail = null;
  try {
    const length = Math.min(THREAD_TAIL_BYTES, stat.size);
    const buffer = Buffer.allocUnsafe(length);
    let bytesRead = 0;
    while (bytesRead < length) {
      let chunk;
      try {
        chunk = fs.readSync(fd, buffer, bytesRead, length - bytesRead, stat.size - length + bytesRead);
      } catch (error) {
        if (error?.code === 'EAGAIN') {
          noteReadFailure(error, filePath);
          return null;
        }
        throw error;
      }
      if (chunk <= 0) break;
      bytesRead += chunk;
    }
    const text = buffer.toString('utf-8', 0, bytesRead);
    if (bytesRead !== length || !/\]\s*}\s*$/.test(text)) throw new SyntaxError('Incomplete thread JSON');
    const open = text.lastIndexOf(ASSISTANT_START);
    if (open !== -1) {
      const next = text.indexOf(MESSAGE_START, open + 1);
      // Messages are joined by a bare comma; the last one closes the array.
      const close = next === -1 ? text.lastIndexOf(']') : next - 1;
      const message = JSON.parse(text.slice(open, close));
      tail = {
        at: stat.mtimeMs,
        content: typeof message.content === 'string' ? message.content.trim() : '',
        reasoning: typeof message.reasoning_content === 'string' ? message.reasoning_content.trim() : '',
      };
    } else if (stat.size <= THREAD_TAIL_BYTES) {
      JSON.parse(text);
    }
  } catch (error) {
    noteReadFailure(error, filePath);
    return null;
  } finally {
    fs.closeSync(fd);
  }
  _threadTails.delete(threadId);
  _threadTails.set(threadId, { key, tail, dev: stat.dev });
  trimCache(_threadTails, CACHE_MAX);
  return tail;
}

function readJobHead(jobId, name, maxBytes = MISSION_HEAD_BYTES) {
  const filePath = jobFile(jobId, name);
  return regularFileStat(filePath) ? readHeadText(filePath, maxBytes).trim() : '';
}

function readMission(jobId) {
  const filePath = jobFile(jobId, 'mission.txt');
  const stat = regularFileStat(filePath);
  if (!stat) {
    _missions.delete(jobId);
    return null;
  }
  const key = statCacheKey(filePath, stat);
  const cached = _missions.get(jobId);
  if (cached?.key === key && cached.dev === stat.dev) return cached.mission;
  const text = readHeadText(filePath, MISSION_HEAD_BYTES).trim();
  if (sessionFileReadFailed(filePath)) return null;
  const mission = text ? text.slice(0, 200) : null;
  _missions.delete(jobId);
  _missions.set(jobId, { key, dev: stat.dev, mission });
  trimCache(_missions, CACHE_MAX);
  return mission;
}

// ─── Session assembly ───────────────────────────────────

function threadUsage(jobs, latest, latestFold, model = latest?.model || 'deepseek') {
  const usage = {
    availability: 'unavailable',
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheCreate: 0,
    totalInput: 0,
    totalOutput: 0,
    // DeepSeek's completion_tokens already include reasoning tokens.
    reasoningTokens: 0,
    reasoningInOutput: true,
    contextWindow: latestFold.contextTokens,
    contextWindowMax: contextWindowForModel(model, 'deepseek') || 0,
    turnCount: 0,
  };
  let costUsd = 0;
  let billedJobs = 0;
  let hasInput = false;
  let hasOutput = false;
  let hasAnyToken = false;
  const addBill = value => {
    if (value == null) return;
    costUsd += value;
    billedJobs++;
  };
  for (const job of jobs) {
    if (job.usage) {
      const jobHasInput = isNonNegativeNumber(job.usage.input_cache_miss_tokens);
      const jobHasCacheRead = isNonNegativeNumber(job.usage.input_cache_hit_tokens);
      const jobHasOutput = isNonNegativeNumber(job.usage.output_tokens);
      const jobHasReasoning = isNonNegativeNumber(job.usage.reasoning_tokens);
      if (jobHasInput) { hasInput = true; hasAnyToken = true; }
      if (jobHasOutput) { hasOutput = true; hasAnyToken = true; }
      if (jobHasCacheRead || jobHasReasoning) hasAnyToken = true;
      usage.input += jobHasInput ? Number(job.usage.input_cache_miss_tokens) : 0;
      usage.cacheRead += jobHasCacheRead ? Number(job.usage.input_cache_hit_tokens) : 0;
      usage.output += jobHasOutput ? Number(job.usage.output_tokens) : 0;
      usage.reasoningTokens += jobHasReasoning ? Number(job.usage.reasoning_tokens) : 0;
      usage.turnCount += Number(job.usage.model_calls) || 0;
      addBill(reportedCost(job.usage.cost_usd));
      continue;
    }
    // Unfinished: the journal has no totals yet, the transcript does.
    const fold = job === latest ? latestFold : readTranscript(job);
    if (fold.usage.inputCount > 0) { hasInput = true; hasAnyToken = true; }
    if (fold.usage.outputCount > 0) { hasOutput = true; hasAnyToken = true; }
    if (fold.usage.cacheReadCount > 0 || fold.usage.reasoningCount > 0) hasAnyToken = true;
    usage.input += fold.usage.input;
    usage.cacheRead += fold.usage.cacheRead;
    usage.output += fold.usage.output;
    usage.reasoningTokens += fold.usage.reasoning;
    usage.turnCount += fold.usage.turns;
    addBill(fold.usage.costUsd);
  }
  usage.totalInput = usage.input;
  usage.totalOutput = usage.output;
  usage.availability = hasInput && hasOutput
    ? 'observed'
    : (hasAnyToken || billedJobs > 0 ? 'partial' : 'unavailable');
  return { usage, costUsd: billedJobs ? costUsd : null, billedJobs };
}

function buildSession(threadId, jobs, { now, activeThresholdMs }) {
  const job = jobs[jobs.length - 1];
  const live = !job.endedAt && ownerAlive(job);
  const stat = regularFileStat(resolvedJobFile(job.jobId, 'transcript.jsonl'));
  const lastActivity = job.endedAt || Math.max(job.startedAt, stat?.mtimeMs || 0);
  // A live job stays however quiet it is: a non-streaming model call or a
  // long build writes nothing until it ends.
  if (!live && now - lastActivity > activeThresholdMs) return null;

  const fold = readTranscript(job, stat);
  const sessionId = `deepseek-${threadId}`;
  const project = job.workspace || job.cwd || null;
  const failed = FAILED_STATUSES.has(job.status);
  const turn = job.endedAt
    ? deriveTurnState({ turnEnded: true, turnEndedAt: job.endedAt })
    // No `finished` record and no server: it stopped, and nothing says how.
    : live ? deriveTurnState({ pendingTool: fold.pendingTool, pendingSince: fold.pendingSince })
      : deriveTurnState({ known: false });
  const lastCall = fold.tools[fold.tools.length - 1] || null;
  const pending = turn.pendingTool;
  const { usage, costUsd, billedJobs } = threadUsage(jobs, job, fold);

  const candidates = [];
  const tail = readThreadTail(threadId);
  if (tail?.reasoning) {
    candidates.push(makeDialogue({ text: tail.reasoning, kind: 'thinking', source: 'deepseek.reasoning', observedAt: tail.at, project }));
  }
  if (tail?.content) {
    candidates.push(makeDialogue({ text: tail.content, kind: 'assistant', source: 'deepseek.content', observedAt: tail.at, project }));
  }

  const transcriptPaths = jobs.filter(item => item === job || !item.usage)
    .map(item => resolvedJobFile(item.jobId, 'transcript.jsonl'));
  return sessionFromFiles({
    sessionId,
    provider: 'deepseek',
    agentId: threadId,
    agentType: 'main',
    agentName: [...jobs].reverse().find(item => item.label)?.label || null,
    headless: true,
    model: job.model || 'deepseek',
    reasoningEffort: job.effort,
    status: 'active',
    lastActivity,
    project,
    // The pending call is the current one; its argument is logged only when it ends.
    lastTool: pending || lastCall?.tool || null,
    lastToolInput: pending ? null : (lastCall ? toolSummary(job, lastCall.tool, lastCall.args, { maxLength: 60 }) : null),
    lastMessage: tail?.content ? tail.content.slice(0, 80) : null,
    lastPrompt: readMission(job.jobId),
    ...turn,
    turnStartedAt: job.startedAt,
    lastTurnDurationMs: job.durationMs ?? null,
    // The server's own failure record: the turn is over, in error.
    apiError: failed ? { kind: job.errorKind || job.status, status: null, at: job.endedAt } : null,
    dialogue: pickDialogue(candidates.filter(Boolean), { now }),
    tokenUsage: usage,
    cost: {
      usd: costUsd,
      availability: !billedJobs ? 'unavailable' : billedJobs === jobs.length ? 'observed' : 'partial',
      source: 'provider',
      rateMatch: null,
      rateRevision: MODEL_REVISION,
      unknownModel: false,
    },
    subagentKind: 'mcp',
    parentSessionId: null,
  }, resolvedJournalFile(), path.join(THREADS_DIR, `${threadId}.json`), jobFile(job.jobId, 'mission.txt'), ...transcriptPaths);
}

// ─── Adapter class ──────────────────────────────────────

class DeepSeekAdapter {
  get name() { return 'DeepSeek MCP'; }
  get provider() { return 'deepseek'; }
  get homeDir() { return STATE_DIR; }

  isAvailable() {
    return fs.existsSync(STATE_DIR);
  }

  getActiveSessions(activeThresholdMs) {
    const now = Date.now();
    const sessions = [];
    for (const [threadId, jobs] of journal.read()) {
      const session = buildSession(threadId, jobs, { now, activeThresholdMs });
      if (session) sessions.push(session);
    }
    return sessions.sort((a, b) => b.lastActivity - a.lastActivity);
  }

  getMcpJobs(threadId) { return journal.current.get(threadId); }

  getSessionDetail(sessionId, project) {
    const threadId = stripSessionIdPrefix(sessionId, 'deepseek');
    const jobs = journal.read().get(threadId);
    if (!jobs) return createDetailResponse({ sessionId, project, jobs: [] });

    const toolHistory = [];
    for (const job of [...jobs].reverse()) {
      const calls = readTranscript(job).tools.map(call => ({
        tool: call.tool,
        detail: toolSummary(job, call.tool, call.args, { maxLength: 80, basenameFields: [], missingValue: '' }),
        ts: call.at,
      }));
      toolHistory.unshift(...calls);
      if (toolHistory.length >= DETAIL_TOOL_LIMIT) break;
    }

    const messages = [];
    for (const job of jobs) {
      const mission = readMission(job.jobId);
      if (mission) messages.push({ role: 'user', text: mission, ts: job.startedAt });
      const final = job.endedAt ? readJobHead(job.jobId, 'msg.txt') : '';
      if (final) messages.push({ role: 'assistant', text: final.slice(0, 200), ts: job.endedAt });
    }

    const latest = jobs[jobs.length - 1];
    const done = jobs.findLast(job => job.endedAt);
    return createDetailResponse({
      sessionId,
      project,
      finalMessage: done ? finalMessage(readJobHead(done.jobId, 'msg.txt', FINAL_MESSAGE_BYTES), { project }) : null,
      jobs: recentMcpJobs(jobs),
      toolHistory: toolHistory.slice(-DETAIL_TOOL_LIMIT),
      messages: messages.slice(-DETAIL_MESSAGE_LIMIT),
      tokenUsage: threadUsage(jobs, latest, readTranscript(latest)).usage,
    });
  }

  getWatchPaths({ sessions = [] } = {}) {
    const paths = [];
    if (fs.existsSync(STATE_DIR)) {
      paths.push({ type: 'directory', path: STATE_DIR, filters: ['journal.jsonl'], scope: 'discovery', kind: 'discovery' });
    }
    if (fs.existsSync(JOURNAL_FILE)) {
      paths.push({ type: 'file', path: JOURNAL_FILE, scope: 'discovery', kind: 'discovery', probe: true });
    }
    const threads = journal.current;
    for (const session of sessions) {
      const jobs = threads.get(stripSessionIdPrefix(session.sessionId, 'deepseek'));
      const job = jobs?.[jobs.length - 1];
      if (!job || job.endedAt) continue;
      const transcript = jobFile(job.jobId, 'transcript.jsonl');
      if (!fs.existsSync(transcript)) continue;
      paths.push({
        type: 'file',
        path: transcript,
        scope: 'active',
        kind: 'transcript',
        probe: true,
        activity: session.lastActivity,
        sessionId: session.sessionId,
        project: session.project,
      });
    }
    return paths;
  }
}

module.exports = { DeepSeekAdapter };
