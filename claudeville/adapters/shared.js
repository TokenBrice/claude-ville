const fs = require('fs');
const os = require('os');
const path = require('path');

// The bounded readers stat a regular file, then open it by path. A FIFO
// swapped in between would block a plain 'r' open forever, stalling every
// adapter scan. O_NONBLOCK costs regular files nothing: the open returns at
// once and a read with no writer yields 0 bytes or EAGAIN — both mean empty.
// Fall back to 'r' where the flag is unsupported.
const O_RDONLY_NONBLOCK = fs.constants.O_NONBLOCK
  ? fs.constants.O_RDONLY | fs.constants.O_NONBLOCK
  : 'r';

// EAGAIN from a nonblocking read is "nothing to read right now", not a failed
// read: report it as 0 bytes instead of throwing.
function readSyncNonblocking(fd, buffer, offset, length, position) {
  try {
    return fs.readSync(fd, buffer, offset, length, position);
  } catch (error) {
    if (error?.code === 'EAGAIN') return 0;
    throw error;
  }
}

// Synchronous adapters may recover locally; the registry must still distinguish
// a failed observation from a confirmed empty provider slice.
const readFailures = { count: 0, code: null };
const TORN_JSON = 'TORN_JSON';
const sessionReadPaths = new WeakMap();
let readObservation = null;

function noteReadFailure(error, readPath = null) {
  if (!error || ['ENOENT', 'ENOTDIR'].includes(error.code)) return;
  const code = error.code || (error instanceof SyntaxError ? TORN_JSON : 'ADAPTER_READ_FAILED');
  readFailures.count++;
  readFailures.code = code;
  if (!readObservation) return;
  if (readPath) {
    if (code !== TORN_JSON || !readObservation.failedPaths.has(readPath)) {
      readObservation.failedPaths.set(readPath, code);
    }
  } else readObservation.providerError = code;
}

function observeReads(read) {
  const previous = readObservation;
  const observation = { failedPaths: new Map(), providerError: null };
  readObservation = observation;
  try {
    observation.value = read();
    return observation;
  } finally {
    readObservation = previous;
  }
}

function sessionFromFiles(session, ...files) {
  sessionReadPaths.set(session, files.filter(Boolean));
  return session;
}

function sessionFileReadFailed(file, code) {
  const observed = readObservation?.failedPaths.get(file);
  return code === undefined ? observed !== undefined : observed === code;
}

const DEFAULT_HEAD_BYTES = 512 * 1024;
const DEFAULT_TAIL_CHUNK_BYTES = 64 * 1024;
const DEFAULT_TAIL_BYTES = 8 * 1024 * 1024;
const TAIL_STATE_CACHE_MAX = 512;
// PV-5 (a stopgap until SV-1): at 32 MB the cache held about two large Claude
// tails, so one append re-read every tail. 128 MB keeps a 12-session fleet
// resident for about 50 MB more RSS.
const TAIL_STATE_CACHE_MAX_BYTES = Math.max(
  64 * 1024,
  Number(process.env.CLAUDEVILLE_TAIL_STATE_CACHE_MAX_BYTES || 128 * 1024 * 1024) || 128 * 1024 * 1024
);
const TAIL_GUARD_BYTES = 256;

// Tail-offset cache: one window per path. Smaller line views can reuse it
// without shrinking the retained history. A tighter byte budget still wins.
const _tailStateCache = new Map();
const _tailUsageBySource = new Map();
const _tailProjections = new Map();

// A source can opt all its tail windows into the same projection, including
// smaller reads through readJsonLines. An explicit project (or null) overrides it.
function registerTailProjection(source, project) {
  _tailProjections.set(source, project);
}

let _tailStateCacheBytes = 0;
const _parsedTailStats = {
  hits: 0,
  misses: 0,
  parsePasses: 0,
  parsedLines: 0,
  projectedLines: 0,
  reusedLines: 0,
  rejectedEntries: 0,
  rejectedBytes: 0,
  bytesRead: 0,
  headBytesRead: 0,
};

const DEFAULT_TOOL_FIELDS = Object.freeze([
  'command',
  'cmd',
  'file_path',
  'filePath',
  'path',
  'pattern',
  'query',
  'target',
  'target_agent_id',
  'targetAgentId',
  'session_id',
  'sessionId',
  'agent_id',
  'agentId',
  'thread_id',
  'threadId',
  'id',
  'targets',
  'recipient',
  'description',
  'prompt',
  'url',
  'content',
]);

// Shell input fields whose leading `cd <dir> &&` hop and `git -C <dir>` flag
// say where a command ran, not what it does. Agents prefix most calls with an
// absolute `cd`, so a bounded summary that keeps them shows only a directory.
const SHELL_COMMAND_FIELDS = new Set(['command', 'cmd']);
const SHELL_DIR_TOKEN = String.raw`(?:"[^"]*"|'[^']*'|[^\s;&|]+)`;
const SHELL_CD_PREFIX = new RegExp(String.raw`^\s*cd\s+(${SHELL_DIR_TOKEN})\s*(?:&&|;|\n)\s*`);
const GIT_DIR_FLAG = new RegExp(String.raw`(^|[\s;&|(])git\s+-C\s+(${SHELL_DIR_TOKEN})\s+`, 'g');

/**
 * Drop leading `cd <dir> &&` / `cd <dir>;` hops and every `git -C <dir>` flag,
 * so what survives truncation is the command itself. Returns the input
 * unchanged when nothing would be left of it.
 */
function stripShellLocationPrefix(command) {
  if (typeof command !== 'string') return command;
  let text = command;
  for (let hops = 0; hops < 8; hops++) {
    const next = text.replace(SHELL_CD_PREFIX, '');
    if (next === text) break;
    text = next;
  }
  text = text.replace(GIT_DIR_FLAG, '$1git ').trim();
  return text || command;
}

/**
 * The directories `stripShellLocationPrefix` drops (the leading `cd <dir>`
 * hops, then every `git -C <dir>`), joined in order; '' when the command
 * names none. A summary without them reads the same in every directory.
 */
function shellLocationOf(command) {
  if (typeof command !== 'string') return '';
  const dirs = [];
  let text = command;
  for (let hops = 0; hops < 8; hops++) {
    const match = SHELL_CD_PREFIX.exec(text);
    if (!match) break;
    dirs.push(match[1]);
    text = text.slice(match[0].length);
  }
  for (const match of text.matchAll(GIT_DIR_FLAG)) dirs.push(match[2]);
  return dirs.join('\u001f');
}

