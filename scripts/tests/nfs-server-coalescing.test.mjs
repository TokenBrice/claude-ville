import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import './support/adapter-fixture-env.cjs';

const require = createRequire(import.meta.url);
const THRESHOLD_MS = 120_000;
const START = 1_800_000_000_000;

// Ten mocked adapters on a mocked clock. `cost` is how long a provider's scan takes.
function registryFixture(t, cost = {}) {
  const savedGit = process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT;
  process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';
  t.after(() => {
    if (savedGit === undefined) delete process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT;
    else process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = savedGit;
  });
  const clock = { now: START };
  t.mock.method(Date, 'now', () => clock.now);
  // The registry destructures its Git functions, so mock them before it loads.
  const gitEvents = require('../../claudeville/adapters/gitEvents');
  const git = { branch: 'before', enrichments: 0, invalidated: [] };
  t.mock.method(gitEvents, 'inferUnpushedGitEventsForSessions', sessions => {
    git.enrichments++;
    return sessions.map(session => ({ ...session, gitEvents: [{ id: 'commit', type: 'commit', label: git.branch }] }));
  });
  t.mock.method(gitEvents, 'invalidateGitStatusCaches', ({ project }) => git.invalidated.push(project));
  delete require.cache[require.resolve('../../claudeville/adapters/index.js')];
  const registry = require('../../claudeville/adapters/index.js');
  const scans = {};
  const adapterInvalidations = [];
  const failing = new Set();
  for (const adapter of registry.adapters) {
    const { provider } = adapter;
    scans[provider] = 0;
    t.mock.method(adapter, 'isAvailable', () => true);
    t.mock.method(adapter, 'getActiveSessions', () => {
      scans[provider]++;
      clock.now += cost[provider] ?? 0;
      if (failing.has(provider)) throw Object.assign(new Error('fixture failure'), { code: 'EIO' });
      return [{ sessionId: provider, provider, lastActivity: START, project: '/work/repo', lastMessage: `scan ${scans[provider]}` }];
    });
    for (const name of ['invalidateCaches', 'invalidateCachesForDirty']) {
      if (adapter[name]) t.mock.method(adapter, name, () => adapterInvalidations.push(provider));
    }
  }
  const collect = options => registry.getAllSessions(THRESHOLD_MS, options);
  const dirty = (provider, kind = 'transcript') => registry.invalidateSessionCaches({ provider, dirty: { provider, kind } });
  const others = () => Object.entries(scans).filter(([provider]) => provider !== 'claude').map(([, count]) => count);
  return { registry, clock, git, scans, adapterInvalidations, failing, collect, dirty, others };
}

test('a git invalidation enriches cached rows again without rescanning or invalidating an adapter', t => {
  const { registry, clock, git, scans, adapterInvalidations, collect, dirty, others } = registryFixture(t);
  collect();
  clock.now += 100;
  git.branch = 'after';
  registry.invalidateSessionCaches({ dirty: { kind: 'git', reason: 'git-enrichment-refresh', project: '/work/repo', path: '/work/repo' } });
  assert.deepEqual(git.invalidated, ['/work/repo']);
  assert.equal(registry.getCachedSessionsWithOverlays(THRESHOLD_MS).length, 10, 'the last snapshot still serves overlay folds');

  const rows = collect();
  assert.equal(rows.length, 10);
  assert.ok(rows.every(row => row.gitEvents[0].label === 'after' && row.lastMessage === 'scan 1'));
  assert.ok(rows.every(row => row.freshness.observedAt === START), 'Git state does not renew provider freshness');
  assert.ok(Object.values(scans).every(count => count === 1));
  assert.deepEqual(adapterInvalidations, []);
  const { enrichments } = git;
  collect();
  assert.equal(git.enrichments, enrichments, 'one invalidation is one enrichment');

  // Marks combine in either order: the provider is scanned, nothing else is.
  for (const marks of [['git', 'claude'], ['claude', 'git']]) {
    const before = scans.claude;
    for (const mark of marks) {
      if (mark === 'git') registry.invalidateSessionCaches({ dirty: { kind: 'git', project: '/work/repo' } });
      else dirty('claude');
    }
    collect();
    assert.equal(scans.claude, before + 1);
    assert.ok(others().every(count => count === 1));
  }
});

