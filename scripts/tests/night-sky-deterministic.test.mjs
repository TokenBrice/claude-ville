import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { clamp } from '../../claudeville/src/domain/utils/ColorMath.js';
import { AUTHORED_DAY_SITE, createAtmosphereSnapshot } from '../../claudeville/src/presentation/character-mode/AtmosphereState.js';
import { canvasFramePreimage } from '../../claudeville/src/presentation/character-mode/CanvasGrade.js';
import { evaluateGrade } from '../../claudeville/src/presentation/character-mode/GradeEvaluator.js';
import { NIGHT_AIR, NightSky, preExpose } from '../../claudeville/src/presentation/character-mode/NightSky.js';
import { SkyRenderer } from '../../claudeville/src/presentation/character-mode/SkyRenderer.js';

function installPixelDocument() {
    const previous = globalThis.document;
    globalThis.document = {
        createElement() {
            const canvas = { width: 0, height: 0, _data: null };
            canvas.getContext = () => ({
                createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
                putImageData: (image) => { canvas._data = new Uint8ClampedArray(image.data); },
                setTransform() {},
                clearRect() {},
                drawImage() {},
                fillRect() {},
                save() {},
                restore() {},
                beginPath() {},
                rect() {},
                clip() {},
            });
            return canvas;
        },
    };
    return () => {
        if (previous === undefined) delete globalThis.document;
        else globalThis.document = previous;
    };
}

function makeRecordingCtx() {
    return {
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        imageSmoothingEnabled: true,
        fillStyle: '',
        save() {},
        restore() {},
        beginPath() {},
        rect() {},
        clip() {},
        fillRect() {},
        drawImage() {},
        createPattern() { return {}; },
    };
}

test('NightSky.preExpose matches CanvasGrade.canvasFramePreimage byte-for-byte across night grades and backends', () => {
    const clear = { type: 'clear', cloudCover: 0, fog: 0, intensity: 0 };
    const overcast = { type: 'overcast', cloudCover: 0.7, fog: 0.1, intensity: 0.5 };
    const grades = [
        evaluateGrade({ minuteOfDay: 19 * 60 + 45, weather: clear, moonFill: 0.2 }),
        evaluateGrade({ minuteOfDay: 22 * 60, weather: clear, moonFill: 0.5 }),
        evaluateGrade({ minuteOfDay: 2 * 60, weather: clear, moonFill: 0.9 }),
        evaluateGrade({ minuteOfDay: 4 * 60 + 30, weather: overcast, moonFill: 0.3 }),
    ];
    const samples = [
        [8, 12, 30, 255],
        [22, 38, 79, 255],
        [40, 60, 100, 180],
        [65, 96, 142, 255],
        [100, 150, 180, 255],
        [175, 119, 84, 255],
        [219, 149, 87, 120],
        [42, 99, 17, 0], // transparent pixel must remain untouched
        [22, 38, 79, 255], // duplicate RGB exercises memoized lookup
    ];

    for (const grade of grades) {
        for (const postFx of [false, true]) {
            const data = new Uint8ClampedArray(samples.flat());
            preExpose(data, grade, { postFx });
            for (let idx = 0; idx < samples.length; idx++) {
                const [r, g, b, a] = samples[idx];
                const off = idx * 4;
                assert.equal(data[off + 3], a, 'alpha byte preserved');
                if (a === 0) {
                    assert.deepEqual([data[off], data[off + 1], data[off + 2]], [r, g, b], 'transparent pixel untouched');
                    continue;
                }
                const expected = canvasFramePreimage([r / 255, g / 255, b / 255], grade, { postFx })
                    .map(v => Math.round(clamp(v) * 255));
                assert.deepEqual([data[off], data[off + 1], data[off + 2]], expected, `grade=${grade.cacheKey} postFx=${postFx} sample=${idx}`);
            }
        }
    }

    const identity = new Uint8ClampedArray([12, 34, 56, 255]);
    preExpose(identity, null, { postFx: false });
    assert.deepEqual([...identity], [12, 34, 56, 255], 'null grade is identity');
});

