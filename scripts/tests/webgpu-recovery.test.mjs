import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { setImmediate as nextTask } from 'node:timers/promises';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { EVENTS } from '../../claudeville/src/domain/events/eventNames.js';
import { classifyWebGpuFailure } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { bindWorldCanvasHost } from '../../claudeville/src/presentation/WorldCanvasHost.js';
import { worldLifecycle } from '../../claudeville/src/presentation/character-mode/WorldLifecycle.js';
import * as store from '../../claudeville/src/presentation/character-mode/gpu/WebGpuOutcomeStore.js';

// A fresh controller module per test is a fresh page: its prewarm, sentinel and
// "worked on this page" state start over. Both GPU worlds are stand-ins.
function resolve(specifier, context, next) {
    if (context.parentURL?.includes('/WorldBackendController.js?recovery=')) {
        let source;
        if (specifier === './gpu/GpuWorldRenderer.js') {
            source = 'export const createGpuWorldRenderer = (...args) => globalThis.gpuBackends.createWebgl(...args)';
        } else if (specifier === './gpu/GpuWorldRendererWebGPU.js') {
            source = 'export const prepareGpuWorldWebGPU = () => globalThis.gpuBackends.prepare();'
                + 'export const createGpuWorldRendererWebGPU = (...args) => globalThis.gpuBackends.createWebGpu(...args)';
        }
        // Uncached, unlike the real probe, so each page can count its calls.
        if (specifier === './gpu/WebglProbe.js') source = 'export const probeWebgl2Raster = () => globalThis.gpuBackends.raster()';
        if (source) return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    }
    return next(specifier, context);
}
const SYNC_HOOKS = Boolean(Module.registerHooks);
if (SYNC_HOOKS) Module.registerHooks({ resolve });
else Module.register('data:text/javascript,' + encodeURIComponent('export ' + resolve.toString())); // Node 22.13

const UA = 'Chrome/153';
const MINUTE = 60 * 1000;
const realSetTimeout = globalThis.setTimeout;

function mockGlobal(t, name, value) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
}

function memoryStorage(entries = {}) {
    const map = new Map(Object.entries(entries).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]));
    return {
        getItem: key => map.get(key) ?? null,
        setItem: (key, value) => { map.set(key, String(value)); },
        removeItem: key => { map.delete(key); },
    };
}

async function flush() {
    // Node 22.13 runs Module.register hooks on a worker thread, so dynamic
    // import() needs a real timer turn beyond setImmediate under CI load.
    if (!SYNC_HOOKS) await new Promise(resolveTimer => realSetTimeout(resolveTimer, 25));
    for (let i = 0; i < 6; i++) await nextTask();
}

let sequence = 0;
async function page(t, { search = '', local = {}, session = {}, userAgent = UA, readOnlyLocal = false } = {}) {
    const { worldBackendController: controller } = await import(
        '../../claudeville/src/presentation/character-mode/WorldBackendController.js?recovery=' + ++sequence
    );
    const localStorage = memoryStorage(local);
    if (readOnlyLocal) localStorage.setItem = localStorage.removeItem = () => { throw new Error('read-only'); };
    const sessionStorage = memoryStorage(session);
    const pageEvents = new EventTarget();
    mockGlobal(t, 'addEventListener', pageEvents.addEventListener.bind(pageEvents));
    mockGlobal(t, 'removeEventListener', pageEvents.removeEventListener.bind(pageEvents));
    const rasterProbe = t.mock.fn(() => ({ webgl2: true, softwareRaster: false }));
    mockGlobal(t, 'navigator', { userAgent, gpu: {} });
    mockGlobal(t, 'localStorage', localStorage);
    mockGlobal(t, 'sessionStorage', sessionStorage);
    mockGlobal(t, 'window', { location: { search } });
    mockGlobal(t, 'document', { visibilityState: 'visible' });
    t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'info', () => {});
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());

    const world = backend => {
        const self = {
            backend, frames: 0, failure: null, active: true,
            isActive: () => self.active && !self.failure,
            resize: t.mock.fn(),
            dispose: t.mock.fn(() => { self.active = false; }),
        };
        return self;
    };
    const devices = [];
    const device = () => {
        const next = { destroy: t.mock.fn() };
        devices.push(next);
        return next;
    };
    const outcomes = [];
    const backends = {
        raster: rasterProbe,
        // Each start takes the next queued outcome: a reason, a promise, or a ready device.
        prepare: t.mock.fn(async () => {
            const outcome = await (outcomes.length ? outcomes.shift() : 'ready');
            return outcome === 'ready' ? { available: true, device: device() } : { available: false, device: null, reason: outcome };
        }),
        webgl: [],
        webgpu: [],
        createWebgl: () => { backends.webgl.push(world('webgl')); return backends.webgl.at(-1); },
        createWebGpu: ({ device: held }) => {
            const next = world('webgpu');
            next.device = held;
            backends.webgpu.push(next);
            return next;
        },
    };
    mockGlobal(t, 'gpuBackends', backends);
    const events = [];
    t.after(eventBus.on(EVENTS.WORLD_BACKEND, event => events.push(event)));

    const fxCanvas = { style: {}, cloneNode: () => ({ ...fxCanvas, style: {} }), replaceWith() {} };
    const canvas = { getContext: () => ({}), parentElement: { querySelector: () => fxCanvas } };
    const renderer = Object.assign(Object.create(controller), {
        running: true, _worldModeActive: true, _worldResourceGeneration: 0, _worldResourcesSuspended: false,
        _worldSwap: null, _fallbackPrep: null, _firstFrameReason: null, fxCanvas, overlayCtx: {}, agentSprites: new Map(),
        terrainCache: {}, terrainCacheKey: 'terrain-0',
        _resizeAuxiliaryBackingStores() {}, _applyDisplayColor() {}, _invalidateIdleFrame() {}, _startLoop() {}, _reportFrameFailure(error) { throw error; },
        _terrainCacheBounds: () => ({}), _getTerrainCacheMeta: () => ({ singleSurfaceWithinBudget: true }), _currentSeasonToken: () => 'summer',
        _getTerrainCache: () => ({}), renderNow() {},
        _terrainBakeKey() { return 'terrain-' + ((this._worldSwap?.gpuWorld ?? this._pendingWebGpu ?? this.gpuWorld)?.substrateRevision ?? 0); },
        _render() { if (this.gpuWorld) this.gpuWorld.frames++; return true; },
    });
    t.after(() => renderer.disposeWorldBackend());
    // One loop tick, as WorldLifecycle._loop orders it.
    const frame = () => {
        if (renderer.shouldHoldFallbackFrame(performance.now())) return;
        renderer._renderWithFallback(16, false, renderer._beginWorldSwap());
    };
    return {
        controller, renderer, backends, outcomes, devices, events, localStorage, sessionStorage, rasterProbe, frame,
        resolveBackend: () => renderer.resolveBackend(controller, search),
        mount: () => renderer.initializeWorldBackend(canvas),
        pagehide: () => pageEvents.dispatchEvent(new Event('pagehide')),
        tick: async ms => {
            if (!SYNC_HOOKS) await flush();
            t.mock.timers.tick(ms);
            await flush();
        },
        landTerrain: () => { renderer.terrainCacheKey = renderer._terrainBakeKey(); },
        ready: () => JSON.parse(localStorage.getItem('cv-webgpu-ready')),
        outcome: () => JSON.parse(localStorage.getItem('cv-webgpu-outcome')),
        sentinel: () => sessionStorage.getItem('cv-webgpu-boot'),
    };
}

