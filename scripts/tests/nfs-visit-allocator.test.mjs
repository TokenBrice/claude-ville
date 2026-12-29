import assert from 'node:assert/strict';
import test from 'node:test';

import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { MAP_SIZE } from '../../claudeville/src/config/constants.js';
import { APPROACH_FILES, COMMAND_QUEUE, REST_SEATS } from '../../claudeville/src/config/townPlan.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { bucketAgents } from '../../claudeville/src/domain/services/SignalLedger.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { Pathfinder } from '../../claudeville/src/presentation/character-mode/Pathfinder.js';
import { VisitIntentManager } from '../../claudeville/src/presentation/character-mode/VisitIntentManager.js';
import { VisitTileAllocator } from '../../claudeville/src/presentation/character-mode/VisitTileAllocator.js';

const NOW = 1_800_000_000_000;
const keyOf = place => `${place.tileX},${place.tileY}`;

// A finite walkable district around the Forge runs out of standing room.
function district() {
    const grid = new Uint8Array(MAP_SIZE * MAP_SIZE);
    for (let y = 16; y < 36; y++) grid.fill(1, y * MAP_SIZE + 16, y * MAP_SIZE + 36);
    return new Pathfinder(grid);
}

function village(agents, { pathfinder = district(), tile = () => null } = {}) {
    const buildings = new Map(BUILDING_DEFS.map(def => [def.type, new Building(def)]));
    const agentSprites = agents.map((agent, i) => ({ agent, tile: tile(i) }));
    const allocator = new VisitTileAllocator().updateContext({ buildings, agentSprites, pathfinder });
    return { allocator, buildings, agentSprites };
}

function forgeBurst() {
    const agents = Array.from({ length: 500 }, (_, i) => ({ id: `worker-${i}`, status: AgentStatus.WORKING }));
    const { allocator, agentSprites } = village(agents);
    const requests = agentSprites.map(sprite => ({ sprite, agent: sprite.agent, intent: { source: 'tool', building: 'forge' } }));
    let start = performance.now();
    const places = allocator.allocateBuildingBatch('forge', requests, { now: NOW });
    const initialMs = performance.now() - start;
    const turnedAway = requests.filter((_, i) => !places[i]);
    start = performance.now();
    const retried = allocator.allocateBuildingBatch('forge', turnedAway, { now: NOW + 16 });
    return { allocator, requests, places, turnedAway, retried, initialMs, retryMs: performance.now() - start };
}

test('500 Forge workers settle in arrival order within budget, and an exhausted retry is nearly free', t => {
    const { places, turnedAway, retried, ...first } = forgeBurst();
    const placed = places.filter(Boolean);
    const line = placed.filter(place => place.line);
    assert.ok(turnedAway.length > 100, 'the district runs out of ground');
    assert.ok(places.slice(placed.length).every(place => place === null), 'only the tail is turned away');
    assert.deepEqual(retried, turnedAway.map(() => null));
    assert.equal(new Set(placed.map(keyOf)).size, placed.length, 'nobody shares a tile');
    assert.deepEqual(line.map(place => place.queueIndex), line.map((_, rank) => rank));
    // Spill ground fills in square rings around the end of the approach file.
    const tail = APPROACH_FILES.forge.at(-1);
    const rings = line.filter(place => place.slotId.startsWith('forge:spill:'))
        .map(place => Math.max(Math.abs(place.tileX - tail.tileX), Math.abs(place.tileY - tail.tileY)));
    assert.ok(rings.length > 100);
    assert.deepEqual(rings, rings.toSorted((a, b) => a - b));

    const runs = [first, ...Array.from({ length: 6 }, forgeBurst)];
    const median = field => runs.map(run => run[field]).sort((a, b) => a - b)[3];
    t.diagnostic(`Cold burst ${first.initialMs.toFixed(2)} ms, median ${median('initialMs').toFixed(2)} ms; median retry ${median('retryMs').toFixed(2)} ms`);
    assert.ok(median('initialMs') < 50, `initial median ${median('initialMs').toFixed(2)} ms exceeded 50 ms`);
    assert.ok(median('retryMs') < 10, `retry median ${median('retryMs').toFixed(2)} ms exceeded 10 ms`);
    assert.ok(median('retryMs') < median('initialMs') / 3, 'exhausted retry must stay a small fraction of initial burst');
});

