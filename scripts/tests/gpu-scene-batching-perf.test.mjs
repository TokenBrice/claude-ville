import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { releaseLampSilhouettes } from '../../claudeville/src/presentation/character-mode/LampSilhouette.js';
import { pointCastFor, setFramePointCastLights, setLampSilhouetteMode } from '../../claudeville/src/presentation/character-mode/RakingLight.js';
import { buildGpuWorldRecords, terrainSurfaceRecords } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';
import { GPU_RECORD_FLAGS, buildStableGpuBatches, gpuRecordPageable, normalizeGpuRecord } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { createRecordStaging, stageGpuRecords } from '../../claudeville/src/presentation/character-mode/gpu/GpuRecordLayout.js';
import { GpuWorldRendererWebGPU } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';

function image() {
    return { width: 32, height: 32 };
}

function gpuFixture() {
    const world = new GpuWorldRendererWebGPU(null, { enabled: false });
    world.device = { createBindGroup: descriptor => ({ descriptor }), createBuffer: () => ({}) };
    world.pipelines = { layouts: { frame: {}, batch: {} } };
    world.emptyMaterialView = {};
    world.emptyAlbedoPageView = {};
    world._samplers = { nearest: {}, cloud: {}, linear: {} };
    return world;
}

test('opaque pool recycles a building as a prop without retaining any optional state', () => {
    const surface = image(), source = image(), sidecar = image();
    const renderer = {
        assets: { get: id => id === 'building.archive' ? source : null, getAnchor: () => [16, 32],
            getSurface: () => surface, getSidecar: () => sidecar },
        gpuWorld: { frontierEnabled: true },
    };
    const building = { kind: 'building', sortY: 20, entry: { id: 'building.archive', surfaceCode: true },
        building: { type: 'archive' }, wx: 24, wy: 42, supportH: 12, sublayerRank: 4 };
    const first = buildGpuWorldRecords(renderer, { drawables: [building] }).find(r => r.id === 'building.archive:building');
    assert.equal(first.surfaceSource, surface);
    assert.equal(first.shaftReceiver, true);
    assert.equal(first.prenormalized, true);
    assert.equal(renderer._gpuCensusSeenTextures, undefined);
    renderer._wantsSourceCensus = true;
    buildGpuWorldRecords(renderer, { drawables: [building] });
    assert.ok(renderer._gpuMaterialPacketDiagnostics.individualRecords > 0);
    renderer._wantsSourceCensus = false;
    buildGpuWorldRecords(renderer);
    assert.equal(renderer._gpuMaterialPacketDiagnostics, null);
    renderer.gpuWorld.frontierEnabled = false;
    const cached = { canvas: image(), x: 8, y: 90 };
    const prop = { kind: 'prop', sortY: 120, sprite: { id: 'barrel', y: 100, _getCachedCanvas: () => cached } };
    const [next] = buildGpuWorldRecords(renderer, { drawables: [prop] });
    assert.equal(next, first);
    const [fresh] = buildGpuWorldRecords({ assets: renderer.assets }, { drawables: [prop] });
    assert.deepEqual(next, fresh);
    assert.equal(next.pageableNormalized, true);
    assert.equal(next.prenormalized, false);
    assert.equal(next.surfaceSource, undefined);
    assert.equal(next.depthSortY, 120);
    assert.equal(next.materialSource, null);
});

test('submission scratch preserves 72-byte V9 data across slot churn and drops old optional channels', () => {
    const gpu = gpuFixture();
    const source = image(), material = image();
    const raw = { source, materialSource: material, sidecarKey: 'body', textureKey: 'body', id: 'agent:a',
        depthSortY: 26, writesDepth: true, recolorIndex: true, recolorRow: 22, variant: 4,
        materialRevision: 9, materialTextureUpdates: [{}], surfaceSource: image(), surfaceOffset: [1, 8],
        ownerSlot: 5, x: 23, y: 9, packedGeometry: true };
    const gear = { source, textureKey: 'hat', id: 'agent:a-head', shadeExempt: true, footY: 60, x: 4, y: 72 };
    const actual = createRecordStaging(), expected = createRecordStaging();
    let slot;
    for (const records of [[raw, raw, gear], [gear], [gear, raw], [raw, raw]]) {
        const batches = gpu._buildSceneBatches(records);
        const reference = buildStableGpuBatches(records.map(r => normalizeGpuRecord(r)));
        const size = records.length * 72;
        assert.equal(stageGpuRecords(batches, actual, { fullTail: true }), size);
        assert.equal(stageGpuRecords(reference, expected, { fullTail: true }), size);
        assert.deepEqual(new Uint8Array(actual.f32.buffer, 0, size), new Uint8Array(expected.f32.buffer, 0, size));
        assert.deepEqual(batches.map(b => b.key), reference.map(b => b.key));
        assert.deepEqual(batches.flatMap(b => b.records.map(r => r.id)), records.map(r => r.id));
        slot ||= batches[0];
        assert.equal(batches[0], slot);
        if (records[0] === gear) {
            const first = slot.records[0];
            assert.equal(first.materialRevision, null);
            assert.equal(first.materialTextureUpdates, null);
            assert.equal(first.surfaceOffset, undefined);
            assert.equal(first.ownerSlot, 0);
            assert.equal(first.recolorRow, 0);
            assert.equal(slot.key, 'hat||normal|flat');
        }
    }
});

