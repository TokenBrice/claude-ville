import test from 'node:test';
import assert from 'node:assert/strict';
import { createLoneCloudPose, loneCloudPose, LONE_CLOUD_RADIUS } from '../../claudeville/src/presentation/character-mode/CloudShadowCourses.js';
import { createAmbientScheduler, ambientDebugSnapshot } from '../../claudeville/src/presentation/character-mode/AmbientEvents.js';
import { resolveAtmosphereCourses } from '../../claudeville/src/presentation/character-mode/gpu/GpuFrameState.js';
import { POST_FX_LEVELS } from '../../claudeville/src/presentation/character-mode/postfx/PostFxLadder.js';

// Nearly cloudless sky in the lone-cloud band [0.02, 0.04] now that normal
// clear skies (cover >= 0.04) cast sparse cloud-shadow courses (relaxed 2026-11-23).
const FAIR = Object.freeze({ type: 'clear', nextType: 'clear', cloudCover: 0.03, windX: 0.35, transitionProgress: 0.4 });
const DAY = Object.freeze({ weather: FAIR, phase: 'day', season: 'autumn', motionScale: 1, level: 0, calm: false });
const scheduler = createAmbientScheduler();
const start = new Date(2026, 9, 9, 12).getTime();
let event;
let now;
for (let t = start; t < start + 3600000; t += 10000) {
    const candidate = scheduler.at(t, DAY).frequent;
    if (candidate?.kind === 'lone-cloud' && t >= candidate.startMs && t < candidate.endMs) {
        event = candidate;
        now = t;
        break;
    }
}
assert.ok(event, 'the pinned fair hour contains a lone-cloud event');

function frame(ctx = DAY, level = POST_FX_LEVELS.FULL, reducedMotion = false) {
    const active = scheduler.at(now, ctx).frequent;
    const pose = loneCloudPose(active, now, ctx.weather);
    return resolveAtmosphereCourses(level, { zoom: 1 }, {
        atmosphere: { weather: ctx.weather }, loneCloud: pose, motionScale: ctx.motionScale,
        reducedMotion, timeMs: now,
    }, { cloudShadow: ctx.phase === 'night' || ctx.weather.cloudCover >= 0.85 ? 0 : 1 });
}

test('lone pose is caller-owned, event-bounded and deterministic', () => {
    const out = createLoneCloudPose();
    assert.equal(out.active, false);
    assert.equal(loneCloudPose(event, now, FAIR, out), out);
    assert.equal(out.active, true);
    assert.deepEqual(out, loneCloudPose(event, now, FAIR));
    assert.equal(loneCloudPose(null, now, FAIR, out).active, false);
    assert.equal(loneCloudPose({ ...event, kind: 'gull-fishing-run' }, now, FAIR).active, false);
    assert.equal(loneCloudPose(event, event.startMs - 1, FAIR).active, false);
    assert.equal(loneCloudPose(event, event.endMs, FAIR).active, false);
    assert.equal(loneCloudPose({ ...event, endMs: event.startMs }, now, FAIR).active, false);
});

test('lone cloud forms and dissolves in three held radius courses', () => {
    const sizes = [0, 8000, 16000].map(dt => loneCloudPose(event, event.startMs + dt, FAIR).radius);
    assert.deepEqual(sizes, [0.55, 0.8, 1].map(scale => Math.round(LONE_CLOUD_RADIUS * scale)));
    assert.equal(loneCloudPose(event, event.endMs - 1, FAIR).radius, sizes[0]);
    assert.notDeepEqual(loneCloudPose(event, event.startMs + 16000, FAIR), loneCloudPose(event, event.startMs + 17000, FAIR));
});

test('clear daytime lone-cloud event reaches the two-course GPU branch deterministically', () => {
    const courses = frame();
    assert.equal(courses.courses, 2);
    assert.ok(courses.lone[2] > 0);
    assert.equal(courses.thresholds[2], 2);
    assert.deepEqual(frame(), courses);
    assert.equal(frame({ ...DAY, weather: { ...FAIR, cloudCover: 0.02 } }).courses, 2);
    // Clear sky above the 0.04 floor now casts the normal cloud-shadow courses.
    const clearSky = frame({ ...DAY, weather: { ...FAIR, cloudCover: 0.1 } });
    assert.equal(clearSky.courses, 3);
    assert.equal(clearSky.lone[2], 0);
});

test('night, overcast, rain, squall and cloudless skies hold the lone branch', () => {
    for (const ctx of [
        { ...DAY, phase: 'night' },
        { ...DAY, weather: { ...FAIR, type: 'overcast', cloudCover: 0.9 } },
        { ...DAY, weather: { ...FAIR, type: 'rain', cloudCover: 0.95 } },
        { ...DAY, weather: { ...FAIR, nextType: 'storm', transitionProgress: 0.4 } },
        { ...DAY, weather: { ...FAIR, cloudCover: 0.019 } },
    ]) {
        const courses = frame(ctx);
        assert.equal(courses.lone[2], 0, JSON.stringify(ctx));
        assert.notEqual(courses.courses, 2);
    }
});

