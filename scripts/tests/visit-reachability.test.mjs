import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILDING_DEFS, VISIT_OVERFLOW_TILES } from '../../claudeville/src/config/buildings.js';
import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../claudeville/src/config/constants.js';
import { AMBIENT_SCENIC_POINTS } from '../../claudeville/src/config/scenery.js';
import {
    APPROACH_FILES,
    COMMAND_QUEUE,
    COURTYARD_STANDS,
    PORTAL_SPAWN_TILE,
    REST_SEATS,
    REST_STANDS,
    VILLAGE_GATE,
} from '../../claudeville/src/config/townPlan.js';
import { Agent } from '../../claudeville/src/domain/entities/Agent.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { AgentSprite, QUAY_PLACES } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { GATE_ENTRY_LANES, IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { Pathfinder } from '../../claudeville/src/presentation/character-mode/Pathfinder.js';
import { tileToWorld, tileToWorldElevated } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { SceneryEngine } from '../../claudeville/src/presentation/character-mode/SceneryEngine.js';
import { VILLAGE_SURFACES } from '../../claudeville/src/presentation/character-mode/SurfaceProjection.js';
import VisitTileAllocator, { standsOnFixture } from '../../claudeville/src/presentation/character-mode/VisitTileAllocator.js';

// VB-5 / VB-15 — every standing place a body is sent to is reachable on foot
// from the village gate, on the walk grid the renderer actually builds: its
// own terrain noise (a flat-noise grid misdraws shore tiles), the real
// buildings and bridges, then the Pathfinder closed to the gate's component.

const noise = Object.create(IsometricRenderer.prototype);
const terrainSeed = [];
for (let y = 0; y < MAP_SIZE; y++) for (let x = 0; x < MAP_SIZE; x++) terrainSeed.push(noise._tileNoise(x, y));
const buildings = new Map(BUILDING_DEFS.map((def) => [def.type, new Building(def)]));
const scenery = new SceneryEngine({
    world: { buildings },
    terrainSeed,
    tileNoise: (x, y) => noise._tileNoise(x, y),
    smoothNoise: (x, y, scale) => noise._smoothNoise(x, y, scale),
});
scenery.generateBridges();
const ground = scenery.getWalkabilityGrid();
const pathfinder = new Pathfinder(ground.slice());
pathfinder.keepReachableFrom(VILLAGE_GATE.inside);
const bridgeTiles = scenery.getBridgeTiles();
const gate = pathfinder.nearestWalkable(VILLAGE_GATE.inside.tileX, VILLAGE_GATE.inside.tileY, 8);
const keyOf = (tile) => `${Math.round(tile.tileX)},${Math.round(tile.tileY)}`;

// Walkable ground no route from the gate reaches, closed for routing (VB-15):
// the shore tile under the pier lantern, and the north shore behind the
// farm's fences and the windmill. A new sealed pocket fails below.
const SEALED_POCKETS = Object.freeze([
    { label: 'the shore tile under the pier lantern', has: (x, y) => x === 25 && y === 22 },
    { label: 'the north shore behind the farm and the windmill', has: (x, y) => x <= 16 && y <= 7 },
]);

// AP-3 — the three harbor scenic points were repointed from open water onto
// the walk grid, so every loiter point asserts reachability like the rest.
function standingPlaces() {
    const places = [];
    const add = (tile, label) => places.push({ tileX: tile.tileX, tileY: tile.tileY, label });
    for (const def of BUILDING_DEFS) {
        add(def.entrance, `${def.type} entrance`);
        for (const tile of def.visitTiles || []) add(tile, `${def.type} visit slot`);
        for (const tile of VISIT_OVERFLOW_TILES[def.type] || []) add(tile, `${def.type} overflow slot`);
        for (const tile of APPROACH_FILES[def.type] || []) add(tile, `${def.type} approach file`);
        for (const tile of COURTYARD_STANDS[def.type] || []) add(tile, `${def.type} standing room`);
    }
    for (const seat of REST_SEATS) add(seat, `rest seat ${seat.id}`);
    for (const [room, stand] of Object.entries(REST_STANDS)) for (const tile of stand.tiles) add(tile, `${room} rest stand`);
    for (const point of AMBIENT_SCENIC_POINTS) add(point, `scenic point ${point.id}`);
    for (const slot of [...COMMAND_QUEUE.slots, ...COMMAND_QUEUE.overflow]) add(slot, 'command queue');
    add(VILLAGE_GATE.outside, 'gate arrival (outside)');
    add(PORTAL_SPAWN_TILE, 'portal arrival');
    return places;
}