function readHeadText(filePath, maxBytes = DEFAULT_HEAD_BYTES) {
  try {
    if (!fs.existsSync(filePath)) return '';
    const fd = fs.openSync(filePath, O_RDONLY_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (stat.size === 0) return '';
      const bytesToRead = Math.min(stat.size, maxBytes);
      const buffer = Buffer.allocUnsafe(bytesToRead);
      const bytesRead = readSyncNonblocking(fd, buffer, 0, bytesToRead, 0);
      _parsedTailStats.headBytesRead += bytesRead;
      return buffer.toString('utf-8', 0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    noteReadFailure(error, filePath);
    return '';
  }
}

function readHeadLines(filePath, count, { maxBytes = DEFAULT_HEAD_BYTES } = {}) {
  const text = readHeadText(filePath, maxBytes);
  return text ? text.split('\n').slice(0, count) : [];
}

function readByteRangeText(filePath, start, length) {
  const fd = fs.openSync(filePath, O_RDONLY_NONBLOCK);
  try {
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = Math.max(0, readSyncNonblocking(fd, buffer, 0, length, start));
    let text;
    return {
      get text() { return text ??= buffer.toString('utf-8', 0, bytesRead); },
      bytesRead,
      buffer: buffer.subarray(0, bytesRead),
    };
  } finally {
    fs.closeSync(fd);
  }
}

// Detached copy of the last bytes of `buffer`, used as a prefix-validity guard:
// before an incremental append read, the guard window is re-read and compared so
// an inode-preserving truncate-then-rewrite falls back to a full read instead of
// being misread as a pure append.
function tailGuard(buffer) {
  const start = Math.max(0, buffer.length - TAIL_GUARD_BYTES);
  return Buffer.from(buffer.subarray(start));
}

function readTailRaw(filePath, count, chunkBytes, maxBytes) {
  const fd = fs.openSync(filePath, O_RDONLY_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size === 0) return { stat, buffer: Buffer.alloc(0), bytesCollected: 0 };

    const chunks = [];
    let position = stat.size;
    let bytesCollected = 0;
    let newlineCount = 0;

    while (position > 0 && newlineCount <= count && bytesCollected < maxBytes) {
      const bytesToRead = Math.min(chunkBytes, position, maxBytes - bytesCollected);
      position -= bytesToRead;

      const buffer = Buffer.allocUnsafe(bytesToRead);
      const bytesRead = readSyncNonblocking(fd, buffer, 0, bytesToRead, position);
      _parsedTailStats.bytesRead += Math.max(0, bytesRead);
      if (bytesRead <= 0) break;

      const chunk = buffer.subarray(0, bytesRead);
      chunks.unshift(chunk);
      bytesCollected += bytesRead;

      for (let i = chunk.indexOf(10); i !== -1 && newlineCount <= count; i = chunk.indexOf(10, i + 1)) {
        newlineCount++;
      }
    }

    let buffer = Buffer.concat(chunks, bytesCollected);
    if (position > 0) {
      const boundary = Buffer.allocUnsafe(1);
      const boundaryBytes = readSyncNonblocking(fd, boundary, 0, 1, position - 1);
      _parsedTailStats.bytesRead += Math.max(0, boundaryBytes);
      const startsOnLineBoundary = boundaryBytes === 1 && boundary[0] === 10;
      if (!startsOnLineBoundary) {
        // The bounded window starts in the middle of an older line. Drop that
        // prefix so callers never mistake an expected tail boundary for corrupt
        // provider JSONL (and never decode a split UTF-8 prefix).
        const firstNewline = buffer.indexOf(10);
        buffer = firstNewline === -1 ? Buffer.alloc(0) : buffer.subarray(firstNewline + 1);
      }
    }
    return { stat, buffer, bytesCollected: buffer.length };
  } finally {
    fs.closeSync(fd);
  }
}

function tailStateBytes(entry) {
  if (!entry) return 0;
  let bytes = entry.guard?.byteLength || 0;
  bytes += entry.pendingBuffer?.byteLength || 0;
  bytes += entry.jsonView?.estimatedBytes || 0;
  return bytes;
}

function deleteTailState(filePath) {
  const previous = _tailStateCache.get(filePath);
  if (!previous) return;
  _tailStateCache.delete(filePath);
  _tailStateCacheBytes -= previous.estimatedBytes;
  const { source, estimatedBytes } = previous.jsonView;
  const usage = _tailUsageBySource.get(source);
  usage.files.delete(filePath);
  usage.bytes -= previous.estimatedBytes;
  usage.projectionBytes -= estimatedBytes;
  if (!usage.files.size) _tailUsageBySource.delete(source);
}

function clearTailCache(source = null) {
  if (!source) {
    _tailStateCache.clear();
    _tailUsageBySource.clear();
    _tailStateCacheBytes = 0;
    return;
  }
  for (const filePath of _tailUsageBySource.get(source)?.files || []) deleteTailState(filePath);
}

// SV-2 — ended sessions must not hold their tail windows until the LRU cap
// rejects the next large live one. An entry whose file has not been written
// within maxAgeMs is stale for every source, so the file is re-statted (a
// cached mtime could predate a live append) and the entry dropped; a file
// that no longer exists is stale too. Returns the number of dropped entries.
function pruneTailStates(maxAgeMs) {
  const now = Date.now();
  let pruned = 0;
  for (const filePath of _tailStateCache.keys()) {
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {
      // Missing file: the session ended and its transcript was removed.
    }
    if (!mtimeMs || now - mtimeMs > maxAgeMs) {
      deleteTailState(filePath);
      pruned++;
    }
  }
  _parsedTailStats.prunedEntries = (_parsedTailStats.prunedEntries || 0) + pruned;
  return pruned;
}

// Under pressure, evict the LRU entry of the largest consumer of the
// constrained resource. A lone provider can borrow the entire budget.
function tailEvictionCandidate() {
  const byBytes = _tailStateCacheBytes > TAIL_STATE_CACHE_MAX_BYTES;
  let largest;
  let maximum = -1;
  for (const usage of _tailUsageBySource.values()) {
    const total = byBytes ? usage.bytes : usage.files.size;
    if (total > maximum) {
      largest = usage;
      maximum = total;
    }
  }
  return largest.files.values().next().value;
}

function cacheTailState(filePath, entry) {
  deleteTailState(filePath);
  entry.estimatedBytes = tailStateBytes(entry);
  if (entry.estimatedBytes > TAIL_STATE_CACHE_MAX_BYTES) return;
  const { source, estimatedBytes } = entry.jsonView;
  let usage = _tailUsageBySource.get(source);
  if (!usage) {
    usage = { files: new Set(), bytes: 0, projectionBytes: 0 };
    _tailUsageBySource.set(source, usage);
  }
  usage.files.add(filePath);
  usage.bytes += entry.estimatedBytes;
  usage.projectionBytes += estimatedBytes;
  _tailStateCache.set(filePath, entry);
  _tailStateCacheBytes += entry.estimatedBytes;
  while (_tailStateCache.size > TAIL_STATE_CACHE_MAX || _tailStateCacheBytes > TAIL_STATE_CACHE_MAX_BYTES) {
    deleteTailState(tailEvictionCandidate());
  }
}

function getTailCacheDiagnostics() {
  let projectionBytes = 0;
  for (const usage of _tailUsageBySource.values()) projectionBytes += usage.projectionBytes;
  return {
    entries: _tailStateCache.size,
    estimatedBytes: _tailStateCacheBytes,
    entryLimit: TAIL_STATE_CACHE_MAX,
    byteLimit: TAIL_STATE_CACHE_MAX_BYTES,
    parsed: {
      ..._parsedTailStats,
      projectionBytes,
    },
  };
}

// Per-source JSONL parse diagnostics, surfaced via /api/perf as jsonlDiagnostics.
// Sources are adapter provider ids; calls without a source land under 'unknown'.
const _jsonlDiagnostics = new Map();
const JSONL_DEBUG = process.env.CLAUDEVILLE_DEBUG_JSONL === '1';

function _jsonlStatsFor(source) {
  const key = source || 'unknown';
  let stats = _jsonlDiagnostics.get(key);
  if (!stats) {
    stats = { parsedLines: 0, skippedLines: 0, trailingPartials: 0, lastSkipped: null };
    _jsonlDiagnostics.set(key, stats);
  }
  return stats;
}

// Byte offset of lines[index] relative to the start of the read window the
// lines came from (tail reads do not start at byte 0 of the file).
function _windowByteOffset(lines, index) {
  let offset = 0;
  for (let i = 0; i < index; i++) {
    offset += Buffer.byteLength(lines[i], 'utf-8') + 1; // +1 for the newline
  }
  return offset;
}

function _recordSkippedLine(stats, source, file, lines, index) {
  stats.skippedLines += 1;
  const windowByteOffset = _windowByteOffset(lines, index);
  stats.lastSkipped = {
    file: file || null,
    windowByteOffset,
    lineBytes: Buffer.byteLength(lines[index], 'utf-8'),
    ts: Date.now(),
  };
  if (JSONL_DEBUG) {
    console.warn(
      `[jsonl] skipped malformed line (source=${source || 'unknown'} file=${file || 'n/a'} `
      + `windowByteOffset=${windowByteOffset} lineBytes=${stats.lastSkipped.lineBytes}): `
      + `${lines[index].slice(0, 120)}`,
    );
  }
}

function getJsonlDiagnostics() {
  const out = {};
  for (const [source, stats] of _jsonlDiagnostics) {
    out[source] = {
      parsedLines: stats.parsedLines,
      skippedLines: stats.skippedLines,
      trailingPartials: stats.trailingPartials,
      lastSkipped: stats.lastSkipped,
    };
  }
  return out;
}

function parseJsonLines(lines, { source, file, project, withByteOffsets } = {}) {
  const stats = _jsonlStatsFor(source);
  let lastContentIndex = lines.length - 1;
  while (lastContentIndex >= 0 && !lines[lastContentIndex].trim()) lastContentIndex -= 1;
  const results = [];
  let byteOffset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const offset = byteOffset;
    if (withByteOffsets) byteOffset += Buffer.byteLength(line, 'utf8') + 1;
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      const value = typeof project === 'function' ? project(parsed) : parsed;
      results.push(withByteOffsets ? { value, byteOffset: offset } : value);
      stats.parsedLines += 1;
    } catch {
      // Provider JSONL files can contain partial trailing writes. A malformed
      // final line is expected mid-write; count it separately from mid-window
      // skips, which indicate real silent data loss (see /api/perf).
      if (i === lastContentIndex) {
        stats.trailingPartials += 1;
      } else {
        _recordSkippedLine(stats, source, file, lines, i);
      }
    }
  }
  return results;
}

