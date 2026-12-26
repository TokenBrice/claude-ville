import test from 'node:test';
import assert from 'node:assert/strict';

import { AmbientAudioController, autoplayAllowed } from '../../claudeville/src/presentation/shared/AmbientAudioController.js';
import { SOUND_RECALIBRATED_MESSAGE } from '../../claudeville/src/presentation/shared/SoundSettings.js';
import { AudioEngine } from '../../claudeville/src/presentation/shared/audio/AudioEngine.js';
import { SpeakerLease } from '../../claudeville/src/presentation/shared/audio/SpeakerLease.js';
import { STANDARD_VOLUME_STEP } from '../../claudeville/src/presentation/shared/audio/Loudness.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';

const CALIBRATED = { 'claudeville.sound.calibration': '2' };

function memoryStorage(initial = {}) {
    const values = new Map(Object.entries(initial));
    return {
        getItem: key => values.has(key) ? values.get(key) : null,
        setItem: (key, value) => values.set(key, String(value)),
    };
}

function mixerHarness() {
    const controller = Object.create(AmbientAudioController.prototype);
    Object.assign(controller, {
        _destroyed: false,
        _windowBlurred: false,
        _quietMix: { active: false, preset: null },
        background: 'play',
        mode: 'bgm',
        enabled: true,
        hushedUntil: 0,
        _quietActive: false,
        engine: new AudioEngine(),
        _publishView() {},
    });
    return controller;
}

// A stand-in fader for a built graph: record every music gain target.
function faderEngine(engine) {
    const music = [];
    engine.context = { currentTime: 0 };
    engine._groups = new Map([['music', { gain: { setTargetAtTime: value => music.push(value) } }]]);
    return music;
}

async function withWindow(win, run) {
    const previousWindow = globalThis.window;
    globalThis.window = win;
    try {
        return await run();
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    }
}

// The real controller as TopBar's idle build makes it, minus the DOM: no
// document, no controls, a Web Audio constructor that is never called.
function browserWindow(storage) {
    return {
        localStorage: storage,
        AudioContext: class {},
        addEventListener() {},
        removeEventListener() {},
    };
}

function collect(event) {
    const payloads = [];
    const unsubscribe = eventBus.on(event, payload => payloads.push(payload));
    return { payloads, unsubscribe };
}

test('a blurred Town band keeps playing at −3 dB with its bed compensated; focus restores it', () => {
    const controller = mixerHarness();
    const music = faderEngine(controller.engine);
    const bedDb = () => controller.engine._bedComp.to;

    controller._windowBlurred = true;
    controller._syncQuietMix();
    assert.ok(Math.abs(20 * Math.log10(music.at(-1)) + 3) < 1e-9, 'the Town band plays on at −3 dB');
    assert.equal(bedDb(), 3, 'cues level against the full band');

    // Signals has no bed: the fader and the bed reading stay whole.
    controller.mode = 'signals';
    controller._syncQuietMix();
    assert.equal(music.at(-1), 1);
    assert.equal(bedDb(), 0);

    controller.mode = 'bgm';
    controller._syncQuietMix();
    controller._windowBlurred = false;
    controller._syncQuietMix();
    assert.equal(music.at(-1), 1);
    assert.equal(bedDb(), 0);

    // "Signals only" pauses a blurred window instead: no quiet mix.
    controller.background = 'signals';
    controller._windowBlurred = true;
    controller._syncQuietMix();
    assert.equal(controller._quietMix.active, false);
    assert.equal(music.at(-1), 1);
});

test('a legacy profile loads once at the standard step, captions once, then keeps user changes', async () => {
    const storage = memoryStorage({
        'claudeville.sound.volume': '0.8',
        'claudeville.sound.mode': 'bgm',
    });
    const captions = collect('audio:recalibrated');
    try {
        await withWindow(browserWindow(storage), async () => {
            const first = new AmbientAudioController();
            assert.equal(first.volumeStep, STANDARD_VOLUME_STEP);
            assert.equal(first.engine.volumeStep, STANDARD_VOLUME_STEP);
            assert.equal(JSON.parse(storage.getItem('claudeville.sound.volumes')).bgm, STANDARD_VOLUME_STEP);
            assert.equal(storage.getItem('claudeville.sound.calibration'), '2');
            assert.equal(first.mode, 'bgm', 'only levels are recalibrated');
            assert.deepEqual(captions.payloads, [{ message: SOUND_RECALIBRATED_MESSAGE }]);

            // The Town band's own step (7.8).
            first.setVolumeStep(3);
            await first.destroy();

            const second = new AmbientAudioController();
            assert.equal(second.volumeStep, 3);
            assert.equal(captions.payloads.length, 1, 'the recalibration captions once');
            await second.destroy();
        });
    } finally {
        captions.unsubscribe();
    }
});

