import test from 'node:test';
import assert from 'node:assert/strict';

import { HarborTraffic } from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import { INBOUND_DURATION_MS } from '../../claudeville/src/presentation/character-mode/HarborState.js';
import {
    HARBOR_BUOY_OBSTACLES,
    HARBOR_BUOY_RADIUS_TILES,
    HARBOR_CUTTER_BODY_PX,
    HARBOR_CUTTER_FRAME_PX,
    HARBOR_MOORING_CLEARANCE,
    HARBOR_ROADSTEAD_BUOY_SEPARATION,
    HARBOR_ROADSTEAD_PROP_CLEARANCE,
    HARBOR_ROADSTEAD_PROP_OBSTACLES,
    harborWaterField,
    hullScreenBox,
} from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';

// HN-1 (lane 03 harness h2b): concurrent landed fetches fill the
// outer-roadstead anchorages in turn, a row further out each lap, so two
// fetch hulls never anchor on one tile or overlap on screen.

const T = Date.parse('2026-11-05T10:00:00Z');
const S = 1000;
const REPO = '/w/fetch-roadstead';
const agent = (events) => ({ id: 'a', sessionId: 'a', projectPath: REPO, repoRoot: REPO, gitEvents: events });
const fetch = (n, at) => ({
    id: `fetch-${n}`, type: 'fetch', project: `/w/repo-${n}`, repoRoot: `/w/repo-${n}`,
    branch: 'main', targetRef: 'main', ts: at, completedAt: at + S,
    status: 'success', success: true, exitCode: 0,
});
const moorings = (harbor) => [...harbor.state.ships.values()]
    .filter(ship => ship.arrivingKind === 'fetch')
    .map(ship => ship.inboundRoadsteadTile);
const overlap = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
// Phase 3.2 — the real moored cutter on screen: its 42 x 17 px hull body
// (hullScreenBox at the cutter's half width and body height) and its whole
// 42 x 49 px upright frame (waterline pivot (20, 45), x = 21 mirrored).
const CUTTER_BODY = { hullHalfPx: 21, hullBodyPx: 17 };
const cutterBody = (tile) => hullScreenBox(tileToWorld(tile.tileX, tile.tileY), CUTTER_BODY);
const cutterFrame = (tile) => {
    const w = tileToWorld(tile.tileX, tile.tileY);
    return { x0: w.x - 21, x1: w.x + 22, y0: w.y - 45, y1: w.y + 4 };
};
const cuttersOverlap = (a, b) => overlap(cutterBody(a), cutterBody(b)) || overlap(cutterFrame(a), cutterFrame(b));

test('Phase 3.2: the test cutter geometry is the real cutter art', () => {
    assert.deepEqual({ ...HARBOR_CUTTER_FRAME_PX }, { width: 42, height: 49, anchorX: 20, anchorY: 45 });
    assert.deepEqual({ ...HARBOR_CUTTER_BODY_PX }, { width: 42, height: 17 });
    assert.equal(CUTTER_BODY.hullHalfPx * 2, HARBOR_CUTTER_BODY_PX.width);
    assert.equal(CUTTER_BODY.hullBodyPx, HARBOR_CUTTER_BODY_PX.height);
    assert.ok(Math.abs(HARBOR_ROADSTEAD_BUOY_SEPARATION - 1.25) < 1e-9);
});

test('HN-1: concurrent fetches take distinct roadstead moorings, never one tile', () => {
    for (const count of [5, 12]) {
        const harbor = new HarborTraffic({});
        const events = Array.from({ length: count }, (_, n) => fetch(n, T + n * S));
        harbor.reconcile([agent(events)], T + count * S + 500);
        const tiles = moorings(harbor);
        assert.equal(tiles.length, count, `count ${count}`);
        assert.equal(new Set(tiles.map(tile => `${tile.tileX},${tile.tileY}`)).size, count,
            `count ${count}: two fetches share a mooring`);
        for (let i = 0; i < tiles.length; i++) {
            for (let j = i + 1; j < tiles.length; j++) {
                assert.ok(!cuttersOverlap(tiles[i], tiles[j]), `count ${count}: cutters ${i} and ${j} overlap on screen`);
            }
        }
        harbor.dispose();
    }
});

