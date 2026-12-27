// Runtime-baked voices (plan S8, ENG-14) and the noise buffer pool (AMB-3).
//
// SampleBank: `bake(key, { client, seconds, channels, sampleRate, render })`
// queues a recipe; each idle slice (requestIdleCallback; a busy page puts a
// bake off rather than land it mid-frame, see BAKE_DEFERRALS) builds one OfflineAudioContext graph on the main
// thread, and the render itself runs off it. Nothing ever waits on a bake:
// `has(key)` / `play(key, …)` answer "not yet" and the caller synthesises
// live. Resident bytes (length × channels × 4) are accounted per client
// against Loudness.js MEMORY_BUDGET with LRU eviction; pinned entries (the
// Island Air IRs, the noise pool) are never evicted.
//
// NoisePool: long, co-prime, stereo noise buffers that every noise lane
// reads from its own seeded offset. Each colour is stored at the rate its
// consumers need. Only white is in use, so it alone is prebuilt at unlock.
// Other colours remain available on demand.

import { MEMORY_BUDGET } from './Loudness.js';

const IDLE_TIMEOUT_MS = 2000;
// An idle callback that fires on its timeout runs inside a busy frame, so a
// bake goes back in the queue. After this many timeouts in a row (~30 s
// without one idle moment) it runs anyway: a page that never rests must
// still get its Island Air.
const BAKE_DEFERRALS = 14;
const BYTES_PER_SAMPLE = 4;

export function bufferBytes(length, channels) {
    return Math.max(0, Math.floor(length)) * Math.max(1, Math.floor(channels)) * BYTES_PER_SAMPLE;
}

// Pure LRU + budget accounting. Map order is recency: the first unpinned
// entry is the least recently used.
export class BankLedger {
    constructor(budget = MEMORY_BUDGET) {
        this.budget = budget;
        this._entries = new Map();
        this._byClient = new Map();
        this._total = 0;
        this.evictions = 0;
    }

    get totalBytes() {
        return this._total;
    }

    clientBytes(client) {
        return this._byClient.get(client) ?? 0;
    }

    byClient() {
        return Object.fromEntries(this._byClient);
    }

    has(key) {
        return this._entries.has(key);
    }

    touch(key) {
        const entry = this._entries.get(key);
        if (!entry) return false;
        this._entries.delete(key);
        this._entries.set(key, entry);
        return true;
    }

    // Keys to evict so `bytes` more of `client` fits both its own budget and
    // the total; null when it cannot fit even after evicting every unpinned
    // entry allowed to go. Replacing `key` counts its current bytes as free.
    plan(client, bytes, key = null) {
        const clientBudget = this.budget[client];
        if (!(clientBudget > 0)) throw new Error(`Unknown SampleBank client: ${client}`);
        const replaced = key !== null ? this._entries.get(key) : null;
        let clientUsed = this.clientBytes(client) - (replaced?.client === client ? replaced.bytes : 0);
        let total = this._total - (replaced?.bytes ?? 0);
        if (bytes > clientBudget || bytes > this.budget.totalBytes) return null;
        const evict = [];
        for (const [k, entry] of this._entries) {
            if (clientUsed + bytes <= clientBudget) break;
            if (k === key || entry.pinned || entry.client !== client) continue;
            evict.push(k);
            clientUsed -= entry.bytes;
            total -= entry.bytes;
        }
        if (clientUsed + bytes > clientBudget) return null;
        for (const [k, entry] of this._entries) {
            if (total + bytes <= this.budget.totalBytes) break;
            if (k === key || entry.pinned || evict.includes(k)) continue;
            evict.push(k);
            total -= entry.bytes;
        }
        if (total + bytes > this.budget.totalBytes) return null;
        return evict;
    }

    // Admit an entry (evicting per plan()); returns the evicted keys, or
    // null (nothing changed) when it does not fit.
    admit(key, client, bytes, { pinned = false } = {}) {
        const evict = this.plan(client, bytes, key);
        if (!evict) return null;
        for (const k of evict) {
            this.remove(k);
            this.evictions++;
        }
        this.remove(key);
        this._entries.set(key, { client, bytes, pinned });
        this._byClient.set(client, this.clientBytes(client) + bytes);
        this._total += bytes;
        return evict;
    }

