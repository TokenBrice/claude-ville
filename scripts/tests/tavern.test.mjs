import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { REST_SEATS, REST_STANDS } from '../../claudeville/src/config/townPlan.js';
import { MAP_SIZE } from '../../claudeville/src/config/constants.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { WAIT_AGE_STEPS_MS } from '../../claudeville/src/domain/services/SignalLedger.js';
import { isAttentionStatus, resolveAgentStatus } from '../../claudeville/src/domain/services/StatusResolver.js';
import { classifyTool } from '../../claudeville/src/domain/services/ToolIdentity.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { BuildingSprite } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import { restSeatStepBias } from '../../claudeville/src/presentation/character-mode/DayRoutine.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { MIDNIGHT_OIL_RISE_MS } from '../../claudeville/src/presentation/character-mode/NightOccupancyGate.js';
import { SceneryEngine } from '../../claudeville/src/presentation/character-mode/SceneryEngine.js';
import { REST_SEAT_BUILDING_TYPE, VisitTileAllocator } from '../../claudeville/src/presentation/character-mode/VisitTileAllocator.js';
import { LABEL_INK, WALNUT } from '../../claudeville/src/presentation/character-mode/WorldLabelKit.js';
import { currentToolPresentation } from '../../claudeville/src/presentation/shared/AgentPresentation.js';
import {
    DRINK_FRAME_BY_STEP,
    TANKARD_SIP_LIFT,
    tankardLift,
    tankardSipStep,
} from '../../claudeville/src/presentation/character-mode/RestSeats.js';

// The Tavern replaced the Observatory: a rest place, never a workplace.

test('FK-2: the crew label takes precedence over the last real tool or script', () => {
    const backgroundPending = { count: 4, kinds: ['teammate'] };
    for (const [turnState, pendingTool, crew, detail] of [
        ['tool_pending', 'Poll', backgroundPending, '4 background tasks'],
        ['tool_pending', 'mcp__codex__wait', null, ''],
        ['tool_pending', 'mcp__glm__ask', null, ''],
        ['tool_pending', 'mcp__deepseek__wait', null, ''],
        ['awaiting_input', null, { ...backgroundPending, count: 1 }, '1 background task'],
    ]) {
        const agent = {
            turnState, pendingTool, backgroundPending: crew,
            currentTool: pendingTool && 'Edit',
            script: pendingTool === 'Poll' ? { tool: 'Poll', description: 'Wait for the crew', since: 1 } : null,
        };
        agent.status = resolveAgentStatus(agent);
        assert.equal(agent.status, AgentStatus.WORKING);
        assert.equal(isAttentionStatus(agent.status), false);
        const presentation = currentToolPresentation(agent);
        assert.equal(presentation.name, 'Waiting on crew');
        assert.equal(presentation.detail, detail);
    }
});

test('web research works at the Portal; no tool routes to the Tavern', () => {
    assert.equal(BUILDING_DEFS.some((def) => def.type === 'observatory'), false);
    for (const [tool, input] of [
        ['WebSearch', { query: 'pixel art' }],
        ['WebFetch', { url: 'https://example.com/' }],
        ['web.run', {}],
        ['Bash', { command: 'curl https://example.com/' }],
        ['web_lookup', {}],
    ]) {
        assert.equal(classifyTool(tool, input)?.building, 'portal', tool);
    }
    const tavern = BUILDING_DEFS.find((def) => def.type === 'tavern');
    assert.equal(tavern.capacity.work, 0);
    assert.ok(tavern.visitTiles.every((tile) => tile.role !== 'work'));
});

test('the beer garden seats face the camera, and idlers prefer them', () => {
    const tables = REST_SEATS.filter((seat) => seat.occluder === 'tavern');
    assert.ok(tables.length >= 5);
    for (const seat of tables) {
        assert.equal(seat.building, 'tavern', seat.id);
        assert.ok(['south-east', 'south-west'].includes(seat.facing), seat.id);
    }
    // Command's steps and the pier stay; the greens' benches are gone.
    assert.ok(REST_SEATS.some((seat) => seat.occluder === 'step'));
    assert.ok(REST_SEATS.some((seat) => seat.occluder === 'pier'));
    assert.equal(REST_SEATS.some((seat) => seat.occluder === 'bench'), false);
    const step = REST_SEATS.find((seat) => seat.occluder === 'step');
    for (const hour of [9, 13, 19, 23]) {
        assert.ok(restSeatStepBias(hour, tables[0]) < restSeatStepBias(hour, step), `${hour}h`);
    }
});

test('a patron sips on its own seeded clock, and never under reduced motion', () => {
    assert.equal(tankardSipStep('a', 1000, false), -1);
    assert.equal(tankardLift('a', 1000, false), 0);
    assert.equal(DRINK_FRAME_BY_STEP.length, TANKARD_SIP_LIFT.length);
    const sipsOf = (id) => {
        const steps = [];
        for (let t = 0; t < 60_000; t += 40) steps.push(tankardSipStep(id, t));
        return steps;
    };
    const a = sipsOf('patron-a');
    const b = sipsOf('patron-b');
    assert.ok(a.some((step) => step >= 0) && a.some((step) => step < 0), 'sips between rests');
    assert.notDeepEqual(a, b, 'two patrons never drink in unison');
    assert.deepEqual(sipsOf('patron-a'), a, 'seeded');
    for (const [index, step] of a.entries()) {
        assert.equal(tankardLift('patron-a', index * 40), step < 0 ? 0 : TANKARD_SIP_LIFT[step]);
    }
    assert.ok(DRINK_FRAME_BY_STEP.every((frame) => frame >= 0 && frame <= 4));
});

test('a stale patron (a long wait on subagents) keeps sipping, and still rests under reduced motion', () => {
    const sprite = new AgentSprite({ id: 'patron-stale', status: 'working', provider: 'omp', model: 'claude-opus-5-5' }, {});
    sprite.observation = { state: 'stale', observedAt: 0, ageMs: 600_000 };
    sprite.motionScale = 1;
    let sip = 0;
    while (tankardSipStep('patron-stale', sip) < 0) sip += 40;
    const step = tankardSipStep('patron-stale', sip);
    assert.equal(sprite._actionStripFrame({}, 'drink', sip), DRINK_FRAME_BY_STEP[step]);
    sprite.motionScale = 0;
    assert.equal(sprite._actionStripFrame({}, 'drink', sip), 'hold');
});

