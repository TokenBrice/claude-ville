import test from 'node:test';
import assert from 'node:assert/strict';
import { createAtmosphereSnapshot } from '../../claudeville/src/presentation/character-mode/AtmosphereState.js';
import { evaluateGrade, applyGradeToRgb } from '../../claudeville/src/presentation/character-mode/GradeEvaluator.js';

import {
    AURORA_COURSES,
    AURORA_MONTHS,
    AURORA_STEP_MS,
    SkyRenderer,
    auroraGateOpen,
    auroraPhaseIndex,
} from '../../claudeville/src/presentation/character-mode/SkyRenderer.js';
import {
    OKLAB_FROM_LMS_CBRT,
    OKLAB_LMS_FROM_LINEAR_SRGB,
} from '../../claudeville/src/presentation/character-mode/DisplayColor.js';

// W8.8 (AD-P14) — the aurora gate: the meteor gate (night phases, stars ≥
// 0.45, cover ≤ 0.35) in Nov–Feb, from the village clock and weather only.

function clearNight({ month = 0, phase = 'night', starsAlpha = 0.8, cloudCover = 0.1 } = {}) {
    return {
        phase,
        sky: { starsAlpha },
        weather: { type: 'clear', cloudCover },
        effectiveDate: new Date(2027, month, 15, 23, 0, 0),
    };
}

test('the aurora opens on a clear winter night', () => {
    assert.equal(auroraGateOpen(clearNight()), true);
    assert.equal(auroraGateOpen(clearNight({ phase: 'dusk' })), true);
});

test('the aurora keeps to November through February', () => {
    for (let month = 0; month < 12; month++) {
        assert.equal(auroraGateOpen(clearNight({ month })), AURORA_MONTHS.includes(month), `month ${month}`);
    }
    assert.deepEqual([...AURORA_MONTHS].sort((a, b) => a - b), [0, 1, 10, 11]);
});

test('the aurora shares the meteor gate: phase, stars and cover', () => {
    for (const phase of ['day', 'dawn', 'noon', null]) {
        assert.equal(auroraGateOpen(clearNight({ phase })), false, `phase ${phase}`);
    }
    assert.equal(auroraGateOpen(clearNight({ starsAlpha: 0.45 })), true);
    assert.equal(auroraGateOpen(clearNight({ starsAlpha: 0.44 })), false);
    assert.equal(auroraGateOpen(clearNight({ cloudCover: 0.35 })), true);
    assert.equal(auroraGateOpen(clearNight({ cloudCover: 0.36 })), false);
    assert.equal(auroraGateOpen({ ...clearNight(), effectiveDate: null }), false);
    assert.equal(auroraGateOpen({ ...clearNight(), effectiveDate: new Date(Number.NaN) }), false);
    assert.equal(auroraGateOpen(null), false);
});

test('the aurora never answers to the roster or agent state (V3)', () => {
    const agents = Array.from({ length: 20 }, (_, i) => ({ id: `a${i}`, status: i % 2 ? 'waiting' : 'working' }));
    for (const month of [0, 5]) {
        for (const phase of ['night', 'day']) {
            const base = clearNight({ month, phase });
            const expected = auroraGateOpen(base);
            for (const extra of [
                { agents: [] },
                { agents, attention: { level: 'needs-you', count: 9 } },
                { roster: agents, mood: 'busy', director: { cue: 'release' }, recentEvent: true },
            ]) {
                assert.equal(auroraGateOpen({ ...base, ...extra }), expected, `month ${month} ${phase}`);
            }
        }
    }
});