    remove(key) {
        const entry = this._entries.get(key);
        if (!entry) return false;
        this._entries.delete(key);
        const left = this.clientBytes(entry.client) - entry.bytes;
        if (left > 0) this._byClient.set(entry.client, left);
        else this._byClient.delete(entry.client);
        this._total -= entry.bytes;
        return true;
    }
}

function defaultNow() {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export class SampleBank {
    // `engine` supplies the context and connectVoice for play(); `idle`,
    // `cancelIdle`, `now` and `createOffline` exist for tests.
    constructor(engine, {
        budget = MEMORY_BUDGET,
        idle = null,
        cancelIdle = null,
        now = defaultNow,
        createOffline = null,
    } = {}) {
        this.engine = engine;
        this.ledger = new BankLedger(budget);
        this._buffers = new Map();
        this._queue = [];
        this._jobs = new Map();
        this._idle = idle || (typeof requestIdleCallback === 'function'
            ? (fn) => requestIdleCallback(fn, { timeout: IDLE_TIMEOUT_MS })
            : (fn) => setTimeout(() => fn({ didTimeout: false, timeRemaining: () => 0 }), 0));
        this._cancelIdle = cancelIdle || (typeof cancelIdleCallback === 'function' && !idle
            ? cancelIdleCallback
            : (handle) => clearTimeout(handle));
        this._now = now;
        this._createOffline = createOffline || ((channels, length, sampleRate) =>
            new OfflineAudioContext({ numberOfChannels: channels, length, sampleRate }));
        this._cancelPump = null;
        this._rendering = false;
        this._destroyed = false;
        this._stats = { bakes: 0, slices: 0, sliceMsMax: 0, failed: 0, bakeMsTotal: 0, bakeMsMax: 0 };
    }

    has(key) {
        return this._buffers.has(key);
    }

    // The baked buffer (marks it recently used), or null.
    get(key) {
        const buffer = this._buffers.get(key) ?? null;
        if (buffer) this.ledger.touch(key);
        return buffer;
    }

    // Convolver buffers must match the context rate. Scale the IR share
    // alone, keeping the overall cap and any caller-supplied budget.
    setAirSampleRate(rate) {
        if (this.ledger.budget === MEMORY_BUDGET && rate > 48000) {
            this.ledger.budget = { ...MEMORY_BUDGET, air: Math.ceil(MEMORY_BUDGET.air * rate / 48000) };
        }
    }

    // Queue a bake. Resolves true once `key` is resident, false when it
    // cannot fit, fails or the bank is destroyed. Never awaited by sound.
    bake(key, { client, seconds, channels = 1, sampleRate = 48000, render, finish = null, pinned = false } = {}) {
        if (this._buffers.has(key)) return Promise.resolve(true);
        const queued = this._jobs.get(key);
        if (queued) return queued.promise;
        if (this._destroyed || typeof render !== 'function') return Promise.resolve(false);
        const length = Math.max(1, Math.ceil(Number(seconds) * sampleRate));
        let resolve;
        const promise = new Promise((r) => { resolve = r; });
        const job = { key, client, length, channels, sampleRate, render, finish, pinned, promise, resolve };
        this._jobs.set(key, job);
        this._queue.push(job);
        this._schedule();
        return promise;
    }

    // Account a buffer built elsewhere (the noise pool) under `client`.
    // Returns false (and keeps nothing) when it does not fit.
    adopt(key, client, buffer, { pinned = true } = {}) {
        if (this._destroyed || !buffer) return false;
        return this._store(key, client, buffer, pinned);
    }

    // Play a baked buffer through the engine's voice helper; null when the
    // key is not resident (the caller synthesises live instead).
    play(key, t, { gain = 1, rate = 1, pan = 0, air = 0, bus = 'cue', lowpassHz = null } = {}) {
        const ctx = this.engine?.context;
        const buffer = ctx ? this.get(key) : null;
        if (!buffer) return null;
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.playbackRate.value = rate;
        const level = ctx.createGain();
        level.gain.value = gain;
        source.connect(level);
        const voice = this.engine.connectVoice(level, { bus, pan, air, lowpassHz });
        source.addEventListener('ended', () => {
            try { source.disconnect(); } catch { /* already disconnected */ }
            voice.dispose();
        }, { once: true });
        source.start(Math.max(ctx.currentTime, Number(t) || 0));
        return source;
    }

    stats() {
        return {
            residentBytes: this.ledger.totalBytes,
            byClient: this.ledger.byClient(),
            budgetBytes: this.ledger.budget.totalBytes,
            evictions: this.ledger.evictions,
            bakes: this._stats.bakes,
            failed: this._stats.failed,
            slices: this._stats.slices,
            sliceMsMax: Math.round(this._stats.sliceMsMax * 100) / 100,
            // Wall time from a job's first slice to its buffer being stored.
            bakeMsTotal: Math.round(this._stats.bakeMsTotal * 10) / 10,
            bakeMsMax: Math.round(this._stats.bakeMsMax * 10) / 10,
            pending: this._jobs.size,
        };
    }

    // Run `fn` in its own idle slice (an instrument's take, a chunk of the
    // noise pool). `deferrals: 0` suits work small enough for a busy frame.
    // Returns a cancel function.
    slice(fn, { deferrals = BAKE_DEFERRALS } = {}) {
        if (this._destroyed) return () => {};
        return this._whenIdle(() => {
            if (!this._destroyed) this.timed(fn);
        }, deferrals);
    }

    // Call `fn` once the page is idle, putting it off up to `deferrals` times
    // when the callback only came because it timed out. Returns a cancel.
    _whenIdle(fn, deferrals = BAKE_DEFERRALS) {
        let handle = null;
        let left = deferrals;
        const run = (deadline) => {
            if (deadline?.didTimeout && left > 0 && !this._destroyed) {
                left--;
                handle = this._idle(run);
                return;
            }
            handle = null;
            fn();
        };
        handle = this._idle(run);
        return () => {
            if (handle !== null) this._cancelIdle(handle);
            handle = null;
        };
    }

    destroy() {
        this._destroyed = true;
        this._cancelPump?.();
        this._cancelPump = null;
        for (const job of this._jobs.values()) job.resolve(false);
        this._jobs.clear();
        this._queue = [];
        this._buffers.clear();
        for (const key of [...this.ledger._entries.keys()]) this.ledger.remove(key);
    }

    // Run `fn` on the main thread and count it as a slice (stats).
    timed(fn) {
        const start = this._now();
        try {
            return fn();
        } finally {
            const ms = this._now() - start;
            this._stats.slices++;
            if (ms > this._stats.sliceMsMax) this._stats.sliceMsMax = ms;
        }
    }

    _schedule() {
        if (this._destroyed || this._cancelPump || this._rendering || !this._queue.length) return;
        this._cancelPump = this._whenIdle(() => {
            this._cancelPump = null;
            this._pump();
        });
    }

    // One job per slice: plan the budget, build the offline graph, start the
    // render; the result is stored when the render resolves.
    async _pump() {
        if (this._destroyed || this._rendering) return;
        const job = this._queue.shift();
        if (!job) return;
        job.startedAt = this._now();
        this._rendering = true;
        let ok = false;
        try {
            const rendering = this.timed(() => {
                if (!this.ledger.plan(job.client, bufferBytes(job.length, job.channels), job.key)) return null;
                const offline = this._createOffline(job.channels, job.length, job.sampleRate);
                job.render(offline);
                return offline.startRendering();
            });
            if (!rendering) return;
            const buffer = await rendering;
            if (this._destroyed) return;
            ok = this.timed(() => {
                if (job.finish) job.finish(buffer);
                return this._store(job.key, job.client, buffer, job.pinned);
            });
        } catch {
            // A failed graph, render or postprocess costs only this take.
        } finally {
            this._rendering = false;
            this._finishJob(job, ok);
        }
    }

    _finishJob(job, ok) {
        if (this._jobs.get(job.key) === job) this._jobs.delete(job.key);
        if (ok) {
            this._stats.bakes++;
            const ms = this._now() - job.startedAt;
            this._stats.bakeMsTotal += ms;
            if (ms > this._stats.bakeMsMax) this._stats.bakeMsMax = ms;
        } else {
            this._stats.failed++;
        }
        job.resolve(Boolean(ok) && !this._destroyed);
        this._schedule();
    }

    _store(key, client, buffer, pinned) {
        const evicted = this.ledger.admit(key, client, bufferBytes(buffer.length, buffer.numberOfChannels), { pinned });
        if (!evicted) return false;
        for (const k of evicted) this._buffers.delete(k);
        this._buffers.set(key, buffer);
        return true;
    }
}

// ----------------------------------------------------------------- noise pool

// Per colour: stored rate, prime buffer lengths (co-prime loop periods, all
// > 20 s) and level. Each continuous lane gets a buffer of its own while
// there are enough (brown: wind, rain rumble, murmur), so no two lanes of a
// texture are the same noise at a fixed lag. Levels keep today's in-band
// noise: white is uniform ±0.6 at 48 kHz in power density (±0.6·√(32/48) at
// 32 kHz); brown is today's one-pole low-pass of that white (corner
// 151.3 Hz, RMS 0.184), rebuilt at 5 kHz (its consumers sit below 1.2 kHz).
export const NOISE_POOL = Object.freeze({
    white: Object.freeze({ sampleRate: 32000, frames: Object.freeze([681607]), peak: 0.6 * Math.sqrt(32000 / 48000) }),
    brown: Object.freeze({ sampleRate: 5000, frames: Object.freeze([110251, 113051, 115853]), cornerHz: 151.28, rms: 0.184 }),
});
// Inter-channel correlation baked into every pool buffer: wide but not
// hollow (world-bed ICC 0.15–0.5; mono fold of a lane −1.6 dB).
export const NOISE_ICC = 0.35;
// Loop seam: the last 50 ms blend into the start (equal power, independent noise).
const NOISE_SEAM_SEC = 0.05;
// Read heads on one buffer stay this far apart (buffer seconds) for as
// long as both lanes live.
export const LANE_SEPARATION_SEC = 5;
// An allocated, unstarted lane holds its head this long (≥ the Transport horizon).
const LANE_RESERVE_SEC = 2;
// Placed one-shots (placeOneShot): the offset grid, and the clearance kept
// beyond LANE_SEPARATION_SEC against rounding in the heads' rates and starts.
const PLACE_STEP_SEC = 0.05;
const PLACE_SLACK_SEC = 0.1;
// One build step, and the length of a cold pool's stand-in grain (≈ 2 s of white).
const CHUNK_FRAMES = 65536;

function xorshiftSeed(rng) {
    return (Math.floor(rng() * 4294967295) >>> 0) || 0x9e3779b9;
}

// Chunked generator for one pool buffer: fills two Float32Arrays of
// frames + seam, `step()` advances one chunk, `done` once full.
export class NoiseBuild {
    constructor(color, index, rng) {
        const spec = NOISE_POOL[color];
        if (!spec || !(index >= 0 && index < spec.frames.length)) throw new Error(`Unknown noise buffer: ${color}:${index}`);
        this.color = color;
        this.spec = spec;
        this.frames = spec.frames[index];
        this.seam = Math.round(NOISE_SEAM_SEC * spec.sampleRate);
        const total = this.frames + this.seam;
        this.left = new Float32Array(total);
        this.right = new Float32Array(total);
        this.i = 0;
        this.sA = xorshiftSeed(rng);
        this.sB = xorshiftSeed(rng);
        this.yL = 0;
        this.yR = 0;
        if (color === 'brown') {
            this.a = Math.exp(-2 * Math.PI * spec.cornerHz / spec.sampleRate);
            // Uniform ±1 has variance 1/3; a one-pole's output variance is
            // b²·σ²/(1 − a²).
            this.b = spec.rms * Math.sqrt(3 * (1 - this.a * this.a));
        }
    }

    get done() {
        return this.i >= this.left.length;
    }

    step(maxFrames = CHUNK_FRAMES) {
        const { left, right } = this;
        const end = Math.min(left.length, this.i + maxFrames);
        const mix = Math.sqrt(1 - NOISE_ICC * NOISE_ICC);
        let sA = this.sA;
        let sB = this.sB;
        const brown = this.color === 'brown';
        const peak = this.spec.peak;
        const a = this.a;
        const b = this.b;
        let yL = this.yL;
        let yR = this.yR;
        for (let i = this.i; i < end; i++) {
            sA ^= sA << 13; sA ^= sA >>> 17; sA ^= sA << 5;
            sB ^= sB << 13; sB ^= sB >>> 17; sB ^= sB << 5;
            const wA = (sA >>> 0) / 2147483648 - 1;
            const wB = (sB >>> 0) / 2147483648 - 1;
            const wR = NOISE_ICC * wA + mix * wB;
            if (brown) {
                yL = a * yL + b * wA;
                yR = a * yR + b * wR;
                left[i] = yL;
                right[i] = yR;
            } else {
                left[i] = peak * wA;
                right[i] = peak * wR;
            }
        }
        this.sA = sA;
        this.sB = sB;
        this.yL = yL;
        this.yR = yR;
        this.i = end;
        return this.done;
    }

    // Bake the loop seam: the first `seam` frames crossfade from the
    // continuation past the end (what the loop jumps from) into the start.
    // Returns the two channels, `frames` long.
    finish() {
        while (!this.done) this.step(Infinity);
        const n = this.frames;
        for (const data of [this.left, this.right]) {
            for (let i = 0; i < this.seam; i++) {
                const x = (i + 0.5) / this.seam * Math.PI / 2;
                data[i] = data[i] * Math.sin(x) + data[n + i] * Math.cos(x);
            }
        }
        return [this.left.subarray(0, n), this.right.subarray(0, n)];
    }
}

// Circular distance between two read heads on a loop of `period` seconds.
export function loopDistance(a, b, period) {
    const d = Math.abs(((a - b) % period + period) % period);
    return Math.min(d, period - d);
}

// The closest two lanes on one loop come while both live. A lane is
// { offset (buffer s), start (audio s), rate, end (audio s, Infinity while
// open) }. Heads at different rates on overlapping open-ended lives
// eventually meet (0).
export function laneMargin(a, b, period) {
    const from = Math.max(a.start, b.start);
    const to = Math.min(a.end, b.end);
    if (!(to >= from)) return Infinity;
    const gap = t => (a.offset + (t - a.start) * a.rate) - (b.offset + (t - b.start) * b.rate);
    const x0 = ((gap(from) % period) + period) % period;
    const drift = a.rate - b.rate;
    if (Math.abs(drift) < 1e-9) return Math.min(x0, period - x0);
    if (!Number.isFinite(to)) return 0;
    const x1 = x0 + drift * (to - from);
    // Crossing zero (either way round the loop) means the heads met.
    if (x1 <= 0 || x1 >= period) return 0;
    // min(x, P − x) is concave on [0, P]: its minimum sits at an endpoint.
    return Math.min(x0, period - x0, x1, period - x1);
}

// Buffer seconds between two read spans ({ offset, span }) on a loop of
// `period` s; 0 when they overlap.
export function spanGap(a, b, period) {
    const mod = x => ((x % period) + period) % period;
    const aheadOfB = mod(a.offset - b.offset);
    const aheadOfA = mod(b.offset - a.offset);
    return Math.max(0, Math.min(aheadOfB - b.span, aheadOfA - a.span));
}

// Choose { index, offset } for a new continuous lane `lane` ({ start, rate,
// end }) among `periods` (one per buffer), avoiding only the continuous
// lanes (one-shots place themselves around these, so world offsets never
// depend on work events). Its buffer is a least-used one (an rng draw among
// them). On an unread buffer its offset is a second draw; beside lanes
// already there it packs as tightly as placeOneShot does — the nearest grid
// offset LANE_SEPARATION_SEC + PLACE_SLACK_SEC clear of every head — so the
// lanes of one buffer bunch up and leave its widest free arc to one-shot
// grains (three lanes on the 21.3 s white loop still leave a grain 5 s
// from each). With no clear offset, the clearest.
export function pickLane(rng, periods, lanes, lane) {
    const continuous = lanes.filter(l => !l.oneShot);
    const load = periods.map((_, i) => continuous.filter(l => l.index === i).length);
    const least = Math.min(...load);
    const indices = periods.map((_, i) => i).filter(i => load[i] === least);
    const index = indices[Math.min(indices.length - 1, Math.floor(rng() * indices.length))];
    const period = periods[index];
    const draw = rng();
    const others = continuous.filter(l => l.index === index);
    if (!others.length) return { index, offset: draw * period };
    const need = LANE_SEPARATION_SEC + PLACE_SLACK_SEC;
    const candidate = { ...lane, offset: 0 };
    let fit = null;
    let clearest = null;
    for (let k = 0; k * PLACE_STEP_SEC < period; k++) {
        candidate.offset = k * PLACE_STEP_SEC;
        let clearance = Infinity;
        for (const other of others) clearance = Math.min(clearance, laneMargin(candidate, other, period));
        if (!clearest || clearance > clearest.clearance) clearest = { offset: candidate.offset, clearance };
        if (clearance >= need && !(fit?.clearance <= clearance)) fit = { offset: candidate.offset, clearance };
    }
    return { index, offset: (fit ?? clearest).offset };
}

// Place a one-shot read without drawing. `life` is { start, end, rate }
// (audio s); its span is (end − start)·rate buffer seconds. Every offset on
// a PLACE_STEP_SEC grid of every buffer is scored by its clearance: the
// least of its head's margin to each lane on that buffer (laneMargin) and
// its span's gap to each `avoid` read there ({ index, offset, span },
// spanGap). Of the offsets clear by LANE_SEPARATION_SEC + PLACE_SLACK_SEC,
// the tightest fit wins: packed against what is already there, it leaves
// the widest free arcs (and any unused buffer) whole for the next read.
// With none clear, the clearest offset. → { index, offset }
export function placeOneShot(periods, lanes, life, avoid = []) {
    const need = LANE_SEPARATION_SEC + PLACE_SLACK_SEC;
    const read = { offset: 0, span: (life.end - life.start) * life.rate };
    const candidate = { ...life, offset: 0 };
    let fit = null;
    let clearest = null;
    periods.forEach((period, index) => {
        const others = lanes.filter(l => l.index === index);
        const reads = avoid.filter(r => r.index === index);
        for (let k = 0; k * PLACE_STEP_SEC < period; k++) {
            candidate.offset = read.offset = k * PLACE_STEP_SEC;
            let clearance = Infinity;
            for (const other of others) clearance = Math.min(clearance, laneMargin(candidate, other, period));
            for (const prior of reads) clearance = Math.min(clearance, spanGap(read, prior, period));
            if (!clearest || clearance > clearest.clearance) clearest = { index, offset: read.offset, clearance };
            if (clearance >= need && !(fit?.clearance <= clearance)) fit = { index, offset: read.offset, clearance };
        }
    });
    const { index, offset } = fit ?? clearest;
    return { index, offset };
}

// Unstarted lanes past their reservation hold nothing.
function dropExpired(lanes, at) {
    for (const lane of lanes) {
        if (lane.reservedUntil !== null && at > lane.reservedUntil) lanes.delete(lane);
    }
}

export class NoisePool {
    // `rngFor(key)` → the stream that fills pool buffer `key` ('brown:1').
    constructor(bank, rngFor) {
        this.bank = bank;
        this._rngFor = rngFor;
        this._buffers = new Map();
        this._builds = new Map();
        // Colour → the first chunk of its unfinished build, for one-shots.
        this._cold = new Map();
        this._wanted = new Set();
        this._cancel = null;
        this._lanes = new Map();
        this._destroyed = false;
    }

    // The band and cues use white. Keep the unused brown pool unallocated.
    prebuild(color = 'white') {
        if (this._destroyed) return;
        NOISE_POOL[color].frames.forEach((_, i) => {
            if (!this._buffers.has(`${color}:${i}`)) this._wanted.add(`${color}:${i}`);
        });
        if (!this._cancel) this._buildNext();
    }

    _buildNext() {
        this._cancel = null;
        const [key] = this._wanted;
        if (!key || this._destroyed) return;
        // A chunk is ~1 ms: small enough to keep going on a busy page.
        this._cancel = this.bank.slice(() => {
            if (this._build(key).step()) {
                this._wanted.delete(key);
                this._complete(key);
            }
            this._buildNext();
        }, { deferrals: 0 });
    }

    // The colour's buffers, null for each one still building. Never finishes
    // a build here: that would block the caller's frame for 10 ms or more.
    buffers(color) {
        const spec = NOISE_POOL[color];
        if (!spec) throw new Error(`Unknown noise colour: ${color}`);
        const buffers = spec.frames.map((_, i) => this._buffers.get(`${color}:${i}`) ?? null);
        if (buffers.some(b => !b)) this.prebuild(color);
        return buffers;
    }

    // A cold pool's stand-in for one-shots: the first chunk of the build
    // under way, copied out. At most one chunk of work, which the build
    // keeps. Too short a loop for a continuous lane.
    _coldGrain(color) {
        let grain = this._cold.get(color);
        if (!grain && !this._destroyed) {
            const build = this._build(`${color}:0`);
            const missing = CHUNK_FRAMES - build.i;
            if (missing > 0) this.bank.timed(() => build.step(missing));
            grain = new AudioBuffer({ numberOfChannels: 2, length: CHUNK_FRAMES, sampleRate: build.spec.sampleRate });
            grain.copyToChannel(build.left.subarray(0, CHUNK_FRAMES), 0);
            grain.copyToChannel(build.right.subarray(0, CHUNK_FRAMES), 1);
            this._cold.set(color, grain);
        }
        return grain ?? null;
    }

    // An unstarted, looping continuous source of `color`. Its buffer and
    // start offset are chosen (pickLane) when first needed — reading
    // `startOffset` or calling `start(t)`. One-shot grains take
    // reserveOneShot instead. Null while the pool is still building; an
    // instrument asks again at its next note.
    source(ctx, color, { rng } = {}) {
        if (typeof rng !== 'function') throw new Error('noiseSource needs an rng stream');
        const buffers = this.buffers(color);
        if (buffers.some(b => !b)) return null;
        const lanes = this._lanesOf(color);
        const src = ctx.createBufferSource();
        return this._laneSource(ctx, src, lanes, (at) => {
            dropExpired(lanes, at);
            const life = { start: at, rate: src.playbackRate.value, end: Infinity, oneShot: false };
            const { index, offset } = pickLane(rng, buffers.map(b => b.duration), [...lanes], life);
            src.buffer = buffers[index];
            return { ...life, index, offset, reservedUntil: at + LANE_RESERVE_SEC };
        });
    }

    // A one-shot source of `color` for a read of `seconds` at `rate` that
    // starts at audio time `at` (start it then; it stops by `at + seconds`),
    // placed now by placeOneShot: ≥ 5 s from every live lane's head for its
    // whole read and from each `avoid` read ({ index, offset, span }).
    // `src.read` is its own read, for the caller's next `avoid`. While the
    // pool is still building it reads the stand-in grain instead.
    reserveOneShot(ctx, color, seconds, { rate = 1, at = ctx.currentTime, avoid = [] } = {}) {
        let buffers = this.buffers(color);
        let lanes = this._lanesOf(color);
        const ready = buffers.filter(Boolean);
        if (ready.length < buffers.length) {
            if (ready.length > 0) {
                buffers = ready;
            } else {
                const grain = this._coldGrain(color);
                if (!grain) return null;
                buffers = [grain];
                lanes = this._lanesOf(`${color}:cold`);
            }
        }
        const start = Math.max(ctx.currentTime, at);
        dropExpired(lanes, ctx.currentTime);
        const life = { start, rate, end: start + seconds, oneShot: true };
        const { index, offset } = placeOneShot(buffers.map(b => b.duration), [...lanes], life, avoid);
        const lane = { ...life, index, offset, reservedUntil: start + LANE_RESERVE_SEC };
        lanes.add(lane);
        const src = ctx.createBufferSource();
        src.buffer = buffers[index];
        src.playbackRate.value = rate;
        src.read = { index, offset, span: seconds * rate };
        return this._laneSource(ctx, src, lanes, () => lane);
    }

    residentBytes() {
        let bytes = 0;
        for (const buffer of this._buffers.values()) bytes += bufferBytes(buffer.length, buffer.numberOfChannels);
        return bytes;
    }

    destroy() {
        this._destroyed = true;
        this._cancel?.();
        this._cancel = null;
        this._builds.clear();
        this._buffers.clear();
        this._cold.clear();
        this._wanted.clear();
        this._lanes.clear();
    }

    // Loops `src` on a lane of `lanes`: `allocate(at)` makes the lane the
    // first time it is needed (reading `startOffset`, or `start()`); the
    // lane is held until started, then lives until the source stops.
    _laneSource(ctx, src, lanes, allocate) {
        src.loop = true;
        let lane = null;
        const own = (at) => {
            if (!lane) {
                lane = allocate(at);
                lanes.add(lane);
            }
            return lane;
        };
        Object.defineProperty(src, 'startOffset', { get: () => own(ctx.currentTime).offset });
        const nativeStart = src.start;
        const nativeStop = src.stop;
        src.start = (when = 0, startOffset, duration) => {
            const at = Math.max(ctx.currentTime, Number(when) || 0);
            const started = own(at);
            started.offset = startOffset ?? started.offset;
            started.start = at;
            started.rate = src.playbackRate.value;
            if (duration !== undefined) started.end = Math.min(started.end, at + Number(duration) / Math.max(started.rate, 0.1));
            // Started, it is live however long its reservation was.
            started.reservedUntil = null;
            lanes.add(started);
            src.addEventListener('ended', () => lanes.delete(started), { once: true });
            if (duration === undefined) nativeStart.call(src, when, started.offset);
            else nativeStart.call(src, when, started.offset, duration);
        };
        src.stop = (when = 0) => {
            if (lane) lane.end = Math.min(lane.end, Math.max(ctx.currentTime, Number(when) || 0));
            nativeStop.call(src, when);
        };
        return src;
    }

    _lanesOf(color) {
        let lanes = this._lanes.get(color);
        if (!lanes) {
            lanes = new Set();
            this._lanes.set(color, lanes);
        }
        return lanes;
    }

    _build(key) {
        let build = this._builds.get(key);
        if (!build) {
            const [color, index] = key.split(':');
            build = new NoiseBuild(color, Number(index), this._rngFor(key));
            this._builds.set(key, build);
        }
        return build;
    }

    _complete(key) {
        if (this._buffers.has(key)) return this._buffers.get(key);
        const build = this._build(key);
        const [left, right] = build.finish();
        this._builds.delete(key);
        const buffer = new AudioBuffer({ numberOfChannels: 2, length: left.length, sampleRate: build.spec.sampleRate });
        buffer.copyToChannel(left, 0);
        buffer.copyToChannel(right, 1);
        if (!this.bank.adopt(`noise:${key}`, 'noise', buffer, { pinned: true })) return null;
        this._buffers.set(key, buffer);
        if (NOISE_POOL[build.color].frames.every((_, i) => this._buffers.has(`${build.color}:${i}`))) {
            this._cold.delete(build.color);
        }
        return buffer;
    }
}
