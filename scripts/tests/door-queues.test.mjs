import test from 'node:test';
import assert from 'node:assert/strict';

import { AMBIENT_SCENIC_POINTS } from '../../claudeville/src/config/scenery.js';
import { BUILDING_DEFS, VISIT_OVERFLOW_TILES } from '../../claudeville/src/config/buildings.js';
import { APPROACH_FILES, COMMAND_QUEUE, COURTYARD_STANDS, REST_SEATS, REST_STANDS } from '../../claudeville/src/config/townPlan.js';
import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../claudeville/src/config/constants.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { bridgeCrossingTiles } from '../../claudeville/src/presentation/character-mode/MovementSteering.js';
import { squallShelter } from '../../claudeville/src/presentation/character-mode/CrowdRoutine.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { SceneryEngine } from '../../claudeville/src/presentation/character-mode/SceneryEngine.js';
import {
    overCapacityPenalty,
    standsOnFixture,
    VisitTileAllocator,
} from '../../claudeville/src/presentation/character-mode/VisitTileAllocator.js';

// W4.2 — door discipline: approach files, the ranked outer ring and the
// progressive over-capacity penalty.

const scenery = new SceneryEngine({ world: null, terrainSeed: 1, tileNoise: () => 0.5 });
scenery.generateBridges();
const grid = scenery.getWalkabilityGrid();
const walkable = (tileX, tileY) => Boolean(grid[tileY * MAP_SIZE + tileX]);
const keyOf = (place) => `${place.tileX},${place.tileY}`;
const rectOf = (def, part = { dx: 0, dy: 0, width: def.width, height: def.height }) => ({
    x0: def.x + part.dx, y0: def.y + part.dy, x1: def.x + part.dx + part.width - 1, y1: def.y + part.dy + part.height - 1,
});
const inside = (place, rect) => place.tileX >= rect.x0 && place.tileX <= rect.x1 && place.tileY >= rect.y0 && place.tileY <= rect.y1;
// A file step: along a tile axis away from the camera, or across the screen at one depth.
const LINE_STEPS = new Set(['0,-1', '-1,0', '1,-1', '-1,1']);

function town() {
    const buildings = new Map(BUILDING_DEFS.map((def) => [def.type, new Building(def)]));
    const allocator = new VisitTileAllocator();
    allocator.updateContext({ buildings, agentSprites: [], pathfinder: { isWalkable: walkable } });
    const visit = (id, type, source = 'tool') => allocator.allocate({
        agent: { id, status: 'working' },
        building: buildings.get(type),
        intent: { id: `intent-${id}`, source, building: type },
    });
    return { allocator, buildings, visit };
}

test('every landmark has an approach file of 4-8 places and a ranked outer ring', () => {
    for (const def of BUILDING_DEFS) {
        const file = APPROACH_FILES[def.type];
        const ring = VISIT_OVERFLOW_TILES[def.type];
        assert.ok(file, `${def.type} has an approach file`);
        assert.ok(file.length >= 4 && file.length <= 8, `${def.type} file holds ${file.length} places`);
        assert.ok(ring?.length >= 3, `${def.type} ring holds ${ring?.length} places`);
        assert.ok(file.length + ring.length >= 7, `${def.type} seats its 6th-12th waiting bodies on distinct places`);
    }
    assert.deepEqual(Object.keys(APPROACH_FILES).sort(), BUILDING_DEFS.map((def) => def.type).sort());
});

test('an approach file leaves the door and trails away from the camera, one tile per step', () => {
    for (const def of BUILDING_DEFS) {
        const file = APPROACH_FILES[def.type];
        const doorPlaces = [def.entrance, ...def.visitTiles];
        assert.ok(doorPlaces.some((tile) => Math.hypot(tile.tileX - file[0].tileX, tile.tileY - file[0].tileY) <= 2.5),
            `${def.type} file head stands by its door`);
        for (let index = 1; index < file.length; index++) {
            const step = `${file[index].tileX - file[index - 1].tileX},${file[index].tileY - file[index - 1].tileY}`;
            assert.ok(LINE_STEPS.has(step), `${def.type} file step ${index} is ${step}`);
        }
    }
});