function unreachable(place) {
    const tileX = Math.round(place.tileX);
    const tileY = Math.round(place.tileY);
    if (!pathfinder.isWalkable(tileX, tileY)) return 'blocked';
    const end = pathfinder.findPath(gate, { tileX, tileY }, bridgeTiles).at(-1);
    if (tileX === gate.tileX && tileY === gate.tileY) return null;
    return end?.tileX === tileX && end?.tileY === tileY ? null : 'unreachable';
}

test('the walk grid bodies route on is one component from the village gate (VB-15)', () => {
    assert.ok(gate, 'the village gate resolves to a walkable tile');
    const reached = new Set([keyOf(gate)]);
    const queue = [gate];
    for (let head = 0; head < queue.length; head++) {
        const { tileX: x, tileY: y } = queue[head];
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) {
            if (!pathfinder.isWalkable(x + dx, y + dy) || reached.has(`${x + dx},${y + dy}`)) continue;
            if (dx && dy && (!pathfinder.isWalkable(x + dx, y) || !pathfinder.isWalkable(x, y + dy))) continue;
            reached.add(`${x + dx},${y + dy}`);
            queue.push({ tileX: x + dx, tileY: y + dy });
        }
    }
    assert.equal(reached.size, pathfinder.walkableTiles.length, 'every routing node is reachable from the gate');
    for (let y = 0; y < MAP_SIZE; y++) {
        for (let x = 0; x < MAP_SIZE; x++) {
            if (ground[y * MAP_SIZE + x] !== 1 || pathfinder.isWalkable(x, y)) continue;
            assert.ok(SEALED_POCKETS.some((pocket) => pocket.has(x, y)), `${x},${y} is walkable ground in a new sealed pocket`);
        }
    }
});

test('every standing place is reachable on foot from the village gate (VB-5)', () => {
    const failures = [];
    for (const place of standingPlaces()) {
        const why = unreachable(place);
        if (why) failures.push(`${place.label} ${keyOf(place)} is ${why}`);
    }
    assert.deepEqual(failures, []);
});

test('a burst of readers and petitioners keeps faces clear and advances in wait order', () => {
    const paths = new Pathfinder(ground.slice(), { surfaceRegistry: VILLAGE_SURFACES });
    paths.keepReachableFrom(gate);
    const allocator = new VisitTileAllocator();
    const petitioners = Array.from({ length: 4 }, (_, i) => ({
        agent: { id: `wait-${i}`, status: 'waiting_on_user', awaitingSince: 1000 + i },
    }));
    allocator.updateContext({ buildings, pathfinder: paths, agentSprites: petitioners.toReversed() });
    const queue = petitioners.map(({ agent }, rank) => {
        const place = allocator.allocate({ agent, building: { commandQueue: true } });
        assert.equal(place.queueIndex, rank);
        assert.equal(keyOf(place), keyOf(COMMAND_QUEUE.slots[rank]));
        assert.equal(keyOf(paths.findPath(gate, place, bridgeTiles).at(-1)), keyOf(place));
        return place;
    });
    for (const [type, capacity] of [['archive', 6], ['command', 5]]) {
        const requests = Array.from({ length: capacity + 4 }, (_, i) => ({
            agent: { id: `${type}-${i}`, status: 'working', position: gate },
            intent: { source: 'tool', building: type, id: `intent-${i}` },
            building: buildings.get(type),
        }));
        const batch = items => allocator.allocateBatch(items, { now: 5000 });
        const places = batch(requests);
        const inside = places.slice(0, capacity);
        assert.ok(inside.every(place => !place.line && place.walkable));
        const projected = [...inside, ...queue].map(p => tileToWorldElevated(p.tileX, p.tileY));
        for (let i = 0; i < projected.length; i++) {
            const a = projected[i];
            for (const b of projected.slice(i + 1)) {
                assert.ok(Math.abs(a.x - b.x) >= 28 || Math.abs(a.y - b.y) >= 44,
                    `${type} hides a face at ${a.x},${a.y} behind ${b.x},${b.y}`);
            }
        }
        const line = requests.slice(capacity);
        assert.deepEqual(places.slice(capacity).map(keyOf), APPROACH_FILES[type].map(keyOf));
        const enRoute = requests.slice(0, capacity).map((request, i) => ({
            ...request, sprite: { moving: true, _lastVisitSlotId: inside[i].slotId, tile: gate },
        }));
        assert.deepEqual(batch(enRoute).map(keyOf), inside.map(keyOf), 'a slow tick keeps adopted routes');
        assert.deepEqual(batch(line.toReversed()).map(p => p.queueIndex), [3, 2, 1, 0]);
        allocator.release(requests[0].agent.id);
        const [late, head] = batch([line.at(-1), line[0]]);
        assert.ok(late.line && !head.line, 'the tail cannot bid past the head on a free slot');
    }
});