test('both Neon bodies play their seated drink strip through a long crew wait', async (t) => {
    const { collectSpriteEntries, loadSpriteManifest } = await import('../sprites/manifest-utils.mjs');
    const entries = collectSpriteEntries(loadSpriteManifest());
    const seat = REST_SEATS.find((s) => s.occluder === 'tavern');
    let now = 20 * MIN;
    t.mock.method(Date, 'now', () => now);
    for (const id of ['agent.gemini.neon', 'agent.gemini.neon.b']) {
        const meta = entries.find((e) => e.id === id).actionStrip;
        const sprite = new AgentSprite({ id, status: AgentStatus.WORKING }, {});
        Object.assign(sprite, {
            assets: { getActionStrip: () => ({ image: {}, meta }) },
            direction: 7, animState: 'idle', moving: false, motionScale: 1,
            _seatedSeat: () => seat,
            _subagentWait: { since: 1, pint: true },
        });
        const rows = new Set();
        for (const end = now + 16_000; now < end; now += 80) {
            const pose = sprite._actionStripPose(null, id);
            const step = tankardSipStep(id, now);
            assert.equal(pose.group, step < 0 ? 'sit' : 'drink');
            if (step >= 0) rows.add(pose.cell.sy / meta.cell - meta.groups.drink.rows[0]);
        }
        assert.deepEqual([...rows].sort(), [0, 1, 2, 3, 4]);
        sprite.motionScale = 0;
        assert.equal(sprite._actionStripPose(null, id).group, 'sit');
    }
});

test("the Tavern's windows light for seated patrons, not for passers-by", () => {
    const seat = REST_SEATS.find((candidate) => candidate.building === 'tavern');
    const tavern = { type: 'tavern', containsPoint: () => false };
    const patron = { agent: { id: 'p1', status: 'idle' }, visitRole: 'rest', _seatedSeat: () => seat };
    const stroller = { agent: { id: 's1', status: 'idle' }, visitRole: 'stroll', _seatedSeat: () => null };
    const renderer = Object.assign(Object.create(BuildingSprite.prototype), {
        buildings: [tavern],
        agentSprites: [patron, stroller],
        motionScale: 1,
        _visitorCountByType: new Map(),
        _visitorStatusByType: new Map(),
        _visitorRepoByType: new Map(),
        _litGateByType: new Map(),
        _roomSlotsByType: new Map(),
        _roomLitByType: new Map(),
        roomGlass: { roomCount: () => 5 },
        _spriteTilePosition: () => ({ tileX: 23, tileY: 21 }),
    });
    renderer._updateVisitorCounts();
    // A patron is no visitor (V8): no working count, no part or door.
    assert.equal(renderer._visitorStatusByType.get('tavern'), undefined);
    assert.equal(renderer._roomSlotsByType.get('tavern').assignment.size, 1);
    renderer._updateNightLightGates(MIDNIGHT_OIL_RISE_MS);
    assert.equal(renderer._nightShiftLit('tavern'), 1);
    assert.equal(renderer._workTierFor(tavern), 'occupied');

    patron.visitRole = 'stroll';
    patron._seatedSeat = () => null;
    renderer._updateVisitorCounts();
    assert.equal(renderer._roomSlotsByType.get('tavern').assignment.size, 0);
    assert.equal(renderer._workTierFor(tavern), 'dormant');

    // Arrived standing-room (`REST_STANDS`) patrons light the Tavern and tally on
    // the plaque identically, while walkers still en route (`moving: true`) do neither.
    const barStander = { agent: { id: 'stander-1', status: 'idle' }, visitRole: 'rest', _restBuilding: 'tavern', moving: false, _holdsRestPlace: () => true, _seatedSeat: () => null };
    const walkerEnRoute = { agent: { id: 'walker-1', status: 'idle' }, visitRole: 'rest', _restBuilding: 'tavern', moving: true, _holdsRestPlace: () => false, _seatedSeat: () => null };
    renderer.agentSprites = [walkerEnRoute];
    renderer._updateVisitorCounts();
    renderer._plaqueCountsByType();
    assert.equal(renderer._roomSlotsByType.get('tavern').assignment.size, 0, 'en-route walker lights no Tavern room');
    assert.equal(renderer.plaquePatrons.get('tavern') ?? null, null, 'en-route walker claims no Tavern plaque patron');

    renderer.agentSprites = [barStander, walkerEnRoute];
    renderer._updateVisitorCounts();
    renderer._plaqueCountsByType();
    assert.equal(renderer._roomSlotsByType.get('tavern').assignment.size, 1, 'arrived bar stander lights Tavern');
    assert.equal(renderer._restMaskShowing(tavern), false, 'arrived bar stander unbanks Tavern hearth');
    assert.equal(renderer.plaquePatrons.get('tavern')?.count, 1, 'plaque patron count matches arrived patrons');
});

test('the bar floor is walkable, paints inside the Tavern, and its arcade redraws over it', async () => {
    const { Building } = await import('../../claudeville/src/domain/entities/Building.js');
    const { SceneryEngine } = await import('../../claudeville/src/presentation/character-mode/SceneryEngine.js');
    const { MAP_SIZE } = await import('../../claudeville/src/config/constants.js');
    const { buildOpenFrontSprites } = await import('../../claudeville/src/presentation/character-mode/OpenFront.js');
    const def = BUILDING_DEFS.find((candidate) => candidate.type === 'tavern');
    const tavern = new Building(def);
    const bar = REST_SEATS.filter((seat) => seat.occluder === 'stool');
    assert.ok(bar.length >= 3);
    for (const seat of bar) {
        assert.equal(seat.building, 'tavern');
        assert.ok(tavern.containsPoint(seat.tileX, seat.tileY), `${seat.id} stands inside the footprint`);
        assert.ok(tavern.isOpenFloor(seat.tileX, seat.tileY), `${seat.id} stands on the open floor`);
    }
    // The bar block behind the floor stays solid.
    assert.equal(tavern.isOpenFloor(22, 14), false);
    const world = { buildings: new Map([['tavern', tavern]]) };
    const scenery = new SceneryEngine({ world, terrainSeed: 1, tileNoise: () => 0.5 });
    scenery.generateBridges();
    const grid = scenery.getWalkabilityGrid();
    for (const seat of bar) assert.ok(grid[seat.tileY * MAP_SIZE + seat.tileX], `${seat.id} is walkable`);
    assert.equal(Boolean(grid[14 * MAP_SIZE + 22]), false, 'the bar block is not');
    // One column-sliced prop along the post line, sorted in front of the bar
    // stools and behind the yard.
    const assets = {
        get: () => ({ width: 296, height: 288 }),
        getAnchor: () => [158, 218],
        getEntry: () => ({ materialClass: 'stone' }),
    };
    const [arcade] = buildOpenFrontSprites({ buildingId: 'tavern', building: tavern, assets });
    assert.equal(arcade.id, 'tavern-arcade');
    assert.ok(arcade.occlusionColumns.length > 4);
    assert.equal(arcade.occlusionColumns[0].sx, 16);
    assert.equal(arcade.occlusionColumns.at(-1).sw, 5);
    const sortAt = (worldX) => arcade.occlusionColumns
        .find((column) => worldX - arcade.x >= column.left && worldX - arcade.x < column.right).sortY;
    const { tileToWorld } = await import('../../claudeville/src/presentation/character-mode/Projection.js');
    for (const seat of bar) {
        const body = tileToWorld(seat.tileX, seat.tileY);
        assert.ok(sortAt(body.x) > body.y, `${seat.id} paints before the arcade`);
    }
    const yard = tileToWorld(22, 18);
    assert.ok(sortAt(yard.x) < yard.y, 'a body in the yard paints after it');
});

// ─── The Honest Tavern (Q1): a crowd of leads waiting on their subagents ──────

const MIN = 60_000;

