import test from 'node:test';
import assert from 'node:assert/strict';
import { GpuWorldRendererWebGPU } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';
import { batchSplitSnapshot, buildStableGpuBatches, createBatchSplitStats } from '../../claudeville/src/presentation/character-mode/gpu/GpuRecordContract.js';
import { recordFrameTimerSample, recordTimerSpans } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererShared.js';
import { GpuWgpuTimer, WGPU_TIMED_SPANS } from '../../claudeville/src/presentation/character-mode/gpu/wgpu/GpuWgpuTimestamps.js';
import { PlanarWaterPass } from '../../claudeville/src/presentation/character-mode/gpu/wgpu/PlanarWaterPass.js';
import { WindFieldCompute } from '../../claudeville/src/presentation/character-mode/gpu/wgpu/WindFieldCompute.js';

const QUERIES = 18;
const PASS_NS = 1000n;
const GAP_NS = 100n;

// A device whose "GPU" runs each pass in PASS_NS with GAP_NS between passes and
// writes the timestamps the pass descriptors ask for, so a timed frame's result
// is known exactly.
function gpuMock(t, { timers = true } = {}) {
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
    const passes = [];
    const resolves = [];
    const copies = [];
    let clock = 5_000n;
    const resource = () => ({ destroy() {}, createView() { return {}; } });
    const begin = (kind, encoderLabel, descriptor = {}) => {
        // Descriptors are reused, so keep what they said when the pass began.
        const pass = { kind, encoder: encoderLabel, label: descriptor.label, writes: descriptor.timestampWrites, work: 0 };
        passes.push(pass);
        clock += GAP_NS;
        const { querySet, beginningOfPassWriteIndex: first, endOfPassWriteIndex: last } = pass.writes || {};
        if (first !== undefined) querySet.times[first] = clock;
        clock += PASS_NS;
        if (last !== undefined) querySet.times[last] = clock;
        return {
            setBindGroup() {}, setPipeline() {}, setVertexBuffer() {}, setBlendConstant() {}, setScissorRect() {}, setViewport() {},
            draw() { pass.work++; }, dispatchWorkgroups() { pass.work++; }, end() {},
        };
    };
    const device = {
        features: new Set(timers ? ['timestamp-query'] : []), lost: new Promise(() => {}),
        queue: { writeTexture() {}, copyExternalImageToTexture() {}, writeBuffer() {}, submit() {} },
        createTexture: ({ size }) => ({ ...resource(), width: size[0], height: size[1] }),
        createQuerySet: ({ count }) => ({ count, times: new BigUint64Array(count), destroy() {} }),
        createShaderModule: resource, createBindGroupLayout: resource, createPipelineLayout: resource,
        createRenderPipelineAsync: async () => ({}), createComputePipelineAsync: async () => ({}),
        createBuffer: ({ size }) => {
            const data = new ArrayBuffer(Math.ceil(size / 8) * 8);
            return { ...resource(), size, data, mapAsync: async () => {}, getMappedRange: () => data, unmap() {} };
        },
        createSampler: () => ({}), createBindGroup: () => ({}),
        pushErrorScope() {}, popErrorScope: async () => null,
        createCommandEncoder: ({ label } = {}) => ({
            finish: () => ({}),
            resolveQuerySet(querySet, first, count, target, offset) {
                resolves.push({ first, count, offset });
                new BigUint64Array(target.data, offset, count).set(querySet.times.subarray(first, first + count));
            },
            copyBufferToBuffer(from, fromOffset, to, toOffset, size) {
                new Uint8Array(to.data).set(new Uint8Array(from.data, fromOffset, size), toOffset);
            },
            copyTextureToTexture() { copies.push(label); },
            beginComputePass: descriptor => begin('compute', label, descriptor),
            beginRenderPass: descriptor => begin('render', label, descriptor),
        }),
    };
    return { device, passes, resolves, copies, now: () => clock, resource };
}

