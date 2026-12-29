/**
 * Google Gemini CLI adapter
 * Data source: ~/.gemini/
 *
 * Session format: `session-*.jsonl` (current CLI) is a record log: a metadata
 * line ({sessionId, projectHash, ...}), then message records (a repeated `id`
 * replaces the message) and `$set`, `$rewindTo` and `$patch` records. User
 * `content` is a parts array. Older CLIs wrote one JSON object (`.json`):
 *   {
 *     "sessionId": "...",
 *     "projectHash": "...",      // cwd SHA-256 hash
 *     "messages": [
 *       {"type": "user", "content": "Hello"},
 *       {"type": "gemini", "content": "Hi!", "model": "gemini-2.5-flash", "tokens": {...}},
 *       {"type": "info", "content": "..."}
 *     ]
 *   }
 *
 * Resolve current project slugs from the CLI's marker and registry.
 * Legacy directories use the SHA-256 hash of cwd.
 */
const fs = require('fs');
const { guardMatches, readGuardAt, readVerifiedFile, O_RDONLY_NONBLOCK_NOFOLLOW } = require('./lib/fileCursor');
const { deriveTurnState, selectPendingTool } = require('./turnState');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { dedupeGitEvents, extractGitEventsFromCommandSource, stableHash } = require('./gitEvents');
const { makeDialogue, pickDialogue } = require('./dialogue');
const { contextWindowForModel } = require('../src/config/models.generated.js');
const {
  createDetailResponse,
  statCacheKey,
  fileSignature,
  safeJsonParse,
  summarizeToolInput: summarizeSharedToolInput,
  trimCache,
  noteReadFailure,
  sessionFromFiles,
} = require('./shared');

const GEMINI_DIR = path.join(os.homedir(), '.gemini');
const TMP_DIR = path.join(GEMINI_DIR, 'tmp');
const SESSION_CACHE_MAX = 256;
const MAX_GEMINI_JSON_BYTES = 16 * 1024 * 1024;
const SESSION_CACHE_MAX_BYTES = 2 * MAX_GEMINI_JSON_BYTES;
const HASH_TO_PATH_CACHE_MAX = 512;
const GEMINI_TOOL_INPUT_FIELDS = Object.freeze(['command', 'file_path']);
const SESSION_FILE_RE = /^session-(.+?)\.jsonl?$/;

const _parsedSessionCache = new Map();
const _sessionFileById = new Map();
let _parsedSessionCacheBytes = 0;
let _parsedSessionCacheRejected = 0;

function deleteParsedSessionCache(filePath) {
  const cached = _parsedSessionCache.get(filePath);
  if (!cached) return;
  _parsedSessionCache.delete(filePath);
  _parsedSessionCacheBytes = Math.max(0, _parsedSessionCacheBytes - cached.estimatedBytes);
}

function trimParsedSessionCache() {
  while (
    _parsedSessionCache.size > SESSION_CACHE_MAX
    || _parsedSessionCacheBytes > SESSION_CACHE_MAX_BYTES
  ) {
    const oldest = _parsedSessionCache.keys().next().value;
    if (oldest === undefined) break;
    deleteParsedSessionCache(oldest);
  }
}

// ─── Restore project paths ──────────────────────────────

/**
 * Reverse-map project paths from SHA-256 hashes
 * calculate hashes for known path candidates and match them
 */
const _hashToPathCache = new Map();

function cacheResolvedProjectPath(projectHash, projectPath, directories = null) {
  _hashToPathCache.delete(projectHash);
  _hashToPathCache.set(projectHash, { projectPath, checkedAt: Date.now(), directories });
  trimCache(_hashToPathCache, HASH_TO_PATH_CACHE_MAX);
  return projectPath;
}

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

let projectRegistry = null;

function readProjectText(file, maxBytes) {
  const read = readVerifiedFile(file, { rootDir: GEMINI_DIR, maxBytes });
  return read?.complete ? read.buffer.toString('utf8').trim() : null;
}

