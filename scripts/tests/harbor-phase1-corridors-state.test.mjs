import test from 'node:test';
import assert from 'node:assert/strict';

import { MAP_SIZE } from '../../claudeville/src/config/constants.js';
import { OFFSHORE_SCENERY } from '../../claudeville/src/config/scenery.js';
import {
    BERTHS,
    COAST_ANCHORAGE_SLOTS,
    COMMIT_LAGOON_SQUAD_ANCHORAGES,
    HARBOR_BUOY_OBSTACLES,
    HARBOR_CORRIDOR_FAMILIES,
    HARBOR_INBOUND_ENTRIES,
    HARBOR_LANE_NODES,
    HARBOR_MIDDLE_PIER_LEAD_OUT,
    HARBOR_OFFSHORE_OBSTACLES,
    HARBOR_OPEN_SEA_CORRIDORS,
    HARBOR_SEA_EXITS,
    HARBOR_SEA_STACK_OBSTACLES,
    HARBOR_TAUT_MAX_LEG,
    RUNIC_TIDE_TERRACE_OVAL,
    buildDockLayoutFresh,
    composeCorridorPath,
    harborCorridorFamily,
    harborSailCruiseSpeed,
    harborWaterField,
    routeLengthTiles,
} from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import {
    CAST_OFF_MS,
    FORCE_SPEED_SCALE,
    HARBOR_EXITING_RETENTION_RANK,
    HARBOR_FLEET_HOLD_MS,
    INBOUND_EXIT_BERTH_CLEAR_TILES,
    INBOUND_EXIT_WEIGH_MS,
    OFFSHORE_SPEED_SCALE,
    INBOUND_ARRIVAL_MAX_MS,
    INBOUND_ARRIVAL_MIN_MS,
    INBOUND_MOORED_DWELL_MS,
    PR_SHIP_MOOR_MS,
    buildProjectedDockTargets,
    findMooredPullRequest,
    harborShipRetentionRank,
    inboundArrivalDurationMs,
    inboundArrivalRouteTiles,
    inboundArrivalTile,
    inboundExitTile,
    inboundExitTimeline,
    isForcePush,
    planDepartureVoyage,
    pullRequestIdentity,
    reduceHarborTrafficState,
    sampleDepartureDistance,
} from '../../claudeville/src/presentation/character-mode/HarborState.js';
import { HarborTraffic, normalizeGitEvent, normalizeHarborPullRequestEvent } from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import { ambientFrame } from '../../claudeville/src/presentation/character-mode/FramePacing.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';

// Phase 1 Wave 1A-1: the offshore obstacle field, the four open-sea
// corridors, force-push pacing and the inbound arrive → moor → exit cycle.

const field = harborWaterField();
const dist = (a, b) => Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY);
const nodeTile = (id) => field.lanes.nodes[field.lanes.byId.get(id)];

const STARTS = [
    ...COAST_ANCHORAGE_SLOTS.map(slot => ({ name: slot.name, tileX: slot.tileX + (slot.leadDx || 0), tileY: slot.tileY + (slot.leadDy || 0), zone: slot.zone || 'coast' })),
    ...COMMIT_LAGOON_SQUAD_ANCHORAGES.map(a => ({ ...a, zone: 'commit-lagoon' })),
    ...BERTHS.map((b, i) => ({ ...b, name: `berth ${i}`, zone: 'harbor' })),
].map(start => ({ ...start, from: field.nearestClear(start, 0.6) }));

// Every corridor path a start in each family can sail.
function corridorPaths() {
    const out = [];
    for (const start of STARTS) {
        const family = harborCorridorFamily({ anchorageName: start.name, zone: start.zone, tile: start.from });
        for (const corridorId of HARBOR_CORRIDOR_FAMILIES[family]) {
            out.push({ start, corridorId, path: composeCorridorPath(start.from, corridorId) });
        }
    }
    return out;
}

function sample(path, step = 0.1) {
    const out = [];
    for (let i = 0; i < path.length - 1; i++) {
        const a = path[i];
        const b = path[i + 1];
        const n = Math.max(1, Math.ceil(dist(a, b) / step));
        for (let s = 0; s <= n; s++) out.push({ tileX: a.tileX + (b.tileX - a.tileX) * (s / n), tileY: a.tileY + (b.tileY - a.tileY) * (s / n) });
    }
    return out;
}

// The last `tiles` ground tiles of a path.
function tailOf(path, tiles) {
    const out = [path[path.length - 1]];
    let run = 0;
    for (let i = path.length - 1; i > 0 && run < tiles; i--) {
        run += dist(path[i - 1], path[i]);
        out.unshift(path[i - 1]);
    }
    return out;
}

const terraceR = ({ x, y }) => Math.hypot((x - RUNIC_TIDE_TERRACE_OVAL.centerX) / RUNIC_TIDE_TERRACE_OVAL.radiusX, (y - RUNIC_TIDE_TERRACE_OVAL.centerY) / RUNIC_TIDE_TERRACE_OVAL.radiusY);
const TERRACE_RIM = Array.from({ length: 1440 }, (_, i) => {
    const a = (i / 1440) * Math.PI * 2;
    return { x: RUNIC_TIDE_TERRACE_OVAL.centerX + Math.cos(a) * RUNIC_TIDE_TERRACE_OVAL.radiusX, y: RUNIC_TIDE_TERRACE_OVAL.centerY + Math.sin(a) * RUNIC_TIDE_TERRACE_OVAL.radiusY };
});
const rimDistancePx = (world) => (terraceR(world) <= 1 ? 0 : Math.min(...TERRACE_RIM.map(p => Math.hypot(p.x - world.x, p.y - world.y))));