// JSON.parse produces trees. Avoid a Set and temporary entry arrays for
// every record. Extremely deep or cyclic projections can be returned to the
// caller but must never be admitted with an underestimated size.
function estimateParsedValueBytes(value, depth = 0) {
  if (typeof value === 'string') return 16 + value.length * 2;
  if (value == null || typeof value !== 'object') return 8;
  if (depth >= 100) return TAIL_STATE_CACHE_MAX_BYTES + 1;
  if (Array.isArray(value)) {
    let bytes = 32 + value.length * 8;
    for (let i = 0; i < value.length; i++) {
      bytes += estimateParsedValueBytes(value[i], depth + 1);
      if (bytes > TAIL_STATE_CACHE_MAX_BYTES) break;
    }
    return bytes;
  }
  let bytes = 48;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    bytes += 32 + key.length * 2 + estimateParsedValueBytes(value[key], depth + 1);
    if (bytes > TAIL_STATE_CACHE_MAX_BYTES) break;
  }
  return bytes;
}

// SV-1 — a JSON tail state keeps the parsed (or projected) record of each
// line in its window, never the raw line text: once parsed, the text is dead
// weight, and holding both made a 3.8 MB transcript cost 14.7 MB of budget.
// An append is folded structurally (the guard proves the prefix intact), so
// only appended lines are decoded, parsed and estimated, and the window's
// estimate is a running sum of per-record estimates. A malformed last line
// keeps its text until it can be judged as a mid-window skip.
function tailRecord(record, lineBytes) {
  record.lineBytes = lineBytes;
  record.bytes = 24
    + (record.valid ? estimateParsedValueBytes(record.value) : 0)
    + (record.line ? 16 + (record.line.length * 2) : 0);
  return record;
}

