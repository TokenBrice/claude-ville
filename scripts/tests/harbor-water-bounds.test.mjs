import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';

import { MAP_SIZE } from '../../claudeville/src/config/constants.js';
import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { OFFSHORE_SCENERY, QUOTA_TERRACE_CENTER } from '../../claudeville/src/config/scenery.js';
import {
    COAST_ANCHORAGE_SLOTS,
    COMMIT_LAGOON_SQUAD_ANCHORAGES,
    BERTHS,
    HARBOR_CORRIDOR_FAMILIES,
    HARBOR_INBOUND_ENTRIES,
    HARBOR_LANE_NODES,
    HARBOR_OFFSHORE_OBSTACLES,
    HARBOR_PIER_DECKS,
    HARBOR_PIER_HEAD_TILE_X,
    HARBOR_PIER_LINE_MAX_TILE_X,
    HARBOR_PIER_OVERFLOW_WATER,
    HARBOR_SEA_EXITS,
    HARBOR_SLOT_FILL_ORDER,
    HARBOR_WATER_MASK,
    boxHitsHarborPierPolygons,
    RUNIC_TIDE_TERRACE_OVAL,
    RUNIC_TIDE_TERRACE_SPRITE_RECTS,
    buildDockLayoutFresh,
    composeCorridorPath,
    composeWaterPath,
    composeWaterRouteTiles,
    departureCorridorId,
    harborCorridorFamily,
    harborHullClearance,
    harborInboundEntry,
    harborMooringConnects,
    harborWaterField,
    hullClearsPiers,
    hullScreenBox,
    routeSeaTile,
} from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { pullRequestRoadsteadTile, reduceHarborTrafficState } from '../../claudeville/src/presentation/character-mode/HarborState.js';
import { appendDepthSortedDrawables } from '../../claudeville/src/presentation/character-mode/DrawablePass.js';
import { OFFSHORE_STANDING_KIND, offshorePlacements } from '../../claudeville/src/presentation/character-mode/OffshoreScenery.js';

// Phase 3.2 / 3.3 lint: the water field, the lane graph and every route and
// mooring the harbor can produce stay on navigable water (P-D4, P-D5).

const field = harborWaterField();
const onMap = (p) => p.tileX >= 0 && p.tileY >= 0 && p.tileX < MAP_SIZE && p.tileY < MAP_SIZE;

function sample(route, step = 0.1) {
    const out = [];
    for (let i = 1; i < route.length; i++) {
        const a = route[i - 1];
        const b = route[i];
        const n = Math.max(1, Math.ceil(Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY) / step));
        for (let k = 0; k <= n; k++) out.push({ tileX: a.tileX + (b.tileX - a.tileX) * k / n, tileY: a.tileY + (b.tileY - a.tileY) * k / n });
    }
    return out;
}

// Every point of a route at least `clear` from land, past `ends` tiles from
// either end (a mooring may sit tighter than a lane).
function assertOnWater(route, label, clear = 0.3, ends = 0.6) {
    const points = sample(route);
    let along = 0;
    let total = 0;
    for (let i = 1; i < points.length; i++) total += Math.hypot(points[i].tileX - points[i - 1].tileX, points[i].tileY - points[i - 1].tileY);
    for (let i = 0; i < points.length; i++) {
        if (i) along += Math.hypot(points[i].tileX - points[i - 1].tileX, points[i].tileY - points[i - 1].tileY);
        const c = field.clearance(points[i].tileX, points[i].tileY);
        assert.ok(c > 0.05, `${label}: point (${points[i].tileX.toFixed(2)}, ${points[i].tileY.toFixed(2)}) is on land`);
        if (along > ends && total - along > ends) {
            assert.ok(c >= clear, `${label}: point (${points[i].tileX.toFixed(2)}, ${points[i].tileY.toFixed(2)}) only ${c.toFixed(2)} from land`);
        }
    }
}

const SLOT_STARTS = COAST_ANCHORAGE_SLOTS.map(slot => ({ name: slot.name, tileX: slot.tileX + (slot.leadDx || 0), tileY: slot.tileY + (slot.leadDy || 0), zone: slot.zone || 'coast' }));

test('the baked water mask is the map, and buildings, piers and the islet are land', () => {
    assert.equal(HARBOR_WATER_MASK.length, MAP_SIZE);
    for (const row of HARBOR_WATER_MASK) assert.equal(row.length, MAP_SIZE);
    for (const building of BUILDING_DEFS) {
        const cx = building.x + building.width / 2;
        const cy = building.y + building.height / 2;
        assert.equal(field.clearance(cx, cy), 0, `${building.type} footprint reads as water`);
    }
    for (const deck of HARBOR_PIER_DECKS) {
        assert.equal(field.clearance((deck.x0 + deck.x1) / 2, (deck.y0 + deck.y1) / 2), 0, `${deck.name} pier deck reads as water`);
    }
    assert.equal(field.clearance(20.2, 6.6), 0, 'the world ash islet reads as water');
    assert.ok(field.clearance(45, -8) >= 2, 'off the map is open sea');
});

