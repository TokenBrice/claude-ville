// The one sound state (C-UX1) between the top bar, SET and the audio system.
// Owns the opt-in lifecycle — off by default, user-gesture unlock, background
// policy, pause in place while away, hidden-tab wakes — and the listener's
// choices, persisted through SoundSettings: the preset (Off · Signals ·
// Town band · Town band only), a volume step per preset, output, soften,
// hush and quiet hours. It is DOM-free: the chip, the SOUND popover and SET render
// `soundView()`, which it emits as `audio:sound-state` only when it
// changes. All sound is delegated to AudioEngine (mix chain, the music
// group fader, per-director crossfade gains, the Transport) and the two
// directors in ./audio/, which share the one cue arbiter this controller
// creates per engine. TopBar builds it at boot idle without an AudioContext,
// so the signal route and captions exist before any click. The signal route
// also carries the urgency ladder (plan 3.3): a 1 Hz timer, alive from boot
// whether or not sound is on, reminds an unanswered wait — as a caption with
// sound off, through the wake on a hidden page. The same tick re-reads hush
// and quiet hours and the popover's line; nothing here runs per frame. The
// tick reads memory only: settings and the speaker lease come from storage
// when an event says they changed, or when the lease is due.

import { createVisualBeat } from './audio/VisualBeat.js';
import { SpeakerLease } from './audio/SpeakerLease.js';
import { AudioEngine } from './audio/AudioEngine.js';
import { SignalDirector } from './audio/SignalDirector.js';
import { BgmDirector } from './audio/BgmDirector.js';
import { CueGovernor } from './audio/CueGovernor.js';
import { CueKit } from './audio/cues/CueKit.js';
import { cueNoteCount, cueNoteTime } from './audio/CueScore.js';
import { INSTRUMENT_LABELS } from './audio/music/Instruments.js';
import { audibleAgents, isAudibleAgent } from './audio/AudibleWorld.js';
import { TerminalPresence } from './audio/TerminalPresence.js';
import {
    LOOKING_L1_IDLE_MS,
    REMINDER_CAPS,
    isOperatorLooking,
    next as nextReminder,
} from './audio/UrgencyLadder.js';
import {
    DEFAULT_SOUND_MODE,
    HUSH_DURATION_MS,
    SOUND_BACKGROUNDS,
    SOUND_ENERGIES,
    SOUND_PRESETS,
    SOUND_SETTING_DEFAULTS,
    SOUND_PRESET_LABELS,
    SOUND_RECALIBRATED_MESSAGE,
    defaultStorage,
    hushActive,
    inQuietHours,
    isTownBandMode,
    isTownBandPreset,
    migratePresetVolumes,
    modeForPreset,
    presetForMode,
    quietHoursEndsAt,
    readHushUntil,
    readPresetVolumeStep,
    readQuietHours,
    readReminderSetting,
    readSoundBackground,
    readSoundEnergy,
    readSoundOutput,
    readSoundSoften,
    readStoredSoundEnabled,
    readStoredSoundMode,
    recalibrateStoredSound,
    softenActive,
    soundStep,
    writeHushUntil,
    writePresetVolumeStep,
    writeQuietHours,
    writeSoundBackground,
    writeSoundEnergy,
    writeSoundOutput,
    writeSoundSoften,
    writeStoredSoundEnabled,
    writeStoredSoundMode,
} from './SoundSettings.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { EVENTS } from '../../domain/events/eventNames.js';

// Two directors: the signals one carries the signal route from boot and,
// playing, is the Signals preset; the bgm one plays both Town band presets
// (`bgm` with urgent cues, `bgmOnly` without cues). A mode id is what storage
// keeps (`signals | bgm | bgmOnly`; a stored legacy `ambient` reads as `bgm`
// in SoundSettings); the UI names presets.
const DIRECTOR_IDS = Object.freeze(['signals', 'bgm']);
function directorFor(mode) {
    if (mode === null) return null;
    return isTownBandMode(mode) ? 'bgm' : 'signals';
}
// Into or out of Signals the band fades over 800 ms (UX-3): both directors
// play through an equal-power crossfade of their director gains, and the
// outgoing one stops only once its gain has reached zero. Exported for the
// probe's switch gate, which judges each direction against this fade.
export const SIGNALS_FADE_SEC = 0.8;
const CROSSFADE_STOP_MARGIN_MS = 50;
// D3's quiet mix (5.6): with "Keep playing", a blurred window hears the Town
// band's music group fader at −3 dB; Signals has no bed. The cue bus has no
// fader here, and the engine's bed compensation (the same 3 dB) keeps the
// cues' bed-aware levels: signals are unchanged.
const BLUR_MUSIC_DB = -3;
// Quiet hours (UX-11): Signals, a little softer.
const QUIET_HOURS_CUE_DB = -6;
// 7.4: the first real urgent cue after an enable names its family, once.
const FAMILY_LINES = Object.freeze({
    summons: 'That call means an agent needs you.',
    distress: 'That call means an agent hit an error.',
    limit: 'That call means an agent hit a limit.',
});
const TEST_CALL_KINDS = new Set(Object.keys(FAMILY_LINES));
// A hidden-tab wake holds until the urgent cue has rung out (S8): its last
// note, plus the longest urgent bell decay in CueKit (distress, 3 s), plus the
// 80 ms margin before the fade closes.
const URGENT_TAIL_SEC = 3;
const WAKE_RELEASE_MARGIN_SEC = 0.08;
// A cue with no published score (an anonymous agent the score cannot key)
// still gets the summons' two-note span.
const UNSCORED_LAST_NOTE_SEC = 0.4;
// Pause in place (2.1, ENG-2): an absence longer than this, or one across a
// phase-family change (day ↔ night), rebuilds the band on return instead
// of resuming the piece where it stopped.
const RESUME_RESTART_MS = 10 * 60 * 1000;
// The context suspends once the groups' 80 ms close has certainly finished.
const PAUSE_SUSPEND_MARGIN_MS = 20;
// The signal route's ladder clock. A hidden tab's timers are throttled to
// about once a minute, which bounds a hidden reminder's lateness (≤ 60 s).
const SIGNAL_TICK_MS = 1000;
// Input that marks the operator as looking (reminders defer; L1 speaks softly).
const PRESENCE_INPUT_EVENTS = Object.freeze(['pointerdown', 'keydown', 'wheel']);
// The ladder with nobody waiting.
const NO_WAIT = Object.freeze(nextReminder(0, []));
// An entry cue's trim is the wait's held trim when it was placed this recently.
const ENTRY_TRIM_WINDOW_SEC = 1;
const ENTRY_CUE_KINDS = new Set(['summons', 'distress', 'limit']);

// SND-2: whether this browser lets an AudioContext start without a gesture
// on this page (Firefox with the site's Autoplay set to allow audio; any
// browser exposing the Autoplay Policy Detection API). Never probed by
// building a context: where the API is missing the answer is no.
export function autoplayAllowed(nav = globalThis.navigator) {
    try {
        return nav?.getAutoplayPolicy?.('audiocontext') === 'allowed';
    } catch {
        return false;
    }
}

function phaseFamily(phase) {
    return phase === 'night' ? 'night' : 'day';
}

function simulationPage() {
    try {
        const params = new URLSearchParams(globalThis.window?.location?.search);
        return params.get('sim') === '1' || params.has('retold');
    } catch {
        return false;
    }
}

// The popover's line for what the band plays (7.3, C6): the piece's title
// and its two players by their display names — one name when the lead and
// the counter read alike (the same instrument),
// the title alone when the players are unknown.
function nowPlayingLine(playing) {
    if (!playing?.piece) return 'Now · between tunes';
    const title = playing.title || playing.piece;
    const lead = INSTRUMENT_LABELS[playing.lead] ?? playing.lead;
    if (!lead) return `Now · ${title}`;
    const counter = INSTRUMENT_LABELS[playing.counter] ?? playing.counter;
    const players = counter && counter !== lead ? `${lead} & ${counter}` : lead;
    return `Now · ${title} · ${players}`;
}

// Every field of the sound view is a primitive.
function sameView(a, b) {
    if (!a) return false;
    for (const key in b) if (!Object.is(a[key], b[key])) return false;
    return true;
}

