import test from 'node:test';
import assert from 'node:assert/strict';
import { Camera } from '../../claudeville/src/presentation/character-mode/Camera.js';
import { GpuFrameReuse } from '../../claudeville/src/presentation/character-mode/gpu/GpuFrameReuse.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { GpuWorldRenderer } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';
import { GpuWorldRendererWebGPU } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';
import { createGpuRainField } from '../../claudeville/src/presentation/character-mode/WeatherRenderer.js';

// A WebGPU world that failed while the World was away (a device lost during a
// Dashboard visit) hands over to WebGL2 on the return's armed first frame, so
// the reveal shows the WebGL2 frame, never a Canvas-world frame of the failed
// world. A forward WebGL2→WebGPU switch still waits for the reveal.
function world(backend, { active = true } = {}) {
    return {
        backend,
        width: 2560,
        height: 1440,
        resized: null,
        isActive: () => active,
        resize(width, height) { this.resized = [width, height]; },
        qualityLadder: null,
    };
}

function host({ firstFrameReason, swap }) {
    const renderer = Object.create(IsometricRenderer.prototype);
    renderer._applyDisplayColor = () => {};
    renderer._firstFrameReason = firstFrameReason;
    renderer._worldSwap = swap;
    return renderer;
}

for (const reason of ['return', 'boot']) {
    test(`a WebGL2 fallback swap runs on an armed '${reason}' first frame`, () => {
        const failed = world('webgpu', { active: false });
        const next = world(undefined);
        const renderer = host({ firstFrameReason: reason, swap: { gpuWorld: next, canvas: {}, previous: null, fallback: 'failed in frame: device: destroyed' } });
        renderer.gpuWorld = failed;
        renderer.worldRendererMode = 'webgpu';
        const swap = renderer._beginWorldSwap();
        assert.ok(swap);
        assert.equal(renderer.gpuWorld, next);
        assert.equal(renderer.worldRendererMode, 'webgl');
        assert.equal(swap.previous, failed);
        assert.deepEqual(next.resized, [2560, 1440]);
    });
}

test('a forward WebGPU switch waits for the armed first frame', () => {
    const webgl = world(undefined);
    const next = world('webgpu');
    const renderer = host({ firstFrameReason: 'return', swap: { gpuWorld: next, canvas: {}, previous: null } });
    renderer.gpuWorld = webgl;
    renderer.worldRendererMode = 'webgl';
    assert.equal(renderer._beginWorldSwap(), null);
    assert.equal(renderer.gpuWorld, webgl);
    renderer._firstFrameReason = null;
    assert.ok(renderer._beginWorldSwap());
    assert.equal(renderer.gpuWorld, next);
});

for (const [from, to] of [['webgl', 'webgpu'], ['webgpu', 'webgl']]) {
    test(`falling rain keeps its three phases when swapping from ${from} to ${to}`, () => {
        const prototype = { webgl: GpuWorldRenderer.prototype, webgpu: GpuWorldRendererWebGPU.prototype };
        const previous = Object.assign(world(from), { _rain: createGpuRainField(), _rainBuffer: {} });
        const next = Object.assign(world(to), { _rain: createGpuRainField(), _rainBuffer: {} });
        const fallback = to === 'webgl' ? 'device lost' : null;
        const renderer = host({ swap: { gpuWorld: next, canvas: {}, fallback } });
        renderer.gpuWorld = previous;
        renderer.worldRendererMode = from;
        const camera = { zoom: 2, screenToWorld: (x, y) => ({ x: x / 2, y: y / 2 }) };
        const feed = {
            rainViewport: { width: 2508, height: 1398 },
            atmosphere: {
                weather: { type: 'rain', intensity: 0.85, windX: 0.9, seed: 111 },
                clock: { localDate: '2026-07-15' },
                motion: { particleEnabled: true },
            },
        };
        for (let elapsed = 0; elapsed <= 60_000; elapsed += 40) {
            feed.timeMs = 1_200_000 + elapsed;
            feed.atmosphere.weather.precipitation = 0.60 + 0.28 * elapsed / 60_000;
            prototype[from]._prepareRain.call(previous, feed, camera, 0);
        }
        if (fallback) previous.isActive = () => false;
        assert.ok(renderer._beginWorldSwap());
        prototype[to]._prepareRain.call(next, feed, camera, 0);
        assert.ok(next.rainInstances > 0);
        assert.equal(next.rainInstances, previous.rainInstances);
        assert.deepEqual(next._rain.uniforms.slice(8, 11), previous._rain.uniforms.slice(8, 11));
    });
}

