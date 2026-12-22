import test from 'node:test';
import assert from 'node:assert/strict';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { REF_DT_MS, clampDt, advanceMotionClock, createMotionClock } from '../../claudeville/src/presentation/character-mode/MotionClock.js';
import { createFramePacing } from '../../claudeville/src/presentation/character-mode/FramePacing.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';

const WATER_FRAME_STEP = 0.03;

function runLoop(t) {
    let now = 1000;
    t.mock.method(performance, 'now', () => now);
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        running: true, _worldModeActive: true, _motionClock: createMotionClock(),
        _frameFailureStats: {}, _framePacing: createFramePacing(), _lastFrameTime: now,
        motionScale: 1,
        _ambientTick: () => false, _settleAfterFrameGap() {}, _fallBackFromWebGpu() {},
        _canSkipIdleFrame: () => true, _requiresFreshGpuOutput: () => false, _update() {},
        _recordFrameEnvelope() {}, _trackFps() {}, _recordFrameSuccess() {}, _noteAmbientFrame() {},
        _startLoop() {}, _reportFrameFailure(error) { throw error; },
    });
    renderer._loop(now); // Set the pacing origin before delivering display ticks.
    return {
        renderer,
        tick(dt) {
            now += dt;
            renderer._loop(now);
        },
    };
}

test('C3: the live loop advances water and the shared clock once per admitted tick', t => {
    const { renderer, tick } = runLoop(t);
    for (let i = 0; i < 60; i++) tick(REF_DT_MS);
    assert.ok(Math.abs(renderer.motionTimeMs - 1000) < 1e-9);
    assert.ok(Math.abs(renderer.waterFrame - 60 * WATER_FRAME_STEP) < 1e-9);
    tick(1);
    assert.ok(Math.abs(renderer.motionTimeMs - 1000) < 1e-9, 'a paced-away tick advances neither clock');
    renderer.motionScale = 0;
    const held = renderer.waterFrame;
    for (let i = 0; i < 240; i++) tick(REF_DT_MS);
    assert.equal(renderer.waterFrame, held);
    renderer.motionScale = 1;
    const beforeStall = renderer.motionTimeMs;
    tick(5000);
    assert.equal(renderer.motionTimeMs, beforeStall + 50);
    const sharedClock = createMotionClock();
    advanceMotionClock(sharedClock, 5000);
    assert.equal(sharedClock.elapsedMs, clampDt(5000));
});

test('C3: equal elapsed time yields equal water at 30, 60 and paced 120 Hz', t => {
    const measure = hz => {
        const { renderer, tick } = runLoop(t);
        for (let i = 0; i < hz; i++) tick(1000 / hz);
        return renderer.waterFrame;
    };
    const at60 = measure(60);
    assert.ok(Math.abs(measure(30) - at60) < 1e-9);
    assert.ok(Math.abs(measure(120) - at60) < 1e-9);
});

test('C2: the live semantic summary keeps errors and quota as separate buckets', () => {
    const statuses = [
        AgentStatus.WAITING_ON_USER, AgentStatus.ERRORED, AgentStatus.RATE_LIMITED,
        AgentStatus.WAITING, AgentStatus.WORKING, AgentStatus.IDLE, AgentStatus.COMPLETED,
    ];
    const summary = { isConnected: true };
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        _semanticSummaryEl: summary,
        agentSprites: new Map(statuses.map((status, id) => [id, { agent: { id, status, turnState: status === AgentStatus.COMPLETED ? 'awaiting_input' : null } }])),
    });
    renderer._syncSemanticSummary();
    assert.equal(summary.textContent, 'Village: 7 agents. 1 need you, 1 errored, 1 quota-limited, 1 your move, 1 waiting, 1 working.');
    renderer.agentSprites.delete(2);
    renderer._syncSemanticSummary();
    assert.equal(summary.textContent, 'Village: 6 agents. 1 need you, 1 errored, 0 quota-limited, 1 your move, 1 waiting, 1 working.');
});
