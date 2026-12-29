import test from 'node:test';
import assert from 'node:assert/strict';

import {
    BAYER4,
    bayerDissolveCacheSize,
    bayerDissolveStrip,
    drawHullFallback,
    drawTideOverlayFallback,
    hullGeometry,
    hullHeadingDirection,
    hullRecords,
    hullStrip,
    hullTintCacheSize,
} from '../../claudeville/src/presentation/character-mode/HarborHulls.js';
import {
    ARRIVAL_REVEAL_TILES,
    CAST_OFF_MS,
    DEPARTURE_WAKE_TAIL_MS,
    PUSH_SUMMARY_WINDOW_MS,
    SCREEN_SUMMARY_MS,
    SCUTTLE_MS,
    departureRouteTiles,
    departureTimeAtDistance,
    departureTimeline,
    dissolveKeepLevel,
    easedSailProgress,
    historicalReplayClock,
    planDepartureVoyage,
    reduceHarborTrafficState,
    returnVoyageTile,
    sampleDepartureDistance,
    sampleTileRoute,
} from '../../claudeville/src/presentation/character-mode/HarborState.js';
import {
    CAST_OFF_MS as TRAFFIC_CAST_OFF_MS,
    HarborTraffic,
    sailPath,
    sailTail,
    sampleSailPath,
} from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import {
    BERTHS,
    HARBOR_SAIL_MAX_MS,
    HARBOR_SAIL_MIN_MS,
    composeStorageTransferTiles,
    composeWaterPath,
    harborSailCruiseSpeed,
    routeLengthTiles,
    toWorld,
} from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import { worldToTile } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { hullSprites } from './support/harbor-sim.mjs';

// Phase 0 (Track 0A): one departure clock shared by reducer and renderer,
// replay vs reduced motion kept apart, the level-keel Bayer dissolve in
// place of the waterline sink, and the release sloop / first-leg headings.

const T = Date.parse('2026-12-01T10:00:00Z');
const S = 1000;
const MIN = 60 * S;
const VILLAGE_PUSH_FAILURE_WINDOW_MS = 25_000; // VillageDirector.js PUSH_FAILURE_WINDOW_MS

const sha = n => n.toString(16).padStart(40, 'a');
const commit = (id, n, at, repo = '/w/phase0', branch = 'main') => ({
    id, type: 'commit', project: repo, repoRoot: repo, sha: sha(n), branch, targetRef: branch,
    label: `feat: phase zero change ${id}`, timestamp: at, completedAt: at, success: true, exitCode: 0, status: 'success',
});
const push = (id, at, { completedAt = at, status = 'success', shas = [], repo = '/w/phase0', branch = 'main' } = {}) => ({
    id, type: 'push', project: repo, repoRoot: repo, branch, targetRef: branch, remote: 'origin',
    timestamp: at, completedAt, status,
    ...(status === 'success' ? { success: true, exitCode: 0, landedShas: shas } : { success: false, exitCode: 1 }),
    refs: [{ src: branch, dst: branch, status: status === 'success' ? 'ok' : status }],
});
const agent = (events, repo = '/w/phase0') => ({ id: `a-${repo}`, sessionId: `a-${repo}`, projectPath: repo, repoRoot: repo, gitEvents: events });

// ─── 0.3 — bayerDissolveStrip ───────────────────────────────────────────────

function sloopStrips() {
    const { assets } = hullSprites();
    return {
        assets,
        sw: hullStrip(assets, 'prop.harborShip.sloop', 'sw'),
        nw: hullStrip(assets, 'prop.harborShip.sloop', 'nw'),
        se: hullStrip(assets, 'prop.harborShip.sloop', 'se'),
    };
}

test('0.3: SW then NW at one level keep their own frameOffset, bowX and liveryKey, unpaged', () => {
    const { sw, nw, se } = sloopStrips();
    assert.ok(sw && nw && se);
    // The two authored views share one strip image.
    assert.equal(sw.image, nw.image);
    assert.notEqual(sw.frameOffset, nw.frameOffset);
    for (const level of [0.75, 0.5, 0.25]) {
        const a = bayerDissolveStrip(sw, level);
        const b = bayerDissolveStrip(nw, level);
        const c = bayerDissolveStrip(se, level);
        assert.notEqual(a, b, `${level}: NW returned the SW descriptor`);
        assert.equal(a.frameOffset, sw.frameOffset);
        assert.equal(b.frameOffset, nw.frameOffset);
        assert.notEqual(a.frameOffset, b.frameOffset);
        assert.equal(a.bowX, sw.bowX);
        assert.equal(b.bowX, nw.bowX);
        assert.equal(c.bowX, se.bowX);
        assert.notEqual(a.bowX, c.bowX, 'a mirrored view keeps its own bow side');
        assert.equal(a.direction, 'sw');
        assert.equal(b.direction, 'nw');
        const keep = Math.round(level * 16);
        assert.equal(a.liveryKey, `${sw.key}|reveal${keep}`);
        assert.equal(b.liveryKey, `${nw.key}|reveal${keep}`);
        assert.notEqual(a.liveryKey, b.liveryKey);
        for (const strip of [a, b, c]) {
            assert.equal(strip.pageable, false);
            assert.equal(strip.reveal, keep / 16);
            assert.equal(strip.revealStep, keep >> 2);
        }
        // Cached per (strip, level), in either order.
        assert.equal(bayerDissolveStrip(nw, level), b);
        assert.equal(bayerDissolveStrip(sw, level), a);
    }
    // Whole: the strip itself.
    assert.equal(bayerDissolveStrip(sw, 1), sw);
    assert.ok(bayerDissolveCacheSize() <= 36);
    // A dissolve strip's hull records never page.
    const records = hullRecords({ id: 's', strip: bayerDissolveStrip(sw, 0.5), frame: 2, x: 100, y: 200, bob: 0, alpha: 1, wake: null });
    assert.ok(records.length >= 2);
    for (const record of records.filter(item => item.id.includes('hull'))) assert.equal(record.pageable, false);
    assert.ok(hullRecords({ id: 's', strip: sw, frame: 2, x: 100, y: 200, bob: 0, alpha: 1, wake: null }).every(record => record.pageable === undefined));
});

test('0.3: the dissolve mask cache stays bounded', () => {
    const base = sloopStrips().sw;
    for (let i = 0; i < 60; i++) {
        const strip = { ...base, image: { width: base.image.width, height: base.image.height } };
        bayerDissolveStrip(strip, 0.5);
    }
    assert.ok(bayerDissolveCacheSize() <= 36, `${bayerDissolveCacheSize()} masks cached`);
});

// A minimal 2D canvas (RGBA buffer) so the masked pixels can be read in node.
function withFakeCanvas(fn) {
    const make = () => {
        const canvas = { width: 0, height: 0, data: null };
        const ensure = () => {
            if (!canvas.data || canvas.data.length !== canvas.width * canvas.height * 4) canvas.data = new Uint8ClampedArray(canvas.width * canvas.height * 4);
        };
        canvas.getContext = () => ({
            drawImage(src) { ensure(); canvas.data.set(src.data); },
            getImageData() { ensure(); return { data: new Uint8ClampedArray(canvas.data) }; },
            putImageData(image) { ensure(); canvas.data.set(image.data); },
        });
        return canvas;
    };
    const previous = globalThis.document;
    globalThis.document = { createElement: make };
    try {
        return fn();
    } finally {
        if (previous === undefined) delete globalThis.document;
        else globalThis.document = previous;
    }
}