test('1.1: the obstacle field holds the Terrace oval, every offshore prop and every buoy', () => {
    assert.deepEqual({ ...RUNIC_TIDE_TERRACE_OVAL }, { centerX: 784, centerY: 252, radiusX: 162, radiusY: 99 });
    const ids = HARBOR_OFFSHORE_OBSTACLES.map(obstacle => obstacle.id);
    for (const id of ['prop.seaStack.a', 'prop.seaStack.b', 'prop.seaStack.c', 'prop.reefWreck', 'prop.beaconRock']) assert.ok(ids.includes(id), id);
    assert.equal(HARBOR_OFFSHORE_OBSTACLES.filter(obstacle => obstacle.id.startsWith('prop.farShore.')).length, 4);
    assert.equal(HARBOR_SEA_STACK_OBSTACLES.length, OFFSHORE_SCENERY.filter(prop => prop.id.startsWith('prop.seaStack.')).length);
    const half = (id) => {
        const rect = HARBOR_OFFSHORE_OBSTACLES.find(obstacle => obstacle.id === id);
        return (rect.x1 - rect.x0) / 2;
    };
    assert.ok(Math.abs(half('prop.seaStack.a') - 1.0) < 1e-9);
    assert.ok(Math.abs(half('prop.reefWreck') - 1.4) < 1e-9);
    assert.ok(Math.abs(half('prop.beaconRock') - 1.2) < 1e-9);
    // Phase 1 fix — each prop also carries its drawn sprite's opaque
    // envelope (world-space bands; harbor-water-bounds checks the PNGs).
    for (const obstacle of HARBOR_OFFSHORE_OBSTACLES) {
        assert.ok(obstacle.spriteRects.length >= 2, `${obstacle.key} has no sprite envelope`);
        const top = Math.min(...obstacle.spriteRects.map(rect => rect.y0));
        const base = tileToWorld(OFFSHORE_SCENERY.find(prop => (prop.key || prop.id) === obstacle.key));
        assert.ok(base.y - top > 25, `${obstacle.key} envelope rises up the screen`);
    }
    // Each reads as solid in the water field.
    for (const prop of OFFSHORE_SCENERY) {
        if (!HARBOR_OFFSHORE_OBSTACLES.some(obstacle => obstacle.id === prop.id)) continue;
        if (prop.id.startsWith('prop.farShore.')) continue;
        assert.equal(field.clearance(prop.tileX, prop.tileY), 0, `${prop.id} reads as water`);
    }
    for (const buoy of HARBOR_BUOY_OBSTACLES) assert.ok(field.clearance(buoy.tileX, buoy.tileY) <= 0, `buoy ${buoy.id}`);
    assert.ok(HARBOR_BUOY_OBSTACLES.some(buoy => buoy.tileX === 26 && buoy.tileY === 6), 'the lagoon channel buoy');
});

test('1.2: raw corridor legs are graph edges under 11 t, and the whole graph connects', () => {
    const { nodes, edges, byId } = field.lanes;
    assert.equal(nodes.length, HARBOR_LANE_NODES.length);
    const seen = new Set([0]);
    const queue = [0];
    while (queue.length) for (const { to } of edges[queue.shift()]) if (!seen.has(to)) { seen.add(to); queue.push(to); }
    assert.equal(seen.size, nodes.length, 'every lane node connects');
    assert.deepEqual([...HARBOR_SEA_EXITS].sort(), ['open-sea.east', 'open-sea.lagoon-ne', 'open-sea.ne', 'open-sea.se']);
    for (const corridor of Object.values(HARBOR_OPEN_SEA_CORRIDORS)) {
        assert.equal(corridor.waypoints[corridor.waypoints.length - 1], corridor.id);
        for (let i = 1; i < corridor.waypoints.length; i++) {
            const a = byId.get(corridor.waypoints[i - 1]);
            const b = byId.get(corridor.waypoints[i]);
            assert.ok(edges[a].some(edge => edge.to === b), `${corridor.waypoints[i - 1]} → ${corridor.waypoints[i]} is not a lane edge`);
            assert.ok(dist(nodes[a], nodes[b]) < 11, `${corridor.id} leg ${i} is ${dist(nodes[a], nodes[b]).toFixed(2)} t`);
        }
    }
    assert.equal(HARBOR_TAUT_MAX_LEG, 16);
});

// The indexes in `path` of each waypoint id, in order: -1 for one skipped.
function waypointIndexes(path, ids) {
    const out = [];
    let cursor = 0;
    for (const id of ids) {
        const node = id === 'harbor.middle-pier-lead-out' ? HARBOR_MIDDLE_PIER_LEAD_OUT : nodeTile(id);
        const index = path.findIndex((point, i) => i >= cursor && dist(point, node) < 1e-6);
        out.push(index);
        if (index >= 0) cursor = index + 1;
    }
    return out;
}