test('a freed tile goes to the next visitor before any farther ground', () => {
    const { allocator, requests, places, turnedAway } = forgeBurst();
    const spilled = places.flatMap((place, i) => (place?.slotId.startsWith('forge:spill:') ? [i] : []));
    const [near, far] = [spilled[3], spilled.at(-3)];
    for (const i of [far, near]) assert.equal(allocator.release(requests[i].agent.id), true);
    const next = allocator.allocateBuildingBatch('forge', turnedAway.slice(0, 3), { now: NOW + 32 });
    assert.deepEqual(next.slice(0, 2).map(keyOf), [near, far].map(i => keyOf(places[i])));
    assert.equal(next[2], null);
});

test('a burst places the same workers whether it arrives as one batch or one by one', () => {
    const crew = i => ({
        id: `worker-${i}`, status: AgentStatus.WORKING, projectPath: `/repo/${i % 4}`, teamName: i % 3 ? 'crew' : null,
    });
    const tile = i => ({ tileX: 16 + i % 20, tileY: 16 + i % 7 });
    const run = split => {
        const { allocator, buildings, agentSprites } = village(Array.from({ length: 120 }, (_, i) => crew(i)), { tile });
        const requests = agentSprites.map(sprite => ({
            sprite, agent: sprite.agent, building: buildings.get('forge'), intent: { source: 'tool', building: 'forge' },
        }));
        const first = allocator.allocateBatch(requests.slice(0, 12), { now: NOW });
        const rest = requests.slice(12);
        const later = split ? rest.map(request => allocator.allocate(request, NOW + 1)) : allocator.allocateBatch(rest, { now: NOW + 1 });
        return [...first, ...later].map(({ reservationId, ...place }) => place);
    };
    assert.deepEqual(run(false), run(true));
});

test('Command ranks follow the NEEDS YOU order as petitioners join, leave and tie', () => {
    const agents = Array.from({ length: 60 }, (_, i) => ({
        id: `waiting-${i}`, awaitingSince: 1000 + (i * 37) % 23, status: AgentStatus.WAITING_ON_USER,
    }));
    const { allocator, agentSprites } = village(agents);
    const needsYou = () => bucketAgents(agentSprites.map(sprite => sprite.agent)).needsYou.map(agent => agent.id);
    const check = () => {
        const order = needsYou();
        assert.deepEqual(order.map(id => allocator.queueRank(id)), order.map((_, rank) => rank));
        return order;
    };
    const first = check();
    const places = allocator.allocateBatch(agentSprites.toReversed().map(({ agent }) => ({ agent, building: { commandQueue: true } })), { now: NOW });
    const byRank = places.toSorted((a, b) => a.queueIndex - b.queueIndex);
    assert.deepEqual(byRank.map(place => place.queueIndex), first.map((_, rank) => rank));
    assert.deepEqual(byRank.slice(0, COMMAND_QUEUE.slots.length).map(keyOf), COMMAND_QUEUE.slots.map(keyOf));
    assert.equal(new Set(places.map(keyOf)).size, places.length);

    // Statuses change in place, between context refreshes.
    const answered = agents.find(agent => agent.id === first[0]);
    answered.status = AgentStatus.WORKING;
    assert.equal(allocator.queueRank(answered.id), -1);
    assert.deepEqual(check(), first.slice(1));
    // One leaves as another joins: the count alone cannot tell.
    agents.find(agent => agent.id === first[1]).status = AgentStatus.IDLE;
    answered.status = AgentStatus.WAITING_ON_USER;
    answered.awaitingSince = 5000;
    assert.equal(check().at(-1), answered.id);
    // An unknown wait age ranks last.
    agentSprites.push({ agent: { id: 'a-newcomer', status: AgentStatus.WAITING_ON_USER } });
    allocator.updateContext({ agentSprites });
    assert.equal(allocator.queueRank('a-newcomer'), 59);
});