test('provider scan ages survive a scan backoff longer than the two-second list TTL', t => {
  // One slow provider: the watch manager waits 3 x 900 ms before the next pass.
  const { registry, clock, scans, failing, collect, dirty, others } = registryFixture(t, { claude: 900 });
  collect();
  for (let pass = 1; pass <= 3; pass++) {
    clock.now += 2_700;
    dirty('claude');
    const rows = collect();
    assert.equal(rows.length, 10);
    assert.equal(rows.find(row => row.provider === 'claude').lastMessage, `scan ${pass + 1}`);
    assert.ok(others().every(count => count === 1), `pass ${pass} scans the dirty provider only`);
  }

  // Another provider's marks do not postpone the clean ones past their own TTL.
  clock.now += 13_500;
  dirty('claude');
  collect();
  assert.ok(others().every(count => count === 2), 'an expired provider is scanned again');

  // A failed provider is retried at the base TTL.
  failing.add('codex');
  dirty('codex');
  assert.equal(collect().find(row => row.provider === 'codex').freshness.state, 'stale');
  failing.clear();
  clock.now += 2_000;
  dirty('grok');
  assert.equal(collect().find(row => row.provider === 'codex').freshness.state, 'fresh');

  let before = { ...scans };
  collect({ force: true });
  assert.ok(Object.keys(scans).every(provider => scans[provider] === before[provider] + 1), 'force sweeps every provider');
  before = { ...scans };
  registry.invalidateSessionCaches({ dirty: { kind: 'reconcile', reason: 'max-age-reconciliation' } });
  collect();
  assert.ok(Object.keys(scans).every(provider => scans[provider] === before[provider] + 1), 'so does a reconciliation');
});

test('cheap sweeps keep the two-second TTL for clean providers', t => {
  const { clock, collect, dirty, others } = registryFixture(t, { claude: 20 });
  collect();
  clock.now += 1_900;
  dirty('claude');
  collect();
  assert.ok(others().every(count => count === 1));
  clock.now += 200;
  dirty('claude');
  collect();
  assert.ok(others().every(count => count === 2));
});

// A watch manager over a fixed roster, with timers and clock moved together.
function watchFixture(t, sessions) {
  const adapters = require('../../claudeville/adapters');
  const workingSet = require('../../claudeville/services/workingSet');
  const state = { now: START, live: sessions, broadcasts: [], broadcastCost: 0, detections: 0 };
  t.mock.method(Date, 'now', () => state.now);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  t.mock.method(adapters, 'getAllWatchPaths', () => []);
  t.mock.method(adapters, 'getCachedSessionsWithOverlays', () => state.live);
  t.mock.method(adapters, 'getAllSessions', () => state.live);
  t.mock.method(adapters, 'foldSessionOverlays', rows => rows);
  t.mock.method(adapters, 'invalidateSessionCaches', () => {});
  t.mock.method(adapters, 'orchestratedThreadState', () => null);
  t.mock.method(require('../../claudeville/services/usageQuota'), 'fetchUsage', () => null);
  const { detectCollisions } = workingSet;
  t.mock.method(workingSet, 'detectCollisions', (...args) => {
    state.detections++;
    return detectCollisions(...args);
  });
  delete require.cache[require.resolve('../../claudeville/server/watchManager')];
  const { createWatchManager } = require('../../claudeville/server/watchManager');
  const watch = createWatchManager({
    SERVER_IDENTITY: { version: 'test', bootId: 'test' },
    getClientCount: () => 1,
    isShuttingDown: () => false,
    claudeAdapter: { registryProcessChanged: () => false, registrySettled: () => false, getTeams: () => [] },
    serverPerf: { dirtyMarks: 0, reconciliations: 0, watchFailures: 0, watchFailureDetails: [] },
    wsBroadcast(message) {
      state.broadcasts.push(message);
      state.now += state.broadcastCost;
    },
    wsSend() {},
    recordBroadcast() {},
    sampleLinuxWatcherCount() {},
    recordWatchFailureDetail() {},
  });
  t.after(() => { watch.stopWatchTimers(); watch.clearWatchers(); });
  watch.sendUpgradeSnapshot({}, true);
  const tick = ms => {
    state.now += ms;
    t.mock.timers.tick(ms);
  };
  let revision = 0;
  // Each event changes the first row, so every delivered overlay is a frame.
  const overlay = (urgent = false, change = {}) => {
    state.live = [{ ...state.live[0], lastMessage: `event ${++revision}`, ...change }, ...state.live.slice(1)];
    watch.markProviderDataDirty({ kind: 'overlay', reason: 'hook-ingest', urgent }, null, { coalesce: false });
  };
  // Milliseconds from an ordinary event until its frame.
  const latency = () => {
    const before = state.broadcasts.length;
    overlay();
    for (let waited = 0; waited <= 2_000; waited += 10) {
      tick(waited ? 10 : 0);
      if (state.broadcasts.length > before) return waited;
    }
    return Infinity;
  };
  return { state, watch, tick, overlay, latency };
}

