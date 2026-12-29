/**
 * Grok CLI adapter (xAI)
 * Data source: ~/.grok/
 *
 * Session layout:
 *   ~/.grok/sessions/<url-encoded-cwd>/<session-id>/
 *     summary.json        — id, cwd, model, title, timestamps, reasoning_effort
 *     updates.jsonl       — ACP session updates (tool calls, message chunks)
 *     chat_history.jsonl  — raw model messages + tool_calls
 *     events.jsonl        — internal telemetry (tool_started/completed, phases)
 *     subagents/          — optional child sessions
 *
 * Active process index (optional hint, not required for discovery):
 *   ~/.grok/active_sessions.json → [{ session_id, pid, cwd, opened_at }]
 */
const fs = require('fs');
const { stateDbWatchPaths } = require('./lib/t3StateDb');
const { deriveTurnState, selectPendingTool, WaitReason } = require('./turnState');
const path = require('path');
const os = require('os');
const { frozenGitEventFields, dedupeGitEvents, extractGitEventsFromCommandSource, stableHash } = require('./gitEvents');
const {
  createDetailResponse,
  getJsonlDiagnostics,
  getTailCacheDiagnostics,
  normalizeCacheTokens,
  createJsonlReader,
  parseEpochMsScalingSeconds,
  summarizeToolInput: summarizeSharedToolInput,
  trimCache,
  statCacheKey,
  fileSignature,
  safeJsonParse,
  noteReadFailure,
  sessionFileReadFailed,
  sessionFromFiles,
  stripSessionIdPrefix,
} = require('./shared');
const { finalMessage, makeDialogue, pickDialogue } = require('./dialogue');
const { resumeCommand } = require('./lib/resumeCommand');
const { readT3Lineage, readT3RenamedTitles } = require('./t3code');
const { normalizeToolResults, toolResultId, toolResultLocation } = require('./toolResults');
const { contextWindowForModel } = require('../src/config/models.generated.js');

const MAX_DIALOGUE_CANDIDATES_PER_KIND = 8;

const GROK_DIR = path.join(os.homedir(), '.grok');
const SESSIONS_DIR = path.join(GROK_DIR, 'sessions');

const MAX_HEAD_BYTES = 512 * 1024;
const TAIL_CHUNK_BYTES = 64 * 1024;
const MAX_TAIL_BYTES = 8 * 1024 * 1024;
const SESSION_CACHE_MAX = 256;
const DETAIL_SCAN_LINES = 400;
const GIT_EVENT_SCAN_LINES = 2000;
const EVENTS_SCAN_LINES = 200;
const GROK_CACHE_FIELD_MAP = Object.freeze({
  // Grok's ACP stream currently exposes only a cumulative context total.
  cacheRead: [],
  cacheCreate: [],
});

const GROK_TOOL_INPUT_FIELDS = Object.freeze([
  'command',
  'cmd',
  'file_path',
  'target_file',
  'path',
  'pattern',
  'query',
  'url',
  'description',
  'prompt',
  'content',
]);

const _sessionIndex = new Map(); // sessionId (with prefix) -> { dir, summaryPath, updatesPath, chatPath }
const _summaryCache = new Map(); // summaryPath -> { key, summary }
const _tailParseCache = new Map(); // filePath -> { key, detail }
const _subagentMetaCache = new Map(); // meta.json path -> { key, childId, parentId }
const _projectSessionsCache = new Map(); // projectPath -> { key, entries }
const _discoveryPerf = {
  activePasses: 0,
  filesDiscovered: 0,
  filesStatted: 0,
  filesSkippedBeforeRead: 0,
  filesOpened: 0,
  bytesRead: 0,
  linesParsed: 0,
  cacheHits: 0,
  cacheMisses: 0,
  statErrors: 0,
  lastPassAt: null,
  lastPassDurationMs: 0,
  lastFilesDiscovered: 0,
  lastFilesStatted: 0,
  lastFilesSkippedBeforeRead: 0,
  lastFilesOpened: 0,
  lastBytesRead: 0,
  lastLinesParsed: 0,
  lastCacheHits: 0,
  lastCacheMisses: 0,
  lastStatErrors: 0,
  projectCacheHits: 0,
  projectCacheMisses: 0,
  lastDiscoveredSessions: 0,
  lastActiveSessions: 0,
};

const MAX_SUBAGENT_META_READS = 2000;

// ─── Helpers ────────────────────────────────────────────────

const readJsonLines = createJsonlReader({
  count: 100,
  headMaxBytes: MAX_HEAD_BYTES,
  tailChunkBytes: TAIL_CHUNK_BYTES,
  tailMaxBytes: MAX_TAIL_BYTES,
  source: 'grok',
});
function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (error) {
    noteReadFailure(error, filePath);
    return null;
  }
}

