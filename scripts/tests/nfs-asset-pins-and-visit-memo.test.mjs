import assert from 'node:assert/strict';
import test from 'node:test';

import { VISIT_OVERFLOW_TILES } from '../../claudeville/src/config/buildings.js';
import { APPROACH_FILES, COMMAND_QUEUE } from '../../claudeville/src/config/townPlan.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { AssetManager } from '../../claudeville/src/presentation/character-mode/AssetManager.js';
import { VisitTileAllocator } from '../../claudeville/src/presentation/character-mode/VisitTileAllocator.js';

const spill = { tileX: 0, tileY: 0 };
const work = { tileX: 27, tileY: 29 };
const shelterTile = APPROACH_FILES.archive[0];
const pathfinder = {
    isWalkable: (x, y) => [work, spill, shelterTile].some(tile => tile.tileX === x && tile.tileY === y),
};

function fullForge(t) {
    const building = { type: 'forge', visitCapacity: 1, visitTiles: [work] };
    const allocator = new VisitTileAllocator();
    const now = Date.now();
    const count = 1 + APPROACH_FILES.forge.length + VISIT_OVERFLOW_TILES.forge.length;
    const agentSprites = Array.from({ length: count + 1 }, (_, i) => ({
        agent: { id: 'worker-' + i, status: AgentStatus.WORKING },
    }));
    allocator.updateContext({ buildings: [building], agentSprites, pathfinder });
    const visit = (id, time = now) => allocator.allocate({ agent: { id, status: AgentStatus.WORKING }, building }, time);
    for (let i = 0; i < count; i++) assert.ok(visit(agentSprites[i].agent.id));
    const scans = t.mock.method(allocator, '_freeOverflowTiles');
    return { allocator, building, visit, scans, now, last: agentSprites.at(-1).agent.id };
}

test('an exhausted door skips the spill scan across visitors and ticks until a tile frees', t => {
    const { allocator, visit, scans, now, last } = fullForge(t);
    const held = visit(last);
    assert.equal(held.slotId, 'forge:spill:0,0');
    assert.equal(visit('unplaced'), null);
    assert.equal(scans.mock.callCount(), 2);
    allocator.updateContext();
    const samples = [];
    for (let i = 1; i <= 11; i++) {
        const start = performance.now();
        const result = visit('retry-' + i, now + i * 250);
        samples.push(performance.now() - start);
        assert.equal(result, null);
    }
    assert.equal(scans.mock.callCount(), 2);
    const median = samples.sort((a, b) => a - b)[5];
    t.diagnostic(`Median exhausted retry ${median.toFixed(3)} ms`);
    assert.ok(median < 2);
    assert.equal(visit(last).slotId, held.slotId, 'the spill owner can reclaim its own tile');
    assert.equal(visit('unplaced'), null);
    assert.equal(scans.mock.callCount(), 3, 'rebooking the same tile keeps the memo');
    assert.equal(allocator.release(last), true);
    assert.equal(visit('unplaced').slotId, held.slotId);
});

test('visit layout edits, capacity changes and expiry reopen an exhausted door', t => {
    const { allocator, building, visit, now, last } = fullForge(t);
    building.visitTiles.push(spill);
    assert.equal(visit(last), null);
    building.visitTiles.pop();
    assert.equal(visit(last).slotId, 'forge:spill:0,0');
    assert.equal(visit('extra'), null);
    building.visitCapacity = 100;
    assert.equal(visit('extra').line, false);
    building.visitCapacity = 1;
    assert.equal(visit('next'), null);
    const later = now + allocator.reservationTtlMs;
    for (const id of allocator.agentReservationIds.keys()) {
        if (id !== last) allocator.renew(id, allocator.reservationTtlMs * 2);
    }
    assert.equal(visit('next', later).slotId, 'forge:spill:0,0');
});

