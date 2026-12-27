import test from 'node:test';
import assert from 'node:assert/strict';

import { AgentManager, DEPARTED_AGENT_GRACE_MS } from '../../claudeville/src/application/AgentManager.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { getModelVisualIdentity } from '../../claudeville/src/presentation/shared/ModelVisualIdentity.js';

const T = 1_800_000_000_000;
const PROJECT = '/tmp/outcomes';

function commits(count, at, prefix = 'commit') {
    return Array.from({ length: count }, (_, index) => ({
        id: `${prefix}-${index}`, type: 'commit', project: PROJECT, success: true, completedAt: at,
    }));
}

function outcomeHarness(t) {
    const clock = { now: T };
    const manager = new AgentManager(new World(), null, { clock: () => clock.now });
    const outcomes = [];
    const off = eventBus.on('outcome:verified', outcome => outcomes.push(outcome));
    t.after(() => {
        off();
        manager.stop();
    });
    // A fresh array per scan models a wire delta and bypasses the scan cache.
    const scan = events => manager._noteVerifiedGitOutcomes({
        sessionId: 'burst', project: PROJECT, gitEvents: structuredClone(events),
    });
    return { clock, manager, outcomes, scan };
}

test('600 verified outcomes are never replayed by later scans', (t) => {
    const { clock, outcomes, scan } = outcomeHarness(t);
    const events = commits(600, T);
    scan(events);
    assert.equal(outcomes.length, 600);

    // Cover the live window, the key expiry and the time after both.
    for (const offset of [0, 1, 1_000, 9_999, 10_000, 29_999, 30_000, 60_000]) {
        clock.now = T + offset;
        scan(events);
        assert.equal(outcomes.length, 600, `replayed at +${offset} ms`);
    }
});

test('a later burst neither replays earlier live outcomes nor is lost', (t) => {
    const { clock, outcomes, scan } = outcomeHarness(t);
    const first = commits(600, T, 'first');
    scan(first);
    clock.now = T + 5_000;
    const second = commits(600, clock.now, 'second');
    scan([...first, ...second]);
    assert.equal(outcomes.length, 1_200);
    scan([...second, ...first]);
    assert.equal(outcomes.length, 1_200);
});

test('expired outcome keys are released, including after the clock is set back', (t) => {
    const { clock, manager, outcomes, scan } = outcomeHarness(t);
    scan(commits(600, T));
    assert.equal(manager._verifiedOutcomeKeys.size, 600);

    clock.now = T + 30_000;
    scan(commits(1, clock.now, 'later'));
    assert.equal(manager._verifiedOutcomeKeys.size, 1);

    clock.now = T - 3_600_000;
    scan(commits(1, clock.now, 'earlier'));
    assert.equal(manager._verifiedOutcomeKeys.size, 1);
    assert.equal(outcomes.length, 602);
});

test('the departure sweep removes a wave of villagers in one batch', (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let now = T;
    const world = new World();
    const manager = new AgentManager(world, null, { clock: () => now });
    const sessions = Array.from({ length: 40 }, (_, index) => ({
        sessionId: `wave-${index}`, provider: 'codex', status: 'active', turnState: 'working',
    }));
    manager.handleWebSocketMessage({ sessions });
    manager.handleWebSocketMessage({ sessions: [] });

    const removed = [];
    let batches = 0;
    const offs = [
        eventBus.on('agent:removed', agent => removed.push({ id: agent.id, batched: eventBus.isBatching })),
        eventBus.onBatchEnd(() => { batches++; }),
    ];
    t.after(() => {
        for (const off of offs) off();
        manager.stop();
    });

    manager.startDepartureSweep({ intervalMs: 1_000 });
    now += DEPARTED_AGENT_GRACE_MS;
    t.mock.timers.tick(1_000);

    assert.equal(world.agents.size, 0);
    assert.equal(removed.length, 40);
    assert.ok(removed.every(({ batched }) => batched));
    assert.equal(batches, 1);
    assert.equal(eventBus.isBatching, false);
});

test('character requests skip resident and in-flight sheets, and retry after a failure', async (t) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const browser = Object.assign(new EventTarget(), {
        location: { pathname: '/', search: '', hash: '', protocol: 'http:', host: 'localhost:4000', origin: 'http://localhost:4000' },
    });
    Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
    t.after(() => {
        if (original) Object.defineProperty(globalThis, 'window', original);
        else delete globalThis.window;
    });
    const { App } = await import('../../claudeville/src/presentation/App.js');
    let now = T;
    t.mock.method(Date, 'now', () => now);
    const agent = { id: 'sheet', provider: 'claude', model: 'claude-opus-4-1' };
    const spriteId = getModelVisualIdentity(agent.model, agent.effort, agent.provider, agent.id).spriteId;
    assert.match(spriteId, /^agent\./);

    const resident = new Set();
    const pending = [];
    const app = Object.assign(Object.create(App.prototype), {
        assets: {
            has: (id, { request = true } = {}) => {
                assert.equal(request, false, 'the residency check must not start a load');
                return resident.has(id);
            },
            requestCharacterAssets: t.mock.fn(() => new Promise(resolve => pending.push(resolve))),
        },
        _loadYamlParser: t.mock.fn(() => Promise.resolve()),
        _eventUnsubscribers: [],
    });
    t.after(() => { for (const off of app._eventUnsubscribers) off(); });
    app._bindCharacterAssetRequests();

    const settle = () => new Promise(resolve => setImmediate(resolve));
    const burst = () => { for (let i = 0; i < 100; i++) eventBus.emit('agent:updated', agent); };
    const parserCalls = () => app._loadYamlParser.mock.callCount();

    eventBus.emit('agent:added', agent);
    burst();
    await settle();
    assert.equal(parserCalls(), 1, 'one request while the sheet is in flight');
    assert.equal(app.assets.requestCharacterAssets.mock.calls[0].arguments[0], spriteId);

    pending.shift()(false);
    await settle();
    burst();
    assert.equal(parserCalls(), 1, 'a failed load backs off');
    now += 5_000;
    burst();
    await settle();
    assert.equal(parserCalls(), 2, 'a failed load is retried once');

    resident.add(spriteId);
    pending.shift()(true);
    await settle();
    burst();
    assert.equal(parserCalls(), 2, 'a resident sheet starts nothing');

    resident.clear();
    burst();
    assert.equal(parserCalls(), 3, 'a sheet dropped later can be requested again');
});
