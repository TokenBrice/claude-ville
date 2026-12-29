import test from 'node:test';
import assert from 'node:assert/strict';
import { GpuWorldRendererWebGPU } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';
import { NEUTRAL_GRADE } from '../../claudeville/src/presentation/character-mode/GradeEvaluator.js';
import {
    buildStableGpuBatches,
    GPU_RECORD_FLAGS,
    normalizeGpuRecord,
} from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { ALBEDO_PAGE_SIZE } from '../../claudeville/src/presentation/character-mode/gpu/GpuAlbedoPage.js';
import { captureRecordWords } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';
import {
    BATCH_UNIFORM_STRIDE,
    createUniformViews,
    writeBatchUniforms,
} from '../../claudeville/src/presentation/character-mode/gpu/wgsl/index.js';

function fixture(t, { timers = false } = {}) {
    for (const [name, value] of Object.entries({
        GPUBufferUsage: { UNIFORM: 1, COPY_DST: 2, STORAGE: 4, VERTEX: 8, MAP_READ: 16, QUERY_RESOLVE: 32, COPY_SRC: 64 },
        GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4, COPY_SRC: 8 },
        GPUColorWrite: { ALL: 15 },
        GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
        GPUMapMode: { READ: 1 },
    })) {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { configurable: true, value });
        t.after(() => descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete globalThis[name]);
    }
    const work = { passes: 0, submits: 0, writes: 0 };
    const resource = () => ({ destroy() {}, createView() { return {}; } });
    const pendingMaps = [];
    const device = {
        features: new Set(timers ? ['timestamp-query'] : []), lost: new Promise(() => {}),
        queue: {
            writeTexture() {}, copyExternalImageToTexture() {},
            writeBuffer() { work.writes++; }, submit() { work.submits++; },
        },
        createTexture: ({ size }) => ({ ...resource(), width: size[0], height: size[1] }),
        createQuerySet: resource,
        createShaderModule: resource, createBindGroupLayout: resource, createPipelineLayout: resource,
        createRenderPipelineAsync: async () => ({}), createComputePipelineAsync: async () => ({}),
        createBuffer({ size }) {
            return {
                ...resource(), size,
                mapAsync: () => new Promise(resolve => pendingMaps.push(resolve)),
                getMappedRange: () => new ArrayBuffer(size),
                unmap() {},
            };
        },
        createSampler: () => ({}), createBindGroup: () => ({}),
        pushErrorScope() {}, popErrorScope: async () => null,
        createCommandEncoder() {
            return {
                finish: () => ({}),
                resolveQuerySet() {}, copyBufferToBuffer() {}, copyTextureToTexture() {},
                beginComputePass() {
                    work.passes++;
                    return { setBindGroup() {}, setPipeline() {}, dispatchWorkgroups() {}, end() {} };
                },
                beginRenderPass() {
                    work.passes++;
                    return { setBindGroup() {}, setPipeline() {}, setVertexBuffer() {}, setBlendConstant() {}, setScissorRect() {}, draw() {}, end() {} };
                },
            };
        },
    };
    const context = { configure() {}, unconfigure() {}, getCurrentTexture: resource };
    const canvas = { width: 64, height: 64, style: {}, getContext: () => context };
    const pipelines = { layouts: { frame: {}, batch: {}, composite: {}, bloom: {}, debugLoad: {} }, scene: () => ({}), particles: () => ({}), bloom: {}, composite: {}, debugLoad: {} };
    const renderer = new GpuWorldRendererWebGPU(canvas, { device, pipelines });
    assert.equal(renderer.isActive(), true, renderer.initError);
    renderer._albedoPage = null;
    renderer.qualityLadder.setOverride(2);
    const input = {
        records: [{ id: 'sprite', textureKey: 'sprite', source: { width: 8, height: 8 }, textureRevision: 1,
            x: 0, y: 0, width: 8, height: 8, sx: 0, sy: 0, sw: 8, sh: 8,
            alpha: 1, material: 1, emissive: 0, elevation: 0 }],
        camera: { x: 0, y: 0, zoom: 1 }, feed: { timeMs: 1234, motionScale: 0, reducedMotion: true },
    };
    t.after(() => renderer.dispose());
    return { renderer, input, work, completeQueries() { pendingMaps.splice(0).forEach(resolve => resolve()); } };
}

