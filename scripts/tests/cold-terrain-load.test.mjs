import test from 'node:test';
import assert from 'node:assert/strict';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';

// A World with no terrain on hand whose bake is `bands` prepare bands of
// 2 ms each, then one surface step. The clock moves only inside a band.
function coldWorld(t, { bands = 40 } = {}) {
    const originals = ['document', 'requestAnimationFrame', 'requestIdleCallback']
        .map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    t.after(() => {
        for (const [name, descriptor] of originals) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor);
            else delete globalThis[name];
        }
    });
    const idle = [];
    globalThis.document = { visibilityState: 'visible', createElement: () => ({ getContext: () => ({ setTransform() {} }) }) };
    globalThis.requestAnimationFrame = () => 0;
    globalThis.requestIdleCallback = callback => { idle.push(callback); };
    const state = { now: 0, baked: 0, key: 'snow-0' };
    t.mock.method(performance, 'now', () => state.now);
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        running: true, _worldModeActive: true, camera: { x: 0, y: 0, zoom: 1 }, _lastAtmosphere: {},
        _idleLastRenderCamera: {}, _frameFailureStats: { paused: false, consecutive: 0 },
        _firstFrameReason: 'boot', presentGeneration: 0,
        foliageRenderer: { setSeason() {} },
        _terrainCacheBounds: () => ({ x: 0, y: 0, w: 2, h: 2 }),
        _getTerrainCacheMeta: () => ({ singleSurfaceWithinBudget: true }),
        _currentSeasonToken: () => 'winter',
        _terrainBakePasses: [{
            id: 'ground-splat', revision: () => state.key, baseRevision: () => 'sheets',
            prepare: () => { let left = bands; return () => { state.now += 2; state.baked++; return --left === 0; }; },
        }],
        _terrainSurfaceSteps: () => [() => {}],
        _drawStaticTerrainSurface: () => assert.fail('the whole terrain baked in one task'),
        _landTerrainBake() {}, _invalidateIdleFrame() {}, _signalFirstFrame() {}, _recordFrameSuccess() {},
        _reportFrameFailure(error) { throw error; },
        // The frame draws once its terrain is there, as WorldFrameRenderer does.
        _render() {
            if (!this._prepareTerrainArtifactFrame()) return false;
            this.shown = this._getTerrainCache({ allowResident: true }).canvas;
            return true;
        },
    });
    return { renderer, state, idle };
}

test('a cold bake takes about 30 ms per frame until the World has presented, then 3.5 ms', t => {
    const { renderer, state } = coldWorld(t);
    assert.equal(renderer._prepareTerrainArtifactFrame(), false);
    assert.ok(state.now >= 28 && state.now <= 34, `first-frame slice took ${state.now} ms`);

    renderer._cancelTerrainRestage();
    renderer._recordIdleRenderState();
    const from = state.now;
    assert.equal(renderer._prepareTerrainArtifactFrame(), false);
    assert.ok(state.now - from <= 6, `later slice took ${state.now - from} ms`);
});

test('a resize before the first frame leaves the bake to the loop instead of finishing it in one task', t => {
    const { renderer, state } = coldWorld(t);
    // Still waiting for the saved-terrain lookup: no bake has started.
    assert.equal(renderer.renderNow(), false);
    assert.equal(state.baked, 0);

    assert.equal(renderer._prepareTerrainArtifactFrame(), false);
    const { baked } = state;
    const job = renderer._terrainRestage;
    assert.equal(renderer.renderNow(), false);
    assert.equal(state.baked, baked, 'the resize baked nothing');
    assert.equal(renderer._terrainRestage, job, 'and kept the slices already baked');

    for (let frame = 0; frame < 10 && !renderer.terrainCache; frame++) renderer._prepareTerrainArtifactFrame();
    assert.equal(state.baked, 40, 'no band baked twice');
    assert.equal(renderer.renderNow(), true, 'with its terrain on hand the World draws at once');
});

test('a resize while a new snow step restages keeps showing the old terrain', t => {
    const { renderer, state, idle } = coldWorld(t);
    while (!renderer.terrainCache) renderer._prepareTerrainArtifactFrame();
    assert.equal(renderer.renderNow(), true);
    renderer._firstFrameReason = null;
    const { shown } = renderer;
    state.key = 'snow-1';
    renderer._getTerrainCache({ allowResident: true });
    const job = renderer._terrainRestage;
    assert.ok(job);
    idle.length = 0;
    assert.equal(renderer.renderNow(), true);
    assert.equal(renderer.shown, shown);
    assert.equal(renderer._terrainRestage, job, 'the restage goes on in its idle slices');
});

test('timed idle work advances inputs and surface bands but leaves publication to the frame', t => {
    const { renderer, state, idle } = coldWorld(t, { bands: 1 });
    let inputs = 0, surfaces = 0;
    renderer._terrainBakePasses[0].prepareInputs = () => () => {
        state.now += 30;
        return ++inputs === 2;
    };
    renderer._terrainSurfaceSteps = () => [() => { surfaces++; state.now += 30; }, () => { surfaces++; }];
    assert.equal(renderer._prepareTerrainArtifactFrame(), false);
    assert.equal(inputs, 1);
    idle.shift()({ timeRemaining: () => 0, didTimeout: true });
    assert.equal(inputs, 2);
    assert.equal(renderer._prepareTerrainArtifactFrame(), false);
    assert.equal(surfaces, 1);
    idle.shift()({ timeRemaining: () => 8 });
    assert.equal(surfaces, 2);
    assert.ok(!renderer.terrainCache);
    assert.equal(renderer._prepareTerrainArtifactFrame(), true);
    assert.equal(surfaces, 2);
});