test('overlap-only terrain stamps share one page in order while relief retains its own binding', () => {
    const overlays = ['stamp-a', 'stamp-b', 'stone', 'stamp-c'].map((id, i) => ({
        id, key: id, image: image(), x: i, y: 0, w: 32, h: 32, surface: i === 2,
    }));
    const records = terrainSurfaceRecords({ _terrainSurfaceOverlays: () => overlays, assets: { getSurface: image } });
    const page = { key: 'page' };
    const batches = buildStableGpuBatches(records, [], [], r => gpuRecordPageable(r, 1022) ? page : null);
    assert.deepEqual(batches.map(b => b.records.length), [2, 1, 1]);
    assert.deepEqual(batches.flatMap(b => b.records.map(r => r.id)), records.map(r => r.id));
    assert.equal(batches[1].page, null);
    assert.equal(batches[1].records[0].surfaceKey, 'stone');
});

test('alternating wind views reuse frame and surface groups under both LRU limits', () => {
    const gpu = gpuFixture(), a = {}, b = {}, tile = {}, surface = {};
    const bind = seaGust => gpu._bindFrameGroup({ seaGust, lightTiles: tile });
    bind(a);
    const frameA = gpu._frameBindGroup, groupA = gpu._surfaceViewGroup(surface);
    bind(b);
    const groupB = gpu._surfaceViewGroup(surface);
    assert.notEqual(groupB, groupA);
    bind(a);
    assert.equal(gpu._frameBindGroup, frameA);
    assert.equal(gpu._surfaceViewGroup(surface), groupA);
    const pages = Array.from({ length: 97 }, () => ({}));
    for (const wind of [a, b]) {
        bind(wind);
        for (const page of pages) gpu._surfaceViewGroup(page);
    }
    assert.equal(gpu._surfaceGroupCount, 196);
    bind(a);
    assert.equal(gpu._surfaceViewGroup(surface), groupA);
    bind(b);
    assert.equal(gpu._surfaceViewGroup(surface), groupB);
    gpu._surfaceViewGroup({});
    assert.equal(gpu._surfaceGroupCount, 196, 'the LRU stays bounded');
    for (let i = 0; i < 4; i++) bind({});
    assert.equal(gpu._surfaceGroups.size, 4);
    assert.equal(gpu._surfaceGroupCount, 0);
    bind(a);
    assert.notEqual(gpu._surfaceViewGroup(surface), groupA);
    gpu._abandonGpuResources();
    assert.equal(gpu._surfaceGroups.size, 0);
    assert.equal(gpu._surfaceGroupCount, 0);
});

test('batch groups separate view and buffer identities, prune old variants and invalidate on growth', () => {
    const gpu = gpuFixture(), buffer = {};
    const batch = { albedoTexture: {}, materialTexture: {}, occluderTexture: {}, emissiveTexture: {} };
    const first = gpu._batchBindGroup(buffer, batch);
    for (const field of Object.keys(batch)) {
        assert.notEqual(gpu._batchBindGroup(buffer, { ...batch, [field]: {} }), first);
    }
    assert.notEqual(gpu._batchBindGroup({}, batch), first);
    assert.equal(gpu._batchBindGroup(buffer, batch), first);
    gpu.frames = 240;
    gpu._pruneBindGroups();
    assert.equal(gpu._batchBindGroups.size, 0);
    gpu._batchBindGroup(buffer, batch);
    gpu._ensureBuffer('_recordBuffer', '_recordBufferBytes', 512, 1, 'test');
    assert.equal(gpu._batchBindGroups.size, 0);
});