function baseline(f) {
    assert.equal(f.renderer.render(f.input), true, f.renderer.failure?.message);
    assert.ok(f.work.passes > 0);
    assert.equal(f.renderer.lastFrameReused, false, 'a submitted frame is not a confirmed static one');
    const before = { ...f.work };
    assert.equal(f.renderer.render(f.input), true);
    assert.deepEqual(f.work, before, 'identical staged input must issue no passes/submits/buffer writes');
    assert.equal(f.renderer.getDiagnostics().skippedFrames, 1, 'diagnostics report output reuse');
    assert.equal(f.renderer.lastFrameReused, true, 'FP-2: the reuse confirms a static scene');
}

async function frontierFixture(t, options) {
    const f = fixture(t, options);
    const { renderer, input } = f;
    renderer.qualityLadder.setOverride(0);
    renderer.setFrontierConfig({ enabled: true });
    const sprite = input.records[0];
    input.records.unshift({ ...sprite, id: 'terrain:static', textureKey: 'terrain', harborTiles: new Set(['0,0']),
        frontierCoast: { key: 1, coast: { x: -64, y: -64, cols: 64, rows: 64 },
            contacts: new Uint8Array(), exposure: new Uint8Array(64 * 64).fill(15) } });
    Object.assign(sprite, { id: 'building.forge', shaftReceiver: true, daytimeEmitter: true,
        surfacePage: true, surfaceSource: { width: 8, height: 8 }, windEmitters: [{ hearth: true, strength: 0.65 }],
        mirrorSource: true, sourceWidth: 8, sourceHeight: 8, mirrorFootY: 8 });
    input.feed.weather = { windX: 0.3, cloudCover: 0.1 };
    input.feed.atmosphere = { clock: { minuteOfDay: 600 } };
    renderer._prepareFrontier(input.records[0], input.feed);
    await new Promise(resolve => setImmediate(resolve));
    for (const [name, entry] of renderer._frontierPasses) assert.equal(entry.ready, true, name + ' ' + entry.error);
    const render = () => assert.equal(renderer.render(input), true, renderer.failure?.message);
    function settle() {
        for (let i = 0; i < 4 && !renderer.lastFrameReused; i++) render();
        assert.equal(renderer.lastFrameReused, true);
    }
    return { ...f, render, settle };
}

test('frozen Frontier reuses all five passes and repaints on changes outside scene bytes', async t => {
    const { renderer, input, work, render, settle } = await frontierFixture(t);
    const [terrain, sprite] = input.records;
    settle();
    assert.equal(renderer._frontierMask, 31);
    assert.ok(renderer._mirrorBuffer && renderer._waterBed, 'the harbor is visible');
    const before = { ...work };
    for (let i = 0; i < 30; i++) {
        sprite.windEmitters = [{ ...sprite.windEmitters[0] }];
        render();
    }
    assert.deepEqual(work, before, 'no additional passes, submits, or buffer writes');
    const changes = {
        camera: () => input.camera.x++,
        clock: () => input.feed.timeMs++,
        lighting: () => { input.feed.flash = [0.1, 0, 0]; },
        wind: () => { input.feed.weather.windX = -0.3; },
        emitter: () => { sprite.windEmitters[0].strength = 0.5; },
        windField: () => renderer._frontierPasses.get('wind').pass._revision++,
        rippleField: () => renderer._frontierPasses.get('ripples').pass._revision++,
        tide: () => { input.feed.waterH = 1; },
        mirror: () => sprite.mirrorFootY++,
        coast: () => { terrain.frontierCoast = { ...terrain.frontierCoast }; },
        surface: () => { sprite.surfaceSource = { width: 8, height: 8 }; },
        shafts: () => input.feed.atmosphere.clock.minuteOfDay++,
        visibility: () => renderer._onVisibilityChange(),
    };
    for (const [name, change] of Object.entries(changes)) {
        const submits = work.submits;
        change();
        render();
        assert.equal(work.submits, submits + 1, name);
        settle();
    }
    input.feed.waterImpulses = [{ x: 10, y: 10, strength: 1 }];
    render();
    assert.equal(renderer.lastFrameReused, false);
    input.feed.waterImpulses = [];
    settle();
    input.feed.reducedMotion = false;
    const submits = work.submits;
    render();
    render();
    assert.equal(work.submits, submits + 2, 'live simulation advances even at a fixed shader clock');
});