async function frontierRenderer(t, options) {
    const gpu = gpuMock(t, options);
    const context = { configure() {}, unconfigure() {}, getCurrentTexture: gpu.resource };
    const canvas = { width: 64, height: 64, style: {}, getContext: () => context };
    const pipelines = { layouts: { frame: {}, batch: {}, composite: {}, bloom: {}, debugLoad: {} },
        scene: () => ({}), particles: () => ({}), bloom: {}, composite: {}, debugLoad: {} };
    const renderer = new GpuWorldRendererWebGPU(canvas, { device: gpu.device, pipelines });
    t.after(() => renderer.dispose());
    assert.equal(renderer.isActive(), true, renderer.initError);
    renderer._albedoPage = null;
    assert.equal(renderer.dutyState.resetReason, 'device-adopt');
    renderer.qualityLadder.setOverride(0);
    renderer.setFrontierConfig({ enabled: true });
    const sprite = { id: 'building.forge', textureKey: 'sprite', source: { width: 8, height: 8 }, textureRevision: 1,
        x: 0, y: 0, width: 8, height: 8, sx: 0, sy: 0, sw: 8, sh: 8, alpha: 1, material: 1, emissive: 0, elevation: 0,
        shaftReceiver: true, daytimeEmitter: true, emissiveSource: { width: 8, height: 8 }, surfacePage: true, surfaceSource: { width: 8, height: 8 },
        windEmitters: [{ hearth: true, strength: 0.65 }], mirrorSource: true, sourceWidth: 8, sourceHeight: 8, mirrorFootY: 8 };
    const terrain = { ...sprite, id: 'terrain:static', textureKey: 'terrain', source: { width: 8, height: 8 }, harborTiles: new Set(['0,0']),
        shaftReceiver: false, daytimeEmitter: false, emissiveSource: undefined, surfacePage: false, surfaceSource: undefined, windEmitters: undefined, mirrorSource: false,
        frontierCoast: { key: 1, coast: { x: -64, y: -64, cols: 64, rows: 64 }, contacts: new Uint8Array(), exposure: new Uint8Array(64 * 64).fill(15) } };
    const input = {
        records: [terrain, sprite], camera: { x: 0, y: 0, zoom: 1 },
        feed: { timeMs: 1234, motionScale: 1, reducedMotion: false, weather: { windX: 0.3, cloudCover: 0.1 },
            // A forge at work by day blooms.
            lighting: { sourceEnergy: { bucket: 'daylight', core: 1, bloom: 0 } },
            atmosphere: { clock: { minuteOfDay: 600 } } },
    };
    renderer._prepareFrontier(terrain, input.feed);
    await new Promise(resolve => setImmediate(resolve));
    for (const [name, entry] of renderer._frontierPasses) assert.equal(entry.ready, true, `${name} ${entry.error}`);
    // One frame, `gapMs` after the last; returns the passes it encoded.
    const frame = async (gapMs = 200) => {
        gpu.passes.length = 0;
        input.feed.timeMs += 16;
        renderer._lastRenderAtMs = performance.now() - gapMs;
        assert.equal(renderer.render(input), true, renderer.failure?.message);
        const encoded = [...gpu.passes];
        await new Promise(resolve => setImmediate(resolve));
        return encoded;
    };
    return { ...gpu, renderer, input, frame };
}

const spanOf = index => WGPU_TIMED_SPANS[Math.floor(index % QUERIES / 2)];

/** The frame time a timer reports for these passes: first begin to last end. */
function spansTotal(passes) {
    const times = passes.flatMap(({ writes }) => writes ? [writes.beginningOfPassWriteIndex, writes.endOfPassWriteIndex]
        .filter(index => index !== undefined).map(index => writes.querySet.times[index]) : []);
    const sorted = times.sort((a, b) => (a < b ? -1 : 1));
    return { lastFrameMs: Number(sorted.at(-1) - sorted[0]) / 1e6 };
}

/** Every pass writes a timestamp or runs inside an open span; returns the spans closed, in order. */
function assertCovered(passes) {
    let open = null;
    const closed = [];
    const written = new Set();
    for (const { label, writes } of passes) {
        const first = writes?.beginningOfPassWriteIndex;
        const last = writes?.endOfPassWriteIndex;
        for (const index of [first, last]) {
            if (index === undefined) continue;
            assert.ok(!written.has(index), `${label} rewrites query ${index}`);
            written.add(index);
        }
        if (first !== undefined) {
            assert.equal(open, null, `${label} begins inside ${open}`);
            open = spanOf(first);
        }
        assert.ok(open, `${label} is untimed`);
        if (last !== undefined) {
            assert.equal(spanOf(last), open, `${label} ends another span`);
            closed.push(open);
            open = null;
        }
    }
    assert.equal(open, null, 'every span closes');
    return closed;
}