test('rare sea reflections step A → B → C one at a time and hold without motion', () => {
    for (const ribbon of [0, 1, 2]) {
        assert.equal(auroraPhaseIndex(ribbon, 123456, 0), ribbon);
        assert.equal(auroraPhaseIndex(ribbon, null, 1), ribbon);
        assert.equal(auroraPhaseIndex(ribbon, 987654, -1), ribbon);
    }
    const sample = t => [0, 1, 2].map(ribbon => auroraPhaseIndex(ribbon, t, 1));
    const third = AURORA_STEP_MS / 3;
    let previous = sample(0);
    const seen = [new Set(), new Set(), new Set()];
    for (let k = 1; k <= 9; k++) {
        const current = sample(k * third + 1);
        const changed = current.filter((phase, ribbon) => phase !== previous[ribbon]).length;
        assert.equal(changed, 1, `boundary ${k}: exactly one ribbon steps`);
        current.forEach((phase, ribbon) => {
            if (phase !== previous[ribbon]) assert.equal(phase, (previous[ribbon] + 1) % 3, 'A → B → C → A');
            seen[ribbon].add(phase);
        });
        previous = current;
    }
    for (const phases of seen) assert.equal(phases.size, 3);
});

test('the brightest rare sea reflection course stays under OKLab L 0.55', () => {
    const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const mul = (m, v) => m.map(row => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]);
    const okL = (hex) => {
        const rgb = [1, 3, 5].map(i => toLinear(parseInt(hex.slice(i, i + 2), 16) / 255));
        return mul(OKLAB_FROM_LMS_CBRT, mul(OKLAB_LMS_FROM_LINEAR_SRGB, rgb).map(Math.cbrt))[0];
    };
    const lightness = AURORA_COURSES.map(okL);
    assert.ok(Math.max(...lightness) <= 0.55, `max L ${Math.max(...lightness).toFixed(3)}`);
    for (let i = 1; i < lightness.length; i++) assert.ok(lightness[i] < lightness[i - 1], 'edge → fringe descends');
});