test('an inactive WebGL2 world cannot block a ready WebGPU swap or reset sea history', () => {
    const next = world('webgpu');
    const failed = world('webgl', { active: false });
    failed._seaState = { shift: 91, state: 2, tick: 34 };
    next._seaState = {};
    const renderer = host({ firstFrameReason: 'boot', swap: { gpuWorld: next, canvas: {} } });
    renderer.gpuWorld = failed;
    renderer.worldRendererMode = 'canvas';
    const swap = renderer._beginWorldSwap();
    assert.equal(renderer.gpuWorld, next);
    assert.equal(next._seaState, failed._seaState);
    renderer._endWorldSwap(swap);
    assert.equal(renderer.worldRendererMode, 'canvas', 'a failed swap restores its original mode');
});

for (const stage of ['pending', 'queued']) {
    test('crash recovery locks Canvas and releases a ' + stage + ' WebGPU promotion', async t => {
        const renderer = Object.assign(host({}), {
            fxCanvas: { cloneNode: () => ({}) }, running: true, worldRendererMode: 'canvas', gpuWorld: null,
            worldBackendNotes: { webgpu: 'compiling' },
            _resumeFrameFailures() {}, _invalidateIdleFrame() {}, _setPostFxCanvasVisible() {},
        });
        const device = { destroy: t.mock.fn() };
        const dispose = t.mock.fn(() => device.destroy());
        const create = t.mock.fn(() => ({ ...world('webgpu'), dispose }));
        const pending = Promise.withResolvers();
        const switching = renderer._queueWebGpuSwitch({ promise: pending.promise });
        if (stage === 'queued') {
            pending.resolve({ available: true, create, device });
            await switching;
            assert.ok(renderer._worldSwap);
        }
        await renderer.handleContextRestored({ canvasFallback: true });
        assert.match(renderer.worldBackendNotes.session, /Canvas world/);
        assert.equal(renderer.worldBackendNotes.webgpu, 'compiling');
        assert.equal(renderer._pendingWebGpu, null);
        assert.equal(renderer._worldSwap, null);
        if (stage === 'pending') {
            pending.resolve({ available: true, create, device });
            await switching;
        }
        assert.equal(renderer._beginWorldSwap(), null);
        assert.equal(renderer.worldRendererMode, 'canvas');
        assert.equal(create.mock.callCount(), stage === 'queued' ? 1 : 0);
        assert.equal(dispose.mock.callCount(), stage === 'queued' ? 1 : 0);
        assert.equal(device.destroy.mock.callCount(), 1);
    });
}

test('a pending WebGPU compile can replace Canvas after WebGL2 returns no world', async t => {
    const next = world('webgpu');
    const fxCanvas = { width: 1280, height: 720, cloneNode: () => ({}) };
    const sprite = { setGpuWorldEnabled: t.mock.fn() };
    const postFx = { dispose: t.mock.fn() };
    const renderer = Object.assign(host({ firstFrameReason: 'boot' }), {
        fxCanvas, postFx, agentSprites: new Map([['a', sprite]]),
        worldRendererMode: 'canvas', gpuWorld: null, running: true,
        _invalidateIdleFrame() {}, _noteWorldBackend() {}, _replaceFxCanvas() {}, _setPostFxCanvasVisible() {},
    });
    await renderer._queueWebGpuSwitch({ promise: Promise.resolve({ available: true, create: () => next }) });
    const swap = renderer._beginWorldSwap();
    assert.ok(swap);
    assert.deepEqual(next.resized, [1280, 720]);
    assert.equal(sprite.setGpuWorldEnabled.mock.calls[0].arguments[0], true);
    assert.equal(postFx.dispose.mock.callCount(), 0);
    next.frames = 1;
    renderer._endWorldSwap(swap);
    assert.equal(renderer.worldRendererMode, 'webgpu');
    assert.equal(postFx.dispose.mock.callCount(), 1);
    assert.equal(renderer.postFx, null);
});