test('a fresh profile is marked calibrated without a recalibration caption', async () => {
    const storage = memoryStorage();
    const captions = collect('audio:recalibrated');
    try {
        await withWindow(browserWindow(storage), async () => {
            const controller = new AmbientAudioController();
            assert.equal(controller.volumeStep, STANDARD_VOLUME_STEP);
            assert.equal(storage.getItem('claudeville.sound.calibration'), '2');
            assert.equal(captions.payloads.length, 0);
            await controller.destroy();
        });
    } finally {
        captions.unsubscribe();
    }
});

test('one shared governor: an agent summoned by one director is not summoned again by the other', async () => {
    const storage = memoryStorage(CALIBRATED);
    const played = collect('audio:cue-played');
    try {
        await withWindow(browserWindow(storage), async () => {
            const controller = new AmbientAudioController();
            assert.equal(controller.directors.signals.cue('summons', { agentId: 'ada' }), true);
            // The town band's player needs a live AudioContext; marking the
            // director playing reaches the cue route it uses while it plays.
            const bgm = controller.directors.bgm;
            bgm.running = true;
            assert.equal(bgm.cue('summons', { agentId: 'ada' }), false,
                'the 45 s summons cooldown survives the switch');
            assert.equal(bgm.cue('summons', { agentId: 'bo' }), true,
                'the town band still rings for another agent');
            bgm.running = false;
            assert.deepEqual(played.payloads.map(cue => `${cue.kind}:${cue.agentId}`), ['summons:ada', 'summons:bo']);
            await controller.destroy();
        });
    } finally {
        played.unsubscribe();
    }
});

test('the Town band line names the piece and its players, one name when they read alike', () => {
    const controller = Object.create(AmbientAudioController.prototype);
    const player = { nowPlaying: null };
    Object.assign(controller, { _playingMode: 'bgm', directors: { bgm: { player } } });
    const line = (nowPlaying) => {
        player.nowPlaying = nowPlaying;
        return controller._nowLine('playing');
    };
    assert.equal(line(null), 'Now · between tunes');
    assert.equal(line({ piece: 'paintedIsle', title: 'The Painted Isle', lead: 'whistle', counter: 'upright' }),
        'Now · The Painted Isle · whistle & bass');
    assert.equal(line({ piece: 'paintedIsle', title: 'The Painted Isle', lead: 'harp', counter: 'harp' }),
        'Now · The Painted Isle · harp');
    assert.equal(line({ piece: 'paintedIsle', title: 'The Painted Isle' }), 'Now · The Painted Isle');

    controller._playingMode = 'bgmOnly';
    assert.equal(line({ piece: 'paintedIsle', title: 'The Painted Isle', lead: 'whistle', counter: 'upright' }),
        'Now · The Painted Isle · whistle & bass');

    controller._playingMode = 'signals';
    assert.equal(controller._nowLine('playing'), 'Listening for agents that need you');
});

function crossfadeHarness({ mode = 'signals' } = {}) {
    const log = [];
    const director = (id) => ({
        running: false,
        paused: false,
        cuesEnabled: true,
        start() { this.running = true; log.push(`${id}:start`); },
        stop() { this.running = false; log.push(`${id}:stop`); },
        setSignalRouting(on) { this.signals = on; },
        setCuesEnabled(on) { this.cuesEnabled = on; },
    });
    const controller = Object.create(AmbientAudioController.prototype);
    Object.assign(controller, {
        _destroyed: false,
        _windowBlurred: false,
        _quietMix: { active: false, preset: null },
        _crossfadeStops: new Map(),
        _playingMode: mode,
        _quietActive: false,
        hushedUntil: 0,
        available: true,
        background: 'play',
        enabled: true,
        mode,
        volumeStep: STANDARD_VOLUME_STEP,
        directors: { signals: director('signals'), bgm: director('bgm') },
        engine: {
            context: { state: 'running' },
            now: () => 0,
            setVolumeStep() {},
            setGroupLevel() {},
            setBedCompensation() {},
            // A 10 ms fade keeps the test fast; the controller waits for the
            // end time the engine reports, whatever the duration.
            fadeDirector: (id, to, { duration }) => {
                log.push(`${id}->${to}@${duration}`);
                return 0.01;
            },
        },
        _publishView() {},
        _emitBellState() {},
    });
    controller.directors[mode === 'bgm' ? 'bgm' : 'signals'].running = true;
    return { controller, log };
}

