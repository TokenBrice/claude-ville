import test from 'node:test';
import assert from 'node:assert/strict';

import {
    HARBOR_BUOY_OBSTACLES,
    HARBOR_GROUND_PX_PER_TILE,
    HARBOR_HULL_BUDGET_HIGH,
    HARBOR_VILLAGE_HULL_BUDGET,
    HARBOR_OFFSHORE_OBSTACLES,
    HARBOR_PIER_DECKS,
    HARBOR_WATER_REACH,
    RUNIC_TIDE_TERRACE_OVAL,
    RUNIC_TIDE_TERRACE_SPRITE_RECTS,
    buildDockSquadLayout,
    harborBerthSearchCount,
    harborWaterField,
    hullClearsPiers,
    hullScreenBox,
    setHarborWaterMask,
} from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import {
    cloneState,
    harborCommitPublished,
    recordPublishedCommits,
    reduceHarborTrafficState,
} from '../../claudeville/src/presentation/character-mode/HarborState.js';
import { HarborTraffic, harborShipClass } from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { MAP_SIZE } from '../../claudeville/src/config/constants.js';
import { WORLD_TREE } from '../../claudeville/src/config/scenery.js';

// The harbor under a 200-branch repo: no multi-second layout, no stall on the
// 10 s maintenance pass, and a legible fleet. Work is counted in berth
// searches (deterministic); wall clocks take the best of several runs, so a
// loaded machine does not read as a regression.

const T = Date.parse('2026-10-15T10:00:00Z');
const S = 1000;
const NOW = T + 300 * S;
let nextSha = 0;
const commit = (project, branch, at, extra = {}) => {
    nextSha += 1;
    return {
        id: `${project}:${branch}:${nextSha}`, type: 'commit', project, branch, targetRef: branch,
        sha: (nextSha * 7919).toString(16).padStart(40, '0'), label: `work ${nextSha}`,
        timestamp: at, success: true, status: 'success', ...extra,
    };
};
const singletons = (project, count, at = T) => Array.from({ length: count }, (_, i) => commit(project, `feat/${i}`, at + i * S));
const push = (id, project, branch, at, extra = {}) => ({ id, type: 'push', project, branch, targetRef: branch, timestamp: at, success: true, status: 'success', ...extra });
const reduce = (state, events, now = NOW, extra = {}) => reduceHarborTrafficState(state, events, { now, ...extra });
const leadsOf = layout => [...layout.byShipId.values()].filter(meta => meta.visualLeadId === meta.id);
const berthsOf = layout => new Map([...layout.byShipId].map(([id, meta]) => [id, `${meta.tileX},${meta.tileY}`]));
const searches = (run) => {
    const before = harborBerthSearchCount();
    const value = run();
    return { value, count: harborBerthSearchCount() - before };
};
const bestMs = (runs, run) => {
    let best = Infinity;
    for (let i = 0; i < runs; i++) {
        const startedAt = performance.now();
        run(i);
        best = Math.min(best, performance.now() - startedAt);
    }
    return best;
};

function assertHullsApart(leads) {
    const field = harborWaterField();
    const boxes = leads.map(meta => hullScreenBox(meta, meta));
    leads.forEach((meta, i) => {
        assert.ok(hullClearsPiers(meta, meta), `${meta.id} overlaps a pier`);
        assert.ok(field.clearance(meta.tileX, meta.tileY) >= meta.clearance - 1e-6, `${meta.id} is not on open water`);
        for (let j = i + 1; j < leads.length; j++) {
            const [a, b] = [boxes[i], boxes[j]];
            assert.ok(!(a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1), `${meta.id} and ${leads[j].id} overlap`);
        }
    });
}

test('200 one-commit branches lay out in under 100 ms, as 36 hulls that stand for all 200', () => {
    // A new repo each run, so every run searches its berths afresh.
    const states = Array.from({ length: 6 }, (_, run) => reduce(null, singletons(`/w/initial-${run}`, 200)));
    let layout = null;
    const { count } = searches(() => { layout = buildDockSquadLayout(states[0]); });
    assert.equal(count, HARBOR_HULL_BUDGET_HIGH, 'one berth search a hull');
    const ms = bestMs(5, run => buildDockSquadLayout(states[run + 1]));
    assert.ok(ms < 100, `initial layout took ${ms.toFixed(1)} ms`);

    const leads = leadsOf(layout);
    assert.equal(leads.length, HARBOR_HULL_BUDGET_HIGH);
    assert.equal(layout.byShipId.size, 200);
    const convoys = leads.filter(meta => meta.branchConvoy);
    assert.equal(convoys.length, 1, 'one shared convoy hull');
    assert.equal(convoys[0].branchConvoy, 165);
    assert.equal(leads.reduce((sum, meta) => sum + layout.visualPackByShipId.get(meta.id).visualPackSize, 0), 200, 'every commit is counted once');
    assertHullsApart(leads);
});