test('every lane node is on open water and every node reaches every horizon exit', () => {
    const { nodes, edges, byId } = field.lanes;
    assert.equal(nodes.length, HARBOR_LANE_NODES.length, 'a lane node fell on land');
    for (const node of nodes) assert.ok(field.clearance(node.tileX, node.tileY) >= 0.45, `${node.id} clearance ${field.clearance(node.tileX, node.tileY).toFixed(2)}`);
    for (const exit of HARBOR_SEA_EXITS) {
        const seen = new Set([byId.get(exit)]);
        const queue = [byId.get(exit)];
        while (queue.length) for (const { to } of edges[queue.shift()]) if (!seen.has(to)) { seen.add(to); queue.push(to); }
        for (const node of nodes) assert.ok(seen.has(byId.get(node.id)), `${node.id} cannot reach ${exit}`);
    }
});

const ROUTE_STARTS = [
    ...SLOT_STARTS,
    ...COMMIT_LAGOON_SQUAD_ANCHORAGES.map(a => ({ ...a, zone: 'commit-lagoon' })),
    ...BERTHS.map((b, i) => ({ ...b, name: `berth ${i}`, zone: 'harbor' })),
];

test('every departure route stays on water and sails its bound corridor off the map', () => {
    // Phase 1.2 — four open-sea corridors (east, ne, se, lagoon-ne); a
    // departure binds one from its anchorage family and ends on that
    // corridor's exit, past the map edge.
    const offMap = tile => tile.tileX > MAP_SIZE - 1 || tile.tileY < 0 || tile.tileY > MAP_SIZE - 1 || tile.tileX < 0;
    const used = new Set();
    for (const start of ROUTE_STARTS) {
        const from = field.nearestClear(start, 0.6);
        for (let routeIndex = 0; routeIndex < 3; routeIndex++) {
            const ship = { departWaterZone: start.zone, departRouteIndex: routeIndex };
            const corridorId = departureCorridorId(ship, from);
            assert.ok(HARBOR_SEA_EXITS.includes(corridorId), `${start.name} binds ${corridorId}`);
            used.add(corridorId);
            const route = composeWaterRouteTiles(from, ship);
            assertOnWater(route, `${start.name} route ${routeIndex}`, 0.35);
            const end = route[route.length - 1];
            const exit = field.lanes.nodes[field.lanes.byId.get(corridorId)];
            assert.ok(Math.hypot(end.tileX - exit.tileX, end.tileY - exit.tileY) < 1e-6,
                `${start.name} route ${routeIndex} ends at (${end.tileX}, ${end.tileY}), not on ${corridorId}`);
            assert.ok(offMap(end), `${start.name} route ${routeIndex} ends on the map at (${end.tileX}, ${end.tileY})`);
            assert.ok(onMap(routeSeaTile(route)), 'the finale anchors on the map');
        }
    }
    for (const exit of HARBOR_SEA_EXITS) assert.ok(used.has(exit), `no departure ever takes ${exit}`);
});

// HN-2 — a departing hull never draws over the offshore scenery: every route
// family's sampled path keeps a full tile from every offshore prop (the
// east channel bends round the sea stacks to its horizon exit).
test('every departure route keeps a tile clear of the offshore scenery', () => {
    for (const start of ROUTE_STARTS) {
        const from = field.nearestClear(start, 0.6);
        for (let routeIndex = 0; routeIndex < 3; routeIndex++) {
            const route = composeWaterRouteTiles(from, { departWaterZone: start.zone, departRouteIndex: routeIndex });
            for (const point of sample(route, 0.1)) {
                for (const prop of OFFSHORE_SCENERY) {
                    const distance = Math.hypot(point.tileX - prop.tileX, point.tileY - prop.tileY);
                    assert.ok(distance >= 1,
                        `${start.name} route ${routeIndex} passes ${prop.id} at ${distance.toFixed(2)} tiles (${point.tileX.toFixed(2)}, ${point.tileY.toFixed(2)})`);
                }
            }
        }
    }
});

test('lagoon and coast transfers, arrivals and returns stay on water', () => {
    const moorings = [...SLOT_STARTS, ...COMMIT_LAGOON_SQUAD_ANCHORAGES].map(tile => field.nearestClear(tile, 0.6));
    for (const a of moorings) {
        for (const b of moorings) {
            if (a === b) continue;
            assertOnWater(composeWaterPath(a, b), `(${a.tileX.toFixed(1)},${a.tileY.toFixed(1)}) → (${b.tileX.toFixed(1)},${b.tileY.toFixed(1)})`, 0.35);
        }
    }
});