function assertWaypointsInOrder(path, ids, label) {
    const indexes = waypointIndexes(path, ids);
    ids.forEach((id, i) => assert.ok(indexes[i] >= 0, `${label} skips ${id} (indexes ${indexes.join(', ')})`));
    for (let i = 1; i < indexes.length; i++) assert.ok(indexes[i] > indexes[i - 1], `${label}: ${ids[i]} out of order`);
}

test('1.2: composed corridor paths keep their mandatory waypoints, stay on water and leave the map', () => {
    for (const { start, corridorId, path } of corridorPaths()) {
        const label = `${start.name} → ${corridorId}`;
        const waypoints = HARBOR_OPEN_SEA_CORRIDORS[corridorId].waypoints;
        // Downstream of where the hull joins, every waypoint in order (a
        // hull past the gate joins at a later one: the last two, the far
        // sea and the exit, are never past).
        const indexes = waypointIndexes(path, waypoints);
        const joined = indexes.findIndex(index => index >= 0);
        assert.ok(joined >= 0 && joined <= waypoints.length - 2, `${label} joins at ${waypoints[joined]}`);
        assertWaypointsInOrder(path, waypoints.slice(joined), label);
        const end = path[path.length - 1];
        assert.ok(end.tileX > MAP_SIZE - 1 || end.tileY < 0, `${label} ends on the map`);
        for (const point of sample(path)) {
            assert.ok(field.clearance(point.tileX, point.tileY) > 0.25,
                `${label} touches an obstacle at (${point.tileX.toFixed(2)}, ${point.tileY.toFixed(2)})`);
        }
    }
});

test('1.2: a hull upstream of each gate sails every mandatory waypoint in order', () => {
    // Known upstream starts: each lies short of its corridor's gate, so the
    // gate and every waypoint after it are required, in order.
    const upstream = [
        { label: 'Middle Pier channel', from: { tileX: 34.5, tileY: 19.85 }, corridorId: 'open-sea.east', lead: ['harbor.middle-pier-lead-out'] },
        { label: 'North Pier channel', from: { tileX: 34.6, tileY: 17.6 }, corridorId: 'open-sea.east', lead: [] },
        { label: 'inner harbor', from: { tileX: 36.3, tileY: 21.9 }, corridorId: 'open-sea.ne', lead: [] },
        { label: 'Southern Strand', from: { tileX: 35.8, tileY: 27.45 }, corridorId: 'open-sea.se', lead: [] },
        { label: 'Commit Lagoon West', from: { tileX: 7.75, tileY: 8.55 }, corridorId: 'open-sea.lagoon-ne', lead: [] },
    ];
    for (const { label, from, corridorId, lead } of upstream) {
        const start = field.nearestClear(from, 0.6);
        const path = composeCorridorPath(start, corridorId);
        assert.ok(dist(path[0], start) < 1e-9, `${label} starts at its mooring`);
        assertWaypointsInOrder(path, [...lead, ...HARBOR_OPEN_SEA_CORRIDORS[corridorId].waypoints], `${label} → ${corridorId}`);
    }
});

test('1.2: a hull already past a gate joins downstream, never sailing back to it', () => {
    // Out in the roadstead north of `roadstead.east`: the ne corridor joins
    // at `roadstead.north-east` and sails every waypoint after it.
    const from = field.nearestClear({ tileX: 40.5, tileY: 12.0 }, 0.6);
    const path = composeCorridorPath(from, 'open-sea.ne');
    const [gate, ...rest] = HARBOR_OPEN_SEA_CORRIDORS['open-sea.ne'].waypoints;
    assert.equal(waypointIndexes(path, [gate])[0], -1, 'sails back to the gate');
    assertWaypointsInOrder(path, rest, 'roadstead → open-sea.ne');
    // Off the lagoon's east mouth, past `lagoon.east`: joins at `sea.north`.
    const lagoon = composeCorridorPath(field.nearestClear({ tileX: 28.5, tileY: 3.3 }, 0.6), 'open-sea.lagoon-ne');
    assert.equal(waypointIndexes(lagoon, ['lagoon.east'])[0], -1, 'sails back into the lagoon');
    assertWaypointsInOrder(lagoon, HARBOR_OPEN_SEA_CORRIDORS['open-sea.lagoon-ne'].waypoints.slice(1), 'lagoon mouth → open-sea.lagoon-ne');
});

test('1.2: a hull still inside the Middle Pier channel leads out through (37.2, 19.85)', () => {
    assert.deepEqual({ ...HARBOR_MIDDLE_PIER_LEAD_OUT }, { tileX: 37.2, tileY: 19.85 });
    const inside = { tileX: 34.5, tileY: 19.85 };
    for (const corridorId of HARBOR_CORRIDOR_FAMILIES.pier) {
        const path = composeCorridorPath(inside, corridorId);
        assert.ok(path.some(point => dist(point, HARBOR_MIDDLE_PIER_LEAD_OUT) < 1e-6), `${corridorId} skips the lead-out`);
    }
    const outside = composeCorridorPath(field.nearestClear({ tileX: 30, tileY: 3 }, 0.6), 'open-sea.ne');
    assert.ok(!outside.some(point => dist(point, HARBOR_MIDDLE_PIER_LEAD_OUT) < 1e-6), 'a hull outside the channel never detours to it');
    // Both sides of the lead-out on the channel line: just inside it leads
    // out first; just past it never sails back to it.
    for (const corridorId of HARBOR_CORRIDOR_FAMILIES.pier) {
        const justInside = composeCorridorPath({ tileX: 36.6, tileY: 19.85 }, corridorId);
        assertWaypointsInOrder(justInside, ['harbor.middle-pier-lead-out', HARBOR_OPEN_SEA_CORRIDORS[corridorId].waypoints.at(-1)], `just inside → ${corridorId}`);
        const justPast = composeCorridorPath({ tileX: 37.6, tileY: 19.95 }, corridorId);
        assert.ok(!justPast.some(point => dist(point, HARBOR_MIDDLE_PIER_LEAD_OUT) < 1e-6), `just past the lead-out, ${corridorId} sails back to it`);
    }
});

