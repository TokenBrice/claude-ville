// Dense-roster hygiene of the World's simulation passes: compaction rites fire
// once, shared-file knots reduce each file once, the director scans the roster
// at its own cadence, and a crowd tab holds its cleared spot between scans.
import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import {
    ArrivalDepartureController,
    COMPACTION_RITE_WINDOW_MS,
} from '../../claudeville/src/presentation/character-mode/ArrivalDeparture.js';
import { drawCrowdClusterBadges } from '../../claudeville/src/presentation/character-mode/CrowdClusterOverlay.js';
import { RelationshipState, ambientFileKnots } from '../../claudeville/src/presentation/character-mode/RelationshipState.js';
import { VillageDirector } from '../../claudeville/src/presentation/character-mode/VillageDirector.js';

const T0 = 1_800_000_000_000;
const TICK_MS = 250;

function compaction(at) {
    return { at, trigger: 'auto', preTokens: 400_000, postTokens: 40_000, durationMs: 5000 };
}

function compactedAgents(count, base) {
    return Array.from({ length: count }, (_, i) => ({
        id: `agent-${i}`,
        compactions: [0, 1, 2, 3].map(n => compaction(base + n * 1000 + i)),
    }));
}

// One slow-systems tick, as IsometricRenderer._syncWave3LiveSystems drives it.
function observeAll(controller, agents, wallNow) {
    const started = [];
    for (const agent of agents) {
        started.push(...controller.observeAgentCompactions(agent, { x: 0, y: 0 }, { wallNow, now: wallNow - T0 }));
    }
    return started;
}