test('no approach or ring place stands on a fixture, off the walk grid, in a footprint or on another standing place', () => {
    const others = new Map();
    const claim = (place, owner) => others.set(keyOf({ tileX: Math.round(place.tileX), tileY: Math.round(place.tileY) }), owner);
    REST_SEATS.forEach((seat) => claim(seat, `seat ${seat.id}`));
    [...COMMAND_QUEUE.slots, ...COMMAND_QUEUE.overflow].forEach((slot) => claim(slot, 'command petitioners'));
    AMBIENT_SCENIC_POINTS.forEach((point) => claim(point, `scenic ${point.id}`));
    const visitOwner = new Map();
    for (const def of BUILDING_DEFS) {
        for (const tile of def.visitTiles) visitOwner.set(keyOf(tile), { type: def.type, role: tile.role });
    }

    const seen = new Set();
    for (const def of BUILDING_DEFS) {
        const places = [
            ...APPROACH_FILES[def.type].map((place) => ({ place, kind: 'file' })),
            ...VISIT_OVERFLOW_TILES[def.type].map((place) => ({ place, kind: 'ring' })),
            ...(COURTYARD_STANDS[def.type] || []).map((place) => ({ place, kind: 'court' })),
        ];
        for (const { place, kind } of places) {
            const label = `${def.type} ${kind} ${keyOf(place)}`;
            assert.ok(Number.isInteger(place.tileX) && Number.isInteger(place.tileY), `${label} is a whole tile`);
            assert.ok(walkable(place.tileX, place.tileY), `${label} is walkable`);
            const world = { x: (place.tileX - place.tileY) * TILE_WIDTH / 2, y: (place.tileX + place.tileY) * TILE_HEIGHT / 2 };
            assert.equal(standsOnFixture(world.x, world.y), false, `${label} stands on a fixture`);
            for (const obstacle of BUILDING_DEFS) {
                assert.ok(!inside(place, rectOf(obstacle)), `${label} sits in ${obstacle.type}'s footprint`);
                for (const exclusion of obstacle.walkExclusion) {
                    assert.ok(!inside(place, rectOf(obstacle, exclusion)), `${label} sits in ${obstacle.type}'s walk exclusion`);
                }
            }
            assert.ok(!seen.has(keyOf(place)), `${label} is claimed twice`);
            seen.add(keyOf(place));
            assert.ok(!others.has(keyOf(place)), `${label} is ${others.get(keyOf(place))}'s place`);
            const visit = visitOwner.get(keyOf(place));
            assert.equal(visit, undefined, `${label} duplicates ${visit?.type}'s visit tile`);
        }
    }
});

test('the over-capacity penalty is progressive and tells the 6th body from the 11th', () => {
    assert.equal(overCapacityPenalty(0), 0);
    for (let over = 1; over < 8; over++) {
        const step = overCapacityPenalty(over + 1) - overCapacityPenalty(over);
        assert.ok(step > overCapacityPenalty(over) - overCapacityPenalty(over - 1), `penalty grows faster past ${over}`);
    }
    // Five slots: the 6th body is one over capacity, the 11th six over.
    const { allocator } = town();
    const score = (buildingOccupancy) => allocator._scoreSlot({
        slot: { tileX: 23, tileY: 30, slotId: 'probe', capacity: 99 },
        agentId: 'probe',
        buildingType: 'probe',
        sourceTile: null,
        buildingCapacity: 5,
        buildingOccupancy,
        existingReservation: null,
        intent: null,
        now: Date.now(),
    });
    const sixth = score(5);
    const eleventh = score(10);
    assert.equal(sixth.overBuildingCapacity, 1);
    assert.equal(eleventh.overBuildingCapacity, 6);
    assert.ok(eleventh.score - sixth.score >= overCapacityPenalty(6) - overCapacityPenalty(1));
    assert.ok(eleventh.score > 30 * overCapacityPenalty(1), 'the 11th costs far more than six 6ths');
});

