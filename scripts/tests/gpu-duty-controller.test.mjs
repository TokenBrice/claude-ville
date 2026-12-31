import test from 'node:test';
import assert from 'node:assert/strict';
import { createGpuDutyController, POST_FX_LEVELS } from '../../claudeville/src/presentation/character-mode/postfx/PostFxLadder.js';
import { GPU_DUTY_SHED_ORDER as order, EFFECT_BUDGET } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { GpuWorldRendererWebGPU } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';
import { worldBackendController } from '../../claudeville/src/presentation/character-mode/WorldBackendController.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { ambientFrame } from '../../claudeville/src/presentation/character-mode/FramePacing.js';

const spans = (scale = 1) => ({ scene0: 1.5 * scale, bloom: 0.25 * scale, present: 0.25 * scale });
const base = {
    frameMs: 3, submittedFps: 60, width: 2466, height: 1352, zoom: 1, records: 1000, lights: 100,
    featureMask: 31, quality: 0, spans: spans(), fxScaleEligible: true, fxDivisor: 1,
};

function fixture(options = {}) {
    const controller = createGpuDutyController({ order, ...options });
    let time = -50;
    function drive(ms, changes = {}) {
        const end = time + ms;
        while (time < end) {
            time += 50;
            controller.sample({ ...base, ...changes, nowMs: time });
        }
        return controller.getState();
    }
    return { ...controller, drive };
}

test('a valid window needs both 32 observations and two seconds, with no samples older than 15 s', () => {
    const c = fixture();
    assert.equal(c.drive(2000).gpuDuty, null);
    assert.equal(c.drive(50).gpuDuty, 0.18);
    c.reset('resize');
    for (let i = 0; i < 31; i++) c.sample({ ...base, nowMs: i * 100 });
    assert.equal(c.getState().dutyNorm, null);
    c.sample({ ...base, nowMs: 3100 });
    assert.equal(c.getState().dutyNorm, 0.18);
    c.sample({ ...base, nowMs: 18101 });
    assert.equal(c.getState().sampleCount, 1);
    assert.deepEqual(c.getState().shedLevers, []);
});

test('downclocking needs every span including present, and faster clocks rebase at scale >= 1', () => {
    for (const slowPresent of [true, false]) {
        const c = fixture();
        c.drive(3050, { frameMs: 2 });
        const slow = c.drive(11000, { frameMs: 4, spans: { ...spans(2), present: slowPresent ? 0.5 : 0.25 },
            records: 1100, lights: 90 });
        assert.deepEqual(slow.shedLevers, slowPresent ? [] : ['pace30']);
        if (!slowPresent) continue;
        assert.equal(slow.clockScale, 2);
        assert.equal(slow.dutyNorm, 0.12);
        const newWork = c.drive(6000, { frameMs: 4, spans: spans(1.5), records: 1200 });
        assert.ok(Math.abs(newWork.clockScale - 1.5) < 1e-9, 'the present pass reads the clock across a workload change');
        assert.equal(c.drive(3000, { frameMs: 1, spans: spans(0.5), records: 1200 }).clockScale, 1);
    }
});

test('an exact 15% clock shift is included despite sliding sum roundoff', () => {
    const c = fixture();
    c.drive(3050, { frameMs: 2.4 });
    const shifted = c.drive(11000, { frameMs: 2.76, spans: spans(1.15) });
    assert.ok(Math.abs(shifted.clockScale - 1.15) < 1e-10);
    assert.deepEqual(shifted.shedLevers, []);
});

test('another target never proves a slower clock; the same one does through any load change', () => {
    for (const [scale, targets] of [
        [1, [{ width: 1200 }, { height: 600 }, { zoom: 2 }, { featureMask: 15 }, { quality: 1 }]],
        [2, [{ records: 1101 }, { lights: 89 }]],
    ]) for (const changes of targets) {
        const c = fixture();
        c.drive(3050, { frameMs: 2 });
        assert.equal(c.drive(6000, { frameMs: 4, spans: spans(2), ...changes }).clockScale, scale, JSON.stringify(changes));
    }
});

