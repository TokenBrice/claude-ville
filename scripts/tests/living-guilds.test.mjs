import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { MAP_SIZE } from '../../claudeville/src/config/constants.js';
import { SceneryEngine } from '../../claudeville/src/presentation/character-mode/SceneryEngine.js';
import { APPROACH_FILES } from '../../claudeville/src/config/townPlan.js';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { AgentEventStream } from '../../claudeville/src/presentation/character-mode/AgentEventStream.js';
import { drawWorktable } from '../../claudeville/src/presentation/character-mode/GuildFurniture.js';
import {
    levelSite, samePlace, sharedTables, workTogether, WORKTABLE_SITES,
} from '../../claudeville/src/presentation/character-mode/GuildWork.js';
import { LANDMARK_ACTIVITY_SCENE_CATEGORY as category, LandmarkActivity } from '../../claudeville/src/presentation/character-mode/LandmarkActivity.js';
import { setActiveMarkGovernor } from '../../claudeville/src/presentation/character-mode/MarkGovernor.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { drawSharedFileOverlapLabel } from '../../claudeville/src/presentation/character-mode/SharedFileKnot.js';
import { supportHeight, VILLAGE_SURFACES } from '../../claudeville/src/presentation/character-mode/SurfaceProjection.js';
import { VillageDirector } from '../../claudeville/src/presentation/character-mode/VillageDirector.js';
import { drawVillageDirectorOverlays } from '../../claudeville/src/presentation/character-mode/VillageDirectorOverlay.js';
import { standsOnFixture, VisitTileAllocator } from '../../claudeville/src/presentation/character-mode/VisitTileAllocator.js';

const NOW = 10_000_000;
const buildings = new Map(BUILDING_DEFS.map(b => [b.type, new Building(b)]));
const tools = { forge: 'Edit', archive: 'Read', command: 'Agent', taskboard: 'TodoWrite', portal: 'WebFetch', harbor: 'mcp__github__list' };

function worker(id, type = 'forge') {
    return {
        agent: { id, projectPath: '/src', status: 'working', currentTool: tools[type], teamName: 'Illuminators' },
        x: 20, y: 300, _faceBuilding(building, target) { this.facing = target; },
        _currentBridgeLift() {
            const p = this.behavior.targetTile;
            return supportHeight(p.tileX, p.tileY, VILLAGE_SURFACES);
        },
    };
}

function plant(sprite, type, place, reservationId = 'held') {
    Object.assign(sprite, tileToWorld(place), {
        behavior: { building: type, arrivedAt: NOW, targetTile: place },
        _lastVisitMeta: { reservationId }, _lastReservationId: reservationId,
        _lastVisitFacingPoint: { x: 1, y: 1 },
    });
    return sprite;
}

function ink() {
    return {
        pixels: [], globalAlpha: 1,
        save() {}, restore() {}, setLineDash() {}, beginPath() {}, moveTo() {}, stroke() {}, quadraticCurveTo() {},
        fillRect(x, y, w, h) {
            assert.ok([x, y, w, h].every(Number.isInteger));
            this.pixels.push([x, y, w, h, this.fillStyle]);
        },
    };
}