test('a preset switch crossfades over 0.8 s, and switching back before the fade ends keeps the returning director', async () => {
    const { controller, log } = crossfadeHarness();
    const { signals, bgm } = controller.directors;

    controller.setPreset('townBand');
    assert.deepEqual(log, ['bgm->0@0', 'bgm:start', 'bgm->1@0.8', 'signals->0@0.8']);
    assert.equal(signals.running, true, 'the outgoing director plays through the fade');
    assert.equal(signals.signals, false, 'the town band owns the signals from the switch');

    log.length = 0;
    controller.setPreset('signals');
    assert.deepEqual(log, ['signals->1@0.8', 'bgm->0@0.8'], 'a fading director turns around, never restarts');

    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(signals.running, true, 'the returning director is never stopped by the earlier fade');
    assert.equal(bgm.running, false, 'the outgoing director stops once faded');
    assert.deepEqual(log.slice(2), ['bgm:stop']);
    assert.equal(signals.signals, true);
});

test('a hush drops the Town band to Signals and its end brings the band back; the preset never changes', async () => {
    const { controller, log } = crossfadeHarness({ mode: 'bgm' });
    const { signals, bgm } = controller.directors;

    controller.hush(60_000);
    assert.equal(controller.preset, 'townBand');
    assert.equal(controller._effectiveMode(), 'signals');
    assert.deepEqual(log, ['signals->0@0', 'signals:start', 'signals->1@0.8', 'bgm->0@0.8']);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(bgm.running, false);
    assert.equal(signals.signals, true, 'Signals owns the route while hushed');

    log.length = 0;
    controller.resumeFromHush();
    assert.equal(controller._effectiveMode(), 'bgm');
    assert.deepEqual(log, ['bgm->0@0', 'bgm:start', 'bgm->1@0.8', 'signals->0@0.8']);
    assert.equal(signals.signals, false);
});

test('a click on an armed control starts sound; only a sounding control turns it off', () => {
    const controller = Object.create(AmbientAudioController.prototype);
    const calls = [];
    const director = { running: false, paused: false };
    Object.assign(controller, {
        _destroyed: false,
        _gestureSeen: false,
        _windowBlurred: false,
        _playingMode: null,
        _quietActive: false,
        hushedUntil: 0,
        available: true,
        enabled: true,
        mode: 'signals',
        engine: { context: { state: 'suspended' } },
        directors: { signals: director, bgm: { running: false } },
        _startActivation: () => calls.push('start'),
        setPreset: (preset, options) => calls.push(`${preset}:${options.fromUser}`),
    });

    // Stored on, context not yet running (armed): the chip starts it.
    controller.toggleFromUser();
    assert.deepEqual(calls, ['start']);
    assert.equal(controller.userActivated, true, 'the click is recorded as the gesture');

    controller.engine.context.state = 'running';
    director.running = true;
    controller.toggleFromUser();
    assert.equal(calls.at(-1), 'off:true');

    controller.enabled = false;
    controller.toggleFromUser();
    assert.equal(calls.at(-1), 'signals:true', 'off turns on the last preset');
});

test('sound paused while the page is away reads away, not armed, once a gesture exists (UI-6)', () => {
    const controller = Object.create(AmbientAudioController.prototype);
    Object.assign(controller, {
        _destroyed: false,
        _gestureSeen: true,
        // Blurred with "Signals only": paused in place, not waiting for a click.
        _windowBlurred: true,
        background: 'signals',
        _playingMode: null,
        _quietActive: false,
        _recalibrated: false,
        hushedUntil: 0,
        available: true,
        enabled: true,
        mode: 'signals',
        volumeStep: 5,
        quietHours: null,
        output: 'speakers',
        tone: 0,
        soften: 'auto',
        engine: { context: { state: 'suspended' } },
        directors: { signals: { running: true, paused: true }, bgm: { running: false } },
    });
    let view = controller.soundView();
    assert.equal(view.soundState, 'away');
    assert.equal(view.needsGesture, false, 'no START SOUND: focus resumes it');
    assert.equal(view.nowLine, 'Paused while you\'re away · signals still ring');
    assert.equal(view.chipTitle, 'Sound paused while you\'re away — it resumes when you return');

    // Without any gesture yet, returning cannot start it: that is armed.
    controller._gestureSeen = false;
    view = controller.soundView();
    assert.equal(view.soundState, 'armed');
    assert.equal(view.needsGesture, true);
    assert.equal(view.chipTitle, 'Sound not started — click anywhere to start it');
});

