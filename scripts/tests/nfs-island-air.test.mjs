import assert from 'node:assert/strict';
import test from 'node:test';

import { AmbientAudioController } from '../../claudeville/src/presentation/shared/AmbientAudioController.js';
import { BaseLayer } from '../../claudeville/src/presentation/shared/audio/layers/BaseLayer.js';
import { AudioEngine } from '../../claudeville/src/presentation/shared/audio/AudioEngine.js';
import { IslandAir, airCrossfadeGains } from '../../claudeville/src/presentation/shared/audio/IslandAir.js';
import { NoisePool, SampleBank } from '../../claudeville/src/presentation/shared/audio/SampleBank.js';
import { createInstrument } from '../../claudeville/src/presentation/shared/audio/music/Instruments.js';
import { TopBar } from '../../claudeville/src/presentation/shared/TopBar.js';

function setGlobal(t, name, value) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
    });
}

const settle = () => new Promise(resolve => setImmediate(resolve));

function param() {
    return {
        value: 0,
        setValueAtTime(value) { this.value = value; },
        setTargetAtTime(value) { this.value = value; },
        linearRampToValueAtTime(value) { this.value = value; },
        setValueCurveAtTime(curve) { this.value = curve.at(-1); },
        cancelScheduledValues() {},
        cancelAndHoldAtTime() {},
    };
}

function node(fields = {}) {
    const outputs = new Set();
    return {
        outputs,
        gain: param(), pan: param(), frequency: param(), Q: param(),
        connect(next) { outputs.add(next); return next; },
        disconnect(next) { if (next) outputs.delete(next); else outputs.clear(); },
        ...fields,
    };
}

// A browser-like context: `state` lives on the prototype and every change is
// asynchronous and announced, as in Web Audio.
class FakeContext extends EventTarget {
    static last = null;
    #state = 'suspended';
    currentTime = 0;
    sampleRate = 48000;
    resumes = 0;
    suspends = 0;
    analysers = 0;
    refuses = false;

    constructor(options) {
        super();
        this.options = options;
        FakeContext.last = this;
    }

