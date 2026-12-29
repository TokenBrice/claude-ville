/**
 * Kimi CLI adapter
 * Data sources: ~/.kimi/ (legacy) and ~/.kimi-code/ (Kimi Code, 2026 migration).
 * Both layouts are scanned; see the "Kimi Code" parsing section below for the new format.
 *
 * Session format:
 *   ~/.kimi/sessions/<project_hash_md5>/<session_uuid>/wire.jsonl
 *   ~/.kimi/sessions/<project_hash_md5>/<session_uuid>/state.json
 *
 * wire.jsonl events:
 *   {"timestamp": <unix_ts>, "message": {"type": "TurnBegin", ...}}
 *   {"timestamp": <unix_ts>, "message": {"type": "ToolCall", "payload": {"function": {"name": "Shell", "arguments": "..."}}}}
 *   {"timestamp": <unix_ts>, "message": {"type": "ToolResult", "payload": {"return_value": {"output": "..."}}}}
 *   {"timestamp": <unix_ts>, "message": {"type": "ContentPart", "payload": {"type": "text", "text": "..."}}}
 *   {"timestamp": <unix_ts>, "message": {"type": "StatusUpdate", "payload": {"token_usage": {"input_other": N, "output": N, "input_cache_read": N, "input_cache_creation": N}, "context_tokens": N, "max_context_tokens": N}}}
 */
const fs = require('fs');
const { readTranscriptUsage } = require('./lib/fileCursor');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { frozenGitEventFields, dedupeGitEvents, extractGitEventsFromCommandSource, stableHash } = require('./gitEvents');
const { makeDialogue, pickDialogue } = require('./dialogue');
const { contextWindowForModel } = require('../src/config/models.generated.js');
const { deriveTurnState, selectPendingTool } = require('./turnState');
const { TOOL_RESULT_LIMIT, toolResultId, toolResultLocation } = require('./toolResults');
const {
  createDetailResponse,
  fileSignature,
  statCacheKey,
  trimCache,
  sessionFileReadFailed,
  safeJsonParse,
  normalizeCacheTokens,
  createJsonlReader,
  parseEpochMsScalingSeconds,
  summarizeToolInput: summarizeSharedToolInput,
  noteReadFailure,
  readFailures,
  sessionFromFiles,
  isPathInside,
  safeExistingFile,
  stripSessionIdPrefix,
} = require('./shared');

const KIMI_DIR = path.join(os.homedir(), '.kimi');
const SESSIONS_DIR = path.join(KIMI_DIR, 'sessions');
const KIMI_JSON = path.join(KIMI_DIR, 'kimi.json');
const CONFIG_TOML = path.join(KIMI_DIR, 'config.toml');

// Kimi Code (2026 migration of the Kimi CLI) uses a new home dir and layout:
//   ~/.kimi-code/session_index.jsonl  → {sessionId, sessionDir, workDir} per line
//   ~/.kimi-code/sessions/<workspace>/<session_uuid>/state.json
//   ~/.kimi-code/sessions/<workspace>/<session_uuid>/agents/<agent>/wire.jsonl
const KIMI_CODE_DIR = path.join(os.homedir(), '.kimi-code');
const KIMI_CODE_SESSIONS_DIR = path.join(KIMI_CODE_DIR, 'sessions');
const KIMI_CODE_INDEX = path.join(KIMI_CODE_DIR, 'session_index.jsonl');
const KIMI_CODE_CONFIG_TOML = path.join(KIMI_CODE_DIR, 'config.toml');

const GIT_EVENT_SCAN_LINES = 5000;
const TAIL_CHUNK_BYTES = 64 * 1024;
const MAX_TAIL_BYTES = 8 * 1024 * 1024;
const MAX_HEAD_BYTES = 512 * 1024;
const KIMI_CODE_INDEX_MAX_LINES = 4096;
const KIMI_CODE_INDEX_SCAN_CHUNK_BYTES = 64 * 1024;
const KIMI_CODE_INDEX_MAX_LINE_BYTES = KIMI_CODE_INDEX_SCAN_CHUNK_BYTES - 1;
const KIMI_CODE_INDEX_FALLBACK_MAX_BYTES = Math.max(
  KIMI_CODE_INDEX_SCAN_CHUNK_BYTES,
  Number(process.env.CLAUDEVILLE_KIMI_INDEX_FALLBACK_MAX_BYTES || 2 * 1024 * 1024)
    || 2 * 1024 * 1024,
);
const KIMI_CODE_INDEX_FALLBACK_MAX_LINES = Math.max(
  1,
  Number(process.env.CLAUDEVILLE_KIMI_INDEX_FALLBACK_MAX_LINES || 8192) || 8192,
);
const KIMI_CODE_INDEX_FALLBACK_MAX_MS = Math.max(
  1,
  Number(process.env.CLAUDEVILLE_KIMI_INDEX_FALLBACK_MAX_MS || 20) || 20,
);
const DISCOVERY_CACHE_MS = 5000;
// A wire may need several polls to finish its bounded usage scan. Keep its
// append cursor across passes, including while the fold is still incomplete.
const USAGE_CURSOR_LIMIT = 2_048;
const KIMI_TOOL_INPUT_FIELDS = Object.freeze([
  'command',
  'file_path',
  'pattern',
  'query',
  'target',
  'path',
  'description',
  'prompt',
  'url',
  'content',
  'task_id',
  'skill',
  'id',
]);
const KIMI_LEGACY_CACHE_FIELD_MAP = Object.freeze({
  cacheRead: ['input_cache_read'],
  cacheCreate: ['input_cache_creation'],
});
const KIMI_CODE_CACHE_FIELD_MAP = Object.freeze({
  // Kimi Code skips null/empty aliases before trying the legacy spelling.
  cacheRead: [usage => kimiCodeUsageNumber(usage, 'inputCacheRead', 'input_cache_read')],
  cacheCreate: [usage => kimiCodeUsageNumber(usage, 'inputCacheCreation', 'input_cache_creation')],
});

const _configCache = { at: 0, value: null };
const _kimiJsonCache = { at: 0, value: null };
const _codeConfigCache = { at: 0, value: null };
const _codeIndexCache = {
  signature: null,
  value: null,
  fallbackMisses: new Set(),
  fallbackOffset: 0,
  fallbackDiscarding: false,
  fallbackTargetSignature: '',
};
const _projectPathMapCache = { at: 0, value: null };
const _legacyWirePathCache = { at: 0, value: null };
const _codeWirePathCache = { at: 0, value: null };
const _perf = {
  codeIndexHits: 0,
  codeIndexMisses: 0,
  codeIndexFallbackScans: 0,
  codeIndexFallbackBytes: 0,
  codeIndexFallbackMaxScanBytes: 0,
  codeIndexFallbackLines: 0,
  codeIndexFallbackMatches: 0,
  codeIndexFallbackBudgetStops: 0,
  codeIndexOversizedLines: 0,
  usageScanBytes: 0,
  parsedActiveAgentWires: 0,
  skippedInactiveAgentWires: 0,
};

// ─── Utilities ─────────────────────────────────────────────

function md5(str) {
  return crypto.createHash('md5').update(str).digest('hex');
}

function safeExistingDirectory(candidatePath, rootPath) {
  try {
    if (!candidatePath || !fs.existsSync(candidatePath)) return null;
    const stat = fs.statSync(candidatePath);
    if (!stat.isDirectory()) return null;
    const rootReal = fs.realpathSync(rootPath);
    const dirReal = fs.realpathSync(candidatePath);
    return isPathInside(dirReal, rootReal) ? dirReal : null;
  } catch {
    return null;
  }
}

const readJsonLines = createJsonlReader({
  count: 100,
  headMaxBytes: MAX_HEAD_BYTES,
  tailChunkBytes: TAIL_CHUNK_BYTES,
  tailMaxBytes: MAX_TAIL_BYTES,
  source: 'kimi',
});
function tailEntries(entries, count) {
  return entries.length > count ? entries.slice(-count) : entries;
}

const _wireFolds = new Map();
const _stateFiles = new Map();

function wireStat(record, cutoff) {
  // Directory discovery also indexes old wires. Only restat the active
  // frontier between reconciliations, including quiet parents of live agents
  // and legacy single-agent wires (which carry no agentName).
  if (record.stat.mtimeMs < cutoff && record.agentName && record.agentName !== 'main') return record.stat;
  try {
    const stat = fs.statSync(record.wirePath);
    if (!stat.isFile()) return null;
    record.stat = stat;
    return stat;
  } catch (error) {
    noteReadFailure(error, record.wirePath);
    return null;
  }
}

function sessionState(statePath, read) {
  const key = fileSignature(statePath);
  const cached = _stateFiles.get(statePath);
  if (cached?.key === key) return cached.value;
  const failures = readFailures.count;
  const value = read(statePath);
  if (failures === readFailures.count && key !== 'missing' && !sessionFileReadFailed(statePath) && key === fileSignature(statePath)) {
    _stateFiles.set(statePath, { key, value });
    trimCache(_stateFiles, 256);
  }
  return value;
}

// The shared reader guards and parses appends. Cache the derived values
// separately so an unchanged wire never needs another 5,000-entry walk.
function activeWire(filePath, stat, projectHint, sessionId, code) {
  const key = statCacheKey(filePath, stat);
  const cached = _wireFolds.get(filePath);
  if (cached?.key === key && cached.projectHint === projectHint && cached.sessionId === sessionId
    && cached.frozen?.every(([id, ref]) => frozenGitEventFields(id) === ref)) return cached;
  const entries = readJsonLines(filePath, { from: 'end', count: GIT_EVENT_SCAN_LINES });
  const detail = (code ? parseWireDetailV2 : parseWireDetail)(filePath, projectHint, entries);
  const projectForResults = projectHint || detail.project || null;
  return {
    // A sibling wire may supply the project. Keep entries only for this pass.
    key, detail, sessionId, projectHint, code, entries,
    ...wireUsage(filePath, code, stat),
    turn: code ? deriveKimiCodeTurnState(entries) : null,
    results: code ? kimiCodeToolResults(entries, sessionId, projectForResults) : null,
  };
}

