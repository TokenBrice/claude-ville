import test from 'node:test';
import assert from 'node:assert/strict';
import { GpuWorldRendererWebGPU } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';
import { sceneOptions, terrainCacheMode } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneOptions.js';
import { WGPU_TIMED_SPANS } from '../../claudeville/src/presentation/character-mode/gpu/wgpu/GpuWgpuTimestamps.js';
import { NEUTRAL_GRADE } from '../../claudeville/src/presentation/character-mode/GradeEvaluator.js';
import { worldMemoryBudgets } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererShared.js';
import { worldLifecycle } from '../../claudeville/src/presentation/character-mode/WorldLifecycle.js';

const MiB = 1024 * 1024;
const BASE_MS = 5000;
const tick = () => new Promise(resolve => setImmediate(resolve));

// The mock device of frame-skip-webgpu, logging each encoder's commands and
// every texture so a frame reads as the list of what it did.
function mockDevice(t, { timers = false } = {}) {
    for (const [name, value] of Object.entries({
        GPUBufferUsage: { UNIFORM: 1, COPY_DST: 2, STORAGE: 4, VERTEX: 8, MAP_READ: 16, QUERY_RESOLVE: 32, COPY_SRC: 64 },
        GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4, COPY_SRC: 8, TRANSIENT_ATTACHMENT: 16 },
        GPUColorWrite: { ALL: 15 },
        GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
        GPUMapMode: { READ: 1 },
    })) {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { configurable: true, value });
        t.after(() => descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete globalThis[name]);
    }
    const log = { commands: [], textures: [], submits: 0 };
    const fault = { create: null, scope: null, pipeline: null, submit: null };
    const resource = () => ({ destroy() {}, createView() { return {}; } });
    const begin = (kind, descriptor = {}) => {
        const pass = { kind, label: descriptor.label, descriptor, draws: 0 };
        log.commands.push(pass);
        return {
            setBindGroup() {}, setPipeline() {}, setVertexBuffer() {}, setBlendConstant() {}, setScissorRect() {}, setViewport() {},
            draw() { pass.draws++; }, dispatchWorkgroups() { pass.draws++; }, end() {},
        };
    };
    const device = {
        features: new Set(timers ? ['timestamp-query'] : []), lost: new Promise(() => {}),
        queue: {
            writeTexture() {}, copyExternalImageToTexture() {}, writeBuffer() {},
            submit() { if (fault.submit) throw fault.submit; log.submits++; },
        },
        createTexture({ label = '', size, format, usage }) {
            if (fault.create && label.startsWith('lit-ground')) throw fault.create;
            const texture = { label, format, usage, width: size[0], height: size[1], destroyed: 0,
                destroy() { this.destroyed++; }, createView: () => ({}) };
            log.textures.push(texture);
            return texture;
        },
        createQuerySet: resource, createShaderModule: resource, createBindGroupLayout: resource, createPipelineLayout: resource,
        createRenderPipelineAsync: async ({ label }) => { if (fault.pipeline && label === 'lit-ground-restore') throw fault.pipeline; return {}; },
        createComputePipelineAsync: async () => ({}),
        createBuffer: ({ size }) => ({ ...resource(), size, mapAsync: () => new Promise(() => {}), getMappedRange: () => new ArrayBuffer(size), unmap() {} }),
        createSampler: () => ({}), createBindGroup: () => ({}),
        pushErrorScope() {},
        popErrorScope: async () => { const error = fault.scope; fault.scope = null; return error; },
        createCommandEncoder: () => ({
            finish: () => ({}), resolveQuerySet() {}, copyBufferToBuffer() {},
            copyTextureToTexture({ texture: from }, { texture: to }) { log.commands.push({ kind: 'copy', from: from.label, to: to.label }); },
            beginComputePass: descriptor => begin('compute', descriptor),
            beginRenderPass: descriptor => begin('render', descriptor),
        }),
    };
    return { device, log, fault, resource };
}

