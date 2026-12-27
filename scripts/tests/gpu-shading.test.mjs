import assert from 'node:assert/strict';
import test from 'node:test';
import { assertShaderUses, captureWebGlPrograms, scalarShaderExpression } from './support/shader-probe.mjs';
import { GpuWorldRenderer, SEA_SWELL_GLSL } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';
import { prepareSurfacePipelines } from '../../claudeville/src/presentation/character-mode/gpu/wgpu/GpuWgpuPipelines.js';
import { assembleComposite, assembleScene, BLOOM_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/index.js';
import { GPU_RECORD_FLAGS } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';

test('sun trails recover the same canvas red before nearest sampling or fat-tap blending', () => {
    const { scene } = captureWebGlPrograms();
    for (const source of [scene, assembleScene()]) {
        const flag = source === scene ? `${GPU_RECORD_FLAGS.sunSelf}u` : 'RECORD_FLAG_SUN_SELF';
        assertShaderUses(source, `if ((v_flags & ${flag}) != 0u && v_receiver.x < -0.5) return canvasStraight(c)`);
        assertShaderUses(source, 'return trailAlbedo(albedoTexture(uv))');
        assertShaderUses(source, 'trailAlbedo(albedoTexel(p))');
        const recover = source.slice(source.indexOf('canvasStraight('), source.indexOf('trailAlbedo('));
        const alpha = scalarShaderExpression(recover, 'a', ['c']);
        const straight = scalarShaderExpression(recover, 'straight', ['c', 'a']);
        // ANGLE Vulkan and WebGPU resolve 25.5 to opposite bytes on dawn trails.
        for (const a of [40, 80, 120]) {
            for (const red of [25, 26]) {
                const c = { rgb: red / 255, a: a / 255 };
                assert.equal(straight(c, alpha(c)), 0.1);
            }
        }
        assert.equal(straight({ rgb: 0 }, 0), 0);
    }
});

test('opaque emitter-role writes replace a concealed lamp, translucent batches still blend', async t => {
    const previous = globalThis.GPUColorWrite;
    globalThis.GPUColorWrite = { ALL: 15 };
    t.after(() => {
        if (previous === undefined) delete globalThis.GPUColorWrite;
        else globalThis.GPUColorWrite = previous;
    });
    const device = { createShaderModule: desc => desc, createRenderPipelineAsync: async desc => desc };
    for (const format of ['rgba8unorm', 'rgba16float']) {
        const pipelines = await prepareSurfacePipelines(device, {}, format);
        for (const registered of [false, true]) {
            const opaque = pipelines.get([true, true, false, false, true, registered].join());
            assert.equal(opaque.fragment.targets[1].blend, undefined);
            assert.equal(opaque.fragment.targets[1].format, format);
            assert.ok(opaque.fragment.targets[0].blend);
        }
        const translucent = pipelines.get([true, false, false, false, true, false].join());
        assert.ok(translucent.fragment.targets[1].blend);
    }
});

test('both display composites preserve sky bloom at zero coverage and filter with a normalized tent', () => {
    const { renderer, gl } = captureWebGlPrograms();
    renderer._ensureP3Programs();
    const code = program => program.shaders.find(s => s.type === gl.FRAGMENT_SHADER).source;
    const p3 = code(renderer.compositeP3Program);
    const hdr = assembleComposite({ roles: true });
    assert.match(p3, /scale = a > 0\.0 .*\? a : 1\.0/);
    assert.match(hdr, /scale = select\(1\.0, a, a > 0\.0/);
    for (const source of [p3, hdr]) assert.ok(source.includes('srgbOetf(lin) * scale, a'));
    // WebGL2 keeps the 9-tap tent; WGSL folds it into four half-texel linear taps.
    const glsl = code(renderer.bloomProgram);
    assert.equal(glsl.slice(glsl.indexOf('if (')).split('sampleAt(').length - 1, 4 + 9);
    assert.match(glsl, /\* 4\.0 \+ crossTaps \* 2\.0 \+ corners\) \/ 16\.0/);
    const wgsl = BLOOM_WGSL.slice(BLOOM_WGSL.indexOf('fn bloomFs'));
    assert.equal(wgsl.split('sampleAt(').length - 1, 4);
    assert.match(wgsl, /bloom\.texel \* select\(0\.5, 0\.75, bloom\.blur == 0u\)/);
});

test('WebGL2 gates textured terrain relief at integer zoom without losing the selected mode', t => {
    const { gl } = captureWebGlPrograms();
    const terrain = {
        id: 'terrain:static', textureKey: 'stone', source: { width: 8, height: 8 },
        materialSource: { width: 8, height: 8 }, material: 1, width: 8, height: 8, x: 0, y: 0,
    };
    for (const key of ['location', 'document']) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
    }
    for (const [search, profile, supported] of [
        ['', 'desktop', true], ['?sim=1', 'desktop', false], ['?frontier=0', 'desktop', false],
        ['?debugCaptureTargets', 'desktop', false], ['?frontier=1', 'mobile', false],
    ]) {
        globalThis.location = { search };
        globalThis.document = { documentElement: { dataset: { cvProfile: profile } } };
        const renderer = new GpuWorldRenderer({ ownerDocument: document, width: 32, height: 16, style: {}, getContext: () => gl });
        assert.equal(renderer.groundReliefSupported, supported, search);
        for (const [mode, strength] of [['off', 0], ['subtle', 1], ['rich', 1.65]]) {
            assert.equal(renderer.setSurfaceRelief(mode), mode);
            assert.equal(renderer.render({ records: [terrain], camera: { zoom: 2 }, feed: { timeMs: 1234 } }), true);
            const uniforms = renderer.sceneProgram.uniforms;
            assert.deepEqual(uniforms.get('u_terrainBatch'), [1]);
            assert.deepEqual(uniforms.get('u_hasMaterialMap'), [1]);
            assert.deepEqual(uniforms.get('u_albedoPaged'), [0]);
            assert.deepEqual(uniforms.get('u_fatPixels'), [0]);
            assert.deepEqual(uniforms.get('u_surfaceReliefStrength'), [supported ? Math.fround(strength) : 0], search);
        }
        renderer.dispose();
    }
});