function decodeProjectDirName(encoded) {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

function getSummaryRecord(summaryPath, fileStat = null) {
  try {
    const stat = fileStat || fs.statSync(summaryPath);
    const key = statCacheKey(summaryPath, stat);
    const cached = _summaryCache.get(summaryPath);
    if (cached?.key === key) {
      _summaryCache.delete(summaryPath);
      _summaryCache.set(summaryPath, cached);
      return { summary: cached.summary, hit: true };
    }
    const summary = readJsonFile(summaryPath);
    if (!summary) return { summary: null, hit: false };
    _summaryCache.set(summaryPath, { key, summary });
    trimCache(_summaryCache, SESSION_CACHE_MAX);
    return { summary, hit: false };
  } catch (error) {
    noteReadFailure(error, summaryPath);
    return { summary: null, hit: false };
  }
}

function getSummary(summaryPath, fileStat = null) {
  return getSummaryRecord(summaryPath, fileStat).summary;
}

function summarizeGrokToolInput(input, { maxLength = 60, missingValue = null } = {}) {
  return summarizeSharedToolInput(input, {
    fields: GROK_TOOL_INPUT_FIELDS,
    basenameFields: ['file_path', 'target_file', 'path'],
    maxLength,
    missingValue,
    objectFallback: 'json',
    stringFallback: 'string',
  });
}

function toolNameFromUpdate(update) {
  if (!update || typeof update !== 'object') return null;
  const metaTool = update._meta?.['x.ai/tool'] || update._meta?.xai_tool || null;
  return (
    metaTool?.name
    || update.title
    || update.toolName
    || update.tool_name
    || update.name
    || null
  );
}

function toolInputFromUpdate(update) {
  if (!update || typeof update !== 'object') return null;
  if (update.rawInput && typeof update.rawInput === 'object') return update.rawInput;
  const metaTool = update._meta?.['x.ai/tool'] || null;
  if (metaTool?.input && typeof metaTool.input === 'object') return metaTool.input;
  return null;
}

function extractTextContent(content) {
  if (!content) return null;
  if (typeof content === 'string') return content.trim() || null;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part === 'object') {
        if (typeof part.text === 'string') parts.push(part.text);
        else if (part.type === 'text' && typeof part.content === 'string') parts.push(part.content);
      }
    }
    const joined = parts.join('').trim();
    return joined || null;
  }
  if (typeof content === 'object' && typeof content.text === 'string') {
    return content.text.trim() || null;
  }
  return null;
}

function recordTimestampMs(record, { includeMeta = false } = {}) {
  const timestamp = parseEpochMsScalingSeconds(record?.timestamp);
  if (timestamp || !includeMeta) return timestamp;
  return parseEpochMsScalingSeconds(record?.params?._meta?.agentTimestampMs);
}

function actionIdFromRecord(record, update = null) {
  return record?.params?._meta?.eventId
    || record?._meta?.eventId
    || update?.toolCallId
    || update?.tool_call_id
    || update?.itemId
    || update?.item_id
    || update?.messageId
    || update?.message_id
    || record?.id
    || null;
}

// ─── Session scan ───────────────────────────────────────────

function listSessionDirs() {
  const results = [];
  let projectDirs = [];
  try {
    projectDirs = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'));
  } catch (error) {
    noteReadFailure(error);
    return results;
  }

  for (const projectDir of projectDirs) {
    const projectPath = path.join(SESSIONS_DIR, projectDir.name);
    const projectFromName = decodeProjectDirName(projectDir.name);
    let projectKey;
    try {
      projectKey = statCacheKey(projectPath, fs.statSync(projectPath));
    } catch (error) {
      noteReadFailure(error, projectPath);
      continue;
    }
    const cached = _projectSessionsCache.get(projectPath);
    if (cached?.key === projectKey) {
      _discoveryPerf.projectCacheHits++;
      results.push(...cached.entries);
      continue;
    }
    _discoveryPerf.projectCacheMisses++;

    let sessionDirs = [];
    try {
      sessionDirs = fs.readdirSync(projectPath, { withFileTypes: true })
        .filter((entry) => entry.isDirectory());
    } catch (error) {
      noteReadFailure(error, projectPath);
      continue;
    }

    const projectEntries = [];
    for (const sessionDir of sessionDirs) {
      const dir = path.join(projectPath, sessionDir.name);
      const summaryPath = path.join(dir, 'summary.json');
      projectEntries.push({
        dir,
        sessionUuid: sessionDir.name,
        projectFromName,
        summaryPath,
        updatesPath: path.join(dir, 'updates.jsonl'),
        chatPath: path.join(dir, 'chat_history.jsonl'),
        eventsPath: path.join(dir, 'events.jsonl'),
      });
    }
    _projectSessionsCache.set(projectPath, { key: projectKey, entries: projectEntries });
    trimCache(_projectSessionsCache, SESSION_CACHE_MAX);
    results.push(...projectEntries);
  }
  const activeProjects = new Set(projectDirs.map(projectDir => path.join(SESSIONS_DIR, projectDir.name)));
  for (const projectPath of _projectSessionsCache.keys()) {
    if (!activeProjects.has(projectPath)) _projectSessionsCache.delete(projectPath);
  }
  _discoveryPerf.lastDiscoveredSessions = results.length;
  return results;
}

function readSubagentMeta(metaPath) {
  try {
    const stat = fs.statSync(metaPath);
    const key = statCacheKey(metaPath, stat);
    const cached = _subagentMetaCache.get(metaPath);
    if (cached?.key === key) {
      _subagentMetaCache.delete(metaPath);
      _subagentMetaCache.set(metaPath, cached);
      return cached;
    }
    const meta = readJsonFile(metaPath);
    if (!meta) return null;
    const record = {
      key,
      childId: meta.child_session_id || meta.subagent_id || null,
      parentId: meta.parent_session_id || null,
    };
    _subagentMetaCache.set(metaPath, record);
    trimCache(_subagentMetaCache, SESSION_CACHE_MAX);
    return record;
  } catch {
    return null;
  }
}

