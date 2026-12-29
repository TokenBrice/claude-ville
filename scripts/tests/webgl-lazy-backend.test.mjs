import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { setImmediate as nextTask } from 'node:timers/promises';
import { worldLifecycle } from '../../claudeville/src/presentation/character-mode/WorldLifecycle.js';

// Give each controller its own module cache and control the actual dynamic
// imports, including top-level await, without adding production test hooks.
function resolve(specifier, context, next) {
    if (context.parentURL?.includes('/WorldBackendController.js?lazy=')) {
        const key = new URL(context.parentURL).search;
        let source;
        if (specifier === './gpu/GpuWorldRenderer.js') {
            source = 'export const createGpuWorldRenderer = await globalThis.lazyBackend.load()';
        } else if (specifier === './gpu/GpuWorldRendererWebGPU.js') {
            source = 'export const { prepareGpuWorldWebGPU, createGpuWorldRendererWebGPU } = globalThis.lazyBackend';
        }
        if (source) return { url: 'data:text/javascript,' + encodeURIComponent(source) + '#' + key, shortCircuit: true };
    }
    return next(specifier, context);
}
if (Module.registerHooks) Module.registerHooks({ resolve });
else Module.register('data:text/javascript,' + encodeURIComponent('export ' + resolve.toString())); // Node 22.13

function mockGlobal(t, name, value) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
}

let sequence = 0;
async function fixture(t, search = '?renderer=webgl') {
    const { worldBackendController: controller } = await import(
        '../../claudeville/src/presentation/character-mode/WorldBackendController.js?lazy=' + ++sequence
    );
    const started = Promise.withResolvers();
    const webgl = Promise.withResolvers();
    const webgpu = Promise.withResolvers();
    const candidate = { isActive: () => true, dispose: t.mock.fn() };
    const create = t.mock.fn(() => candidate);
    const device = { destroy: t.mock.fn() };
    const gpu = { backend: 'webgpu', isActive: () => true, dispose: () => device.destroy() };
    const load = t.mock.fn(() => {
        started.resolve();
        return webgl.promise;
    });
    mockGlobal(t, 'lazyBackend', {
        load, prepareGpuWorldWebGPU: () => webgpu.promise, createGpuWorldRendererWebGPU: () => gpu,
    });
    mockGlobal(t, 'navigator', { userAgent: 'Chrome/134', gpu: {} });
    mockGlobal(t, 'localStorage', null);
    mockGlobal(t, 'document', {
        createElement: () => ({ getContext: () => ({ getParameter: () => 'hardware', getExtension: () => null }) }),
    });
    mockGlobal(t, 'window', { location: { search } });
    t.mock.method(console, 'warn', () => {});
    const fxCanvas = { style: {}, cloneNode: () => ({}) };
    const canvas = { getContext: () => ({}), parentElement: { querySelector: () => fxCanvas } };
    const renderer = Object.assign(Object.create(controller), {
        running: true, _worldModeActive: true, _worldResourceGeneration: 0,
        _worldResourcesSuspended: false, _worldSwap: null, fxCanvas, overlayCtx: {},
        agentSprites: new Map(), _atmosphereEffectSpriteCache: new Map(), _staticPropDrawables: [],
        _resizeAuxiliaryBackingStores() {}, _applyDisplayColor() {}, _noteWorldBackend() {},
        _cancelFrameFailureRecovery() {}, releaseVolatileCaches() {},
        _suspendWorldModeResources: worldLifecycle._suspendWorldModeResources,
        _invalidateIdleFrame: t.mock.fn(), _startLoop: t.mock.fn(), _reportFrameFailure: t.mock.fn(),
    });
    return {
        renderer, candidate, create, device, gpu, load, started: started.promise, webgl, webgpu,
        resolveBackend: () => renderer.resolveBackend(controller, search),
        mount: () => renderer.initializeWorldBackend(canvas),
    };
}

for (const outcome of ['rejected', 'stalled']) {
    test('forced WebGL2 mounts Canvas when its import is ' + outcome, async t => {
        const f = await fixture(t);
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const resolving = f.resolveBackend();
        await f.started;
        if (outcome === 'rejected') f.webgl.reject(new Error('offline'));
        else t.mock.timers.tick(5000);
        assert.equal(await resolving, null);
        f.mount();
        assert.equal(f.renderer.worldRendererMode, 'canvas');
        assert.equal(f.renderer.gpuWorld, null);
        await nextTask();
    });

    test('Chromium keeps ready WebGPU when the WebGL2 import is ' + outcome, async t => {
        const f = await fixture(t, '');
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const resolving = f.resolveBackend();
        await f.started;
        f.webgpu.resolve({ available: true, device: f.device });
        await f.renderer._pendingWebGpu.promise;
        if (outcome === 'rejected') f.webgl.reject(new Error('offline'));
        assert.equal((await resolving).available, true, 'ready WebGPU bypasses the timeout');
        f.mount();
        assert.equal(f.renderer.gpuWorld, f.gpu);
        assert.equal(f.device.destroy.mock.callCount(), 0);
    });

    test('Chromium keeps pending WebGPU when the WebGL2 import is ' + outcome, async t => {
        const f = await fixture(t, '');
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const resolving = f.resolveBackend();
        await f.started;
        if (outcome === 'rejected') f.webgl.reject(new Error('offline'));
        else t.mock.timers.tick(5000);
        assert.equal((await resolving).pending, true);
        f.mount();
        assert.equal(f.renderer.worldRendererMode, 'canvas');
        const entry = f.renderer._pendingWebGpu;
        f.webgpu.resolve({ available: true, device: f.device });
        await entry.promise;
        assert.equal(f.renderer._worldSwap.gpuWorld, f.gpu);
        assert.equal(f.device.destroy.mock.callCount(), 0);
    });
}