function countingBinds(gpu) {
    const state = { created: 0 };
    gpu.device.createBindGroup = descriptor => { state.created++; return { descriptor }; };
    return state;
}

test('600 live bind groups stay cached with no thrash across frames', () => {
    const gpu = gpuFixture(), buffer = {}, made = countingBinds(gpu);
    const batches = Array.from({ length: 600 }, () => ({ albedoTexture: {} }));
    const first = batches.map(batch => gpu._batchBindGroup(buffer, batch));
    assert.equal(made.created, 600);
    // Long enough to pass three idle sweeps. Odd frames rebuild the batch
    // objects (no memo) and reverse the order; the groups must still hold.
    for (let frame = 1; frame <= 400; frame++) {
        gpu.frames = frame;
        gpu._resetBindGroupStats();
        for (let i = 599; i >= 0; i--) {
            const batch = frame % 2 ? { albedoTexture: batches[i].albedoTexture } : batches[i];
            assert.equal(gpu._batchBindGroup(buffer, batch), first[i]);
        }
        assert.deepEqual(gpu._bindGroupStats, { hits: 600, misses: 0, evictions: 0, distinctGroups: 600 });
        gpu._pruneBindGroups();
    }
    assert.equal(made.created, 600);
    assert.equal(gpu._batchBindGroups.size, 600);
});

test('the bind-group cap evicts the stalest groups and never one the frame uses', () => {
    const gpu = gpuFixture(), buffer = {}, made = countingBinds(gpu);
    const bind = batch => gpu._batchBindGroup(buffer, batch);
    const batches = Array.from({ length: 2048 }, () => ({ albedoTexture: {} }));
    gpu.frames = 1;
    batches.slice(0, 48).forEach(bind);
    gpu.frames = 2;
    batches.slice(48).forEach(bind);
    gpu._pruneBindGroups();
    gpu.frames = 3;
    bind(batches[0]);
    gpu._resetBindGroupStats();
    for (let i = 0; i < 10; i++) bind({ albedoTexture: {} });
    gpu._pruneBindGroups();
    assert.equal(gpu._bindGroupStats.evictions, 10);
    assert.equal(gpu._batchBindGroups.size, 2048);
    let created = made.created;
    bind(batches[0]);
    batches.slice(48).forEach(bind);
    assert.equal(made.created, created, 'only groups older than the last frame were evicted');
    // A frame that really uses more than the cap keeps them all, and so does the next.
    const crowd = Array.from({ length: 2100 }, () => ({ albedoTexture: {} }));
    gpu.frames = 4;
    crowd.forEach(bind);
    gpu._pruneBindGroups();
    assert.equal(gpu._batchBindGroups.size, 2100);
    created = made.created;
    gpu.frames = 5;
    crowd.forEach(bind);
    assert.equal(made.created, created);
    // The next frame with a miss trims back to the cap; idle groups leave with the sweep.
    gpu.frames = 6;
    bind({ albedoTexture: {} });
    gpu._pruneBindGroups();
    assert.equal(gpu._batchBindGroups.size, 2048);
    gpu.frames = 240;
    gpu._pruneBindGroups();
    assert.equal(gpu._batchBindGroups.size, 0);
});

test('600 variants of one albedo look up directly and survive a prepend every frame', () => {
    const gpu = gpuFixture(), buffer = {}, made = countingBinds(gpu), albedoTexture = {};
    const variants = Array.from({ length: 600 }, () => ({ albedoTexture, emissiveTexture: {} }));
    const groups = new Map(variants.map(batch => [batch.emissiveTexture, gpu._batchBindGroup(buffer, batch)]));
    gpu._pruneBindGroups();
    // A bind that walked the cache would touch one of these.
    const cache = gpu._batchBindGroups;
    const forbidden = ['values', 'entries', 'keys', 'forEach', Symbol.iterator];
    const noScan = () => { throw new Error('a bind scanned the cache'); };
    for (let frame = 1; frame <= 30; frame++) {
        gpu.frames = frame;
        gpu._resetBindGroupStats();
        variants.unshift({ albedoTexture, emissiveTexture: {} });
        for (const name of forbidden) cache[name] = noScan;
        // Fresh batch objects: every slot moved, so no memo applies.
        for (const { emissiveTexture } of variants) {
            const group = gpu._batchBindGroup(buffer, { albedoTexture, emissiveTexture });
            assert.equal(group, groups.get(emissiveTexture) ?? group);
            groups.set(emissiveTexture, group);
        }
        for (const name of forbidden) delete cache[name];
        gpu._pruneBindGroups();
        assert.deepEqual(gpu._bindGroupStats, { hits: 599 + frame, misses: 1, evictions: 0, distinctGroups: 600 + frame });
    }
    assert.equal(made.created, 630);
});