test('only a live dispatch issues a sealed letter, attached to the named child after landing', t => {
    const parent = worker('parent'), child = worker('child');
    child.agent.parentSessionId = parent.agent.id;
    child.x = 180;
    child._bodyBox = { top: -50, bottom: 0, left: -16, right: 16 };
    child._visualAnchorY = () => child.y - 48;
    const world = { buildings, agents: new Map([[parent.agent.id, parent.agent]]) };
    const director = new VillageDirector(world);
    const stream = new AgentEventStream(world);
    t.after(() => { stream.dispose(); director.dispose(); setActiveMarkGovernor(null); });
    const renderer = { agentSprites: new Map([['parent', parent], ['child', child]]) };
    const snapshot = now => director.update(renderer, 16, now);
    assert.deepEqual(snapshot(Date.now()).handoffs, [], 'kinship alone never replays a dispatch');
    world.agents.set('child', child.agent);
    eventBus.emit('agent:added', child.agent);
    const now = director.scenes.find(s => s.kind === 'summon').startedAt;
    child.isArrivalPending = () => true;
    assert.deepEqual(snapshot(now).handoffs, []);
    child.isArrivalPending = () => false;
    const draw = (age, motionScale = 1) => {
        const ctx = ink();
        drawVillageDirectorOverlays(ctx, { ...snapshot(now + age), motionScale }, 20);
        return ctx.pixels;
    };
    const seal = draw(1500);
    assert.ok(seal.some(([, , , , color]) => color === ART_RAMPS.clothCrimson[1]));
    assert.ok(seal.every(([x, y]) => x > 180 && x < 196 && y >= 228 && y < 238));
    assert.deepEqual(draw(80, 0), seal, 'reduced motion starts with the letter held still');
    assert.notDeepEqual(draw(800), seal);
    child.x += 10;
    assert.deepEqual(draw(1800), seal.map(([x, ...rest]) => [x + 10, ...rest]));
    assert.deepEqual(draw(2800), []);
    setActiveMarkGovernor({ admit: () => ({ draw: false }) });
    assert.deepEqual(draw(1600), [], 'the handoff governor also owns the letter');
    setActiveMarkGovernor(null);
    child.agent.signalStale = true;
    assert.deepEqual(draw(1600), []);
    child.agent.signalStale = false;
    child.agent.parentSessionId = 'someone-else';
    assert.deepEqual(draw(1600), []);
    child.agent.parentSessionId = 'parent';
    parent.x = child.x;
    parent.y = child.y - 48;
    assert.deepEqual(draw(1600), [], 'overlapping bodies have no clear recipient');
    parent.x = 20;
    parent.leaving = true;
    assert.deepEqual(draw(1600), []);
    parent.leaving = false;
    world.agents.delete('child');
    assert.deepEqual(draw(1600), [], 'removal beats the last drawn sprite');
});

test('a same-name fan-out preserves its distinct recipients within the scene cap', t => {
    const agentSprites = new Map([['lead', worker('lead')]]);
    const agents = new Map([['lead', agentSprites.get('lead').agent]]);
    const director = new VillageDirector({ agents, buildings });
    t.after(() => director.dispose());
    for (let i = 0; i < 12; i++) {
        const child = worker(String(i));
        child.agent.parentSessionId = 'lead';
        child.x += (i + 1) * 60;
        agentSprites.set(child.agent.id, child);
        agents.set(child.agent.id, child.agent);
        eventBus.emit('subagent:dispatched', { parentId: 'lead', childId: child.agent.id, ts: NOW });
    }
    const { handoffs } = director.update({ agentSprites }, 16, NOW + 1000);
    assert.equal(handoffs.length, 8);
    assert.equal(new Set(handoffs.map(h => h.to.id)).size, 8);
    assert.equal(new Set(handoffs.map(h => h.id)).size, 8);
});

test('an explicit team or two dated owners of one concurrent file, never project or proximity alone', () => {
    const a = worker('a').agent, b = worker('b').agent;
    assert.equal(workTogether(a, b, NOW), true);
    b.projectPath = '/other';
    assert.equal(workTogether(a, b, NOW), false);
    b.projectPath = a.projectPath;
    a.teamName = b.teamName = 'session-hidden';
    a.parentSessionId = b.parentSessionId = 'lead';
    assert.equal(workTogether(a, b, NOW), false);
    const edge = { path: 'file.js', project: '/src', agents: ['a', 'b', 'c'], overlapKind: 'concurrent',
        observations: [{ agentId: 'a', at: NOW, op: 'read' }, { agentId: 'b', at: NOW, op: 'read' },
            { agentId: 'c', at: NOW, op: 'write' }] };
    a.collisions = [edge];
    b.collisions = [edge];
    assert.equal(workTogether(a, b, NOW), false, 'a third writer cannot connect two readers');
    edge.observations[1].op = 'write';
    assert.equal(workTogether(a, b, NOW), true);
    assert.equal(workTogether(a, b, NOW + 60_001), false);
    assert.equal(workTogether(a, b, NOW - 1), false);
    edge.overlapKind = 'recent';
    assert.equal(workTogether(a, b, NOW), false);
    edge.overlapKind = 'concurrent';
    b.collisions = [];
    assert.equal(workTogether(a, b, NOW), false);
});