// Grok records the parent link under <parentDir>/subagents/<childId>/meta.json,
// not on the child's own summary. Build a child→parent map once per scan so
// subagent sessions can resolve their owner without rescanning per session.
function buildSubagentParentIndex(entries, wantedChildIds = null) {
  const childToParent = new Map();
  const wanted = wantedChildIds ? new Set(wantedChildIds) : null;
  let reads = 0;
  for (const entry of entries) {
    if (wanted && childToParent.size >= wanted.size) break;
    if (reads >= MAX_SUBAGENT_META_READS) break;
    const subagentsDir = path.join(entry.dir, 'subagents');
    let childDirs;
    try {
      childDirs = fs.readdirSync(subagentsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }
    for (const child of childDirs) {
      if (wanted && !wanted.has(child.name)) continue;
      if (reads >= MAX_SUBAGENT_META_READS) break;
      reads++;
      const meta = readSubagentMeta(path.join(subagentsDir, child.name, 'meta.json'));
      const childId = meta?.childId || child.name;
      const parentId = meta?.parentId || entry.sessionUuid;
      if (childId && parentId && (!wanted || wanted.has(childId))) {
        childToParent.set(childId, parentId);
      }
    }
  }
  return childToParent;
}

// Probe each stream once per discovery pass. A directory mtime alone cannot
// detect appends, but the same stats can serve both eligibility and liveFold.
function sessionActivity(entry, sessionStat, summaryStat) {
  let latest = Math.max(sessionStat.mtimeMs, summaryStat.mtimeMs);
  const signatures = [];
  for (const file of [entry.updatesPath, entry.chatPath, entry.eventsPath]) {
    let stat;
    try {
      stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat) latest = Math.max(latest, stat.mtimeMs);
    } catch (error) { noteReadFailure(error, file); }
    signatures.push(stat ? statCacheKey(file, stat) : 'missing');
  }
  return { latest, signatures };
}

function inactiveByAge(ageMs, threshold) {
  return threshold != null && (
    threshold <= 0
    || (Number.isFinite(threshold) && Number.isFinite(ageMs) && ageMs >= 0 && ageMs > threshold)
  );
}