function resolveProjectPath(projectHash) {
  const marker = readProjectText(path.join(TMP_DIR, projectHash, '.project_root'), 16 * 1024);
  if (marker && path.isAbsolute(marker) && !marker.includes('\0')) return marker;

  const registry = path.join(GEMINI_DIR, 'projects.json');
  const key = fileSignature(registry);
  if (key !== projectRegistry?.key) {
    const data = key === 'missing' ? null : safeJsonParse(readProjectText(registry, 1024 * 1024));
    const paths = new Map();
    for (const [root, slug] of Object.entries(data?.projects || data || {})) {
      if (path.isAbsolute(root) && typeof slug === 'string') paths.set(slug, root);
      else if (typeof slug === 'string' && path.isAbsolute(slug)) paths.set(root, slug);
    }
    projectRegistry = { key, paths };
  }
  if (projectRegistry.paths.has(projectHash)) return projectRegistry.paths.get(projectHash);
  if (!/^[a-f0-9]{64}$/i.test(projectHash)) return null;
  projectHash = projectHash.toLowerCase();
  const cached = _hashToPathCache.get(projectHash);
  if (cached && (cached.projectPath || Date.now() - cached.checkedAt < 5 * 60_000)) return cached.projectPath;

  const homeDir = os.homedir();

  // Candidate 1: home directory itself
  if (sha256(homeDir) === projectHash) {
    return cacheResolvedProjectPath(projectHash, homeDir);
  }

  // Candidate 2: first-level children under the home directory (Desktop, Documents, Projects etc.)
  const commonDirs = ['Desktop', 'Documents', 'Projects', 'Developer', 'dev', 'src', 'code', 'repos', 'workspace', 'work'];
  const directories = new Map();
  for (const dir of commonDirs) {
    const fullPath = path.join(homeDir, dir);
    if (sha256(fullPath) === projectHash) {
      return cacheResolvedProjectPath(projectHash, fullPath);
    }
    directories.set(fullPath, fileSignature(fullPath));
    // Search up to two levels deep
    try {
      if (fs.existsSync(fullPath)) {
        const subdirs = fs.readdirSync(fullPath, { withFileTypes: true })
          .filter(d => d.isDirectory() && !d.name.startsWith('.'))
          .slice(0, 50); // Limit if there are too many
        for (const sub of subdirs) {
          const subPath = path.join(fullPath, sub.name);
          if (sha256(subPath) === projectHash) {
            return cacheResolvedProjectPath(projectHash, subPath);
          }
        }
      }
    } catch { /* ignore */ }
  }

  // Mapping failed; return null (do not show the hash directory name)
  return cacheResolvedProjectPath(projectHash, null, directories);
}

function readSessionJson(filePath, size) {
  const fd = fs.openSync(filePath, O_RDONLY_NONBLOCK_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size !== size) return null;

    // One extra byte detects growth between stat and read while keeping the read bounded.
    const buffer = Buffer.allocUnsafe(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset === size ? buffer.toString('utf8', 0, offset) : null;
  } finally {
    fs.closeSync(fd);
  }
}

// Folds a .jsonl record log into the legacy object shape, the way the CLI's own
// loader does. A line still being written is skipped.
function foldSessionRecords(state, content) {
  const { messages } = state;
  const add = list => {
    for (const msg of list) {
      if (typeof msg?.id !== 'string') continue;
      // Tool output is only evidence that a call closed. Avoid holding
      // entire files and command results in the incremental message map.
      const { id, type, timestamp, model, tokens, finishReason, name, toolName, input } = msg;
      const content = messageText(msg.content);
      const toolCalls = Array.isArray(msg.toolCalls) ? msg.toolCalls.filter(Boolean).map(call => ({
        id: call.id, name: call.name, args: call.args, status: call.status, result: call.result != null ? true : null,
      })) : null;
      messages.set(id, { id, type, timestamp, model, tokens, finishReason, name, toolName, input, content, toolCalls });
    }
  };
  for (const line of content.split('\n')) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (!record || typeof record !== 'object') continue;
    if (typeof record.$rewindTo === 'string') {
      const ids = [...messages.keys()];
      const from = ids.indexOf(record.$rewindTo);
      if (from >= 0) for (const id of ids.slice(from)) messages.delete(id);
    } else if (record.$patch) {
      const patch = record.$patch;
      for (const update of [patch, ...(Array.isArray(patch.updates) ? patch.updates : [])]) {
        const msg = messages.get(update?.id);
        if (!msg) continue;
        const next = { ...msg };
        if (update.content !== undefined) next.content = messageText(update.content);
        for (const call of Array.isArray(update.toolCalls) ? update.toolCalls : []) {
          if (!call || !('result' in call) || !Array.isArray(next.toolCalls)) continue;
          next.toolCalls = next.toolCalls.map(tc => tc?.id === call.id ? { ...tc, result: call.result != null ? true : null } : tc);
        }
        messages.set(msg.id, next);
      }
      for (const id of Array.isArray(patch.removeIds) ? patch.removeIds : []) messages.delete(id);
    } else if (typeof record.id === 'string') {
      add([record]);
    } else {
      const update = record.$set || record;
      if (Array.isArray(update.messages)) {
        if (record.$set) messages.clear();
        add(update.messages);
      }
      if (update.sessionId !== undefined) state.sessionId = update.sessionId;
    }
  }
}