test('a clear, a shrink and a suspend let go of every pooled batch group', () => {
    const gpu = gpuFixture(), buffer = {};
    const records = Array.from({ length: 6 }, (_, i) => ({ id: `prop:${i}`, source: image(), textureKey: `t${i}`, x: 0, y: 0, width: 32, height: 32 }));
    const held = batches => batches.flatMap(batch => Object.getOwnPropertySymbols(batch).map(key => batch[key])).filter(Boolean);
    const bindAll = batches => { for (const batch of batches) { batch.albedoTexture = {}; gpu._batchBindGroup(buffer, batch); } };
    bindAll(gpu._buildSceneBatches(records));
    buildStableGpuBatches(records.slice(0, 2), gpu._markBatches);
    bindAll(gpu._markBatches);
    assert.deepEqual([held(gpu._batchScratch).length, held(gpu._markBatches).length], [6, 2]);
    gpu._clearBatchBindGroups();
    assert.deepEqual([held(gpu._batchScratch), held(gpu._markBatches)], [[], []]);
    bindAll(gpu._batchScratch);
    gpu._buildSceneBatches(records.slice(0, 2));
    gpu._pruneBindGroups();
    assert.equal(gpu._batchScratch.length, 2, 'a shrunk scene drops its tail batches, memos included');
    assert.equal(held(gpu._batchScratch).length, 2);
    gpu._abandonGpuResources();
    assert.deepEqual([gpu._batchScratch.length, gpu._markBatches.length, gpu._batchBindGroups.size], [0, 0, 0]);
});

test('a batch memo keeps its group live and dies with an eviction or a clear', () => {
    const gpu = gpuFixture(), buffer = {}, batch = { albedoTexture: {} };
    const first = gpu._batchBindGroup(buffer, batch);
    gpu.frames = 100;
    assert.equal(gpu._batchBindGroup(buffer, batch), first);
    gpu.frames = 120;
    gpu._pruneBindGroups();
    assert.equal(gpu._batchBindGroups.size, 1, 'a memo hit stamps the entry');
    gpu.frames = 360;
    gpu._pruneBindGroups();
    assert.equal(gpu._batchBindGroups.size, 0);
    const second = gpu._batchBindGroup(buffer, batch);
    assert.notEqual(second, first, 'an evicted group is never bound from a memo');
    gpu._clearBatchBindGroups();
    assert.notEqual(gpu._batchBindGroup(buffer, batch), second);
});

test('batches sharing a texture check it once per pass, under interned sidecar keys', t => {
    const gpu = gpuFixture(), albedo = image(), material = image();
    gpu._albedoPage = null;
    gpu._uploadImage = target => { target.texture = { destroy() {} }; target.view = {}; return target.bytes; };
    const checks = t.mock.method(gpu, '_textureFor');
    const batch = (materialRevision = 1) => ({ textureKey: 'body', sidecarKey: 'body#side', source: albedo, materialSource: material,
        records: [{ textureRevision: 1, materialRevision }] });
    const pass = batches => { checks.mock.resetCalls(); gpu._uploadBatchTextures(batches); return checks.mock.callCount(); };
    const batches = [batch(), batch(), batch()];
    assert.equal(pass(batches), 2);
    assert.equal(batches[2].albedoTexture, batches[0].albedoTexture);
    assert.equal(batches[2].materialTexture, gpu._textureEntries.get('material:body#side').view);
    const keys = gpu._sidecarKeysFor('body#side');
    gpu.frames = 7;
    assert.equal(pass(batches), 2, 'a new frame checks (and stamps) each texture again');
    assert.equal(gpu._sidecarKeysFor('body#side'), keys);
    assert.equal(gpu._textureEntries.get('body').lastUsedFrame, 8);
    // A revision or source that moves inside the pass is not skipped.
    assert.equal(pass([batch(1), batch(2), batch(2)]), 3);
    const other = { ...batch(2), source: image() };
    assert.equal(pass([batch(2), other]), 3);
});