test('a full landmark lines waiting visitors up by arrival, facing the door', () => {
    const { visit } = town();
    const file = APPROACH_FILES.forge;
    const entrance = BUILDING_DEFS.find((def) => def.type === 'forge').entrance;
    for (const id of ['w1', 'w2', 'w3', 'w4']) assert.equal(visit(id, 'forge').line, false, `${id} goes in`);
    const waiting = ['q1', 'q2', 'q3'].map((id) => visit(id, 'forge'));
    waiting.forEach((place, rank) => {
        assert.equal(place.line, true);
        assert.equal(place.queueIndex, rank);
        assert.deepEqual([place.tileX, place.tileY], [file[rank].tileX, file[rank].tileY]);
        assert.equal(place.slotId, `forge:line:${rank}`);
    });
    assert.deepEqual(waiting[0].facingPoint, { x: entrance.tileX, y: entrance.tileY }, 'the head faces the door');
    assert.deepEqual(waiting[1].facingPoint, { x: file[0].tileX, y: file[0].tileY }, 'a later place faces the one ahead');
    // Asking again keeps a place: arrival order, not asking order.
    assert.equal(visit('q3', 'forge').queueIndex, 2);
    assert.equal(visit('q2', 'forge').queueIndex, 1);
    // An idle stroller never joins the line.
    assert.equal(visit('stroller', 'forge', 'ambient').line, false);
});

test('a freed slot goes to the head, the line steps up, and newcomers join the back', () => {
    const { allocator, visit } = town();
    const file = APPROACH_FILES.forge;
    for (const id of ['w1', 'w2', 'w3', 'w4', 'q1', 'q2', 'q3']) visit(id, 'forge');
    allocator.release('w1');
    assert.equal(visit('q2', 'forge').queueIndex, 1, 'the second does not jump the head');
    const head = visit('q1', 'forge');
    assert.equal(head.line, false, 'the head goes in');
    assert.ok(!file.some((place) => place.tileX === head.tileX && place.tileY === head.tileY));
    const second = visit('q2', 'forge');
    assert.equal(second.queueIndex, 0, 'the second steps up');
    assert.deepEqual([second.tileX, second.tileY], [file[0].tileX, file[0].tileY]);
    assert.deepEqual([visit('q3', 'forge').tileX], [file[1].tileX]);
    allocator.release('w2');
    const late = visit('late', 'forge');
    assert.equal(late.line, true, 'a newcomer waits behind the line even with a slot free');
    assert.equal(late.queueIndex, 2);
});

test('the 6th-12th bodies at Command land on distinct authored places; its petitioners keep their queue', () => {
    const { allocator, buildings, visit } = town();
    const places = [];
    for (let index = 1; index <= 13; index++) places.push(visit(`c${index}`, 'command'));
    assert.ok(places.slice(0, 5).every((place) => !place.line), 'five go in');
    const waiting = places.slice(5, 12);
    const authored = [...APPROACH_FILES.command, ...VISIT_OVERFLOW_TILES.command].map(keyOf);
    assert.deepEqual(waiting.map(keyOf), authored.slice(0, 7));
    assert.deepEqual(waiting.map((place) => place.slotId), [
        'command:line:0', 'command:line:1', 'command:line:2', 'command:line:3',
        'command:ring:0', 'command:ring:1', 'command:ring:2', 'command:ring:3',
    ].slice(0, waiting.length));
    assert.equal(places[12].line, true, 'past the ring the 13th still waits, on a scored slot');
    assert.ok(!authored.includes(keyOf(places[12])));
    // The Harbor quay slots belong to its line, never to a scored visit.
    const harborSlots = allocator._candidateTiles({ building: buildings.get('harbor'), buildingType: 'harbor', candidates: null });
    for (const place of APPROACH_FILES.harbor) {
        assert.ok(!harborSlots.some((slot) => slot.tileX === place.tileX && slot.tileY === place.tileY), `${keyOf(place)} is the line's`);
    }
    assert.equal(COMMAND_QUEUE.slots.length, 12);
});

