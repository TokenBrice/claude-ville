import test from 'node:test';
import assert from 'node:assert/strict';

import {
    HARBOR_ROADSTEAD_OVERFLOW_MAX_LEVEL,
    HARBOR_VILLAGE_HULL_BUDGET,
    buildDockLayoutFresh,
    composeCorridorPath,
    composeInboundRouteTiles,
    composeStorageTransferTiles,
    composeWaterPath,
    composeWaterRouteTiles,
    harborBerthSearchCount,
    harborMooringConnects,
    harborWaterField,
    hullClearsPiers,
    hullScreenBox,
    roadsteadLatticeTiles,
    roadsteadMooringClearOfHulls,
    roadsteadMooringTile,
    roadsteadMooringUnoccupied,
    roadsteadMooringWaterClear,
    roadsteadOverflowTiles,
    toWorld,
} from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import { HarborMomentsAndCards } from '../../claudeville/src/presentation/character-mode/HarborMomentsAndCards.js';
import { HarborMotion } from '../../claudeville/src/presentation/character-mode/HarborMotion.js';
import { reduceHarborTrafficState } from '../../claudeville/src/presentation/character-mode/HarborState.js';

// W2A-09-13 (OD-14b): saturated 30-repo × 5-branch cold layout timing,
// village-wide cap-folding with zero hull overlaps, and explicit rejection of
// disconnected land-crossing routes and saturated roadstead moorings.

const T = Date.parse('2026-10-15T10:00:00Z');
const S = 1000;
const NOW = T + 300 * S;
let nextSha = 0;

function multiRepoEvents(prefix, repos, branches, commitsPerBranch = 1, extra = () => ({})) {
    const out = [];
    for (let r = 0; r < repos; r++) {
        const project = `/w/${prefix}-repo-${r}`;
        for (let b = 0; b < branches; b++) {
            const branch = `feat/${b}`;
            for (let c = 0; c < commitsPerBranch; c++) {
                nextSha += 1;
                out.push({
                    id: `${prefix}:${r}:${b}:${c}:${nextSha}`,
                    type: 'commit',
                    project,
                    branch,
                    targetRef: branch,
                    sha: (nextSha * 7919).toString(16).padStart(40, '0'),
                    label: `work ${nextSha}`,
                    timestamp: T + nextSha * 100,
                    success: true,
                    status: 'success',
                    ...extra(r, b, c),
                });
            }
        }
    }
    return out;
}

const leadsOf = layout => [...layout.byShipId.values()].filter(meta => meta.visualLeadId === meta.id);

function bestMs(runs, run) {
    let best = Infinity;
    for (let i = 0; i < runs; i++) {
        const startedAt = performance.now();
        run(i);
        best = Math.min(best, performance.now() - startedAt);
    }
    return best;
}

function assertHullsApart(leads) {
    const field = harborWaterField();
    const boxes = leads.map(meta => hullScreenBox(meta, meta));
    for (let i = 0; i < leads.length; i++) {
        const meta = leads[i];
        assert.ok(hullClearsPiers(meta, meta), `${meta.id} overlaps a pier`);
        assert.ok(field.clearance(meta.tileX, meta.tileY) >= meta.clearance - 1e-6, `${meta.id} is not on open water`);
        for (let j = i + 1; j < leads.length; j++) {
            const a = boxes[i];
            const b = boxes[j];
            assert.ok(!(a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1), `${meta.id} and ${leads[j].id} overlap`);
        }
    }
}

function assertRouteStaysOnWater(route, label) {
    const field = harborWaterField();
    assert.ok(Array.isArray(route) && route.length >= 2, `${label}: expected a valid water route`);
    for (let i = 1; i < route.length; i++) {
        assert.ok(field.segmentClearance(route[i - 1], route[i]) > 0.05, `${label}: leg ${i - 1}->${i} crosses land`);
    }
}

