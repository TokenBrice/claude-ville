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

function codexJournalFixture(t) {
  const state = makeTempDir('cv-codex-journal-');
  const modulePath = require.resolve('../../claudeville/adapters/codex');
  const previousState = process.env.CLAUDEVILLE_CODEX_STATE_DIR;
  t.after(() => {
    if (previousState === undefined) delete process.env.CLAUDEVILLE_CODEX_STATE_DIR;
    else process.env.CLAUDEVILLE_CODEX_STATE_DIR = previousState;
    delete require.cache[modulePath];
    fs.rmSync(state, { recursive: true, force: true });
  });
  process.env.CLAUDEVILLE_CODEX_STATE_DIR = state;
  const { CodexAdapter } = require(modulePath);
  return { state, journal: path.join(state, 'journal.jsonl'), adapter: new CodexAdapter() };
}

test('Codex keeps a live MCP job through a tail roll and applies an aged-out finish', t => {
  const { state, journal, adapter } = codexJournalFixture(t);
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
    framed({ event: 'started', job_id: `new-job-${i}`, ts: now + 1, pid: process.pid })).join('');
  fs.appendFileSync(journal, filler);
  const [live] = adapter.readMcpThreads().get('thread-test') ?? [];
  assert.equal(live?.startedAt, now);
  assert.equal(live?.endedAt, undefined);

  fs.appendFileSync(journal, framed({
    event: 'finished', job_id: jobId, ts: now + 2, session_id: 'thread-test', status: 'failed', error_kind: 'test_error',
  }) + framed({ event: 'ignored' }).repeat(4001));
  const [ended] = adapter.readMcpThreads().get('thread-test') ?? [];
  assert.equal(ended?.startedAt, now);
  assert.equal(ended?.endedAt, now + 2);
  assert.equal(ended?.errorKind, 'test_error');
});

test('warm Codex MCP reads resolve a live thread ahead of expired jobs replayed from the tail', t => {
  const { state, journal, adapter } = codexJournalFixture(t);
  const now = Date.now();
  const old = now - 60 * 60 * 1000;
  const jobId = 'live-job';
  const jobDir = path.join(state, 'jobs', jobId);
  const records = Array.from({ length: 256 }, (_, i) => [
    { event: 'started', job_id: `old-job-${i}`, ts: old + i },
    { event: 'finished', job_id: `old-job-${i}`, ts: old + 256 + i },
  ]).flat();
  records.push({ event: 'started', job_id: jobId, ts: now, pid: process.pid });
  fs.writeFileSync(journal, records.map(record => JSON.stringify(record)).join('\n') + '\n');
  fs.mkdirSync(jobDir, { recursive: true });
  assert.equal(adapter.readMcpThreads().size, 0);
  assert.ok(adapter.pendingMcpDirs.includes(jobDir));

  fs.writeFileSync(path.join(jobDir, 'events.jsonl'), '{"type":"thread.started","thread_id":"live-thread"}\n');
  fs.appendFileSync(journal, JSON.stringify({ event: 'queued', job_id: 'unrelated', ts: now }) + '\n');
  assert.equal(adapter.readMcpThreads().get('live-thread')?.[0]?.jobId, jobId);
});

test('an ordinary journal append only applies new rows, including a split row', t => {
  const { createMcpJournal } = require('../../claudeville/adapters/lib/mcpJournal');
  const dir = makeTempDir('cv-append-journal-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'journal.jsonl');
  const seen = [];
  const journal = createMcpJournal(file, { source: 'append-test', applyRecord: (_, row) => seen.push(row.id) });
  fs.writeFileSync(file, '{"id":1}\n{"id":2}\n');
  journal.read();
  fs.appendFileSync(file, '{"id":3}\n{"id":');
  journal.read();
  journal.read();
  fs.appendFileSync(file, '4}\n');
  journal.read();
  assert.deepEqual(seen, [1, 2, 3, 4]);
});

test('MCP owner probes are shared until expiry or an owner change', t => {
  if (process.platform !== 'linux') return t.skip('requires Linux process start ticks');
  const { mcpJobOwnerAlive, readLinuxProcess } = require('../../claudeville/adapters/shared');
  const owner = { ownerPid: process.pid, ownerStart: readLinuxProcess(process.pid).start };
  const original = fs.readFileSync;
  let probes = 0;
  let now = Date.now() + 3000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (file === `/proc/${process.pid}/stat`) probes++;
    return original.call(this, file, ...args);
  });
  for (let i = 0; i < 100; i++) assert.equal(mcpJobOwnerAlive(owner), true);
  assert.equal(probes, 1);
  now += 2001;
  assert.equal(mcpJobOwnerAlive(owner), true);
  assert.equal(probes, 2);
  assert.equal(mcpJobOwnerAlive({ ...owner, ownerStart: '0' }), false);
  assert.equal(probes, 3);
});