test('0.3: the Bayer order is frame-local and pivot-relative', () => {
    const frameWidth = 13;
    const frames = 5;
    const width = frameWidth * frames;
    const height = 9;
    const image = { width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) };
    const strip = { key: 'test@sw', spriteId: 'test', direction: 'sw', image, frameWidth, frameHeight: height, frameOffset: 0, anchorX: 6, anchorY: 7, bowX: -1 };
    const masked = withFakeCanvas(() => bayerDissolveStrip(strip, 0.5));
    const alpha = (x, y) => masked.image.data[(y * width + x) * 4 + 3];
    let kept = 0;
    for (let y = 0; y < height; y++) {
        for (let fx = 0; fx < frameWidth; fx++) {
            const expected = BAYER4[(((y - 7) & 3) << 2) | ((fx - 6) & 3)] < 8 ? 255 : 0;
            for (let f = 0; f < frames; f++) assert.equal(alpha(f * frameWidth + fx, y), expected, `frame ${f} (${fx}, ${y})`);
            if (expected) kept++;
        }
    }
    // Half the texels at level 8/16 (to within the partial 4x4 tiles).
    assert.ok(Math.abs(kept / (frameWidth * height) - 0.5) < 0.1);
    // The pivot texel's order is 0: it is the last to go.
    assert.equal(alpha(6, 7), 255);
});

test('0.3: dissolve levels step 16 → 12 → 8 → 4 → 0', () => {
    assert.deepEqual([-1, 0, 0.1, 0.4, 0.7, 0.99, 1].map(dissolveKeepLevel), [16, 16, 12, 8, 4, 4, 0]);
});

// ─── 0.1 — one departure timeline ────────────────────────────────────────────

test('0.1: departureTimeline adds CAST_OFF_MS only from rest and retires at the last visible texel', () => {
    assert.equal(CAST_OFF_MS, 1500);
    assert.equal(TRAFFIC_CAST_OFF_MS, CAST_OFF_MS, 'HarborTraffic re-exports the shared constant');
    assert.equal(DEPARTURE_WAKE_TAIL_MS, 0);
    const voyage = planDepartureVoyage({ routeLength: 30, speed: 0.7 });
    const ship = { departStartedAt: T, departRouteLength: voyage.routeLength, offshoreTransitionDistance: voyage.offshoreTransitionDistance, innerDurationMs: voyage.innerDurationMs, offshoreDurationMs: voyage.offshoreDurationMs, departMsOverride: voyage.sailMs };
    const rest = departureTimeline(ship);
    const turned = departureTimeline({ ...ship, turnedFromReturn: true });
    assert.equal(rest.castOffEndAt, T + CAST_OFF_MS);
    assert.equal(turned.castOffEndAt, T);
    assert.equal(rest.visualEndAt, T + CAST_OFF_MS + voyage.sailMs);
    assert.equal(turned.visualEndAt, T + voyage.sailMs);
    for (const timeline of [rest, turned]) {
        assert.equal(timeline.retireAt, timeline.visualEndAt, 'no invisible tail');
        assert.equal(timeline.slipOriginAt, T);
        assert.equal(timeline.summaryEndAt, timeline.visualEndAt + VILLAGE_PUSH_FAILURE_WINDOW_MS);
        assert.ok(timeline.dissolveStartAt < timeline.visualEndAt && timeline.dissolveStartAt > timeline.castOffEndAt);
        // The dissolve starts 6–8 ground tiles (the locked spec) before the
        // end of the same distance function.
        const at = timeline.dissolveStartAt - timeline.castOffEndAt;
        const remaining = 30 - sampleDepartureDistance(voyage, at);
        assert.ok(remaining >= 6 && remaining <= 8, `dissolves over the last ${remaining.toFixed(2)} tiles`);
    }
    assert.equal(PUSH_SUMMARY_WINDOW_MS, VILLAGE_PUSH_FAILURE_WINDOW_MS);
});

test('0.1: the duration clamp applies to the inner cruise only', () => {
    // A long open-sea leg past an inner run is never compressed into the window.
    const voyage = planDepartureVoyage({ routeLength: 64, offshoreTransitionDistance: 10, speed: 0.7, offshoreSpeedScale: 1 });
    // Phase 1.2 — with an open-sea leg following, only the ceiling holds on
    // the inner run (the 20 s floor would slow the whole voyage of a hull
    // moored a few tiles inside the map edge); the inner cruise is the speed.
    assert.ok(voyage.innerDurationMs > 0 && voyage.innerDurationMs <= HARBOR_SAIL_MAX_MS);
    assert.ok(Math.abs(harborSailCruiseSpeed(10, voyage.innerDurationMs) - 0.7) < 0.01);
    const innerCruise = harborSailCruiseSpeed(10, voyage.innerDurationMs);
    assert.equal(voyage.offshoreDurationMs, Math.round(54 / innerCruise * 1000));
    assert.ok(voyage.sailMs > HARBOR_SAIL_MAX_MS, 'the full voyage outlasts the inner clamp');
    // Monotone, continuous and invertible across the transition.
    let previous = -1;
    for (let ms = 0; ms <= voyage.sailMs; ms += 250) {
        const d = sampleDepartureDistance(voyage, ms);
        assert.ok(d >= previous - 1e-9);
        assert.ok(Math.abs(departureTimeAtDistance(voyage, d) - ms) < 2 || d >= 64 - 1e-9);
        previous = d;
    }
    assert.ok(Math.abs(sampleDepartureDistance(voyage, voyage.innerDurationMs) - 10) < 1e-6);
    assert.equal(sampleDepartureDistance(voyage, voyage.sailMs), 64);
    // Phase 0 (no offshore split): the whole route is the inner cruise.
    const whole = planDepartureVoyage({ routeLength: 64, speed: 0.7 });
    assert.equal(whole.offshoreDurationMs, 0);
    assert.equal(whole.sailMs, HARBOR_SAIL_MAX_MS);
});

function departureScenario({ branches = 3, perBranch = 2 } = {}) {
    const harbor = new HarborTraffic({});
    const commits = [];
    for (let b = 0; b < branches; b++) {
        for (let c = 0; c < perBranch; c++) commits.push(commit(`c-${b}-${c}`, b * 100 + c + 1, T - 10 * MIN + b * 10 * S + c * S, '/w/phase0', `topic-${b}`));
    }
    const pushEvent = {
        ...push('push', T),
        refs: Array.from({ length: branches }, (_, b) => ({ src: `topic-${b}`, dst: `topic-${b}`, status: 'ok' })),
        landedShas: commits.map(item => item.sha),
    };
    harbor.reconcile([agent(commits)], T - S);
    harbor.reconcile([agent([...commits, pushEvent])], T + S);
    return { harbor, agents: [agent([...commits, pushEvent])] };
}