test('a timed frame covers every world-frame pass with nine spans and no empty compute pass', async t => {
    const { renderer, frame, resolves } = await frontierRenderer(t);
    const passes = await frame();
    assert.equal(renderer._frontierMask, 31);
    assert.ok(passes.every(pass => pass.encoder === 'world-frame'));
    assert.deepEqual(assertCovered(passes), [...WGPU_TIMED_SPANS]);
    const compute = passes.filter(pass => pass.kind === 'compute');
    assert.ok(compute.length >= 4, 'both compute passes stepped twice');
    for (const pass of compute) assert.ok(pass.work > 0, `${pass.label} dispatches nothing`);
    assert.deepEqual(resolves, [{ first: 0, count: QUERIES, offset: 0 }]);

    const { timestamps } = renderer.getDiagnostics();
    const count = label => passes.filter(pass => pass.label.startsWith(label)).length;
    const ms = n => (n * 1000 + (n - 1) * 100) / 1e6;
    const near = (actual, expected, name) => assert.ok(Math.abs(actual - expected) < 1e-9, `${name}: ${actual} != ${expected}`);
    near(timestamps.spans.wind.lastMs, ms(count('w5d-wind')), 'wind');
    near(timestamps.spans.ripples.lastMs, ms(count('water-ripple-step')), 'ripples');
    near(timestamps.spans.water.lastMs, ms(count('planar-water-resolve')), 'water');
    near(timestamps.spans.bloom.lastMs, ms(2), 'bloom');
    near(timestamps.frameMs, ms(passes.length), 'frame');
    near(timestamps.coverage, WGPU_TIMED_SPANS.reduce((sum, name) => sum + timestamps.spans[name].lastMs, 0) / timestamps.frameMs, 'coverage');
    assert.ok(timestamps.coverage > 0.9 && timestamps.coverage < 1);
    // The pre-span names keep their meaning.
    const { spans } = timestamps;
    near(timestamps.passes.scene, spans.scene0.lastMs + spans.mirror.lastMs + spans.water.lastMs + spans.overWater.lastMs, 'legacy scene');
    near(timestamps.passes.compute, spans.wind.lastMs + spans.ripples.lastMs, 'legacy compute');
});

test('a restored ground is timed in full with no compute pass before it and the harbor offscreen', async t => {
    for (const frontier of [false, true]) {
        const { renderer, input, frame, copies, now } = await frontierRenderer(t);
        renderer.setFrontierConfig({ enabled: frontier, mirror: false, ripples: false, wind: false, shafts: false });
        renderer._terrainCache.mode = 'on';
        renderer._scopeFramesRemaining = 0;
        input.camera.x = 4000;
        input.feed.timeMs = 1200;
        // Results still pending must not force the frames exact.
        input.forceFreshOutput = 'submit';
        await frame();
        // The surface depth pass prepares again under the new configuration.
        await new Promise(resolve => setImmediate(resolve));
        const plans = [];
        const commit = renderer._terrainCache.commit;
        renderer._terrainCache.commit = function (plan) { plans.push(plan); return commit.call(this, plan); };
        let encoded;
        let started;
        for (let index = 0; index < 5; index++) {
            input.feed.timeMs = 1200 + index;
            input.feed.timeMs -= 16; // `frame` steps it
            renderer._gpuTimerEvery = 1;
            copies.length = 0;
            started = now();
            encoded = await frame();
        }
        assert.equal(plans.at(-1), 'hit', `${plans}`);
        assert.equal(encoded[0].label, 'lit-ground-restore', 'the restore opens the frame');
        assert.ok(encoded.every(pass => pass.kind === 'render' && pass.work > 0), 'no empty pass stands in for it');
        assert.equal(assertCovered(encoded)[0], 'scene0');
        assert.deepEqual(copies, [], 'nothing is copied outside a pass');
        const { spans, frameMs, coverage } = renderer.getDiagnostics().timestamps;
        assert.ok(Math.abs(spans.scene0.lastMs - Number(PASS_NS) / 1e6) < 1e-9);
        // From the first command to the last: only the gap before the first pass is outside.
        const whole = Number(now() - started - GAP_NS) / 1e6;
        const { lastFrameMs } = spansTotal(encoded);
        assert.ok(Math.abs(whole - lastFrameMs) < 1e-9, 'the frame time holds the restore');
        assert.ok(frameMs > 0 && coverage > 0.9);
    }
});

test('a zero-step frame times only the passes it encodes', async t => {
    const { renderer, input, frame } = await frontierRenderer(t);
    input.feed.reducedMotion = true;
    const passes = await frame();
    assert.deepEqual(passes.filter(pass => pass.kind === 'compute'), [], 'no marker pass stands in for the compute work');
    assert.deepEqual(assertCovered(passes), ['scene0', 'mirror', 'water', 'overWater', 'shafts', 'bloom', 'present']);
    const { spans, passes: legacy } = renderer.getDiagnostics().timestamps;
    assert.deepEqual(spans.wind, { meanMs: 0, lastMs: null });
    assert.equal(legacy.compute, null);
});