test('6, 12 and 24 simultaneous visitors keep distinct reachable destinations across a slow tick', () => {
    for (const type of ['archive', 'command']) for (const count of [6, 12, 24]) {
        const allocator = new VisitTileAllocator();
        const paths = new Pathfinder(ground.slice(), { surfaceRegistry: VILLAGE_SURFACES });
        paths.keepReachableFrom(gate);
        allocator.updateContext({ buildings, pathfinder: paths, bridgeTiles });
        const requests = Array.from({ length: count }, (_, i) => ({
            agent: { id: `${type}-${i}`, status: 'working', position: gate },
            intent: { source: 'tool', building: type, id: `intent-${i}` },
            building: buildings.get(type),
        }));
        const places = allocator.allocateBatch(requests, { now: 5000 });
        assert.equal(new Set(places.map(keyOf)).size, count, `${type}, ${count} visitors`);
        for (const place of places) {
            assert.equal(unreachable(place), null);
            assert.equal(bridgeTiles.has(keyOf(place)), false);
            if (count <= 12) assert.doesNotMatch(place.slotId, /:court:/);
        }
        const walking = requests.map((req, i) => ({
            ...req, sprite: { moving: true, _lastVisitSlotId: places[i].slotId, tile: gate },
        }));
        const after = allocator.allocateBatch(walking, { now: 5100 });
        assert.deepEqual(after.map(keyOf), places.map(keyOf));
    }
});

test('noon Tavern arrivals leave room for tankards and keep their assigned seats', () => {
    const allocator = new VisitTileAllocator();
    allocator.updateContext({ buildings, pathfinder });
    const sit = id => allocator.allocate({
        agent: { id, status: 'idle', position: gate }, building: { restSeats: true }, dayHour: 12,
    });
    const patrons = ['a', 'b', 'c'].map(sit);
    for (const [i, place] of patrons.entries()) {
        assert.equal(place.seat.building, 'tavern');
        for (const other of patrons.slice(i + 1)) {
            assert.ok(Math.abs(tileToWorld(place).x - tileToWorld(other).x) >= 44);
        }
    }
    assert.equal(sit('b').slotId, patrons[1].slotId);
});

test('Archive visitors walk or cut to the same reserved places and stay there', () => {
    const arrive = motionScale => {
        const allocator = new VisitTileAllocator();
        allocator.updateContext({ buildings, pathfinder });
        return Array.from({ length: 4 }, (_, i) => {
            const id = `reader-${i}`;
            const intent = { id, building: 'archive', source: 'tool', priority: 80 };
            const sprite = new AgentSprite({ id, status: 'working', currentTool: 'Read', position: { ...gate } }, {
                pathfinder, bridgeTiles, deferInitialTarget: true,
                getBuilding: type => buildings.get(type),
                getIntentForAgent: () => intent,
                allocateVisitTile: req => allocator.allocate(req),
            });
            sprite.motionScale = motionScale;
            sprite.setTilePosition(gate.tileX, gate.tileY);
            sprite._pickTarget();
            assert.ok(sprite.moving);
            const stop = tileToWorld(sprite._lastTargetTile);
            let frames = 0;
            while (sprite.moving && frames++ < 1800) sprite.update(null, 1000 / 60);
            assert.equal(sprite.moving, false);
            assert.equal(frames === 1, motionScale === 0);
            for (let frame = 0; frame < 10; frame++) sprite.update(null, 1000 / 60);
            assert.deepEqual({ x: sprite.x, y: sprite.y }, stop);
            return stop.x;
        });
    };
    const walking = arrive(1);
    assert.equal(new Set(walking).size, 4);
    assert.deepEqual(arrive(0), walking);
});