test('an upclock during a workload change drops the scale of the slow clock', () => {
    // Present costs half as much again once the clock is back, on any workload.
    for (const changes of [{ records: 1300 }, { lights: 150 }, { records: 1300, zoom: 2 }, { quality: 1 }]) {
        const c = fixture();
        c.drive(3050, { frameMs: 2 });
        assert.equal(c.drive(3000, { frameMs: 4, spans: spans(2) }).clockScale, 2);
        const up = c.drive(6000, { frameMs: 2.8, spans: { scene0: 2.2, bloom: 0.35, present: 0.25 }, ...changes });
        assert.equal(up.clockScale, 1, JSON.stringify(changes));
        assert.ok(Math.abs(up.dutyNorm - 0.168) < 1e-9, 'the duty is no longer halved');
    }
    // A scale the new target still shows is kept, never raised.
    const c = fixture();
    c.drive(3050, { frameMs: 2 });
    c.drive(3000, { frameMs: 4, spans: spans(2) });
    assert.equal(c.drive(4000, { frameMs: 4, spans: spans(3), quality: 1 }).clockScale, 2);
});

test('records and lights may oscillate without restarting the duty window or its timers', () => {
    const c = fixture();
    const busy = { frameMs: 5 };
    c.drive(2050, busy);
    let state;
    for (let i = 0; i < 6; i++) {
        state = c.drive(1000, { ...busy, lights: i % 2 ? 100 : 60, records: i % 2 ? 1000 : 1200 });
        if (i === 5) break;
        assert.ok(state.sampleCount >= 32, 'the window stays full');
        assert.ok(Math.abs(state.dutyNorm - 0.3) < 1e-9);
        assert.deepEqual(state.shedLevers, []);
    }
    assert.deepEqual(state.shedLevers, ['pace30'], 'shed after 6 s over, however often the load moved');
});

test('a couple of lights is no new workload', () => {
    // 2 -> 4 lights is within the absolute tolerance, 2 -> 5 is not. Only the
    // latter restarts the clock comparison, which then trusts present alone.
    for (const [lights, scale] of [[4, 1], [5, 2]]) {
        const c = fixture();
        c.drive(3050, { lights: 2 });
        const spansNow = { ...spans(), present: 0.5 };
        assert.equal(c.drive(3000, { lights, spans: spansNow }).clockScale, scale, `${lights} lights`);
    }
});

test('spans under the timestamp quantum neither hide nor fake a clock shift', () => {
    const tiny = { wind: 0.0655, ripples: 0, bloom: 0.02, shafts: 0.13 };
    const c = fixture();
    c.drive(3050, { frameMs: 2, spans: { scene0: 1.5, present: 0.1, ...tiny } });
    const slow = c.drive(11000, { frameMs: 4, spans: { scene0: 3, present: 0.2, ...tiny } });
    assert.ok(Math.abs(slow.clockScale - 2) < 1e-9);
    assert.deepEqual(slow.shedLevers, []);
    // A flat present still vetoes, however short it is.
    const flat = fixture();
    flat.drive(3050, { frameMs: 2, spans: { scene0: 1.5, present: 0.1, ...tiny } });
    assert.equal(flat.drive(3000, { frameMs: 4, spans: { scene0: 3, present: 0.1, ...tiny } }).clockScale, 1);
});

test('pace30 leaves the clock reference intact and ignores the first second after shedding', () => {
    const c = fixture();
    assert.deepEqual(c.drive(8000).shedLevers, []);
    assert.deepEqual(c.drive(50).shedLevers, ['pace30']);
    assert.equal(c.drive(950, { frameMs: 90 }).sampleCount, 0);
    const paced = c.drive(12000, { submittedFps: 30, frameMs: 6, spans: spans(2) });
    assert.equal(paced.clockScale, 2);
    assert.equal(paced.dutyNorm, 0.09);
    assert.equal(paced.measuredGain.pace30, 2);
    assert.deepEqual(paced.shedLevers, ['pace30']);
});