test('every board has two authored work positions, equal support, clear paving and a bounded group count', () => {
    const scenery = new SceneryEngine({ world: null, terrainSeed: 1, tileNoise: () => 0.5 });
    scenery.generateBridges();
    const grid = scenery.getWalkabilityGrid();
    const sprites = [];
    for (const site of WORKTABLE_SITES) {
        assert.ok(levelSite(site));
        const h = supportHeight(site.center.x, site.center.y, VILLAGE_SURFACES);
        // All four trestle feet need actual support, including the two
        // nearest the water on the Harbor quay.
        for (const a of site.wide ? [-17, 17] : [-7, 7]) {
            for (const b of [-6, 6]) {
                const x = site.center.x + a / 32, y = site.center.y + b / 32;
                assert.ok(grid[Math.round(y) * MAP_SIZE + Math.round(x)], site.building);
                assert.equal(supportHeight(x, y, VILLAGE_SURFACES), h);
            }
        }
        assert.equal(standsOnFixture(site.foot.x, site.foot.y), false);
        for (const place of [site.left, site.right]) {
            const slot = buildings.get(site.building).visitTiles.find(t => samePlace(t, place));
            assert.equal(slot.role, 'work');
            assert.equal(APPROACH_FILES[site.building].some(t => samePlace(t, place)), false);
            sprites.push(plant(worker(String(sprites.length), site.building), site.building, place));
        }
        assert.equal(sharedTables(sprites.slice(-2), NOW).length, 1);
    }
    const groups = sharedTables(sprites, NOW);
    assert.equal(groups.length, 3);
    assert.equal(new Set(groups.map(g => g.site.building)).size, 3);
});

test('the live auction and the activity layer agree about owners, position, facing and elevation', t => {
    for (const type of Object.keys(tools)) {
        const building = buildings.get(type);
        const sprites = [worker('a', type), worker('b', type)];
        const agentSprites = new Map(sprites.map(s => [s.agent.id, s]));
        const allocator = new VisitTileAllocator();
        allocator.updateContext({ buildings, agentSprites });
        const landmarkActivity = new LandmarkActivity({ world: { buildings } });
        t.after(() => { allocator.dispose(); landmarkActivity.dispose(); });
        const renderer = { agentSprites, visitTileAllocator: allocator, landmarkActivity };
        const allocations = allocator.allocateBuildingBatch(type, sprites.map(sprite => ({
            sprite, agent: sprite.agent, building, intent: { source: 'tool', building: type },
        })), { now: NOW });
        const reconcile = () => landmarkActivity.reconcile(sprites.map(s => s.agent), sprites, NOW);
        const boards = () => category.enumerate({ renderer, renderNow: NOW }).filter(d => d.payload.type === 'worktable');
        reconcile();
        assert.equal(boards().length, 0, 'reservations are not arrivals');
        sprites.forEach((s, i) => plant(s, type, allocations[i], allocations[i].reservationId));
        reconcile();
        const [board] = boards();
        assert.ok(board, type);
        assert.equal(board.payload.y, board.sortY - sprites[0]._currentBridgeLift());
        assert.deepEqual(sprites[0].facing, sprites[1].facing);
        const ctx = ink();
        category.canvasFallback(ctx, board, 1, { renderer });
        assert.ok(ctx.pixels.length > 100);
        const overlay = ink();
        category.canvasFallback(overlay, board, 2, { renderer, ungradedOverlay: true });
        assert.deepEqual(overlay.pixels, ctx.pixels);
        const s = sprites[0];
        for (const change of [{ moving: true }, { visitRole: 'queue' }, { x: s.x + 26 },
            { chatting: true }, { isArrivalPending: () => true }, { leaving: true }]) {
            const patched = { ...s, ...change };
            assert.equal(sharedTables([patched, sprites[1]], NOW).length, 0);
        }
        s.agent.signalStale = true;
        assert.equal(boards().length, 0);
        s.agent.signalStale = false;
        s.agent.currentTool = type === 'archive' ? 'Edit' : 'Read';
        assert.equal(boards().length, 0, 'new intent while still inside the arrival hold');
        s.agent.currentTool = tools[type];
        allocator.release('a');
        assert.equal(boards().length, 0);
        s.moving = true;
        reconcile();
        assert.deepEqual(sprites[1].facing, sprites[1]._lastVisitFacingPoint);
    }
});