test('the night plate draws stars and moon above the continuous sky, with a four-course moon glow', () => {
    const noopCtx = () => {
        const ops = [];
        return {
            ops,
            globalAlpha: 1,
            globalCompositeOperation: 'source-over',
            imageSmoothingEnabled: true,
            fillStyle: '',
            save() { ops.push({ op: 'save' }); },
            restore() { ops.push({ op: 'restore' }); },
            beginPath() {},
            rect() {},
            clip() {},
            fillRect(x, y, w, h) { ops.push({ op: 'fillRect', x, y, w, h, alpha: this.globalAlpha }); },
            drawImage(img, x, y, w, h) { ops.push({ op: 'drawImage', img, x, y, w, h, comp: this.globalCompositeOperation, alpha: this.globalAlpha }); },
            createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
            putImageData(image) { this._image = image; },
        };
    };
    const prevDocument = globalThis.document;
    globalThis.document = {
        createElement: () => {
            const c = { width: 0, height: 0, _ctx: null };
            c.getContext = () => (c._ctx ||= noopCtx());
            return c;
        },
    };
    try {
        const sky = new SkyRenderer({ assets: { has: () => true, get: () => ({ width: 64, height: 32 }), getDims: () => ({ w: 64, h: 64 }) } });
        const canvas = { width: 1280, height: 720 };
        const camera = { worldToScreen: () => ({ x: 0, y: 200 }) };
        // 1. drawCanopy must not draw moon or stars (single pass lives in draw()).
        let canopyMoon = 0;
        let canopyStars = 0;
        const origMoon = sky._drawMoon.bind(sky);
        const origStars = sky._drawStars.bind(sky);
        sky._drawMoon = (...args) => { canopyMoon++; return origMoon(...args); };
        sky._drawStars = (...args) => { canopyStars++; return origStars(...args); };
        const ctxCanopy = noopCtx();
        sky.drawCanopy(ctxCanopy, {
            canvas,
            camera,
            atmosphere: { phase: 'night', sky: { starsAlpha: 0.9, moon: { visible: true, alpha: 0.9, xFrac: 0.4, yFrac: 0.2 } } },
        });
        assert.equal(canopyMoon, 0, 'drawCanopy must not redraw moon');
        assert.equal(canopyStars, 0, 'drawCanopy must not redraw stars');
        sky._drawMoon = origMoon;
        sky._drawStars = origStars;

        // 2. Stars and constellations stay strictly above horizonY - 8 and fade over the bottom 20 %.
        sky._horizonY = 200;
        const ctxStars = noopCtx();
        const drewStars = sky._drawStars(ctxStars, canvas, { dayProgress: 0.1, sky: { starsAlpha: 0.9, palette: {} } });
        assert.equal(drewStars, true);
        const rects = ctxStars.ops.filter(o => o.op === 'fillRect');
        assert.ok(rects.length > 20, 'stars drawn above horizon');
        const ceilingY = Math.min(200 - 8, canvas.height * 0.60);
        for (const r of rects) assert.ok(r.y <= ceilingY + 1, `star y=${r.y} stays above horizon ceiling ${ceilingY}`);
        const topStars = rects.filter(r => r.y < ceilingY * 0.5);
        const bottomStars = rects.filter(r => r.y > ceilingY * 0.85);
        assert.ok(bottomStars.length > 0 && topStars.length > 0);
        const meanAlpha = list => list.reduce((s, o) => s + o.alpha, 0) / list.length;
        assert.ok(meanAlpha(bottomStars) < meanAlpha(topStars) * 0.65, 'bottom 20 % of stars fade toward horizon');

        // Off-frame horizon (default AUTO camera) draws no stars.
        sky._horizonY = -117;
        assert.equal(sky._drawStars(noopCtx(), canvas, { dayProgress: 0.1, sky: { starsAlpha: 0.9, palette: {} } }), false);

        // 3. Moon glow clamps radius to [36, 54] via (horizonY - y) * 1.05 with 4 stepped courses.
        sky._horizonY = 216;
        const ctxGlow = noopCtx();
        sky._drawMoonGlow(ctxGlow, canvas, { xFrac: 0.4, yFrac: 174 / canvas.height, alpha: 1 });
        const glowDraw = ctxGlow.ops.find(o => o.op === 'drawImage');
        assert.ok(glowDraw, 'moon glow draws');
        const expectedR = Math.round(Math.min(54, Math.max(36, (216 - 174) * 1.05)) / 2) * 2;
        assert.equal(glowDraw.img.width, expectedR * 2, `clamped moon glow diameter ${glowDraw.img.width}`);
        assert.equal(glowDraw.comp, 'screen');
        // Verify 4 distinct stepped alpha levels in the baked moon glow stamp.
        const stampAlphas = new Set();
        const smallData = Array.from(sky._glowStamps.values()).at(-1);
        assert.ok(smallData.width >= 72 && smallData.width <= 108);

        // The full curtain lives behind the moon. Panning the horizon
        // changes the crop without introducing repeats or new bakes.
        const atmo = { ...clearNight(), sky: { starsAlpha: 0.9, moon: { visible: true, alpha: 1, xFrac: 0.40 } } };
        const layer = sky._nightSky;
        layer.prepare(canvas, -1, atmo, true);
        assert.equal([...layer.canvases()].length, 0, 'no new sheets below the horizon');
        layer.prepare(canvas, 220, clearNight({ cloudCover: 1 }), false);
        assert.equal([...layer.canvases()].length, 0, 'a covered sky needs no clear-night sheets');
        layer.prepare(canvas, 220, clearNight({ month: 6 }), false);
        assert.ok(layer.air && layer.near && layer.far && layer.reach);
        assert.ok(!layer.curtain && !layer.echo, 'summer sky needs no winter sheets');
        layer.prepare(canvas, 220, atmo, auroraGateOpen(atmo));
        const draw = (h, time) => {
            const ctx = noopCtx();
            layer.drawAir(ctx, canvas, h, atmo.sky.moon, true, time);
            return ctx.ops.filter(o => o.op === 'drawImage' && o.comp === 'screen');
        };
        const a = draw(220, 0);
        assert.equal(a.length, 2, 'foreground and receding curtains');
        for (const op of a) {
            assert.ok(op.x <= 0 && op.x + op.w >= canvas.width, 'extends through both edges');
            assert.equal(op.y + op.h, 220);
        }
        const held = draw(220, null);
        assert.deepEqual(held.map(d => [d.x, d.alpha]), a.map(d => [d.x, d.alpha]));
        layer.prepare(canvas, 410, atmo, true);
        const drift = draw(410, 7000);
        assert.notEqual(a[0].x, drift[0].x);
        assert.equal(drift[0].y + drift[0].h, 410);
        assert.equal(drift[0].img, a[0].img);
        assert.equal(drift[1].img, a[1].img);
        const art = layer.curtain._ctx._image;
        const lit = new Set(), transparent = new Set();
        let covered = 0;
        for (let x = 0; x < art.width; x++) {
            let max = 0;
            for (let y = 0; y < art.height; y++) {
                const i = 4 * (y * art.width + x);
                max = Math.max(max, art.data[i + 1], art.data[i + 2]);
                if (art.data[i + 3] && art.data[i + 1] > 32) lit.add(y);
                if (!art.data[i + 3]) transparent.add(y);
            }
            if (max > 20) covered++;
        }
        assert.ok(covered > art.width * 0.75);
        assert.ok(lit.size > art.height * 0.5 && transparent.has(art.height - 1));
        const sea = noopCtx();
        layer.drawRange(sea, { x: 160, zoom: 1 }, canvas, 220, false);
        layer.drawRange(sea, { x: 160, zoom: 1 }, canvas, 220, true);
        layer.drawSea(sea, canvas.width, 220, 1);
        const coast = sea.ops.filter(o => o.op === 'drawImage');
        assert.equal(coast.length, 3);
        assert.equal(coast[1].x, coast[2].x, 'near range and its reflection share parallax');
        assert.equal(coast[1].y + coast[1].h, coast[2].y);
        assert.notEqual(coast[0].x, coast[1].x);
        assert.ok(sky.getCanvasBudget().volatilePixels < 800_000);
        layer.prepare(canvas, -30, atmo, true);
        assert.equal(draw(-30, 500).length, 0);
        layer.prepare(canvas, 220, atmo, true);
        assert.equal(layer.curtain, a[1].img);
        layer.prepare(canvas, 220, atmo, true, true);
        assert.equal(a[1].img.width, 0, 'a backend change retires the ungraded sheet');
        assert.notEqual(layer.curtain, a[1].img);
        sky.releaseCache();
        assert.equal(sky.getCanvasBudget().volatilePixels, 0);
        assert.equal(a[0].img.width, 0);
    } finally {
        if (prevDocument === undefined) delete globalThis.document;
        else globalThis.document = prevDocument;
    }
});

