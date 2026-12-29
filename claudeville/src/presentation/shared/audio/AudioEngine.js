// Web Audio context lifecycle and the master mix (plan S3: bus map and
// master).
//
// Graph:
//   player ─► director group (groupInput('music', director); crossfade gain)
//          ─► music group fader ─► music bus
//   music ─► low shelf −3 dB @ 160 Hz ─► bass < 300 Hz mono ─► attention ─► musicDuck
//     ─► bedGate ─► PROGRAM_TRIM ─► HPF 30 Hz ─┐
//   cue ───────────► PROGRAM_TRIM ───────────────┤
//   Island Air wet ► PROGRAM_TRIM ───────────────┴─► mono fold ─► LP 14 kHz ─► limiter (−1.5 dBFS) ─► volume ─► fade ─► out
//
// The listener's output (7.7, OutputStage.js): Mono folds the whole program
// to both ears before the limiter (compensated, so it never gets quieter or
// passes the ceiling); Headphones scales every voice's pan; Speakers leaves
// the mix as made.
//
// Island Air (IslandAir.js, S5): a group voice's sends enter per (director,
// group) wet inputs that follow the director crossfade and the group fader,
// then the bed air gate (which mirrors bedGate); cue and one-shot sends
// enter the cue air input. One convolver pair serves both, and its wet
// return joins at the cue staging, so a wet path gets exactly the trim its
// dry path gets.
//
// Every voice joins a bus through `busInput(name)` or the music group
// through `groupInput('music', director)`. The ducks are note-timed windows
// on the music bus (`duck()`, DuckScheduler.js). `bedGate` closes the music
// during a hidden-tab wake so only the cue path sounds. The volume is the
// last gain before the fade, after the limiter, so a slider step changes
// level only. The limiter is an AudioWorklet (worklets/limiter-processor.js),
// loaded before the graph is built; without AudioWorklet (or with
// `globalThis.__claudevilleAudioNoWorklets = true`) a DynamicsCompressor and
// a tanh WaveShaper stand in.
//
// Idle: a running context costs a render thread even when nothing sounds, so
// the engine suspends its own once it has been silent for a while (Signals
// between calls) or is muted, and resumes it when a voice, a band or the
// volume needs it. That is still "on" to everyone else: the context reads
// `running` meanwhile (idleAwareContext), and the frozen audio clock holds a
// new voice's notes until the resume lands, so none is lost.
//
// Side branches (never in series): the pre-duck bed tap (attention out
// plus the Island Air wet return: the bed as heard) that
// `bedLoudness()` reads (K-weighting IIR ×2 → per-channel square → one-pole
// mean → a 32-sample analyser), the `rms()` analyser on the output (built on its first read), and the
// debug meters (ENG-10), which exist only while enabled:
//   output / bed tap / music / cue bus → K-weighting IIR ×2 ─┐
//                                  (unweighted, peak) ──────┴→ meter worklet

import { DuckScheduler, dbToGain } from './DuckScheduler.js';
import { makeFilter } from './Filters.js';
import { IslandAir } from './IslandAir.js';
import { LIMITER_CEILING_DBFS, PROGRAM_TRIM_DB, STANDARD_VOLUME_STEP, volumeStepGain } from './Loudness.js';
import { MusicClock } from './MusicClock.js';
import { WIDTH_TAU_SEC, outputSettings, widthMatrix } from './OutputStage.js';
import { rngStream } from './Rng.js';
import { NoisePool, SampleBank } from './SampleBank.js';
import { Transport } from './Transport.js';

export const MIN_GAIN = 0.0001;

// Mixer groups with a persistent fader each; players name theirs via BaseLayer's `group`.
const AUDIO_GROUPS = Object.freeze(['music']);
const AUDIO_BUSES = Object.freeze(['music', 'cue']);
const GROUP_BUS = Object.freeze({ music: 'music' });
const DUCKED_BUSES = Object.freeze(['music']);

const CUE_TRIM_TAU_SEC = 0.017;
const RESUME_TIMEOUT_MS = 1000;
// Silence before the engine suspends its context: past every cue's tail and
// the Island Air's (≤ 2.3 s). Muted, only the volume's 50 ms glide must end.
const IDLE_SUSPEND_MS = 10_000;
const MUTED_SUSPEND_MS = 500;

const METER_TAPS = Object.freeze(['program', 'bed', 'music', 'cue']);
const WAKE_OPEN_SEC = 0.015;
const WAKE_CLOSE_SEC = 0.08;
// A cancelled duck that is shaping the bed returns over this (S8: ≥ 60 ms).
const DUCK_SETTLE_SEC = 0.08;
const CROSSFADE_POINTS = 64;
// Bed-aware tap: a one-pole mean with the variance of BS.1770's 3 s window.
const BED_TAU_SEC = 1.5;
const BED_PRIME_SEC = 1.5;
const BED_FLOOR_LUFS = -70;

const LIMITER_OPTIONS = Object.freeze({ ceilingDb: LIMITER_CEILING_DBFS, lookaheadMs: 2.5, releaseMs: 120 });
// Fallback ceiling, an emergency path that runs only without AudioWorklet
// (or with the debug flag): its hard shaping aliases, so its true peak can
// pass the −1 dBTP ceiling (probe: +0.10 dBTP on a +14 dBFS burst).
// Chrome/Firefox/WebKit's DynamicsCompressor adds a fixed
// makeup of (1 / gain at 0 dBFS)^0.6: with −2 dB / knee 0 / 20:1 that is
// +1.14 dB, cancelled here so the fallback keeps unity static gain.
const FALLBACK_MAKEUP_CANCEL_DB = -1.14;
// The WaveShaper is linear to −4 dBFS, then saturates smoothly toward −1 dBFS;
// every input at or past full scale maps to the curve's end, −1.29 dBFS.
const SHAPER_KNEE = Math.pow(10, -4 / 20);
const SHAPER_CEILING = Math.pow(10, -1 / 20);

function clamp01(value, fallback = 0) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(1, n));
}

// Every draw names its stream (Rng.js): `rng` is a `() => [0, 1)` function.
export function rand(rng, min, max) {
    return min + rng() * (max - min);
}

export function pick(rng, list) {
    return list[Math.floor(rng() * list.length)];
}

// Freeze an AudioParam at its current trajectory value at time `t` so a new
// ramp starts from where the sound actually is (a bare cancel jumps back to
// the previous event's value and clicks). Firefox lacks cancelAndHoldAtTime;
// its fallback reads `.value`, exact for t = now and for settled params.
export function holdAt(param, t, valueAt = null) {
    if (typeof param.cancelAndHoldAtTime === 'function') {
        param.cancelAndHoldAtTime(t);
    } else {
        // Capture before cancelling: cancellation can change .value. Future
        // holds use the scheduled envelope supplied by the caller.
        const value = valueAt ?? param.value;
        param.cancelScheduledValues(t);
        param.setValueAtTime(value, t);
    }
}

function noWorkletsRequested() {
    return globalThis.__claudevilleAudioNoWorklets === true;
}

// Equal-power level between two gains: interpolate the angle whose sine is the gain.
function equalPowerAt(from, to, x) {
    const a = Math.asin(clamp01(from));
    const b = Math.asin(clamp01(to));
    return Math.sin(a + (b - a) * clamp01(x));
}

function shaperCurve() {
    const size = 2049;
    const curve = new Float32Array(size);
    const span = SHAPER_CEILING - SHAPER_KNEE;
    for (let i = 0; i < size; i++) {
        const x = (i / (size - 1)) * 2 - 1;
        const ax = Math.abs(x);
        const y = ax <= SHAPER_KNEE ? ax : SHAPER_KNEE + span * Math.tanh((ax - SHAPER_KNEE) / span);
        curve[i] = Math.sign(x) * y;
    }
    return curve;
}

// ITU-R BS.1770-4 K-weighting for any sample rate (the pyloudnorm design the
// harness uses): a high-shelf "head" stage then the RLB high-pass, each as
// IIRFilterNode feedforward/feedback arrays.
export function kWeightingCoefficients(sampleRate) {
    let k = Math.tan(Math.PI * 1681.974450955533 / sampleRate);
    const q1 = 0.7071752369554196;
    const vh = Math.pow(10, 3.999843853973347 / 20);
    const vb = Math.pow(vh, 0.4996667741545416);
    let a0 = 1 + k / q1 + k * k;
    const shelf = {
        feedforward: [(vh + vb * k / q1 + k * k) / a0, 2 * (k * k - vh) / a0, (vh - vb * k / q1 + k * k) / a0],
        feedback: [1, 2 * (k * k - 1) / a0, (1 - k / q1 + k * k) / a0],
    };
    k = Math.tan(Math.PI * 38.13547087602444 / sampleRate);
    const q2 = 0.5003270373238773;
    a0 = 1 + k / q2 + k * k;
    const highpass = {
        feedforward: [1, -2, 1],
        feedback: [1, 2 * (k * k - 1) / a0, (1 - k / q2 + k * k) / a0],
    };
    return { shelf, highpass };
}