test('Frontier changes and device rebuilds wake a confirmed idle frame', async t => {
    const { renderer, work, render, settle } = await frontierFixture(t);
    settle();
    renderer.setFrontierConfig({ wind: false });
    assert.equal(renderer.lastFrameReused, false, 'reconfiguration wakes the idle loop');
    render();
    render();
    assert.equal(renderer.lastFrameReused, true, 'fallback output can settle while passes prepare');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(renderer.lastFrameReused, false, 'newly ready passes wake the idle loop');
    settle();
    assert.equal(renderer._frontierMask, 23);
    renderer._abandonGpuResources();
    assert.equal(renderer.lastFrameReused, false);
    renderer._initResources();
    renderer._albedoPage = null;
    const submits = work.submits;
    render();
    assert.equal(work.submits, submits + 1, 'a rebuilt device presents before reuse');
    await new Promise(resolve => setImmediate(resolve));
    settle();
    assert.equal(renderer._frontierMask, 23);
});

test('frozen Frontier waits for pending queries before reusing output', async t => {
    const { renderer, work, render, settle, completeQueries } = await frontierFixture(t, { timers: true });
    render();
    assert.equal(renderer.hasPendingGpuQueries(), true);
    render();
    assert.equal(renderer._reuseStagedBytes, 0);
    assert.equal(work.submits, 2);
    completeQueries();
    await Promise.resolve();
    assert.equal(renderer.hasPendingGpuQueries(), false);
    settle();
    assert.equal(work.submits, 3);
});

const poisons = {
    record: f => { f.input.records[0].x++; },
    camera: f => { f.input.camera.x++; },
    clock: f => { f.input.feed.timeMs++; },
    flash: f => { f.input.feed.flash = [0.1, 0, 0]; },
    texture: f => { f.input.records[0].textureRevision++; },
    display: f => { f.renderer.hdrMode = 'bright'; },
    resize: f => { f.renderer.resize(64, 64); },
    generation: f => { f.renderer._canvasGeneration++; },
    'fresh-output request': f => { f.input.forceFreshOutput = true; },
    'grade uniform': f => { f.input.feed.lightGrade = { ...NEUTRAL_GRADE, exposure: 0.8 }; },
    'weather uniform': f => { f.input.feed.weather = { fog: 0.3 }; },
    'sun uniform': f => { f.input.feed.lighting = { sunDirIso: { x: 0.2, y: 0.3 } }; },
    'batch terrain classification': f => { f.input.records[0].id = 'terrain:static'; },
    'pending readback': f => { f.renderer._readbackPending = 1; },
    'mark stream': f => { f.input.marks = [{ ...f.input.records[0], flags: GPU_RECORD_FLAGS.screenSpace | GPU_RECORD_FLAGS.actionMark }]; },
    'particle stream': f => { f.input.particles = { packGpuInstances(views) { views.f32[0] = 1; return 1; } }; },
};
for (const [name, poison] of Object.entries(poisons)) {
    test(`WebGPU repaints when ${name} alone changes`, t => {
        const f = fixture(t);
        baseline(f);
        const submits = f.work.submits;
        poison(f);
        assert.equal(f.renderer.render(f.input), true, f.renderer.failure?.message);
        assert.ok(f.work.submits > submits, 'a poisoned input must repaint');
    });
}

test('late WebGPU marks require a current-task fresh canvas texture', async t => {
    const f = fixture(t);
    baseline(f);
    const marks = [{ ...f.input.records[0], flags: GPU_RECORD_FLAGS.screenSpace | GPU_RECORD_FLAGS.actionMark }];
    assert.equal(f.renderer.drawLateMarks(marks), 0);
    assert.equal(f.renderer.ensureFreshOutput(), true);
    assert.equal(f.renderer.drawLateMarks(marks), 1);
    await Promise.resolve();
    assert.equal(f.renderer.drawLateMarks(marks), 0);
    const submits = f.work.submits;
    assert.equal(f.renderer.render(f.input), true);
    assert.ok(f.work.submits > submits, 'next presentation clears the late pass');
});