async function world(t, { mode = 'on', frontier = true, timers = false, basin = true, warm = true } = {}) {
    const mock = mockDevice(t, { timers });
    const context = { configure() {}, unconfigure() {}, getCurrentTexture: mock.resource };
    const canvas = { width: 64, height: 64, style: {}, getContext: () => context };
    const pipelines = { layouts: { frame: {}, batch: {}, composite: {}, bloom: {}, debugLoad: {} },
        scene: () => ({}), particles: () => ({}), bloom: {}, composite: {}, debugLoad: {} };
    const renderer = new GpuWorldRendererWebGPU(canvas, { device: mock.device, pipelines });
    t.after(() => renderer.dispose());
    assert.equal(renderer.isActive(), true, renderer.initError);
    renderer._albedoPage = null;
    renderer.qualityLadder.setOverride(0);
    renderer._terrainCache.mode = mode;
    // Past the adoption's scoped frames, which draw their own ground.
    renderer._scopeFramesRemaining = 0;
    const sprite = { id: 'building.inn', textureKey: 'sprite', source: { width: 8, height: 8 }, textureRevision: 1,
        x: 0, y: 0, width: 8, height: 8, sx: 0, sy: 0, sw: 8, sh: 8, alpha: 1, material: 1, emissive: 0, elevation: 0 };
    const occupancy = new Uint32Array(8).fill(1);
    const terrain = { ...sprite, id: 'terrain:static', textureKey: 'terrain', source: { width: 8, height: 8 }, harborTiles: new Set(['0,0']),
        terrainPlanes: { width: 40, height: 40, format: 'rgba8', data: new Uint8Array(6400), revision: 1, occupancy, minHeight: 0, maxHeight: 8 },
        surfaceOffset: [0, 8],
        frontierCoast: { key: 1, coast: { x: -64, y: -64, cols: 64, rows: 64 }, contacts: new Uint8Array(), exposure: new Uint8Array(4096).fill(15) } };
    const input = {
        records: [terrain, sprite], camera: { x: basin ? 0 : 2000, y: 0, zoom: 1 },
        feed: { timeMs: BASE_MS, motionScale: 1, reducedMotion: false, weather: { type: 'clear', seed: 1, windX: 0.3, cloudCover: 0.1 },
            lighting: { ambientLight: 0, beaconIntensity: 1 }, wetness: 0,
            lights: [{ id: 'lamp:a', x: 8, y: 8, footX: 8, footY: 8, radiusWorld: 40, intensity: 1, role: 2 }],
            atmosphere: { clock: { minuteOfDay: 600 } } },
    };
    if (frontier) {
        renderer.setFrontierConfig({ enabled: true });
        renderer._prepareFrontier(terrain, input.feed);
        await tick();
        for (const [name, entry] of renderer._frontierPasses) assert.equal(entry.ready, true, `${name} ${entry.error}`);
    } else renderer.setFrontierConfig({ enabled: false });
    /** One frame at BASE_MS + `at`; what it did to the ground, then its commands. */
    const frame = async at => {
        mock.log.commands.length = 0;
        input.feed.timeMs = BASE_MS + at;
        assert.equal(renderer.render(input), true, renderer.failure?.message);
        const commands = [...mock.log.commands];
        await tick();
        return { commands, ground: groundOf(commands) };
    };
    const cached = () => mock.log.textures.filter(texture => texture.label.startsWith('lit-ground'));
    const diag = () => renderer.getDiagnostics().terrainCache;
    const f = { ...mock, renderer, input, frame, cached, diag };
    if (warm) {
        // Pose, warm-up and allocation, refresh.
        assert.deepEqual([(await frame(0)).ground, (await frame(1)).ground, (await frame(2)).ground], ['drawn', 'drawn', 'refresh']);
        assert.equal((await frame(3)).ground, 'hit');
    }
    return f;
}

function groundOf(commands) {
    const copies = commands.filter(({ kind, from, to }) => kind === 'copy' && (from + to).includes('lit-ground'));
    const scene0 = commands.filter(({ label }) => label === 'world-scene');
    const restores = commands.filter(({ label }) => label === 'lit-ground-restore');
    assert.ok(copies.every(({ to }) => to.startsWith('lit-ground')), 'nothing copies back: an untimed copy hides from the duty');
    if (restores.length) {
        assert.deepEqual([restores.length, restores[0].draws, scene0.length, copies.length], [1, 1, 0, 0]);
        return 'hit';
    }
    assert.equal(scene0.length, 1);
    if (!copies.length) return 'drawn';
    assert.equal(scene0[0].draws, 1, 'the ground pass draws the terrain alone');
    return 'refresh';
}

test('the mode reads its query and defaults to the duty controller', () => {
    assert.equal(sceneOptions.terrainCache, 'auto');
    for (const [value, mode] of [['1', 'on'], ['on', 'on'], [true, 'on'], ['0', 'off'], ['off', 'off'], [false, 'off'],
        [null, 'auto'], [undefined, 'auto'], ['auto', 'auto']]) assert.equal(terrainCacheMode(value), mode);
});

test('two stationary frames warm the cache up, and nothing is allocated before', async t => {
    const { frame, cached, diag } = await world(t, { warm: false });
    assert.equal((await frame(0)).ground, 'drawn');
    assert.equal(cached().length, 0);
    assert.equal((await frame(1)).ground, 'drawn', 'the second frame allocates and waits for its error scopes');
    assert.ok(cached().length >= 2);
    assert.equal((await frame(2)).ground, 'refresh');
    assert.equal((await frame(3)).ground, 'hit');
    assert.deepEqual(diag(), { mode: 'on', available: true, active: true, allocatedBytes: diag().allocatedBytes,
        hits: 1, refreshes: 1, bypasses: 2, refusedReason: null });
});