function wireGitEvents(filePath, fold, project) {
  if (!fold.entries && fold.project === project) return fold.events.slice();
  const context = { provider: 'kimi', sessionId: fold.sessionId, project };
  const events = (fold.code ? getGitEventsV2 : getGitEvents)(filePath, context, fold.entries);
  const { entries, ...summary } = fold;
  if (fold.complete && !sessionFileReadFailed(filePath) && fold.key === fileSignature(filePath) && !events.some(event => event.unresolved)) {
    _wireFolds.set(filePath, {
      ...summary, project, events, frozen: events.map(event => [event.id, frozenGitEventFields(event.id)]),
    });
    trimCache(_wireFolds, USAGE_CURSOR_LIMIT);
  }
  return events.slice();
}

function readKimiJson() {
  const now = Date.now();
  if (_kimiJsonCache.value && (now - _kimiJsonCache.at) < 5000) return _kimiJsonCache.value;
  try {
    const content = fs.readFileSync(KIMI_JSON, 'utf-8');
    const data = JSON.parse(content);
    _kimiJsonCache.value = data;
    _kimiJsonCache.at = now;
    return data;
  } catch (error) {
    noteReadFailure(error, KIMI_JSON);
    return { work_dirs: [] };
  }
}

function readConfigToml(filePath = CONFIG_TOML, cache = _configCache) {
  const now = Date.now();
  if (cache.value && (now - cache.at) < 5000) return cache.value;
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const config = { defaultModel: 'kimi-for-coding', models: {} };

    // Extract default_model
    const defaultMatch = content.match(/^\s*default_model\s*=\s*"([^"]+)"/m);
    if (defaultMatch) config.defaultModel = defaultMatch[1];

    // Extract model blocks: [models."kimi-code/kimi-for-coding"]
    // Block body runs until the next section header (a line starting with `[`),
    // while still allowing inline arrays like `capabilities = [ ... ]`.
    const modelBlockRegex = /^\s*\[models\."([^"]+)"\]\s*\n((?:(?!\s*\[)[^\n]*\n?)*)/gm;
    let m;
    while ((m = modelBlockRegex.exec(content)) !== null) {
      const block = m[2];
      const modelMatch = block.match(/^\s*model\s*=\s*"([^"]+)"/m);
      const displayMatch = block.match(/^\s*display_name\s*=\s*"([^"]+)"/m);
      const providerMatch = block.match(/^\s*provider\s*=\s*"([^"]+)"/m);
      const maxCtxMatch = block.match(/^\s*max_context_size\s*=\s*(\d+)/m);
      config.models[m[1]] = {
        model: modelMatch ? modelMatch[1] : m[1],
        displayName: displayMatch ? displayMatch[1] : (modelMatch ? modelMatch[1] : m[1]),
        provider: providerMatch ? providerMatch[1] : 'kimi',
        maxContext: maxCtxMatch ? Number(maxCtxMatch[1]) : 0,
      };
    }

    cache.value = config;
    cache.at = now;
    return config;
  } catch {
    return { defaultModel: 'kimi-for-coding', models: {} };
  }
}

function resolveKimiModel(modelKey, config) {
  const requested = typeof modelKey === 'string' && modelKey.trim() ? modelKey.trim() : null;
  const defaultKey = (typeof config?.defaultModel === 'string' && config.defaultModel.trim())
    || 'kimi-for-coding';
  const lookupKey = requested || defaultKey;
  const entry = config?.models?.[lookupKey] || null;
  const model = entry?.model || lookupKey;
  const displayModel = entry?.displayName && entry.displayName !== model ? entry.displayName : null;
  const maxContext = entry?.maxContext || contextWindowForModel(model, 'kimi') || 0;
  return { model, displayModel, maxContext };
}

function addKimiCodeIndexEntry(map, key, entry) {
  const normalized = String(key || '').trim();
  if (normalized && !map.has(normalized)) map.set(normalized, entry);
}

// Kimi Code session index: sessionId, sessionDir, and basename(sessionDir) → { sessionDir, workDir }
function readKimiCodeIndex() {
  const signature = fileSignature(KIMI_CODE_INDEX);
  if (_codeIndexCache.value && _codeIndexCache.signature === signature) {
    _perf.codeIndexHits++;
    return _codeIndexCache.value;
  }
  _perf.codeIndexMisses++;
  const map = new Map();
  try {
    const entries = readJsonLines(KIMI_CODE_INDEX, {
      from: 'end',
      count: KIMI_CODE_INDEX_MAX_LINES,
    });
    for (const entry of entries) {
      if (!entry?.sessionId) continue;
      const sessionDir = typeof entry.sessionDir === 'string'
        ? safeExistingDirectory(entry.sessionDir, KIMI_CODE_SESSIONS_DIR)
        : null;
      if (!sessionDir) continue;
      const indexed = { sessionDir, workDir: entry.workDir || null };
      addKimiCodeIndexEntry(map, entry.sessionId, indexed);
      addKimiCodeIndexEntry(map, sessionDir, indexed);
      addKimiCodeIndexEntry(map, path.basename(sessionDir), indexed);
    }
  } catch { /* ignore */ }
  _codeIndexCache.value = map;
  _codeIndexCache.signature = signature;
  _codeIndexCache.fallbackMisses.clear();
  _codeIndexCache.fallbackOffset = 0;
  _codeIndexCache.fallbackDiscarding = false;
  _codeIndexCache.fallbackTargetSignature = '';
  return map;
}

function kimiCodeIndexTargetKeys(record) {
  return [...new Set([
    record.sessionRealPath,
    record.sessionPath,
    record.sessionDirName,
  ].filter(Boolean))];
}