test('AG-7: the petitioners\' line stays on Command\'s forecourt, off every bridge and standing place', () => {
    const bridges = scenery.getBridgeTiles();
    const others = new Map();
    const claim = (place, owner) => others.set(keyOf(place), owner);
    REST_SEATS.forEach((seat) => claim(seat, `seat ${seat.id}`));
    Object.values(REST_STANDS).forEach((room) => room.tiles.forEach((tile) => claim(tile, 'rest stand')));
    AMBIENT_SCENIC_POINTS.forEach((point) => claim({ tileX: Math.round(point.tileX), tileY: Math.round(point.tileY) }, `scenic ${point.id}`));
    for (const def of BUILDING_DEFS) {
        APPROACH_FILES[def.type].forEach((place) => claim(place, `${def.type} file`));
        VISIT_OVERFLOW_TILES[def.type].forEach((place) => claim(place, `${def.type} ring`));
    }
    const places = [...COMMAND_QUEUE.slots, ...COMMAND_QUEUE.overflow];
    const seen = new Set();
    for (const place of places) {
        const label = `petitioner place ${keyOf(place)}`;
        assert.ok(walkable(place.tileX, place.tileY), `${label} is walkable`);
        assert.equal(bridges.has(keyOf(place)), false, `${label} stands on a bridge`);
        const world = { x: (place.tileX - place.tileY) * TILE_WIDTH / 2, y: (place.tileX + place.tileY) * TILE_HEIGHT / 2 };
        assert.equal(standsOnFixture(world.x, world.y), false, `${label} stands on a fixture`);
        assert.ok(!others.has(keyOf(place)), `${label} is ${others.get(keyOf(place))}'s place`);
        assert.ok(!seen.has(keyOf(place)), `${label} is claimed twice`);
        seen.add(keyOf(place));
    }
    // One file: every later slot within a stride of the slot ahead.
    COMMAND_QUEUE.slots.slice(1).forEach((slot, index) => {
        const ahead = COMMAND_QUEUE.slots[index];
        assert.ok(Math.hypot(slot.tileX - ahead.tileX, slot.tileY - ahead.tileY) <= 2.3, `slot ${index + 1} trails slot ${index}`);
    });
});

// CM-1 — Command stands two rows back from the central bridge, so its north
// landing (the pond plank 16-17,22 and the deck's foot 18,22) opens onto an
// open forecourt: no place a body waits or works on stands within a tile of
// it. BR-5 — the same holds at the south landing (18,26).
test('CM-1: no queue, work or overflow place stands within a tile of the central bridge\'s landings', () => {
    // The landings are derived from the deck, as BR-3 and BR-5 read them.
    const crossings = bridgeCrossingTiles(scenery.getBridgeTiles());
    const landings = [...crossings]
        .filter(([, crossing]) => crossing.landing && crossing.info.bridgeId === 'central-river-bridge')
        .map(([key]) => key).sort();
    assert.deepEqual(landings, ['18,22', '18,26']);
    const landing = [[16, 22], [17, 22], [18, 22], [18, 26]];
    for (const [x, y] of landing) assert.ok(scenery.getBridgeTiles().has(`${x},${y}`) || walkable(x, y), `${x},${y} is the landing`);
    const near = (place) => landing.some(([x, y]) => Math.max(Math.abs(place.tileX - x), Math.abs(place.tileY - y)) <= 1);
    const places = [
        ...COMMAND_QUEUE.slots.map((place) => ['command petitioner', place]),
        ...COMMAND_QUEUE.overflow.map((place) => ['command petitioner overflow', place]),
    ];
    for (const def of BUILDING_DEFS) {
        def.visitTiles.filter((tile) => tile.role !== 'ambient').forEach((tile) => places.push([`${def.type} ${tile.role}`, tile]));
        VISIT_OVERFLOW_TILES[def.type].forEach((tile) => places.push([`${def.type} ring`, tile]));
        APPROACH_FILES[def.type].forEach((tile) => places.push([`${def.type} file`, tile]));
    }
    for (const [label, place] of places) assert.equal(near(place), false, `${label} ${keyOf(place)} stands beside the landing`);
});