// Fleets of 1–20 commits on 1–3 branches in every anchorage, with failed and
// rejected squads beside them: every hull moors on water with its clearance.
test('every fleet formation moors on water, clear of land, piers and each other', () => {
    const T = Date.parse('2026-10-15T10:00:00Z');
    for (let fleets = 1; fleets <= HARBOR_SLOT_FILL_ORDER.length + 2; fleets += 3) {
        for (const size of [1, 3, 4, 9, 20]) {
            const events = [];
            for (let r = 0; r < fleets; r++) {
                const project = `/w/fleet-${r}`;
                for (let c = 0; c < size; c++) {
                    const branch = ['main', 'feat/a', 'feat/b'][c % 3];
                    events.push({ id: `c-${r}-${c}`, type: 'commit', project, branch, targetRef: branch, sha: `${r}`.padStart(8, '0') + `${c}`.padStart(32, '0'), label: `c ${r} ${c}`, timestamp: T + (r * 50 + c) * 1000, success: true, status: 'success' });
                }
                if (r % 3 === 1) events.push({ id: `p-${r}`, type: 'push', project, branch: 'feat/a', targetRef: 'feat/a', timestamp: T + (r * 50 + size) * 1000 + 500, success: false, stderr: 'fatal: unable to access' });
            }
            const state = reduceHarborTrafficState(null, events, { now: T + 3_600_000, motionScale: 0 });
            const layout = buildDockLayoutFresh(state);
            const leads = [...layout.byShipId.values()].filter(meta => meta.visualLeadId === meta.id);
            for (const meta of leads) {
                const c = field.clearance(meta.tileX, meta.tileY);
                assert.ok(c >= 0.5, `${fleets} fleets × ${size}: ${meta.id} at ${meta.anchorageName} (${meta.tileX.toFixed(2)}, ${meta.tileY.toFixed(2)}) is ${c.toFixed(2)} from land`);
                assert.ok(c >= Math.min(meta.clearance, harborHullClearance({})) - 1e-6);
            }
            for (let i = 0; i < leads.length; i++) {
                for (let j = i + 1; j < leads.length; j++) {
                    const d = Math.hypot(leads[i].x - leads[j].x, leads[i].y - leads[j].y);
                    assert.ok(d >= 20, `${fleets} fleets × ${size}: ${leads[i].id} and ${leads[j].id} moor ${d.toFixed(1)} px apart`);
                }
            }
        }
    }
});

test('the pier berths fill first, and their fleets moor in the pier channels', () => {
    const T = Date.parse('2026-10-15T10:00:00Z');
    const events = [0, 1, 2, 3].flatMap(r => [0, 1, 2].map(c => ({ id: `c-${r}-${c}`, type: 'commit', project: `/w/pier-${r}`, branch: 'main', targetRef: 'main', sha: `${r}${c}`.padStart(40, '0'), label: `c ${r}${c}`, timestamp: T + (r * 10 + c) * 1000, success: true, status: 'success' })));
    const state = reduceHarborTrafficState(null, events, { now: T + 60_000, motionScale: 0 });
    const layout = buildDockLayoutFresh(state);
    let inChannel = 0;
    const inChannelByBerth = new Map();
    for (const meta of layout.byShipId.values()) {
        assert.match(meta.anchorageName, /Pier Berth$/);
        assert.equal(meta.moorHeading, 'nw');
        // In line on its berth's channel (past the pier heads when the
        // channel is full or too narrow for the hull), body clear of every
        // pier on screen.
        const slot = COAST_ANCHORAGE_SLOTS.find(item => item.name === meta.anchorageName);
        assert.ok(meta.tileX > 32.5, `${meta.id} at x ${meta.tileX.toFixed(2)}`);
        assert.ok(Math.abs(meta.tileY - slot.tileY) < 0.3, `${meta.id} off its channel line at y ${meta.tileY.toFixed(2)}`);
        assert.ok(hullClearsPiers(meta, meta), `${meta.id} overlaps a pier on screen`);
        if (meta.tileX < 36.0) {
            inChannel++;
            inChannelByBerth.set(meta.anchorageName, (inChannelByBerth.get(meta.anchorageName) || 0) + 1);
        }
        for (const deck of HARBOR_PIER_DECKS) {
            const inside = meta.tileX >= deck.x0 && meta.tileX <= deck.x1 && meta.tileY >= deck.y0 - 0.3 && meta.tileY <= deck.y1 + 0.3;
            assert.ok(!inside, `${meta.id} moors on the ${deck.name} pier`);
        }
    }
    assert.ok(inChannel >= 6, `expected at least 6 of 12 hulls moored inside pier channels (<36.0), got ${inChannel}`);
    assert.ok((inChannelByBerth.get('North Pier Berth') || 0) >= 1, 'North Pier Berth must hold an in-channel hull');
    assert.ok((inChannelByBerth.get('Middle Pier Berth') || 0) >= 1, 'Middle Pier Berth must hold an in-channel hull');
    // Plates still stay clear of the North pier flagpole above the deck.
    const flagpoleTip = tileToWorld({ tileX: 35.1, tileY: 16.45 });
    assert.equal(boxHitsHarborPierPolygons({
        x0: flagpoleTip.x - 4, x1: flagpoleTip.x + 4,
        y0: flagpoleTip.y - 60, y1: flagpoleTip.y - 48,
    }), true, 'North pier flagpole polygon blocks overlapping plates');
});