// Keep only complete records in the cursor. Buffer fragments until the next
// newline so both UTF-8 and large rows spanning read windows survive intact.
function readSessionLog(filePath, stat, previous) {
  const fd = fs.openSync(filePath, O_RDONLY_NONBLOCK_NOFOLLOW);
  try {
    const key = statCacheKey(filePath, stat);
    if (statCacheKey(filePath, fs.fstatSync(fd)) !== key) return null;
    const append = previous?.dev === stat.dev && previous.ino === stat.ino
      && stat.size > previous.size && guardMatches(fd, previous.offset, previous.guard);
    const state = append ? { ...previous, messages: new Map(previous.messages) }
      : { dev: stat.dev, ino: stat.ino, offset: 0, messages: new Map() };
    let position = state.offset;
    const fragments = [];
    while (position < stat.size) {
      const bytes = Buffer.allocUnsafe(Math.min(stat.size - position, 512 * 1024));
      const n = fs.readSync(fd, bytes, 0, bytes.length, position);
      if (!n) throw new Error('Short Gemini transcript read');
      position += n;
      const chunk = bytes.subarray(0, n);
      const end = chunk.lastIndexOf(10) + 1;
      if (end) {
        fragments.push(chunk.subarray(0, end));
        foldSessionRecords(state, Buffer.concat(fragments).toString('utf8'));
        fragments.length = 0;
        state.offset = position - (n - end);
      }
      if (end < n) fragments.push(chunk.subarray(end));
    }
    state.size = stat.size;
    state.guard = readGuardAt(fd, state.offset);
    if (!state.guard || statCacheKey(filePath, fs.fstatSync(fd)) !== key) return null;
    const view = fragments.length ? { ...state, messages: new Map(state.messages) } : state;
    if (fragments.length) foldSessionRecords(view, Buffer.concat(fragments).toString('utf8'));
    const session = { sessionId: view.sessionId, messages: [...view.messages.values()] };
    // Rewrites, rewinds and patches can make retained data far smaller than the log.
    const estimatedBytes = stat.size <= MAX_GEMINI_JSON_BYTES ? stat.size * 2
      : session.messages.reduce((sum, msg) => sum + 128 + JSON.stringify(msg).length * 2, 0);
    return { cursor: state, session, estimatedBytes };
  } finally {
    fs.closeSync(fd);
  }
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => (typeof part?.text === 'string' && !part.thought ? part.text : '')).join('');
}

function getParsedSession(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const key = statCacheKey(filePath, stat);
    const cached = _parsedSessionCache.get(filePath);
    if (cached?.key === key) {
      _parsedSessionCache.delete(filePath);
      _parsedSessionCache.set(filePath, cached);
      return cached.session;
    }

    let session = null;
    let estimatedBytes = 0;
    let cursor = null;
    if (filePath.endsWith('.jsonl')) {
      const log = readSessionLog(filePath, stat, cached?.cursor);
      if (!log) return null;
      ({ session, cursor, estimatedBytes } = log);
    } else if (stat.size > MAX_GEMINI_JSON_BYTES) {
      _parsedSessionCacheRejected++;
    } else {
      const content = readSessionJson(filePath, stat.size);
      if (content === null) return null;
      session = JSON.parse(content);
      estimatedBytes = stat.size * 2;
    }
    deleteParsedSessionCache(filePath);
    _parsedSessionCache.set(filePath, { key, session, cursor, estimatedBytes });
    _parsedSessionCacheBytes += estimatedBytes;
    trimParsedSessionCache();
    return session;
  } catch (error) {
    noteReadFailure(error, filePath);
    return null;
  }
}

