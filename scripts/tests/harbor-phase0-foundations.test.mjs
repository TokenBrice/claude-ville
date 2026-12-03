import test from 'node:test';
import assert from 'node:assert/strict';

import {
    BAYER4,
    bayerDissolveCacheSize,
    bayerDissolveStrip,
    hullHeadingDirection,
    hullRecords,
    hullStrip,
} from '../../claudeville/src/presentation/character-mode/HarborHulls.js';
import {
    CAST_OFF_MS,
    DEPARTURE_DISSOLVE_TILES,
    DEPARTURE_WAKE_TAIL_MS,
    PUSH_SUMMARY_WINDOW_MS,
    departureTimeAtDistance,
    departureTimeline,
    dissolveKeepLevel,
    historicalReplayClock,
    planDepartureVoyage,
    reduceHarborTrafficState,
    sampleDepartureDistance,
} from '../../claudeville/src/presentation/character-mode/HarborState.js';
import { CAST_OFF_MS as TRAFFIC_CAST_OFF_MS, HarborTraffic } from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import { HARBOR_SAIL_MAX_MS, HARBOR_SAIL_MIN_MS, harborSailCruiseSpeed } from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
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
        // The dissolve starts exactly DEPARTURE_DISSOLVE_TILES before the end of the same distance function.
        const at = timeline.dissolveStartAt - timeline.castOffEndAt;
        assert.ok(Math.abs(sampleDepartureDistance(voyage, at) - (30 - DEPARTURE_DISSOLVE_TILES)) < 1e-6);
    }
    assert.equal(PUSH_SUMMARY_WINDOW_MS, VILLAGE_PUSH_FAILURE_WINDOW_MS);
});

test('0.1: the duration clamp applies to the inner cruise only', () => {
    // A long open-sea leg past an inner run is never compressed into the window.
    const voyage = planDepartureVoyage({ routeLength: 64, offshoreTransitionDistance: 10, speed: 0.7, offshoreSpeedScale: 1 });
    assert.ok(voyage.innerDurationMs >= HARBOR_SAIL_MIN_MS && voyage.innerDurationMs <= HARBOR_SAIL_MAX_MS);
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
        assert.match(ship.departExitId, /^horizon\./);
        assert.ok(ship.departRouteLength > 0);
        assert.equal(ship.offshoreTransitionDistance, ship.departRouteLength);
        assert.equal(ship.innerDurationMs + ship.offshoreDurationMs, ship.departMsOverride);
        assert.equal(ship.visualEndAt, timeline.visualEndAt);
        assert.equal(ship.retireAt, timeline.visualEndAt);
        assert.equal(ship.castOffEndAt, ship.departStartedAt + CAST_OFF_MS);
        assert.equal(ship.dissolveStartAt, timeline.dissolveStartAt);
        // The renderer draws it to its last texel and not a frame past it.
        const live = harbor._shipDrawable({ ...ship }, timeline.visualEndAt - 200);
        assert.ok(live?.payload, 'still drawn just before its end');
        const pose = harbor._hullPose(live.payload);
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
    assert.ok(harbor.latestScreenSummary(lastEnd + 2 * S));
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
    const batchFailures = (now) => [...harbor.state.batches.values()].filter(item => item.status === 'failed' && harbor._batchSummaryAge(item, now) <= PUSH_SUMMARY_WINDOW_MS).length;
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
    const cargo = harbor.state.batches.get('push-batch:push').shipCount;
    harbor.setMotionScale(0);
    harbor.reconcile(agents, T + 2 * S);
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

test('0.5: the first leg keeps a constant heading through distance 0.4', () => {
    const { harbor } = departureScenario({ branches: 1, perBranch: 1 });
    const ship = [...harbor.state.ships.values()].find(item => item.status === 'departing');
    const timeline = departureTimeline(ship);
    let samples = 0;
    let first = null;
    for (let t = timeline.castOffEndAt; t < timeline.castOffEndAt + 4000; t += 20) {
        const drawable = harbor._shipDrawable({ ...ship }, t);
        const { x, y, tailX, tailY } = drawable.payload;
        const hx = x - tailX;
        const hy = y - tailY;
        const length = Math.hypot(hx, hy);
        assert.ok(length > 5, `heading dropped to ${length.toFixed(2)} px at +${t - timeline.castOffEndAt} ms`);
        first ||= { hx: hx / length, hy: hy / length };
        samples++;
    }
    assert.ok(samples > 100 && first);
    harbor.dispose();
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
    const sail = harbor._releaseSails.get('v1.0.0');
    // The route is measured in ground tiles.
    assert.ok(sail.length > 5 && sail.length < 200, `route ${sail.length} tiles`);
    // At the slip: bow along the first leg, revealing with its lamps out.
    const arriving = harbor._releaseSailDrawable(sail, now + 10).payload;
    assert.equal(arriving.heading, hullHeadingDirection(sail.lead.x, sail.lead.y));
    // (An authored, unmirrored view: node cannot bake a mirrored lamp strip.)
    const arrivingPose = harbor._hullPose({ ...arriving, heading: 'sw' });
    assert.ok(arrivingPose.reveal < 1);
    assert.equal(arrivingPose.lamps, null);
    const whole = harbor._hullPose({ ...harbor._releaseSailDrawable(sail, now + 2000).payload, heading: 'sw' });
    assert.equal(whole.reveal, 1);
    assert.ok(whole.lamps, 'lit once whole');
    harbor.endReleaseSail('v1.0.0', now + 2000);
    const headings = new Set();
    let previous = null;
    let dissolving = false;
    for (let t = 2000; t < 200_000; t += 100) {
        const drawable = harbor._releaseSailDrawable(sail, now + t);
        if (!drawable) break;
        const payload = drawable.payload;
        const hx = payload.x - payload.tailX;
        const hy = payload.y - payload.tailY;
        assert.ok(Math.hypot(hx, hy) > 1, `tangent dropped out at +${t} ms`);
        if (t > 2100) assert.equal(payload.heading, hullHeadingDirection(hx, hy, previous?.heading), `heading off the tangent at +${t} ms`);
        headings.add(payload.heading);
        const pose = harbor._hullPose({ ...payload, heading: 'sw' });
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
