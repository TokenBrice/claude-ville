import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { bindWorldCanvasHost } from '../../claudeville/src/presentation/WorldCanvasHost.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { createMotionClock, SPEED_RUNGS } from '../../claudeville/src/presentation/character-mode/MotionClock.js';
import { defineMoment, momentPhase } from '../../claudeville/src/presentation/character-mode/EffectStamps.js';
import { VillageDirector } from '../../claudeville/src/presentation/character-mode/VillageDirector.js';
import { FRAME_PACING_INTERVAL_MS, createFramePacing } from '../../claudeville/src/presentation/character-mode/FramePacing.js';

function fixture() {
    return Object.assign(Object.create(IsometricRenderer.prototype), {
        running: true, _worldModeActive: true, _contextLost: false,
        _worldResourceGeneration: 0,
        _lastFrameTime: null, _lastLoopFrameTime: null, _framePacing: createFramePacing(),
        _motionClock: createMotionClock(), motionScale: 0,
        _frameFailureStats: { paused: false, consecutive: 2 },
        _fallbackPrep: null, _worldSwap: null, _performanceSamples: [],
        updates: 0, paints: 0, fpsTicks: 0, envelopes: [], scheduled: 0, signals: 0,
        _fallBackFromWebGpu() {}, _canSkipIdleFrame() { return true; },
        _update() { this.updates++; }, _render() { this.paints++; },
        _recordPerformanceSample() {},
        _recordFrameEnvelope(...args) { this.envelopes.push(args); },
        _trackFps() { this.fpsTicks++; },
        _recordFrameSuccess() { this._frameFailureStats.consecutive = 0; },
        _signalFirstFrame() { this.signals++; },
        _stepFallbackPrep() {},
        _startLoop() { this.scheduled++; },
        _reportFrameFailure(error) { throw error; },
    });
}

test('idle output reuse still updates logical state, FPS, envelope, and failure recovery', () => {
    const renderer = fixture();
    renderer._loop(100);
    assert.equal(renderer.updates, 1, 'retained pixels do not suspend simulation');
    assert.equal(renderer.paints, 0);
    assert.equal(renderer.fpsTicks, 1);
    assert.equal(renderer.envelopes[0][4], null);
    assert.equal(renderer._frameFailureStats.consecutive, 0);
});

test('GPU frames must stage exact inputs rather than use the coarse tableau idle shortcut', () => {
    const renderer = fixture();
    delete renderer._canSkipIdleFrame;
    renderer._idleFrameDirty = false;
    renderer.gpuWorld = { isActive: () => true };
    assert.equal(renderer._canSkipIdleFrame(), false);
});

// FP-2: a static scene with every timed owner present but idle.
function staticSceneFixture(now) {
    const renderer = fixture();
    delete renderer._canSkipIdleFrame;
    Object.assign(renderer, {
        _idleFrameDirty: false,
        camera: { x: 4, y: 5, zoom: 2 },
        _idleLastRenderCamera: { x: 4, y: 5, zoom: 2 },
        agentSprites: new Map(),
        gateTransits: new Map(),
        gateDoorsOpen: false,
        _gateDoorsOpenUntilMs: 0,
        arrivalDeparture: { arrivals: new Map(), dispatches: new Map(), merges: new Map(), sigils: [], completionCues: [], orphanReturns: [] },
        ritualConductor: { rituals: [] },
        particleSystem: { particles: [] },
        _chronicleNextUpdateAt: now + 500,
        villageDirector: {
            scenes: [], _recoveries: new Map(), _pendingBiographyBanners: [], toolEvents: [],
            buildingPresence: new Map([['forge', { updatedAt: now - 1000 }], ['tavern', { updatedAt: now - 2000 }]]),
            presenceExpiryDue: VillageDirector.prototype.presenceExpiryDue,
        },
        harborTraffic: { storageTransfers: new Map(), harborCrates: new Map(), state: { pushEvents: new Map() } },
        atmosphereState: { _frozenDate: new Date(now) },
        _lastAtmosphere: { weather: { type: 'clear', precipitation: 0 } },
        _surfaceWetness: 0,
        assets: {},
    });
    return renderer;
}