test('MINIMAL and both reduced-motion signals leave no lone shadow', () => {
    assert.equal(frame(DAY, POST_FX_LEVELS.MINIMAL).lone[2], 0);
    assert.equal(frame(DAY, POST_FX_LEVELS.FULL, true).lone[2], 0);
    assert.equal(frame({ ...DAY, motionScale: 0 }).lone[2], 0);
    assert.equal(frame(DAY, POST_FX_LEVELS.REDUCED).courses, 2);
});

test('lone diagnostics honor the renderer ladder and retain the daily knots under a live weather override', () => {
    const date = new Date(now);
    const host = {
        _lastAtmosphere: { weather: FAIR, phase: 'day', effectiveDate: date, clock: { date } },
        ambientEvents: scheduler.at(now, DAY),
        ambientLoneCloud: loneCloudPose(event, now, FAIR),
        camera: { zoom: 1 }, motionScale: 1, worldRendererMode: 'webgl',
        gpuWorld: { _compositeQualityLevel: POST_FX_LEVELS.FULL },
    };
    const snapshot = ambientDebugSnapshot(host);
    assert.deepEqual(snapshot.actors['lone cloud'], { live: 1, cap: 1, reason: null });
    assert.ok(snapshot.weatherKnots.length > 0);
    assert.deepEqual(ambientDebugSnapshot({ ...host, world: { agents: new Map([['busy', { status: 'working' }]]) } }), snapshot);
    const minimal = ambientDebugSnapshot({ ...host, gpuWorld: {
        // The composed level, duty floor included, not the pacing ladder's own.
        qualityLadder: { getLevel: () => POST_FX_LEVELS.FULL }, _compositeQualityLevel: POST_FX_LEVELS.MINIMAL,
    } });
    assert.deepEqual(minimal.actors['lone cloud'], { live: 0, cap: 0, reason: 'minimal' });
    assert.equal(ambientDebugSnapshot({ ...host, motionScale: 0 }).actors['lone cloud'].reason, 'reduced-motion');
    const knots = [{ minute: 0, type: 'clear' }, { minute: 600, type: 'rain' }];
    assert.deepEqual(ambientDebugSnapshot({ ...host, _lastAtmosphere: { ...host._lastAtmosphere, timeline: { knots } } }).weatherKnots, knots);
});

test('the sea plane has moving shade on both backends and a single clear-sky texel', async t => {
    const { cloudSunlitTile, cloudCourseOffset } = await import('../../claudeville/src/presentation/character-mode/CloudShadowCourses.js');
    const { setLookStrength, resetLookStrengths } = await import('../../claudeville/src/presentation/character-mode/LookStrengths.js');
    setLookStrength('sea1', 1);
    let bakes = 0;
    globalThis.document = { createElement: () => ({ getContext: () => ({
        fillRect() {}, putImageData() { bakes++; },
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    }) }) };
    t.after(() => { delete globalThis.document; resetLookStrengths(); });
    assert.deepEqual(cloudSunlitTile(0).mask, Uint8Array.of(1));
    assert.equal(bakes, 0);
    const mask = cloudSunlitTile(0.4);
    const lit = mask.mask.reduce((sum, v) => sum + v, 0) / mask.mask.length;
    assert.ok(lit > 0.5 && lit < 0.7, 'the shade covers roughly 40%');
    assert.equal(cloudSunlitTile(0.4), mask);
    assert.equal(bakes, 1);
    const weather = { ...FAIR, cloudCover: 0.24 };
    assert.notDeepEqual(cloudCourseOffset(1000, weather), cloudCourseOffset(2000, weather));
    const gpu = timeMs => resolveAtmosphereCourses(POST_FX_LEVELS.FULL, { zoom: 1 }, {
        atmosphere: { weather }, timeMs,
    }, { cloudShadow: 1, sunBand: 1 });
    const a = gpu(3000), b = gpu(4000);
    assert.ok(a.thresholds[0] > 0 && a.thresholds[0] < a.thresholds[1] && a.thresholds[1] < 1);
    assert.notEqual(a.cloud[0], b.cloud[0]);
});

