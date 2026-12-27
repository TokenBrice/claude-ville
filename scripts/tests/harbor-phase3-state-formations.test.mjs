import test from 'node:test';
import assert from 'node:assert/strict';

import {
    BOOMERANG_IN_MS,
    BOOMERANG_OUT_MS,
    CANCEL_RETURN_MS,
    MAX_HARBOR_PUBLISHED_COMMITS,
    MAX_HARBOR_PUBLISHED_COMMITS_PER_REPO,
    cloneState,
    departureTimeline,
    harborCommitPublished,
    pullRequestRoadsteadTile,
    recordPublishedCommits,
    reduceHarborTrafficState,
    retireHarborShip,
    returnVoyageTile,
    shipReturnPlan,
    sampleTileRoute,
    shipReturnReachTiles,
    snapshotHarborTrafficState,
} from '../../claudeville/src/presentation/character-mode/HarborState.js';
import {
    COAST_ANCHORAGE_SLOTS,
    HARBOR_BOOMERANG_MIN_REACH_TILES,
    HARBOR_BUOY_OBSTACLES,
    HARBOR_CANCEL_MIN_REACH_TILES,
    HARBOR_CUTTER_BODY_PX,
    HARBOR_CUTTER_FRAME_PX,
    HARBOR_LANE_CLEARANCE,
    HARBOR_MOORING_PAD_PX,
    HARBOR_PIER_HEAD_TILE_X,
    HARBOR_PIER_LINE_MAX_TILE_X,
    HARBOR_PIER_OVERFLOW_WATER,
    HARBOR_ROADSTEAD_BUOY_SEPARATION,
    HARBOR_ROADSTEAD_PROP_CLEARANCE,
    HARBOR_ROADSTEAD_PROP_OBSTACLES,
    HARBOR_SEA_EXITS,
    HARBOR_SQUAD_ANCHORAGES,
    buildDockLayoutFresh,
    composeWaterPath,
    composeWaterRouteTiles,
    departureCorridorId,
    cutterBodyBox,
    cutterFrameBox,
    harborHullClearance,
    harborMooringConnects,
    harborReturnPlan,
    harborReturnReach,
    harborShipTier,
    harborWaterField,
    hullClearsPiers,
    hullScreenBox,
    padMooringBox,
    roadsteadLatticeTiles,
    roadsteadMooringTile,
    routeLengthTiles,
    routeSeaLength,
} from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';

// Phase 3 Wave 3A-1 — state hardening (3.1) and occupancy-aware formations
// (3.2): frozen launched packs and late joiners, pre-cast-off hull-class
// continuity, clearance-verified return reach, the landed-SHA publication
// history, real-cutter roadstead moorings and the pier line cap.

const T = Date.parse('2026-12-01T10:00:00Z');
const S = 1000;
const sha = (n, fill = 'c') => String(n).padStart(40, fill);
const commit = (project, id, n, at, branch = 'main') => ({
    id, type: 'commit', project, branch, targetRef: branch, sha: sha(n), label: `commit ${id} subject`,
    timestamp: at, success: true, status: 'success',
});
const push = (project, id, at, extra = {}) => ({
    id, type: 'push', project, branch: 'main', targetRef: 'main', timestamp: at, completedAt: at,
    success: true, status: 'success', exitCode: 0, ...extra,
});
const overlap = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
const field = harborWaterField();
const CUTTER_CLEARANCE = harborHullClearance({ isInbound: true, prShip: true });

// The tier a docked hull wears at the dock, as the renderer sizes it.
function dockTier(state, layout, id) {
    const meta = layout.byShipId.get(id);
    const pack = layout.visualPackByShipId.get(id);
    return harborShipTier({
        ...state.ships.get(id),
        status: 'docked',
        repoDockIndex: meta.repoDockIndex,
        repoDockCount: meta.repoDockCount,
        repoTotalDockCount: meta.repoTotalDockCount,
        repoDockVisibleCount: pack?.visibleCount ?? meta.repoDockVisibleCount,
        squadShipCount: pack?.visibleCount ?? meta.squadShipCount,
        visualPackSize: pack?.visualPackSize ?? 1,
    }).key;
}

// ─── 3.1 Batch extension without replanning ──────────────────────────────────

test('3.1: a launched pack is frozen when late cargo joins its push batch', () => {
    const R = '/w/late-cargo';
    const first = [commit(R, 'a', 1, T - 60 * S), commit(R, 'b', 2, T - 50 * S),
        push(R, 'p1', T, { landedShas: [sha(1), sha(2), sha(3)] })];
    const s1 = reduceHarborTrafficState(null, first, { now: T + S });
    const frozen = ['a', 'b'].map(id => ({ ...s1.ships.get(id) }));
    for (const ship of frozen) {
        assert.equal(ship.status, 'departing');
        assert.ok(ship.departMsOverride > 0 && Number.isFinite(ship.departStartedAt));
        assert.equal(ship.lateJoin, false);
    }
    const batch1 = { ...s1.batches.get('push-batch:p1') };

    // The third landed commit reaches the wire late: same push, same batch.
    const lateAt = T + 12 * S;
    const s2 = reduceHarborTrafficState(s1, [...first, commit(R, 'c', 3, T - 40 * S)], { now: lateAt });
    for (const before of frozen) {
        const after = s2.ships.get(before.id);
        for (const key of ['status', 'departStartedAt', 'departMsOverride', 'departExitId', 'departRouteLength', 'departTierKey',
            'departCargoCount', 'visualPackLeadId', 'visualPackSize', 'castOffStartedAt', 'retireAt', 'visualEndAt',
            'departSquadIndex', 'innerDurationMs', 'offshoreDurationMs']) {
            assert.deepEqual(after[key], before[key], `${before.id}.${key} replanned by late cargo`);
        }
        assert.deepEqual(after.departFromTile, before.departFromTile);
        assert.deepEqual(after.sortieFrom, before.sortieFrom);
        assert.equal(after.lateJoin, false, `${before.id} never regroups as a late joiner`);
    }
    const late = s2.ships.get('c');
    assert.equal(late.status, 'departing');
    assert.equal(late.lateJoin, true);
    assert.equal(late.departBatchStartedAt, batch1.startedAt);
    // Scheduled from max(now, next free slot): never in the past, so it
    // casts off from its slip (no teleport along its route) ...
    const lastFrozen = Math.max(...frozen.map(ship => ship.departStartedAt));
    assert.ok(late.departStartedAt >= lateAt, 'a late joiner never starts in the past');
    assert.ok(late.departStartedAt > lastFrozen, 'and casts off after every launched pack');
    const timeline = departureTimeline(late);
    assert.ok(timeline.castOffEndAt > lateAt, 'still holding at its slip when it joins');
    // ... and never faster than the convoy already at sea.
    const batch2 = s2.batches.get('push-batch:p1');
    assert.equal(batch2.startedAt, batch1.startedAt, 'the batch keeps its first cast-off');
    assert.equal(batch2.convoySpeed, batch1.convoySpeed);
    assert.equal(batch2.lateJoinCount, 1);
    assert.ok(batch2.lastArrivalAt >= batch1.lastArrivalAt, 'the batch end only extends');
    assert.equal(batch2.lastArrivalAt, late.visualEndAt);
    assert.equal(batch2.cargoCount, 3);

    // A replayed report with nothing new changes nothing.
    const s3 = reduceHarborTrafficState(s2, [...first, commit(R, 'c', 3, T - 40 * S)], { now: lateAt + 2 * S });
    assert.equal(s3.ships.get('c').departStartedAt, late.departStartedAt);
    assert.equal(s3.batches.get('push-batch:p1').lateJoinCount, 1);
});