// BR-5 — no stops on the crossings: no standing place lies on a deck or
// landing tile (the D3 pause points stand one tile off the walk line), and
// no chat or stop-and-look starts while a body stands on one.
test('BR-5: no chat or stop-and-look starts on a bridge deck or landing; pause points stand beside them', () => {
    const bridgeTiles = scenery.getBridgeTiles();
    const crossings = bridgeCrossingTiles(bridgeTiles);
    const standing = [
        ...REST_SEATS.map((place) => [`seat ${place.id}`, place]),
        ...Object.values(REST_STANDS).flatMap((room) => room.tiles.map((place) => ['rest stand', place])),
        ...AMBIENT_SCENIC_POINTS.map((point) => [`scenic ${point.id}`, point]),
        ...[...COMMAND_QUEUE.slots, ...COMMAND_QUEUE.overflow].map((place) => ['command petitioner', place]),
        ...BUILDING_DEFS.flatMap((def) => [...def.visitTiles, ...VISIT_OVERFLOW_TILES[def.type], ...APPROACH_FILES[def.type]].map((place) => [def.type, place])),
    ];
    for (const [label, place] of standing) {
        const key = `${Math.round(place.tileX)},${Math.round(place.tileY)}`;
        assert.equal(crossings.has(key), false, `${label} ${key} stands on a crossing`);
    }

    const body = (id, tileX, tileY, status = AgentStatus.IDLE) => {
        const s = new AgentSprite({ id, name: id, status, provider: 'claude', position: { tileX, tileY } }, { bridgeTiles });
        Object.assign(s, tileToWorld(tileX, tileY), { motionScale: 1, moving: false });
        s.behavior = { transition() {}, finishVisit() {}, cooldownUntil: 0 };
        s._pickTarget = () => {};
        s._beginStopBeat = () => {};
        return s;
    };
    // BR-7 — the trestle is a landmark span too: its deck (7, 23..26) and
    // the landings Flow derives past each end, (7,22) and (7,27).
    const trestle = [...crossings].filter(([, crossing]) => crossing.info.bridgeId === 'west-river-plank');
    assert.deepEqual(trestle.filter(([, crossing]) => crossing.landing).map(([key]) => key).sort(), ['7,22', '7,27']);
    for (const [x, y] of [[18, 22], [18, 23], [18, 24], [18, 25], [18, 26], [16, 22], [7, 22], [7, 23], [7, 25], [7, 27]]) {
        assert.equal(body('on', x, y).standsOnCrossing(), true, `${x},${y} is a crossing`);
    }
    for (const [x, y] of [[18, 21], [18, 27], [19, 22], [17, 26], [7, 21], [7, 28], [6, 24]]) {
        assert.equal(body('off', x, y).standsOnCrossing(), false, `${x},${y} is off the crossings`);
    }

    // A due stop-and-look on the south landing is skipped; past it, it fires.
    const stroller = body('stroller', 18, 26);
    stroller._stopLookCooldownMs = 1;
    assert.equal(stroller._advanceIdleStopAndLook(16), false);
    assert.equal(stroller._stopLookActiveMs ?? 0, 0);
    assert.ok(stroller._stopLookCooldownMs >= 18000, 'the skipped look waits a full cycle');
    const past = body('past', 18, 27);
    past._stopLookCooldownMs = 1;
    assert.equal(past._advanceIdleStopAndLook(16), true);

    // A pair within chat reach meets only once neither body is on a crossing.
    const meet = (approacher, partner) => {
        approacher.chatPartner = partner;
        approacher.update(null, 16);
        return approacher.chatting && partner.chatting;
    };
    assert.equal(meet(body('a', 18, 26), body('b', 18.6, 26.6)), false, 'approacher on the landing');
    assert.equal(meet(body('a', 18.3, 26.9), body('b', 18, 26)), false, 'partner on the landing');
    assert.equal(meet(body('a', 18, 27), body('b', 18.6, 26.6)), true, 'both on the first tile past it');

    // The renderer starts no approach while either body is on a crossing.
    const sender = body('sender', 18, 24, AgentStatus.WORKING);
    Object.assign(sender.agent, { currentTool: 'SendMessage', currentToolInput: '{"to":"listener"}' });
    const listener = body('listener', 18, 30);
    const started = [];
    sender.startChat = (target) => started.push(target.agent.id);
    const renderer = { agentSprites: new Map([[sender.agent.id, sender], [listener.agent.id, listener]]), _isGateTransit: () => false };
    IsometricRenderer.prototype._updateChatMatching.call(renderer);
    assert.deepEqual(started, [], 'the sender is on the deck');
    Object.assign(sender, tileToWorld(18, 28));
    IsometricRenderer.prototype._updateChatMatching.call(renderer);
    assert.deepEqual(started, ['listener']);
});