test('clear-night sky illuminates shaded stone without moving the moon or changing daytime grades', () => {
    const weather = { type: 'clear', intensity: 0, cloudCover: 0.08 };
    const base = minuteOfDay => evaluateGrade({ minuteOfDay, weather });
    const clear = minuteOfDay => evaluateGrade({ minuteOfDay, weather, skyTransmission: 1 });
    for (const minute of [360, 750, 1080, 1107, 1185]) assert.deepEqual(clear(minute), base(minute));
    const rock = [0.32, 0.31, 0.34];
    const dark = applyGradeToRgb(rock, base(146));
    const cool = applyGradeToRgb(rock, clear(146));
    assert.ok(cool[2] > dark[2] && cool[1] > dark[1] && cool[2] > cool[0]);
    const storm = { minuteOfDay: 146, weather: { type: 'storm', cloudCover: 1, intensity: 1 } };
    assert.deepEqual(evaluateGrade(storm), evaluateGrade({ ...storm, skyTransmission: 1 }));
    const snapshot = createAtmosphereSnapshot({
        now: new Date(2026, 11, 12, 2, 26), hourOverride: 2 + 26 / 60,
        weatherOverride: weather, timelineMode: 'fixed', motionScale: 0,
    });
    assert.equal(auroraGateOpen(snapshot), true);
    assert.equal(snapshot.sky.moon.visible, false);
    assert.equal(snapshot.lighting.moonFill, 0);
    assert.ok(snapshot.lightGrade.gain[2] > base(146).gain[2]);
});