test('WebGPU query readiness is exposed without leaking backend timer state', async t => {
    const f = fixture(t, { timers: true });
    assert.equal(f.renderer.hasPendingGpuQueries(), false);
    assert.equal(f.renderer.render(f.input), true);
    assert.equal(f.renderer.hasPendingGpuQueries(), true);
    const first = f.renderer.getDiagnostics().frames;
    assert.equal(f.renderer.render(f.input), true);
    assert.equal(f.renderer.getDiagnostics().frames, first + 1, 'pending timing work vetoes identical-output reuse');
    assert.equal(f.renderer._reuseStagedBytes, 0, 'bypassed pending-query frame stages zero reuse bytes');
    f.completeQueries();
    await Promise.resolve();
    assert.equal(f.renderer.hasPendingGpuQueries(), false);
    const completed = f.renderer.getDiagnostics();
    // Invalidated baseline on bypass means the first eligible frame genuinely
    // presents and re-primes reuse, and the next identical frame reuses output.
    assert.equal(f.renderer.render(f.input), true);
    assert.equal(f.renderer.getDiagnostics().frames, completed.frames + 1, 'first eligible frame after bypass presents');
    assert.equal(f.renderer.getDiagnostics().skippedFrames, completed.skippedFrames);
    assert.equal(f.renderer.lastFrameReused, false);
    assert.ok(f.renderer._reuseStagedBytes > 0, 're-priming frame stages reuse bytes');
    assert.equal(f.renderer.render(f.input), true);
    assert.equal(f.renderer.getDiagnostics().skippedFrames, completed.skippedFrames + 1);
    assert.equal(f.renderer.lastFrameReused, true);
});

test('fresh-required WebGPU frames skip GpuFrameReuse bookkeeping and stage zero bytes', t => {
    const cases = [
        ['forceFreshOutput', f => { f.input.forceFreshOutput = true; }],
        ['advancing clock', f => { f.input.feed.timeMs++; }],
        ['pending readback', f => { f.renderer._readbackPending = 1; }],
        ['debug load', f => { f.renderer._debugLoad = { passes: 1, levels: 'all' }; }],
        ['pass sampling', f => { f.renderer.passSamplingEnabled = true; }],
    ];
    for (const [label, trigger] of cases) {
        const f = fixture(t);
        baseline(f);
        const begin = t.mock.method(f.renderer._frameReuse, 'begin');
        const bytes = t.mock.method(f.renderer._frameReuse, 'bytes');
        const commit = t.mock.method(f.renderer._frameReuse, 'commit');
        const submits = f.work.submits;
        trigger(f);
        assert.equal(f.renderer.render(f.input), true, `${label}: ${f.renderer.failure?.message}`);
        assert.ok(f.work.submits > submits, `${label} must submit`);
        assert.equal(f.renderer._reuseStagedBytes, 0, `${label} must stage zero reuse bytes`);
        assert.equal(begin.mock.callCount(), 0, `${label} must skip reuse.begin()`);
        assert.equal(bytes.mock.callCount(), 0, `${label} must skip reuse.bytes()`);
        assert.equal(commit.mock.callCount(), 0, `${label} must skip reuse.commit()`);
        assert.equal(f.renderer.lastFrameReused, false, `${label} must not report reuse`);
    }
});

test('returning to scene A after a bypassed scene B genuinely presents A before reusing', t => {
    const f = fixture(t);
    baseline(f);
    const submitsAfterA = f.work.submits;
    // Render scene B while bypassing reuse via forceFreshOutput (invalidates baseline A).
    f.input.records[0].x = 42;
    f.input.forceFreshOutput = true;
    assert.equal(f.renderer.render(f.input), true);
    assert.equal(f.work.submits, submitsAfterA + 1);
    assert.equal(f.renderer._reuseStagedBytes, 0);
    // Return to scene A and allow reuse again: must NOT skip against stale baseline A!
    f.input.records[0].x = 0;
    f.input.forceFreshOutput = false;
    assert.equal(f.renderer.render(f.input), true);
    assert.equal(f.work.submits, submitsAfterA + 2, 'first eligible frame after bypass must present A');
    assert.equal(f.renderer.lastFrameReused, false);
    // Next identical A frame re-engages reuse.
    const skippedBefore = f.renderer.getDiagnostics().skippedFrames;
    assert.equal(f.renderer.render(f.input), true);
    assert.equal(f.work.submits, submitsAfterA + 2, 'second identical frame reuses presented A');
    assert.equal(f.renderer.getDiagnostics().skippedFrames, skippedBefore + 1);
    assert.equal(f.renderer.lastFrameReused, true);
});