test('30 repos x 5 branches (150 ships) cold layout finishes well under 100 ms with zero overlapping hulls', () => {
    const states = Array.from({ length: 6 }, (_, run) => (
        reduceHarborTrafficState(null, multiRepoEvents(`sat1-${run}`, 30, 5, 1), { now: NOW })
    ));
    const before = harborBerthSearchCount();
    const layout = buildDockLayoutFresh(states[0]);
    const searches = harborBerthSearchCount() - before;
    const ms = bestMs(5, run => buildDockLayoutFresh(states[run + 1]));

    const leads = leadsOf(layout);
    assert.ok(leads.length <= HARBOR_VILLAGE_HULL_BUDGET, `expected <= ${HARBOR_VILLAGE_HULL_BUDGET} visible hulls, got ${leads.length}`);
    assert.equal(searches, leads.length, 'one berth search per visible hull');
    assert.ok(ms < 100, `cold 30x5 layout took ${ms.toFixed(1)} ms`);
    assert.equal(layout.byShipId.size, 150, 'all 150 ships are mapped');
    assert.equal(leads.reduce((sum, meta) => sum + layout.visualPackByShipId.get(meta.id).visualPackSize, 0), 150, 'every commit is counted once');

    // Convoys stay strictly within a single repository.
    for (const squad of layout.squads) {
        const projects = new Set(squad.ships.map(ship => ship.project));
        assert.equal(projects.size, 1, `squad ${squad.key} mixed repositories`);
    }
    assertHullsApart(leads);

    // Every visible hull has a water-only departure route (zero land-crossing).
    for (const meta of leads) {
        const ship = states[0].ships.get(meta.id);
        const route = composeWaterRouteTiles({ tileX: meta.tileX, tileY: meta.tileY }, { ...ship, anchorageName: meta.anchorageName, waitingZone: meta.waitingZone });
        assertRouteStaysOnWater(route, meta.id);
    }
});

test('30 repos x 5 branches x 2 commits (300 ships) cold layout finishes well under 100 ms with zero overlapping hulls', () => {
    const states = Array.from({ length: 6 }, (_, run) => (
        reduceHarborTrafficState(null, multiRepoEvents(`sat2-${run}`, 30, 5, 2), { now: NOW })
    ));
    const layout = buildDockLayoutFresh(states[0]);
    const ms = bestMs(5, run => buildDockLayoutFresh(states[run + 1]));

    const leads = leadsOf(layout);
    assert.ok(leads.length <= HARBOR_VILLAGE_HULL_BUDGET, `expected <= ${HARBOR_VILLAGE_HULL_BUDGET} visible hulls, got ${leads.length}`);
    assert.ok(ms < 100, `cold 30x5x2 layout took ${ms.toFixed(1)} ms`);
    assert.equal(layout.byShipId.size, 300, 'all 300 ships are mapped');
    assert.equal(leads.reduce((sum, meta) => sum + layout.visualPackByShipId.get(meta.id).visualPackSize, 0), 300, 'every commit is counted once');
    assertHullsApart(leads);
});

test('failed and detached hulls never fold into branch convoys under 30-repo village saturation', () => {
    const events = multiRepoEvents('sat-flags', 30, 5, 1);
    const failedTarget = events[0];
    events.push({
        id: 'sat-flags:fail',
        type: 'push',
        project: failedTarget.project,
        branch: failedTarget.branch,
        targetRef: failedTarget.branch,
        timestamp: NOW - 1000,
        success: false,
        status: 'failed',
    });
    const state = reduceHarborTrafficState(null, events, { now: NOW });
    const layout = buildDockLayoutFresh(state);
    const failedMeta = layout.byShipId.get(failedTarget.id);
    assert.equal(failedMeta.branchConvoy, 0, 'failed ship never folds into a convoy');
    assertHullsApart(leadsOf(layout));
});