test('1.1: corridor paths clear the Terrace; dissolves and exits keep 300 px off its rim', () => {
    for (const { start, corridorId, path } of corridorPaths()) {
        const label = `${start.name} → ${corridorId}`;
        for (const point of sample(path, 0.2)) {
            assert.ok(terraceR(tileToWorld(point.tileX, point.tileY)) > 1, `${label} crosses the Terrace oval`);
        }
        for (const point of sample(tailOf(path, 8), 0.5)) {
            const px = rimDistancePx(tileToWorld(point.tileX, point.tileY));
            assert.ok(px >= 300, `${label} dissolves ${px.toFixed(0)} px from the Terrace rim`);
        }
    }
    for (const exit of HARBOR_SEA_EXITS) {
        const world = tileToWorld(nodeTile(exit).tileX, nodeTile(exit).tileY);
        assert.ok(rimDistancePx(world) >= 300, `${exit} lies ${rimDistancePx(world).toFixed(0)} px from the rim`);
    }
    const ne = tileToWorld(nodeTile('open-sea.ne').tileX, nodeTile('open-sea.ne').tileY);
    const centre = Math.hypot(ne.x - RUNIC_TIDE_TERRACE_OVAL.centerX, ne.y - RUNIC_TIDE_TERRACE_OVAL.centerY);
    assert.ok(centre > 1000, `the ne exit lies ${centre.toFixed(0)} px from the Terrace centre`);
});

test('1.2: a corridor is bound by anchorage family', () => {
    assert.deepEqual([...HARBOR_CORRIDOR_FAMILIES.pier], ['open-sea.east', 'open-sea.ne', 'open-sea.se']);
    assert.deepEqual([...HARBOR_CORRIDOR_FAMILIES.south], ['open-sea.se', 'open-sea.east', 'open-sea.ne']);
    assert.deepEqual([...HARBOR_CORRIDOR_FAMILIES.north], ['open-sea.ne', 'open-sea.east']);
    assert.deepEqual([...HARBOR_CORRIDOR_FAMILIES.lagoon], ['open-sea.lagoon-ne', 'open-sea.ne']);
    assert.equal(harborCorridorFamily({ anchorageName: 'Southern Strand' }), 'south');
    assert.equal(harborCorridorFamily({ anchorageName: 'Pharos Reach' }), 'north');
    assert.equal(harborCorridorFamily({ zone: 'commit-lagoon' }), 'lagoon');
    assert.equal(harborCorridorFamily({ anchorageName: 'Middle Pier Berth' }), 'pier');
});

const T = Date.parse('2026-12-01T10:00:00Z');
const S = 1000;
const REPO = '/w/phase1';
const norm = (raw) => normalizeGitEvent({ project: REPO, repoRoot: REPO, ...raw }, {}, 0, { fallbackTimestamp: T });

test('1.4: every force flag is a force push', () => {
    assert.equal(isForcePush(true), true);
    assert.equal(isForcePush('lease'), true);
    assert.equal(isForcePush('includes'), true);
    for (const flag of [false, null, undefined, 'force', 1]) assert.equal(isForcePush(flag), false, String(flag));
});

test('1.6: an inbound hull arrives on its route clock, then dwells from mooring', () => {
    const pull = { id: 'pull-a', type: 'pull', remote: 'origin', branch: 'main', targetRef: 'main', success: true, exitCode: 0, timestamp: T };
    let state = reduceHarborTrafficState(null, [norm(pull)], { now: T + S, motionScale: 1 });
    const ship = state.ships.get('inbound:pull-a');
    assert.equal(ship.status, 'arriving');
    assert.equal(ship.fromSea, true);
    assert.equal(ship.seaEntry, true, 'an arrival from open sea');
    for (const entry of HARBOR_INBOUND_ENTRIES) assert.ok(entry.tileX > MAP_SIZE - 1, 'entries lie off the far east edge');
    // The route clock: within the cruise band (the 14–32 s window yields to it).
    assert.ok(ship.arrivingDuration >= INBOUND_ARRIVAL_MIN_MS);
    assert.equal(ship.arrivedAt, ship.arrivingStartedAt + ship.arrivingDuration);
    const mooredAt = ship.arrivedAt;
    state = reduceHarborTrafficState(state, [], { now: mooredAt + S, motionScale: 1 });
    assert.equal(state.ships.get('inbound:pull-a').status, 'docked');
    // The dwell counts from mooring, not from the event.
    state = reduceHarborTrafficState(state, [], { now: mooredAt + INBOUND_MOORED_DWELL_MS - S, motionScale: 1 });
    assert.equal(state.ships.get('inbound:pull-a').status, 'docked');
    state = reduceHarborTrafficState(state, [], { now: mooredAt + INBOUND_MOORED_DWELL_MS + S, motionScale: 1 });
    const exiting = state.ships.get('inbound:pull-a');
    assert.equal(exiting.status, 'exiting');
    assert.equal(exiting.isInbound, true);
    assert.equal(exiting.arrivingKind, 'pull');
    assert.ok(exiting.exitFromTile && exiting.exitToId && exiting.exitDuration > 0 && exiting.exitPlan);
    assert.ok(HARBOR_SEA_EXITS.includes(exiting.exitToId));
    assert.ok(harborShipRetentionRank(exiting) === HARBOR_EXITING_RETENTION_RANK
        && HARBOR_EXITING_RETENTION_RANK < harborShipRetentionRank({ status: 'docked' }), 'exiting ranks below published cargo');
    state = reduceHarborTrafficState(state, [], { now: exiting.exitStartedAt + exiting.exitDuration, motionScale: 1 });
    assert.equal(state.ships.has('inbound:pull-a'), false, 'retires once sailed out');
});

