import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { makeTempDir } from '../tests/support/tmp.mjs';

// The eviction check below writes 36 MB of pending records against a 32 MB
// byte budget (the production default is 128 MB).
process.env.CLAUDEVILLE_TAIL_STATE_CACHE_MAX_BYTES = String(32 * 1024 * 1024);
const require = createRequire(import.meta.url);
const {
  clearTailCache,
  getJsonlDiagnostics,
  getTailCacheDiagnostics,
  readJsonLines,
} = require('../../claudeville/adapters/shared.js');

const dir = makeTempDir('claudeville-tail-cache-');
const file = path.join(dir, 'session.jsonl');
const jsonl = (...rows) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

try {
  const original = jsonl(...Array.from({ length: 6_000 }, (_, index) => `line-${index}`));
  fs.writeFileSync(file, original);

  assert.equal(readJsonLines(file, { count: 50 }).length, 50);
  assert.equal(readJsonLines(file, { count: 500 }).length, 500);
  assert.equal(readJsonLines(file, { count: 5_000 }).length, 5_000);
  assert.deepEqual(readJsonLines(file, { count: 2 }), ['line-5998', 'line-5999']);

  const afterOverlappingReads = getTailCacheDiagnostics();
  assert.equal(afterOverlappingReads.entries, 1, 'one file must retain one shared tail state');
  assert.ok(afterOverlappingReads.estimatedBytes <= afterOverlappingReads.byteLimit);

  fs.appendFileSync(file, jsonl('line-6000'));
  assert.deepEqual(readJsonLines(file, { count: 2 }), ['line-5999', 'line-6000']);

  fs.writeFileSync(file, jsonl('rotated-0', 'rotated-1'));
  assert.deepEqual(readJsonLines(file, { count: 5 }), ['rotated-0', 'rotated-1']);

  const unicodeRows = ['alpha-\u{1F642}', 'beta-\u00e9', 'gamma-\u03bb'];
  fs.writeFileSync(file, jsonl(...unicodeRows));
  assert.deepEqual(
    readJsonLines(file, { count: 3, tailChunkBytes: 3, tailMaxBytes: 1024 }),
    unicodeRows,
    'backward chunk reads must preserve split UTF-8 code points',
  );

  const prefix = Buffer.from('"partial-', 'utf8');
  const smile = Buffer.from('\u{1F642}', 'utf8');
  const partialOptions = { count: 1, tailChunkBytes: 2, tailMaxBytes: 1024 };
  fs.writeFileSync(file, Buffer.concat([prefix, smile.subarray(0, 1)]));
  assert.deepEqual(readJsonLines(file, partialOptions), []);
  fs.appendFileSync(file, Buffer.concat([smile.subarray(1), Buffer.from('"\n')]));
  assert.deepEqual(
    readJsonLines(file, partialOptions),
    ['partial-\u{1F642}'],
    'incremental polling must retain an incomplete UTF-8 suffix as bytes',
  );

  const boundaryFile = path.join(dir, 'tail-boundary.jsonl');
  const boundaryRows = [{ id: 1 }, { id: 2 }];
  fs.writeFileSync(boundaryFile, jsonl('x'.repeat(1024), ...boundaryRows));
  const boundedTail = readJsonLines(boundaryFile, { count: 10, tailChunkBytes: 64, tailMaxBytes: 128, source: 'tail-boundary' });
  assert.deepEqual(boundedTail, boundaryRows);
  assert.equal(getJsonlDiagnostics()['tail-boundary'].skippedLines, 0,
    'a bounded tail must discard its truncated first line before JSON parsing');

  const exactBoundaryFile = path.join(dir, 'tail-exact-boundary.jsonl');
  const exactTail = jsonl(...boundaryRows);
  fs.writeFileSync(exactBoundaryFile, jsonl('older', ...boundaryRows));
  assert.deepEqual(
    readJsonLines(exactBoundaryFile, { count: 10, tailChunkBytes: 64, tailMaxBytes: Buffer.byteLength(exactTail) }),
    boundaryRows,
    'a bounded tail must retain the first record when its window starts exactly after a newline',
  );

  const parsedFile = path.join(dir, 'parsed-tail.jsonl');
  fs.writeFileSync(parsedFile, '{"id":1}\n{"id":2}\n{"id":3}\n');
  clearTailCache();
  const parsedBefore = getJsonlDiagnostics()['tail-smoke']?.parsedLines || 0;
  assert.deepEqual(
    readJsonLines(parsedFile, { count: 3, source: 'tail-smoke' }),
    [{ id: 1 }, { id: 2 }, { id: 3 }],
  );
  const parsedAfterFirst = getJsonlDiagnostics()['tail-smoke'].parsedLines;
  assert.equal(parsedAfterFirst - parsedBefore, 3);
  assert.deepEqual(
    readJsonLines(parsedFile, { count: 3, source: 'tail-smoke' }),
    [{ id: 1 }, { id: 2 }, { id: 3 }],
  );
  assert.equal(
    getJsonlDiagnostics()['tail-smoke'].parsedLines,
    parsedAfterFirst,
    'an unchanged parsed tail must not call JSON.parse again',
  );

  fs.appendFileSync(parsedFile, '{"id":4}\n');
  assert.deepEqual(
    readJsonLines(parsedFile, { count: 3, source: 'tail-smoke' }),
    [{ id: 2 }, { id: 3 }, { id: 4 }],
  );
  assert.equal(
    getJsonlDiagnostics()['tail-smoke'].parsedLines,
    parsedAfterFirst + 1,
    'a safe append must parse only its new line',
  );
  fs.appendFileSync(parsedFile, '{"id":');
  assert.deepEqual(
    readJsonLines(parsedFile, { count: 3, source: 'tail-smoke' }),
    [{ id: 3 }, { id: 4 }],
  );
  const partialStats = getJsonlDiagnostics()['tail-smoke'];
  assert.equal(partialStats.trailingPartials, 1);
  fs.appendFileSync(parsedFile, '5}\n{malformed}\n{"id":6}\n');
  assert.deepEqual(
    readJsonLines(parsedFile, { count: 3, source: 'tail-smoke' }),
    [{ id: 5 }, { id: 6 }],
  );
  const recoveredStats = getJsonlDiagnostics()['tail-smoke'];
  assert.equal(recoveredStats.parsedLines, parsedAfterFirst + 3);
  assert.equal(recoveredStats.skippedLines, 1);
  assert.ok(getTailCacheDiagnostics().parsed.hits >= 1);
  assert.ok(getTailCacheDiagnostics().estimatedBytes <= getTailCacheDiagnostics().byteLimit);

  for (let index = 0; index < 9; index++) {
    const pendingFile = path.join(dir, `large-pending-${index}.jsonl`);
    fs.writeFileSync(pendingFile, JSON.stringify('p'.repeat(4 * 1024 * 1024)));
    readJsonLines(pendingFile, { count: 1 });
  }
  const afterLargePendingReads = getTailCacheDiagnostics();
  assert.ok(afterLargePendingReads.entries <= 8,
    'large records without a final newline must be evicted by the shared byte budget');
  assert.ok(afterLargePendingReads.estimatedBytes <= afterLargePendingReads.byteLimit,
    'pending record buffers must be included in tail-cache byte accounting');

  console.log('tail cache smoke passed');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
