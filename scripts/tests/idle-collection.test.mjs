import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);

const START = 1_800_000_000_000;

// A watch manager over a fixed roster, with the scheduler on a mocked clock.
function fixture(t) {
  const adapters = require('../../claudeville/adapters');
  const state = { now: START, live: [], scans: 0, clients: 0, broadcasts: [], sent: [], collected: [] };
  t.mock.method(Date, 'now', () => state.now);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  t.mock.method(adapters, 'getAllWatchPaths', () => []);
  t.mock.method(adapters, 'getCachedSessionsWithOverlays', () => state.live);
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
    serverPerf: { dirtyMarks: 0, reconciliations: 0 },
    wsBroadcast: message => state.broadcasts.push(message),
    wsSend: (_socket, message) => state.sent.push(message),
    recordBroadcast() {},
    sampleLinuxWatcherCount() {},
    onSessionsCollected: sessions => state.collected.push(sessions.map(session => session.sessionId)),
  });
  t.after(() => watch.stopWatchTimers());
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