function townAllocator() {
    const buildings = new Map(BUILDING_DEFS.map((def) => [def.type, new Building(def)]));
    const scenery = new SceneryEngine({ world: null, terrainSeed: 1, tileNoise: () => 0.5 });
    scenery.generateBridges();
    const grid = scenery.getWalkabilityGrid();
    const allocator = new VisitTileAllocator();
    allocator.updateContext({ buildings, agentSprites: [], pathfinder: { isWalkable: (x, y) => Boolean(grid[y * MAP_SIZE + x]) } });
    const rest = { type: 'rest-seat', restSeats: true, visitTiles: [] };
    return (id, restAt = null) => allocator.allocate({
        agent: { id, status: 'working' },
        sprite: { tile: { tileX: 20, tileY: 21 } },
        building: rest,
        dayHour: 17,
        restAt,
    });
}

test('AG-2: Tavern patrons fill its seats, then stand at its bar, never on Command\'s steps or the pier', () => {
    const sit = townAllocator();
    const tavernSeats = REST_SEATS.filter((seat) => seat.building === 'tavern');
    const stands = REST_STANDS.tavern.tiles;
    const places = Array.from({ length: tavernSeats.length + stands.length }, (_, index) => sit(`lead-${index}`, 'tavern'));
    assert.ok(places.every((place) => place?.restBuilding === 'tavern'), 'every patron is the Tavern\'s');
    const seated = places.slice(0, tavernSeats.length);
    assert.deepEqual(seated.map((place) => place.seat?.id).sort(), tavernSeats.map((seat) => seat.id).sort());
    const standing = places.slice(tavernSeats.length);
    assert.deepEqual(standing.map((place) => [place.tileX, place.tileY]), stands.map((tile) => [tile.tileX, tile.tileY]),
        'the 9th onward stands in authored order, the bar floor first');
    assert.ok(standing.every((place) => !place.seat && place.overflow));
    const beyond = sit('lead-late', 'tavern');
    assert.equal(beyond.restBuilding, 'tavern', 'past the standing room a patron still stands at the Tavern');
    const tavernKeys = new Set([...tavernSeats, ...stands].map((tile) => `${tile.tileX},${tile.tileY}`));
    assert.ok(!tavernKeys.has(`${beyond.tileX},${beyond.tileY}`));
    assert.ok(Math.min(...tavernSeats.map((seat) => Math.hypot(seat.tileX - beyond.tileX, seat.tileY - beyond.tileY))) <= 2.3);
});

// VQ-1b: a stander in a bar stool's screen column, less than a body height in
// front of it, hides that sitter's tankard, sip and slump; such tiles fill last.
test('VQ-1b: Tavern standers hide no bar sitter until the standing room is full', () => {
    const screen = ({ tileX, tileY }) => ({ x: (tileX - tileY) * 32, y: (tileX + tileY) * 16 });
    const stools = REST_SEATS.filter((seat) => seat.occluder === 'stool').map(screen);
    const hides = (tile) => {
        const at = screen(tile);
        return stools.some((stool) => stool.x === at.x && at.y > stool.y && at.y - stool.y < 64);
    };
    const hidden = REST_STANDS.tavern.tiles.map(hides);
    const first = hidden.indexOf(true);
    assert.ok(first > 0, 'the first stander hides nobody');
    assert.ok(hidden.slice(first).every(Boolean), 'every stander that hides a sitter fills after all that do not');
});

test('AG-2: an idle villager still takes the nearest free seat anywhere once the Tavern is full', () => {
    const sit = townAllocator();
    for (let index = 0; index < 8; index++) sit(`patron-${index}`, 'tavern');
    const idle = sit('idler');
    assert.ok(idle.seat, 'an idler sits');
    assert.notEqual(idle.seat.building, 'tavern');
    assert.equal(idle.restBuilding, null, 'a Command step makes no Tavern patron');
});

function patronSprite(id, { since = null, restBuilding = 'tavern' } = {}) {
    return {
        agent: { id, status: 'working' },
        visitRole: 'rest',
        _restBuilding: restBuilding,
        _subagentWait: since == null ? null : { since, seenAt: since, pint: true },
    };
}

function tavernTally(sprites, now) {
    const renderer = Object.create(BuildingSprite.prototype);
    renderer.agentSprites = sprites;
    const counts = renderer._plaqueCountsByType(now);
    return { counts, patrons: renderer.plaquePatrons.get('tavern') || null };
}

test('AG-1: the Tavern plaque tallies its patrons apart from work, with the oldest wait', () => {
    const now = 100 * MIN;
    const { counts, patrons } = tavernTally([
        patronSprite('a', { since: now - 14 * MIN - 30_000 }),
        patronSprite('b', { since: now - 3 * MIN }),
        patronSprite('wind-down'),
        patronSprite('step-sitter', { restBuilding: null }),
        { agent: { id: 'worker', status: 'working' }, _lastBuildingType: 'forge' },
    ], now);
    assert.equal(counts.has('tavern'), false, 'V8: patrons never join a work count');
    assert.equal(counts.get('forge'), 1);
    assert.deepEqual(patrons, { count: 3, age: '14m', full: false });
    assert.deepEqual(tavernTally([patronSprite('w')], now).patrons, { count: 1, age: '', full: false },
        'a wind-down drinker carries no wait');
    assert.equal(tavernTally([], now).patrons, null, 'no patrons, no cell');

    const seats = REST_SEATS.filter((seat) => seat.building === 'tavern').length;
    const full = tavernTally(Array.from({ length: seats }, (_, index) => patronSprite(`p${index}`, { since: now - MIN })), now).patrons;
    assert.deepEqual(full, { count: seats, age: '1m', full: true }, 'at seat capacity the cell turns full');
});

test('AG-1: the patron cell widens the plaque and never touches the work count', () => {
    const ctx = { font: '', save() {}, restore() {}, measureText: (text) => ({ width: String(text).length * 7 }) };
    const renderer = Object.create(BuildingSprite.prototype);
    const measure = (patrons) => renderer._measurePlaque(ctx, { type: 'tavern' }, { text: '', motif: false }, {
        count: 0, zoom: 1, isHovered: false, isLandmark: true, scaleMode: 'screen-fixed', patrons,
    });
    const bare = measure(null);
    const tally = measure({ count: 5, age: '14m', full: false });
    assert.equal(tally.countText, '', 'the work count stays empty');
    assert.equal(tally.patronText, '5');
    assert.equal(tally.patronAge, ' · 14m');
    assert.equal(tally.patronFull, false);
    assert.ok(tally.width > bare.width);
    assert.equal(tally.width, tally.headWidth + tally.patronCell + 2, 'the cell follows the head band');
    assert.equal(measure({ count: 8, age: '', full: true }).patronFull, true);
});

function inkCtx() {
    const texts = [];
    const ctx = {
        fillStyle: '',
        font: '',
        save() {}, restore() {}, translate() {}, scale() {}, fillRect() {}, setTransform() {},
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        measureText: (text) => ({ width: String(text).length * 7 }),
        fillText(text) { texts.push([text, this.fillStyle]); },
    };
    return { ctx, texts };
}

