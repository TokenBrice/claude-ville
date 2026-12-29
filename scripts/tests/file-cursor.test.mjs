import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { makeOwnedTempDir } from './support/tmp.mjs';

const require = createRequire(import.meta.url);
const {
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
} = require('../../claudeville/adapters/lib/fileCursor.js');

test('fileCursor exports expected constants and non-blocking nofollow flags', () => {
  assert.equal(DEFAULT_USAGE_SCAN_BYTES, 8 * 1024 * 1024);
  assert.equal(DEFAULT_GUARD_BYTES, 256);
  assert.equal(DEFAULT_REVERSE_CHUNK_BYTES, 64 * 1024);
  assert.equal(DEFAULT_REVERSE_MAX_BYTES, 256 * 1024);
  assert.equal(typeof O_RDONLY_NONBLOCK_NOFOLLOW, 'number');
  if (fs.constants.O_NONBLOCK) assert.ok((O_RDONLY_NONBLOCK_NOFOLLOW & fs.constants.O_NONBLOCK) !== 0);
  if (fs.constants.O_NOFOLLOW) assert.ok((O_RDONLY_NONBLOCK_NOFOLLOW & fs.constants.O_NOFOLLOW) !== 0);
});

test('readTranscriptUsage scans incrementally, handles torn trailing lines, rewrites, and multi-chunk windows', (t) => {
  const dir = makeOwnedTempDir(t, 'cv-file-cursor-usage-');
  const file = path.join(dir, 'transcript.jsonl');
  const cache = new Map();
  const initial = () => ({ tokens: 0, lines: 0 });
  const addLine = (sum, line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const obj = JSON.parse(trimmed);
      if (Number.isFinite(obj.t)) {
        sum.tokens += obj.t;
        sum.lines += 1;
      }
    } catch { /* torn or non-JSON */ }
  };

  // Initial write with a trailing unterminated line
  fs.writeFileSync(file, '{"t":10}\n{"t":20}');
  const stat1 = fs.statSync(file);
  const r1 = readTranscriptUsage(cache, file, stat1, initial, addLine, 16);
  assert.equal(r1.complete, true);
  assert.deepEqual(r1.usage, { tokens: 30, lines: 2 });

  // Cache hit when stat is unchanged
  const r1Hit = readTranscriptUsage(cache, file, stat1, initial, addLine, 16);
  assert.equal(r1Hit.bytesRead, 0);
  assert.deepEqual(r1Hit.usage, { tokens: 30, lines: 2 });

  // Append newline + another record: trailing line counted once, not double-counted
  fs.appendFileSync(file, '\n{"t":5}\n');
  const stat2 = fs.statSync(file);
  const r2 = readTranscriptUsage(cache, file, stat2, initial, addLine, 16);
  assert.equal(r2.complete, true);
  assert.deepEqual(r2.usage, { tokens: 35, lines: 3 });

  // Same-size rewrite with different content triggers fresh scan via guard/key reset
  const replacement = '{"t":90}\n{"t":10}\n{"t":0}\n';
  assert.equal(Buffer.byteLength(replacement), stat2.size);
  fs.writeFileSync(file, replacement);
  const bumped = new Date(stat2.mtimeMs + 2000);
  fs.utimesSync(file, bumped, bumped);
  const stat3 = fs.statSync(file);
  const r3 = readTranscriptUsage(cache, file, stat3, initial, addLine, 16);
  assert.deepEqual(r3.usage, { tokens: 100, lines: 3 });

  // Truncation restarts cleanly from byte 0
  fs.writeFileSync(file, '{"t":7}\n');
  const stat4 = fs.statSync(file);
  const r4 = readTranscriptUsage(cache, file, stat4, initial, addLine, 16);
  assert.deepEqual(r4.usage, { tokens: 7, lines: 1 });

  // Multi-chunk scan holds last complete snapshot (null on fresh cache) until EOF
  const chunkCache = new Map();
  fs.writeFileSync(file, '{"t":1}\n{"t":2}\n{"t":3}\n{"t":4}\n');
  const stat5 = fs.statSync(file);
  const part1 = readTranscriptUsage(chunkCache, file, stat5, initial, addLine, 16, { scanBytes: 12 });
  assert.equal(part1.complete, false);
  assert.equal(part1.usage, null);
  let last = part1;
  for (let i = 0; i < 6 && !last.complete; i++) {
    last = readTranscriptUsage(chunkCache, file, stat5, initial, addLine, 16, { scanBytes: 12 });
  }
  assert.equal(last.complete, true);
  assert.deepEqual(last.usage, { tokens: 10, lines: 4 });
});