test('a final sidestep keeps its claim across frames and respects the last walk segment', () => {
    const renderer = Object.create(IsometricRenderer.prototype);
    renderer.gateTransits = new Map();
    renderer._localAvoidanceMetrics = {};
    const stop = tileToWorld(20, 20);
    const walker = (id, target) => ({
        agent: { id }, moving: true, _stepStartX: target.x - 8,
        x: target.x - 6, y: target.y, targetX: target.x, targetY: target.y,
        waypoints: [{ ...target }], _lastBuildingType: 'tavern',
    });
    const sitter = { ...tileToWorld(21, 21), visitRole: 'rest', moving: false };
    const first = walker('first', stop);
    // Only one side of this same-column collision can be reached.
    first._isScreenSegmentWalkable = (x0, y0, x1) => x1 < stop.x;
    renderer.agentSprites = new Map([['sitter', sitter], ['first', first]]);
    renderer._fanArrivals([first]);
    assert.ok(first.targetX <= stop.x - 28, 'moves clear of the sitter along the legal side');
    assert.deepEqual(first.waypoints.at(-1), first._fanTarget);
    const held = first._fanTarget;
    const next = walker('next', held);
    renderer.agentSprites.set('next', next);
    renderer._fanArrivals([next, first]);
    assert.equal(first._fanTarget, held);
    assert.notDeepEqual(next.waypoints.at(-1), held, 'a longer sidestep remains claimed beyond the approach radius');
    const count = renderer._localAvoidanceMetrics.fannedArrivals;
    renderer._fanArrivals([first, next]);
    assert.equal(renderer._localAvoidanceMetrics.fannedArrivals, count);
    for (const role of ['rest', 'queue']) {
        const fixed = { ...walker(role, stop), visitRole: role };
        renderer._fanArrivals([fixed]);
        assert.deepEqual(fixed.waypoints.at(-1), stop);
    }
    renderer.motionScale = 0;
    const still = walker('still', stop);
    renderer._fanArrivals([still]);
    assert.deepEqual(still.waypoints.at(-1), stop);
});

// VB-6 — the quay a finished session waits on (and a quay errand's stop) is
// reachable, standable quay ground that reads as no work: off every visit
// slot, overflow slot, approach file, rest seat, rest stand and queue place.
test('QUAY_PLACES stand on reachable quay ground off every slot and fixture (VB-6)', () => {
    const claimed = new Set(standingPlaces().filter((place) => !place.label.startsWith('scenic point')).map(keyOf));
    const failures = [];
    assert.ok(QUAY_PLACES.length >= 1);
    for (const place of QUAY_PLACES) {
        for (const tile of place.visitTiles) {
            const why = unreachable(tile);
            if (why) failures.push(`${place.type} ${keyOf(tile)} is ${why}`);
            if (claimed.has(keyOf(tile))) failures.push(`${place.type} ${keyOf(tile)} is a claimed standing place`);
            if (standsOnFixture((tile.tileX - tile.tileY) * TILE_WIDTH / 2, (tile.tileX + tile.tileY) * TILE_HEIGHT / 2)) {
                failures.push(`${place.type} ${keyOf(tile)} stands inside a fixture box`);
            }
        }
    }
    assert.deepEqual(failures, []);
});

// VB-5 — with the salt crates at the causeway's end, the two pier slots stand
// clear of every fixture box again, so the allocator hands them out.
test('the allocator hands out both Harbor pier slots (VB-5)', () => {
    const allocator = new VisitTileAllocator();
    allocator.updateContext({ buildings, agentSprites: [], pathfinder });
    const harbor = buildings.get('harbor');
    const taken = new Set();
    for (let i = 0; i < harbor.visitTiles.length + 4; i++) {
        const reservation = allocator.allocate({ agent: { id: `pier-${i}` }, building: harbor });
        if (reservation) taken.add(keyOf(reservation));
    }
    for (const pier of ['26,21', '27,21']) assert.ok(taken.has(pier), `the allocator uses the pier slot ${pier}`);
});

// AP-3 — the harbor scenic points were open water once; they now stand on
// the walk grid like every other loiter destination.
test('the water scenic points are reachable', () => {
    const failures = [];
    for (const point of AMBIENT_SCENIC_POINTS) {
        const why = unreachable(point);
        if (why) failures.push(`scenic point ${point.id} ${keyOf(point)} is ${why}`);
    }
    assert.deepEqual(failures, []);
});