    get state() { return this.#state; }

    getOutputTimestamp() { return { contextTime: 5, performanceTime: 5000 }; }

    async #to(state) {
        await null;
        if (this.#state === state) return;
        this.#state = state;
        this.dispatchEvent(new Event('statechange'));
    }

    resume() {
        this.resumes++;
        return this.refuses ? new Promise(() => {}) : this.#to('running');
    }

    suspend() { this.suspends++; return this.#to('suspended'); }
    close() { return this.#to('closed'); }
    createGain() { return node(); }
    createStereoPanner() { return node(); }
    createAnalyser() { this.analysers++; return node({ getFloatTimeDomainData(data) { data.fill(0.5); } }); }
}
const realState = context => Object.getOwnPropertyDescriptor(FakeContext.prototype, 'state').get.call(context);

// The engine on that context, with the few graph nodes these tests reach.
async function startedEngine(t, makeEngine = () => new AudioEngine()) {
    // Before anything arms a timer: a real one could not be cleared later.
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    let clock = 0;
    t.mock.method(performance, 'now', () => clock);
    setGlobal(t, 'window', Object.assign(new EventTarget(), { AudioContext: FakeContext }));
    const engine = makeEngine();
    t.mock.method(engine, '_buildGraph', () => {
        engine.fadeGain = node();
        engine.volumeGain = node();
        engine.bedGate = node();
        engine._buses.set('cue', node());
        engine._groups.set('music', node());
    });
    t.after(() => engine.dispose());
    assert.equal(await engine.ensureContext(), true);
    return {
        engine,
        context: engine.context,
        async pass(ms) {
            for (let left = ms; left > 0; left -= 250) {
                clock += Math.min(250, left);
                t.mock.timers.tick(Math.min(250, left));
                await settle();
            }
        },
    };
}

test('the crossfade ends are exactly 0, so no convolver is kept for a gain of 6e-17', () => {
    assert.deepEqual(airCrossfadeGains(0), { day: 1, night: 0 });
    assert.deepEqual(airCrossfadeGains(1), { day: 0, night: 1 });
    assert.deepEqual(airCrossfadeGains(-1), { day: 1, night: 0 });
    assert.deepEqual(airCrossfadeGains(2), { day: 0, night: 1 });
    assert.deepEqual(airCrossfadeGains(NaN), { day: 1, night: 0 });
    const { day, night } = airCrossfadeGains(0.5);
    assert.ok(Math.abs(day - night) < 1e-12 && Math.abs(day * day + night * night - 1) < 1e-12);
});

function islandAir(phase, timers) {
    const context = {
        currentTime: 0, sampleRate: 48000,
        createGain: () => node(), createBiquadFilter: () => node(), createConvolver: () => node(),
    };
    const air = new IslandAir(context, { bake: async () => false }, { phase, timers });
    const convolving = () => ['day', 'night'].filter(mood => air._highpass.outputs.has(air._convolvers[mood]));
    return { air, convolving };
}

test('one convolver runs by day and one by night; both only while they cross', () => {
    let cut = null;
    const timers = { setTimeout: (fn) => { cut = fn; return 1; }, clearTimeout: () => { cut = null; } };
    const { air, convolving } = islandAir('day', timers);
    assert.deepEqual(convolving(), ['day']);
    air.setPhase('night');
    assert.deepEqual(convolving(), ['day', 'night'], 'the crossfade needs both');
    cut();
    assert.deepEqual(convolving(), ['night'], 'the day convolver stops for the night');

    assert.deepEqual(islandAir('night', timers).convolving(), ['night']);

    air.setPhase('day');
    air.settle();
    assert.deepEqual(convolving(), ['day'], 'a settled glide leaves one at once');
    assert.equal(cut, null, 'and no timer');
});

test('a silent engine suspends its context after 10 s, still reads running, and a voice resumes it', async (t) => {
    const { engine, context, pass } = await startedEngine(t);
    assert.equal(context.options.latencyHint, 'balanced');
    const states = [];
    context.addEventListener('statechange', () => states.push(context.state));
    engine.start();

    const cue = engine.connectVoice(node());
    await pass(20_000);
    assert.equal(realState(context), 'running', 'a ringing voice keeps the clock');
    cue.dispose();
    await pass(9_000);
    assert.equal(realState(context), 'running', 'its tail has time to fade');
    await pass(12_000);
    assert.equal(realState(context), 'suspended');
    assert.equal(engine.idle, true);
    assert.equal(engine.running, true, 'idle is still on');
    assert.equal(context.state, 'running');
    assert.deepEqual(context.getOutputTimestamp(), { contextTime: 0, performanceTime: 0 });
    assert.equal(context.suspends, 1);

    const resumes = context.resumes;
    engine.connectVoice(node()).dispose();
    assert.equal(context.resumes, resumes + 1, 'resumed in the same turn as the cue');
    await settle();
    assert.equal(realState(context), 'running');
    assert.equal(engine.idle, false);
    assert.equal(context.getOutputTimestamp().contextTime, 5);
    assert.ok(states.every(state => state === 'running'), 'no listener ever saw it leave running');

    await pass(21_000);
    assert.equal(engine.idle, true, 'and it rests again');
});

test('a playing band is never idle until it is muted; unmuting resumes it at once', async (t) => {
    const { engine, context, pass } = await startedEngine(t);
    engine.start();
    engine.transport.register({ name: 'band', schedule() {} });
    await pass(60_000);
    assert.equal(realState(context), 'running');

    engine.setVolumeStep(0);
    await pass(1_500);
    assert.equal(realState(context), 'suspended');
    assert.equal(engine.running, true);

    const resumes = context.resumes;
    engine.setVolumeStep(4);
    assert.equal(context.resumes, resumes + 1);
    await settle();
    assert.equal(realState(context), 'running');
    await pass(60_000);
    assert.equal(realState(context), 'running');
});

test('leaving while idle reads as suspended and says so; coming back resumes', async (t) => {
    const { engine, context, pass } = await startedEngine(t);
    engine.start();
    await pass(12_000);
    assert.equal(engine.idle, true);
    const states = [];
    context.addEventListener('statechange', () => states.push(context.state));
    await engine.suspend();
    assert.deepEqual(states, ['suspended']);
    assert.equal(engine.running, false);
    assert.equal(await engine.ensureContext(), true);
    assert.equal(realState(context), 'running');

    // The page is hidden while a cue is still reopening the idle context.
    engine.start();
    await pass(12_000);
    engine.connectVoice(node()).dispose();
    await engine.suspend();
    assert.equal(realState(context), 'suspended', 'the late resume does not leave it running');
    assert.equal(engine.running, false);
});

test('a refused resume gives the true state back to whoever watches the context', async (t) => {
    const { engine, context, pass } = await startedEngine(t);
    engine.start();
    await pass(12_000);
    assert.equal(engine.idle, true);
    context.refuses = true;
    const states = [];
    context.addEventListener('statechange', () => states.push(context.state));
    engine.connectVoice(node()).dispose();
    await pass(1_250);
    assert.deepEqual(states, ['suspended']);
    assert.equal(engine.running, false);
});

test('the controller keeps playing Signals through idle, without re-arming or restarting', async (t) => {
    setGlobal(t, 'document', Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true }));
    let controller;
    const { engine, context, pass } = await startedEngine(t, () => {
        controller = new AmbientAudioController();
        t.after(() => controller.destroy());
        return controller.engine;
    });
    t.mock.method(controller.cues.kit, 'playAwaken', () => false);
    controller.setPreset('signals', { fromUser: true });
    await controller._activation;
    assert.equal(controller.soundView().soundState, 'playing');

    const activate = t.mock.method(controller, '_activate');
    await pass(25_000);
    assert.equal(realState(context), 'suspended');
    assert.equal(engine.idle, true);
    assert.equal(controller.soundView().soundState, 'playing');
    assert.equal(controller.unlockArmed, false);
    const resumes = context.resumes;
    assert.equal(controller._debugSnapshot().rms, 0);
    assert.equal(engine.rms(), 0);
    assert.equal(context.analysers, 0);
    assert.equal(context.resumes, resumes);

    engine.connectVoice(node()).dispose();
    await settle();
    assert.equal(realState(context), 'running');
    assert.equal(controller.soundView().soundState, 'playing');
    assert.equal(activate.mock.callCount(), 0);

    // The chip still turns an idle engine off with one click.
    await pass(25_000);
    controller.toggleFromUser();
    assert.equal(controller.preset, 'off');
    await pass(1_000);
    assert.equal(context.state, 'suspended');
});

test('the rms analyser exists only once something reads it', async (t) => {
    const { engine, context } = await startedEngine(t);
    engine.start();
    assert.equal(context.analysers, 0);
    assert.equal(engine.rms(), 0.5);
    engine.rms();
    assert.equal(context.analysers, 1);
});

function timedOutBank() {
    const idle = [];
    const bank = new SampleBank(null, {
        idle: fn => idle.push(fn),
        cancelIdle: () => {},
        createOffline: (channels, length, sampleRate) => ({
            startRendering: async () => ({ length, numberOfChannels: channels, sampleRate }),
        }),
    });
    return { bank, idle };
}

test('a bake whose idle callback only timed out waits for a calm frame, but not for ever', async () => {
    const { bank, idle } = timedOutBank();
    let rendered = 0;
    const recipe = { client: 'music', seconds: 0.1, render: () => { rendered++; } };
    const first = bank.bake('a', recipe);
    for (let i = 0; i < 5; i++) idle.shift()({ didTimeout: true });
    assert.equal(rendered, 0);
    assert.equal(idle.length, 1, 'requeued once each time');
    idle.shift()({ didTimeout: false });
    assert.equal(await first, true);

    const second = bank.bake('b', recipe);
    let timeouts = 0;
    while (rendered < 2 && timeouts < 100) {
        idle.shift()({ didTimeout: true });
        timeouts++;
    }
    assert.equal(await second, true);
    assert.ok(timeouts > 5 && timeouts < 30, `baked after ${timeouts} timeouts`);
});

test('a cold noise pool lends one-shots a short grain and never finishes a build in the caller', (t) => {
    setGlobal(t, 'AudioBuffer', class {
        constructor({ length, sampleRate, numberOfChannels }) {
            Object.assign(this, { length, sampleRate, numberOfChannels, duration: length / sampleRate });
        }
        copyToChannel() {}
    });
    const { bank, idle } = timedOutBank();
    const pool = new NoisePool(bank, () => () => 0.25);
    const ctx = {
        currentTime: 0,
        createBufferSource: () => ({ playbackRate: { value: 1 }, start() {}, stop() {}, addEventListener() {} }),
    };
    const cold = pool.reserveOneShot(ctx, 'white', 0.1);
    const build = pool._builds.get('white:0');
    assert.equal(cold.buffer.length, 65536);
    assert.equal(build.i, 65536, 'one chunk of work, and the build keeps it');
    assert.equal(pool.source(ctx, 'white', { rng: () => 0.5 }), null, 'no continuous lane on so short a loop');
    pool.reserveOneShot(ctx, 'white', 0.1);
    assert.equal(build.i, 65536, 'a second strike costs nothing');

    while (idle.length) idle.shift()({ didTimeout: true });
    const warm = pool.reserveOneShot(ctx, 'white', 0.1);
    assert.equal(warm.buffer.length, 681607);
    assert.ok(pool.source(ctx, 'white', { rng: () => 0.5 }));

    assert.equal(warm.buffer, pool._buffers.get('white:0'));
    assert.equal(pool._builds.has('white:0'), false, 'ready buffer reused without orphaned build');
});

test('AudioEngine handles failed idle wake, late native resume, running prewarm and missing getOutputTimestamp', async (t) => {
    const stubGraph = (engine) => {
        engine._buildGraph = () => {
            engine.bedGate = node();
            engine.fadeGain = node();
            engine.volumeGain = node();
            engine._buses = new Map([['music', node()], ['cue', node()]]);
        };
        return engine;
    };
    // 1. Missing getOutputTimestamp on base context must not be advertised by facade.
    class MinimalContext extends FakeContext {}
    Object.defineProperty(MinimalContext.prototype, 'getOutputTimestamp', { value: undefined, configurable: true });
    setGlobal(t, 'window', { AudioContext: MinimalContext });
    const minimal = stubGraph(new AudioEngine());
    t.after(() => minimal.dispose());
    assert.equal(await minimal.ensureContext(), true);
    assert.equal(typeof minimal.context.getOutputTimestamp, 'undefined');

    // 2. Prewarm on a context that starts running must suspend unless claimed.
    class RunningOnCreate extends FakeContext {
        constructor(options) {
            super(options);
            this._startedRunning = true;
        }
        get state() { return this._startedRunning ? 'running' : super.state; }
        async suspend() { this._startedRunning = false; return super.suspend(); }
    }
    window.AudioContext = RunningOnCreate;
    const pre = stubGraph(new AudioEngine());
    t.after(() => pre.dispose());
    await pre.prewarm();
    await settle();
    assert.equal(pre.context.state, 'suspended', 'unclaimed running prewarm suspends');

    // 3. ensureContext() racing a running prewarm must wait for suspend then resume cleanly.
    const raced = stubGraph(new AudioEngine());
    t.after(() => raced.dispose());
    const prewarmDone = raced.prewarm();
    assert.equal(await raced.ensureContext(), true, 'raced ensureContext finishes running');
    await prewarmDone;
    await settle();
    assert.equal(raced.context.state, 'running', 'prewarm never suspends after ensureContext claimed it');
});

test('AudioEngine drops stale voices on rejected idle resume and suspends a late native resume after suspend()', async (t) => {
    const { engine, context, pass } = await startedEngine(t);
    engine.start();
    await pass(25_000);
    assert.equal(engine.idle, true);

    // Reject idle resume -> stale voice disposed, started cleared, idleResumeFailed set.
    let rejectResume;
    const origResume = context.resume.bind(context);
    context.resume = () => {
        context.resumes++;
        return new Promise((_res, rej) => { rejectResume = rej; });
    };
    const voice = engine.connectVoice(node());
    rejectResume(new Error('not allowed'));
    await settle();
    assert.equal(engine.idle, false);
    assert.equal(engine.started, false);
    assert.equal(engine.idleResumeFailed, true);
    assert.equal(engine._liveVoices, 0, 'pending idle voice dropped on rejected resume');
    voice.dispose();

    // Late native resume resolving after explicit suspend() must re-suspend immediately.
    let resolveLate;
    context.resume = origResume;
    assert.equal(await engine.ensureContext(), true);
    engine.start();
    assert.equal(engine.idleResumeFailed, false);
    await pass(25_000);
    assert.equal(engine.idle, true);
    context.resume = () => {
        context.resumes++;
        return new Promise(resolve => { resolveLate = resolve; });
    };
    void engine.sampleRms(); // explicit QA wake
    await settle();
    const suspendPromise = engine.suspend();
    await pass(1_500);
    await suspendPromise;
    // Now native resume resolves late after suspend() finished!
    await origResume();
    resolveLate();
    await settle();
    await settle();
    assert.equal(realState(context), 'suspended', 'late native resume re-suspended');
});

test('a volume reset while off leaves the next idle wake usable', async t => {
    const { engine, context, pass } = await startedEngine(t);
    engine.start();
    await pass(12_000);
    engine.stop();
    engine.setVolumeStep(6);
    assert.equal(engine._idleResume, null);
    engine.start();
    await settle();
    assert.equal(realState(context), 'running');
    assert.equal(engine._idleResume, null);
    await pass(12_000);
    assert.equal(await engine.sampleRms(), 0.5);
});

test('failed idle suspend rolls back and an external resume re-arms idle checks', async t => {
    const { engine, context, pass } = await startedEngine(t);
    engine.start();
    const suspend = t.mock.method(context, 'suspend');
    suspend.mock.mockImplementationOnce(async () => { throw new Error('busy'); });
    await pass(11_000);
    assert.equal(engine.idle, false);
    assert.ok(engine._idleTimer);
    await context.suspend();
    await pass(11_000);
    assert.equal(engine._idleTimer, null);
    await context.resume();
    await pass(11_000);
    assert.equal(engine.idle, true);
    engine.air = { settle: t.mock.fn(), destroy() {} };
    await engine.suspend();
    assert.equal(engine.air.settle.mock.callCount(), 1);
});

test('disposing during an idle wake disconnects the pending voice and cancels graph cleanup timers', async t => {
    const { engine, context, pass } = await startedEngine(t);
    engine.start();
    await pass(12_000);
    context.refuses = true;
    const source = node();
    engine.connectVoice(source);
    assert.equal(engine._pendingIdleVoices.size, 1);
    const layer = new BaseLayer(engine, { group: 'music', director: 'bgm' });
    const out = node();
    out.connect(engine.fadeGain);
    layer.out = out;
    layer.running = true;
    layer.stop();
    engine._openWake();
    const close = engine.endWake(10);
    assert.equal(engine._graphTimers.size, 2);
    await engine.dispose();
    assert.equal(await close, false);
    assert.equal(out.outputs.size + source.outputs.size, 0);
    assert.equal(engine._pendingIdleVoices.size + engine._graphTimers.size, 0);
    assert.equal(engine._idleResume, null);
});

test('idle timeout alone re-suspends a late native resume', async t => {
    const { engine, context, pass } = await startedEngine(t);
    engine.start();
    await pass(12_000);
    const native = context.resume.bind(context);
    const late = Promise.withResolvers();
    context.resume = () => late.promise;
    engine.connectVoice(node());
    await pass(1_250);
    assert.equal(engine._idleResume, null);
    assert.equal(engine._wantRunning, false);
    assert.equal(engine._liveVoices, 0);
    await native();
    late.resolve();
    await settle();
    assert.equal(realState(context), 'suspended');
});

test('a timed-out automatic wake leaves a late native resume suspended', async t => {
    const { engine, context, pass } = await startedEngine(t);
    const native = context.resume.bind(context);
    await engine.suspend();
    const late = Promise.withResolvers();
    context.resume = () => late.promise;
    const wake = engine.wake();
    await pass(1_250);
    assert.equal(await wake, false);
    assert.equal(engine._wantRunning, false);
    assert.equal(engine.idleResumeFailed, true);
    await native();
    late.resolve();
    await settle();
    assert.equal(realState(context), 'suspended');
    context.resume = native;
    assert.equal(await engine.wake(), true);
    assert.equal(engine.idleResumeFailed, false);
});

for (const failure of ['hung', 'rejected']) {
    test(`a ${failure} hidden resume captions once, releases the agent and restores OS alerts`, async t => {
        let controller;
        const { engine, context, pass } = await startedEngine(t, () => {
            controller = new AmbientAudioController();
            t.after(() => controller.destroy());
            return controller.engine;
        });
        Object.assign(controller, {
            _gestureSeen: true, _windowBlurred: true, enabled: true, mode: 'signals', background: 'signals',
        });
        controller._syncPresence(true);
        controller._emitBellState();
        assert.equal(controller._bellRings, true);
        await engine.suspend();
        const play = t.mock.method(controller.directors.signals, 'cue', () => true);
        if (failure === 'hung') context.refuses = true;
        else t.mock.method(context, 'resume', async () => { throw new Error('denied'); });
        controller._handleHiddenSummons({ agentId: 'ada' });
        controller._handleHiddenSummons({ agentId: 'ada' });
        await pass(1_250);
        assert.equal(play.mock.callCount(), 1);
        assert.equal(play.mock.calls[0].arguments[1].announceOnly, true);
        assert.equal(controller._hiddenSummonsPending.size, 0);
        assert.equal(controller._bellRings, false);
        controller._windowBlurred = false;
        controller._startActivation();
        await pass(1_250);
        assert.equal(controller._activation, null);
        assert.equal(controller._bellRings, false);
    });
}

test('the spend sections walk the roster once', () => {
    let walks = 0;
    const agents = { values: () => { walks++; return [{ provider: 'Claude', repoRoot: '/r', cost: { unknownModel: true } }, { provider: 'codex' }].values(); } };
    const bar = Object.assign(Object.create(TopBar.prototype), { world: { agents } });
    const keys = bar._defaultRatedKeys();
    assert.equal(walks, 1);
    assert.deepEqual([...keys.projects], ['/r']);
    assert.deepEqual([...keys.providers], ['claude']);
});

test('fiddle defers opening its noise lane to prepareLane() when the pool is still building', () => {
    let created = 0;
    let noiseReady = false;
    const makeAudioNode = () => {
        created++;
        return {
            ...node(),
            detune: param(),
            type: 'bandpass',
            start() {},
            stop() {},
            onended: null,
        };
    };
    const ctx = {
        currentTime: 0,
        createOscillator: makeAudioNode,
        createGain: makeAudioNode,
        createBiquadFilter: makeAudioNode,
        createBufferSource: makeAudioNode,
    };
    const engine = {
        context: ctx,
        noiseSource() { return noiseReady ? ctx.createBufferSource() : null; },
    };
    const dest = node();
    const fiddle = createInstrument(engine, 'fiddle', { dest, rng: () => 0.5 });

    // Note 1 while noise pool is still building: deferred instead of throwing.
    created = 0;
    fiddle.note(0.6, 440, 1.0, 0.8);
    assert.equal(created, 4);
    assert.equal(fiddle._lane, null);

    // Note 2 after pool finishes MUST NOT open the 3 lane nodes inside note().
    noiseReady = true;
    created = 0;
    fiddle.note(1.6, 440, 1.0, 0.8);
    assert.equal(created, 4, 'deferred lane never spikes a later note past 4 nodes');
    assert.equal(fiddle._lane, null);

    // Transport prepareWindow -> prepareLane opens the 3 lane nodes before schedule().
    created = 0;
    fiddle.prepareLane(ctx, 2.0);
    assert.equal(created, 3);
    assert.ok(fiddle._lane);

    // Subsequent notes reuse the prepared lane and stay at <= 4 nodes.
    created = 0;
    fiddle.note(2.6, 440, 1.0, 0.8);
    assert.equal(created, 4);
    for (const player of [fiddle, createInstrument(engine, 'whistle', { dest, rng: () => 0.5 })]) {
        player.activateLane(ctx, 3);
        player.closeLane(4);
        created = 0;
        player.prepareLane(ctx, 5);
        assert.equal(created, 0, 'vacant seats stay closed');
        player.activateLane(ctx, 6);
        assert.equal(created, 3, 'seat selection opens the lane');
        created = 0;
        player.note(6.1, 440, 1.0, 0.8);
        assert.ok(created <= 4, `${player.name} returning note used ${created} nodes`);
        player.dispose(8);
    }
});