test('disconnected water routes are rejected explicitly as null, never falling back to a land-crossing chord', () => {
    const pond = { tileX: 10.0, tileY: 24.5 }; // Southwest pond separated from harbor by land.
    const inland = { tileX: 10.0, tileY: 15.0 }; // Solid village center.
    const harbor = { tileX: 38.0, tileY: 18.0 }; // Open harbor water.

    assert.equal(composeWaterPath(pond, harbor), null, 'disconnected pond -> harbor must return null');
    assert.equal(composeWaterPath(harbor, pond), null, 'harbor -> disconnected pond must return null');
    assert.equal(composeWaterPath(inland, harbor), null, 'solid land -> harbor must return null');
    assert.equal(composeWaterPath(inland, inland), null, 'solid land -> solid land must return null');
    assert.equal(composeCorridorPath(pond, 'open-sea.east'), null, 'disconnected pond -> open-sea corridor must return null');
    assert.equal(composeCorridorPath(inland, 'open-sea.ne'), null, 'solid land -> open-sea corridor must return null');
    assert.equal(composeStorageTransferTiles(harbor, pond), null, 'disconnected storage transfer must return null');
    assert.equal(composeInboundRouteTiles(pond, { laneIndex: 0 }), null, 'disconnected inbound route must return null');

    // Connected open-water routes remain valid and water-only.
    assertRouteStaysOnWater(composeWaterPath(harbor, { tileX: 39.5, tileY: 21.5 }), 'harbor -> outer harbor');
    assertRouteStaysOnWater(composeCorridorPath(harbor, 'open-sea.east'), 'harbor -> open-sea.east');
});

test('saturated roadstead rejects explicitly as null instead of overlapping a moored cutter', () => {
    const occupied = [
        ...roadsteadLatticeTiles().map(({ tileX, tileY }) => ({ tileX, tileY })),
        ...roadsteadOverflowTiles(HARBOR_ROADSTEAD_OVERFLOW_MAX_LEVEL),
    ];
    assert.equal(roadsteadMooringTile(occupied), null, 'saturated roadstead must return null, never an occupied tile');
});

test('HarborMotion rejects disconnected routes and saturated roadstead cutters without crossing land', () => {
    const pond = { tileX: 10.0, tileY: 24.5 };
    const harbor = { tileX: 38.0, tileY: 18.0 };
    const pondWorld = toWorld(pond.tileX, pond.tileY);
    const harborWorld = toWorld(harbor.tileX, harbor.tileY);

    const state = { ships: new Map() };
    const storageTransfers = new Map();
    const motion = new HarborMotion({
        frame: { motionScale: 1, number: 1, lampsLit: false, tideLift: 0, hullTime: NOW },
        getState: () => state,
        getLayout: () => ({ byShipId: new Map(), squads: [], visualPackByShipId: new Map() }),
        noteFarewell: () => {},
        storageTransfers,
    });

    // 1. Disconnected relocation does not create a cross-land relocation path or spring offset.
    const mooredPayload = {
        id: 'reloc-1',
        status: 'docked',
        x: harborWorld.x,
        y: harborWorld.y,
    };
    motion._settleShipMotion(mooredPayload, NOW);
    const movedPayload = { ...mooredPayload, x: pondWorld.x, y: pondWorld.y };
    motion._settleShipMotion(movedPayload, NOW + 100);
    const rec = motion.byShipId.get('reloc-1');
    assert.equal(rec.relocation, null, 'disconnected relocation must not sail across land');
    assert.equal(rec.ox, 0, 'disconnected relocation must not spring-glide across land');
    assert.equal(rec.oy, 0, 'disconnected relocation must not spring-glide across land');

    // 2. Disconnected storage transfer is skipped instead of sailing across land.
    state.ships.set('xfer-1', { id: 'xfer-1', status: 'docked', project: '/w/p' });
    motion._observeStorageTransfers({
        byShipId: new Map([['xfer-1', { x: harborWorld.x, y: harborWorld.y, tileX: harbor.tileX, tileY: harbor.tileY, waitingZone: 'harbor' }]]),
    }, NOW);
    motion._observeStorageTransfers({
        byShipId: new Map([['xfer-1', { x: pondWorld.x, y: pondWorld.y, tileX: pond.tileX, tileY: pond.tileY, waitingZone: 'commit-lagoon' }]]),
    }, NOW + 200);
    assert.equal(storageTransfers.has('xfer-1'), false, 'disconnected storage transfer must not be scheduled');

    // 3. Disconnected departing hull holds at its start instead of sailing across land.
    const departing = {
        id: 'dep-1',
        status: 'departing',
        departFromTile: pond,
        departExitId: 'open-sea.east',
        departStartedAt: NOW - 10_000,
        pushStatus: 'success',
    };
    const depDrawable = motion._shipDrawable(departing, NOW);
    assert.ok(depDrawable, 'disconnected departure holds safely during its window');
    assert.equal(depDrawable.payload.x, pondWorld.x);
    assert.equal(depDrawable.payload.y, pondWorld.y);

    // 4. Explicitly saturated roadstead cutter (inboundRoadsteadTile: null) is suppressed rather than stacked on fallback.
    const saturatedFetch = {
        id: 'fetch-sat',
        status: 'arriving',
        isInbound: true,
        arrivingKind: 'fetch',
        inboundRoadsteadTile: null,
        arrivingStartedAt: NOW - 1000,
        arrivingDuration: 15_000,
    };
    assert.equal(motion._shipDrawable(saturatedFetch, NOW), null, 'saturated roadstead cutter must not stack on fallback slot');
});