test('ground bevels share the daylight, lamp, puddle and flight gates without a new texture', () => {
    const { scene } = captureWebGlPrograms();
    for (const source of [scene, assembleScene()]) {
        const sample = source.slice(source.indexOf('sampleGroundMicroRelief('), source.indexOf('return GroundReliefSample(n,'));
        assertShaderUses(source, 'if (terraceHit.y == 1.0) fatOn = false');
        assertShaderUses(sample, source === scene ? '|| u_fatPixels ||' : '|| batch.fatPixels != 0u ||');
        assert.match(sample, /puddleAt\(/);
        assert.equal((sample.match(/(?:texelFetch\(u_albedo|textureLoad\(albedo)/g) || []).length, 5);
        assert.match(source, /sunVerdict > -0\.5 && sunVerdict < 1\.5/);
        assert.match(source, /slopeDot \* 0\.22 \* angleBoost/);
        assert.match(source, /grazeStep \* 0\.36 \* groundRelief\.weight/);
        assert.match(source, /sunLiftGraded\(relieved, color\)/);
    }
});

test('WebGL2 swell and chop share a packet across each crest while glints keep the leading row', () => {
    const body = SEA_SWELL_GLSL.slice(SEA_SWELL_GLSL.indexOf('float seaBodyStop('));
    for (const [packet, phase] of [['wave', 's'], ['chop', 'c']]) {
        const index = scalarShaderExpression(body, packet, [phase]);
        for (const crest of [-2, 0, 3]) {
            assert.equal(index(crest - 0.01), crest);
            assert.equal(index(crest + 0.01), crest);
            assert.equal(index(crest + 0.5), crest + 1);
        }
    }
    assertShaderUses(body, 'swellHeight(along, wave) * swellRun(p, along, wave)');
    assertShaderUses(body, 'seaNoise(vec2(along / 82.0, wave + 5.0))');
    assertShaderUses(body, 'chop * 5.1');
    assertShaderUses(body, 'swellRun(p, along * 1.4, chop)');
    assertShaderUses(SEA_SWELL_GLSL, 'dx >= halfLen || swellRun(p, along, floor(s)) < 0.5');
});

test('resident WebGL page uploads restore the default framebuffer without a driver round trip', () => {
    const { renderer, gl } = captureWebGlPrograms();
    gl.getParameter = () => assert.fail('dirty albedo page queried the driver');
    const page = renderer._albedoPage;
    page.beginFrame(1);
    page._allocate(1);
    page.place({ textureKey: 'new', source: {}, sourceWidth: 8, sourceHeight: 8 });
    assert.equal(page.flushUploads(), 8 * 8 * 4);
});