test('every anchorage buoy floats in open water', () => {
    for (const slot of COAST_ANCHORAGE_SLOTS) {
        const c = field.clearance(slot.tileX, slot.tileY);
        assert.ok(c >= 0.5, `${slot.name} buoy at (${slot.tileX}, ${slot.tileY}) is ${c.toFixed(2)} from land`);
    }
});

test('a big fleet at a pier berth moors in line past the pier heads, bow in', () => {
    const T = Date.parse('2026-10-15T10:00:00Z');
    const events = Array.from({ length: 14 }, (_, c) => ({ id: `big-${c}`, type: 'commit', project: '/w/big', branch: 'main', targetRef: 'main', sha: `${c + 1}`.padStart(40, '0'), label: `c ${c}`, timestamp: T + c * 1000, success: true, status: 'success' }));
    events.push(...[0, 1].map(c => ({ id: `small-${c}`, type: 'commit', project: '/w/small', branch: 'main', targetRef: 'main', sha: `${c + 50}`.padStart(40, '0'), label: `s ${c}`, timestamp: T + 30_000 + c * 1000, success: true, status: 'success' })));
    const state = reduceHarborTrafficState(null, events, { now: T + 60_000, motionScale: 0 });
    const leads = [...buildDockLayoutFresh(state).byShipId.values()].filter(meta => meta.visualLeadId === meta.id);
    const big = leads.find(meta => meta.project === '/w/big' || meta.id.startsWith('big-'));
    const slot = COAST_ANCHORAGE_SLOTS.find(item => item.name === big.anchorageName);
    assert.ok(slot.pier, 'the busiest repo holds a pier berth');
    assert.equal(big.moorHeading, 'nw');
    assert.ok(Math.abs(big.tileY - slot.tileY) < 0.3, 'on its channel line');
    assert.ok(hullClearsPiers(big, big), 'its body clears the piers');
});

// Acceptance (Phase 4's 103-ship / 9-repo load): at z1 (world px) no moored
// hull body overlaps a pier deck, the quay or a waterside wall, and no two
// hull bodies overlap anywhere; pier fleets keep to their channel line.
test('under load no hull body overlaps a pier, a wall or another hull on screen', () => {
    const T = Date.parse('2026-10-15T10:00:00Z');
    const events = [];
    const repos = 9;
    let seq = 0;
    for (let r = 0; r < repos; r++) {
        const project = `/w/load-${r}`;
        const branches = 1 + (r % 3);
        for (let b = 0; b < branches; b++) {
            const branch = b === 0 ? 'main' : `feat/${r}-${b}`;
            const count = [2, 4, 9, 18, 3, 6, 15, 1, 11][(r + b) % 9];
            for (let c = 0; c < count; c++) {
                seq += 1;
                events.push({ id: `l-${r}-${b}-${c}`, type: 'commit', project, branch, targetRef: branch, sha: seq.toString(16).padStart(40, '0'), label: `l ${seq}`, timestamp: T + seq * 1000, success: true, status: 'success' });
            }
            if ((r + b) % 4 === 1) events.push({ id: `lp-${r}-${b}`, type: 'push', project, branch, targetRef: branch, timestamp: T + seq * 1000 + 500, success: false, stderr: 'fatal: unable to access' });
        }
    }
    const state = reduceHarborTrafficState(null, events, { now: T + 3_600_000, motionScale: 0 });
    const leads = [...buildDockLayoutFresh(state).byShipId.values()].filter(meta => meta.visualLeadId === meta.id);
    assert.ok(leads.length >= 25, `only ${leads.length} hulls drawn`);
    for (const meta of leads) {
        assert.ok(hullClearsPiers(meta, meta), `${meta.id} (${meta.anchorageName}) overlaps a pier, the quay or a wall at (${meta.tileX.toFixed(2)}, ${meta.tileY.toFixed(2)})`);
        const slot = COAST_ANCHORAGE_SLOTS.find(item => item.name === meta.anchorageName);
        if (slot?.pier) assert.ok(Math.abs(meta.tileY - slot.tileY) < 0.3, `${meta.id} strays off the ${slot.name} line at (${meta.tileX.toFixed(2)}, ${meta.tileY.toFixed(2)})`);
    }
    for (let i = 0; i < leads.length; i++) {
        const a = hullScreenBox(leads[i], leads[i]);
        for (let j = i + 1; j < leads.length; j++) {
            const b = hullScreenBox(leads[j], leads[j]);
            const overlap = a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
            assert.ok(!overlap, `${leads[i].id} (${leads[i].anchorageName}) and ${leads[j].id} (${leads[j].anchorageName}) overlap on screen`);
        }
    }
});