test('camera transition presents while moving and re-engages reuse after settling', t => {
    const f = fixture(t);
    baseline(f);
    let submits = f.work.submits;
    for (let step = 1; step <= 3; step++) {
        f.input.camera.x = step * 16;
        assert.equal(f.renderer.render(f.input), true);
        assert.equal(f.work.submits, ++submits, `camera pan step ${step} must present`);
        assert.equal(f.renderer.lastFrameReused, false);
    }
    // Next frame at the settled camera matches the committed pan baseline and skips.
    assert.equal(f.renderer.render(f.input), true);
    assert.equal(f.work.submits, submits, 'settled camera must reuse');
    assert.equal(f.renderer.lastFrameReused, true);
});

test('device loss and resource abandon reset reuse state so post-recovery frames present', t => {
    const f = fixture(t);
    baseline(f);
    const submitsBefore = f.work.submits;
    f.renderer._abandonGpuResources();
    assert.equal(f.renderer._stagedShaderTimeMs, undefined);
    f.renderer._initResources();
    f.renderer._albedoPage = null;
    assert.equal(f.renderer.render(f.input), true, f.renderer.failure?.message);
    assert.ok(f.work.submits > submitsBefore, 'first frame after resource rebuild must present');
    assert.equal(f.renderer.lastFrameReused, false);
    const submitsAfter = f.work.submits;
    assert.equal(f.renderer.render(f.input), true);
    assert.equal(f.work.submits, submitsAfter, 'subsequent identical frame reuses again');
    assert.equal(f.renderer.lastFrameReused, true);
});

test('_writeBatchSlot writes bit-for-bit identical uniforms to writeBatchUniforms', t => {
    const f = fixture(t);
    const r = f.renderer;
    r._textureEntries.set('tex:hero', { width: 128, height: 64 });
    r._textureEntries.set('tex:terrain', { width: 2048, height: 1024 });
    const dummyTex = {};
    const scenarios = [
        {
            fat: true, puddle: true, mark: false,
            batch: {
                textureKey: 'tex:terrain', albedoTexture: dummyTex, page: null,
                blend: 'over', writesDepth: true, cueRuns: false,
                materialTexture: dummyTex, emissiveTexture: null, occluderTexture: dummyTex,
                records: [{ id: 'terrain:static', flags: 0, supportH: 0, surfaceOffset: null, sublayerRank: 0 }],
            },
            expectedSize: [2048, 1024],
        },
        {
            fat: true, puddle: false, mark: false,
            batch: {
                textureKey: 'albedo-page', albedoTexture: dummyTex, page: { key: 'albedo-page' },
                blend: 'add', writesDepth: false, cueRuns: false,
                materialTexture: null, emissiveTexture: dummyTex, occluderTexture: null,
                records: [{ id: 'prop.lamp', flags: GPU_RECORD_FLAGS.fatOptOut, supportH: 14.5, surfaceOffset: [-12.9, 34.7], sublayerRank: 3 }],
            },
            expectedSize: [ALBEDO_PAGE_SIZE, ALBEDO_PAGE_SIZE],
        },
        {
            fat: false, puddle: false, mark: true,
            batch: {
                textureKey: 'tex:hero', albedoTexture: dummyTex, page: null,
                blend: 'add', writesDepth: false, cueRuns: true,
                materialTexture: null, emissiveTexture: null, occluderTexture: null,
                records: [{ id: 'terrain:static', flags: 0, supportH: 2, surfaceOffset: [5, -7], sublayerRank: 1 }],
            },
            expectedSize: [128, 64],
        },
        {
            fat: true, puddle: false, mark: false,
            batch: {
                textureKey: 'cue:atlas', albedoTexture: dummyTex, page: null, albedoSize: [256, 512],
                blend: 'over', writesDepth: false, cueRuns: true,
                materialTexture: null, emissiveTexture: null, occluderTexture: null,
                records: [{ id: 'ground:cue-atlas', flags: 0, supportH: NaN, surfaceOffset: [NaN, 8], sublayerRank: 2.9 }],
            },
            expectedSize: [256, 512],
        },
    ];
    r._ensureBatchSlots(scenarios.length);
    const refViews = createUniformViews(scenarios.length * BATCH_UNIFORM_STRIDE);
    for (let slot = 0; slot < scenarios.length; slot++) {
        const s = scenarios[slot];
        r.fatPixelsFrame = s.fat;
        r._puddleActive = s.puddle;
        r._writeBatchSlot(slot, s.batch, { mark: s.mark });
        const first = s.batch.records[0];
        const terrain = !s.mark && first?.id === 'terrain:static';
        const optOut = Boolean((first?.flags || 0) & GPU_RECORD_FLAGS.fatOptOut);
        writeBatchUniforms(refViews, slot, {
            albedoSize: s.expectedSize,
            albedoPaged: Boolean(s.batch.page),
            fatPixels: !s.mark && s.fat && !optOut,
            additive: !s.mark && s.batch.blend === 'add',
            terrainBatch: terrain,
            puddleGround: s.puddle && terrain,
            hasMaterialMap: Boolean(s.batch.materialTexture),
            hasEmissiveMap: Boolean(s.batch.emissiveTexture),
            hasOccluderMap: Boolean(s.batch.occluderTexture),
            cueRuns: !s.mark && Boolean(s.batch.cueRuns),
            writesDepth: s.batch.writesDepth === true,
            trimColumn: -1,
            supportH: Number.isFinite(first?.supportH) ? first.supportH : 0,
            surfaceOffset: first?.surfaceOffset || [0, 0],
            sublayerRank: Number.isFinite(first?.sublayerRank) ? first.sublayerRank : 0,
        });
        const actual = new Uint32Array(r._batchViews.buffer, slot * BATCH_UNIFORM_STRIDE, BATCH_UNIFORM_STRIDE / 4);
        const expected = new Uint32Array(refViews.buffer, slot * BATCH_UNIFORM_STRIDE, BATCH_UNIFORM_STRIDE / 4);
        assert.deepEqual(actual, expected, `batch slot ${slot} uniforms must match writeBatchUniforms bit-for-bit`);
    }
});