test('NightSky.prepare pre-exposes compensated sheets and reach via canvasFramePreimage and rebakes only affected layers', t => {
    t.after(installPixelDocument());
    const clear = { type: 'clear', cloudCover: 0, fog: 0, intensity: 0 };
    const gradeNight = evaluateGrade({ minuteOfDay: 22 * 60, weather: clear, moonFill: 0.5 });
    const gradeDeep = evaluateGrade({ minuteOfDay: 2 * 60, weather: clear, moonFill: 0.1 });
    const canvas = { width: 120, height: 80 };
    const baseAtmo = { sky: { starsAlpha: 0.9 }, weather: { cloudCover: 0 } };

    // Uncompensated reference (null lightGrade keeps raw painted bytes on all layers, including reach).
    const raw = new NightSky();
    raw.prepare(canvas, 60, { ...baseAtmo, lightGrade: null }, true, false, NIGHT_AIR, false);

    // 1. Canvas & PostFx paths (compensate = true): every layer matches preExpose of raw.
    for (const postFx of [false, true]) {
        const comp = new NightSky();
        comp.prepare(canvas, 60, { ...baseAtmo, lightGrade: gradeNight }, true, true, NIGHT_AIR, postFx);
        for (const layerName of ['air', 'far', 'near', 'curtain', 'echo', 'reach']) {
            const expected = new Uint8ClampedArray(raw[layerName]._data);
            preExpose(expected, gradeNight, { postFx });
            assert.deepEqual(comp[layerName]._data, expected, `compensate=true postFx=${postFx} layer=${layerName}`);
        }
        // Steady grade does not rebake.
        const prevAir = comp.air;
        const prevReach = comp.reach;
        comp.prepare(canvas, 60, { ...baseAtmo, lightGrade: gradeNight }, true, true, NIGHT_AIR, postFx);
        assert.equal(comp.air, prevAir);
        assert.equal(comp.reach, prevReach);
        // Changed grade rebakes with the new curve.
        comp.prepare(canvas, 60, { ...baseAtmo, lightGrade: gradeDeep }, true, true, NIGHT_AIR, postFx);
        assert.notEqual(comp.air, prevAir);
        const expectedDeepAir = new Uint8ClampedArray(raw.air._data);
        preExpose(expectedDeepAir, gradeDeep, { postFx });
        assert.deepEqual(comp.air._data, expectedDeepAir);
    }

    // 2. Resident GPU path (compensate = false): sky layers stay uncompensated,
    // reach uses postFx=true (ground grade), and only reach rebakes on grade change.
    const gpu = new NightSky();
    gpu.prepare(canvas, 60, { ...baseAtmo, lightGrade: gradeNight }, true, false, NIGHT_AIR, false);
    assert.deepEqual(gpu.air._data, raw.air._data);
    assert.deepEqual(gpu.far._data, raw.far._data);
    assert.deepEqual(gpu.near._data, raw.near._data);
    assert.deepEqual(gpu.curtain._data, raw.curtain._data);
    const expectedGpuReach = new Uint8ClampedArray(raw.reach._data);
    preExpose(expectedGpuReach, gradeNight, { postFx: true });
    assert.deepEqual(gpu.reach._data, expectedGpuReach);

    const camera = { x: 0, zoom: 1, screenToWorld: (x, y) => ({ x, y }) };
    gpu.drawRange(makeRecordingCtx(), camera, canvas, 60, true);
    const reachBefore = gpu.reach;
    const airBefore = gpu.air;
    const keyBefore = gpu.seaLayer().key;
    gpu.prepare(canvas, 60, { ...baseAtmo, lightGrade: gradeDeep }, true, false, NIGHT_AIR, false);
    assert.equal(gpu.air, airBefore, 'resident sky sheets do not rebake on grade step');
    assert.notEqual(gpu.reach, reachBefore, 'reach rebakes on grade step');
    assert.notEqual(gpu.seaLayer().key, keyBefore, 'seaLayer key moves when reach rebakes');
});

test('freezing or pinning a live sky uses the exact grade even inside the reuse threshold', t => {
    t.after(installPixelDocument());
    const canvas = { width: 64, height: 80 };
    const at = minute => createAtmosphereSnapshot({
        now: new Date(2026, 8, 21, 22, minute), solarSite: AUTHORED_DAY_SITE,
        weatherOverride: 'clear', timelineMode: 'fixed',
    });
    const start = at(0), later = at(15);
    for (const timeline of [{ frozen: true }, { hourOverride: 22.25 }]) {
        const sky = new NightSky();
        sky.prepare(canvas, 60, start, false, true);
        const { air, reach } = sky;
        sky.prepare(canvas, 60, later, false, true);
        assert.equal(sky.air, air);
        assert.equal(sky.reach, reach);

        sky.prepare(canvas, 60, { ...later, timeline }, false, true);
        const fresh = new NightSky();
        fresh.prepare(canvas, 60, later, false, true);
        assert.notDeepEqual(fresh.air._data, air._data);
        assert.deepEqual(sky.air._data, fresh.air._data);
        assert.deepEqual(sky.reach._data, fresh.reach._data);
        const pinned = sky.reach;
        sky.prepare(canvas, 60, { ...later, timeline, lightGrade: { ...later.lightGrade } }, false, true);
        assert.equal(sky.reach, pinned, 'repeated captures of the same grade reuse the bake');
    }
});