test('99 ms still hits and 100 ms refreshes, before the shader clock wraps', async t => {
    const { frame, input } = await world(t);
    const hit = await frame(99);
    assert.equal(hit.ground, 'hit');
    const order = hit.commands.filter(({ kind }) => kind !== 'compute');
    const overWater = order.findIndex(({ label }) => label === 'world-over-water');
    assert.equal(order.findIndex(({ label }) => label === 'lit-ground-restore'), 0, 'the ground is back before any pass draws');
    const water = order.findIndex(({ label }) => label === 'planar-water-resolve');
    assert.ok(water > 0 && water < overWater, 'the harbor resolves over the restored ground');
    const { colorAttachments, depthStencilAttachment } = order[overWater].descriptor;
    assert.ok(colorAttachments.every(({ loadOp }) => loadOp === 'load'));
    assert.equal(depthStencilAttachment.depthLoadOp, 'load', 'terrace depth is cached with the colour');
    assert.equal(order[overWater].draws, 1, 'every record but the terrain');

    const refresh = await frame(100);
    assert.equal(refresh.ground, 'refresh');
    const labels = refresh.commands.filter(({ kind }) => kind !== 'compute').map(({ label, to }) => label ?? to);
    assert.ok(labels.indexOf('world-scene') < labels.indexOf('lit-ground-color'));
    assert.ok(labels.indexOf('lit-ground-color') < labels.indexOf('planar-water-resolve'), 'water never enters the cache');
    assert.equal((await frame(101)).ground, 'hit');
    // One shader-clock period on, the wrapped time is the same.
    input.feed.timeMs += 1_000_000;
    assert.equal((await frame(1_000_101)).ground, 'refresh');
});

test('an offscreen harbor splits the scene too, and ordinary terrain clears depth instead of caching it', async t => {
    for (const frontier of [true, false]) {
        const { frame, cached, renderer } = await world(t, { frontier, basin: false });
        const { commands, ground } = await frame(4);
        assert.equal(ground, 'hit');
        assert.ok(!commands.some(({ label }) => label === 'planar-water-resolve'));
        const { depthStencilAttachment } = commands.find(({ label }) => label === 'world-over-water').descriptor;
        assert.equal(depthStencilAttachment.depthLoadOp, frontier ? 'load' : 'clear');
        assert.equal(cached().some(({ label }) => label === 'lit-ground-depth'), frontier);
        const usage = globalThis.GPUTextureUsage;
        assert.equal(Boolean(renderer.sceneTarget.depth.texture.usage & usage.TRANSIENT_ATTACHMENT), !frontier);
        const restore = commands.find(({ label }) => label === 'lit-ground-restore').descriptor;
        assert.equal(Boolean(restore.depthStencilAttachment), frontier, 'terrace depth comes back in the same pass');
        for (const { texture } of [renderer.sceneTarget.color, ...(frontier ? [renderer.sceneTarget.depth] : [])]) {
            assert.ok(texture.usage & usage.COPY_SRC, `${texture.label} is copied into the cache`);
        }
    }
});

test('an input the ground reads refreshes it at once', async t => {
    const f = await world(t);
    const { input, renderer, frame } = f;
    const { feed } = input;
    const [terrain] = input.records;
    const lamp = feed.lights[0];
    const mask = new Uint8Array(16).fill(200);
    const changes = {
        'a light is added': () => feed.lights.push({ ...lamp, id: 'lamp:b' }),
        'a light changes its id': () => { feed.lights[1].id = 'lamp:c'; },
        'a light changes its kind': () => { feed.lights[1].role = 1; },
        'a light changes its bucket': () => { feed.lights[1].attention = 'errors'; },
        'a light goes out': () => { feed.lights.length = 1; },
        'the weather type': () => { feed.weather.type = 'rain'; },
        'the weather seed': () => { feed.weather.seed = 2; },
        'lightning': () => { feed.flash = [0.2, 0.2, 0.2]; },
        'the sun': () => { feed.lighting = { ...feed.lighting, sunDirIso: { x: 0.2, y: 0.3 } }; },
        'the grade': () => { feed.lightGrade = { ...NEUTRAL_GRADE, exposure: 0.8 }; },
        'the clouds': () => { feed.atmosphere.weather = { cloudCover: 0.6 }; },
        'wetness': () => { feed.wetness = 0.5; },
        'snow': () => { feed.snowCover = 1; },
        'puddles': () => { feed.puddles = 0.5; feed.puddleMask = { data: mask, cols: 4, rows: 4, x0: 0, y0: 0, revision: 1 }; },
        'the puddle field': () => { feed.puddleMask = { ...feed.puddleMask, revision: 2 }; },
        'the footprint field': () => { feed.footprint = { data: new Uint8Array(32), width: 4, height: 4, originX: 0, originY: 0, cell: 4, revision: 1 }; },
        'the terrain bake': () => { terrain.textureRevision++; },
        'the record flags': () => { terrain.reliefMaterial = true; },
        'the material class': () => { terrain.material = 2; },
        'the material bake': () => { terrain.materialSource = { width: 8, height: 8 }; terrain.materialRevision = 1; },
        'a material revision': () => { terrain.materialRevision = 2; },
        'the emissive bake': () => { terrain.emissiveSource = { width: 8, height: 8 }; terrain.emissiveRevision = 1; },
        'an emissive revision': () => { terrain.emissiveRevision = 2; },
        'the terrain crop': () => { terrain.sw = 7; },
        'the terrain planes': () => { terrain.terrainPlanes = { ...terrain.terrainPlanes, revision: 2 }; },
        'the terrain mask': () => { terrain.terrainPlanes.occupancy = new Uint32Array(8).fill(3); },
        'a mask bit flipped in place': () => { terrain.terrainPlanes.occupancy[5] ^= 1 << 7; },
        'the coast bake': () => { terrain.frontierCoast = { ...terrain.frontierCoast, key: 2 }; },
        'the relief setting': () => renderer.setSurfaceRelief('off'),
        'the quality level': () => renderer.qualityLadder.setOverride(1),
    };
    let at = 0;
    for (const [name, change] of Object.entries(changes)) {
        // Each case stays inside one tick.
        at = Math.ceil((at + 1) / 100) * 100;
        await frame(at);
        assert.equal((await frame(++at)).ground, 'hit', `settled before ${name}`);
        change();
        const { ground } = await frame(++at);
        assert.notEqual(ground, 'hit', name);
        for (let i = 0; i < 3; i++) await frame(++at);
        assert.equal((await frame(++at)).ground, 'hit', `cached again after ${name}`);
    }
    const passes = renderer._frontierMask;
    renderer.setFrontierConfig({ wind: false });
    assert.notEqual((await frame(at + 1)).ground, 'hit', 'the Frontier passes');
    await tick();
    await frame(at + 2);
    assert.notEqual(renderer._frontierMask, passes);
});