test('3.1: a late joiner behind a slot still ahead waits for the next free cast-off slot', () => {
    const R = '/w/late-slot';
    const commits = Array.from({ length: 4 }, (_, k) => commit(R, `s${k}`, 10 + k, T - (60 - k) * S));
    const landed = [...commits.map(c => c.sha), sha(20)];
    const first = [...commits, push(R, 'p-slot', T, { landedShas: landed })];
    const s1 = reduceHarborTrafficState(null, first, { now: T + S });
    const lastSlot = Math.max(...commits.map(c => s1.ships.get(c.id).departStartedAt));
    // Joins before the last launched pack has even cast off.
    const s2 = reduceHarborTrafficState(s1, [...first, commit(R, 'late', 20, T - 30 * S)], { now: T + 2 * S });
    const late = s2.ships.get('late');
    assert.ok(lastSlot > T + 2 * S, 'the last launched slot still lies ahead');
    assert.ok(late.departStartedAt > lastSlot, 'the late joiner takes the slot after it');
    assert.ok(late.departStartedAt - lastSlot < 10 * S, 'one cast-off spacing on, not a full voyage');
});

test('3.1: a settled non-success push stays settled under late cargo, and a status correction replays it', () => {
    const R = '/w/settled';
    const events = [commit(R, 'r1', 30, T - 20 * S), push(R, 'p-rej', T, { success: false, status: 'rejected', exitCode: 1, stderr: '! [rejected] main -> main (non-fast-forward)' })];
    let state = reduceHarborTrafficState(null, events, { now: T + S });
    assert.equal(state.ships.get('r1').status, 'rejecting');
    for (const at of [40, 80]) state = reduceHarborTrafficState(state, [], { now: T + at * S });
    const settledAt = state.pushEvents.get('p-rej')?.settledAt;
    assert.ok(settledAt, 'the rejected push settled');
    events.push(commit(R, 'r2', 31, T - 10 * S));
    state = reduceHarborTrafficState(state, events, { now: T + 90 * S });
    assert.equal(state.ships.get('r1').status, 'docked', 'no second boomerang');
    assert.equal(state.ships.get('r2').pushStatus ?? null, null, 'late cargo is not swept into a settled push');
    assert.equal(state.pushEvents.get('p-rej').settledAt, settledAt, 'settledAt preserved');
    events[1] = push(R, 'p-rej', T);
    state = reduceHarborTrafficState(state, events, { now: T + 100 * S });
    assert.equal(state.ships.get('r1').status, 'departing', 'a genuine status correction replays');
});

// ─── 3.1 Pre-cast-off hull-class continuity ──────────────────────────────────

test('3.1: two 2-commit branches pushed together keep their dock cutters at cast-off', () => {
    const R = '/w/two-branches';
    const commits = [
        commit(R, 'a1', 41, T - 90 * S, 'feat-a'), commit(R, 'a2', 42, T - 80 * S, 'feat-a'),
        commit(R, 'b1', 43, T - 70 * S, 'feat-b'), commit(R, 'b2', 44, T - 60 * S, 'feat-b'),
    ];
    const docked = reduceHarborTrafficState(null, commits, { now: T - S });
    const layout = buildDockLayoutFresh(docked);
    const atDock = Object.fromEntries(commits.map(c => [c.id, dockTier(docked, layout, c.id)]));
    assert.deepEqual(atDock, { a1: 'cutter', a2: 'skiff', b1: 'cutter', b2: 'skiff' });
    const both = push(R, 'p-two', T, {
        branch: 'feat-a', targetRef: 'feat-a',
        refs: [
            { src: 'refs/heads/feat-a', dst: 'refs/heads/feat-a', status: 'ok' },
            { src: 'refs/heads/feat-b', dst: 'refs/heads/feat-b', status: 'ok' },
        ],
    });
    const state = reduceHarborTrafficState(docked, [...commits, both], { now: T + S });
    for (const c of commits) {
        const ship = state.ships.get(c.id);
        assert.equal(ship.status, 'departing', `${c.id} sails`);
        assert.equal(ship.departTierKey, atDock[c.id], `${c.id} keeps its dock tier`);
        assert.equal(harborShipTier(ship).key, atDock[c.id], `${c.id} draws, sails and spaces as its dock tier`);
        assert.equal(ship.departCargoCount, 1);
    }
    // The whole-push index would have sized b1 (index 2) as a skiff and a1 as
    // a 4-commit brigantine; the frozen tier and the lane-local index do not.
    assert.equal(state.ships.get('b1').departSquadIndex, 2);
    assert.equal(state.ships.get('b1').departLaneIndex, 0);
    assert.equal(harborShipTier({ ...state.ships.get('a1'), departTierKey: null }).key, 'cutter');
    assert.equal(harborShipTier({ ...state.ships.get('b1'), departTierKey: null }).key, 'cutter');
});

function stackFleet(R, count) {
    return Array.from({ length: count }, (_, k) => commit(R, `${R.split('/').pop()}-${k}`, 100 + k, T - (100 - k) * S, 'main'));
}

test('3.1: a partial-stack push where the dock lead stays moored sails only the landed SHAs', () => {
    const R = '/w/partial-tail';
    const commits = stackFleet(R, 6);
    const docked = reduceHarborTrafficState(null, commits, { now: T - S });
    const layout = buildDockLayoutFresh(docked);
    const leadId = commits[0].id;
    assert.equal(layout.visualPackByShipId.get(leadId)?.visualPackSize, 6, 'six commits moor as one stack');
    // Only the 2nd..4th commits land: the stack's lead stays moored.
    const landed = commits.slice(1, 4).map(c => c.sha);
    const state = reduceHarborTrafficState(docked, [...commits, push(R, 'p-tail', T, { landedShas: landed })], { now: T + S });
    const sailing = commits.slice(1, 4).map(c => state.ships.get(c.id));
    const staying = [commits[0], ...commits.slice(4)].map(c => state.ships.get(c.id));
    for (const ship of sailing) assert.equal(ship.status, 'departing');
    for (const ship of staying) assert.equal(ship.status, 'docked', `${ship.id} stays moored`);
    const lead = sailing.find(ship => ship.visualPackLeadId === ship.id);
    assert.ok(lead, 'the departing members sail behind one lead');
    assert.equal(lead.id, commits[1].id);
    assert.equal(lead.departCargoCount, 3, 'its badge carries the exact departing count');
    assert.equal(lead.departPartialPack, true);
    const tier = harborShipTier(lead);
    assert.equal(tier.stack, true);
    assert.equal(tier.packSize, 3);
    for (const ship of sailing) assert.equal(ship.departTierKey, lead.departTierKey);
    // The members left behind re-form as a fresh docked formation.
    const after = buildDockLayoutFresh(state);
    for (const ship of staying) assert.ok(after.byShipId.has(ship.id));
    for (const ship of sailing) assert.ok(!after.byShipId.has(ship.id));
    const leads = [...after.byShipId.values()].filter(meta => meta.visualLeadId === meta.id);
    assert.equal(leads.length, 3, 'three commits under the titan threshold moor one hull each');
    for (let i = 0; i < leads.length; i++) {
        for (let j = i + 1; j < leads.length; j++) {
            assert.ok(!overlap(hullScreenBox(leads[i], leads[i]), hullScreenBox(leads[j], leads[j])), 'the re-formed fleet never overlaps');
        }
    }
});