test('AG-2: the Tavern\'s standing room keeps off seats, fixtures and every other standing place', () => {
    const others = new Map();
    const claim = (place, owner) => others.set(keyOf(place), owner);
    REST_SEATS.forEach((seat) => claim(seat, `seat ${seat.id}`));
    [...COMMAND_QUEUE.slots, ...COMMAND_QUEUE.overflow].forEach((slot) => claim(slot, 'command petitioners'));
    AMBIENT_SCENIC_POINTS.forEach((point) => claim({ tileX: Math.round(point.tileX), tileY: Math.round(point.tileY) }, `scenic ${point.id}`));
    for (const def of BUILDING_DEFS) {
        APPROACH_FILES[def.type].forEach((place) => claim(place, `${def.type} file`));
        VISIT_OVERFLOW_TILES[def.type].forEach((place) => claim(place, `${def.type} ring`));
        def.visitTiles.forEach((tile) => claim(tile, `${def.type} visit tile`));
    }
    const tavern = BUILDING_DEFS.find((def) => def.type === 'tavern');
    const room = REST_STANDS.tavern;
    assert.ok(room.tiles.length >= 6, 'room for the 9th to the 14th patron at least');
    for (const tile of room.tiles) {
        const label = `tavern stand ${keyOf(tile)}`;
        assert.ok(walkable(tile.tileX, tile.tileY), `${label} is walkable`);
        const world = { x: (tile.tileX - tile.tileY) * TILE_WIDTH / 2, y: (tile.tileX + tile.tileY) * TILE_HEIGHT / 2 };
        assert.equal(standsOnFixture(world.x, world.y), false, `${label} stands on a fixture`);
        assert.ok(!others.has(keyOf(tile)), `${label} is ${others.get(keyOf(tile))}'s place`);
        assert.ok(Math.abs(tile.tileX - (tavern.x + tavern.width / 2)) <= 3 && tile.tileY <= tavern.y + tavern.height + 2,
            `${label} stands at the Tavern`);
    }
});

test('a late worker with an explicit work target and no intent joins the door file', () => {
    const { visit, buildings, allocator } = town();
    const building = buildings.get('command');
    const first = visit('first', 'command');
    for (let i = 1; i < first.buildingCapacity; i++) visit('inside-' + i, 'command');
    const late = allocator.allocate({
        agent: { id: 'late', status: AgentStatus.WORKING }, building, candidates: building.visitTiles,
    });
    assert.equal(late.line, true);
    assert.equal(keyOf(late), keyOf(APPROACH_FILES.command[0]));
});

test('twenty-four petitioners get separate places even when they ask in reverse order', () => {
    const { allocator } = town();
    const agentSprites = Array.from({ length: 24 }, (_, i) => ({
        agent: { id: 'waiting-' + i, status: AgentStatus.WAITING_ON_USER, awaitingSince: 1000 + i },
    }));
    allocator.updateContext({ agentSprites });
    const places = agentSprites.slice().reverse().map(({ agent }) =>
        allocator.allocate({ agent, building: { commandQueue: true } }));
    assert.equal(new Set(places.map(keyOf)).size, 24);
});