test('flicker, clock drift and live simulation wait for the tick', async t => {
    const { input, renderer, frame } = await world(t);
    const { feed } = input;
    feed.lights.push({ ...feed.lights[0], id: 'lamp:b', intensity: 0.9 });
    await frame(10);
    for (let at = 11; at < 99; at += 8) {
        // The two lamps trade ranks as they flicker.
        feed.lights[0].intensity = 0.8 + 0.2 * (at % 2);
        feed.lights[0].fireBreath = 0.9;
        renderer._frontierRevision++;
        assert.equal((await frame(at)).ground, 'hit', `at ${at}`);
    }
    feed.lights[0].intensity = 0.4;
    assert.equal((await frame(100)).ground, 'refresh');
});

test('a moving camera draws its ground, keeps the cache and warms up again', async t => {
    const { input, frame, cached, diag } = await world(t);
    const { allocatedBytes, bypasses } = diag();
    for (let at = 4; at < 9; at++) {
        input.camera.x++;
        assert.equal((await frame(at)).ground, 'drawn');
    }
    assert.equal(diag().active, false);
    assert.equal(diag().bypasses, bypasses + 5);
    assert.equal(diag().allocatedBytes, allocatedBytes);
    assert.ok(cached().every(({ destroyed }) => destroyed === 0));
    assert.equal((await frame(9)).ground, 'refresh');
    assert.equal((await frame(10)).ground, 'hit');
    input.camera.zoom = 2;
    assert.equal((await frame(11)).ground, 'drawn');
    input.camera.zoom = 1;
    assert.equal((await frame(12)).ground, 'drawn');
});

test('exact frames draw their own ground and leave the cache valid', async t => {
    const { input, renderer, frame } = await world(t);
    // Postcard, visual:capture and webgpu-parity all force their frame.
    input.forceFreshOutput = true;
    assert.equal((await frame(4)).ground, 'drawn', 'forced');
    input.forceFreshOutput = 'submit';
    assert.equal((await frame(5)).ground, 'hit', 'a frame that only has to submit');
    input.forceFreshOutput = false;
    renderer._readbackPending = 1;
    assert.equal((await frame(6)).ground, 'drawn', 'readback');
    renderer._readbackPending = 0;
    renderer._scopeFramesRemaining = 1;
    assert.equal((await frame(7)).ground, 'drawn', 'recovery');
    assert.equal((await frame(8)).ground, 'hit');
    renderer._onVisibilityChange();
    assert.equal((await frame(9)).ground, 'drawn', 'the first frame back from a hidden tab');
    assert.equal((await frame(10)).ground, 'hit');
});

test('a capture repaints a cached frame but not an exact one', async t => {
    const { renderer, frame, log } = await world(t);
    renderer._captureTargets = async () => null;
    await frame(4);
    // `frame` ends in a later task: put the renderer back in the frame's own.
    for (const [served, submits] of [[true, 1], [false, 0]]) {
        assert.equal(renderer._terrainCacheServed, served);
        renderer._freshOutputThisTask = true;
        const before = log.submits;
        log.commands.length = 0;
        await renderer.debugCaptureTargets({ includeAttribution: true });
        assert.equal(log.submits - before, submits);
        if (served) assert.equal(groundOf(log.commands), 'drawn');
    }
});

test('a reveal readout never keeps a cached ground, on an SDR or an HDR canvas', async t => {
    const { renderer, frame, log, device, resource } = await world(t);
    device.queue.onSubmittedWorkDone = async () => {};
    const surface = { width: 1, height: 1, getContext: () => ({ configure() {}, unconfigure() {}, getCurrentTexture: resource }) };
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => surface } });
    t.after(() => descriptor ? Object.defineProperty(globalThis, 'document', descriptor) : delete globalThis.document);
    let at = 3;
    for (const hdr of [false, true]) for (const read of ['readoutSurface', 'snapshotReadoutSurface']) {
        assert.equal((await frame(++at)).ground, 'hit');
        renderer._freshOutputThisTask = true;
        log.commands.length = 0;
        const display = renderer._display;
        const render = renderer.render;
        renderer.render = function (...args) {
            const done = render.apply(this, args);
            if (hdr) this._display = { hdr: true, readout: { getBindGroupLayout: () => ({}) } };
            return done;
        };
        const got = renderer[read](4, 4);
        delete renderer.render;
        renderer._display = display;
        assert.ok(got, read);
        assert.equal(groundOf(log.commands), 'drawn', `${read} ${hdr ? 'HDR' : 'SDR'}`);
        assert.equal(log.commands.at(-1).label === 'world-hdr-readout', hdr);
        // An exact frame is read as it is.
        log.commands.length = 0;
        renderer._freshOutputThisTask = true;
        renderer[read](4, 4);
        assert.equal(log.commands.length, 0);
    }
});