test('building presence is state: a populated presence map alone is not a timed transition', () => {
    const now = 1_000_000;
    const renderer = staticSceneFixture(now);
    assert.equal(renderer._hasTimedIdleTransition(now), false);
    assert.equal(renderer._canSkipIdleFrame(now), true, 'the Canvas idle skip fires on a static scene');
    renderer.villageDirector.buildingPresence.get('forge').updatedAt = now - 46_000;
    assert.equal(renderer._hasTimedIdleTransition(now), true, 'an entry past its 45 s TTL is due to expire');
});

test('a resident world skips only after its byte gate confirmed the static scene', () => {
    const now = 1_000_000;
    const renderer = staticSceneFixture(now);
    renderer.gpuWorld = { isActive: () => true, lastFrameReused: false, hasPendingGpuQueries: () => false };
    assert.equal(renderer._canSkipIdleFrame(now), false, 'a frame the gate did not reuse renders');
    renderer.gpuWorld.lastFrameReused = true;
    assert.equal(renderer._canSkipIdleFrame(now), true);
    renderer._idleFrameDirty = true;
    assert.equal(renderer._canSkipIdleFrame(now), false, 'a changed input still renders');
});

test('under reduced motion the live clock is timeless within the painted second', () => {
    const now = 1_000_250;
    const renderer = staticSceneFixture(now);
    renderer.atmosphereState = {};
    renderer._chronicleNextUpdateAt = now + 5000;
    renderer._idleLastRenderClockMs = 1_000_000;
    assert.equal(renderer._hasTimedIdleTransition(now), false);
    assert.equal(renderer._hasTimedIdleTransition(1_000_999), false);
    assert.equal(renderer._hasTimedIdleTransition(1_001_000), true, 'the next second renders');
});

test('a villager standing or chatting repaints once per slow interval, a moving one every frame', () => {
    const now = 1_000_000;
    const renderer = staticSceneFixture(now);
    const sprite = { agent: { isDeparted: false }, moving: false, chatting: false, chatPartner: null };
    renderer.agentSprites.set('a', sprite);
    assert.equal(renderer._hasTimedIdleTransition(now), true, 'never painted yet');
    renderer._idleLastRenderAtMs = now;
    for (const chatting of [false, true]) {
        Object.assign(sprite, { chatting, chatPartner: chatting ? {} : null });
        assert.equal(renderer._hasTimedIdleTransition(now + 249), false);
        assert.equal(renderer._canSkipIdleFrame(now + 249), true);
        assert.equal(renderer._hasTimedIdleTransition(now + 250), true, 'its own timers show within the interval');
    }
    for (const key of ['moving', '_archiveAnim']) {
        sprite[key] = true;
        assert.equal(renderer._hasTimedIdleTransition(now + 1), true, key);
        sprite[key] = false;
    }
    renderer.agentSprites.clear();
    assert.equal(renderer._hasTimedIdleTransition(now + 400), false, 'an empty village stays still');
    renderer.villageDirector.toolEvents.push({ ts: now });
    assert.equal(renderer._hasTimedIdleTransition(now + 249), false, 'recent tool events are history, not motion');
    assert.equal(renderer._hasTimedIdleTransition(now + 250), true);
});

for (const key of ['_firstFrameReason', '_revealSnapshotPending', '_idleFrameDirty', '_forceFreshGpuOutput', '_worldSwap', '_contextLost']) {
    test(`${key} always requires fresh GPU output`, () => {
        const renderer = fixture();
        renderer._idleFrameDirty = false;
        assert.equal(renderer._requiresFreshGpuOutput(), false);
        renderer[key] = true;
        assert.equal(renderer._requiresFreshGpuOutput(), true);
    });
}

test('pending GPU queries require a fresh output independently of logical motion', () => {
    const renderer = fixture();
    renderer._idleFrameDirty = false;
    let pending = false;
    renderer.gpuWorld = { hasPendingGpuQueries: () => pending };
    assert.equal(renderer._requiresFreshGpuOutput(), false);
    assert.equal(renderer._pendingIdleResourceWork(), false);
    pending = true;
    assert.equal(renderer._requiresFreshGpuOutput(), true);
    assert.equal(renderer._pendingIdleResourceWork(), true);
    pending = false;
    assert.equal(renderer._requiresFreshGpuOutput(), false);
    assert.equal(renderer._pendingIdleResourceWork(), true, 'completion admits one resource-settling frame');
    assert.equal(renderer._pendingIdleResourceWork(), false);
});