const READY = { 'cv-webgpu-ready': { v: 1, ua: UA, at: 1 } };

// A page that mounted WebGL2 because its forced WebGPU start failed.
async function failedStart(t, reason = 'device-request-failed: busy', options = {}) {
    const p = await page(t, { search: '?renderer=webgpu', ...options });
    p.outcomes.push(reason, reason, reason, reason);
    const resolving = p.resolveBackend();
    for (const ms of [0, 250, 1000, 3000]) await p.tick(ms);
    await resolving;
    p.mount();
    await flush();
    p.frame(); // the deferred WebGL2 mount swaps in
    assert.equal(p.renderer.worldRendererMode, 'webgl');
    p.outcomes.length = 0;
    p.backends.prepare.mock.resetCalls();
    return p;
}

// A page running on a presented WebGPU world.
async function webgpuPage(t, options) {
    const p = await page(t, { local: READY, ...options });
    await p.resolveBackend();
    p.mount();
    p.frame();
    await flush();
    assert.equal(p.renderer.worldRendererMode, 'webgpu');
    return p;
}

async function failAtRuntime(p) {
    p.renderer.gpuWorld.failure = { summary: 'device: destroyed' };
    p.renderer._fallBackFromWebGpu({ inFrame: true });
    await flush(); // the WebGL2 module
    if (p.renderer._fallbackPrep) p.renderer._stepFallbackPrep({ now: true });
    p.frame();
    assert.equal(p.renderer.worldRendererMode, 'webgl');
}

test('storage helpers survive missing and throwing storage', t => {
    const throwing = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('quota'); }, removeItem() { throw new Error('blocked'); } };
    for (const storage of [null, throwing]) {
        mockGlobal(t, 'localStorage', storage);
        mockGlobal(t, 'sessionStorage', storage);
        assert.equal(store.readWebGpuOutcome(), null);
        assert.equal(store.webGpuEverReady(), false);
        assert.equal(store.gpuCrashReloadAt(), 0);
        assert.equal(store.directWebGpuBootArmed(), false);
        assert.equal(store.claimGpuCrashReload(), false);
        assert.equal(store.armDirectWebGpuBoot(), false);
        for (const act of [store.storeNoWebGpuAdapter, store.markWebGpuReady, store.clearWebGpuReady, store.clearWebGpuOutcome, store.clearDirectWebGpuBoot]) {
            assert.doesNotThrow(() => act());
        }
    }
});

test('a GPU crash reload is claimed only when storage both reads and records it', () => {
    const claim = (storage, now) => store.claimGpuCrashReload(storage, now, 2 * MINUTE);
    const storage = memoryStorage();
    assert.equal(claim(storage, 10 * MINUTE), true);
    assert.equal(storage.getItem('cv-gpu-crash-reload-at'), String(10 * MINUTE));
    assert.equal(claim(storage, 12 * MINUTE - 1), false, 'a second crash inside the window');
    assert.equal(storage.getItem('cv-gpu-crash-reload-at'), String(10 * MINUTE), 'a refusal records nothing');
    assert.equal(claim(storage, 12 * MINUTE), true);
    const written = [];
    assert.equal(claim({ getItem() { throw new Error('blocked'); }, setItem: (...args) => written.push(args) }, MINUTE), false);
    assert.deepEqual(written, [], 'an unreadable history refuses before it writes');
    assert.equal(claim({ getItem: () => null, setItem() { throw new Error('quota'); } }, MINUTE), false);
    assert.equal(claim(null, MINUTE), false);
});

test('start failures classify as transient, permanent or unknown', () => {
    for (const reason of [
        'pipelines: Instance dropped', 'pipelines: popErrorScope: rejected', 'pipelines: device lost: gone', 'device-request-failed: busy',
    ]) assert.equal(classifyWebGpuFailure(reason), 'transient', reason);
    for (const reason of [
        'fallback-adapter', 'no-navigator-gpu', 'pipelines: WGSL compilation failed (1 errors)',
        'pipelines: WebGPU pipeline validation failed: x', 'pipelines: V9 record stride 80 (layout 72), expected 72',
    ]) assert.equal(classifyWebGpuFailure(reason, { adapterExpected: true }), 'permanent', reason);
    assert.equal(classifyWebGpuFailure('no-adapter'), 'unknown');
    assert.equal(classifyWebGpuFailure('no-adapter', { adapterExpected: true }), 'transient');
});

test('a transient start failure retries at 250, 1000 and 3000 ms, then succeeds', async t => {
    const p = await page(t, { search: '?renderer=webgpu' });
    p.outcomes.push('pipelines: Instance dropped', 'device-request-failed', 'pipelines: device lost: x', 'ready');
    const resolving = p.resolveBackend();
    await flush();
    const calls = () => p.backends.prepare.mock.callCount();
    for (const [ms, before, after] of [[250, 1, 2], [1000, 2, 3], [3000, 3, 4]]) {
        await p.tick(ms - 1);
        assert.equal(calls(), before);
        await p.tick(1);
        assert.equal(calls(), after);
    }
    assert.equal((await resolving).available, true);
});

