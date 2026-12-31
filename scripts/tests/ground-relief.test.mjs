import assert from 'node:assert/strict';
import { sceneFragmentSource } from '../../claudeville/src/presentation/character-mode/gpu/glsl/scene.js';
import test from 'node:test';

import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { MATERIAL_CLASS_IDS } from '../../claudeville/src/presentation/character-mode/MaterialRegistry.js';
import {
    DEPTH_BOUNDS,
    quayDryStoneRgb,
    registerCoastBake,
} from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import { validTerrainSubstrate } from '../../claudeville/src/presentation/character-mode/TerrainArtifactStore.js';
import { buildGpuWorldRecords } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';
import { GPU_RECORD_FLAGS } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import {
    GpuWorldRendererWebGPU,
    MAX_SURFACE_PAGES,
} from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';
import { FRAME_UNIFORM_BYTES } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/common.js';
import { assembleScene } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/index.js';
import { SCENE_WGSL, SURFACE_DEPTH_WGSL, sceneWgsl, surfaceDepthWgsl } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/scene.js';

function makeTerrainRenderer(frontierEnabled) {
    const cached = {
        canvas: { width: 512, height: 256 },
        bounds: { x: -256, y: 0, w: 512, h: 256 },
    };
    return {
        _getTerrainCache: () => cached,
        terrainCacheKey: 'test-terrain-v1',
        gpuWorld: { frontierEnabled },
        camera: { zoom: 1 },
    };
}

test('terrain:static sets reliefMaterial flag iff frontierEnabled is true', () => {
    const onRecords = buildGpuWorldRecords(makeTerrainRenderer(true), { drawables: [] });
    const onTerrain = onRecords.find((r) => r.id === 'terrain:static');
    assert.ok(onTerrain, 'terrain:static record emitted when frontier is enabled');
    assert.equal(onTerrain.reliefMaterial, true);
    assert.equal((onTerrain.flags & GPU_RECORD_FLAGS.reliefMaterial) !== 0, true);

    const offRecords = buildGpuWorldRecords(makeTerrainRenderer(false), { drawables: [] });
    const offTerrain = offRecords.find((r) => r.id === 'terrain:static');
    assert.ok(offTerrain, 'terrain:static record emitted when frontier is disabled');
    assert.equal(offTerrain.reliefMaterial, false);
    assert.equal((offTerrain.flags & GPU_RECORD_FLAGS.reliefMaterial) !== 0, false);

    // Absent gpuWorld also leaves reliefMaterial false.
    const noGpuRenderer = makeTerrainRenderer(false);
    noGpuRenderer.gpuWorld = null;
    const noGpuTerrain = buildGpuWorldRecords(noGpuRenderer, { drawables: [] }).find((r) => r.id === 'terrain:static');
    assert.equal(noGpuTerrain.reliefMaterial, false);
    assert.equal((noGpuTerrain.flags & GPU_RECORD_FLAGS.reliefMaterial) !== 0, false);
});

test('MAX_SURFACE_PAGES is 96 and FRAME_UNIFORM_BYTES stays 928 with 512px safety guard intact', () => {
    assert.equal(MAX_SURFACE_PAGES, 96);
    assert.equal(FRAME_UNIFORM_BYTES, 928);

    const world = new GpuWorldRendererWebGPU(null, { enabled: false });
    const emptyView = { id: 'empty' };
    world.emptyMaterialView = emptyView;
    world._frameBindGroup = { id: 'frame' };
    world._surfaceViewGroup = (view) => ({ view });
    world._textureFor = (key) => ({ id: key });

    // Oversized pages (> 512 px) remain rejected.
    assert.equal(world._surfaceGroup({
        flags: GPU_RECORD_FLAGS.surfacePage,
        surfaceKey: 'too.wide',
        surfaceSource: { width: 513, height: 128 },
    }).view, emptyView);
    assert.equal(world._surfacePages.size, 0);

    // 96 distinct valid surface pages bind cleanly; 97th falls back to empty view.
    for (let i = 0; i < 96; i++) {
        const res = world._surfaceGroup({
            flags: GPU_RECORD_FLAGS.surfacePage,
            surfaceKey: `page.${i}`,
            surfaceSource: { width: 256, height: 256 },
        });
        assert.equal(res.view.id, `frontier:surface:page.${i}`);
    }
    assert.equal(world._surfacePages.size, 96);

    const overflow = world._surfaceGroup({
        flags: GPU_RECORD_FLAGS.surfacePage,
        surfaceKey: 'page.96',
        surfaceSource: { width: 256, height: 256 },
    });
    assert.equal(overflow.view, emptyView);
    assert.equal(world._surfacePages.size, 96);
});