test('a dawn ramp changes the multiply opacity without rebaking the cloud stamps', async t => {
    const { drawCloudShadowCourses } = await import('../../claudeville/src/presentation/character-mode/CloudShadowCourses.js');
    let bakes = 0;
    globalThis.document = { createElement: () => ({ getContext: () => ({
        putImageData() { bakes++; }, createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    }) }) };
    globalThis.Path2D = class { rect() {} };
    t.after(() => { delete globalThis.document; delete globalThis.Path2D; });
    const ctx = { save() {}, restore() {}, clip() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
        createPattern: () => ({}), fill() {}, drawImage() {} };
    const region = [{ x: 0, y: 0 }, { x: 0, y: 30 }, { x: 30, y: 30 }];
    const coast = { waterFields: { x: 0, y: 0, cols: 1, rows: 1, coastField: new Uint8Array(2) }, coast: { outer: [] } };
    for (const cloudCover of [0.35, 0.03]) {
        for (let n = 1; n <= 17; n++) {
            const strength = n / 17;
            const atmosphere = { lightGrade: { cloudShadow: strength }, weather: { cloudCover } };
            assert.equal(drawCloudShadowCourses(ctx, { atmosphere, coast, region, lone: { active: true, x: 0, y: 0, radius: 120 } }), true);
            assert.equal(ctx.globalAlpha, strength);
        }
    }
    assert.equal(bakes, 2);
});

test('bounded Canvas sea masks match shader cells through drift, seams and both octave periods', async t => {
    const { cloudSunlitTile, cloudPlane } = await import('../../claudeville/src/presentation/character-mode/CloudShadowCourses.js');
    const { cloudTile } = await import('../../claudeville/src/presentation/character-mode/gpu/GpuFrameState.js');
    const { CLOUD_FIELD_PERIOD, CLOUD_INT_CONSTANTS, cloudCoveredShare, cloudNoiseIntAt } =
        await import('../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js');
    const { setLookStrength, resetLookStrengths } = await import('../../claudeville/src/presentation/character-mode/LookStrengths.js');
    const previous = globalThis.document;
    globalThis.document = { createElement: () => ({ getContext: () => ({
        putImageData() {}, createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    }) }) };
    t.after(() => { globalThis.document = previous; resetLookStrengths(); });
    const weather = { ...FAIR, cloudCover: 0.2137 };
    const covered = cloudCoveredShare(weather.cloudCover);
    const { data } = cloudTile();
    const bayer2 = (x, y) => {
        const v = Math.floor(x) * 0.5 + Math.floor(y) ** 2 * 0.75;
        return v - Math.floor(v);
    };
    for (const on of [false, true]) {
        setLookStrength('sea1', Number(on));
        const { width, height } = cloudPlane();
        assert.deepEqual([width, height], on ? CLOUD_INT_CONSTANTS.planePeriod : [CLOUD_FIELD_PERIOD, CLOUD_FIELD_PERIOD]);
        let bright = 0, dark = 0, seamChanges = 0;
        for (const timeMs of [10500, 11123]) {
            const frame = resolveAtmosphereCourses(POST_FX_LEVELS.FULL, { zoom: 1 },
                { atmosphere: { weather }, timeMs }, { cloudShadow: 1, sunBand: 1 });
            const [rim, core] = frame.thresholds;
            const sample = (x, y) => cloudNoiseIntAt(data, x, y, frame.cloud[0], frame.cloud[1], on);
            for (const [x0, y0] of [[-157, -83], [980, 1744], [width - 63, -height - 79]]) {
                const rect = { x0, y0, w: 203, h: 149 };
                const tile = cloudSunlitTile(covered, rect, timeMs, weather);
                assert.equal(tile.mask.length, rect.w * rect.h);
                assert.deepEqual(tile.offset, { x: -x0, y: -y0 });
                assert.equal(cloudSunlitTile(covered, rect, null, weather), tile, 'a held clock keeps the mask');
                for (let i = 0; i < tile.mask.length; i++) {
                    const x = x0 + i % rect.w, y = y0 + Math.floor(i / rect.w);
                    const n = Math.fround(sample(x, y) / 16711680);
                    let field = Math.min(n, Math.fround(rim - 0.001));
                    if (on) {
                        field = n;
                        if (Math.min(Math.abs(n - rim), Math.abs(n - core), n) <= 0.03) {
                            const n0 = Math.floor(Math.fround(Math.fround(n * 16711680) + 0.5));
                            const slope = Math.max(Math.abs(sample(x + 1, y) - n0), Math.abs(sample(x, y + 1) - n0));
                            const order = bayer2(x / 2, y / 2) * 0.25 + bayer2(x, y);
                            field = Math.fround((n0 + Math.trunc((order * 16 - 8) * slope / 8)) / 16711680);
                            if ((field < rim) !== (n < rim)) seamChanges++;
                        }
                    }
                    const lit = field < (on ? rim : frame.sunlit);
                    if (lit) bright++;
                    else dark++;
                    assert.equal(tile.mask[i], Number(lit), `cell ${x},${y} at ${timeMs}, plane ${on}`);
                }
                const wrapped = cloudSunlitTile(covered, { ...rect, x0: x0 + width, y0: y0 + height }, timeMs, weather);
                assert.deepEqual(wrapped.mask, tile.mask);
            }
        }
        assert.ok(bright > 0 && dark > 0);
        if (on) assert.ok(seamChanges > 0, 'ordered seams change some shade decisions');
    }
});