function wakeHarness(events, { enabled = true, gestureSeen = true, owns = true } = {}) {
    const controller = Object.create(AmbientAudioController.prototype);
    Object.assign(controller, {
        _destroyed: false,
        _visibilityGeneration: 7,
        _hiddenSummonsPending: new Set(),
        _suspendTimer: null,
        _wakeToken: 0,
        _wakeHoldUntil: 0,
        _wakeCount: 0,
        _windowBlurred: true,
        background: 'signals',
        _gestureSeen: gestureSeen,
        enabled,
        available: true,
        engine: {
            now: () => 10,
            wake: async () => { events.push('wake'); return true; },
            endWake: async (until) => { events.push(['endWake', until]); return owns; },
            suspend: async () => { events.push('suspend'); },
            start: () => events.push('engine:start'),
        },
        directors: {
            signals: { cue: (kind, payload) => events.push(`${kind}:${payload.agentId}`) },
        },
    });
    return controller;
}

async function settle() {
    // Let wake() enqueue its release timer before queuing our own turn.
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
}

test('a hidden-tab summons wakes the cue path, holds past the tail, then suspends', async () => {
    const events = [];
    const controller = wakeHarness(events);

    controller._handleHiddenSummons({ agentId: 'agent-hidden', audioCueKind: 'summons' });
    await settle();
    assert.equal(events[0], 'wake');
    assert.equal(events[1], 'summons:agent-hidden');
    assert.equal(events[2][0], 'endWake');
    assert.ok(events[2][1] >= 10 + 3, 'the wake holds until the bell has rung out');
    assert.equal(events[3], 'suspend');
    assert.ok(!events.includes('engine:start'), 'a wake never opens the bed');
    assert.equal(controller._wakeCount, 1);
    assert.equal(controller._hiddenSummonsPending.size, 0);
});

test('hidden urgent cues keep their bucket kind, and a superseded wake never suspends', async () => {
    const events = [];
    const controller = wakeHarness(events, { owns: false });
    controller._handleHiddenSummons({ agentId: 'agent-limit', audioCueKind: 'limit' });
    await settle();
    assert.ok(events.includes('limit:agent-limit'));
    assert.ok(!events.includes('suspend'), 'a newer start or wake owns the fade');
});

test('without a user activation a hidden summons is captioned, never woken', async () => {
    const events = [];
    const controller = wakeHarness(events, { gestureSeen: false });
    controller._handleHiddenSummons({ agentId: 'agent-quiet', audioCueKind: 'distress' });
    await settle();
    assert.deepEqual(events, ['distress:agent-quiet']);
});

test('a browser that allows autoplay starts a stored-on profile at boot; one that does not stays armed (SND-2)', async () => {
    assert.equal(autoplayAllowed({ getAutoplayPolicy: kind => (kind === 'audiocontext' ? 'allowed' : 'disallowed') }), true);
    assert.equal(autoplayAllowed({ getAutoplayPolicy: () => 'allowed-muted' }), false);
    assert.equal(autoplayAllowed({ getAutoplayPolicy: () => { throw new TypeError('unknown'); } }), false);
    assert.equal(autoplayAllowed({}), false, 'no API (Chromium today): never probed by building a context');

    const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const setNavigator = value => Object.defineProperty(globalThis, 'navigator', { value, configurable: true, writable: true });
    const storage = memoryStorage({ ...CALIBRATED, 'claudeville.sound.enabled': 'true', 'claudeville.sound.mode': 'signals' });
    const starts = [];
    const original = AmbientAudioController.prototype._startActivation;
    AmbientAudioController.prototype._startActivation = function () { starts.push(this.mayStart); return Promise.resolve(); };
    try {
        for (const policy of ['allowed', 'disallowed']) {
            setNavigator({ getAutoplayPolicy: () => policy, userActivation: { hasBeenActive: false } });
            await withWindow(browserWindow(storage), async () => {
                const controller = new AmbientAudioController({});
                assert.equal(controller.mayStart, policy === 'allowed');
                assert.equal(controller.soundView().soundState, 'armed', 'never claims playing before the context runs');
                assert.equal(controller.soundView().chipTitle, 'Sound not started — click anywhere to start it');
                await controller.destroy();
            });
        }
    } finally {
        AmbientAudioController.prototype._startActivation = original;
        if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
        else delete globalThis.navigator;
    }
    assert.deepEqual(starts, [true], 'only the allowing browser starts at boot');
});

