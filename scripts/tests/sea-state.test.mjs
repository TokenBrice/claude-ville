import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertShaderUses, shaderTokens } from './support/shader-probe.mjs';
import { goldRoad, swellRun } from '../../claudeville/src/presentation/character-mode/CanvasWaterState.js';
import { SEA_SWELL_GLSL, SWELL_LEE, SWELL_SET_NORMAL } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';
import { WATER_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/water.js';
import { SEA_SKY_WEIGHT, SEA_STATE } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { createSeaState, resolveSeaState, seaStateFor } from '../../claudeville/src/presentation/character-mode/gpu/GpuFrameState.js';
import { FRAME_UNIFORM_LAYOUT } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/common.js';
import { POST_FX_LEVELS } from '../../claudeville/src/presentation/character-mode/postfx/PostFxLadder.js';
import { resetLookStrengths, setLookStrength } from '../../claudeville/src/presentation/character-mode/LookStrengths.js';

const read = path => readFileSync(new URL(`../../claudeville/src/presentation/character-mode/${path}`, import.meta.url), 'utf8');
const strip = text => text.replace(/\s+/g, ' ');

test('SEA-2 / SEA-3: the GLSL and WGSL twins take the sky and set the sea state alike', () => {
    const glsl = strip(read('gpu/GpuWorldRenderer.js'));
    const water = strip(read('gpu/wgsl/water.js'));
    const openSea = strip(read('gpu/wgsl/openSea.js'));
    const scene = strip(read('gpu/wgsl/scene.js'));
    // The streak lattice: the same integer hashes, rows and lead on both.
    for (const src of [glsl, water]) {
        assert.ok(src.includes('waterLatticeHash(vec2(seg, row) + vec2(401.0, 19.0)) >= density') || src.includes('waterLatticeHash(vec2f(seg, row) + vec2f(401.0, 19.0)) >= density'));
        assert.ok(src.includes('${SEA_STATE.streakLength[0].toFixed(1)} + floor(waterLatticeHash(vec2(seg, row) + vec2(409.0, 23.0)) * ${SEA_STATE.streakLength[1].toFixed(1)})')
            || src.includes('${SEA_STATE.streakLength[0].toFixed(1)} + floor(waterLatticeHash(vec2f(seg, row) + vec2f(409.0, 23.0)) * ${SEA_STATE.streakLength[1].toFixed(1)})'));
        assert.ok(src.includes('float x = p.x - u_seaState.z;') || src.includes('let x = p.x - frame.seaState.z;'));
    }
    // The sky's hue at the water's own value, guarded against an absent sky.
    assert.ok(glsl.includes('return clamp(mix(c, sky * (l / ls), w), 0.0, 1.0);'));
    assert.ok(water.includes('return clamp(mix(c, sky * (l / ls), w), vec3f(0.0), vec3f(1.0));'));
    assert.ok(glsl.includes('if (ls < 0.01) return c;') && water.includes('if (ls < 0.01) { return c; }'));
    // Only lit slopes, static caps and calm lanes take it; never foam.
    assert.ok(glsl.includes('float take = !whitecap && (litSlope || cap > 0.0) ? u_seaState.x : 0.0;'));
    assert.ok(openSea.includes('if (!whitecap && (litSlope || cap > 0.0)) { take = frame.seaState.x; }'));
    assert.ok(glsl.includes('vec3 sky = inSunRoad(cell, texelPx, u_glint, u_camera.z) ? u_skyFar.rgb : u_waterSky.rgb;'));
    assert.ok(openSea.includes('if (inSunRoad(cell, texelPx, frame.glint, frame.cameraScale)) { sky = frame.skyFar.rgb; }'));
    // In-map open water: the cool sky only, laid after the grade under the dynamic V6 cap.
    assert.ok(glsl.includes('color = capSaturation(seaSkyHue(color, u_waterSky.rgb, seaSkyTake), waterMaxSat());'));
    assert.ok(scene.includes('color = capSaturation(seaSkyHue(color, frame.waterSky.rgb, seaSkyTake), waterMaxSat());'));
    // Calm: no caps, no deep dashes on open water, in both passes and dialects.
    assert.ok(glsl.includes('float cap = calm ? 0.0 : swellCap(cell, s, near, paw);'));
    assert.ok(openSea.includes('if (!calm) { cap = swellCap(cell, s, near, paw); }'));
    assert.ok(glsl.includes('} else if (stop >= 2 && !(openWater && seaCalm())) {'));
    assert.ok(water.includes('} else if (stop >= 2 && !(openWater && seaCalm())) {'));
    assert.ok(FRAME_UNIFORM_LAYOUT.fields.some(field => field.name === 'seaState'));
});

test('long sea strokes and the low sun leave irregular gaps in world space', () => {
    const samples = Array.from({ length: 1600 }, (_, i) => i);
    const along = x => x - 680 * SWELL_SET_NORMAL[0];
    const row = samples.map(x => swellRun(x, 680, along(x), 5));
    const road = samples.slice(0, 850).map(y => goldRoad(1450, 180 + y));
    for (const [values, maxRun] of [[row, 290], [road, 75]]) {
        assert.ok(values.every(v => v >= 0 && v <= 1), 'the envelope can only remove energy');
        assert.ok(values.filter(v => v === 1).length > values.length / 4, 'keep full-strength faces');
        const marks = values.map(v => v > 0.5 ? 'x' : '-').join('');
        const runs = marks.match(/x+/g).slice(1, -1);
        assert.ok(runs.every(r => r.length < maxRun));
        assert.ok(new Set(runs.map(r => r.length)).size >= 4, 'unequal packets');
        assert.ok(new Set(marks.match(/-+/g).map(g => g.length)).size >= 3, 'unequal gaps');
        assert.ok(marks.includes('-----'), 'quiet water spans several texels');
    }
    const [x, y] = SWELL_LEE;
    const a = x - y * SWELL_SET_NORMAL[0];
    for (let band = 0; band < 12; band++) assert.equal(swellRun(x, y, a, band), 0);
    assert.ok(row.some((v, i) => v === 0 && swellRun(i, 680, along(i), 6) === 1), 'gaps stagger across bands');
});

test('the two GPU paths share the packet, chop and low-sun math', () => {
    // Normalize declarations only, leaving operators, constants and argument order intact.
    function body(src, name) {
        const start = src.indexOf(' ' + name + '(');
        assert.ok(start >= 0);
        const open = src.indexOf('{', start);
        return shaderTokens(src.slice(open, src.indexOf('}', open))
            .replace(/(float|vec2) (\w+) =/g, 'let $2 =').replaceAll('vec2f', 'vec2'));
    }
    for (const fn of ['swellRun', 'chopPhase', 'goldRoad']) {
        assert.deepEqual(body(SEA_SWELL_GLSL, fn), body(WATER_WGSL, fn), fn);
    }
    for (const src of [SEA_SWELL_GLSL, WATER_WGSL]) {
        assertShaderUses(src, 'dx >= halfLen || swellRun(p, along, floor(s)) < 0.5');
        assertShaderUses(src, 'glint.z > 1.5 || goldRoad(p) > 0.5');
    }
});

test('wave and chop envelopes use the same crest for height, noise and packet gaps', () => {
    const canvas = read('CanvasWaterState.js');
    assertShaderUses(canvas, 'const wave = Math.floor(s + 0.5)');
    assertShaderUses(canvas, 'swellHeight(height, packet, along, wave) * swellRun(x, y, along, wave)');
    assertShaderUses(canvas, 'seaNoise(along / 82, wave + 5)');
    assertShaderUses(canvas, 'Math.floor(c + 0.5) * 5.1');
    assertShaderUses(canvas, 'swellRun(x, y, along * 1.4, Math.floor(c + 0.5))');
    function assertNearestCrest(src) {
        assertShaderUses(src, 'wave = floor(s + 0.5)');
        assertShaderUses(src, 'swellHeight(along, wave) * swellRun(p, along, wave)');
        assertShaderUses(src, 'along / 82.0, wave + 5.0');
        assertShaderUses(src, 'chop = floor(c + 0.5)');
        assertShaderUses(src, 'chop * 5.1');
        assertShaderUses(src, '(1.0 - 0.30 * farCalm) * swellRun(p, along * 1.4, chop)');
    }
    assertNearestCrest(WATER_WGSL);
    // Until the WebGL2 update lands, its body still uses the preceding crest.
    assertShaderUses(SEA_SWELL_GLSL, 'swellHeight(along, floor(s)) * swellRun(p, along, floor(s))');
    assertShaderUses(SEA_SWELL_GLSL, '(1.0 - 0.30 * farCalm) * swellRun(p, along * 1.4, floor(c))');
});

test('SEA-3: the knot wind sets calm, breeze, fresh and storm, with hysteresis', () => {
    assert.equal(seaStateFor({ type: 'fog', windX: 0.1 }, 1), 0);
    assert.equal(seaStateFor({ type: 'clear', windX: 0.35 }, 1), 1);
    assert.equal(seaStateFor({ type: 'partly-cloudy', windX: 0.55 }, 1), 1);
    assert.equal(seaStateFor({ type: 'rain', windX: -0.9 }, 1), 2);
    assert.equal(seaStateFor({ type: 'storm', windX: -1.3 }, 1), 3);
    // Hysteresis: a calm sea stays calm a little past the threshold.
    assert.equal(seaStateFor({ type: 'clear', windX: SEA_STATE.calm + SEA_STATE.hysteresis / 2 }, 1, 0), 0);
    assert.equal(seaStateFor({ type: 'clear', windX: SEA_STATE.calm + SEA_STATE.hysteresis / 2 }, 1, 1), 1);
    // A weaker look reaches less of the ladder.
    assert.equal(seaStateFor({ type: 'overcast', windX: 0.75 }, 0.5), 1);
});

test('SEA-2 / SEA-3: off at 0 and at MINIMAL; the sky fades with night; streaks hold under reduced motion', () => {
    const feed = { timeMs: 100000, atmosphere: { weather: { type: 'rain', windX: -0.9 } } };
    try {
        setLookStrength('sea2', 0);
        setLookStrength('sea3', 0);
        assert.deepEqual(Array.from(resolveSeaState(feed, POST_FX_LEVELS.FULL, 0).uniform), [0, -1, 0, 0]);
        setLookStrength('sea2', 1);
        setLookStrength('sea3', 1);
        assert.deepEqual(Array.from(resolveSeaState(feed, POST_FX_LEVELS.MINIMAL, 0).uniform), [0, -1, 0, 0]);
        assert.equal(resolveSeaState(feed, POST_FX_LEVELS.FULL, 0).uniform[0], Math.round(SEA_SKY_WEIGHT * 32) / 32, 'stepped in 1/32');
        assert.equal(resolveSeaState(feed, POST_FX_LEVELS.FULL, 1).uniform[0], 0, 'night unchanged');
        const state = createSeaState();
        resolveSeaState({ ...feed, timeMs: 100000 }, POST_FX_LEVELS.FULL, 0, state);
        assert.equal(state.uniform[1], 2);
        assert.ok(state.uniform[3] < 0, 'a west wind leads the streaks west');
        resolveSeaState({ ...feed, timeMs: 101000 }, POST_FX_LEVELS.FULL, 0, state);
        const moved = state.uniform[2];
        assert.ok(moved > 0 && moved % 1 === 0, 'whole px steps');
        assert.ok(Math.abs(moved - (SEA_STATE.streakWrap - 3)) < 1e-9, 'one px per two 6 Hz ticks, downwind');
        resolveSeaState({ ...feed, timeMs: 109000, reducedMotion: true }, POST_FX_LEVELS.FULL, 0, state);
        assert.equal(state.uniform[2], moved, 'reduced motion holds the streaks');
    } finally {
        resetLookStrengths();
    }
});

// r2 (D3) — under reduced motion the state still follows the weather.
test('SEA-3: a reduced-motion sea follows fog, then rain, then storm', () => {
    setLookStrength('sea3', 1);
    const state = createSeaState();
    const at = (weather, timeMs) => resolveSeaState({ timeMs, reducedMotion: true, atmosphere: { weather } }, POST_FX_LEVELS.FULL, 0, state).uniform[1];
    assert.equal(at({ type: 'fog', windX: 0.1 }, 1000), 0);
    assert.equal(at({ type: 'rain', windX: -0.9 }, 1000), 2, 'a held clock still reads the rain');
    assert.equal(at({ type: 'storm', windX: -1.3 }, 1000), 3);
    assert.equal(state.uniform[2], 0, 'the streaks hold still');
    resetLookStrengths();
});