test('3.1: a partial-stack push where the dock lead departs leaves the rest to re-form', () => {
    const R = '/w/partial-head';
    const commits = stackFleet(R, 7);
    const docked = reduceHarborTrafficState(null, commits, { now: T - S });
    const before = buildDockLayoutFresh(docked);
    const fullTier = dockTier(docked, before, commits[0].id);
    const landed = commits.slice(0, 2).map(c => c.sha);
    const state = reduceHarborTrafficState(docked, [...commits, push(R, 'p-head', T, { landedShas: landed })], { now: T + S });
    const lead = state.ships.get(commits[0].id);
    assert.equal(lead.status, 'departing');
    assert.equal(lead.visualPackLeadId, lead.id);
    assert.equal(lead.departCargoCount, 2);
    assert.equal(harborShipTier(lead).packSize, 2);
    assert.ok(harborShipTier(lead).stack);
    assert.ok(fullTier.startsWith('stack'));
    const after = buildDockLayoutFresh(state);
    const remaining = commits.slice(2).map(c => c.id);
    for (const id of remaining) assert.equal(state.ships.get(id).status, 'docked');
    const packs = new Set(remaining.map(id => after.byShipId.get(id).visualLeadId));
    assert.equal(packs.size, 1, 'the five left behind re-form as one fresh stack');
    assert.equal(after.visualPackByShipId.get([...packs][0]).visualPackSize, 5);
});

test('3.1: a whole docked stack keeps its exact dock tier and count at cast-off', () => {
    const R = '/w/whole-stack';
    const commits = stackFleet(R, 12);
    const docked = reduceHarborTrafficState(null, commits, { now: T - S });
    const layout = buildDockLayoutFresh(docked);
    const tier = dockTier(docked, layout, commits[0].id);
    const state = reduceHarborTrafficState(docked, [...commits, push(R, 'p-whole', T)], { now: T + S });
    const lead = state.ships.get(commits[0].id);
    assert.equal(lead.departTierKey, tier);
    assert.equal(harborShipTier(lead).key, tier);
    assert.equal(harborShipTier(lead).packSize, 12);
    assert.equal(lead.departCargoCount, 12);
    assert.equal(lead.departPartialPack, false);
});

// ─── 3.1 Clearance-verified return reach ─────────────────────────────────────

const SOUTH_ROADSTEAD = HARBOR_SQUAD_ANCHORAGES.find(anchorage => anchorage.name === 'South Roadstead');

function assertRouteClear(route, from, to, required, label) {
    for (let d = from; d <= to; d += 0.1) {
        const p = sampleTileRoute(route, d);
        assert.ok(field.clearance(p.tileX, p.tileY) >= required - 1e-6, `${label}: ${d.toFixed(1)} t is only ${field.clearance(p.tileX, p.tileY).toFixed(2)} from land`);
    }
}

test('3.1: a South Roadstead rejection stands out >= 3.5 t (cancel >= 2.0 t) along verified water', () => {
    const slip = { tileX: SOUTH_ROADSTEAD.tileX, tileY: SOUTH_ROADSTEAD.tileY };
    for (const exit of HARBOR_SEA_EXITS) {
        const ship = { id: `south-${exit}`, status: 'rejecting', departFromTile: slip, departExitId: exit, repoDockCount: 2, repoDockIndex: 0 };
        const route = composeWaterRouteTiles(slip, ship);
        const length = routeLengthTiles(route);
        const old = Math.min(routeSeaLength(route) * 0.5, 6);
        const rejected = harborReturnReach(route, { rejecting: true, ship });
        const cancelled = harborReturnReach(route, { rejecting: false, ship });
        assert.ok(rejected.verified && cancelled.verified, `${exit}: verified`);
        assert.ok(rejected.reachTiles >= Math.min(HARBOR_BOOMERANG_MIN_REACH_TILES, length) - 1e-9,
            `${exit}: rejection reach ${rejected.reachTiles} (the old map-edge fraction gave ${old.toFixed(2)})`);
        assert.ok(cancelled.reachTiles >= Math.min(HARBOR_CANCEL_MIN_REACH_TILES, length) - 1e-9, `${exit}: cancel reach ${cancelled.reachTiles}`);
        assert.ok(rejected.reachTiles <= length && cancelled.reachTiles <= length, 'never past the route');
        // Both legs hold the hull's (lane-capped) clearance.
        const required = Math.min(harborHullClearance(ship), HARBOR_LANE_CLEARANCE);
        for (const [label, reach] of [['rejected', rejected.reachTiles], ['cancelled', cancelled.reachTiles]]) {
            assertRouteClear(route, 0.6, reach, required, `${exit} ${label} outbound`);
            const back = composeWaterPath(sampleTileRoute(route, reach), slip);
            assertRouteClear(back, 0.6, routeLengthTiles(back) - 0.6, required, `${exit} ${label} return`);
        }
        // The persisted value is the one the shared helper reads back.
        assert.equal(shipReturnReachTiles({ ...ship, boomerangReachTiles: rejected.reachTiles }, { rejecting: true }), rejected.reachTiles);
        assert.equal(shipReturnReachTiles(ship, { rejecting: true }), rejected.reachTiles);
        assert.equal(shipReturnReachTiles({ ...ship, status: 'cancelling' }, { rejecting: false }), cancelled.reachTiles);
    }
    // The bug case: the south-east corridor leaves the map almost at once.
    const se = composeWaterRouteTiles(slip, { departExitId: 'open-sea.se' });
    assert.ok(Math.min(routeSeaLength(se) * 0.5, 6) < 0.3, 'the old reach was a sub-0.3 t hop here');
});

test('3.1: the reducer persists the verified reach and the return voyage sails to it', () => {
    const R = '/w/reach';
    const events = [commit(R, 'rr', 51, T - 30 * S), push(R, 'p-rr', T, { success: false, status: 'rejected', exitCode: 1, stderr: '! [rejected] main -> main (non-fast-forward)' })];
    const state = reduceHarborTrafficState(null, events, { now: T });
    const ship = state.ships.get('rr');
    assert.equal(ship.status, 'rejecting');
    assert.ok(ship.boomerangReachTiles >= HARBOR_BOOMERANG_MIN_REACH_TILES, `persisted reach ${ship.boomerangReachTiles}`);
    const apex = returnVoyageTile(ship, ship.boomerangStartedAt + BOOMERANG_OUT_MS - 1);
    const route = composeWaterRouteTiles(ship.departFromTile, ship);
    const expected = sampleTileRoute(route, ship.boomerangReachTiles);
    assert.ok(Math.hypot(apex.tileX - expected.tileX, apex.tileY - expected.tileY) < 0.05, 'out to the persisted apex');
    // Home again, the reach is cleared with the voyage.
    const home = reduceHarborTrafficState(state, [], { now: ship.boomerangStartedAt + BOOMERANG_OUT_MS + BOOMERANG_IN_MS + S });
    assert.equal(home.ships.get('rr').status, 'docked');
    assert.equal(home.ships.get('rr').boomerangReachTiles, null);
    assert.equal(home.ships.get('rr').departTierKey, null);

    const C = '/w/reach-cancel';
    const cancelled = reduceHarborTrafficState(null, [commit(C, 'cc', 52, T - 30 * S), push(C, 'p-cc', T, { success: false, status: 'cancelled', exitCode: 1 })], { now: T });
    const cship = cancelled.ships.get('cc');
    assert.equal(cship.status, 'cancelling');
    assert.ok(cship.cancelReachTiles >= HARBOR_CANCEL_MIN_REACH_TILES, `persisted cancel reach ${cship.cancelReachTiles}`);
    const capex = returnVoyageTile(cship, cship.cancelReturnStartedAt + CANCEL_RETURN_MS / 2 - 1);
    const cexpected = sampleTileRoute(composeWaterRouteTiles(cship.departFromTile, cship), cship.cancelReachTiles);
    assert.ok(Math.hypot(capex.tileX - cexpected.tileX, capex.tileY - cexpected.tileY) < 0.05);
});

