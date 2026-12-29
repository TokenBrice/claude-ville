import assert from 'node:assert/strict';
import test from 'node:test';
import { OUTCOME_AGGREGATE_MS, isAggregatedOutcome } from '../../claudeville/src/application/OutcomeSignals.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { BgmDirector } from '../../claudeville/src/presentation/shared/audio/BgmDirector.js';
import { CueGovernor } from '../../claudeville/src/presentation/shared/audio/CueGovernor.js';
import { CueKit } from '../../claudeville/src/presentation/shared/audio/cues/CueKit.js';
import { SignalDirector } from '../../claudeville/src/presentation/shared/audio/SignalDirector.js';
import { SignalRoute } from '../../claudeville/src/presentation/shared/audio/SignalRoute.js';

function makeRoute(t, agents = []) {
    const played = [];
    const route = new SignalRoute({
        world: { agents: new Map(agents.map(agent => [agent.id, agent])) },
        cues: {
            kit: { play: (kind, payload) => Boolean(played.push({ ...payload, kind })) },
            governor: {},
        },
    });
    t.after(() => route.dispose());
    route._subscribe();
    return { route, played };
}

test('shared scene and actionable events retain their details and dedupe in either order', (t) => {
    const { route, played } = makeRoute(t, [{ id: 'stale', signalStale: true }]);
    route.setOperatorLooking(id => id === 'ada');
    const agent = { id: 'ada', name: 'Ada', provider: 'codex' };
    eventBus.emit('village:scene', { kind: 'arrival', agent });
    eventBus.emit('team:gather', { teamName: 'Guild', members: ['ada', 'bram'] });
    eventBus.emit('chronicle:aurora', { reason: 'release' });
    eventBus.emit('chronicle:aurora', { reason: 'milestone' });
    eventBus.emit('distress:watchtower', { kind: 'errored', agent });
    eventBus.emit('attention:raised', { agentId: 'ada' });
    eventBus.emit('attention:raised', { agentId: 'bram', status: 'rate_limited' });
    eventBus.emit('distress:watchtower', { kind: 'rate_limited', agentId: 'bram' });
    eventBus.emit('distress:watchtower', { kind: 'recovered', agent });
    eventBus.emit('attention:raised', { agent, waitingCount: 2 });
    eventBus.emit('attention:raised', { agentId: 'stale' });
    eventBus.emit('village:scene', { kind: 'departure', agent });

    assert.deepEqual(played.map(cue => cue.kind), [
        'arrival', 'council', 'aurora', 'distress', 'limit', 'recovery', 'summons', 'departure',
    ]);
    assert.equal(played[0].announceOnly, true);
    assert.deepEqual(played[1].supersedes, ['ada', 'bram']);
    assert.equal(played[1].teamSize, 2);
    assert.equal(played[3].family, 'errors');
    assert.equal(played[4].family, 'quota');
    const summons = played[6];
    assert.equal(summons.level, 2);
    assert.equal(summons.waitingCount, 2);
    assert.equal(summons.label, 'Ada');
    assert.equal(summons.provider, 'codex');
    assert.equal(summons.announceOnly, undefined);
});

test('an empty first harbor state is no baseline: an old failed push stays silent', (t) => {
    const { played } = makeRoute(t);
    const failed = { project: 'village', failedPushes: 1, latestFailureAt: Date.now() - 60_000 };
    eventBus.emit('harbor:updated', []);
    eventBus.emit('harbor:updated', [failed]);
    assert.deepEqual(played, []);
    eventBus.emit('harbor:updated', [{ ...failed, failedPushes: 2 }]);
    assert.deepEqual(played.map(cue => cue.kind), ['pushFailed']);
});

test('shared outcomes track primed agents and play one cue per exact batch', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
    const parent = { id: 'ada', name: 'Ada', status: 'working' };
    const child = { id: 'bram', parentSessionId: 'ada' };
    const { played } = makeRoute(t, [parent]);
    eventBus.emit('agent:added', child);
    eventBus.emit('subagent:dispatched', { parentId: 'ada', childId: 'bram' });
    eventBus.emit('subagent:completed', { parentId: 'ada', childId: 'bram' });
    eventBus.emit('agent:removed', child);
    eventBus.emit('agent:updated', { ...parent, status: 'idle', lastTurnDurationMs: 120_000 });
    eventBus.emit('tool:result', { agentId: 'ada', exitCode: 0 });
    eventBus.emit('tool:result', { agentId: 'ada', exitCode: 2, building: 'forge' });
    eventBus.emit('tool:result', { agentId: 'ada', exitCode: 3 });
    eventBus.emit('outcome:verified', { kind: 'push', agentId: 'ada', project: 'village' });
    eventBus.emit('outcome:verified', { kind: 'push', agentId: 'bram', project: 'village' });
    eventBus.emit('outcome:verified', { kind: 'mended', agentId: 'ada' });
    eventBus.emit('outcome:verified', { kind: 'release', project: 'other', version: '1.0' });
    eventBus.emit('harbor:updated', [{ project: 'village', failedPushes: 0 }]);
    eventBus.emit('harbor:updated', [{ project: 'village', failedPushes: 1 }]);

    assert.deepEqual(played.map(cue => cue.kind), ['release', 'pushFailed']);
    t.mock.timers.tick(OUTCOME_AGGREGATE_MS);
    assert.deepEqual(played.map(({ kind, count }) => [kind, count]), [
        ['release', 1], ['pushFailed', 1], ['dispatch', 1], ['subagentReturn', 1],
        ['turnDone', 1], ['toolFailed', 1], ['push', 2], ['mended', 1],
    ]);
    assert.equal(played[0].version, '1.0');
    assert.equal(played[4].label, 'Ada');
    assert.equal(played[4].announceOnly, true);
    assert.ok(played.slice(2).every(cue => isAggregatedOutcome(cue.kind)));
    assert.equal(played[5].building, 'forge');
    assert.equal(played[6].repo, 'village');
    assert.equal(played[6].agentId, null);
});