// Phase 3.2 — a pier fleet's line runs out at most HARBOR_PIER_LINE_REACH
// past the pier heads (x = 36): no pier berth east of x = 40.5. What does not
// fit moors in its pier's designated overflow water, never on a ring round
// its own formation tile (the old fallback threw l-1-1-0 to (32.18, 22.67),
// inside the harbor), and no hull there overlaps another or a pier.
const CUTTER_CLEARANCE_EARLY = harborHullClearance({ isInbound: true, prShip: true });
test('Phase 3.2: pier berths stop at x 40.5 and the excess moors in designated overflow water', () => {
    assert.equal(HARBOR_PIER_HEAD_TILE_X, 36);
    assert.equal(HARBOR_PIER_LINE_MAX_TILE_X, 40.5);
    for (const water of HARBOR_PIER_OVERFLOW_WATER) {
        assert.ok(field.clearance(water.tileX, water.tileY) >= 1.5, `${water.name} lies on open water`);
        assert.ok(harborMooringConnects(water, CUTTER_CLEARANCE_EARLY), `${water.name} joins the lane graph`);
        for (const slot of COAST_ANCHORAGE_SLOTS) {
            const lead = { tileX: slot.tileX + (slot.leadDx || 0), tileY: slot.tileY + (slot.leadDy || 0) };
            assert.ok(Math.hypot(water.tileX - lead.tileX, water.tileY - lead.tileY) >= 3, `${water.name} crowds ${slot.name}`);
        }
    }
    const T = Date.parse('2026-10-15T10:00:00Z');
    const events = [];
    let seq = 0;
    for (let r = 0; r < 9; r++) {
        const project = `/w/load-${r}`;
        for (let b = 0; b < 1 + (r % 3); b++) {
            const branch = b === 0 ? 'main' : `feat/${r}-${b}`;
            const count = [2, 4, 9, 18, 3, 6, 15, 1, 11][(r + b) % 9];
            for (let c = 0; c < count; c++) {
                seq += 1;
                events.push({ id: `l-${r}-${b}-${c}`, type: 'commit', project, branch, targetRef: branch, sha: seq.toString(16).padStart(40, '0'), label: `l ${seq}`, timestamp: T + seq * 1000, success: true, status: 'success' });
            }
            if ((r + b) % 4 === 1) events.push({ id: `lp-${r}-${b}`, type: 'push', project, branch, targetRef: branch, timestamp: T + seq * 1000 + 500, success: false, stderr: 'fatal: unable to access' });
        }
    }
    const state = reduceHarborTrafficState(null, events, { now: T + 3_600_000, motionScale: 0 });
    const layout = buildDockLayoutFresh(state);
    const leads = [...layout.byShipId.values()].filter(meta => meta.visualLeadId === meta.id);
    const overflow = leads.filter(meta => meta.pierOverflow);
    assert.ok(overflow.length >= 1, 'the load overflows at least one pier line');
    for (const meta of leads) {
        if (/Pier Berth$/.test(meta.anchorageName)) {
            assert.ok(meta.tileX <= HARBOR_PIER_LINE_MAX_TILE_X + 1e-9, `${meta.id} berths at x ${meta.tileX.toFixed(2)}, past the pier cap`);
            assert.equal(meta.pierOverflow, false);
        }
    }
    for (const meta of overflow) {
        const water = HARBOR_PIER_OVERFLOW_WATER.find(item => item.name === meta.anchorageName);
        assert.ok(water, `${meta.id} moors in designated overflow water, not ${meta.anchorageName}`);
        assert.ok(water.piers.includes(meta.pierAnchorageName), `${meta.id} overflows from ${meta.pierAnchorageName} to its own pier's water`);
        assert.ok(Math.hypot(meta.tileX - water.tileX, meta.tileY - water.tileY) <= 5 + 1e-9, `${meta.id} strays from ${water.name}`);
        assert.ok(meta.tileX > HARBOR_PIER_LINE_MAX_TILE_X || meta.tileY < 13 || meta.tileY > 23, `${meta.id} at (${meta.tileX.toFixed(2)}, ${meta.tileY.toFixed(2)}) moors inside the harbor`);
        assert.ok(field.clearance(meta.tileX, meta.tileY) >= meta.clearance - 1e-6, `${meta.id} too close to land`);
        assert.ok(hullClearsPiers(meta, meta), `${meta.id} overlaps a pier`);
        assert.equal(meta.moorHeading, '');
    }
    // The old fallback spot is gone.
    const l110 = layout.byShipId.get('l-1-1-0');
    assert.ok(!(Math.abs(l110.tileX - 32.179) < 0.05 && Math.abs(l110.tileY - 22.671) < 0.05), 'l-1-1-0 thrown into the inner harbor');
    // Hidden pack members ride with their lead into the overflow water.
    for (const meta of layout.byShipId.values()) {
        const lead = layout.byShipId.get(meta.visualLeadId);
        assert.equal(meta.anchorageName, lead.anchorageName);
    }
    for (let i = 0; i < leads.length; i++) {
        for (let j = i + 1; j < leads.length; j++) {
            const a = hullScreenBox(leads[i], leads[i]);
            const b = hullScreenBox(leads[j], leads[j]);
            assert.ok(!(a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1), `${leads[i].id} and ${leads[j].id} overlap on screen`);
        }
    }
});

// ─── Phase 1 fix — overflow berths and the drawn offshore scenery ────────────

function minRouteClearance(path) {
    let min = Infinity;
    for (let i = 1; i < path.length; i++) min = Math.min(min, field.segmentClearance(path[i - 1], path[i]));
    return min;
}