function noteSkippedTailLine(stats, source, file, line, windowByteOffset) {
  stats.skippedLines += 1;
  stats.lastSkipped = {
    file: file || null,
    windowByteOffset,
    lineBytes: Buffer.byteLength(line, 'utf-8'),
    ts: Date.now(),
  };
  if (JSONL_DEBUG) {
    console.warn(
      `[jsonl] skipped malformed line (source=${source || 'unknown'} file=${file || 'n/a'} `
      + `windowByteOffset=${windowByteOffset} lineBytes=${stats.lastSkipped.lineBytes}): `
      + `${line.slice(0, 120)}`,
    );
  }
}

function parseTailLine(line, lineBytes, { source, file, project, last, offset }) {
  if (!line.trim()) return tailRecord({ valid: false, value: null, classification: 'blank' }, lineBytes);
  const stats = _jsonlStatsFor(source);
  try {
    const parsed = JSON.parse(line);
    const value = typeof project === 'function' ? project(parsed) : parsed;
    stats.parsedLines += 1;
    _parsedTailStats.parsedLines += 1;
    if (typeof project === 'function') _parsedTailStats.projectedLines += 1;
    return tailRecord({ valid: true, value, classification: 'parsed' }, lineBytes);
  } catch {
    // A malformed last line is expected mid-write; anywhere else it is real
    // silent data loss (see /api/perf).
    if (last) {
      stats.trailingPartials += 1;
      return tailRecord({ valid: false, value: null, classification: 'trailing', line }, lineBytes);
    }
    noteSkippedTailLine(stats, source, file, line, offset);
    return tailRecord({ valid: false, value: null, classification: 'skipped' }, lineBytes);
  }
}

function splitTailBuffer(buffer) {
  const lines = [];
  const lineBytes = [];
  let start = 0;
  for (let index = buffer.indexOf(10); index !== -1; index = buffer.indexOf(10, start)) {
    lines.push(buffer.toString('utf-8', start, index));
    lineBytes.push(index - start);
    start = index + 1;
  }
  return { lines, lineBytes, pendingBuffer: Buffer.from(buffer.subarray(start)) };
}

// Fold complete lines (and the bytes after the last newline) onto `base`
// records, keeping the newest `capacity` complete lines. Lines that fall out
// of the window are never parsed, as with a plain tail read.
function buildJsonTailState(base, split, identity, ctx) {
  const { capacity, source, file, project } = ctx;
  const pendingText = split.pendingBuffer.length ? split.pendingBuffer.toString('utf-8') : '';
  const total = base.records.length + split.lines.length;
  const drop = Math.max(0, total - capacity);
  let baseDrop = Math.min(drop, base.records.length);
  const firstNew = drop - baseDrop;
  let recordBytes = base.recordBytes;
  let windowBytes = base.windowBytes;
  for (let index = 0; index < baseDrop; index++) {
    recordBytes -= base.records[index].bytes;
    windowBytes -= base.records[index].lineBytes + 1;
  }
  // An append may also narrow the byte window. Discard whole old lines,
  // just as a fresh backward read discards a split first line.
  let incoming = split.pendingBuffer.length;
  for (let i = firstNew; i < split.lines.length; i++) incoming += split.lineBytes[i] + 1;
  while (windowBytes + incoming > ctx.maxBytes && baseDrop < base.records.length) {
    const old = base.records[baseDrop++];
    recordBytes -= old.bytes;
    windowBytes -= old.lineBytes + 1;
  }
  const records = baseDrop ? base.records.slice(baseDrop) : base.records.slice();
  let lastNew = -1;
  if (!pendingText.trim()) {
    for (let index = split.lines.length - 1; index >= firstNew; index--) {
      if (split.lines[index].trim()) { lastNew = index; break; }
    }
  }
  for (let index = firstNew; index < split.lines.length; index++) {
    const line = split.lines[index];
    const reused = index === 0 && base.pendingText && line === base.pendingText ? base.pendingRecord : null;
    const record = reused || parseTailLine(line, split.lineBytes[index], {
      source, file, project, last: index === lastNew, offset: windowBytes,
    });
    records.push(record);
    recordBytes += record.bytes;
    windowBytes += record.lineBytes + 1;
  }
  // A malformed line is "trailing" only while it is the last line with
  // content; once newer content follows it, it is a mid-window skip.
  let lastContent = pendingText.trim() ? records.length : -1;
  for (let index = records.length - 1; lastContent < 0 && index >= 0; index--) {
    if (records[index].classification !== 'blank') lastContent = index;
  }
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (record.classification !== 'trailing' || index === lastContent) continue;
    let offset = 0;
    for (let prior = 0; prior < index; prior++) offset += records[prior].lineBytes + 1;
    noteSkippedTailLine(_jsonlStatsFor(source), source, file, record.line, offset);
    records[index] = tailRecord({ valid: false, value: null, classification: 'skipped' }, record.lineBytes);
    recordBytes += records[index].bytes - record.bytes;
  }
  const pendingRecord = pendingText
    ? parseTailLine(pendingText, split.pendingBuffer.length, { source, file, project, last: true, offset: windowBytes })
    : null;
  const estimatedBytes = 64 + (records.length * 8) + recordBytes + (pendingRecord ? pendingRecord.bytes : 0);
  return {
    ...identity,
    capacity,
    maxBytes: ctx.maxBytes,
    pendingBuffer: split.pendingBuffer,
    pendingText,
    pendingRecord,
    records,
    recordBytes,
    windowBytes,
    // Summary for diagnostics and `clearTailCache(source)`.
    jsonView: { source, projectionKey: ctx.projectionKey, estimatedBytes },
  };
}

const EMPTY_JSON_TAIL = Object.freeze({ records: [], recordBytes: 0, windowBytes: 0, pendingText: '', pendingRecord: null });