test('launchReleaseSail returns null cleanly when its water route is disconnected', () => {
    let invalidated = 0;
    let routeResult = null;
    const cards = new HarborMomentsAndCards({
        frame: { motionScale: 1, number: 1, lampsLit: false, tideLift: 0, hullTime: NOW },
        view: { state: { ships: new Map() }, dockLayout: null, repoDockSummaryCache: [] },
        motion: { _shipRouteTiles: () => routeResult },
        marks: {},
        ingest: {},
        invalidateFrame: () => { invalidated += 1; },
    });

    // Existing valid sail must not be evicted when a subsequent disconnected launch fails.
    routeResult = [{ tileX: 38.6, tileY: 24.8 }, { tileX: 46.0, tileY: 24.8 }];
    assert.ok(Number.isFinite(cards.launchReleaseSail({ key: 'v1.0.0', now: NOW })), 'connected release sail launches');
    assert.ok(Number.isFinite(cards.launchReleaseSail({ key: 'v1.0.1', now: NOW + 10 })), 'second connected release sail launches');
    const beforeInvalidated = invalidated;

    routeResult = null;
    assert.equal(cards.launchReleaseSail({ key: 'v1.0.2-null', now: NOW + 20 }), null, 'null route returns null without throwing');
    routeResult = [];
    assert.equal(cards.launchReleaseSail({ key: 'v1.0.3-empty', now: NOW + 30 }), null, 'empty route returns null without throwing');
    assert.equal(cards._releaseSails.size, 2, 'existing sails are preserved when disconnected launch is rejected');
    assert.equal(cards._releaseSails.has('v1.0.0'), true);
    assert.equal(cards._releaseSails.has('v1.0.1'), true);
    assert.equal(invalidated, beforeInvalidated, 'rejected launch does not invalidate frame');
});

