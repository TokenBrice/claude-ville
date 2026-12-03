import test from 'node:test';
import assert from 'node:assert/strict';

import {
    BOOMERANG_IN_MS,
    BOOMERANG_OUT_MS,
    CANCEL_RETURN_MS,
    MAX_HARBOR_PUBLISHED_COMMITS,
    cloneState,
    departureTimeline,
    harborCommitPublished,
    pullRequestRoadsteadTile,
    recordPublishedCommits,
    reduceHarborTrafficState,
    retireHarborShip,
    returnVoyageTile,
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
    cutterBodyBox,
    cutterFrameBox,
    harborHullClearance,
    harborMooringConnects,
    harborReturnReach,
    harborShipTier,
    harborWaterField,
    hullClearsPiers,
    hullScreenBox,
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
        assert.ok(state.publishedCommitIds.has(id), `${id} recorded under reduced motion`);
        assert.ok(harborCommitPublished(state, { id }));
    }
    assert.ok(state.publishedCommitShas.has(sha(61)));
    assert.ok(harborCommitPublished(state, { id: 'other', sha: sha(62).slice(0, 7) }), 'a short sha matches');
    assert.equal(state.publishedCommitShas.get(sha(61)).pushEventId, 'p-pub');

    // An unpushed commit that is scuttled leaves a tombstone, never a
    // publication.
    state = reduceHarborTrafficState(state, [...events, commit(R, 'lost', 63, T + 2 * S)], { now: T + 3 * S, motionScale: 0 });
    const lost = state.ships.get('lost');
    assert.equal(lost.status, 'docked');
    retireHarborShip(state, 'lost', lost, T + 4 * S);
    assert.ok(state.eventTombstones.has('lost'), 'the scuttled commit is tombstoned');
    assert.equal(harborCommitPublished(state, { id: 'lost', sha: sha(63) }), false, 'a tombstone is not a publication');
    assert.equal(state.publishedCommitIds.has('lost'), false);

    // Retired, evicted and cloned: the history persists on its own.
    state = reduceHarborTrafficState(state, [], { now: T + 10 * 60 * S });
    assert.equal(state.ships.has('pub-1'), false, 'the hull retired');
    for (const [id, ship] of [...state.ships]) retireHarborShip(state, id, ship, T + 10 * 60 * S);
    const cloned = cloneState(state);
    assert.ok(harborCommitPublished(cloned, { id: 'pub-1' }));
    assert.ok(harborCommitPublished(cloned, { sha: sha(62) }));
    const snapshot = snapshotHarborTrafficState(cloned);
    assert.ok(snapshot.publishedCommitShas.includes(sha(61)));
    assert.ok(snapshot.publishedCommitIds.includes('pub-2'));
    // A plain serialized copy (entries objects) clones back too.
    const revived = cloneState({ ...cloned, publishedCommitShas: Object.fromEntries(cloned.publishedCommitShas), publishedCommitIds: [...cloned.publishedCommitIds.keys()] });
    assert.ok(harborCommitPublished(revived, { id: 'pub-2' }));
    assert.ok(harborCommitPublished(revived, { sha: sha(61) }));
    // Guarded for a state stub without the history.
    assert.equal(harborCommitPublished({}, { id: 'pub-1', sha: sha(61) }), false);
});

test('3.1: the publication history is bounded, oldest first out', () => {
    const state = cloneState(null);
    const ships = Array.from({ length: MAX_HARBOR_PUBLISHED_COMMITS + 40 }, (_, k) => ({ id: `bound-${k}`, branch: 'main', shas: [sha(1000 + k, 'e')] }));
    recordPublishedCommits(state, { id: 'p-bound', project: '/w/bound', timestamp: T, completedAt: T }, ships, { landed: [] }, T);
    assert.equal(state.publishedCommitIds.size, MAX_HARBOR_PUBLISHED_COMMITS);
    assert.equal(state.publishedCommitShas.size, MAX_HARBOR_PUBLISHED_COMMITS);
    assert.equal(state.publishedCommitIds.has('bound-0'), false);
    assert.ok(state.publishedCommitIds.has(`bound-${MAX_HARBOR_PUBLISHED_COMMITS + 39}`));
    assert.equal(cloneState(state).publishedCommitIds.size, MAX_HARBOR_PUBLISHED_COMMITS);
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
    assert.equal(north.rowDx, 1.45, 'North Roadstead widened from 0.86');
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
