// Phase 1 Wave 1B — the harbor renderer's half of the Phase 1 plan:
// 1.2 FP-1b (a fast hull in view holds 60 Hz), 1.3 the 3-step V-wake taper
// and the lazy dissolve pre-build, 1.4 the force pennant on every hull
// class, 1.5 the cast-off beat, the queued summary cards and the quiet
// offshore farewell, and 1.6 the sea-entry reveal and the `exiting` cutter.
import test from 'node:test';
import assert from 'node:assert/strict';

import { HarborTraffic } from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import {
    SCREEN_SUMMARY_MS,
    inboundExitTimeline,
} from '../../claudeville/src/presentation/character-mode/HarborState.js';
import {
    bayerDissolveLevelReady,
    hullGeometry,
    prebuildBayerDissolveLevel,
    wakeStamp,
} from '../../claudeville/src/presentation/character-mode/HarborHulls.js';
import {
    claimMajorMoment,
    holdSuccessGrammar,
    resetMomentLedger,
} from '../../claudeville/src/presentation/character-mode/EffectStamps.js';
import { FAST_VESSEL_PX_PER_FRAME } from '../../claudeville/src/presentation/character-mode/FramePacing.js';
import { toWorld } from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import { commitEvent, pushEvent, simulateHarbor } from './support/harbor-sim.mjs';

const S = 1000;

// A recording 2D context (every unknown call logged with its fill).
function anyCtx() {
    const calls = [];
    const state = {
        calls,
        font: '',
        fillStyle: '',
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        measureText: text => ({ width: String(text).length * 7 }),
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        save() {},
        restore() {},
    };
    return new Proxy(state, {
        get(target, key) {
            if (key in target) return target[key];
            if (typeof key === 'symbol') return undefined;
            return (...args) => { calls.push([key, ...args, target.fillStyle]); };
        },
        set(target, key, value) {
            target[key] = value;
            return true;
        },
    });
}
const textsOf = ctx => ctx.calls.filter(([method]) => method === 'fillText').map(([, text]) => String(text));

// A fake DOM canvas for HarborHulls' caches (wake stamps, dissolve masks).
function withFakeCanvas(fn) {
    const previous = globalThis.document;
    let made = 0;
    globalThis.document = {
        createElement() {
            made++;
            const canvas = {
                width: 0,
                height: 0,
                getContext: () => ({
                    globalAlpha: 1,
                    fillStyle: '',
                    fillRect() {},
                    drawImage() {},
                    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }),
                    putImageData() {},
                }),
            };
            return canvas;
        },
    };
    try {
        return fn(() => made);
    } finally {
        if (previous === undefined) delete globalThis.document;
        else globalThis.document = previous;
    }
}

// One repo: commits, then a push; a second repo's pull for the inbound
// arrival and its `exiting` sail-out.
function pushScenario({ force = null } = {}) {
    const agents = [{ project: '/w/p1-traffic' }, { project: '/w/p1-inbound' }];
    const plan = [];
    for (let c = 0; c < 4; c++) plan.push({ at: 500 + c * 1500, agent: 0, event: commitEvent(`p1-${force || 'plain'}-${c}`) });
    plan.push({ at: 10_000, agent: 0, event: { ...pushEvent(`push-p1-${force || 'plain'}`), ...(force ? { force } : {}) } });
    plan.push({ at: 2_000, agent: 1, event: { id: `pull-p1-${force || 'plain'}`, type: 'pull', remote: 'origin', branch: 'main', targetRef: 'main', refspec: 'main', success: true, exitCode: 0 } });
    return { agents, plan };
}

// ─── 1.2 FP-1b ──────────────────────────────────────────────────────────────