const SHORT_TERM_BLOCKS = 30; // 3 s of 100 ms blocks
const MOMENTARY_BLOCKS = 4;   // 400 ms
const GATE_FLOOR_LUFS = -70;
const GATE_BIN_LU = 0.1;
const GATE_BINS = 800;        // -70 … +10 LUFS

function lufsOf(meanSquare) {
    return meanSquare > 0 ? -0.691 + 10 * Math.log10(meanSquare) : null;
}

// Main-thread side of one meter tap: turns the worklet's 100 ms blocks of
// K-weighted sum of squares into momentary (400 ms), short-term (3 s) and
// gated integrated loudness (BS.1770-4: 400 ms gating blocks on a 100 ms hop,
// -70 LUFS absolute gate, -10 LU relative gate). Gating blocks go into a
// fixed 0.1 LU histogram that keeps each bin's exact power sum, so memory
// stays constant over an all-day session and only the relative-gate edge is
// quantized.
export class LoudnessMeterState {
    constructor() {
        this._sums = new Float64Array(SHORT_TERM_BLOCKS);
        this._samples = new Float64Array(SHORT_TERM_BLOCKS);
        this._head = 0;
        this._filled = 0;
        this._gateSums = new Float64Array(GATE_BINS);
        this._gateCounts = new Uint32Array(GATE_BINS);
        this._peak = 0;
        this.blocks = 0;
    }

    // `sumSquares` is the channel-summed K-weighted energy of `samples` frames.
    push(sumSquares, samples, peak = 0) {
        if (!(samples > 0)) return;
        this._sums[this._head] = sumSquares;
        this._samples[this._head] = samples;
        this._head = (this._head + 1) % SHORT_TERM_BLOCKS;
        this._filled = Math.min(SHORT_TERM_BLOCKS, this._filled + 1);
        this.blocks++;
        if (peak > this._peak) this._peak = peak;

        if (this._filled < MOMENTARY_BLOCKS) return;
        const z = this._meanSquare(MOMENTARY_BLOCKS);
        const lufs = lufsOf(z);
        if (lufs === null || lufs <= GATE_FLOOR_LUFS) return;
        const bin = Math.min(GATE_BINS - 1, Math.floor((lufs - GATE_FLOOR_LUFS) / GATE_BIN_LU));
        this._gateSums[bin] += z;
        this._gateCounts[bin]++;
    }

    _meanSquare(blocks) {
        const n = Math.min(blocks, this._filled);
        let sum = 0;
        let samples = 0;
        for (let i = 1; i <= n; i++) {
            const idx = (this._head - i + SHORT_TERM_BLOCKS) % SHORT_TERM_BLOCKS;
            sum += this._sums[idx];
            samples += this._samples[idx];
        }
        return samples > 0 ? sum / samples : 0;
    }

    _integrated() {
        let sum = 0;
        let count = 0;
        for (let i = 0; i < GATE_BINS; i++) {
            sum += this._gateSums[i];
            count += this._gateCounts[i];
        }
        if (!count) return null;
        const relativeGate = lufsOf(sum / count) - 10;
        sum = 0;
        count = 0;
        for (let i = 0; i < GATE_BINS; i++) {
            const binCentre = GATE_FLOOR_LUFS + (i + 0.5) * GATE_BIN_LU;
            if (binCentre <= relativeGate) continue;
            sum += this._gateSums[i];
            count += this._gateCounts[i];
        }
        return count ? lufsOf(sum / count) : null;
    }

    // LUFS / dBFS; null means no signal (or no data yet).
    read() {
        return {
            momentary: this._filled ? lufsOf(this._meanSquare(MOMENTARY_BLOCKS)) : null,
            shortTerm: this._filled ? lufsOf(this._meanSquare(SHORT_TERM_BLOCKS)) : null,
            integrated: this._integrated(),
            peak: this._peak > 0 ? 20 * Math.log10(this._peak) : null,
        };
    }
}

function gainDb(value) {
    return value > 0 ? 20 * Math.log10(value) : null;
}

// Disconnect every node of a released voice chain.
function disconnectAll(nodes) {
    for (const node of nodes) {
        try { node?.disconnect(); } catch { /* already disconnected */ }
    }
}

async function closeContext(context) {
    try { await context.close(); } catch { /* already closed */ }
}

function needsResume(context) {
    return context?.state === 'suspended' || context?.state === 'interrupted';
}

function monotonicMs() {
    return globalThis.performance?.now?.() ?? Date.now();
}

// Contexts the engine itself has suspended because nothing sounds.
const idleContexts = new WeakSet();

// The page's AudioContext class with one difference: a context in
// `idleContexts` reads `running` while it is suspended, because the engine
// resumes it by itself. An interruption or a close still shows. Its output
// timestamp is reported as unavailable, being as old as the suspension.
function idleAwareContext(Ctor) {
    const hasOutputTimestamp = typeof Ctor?.prototype?.getOutputTimestamp === 'function';
    const Subclass = class extends Ctor {
        get state() {
            const state = super.state;
            return state === 'suspended' && idleContexts.has(this) ? 'running' : state;
        }
    };
    if (hasOutputTimestamp) {
        Object.defineProperty(Subclass.prototype, 'getOutputTimestamp', {
            configurable: true,
            writable: true,
            value() {
                return idleContexts.has(this)
                    ? { contextTime: 0, performanceTime: 0 }
                    : Ctor.prototype.getOutputTimestamp.call(this);
            },
        });
    }
    return Subclass;
}

export class AudioEngine {
    constructor() {
        this.context = null;
        this.bedGate = null;
        this.fadeGain = null;
        this.volumeGain = null;
        this._analyser = null;
        this.volumeStep = STANDARD_VOLUME_STEP;
        this.started = false;
        this.limiterKind = null;
        // Probe taps: the node feeding the limiter and the limiter's output.
        this._limiterIn = null;
        this._limiterOut = null;
        this._limiterNode = null;
        this._limiterReport = { reductionDb: 0, grOver1dBFrac: 0 };
        this._buses = new Map();
        this._busOuts = new Map();
        this._groups = new Map();
        this._directorGroups = new Map();
        // Island Air: per-director wet inputs per group, per-group wet faders.
        this._directorAir = new Map();
        this._groupAir = new Map();
        this.air = null;
        this._airBedGate = null;
        this._airWetTrim = null;
        this._airPhase = 'day';
        this._attention = null;
        this._bedTap = null;
        this._bedMeter = null;
        this._bedOpenAt = null;
        // D3's quiet mix lowers the bed on purpose; its readers hear the full
        // bed through this compensation (setBedCompensation).
        this._bedComp = { from: 0, to: 0, at: 0 };
        this._musicPre = null;
        // Mix state outlives the context so a rebuilt graph keeps the mix.
        this._groupLevels = new Map(AUDIO_GROUPS.map(name => [name, 1]));
        this._directors = new Map();
        // The listener's output and soften (7.7); set before or after the
        // graph exists.
        this._output = outputSettings('speakers');
        this._softened = false;
        // Quiet hours (UX-11): the cue bus a little softer, dB ≤ 0.
        this._cueTrimDb = 0;
        this._cueTrim = null;
        this._monoFold = null;
        this._attentionDb = 0;
        this._duckSchedulers = new Map(DUCKED_BUSES.map(name => [name, new DuckScheduler()]));
        this._contextPromise = null;
        this._pendingContext = null;
        this._ownsContext = false;
        // Context-independent services: one Transport (S4), one MusicClock,
        // the bake queue and the noise pool (S8). Torn down in dispose().
        this.transport = new Transport(this);
        this.musicClock = new MusicClock();
        this.bank = new SampleBank(this);
        this.noisePool = new NoisePool(this.bank, key => rngStream(`noise.pool.${key}`));
        this._analyserData = null;
        // Bumped by every fade transition; a pending endWake() that sees it
        // changed knows a newer start or wake owns the fade.
        this._fadeEpoch = 0;
        this._graphTimers = new Map();
        this._onRunning = () => {
            if (this.running && !this.idle && this._wantRunning) this._armIdle();
        };
        this._pendingWake = null;
        this._wakeOpen = false;
        this._suspending = null;
        // Idle suspension: whether this context supports it, the pending
        // check, the last moment something sounded, the cue voices alive.
        this._canIdle = false;
        this._idleTimer = null;
        this._idleResume = null;
        this._idleResumeFailed = false;
        this._wantRunning = false;
        this._nativeResume = null;
        this._pendingIdleVoices = new Set();
        this._activeAt = 0;
        this._wasBusy = false;
        this._liveVoices = 0;
        // Bumped by ensureContext: a suspend that had to wait sees it is stale.
        this._runEpoch = 0;
        this._meters = null;
        this._metersPending = null;
        this._meterToken = null;
        this._meterModuleContext = null;
        this._disposed = false;
        this._disposePromise = null;
    }