function hydrateKimiCodeIndexForSessions(index, sessionRecords) {
  if (!sessionRecords.length || !fs.existsSync(KIMI_CODE_INDEX)) return;

  const targetsByKey = new Map();
  const unresolved = new Set();
  for (const record of sessionRecords) {
    const keys = kimiCodeIndexTargetKeys(record);
    if (keys.some(key => index.has(key))) continue;
    const missKey = record.sessionRealPath || record.sessionPath;
    if (_codeIndexCache.fallbackMisses.has(missKey)) continue;

    const target = {
      keys,
      missKey,
      sessionRealPath: record.sessionRealPath,
      sessionPath: record.sessionPath,
      sessionDirName: record.sessionDirName,
    };
    unresolved.add(target);
    for (const key of keys) {
      const targets = targetsByKey.get(key) || new Set();
      targets.add(target);
      targetsByKey.set(key, targets);
    }
  }
  if (!unresolved.size) return;
  const targetSignature = [...unresolved]
    .map(target => target.missKey)
    .sort()
    .join('\0');
  if (_codeIndexCache.fallbackTargetSignature !== targetSignature) {
    _codeIndexCache.fallbackTargetSignature = targetSignature;
    _codeIndexCache.fallbackOffset = 0;
    _codeIndexCache.fallbackDiscarding = false;
  }

  const removeTarget = (target) => {
    unresolved.delete(target);
    for (const key of target.keys) {
      const targets = targetsByKey.get(key);
      if (!targets) continue;
      targets.delete(target);
      if (!targets.size) targetsByKey.delete(key);
    }
  };

  const processLine = (lineBuffer) => {
    _perf.codeIndexFallbackLines++;
    if (!lineBuffer.length || lineBuffer.length > KIMI_CODE_INDEX_MAX_LINE_BYTES) {
      if (lineBuffer.length > KIMI_CODE_INDEX_MAX_LINE_BYTES) _perf.codeIndexOversizedLines++;
      return;
    }

    let entry;
    try {
      entry = JSON.parse(lineBuffer.toString('utf8'));
    } catch {
      return;
    }
    if (!entry?.sessionId || typeof entry.sessionDir !== 'string') return;

    const rawSessionDir = entry.sessionDir;
    const rawBasename = path.basename(rawSessionDir);
    const possibleTargets = targetsByKey.get(rawSessionDir)
      || targetsByKey.get(entry.sessionId)
      || targetsByKey.get(rawBasename);
    if (!possibleTargets?.size) return;

    const sessionDir = safeExistingDirectory(rawSessionDir, KIMI_CODE_SESSIONS_DIR);
    if (!sessionDir) return;
    const exactTargets = targetsByKey.get(sessionDir) || targetsByKey.get(rawSessionDir);
    const matchedTargets = exactTargets
      || (possibleTargets.size === 1 ? possibleTargets : null);
    if (!matchedTargets?.size) return;

    const indexed = { sessionDir, workDir: entry.workDir || null };
    addKimiCodeIndexEntry(index, entry.sessionId, indexed);
    addKimiCodeIndexEntry(index, sessionDir, indexed);
    addKimiCodeIndexEntry(index, path.basename(sessionDir), indexed);
    for (const target of [...matchedTargets]) {
      if (
        target.sessionRealPath !== sessionDir
        && target.sessionPath !== rawSessionDir
        && target.sessionDirName !== entry.sessionId
        && target.sessionDirName !== rawBasename
      ) {
        continue;
      }
      for (const key of target.keys) addKimiCodeIndexEntry(index, key, indexed);
      _perf.codeIndexFallbackMatches++;
      removeTarget(target);
    }
  };

  _perf.codeIndexFallbackScans++;
  let fd;
  try {
    fd = fs.openSync(KIMI_CODE_INDEX, 'r');
    const fileSize = fs.fstatSync(fd).size;
    if (_codeIndexCache.fallbackOffset >= fileSize) {
      _codeIndexCache.fallbackOffset = 0;
      _codeIndexCache.fallbackDiscarding = false;
    }
    const chunk = Buffer.allocUnsafe(KIMI_CODE_INDEX_SCAN_CHUNK_BYTES);
    let pending = Buffer.alloc(0);
    let discardingOversizedLine = _codeIndexCache.fallbackDiscarding;
    let position = _codeIndexCache.fallbackOffset;
    let nextOffset = position;
    let bytesScanned = 0;
    let linesScanned = 0;
    let reachedEof = false;
    let budgetStopped = false;
    let stopScan = false;
    const startedAt = Date.now();

    while (!stopScan && unresolved.size) {
      if (
        bytesScanned >= KIMI_CODE_INDEX_FALLBACK_MAX_BYTES
        || linesScanned >= KIMI_CODE_INDEX_FALLBACK_MAX_LINES
        || Date.now() - startedAt >= KIMI_CODE_INDEX_FALLBACK_MAX_MS
      ) {
        budgetStopped = true;
        break;
      }
      const readLength = Math.min(
        chunk.length,
        KIMI_CODE_INDEX_FALLBACK_MAX_BYTES - bytesScanned,
      );
      const readStart = position;
      const bytesRead = fs.readSync(fd, chunk, 0, readLength, position);
      if (!bytesRead) {
        reachedEof = true;
        break;
      }
      position += bytesRead;
      bytesScanned += bytesRead;
      const incoming = chunk.subarray(0, bytesRead);
      const buffer = pending.length ? Buffer.concat([pending, incoming]) : incoming;
      const bufferStart = readStart - pending.length;
      let lineStart = 0;
      for (let index = 0; index < buffer.length; index++) {
        if (buffer[index] !== 0x0a) continue;
        const lineEndOffset = bufferStart + index + 1;
        if (discardingOversizedLine) {
          discardingOversizedLine = false;
        } else {
          if (
            linesScanned >= KIMI_CODE_INDEX_FALLBACK_MAX_LINES
            || Date.now() - startedAt >= KIMI_CODE_INDEX_FALLBACK_MAX_MS
          ) {
            budgetStopped = true;
            stopScan = true;
            break;
          }
          processLine(buffer.subarray(lineStart, index));
          linesScanned++;
        }
        nextOffset = lineEndOffset;
        lineStart = index + 1;
        if (!unresolved.size) {
          stopScan = true;
          break;
        }
      }
      if (stopScan) break;

      const remainder = buffer.subarray(lineStart);
      if (discardingOversizedLine) {
        pending = Buffer.alloc(0);
        nextOffset = position;
      } else if (remainder.length > KIMI_CODE_INDEX_MAX_LINE_BYTES) {
        _perf.codeIndexOversizedLines++;
        pending = Buffer.alloc(0);
        discardingOversizedLine = true;
        nextOffset = position;
      } else {
        pending = Buffer.from(remainder);
      }

      if (position >= fileSize) {
        reachedEof = true;
        break;
      }
    }
    if (reachedEof && unresolved.size && !discardingOversizedLine && pending.length) {
      if (
        linesScanned < KIMI_CODE_INDEX_FALLBACK_MAX_LINES
        && Date.now() - startedAt < KIMI_CODE_INDEX_FALLBACK_MAX_MS
      ) {
        processLine(pending);
        linesScanned++;
        nextOffset = position;
      } else {
        // Retry the unterminated final record from the last complete line on
        // the next bounded pass instead of memoizing an authoritative miss.
        reachedEof = false;
        budgetStopped = true;
      }
    }

    _perf.codeIndexFallbackBytes += bytesScanned;
    _perf.codeIndexFallbackMaxScanBytes = Math.max(
      _perf.codeIndexFallbackMaxScanBytes,
      bytesScanned,
    );
    if (reachedEof) {
      _codeIndexCache.fallbackOffset = 0;
      _codeIndexCache.fallbackDiscarding = false;
    } else {
      _codeIndexCache.fallbackOffset = nextOffset;
      _codeIndexCache.fallbackDiscarding = discardingOversizedLine;
      if (unresolved.size && budgetStopped) _perf.codeIndexFallbackBudgetStops++;
    }

    if (reachedEof) {
      for (const target of unresolved) {
        _codeIndexCache.fallbackMisses.add(target.missKey);
      }
    }
    _codeIndexCache.fallbackTargetSignature = [...unresolved]
      .map(target => target.missKey)
      .sort()
      .join('\0');
  } catch {
    // Ignore an index that disappears or changes while being scanned.
  } finally {
    try { if (fd !== undefined) fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function buildProjectPathMap() {
  const now = Date.now();
  if (_projectPathMapCache.value && now - _projectPathMapCache.at < DISCOVERY_CACHE_MS) {
    return _projectPathMapCache.value;
  }
  const failuresBefore = readFailures.count;
  const map = new Map();
  const kimiJson = readKimiJson();
  if (Array.isArray(kimiJson.work_dirs)) {
    for (const entry of kimiJson.work_dirs) {
      if (entry.path) {
        map.set(md5(entry.path), entry.path);
      }
    }
  }
  // Also try common directories
  const home = os.homedir();
  const commonDirs = ['Desktop', 'Documents', 'Projects', 'Developer', 'dev', 'src', 'code', 'repos', 'workspace', 'work'];
  for (const dir of commonDirs) {
    const fullPath = path.join(home, dir);
    map.set(md5(fullPath), fullPath);
    try {
      const subdirs = fs.readdirSync(fullPath, { withFileTypes: true })
        .filter(d => d.isDirectory() && !d.name.startsWith('.'))
        .slice(0, 50);
      for (const sub of subdirs) {
        const subPath = path.join(fullPath, sub.name);
        map.set(md5(subPath), subPath);
      }
    } catch (error) { noteReadFailure(error, fullPath); }
  }
  if (readFailures.count === failuresBefore) {
    _projectPathMapCache.at = now;
    _projectPathMapCache.value = map;
  }
  return map;
}

function resolveProjectPath(projectHash) {
  const map = buildProjectPathMap();
  return map.get(projectHash) || null;
}

function getSessionTitle(statePath) {
  try {
    const content = fs.readFileSync(statePath, 'utf-8');
    const state = JSON.parse(content);
    if (state.custom_title && typeof state.custom_title === 'string') {
      return state.custom_title.trim();
    }
    return null;
  } catch (error) {
    noteReadFailure(error, statePath);
    return null;
  }
}

function summarizeToolInput(argsStr, { maxLength = 60, basenameFile = true } = {}) {
  const summary = summarizeSharedToolInput(argsStr, {
    fields: KIMI_TOOL_INPUT_FIELDS,
    basenameFields: basenameFile ? ['file_path'] : [],
    maxLength,
    missingValue: null,
    parseJsonStrings: true,
    stringFallback: 'string',
    objectFallback: 'none',
  });
  if (summary != null) return summary;
  return summarizeQuestionPrompt(argsStr, maxLength);
}

// AskUserQuestion keeps its identifying text in questions[].question, which the
// shallow shared field scan cannot reach; surface it so captions and activity
// rows are not blank on question turns.
function summarizeQuestionPrompt(argsStr, maxLength) {
  let args = argsStr;
  if (typeof argsStr === 'string') {
    try { args = JSON.parse(argsStr); } catch { return null; }
  }
  if (!args || typeof args !== 'object' || !Array.isArray(args.questions)) return null;
  const entry = args.questions.find((item) => item && typeof item.question === 'string' && item.question.trim());
  return entry ? entry.question.trim().substring(0, maxLength) : null;
}

const KIMI_DIALOGUE_INTENT_FIELDS = Object.freeze(['description', 'activeForm', 'i']);
const DIALOGUE_CANDIDATE_LIMIT = 8;

function parseKimiCodeDialogueTimestamp(entry, event) {
  const eventAt = parseEpochMsScalingSeconds(event?.time);
  return eventAt || parseEpochMsScalingSeconds(entry?.time);
}

function parseKimiToolArgs(args) {
  if (args && typeof args === 'object') return args;
  if (typeof args !== 'string') return null;
  try {
    const parsed = JSON.parse(args);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readKimiToolIntent(args) {
  const value = parseKimiToolArgs(args);
  if (!value) return null;
  for (const field of KIMI_DIALOGUE_INTENT_FIELDS) {
    if (typeof value[field] === 'string' && value[field].trim()) {
      return { field, text: value[field] };
    }
  }
  return null;
}

function parseWireDetail(filePath, project = null, wireEntries = null) {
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

  const entries = wireEntries
    ? tailEntries(wireEntries, 100)
    : readJsonLines(filePath, { from: 'end', count: 100 });

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const msg = entry.message;
    if (!msg) continue;

    const payload = msg.payload;
    if (!payload) continue;

    // ToolCall
    if (!detail.lastTool && msg.type === 'ToolCall' && payload.function) {
      detail.lastTool = payload.function.name || null;
      detail.lastToolInput = summarizeToolInput(payload.function.arguments, { maxLength: 60, basenameFile: true });
    }
    if (msg.type === 'ToolCall' && payload.function) {
      const intent = readKimiToolIntent(payload.function.arguments);
      if (intent) {
        addDialogueCandidate({
          text: intent.text,
          kind: 'intent',
          source: `kimi.tool.${intent.field}`,
          observedAt: parseEpochMsScalingSeconds(entry.timestamp),
          actionId: payload.function.id || payload.id || msg.id || entry.id || null,
        });
      }
    }

    // ContentPart text
    if (!detail.lastMessage && msg.type === 'ContentPart' && payload.type === 'text' && payload.text) {
      const text = payload.text.trim();
      if (text.length > 0) detail.lastMessage = text.substring(0, 80);
    }
    if (msg.type === 'ContentPart' && payload.type === 'text' && typeof payload.text === 'string') {
      const text = payload.text.trim();
      if (text.length > 0) {
        addDialogueCandidate({
          text: payload.text,
          kind: 'assistant',
          source: 'kimi.message',
          observedAt: parseEpochMsScalingSeconds(entry.timestamp),
          actionId: msg.id || payload.id || entry.id || null,
        });
      }
    }
  }

  return detail;
}

function getToolHistory(filePath, maxItems = 15) {
  const tools = [];
  try {
    const entries = readJsonLines(filePath, { from: 'end', count: 200 });
    for (const entry of entries) {
      const msg = entry.message;
      if (!msg || msg.type !== 'ToolCall') continue;
      const payload = msg.payload;
      if (!payload || !payload.function) continue;
      const func = payload.function;
      let detail = '';
      if (func.arguments) {
        detail = summarizeToolInput(func.arguments, { maxLength: 80, basenameFile: false }) || '';
      }
      tools.push({
        tool: func.name || 'unknown',
        detail,
        ts: entry.timestamp ? new Date(entry.timestamp * 1000).getTime() : 0,
      });
    }
  } catch { /* ignore */ }
  return tools.slice(-maxItems);
}

function getRecentMessages(filePath, maxItems = 5) {
  const messages = [];
  try {
    const entries = readJsonLines(filePath, { from: 'end', count: 100 });
    for (const entry of entries) {
      const msg = entry.message;
      if (!msg || msg.type !== 'ContentPart') continue;
      const payload = msg.payload;
      if (!payload || payload.type !== 'text' || !payload.text) continue;
      const text = payload.text.trim();
      if (text.length === 0) continue;
      messages.push({
        role: 'assistant',
        text: text.substring(0, 200),
        ts: entry.timestamp ? new Date(entry.timestamp * 1000).getTime() : 0,
      });
    }
  } catch { /* ignore */ }
  return messages.slice(-maxItems);
}

const usageTotals = new Map();
const pendingUsage = new Map();
let usagePass = 0;

// Above capacity, recycle a finished or inactive cursor first. Evicting
// partial scans in discovery order can restart every wire at byte zero.
function reserveUsageCursor(file) {
  if (usageTotals.has(file) || usageTotals.size < USAGE_CURSOR_LIMIT) return true;
  for (const path of usageTotals.keys()) {
    if (pendingUsage.get(path) >= usagePass - 1) continue;
    pendingUsage.delete(path);
    usageTotals.delete(path);
    return true;
  }
  return false;
}

function kimiUsageField(usage, ...keys) {
  if (!usage || typeof usage !== 'object') return null;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(usage, key)) continue;
    const raw = usage[key];
    if (raw == null || raw === '' || typeof raw === 'boolean') continue;
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

function emptyUsageBucket() {
  return { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
}

function cloneKimiUsage(sum) {
  const byModel = Object.create(null);
  if (sum.byModel) {
    for (const [name, bucket] of Object.entries(sum.byModel)) {
      byModel[name] = { ...bucket };
    }
  }
  return { ...sum, byModel };
}

function addWireUsage(total, line) {
  if (!line.includes('StatusUpdate')) return;
  const message = safeJsonParse(line)?.message;
  if (message?.type !== 'StatusUpdate' || !message.payload) return;
  const { token_usage: usage, context_tokens: context, max_context_tokens: max } = message.payload;
  if (usage && typeof usage === 'object') {
    const input = kimiUsageField(usage, 'input_other');
    const output = kimiUsageField(usage, 'output');
    const cacheReadRaw = kimiUsageField(usage, 'input_cache_read');
    const cacheCreateRaw = kimiUsageField(usage, 'input_cache_creation');
    const cache = normalizeCacheTokens(usage, KIMI_LEGACY_CACHE_FIELD_MAP);
    if (input != null) { total.hasInput = true; total.hasAnyToken = true; }
    if (output != null) { total.hasOutput = true; total.hasAnyToken = true; }
    if (cacheReadRaw != null || cacheCreateRaw != null) total.hasAnyToken = true;
    total.input += input ?? 0;
    total.output += output ?? 0;
    total.cacheRead += cache.cacheRead;
    total.cacheCreate += cache.cacheCreate;
    total.turnCount++;
  }
  if (Number.isFinite(context)) total.contextWindow = context;
  if (Number.isFinite(max)) total.contextWindowMax = max;
}

function addCodeUsage(total, line) {
  if (!line.includes('usage.record')) return;
  const entry = safeJsonParse(line);
  if (entry?.type !== 'usage.record' || !entry.usage) return;
  const inputRaw = kimiUsageField(entry.usage, 'inputOther', 'input_other');
  const outputRaw = kimiUsageField(entry.usage, 'output', 'output_tokens');
  const cacheReadRaw = kimiUsageField(entry.usage, 'inputCacheRead', 'input_cache_read');
  const cacheCreateRaw = kimiUsageField(entry.usage, 'inputCacheCreation', 'input_cache_creation');
  const input = inputRaw ?? 0;
  const output = outputRaw ?? 0;
  const { cacheRead, cacheCreate } = normalizeCacheTokens(entry.usage, KIMI_CODE_CACHE_FIELD_MAP);
  if (inputRaw != null) { total.hasInput = true; total.hasAnyToken = true; }
  if (outputRaw != null) { total.hasOutput = true; total.hasAnyToken = true; }
  if (cacheReadRaw != null || cacheCreateRaw != null) total.hasAnyToken = true;
  total.input += input;
  total.output += output;
  total.cacheRead += cacheRead;
  total.cacheCreate += cacheCreate;
  total.turnCount++;
  total.contextWindow = input + cacheRead + cacheCreate;
  const modelName = typeof entry.model === 'string' && entry.model.trim() ? entry.model.trim() : null;
  if (modelName && modelName.length <= 128) {
    if (!Object.hasOwn(total.byModel, modelName)) {
      if (Object.keys(total.byModel).length >= 64) return;
      total.byModel[modelName] = emptyUsageBucket();
    }
    const bucket = total.byModel[modelName];
    bucket.input += input;
    bucket.output += output;
    bucket.cacheRead += cacheRead;
    bucket.cacheCreate += cacheCreate;
  }
}

function wireUsage(file, code, stat = fs.statSync(file), contextWindowMax = 0) {
  const { usage, complete, bytesRead } = reserveUsageCursor(file)
    ? readTranscriptUsage(
      usageTotals,
      file,
      stat,
      emptyKimiCodeUsage,
      code ? addCodeUsage : addWireUsage,
      USAGE_CURSOR_LIMIT,
      { clone: cloneKimiUsage },
    )
    : { usage: null, complete: false, bytesRead: 0 };
  if (complete) pendingUsage.delete(file);
  else if (usageTotals.has(file)) pendingUsage.set(file, usagePass);
  _perf.usageScanBytes += bytesRead;
  const total = usage || emptyKimiCodeUsage();
  const availability = total.hasInput && total.hasOutput
    ? 'observed'
    : (total.hasAnyToken ? 'partial' : 'unavailable');
  const byModelEntries = total.byModel
    ? Object.entries(total.byModel).filter(([, b]) => b.input || b.output || b.cacheRead || b.cacheCreate)
    : [];
  const tokenUsage = {
    availability,
    input: total.input,
    output: total.output,
    cacheRead: total.cacheRead,
    cacheCreate: total.cacheCreate,
    totalInput: total.input,
    totalOutput: total.output,
    contextWindow: total.contextWindow,
    contextWindowMax: contextWindowMax || total.contextWindowMax,
    turnCount: total.turnCount,
    ...(byModelEntries.length ? { byModel: Object.fromEntries(byModelEntries.map(([name, b]) => [name, { ...b }])) } : {}),
  };
  return {
    complete,
    tokenUsage,
  };
}

function getGitEvents(filePath, context, wireEntries = null) {
  const events = [];
  try {
    const entries = wireEntries || readJsonLines(filePath, { from: 'end', count: GIT_EVENT_SCAN_LINES });

    entries.forEach((entry, entryIndex) => {
      const msg = entry.message;
      if (!msg || msg.type !== 'ToolCall' || !msg.payload || !msg.payload.function) return;
      const func = msg.payload.function;
      if (func.name !== 'Shell' || !func.arguments) return;

      let args = null;
      try { args = JSON.parse(func.arguments); } catch { return; }
      if (!args || !args.command) return;

      const command = args.command;
      events.push(...extractGitEventsFromCommandSource(command, {
        ...context,
        ts: entry.timestamp ? new Date(entry.timestamp * 1000).getTime() : 0,
        sourceId: func.id || msg.payload.id || `${stableHash(JSON.stringify(entry))}:0`,
      }));
    });
  } catch { /* ignore */ }
  return dedupeGitEvents(events);
}

// ─── Kimi Code (~/.kimi-code) parsing ─────────────────────
//
// New wire.jsonl events use a top-level `type` and `time` (ms), unlike the
// legacy `{timestamp(s), message:{type, payload}}` shape parsed above.
//   {"type":"context.append_loop_event","event":{"type":"tool.call","name":"Bash","args":{...},"time":...}}
//   {"type":"context.append_loop_event","event":{"type":"content.part","part":{"type":"text","text":"..."}}}
//   {"type":"usage.record","model":"kimi-code/kimi-for-coding","usage":{"inputOther":N,"output":N,"inputCacheRead":N,"inputCacheCreation":N}}

function loopEvent(entry, eventType) {
  if (!entry || entry.type !== 'context.append_loop_event') return null;
  const e = entry.event;
  if (!e || e.type !== eventType) return null;
  return e;
}

function kimiCodeEventTime(entry, event = null) {
  return Number(event && event.time) || Number(entry && entry.time) || 0;
}

function kimiCodeToolCallId(event) {
  return String(
    event?.toolCallId
    || event?.tool_call_id
    || event?.callId
    || event?.call_id
    || event?.uuid
    || event?.id
    || '',
  ).trim();
}

function kimiCodeUsageNumber(usage, ...keys) {
  for (const key of keys) {
    if (!usage || !Object.prototype.hasOwnProperty.call(usage, key)) continue;
    const raw = usage[key];
    if (raw == null || raw === '') continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return 0;
}

function kimiCodeTextFromContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if ((block.type === 'text' || block.type === 'input_text' || block.type === 'output_text') && block.text) {
      return String(block.text).trim();
    }
  }
  return '';
}

function kimiCodeModelAlias(entry) {
  if (!entry || entry.type !== 'config.update') return null;
  if (typeof entry.modelAlias === 'string' && entry.modelAlias.trim()) return entry.modelAlias.trim();
  if (entry.key === 'modelAlias' && typeof entry.value === 'string' && entry.value.trim()) return entry.value.trim();
  return null;
}

function readKimiCodeState(statePath) {
  try {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
    const agents = state.agents && typeof state.agents === 'object' && !Array.isArray(state.agents)
      ? state.agents
      : {};
    // Current Kimi Code builds persist the project root as top-level `workDir`.
    const workDir = typeof state.workDir === 'string' && state.workDir.trim()
      ? state.workDir.trim()
      : null;
    // Only surface user-set titles; auto-derived titles (the first prompt) make
    // noisy villager names, so leave them null for procedural naming (matches legacy).
    if (state.isCustomTitle && state.title && typeof state.title === 'string') {
      return { title: state.title.trim().substring(0, 80) || null, agents, workDir };
    }
    return { title: null, agents, workDir };
  } catch (error) {
    noteReadFailure(error, statePath);
    return { title: null, agents: {}, workDir: null };
  }
}

function kimiCodeProjectFromState(stateMeta) {
  if (typeof stateMeta?.workDir === 'string' && stateMeta.workDir.trim()) {
    return stateMeta.workDir.trim();
  }
  // Last resort for older layouts. On current builds `agents.<id>.homedir` points
  // inside the session store (~/.kimi-code/sessions/...), not the project.
  const agents = stateMeta?.agents && typeof stateMeta.agents === 'object' ? stateMeta.agents : {};
  const orderedAgentIds = ['main', ...Object.keys(agents).filter(agentId => agentId !== 'main')];
  for (const agentId of orderedAgentIds) {
    const homedir = agents[agentId]?.homedir;
    if (typeof homedir === 'string' && homedir.trim()) return homedir.trim();
  }
  return null;
}

function kimiCodeParentSessionId(sessionDirName, agentName, agentsMeta = {}, activeAgentNames = new Set()) {
  if (agentName === 'main') return null;
  const parentAgentId = String(agentsMeta?.[agentName]?.parentAgentId || '').trim();
  if (
    parentAgentId
    && parentAgentId !== 'main'
    && parentAgentId !== agentName
    && activeAgentNames.has(parentAgentId)
  ) {
    return `kimi-${sessionDirName}::${parentAgentId}`;
  }
  return `kimi-${sessionDirName}`;
}

function kimiCodeSessionModelKey(detailsByAgentName, agentRecords, now, activeThresholdMs) {
  const mainModel = detailsByAgentName.get('main')?.model;
  if (mainModel) return mainModel;
  for (const record of agentRecords) {
    if (record.agentName === 'main' || now - record.stat.mtimeMs > activeThresholdMs) continue;
    const model = detailsByAgentName.get(record.agentName)?.model;
    if (model) return model;
  }
  return null;
}

function parseWireDetailV2(filePath, project = null, wireEntries = null) {
  const detail = {
    model: null,
    project: null,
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
      project: project || detail.project || null,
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
  const entries = wireEntries
    ? tailEntries(wireEntries, 100)
    : readJsonLines(filePath, { from: 'end', count: 100 });

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || !entry.type) continue;

    if (!detail.project && entry.type === 'config.update' && typeof entry.cwd === 'string') {
      const cwd = entry.cwd.trim();
      if (cwd) detail.project = cwd;
    }

    if (!detail.model && entry.type === 'usage.record' && entry.model) {
      detail.model = entry.model;
    }
    if (!detail.model) {
      const modelAlias = kimiCodeModelAlias(entry);
      if (modelAlias) detail.model = modelAlias;
    }

    const call = loopEvent(entry, 'tool.call');
    if (!detail.lastTool && call && call.name) {
      detail.lastTool = call.name;
      detail.lastToolInput = summarizeToolInput(call.args, { maxLength: 60, basenameFile: true });
    }
    if (call) {
      const intent = readKimiToolIntent(call.args);
      if (intent) {
        addDialogueCandidate({
          text: intent.text,
          kind: 'intent',
          source: `kimi.tool.${intent.field}`,
          observedAt: parseKimiCodeDialogueTimestamp(entry, call),
          actionId: kimiCodeToolCallId(call) || entry.event?.id || entry.id || null,
        });
      }
    }

    const part = loopEvent(entry, 'content.part');
    if (!detail.lastMessage && part && part.part && part.part.type === 'text' && part.part.text) {
      const text = part.part.text.trim();
      if (text.length > 0) detail.lastMessage = text.substring(0, 80);
    }
    if (part && part.part && part.part.type === 'text' && typeof part.part.text === 'string') {
      const text = part.part.text.trim();
      if (text.length > 0) {
        addDialogueCandidate({
          text: part.part.text,
          kind: 'assistant',
          source: 'kimi.message',
          observedAt: parseKimiCodeDialogueTimestamp(entry, part),
          actionId: part.part.id || part.id || entry.event?.id || entry.id || null,
        });
      }
    }

    if (!collectDialogue && detail.project && detail.model && detail.lastTool && detail.lastMessage) break;
  }

  return detail;
}

function deriveKimiCodeTurnState(wireEntries) {
  const entries = Array.isArray(wireEntries) ? wireEntries : [];
  if (!entries.length) {
    return {
      ...deriveTurnState({ known: false }),
      signalSource: 'transcript',
      turnStartedAt: null,
    };
  }
  let turnStartIndex = -1;
  let turnStartedAt = null;

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== 'context.append_message' || entry.message?.role !== 'user') continue;
    turnStartIndex = i;
    turnStartedAt = kimiCodeEventTime(entry) || null;
    break;
  }

  if (turnStartIndex === -1) {
    const latestTurnId = [...entries].reverse()
      .map(entry => entry?.event?.turnId)
      .find(turnId => turnId != null);
    if (latestTurnId != null) {
      turnStartIndex = entries.findIndex(entry => entry?.event?.turnId === latestTurnId);
      const startEntry = entries[turnStartIndex];
      turnStartedAt = kimiCodeEventTime(startEntry, startEntry?.event) || null;
    }
  }

  const pendingCalls = new Map();
  let turnEnded = false;
  let turnEndedAt = null;
  let sawActivity = turnStartIndex >= 0;
  const scopedEntries = turnStartIndex >= 0 ? entries.slice(turnStartIndex) : entries;

  for (const entry of scopedEntries) {
    const call = loopEvent(entry, 'tool.call');
    if (call) {
      sawActivity = true;
      const callId = kimiCodeToolCallId(call);
      if (callId) {
        pendingCalls.set(callId, {
          tool: call.name || 'unknown',
          at: kimiCodeEventTime(entry, call) || null,
        });
      }
      turnEnded = false;
      turnEndedAt = null;
      continue;
    }

    const result = loopEvent(entry, 'tool.result');
    if (result) {
      sawActivity = true;
      const callId = kimiCodeToolCallId(result);
      if (callId) pendingCalls.delete(callId);
      continue;
    }

    const event = entry?.event;
    if (event?.type === 'step.begin' || event?.type === 'turn.begin') {
      sawActivity = true;
      turnEnded = false;
      turnEndedAt = null;
      continue;
    }
    if (event?.type === 'turn.end') {
      sawActivity = true;
      pendingCalls.clear();
      turnEnded = true;
      turnEndedAt = kimiCodeEventTime(entry, event) || null;
      continue;
    }
    if (event?.type === 'step.end') {
      sawActivity = true;
      const finishReason = String(event.finishReason || event.finish_reason || '').toLowerCase();
      if (finishReason && !['tool_use', 'tool_calls', 'function_call'].includes(finishReason)) {
        pendingCalls.clear();
        turnEnded = true;
        turnEndedAt = kimiCodeEventTime(entry, event) || null;
      }
    }
  }

  if (!sawActivity) {
    return {
      ...deriveTurnState({ known: false }),
      signalSource: 'transcript',
      turnStartedAt: null,
    };
  }

  const pending = selectPendingTool(
    [...pendingCalls.values()].sort((a, b) => (b.at || 0) - (a.at || 0)),
    'kimi',
  );
  return {
    ...deriveTurnState({
      pendingTool: pending?.tool || null,
      pendingSince: pending?.at || null,
      turnEnded,
      turnEndedAt,
      provider: 'kimi',
    }),
    signalSource: 'transcript',
    turnStartedAt,
  };
}

function getToolHistoryV2(filePath, maxItems = 15) {
  const tools = [];
  try {
    const entries = readJsonLines(filePath, { from: 'end', count: 200 });
    const completionsByCallId = new Map();
    for (const entry of entries) {
      const result = loopEvent(entry, 'tool.result');
      const callId = kimiCodeToolCallId(result);
      const completion = callId ? kimiCodeResultCompletion(entry) : null;
      if (completion) completionsByCallId.set(callId, completion);
    }

    for (const entry of entries) {
      const call = loopEvent(entry, 'tool.call');
      if (!call) continue;
      const detail = call.args ? (summarizeToolInput(call.args, { maxLength: 80, basenameFile: false }) || '') : '';
      const item = {
        tool: call.name || 'unknown',
        detail,
        ts: kimiCodeEventTime(entry, call),
      };
      const callId = kimiCodeToolCallId(call);
      const completion = callId ? completionsByCallId.get(callId) : null;
      if (completion && Number.isFinite(completion.exitCode)) item.toolExitCode = completion.exitCode;
      if (completion?.success === false && completion.stderr) {
        item.toolStderr = completion.stderr.trim().substring(0, 200);
      }
      tools.push(item);
    }
  } catch { /* ignore */ }
  return tools.slice(-maxItems);
}

function kimiCodeResultCompletion(entry) {
  const result = entry?.event?.result;
  if (!result || typeof result !== 'object') return null;
  const output = [result.stderr, result.error, result.message, result.output]
    .find(value => typeof value === 'string' && value.trim());
  const isError = result.isError === true
    || result.is_error === true
    || result.error === true
    || (typeof result.error === 'string' && result.error.trim().length > 0);
  // RG-2: an exit code comes only from a reported exit (exitCodeSource
  // 'exit'). A bare error flag is a failure with no exit
  // (OutcomeSignals.flagIsFailure('kimi')), and a result that reports
  // neither leaves its outcome unknown, never an invented exit 0 or 1.
  const outcome = kimiCodeExplicitExitCode(result);
  const success = outcome ? !isError && outcome.exitCode === 0 : undefined;
  return {
    success,
    exitCode: outcome?.exitCodeSource === 'exit' ? outcome.exitCode : undefined,
    completedAt: kimiCodeEventTime(entry, entry.event),
    stderr: success === false && output ? output.trim().substring(0, 2000) : '',
  };
}

// Only an explicitly reported outcome earns a result record. A `tool.result`
// that merely carries output says the call returned, not that it succeeded, so
// it produces nothing rather than an invented `exit 0`.
function kimiCodeExplicitExitCode(result) {
  if (!result || typeof result !== 'object') return undefined;
  const rawExitCode = result.exitCode ?? result.exit_code ?? result.code;
  if (rawExitCode !== null && rawExitCode !== undefined && rawExitCode !== '' && Number.isFinite(Number(rawExitCode))) {
    return { exitCode: Math.trunc(Number(rawExitCode)), exitCodeSource: 'exit' };
  }
  const rawError = result.isError ?? result.is_error ?? result.error;
  if (rawError === true || (typeof rawError === 'string' && rawError.trim())) return { exitCode: 1, exitCodeSource: 'flag' };
  if (rawError === false) return { exitCode: 0, exitCodeSource: 'flag' };
  return undefined;
}

// Newest-first bounded result records for one Kimi Code wire. Duration is the
// span between the call and its own result in the same transcript, never a
// difference of event-bus receipt times.
function kimiCodeToolResults(wireEntries, sessionId, project = null) {
  const entries = Array.isArray(wireEntries) ? wireEntries : [];
  const callsById = new Map();
  for (const entry of entries) {
    const call = loopEvent(entry, 'tool.call');
    if (!call) continue;
    const callId = kimiCodeToolCallId(call);
    if (!callId) continue;
    callsById.set(callId, { name: call.name, args: call.args, at: kimiCodeEventTime(entry, call) });
  }

  const results = [];
  for (let i = entries.length - 1; i >= 0 && results.length < TOOL_RESULT_LIMIT; i--) {
    const entry = entries[i];
    const event = loopEvent(entry, 'tool.result');
    if (!event) continue;
    const outcome = kimiCodeExplicitExitCode(event.result);
    if (outcome === undefined) continue;
    const { exitCode, exitCodeSource } = outcome;
    const completedAt = kimiCodeEventTime(entry, event);
    if (!completedAt) continue;
    const callId = kimiCodeToolCallId(event);
    const call = callId ? callsById.get(callId) : null;
    const tool = call?.name || event.name || null;
    if (!tool) continue;
    const detail = call ? (summarizeToolInput(call.args, { maxLength: 80, basenameFile: false }) || '') : '';
    const parsedArgs = call ? parseKimiToolArgs(call.args) : null;
    const command = typeof parsedArgs?.command === 'string' ? parsedArgs.command : null;
    const cwd = typeof parsedArgs?.cwd === 'string' && parsedArgs.cwd.trim() ? parsedArgs.cwd.trim() : project;
    results.push({
      id: toolResultId({ provider: 'kimi', sessionId, callId, tool, detail, completedAt }),
      tool,
      detail,
      exitCode,
      exitCodeSource,
      durationMs: call?.at ? Math.max(0, completedAt - call.at) : null,
      completedAt,
      source: 'transcript',
      location: toolResultLocation({ cwd, command }),
    });
  }
  return results;
}

function getRecentMessagesV2(filePath, maxItems = 5) {
  const messages = [];
  try {
    const entries = readJsonLines(filePath, { from: 'end', count: 100 });
    for (const entry of entries) {
      if (entry && entry.type === 'context.append_message' && entry.message) {
        const text = kimiCodeTextFromContent(entry.message.content);
        if (text) {
          messages.push({
            role: entry.message.role || 'user',
            text: text.substring(0, 200),
            ts: kimiCodeEventTime(entry),
          });
        }
        continue;
      }

      const part = loopEvent(entry, 'content.part');
      if (!part || !part.part || part.part.type !== 'text' || !part.part.text) continue;
      const text = part.part.text.trim();
      if (text.length === 0) continue;
      messages.push({
        role: 'assistant',
        text: text.substring(0, 200),
        ts: kimiCodeEventTime(entry, part),
      });
    }
  } catch { /* ignore */ }
  return messages.slice(-maxItems);
}

function emptyKimiCodeUsage(contextWindowMax = 0) {
  return {
    availability: 'unavailable',
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheCreate: 0,
    contextWindow: 0,
    contextWindowMax,
    turnCount: 0,
    hasInput: false,
    hasOutput: false,
    hasAnyToken: false,
    byModel: Object.create(null),
  };
}

function kimiCodeSessionDirFromWire(wirePath) {
  return safeExistingDirectory(path.dirname(path.dirname(path.dirname(wirePath))), KIMI_CODE_SESSIONS_DIR);
}

function getKimiCodeWireContext(wirePath, fallbackProject = null) {
  const detail = parseWireDetailV2(wirePath);
  const config = readConfigToml(KIMI_CODE_CONFIG_TOML, _codeConfigCache);
  const resolved = resolveKimiModel(detail.model, config);
  const sessionDir = kimiCodeSessionDirFromWire(wirePath);
  const index = readKimiCodeIndex();
  const indexEntry = sessionDir ? (index.get(sessionDir) || index.get(path.basename(sessionDir))) : null;
  const statePath = sessionDir ? path.join(sessionDir, 'state.json') : null;
  const stateMeta = statePath && fs.existsSync(statePath)
    ? readKimiCodeState(statePath)
    : { title: null, agents: {} };
  return {
    project: indexEntry?.workDir || kimiCodeProjectFromState(stateMeta) || detail.project || fallbackProject || null,
    contextWindowMax: resolved.maxContext,
  };
}

function getGitEventsV2(filePath, context, wireEntries = null) {
  const events = [];
  try {
    const entries = wireEntries || readJsonLines(filePath, { from: 'end', count: GIT_EVENT_SCAN_LINES });
    const completionsByCallId = new Map();
    for (const entry of entries) {
      const result = loopEvent(entry, 'tool.result');
      const callId = kimiCodeToolCallId(result);
      const completion = callId ? kimiCodeResultCompletion(entry) : null;
      if (completion) completionsByCallId.set(callId, completion);
    }

    entries.forEach((entry, entryIndex) => {
      const call = loopEvent(entry, 'tool.call');
      if (!call || (call.name !== 'Bash' && call.name !== 'Shell')) return;
      const command = call.args && call.args.command;
      if (!command) return;
      const callId = kimiCodeToolCallId(call);
      const completion = callId ? completionsByCallId.get(callId) : null;
      events.push(...extractGitEventsFromCommandSource(command, {
        ...context,
        ts: kimiCodeEventTime(entry, call),
        sourceId: callId || `${stableHash(JSON.stringify(entry))}:${entryIndex}`,
        success: completion ? completion.success : undefined,
        exitCode: completion ? completion.exitCode : undefined,
        completedAt: completion ? completion.completedAt : undefined,
        stderr: completion ? completion.stderr : undefined,
      }));
    });
  } catch { /* ignore */ }
  return dedupeGitEvents(events);
}

// Walk ~/.kimi-code/sessions/<workspace>/<session>/agents/<agent>/wire.jsonl.
// The `main` agent is the user-facing session; subagents become child sessions.
function discoverKimiCodeWires() {
  const now = Date.now();
  if (_codeWirePathCache.value && now - _codeWirePathCache.at < DISCOVERY_CACHE_MS) {
    return _codeWirePathCache.value;
  }
  const failuresBefore = readFailures.count;
  const records = [];
  let workspaceDirs;
  try {
    workspaceDirs = fs.readdirSync(KIMI_CODE_SESSIONS_DIR, { withFileTypes: true })
      .filter(d => d.isDirectory());
  } catch (error) {
    noteReadFailure(error, KIMI_CODE_SESSIONS_DIR);
    return records;
  }

  for (const wsDir of workspaceDirs) {
    const wsPath = path.join(KIMI_CODE_SESSIONS_DIR, wsDir.name);
    let sessionDirs;
    try {
      sessionDirs = fs.readdirSync(wsPath, { withFileTypes: true }).filter(d => d.isDirectory());
    } catch (error) { noteReadFailure(error, wsPath); continue; }

    for (const sDir of sessionDirs) {
      const sessionDirName = sDir.name;
      const sessionPath = path.join(wsPath, sessionDirName);
      const agentsDir = path.join(sessionPath, 'agents');
      let agentDirs;
      try {
        agentDirs = fs.readdirSync(agentsDir, { withFileTypes: true }).filter(d => d.isDirectory());
      } catch (error) { noteReadFailure(error, agentsDir); continue; }
      records.push({
        sessionDirName,
        sessionPath,
        sessionRealPath: safeExistingDirectory(sessionPath, KIMI_CODE_SESSIONS_DIR),
        agents: agentDirs.flatMap(aDir => {
          const wirePath = path.join(agentsDir, aDir.name, 'wire.jsonl');
          try {
            return [{ agentName: aDir.name, wirePath, stat: fs.statSync(wirePath) }];
          } catch (error) {
            noteReadFailure(error, wirePath);
            return [];
          }
        }),
      });
    }
  }

  if (readFailures.count === failuresBefore) {
    _codeWirePathCache.at = now;
    _codeWirePathCache.value = records;
  }
  return records;
}

function getActiveSessionsV2(activeThresholdMs, now) {
  const discoveredWires = discoverKimiCodeWires();
  if (!discoveredWires.length) return [];

  const index = readKimiCodeIndex();
  const config = readConfigToml(KIMI_CODE_CONFIG_TOML, _codeConfigCache);
  const sessions = [];
  const sessionRecords = [];

  for (const discovered of discoveredWires) {
    const { sessionDirName, sessionPath, sessionRealPath } = discovered;
    if (!discovered.agents.some(agent => now - agent.stat.mtimeMs <= activeThresholdMs)) continue;
    const agentRecords = [];
    let latestAgentActivity = 0;
    for (const agent of discovered.agents) {
      const { agentName, wirePath } = agent;
      const stat = wireStat(agent, now - activeThresholdMs);
      if (!stat) continue;
      latestAgentActivity = Math.max(latestAgentActivity, stat.mtimeMs);
      agentRecords.push({ agentName, wirePath, stat });
    }
    if (!agentRecords.length || now - latestAgentActivity > activeThresholdMs) continue;

    sessionRecords.push({
      sessionDirName,
      sessionPath,
      sessionRealPath,
      agentRecords,
      latestAgentActivity,
    });
  }

  hydrateKimiCodeIndexForSessions(index, sessionRecords);

  for (const record of sessionRecords) {
    const {
      sessionDirName,
      sessionPath,
      sessionRealPath,
      agentRecords,
      latestAgentActivity,
    } = record;
    const indexEntry = (sessionRealPath ? index.get(sessionRealPath) : null)
      || index.get(sessionPath)
      || index.get(sessionDirName);
    const statePath = path.join(sessionPath, 'state.json');
    const stateMeta = sessionState(statePath, readKimiCodeState);
    const title = stateMeta.title;
    const activeAgentNames = new Set(agentRecords
      .filter(record => record.agentName === 'main' || now - record.stat.mtimeMs <= activeThresholdMs)
      .map(record => record.agentName));
    const hasMainRecord = agentRecords.some(record => record.agentName === 'main');
    const detailsByAgentName = new Map();
    const folds = new Map();
    const projectHint = indexEntry?.workDir || kimiCodeProjectFromState(stateMeta) || null;
    let wireProject = null;
    for (const record of agentRecords) {
      if (!activeAgentNames.has(record.agentName)) {
        _perf.skippedInactiveAgentWires++;
        continue;
      }
      _perf.parsedActiveAgentWires++;
      const sessionId = record.agentName === 'main' ? `kimi-${sessionDirName}` : `kimi-${sessionDirName}::${record.agentName}`;
      const fold = activeWire(record.wirePath, record.stat, projectHint, sessionId, true);
      const { detail } = fold;
      folds.set(record.agentName, fold);
      detailsByAgentName.set(record.agentName, detail);
      if (!wireProject && detail.project) wireProject = detail.project;
    }
    const project = projectHint || wireProject;

    if (!hasMainRecord) {
      const modelKey = kimiCodeSessionModelKey(detailsByAgentName, agentRecords, now, activeThresholdMs)
        || config.defaultModel;
      const resolvedModel = resolveKimiModel(modelKey, config);
      const sessionId = `kimi-${sessionDirName}`;
      sessions.push(sessionFromFiles({
        sessionId,
        provider: 'kimi',
        agentId: 'main',
        name: title,
        agentName: title,
        userNamed: Boolean(title),
        agentType: 'main',
        model: resolvedModel.model,
        ...(resolvedModel.displayModel ? { displayModel: resolvedModel.displayModel } : {}),
        status: 'active',
        lastActivity: latestAgentActivity,
        project,
        lastMessage: null,
        lastTool: null,
        lastToolInput: null,
        dialogue: null,
        tokenUsage: {
          availability: 'unavailable',
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheCreate: 0,
          totalInput: 0,
          totalOutput: 0,
          contextWindow: 0,
          contextWindowMax: resolvedModel.maxContext,
          turnCount: 0,
        },
        gitEvents: [],
        parentSessionId: null,
      }, path.join(sessionPath, 'agents', 'main', 'wire.jsonl'), statePath));
    }

    for (const { agentName, wirePath, stat } of agentRecords) {
      const isMain = agentName === 'main';
      // Child agents can keep writing after the main wire goes quiet; keep the
      // main session visible so parent/child lineage remains intact in the UI.
      const lastActivity = isMain ? Math.max(stat.mtimeMs, latestAgentActivity) : stat.mtimeMs;
      if (now - lastActivity > activeThresholdMs) continue;

      const fold = folds.get(agentName);
      const { detail, sessionId } = fold;
      const resolvedModel = resolveKimiModel(detail.model, config);
      const agentLabel = isMain ? title : agentName;

      sessions.push(sessionFromFiles({
        sessionId,
        provider: 'kimi',
        agentId: agentName,
        name: agentLabel,
        agentName: agentLabel,
        userNamed: isMain && Boolean(title),
        agentType: isMain ? 'main' : 'sub-agent',
        model: resolvedModel.model,
        ...(resolvedModel.displayModel ? { displayModel: resolvedModel.displayModel } : {}),
        status: 'active',
        lastActivity,
        project,
        lastMessage: detail.lastMessage,
        lastTool: detail.lastTool,
        lastToolInput: detail.lastToolInput,
        dialogue: pickDialogue(detail.dialogueCandidates, { now: Date.now() }),
        tokenUsage: { ...fold.tokenUsage, contextWindowMax: resolvedModel.maxContext },
        gitEvents: wireGitEvents(wirePath, fold, project),
        lastResults: fold.results.slice(),
        ...fold.turn,
        parentSessionId: kimiCodeParentSessionId(sessionDirName, agentName, stateMeta.agents, activeAgentNames),
      }, wirePath, statePath));
    }
  }

  return sessions;
}

// Resolve the wire.jsonl path for a Kimi Code session id ("<sessionDir>" or "<sessionDir>::<agent>").
function findKimiCodeWire(cleanId) {
  if (!fs.existsSync(KIMI_CODE_SESSIONS_DIR)) return null;
  let dirName = cleanId;
  let agentName = 'main';
  let explicitAgent = false;
  const sep = cleanId.indexOf('::');
  if (sep !== -1) {
    dirName = cleanId.slice(0, sep);
    agentName = cleanId.slice(sep + 2);
    explicitAgent = true;
  }

  const entry = readKimiCodeIndex().get(dirName);
  if (entry && entry.sessionDir) {
    const wire = safeExistingFile(
      path.join(entry.sessionDir, 'agents', agentName, 'wire.jsonl'),
      KIMI_CODE_SESSIONS_DIR,
    );
    if (wire) return wire;
  }

  // Fallback: scan workspaces for the session dir (e.g. brand-new, not yet indexed)
  try {
    const wsDirs = fs.readdirSync(KIMI_CODE_SESSIONS_DIR, { withFileTypes: true }).filter(d => d.isDirectory());
    for (const ws of wsDirs) {
      const wire = safeExistingFile(
        path.join(KIMI_CODE_SESSIONS_DIR, ws.name, dirName, 'agents', agentName, 'wire.jsonl'),
        KIMI_CODE_SESSIONS_DIR,
      );
      if (wire) return wire;
    }
  } catch { /* ignore */ }

  if (!explicitAgent) {
    const childWire = findNewestKimiCodeChildWire(dirName, entry?.sessionDir || null);
    if (childWire) return childWire;
  }

  return null;
}

function newestKimiCodeChildWireInSession(sessionPath) {
  const sessionDir = safeExistingDirectory(sessionPath, KIMI_CODE_SESSIONS_DIR);
  if (!sessionDir) return null;
  const agentsDir = path.join(sessionDir, 'agents');
  let best = null;
  try {
    const agentDirs = fs.readdirSync(agentsDir, { withFileTypes: true }).filter(d => d.isDirectory() && d.name !== 'main');
    for (const agentDir of agentDirs) {
      const wire = safeExistingFile(path.join(agentsDir, agentDir.name, 'wire.jsonl'), KIMI_CODE_SESSIONS_DIR);
      if (!wire) continue;
      let stat;
      try { stat = fs.statSync(wire); } catch { continue; }
      if (!best || stat.mtimeMs > best.mtimeMs) best = { wire, mtimeMs: stat.mtimeMs };
    }
  } catch { /* ignore */ }
  return best?.wire || null;
}

function findNewestKimiCodeChildWire(dirName, indexedSessionDir = null) {
  if (indexedSessionDir) {
    const wire = newestKimiCodeChildWireInSession(indexedSessionDir);
    if (wire) return wire;
  }

  try {
    const wsDirs = fs.readdirSync(KIMI_CODE_SESSIONS_DIR, { withFileTypes: true }).filter(d => d.isDirectory());
    for (const ws of wsDirs) {
      const sessionPath = path.join(KIMI_CODE_SESSIONS_DIR, ws.name, dirName);
      const wire = newestKimiCodeChildWireInSession(sessionPath);
      if (wire) return wire;
    }
  } catch { /* ignore */ }

  return null;
}

// ─── Adapter class ────────────────────────────────────

function discoverLegacyKimiWires() {
  const now = Date.now();
  if (_legacyWirePathCache.value && now - _legacyWirePathCache.at < DISCOVERY_CACHE_MS) {
    return _legacyWirePathCache.value;
  }
  const failuresBefore = readFailures.count;
  const records = [];
  let projectDirs;
  try {
    projectDirs = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })
      .filter(d => d.isDirectory());
  } catch (error) {
    noteReadFailure(error, SESSIONS_DIR);
    return records;
  }

  for (const projDir of projectDirs) {
    const projectHash = projDir.name;
    const projPath = path.join(SESSIONS_DIR, projectHash);
    let sessionDirs;
    try {
      sessionDirs = fs.readdirSync(projPath, { withFileTypes: true })
        .filter(d => d.isDirectory());
    } catch (error) { noteReadFailure(error, projPath); continue; }

    for (const sessionDir of sessionDirs) {
      const sessionId = sessionDir.name;
      const sessionPath = path.join(projPath, sessionId);
      const wirePath = path.join(sessionPath, 'wire.jsonl');
      let stat;
      try { stat = fs.statSync(wirePath); } catch (error) { noteReadFailure(error, wirePath); continue; }
      records.push({
        projectHash,
        sessionId,
        wirePath,
        stat,
        statePath: path.join(sessionPath, 'state.json'),
      });
    }
  }

  if (readFailures.count === failuresBefore) {
    _legacyWirePathCache.at = now;
    _legacyWirePathCache.value = records;
  }
  return records;
}