test('1.2 FP-1b: a fast hull in view holds 60 Hz; moored, off-screen and reduced motion do not', () => {
    const probes = { moored: [], sailing: [], away: [], tight: [] };
    // The push alone (no inbound cutter): every hull moored before it.
    const scenario = pushScenario();
    scenario.plan = scenario.plan.filter(step => step.agent === 0);
    simulateHarbor({
        ...scenario,
        durationMs: 60_000,
        dt: 50,
        onFrame({ harbor, t, items }) {
            const departing = items.filter(item => item.status === 'departing' && item.pose);
            if (t >= 8_000 && t < 10_000 && t % 500 === 0) {
                assert.ok(items.length > 0 && items.every(item => item.status === 'docked'));
                probes.moored.push(harbor.hasFastVisibleHull({ left: -4000, top: -4000, right: 4000, bottom: 4000, zoom: 3 }));
            }
            if (t < 20_000 || t > 40_000 || !departing.length || t % 1000) return;
            const lead = departing[0];
            const g = hullGeometry(lead.pose);
            const around = { left: g.x - 100, top: g.y - 100, right: g.x + g.width + 100, bottom: g.y + g.height + 100 };
            probes.sailing.push(harbor.hasFastVisibleHull({ ...around, zoom: 2 }));
            probes.tight.push(harbor.hasFastVisibleHull({ ...around, zoom: 2 }, { thresholdPxPerFrame: 1e6 }));
            probes.away.push(harbor.hasFastVisibleHull({ left: g.x + 5000, top: g.y + 5000, right: g.x + 6000, bottom: g.y + 6000, zoom: 2 }));
            // Reduced motion: never.
            harbor.motionScale = 0;
            assert.equal(harbor.hasFastVisibleHull({ ...around, zoom: 2 }), false, 'reduced motion holds nothing');
            harbor.motionScale = 1;
        },
    });
    assert.ok(probes.sailing.length > 5, 'sampled the voyage');
    assert.ok(probes.sailing.every(Boolean), `a sailing hull in view at z2 exceeds ${FAST_VESSEL_PX_PER_FRAME} px/frame`);
    assert.ok(probes.tight.every(value => value === false), 'a threshold it never reaches holds nothing');
    assert.ok(probes.away.every(value => value === false), 'a hull out of view holds nothing');
    assert.ok(probes.moored.length > 0 && probes.moored.every(value => value === false), 'a moored fleet holds nothing');
    const empty = new HarborTraffic({});
    assert.equal(empty.hasFastVisibleHull({ left: 0, top: 0, right: 2000, bottom: 2000, zoom: 3 }), false, 'nothing moves in an empty harbor');
    empty.dispose();
});

// ─── 1.3 wake taper and dissolve pre-build ──────────────────────────────────

test('1.3: the V wake tapers 3 → 2 → 1 with the dissolve and is gone on its last step', () => {
    const { tracks } = simulateHarbor({ ...pushScenario(), durationMs: 120_000, dt: 33 });
    const seen = new Set();
    for (const track of tracks.values()) {
        for (const s of track) {
            if (s.status !== 'departing' && s.status !== 'exiting') continue;
            assert.equal(s.taperStep, s.revealStep >= 4 ? 3 : Math.max(0, s.revealStep - 1), `taper on reveal ${s.revealStep}`);
            if (s.wakeTaper) {
                assert.equal(s.wakeTaper, s.taperStep);
                seen.add(s.wakeTaper);
            }
            if (s.revealStep <= 1) assert.equal(s.wakeTaper, 0, 'no wake on the last dissolve step');
        }
    }
    for (const step of [3, 2, 1]) assert.ok(seen.has(step), `taper step ${step} drawn`);
});

test('1.3: wake stamps key on their taper step; step 0 draws none', () => {
    withFakeCanvas(() => {
        const full = wakeStamp(1, 0.5, 64, 40, 3);
        const two = wakeStamp(1, 0.5, 64, 40, 2);
        const one = wakeStamp(1, 0.5, 64, 40, 1);
        assert.ok(full && two && one);
        assert.notEqual(full.key, two.key);
        assert.notEqual(two.key, one.key);
        assert.equal(wakeStamp(1, 0.5, 64, 40).key, full.key, 'omitted taper is the full wake');
        assert.equal(wakeStamp(1, 0.5, 64, 40, 0), null);
        assert.equal(wakeStamp(1, 0.5, 64, 40, 2), two, 'cached per step');
    });
});