// The first `count` roadstead allocations, each claimed in turn.
function roadsteadAllocations(count) {
    const ships = new Map();
    const tiles = [];
    for (let i = 0; i < count; i++) {
        const tile = pullRequestRoadsteadTile({ ships }, T0);
        tiles.push(tile);
        ships.set(`overflow-${i}`, { id: `overflow-${i}`, prShip: true, arrivingKind: 'pr', status: 'anchored', inboundRoadsteadTile: tile });
    }
    return tiles;
}
const T0 = Date.parse('2026-12-01T10:00:00Z');
const CUTTER_CLEARANCE = harborHullClearance({ isInbound: true, prShip: true });

test('the 65th roadstead allocation joins the lane graph and every route to and from it stays on water', () => {
    const tiles = roadsteadAllocations(65);
    const tile65 = tiles[64];
    // The outward Outer Fairway row's tile past the south shore, whose
    // nearest lane node lies across land, is never handed out.
    assert.ok(!tiles.some(tile => Math.abs(tile.tileX - 33.77) < 0.01 && Math.abs(tile.tileY - 40.69) < 0.01),
        'the unreachable overflow berth (33.77, 40.69) was allocated');
    assert.equal(harborMooringConnects({ tileX: 33.77, tileY: 40.69 }, CUTTER_CLEARANCE), false);
    for (const [label, tile] of [['allocation 65', tile65], ['the rejected (33.77, 40.69)', { tileX: 33.77, tileY: 40.69 }]]) {
        const moor = field.nearestClear(tile, CUTTER_CLEARANCE);
        if (tile === tile65) assert.ok(harborMooringConnects(tile, CUTTER_CLEARANCE), `${label} has no verified lane link`);
        // Even a berth no lane reaches never gets an unchecked chord: every
        // composed path keeps clear of land.
        const family = harborCorridorFamily({ tile: moor });
        for (const corridorId of HARBOR_CORRIDOR_FAMILIES[family]) {
            const route = composeCorridorPath(moor, corridorId);
            assert.ok(minRouteClearance(route) > 0, `${label} → ${corridorId} crosses land`);
            assertOnWater(route, `${label} → ${corridorId}`, 0.3);
        }
        for (let entry = 0; entry < HARBOR_INBOUND_ENTRIES.length; entry++) {
            const route = composeWaterPath(harborInboundEntry(entry), moor);
            assert.ok(minRouteClearance(route) > 0, `entry ${entry} → ${label} crosses land`);
            assertOnWater(route, `entry ${entry} → ${label}`, 0.3);
        }
    }
    // Every allocation is distinct.
    assert.equal(new Set(tiles.map(tile => `${tile.tileX},${tile.tileY}`)).size, tiles.length);
});

// The drawn offshore sprites and the Tide-Terrace apron, placed as the
// renderer places them (OffshoreScenery / IsleLandmarks: the anchor on the
// rounded world point), with their checked-in PNG alpha masks.
const SPRITES_DIR = new URL('../../claudeville/assets/sprites/props/', import.meta.url);
const MANIFEST = readFileSync(new URL('../../claudeville/assets/sprites/manifest.yaml', import.meta.url), 'utf8');
function manifestAnchor(id) {
    const block = MANIFEST.split(`\n  - id: ${id}\n`)[1]?.split('\n  - id: ')[0] || '';
    const anchor = block.match(/\n {4}anchor: \[(\d+), (\d+)\]/);
    assert.ok(anchor, `${id} manifest anchor`);
    return [Number(anchor[1]), Number(anchor[2])];
}
const DRAWN_PROPS = [
    ...OFFSHORE_SCENERY,
    { id: 'prop.quotaTerraceApron', tileX: QUOTA_TERRACE_CENTER.tileX, tileY: QUOTA_TERRACE_CENTER.tileY },
].map((prop) => {
    const png = PNG.sync.read(readFileSync(new URL(`${prop.id}.png`, SPRITES_DIR)));
    const [ax, ay] = manifestAnchor(prop.id);
    const world = tileToWorld(prop.tileX, prop.tileY);
    return { ...prop, key: prop.key || prop.id, png, x0: Math.round(world.x) - ax, y0: Math.round(world.y) - ay };
});
const opaqueAt = (prop, px, py) => px >= 0 && py >= 0 && px < prop.png.width && py < prop.png.height
    && prop.png.data[(py * prop.png.width + px) * 4 + 3] > 0;
function opaqueHit(tile) {
    const world = tileToWorld(tile.tileX, tile.tileY);
    for (const prop of DRAWN_PROPS) {
        if (opaqueAt(prop, Math.floor(world.x - prop.x0), Math.floor(world.y - prop.y0))) return { key: prop.key, x: world.x, y: world.y };
    }
    return null;
}

