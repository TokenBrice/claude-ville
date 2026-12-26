import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir } from './support/tmp.mjs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);

const START = 1_800_000_000_000;

// A watch manager over a fixed roster, with the scheduler on a mocked clock.
function fixture(t) {
  const adapters = require('../../claudeville/adapters');
  const state = { now: START, live: [], scans: 0, clients: 0, broadcasts: [], deltas: [], sent: [], collected: [], samples: 0 };
  t.mock.method(Date, 'now', () => state.now);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  t.mock.method(adapters, 'getAllWatchPaths', () => []);
  t.mock.method(adapters, 'getCachedSessionsWithOverlays', () => state.cacheCleared ? null : state.live);
  t.mock.method(adapters, 'getAllSessions', () => { state.scans++; return state.live; });
  t.mock.method(adapters, 'invalidateSessionCaches', () => {});
  t.mock.method(adapters, 'orchestratedThreadState', () => null);
  t.mock.method(require('../../claudeville/services/usageQuota'), 'fetchUsage', () => null);
  delete require.cache[require.resolve('../../claudeville/server/watchManager')];
  const { createWatchManager } = require('../../claudeville/server/watchManager');
  const watch = createWatchManager({
    SERVER_IDENTITY: { version: 'test', bootId: 'test' },
    getClientCount: () => state.clients,
    isShuttingDown: () => false,
    claudeAdapter: { registryProcessChanged: () => false, registrySettled: () => false, getTeams: () => [] },
    serverPerf: { dirtyMarks: 0, reconciliations: 0, watchFailures: 0, watchFailureDetails: [] },
    wsBroadcast(message, delta) {
      state.broadcasts.push(message);
      state.deltas.push(delta && JSON.parse(delta));
    },
    wsSend: (_socket, message) => state.sent.push(message),
    recordBroadcast() {},
    sampleLinuxWatcherCount() { state.samples++; },
    recordWatchFailureDetail() {},
    onSessionsCollected: sessions => state.collected.push(sessions.map(session => session.sessionId)),
  });
  t.after(() => { watch.stopWatchTimers(); watch.clearWatchers(); });
  const wait = (ms) => {
    for (let passed = 0; passed < ms; passed += 2_000) {
      state.now += 2_000;
      t.mock.timers.tick(2_000);
    }
  };
  return { state, watch, wait };
}

const finishedLead = () => ({
  sessionId: 'lead', provider: 'codex', agentType: 'main', turnState: 'awaiting_input', turnStartedAt: START, lastActivity: START,
});

test('a lead that finishes with no client connected is still listed when one comes back', (t) => {
  const { state, watch, wait } = fixture(t);
  watch.startFileWatcher([]);
  state.live = [finishedLead()];
  wait(60_000);
  // Past the two-minute active window the adapters stop listing it.
  state.live = [];
  wait(20 * 60_000);
  assert.deepEqual(watch.collectSessionsForClients().sessions.map(session => session.sessionId), ['lead']);
  assert.ok(state.scans >= 40 && state.scans <= 43, `one scan about every 30 s, got ${state.scans} in 21 minutes`);
  assert.deepEqual(state.collected[0], ['lead'], 'each collection is handed on');
  assert.equal(state.broadcasts.length + state.sent.length, 0, 'nothing is broadcast');
});

test('the first client gets a fresh collection, later ones share it', (t) => {
  const { state, watch } = fixture(t);
  state.live = [{ sessionId: 'gone', provider: 'codex', turnState: 'working', lastActivity: START }];
  state.clients = 1;
  watch.sendUpgradeSnapshot({}, true);
  assert.deepEqual(state.sent.at(-1).sessions.map(session => session.sessionId), ['gone']);

  // The tab closes. Hours later the village has moved on.
  state.clients = 0;
  state.now += 3 * 3_600_000;
  state.live = [{ sessionId: 'here', provider: 'codex', turnState: 'working', lastActivity: state.now }];
  state.clients = 1;
  watch.sendUpgradeSnapshot({}, true);
  assert.deepEqual(state.sent.at(-1).sessions.map(session => session.sessionId), ['here']);
  const { seq } = state.sent.at(-1);

  const { scans } = state;
  watch.sendUpgradeSnapshot({}, false);
  assert.equal(state.sent.at(-1).seq, seq);
  assert.equal(state.scans, scans);
});