test('G7-2: an empty building\'s board steps back to the dim ink; an occupied one keeps its gold', () => {
    const renderer = Object.create(BuildingSprite.prototype);
    renderer._labelMetricsCache = new Map();
    const titleInk = (count, paint = {}) => {
        const { ctx, texts } = inkCtx();
        const plaque = renderer._measurePlaque(ctx, { type: 'forge' }, { text: 'FORGE', motif: false, maxTextWidth: 96 }, {
            count, zoom: 1, isHovered: false, isLandmark: false, scaleMode: 'screen-fixed',
        });
        renderer._paintPlaque(ctx, plaque, { x: 0, y: 0, labelScale: 1, poleBottom: 20, accent: '#fff', quiet: !count, ...paint });
        return texts.find(([text]) => text === plaque.title)?.[1];
    };
    assert.equal(titleInk(0), LABEL_INK.textDim, 'empty: dim ink');
    assert.equal(titleInk(3), WALNUT.text, 'occupied: gold');
    assert.equal(titleInk(0, { isHovered: true }), '#ffe7a3', 'hover still lights it');
    assert.equal(titleInk(0, { alert: true }), WALNUT.text, 'an alert never dims');
    assert.equal(titleInk(0, { quiet: false }), WALNUT.text, 'READ mode never dims');
});

test('AG-4: a waiting patron sets down its tankard between sips on the 1/5/15-min ladder', (t) => {
    const seat = REST_SEATS.find((candidate) => candidate.building === 'tavern' && candidate.occluder === 'tavern');
    const sprite = new AgentSprite({ id: 'patron-wait', status: 'working', provider: 'claude', model: 'claude-opus-5-5' }, {});
    sprite.motionScale = 1;
    sprite._seatedSeat = () => seat;
    sprite._placeX = 0;
    sprite._placeY = 0;
    let now = 0;
    t.mock.method(Date, 'now', () => now);
    // The tankard stamp bakes on a DOM canvas; a stand-in keeps its size.
    const hadDocument = 'document' in globalThis;
    const realDocument = globalThis.document;
    globalThis.document = { createElement: () => ({ getContext: () => ({ fillRect() {} }) }) };
    t.after(() => { if (hadDocument) globalThis.document = realDocument; else delete globalThis.document; });
    let sip = 100 * MIN;
    while (tankardLift('patron-wait', sip) === 0) sip += 40;
    let rest = sip;
    while (tankardSipStep('patron-wait', rest) >= 0) rest += 40;
    const markAt = (at, waited) => {
        now = at;
        sprite._subagentWait = waited == null ? null : { since: at - waited, seenAt: at, pint: true };
        const mark = sprite._tankardMark();
        return [mark.x, mark.y];
    };
    // Under 5 min, and with no wait at all, the tankard rises on each sip.
    assert.notDeepEqual(markAt(sip, 2 * MIN), markAt(rest, 2 * MIN), 'sipping under 5 min');
    assert.notDeepEqual(markAt(sip, null), markAt(rest, null), 'a wind-down drinker sips');
    for (const waited of WAIT_AGE_STEPS_MS.slice(1)) {
        assert.deepEqual(markAt(sip, waited), markAt(sip, null), 'lifts the tankard during a long wait');
        assert.notDeepEqual(markAt(rest, waited), markAt(rest, null), 'puts it down between sips');
    }
    assert.notDeepEqual(markAt(rest, WAIT_AGE_STEPS_MS[1]), markAt(rest, 2 * MIN), 'set apart from the hand');
    assert.equal((markAt(rest, WAIT_AGE_STEPS_MS[1]), sprite._patronWaitTier()), 2);
    assert.equal((markAt(rest, WAIT_AGE_STEPS_MS[2]), sprite._patronWaitTier()), 3);
    sprite._subagentWait = null;
    assert.equal(sprite._patronWaitTier(), null, 'a wind-down drinker carries no wait');
    sprite._seatedSeat = () => null;
    sprite._subagentWait = { since: 1, seenAt: rest, pint: true };
    assert.equal(sprite._patronWaitTier(), null, 'a standing patron has no seated posture');
});

test('an empty Tavern banks its painted hearth; a patron or worker lights it (B3-03\')', () => {
    const tavern = { type: 'tavern' };
    const renderer = Object.assign(Object.create(BuildingSprite.prototype), {
        atmosphereState: { clock: { minuteOfDay: 12 * 60 } },
        _visitorStatusByType: new Map(),
        _patronIdsByType: new Map(),
        _litGateByType: new Map(),
    });
    assert.equal(renderer._restMaskShowing(tavern), true);
    assert.equal(renderer._emissiveGateFor(tavern), 0);

    renderer._patronIdsByType.set('tavern', new Set(['lead-1']));
    assert.equal(renderer._restMaskShowing(tavern), false);
    assert.equal(renderer._emissiveGateFor(tavern), 1);

    renderer._patronIdsByType.clear();
    renderer._visitorStatusByType.set('tavern', { working: 1 });
    assert.equal(renderer._restMaskShowing(tavern), false);

    // Buildings without an authored rest mask never bank.
    assert.equal(renderer._restMaskShowing({ type: 'archive' }), false);
});

test('the banked hearth is a part at the base origin only while banked (B3-03\')', () => {
    const tavern = { type: 'tavern' };
    const entry = { id: 'building.tavern', layers: { banked: { width: 296, height: 288, anchor: [158, 218] } } };
    const renderer = Object.assign(Object.create(BuildingSprite.prototype), {
        assets: {
            getAnchor: () => [158, 218],
            get: (id) => (id === 'building.tavern.banked' ? { width: 296, height: 288 } : null),
            assetVersion: 'test',
        },
        _visitorStatusByType: new Map(),
        _patronIdsByType: new Map(),
    });
    const banked = renderer.partDrawsFor(entry, tavern, 1000, 2000);
    assert.equal(banked.length, 1);
    assert.equal(banked[0].name, 'banked');
    assert.equal(banked[0].x, 1000 - 158);
    assert.equal(banked[0].y, 2000 - 218);

    renderer._patronIdsByType.set('tavern', new Set(['lead-1']));
    assert.equal(renderer.partDrawsFor(entry, tavern, 1000, 2000).length, 0);
});