test('1.3: the dissolve masks pre-build lazily, one per call, then stop', () => {
    withFakeCanvas((made) => {
        const strip = { image: { width: 32, height: 16 }, frameWidth: 16, anchorX: 8, anchorY: 12, key: 'p1-prebuild' };
        for (const keep of [12, 8, 4]) assert.equal(bayerDissolveLevelReady(strip, keep), false);
        const before = made();
        assert.equal(prebuildBayerDissolveLevel(strip), true);
        assert.equal(made() - before, 1, 'one mask per call');
        assert.equal(bayerDissolveLevelReady(strip, 12), true);
        assert.equal(bayerDissolveLevelReady(strip, 8), false);
        assert.equal(prebuildBayerDissolveLevel(strip), true);
        assert.equal(prebuildBayerDissolveLevel(strip), true);
        assert.equal(prebuildBayerDissolveLevel(strip), false, 'all three built');
        for (const keep of [12, 8, 4]) assert.equal(bayerDissolveLevelReady(strip, keep), true);

        // The harbor builds at most one mask per frame, only for a leaving
        // hull within its last tiles.
        const harbor = new HarborTraffic({});
        const fresh = () => ({ image: { width: 32, height: 16 }, frameWidth: 16, anchorX: 8, anchorY: 12 });
        const leaving = { status: 'departing', remainingTiles: 6 };
        assert.equal(harbor._prebuildDissolve({ status: 'departing', remainingTiles: 20 }, fresh()), false, 'not yet');
        assert.equal(harbor._prebuildDissolve({ status: 'docked', remainingTiles: 1 }, fresh()), false);
        assert.equal(harbor._prebuildDissolve(leaving, fresh()), true);
        assert.equal(harbor._prebuildDissolve({ status: 'exiting', remainingTiles: 2 }, fresh()), false, 'one per frame');
        harbor.advance(16);
        assert.equal(harbor._prebuildDissolve({ status: 'exiting', remainingTiles: 2 }, fresh()), true, 'next frame');
        harbor.dispose();
    });
});

// ─── 1.4 force pennants ─────────────────────────────────────────────────────

test('1.4: every force flag flies its pennant on every hull class until the flags dissolve', () => {
    const harbor = new HarborTraffic({});
    const classes = new Set();
    const ctx = anyCtx();
    for (const force of [true, 'lease', 'includes']) {
        for (const visualPackSize of [1, 2, 5, 10, 20, 30, 40, 50]) {
            for (const repoDockCount of [1, 3, 4, 6, 8, 12]) {
                const calls = [];
                harbor._drawForcePennant = (c, ship, zoom, shipClass) => { calls.push(shipClass.key); classes.add(shipClass.key); };
                harbor._drawForceIncludesUnderline = () => calls.push('underline');
                const ship = {
                    id: `f-${force}-${visualPackSize}-${repoDockCount}`, type: 'ship', project: '/w/force', branch: 'main', status: 'departing',
                    x: 300, y: 300, pushForce: force, visualPackSize, repoDockCount, repoTotalDockCount: repoDockCount, squadShipCount: repoDockCount,
                };
                harbor._drawShip(ctx, { ...ship, horizonProgress: 0 }, 1);
                assert.equal(calls.filter(call => call !== 'underline').length, 1, `${force} pennant on ${ship.id}`);
                assert.equal(calls.includes('underline'), force === 'includes');
                // Dissolved past its flags (reveal step 2): no pennant.
                calls.length = 0;
                harbor._drawShip(ctx, { ...ship, horizonProgress: 0.5 }, 1);
                assert.equal(calls.length, 0, 'no pennant once the flags dissolve');
            }
        }
    }
    for (const key of ['skiff', 'stack5', 'stack50']) assert.ok(classes.has(key), `${key} flies the force pennant`);
    harbor.dispose();
});