for (const fallback of [false, true]) {
    test('failed candidate resize releases once and ' + (fallback ? 'recovers to Canvas' : 'retains WebGL'), t => {
        const previous = world(fallback ? 'webgpu' : 'webgl', { active: !fallback });
        const next = world(fallback ? 'webgl' : 'webgpu');
        const renderer = host({ swap: { gpuWorld: next, fallback } });
        renderer.gpuWorld = previous;
        renderer.worldRendererMode = previous.backend;
        renderer._noteWorldBackend = () => {};
        next.dispose = t.mock.fn();
        previous.dispose = t.mock.fn();
        next.resize = () => { throw new Error('incomplete FBO'); };
        assert.equal(renderer._beginWorldSwap(), null);
        assert.equal(next.dispose.mock.callCount(), 1);
        assert.equal(previous.dispose.mock.callCount(), Number(fallback));
        assert.equal(renderer._worldSwap, null);
        assert.equal(renderer.gpuWorld, fallback ? null : previous);
        assert.equal(renderer.worldRendererMode, fallback ? 'canvas' : 'webgl');
    });
}

function fxHost(backend = 'webgpu') {
    const canvas = { width: 2466, height: 1352, _claudeVilleCssWidth: 2466, _claudeVilleCssHeight: 1352, _claudeVilleDpr: 1 };
    const fxCanvas = {
        ...canvas, style: {}, replaceWith() {},
        cloneNode() { return { width: this.width, height: this.height, style: { ...this.style } }; },
    };
    const sizes = [];
    const gpuWorld = {
        ...world(backend), canvas: fxCanvas, width: canvas.width, height: canvas.height,
        resize(width, height) {
            this._canvasGeneration = (this._canvasGeneration || 0) + 1;
            this.width = this.canvas.width = width;
            this.height = this.canvas.height = height;
            sizes.push([width, height]);
        },
    };
    return Object.assign(host({}), {
        canvas, fxCanvas, gpuWorld, sizes, worldRendererMode: backend, running: true,
        camera: { x: -2.5, y: 1.5, zoom: 2, renderOffsetGpuX: -5, renderOffsetGpuY: 3, motionState: () => ({ settled: true }) },
        _invalidateIdleFrame() {}, _noteWorldBackend() {},
    });
}

for (const backend of ['webgl', 'webgpu']) {
    test(backend + ' waits for a stable pose, resizes once and restores native on motion', () => {
        const r = fxHost(backend);
        const gpu = r.gpuWorld;
        gpu.lastFrameReused = true;
        assert.equal(r._syncFxView(false, false, 0), false);
        r.camera.x += 0.01;
        assert.equal(r._syncFxView(false, false, 100), false);
        assert.equal(r._syncFxView(false, false, 249), false);
        Object.assign(r, {
            motionScale: 0, _cameraIdleStable: () => true,
            _hasTimedIdleTransition: () => false, _pendingIdleResourceWork: () => false,
        });
        assert.equal(r._canSkipIdleFrame(), false);
        assert.equal(r._syncFxView(false, false, 250), true);
        assert.equal(gpu.lastFrameReused, false);
        gpu.lastFrameReused = true;
        assert.equal(r._canSkipIdleFrame(), true);
        assert.equal(r._syncFxView(false, false, 300), false);
        assert.deepEqual(r.sizes, [[1234, 677]]);
        assert.deepEqual(r.fxCanvas.style, { left: '-1px', top: '-1px', width: '2468px', height: '1354px' });
        assert.equal(r.canvas.width, 2466);
        assert.equal(r._syncFxView(true, false, 301), true);
        assert.equal(gpu.fxView, null);
        assert.equal(r.fxCanvas.style.left, '');
        assert.equal(r.fxCanvas.style.width, '2466px');
        assert.deepEqual(r.sizes, [[1234, 677], [2466, 1352]]);
    });
}