test('a body the renderer places runs no route search in its constructor (VB-15)', () => {
    const allocator = new VisitTileAllocator();
    allocator.updateContext({ buildings, agentSprites: [], pathfinder });
    let searches = 0;
    const counting = Object.create(pathfinder);
    counting.findPath = (...args) => { searches++; return pathfinder.findPath(...args); };
    const options = {
        pathfinder: counting,
        bridgeTiles,
        getBuilding: (type) => buildings.get(type),
        allocateVisitTile: (request) => allocator.allocate({ ...request, building: request.building || buildings.get(request.intent?.building) }) || null,
        releaseVisitReservation: (id) => allocator.release?.(id),
        renewVisitReservation: (id) => allocator.renew?.(id),
        getRoadTiles: () => new Set(),
        getRoutingContext: () => ({ laneTiles: new Map(), ...allocator.getCongestionSnapshot() }),
        getDayHour: () => 15,
    };
    const agent = (id) => new Agent({ id, name: id, provider: 'claude', model: 'claude-sonnet-4-5', status: 'working', currentTool: 'Edit' });
    new AgentSprite(agent('placed'), { ...options, deferInitialTarget: true });
    assert.equal(searches, 0, 'the gate arrival picks its route, not the constructor');
    new AgentSprite(agent('standalone'), options);
    assert.ok(searches > 0, 'a standalone sprite still picks a target at once');
});

// Boot residents in the gate mouth: both gate entry lanes are centred on the
// arch axis (tileX 19.0), round onto walkable column 19, stay clear of the
// jamb masonry and the (18, 37) lantern fixture on exit, and finish the lane
// before any reroute so gate transit ends clear of the gatehouse.
test('a gate lane walk starts on its entry and finishes before the body reroutes', () => {
    const allocator = new VisitTileAllocator();
    const options = {
        pathfinder,
        bridgeTiles,
        getBuilding: (type) => buildings.get(type),
        allocateVisitTile: (request) => allocator.allocate({ ...request, building: request.building || buildings.get(request.intent?.building) }) || null,
        releaseVisitReservation: (id) => allocator.release?.(id),
        renewVisitReservation: (id) => allocator.renew?.(id),
        getRoadTiles: () => new Set(),
        getRoutingContext: () => ({ laneTiles: new Map(), ...allocator.getCongestionSnapshot() }),
        getDayHour: () => 15,
        deferInitialTarget: true,
    };
    const toWorld = (tileX, tileY) => ({
        x: (tileX - tileY) * TILE_WIDTH / 2,
        y: (tileX + tileY) * TILE_HEIGHT / 2,
    });
    assert.equal(pathfinder.isWalkable(20, 39), false, 'east masonry column 20,39 stays off the grid');
    assert.equal(GATE_ENTRY_LANES.length, 2);
    for (const lane of GATE_ENTRY_LANES) {
        const laneX = lane.tileX;
        assert.equal(pathfinder.isWalkable(Math.round(laneX), Math.round(lane.outsideY)), true, `${laneX}: entry rounds onto walkable ground`);
        const inside = toWorld(laneX, lane.insideY);
        assert.equal(standsOnFixture(inside.x, inside.y), false, `${laneX}: inside point clears gate lantern fixture`);
        const id = `lane-${laneX}`;
        const sprite = new AgentSprite(new Agent({
            id, name: id, provider: 'claude', model: 'claude-sonnet-4-5', status: 'working',
            currentTool: 'Edit', currentToolInput: { file_path: 'src/lane.js' },
        }), options);
        sprite.setTilePosition(laneX, lane.outsideY);
        sprite.walkStraightToTile(laneX, lane.insideY);
        const entry = toWorld(laneX, lane.outsideY);
        assert.ok(Math.hypot(sprite.x - entry.x, sprite.y - entry.y) < 0.01, `${laneX}: the walk starts on its entry`);
        let frames = 0;
        while (sprite.moving && frames++ < 600) {
            sprite.update(null, 1000 / 60);
            if (sprite.moving) {
                assert.ok(Math.hypot(sprite.targetX - inside.x, sprite.targetY - inside.y) < 0.01, `${laneX}: no reroute mid-lane`);
            }
        }
        assert.equal(sprite.moving, false, `${laneX}: the lane walk ends`);
        assert.ok(sprite.hasReachedTarget(), `${laneX}: on the lane's inside point`);
        // The renderer's hand-off at the arch (gate transit end): on to work.
        sprite.waitTimer = 0;
        sprite.update(null, 1000 / 60);
        assert.equal(sprite.moving, true, `${laneX}: then it walks on to its work`);
        assert.ok(Math.hypot(sprite.targetX - inside.x, sprite.targetY - inside.y) > 1, `${laneX}: toward its work`);
    }
});