test('_buildSceneBatches matches buildStableGpuBatches across prenormalized, pageableNormalized, and raw records', t => {
    const f = fixture(t);
    const r = f.renderer;
    const srcA = { width: 32, height: 32 };
    const srcB = { width: 64, height: 64 };
    const srcC = { width: 48, height: 48 };
    const pageObj = { key: 'albedo-page' };
    const pager = record => {
        if (record.source === srcA || record.source === srcB) {
            record.pageLayer = 0;
            record.pageX = record.source === srcA ? 4 : 40;
            record.pageY = 4;
            return pageObj;
        }
        return null;
    };
    r._pageRecord = pager;

    const rawPre = normalizeGpuRecord({
        id: 'ground:cue-atlas', textureKey: 'cue:atlas', source: srcC, textureRevision: 1,
        x: 0, y: 0, width: 48, height: 48, sx: 0, sy: 0, sw: 48, sh: 48, writesDepth: false, cueRuns: true,
    }, 0);
    const preRecord = { ...rawPre, prenormalized: true };

    const rawPageableA = normalizeGpuRecord({
        id: 'prop.a', textureKey: 'prop:a', source: srcA, textureRevision: 1,
        x: 10, y: 20, width: 32, height: 32, sx: 0, sy: 0, sw: 32, sh: 32,
    }, 1);
    const pageableRecordA = { ...rawPageableA, pageableNormalized: true };

    const rawPlainB = {
        id: 'prop.b', textureKey: 'prop:b', source: srcB, textureRevision: 2,
        x: 50, y: 20, width: 64, height: 64, sx: 0, sy: 0, sw: 64, sh: 64,
    };

    const rawUnpaged = {
        id: 'building.forge', textureKey: 'building:forge', source: srcC, textureRevision: 3,
        x: 100, y: 100, width: 48, height: 48, sx: 0, sy: 0, sw: 48, sh: 48,
    };

    const webgpuInputs = [preRecord, pageableRecordA, rawPlainB, rawUnpaged];
    const refInputs = [
        { ...rawPre, prenormalized: true },
        { ...rawPageableA },
        { ...rawPlainB },
        { ...rawUnpaged },
    ];

    const actualBatches = r._buildSceneBatches(webgpuInputs);
    const refNormalized = [];
    const expectedBatches = buildStableGpuBatches(refInputs, [], refNormalized, pager);

    assert.equal(actualBatches.length, expectedBatches.length, 'batch count must match');
    assert.equal(actualBatches.length, 3, 'adjacent paged records A and B must merge into one batch');
    for (let i = 0; i < expectedBatches.length; i++) {
        assert.equal(actualBatches[i].key, expectedBatches[i].key);
        assert.equal(actualBatches[i].page, expectedBatches[i].page);
        assert.equal(actualBatches[i].records.length, expectedBatches[i].records.length);
        for (let j = 0; j < expectedBatches[i].records.length; j++) {
            const a = actualBatches[i].records[j];
            const e = expectedBatches[i].records[j];
            assert.equal(a.id, e.id);
            assert.equal(a.pageLayer, e.pageLayer);
            assert.equal(a.pageX, e.pageX);
            assert.equal(a.pageY, e.pageY);
        }
    }
    const actualWords = captureRecordWords(webgpuInputs, r._normalizedRecordScratch, actualBatches);
    const expectedWords = captureRecordWords(refInputs, refNormalized, expectedBatches);
    assert.deepEqual(actualWords, expectedWords, 'attribution captureRecordWords must match');
});