test('cold connect collects once and a genuinely empty reopen retires the old roster', t => {
  const { state, watch, wait } = fixture(t);
  state.live = [{ sessionId: 'gone', lastActivity: START }];
  state.clients = 1;
  watch.sendUpgradeSnapshot({}, true);
  watch.onFirstWebSocketClient();
  wait(2_000);
  watch.broadcastUpdate();
  assert.equal(state.scans, 1);
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0].scanning, false);
  assert.equal(state.sent[0].staleAt, null);
  assert.deepEqual(state.broadcasts, []);
  state.clients = 0;
  watch.onLastWebSocketClient();
  state.live = [];
  state.clients = 1;
  watch.sendUpgradeSnapshot({}, true);
  watch.onFirstWebSocketClient();
  assert.deepEqual(state.sent.at(-1).sessions, []);
  assert.equal(state.sent.at(-1).scanning, false);
  assert.equal(state.scans, 2);
});

test('a REST collection between nearby appends leaves the second mark eligible', t => {
  const { state, watch } = fixture(t);
  const dirty = { provider: 'codex', kind: 'transcript', path: '/fixture/session.jsonl' };
  state.live = [{ sessionId: 'one', lastMessage: 'before' }];
  state.clients = 1;
  watch.sendUpgradeSnapshot({}, true);
  state.now += 300;
  watch.markProviderDataDirty(dirty);
  state.live = [{ sessionId: 'one', lastMessage: 'first' }];
  assert.equal(watch.collectSessionsForClients({ reason: 'api', allowStale: true }).sessions[0].lastMessage, 'first');
  state.now += 5;
  state.live = [{ sessionId: 'one', lastMessage: 'second' }];
  assert.equal(watch.markProviderDataDirty(dirty), true);
  assert.equal(watch.markProviderDataDirty(dirty), false, 'a still-pending mark coalesces');
  state.now += 300;
  watch.broadcastUpdate();
  assert.equal(state.broadcasts.at(-1).sessions[0].lastMessage, 'second');
});

test('scan flags alone advance v2 sequences without sending the roster', t => {
  const { state, watch } = fixture(t);
  state.clients = 1;
  state.live = [{ sessionId: 'one', lastMessage: 'x'.repeat(680_000) }];
  watch.sendUpgradeSnapshot({}, true);
  watch.markProviderDataDirty({ kind: 'transcript' });
  watch.broadcastUpdate({ overlayOnly: true });
  state.now += 300;
  watch.broadcastUpdate();
  assert.equal(state.deltas.length, 2);
  for (const [index, delta] of state.deltas.entries()) {
    assert.equal(delta.type, 'update-delta');
    assert.equal(delta.scanning, index === 0);
    assert.equal(delta.staleAt, index === 0 ? START : null);
    assert.deepEqual(delta.patch, []);
    assert.equal(delta.seq, state.sent[0].seq + index + 1);
    assert.equal(state.broadcasts[index].scanning, delta.scanning);
    assert.ok(JSON.stringify(delta).length < 200);
  }
});

test('a cleared adapter cache still delivers live hooks during global scan backoff', t => {
  const { state, watch } = fixture(t);
  const { hookOverlay } = require('../../claudeville/adapters/hooks');
  state.clients = 1;
  const observed = { sessionId: 'codex-backoff', provider: 'codex', lastActivity: START, turnState: 'working',
    lastMessage: 'original transcript', freshness: { state: 'fresh', observedAt: START } };
  state.live = [observed];
  watch.sendUpgradeSnapshot({}, true);
  state.cacheCleared = true;
  state.live = [{ ...observed, lastMessage: 'new transcript' }];
  watch.markProviderDataDirty({ kind: 'reconcile' });
  const pending = watch.getWatchPerf().dirty;
  for (const [kind, wait] of [['PermissionRequest', 'approval'], ['PostToolUse', null]]) {
    state.now += 10;
    hookOverlay.ingest({ provider: 'codex', sessionId: 'backoff', kind, tool: 'Bash' });
    watch.markProviderDataDirty({ kind: 'overlay', urgent: true });
    t.mock.timers.tick(0);
    const broadcast = state.broadcasts.at(-1);
    assert.equal(broadcast.scanning, true);
    assert.equal(broadcast.staleAt, pending.staleAt);
    const rest = watch.collectSessionsForClients({ reason: 'api', allowStale: true });
    for (const [row] of [broadcast.sessions, rest.sessions, watch.getLiveSessionsForPortrait()]) {
      assert.equal(row.waitReason, wait);
      assert.equal(row.lastMessage, observed.lastMessage);
      assert.deepEqual(row.freshness, observed.freshness);
    }
    assert.equal(watch.getWatchPerf().dirty.snapshotGeneration, pending.snapshotGeneration);
    assert.equal(watch.getWatchPerf().dirty.nextScanAt, pending.nextScanAt);
    assert.equal(state.scans, 1);
  }
  state.now = pending.nextScanAt;
  t.mock.timers.tick(250);
  assert.equal(state.scans, 2);
  assert.equal(state.broadcasts.at(-1).scanning, false);
  assert.equal(state.broadcasts.at(-1).sessions[0].lastMessage, 'new transcript');
});