test('retries stop after three, and timing is overridable', async t => {
    const p = await page(t, { search: '?renderer=webgpu' });
    p.renderer._webGpuTiming = { startRetryMs: [1, 1, 1] };
    p.outcomes.push(...Array(9).fill('pipelines: Instance dropped'));
    const resolving = p.resolveBackend();
    await flush();
    for (let i = 0; i < 6; i++) await p.tick(1);
    assert.equal((await resolving).available, false);
    assert.equal(p.backends.prepare.mock.callCount(), 4);
});

for (const [label, makeOptions, calls, stored] of [
    ['a plain browser stores it at once', () => ({}), 1, true],
    ['a browser that presented WebGPU retries and stores nothing', () => ({ local: READY }), 4, false],
    ['a recent GPU crash retries and stores nothing', () => ({ session: { 'cv-gpu-crash-reload-at': String(Date.now() - MINUTE) } }), 4, false],
]) {
    test('no-adapter: ' + label, async t => {
        const p = await page(t, { search: '?renderer=webgpu', ...makeOptions() });
        p.outcomes.push(...Array(4).fill('no-adapter'));
        const resolving = p.resolveBackend();
        for (const ms of [0, 250, 1000, 3000]) await p.tick(ms);
        await resolving;
        assert.equal(p.backends.prepare.mock.callCount(), calls);
        if (!stored) return assert.equal(p.outcome(), null);
        const { at, ...record } = p.outcome();
        assert.deepEqual(record, { v: 2, webgpu: 'no-adapter', ua: UA });
        assert.ok(at > 0);
    });
}

test('a permanent failure is not retried, at the start or later', async t => {
    const p = await page(t, { search: '?renderer=webgpu' });
    p.outcomes.push('pipelines: WGSL compilation failed (1 errors)');
    await p.resolveBackend();
    p.mount();
    await flush();
    p.frame();
    await p.tick(60 * MINUTE);
    p.frame();
    assert.equal(p.backends.prepare.mock.callCount(), 1);
    assert.deepEqual(p.events.at(-1), { mode: 'webgl', degraded: true, code: 'stopped' });
});

test('releasing during a retry wait ends it: no new attempt, no outcome', async t => {
    const p = await page(t);
    p.outcomes.push('pipelines: Instance dropped');
    p.controller.prewarmBackend('');
    await flush();
    p.controller.releasePrewarmedBackend();
    await p.tick(10_000);
    assert.equal(p.backends.prepare.mock.callCount(), 1);
    assert.equal(p.outcome(), null);
});

test('a released start destroys the device that still arrives, once, and leaves the outcome alone', async t => {
    const stored = { v: 2, webgpu: 'no-adapter', ua: 'Chrome/1', at: 1 };
    const p = await page(t, { local: { 'cv-webgpu-outcome': stored } });
    const late = Promise.withResolvers();
    p.outcomes.push(late.promise);
    p.controller.prewarmBackend('');
    await flush();
    p.controller.releasePrewarmedBackend();
    p.controller.releasePrewarmedBackend();
    late.resolve('ready');
    await flush();
    assert.equal(p.devices.length, 1);
    assert.equal(p.devices[0].destroy.mock.callCount(), 1);
    assert.deepEqual(p.outcome(), stored);
});

test('background tries back off 60 s, 5, 15, 30 min and stay at 30', async t => {
    const p = await failedStart(t);
    p.renderer._webGpuTiming = { startRetryMs: [] };
    p.outcomes.push(...Array(5).fill('device-request-failed: busy'));
    const calls = () => p.backends.prepare.mock.callCount();
    let expected = 0;
    for (const wait of [1, 5, 15, 30, 30]) {
        await p.tick(wait * MINUTE - 1);
        assert.equal(calls(), expected);
        await p.tick(1);
        assert.equal(calls(), ++expected, `${wait} min`);
        assert.equal(p.renderer._pendingWebGpu ?? null, null, 'a failed try never re-keys the terrain');
    }
    assert.deepEqual(p.events.at(-1), { mode: 'webgl', degraded: true, code: 'retrying' });
});

test('a recovered world waits for its terrain, then swaps in', async t => {
    const p = await failedStart(t);
    const compiled = Promise.withResolvers();
    p.outcomes.push(compiled.promise);
    p.renderer.fxCanvas.ownerDocument = {}; // Frontier on: substrate 1
    await p.tick(MINUTE);
    assert.equal(p.renderer._pendingWebGpu, null, 'compiling');
    compiled.resolve('ready');
    await flush();
    assert.equal(p.renderer._pendingWebGpu.substrateRevision, 1);
    p.frame();
    await flush();
    assert.equal(p.renderer._worldSwap, null, 'the substrate-1 bake has not landed');
    p.landTerrain();
    p.frame();
    await flush();
    assert.equal(p.renderer._worldSwap.gpuWorld, p.backends.webgpu[0]);
    p.frame();
    assert.equal(p.renderer.worldRendererMode, 'webgpu');
    assert.deepEqual(p.events.at(-1), { mode: 'webgpu', degraded: false, code: null });
    assert.equal(p.devices[0].destroy.mock.callCount(), 0);
});

for (const [label, block, unblock] of [
    ['hidden tab', () => { document.visibilityState = 'hidden'; }, () => { document.visibilityState = 'visible'; }],
    ['Dashboard', r => { r._worldModeActive = false; }, r => { r._worldModeActive = true; }],
    ['stopped World', r => { r.running = false; }, r => { r.running = true; }],
    ['suspended resources', r => { r._worldResourcesSuspended = true; }, r => { r._worldResourcesSuspended = false; }],
    ['lost context', r => { r._contextLost = true; }, r => { r._contextLost = false; }],
    ['armed first frame', r => { r._firstFrameReason = 'return'; }, r => { r._firstFrameReason = null; }],
    ['pending start', r => { r._pendingWebGpu = {}; }, r => { r._pendingWebGpu = null; }],
    ['active swap', r => { r._worldSwap = {}; }, r => { r._worldSwap = null; }],
    ['fallback in progress', r => { r._fallbackPrep = {}; }, r => { r._fallbackPrep = null; }],
]) {
    test('a due try waits out: ' + label, async t => {
        const p = await failedStart(t);
        block(p.renderer);
        await p.tick(MINUTE);
        assert.equal(p.backends.prepare.mock.callCount(), 0);
        unblock(p.renderer);
        p.frame();
        await flush();
        assert.equal(p.backends.prepare.mock.callCount(), 1);
    });
}