function listenerCounts() {
    return Object.fromEntries([...eventBus.listeners].map(([event, listeners]) => [event, listeners.size]));
}

test('atmosphere expires after three seconds and dispose removes the route and its queued cues', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
    const baseline = listenerCounts();
    const { route, played } = makeRoute(t);
    route._subscribeAtmosphere();
    const subscribed = listenerCounts();
    route._subscribe();
    route._subscribeAtmosphere();
    assert.deepEqual(listenerCounts(), subscribed);

    const sky = { phase: 'night' };
    eventBus.emit('atmosphere:updated', sky);
    t.mock.timers.tick(2999);
    assert.equal(route._currentAtmosphere(), sky);
    assert.equal(route._atmosphereSource, 'world');
    t.mock.timers.tick(1);
    assert.notEqual(route._currentAtmosphere(), sky);
    assert.equal(route._atmosphereSource, 'local');

    eventBus.emit('outcome:verified', { kind: 'mended', agentId: 'ada' });
    route.dispose();
    route.dispose();
    assert.deepEqual(listenerCounts(), baseline);
    eventBus.emit('atmosphere:updated', { phase: 'day' });
    eventBus.emit('attention:raised', { agentId: 'ada' });
    t.mock.timers.tick(OUTCOME_AGGREGATE_MS);
    assert.equal(route._atmosphere, sky);
    assert.deepEqual(played, []);
});

test('director stop and destroy honor their boot and playback listener lifetimes', (t) => {
    const baseline = listenerCounts();
    const signals = new SignalDirector({ engine: { context: {}, transport: { resume() {} } } });
    const band = new BgmDirector({ engine: {} });
    t.after(() => {
        signals.destroy();
        band.destroy();
    });
    const boot = listenerCounts();
    signals.start();
    band.running = true;
    band._subscribe();
    assert.equal(eventBus.listeners.get('attention:raised').size, boot['attention:raised'] + 1);
    assert.equal(eventBus.listeners.get('atmosphere:updated').size, boot['atmosphere:updated'] + 1);
    signals.stop();
    band.stop();
    assert.deepEqual(listenerCounts(), boot);
    signals.destroy();
    band.destroy();
    assert.deepEqual(listenerCounts(), baseline);
});

test('a paused Town band leaves attention and its cooldown to the hidden wake', t => {
    const played = [];
    const options = { engine: { started: false }, cues: { kit: { play: kind => played.push(kind) } } };
    const signals = new SignalDirector(options);
    const bgm = new BgmDirector(options);
    t.after(() => { bgm.destroy(); signals.destroy(); });
    bgm.running = bgm.paused = true;
    bgm._subscribe();
    signals.setHidden(true);
    const wakes = [];
    signals.setHiddenSummonsHandler(payload => wakes.push(payload));
    eventBus.emit('attention:raised', { agentId: 'one' });
    options.engine.started = true;
    eventBus.emit('attention:raised', { agentId: 'two' });
    assert.deepEqual(played, []);
    assert.deepEqual(wakes.map(wake => wake.agentId), ['one', 'two']);
    for (const wake of wakes) signals.cue(wake.audioCueKind, wake);
    assert.deepEqual(played, ['summons', 'summons']);
});

test('a disconnected band rests, clears waiting and percussion, and schedules releases without a peal delay', t => {
    const a = { id: 'one', status: 'working', building: 'forge', lastSessionActivity: Date.now() };
    const engine = { now: () => 4, setAttention() {} };
    const governor = new CueGovernor();
    t.after(() => governor.destroy());
    const bgm = new BgmDirector({
        engine,
        cues: { governor, kit: new CueKit(engine, governor) },
        world: { agents: new Map([[a.id, a]]) },
        linkOk: () => false,
    });
    t.after(() => bgm.destroy());
    const events = [];
    bgm.running = true;
    bgm.player = {
        setBand: n => events.push(n), setWaiting: waiting => events.push(waiting),
        setWorkshopDensity: density => events.push(density), stop() {},
        playOccasion: (kind, options) => events.push([kind, options.at]),
    };
    bgm._applyWorkingSection();
    assert.equal(bgm._playOutcome({ kind: 'release' }), true);
    assert.equal(bgm._playOutcome({ kind: 'release' }), false, 'a second release on cooldown gets no fanfare');
    assert.deepEqual(events, [0, false, {}, ['release', 4]]);
    assert.equal(bgm.countsSnapshot().working, 0);
});