test('1.6: under reduced motion a pull or fetch cutter lies static at its mooring, then retires in place', () => {
    for (const [type, kind, status] of [['pull', 'pull', 'docked'], ['fetch', 'fetch', 'anchored']]) {
        const raw = { id: `${type}-b`, type, remote: 'origin', branch: 'main', targetRef: 'main', success: true, exitCode: 0, timestamp: T };
        const id = `inbound:${type}-b`;
        let state = reduceHarborTrafficState(null, [norm(raw)], { now: T + S, motionScale: 0 });
        const ship = state.ships.get(id);
        assert.ok(ship, `${type}: the static cutter exists`);
        assert.equal(ship.status, status, `${type}: moored at once`);
        assert.equal(ship.arrivingKind, kind);
        assert.equal(ship.arrivedAt, T + S, `${type}: its dwell runs from now`);
        state = reduceHarborTrafficState(state, [], { now: T + S + INBOUND_MOORED_DWELL_MS - S, motionScale: 0 });
        assert.equal(state.ships.get(id)?.status, status, `${type}: still moored inside its dwell`);
        state = reduceHarborTrafficState(state, [], { now: T + S + INBOUND_MOORED_DWELL_MS + 1, motionScale: 0 });
        assert.equal(state.ships.has(id), false, `${type}: retires the moment its dwell ends, never sailing out`);
    }
});

const agent = (events) => ({ id: 'a', sessionId: 'a', projectPath: REPO, repoRoot: REPO, gitEvents: events });
const pr = (action, n, at) => ({
    id: `${action}-${n}`, type: 'pr', action, project: REPO, repoRoot: REPO, ts: at, completedAt: at + S,
    success: true, exitCode: 0, url: `https://github.com/o/r/pull/${n}`, inferred: true, observed: false,
});

test('numbered URL-less cutters match only their own PR and accept metadata on replay', () => {
    const create = { ...pr('create', 7, T), url: '', number: 7 };
    const merge = { ...pr('merge', 8, T + 2 * S), url: '', number: 8 };
    const at = T + 4 * S;
    const reduce = (state, events, now) => reduceHarborTrafficState(state,
        events.map(event => normalizeHarborPullRequestEvent(event)), { now, motionScale: 0 });
    let state = reduce(null, [create, merge], at);
    assert.equal(state.ships.get('pr:create-7').arrivingKind, 'pr');
    assert.equal(state.ships.get('pr:merge-8').arrivingKind, 'pr-merge');
    state = reduce(state, [{ ...create, title: 'Opened seven' }, { ...merge, title: 'Merged eight' }], at + S);
    assert.equal(state.ships.get('pr:create-7').prTitle, 'Opened seven');
    assert.equal(state.ships.get('pr:merge-8').prTitle, 'Merged eight');
    assert.equal(state.ships.get('pr:merge-8').prMergedAt, merge.ts);
    assert.equal(state.ships.size, 2);
});

// A PR cutter opened at T, sailed in, moored, and expired: now sailing out.
function exitingCutter(harbor, n, events) {
    events.push(pr('create', n, T));
    harbor.reconcile([agent([...events])], T + 2 * S);
    const ship = harbor.state.ships.get(`pr:create-${n}`);
    assert.equal(ship.status, 'arriving');
    harbor.reconcile([agent([...events])], ship.arrivedAt + S);
    const expireAt = harbor.state.ships.get(`pr:create-${n}`).prMooredAt + PR_SHIP_MOOR_MS + S;
    harbor.reconcile([agent([...events])], expireAt);
    assert.equal(harbor.state.ships.get(`pr:create-${n}`).status, 'exiting');
    return expireAt;
}

test('1.6: an exact merge turns an exiting PR cutter back; a URL-less merge never does', () => {
    const harbor = new HarborTraffic({});
    const events = [];
    const at = exitingCutter(harbor, 7, events);
    const { state } = harbor;
    // The URL-less fallback skips a cutter already sailing out.
    assert.equal(findMooredPullRequest(state, { project: REPO }), null);
    assert.equal(findMooredPullRequest(state, { project: REPO, url: 'https://github.com/o/r/pull/7' })?.id, 'pr:create-7');
    assert.equal(findMooredPullRequest(state, { project: REPO, number: 7 })?.id, 'pr:create-7');
    events.push(pr('merge', 7, at + S));
    harbor.reconcile([agent([...events])], at + 2 * S);
    const ship = harbor.state.ships.get('pr:create-7');
    assert.equal(ship?.status, 'arriving', 'turned back to the quay');
    assert.ok(!ship.exitStartedAt, 'the exit is cleared');
    harbor.dispose();
});