test('0.1: reducer and renderer share one clock; the batch ends with its last hull', () => {
    const { harbor, agents } = departureScenario();
    const ships = [...harbor.state.ships.values()].filter(ship => ship.status === 'departing');
    assert.ok(ships.length >= 2);
    const batch = harbor.state.batches.get('push-batch:push');
    for (const ship of ships) {
        const timeline = departureTimeline(ship);
        // Route identity and the plan persist on the ship.
        assert.ok(ship.sortieFrom && Number.isFinite(ship.sortieFrom.tileX));
        // Phase 1.2 — bound to an open-sea corridor; the inner cruise ends
        // where the route leaves the map (a hull moored past the map's edge
        // has no crossing: its whole run is the inner cruise).
        assert.match(ship.departExitId, /^open-sea\./);
        assert.ok(ship.departRouteLength > 0);
        assert.ok(ship.offshoreTransitionDistance > 0 && ship.offshoreTransitionDistance <= ship.departRouteLength);
        assert.equal(ship.innerDurationMs + ship.offshoreDurationMs, ship.departMsOverride);
        assert.equal(ship.visualEndAt, timeline.visualEndAt);
        assert.equal(ship.retireAt, timeline.visualEndAt);
        assert.equal(ship.castOffEndAt, ship.departStartedAt + CAST_OFF_MS);
        assert.equal(ship.dissolveStartAt, timeline.dissolveStartAt);
        // The renderer draws it to its last texel and not a frame past it.
        const live = harbor._shipDrawable({ ...ship }, timeline.visualEndAt - 200);
        assert.ok(live?.payload, 'still drawn just before its end');
        const pose = harbor._motion._hullPose(live.payload);
        assert.equal(harbor._departureAlpha(live.payload) < 1, true, 'dissolving at the end');
        assert.equal(pose, null, 'no hull strip loaded in this harness');
        assert.equal(harbor._shipDrawable({ ...ship }, timeline.visualEndAt + 1), null);
    }
    const lastEnd = Math.max(...ships.map(ship => ship.visualEndAt));
    assert.equal(batch.lastArrivalAt, lastEnd, 'max absolute end across staggered packs');
    // Alive up to its last texel, retired on it: no 7.7 s zombie.
    const first = ships.reduce((a, b) => (a.visualEndAt < b.visualEndAt ? a : b));
    harbor.reconcile(agents, first.visualEndAt - 1);
    assert.equal(harbor.state.ships.get(first.id)?.status, 'departing');
    harbor.reconcile(agents, first.visualEndAt);
    assert.equal(harbor.state.ships.has(first.id), false, 'retired at its last visible texel');
    // Sealed where it left the map, once.
    const sealed = harbor.state.batches.get('push-batch:push').sealedOriginPoints.filter(point => point.shipId === first.id);
    assert.equal(sealed.length, 1);
    harbor.reconcile(agents, lastEnd);
    assert.equal([...harbor.state.ships.values()].filter(ship => ship.status === 'departing').length, 0);
    const kept = harbor.state.batches.get('push-batch:push');
    assert.equal(kept.shipCount, ships.length, 'the summary keeps the cargo count after the hulls retire');
    // Phase 1.5 — the summary card shows from the cast-off, never moved
    // or recounted as the hulls retire.
    assert.equal(harbor.latestScreenSummary(kept.startedAt + 2 * S)?.id, 'push-batch:push');
    harbor.reconcile(agents, lastEnd + PUSH_SUMMARY_WINDOW_MS + 1);
    assert.equal(harbor.state.batches.has('push-batch:push'), false);
    harbor.dispose();
});

test('0.1: the 25 s failure window stands, with the failed slip sealed', () => {
    const harbor = new HarborTraffic({});
    const commits = [commit('f-1', 1, T - 5 * MIN)];
    const failed = push('push-failed', T, { status: 'failed' });
    harbor.reconcile([agent(commits)], T - S);
    harbor.reconcile([agent([...commits, failed])], T);
    const batch = harbor.state.batches.get('push-batch:push-failed');
    assert.equal(batch.status, 'failed');
    assert.equal(batch.sealedOriginPoints.length, 1);
    assert.equal(batch.sealedOriginPoints[0].shipId, 'f-1');
    assert.ok(harbor.getFailedPushState(T + 24 * S), 'the failure stands inside its window');
    const batchFailures = (now) => [...harbor.state.batches.values()].filter(item => item.status === 'failed' && harbor._cards._batchSummaryAge(item, now) <= PUSH_SUMMARY_WINDOW_MS).length;
    assert.equal(batchFailures(T + VILLAGE_PUSH_FAILURE_WINDOW_MS - 1), 1);
    assert.equal(batchFailures(T + VILLAGE_PUSH_FAILURE_WINDOW_MS + 1), 0);
    harbor.dispose();
});

// ─── 0.2 — replay vs reduced motion, cold vs warm ────────────────────────────

test('0.2: a historical replay fires no ghost finale and no summary card', () => {
    const clock = historicalReplayClock(T);
    assert.equal(clock.replayed, true);
    assert.equal(clock.lastArrivalAt, clock.startedAt);
    assert.ok(T - clock.startedAt > PUSH_SUMMARY_WINDOW_MS);

    const harbor = new HarborTraffic({});
    const commits = [commit('r-1', 11, T - 30 * MIN), commit('r-2', 12, T - 29 * MIN)];
    harbor.reconcile([agent(commits)], T - 20 * MIN);
    // Reported only now (a hidden tab), landed 10 min ago.
    const old = push('push-old', T - 10 * MIN, { shas: commits.map(item => item.sha) });
    const agents = [agent([...commits, old])];
    harbor.reconcile(agents, T);
    for (let t = 0; t <= 90; t += 1) {
        const now = T + t * S;
        if (t % 2 === 0) harbor.reconcile(agents, now);
        assert.equal(harbor.activeFinaleEffects(now).length, 0, `ghost finale at +${t}s`);
        assert.equal(harbor.latestScreenSummary(now), null, `ghost summary at +${t}s`);
    }
    const batch = harbor.state.batches.get('push-batch:push-old');
    if (batch) {
        assert.equal(batch.replayed, true);
        assert.equal(batch.lastArrivalAt, batch.startedAt);
    }
    assert.equal([...harbor.state.ships.values()].filter(ship => ship.status === 'departing').length, 0);
    harbor.dispose();
});

test('0.2: a fresh push under reduced motion keeps its cargo count and slip', () => {
    const commits = [commit('m-1', 21, T - 3 * MIN), commit('m-2', 22, T - 2 * MIN), commit('m-3', 23, T - MIN)];
    let state = reduceHarborTrafficState(null, commits, { now: T - 30 * S, motionScale: 0 });
    const slips = new Map([...state.ships.values()].map(ship => [ship.id, ship]));
    const fresh = push('push-rm', T, { shas: commits.map(item => item.sha) });
    state = reduceHarborTrafficState(state, [...commits, fresh], { now: T, motionScale: 0, complete: true });
    assert.equal(state.ships.size, 0, 'every hull settled at once');
    const batch = state.batches.get('push-batch:push-rm');
    assert.ok(batch);
    assert.equal(batch.reducedMotion, true);
    assert.notEqual(batch.replayed, true);
    assert.equal(batch.shipCount, 3, 'pruning keeps the frozen cargo count');
    assert.equal(batch.cargoCount, 3);
    assert.equal(batch.lastArrivalAt, batch.startedAt);
    assert.equal(batch.sealedOriginPoints.length, 3);
    for (const point of batch.sealedOriginPoints) assert.ok(slips.has(point.shipId));
    // The static card shows for the push's window from now.
    const harbor = new HarborTraffic({});
    harbor.setMotionScale(0);
    harbor.state = state;
    const summary = harbor.latestScreenSummary(T + S);
    assert.equal(summary?.id, 'push-batch:push-rm');
    assert.equal(summary.shipCount, 3);
    assert.equal(harbor.latestScreenSummary(T + PUSH_SUMMARY_WINDOW_MS + S), null);
    harbor.dispose();
});