test('WGSL ground micro-relief guards RECORD_FLAG_RELIEF, frontier bit 4, !surfV1.valid, water, dark ink, and reliefStrength == 0', () => {
    const sceneCode = assembleScene();
    const surfaceCode = assembleScene().replace(SCENE_WGSL, () => sceneWgsl(false, true)) + SURFACE_DEPTH_WGSL;

    for (const code of [sceneCode, surfaceCode]) {
        assert.equal([...code.matchAll(/fn sampleGroundMicroRelief\s*\(/g)].length, 1);
        assert.match(code, /fn sampleGroundMicroRelief\(uv: vec2f, material: f32, receiverLuma: f32\) -> GroundReliefSample/);
        assert.match(code, /\(v_flags & RECORD_FLAG_RELIEF\) == 0u \|\| \(frame\.frontier\.x & 4u\) == 0u/);
        assert.match(code, /materialNear\(material, 8\.0\) > 0\.5 \|\| receiverLuma <= 0\.05/);
        assert.match(code, /if \(reliefStrength <= 0\.0 \|\| batch\.albedoPaged != 0u \|\| batch\.fatPixels != 0u \|\| terraceHit\.y == 2\.0\) \{ return empty; \}/);
        assert.match(code, /groundEligible = diffuse && !surfV1\.valid && !waterMaterial && reliefStrength > 0\.0/);
        assert.match(code, /let hC = dot\(textureLoad\(albedo, p, 0\)\.rgb, GRADE_LUMA\);\s*if \(hC <= 0\.05\) \{ return empty; \}/);

        // Exact clamped 4-tap central-difference gradient directly from albedo.
        assert.match(code, /let p = clamp\(vec2i\(uv \* batch\.albedoSize\), lo, hi\);/);
        assert.match(code, /textureLoad\(albedo, clamp\(p \+ vec2i\(-1, 0\), lo, hi\), 0\)/);
        assert.match(code, /textureLoad\(albedo, clamp\(p \+ vec2i\(1, 0\), lo, hi\), 0\)/);
        assert.match(code, /textureLoad\(albedo, clamp\(p \+ vec2i\(0, -1\), lo, hi\), 0\)/);
        assert.match(code, /textureLoad\(albedo, clamp\(p \+ vec2i\(0, 1\), lo, hi\), 0\)/);
        assert.match(code, /let n = normalize\(vec3f\(-gx \* k, -gy \* k, 1\.0\)\);/);

        // Authoritative MaterialRegistry IDs: stone (1) & cobble (7) = 1.0, earth (6) & timber (2) = 0.55, foliage (4) = 0.35.
        assert.ok(code.includes(`materialNear(material, ${MATERIAL_CLASS_IDS.stone}.0) > 0.5 || materialNear(material, ${MATERIAL_CLASS_IDS.cobble}.0) > 0.5`));
        assert.ok(code.includes(`materialNear(material, ${MATERIAL_CLASS_IDS.earth}.0) > 0.5 || materialNear(material, ${MATERIAL_CLASS_IDS.timber}.0) > 0.5`));
        assert.ok(code.includes(`materialNear(material, ${MATERIAL_CLASS_IDS.foliage}.0) > 0.5`));

        // Directional sun relief + local-light grazing incidence coupling.
        assert.match(code, /if \(groundReliefActive && sunlit\)/);
        assert.match(code, /let slopeDot = dot\(groundRelief\.normal, sunDir\) - sunDir\.z;/);
        assert.match(code, /if \(groundReliefActive && !attention && !backlitRim && shape > 0\.0\)/);
        assert.match(code, /grazing = dot\(groundRelief\.normal\.xy, normalize\(lightDir2D\)\);/);
    }
});

test('CoastBake bank-face stonework refinement preserves coast/water/substrate invariants and dry-stone contract', () => {
    assert.deepEqual(DEPTH_BOUNDS, [0.42, 0.95, 1.65, 2.50, 3.40]);

    // Verify quayDryStoneRgb never returns wet-stone TIDE[0..1] for any zone or x position.
    const wetStone = new Set(ART_RAMPS.tideline.slice(0, 2));
    const hex = (rgb) => `#${rgb.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
    const zone2Tones = new Set();
    for (let x = -120; x < 120; x++) {
        for (const zone of [2, 3, 4]) {
            const rgb = quayDryStoneRgb({ x, y: 240, zone });
            assert.equal(rgb.length, 3);
            assert.ok(!wetStone.has(hex(rgb)), `zone ${zone} x=${x} dry stone must not be wet tideline`);
            if (zone === 2) zone2Tones.add(hex(rgb));
        }
    }
    // Zone 2 coursed stonework has natural variation across multiple ashlar tones.
    assert.ok(zone2Tones.size >= 3, `expected >= 3 varied ashlar tones on zone 2, got ${zone2Tones.size}`);

    // Full CoastBake river/lagoon bake preserves signedDistance, exposure, contacts, and substrate validity.
    const passes = [];
    const renderer = {
        substrateRevision: 1,
        waterTiles: new Set(),
        waterMeta: new Map(),
        pathTiles: new Set(),
        bridgeTiles: new Set(),
        registerTerrainBakePass(pass) { passes.push(pass); return () => {}; },
    };
    for (let x = 8; x < 22; x++) {
        for (let y = 25; y < 29; y++) {
            const key = `${x},${y}`;
            renderer.waterTiles.add(key);
            renderer.waterMeta.set(key, { region: x < 15 ? 'river' : 'lagoon' });
        }
        renderer.pathTiles.add(`${x},24`);
    }
    registerCoastBake(renderer);
    let image = null;
    const ctx = {
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        getImageData(x, y, width, height) {
            return (width !== 1 && image) || { data: new Uint8ClampedArray(width * height * 4) };
        },
        putImageData(value) { image = value; },
    };
    for (const pass of passes) pass.draw(ctx, renderer);

    assert.ok(renderer._coastField);
    assert.equal(typeof renderer._coastField.signedDistance, 'function');
    assert.ok(renderer._coastField.signedDistance(12, 26) > 0, 'water interior has positive signedDistance');
    assert.ok(renderer._coastField.signedDistance(12, 20) < 0, 'land interior has negative signedDistance');
    assert.ok(renderer._coastBake?.exposure?.length > 0, 'exposure field emitted');
    assert.ok(renderer._coastBake?.contacts?.length > 0, 'bank contacts emitted');
    assert.equal(validTerrainSubstrate({ substrateRevision: 1 }, { bake: renderer._coastBake }), true);
});

test('both shader families specialize scene work and defer unsuccessful ground probes too', () => {
    for (const generate of [sceneFragmentSource, kind => assembleScene({ kind, cleanBed: true }) + surfaceDepthWgsl(kind)]) {
        const terrain = generate('terrain');
        const sprite = generate('sprite');
        for (const helper of ['terrainHit(', 'sampleGroundMicroRelief(', 'applyCoastSwash(', 'fatTerrainSurface(', 'columnLift(']) {
            assert.ok(terrain.includes(helper), helper);
            assert.ok(!sprite.includes(helper), helper);
        }
        for (const helper of ['rimAlpha(', 'reflectOverOpenSea(', 'reflectRow', 'axisTo']) {
            assert.ok(sprite.includes(helper), helper);
            assert.ok(!terrain.includes(helper), helper);
        }
        assert.doesNotMatch(terrain, /sampleSurfaceV1\(|(?:textureLoad|texelFetch)\((?:u_)?paletteLut/);
        assert.match(terrain, /groundAttempted = groundEligible && sunlit/);
        assert.match(terrain, /groundEligible && !groundAttempted && !attention && !backlitRim && shape > 0\.0/);
        assert.ok(terrain.indexOf('groundAttempted = true') > terrain.indexOf('shape *= 1.0 - blocked'));
        assert.ok(terrain.indexOf('groundAttempted = true') < terrain.lastIndexOf('groundRelief = sampleGroundMicroRelief'));
        assert.ok(terrain.indexOf('dot(falloffV, falloffV)') < terrain.indexOf('length(falloffV)'));
    }
    const sprite = assembleScene({ kind: 'sprite', cleanBed: true });
    assert.match(sprite, /planarOwns\(v_world\)/);
    assert.match(sprite, /let surfV1 = sampleSurfaceV1\(uv\)/);
});
