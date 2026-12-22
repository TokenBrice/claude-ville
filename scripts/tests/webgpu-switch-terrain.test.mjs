import test from 'node:test';
import assert from 'node:assert/strict';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { terrainSubstrateRevision } from '../../claudeville/src/presentation/character-mode/CoastBake.js';

// The WebGL2 world holds the terrain bake as a texture, so the CPU canvas is
// released. A pending WebGL2→WebGPU switch must keep it: the new world starts
// without the texture and would otherwise re-bake the terrain inside the swap
// frame (a 300–500 ms freeze and a camera step mid-glide).
function host(state = {}) {
    const renderer = Object.create(IsometricRenderer.prototype);
    renderer.terrainCache = { width: 4096, height: 2048 };
    renderer.terrainCacheKey = 'bake-key';
    renderer._terrainResident = null;
    renderer._pendingWebGpu = null;
    renderer._worldSwap = null;
    return Object.assign(renderer, state);
}

for (const [label, state] of [
    ['a compiling', { _pendingWebGpu: { settled: false } }],
    ['an armed', { _worldSwap: { gpuWorld: {}, canvas: {}, previous: null } }],
]) {
    test(`${label} WebGPU switch keeps the terrain bake for the incoming world`, () => {
        const renderer = host(state);
        const canvas = renderer.terrainCache;
        renderer.releaseTerrainCanvas();
        assert.equal(renderer.terrainCache, canvas);
        assert.equal(canvas.width, 4096);
        assert.equal(renderer._terrainResident, null);
    });
}

// Otherwise the first bake is keyed for WebGL2, and the mirror waits for a
// second one that a busy page runs a slice at a time (40 s and more).
for (const outcome of ['ready', 'unavailable']) {
    test(`a WebGL2 mount bakes the substrate of the WebGPU world it waits for (${outcome})`, async () => {
        const next = { substrateRevision: 1, isActive: () => true };
        const pending = Promise.withResolvers();
        const renderer = host({ running: true, worldRendererMode: 'webgl', gpuWorld: {},
            fxCanvas: { ownerDocument: {}, cloneNode: () => ({}) }, _noteWorldBackend() {}, _invalidateIdleFrame() {},
            assets: { assetVersion: 'test' }, atmosphereState: null });
        const revision = () => {
            const persisted = renderer._persistedTerrainInputs({ x: 0, y: 0 }, 1, 'summer').substrateRevision;
            assert.equal(terrainSubstrateRevision(renderer), persisted, 'the bake and the saved artifact agree');
            return persisted;
        };
        assert.equal(revision(), 0);
        const switching = renderer._queueWebGpuSwitch({ promise: pending.promise });
        assert.equal(revision(), 1, 'compiling');
        pending.resolve({ available: outcome === 'ready', create: () => next });
        await switching;
        if (outcome === 'unavailable') {
            assert.equal(revision(), 0, 'WebGL2 stays and restages its own bake');
            return;
        }
        assert.equal(revision(), 1, 'armed');
        renderer._worldSwap = null;
        renderer.gpuWorld = next;
        assert.equal(revision(), 1, 'swapped: the same key, no second bake');
    });
}

test('a mobile WebGL2 mount keeps its own substrate while WebGPU compiles', t => {
    const previous = globalThis.document;
    t.after(() => { globalThis.document = previous; });
    globalThis.document = { documentElement: { dataset: { cvProfile: 'mobile' } } };
    const renderer = host({ gpuWorld: {}, fxCanvas: { ownerDocument: {} } });
    renderer._queueWebGpuSwitch({ promise: new Promise(() => {}) });
    assert.equal(terrainSubstrateRevision(renderer), 0);
});

test('with no switch pending the bake is released to its resident stand-in', () => {
    const renderer = host();
    const canvas = renderer.terrainCache;
    renderer.releaseTerrainCanvas();
    assert.equal(renderer.terrainCache, null);
    assert.equal(canvas.width, 0);
    assert.deepEqual(renderer._terrainResident, { width: 4096, height: 2048, gpuResident: true, key: 'bake-key' });
});
