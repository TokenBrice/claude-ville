// Shared zero-dependency file cursor and bounded-read helpers for adapters:
// - `readTranscriptUsage`: incremental append-only usage scanner with byte guard
// - `readVerifiedFile`: non-blocking `O_RDONLY|O_NONBLOCK|O_NOFOLLOW` verified reader
// - `guardMatches` / `readGuardAt`: trailing-byte content-guard checks
// - `scanReverseLines`: single-pass raw-byte backward line scanner (UTF-8 safe)

const fs = require('fs');
const {
  isPathInside,
  noteReadFailure,
  readByteRangeText,
  tailGuard,
  trimCache,
} = require('../shared');

const DEFAULT_USAGE_SCAN_BYTES = 8 * 1024 * 1024;
const DEFAULT_GUARD_BYTES = 256;
const DEFAULT_REVERSE_CHUNK_BYTES = 64 * 1024;
const DEFAULT_REVERSE_MAX_BYTES = 256 * 1024;

const O_RDONLY_NONBLOCK_NOFOLLOW = fs.constants.O_RDONLY
  | (fs.constants.O_NONBLOCK || 0)
  | (fs.constants.O_NOFOLLOW || 0);

function readSyncNonblocking(fd, buffer, offset, length, position) {
  try {
    return fs.readSync(fd, buffer, offset, length, position);
  } catch (error) {
    if (error?.code === 'EAGAIN') return 0;
    throw error;
  }
}

/**
 * Read up to `guardBytes` ending at `endOffset` from an open file descriptor.
 * Returns a Buffer (empty when `endOffset <= 0`), or `null` on a short read.
 */
function readGuardAt(fd, endOffset, guardBytes = DEFAULT_GUARD_BYTES) {
  if (!Number.isFinite(endOffset) || endOffset <= 0) return Buffer.alloc(0);
  const length = Math.min(endOffset, guardBytes);
  const start = endOffset - length;
  const buffer = Buffer.allocUnsafe(length);
  const bytesRead = readSyncNonblocking(fd, buffer, 0, length, start);
  if (bytesRead !== length) return null;
  return buffer;
}

/**
 * Verify that the bytes ending at `endOffset` in `fd` (or the prefix of a
 * Buffer read starting at `offset - expectedGuard.length`) match `expectedGuard`.
 */
function guardMatches(fdOrBuffer, endOffsetOrGuard, maybeExpectedGuard) {
  if (Buffer.isBuffer(fdOrBuffer)) {
    const expected = endOffsetOrGuard;
    if (!Buffer.isBuffer(expected) || expected.length === 0) return true;
    return fdOrBuffer.length >= expected.length
      && fdOrBuffer.subarray(0, expected.length).equals(expected);
  }
  const fd = fdOrBuffer;
  const endOffset = endOffsetOrGuard;
  const expected = maybeExpectedGuard;
  if (!Buffer.isBuffer(expected) || expected.length === 0) return true;
  if (!Number.isFinite(endOffset) || endOffset < expected.length) return false;
  const actual = readGuardAt(fd, endOffset, expected.length);
  return actual !== null && actual.equals(expected);
}

/**
 * Open and read a regular file with `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`,
 * closing the file descriptor in `finally`. When `rootDir` is provided,
 * canonicalizes `rootDir` once (tolerating symlinked `$HOME`) while verifying
 * that `filePath` resolves inside `rootDir` and matches the opened inode.
 *
 * Returns `{ buffer, stat, bytesRead, complete }` or `null` when missing,
 * non-regular, outside `rootDir`, oversized (`stat.size > maxBytes` when
 * `length` is omitted), or unreadable.
 */