test('one step of idle drift at an FX scale refreshes at once; a real pan still bypasses', async t => {
    const { renderer, frame, diag, input } = await world(t, { warm: false });
    input.camera.zoom = 2;
    renderer.fxView = { nativeWidth: 127, nativeHeight: 127, width: 64, height: 64, divisor: 2, scale: 0.5, padX: 0, padY: 0 };
    assert.deepEqual([(await frame(0)).ground, (await frame(1)).ground, (await frame(2)).ground, (await frame(3)).ground],
        ['drawn', 'drawn', 'refresh', 'hit']);
    const { bypasses } = diag();
    for (const [padX, at] of [[1, 4], [0, 6]]) {
        renderer.fxView = { ...renderer.fxView, padX };
        input.forceFreshOutput = 'submit';
        assert.equal((await frame(at)).ground, 'refresh');
        assert.equal((await frame(at + 1)).ground, 'hit');
    }
    assert.equal(diag().bypasses, bypasses);
    // A cold cache still warms up through the drift, and another zoom starts over.
    input.camera.zoom = 3;
    renderer.fxView = { ...renderer.fxView, divisor: 3 };
    assert.equal((await frame(8)).ground, 'drawn');
});

test('an upload into the same view refreshes the ground', async t => {
    const { renderer, frame } = await world(t);
    const field = { width: 4, height: 4, format: 'rgba8', data: new Uint8Array(64), revision: 7 };
    // Uploaded by the frame itself: the entry keeps its view and its revision.
    renderer.uploadTypedTexture('field:shade', field);
    await frame(4);
    await frame(5);
    assert.equal((await frame(6)).ground, 'hit');
    const { view } = renderer._textureEntries.get('field:shade');
    renderer._textureEntries.get('field:shade').lastUsedFrame = -1;
    renderer.uploadTypedTexture('field:shade', { ...field, data: new Uint8Array(64).fill(9) });
    assert.equal(renderer._textureEntries.get('field:shade').view, view);
    assert.equal((await frame(7)).ground, 'refresh');
    assert.equal((await frame(8)).ground, 'hit');
});

test('every frame uniform the terrain program reads refreshes it', async t => {
    const { renderer, frame } = await world(t);
    const extra = {};
    const resolve = renderer._resolveFrame;
    renderer._resolveFrame = function (...args) {
        resolve.apply(this, args);
        Object.assign(this._frameState, extra);
    };
    let at = 3;
    for (const [name, value] of Object.entries({
        gradeEdge: [0.1, 0.2, 0.3], edgeAlpha: 0.4, puddleSky: [0.1, 0.2, 0.3, 0, 0.4, 0.5, 0.6, 0],
        mistBurn: [0.5, 0.25], seaSky: [0.9, 0.1, 0.2],
    })) {
        assert.equal((await frame(++at)).ground, 'hit', `settled before ${name}`);
        extra[name] = value;
        assert.equal((await frame(++at)).ground, 'refresh', name);
    }
});

test('only a readback, reveal or swap asks the world for an exact frame', () => {
    const host = { ...worldLifecycle, gpuWorld: { hasPendingGpuQueries: () => true } };
    assert.deepEqual([host._requiresFreshGpuOutput(), host._requiresExactGpuOutput()], [true, false]);
    for (const [key, value] of [['_forceFreshGpuOutput', true], ['_frameFailureEpisode', true], ['_revealSnapshotPending', true], ['_firstFrameReason', 'boot'],
        ['_worldSwap', {}], ['_contextLost', true], ['gpuWorld', { _readbackPending: 1 }]]) {
        const exact = { ...worldLifecycle, [key]: value };
        assert.deepEqual([exact._requiresFreshGpuOutput(), exact._requiresExactGpuOutput()], [true, true], key);
    }
});

test('reduced motion never caches, and a held frame shows its own ground', async t => {
    const { input, renderer, frame, log, diag, cached } = await world(t, { basin: false });
    delete input.feed.weather.windX;
    await frame(4);
    // The clock stops: the frame the byte gate goes on holding is exact.
    assert.equal((await frame(4)).ground, 'drawn');
    const submits = log.submits;
    renderer.render(input);
    assert.equal(renderer.lastFrameReused, true);
    assert.equal(log.submits, submits, 'the idle skip is untouched');
    assert.ok(diag().allocatedBytes > 0);
    input.feed.reducedMotion = true;
    for (let at = 5; at < 9; at++) {
        assert.equal((await frame(at)).ground, 'drawn');
        assert.equal(diag().allocatedBytes, 0, 'nothing is held for a cache that cannot run');
    }
    assert.ok(cached().every(({ destroyed }) => destroyed === 1));
    assert.deepEqual([diag().available, diag().refusedReason], [false, 'reduced-motion']);
});

test('a world without its terrain holds no cache', async t => {
    const { input, renderer, frame, cached } = await world(t);
    input.records.shift();
    await frame(4);
    assert.equal(renderer._terrainCache.bytes, 0);
    assert.ok(cached().every(({ destroyed }) => destroyed === 1));
});