// VQ-8 — the banked Forge and Tavern hearths both keep a low ember floor:
// each mask's own ember course (`#d67634`, `#803e22`) emits through its own
// part gate, open only while the village lamps burn.
test('the banked Forge and Tavern masks carry their ember floor and lamp gate (VQ-8)', () => {
    const entry = { id: 'building.forge', layers: { banked: { width: 256, height: 232, anchor: [128, 169] } } };
    const renderer = Object.assign(Object.create(BuildingSprite.prototype), {
        assets: {
            getAnchor: () => [128, 169],
            get: (id) => (id === 'building.forge.banked' ? { width: 256, height: 232 } : null),
            assetVersion: 'test',
        },
        _villageAtRest: () => false,
        _forgeWorkload: { banked: true },
    });
    const at = (hour) => {
        renderer.atmosphereState = { clock: { minuteOfDay: hour * 60 } };
        const [banked] = renderer.partDrawsFor(entry, { type: 'forge' }, 0, 0);
        return banked;
    };
    const night = at(22);
    assert.equal(night.name, 'banked');
    assert.deepEqual(night.ember.colors, ['#d67634', '#803e22'], 'the course\'s own authored colours');
    assert.ok(night.ember.strength > 0 && night.ember.strength <= 0.5, 'a low floor, never a working fire');
    assert.equal(night.emissiveGate, 1, 'lit through no work gate at night');
    assert.equal(night.fixture, false);
    assert.equal(at(12).emissiveGate, 0, 'dark by day');
    // Never while the hearth works: no mask, no ember.
    renderer._forgeWorkload = { banked: false };
    assert.equal(at(22), undefined);
    // An empty banked Tavern carries a static VQ-8 ember at night, dark by day.
    const tavernEntry = { id: 'building.tavern', layers: { banked: { width: 296, height: 288, anchor: [158, 218] } } };
    const tavern = Object.assign(Object.create(BuildingSprite.prototype), {
        assets: {
            getAnchor: () => [158, 218],
            get: (id) => (id === 'building.tavern.banked' ? { width: 296, height: 288 } : null),
            assetVersion: 'test',
        },
        atmosphereState: { clock: { minuteOfDay: 22 * 60 } },
        _visitorStatusByType: new Map(),
        _patronIdsByType: new Map(),
    });
    const [hearth] = tavern.partDrawsFor(tavernEntry, { type: 'tavern' }, 0, 0);
    assert.deepEqual(hearth.ember, { colors: ['#d67634', '#803e22'], strength: 0.4 });
    assert.equal(hearth.emissiveGate, 1);
    tavern.atmosphereState = { clock: { minuteOfDay: 12 * 60 } };
    assert.equal(tavern.partDrawsFor(tavernEntry, { type: 'tavern' }, 0, 0)[0].emissiveGate, 0);
});