test('START SOUND only ever starts sound, and a suspended context re-arms the click (SND-2)', () => {
    const controller = Object.create(AmbientAudioController.prototype);
    const calls = [];
    const director = { running: false, paused: false };
    Object.assign(controller, {
        _destroyed: false,
        _gestureSeen: false,
        _windowBlurred: false,
        _playingMode: null,
        _quietActive: false,
        _activation: null,
        hushedUntil: 0,
        available: true,
        enabled: true,
        mode: 'signals',
        engine: { context: { state: 'suspended' } },
        directors: { signals: director, bgm: { running: false } },
        _startActivation: () => calls.push('start'),
        _armUnlockListeners: () => calls.push('arm'),
        _publishView: () => calls.push('view'),
        setPreset: preset => calls.push(`set:${preset}`),
    });
    controller.startFromUser();
    assert.deepEqual(calls, ['start']);
    assert.equal(controller.userActivated, true);
    controller._activation = Promise.resolve();
    controller.startFromUser();
    assert.deepEqual(calls, ['start'], 'an activation in flight is not doubled');
    controller._activation = null;
    controller.engine.context.state = 'running';
    director.running = true;
    controller.startFromUser();
    assert.deepEqual(calls, ['start'], 'a sounding control is never turned off by it');

    // The browser suspends the running context: the click is armed again.
    calls.length = 0;
    controller.engine.context.state = 'suspended';
    controller._handleContextState();
    assert.deepEqual(calls, ['arm', 'view']);
    controller.enabled = false;
    calls.length = 0;
    controller._handleContextState();
    assert.deepEqual(calls, ['view'], 'sound turned off is not re-armed');
});

test('a session answered in its terminal rings its next call in the looking voice (SND-4)', async () => {
    const storage = memoryStorage({ ...CALIBRATED, 'claudeville.sound.enabled': 'false' });
    const now = Date.now();
    const agents = new Map([
        ['a', { id: 'a', status: 'waiting_on_user', lastSessionActivity: now }],
        ['b', { id: 'b', status: 'waiting_on_user', lastSessionActivity: now }],
    ]);
    await withWindow(browserWindow(storage), async () => {
        const controller = new AmbientAudioController({ world: { agents } });
        const looking = controller.directors.signals._operatorLooking;
        assert.equal(controller.directors.bgm._operatorLooking, looking, 'both directors read one presence');
        for (const agent of agents.values()) eventBus.emit('agent:updated', agent);
        assert.equal(looking('a'), false);
        // The operator approves a's prompt in its terminal.
        agents.set('a', { ...agents.get('a'), status: 'working', lastSessionActivity: Date.now() });
        eventBus.emit('agent:updated', agents.get('a'));
        assert.equal(looking('a'), true);
        assert.equal(looking('b'), false, 'another session still rings in full voice');
        assert.equal(looking(), false, 'no agent, no terminal presence');
        assert.deepEqual(controller._debugSnapshot().terminalPresent, ['a']);
        await controller.destroy();
    });
});

