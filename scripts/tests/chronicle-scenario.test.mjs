import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildChronicleScenario, loadChronicleScenario } from '../../claudeville/src/application/ChronicleScenario.js';
import { dayBounds } from '../../claudeville/src/application/ChronicleLog.js';
import { VILLAGE_GATE } from '../../claudeville/src/config/townPlan.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { releaseShadeField } from '../../claudeville/src/presentation/character-mode/ShadeField.js';
import { setFrameCastLighting, releaseFrameShade, stampCastFor } from '../../claudeville/src/presentation/character-mode/RakingLight.js';
import { HarborTraffic } from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import AgentSimulator from '../../claudeville/src/presentation/character-mode/__simfixture__/AgentSimulator.js';

test('Chronicle playback keeps the authored catalog lazy and simulator callers use materialized scenarios', () => {
    const root = fileURLToPath(new URL('../..', import.meta.url));
    const simulator = readFileSync(new URL(
        '../../claudeville/src/presentation/character-mode/__simfixture__/AgentSimulator.js', import.meta.url,
    ), 'utf8');
    assert.doesNotMatch(simulator, /^\s*import\s+(?:[\w*{},\s]+?\s+from\s*)?['"][^'"]*\/WorldScenarios\.js['"]/m);

    const rawIdStart = /\b(?:sim(?:\s*\(\s*\))?|agentSimulator)\s*\.\s*start\s*\(\s*(?:['"`]|(?:scenario)?[iI]d\b)/;
    for (const dir of ['claudeville/src', 'scripts']) {
        for (const entry of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
            if (!entry.isFile() || !/\.(?:[cm]?js|html)$/.test(entry.name)) continue;
            const path = join(entry.parentPath, entry.name);
            assert.doesNotMatch(readFileSync(path, 'utf8'), rawIdStart, relative(root, path));
        }
    }
    for (const rel of ['scripts/smoke/v3-environment-truth.mjs', 'scripts/audio/page/probe-app.js']) {
        const src = readFileSync(join(root, rel), 'utf8');
        assert.match(src, /await\s+loadAuthoredScenario\s*\(/, `${rel} must materialize authored scenarios before start()`);
    }
});

const bounds = dayBounds('2026-11-17');
const time = minute => bounds.lower + minute * 60_000;
const dayRows = {
    events: [
        { id: 'a0', ts: time(-1), kind: 'arrived', agentId: 'yesterday' },
        { id: 'a1', ts: time(1), kind: 'arrived', agentId: 'one', agentName: 'Reed', project: 'village' },
        { id: 'turn', ts: time(4), kind: 'completed', agentId: 'one' },
        { id: 'a2', ts: time(5), kind: 'waiting', agentId: 'two', provider: 'claude', lastMessage: 'never stored' },
        { id: 'a3', ts: time(8), kind: 'commit', agentId: 'git-repo', provider: 'git', project: 'village', sha: 'a123bde' },
        { id: 'a4', ts: time(10), kind: 'completed', sessionEndedAt: time(10), agentId: 'one' },
        { id: 'a5', ts: time(11), kind: 'push', agentId: 'one', project: 'village', outcome: 'rejected' },
        { id: 'a6', ts: time(100), kind: 'arrived', agentId: 'one', provider: 'codex' },
        { id: 'a7', ts: time(110), kind: 'departed', agentId: 'one' },
        { id: 'a8', ts: time(1440), kind: 'arrived', agentId: 'tomorrow' },
    ],
    samples: [
        { ts: time(6), agentId: 'one', tileX: 21, tileY: 20, model: 'gpt-6-sol' },
        { ts: time(3), agentId: 'one', tileX: 18, tileY: 19, model: 'gpt-6-astra' },
        { ts: time(2), agentId: 'one', tileX: 17, tileY: 19, model: 'gpt-6-astra', provider: 'codex' },
        { ts: time(12), agentId: 'one', tileX: 24, tileY: 24 }, // retained grace-period sample
        { ts: time(3), agentId: 'trail-only', provider: 'gemini', tileX: 2, tileY: 9 },
    ],
};

test('recorded day keeps observed positions and lifecycle, independent harbor events and silence', () => {
    const scenario = buildChronicleScenario(bounds, dayRows);
    assert.deepEqual(Object.keys(scenario), ['agents', 'timeline']);
    assert.deepEqual(scenario.agents, []);
    assert.doesNotMatch(JSON.stringify(scenario), /lastMessage|tomorrow|yesterday/);
    const world = new World();
    const sim = new AgentSimulator({ world, recordedDay: { ...bounds, scenario } });
    sim.start();
    const minute = sim.replayClock.duration * 60_000 / (bounds.upper - bounds.lower);
    sim.advanceReplay(1.5 * minute, false);
    assert.equal(world.agents.size, 1);
    assert.deepEqual({ ...world.agents.get('one').position }, VILLAGE_GATE.inside);
    assert.equal(world.agents.get('one').model, 'gpt-6-astra');
    assert.equal(world.agents.get('one').provider, 'codex');
    sim.advanceReplay(2 * minute, false);
    assert.deepEqual({ ...world.agents.get('one').position }, { tileX: 17, tileY: 19 });
    assert.equal(world.agents.get('one').model, 'gpt-6-astra');
    assert.equal(world.agents.get('trail-only').provider, 'gemini');
    sim.advanceReplay(5 * minute, false);
    assert.deepEqual(world.agents.get('one').position, { tileX: 21, tileY: 20 });
    assert.equal(world.agents.get('one').model, 'gpt-6-sol');
    assert.equal(world.agents.get('one').status, 'completed');
    const gate = world.agents.get('two');
    assert.equal(gate.status, 'waiting_on_user');
    assert.deepEqual({ ...gate.position }, VILLAGE_GATE.inside);
    assert.equal(gate.lastPrompt, null);
    assert.deepEqual(gate.messages, []);
    assert.equal(gate.projectPath, null);
    assert.equal(gate.isRecorded, true);
    assert.deepEqual(sim.pendingGit.map(e => e.type), ['commit']);
    assert.ok(!world.agents.has('git-repo'));
    sim.advanceReplay(4 * minute, false);
    assert.ok(!world.agents.has('one'));
    assert.equal(sim.pendingGit[1].status, 'rejected');
    assert.equal(sim.pendingGit[1].success, undefined);
    sim.advanceReplay(90 * minute, false);
    assert.deepEqual({ ...world.agents.get('one').position }, VILLAGE_GATE.inside);
    assert.equal(world.agents.get('one').model, 'unknown');
    sim.advanceReplay(90000, false);
    assert.equal(sim.replayClock.now, bounds.upper);
    assert.ok(!world.agents.has('one'));
    sim.stop();
    assert.equal(world.agents.size, 0);
});

test('reduced playhead holds both the authored timeline and sky, resumes without rewinding and stops at night', () => {
    const world = new World();
    const sim = new AgentSimulator({ world, timelapse: true, scenario: {
        agents: [], timeline: [{ ts: 2000, event: 'agent:add', agent: { id: 'arrival' } }],
    } });
    sim.start();
    const clock = sim.replayClock;
    assert.equal(sim._timers.length, 0);
    sim.advanceReplay(2999, true);
    assert.equal(clock.now, clock.start);
    assert.equal(world.agents.size, 0);
    sim.advanceReplay(1, true);
    assert.ok(clock.now > clock.start);
    assert.equal(world.agents.size, 1);
    sim.advanceReplay(200, false);
    const prior = clock.now;
    sim.advanceReplay(200, true);
    assert.equal(clock.now, prior);
    sim.advanceReplay(60_000, true);
    assert.equal(clock.now, clock.end);
    assert.ok(new Date(clock.end).getHours() >= 22);
    sim.stop();
});

test('the accelerated sun lets a shade job finish and admits at most one new direction a second', t => {
    const clock = { playhead: 0 };
    const renderer = { replay: { replayClock: clock } };
    globalThis.document = {};
    globalThis.requestIdleCallback = () => 1;
    t.after(() => {
        releaseFrameShade(renderer);
        releaseShadeField(renderer);
        delete globalThis.document;
        delete globalThis.requestIdleCallback;
    });
    const a = { shade: { key: 'dawn', color: [0, 1, 2] } };
    const b = { shade: { key: 'day', color: [2, 1, 0] } };
    setFrameCastLighting(a, renderer);
    const state = renderer._shadeFieldState;
    clock.playhead = 999;
    setFrameCastLighting(b, renderer);
    assert.equal(stampCastFor(b), a);
    assert.equal(state.want.shade, a.shade);
    clock.playhead = 1001;
    state.job = {};
    setFrameCastLighting(b, renderer);
    assert.equal(state.want.shade, a.shade);
    state.job = null;
    setFrameCastLighting(b, renderer);
    assert.equal(state.want.shade, b.shade);
    assert.equal(stampCastFor(a), b);
});

test('a recorded commit stays docked between sparse batches and sails on its recorded push', () => {
    const harbor = new HarborTraffic({});
    const feed = (events, ts) => harbor.reconcile([{ gitEvents: events }], ts, { incremental: true });
    const t = time(3);
    feed([{ id: 'c1', type: 'commit', sha: 'a123bde', project: 'village', timestamp: t }], t);
    const [id] = harbor.state.ships.keys();
    assert.ok(id);
    feed([], t + 500);
    assert.equal(harbor.state.ships.get(id)?.status, 'docked');
    feed([{ id: 'p1', type: 'push', success: true, project: 'village', timestamp: t + 1000 }], t + 1000);
    assert.equal(harbor.state.ships.get(id)?.status, 'departing');
    harbor.dispose();
});

test('rejects invalid dates before opening the Chronicle', async () => {
    for (const date of ['2026-02-30', '2026-00-00', '2026-1-1', '']) {
        await assert.rejects(loadChronicleScenario(date), { code: 'retold-date-invalid' });
    }
});

test('25 agents at 1 Hz for 24 hours produce at most one position per five minutes per agent', t => {
    function* samples() {
        for (let second = 0; second < 86_400; second++) {
            for (let i = 0; i < 25; i++) {
                yield { ts: bounds.lower + second * 1000, agentId: ids[i], tileX: i, tileY: second % 19, provider: 'codex' };
            }
        }
    }
    const ids = Array.from({ length: 25 }, (_, i) => 'session-' + i);
    const started = performance.now();
    const scenario = buildChronicleScenario(bounds, { events: [], samples: samples() });
    const elapsed = performance.now() - started;
    const bytes = Buffer.byteLength(JSON.stringify(scenario));
    t.diagnostic(`2,160,000 synthetic samples in ${Math.round(elapsed)} ms, ${scenario.timeline.length} steps, ${bytes} serialized bytes`);
    assert.equal(scenario.timeline.length, 25 * 288);
    assert.ok(bytes < 1024 * 1024);
});

test('a backward seek rebuilds the recorded cast, effort, positions and harbor batch from scratch', () => {
    const scenario = buildChronicleScenario(bounds, {
        events: [
            { ts: time(1), kind: 'arrived', agentId: 'one', model: 'gpt-6-astra', effort: 'high' },
            { ts: time(2), kind: 'commit', id: 'early', agentId: 'one' },
            { ts: time(5), kind: 'completed', agentId: 'one', effort: 'low' },
            { ts: time(6), kind: 'push', id: 'late', agentId: 'one' },
            { ts: time(7), kind: 'arrived', agentId: 'two' },
        ],
        samples: [{ ts: time(3), agentId: 'one', tileX: 7, tileY: 9 }],
    });
    const world = new World();
    const sim = new AgentSimulator({ world, recordedDay: { ...bounds, scenario } });
    sim.start();
    const minute = sim.replayClock.duration * 60_000 / (bounds.upper - bounds.lower);
    sim.advanceReplay(8 * minute, false);
    assert.equal(world.agents.get('one').effort, 'low');
    world.agents.get('one').position.tileX = 50;
    sim.advanceReplay(-4 * minute, false);
    assert.deepEqual([...world.agents.keys()], ['one']);
    assert.equal(world.agents.get('one').position.tileX, 7);
    assert.equal(world.agents.get('one').effort, 'high');
    assert.deepEqual(sim.pendingGit.map(event => event.id), ['early']);
    sim.advanceReplay(-10 * minute, false);
    assert.equal(sim.replayClock.elapsed, 0);
    assert.equal(sim.pendingGit.length, 0);
    assert.equal(world.agents.size, 0);
    sim.stop();
});

test('Retold loads the solar curve for the recorded local date via either injection signature', async t => {
    const { solarDayFor } = await import('../../claudeville/src/presentation/character-mode/SolarClock.js');
    const previous = { indexedDB: globalThis.indexedDB, IDBKeyRange: globalThis.IDBKeyRange };
    t.after(() => Object.assign(globalThis, previous));
    const request = result => {
        const req = { result };
        queueMicrotask(() => req.onsuccess?.());
        return req;
    };
    const sample = { agentId: 'one', tileX: 1, tileY: 2, ts: time(1) };
    globalThis.IDBKeyRange = { bound: lower => lower, lowerBound: id => id };
    globalThis.indexedDB = { open: () => request({
        objectStoreNames: { contains: name => name === 'trailSamples' },
        transaction() {
            const tx = { objectStore: () => ({
                index: () => ({
                    getKey: () => request('one'),
                    openKeyCursor: key => request(key ? null : { key: 'one' }),
                }),
                get: () => request(sample),
            }) };
            setImmediate(() => tx.oncomplete());
            return tx;
        },
        close() {},
    }) };
    const expected = buildChronicleScenario(bounds, { events: [], samples: [sample] },
        { solar: solarDayFor(new Date(bounds.lower)) });
    for (const options of [solarDayFor, { solarDayFor }]) {
        const result = await loadChronicleScenario('2026-11-17', options);
        assert.deepEqual(result.chapters, expected.chapters);
        assert.deepEqual(result.pins, expected.pins);
    }
});

test('recorded restarts clear consumed Harbor history before replay, including App stop/start seeks', t => {
    const scenario = buildChronicleScenario(bounds, { samples: [], events: [
        { ts: time(1), kind: 'commit', id: 'early', sha: 'abcd123', project: 'dock' },
        { ts: time(3), kind: 'commit', id: 'late', sha: 'def4567', project: 'dock' },
    ] });
    let harbor = new HarborTraffic();
    t.after(() => harbor.dispose());
    const resets = [];
    const sim = new AgentSimulator({
        world: new World(), recordedDay: { ...bounds, scenario },
        onRewind() {
            resets.push([sim.replayClock.elapsed, sim.pendingGit.length, harbor.state.ships.size]);
            harbor.dispose();
            harbor = new HarborTraffic();
        },
    });
    const minute = sim.replayClock.duration * 60_000 / (bounds.upper - bounds.lower);
    const advance = minutes => {
        sim.advanceReplay(minutes * minute, false);
        if (sim.pendingGit.length) {
            harbor.reconcile([{ gitEvents: sim.pendingGit.splice(0) }], Date.now(), { incremental: true });
        }
        return [...harbor.state.ships.values()].map(ship => ship.sha).sort();
    };
    sim.start();
    assert.deepEqual(advance(4), ['abcd123', 'def4567']);
    assert.deepEqual(advance(-2), ['abcd123']);
    sim.stop();
    sim.start();
    assert.deepEqual(advance(0), []);
    assert.equal(harbor.state.seenEventIds.size, 0);
    assert.deepEqual(advance(4), ['abcd123', 'def4567']);
    sim.stop();
    assert.deepEqual(resets, [[0, 0, 2], [0, 0, 1]]);
});