test('0.2: a push requested 5 min ago and completed now sails alike on cold and warm loads', () => {
    const commits = [commit('w-1', 31, T - 8 * MIN), commit('w-2', 32, T - 7 * MIN)];
    const slow = push('push-slow', T - 5 * MIN, { completedAt: T, shas: [] });
    // Warm: the commits docked earlier, the push lands now.
    let warm = reduceHarborTrafficState(null, commits, { now: T - 6 * MIN });
    warm = reduceHarborTrafficState(warm, [...commits, slow], { now: T, complete: true });
    // Cold: a page load sees both at once.
    const cold = reduceHarborTrafficState(null, [...commits, slow], { now: T, complete: true });
    const sailing = state => [...state.ships.values()]
        .filter(ship => ship.status === 'departing')
        .map(ship => [ship.id, ship.departMsOverride, ship.visualEndAt - ship.departStartedAt])
        .sort((a, b) => a[0].localeCompare(b[0]));
    assert.equal(sailing(warm).length, 2);
    assert.deepEqual(sailing(cold), sailing(warm));
    assert.equal(cold.batches.get('push-batch:push-slow')?.replayed, undefined);
    // A push that also completed long ago still reads historical on a cold load.
    const stale = push('push-stale', T - 5 * MIN, { completedAt: T - 4 * MIN, shas: [] });
    const coldStale = reduceHarborTrafficState(null, [...commits, stale], { now: T, complete: true });
    assert.equal([...coldStale.ships.values()].length, 0);
});

test('0.2: a live toggle to reduced motion settles departing and staggered hulls', () => {
    const { harbor, agents } = departureScenario({ branches: 4, perBranch: 2 });
    const departing = [...harbor.state.ships.values()].filter(ship => ship.status === 'departing');
    const future = departing.filter(ship => ship.departStartedAt > T + 2 * S);
    assert.ok(future.length > 0, 'a staggered hull has not cast off yet');
    const ids = departing.map(ship => ship.id);
    const slips = new Map(future.map(ship => [ship.id, toWorld(ship.departFromTile.tileX, ship.departFromTile.tileY)]));
    const cargo = harbor.state.batches.get('push-batch:push').shipCount;
    harbor.setMotionScale(0);
    harbor.reconcile(agents, T + 2 * S);
    // A staggered hull that never cast off seals at its slip, not at sea.
    const sealedAt = new Map(harbor.state.batches.get('push-batch:push').sealedOriginPoints.map(point => [point.shipId, point]));
    for (const [id, slip] of slips) {
        const point = sealedAt.get(id);
        assert.ok(point, `${id} sealed`);
        assert.ok(Math.hypot(point.x - slip.x, point.y - slip.y) < 1e-6, `${id} sealed at sea, not its slip`);
    }
    assert.equal([...harbor.state.ships.values()].filter(ship => ship.status === 'departing').length, 0);
    for (const id of ids) {
        assert.equal(harbor.state.ships.has(id), false);
        assert.ok(harbor.state.eventTombstones.has(id), `${id} tombstoned`);
    }
    assert.ok(harbor.state.commitReplayFloors.size > 0, 'replay floors kept');
    const batch = harbor.state.batches.get('push-batch:push');
    assert.equal(batch.shipCount, cargo);
    assert.ok(batch.lastArrivalAt <= T + 2 * S);
    // Nothing re-docks on later passes.
    harbor.reconcile(agents, T + 4 * S, { force: true });
    for (const id of ids) assert.equal(harbor.state.ships.has(id), false);
    assert.equal(harbor.latestScreenSummary(T + 3 * S)?.id, 'push-batch:push');
    harbor.dispose();
});

// ─── 0.4 / 0.5 — headings never drop out ─────────────────────────────────────

const unit = (hx, hy) => {
    const length = Math.hypot(hx, hy);
    return { hx: hx / length, hy: hy / length, length };
};
const sameHeading = (a, b, eps = 1e-6) => Math.abs(a.hx - b.hx) < eps && Math.abs(a.hy - b.hy) < eps;

test('0.5: the first leg keeps a constant heading through distance 0.4', () => {
    const { harbor } = departureScenario({ branches: 1, perBranch: 1 });
    const ship = [...harbor.state.ships.values()].find(item => item.status === 'departing');
    const timeline = departureTimeline(ship);
    // The harness draws from the slip the reducer planned from: one route.
    assert.ok(Math.abs(routeLengthTiles(harbor._shipRouteTiles(ship)) - ship.departRouteLength) < 1e-6);
    let first = null;
    let opening = 0;
    let samples = 0;
    for (let t = timeline.slipOriginAt; t < timeline.castOffEndAt + 6000; t += 20) {
        const drawable = harbor._shipDrawable({ ...ship }, t);
        const { x, y, tailX, tailY } = drawable.payload;
        const heading = unit(x - tailX, y - tailY);
        assert.ok(heading.length > 5, `heading dropped to ${heading.length.toFixed(2)} px at +${t - timeline.castOffEndAt} ms`);
        samples++;
        const distance = sampleDepartureDistance(timeline.voyage, Math.max(0, t - timeline.castOffEndAt));
        if (distance >= 0.4 - 1e-9) continue;
        // Cast-off and the first 0.4 tiles: one constant heading (the weave
        // and echelon shift hull and tail alike).
        first ||= heading;
        assert.ok(sameHeading(heading, first), `heading turned at distance ${distance.toFixed(3)}`);
        opening++;
    }
    assert.ok(samples > 100 && first);
    assert.ok(opening > 60, `${opening} samples inside the opening 0.4 tiles`);
    harbor.dispose();
});

// Every sampled heading of `sample(t)` -> { x, y, tailX, tailY, distance }
// while distance < 0.4 is one constant, non-zero vector.
function assertOpeningHeading(label, sample, times) {
    let first = null;
    let opening = 0;
    for (const t of times) {
        const s = sample(t);
        if (!s) continue;
        const heading = unit(s.x - s.tailX, s.y - s.tailY);
        assert.ok(heading.length > 1, `${label}: heading dropped to ${heading.length.toFixed(2)} px`);
        if (s.distance >= 0.4 - 1e-9) continue;
        first ||= heading;
        assert.ok(sameHeading(heading, first), `${label}: heading turned at distance ${s.distance.toFixed(3)}`);
        opening++;
    }
    assert.ok(opening >= 5, `${label}: ${opening} samples inside the opening 0.4 tiles`);
}

test('0.5: berth moves and storage transfers keep a constant heading through distance 0.4', () => {
    const harbor = new HarborTraffic({});
    const from = { tileX: BERTHS[0].tileX, tileY: BERTHS[0].tileY };
    const goal = { tileX: BERTHS[3].tileX, tileY: BERTHS[3].tileY };
    // A berth move: the moored hull's slot moved across the water.
    const path = sailPath(composeWaterPath(from, goal));
    assert.ok(path.length > 1.25, `relocation of ${path.length.toFixed(2)} tiles`);
    const goalWorld = toWorld(goal.tileX, goal.tileY);
    const startWorld = toWorld(from.tileX, from.tileY);
    const duration = 6000;
    const m = {
        x: startWorld.x, y: startWorld.y, tx: goalWorld.x, ty: goalWorld.y, ox: 0, oy: 0, ovx: 0, ovy: 0, vx: 0, vy: 0,
        at: T - 33, heading: null, stillSince: T, launchAt: 0, status: 'docked',
        relocation: { path, goal: worldToTile(goalWorld.x, goalWorld.y), startedAt: T, duration },
    };
    harbor._motion.byShipId.set('mover', m);
    const times = Array.from({ length: 120 }, (_, i) => T + i * 33);
    assertOpeningHeading('berth move', (now) => {
        if (!m.relocation) return null;
        const payload = { id: 'mover', status: 'docked', x: goalWorld.x, y: goalWorld.y };
        harbor._motion._settleShipMotion(payload, now);
        if (!payload.relocating) return null;
        const distance = easedSailProgress((now - T) / duration) * path.length;
        return { x: payload.x, y: payload.y, tailX: payload.tailX, tailY: payload.tailY, distance };
    }, times);
    // A storage transfer into the commit lagoon.
    const route = sailPath(composeStorageTransferTiles(from, goal));
    harbor.storageTransfers.set('stored', { id: 'stored', startedAt: T, duration: 6000, route });
    assertOpeningHeading('storage transfer', (now) => {
        const pos = harbor._motion._storageTransferPosition('stored', goalWorld, now);
        if (!pos || pos.progress === 1) return null;
        return { ...pos, distance: easedSailProgress((now - T) / 6000) * route.length };
    }, times);
    harbor.dispose();
});