test('armed preview starts once, hush uses the Signals slot on re-enable, and zero unmutes OS bells', async t => {
    const storage = memoryStorage({ ...CALIBRATED, 'claudeville.sound.enabled': 'true',
        'claudeville.sound.volumes': '{"signals":3,"bgm":8}' });
    await withWindow(browserWindow(storage), async () => {
        const audio = new AmbientAudioController();
        try {
            const engine = audio.engine;
            t.mock.method(engine, 'ensureContext', async () => {
                engine.context = { currentTime: 0, state: 'running' };
                return true;
            });
            t.mock.method(engine, 'start', () => { engine.started = true; });
            t.mock.method(engine, 'fadeDirector', () => 0);
            t.mock.method(audio.cues.kit, 'playAwaken', () => false);
            t.mock.method(audio.directors.bgm, 'start', function () { this.running = true; });
            const play = t.mock.method(audio.cues.kit, 'play', () => true);
            assert.equal(audio.soundView().soundState, 'armed');
            assert.ok(await audio.playPreviewBell());
            assert.equal(play.mock.callCount(), 1);
            assert.equal(audio._bellRings, true);
            audio.setVolumeStep(0);
            assert.equal(audio._bellRings, false);
            audio.setPreset('off');
            audio.hush(60000);
            audio.setPreset('townBand', { fromUser: true });
            await audio._activation;
            assert.equal(audio._playingMode, 'signals');
            assert.equal(audio.volumeStep, 3);
            assert.equal(audio._bellRings, true);
        } finally {
            await audio.destroy();
        }
    });
});

test('storage updates sync preset, levels, output, hush and off without echoing a write', async () => {
    const storage = memoryStorage(CALIBRATED);
    const browser = Object.assign(new EventTarget(), { localStorage: storage, AudioContext: class {} });
    await withWindow(browser, async () => {
        const audio = new AmbientAudioController();
        const changed = key => browser.dispatchEvent(Object.assign(new Event('storage'), { key }));
        try {
            for (const [field, value] of Object.entries({
                mode: 'bgm', enabled: 'true', volumes: '{"bgm":5,"signals":1}', output: 'headphones',
                soften: 'on', background: 'signals', hushUntil: Date.now() + 60000,
            })) storage.setItem('claudeville.sound.' + field, value);
            changed('claudeville.sound.enabled');
            assert.equal(audio.preset, 'townBand');
            assert.equal(audio.background, 'signals');
            assert.equal(audio.volumeStep, 1);
            assert.equal(audio.engine.outputMode, 'headphones');
            assert.ok(audio.engine.softened);
            assert.equal(audio.hushed, true);
            storage.setItem('claudeville.sound.hushUntil', 0);
            changed('claudeville.sound.hushUntil');
            assert.equal(audio.volumeStep, 5);
            storage.setItem('claudeville.sound.enabled', 'false');
            changed('claudeville.sound.enabled');
            assert.equal(audio.preset, 'off');
        } finally {
            await audio.destroy();
        }
        storage.setItem('claudeville.sound.enabled', 'true');
        changed('claudeville.sound.enabled');
        assert.equal(audio.preset, 'off');
    });
});

test('the focused tab takes the speaker, only one hidden page wakes, and a stale lease expires', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const storage = memoryStorage();
    const first = new SpeakerLease(storage);
    const second = new SpeakerLease(storage);
    const away = { focused: false, hidden: true };
    assert.ok(first.sync({ focused: true }));
    assert.equal(second.sync({ focused: false }), false);
    assert.ok(second.sync({ focused: true, claim: true }));
    assert.equal(first.owns(), false);
    assert.ok(second.sync(away));
    assert.equal(first.sync(away), false);
    t.mock.timers.tick(61000);
    assert.equal(first.sync(away), false);
    t.mock.timers.tick(30000);
    assert.ok(first.sync(away));
    second.release();
    assert.equal(second.owns(), false);
    first.release();
    assert.ok(second.sync(away));
    assert.ok(new SpeakerLease({ setItem() { throw new Error('blocked'); } }).sync(away));
});

test('a speaker handoff pauses the old mix, silences duplicate OS alerts and wakes only the owner', async t => {
    const storage = memoryStorage({ ...CALIBRATED, 'claudeville.sound.enabled': 'true',
        'claudeville.sound.mode': 'signals' });
    await withWindow(browserWindow(storage), async () => {
        const tabs = [new AmbientAudioController(), new AmbientAudioController()];
        const wakes = [];
        try {
            for (const tab of tabs) {
                const { engine } = tab;
                t.mock.method(engine, 'ensureContext', async () => {
                    engine.context = { currentTime: 1, state: 'running' };
                    return true;
                });
                t.mock.method(engine, 'start', () => { engine.started = true; });
                t.mock.method(engine, 'fadeDirector', () => 1);
                t.mock.method(engine, 'wake', async () => { wakes.push(tab); return false; });
                t.mock.method(tab.cues.kit, 'playAwaken', () => false);
                t.mock.method(tab.cues.kit, 'play', () => true);
            }
            const [world, strip] = tabs;
            world.startFromUser();
            await world._activation;
            assert.ok(world.isRunning());
            strip._syncPresence();
            assert.ok(strip._otherSpeaker && strip._bellRings);
            strip.startFromUser();
            await strip._activation;
            world._syncPresence();
            assert.ok(strip.isRunning());
            assert.equal(world.isRunning(), false);
            assert.equal(world.directors.signals.paused, true);
            for (const tab of tabs) {
                tab.background = 'signals';
                tab._windowBlurred = true;
                tab._syncPresence();
                tab._handleHiddenSummons({ agentId: 'one' });
            }
            await settle();
            assert.deepEqual(wakes, [strip]);
        } finally {
            for (const tab of tabs) await tab.destroy();
        }
    });
});