test('one frame in five is timed, and untimed frames write nothing through the reused descriptors', async t => {
    const { renderer, frame, resolves } = await frontierRenderer(t);
    const every = renderer.getDiagnostics().gpuTimerEvery;
    assert.equal(every, 5, 'coprime with the 2- and 3-frame cadences');
    const timed = [];
    for (let index = 0; index < 11; index++) {
        renderer._gpuTimerEvery = every; // the fixture's slow frames would sample densely
        const passes = await frame();
        const writing = passes.filter(pass => pass.writes);
        if (writing.length) {
            timed.push(index);
            assertCovered(passes);
        } else assert.ok(passes.length > 5);
    }
    assert.deepEqual(timed, [0, 5, 10]);
    assert.equal(resolves.length, 3);
    assert.equal(renderer.getDiagnostics().timestamps.spanSamples, 3);
});

test('a device without timestamp-query renders the same passes untimed', async t => {
    const { renderer, frame, resolves } = await frontierRenderer(t, { timers: false });
    const passes = await frame();
    assert.ok(passes.every(pass => pass.writes === undefined));
    assert.equal(resolves.length, 0);
    const { timestamps } = renderer.getDiagnostics();
    assert.deepEqual([timestamps.supported, timestamps.spans, timestamps.coverage], [false, {}, null]);
});

test('one, two or thirteen water strips use the same eighteen queries', async t => {
    for (const strips of [1, 2, 13]) {
        const { device, passes, resolves } = gpuMock(t);
        const planar = new PlanarWaterPass();
        await planar.prepare(device);
        const timer = new GpuWgpuTimer(device);
        const slot = timer.begin();
        const encoder = device.createCommandEncoder();
        // The last strip is short, as it is on most frames.
        const options = { planarRect: [0, 0, 64, 64], basinId: 1, resolveTargetView: {}, resolveTextureBindGroup: {},
            bedCopy: { source: {}, bed: { height: 10 }, origin: [0, 0], size: [64, strips * 10 - 3] } };
        planar.encode(encoder, { ...options, timestamps: (...args) => timer.writes(slot, ...args) });
        timer.resolve(encoder, slot);
        assert.deepEqual(assertCovered(passes), ['mirror', 'water']);
        const water = passes.filter(pass => pass.label === 'planar-water-resolve');
        assert.equal(water.length, strips);
        assert.equal(water.filter(pass => pass.writes).length, Math.min(2, strips), 'inner strips write nothing');
        assert.equal(resolves[0].count, QUERIES);

        passes.length = 0;
        planar.encode(encoder, options);
        assert.equal(passes.length, strips + 1);
        assert.ok(passes.every(pass => pass.writes === undefined), 'a stale slot leaked into an untimed frame');
        planar.release();
    }
});

test('the wind span closes on the last pass, field or ember', async t => {
    const { device, passes } = gpuMock(t);
    const wind = new WindFieldCompute();
    await wind.prepare(device);
    const timer = new GpuWgpuTimer(device);
    for (const [embers, dtSeconds, labels] of [
        [true, 0.12, ['w5d-wind-field', 'w5d-wind-embers', 'w5d-wind-field', 'w5d-wind-embers']],
        [false, 0.12, ['w5d-wind-field', 'w5d-wind-field']],
        [false, 0.05, ['w5d-wind-field']],
    ]) {
        passes.length = 0;
        wind.resetAccumulator();
        const slot = timer.begin();
        wind.encode(device.createCommandEncoder(), { dtSeconds, embers, timestamps: (...args) => timer.writes(slot, ...args) });
        assert.deepEqual(passes.map(pass => pass.label), labels);
        assert.deepEqual(assertCovered(passes), ['wind']);
    }
    wind.release();
});

