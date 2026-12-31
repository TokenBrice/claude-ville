import test from 'node:test';
import assert from 'node:assert/strict';
import { OCEAN_HORIZON_WORLD_Y } from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import { worldBackendController } from '../../claudeville/src/presentation/character-mode/WorldBackendController.js';
import { releaseWorldFrameCaches, renderWorldFrame, residentCoversBackdrop } from '../../claudeville/src/presentation/character-mode/WorldFrameRenderer.js';
import { frameFixture, installFrameCanvas } from './support/world-frame.mjs';

const cameraAt = (top, zoom = 1) => ({ zoom, worldToScreen: (x, y) => ({ x, y: (y - top) * zoom }) });

test('the backdrop counts as covered only with the sea horizon clear of the top edge', () => {
    for (const zoom of [0.73, 1, 2, 2.6]) {
        assert.equal(residentCoversBackdrop(cameraAt(OCEAN_HORIZON_WORLD_Y - 40, zoom)), false, 'sky in view');
        assert.equal(residentCoversBackdrop(cameraAt(OCEAN_HORIZON_WORLD_Y, zoom)), false, 'horizon on the edge');
        assert.equal(residentCoversBackdrop(cameraAt(OCEAN_HORIZON_WORLD_Y + 4, zoom)), true);
    }
});

const COVERED = OCEAN_HORIZON_WORLD_Y + 60;
const SKY = OCEAN_HORIZON_WORLD_Y - 60;

// A frame fixture that records every call on the real 2D canvas's context, and
// which context each backdrop pass was handed. `run(top)` renders one frame.
function backdropFixture(backend) {
    const { renderer, ctx } = frameFixture({ backend });
    const calls = [];
    const real = new Proxy(ctx, {
        get(target, key) {
            const value = Reflect.get(target, key, target);
            return typeof value !== 'function' ? value : (...args) => {
                calls.push(key);
                return value.apply(target, args);
            };
        },
        set(target, key, value) {
            calls.push(`${String(key)}=`);
            return Reflect.set(target, key, value, target);
        },
    });
    renderer.ctx = real;
    renderer.canvas.style = { opacity: '' };
    renderer.canvas._claudeVilleDpr = 2;
    renderer._surfacesPainted = true;
    const passes = [];
    const note = name => ctx => {
        passes.push([name, ctx === real ? 'real' : 'covered']);
        ctx.fillRect(0, 0, 10, 10);
    };
    renderer.skyRenderer.draw = note('sky');
    renderer._drawSkyCanopy = note('canopy');
    let latches = 0;
    renderer.camera.latchGpuFrame = () => { latches++; };
    const clips = [];
    ctx.rect = (x, y, width, height) => { clips.push(height); };
    const run = top => {
        calls.length = passes.length = clips.length = latches = 0;
        renderer.camera.worldToScreen = cameraAt(top, renderer.camera.zoom).worldToScreen;
        renderWorldFrame(renderer);
        return { painted: calls.length > 0, clipped: calls.includes('clip'), clipRows: clips[0] ?? null, passes: [...passes], latches, opacity: renderer.canvas.style.opacity };
    };
    return { renderer, run, real };
}
const both = target => [['sky', target], ['canopy', target]];

// The 2D canvas under an opaque resident frame: any paint there is invisible
// and still costs the browser a full-size upload.
test('a covered backdrop never touches the real canvas, while its passes still run', t => {
    installFrameCanvas(t);
    for (const backend of ['webgl', 'webgpu']) {
        const { renderer, run } = backdropFixture(backend);
        const covered = run(COVERED);
        assert.equal(covered.painted, false, `${backend}: zero calls on #worldCanvas`);
        assert.deepEqual(covered.passes, both('covered'), backend);
        assert.equal(covered.latches, 1, 'the camera still latches its GPU offset');
        const { canvas } = renderer._coveredCtx;
        assert.deepEqual([canvas.width, canvas.height, canvas._claudeVilleDpr], [1, 1, 2]);
        const sky = run(SKY);
        assert.deepEqual(sky.passes, both('real'), `${backend} with sky in view`);
    }
    const canvasWorld = backdropFixture().run(COVERED);
    assert.deepEqual(canvasWorld.passes, both('real'), 'Canvas paints its whole world here');
    assert.equal(canvasWorld.clipped, false);
});