for (const [search, options] of [['?renderer=webgl'], ['?renderer=canvas'], ['?postfx=0'], ['', { userAgent: 'Firefox/140' }]]) {
    test(`no background try and no badge on ${search || 'Firefox'}`, async t => {
        const p = await page(t, { search, ...options });
        await p.resolveBackend();
        p.mount();
        assert.equal(p.renderer._scheduleWebGpuReprobe('startup'), false);
        assert.equal(p.renderer._scheduleWebGpuReprobe('stale'), false);
        assert.ok(p.events.every(event => event.degraded === false && event.code === null));
    });
}

test('the two-crash Canvas lock cancels recovery for good', async t => {
    const p = await failedStart(t);
    const late = Promise.withResolvers();
    p.outcomes.push(late.promise);
    await p.tick(MINUTE);
    // WorldLifecycle.handleContextRestored({ canvasFallback: true })
    p.renderer._backendSessionNote = 'GPU process crashed twice';
    p.renderer.releaseResolvedBackend();
    p.renderer._dropToCanvasWorld('not probed');
    late.resolve('ready');
    await flush();
    assert.equal(p.devices[0].destroy.mock.callCount(), 1);
    await p.tick(60 * MINUTE);
    p.frame();
    assert.equal(p.backends.prepare.mock.callCount(), 1);
    assert.equal(p.renderer._scheduleWebGpuReprobe('runtime'), false);
    assert.equal(p.renderer.worldRendererMode, 'canvas');
});

test('the crash lock emits its own code, but not over a forced Canvas world', async t => {
    const p = await page(t);
    Object.assign(p.renderer, { _backendSelection: {}, worldRendererMode: 'canvas', _backendSessionNote: 'crashed twice' });
    p.renderer._noteWorldBackend('ready');
    assert.deepEqual(p.events.at(-1), { mode: 'canvas', degraded: true, code: 'canvas-crash-lock' });
    p.renderer._backendSelection = { forced: 'canvas' };
    p.renderer._noteWorldBackend('not requested');
    assert.deepEqual(p.events.at(-1), { mode: 'canvas', degraded: false, code: null });
});

test('a ready device dropped by a hidden tab is tried again on the first frame back', async t => {
    const p = await page(t);
    const compiled = Promise.withResolvers();
    p.outcomes.push(compiled.promise);
    await p.resolveBackend();
    p.mount();
    assert.deepEqual(p.events.at(-1), { mode: 'webgl', degraded: false, code: null }, 'compiling is not degraded');
    p.renderer._worldResourceGeneration++; // pauseForVisibility
    document.visibilityState = 'hidden';
    compiled.resolve('ready');
    await flush();
    assert.equal(p.devices[0].destroy.mock.callCount(), 1);
    await p.tick(10 * MINUTE);
    assert.equal(p.backends.prepare.mock.callCount(), 1, 'nothing runs while hidden');
    document.visibilityState = 'visible';
    p.frame();
    await flush();
    assert.equal(p.backends.prepare.mock.callCount(), 2);
    p.frame(); // terrain on hand
    await flush();
    p.frame();
    assert.equal(p.renderer.worldRendererMode, 'webgpu');
    assert.ok(p.events.every(event => !event.degraded));
});

test('Dashboard disposes a queued WebGPU world and tries again on the return', async t => {
    const p = await page(t);
    const compiled = Promise.withResolvers();
    p.outcomes.push(compiled.promise);
    await p.resolveBackend();
    p.mount();
    compiled.resolve('ready');
    await flush();
    const queued = p.renderer._worldSwap.gpuWorld;
    p.renderer._clearWorldSwap();
    assert.equal(queued.dispose.mock.callCount(), 1);
    assert.equal(p.renderer._webGpuRecovery.dueAt, 0);
});

test('suspending clears the timer; the loop arms it again', async t => {
    const p = await failedStart(t);
    p.renderer._clearWorldSwap();
    assert.equal(p.renderer._webGpuRecovery.timerId, null);
    await p.tick(2 * MINUTE);
    assert.equal(p.backends.prepare.mock.callCount(), 0);
    p.frame();
    await p.tick(MINUTE);
    assert.equal(p.backends.prepare.mock.callCount(), 1);
});

test('teardown cancels a waiting try and releases a gated device', async t => {
    const p = await failedStart(t);
    await p.tick(MINUTE);
    assert.ok(p.renderer._pendingWebGpu, 'waiting for terrain');
    p.renderer._disposed = true;
    p.renderer.disposeWorldBackend();
    await flush();
    assert.equal(p.devices[0].destroy.mock.callCount(), 1);
    assert.equal(p.backends.webgpu.length, 0);
});

test('a runtime failure recovers in place, and the third in 30 min stops the tries', async t => {
    const p = await webgpuPage(t);
    for (const [round, wait] of [[1, 1], [2, 5]]) {
        await failAtRuntime(p);
        assert.deepEqual(p.events.at(-1), { mode: 'webgl', degraded: true, code: 'retrying' });
        await p.tick(wait * MINUTE);
        p.frame();
        await flush();
        p.frame();
        assert.equal(p.renderer.worldRendererMode, 'webgpu', `recovery ${round}`);
        await flush();
    }
    await failAtRuntime(p);
    assert.deepEqual(p.events.at(-1), { mode: 'webgl', degraded: true, code: 'stopped' });
    const calls = p.backends.prepare.mock.callCount();
    await p.tick(120 * MINUTE);
    p.frame();
    await flush();
    assert.equal(p.backends.prepare.mock.callCount(), calls);
});