test('one light going out and back keeps the colour and depth, and its emission for a while', async t => {
    const { input, renderer, frame, cached } = await world(t);
    let now = performance.now();
    t.mock.method(performance, 'now', () => now);
    // The lone lamp is all that blooms: without it no draw writes emission.
    const resolve = renderer._resolveFrame;
    renderer._resolveFrame = function (feed, ...args) {
        resolve.call(this, feed, ...args);
        this._frameState.bloomStrength = feed.lights.length ? 0.5 : 0;
    };
    const [lamp] = input.feed.lights;
    const lit = on => { input.feed.lights = on ? [lamp] : []; now += 16; };
    let at = 100;
    // Each restore variant compiles once.
    for (const on of [true, false, true, false]) for (let i = 0; i < 4; i++) { lit(on); await frame(++at); }
    const textures = cached().filter(({ destroyed }) => !destroyed);
    assert.deepEqual(textures.map(({ label }) => label).sort(), ['lit-ground-color', 'lit-ground-depth', 'lit-ground-emission']);
    const count = cached().length;
    for (let i = 0; i < 6; i++) {
        lit(i % 2 === 0);
        const { ground, commands } = await frame(++at);
        assert.equal(ground, 'refresh', 'the light is an input, but no texture has to come back first');
        const kept = commands.filter(({ kind }) => kind === 'copy').map(({ to }) => to);
        assert.equal(kept.includes('lit-ground-emission'), i % 2 === 0);
        lit(i % 2 === 0);
        const hit = await frame(++at);
        assert.equal(hit.ground, 'hit');
        const restore = hit.commands.find(({ label }) => label === 'lit-ground-restore').descriptor;
        assert.equal(restore.colorAttachments.length, i % 2 === 0 ? 2 : 1);
    }
    assert.equal(cached().length, count);
    assert.ok(textures.every(({ destroyed }) => destroyed === 0));

    // Unlit with the same inputs, a stale emission layer is never restored.
    const emission = renderer._terrainCache._layers.get('emission');
    assert.equal(emission.valid, false);
    now += 5000;
    await frame(++at);
    assert.deepEqual(textures.filter(({ destroyed }) => destroyed).map(({ label }) => label), ['lit-ground-emission'], 'unused for 5 s');
    assert.equal(renderer._terrainCache.bytes, textures.filter(({ destroyed }) => !destroyed).reduce((sum, { width, height }) => sum + width * height * 4, 0));
    // The colour and depth outlive the wait for a new emission layer.
    const grounds = [];
    for (let i = 0; i < 3; i++) { lit(true); grounds.push((await frame(++at)).ground); }
    assert.deepEqual(grounds, ['drawn', 'refresh', 'hit']);

    // Without room to spare the unused layer goes at once.
    const other = renderer._nonTextureBytes.bind(renderer);
    const room = worldMemoryBudgets(renderer).gpuMemoryBudgetBytes - renderer.textureBytes - other() - 4 * MiB;
    renderer._nonTextureBytes = () => other() + room + 1;
    renderer._ensureTargets = function (...args) { return Object.getPrototypeOf(this)._ensureTargets.apply(this, args); };
    lit(false);
    assert.equal((await frame(++at)).ground, 'refresh');
    assert.equal(renderer._terrainCache._layers.has('emission'), false);
    assert.equal(textures.find(({ label }) => label === 'lit-ground-color').destroyed, 0);
});

test('?terrainCache=0 and an idle duty controller cost nothing', async t => {
    for (const mode of ['off', 'auto']) {
        const { frame, cached, renderer, diag } = await world(t, { mode, warm: false });
        for (let at = 0; at < 6; at++) assert.equal((await frame(at)).ground, 'drawn');
        assert.equal(cached().length, 0);
        assert.deepEqual([diag().available, diag().allocatedBytes, diag().bypasses], [mode === 'auto', 0, 0]);
        assert.equal(diag().refusedReason, mode === 'auto' ? null : 'disabled');
        assert.equal(renderer.terrainCacheAvailable, mode === 'auto');
    }
});

test('the budget guard needs the cache and 4 MiB to spare, and counts its bytes once', async t => {
    const { renderer, frame, cached, diag } = await world(t, { warm: false });
    for (let at = 0; at < 2; at++) await frame(at);
    const bytes = diag().allocatedBytes;
    assert.equal(bytes, cached().reduce((sum, { width, height }) => sum + width * height * 4, 0));
    const accounted = () => renderer.textureBytes + renderer._nonTextureBytes();
    const withCache = { textures: renderer.textureBytes, total: renderer.getResourceAccounting().totalBytes, accounted: accounted() };
    renderer._releaseTerrainCache();
    assert.equal(withCache.textures - renderer.textureBytes, bytes);
    assert.equal(withCache.accounted - accounted(), bytes);
    assert.equal(withCache.total - renderer.getResourceAccounting().totalBytes, bytes);

    // Sources fill the budget to exactly the margin, then one byte past it.
    const budget = worldMemoryBudgets(renderer).gpuMemoryBudgetBytes;
    const room = budget - accounted() - bytes - 4 * MiB;
    const other = renderer._nonTextureBytes.bind(renderer);
    renderer._nonTextureBytes = () => other() + room;
    assert.equal(renderer.terrainCacheAvailable, true);
    renderer._nonTextureBytes = () => other() + room + 1;
    assert.equal(renderer.terrainCacheAvailable, false);
    const created = cached().length;
    for (let at = 2; at < 5; at++) assert.equal((await frame(at)).ground, 'drawn');
    assert.equal(cached().length, created);
    assert.deepEqual([diag().available, diag().refusedReason], [false, 'vram-budget']);
});

