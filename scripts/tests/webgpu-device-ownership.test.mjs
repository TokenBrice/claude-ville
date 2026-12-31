import test from 'node:test';
import assert from 'node:assert/strict';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { GpuWorldRendererWebGPU, prepareGpuWorldWebGPU } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';
import { RECORD_INSTANCE_BYTES, RECORD_OFFSETS } from '../../claudeville/src/presentation/character-mode/gpu/GpuRecordLayout.js';

function mockGlobal(t, name, value) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
}

function candidateDevice(t, devicePromise) {
    const requested = Promise.withResolvers();
    const device = {
        features: new Set(),
        destroy: t.mock.fn(),
        pushErrorScope() {},
        popErrorScope: async () => null,
        createBindGroupLayout: desc => desc,
        createPipelineLayout: desc => desc,
        createShaderModule: t.mock.fn(desc => desc),
        createRenderPipelineAsync: async desc => desc,
        createComputePipelineAsync: async () => ({ getBindGroupLayout() {} }),
        createBindGroup: desc => desc,
        createBuffer({ size }) {
            const mapped = new Uint32Array(size / 4);
            if (size === 16) mapped.set([
                RECORD_INSTANCE_BYTES / 4, RECORD_OFFSETS.loc3 / 4, RECORD_OFFSETS.loc4 / 4 + 1, RECORD_OFFSETS.loc5 / 4,
            ]);
            return { mapAsync: async () => {}, getMappedRange: () => mapped.buffer, unmap() {}, destroy() {} };
        },
        createCommandEncoder: () => ({
            beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }),
            copyBufferToBuffer() {}, finish() {},
        }),
        queue: { writeBuffer() {}, submit() {} },
    };
    const adapter = {
        requestDevice() {
            requested.resolve();
            return devicePromise || device;
        },
    };
    mockGlobal(t, 'navigator', { gpu: { requestAdapter: async () => adapter, getPreferredCanvasFormat: () => 'bgra8unorm' } });
    mockGlobal(t, 'GPUShaderStage', { VERTEX: 1, FRAGMENT: 2 });
    mockGlobal(t, 'GPUColorWrite', { ALL: 15 });
    mockGlobal(t, 'GPUTextureUsage', { RENDER_ATTACHMENT: 1, COPY_SRC: 2 });
    mockGlobal(t, 'GPUBufferUsage', { STORAGE: 1, COPY_DST: 2, COPY_SRC: 4, MAP_READ: 8 });
    mockGlobal(t, 'GPUMapMode', { READ: 1 });
    return { device, requested: requested.promise };
}

test('constructor destroys a device received after disposal without compiling pipelines', async t => {
    const pending = Promise.withResolvers();
    const { device, requested } = candidateDevice(t, pending.promise);
    const renderer = new GpuWorldRendererWebGPU({ getContext: () => ({}) });
    await requested;
    renderer.dispose();
    pending.resolve(device);
    assert.equal(await renderer.ready, false);
    assert.equal(device.destroy.mock.callCount(), 1);
    assert.equal(device.createShaderModule.mock.callCount(), 0);
});

test('a device lost while its pipelines compile fails the start with that cause', async t => {
    const { device } = candidateDevice(t);
    const lost = Promise.withResolvers();
    device.lost = lost.promise;
    const compiling = Promise.withResolvers();
    device.createRenderPipelineAsync = () => {
        compiling.resolve();
        return new Promise(() => {});
    };
    const preparing = prepareGpuWorldWebGPU();
    await compiling.promise;
    lost.resolve({ reason: 'unknown', message: 'GPU process gone' });
    const prepared = await preparing;
    assert.equal(prepared.available, false);
    assert.equal(prepared.device, null);
    assert.equal(prepared.reason, 'pipelines: device lost: GPU process gone');
    assert.equal(device.destroy.mock.callCount(), 1);
});

test('a rejected popErrorScope never hides the compile error, and names itself alone', async t => {
    const { device } = candidateDevice(t);
    device.popErrorScope = async () => { throw new Error('Instance dropped'); };
    assert.equal((await prepareGpuWorldWebGPU()).reason, 'pipelines: popErrorScope: Instance dropped');
    device.createRenderPipelineAsync = async () => { throw new Error('bad entry point'); };
    assert.equal((await prepareGpuWorldWebGPU()).reason, 'pipelines: bad entry point');
});

for (const reason of ['disposed', 'superseded']) {
    test(`rebuild destroys a candidate when ${reason} during compilation`, async t => {
        const { device } = candidateDevice(t);
        const compilation = Promise.withResolvers();
        const compiling = Promise.withResolvers();
        t.mock.method(device, 'createShaderModule', desc => ({
            ...desc,
            getCompilationInfo() {
                compiling.resolve();
                return compilation.promise;
            },
        }));
        const renderer = new GpuWorldRendererWebGPU(null);
        renderer.context = {};
        const rebuild = renderer._rebuildDevice();
        await compiling.promise;
        const replacement = { destroy: t.mock.fn() };
        if (reason === 'disposed') renderer.dispose();
        else renderer.device = replacement;
        compilation.resolve({ messages: [] });
        assert.equal(await rebuild, false);
        assert.equal(renderer.deviceRebuildError, null);
        assert.equal(device.destroy.mock.callCount(), 1);
        assert.equal(replacement.destroy.mock.callCount(), 0);
    });
}