function parseLiveDetail(entry, project = null) {
  const detail = {
    lastTool: null,
    lastToolInput: null,
    lastMessage: null,
    contextTokens: 0,
    lifecycle: deriveTurnState({ known: false }),
    latestUpdateAt: 0,
    finalMessage: null,
    dialogueCandidates: [],
  };
  const dialogueCounts = { thinking: 0, assistant: 0 };

  const addDialogue = ({ text, kind, source, record, update, actionId = undefined }) => {
    if (typeof text !== 'string' || !text.trim()) return;
    if (dialogueCounts[kind] >= MAX_DIALOGUE_CANDIDATES_PER_KIND) return;

    const candidate = makeDialogue({
      text,
      kind,
      source,
      observedAt: recordTimestampMs(record, { includeMeta: true }),
      actionId: actionId === undefined ? actionIdFromRecord(record, update) : actionId,
      project,
    });
    if (!candidate) return;
    detail.dialogueCandidates.push(candidate);
    dialogueCounts[kind] += 1;
  };

  // Prefer updates.jsonl — authoritative live tool/message stream.
  // shared.readJsonLines already returns parsed objects.
  if (fs.existsSync(entry.updatesPath)) {
    const records = readJsonLines(entry.updatesPath, { from: 'end', count: DETAIL_SCAN_LINES });
    const pending = new Map();
    let known = false;
    let turnEnded = false;
    let turnEndedAt = null;
    let turnText = null;
    let finalText = null;
    let previousKind = null;
    const messages = new Map();
    let previousMessage;
    for (const record of records) {
      const update = record?.params?.update || record?.update;
      const kind = update?.sessionUpdate;
      const at = recordTimestampMs(record, { includeMeta: true });
      if (kind === 'user_message_chunk') {
        known = true;
        turnEnded = false;
        turnText = null;
        pending.clear();
        if (at > detail.latestUpdateAt) detail.latestUpdateAt = at;
      }
      if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
        known = true;
        turnEnded = false;
        if (at > detail.latestUpdateAt) detail.latestUpdateAt = at;
      }
      if (kind === 'agent_message_chunk') {
        const text = typeof update.content === 'string' ? update.content
          : typeof update.content?.text === 'string' ? update.content.text : extractTextContent(update.content);
        if (previousKind === kind) messages.delete(previousMessage);
        turnText = previousKind === kind ? `${turnText || ''}${text || ''}` : text;
        messages.set(record, turnText);
        previousMessage = record;
      }
      if (kind === 'turn_completed') {
        known = true;
        turnEnded = true;
        turnEndedAt = at || null;
        if (at > detail.latestUpdateAt) detail.latestUpdateAt = at;
        finalText = turnText;
        pending.clear();
      }
      previousKind = kind;
      if (kind === 'tool_call' && update.toolCallId) {
        known = true;
        turnEnded = false;
        if (at > detail.latestUpdateAt) detail.latestUpdateAt = at;
        pending.set(update.toolCallId, { tool: toolNameFromUpdate(update) || 'tool', since: at });
      }
      if (kind === 'tool_call_update' && ['completed', 'failed'].includes(update.status)) {
        pending.delete(update.toolCallId);
        if (at > detail.latestUpdateAt) detail.latestUpdateAt = at;
      }
    }
    const selectedPending = selectPendingTool(pending.values(), 'grok', { fallback: 'last' });
    detail.lifecycle = deriveTurnState({
      provider: 'grok',
      known,
      turnEnded,
      turnEndedAt,
      pendingTool: selectedPending?.tool || null,
      pendingSince: selectedPending?.since || null,
    });
    detail.finalMessage = finalMessage(finalText, { project });
    for (let i = records.length - 1; i >= 0; i--) {
      const record = records[i];
      if (!record || typeof record !== 'object') continue;
      const update = record?.params?.update || record?.update || null;
      const meta = record?.params?._meta || record?._meta || {};
      if (Number.isFinite(Number(meta.totalTokens)) && !detail.contextTokens) {
        detail.contextTokens = Number(meta.totalTokens);
      }
      if (!update || typeof update !== 'object') continue;
      const kind = update.sessionUpdate;

      if (!detail.lastTool && (kind === 'tool_call' || kind === 'tool_call_update')) {
        const name = toolNameFromUpdate(update);
        if (name) {
          detail.lastTool = name;
          const input = toolInputFromUpdate(update);
          if (input) detail.lastToolInput = summarizeGrokToolInput(input, { maxLength: 60 });
        }
      }

      if (kind === 'agent_thought_chunk') {
        addDialogue({
          text: extractTextContent(update.content),
          kind: 'thinking',
          source: 'grok.thought.chunk',
          actionId: record?.params?._meta?.eventId || null,
          record,
          update,
        });
      } else if (messages.has(record)) {
        const text = messages.get(record)?.trim();
        addDialogue({
          text,
          kind: 'assistant',
          source: 'grok.message',
          record,
          update,
        });
        if (!detail.lastMessage && text) detail.lastMessage = text.substring(0, 80);
      }

      if (
        detail.lastTool
        && detail.lastMessage
        && detail.contextTokens
        && dialogueCounts.thinking >= MAX_DIALOGUE_CANDIDATES_PER_KIND
        && dialogueCounts.assistant >= MAX_DIALOGUE_CANDIDATES_PER_KIND
      ) break;
    }

    // If no agent_message_chunk yet, fall back to the latest user chunk for a breadcrumb.
    if (!detail.lastMessage) {
      for (let i = records.length - 1; i >= 0; i--) {
        const record = records[i];
        const update = record?.params?.update || null;
        if (update?.sessionUpdate === 'user_message_chunk') {
          const text = extractTextContent(update.content);
          if (text) {
            detail.lastMessage = text.substring(0, 80);
            break;
          }
        }
      }
    }
  }

  // chat_history fallback for last tool / assistant text when updates are sparse.
  if ((!detail.lastTool || !detail.lastMessage) && fs.existsSync(entry.chatPath)) {
    const records = readJsonLines(entry.chatPath, { from: 'end', count: 80 });
    if (detail.lifecycle.turnState === 'unknown') {
      const pending = new Map();
      let known = false;
      for (const record of records) {
        const at = recordTimestampMs(record, { includeMeta: true });
        if (record?.type === 'user') {
          known = true;
          pending.clear();
          if (at > detail.latestUpdateAt) detail.latestUpdateAt = at;
        }
        if (record?.type === 'assistant') {
          known = true;
          if (at > detail.latestUpdateAt) detail.latestUpdateAt = at;
          for (const call of Array.isArray(record.tool_calls) ? record.tool_calls : []) {
            if (call.id) pending.set(call.id, { tool: call.name || 'tool', since: at });
          }
        }
        if (record?.type === 'tool_result') pending.delete(record.tool_call_id);
      }
      const selectedChatPending = selectPendingTool(pending.values(), 'grok', { fallback: 'last' });
      detail.lifecycle = deriveTurnState({
        provider: 'grok',
        known,
        pendingTool: selectedChatPending?.tool || null,
        pendingSince: selectedChatPending?.since || null,
      });
    }
    for (let i = records.length - 1; i >= 0; i--) {
      const record = records[i];
      if (!record || typeof record !== 'object') continue;
      if (!detail.lastTool && record.type === 'assistant' && Array.isArray(record.tool_calls) && record.tool_calls.length) {
        const tc = record.tool_calls[record.tool_calls.length - 1];
        detail.lastTool = tc.name || 'tool';
        let args = tc.arguments;
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch { /* keep string */ }
        }
        if (args) detail.lastToolInput = summarizeGrokToolInput(args, { maxLength: 60 });
      }
      if (!detail.lastMessage && record.type === 'assistant') {
        const text = extractTextContent(record.content);
        if (text) detail.lastMessage = text.substring(0, 80);
      }
      if (detail.lastTool && detail.lastMessage) break;
    }
  }

  return detail;
}