// ─── 3.1 Landed-SHA publication history ──────────────────────────────────────

test('3.1: published commit SHAs and ids survive reduced motion, retirement and eviction', () => {
    const R = '/w/published';
    const events = [commit(R, 'pub-1', 61, T - 30 * S), commit(R, 'pub-2', 62, T - 20 * S), push(R, 'p-pub', T)];
    let state = reduceHarborTrafficState(null, events, { now: T + S, motionScale: 0 });
    for (const id of ['pub-1', 'pub-2']) {
        assert.ok(state.publishedCommitIds.get(R).has(id), `${id} recorded under reduced motion`);
        assert.ok(harborCommitPublished(state, { id, project: R }));
    }
    assert.ok(state.publishedCommitShas.get(R).has(sha(61)));
    assert.ok(harborCommitPublished(state, { id: 'other', project: R, sha: sha(62).slice(0, 7) }), 'a short sha matches');
    assert.equal(state.publishedCommitShas.get(R).get(sha(61)).pushEventId, 'p-pub');

    // An unpushed commit that is scuttled leaves a tombstone, never a
    // publication.
    state = reduceHarborTrafficState(state, [...events, commit(R, 'lost', 63, T + 2 * S)], { now: T + 3 * S, motionScale: 0 });
    const lost = state.ships.get('lost');
    assert.equal(lost.status, 'docked');
    retireHarborShip(state, 'lost', lost, T + 4 * S);
    assert.ok(state.eventTombstones.has('lost'), 'the scuttled commit is tombstoned');
    assert.equal(harborCommitPublished(state, { id: 'lost', project: R, sha: sha(63) }), false, 'a tombstone is not a publication');
    assert.equal(state.publishedCommitIds.get(R).has('lost'), false);

    // Retired, evicted and cloned: the history persists on its own.
    state = reduceHarborTrafficState(state, [], { now: T + 10 * 60 * S });
    assert.equal(state.ships.has('pub-1'), false, 'the hull retired');
    for (const [id, ship] of [...state.ships]) retireHarborShip(state, id, ship, T + 10 * 60 * S);
    const cloned = cloneState(state);
    assert.ok(harborCommitPublished(cloned, { id: 'pub-1', project: R }));
    assert.ok(harborCommitPublished(cloned, { sha: sha(62), project: R }));
    const snapshot = snapshotHarborTrafficState(cloned);
    assert.ok(snapshot.publishedCommitShas.includes(sha(61)));
    assert.ok(snapshot.publishedCommitIds.includes('pub-2'));
    assert.deepEqual(snapshot.publishedCommitShasByRepo[R].sort(), [sha(61), sha(62)].sort());
    // A plain serialized copy (entries objects) clones back too.
    const revived = cloneState({
        ...cloned,
        publishedCommitShas: Object.fromEntries([...cloned.publishedCommitShas].map(([repo, keys]) => [repo, Object.fromEntries(keys)])),
        publishedCommitIds: { [R]: [...cloned.publishedCommitIds.get(R).keys()] },
    });
    assert.ok(harborCommitPublished(revived, { id: 'pub-2', project: R }));
    assert.ok(harborCommitPublished(revived, { sha: sha(61), project: R }));
    // A legacy flat history (sha → record naming its repo) is re-scoped.
    const legacy = cloneState({ publishedCommitShas: new Map([[sha(64), { project: R, pushEventId: 'old', publishedAt: T }]]) });
    assert.ok(harborCommitPublished(legacy, { sha: sha(64), project: R }));
    assert.equal(harborCommitPublished(legacy, { sha: sha(64), project: '/w/elsewhere' }), false);
    // Guarded for a state stub without the history.
    assert.equal(harborCommitPublished({}, { id: 'pub-1', project: R, sha: sha(61) }), false);
});

test('3.1: the publication history is bounded per repo and in total, oldest first out', () => {
    const state = cloneState(null);
    const count = MAX_HARBOR_PUBLISHED_COMMITS_PER_REPO + 40;
    const ships = Array.from({ length: count }, (_, k) => ({ id: `bound-${k}`, project: '/w/bound', branch: 'main', shas: [sha(100000 + k, 'e')] }));
    recordPublishedCommits(state, { id: 'p-bound', project: '/w/bound', timestamp: T, completedAt: T }, ships, { landed: [] }, T);
    const ids = state.publishedCommitIds.get('/w/bound');
    assert.equal(ids.size, MAX_HARBOR_PUBLISHED_COMMITS_PER_REPO);
    assert.equal(state.publishedCommitShas.get('/w/bound').size, MAX_HARBOR_PUBLISHED_COMMITS_PER_REPO);
    assert.equal(ids.has('bound-0'), false);
    assert.ok(ids.has(`bound-${count - 1}`));
    assert.equal(cloneState(state).publishedCommitIds.get('/w/bound').size, MAX_HARBOR_PUBLISHED_COMMITS_PER_REPO);
    // A second and third full repo: the total stays bounded, the oldest
    // repo's oldest entries leaving first.
    for (const repo of ['/w/bound-2', '/w/bound-3']) {
        const more = Array.from({ length: MAX_HARBOR_PUBLISHED_COMMITS_PER_REPO }, (_, k) => ({ id: `${repo}-${k}`, project: repo, branch: 'main', shas: [] }));
        recordPublishedCommits(state, { id: `p-${repo}`, project: repo, timestamp: T, completedAt: T }, more, { landed: [] }, T);
    }
    const total = [...state.publishedCommitIds.values()].reduce((sum, keys) => sum + keys.size, 0);
    assert.equal(total, MAX_HARBOR_PUBLISHED_COMMITS);
    assert.equal(state.publishedCommitIds.has('/w/bound'), false, 'the oldest repo left first');
    assert.equal(state.publishedCommitIds.get('/w/bound-3').size, MAX_HARBOR_PUBLISHED_COMMITS_PER_REPO);
});

// ─── 3.2 Occupancy-aware roadstead moorings ──────────────────────────────────

function allocate(count, preset = []) {
    const ships = new Map(preset.map((tile, i) => [`preset-${i}`, { id: `preset-${i}`, prShip: true, arrivingKind: 'pr', status: 'anchored', inboundRoadsteadTile: tile }]));
    const tiles = [];
    for (let i = 0; i < count; i++) {
        const tile = pullRequestRoadsteadTile({ ships }, T);
        tiles.push(tile);
        ships.set(`moor-${i}`, { id: `moor-${i}`, prShip: true, arrivingKind: 'pr', status: 'anchored', inboundRoadsteadTile: tile });
    }
    return tiles;
}

function assertMooring(tile, label) {
    assert.ok(field.clearance(tile.tileX, tile.tileY) >= CUTTER_CLEARANCE - 1e-6, `${label} is not open water`);
    for (const buoy of HARBOR_BUOY_OBSTACLES) {
        assert.ok(Math.hypot(tile.tileX - buoy.tileX, tile.tileY - buoy.tileY) >= HARBOR_ROADSTEAD_BUOY_SEPARATION - 1e-9,
            `${label} within 1.25 t of the buoy at (${buoy.tileX}, ${buoy.tileY})`);
    }
    for (const prop of HARBOR_ROADSTEAD_PROP_OBSTACLES) {
        const dx = Math.max(prop.x0 - tile.tileX, 0, tile.tileX - prop.x1);
        const dy = Math.max(prop.y0 - tile.tileY, 0, tile.tileY - prop.y1);
        assert.ok(Math.hypot(dx, dy) >= HARBOR_ROADSTEAD_PROP_CLEARANCE, `${label} on ${prop.id}`);
    }
}

