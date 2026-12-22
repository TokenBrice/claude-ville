import test from 'node:test';
import assert from 'node:assert/strict';
import { OCEAN_HORIZON_WORLD_Y } from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import { renderWorldFrame, residentCoversBackdrop } from '../../claudeville/src/presentation/character-mode/WorldFrameRenderer.js';
import { frameFixture, installFrameCanvas } from './support/world-frame.mjs';

const cameraAt = (top, zoom = 1) => ({ zoom, worldToScreen: (x, y) => ({ x, y: (y - top) * zoom }) });

test('the backdrop counts as covered only with the sea horizon clear of the top edge', () => {
    for (const zoom of [0.73, 1, 2, 2.6]) {
        assert.equal(residentCoversBackdrop(cameraAt(OCEAN_HORIZON_WORLD_Y - 40, zoom)), false, 'sky in view');
        assert.equal(residentCoversBackdrop(cameraAt(OCEAN_HORIZON_WORLD_Y, zoom)), false, 'horizon on the edge');
        assert.equal(residentCoversBackdrop(cameraAt(OCEAN_HORIZON_WORLD_Y + 4, zoom)), true);
    }
});

// The 2D canvas under an opaque resident frame: any paint there is invisible
// and still costs the browser a full-size upload.
test('a covered backdrop is never painted, while its passes still run', t => {
    installFrameCanvas(t);
    const frame = ({ backend, top, draws = true }) => {
        const { renderer, ctx } = frameFixture({ backend });
        const camera = cameraAt(top);
        renderer.camera.worldToScreen = camera.worldToScreen;
        const stack = [];
        let clipped = false;
        ctx.save = () => stack.push(clipped);
        ctx.restore = () => { clipped = stack.pop(); };
        ctx.clip = () => { clipped = true; };
        const clear = ctx.clearRect;
        const passes = { clear: [], sky: [], canopy: [] };
        ctx.clearRect = (...args) => { passes.clear.push(clipped); clear.apply(ctx, args); };
        renderer.skyRenderer.draw = () => passes.sky.push(clipped);
        renderer._drawSkyCanopy = () => passes.canopy.push(clipped);
        if (!draws) renderer.gpuWorld.render = () => false;
        renderWorldFrame(renderer);
        assert.equal(stack.length, 0);
        assert.equal(clipped, false, 'the clip ends with the backdrop passes');
        return passes;
    };
    const covered = OCEAN_HORIZON_WORLD_Y + 60, sky = OCEAN_HORIZON_WORLD_Y - 60;
    const once = value => ({ clear: [value], sky: [value], canopy: [value] });
    for (const backend of ['webgl', 'webgpu']) {
        assert.deepEqual(frame({ backend, top: covered }), once(true), backend);
        assert.deepEqual(frame({ backend, top: sky }), once(false), `${backend} with sky in view`);
    }
    assert.deepEqual(frame({ top: covered }), once(false), 'Canvas paints its whole world here');
    assert.deepEqual(frame({ backend: 'webgl', top: covered, draws: false }),
        { clear: [true, false], sky: [true, false], canopy: [true, false] }, 'the Canvas rescue of a failed GPU frame paints');
});