test('a start failure where WebGPU never worked shows no badge', async t => {
    const p = await page(t);
    p.outcomes.push('no-adapter');
    p.controller.prewarmBackend('');
    await flush();
    await p.resolveBackend();
    p.mount();
    assert.deepEqual(p.events.at(-1), { mode: 'webgl', degraded: false, code: null });
    assert.ok(p.renderer._webGpuRecovery.dueAt > 0, 'it is still tried again later');
});

test('direct boot skips the WebGL2 probe and world; its sentinel clears once a frame is on screen', async t => {
    const p = await page(t, { local: READY });
    const compiled = Promise.withResolvers();
    const drained = Promise.withResolvers();
    p.outcomes.push(compiled.promise);
    const resolving = p.resolveBackend();
    await flush();
    assert.equal(p.sentinel(), 'direct');
    await p.tick(3999);
    compiled.resolve('ready');
    await resolving;
    p.mount();
    assert.equal(p.renderer.worldRendererMode, 'webgpu');
    assert.equal(p.rasterProbe.mock.callCount(), 0);
    assert.equal(p.backends.webgl.length, 0);
    assert.equal(p.sentinel(), 'direct', 'mounted, not presented');
    p.devices[0].queue = { onSubmittedWorkDone: () => drained.promise };
    p.frame();
    await flush();
    assert.equal(p.sentinel(), 'direct', 'submitted, not finished');
    drained.resolve();
    await flush();
    assert.equal(p.sentinel(), null);
    assert.ok(p.ready().at > 1, 'the marker is fresh');
});

for (const [label, outcome, keepsMarker] of [
    ['is late', new Promise(() => {}), false],
    ['finds no adapter', 'no-adapter', false],
    ['fails', 'pipelines: WGSL compilation failed (1 errors)', true],
]) {
    test('a direct boot whose WebGPU ' + label + ' takes the ordinary path', async t => {
        const p = await page(t, { local: READY });
        p.renderer._webGpuTiming = { startRetryMs: [] };
        p.outcomes.push(outcome);
        const resolving = p.resolveBackend();
        await flush();
        if (label === 'is late') await p.tick(4000);
        await resolving;
        p.mount();
        assert.equal(p.renderer.worldRendererMode, 'webgl');
        assert.equal(p.sentinel(), null, 'no crash: the sentinel goes');
        assert.equal(Boolean(p.ready()), keepsMarker, 'a late or missing adapter makes the next boot ordinary');
        assert.equal(p.outcome(), null, 'and is never stored as a browser without WebGPU');
        assert.ok(p.rasterProbe.mock.callCount() > 0);
        const code = { 'is late': null, 'finds no adapter': 'retrying', fails: 'stopped' }[label];
        assert.deepEqual(p.events.at(-1), { mode: 'webgl', degraded: code !== null, code }, 'this page still knows WebGPU worked here');
    });
}

test('a sentinel that survived a reload drops the marker and boots the ordinary way', async t => {
    const p = await page(t, { local: READY, session: { 'cv-webgpu-boot': 'direct' } });
    p.outcomes.push(new Promise(() => {}));
    await p.resolveBackend(); // does not wait
    assert.equal(p.ready(), null);
    assert.equal(p.sentinel(), null);
    p.mount();
    assert.equal(p.renderer.worldRendererMode, 'webgl');
});

test('another browser build does not boot directly', async t => {
    const p = await page(t, { local: { 'cv-webgpu-ready': { v: 1, ua: 'Chrome/152', at: 1 } } });
    p.controller.prewarmBackend('');
    assert.equal(p.sentinel(), null);
    assert.ok(p.rasterProbe.mock.callCount() > 0);
});

test('only a presented WebGPU frame writes the ready marker', async t => {
    const p = await page(t, { search: '?renderer=webgpu' });
    await p.resolveBackend();
    p.mount();
    p.renderer._render = () => true; // painted, but the GPU world drew nothing
    p.frame();
    await flush();
    assert.equal(p.ready(), null);
    p.renderer._render = () => { p.renderer.gpuWorld.frames++; return true; };
    p.frame();
    await flush();
    const { at, ...marker } = p.ready();
    assert.deepEqual(marker, { v: 1, ua: UA });
    assert.ok(at > 0);
});

// WebGL2 just replaced by a WebGPU world whose first frame is drawn.
async function swapped(t) {
    const p = await page(t);
    const compiled = Promise.withResolvers();
    p.outcomes.push(compiled.promise);
    await p.resolveBackend();
    p.mount();
    compiled.resolve('ready');
    await flush();
    p.queueDone = Promise.withResolvers();
    p.devices[0].queue = { onSubmittedWorkDone: () => p.queueDone.promise };
    p.frame();
    assert.equal(p.renderer.worldRendererMode, 'webgpu');
    p.disposals = p.backends.webgl[0].dispose.mock;
    assert.equal(p.disposals.callCount(), 0);
    return p;
}

test('a replaced WebGL2 world goes after 3 frames, a drained queue and 1 s', async t => {
    const p = await swapped(t);
    p.frame();
    p.frame();
    await p.tick(1000);
    assert.equal(p.disposals.callCount(), 0, 'the queue is not drained');
    p.queueDone.resolve();
    await flush();
    assert.equal(p.disposals.callCount(), 1);
    await p.tick(5000);
    assert.equal(p.disposals.callCount(), 1);
});

test('a drained queue still keeps the replaced world for 1 s', async t => {
    const p = await swapped(t);
    p.frame();
    p.frame();
    p.queueDone.resolve();
    await p.tick(999);
    assert.equal(p.disposals.callCount(), 0);
    await p.tick(1);
    assert.equal(p.disposals.callCount(), 1);
});

test('an idle World releases the replaced world after 5 s at the latest', async t => {
    const p = await swapped(t);
    await p.tick(4999);
    assert.equal(p.disposals.callCount(), 0);
    await p.tick(1);
    assert.equal(p.disposals.callCount(), 1);
});