test('Tavern base.occluder.png and world-pilot atlas keep open-floor patrons visible under Frontier surfaceDepth', async () => {
    const { readFileSync } = await import('node:fs');
    const { createRequire } = await import('node:module');
    const { PNG } = createRequire(import.meta.url)('pngjs');
    const { buildOpenFrontSprites, parseArchRows, TAVERN_ARCH_ROWS } = await import('../../claudeville/src/presentation/character-mode/OpenFront.js');
    const { buildingCenterToWorld, tileToWorld } = await import('../../claudeville/src/presentation/character-mode/Projection.js');
    const { bakeSurfaceChannel, SURFACE_SPECS } = await import('../sprites/bake-surface-channel.mjs');
    const { collectSpriteEntries, loadSpriteManifest } = await import('../sprites/manifest-utils.mjs');

    const root = new URL('../../claudeville/assets/sprites/', import.meta.url);
    const readPng = (rel) => PNG.sync.read(readFileSync(new URL(rel, root)));
    const albedo = readPng('buildings/building.tavern/base.png');
    const emissive = readPng('buildings/building.tavern/base.emissive.png');
    const occluder = readPng('buildings/building.tavern/base.occluder.png');
    const def = BUILDING_DEFS.find((candidate) => candidate.type === 'tavern');
    const entry = collectSpriteEntries(loadSpriteManifest()).find((candidate) => candidate.id === 'building.tavern');
    const { png: baked } = bakeSurfaceChannel({ entry, def, albedo, emissive, spec: SURFACE_SPECS.tavern });
    assert.equal(Buffer.compare(occluder.data, baked.data), 0, 'building.tavern/base.occluder.png matches bakeSurfaceChannel');

    // Atlas parity: building.tavern reads its occluder from world-pilot.occluder.png.
    const atlasMeta = JSON.parse(readFileSync(new URL('atlases/world-pilot.json', root), 'utf8'));
    const atlasOcc = readPng('atlases/world-pilot.occluder.png');
    const frame = atlasMeta.frames['building.tavern'].rect;
    for (let y = 0; y < occluder.height; y++) {
        for (let x = 0; x < occluder.width; x++) {
            const si = (y * occluder.width + x) * 4;
            const ai = ((frame.y + y) * atlasOcc.width + frame.x + x) * 4;
            for (let c = 0; c < 4; c++) {
                assert.equal(atlasOcc.data[ai + c], occluder.data[si + c], `world-pilot.occluder mismatch at (${x},${y}) ch ${c}`);
            }
        }
    }

    // Decode front arcade mask (TAVERN_ARCH_ROWS) via OpenFront's shared parser.
    const archMask = new Uint8Array(occluder.width * occluder.height);
    for (const [y, x0, len] of parseArchRows(TAVERN_ARCH_ROWS, occluder.width, occluder.height)) {
        archMask.fill(1, y * occluder.width + x0, y * occluder.width + x0 + len);
    }

    const tavern = new Building(def);
    const centre = buildingCenterToWorld(tavern);
    const imgLeft = Math.round(centre.x - entry.anchor[0]);
    const imgTop = Math.round(centre.y - entry.anchor[1]);
    // Exact Frontier surfaceFragment depth key: D = 2 * (depthY + h) + h / 2.
    const surfaceD = (depthY, h) => 2 * (depthY + h) + h * 0.5;
    const [arcade] = buildOpenFrontSprites({
        buildingId: 'tavern',
        building: tavern,
        assets: { get: () => albedo, getAnchor: () => entry.anchor, getEntry: () => ({ materialClass: 'stone' }) },
    });
    const painterArchSortY = (worldX) => arcade.occlusionColumns
        .find((column) => worldX - arcade.x >= column.left && worldX - arcade.x < column.right)?.sortY ?? -Infinity;

    const indoorSpots = [
        ...REST_SEATS.filter((seat) => seat.building === 'tavern' && seat.occluder === 'stool')
            .map((seat) => ({ label: seat.id, tileX: seat.tileX, tileY: seat.tileY })),
        ...REST_STANDS.tavern.tiles
            .filter((tile) => tavern.isOpenFloor(tile.tileX, tile.tileY))
            .map((tile) => ({ label: `stand(${tile.tileX},${tile.tileY})`, tileX: tile.tileX, tileY: tile.tileY })),
    ];
    assert.ok(indoorSpots.length >= 6, 'covers all 3 bar stools and 3 open-floor stands');

    for (const spot of indoorSpots) {
        const foot = tileToWorld(spot.tileX, spot.tileY);
        const bx = Math.round(foot.x - imgLeft);
        const by = Math.round(foot.y - imgTop);
        let archOverlap = 0;
        let nonArchVisible = 0;
        for (let dy = -58; dy <= 0; dy++) {
            const py = by + dy;
            if (py < 0 || py >= occluder.height) continue;
            const depthY = imgTop + py;
            const agentD = surfaceD(depthY, Math.max(0, foot.y - depthY));
            for (let dx = -14; dx <= 14; dx++) {
                const px = bx + dx;
                if (px < 0 || px >= occluder.width) continue;
                const i = (py * occluder.width + px) * 4;
                if (occluder.data[i + 3] === 0) continue;
                const bldgH = occluder.data[i];
                const bldgD = surfaceD(depthY, bldgH);
                if (archMask[py * occluder.width + px]) {
                    archOverlap++;
                    assert.ok(bldgD > agentD, `${spot.label}: arcade (${px},${py}) must occlude indoor patron (${bldgD} > ${agentD})`);
                } else if (dy === 0) {
                    assert.equal(bldgH, 0, `${spot.label}: floor at foot (${px},${py}) has h = 0`);
                } else {
                    nonArchVisible++;
                    assert.ok(bldgD < agentD, `${spot.label}: interior (${px},${py}) must not hide patron (${bldgD} < ${agentD})`);
                }
            }
        }
        assert.ok(nonArchVisible > 500, `${spot.label}: patron body is visible against recessed interior`);
        assert.ok(archOverlap > 100, `${spot.label}: front arcade stays in front of patron behind beam/posts`);
    }

    // Entrance (23, 18) and outdoor front-row/beer-garden spots: Frontier surfaceDepth
    // agrees with the Tavern arcade's painter columns (POST_LINE_INSET = 0.25) so a patron
    // walking through the entrance is not clipped by the front arcade.
    const entranceFoot = tileToWorld(def.entrance.tileX, def.entrance.tileY);
    const ex = Math.round(entranceFoot.x - imgLeft);
    const ey = Math.round(entranceFoot.y - imgTop);
    let entranceArchChecks = 0;
    for (let dy = -58; dy < 0; dy++) {
        const py = ey + dy;
        if (py < 0 || py >= occluder.height) continue;
        const depthY = imgTop + py + 0.5;
        const agentD = surfaceD(depthY, Math.max(0, entranceFoot.y - depthY));
        for (let dx = -17; dx <= 17; dx++) {
            const px = ex + dx;
            if (px < 0 || px >= occluder.width) continue;
            const i = (py * occluder.width + px) * 4;
            if (occluder.data[i + 3] === 0) continue;
            const bldgD = surfaceD(depthY, occluder.data[i]);
            if (archMask[py * occluder.width + px]) {
                entranceArchChecks++;
                const painterOccludes = painterArchSortY(imgLeft + px) > entranceFoot.y;
                assert.equal(bldgD > agentD, painterOccludes, `entrance (${px},${py}) matches the Tavern arcade painter column`);
            } else {
                assert.ok(bldgD < agentD, `entrance (${px},${py}) stays in front of recessed interior`);
            }
        }
    }
    assert.ok(entranceArchChecks > 200, 'entrance overlaps and clears the front arcade');

    // Every front-arcade texel (including the four posts' bottom stone plinths)
    // retains its SW/SE wall face rather than flattening to face 0 (up).
    for (let y = 0; y < occluder.height; y++) {
        for (let x = 0; x < occluder.width; x++) {
            if (!archMask[y * occluder.width + x]) continue;
            const i = (y * occluder.width + x) * 4;
            if (occluder.data[i + 3] === 0) continue;
            const expectedFace = x < 158 ? 1 : 2;
            assert.equal(occluder.data[i + 2] >> 6, expectedFace, `arcade (${x},${y}) keeps wall face ${expectedFace}`);
        }
    }

    // Complete opaque character frames (wide walking poses at entrance and
    // veranda-front stands; SW sit/drink poses on all three bar stools,
    // including the east stool) match runtime painter occlusion without
    // extra Frontier clipping.
    const { frontEdgeFoot, landmarkFootprint } = await import('../../claudeville/src/presentation/character-mode/FootprintField.js');
    const { TILE_HALF_HEIGHT, TILE_HALF_WIDTH } = await import('../../claudeville/src/presentation/character-mode/Projection.js');
    const fp = landmarkFootprint(tavern);
    const openRects = tavern.openFloorRects();
    const painterBldgSortY = (px) => {
        const sx = Math.floor(px / 16) * 16;
        const sw = Math.min(16, occluder.width - sx);
        const colCenterX = imgLeft + sx + sw / 2;
        const clampedX = Math.max(fp.left.x, Math.min(fp.right.x, colCenterX));
        let sortY = frontEdgeFoot(fp, clampedX).y - TILE_HALF_HEIGHT - 0.5;
        for (const rect of openRects) {
            const westCorner = tileToWorld(rect.x0 - 0.5, rect.y0 - 0.5);
            const eastEdge = tileToWorld(rect.x1 + 0.5, rect.y0);
            if (colCenterX <= eastEdge.x) {
                const recessX = Math.max(westCorner.x, colCenterX);
                const recessY = westCorner.y + (recessX - westCorner.x) * (TILE_HALF_HEIGHT / TILE_HALF_WIDTH) - 0.5;
                sortY = Math.min(sortY, recessY);
            }
        }
        return sortY;
    };
    const manifestEntries = new Map(collectSpriteEntries(loadSpriteManifest()).map((e) => [e.id, e]));
    const footAnchorFor = (sheet, cell) => {
        for (let cy = cell - 1; cy >= 0; cy--) {
            for (let cx = 0; cx < cell; cx++) {
                if (sheet.data[((6 * cell + cy) * sheet.width + cx) * 4 + 3] >= 128) return cy + 1;
            }
        }
        return cell;
    };
    const assertFrameParity = (label, png, cell, col, row, footAnchorY, tileX, tileY, { allowHearthClear = false } = {}) => {
        const foot = tileToWorld(tileX, tileY);
        let checked = 0;
        for (let cy = 0; cy < cell; cy++) {
            for (let cx = 0; cx < cell; cx++) {
                if (png.data[((row * cell + cy) * png.width + (col * cell + cx)) * 4 + 3] < 128) continue;
                const wx = Math.round(foot.x - cell / 2 + cx);
                const wy = Math.round(foot.y - footAnchorY + cy);
                if (wy >= foot.y) continue;
                const px = wx - imgLeft;
                const py = wy - imgTop;
                if (px < 0 || px >= occluder.width || py < 0 || py >= occluder.height) continue;
                const oi = (py * occluder.width + px) * 4;
                if (occluder.data[oi + 3] === 0) continue;
                checked++;
                const depthY = wy + 0.5;
                const frontierOccluded = surfaceD(depthY, occluder.data[oi]) > surfaceD(depthY, Math.max(0, foot.y - depthY));
                const isArch = archMask[py * occluder.width + px] === 1;
                const painterOccluded = (painterBldgSortY(px) > foot.y) || (isArch && painterArchSortY(wx) > foot.y);
                if (allowHearthClear && !isArch && px >= 176) {
                    // Past BuildingSprite's recessed column (sx = 160..176), Frontier keeps
                    // the open hearth behind tavern-bar-e clear and never clips more than painter.
                    assert.ok(!frontierOccluded || painterOccluded, `${label}: Frontier must not clip more than painter at (${px},${py})`);
                } else {
                    assert.equal(frontierOccluded, painterOccluded, `${label}: Frontier matches painter at (${px},${py})`);
                }
            }
        }
        assert.ok(checked > 20, `${label}: checked opaque frame overlaps`);
    };

    for (const charId of ['agent.claude.mythos', 'agent.claude.fable', 'agent.codex.gpt6astra']) {
        const sheet = readPng(`characters/${charId}/sheet.png`);
        const cell = sheet.width / 8;
        const footY = footAnchorFor(sheet, cell);
        for (const spot of [
            { label: 'west-approach(19,16)', tileX: 19, tileY: 16 },
            { label: 'west-seam(19.9375,16)', tileX: 19.9375, tileY: 16 },
            { label: 'west-corner(20,16)', tileX: 20, tileY: 16 },
            { label: 'entrance(23,18)', tileX: def.entrance.tileX, tileY: def.entrance.tileY },
            ...REST_STANDS.tavern.tiles.filter((t) => !tavern.isOpenFloor(t.tileX, t.tileY) && t.tileY === 18)
                .map((t) => ({ label: `stand(${t.tileX},${t.tileY})`, tileX: t.tileX, tileY: t.tileY })),
        ]) {
            assertFrameParity(`${charId} walk-S @ ${spot.label}`, sheet, cell, 0, 0, footY, spot.tileX, spot.tileY);
            assertFrameParity(`${charId} walk-SE @ ${spot.label}`, sheet, cell, 1, 0, footY, spot.tileX, spot.tileY);
            assertFrameParity(`${charId} walk-NE @ ${spot.label}`, sheet, cell, 3, 0, footY, spot.tileX, spot.tileY);
        }
        const actions = readPng(`characters/${charId}/actions.png`);
        const strip = manifestEntries.get(charId)?.actionStrip;
        const acell = Number(strip?.cell) || actions.width / 8;
        const drinkRows = strip?.groups?.drink?.rows || strip?.groups?.sit?.rows || [];
        for (const seat of REST_SEATS.filter((s) => s.building === 'tavern' && s.occluder === 'stool')) {
            assertFrameParity(
                `${charId} drink @ ${seat.id}`,
                actions, acell, 7, drinkRows[0], footY, seat.tileX, seat.tileY,
                { allowHearthClear: seat.id === 'tavern-bar-e' },
            );
        }
    }

    // Outdoor beer-garden seats remain strictly in front of the arcade.
    for (const seat of REST_SEATS.filter((s) => s.building === 'tavern' && s.occluder === 'tavern')) {
        const foot = tileToWorld(seat.tileX, seat.tileY);
        const bx = Math.round(foot.x - imgLeft);
        const by = Math.round(foot.y - imgTop);
        for (let dy = -58; dy < 0; dy++) {
            const py = by + dy;
            if (py < 0 || py >= occluder.height) continue;
            const depthY = imgTop + py + 0.5;
            const agentD = surfaceD(depthY, Math.max(0, foot.y - depthY));
            for (let dx = -17; dx <= 17; dx++) {
                const px = bx + dx;
                if (px < 0 || px >= occluder.width) continue;
                const i = (py * occluder.width + px) * 4;
                if (occluder.data[i + 3] === 0) continue;
                assert.ok(surfaceD(depthY, occluder.data[i]) <= agentD, `${seat.id}: yard patron stays in front at (${px},${py})`);
            }
        }
    }
});

