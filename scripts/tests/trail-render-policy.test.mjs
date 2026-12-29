import test from 'node:test';
import assert from 'node:assert/strict';

import {
    TrailRenderer,
    classifyTrailCameraMotion,
} from '../../claudeville/src/presentation/character-mode/TrailRenderer.js';

test('trail camera motion classification distinguishes the four benchmark modes', () => {
    assert.equal(classifyTrailCameraMotion({ x: 1, y: 2, zoom: 1 }), 'stationary');
    assert.equal(classifyTrailCameraMotion({ x: 5, y: 2, zoom: 1 }, { x: 1, y: 2, zoom: 1 }), 'manual-pan');
    assert.equal(classifyTrailCameraMotion({ followTarget: {}, x: 1, y: 2, zoom: 1 }), 'follow');
    assert.equal(classifyTrailCameraMotion({ isDirectorGliding: () => true }), 'director-glide');
});

test('a failed write is retried without duplicating in-flight rows or acknowledging before commit', async () => {
    let reject;
    const trail = new TrailRenderer({ store: { bulkPut: () => new Promise((_, fail) => { reject = fail; }) } });
    const sample = { agentId: 'a', ts: 1000, tileX: 1, tileY: 2, footprint: 'snow' };
    trail._addSample(sample, true);
    trail._queueLatestSamples();
    const writing = trail.flush(1000);
    await Promise.resolve();
    trail._queueLatestSamples();
    assert.equal(trail.pending.length, 0);
    assert.equal(trail._stored.has(sample), false);
    reject(new Error('offline'));
    await writing;
    assert.deepEqual(trail.pending, [sample]);
    assert.equal(trail.getDiagnostics().writeFailures, 1);
    assert.equal(trail._stored.has(sample), false);
    trail.store.bulkPut = async (_, batch) => batch.length;
    assert.equal(await trail.flush(3000), 1);
    assert.equal(trail._stored.has(sample), true);
    trail._pruneMemory(4_000_000);
    assert.equal(trail.footprints.length, 0);
    await trail.dispose();
});

test('permanent write failures are bounded even during disposal', async () => {
    const trail = new TrailRenderer({ store: { bulkPut: async () => { throw new Error('offline'); } } });
    for (let ts = 1; ts <= 4100; ts++) trail._queueSample({ ts });
    await trail.dispose();
    assert.equal(trail.pending.length, trail.getDiagnostics().pendingLimit);
    assert.equal(trail.pending[0].ts, 101);
    assert.equal(trail.getDiagnostics().writeFailures, 1);
});

test('camera pose changes allocate no ambient trail cache', async () => {
    const originalDocument = globalThis.document;
    const cacheContext = {
        save() {},
        restore() {},
        setTransform() {},
        clearRect() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
    };
    globalThis.document = {
        visibilityState: 'visible',
        createElement() {
            return {
                width: 0,
                height: 0,
                getContext: () => cacheContext,
            };
        },
    };
    const trail = new TrailRenderer();
    const samples = Array.from({ length: 600 }, (_, index) => ({
        agentId: 'agent',
        ts: 1_000 + index * 1_000,
        tileX: 4 + index * 0.01,
        tileY: 8 + index * 0.005,
        phase: 'day',
    }));
    trail.samplesByAgent.set('agent', samples);
    trail._totalSamples = samples.length;
    const context = { save() {}, restore() {}, drawImage() {} };
    const camera = { x: 0, y: 0, zoom: 1, applyTransform() {} };
    const viewport = { width: 1280, height: 720, dpr: 1 };
    try {
        trail.draw(context, camera, viewport, 700_000);
        assert.equal(trail.getDiagnostics().selectedOverlayDraws, 0);
        trail.setSelectedAgent('agent');
        context.fillRect = () => {};
        camera.x = 120;
        trail.draw(context, camera, viewport, 700_016);
        const diagnostics = trail.getDiagnostics();
        assert.equal(diagnostics.selectedOverlayDraws, 1);
        assert.equal(diagnostics.cameraMotion['manual-pan'].frames, 1);
        assert.equal('cache' in trail, false);
    } finally {
        await trail.dispose();
        globalThis.document = originalDocument;
    }
});