function resolveParsedSession(filePath, parsedSession) {
  return parsedSession === undefined ? getParsedSession(filePath) : parsedSession;
}

function summarizeGeminiToolArgs(args, { maxLength = 60, basenameFile = true, missingValue = null } = {}) {
  return summarizeSharedToolInput(args, {
    fields: GEMINI_TOOL_INPUT_FIELDS,
    basenameFields: basenameFile ? ['file_path'] : [],
    maxLength,
    missingValue,
    objectFallback: 'json',
  });
}

function summarizeGeminiRawInput(input, { maxLength = 60, missingValue = null } = {}) {
  return summarizeSharedToolInput(input, {
    fields: [],
    maxLength,
    missingValue,
    stringFallback: 'string',
    objectFallback: 'json',
  });
}

const GEMINI_DIALOGUE_INTENT_FIELDS = Object.freeze(['description', 'activeForm', 'i']);
const DIALOGUE_CANDIDATE_LIMIT = 8;

function parseGeminiTimestamp(value) {
  if (value == null || value === '') return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    return Math.abs(numeric) < 1e12 ? numeric * 1000 : numeric;
  }
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseGeminiToolArgs(args) {
  if (args && typeof args === 'object') return args;
  if (typeof args !== 'string') return null;
  try {
    const parsed = JSON.parse(args);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readGeminiToolIntent(args) {
  const value = parseGeminiToolArgs(args);
  if (!value) return null;
  for (const field of GEMINI_DIALOGUE_INTENT_FIELDS) {
    if (typeof value[field] === 'string' && value[field].trim()) {
      return { field, text: value[field] };
    }
  }
  return null;
}

// ─── Token usage ────────────────────────────────────────────

const GEMINI_TOKEN_ALIASES = Object.freeze({
  input: ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens'],
  prompt: ['promptTokenCount', 'input'],
  fallbackInput: ['total_input_tokens'],
  output: ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens', 'candidatesTokenCount', 'total_output_tokens', 'output'],
  cacheRead: ['cached_input_tokens', 'cache_read_input_tokens', 'cacheReadInputTokens', 'cachedContentTokenCount', 'cached'],
  cacheCreate: ['cache_creation_input_tokens', 'cacheCreationInputTokens', 'cache_write'],
  reasoning: ['reasoning_output_tokens', 'reasoningOutputTokens', 'reasoning_tokens', 'thoughtsTokenCount', 'thoughts'],
  total: ['totalTokenCount', 'total_tokens', 'totalTokens', 'total'],
});

function readTokenNumber(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) continue;
    const count = Number(value);
    if (Number.isFinite(count) && count >= 0) return count;
  }
  return null;
}

function geminiContextWindowMax(model) {
  if (!model) return 0;
  return contextWindowForModel(model, 'gemini') || 0;
}

/**
 * Sum the per-message `tokens` objects the Gemini CLI records on 'gemini' turns.
 * The file header documents this field, but parseSession never read it, so cost
 * showed $0.00 for every Gemini session. Values are treated as per-turn deltas;
 * the largest turn total drives context-window occupancy.
 */
