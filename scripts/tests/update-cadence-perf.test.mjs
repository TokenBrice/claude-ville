import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';

function makeRenderer() {
    const renderer = new IsometricRenderer({ agents: new Map(), buildings: new Map() });
    // This fixture drives the world directly, without mounting the browser UI.
    clearInterval(renderer._harborSemanticsTimer);
    return renderer;
}

test('periodic passes stay separate through missed frames and roster changes', (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const renderer = makeRenderer();
    const ticks = { visits: [], crowds: [], overlap: [], affinity: [], chronicle: [] };
    let elapsed = 0;
    renderer._updateVisitSystems = () => { ticks.visits.push(elapsed); return []; };
    renderer._summarizeCrowdClusters = () => ticks.crowds.push(elapsed);
    renderer._resolveStationaryOverlaps = () => ticks.overlap.push(elapsed);
    renderer._applyAffinityProximity = () => ticks.affinity.push(elapsed);
    renderer._updateChronicleSystems = () => ticks.chronicle.push(elapsed);
    const departures = renderer._completedDepartures;
    const steps = [16, 17, 17, 33, 17, 50];
    for (let frame = 0; elapsed < 10_100; frame++) {
        const dt = steps[frame % steps.length];
        elapsed += dt;
        now += dt;
        // Force a roster refresh on the first visit and again mid-run.
        if (frame === 0 || frame === 200) renderer._lastAgentCount = 1;
        renderer._update(dt);
        assert.equal(renderer._completedDepartures, departures);
    }
    const times = Object.values(ticks).flat();
    assert.equal(new Set(times).size, times.length, 'no two passes share an update');
    assert.equal(ticks.visits[0], 16);
    assert.equal(ticks.visits.length, 41);
    assert.equal(ticks.crowds.length, 42, 'two extra samples leave the 4 Hz phase intact');
    assert.equal(ticks.overlap.length, 24);
    assert.equal(ticks.affinity.length, 2);
    assert.ok(ticks.chronicle.length >= 10);
});

test('150 settled workers skip repeat auctions while urgent visits still batch immediately', () => {
    const renderer = makeRenderer();
    const now = Date.now();
    const allocator = renderer.visitTileAllocator;
    const intents = new Map();
    const batches = [];
    renderer.visitIntentManager = { getIntentForAgent: id => intents.get(id) };
    allocator.allocateBuildingBatch = (type, requests) => {
        batches.push([type, requests.map(request => request.agent.id)]);
    };
    for (const type of ['mine', 'portal']) renderer.world.buildings.set(type, { type });
    for (let i = 0; i < 150; i++) {
        const id = 'worker-' + i;
        const agent = { id, status: AgentStatus.WORKING };
        const building = i % 2 ? 'portal' : 'mine';
        renderer.world.agents.set(id, agent);
        intents.set(id, { id, building, priority: 80 });
        renderer.agentSprites.set(id, {
            agent, moving: false, waitTimer: 0, _lastIntentId: id, _lastBuildingType: building,
        });
        allocator.agentReservationIds.set(id, id);
        allocator.reservations.set(id, { buildingType: building, expiresAt: now + 30_000 });
    }
    const agents = [...renderer.world.agents.values()];
    for (let tick = 0; tick < 40; tick++) {
        assert.equal(renderer._dispatchVisitSlotBatches(agents, now + tick * 250), 0);
    }
    assert.deepEqual(batches, []);
    intents.get('worker-0').id = 'changed';
    renderer.agentSprites.get('worker-1')._lastBuildingType = 'mine';
    allocator.reservations.get('worker-2').expiresAt = now + 10_000;
    allocator.reservations.get('worker-3').line = true;
    allocator.reservations.delete('worker-4');
    renderer.agentSprites.get('worker-5').isArrivalPending = () => true;
    assert.equal(renderer._dispatchVisitSlotBatches(agents, now + 10_000), 5);
    assert.deepEqual(batches, [
        ['mine', ['worker-0', 'worker-2', 'worker-4']],
        ['portal', ['worker-1', 'worker-3']],
    ]);
    renderer._dispatchVisitSlotBatches([agents[5]], now + 10_000, { includePending: true });
    assert.deepEqual(batches.at(-1), ['portal', ['worker-5']]);
});

test('a full door keeps its FIFO line until a vacancy or a change of rank', () => {
    const renderer = makeRenderer();
    const now = Date.now();
    renderer.world.buildings.set('forge', {
        type: 'forge', visitCapacity: 1, visitTiles: [{ tileX: 10, tileY: 10, slotId: 'forge:0' }],
    });
    renderer.visitIntentManager = {
        getIntentForAgent: id => ({ id, building: 'forge', source: 'tool', priority: 80 }),
    };
    const agents = ['inside', 'first', 'second', 'third'].map(id => ({
        id, status: AgentStatus.WORKING, position: { tileX: 10, tileY: 8 },
    }));
    for (const agent of agents) {
        renderer.agentSprites.set(agent.id, { agent, _lastBuildingType: 'forge', _lastIntentId: agent.id });
    }
    const allocator = renderer.visitTileAllocator;
    allocator.updateContext({ buildings: renderer.world.buildings, agentSprites: renderer.agentSprites });
    const reservation = id => allocator.reservations.get(allocator.agentReservationIds.get(id));
    assert.equal(renderer._dispatchVisitSlotBatches(agents, now), 4);
    assert.equal(reservation('first').queueIndex, 0);
    assert.equal(reservation('second').queueIndex, 1);
    assert.equal(renderer._dispatchVisitSlotBatches(agents, now + 250), 0);
    for (const sprite of renderer.agentSprites.values()) sprite._lineAdvance = null;
    allocator.release('inside');
    const waiting = agents.slice(1).reverse();
    assert.equal(renderer._dispatchVisitSlotBatches(waiting, now + 500), 1);
    assert.equal(reservation('first').line, false, 'the head takes the vacancy immediately');
    assert.equal(renderer.agentSprites.get('first')._lineAdvance?.buildingType, 'forge');
    assert.equal(renderer.agentSprites.get('second')._lineAdvance, null);
    assert.equal(renderer._dispatchVisitSlotBatches(waiting, now + 750), 1);
    assert.equal(reservation('second').queueIndex, 0, 'the next visitor advances at the full door');
    assert.equal(renderer.agentSprites.get('second')._lineAdvance?.buildingType, 'forge');
    assert.equal(renderer._dispatchVisitSlotBatches(waiting, now + 1000), 1);
    assert.equal(reservation('third').queueIndex, 1);
    assert.equal(renderer._dispatchVisitSlotBatches(waiting, now + 1250), 0);
});

test('visit scratch follows the roster without mutating an in-flight Chronicle snapshot', async () => {
    const renderer = makeRenderer();
    const agent = { id: 'first', status: AgentStatus.IDLE };
    renderer.world.agents.set(agent.id, agent);
    const visits = renderer._updateVisitSystems();
    assert.deepEqual(visits, [agent]);
    let chronicle;
    renderer.trailRenderer = { async update(agents) {
        await Promise.resolve();
        chronicle = agents.slice();
    } };
    renderer._updateChronicleSystems();
    renderer.world.agents.clear();
    assert.equal(renderer._updateVisitSystems(), visits);
    assert.deepEqual(visits, []);
    await renderer.drainChronicleUpdates();
    assert.deepEqual(chronicle, [agent]);
});
