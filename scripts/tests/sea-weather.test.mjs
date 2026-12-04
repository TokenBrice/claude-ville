import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertShaderUses, captureWebGlPrograms, captureWebGpuFrame, scalarShaderExpression, scalarShaderFunction } from './support/shader-probe.mjs';
import { WATER_WGSL, WATER_SCENE_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/water.js';
import { SCENE_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/scene.js';
import { OPEN_SEA_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/openSea.js';
import { ATMOSPHERE_SCENE_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/atmosphere.js';
import { MAP_SIZE, TILE_WIDTH } from '../../claudeville/src/config/constants.js';
import { COAST_FIELD_FLAGS, DEPTH_BOUNDS, openSeaSquall, RAIN_START_PRECIPITATION, SHOWER_STRENGTH, SQUALL_HALF_WIDTH } from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import {
    SURF_GLOW_MONTHS,
    SWELL_DRIFT_STEP_MS,
    SWELL_DRIFT_WRAP_ROWS,
    createWaterFx,
    resolveSurfGlow,
    resolveWaterFx,
    surfGlowBloomNight,
    swellDriftRows,
} from '../../claudeville/src/presentation/character-mode/gpu/GpuFrameState.js';
import { NOON_DASH_HOLD, SEA_SWELL_GLSL, SWELL_SET_NORMAL, SWELL_SET_PERIOD, SWASH_PEEL_ROWS, SWASH_STEP_RATE, SWASH_STEP_TILES } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';
import { createAtmosphereSnapshot } from '../../claudeville/src/presentation/character-mode/AtmosphereState.js';
import { resetLookStrengths, setLookStrength } from '../../claudeville/src/presentation/character-mode/LookStrengths.js';

const read = path => readFileSync(new URL(`../../claudeville/src/presentation/character-mode/${path}`, import.meta.url), 'utf8');
const RAIN = { type: 'rain', nextType: 'rain', transitionProgress: 1, precipitation: 0.9, windX: -0.4, intensity: 0.82, cloudCover: 0.92 };

// E2-04 — showers cross the sea while it rains: the squall's patch stays on
// the sea once the rain falls, weaker, carried by the cloud courses' drift.
test('a shower crosses the sea only while it rains, weaker than the squall', () => {
    assert.equal(openSeaSquall({ type: 'clear', nextType: 'clear', precipitation: 0 }, 1000), null);
    assert.equal(openSeaSquall({ ...RAIN, precipitation: RAIN_START_PRECIPITATION / 2 }, 2000), null);
    const shower = openSeaSquall(RAIN, 3000);
    assert.ok(shower, 'raining: a shower on the sea');
    assert.equal(shower.halfWidth, SQUALL_HALF_WIDTH);
    assert.equal(shower.strength, SHOWER_STRENGTH);
    const light = openSeaSquall({ ...RAIN, precipitation: 0.1 }, 3000);
    assert.ok(light.strength < shower.strength && light.strength > 0, 'light rain lays a thinner shower');
    assert.equal(Number.isInteger(shower.x), true, 'the patch steps whole world px');
});

test('the shower drifts downwind on the motion clock, wraps far off the island, and holds when the clock stops', () => {
    const reach = MAP_SIZE * TILE_WIDTH / 2 + SQUALL_HALF_WIDTH + 1400;
    let t = 10000;
    let last = openSeaSquall(RAIN, t);
    let wraps = 0;
    let moved = 0;
    for (let i = 0; i < 2400; i++) {
        t += 1000;
        const next = openSeaSquall(RAIN, t);
        assert.ok(Math.abs(next.x) <= reach, `x ${next.x} past the loop`);
        const dx = next.x - last.x;
        if (Math.abs(dx) > reach) {
            wraps++;
            // Wrapping happens only where the whole patch is off the island.
            assert.ok(Math.abs(last.x) > MAP_SIZE * TILE_WIDTH / 2 + SQUALL_HALF_WIDTH, `wrapped at ${last.x}`);
        } else {
            assert.ok(dx <= 0, 'a west wind carries it west');
            moved += -dx;
        }
        last = next;
    }
    assert.ok(moved > 1000 && wraps >= 1, `moved ${moved}, wraps ${wraps}`);
    const held = openSeaSquall(RAIN, t);
    assert.equal(openSeaSquall(RAIN, t).x, held.x, 'a stopped motion clock holds the shower');
});

// RG-5 — the shower's pass crosses the island row, so the in-map open water
// takes the squall's courses too (GLSL and WGSL, one helper with the open
// sea), and the WebGL scene program receives the squall uniforms.
test('the squall and shower reach the in-map open water on both GPU backends', () => {
    const { renderer, scene, composite } = captureWebGlPrograms();
    const motionTime = 40_000;
    const feed = { weather: RAIN, timeMs: motionTime };
    const camera = { zoom: 1 };
    const squall = openSeaSquall(RAIN, motionTime);
    const wgpu = captureWebGpuFrame();
    for (const level of [0, 2]) {
        const expected = level === 0 ? [squall.x, squall.y, squall.halfWidth, squall.strength] : [0, 0, 1, 0];
        renderer.qualityLadder.setOverride(level);
        renderer.prepareFrame(feed);
        renderer._setSceneUniforms(feed, camera, level);
        renderer._uploadOpenSeaUniforms(level, camera, feed);
        assert.deepEqual(renderer.compositeProgram.uniforms.get('u_seaOn'), [1]);
        for (const program of [renderer.sceneProgram, renderer.compositeProgram]) {
            assert.deepEqual(program.uniforms.get('u_squall'), expected);
            assert.deepEqual(program.uniforms.get('u_squallFall'), [level === 0 ? squall.fall : 0]);
            for (const uniform of ['u_seaSunlit', 'u_seaLift', 'u_seaState', 'u_seaGust', 'u_seaGustRect']) {
                assert.ok(program.uniforms.has(uniform), uniform);
            }
        }
        wgpu.stage(feed, camera, level);
        assert.equal(wgpu.seaOn, true);
        assert.deepEqual(wgpu.readUniform('squall', 4), Float32Array.from(expected));
        assert.equal(wgpu.readUniform('squallFall')[0], Math.fround(level === 0 ? squall.fall : 0));
    }

    for (const source of [scene, WATER_SCENE_WGSL]) {
        const isOpenWater = scalarShaderExpression(source, 'seaOpenWater',
            ['u_terrainBatch', 'u_squall', 'u_cloud', 'batch', 'frame', 'stop', 'p'], {
                float: Number, f32: Number, openSeaStop: depth => depth, openSeaDepth: p => p, waterBayer4: () => 0,
            }, '=', source === scene ? 'u_terrainBatch' : 'batch');
        const open = (terrain, rain, cloud, stop, depth) => {
            const squallUniform = { w: rain };
            const cloudUniform = { w: cloud };
            return isOpenWater(terrain, squallUniform, cloudUniform, { terrainBatch: +terrain }, {
                squall: squallUniform, cloud: cloudUniform,
            }, stop, depth);
        };
        assert.equal(Boolean(open(true, 1, 0, 3, 3)), true);
        assert.equal(Boolean(open(true, 0, 1, 3, 3)), true);
        assert.equal(Boolean(open(true, 0, 0, 3, 3)), false);
        assert.equal(Boolean(open(true, 1, 1, 1, 0)), false);
        assert.equal(Boolean(open(true, 1, 1, 2, 3)), false);
        assert.equal(Boolean(open(false, 1, 1, 3, 3)), false);
    }
    for (const source of [composite, OPEN_SEA_WGSL]) {
        assertShaderUses(source, 'shade = max(shade, squallShade(cell, n, order))');
    }
    for (const [source, uniform] of [[scene, 'u_squall'], [WATER_WGSL, 'frame.squall']]) {
        const edge = scalarShaderExpression(source, 'edge', ['d', 'n', 'order', 'u_squall', 'frame'], { length: Math.abs }, '=', 'length');
        const squall = { z: 12 };
        assert.equal(edge(0.5, 0.5, 0.5, squall, { squall }), 0.5, uniform);
        assert.equal(edge(0.5, 1, 1, squall, { squall }), 0.875, uniform);
    }
    for (const source of [scene, ATMOSPHERE_SCENE_WGSL]) {
        assertShaderUses(source, 'max(cloud, squall * 0.085)');
        assertShaderUses(source, '1.0, 0.96, 0.84');
    }
    for (const source of [scene, SCENE_WGSL]) {
        assertShaderUses(source, 'applySeaCourses(color, artCell, poolOrder,');
    }
    for (const source of [scene, ATMOSPHERE_SCENE_WGSL]) {
        assertShaderUses(source, 'sum += applySeaCourses(color, cell, bayer4(cell), rowPx,');
    }
    // The pass the in-map rule exists for: the shower crosses the island row.
    const reach = MAP_SIZE * TILE_WIDTH / 2;
    let inside = 0;
    for (let t = 0; t < 4_000_000; t += 5000) {
        const shower = openSeaSquall(RAIN, t);
        if (Math.abs(shower.x) < reach) inside++;
    }
    assert.ok(inside > 0, 'the shower passes over the map, not only the open sea');
});

// E2-05 — the swash at the cliff's foot breaks over the cliff's mirror too,
// in all three swash copies.
test('the cliff-foot swash flag reaches the GLSL, WGSL and Canvas swash', () => {
    assert.equal(COAST_FIELD_FLAGS.cliffSurf, 32);
    const { scene } = captureWebGlPrograms();
    for (const source of [scene, WATER_SCENE_WGSL]) {
        assertShaderUses(source, 'if ((flags & 32u) == 0u && waterStopIndex(color) < 0');
    }
    const canvas = read('CanvasWaterState.js');
    assertShaderUses(canvas, 'const cliff = (flags & COAST_FIELD_FLAGS.cliffSurf) !== 0');
    assertShaderUses(canvas, 'swashCode(k, sd, posMod(step + band, SWASH_WAVE), x, y, cliff, lagoon)');
});

// E2-03 — rolling swell sets: one world row every SWELL_DRIFT_STEP_MS of the
// motion clock (a pure function of it, so a frozen clock holds the sea), the
// same drift added to every copy of swellPhase.
test('the swell drift steps one row per step of the motion clock, in every swellPhase', () => {
    // Relaxed 2026-11-23 (operator decision): ~500 ms per world row for visibly rolling swells.
    assert.ok(SWELL_DRIFT_STEP_MS >= 400 && SWELL_DRIFT_STEP_MS <= 600, 'about one row every 500 ms');
    assert.equal(SWASH_STEP_TILES, 0.05, 'coast swash step reach widened to 0.05 tiles');
    assert.equal(NOON_DASH_HOLD, 3, 'noon glints hold for 3 water ticks');
    assert.deepEqual([...DEPTH_BOUNDS], [0.42, 0.95, 1.65, 2.5, 3.4], 'spread shallow DEPTH_BOUNDS (narrowed 2026-11-24)');
    assert.equal(swellDriftRows(0), 0);
    assert.equal(swellDriftRows(undefined), 0);
    assert.equal(swellDriftRows(SWELL_DRIFT_STEP_MS - 1), 0);
    assert.equal(swellDriftRows(SWELL_DRIFT_STEP_MS), 1);
    assert.equal(swellDriftRows(SWELL_DRIFT_STEP_MS * 41.5), 41);
    assert.equal(SWELL_DRIFT_WRAP_ROWS % 150, 0, 'wraps on whole set periods');
    assert.equal(swellDriftRows(SWELL_DRIFT_STEP_MS * (SWELL_DRIFT_WRAP_ROWS + 3)), 3);
    const fx = resolveWaterFx({ timeMs: SWELL_DRIFT_STEP_MS * 7, motionScale: 1, weather: { type: 'clear' } }, { zoom: 1 }, 0, { sunBand: 0, night: 0 }, 0, 1920, createWaterFx());
    assert.equal(fx.swellDrift, 7);
    assertShaderUses(SEA_SWELL_GLSL, `+ u_swellDrift) / ${SWELL_SET_PERIOD.toFixed(1)}`);
    // Flatten the noise field to isolate the wave's spatial slope and clock drift.
    const phase = scalarShaderFunction(WATER_WGSL, 'swellPhase', ['p', 'frame'], {
        vec2f: (x, y) => ({ x, y }),
        dot: (a, b) => a.x * b.x + a.y * b.y,
        seaNoise: () => 0,
    }, body => body.replace(/seaNoise \( p \/ vec2f \( [^)]* \) \+ vec2f \( [^)]* \) \)/g, 'seaNoise()'));
    const origin = { x: 0, y: 0 };
    const downwave = { x: 25, y: 30 };
    const frame = { swellDrift: fx.swellDrift };
    assert.equal(phase(origin, frame), fx.swellDrift / SWELL_SET_PERIOD);
    assert.equal(phase(downwave, frame), (downwave.x * SWELL_SET_NORMAL[0] + downwave.y + fx.swellDrift) / SWELL_SET_PERIOD);
    const canvas = read('CanvasWaterState.js');
    assertShaderUses(canvas, 'return (x * normal + y + drift) / SWELL_SET_PERIOD');
    assertShaderUses(canvas, 'swellDrift: swellDriftRows(renderer.motionTimeMs)');
    const held = resolveWaterFx({ timeMs: SWELL_DRIFT_STEP_MS * 7, reducedMotion: true }, { zoom: 1 }, 0, {}, 0, 1920);
    assert.equal(held.swellDrift, fx.swellDrift, 'a held World clock retains the same drift row');
    assert.equal(held.fx[0], 0);
    assert.equal(held.fx[3], 0);
});

// BI-3 — the surf peels along the shore: one 12-step wave (in 4, out 3, rest
// 5) whose step adds the texel's band of SWASH_PEEL_ROWS world rows, so the
// band below meets each wave one step first (the front runs north from the
// south point), every fourth wave of a set reaching one lattice step further
// at its peak; QW-4 — lagoon banks (coast flag 128, caps 3) lap at half
// reach. The same rule in all three swash copies.
test('the surf peels along the shore and lagoon banks lap at half reach, in all three swash copies', () => {
    assert.equal(1e6 * SWASH_STEP_RATE % 48, 0, 'the 1000 s shader-clock wrap holds whole 48-step sets');
    assert.ok(12 / SWASH_STEP_RATE >= 1000, 'a wave lasts more than a second (slow band)');
    assert.ok(SWASH_STEP_RATE * 1000 <= 12, 'its steps stay at 12 Hz or slower');
    const { scene } = captureWebGlPrograms();
    for (const source of [scene, WATER_SCENE_WGSL]) {
        const swashStep = scalarShaderExpression(source, 'swashStep', ['u_time', 'u_waterFx', 'frame', 'px']);
        const at = (timeMs, scale, y) => swashStep(timeMs, { x: scale }, { timeMs, waterFx: { x: scale } }, { y });
        assert.equal(at(0, 1, 0), 0);
        assert.equal(at(1000, 1, 0), 4);
        assert.equal(at(1000, 1, SWASH_PEEL_ROWS), 5);
        assert.equal(at(1e6, 0, SWASH_PEEL_ROWS), 1, 'the positional peel holds when the water clock stops');
        assertShaderUses(source, 'reach *= 0.5; extent *= 0.5');
        const mod = source === scene ? 'mod' : 'glslMod';
        assertShaderUses(source, `else if (${mod}(floor(swashStep / 12.0), 4.0) < 0.5 && reach > 2.5) reach += 1.0`);
    }
    assert.equal(COAST_FIELD_FLAGS.lagoon, 128);
    const canvas = read('CanvasWaterState.js');
    assertShaderUses(canvas, 'swashStep: Math.floor(t * SWASH_STEP_RATE * clock)');
    assertShaderUses(canvas, 'const band = Math.floor(y / SWASH_PEEL_ROWS)');
    assertShaderUses(canvas, 'swashBig[posMod(3 - band, SWASH_SET)].push(i, peak)');
    assertShaderUses(canvas, 'reach *= 0.5; extent *= 0.5');
});

// BI-8 (D6) — the summer surf glow is rare and clock-and-weather only: calm,
// moonless July-to-September nights of a seeded bloom, never by day, in rain
// or under a bright moon, nothing with the swash off or at look strength 0.
test('the summer surf glow fires on a few calm, moonless summer nights a year and nowhere else', () => {
    const glowAt = (date, patch = {}) => {
        const snap = createAtmosphereSnapshot({ now: date });
        const weather = patch.weather || snap.weather;
        return resolveSurfGlow(snap, weather, snap.lightGrade, patch.moonFill ?? snap.lighting.moonFill, patch.swash ?? true);
    };
    for (const year of [2026, 2027, 2028]) {
        const nights = [];
        for (let day = 0; day < 365; day++) {
            const evening = new Date(year, 0, 1 + day, 23, 30);
            const late = new Date(year, 0, 2 + day, 1, 0);
            if (Math.max(glowAt(evening), glowAt(late)) > 0) nights.push(evening);
            assert.equal(glowAt(new Date(year, 0, 1 + day, 13, 0)), 0, 'never by day');
        }
        assert.ok(nights.length >= 1 && nights.length <= 15, `${year}: ${nights.length} glow nights`);
        for (const night of nights) assert.ok(SURF_GLOW_MONTHS.includes(night.getMonth()), `${night.toDateString()} is a summer night`);
    }
    const night = new Date(2026, 6, 13, 1, 0);
    assert.ok(glowAt(night) > 0.9, 'a calm new-moon bloom night glows');
    assert.equal(surfGlowBloomNight(new Date(2026, 6, 12, 22, 0)), true, 'the night keeps its evening\'s bloom past midnight');
    assert.equal(glowAt(new Date(2026, 6, 12, 23, 30), { weather: { type: 'partly-cloudy', windX: 0.55 } }), 0, 'a partly cloudy breeze keeps the bloom dark');
    assert.equal(glowAt(night, { swash: false }), 0, 'no swash, no glow (reduced motion, MINIMAL)');
    assert.equal(glowAt(night, { moonFill: 0.6 }), 0, 'a bright moon puts it out');
    assert.equal(glowAt(night, { weather: { type: 'clear', windX: 0.55 } }), 0, 'a breeze breaks it');
    assert.equal(glowAt(night, { weather: { type: 'rain', windX: 0.2, precipitation: 0.5 } }), 0, 'never in rain');
    try {
        setLookStrength('bi8', 0);
        assert.equal(glowAt(night), 0, 'look strength 0 is today\'s frame');
        setLookStrength('bi8', 0.5);
        const half = glowAt(night);
        resetLookStrengths();
        assert.ok(Math.abs(half - 0.5 * glowAt(night)) < 1e-9, 'half strength, half the glow');
    } finally {
        resetLookStrengths();
    }
});