test('auto-camera drift after 45 seconds changes the FX grid without resizing or restarting dwell', () => {
    for (const backend of ['webgl', 'webgpu']) for (const zoom of [2, 3]) {
        const r = fxHost(backend);
        const camera = r.camera = Object.assign(Object.create(Camera.prototype), {
            canvas: r.canvas, x: 0, y: 0, zoom, _autoMode: true, _lastInputAt: 0,
            tierZoom: tier => tier, _clampToBounds() {},
        });
        const reuse = r.gpuWorld._frameReuse = new GpuFrameReuse();
        const tick = now => r._syncFxView(camera.latchGpuFrame(), false, now);
        tick(0);
        assert.equal(tick(150), true);
        const pads = new Set();
        for (let now = 45000; now < 49000; now += 125) {
            const before = r.gpuWorld.fxView;
            reuse.begin().commit();
            camera._updateIdleDrift(125, now);
            assert.ok(camera._idleDrift);
            assert.equal(camera.motionState().settled, false);
            const changed = tick(now);
            const view = r.gpuWorld.fxView;
            assert.equal(view.divisor, zoom);
            assert.equal(r._fxPose.x, camera.x);
            assert.equal(r._fxPose.y, camera.y);
            assert.equal(r._fxPose.since, 0);
            const moved = before.padX !== view.padX || before.padY !== view.padY;
            assert.equal(changed, moved && 'submit', 'the same backing needs a new frame, not an exact one');
            assert.equal(reuse.begin().unchanged(), !changed);
            assert.equal(r.fxCanvas.style.left, `${-view.padX}px`);
            assert.equal(r.fxCanvas.style.top, `${-view.padY}px`);
            pads.add(view.padX);
        }
        assert.equal(pads.size, zoom);
        assert.equal(r.sizes.length, 1);
        r._resetFxView(r.canvas.width, r.canvas.height);
        tick(49000);
        camera._updateIdleDrift(200, 49200);
        assert.equal(tick(49200), true, 'can finish a new dwell during drift');
    }
});

test('mobile and strip shells always keep native FX backing', t => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
    t.after(() => original ? Object.defineProperty(globalThis, 'document', original) : delete globalThis.document);
    for (const cvProfile of ['mobile', 'strip']) {
        Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: { dataset: { cvProfile } } } });
        const r = fxHost();
        r._syncFxView(false, false, 0);
        assert.equal(r._syncFxView(false, false, 1000), false);
        assert.equal(r._fxPose, null);
        assert.deepEqual(r.sizes, []);
    }
});

test('disposing a scaled backend clears both FX offsets and restores native CSS size', () => {
    const r = fxHost();
    r._syncFxView(false, false, 0);
    r._syncFxView(false, false, 150);
    assert.equal(r.fxCanvas.style.top, '-1px');
    r.disposeWorldBackend();
    assert.equal(r._fxPose, null);
    const { left, top, width, height } = r.fxCanvas.style;
    assert.deepEqual([left, top, width, height], ['', '', '2466px', '1352px']);
});

test('FX dwell resets on touch, fractional zoom, motion, display roles, recovery and postcards', () => {
    for (const interrupt of [
        r => { r.camera._touchGesture = {}; }, r => { r.camera.zoom = 2.1; },
        r => { r.camera.motionState = () => ({ settled: false }); }, r => { r.gpuWorld._display = {}; },
        r => { r.gpuWorld._p3 = true; }, r => { r._webGpuRecovery = { entry: {} }; },
        r => { r.camera._idleDrift = {}; r.camera._gpuLatch = { subPixel: true }; },
        r => { r.camera.gpuLatchHeld = true; }, r => { r._postcard = true; },
    ]) {
        const r = fxHost();
        r._syncFxView(false, false, 0);
        assert.equal(r._syncFxView(false, false, 150), true);
        interrupt(r);
        assert.equal(r._syncFxView(false, r._postcard, 151), true);
        assert.equal(r.gpuWorld.fxView, null);
        assert.equal(r._fxPose, null);
    }
});