test('both shaders cache raw neighbour alpha and leave the straight-behind level test unclamped', () => {
    for (const file of ['wgsl/scene.js', 'glsl/scene.js']) {
        const shader = readFileSync(new URL('../../claudeville/src/presentation/character-mode/gpu/' + file, import.meta.url), 'utf8')
            .replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ').replaceAll('&have', 'have')
            .replace(/&(left|right|top)Alpha/g, '$1Alpha').replaceAll('vec2f(', 'vec2(');
        assert.match(shader, /if \(!\*?have\) \{ \*?alpha = albedoTexture\(uv\).a; \*?have = true;/);
        assert.ok(shader.includes('!outer && rimAlpha(uv + vec2(uvStepX, 0.0), haveRight, rightAlpha) >= 0.75 && rimAlpha(uv - vec2(uvStepX, 0.0), haveLeft, leftAlpha) >= 0.75'));
        assert.equal(shader.match(/v_uvClamp.zw\)* \|\| rimAlpha\(topUv, haveTop, topAlpha\) < 0.75/g)?.length, 3);
        assert.equal(shader.match(/v_uvClamp.zw\)* \|\| rimAlpha\(leftUv, haveLeft, leftAlpha\) < 0.75/g)?.length, 2);
    }
});

test('shared layers skip atlas packing and reuse lamp coverage until a relative gear offset changes', t => {
    const savedDocument = globalThis.document;
    let draws = 0;
    const pixels = (width, height) => ({ data: new Uint8ClampedArray(width * height * 4).fill(255) });
    globalThis.document = {
        createElement: () => ({ getContext: () => ({
            drawImage() { draws++; },
            getImageData: (x, y, w, h) => pixels(w, h),
            createImageData: pixels, putImageData() {},
        }) }),
    };
    t.after(() => {
        releaseLampSilhouettes();
        setLampSilhouetteMode(false);
        setFramePointCastLights([], 0);
        if (savedDocument === undefined) delete globalThis.document;
        else globalThis.document = savedDocument;
    });
    const body = { id: 'agent:smith', textureKey: 'smith', sharedLayer: true, source: image(),
        sx: 0, sy: 0, sw: 10, sh: 32, width: 10, height: 32, x: 15, y: -26 };
    const hat = { ...body, id: 'agent:smith-head', textureKey: 'cap', sh: 4, height: 4 };
    const sprite = { x: 20, y: 6, agent: { id: 'smith' }, gpuWorldEnabled: true, _gpuWorldRecords: [body, hat] };
    const renderer = { camera: { zoom: 2 }, agentSprites: new Map([['smith', sprite]]) };
    const drawables = [{ kind: 'agent', payload: sprite, sortY: 6 }];
    setLampSilhouetteMode(true);
    setFramePointCastLights([{ id: 'light', role: 'fixture', x: 0, y: 0, ground: { x: 0, y: 0 },
        radius: 70, intensity: 0.8, height: 24 }], 1);
    pointCastFor(sprite, 20, 6, 20, { rake: 0 });
    const render = () => buildGpuWorldRecords(renderer, { drawables });
    render();
    assert.equal(draws, 2);
    assert.equal(renderer._gpuAgentFrameAtlas, undefined);
    sprite.x++;
    body.x++;
    hat.x++;
    render();
    assert.equal(draws, 2);
    hat.x++;
    render();
    assert.equal(draws, 4);
    assert.equal(body.depthSortY, undefined);
});

test('cold seasonal surfaces release both wind groups, page slots and texture storage', () => {
    const gpu = gpuFixture();
    const view = {}, key = 'frontier:surface:oak.snow';
    let destroyed = false;
    gpu._textureFor = () => view;
    gpu._textureEntries.set(key, { view, bytes: 400, texture: { destroy() { destroyed = true; } } });
    gpu._cachedTextureBytes = 400;
    for (const seaGust of [{}, {}]) {
        gpu._bindFrameGroup({ seaGust, lightTiles: {} });
        gpu._surfaceGroup({ flags: GPU_RECORD_FLAGS.surfacePage, surfaceKey: 'oak.snow', surfaceSource: image() });
    }
    assert.equal(gpu._surfaceGroupCount, 2);
    gpu.frames += 120;
    gpu._trimTextureCache();
    assert.equal(gpu._surfaceGroupCount, 0);
    assert.equal(gpu._surfacePages.size, 0);
    assert.equal(gpu._textureEntries.has(key), false);
    assert.equal(gpu._cachedTextureBytes, 0);
    assert.equal(destroyed, true);
});