test('blocked storage and location getters still allow sound to boot with defaults', async () => {
    const browser = browserWindow();
    const blocked = { get() { throw new Error('blocked'); } };
    Object.defineProperties(browser, { localStorage: blocked, location: blocked });
    await withWindow(browser, async () => {
        const audio = new AmbientAudioController();
        try {
            assert.equal(audio.preset, 'off');
            assert.equal(audio.volumeStep, STANDARD_VOLUME_STEP);
            assert.ok(audio._speaker.sync({ focused: true }));
        } finally {
            await audio.destroy();
        }
    });
});

test('simulated and Retold windows never claim the live lease or mute a live bell', async t => {
    const storage = memoryStorage({ ...CALIBRATED, 'claudeville.sound.enabled': 'true',
        'claudeville.sound.mode': 'signals' });
    const browser = browserWindow(storage);
    await withWindow(browser, async () => {
        const live = new AmbientAudioController();
        const key = 'claudeville.sound.speaker';
        try {
            t.mock.method(live.engine, 'ensureContext', async () => {
                live.engine.context = { state: 'running', currentTime: 1 };
                return true;
            });
            t.mock.method(live.engine, 'start', () => { live.engine.started = true; });
            t.mock.method(live.engine, 'fadeDirector', () => 1);
            t.mock.method(live.cues.kit, 'playAwaken', () => false);
            live.startFromUser();
            await live._activation;
            const lease = storage.getItem(key);
            assert.ok(lease);
            for (const [search, options] of [['?sim=1'], ['?retold=2026-12-25'], ['', { simulation: true }]]) {
                browser.location = { search };
                const sim = new AmbientAudioController(options);
                try {
                    sim._gestureSeen = true;
                    sim._syncPresence(true);
                    const sync = t.mock.method(sim, '_syncPresence');
                    sim._onStorage({ key });
                    assert.equal(sync.mock.callCount(), 0);
                    sim._onStorage({ key: key + '.simulation' });
                    assert.equal(sync.mock.callCount(), 1);
                    assert.ok(storage.getItem(key + '.simulation'));
                    live._onStorage({ key: key + '.simulation' });
                    live._signalTick();
                    assert.equal(storage.getItem(key), lease);
                    assert.ok(live.isRunning() && live._signalsAudible() && live._bellRings);
                } finally {
                    await sim.destroy();
                }
                assert.equal(storage.getItem(key + '.simulation'), '');
                assert.equal(storage.getItem(key), lease);
            }
        } finally {
            await live.destroy();
        }
    });
});

test('a hush that starts and expires while paused returns muted Town band bells to the OS', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const storage = memoryStorage({ ...CALIBRATED, 'claudeville.sound.enabled': 'true',
        'claudeville.sound.volumes': '{"signals":8,"bgm":0}' });
    await withWindow(browserWindow(storage), async () => {
        const audio = new AmbientAudioController();
        try {
            audio._gestureSeen = true;
            audio._playingMode = 'bgm';
            audio.directors.bgm.running = true;
            audio._windowBlurred = true;
            audio.setBackground('signals');
            assert.ok(audio.directors.bgm.paused);
            audio.hush(1000);
            assert.ok(audio._bellRings && audio.directors.signals._cuesEnabled);
            t.mock.timers.tick(1001);
            audio._signalTick();
            assert.equal(audio.volumeStep, 0);
            assert.equal(audio.directors.signals._cuesEnabled, false);
            assert.equal(audio._bellRings, false);
        } finally {
            await audio.destroy();
        }
    });
});