test('source growth into the 4 MiB reserve takes an allocated cache before it is reused', async t => {
    const { renderer, frame, cached, diag } = await world(t);
    const other = renderer._nonTextureBytes.bind(renderer);
    const room = worldMemoryBudgets(renderer).gpuMemoryBudgetBytes - renderer.textureBytes - other() - 4 * MiB;
    renderer._nonTextureBytes = () => other() + room;
    assert.equal((await frame(4)).ground, 'hit', 'exactly the reserve is left');
    renderer._nonTextureBytes = () => other() + room + 1;
    assert.equal((await frame(5)).ground, 'drawn');
    assert.ok(cached().every(({ destroyed }) => destroyed === 1));
    assert.deepEqual([diag().available, diag().allocatedBytes, diag().refusedReason], [false, 0, 'vram-budget']);
});

test('the cache takes only what the whole frame left, and the duty sample sees the same', async t => {
    const { renderer, frame, cached, diag, input } = await world(t, { timers: true, warm: false });
    renderer.qualityLadder.setOverride(null);
    input.forceFreshOutput = 'submit';
    const duties = [];
    const collect = renderer._timer.collect.bind(renderer._timer);
    renderer._timer.collect = (slot, done) => {
        if (slot >= 0) duties.push(renderer._timer.state[slot].metadata.duty);
        return collect(slot, done);
    };
    const timed = async at => {
        renderer._gpuTimerEvery = 1;
        renderer._timer.state.fill(null);
        const { ground } = await frame(at);
        return [ground, duties.at(-1).terrainCacheAvailable];
    };
    // Grows while the frame encodes its water, after the ground was planned.
    const other = renderer._nonTextureBytes.bind(renderer);
    const water = renderer._encodeFrontierWater;
    let lazy = 0;
    let grown = 0;
    renderer._nonTextureBytes = () => other() + lazy;
    renderer._encodeFrontierWater = function (...args) {
        water.apply(this, args);
        lazy = grown;
    };
    await timed(0);
    const budget = worldMemoryBudgets(renderer).gpuMemoryBudgetBytes;
    grown = budget - renderer.textureBytes - other() - 4 * MiB;
    assert.deepEqual(await timed(1), ['drawn', false], 'no room is left once the frame is encoded');
    assert.equal(cached().length, 0);
    lazy = grown = 0;
    assert.deepEqual([await timed(2), await timed(3), await timed(4)], [['drawn', true], ['refresh', true], ['hit', true]]);
    grown = budget - renderer.textureBytes - other() - 4 * MiB + 1;
    assert.deepEqual(await timed(5), ['hit', false], 'the ground was already restored');
    assert.ok(cached().every(({ destroyed }) => destroyed === 1));
    assert.equal(diag().allocatedBytes, 0);
});

test('source pressure takes the cache before any source', async t => {
    const { renderer, frame, cached, diag } = await world(t);
    const budget = worldMemoryBudgets(renderer);
    const other = renderer._nonTextureBytes.bind(renderer);
    const slack = budget.gpuMemoryBudgetBytes - renderer.textureBytes - other();
    const evictions = renderer.textureEvictions;
    const sources = [...renderer._textureEntries.keys()];
    renderer._nonTextureBytes = () => other() + slack + 1;
    assert.equal((await frame(4)).ground, 'drawn');
    assert.ok(cached().every(({ destroyed }) => destroyed === 1));
    assert.equal(renderer.textureEvictions, evictions);
    assert.deepEqual([...renderer._textureEntries.keys()], sources);
    assert.equal((await frame(5)).ground, 'drawn');
    assert.deepEqual([diag().allocatedBytes, diag().refusedReason], [0, 'vram-budget']);
});

test('a failed allocation leaves the frame and the renderer alone', async t => {
    for (const kind of ['create', 'scope', 'pipeline']) {
        const { renderer, frame, fault, cached, diag } = await world(t, { warm: false });
        await frame(0);
        fault[kind] = new Error('out of memory');
        for (let at = 1; at < 5; at++) assert.equal((await frame(at)).ground, 'drawn', kind);
        assert.equal(renderer.failure, null);
        assert.equal(renderer.isActive(), true);
        assert.deepEqual([diag().available, diag().refusedReason, diag().allocatedBytes], [false, 'allocation-failed', 0]);
        assert.ok(cached().every(({ destroyed }) => destroyed === 1));
        // A new size is a new question.
        fault.create = fault.pipeline = null;
        renderer.resize(32, 32);
        assert.equal(renderer.terrainCacheAvailable, true);
    }
});