test('WebGPU rescue repaint preserves the primary pacing and timing sample', t => {
    let now = 1000;
    t.mock.method(performance, 'now', () => now);
    const f = fixture(t);
    baseline(f);
    now += 16;
    f.input.feed.timeMs++;
    assert.equal(f.renderer.render(f.input), true);
    const primary = f.renderer.getDiagnostics();
    now++;
    assert.equal(f.renderer.ensureFreshOutput(true), true);
    const rescue = f.renderer.getDiagnostics();
    assert.equal(rescue.frames, primary.frames + 1, 'the rescue really repaints');
    assert.deepEqual(rescue.pacing, primary.pacing, 'no extra fast ladder sample');
    assert.equal(rescue.frameGapMs, primary.frameGapMs);
    now += 15;
    f.input.feed.timeMs++;
    assert.equal(f.renderer.render(f.input), true);
    assert.equal(f.renderer.getDiagnostics().pacing.sampledAtMs, now, 'the next logical frame still records timing');
});

test('WebGPU diagnostics expose the same live budgets as accounting without hiding Frontier bytes', t => {
    const { renderer } = fixture(t);
    const MiB = 1024 * 1024;
    renderer._frontierPreparedBytes = 128 * MiB;
    const diagnostics = renderer.getDiagnostics();
    assert.equal(diagnostics.gpuMemoryBudgetBytes, 256 * MiB);
    const resources = diagnostics.resources;
    const otherBytes = resources.totalBytes - (resources.textures.pinnedSources + resources.textures.evictableSources);
    assert.equal(diagnostics.sourceBudgetBytes, Math.max(0, 256 * MiB - otherBytes));
    assert.ok(diagnostics.sourceBudgetBytes + otherBytes <= diagnostics.gpuMemoryBudgetBytes);
    assert.equal(diagnostics.maxCachedTextures, 768);
    assert.equal(resources.gpuMemoryBudgetBytes, diagnostics.gpuMemoryBudgetBytes);
    assert.equal(resources.sourceBudgetBytes, diagnostics.sourceBudgetBytes);
    assert.ok(resources.totalBytes > 128 * MiB);
});

test('diagnostics defer resource accounting until resources are read', t => {
    const f = fixture(t);
    const accounting = t.mock.method(f.renderer, 'getResourceAccounting', () => ({ pinnedBytes: 123 }));
    const diagnostics = f.renderer.getDiagnostics();
    assert.equal(accounting.mock.callCount(), 0);
    assert.deepEqual(diagnostics.resources, { pinnedBytes: 123 });
    assert.equal(accounting.mock.callCount(), 1);
});

test('reopening the WebGPU occluder gate uploads only changed versioned sources', t => {
    const { renderer, input } = fixture(t);
    const record = input.records[0];
    Object.assign(record, { occluderSource: { width: 8, height: 8 }, sidecarKey: 'tile', sidecarRevision: 1 });
    const copies = t.mock.method(renderer.device.queue, 'copyExternalImageToTexture');
    const render = ambientLight => {
        input.feed.lighting = { ambientLight };
        assert.equal(renderer.render(input), true);
    };
    render(0);
    const occluder = renderer._textureEntries.get('occluder:tile').texture;
    const uploads = () => copies.mock.calls.filter(call => call.arguments[1].texture === occluder);
    assert.equal(uploads().length, 1);
    render(1);
    render(0);
    assert.equal(uploads().length, 1);
    render(1);
    record.sidecarRevision++;
    record.occluderTextureUpdates = [{ source: record.occluderSource, sx: 1, sy: 1, x: 1, y: 1, width: 2, height: 2 }];
    render(0);
    assert.equal(uploads().length, 2);
    assert.equal(uploads().at(-1).arguments[2].width, 8, 'a missed update restores the whole occluder');

    const d = renderer.getDiagnostics();
    assert.equal(d.sceneTextureBindings.groupsBound, 1);
    assert.equal(d.sceneTextureBindings.records.other, 1);
    assert.equal(Object.values(d.uploadBytesByKind).reduce((a, b) => a + b, 0), d.uploadBytes);
});