test('a scaled resident sky clips in native rows only when both surfaces match the FX view', t => {
    installFrameCanvas(t);
    for (const backend of ['webgl', 'webgpu']) {
        const { renderer, run } = backdropFixture(backend);
        const { width, height } = renderer.canvas;
        renderer.camera.zoom = 2;
        renderer._screenDpr = () => 2;
        renderer.fxCanvas = { width: 161, height: 101 };
        const view = renderer.gpuWorld.fxView = {
            ...renderer.fxCanvas, nativeWidth: width, nativeHeight: height, divisor: 2, padX: 1, padY: 1,
        };
        assert.equal(run(OCEAN_HORIZON_WORLD_Y - 30).clipRows, 120);
        renderer.fxCanvas.width++;
        assert.equal(run(OCEAN_HORIZON_WORLD_Y - 30).clipped, false);
        renderer.fxCanvas.width--;
        view.nativeHeight++;
        assert.equal(run(OCEAN_HORIZON_WORLD_Y - 30).clipped, false);
    }
});

test('the canvas hides after two presented covered frames and returns painted', t => {
    installFrameCanvas(t);
    const { renderer, run } = backdropFixture('webgpu');
    renderer.fxCanvas = { width: renderer.canvas.width, height: renderer.canvas.height };
    const { gpuWorld } = renderer;
    assert.notEqual(run(SKY).opacity, '0');
    // A held frame still shows the old horizon: it neither counts nor clears the canvas.
    assert.notEqual(run(COVERED).opacity, '0');
    gpuWorld.lastFrameHeld = true;
    const held = run(COVERED);
    assert.deepEqual([held.painted, held.opacity === '0'], [false, false]);
    gpuWorld.lastFrameHeld = false;
    assert.notEqual(run(COVERED).opacity, '0', 'the held frame broke the streak');
    assert.equal(run(COVERED).opacity, '0');
    // Hidden means a covered frame is on screen: holding that one changes nothing.
    gpuWorld.lastFrameHeld = true;
    assert.equal(run(COVERED).opacity, '0');
    // Uncovering paints in the same task even when the GPU holds.
    const uncovered = run(SKY);
    assert.deepEqual(uncovered.passes, both('real'));
    assert.deepEqual([uncovered.painted, uncovered.clipped, uncovered.opacity], [true, false, '1']);
    gpuWorld.lastFrameHeld = false;
    assert.equal(run(SKY).clipped, true, 'later sky frames trim to the horizon again');
    assert.equal(run(COVERED).opacity, '1', 'the streak starts over');
    assert.equal(run(COVERED).opacity, '0');
});

test('a failed GPU frame, a swap, a resize and every canvas reader get a full repaint', t => {
    installFrameCanvas(t);
    const hidden = () => {
        const f = backdropFixture('webgpu');
        f.run(COVERED);
        assert.equal(f.run(COVERED).opacity, '0');
        return f;
    };
    const full = (frame, name) => {
        assert.deepEqual([frame.painted, frame.clipped, frame.opacity], [true, false, '1'], name);
        assert.deepEqual(frame.passes.slice(-2), both('real'), name);
    };
    const rescue = hidden();
    rescue.renderer.gpuWorld.render = () => false;
    const rescued = rescue.run(COVERED);
    full(rescued, 'rescue');
    assert.deepEqual(rescued.passes, [...both('covered'), ...both('real')]);

    const changes = {
        'renderNow (resize, postcard, captureFrameBands)': r => { r._surfacesPainted = false; },
        'an armed first frame': r => { r._firstFrameReason = 'return'; },
        'a reveal sample': r => { r._revealSnapshotPending = {}; },
        'context loss': r => { r._contextLost = true; },
        'a backend swap': r => { r.gpuWorld = { ...r.gpuWorld }; },
        'a resized canvas': r => { r.canvas.width += 2; },
        'the Canvas world': r => { r.gpuWorld = null; },
    };
    for (const [name, change] of Object.entries(changes)) {
        const f = hidden();
        change(f.renderer);
        full(f.run(COVERED), name);
    }
});

test('coveredBackdropBypass = false restores the clipped paint', t => {
    installFrameCanvas(t);
    const { renderer, run } = backdropFixture('webgpu');
    run(COVERED);
    run(COVERED);
    renderer.coveredBackdropBypass = false;
    const first = run(COVERED);
    assert.deepEqual([first.opacity, first.clipped], ['1', false], 'switching it off repaints once');
    const later = run(COVERED);
    assert.deepEqual([later.opacity, later.clipped], ['1', true]);
    assert.deepEqual(later.passes, both('real'));
});