function getTokenUsage(filePath, parsedSession) {
  const tokenUsage = {
    availability: 'unavailable',
    totalInput: 0,
    totalOutput: 0,
    cacheRead: 0,
    cacheCreate: 0,
    contextWindow: 0,
    contextWindowMax: 0,
    turnCount: 0,
    reasoningTokens: 0,
    // Gemini reports thinking (thoughtsTokenCount) separately from output, so it
    // must be priced rather than treated as already counted inside output.
    reasoningInOutput: false,
  };

  try {
    const session = resolveParsedSession(filePath, parsedSession);
    const messages = session?.messages;
    if (!Array.isArray(messages)) return tokenUsage;

    let model = null;
    let incomplete = false;
    for (const msg of messages) {
      if (msg?.type !== 'gemini') continue;
      if (msg.model) model = msg.model;

      const tokens = msg.tokens;
      const prompt = readTokenNumber(tokens, GEMINI_TOKEN_ALIASES.prompt);
      const output = readTokenNumber(tokens, GEMINI_TOKEN_ALIASES.output);
      const cacheRead = readTokenNumber(tokens, GEMINI_TOKEN_ALIASES.cacheRead);
      const cacheCreate = readTokenNumber(tokens, GEMINI_TOKEN_ALIASES.cacheCreate);
      const reasoning = readTokenNumber(tokens, GEMINI_TOKEN_ALIASES.reasoning);
      // Gemini CLI records the API's inclusive promptTokenCount as tokens.input.
      const input = readTokenNumber(tokens, GEMINI_TOKEN_ALIASES.input)
        ?? (prompt == null ? readTokenNumber(tokens, GEMINI_TOKEN_ALIASES.fallbackInput) : Math.max(0, prompt - (cacheRead ?? 0)));
      const total = readTokenNumber(tokens, GEMINI_TOKEN_ALIASES.total)
        ?? ((input ?? 0) + (output ?? 0) + (cacheRead ?? 0));
      tokenUsage.contextWindow = Math.max(tokenUsage.contextWindow, total);

      // An unsplit context total cannot be priced. Keep missing coverage across turns.
      if (input === null || output === null) incomplete = true;
      if ([input, output, cacheRead, cacheCreate, reasoning].every(value => value === null)) continue;
      tokenUsage.totalInput += input ?? 0;
      tokenUsage.totalOutput += output ?? 0;
      tokenUsage.cacheRead += cacheRead ?? 0;
      tokenUsage.cacheCreate += cacheCreate ?? 0;
      tokenUsage.reasoningTokens += reasoning ?? 0;
      tokenUsage.turnCount++;
    }

    if (tokenUsage.turnCount) tokenUsage.availability = incomplete ? 'partial' : 'observed';
    tokenUsage.contextWindowMax = geminiContextWindowMax(model);
  } catch { /* ignore */ }

  return tokenUsage;
}

function geminiTurnState(session) {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  const last = messages.findLast(msg => msg?.type !== 'info');
  if (!last || !['user', 'gemini'].includes(last.type)) return deriveTurnState({ known: false });
  const calls = Array.isArray(last.toolCalls) ? last.toolCalls.filter(Boolean) : [];
  const open = calls.filter(tool => tool.result == null && !['success', 'error', 'cancelled'].includes(tool.status));
  // A question blocks the whole batch, so it names the wait over its siblings.
  const pending = selectPendingTool(open, 'gemini', { fallback: 'last' });
  if (pending) return deriveTurnState({ provider: 'gemini', pendingTool: pending.name, pendingSince: parseGeminiTimestamp(last.timestamp) });
  // When every call is cancelled the CLI hands the turn back without asking the
  // model again. Text alone is not a recorded end-of-turn marker.
  const interrupted = calls.length > 0 && calls.every(tool => tool.status === 'cancelled');
  return deriveTurnState({ turnEnded: interrupted || last.finishReason === 'STOP', turnEndedAt: parseGeminiTimestamp(last.timestamp) });
}

// ─── Session parsing ────────────────────────────────────────

/**
 * Extract model/tools/messages from Gemini session JSON
 * Actual format: {sessionId, projectHash, messages: [{type, content, model, ...}]}
 */