function getToolHistory(entry, maxItems = 15) {
  const tools = [];
  if (fs.existsSync(entry.updatesPath)) {
    const records = readJsonLines(entry.updatesPath, { from: 'end', count: DETAIL_SCAN_LINES });
    for (const record of records) {
      if (!record || typeof record !== 'object') continue;
      const update = record?.params?.update;
      if (!update || update.sessionUpdate !== 'tool_call') continue;
      const name = toolNameFromUpdate(update) || 'tool';
      const input = toolInputFromUpdate(update);
      const ts = parseEpochMsScalingSeconds(record.timestamp)
        || parseEpochMsScalingSeconds(record?.params?._meta?.agentTimestampMs)
        || 0;
      tools.push({
        tool: name,
        detail: input ? summarizeGrokToolInput(input, { maxLength: 80, missingValue: '' }) : '',
        ts,
      });
    }
    if (tools.length) return tools.slice(-maxItems);
  }

  if (fs.existsSync(entry.chatPath)) {
    const records = readJsonLines(entry.chatPath, { from: 'end', count: 200 });
    for (const record of records) {
      if (!record || typeof record !== 'object') continue;
      if (record.type !== 'assistant' || !Array.isArray(record.tool_calls)) continue;
      for (const tc of record.tool_calls) {
        let args = tc.arguments;
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch { /* keep */ }
        }
        tools.push({
          tool: tc.name || 'tool',
          detail: args ? summarizeGrokToolInput(args, { maxLength: 80, missingValue: '' }) : '',
          ts: 0,
        });
      }
    }
  }
  return tools.slice(-maxItems);
}

function getRecentMessages(entry, maxItems = 5) {
  const messages = [];

  // Prefer chat_history — full turns rather than streaming chunks.
  if (fs.existsSync(entry.chatPath)) {
    const records = readJsonLines(entry.chatPath, { from: 'end', count: 120 });
    for (const record of records) {
      if (!record || typeof record !== 'object') continue;
      if (record.type === 'system' || record.type === 'tool_result' || record.type === 'reasoning') continue;
      const role = record.type === 'assistant' ? 'assistant'
        : record.type === 'user' ? 'user'
          : null;
      if (!role) continue;
      const text = extractTextContent(record.content);
      if (!text) continue;
      messages.push({ role, text: text.substring(0, 200), ts: 0 });
    }
    if (messages.length) return messages.slice(-maxItems);
  }

  if (fs.existsSync(entry.updatesPath)) {
    const records = readJsonLines(entry.updatesPath, { from: 'end', count: DETAIL_SCAN_LINES });
    let assistantBuf = '';
    let userBuf = '';
    for (const record of records) {
      if (!record || typeof record !== 'object') continue;
      const update = record?.params?.update;
      if (!update) continue;
      const text = extractTextContent(update.content);
      if (!text) continue;
      if (update.sessionUpdate === 'agent_message_chunk') assistantBuf += text;
      else if (update.sessionUpdate === 'user_message_chunk') userBuf += text;
    }
    if (userBuf.trim()) messages.push({ role: 'user', text: userBuf.trim().substring(0, 200), ts: 0 });
    if (assistantBuf.trim()) messages.push({ role: 'assistant', text: assistantBuf.trim().substring(0, 200), ts: 0 });
  }
  return messages.slice(-maxItems);
}

// Sparse updates can fall back to chat for either dialogue or git events.
// A change to either source must invalidate the entire projection.
function liveFold(entry, sessionId, project, signatures) {
  const signature = () => JSON.stringify([sessionId, project, fileSignature(entry.updatesPath), fileSignature(entry.chatPath)]);
  const key = JSON.stringify([sessionId, project, signatures[0], signatures[1]]);
  const cached = _tailParseCache.get(entry.dir);
  if (cached?.key === key && cached.frozen.every(([id, ref]) => frozenGitEventFields(id) === ref)) return cached;
  // Populate the largest shared tail first so the summary uses the same read.
  const { events, results } = getToolOutcomes(entry, { provider: 'grok', sessionId, project });
  const detail = parseLiveDetail(entry, project);
  const fold = { key, detail, events, results, frozen: events.map(event => [event.id, frozenGitEventFields(event.id)]) };
  if (!sessionFileReadFailed(entry.updatesPath) && !sessionFileReadFailed(entry.chatPath)
    && !events.some(event => event.unresolved) && signature() === key) {
    _tailParseCache.set(entry.dir, fold);
    trimCache(_tailParseCache, SESSION_CACHE_MAX);
  }
  return fold;
}

// events.jsonl alone records permission prompts and how a turn ended. It is read
// outside liveFold: it grows on every phase change, which must not reparse the rest.
function withTurnEvents(entry, lifecycle, latestUpdateAt = 0) {
  if (!fs.existsSync(entry.eventsPath)) return lifecycle;
  const waiting = [];
  let failed = null;
  let closedAt = null;
  for (const record of readJsonLines(entry.eventsPath, { from: 'end', count: EVENTS_SCAN_LINES })) {
    const type = record?.type;
    const at = parseEpochMsScalingSeconds(record?.ts) || null;
    if (type === 'turn_started' || type === 'turn_ended') {
      waiting.length = 0;
      closedAt = type === 'turn_ended' ? at : null;
      failed = type === 'turn_ended' && record.outcome === 'error' ? { kind: 'turn_error', status: null, at } : null;
    } else if (type === 'permission_requested') {
      waiting.push({ tool: record.tool_name || 'tool', at });
    } else if (type === 'permission_resolved') {
      const index = waiting.findIndex(request => request.tool === (record.tool_name || 'tool'));
      if (index >= 0) waiting.splice(index, 1);
    }
  }
  if (waiting.length) {
    const waitAt = waiting[0].at || 0;
    if (!latestUpdateAt || !waitAt || waitAt >= latestUpdateAt) {
      return {
        ...deriveTurnState({ pendingTool: waiting[0].tool, pendingSince: waiting[0].at, provider: 'grok' }),
        awaitingSince: waiting[0].at,
        waitReason: WaitReason.APPROVAL,
      };
    }
  }
  if (closedAt === null) return lifecycle;
  if (latestUpdateAt && closedAt < latestUpdateAt) return lifecycle;
  const ended = lifecycle.turnState === 'awaiting_input'
    ? lifecycle : deriveTurnState({ turnEnded: true, turnEndedAt: closedAt, provider: 'grok' });
  return failed ? { ...ended, apiError: failed } : ended;
}