test('shedding effects takes no credit for the World pacing itself down', () => {
    const c = fixture();
    const busy = { frameMs: 6 };
    assert.deepEqual(c.drive(8050, busy).shedLevers, ['pace30']);
    assert.deepEqual(c.drive(9050, busy).shedLevers, ['pace30', 'effects']);
    // Sheds a third of the frame just as ambient pacing halves the frames.
    const settled = c.drive(4000, { frameMs: 4, submittedFps: 30, quality: 1, records: 700, lights: 60 });
    assert.equal(settled.measuredGain.effects, 1.5, 'not 3');
    assert.equal(settled.dutyNorm, 0.12);
});

test('a load change before a gain resolves drops it, and an unmeasured lever still recovers', () => {
    const c = fixture();
    const z2 = { zoom: 2, frameMs: 6, submittedFps: 30 };
    assert.deepEqual(c.drive(8050, z2).shedLevers, ['zoomScale']);
    const scaled = { ...z2, fxDivisor: 2, width: 1234, height: 677 };
    const settled = c.drive(6000, { ...scaled, frameMs: 1, records: 400 });
    assert.equal(settled.measuredGain.zoomScale, undefined);
    assert.equal(settled.dutyNorm, 0.03);
    assert.deepEqual(c.drive(20000, { ...scaled, frameMs: 1, records: 400 }).shedLevers, []);
});

test('the cached ground keeps the clock reference, and losing the cache drops its lever', () => {
    const cached = { terrainCacheAvailable: true, submittedFps: 30, frameMs: 6 };
    const saved = { scene0: 0.4, bloom: 0.25, present: 0.25 };
    const shed = () => {
        const c = fixture();
        assert.deepEqual(c.drive(8050, cached).shedLevers, ['terrainCadence']);
        return c;
    };
    const c = shed();
    const settled = c.drive(3100, { ...cached, frameMs: 4, spans: saved });
    assert.deepEqual([settled.measuredGain.terrainCadence, settled.clockScale], [1.5, 1]);
    // The first window after the step already compares with the reference from before it.
    const slow = shed().drive(4000, { ...cached, frameMs: 8, spans: { scene0: 0.8, bloom: 0.5, present: 0.5 } });
    assert.equal(slow.clockScale, 2);
    assert.equal(slow.measuredGain.terrainCadence, 1.5);

    for (const resolved of [true, false]) {
        const lost = shed();
        if (resolved) lost.drive(3100, { ...cached, frameMs: 4, spans: saved });
        const dropped = lost.drive(1050, { ...cached, terrainCacheAvailable: false });
        assert.deepEqual([dropped.shedLevers, dropped.terrainCadence, dropped.measuredGain], [[], false, {}]);
        assert.ok(dropped.sampleCount < 32, 'the window restarted');
        const after = lost.drive(3000, { ...cached, terrainCacheAvailable: false, frameMs: 4 });
        assert.deepEqual(after.measuredGain, {}, 'no gain is booked for it');
    }
});

test('a lost cache never blocks the levers shed before it', () => {
    const c = fixture();
    const busy = { zoom: 2, terrainCacheAvailable: true };
    assert.deepEqual(c.drive(26100, busy).shedLevers, order.slice(0, 3));
    const low = { ...busy, terrainCacheAvailable: false, frameMs: 1, submittedFps: 30 };
    assert.deepEqual(c.drive(1050, low).shedLevers, ['pace30', 'zoomScale']);
    assert.deepEqual(c.drive(25000, low).shedLevers, ['pace30']);
    assert.deepEqual(c.drive(25000, low).shedLevers, []);
});