function parseSession(filePath, parsedSession, project = null) {
  const detail = {
    model: null,
    lastTool: null,
    lastToolInput: null,
    lastMessage: null,
    dialogueCandidates: [],
  };
  const candidateCounts = { intent: 0, assistant: 0 };
  let collectDialogue = true;
  const addDialogueCandidate = ({ text, kind, source, observedAt, actionId = null }) => {
    if (typeof text !== 'string' || !text.trim()) return;
    if (!collectDialogue || candidateCounts[kind] >= DIALOGUE_CANDIDATE_LIMIT) return;
    const candidate = makeDialogue({
      text,
      kind,
      source,
      observedAt,
      actionId,
      project,
    });
    if (!candidate) return;
    detail.dialogueCandidates.push(candidate);
    candidateCounts[kind]++;
    if (
      candidateCounts.intent >= DIALOGUE_CANDIDATE_LIMIT
      && candidateCounts.assistant >= DIALOGUE_CANDIDATE_LIMIT
    ) {
      collectDialogue = false;
    }
  };

  try {
    const session = resolveParsedSession(filePath, parsedSession);
    if (!session) return detail;

    const messages = session.messages;
    if (!Array.isArray(messages)) return detail;

    // Scan backward from the end
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];

      // Gemini response message
      if (msg.type === 'gemini') {
        // Model information
        if (!detail.model && msg.model) {
          detail.model = msg.model;
        }

        // Text message
        const content = messageText(msg.content);
        const text = content.trim();
        if (!detail.lastMessage && text.length > 0) {
          detail.lastMessage = text.substring(0, 80);
        }
        if (text.length > 0) {
          addDialogueCandidate({
            text: content,
            kind: 'assistant',
            source: 'gemini.message',
            observedAt: parseGeminiTimestamp(msg.timestamp),
            actionId: msg.id || null,
          });
        }

        // Tool use (when functionCall is present)
        if (!detail.lastTool && msg.toolCalls && Array.isArray(msg.toolCalls)) {
          for (const tc of msg.toolCalls) {
            detail.lastTool = tc.name || 'function_call';
            if (tc.args) {
              detail.lastToolInput = summarizeGeminiToolArgs(tc.args, { maxLength: 60, basenameFile: true });
            }
            break;
          }
        }
        if (msg.toolCalls && Array.isArray(msg.toolCalls)) {
          for (const tc of msg.toolCalls) {
            const intent = readGeminiToolIntent(tc.args);
            if (!intent) continue;
            addDialogueCandidate({
              text: intent.text,
              kind: 'intent',
              source: `gemini.tool.${intent.field}`,
              observedAt: parseGeminiTimestamp(msg.timestamp),
              actionId: tc.id || msg.id || null,
            });
          }
        }
      }

      // Tool call result (tool_call type)
      if (!detail.lastTool && msg.type === 'tool_call') {
        detail.lastTool = msg.name || msg.toolName || 'tool';
        if (msg.input) {
          detail.lastToolInput = summarizeGeminiRawInput(msg.input, { maxLength: 60 });
        }
      }

      if (detail.lastMessage && detail.model && detail.lastTool && !collectDialogue) break;
    }
  } catch { /* ignore */ }

  return detail;
}

/**
 * Extract tool history from Gemini sessions
 */
function getToolHistory(filePath, maxItems = 15, parsedSession) {
  const tools = [];
  try {
    const session = resolveParsedSession(filePath, parsedSession);
    if (!session) return tools;
    const messages = session.messages;
    if (!Array.isArray(messages)) return tools;

    for (const msg of messages) {
      // gemini type: check toolCalls
      if (msg.type === 'gemini' && msg.toolCalls && Array.isArray(msg.toolCalls)) {
        for (const tc of msg.toolCalls) {
          const detail = tc.args
            ? summarizeGeminiToolArgs(tc.args, { maxLength: 80, basenameFile: false, missingValue: '' })
            : '';
          tools.push({
            tool: tc.name || 'function_call',
            detail,
            ts: msg.timestamp ? new Date(msg.timestamp).getTime() : 0,
          });
        }
      }

      // tool_call type
      if (msg.type === 'tool_call') {
        const detail = msg.input
          ? summarizeGeminiRawInput(msg.input, { maxLength: 80, missingValue: '' })
          : '';
        tools.push({
          tool: msg.name || msg.toolName || 'tool',
          detail,
          ts: msg.timestamp ? new Date(msg.timestamp).getTime() : 0,
        });
      }
    }
  } catch { /* ignore */ }
  return tools.slice(-maxItems);
}

/**
 * Extract recent messages from Gemini sessions
 */
function getRecentMessages(filePath, maxItems = 5, parsedSession) {
  const msgList = [];
  try {
    const session = resolveParsedSession(filePath, parsedSession);
    if (!session) return msgList;
    const messages = session.messages;
    if (!Array.isArray(messages)) return msgList;

    for (const msg of messages) {
      if (msg.type === 'info') continue; // skip info messages

      const text = messageText(msg.content).trim();
      if (text.length === 0) continue;

      msgList.push({
        role: msg.type === 'gemini' ? 'assistant' : msg.type === 'user' ? 'user' : 'system',
        text: text.substring(0, 200),
        ts: msg.timestamp ? new Date(msg.timestamp).getTime() : 0,
      });
    }
  } catch { /* ignore */ }
  return msgList.slice(-maxItems);
}

