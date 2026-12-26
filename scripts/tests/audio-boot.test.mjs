import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { AmbientAudioController } from '../../claudeville/src/presentation/shared/AmbientAudioController.js';
import { AudioEngine } from '../../claudeville/src/presentation/shared/audio/AudioEngine.js';
import { publishCueScore, resetCueScore } from '../../claudeville/src/presentation/shared/audio/CueScore.js';
import { MOTIF_CELL } from '../../claudeville/src/presentation/shared/audio/Motifs.js';

function setGlobal(t, name, value) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
    });
}

class TestContext extends EventTarget {
    state = 'suspended';
    closeCalls = 0;

    async resume() { this.state = 'running'; }
    async close() {
        this.closeCalls++;
        this.state = 'closed';
    }
}

function assertContextReset(engine) {
    assert.equal(engine.context, null);
    assert.equal(engine._pendingContext, null);
    assert.equal(engine._contextPromise, null);
    assert.equal(engine.limiterKind, null);
}

test('the Willowbrook motif retains its exact cell without importing the songbook', () => {
    const source = readFileSync(new URL('../../claudeville/src/presentation/shared/audio/Motifs.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /BgmSongbook\.js/);
    assert.deepEqual(MOTIF_CELL, {
        source: 'willowbrook', bpm: 84,
        call: [
            { semi: 0, beat: 0, beats: 1 },
            { semi: 4, beat: 1, beats: 1 },
            { semi: 7, beat: 2, beats: 1.5 },
            { semi: 4, beat: 3.5, beats: 0.5 },
        ],
        answer: [
            { semi: 2, beat: 0, beats: 1 },
            { semi: -1, beat: 1, beats: 1 },
            { semi: 2, beat: 2, beats: 2 },
        ],
    });
});

test('a partial graph failure clears the engine and a later enable can retry', async (t) => {
    setGlobal(t, 'window', { AudioContext: TestContext });
    const engine = new AudioEngine();
    t.after(() => engine.dispose());
    let failedContext;
    const fade = { disconnect() {} };
    const disconnect = t.mock.method(fade, 'disconnect');
    const build = t.mock.method(engine, '_buildGraph', () => {
        failedContext = engine.context;
        engine.fadeGain = fade;
        engine.limiterKind = 'fallback';
        throw new Error('graph construction failed');
    });

    await assert.rejects(engine.ensureContext(), /graph construction failed/);
    assertContextReset(engine);
    assert.equal(engine.fadeGain, null);
    assert.equal(disconnect.mock.callCount(), 1);
    assert.equal(failedContext.closeCalls, 1);

    build.mock.mockImplementation(() => {});
    assert.equal(await engine.ensureContext(), true);
    const retryContext = engine.context;
    assert.notEqual(retryContext, failedContext);
    await engine.dispose();
    assert.equal(retryContext.closeCalls, 1);
});

test('an attached offline context remains caller-owned after failure and disposal', async (t) => {
    const engine = new AudioEngine();
    t.after(() => engine.dispose());
    const offline = new TestContext();
    const build = t.mock.method(engine, '_buildGraph', () => { throw new Error('offline graph failed'); });
    await assert.rejects(engine.attachContext(offline), /offline graph failed/);
    assertContextReset(engine);
    assert.equal(offline.closeCalls, 0);

    build.mock.mockImplementation(() => {});
    assert.equal(await engine.attachContext(offline), true);
    await engine.dispose();
    assertContextReset(engine);
    assert.equal(offline.closeCalls, 0);
});

test('disposing during worklet load only closes an engine-created context', async (t) => {
    let context;
    setGlobal(t, 'window', { AudioContext: function () { return context; } });
    for (const owned of [false, true]) {
        context = new TestContext();
        const engine = new AudioEngine();
        const loaded = Promise.withResolvers();
        t.mock.method(engine, '_loadWorklet', () => loaded.promise);
        const build = t.mock.method(engine, '_buildGraph', () => {});
        const attaching = owned ? engine.ensureContext() : engine.attachContext(context);
        await engine.dispose();
        loaded.resolve(false);
        assert.equal(await attaching, false);
        assert.equal(build.mock.callCount(), 0);
        assertContextReset(engine);
        assert.equal(context.closeCalls, owned ? 1 : 0);
    }
});

test('fire-and-forget prewarming contains a failed graph build and permits a retry', async (t) => {
    setGlobal(t, 'window', { AudioContext: TestContext });
    const engine = new AudioEngine();
    t.after(() => engine.dispose());
    const warning = t.mock.method(console, 'warn', () => {});
    const build = t.mock.method(engine, '_buildGraph', () => { throw new Error('prewarm graph failed'); });
    engine.prewarm();
    await new Promise(resolve => setImmediate(resolve));
    assertContextReset(engine);
    assert.match(warning.mock.calls[0].arguments[0], /prewarm/);
    assert.match(warning.mock.calls[0].arguments[1].message, /prewarm graph failed/);

    build.mock.mockImplementation(() => {});
    assert.equal(await engine.ensureContext(), true);
});

test('an interrupted resume is attempted immediately and times out in one second', { timeout: 2500 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const context = new TestContext();
    context.state = 'interrupted';
    setGlobal(t, 'window', { AudioContext: function () { return context; } });
    const engine = new AudioEngine();
    t.after(() => engine.dispose());
    t.mock.method(engine, '_buildGraph', () => {});
    const hung = Promise.withResolvers();
    const resume = t.mock.method(context, 'resume', () => hung.promise);

    const ready = engine.ensureContext();
    assert.equal(resume.mock.callCount(), 1, 'resume starts inside the gesture');
    t.mock.timers.tick(1000);
    assert.equal(await ready, false);
    assert.equal(resume.mock.callCount(), 1);

    resume.mock.mockImplementation(TestContext.prototype.resume);
    assert.equal(await engine.ensureContext(), true);
    hung.reject(new Error('late resume rejection'));
});

for (const initialState of ['suspended', 'interrupted']) {
    test(`sound starts when a ${initialState} context resumes after one second`, { timeout: 2500 }, async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const context = new TestContext();
        context.state = initialState;
        const browser = Object.assign(new EventTarget(), { AudioContext: function () { return context; } });
        setGlobal(t, 'window', browser);
        const resume = Promise.withResolvers();
        t.mock.method(context, 'resume', () => resume.promise);

        const controller = new AmbientAudioController();
        t.after(() => controller.destroy());
        const { engine } = controller;
        const start = t.mock.method(engine, 'start', () => {});
        const ensure = t.mock.method(engine, 'ensureContext');
        t.mock.method(engine, '_buildGraph', () => {});
        t.mock.method(controller.directors.signals, 'start', function () { this.running = true; });

        controller.setPreset('signals', { fromUser: true });
        const activation = controller._activation;
        const ready = ensure.mock.calls[0].result;
        t.mock.timers.tick(1_100);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(start.mock.callCount(), 0);
        if (initialState === 'suspended') {
            assert.equal(controller._activation, activation);
        } else {
            assert.equal(await ready, false);
            await activation;
            assert.equal(controller._watchedContext, context);
        }

        context.state = 'running';
        resume.resolve();
        context.dispatchEvent(new Event('statechange'));
        await controller._activation;
        assert.equal(await ensure.mock.calls.at(-1).result, true);
        assert.equal(start.mock.callCount(), 1);
        assert.equal(controller.isRunning(), true);
    });
}

test('the debug snapshot reports the active limiter and the fallback logs its cause', async (t) => {
    const controller = new AmbientAudioController();
    t.after(() => controller.destroy());
    const { engine } = controller;
    const warning = t.mock.method(console, 'warn', () => {});
    const info = t.mock.method(console, 'info', () => {});
    const node = (fields = {}) => ({ connect: next => next, ...fields });
    const context = {
        currentTime: 0,
        audioWorklet: { async addModule() { throw new Error('worklet unavailable'); } },
        createDynamicsCompressor: () => node({ threshold: {}, knee: {}, ratio: {}, attack: {}, release: {} }),
        createGain: () => node({ gain: {} }),
        createWaveShaper: () => node(),
    };
    setGlobal(t, 'AudioWorkletNode', class { port = {}; });
    setGlobal(t, '__claudevilleAudioNoWorklets', false);
    t.mock.method(engine, '_buildGraph', worklet => {
        engine._limiterIn = node();
        if (worklet) engine._buildWorkletLimiter(context);
        else engine._buildFallbackLimiter(context);
    });

    assert.equal(controller._debugSnapshot().limiterKind, null);
    await engine.attachContext(context);
    assert.equal(controller._debugSnapshot().limiterKind, 'fallback');
    assert.match(warning.mock.calls[0].arguments[1].message, /worklet unavailable/);
    assert.match(info.mock.calls[0].arguments[0], /fallback limiter active/i);

    engine._buildWorkletLimiter(context);
    assert.equal(controller._debugSnapshot().limiterKind, 'worklet');
    await engine.dispose();
    assert.equal(controller._debugSnapshot().limiterKind, null);
});

test('urgent wake release uses wall time when the performance clock is missing', (t) => {
    const wallTime = 1_000_000;
    t.mock.method(Date, 'now', () => wallTime);
    setGlobal(t, 'performance', { now: () => wallTime });
    t.after(resetCueScore);
    publishCueScore({ kind: 'summons', agentId: 'ada', offsetsMs: [0, 500] });

    const controller = Object.create(AmbientAudioController.prototype);
    controller.engine = { now: () => 10 };
    const expected = controller._urgentReleaseTime('summons', 'ada');
    globalThis.performance = undefined;
    assert.equal(controller._urgentReleaseTime('summons', 'ada'), expected);
    globalThis.performance = {};
    assert.equal(controller._urgentReleaseTime('summons', 'ada'), expected);
});

function wakeEngine() {
    const engine = new AudioEngine();
    const gain = value => ({
        gain: {
            value, events: [],
            cancelScheduledValues(at) { this.events = this.events.filter(e => e.at < at); this.value = 0; },
            setValueAtTime(value, at) { this.events.push({ value, at }); },
            linearRampToValueAtTime(value, at) { this.events.push({ value, at }); },
            setTargetAtTime(value, at) { this.events.push({ value, at }); },
        },
    });
    engine.context = { state: 'running', currentTime: 1 };
    engine.fadeGain = gain(0.5);
    engine.bedGate = gain(1);
    engine._airBedGate = gain(1);
    return engine;
}

test('foreground start wins over a pending wake, a stale endWake and a scheduled close', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const engine = wakeEngine();
    const resume = Promise.withResolvers();
    engine.ensureContext = () => resume.promise;
    const wake = engine.wake();
    assert.equal(engine.wake(), wake, 'concurrent bells share the pending resume');
    engine.start();
    assert.equal(engine.fadeGain.gain.events[0].value, 0.5, 'Firefox samples before cancel');
    resume.resolve(true);
    assert.equal(await wake, false);
    assert.equal(await engine.endWake(4), false);
    assert.ok(await engine.wake());
    engine.start();
    assert.equal(await engine.endWake(4), false);
    assert.deepEqual(await Promise.all([engine.wake(), engine.wake()]), [true, true]);
    const close = engine.endWake(4);
    assert.equal(engine.fadeGain.gain.events.find(e => e.at === 4).value, 1, 'future hold follows the open ramp');
    engine.start();
    t.mock.timers.tick(5000);
    assert.equal(await close, false);
    for (const node of [engine.bedGate, engine._airBedGate, engine.fadeGain]) {
        assert.equal(node.gain.events.at(-1).value, 1);
    }
    assert.equal(engine.started, true);
});

test('a foreground resume reconciles a suspend still in flight', async () => {
    const engine = wakeEngine();
    const suspended = Promise.withResolvers();
    const context = engine.context;
    context.suspend = async () => { await suspended.promise; context.state = 'suspended'; };
    context.resume = async () => { context.state = 'running'; };
    engine._contextPromise = Promise.resolve(true);
    const pause = engine.suspend();
    const activate = engine.ensureContext();
    suspended.resolve();
    await pause;
    assert.equal(await activate, true);
    assert.equal(context.state, 'running');
});