const roster = count => Array.from({ length: count }, (_, index) => ({
  sessionId: `s${index}`, provider: 'codex', turnState: 'working', lastActivity: START, project: '/work/repo',
  workingSet: [{ path: index < 2 ? 'shared.js' : `own-${index}.js`, op: 'write', at: START, source: 'hook' }],
}));

test('urgent overlay transitions flush at once inside an ordinary coalescing window', t => {
  const { state, tick, overlay } = watchFixture(t, roster(200));
  overlay();
  tick(0);
  assert.equal(state.broadcasts.length, 1, 'the first quiet event is delivered at once');

  tick(10);
  overlay();
  tick(50);
  assert.equal(state.broadcasts.length, 1, 'the next one is coalesced');
  overlay(true, { waitReason: 'approval' });
  tick(0);
  assert.equal(state.broadcasts.length, 2);
  assert.equal(state.broadcasts.at(-1).sessions[0].waitReason, 'approval');
  overlay(true, { waitReason: null });
  tick(0);
  assert.equal(state.broadcasts.length, 3, 'so does clearing it, right after another flush');
  tick(2_000);
  assert.equal(state.broadcasts.length, 3, 'the superseded timer does not fire again');
});

test('the ordinary window is 250 ms, and 750 ms for a large roster', async t => {
  for (const [count, expected] of [[149, 250], [150, 750]]) {
    await t.test(`${count} sessions`, tt => {
      const { state, tick, overlay, latency } = watchFixture(tt, roster(count));
      assert.equal(latency(), 0);
      assert.equal(latency(), expected);
      const before = state.broadcasts.length;
      for (let elapsed = 0; elapsed < 3_000; elapsed += 10) {
        overlay();
        tick(10);
      }
      assert.equal(state.broadcasts.length - before, 3_000 / expected, 'a steady stream is not starved');
    });
  }
});

test('a slow broadcast widens the window, which starts when that broadcast completes', t => {
  const { state, latency } = watchFixture(t, roster(2));
  state.broadcastCost = 60;
  assert.equal(latency(), 0);
  state.broadcastCost = 0;
  assert.equal(latency(), 750, 'none of the 60 ms counts towards the window');
  assert.equal(latency(), 250, 'a fast broadcast narrows it again');
});

test('collisions are recomputed only when an input of theirs changed', t => {
  const { state, tick, overlay } = watchFixture(t, roster(3));
  const flush = change => {
    overlay(true, change);
    tick(0);
    return state.broadcasts.at(-1).collisions;
  };
  const [edge] = flush();
  assert.deepEqual(edge.agents, ['s0', 's1']);
  const { detections } = state;
  for (let i = 0; i < 5; i++) assert.deepEqual(flush({ turnState: i % 2 ? 'working' : 'tool_pending', lastActivity: START + i }), [edge]);
  flush({ workingSet: structuredClone(state.live[0].workingSet) });
  assert.equal(state.detections, detections, 'an equal working set is not a change');

  assert.deepEqual(flush({ workingSet: [{ path: 'other.js', op: 'write', at: START, source: 'hook' }] }), []);
  assert.equal(state.detections, detections + 1);
  assert.equal(flush({ workingSet: [{ path: 'shared.js', op: 'write', at: START, source: 'hook' }] }).length, 1);

  // A finished row leaves the edge when its ten-minute grace ends, unchanged.
  assert.equal(flush({ turnState: 'awaiting_input', lastActivity: START }).length, 1);
  state.now = START + 10 * 60_000;
  assert.equal(flush().length, 1);
  state.now++;
  assert.deepEqual(flush(), []);
});