test('200 agents with 4 live compactions each play every rite once over 10 ticks', () => {
    const controller = new ArrivalDepartureController({ pageStartWallMs: T0 - 60_000 });
    const agents = compactedAgents(200, T0 - 10_000);
    controller.primeCompactions(agents.map(agent => ({ id: agent.id, compactions: [] })));

    const perTick = [];
    const ids = [];
    for (let tick = 0; tick < 10; tick++) {
        const started = observeAll(controller, agents, T0 + tick * TICK_MS);
        perTick.push(started.length);
        ids.push(...started.map(rite => rite.id));
        controller.update(tick * TICK_MS);
    }
    assert.deepEqual(perTick, [800, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(new Set(ids).size, 800);

    // A fifth compaction still plays, for its own agent only.
    agents[0].compactions = [...agents[0].compactions.slice(1), compaction(T0 + 2600)];
    assert.deepEqual(observeAll(controller, agents, T0 + 3000).map(rite => rite.id), [`agent-0:${T0 + 2600}`]);
});

test('200 agents already compacted at page load never play a rite', () => {
    const controller = new ArrivalDepartureController({ pageStartWallMs: T0 - 60_000 });
    const agents = compactedAgents(200, T0 - 10_000);
    controller.primeCompactions(agents);
    for (let tick = 0; tick < 10; tick++) {
        assert.deepEqual(observeAll(controller, agents, T0 + tick * TICK_MS), []);
    }
});

test('departed agents leave the compaction watermarks, and one that returns replays nothing', () => {
    const controller = new ArrivalDepartureController({ pageStartWallMs: T0 - 60_000 });
    controller.primeCompactions([]);
    const agents = compactedAgents(200, T0 - 10_000);
    assert.equal(observeAll(controller, agents, T0).length, 800);
    assert.equal(controller._newestCompactionAt.size, 200);

    // Gone from the roster, back while the rite window is still open.
    const stayer = { id: 'stayer', compactions: [compaction(T0 + 1000)] };
    observeAll(controller, [stayer], T0 + 90_000);
    assert.deepEqual(observeAll(controller, agents.slice(0, 1), T0 + 95_000), []);

    // Past the window nothing they compacted could play: they are forgotten.
    const later = T0 + COMPACTION_RITE_WINDOW_MS + 60_000;
    stayer.compactions.push(compaction(later - 1000));
    assert.equal(observeAll(controller, [stayer], later).length, 1);
    assert.deepEqual([...controller._newestCompactionAt.keys()], ['stayer']);
    assert.deepEqual(observeAll(controller, agents, later + 1000), []);
});

test('expired sigils, cues and returns leave in place and in order', () => {
    const controller = new ArrivalDepartureController();
    const { sigils, completionCues, orphanReturns } = controller;
    sigils.push(
        { id: 'a', startedAt: 0, duration: 100 },
        { id: 'b', startedAt: 0, duration: 900 },
        { id: 'c', startedAt: 0, duration: 100 },
        { id: 'd', startedAt: 0, duration: 500 },
    );
    completionCues.push({ id: 'e', startedAt: 0, duration: 100 });
    orphanReturns.push({ id: 'f', startedAt: 0, duration: 500 });
    controller.update(500);
    assert.equal(controller.sigils, sigils);
    assert.equal(controller.completionCues, completionCues);
    assert.equal(controller.orphanReturns, orphanReturns);
    assert.deepEqual(sigils.map(entry => entry.id), ['b', 'd']);
    assert.deepEqual(completionCues, []);
    assert.deepEqual(orphanReturns.map(entry => entry.id), ['f'], 'an entry lasts through its own duration');
});

// 31 crews of 16 (the server's cap per collision), 8 shared files each; every
// member carries its own copy of the crew's collisions, as AgentManager
// projects them.
function denseColliders({ onRead = null } = {}) {
    const sprites = [];
    for (let crew = 0; crew < 31; crew++) {
        const ids = Array.from({ length: 16 }, (_, i) => `c${crew}-a${i}`);
        const files = Array.from({ length: 8 }, (_, f) => {
            const observations = ids.map((agentId, i) => ({ agentId, op: i % 2 ? 'read' : 'write', at: T0 + crew * 100 + f * 10 + i }));
            return {
                path: `src/file-${f}.js`,
                project: `/work/${crew}`,
                kind: 'write-write',
                overlapKind: f % 2 ? 'concurrent' : 'recent',
                agents: ids,
                get observations() {
                    onRead?.();
                    return observations;
                },
            };
        });
        for (const id of ids) {
            const collisions = files.map(file => Object.defineProperties({}, Object.getOwnPropertyDescriptors(file)));
            sprites.push({ agent: { id, collisions }, x: 0, y: 0 });
        }
    }
    return sprites;
}

test('496 agents: ambientFileKnots reduces each shared file once, under 2 ms', () => {
    let reads = 0;
    const counted = denseColliders({ onRead: () => { reads += 1; } });
    assert.equal(counted.length, 496);
    const knots = ambientFileKnots(counted);
    assert.equal(knots.length, 3);
    assert.ok(knots.every(knot => knot.kind === 'write-write' && knot.overlapKind === 'concurrent'));
    assert.equal(knots[0].writers, 8);
    assert.ok(reads <= 31 * 8 * 4, `${reads} observation reads for ${31 * 8} files`);

    const sprites = denseColliders();
    let best = Infinity;
    for (let run = 0; run < 40; run++) {
        const start = performance.now();
        ambientFileKnots(sprites);
        best = Math.min(best, performance.now() - start);
    }
    assert.ok(best < 2, `ambientFileKnots took ${best.toFixed(2)} ms`);
});

test('the same path in two projects stays two files', () => {
    const shared = (project, ids) => ({
        path: 'src/a.js', project, kind: 'write-write', overlapKind: 'recent', agents: ids,
        observations: ids.map((agentId, i) => ({ agentId, op: 'write', at: i + 1 })),
    });
    const one = shared('/work/one', ['a', 'b']);
    const two = shared('/work/two', ['c', 'd']);
    const sprites = [['a', one], ['b', one], ['c', two], ['d', two]].map(([id, edge]) => ({ agent: { id, collisions: [{ ...edge }] } }));
    assert.deepEqual(ambientFileKnots(sprites).map(knot => [knot.aId, knot.bId].sort().join()).sort(), ['a,b', 'c,d']);
});

test('RelationshipState holds knots and squads until an input moves', t => {
    let reads = 0;
    const sprites = new Map(denseColliders({ onRead: () => { reads += 1; } }).map(sprite => [sprite.agent.id, sprite]));
    const lead = { id: 'lead', name: 'Lead' };
    const child = { id: 'child', name: 'Child', parentSessionId: 'lead' };
    const state = new RelationshipState({ agents: new Map([['lead', lead], ['child', child]]) });
    t.after(() => state.dispose());
    state.reconcile({ agentSprites: sprites });
    const { fileOverlap, squads } = state.getSnapshot();
    assert.equal(fileOverlap.knots.length, 3);
    assert.deepEqual(squads.map(row => [row.name, row.out, row.returned]), [['Lead', 1, 0]]);

    reads = 0;
    eventBus.emit('agent:updated', child);
    state.reconcile({ agentSprites: sprites });
    assert.equal(reads, 0, 'unchanged collisions are not read again');
    assert.equal(state.getSnapshot().fileOverlap, fileOverlap);
    assert.equal(state.getSnapshot().squads, squads);

    // A body behind its arrival, then a replaced collision list.
    const [loudest] = fileOverlap.knots;
    sprites.get(loudest.aId).isArrivalPending = () => true;
    state.reconcile({ agentSprites: sprites });
    assert.ok(state.getSnapshot().fileOverlap.knots.every(knot => knot.aId !== loudest.aId && knot.bId !== loudest.aId));
    for (const sprite of sprites.values()) sprite.agent.collisions = [];
    state.reconcile({ agentSprites: sprites });
    assert.equal(state.getSnapshot().fileOverlap, null);

    // Muster facts carried by an update alone: a rename, then a departure.
    lead.name = 'Prime';
    eventBus.emit('agent:updated', lead);
    assert.equal(state.getSquadRollups()[0].name, 'Prime');
    child.departedAt = T0;
    eventBus.emit('agent:updated', child);
    assert.deepEqual(state.getSquadRollups().map(row => [row.out, row.returned]), [[0, 1]]);
});

function directorFixture(t, count) {
    const agentSprites = new Map();
    for (let i = 0; i < count; i++) {
        const id = `v${i}`;
        agentSprites.set(id, {
            x: i, y: i, moving: true,
            agent: { id, name: id, status: AgentStatus.WORKING, targetBuildingType: 'forge' },
        });
    }
    const agents = new Map([...agentSprites].map(([id, sprite]) => [id, sprite.agent]));
    const forge = { type: 'forge', label: 'Forge', position: { tileX: 10, tileY: 10 }, width: 2, height: 2 };
    const director = new VillageDirector({ agents, buildings: new Map([['forge', forge]]) });
    t.after(() => director.dispose());
    let scans = 0;
    const scan = director._scanRoster;
    director._scanRoster = function counted(...args) {
        scans += 1;
        return scan.apply(this, args);
    };
    return {
        director,
        agentSprites,
        forge,
        update: now => director.update({ agentSprites }, 16, now),
        scans: () => scans,
    };
}

test('the director scans the roster at 4 Hz while its marks follow every frame', t => {
    const { director, agentSprites, forge, update, scans } = directorFixture(t, 200);
    const payloads = [];
    t.after(eventBus.on('village:director', payload => payloads.push(payload)));
    director.setSelectedBuilding(forge);
    const start = Date.now();
    for (let frame = 0; frame < 120; frame++) {
        for (const sprite of agentSprites.values()) sprite.x += 1;
        const snapshot = update(start + frame * 16);
        assert.equal(snapshot.selectedBuildingSignal.routes[0].from.x, agentSprites.get('v0').x);
    }
    assert.ok(scans() <= 10, `${scans()} scans in 1.9 s`);
    assert.equal(payloads.length, 3, 'village:director keeps its 650 ms beat');
    for (const payload of payloads) {
        assert.equal(payload.workCohorts[0].working, 200);
        assert.equal('teams' in payload, false);
    }
});

test('an agent that needs the operator reaches the director on the very next frame', t => {
    const { agentSprites, update, scans } = directorFixture(t, 200);
    const start = Date.now();
    update(start);
    update(start + 16);
    assert.equal(scans(), 1);
    const { agent } = agentSprites.get('v7');
    for (const status of [AgentStatus.WAITING_ON_USER, AgentStatus.ERRORED, AgentStatus.RATE_LIMITED]) {
        agent.status = status;
        const snapshot = update(start + 32);
        assert.deepEqual(snapshot.attentionAgents.map(entry => [entry.id, entry.status]), [['v7', status]]);
        assert.deepEqual(snapshot.incidents.map(entry => entry.agentId), ['v7']);
    }
    agent.status = AgentStatus.WORKING;
    assert.deepEqual(update(start + 48).attentionAgents, []);
    agentSprites.delete('v7');
    assert.equal(update(start + 64).workCohorts[0].total, 199, 'a body that leaves is never held');
});

test('biography tracking is bounded and sheds milestones before returns', t => {
    const { director } = directorFixture(t, 2);
    for (let i = 0; i < 30; i++) {
        eventBus.emit('subagent:completed', { parentId: 'v0', childId: 'v1' });
    }
    for (let i = 0; i < 3000; i++) {
        eventBus.emit('biography:updated', { identityKey: `id-${i}`, milestones: [{ id: 'first', label: 'First' }] });
    }
    assert.equal(director._pendingBiographyBanners.length, 24);
    assert.ok(director._pendingBiographyBanners.every(entry => entry.kind === 'return-banner'));
    assert.equal(director._seenBiographyMilestones.size, 1024);
});

test('a crowd tab reuses its cleared spot until its cluster, zoom or roster changes', t => {
    let clock = 1000;
    t.mock.method(performance, 'now', () => clock);
    let headReads = 0;
    const agentSprites = new Map();
    for (let i = 0; i < 40; i++) {
        agentSprites.set(`s${i}`, {
            agent: { id: `s${i}`, status: AgentStatus.WORKING },
            x: (i % 8) * 6 - 24, y: 640 + (i % 5) * 4,
            _headTopY() { headReads += 1; return this.y - 58; },
        });
    }
    const tabs = [];
    const ctx = new Proxy({}, {
        get: (target, key) => (key in target ? target[key]
            : key === 'translate' ? (x, y) => tabs.push([x, y])
                : key === 'getTransform' ? () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 })
                    : key === 'measureText' ? text => ({ width: text.length * 8 }) : () => {}),
        set: (target, key, value) => { target[key] = value; return true; },
    });
    const cluster = () => ({ id: '5,5', tileX: 20, tileY: 20, count: 40, statuses: { working: 40 }, dominantStatus: 'working' });
    let crowdStats = { clusters: [cluster()] };
    const cleared = (zoom = 1) => {
        headReads = 0;
        tabs.length = 0;
        drawCrowdClusterBadges(ctx, { crowdStats, agentSprites, zoom });
        return headReads > 0;
    };
    assert.equal(cleared(), true);
    const spot = [...tabs[0]];
    clock += 16;
    assert.equal(cleared(), false);
    assert.deepEqual(tabs[0], spot, 'the held spot keeps both coordinates');
    assert.equal(cleared(2), true, 'zoom');
    crowdStats = { clusters: [cluster()] };
    assert.equal(cleared(2), true, 'a new crowd summary');
    assert.equal(cleared(2), false);
    agentSprites.delete('s0');
    assert.equal(cleared(2), true, 'roster');
    clock += 125;
    assert.equal(cleared(2), true, 'age');
});