for (const [label, act] of [
    ['teardown', p => p.renderer.disposeWorldBackend()],
    ['suspend', p => p.renderer._clearWorldSwap()],
    ['context loss', p => p.renderer.pauseBackendRecovery()],
    ['a WebGPU failure', p => {
        p.renderer.gpuWorld.failure = { summary: 'x' };
        p.renderer._fallBackFromWebGpu();
    }],
    ['a Canvas drop', p => p.renderer._dropToCanvasWorld('x')],
]) {
    test('the replaced world goes at once on ' + label, async t => {
        const p = await swapped(t);
        act(p);
        assert.equal(p.disposals.callCount(), 1);
        await p.tick(5000);
        assert.equal(p.disposals.callCount(), 1);
    });
}

test('a late direct boot marks the browser ready again once WebGPU presents', async t => {
    const p = await page(t, { local: READY });
    const compiled = Promise.withResolvers();
    p.outcomes.push(compiled.promise);
    const resolving = p.resolveBackend();
    await flush();
    await p.tick(4000);
    await resolving;
    p.mount();
    assert.equal(p.ready(), null);
    compiled.resolve('ready');
    await flush();
    p.frame();
    await flush();
    assert.equal(p.renderer.worldRendererMode, 'webgpu');
    assert.ok(p.ready());
});

test('a renderer dropped during the direct wait leaves the marker alone', async t => {
    const p = await page(t, { local: READY });
    p.outcomes.push(new Promise(() => {}));
    const resolving = p.resolveBackend();
    await flush();
    p.renderer.disposeWorldBackend();
    await p.tick(4000);
    assert.equal(await resolving, null);
    assert.ok(p.ready());
    assert.equal(p.sentinel(), null);
});

test('a surviving sentinel refuses direct boot for the page even when the marker cannot be dropped', async t => {
    const p = await page(t, { local: READY, session: { 'cv-webgpu-boot': 'direct' }, readOnlyLocal: true });
    p.outcomes.push(new Promise(() => {}));
    const resolved = t.mock.fn();
    p.resolveBackend().then(resolved);
    await flush();
    assert.equal(resolved.mock.callCount(), 1, 'an ordinary boot does not wait');
    assert.ok(p.ready(), 'the marker is stuck');
    assert.equal(p.sentinel(), null);
    p.controller.prewarmBackend('?again');
    assert.equal(p.sentinel(), null, 'and later resolutions stay ordinary');
    p.controller.releasePrewarmedBackend();
});

test('an ordinary pagehide during the direct wait clears the sentinel at once', async t => {
    const p = await page(t, { local: READY });
    p.outcomes.push(new Promise(() => {}));
    p.controller.prewarmBackend('');
    assert.equal(p.sentinel(), 'direct');
    p.pagehide();
    assert.equal(p.sentinel(), null);
    assert.ok(p.ready());
    p.controller.releasePrewarmedBackend();
});

// A direct boot whose first WebGPU frame is submitted and not finished.
async function directUnfinished(t) {
    const p = await page(t, { local: READY });
    await p.resolveBackend();
    p.mount();
    p.fences = [];
    p.devices[0].queue = { onSubmittedWorkDone: () => { p.fences.push(Promise.withResolvers()); return p.fences.at(-1).promise; } };
    p.frame();
    await flush();
    assert.equal(p.sentinel(), 'direct');
    assert.equal(p.fences.length, 1);
    return p;
}

test('a clean runtime fallback ends the direct boot on WebGL2', async t => {
    const p = await directUnfinished(t);
    await failAtRuntime(p);
    assert.equal(p.sentinel(), null);
    assert.equal(p.renderer._presentedWebGpuPending, null);
    p.fences[0].resolve();
    await flush();
    assert.equal(p.ready().at, 1, 'the failed world marks nothing');
    assert.ok(p.rasterProbe.mock.callCount() > 0, 'the skipped probe ran before WebGL2 mounted');
});

test('a rejected fence before device.lost marks nothing; the next frame asks again', async t => {
    const p = await directUnfinished(t);
    p.fences[0].reject(new Error('device lost'));
    await flush();
    assert.equal(p.ready().at, 1);
    assert.equal(p.sentinel(), 'direct');
    assert.equal(p.renderer._presentedWebGpuWorld ?? null, null);
    p.frame();
    p.fences[1].resolve();
    await flush();
    assert.ok(p.ready().at > 1);
    assert.equal(p.sentinel(), null);
    p.frame();
    assert.equal(p.fences.length, 2, 'one success is enough');
});

test('a fence of a replaced device does not count', async t => {
    const p = await directUnfinished(t);
    p.renderer.gpuWorld.device = { ...p.devices[0] };
    p.fences[0].resolve();
    await flush();
    assert.equal(p.sentinel(), 'direct');
    p.frame();
    p.fences[1].resolve();
    await flush();
    assert.equal(p.sentinel(), null);
});

test('a suspend during the first fence leaves the marker to a frame after the return', async t => {
    const p = await directUnfinished(t);
    p.renderer._clearWorldSwap();
    p.renderer.gpuWorld.active = false;
    assert.equal(p.renderer._presentedWebGpuPending, null);
    p.fences[0].resolve();
    await flush();
    assert.equal(p.sentinel(), 'direct');
    p.renderer.gpuWorld.active = true;
    p.frame();
    assert.equal(p.fences.length, 2);
    p.fences[1].resolve();
    await flush();
    assert.equal(p.sentinel(), null);
    assert.ok(p.ready().at > 1);
});

test('a rejected fence keeps the replaced world until its 5 s deadline', async t => {
    const p = await swapped(t);
    p.frame();
    p.frame();
    p.queueDone.reject(new Error('device lost'));
    await flush();
    await p.tick(4999);
    assert.equal(p.disposals.callCount(), 0);
    await p.tick(1);
    assert.equal(p.disposals.callCount(), 1);
});

