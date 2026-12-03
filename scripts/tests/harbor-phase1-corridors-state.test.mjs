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
    composeCorridorPath,
    harborCorridorFamily,
    harborWaterField,
} from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import {
    HARBOR_EXITING_RETENTION_RANK,
    INBOUND_ARRIVAL_MAX_MS,
    INBOUND_ARRIVAL_MIN_MS,
    INBOUND_MOORED_DWELL_MS,
    PR_SHIP_MOOR_MS,
    findMooredPullRequest,
    harborShipRetentionRank,
    inboundArrivalDurationMs,
    isForcePush,
    reduceHarborTrafficState,
} from '../../claudeville/src/presentation/character-mode/HarborState.js';
import { HarborTraffic, normalizeGitEvent } from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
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

test('1.2: composed corridor paths keep their mandatory waypoints, stay on water and leave the map', () => {
    for (const { start, corridorId, path } of corridorPaths()) {
        const label = `${start.name} → ${corridorId}`;
        const waypoints = HARBOR_OPEN_SEA_CORRIDORS[corridorId].waypoints;
        // The last two waypoints (the far sea and the exit) are never past.
        let cursor = 0;
        for (const id of waypoints.slice(-3)) {
            const node = nodeTile(id);
            const index = path.findIndex((point, i) => i >= cursor && dist(point, node) < 1e-6);
            if (id === waypoints[waypoints.length - 3] && index < 0) continue;
            assert.ok(index >= cursor, `${label} skips ${id}`);
            cursor = index;
        }
        const end = path[path.length - 1];
        assert.ok(end.tileX > MAP_SIZE - 1 || end.tileY < 0, `${label} ends on the map`);
        for (const point of sample(path)) {
            assert.ok(field.clearance(point.tileX, point.tileY) > 0.25,
                `${label} touches an obstacle at (${point.tileX.toFixed(2)}, ${point.tileY.toFixed(2)})`);
        }
    }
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

test('1.6: under reduced motion an expired inbound hull retires at once', () => {
    const pull = { id: 'pull-b', type: 'pull', remote: 'origin', branch: 'main', targetRef: 'main', success: true, exitCode: 0, timestamp: T };
    let state = reduceHarborTrafficState(null, [norm(pull)], { now: T + S, motionScale: 0 });
    assert.notEqual(state.ships.get('inbound:pull-b')?.status, 'arriving', 'moors at once');
    state = reduceHarborTrafficState(state, [], { now: T + INBOUND_MOORED_DWELL_MS + 5 * S, motionScale: 0 });
    assert.equal(state.ships.has('inbound:pull-b'), false, 'no exit sail under reduced motion');
});

const agent = (events) => ({ id: 'a', sessionId: 'a', projectPath: REPO, repoRoot: REPO, gitEvents: events });
const pr = (action, n, at) => ({
    id: `${action}-${n}`, type: 'pr', action, project: REPO, repoRoot: REPO, ts: at, completedAt: at + S,
    success: true, exitCode: 0, url: `https://github.com/o/r/pull/${n}`, inferred: true, observed: false,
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

test('1.6: an exiting PR cutter frees its roadstead berth', () => {
    const harbor = new HarborTraffic({});
    const events = [];
    const at = exitingCutter(harbor, 8, events);
    const freed = harbor.state.ships.get('pr:create-8').inboundRoadsteadTile;
    events.push(pr('create', 9, at + S));
    harbor.reconcile([agent([...events])], at + 2 * S);
    assert.deepEqual(harbor.state.ships.get('pr:create-9').inboundRoadsteadTile, freed);
    harbor.dispose();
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