test('a gate squall spreads twelve villagers across real covered places', () => {
    const { allocator } = town();
    const agent = { status: AgentStatus.IDLE, position: { tileX: 19, tileY: 39 } };
    const shelter = squallShelter(agent, { type: 'storm' });
    const places = new Set();
    for (let i = 0; i < 12; i++) {
        const place = allocator.allocate({
            agent: { ...agent, id: 'rain-' + i }, role: 'shelter',
            building: { type: shelter.building, visitTiles: shelter.tiles },
        });
        assert.ok(place, 'covered place for villager ' + i);
        assert.ok(shelter.tiles.some(tile => keyOf(tile) === keyOf(place)));
        places.add(keyOf(place));
    }
    assert.equal(places.size, 12);
});

test('a crowd beyond the ring never spills back into occupied work slots', () => {
    const { visit, buildings } = town();
    const occupied = new Set(buildings.get('forge').visitTiles.map(keyOf));
    for (let i = 0; i < 45; i++) {
        const place = visit('crowd-' + i, 'forge');
        if (place.line) assert.ok(!occupied.has(keyOf(place)), place.slotId);
    }
});

test('Command and Watchtower overflow stay clear of every landmark even before its visitors arrive', () => {
    const { allocator, visit } = town();
    const authored = new Set([
        ...BUILDING_DEFS.flatMap(def => def.visitTiles), ...Object.values(APPROACH_FILES).flat(),
        ...Object.values(VISIT_OVERFLOW_TILES).flat(), ...Object.values(COURTYARD_STANDS).flat(),
    ].map(keyOf));
    const agentSprites = Array.from({ length: 45 }, (_, i) => ({
        agent: { id: 'petitioner-' + i, status: AgentStatus.WAITING_ON_USER, awaitingSince: 1000 + i },
    }));
    allocator.updateContext({ agentSprites });
    const spill = new Set();
    const check = place => {
        const key = keyOf(place);
        assert.ok(!authored.has(key), place.slotId + ' overlaps ' + key);
        assert.ok(!spill.has(key), 'duplicate spill at ' + key);
        spill.add(key);
    };
    for (const { agent } of agentSprites) check(allocator.allocate({ agent, building: { commandQueue: true } }));
    for (let i = 0; i < 45; i++) {
        const place = visit('tower-' + i, 'watchtower');
        if (place.slotId.includes(':spill:')) check(place);
    }
    assert.ok(spill.size > agentSprites.length);
    for (const type of ['archive', 'tavern']) {
        for (let i = 0; i < 15; i++) assert.ok(!spill.has(keyOf(visit(type + i, type))));
    }
});

test('a live reservation overrides an earlier plan for a Command overflow rank', () => {
    const { allocator } = town();
    const agentSprites = Array.from({ length: 30 }, (_, i) => ({
        agent: { id: 'waiting-' + i, status: AgentStatus.WAITING_ON_USER, awaitingSince: 1000 + i },
    }));
    allocator.updateContext({ agentSprites });
    const ask = i => allocator.allocate({ agent: agentSprites[i].agent, building: { commandQueue: true } });
    const last = ask(29);
    const planned = allocator._queueRanking.overflow[24 - COMMAND_QUEUE.slots.length];
    const held = allocator.allocate({
        agent: { id: 'rain', status: AgentStatus.IDLE }, role: 'shelter',
        building: { type: 'gate', visitTiles: [planned] },
    });
    assert.equal(keyOf(held), keyOf(planned));
    const replacement = ask(24);
    assert.notEqual(keyOf(replacement), keyOf(held));
    assert.equal(keyOf(ask(24)), keyOf(replacement));
    assert.equal(keyOf(ask(29)), keyOf(last));
});