test('3.2: the cutter geometry helpers are the real 42 x 49 frame and 42 x 17 body', () => {
    const world = { x: 100, y: 200 };
    const frame = cutterFrameBox(world);
    const body = cutterBodyBox(world);
    assert.equal(HARBOR_CUTTER_FRAME_PX.width, 42);
    assert.equal(HARBOR_CUTTER_FRAME_PX.height, 49);
    assert.deepEqual(frame, { x0: 79, x1: 122, y0: 155, y1: 204 });
    assert.equal(body.x1 - body.x0, HARBOR_CUTTER_BODY_PX.width);
    assert.equal(body.y0, world.y - HARBOR_CUTTER_BODY_PX.height);
    assert.equal(HARBOR_ROADSTEAD_BUOY_SEPARATION, 1.25);
});

test('3.2: North, East and South Roadstead rows never overlap a neighbouring cutter', () => {
    const north = HARBOR_SQUAD_ANCHORAGES.find(a => a.name === 'North Roadstead');
    assert.equal(north.rowDx, 1.65, 'North Roadstead widened from 0.86 (1.45), then for anchor swing');
    const lattice = roadsteadLatticeTiles();
    assert.equal(lattice.length, 12);
    for (const name of ['North Roadstead', 'East Roadstead', 'South Roadstead']) {
        assert.equal(lattice.filter(slot => slot.anchorageName === name).length, 3, `${name} holds three rows`);
    }
    for (let i = 0; i < lattice.length; i++) {
        assertMooring(lattice[i], `${lattice[i].anchorageName} row ${lattice[i].row}`);
        assert.ok(harborMooringConnects(lattice[i], CUTTER_CLEARANCE), `${lattice[i].anchorageName} row ${lattice[i].row} joins the lanes`);
        for (let j = i + 1; j < lattice.length; j++) {
            const a = tileToWorld(lattice[i].tileX, lattice[i].tileY);
            const b = tileToWorld(lattice[j].tileX, lattice[j].tileY);
            const label = `${lattice[i].anchorageName} ${lattice[i].row} / ${lattice[j].anchorageName} ${lattice[j].row}`;
            assert.ok(!overlap(cutterFrameBox(a), cutterFrameBox(b)), `${label}: 42 x 49 frames overlap`);
            assert.ok(!overlap(cutterBodyBox(a), cutterBodyBox(b)), `${label}: 42 x 17 bodies overlap`);
        }
    }
});

test('3.2: twelve designed slots then overflow, every mooring clear of every occupied cutter', () => {
    const tiles = allocate(60);
    const lattice = roadsteadLatticeTiles();
    for (let i = 0; i < 12; i++) {
        assert.deepEqual(tiles[i], { tileX: lattice[i].tileX, tileY: lattice[i].tileY }, `slot ${i} is the designed lattice`);
    }
    for (let i = 0; i < tiles.length; i++) {
        assertMooring(tiles[i], `mooring ${i}`);
        for (let j = i + 1; j < tiles.length; j++) {
            const a = tileToWorld(tiles[i].tileX, tiles[i].tileY);
            const b = tileToWorld(tiles[j].tileX, tiles[j].tileY);
            assert.ok(!overlap(cutterFrameBox(a), cutterFrameBox(b)), `moorings ${i} and ${j}: frames overlap`);
            assert.ok(!overlap(cutterBodyBox(a), cutterBodyBox(b)), `moorings ${i} and ${j}: bodies overlap`);
        }
    }
    for (const tile of tiles.slice(12)) assert.ok(tile.tileX >= 38, 'overflow water lies out past the harbor mouth');
});

test('3.2: a held mooring off the lattice (an older state) blocks every slot its cutter frame touches', () => {
    const lattice = roadsteadLatticeTiles();
    // A hull moored by an older lattice half a frame off North row 0.
    const legacy = { tileX: lattice[0].tileX + 0.3, tileY: lattice[0].tileY - 0.3 };
    const next = roadsteadMooringTile([legacy]);
    assert.notDeepEqual(next, { tileX: lattice[0].tileX, tileY: lattice[0].tileY }, 'the overlapped slot is skipped');
    assert.deepEqual(next, { tileX: lattice[1].tileX, tileY: lattice[1].tileY });
    const tiles = allocate(14, [legacy]);
    for (const tile of tiles) {
        assert.ok(!overlap(cutterFrameBox(tileToWorld(tile.tileX, tile.tileY)), cutterFrameBox(tileToWorld(legacy.tileX, legacy.tileY))));
    }
});

// ─── 3.2 Pier cap, branch slots and flagship ordering ────────────────────────

function pierLayout(branches, perBranch, project = '/w/pier-branches') {
    const events = [];
    let n = 0;
    branches.forEach((branch, b) => {
        for (let c = 0; c < perBranch[b]; c++) {
            n += 1;
            events.push(commit(project, `${branch}-${c}`, 300 + n, T - (200 - n) * S, branch));
        }
    });
    const state = reduceHarborTrafficState(null, events, { now: T });
    return { state, layout: buildDockLayoutFresh(state), events };
}

test('3.2: multi-branch pier squads queue down the row vector, capped at x 40.5, excess to overflow water', () => {
    const branches = ['main', 'feat/a', 'feat/b', 'feat/c', 'feat/d'];
    const { layout } = pierLayout(branches, [3, 3, 3, 3, 3]);
    const squads = layout.squads.filter(squad => /Pier Berth$/.test(squad.anchor.name));
    assert.equal(squads.length, branches.length, 'every branch squad holds the pier berth');
    const slot = COAST_ANCHORAGE_SLOTS.find(item => item.name === squads[0].anchor.name);
    assert.equal(slot.columnDx, 0);
    assert.equal(slot.columnDy, 0);
    // Sequential allocation along the row vector: no two squads share an
    // initial anchor (the zero column vector once collapsed them all).
    const starts = squads.map(squad => squad.anchor.tileX);
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i] > starts[i - 1] + 1, `squad ${i} starts after squad ${i - 1}`);
    for (const squad of squads) assert.ok(Math.abs(squad.anchor.tileY - slot.tileY) < 1e-9, 'on the berth line');
    const leads = [...layout.byShipId.values()].filter(meta => meta.visualLeadId === meta.id);
    const onPier = leads.filter(meta => /Pier Berth$/.test(meta.anchorageName));
    const overflow = leads.filter(meta => meta.pierOverflow);
    assert.ok(onPier.length >= 4, `${onPier.length} hulls on the pier line`);
    assert.ok(overflow.length >= 1, 'the line overflows');
    assert.equal(onPier.length + overflow.length, leads.length);
    for (const meta of onPier) {
        assert.ok(meta.tileX <= HARBOR_PIER_LINE_MAX_TILE_X + 1e-9, `${meta.id} berths at x ${meta.tileX.toFixed(2)}`);
        assert.ok(meta.tileX <= HARBOR_PIER_HEAD_TILE_X + 4.5 + 1e-9);
        assert.ok(Math.abs(meta.tileY - slot.tileY) < 0.3, `${meta.id} keeps to its line`);
    }
    for (const meta of overflow) {
        const water = HARBOR_PIER_OVERFLOW_WATER.find(item => item.name === meta.anchorageName);
        assert.ok(water, `${meta.id} moors in designated overflow water`);
        assert.equal(meta.pierAnchorageName, slot.name);
        assert.ok(Math.hypot(meta.tileX - water.tileX, meta.tileY - water.tileY) <= 5);
        assert.ok(field.clearance(meta.tileX, meta.tileY) >= meta.clearance - 1e-6);
    }
    for (const meta of leads) assert.ok(hullClearsPiers(meta, meta), `${meta.id} overlaps a pier`);
    for (let i = 0; i < leads.length; i++) {
        for (let j = i + 1; j < leads.length; j++) {
            assert.ok(!overlap(hullScreenBox(leads[i], leads[i]), hullScreenBox(leads[j], leads[j])), `${leads[i].id} and ${leads[j].id} overlap`);
        }
    }
});