function readJsonTailState(filePath, options) {
  const count = Math.max(1, Number(options.count) || 1);
  const chunkBytes = options.tailChunkBytes ?? DEFAULT_TAIL_CHUNK_BYTES;
  const maxBytes = options.tailMaxBytes ?? DEFAULT_TAIL_BYTES;
  const source = options.source || 'unknown';
  const { project = _tailProjections.get(source) } = options;
  const projectionKey = typeof project === 'function' ? options.projectionKey || project : 'full';
  try {
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (error) {
      noteReadFailure(error, filePath);
      deleteTailState(filePath);
      return null;
    }
    if (stat.size === 0) {
      deleteTailState(filePath);
      return null;
    }
    const ctx = { source, file: filePath, project, projectionKey, capacity: count, maxBytes };
    const found = _tailStateCache.get(filePath);
    const cached = found?.jsonView.source === source
      && found.jsonView.projectionKey === projectionKey
      ? found
      : null;
    const covers = cached
      && cached.capacity >= count
      && (cached.records.length >= count || cached.maxBytes >= maxBytes);
    if (covers && cached.dev === stat.dev && cached.ino === (stat.ino || 0) && stat.size >= cached.size) {
      if (stat.size === cached.size && stat.mtimeMs === cached.mtimeMs && stat.ctimeMs === cached.ctimeMs) {
        // Unchanged: serve the parsed window without touching the file.
        _parsedTailStats.hits += 1;
        _parsedTailStats.reusedLines += cached.records.length;
        if (cached.maxBytes > maxBytes) {
          const split = { lines: [], lineBytes: [], pendingBuffer: cached.pendingBuffer };
          if (cached.pendingBuffer.length > maxBytes) {
            deleteTailState(filePath);
            return null;
          }
          const narrowed = buildJsonTailState(cached, split, cached, ctx);
          return retainJsonTailState(filePath, narrowed);
        }
        const files = _tailUsageBySource.get(source).files;
        files.delete(filePath);
        files.add(filePath);
        return cached;
      }
      const appendedBytes = stat.size - cached.size;
      const pendingBytes = cached.pendingBuffer.byteLength;
      if (appendedBytes > 0 && appendedBytes + pendingBytes <= maxBytes) {
        // Re-read the guard window just before the cached offset; a mismatch
        // means the prefix was rewritten in place, so take the full-read path.
        const guard = cached.guard;
        const window = readByteRangeText(filePath, cached.size - guard.length, guard.length + appendedBytes);
        _parsedTailStats.bytesRead += window.bytesRead;
        const prefixIntact = window.bytesRead >= guard.length
          && window.buffer.subarray(0, guard.length).equals(guard);
        if (prefixIntact && window.bytesRead > guard.length) {
          const appended = window.buffer.subarray(guard.length);
          // A smaller line view shares the larger append window. An explicit
          // byte-budget reduction still releases the larger allocation.
          if (cached.maxBytes === maxBytes) ctx.capacity = cached.capacity;
          const state = buildJsonTailState(cached, splitTailBuffer(Buffer.concat([cached.pendingBuffer, appended])), {
            size: cached.size + appended.length,
            mtimeMs: stat.mtimeMs,
            ctimeMs: stat.ctimeMs,
            dev: stat.dev,
            ino: cached.ino,
            guard: tailGuard(window.buffer),
          }, ctx);
          _parsedTailStats.misses += 1;
          _parsedTailStats.parsePasses += 1;
          _parsedTailStats.reusedLines += Math.min(cached.records.length, state.records.length);
          return retainJsonTailState(filePath, state);
        }
      }
    }

    // Full tail read: first sight, shrink/rotation, rewrite, or oversized append.
    const { stat: readStat, buffer } = readTailRaw(filePath, count, chunkBytes, maxBytes);
    if (!buffer.length) {
      deleteTailState(filePath);
      return null;
    }
    const state = buildJsonTailState(EMPTY_JSON_TAIL, splitTailBuffer(buffer), {
      size: readStat.size,
      mtimeMs: readStat.mtimeMs,
      ctimeMs: readStat.ctimeMs,
      dev: readStat.dev,
      ino: readStat.ino || 0,
      guard: tailGuard(buffer),
    }, ctx);
    _parsedTailStats.misses += 1;
    _parsedTailStats.parsePasses += 1;
    return retainJsonTailState(filePath, state);
  } catch (error) {
    noteReadFailure(error, filePath);
    return null;
  }
}

function retainJsonTailState(filePath, state) {
  cacheTailState(filePath, state);
  if (_tailStateCache.get(filePath) !== state) {
    _parsedTailStats.rejectedEntries += 1;
    _parsedTailStats.rejectedBytes += state.estimatedBytes || 0;
  }
  return state;
}

// The newest `count` lines of a JSON tail, with blank edges trimmed.
function jsonTailWindow(state, count) {
  const all = state.pendingRecord ? state.records.concat(state.pendingRecord) : state.records;
  let start = 0;
  let end = all.length;
  while (start < end && all[start].classification === 'blank') start += 1;
  while (end > start && all[end - 1].classification === 'blank') end -= 1;
  return all.slice(Math.max(start, end - count), end);
}

function jsonRecordWindow(records, count) {
  const start = Math.max(0, records.length - count);
  const results = [];
  for (let index = start; index < records.length; index++) {
    const record = records[index];
    if (record?.valid) results.push(record.value);
  }
  return results;
}

function jsonRecordWindows(records, counts) {
  const windows = new Map();
  for (const count of counts) windows.set(count, jsonRecordWindow(records, count));
  return windows;
}

function readJsonLines(filePath, options = {}) {
  if (options.from === 'start') {
    const { count = 50, headMaxBytes = DEFAULT_HEAD_BYTES } = options;
    const lines = readHeadLines(filePath, count, { maxBytes: headMaxBytes });
    return parseJsonLines(lines, {
      source: options.source,
      file: filePath,
      project: options.project,
      withByteOffsets: options.withByteOffsets,
    });
  }

  const windowCounts = options._windowCounts || null;
  const count = Math.max(1, Number(options.count ?? 50) || 1);
  const state = readJsonTailState(filePath, { ...options, count });
  if (!state) {
    return windowCounts
      ? new Map(windowCounts.map(windowCount => [windowCount, []]))
      : [];
  }
  const requestedRecords = jsonTailWindow(state, count);
  if (windowCounts) return jsonRecordWindows(requestedRecords, windowCounts);
  if (options.withByteOffsets && requestedRecords.length) {
    let byteOffset = state.size - state.windowBytes - state.pendingBuffer.length;
    for (const record of state.records) {
      if (record === requestedRecords[0]) break;
      byteOffset += record.lineBytes + 1;
    }
    const results = [];
    for (const record of requestedRecords) {
      if (record.valid) results.push({ value: record.value, byteOffset });
      byteOffset += record.lineBytes + 1;
    }
    return results;
  }
  return jsonRecordWindow(requestedRecords, requestedRecords.length);
}