test('unfocused pacing never talks pace30 into recovering', () => {
    const c = fixture();
    c.drive(8050);
    c.drive(3000, { submittedFps: 30 });
    // 4 ms at 20 fps is 8%, but 24% at full pace.
    const unfocused = c.drive(60000, { submittedFps: 20, frameMs: 4 });
    assert.ok(unfocused.dutyNorm < 0.09);
    assert.deepEqual(unfocused.shedLevers, ['pace30']);
    // Refocused: 8.7% at 30 fps still projects to 17%, 6% to 12%.
    assert.deepEqual(c.drive(30000, { submittedFps: 30, frameMs: 2.9 }).shedLevers, ['pace30']);
    assert.deepEqual(c.drive(4000, { submittedFps: 30, frameMs: 2 }).shedLevers, []);
});

test('Z2 will not restore native when the measured gain predicts a relapse', () => {
    const c = fixture();
    const z2 = { zoom: 2, frameMs: 6, submittedFps: 30 };
    assert.deepEqual(c.drive(8050, z2).shedLevers, ['zoomScale']);
    const scaled = c.drive(50000, { ...z2, frameMs: 2, fxDivisor: 2, width: 1234, height: 677 });
    assert.equal(scaled.dutyNorm, 0.06);
    assert.equal(scaled.measuredGain.zoomScale, 3);
    assert.deepEqual(scaled.shedLevers, ['zoomScale']);
});

test('double recovery wait on each quick relapse up to 320 s', () => {
    const c = fixture();
    const busy = { submittedFps: 30, frameMs: 6 };
    assert.deepEqual(c.drive(8050, busy).shedLevers, ['effects']);
    for (const wait of [20, 40, 80, 160, 320, 320]) {
        const settled = c.drive(3000, { ...busy, frameMs: 4 });
        assert.equal(settled.recoveryWaitMs, wait * 1000);
        assert.equal(settled.measuredGain.effects, 1.5);
        const low = { ...busy, frameMs: 2 };
        assert.equal(c.drive(wait * 1000, low).dutyFloor, POST_FX_LEVELS.REDUCED);
        assert.deepEqual(c.drive(2000, low).shedLevers, []);
        assert.deepEqual(c.drive(9000, busy).shedLevers, ['effects']);
    }
});

test('skip unavailable levers and never set a floor beyond REDUCED', () => {
    assert.deepEqual(order, ['pace30', 'zoomScale', 'terrainCadence', 'effects']);
    assert.ok(Object.isFrozen(order));
    for (const changes of [{ zoom: 1 }, { zoom: 2, fxDivisor: 2 }, { zoom: 2, fxScaleEligible: false },
        { zoom: 2.5 }, { zoom: 2, search: '?fxScale=native' }]) {
        const c = fixture({ search: changes.search });
        const s = c.drive(25000, { ...changes, submittedFps: 33, frameMs: 6 });
        assert.equal(s.dutyFloor, POST_FX_LEVELS.REDUCED);
        assert.deepEqual(s.shedLevers, ['effects']);
    }
    const c = fixture();
    const busy = { zoom: 2, terrainCacheAvailable: true };
    assert.deepEqual(c.drive(35050, busy).shedLevers, order);
    c.drive(3000, busy); // measure the effects step before the load subsides
    const low = { ...busy, frameMs: 1 };
    assert.deepEqual(c.drive(25000, low).shedLevers, order.slice(0, -1));
    assert.deepEqual(c.drive(23000, low).shedLevers, order.slice(0, -2));
});