test('NightSky stays within 16 bakes per sheet over a clear night sampled every 30 seconds', t => {
    t.after(installPixelDocument());
    const canvas = { width: 64, height: 80 };
    const canvasSky = new NightSky();
    const gpuSky = new NightSky();
    const bakes = { canvasAir: 0, canvasReach: 0, gpuAir: 0, gpuReach: 0 };
    for (let seconds = 18 * 3600; seconds <= 31 * 3600; seconds += 30) {
        const atmosphere = createAtmosphereSnapshot({
            now: new Date(2026, 8, 21, 0, 0, seconds), solarSite: AUTHORED_DAY_SITE,
            weatherOverride: 'clear', timelineMode: 'fixed',
        });
        for (const sky of [canvasSky, gpuSky]) {
            const { air, reach } = sky;
            const compensate = sky === canvasSky;
            sky.prepare(canvas, 60, atmosphere, false, compensate);
            if (sky.air && sky.air !== air) bakes[compensate ? 'canvasAir' : 'gpuAir']++;
            if (sky.reach && sky.reach !== reach) bakes[compensate ? 'canvasReach' : 'gpuReach']++;
        }
    }
    assert.equal(bakes.gpuAir, 1, 'resident sky is ungraded');
    for (const layer of ['canvasAir', 'canvasReach', 'gpuReach']) {
        assert.ok(bakes[layer] > 1 && bakes[layer] <= 16, `${layer} baked ${bakes[layer]} times`);
    }
});