test('idle villagers take distinct seats by walking distance, and a wall reroutes the next one', () => {
    const grid = new Uint8Array(MAP_SIZE * MAP_SIZE).fill(1);
    const pathfinder = new Pathfinder(grid);
    const { allocator } = village([], { pathfinder });
    const source = { tileX: 20, tileY: 30 };
    const steps = () => allocator._walkSteps(source, REST_SEATS);
    for (const seat of REST_SEATS) {
        assert.equal(steps().get(keyOf(seat)), Math.max(Math.abs(seat.tileX - source.tileX), Math.abs(seat.tileY - source.tileY)));
    }
    const walled = grid.slice();
    for (let x = 0; x < MAP_SIZE; x++) walled[28 * MAP_SIZE + x] = 0;
    pathfinder.setGrid(walled);
    const north = REST_SEATS.filter(seat => seat.tileY < 28);
    assert.ok(north.length);
    for (const seat of north) assert.equal(steps().has(keyOf(seat)), false);
});

test('sessions sharing one git event list scan and normalize it once', () => {
    let reads = 0;
    const events = Array.from({ length: 600 }, (_, i) => {
        const event = { id: `commit-${i}`, type: 'commit', timestamp: NOW - i, message: `Commit ${i}` };
        Object.defineProperty(event, 'sessionId', { enumerable: true, get() { reads++; return `session-${i % 500}`; } });
        return event;
    });
    const agents = Array.from({ length: 500 }, (_, i) => ({
        id: `session-${i}`, status: 'working', projectPath: '/repo', gitEvents: events, lastSessionActivity: NOW,
    }));
    const manager = new VisitIntentManager({ now: () => NOW });
    const normalized = () => manager.getDiagnostics().gitReplayNormalized;
    manager.reconcile(agents, NOW);
    assert.equal(normalized(), 600);
    assert.ok(reads < events.length * 10, `${reads} owner reads for 500 carriers`);
    reads = 0;
    agents[3].lastSessionActivity = NOW + 250;
    manager.reconcile(agents, NOW + 250);
    assert.equal(manager.getDiagnostics().gitReplayCacheMisses, 2);
    assert.equal(normalized(), 600, 'another session moving on normalizes nothing');
    assert.equal(reads, 0);
    events.push({ id: 'push', type: 'push', success: false, sessionId: 'session-7', timestamp: NOW + 300 });
    manager.reconcile(agents, NOW + 500);
    assert.ok([...manager.intentsByAgent.get('session-7').values()].some(intent => intent.reason === 'failed-push-watch'));
    manager.dispose();
});

test('a memoized git event still follows the session fields it borrows', () => {
    const agent = { id: 'solo', status: 'working', projectPath: '/repo/a', lastSessionActivity: NOW, gitEvents: [{ id: 'c', type: 'commit', timestamp: 'unknown' }] };
    const manager = new VisitIntentManager({ now: () => NOW });
    const replay = now => manager._collectGitReplayWindow([agent], now).get('solo')[0].normalized;
    const first = replay(NOW);
    assert.deepEqual([first.timestamp, first.project], [NOW, '/repo/a']);
    agent.lastSessionActivity = NOW + 1000;
    agent.projectPath = '/repo/b';
    const second = replay(NOW + 1000);
    assert.deepEqual([second.timestamp, second.project], [NOW + 1000, '/repo/b']);
    manager.dispose();
});

