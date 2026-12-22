import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertShaderUses, captureWebGlPrograms, scalarShaderExpression, scalarShaderFunction, shaderTokens, waterLatticeProbe } from './support/shader-probe.mjs';
import { createAtmosphereSnapshot } from '../../claudeville/src/presentation/character-mode/AtmosphereState.js';
import { applyWaterMood, canvasSeaMarkRgb, COAST_PALETTE, DRY_SAND_NIGHT_SCALE, foamNightScale, OCEAN_HORIZON_WORLD_Y, WATER_FOAM_NIGHT_DIM } from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import { createWaterFx, resolveStarlight, resolveWaterFx } from '../../claudeville/src/presentation/character-mode/gpu/GpuFrameState.js';
import {
    liftMoonPathRgb,
    MOON_PATH_SILVER_TINT,
    MOON_PATH_UNGRADE_MIX,
    SEA_SWELL_GLSL,
    STARLIGHT_DENSITY,
    STARLIGHT_HOLD,
} from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { applyGradeToRgb, evaluateGrade, waterMaxSaturation } from '../../claudeville/src/presentation/character-mode/GradeEvaluator.js';
import { waterMoodFor } from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import { OPEN_SEA_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/openSea.js';
import { SCENE_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/scene.js';
import { WATER_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/water.js';
import { FRAME_UNIFORM_LAYOUT, createUniformViews, writeFrameUniforms } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/common.js';

const canvasSource = () => readFileSync(new URL('../../claudeville/src/presentation/character-mode/CanvasWaterState.js', import.meta.url), 'utf8');

const snapshot = (day, hour = 23) => createAtmosphereSnapshot({
    now: new Date(2026, 9, day, 12), hourOverride: hour,
    weatherOverride: 'clear', timelineMode: 'fixed',
});
const density = (a, level = 0) => resolveStarlight(a, a.weather, a.lightGrade, a.lighting.moonFill, level);

test('night starlight multiplies only the clock, star visibility, weather and moon terms', () => {
    const a = { sky: { starsAlpha: 0.7 } };
    const weather = { type: 'clear', cloudCover: 0.2 };
    const grade = { night: 0.8 };
    const at = (moon, level = 0, w = weather, g = grade) => resolveStarlight(a, w, g, moon, level);
    // NE P3.3 — moon attenuation keeps a 0.25 floor: 0.25 + 0.75 * darkMoon^2.
    assert.equal(at(0.1), 0.8 * 0.7 * 0.8 * (0.25 + 0.75 * 0.9 * 0.9));
    assert.equal(at(1), 0.8 * 0.7 * 0.8 * 0.25);
    assert.equal(at(0), 0.8 * 0.7 * 0.8);
    assert.equal(at(0, 2), 0, 'MINIMAL drops sparkle rather than adding another static layer');
    assert.equal(at(0, 3), 0);
    assert.equal(at(0, 1), at(0), 'REDUCED keeps sparse sparkle');
    for (const type of ['rain', 'storm']) assert.equal(at(0, 0, { ...weather, type }), 0);
    assert.equal(at(0, 0, { ...weather, cloudCover: 1 }), 0);
    assert.equal(at(0, 0, weather, { night: 0 }), 0);
    assert.equal(resolveStarlight({ sky: { starsAlpha: 0 } }, weather, grade, 0, 0), 0);
});

test('October new moon leaves glints, full moon keeps a 0.25 starlight floor, noon stays unchanged', () => {
    const newMoon = snapshot(9);
    const fullMoon = snapshot(26);
    assert.ok(density(newMoon) > 0.15, 'new-moon clear night admits sparkle');
    assert.ok(density(fullMoon) > 0 && density(fullMoon) < density(newMoon) * 0.4,
        `full moon keeps a faint starlight floor (${density(fullMoon).toFixed(4)} vs ${density(newMoon).toFixed(4)})`);
    assert.equal(density(snapshot(9, 12)), 0);
    const feed = { atmosphere: newMoon, weather: newMoon.weather, motionScale: 1, reducedMotion: true };
    const out = createWaterFx();
    const water = resolveWaterFx(feed, { zoom: 1 }, 0, newMoon.lightGrade, newMoon.lighting.moonFill, 1568, out);
    assert.equal(water, out, 'existing reusable result owns the scalar');
    assert.equal(water.fx[0], 0, 'reduced motion holds the water frame');
    assert.equal(water.starlight, density(newMoon), 'held tips retain their night density');
    resolveWaterFx(feed, { zoom: 1 }, 2, newMoon.lightGrade, newMoon.lighting.moonFill, 1568, out);
    assert.equal(out.starlight, 0, 'reused state clears when the budget sheds');
});

test('the shader twins sparkle only on crest tips in the moon road and hold each seeded group', () => {
    assert.equal(STARLIGHT_DENSITY, 0.12);
    assert.equal(STARLIGHT_HOLD, 4);
    let road = true;
    let noise = 0.05;
    const coords = [];
    const probes = [SEA_SWELL_GLSL, WATER_WGSL].map(source => waterLatticeProbe(source, 'starlightAt', ['p', 'cap', 'strength', 'tick'], {
        inMoonRoad: () => road,
        waterHash12(point) {
            coords.push([point.x, point.y]);
            return point.x === 307 ? 0.25 : noise;
        },
    }));
    for (const spark of probes) {
        coords.length = 0;
        assert.equal(spark({ x: 0, y: 0 }, 1, 1, 0), true);
        assert.deepEqual(coords.splice(0), [[307, 43], [311, 47]]);
        assert.equal(spark({ x: 1, y: 0 }, 1, 1, 2), true);
        assert.deepEqual(coords.splice(0), [[307, 43], [311, 47]], 'life holds until its seeded group advances');
        assert.equal(spark({ x: 0, y: 0 }, 1, 1, 3), true);
        assert.deepEqual(coords.splice(0), [[307, 43], [318, 50]]);
        assert.equal(spark({ x: 2, y: 0 }, 1, 1, 0), false, 'third texel is outside a tip');
        assert.equal(spark({ x: 0, y: 0 }, 0, 1, 0), false, 'no cap');
        assert.equal(spark({ x: 0, y: 0 }, 1, 0, 0), false, 'no strength');
        noise = 0.119;
        assert.equal(spark({ x: 0, y: 0 }, 1, 1, 0), true);
        assert.equal(spark({ x: 0, y: 0 }, 1, 0.5, 0), false);
        noise = 0.12;
        assert.equal(spark({ x: 0, y: 0 }, 1, 1, 0), false);
        noise = 0.05;
        road = false;
        assert.equal(spark({ x: 0, y: 0 }, 1, 1, 0), false);
        road = true;
    }
    const canvas = canvasSource();
    for (const expression of [
        'resolveStarlight(atmosphere, weather, grade, atmosphere?.lighting?.moonFill',
        'fx.deepTick + Math.floor(seed * STARLIGHT_HOLD)',
        'hash12(cx + 311 + life * 7, y + 47 + life * 3) >= STARLIGHT_DENSITY * fx.starlight',
        'if (riseMap[p] <= 0) continue',
        'let colour = palette.starlight',
        "canvasSeaMarkRgb(renderer, 'crest', x, y, true)",
    ]) assertShaderUses(canvas, expression);
});

test('the appended WebGPU scalar stages without shifting the existing frame fields', () => {
    const starlight = FRAME_UNIFORM_LAYOUT.fields.find(f => f.name === 'starlight');
    const cloudLone = FRAME_UNIFORM_LAYOUT.fields.find(f => f.name === 'cloudLone');
    assert.equal(starlight.offset, cloudLone.offset + 16);
    // E2-01's sky on the sea, E2-03's swell drift, BI-1's still water and
    // BI-8's surf glow, MS-1's mist and SEA-1's lift are appended after it,
    // so starlight keeps its slot.
    const names = FRAME_UNIFORM_LAYOUT.fields.map(f => f.name);
    assert.deepEqual(names.slice(names.indexOf('starlight')), ['starlight', 'waterSky', 'swellDrift', 'stillWater', 'surfGlow', 'mist', 'seaLift', 'firelight', 'seaState', 'groundWeather', 'mistBurn', 'snowLit', 'shadeRect', 'shade', 'mirrorRect', 'mirrorBreak', 'hazeStart', 'dawnShare', 'crestFlash', 'skyFar', 'skyNear', 'faceKey', 'faceExtra', 'planarRect', 'basinParams', 'depthRange', 'frontier']);
    const sky = FRAME_UNIFORM_LAYOUT.fields.find(f => f.name === 'waterSky');
    const drift = FRAME_UNIFORM_LAYOUT.fields.find(f => f.name === 'swellDrift');
    const still = FRAME_UNIFORM_LAYOUT.fields.find(f => f.name === 'stillWater');
    const glow = FRAME_UNIFORM_LAYOUT.fields.find(f => f.name === 'surfGlow');
    assert.ok(still.offset > drift.offset && glow.offset > still.offset, 'appended after the swell drift');
    const views = createUniformViews(FRAME_UNIFORM_LAYOUT.size);
    writeFrameUniforms(views, { starlight: 0.375, waterSky: [0.25, 0.5, 0.75, 0.125], swellDrift: 4097, stillWater: [1, 0.5], surfGlow: 0.25 });
    assert.equal(views.f32[starlight.offset / 4], 0.375);
    assert.deepEqual(Array.from(views.f32.slice(sky.offset / 4, sky.offset / 4 + 4)), [0.25, 0.5, 0.75, 0.125]);
    assert.equal(views.f32[drift.offset / 4], 4097);
    assert.deepEqual(Array.from(views.f32.slice(still.offset / 4, still.offset / 4 + 2)), [1, 0.5]);
    assert.equal(views.f32[glow.offset / 4], 0.25);
});

test('Canvas named crest keeps its own water stop and takes the same horizon haze', () => {
    const water = Array.from({ length: COAST_PALETTE.stops.length + 2 }, (_, i) => [20 + i, 40 + i, 60 + i]);
    const palette = {
        water,
        graded: { water: water.map(rgb => rgb.map(c => c / 255)), haze: [40 / 255, 60 / 255, 80 / 255], horizon: [0.3, 0.4, 0.5] },
        preimage: rgb => rgb,
    };
    const spec = { palette, hazeRows: 30, shades: new Map() };
    const renderer = { _outerOcean: { spec, stripRows: 400 } };
    const far = OCEAN_HORIZON_WORLD_Y + 500;
    const crest = water.at(-1);
    assert.equal(canvasSeaMarkRgb(renderer, 'crest', 0, far, true), (crest[0] << 16) | (crest[1] << 8) | crest[2]);
    const trough = water.at(-2);
    assert.equal(canvasSeaMarkRgb(renderer, 999, 0, far, true), (trough[0] << 16) | (trough[1] << 8) | trough[2], 'numeric stops keep their old clamp');
    assert.equal(canvasSeaMarkRgb(renderer, 'crest', 0, OCEAN_HORIZON_WORLD_Y, true), 0x283c50, 'haze covers starlight at the horizon as on GPU');
    assert.equal(canvasSeaMarkRgb(null, 'crest', 0, far, true), -1);
});

test('NE P2.4 (relaxes L1-4): the night sea drops 18 % at full night and keeps blue hour byte-identical in all three twins', () => {
    const rgb = [0.19, 0.26, 0.29];
    const l = rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
    const expectedAt = (night, scale) => [0.78, 0.94, 1.10].map((tone, i) => (rgb[i] + (l * tone - rgb[i]) * (night * 0.55)) * scale);
    // Full night (n = 1): 1 - 0.1 - 0.08 = 0.82 (18 % drop).
    applyWaterMood(rgb, { night: 1, storm: 0 }).forEach((channel, i) => assert.ok(Math.abs(channel - expectedAt(1, 0.82)[i]) < 1e-9));
    // Mid-transition (n = 0.75): smoothstep(0.5, 1, 0.75) = 0.5 -> 1 - 0.075 - 0.04 = 0.885.
    applyWaterMood(rgb, { night: 0.75, storm: 0 }).forEach((channel, i) => assert.ok(Math.abs(channel - expectedAt(0.75, 0.885)[i]) < 1e-9));
    // Blue hour (n = 0.375) and the smoothstep floor (n = 0.5): byte-identical to 1 - 0.1 * n.
    assert.deepEqual(applyWaterMood(rgb, { night: 0.375, storm: 0 }), expectedAt(0.375, 1 - 0.375 * 0.1));
    assert.deepEqual(applyWaterMood(rgb, { night: 0.5, storm: 0 }), expectedAt(0.5, 1 - 0.5 * 0.1));
    const { scene } = captureWebGlPrograms();
    for (const source of [scene, WATER_WGSL]) {
        const nightScale = scalarShaderExpression(source, 'color', ['u_waterMood', 'frame'], {}, '*=', '1.0');
        for (const [night, expected] of [[0, 1], [0.375, 0.9625], [0.5, 0.95], [0.75, 0.885], [1, 0.82]]) {
            const mood = { x: night };
            assert.ok(Math.abs(nightScale(mood, { waterMood: mood }) - expected) < 1e-9);
        }
    }
});

test('moon glint branches share the road width, density, and two silver stops', () => {
    let densityHash = 0;
    let stopHash = 0;
    let face = 1;
    const probes = [SEA_SWELL_GLSL, WATER_WGSL].map(source => waterLatticeProbe(source, 'glintDash',
        ['p', 'fragPx', 'glint', 'texelPx', 'tick'], {
            goldRoad: () => face,
            waterHash12: ({ x }) => x === 37 ? 0 : x === 5 ? stopHash : densityHash,
        }));
    for (const dash of probes) {
        const at = (x, kind = 3, strength = 1) => dash({ x: 0, y: 0 }, { x, y: 0 }, { x: 0, y: strength, z: kind, w: 0 }, 1, 0);
        assert.equal(at(0, 0), 0);
        assert.equal(at(4.749), 2);
        assert.equal(at(4.751), 0, 'moon half-width is 5 × 0.95');
        const weight = 1 - 2 / 4.75;
        densityHash = 0.28 * weight ** 1.25 - 1e-6;
        stopHash = weight * 0.85 - 1e-6;
        assert.equal(at(2), 2);
        stopHash += 2e-6;
        assert.equal(at(2), 1);
        densityHash += 2e-6;
        assert.equal(at(2), 0);
        for (const strength of [1, 0.4]) {
            const threshold = 0.28 * strength;
            densityHash = threshold - 1e-6;
            assert.equal(at(0, 3, strength), 2);
            densityHash = threshold + 1e-6;
            assert.equal(at(0, 3, strength), 0, `moon dash density scales with strength ${strength}`);
        }
        densityHash = 0;
        stopHash = 0.99;
        assert.equal(at(0, 1), 2, 'the golden sun branch keeps its full weight on a lit face');
        face = 0;
        assert.equal(at(0, 1), 0, 'a sheltered gap rejects even the lowest roll');
        assert.equal(at(0, 2), 2, 'noon ignores the sunset gaps');
        face = 1;
        stopHash = 0;
    }
    const canvas = canvasSource();
    for (const expression of [
        'maxHalf = (baseWidth + (bottom - view.y0) * grow) * (moon ? 0.95 : 1)',
        'half = (baseWidth + (y + 0.5 - view.y0) * grow) * (moon ? 0.95 : 1)',
        'density * glint.strength * Math.pow(weight, 1.25)',
        'colour = tone < weight * 0.85 ? hi : lo',
    ]) assertShaderUses(canvas, expression);
});

test('NE P3.3b: moon path lifts out of the night grade only at night and only for moon glints across all twins', () => {
    assert.ok(MOON_PATH_UNGRADE_MIX > 0 && MOON_PATH_UNGRADE_MIX < 1, 'named mix factor in (0, 1)');
    assert.deepEqual([...MOON_PATH_SILVER_TINT], [0.86, 0.92, 1.02]);

    const { scene, composite } = captureWebGlPrograms();
    const mixLit = MOON_PATH_UNGRADE_MIX.toFixed(2);
    const tintLit = MOON_PATH_SILVER_TINT.map(v => v.toFixed(2)).join(', ');
    for (const [source, color, stop, wgsl] of [
        [scene, 'color', 'poolAlbedo', false], [composite, 'c', 'stopColor', false],
        [SCENE_WGSL, 'color', 'poolAlbedo', true], [OPEN_SEA_WGSL, 'c', 'stopColor', true],
    ]) {
        const glint = wgsl ? 'frame.glint' : 'u_glint';
        const mood = wgsl ? 'frame.waterMood' : 'u_waterMood';
        const vec = wgsl ? 'vec3f' : 'vec3';
        assertShaderUses(source, wgsl ? `const MOON_PATH_UNGRADE_MIX: f32 = ${mixLit}` : `const float MOON_PATH_UNGRADE_MIX = ${mixLit}`);
        assertShaderUses(source, `MOON_PATH_SILVER_TINT${wgsl ? ': vec3f' : ''} = ${vec}(${tintLit})`);
        assertShaderUses(source, `if (${glint}.z > 2.5 && ${mood}.x > 0.0)`);
        assertShaderUses(source, `${color} = capSaturation(mix(${color}, ${stop} * MOON_PATH_SILVER_TINT, MOON_PATH_UNGRADE_MIX * ${mood}.x), waterMaxSat())`);
    }
    const canvas = canvasSource();
    for (const expression of [
        'if (index >= 4 && mood.night > 0)',
        'liftMoonPathRgb(graded, raw, mood.night, waterMaxSaturation(mood))',
        'const moonPostGrade = Boolean(glint && glint.kind === 3 && mood.night > 0 && atmosphere?.lightGrade)',
        'drawCarvedTerrainLayer(overlayCtx, renderer, state.path)',
    ]) assertShaderUses(canvas, expression);

    // Numerical contract: night moon stops lift cleanly past L* 55, stay cool silver (B >= G >= R, S <= 0.40, V6 cap, HSL L <= 0.70);
    // day frames (night = 0) and sun stops stay untouched.
    const hex01 = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
    const cieL = c => {
        const lin = c.map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
        const y = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
        return y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
    };
    const hsvS = c => { const mx = Math.max(...c), mn = Math.min(...c); return mx > 0 ? (mx - mn) / mx : 0; };
    const hslL = c => 0.5 * (Math.max(...c) + Math.min(...c));
    const seaPathCap = c => { const l = hslL(c); return l > 0.70 ? c.map(v => v * 0.70 / l) : c; };
    const clear = { type: 'clear', cloudCover: 0.08, fog: 0, intensity: 0 };

    // Day / golden hour: mood.night is 0, liftMoonPathRgb is a strict no-op.
    for (const hour of [12, 18]) {
        const grade = evaluateGrade({ minuteOfDay: hour * 60, weather: clear, moonFill: 0.86 });
        const mood = waterMoodFor({ lightGrade: grade, weather: clear });
        assert.equal(mood.night, 0, `${hour}:00 has water night mood 0`);
        for (const hex of ART_RAMPS.seaPath) {
            const raw = hex01(hex);
            const graded = applyGradeToRgb(raw, grade);
            assert.deepEqual(liftMoonPathRgb(graded, raw, mood.night, waterMaxSaturation(mood)), graded);
        }
    }

    // Night (22:00 and 02:00): bright moon stop (#c4d6e2) clears L* 55, both stops stay silver & capped.
    for (const hour of [22, 2]) {
        const grade = evaluateGrade({ minuteOfDay: hour * 60, weather: clear, moonFill: 0.86 });
        const mood = waterMoodFor({ lightGrade: grade, weather: clear });
        const maxS = waterMaxSaturation(mood);
        assert.equal(mood.night, 1);
        const [lo, hi] = [ART_RAMPS.seaPath[4], ART_RAMPS.seaPath[5]].map(hex => {
            const raw = hex01(hex);
            const graded = applyGradeToRgb(raw, grade);
            return seaPathCap(liftMoonPathRgb(graded, raw, mood.night, maxS));
        });
        assert.ok(cieL(hi) >= 60, `${hour}:00 bright moon stop L* ${cieL(hi).toFixed(1)} >= 60 (well above strip target 55)`);
        assert.ok(cieL(hi) > cieL(lo), `${hour}:00 bright stop exceeds dim stop`);
        for (const [label, c] of [['lo', lo], ['hi', hi]]) {
            assert.ok(c[2] >= c[1] && c[1] >= c[0], `${hour}:00 ${label} stays cool silver (${c.map(v => v.toFixed(3))})`);
            assert.ok(hsvS(c) <= Math.min(0.40, maxS) + 1e-6, `${hour}:00 ${label} S ${hsvS(c).toFixed(3)} <= ${maxS}`);
            assert.ok(hslL(c) <= 0.70 + 1e-6, `${hour}:00 ${label} HSL L ${hslL(c).toFixed(3)} <= 0.70`);
        }
    }
});

test('NE v0.67.1 F: night dims shoreline foam (k=0.22) and unlit dry sand (s=0.84) while day, starlight, surf glow, lit pools and grass/foliage stay unchanged', () => {
    assert.equal(WATER_FOAM_NIGHT_DIM, 0.22);
    assert.equal(DRY_SAND_NIGHT_SCALE, 0.84);
    assert.equal(foamNightScale({ night: 0 }), 1, 'daytime foam scale is 1');
    assert.equal(foamNightScale({ night: 1 }), 0.78, 'full night dims foam by 22 %');
    assert.equal(foamNightScale({ night: 0.5 }), 0.89);
    const { scene, composite } = captureWebGlPrograms();
    for (const source of [scene, WATER_WGSL]) {
        const scale = scalarShaderFunction(source, 'foamNightScale', ['u_waterMood', 'frame']);
        for (const value of [0, 0.5, 1]) {
            const mood = { x: value };
            assert.equal(scale(mood, { waterMood: mood }), foamNightScale({ night: value }));
        }
    }
    assertShaderUses(composite, 'whitecap ? WATER_FOAM * foamNightScale() : seaStopRgb(max(stop - lighter, 0.0))');
    assertShaderUses(OPEN_SEA_WGSL, 'albedo = WATER_FOAM * foamNightScale()');
    assertShaderUses(composite, 'if (starlightAt(cell, cap, u_starlight, tick)) albedo = WATER_FOAM_CREST');
    assertShaderUses(OPEN_SEA_WGSL, 'if (starlightAt(cell, cap, frame.starlight, tick)) albedo = WATER_FOAM_CREST');
    for (const [source, pool, mood, grade] of [
        [scene, 'vec3 poolAlbedo = sunBase', 'u_waterMood.x', 'applyTimeGradeFaced(color, !u_additive, k, snow, refN)'],
        [SCENE_WGSL, 'let poolAlbedo = sunBase', 'frame.waterMood.x', 'applyTimeGradeFaced(color, batch.additive == 0u, k, snow, &refN)'],
    ]) {
        assertShaderUses(source, 'if (color.r < color.g || color.r <= color.b + 0.08) return false');
        assertShaderUses(source, 'if (hasCoast && (sd > 0.0 || sd < -0.75)) return false');
        const tokens = shaderTokens(source).join(' ');
        const at = expression => tokens.indexOf(shaderTokens(expression).join(' '));
        const dim = at(`color *= mix(1.0, ${DRY_SAND_NIGHT_SCALE.toFixed(2)}, ${mood})`);
        assert.ok(at(pool) >= 0 && at(pool) < dim && dim < at(grade), 'pool albedo retains its light and dry sand dims before grading');
        assertShaderUses(source, `&& ${mood} > 0.0 && isDrySand(`);
    }
    // Hue guard check across C1 ramps: all dry sand stops match (raw & hazed), zero grass/foliage/snow/road stops match even on material 4.
    const hex01 = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
    const farHaze = [226 / 255, 235 / 255, 244 / 255];
    const sandHue = ([r, g, b]) => r >= g && r > b + 0.08;
    for (const hex of ART_RAMPS.sand) {
        const raw = hex01(hex);
        const hazed = raw.map((v, i) => v * farHaze[i]);
        assert.equal(sandHue(raw), true, `raw sand ${hex} passes dry-sand hue gate`);
        assert.equal(sandHue(hazed), true, `far-hazed sand ${hex} passes dry-sand hue gate`);
    }
    for (const rampName of ['grass', 'foliage', 'snow', 'road']) {
        for (const hex of ART_RAMPS[rampName]) {
            const raw = hex01(hex);
            const hazed = raw.map((v, i) => v * farHaze[i]);
            assert.equal(sandHue(raw), false, `raw ${rampName} ${hex} never dims as dry sand`);
            assert.equal(sandHue(hazed), false, `far-hazed ${rampName} ${hex} never dims as dry sand`);
        }
    }
});