    get running() {
        return Boolean(this.context && this.context.state === 'running');
    }

    // Suspended by the engine itself for want of anything to play.
    get idle() {
        return Boolean(this.context) && idleContexts.has(this.context);
    }

    // Set when an automatic wake failed so controllers can release OS
    // alert suppression and retry on the next urgent cue.
    get idleResumeFailed() {
        return this._idleResumeFailed;
    }

    now() {
        return this.context ? this.context.currentTime : 0;
    }

    // Create the context on first use (inside the user gesture: resume is
    // kicked before anything is awaited), load the limiter worklet and
    // build the graph. Resolves true once the graph and context are ready.
    async ensureContext({ bounded } = {}) {
        if (this._disposed) return false;
        if (!this._contextPromise && !this._createContext()) return false;
        const epoch = ++this._runEpoch;
        this._wantRunning = true;
        if (this.context) idleContexts.delete(this.context);
        // A suspend already submitted to Web Audio can still report running.
        if (this._suspending) await this._suspending;
        if (this._disposed || !this._wantRunning) return false;
        const pending = this.context ?? this._pendingContext;
        const resume = needsResume(pending) ? this._resumeContext(pending, { bounded }) : null;
        if (!(await this._contextPromise)) return false;
        const context = this.context;
        if (!context || this._disposed || !this._wantRunning) return false;
        if (resume) await resume;
        else if (needsResume(context)) await this._resumeContext(context, { bounded });
        const ok = !this._disposed && this._wantRunning && this.context === context && context.state === 'running';
        if (epoch !== this._runEpoch) return false;
        if (ok) {
            this._idleResumeFailed = false;
            this._pendingIdleVoices.clear();
            this.onIdleChange?.(false);
        } else if (bounded && this._wantRunning) {
            this._wantRunning = false;
            this.started = false;
            this._idleResumeFailed = true;
            this._dropIdleVoices();
        }
        return ok;
    }

    async _resumeContext(context, { bounded = context.state === 'interrupted' } = {}) {
        let timer;
        let native;
        try {
            native = Promise.resolve(context.resume());
        } catch (err) {
            native = Promise.reject(err);
        }
        this._nativeResume = native;
        // Reconcile a late native resume if suspend/stop/dispose superseded it
        // after a bounded wait timed out or while worklets were still attaching
        // (never suspend if a newer start wants the context running).
        native.then(() => {
            if (this._nativeResume === native) this._nativeResume = null;
            if ((this._disposed || !this._wantRunning)
                && (this.context === context || this._pendingContext === context)
                && !idleContexts.has(context)
                && context.state === 'running' && typeof context.suspend === 'function') {
                const suspending = Promise.resolve(context.suspend()).catch(() => {}).finally(() => {
                    if (this._suspending === suspending) this._suspending = null;
                });
                this._suspending = suspending;
            }
        }, () => {
            if (this._nativeResume === native) this._nativeResume = null;
        });
        try {
            if (!bounded) {
                await native;
                return;
            }
            // Automatic resumes can wait indefinitely for a gesture or interruption to end.
            await Promise.race([
                native,
                new Promise(resolve => { timer = setTimeout(resolve, RESUME_TIMEOUT_MS); }),
            ]);
        } catch { /* needs a user gesture */ } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    }

    // Create the (suspended) context and start loading the worklets and
    // building the graph before the click that enables sound, so the click
    // only has to resume it (7.4: first sound ≤ 150 ms after the click). Call
    // on a press of the sound control; no sound, no resume. Idempotent.
    async prewarm() {
        if (this._disposed || this._contextPromise) return;
        try {
            if (this._createContext()) {
                const ctx = this._pendingContext;
                // A gesture-triggered prewarm can start the context running;
                // track the suspend in _suspending so ensureContext() awaits
                // it before checking needsResume() and never races it.
                if (ctx && ctx.state === 'running' && typeof ctx.suspend === 'function'
                    && !this._wantRunning && !this.started && !this._pendingWake) {
                    const suspending = Promise.resolve(ctx.suspend()).catch(() => {}).finally(() => {
                        if (this._suspending === suspending) this._suspending = null;
                    });
                    this._suspending = suspending;
                }
                await this._contextPromise;
                if (!this._disposed && this.context === ctx && ctx.state === 'running'
                    && !this._wantRunning && !this.started && !this._pendingWake) {
                    await this.suspend();
                }
            }
        } catch (error) {
            console.warn('[audio] Could not prewarm the audio context', error);
        }
    }

    _createContext() {
        const Ctor = globalThis.window?.AudioContext || globalThis.window?.webkitAudioContext;
        if (!Ctor) return false;
        // 'balanced': the calls and the band are placed ahead of the clock,
        // so nothing here needs the smallest (and costliest) output buffer.
        const IdleAware = idleAwareContext(Ctor);
        const ctx = new IdleAware({ latencyHint: 'balanced' });
        this._canIdle = ctx instanceof IdleAware;
        this._ownsContext = true;
        this._pendingContext = ctx;
        this._contextPromise = this._attach(ctx);
        return true;
    }

    // Build the engine on an existing context (an OfflineAudioContext in the
    // probe): loads the limiter worklet, then builds the graph.
    attachContext(ctx) {
        if (this._disposed) return Promise.resolve(false);
        if (!this._contextPromise) this._contextPromise = this._attach(ctx);
        return this._contextPromise;
    }

    async _attach(ctx) {
        try {
            const worklet = await this._loadWorklet(ctx, './worklets/limiter-processor.js');
            if (this._disposed) return false;
            this.context = ctx;
            this._pendingContext = null;
            this._buildGraph(worklet);
            ctx.addEventListener?.('statechange', this._onRunning);
            return true;
        } catch (error) {
            const owned = this._ownsContext;
            this._clearGraph();
            if (owned) void closeContext(ctx);
            throw error;
        }
    }

    async _loadWorklet(ctx, path) {
        if (noWorkletsRequested() || !ctx.audioWorklet || typeof AudioWorkletNode !== 'function') return false;
        try {
            await ctx.audioWorklet.addModule(new URL(path, import.meta.url));
            return true;
        } catch (error) {
            console.warn('[audio] Could not load the limiter worklet', error);
            return false;
        }
    }