function getGitEvents(filePath, context, parsedSession) {
  const events = [];
  try {
    const session = resolveParsedSession(filePath, parsedSession);
    if (!session) return events;
    const messages = session.messages;
    if (!Array.isArray(messages)) return events;

    messages.forEach((msg, msgIndex) => {
      const ts = msg.timestamp || 0;
      if (msg.type === 'gemini' && Array.isArray(msg.toolCalls)) {
        msg.toolCalls.forEach((tc, callIndex) => {
          if (!tc.args) return;
          events.push(...extractGitEventsFromCommandSource(tc.args, {
            ...context,
            ts,
            sourceId: tc.id || msg.id || `${stableHash(JSON.stringify(msg))}:${callIndex}`,
            stderr: '',
          }));
        });
      }

      if (msg.type === 'tool_call' && msg.input) {
        events.push(...extractGitEventsFromCommandSource(msg.input, {
          ...context,
          ts,
          sourceId: msg.id || `${stableHash(JSON.stringify(msg))}:input`,
          stderr: '',
        }));
      }
    });
  } catch { /* ignore */ }
  return dedupeGitEvents(events);
}

/**
 * Scan active session files
 * ~/.gemini/tmp/<project_hash>/chats/session-*.{jsonl,json}
 */
function scanActiveSessions(activeThresholdMs) {
  const results = [];
  const now = Date.now();

  try {
    const projectDirs = fs.readdirSync(TMP_DIR, { withFileTypes: true })
      .filter(d => d.isDirectory());

    for (const projDir of projectDirs) {
      const chatsDir = path.join(TMP_DIR, projDir.name, 'chats');
      let sessionFiles;
      try {
        sessionFiles = fs.readdirSync(chatsDir)
          .filter(f => SESSION_FILE_RE.test(f));
      } catch (error) { noteReadFailure(error, chatsDir); continue; }

      for (const file of sessionFiles) {
        const filePath = path.join(chatsDir, file);
        let stat;
        try { stat = fs.statSync(filePath); } catch (error) { noteReadFailure(error, filePath); continue; }

        if (now - stat.mtimeMs > activeThresholdMs) continue;

        results.push({
          filePath,
          mtime: stat.mtimeMs,
          fileName: file,
          projectHash: projDir.name,
        });
      }
    }
  } catch (error) { noteReadFailure(error); /* ignore */ }

  return results;
}

// ─── Adapter class ────────────────────────────────────

class GeminiAdapter {
  get name() { return 'Gemini CLI'; }
  get provider() { return 'gemini'; }
  get homeDir() { return GEMINI_DIR; }

  isAvailable() {
    return fs.statSync(GEMINI_DIR, { throwIfNoEntry: false })?.isDirectory() === true;
  }

  getActiveSessions(activeThresholdMs) {
    // Resuming a legacy .json chat writes a .jsonl beside it: newest file wins.
    const sessionFiles = scanActiveSessions(activeThresholdMs).sort((a, b) => b.mtime - a.mtime);
    const sessions = [];
    const activeSessionIds = new Set();

    for (const { filePath, mtime, fileName, projectHash } of sessionFiles) {
      const sessionId = SESSION_FILE_RE.exec(fileName)[1];
      const fullSessionId = `gemini-${sessionId}`;
      if (activeSessionIds.has(fullSessionId)) continue;
      activeSessionIds.add(fullSessionId);
      _sessionFileById.set(fullSessionId, filePath);
      const parsedSession = getParsedSession(filePath);
      if (!parsedSession) continue;
      const project = resolveProjectPath(projectHash);
      const detail = parseSession(filePath, parsedSession, project);
      sessions.push(sessionFromFiles({
        sessionId: fullSessionId,
        provider: 'gemini',
        sourceSessionId: parsedSession?.sessionId || null,
        ...geminiTurnState(parsedSession),
        agentId: null,
        agentType: 'main',
        model: detail.model || 'gemini',
        status: 'active',
        lastActivity: mtime,
        project: project,
        lastMessage: detail.lastMessage,
        lastTool: detail.lastTool,
        lastToolInput: detail.lastToolInput,
        dialogue: pickDialogue(detail.dialogueCandidates, { now: Date.now() }),
        tokenUsage: getTokenUsage(filePath, parsedSession),
        gitEvents: getGitEvents(filePath, {
          provider: 'gemini',
          sessionId: fullSessionId,
          project,
        }, parsedSession),
        parentSessionId: null,
      }, filePath));
    }
    for (const sessionId of _sessionFileById.keys()) {
      if (!activeSessionIds.has(sessionId)) _sessionFileById.delete(sessionId);
    }

    return sessions.sort((a, b) => b.lastActivity - a.lastActivity);
  }