test('1.6: an exiting PR cutter holds its roadstead berth until it has sailed clear of it', () => {
    const base = new HarborTraffic({});
    const baseEvents = [];
    const at = exitingCutter(base, 8, baseEvents);
    const exiting = base.state.ships.get('pr:create-8');
    const held = exiting.inboundRoadsteadTile;
    const timeline = inboundExitTimeline(exiting);
    assert.equal(timeline.weighMs, INBOUND_EXIT_WEIGH_MS);
    // The first instant it lies INBOUND_EXIT_BERTH_CLEAR_TILES off its berth.
    let clearAt = timeline.weighEndAt;
    while (Math.hypot(inboundExitTile(exiting, clearAt).tileX - exiting.exitFromTile.tileX, inboundExitTile(exiting, clearAt).tileY - exiting.exitFromTile.tileY) < INBOUND_EXIT_BERTH_CLEAR_TILES) clearAt += 50;
    assert.ok(clearAt > exiting.exitStartedAt + 2000, 'still on its berth 2 s after weighing anchor');
    const opened = (offsetMs) => {
        const harbor = new HarborTraffic({});
        const events = [];
        exitingCutter(harbor, 8, events);
        const when = harbor.state.ships.get('pr:create-8').exitStartedAt + offsetMs;
        events.push(pr('create', 9, when - 1));
        harbor.reconcile([agent([...events])], when);
        const tile = harbor.state.ships.get('pr:create-9').inboundRoadsteadTile;
        harbor.dispose();
        return tile;
    };
    // Reserved through the weigh-anchor hold and its first strokes.
    for (const offset of [500, 2000]) assert.notDeepEqual(opened(offset), held, `berth released ${offset} ms into the exit`);
    // Released once the cutter has cleared the berth radius.
    assert.deepEqual(opened(clearAt - exiting.exitStartedAt + 100), held, 'berth still held after the cutter cleared it');
    assert.ok(at > 0);
    base.dispose();
});

test('1.6: PR identity is repo-qualified: a number matches, a contradictory repository never does', () => {
    assert.deepEqual(pullRequestIdentity({ url: 'https://github.com/Owner/Repo/pull/7' }), { repo: 'github.com/owner/repo', number: 7, ref: 'Owner/Repo#7' });
    assert.equal(pullRequestIdentity({ number: 7 }).number, 7);
    const harbor = new HarborTraffic({});
    const events = [pr('create', 7, T)];
    events[0].url = 'https://github.com/a/r/pull/7';
    harbor.reconcile([agent([...events])], T + 2 * S);
    const ship = harbor.state.ships.get('pr:create-7');
    assert.equal(ship.prNumber, 7);
    assert.equal(ship.prRepo, 'github.com/a/r');
    assert.equal(ship.prRef, 'a/r#7');
    const { state } = harbor;
    // A bare numeric `number: 7` matches its cutter.
    assert.equal(findMooredPullRequest(state, { project: REPO, number: 7 })?.id, 'pr:create-7');
    assert.equal(findMooredPullRequest(state, { project: REPO, url: 'https://github.com/a/r/pull/7' })?.id, 'pr:create-7');
    // The same number on another repository (a fork, the upstream) is a
    // different pull request, even in the same local project.
    assert.equal(findMooredPullRequest(state, { project: REPO, url: 'https://github.com/b/r/pull/7' }), null);
    assert.equal(findMooredPullRequest(state, { project: REPO, url: 'https://github.com/b/r/pull/7', number: 7 }), null);
    events.push({ ...pr('merge', 7, T + 10 * S), url: 'https://github.com/b/r/pull/7' });
    harbor.reconcile([agent([...events])], T + 11 * S);
    assert.equal(harbor.state.ships.get('pr:create-7')?.arrivingKind, 'pr', 'the fork\'s merge leaves the cutter moored');
    harbor.dispose();
});

test('1.6: a merge after the exit has already sailed arrives fresh from open sea', () => {
    const harbor = new HarborTraffic({});
    const events = [];
    exitingCutter(harbor, 11, events);
    const exiting = harbor.state.ships.get('pr:create-11');
    const endsAt = exiting.exitStartedAt + exiting.exitDuration;
    // A suspended tab: no reduce between the exit's end and the merge.
    events.push(pr('merge', 11, endsAt + 5 * S));
    harbor.reconcile([agent([...events])], endsAt + 6 * S);
    assert.equal(harbor.state.ships.has('pr:create-11'), false, 'the sailed-out cutter retired');
    const fresh = harbor.state.ships.get('pr:merge-11');
    assert.ok(fresh, 'the merge sails in its own cutter');
    assert.equal(fresh.status, 'arriving');
    assert.equal(fresh.seaEntry, true, 'from the open sea, not its old mooring');
    assert.equal(fresh.prFromTile, null);
    harbor.dispose();
});

