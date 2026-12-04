import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

const require = createRequire(import.meta.url);
const { parseEpochMsRaw, parseEpochMsScalingSeconds } = require('../../claudeville/adapters/shared');

test('timestamp parsing preserves adapter-specific handling of epoch seconds and numeric strings', () => {
  const iso = '2026-12-01T12:00:00.000Z';
  const ms = Date.parse(iso);
  const seconds = ms / 1000;
  for (const [input, scaled, raw] of [
    [seconds, ms, seconds],
    [String(seconds), 0, seconds],
    [ms, ms, ms],
    [String(ms), 0, ms],
    [iso, ms, ms],
    [null, 0, 0],
    ['invalid', 0, 0],
  ]) {
    assert.equal(parseEpochMsScalingSeconds(input), scaled);
    assert.equal(parseEpochMsRaw(input), raw);
  }
});

test('Codex keeps a live MCP job through a tail roll and applies an aged-out finish', t => {
  const state = makeTempDir('cv-codex-journal-');
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  process.env.CLAUDEVILLE_CODEX_STATE_DIR = state;
  const { CodexAdapter } = require('../../claudeville/adapters/codex');
  const adapter = new CodexAdapter();
  const journal = path.join(state, 'journal.jsonl');
  const now = Date.now();
  const jobId = 'job-test';
  const jobDir = path.join(state, 'jobs', jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(path.join(jobDir, 'events.jsonl'), '{"type":"thread.started","thread_id":"thread-test"}\n');
  const framed = record => `\n${JSON.stringify(record)}\n`;
  fs.writeFileSync(journal, framed({ event: 'started', job_id: jobId, ts: now, pid: process.pid, label: 'Long run' }));
  assert.equal(adapter.readMcpThreads().get('thread-test')?.[0]?.label, 'Long run');

  // Enough physical lines to evict the start and then the finish from the bounded tail.
  const filler = Array.from({ length: 4001 }, (_, i) =>
    framed({ event: 'started', job_id: `new-job-${i}`, ts: now, pid: process.pid })).join('');
  fs.appendFileSync(journal, filler);
  const [live] = adapter.readMcpThreads().get('thread-test') ?? [];
  assert.equal(live?.startedAt, now);
  assert.equal(live?.endedAt, undefined);

  fs.appendFileSync(journal, framed({
    event: 'finished', job_id: jobId, ts: now + 1, session_id: 'thread-test', status: 'failed', error_kind: 'test_error',
  }) + framed({ event: 'ignored' }).repeat(4001));
  const [ended] = adapter.readMcpThreads().get('thread-test') ?? [];
  assert.equal(ended?.startedAt, now);
  assert.equal(ended?.endedAt, now + 1);
  assert.equal(ended?.errorKind, 'test_error');
});