test('the 10 s maintenance pass finds no berth again and takes under 5 ms', () => {
    let state = reduce(null, singletons('/w/maintenance', 200));
    const before = buildDockSquadLayout(state);
    const pass = (at) => {
        const next = reduce(state, [], at);
        return { next, layout: buildDockSquadLayout(next) };
    };
    const { value, count } = searches(() => pass(NOW + 10 * S));
    assert.equal(count, 0);
    assert.notEqual(value.next, state);
    assert.deepEqual(berthsOf(value.layout), berthsOf(before));
    for (const squad of value.layout.squads) for (const ship of squad.ships) assert.equal(value.next.ships.get(ship.id), ship);
    state = value.next;
    const ms = bestMs(40, run => pass(NOW + (20 + run) * S));
    assert.ok(ms < 5, `maintenance took ${ms.toFixed(2)} ms`);
});

test('a rescan that only restamps its events, and a full clone, find no berth again', () => {
    const events = singletons('/w/rescan', 120);
    const state = reduce(null, events);
    const before = berthsOf(buildDockSquadLayout(state));
    const { value, count } = searches(() => {
        const rescanned = reduce(state, events.map((event, i) => ({ ...event, scannedAt: NOW + S, scanSeq: 900 + i })), NOW + 2 * S);
        buildDockSquadLayout(cloneState(rescanned));
        return buildDockSquadLayout(rescanned);
    });
    assert.equal(count, 0);
    assert.deepEqual(berthsOf(value), before);
});

test('the live harbor holds every berth over its maintenance tick', () => {
    const harbor = new HarborTraffic();
    const agent = { id: 'a1', projectPath: '/w/live', provider: 'claude', sessionId: 's1', gitEvents: singletons('/w/live', 200) };
    harbor.reconcile([agent], NOW, { force: true });
    const reductions = harbor.getDiagnostics().stateReductions;
    assert.equal(searches(() => harbor.reconcile([agent], NOW + 11 * S)).count, 0);
    assert.equal(harbor.getDiagnostics().stateReductions, reductions + 1, 'the maintenance pass ran');
    harbor.dispose();
});

test('a batch of pushes and fetches shares one standing layout: every hull leaves the berth it lay at', () => {
    const state = reduce(null, singletons('/w/batch', 200));
    const before = buildDockSquadLayout(state);
    const events = [
        ...Array.from({ length: 8 }, (_, i) => push(`batch-push-${i}`, '/w/batch', `feat/${i}`, NOW + i)),
        ...Array.from({ length: 4 }, (_, i) => ({ id: `batch-fetch-${i}`, type: 'fetch', project: '/w/batch', timestamp: NOW + 20 + i, success: true, status: 'success' })),
    ];
    const { value: next, count } = searches(() => reduce(state, events, NOW + S));
    assert.equal(count, 0, 'the standing layout is the one already drawn');
    const departed = [...next.ships.values()].filter(ship => ship.status === 'departing');
    assert.equal(departed.length, 8);
    for (const ship of departed) {
        const { tileX, tileY } = before.byShipId.get(ship.id);
        assert.deepEqual(ship.departFromTile, { tileX, tileY }, ship.branch);
    }
    const moorings = [...next.ships.values()].filter(ship => ship.arrivingKind === 'fetch').map(ship => `${ship.inboundRoadsteadTile.tileX},${ship.inboundRoadsteadTile.tileY}`);
    assert.equal(new Set(moorings).size, 4, 'four fetches, four moorings');
});

test('only the newest one-commit branches past 36 hulls fold, and a new branch moves nobody', () => {
    const events = singletons('/w/fold', 40);
    assert.equal(leadsOf(buildDockSquadLayout(reduce(null, events.slice(0, 36)))).some(meta => meta.branchConvoy), false, '36 hulls stand alone');
    const at37 = buildDockSquadLayout(reduce(null, events.slice(0, 37)));
    assert.deepEqual([...at37.byShipId.values()].filter(meta => meta.branchConvoy).map(meta => meta.id), events.slice(35, 37).map(event => event.id));
    const state = reduce(null, events.slice(0, 39));
    const at39 = buildDockSquadLayout(state);
    const at40 = buildDockSquadLayout(reduce(state, [events[39]], NOW + S));
    for (const lead of leadsOf(at39).filter(meta => !meta.branchConvoy)) {
        const now = at40.byShipId.get(lead.id);
        assert.equal(`${now.tileX},${now.tileY}`, `${lead.tileX},${lead.tileY}`, lead.id);
    }
    assert.equal(leadsOf(at40).find(meta => meta.branchConvoy).id, events[35].id, 'the convoy keeps its lead');
});