test('Harbor dispatches a 256-ember budget and suspends the ripple solver offscreen', async t => {
    const { renderer, input, render } = await frontierFixture(t);
    const ripple = renderer._frontierPasses.get('ripples').pass;
    const encode = t.mock.method(ripple, 'encode');
    assert.equal(renderer._frontierPasses.get('wind').pass.emberCapacity, 256);
    render();
    assert.equal(encode.mock.callCount(), 1);
    input.camera.x = 2000;
    render();
    assert.equal(encode.mock.callCount(), 1);
    input.camera.x = 0;
    render();
    assert.equal(encode.mock.callCount(), 2);
});

test('an explicit capture and restore submit through backpressure and recover held simulation time', async t => {
    const { renderer, input } = await frontierFixture(t);
    const pending = [];
    renderer.device.queue.onSubmittedWorkDone = () => new Promise(resolve => pending.push(resolve));
    const ripple = t.mock.method(renderer, '_encodeRipples');
    const wind = t.mock.method(renderer._frontierPasses.get('wind').pass, 'encode');
    input.feed.motionScale = 1;
    input.feed.reducedMotion = false;
    for (let i = 0; i < 3; i++) {
        renderer.notePresentInterval(40);
        input.feed.timeMs += 40;
        assert.equal(renderer.render(input), true);
    }
    assert.equal(renderer.frames, 2);
    assert.equal(renderer.lastFrameHeld, true);
    input.forceFreshOutput = true;
    assert.ok(renderer.render(input));
    assert.equal(renderer.lastFrameHeld, false);
    assert.ok(ripple.mock.calls.at(-1).arguments[4] >= 0.04);
    assert.ok(wind.mock.calls.at(-1).arguments[1].dtSeconds >= 0.04);
    assert.ok(renderer.render(input));
    assert.equal(renderer.frames, 4);
    for (const resolve of pending) resolve();
    await Promise.resolve();
    assert.equal(renderer.inFlightSubmits, 0);
});

test('a failed readback copy frees the staging buffers and balances validation', async t => {
    const { renderer, input } = fixture(t);
    assert.ok(renderer.render(input));
    const device = renderer.device;
    const destroy = t.mock.fn();
    device.createBuffer = () => ({ destroy });
    let scopes = 0;
    device.pushErrorScope = () => { scopes++; };
    device.popErrorScope = async () => { scopes--; };
    device.createCommandEncoder = () => ({ copyTextureToBuffer() { throw new Error('copy failed'); } });
    await assert.rejects(renderer.debugCaptureTargets({ compositeOnly: true }), /copy failed/);
    assert.equal(scopes, 0);
    assert.equal(destroy.mock.callCount(), 1);
    assert.equal(renderer._readbackPending, 0);
});

test('Frontier validates allocations after asynchronous compilation without overlapping device scopes', async t => {
    const { renderer, input } = fixture(t);
    renderer.setFrontierConfig({ enabled: true, mirror: false, shafts: false, wind: false, surfaceDepth: false });
    const device = renderer.device;
    let depth = 0;
    let failure;
    device.pushErrorScope = () => { depth++; };
    device.popErrorScope = async () => { depth--; return failure; };
    device.createBindGroup = () => {
        assert.equal(depth, 1);
        failure = new Error('invalid ripple group');
        return {};
    };
    renderer._prepareFrontier(null, input.feed);
    assert.equal(depth, 0);
    await new Promise(resolve => setImmediate(resolve));
    const entry = renderer._frontierPasses.get('ripples');
    assert.equal(entry.ready, false);
    assert.equal(entry.error, 'invalid ripple group');
    assert.equal(entry.pass.getDiagnostics().allocatedBytes, 0);
    assert.equal(depth, 0);
});