test('every opaque offshore texel lies inside its obstacle envelope, every apron texel inside the Terrace envelope', () => {
    for (const prop of DRAWN_PROPS) {
        const obstacle = HARBOR_OFFSHORE_OBSTACLES.find(item => item.key === prop.key);
        for (let py = 0; py < prop.png.height; py++) {
            for (let px = 0; px < prop.png.width; px++) {
                if (!opaqueAt(prop, px, py)) continue;
                const x = prop.x0 + px + 0.5;
                const y = prop.y0 + py + 0.5;
                if (prop.id === 'prop.quotaTerraceApron') {
                    const r = Math.hypot((x - RUNIC_TIDE_TERRACE_OVAL.centerX) / RUNIC_TIDE_TERRACE_OVAL.radiusX, (y - RUNIC_TIDE_TERRACE_OVAL.centerY) / RUNIC_TIDE_TERRACE_OVAL.radiusY);
                    const inRects = RUNIC_TIDE_TERRACE_SPRITE_RECTS.some(rect => x >= rect.x0 && x <= rect.x1 && y >= rect.y0 && y <= rect.y1);
                    assert.ok(r <= 1 || inRects, `apron texel (${px}, ${py}) lies outside the Terrace envelope`);
                    continue;
                }
                assert.ok(obstacle, `${prop.key} has no obstacle`);
                const inside = obstacle.spriteRects.some(rect => x >= rect.x0 && x <= rect.x1 && y >= rect.y0 && y <= rect.y1);
                assert.ok(inside, `${prop.key} texel (${px}, ${py}) lies outside its envelope`);
                const tile = { tileX: (x / 32 + y / 16) / 2, tileY: (y / 16 - x / 32) / 2 };
                assert.equal(field.clearance(tile.tileX, tile.tileY), 0, `${prop.key} texel (${px}, ${py}) reads as water`);
            }
        }
    }
});

test('no smoothed route centreline crosses an opaque texel of the drawn offshore scenery', () => {
    const routes = [];
    const departureStarts = [
        ...ROUTE_STARTS.map(start => ({ name: start.name, zone: start.zone, tile: field.nearestClear(start, 0.6) })),
        ...roadsteadAllocations(70).map((tile, i) => ({ name: `roadstead ${i + 1}`, zone: '', tile: field.nearestClear(tile, CUTTER_CLEARANCE) })),
    ];
    for (const { name, zone, tile } of departureStarts) {
        const family = harborCorridorFamily({ anchorageName: name, zone, tile });
        for (const corridorId of HARBOR_CORRIDOR_FAMILIES[family]) routes.push({ label: `${name} → ${corridorId}`, path: composeCorridorPath(tile, corridorId) });
        for (let entry = 0; entry < HARBOR_INBOUND_ENTRIES.length; entry++) {
            routes.push({ label: `entry ${entry} → ${name}`, path: composeWaterPath(harborInboundEntry(entry), tile) });
        }
    }
    assert.ok(routes.length > 500, `${routes.length} routes`);
    for (const { label, path } of routes) {
        for (const point of sample(path, 0.05)) {
            const hit = opaqueHit(point);
            assert.equal(hit, null, hit && `${label} crosses ${hit.key} at world (${hit.x.toFixed(0)}, ${hit.y.toFixed(0)})`);
        }
    }
});

// ─── Phase 2 Track 2B — hull and reflection rects vs the offshore sprites ────
//
// The largest hull frame (any `prop.harborShip.*` strip, placed by its
// manifest anchor at the waterline) and its reflection (the same frame
// mirrored below the waterline, a ground record) along every route: they
// never touch a ground-layer offshore sprite's opaque rect (a ground sprite
// cannot sort against a hull), and wherever they cross a depth-sorted rock,
// the real depth pass sorts the hull behind the rock exactly when its
// waterline lies north of the rock's foot.
function largestHullFrame() {
    let best = null;
    for (const block of MANIFEST.split('\n  - id: ').slice(1)) {
        const id = block.slice(0, block.indexOf('\n'));
        if (!id.startsWith('prop.harborShip.') || id.includes('.lamps')) continue;
        const width = Number(block.match(/\n {4}width: (\d+)/)?.[1]);
        const height = Number(block.match(/\n {4}height: (\d+)/)?.[1]);
        const frames = Number(block.match(/\n {4}frames: (\d+)/)?.[1]);
        const anchor = block.match(/\n {4}anchor: \[(\d+), (\d+)\]/);
        if (!width || !height || !frames || !anchor) continue;
        const frameWidth = Math.floor(width / frames);
        if (!best || frameWidth * height > best.width * best.height) {
            best = { id, width: frameWidth, height, anchorX: Number(anchor[1]), anchorY: Number(anchor[2]) };
        }
    }
    return best;
}

function opaqueRect(prop) {
    let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
    for (let py = 0; py < prop.png.height; py++) {
        for (let px = 0; px < prop.png.width; px++) {
            if (!opaqueAt(prop, px, py)) continue;
            x0 = Math.min(x0, px); x1 = Math.max(x1, px + 1);
            y0 = Math.min(y0, py); y1 = Math.max(y1, py + 1);
        }
    }
    return { x0: prop.x0 + x0, x1: prop.x0 + x1, y0: prop.y0 + y0, y1: prop.y0 + y1 };
}