test('150 distinct 1-branch repos cap-fold deterministically to <= 72 visible hulls under 50 ms', () => {
    const states = Array.from({ length: 6 }, (_, run) => (
        reduceHarborTrafficState(null, multiRepoEvents(`distinct-${run}`, 150, 1, 1), { now: NOW })
    ));
    const before = harborBerthSearchCount();
    const layout = buildDockLayoutFresh(states[0]);
    const searches = harborBerthSearchCount() - before;
    const ms = bestMs(5, run => buildDockLayoutFresh(states[run + 1]));

    const leads = leadsOf(layout);
    assert.ok(leads.length <= HARBOR_VILLAGE_HULL_BUDGET, `expected <= ${HARBOR_VILLAGE_HULL_BUDGET} visible hulls, got ${leads.length}`);
    assert.equal(leads.length, HARBOR_VILLAGE_HULL_BUDGET, 'fills up to the declared village budget');
    assert.equal(layout.totalVisible, leads.length);
    assert.equal(layout.totalDocked, 150);
    assert.equal(searches, leads.length, 'one berth search per visible hull');
    assert.ok(ms < 50, `cold 150 distinct 1-branch repos layout took ${ms.toFixed(1)} ms`);
    assert.equal(layout.overflowRepoCount, 150 - HARBOR_VILLAGE_HULL_BUDGET);
    assert.equal(layout.overflowShipCount, 150 - HARBOR_VILLAGE_HULL_BUDGET);
    assert.equal(layout.byShipId.size + layout.overflowShipCount, 150, 'every docked ship is either visible or tracked in overflow');
    assertHullsApart(leads);

    // Anchored (active coast/pier) repos and newest repos stay visible; older unanchored repos fold.
    const visibleProjects = new Set(layout.squads.map(squad => squad.project));
    const overflowProjects = new Set(layout.overflowRepos.map(repo => repo.project));
    assert.equal(visibleProjects.size + overflowProjects.size, 150);
    for (const project of states[0].repoAnchorages.keys()) {
        assert.equal(visibleProjects.has(project), true, `anchored priority repo ${project} must stay visible`);
    }
    const maxOverflowTime = Math.max(...layout.overflowRepos.map(repo => repo.latestEventTime));
    const minUnanchoredVisibleTime = Math.min(
        ...layout.squads
            .filter(squad => !states[0].repoAnchorages.has(squad.project))
            .map(squad => squad.latestEventTime),
    );
    assert.ok(minUnanchoredVisibleTime >= maxOverflowTime, 'newest unanchored repos stay visible ahead of older overflow repos');

    // Deterministic regardless of ship insertion order in state.ships.
    const reversedShips = new Map([...states[0].ships.entries()].reverse());
    const reversedLayout = buildDockLayoutFresh({ ...states[0], ships: reversedShips });
    assert.deepEqual(
        reversedLayout.squads.map(squad => squad.project),
        layout.squads.map(squad => squad.project),
        'visible repos are deterministic regardless of Map order',
    );
    assert.deepEqual(
        reversedLayout.overflowRepos.map(repo => repo.project),
        layout.overflowRepos.map(repo => repo.project),
        'overflow repos are deterministic regardless of Map order',
    );

    // Failed single-branch repos never fold into overflow even under 150-repo saturation.
    const failEvents = multiRepoEvents('distinct-fail', 150, 1, 1);
    const oldestUnanchored = failEvents[20];
    const failNow = Math.max(NOW, failEvents[failEvents.length - 1].timestamp + 2000);
    failEvents.push({
        id: 'distinct-fail:push',
        type: 'push',
        project: oldestUnanchored.project,
        branch: oldestUnanchored.branch,
        targetRef: oldestUnanchored.branch,
        timestamp: oldestUnanchored.timestamp + 500,
        success: false,
        status: 'failed',
    });
    const failState = reduceHarborTrafficState(null, failEvents, { now: failNow });
    const failLayout = buildDockLayoutFresh(failState);
    assert.equal(failState.ships.get(oldestUnanchored.id)?.pushStatus, 'failed', 'failed push marks target ship failed');
    assert.ok(leadsOf(failLayout).length <= HARBOR_VILLAGE_HULL_BUDGET);
    assert.ok(failLayout.byShipId.has(oldestUnanchored.id), 'failed repo stays visible instead of folding into overflow');
    assert.equal(failLayout.overflowByShipId.has(oldestUnanchored.id), false);
});

