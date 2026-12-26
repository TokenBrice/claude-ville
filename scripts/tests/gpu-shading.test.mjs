import assert from 'node:assert/strict';
import test from 'node:test';
import { captureWebGlPrograms } from './support/shader-probe.mjs';
import { prepareSurfacePipelines } from '../../claudeville/src/presentation/character-mode/gpu/wgpu/GpuWgpuPipelines.js';
import { assembleComposite, assembleScene, BLOOM_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/index.js';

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
    for (const source of [code(renderer.bloomProgram), BLOOM_WGSL]) {
        const samples = source.slice(source.indexOf('if (')).split('sampleAt(').length - 1;
        assert.equal(samples, 4 + 9);
        assert.match(source, /\* 4\.0 \+ crossTaps \* 2\.0 \+ corners\) \/ 16\.0/);
    }
});

test('ground bevels share the daylight, lamp, puddle and flight gates without a new texture', () => {
    const { renderer, scene } = captureWebGlPrograms();
    for (const [mode, strength] of [['off', 0], ['subtle', 1], ['rich', 1.65]]) {
        renderer.setSurfaceRelief(mode);
        assert.equal(renderer.surfaceReliefStrength, strength);
    }
    for (const source of [scene, assembleScene()]) {
        const sample = source.slice(source.indexOf('sampleGroundMicroRelief('), source.indexOf('return GroundReliefSample(n,'));
        assert.match(sample, /fatOn/);
        assert.match(sample, /puddleAt\(/);
        assert.equal((sample.match(/(?:texelFetch\(u_albedo|textureLoad\(albedo)/g) || []).length, 5);
        assert.match(source, /sunVerdict > -0\.5 && sunVerdict < 1\.5/);
        assert.match(source, /slopeDot \* 0\.22 \* angleBoost/);
        assert.match(source, /grazeStep \* 0\.36 \* groundRelief\.weight/);
        assert.match(source, /sunLiftGraded\(relieved, color\)/);
    }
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
