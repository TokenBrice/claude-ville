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
  t.mock.method(adapters, 'getAllWatchPaths', ({ sessions }) => state.paths?.(sessions) ?? []);
  t.mock.method(adapters, 'getCachedSessionsWithOverlays', () => state.cacheCleared ? null : state.live);
  t.mock.method(adapters, 'getAllSessions', () => {
    state.scans++;
    const live = state.live;
    state.onScan?.();
    return live;
  });
  const invalidate = t.mock.method(adapters, 'invalidateSessionCaches', () => {});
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
  return { state, watch, wait, invalidate };
}

function watchFixture(t) {
  const fixtureState = fixture(t);
  const root = makeTempDir('watch-events-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const listeners = new Map();
  t.mock.method(fs, 'watch', (file, listener) => {
    listeners.set(file, listener);
    return { close() { listeners.delete(file); } };
  });
  return { ...fixtureState, root, listeners };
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

test('the first client gets a new baseline, later ones share it', (t) => {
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

test('cold connect collects once and the queued scan of an empty reopen retires the old roster', t => {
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
  assert.equal(state.sent.at(-1).scanning, true);
  assert.equal(state.scans, 1, 'the reopen is not held up by a scan');
  state.now += 250;
  t.mock.timers.tick(250);
  assert.equal(state.scans, 2);
  assert.deepEqual(state.broadcasts.at(-1).sessions, []);
  assert.equal(state.broadcasts.at(-1).scanning, false);
  assert.equal(state.broadcasts.at(-1).staleAt, null);
});

test('a solo reconnect or resync serves retained rows with current hooks and queues one backed-off scan', t => {
  const { state, watch } = fixture(t);
  const { hookOverlay } = require('../../claudeville/adapters/hooks');
  state.clients = 1;
  const quiet = { sessionId: 'codex-quiet', provider: 'codex', lastActivity: START - 1, turnState: 'working' };
  state.live = [{ sessionId: 'codex-solo', provider: 'codex', lastActivity: START, turnState: 'working', lastMessage: 'before' }, quiet];
  watch.sendUpgradeSnapshot({}, true);
  watch.onFirstWebSocketClient();
  state.clients = 0;
  watch.onLastWebSocketClient();

  // An approval arrives while nobody is connected; the transcript moves too.
  state.now += 5_000;
  hookOverlay.ingest({ provider: 'codex', sessionId: 'solo', kind: 'PermissionRequest', tool: 'Bash' });
  watch.markProviderDataDirty({ kind: 'overlay', urgent: true });
  state.cacheCleared = true;
  state.live = [{ ...state.live[0], lastMessage: 'after' }, quiet];
  state.clients = 1;
  let { seq } = state.sent.at(-1);
  watch.sendUpgradeSnapshot({}, true);
  watch.onFirstWebSocketClient();
  const reconnect = state.sent.at(-1);
  assert.equal(reconnect.type, 'init');
  assert.equal(reconnect.scanning, true);
  assert.ok(reconnect.staleAt);
  assert.ok(reconnect.seq > seq);
  assert.equal(reconnect.sessions[0].lastMessage, 'before');
  assert.equal(reconnect.sessions[0].waitReason, 'approval', 'an urgent wait never waits for the scan');
  seq = reconnect.seq;
  for (let i = 0; i < 3; i++) {
    watch.sendInitialData({}, { forceFresh: true });
    assert.equal(state.sent.at(-1).seq, ++seq);
    assert.equal(state.sent.at(-1).scanning, true);
  }
  assert.equal(state.scans, 1, 'no connect or resync scans inline');

  state.now += 250;
  t.mock.timers.tick(250);
  assert.equal(state.scans, 2, 'the burst shares one queued scan');
  const delta = state.deltas.at(-1);
  assert.equal(delta.baseSeq, seq);
  assert.equal(delta.scanning, false);
  assert.equal(state.broadcasts.at(-1).sessions[0].lastMessage, 'after');
  assert.equal(watch.getSessionScanStatus().scanning, false);
});

test('a write during the queued reopen scan of a new session is picked up after its watcher installs', t => {
  const { state, watch, root, listeners } = watchFixture(t);
  const file = path.join(root, 'late.jsonl');
  fs.writeFileSync(file, 'before');
  fs.utimesSync(file, new Date(START - 1000), new Date(START - 1000));
  state.paths = sessions => sessions.map(() => ({ type: 'file', path: file, provider: 'codex', scope: 'active' }));
  state.clients = 1;
  watch.sendUpgradeSnapshot({}, true);
  watch.onFirstWebSocketClient();
  state.now += 1_000;
  watch.sendUpgradeSnapshot({}, true);
  watch.onFirstWebSocketClient();
  assert.equal(listeners.has(file), false);
  state.live = [{ sessionId: 'late', lastMessage: 'before' }];
  state.onScan = () => {
    state.onScan = null;
    fs.utimesSync(file, new Date(state.now), new Date(state.now));
    state.live = [{ sessionId: 'late', lastMessage: 'after' }];
  };
  for (const lastMessage of ['before', 'after']) {
    state.now += 300;
    t.mock.timers.tick(300);
    assert.equal(state.broadcasts.at(-1).sessions[0].lastMessage, lastMessage);
  }
  assert.equal(listeners.has(file), true);
  assert.equal(state.scans, 3);
});

test('the first socket invalidates even a recent REST snapshot without dynamic coverage', t => {
  const { state, watch, invalidate } = fixture(t);
  state.live = [{ sessionId: 'one', lastMessage: 'REST' }];
  assert.equal(watch.collectSessionsForClients().sessions[0].lastMessage, 'REST');
  state.now++;
  state.live = [{ sessionId: 'one', lastMessage: 'unwatched append' }];
  state.clients = 1;
  watch.sendUpgradeSnapshot({}, true);
  watch.onFirstWebSocketClient();
  assert.equal(state.sent[0].sessions[0].lastMessage, 'unwatched append');
  assert.equal(invalidate.mock.callCount(), 1);
  assert.equal(state.scans, 2);
});

test('a write during the cold scan triggers a broadcast after dynamic watchers install', t => {
  const { state, watch, invalidate, root, listeners } = watchFixture(t);
  const file = path.join(root, 'active.jsonl');
  const quiet = path.join(root, 'quiet.jsonl');
  fs.writeFileSync(file, 'before');
  fs.writeFileSync(quiet, 'unchanged');
  fs.utimesSync(quiet, new Date(START - 1000), new Date(START - 1000));
  state.paths = () => [file, quiet].map(path => ({ type: 'file', path, provider: 'codex', scope: 'active', probe: true }));
  state.live = [{ sessionId: 'one', lastMessage: 'before' }];
  state.onScan = () => {
    state.onScan = null;
    assert.equal(listeners.has(file), false);
    fs.appendFileSync(file, 'after');
    fs.utimesSync(file, new Date(START), new Date(START));
    state.now += 20;
    state.live = [{ sessionId: 'one', lastMessage: 'after' }];
  };
  state.clients = 1;
  watch.sendUpgradeSnapshot({}, true);
  watch.onFirstWebSocketClient();
  assert.equal(listeners.has(file), true);
  assert.equal(state.sent[0].sessions[0].lastMessage, 'before');
  assert.deepEqual(invalidate.mock.calls.map(call => call.arguments[0].dirty.path), [file]);
  state.now += 300;
  t.mock.timers.tick(300);
  assert.equal(state.broadcasts[0].sessions[0].lastMessage, 'after');
  assert.equal(state.scans, 2);
});

test('a directory change picks up a resumed transcript without rebuilding on ordinary appends', t => {
  const { state, watch, root, listeners } = watchFixture(t);
  const file = path.join(root, 'resumed.jsonl');
  fs.writeFileSync(file, '');
  state.paths = sessions => [
    { type: 'directory', path: root, provider: 'codex' },
    ...sessions.map(row => ({ type: 'file', path: file, provider: 'codex', scope: 'active', sessionId: row.sessionId })),
  ];
  state.clients = 1;
  watch.sendUpgradeSnapshot({}, true);
  watch.onFirstWebSocketClient();
  assert.equal(listeners.has(file), false);
  for (const lastMessage of ['resumed', 'append']) {
    state.live = [{ sessionId: 'one', lastMessage }];
    listeners.get(root)('change', 'resumed.jsonl');
    state.now += 300;
    t.mock.timers.tick(300);
    assert.equal(state.broadcasts.at(-1).sessions[0].lastMessage, lastMessage);
    assert.equal(listeners.has(file), true);
    assert.equal(state.samples, 2, 'one initial topology and one resumption');
  }
  state.live = [];
  listeners.get(file)('change');
  state.now += 300;
  watch.collectSessionsForClients();
  assert.equal(listeners.has(file), false, 'REST collection also retires a quiet transcript');
});

test('a shared WAL event invalidates only the providers using that file', t => {
  const { watch, invalidate, root, listeners } = watchFixture(t);
  const file = path.join(root, 'statev2.sqlite-wal');
  fs.writeFileSync(file, '');
  const providers = ['antigravity', 'claude', 'codex', 'grok', 'zai'];
  watch.refreshWatchPaths([{ type: 'file', path: file, providers, kind: 'metadata' }]);
  listeners.get(file)('change');
  listeners.get(file)('change');
  const marks = invalidate.mock.calls.map(call => call.arguments[0]);
  assert.deepEqual(marks.map(mark => mark.provider), providers);
  for (const { dirty, provider } of marks) {
    assert.equal(dirty.provider, provider);
    assert.equal(dirty.kind, 'metadata');
    assert.equal(dirty.path, file);
  }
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

test('after global invalidation all backoff readers use the registry fold on the last disk rows', t => {
  const { state, watch } = fixture(t);
  const adapters = require('../../claudeville/adapters');
  const previous = adapters.foldSessionOverlays;
  t.after(() => {
    if (previous) adapters.foldSessionOverlays = previous;
    else delete adapters.foldSessionOverlays;
  });
  const observed = { sessionId: 'one', lastActivity: START, gitEvents: [] };
  state.live = [observed, { sessionId: 'zai-hbt-old', hobotnica: { pushOnly: true } }];
  state.clients = 1;
  watch.sendUpgradeSnapshot({}, true);
  state.now += 10;
  state.cacheCleared = true;
  const folds = [];
  adapters.foldSessionOverlays = (rows, now, threshold) => {
    folds.push({ rows, now, threshold });
    return rows.map(row => ({ ...row, waitReason: 'approval' }));
  };
  watch.markProviderDataDirty({ kind: 'reconcile' });
  watch.broadcastUpdate({ overlayOnly: true });
  for (const rows of [state.broadcasts.at(-1).sessions, watch.collectSessionsForClients({ allowStale: true }).sessions,
    watch.getLiveSessionsForPortrait()]) {
    assert.deepEqual(rows, [{ ...observed, waitReason: 'approval' }]);
  }
  assert.deepEqual(folds, [{ rows: [observed], now: state.now, threshold: 120_000 }]);
  assert.equal(state.scans, 1);
  assert.equal(watch.getSessionScanStatus().scanning, true);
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

test('a stopped push or SessionEnd releases a resident approval even after the overlay disappears', t => {
  const { state, watch } = fixture(t);
  const { hookOverlay } = require('../../claudeville/adapters/hooks');
  const { hobotnicaPush } = require('../../claudeville/adapters/hobotnicaPush');
  t.after(() => hobotnicaPush.clear());
  state.clients = 1;
  state.live = ['claude-ended', 'codex-ended', 'codex-accepted'].map(sessionId => ({
    ...finishedLead(), provider: sessionId.split('-')[0], sessionId, turnState: 'tool_pending',
    waitReason: 'approval', pendingTool: 'Bash', pendingSince: START, signalObservedAt: START,
    freshness: { state: 'fresh', observedAt: START },
  }));
  watch.sendUpgradeSnapshot({}, true);
  state.now += 130_000;
  state.live = [];
  watch.markProviderDataDirty({ kind: 'reconcile' });
  assert.equal(watch.collectSessionsForClients().sessions.length, 3);

  state.now += 10;
  hookOverlay.ingest({ provider: 'codex', sessionId: 'ended', kind: 'SessionEnd' });
  hookOverlay.ingest({ provider: 'codex', sessionId: 'accepted', kind: 'PostToolUse' });
  hobotnicaPush.ingest({
    protocol: 'hobotnica-telemetry.v1', type: 'snapshot', instanceId: 'ended', bootId: 'boot',
    seq: 1, mode: 'dev', snapshotId: 'snap', chunkIndex: 0, totalChunks: 1, serverTimeMs: state.now,
    agents: [{
      key: 'agent', owningThreadId: 'thread', origin: 'root', providerDriver: 'claudeAgent',
      nativeSessionId: 'claude-ended', phase: 'stopped', completedAtMs: state.now, updatedAtMs: state.now,
    }],
  }, state.now);
  watch.markProviderDataDirty({ kind: 'transcript' });
  watch.markProviderDataDirty({ kind: 'overlay', urgent: true });
  t.mock.timers.tick(0);
  const resolved = state.broadcasts.at(-1).sessions;
  assert.equal(resolved.filter(row => row.sessionEndedAt === state.now).length, 2);
  assert.ok(resolved.every(row => !row.waitReason));
  assert.equal(watch.getWatchPerf().sessionResidency.residents, 1);
  assert.equal(state.scans, 2);

  hobotnicaPush.clear();
  state.now += 31_000;
  const remaining = watch.collectSessionsForClients().sessions;
  assert.deepEqual(remaining.map(row => row.sessionId), ['codex-accepted']);
  assert.equal(remaining[0].turnState, 'working');
  assert.equal(remaining[0].waitReason, null);
  assert.equal(remaining[0].freshness.observedAt, START);
  assert.equal(remaining[0].freshness.state, 'stale');
  assert.equal(watch.getWatchPerf().sessionResidency.resumed, 0);
  state.now = START + 300_001;
  watch.markProviderDataDirty({ kind: 'reconcile' });
  assert.deepEqual(watch.collectSessionsForClients().sessions, [], 'overlay did not renew the open-turn TTL');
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

for (const first of ['REST', 'portrait']) {
  test(`${first} before WebSocket preserves SessionEnd during scan backoff`, t => {
    const { state, watch } = fixture(t);
    const { hookOverlay } = require('../../claudeville/adapters/hooks');
    const id = `end-${first}`;
    state.clients = 1;
    state.live = [{ ...finishedLead(), sessionId: `codex-${id}` }];
    watch.sendUpgradeSnapshot({}, true);
    state.now += 130_000;
    state.live = [];
    watch.markProviderDataDirty({ kind: 'reconcile' });
    watch.broadcastUpdate();
    state.now += 10;
    hookOverlay.ingest({ provider: 'codex', sessionId: id, kind: 'SessionEnd' });
    watch.markProviderDataDirty({ kind: 'transcript' });
    watch.markProviderDataDirty({ kind: 'overlay', urgent: true });
    const rest = () => watch.collectSessionsForClients({ allowStale: true }).sessions;
    const rows = first === 'REST' ? rest() : watch.getLiveSessionsForPortrait();
    assert.equal(rows[0].sessionEndedAt, state.now);
    assert.equal(rest(), rows);
    assert.equal(watch.getLiveSessionsForPortrait(), rows);
    if (first === 'portrait') watch.markProviderDataDirty({ kind: 'overlay', urgent: true });
    t.mock.timers.tick(0);
    assert.equal(state.broadcasts.at(-1).sessions[0].sessionEndedAt, state.now);
    assert.equal(watch.getWatchPerf().sessionResidency.residents, 0);
    state.now += 300;
    watch.broadcastUpdate();
    assert.deepEqual(state.broadcasts.at(-1).sessions, []);
  });
}

test('idle reconciliation retries at the scan deadline', t => {
  const { state, watch, wait } = fixture(t);
  watch.startFileWatcher([]);
  wait(28_000);
  state.now += 1_950;
  watch.collectSessionsForClients();
  state.now += 50;
  t.mock.timers.tick(2_000);
  assert.equal(state.scans, 1);
  state.now += 250;
  t.mock.timers.tick(250);
  assert.equal(state.scans, 2);
});

test('ENOSPC fallback gives each oversized directory a full scan without spurious changes', t => {
  const { watch, wait, invalidate } = fixture(t);
  const root = makeTempDir('watch-oversize-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = ['small', 'one', 'two'].map(name => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    return { type: 'directory', path: dir };
  });
  t.mock.method(fs, 'watch', () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); });
  const entries = Array.from({ length: 2001 }, (_, i) => ({
    name: String(i), isDirectory: () => false, isFile: () => true,
  }));
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, options) => dir.startsWith(root)
    ? entries.slice(0, dir === paths[0].path ? 1 : entries.length) : readdir(dir, options));
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (file, ...args) => file.startsWith(root) && path.dirname(file) !== root && file !== root
    ? { size: 1, mtimeMs: START } : stat(file, ...args));
  watch.startFileWatcher(paths);
  wait(6_000);
  const details = watch.getWatchPerf().recursiveWatchFallbackDetails;
  assert.equal(details.length, 3);
  assert.ok(details.every(row => row.lastScanAt >= START));
  assert.deepEqual(details.map(row => row.entriesScanned), [1, 2000, 2000]);
  assert.equal(invalidate.mock.callCount(), 0);
});