for (const when of ['before import completes', 'after construction']) {
    test('Dashboard cancels the deferred WebGL2 mount ' + when, async t => {
        const f = await fixture(t);
        f.mount();
        await f.started;
        if (when === 'before import completes') f.renderer._suspendWorldModeResources();
        f.webgl.resolve(f.create);
        await nextTask();
        if (when === 'after construction') {
            assert.equal(f.renderer._worldSwap.gpuWorld, f.candidate);
            f.renderer._suspendWorldModeResources();
        }
        assert.equal(f.renderer._worldSwap, null);
        assert.equal(f.create.mock.callCount(), Number(when === 'after construction'));
        assert.equal(f.candidate.dispose.mock.callCount(), f.create.mock.callCount());
        f.renderer.disposeWorldBackend();
        assert.equal(f.candidate.dispose.mock.callCount(), f.create.mock.callCount());
    });
}

test('a ready WebGPU switch disposes the queued WebGL2 candidate before replacing it', async t => {
    const f = await fixture(t);
    f.mount();
    await f.started;
    f.webgl.resolve(f.create);
    await nextTask();
    assert.equal(f.renderer._worldSwap.gpuWorld, f.candidate);
    await f.renderer._queueWebGpuSwitch({ promise: Promise.resolve({ available: true, create: () => f.gpu }) });
    assert.equal(f.candidate.dispose.mock.callCount(), 1);
    assert.equal(f.renderer._worldSwap.gpuWorld, f.gpu);
    f.renderer.disposeWorldBackend();
    assert.equal(f.device.destroy.mock.callCount(), 1);
    assert.equal(f.renderer._worldSwap, null);
});

for (const change of ['generation', 'canvas', 'Dashboard', 'context loss', 'stopped', 'inactive', 'disposed']) {
    test('deferred GPU constructors reject a stale World after ' + change, async t => {
        const f = await fixture(t);
        const r = f.renderer;
        f.mount();
        await f.started;
        const switching = r._queueWebGpuSwitch({ promise: f.webgpu.promise });
        if (change === 'generation') r._worldResourceGeneration++;
        if (change === 'canvas') r.fxCanvas = { cloneNode: () => ({}) };
        if (change === 'Dashboard') r._suspendWorldModeResources();
        if (change === 'context loss') r._contextLost = true;
        if (change === 'stopped') r.running = false;
        if (change === 'inactive') r._worldModeActive = false;
        if (change === 'disposed') r._disposed = true;
        f.webgl.resolve(f.create);
        f.webgpu.resolve({ available: true, device: f.device, create: f.create });
        await switching;
        await nextTask();
        assert.equal(f.create.mock.callCount(), 0);
        assert.equal(f.device.destroy.mock.callCount(), 1);
        assert.equal(r._worldSwap, null);
    });
}

test('only a presented WebGPU frame schedules one idle fallback import', async t => {
    const f = await fixture(t);
    const idle = t.mock.fn();
    mockGlobal(t, 'requestIdleCallback', idle);
    const r = Object.assign(f.renderer, { worldRendererMode: 'webgpu', gpuWorld: f.gpu, _render: () => true });
    r._renderWithFallback();
    f.gpu.frames = 1;
    f.gpu.lastFrameHeld = true;
    r._renderWithFallback();
    assert.equal(idle.mock.callCount(), 0);
    f.gpu.lastFrameHeld = false;
    r._renderWithFallback();
    r._renderWithFallback();
    assert.equal(idle.mock.callCount(), 1);
    assert.equal(f.load.mock.callCount(), 0);
    const preload = idle.mock.calls[0].arguments[0]();
    await f.started;
    f.webgl.resolve(f.create);
    await preload;
    assert.equal(f.create.mock.callCount(), 0);
    f.gpu.failure = { summary: 'device lost' };
    r._fallBackFromWebGpu({ inFrame: true });
    assert.equal(r._worldSwap.gpuWorld, f.candidate, 'warm fallback is synchronous');
});

for (const outcome of ['loaded', 'rejected', 'cancelled']) {
    test('WebGPU fallback module load is ' + outcome, async t => {
        const f = await fixture(t);
        const failed = { failure: { summary: 'device lost' }, dispose: t.mock.fn() };
        const r = Object.assign(f.renderer, { worldRendererMode: 'webgpu', gpuWorld: failed });
        t.mock.timers.enable({ apis: ['setTimeout'] });
        r._fallBackFromWebGpu({ inFrame: true });
        await f.started;
        assert.equal(r._fallbackPrep.stage, 'load');
        if (outcome === 'cancelled') {
            r._suspendWorldModeResources();
            assert.equal(r._fallbackPrep, null);
        }
        if (outcome === 'rejected') f.webgl.reject(new Error('offline'));
        else f.webgl.resolve(f.create);
        await nextTask();
        if (outcome === 'loaded') {
            assert.equal(r._fallbackPrep.stage, 'bake');
            r._stepFallbackPrep({ now: true });
            assert.equal(r._worldSwap.gpuWorld, f.candidate);
        } else {
            assert.equal(f.create.mock.callCount(), 0);
            assert.equal(r._worldSwap, null);
        }
        assert.equal(r._fallbackPrep, null);
        assert.equal(r.worldRendererMode, outcome === 'rejected' ? 'canvas' : 'webgpu');
        assert.equal(failed.dispose.mock.callCount(), Number(outcome === 'rejected'));
        assert.equal(r._startLoop.mock.callCount(), Number(outcome === 'rejected'));
    });
}