test('idle and pint-waiting Tavern seat reservations survive batch dispatch with lingering intents', () => {
    const renderer = Object.create(IsometricRenderer.prototype);
    const buildings = new Map(BUILDING_DEFS.map((def) => [def.type, new Building(def)]));
    const scenery = new SceneryEngine({ world: null, terrainSeed: 1, tileNoise: () => 0.5 });
    scenery.generateBridges();
    const grid = scenery.getWalkabilityGrid();
    const pathfinder = { isWalkable: (x, y) => Boolean(grid[y * MAP_SIZE + x]) };
    const allocator = new VisitTileAllocator();
    const restPlace = { type: 'rest-seat', restSeats: true, visitTiles: [] };

    const neonA = { id: 'hobotnica-v0.2.5', status: AgentStatus.IDLE, position: { tileX: 20, tileY: 21 } };
    const neonB = { id: 'githobotnica-ux-ui', status: AgentStatus.IDLE, position: { tileX: 20, tileY: 21 } };
    const leadWait = { id: 'lead-pint', status: AgentStatus.WORKING, position: { tileX: 20, tileY: 21 } };
    const worker = { id: 'worker-1', status: AgentStatus.WORKING, position: { tileX: 12, tileY: 12 } };

    const agentsMap = new Map([
        [neonA.id, neonA],
        [neonB.id, neonB],
        [leadWait.id, leadWait],
        [worker.id, worker],
    ]);
    const makeSprite = (agent, extra = {}) => ({
        agent,
        tile: agent.position,
        moving: false,
        waitTimer: 60,
        visitRole: null,
        _restSeat: null,
        _lastIntentId: null,
        _lastBuildingType: null,
        isArrivalPending: () => false,
        ...extra,
    });
    const spriteA = makeSprite(neonA);
    const spriteB = makeSprite(neonB);
    const spriteLead = makeSprite(leadWait, { _subagentWait: { since: 1, seenAt: 1, pint: true } });
    const spriteWorker = makeSprite(worker, { waitTimer: 0 });
    renderer.agentSprites = new Map([
        [neonA.id, spriteA],
        [neonB.id, spriteB],
        [leadWait.id, spriteLead],
        [worker.id, spriteWorker],
    ]);
    renderer.world = { agents: agentsMap, buildings, applyVisitLoads: () => {} };
    renderer.pathfinder = pathfinder;
    renderer.visitTileAllocator = allocator;
    const lingeringIntents = new Map([
        [neonA.id, { id: 'int-a', building: 'forge', source: 'tool', priority: 80 }],
        [neonB.id, { id: 'int-b', building: 'mine', source: 'quota', priority: 50 }],
        [leadWait.id, { id: 'int-lead', building: 'harbor', source: 'git', priority: 85 }],
        [worker.id, { id: 'int-work', building: 'forge', source: 'tool', priority: 80 }],
    ]);
    renderer.visitIntentManager = {
        reconcile: () => {},
        getIntentForAgent: (id) => lingeringIntents.get(id) || null,
    };
    allocator.updateContext({ buildings, agentSprites: renderer.agentSprites, pathfinder });

    const seatA = allocator.allocate({ agent: neonA, sprite: spriteA, building: restPlace, dayHour: 22 });
    spriteA.visitRole = 'rest';
    spriteA._restSeat = seatA.seat;
    const seatLead = allocator.allocate({ agent: leadWait, sprite: spriteLead, building: restPlace, dayHour: 22, restAt: 'tavern' });
    spriteLead.visitRole = 'rest';
    spriteLead._restSeat = seatLead.seat;

    // Slow-tick batch dispatch runs with lingering tool/quota/git intents on the idle and pint-waiting agents.
    renderer._updateVisitSystems(Date.now());

    const resA = allocator.reservations.get(allocator.agentReservationIds.get(neonA.id));
    const resLead = allocator.reservations.get(allocator.agentReservationIds.get(leadWait.id));
    const resWorker = allocator.reservations.get(allocator.agentReservationIds.get(worker.id));
    assert.equal(resA?.buildingType, REST_SEAT_BUILDING_TYPE, 'idle agent keeps its rest-seat reservation');
    assert.equal(resA?.slotId, seatA.slotId);
    assert.equal(resLead?.buildingType, REST_SEAT_BUILDING_TYPE, 'pint-waiting lead keeps its Tavern seat reservation');
    assert.equal(resLead?.slotId, seatLead.slotId);
    assert.equal(resWorker?.buildingType, 'forge', 'ordinary working agent still receives its batch work slot');

    // Second idle Neon agent arriving from the exact same spot must take a different seat.
    const seatB = allocator.allocate({ agent: neonB, sprite: spriteB, building: restPlace, dayHour: 22 });
    assert.ok(seatB?.seat, 'second idle agent gets a seat');
    assert.notEqual(seatB.seat.id, seatA.seat.id, 'second idle agent never double-books the first agent\'s Tavern seat');
    assert.notEqual(seatB.seat.id, seatLead.seat.id);
});

