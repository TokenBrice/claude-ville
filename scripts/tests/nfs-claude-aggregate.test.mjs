import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

// P2-09a: a list pass over more transcripts than the aggregate cache holds
// used to evict the sessions it was about to read, rescan them, and notify the
// server into the next pass, forever. The active working set now stays put.
const SESSIONS = 280;
const thresholdMs = 10 * 60 * 1000;
const LIMIT_ENV = 'CLAUDEVILLE_CLAUDE_TRANSCRIPT_CACHE_MAX_BYTES';
const tmpHome = makeTempDir('claudeville-nfs-aggregate-');
const previous = Object.fromEntries(['HOME', LIMIT_ENV].map(key => [key, process.env[key]]));
process.env.HOME = tmpHome;
process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';
delete process.env[LIMIT_ENV];

const require = createRequire(import.meta.url);
const adapterPath = require.resolve('../../claudeville/adapters/claude.js');
const project = path.join(tmpHome, 'workspace', 'fleet');
const projectDir = path.join(tmpHome, '.claude', 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
const transcript = id => path.join(projectDir, `${id}.jsonl`);
const sessionId = index => `fleet-${String(index).padStart(3, '0')}`;
const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const noise = 'building target with a fairly ordinary log line\n'.repeat(200);
// Over 64 KiB a list pass scans a transcript in the background.
const padding = 'x'.repeat(48 * 1024);

function rows(id, input) {
  const timestamp = new Date().toISOString();
  const row = (type, message, extra = {}) => ({ type, sessionId: id, uuid: `${id}-${type}`, timestamp, cwd: project, message, ...extra });
  return [
    row('progress', undefined, { data: padding }),
    row('assistant', {
      role: 'assistant', model: 'claude-opus-5-5', usage: { input_tokens: input, output_tokens: 1 },
      content: [{ type: 'tool_use', id: `call-${id}`, name: 'Bash', input: { command: 'git commit -m "wip" && git push origin main', description: 'ship' } }],
    }),
    row('user', {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `call-${id}`, is_error: false,
        content: `${noise}[main abc1234] wip\n${noise}To github.com:o/r.git\n   1111111..2222222  main -> main\n${noise}` }],
    }),
  ];
}

const active = Array.from({ length: SESSIONS }, (_, index) => sessionId(index));
const adapters = [];