test('HN-1: a fetch and a moored PR cutter share the lattice, not a buoy', () => {
    const harbor = new HarborTraffic({});
    const pr = {
        id: 'git-pr-create', type: 'pr', action: 'create', project: '/w/repo-pr', repoRoot: '/w/repo-pr',
        branch: 'main', targetRef: 'main', ts: T, url: 'https://github.com/o/r/pull/12', status: 'success',
    };
    harbor.reconcile([{ id: 'pr-agent', sessionId: 'pr-agent', projectPath: '/w/repo-pr', repoRoot: '/w/repo-pr', gitEvents: [pr] }], T + S);
    const cutter = [...harbor.state.ships.values()].find(ship => ship.arrivingKind === 'pr');
    const cutterTile = cutter.inboundRoadsteadTile;
    assert.ok(cutterTile, 'the PR cutter moors at the roadstead');

    harbor.reconcile([agent([fetch(0, T + 2 * S)])], T + 3 * S);
    const fetchTile = moorings(harbor)[0];
    assert.notDeepEqual(fetchTile, cutterTile, 'the fetch takes the next free mooring, not the cutter\'s');
    harbor.dispose();
});

test('HN-1: a fetch mooring freed by an expired hull is reused', () => {
    const harbor = new HarborTraffic({});
    const events = Array.from({ length: 4 }, (_, n) => fetch(n, T + n * S));
    harbor.reconcile([agent(events)], T + 5 * S);
    const before = moorings(harbor);
    assert.equal(before.length, 4);
    // Phase 1.6 — each fetch sails in, moors, dwells 20 s from mooring, then
    // weighs anchor and sails back out ('exiting'); its mooring is free the
    // moment it starts out, before the hull has left the map.
    let at = T + 5 * S;
    const fetches = () => [...harbor.state.ships.values()].filter(ship => ship.arrivingKind === 'fetch');
    while (at < T + 120 * S && !fetches().every(ship => ship.status === 'exiting')) {
        at += S;
        harbor.reconcile([], at);
    }
    assert.ok(fetches().length === 4 && fetches().every(ship => ship.status === 'exiting'), 'every fetch is sailing out');
    for (const ship of fetches()) assert.ok(ship.isInbound && ship.exitFromTile && ship.exitDuration > 0);
    harbor.reconcile([agent([fetch(9, at)])], at + S);
    const fresh = [...harbor.state.ships.values()].filter(ship => ship.arrivingKind === 'fetch' && ship.status !== 'exiting');
    assert.equal(fresh.length, 1);
    assert.deepEqual(fresh[0].inboundRoadsteadTile, before[0], 'the new fetch reuses the first freed mooring');
    // The exiting hulls retire once their sail out ends.
    const outbound = fetches().filter(ship => ship.status === 'exiting');
    const exitEnd = Math.max(...outbound.map(ship => ship.exitStartedAt + ship.exitDuration));
    harbor.reconcile([agent([fetch(9, at)])], exitEnd + S);
    for (const ship of outbound) assert.ok(!harbor.state.ships.has(ship.id), `${ship.id} retired after its sail out`);
    harbor.dispose();
});

test('review: the shared lattice extends outward at saturation, never wraps onto a buoy', () => {
    // The designed lattice is 4 anchorages × 3 rows; past it the allocator
    // hands out further rows outward, on open water, instead of lapping
    // round onto a moored hull's tile.
    const harbor = new HarborTraffic({});
    const prs = Array.from({ length: 7 }, (_, n) => ({
        id: `pr-create-${n}`, type: 'pr', action: 'create', project: `/w/repo-pr-${n}`, repoRoot: `/w/repo-pr-${n}`,
        branch: 'main', targetRef: 'main', ts: T + (n + 6) * S, completedAt: T + (n + 7) * S,
        status: 'success', success: true, exitCode: 0, url: `https://github.com/o/r/pull/${n + 20}`,
    }));
    harbor.reconcile([agent([...Array.from({ length: 6 }, (_, n) => fetch(n, T + n * S)), ...prs])], T + 14 * S);
    const tiles = [...harbor.state.ships.values()]
        .filter(ship => ship.arrivingKind === 'fetch' || (ship.prShip && ship.arrivingKind === 'pr'))
        .map(ship => ship.inboundRoadsteadTile);
    assert.equal(tiles.length, 13);
    assert.equal(new Set(tiles.map(tile => `${tile.tileX},${tile.tileY}`)).size, 13,
        'two hulls share a mooring');
    const field = harborWaterField();
    for (let i = 0; i < tiles.length; i++) {
        assert.ok(field.clearance(tiles[i].tileX, tiles[i].tileY) >= HARBOR_MOORING_CLEARANCE,
            `mooring ${i} is not on open water`);
        for (let j = i + 1; j < tiles.length; j++) {
            assert.ok(!cuttersOverlap(tiles[i], tiles[j]), `cutters ${i} and ${j} overlap on screen`);
        }
    }
    harbor.dispose();
});