test('fleets, failed hulls and other repos never fold', () => {
    const events = [
        ...singletons('/w/mixed', 60),
        ...Array.from({ length: 3 }, (_, i) => commit('/w/mixed', 'main', T + (100 + i) * S)),
        commit('/w/other', 'solo', T + 120 * S),
        push('mixed-failed', '/w/mixed', 'feat/59', T + 130 * S, { success: false, status: 'failed' }),
    ];
    const state = reduce(null, events);
    const layout = buildDockSquadLayout(state);
    for (const [id, meta] of layout.byShipId) {
        const ship = state.ships.get(id);
        if (ship.branch === 'main' || ship.branch === 'solo' || ship.pushStatus === 'failed') assert.equal(meta.branchConvoy, 0, `${ship.branch} folded`);
    }
    assert.equal(leadsOf(layout).filter(meta => state.ships.get(meta.id).project === '/w/mixed').length, HARBOR_HULL_BUDGET_HIGH);
});

test('a branch pushed out of the convoy sails as its own hull; the rest stay folded', () => {
    const events = singletons('/w/leave', 60);
    const state = reduce(null, events);
    const lead = leadsOf(buildDockSquadLayout(state)).find(meta => meta.branchConvoy);
    const next = reduce(state, [push('leave-push', '/w/leave', state.ships.get(lead.id).branch, NOW)], NOW + S);
    const ship = next.ships.get(lead.id);
    assert.equal(ship.status, 'departing');
    assert.equal(ship.departTierKey, 'skiff');
    assert.equal(ship.departCargoCount, 1);
    const convoy = leadsOf(buildDockSquadLayout(next)).find(meta => meta.branchConvoy);
    assert.equal(convoy.branchConvoy, 24, '59 docked: 35 hulls and a convoy of 24');
});

test('the convoy reads as a convoy: exact badge, tooltip and a whole-repo card', () => {
    const harbor = new HarborTraffic();
    const events = singletons('/w/legible', 200);
    harbor.reconcile([{ id: 'a1', projectPath: '/w/legible', provider: 'claude', sessionId: 's1', gitEvents: events }], NOW, { force: true });
    const payload = harbor.enumerateDrawables(NOW).map(drawable => drawable.payload).find(item => item?.branchConvoy);
    assert.equal(payload.branchConvoy, 165);
    assert.equal(harborShipClass(payload).badge, '165x');
    assert.match(harbor.shipTooltip(payload), /165 branches with one pending commit each/);
    assert.match(harbor._hoverCargoText(payload), /^165 branches · newest: work/);
    const card = harbor.fleetCardModel({ project: '/w/legible', branch: payload.branch, shipId: payload.id }, { now: NOW });
    assert.equal(card.branch, null, 'its card is the repo, not its lead branch');
    // A folded lane still has somewhere to anchor its own card.
    assert.deepEqual(harbor.fleetAnchor({ project: '/w/legible', branch: 'feat/150' }), { x: payload.x, y: payload.y });
    harbor.dispose();
});

test('72 separate pier hulls (two full repos) never stack two hull bodies', () => {
    const state = reduce(null, [...singletons('/w/sat-a', 36), ...singletons('/w/sat-b', 36, T + 500)]);
    const leads = leadsOf(buildDockSquadLayout(state));
    assert.equal(leads.length, HARBOR_VILLAGE_HULL_BUDGET);
    assert.ok(leads.filter(meta => meta.pierOverflow).length > 40, 'most of the fleet moors in overflow water');
    assertHullsApart(leads);
});

test('30 repos x 5 branches cap-fold to the village hull budget in under 100 ms with zero overlapping hulls', () => {
    const makeBatch = (run) => {
        const events = [];
        for (let r = 0; r < 30; r++) events.push(...singletons(`/w/multi-${run}-${r}`, 5, T + r * 50));
        return reduce(null, events);
    };
    const states = Array.from({ length: 6 }, (_, run) => makeBatch(run));
    let layout = null;
    const { count } = searches(() => { layout = buildDockSquadLayout(states[0]); });
    const ms = bestMs(5, run => buildDockSquadLayout(states[run + 1]));
    const leads = leadsOf(layout);
    assert.ok(leads.length <= HARBOR_VILLAGE_HULL_BUDGET, `expected <= ${HARBOR_VILLAGE_HULL_BUDGET} hulls, got ${leads.length}`);
    assert.equal(count, leads.length, 'one berth search per visible hull');
    assert.ok(ms < 100, `cold 30x5 layout took ${ms.toFixed(1)} ms`);
    assert.equal(layout.byShipId.size, 150);
    assert.equal(leads.reduce((sum, meta) => sum + layout.visualPackByShipId.get(meta.id).visualPackSize, 0), 150);
    assertHullsApart(leads);
});

