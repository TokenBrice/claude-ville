import test from 'node:test';
import assert from 'node:assert/strict';
import { GpuWorldRenderer } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';
import { createPostFx } from '../../claudeville/src/presentation/character-mode/postfx/PostFx.js';
import {
    createPostFxLadder,
    POST_FX_LADDER_REASONS as REASONS,
    POST_FX_LEVELS as LEVELS,
} from '../../claudeville/src/presentation/character-mode/postfx/PostFxLadder.js';

function frames(ladder, count, intervalMs, gpuMs = null) {
    let state = ladder.getState();
    for (let i = 0; i < count; i++) {
        state = ladder.update({ intervalMs, frameGapMs: intervalMs, gpuMs }, (state.lastSampleAtMs ?? 0) + intervalMs);
    }
    return state;
}

test('continuous 83 ms frames demote within five seconds even with a low GPU reading', () => {
    for (const gpuMs of [null, 0.5, 22]) {
        const ladder = createPostFxLadder();
        const state = frames(ladder, 60, 83, gpuMs);
        assert.equal(state.effectiveLevel, LEVELS.REDUCED);
        assert.equal(state.lastTransitionReason, REASONS.DEMOTE);
        assert.ok(state.lastTransitionAtMs <= 5000);
        assert.equal(state.lastTransitionMetrics.missShare, 1);
        assert.equal(state.refreshHz, 60);
    }
});

test('a slow boot counts capped misses and refines the fallback when 120 Hz presents arrive', () => {
    const ladder = createPostFxLadder({ latchSamples: 8, pacingWindow: 8 });
    const slow = frames(ladder, 8, 500, 0.5);
    assert.equal(slow.periodMs, 1000 / 60);
    assert.equal(slow.pending.baselineMs, 250);
    assert.equal(slow.level, LEVELS.REDUCED);
    const fast = frames(ladder, 8, 1000 / 120, 1);
    assert.equal(fast.lastDecisionReason, REASONS.STEP_KEPT);
    assert.equal(fast.refreshHz, 120);
    assert.equal(fast.budgetMs, 1000 / 120 / 2);
    assert.equal(fast.missShare, 0);
});

test('a latched display counts visible stalls but skips intervals spanning visibility changes and resume', () => {
    const ladder = createPostFxLadder({ latchSamples: 4, pacingWindow: 4 });
    frames(ladder, 4, 1000 / 60);
    for (const pause of ['clearPacing', 'resume', 'reset']) {
        ladder[pause]();
        const after = frames(ladder, 1, 30_000);
        assert.equal(after.pacingCount, 0);
        assert.equal(after.missShare, 0);
        assert.equal(after.lastScore, 0);
        assert.equal(frames(ladder, 4, 1000 / 60).level, LEVELS.FULL);
    }
    const stalled = frames(ladder, 1, 500);
    assert.equal(stalled.level, LEVELS.REDUCED);
    assert.equal(stalled.lastTransitionMetrics.missShare, 0.25);
});

test('sustained visible stalls after a smooth latch override a low timer', () => {
    const ladder = createPostFxLadder();
    frames(ladder, 60, 1000 / 60, 0.5);
    const stalled = frames(ladder, 30, 83, 0.5);
    assert.equal(stalled.level, LEVELS.REDUCED);
    assert.ok(stalled.lastTransitionMetrics.missShare >= 0.75);
});

test('a sudden overload uses the slow run as its baseline after a paced boot', () => {
    for (const gpuMs of [null, 0.5, 22]) {
        const ladder = createPostFxLadder();
        frames(ladder, 60, 1000 / 60, gpuMs);
        for (let i = 0; i < 30 && ladder.getLevel() === LEVELS.FULL; i++) frames(ladder, 1, 50, gpuMs);
        assert.equal(ladder.getState().pending.baselineMs, 50);
        assert.equal(frames(ladder, 30, 33, gpuMs).lastDecisionReason, REASONS.STEP_KEPT);
    }
});