function initialPaintFixture(clock) {
    const renderer = fixture();
    renderer._firstFrameReason = 'boot';
    renderer._canSkipIdleFrame = () => false;
    renderer._render = function (_dt, allowWait = false) {
        if (allowWait && clock.now < clock.deadline) return false;
        this.paints++;
        return true;
    };
    return renderer;
}

test('a withheld initial paint keeps logical work and RAF alive, paints by deadline, then never holds again', () => {
    const clock = { now: 0, deadline: 250 };
    const renderer = initialPaintFixture(clock);
    renderer._loop(0);
    clock.now = 249;
    renderer._loop(249);
    assert.equal(renderer.paints, 0);
    assert.equal(renderer.signals, 0, 'a retained blank surface is not a first-frame presentation');
    assert.equal(renderer.updates, 2);
    assert.equal(renderer.fpsTicks, 2);
    assert.equal(renderer.scheduled, 2, 'the matching lookup never stalls RAF retries');
    assert.equal(renderer.envelopes.length, 2);
    assert.equal(renderer._frameFailureStats.consecutive, 0, 'a hold is not a failed frame');
    clock.now = 250;
    renderer._loop(266);
    assert.equal(renderer.paints, 1);
    assert.equal(renderer.signals, 1);
    // A subsequent cache read is not allowed to hold an already-presented
    // world, even if the boot reveal is still waiting for its band snapshot.
    clock.deadline = 1000;
    clock.now = 266;
    renderer._loop(283);
    assert.equal(renderer.paints, 2);
    assert.equal(renderer.scheduled, 4);
});

test('renderNow paints without waiting on an initial terrain read and disables later holds', () => {
    const renderer = initialPaintFixture({ now: 0, deadline: 250 });
    renderer.camera = { x: 0, y: 0, zoom: 1 };
    renderer._idleLastRenderCamera = {};
    renderer._lastAtmosphere = {};
    assert.equal(renderer.renderNow(), false, 'a covered World without its terrain leaves the bake to the loop');
    assert.equal(renderer.paints, 0);
    renderer.terrainCache = {};
    assert.equal(renderer.renderNow(), true);
    assert.equal(renderer.paints, 1);
    assert.equal(renderer.signals, 1);
    renderer._loop(16);
    assert.equal(renderer.paints, 2, 'a later loop cannot hold output that renderNow already presented');
});

test('resume frames never wait on the initial terrain-read budget', () => {
    const renderer = initialPaintFixture({ now: 0, deadline: 250 });
    renderer._firstFrameReason = 'resume';
    renderer._loop(0);
    assert.equal(renderer.paints, 1);
    assert.equal(renderer.signals, 1);
    assert.equal(renderer.scheduled, 1);
});

test('a Dashboard-first return cannot hold its first World paint while boot is still armed', () => {
    const renderer = initialPaintFixture({ now: 0, deadline: 250 });
    renderer._firstFrameReason = 'boot-pending';
    renderer._stopLoop = () => {};
    renderer._suspendWorldModeResources = () => {};
    renderer._beginWorldModeResume = () => {};
    renderer.setWorldModeActive(false);
    renderer.setWorldModeActive(true);
    renderer._loop(0);
    assert.equal(renderer.paints, 1);
    assert.equal(renderer.signals, 1);
    assert.equal(renderer.scheduled, 1);
});

// FP-1a: the 60 fps cap. rAF ticks of a 240 Hz panel.
const VSYNC_240 = 1000 / 240;