test('1.4: a force push sails its full corridor at its boosted clock: no red spray, whirlpool or sink', () => {
    for (const force of [true, 'lease', 'includes']) {
        const { tracks, harbor } = simulateHarbor({ ...pushScenario({ force }), durationMs: 120_000, dt: 50 });
        const sailed = [...tracks.values()].filter(track => track.some(s => s.status === 'departing'));
        assert.ok(sailed.length > 0, `${force}: a hull sailed`);
        for (const track of sailed) {
            assert.ok(track.some(s => s.revealStep > 0 && s.revealStep < 4), `${force}: dissolves on the Bayer order`);
            assert.ok(track.every(s => s.poseHasSink === false));
            const last = track[track.length - 1];
            assert.ok(last.tileY < 0 || last.tileX > 39, `${force}: out to open sea, not a short fixed run`);
        }
        assert.equal(typeof harbor._drawRedSprayParticles, 'undefined');
        assert.equal(typeof harbor._drawMistFade, 'undefined');
        assert.equal(typeof harbor._drawFinaleEffect, 'undefined');
        harbor.dispose();
    }
});

// ─── 1.5 the cast-off beat, queued cards, the farewell ──────────────────────

function syntheticBatch(harbor, id, startedAt, extra = {}) {
    const batch = { id, project: `/w/${id}`, branch: 'main', status: 'success', startedAt, shipIds: [], shipCount: 2, cargoCount: 2, sequence: startedAt, sealedOriginPoints: [{ x: 1000, y: 600, shipId: `${id}-a` }], ...extra };
    harbor.state.batches.set(id, batch);
    return batch;
}

test('1.5: the cast-off beat fires at cast-off, one per batch, at most 4 at once', () => {
    resetMomentLedger();
    const harbor = new HarborTraffic({});
    const T = 5_000_000;
    syntheticBatch(harbor, 'b1', T);
    let moments = harbor.castOffMoments(T + 10);
    assert.equal(moments.length, 1);
    assert.equal(moments[0].phase.phase, 'anticipation', 'at once: anticipation');
    assert.equal(harbor.castOffMoments(T + 245).at(0)?.phase.phase, 'peak');
    assert.equal(harbor.castOffMoments(T + 600).at(0)?.phase.phase, 'follow');
    assert.equal(harbor.castOffMoments(T + 1500).at(0)?.phase.phase, 'residue');
    assert.equal(harbor.castOffMoments(T + 5000).length, 0, 'done after its residue');
    for (let i = 2; i <= 7; i++) syntheticBatch(harbor, `b${i}`, T + 6000 + i);
    moments = harbor.castOffMoments(T + 6020);
    assert.equal(moments.length, 4, 'at most 4 at once');
    assert.deepEqual(moments.map(m => m.batch.id), ['b7', 'b6', 'b5', 'b4'], 'newest first');
    harbor.dispose();
});

test('1.5: a standing failure skips to residue; a release or a Major moment drops the beat, never the card', () => {
    resetMomentLedger();
    const T = 6_000_000;
    {
        const harbor = new HarborTraffic({});
        syntheticBatch(harbor, 'held', T);
        holdSuccessGrammar('p1-test-failure', 60_000);
        const [moment] = harbor.castOffMoments(T + 10);
        assert.equal(moment.phase.phase, 'residue', 'no anticipation or cream peak under a standing failure');
        assert.equal(harbor.castOffMoments(T + 245)[0].phase.phase, 'residue');
        assert.equal(harbor.latestScreenSummary(T + 10)?.id, 'held', 'the card shows at once');
        resetMomentLedger();
        harbor.dispose();
    }
    {
        const harbor = new HarborTraffic({});
        syntheticBatch(harbor, 'tagged', T);
        harbor.state.pushEvents.set('tagged', { id: 'tagged', batchId: 'tagged', tag: 'v1.2.0' });
        syntheticBatch(harbor, 'tag-ref', T, { targetRef: 'refs/tags/v1.2.1' });
        assert.equal(harbor.castOffMoments(T + 10).length, 0, 'a release push has no cast-off beat');
        assert.equal(harbor.queuedScreenSummaries(T + 10).length, 2, 'its card stays');
        harbor.dispose();
    }
    {
        const harbor = new HarborTraffic({});
        syntheticBatch(harbor, 'crowned', T);
        assert.ok(claimMajorMoment('p1-test-crown', 60_000));
        assert.equal(harbor.castOffMoments(T + 10).length, 0, 'a live Major moment owns the stage');
        assert.equal(harbor.latestScreenSummary(T + 10)?.id, 'crowned');
        resetMomentLedger();
        harbor.dispose();
    }
    {
        const harbor = new HarborTraffic({});
        syntheticBatch(harbor, 'old', T - 60_000, { replayed: true });
        syntheticBatch(harbor, 'failed', T, { status: 'failed' });
        assert.equal(harbor.castOffMoments(T + 10).length, 0, 'no beat for a replay or a failure');
        assert.deepEqual(harbor.queuedScreenSummaries(T + 10).map(b => b.id), ['failed'], 'a replay shows no card');
        harbor.dispose();
    }
});