test('retained sessions receive hooks and push while the provider scan is deferred', t => {
  const { state, watch } = fixture(t);
  const { hookOverlay } = require('../../claudeville/adapters/hooks');
  const { hobotnicaPush } = require('../../claudeville/adapters/hobotnicaPush');
  t.after(() => hobotnicaPush.clear());
  state.clients = 1;
  state.live = [
    { ...finishedLead(), sessionId: 'codex-retained' },
    { ...finishedLead(), provider: 'claude', sessionId: 'claude-retained' },
  ];
  watch.sendUpgradeSnapshot({}, true);
  state.now += 300;
  state.live = [];
  watch.markProviderDataDirty({ kind: 'reconcile' });
  watch.broadcastUpdate();
  assert.equal(watch.collectSessionsForClients().sessions.length, 2);
  state.now += 10;
  hookOverlay.ingest({ provider: 'codex', sessionId: 'retained', kind: 'PermissionRequest', tool: 'Bash' });
  hobotnicaPush.ingest({
    protocol: 'hobotnica-telemetry.v1', type: 'snapshot', instanceId: 'residency', bootId: 'boot',
    seq: 1, mode: 'dev', snapshotId: 'snap', chunkIndex: 0, totalChunks: 1, serverTimeMs: state.now,
    agents: [{
      key: 'agent', owningThreadId: 'thread', origin: 'root', providerDriver: 'claudeAgent',
      nativeSessionId: 'claude-retained', turnState: 'working', updatedAtMs: state.now,
    }],
  }, state.now);
  watch.markProviderDataDirty({ kind: 'transcript', provider: 'claude' });
  watch.markProviderDataDirty({ kind: 'overlay', urgent: true });
  t.mock.timers.tick(0);
  for (const rows of [state.broadcasts.at(-1).sessions, watch.collectSessionsForClients({ allowStale: true }).sessions,
    watch.getLiveSessionsForPortrait()]) {
    assert.equal(rows.length, 2);
    assert.equal(rows.find(row => row.provider === 'codex').waitReason, 'approval');
    assert.equal(rows.find(row => row.provider === 'claude').signalSource, 'push');
  }
  assert.equal(state.scans, 2);
  assert.equal(watch.getSessionScanStatus().scanning, true);
});

test('ENOSPC retries scale with failed paths, retain backoff, and stop on retirement', t => {
  const { state, watch } = fixture(t);
  const root = makeTempDir('watch-retry-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = Array.from({ length: 20 }, (_, i) => {
    const file = path.join(root, i + '.jsonl');
    fs.writeFileSync(file, '');
    return { type: 'file', path: file };
  });
  let attempts = 0;
  let available = false;
  t.mock.method(fs, 'watch', () => {
    attempts++;
    if (available) return { close() {} };
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  });
  watch.refreshWatchPaths(paths);
  assert.equal(attempts, paths.length);
  t.mock.timers.tick(200);
  assert.equal(attempts, paths.length * 2);
  t.mock.timers.tick(399);
  assert.equal(attempts, paths.length * 2);
  assert.equal(state.samples, 1);
  assert.equal(watch.watcherTopologySnapshot().fallbacks, paths.length);
  watch.refreshWatchPaths(paths.slice(0, 1));
  available = true;
  t.mock.timers.tick(1);
  assert.equal(attempts, paths.length * 2 + 1);
  assert.equal(watch.watcherTopologySnapshot().installed, 1);
  assert.equal(watch.watcherTopologySnapshot().fallbacks, 0);
  assert.equal(watch.getWatchPerf().cacheSizes.watchRetries.entries, 0);
});