test('timer, backend, QA and simulation gates precede opt-in. Apple and report mode only recommend', () => {
    for (const options of [{ timerSupported: false }, { backend: 'webgl' }, { forcedLevel: 0 },
        { search: '?gpuDuty=0' }, { search: '?sim' }, { search: '?sim&gpuDuty=report' },
        { search: '?quality=0&gpuDuty=1' }, { search: '?postfx=0&gpuDuty=1' }]) {
        const s = fixture(options).drive(10000);
        assert.equal(s.active, false);
        assert.equal(s.sampleCount, 0);
    }
    assert.equal(fixture({ search: '?sim&gpuDuty=1' }).drive(8050).pace30, true);
    for (const options of [{ vendor: 'apple', search: '?gpuDuty=1' }, { search: '?gpuDuty=report' }]) {
        const s = fixture(options).drive(10000);
        assert.equal(s.active && s.reportOnly, true);
        assert.equal(s.dutyNorm, 0.18);
        assert.equal(s.recommendedLever, 'pace30');
        assert.deepEqual(s.shedLevers, []);
    }
});

test('duty pacing only relaxes urgent travel', () => {
    const travel = { fastWalker: true, fastVessel: true };
    assert.equal(ambientFrame(travel), false);
    assert.equal(ambientFrame({ ...travel, dutyPaced: true }), true);
    for (const wake of [{ cameraMoving: true }, { msSinceInput: 5 }, { cometInFlight: true },
        { strikeActive: true }, { momentPlaying: true }]) {
        assert.equal(ambientFrame({ ...travel, dutyPaced: true, ...wake }), false);
    }
});

test('a timestamp arriving between ambient ticks can pace a run or hull while drag still wakes', () => {
    for (const vessel of [true, false]) {
        const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
            gpuWorld: { dutyState: { pace30: false } }, _pointerInputAt: -Infinity,
            _fastWalkerOnScreen: () => !vessel, _fastVesselOnScreen: () => vessel,
            _cameraMovedSinceAmbientFrame: () => false, camera: { dragging: false },
        });
        renderer._noteAmbientFrame();
        assert.equal(renderer._ambientTick(20), false);
        renderer.gpuWorld.dutyState.pace30 = true;
        assert.equal(renderer._ambientTick(30), true);
        renderer.camera.dragging = true;
        assert.equal(renderer._ambientTick(40), false);
    }
});

test('duty scaling can use an eligible native view immediately and respects native capture', () => {
    const canvas = { width: 1200, height: 600 };
    const gpuWorld = { dutyState: { zoomScale: true }, resize() {} };
    const host = { ...worldBackendController, canvas, gpuWorld, worldRendererMode: 'webgpu',
        camera: { zoom: 2, x: 0, y: 0, renderOffsetGpuX: 0, renderOffsetGpuY: 0, motionState: () => ({ settled: true }) } };
    host._fxScaleByDuty = true;
    host._syncFxView(false, false, 0);
    assert.equal(gpuWorld.fxScaleEligible, true);
    assert.equal(gpuWorld.fxView.divisor, 2);
    host._fxScaleDisabled = true;
    host._syncFxView(false, false, 1);
    assert.equal(gpuWorld.fxScaleEligible, false);
    assert.equal(gpuWorld.fxView, null);
});