test('a tile released by another destination reopens the shared spill ground', t => {
    const { allocator, visit, last } = fullForge(t);
    const shelter = allocator.allocate({
        agent: { id: 'sheltered' }, role: 'shelter', building: { visitTiles: [spill] },
    });
    assert.equal(visit(last), null);
    assert.equal(allocator.releaseReservation(shelter.reservationId), true);
    assert.equal(visit(last).slotId, 'forge:spill:0,0');
    assert.equal(visit('next'), null);
    assert.ok(allocator.allocate({ agent: { id: last }, role: 'shelter', building: { visitTiles: [shelterTile] } }));
    assert.equal(visit('next').slotId, 'forge:spill:0,0');
});

test('Command keeps planned ranks available after exhausting the rest of the map', t => {
    const first = COMMAND_QUEUE.slots.length + COMMAND_QUEUE.overflow.length;
    const agentSprites = Array.from({ length: first + 3 }, (_, i) => ({
        agent: { id: 'waiting-' + i, awaitingSince: 1000 + i, status: AgentStatus.WAITING_ON_USER },
    }));
    const allocator = new VisitTileAllocator().updateContext({ agentSprites, pathfinder });
    const scans = t.mock.method(allocator, '_freeOverflowTiles');
    const ask = i => allocator.allocate({ agent: agentSprites[i].agent, building: { commandQueue: true } });
    assert.equal(ask(first + 2), null);
    assert.equal(ask(first + 1), null);
    assert.equal(scans.mock.callCount(), 1);
    assert.equal(ask(first).slotId, 'queue-plaza:' + first);
    assert.equal(ask(0).slotId, 'queue:0');
});

test('pressure retains world materials, atlas pages and active characters across repeated draws', t => {
    const manager = new AssetManager();
    t.after(() => manager.dispose());
    const image = () => ({ width: 8, height: 8, close: t.mock.fn() });
    const entries = [
        { id: 'building.forge', materialSidecar: true, surfaceSidecar: true, undersideSidecar: true },
        { id: 'building.forge.fire', emissiveSidecar: true },
        { id: 'prop.lantern', occluderSidecar: true, atlasFrame: { atlas: 'lamps', key: 'prop.lantern' } },
        { id: 'agent.active', materialSidecar: true },
        { id: 'agent.idle', materialSidecar: true },
    ];
    const retained = [];
    for (const entry of entries) {
        manager._entryById.set(entry.id, entry);
        manager.bitmaps.set(entry.id, image());
        for (const [channel, images] of manager.companions) {
            if (!entry[channel + 'Sidecar']) continue;
            const source = image();
            images.set(entry.id, source);
            if (entry.id !== 'agent.idle') retained.push([() => manager.getCompanion(entry.id, channel), source]);
        }
    }
    const channels = { albedo: 'base.png', material: 'material.png', emissive: 'light.png', occluder: 'height.png' };
    manager.manifest = { atlases: [{ id: 'world-pilot', ids: ['terrain.shore'], channels }, { id: 'lamps', channels }] };
    for (const atlas of manager.manifest.atlases) {
        manager.atlasMetadata.set(atlas.id, { width: 8, height: 8 });
        for (const channel of Object.keys(channels)) {
            const source = image();
            manager.atlasImages.set(atlas.id + ':' + channel, source);
            retained.push([() => manager.getAtlas(atlas.id, channel), source]);
        }
    }
    manager.retainProfileAssets('selected', ['agent.active'], { selected: true });
    manager._warmStrip = { id: 'agent.active', channels: { material: image() } };
    retained.push([() => manager._warmStrip?.channels.material, manager._warmStrip.channels.material]);
    const idle = manager.companions.get('material').get('agent.idle');
    const pressure = () => manager.evictUnpinnedOptionalSidecars({ highWaterEstimateBytes: 1 });
    assert.deepEqual(pressure().evicted, ['companion:material:agent.idle']);
    assert.equal(idle.close.mock.callCount(), 1);
    assert.deepEqual(pressure().evicted, []);
    for (const [read, source] of retained) {
        assert.equal(read(), source);
        assert.equal(source.close.mock.callCount(), 0);
    }
    assert.equal(manager._optionalReloads.size, 0);
});