test('a 500-worker renderer dispatch never turns a refusal into a work arrival', () => {
    for (const motionScale of [0, 1]) {
        const agents = Array.from({ length: 500 }, (_, i) => ({
            id: 'forge-' + i, status: 'working', currentTool: 'Edit', position: { tileX: 15, tileY: 15 },
        }));
        const { allocator, buildings } = village(agents);
        const getIntentForAgent = id => ({ id, building: 'forge', source: 'tool', priority: 80 });
        const host = Object.assign(Object.create(IsometricRenderer.prototype), {
            agentSprites: new Map(), visitTileAllocator: allocator, visitIntentManager: { getIntentForAgent },
            _getBuildingByType: type => buildings.get(type),
        });
        for (const agent of agents) {
            const sprite = new AgentSprite(agent, {
                getIntentForAgent, getBuilding: host._getBuildingByType, deferInitialTarget: true,
                allocateVisitTile: req => host._allocateVisitTile(req),
                releaseVisitReservation: id => allocator.release(id),
            });
            sprite.motionScale = motionScale;
            host.agentSprites.set(agent.id, sprite);
        }
        host._dispatchVisitSlotBatches(agents, Date.now(), { includePending: true });
        let refused = 0;
        for (const sprite of host.agentSprites.values()) {
            sprite._pickTarget();
            if (sprite._lastReservationId) continue;
            refused++;
            sprite.onArrive = () => assert.fail('refused visitor arrived');
            for (let i = 0; i < 10; i++) sprite.update(null);
            assert.equal(sprite.moving, false);
            assert.equal(sprite._lastTargetTile, null);
            assert.ok(sprite.waitTimer > 0);
        }
        assert.ok(refused > 100 && refused < 500);
    }
});

test('a new intent for the same building adopts the replacement reservation and renews it', () => {
    const agent = { id: 'reader', status: 'working', position: { tileX: 12, tileY: 12 } };
    const { allocator, buildings } = village([agent]);
    let intent = { id: 'first', source: 'tool', building: 'archive' };
    const sprite = new AgentSprite(agent, {
        deferInitialTarget: true, getIntentForAgent: () => intent, getBuilding: type => buildings.get(type),
        allocateVisitTile: req => allocator.allocate(req),
    });
    sprite._pickTarget();
    const first = sprite._lastReservationId;
    intent = { ...intent, id: 'second' };
    const [next] = allocator.allocateBuildingBatch('archive', [{ agent, sprite, intent }]);
    sprite.allocateVisitTile = () => next;
    sprite._adoptIntentWithoutRetarget(intent);
    assert.notEqual(first, next.reservationId);
    assert.equal(sprite._lastReservationId, next.reservationId);
    assert.equal(sprite._lastVisitMeta.slotId, next.slotId);
    assert.ok(allocator.renew(agent.id, null, sprite._lastReservationId));
});

test('ambient visitors do not spend work vacancies or set the batch capacity', () => {
    const agents = ['idle', 'working', 'working'].map((status, id) => ({ id: 'visitor-' + id, status }));
    const { allocator, buildings } = village(agents);
    const building = { ...buildings.get('forge'), visitCapacity: null, capacity: { ambient: 1, work: 2 } };
    const places = allocator.allocateBatch(agents.map((agent, i) => ({
        agent, building, intent: { source: i ? 'tool' : 'ambient', building: 'forge' },
    })));
    assert.ok(places.slice(1).every(place => place && !place.line && place.buildingCapacity === 2));
});

test('a refresh tick ranks Command once and a rest pass indexes all bodies once', t => {
    const agents = Array.from({ length: 500 }, (_, i) => ({
        id: 'visitor-' + i, status: AgentStatus.WAITING_ON_USER, awaitingSince: NOW - i,
    }));
    const { allocator, agentSprites } = village(agents, { pathfinder: new Pathfinder(new Uint8Array(1600).fill(1)) });
    const ranking = t.mock.method(allocator, '_refreshQueueRanking');
    for (const sprite of agentSprites) {
        allocator.allocate({ sprite, agent: sprite.agent, building: { commandQueue: true }, refreshTick: 1 }, NOW);
    }
    assert.equal(ranking.mock.callCount(), 1);
    agents.forEach(agent => { agent.status = AgentStatus.IDLE; });
    const index = t.mock.method(allocator, '_indexRestingSprites');
    const places = allocator.allocateBatch(agentSprites.map(sprite => ({
        sprite, agent: sprite.agent, building: { restSeats: true }, restAt: 'tavern',
    })), { now: NOW + 1 });
    assert.equal(index.mock.callCount(), 1);
    assert.ok(places.every(Boolean));
    assert.equal(new Set(places.map(keyOf)).size, places.length);
});