test('?fxScale=native disables automatic scaling at mount', t => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { search: '?renderer=canvas&postfx=0&fxScale=native' } } });
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, 'window', previous);
        else delete globalThis.window;
    });
    const r = fxHost();
    const gpuWorld = r.gpuWorld;
    r.canvas.getContext = () => ({});
    r.overlayCtx = {};
    r._resizeAuxiliaryBackingStores = () => {};
    r.agentSprites = new Map();
    r.initializeWorldBackend(r.canvas);
    r.gpuWorld = gpuWorld;
    r.worldRendererMode = 'webgpu';
    r._syncFxView(false, false, 0);
    assert.equal(r._syncFxView(false, false, 1000), false);
    assert.deepEqual(r.sizes, []);
    r.postFxFeed?.dispose?.();
});

test('promoting a scaled WebGL view allocates and mounts a native WebGPU candidate', async () => {
    const r = fxHost('webgl');
    r._syncFxView(false, false, 0);
    r._syncFxView(false, false, 150);
    let clone;
    const next = world('webgpu');
    await r._queueWebGpuSwitch({ promise: Promise.resolve({
        available: true, create({ canvas }) { clone = canvas; return next; },
    }) });
    assert.deepEqual([clone.width, clone.height, clone.style.left, clone.style.width], [2466, 1352, '', '2466px']);
    const swap = r._beginWorldSwap();
    assert.deepEqual(next.resized, [2466, 1352]);
    assert.equal(r._syncFxView(false, false, 350), false);
    assert.equal(r.fxCanvas.width, 1234);
    next.frames = 1;
    swap.previous.isActive = () => false;
    r._endWorldSwap(swap);
    assert.equal(r.fxCanvas, clone);
    assert.equal(clone._claudeVilleCssWidth, 2466);
    assert.equal(clone.style.top, '');
    assert.equal(next.fxView, null);
});

test('FX allocation errors enter WebGPU fallback and restore native CSS when WebGL is unavailable', t => {
    t.mock.method(console, 'warn', () => {});
    const r = fxHost();
    r.gpuWorld.resize = () => { throw new Error('allocation failed'); };
    r.gpuWorld._fail = GpuWorldRendererWebGPU.prototype._fail;
    r._worldModeActive = true;
    r._backendSelection = { webglNote: 'none' };
    r._scheduleWebGpuReprobe = () => {};
    r._syncFxView(false, false, 0);
    assert.equal(r._syncFxView(false, false, 150), true);
    assert.equal(r.gpuWorld.failure.summary, 'resize: allocation failed');
    assert.equal(r.gpuWorld.contextHealthy, false);
    r._fallBackFromWebGpu({ inFrame: true });
    assert.equal(r.worldRendererMode, 'canvas');
    assert.equal(r.gpuWorld, null);
    assert.deepEqual([r.fxCanvas.style.left, r.fxCanvas.style.top], ['', '']);
});

test('a rebuilt backing redraws at native size and requires a new dwell', () => {
    const r = fxHost();
    r._syncFxView(false, false, 0);
    r._syncFxView(false, false, 150);
    r.gpuWorld._canvasGeneration++;
    assert.equal(r._syncFxView(false, false, 2000), true);
    assert.equal(r.gpuWorld.fxView, null);
    assert.equal(r._syncFxView(false, false, 2149), false);
    assert.equal(r._syncFxView(false, false, 2150), true);
    assert.deepEqual(r.sizes, [[1234, 677], [2466, 1352], [1234, 677]]);
});