function readVerifiedFile(filePath, {
  rootDir = null,
  maxBytes = Infinity,
  offset = 0,
  length = null,
  reportFailure = true,
} = {}) {
  let fd;
  try {
    if (rootDir) {
      const rootReal = fs.realpathSync(rootDir);
      const fileReal = fs.realpathSync(filePath);
      if (!isPathInside(fileReal, rootReal)) return null;
    }
    fd = fs.openSync(filePath, O_RDONLY_NONBLOCK_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (rootDir) {
      const lstat = fs.lstatSync(filePath);
      if (lstat.dev !== stat.dev || lstat.ino !== stat.ino) return null;
    }
    const start = Math.max(0, Math.min(Number(offset) || 0, stat.size));
    const available = Math.max(0, stat.size - start);
    if (length == null && available > maxBytes) return null;
    const targetLength = length == null
      ? available
      : Math.max(0, Math.min(Number(length) || 0, available, maxBytes));
    const buffer = Buffer.allocUnsafe(targetLength);
    let totalRead = 0;
    while (totalRead < targetLength) {
      const n = readSyncNonblocking(fd, buffer, totalRead, targetLength - totalRead, start + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    const sliced = totalRead === targetLength ? buffer : buffer.subarray(0, totalRead);
    return {
      buffer: sliced,
      stat,
      bytesRead: totalRead,
      complete: totalRead === targetLength && start + totalRead >= stat.size,
    };
  } catch (error) {
    if (reportFailure && error?.code !== 'ELOOP') noteReadFailure(error, filePath);
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Incremental append-only transcript usage scanner with a trailing byte guard.
 * A replaced, truncated, or rewritten file restarts cleanly from byte 0.
 * While behind EOF, returns the last complete usage snapshot (or `null` until
 * the first complete pass) so partial sums never look like new spend.
 */
function readTranscriptUsage(cache, transcriptPath, stat, initial, addLine, limit, {
  scanBytes = DEFAULT_USAGE_SCAN_BYTES,
  clone = sum => ({ ...sum }),
} = {}) {
  const fresh = () => ({ dev: stat.dev, ino: stat.ino, offset: 0, guard: Buffer.alloc(0), sum: initial(), usage: null });
  let bytesRead = 0;
  const read = ({ offset, guard }) => {
    const { buffer } = readByteRangeText(
      transcriptPath,
      offset - guard.length,
      Math.min(stat.size - offset, scanBytes) + guard.length,
    );
    bytesRead += buffer.length;
    return buffer;
  };
  let state = cache.get(transcriptPath);
  const key = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
  if (state?.key === key) return { usage: state.usage, complete: true, bytesRead };
  if (state?.dev !== stat.dev || state.ino !== stat.ino || stat.size < state.offset
    || (state.key && stat.size <= state.size)) state = fresh();
  let complete = false;
  try {
    let bytes = read(state);
    if (!guardMatches(bytes, state.guard)) {
      state = fresh();
      bytes = read(state);
    }
    const from = state.guard.length;
    complete = state.offset + bytes.length - from >= stat.size;
    // Without a newline in the whole window, skip it: no step is that long.
    const newline = bytes.lastIndexOf(10) + 1;
    const end = newline > from ? newline : complete ? from : bytes.length;
    for (const line of bytes.toString('utf8', from, end).split('\n')) addLine(state.sum, line);
    state.offset += end - from;
    state.guard = tailGuard(bytes.subarray(0, end));
    if (complete) {
      state.key = key;
      state.size = stat.size;
      state.usage = clone(state.sum);
      // A last line still without its newline counts in the view, but is read again next poll.
      addLine(state.usage, bytes.toString('utf8', end));
    }
  } catch (error) {
    noteReadFailure(error, transcriptPath);
  }
  cache.delete(transcriptPath);
  cache.set(transcriptPath, state);
  trimCache(cache, limit);
  return { usage: state.usage, complete, bytesRead };
}

function joinReversedCarryLine(headSlice, carryParts) {
  if (carryParts.length === 0) return headSlice;
  const parts = [headSlice];
  for (let i = carryParts.length - 1; i >= 0; i--) parts.push(carryParts[i]);
  return Buffer.concat(parts);
}

/**
 * Single-pass raw-byte backward line scanner. Because 0x0A (`\n`) never appears
 * inside a multi-byte UTF-8 sequence, carrying raw slices across chunk
 * boundaries preserves split UTF-8 characters without O(N^2) re-decoding.
 *
 * `onLine(lineBuffer, { byteStart, byteEnd })` is invoked from newest line to
 * oldest; returning truthy stops the scan early.
 */
function scanReverseLines(fdOrPath, options, onLine) {
  if (typeof options === 'function') {
    onLine = options;
    options = {};
  }
  const {
    endOffset = null,
    maxBytes = DEFAULT_REVERSE_MAX_BYTES,
    chunkBytes = DEFAULT_REVERSE_CHUNK_BYTES,
    skipTrailingPartial = true,
    reportFailure = true,
  } = options || {};

  let fd = typeof fdOrPath === 'number' ? fdOrPath : undefined;
  const ownsFd = fd === undefined;
  let stat = null;
  let bytesScanned = 0;
  let scannedTo = 0;
  let stopped = false;
  let shortRead = false;
  let truncated = false;

  try {
    if (ownsFd) {
      fd = fs.openSync(fdOrPath, O_RDONLY_NONBLOCK_NOFOLLOW);
    }
    stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { bytesScanned: 0, scannedTo: 0, complete: false, truncated: false, shortRead: false, stat };
    }
    let position = endOffset == null ? stat.size : Math.max(0, Math.min(Number(endOffset) || 0, stat.size));
    let seenNewline = !skipTrailingPartial;
    if (!skipTrailingPartial) scannedTo = position;
    const carryParts = [];
    let carryLength = 0;
    let carryEnd = position;

    const emitLine = (lineBuf, byteStart, byteEnd) => {
      if (onLine && onLine(lineBuf, { byteStart, byteEnd })) {
        stopped = true;
        return true;
      }
      return false;
    };

    while (position > 0 && bytesScanned < maxBytes && !stopped) {
      const bytesToRead = Math.min(chunkBytes, position, maxBytes - bytesScanned);
      position -= bytesToRead;
      const buffer = Buffer.allocUnsafe(bytesToRead);
      const bytesRead = readSyncNonblocking(fd, buffer, 0, bytesToRead, position);
      if (bytesRead !== bytesToRead) {
        shortRead = true;
        if (reportFailure && typeof fdOrPath === 'string') {
          noteReadFailure(Object.assign(new Error('Short read during reverse scan'), { code: 'SHORT_READ' }), fdOrPath);
        }
        return { bytesScanned, scannedTo, complete: false, truncated: false, shortRead: true, stat };
      }
      bytesScanned += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      let end = bytesRead;

      if (!seenNewline) {
        const lastNl = chunk.lastIndexOf(10, end - 1);
        if (lastNl < 0) continue;
        seenNewline = true;
        scannedTo = position + lastNl + 1;
        end = lastNl;
        carryEnd = position + lastNl;
      }

      while (end > 0) {
        const nl = chunk.lastIndexOf(10, end - 1);
        if (nl >= 0) {
          const lineBuf = joinReversedCarryLine(chunk.subarray(nl + 1, end), carryParts);
          const byteStart = position + nl + 1;
          const byteEnd = carryParts.length ? carryEnd : position + end;
          carryParts.length = 0;
          carryLength = 0;
          if (emitLine(lineBuf, byteStart, byteEnd)) break;
          end = nl;
          carryEnd = position + nl;
        } else {
          if (position === 0) {
            const lineBuf = joinReversedCarryLine(chunk.subarray(0, end), carryParts);
            const byteEnd = carryParts.length ? carryEnd : end;
            carryParts.length = 0;
            carryLength = 0;
            emitLine(lineBuf, 0, byteEnd);
          } else {
            if (carryParts.length === 0) carryEnd = position + end;
            carryParts.push(Buffer.from(chunk.subarray(0, end)));
            carryLength += end;
          }
          break;
        }
      }
    }

    if (!stopped && position > 0 && bytesScanned >= maxBytes) {
      truncated = true;
    }
    return {
      bytesScanned,
      scannedTo,
      complete: !shortRead && (stopped || position === 0),
      truncated,
      shortRead: false,
      stat,
      ...(carryLength > 0 && truncated ? { droppedPartialBytes: carryLength } : {}),
    };
  } catch (error) {
    if (reportFailure && typeof fdOrPath === 'string' && error?.code !== 'ELOOP') {
      noteReadFailure(error, fdOrPath);
    }
    return { bytesScanned, scannedTo, complete: false, truncated: false, shortRead: false, stat };
  } finally {
    if (ownsFd && fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

module.exports = {
  DEFAULT_GUARD_BYTES,
  DEFAULT_REVERSE_CHUNK_BYTES,
  DEFAULT_REVERSE_MAX_BYTES,
  DEFAULT_USAGE_SCAN_BYTES,
  O_RDONLY_NONBLOCK_NOFOLLOW,
  guardMatches,
  readGuardAt,
  readTranscriptUsage,
  readVerifiedFile,
  scanReverseLines,
};