// The GPU held every covered frame, so the picture on screen is still the one
// with 120 px of transparent sky. A full paint would show the void under it.
test('uncovering after held-only covered frames keeps the horizon clip', t => {
    installFrameCanvas(t);
    const horizonAt = px => OCEAN_HORIZON_WORLD_Y - px;
    const fixture = () => {
        const f = backdropFixture('webgpu');
        f.renderer.fxCanvas = { width: f.renderer.canvas.width, height: f.renderer.canvas.height };
        f.renderer._screenDpr = () => 1;
        return f;
    };
    const { renderer, run } = fixture();
    const { gpuWorld } = renderer;
    assert.equal(run(horizonAt(120)).clipRows, 120);
    gpuWorld.lastFrameHeld = true;
    for (let i = 0; i < 3; i++) assert.equal(run(horizonAt(-20)).painted, false);
    const held = run(horizonAt(5));
    assert.deepEqual([held.clipped, held.clipRows, held.opacity === '0'], [true, 5, false]);
    gpuWorld.lastFrameHeld = false;
    assert.equal(run(horizonAt(5)).clipRows, 5);

    // One presented covered frame puts an opaque picture up: repaint it all.
    const shown = fixture();
    shown.run(horizonAt(120));
    shown.run(horizonAt(-20));
    shown.renderer.gpuWorld.lastFrameHeld = true;
    shown.run(horizonAt(-20));
    assert.equal(shown.run(horizonAt(5)).clipped, false);

    // A resize or a swap under held frames cleared or orphaned the old sky.
    for (const change of [r => { r.canvas.width += 2; r.fxCanvas.width += 2; }, r => { r.gpuWorld = { ...r.gpuWorld }; }]) {
        const f = fixture();
        f.run(horizonAt(120));
        f.renderer.gpuWorld.lastFrameHeld = true;
        f.run(horizonAt(-20));
        change(f.renderer);
        assert.equal(f.run(horizonAt(5)).clipped, false);
    }
});

test('releasing the frame caches shows the canvas and frees the covered stand-in', t => {
    installFrameCanvas(t);
    const { renderer, run } = backdropFixture('webgpu');
    run(COVERED);
    assert.equal(run(COVERED).opacity, '0');
    const { canvas } = renderer._coveredCtx;
    releaseWorldFrameCaches(renderer);
    assert.deepEqual([renderer.canvas.style.opacity, canvas.width, canvas.height], ['1', 0, 0]);
    assert.deepEqual([renderer._coveredCtx, renderer._coveredBackdrop], [null, null]);
    releaseWorldFrameCaches(renderer);
    assert.equal(run(COVERED).painted, false, 'the next covered frame makes a new stand-in');
    assert.notEqual(renderer._coveredCtx.canvas, canvas);
});

test('every way back to the Canvas world shows a canvas the GPU world hid', () => {
    const hidden = () => Object.assign(Object.create(worldBackendController), {
        canvas: { style: { opacity: '0' } }, _coveredBackdrop: { frames: 2 },
        gpuWorld: { failure: { summary: 'lost' }, dispose() {} }, worldRendererMode: 'webgpu',
        agentSprites: new Map(), _worldSwap: null, _fallbackPrep: null,
        _setPostFxCanvasVisible() {}, _applyDisplayColor() {}, _noteWorldBackend() {}, _scheduleWebGpuReprobe() {},
        _reportFrameFailure() {}, _invalidateIdleFrame() {}, _startLoop() {},
    });
    const failPrep = r => {
        const prep = { stage: 'bake', startedAt: performance.now(), failed: r.gpuWorld, note: 'lost', next: { dispose() {} } };
        Object.assign(r, { _fallbackPrep: prep, running: true, _worldModeActive: true,
            _getTerrainCache() { throw new Error('bake failed'); }, fxCanvas: { cloneNode() { throw new Error('clone failed'); } } });
        r._stepFallbackPrep({ prep });
        assert.equal(r._fallbackPrep, null);
    };
    for (const [name, leave] of Object.entries({
        drop: r => r._dropToCanvasWorld('x'), dispose: r => r.disposeWorldBackend(), 'failed fallback': failPrep,
    })) {
        const renderer = hidden();
        leave(renderer);
        assert.deepEqual([renderer.canvas.style.opacity, renderer._coveredBackdrop, renderer.worldRendererMode], ['1', null, 'canvas'], name);
    }
});