test('a partial win survives 100% misses and a slower recovery probe', () => {
    const ladder = createPostFxLadder({ latchSamples: 8, pacingWindow: 8, probeBackoffMs: 1 });
    assert.equal(frames(ladder, 8, 50, 0.5).level, LEVELS.REDUCED);
    const kept = frames(ladder, 8, 33, 0.5);
    assert.equal(kept.missShare, 1);
    assert.equal(kept.lastDecisionReason, REASONS.STEP_KEPT);
    assert.equal(kept.level, LEVELS.REDUCED);
    assert.equal(frames(ladder, 1, 33, 0.5).lastDecisionReason, REASONS.PROBE);
    const reverted = frames(ladder, 8, 50, 0.5);
    assert.equal(reverted.lastDecisionReason, REASONS.PROBE_REVERTED);
    assert.equal(reverted.level, LEVELS.REDUCED);
});

function timerFixture() {
    const extension = { GPU_DISJOINT_EXT: 'disjoint' };
    const gl = new Proxy({
        disjoint: false,
        deleted: [],
        QUERY_RESULT_AVAILABLE: 'available',
        QUERY_RESULT: 'result',
        getExtension: () => extension,
        getShaderParameter: () => true,
        getProgramParameter: () => true,
        getParameter(key) {
            assert.equal(key, extension.GPU_DISJOINT_EXT);
            return this.disjoint;
        },
        getQueryParameter(query, key) {
            assert.equal(this.disjoint, false);
            return key === this.QUERY_RESULT_AVAILABLE ? query.ready : query.ms * 1e6;
        },
        deleteQuery(query) { this.deleted.push(query); },
        FRAMEBUFFER_COMPLETE: 1,
        checkFramebufferStatus: () => 1,
    }, {
        get(target, key) {
            return target[key] ?? (() => undefined);
        },
    });
    return { gl, extension };
}

for (const path of ['resident', 'hybrid']) {
    test(path + ' disjoint clears cached GPU times and all outstanding queries before re-sampling', t => {
        const { gl, extension } = timerFixture();
        const resident = path === 'resident';
        const renderer = resident ? new GpuWorldRenderer(null) : createPostFx({ canvas: { getContext: () => gl } });
        if (resident) {
            renderer.gl = gl;
            renderer.timerExtension = extension;
        }
        t.after(() => renderer.dispose());
        const ladder = resident ? renderer.qualityLadder : renderer.ladder;
        const queue = (ms, ready) => {
            const query = { ms, ready };
            renderer.pendingGpuQueries.push(resident ? { query } : query);
            return query;
        };
        queue(0.5, true);
        renderer._pollGpuQueries();
        assert.equal(renderer.gpuMs, 0.5);
        if (resident) assert.equal(renderer.gpuMsP25, 0.5);
        frames(ladder, 10, 1000 / 60, renderer.gpuMs);
        const pending = queue(1, false);
        const available = queue(1, true);
        gl.disjoint = true;
        renderer._pollGpuQueries();
        assert.deepEqual(gl.deleted.slice(1), [pending, available]);
        assert.equal(renderer.pendingGpuQueries.length, 0);
        assert.equal(renderer.gpuMs, null);
        if (resident) {
            assert.equal(renderer.gpuMsP25, null);
            assert.equal(renderer._gpuTimerRing, null);
        }
        assert.equal(ladder.getState().scoreWindow.length, 0);
        assert.equal(ladder.getState().pacingCount, 10);
        gl.disjoint = false;
        queue(22, true);
        renderer._pollGpuQueries();
        assert.equal(renderer.gpuMs, 22);
        if (resident) assert.equal(renderer.gpuMsP25, 22);
        assert.equal(frames(ladder, 1, 1000 / 60, renderer.gpuMs).timerVeto, 'over-budget');
    });
}