    _buildGraph(worklet = false) {
        const ctx = this.context;
        const gain = (value = 1) => {
            const node = ctx.createGain();
            node.gain.value = value;
            return node;
        };
        const now = ctx.currentTime;

        this._buses = new Map(AUDIO_BUSES.map(name => [name, gain()]));
        this._busOuts = new Map(DUCKED_BUSES.map(name => [name, gain()]));
        for (const scheduler of this._duckSchedulers.values()) scheduler.prune(Infinity);

        // music: low shelf, bass mono, attention
        this._attention = gain(dbToGain(this._attentionDb));
        const bassMono = this._buildBassMono(ctx);
        this._buses.get('music')
            .connect(makeFilter(ctx, 'lowshelf', 160, { gain: -3 }))
            .connect(bassMono.input);
        bassMono.output.connect(this._attention);
        const musicPre = this._attention;
        this._musicPre = musicPre;

        // The pre-duck bed tap (the music; its room joins below), explicit stereo.
        this._bedTap = gain();
        this._bedTap.channelCount = 2;
        this._bedTap.channelCountMode = 'explicit';
        this._bedTap.channelInterpretation = 'speakers';
        musicPre.connect(this._bedTap);
        this._bedMeter = this._buildBedMeter(ctx, this._bedTap);
        this._bedOpenAt = now;
        musicPre.connect(this._busOuts.get('music'));

        // Program: gate, trim, HPF.
        this.bedGate = gain();
        const masterSum = gain();
        this._busOuts.get('music')
            .connect(this.bedGate)
            .connect(gain(dbToGain(PROGRAM_TRIM_DB)))
            .connect(makeFilter(ctx, 'highpass', 30))
            .connect(masterSum);
        this._cueTrim = gain(dbToGain(this._cueTrimDb));
        this._buses.get('cue').connect(this._cueTrim).connect(gain(dbToGain(PROGRAM_TRIM_DB))).connect(masterSum);

        // Island Air: one convolver pair; the wet return joins at the cue
        // staging. Its bed gate mirrors bedGate (start / wake).
        this.air?.destroy();
        this.air = new IslandAir(ctx, this.bank, { phase: this._airPhase });
        this._airBedGate = this.air.bedGate;
        this._airWetTrim = gain(dbToGain(PROGRAM_TRIM_DB));
        this.air.output.connect(this._airWetTrim).connect(masterSum);
        // The bed as heard is the music and its room: the air's wet return
        // (the band's sends ride the group faders, pre-duck, like the dry
        // bed) joins the bed tap in the same bus domain. A wet arrangement
        // lifts the bed by its room — the probe's `margins` needs-you over
        // Millbrook's harp lead measured the dry tap 2.1 LU under the
        // heard bed (dry −33.4, room −39.2 LUFS, their sum −31.3), so the
        // call aimed 2 LU short. A cue's own tail is part of the bed the
        // next cue meets.
        this.air.output.connect(this._bedTap);

        // Master: LP 14 kHz → limiter → volume → fade → out.
        this._limiterIn = makeFilter(ctx, 'lowpass', 14000);
        this._monoFold = this._buildWidth(ctx, this._output.mono ? 0 : 1, this._output.monoCompDb);
        masterSum.connect(this._monoFold.input);
        this._monoFold.output.connect(this._limiterIn);
        this._limiterOut = worklet ? this._buildWorkletLimiter(ctx) : this._buildFallbackLimiter(ctx);
        this.volumeGain = gain(this._volumeGainValue());
        this.fadeGain = gain(MIN_GAIN);
        this._limiterOut.connect(this.volumeGain).connect(this.fadeGain).connect(ctx.destination);

        this._groups.clear();
        this._groupAir.clear();
        for (const name of AUDIO_GROUPS) {
            const fader = gain(this._faderGain(name));
            fader.connect(this._buses.get(GROUP_BUS[name]));
            this._groups.set(name, fader);
            const wetFader = gain(this._faderGain(name));
            wetFader.connect(this.air.bedInput);
            this._groupAir.set(name, wetFader);
        }
        this._directorGroups.clear();
        this._directorAir.clear();
        // The noise pool (the band's noise lanes, the cues' one-shot grains)
        // builds in idle slices from here on: a voice asking early gets the
        // first-chunk stand-in grain (one-shots) or null until its next note
        // (continuous lanes), never a synchronous full build.
        // Queued after the graph so no idle slice is pending across the
        // worklet load that enabling awaits. Nothing that sounds ever waits
        // for it (or for a bake).
        this.noisePool.prebuild();
    }

