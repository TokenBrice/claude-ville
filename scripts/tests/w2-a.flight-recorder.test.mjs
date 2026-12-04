import test from 'node:test';
import { frameFixture } from './support/world-frame.mjs';
import { renderWorldFrame } from '../../claudeville/src/presentation/character-mode/WorldFrameRenderer.js';
import assert from 'node:assert/strict';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';

import {
    FRAME_ENVELOPE_EMA_ALPHA,
    FRAME_ENVELOPE_RING_CAPACITY,
    updateEma,
    hostGapMs,
    percentileAtSnapshot,
    createBoundedRing,
    writeBoundedRing,
    createFrameEnvelope,
    enableFrameEnvelopeRings,
    recordFrameEnvelope,
    snapshotFrameEnvelope,
} from '../../claudeville/src/presentation/shared/ClientPerfMetrics.js';

test('EMA seeds on the first finite sample and then blends', () => {
    assert.equal(updateEma(NaN, 10), 10);
    assert.equal(updateEma(10, 18, 0.5), 14);
    assert.equal(updateEma(10, 18), 10 + (18 - 10) * FRAME_ENVELOPE_EMA_ALPHA);
});

test('host-gap residual floors at zero so app total never exceeds the gap', () => {
    assert.equal(hostGapMs(50, 6), 44);
    assert.equal(hostGapMs(16, 16), 0);
    assert.equal(hostGapMs(10, 24), 0);
    assert.equal(hostGapMs(0, 8), 0);
    assert.equal(hostGapMs(20, NaN), 20);
});

test('percentiles are interpolation over a snapshot copy', () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    assert.equal(percentileAtSnapshot(values, 0.5), 5.5);
    assert.ok(Math.abs(percentileAtSnapshot(values, 0.95) - 9.55) < 1e-9);
    const ring = new Float64Array([9, 8, 7, 0, 0]);
    assert.equal(percentileAtSnapshot(ring, 1, 3), 9);
    assert.equal(percentileAtSnapshot([], 0.95), null);
});

test('disabled envelope is scalar-only and does not create a ring', () => {
    const env = createFrameEnvelope();
    const keys = Object.keys(env);
    assert.equal(env.rings, null);
    assert.equal(env.ringsEnabled, false);

    recordFrameEnvelope(env, 2, 3, 5, 16);
    assert.equal(env.rings, null);
    assert.equal(env.ringsEnabled, false);
    assert.deepEqual(Object.keys(env), keys);
    assert.equal('p95AppTotalMs' in env, false);

    const snap = snapshotFrameEnvelope(env);
    assert.equal(snapshotFrameEnvelope(env, { gpuMs: null }).gpuMs, null);
    assert.equal(snapshotFrameEnvelope(env, { gpuMs: 0 }).gpuMs, 0);
    assert.equal(snap.appUpdateMs, 2);
    assert.equal(snap.appRenderMs, 3);
    assert.equal(snap.appTotalMs, 5);
    assert.equal(snap.frameGapMs, 16);
    assert.equal(snap.hostGapMs, 11);
    assert.equal(snap.p95AppTotalMs, null);
    assert.equal(snap.p95FrameGapMs, null);
    assert.equal(snap.ringsEnabled, false);
    assert.equal(typeof snap.appTotalMs, 'number');
    assert.equal(typeof snap.hostGapMs, 'number');
    assert.equal(Array.isArray(snap.attribution), false);
});

test('the frame governor can read backend timing without taking a resource snapshot', () => {
    const ladder = { getState: () => ({ effectiveLevel: 1, lastDecisionReason: 'paced' }) };
    const gpu = { qualityLadder: ladder, gpuMs: 0.75, getDiagnostics: assert.fail };
    const fx = { ladder, timerExtension: {}, gpuMs: null, getDiagnostics: assert.fail };
    const read = state => IsometricRenderer.prototype.frameHealth.call(state);
    const resident = read({ gpuWorld: gpu });
    assert.equal(resident.gpuMs, 0.75);
    assert.equal(resident.qualityReason, 'paced');
    assert.equal(read({ postFx: fx }).gpuMs, null);
    fx.gpuMs = 0;
    assert.equal(read({ postFx: fx }).gpuMs, 0);
    assert.equal(read({}).qualityLevel, null);
});

test('a long task outside the app window is host gap, not render', () => {
    const env = createFrameEnvelope();
    recordFrameEnvelope(env, 2, 4, 6, 50);

    assert.equal(env.appUpdateMs, 2);
    assert.equal(env.appRenderMs, 4);
    assert.equal(env.appTotalMs, 6);
    assert.equal(env.frameGapMs, 50);
    assert.equal(env.hostGapMs, 44);
    assert.ok(env.hostGapMs > env.appRenderMs);
    assert.ok(env.appTotalMs < env.frameGapMs);
    assert.equal(snapshotFrameEnvelope(env).attribution.rendererCostMs, 6);
});

test('app total larger than the frame gap still yields a zero residual', () => {
    const env = createFrameEnvelope();
    recordFrameEnvelope(env, 10, 14, 24, 12);
    assert.equal(env.appTotalMs, 24);
    assert.equal(env.frameGapMs, 12);
    assert.equal(env.hostGapMs, 0);
    assert.equal(hostGapMs(env.frameGapMs, env.appTotalMs), 0);
});