for (const [label, pause, resume] of [
    ['a hidden tab', r => { document.visibilityState = 'hidden'; worldLifecycle.pauseForVisibility.call(r); },
        r => { document.visibilityState = 'visible'; r._visibilityPaused = false; }],
    ['a lost context', r => worldLifecycle.handleContextLost.call(r), r => { r._contextLost = false; }],
    ['Dashboard', r => { r._worldModeActive = false; r._clearWorldSwap(); }, r => { r._worldModeActive = true; }],
]) {
    test('a background try in its retry backoff ends on ' + label + ' and starts over on the return', async t => {
        const p = await failedStart(t);
        Object.assign(p.renderer, { _stopLoop() {}, releaseVolatileCaches() {} });
        p.outcomes.push('pipelines: Instance dropped');
        await p.tick(MINUTE);
        assert.equal(p.backends.prepare.mock.callCount(), 1);
        assert.ok(p.renderer._webGpuRecovery.entry);
        pause(p.renderer);
        const recovery = p.renderer._webGpuRecovery;
        assert.deepEqual([recovery.entry, recovery.dueAt, recovery.timerId], [null, 0, null]);
        await p.tick(10 * MINUTE);
        assert.equal(p.backends.prepare.mock.callCount(), 1, 'the backoff stopped');
        resume(p.renderer);
        p.frame();
        await flush();
        assert.equal(p.backends.prepare.mock.callCount(), 2);
    });
}

test('a failure while the World is away arms no timer until the first frame back', async t => {
    const p = await failedStart(t);
    p.renderer._worldModeActive = false;
    assert.equal(p.renderer._scheduleWebGpuReprobe('startup'), true);
    assert.equal(p.renderer._webGpuRecovery.timerId, null);
    assert.ok(p.renderer._webGpuRecovery.dueAt > 0);
    p.renderer._worldModeActive = true;
    p.frame();
    assert.notEqual(p.renderer._webGpuRecovery.timerId, null);
});

test('a background try that hangs is dropped, and the next one runs after its wait', async t => {
    const p = await failedStart(t);
    p.renderer._webGpuTiming = { startRetryMs: [], recoveryTimeoutMs: 7000 };
    const late = Promise.withResolvers();
    p.outcomes.push(late.promise);
    await p.tick(MINUTE);
    await p.tick(6999);
    assert.ok(p.renderer._webGpuRecovery.entry);
    await p.tick(1);
    assert.equal(p.renderer._webGpuRecovery.entry, null);
    assert.equal(p.renderer.worldBackendNotes.webgpu, 'unavailable: timed out');
    assert.deepEqual(p.events.at(-1), { mode: 'webgl', degraded: true, code: 'retrying' });
    late.resolve('ready');
    await flush();
    assert.equal(p.devices[0].destroy.mock.callCount(), 1, 'its late device is released');
    await p.tick(5 * MINUTE);
    assert.equal(p.backends.prepare.mock.callCount(), 2);
});

test('a stale discard keeps the backend note', async t => {
    const p = await page(t);
    const compiled = Promise.withResolvers();
    p.outcomes.push(compiled.promise);
    await p.resolveBackend();
    p.mount();
    const events = p.events.length;
    p.renderer._worldResourceGeneration++;
    compiled.resolve('ready');
    await flush();
    assert.equal(p.renderer.worldBackendNotes.webgpu, 'compiling (switches when ready)');
    assert.equal(p.events.length, events);
    assert.equal(p.renderer._webGpuRecovery.dueAt, 0);
});

test('a compile that fails under a Canvas world is noted and shows the badge', async t => {
    const p = await page(t, { local: { 'cv-webgpu-ready': { v: 1, ua: UA, at: 1 } }, session: { 'cv-webgpu-boot': 'direct' } });
    p.renderer._webGpuTiming = { startRetryMs: [] };
    p.backends.createWebgl = () => null; // no WebGL2 world either
    const compiled = Promise.withResolvers();
    p.outcomes.push(compiled.promise);
    await p.resolveBackend();
    p.mount();
    assert.equal(p.renderer.worldRendererMode, 'canvas');
    compiled.resolve('device-request-failed: busy');
    await flush();
    assert.equal(p.renderer.worldBackendNotes.webgpu, 'unavailable: device-request-failed: busy');
    assert.deepEqual(p.events.at(-1), { mode: 'canvas', degraded: true, code: 'retrying' });
});

test('a WebGL2 mount that waited for its module reports the real WebGPU outcome', async t => {
    const p = await page(t);
    p.renderer._resolvedBackend = { available: false, reason: 'device-request-failed: busy' };
    p.mount(); // no resolveBackend: the WebGL2 module is not loaded yet
    assert.equal(p.renderer.worldRendererMode, 'canvas');
    await flush();
    p.frame();
    assert.equal(p.renderer.worldRendererMode, 'webgl');
    assert.equal(p.renderer.worldBackendNotes.webgpu, 'unavailable: device-request-failed: busy');
});

test('a WebGPU promotion from a Canvas-only World takes the main canvas size', async t => {
    const p = await page(t);
    const compiled = Promise.withResolvers();
    p.outcomes.push(compiled.promise);
    p.backends.createWebgl = () => null;
    await p.resolveBackend();
    p.mount();
    Object.assign(p.renderer.canvas, { width: 1600, height: 900 });
    Object.assign(p.renderer.fxCanvas, { width: 0, height: 0 }); // released by the Canvas world
    compiled.resolve('ready');
    await flush();
    p.frame();
    assert.equal(p.renderer.worldRendererMode, 'webgpu');
    assert.deepEqual(p.backends.webgpu[0].resize.mock.calls[0].arguments, [1600, 900]);
});

// Frontier off: the recovered world wants the key WebGL2's texture already has.
async function residentOnly(t) {
    const p = await failedStart(t);
    const r = p.renderer;
    const resident = { gpuResident: true, key: 'terrain-0' };
    Object.assign(r, { terrainCache: null, _terrainResident: resident, _terrainRestage: null });
    await p.tick(MINUTE);
    assert.ok(r._pendingWebGpu?.openGate, 'gated on the terrain');
    return { p, r, resident };
}

test('the terrain gate bakes the canvas off the frame when only the WebGL2 texture holds it', async t => {
    const { p, r, resident } = await residentOnly(t);
    let slices = 0;
    r._getTerrainCache = options => {
        assert.deepEqual([options.prepareCold, options.held], [true, true], 'never a whole bake in one task');
        r._terrainResident = null;
        if (++slices < 3) { r._terrainRestage = { cold: true }; return null; }
        r._terrainRestage = null;
        r.terrainCacheKey = 'terrain-0';
        return { canvas: r.terrainCache = {} };
    };
    for (let i = 1; i < 3; i++) {
        p.frame();
        await flush();
        assert.equal(slices, i);
        assert.equal(r._terrainResident, resident, 'the frames between slices still draw from the texture');
        assert.equal(r._worldSwap, null);
    }
    p.frame();
    await flush();
    assert.equal(r._terrainResident, null);
    assert.ok(r._worldSwap);
    p.frame();
    assert.equal(r.worldRendererMode, 'webgpu');
    assert.equal(slices, 3);
});