test('0.5: a first leg shorter than 0.4 tiles still holds one heading', () => {
    // A 0.2-tile first leg, then a turn: the opening heading is the chord to
    // the point 0.4 tiles along, constant and non-zero, and continuous where
    // the trailing tail takes over.
    const tiles = Object.freeze([
        Object.freeze({ tileX: 10, tileY: 10 }),
        Object.freeze({ tileX: 10.2, tileY: 10 }),
        Object.freeze({ tileX: 10.2, tileY: 13 }),
    ]);
    const path = sailPath(tiles);
    const at = (distance) => {
        const pos = sampleSailPath(path, distance);
        const tail = sailTail(path, distance, pos);
        return { x: pos.x, y: pos.y, tailX: tail.x, tailY: tail.y, distance };
    };
    const distances = Array.from({ length: 41 }, (_, i) => i * 0.01);
    assertOpeningHeading('short first leg', at, distances);
    const opening = unit(at(0).x - at(0).tailX, at(0).y - at(0).tailY);
    const handover = at(0.4);
    assert.ok(sameHeading(opening, unit(handover.x - handover.tailX, handover.y - handover.tailY)), 'the heading jumps at 0.4 tiles');
    // A whole route shorter than 0.4 tiles keeps its chord too.
    const stub = sailPath(Object.freeze([Object.freeze({ tileX: 4, tileY: 4 }), Object.freeze({ tileX: 4.1, tileY: 4.05 })]));
    for (const d of [0, 0.05, 0.1]) {
        const pos = sampleSailPath(stub, d);
        const tail = sailTail(stub, d, pos);
        assert.ok(Math.hypot(pos.x - tail.x, pos.y - tail.y) > 1);
    }
});

test('0.4: the release sloop sails on its live tangent at ground speed, lamps out below full reveal', () => {
    const sprites = hullSprites();
    const assets = {
        ...sprites.assets,
        getEntry: id => (id === 'prop.harborShip.sloop' ? { ...sprites.meta.get(id), emissiveSidecar: true } : sprites.meta.get(id)),
        getCompanion: () => ({ width: 260, height: 48 }),
    };
    const harbor = new HarborTraffic({ sprites: { ...sprites, assets } });
    harbor.setLampsLit(true);
    const now = T;
    harbor.launchReleaseSail({ key: 'v1.0.0', now });
    const sail = harbor._cards._releaseSails.get('v1.0.0');
    // The route is measured in ground tiles.
    assert.ok(sail.length > 5 && sail.length < 200, `route ${sail.length} tiles`);
    // At the slip: bow along the first leg, revealing with its lamps out.
    const arriving = harbor._cards._releaseSailDrawable(sail, now + 10).payload;
    assert.equal(arriving.heading, hullHeadingDirection(sail.lead.x, sail.lead.y));
    // (An authored, unmirrored view: node cannot bake a mirrored lamp strip.)
    const arrivingPose = harbor._motion._hullPose({ ...arriving, heading: 'sw' });
    assert.ok(arrivingPose.reveal < 1);
    assert.equal(arrivingPose.lamps, null);
    const whole = harbor._motion._hullPose({ ...harbor._cards._releaseSailDrawable(sail, now + 2000).payload, heading: 'sw' });
    assert.equal(whole.reveal, 1);
    assert.ok(whole.lamps, 'lit once whole');
    harbor.endReleaseSail('v1.0.0', now + 2000);
    const headings = new Set();
    let previous = null;
    let dissolving = false;
    for (let t = 2000; t < 200_000; t += 100) {
        const drawable = harbor._cards._releaseSailDrawable(sail, now + t);
        if (!drawable) break;
        const payload = drawable.payload;
        const hx = payload.x - payload.tailX;
        const hy = payload.y - payload.tailY;
        assert.ok(Math.hypot(hx, hy) > 1, `tangent dropped out at +${t} ms`);
        if (t > 2100) assert.equal(payload.heading, hullHeadingDirection(hx, hy, previous?.heading), `heading off the tangent at +${t} ms`);
        headings.add(payload.heading);
        const pose = harbor._motion._hullPose({ ...payload, heading: 'sw' });
        if (pose.reveal < 1) {
            dissolving = true;
            assert.equal(pose.lamps, null, 'lamps out while dissolving');
        }
        // Ground speed at cruise (past the 1200 ms follow), on whole legs.
        if (previous && t > 3400) {
            const a = worldToTile(previous.x, previous.y);
            const b = worldToTile(payload.x, payload.y);
            const ground = Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY);
            assert.ok(ground <= 0.08 + 1e-6, `${ground.toFixed(3)} tiles in 100 ms`);
        }
        previous = { x: payload.x, y: payload.y, heading: payload.heading };
    }
    assert.ok(headings.size > 1, 'the bow follows the channel\'s turns');
    assert.ok(dissolving, 'it dissolves over its last stretch');
    harbor.dispose();
});

// ─── Phase 0 review fixes ────────────────────────────────────────────────────

const departingIds = state => [...state.ships.values()]
    .filter(ship => ship.status === 'departing')
    .map(ship => [ship.id, ship.pushEventId, ship.departStartedAt, ship.departMsOverride])
    .sort((a, b) => a[0].localeCompare(b[0]));
const dockedIds = state => [...state.ships.values()].filter(ship => ship.status === 'docked').map(ship => ship.id).sort();

test('fix: cold and warm loads assign a commit to the first publication in reducer order', () => {
    // A commit at -8 min; push 1 requested at -6 min, completed now; push 2
    // requested at -4 min, completed at -3 min. In reducer order push 1
    // carries the commit, and it landed just now: the commit sails now on
    // both loads (a later, older-completing push never overrides it).
    const c = commit('ord-1', 41, T - 8 * MIN);
    const p1 = push('push-first', T - 6 * MIN, { completedAt: T });
    const p2 = push('push-second', T - 4 * MIN, { completedAt: T - 3 * MIN });
    let warm = reduceHarborTrafficState(null, [c], { now: T - 7 * MIN });
    warm = reduceHarborTrafficState(warm, [c, p1, p2], { now: T, complete: true });
    const cold = reduceHarborTrafficState(null, [c, p1, p2], { now: T, complete: true });
    assert.deepEqual(departingIds(warm).map(row => row.slice(0, 2)), [['ord-1', 'push-first']]);
    assert.deepEqual(departingIds(cold), departingIds(warm));
    // Order reversed (the old push wins in reducer order): historical alike.
    const q1 = push('push-old-first', T - 6 * MIN, { completedAt: T - 5 * MIN });
    const q2 = push('push-new-second', T - 4 * MIN, { completedAt: T });
    let warmOld = reduceHarborTrafficState(null, [c], { now: T - 7 * MIN });
    warmOld = reduceHarborTrafficState(warmOld, [c, q1], { now: T - 5 * MIN, complete: true });
    warmOld = reduceHarborTrafficState(warmOld, [c, q1, q2], { now: T, complete: true });
    const coldOld = reduceHarborTrafficState(null, [c, q1, q2], { now: T, complete: true });
    assert.equal(coldOld.ships.size, 0, 'the old first publication already carried it');
    assert.equal(departingIds(warmOld).length, 0);
});