test('no slot theft, skipped line or reassignment when a pair cannot fit', () => {
    const building = buildings.get('forge');
    const sprites = Array.from({ length: 6 }, (_, i) => worker(String(i)));
    const allocator = new VisitTileAllocator();
    allocator.updateContext({ buildings, agentSprites: sprites });
    const request = sprite => ({ sprite, agent: sprite.agent, building, intent: { source: 'tool', building: 'forge' } });
    const held = allocator.allocate({ ...request(sprites[0]), candidates: [building.visitTiles[1]] }, NOW);
    const results = allocator.allocateBuildingBatch('forge', sprites.slice(1).map(request), { now: NOW });
    assert.ok(results.every(r => !samePlace(r, held)));
    assert.ok(results.slice(0, 3).every(r => !r.line));
    assert.ok(samePlace(results[3], APPROACH_FILES.forge[0]));
    assert.ok(samePlace(results[4], APPROACH_FILES.forge[1]));
    assert.equal(allocator.agentReservationIds.get('0'), held.reservationId);
    allocator.dispose();
});

test('the two static worktable sizes keep readable folio, ink and wax in palette at whole pixels', () => {
    const colors = new Set(Object.values(ART_RAMPS).flat());
    for (const wide of [false, true]) {
        const ctx = ink();
        drawWorktable(ctx, { x: 0.4, y: -0.3, wide });
        assert.ok(ctx.pixels.every(([x, y, w, , color]) => colors.has(color) && x >= -30 && x + w <= 31 && y >= -40 && y < 20));
        const pixel = (x, y) => ctx.pixels.find(([left, top, w, h]) =>
            y === top && h === 1 && left <= x && x < left + w)?.[4];
        assert.equal(pixel(11, -25), ART_RAMPS.slate[0], 'quill stem in the inkwell');
        assert.deepEqual([14, 15, 16].map(x => pixel(x, -32)),
            [ART_RAMPS.slate[0], ART_RAMPS.blossomIvory[3], ART_RAMPS.slate[0]], 'outlined quill tip');
        assert.ok(ctx.pixels.some(p => p[4] === ART_RAMPS.surfGlow[0]));
        assert.ok(ctx.pixels.some(p => p[4] === ART_RAMPS.clothCrimson[1]));
    }
});

test('nearby file plates clear both lifted heads and retain each file count', () => {
    const site = WORKTABLE_SITES.find(s => s.building === 'archive');
    const left = plant(worker('a', 'archive'), 'archive', site.left);
    const right = plant(worker('b', 'archive'), 'archive', site.right);
    left._headTopY = () => left.y - 48 - 56;
    right._headTopY = () => right.y - 48 - 60;
    const agentSprites = new Map([['a', left], ['b', right]]);
    const knots = ['ledger.js', 'map.js'].map(basename => ({
        aId: 'a', bId: 'b', basename, kind: 'write-write', writers: 2,
    }));
    for (const threaded of [true, false]) {
        const anchors = [], lines = [];
        const ctx = {
            ...ink(), translate: (x, y) => anchors.push(y), scale() {}, getTransform: () => ({}),
            measureText: text => ({ width: text.length * 6 }), fillText: line => lines.push(line),
        };
        drawSharedFileOverlapLabel(ctx, { agentSprites, overlap: { knots }, zoom: 2, threaded });
        assert.ok(anchors[0] < Math.min(left._headTopY(), right._headTopY()));
        assert.ok(anchors[1] <= anchors[0] - 11);
        assert.deepEqual(lines, ['2 writers · ledger.js', '2 writers · map.js']);
    }
});

test('a new collaborator can take the free side of an occupied worktable without moving its owner', () => {
    const building = buildings.get('forge');
    const a = worker('a'), b = worker('b');
    const allocator = new VisitTileAllocator();
    allocator.updateContext({ buildings, agentSprites: [a, b] });
    const now = Date.now();
    const first = allocator.allocate({ agent: a.agent, sprite: a, building, candidates: [building.visitTiles[2]] }, now);
    plant(a, 'forge', first, first.reservationId);
    allocator.updateContext({ agentSprites: [a, b] });
    const second = allocator.allocate({ agent: b.agent, sprite: b, building, intent: { source: 'tool' } }, now);
    assert.ok(samePlace(second, building.visitTiles[1]));
    assert.equal(allocator.agentReservationIds.get('a'), first.reservationId);
    allocator.dispose();
});
