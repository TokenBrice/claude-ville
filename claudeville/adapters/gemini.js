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
 * Restore project paths: projectHash is the SHA-256 hash of cwd
 * Hash known project paths to map them
 */
const fs = require('fs');
const { deriveTurnState } = require('./turnState');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { dedupeGitEvents, extractGitEventsFromCommandSource, stableHash } = require('./gitEvents');
const { makeDialogue, pickDialogue } = require('./dialogue');
const { contextWindowForModel } = require('../src/config/models.generated.js');
const {
  createDetailResponse,
  statCacheKey,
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

function cacheResolvedProjectPath(projectHash, projectPath) {
  _hashToPathCache.delete(projectHash);
  _hashToPathCache.set(projectHash, projectPath);
  trimCache(_hashToPathCache, HASH_TO_PATH_CACHE_MAX);
  return projectPath;
}

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

function resolveProjectPath(projectHash) {
  // Check cache
  if (_hashToPathCache.has(projectHash)) {
    const cached = _hashToPathCache.get(projectHash);
    _hashToPathCache.delete(projectHash);
    _hashToPathCache.set(projectHash, cached);
    return cached;
  }

  const homeDir = os.homedir();

  // Candidate 1: home directory itself
  if (sha256(homeDir) === projectHash) {
    return cacheResolvedProjectPath(projectHash, homeDir);
  }

  // Candidate 2: first-level children under the home directory (Desktop, Documents, Projects etc.)
  const commonDirs = ['Desktop', 'Documents', 'Projects', 'Developer', 'dev', 'src', 'code', 'repos', 'workspace', 'work'];
  for (const dir of commonDirs) {
    const fullPath = path.join(homeDir, dir);
    if (sha256(fullPath) === projectHash) {
      return cacheResolvedProjectPath(projectHash, fullPath);
    }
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

  // Candidate 3: check hashes from Claude Code project paths
  const claudeProjectsDir = path.join(homeDir, '.claude', 'projects');
  try {
    if (fs.existsSync(claudeProjectsDir)) {
      const projDirs = fs.readdirSync(claudeProjectsDir);
      for (const dir of projDirs) {
        // Claude projects directory name: -Users-name-path format
        const projPath = '/' + dir.replace(/-/g, '/').replace(/^\//, '');
        if (sha256(projPath) === projectHash) {
          return cacheResolvedProjectPath(projectHash, projPath);
        }
      }
    }
  } catch { /* ignore */ }

  // Mapping failed; return null (do not show the hash directory name)
  return cacheResolvedProjectPath(projectHash, null);
}

function readSessionJson(filePath, size) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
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
function foldSessionRecords(content) {
  let metadata = {};
  const messages = new Map();
  const add = list => {
    for (const msg of list) if (typeof msg?.id === 'string') messages.set(msg.id, msg);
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
        if (update.content !== undefined) msg.content = update.content;
        for (const call of Array.isArray(update.toolCalls) ? update.toolCalls : []) {
          const target = msg.toolCalls?.find(tc => tc.id === call.id);
          if (target && 'result' in call) target.result = call.result;
        }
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
      metadata = { ...metadata, ...update };
    }
  }
  return { ...metadata, messages: [...messages.values()] };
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
    if (stat.size > MAX_GEMINI_JSON_BYTES) {
      _parsedSessionCacheRejected++;
    } else {
      const content = readSessionJson(filePath, stat.size);
      if (content === null) return null;
      session = filePath.endsWith('.jsonl') ? foldSessionRecords(content) : JSON.parse(content);
      estimatedBytes = stat.size * 2;
    }
    deleteParsedSessionCache(filePath);
    _parsedSessionCache.set(filePath, { key, session, estimatedBytes });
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
  prompt: ['promptTokenCount'],
  fallbackInput: ['total_input_tokens', 'input'],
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
      if (!model && msg.model) model = msg.model;

      const tokens = msg.tokens;
      const prompt = readTokenNumber(tokens, GEMINI_TOKEN_ALIASES.prompt);
      const output = readTokenNumber(tokens, GEMINI_TOKEN_ALIASES.output);
      const cacheRead = readTokenNumber(tokens, GEMINI_TOKEN_ALIASES.cacheRead);
      const cacheCreate = readTokenNumber(tokens, GEMINI_TOKEN_ALIASES.cacheCreate);
      const reasoning = readTokenNumber(tokens, GEMINI_TOKEN_ALIASES.reasoning);
      // The API's promptTokenCount includes cached input. CLI split fields do not.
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
  const pending = open.find(tool => tool.name === 'ask_user') || open.at(-1);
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

      if (detail.lastMessage && detail.model) break;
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
  }

  invalidateCachesForDirty(dirty = {}) {
    if (dirty.kind === 'transcript' && dirty.path) {
      deleteParsedSessionCache(dirty.path);
      return;
    }
    if (dirty.kind === 'discovery' || dirty.kind === 'reconcile') {
      for (const [projectHash, projectPath] of _hashToPathCache) {
        if (projectPath && fs.existsSync(projectPath)) continue;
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