function getToolOutcomes(entry, context) {
  const events = [];
  const sources = [];
  const results = [];
  const calls = new Map();

  if (fs.existsSync(entry.updatesPath)) {
    const records = readJsonLines(entry.updatesPath, { from: 'end', count: GIT_EVENT_SCAN_LINES });
    records.forEach((record, index) => {
      const update = record?.params?.update || record?.update;
      if (!['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) return;
      const ts = recordTimestampMs(record, { includeMeta: true });
      const sourceId = update.toolCallId || `${stableHash(JSON.stringify(record))}:${index}`;
      const call = calls.get(sourceId) || { sourceId, ts };
      const input = toolInputFromUpdate(update);
      if (input) call.input = { ...call.input, ...input };
      call.tool ||= toolNameFromUpdate(update);
      call.execute ||= update.kind === 'execute';
      calls.set(sourceId, call);
      const raw = typeof update.rawOutput === 'string' ? safeJsonParse(update.rawOutput) : update.rawOutput;
      const exit = raw?.exit_code;
      if (typeof exit !== 'number' && !(typeof exit === 'string' && exit.trim())) return;
      if (!Number.isInteger(Number(exit))) return;
      const exitCode = Number(exit);
      call.completion = {
        exitCode, success: exitCode === 0, completedAt: ts,
        output: [raw.stdout, raw.output, raw.stderr].filter(value => typeof value === 'string').join('\n').slice(-65536),
      };
      const command = typeof call.input?.command === 'string'
        ? call.input.command
        : (typeof call.input?.cmd === 'string' ? call.input.cmd : null);
      const cwd = typeof call.input?.cwd === 'string' && call.input.cwd.trim()
        ? call.input.cwd.trim()
        : (context.project || null);
      results.push({
        id: toolResultId({ ...context, callId: sourceId }),
        tool: call.tool || 'tool', detail: call.input ? summarizeGrokToolInput(call.input, { maxLength: 80 }) : '',
        exitCode, exitCodeSource: 'exit', completedAt: ts, source: 'transcript',
        durationMs: call.ts && ts && call.ts !== ts ? ts - call.ts : null,
        location: toolResultLocation({ cwd, command }),
      });
    });
    for (const call of calls.values()) {
      if (call.input && (call.execute || /terminal|bash|shell/i.test(call.tool) || call.input.command != null || call.input.cmd != null)) {
        sources.push(call);
      }
    }
  }

  if (!sources.length && fs.existsSync(entry.chatPath)) {
    const records = readJsonLines(entry.chatPath, { from: 'end', count: 500 });
    records.forEach((record, index) => {
      if (!record || typeof record !== 'object') return;
      if (record.type !== 'assistant' || !Array.isArray(record.tool_calls)) return;
      record.tool_calls.forEach((tc, callIndex) => {
        if (!/terminal|bash|shell|run_terminal/i.test(tc.name || '')) return;
        let args = tc.arguments;
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch { return; }
        }
        if (!args) return;
        sources.push({
          input: args,
          ts: 0,
          sourceId: tc.id || `${stableHash(JSON.stringify(record))}:${callIndex}`,
        });
      });
    });
  }

  for (const source of sources) {
    events.push(...extractGitEventsFromCommandSource(source.input, {
      ...context,
      ts: source.ts,
      sourceId: source.sourceId,
      ...source.completion,
    }));
  }
  return { events: dedupeGitEvents(events), results: normalizeToolResults(results) };
}

function buildTokenUsage(summary, liveDetail) {
  const contextWindow = Number(liveDetail?.contextTokens) || 0;
  const cacheTokens = normalizeCacheTokens(null, GROK_CACHE_FIELD_MAP);
  const model = String(summary?.current_model_id || '').toLowerCase();
  const contextWindowMax = contextWindowForModel(model, 'grok') || 500000;

  if (!contextWindow) {
    return {
      availability: 'unavailable',
      input: 0,
      output: 0,
      cacheRead: cacheTokens.cacheRead,
      cacheCreate: cacheTokens.cacheCreate,
      contextWindow: 0,
      contextWindowMax,
    };
  }
  // Grok currently surfaces a single cumulative totalTokens figure in the
  // ACP update stream, not a full input/output split. Treat it as context
  // window occupancy so the UI can show a meter without inventing costs.
  return {
    availability: 'unavailable',
    input: 0,
    output: 0,
    cacheRead: cacheTokens.cacheRead,
    cacheCreate: cacheTokens.cacheCreate,
    contextWindow,
    contextWindowMax,
  };
}

function registerSession(prefixedId, entry) {
  _sessionIndex.set(prefixedId, entry);
  trimCache(_sessionIndex, 512);
}

function resolveEntry(sessionId) {
  const prefixed = String(sessionId || '').startsWith('grok-')
    ? String(sessionId)
    : `grok-${sessionId}`;
  const cached = _sessionIndex.get(prefixed);
  if (cached && fs.existsSync(cached.summaryPath)) return { prefixed, entry: cached };

  const cleanId = stripSessionIdPrefix(sessionId, 'grok');
  for (const entry of listSessionDirs()) {
    if (entry.sessionUuid === cleanId) {
      registerSession(prefixed, entry);
      return { prefixed, entry };
    }
  }
  return { prefixed, entry: null };
}

// ─── Adapter ────────────────────────────────────────────────

class GrokAdapter {
  get name() { return 'Grok CLI'; }
  get provider() { return 'grok'; }
  get homeDir() { return GROK_DIR; }

  isAvailable() {
    return fs.statSync(GROK_DIR, { throwIfNoEntry: false })?.isDirectory() === true;
  }

  getActiveSessions(activeThresholdMs) {
    const startedAt = Date.now();
    const now = Date.now();
    const sessions = [];

    const entries = listSessionDirs();
    const pass = {
      filesDiscovered: entries.length,
      filesStatted: 0,
      filesSkippedBeforeRead: 0,
      filesOpened: 0,
      bytesRead: 0,
      linesParsed: 0,
      cacheHits: 0,
      cacheMisses: 0,
      statErrors: 0,
    };
    const diagnosticsBefore = getJsonlDiagnostics()[this.provider]?.parsedLines || 0;
    const tailBefore = getTailCacheDiagnostics().parsed;
    const threshold = activeThresholdMs == null ? null : Number(activeThresholdMs);
    const activeEntries = [];

    for (const entry of entries) {
      let sessionStat;
      let summaryStat;
      pass.filesStatted += 1;
      try {
        sessionStat = fs.statSync(entry.dir);
        summaryStat = fs.statSync(entry.summaryPath);
      } catch (error) {
        noteReadFailure(error, entry.summaryPath);
        pass.statErrors += 1;
        pass.filesSkippedBeforeRead += 1;
        continue;
      }

      const { latest, signatures } = sessionActivity(entry, sessionStat, summaryStat);
      const ageMs = now - latest;
      if (inactiveByAge(ageMs, threshold)) {
        pass.filesSkippedBeforeRead += 1;
        continue;
      }

      const { summary, hit } = getSummaryRecord(entry.summaryPath, summaryStat);
      if (!hit) {
        pass.filesOpened += 1;
        pass.bytesRead += Math.min(summaryStat.size, MAX_HEAD_BYTES);
      }
      if (!summary) continue;

      const lastActivity = Math.max(latest, parseEpochMsScalingSeconds(summary.last_active_at),
        parseEpochMsScalingSeconds(summary.updated_at), parseEpochMsScalingSeconds(summary.created_at));
      if (!lastActivity || inactiveByAge(now - lastActivity, threshold)) continue;
      activeEntries.push({ entry, summary, lastActivity, signatures });
    }
    const unresolvedChildIds = activeEntries
      .filter(({ summary }) => (
        summary.session_kind === 'subagent'
        && !summary.parent_session_id
        && !summary.parentSessionId
      ))
      .map(({ entry, summary }) => summary?.info?.id || entry.sessionUuid);
    const subagentParents = buildSubagentParentIndex(entries, unresolvedChildIds);
    // Grok's files name no parent for a run Hobotnica or T3 Code started.
    const ids = activeEntries.map(({ entry, summary }) => summary.info?.id || entry.sessionUuid);
    const lineage = readT3Lineage('grok', ids);
    const titles = readT3RenamedTitles('grok', ids);
    _discoveryPerf.lastActiveSessions = activeEntries.length;

    for (const { entry, summary, lastActivity, signatures } of activeEntries) {
      const info = summary.info || {};
      const sessionUuid = info.id || entry.sessionUuid;
      const prefixedId = `grok-${sessionUuid}`;
      registerSession(prefixedId, entry);

      const project = info.cwd || summary.git_root_dir || entry.projectFromName || null;
      const projectClean = project ? String(project).replace(/\/$/, '') : null;
      const { detail: live, events, results } = liveFold(entry, prefixedId, projectClean, signatures);
      const model = summary.current_model_id || 'grok';
      const title = firstNonEmpty(
        titles.get(sessionUuid.toLowerCase()),
        summary.custom_title,
        summary.user_title,
      );
      const agentName = firstNonEmpty(
        summary.generated_title,
        summary.session_summary,
        summary.agent_name,
      );
      const isSubagent = summary.session_kind === 'subagent';
      const parentUuid = subagentParents.get(sessionUuid)
        || summary.parent_session_id
        || summary.parentSessionId
        || null;
      const link = parentUuid ? null : lineage.get(sessionUuid.toLowerCase());

      sessions.push(sessionFromFiles({
        sessionId: prefixedId,
        provider: 'grok',
        agentId: sessionUuid,
        agentType: isSubagent || link ? 'sub-agent' : 'main',
        ...(link ? { subagentKind: 'delegate' } : {}),
        // Prefer user and task titles over `agent_name`, which is the generic CLI profile.
        agentName: title || firstNonEmpty(link?.title) || agentName,
        userNamed: Boolean(title || link?.titleRenamed),
        project: projectClean,
        model,
        status: 'active',
        lastActivity,
        lastTool: live.lastTool,
        lastToolInput: live.lastToolInput,
        lastMessage: live.lastMessage,
        dialogue: pickDialogue(live.dialogueCandidates, { now: Date.now() }),
        apiError: null,
        ...withTurnEvents(entry, live.lifecycle, live.latestUpdateAt),
        tokenUsage: buildTokenUsage(summary, live),
        parentSessionId: parentUuid ? `grok-${parentUuid}` : link?.parentSessionId || null,
        reasoningEffort: summary.reasoning_effort || null,
        gitEvents: events.slice(),
        lastResults: results.map(result => ({ ...result })),
      }, entry.summaryPath, entry.updatesPath, entry.chatPath, entry.eventsPath));
    }

    const diagnosticsAfter = getJsonlDiagnostics()[this.provider]?.parsedLines || 0;
    const tailAfter = getTailCacheDiagnostics().parsed;
    pass.bytesRead += Math.max(0, tailAfter.bytesRead - tailBefore.bytesRead);
    pass.linesParsed = Math.max(0, diagnosticsAfter - diagnosticsBefore);
    pass.cacheHits = Math.max(0, tailAfter.hits - tailBefore.hits);
    pass.cacheMisses = Math.max(0, tailAfter.misses - tailBefore.misses);
    this._recordActivePass(startedAt, pass);
    return sessions.sort((a, b) => b.lastActivity - a.lastActivity);
  }

  _recordActivePass(startedAt, pass) {
    _discoveryPerf.activePasses += 1;
    for (const field of [
      'filesDiscovered',
      'filesStatted',
      'filesSkippedBeforeRead',
      'filesOpened',
      'bytesRead',
      'linesParsed',
      'cacheHits',
      'cacheMisses',
      'statErrors',
    ]) {
      _discoveryPerf[field] += pass[field];
      _discoveryPerf[`last${field[0].toUpperCase()}${field.slice(1)}`] = pass[field];
    }
    _discoveryPerf.lastPassAt = Date.now();
    _discoveryPerf.lastPassDurationMs = _discoveryPerf.lastPassAt - startedAt;
  }

  getSessionDetail(sessionId) {
    const { prefixed, entry } = resolveEntry(sessionId);
    if (!entry) return createDetailResponse({ sessionId: prefixed });

    const summary = getSummary(entry.summaryPath);
    const sessionUuid = summary?.info?.id || entry.sessionUuid;
    const project = summary?.info?.cwd || summary?.git_root_dir || entry.projectFromName || null;
    const projectClean = project ? String(project).replace(/\/$/, '') : null;
    const live = parseLiveDetail(entry, projectClean);
    const renamedTitle = readT3RenamedTitles('grok', [sessionUuid]).get(sessionUuid.toLowerCase()) || null;
    const title = firstNonEmpty(renamedTitle, summary?.custom_title, summary?.user_title);
    return createDetailResponse({
      toolHistory: getToolHistory(entry),
      messages: getRecentMessages(entry),
      tokenUsage: buildTokenUsage(summary, live),
      sessionId: prefixed,
      agentName: firstNonEmpty(
        title,
        summary?.generated_title,
        summary?.session_summary,
        summary?.agent_name,
      ),
      finalMessage: live.finalMessage,
      resumeCommand: summary && summary.session_kind !== 'subagent'
        ? resumeCommand('grok', sessionUuid, projectClean)
        : null,
    });
  }

  getWatchPaths({ sessions = [] } = {}) {
    const paths = stateDbWatchPaths();
    if (fs.existsSync(GROK_DIR)) {
      paths.push({ type: 'directory', path: GROK_DIR, filters: ['sessions'], scope: 'discovery' });
    }
    if (fs.existsSync(SESSIONS_DIR)) {
      paths.push({ type: 'directory', path: SESSIONS_DIR, scope: 'discovery' });
    }
    for (const session of sessions) {
      const entry = _sessionIndex.get(session.sessionId);
      if (!entry?.dir || !fs.existsSync(entry.dir)) continue;
      paths.push({ type: 'directory', path: path.dirname(entry.dir), scope: 'recent', activity: session.lastActivity });
      paths.push({
        type: 'directory',
        path: entry.dir,
        filters: ['summary.json', '.jsonl'],
        scope: 'active',
        probe: true,
        activity: session.lastActivity,
      });
      for (const filePath of [entry.summaryPath, entry.updatesPath, entry.chatPath, entry.eventsPath]) {
        if (filePath && fs.existsSync(filePath)) {
          paths.push({ type: 'file', path: filePath, scope: 'active', probe: true, activity: session.lastActivity });
        }
      }
    }
    return paths;
  }

  invalidateCaches() {
    _sessionIndex.clear();
    _summaryCache.clear();
    _tailParseCache.clear();
    _subagentMetaCache.clear();
    _projectSessionsCache.clear();
  }

  getPerfStats() {
    return {
      ..._discoveryPerf,
      projectCacheEntries: _projectSessionsCache.size,
    };
  }
}

module.exports = { GrokAdapter };