test('3.2: a pier flagship outside the heads keeps clean berths, and cast-off goes nearest open water first', () => {
    const { state: docked, layout, events } = pierLayout(['main'], [3], '/w/pier-flagship');
    const metas = ['main-0', 'main-1', 'main-2'].map(id => layout.byShipId.get(id));
    const [flagship, ...followers] = metas;
    assert.equal(flagship.squadFlagship, true);
    for (const meta of followers) assert.equal(meta.squadFlagship, false);
    assert.equal(dockTier(docked, layout, 'main-0'), 'sloop');
    // The sloop fails the inner channel and moors just past the pier head,
    // while a smaller skiff fits inside: flagship identity is not the
    // innermost berth.
    assert.ok(flagship.tileX > HARBOR_PIER_HEAD_TILE_X, `the flagship moors outside the heads at ${flagship.tileX.toFixed(2)}`);
    assert.ok(followers.some(meta => meta.tileX < HARBOR_PIER_HEAD_TILE_X), 'a follower berths inside the channel');
    for (let i = 0; i < metas.length; i++) {
        for (let j = i + 1; j < metas.length; j++) assert.ok(!overlap(hullScreenBox(metas[i], metas[i]), hullScreenBox(metas[j], metas[j])));
    }
    const state = reduceHarborTrafficState(docked, [...events, push('/w/pier-flagship', 'p-flag', T + S)], { now: T + 2 * S });
    const ships = ['main-0', 'main-1', 'main-2'].map(id => state.ships.get(id));
    const byCastOff = [...ships].sort((a, b) => a.departStartedAt - b.departStartedAt);
    const byOpenWater = [...ships].sort((a, b) => a.departRouteLength - b.departRouteLength);
    assert.deepEqual(byCastOff.map(ship => ship.id), byOpenWater.map(ship => ship.id), 'nearest open water casts off first');
    assert.notEqual(byCastOff[0].id, 'main-0', 'the flagship does not lead the cast-off by identity');
    assert.equal(byCastOff[byCastOff.length - 1].id, followers.find(meta => meta.tileX < HARBOR_PIER_HEAD_TILE_X).id,
        'the innermost hull casts off last');
    assert.equal(state.ships.get('main-0').departTierKey, 'sloop', 'the flagship sails as its dock tier');
});

// ─── Phase 3 review fixes ────────────────────────────────────────────────────

const MIDDLE_PIER_SLIP = Object.freeze({ tileX: 34.5128, tileY: 19.85 });

function assertReturnLegsClear(plan, ship, label) {
    const route = composeWaterRouteTiles(plan.fromTile, { ...ship, status: ship.status || 'rejecting', boomerangExitId: plan.exitId });
    const required = harborHullClearance(ship);
    assertRouteClear(route, 0.6, plan.reachTiles, required, `${label} outbound`);
    const back = composeWaterPath(sampleTileRoute(route, plan.reachTiles), plan.homeTile);
    assertRouteClear(back, 0.6, routeLengthTiles(back) - 0.6, required, `${label} return`);
}

test('Astra #1: a Middle Pier return finds a corridor with the full minimum reach at true hull clearance', () => {
    const ship = { id: 'mp', departFromTile: MIDDLE_PIER_SLIP, anchorageName: 'Middle Pier Berth' };
    // The bug: the south-east lane leaves the channel past the South pier
    // and verifies only 1.2 t.
    const se = composeWaterRouteTiles(MIDDLE_PIER_SLIP, { departExitId: 'open-sea.se' });
    assert.ok(harborReturnReach(se, { rejecting: true, ship, clearance: harborHullClearance(ship) }).reachTiles < HARBOR_BOOMERANG_MIN_REACH_TILES);
    for (const preferredExitId of HARBOR_SEA_EXITS) {
        const rejected = harborReturnPlan(MIDDLE_PIER_SLIP, { ...ship, status: 'rejecting' }, { rejecting: true, preferredExitId });
        const cancelled = harborReturnPlan(MIDDLE_PIER_SLIP, { ...ship, status: 'cancelling' }, { rejecting: false, preferredExitId });
        for (const [label, plan, min] of [['rejected', rejected, HARBOR_BOOMERANG_MIN_REACH_TILES], ['cancelled', cancelled, HARBOR_CANCEL_MIN_REACH_TILES]]) {
            assert.ok(plan.verified, `${preferredExitId} ${label}: verified`);
            assert.ok(plan.reachTiles >= min - 1e-9, `${preferredExitId} ${label}: reach ${plan.reachTiles} via ${plan.exitId}`);
            assert.equal(plan.clearance, harborHullClearance(ship), `${preferredExitId} ${label}: held to the hull's true clearance`);
            assert.notEqual(plan.exitId, 'open-sea.se', `${preferredExitId} ${label}: never the 1.2 t lane`);
            assert.deepEqual(plan.fromTile, MIDDLE_PIER_SLIP);
            assertReturnLegsClear({ ...plan }, { ...ship, status: label === 'rejected' ? 'rejecting' : 'cancelling' }, `${preferredExitId} ${label}`);
        }
    }
});