test('1.5: off-screen beats fold into one edge plate, never on a Pure Stage', () => {
    resetMomentLedger();
    const harbor = new HarborTraffic({});
    const T = 7_000_000;
    for (let i = 0; i < 3; i++) syntheticBatch(harbor, `edge-${i}`, T + i);
    const queued = [];
    harbor._drawCastOff = (ctx, moment) => ({ anchor: { mode: 'edge', id: moment.batch.id }, peak: false });
    const original = HarborTraffic.prototype._drawCastOffs;
    // Count the plates through the module's queue: the word carries the count.
    harbor._drawCastOffs = function (ctx, zoom, now) {
        const moments = this.castOffMoments(now);
        queued.push(moments.length);
        return original.call(this, ctx, zoom, now);
    };
    harbor._drawCastOffs(anyCtx(), 1, T + 10);
    assert.deepEqual(queued, [3]);
    const body = String(original);
    assert.match(body, /!postcardFrame\(\) && !this\._theatreMode/);
    assert.match(body, /`\$\{edges\.length\} PUSHES`/);
    harbor.dispose();
});

test('1.5: queued summary cards: desktop 3 + `+N more`, /m/ 1 + count above the sheet, clear of reserved rects', () => {
    resetMomentLedger();
    const harbor = new HarborTraffic({});
    const T = 8_000_000;
    for (let i = 0; i < 5; i++) syntheticBatch(harbor, `card-${i}`, T + i * 100, { cargoCount: i + 1, shipCount: 9 });
    const viewport = { width: 1280, height: 720 };
    const camera = { worldToScreen: (x, y) => ({ x: x * 0.5, y: y * 0.5 }) };
    const rects = (ctx) => ctx.calls.filter(([method, , , w, h]) => method === 'fillRect' && w >= 160 && h === 82);
    const reserved = [{ left: 0, top: 0, right: 1280, bottom: 60 }, { left: 900, top: 0, right: 1280, bottom: 720 }];
    const desktop = anyCtx();
    harbor.drawScreenSummary(desktop, viewport, camera, T + 1000, { reserved, mobile: false });
    const texts = textsOf(desktop);
    assert.equal(texts.filter(text => / pushed$/.test(text)).length, 3, 'three cards');
    assert.ok(texts.includes('+2 more'), 'and the overflow line');
    // Newest first, each its frozen cargo count (never the live hull count).
    assert.ok(texts.includes('5 commits pushed') && texts.includes('4 commits pushed') && texts.includes('3 commits pushed'));
    const boxes = rects(desktop).map(([, x, y, w, h]) => ({ left: x, top: y, right: x + w, bottom: y + h }));
    const panels = boxes.filter((box, index) => index % 2 === 1);
    for (const box of panels) {
        for (const rect of reserved) {
            assert.ok(!(box.left < rect.right && box.right > rect.left && box.top < rect.bottom && box.bottom > rect.top), 'a card under reserved chrome');
        }
    }
    for (let i = 0; i < panels.length; i++) {
        for (let j = i + 1; j < panels.length; j++) {
            const a = panels[i];
            const b = panels[j];
            assert.ok(!(a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top), 'stacked cards never overlap');
        }
    }
    const mobile = anyCtx();
    harbor.drawScreenSummary(mobile, { width: 390, height: 760 }, camera, T + 1000, { reserved: [], mobile: true });
    const mobileTexts = textsOf(mobile);
    assert.equal(mobileTexts.filter(text => / pushed$/.test(text)).length, 1, 'one card on /m/');
    assert.ok(mobileTexts.includes('+4 more'));
    for (const [, , y, , h] of mobile.calls.filter(([method]) => method === 'fillRect')) {
        assert.ok(y + h <= Math.floor(760 * 0.44), 'every card texel above the 56 % fleet sheet');
    }
    // Theatre: nothing at all.
    harbor.setTheatreMode(true);
    const stage = anyCtx();
    harbor.drawScreenSummary(stage, viewport, camera, T + 1000, { reserved: [] });
    assert.equal(stage.calls.length, 0);
    harbor.setTheatreMode(false);
    // Past its window from the cast-off, the oldest goes first.
    assert.equal(harbor.queuedScreenSummaries(T + SCREEN_SUMMARY_MS + 50).length, 4);
    harbor.dispose();
});