/**
 * Parse one largest tail and expose exact smaller line windows from the same
 * snapshot. Invalid and trailing records retain their line positions, so a
 * 50-line view has the same semantics as an independent 50-line tail read.
 */
function readJsonLineWindows(filePath, counts, options = {}) {
  const normalizedCounts = Array.from(new Set(
    (Array.isArray(counts) ? counts : [counts])
      .map(count => Math.max(1, Number(count) || 1)),
  ));
  if (!normalizedCounts.length) return new Map();
  return readJsonLines(filePath, {
    ...options,
    from: 'end',
    count: Math.max(...normalizedCounts),
    _windowCounts: normalizedCounts,
  });
}

function statCacheKey(filePath, stat) {
  return `${filePath}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino || 0}`;
}

function fileSignature(filePath) {
  try {
    return statCacheKey(filePath, fs.statSync(filePath));
  } catch {
    return 'missing';
  }
}

function trimCache(cache, maxSize) {
  while (cache.size > maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function normalizeCacheTokenValue(rawValue) {
  try {
    const value = Number(rawValue);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function normalizeCacheTokenField(usage, fieldMap) {
  const fields = Array.isArray(fieldMap)
    ? fieldMap
    : fieldMap == null ? [] : [fieldMap];

  for (const field of fields) {
    const rawValue = typeof field === 'function' ? field(usage) : usage?.[field];
    const value = normalizeCacheTokenValue(rawValue);
    if (value !== null) return value;
  }
  return 0;
}

/**
 * Resolve provider-specific cache fields into the frontend contract.
 *
 * Each field-map value may be one field name, an ordered list of aliases, or
 * a provider-local selector function when alias precedence is not a simple
 * first-valid-number lookup. Provider parsing and error boundaries stay in
 * the adapter that owns the source format.
 */
function normalizeCacheTokens(usage, providerFieldMap = {}) {
  return {
    cacheRead: normalizeCacheTokenField(usage, providerFieldMap?.cacheRead),
    cacheCreate: normalizeCacheTokenField(usage, providerFieldMap?.cacheCreate),
  };
}

function truncateText(value, maxLength, { compactWhitespace = false, ellipsis = false, falseyAsEmpty = false } = {}) {
  let text = falseyAsEmpty ? String(value || '') : String(value);
  if (compactWhitespace) text = text.replace(/\s+/g, ' ').trim();
  if (!ellipsis) return text.substring(0, maxLength);
  return text.length > maxLength ? `${text.slice(0, Math.max(1, maxLength - 3))}...` : text;
}

function resolveToolField(input, field) {
  if (!input || typeof input !== 'object') return undefined;
  if (field === 'targets' && Array.isArray(input.targets)) return input.targets.join(',');
  return input[field];
}

function basenameForSummary(value) {
  return String(value).split('/').pop();
}

function fallbackSummary(input, mode, options) {
  if (mode === 'json') return truncateText(JSON.stringify(input), options.maxLength, options);
  if (mode === 'string') return truncateText(input, options.maxLength, options);
  if (mode === 'empty') return '';
  return options.missingValue;
}

function summarizeToolInput(input, options = {}) {
  const resolved = {
    maxLength: 60,
    fields: DEFAULT_TOOL_FIELDS,
    basenameFields: ['file_path'],
    parseJsonStrings: false,
    missingValue: null,
    stringFallback: 'string',
    objectFallback: 'none',
    emptyObjectValue: undefined,
    requireTruthyField: true,
    compactWhitespace: false,
    ellipsis: false,
    ...options,
  };

  if (!input) return resolved.missingValue;

  let value = input;
  if (typeof input === 'string') {
    if (!resolved.parseJsonStrings) {
      return fallbackSummary(input, resolved.stringFallback, resolved);
    }
    try {
      value = JSON.parse(input);
    } catch {
      return fallbackSummary(input, resolved.stringFallback, resolved);
    }
  }

  if (!value || typeof value !== 'object') return resolved.missingValue;

  if (
    resolved.emptyObjectValue !== undefined
    && !Array.isArray(value)
    && Object.keys(value).length === 0
  ) {
    return resolved.emptyObjectValue;
  }

  const basenameFields = new Set(resolved.basenameFields || []);
  for (const field of resolved.fields || DEFAULT_TOOL_FIELDS) {
    let fieldValue = resolveToolField(value, field);
    const hasValue = resolved.requireTruthyField ? Boolean(fieldValue) : fieldValue != null;
    if (!hasValue) continue;
    if (basenameFields.has(field)) fieldValue = basenameForSummary(fieldValue);
    if (SHELL_COMMAND_FIELDS.has(field)) fieldValue = stripShellLocationPrefix(fieldValue);
    return truncateText(fieldValue, resolved.maxLength, resolved);
  }

  return fallbackSummary(value, resolved.objectFallback, resolved);
}

// Summarize one character past the cap to distinguish an exact fit from a
// clipped command. Two clipped commands can share the same visible prefix.
function toolHistoryDetail(summary) {
  return summary.length > 80
    ? { detail: summary.slice(0, 80), detailTruncated: true }
    : { detail: summary };
}

function createDetailResponse({
  provider,
  sessionId,
  project,
  toolHistory = [],
  messages = [],
  tokenUsage = null,
  gitEvents,
  agentName,
  ...extra
} = {}) {
  const detail = {
    ...extra,
    toolHistory: Array.isArray(toolHistory) ? toolHistory : [],
    messages: Array.isArray(messages) ? messages : [],
    tokenUsage,
  };
  if (provider !== undefined) detail.provider = provider;
  if (sessionId !== undefined) detail.sessionId = sessionId;
  if (project !== undefined) detail.project = project;
  if (gitEvents !== undefined) detail.gitEvents = Array.isArray(gitEvents) ? gitEvents : [];
  if (agentName !== undefined) detail.agentName = agentName;
  return detail;
}

// The deepseek-cc-mcp and glm-cc-mcp servers' own rule (jobs.ts `pidAlive`):
// a job without an end record runs only while its server does, and a pid is
// that server only when its Linux start time (field 22 of /proc/<pid>/stat)
// still matches.
function readLinuxProcess(pid) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (!/^\d+$/.test(fields[19])) return null;
    return { start: fields[19], parentPid: Number(fields[1]), dead: ['Z', 'X'].includes(fields[0]) };
  } catch (error) {
    return error.code === 'ENOENT' && fs.existsSync('/proc/self/stat') ? { dead: true } : null;
  }
}

const _mcpOwners = new Map();
function mcpJobOwnerAlive(job) {
  if (!Number.isInteger(job.ownerPid) || job.ownerPid <= 0) return false;
  const now = Date.now();
  const cached = _mcpOwners.get(job.ownerPid);
  if (cached && cached.start === job.ownerStart && now >= cached.at && now - cached.at < 2000) return cached.alive;
  const alive = checkMcpOwner(job);
  _mcpOwners.set(job.ownerPid, { at: now, start: job.ownerStart, alive });
  trimCache(_mcpOwners, 512);
  return alive;
}

function checkMcpOwner(job) {
  try {
    process.kill(job.ownerPid, 0);
  } catch {
    // ESRCH: gone. EPERM: another user's process, so not the server.
    return false;
  }
  if (!job.ownerStart) return true;
  const start = readLinuxProcess(job.ownerPid)?.start ?? null;
  return start === null || start === job.ownerStart;
}

// Check the entire path before trusting a cached identity or opening a file.
function stateFileStat(file) {
  try {
    if (fs.realpathSync(file) !== file) return null;
    const stat = fs.lstatSync(file);
    return stat.isFile() ? stat : null;
  } catch (error) {
    noteReadFailure(error, file);
    return null;
  }
}

function sameStateVersion(before, after) {
  return after != null && after.dev === before.dev && after.ino === before.ino
    && after.size === before.size && after.mtimeMs === before.mtimeMs && after.ctimeMs === before.ctimeMs;
}

function readStateRange(file, stat, offset, length) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || !sameStateVersion(stat, opened) || fs.realpathSync(file) !== file) return null;
    const bytes = Buffer.allocUnsafe(length);
    if (fs.readSync(fd, bytes, 0, length, offset) !== length || !sameStateVersion(stat, stateFileStat(file))) return null;
    return bytes;
  } catch (error) {
    noteReadFailure(error, file);
    return null;
  }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function readStateWindow(file, stat, limit, mode = 'whole') {
  if (!stat || (mode === 'whole' && stat.size > limit)) return null;
  const length = Math.min(stat.size, limit);
  const offset = mode === 'tail' ? stat.size - length : 0;
  const bytes = readStateRange(file, stat, offset, length);
  if (!bytes) return null;
  const text = bytes.toString('utf8');
  if (!offset) return text;
  const newline = text.indexOf('\n');
  return newline < 0 ? '' : text.slice(newline + 1);
}