for (const stage of ['constructor', 'rebuild']) {
    test(`${stage} destroys a candidate exactly once when canvas setup fails`, async t => {
        const { device } = candidateDevice(t);
        t.mock.method(console, 'warn', () => {});
        const context = { configure() { throw new Error('configure failed'); } };
        const renderer = new GpuWorldRendererWebGPU(stage === 'constructor' ? { getContext: () => context } : null);
        if (stage === 'rebuild') renderer.context = context;
        assert.equal(await (stage === 'rebuild' ? renderer._rebuildDevice() : renderer.ready), false);
        assert.equal(stage === 'rebuild' ? renderer.deviceRebuildError : renderer.initError, 'configure failed');
        renderer.dispose();
        assert.equal(device.destroy.mock.callCount(), 1);
        assert.equal(renderer.device, null);
    });
}

test('show destroys a prepared device when the WebGPU factory returns null', t => {
    mockGlobal(t, 'window', { location: { search: '?renderer=webgpu' } });
    t.mock.method(console, 'warn', () => {});
    const device = { destroy: t.mock.fn() };
    const replacementRequested = new Error('replace canvas for fallback');
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        _resolvedBackend: { available: true, device, create: () => null },
        overlayCtx: {},
        _resizeAuxiliaryBackingStores() {},
        _replaceFxCanvas() { throw replacementRequested; },
    });
    const canvas = { parentElement: { querySelector: () => ({ cloneNode: () => ({}) }) }, getContext: () => ({}) };
    assert.throws(() => renderer.show(canvas), error => error === replacementRequested);
    renderer.releaseResolvedBackend();
    assert.equal(device.destroy.mock.callCount(), 1);
});

test('releasing a forced backend during device acquisition destroys the late device', async t => {
    const pending = Promise.withResolvers();
    const { device, requested } = candidateDevice(t, pending.promise);
    const renderer = Object.create(IsometricRenderer.prototype);
    const resolving = renderer.resolveBackend('?renderer=webgpu');
    await requested;
    renderer._disposed = true;
    renderer.releaseResolvedBackend();
    pending.resolve(device);
    assert.equal(await resolving, null);
    await Promise.resolve();
    assert.equal(device.destroy.mock.callCount(), 1);
    assert.equal(renderer._resolvedBackend, null);
});

for (const exit of ['null', 'inactive', 'cancelled']) {
    test(`deferred WebGPU switch destroys a ${exit} candidate exactly once`, async t => {
        const device = { destroy: t.mock.fn() };
        const create = t.mock.fn(() => exit === 'inactive' ? { dispose: () => device.destroy() } : null);
        const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
            running: true, worldRendererMode: 'webgl', fxCanvas: { cloneNode: () => ({}) },
            _noteWorldBackend() {},
        });
        const pending = Promise.withResolvers();
        const switching = renderer._queueWebGpuSwitch({ promise: pending.promise });
        if (exit === 'cancelled') renderer.releaseResolvedBackend();
        pending.resolve({ available: true, device, create });
        await switching;
        assert.equal(device.destroy.mock.callCount(), 1);
        assert.equal(create.mock.callCount(), exit === 'cancelled' ? 0 : 1);
    });
}

test('a queued device-loss recovery cannot replace a newer device', t => {
    const renderer = new GpuWorldRendererWebGPU(null);
    renderer.device = {};
    let fired;
    t.mock.method(globalThis, 'setTimeout', fn => { fired = fn; });
    const rebuild = t.mock.method(renderer, '_rebuildDevice', async () => true);
    renderer._onDeviceLost(renderer.device, { reason: 'unknown' });
    renderer.device = {};
    fired();
    assert.equal(rebuild.mock.callCount(), 0);
});

test('cancelled boot releases unclaimed WebGPU prewarm after device acquisition', async t => {
    const pending = Promise.withResolvers();
    const { device, requested } = candidateDevice(t, pending.promise);
    IsometricRenderer.prewarmBackend('?renderer=webgpu');
    await requested;
    IsometricRenderer.releasePrewarmedBackend();
    pending.resolve(device);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(device.destroy.mock.callCount(), 1);
});

test('a cancelled unmounted World owns no harbor timer and releases its subscriptions', () => {
    const renderer = new IsometricRenderer({ agents: new Map(), buildings: new Map() });
    assert.equal(renderer._harborSemanticsTimer, null);
    assert.ok(renderer.villageDirector);
    renderer.hide();
    assert.equal(renderer.villageDirector, null);
    assert.equal(renderer._disposed, true);
});