test('timer writes() places begin and end queries, and collect() reads only closed spans', async t => {
    const { device } = gpuMock(t);
    const timer = new GpuWgpuTimer(device);
    const { querySet } = timer;
    assert.equal(querySet.count, 108);
    assert.equal(timer.resolveBuffer.size, 6 * 256);
    assert.ok(timer.readback.every(buffer => buffer.size === 144));
    timer.begin();
    const slot = timer.begin({ arm: 'a' });
    assert.equal(slot, 1);
    assert.deepEqual(timer.writes(slot, 'wind'), { querySet, beginningOfPassWriteIndex: 18, endOfPassWriteIndex: 19 });
    assert.deepEqual(timer.writes(slot, 'water', true, false), { querySet, beginningOfPassWriteIndex: 26 });
    assert.equal(timer.writes(slot, 'water', false, false), undefined);
    assert.deepEqual(timer.writes(slot, 'water', false, true), { querySet, endOfPassWriteIndex: 27 });
    assert.equal(timer.writes(-1, 'wind'), undefined);
    assert.equal(timer.writes(slot, 'scene'), undefined, 'an unknown span is untimed');
    timer.writes(slot, 'mirror', true, false); // never closed
    timer.writes(slot, 'ripples'); // runs backwards
    timer.writes(slot, 'present'); // zero length

    const set = (span, begin, end) => {
        const base = QUERIES + WGPU_TIMED_SPANS.indexOf(span) * 2;
        querySet.times[base] = begin;
        querySet.times[base + 1] = end;
    };
    set('wind', 1_000_000n, 3_000_000n);
    set('water', 4_000_000n, 5_000_000n);
    set('present', 6_000_000n, 6_000_000n);
    set('ripples', 9_000_000n, 1n);
    set('mirror', 0n, 99_000_000n);
    set('bloom', 0n, 99_000_000n); // left by an earlier frame, not written in this one
    const collect = async index => {
        const results = [];
        timer.resolve(device.createCommandEncoder(), index);
        timer.collect(index, result => results.push(result));
        await new Promise(resolve => setImmediate(resolve));
        return results;
    };
    assert.deepEqual(await collect(slot), [
        { frameMs: 5, spans: { wind: 2, water: 1, present: 0 }, coverage: 0.6, discardedSpans: 1, metadata: { arm: 'a' } },
    ]);
    assert.equal(timer.errors, 1, 'discarded backward span increments timer.errors');
    assert.equal(timer.pending, 1, 'the slot is free again');
    assert.deepEqual(await collect(0), [], 'a frame with no closed span reports nothing');

    const zero = timer.begin();
    timer.writes(zero, 'present');
    querySet.times.fill(7n);
    const [result] = await collect(zero);
    assert.deepEqual([result.frameMs, result.spans, result.coverage, result.discardedSpans], [0, { present: 0 }, null, 0]);
});