function mcpProcessParent(job, leads, readProcess = readLinuxProcess) {
  if (!leads.size || !job.ownerStart || !Number.isSafeInteger(job.ownerPid)) return null;
  let pid = job.ownerPid;
  for (let depth = 0; pid > 0 && depth < 32; depth++) {
    const proc = readProcess(pid);
    if (!proc?.start || proc.dead || (depth === 0 && proc.start !== job.ownerStart)) break;
    const lead = leads.get(`${pid}:${proc.start}`);
    if (lead) return lead;
    pid = proc.parentPid;
  }
  return null;
}

function recentMcpJobs(jobs) {
  return jobs.slice(-3).reverse().map(job => ({
    kind: job.kind ?? null,
    model: job.model,
    effort: job.effort,
    startedAt: job.startedAt,
    endedAt: job.endedAt ?? job.finishedAt ?? null,
    status: job.status || null,
    durationMs: job.durationMs ?? null,
  }));
}

function isPathInside(childPath, rootPath) {
  const relative = path.relative(rootPath, childPath);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

// Resolve a candidate file only if it stays within rootPath after symlink
// resolution. Guards the client-supplied sessionId/agentId in session-detail
// paths against traversal (e.g. '../../../../etc/foo').
function safeExistingFile(candidatePath, rootPath) {
  try {
    if (!fs.existsSync(candidatePath)) return null;
    const rootReal = fs.realpathSync(rootPath);
    const fileReal = fs.realpathSync(candidatePath);
    return isPathInside(fileReal, rootReal) ? fileReal : null;
  } catch {
    return null;
  }
}

function mtimeOf(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

function finiteOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function safeJsonParse(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function hobotnicaHomeDir() {
  const configured = typeof process.env.HOBOTNICA_HOME === 'string'
    ? process.env.HOBOTNICA_HOME.trim()
    : '';
  return configured || path.join(os.homedir(), '.local', 'share', 'hobotnica');
}

let _nodeSqlite;
function loadNodeSqlite() {
  if (_nodeSqlite === undefined) {
    try {
      _nodeSqlite = require('node:sqlite');
    } catch {
      _nodeSqlite = null;
    }
  }
  return _nodeSqlite;
}

function parseEpochMsScalingSeconds(value) {
  if (value == null) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseEpochMsRaw(value) {
  if (value == null) return 0;
  if (Number.isFinite(Number(value))) return Number(value);
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

const T3_PARENT_PREFIXES = Object.freeze({
  claudeAgent: '',
  antigravity: 'antigravity-',
  codex: 'codex-',
  acpRegistry_glm_agent: 'zai-',
});

const SESSION_ID_PREFIXES = Object.freeze({
  antigravity: T3_PARENT_PREFIXES.antigravity,
  codex: T3_PARENT_PREFIXES.codex,
  zai: T3_PARENT_PREFIXES.acpRegistry_glm_agent,
  deepseek: 'deepseek-',
  grok: 'grok-',
  kimi: 'kimi-',
  omp: 'omp-',
});

function stripSessionIdPrefix(sessionId, provider) {
  const value = String(sessionId || '');
  const prefix = SESSION_ID_PREFIXES[provider];
  return prefix && value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

function createJsonlReader(defaults, projectionFor = null) {
  return (filePath, { from = 'end', count = defaults.count } = {}) => readJsonLines(filePath, {
    ...defaults,
    from,
    count,
    ...projectionFor?.(from),
  });
}

// Missing files are valid writes. Realpath the nearest existing ancestor so
// symlinked worktrees and new files use the same working-set key.
function realpathWithMissingTail(absolute, native) {
  const missing = [];
  let cursor = absolute;
  while (true) {
    const parent = path.dirname(cursor);
    if (native && fs.existsSync(cursor)) {
      try {
        const resolved = fs.realpathSync.native ? fs.realpathSync.native(cursor) : fs.realpathSync(cursor);
        return path.resolve(resolved, ...missing);
      } catch {
        return absolute;
      }
    }
    if (parent === cursor) return absolute;
    if (!native) {
      try { return path.join(fs.realpathSync(cursor), ...missing); } catch { /* try the parent */ }
    }
    missing.unshift(path.basename(cursor));
    cursor = parent;
  }
}

function slashPath(value) {
  return value.split(path.sep).join('/');
}

function canonicalAcpPath(rawPath, project, {
  pushed = false, relativeWithoutProject = true, readSelector = false, allowProjectRoot = false,
} = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  if (pushed && /[\u0000\r\n]/.test(rawPath)) return null;
  const cleaned = rawPath.trim().replace(pushed ? /^file:\/\//i : /^file:\/\//, '');
  if (pushed) project = typeof project === 'string' ? project.trim() : null;
  const absolute = path.isAbsolute(cleaned);
  let resolved = absolute ? path.normalize(cleaned)
    : (project && !pushed ? path.resolve(project, cleaned) : cleaned);
  if (project && (absolute || !pushed)) {
    const base = path.resolve(project);
    if (resolved === base) return allowProjectRoot && readSelector ? '.' : null;
    if (resolved.startsWith(base + path.sep)) resolved = slashPath(resolved.slice(base.length + 1));
  }
  if (pushed) {
    const normalized = absolute ? slashPath(resolved) : resolved.replace(/\\/g, '/');
    return normalized.trim().slice(0, 240) || null;
  }
  return absolute || project || relativeWithoutProject ? resolved : null;
}

function canonicalizeWorkingSetPath(rawPath, {
  project = null,
  cwd = null,
  filesystem = null,
  home = null,
  ompSelectors = false,
  readSelector = false,
  ...lexicalOptions
} = {}) {
  if (!filesystem) return canonicalAcpPath(rawPath, project, { ...lexicalOptions, readSelector });
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;

  const native = filesystem === 'native';
  let filePath = rawPath;
  if (ompSelectors) {
    if (filePath.includes('\0')) return null;
    filePath = filePath.trim().slice(0, 4096);
    if (readSelector) filePath = filePath.replace(/:(?:raw|img|conflicts|\d+(?:[-+]\d*)?|-\d+)(?:,\d+(?:-\d+)?)?(?=:|$)/g, '');
    if (!filePath || /[:?*;]/.test(filePath)) return null;
    if (filePath.startsWith('~/')) filePath = path.join(home, filePath.slice(2));
  } else if (native) {
    if (filePath.includes('\0')) return null;
    if (typeof project !== 'string' || !project.trim()) project = null;
    if (typeof cwd !== 'string' || !cwd.trim()) cwd = null;
  }

  const absolute = path.resolve(cwd || project || process.cwd(), filePath);
  if (ompSelectors) {
    try { if (fs.statSync(absolute).isDirectory()) return null; } catch { /* missing files are valid writes */ }
  }
  const canonical = realpathWithMissingTail(absolute, native);
  for (const [basePath, prefix] of [[project, ''], [home, native ? '' : '~/']]) {
    if (!basePath) continue;
    let base = path.resolve(basePath);
    if (native) base = realpathWithMissingTail(base, true);
    else {
      try { base = fs.realpathSync(base); } catch { /* keep the resolved path */ }
    }
    if (!isPathInside(canonical, base)) continue;
    const relative = path.relative(base, canonical);
    if (relative) return prefix + (native ? relative : slashPath(relative));
    if (ompSelectors) continue;
    if (native) return '.';
    return prefix ? '~' : path.basename(canonical);
  }
  return native ? canonical : slashPath(canonical);
}

function* reverseWorkingSet(items) {
  for (let i = items.length - 1; i >= 0; i--) yield items[i];
}

function buildWorkingSet(items, { newestFirst = false, defaultAt, ...pathOptions } = {}) {
  const result = [];
  const seen = new Set();
  for (const item of newestFirst ? items : reverseWorkingSet(items)) {
    const canonical = canonicalizeWorkingSetPath(item.path, {
      ...pathOptions,
      cwd: item.cwd ?? pathOptions.cwd,
      readSelector: item.readSelector,
    });
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    const at = defaultAt === undefined ? item.at : item.at || defaultAt;
    result.push({ path: canonical, op: item.op, at, source: 'transcript' });
    if (result.length === 16) break;
  }
  return result;
}

module.exports = {
  buildWorkingSet,
  canonicalizeWorkingSetPath,
  createJsonlReader,
  DEFAULT_TOOL_FIELDS,
  finiteOrNull,
  hobotnicaHomeDir,
  isPathInside,
  loadNodeSqlite,
  mtimeOf,
  parseEpochMsRaw,
  parseEpochMsScalingSeconds,
  safeExistingFile,
  safeJsonParse,
  SESSION_ID_PREFIXES,
  stripSessionIdPrefix,
  T3_PARENT_PREFIXES,
  observeReads,
  readFailures,
  TORN_JSON,
  sessionFileReadFailed,
  sessionFromFiles,
  sessionReadPaths,
  mcpJobOwnerAlive,
  mcpProcessParent,
  readLinuxProcess,
  readStateRange,
  readStateWindow,
  sameStateVersion,
  stateFileStat,
  recentMcpJobs,
  noteReadFailure,
  clearTailCache,
  deleteTailState,
  createDetailResponse,
  fileSignature,
  getJsonlDiagnostics,
  getTailCacheDiagnostics,
  normalizeCacheTokens,
  parseJsonLines,
  pruneTailStates,
  readHeadText,
  readJsonLineWindows,
  registerTailProjection,
  readJsonLines,
  shellLocationOf,
  statCacheKey,
  stripShellLocationPrefix,
  summarizeToolInput,
  toolHistoryDetail,
  readByteRangeText,
  tailGuard,
  trimCache,
};