test('the largest hull and its reflection never touch a ground-layer offshore sprite, and sort validly against every standing rock', () => {
    const hull = largestHullFrame();
    assert.ok(hull && hull.width >= 150, `largest hull frame ${hull?.id} ${hull?.width}x${hull?.height}`);
    const placements = offshorePlacements();
    const props = DRAWN_PROPS.filter(prop => prop.id !== 'prop.quotaTerraceApron').map((prop) => {
        const placement = placements.find(item => item.key === prop.key);
        assert.ok(placement, `${prop.key} placement`);
        return { ...prop, depthSorted: placement.depthSorted, foot: placement.worldY, rect: opaqueRect(prop) };
    });
    assert.equal(props.filter(prop => prop.depthSorted).length, 5);

    const routes = [];
    for (const start of ROUTE_STARTS) {
        const tile = field.nearestClear(start, 0.6);
        const family = harborCorridorFamily({ anchorageName: start.name, zone: start.zone, tile });
        for (const corridorId of HARBOR_CORRIDOR_FAMILIES[family]) routes.push(composeCorridorPath(tile, corridorId));
        for (let entry = 0; entry < HARBOR_INBOUND_ENTRIES.length; entry++) routes.push(composeWaterPath(harborInboundEntry(entry), tile));
    }
    for (const tile of roadsteadAllocations(70)) {
        const moor = field.nearestClear(tile, CUTTER_CLEARANCE);
        const family = harborCorridorFamily({ tile: moor });
        for (const corridorId of HARBOR_CORRIDOR_FAMILIES[family]) routes.push(composeCorridorPath(moor, corridorId));
    }
    assert.ok(routes.length > 100, `${routes.length} routes`);

    // Waterline points (world px, rounded as a pose rounds) whose hull or
    // reflection rect crosses a standing rock, deduplicated per rock.
    const crossings = new Map();
    for (const path of routes) {
        for (const point of sample(path, 0.1)) {
            const world = tileToWorld(point.tileX, point.tileY);
            const wx = Math.round(world.x);
            const wy = Math.round(world.y);
            const x0 = wx - hull.anchorX;
            const x1 = x0 + hull.width;
            const y0 = wy - hull.anchorY; // the hull frame top
            const y1 = wy + hull.anchorY + 2; // the reflection's mirrored foot
            for (const prop of props) {
                const { rect } = prop;
                if (x0 >= rect.x1 || rect.x0 >= x1 || y0 >= rect.y1 || rect.y0 >= y1) continue;
                assert.ok(prop.depthSorted,
                    `the ${hull.id} hull or its reflection at world (${wx}, ${wy}) overlaps ground-layer ${prop.key}`);
                const seen = crossings.get(prop.key) || new Map();
                seen.set(`${wx},${wy}`, { x: wx, y: wy });
                crossings.set(prop.key, seen);
            }
        }
    }
    assert.ok(crossings.size > 0, 'the east channel passes the standing rocks');

    // Resolve every crossing through the real depth pass, with the rocks as
    // standing drawables (a dims-only asset store over the checked-in PNGs).
    const byId = new Map(props.filter(prop => prop.depthSorted).map(prop => [prop.id, prop]));
    const assets = {
        has: id => byId.has(id),
        get: id => (byId.has(id) ? { id, width: byId.get(id).png.width, height: byId.get(id).png.height } : null),
        getDims: id => (byId.has(id) ? { w: byId.get(id).png.width, h: byId.get(id).png.height } : null),
        getAnchor: id => manifestAnchor(id),
        getEntry: id => ({ id, materialClass: 'stone' }),
    };
    const category = { id: 'harbor-hulls', sortBand: 40, behindSplitBuildings: true };
    for (const [key, points] of crossings) {
        const prop = props.find(item => item.key === key);
        const items = [...points.values()].map((p, i) => ({ kind: 'harbor-hulls', id: `${key}:${i}`, x: p.x, y: p.y, sortY: p.y, pose: null, records: [] }));
        const target = [];
        appendDepthSortedDrawables(target, { assets, sceneCategoryFrame: { entries: [{ category, items, native: true }] } });
        const rockIndex = target.findIndex(drawable => drawable.kind === OFFSHORE_STANDING_KIND && drawable.payload.key === key);
        assert.ok(rockIndex >= 0, `${key} is a standing drawable`);
        assert.equal(target[rockIndex].sortY, prop.foot);
        for (let index = 0; index < target.length; index++) {
            const item = target[index].payload;
            if (target[index].kind !== 'harbor-hulls') continue;
            const behind = item.y < prop.foot;
            assert.equal(index < rockIndex, behind,
                `a hull at world (${item.x}, ${item.y}) sorts ${index < rockIndex ? 'behind' : 'in front of'} ${key} (foot ${prop.foot})`);
            // A hull the rock hides records it for its marks pass.
            const occluded = (item.behindOccludingProps || []).some(occ => occ.id === `offshore:standing:${key}`);
            if (!behind) assert.equal(occluded, false, `a hull in front of ${key} never counts it as an occluder`);
        }
    }
});