test('1.5: a real push: the card and the beat start at cast-off from a frozen slip, the farewell where the last hull dissolved', () => {
    resetMomentLedger();
    let origin = null;
    let castOff = null;
    let card = null;
    const { harbor, tracks } = simulateHarbor({
        ...pushScenario(),
        durationMs: 120_000,
        dt: 33,
        onFrame({ harbor, now }) {
            const batch = harbor.state.batches.get('push-batch:push-p1-plain');
            if (!batch) return;
            const at = harbor._batchOrigin(batch, now);
            origin ||= { ...at };
            assert.deepEqual(at, origin, 'the slip never moves');
            castOff ||= harbor.castOffMoments(now)[0]?.phase.phase || null;
            card ||= harbor.latestScreenSummary(now)?.id || null;
        },
    });
    assert.equal(castOff, 'anticipation', 'the beat starts with the cast-off');
    assert.equal(card, 'push-batch:push-p1-plain', 'the card shows from the cast-off');
    // The slip is where the fleet lay, not out at sea.
    const sailed = [...tracks.values()].filter(track => track.some(s => s.pushEventId === 'push-p1-plain' && s.status === 'departing'));
    const firstSail = sailed.map(track => track.find(s => s.status === 'departing'));
    const mean = firstSail.reduce((acc, s) => ({ x: acc.x + s.x / firstSail.length, y: acc.y + s.y / firstSail.length }), { x: 0, y: 0 });
    assert.ok(Math.hypot(origin.x - mean.x, origin.y - mean.y) < 80, `slip origin ${Math.round(origin.x)},${Math.round(origin.y)} vs fleet ${Math.round(mean.x)},${Math.round(mean.y)}`);
    harbor.dispose();
});

test('1.5: the quiet farewell plays at the offshore dissolve point for its window, never at the slip', () => {
    let farewells = [];
    const lastSeen = new Map();
    simulateHarbor({
        ...pushScenario(),
        durationMs: 120_000,
        dt: 33,
        onFrame({ harbor, now, items }) {
            for (const item of items) if (item.status === 'departing') lastSeen.set(item.id, { x: item.x, y: item.y, t: now });
            for (const effect of harbor.activeFinaleEffects(now)) farewells.push({ ...effect, now });
        },
    });
    assert.ok(farewells.length > 0, 'a farewell played');
    for (const effect of farewells) {
        const last = lastSeen.get(effect.id);
        assert.ok(last, `${effect.id} was drawn`);
        assert.ok(effect.now >= effect.endAt && effect.now - effect.endAt <= 900, 'inside its window');
        assert.ok(Math.hypot(effect.x - last.x, effect.y - last.y) < 12, 'where the hull was last drawn');
        assert.ok(effect.x > 1100 || effect.y < 300, `offshore (${Math.round(effect.x)}, ${Math.round(effect.y)})`);
    }
    // Reduced motion: none.
    const harbor = new HarborTraffic({});
    harbor._farewells.set('x', { x: 1, y: 1, hx: 1, hy: 0, endAt: 100 });
    harbor.setMotionScale(0);
    assert.equal(harbor.activeFinaleEffects(150).length, 0);
    harbor.dispose();
});