test('percentiles exist only after a ring is enabled and only at snapshot time', () => {
    const env = createFrameEnvelope();
    enableFrameEnvelopeRings(env, 8);
    assert.equal(env.rings.updateMs.length, 8);
    assert.ok(env.ringsEnabled);

    for (let i = 1; i <= 8; i++) {
        recordFrameEnvelope(env, i, i * 2, i * 3, 16 + i);
    }

    assert.equal('p95AppTotalMs' in env, false);
    assert.equal(env.rings.count, 8);

    const snap = snapshotFrameEnvelope(env);
    const expectedP95 = Math.round(percentileAtSnapshot(env.rings.totalMs, 0.95, env.rings.count) * 100) / 100;
    assert.ok(Number.isFinite(snap.p95AppTotalMs));
    assert.ok(Number.isFinite(snap.p95AppRenderMs));
    assert.ok(Number.isFinite(snap.p95FrameGapMs));
    assert.ok(Number.isFinite(snap.p95HostGapMs));
    assert.equal(snap.p95AppTotalMs, expectedP95);
});

test('FP-3: stopped rings report no percentiles while the EMA follows the live frames', () => {
    const env = createFrameEnvelope();
    enableFrameEnvelopeRings(env, 8);
    for (let i = 0; i < 8; i++) recordFrameEnvelope(env, 4, 12, 16, 17);
    assert.ok(Number.isFinite(snapshotFrameEnvelope(env).p95AppRenderMs));

    // Settings closed: the rings keep their samples but stop recording.
    env.ringsEnabled = false;
    for (let i = 0; i < 40; i++) recordFrameEnvelope(env, 1, 2, 3, 17);
    const snap = snapshotFrameEnvelope(env);
    for (const key of ['p95AppUpdateMs', 'p95AppRenderMs', 'p95AppTotalMs', 'p95FrameGapMs', 'p95HostGapMs']) {
        assert.equal(snap[key], null, key);
    }
    assert.ok(snap.emaAppTotalMs < 4, `EMA ${snap.emaAppTotalMs}`);
    assert.equal(snap.ringsEnabled, false);
});

test('last failure stage sticks across later successful frames', () => {
    const env = createFrameEnvelope();
    recordFrameEnvelope(env, 1, 0, 1, 16, 'render');
    assert.equal(env.lastFailureStage, 'render');
    recordFrameEnvelope(env, 1, 2, 3, 16, null);
    assert.equal(env.lastFailureStage, 'render');
    assert.equal(snapshotFrameEnvelope(env).lastFailureStage, 'render');
});

test('bounded rings wrap without shifting and count dropped samples', () => {
    const ring = createBoundedRing(3);
    assert.equal(writeBoundedRing(ring, 1), 0);
    assert.equal(writeBoundedRing(ring, 2), 0);
    assert.equal(writeBoundedRing(ring, 3), 0);
    assert.equal(writeBoundedRing(ring, 4), 1);
    assert.equal(ring.count, 3);
    assert.equal(ring.values[0], 4);

    const env = createFrameEnvelope();
    enableFrameEnvelopeRings(env, 4);
    for (let i = 0; i < 6; i++) recordFrameEnvelope(env, 1, 1, 2, 16);
    assert.equal(env.droppedSamples, 2);
    assert.equal(env.rings.count, 4);
    assert.equal(env.rings.capacity, 4);
    assert.equal(FRAME_ENVELOPE_RING_CAPACITY, 120);
});

test('recording never reads samples back, while taking a snapshot computes percentiles', () => {
    const env = createFrameEnvelope();
    enableFrameEnvelopeRings(env, 8);
    let reads = 0;
    env.rings.totalMs = new Proxy([], {
        get(target, key) {
            if (/^\d+$/.test(String(key))) reads++;
            return Reflect.get(target, key);
        },
    });
    for (let i = 1; i <= 8; i++) recordFrameEnvelope(env, i, i, i, 16);
    assert.equal(reads, 0);
    assert.ok(Number.isFinite(snapshotFrameEnvelope(env).p95AppTotalMs));
    assert.ok(reads > 0, 'only the snapshot samples the ring');
});

test('live frame timing writes bounded rings and reuses its segment array and objects', () => {
    const { renderer } = frameFixture();
    assert.equal(renderWorldFrame(renderer), true);
    assert.equal(renderer._frameTimingSamples, undefined);
    renderer._performanceSamples = {};
    assert.equal(renderWorldFrame(renderer), true);
    const timings = renderer._lastRenderStats.timings;
    const segments = timings.segments;
    const slots = [...segments];
    const ring = renderer._frameTimingSamples.get('total');
    for (let i = 0; i < ring.capacity + 2; i++) {
        assert.equal(renderWorldFrame(renderer), true);
        assert.equal(renderer._lastRenderStats.timings, timings);
        assert.strictEqual(timings.segments, segments);
        assert.ok(timings.segments.every((segment, index) => segment === slots[index]));
        assert.ok(timings.segments.every(segment => segment.p95 === 0));
    }
    assert.equal(renderer._frameTimingSamples.get('total'), ring);
    assert.equal(ring.count, ring.capacity);
});