test('stranded null overflow roadstead moorings recover automatically once space frees up', () => {
    const lattice = roadsteadLatticeTiles().map(({ tileX, tileY }) => ({ tileX, tileY }));
    const overflow = roadsteadOverflowTiles(HARBOR_ROADSTEAD_OVERFLOW_MAX_LEVEL);
    // Keep non-overlapping moorings so each occupied ship represents a real berth
    // (overflow grid points that collide with the lattice cannot coexist with it).
    const occupiedMoorings = [...lattice];
    for (const tile of overflow) {
        if (roadsteadMooringUnoccupied(tile, lattice)) occupiedMoorings.push(tile);
    }
    assert.equal(roadsteadMooringTile(occupiedMoorings), null, 'fixture saturates the roadstead completely');
    const ships = new Map();
    occupiedMoorings.forEach((tile, index) => {
        ships.set(`occ-${index}`, {
            id: `occ-${index}`,
            project: '/w/roadstead',
            status: 'anchored',
            isInbound: true,
            prShip: true,
            arrivingKind: 'pr',
            inboundRoadsteadTile: tile,
            eventTime: T + index,
            createdAt: T + index,
        });
    });
    const strandedA = {
        id: 'fetch-stranded-a',
        project: '/w/roadstead',
        status: 'arriving',
        isInbound: true,
        arrivingKind: 'fetch',
        inboundRoadsteadTile: null,
        arrivingStartedAt: NOW - 1000,
        arrivingDuration: 15_000,
        eventTime: T + 10_000,
        createdAt: T + 10_000,
    };
    const strandedB = {
        id: 'pr-stranded-b',
        project: '/w/roadstead',
        status: 'anchored',
        isInbound: true,
        prShip: true,
        arrivingKind: 'pr',
        inboundRoadsteadTile: null,
        arrivingStartedAt: NOW - 20_000,
        arrivingDuration: 15_000,
        eventTime: T + 10_001,
        createdAt: T + 10_001,
    };
    ships.set(strandedA.id, strandedA);
    ships.set(strandedB.id, strandedB);
    const state = { ships, repoAnchorages: new Map(), repoQuays: new Map(), packThresholds: new Map() };

    // While still saturated, both remain null rather than overlapping.
    buildDockLayoutFresh(state);
    assert.equal(strandedA.inboundRoadsteadTile, null, 'stays null while roadstead is completely saturated');
    assert.equal(strandedB.inboundRoadsteadTile, null, 'second stranded cutter stays null while saturated');

    // Free two moorings: subsequent layout pass recovers both stranded cutters cleanly.
    ships.delete('occ-0');
    ships.delete('occ-1');
    const layout = buildDockLayoutFresh(state);
    assert.ok(strandedA.inboundRoadsteadTile && Number.isFinite(strandedA.inboundRoadsteadTile.tileX), 'first stranded cutter recovers a valid mooring');
    assert.ok(strandedB.inboundRoadsteadTile && Number.isFinite(strandedB.inboundRoadsteadTile.tileX), 'second stranded cutter recovers a valid mooring');
    assert.notDeepEqual(strandedA.inboundRoadsteadTile, strandedB.inboundRoadsteadTile, 'recovered cutters take distinct moorings');

    const otherOccupied = [...ships.values()]
        .filter(ship => ship !== strandedA && ship !== strandedB && ship.inboundRoadsteadTile)
        .map(ship => ship.inboundRoadsteadTile);
    const dockedLeads = leadsOf(layout);
    for (const recovered of [strandedA, strandedB]) {
        const tile = recovered.inboundRoadsteadTile;
        assert.equal(roadsteadMooringWaterClear(tile), true, `${recovered.id} mooring is water/buoy/prop clear`);
        assert.equal(harborMooringConnects(tile), true, `${recovered.id} mooring connects to navigable lanes`);
        assert.equal(roadsteadMooringUnoccupied(tile, otherOccupied), true, `${recovered.id} does not overlap existing cutters`);
        assert.equal(roadsteadMooringClearOfHulls(tile, dockedLeads), true, `${recovered.id} keeps clear of docked hulls`);
    }
    assert.equal(
        roadsteadMooringUnoccupied(strandedA.inboundRoadsteadTile, [strandedB.inboundRoadsteadTile]),
        true,
        'recovered cutters do not overlap each other',
    );

    // HarborMotion now draws the recovered cutter instead of suppressing it.
    const motion = new HarborMotion({
        frame: { motionScale: 1, number: 1, lampsLit: false, tideLift: 0, hullTime: NOW },
        getState: () => state,
        getLayout: () => layout,
        noteFarewell: () => {},
        storageTransfers: new Map(),
    });
    assert.ok(motion._shipDrawable(strandedA, NOW), 'recovered fetch cutter renders cleanly');
    assert.ok(motion._shipDrawable(strandedB, NOW), 'recovered PR cutter renders cleanly');
});