test('timer failure paths: slot overflow, rejected mapAsync, destroy mid-flight, and stale callback after abandon', async t => {
    const { device } = gpuMock(t);
    const timer = new GpuWgpuTimer(device);
    const rejects = [];
    for (const buf of timer.readback) {
        buf.mapAsync = () => new Promise((_, reject) => rejects.push(reject));
    }
    const slots = [];
    for (let i = 0; i < 6; i++) slots.push(timer.begin());
    assert.equal(timer.begin(), -1);
    assert.equal(timer.dropped, 1);
    let called = 0;
    for (const s of slots) timer.collect(s, () => { called++; });
    assert.equal(timer.pending, 6);
    for (const rej of rejects) rej(new Error('device lost'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(timer.errors, 6);
    assert.equal(timer.pending, 0);
    assert.equal(called, 0);

    // destroy() mid-flight ignores subsequent map resolution safely
    const timer2 = new GpuWgpuTimer(device);
    let resolveMap;
    timer2.readback[0].mapAsync = () => new Promise(res => { resolveMap = res; });
    const s2 = timer2.begin();
    timer2.writes(s2, 'present');
    let called2 = 0;
    timer2.collect(s2, () => { called2++; });
    timer2.destroy();
    assert.equal(timer2.pending, 0);
    resolveMap();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(called2, 0);

    // Delayed timer completion after _abandonGpuResources() + re-init must not pollute new timer
    const { renderer, frame } = await frontierRenderer(t);
    let resolveDelayed;
    const origBuf = renderer._timer.readback[0];
    origBuf.mapAsync = () => new Promise(res => { resolveDelayed = res; });
    await frame();
    renderer._abandonGpuResources();
    renderer._initResources();
    assert.equal(renderer.getDiagnostics().timestamps.spanSamples, 0);
    resolveDelayed?.();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(renderer.getDiagnostics().timestamps.spanSamples, 0);
});

test('PlanarWaterPass skipped mirror/0-strips and WindFieldCompute auto-ember cooldown mid-step keep spans balanced', async t => {
    const { device, passes } = gpuMock(t);
    const planar = new PlanarWaterPass();
    await planar.prepare(device);
    const timer = new GpuWgpuTimer(device);
    // captureMirror: false + 1 strip -> only water span
    let slot = timer.begin();
    planar.encode(device.createCommandEncoder(), {
        planarRect: [0, 0, 64, 64], basinId: 1, captureMirror: false, resolveTargetView: {}, resolveTextureBindGroup: {},
        bedCopy: { source: {}, bed: { height: 64 }, origin: [0, 0], size: [64, 32] },
        timestamps: (...args) => timer.writes(slot, ...args),
    });
    assert.deepEqual(assertCovered(passes), ['water']);
    // 0 height strips -> only mirror span
    passes.length = 0;
    slot = timer.begin();
    planar.encode(device.createCommandEncoder(), {
        planarRect: [0, 0, 64, 64], basinId: 1, captureMirror: true, resolveTargetView: {}, resolveTextureBindGroup: {},
        bedCopy: { source: {}, bed: { height: 64 }, origin: [0, 0], size: [64, 0] },
        timestamps: (...args) => timer.writes(slot, ...args),
    });
    assert.deepEqual(assertCovered(passes), ['mirror']);
    planar.release();

    // WindFieldCompute auto-ember cooldown expiring mid-2-step frame still closes wind span cleanly
    const wind = new WindFieldCompute();
    await wind.prepare(device);
    passes.length = 0;
    wind.resetAccumulator();
    wind._emberCooldownDispatches = 1;
    assert.equal(wind.hasActiveHearthEmitter(), false);
    slot = timer.begin();
    wind.encode(device.createCommandEncoder(), { dtSeconds: 0.12, embers: 'auto', emitters: [], timestamps: (...args) => timer.writes(slot, ...args) });
    assert.deepEqual(passes.map(pass => pass.label), ['w5d-wind-field', 'w5d-wind-embers', 'w5d-wind-field']);
    assert.deepEqual(assertCovered(passes), ['wind']);
    assert.equal(spanOf(passes[2].writes.endOfPassWriteIndex), 'wind', 'the last field pass closes the span');
    assert.equal(passes[1].writes, undefined);
    wind.release();
});

test('span means roll over 32 timed frames and count an absent span as zero', () => {
    const renderer = { gpuMs: null };
    const names = ['a', 'b'];
    const record = (spans, frameMs) => {
        recordFrameTimerSample(renderer, frameMs);
        recordTimerSpans(renderer, names, spans, frameMs);
        return renderer._gpuTimerRing.spanWindow;
    };
    record({ a: 100, b: 100 }, 1000); // pushed out below
    let window;
    for (let index = 0; index < 32; index++) window = record(index % 2 ? { a: 2 } : { a: 2, b: 4 }, 8);
    assert.equal(window.count, 32);
    assert.deepEqual(window.spans, { a: { meanMs: 2, lastMs: 2 }, b: { meanMs: 2, lastMs: null } });
    assert.equal(window.frameMs, 8);
    assert.equal(window.coverage, 0.5);
    assert.equal(renderer.gpuMsP25, 8, 'the ladder still reads the p25 of whole frames');
    renderer._gpuTimerRing = null;
    window = record({}, 0);
    assert.deepEqual([window.count, window.coverage], [1, null], 'a ladder reset clears the spans; a zero frame has no coverage');
});

test('batch splits are counted by the opening record kind and the first differing key field', () => {
    const source = { width: 8, height: 8 };
    const sidecar = {};
    const base = { source, textureKey: 'a', width: 8, height: 8, x: 0, y: 0 };
    const records = [
        { ...base, id: 'terrain:static' },
        { ...base, id: 'ground:haze' }, // joins
        { ...base, id: 'ground:shade', blend: 'add' },
        { ...base, id: 'building.forge:building', textureKey: 'b' },
        { ...base, id: 'building.forge:glass', textureKey: 'b', supportH: 3 },
        // A new sidecar and its revision: the source is the cause.
        { ...base, id: 'prop:crate', textureKey: 'b', supportH: 3, materialSource: sidecar, sidecarRevision: 1 },
        { ...base, id: 'prop:crate', textureKey: 'b', supportH: 3, materialSource: sidecar, sidecarRevision: 2 },
        { ...base, id: 'agent:1:0', textureKey: 'c' },
        { ...base, id: '1:body', ownerSlot: 4, textureKey: 'd' },
        { ...base, id: 'propeller', textureKey: 'e' },
    ];
    const stats = createBatchSplitStats();
    const batches = buildStableGpuBatches(records, [], [], null, false, stats);
    assert.deepEqual(batchSplitSnapshot(stats), { splits: 8, merged: 0, byKind: {
        ground: { blend: 1 },
        building: { textureKey: 1, supportH: 1 },
        prop: { materialSource: 1, materialRevision: 1 },
        agent: { textureKey: 2 },
        other: { textureKey: 1 },
    } });
    assert.equal(stats.splits, batches.length - 1);
    const shape = list => list.map(batch => batch.records.length);
    assert.deepEqual(shape(buildStableGpuBatches(records)), shape(batches), 'counting never changes the batches');
    buildStableGpuBatches(records.slice(0, 2), [], [], null, false, stats);
    assert.deepEqual(batchSplitSnapshot(stats), { splits: 0, merged: 0, byKind: {} }, 'stats describe the latest build');
});

test('diagnostics report the frame\'s batch splits and bind-group use', async t => {
    const { renderer, frame } = await frontierRenderer(t);
    await frame();
    const first = renderer.getDiagnostics();
    assert.deepEqual(first.batchSplits, { splits: 1, merged: 0, byKind: { building: { textureKey: 1 } } });
    assert.deepEqual(first.bindGroups, { hits: 0, misses: 2, evictions: 0, distinctGroups: 2, cached: 2 });
    await frame();
    assert.deepEqual(renderer.getDiagnostics().bindGroups, { hits: 2, misses: 0, evictions: 0, distinctGroups: 2, cached: 2 });
});

test('rendered frames refill two fixed sets of split counters; only diagnostics build the nested report', async t => {
    const { renderer, frame } = await frontierRenderer(t);
    await frame();
    const sets = new Set([renderer._batchSplitScratch, renderer._batchSplitStats]);
    const cells = new Set([...sets].map(set => set.counts));
    const report = renderer.getDiagnostics().batchSplits;
    for (let i = 0; i < 4; i++) {
        await frame();
        assert.ok(sets.has(renderer._batchSplitScratch) && sets.has(renderer._batchSplitStats));
        assert.notEqual(renderer._batchSplitScratch, renderer._batchSplitStats);
        assert.ok(cells.has(renderer._batchSplitStats.counts));
        assert.equal('byKind' in renderer._batchSplitStats, false);
        assert.deepEqual(renderer.getDiagnostics().batchSplits, report);
    }
    // A build that never reaches the screen leaves the submitted frame's report.
    renderer._buildSceneBatches([]);
    assert.deepEqual(renderer.getDiagnostics().batchSplits, report);
    report.byKind.building.textureKey = 99;
    assert.equal(renderer.getDiagnostics().batchSplits.byKind.building.textureKey, 1, 'a report is the caller\'s own');
});

test('bind-group counters separate repeat hits, misses, evictions and distinct groups', () => {
    const gpu = new GpuWorldRendererWebGPU(null, { enabled: false });
    gpu.device = { createBindGroup: () => ({}) };
    gpu.pipelines = { layouts: { batch: {} } };
    gpu.emptyMaterialView = {};
    gpu.emptyAlbedoPageView = {};
    gpu._samplers = { nearest: {} };
    const buffer = {};
    const albedoTexture = {};
    const bind = extra => gpu._batchBindGroup(buffer, { albedoTexture, ...extra });
    bind();
    bind();
    bind({ materialTexture: {} });
    assert.deepEqual(gpu._bindGroupStats, { hits: 1, misses: 2, evictions: 0, distinctGroups: 2 });
    gpu._resetBindGroupStats();
    bind();
    bind();
    assert.deepEqual(gpu._bindGroupStats, { hits: 2, misses: 0, evictions: 0, distinctGroups: 1 });
    gpu._resetBindGroupStats();
    // The per-albedo list is bounded, but never drops a group this frame uses.
    gpu._pruneBindGroups();
    const cached = gpu._batchBindGroups.size;
    for (let index = 0; index < 100; index++) bind({ emissiveTexture: {} });
    assert.deepEqual(gpu._bindGroupStats, { hits: 0, misses: 100, evictions: 0, distinctGroups: 100 });
    assert.equal(gpu._batchBindGroups.size, cached + 100);
    gpu._pruneBindGroups();
    // Past the bound, each new variant evicts the stalest one of an older frame,
    // once the frame has bound everything it uses.
    gpu.frames++;
    gpu._resetBindGroupStats();
    for (let index = 0; index < 5; index++) bind({ emissiveTexture: {} });
    gpu._pruneBindGroups();
    assert.deepEqual(gpu._bindGroupStats, { hits: 0, misses: 5, evictions: 5, distinctGroups: 5 });
    assert.equal(gpu._batchBindGroups.size, cached + 100);

    // Repeating 40 variants of one albedo in a frame never thrashes them.
    gpu._resetBindGroupStats();
    const forty = Array.from({ length: 40 }, () => ({}));
    for (let rep = 0; rep < 3; rep++) for (const tex of forty) bind({ emissiveTexture: tex });
    const { hits, misses, distinctGroups } = gpu._bindGroupStats;
    assert.deepEqual([hits, misses, distinctGroups], [80, 40, 40]);

    // recordStats: false (attribution capture) leaves submitted-frame counters untouched
    const snap = { ...gpu._bindGroupStats };
    gpu._batchBindGroup(buffer, { albedoTexture, emissiveTexture: {} }, { recordStats: false });
    assert.deepEqual(gpu._bindGroupStats, snap);
});

test('scene attachments keep their byte budgets at full and half backing', async t => {
    const { renderer, frame } = await frontierRenderer(t);
    await frame();
    assert.equal(renderer.sceneTarget.depthFormat, 'depth32float');
    for (const [width, height, budget] of [[2466, 1352, 40_008_384], [1233, 676, 10_002_096]]) {
        renderer.resize(width, height);
        const { sceneColor, sceneEmission, sceneDepth } = renderer.getResourceAccounting().attachments;
        assert.equal(sceneColor + sceneEmission + sceneDepth, budget, `${width}x${height}`);
    }
});

test('one reversed span drops its sample and counts one diagnostic error', async t => {
    const { renderer, frame } = await frontierRenderer(t);
    const timer = renderer._timer;
    const resolve = timer.resolve.bind(timer);
    timer.resolve = (encoder, slot) => {
        const base = slot * QUERIES + 2 * WGPU_TIMED_SPANS.indexOf('present');
        timer.querySet.times[base + 1] = timer.querySet.times[base] - 1n;
        return resolve(encoder, slot);
    };
    await frame();
    assert.equal(renderer.getDiagnostics().gpuTimerErrors, 1);
    assert.equal(renderer.getDiagnostics().timestamps.spanSamples, 0);
});

test('duty counts world frames across sparse readbacks, excluding world-late-marks', async t => {
    const { renderer, input, device } = await frontierRenderer(t);
    assert.equal(renderer.getDiagnostics().duty.active, false, 'fixture forces FULL');
    renderer.qualityLadder.setOverride(null);
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const submissions = t.mock.method(device.queue, 'submit');
    const mark = { ...input.records[1], id: 'mark', textureKey: 'mark', source: { width: 8, height: 8 } };
    for (let i = 0; i <= 155; i++) {
        now += 25;
        input.feed.timeMs += 25;
        assert.equal(renderer.render(input), true);
        assert.equal(renderer.drawLateMarks([mark]), 1);
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(submissions.mock.callCount(), 312);
    const { duty } = renderer.getDiagnostics();
    assert.equal(duty.sampleCount, 32);
    assert.equal(duty.worldSubmittedFps, 40);
    input.camera.zoom = 2;
    renderer.render(input);
    assert.equal(renderer.dutyState.resetReason, 'zoom');
    assert.equal(renderer.dutyState.sampleCount, 0);
    renderer.suspend();
    assert.equal(renderer.dutyState.active, false);
    assert.equal(renderer.dutyState.resetReason, 'suspend');
});

test('late marks and attribution captures leave the completed frame\'s 2100 groups alone', async t => {
    const { renderer, input, frame } = await frontierRenderer(t);
    await frame();
    // The first late marks allocate their buffer, which clears the cache.
    const mark = { ...input.records[1], id: 'mark', textureKey: 'mark', source: { width: 8, height: 8 } };
    assert.equal(renderer.drawLateMarks([mark]), 0, 'only in the task that rendered');
    renderer._stageMarks([mark]);
    const buffer = {};
    // Fill the cache past its cap with groups the frame about to end uses.
    const prune = renderer._pruneBindGroups;
    renderer._pruneBindGroups = function () {
        for (let index = 0; index < 2100; index++) this._batchBindGroup(buffer, { albedoTexture: {} });
        prune.call(this);
    };
    renderer._lastRenderAtMs = performance.now() - 200;
    input.feed.timeMs += 16;
    assert.equal(renderer.render(input), true);
    renderer._pruneBindGroups = prune;
    const completed = renderer.frames - 1;
    const live = () => [...renderer._batchBindGroups.values()].filter(entry => entry.recordBuffer === buffer);
    const settled = name => {
        assert.equal(live().length, 2100, name);
        assert.ok([...renderer._batchBindGroups.values()].every(entry => entry.lastUsedFrame <= completed), name);
        assert.equal(renderer._batchAdded.size, 0, `${name} leaves no trim pending`);
    };
    settled('the frame');
    assert.equal(renderer.drawLateMarks([mark]), 1);
    settled('late marks');
    const marked = [...renderer._batchBindGroups.values()].find(entry => entry.recordBuffer === renderer._markRecordBuffer);
    assert.equal(marked.lastUsedFrame, completed);

    renderer.device.createRenderPipeline = () => ({});
    const encoder = renderer.device.createCommandEncoder();
    const uses = new Map([...renderer._batchBindGroups.values()].map(entry => [entry, entry.lastUsedFrame -= 5]));
    renderer._lastRenderInput = { ...input, marks: [] };
    renderer._captureAttribution(encoder, []);
    for (const [entry, used] of uses) assert.equal(entry.lastUsedFrame, used, 'a capture is not a use');
    assert.equal(renderer._batchAdded.size, 0);

    // A pass that throws midway still settles the cache.
    const bind = renderer._batchBindGroup;
    renderer._batchBindGroup = function (...args) { bind.apply(this, args); throw new Error('bind failed'); };
    assert.throws(() => renderer._captureAttribution(encoder, []), /bind failed/);
    assert.equal(renderer._batchAdded.size, 0);
    t.mock.method(console, 'warn', () => {});
    assert.equal(renderer.drawLateMarks([{ ...mark, textureKey: 'other', source: { width: 8, height: 8 } }]), 0);
    assert.equal(renderer._batchAdded.size, 0);
});