test('fix: branchless cargo survives a cold load past an old push from another linked checkout', () => {
    const repo = '/w/phase0';
    const linked = (id, n, at, checkout) => ({ ...commit(id, n, at, checkout, ''), repoRoot: repo, branch: '', targetRef: '' });
    const otherPush = (id, at, completedAt, checkout) => ({
        ...push(id, at, { completedAt, repo: checkout, branch: '' }),
        repoRoot: repo,
        branch: '',
        targetRef: '',
        refs: [],
    });
    const c = linked('detached-1', 51, T - 8 * MIN, '/w/phase0-wt-a');
    const elsewhere = otherPush('push-wt-b', T - 6 * MIN, T - 5 * MIN, '/w/phase0-wt-b');
    let warm = reduceHarborTrafficState(null, [c], { now: T - 7 * MIN, complete: true });
    warm = reduceHarborTrafficState(warm, [c, elsewhere], { now: T - 5 * MIN, complete: true });
    warm = reduceHarborTrafficState(warm, [c, elsewhere], { now: T, complete: true });
    const cold = reduceHarborTrafficState(null, [c, elsewhere], { now: T, complete: true });
    assert.deepEqual(dockedIds(warm), ['detached-1'], 'the other checkout\'s push never carried it');
    assert.deepEqual(dockedIds(cold), dockedIds(warm));
    // Control: an old push from its own checkout did carry it (gone on both).
    const own = otherPush('push-wt-a', T - 6 * MIN, T - 5 * MIN, '/w/phase0-wt-a');
    let warmOwn = reduceHarborTrafficState(null, [c], { now: T - 7 * MIN, complete: true });
    warmOwn = reduceHarborTrafficState(warmOwn, [c, own], { now: T - 5 * MIN, complete: true });
    warmOwn = reduceHarborTrafficState(warmOwn, [c, own], { now: T, complete: true });
    const coldOwn = reduceHarborTrafficState(null, [c, own], { now: T, complete: true });
    assert.deepEqual(dockedIds(coldOwn), []);
    assert.deepEqual(dockedIds(warmOwn), []);
});

test('fix: a slow push completing now is retained for its commit report a second later', () => {
    const c = commit('slow-1', 61, T - 8 * MIN);
    const slow = push('push-slow-retained', T - 5 * MIN, { completedAt: T });
    // Warm: the push lands with no cargo on the wire yet.
    let warm = reduceHarborTrafficState(null, [slow], { now: T, complete: true });
    assert.ok(warm.pushEvents.has('push-slow-retained'), 'kept from its completion');
    assert.equal(warm.eventTombstones.has('push-slow-retained'), false, 'not tombstoned on completion');
    warm = reduceHarborTrafficState(warm, [c, slow], { now: T + S, complete: true });
    const cold = reduceHarborTrafficState(null, [c, slow], { now: T + S, complete: true });
    for (const [label, state] of [['warm', warm], ['cold', cold]]) {
        const ship = state.ships.get('slow-1');
        assert.equal(ship?.status, 'departing', `${label}: the commit sails`);
        assert.equal(ship.pushEventId, 'push-slow-retained');
    }
    // Still retired on its completion's clock.
    const later = reduceHarborTrafficState(warm, [], { now: T + 4 * MIN });
    assert.equal(later.pushEvents.has('push-slow-retained'), false);
});

test('fix: a live turn binds its start once and sails it, with no mooring puff', () => {
    const harbor = new HarborTraffic({});
    const commits = [commit('turn-1', 71, T - 5 * MIN)];
    const rejected = push('push-rejected', T, { status: 'rejected' });
    harbor.reconcile([agent(commits)], T - S);
    harbor.reconcile([agent([...commits, rejected])], T);
    const returning = harbor.state.ships.get('turn-1');
    assert.equal(returning.status, 'rejecting');
    const slip = { ...returning.departFromTile };
    const turnAt = T + 10 * S;
    const expected = returnVoyageTile(harbor.state.ships.get('turn-1'), turnAt);
    const accepted = push('push-accepted', turnAt);
    harbor.reconcile([agent([...commits, rejected, accepted])], turnAt);
    const ship = harbor.state.ships.get('turn-1');
    assert.equal(ship.status, 'departing');
    assert.equal(ship.turnedFromReturn, true);
    // Bound where the return voyage had it, out at sea, not at its slip.
    assert.ok(Math.hypot(ship.sortieFrom.tileX - expected.tileX, ship.sortieFrom.tileY - expected.tileY) < 0.35);
    assert.ok(Math.hypot(ship.sortieFrom.tileX - slip.tileX, ship.sortieFrom.tileY - slip.tileY) > 0.5, 'planned from its far slip');
    // One route, from the bound start to the bound exit, for plan and draw.
    const route = departureRouteTiles(ship, ship.sortieFrom);
    assert.ok(Math.abs(routeLengthTiles(route) - ship.departRouteLength) < 1e-6, 'the plan measures the route it draws');
    assert.ok(Math.abs(routeLengthTiles(harbor._shipRouteTiles(ship)) - ship.departRouteLength) < 1e-6);
    const timeline = departureTimeline(ship);
    assert.equal(timeline.castOffEndAt, ship.departStartedAt, 'no cast-off when already under way');
    // The drawn hull sits on the plan's distance along that route all the way out.
    for (let t = timeline.castOffEndAt; t < timeline.visualEndAt; t += 500) {
        const drawable = harbor._shipDrawable({ ...ship }, t);
        assert.ok(drawable, `drawn at +${t - timeline.castOffEndAt} ms`);
        const planned = sampleTileRoute(route, sampleDepartureDistance(timeline.voyage, t - timeline.castOffEndAt));
        const world = toWorld(planned.tileX, planned.tileY);
        const off = Math.hypot(drawable.payload.x - world.x, drawable.payload.y - world.y);
        assert.ok(off <= 3.5, `${off.toFixed(1)} px off its planned distance at +${t - timeline.castOffEndAt} ms`);
        // Zero mooring puff: it never cast off from a mooring.
        assert.equal(harbor._castOffPuff(drawable.payload), null, `mooring puff at +${t - timeline.castOffEndAt} ms`);
    }
    // Sealed at its bound route's end, once.
    harbor.reconcile([agent([...commits, rejected, accepted])], timeline.visualEndAt);
    const sealed = harbor.state.batches.get('push-batch:push-accepted').sealedOriginPoints.filter(point => point.shipId === 'turn-1');
    assert.equal(sealed.length, 1);
    harbor.dispose();
});

test('fix: a departure from rest puffs its mooring only during its cast-off', () => {
    const { harbor } = departureScenario({ branches: 1, perBranch: 1 });
    const ship = [...harbor.state.ships.values()].find(item => item.status === 'departing');
    const timeline = departureTimeline(ship);
    const puff = t => harbor._castOffPuff(harbor._shipDrawable({ ...ship }, t).payload);
    assert.ok(puff(timeline.castOffStartedAt + 10));
    assert.ok(puff(timeline.castOffEndAt - 10).shrink < 0.05);
    assert.equal(puff(timeline.castOffEndAt + 10), null);
    harbor.dispose();
});