test('?fxScale=duty hands the scale to the lever both ways; the default never offers it', () => {
    const host = byDuty => {
        const canvas = { width: 1200, height: 600 };
        const gpuWorld = { dutyState: { zoomScale: false }, resize() {} };
        return { ...worldBackendController, canvas, gpuWorld, worldRendererMode: 'webgpu', _fxScaleByDuty: byDuty,
            camera: { zoom: 2, x: 0, y: 0, renderOffsetGpuX: 0, renderOffsetGpuY: 0, motionState: () => ({ settled: true }) } };
    };
    const duty = host(true);
    duty._syncFxView(false, false, 0);
    duty._syncFxView(false, false, 5000);
    assert.equal(duty.gpuWorld.fxView ?? null, null, 'no dwell scales it');
    assert.equal(duty.gpuWorld.fxScaleEligible, true);
    assert.equal(duty._fxScaleWanted(), false, 'a native view may idle');
    duty.gpuWorld.dutyState.zoomScale = true;
    assert.equal(duty._fxScaleWanted(), true);
    assert.equal(duty._syncFxView(false, false, 5016), true);
    assert.equal(duty.gpuWorld.fxView.divisor, 2);
    duty.gpuWorld.dutyState.zoomScale = false;
    duty._syncFxView(false, false, 5032);
    assert.equal(duty.gpuWorld.fxView, null, 'recovery restores the native view');
    duty.gpuWorld = { resize() {} };
    assert.equal(duty._fxScaleWanted(), false, 'WebGL2 has no controller and stays native');

    const auto = host(false);
    auto._syncFxView(false, false, 0);
    assert.equal(auto.gpuWorld.fxScaleEligible, false, 'the dwell cannot shed a lever that is about to be moot');
    auto._syncFxView(false, false, 150);
    assert.equal(auto.gpuWorld.fxView.divisor, 2);
    assert.equal(auto._fxScaleWanted(), true);
});

test('frame health and the lone cloud follow the duty floor', () => {
    const gpuWorld = { qualityLadder: { getState: () => ({ effectiveLevel: 0, lastDecisionReason: 'paced' }), getLevel: () => 0 },
        dutyState: { dutyFloor: POST_FX_LEVELS.REDUCED }, _compositeQualityLevel: POST_FX_LEVELS.MINIMAL };
    const health = () => IsometricRenderer.prototype.frameHealth.call({ gpuWorld }).qualityLevel;
    assert.equal(health(), POST_FX_LEVELS.REDUCED);
    gpuWorld.dutyState.dutyFloor = POST_FX_LEVELS.FULL;
    assert.equal(health(), POST_FX_LEVELS.FULL);
});

test('renderer resets drop stale maps and forced levels immediately disable the floor', () => {
    const gpu = new GpuWorldRendererWebGPU(null, { enabled: false });
    assert.equal(gpu.getDiagnostics().duty.active, false);
    gpu._timer = {};
    gpu.resetGpuDuty('device-adopt');
    const duty = { ...base, epoch: gpu._dutyEpoch };
    const submit = nowMs => gpu._onTimerResult({ frameMs: 6, spans: base.spans, metadata: {
        duty: { ...duty, nowMs, submittedFps: 30 },
    } });
    for (let i = 0; i <= 8000; i += 50) submit(i);
    gpu.prepareFrame();
    assert.equal(gpu._preparedQualityLevel, POST_FX_LEVELS.REDUCED);
    assert.equal(gpu.qualityLadder.getLevel(), POST_FX_LEVELS.FULL);
    gpu.qualityLadder.setOverride(0);
    gpu.prepareFrame();
    assert.equal(gpu._preparedQualityLevel, 0);
    assert.equal(gpu.getDiagnostics().duty.active, false);
    gpu.qualityLadder.setOverride(null);
    gpu.resize(800, 600);
    submit(12000);
    assert.equal(gpu.getDiagnostics().duty.sampleCount, 0);
    assert.equal(gpu.dutyState.resetReason, 'resize');
    gpu._onVisibilityChange();
    assert.equal(gpu.dutyState.resetReason, 'visibility');
    gpu.suspend();
    assert.equal(gpu.dutyState.resetReason, 'suspend');
});

test('RTX bloom calibration keeps the original Apple provenance', () => {
    const { cost, halfScreen } = EFFECT_BUDGET.bloom;
    assert.equal(cost.host, 'Apple M5 Pro');
    assert.match(halfScreen.host, /RTX 5070 Ti/);
    assert.equal(halfScreen.measuredAt, '2026-12-31');
    assert.deepEqual(halfScreen.viewport, [2506, 1396]);
    assert.equal(halfScreen.dpr, 1);
    assert.ok(halfScreen.z1.meanMs > 0 && halfScreen.z2.meanMs > 0);
});