class KimiAdapter {
  get name() { return 'Kimi CLI'; }
  get provider() { return 'kimi'; }
  get homeDir() { return fs.existsSync(KIMI_CODE_DIR) ? KIMI_CODE_DIR : KIMI_DIR; }

  isAvailable() {
    return fs.existsSync(KIMI_DIR) || fs.existsSync(KIMI_CODE_DIR);
  }

  getActiveSessions(activeThresholdMs) {
    usagePass++;
    const now = Date.now();
    const sessions = [];

    const legacyWires = discoverLegacyKimiWires();
    if (legacyWires.length) {
      const config = readConfigToml();

      try {
        for (const record of legacyWires) {
          const { projectHash, sessionId, wirePath, statePath } = record;
          const stat = wireStat(record, now - activeThresholdMs);
          if (!stat || now - stat.mtimeMs > activeThresholdMs) continue;
          const project = resolveProjectPath(projectHash);

          const title = sessionState(statePath, getSessionTitle);
          const fold = activeWire(wirePath, stat, project, `kimi-${sessionId}`, false);
          const { detail } = fold;
          const resolvedModel = resolveKimiModel(detail.model, config);

          sessions.push(sessionFromFiles({
            sessionId: `kimi-${sessionId}`,
            provider: 'kimi',
            agentId: sessionId,
            name: title,
            agentName: title,
            userNamed: Boolean(title),
            agentType: 'main',
            model: resolvedModel.model,
            ...(resolvedModel.displayModel ? { displayModel: resolvedModel.displayModel } : {}),
            status: 'active',
            lastActivity: stat.mtimeMs,
            project,
            lastMessage: detail.lastMessage,
            lastTool: detail.lastTool,
            lastToolInput: detail.lastToolInput,
            dialogue: pickDialogue(detail.dialogueCandidates, { now: Date.now() }),
            tokenUsage: { ...fold.tokenUsage, contextWindowMax: fold.tokenUsage.contextWindowMax || resolvedModel.maxContext },
            gitEvents: wireGitEvents(wirePath, fold, project),
            parentSessionId: null,
          }, wirePath, statePath));
        }
      } catch (error) { noteReadFailure(error); /* ignore */ }
    }

    sessions.push(...getActiveSessionsV2(activeThresholdMs, now));

    return sessions.sort((a, b) => b.lastActivity - a.lastActivity);
  }