test('NightSky.js and SkyRenderer.js contain zero Math.random() or Date.now() calls', () => {
    for (const rel of ['NightSky.js', 'SkyRenderer.js']) {
        const source = readFileSync(new URL(`../../claudeville/src/presentation/character-mode/${rel}`, import.meta.url), 'utf8');
        assert.equal(/\bMath\.random\s*\(/.test(source), false, `${rel} must not call Math.random()`);
        assert.equal(/\bDate\.now\s*\(/.test(source), false, `${rel} must not call Date.now()`);
    }
});

test('clock rollback clears an in-flight meteor before replaying its deadline', () => {
    const sky = new SkyRenderer();
    sky._currentPhase = 'night';
    const atmosphere = { effectiveDate: new Date(2026, 7, 12, 22), sky: { starsAlpha: 0.9 } };
    sky._maybeTriggerAmbientMeteor(atmosphere, 0);
    const deadline = sky._nextAmbientMeteorAt;
    sky._maybeTriggerAmbientMeteor(atmosphere, deadline);
    assert.equal(sky._shootingStars.length, 1);
    const first = { ...sky._shootingStars[0] };

    sky._maybeTriggerAmbientMeteor(atmosphere, 0);
    assert.equal(sky._shootingStars.length, 0);
    assert.equal(sky._nextAmbientMeteorAt, deadline);
    sky._maybeTriggerAmbientMeteor(atmosphere, deadline);
    assert.deepEqual(sky._shootingStars, [first]);
});

test('ambient meteors spawn 100% deterministically across identical clock inputs without Math.random or Date.now', t => {
    t.after(installPixelDocument());
    const origRandom = Math.random;
    const origDateNow = Date.now;
    Math.random = () => { throw new Error('Math.random is forbidden'); };
    Date.now = () => { throw new Error('Date.now is forbidden'); };
    t.after(() => {
        Math.random = origRandom;
        Date.now = origDateNow;
    });

    const runSequence = (date, times) => {
        const sky = new SkyRenderer();
        const canvas = { width: 1280, height: 720 };
        const camera = { zoom: 1, worldToScreen: () => ({ x: 0, y: 260 }), screenToWorld: (x, y) => ({ x, y }) };
        const snapshot = createAtmosphereSnapshot({
            now: date,
            weatherOverride: 'clear',
            timelineMode: 'fixed',
        });
        const events = [];
        for (const timeMs of times) {
            const before = sky._shootingStars.length;
            sky.draw(makeRecordingCtx(), { canvas, camera, atmosphere: snapshot, motionScale: 1, backdropGraded: true, timeMs });
            if (sky._shootingStars.length > before) {
                events.push({ timeMs, star: { ...sky._shootingStars[sky._shootingStars.length - 1] } });
            }
            // Expire active stars cleanly between ticks so max-in-flight never masks spawns.
            sky._shootingStars.length = 0;
        }
        return { events, nextAt: sky._nextAmbientMeteorAt };
    };

    // Sporadic clear night (non-shower date): 90-180 s interval, radiant null.
    const sporadicDate = new Date(2026, 2, 10, 22, 0, 0);
    const times = Array.from({ length: 50 }, (_, i) => i * 10000); // 0..490s in 10s steps
    const runA = runSequence(sporadicDate, times);
    const runB = runSequence(sporadicDate, times);
    assert.deepEqual(runA, runB, 'identical clock inputs produce identical sporadic meteor schedule and params');
    assert.ok(runA.events.length >= 2, `expected >= 2 sporadic meteors over 490 s, got ${runA.events.length}`);
    assert.ok(runA.events[0].timeMs >= 90000, 'first eligible frame only arms timer (no boot-time meteor)');
    for (const { star } of runA.events) {
        assert.equal(star.radiant, null);
        assert.ok(star.angle >= Math.PI / 3 && star.angle <= Math.PI / 2);
        assert.ok(star.lengthFrac >= 0.12 && star.lengthFrac <= 0.22);
        assert.ok(star.startXFrac >= 0.05 && star.startXFrac <= 0.80);
        assert.ok(star.startSkyFrac >= 0.08 && star.startSkyFrac <= 0.58);
    }
    assert.notDeepEqual(runA.events[0].star, runA.events[1].star, 'consecutive meteor indices yield distinct trajectories');

    // Different hour produces a distinct deterministic schedule.
    const laterHour = runSequence(new Date(2026, 2, 10, 23, 0, 0), times);
    assert.notDeepEqual(laterHour.events[0], runA.events[0], 'different hour changes deterministic meteor seed');

    // Shower night (Perseids peak Aug 12): 20-70 s interval, carries shower radiant.
    const showerDate = new Date(2026, 7, 12, 22, 0, 0);
    const showerTimes = Array.from({ length: 25 }, (_, i) => i * 10000); // 0..240s
    const showerA = runSequence(showerDate, showerTimes);
    const showerB = runSequence(showerDate, showerTimes);
    assert.deepEqual(showerA, showerB, 'shower night meteors reproduce identically');
    assert.ok(showerA.events.length >= 3, `expected >= 3 shower meteors over 240 s, got ${showerA.events.length}`);
    assert.ok(showerA.events[0].timeMs >= 20000 && showerA.events[0].timeMs <= 80000);
    assert.deepEqual(showerA.events[0].star.radiant, [0.30, 0.04]);

    // Direct triggerShootingStar calls are also deterministic with zero Math.random.
    const s1 = new SkyRenderer();
    const s2 = new SkyRenderer();
    s1._currentPhase = 'night';
    s2._currentPhase = 'night';
    assert.equal(s1.triggerShootingStar(), true);
    assert.equal(s1.triggerShootingStar(), true);
    assert.equal(s2.triggerShootingStar(), true);
    assert.equal(s2.triggerShootingStar(), true);
    assert.deepEqual(s1._shootingStars, s2._shootingStars);
    assert.notDeepEqual(s1._shootingStars[0], s1._shootingStars[1]);

    // Clock rollback resets arming and index so replayed segments reproduce identically.
    const replay = new SkyRenderer();
    const canvas = { width: 1280, height: 720 };
    const camera = { zoom: 1, worldToScreen: () => ({ x: 0, y: 260 }), screenToWorld: (x, y) => ({ x, y }) };
    const snap = createAtmosphereSnapshot({ now: showerDate, weatherOverride: 'clear', timelineMode: 'fixed' });
    const collectPass = () => {
        const out = [];
        for (const timeMs of showerTimes) {
            const before = replay._shootingStars.length;
            replay.draw(makeRecordingCtx(), { canvas, camera, atmosphere: snap, motionScale: 1, backdropGraded: true, timeMs });
            if (replay._shootingStars.length > before) {
                out.push({ timeMs, star: { ...replay._shootingStars[replay._shootingStars.length - 1] } });
            }
            replay._shootingStars.length = 0;
        }
        return out;
    };
    const pass1 = collectPass();
    const pass2 = collectPass();
    assert.deepEqual(pass1, showerA.events);
    assert.deepEqual(pass2, pass1, 'clock rollback replays identical meteor spawns');
});