test('a tick the 60 fps cap holds only re-arms RAF: no update, clock, envelope or FPS sample', () => {
    const renderer = fixture();
    renderer.motionScale = 1;
    renderer.worldRendererMode = 'canvas';
    renderer._loop(0);
    const after = {
        updates: renderer.updates, fps: renderer.fpsTicks, envelopes: renderer.envelopes.length,
        clock: renderer._motionClock.elapsedMs, lastFrameTime: renderer._lastFrameTime,
    };
    assert.equal(after.updates, 1);
    for (const tick of [1, 2, 3]) {
        renderer._loop(tick * VSYNC_240);
        assert.equal(renderer.scheduled, 1 + tick, 'every held tick re-arms RAF');
    }
    assert.deepEqual({
        updates: renderer.updates, fps: renderer.fpsTicks, envelopes: renderer.envelopes.length,
        clock: renderer._motionClock.elapsedMs, lastFrameTime: renderer._lastFrameTime,
    }, after);
    renderer._loop(4 * VSYNC_240);
    assert.equal(renderer.updates, 2, 'the fourth 240 Hz tick renders');
    assert.equal(renderer.envelopes.length, 2);
});

test('the ladder hears the paced interval, never the panel refresh', () => {
    const renderer = fixture();
    const intervals = [];
    renderer.gpuWorld = { notePresentInterval: intervalMs => intervals.push(intervalMs) };
    for (let tick = 0; tick <= 12; tick++) renderer._loop(tick * VSYNC_240);
    assert.equal(renderer.updates, 4);
    assert.deepEqual(intervals.map(ms => Math.round(ms * 1000) / 1000), [16.667, 16.667, 16.667]);
    assert.ok(Math.abs(intervals[0] - FRAME_PACING_INTERVAL_MS) < 1e-9);
});

// FP-1b: the renderer's own ambient verdict, judged after each frame.
function ambientFixture() {
    const renderer = fixture();
    renderer.motionScale = 1;
    renderer._ambientHint = false;
    renderer._ambientCamera = { x: NaN, y: NaN, zoom: NaN };
    renderer._pointerInputAt = -Infinity;
    renderer._visibleSortedSprites = [];
    renderer.camera = { x: 10, y: 20, zoom: 2 };
    renderer.arrivalDeparture = { dispatches: new Map(), merges: new Map(), orphanReturns: [] };
    return renderer;
}

function renderedOver(renderer, fromMs, toMs, hz = 240) {
    const before = renderer.updates;
    for (let tick = Math.ceil(fromMs * hz / 1000); tick * 1000 / hz < toMs; tick++) renderer._loop(tick * 1000 / hz);
    return renderer.updates - before;
}

test('ordinary walkers and errands stay ambient at every speed, only urgent runs restore 60', () => {
    const renderer = ambientFixture();
    assert.ok(renderedOver(renderer, 0, 1000) <= 32, 'ambient-only frames pace at 30 fps');
    const walker = { moving: true, _gaitSpeed: SPEED_RUNGS[0] };
    renderer._visibleSortedSprites.push(walker);
    assert.ok(renderedOver(renderer, 1000, 2000) <= 32, 'a stroller stays ambient');
    walker._gaitSpeed = SPEED_RUNGS[SPEED_RUNGS.length - 1];
    const walking = renderedOver(renderer, 2000, 3000);
    assert.equal(walking, 30);
    walker._running = true;
    walker._urgentRunDue = () => false;
    assert.equal(renderedOver(renderer, 3000, 4000), 30);
    walker._urgentRunDue = now => Number.isFinite(now);
    renderer._noteAmbientFrame();
    assert.equal(renderedOver(renderer, 4000, 5000), 60);
    walker._running = false;
    renderer._noteAmbientFrame();
    assert.equal(renderedOver(renderer, 5000, 6000), 30);
});

test('pointer input, camera easing, a comet, a strike and a playing moment each hold 60 fps', () => {
    const causes = {
        pointer: r => { r._pointerInputAt = 2500; },
        camera: r => { r.camera._directorGlide = {}; },
        drag: r => { r.camera.dragging = true; },
        pan: r => { r.camera._panKeys = new Set(['ArrowLeft']); },
        momentum: r => { r.camera._momentum = {}; },
        hull: r => { r._fastVesselOnScreen = () => true; },
        follow: r => { r.camera.x += 1; },
        comet: r => { r.arrivalDeparture.dispatches.set('child', {}); },
        strike: r => { r._frameStrikeActive = true; },
        moment: () => { momentPhase(10, defineMoment('minor')); },
    };
    for (const [name, apply] of Object.entries(causes)) {
        const renderer = ambientFixture();
        assert.ok(renderedOver(renderer, 0, 2000) <= 62, name);
        // Each cause is re-applied every frame: follow moves the camera, a
        // moment resolves its phase as it draws.
        const update = renderer._update;
        renderer._update = function (...args) { apply(this); return update.apply(this, args); };
        apply(renderer);
        renderer._noteAmbientFrame();
        const rendered = renderedOver(renderer, 2000, 3000);
        assert.ok(rendered >= 59, `${name} holds 60 fps (${rendered})`);
    }
});