    _buildWorkletLimiter(ctx) {
        const node = new AudioWorkletNode(ctx, 'claudeville-limiter', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            channelCount: 2,
            channelCountMode: 'explicit',
            channelInterpretation: 'speakers',
            processorOptions: LIMITER_OPTIONS,
        });
        node.port.onmessage = (event) => {
            const [minGainDb, grFrames, frames] = event.data;
            this._limiterReport = {
                reductionDb: Math.min(0, minGainDb),
                grOver1dBFrac: frames > 0 ? grFrames / frames : 0,
            };
        };
        this._limiterIn.connect(node);
        this._limiterNode = node;
        this.limiterKind = 'worklet';
        return node;
    }

    _buildFallbackLimiter(ctx) {
        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -2;
        comp.knee.value = 0;
        comp.ratio.value = 20;
        comp.attack.value = 0.001;
        comp.release.value = 0.08;
        const makeupCancel = ctx.createGain();
        makeupCancel.gain.value = dbToGain(FALLBACK_MAKEUP_CANCEL_DB);
        const shaper = ctx.createWaveShaper();
        shaper.curve = shaperCurve();
        // No oversampling: the output is then always a value of the curve,
        // so the curve's end is a hard sample ceiling. With '2x' the
        // resampling filters overshot it (a +14 dBFS noise burst came out
        // at −0.69 dBFS in the probe's limiter unit).
        shaper.oversample = 'none';
        this._limiterIn.connect(comp).connect(makeupCancel).connect(shaper);
        this._limiterNode = comp;
        this.limiterKind = 'fallback';
        console.info('[audio] Fallback limiter active');
        return shaper;
    }

    // Bass under 300 Hz mono, width above it untouched: L/R → mid + side,
    // the side high-passed at 300 Hz, recombined. The mono sum is exact.
    _buildBassMono(ctx) {
        const input = ctx.createGain();
        input.channelCount = 2;
        input.channelCountMode = 'explicit';
        input.channelInterpretation = 'speakers';
        const split = ctx.createChannelSplitter(2);
        const monoGain = (value) => {
            const node = ctx.createGain();
            node.gain.value = value;
            node.channelCount = 1;
            node.channelCountMode = 'explicit';
            return node;
        };
        const mid = monoGain(0.5);
        const side = monoGain(0.5);
        const negateRight = monoGain(-1);
        const negateSide = monoGain(-1);
        const sideHp = makeFilter(ctx, 'highpass', 300);
        const output = ctx.createChannelMerger(2);
        input.connect(split);
        split.connect(mid, 0);
        split.connect(mid, 1);
        split.connect(side, 0);
        split.connect(negateRight, 1);
        negateRight.connect(side);
        side.connect(sideHp);
        mid.connect(output, 0, 0);
        mid.connect(output, 0, 1);
        sideHp.connect(output, 0, 0);
        sideHp.connect(negateSide).connect(output, 0, 1);
        return { input, output };
    }

    // Always-on, native-only loudness of the pre-duck bed: K-weighting,
    // each channel squared by feeding it to its own gain param (x · x),
    // summed (true-stereo power), a one-pole mean, and a tiny analyser that
    // bedLoudness() reads at cue schedule time. No worklet, no timer.
    _buildBedMeter(ctx, tap) {
        const { shelf, highpass } = kWeightingCoefficients(ctx.sampleRate);
        const head = ctx.createIIRFilter(shelf.feedforward, shelf.feedback);
        const rlb = ctx.createIIRFilter(highpass.feedforward, highpass.feedback);
        const split = ctx.createChannelSplitter(2);
        tap.connect(head).connect(rlb).connect(split);
        const power = ctx.createGain();
        power.channelCount = 1;
        power.channelCountMode = 'explicit';
        for (const channel of [0, 1]) {
            const square = ctx.createGain();
            square.gain.value = 0;
            split.connect(square, channel);
            split.connect(square.gain, channel);
            square.connect(power);
        }
        const a = Math.exp(-1 / (BED_TAU_SEC * ctx.sampleRate));
        const mean = ctx.createIIRFilter([1 - a], [1, -a]);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 32;
        power.connect(mean).connect(analyser);
        return { analyser, data: new Float32Array(analyser.fftSize) };
    }

    // LUFS of the pre-duck bed (the music and its room, the air's wet
    // return) over ~3 s, K-weighted, true-stereo power, in the bus domain:
    // before PROGRAM_TRIM, the tone shelf, fade and volume (the domain of
    // Loudness.js VOICE_REGISTRY nominals), plus the bed compensation. null
    // while the bed is paused or unprimed (not started, a wake, a suspended
    // context, or < 1.5 s since the bed opened); silence reads −70.
    bedLoudness() {
        const meter = this._bedMeter;
        const ctx = this.context;
        if (!meter || !ctx || ctx.state !== 'running' || !this.started || this._bedOpenAt === null) return null;
        if (ctx.currentTime < this._bedOpenAt + BED_PRIME_SEC) return null;
        meter.analyser.getFloatTimeDomainData(meter.data);
        let sum = 0;
        for (let i = 0; i < meter.data.length; i++) sum += meter.data[i];
        const meanSquare = sum / meter.data.length;
        if (!(meanSquare > 0)) return BED_FLOOR_LUFS;
        return Math.max(BED_FLOOR_LUFS, -0.691 + 10 * Math.log10(meanSquare) + this._bedCompensationAt(ctx.currentTime));
    }

    // D3 (5.6): the blurred window's quiet mix lowers the music fader by
    // `db` on purpose; every bed reader (cue trims) must still level
    // against the full bed, so signals sound unchanged. The
    // compensation eases with the tap's own one-pole mean (BED_TAU_SEC),
    // so a steady bed reads the same across the change.
    setBedCompensation(db) {
        const now = this.now();
        const to = Math.max(0, Number(db) || 0);
        this._bedComp = { from: this._bedCompensationAt(now), to, at: now };
    }

    _bedCompensationAt(t) {
        const { from, to, at } = this._bedComp;
        // A rebuilt context restarts its clock: the change is long settled.
        if (from === to || t < at) return to;
        const g0 = Math.pow(10, -from / 10);
        const g1 = Math.pow(10, -to / 10);
        return -10 * Math.log10(g1 + (g0 - g1) * Math.exp(-(t - at) / BED_TAU_SEC));
    }

    // A continuous noise lane (AMB-3): an unstarted, looping
    // AudioBufferSourceNode on the stereo white noise pool.
    // `start(t)` reads from a seeded offset ≥ 5 s from every live
    // continuous lane (`startOffset`). One-shot grains (cue knocks) take
    // `noisePool.reserveOneShot` instead, which avoids every live lane.
    noiseSource(color, { rng } = {}) {
        if (!this.context) return null;
        return this.noisePool.source(this.context, color, { rng });
    }

    // One voice's placement chain (S3, S5): node → [low-pass] → panner →
    // bus, plus an Island Air send of `air` (linear) tapped after the
    // panner into the cue air input for cues, the bed air input otherwise.
    // Built once per voice; `dispose()` disconnects it after the last tail.
    connectVoice(node, { bus = 'cue', pan = 0, air = 0, lowpassHz = null } = {}) {
        const ctx = this.context;
        if (!ctx || !node) return { output: null, dispose() {} };
        const wasIdleOrWaking = this.idle || Boolean(this._idleResume);
        this._liveVoices++;
        this._keepAwake();
        const nodes = [];
        let head = node;
        if (Number(lowpassHz) > 0) {
            const lp = makeFilter(ctx, 'lowpass', Math.min(Number(lowpassHz), ctx.sampleRate / 2 - 100));
            head.connect(lp);
            head = lp;
            nodes.push(lp);
        }
        const panner = ctx.createStereoPanner();
        panner.pan.value = Math.max(-1, Math.min(1, (Number(pan) || 0) * this._output.panScale));
        head.connect(panner);
        nodes.push(panner);
        panner.connect(this.busInput(bus));
        const amount = Math.max(0, Number(air) || 0);
        if (amount > 0) nodes.push(this.airSendFrom(panner, amount, { cue: bus === 'cue' }));
        let disposed = false;
        const dispose = () => {
            if (disposed) return;
            disposed = true;
            this._pendingIdleVoices.delete(dispose);
            if (this.context === ctx) {
                this._liveVoices--;
                this._activeAt = monotonicMs();
            }
            try { node.disconnect(nodes[0]); } catch { /* already disconnected */ }
            disconnectAll(nodes);
        };
        if (wasIdleOrWaking) this._pendingIdleVoices.add(dispose);
        return {
            output: panner,
            dispose,
        };
    }

    // An Island Air send (C-AMB-2: tap it after the player's level gain):
    // `from` → gain(amount) → the air input. With `group` the send lands in
    // that director's wet input for the group, which follows the director
    // crossfade and the group fader like the dry path; `cue: true` feeds the
    // cue air input (no bed gate); otherwise the bed air input. Returns the
    // send gain (automate `.gain`; disconnect it to remove the send).
    airSendFrom(from, amount, { group = null, director = null, cue = false } = {}) {
        if (!this.context || !this.air || !from) return null;
        const send = this.context.createGain();
        send.gain.value = Math.max(0, Number(amount) || 0);
        const target = group ? this._groupAirInput(group, director) : cue ? this.air.cueInput : this.air.bedInput;
        from.connect(send).connect(target);
        return send;
    }

    // Island Air mood by phase ('dawn' | 'day' | 'dusk' | 'night'): an
    // equal-power crossfade between the day and night IRs (τ 6 s).
    setAirPhase(phase) {
        this._airPhase = phase;
        this.air?.setPhase(phase);
        if (this.idle) this.air?.settle();
    }

    // Probe taps: the bed and cue send sums and the wet return (pre-trim).
    get airReturns() {
        if (!this.air) return null;
        return { bed: this.air.bedGate, cue: this.air.cueInput, wet: this.air.output };
    }

    _groupAirInput(name, director) {
        const wetFader = this._groupAir.get(name);
        if (!wetFader) throw new Error(`Unknown audio group: ${name}`);
        let groups = this._directorAir.get(director);
        if (!groups) {
            groups = new Map();
            this._directorAir.set(director, groups);
        }
        let node = groups.get(name);
        if (!node) {
            node = this._directorNode(director);
            node.connect(wetFader);
            groups.set(name, node);
        }
        return node;
    }

    // A gain that carries a director's crossfade level (and any running fade).
    _directorNode(director) {
        const node = this.context.createGain();
        const state = this._directorState(director);
        const now = this.now();
        node.gain.value = this._directorLevelAt(state, now);
        this._followDirectorFade(node.gain, state, now);
        return node;
    }

    // bedGate and the air's bed gate move together (start / wake).
    _bedGateParams() {
        return [this.bedGate.gain, this._airBedGate?.gain].filter(Boolean);
    }

    start() {
        this._pendingWake = null;
        this._wakeOpen = false;
        if (this._disposed || !this.context || !this.fadeGain) return;
        this._wantRunning = true;
        this._idleResumeFailed = false;
        this.started = true;
        this._fadeEpoch++;
        this._keepAwake();
        const now = this.now();
        const fade = this.fadeGain.gain;
        // Reopen the bed after a wake. If the fade is already open (a start
        // during a wake) the bed must glide in, not step in under the cue.
        const fadeOpen = fade.value > 0.001;
        for (const gate of this._bedGateParams()) {
            holdAt(gate, now);
            if (fadeOpen) gate.setTargetAtTime(1, now, 0.4);
            else gate.setValueAtTime(1, now);
        }
        if (this._bedOpenAt === null) this._bedOpenAt = now;
        holdAt(fade, now);
        fade.setTargetAtTime(1, now, 0.4);
    }

    stop() {
        this._pendingWake = null;
        this._wakeOpen = false;
        this._wantRunning = false;
        this._idleResumeFailed = false;
        this._clearIdleTimer();
        if (!this.context || !this.fadeGain) return;
        this.started = false;
        this._fadeEpoch++;
        this._bedOpenAt = null;
        const now = this.now();
        holdAt(this.fadeGain.gain, now);
        this.fadeGain.gain.setTargetAtTime(MIN_GAIN, now, 0.16);
    }

    // Urgent wake from a hidden tab (0.2): resume the context and open the
    // cue path at full level within 15 ms, with the program (bed and music)
    // gated off so only the cue sounds. Resolves true once the context runs
    // and the cue path is open; CueKit sounds while `started` is true.
    wake() {
        // A swarm shares one resume. A foreground start or stop invalidates
        // that request before it can touch either bed gate.
        if (this._pendingWake) return this._pendingWake;
        const pending = this.ensureContext({ bounded: true }).then(ready => {
            if (!ready || !this.fadeGain || this._pendingWake !== pending) return false;
            return this._openWake();
        }).finally(() => {
            if (this._pendingWake === pending) this._pendingWake = null;
        });
        this._pendingWake = pending;
        return pending;
    }

    _openWake() {
        this._wakeOpen = true;
        this.started = true;
        this._fadeEpoch++;
        this._bedOpenAt = null;
        const now = this.now();
        const fade = this.fadeGain.gain;
        // A closed fade makes the gate step inaudible; an open one (a wake
        // over a running mix) needs the same short ramp the cue path gets.
        for (const gate of this._bedGateParams()) {
            holdAt(gate, now);
            if (fade.value > 0.001) gate.linearRampToValueAtTime(0, now + WAKE_OPEN_SEC);
            else gate.setValueAtTime(0, now);
        }
        holdAt(fade, now);
        fade.linearRampToValueAtTime(1, now + WAKE_OPEN_SEC);
        return true;
    }

    // End a wake: at `untilTime` (the last note + its tail + margin, on the
    // audio clock) ramp the fade to silence over 80 ms. Resolves true after
    // the ramp when this wake still owns the fade — the caller may then
    // suspend — or false when a start() or newer wake superseded it.
    endWake(untilTime = this.now()) {
        if (!this._wakeOpen || !this.context || !this.fadeGain) return Promise.resolve(false);
        const epoch = ++this._fadeEpoch;
        const now = this.now();
        const at = Math.max(now + WAKE_OPEN_SEC, Number(untilTime) || now);
        const fade = this.fadeGain.gain;
        holdAt(fade, at, 1);
        fade.linearRampToValueAtTime(0, at + WAKE_CLOSE_SEC);
        // A timer only reports that the scheduled ramp has finished; the
        // ramp itself lives on the audio clock.
        const waitMs = (at + WAKE_CLOSE_SEC - now) * 1000 + 20;
        return new Promise((resolve) => {
            this.afterFade(() => {
                const owns = !this._disposed && this._fadeEpoch === epoch;
                if (owns) {
                    this.started = false;
                    this._wakeOpen = false;
                }
                resolve(owns);
            }, waitMs, () => resolve(false));
        });
    }

    // Complete cleanup immediately if the graph goes away before the ramp.
    afterFade(finish, ms, cancel = finish) {
        const timer = setTimeout(() => {
            this._graphTimers.delete(timer);
            finish();
        }, ms);
        this._graphTimers.set(timer, cancel);
    }

    // Suspend because the caller has left (off, a hidden page): unlike the
    // engine's own idle suspension, the context then reads `suspended`.
    async suspend() {
        this.air?.settle();
        this._wantRunning = false;
        this._runEpoch++;
        this._clearIdleTimer();
        const context = this.context ?? this._pendingContext;
        if (!context) return;
        const wasIdle = idleContexts.delete(context);
        this._dropIdleVoices();
        if (this._idleResume) {
            // A cue was just reopening it: wait, unless a newer start took over.
            const epoch = this._runEpoch;
            await this._idleResume;
            if (epoch !== this._runEpoch || (this.context !== context && this._pendingContext !== context)) return;
        }
        if (context.state !== 'running') {
            // It was suspended already, so the browser has no change to report.
            if (wasIdle) context.dispatchEvent(new Event('statechange'));
            return;
        }
        if (this._suspending) return this._suspending;
        try {
            this._suspending = Promise.resolve(context.suspend()).catch(() => {});
            await this._suspending;
        } catch { /* best effort */ } finally {
            this._suspending = null;
        }
    }

    // Something is about to sound (or the listener touched the volume):
    // resume an idle context and restart the wait for silence.
    _keepAwake() {
        this._activeAt = monotonicMs();
        if (this.idle) void this._resumeIdle();
        else this._armIdle();
    }

    _idleAfterMs() {
        return this.volumeStep === 0 ? MUTED_SUSPEND_MS : IDLE_SUSPEND_MS;
    }

    _armIdle(ms = this._idleAfterMs()) {
        if (this._idleTimer !== null || !this._canIdle || !this.started || this._disposed) return;
        this._idleTimer = setTimeout(() => {
            this._idleTimer = null;
            this._checkIdle();
        }, ms);
    }

    _clearIdleTimer() {
        if (this._idleTimer !== null) clearTimeout(this._idleTimer);
        this._idleTimer = null;
    }

    // Suspend after enough silence; otherwise look again when it could be
    // enough. A hidden-tab wake suspends by itself; the debug meters need
    // the clock running. A muted band is frozen in place and plays on.
    _checkIdle() {
        if (!this.started || this._wakeOpen || this.idle || this.context?.state !== 'running') return;
        const after = this._idleAfterMs();
        const now = monotonicMs();
        const busy = this._liveVoices > 0 || Boolean(this._meters)
            || (this.volumeStep > 0 && this.transport.diagnostics().running);
        // The silence is counted from the first check that found none.
        if (busy || this._wasBusy) this._activeAt = now;
        this._wasBusy = busy;
        const left = this._activeAt + after - now;
        if (left > 0) this._armIdle(left);
        else this._suspendIdle();
    }

    _suspendIdle() {
        const context = this.context;
        this.air?.settle();
        idleContexts.add(context);
        let pending;
        try {
            pending = context.suspend();
        } catch (error) {
            pending = Promise.reject(error);
        }
        const suspending = Promise.resolve(pending).then(() => {
            if (this.context === context && this.idle && this.volumeStep === 0) this.onIdleChange?.(true);
        }, () => {
            if (!idleContexts.delete(context) || this.context !== context) return;
            this._pendingIdleVoices.clear();
            this._armIdle();
        }).finally(() => {
            if (this._suspending === suspending) this._suspending = null;
        });
        this._suspending = suspending;
    }

    _dropIdleVoices() {
        for (const dispose of this._pendingIdleVoices) dispose();
        this._pendingIdleVoices.clear();
    }

    // Reopen an idle context. It reads `running` until this settles; if the
    // browser refuses, stale voices are dropped, `started` clears so future
    // cues stop scheduling onto a frozen clock, and `idleResumeFailed` lets
    // the controller release OS alert suppression and retry on the next alert.
    _resumeIdle() {
        const context = this.context;
        if (!this.started || !context || !idleContexts.has(context) || this._disposed) return Promise.resolve(false);
        if (this._idleResume) return this._idleResume;
        const epoch = this._runEpoch;
        let resuming;
        resuming = (async () => {
            try {
                if (this._suspending) await this._suspending;
                if (!this.idle || this._disposed || !this.started || this._runEpoch !== epoch) return false;
                this._wantRunning = true;
                await this._resumeContext(context, { bounded: true });
                if (this._disposed || this.context !== context || this._runEpoch !== epoch) return false;
                if (!idleContexts.delete(context)) return false;
                if (this.started && context.state === 'running') {
                    this._pendingIdleVoices.clear();
                    this._idleResumeFailed = false;
                    this.onIdleChange?.(false);
                    this._armIdle();
                    return true;
                }
                this._wantRunning = false;
                this._dropIdleVoices();
                this._idleResumeFailed = this.started;
                this.started = false;
                if (context.state !== 'closed') context.dispatchEvent(new Event('statechange'));
                return false;
            } finally {
                if (this._idleResume === resuming) this._idleResume = null;
            }
        })();
        this._idleResume = resuming;
        return resuming;
    }

    // Master volume on the step law (UX-8): 0 = off, 3.6 dB per step,
    // step 10 = unity. The last gain before the fade.
    setVolumeStep(step) {
        const n = Math.round(Number(step));
        this.volumeStep = Number.isFinite(n) ? Math.max(0, Math.min(10, n)) : STANDARD_VOLUME_STEP;
        if (!this.volumeGain) return;
        // The wait for silence depends on whether the sound is muted.
        this._clearIdleTimer();
        if (this.volumeStep > 0) this._keepAwake();
        else if (this.idle) this.onIdleChange?.(true);
        else this._armIdle();
        this.volumeGain.gain.setTargetAtTime(this._volumeGainValue(), this.now(), 0.05);
    }

    _volumeGainValue() {
        return volumeStepGain(this.volumeStep);
    }

    // The persistent input of a bus: 'music' | 'cue'.
    busInput(name) {
        const bus = this._buses.get(name);
        if (!bus) throw new Error(`Unknown audio bus: ${name}`);
        return bus;
    }

    // Probe tap: the music bus after its duck ('music').
    _busOut(name) {
        const out = this._busOuts.get(name);
        if (!out) throw new Error(`Unknown ducked bus: ${name}`);
        return out;
    }

    // A director's input to a mixer group: players connect here. Each
    // director has its own gain per group so a preset switch can crossfade
    // the two directors (fadeDirector) under the same faders.
    groupInput(name, director) {
        const fader = this._groups.get(name);
        if (!fader) throw new Error(`Unknown audio group: ${name}`);
        this._keepAwake();
        let groups = this._directorGroups.get(director);
        if (!groups) {
            groups = new Map();
            this._directorGroups.set(director, groups);
        }
        let node = groups.get(name);
        if (!node) {
            node = this._directorNode(director);
            node.connect(fader);
            groups.set(name, node);
        }
        return node;
    }

    // Equal-power fade of every group gain (dry and air) of one director to
    // `to01` over `duration` seconds (64-point setValueCurveAtTime); duration
    // ≤ 0 sets it at once. Works before a context exists (the level is kept
    // for the next graph). Returns the audio time at which the fade ends.
    fadeDirector(directorId, to01, { duration = 2.5 } = {}) {
        const state = this._directorState(directorId);
        const to = clamp01(to01, 1);
        const now = this.now();
        const nodes = [
            ...(this._directorGroups.get(directorId)?.values() ?? []),
            ...(this._directorAir.get(directorId)?.values() ?? []),
        ];
        const sec = Number(duration);
        if (!this.context || !(sec > 0)) {
            const previous = state.fade;
            state.level = to;
            state.fade = null;
            for (const node of nodes) {
                this._releaseDirectorParam(node.gain, now, previous);
                node.gain.setValueAtTime(to, now);
            }
            return now;
        }
        // Start one render quantum ahead so the curve never overlaps the hold.
        const start = now + 128 / this.context.sampleRate;
        // From the level held at `now`, so the curve continues without a step.
        const from = this._directorLevelAt(state, now);
        const previous = state.fade;
        state.fade = { start, duration: sec, from, to };
        state.level = to;
        for (const node of nodes) {
            this._releaseDirectorParam(node.gain, now, previous);
            this._followDirectorFade(node.gain, state, now);
        }
        return start + sec;
    }

    _directorState(id) {
        let state = this._directors.get(id);
        if (!state) {
            state = { level: 1, fade: null };
            this._directors.set(id, state);
        }
        return state;
    }

    _directorLevelAt(state, t) {
        const fade = state.fade;
        if (!fade || t >= fade.start + fade.duration) return state.level;
        if (t <= fade.start) return fade.from;
        return equalPowerAt(fade.from, fade.to, (t - fade.start) / fade.duration);
    }

    // Replays the remainder of the director's fade (if any) onto `param`.
    _followDirectorFade(param, state, now) {
        const fade = state.fade;
        if (!fade) return;
        const end = fade.start + fade.duration;
        const start = Math.max(fade.start, now + 128 / this.context.sampleRate);
        if (end - start <= 0.001) {
            param.setValueAtTime(state.level, Math.max(now, end));
            return;
        }
        const curve = new Float32Array(CROSSFADE_POINTS);
        for (let i = 0; i < CROSSFADE_POINTS; i++) {
            curve[i] = this._directorLevelAt(state, start + (end - start) * i / (CROSSFADE_POINTS - 1));
        }
        param.setValueCurveAtTime(curve, start, end - start);
    }

    // Cancel a director gain's future at `now` and restate the level it has
    // reached. A running value curve is removed from its start and the level
    // computed here: Chromium's cancelAndHoldAtTime inside a
    // setValueCurveAtTime holds the wrong value (measured on an offline
    // context: 1.0 where the curve stood at 0.81, a step on reversal), and
    // without it a setValueAtTime inside the curve throws.
    _releaseDirectorParam(param, now, fade) {
        const level = fade
            ? (now >= fade.start + fade.duration ? fade.to
                : now <= fade.start ? fade.from
                    : equalPowerAt(fade.from, fade.to, (now - fade.start) / fade.duration))
            : param.value;
        param.cancelScheduledValues(fade ? Math.min(fade.start, now) : now);
        param.setValueAtTime(level, now);
    }

    // The group fader as a linear gain (the quiet mix's −3 dB); 0 closes
    // the fader, never a negative or NaN gain.
    setGroupLevel(name, value) {
        if (!this._groupLevels.has(name)) throw new Error(`Unknown audio group: ${name}`);
        this._groupLevels.set(name, clamp01(value, 1));
        for (const fader of [this._groups.get(name), this._groupAir.get(name)]) {
            if (fader) fader.gain.setTargetAtTime(this._faderGain(name), this.now(), 0.05);
        }
    }

    _faderGain(name) {
        return Math.max(MIN_GAIN, this._groupLevels.get(name));
    }

    // Speakers · Headphones · Mono (7.7, UX-10). Pans apply to voices placed
    // from now on; the mono fold glides over 0.1 s.
    setOutput(mode) {
        const next = outputSettings(mode);
        if (next.output === this._output.output) return;
        this._output = next;
        const now = this.now();
        this._monoFold?.set(next.mono ? 0 : 1, next.monoCompDb, now);
    }

    get panScale() {
        return this._output.panScale;
    }

    get outputMode() {
        return this._output.output;
    }

    // Soften sudden sounds (7.7, UX-14). CueKit reads it at schedule time:
    // gentler bell attacks, shallower ducks; the needs-you call
    // stays whole. The controller resolves `auto` from Reduce motion.
    setSoften(on) {
        this._softened = Boolean(on);
    }

    get softened() {
        return this._softened;
    }

    // The cue bus trim (UX-11 quiet hours: −6 dB), dB ≤ 0, glided ~50 ms.
    // It trims the dry cue path; a cue's Island Air send (≥ 14 dB under its
    // dry, S5) is left as is. Bed-aware trims never see it: they read the bed.
    setCueTrim(db) {
        const next = Math.min(0, Number(db) || 0);
        if (next === this._cueTrimDb) return;
        this._cueTrimDb = next;
        this._cueTrim?.gain.setTargetAtTime(dbToGain(next), this.now(), CUE_TRIM_TAU_SEC);
    }

    // Plain JSON for the probe and `__claudevilleAudio()`.
    outputSnapshot() {
        return {
            output: this._output.output,
            panScale: this._output.panScale,
            monoCompDb: this._output.monoCompDb,
            softened: this._softened,
            cueTrimDb: this._cueTrimDb,
            idle: this.idle,
        };
    }

    // A stereo width stage (OutputStage.widthMatrix): L' = a·L + b·R,
    // R' = b·L + a·R, then a make-up gain. Width 1 and 0 dB is transparent.
    _buildWidth(ctx, width, makeupDb) {
        const input = ctx.createGain();
        const split = ctx.createChannelSplitter(2);
        const merge = ctx.createChannelMerger(2);
        const output = ctx.createGain();
        input.channelCount = 2;
        input.channelCountMode = 'explicit';
        input.channelInterpretation = 'speakers';
        const { a, b } = widthMatrix(width);
        const ll = ctx.createGain(); const rl = ctx.createGain();
        const lr = ctx.createGain(); const rr = ctx.createGain();
        ll.gain.value = a; rr.gain.value = a; rl.gain.value = b; lr.gain.value = b;
        input.connect(split);
        split.connect(ll, 0); split.connect(lr, 0);
        split.connect(rl, 1); split.connect(rr, 1);
        ll.connect(merge, 0, 0); rl.connect(merge, 0, 0);
        lr.connect(merge, 0, 1); rr.connect(merge, 0, 1);
        output.gain.value = dbToGain(makeupDb);
        merge.connect(output);
        return {
            input,
            output,
            set: (w, db, at) => {
                const m = widthMatrix(w);
                for (const [param, v] of [[ll.gain, m.a], [rr.gain, m.a], [rl.gain, m.b], [lr.gain, m.b], [output.gain, dbToGain(db)]]) {
                    param.setTargetAtTime(v, at, WIDTH_TAU_SEC);
                }
            },
        };
    }

    // The music bus attention stage (Town band while someone waits), dB ≤ 0;
    // composes with the ducks and the director crossfade.
    setAttention(db, { tau = 0.5 } = {}) {
        this._attentionDb = Math.min(0, Number(db) || 0);
        if (this._attention) {
            this._attention.gain.setTargetAtTime(dbToGain(this._attentionDb), this.now(), tau);
        }
    }

    // Note-timed ducks (S3, ENG-5): from `from − attack` the music bus ramps
    // to its depth by `from` (the first heard note), holds to `until` (the
    // last note + hold), and releases over `release`. `depths` in dB per bus
    // (only `music` is ducked; 0 or missing = no duck). Deepest wins over
    // overlapping windows; none is deeper than −9 dB. `cancel()` removes the
    // window (a pre-empted cue leaves no dip).
    duck({ from, until, depths = {}, attack, release } = {}) {
        const entries = [];
        const context = this.context;
        if (context && this._busOuts.size) {
            const now = this.now();
            for (const bus of DUCKED_BUSES) {
                const scheduler = this._duckSchedulers.get(bus);
                scheduler.prune(now);
                const id = scheduler.add({ from, until, depthDb: depths?.[bus], attack, release });
                if (id === null) continue;
                entries.push([bus, id]);
                this._applyDuck(bus, now, 0);
            }
        }
        let cancelled = false;
        return {
            cancel: () => {
                if (cancelled) return;
                cancelled = true;
                if (this.context !== context || !context) return;
                const now = this.now();
                for (const [bus, id] of entries) {
                    const scheduler = this._duckSchedulers.get(bus);
                    const active = scheduler.isActive(id, now);
                    if (!scheduler.remove(id)) continue;
                    scheduler.prune(now);
                    this._applyDuck(bus, now, active ? DUCK_SETTLE_SEC : 0);
                }
            },
        };
    }

    _applyDuck(bus, now, settle) {
        const param = this._busOuts.get(bus).gain;
        const scheduler = this._duckSchedulers.get(bus);
        holdAt(param, now);
        let points = scheduler.curve(now);
        if (settle > 0) {
            const t = now + settle;
            points = [{ t, gain: scheduler.valueAt(t) }, ...points.filter(p => p.t > t)];
        }
        for (const point of points) param.linearRampToValueAtTime(point.gain, point.t);
    }

    // Silence a bus or group gain with a linear ramp (S8: every group stop
    // is ≥ 60 ms linear). Returns the audio time at which it is silent.
    stopGroup(gainNode, sec = 0.08) {
        const now = this.now();
        if (!gainNode?.gain) return now;
        holdAt(gainNode.gain, now);
        gainNode.gain.linearRampToValueAtTime(0, now + sec);
        return now + sec;
    }

    // The output analyser behind rms(), built on its first read: nothing but
    // QA reads it, and a connected analyser costs render time.
    get analyser() {
        if (!this._analyser && this.fadeGain && this.context) {
            this._analyser = this.context.createAnalyser();
            this._analyser.fftSize = 2048;
            this._analyserData = new Float32Array(this._analyser.fftSize);
            this.fadeGain.connect(this._analyser);
        }
        return this._analyser;
    }

    // Post-mix RMS, for QA: lets a headless browser check "is sound actually
    // playing" without ears. The first read only starts the measurement.
    async sampleRms() {
        if (this.idle && !await this._resumeIdle()) return 0;
        return this.rms();
    }

    rms() {
        if (this.idle) return 0;
        const analyser = this.analyser;
        if (!analyser) return 0;
        analyser.getFloatTimeDomainData(this._analyserData);
        let sum = 0;
        for (let i = 0; i < this._analyserData.length; i++) {
            sum += this._analyserData[i] * this._analyserData[i];
        }
        return Math.sqrt(sum / this._analyserData.length);
    }

    // Debug loudness meters (0.8a / ENG-10). Nothing — no module, node or
    // timer — exists until this runs; the worklet module loads on the first
    // enable only. Resolves false when the context or AudioWorklet is missing.
    enableMeters() {
        if (this._meters) return Promise.resolve(true);
        if (this._metersPending) return this._metersPending;
        const ctx = this.context;
        if (this._disposed || !ctx || !ctx.audioWorklet || typeof AudioWorkletNode !== 'function') {
            return Promise.resolve(false);
        }
        const token = {};
        this._meterToken = token;
        this._metersPending = (async () => {
            try {
                if (this._meterModuleContext !== ctx) {
                    await ctx.audioWorklet.addModule(new URL('./worklets/meter-processor.js', import.meta.url));
                    this._meterModuleContext = ctx;
                }
                // Disabled, disposed or rebuilt while the module loaded.
                if (this._meterToken !== token || this.context !== ctx) return false;
                this._meters = this._buildMeters(ctx);
                this._limiterReporting(true);
                if (this.idle) this._keepAwake();
                return true;
            } catch {
                return false;
            } finally {
                if (this._meterToken === token) this._metersPending = null;
            }
        })();
        return this._metersPending;
    }

    _limiterReporting(on) {
        if (this.limiterKind !== 'worklet' || !this._limiterNode) return;
        try { this._limiterNode.port.postMessage({ report: on }); } catch { /* context closed */ }
    }

    _buildMeters(ctx) {
        const sources = {
            program: this.fadeGain,
            bed: this._bedTap,
            music: this._musicPre,
            cue: this._buses.get('cue'),
        };
        const { shelf, highpass } = kWeightingCoefficients(ctx.sampleRate);
        // One silent output connected to the destination keeps the node
        // pulled by the render graph in every engine.
        const node = new AudioWorkletNode(ctx, 'claudeville-meter', {
            numberOfInputs: METER_TAPS.length * 2,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            channelCount: 2,
            channelCountMode: 'explicit',
            channelInterpretation: 'speakers',
            processorOptions: { taps: METER_TAPS.length },
        });
        const states = new Map(METER_TAPS.map(name => [name, new LoudnessMeterState()]));
        const links = [];
        const filters = [];
        METER_TAPS.forEach((name, i) => {
            const source = sources[name];
            const head = ctx.createIIRFilter(shelf.feedforward, shelf.feedback);
            const rlb = ctx.createIIRFilter(highpass.feedforward, highpass.feedback);
            source.connect(head);
            head.connect(rlb).connect(node, 0, 2 * i);
            source.connect(node, 0, 2 * i + 1);
            links.push([source, head], [source, node]);
            filters.push(head, rlb);
        });
        node.connect(ctx.destination);
        node.port.onmessage = (event) => {
            const block = event.data;
            const samples = block[0];
            METER_TAPS.forEach((name, i) => {
                const base = 1 + i * 3;
                states.get(name).push(block[base] + block[base + 1], samples, block[base + 2]);
            });
        };
        return { node, states, links, filters };
    }

    // Disconnects and drops every meter node; the worklet stops processing.
    disableMeters() {
        this._meterToken = null;
        this._metersPending = null;
        const meters = this._meters;
        this._meters = null;
        if (!meters) return;
        this._limiterReporting(false);
        meters.node.port.onmessage = null;
        try { meters.node.port.postMessage('stop'); } catch { /* context closed */ }
        // Targeted disconnects only: the taps are live nodes of the main chain.
        for (const [source, target] of meters.links) {
            try { source.disconnect(target); } catch { /* already disconnected */ }
        }
        for (const filter of meters.filters) {
            try { filter.disconnect(); } catch { /* already disconnected */ }
        }
        try { meters.node.disconnect(); } catch { /* already disconnected */ }
    }

    // Current readings, or null while meters are off. Loudness in LUFS, peak
    // in dBFS (sample peak since enable); null inside a tap means silence.
    // `program` is the engine output (after volume and fade); `bed` is the
    // pre-duck bed tap bedLoudness() reads.
    readMeters() {
        const meters = this._meters;
        if (!meters) return null;
        const reading = {};
        for (const [name, state] of meters.states) reading[name] = state.read();
        reading.seconds = meters.states.get('program').blocks * 0.1;
        reading.limiter = this.limiterKind === 'worklet'
            ? { ...this._limiterReport }
            : { reductionDb: Number(this._limiterNode?.reduction) || 0, grOver1dBFrac: null };
        reading.duck = {};
        for (const [bus, node] of this._busOuts) reading.duck[`${bus}Db`] = gainDb(node.gain.value);
        reading.bedLoudness = this.bedLoudness();
        return reading;
    }

    _clearGraph() {
        this.context?.removeEventListener?.('statechange', this._onRunning);
        this._idleResume = null;
        this._pendingWake = null;
        this._wantRunning = false;
        this._dropIdleVoices();
        for (const [timer, cancel] of this._graphTimers) {
            clearTimeout(timer);
            cancel();
        }
        this._graphTimers.clear();
        if (this._limiterNode?.port) this._limiterNode.port.onmessage = null;
        disconnectAll([this.fadeGain]);
        this._clearIdleTimer();
        if (this.context) idleContexts.delete(this.context);
        this._canIdle = false;
        this._wasBusy = false;
        this._liveVoices = 0;
        this.context = null;
        this._pendingContext = null;
        this._contextPromise = null;
        this._ownsContext = false;
        this.bedGate = null;
        this.fadeGain = null;
        this.volumeGain = null;
        this._analyser = null;
        this._analyserData = null;
        this.limiterKind = null;
        this._limiterIn = null;
        this._limiterOut = null;
        this._limiterNode = null;
        this._cueTrim = null;
        this._monoFold = null;
        this._buses.clear();
        this._busOuts.clear();
        this._groups.clear();
        this._directorGroups.clear();
        this._groupAir.clear();
        this._directorAir.clear();
        this.air?.destroy();
        this.air = null;
        this._airBedGate = null;
        this._airWetTrim = null;
        this._attention = null;
        this._bedTap = null;
        this._bedMeter = null;
        this._bedOpenAt = null;
        this._musicPre = null;
        this._meterModuleContext = null;
    }

    async dispose() {
        if (this._disposePromise) return this._disposePromise;
        this.disableMeters();
        this._disposed = true;
        this.started = false;
        this._fadeEpoch++;
        const context = this._ownsContext ? this.context ?? this._pendingContext : null;
        this._clearGraph();
        this.transport.destroy();
        this.bank.destroy();
        this.noisePool.destroy();
        this._disposePromise = context ? closeContext(context) : Promise.resolve();
        return this._disposePromise;
    }
}