test('instant arrivals prove both ends reachable and invalidate on a blocked path', () => {
    const grid = new Uint8Array(MAP_SIZE * MAP_SIZE);
    const start = { tileX: 3, tileY: 4 };
    const end = { tileX: 5, tileY: 4 };
    const middle = 4 * MAP_SIZE + 4;
    grid.fill(1, middle - 1, middle + 2);
    const paths = new Pathfinder(grid);
    assert.deepEqual(paths.instantTarget(start, end), end);
    assert.deepEqual(paths.instantTarget(end, start), start);
    grid[middle] = 0;
    assert.equal(paths.instantTarget(start, end), null);
    grid[middle] = 1;
    assert.deepEqual(paths.instantTarget(start, end), end);
    assert.equal(paths.instantTarget(start, { ...end, surfaceId: 'missing' }), null);
});

test('a messenger starting on a partner walks to an unoccupied shoulder before talking', () => {
    const person = id => new AgentSprite({ id, name: id, status: 'working', position: { tileX: 14, tileY: 19 } },
        { deferInitialTarget: true, isPointWalkable: () => true, chatPositionCost: (_, partner, x) => x > partner.x ? 70 : 0 });
    const sender = person('sender'), partner = person('recipient');
    sender.motionScale = 0;
    sender.startChat(partner);
    sender.update(null, 16);
    assert.ok(partner.x - sender.x >= 30);
    sender.update(null, 16);
    assert.equal(sender.chatting, true);
    assert.equal(partner.chatting, true);
});

test('departure outranks line advances, fresh intents and ordinary arrivals', () => {
    for (const line of [false, true]) for (const intent of [null, { id: 'new', building: 'forge' }]) {
        const agent = { id: 'leaving', status: 'working', currentTool: 'Edit', position: { ...gate } };
        const sprite = new AgentSprite(agent, { deferInitialTarget: true, getIntentForAgent: () => intent });
        sprite.setTilePosition(10, 10);
        sprite.leaving = true;
        sprite.walkToTile(11, 10);
        sprite._lastBuildingType = 'archive';
        if (line) sprite._lineAdvance = { buildingType: 'archive' };
        sprite._pickTarget = () => assert.fail('departure was rerouted');
        sprite.onArrive = () => assert.fail('an exit cannot trigger a work arrival');
        sprite.motionScale = 0;
        sprite.update(null);
        sprite.update(null);
        assert.equal(sprite.moving, false);
        assert.equal(sprite.x, tileToWorld(11, 10).x);
    }
});

test('a departed tableau frees its reservation once and a blocked gate has a deadline', () => {
    const agent = { id: 'done', status: 'working', position: { ...gate }, isDeparted: true };
    const released = [];
    const sprite = new AgentSprite(agent, {
        deferInitialTarget: true, releaseVisitReservation: id => released.push(id),
    });
    sprite._lastReservationId = 'reserved';
    sprite.update(null);
    sprite.update(null);
    assert.deepEqual(released, ['done']);
    assert.equal(sprite._lastReservationId, null);

    let settled = 0;
    const pending = { isArrivalPending: () => true, settleAtDestination: () => settled++ };
    const host = Object.assign(Object.create(IsometricRenderer.prototype), {
        _gateEntryQueue: [{ agent, sprite: pending, queuedAt: Date.now() - 5000 }],
        agentSprites: new Map([[agent.id, pending]]), gateTransits: new Map(),
        _gateLaneClear: () => false, _markSpritesDirty() {},
    });
    host._releaseGateEntries();
    assert.equal(settled, 1);
    assert.equal(host._gateEntryQueue.length, 0);
});

test('blocked steps throttle failed searches, then repick or complete the departure', t => {
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    for (const leaving of [false, true]) {
        let searches = 0, picks = 0, blocked = 0;
        const sprite = Object.assign(Object.create(AgentSprite.prototype), {
            pathfinder: { findPath: () => { searches++; return []; } },
            leaving, x: 0, y: 0, targetX: 32, targetY: 16, moving: true,
            _pathOptions: () => null, _pickTarget: () => picks++, _releaseVisitReservation() {},
            behavior: { recordBlocked: () => blocked++ },
        });
        for (let frame = 0; frame < 60 && sprite.moving; frame++, now += 16) sprite._rerouteAroundBlockedStep();
        assert.deepEqual([searches, blocked, picks], [3, 1, leaving ? 0 : 1]);
        assert.equal(sprite.hasReachedTarget(), true);
    }
});