test('Astra #1: the reducer persists the verified Middle Pier return and the renderer route samples it', () => {
    const R = '/w/mp-b';
    const commits = [
        commit('/w/mp-a', 'mpa0', 700, T - 100 * S),
        ...Array.from({ length: 4 }, (_, k) => commit(R, `mpb${k}`, 701 + k, T - (99 - k) * S)),
    ];
    const docked = reduceHarborTrafficState(null, commits, { now: T - S });
    const slip = buildDockLayoutFresh(docked).byShipId.get('mpb1');
    assert.ok(Math.abs(slip.tileX - MIDDLE_PIER_SLIP.tileX) < 1e-3 && Math.abs(slip.tileY - MIDDLE_PIER_SLIP.tileY) < 1e-3,
        `mpb1 moors at the Middle Pier slip (${slip.tileX}, ${slip.tileY})`);
    let sawSouthEast = false;
    for (let k = 0; k < 12; k++) {
        for (const [status, rejecting] of [['rejected', true], ['cancelled', false]]) {
            const state = reduceHarborTrafficState(docked, [...commits, push(R, `p-mp-${status}-${k}`, T, { success: false, status, exitCode: 1 })], { now: T });
            const ship = state.ships.get('mpb1');
            assert.equal(ship.status, rejecting ? 'rejecting' : 'cancelling');
            const preferred = departureCorridorId({ ...ship, status: 'docked', departExitId: null, boomerangExitId: null }, ship.departFromTile);
            if (preferred === 'open-sea.se') sawSouthEast = true;
            const reach = rejecting ? ship.boomerangReachTiles : ship.cancelReachTiles;
            assert.ok(reach >= (rejecting ? HARBOR_BOOMERANG_MIN_REACH_TILES : HARBOR_CANCEL_MIN_REACH_TILES) - 1e-9,
                `${status} ${k}: persisted reach ${reach} via ${ship.boomerangExitId} (its own lane ${preferred})`);
            assert.ok(HARBOR_SEA_EXITS.includes(ship.boomerangExitId));
            assert.deepEqual(ship.boomerangFromTile, ship.departFromTile);
            assert.deepEqual(ship.boomerangHomeTile, ship.departFromTile);
            assert.deepEqual(shipReturnPlan({ ...ship, boomerangExitId: null }, { rejecting }).exitId, ship.boomerangExitId);
            // The renderer's route (composeWaterRouteTiles from the hull's
            // start) sails the bound corridor out to the persisted apex.
            const route = composeWaterRouteTiles(ship.boomerangFromTile, ship);
            assert.equal(departureCorridorId(ship), ship.boomerangExitId);
            const startedAt = rejecting ? ship.boomerangStartedAt : ship.cancelReturnStartedAt;
            const outMs = rejecting ? BOOMERANG_OUT_MS : CANCEL_RETURN_MS / 2;
            const apex = returnVoyageTile(ship, startedAt + outMs - 1);
            const expected = sampleTileRoute(route, reach);
            assert.ok(Math.hypot(apex.tileX - expected.tileX, apex.tileY - expected.tileY) < 0.05, `${status} ${k}: out to the persisted apex`);
            assertReturnLegsClear({ exitId: ship.boomerangExitId, fromTile: ship.boomerangFromTile, homeTile: ship.boomerangHomeTile, reachTiles: reach },
                ship, `${status} ${k}`);
            // Home again: the bound return is cleared with the voyage.
            const home = reduceHarborTrafficState(state, [], { now: startedAt + (rejecting ? BOOMERANG_OUT_MS + BOOMERANG_IN_MS : CANCEL_RETURN_MS) + S });
            assert.equal(home.ships.get('mpb1').status, 'docked');
            assert.equal(home.ships.get('mpb1').boomerangExitId, null);
            assert.equal(home.ships.get('mpb1').boomerangFromTile, null);
        }
    }
    assert.ok(sawSouthEast, 'at least one push bound the Middle Pier hull to its south-east lane first');
});

test('Astra #2: every hull a superseding push turns out of its return starts now, with no stagger', () => {
    const R = '/w/supersede';
    const commits = Array.from({ length: 4 }, (_, k) => commit(R, `sup${k}`, 720 + k, T - (40 - k) * S));
    const rejected = push(R, 'p-sup-rej', T, { success: false, status: 'rejected', exitCode: 1, stderr: '! [rejected] main -> main (non-fast-forward)' });
    const state1 = reduceHarborTrafficState(null, [...commits, rejected], { now: T + S });
    for (const c of commits) assert.equal(state1.ships.get(c.id).status, 'rejecting');
    const now = T + 9 * S;
    const landed = push(R, 'p-sup-ok', T + 8 * S);
    const state2 = reduceHarborTrafficState(state1, [...commits, rejected, landed], { now });
    for (const c of commits) {
        const ship = state2.ships.get(c.id);
        assert.equal(ship.status, 'departing', `${c.id} sails`);
        assert.equal(ship.turnedFromReturn, true);
        assert.equal(ship.departStartedAt, now, `${c.id} starts at once (no future stagger stops it at sea)`);
        const timeline = departureTimeline(ship);
        assert.equal(timeline.castOffMs, 0);
        assert.equal(timeline.castOffEndAt, now);
        assert.equal(ship.boomerangExitId, null, 'the return plan is dropped');
    }
});

test('Astra #3: the first late cargo of a push seen with no ships starts at discovery', () => {
    const R = '/w/late-first';
    const landed = push(R, 'p-empty', T);
    const s1 = reduceHarborTrafficState(null, [landed], { now: T });
    const record1 = s1.pushEvents.get('p-empty');
    assert.ok(record1, 'a push record, no batch');
    assert.equal(s1.batches.size, 0);
    assert.equal(record1.observedAt, T);
    assert.equal(record1.celebrated, false, 'nothing has sailed or celebrated yet');
    const later = T + 20 * S;
    const s2 = reduceHarborTrafficState(s1, [commit(R, 'first-late', 730, T - 5 * S), landed], { now: later });
    const ship = s2.ships.get('first-late');
    assert.equal(ship.status, 'departing');
    assert.equal(ship.departStartedAt, later, 'the first visible pack starts at discovery, not at the push');
    assert.equal(s2.batches.get('push-batch:p-empty').startedAt, later);
    const record2 = s2.pushEvents.get('p-empty');
    assert.equal(record2.observedAt, T, 'the push keeps when it was first observed');
    assert.equal(record2.celebrated, true, 'its first visible pack celebrates');
});

test('Astra #4: a slower late pack lowers the convoy speed so later extensions never overtake it', () => {
    const R = '/w/three-stage';
    const all = [commit(R, 'st-a', 740, T - 90 * S)];
    const stack = Array.from({ length: 20 }, (_, k) => commit(R, `st-b${k}`, 741 + k, T - (80 - k) * S));
    const tail = commit(R, 'st-c', 770, T - 30 * S);
    const landed = push(R, 'p-stage', T, { landedShas: [all[0], ...stack, tail].map(c => c.sha) });
    const s1 = reduceHarborTrafficState(null, [...all, landed], { now: T + S });
    const skiff = { ...s1.ships.get('st-a') };
    assert.equal(harborShipTier(skiff).key, 'skiff');
    const firstSpeed = s1.batches.get('push-batch:p-stage').convoySpeed;
    const s2 = reduceHarborTrafficState(s1, [...all, ...stack, landed], { now: T + 4 * S });
    const stackLead = s2.ships.get('st-b0');
    assert.equal(stackLead.status, 'departing');
    assert.equal(stackLead.departTierKey, 'stack20');
    const secondSpeed = s2.batches.get('push-batch:p-stage').convoySpeed;
    assert.ok(secondSpeed < firstSpeed, `the stack20 lowers the convoy (${firstSpeed} → ${secondSpeed})`);
    for (const key of ['departStartedAt', 'departMsOverride', 'innerDurationMs', 'offshoreCruiseSpeed', 'retireAt']) {
        assert.equal(s2.ships.get('st-a')[key], skiff[key], `the launched skiff keeps its frozen ${key}`);
    }
    const s3 = reduceHarborTrafficState(s2, [...all, ...stack, tail, landed], { now: T + 8 * S });
    const late = s3.ships.get('st-c');
    assert.equal(late.status, 'departing');
    assert.equal(s3.batches.get('push-batch:p-stage').convoySpeed, secondSpeed);
    assert.ok(late.offshoreCruiseSpeed <= stackLead.offshoreCruiseSpeed + 1e-4,
        `the third-stage skiff (${late.offshoreCruiseSpeed}) never sails faster than the stack20 ahead (${stackLead.offshoreCruiseSpeed})`);
    assert.ok(late.departStartedAt > stackLead.departStartedAt, 'it casts off behind it');
});