test('fix: one 25 s failure window across batch, docked hull and push record', () => {
    const harbor = new HarborTraffic({});
    const commits = [commit('fail-1', 81, T - 5 * MIN)];
    const failed = push('push-fail-once', T, { status: 'failed' });
    harbor.reconcile([agent(commits)], T - S);
    harbor.reconcile([agent([...commits, failed])], T);
    assert.equal(harbor.state.ships.get('fail-1')?.pushStatus, 'failed');
    const state = harbor.getFailedPushState(T + 24_999);
    assert.equal(state.hasFailedPush, true);
    assert.equal(state.repos.length, 1);
    assert.equal(state.repos[0].failedPushes, 1, 'the batch, the docked hull and the record are one push');
    assert.equal(state.intensity, 1 / 4);
    assert.equal(harbor.getFailedPushState(T + 25_001).hasFailedPush, false);
    assert.equal(harbor.getFailedPushState(T + 100_000).hasFailedPush, false);
    harbor.reconcile([agent([...commits, failed])], T + 100_000);
    assert.equal(harbor.getFailedPushState(T + 100_000).hasFailedPush, false, 'the docked hull outlives the window, not the failure');
    // A cargo-less failure stands on the same clock.
    const lone = new HarborTraffic({});
    lone.reconcile([agent([push('push-fail-lone', T, { status: 'failed' })])], T);
    assert.equal(lone.getFailedPushState(T + 24_999).hasFailedPush, true);
    assert.equal(lone.getFailedPushState(T + 25_001).hasFailedPush, false);
    // Historical failures on load never stand.
    for (const age of [10 * MIN, MIN]) {
        const cold = new HarborTraffic({});
        const old = push(`push-fail-old-${age}`, T - age, { status: 'failed' });
        cold.reconcile([agent([commit(`old-${age}`, 90 + age / MIN, T - age - MIN), old])], T);
        assert.equal(cold.getFailedPushState(T).hasFailedPush, false, `a failure ${age / MIN} min old on load`);
        cold.dispose();
    }
    harbor.dispose();
    lone.dispose();
});

test('fix: a live reduced-motion toggle past the summary window keeps the static card', () => {
    const { harbor, agents } = departureScenario({ branches: 2, perBranch: 1 });
    const batch = harbor.state.batches.get('push-batch:push');
    const toggleAt = T + 20 * S;
    assert.ok(batch.lastArrivalAt > toggleAt, 'still sailing at the toggle');
    assert.ok(toggleAt - batch.startedAt > SCREEN_SUMMARY_MS, 'past the 16 s window from its start');
    harbor.setMotionScale(0);
    harbor.reconcile(agents, toggleAt);
    const settled = harbor.state.batches.get('push-batch:push');
    assert.equal(settled.summaryStartAt, toggleAt);
    assert.equal(harbor.latestScreenSummary(toggleAt)?.id, 'push-batch:push');
    // Motion re-enabled a second later: the card keeps its settlement clock.
    harbor.setMotionScale(1);
    assert.equal(harbor.latestScreenSummary(toggleAt + S)?.id, 'push-batch:push');
    assert.equal(harbor.latestScreenSummary(toggleAt + SCREEN_SUMMARY_MS + S), null);
    harbor.dispose();
});

test('fix: late verified cargo under reduced motion counts once', () => {
    const c1 = commit('late-1', 101, T - 2 * MIN);
    const c2 = commit('late-2', 102, T - MIN);
    const both = push('push-late', T, { shas: [c1.sha, c2.sha] });
    let state = reduceHarborTrafficState(null, [c1], { now: T - 30 * S, motionScale: 0 });
    state = reduceHarborTrafficState(state, [c1, both], { now: T, motionScale: 0, complete: true });
    assert.equal(state.batches.get('push-batch:push-late').cargoCount, 1);
    // The second verified sha's report arrives late.
    state = reduceHarborTrafficState(state, [c1, c2, both], { now: T + 5 * S, motionScale: 0, complete: true });
    const batch = state.batches.get('push-batch:push-late');
    assert.equal(batch.cargoCount, 2);
    assert.equal(batch.shipCount, 2);
    assert.deepEqual([...batch.acceptedShipIds].sort(), ['late-1', 'late-2']);
    // Replaying either report changes nothing.
    for (const replay of [[c1, both], [c2, both], [c1, c2, both]]) {
        const again = reduceHarborTrafficState(state, replay, { now: T + 6 * S, motionScale: 0, complete: true });
        assert.equal(again.batches.get('push-batch:push-late').cargoCount, 2);
    }
});

test('fix: departure dissolve and arrival reveal stretches stay apart', () => {
    // The arrival reveal holds the locked 3–4 t; the departure dissolve 6–8 t.
    assert.ok(ARRIVAL_REVEAL_TILES >= 3 && ARRIVAL_REVEAL_TILES <= 4);
    for (const length of [20, 30, 64]) {
        const voyage = planDepartureVoyage({ routeLength: length, speed: 0.7 });
        const remaining = length - sampleDepartureDistance(voyage, voyage.dissolveStartMs);
        assert.ok(remaining >= 6 && remaining <= 8, `${length} t route dissolves over ${remaining.toFixed(2)} t`);
    }
    // A short route holds it to half its length: the hull leaves its slip whole.
    const short = planDepartureVoyage({ routeLength: 6, speed: 0.7 });
    const remaining = 6 - sampleDepartureDistance(short, short.dissolveStartMs);
    assert.ok(remaining > 0 && remaining <= 3 + 1e-6, `a 6 t route dissolves over ${remaining.toFixed(2)} t`);
    assert.ok(short.dissolveStartMs > 0);
});

// A fuller 2D canvas than withFakeCanvas: source rects, image data, so the
// collar and tint caches can build in node.
function withPixelCanvas(fn) {
    const make = () => {
        const canvas = { width: 0, height: 0, data: null };
        const ensure = () => {
            if (!canvas.data || canvas.data.length !== canvas.width * canvas.height * 4) canvas.data = new Uint8ClampedArray(canvas.width * canvas.height * 4);
        };
        canvas.getContext = () => ({
            drawImage(src, ...args) {
                ensure();
                const [sx, sy, sw, sh, dx, dy] = args.length >= 8 ? args : [0, 0, src.width, src.height, args[0] || 0, args[1] || 0];
                for (let y = 0; y < sh; y++) {
                    for (let x = 0; x < sw; x++) {
                        const tx = dx + x;
                        const ty = dy + y;
                        if (tx < 0 || ty < 0 || tx >= canvas.width || ty >= canvas.height) continue;
                        const si = ((sy + y) * src.width + sx + x) * 4;
                        const di = (ty * canvas.width + tx) * 4;
                        for (let c = 0; c < 4; c++) canvas.data[di + c] = src.data?.[si + c] ?? 0;
                    }
                }
            },
            getImageData(x = 0, y = 0, w = canvas.width, h = canvas.height) {
                ensure();
                const out = new Uint8ClampedArray(w * h * 4);
                for (let r = 0; r < h; r++) out.set(canvas.data.subarray(((y + r) * canvas.width + x) * 4, ((y + r) * canvas.width + x + w) * 4), r * w * 4);
                return { width: w, height: h, data: out };
            },
            createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
            fillRect() {},
            clearRect() {},
            putImageData(image, dx = 0, dy = 0) {
                ensure();
                for (let r = 0; r < image.height; r++) canvas.data.set(image.data.subarray(r * image.width * 4, (r + 1) * image.width * 4), ((dy + r) * canvas.width + dx) * 4);
            },
        });
        return canvas;
    };
    const previous = globalThis.document;
    globalThis.document = { createElement: make };
    try {
        return fn();
    } finally {
        if (previous === undefined) delete globalThis.document;
        else globalThis.document = previous;
    }
}