test('review: overflow moorings past the beacon rock keep hull-dimension clearance', () => {
    // The outward rows reach the offshore beacon rock around 70 hulls; every
    // mooring stays distinct, on open water, a hull footprint off the solid
    // props, so no drawn hull ever lies over one.
    const harbor = new HarborTraffic({});
    const prs = Array.from({ length: 80 }, (_, n) => ({
        id: `pr-saturate-${n}`, type: 'pr', action: 'create', project: `/w/repo-saturate-${n}`,
        repoRoot: `/w/repo-saturate-${n}`, branch: 'main', targetRef: 'main',
        ts: T + n * S, completedAt: T + (n + 1) * S, status: 'success', success: true, exitCode: 0,
        url: `https://github.com/o/r/pull/${n + 40}`,
    }));
    harbor.reconcile([agent(prs)], T + 82 * S);
    const tiles = [...harbor.state.ships.values()]
        .filter(ship => ship.prShip && ship.arrivingKind === 'pr')
        .map(ship => ship.inboundRoadsteadTile);
    assert.equal(tiles.length, 80);
    assert.equal(new Set(tiles.map(tile => `${tile.tileX},${tile.tileY}`)).size, 80,
        'two hulls share a mooring');
    const field = harborWaterField();
    for (let i = 0; i < tiles.length; i++) {
        assert.ok(field.clearance(tiles[i].tileX, tiles[i].tileY) >= HARBOR_MOORING_CLEARANCE,
            `mooring ${i} is not on open water`);
        for (const prop of HARBOR_ROADSTEAD_PROP_OBSTACLES) {
            const dx = Math.max(prop.x0 - tiles[i].tileX, 0, tiles[i].tileX - prop.x1);
            const dy = Math.max(prop.y0 - tiles[i].tileY, 0, tiles[i].tileY - prop.y1);
            assert.ok(Math.hypot(dx, dy) >= HARBOR_ROADSTEAD_PROP_CLEARANCE,
                `mooring ${i} sits on the solid prop ${prop.id}`);
        }
        for (let j = i + 1; j < tiles.length; j++) {
            assert.ok(!cuttersOverlap(tiles[i], tiles[j]), `cutters ${i} and ${j} overlap on screen`);
        }
    }
    harbor.dispose();
});

test('harbor beacon buoys are water-field obstacles and no roadstead mooring sits on one', () => {
    // Phase 1.1 — the buoys are small circles in the water field (shared
    // HARBOR_BUOY_OBSTACLES), not a 4.4-tile block in the roadstead list.
    assert.equal(HARBOR_ROADSTEAD_PROP_OBSTACLES.filter(prop => prop.id === 'prop.harborBeaconBuoy').length, 0);
    assert.equal(HARBOR_BUOY_OBSTACLES.length, 7);
    assert.ok(HARBOR_BUOY_OBSTACLES.some(buoy => buoy.tileX === 26 && buoy.tileY === 6), 'the lagoon channel buoy');
    const field = harborWaterField();
    for (const buoy of HARBOR_BUOY_OBSTACLES) {
        assert.equal(buoy.radius, HARBOR_BUOY_RADIUS_TILES);
        assert.ok(field.clearance(buoy.tileX, buoy.tileY) <= 0, `buoy ${buoy.tileX},${buoy.tileY} is solid`);
    }
    const harbor = new HarborTraffic({});
    const prs = Array.from({ length: 40 }, (_, n) => ({
        id: `pr-buoy-${n}`, type: 'pr', action: 'create', project: `/w/repo-buoy-${n}`,
        repoRoot: `/w/repo-buoy-${n}`, branch: 'main', targetRef: 'main',
        ts: T + n * S, completedAt: T + (n + 1) * S, status: 'success', success: true, exitCode: 0,
        url: `https://github.com/o/r/pull/${n + 200}`,
    }));
    harbor.reconcile([agent(prs)], T + 42 * S);
    for (const ship of harbor.state.ships.values()) {
        const tile = ship.inboundRoadsteadTile;
        if (!tile) continue;
        for (const buoy of HARBOR_BUOY_OBSTACLES) {
            assert.ok(Math.hypot(tile.tileX - buoy.tileX, tile.tileY - buoy.tileY) >= HARBOR_ROADSTEAD_BUOY_SEPARATION - 1e-9,
                `mooring ${tile.tileX},${tile.tileY} sits on buoy ${buoy.tileX},${buoy.tileY}`);
        }
    }
    harbor.dispose();
    assert.equal(INBOUND_DURATION_MS, 20000);
});