test('a frame that fails to submit publishes nothing', async t => {
    const { renderer, input, fault, diag } = await world(t);
    const { hits, refreshes } = diag();
    const saved = [...renderer._terrainCache._inputs];
    fault.submit = new Error('submit');
    t.mock.method(console, 'warn', () => {});
    input.feed.timeMs = BASE_MS + 150;
    assert.equal(renderer.render(input), false);
    assert.deepEqual([renderer._terrainCache.hits, renderer._terrainCache.refreshes], [hits, refreshes]);
    assert.deepEqual(renderer._terrainCache._inputs, saved);
});

test('resize, display changes, suspension and device loss destroy the textures once', async t => {
    const leave = {
        resize: ({ renderer }) => renderer.resize(32, 32),
        display: ({ renderer }) => renderer._applyDisplay(null),
        suspend: ({ renderer }) => renderer.suspend(),
        abandon: ({ renderer }) => renderer._abandonGpuResources(),
        off: async ({ renderer, frame }) => { renderer._terrainCache.mode = 'off'; await frame(4); },
        loss: ({ renderer, device }) => {
            renderer._onDeviceLost(device, { reason: 'unknown' });
            clearTimeout(renderer._rebuildTimer);
        },
    };
    for (const [name, change] of Object.entries(leave)) {
        const f = await world(t);
        await change(f);
        assert.ok(f.cached().length > 0 && f.cached().every(({ destroyed }) => destroyed === 1), name);
        assert.equal(f.renderer._terrainCache.bytes, 0, name);
        assert.equal(f.renderer._terrainCache._layers.size, 0, name);
        if (name === 'abandon') assert.equal(f.renderer._keepGroundDepth, false);
        if (name !== 'resize') continue;
        assert.deepEqual([(await f.frame(5)).ground, (await f.frame(6)).ground, (await f.frame(7)).ground, (await f.frame(8)).ground],
            ['drawn', 'drawn', 'refresh', 'hit']);
        assert.equal(f.cached().at(-1).width, 32);
    }
});

test('the duty controller switches the cache on by its lever and frees it on recovery', async t => {
    const { renderer, frame, cached } = await world(t, { mode: 'auto', timers: true, warm: false });
    renderer.qualityLadder.setOverride(null);
    renderer.resetGpuDuty('device-adopt');
    await frame(0);
    await frame(1);
    assert.equal(cached().length, 0);
    assert.equal(renderer.terrainCacheAvailable, true);
    const drive = (from, to, frameMs) => {
        for (let nowMs = from; nowMs <= to; nowMs += 50) {
            renderer._onTimerResult({ frameMs, spans: { scene0: frameMs / 2, present: frameMs / 2 }, metadata: { duty: {
                epoch: renderer._dutyEpoch, nowMs, submittedFps: 30, width: 64, height: 64, zoom: 1, records: 2, lights: 1,
                featureMask: 31, quality: 0, terrainCacheAvailable: renderer.terrainCacheAvailable,
            } } });
        }
    };
    drive(0, 8100, 6);
    assert.deepEqual(renderer.dutyState.shedLevers, ['terrainCadence']);
    for (let at = 2; at < 5; at++) await frame(at);
    assert.equal((await frame(5)).ground, 'hit');
    assert.ok(cached().every(({ destroyed }) => destroyed === 0));
    // Settle under the ceiling, then stay low through the recovery wait.
    drive(8150, 12000, 4.4);
    drive(12050, 36000, 1);
    assert.deepEqual(renderer.dutyState.shedLevers, []);
    assert.equal((await frame(6)).ground, 'drawn');
    assert.ok(cached().every(({ destroyed }) => destroyed === 1));
    assert.equal(renderer._terrainCache.bytes, 0);
});

test('a timed frame closes each span it opens, and a hit times its restore as scene0', async t => {
    const { renderer, frame, input } = await world(t, { timers: true });
    const begins = commands => commands.flatMap(({ descriptor }) => {
        const index = descriptor?.timestampWrites?.beginningOfPassWriteIndex;
        return index === undefined ? [] : [WGPU_TIMED_SPANS[index % (WGPU_TIMED_SPANS.length * 2) / 2]];
    });
    const ends = commands => commands.flatMap(({ descriptor }) => {
        const index = descriptor?.timestampWrites?.endOfPassWriteIndex;
        return index === undefined ? [] : [WGPU_TIMED_SPANS[(index % (WGPU_TIMED_SPANS.length * 2) - 1) / 2]];
    });
    // Only the world's own readback pends here; the frame itself must submit.
    input.forceFreshOutput = 'submit';
    renderer._gpuTimerEvery = 1;
    renderer._timer.state.fill(null);
    for (const [at, ground] of [[5, 'hit'], [100, 'refresh'], [101, 'hit']]) {
        renderer._gpuTimerEvery = 1;
        const { commands, ground: actual } = await frame(at);
        assert.equal(actual, ground);
        const opened = begins(commands);
        assert.ok(opened.includes('overWater') && opened.includes('present'));
        const ground0 = commands.find(({ label }) => label === (ground === 'hit' ? 'lit-ground-restore' : 'world-scene'));
        assert.deepEqual(begins([ground0]), ['scene0']);
        assert.equal(new Set(opened).size, opened.length, 'no span opens twice');
        assert.deepEqual(ends(commands), opened, 'each span closes before the next');
        const { begun, ended } = renderer._timer.state.findLast(Boolean);
        assert.equal(begun, ended);
        renderer._timer.state.fill(null);
    }
});