test('Astra #5: a stack10 lead leaving on a partial push keeps its dock tier and carries one commit', () => {
    const R = '/w/stack10-split';
    const commits = stackFleet(R, 12);
    const docked = reduceHarborTrafficState(null, commits, { now: T - S });
    const layout = buildDockLayoutFresh(docked);
    const leadId = commits[0].id;
    assert.equal(layout.visualPackByShipId.get(leadId)?.visualPackSize, 12);
    assert.equal(dockTier(docked, layout, leadId), 'stack10');
    const state = reduceHarborTrafficState(docked, [...commits, push(R, 'p-split', T, { landedShas: [commits[0].sha] })], { now: T + S });
    const lead = state.ships.get(leadId);
    assert.equal(lead.status, 'departing');
    assert.equal(lead.departTierKey, 'stack10', 'art, speed and clearance stay the dock tier');
    assert.equal(lead.departCargoCount, 1, 'its badge carries the one commit');
    assert.equal(lead.departPartialPack, true);
    const tier = harborShipTier(lead);
    assert.equal(tier.key, 'stack10');
    assert.equal(tier.packSize, 1);
    for (const c of commits.slice(1)) assert.equal(state.ships.get(c.id).status, 'docked');
});

// ─── Astra #6/#7/#9 — cross-population occupancy and saturation ──────────────

const fetchEvent = (n, at) => ({
    id: `xfetch-${n}`, type: 'fetch', project: `/w/xfetch-${n}`, branch: 'main', targetRef: 'main',
    timestamp: at, completedAt: at, status: 'success', success: true, exitCode: 0,
});
const padded = box => padMooringBox(box, HARBOR_MOORING_PAD_PX);

function assertNoCrossOverlap(state, label) {
    const layout = buildDockLayoutFresh(state);
    const hulls = [...layout.byShipId.values()].filter(meta => meta.visualLeadId === meta.id);
    const cutters = [...state.ships.values()].filter(ship => ship.arrivingKind === 'fetch' && ship.inboundRoadsteadTile);
    assert.ok(cutters.length >= 5, `${label}: five fetch cutters moored`);
    let near = 0;
    for (const cutter of cutters) {
        const world = tileToWorld(cutter.inboundRoadsteadTile.tileX, cutter.inboundRoadsteadTile.tileY);
        const body = padded(cutterBodyBox(world));
        for (const hull of hulls) {
            const hullBody = padded(hullScreenBox(hull, hull));
            if (Math.hypot(world.x - hull.x, world.y - hull.y) < 160) near += 1;
            assert.ok(!overlap(body, hullBody), `${label}: ${cutter.id} overlaps docked ${hull.id} (${hull.anchorageName})`);
        }
    }
    return { hulls, cutters, near };
}

function pierBranchCommits(project, branches, at) {
    return Array.from({ length: branches }, (_, b) => commit(project, `${project.split('/').pop()}-br${b}`, 900 + b, at - (200 - b) * S, `feature/${b}`));
}

test('Astra #6: pier overflow skiffs and fetch cutters never overlap, in either arrival order', () => {
    const P = '/w/x-pier';
    const fetches = Array.from({ length: 5 }, (_, n) => fetchEvent(n, T + n * 100));
    // 24 branches first, then five fetches.
    const branches = pierBranchCommits(P, 24, T);
    const docked = reduceHarborTrafficState(null, branches, { now: T });
    assert.ok([...buildDockLayoutFresh(docked).byShipId.values()].some(meta => meta.pierOverflow), 'the pier line overflows');
    const first = reduceHarborTrafficState(docked, [...branches, ...fetches], { now: T + 2 * S });
    const a = assertNoCrossOverlap(first, 'branches then fetches');
    // Five fetches first, then 24 branches.
    const moored = reduceHarborTrafficState(null, fetches, { now: T + 2 * S });
    const second = reduceHarborTrafficState(moored, [...fetches, ...pierBranchCommits(P, 24, T + 2 * S)], { now: T + 3 * S });
    const b = assertNoCrossOverlap(second, 'fetches then branches');
    assert.ok(a.near + b.near > 0, 'the two populations share water');
});

function assertHullsApart(metas, label) {
    for (let i = 0; i < metas.length; i++) {
        assert.ok(hullClearsPiers(metas[i], metas[i]), `${label}: ${metas[i].id} overlaps a pier`);
        assert.ok(field.clearance(metas[i].tileX, metas[i].tileY) >= metas[i].clearance - 1e-6, `${label}: ${metas[i].id} not on open water`);
        for (let j = i + 1; j < metas.length; j++) {
            assert.ok(!overlap(hullScreenBox(metas[i], metas[i]), hullScreenBox(metas[j], metas[j])),
                `${label}: ${metas[i].id} (${metas[i].anchorageName}) and ${metas[j].id} (${metas[j].anchorageName}) overlap`);
        }
    }
}

test('Astra #7: a 72-branch pier saturation never stacks two hull bodies', () => {
    const branches = Array.from({ length: 72 }, (_, b) => `sat/${b}`);
    // Two commits per branch keeps all 72 distinct hulls (1-commit singletons fold above 36/repo).
    const { layout } = pierLayout(branches, branches.map(() => 2), '/w/pier-saturation');
    const leads = [...layout.byShipId.values()].filter(meta => meta.visualLeadId === meta.id);
    assert.equal(leads.length, 72);
    assert.ok(leads.filter(meta => meta.pierOverflow).length > 40, 'most of the fleet moors in overflow water');
    assertHullsApart(leads, '72 branches');
});

test('Astra #7: roadstead saturation grows the overflow water and never reuses an occupied mooring', () => {
    const tiles = allocate(160);
    for (let i = 0; i < tiles.length; i++) {
        assertMooring(tiles[i], `mooring ${i}`);
        assert.ok(harborMooringConnects(tiles[i], CUTTER_CLEARANCE), `mooring ${i} joins the lanes`);
        const a = padded(cutterFrameBox(tileToWorld(tiles[i].tileX, tiles[i].tileY)));
        for (let j = i + 1; j < tiles.length; j++) {
            const b = padded(cutterFrameBox(tileToWorld(tiles[j].tileX, tiles[j].tileY)));
            assert.ok(!overlap(a, b), `moorings ${i} and ${j} overlap (allocation ${j})`);
        }
    }
});

test('Astra #9: neighbouring roadstead rows never touch under opposing maximum anchor swing', () => {
    const lattice = roadsteadLatticeTiles();
    const swings = [-1, 1].flatMap(sx => [-1, 1].map(sy => ({ x: sx * 2, y: sy * 1 })));
    const frame = (tile, swing) => {
        const w = tileToWorld(tile.tileX, tile.tileY);
        // Swung, then rounded to whole pixels on screen (the worse way).
        const box = cutterFrameBox({ x: w.x + swing.x, y: w.y + swing.y });
        return { x0: Math.floor(box.x0), x1: Math.ceil(box.x1), y0: Math.floor(box.y0), y1: Math.ceil(box.y1) };
    };
    const fairway = lattice.filter(slot => slot.anchorageName === 'Outer Fairway');
    assert.equal(fairway.length, 3);
    for (let i = 0; i < lattice.length; i++) {
        for (let j = i + 1; j < lattice.length; j++) {
            for (const a of swings) {
                for (const b of swings) {
                    assert.ok(!overlap(frame(lattice[i], a), frame(lattice[j], b)),
                        `${lattice[i].anchorageName} ${lattice[i].row} / ${lattice[j].anchorageName} ${lattice[j].row} touch under swing`);
                }
            }
        }
    }
    const row0 = tileToWorld(fairway[0].tileX, fairway[0].tileY);
    const row1 = tileToWorld(fairway[1].tileX, fairway[1].tileY);
    assert.ok(Math.abs(row1.x - row0.x) >= HARBOR_CUTTER_FRAME_PX.width + 1 + 2 * HARBOR_MOORING_PAD_PX.x,
        'Outer Fairway rows 0 and 1 stand a padded frame apart');
});