test('1.6: a merge diverts a cutter still sailing in from where it is, and a mid-dissolve turn reveals back', () => {
    const harbor = new HarborTraffic({});
    const events = [pr('create', 12, T)];
    harbor.reconcile([agent([...events])], T + 2 * S);
    const arriving = harbor.state.ships.get('pr:create-12');
    assert.equal(arriving.status, 'arriving');
    const midway = arriving.arrivingStartedAt + arriving.arrivingDuration / 2;
    const live = inboundArrivalTile(harbor.state, arriving, midway);
    events.push(pr('merge', 12, midway - S));
    harbor.reconcile([agent([...events])], midway);
    const diverted = harbor.state.ships.get('pr:create-12');
    assert.equal(diverted.arrivingKind, 'pr-merge');
    assert.equal(diverted.status, 'arriving');
    assert.ok(dist(diverted.prFromTile, live) < 0.35, `turns from (${diverted.prFromTile.tileX}, ${diverted.prFromTile.tileY}), not its unreached roadstead`);
    assert.ok(dist(diverted.prFromTile, arriving.inboundRoadsteadTile) > 1, 'never jumps to its roadstead');
    assert.equal(diverted.seaEntry, false);
    harbor.dispose();

    // Mid-dissolve: the turn records the texels it still showed.
    const exitHarbor = new HarborTraffic({});
    const exitEvents = [];
    exitingCutter(exitHarbor, 13, exitEvents);
    const exiting = exitHarbor.state.ships.get('pr:create-13');
    const timeline = inboundExitTimeline(exiting);
    const turnAt = Math.round(timeline.dissolveStartAt + (timeline.visualEndAt - timeline.dissolveStartAt) * 0.5);
    exitEvents.push(pr('merge', 13, turnAt - S));
    exitHarbor.reconcile([agent([...exitEvents])], turnAt);
    const turned = exitHarbor.state.ships.get('pr:create-13');
    assert.equal(turned.status, 'arriving');
    assert.equal(turned.revealFromKeep, 8, 'half way through its dissolve it showed 8 of 16 texels');
    assert.equal(turned.revealFromAt, turnAt);
    exitHarbor.dispose();
});

test('1.6: arriving pulls take one resolved dock target, the projected layout, at a 0.82–1.10 t/s cruise', () => {
    const pulls = ['a', 'b', 'c'].map((key, i) => norm({ id: `pull-target-${key}`, type: 'pull', remote: 'origin', branch: 'main', targetRef: 'main', success: true, exitCode: 0, timestamp: T + i }));
    const commits = Array.from({ length: 4 }, (_, i) => norm({ id: `dock-${i}`, type: 'commit', branch: 'main', targetRef: 'main', sha: `${i + 1}`.padStart(40, 'a'), label: `c ${i}`, timestamp: T - 60 * S + i * S, success: true, status: 'success' }));
    const state = reduceHarborTrafficState(null, [...commits, ...pulls], { now: T + S, motionScale: 1 });
    const targets = buildProjectedDockTargets(state, T + S);
    for (const raw of pulls) {
        const ship = state.ships.get(`inbound:${raw.id}`);
        assert.equal(ship.status, 'arriving');
        const target = targets.get(ship.id);
        assert.ok(target, 'the pull has a projected dock target');
        assert.deepEqual(ship.arrivingToTile, { tileX: target.tileX, tileY: target.tileY }, 'stamped from the resolved target');
        const length = routeLengthTiles(inboundArrivalRouteTiles(ship, target));
        const cruise = length / (ship.arrivingDuration / 1000 - 2);
        assert.ok(cruise >= 0.82 - 1e-3 && cruise <= 1.10 + 1e-3, `${ship.id} sails ${length.toFixed(1)} t at ${cruise.toFixed(3)} t/s`);
        assert.equal(ship.arrivedAt, ship.arrivingStartedAt + ship.arrivingDuration);
    }
    // The projection: arriving pulls, returning and clearing hulls docked.
    const docked = buildDockLayoutFresh({ ...state, ships: new Map([...state.ships].map(([id, ship]) => [id, ship.status === 'arriving' ? { ...ship, status: 'docked' } : ship])) });
    for (const [id, target] of targets) assert.deepEqual({ tileX: target.tileX, tileY: target.tileY }, { tileX: docked.byShipId.get(id).tileX, tileY: docked.byShipId.get(id).tileY });
    assert.equal(HARBOR_FLEET_HOLD_MS, 5000);
    assert.equal(buildProjectedDockTargets({ ships: new Map() }, T).size, 0, 'empty when nothing is out');
    // A departure still clearing the fleet holds its slot.
    const clearing = new Map(state.ships);
    clearing.set('dock-0', { ...clearing.get('dock-0'), status: 'departing', departStartedAt: T });
    assert.ok(buildProjectedDockTargets({ ...state, ships: clearing }, T + CAST_OFF_MS + HARBOR_FLEET_HOLD_MS - 1).has('dock-0'));
});