test('readVerifiedFile enforces O_NOFOLLOW, rootDir containment (including symlinked root), and maxBytes', (t) => {
  const base = makeOwnedTempDir(t, 'cv-file-cursor-verified-');
  const realRoot = path.join(base, 'real-root');
  const symlinkRoot = path.join(base, 'link-root');
  fs.mkdirSync(realRoot, { recursive: true });
  fs.symlinkSync(realRoot, symlinkRoot);

  const inside = path.join(symlinkRoot, 'session.jsonl');
  const outside = path.join(base, 'outside.txt');
  const symlinkFile = path.join(realRoot, 'evil-link.jsonl');
  fs.writeFileSync(inside, 'hello world');
  fs.writeFileSync(outside, 'secret');
  fs.symlinkSync(outside, symlinkFile);

  // Regular file inside symlinked root succeeds
  const ok = readVerifiedFile(inside, { rootDir: symlinkRoot });
  assert.ok(ok);
  assert.equal(ok.buffer.toString('utf8'), 'hello world');
  assert.equal(ok.complete, true);

  // Range read with offset & length
  const slice = readVerifiedFile(inside, { rootDir: symlinkRoot, offset: 6, length: 5 });
  assert.equal(slice.buffer.toString('utf8'), 'world');
  assert.equal(slice.complete, true);

  // Oversized file rejected when maxBytes exceeded
  assert.equal(readVerifiedFile(inside, { rootDir: symlinkRoot, maxBytes: 4 }), null);

  // Outside root rejected
  assert.equal(readVerifiedFile(outside, { rootDir: symlinkRoot }), null);

  // Symlink leaf rejected by O_NOFOLLOW / containment
  assert.equal(readVerifiedFile(symlinkFile, { rootDir: symlinkRoot }), null);

  // Directory rejected
  assert.equal(readVerifiedFile(realRoot, { rootDir: symlinkRoot }), null);
});

test('guardMatches and readGuardAt validate both open fds and buffers', (t) => {
  const dir = makeOwnedTempDir(t, 'cv-file-cursor-guard-');
  const file = path.join(dir, 'data.log');
  fs.writeFileSync(file, 'abcdef0123456789');
  const fd = fs.openSync(file, 'r');
  try {
    const guard = readGuardAt(fd, 10, 4);
    assert.equal(guard.toString('utf8'), '0123');
    assert.equal(guardMatches(fd, 10, guard), true);
    assert.equal(guardMatches(fd, 10, Buffer.from('xxxx')), false);
    assert.equal(guardMatches(fd, 2, guard), false);
    assert.equal(guardMatches(Buffer.from('0123rest'), guard), true);
    assert.equal(guardMatches(Buffer.from('xxxxrest'), guard), false);
  } finally {
    fs.closeSync(fd);
  }
});