test('live seated sprites block double-booking after reservation expiry, and renewal recovers expired seats', (t) => {
    const buildings = new Map(BUILDING_DEFS.map((def) => [def.type, new Building(def)]));
    const scenery = new SceneryEngine({ world: null, terrainSeed: 1, tileNoise: () => 0.5 });
    scenery.generateBridges();
    const grid = scenery.getWalkabilityGrid();
    const pathfinder = { isWalkable: (x, y) => Boolean(grid[y * MAP_SIZE + x]) };
    const allocator = new VisitTileAllocator();
    const restPlace = { type: 'rest-seat', restSeats: true, visitTiles: [] };

    let now = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => now);

    const agentA = { id: 'neon-a', status: AgentStatus.IDLE, position: { tileX: 20, tileY: 21 } };
    const agentB = { id: 'neon-b', status: AgentStatus.IDLE, position: { tileX: 20, tileY: 21 } };
    const spriteA = new AgentSprite(agentA, {
        allocateVisitTile: (req) => allocator.allocate(req),
        releaseVisitReservation: (id) => allocator.release(id),
        renewVisitReservation: (id, resId) => allocator.renew(id, null, resId),
        getDayHour: () => 22,
        deferInitialTarget: true,
    });
    const spriteB = new AgentSprite(agentB, {
        allocateVisitTile: (req) => allocator.allocate(req),
        releaseVisitReservation: (id) => allocator.release(id),
        renewVisitReservation: (id, resId) => allocator.renew(id, null, resId),
        getDayHour: () => 22,
        deferInitialTarget: true,
    });
    spriteA.setTilePosition(20, 21);
    spriteB.setTilePosition(20, 21);
    allocator.updateContext({ buildings, agentSprites: [spriteA, spriteB], pathfinder });

    // Agent A claims its Tavern seat and settles on it.
    spriteA.settleAtDestination();
    const seatA = spriteA._restSeat;
    assert.ok(seatA, 'agent A claims a seat');
    const firstResId = spriteA._lastReservationId;

    // Place renewal keeps the 60s place TTL and rejects mismatched reservation IDs.
    now += 10_000;
    assert.equal(allocator.renew(agentA.id, null, 'visit:wrong'), false, 'mismatched reservationId fails renewal');
    assert.equal(allocator.renew(agentA.id, null, firstResId), true);
    const renewed = allocator.reservations.get(firstResId);
    assert.equal(renewed.expiresAt, now + 60_000, 'place renewal preserves the 60 s place TTL');

    // Simulate a long hidden-tab pause past the 60 s TTL: cleanup drops A's reservation.
    now += 90_000;
    allocator.cleanup(now);
    assert.equal(allocator.reservations.size, 0);

    // Even with A's reservation expired, B must NOT be handed A's occupied seat.
    const allocB = allocator.allocate({ agent: agentB, sprite: spriteB, building: restPlace, dayHour: 22 });
    assert.ok(allocB?.seat, 'agent B gets a free seat');
    assert.notEqual(allocB.seat.id, seatA.id, 'occupied live sprite blocks double-booking after TTL expiry');

    // On A's next dwell renewal, A detects renewal failure and re-claims its own seat without moving.
    spriteA._renewVisitReservation();
    assert.equal(spriteA._restSeat?.id, seatA.id, 'agent A keeps its own seat when re-claiming');
    assert.equal(spriteA.moving, false, 'agent A stays seated without flickering');
    const reclaimed = allocator.reservations.get(allocator.agentReservationIds.get(agentA.id));
    assert.equal(reclaimed?.buildingType, REST_SEAT_BUILDING_TYPE);
    assert.equal(reclaimed?.slotId, `seat:${seatA.id}`);
});

test('duplicate rest-seat guard evicts an extra claimant to a free Tavern seat', () => {
    const renderer = Object.create(IsometricRenderer.prototype);
    const buildings = new Map(BUILDING_DEFS.map((def) => [def.type, new Building(def)]));
    const scenery = new SceneryEngine({ world: null, terrainSeed: 1, tileNoise: () => 0.5 });
    scenery.generateBridges();
    const grid = scenery.getWalkabilityGrid();
    const pathfinder = { isWalkable: (x, y) => Boolean(grid[y * MAP_SIZE + x]) };
    const allocator = new VisitTileAllocator();
    const yardW = REST_SEATS.find((seat) => seat.id === 'tavern-yard-w');

    const makeIdleSprite = (id) => {
        const sprite = new AgentSprite({ id, status: AgentStatus.IDLE, position: { tileX: yardW.tileX, tileY: yardW.tileY } }, {
            allocateVisitTile: (req) => allocator.allocate(req),
            releaseVisitReservation: (agentId) => allocator.release(agentId),
            renewVisitReservation: (agentId, resId) => allocator.renew(agentId, null, resId),
            getDayHour: () => 22,
            deferInitialTarget: true,
        });
        sprite.setTilePosition(yardW.tileX, yardW.tileY);
        return sprite;
    };

    const holder = makeIdleSprite('holder');
    const intruder = makeIdleSprite('intruder');
    renderer.agentSprites = new Map([[holder.agent.id, holder], [intruder.agent.id, intruder]]);
    renderer.visitTileAllocator = allocator;
    renderer.behaviorMetrics = { stationaryRetargets: 0 };
    allocator.updateContext({ buildings, agentSprites: renderer.agentSprites, pathfinder });

    // Holder legitimately reserves and sits at tavern-yard-w.
    holder.settleAtDestination();
    assert.equal(holder._restSeat?.id, 'tavern-yard-w');

    // Force intruder onto the exact same seat without a valid reservation.
    intruder.visitRole = 'rest';
    intruder._restSeat = holder._restSeat;
    intruder._restBuilding = 'tavern';
    intruder.waitTimer = 60;

    renderer._resolveDuplicateRestSeats();

    assert.equal(holder._restSeat?.id, 'tavern-yard-w', 'rightful reservation holder keeps its seat');
    assert.ok(intruder._restSeat?.id, 'evicted duplicate gets a new seat');
    assert.notEqual(intruder._restSeat.id, 'tavern-yard-w', 'evicted duplicate moves to a distinct free seat');
    assert.equal(renderer.behaviorMetrics.stationaryRetargets, 1);
});