function installGlobal(t, key, value) {
    const previous = globalThis[key];
    globalThis[key] = value;
    t.after(() => {
        if (previous === undefined) delete globalThis[key];
        else globalThis[key] = previous;
    });
}

test('visible unfocused scenes pace at 20 fps, with focused and active overrides and full hidden suspension', t => {
    installGlobal(t, 'document', { visibilityState: 'visible', hasFocus: () => false });
    const renderer = ambientFixture();
    const intervals = [];
    renderer.gpuWorld = { notePresentInterval: ms => intervals.push(ms) };
    renderer._ambientHint = true;
    renderer._ambientCamera = { ...renderer.camera };
    renderer._loop(0);
    for (const [mode, expected] of [['auto', 20], ['focused', 30], ['active', 60]]) {
        renderer.pacingMode = mode;
        const start = renderer._framePacing.lastRenderMs;
        assert.equal(renderedOver(renderer, start + 1, start + 1001), expected);
        assert.equal(renderer._framePacing.targetFps, expected);
        assert.equal(renderer._framePacing.ambient, expected < 60);
    }
    assert.ok(intervals.every(ms => ms === FRAME_PACING_INTERVAL_MS));
    renderer.pacingMode = 'auto';
    renderer.camera.dragging = true;
    assert.equal(renderedOver(renderer, 3001, 4001), 60);
    document.visibilityState = 'hidden';
    assert.equal(renderedOver(renderer, 5000, 6000), 0);
});

test('20 fps updates repay ordinary jitter under the 50 ms clamp and drop debt on stalls and focus changes', t => {
    installGlobal(t, 'document', { hasFocus: () => false });
    let now = 1000;
    t.mock.method(performance, 'now', () => now);
    const renderer = ambientFixture();
    renderer._ambientHint = true;
    renderer._ambientCamera = { ...renderer.camera };
    const steps = [];
    renderer._update = dt => steps.push(dt);
    const tick = ms => renderer._loop(now += ms);
    for (const gap of [0, 55, 45, 60, 500, 30, 55]) tick(gap);
    renderer.pacingMode = 'focused';
    tick(33);
    assert.deepEqual(steps, [16, 50, 50, 50, 50, 30, 50, 33]);
    assert.equal(renderer._framePacing.simulationCarryMs, 0);
});

test('focus and accepted World keys wake one sleeping frame and unbinding removes the listeners', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let focused = false;
    let now = 1000;
    let rafs = 0;
    installGlobal(t, 'document', { hasFocus: () => focused });
    installGlobal(t, 'window', new EventTarget());
    installGlobal(t, 'requestAnimationFrame', () => ++rafs);
    t.mock.method(performance, 'now', () => now);
    const renderer = ambientFixture();
    delete renderer._startLoop;
    renderer.canvas = new EventTarget();
    renderer.setReadMode = () => {};
    renderer.camera.setPanKey = () => {};
    renderer._bindWorldInput(renderer.canvas);
    renderer._ambientHint = true;
    renderer._ambientCamera = { ...renderer.camera };
    Object.assign(renderer._framePacing, { lastRenderMs: now, refreshMs: VSYNC_240, refreshAtMs: now });
    renderer.frameId = null;
    renderer._startLoop();
    assert.equal(renderer.frameId, -1);
    focused = true;
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
    t.mock.timers.tick(100);
    assert.equal(rafs, 1);
    renderer._loop(now += 33);
    assert.equal(renderer._framePacing.targetFps, 30);
    assert.equal(renderer.frameId, -1);
    const press = code => window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { code }));
    press('KeyZ');
    assert.equal(rafs, 1);
    press('ArrowLeft');
    assert.equal(rafs, 2);
    renderer._loop(now += 34);
    assert.equal(renderer.frameId, -1);
    renderer._unbindWorldInput();
    window.dispatchEvent(new Event('focus'));
    press('ArrowLeft');
    assert.equal(rafs, 2);
    renderer._stopLoop();
});