// The clearance as the field defines it: every obstacle measured, no table.
function referenceClearance(field, tileX, tileY) {
    const rect = (r) => Math.hypot(Math.max(r.x0 - tileX, 0, tileX - r.x1), Math.max(r.y0 - tileY, 0, tileY - r.y1));
    const world = tileToWorld(tileX, tileY);
    const sprite = (r) => Math.hypot(Math.max(r.x0 - world.x, 0, world.x - r.x1), 2 * Math.max(r.y0 - world.y, 0, world.y - r.y1)) / HARBOR_GROUND_PX_PER_TILE;
    const oval = ({ centerX, centerY, radiusX, radiusY }) => {
        const ux = (world.x - centerX) / radiusX;
        const uy = (world.y - centerY) / radiusY;
        const angle = Math.atan2(uy, ux);
        return (Math.hypot(ux, uy) - 1) * Math.hypot(Math.cos(angle) * radiusX, 2 * Math.sin(angle) * radiusY) / HARBOR_GROUND_PX_PER_TILE;
    };
    let best = Math.min(HARBOR_WATER_REACH, oval(WORLD_TREE.islet), oval(RUNIC_TIDE_TERRACE_OVAL), ...RUNIC_TIDE_TERRACE_SPRITE_RECTS.map(sprite), ...HARBOR_PIER_DECKS.map(rect));
    for (let iy = 0; iy < MAP_SIZE; iy++) for (let ix = 0; ix < MAP_SIZE; ix++) if (field.isLand(ix, iy)) best = Math.min(best, rect({ x0: ix, x1: ix + 1, y0: iy, y1: iy + 1 }));
    for (const obstacle of HARBOR_OFFSHORE_OBSTACLES) best = Math.min(best, obstacle.shape === 'oval' ? oval(obstacle) : rect(obstacle), ...obstacle.spriteRects.map(sprite));
    for (const buoy of HARBOR_BUOY_OBSTACLES) best = Math.min(best, Math.hypot(tileX - buoy.tileX, tileY - buoy.tileY) - buoy.radius);
    return Math.max(0, best);
}

test('the clearance table answers exactly, and a new water mask rebuilds it and every berth', () => {
    const check = (label) => {
        const field = harborWaterField();
        for (let i = 0; i < 4000; i++) {
            // A low-discrepancy sweep of the map and the sea round it.
            const tileX = -8 + ((i * 0.754877666) % 1) * 72;
            const tileY = -8 + ((i * 0.569840291) % 1) * 56;
            assert.ok(Math.abs(field.clearance(tileX, tileY) - referenceClearance(field, tileX, tileY)) < 1e-9, `${label} (${tileX}, ${tileY})`);
        }
    };
    check('default mask');
    const state = reduce(null, singletons('/w/mask', 12));
    buildDockSquadLayout(state);
    const water = new Set();
    for (let y = 0; y < MAP_SIZE; y++) for (let x = 0; x < MAP_SIZE; x++) if (!harborWaterField().isLand(x, y) && !(x > 37 && y < 14)) water.add(`${x},${y}`);
    try {
        assert.equal(setHarborWaterMask(water), true);
        check('new mask');
        const { value, count } = searches(() => buildDockSquadLayout(state));
        assert.equal(count, 12, 'the new mask re-lays the fleet');
        assertHullsApart(leadsOf(value));
    } finally {
        setHarborWaterMask(null);
    }
});

test('a cloned publication history is shared until written, and a write stays its own', () => {
    const publish = (state, project, id) => recordPublishedCommits(state, { id: `p-${id}`, project, timestamp: T, completedAt: T }, [{ id, project, shas: [] }], { landed: [] }, T);
    const state = cloneState();
    publish(state, '/w/a', 'a1');
    publish(state, '/w/b', 'b1');
    const clone = cloneState(state);
    assert.equal(clone.publishedCommitIds.get('/w/a'), state.publishedCommitIds.get('/w/a'), 'untouched repos are shared');
    publish(clone, '/w/a', 'a2');
    publish(state, '/w/b', 'b2');
    assert.equal(harborCommitPublished(clone, { id: 'a2', project: '/w/a' }), true);
    assert.equal(harborCommitPublished(state, { id: 'a2', project: '/w/a' }), false, 'the clone wrote to its own copy');
    assert.equal(harborCommitPublished(state, { id: 'b2', project: '/w/b' }), true);
    assert.equal(harborCommitPublished(clone, { id: 'b2', project: '/w/b' }), false, 'so did the original');
});