test('visible non-speakers keep event captions, including after returning without the lease', async t => {
    const storage = memoryStorage({ ...CALIBRATED, 'claudeville.sound.enabled': 'true' });
    await withWindow(browserWindow(storage), async () => {
        const owner = new SpeakerLease(storage);
        owner.sync({ focused: true });
        const audio = new AmbientAudioController();
        try {
            const play = t.mock.method(audio.cues.kit, 'play', () => true);
            const arrival = () => eventBus.emit('village:scene', { kind: 'arrival', agentId: 'ada' });
            assert.ok(audio._otherSpeaker);
            arrival();
            audio._onPageHide();
            arrival();
            audio._onPageShow();
            arrival();
            assert.deepEqual(play.mock.calls.map(({ arguments: [kind, cue] }) => [kind, cue.announceOnly]),
                [['arrival', true], ['arrival', true]]);
        } finally {
            await audio.destroy();
        }
    });
});

for (const change of ['none', 'lease lost', 'muted']) {
    test('handoff defers summons until resume, then rechecks sound and lease: ' + change, async t => {
        const storage = memoryStorage({ ...CALIBRATED, 'claudeville.sound.enabled': 'true',
            'claudeville.sound.mode': 'signals' });
        await withWindow(browserWindow(storage), async () => {
            const owner = new SpeakerLease(storage);
            owner.sync({ focused: true });
            const audio = new AmbientAudioController();
            try {
                const { engine } = audio;
                const ready = Promise.withResolvers();
                t.mock.method(engine, 'ensureContext', () => ready.promise);
                t.mock.method(engine, 'start', () => { engine.started = true; });
                t.mock.method(engine, 'fadeDirector', () => 0);
                t.mock.method(audio.cues.kit, 'playAwaken', () => false);
                const accepted = t.mock.method(audio.cues.kit, '_playAccepted', () => true);
                audio.startFromUser();
                eventBus.emit('attention:raised', { agentId: 'ada' });
                assert.equal(accepted.mock.callCount(), 0, 'no silent entry during resume');
                if (change === 'lease lost') owner.sync({ focused: true, claim: true });
                if (change === 'muted') audio.setVolumeStep(0);
                engine.context = { currentTime: 1, state: 'running' };
                ready.resolve(true);
                await audio._activation;
                assert.equal(accepted.mock.callCount(), 1);
                const [cue] = accepted.mock.calls[0].arguments;
                assert.equal(cue.kind, 'summons');
                assert.equal(Boolean(cue.announceOnly), change !== 'none');
                if (change === 'none') assert.ok(engine.started);
            } finally {
                await audio.destroy();
            }
        });
    });
}

for (const newer of ['none', 'activation', 'wake']) {
    test('late hidden resume after lease loss respects newer playback: ' + newer, async t => {
        const storage = memoryStorage({ ...CALIBRATED, 'claudeville.sound.enabled': 'true' });
        await withWindow(browserWindow(storage), async () => {
            const audio = new AmbientAudioController();
            const owner = new SpeakerLease(storage);
            try {
                audio._gestureSeen = true;
                audio._windowBlurred = true;
                audio.setBackground('signals');
                const { engine } = audio;
                const suspend = t.mock.method(engine, 'suspend', async () => {});
                const play = t.mock.method(audio.cues.kit, 'play', () => true);
                const first = Promise.withResolvers();
                const next = Promise.withResolvers();
                const ensure = t.mock.method(engine, 'ensureContext', () => next.promise);
                ensure.mock.mockImplementationOnce(() => first.promise);
                audio._handleHiddenSummons({ agentId: 'ada' });
                owner.sync({ focused: true, claim: true });
                audio._syncPresence();
                assert.ok(audio._otherSpeaker);
                const before = suspend.mock.callCount();
                if (newer === 'activation') audio._handleWindowFocus();
                if (newer === 'wake') {
                    owner.release();
                    audio._syncPresence();
                    audio._handleHiddenSummons({ agentId: 'bea' });
                }
                assert.equal(ensure.mock.callCount(), newer === 'none' ? 1 : 2);
                first.resolve(true);
                await settle();
                assert.equal(suspend.mock.callCount() - before, newer === 'none' ? 1 : 0);
                if (newer === 'none') assert.equal(play.mock.calls.at(-1).arguments[1].announceOnly, true);
                next.resolve(false);
                await settle();
            } finally {
                await audio.destroy();
            }
        });
    });
}