  getSessionDetail(sessionId, project) {
    const cleanId = stripSessionIdPrefix(sessionId, 'kimi');

    // Kimi Code (~/.kimi-code) layout takes priority
    const codeWire = findKimiCodeWire(cleanId);
    if (codeWire) {
      const codeContext = getKimiCodeWireContext(codeWire, project);
      return createDetailResponse({
        project: codeContext.project,
        toolHistory: getToolHistoryV2(codeWire),
        messages: getRecentMessagesV2(codeWire),
        tokenUsage: wireUsage(codeWire, true, undefined, codeContext.contextWindowMax).tokenUsage,
        sessionId,
      });
    }

    // Legacy ~/.kimi layout: find the wire file across all project directories
    if (!fs.existsSync(SESSIONS_DIR)) {
      return createDetailResponse({ sessionId });
    }

    try {
      const projectDirs = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })
        .filter(d => d.isDirectory());

      for (const projDir of projectDirs) {
        const wirePath = safeExistingFile(
          path.join(SESSIONS_DIR, projDir.name, cleanId, 'wire.jsonl'),
          SESSIONS_DIR,
        );
        if (wirePath) {
          return createDetailResponse({
            toolHistory: getToolHistory(wirePath),
            messages: getRecentMessages(wirePath),
            tokenUsage: wireUsage(wirePath, false).tokenUsage,
            sessionId,
          });
        }
      }
    } catch (error) { noteReadFailure(error); /* ignore */ }

    return createDetailResponse({ sessionId });
  }

  getWatchPaths({ sessions = [] } = {}) {
    const paths = [];
    if (fs.existsSync(KIMI_DIR)) {
      paths.push({ type: 'directory', path: KIMI_DIR, filters: ['sessions', 'kimi.json', 'config.toml'], scope: 'discovery' });
    }
    if (fs.existsSync(SESSIONS_DIR)) {
      paths.push({ type: 'directory', path: SESSIONS_DIR, scope: 'discovery' });
    }
    if (fs.existsSync(KIMI_JSON)) {
      paths.push({ type: 'file', path: KIMI_JSON, scope: 'discovery', probe: true });
    }
    if (fs.existsSync(CONFIG_TOML)) {
      paths.push({ type: 'file', path: CONFIG_TOML, scope: 'discovery', probe: true });
    }
    if (fs.existsSync(KIMI_CODE_DIR)) {
      paths.push({ type: 'directory', path: KIMI_CODE_DIR, filters: ['sessions', 'session_index.jsonl', 'config.toml'], scope: 'discovery' });
    }
    if (fs.existsSync(KIMI_CODE_SESSIONS_DIR)) {
      paths.push({ type: 'directory', path: KIMI_CODE_SESSIONS_DIR, scope: 'discovery' });
    }
    if (fs.existsSync(KIMI_CODE_INDEX)) {
      paths.push({ type: 'file', path: KIMI_CODE_INDEX, scope: 'discovery', probe: true });
    }
    if (fs.existsSync(KIMI_CODE_CONFIG_TOML)) {
      paths.push({ type: 'file', path: KIMI_CODE_CONFIG_TOML, scope: 'discovery', probe: true });
    }

    for (const session of sessions) {
      const cleanId = stripSessionIdPrefix(session.sessionId, 'kimi');
      const baseId = cleanId.split('::', 1)[0];
      let sourcePath = null;

      if (session.project && !cleanId.includes('::')) {
        const legacySessionDir = path.join(SESSIONS_DIR, md5(session.project), baseId);
        const legacyWire = path.join(legacySessionDir, 'wire.jsonl');
        if (fs.existsSync(legacyWire)) {
          sourcePath = legacyWire;
          paths.push({ type: 'directory', path: path.dirname(legacySessionDir), scope: 'recent', activity: session.lastActivity });
          paths.push({ type: 'directory', path: legacySessionDir, filters: ['.jsonl', '.json'], scope: 'active', probe: true, activity: session.lastActivity });
        }
      }

      if (!sourcePath) {
        sourcePath = findKimiCodeWire(cleanId);
        if (sourcePath) {
          const agentDir = path.dirname(sourcePath);
          const agentsDir = path.dirname(agentDir);
          const sessionDir = path.dirname(agentsDir);
          paths.push({ type: 'directory', path: path.dirname(sessionDir), scope: 'recent', activity: session.lastActivity });
          paths.push({ type: 'directory', path: sessionDir, filters: ['.json'], scope: 'active', probe: true, activity: session.lastActivity });
          paths.push({ type: 'directory', path: agentsDir, scope: 'active', probe: true, activity: session.lastActivity });
          paths.push({ type: 'directory', path: agentDir, filters: ['.jsonl'], scope: 'active', probe: true, activity: session.lastActivity });
        }
      }

      if (sourcePath && fs.existsSync(sourcePath)) {
        paths.push({ type: 'file', path: sourcePath, scope: 'active', probe: true, activity: session.lastActivity });
      }
    }
    return paths;
  }

  invalidateCaches() {
    _wireFolds.clear();
    _stateFiles.clear();
    this.invalidateCachesForDirty();
  }

  invalidateCachesForDirty({ kind, path: file } = {}) {
    // State and wire folds validate their own signatures. A directory event
    // only invalidates discovery and configuration, not all sibling wires.
    if (file) {
      _wireFolds.delete(file);
      _stateFiles.delete(file);
    }
    if (kind === 'transcript' || kind === 'git' || kind === 'teams') return;
    _configCache.at = 0;
    _configCache.value = null;
    _kimiJsonCache.at = 0;
    _kimiJsonCache.value = null;
    _codeConfigCache.at = 0;
    _codeConfigCache.value = null;
    _codeIndexCache.signature = null;
    _codeIndexCache.value = null;
    _codeIndexCache.fallbackMisses.clear();
    _codeIndexCache.fallbackOffset = 0;
    _codeIndexCache.fallbackDiscarding = false;
    _codeIndexCache.fallbackTargetSignature = '';
    _projectPathMapCache.value = null;
    _projectPathMapCache.at = 0;
    _legacyWirePathCache.value = null;
    _legacyWirePathCache.at = 0;
    _codeWirePathCache.value = null;
    _codeWirePathCache.at = 0;
  }

  getPerfStats() {
    return {
      ..._perf,
      usageCursors: usageTotals.size,
      codeIndexEntries: _codeIndexCache.value?.size || 0,
      codeIndexMaxLines: KIMI_CODE_INDEX_MAX_LINES,
      codeIndexFallbackOffset: _codeIndexCache.fallbackOffset,
      codeIndexFallbackMaxBytes: KIMI_CODE_INDEX_FALLBACK_MAX_BYTES,
      codeIndexFallbackMaxLines: KIMI_CODE_INDEX_FALLBACK_MAX_LINES,
      codeIndexFallbackMaxMs: KIMI_CODE_INDEX_FALLBACK_MAX_MS,
    };
  }
}

module.exports = { KimiAdapter, _test: { kimiCodeResultCompletion } };