test('scanReverseLines preserves multi-byte UTF-8 across tiny chunks, skips trailing partial, and supports early stop', (t) => {
  const dir = makeOwnedTempDir(t, 'cv-file-cursor-rev-');
  const file = path.join(dir, 'utf8.jsonl');
  const content = 'alpha-日本語\nbeta-🚀-emoji\ngamma-line\ntrailing-partial';
  fs.writeFileSync(file, content, 'utf8');

  // Tiny 3-byte chunks split multi-byte UTF-8 characters mid-codepoint
  const seen = [];
  const res = scanReverseLines(file, { chunkBytes: 3, maxBytes: 4096, skipTrailingPartial: true }, (lineBuf) => {
    seen.push(lineBuf.toString('utf8'));
  });
  assert.equal(res.complete, true);
  assert.equal(res.shortRead, false);
  assert.equal(res.truncated, false);
  assert.deepEqual(seen, ['gamma-line', 'beta-🚀-emoji', 'alpha-日本語']);
  assert.equal(res.scannedTo, Buffer.byteLength('alpha-日本語\nbeta-🚀-emoji\ngamma-line\n', 'utf8'));

  // With skipTrailingPartial: false, trailing partial line is also emitted
  const withTrailing = [];
  scanReverseLines(file, { chunkBytes: 5, skipTrailingPartial: false }, (lineBuf) => {
    withTrailing.push(lineBuf.toString('utf8'));
  });
  assert.deepEqual(withTrailing, ['trailing-partial', 'gamma-line', 'beta-🚀-emoji', 'alpha-日本語']);

  // Early stop halts scan immediately
  const early = [];
  const earlyRes = scanReverseLines(file, { chunkBytes: 4 }, (lineBuf) => {
    const text = lineBuf.toString('utf8');
    early.push(text);
    return text.startsWith('beta-');
  });
  assert.equal(earlyRes.complete, true);
  assert.deepEqual(early, ['gamma-line', 'beta-🚀-emoji']);

  // Truncation when maxBytes is smaller than file
  const capped = [];
  const capRes = scanReverseLines(file, { chunkBytes: 4, maxBytes: 18 }, (lineBuf) => {
    capped.push(lineBuf.toString('utf8'));
  });
  assert.equal(capRes.truncated, true);
  assert.equal(capRes.complete, false);
});

test('usage scanning carries split UTF-8 and commits a provisional row only once', t => {
  const file = path.join(makeOwnedTempDir(t, 'cv-split-line-'), 'transcript.jsonl');
  const cache = new Map();
  const scan = () => {
    let result;
    for (let pass = 0; pass < 20; pass++) {
      result = readTranscriptUsage(cache, file, fs.statSync(file), () => ({ text: '' }),
        (sum, line) => { sum.text += JSON.parse(line); }, 1, { scanBytes: 3 });
      if (result.complete) return result.usage.text;
    }
    assert.fail('usage cursor did not reach EOF');
  };
  fs.writeFileSync(file, '"a🍃b"');
  assert.equal(scan(), 'a🍃b');
  fs.appendFileSync(file, '\n"é"\n');
  assert.equal(scan(), 'a🍃bé');
});

test('an over-cap line is skipped through its newline and remains incomplete even on cache hits', t => {
  const file = path.join(makeOwnedTempDir(t, 'cv-over-cap-'), 'transcript.jsonl');
  fs.writeFileSync(file, '1\n');
  for (let i = 0; i < 4; i++) fs.appendFileSync(file, Buffer.alloc(DEFAULT_USAGE_SCAN_BYTES, 32));
  fs.appendFileSync(file, '100');
  const cache = new Map();
  const scan = () => readTranscriptUsage(cache, file, fs.statSync(file), () => ({ tokens: 0 }),
    (sum, line) => { sum.tokens += Number(line); }, 1);
  for (let i = 0; i < 5; i++) assert.equal(scan().complete, false);
  assert.equal(cache.get(file).incomplete, true);
  fs.appendFileSync(file, '0\n2\n');
  for (const result of [scan(), scan()]) {
    assert.equal(result.complete, false);
    assert.equal(result.incomplete, true);
    assert.equal(result.usage.tokens, 3);
  }
  fs.writeFileSync(file, '4\n');
  assert.equal(scan().complete, true);
  assert.equal(scan().usage.tokens, 4);
});