function clockTime(ms) {
    const date = new Date(ms);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function clockHour(date) {
    const hour = date.getHours();
    return `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}`;
}

export class AmbientAudioController {
    // `ownsGesture(target)` tells the unlock listener that a click belongs to
    // the sound control itself (the chip or its popover), which decides on
    // its own; `reducedMotion()` is the effective Reduce motion, which
    // *Soften sudden sounds* follows on `auto`.
    constructor({ world, ownsGesture, reducedMotion, onVisualBeatChange, simulation = simulationPage() } = {}) {
        this.world = world || null;
        this._ownsGesture = typeof ownsGesture === 'function' ? ownsGesture : null;
        this._reducedMotion = typeof reducedMotion === 'function' ? reducedMotion : null;
        this.available = this._hasAudioSupport();
        this.enabled = readStoredSoundEnabled();
        this._speaker = new SpeakerLease(defaultStorage(), { simulation });
        this._otherSpeaker = false;
        this._pageAway = false;
        // D5 (1.2): a profile from before the calibrated master is reset once
        // to the standard level; the caption follows once the route exists.
        // Then each preset's volume slot is seeded once from the old step.
        this._recalibrated = recalibrateStoredSound();
        migratePresetVolumes();
        this.mode = readStoredSoundMode();
        this.background = readSoundBackground();
        this.output = readSoundOutput();
        this.soften = readSoundSoften();
        this.energy = readSoundEnergy();
        this.quietHours = readQuietHours();
        this.hushedUntil = readHushUntil();
        this._gestureSeen = false;
        this.unlockArmed = false;
        this._activationGeneration = 0;
        this._visibilityGeneration = 0;
        this._suspendTimer = null;
        // Set while sound is paused in place: `{ at, family }`.
        this._paused = null;
        this._hiddenSummonsPending = new Set();
        this._pendingWakes = new Map();
        // Hidden-tab wakes: the newest token owns the release, which holds
        // until the latest scheduled urgent note has rung out.
        this._wakeToken = 0;
        this._wakeHoldUntil = 0;
        this._wakeCount = 0;
        // Mode crossfades: the outgoing director's stop, per director id,
        // pending until its gain has faded to zero.
        this._crossfadeStops = new Map();
        // The mode the directors are set up for (null until sound first plays
        // or while silenced by hush / quiet hours in `bgmOnly`).
        this._playingMode = null;
        this._silenced = false;
        this._activation = null;
        this._destroyPromise = null;
        this._destroyed = false;
        this._windowBlurred = false;
        // D3 (5.6): the quiet mix a blurred "Keep playing" window hears.
        this._quietMix = { active: false, preset: null };
        // 7.4: the awakening plays once per page session; the family line is
        // armed by every enable (a stored-on profile's first start counts).
        this._awakening = { count: 0, at: null, perfAt: null };
        this._enablePending = this.enabled;
        // The urgency ladder's inputs: acknowledgements (agentId → ms), the
        // reminders spent this wait, the wait's held cue trim, presence.
        this._acks = new Map();
        this._ladderHistory = [];
        this._ladderWait = null;
        this._ladder = null;
        this._lastInputAt = 0;
        this._bellRings = null;
        this._resumeFailed = false;
        this._view = null;
        // The Reminders choice, null until read again. SET writes it straight
        // to storage, and a page hears no storage event for its own write:
        // the select's `change`, a reset and each new wait drop it too.
        this._reminders = null;

        this._visualBeat = null;
        this._onVisualBeatChange = onVisualBeatChange;
        this.engine = new AudioEngine();
        this._quietActive = this._quietHoursNow();
        this.volumeStep = readPresetVolumeStep(this._effectiveMode());
        this.engine.setVolumeStep(this.volumeStep);
        this.engine.setOutput(this.output);
        this.engine.setCueTrim(this._quietActive ? QUIET_HOURS_CUE_DB : 0);
        this._applySoften();
        // One cue arbiter per engine (1.6): both directors submit through the
        // same governor and kit, so a mode switch never resets a cooldown and
        // an agent summoned just before a switch is not summoned again after
        // it. The controller owns their lifetime; directors never build or
        // destroy them.
        const governor = new CueGovernor();
        this.cues = { kit: new CueKit(this.engine, governor), governor };
        this.directors = {
            signals: new SignalDirector({
                engine: this.engine, world: this.world, cues: this.cues,
                deferUrgent: (kind, details) => this._deferUrgent(kind, details),
            }),
            bgm: new BgmDirector({
                engine: this.engine, world: this.world, cues: this.cues,
                energyMode: this.energy,
                linkOk: () => !this.directors.signals.linkLost,
                ownsSignals: () => isTownBandMode(this._playingMode) && !this._otherSpeaker,
            }),
        };
        this.engine.onIdleChange = idle => {
            for (const director of Object.values(this.directors)) director.setMutedIdle(idle);
        };
        this.directors.signals.setHiddenSummonsHandler((payload) => {
            this._handleHiddenSummons(payload);
        });
        // S7: an entry cue while the operator is looking plays the L2 voice;
        // SND-4: so does one for a session whose operator just answered in
        // its terminal. The raising update may reach this controller after
        // the call, so the agent is observed again first (idempotent).
        this._terminal = new TerminalPresence();
        const looking = (agentId = null) => {
            if (this._operatorLooking(LOOKING_L1_IDLE_MS)) return true;
            if (agentId == null) return false;
            const agent = this.world?.agents?.get?.(agentId);
            if (agent) this._observeTerminal(agent);
            return this._terminal.actedRecently(agentId, Date.now());
        };
        for (const director of Object.values(this.directors)) director.setOperatorLooking?.(looking);
        this._onAgentObserved = agent => this._observeTerminal(agent);
        this._onAgentRemoved = agent => this._terminal.forget(agent?.id);
        eventBus.on(EVENTS.AGENT_ADDED, this._onAgentObserved);
        eventBus.on(EVENTS.AGENT_UPDATED, this._onAgentObserved);
        eventBus.on(EVENTS.AGENT_REMOVED, this._onAgentRemoved);
        this._syncSpeaker();
        this._inactive = this._pageInactive();
        this.directors.signals.setHidden(this._signalsHidden());
        this.directors.bgm.setCuesEnabled(this.mode === 'bgm');
        this._syncSignalRouting();

        this._onUnlockGesture = (event) => this._handleUnlockGesture(event);
        this._onVisibility = () => this._syncPresence(!document.hidden);
        this._onStorage = ({ key }) => {
            if (key === this._speaker.key) this._syncPresence();
            else if (key == null || Object.hasOwn(SOUND_SETTING_DEFAULTS, key)) this._readSoundSettings();
        };
        this._onPageHide = () => {
            this._pageAway = true;
            this._syncPresence();
        };
        this._onPageShow = () => {
            if (!this._pageAway) return;
            this._pageAway = false;
            this._readSoundSettings();
        };
        this._onWindowBlur = () => this._handleWindowBlur();
        this._onWindowFocus = () => this._handleWindowFocus();
        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', this._onVisibility);
        }
        if (typeof window !== 'undefined') {
            window.addEventListener('blur', this._onWindowBlur);
            window.addEventListener('focus', this._onWindowFocus);
            window.addEventListener('storage', this._onStorage);
            window.addEventListener('pagehide', this._onPageHide);
            window.addEventListener('pageshow', this._onPageShow);
        }
        this._onPresenceInput = () => { this._lastInputAt = Date.now(); };
        this._onSettingChange = () => { this._reminders = null; };
        if (typeof document !== 'undefined') {
            for (const type of PRESENCE_INPUT_EVENTS) {
                document.addEventListener(type, this._onPresenceInput, { capture: true, passive: true });
            }
            document.addEventListener('change', this._onSettingChange, true);
        }
        this._onAcknowledged = (payload) => {
            if (payload?.agentId != null) this._acks.set(payload.agentId, Date.now());
        };
        eventBus.on(EVENTS.ATTENTION_ACKNOWLEDGED, this._onAcknowledged);
        // The wait opens here; its entry call may be placed by a director
        // subscribed after this one, so the capture runs again once the
        // event has reached every subscriber.
        this._onAttentionRaised = (payload) => this._handleAttentionRaised(payload);
        eventBus.on(EVENTS.ATTENTION_RAISED, this._onAttentionRaised);
        // The popover's line follows a piece change at once (7.3).
        this._onNowPlaying = () => this._publishView();
        eventBus.on(EVENTS.AUDIO_NOW_PLAYING, this._onNowPlaying);
        this._signalTimer = setInterval(() => this._signalTick(), SIGNAL_TICK_MS);

        // SND-2: a context the browser itself suspends or interrupts reads
        // armed at once, and any click starts it again.
        this._watchedContext = null;
        this._onContextState = () => this._handleContextState();
        if (this.enabled) {
            this._armUnlockListeners();
            // A returning user who already clicked before the idle build
            // (sticky activation), or a browser that allows autoplay here,
            // starts sound without a click (SND-2: a reload never leaves a
            // stored-on profile silently armed where it need not be).
            if (this.mayStart) this._startActivation();
        }

        if (typeof window !== 'undefined') {
            this._debugHelper = () => this._debugSnapshot();
            window.__claudevilleAudio = this._debugHelper;
        }
        if (this._recalibrated) eventBus.emit(EVENTS.AUDIO_RECALIBRATED, { message: SOUND_RECALIBRATED_MESSAGE });
        this._emitBellState();
        this._publishView();
    }

    // Chrome's sticky activation makes `context.resume()` legal after any
    // earlier gesture on the page, not only one this controller observed.
    get userActivated() {
        return this._gestureSeen
            || globalThis.navigator?.userActivation?.hasBeenActive === true;
    }

    /** Whether sound may start now without waiting for a click. */
    get mayStart() {
        return this.userActivated || autoplayAllowed();
    }

    /** The preset the listener chose: `off | signals | townBand | townBandOnly`. */
    get preset() {
        return this.enabled ? presetForMode(this.mode) : 'off';
    }

    /** The last preset that is not Off: the chip turns it back on. */
    get lastPreset() {
        return presetForMode(this.mode);
    }

    get hushed() {
        return this.enabled && (hushActive(this.hushedUntil, Date.now()) || this._quietActive);
    }

    // The chip, or `M`: Off ↔ the last preset. A control that is on but not
    // yet playing (armed) starts sound when clicked; only a sounding control
    // turns it off. Every call is a user activation.
    toggleFromUser() {
        if (!this.available || this._destroyed) return this.preset;
        this._gestureSeen = true;
        this._syncSpeaker(true);
        if (this.enabled && !this.isRunning() && !this._pageInactive()) {
            this._startActivation(true);
            return this.preset;
        }
        return this.setPreset(this.enabled ? 'off' : this.lastPreset, { fromUser: true });
    }

    // SND-2: the notice's START SOUND. A user activation that only ever
    // starts sound already on; it never turns sound off, so a click that
    // lands after the page's own unlock gesture started it is harmless.
    startFromUser() {
        if (!this.available || this._destroyed) return this.preset;
        this._gestureSeen = true;
        this._syncSpeaker(true);
        if (this.enabled && !this.isRunning() && !this._activation && !this._pageInactive()) {
            this._startActivation(true);
        }
        return this.preset;
    }

    /**
     * Choose how to listen (7.2). `fromUser` marks the call as a user
     * activation (the popover, SET, the invite), which may start the
     * context. Returns the preset now chosen.
     */
    setPreset(preset, { fromUser = false } = {}) {
        if (!this.available || this._destroyed || !SOUND_PRESETS.includes(preset)) return this.preset;
        if (fromUser) this._gestureSeen = true;
        if (preset === 'off') {
            if (this.enabled) {
                this.enabled = false;
                writeStoredSoundEnabled(false);
                this._syncSpeaker();
                this._enablePending = false;
                this.cues.kit.armFamilyLine(null);
                this._removeUnlockListeners();
                this._deactivate();
            }
            this._emitBellState();
            this._publishView();
            return this.preset;
        }
        const mode = modeForPreset(preset);
        if (mode !== this.mode) {
            this.mode = writeStoredSoundMode(mode);
            this._applyVolume();
        }
        if (!this.enabled) {
            this.enabled = true;
            writeStoredSoundEnabled(true);
            this._applyVolume();
            // 7.4: the first real urgent cue after this enable names its family.
            this._enablePending = true;
            this._armUnlockListeners();
            if (fromUser) this._syncSpeaker(true);
            this._startActivation(fromUser);
        } else if (this.isRunning()) {
            this._applyEffectiveMode();
        } else if (fromUser) {
            this._syncSpeaker(true);
            this._startActivation(fromUser);
        }
        this._emitBellState();
        this._publishView();
        return this.preset;
    }

    /** Reset the remembered mode (used by Reset to defaults while sound is off). */
    resetMode(mode = DEFAULT_SOUND_MODE) {
        if (this._destroyed) return this.mode;
        this._reminders = null;
        this.mode = writeStoredSoundMode(mode);
        this._applyVolume();
        if (this.enabled && this.isRunning()) this._applyEffectiveMode();
        this._emitBellState();
        this._publishView();
        return this.mode;
    }

    // Playing, as the listener would hear it: the context runs and the active
    // director is running and not paused (or intentionally silenced by hush /
    // quiet hours in Town band only). Anything less is armed or off.
    isRunning() {
        if (this.engine.context?.state !== 'running') return false;
        if (this._silenced && this._effectiveMode() === null) return !this._pageInactive();
        const id = directorFor(this._playingMode ?? this._effectiveMode());
        if (!id) return false;
        const director = this.directors[id];
        return director.running === true && !director.paused;
    }

    _visualBeatEnabled() {
        return !this._destroyed && isTownBandPreset(this.preset) && this.volumeStep > 0
            && !this.hushed && this.directors.bgm.running && !this.directors.bgm.paused
            && !globalThis.document?.hidden && !this._reducedMotion?.()
            && this.directors.bgm._atmosphere?.motion?.particleEnabled !== false;
    }

    _setVisualBeat(beat) {
        if (this._visualBeat === beat) return;
        this._visualBeat?.dispose();
        this._visualBeat = beat;
        this._onVisualBeatChange?.(beat);
        eventBus.emit(EVENTS.AUDIO_VISUAL_BEAT, { beat });
    }

    getVisualBeat() {
        const band = this.directors.bgm;
        if (!this._visualBeatEnabled() || this.engine.context?.state !== 'running'
            || !band.player) {
            this._setVisualBeat(null);
        } else if (!this._visualBeat) {
            this._setVisualBeat(createVisualBeat({
                engine: this.engine, sequencer: band.player, musicClock: this.engine.musicClock,
                isEnabled: () => this._visualBeatEnabled(),
            }));
        }
        // A renderer attached during a breath still needs this observer
        // when the next tune starts. Its active() follows the clock.
        return this._visualBeat ?? null;
    }

    // Master volume as a whole step 0–10 (1.2) for the preset now heard
    // (7.8: each keeps its own); the engine applies the step law after the
    // ceiling.
    setVolumeStep(step) {
        if (this._destroyed) return this.volumeStep;
        this.volumeStep = writePresetVolumeStep(this._effectiveMode(), soundStep(step, this.volumeStep));
        this.engine.setVolumeStep(this.volumeStep);
        this._syncSignalRouting();
        this._emitBellState();
        this._publishView();
        return this.volumeStep;
    }

    setBackground(background) {
        if (this._destroyed || !SOUND_BACKGROUNDS.includes(background)) return this.background;
        this.background = writeSoundBackground(background);
        this._syncPresence();
        this._publishView();
        return this.background;
    }

    // 7.7: Speakers · Headphones · Mono, Soften sudden sounds.
    setOutput(output) {
        if (this._destroyed) return this.output;
        this.output = writeSoundOutput(output);
        this.engine.setOutput(this.output);
        this._publishView();
        return this.output;
    }

    setSoften(setting) {
        if (this._destroyed) return this.soften;
        this.soften = writeSoundSoften(setting);
        this._applySoften();
        this._publishView();
        return this.soften;
    }

    setEnergy(setting) {
        if (this._destroyed || !SOUND_ENERGIES.includes(setting)) return this.energy;
        this.energy = writeSoundEnergy(setting);
        this.directors.bgm?.setEnergyMode?.(this.energy);
        this._publishView();
        return this.energy;
    }

    /** Reduce motion changed: `auto` soften follows it. */
    syncReducedMotion() {
        if (this._destroyed) return;
        this._applySoften();
        this._publishView();
    }

    _applySoften() {
        this.engine.setSoften(softenActive(this.soften, this._reducedMotion?.() ?? false));
    }

    // Hush and quiet hours (7.7, UX-11) drop Town band to Signals (the summons
    // still sounds) and fade Town band only to silence without turning bells on.
    // Expiry fades back to the chosen preset, with no bells.
    hush(ms = HUSH_DURATION_MS) {
        if (this._destroyed) return this.hushedUntil;
        const duration = Math.max(0, Number(ms) || 0);
        this.hushedUntil = writeHushUntil(duration > 0 ? Date.now() + duration : 0);
        this._applyEffectiveMode();
        this._publishView();
        return this.hushedUntil;
    }

    resumeFromHush() {
        return this.hush(0);
    }

    setQuietHours(setting) {
        if (this._destroyed) return this.quietHours;
        this.quietHours = writeQuietHours(setting);
        this._syncQuietHours();
        this._publishView();
        return this.quietHours;
    }

    _quietHoursNow() {
        return inQuietHours(this.quietHours, new Date());
    }

    _syncQuietHours() {
        const active = this._quietHoursNow();
        if (active === this._quietActive) return;
        this._quietActive = active;
        this.engine.setCueTrim(active ? QUIET_HOURS_CUE_DB : 0);
        this._applyEffectiveMode();
    }

    /**
     * A sample of a call at the current volume (7.5's invite plays the
     * bucket that triggered it; the popover's preview is the summons). Not
     * a fact: no caption, no governor. Waits for an enable in flight;
     * resolves false when sound is not playing.
     */
    async testCall(kind = 'summons') {
        if (this._destroyed || !TEST_CALL_KINDS.has(kind)) return false;
        if (this.enabled && !this.isRunning() && !this._activation) this.startFromUser();
        if (this._activation) await this._activation;
        if (this._destroyed || !this.enabled || this._otherSpeaker || !this.engine.started || this.engine.context?.state !== 'running') return false;
        return this.cues.kit.play(kind, { test: true, phase: this.directors.signals.currentPhase() });
    }

    playPreviewBell() {
        return this.testCall('summons');
    }

    /**
     * A hand on the sound control (a press, or the presets opening): build the
     * context, its worklets and graph ahead of the enable click, silent and
     * suspended, so the click's awakening does not wait for them (7.4). Never
     * on its own: a context exists only once the listener reaches for sound.
     */
    prewarm() {
        if (!this.available || this._destroyed || this.isRunning()) return;
        this.engine.prewarm?.();
    }

    // Signals while hushed or in quiet hours for Town band (or Signals);
    // null (silence/paused music) for Town band only so hush never turns
    // signal bells on.
    _effectiveMode() {
        if (this.enabled && (hushActive(this.hushedUntil, Date.now()) || this._quietActive)) {
            return this.mode === 'bgmOnly' ? null : 'signals';
        }
        return this.mode;
    }

    _bellsEnabled() {
        const effective = this._effectiveMode();
        return Boolean(this.enabled && this.volumeStep !== 0 && effective !== null && effective !== 'bgmOnly');
    }

    _signalsAudible() {
        return this._bellsEnabled() && !this._otherSpeaker && !this._pageAway;
    }

    get director() {
        const id = directorFor(this._playingMode ?? this._effectiveMode());
        return id ? this.directors[id] : this.directors.signals;
    }

    _applyVolume() {
        const step = readPresetVolumeStep(this._effectiveMode());
        if (step === this.volumeStep) return;
        this.volumeStep = step;
        this.engine.setVolumeStep(step);
    }

    // Carry playing sound to the mode it should now be heard in: a preset
    // change, a hush or its end, quiet hours starting or ending. Sound that
    // is not playing only records it; the next start uses it.
    _applyEffectiveMode() {
        this._applyVolume();
        const next = this._effectiveMode();
        const previous = this._playingMode;
        const wasSilenced = this._silenced;
        // A paused band keeps its playing mode through a whole hush, but
        // returning to its volume slot can still change who rings the bell.
        if (next === previous || (!wasSilenced && previous === null)) {
            this._syncSignalRouting();
            this._emitBellState();
            return;
        }
        const prevDir = directorFor(previous);
        const active = this.enabled && !this._pageInactive() && this.engine.context?.state === 'running'
            && (wasSilenced || (prevDir !== null && this.directors[prevDir].running === true && !this.directors[prevDir].paused));
        if (!active) {
            this._syncSignalRouting();
            this._emitBellState();
            // Paused or stopping: the next start builds `next` from scratch.
            if (!this._paused) {
                this._playingMode = null;
                this._silenced = false;
            }
            return;
        }
        if (next === null) {
            this._playingMode = null;
            this._silenced = true;
            for (const id of DIRECTOR_IDS) {
                if (this.directors[id].running) this._fadeOutDirector(id);
            }
            this._syncQuietMix();
            this._syncSignalRouting();
            this._emitBellState();
            this._publishView();
            return;
        }
        this._silenced = false;
        const nextDir = directorFor(next);
        if (prevDir !== null && prevDir === nextDir && this.directors[nextDir].running) {
            // Seamless in-place switch (bgm ↔ bgmOnly): keep the current piece
            // running with no crossfade or restart.
            this._playingMode = next;
            if (nextDir === 'bgm') this.directors.bgm.setCuesEnabled(next === 'bgm');
            this._syncQuietMix();
            this._syncSignalRouting();
            this._emitBellState();
            this._publishView();
            return;
        }
        this._playingMode = next;
        if (nextDir === 'bgm') this.directors.bgm.setCuesEnabled(next === 'bgm');
        if (prevDir !== null && prevDir !== nextDir && this.directors[prevDir].running) {
            this._crossfade(prevDir, nextDir);
        } else {
            const incoming = this.directors[nextDir];
            this._cancelCrossfadeStop(nextDir);
            if (!incoming.running) {
                this.engine.fadeDirector(nextDir, 0, { duration: 0 });
                this.directors.signals.setSignalRouting(nextDir !== 'bgm');
                incoming.start();
            }
            this.engine.fadeDirector(nextDir, 1, { duration: SIGNALS_FADE_SEC });
        }
        this._syncQuietMix();
        this._syncSignalRouting();
        this._emitBellState();
        this._publishView();
    }

    // Equal-power crossfade of the two director gains (engine.fadeDirector).
    // The incoming director starts silent unless it is still fading out from
    // a switch moments ago, in which case it turns around from where it is.
    _crossfade(outgoingId, incomingId) {
        const seconds = SIGNALS_FADE_SEC;
        const incoming = this.directors[incomingId];
        this._cancelCrossfadeStop(incomingId);
        if (!incoming.running) {
            this.engine.fadeDirector(incomingId, 0, { duration: 0 });
            this.directors.signals.setSignalRouting(incomingId !== 'bgm');
            incoming.start();
        }
        this.engine.fadeDirector(incomingId, 1, { duration: seconds });
        const end = this.engine.fadeDirector(outgoingId, 0, { duration: seconds });
        const fadeEnd = Number.isFinite(end) ? end : this.engine.now() + seconds;
        const delayMs = Math.max(0, (fadeEnd - this.engine.now()) * 1000) + CROSSFADE_STOP_MARGIN_MS;
        // The timer only wakes the stop; the fade itself lives on the audio
        // clock, and the director's own stop ramp declicks what is left.
        this._crossfadeStops.set(outgoingId, setTimeout(() => {
            this._crossfadeStops.delete(outgoingId);
            if (this._destroyed || directorFor(this._playingMode) === outgoingId) return;
            this.directors[outgoingId].stop();
            this._syncSignalRouting();
        }, delayMs));
        this._syncSignalRouting();
    }

    _fadeOutDirector(id) {
        this._cancelCrossfadeStop(id);
        const end = this.engine.fadeDirector(id, 0, { duration: SIGNALS_FADE_SEC });
        const fadeEnd = Number.isFinite(end) ? end : this.engine.now() + SIGNALS_FADE_SEC;
        const delayMs = Math.max(0, (fadeEnd - this.engine.now()) * 1000) + CROSSFADE_STOP_MARGIN_MS;
        this._crossfadeStops.set(id, setTimeout(() => {
            this._crossfadeStops.delete(id);
            if (this._destroyed || directorFor(this._playingMode) === id) return;
            if (this._silenced && this._effectiveMode() !== null) return;
            this._stopDirector(id);
            this._syncSignalRouting();
        }, delayMs));
    }

    _cancelCrossfadeStop(id) {
        const timer = this._crossfadeStops.get(id);
        if (timer == null) return;
        clearTimeout(timer);
        this._crossfadeStops.delete(id);
    }

    _stopDirector(id) {
        this._cancelCrossfadeStop(id);
        if (id === 'bgm') {
            this._setVisualBeat(null);
        }
        this.directors[id].stop();
    }

    _stopDirectors() {
        for (const id of DIRECTOR_IDS) this._stopDirector(id);
        this._playingMode = null;
        this._silenced = false;
    }

    // D3 (5.6): a visible window without focus and with "Keep playing"
    // hears the quiet mix of the mode it plays — the Town band's music
    // fader at BLUR_MUSIC_DB, the bed compensated by as much — and focus
    // restores the fader at its 50 ms glide. "Signals only" pauses instead
    // (hidden).
    _syncQuietMix() {
        const active = this._windowBlurred
            && this.background === 'play'
            && !(typeof document !== 'undefined' && document.hidden);
        const preset = active ? this._effectiveMode() : null;
        if (active === this._quietMix.active && preset === this._quietMix.preset) return;
        this._quietMix = { active, preset };
        const quiet = isTownBandMode(preset);
        this.engine.setGroupLevel('music', quiet ? 10 ** (BLUR_MUSIC_DB / 20) : 1);
        this.engine.setBedCompensation(quiet ? -BLUR_MUSIC_DB : 0);
    }

    // One activation at a time; `testCall` waits for it.
    _startActivation(fromUser = false) {
        const activation = this._activate(fromUser).finally(() => {
            if (this._activation === activation) this._activation = null;
            this._syncSignalRouting();
            this._emitBellState();
            this._publishView();
        });
        this._activation = activation;
        return activation;
    }

    async _activate(fromUser) {
        this._syncSpeaker();
        if (!this.enabled || !this.available || this._destroyed || this._pageInactive()) return;
        if (this._suspendTimer) {
            clearTimeout(this._suspendTimer);
            this._suspendTimer = null;
        }
        this._inactive = false;
        this._applyVolume();
        // A pending hidden-tab wake no longer owns the release.
        this._wakeToken++;
        this._wakeHoldUntil = 0;
        this.directors.signals.setHidden(false);
        // Keep the boot route until the band has actually resumed.
        this._syncSignalRouting();
        const activationGeneration = ++this._activationGeneration;
        const visibilityGeneration = this._visibilityGeneration;
        let ready = false;
        try {
            ready = await this.engine.ensureContext(fromUser ? {} : { bounded: true });
        } catch {
            if (activationGeneration === this._activationGeneration) this._resumeFailed = true;
            return;
        }
        if (
            !this.enabled
            || this._destroyed
            || this._pageInactive()
            || !this._speaker.owns()
            || activationGeneration !== this._activationGeneration
            || visibilityGeneration !== this._visibilityGeneration
        ) {
            await this._suspendIfIdle();
            return;
        }

        this._watchContext();
        this._resumeFailed = !ready && !this.engine.running;
        if (this._resumeFailed) return;
        this.engine.start();
        // The latch goes first, before any director builds (7.4), unless
        // starting silenced (e.g. Town band only during quiet hours).
        if (this._effectiveMode() !== null) this._awaken();
        // Back from an absence: continue the piece where it stopped, unless
        // the absence was long or crossed day ↔ night, which rebuilds.
        const away = this._paused;
        this._paused = null;
        if (away && !this._resumable(away)) this._stopDirectors();
        for (const director of Object.values(this.directors)) {
            if (director.paused) director.resume();
        }
        const mode = this._effectiveMode();
        if ((this._playingMode !== null || this._silenced) && this._playingMode !== mode) {
            // A hush that began or ended while away.
            this._applyEffectiveMode();
        } else if (mode === null) {
            for (const id of DIRECTOR_IDS) if (this.directors[id].running) this._stopDirector(id);
            this._playingMode = null;
            this._silenced = true;
        } else {
            this._silenced = false;
            this._playingMode = mode;
            const id = directorFor(mode);
            if (id === 'bgm') this.directors.bgm.setCuesEnabled(mode === 'bgm');
            const director = this.directors[id];
            // Only the mode's own director plays after a fresh start.
            for (const other of DIRECTOR_IDS) if (other !== id && this.directors[other].running) this._stopDirector(other);
            // A crossfade interrupted by a disable, or a rebuild, may have
            // left this director's gain part-way; a fresh start plays at
            // full level.
            if (!director.running) this.engine.fadeDirector(id, 1, { duration: 0 });
            director.start();
        }
        if (this._enablePending) {
            this._enablePending = false;
            this.cues.kit.armFamilyLine(FAMILY_LINES);
        }
        this._syncQuietMix();
        this._syncSignalRouting();
        this._removeUnlockListeners();
    }

    // 7.4: the first time sound starts in a page session, a latch and two
    // small bells within 150 ms, then the preset fades in. Never again in
    // this session (later enables only fade). Returns true when it played.
    _awaken() {
        if (this._awakening.count > 0) return false;
        const played = this.cues.kit.playAwaken?.({ phase: this.directors.signals.currentPhase() });
        if (!played) return false;
        const contextTime = this.engine.now();
        const perfAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
        this._awakening = { count: 1, at: contextTime, perfAt };
        eventBus.emit(EVENTS.AUDIO_AWAKENED, { contextTime, perfAt, preset: this.preset });
        return true;
    }

    _deactivate({ forceSuspend = false, visibilityGeneration = this._visibilityGeneration } = {}) {
        this._activationGeneration++;
        this._activation = null;
        this._wakeToken++;
        this._wakeHoldUntil = 0;
        this._paused = null;
        this._stopDirectors();
        // Pending routine cues describe a moment the listener has left.
        this.cues.governor.clearRoutine();
        this._syncSignalRouting();
        this.engine.stop();
        if (this._suspendTimer) clearTimeout(this._suspendTimer);
        this._suspendTimer = setTimeout(() => {
            this._suspendTimer = null;
            if (this._destroyed) return;
            const hiddenGenerationMatches = (
                forceSuspend
                && this._pageInactive()
                && visibilityGeneration === this._visibilityGeneration
            );
            if (!this.enabled || hiddenGenerationMatches) void this.engine.suspend();
        }, 800);
        this._publishView();
    }

    _handleUnlockGesture(event) {
        if (!this.enabled || this.isRunning()) return;
        // The sound control's own click decides through toggleFromUser.
        if (event?.target && this._ownsGesture?.(event.target)) return;

        this._gestureSeen = true;
        this._syncSpeaker(true);
        this._startActivation(true);
    }

    // Storage events are notifications. Read the complete current settings
    // together so rapid preset/volume changes cannot replay an older value.
    _readSoundSettings() {
        if (this._destroyed) return;
        const enabled = this.enabled;
        this.enabled = readStoredSoundEnabled();
        this.mode = readStoredSoundMode();
        this.background = readSoundBackground();
        this.output = readSoundOutput();
        this.soften = readSoundSoften();
        this.energy = readSoundEnergy();
        this.hushedUntil = readHushUntil();
        this.quietHours = readQuietHours();
        this._reminders = null;
        this._quietActive = this._quietHoursNow();
        this.engine.setCueTrim(this._quietActive ? QUIET_HOURS_CUE_DB : 0);
        this.engine.setOutput(this.output);
        this.directors.bgm?.setEnergyMode?.(this.energy);
        this._applySoften();
        this._applyVolume();
        if (enabled !== this.enabled) {
            this._enablePending = this.enabled;
            if (this.enabled) this._armUnlockListeners();
            else {
                this.cues.kit.armFamilyLine(null);
                this._removeUnlockListeners();
                this._deactivate();
            }
        }
        this._syncPresence();
        if (this.enabled && !enabled && this.mayStart && !this._pageInactive() && !this._activation) this._startActivation();
        if (this.enabled) this._applyEffectiveMode();
        this._syncSignalRouting();
        this._emitBellState();
        this._publishView();
    }

    // `poll` (the 1 Hz tick) lets the lease answer from memory.
    _syncSpeaker(claim = false, { poll = false } = {}) {
        if (!this._speaker) return;
        const wasOther = this._otherSpeaker;
        let state = null;
        if (this.enabled && this.available && !this._pageAway && this.mayStart) {
            const hidden = Boolean(globalThis.document?.hidden);
            const focused = !hidden && !this._windowBlurred && (globalThis.document?.hasFocus?.() ?? true);
            state = { focused, hidden, claim };
        }
        const speaks = poll ? this._speaker.poll(state) : this._speaker.sync(state);
        this._otherSpeaker = this.enabled && !this._pageAway && !speaks;
        if (wasOther === this._otherSpeaker) return;
        if (this._otherSpeaker) {
            // The cue bus bypasses the paused director gains. Close it too,
            // including a wake that was still waiting for context.resume().
            this._wakeToken++;
            this._wakeHoldUntil = 0;
            this.engine.stop();
            if (this._inactive) void this.engine.suspend();
        }
        this._syncSignalRouting();
        this._emitBellState();
    }

    // One presence transition for tab visibility, window focus and the
    // background setting. Hidden (or blurred with "Signals only") pauses
    // playing sound in place and routes urgent cues through the wake;
    // returning resumes it. Blurred with "Keep playing" is the quiet mix.
    _syncPresence(claim = false, { poll = false } = {}) {
        if (this._destroyed) return;
        this._syncSpeaker(claim, { poll });
        this._syncQuietMix();
        // Visibility can change while another tab keeps the lease.
        const hidden = this._signalsHidden();
        if (hidden !== this.directors.signals.hidden) this.directors.signals.setHidden(hidden);
        const inactive = this._pageInactive();
        if (inactive === this._inactive) return;
        this._inactive = inactive;
        const visibilityGeneration = ++this._visibilityGeneration;
        if (inactive) {
            if (DIRECTOR_IDS.some((id) => this.directors[id].running)) this._pause(visibilityGeneration);
            else this._deactivate({ forceSuspend: true, visibilityGeneration });
            return;
        }
        if (this.enabled && this.mayStart) this._startActivation();
        else this.directors.signals.setSignalRouting(true);
        this._publishView();
    }

    // Pause in place: every running director stops its scheduling and closes
    // its groups (80 ms); once they are silent the context suspends, which
    // freezes the audio clock with the committed notes still on it.
    _pause(visibilityGeneration) {
        this._activationGeneration++;
        this._activation = null;
        // Pending routine cues describe a moment the listener has left.
        this.cues.governor.clearRoutine();
        let silentAt = this.engine.now();
        for (const id of DIRECTOR_IDS) {
            const director = this.directors[id];
            if (director.running) silentAt = Math.max(silentAt, director.pause());
        }
        this._paused ??= {
            at: Date.now(),
            family: phaseFamily(this.directors.signals.currentPhase()),
        };
        this._syncSignalRouting();
        clearTimeout(this._suspendTimer);
        const waitMs = Math.max(0, (silentAt - this.engine.now()) * 1000) + PAUSE_SUSPEND_MARGIN_MS;
        this._suspendTimer = setTimeout(() => {
            this._suspendTimer = null;
            if (this._destroyed || visibilityGeneration !== this._visibilityGeneration) return;
            if (this._pageInactive()) void this.engine.suspend();
        }, waitMs);
        this._publishView();
    }

    _resumable(away) {
        return Date.now() - away.at <= RESUME_RESTART_MS
            && phaseFamily(this.directors.signals.currentPhase()) === away.family;
    }

    _handleWindowBlur() {
        if (this._destroyed || this._windowBlurred) return;
        this._windowBlurred = true;
        // Re-read on every blur so a change made in another tab applies.
        this.background = readSoundBackground();
        this._syncPresence();
    }

    _handleWindowFocus() {
        if (this._destroyed) return;
        this._windowBlurred = false;
        this._syncPresence(true);
    }

    _signalsHidden() {
        // Only the speaker needs a wake path on blur. A visible listener
        // in another window still receives event captions.
        return this._pageAway || Boolean(globalThis.document?.hidden)
            || (!this._otherSpeaker && this._windowBlurred && this.background === 'signals');
    }

    _pageInactive() {
        return this._otherSpeaker || this._signalsHidden();
    }

    _syncSignalRouting() {
        const hidden = this._pageInactive();
        const bgmOwnsSignals = this.enabled && !hidden
            && directorFor(this._playingMode) === 'bgm' && this.directors.bgm.running && !this.directors.bgm.paused;
        this.directors.signals.setSignalRouting(!bgmOwnsSignals);
        this.directors.signals.setCuesEnabled(this._signalsAudible());
    }

    // While a foreground speaker is resuming, submitting to the governor
    // would spend the entry cooldown on a silent score. Recheck the lease
    // even if the other window's storage event has not arrived yet.
    _deferUrgent(kind, details, { retryIdle = true } = {}) {
        if (retryIdle && !this._activation && this.enabled && !this._pageInactive()
            && this._speaker.owns() && (this.engine.idleResumeFailed || this._resumeFailed)) {
            this._startActivation();
        }
        if (!this._activation || this._pageInactive()) return false;
        void this._activation.then(() => {
            if (this._destroyed) return;
            if (this._pageInactive()) {
                this._handleHiddenSummons({ ...details, audioCueKind: kind });
                return;
            }
            // A second handoff may have started while the first was pending.
            if (this._deferUrgent(kind, details, { retryIdle: false })) return;
            const audible = this._signalsAudible() && this._speaker.owns() && this.engine.running && this.engine.started;
            this.directors.signals.cue(kind, audible ? details : { ...details, announceOnly: true });
        });
        return true;
    }

    async _suspendIfIdle() {
        if (this._pageInactive() && !this._hiddenSummonsPending.size && !this._wakeHoldUntil) {
            await this.engine.suspend();
        }
    }

    // An urgent cue while sound is away: wake the cue path at full level
    // (the bed and music stay closed), play the cue, hold until it has rung
    // out, then suspend. Without audible signals (Off or Town band only) it
    // captions without waking the AudioContext.
    _handleHiddenSummons(payload) {
        if (this._destroyed) return;
        const agentId = payload?.agentId ?? payload?.agent?.id ?? null;
        const pendingKey = agentId ?? '__anonymous__';
        if (this._hiddenSummonsPending.has(pendingKey)) return;
        this._hiddenSummonsPending.add(pendingKey);

        const generation = this._visibilityGeneration;
        const pendingWakes = this._pendingWakes ??= new Map();
        const finishNoWake = () => this._hiddenSummonsPending.delete(pendingKey);
        if (!this._signalsAudible() || !this.available || !this.mayStart || this._speaker?.owns() === false) {
            this._playHiddenUrgent({ ...payload, announceOnly: true });
            finishNoWake();
            return;
        }

        // The wake owns suspension from here.
        if (this._suspendTimer) {
            clearTimeout(this._suspendTimer);
            this._suspendTimer = null;
        }

        let resolveWake;
        const promise = new Promise((resolve) => { resolveWake = resolve; });
        const wakeEntry = { promise, resolve: resolveWake };
        pendingWakes.set(pendingKey, wakeEntry);
        const finish = (rang = false) => {
            this._hiddenSummonsPending.delete(pendingKey);
            if (pendingWakes.get(pendingKey) === wakeEntry) pendingWakes.delete(pendingKey);
            resolveWake(Boolean(rang));
        };

        void (async () => {
            let woke = false;
            try {
                woke = await this.engine.wake();
            } catch {
                woke = false;
            }
            if (this._destroyed) {
                finish(false);
                return;
            }
            // If the user returned while resume was in flight, the cue still
            // plays through whichever path now owns the audio, for its caption.
            const kind = this._urgentKind(payload);
            const audible = this._signalsAudible() && this._speaker?.owns() !== false;
            if (generation === this._visibilityGeneration && audible) this._resumeFailed = !woke;
            this._emitBellState();
            this._playHiddenUrgent(woke && audible ? payload : { ...payload, announceOnly: true });
            finish(woke && audible);
            if (!woke || !audible || generation !== this._visibilityGeneration) {
                // stop() can invalidate the wake while resume() is pending.
                // Its late completion can leave a non-speaker running.
                await this._suspendIfIdle();
                return;
            }

            this._wakeCount++;
            this._wakeHoldUntil = Math.max(this._wakeHoldUntil, this._urgentReleaseTime(kind, agentId));
            const token = ++this._wakeToken;
            // Let every wake that resumed in the same turn play first, so the
            // release is scheduled once, after the latest note.
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (this._destroyed || token !== this._wakeToken) return;
            const owns = await this.engine.endWake(this._wakeHoldUntil);
            if (
                !owns
                || this._destroyed
                || token !== this._wakeToken
                || generation !== this._visibilityGeneration
                || !this._pageInactive()
            ) return;
            this._wakeHoldUntil = 0;
            await this.engine.suspend();
        })();
    }

    _handleAttentionRaised(payload) {
        this._openLadderWait();
        const agentId = payload?.agentId ?? payload?.agent?.id ?? null;
        const pendingKey = agentId ?? '__anonymous__';
        const wake = this._pendingWakes?.get(pendingKey);
        if (wake && payload && typeof payload === 'object') payload.audioWake = wake.promise;
        queueMicrotask(() => this._captureEntryTrim());
    }

    _urgentKind(payload) {
        return payload?.audioCueKind || 'summons';
    }

    _playHiddenUrgent(payload) {
        return this.directors.signals.cue(this._urgentKind(payload), payload);
    }

    // Audio time at which the wake may start closing: the cue's last
    // published note (CueScore, heard time) plus the urgent tail and margin.
    _urgentReleaseTime(kind, agentId) {
        const now = this.engine.now();
        const nowMs = typeof performance !== 'undefined' && typeof performance.now === 'function'
            ? performance.now()
            : Date.now();
        const count = cueNoteCount(kind, agentId, nowMs);
        const lastMs = count > 0 ? cueNoteTime(kind, agentId, count - 1, nowMs) : null;
        const lastNote = Number.isFinite(lastMs)
            ? now + Math.max(0, (lastMs - nowMs) / 1000)
            : now + UNSCORED_LAST_NOTE_SEC;
        return lastNote + URGENT_TAIL_SEC + WAKE_RELEASE_MARGIN_SEC;
    }

    // ─── The urgency ladder (plan 3.3) ────────────────────────────────────

    _presence() {
        const doc = typeof document !== 'undefined' ? document : null;
        return {
            visible: doc ? !doc.hidden : false,
            focused: typeof doc?.hasFocus === 'function' ? doc.hasFocus() : !this._windowBlurred,
            lastInputAt: this._lastInputAt,
        };
    }

    _operatorLooking(idleMs) {
        return isOperatorLooking(this._presence(), Date.now(), idleMs);
    }

    _observeTerminal(agent) {
        if (this._destroyed || !agent) return;
        const now = Date.now();
        this._terminal.observe(agent, now, { audible: isAudibleAgent(agent, now) });
    }

    // A wait begins with its entry cue; that cue's bed-aware trim is held
    // for every reminder of the wait (S2), so L2 stays under L1 however the
    // bed swells. Without a heard entry the first reminder's trim is held.
    _openLadderWait() {
        if (this._destroyed || this._ladderWait) return;
        this._reminders = null;
        this._ladderWait = { heldTrimDb: null, openedAt: this.engine.now() };
        this._captureEntryTrim();
    }

    // The entry call is taken whenever its director places it: by the
    // signals director before this controller hears `attention:raised`, by
    // the Town band after (BgmDirector subscribes later), so the capture is
    // retried once the event has reached every subscriber and on the next
    // ladder ticks, until a trim is held. Only an entry voice scheduled within
    // ENTRY_TRIM_WINDOW_SEC of the opening counts.
    _captureEntryTrim() {
        const wait = this._ladderWait;
        if (!wait || wait.heldTrimDb != null) return;
        const level = this.cues.kit.lastLevel;
        if (level
            && ENTRY_CUE_KINDS.has(level.kind)
            && Number.isFinite(level.trimDb)
            && Math.abs(level.at - wait.openedAt) <= ENTRY_TRIM_WINDOW_SEC) {
            wait.heldTrimDb = level.trimDb;
        }
    }

    _closeLadderWait() {
        this._ladderWait = null;
        this._ladderHistory = [];
        this._acks.clear();
    }

    // The audible agents the ladder can follow. The audio view names the
    // actionable ones, so a village where nobody waits costs nothing;
    // without that list the whole roster is read.
    _ladderAgents(now) {
        const ids = this.world?.actionableIds;
        if (!ids) return audibleAgents(this.world, now);
        const agents = [];
        for (const id of ids) {
            const agent = this.world.agents.get(id);
            if (isAudibleAgent(agent, now)) agents.push(agent);
        }
        return agents;
    }

    // The ladder, once a second, sound or no sound: never from stale data,
    // never while the feed is lost (SIG-9), never for a wait nobody is in.
    _ladderTick() {
        if (this._destroyed) return;
        const now = Date.now();
        if (this.directors.signals.linkLost) return;
        const agents = this._ladderAgents(now);
        const ladder = agents.length ? nextReminder(now, agents, this._acks, {
            reminders: this._reminders ??= readReminderSetting(),
            presence: this._presence(),
        }, this._ladderHistory) : NO_WAIT;
        this._ladder = ladder;
        if (!ladder.count) {
            if (this._ladderWait) this._closeLadderWait();
            return;
        }
        this._openLadderWait();
        this._captureEntryTrim();
        for (const agentId of this._acks.keys()) {
            // An agent that is only between waits keeps its acknowledgement.
            const agent = this.world.agents?.get?.(agentId) ?? agents.find(({ id }) => id === agentId);
            if (!isAudibleAgent(agent, now)) this._acks.delete(agentId);
        }
        this._ladderHistory = this._ladderHistory.filter((entry, index, all) => (
            index === all.length - 1 || now - entry.at < REMINDER_CAPS.windowMs
        ));
        if (ladder.level > 0 && ladder.due <= now) this._playReminder(ladder, agents, now);
    }

    // The director that owns the signal route plays it (a hidden page hands
    // it to the wake). A reminder refused inside an urgent guard is spent,
    // not queued: it covers its step without counting toward the caps.
    _playReminder(ladder, agents, now) {
        const agent = agents.find(candidate => candidate.id === ladder.agentId);
        const reminder = {
            level: ladder.level,
            family: ladder.family,
            count: ladder.count,
            oldestMs: ladder.oldestMs,
            agentId: ladder.agentId,
            label: agent?.name || agent?.agentName || null,
            heldTrimDb: this._ladderWait?.heldTrimDb ?? null,
            ...(!this._signalsAudible() ? { announceOnly: true } : {}),
        };
        const played = Boolean(
            this.directors.signals.playReminder(reminder)
            || this.directors.bgm.playReminder?.(reminder),
        );
        this._ladderHistory.push({ at: now, level: ladder.level, dropped: !played });
        const level = this.cues.kit.lastLevel;
        if (played && this._ladderWait?.heldTrimDb == null && level?.kind === 'reminder'
            && Number.isFinite(level.trimDb) && Math.abs(level.at - this.engine.now()) <= ENTRY_TRIM_WINDOW_SEC) {
            this._ladderWait.heldTrimDb = level.trimDb;
        }
    }

    // OS alerts in every tab stay quiet when the elected speaker carries
    // the bell. Muting the effective preset hands sound back to the OS.
    _emitBellState() {
        const rings = Boolean(
            this.available
            && this._bellsEnabled()
            && (this._otherSpeaker || (this.mayStart && !this.engine.idleResumeFailed && !this._resumeFailed)),
        );
        if (rings === this._bellRings) return;
        this._bellRings = rings;
        eventBus.emit(EVENTS.AUDIO_BELL_STATE, { rings });
    }

    _watchContext() {
        const context = this.engine.context;
        if (!context || context === this._watchedContext || typeof context.addEventListener !== 'function') return;
        this._watchedContext?.removeEventListener?.('statechange', this._onContextState);
        this._watchedContext = context;
        context.addEventListener('statechange', this._onContextState);
    }

    // A context that leaves `running` (the browser's own suspend, an
    // interruption, or this controller's pause) is armed: the chip says so
    // on the next frame, not the next tick, and a click starts it again.
    _handleContextState() {
        if (this._destroyed) return;
        if (this.enabled) {
            if (!this.engine.running) this._armUnlockListeners();
            else if (!this.engine.idleResumeFailed && !this._activation && !this.isRunning() && !this._pageInactive()) this._startActivation();
        }
        this._emitBellState();
        this._publishView();
    }

    _armUnlockListeners() {
        if (!this.enabled || this.unlockArmed || !this.available || typeof document === 'undefined') return;
        document.addEventListener('pointerdown', this._onUnlockGesture, true);
        document.addEventListener('keydown', this._onUnlockGesture, true);
        this.unlockArmed = true;
    }

    _removeUnlockListeners() {
        if (!this.unlockArmed) return;
        document.removeEventListener('pointerdown', this._onUnlockGesture, true);
        document.removeEventListener('keydown', this._onUnlockGesture, true);
        this.unlockArmed = false;
    }

    // Once a second, sound or no sound: an expired hush or a quiet-hours
    // edge crossfades to the chosen mode; the ladder ticks; the view
    // is re-read and emitted only when it changed.
    _signalTick() {
        if (this._destroyed) return;
        if (this.enabled) this._syncPresence(false, { poll: true });
        if (this.hushedUntil && !hushActive(this.hushedUntil, Date.now())) {
            // Another tab may already have renewed this hush.
            const stored = readHushUntil();
            this.hushedUntil = hushActive(stored, Date.now()) ? stored : 0;
            this._applyEffectiveMode();
        }
        this._syncQuietHours();
        this._ladderTick();
        this._publishView();
    }

    // ─── The one sound state (C-UX1, 7.3) ─────────────────────────────────

    // off | armed | away | playing | hushed. Armed is on but not yet heard
    // because the browser waits for a click. Away (UI-6) is sound paused
    // while the page is hidden or, with "Signals only", blurred: returning
    // resumes it with no click, and urgent signals still ring meanwhile.
    // The chip never claims playing before the context runs.
    _soundState() {
        if (!this.available || !this.enabled) return 'off';
        if (!this.isRunning()) return this._pageInactive() && this.mayStart ? 'away' : 'armed';
        if (this.hushed) return 'hushed';
        return 'playing';
    }

    _nowLine(state) {
        if (state === 'off') return '';
        if (state === 'armed') return 'Waiting for a click — browsers start sound on your first click';
        if (state === 'away') {
            if (this._otherSpeaker) return 'Sound is playing in another tab';
            return this.mode === 'bgmOnly' || this.volumeStep === 0
                ? 'Paused while you\'re away'
                : 'Paused while you\'re away · signals still ring';
        }
        if (state === 'hushed') {
            if (hushActive(this.hushedUntil, Date.now())) return `Hushed until ${clockTime(this.hushedUntil)}`;
            const ends = quietHoursEndsAt(this.quietHours, new Date());
            return ends ? `Quiet hours until ${clockHour(ends)}` : (this.mode === 'bgmOnly' ? 'Music paused' : 'Listening for agents that need you');
        }
        const mode = this._playingMode ?? this._effectiveMode();
        if (isTownBandMode(mode)) return nowPlayingLine(this.directors.bgm.nowPlaying ?? this.directors.bgm.player?.nowPlaying);
        return 'Listening for agents that need you';
    }

    _chipTitle(state) {
        if (!this.available) return 'Sound unavailable in this browser';
        const label = SOUND_PRESET_LABELS[this.lastPreset];
        switch (state) {
            case 'off': return `Sound off — click to turn on ${label}`;
            case 'armed': return 'Sound not started — click anywhere to start it';
            case 'away': return 'Sound paused while you\'re away — it resumes when you return';
            case 'hushed': {
                const suffix = this.mode === 'bgmOnly' ? 'music paused' : 'signals only';
                if (hushActive(this.hushedUntil, Date.now())) return `Hushed until ${clockTime(this.hushedUntil)} — ${suffix}`;
                const ends = quietHoursEndsAt(this.quietHours, new Date());
                return ends ? `Quiet hours until ${clockHour(ends)} — ${suffix}` : `Hushed — ${suffix}`;
            }
            default: return `Sound on · ${SOUND_PRESET_LABELS[presetForMode(this._playingMode ?? this.mode)]} — click to turn off`;
        }
    }

    /** Everything the chip, the popover and SET render. */
    soundView() {
        const soundState = this._soundState();
        const hushedUntil = this.enabled && hushActive(this.hushedUntil, Date.now()) ? this.hushedUntil : null;
        return {
            available: this.available,
            preset: this.preset,
            lastPreset: this.lastPreset,
            soundState,
            // UI-6: only a browser still waiting for a gesture needs START SOUND.
            needsGesture: !this.mayStart,
            volumeStep: this.volumeStep,
            nowLine: this._nowLine(soundState),
            chipTitle: this._chipTitle(soundState),
            hushedUntil,
            quietHours: this.quietHours,
            quietActive: this.enabled && this._quietActive && hushedUntil === null,
            background: this.background,
            output: this.output,
            soften: this.soften,
            energy: this.energy,
            recalibrated: this._recalibrated,
        };
    }

    // `audio:sound-state` carries the view, on change only.
    _publishView() {
        if (this._destroyed) return;
        this.getVisualBeat();
        const view = this.soundView();
        if (sameView(this._view, view)) return;
        this._view = view;
        eventBus.emit(EVENTS.AUDIO_SOUND_STATE, view);
    }

    _hasAudioSupport() {
        return typeof window !== 'undefined' && Boolean(window.AudioContext || window.webkitAudioContext);
    }

    // Loudness meters exist only while enabled (0.8a): `{ enable: true }`
    // builds them once a context exists and resolves to the first reading,
    // `{ enable: false }` tears them down, and a bare call reads them.
    _meters({ enable } = {}) {
        if (enable === false) {
            this.engine.disableMeters();
            return null;
        }
        if (enable === true) return this.engine.enableMeters().then(() => this.engine.readMeters());
        return this.engine.readMeters();
    }

    // Debug/QA surface: state readout plus handles to choose presets, fire
    // cues, and set volume from the console or a headless browser.
    _debugSnapshot() {
        const view = this.soundView();
        return {
            enabled: this.enabled,
            available: this.available,
            contextState: this.engine.context?.state || null,
            limiterKind: this.engine.limiterKind ?? null,
            running: this.director.running,
            volumeStep: this.volumeStep,
            rms: this.engine.idle ? 0 : this.engine.rms(),
            sampleRms: () => this.engine.sampleRms(),
            ...this.director.snapshot(),
            preset: view.preset,
            mode: this._effectiveMode(),
            storedMode: this.mode,
            soundState: view.soundState,
            nowLine: view.nowLine,
            chipTitle: view.chipTitle,
            hushedUntil: view.hushedUntil,
            quietHours: this.quietHours,
            quietActive: view.quietActive,
            output: this.output,
            soften: this.soften,
            energy: this.energy,
            softened: this.engine.softened ?? null,
            outputStage: this.engine.outputSnapshot?.() ?? null,
            awakening: { ...this._awakening },
            musicClock: this.engine.musicClock?.snapshot(this.engine.now()) ?? null,
            paused: this._paused !== null,
            transport: this.engine.transport?.diagnostics() ?? null,
            userActivated: this.userActivated,
            autoplayAllowed: autoplayAllowed(),
            background: this.background,
            blurred: this._windowBlurred,
            // D3 (5.6): the quiet mix, `{ active, preset }`.
            quietMix: { ...this._quietMix },
            wakeCount: this._wakeCount,
            // SND-4: sessions whose operator just answered in their terminal.
            terminalPresent: this._terminal.present(Date.now()),
            ladder: this._ladder ? {
                ...this._ladder,
                heldTrimDb: this._ladderWait?.heldTrimDb ?? null,
                fired: this._ladderHistory.map(entry => ({ ...entry })),
                acknowledged: [...this._acks.keys()],
            } : null,
            setPreset: (preset) => this.setPreset(preset, { fromUser: true }),
            toggle: () => this.toggleFromUser(),
            start: () => this.startFromUser(),
            setVolumeStep: (step) => this.setVolumeStep(step),
            setBackground: (b) => this.setBackground(b),
            setOutput: (o) => this.setOutput(o),
            setSoften: (s) => this.setSoften(s),
            setEnergy: (e) => this.setEnergy(e),
            setQuietHours: (q) => this.setQuietHours(q),
            hush: (ms) => this.hush(ms),
            resumeFromHush: () => this.resumeFromHush(),
            testCall: (kind) => this.testCall(kind),
            playPreviewBell: () => this.playPreviewBell(),
            prewarm: () => this.prewarm(),
            cue: (kind) => this.director.cue(kind),
            meters: (opts) => this._meters(opts),
        };
    }

    destroy() {
        if (this._destroyPromise) return this._destroyPromise;
        this._destroyed = true;
        this._activationGeneration++;
        this._activation = null;
        this._visibilityGeneration++;
        this._wakeToken++;
        this._removeUnlockListeners();
        this._watchedContext?.removeEventListener?.('statechange', this._onContextState);
        this._watchedContext = null;
        this._stopDirectors();
        if (this._suspendTimer) {
            clearTimeout(this._suspendTimer);
            this._suspendTimer = null;
        }
        this._hiddenSummonsPending.clear();
        if (this._pendingWakes) {
            for (const entry of this._pendingWakes.values()) entry.resolve(false);
            this._pendingWakes.clear();
        }
        clearInterval(this._signalTimer);
        this._signalTimer = null;
        eventBus.off(EVENTS.ATTENTION_ACKNOWLEDGED, this._onAcknowledged);
        eventBus.off(EVENTS.AGENT_ADDED, this._onAgentObserved);
        eventBus.off(EVENTS.AGENT_UPDATED, this._onAgentObserved);
        eventBus.off(EVENTS.AGENT_REMOVED, this._onAgentRemoved);
        this._terminal.clear();
        eventBus.off(EVENTS.ATTENTION_RAISED, this._onAttentionRaised);
        eventBus.off(EVENTS.AUDIO_NOW_PLAYING, this._onNowPlaying);
        this._closeLadderWait();
        for (const director of Object.values(this.directors)) director.destroy?.();
        // The controller owns the shared cue arbiter; directors never destroy it.
        this.cues.governor.destroy();

        if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', this._onVisibility);
            for (const type of PRESENCE_INPUT_EVENTS) {
                document.removeEventListener(type, this._onPresenceInput, { capture: true });
            }
            document.removeEventListener('change', this._onSettingChange, true);
        }
        if (typeof window !== 'undefined') {
            window.removeEventListener('blur', this._onWindowBlur);
            window.removeEventListener('focus', this._onWindowFocus);
            window.removeEventListener('storage', this._onStorage);
            window.removeEventListener('pagehide', this._onPageHide);
            window.removeEventListener('pageshow', this._onPageShow);
            this._speaker.release();
        }

        if (typeof window !== 'undefined' && window.__claudevilleAudio === this._debugHelper) {
            delete window.__claudevilleAudio;
        }
        this._destroyPromise = Promise.resolve(this.engine.dispose());
        return this._destroyPromise;
    }
}
