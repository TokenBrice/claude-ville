import test from 'node:test';
import assert from 'node:assert/strict';
import { assertShaderUses, captureWebGlPrograms, captureWebGpuFrame, scalarShaderExpression, scalarShaderFunction, shaderTokens } from './support/shader-probe.mjs';
import { MIST, resolveMist, resolveOccluderChannel } from '../../claudeville/src/presentation/character-mode/gpu/GpuFrameState.js';
import { MIST_GLSL } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';
import { SCENE_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/scene.js';
import { OPEN_SEA_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/openSea.js';
import { MIST_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/atmosphere.js';
import { effectBudgetMode } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { DAWN_MIST_SHARE, mistDensity } from '../../claudeville/src/presentation/character-mode/WeatherRenderer.js';
import { POST_FX_LEVELS } from '../../claudeville/src/presentation/character-mode/postfx/PostFxLadder.js';
import { resetLookStrengths, setLookStrength } from '../../claudeville/src/presentation/character-mode/LookStrengths.js';

const FOG = { type: 'fog', intensity: 0.85, fog: 0.89 };

test('both shaders use the same ordered mist courses, including the seam and body cap', () => {
    const probes = [MIST_GLSL, MIST_WGSL].map(source => scalarShaderFunction(source, 'mistCourseAt', ['depth', 'slope', 'order']));
    const step = MIST.coursePx;
    for (const [depth, slope, order, expected] of [
        [-2 * step, 0, 0, 0], [0, 0, 0.5, 1], [0.9 * step, step, 0.2, 2],
        [0.9 * step, step, 0.95, 1], [9 * step, 0, 0.5, 3],
    ]) {
        assert.deepEqual(probes.map(probe => probe(depth, slope, order)), [expected, expected]);
    }
    // A thin mist lays no first course, never a lattice of dots over the land:
    // the dither lives only in the narrow edge just above MIST.thin.
    for (const source of [MIST_GLSL, MIST_WGSL]) {
        const course = (share, order) => scalarShaderFunction(source, 'mistCourse', ['ground', 'h', 'near', 'upright', 'order'], {
            mistTopAt: () => share * step, vec2: () => 0, vec2f: () => 0,
            mistCourseAt: scalarShaderFunction(source, 'mistCourseAt', ['depth', 'slope', 'order']),
        })(0, 0, 1, false, order);
        const orders = Array.from({ length: 16 }, (_, i) => i / 16);
        for (const share of [0.02, 0.1, 0.2, MIST.thin]) assert.deepEqual(orders.filter(order => course(share, order) > 0), [], `top ${share}`);
        for (const share of [MIST.thin + MIST.seamMin, 0.5, 0.9]) assert.ok(orders.every(order => course(share, order) >= 1), `top ${share}`);
        const edge = orders.filter(order => course(MIST.thin + MIST.seamMin / 2, order) > 0).length;
        assert.ok(edge > 0 && edge < 16, 'the seam itself is dithered');
    }
    const { renderer, scene, composite } = captureWebGlPrograms();
    for (const source of [scene, SCENE_WGSL]) {
        assertShaderUses(source, 'mistCourse(recvGround, mistH, mistNear, mistH > 0.5, bayer4(floor(artCell * 0.5)))');
        assertShaderUses(source, 'if (recvClass == 2) mist = min(mist, 1.0)');
    }
    for (const source of [composite, OPEN_SEA_WGSL]) {
        assertShaderUses(source, 'mistCourse(cell + 0.5, crestH, seaMistNear, false, waterBayer4(floor(cell * 0.5)))');
    }
    assertShaderUses(composite, 'if (u_mist.w > 0.0)');
    assertShaderUses(scene, 'nativePixel(vec2(gl_FragCoord.x, u_resolution.y - gl_FragCoord.y))');
    assertShaderUses(SCENE_WGSL, 'nativePixel(vec2f(glFragCoord.x, frame.resolution.y - glFragCoord.y))');
    assertShaderUses(scene, 'smoothstep(0.18, 0.98, (u_nativeResolution.y - px.y) / max(1.0, u_nativeResolution.y))');
    assertShaderUses(SCENE_WGSL, 'smoothstep(0.18, 0.98, (frame.nativeResolution.y - px.y) / max(1.0, frame.nativeResolution.y))');
    const feed = { mistDensity: 0.75, mistBurn: [0.25, 0.75], reducedMotion: true, atmosphere: { weather: { type: 'clear' } } };
    const camera = { zoom: 1 };
    renderer.qualityLadder.setOverride(POST_FX_LEVELS.FULL);
    renderer.prepareFrame(feed);
    renderer._setSceneUniforms(feed, camera, POST_FX_LEVELS.FULL);
    renderer._uploadOpenSeaUniforms(POST_FX_LEVELS.FULL, camera, feed);
    const wgpu = captureWebGpuFrame();
    wgpu.stage(feed, camera, POST_FX_LEVELS.FULL);
    assert.deepEqual(wgpu.readUniform('mist', 4), renderer.mist);
    assert.deepEqual(wgpu.readUniform('mistBurn', 2), Float32Array.from(feed.mistBurn));
    for (const program of [renderer.sceneProgram, renderer.compositeProgram]) {
        assert.deepEqual(program.uniforms.get('u_mist'), [renderer.mist]);
        assert.deepEqual(program.uniforms.get('u_mistBurn'), [renderer.mistBurn]);
    }
});

test('the mist never lifts past today\'s fog cap and lays no smooth gradient', () => {
    // Today's strongest fog: the top bank course (alpha 0.31) under the
    // veil's 0.06 luma cap.
    assert.ok(MIST.riseShare <= 0.31 && MIST.riseFloor <= 0.06);
    // Equal RGB channels let scalar values stand in for vectors at the same luma.
    const applyMist = scalarShaderFunction(MIST_WGSL, 'applyMist', ['color', 'course', 'fogColor', 'additive'], {
        dot: (value, luma) => value * luma,
        GRADE_LUMA: 1,
    });
    const brightestMist = applyMist(0, 3, 1, false);
    assert.ok(Math.abs(brightestMist - 0.37) < 1e-9, `white fog over black is capped at 0.37, got ${brightestMist}`);
    for (const source of [MIST_GLSL, MIST_WGSL]) {
        assert.ok(shaderTokens(source).every(token => !['smoothstep', 'fwidth', 'dFdx', 'dFdy', 'dpdx', 'dpdy'].includes(token)));
    }
    // The drift wrap is a common period of both cloud-tile reads.
    for (const axis of [0, 1]) {
        assert.equal(MIST.wrap[axis] % MIST.scaleA[axis], 0);
        assert.equal(MIST.wrap[axis] % MIST.scaleB[axis], 0);
    }
});

test('resolveMist is off at look 0 and at MINIMAL, on at FULL and REDUCED', () => {
    const feed = { mistDensity: 0.75, timeMs: 1000, atmosphere: { weather: FOG } };
    try {
        setLookStrength('ms1', 0);
        assert.deepEqual(Array.from(resolveMist(feed)), [0, 0, 0, 0]);
        setLookStrength('ms1', 0.5);
        assert.equal(effectBudgetMode('low-mist', POST_FX_LEVELS.REDUCED), 'on');
        assert.equal(resolveMist(feed, POST_FX_LEVELS.REDUCED)[3], 0.5);
        assert.deepEqual(Array.from(resolveMist(feed, POST_FX_LEVELS.MINIMAL)), [0, 0, 0, 0]);
        const out = resolveMist(feed, POST_FX_LEVELS.FULL);
        assert.equal(out[0], 0.75);
    } finally {
        resetLookStrengths();
    }
});

test('the mist drifts on the one wind in whole mist cells and holds under reduced motion', () => {
    const weather = { ...FOG, windX: 0.6 };
    const at = (timeMs, extra = {}) => Array.from(resolveMist({ mistDensity: 0.5, timeMs, atmosphere: { weather }, ...extra }));
    try {
        setLookStrength('ms1', 1);
        const a = at(500000);
        const b = at(530000);
        for (const v of [...a.slice(1, 3), ...b.slice(1, 3)]) assert.equal(v % 2, 0, 'whole 2-px cells');
        assert.notDeepEqual(a.slice(1, 3), b.slice(1, 3), 'the drift moves');
        const held = at(600000, { reducedMotion: true });
        assert.deepEqual(held.slice(1, 3), b.slice(1, 3), 'reduced motion holds the drift');
        // The mist reads the surface-coded heights, so it keeps the occluder channel up.
        assert.equal(resolveOccluderChannel({ mistDensity: 0.5, weather: { type: 'clear' } }), true);
        setLookStrength('ms1', 0);
        assert.equal(resolveOccluderChannel({ mistDensity: 0.5, weather: { type: 'clear' } }), false, 'ms1 0: no mist, no occluder channel');
    } finally {
        resetLookStrengths();
    }
});

test('mist density comes from fog weather or the dawn mist, stepped', () => {
    assert.ok(mistDensity({ weather: FOG, phase: 'day' }) > 0.5);
    assert.equal(mistDensity({ weather: { type: 'clear', intensity: 0 }, phase: 'day' }), 0);
    // r6 — with ms2 on (the default) the dawn mist moves in 32nds.
    assert.equal(mistDensity({ weather: { type: 'clear', intensity: 0 }, phase: 'dawn', phaseProgress: 0.5 }), Math.round(DAWN_MIST_SHARE * 32) / 32);
    for (let p = 0; p <= 1; p += 0.05) {
        const d = mistDensity({ weather: { type: 'clear', intensity: 0 }, phase: 'dawn', phaseProgress: p });
        assert.equal(d * 32, Math.round(d * 32), '32nds only');
    }
});

test('scene and open-sea shaders tint mist only above clear night water', () => {
    const { scene, composite } = captureWebGlPrograms();
    for (const [source, near] of [[scene, 'mistNear'], [SCENE_WGSL, 'mistNear'], [composite, 'seaMistNear'], [OPEN_SEA_WGSL, 'seaMistNear']]) {
        const parameters = ['u_waterMood', 'u_weather', 'frame', near];
        const tint = scalarShaderExpression(source, 'nightWaterMist', parameters);
        const at = (night, precipitation, proximity) => {
            const waterMood = { x: night };
            const weather = { y: precipitation };
            return tint(waterMood, weather, { waterMood, weather }, proximity);
        };
        assert.equal(at(1, 0, 1), 1);
        assert.equal(at(0.5, 0, 1), 0, 'blue hour keeps the normal fog ink');
        assert.equal(at(1, 0.3, 1), 0, 'rain keeps the normal fog ink');
        assert.equal(at(1, 0, 0.4), 0, 'inland mist keeps the normal fog ink');
        assert.equal(at(0.75, 0.15, 1), 0.25);
        const wgsl = source === SCENE_WGSL || source === OPEN_SEA_WGSL;
        assertShaderUses(source, wgsl
            ? 'mix(frame.fogColor, vec3f(0.20, 0.28, 0.42), nightWaterMist)'
            : 'mix(u_fogColor, vec3(0.20, 0.28, 0.42), nightWaterMist)');
    }
});