test.before(() => {
  fs.mkdirSync(path.join(project, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(projectDir, { recursive: true });
  active.forEach((id, index) => fs.writeFileSync(transcript(id), jsonl(rows(id, index + 1))));
  fs.writeFileSync(path.join(tmpHome, '.claude', 'history.jsonl'),
    jsonl(active.map(id => ({ display: 'x', timestamp: Date.now(), project, sessionId: id }))));
});
test.after(() => {
  for (const adapter of adapters) adapter.shutdown();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

// The limit is read once per module load, so each limit gets a fresh module.
function load(limit) {
  if (limit) process.env[LIMIT_ENV] = String(limit);
  else delete process.env[LIMIT_ENV];
  delete require.cache[adapterPath];
  const { ClaudeAdapter } = require(adapterPath);
  const adapter = new ClaudeAdapter();
  adapters.push(adapter);
  const notifications = [];
  adapter.setDataReadyCallback(dirty => notifications.push(dirty));
  return { adapter, notifications, stats: () => adapter.getPerfStats().transcriptAggregate };
}

async function settle(stats) {
  const deadline = Date.now() + 60_000;
  while ((stats().pending || stats().active) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(stats().pending, 0, 'every scan settles');
}

function assertWarm({ adapter, stats }) {
  const cold = stats();
  for (let round = 0; round < 2; round++) {
    const sessions = adapter.getActiveSessions(thresholdMs);
    assert.equal(sessions.length, SESSIONS);
    assert.ok(sessions.every(session => session.tokenUsage.totalInput === active.indexOf(session.sessionId) + 1));
  }
  const warm = stats();
  assert.equal(warm.evictions, 0, 'no active transcript is evicted');
  assert.equal(warm.fullScans, cold.fullScans, 'no transcript is scanned twice');
  assert.equal(warm.asyncScans, cold.asyncScans);
  assert.equal(warm.bytesRead, cold.bytesRead);
  assert.equal(warm.cacheEntries, SESSIONS);
}

let workingSetBytes = 0;

test('280 active transcripts stay warm, compact and announce themselves in batches', async () => {
  const run = load();
  assert.equal(run.stats().byteLimit, 128 * 1024 * 1024);
  const started = Date.now();
  assert.equal(run.adapter.getActiveSessions(thresholdMs).length, SESSIONS);
  assert.equal(run.stats().pending, SESSIONS);
  await settle(run.stats);
  const { asyncCompletions, dataReadyNotifications, dataReadyCoalesced, estimatedBytes } = run.stats();
  assert.equal(asyncCompletions, SESSIONS);
  assert.equal(run.notifications.length, dataReadyNotifications);
  assert.equal(dataReadyNotifications + dataReadyCoalesced, SESSIONS);
  assert.ok(dataReadyNotifications >= 1, 'the drained batch is announced');
  assert.ok(dataReadyNotifications <= Math.floor((Date.now() - started) / 500) + 1,
    `${dataReadyNotifications} notifications for ${SESSIONS} scans`);
  assert.ok(estimatedBytes < SESSIONS * 32 * 1024, `${estimatedBytes} bytes for ${SESSIONS} transcripts`);
  assertWarm(run);
  assert.equal(run.stats().overrunBytes, 0);
  workingSetBytes = run.stats().estimatedBytes;
});

test('compact git evidence still yields the commit and the push', () => {
  const { adapter } = load();
  // A detail read scans in place below the async threshold.
  adapter.getSessionDetail(sessionId(0), project);
  const { claudeTranscript } = require(adapterPath);
  const events = claudeTranscript.gitEvents(transcript(sessionId(0)), { provider: 'claude', sessionId: sessionId(0), project });
  const commit = events.find(event => event.type === 'commit');
  const push = events.find(event => event.type === 'push');
  assert.equal(commit?.sha, 'abc1234');
  assert.equal(push?.status, 'success');
  assert.equal(push.refs?.[0]?.sha ?? push.sha, '2222222');
});

test('a working set over the byte limit overruns it, reports it and is not rescanned', async () => {
  const run = load(Math.ceil(workingSetBytes / 1.5));
  run.adapter.getActiveSessions(thresholdMs);
  await settle(run.stats);
  assertWarm(run);
  const over = run.stats();
  assert.ok(over.overrunBytes > 0, 'the overrun is reported');
  assert.ok(over.peakOverrunBytes >= over.overrunBytes);
  assert.ok(over.estimatedBytes <= over.hardByteLimit, 'and bounded');
  assert.equal(over.activePassEntries, SESSIONS);

  // Transcripts outside the pass still make room for each other.
  for (const id of ['idle-a', 'idle-b']) {
    fs.writeFileSync(transcript(id), jsonl(rows(id, 5)));
    fs.utimesSync(transcript(id), new Date(0), new Date(0));
    assert.equal(run.adapter.getSessionDetail(id, project).tokenUsage.totalInput, 5);
  }
  assert.equal(run.stats().evictions, 1, 'the idle transcript goes, not an active one');
  assert.equal(run.stats().cacheEntries, SESSIONS + 1);
});

test('past the hard limit memory stays bounded and most of the set stays warm', async () => {
  const run = load(Math.ceil(workingSetBytes / 3));
  run.adapter.getActiveSessions(thresholdMs);
  await settle(run.stats);
  const before = run.stats();
  assert.ok(before.evictions > 0);
  assert.equal(run.adapter.getActiveSessions(thresholdMs).length, SESSIONS);
  const after = run.stats();
  assert.ok(after.estimatedBytes <= after.hardByteLimit);
  assert.ok(after.fullScans - before.fullScans < SESSIONS / 2,
    `${after.fullScans - before.fullScans} of ${SESSIONS} transcripts rescanned`);
  await settle(run.stats);
});