  getSessionDetail(sessionId, project) {
    const cleanId = sessionId.replace('gemini-', '');
    const indexedPath = _sessionFileById.get(sessionId);
    if (indexedPath && fs.existsSync(indexedPath)) {
      const parsedSession = getParsedSession(indexedPath);
      return createDetailResponse({
        toolHistory: getToolHistory(indexedPath, 15, parsedSession),
        messages: getRecentMessages(indexedPath, 5, parsedSession),
        tokenUsage: getTokenUsage(indexedPath, parsedSession),
        sessionId,
      });
    }

    const sessionFiles = scanActiveSessions(30 * 60 * 1000).sort((a, b) => b.mtime - a.mtime);
    for (const { filePath, fileName } of sessionFiles) {
      const fileId = SESSION_FILE_RE.exec(fileName)[1];
      if (fileId === cleanId) {
        _sessionFileById.set(sessionId, filePath);
        const parsedSession = getParsedSession(filePath);
        return createDetailResponse({
          toolHistory: getToolHistory(filePath, 15, parsedSession),
          messages: getRecentMessages(filePath, 5, parsedSession),
          tokenUsage: getTokenUsage(filePath, parsedSession),
          sessionId,
        });
      }
    }

    return createDetailResponse({ sessionId });
  }

  getWatchPaths({ sessions = [] } = {}) {
    const paths = [];
    if (fs.existsSync(GEMINI_DIR)) {
      paths.push({ type: 'directory', path: GEMINI_DIR, filters: ['tmp'], scope: 'discovery', kind: 'discovery' });
    }
    if (fs.existsSync(TMP_DIR)) {
      paths.push({ type: 'directory', path: TMP_DIR, scope: 'discovery', kind: 'discovery' });
    }
    for (const session of sessions) {
      const filePath = _sessionFileById.get(session.sessionId);
      if (!filePath || !fs.existsSync(filePath)) continue;
      const chatsDir = path.dirname(filePath);
      const dirtyTarget = {
        sessionId: session.sessionId,
        project: session.project,
      };
      paths.push({ type: 'directory', path: path.dirname(chatsDir), scope: 'recent', kind: 'discovery', activity: session.lastActivity });
      paths.push({
        type: 'directory',
        path: chatsDir,
        filters: ['.json', '.jsonl'],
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
    _parsedSessionCache.clear();
    _parsedSessionCacheBytes = 0;
    _sessionFileById.clear();
    _hashToPathCache.clear();
    projectRegistry = null;
  }

  invalidateCachesForDirty(dirty = {}) {
    if (dirty.kind === 'transcript' && dirty.path) {
      const cached = _parsedSessionCache.get(dirty.path);
      if (cached) cached.key = null;
      return;
    }
    if (dirty.kind === 'discovery' || dirty.kind === 'reconcile') {
      const signatures = new Map();
      for (const [projectHash, { projectPath, directories }] of _hashToPathCache) {
        if (projectPath && fs.existsSync(projectPath)) continue;
        if (!projectPath && [...directories].every(([dir, key]) => {
          if (!signatures.has(dir)) signatures.set(dir, fileSignature(dir));
          return signatures.get(dir) === key;
        })) continue;
        _hashToPathCache.delete(projectHash);
      }
      for (const [sessionId, filePath] of _sessionFileById) {
        if (!fs.existsSync(filePath)) _sessionFileById.delete(sessionId);
      }
    }
  }

  getPerfStats() {
    return {
      parsedSessionEntries: _parsedSessionCache.size,
      parsedSessionBytes: _parsedSessionCacheBytes,
      parsedSessionByteLimit: SESSION_CACHE_MAX_BYTES,
      parsedSessionRejected: _parsedSessionCacheRejected,
      indexedSessions: _sessionFileById.size,
      hashToPathEntries: _hashToPathCache.size,
    };
  }
}

module.exports = { GeminiAdapter };