test('same-size resize and DPR notifications invalidate refresh without losing work history', t => {
    const canvas = Object.assign(new EventTarget(), {
        getContext: () => ({}), style: {},
        parentElement: { clientWidth: 1280, clientHeight: 720, querySelector: () => null },
    });
    const media = new EventTarget();
    installGlobal(t, 'window', Object.assign(new EventTarget(), { matchMedia: () => media, devicePixelRatio: 1 }));
    installGlobal(t, 'document', Object.assign(new EventTarget(), { getElementById: () => canvas }));
    installGlobal(t, 'ResizeObserver', class { observe() {} disconnect() {} });
    const renderer = fixture();
    const host = bindWorldCanvasHost({ getRenderer: () => renderer });
    const pacing = renderer._framePacing;
    for (const [target, event] of [[window, 'resize'], [media, 'change']]) {
        Object.assign(pacing, { refreshMs: 4, refreshAtMs: 100, workSamples: 42, carryMs: 2 });
        target.dispatchEvent(new Event(event));
        assert.deepEqual([pacing.refreshMs, pacing.refreshAtMs, pacing.workSamples, pacing.carryMs], [null, null, 42, 2]);
    }
    host.dispose();
    pacing.refreshMs = 4;
    window.dispatchEvent(new Event('resize'));
    media.dispatchEvent(new Event('change'));
    assert.equal(pacing.refreshMs, 4);
});

test('a stopped loop forgets its cadence: the first tick after a restart renders at once', () => {
    const renderer = fixture();
    renderer._loop(1000);
    renderer._loop(1004);
    assert.equal(renderer.updates, 1);
    renderer._stopLoop();
    renderer._loop(1008);
    assert.equal(renderer.updates, 2);
});

test('the loop sleeps between frames, wakes for input, and a stop cancels the sleep', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let nowMs = 0;
    let rafs = 0;
    t.mock.method(performance, 'now', () => nowMs);
    const raf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = () => ++rafs;
    t.after(() => { globalThis.requestAnimationFrame = raf; });
    const renderer = ambientFixture();
    delete renderer._startLoop;
    renderer.frameId = null;
    const tick = index => { nowMs = index * VSYNC_240; renderer.frameId = null; renderer._loop(nowMs); };
    for (let index = 0; index <= 8; index++) tick(index);
    const armed = rafs;
    assert.notEqual(renderer.frameId, null, 'a sleeping loop still reads as pending');
    assert.equal(renderer.frameId, -1);
    renderer._pointerInputAt = nowMs += 14;
    renderer._wakeLoop();
    assert.equal(rafs, armed + 1, 'input arms the next tick at once');
    t.mock.timers.tick(100);
    assert.equal(rafs, armed + 1, 'the cancelled sleep arms nothing');
    for (let index = 13; index <= 40 && renderer.frameId !== -1; index++) tick(index);
    assert.equal(renderer.frameId, -1);
    const before = rafs;
    renderer._stopLoop();
    t.mock.timers.tick(100);
    assert.equal(renderer.frameId, null);
    assert.equal(rafs, before);
});

test('a stationary village tour dwell does not block idle skipping', () => {
    const renderer = staticSceneFixture(1000000);
    renderer.camera._villageTour = { dwellUntil: 1005000 };
    assert.equal(renderer._canSkipIdleFrame(1000000), true);
    renderer.camera._directorGlide = { owner: 'village-tour' };
    assert.equal(renderer._canSkipIdleFrame(1000000), false);
});

test('the same outstanding incident keeps its scene ID between updates', () => {
    const director = Object.assign(Object.create(VillageDirector.prototype), { scenes: [], _buildingFor: () => null });
    for (const field of ['lastSessionActivity', 'lastActive', 'awaitingSince']) {
        const agent = { id: 'sam', status: AgentStatus.WAITING_ON_USER, [field]: 123 };
        const agents = director._agentSnapshots({ agentSprites: new Map([[agent.id, { agent }]]) });
        const [first] = director._incidentScenes(agents, 500);
        assert.equal(first.startedAt, 123);
        assert.equal(director._incidentScenes(agents, 1000)[0].id, first.id);
    }
});