test('a terrain bake that throws gives up the try and keeps WebGL2 running', async t => {
    const { p, r, resident } = await residentOnly(t);
    r._getTerrainCache = () => { throw new Error('bake'); };
    p.frame();
    await flush();
    assert.equal(r._pendingWebGpu, null);
    assert.equal(r._terrainResident, resident);
    assert.equal(p.devices[0].destroy.mock.callCount(), 1);
    assert.equal(r.worldRendererMode, 'webgl');
    assert.deepEqual(p.events.at(-1), { mode: 'webgl', degraded: true, code: 'retrying' });
});

for (const [label, raster] of [
    ['software-only WebGL2', { webgl2: true, softwareRaster: true }],
    ['no WebGL2', { webgl2: false, softwareRaster: false }],
]) {
    test('a direct WebGPU world that fails beside ' + label + ' drops to Canvas and is tried again there', async t => {
        const p = await directUnfinished(t);
        p.rasterProbe.mock.mockImplementation(() => raster);
        const fail = async () => {
            p.renderer.gpuWorld.failure = { summary: 'device: destroyed' };
            p.renderer._fallBackFromWebGpu({ inFrame: true });
            await flush();
            assert.equal(p.renderer.worldRendererMode, 'canvas');
            assert.equal(p.backends.webgl.length, 0);
        };
        await fail();
        assert.equal(p.sentinel(), null);
        assert.deepEqual(p.events.at(-1), { mode: 'canvas', degraded: true, code: 'retrying' });
        for (const wait of [1, 5]) {
            await p.tick(wait * MINUTE);
            p.frame();
            await flush();
            p.frame();
            assert.equal(p.renderer.worldRendererMode, 'webgpu');
            assert.deepEqual(p.events.at(-1), { mode: 'webgpu', degraded: false, code: null });
            await flush();
            await fail();
        }
        assert.deepEqual(p.events.at(-1), { mode: 'canvas', degraded: true, code: 'stopped' });
    });
}

test('a forced WebGPU world falls back to WebGL2 without a raster probe', async t => {
    const p = await page(t, { search: '?renderer=webgpu' });
    await p.resolveBackend();
    p.mount();
    p.frame();
    await failAtRuntime(p);
    assert.equal(p.rasterProbe.mock.callCount(), 0);
});

for (const [label, options] of [
    ['?postfx=0', { search: '?postfx=0' }],
    ['?renderer=canvas', { search: '?renderer=canvas' }],
    ['?renderer=webgl', { search: '?renderer=webgl' }],
    ['Firefox', { userAgent: 'Firefox/140' }],
]) {
    test('the crash lock shows no badge on ' + label, async t => {
        const p = await page(t, options);
        await p.resolveBackend();
        p.mount();
        p.renderer._backendSessionNote = 'GPU process crashed twice';
        p.renderer._dropToCanvasWorld('not probed');
        assert.deepEqual(p.events.at(-1), { mode: 'canvas', degraded: false, code: null });
    });
}

// The page's canvas host over a renderer whose 2D context the GPU process took.
function crashHost(t, { session = {}, sessionStorage = memoryStorage(session) } = {}) {
    const localStorage = memoryStorage(READY);
    const canvas = Object.assign(new EventTarget(), {
        style: {}, getContext: () => ({}),
        parentElement: { clientWidth: 1280, clientHeight: 720, querySelector: () => null },
    });
    const calls = [];
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible', getElementById: () => canvas });
    const win = Object.assign(new EventTarget(), {
        devicePixelRatio: 1, localStorage, sessionStorage,
        location: { reload: () => calls.push(localStorage.getItem('cv-webgpu-ready') ? 'reload with marker' : 'reload') },
    });
    mockGlobal(t, 'document', doc);
    mockGlobal(t, 'window', win);
    mockGlobal(t, 'ResizeObserver', class { observe() {} disconnect() {} });
    const renderer = { ctx: { isContextLost: () => true } };
    for (const name of ['pauseBackendRecovery', 'handleContextLost', 'handleContextRestored', 'pauseForVisibility']) {
        renderer[name] = options => calls.push(options ? [name, options] : name);
    }
    const host = bindWorldCanvasHost({ getRenderer: () => renderer, isDestroyed: () => false });
    t.after(() => host.dispose());
    return { calls, doc, canvas, crash: () => canvas.dispatchEvent(new Event('contextlost')) };
}

test('a GPU crash during a direct boot drops the ready marker before the reload', t => {
    const h = crashHost(t, { session: { 'cv-webgpu-boot': 'direct' } });
    h.crash();
    assert.deepEqual(h.calls, ['reload']);
});

test('a GPU crash after the direct boot ended keeps the marker', t => {
    const h = crashHost(t);
    h.crash();
    assert.deepEqual(h.calls, ['reload with marker']);
    h.crash();
    assert.deepEqual(h.calls.slice(1), ['pauseBackendRecovery', 'handleContextLost'], 'a second crash recovers in place');
});

for (const method of ['getItem', 'setItem']) {
    test(`a GPU crash locks Canvas instead of reloading when session storage throws on ${method}`, t => {
        const h = crashHost(t, { sessionStorage: { ...memoryStorage(), [method]() { throw new Error('blocked'); } } });
        h.crash();
        h.canvas.dispatchEvent(new Event('contextrestored'));
        assert.deepEqual(h.calls, ['pauseBackendRecovery', 'handleContextLost', ['handleContextRestored', { canvasFallback: true }]]);
    });
}

test('hiding the tab pauses the background tries', t => {
    const h = crashHost(t);
    h.doc.visibilityState = 'hidden';
    h.doc.dispatchEvent(new Event('visibilitychange'));
    assert.deepEqual(h.calls, ['pauseBackendRecovery', 'pauseForVisibility']);
});