test('1.4: one acceleration integral plans and samples short, forced and already-offshore voyages', () => {
    const speedAt = (voyage, ms) => (sampleDepartureDistance(voyage, ms + 50) - sampleDepartureDistance(voyage, ms - 50)) / 0.1;
    // A short inner leg (the South Roadstead's ~0.11 t to the map edge):
    // the offshore leg still reaches the cutter's boosted cruise.
    const short = planDepartureVoyage({ routeLength: 30, offshoreTransitionDistance: 0.114, speed: 0.82 });
    assert.ok(short.innerDurationMs > 0 && short.innerDurationMs < 4000, 'an all-ramp inner run');
    assert.ok(Math.abs(harborSailCruiseSpeed(0.114, short.innerDurationMs) - 0.82) < 0.01, 'the inner run holds the cutter\'s acceleration');
    const late = speedAt(short, short.sailMs - 2000);
    assert.ok(Math.abs(late - 0.82 * OFFSHORE_SPEED_SCALE) < 0.02, `offshore cruise ${late.toFixed(3)} t/s`);
    assert.ok(Math.abs(sampleDepartureDistance(short, short.innerDurationMs) - 0.114) < 1e-6);
    assert.equal(sampleDepartureDistance(short, short.sailMs), 30);
    let previous = 0;
    let previousSpeed = 0;
    for (let ms = 50; ms < 5000; ms += 100) {
        const speed = speedAt(short, ms);
        assert.ok(speed >= previousSpeed - 0.02, `no speed drop at ${ms} ms (${speed.toFixed(3)} after ${previousSpeed.toFixed(3)})`);
        assert.ok(sampleDepartureDistance(short, ms) >= previous - 1e-9);
        previous = sampleDepartureDistance(short, ms);
        previousSpeed = speed;
    }
    // Already offshore: no inner run, a smooth ramp from rest to the
    // offshore cruise.
    const offshore = planDepartureVoyage({ routeLength: 20, offshoreTransitionDistance: 0, speed: 0.82 });
    assert.equal(offshore.innerDurationMs, 0);
    assert.ok(speedAt(offshore, 100) < 0.1, 'starts from rest');
    assert.ok(Math.abs(speedAt(offshore, offshore.sailMs - 2000) - 0.82 * OFFSHORE_SPEED_SCALE) < 0.02, 'then holds the offshore cruise');
    assert.equal(sampleDepartureDistance(offshore, offshore.sailMs), 20);
    // A force push keeps 1.35x over the 1.25x boost, however short its run.
    for (const inner of [0, 0.114, 3, 12]) {
        const normal = planDepartureVoyage({ routeLength: 40, offshoreTransitionDistance: inner, speed: 0.66 });
        const forced = planDepartureVoyage({ routeLength: 40, offshoreTransitionDistance: inner, speed: 0.66, force: true });
        assert.ok(forced.sailMs < normal.sailMs, `inner ${inner}: force ${forced.sailMs} ms vs ${normal.sailMs} ms`);
        assert.ok(speedAt(forced, forced.sailMs - 1000) > speedAt(normal, normal.sailMs - 1000), `inner ${inner}: force cruise`);
        assert.ok(Math.abs(speedAt(forced, forced.sailMs - 1000) - 0.66 * FORCE_SPEED_SCALE) < 0.02);
    }
});

test('1.4: an 18-commit pier fleet\'s force push sails out strictly faster than a normal push', () => {
    const fleet = (push) => {
        const events = Array.from({ length: 18 }, (_, i) => ({ id: `f${i}`, type: 'commit', project: '/w/force18', branch: 'main', targetRef: 'main', sha: `${i + 1}`.padStart(40, '0'), label: `c ${i}`, timestamp: T + i * S, success: true, status: 'success' }));
        events.push({ id: 'p18', type: 'push', project: '/w/force18', branch: 'main', targetRef: 'main', timestamp: T + 60 * S, success: true, exitCode: 0, ...push });
        const state = reduceHarborTrafficState(null, events, { now: T + 60 * S, motionScale: 1 });
        return [...state.ships.values()].filter(ship => ship.status === 'departing' && ship.visualPackLeadId === ship.id);
    };
    const normal = fleet({});
    const forced = fleet({ force: true, flags: ['--force'] });
    assert.ok(normal.length >= 1 && normal.length === forced.length);
    for (const ship of forced) {
        const base = normal.find(item => item.id === ship.id);
        assert.match(base.anchorageName, /Pier Berth$/);
        assert.equal(ship.departExitId, base.departExitId);
        assert.ok(ship.departMsOverride < base.departMsOverride, `force ${ship.departMsOverride} ms vs ${base.departMsOverride} ms`);
        const offshoreSpeed = item => (item.departRouteLength - item.offshoreTransitionDistance) / (item.offshoreDurationMs / 1000);
        assert.ok(offshoreSpeed(ship) > offshoreSpeed(base), `force offshore ${offshoreSpeed(ship).toFixed(3)} vs ${offshoreSpeed(base).toFixed(3)} t/s`);
    }
});

test('1.6: a route-length arrival stays within 0.82–1.10 t/s and the 14–32 s window', () => {
    for (const length of [8, 12, 20, 28, 34, 40, 51]) {
        const ms = inboundArrivalDurationMs(length);
        const cruise = length / (ms / 1000 - 2);
        assert.ok(cruise >= 0.82 - 1e-3 && cruise <= 1.10 + 1e-3, `${length} t at ${cruise.toFixed(3)} t/s`);
        if (length >= 12 * 1.1 && length <= 30 * 0.82) assert.ok(ms >= INBOUND_ARRIVAL_MIN_MS && ms <= INBOUND_ARRIVAL_MAX_MS);
    }
});

test('FP-1b: a fast vessel on screen holds the World at 60 fps', () => {
    assert.equal(ambientFrame({ fastVessel: true }), false);
    assert.equal(ambientFrame({}), true);
});