function solidStrip(key) {
    const frameWidth = 12;
    const height = 8;
    const width = frameWidth * 5;
    const image = { width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) };
    return { key, spriteId: key, direction: 'sw', image, frameWidth, frameHeight: height, frameOffset: 0, anchorX: 6, anchorY: 6, bowX: -1 };
}

test('fix: the waterline collar hugs only a whole hull at rest, and never pages from a dissolve', () => {
    withPixelCanvas(() => {
        const strip = solidStrip('collar-test@sw');
        const pose = { id: 'c', strip, frame: 0, x: 100, y: 200, bob: 0, alpha: 1, wake: null };
        const collarOf = p => hullRecords(p).find(record => record.id.startsWith('ground:collar:'));
        assert.ok(collarOf(pose), 'a whole moored hull keeps its collar');
        assert.equal(collarOf({ ...pose, collar: false }), undefined, 'a collar-less pose');
        assert.equal(collarOf({ ...pose, wake: { dirX: 1, dirY: 0, hold: 8, length: 30 } }), undefined, 'under way');
        const dissolving = collarOf({ ...pose, strip: bayerDissolveStrip(strip, 0.5), collar: true });
        assert.ok(dissolving, 'a scuttled hull dissolving where it lay');
        assert.equal(dissolving.pageable, false, 'its collar never pages either');
        assert.equal(collarOf(pose).pageable, undefined);
        // The Canvas fallback draws the collar on the same rule.
        const draws = (p) => {
            const calls = [];
            drawHullFallback({ save() {}, restore() {}, drawImage: (...args) => calls.push(args) }, p);
            const g = hullGeometry(p);
            // The collar is the one-row image laid under the waterline row.
            return calls.filter(args => args.length === 3 && args[0]?.height === 1 && args[2] === g.y + g.height).length;
        };
        assert.equal(draws(pose), 1);
        assert.equal(draws({ ...pose, collar: false }), 0);
    });
    // The renderer's poses: whole and docked keep it; dissolving over the
    // horizon, a pack ghost or the dissolving release sloop never do.
    const sprites = hullSprites();
    const harbor = new HarborTraffic({ sprites });
    const base = { id: 'pose', type: 'ship', project: '/w/phase0', branch: 'main', heading: 'sw', x: 400, y: 300, tailX: 400, tailY: 300 };
    assert.equal(harbor._motion._hullPose({ ...base, status: 'docked' }).collar, true);
    assert.equal(harbor._motion._hullPose({ ...base, status: 'departing', horizonProgress: 0.4 }).collar, false);
    assert.equal(harbor._motion._hullPose({ ...base, status: 'scuttling', scuttleElapsed: SCUTTLE_MS * 0.5 }).collar, true);
    assert.equal(harbor._motion._hullPose({ ...base, status: 'docked', ghost: true, launchAlpha: 1 }).collar, false);
    assert.equal(harbor._motion._hullPose({ ...base, status: 'docked', ghost: true, launchAlpha: 0.5 }).collar, false);
    harbor.dispose();
});

test('fix: every ship mark waits on its reveal step', () => {
    const harbor = new HarborTraffic({});
    const calls = new Set();
    const marks = [
        '_drawFallbackBoat', '_drawShipClassOverlay', '_drawRepoFlag', '_drawRepoShield', '_drawSquadBunting',
        '_drawReleaseConvoyLine', '_drawReleaseConvoyCue', '_drawRedSprayParticles', '_drawMistFade', '_drawMooringTick',
        '_drawRejectedCautionFlag', '_drawPullRequestPennant', '_drawChecksPassPennant', '_drawCollisionFlare',
        '_drawForceLeaseBanner', '_drawForceIncludesUnderline', '_drawSecondaryPennon', '_drawUntetheredFlag',
        '_drawDetachedHeadBand', '_drawAmendSuperscript', '_drawInboundCrates', '_drawCommitPennant',
        '_drawCompactGlyph', '_drawHoverCargoLabel',
    ];
    for (const name of marks) harbor._marks[name] = () => calls.add(name);
    harbor.checksStateForShip = () => ({ outcome: 'pass' });
    harbor.hoveredShipId = 'marked';
    const ctx = new Proxy({}, { get: (target, key) => (key in target ? target[key] : () => {}), set: (target, key, value) => { target[key] = value; return true; } });
    const ship = {
        id: 'marked', type: 'ship', project: '/w/phase0', branch: '', status: 'departing', x: 300, y: 300,
        convoy: { id: 'convoy', index: 1 }, convoyNext: { x: 320, y: 300 }, prShip: true, pushForce: 'includes',
        untetheredFlag: true, detachedHead: true, amendCount: 1, isInbound: true, inboundCargoCount: 2,
    };
    const whole = ['_drawCommitPennant', '_drawCompactGlyph', '_drawInboundCrates', '_drawHoverCargoLabel', '_drawReleaseConvoyLine', '_drawReleaseConvoyCue'];
    const flagged = ['_drawPullRequestPennant', '_drawChecksPassPennant', '_drawForceIncludesUnderline', '_drawUntetheredFlag', '_drawDetachedHeadBand', '_drawAmendSuperscript', '_drawRepoFlag'];
    const drawn = (horizonProgress) => {
        calls.clear();
        harbor._drawShip(ctx, { ...ship, horizonProgress }, 1);
        return calls;
    };
    // Step 4 (whole): every mark.
    let seen = drawn(0);
    for (const name of [...whole, ...flagged]) assert.ok(seen.has(name), `${name} missing on a whole hull`);
    // Step 3: flags and pennants, no plate, glyph, crates, label or convoy line.
    seen = drawn(0.1);
    for (const name of whole) assert.equal(seen.has(name), false, `${name} on reveal step 3`);
    for (const name of flagged) assert.ok(seen.has(name), `${name} missing on reveal step 3`);
    // Steps 2 and 1: none of them.
    for (const progress of [0.4, 0.7]) {
        seen = drawn(progress);
        for (const name of [...whole, ...flagged]) assert.equal(seen.has(name), false, `${name} on reveal step ${dissolveKeepLevel(progress) >> 2}`);
    }
    // A force-lease banner on a flagship-class hull follows the flags too.
    harbor.dispose();
});

test('fix: the ungraded overlay\'s tint cache stays bounded across dissolve levels', () => {
    const grade = {
        gain: [0.9, 0.95, 1], purkinje: [1, 1, 1], saturation: 1, exposure: 1, lift: [0, 0, 0], gamma: [1, 1, 1],
        shadowTint: [1, 1, 1], highlightTint: [1, 1, 1], faceMix: 0,
    };
    withPixelCanvas(() => {
        const ctx = { save() {}, restore() {}, drawImage() {} };
        for (let i = 0; i < 400; i++) {
            const canvas = { width: 2, height: 2, data: new Uint8ClampedArray(16).fill(200) };
            drawTideOverlayFallback(ctx, { canvas, textureKey: `tint-test-${i}` }, { ungradedOverlay: true, lightGrade: grade });
        }
        const strip = solidStrip('tint-hull@sw');
        for (const level of [0.75, 0.5, 0.25]) {
            drawHullFallback(ctx, { id: 't', strip: bayerDissolveStrip(strip, level), frame: 0, x: 50, y: 50, bob: 0, alpha: 1, wake: null }, { ungradedOverlay: true, lightGrade: grade });
        }
    });
    assert.ok(hullTintCacheSize() > 0);
    assert.ok(hullTintCacheSize() <= 96, `${hullTintCacheSize()} graded copies cached`);
});