test('1.5: a rejected or cancelled push marks its start, never the map edge', () => {
    for (const status of ['rejected', 'cancelled']) {
        let origin = null;
        let start = null;
        simulateHarbor({
            agents: [{ project: `/w/p1-${status}` }],
            plan: [
                { at: 500, agent: 0, event: commitEvent(`r-${status}-1`) },
                { at: 1500, agent: 0, event: commitEvent(`r-${status}-2`) },
                { at: 8000, agent: 0, event: pushEvent(`push-${status}`, status) },
            ],
            durationMs: 12_000,
            dt: 50,
            onFrame({ harbor, now }) {
                const batch = harbor.state.batches.get(`push-batch:push-${status}`);
                if (!batch || origin) return;
                origin = harbor._batchOrigin(batch, now);
                const ships = batch.shipIds.map(id => harbor.state.ships.get(id)).filter(Boolean);
                const tiles = ships.map(ship => harbor._shipStartTile(ship)).map(tile => toWorld(tile.tileX, tile.tileY));
                start = tiles.reduce((acc, p) => ({ x: acc.x + p.x / tiles.length, y: acc.y + p.y / tiles.length }), { x: 0, y: 0 });
            },
        });
        assert.ok(origin && start, status);
        assert.ok(Math.hypot(origin.x - start.x, origin.y - start.y) < 1e-6, `${status}: its start tile`);
    }
});

// ─── 1.6 sea entries and exits ──────────────────────────────────────────────

test('1.6: a sea entry rises on the reveal; a moored PR crossing to its quay stays whole', () => {
    const harbor = new HarborTraffic({});
    const base = { id: 'in', type: 'ship', project: '/w/in', status: 'arriving', isInbound: true, horizonProgress: 0.9, x: 0, y: 0 };
    assert.ok(harbor._shipRevealLevel({ ...base, arrivingKind: 'fetch', seaEntry: true }) < 16);
    assert.ok(harbor._shipRevealLevel({ ...base, arrivingKind: 'pr-merge', seaEntry: true }) < 16, 'an unmatched merge comes from the sea');
    assert.equal(harbor._shipRevealLevel({ ...base, arrivingKind: 'pr-merge', seaEntry: false, prFromTile: { tileX: 38, tileY: 13 } }), 16);
    assert.equal(harbor._shipRevealLevel({ ...base, arrivingKind: 'pr-merge', fromSea: false }), 16);
    assert.equal(harbor._shipRevealLevel({ ...base, arrivingKind: 'pr-merge', prFromTile: { tileX: 38, tileY: 13 } }), 16, 'legacy: a moored merge');
    harbor.dispose();
});

test('1.6: an expired pull cutter weighs anchor and sails out as `exiting`, dissolving at the end of its route', () => {
    const { tracks, harbor } = simulateHarbor({ ...pushScenario(), durationMs: 150_000, dt: 50 });
    const inbound = [...tracks.entries()].find(([id]) => id.startsWith('inbound:'));
    assert.ok(inbound, 'no inbound hull');
    const [, track] = inbound;
    assert.ok(track.some(s => s.status === 'arriving' && s.revealStep < 4), 'it rose out of the sea');
    const exiting = track.filter(s => s.status === 'exiting');
    assert.ok(exiting.length > 20, 'it sailed out as exiting');
    const weighing = exiting.filter(s => s.phase === 'weighing');
    const sailing = exiting.filter(s => s.phase === 'exiting');
    assert.ok(weighing.length > 0, 'it weighed anchor first');
    const from = weighing[0];
    for (const s of weighing) assert.ok(Math.hypot(s.x - from.x, s.y - from.y) < 6, 'holding at its mooring while weighing');
    const far = Math.max(...sailing.map(s => Math.hypot(s.x - from.x, s.y - from.y)));
    assert.ok(far > 200, `it sailed off (${far.toFixed(0)} px), never parked at its mooring`);
    assert.ok(sailing.some(s => s.revealStep > 0 && s.revealStep < 4), 'dissolving at the end');
    assert.ok(sailing.some(s => s.wakeTaper === 3), 'with a wake under way');
    // No stopgap: the reducer never parks it on a departure slip.
    const live = [...harbor.state.ships.values()].find(ship => ship.status === 'exiting');
    if (live) {
        assert.equal(live.departFromTile, undefined);
        assert.ok(inboundExitTimeline(live));
    }
    harbor.dispose();
});
