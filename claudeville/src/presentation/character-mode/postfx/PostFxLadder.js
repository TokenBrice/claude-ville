// The ladder intentionally knows nothing about WebGL. Keeping the pacing
// policy here makes it deterministic in unit tests and keeps renderer state
// out of its decisions.
//
// Plan 0.1 / V2: the ladder's authority is display pacing, in both
// directions. It latches the display period from the fastest warm-up frame
// gaps, tests one cheaper level when frames are missed, and climbs back through
// one-level probes. A healthy timer vetoes occasional hitches. Sustained stalls
// can still try a step, which must improve misses or frame time. The timer
// never demotes or promotes on its own: ANGLE-Metal's TIME_ELAPSED is a
// command-buffer wall span that grows with contention and DVFS, not with this
// frame's work.

// Every active level uploads and presents the full-resolution source each
// frame; levels reduce only optional effect work.
export const POST_FX_LEVELS = Object.freeze({
    FULL: 0,
    REDUCED: 1,
    MINIMAL: 2,
    DISABLED: 3,
});

// The latched period snaps to one of these refresh rates.
const DISPLAY_REFRESH_RATES_HZ = Object.freeze([60, 75, 90, 100, 120, 144, 165, 240]);

export const POST_FX_LADDER_REASONS = Object.freeze({
    INITIAL: 'initial',
    LATCHING: 'latching',
    PACED: 'paced',
    PROBE_BACKOFF: 'probe-backoff',
    HOLD_GPU_OVER_BUDGET: 'hold:gpu-over-budget',
    MISSING_TIMER_UNDER_BUDGET: 'missing:timer-under-budget',
    MISSING_COOL_DOWN: 'missing:cool-down',
    MISSING_AT_FLOOR: 'missing:at-floor',
    DEMOTE: 'demote:missed-frames',
    STEP_EVALUATING: 'step-evaluating',
    STEP_KEPT: 'step-kept',
    STEP_REVERTED: 'step-reverted:shed-did-not-help',
    PROBE: 'probe',
    PROBE_KEPT: 'probe-kept',
    PROBE_REVERTED: 'probe-reverted',
    RESUME: 'resume',
    OVERRIDE: 'override',
});

const MAX_PACING_WINDOW = 60;
const MIN_LATCH_GAP_MS = 2;
const MAX_SAMPLE_MS = 250;
const FALLBACK_PERIOD_MS = 1000 / 60;
// A steady 30 fps with a healthy timer can be intentional. Require most
// frames to be slower still before overriding the timer veto.
const SEVERE_GAP_MS = 45;
const SEVERE_SHARE = 0.75;
const MAX_WARMUP_MS = 3000;

const DEFAULT_OPTIONS = Object.freeze({
    // Timer veto budget until a period is latched: half a 60 Hz period (M26).
    budgetMs: 1000 / 60 / 2,
    // Keep pacing active at MINIMAL. A DISABLED override stops hybrid
    // rendering, so the ladder would receive no samples to recover with.
    maxLevel: POST_FX_LEVELS.MINIMAL,
    // Warm-up display intervals whose p5 latches the period.
    latchSamples: 60,
    // Half a second at 60 Hz for decisions and probes. A longer window
    // would take several seconds to react at severely degraded frame rates.
    pacingWindow: 30,
    // An interval above this multiple of the latched period is a missed frame
    // (a missed vsync lands at 2x; jitter stays well under 1.5x).
    missRatio: 1.5,
    demoteMissShare: 0.2,
    probeMissShare: 0.05,
    // Keep a step for a quarter fewer misses or a quarter less frame time.
    stepHelpedRatio: 0.75,
    probeBackoffMs: 8000,
    probeBackoffMaxMs: 64000,
    coolDownMs: 60000,
    coolDownMaxMs: 960000,
    scoreWindowFrames: 15,
    uploadGraceMs: 3000,
});

function clampLevel(value) {
    if (value === null || value === undefined || value === '') return null;
    const level = Number(value);
    if (!Number.isFinite(level)) return null;
    return Math.max(0, Math.min(3, Math.round(level)));
}

function finite(value, fallback = 0) {
    return Number.isFinite(Number(value)) ? Number(value) : fallback;
}

function positive(value, fallback) {
    const number = finite(value, fallback);
    return number > 0 ? number : fallback;
}

function share(value, fallback) {
    return Math.max(0, Math.min(1, finite(value, fallback)));
}

function normalizeOptions(options = {}) {
    const merged = { ...DEFAULT_OPTIONS, ...options };
    const probeBackoffMs = positive(merged.probeBackoffMs, DEFAULT_OPTIONS.probeBackoffMs);
    const coolDownMs = positive(merged.coolDownMs, DEFAULT_OPTIONS.coolDownMs);
    return {
        budgetMs: positive(merged.budgetMs, DEFAULT_OPTIONS.budgetMs),
        maxLevel: clampLevel(merged.maxLevel) ?? DEFAULT_OPTIONS.maxLevel,
        latchSamples: Math.max(1, Math.floor(positive(merged.latchSamples, DEFAULT_OPTIONS.latchSamples))),
        pacingWindow: Math.min(MAX_PACING_WINDOW, Math.max(1, Math.floor(positive(
            merged.pacingWindow,
            DEFAULT_OPTIONS.pacingWindow,
        )))),
        missRatio: Math.max(1, finite(merged.missRatio, DEFAULT_OPTIONS.missRatio)),
        demoteMissShare: share(merged.demoteMissShare, DEFAULT_OPTIONS.demoteMissShare),
        probeMissShare: share(merged.probeMissShare, DEFAULT_OPTIONS.probeMissShare),
        stepHelpedRatio: share(merged.stepHelpedRatio, DEFAULT_OPTIONS.stepHelpedRatio),
        probeBackoffMs,
        probeBackoffMaxMs: Math.max(probeBackoffMs, finite(merged.probeBackoffMaxMs, DEFAULT_OPTIONS.probeBackoffMaxMs)),
        coolDownMs,
        coolDownMaxMs: Math.max(coolDownMs, finite(merged.coolDownMaxMs, DEFAULT_OPTIONS.coolDownMaxMs)),
        scoreWindowFrames: Math.max(1, Math.floor(positive(
            merged.scoreWindowFrames,
            DEFAULT_OPTIONS.scoreWindowFrames,
        ))),
        uploadGraceMs: Math.max(0, finite(merged.uploadGraceMs, DEFAULT_OPTIONS.uploadGraceMs)),
    };
}

/** The refresh rate in `DISPLAY_REFRESH_RATES_HZ` nearest (in ratio) to `hz`. */
export function snapRefreshRateHz(hz) {
    const measured = positive(hz, 60);
    let best = DISPLAY_REFRESH_RATES_HZ[0];
    let bestDistance = Infinity;
    for (const candidate of DISPLAY_REFRESH_RATES_HZ) {
        const distance = Math.abs(Math.log(measured / candidate));
        if (distance < bestDistance) {
            best = candidate;
            bestDistance = distance;
        }
    }
    return best;
}

/**
 * The display period a warm-up latches: p5 of the gaps, snapped to a refresh
 * rate. p5, never the median: a steady 60 fps on a 120 Hz panel must not
 * redefine the period, or the ladder could never see it missing frames.
 */
export function latchDisplayPeriod(gapsMs = []) {
    const gaps = gapsMs.map(Number)
        .filter(gap => Number.isFinite(gap) && gap >= MIN_LATCH_GAP_MS)
        .map(gap => Math.min(MAX_SAMPLE_MS, gap))
        .sort((a, b) => a - b);
    if (!gaps.length) return null;
    const p5 = gaps[Math.floor((gaps.length - 1) * 0.05)];
    const refreshHz = snapRefreshRateHz(1000 / p5);
    return { refreshHz, periodMs: 1000 / refreshHz, p5Ms: p5 };
}

const NO_METRICS = Object.freeze({});
const COMPONENTS = ['uploadMs', 'auxUploadMs', 'setupCpuMs', 'shaderCpuMs', 'gpuMs'];
const MISSED_REASONS = Object.fromEntries([...COMPONENTS, 'frameGapMs', 'total'].map(name => [name, `missed-frames:${name}`]));

function createScoreSlot() {
    return {
        sample: { score: 0, driver: 'none', components: null },
        total: { totalMs: 0 },
        parts: { uploadMs: 0, auxUploadMs: 0, setupCpuMs: 0, shaderCpuMs: 0, gpuMs: 0, frameGapPenaltyMs: 0 },
    };
}

export function assessPostFxTimings(metrics = NO_METRICS) {
    return assessInto(createScoreSlot(), metrics, false, false);
}

function assessInto(slot, metrics, skipGap, ignoreUploads) {
    const sample = slot.sample;
    if (!ignoreUploads && Number.isFinite(Number(metrics.totalMs))
        && !Number.isFinite(Number(metrics.uploadMs))
        && !Number.isFinite(Number(metrics.cpuMs))
        && !Number.isFinite(Number(metrics.shaderCpuMs))) {
        sample.score = slot.total.totalMs = Math.max(0, Number(metrics.totalMs));
        sample.driver = 'total';
        sample.components = slot.total;
        return sample;
    }
    const components = slot.parts;
    components.uploadMs = ignoreUploads ? 0 : Math.max(0, finite(metrics.uploadMs));
    components.auxUploadMs = ignoreUploads ? 0 : Math.max(0, finite(metrics.auxUploadMs));
    components.setupCpuMs = Math.max(0, finite(metrics.setupCpuMs));
    components.shaderCpuMs = Math.max(0, finite(metrics.shaderCpuMs, finite(metrics.cpuMs)));
    components.gpuMs = Math.max(0, finite(metrics.gpuMs));
    components.frameGapPenaltyMs = 0;
    let score = 0;
    let driver = COMPONENTS[0];
    for (let i = 0; i < COMPONENTS.length; i++) {
        const name = COMPONENTS[i];
        score += components[name];
        if (components[name] > components[driver]) driver = name;
    }
    // Without a GPU timer, driver stalls can land outside the instrumented
    // windows: an oversized gap between consecutive renders is the only
    // visible symptom, so fold the excess above ~30 FPS pacing in. With a
    // timer the gap is wall time the GPU did not spend (a main-thread stall,
    // a busy host): counting it would shed bloom and lamp pools at 0.5 ms of
    // GPU work for no gain (plan T1).
    const frameGap = skipGap ? 0 : Math.min(MAX_SAMPLE_MS, finite(metrics.frameGapMs));
    if (frameGap > 35 && !hasTimer(metrics)) {
        components.frameGapPenaltyMs = frameGap - 33;
        if (components.frameGapPenaltyMs > score) driver = 'frameGapMs';
        score = Math.max(score, components.frameGapPenaltyMs);
    }
    sample.score = score;
    sample.driver = driver;
    sample.components = components;
    return sample;
}

function hasTimer({ gpuMs, totalMs }) {
    return (gpuMs != null && Number.isFinite(Number(gpuMs)))
        || (totalMs != null && Number.isFinite(Number(totalMs)));
}

// The cursor advances through reusable assessments. Keep a second array
// ordered by score, inserting after ties to retain the chronological median.
function pushScore(state, metrics, now, scores) {
    const { slots, sorted, median } = scores;
    const window = state.scoreWindow;
    const slot = slots[scores.cursor];
    scores.cursor = (scores.cursor + 1) % slots.length;
    let count = window.length;
    if (count === slots.length) {
        const at = sorted.indexOf(slot.sample);
        for (let i = at + 1; i < count; i++) sorted[i - 1] = sorted[i];
        count--;
        for (let i = 0; i < count; i++) window[i] = window[i + 1];
    }
    const sample = assessInto(slot, metrics, state.skipInterval, false);
    if (now < state.uploadGraceUntilMs && (sample.driver === 'uploadMs' || sample.driver === 'auxUploadMs')) {
        assessInto(slot, metrics, state.skipInterval, true);
    }
    window[count] = sample;
    let at = count;
    while (at > 0 && sorted[at - 1].score > sample.score) {
        sorted[at] = sorted[at - 1];
        at--;
    }
    sorted[at] = sample;
    const middle = Math.floor(window.length / 2);
    const upper = sorted[middle];
    if (window.length % 2) return upper;
    median.score = (sorted[middle - 1].score + upper.score) / 2;
    median.driver = upper.driver;
    median.components = upper.components;
    return median;
}

// The private ring holds only this level's bounded display intervals. Its
// cursor and rolling totals are reset together, so old slots need no clearing.
function pushInterval(state, gap, ring) {
    const slot = state.windowIntervals % ring.length;
    const old = state.pacingCount === ring.length ? ring[slot] : 0;
    const threshold = (state.periodMs ?? FALLBACK_PERIOD_MS) * state.options.missRatio;
    ring[slot] = gap;
    state.pacingCount = Math.min(ring.length, state.pacingCount + 1);
    state.pacingMs += gap - old;
    state.pacingMisses += Number(gap > threshold) - Number(old > threshold);
    state.severeCount += Number(gap >= SEVERE_GAP_MS) - Number(old >= SEVERE_GAP_MS);
    state.windowIntervals += 1;
    if (gap > threshold) state.windowMisses += 1;
}

// A sudden overload can trigger a step before the older, paced frames
// have rolled out. Compare against the run that triggered it when that
// run alone accounts for enough misses to demote.
function stepBaselineMs(state, ring) {
    const threshold = state.periodMs * state.options.missRatio;
    let total = 0;
    let count = 0;
    while (count < state.pacingCount) {
        const gap = ring[(state.windowIntervals - count - 1) % ring.length];
        if (gap <= threshold) break;
        total += gap;
        count++;
    }
    return count && count >= ring.length * state.options.demoteMissShare
        ? total / count : state.pacingMs / state.pacingCount;
}

function clearPacingFields(state) {
    state.pacingMs = 0;
    state.pacingMisses = 0;
    state.severeCount = 0;
    state.pacingCount = 0;
    state.windowIntervals = 0;
    state.windowMisses = 0;
}

function recordInterval(state, interval, ring, now) {
    if (state.skipInterval) {
        state.skipInterval = false;
        return;
    }
    const raw = Number(interval);
    if (!Number.isFinite(raw) || raw <= 0) return;
    const gap = Math.min(MAX_SAMPLE_MS, raw);
    const config = state.options;
    if (state.periodMs === null && gap < MIN_LATCH_GAP_MS) return;
    pushInterval(state, gap, ring);

    // Count stalls even while measuring the display. Slow warm-ups snap to
    // 60 Hz. Refine that estimate only with plausible display intervals.
    if (state.periodMs !== null && !state.provisional) return;
    const smoothLimit = FALLBACK_PERIOD_MS * config.missRatio;
    const cooling = state.holdUntilMs !== null && now < state.holdUntilMs;
    if (gap < MIN_LATCH_GAP_MS || ((state.provisional || cooling) && gap > smoothLimit)) return;
    const gaps = state.latchSamples;
    gaps.push(gap);
    if (gaps.length < config.latchSamples) {
        if (state.provisional || gaps.length < ring.length) return;
        let elapsed = 0;
        for (let i = 0; i < gaps.length; i++) elapsed += gaps[i];
        if (elapsed < MAX_WARMUP_MS) return;
    }
    // The live window already contains validated, capped gaps. Sort it in
    // place on the latch frame, then reuse it for a later relatch.
    for (let i = 1; i < gaps.length; i++) {
        const gapMs = gaps[i];
        let at = i;
        while (at > 0 && gaps[at - 1] > gapMs) {
            gaps[at] = gaps[at - 1];
            at--;
        }
        gaps[at] = gapMs;
    }
    const p5 = gaps[Math.floor((gaps.length - 1) * 0.05)];
    state.refreshHz = snapRefreshRateHz(1000 / p5);
    state.periodMs = 1000 / state.refreshHz;
    state.budgetMs = state.periodMs * 0.5;
    state.provisional = p5 > smoothLimit;
    gaps.length = 0;
    // Reclassify only the current level's intervals against the real period.
    state.pacingMisses = 0;
    for (let i = 0; i < state.pacingCount; i++) {
        if (ring[i] > state.periodMs * config.missRatio) state.pacingMisses++;
    }
}

function initialState(options, level = POST_FX_LEVELS.FULL, skipInterval = false) {
    level = clampLevel(level) ?? POST_FX_LEVELS.FULL;
    return {
        level, override: null, pacedLevel: level, effectiveLevel: level,
        periodMs: null, refreshHz: null, budgetMs: options.budgetMs,
        skipInterval, provisional: false, latchSamples: [],
        pacingMs: 0, pacingMisses: 0, severeCount: 0, pacingCount: 0,
        windowIntervals: 0, windowMisses: 0, missShare: 0, pending: null,
        stepFailures: 0, holdUntilMs: null, probeFailures: 0, nextProbeAtMs: null,
        uploadGraceUntilMs: null, scoreWindow: [], lastSampleAtMs: null,
        lastScore: 0, lastDriver: 'none', timerVeto: 'waived',
        lastDecisionReason: POST_FX_LADDER_REASONS.INITIAL,
        lastDegradationReason: null, lastTransitionReason: null,
        lastTransitionAtMs: null, lastTransitionMetrics: null, transitions: 0, options,
    };
}

function beginEvaluation(state, pending, kind, baselineMs, now) {
    pending.kind = kind;
    pending.fromLevel = state.level;
    pending.baselineShare = state.missShare;
    pending.baselineMs = baselineMs;
    pending.atMs = now;
    state.pending = pending;
}

function transition(state, level, reason, now, median, scores) {
    const metrics = median.driver === 'total' ? scores.totalTransition : scores.transition;
    metrics.score = median.score;
    metrics.driver = median.driver;
    metrics.missShare = state.missShare;
    metrics.periodMs = state.periodMs;
    metrics.budgetMs = state.budgetMs;
    Object.assign(metrics, median.components);
    state.lastTransitionMetrics = metrics;
    state.level = level;
    state.lastDecisionReason = reason;
    state.lastTransitionReason = reason;
    state.lastTransitionAtMs = now;
    state.transitions += 1;
    // Decisions read only intervals rendered at the current level.
    clearPacingFields(state);
}

function backoff(baseMs, maxMs, failures) {
    return Math.min(maxMs, baseMs * 2 ** Math.max(0, failures - 1));
}

function evaluatePending(state, now, median, config, gpuConfirmed, scores) {
    const pending = state.pending;
    const window = config.pacingWindow;
    if (pending.kind === 'probe') {
        const limit = Math.max(config.probeMissShare, pending.baselineShare + config.probeMissShare);
        // A revert is a demotion, so it takes the same veto: probe-window
        // misses with a healthy timer are main-thread hitches (boot decodes,
        // uploads), not the level the probe added, and must not park the
        // village a level down behind an exponential backoff.
        // Miss share can already be 100% at the cheaper level.
        const slower = state.pacingCount === window
            && state.pacingMs / window * config.stepHelpedRatio > pending.baselineMs;
        if ((state.pacingMisses >= limit * window || slower) && gpuConfirmed) {
            // The probe can no longer finish under its limit: revert now.
            state.pending = null;
            state.probeFailures += 1;
            state.nextProbeAtMs = now + backoff(config.probeBackoffMs, config.probeBackoffMaxMs, state.probeFailures);
            transition(state, pending.fromLevel, POST_FX_LADDER_REASONS.PROBE_REVERTED, now, median, scores);
        } else if (state.windowIntervals >= window) {
            state.pending = null;
            state.probeFailures = 0;
            state.nextProbeAtMs = now;
            state.lastDecisionReason = POST_FX_LADDER_REASONS.PROBE_KEPT;
        } else {
            state.lastDecisionReason = POST_FX_LADDER_REASONS.PROBE;
        }
        return;
    }
    if (state.windowIntervals < window) {
        state.lastDecisionReason = POST_FX_LADDER_REASONS.STEP_EVALUATING;
        return;
    }
    state.pending = null;
    const meanMs = state.pacingMs / state.pacingCount;
    if (state.missShare <= pending.baselineShare * config.stepHelpedRatio
        || meanMs <= pending.baselineMs * config.stepHelpedRatio) {
        state.stepFailures = 0;
        state.nextProbeAtMs = now + backoff(config.probeBackoffMs, config.probeBackoffMaxMs, state.probeFailures + 1);
        state.lastDecisionReason = POST_FX_LADDER_REASONS.STEP_KEPT;
        return;
    }
    // Shedding did not reduce the misses: they are not this ladder's to fix.
    state.stepFailures += 1;
    state.holdUntilMs = now + backoff(config.coolDownMs, config.coolDownMaxMs, state.stepFailures);
    transition(state, pending.fromLevel, POST_FX_LADDER_REASONS.STEP_REVERTED, now, median, scores);
    if (state.provisional && meanMs === MAX_SAMPLE_MS) {
        // A full window of capped durations cannot establish a refresh
        // rate. During cool-down wait for a measurable display cadence.
        state.periodMs = null;
        state.refreshHz = null;
        state.provisional = false;
        state.latchSamples.length = 0;
    }
}

function finish(state) {
    state.effectiveLevel = state.override ?? state.level;
    state.pacedLevel = state.pending?.kind === 'probe' ? state.pending.fromLevel : state.level;
    return state;
}

/**
 * Advance the ladder by one frame. `metrics.intervalMs` is the display
 * interval that ended this frame (`null`: this render was outside the display
 * cadence and carries no pacing sample); without it `frameGapMs` stands in.
 * The veto reads the median timing score: `gpuMs` is the renderer's timer p25,
 * and without a timer (Safari, Firefox) the veto is waived, so pacing and the
 * shed-did-not-help guard decide alone. The result is live until the next
 * update. Call getState() for an independent snapshot.
 */
function advancePostFxLadder(next, metrics, nowMs, ring, scores) {
    const config = next.options;
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    next.uploadGraceUntilMs ??= now + config.uploadGraceMs;
    const median = pushScore(next, metrics, now, scores);
    next.lastSampleAtMs = now;
    next.lastScore = median.score;
    next.lastDriver = median.driver;
    recordInterval(next, metrics.intervalMs !== undefined ? metrics.intervalMs : metrics.frameGapMs, ring, now);
    const window = config.pacingWindow;
    // Both renderers increase timer sampling on misses. A single slow boot
    // frame is insufficient evidence until the latch or a full window.
    const windowFull = next.pacingCount >= window;
    next.missShare = next.pacingCount && (next.periodMs !== null || windowFull)
        ? next.pacingMisses / next.pacingCount : 0;
    const vetoWaived = !hasTimer(metrics) || next.severeCount >= window * SEVERE_SHARE;
    const timerOver = median.score > next.budgetMs;
    next.timerVeto = vetoWaived ? 'waived' : timerOver ? 'over-budget' : 'under-budget';

    if (next.override !== null) {
        next.lastDecisionReason = POST_FX_LADDER_REASONS.OVERRIDE;
        return finish(next);
    }
    if (next.periodMs === null) {
        next.lastDecisionReason = POST_FX_LADDER_REASONS.LATCHING;
        return finish(next);
    }
    if (next.pending) {
        evaluatePending(next, now, median, config, vetoWaived || timerOver, scores);
        return finish(next);
    }

    // Misses with a healthy timer are main-thread-bound. Below FULL they must
    // not hold the ladder down either (T1): fall through to the probe, whose
    // revert takes the same veto, so a busy host climbs back to FULL.
    const mainThreadBound = !vetoWaived && !timerOver;
    if (windowFull && next.missShare >= config.demoteMissShare && !(mainThreadBound && next.level > POST_FX_LEVELS.FULL)) {
        if (next.level >= config.maxLevel) {
            next.lastDecisionReason = POST_FX_LADDER_REASONS.MISSING_AT_FLOOR;
        } else if (mainThreadBound) {
            // Shedding GPU work would not help.
            next.lastDecisionReason = POST_FX_LADDER_REASONS.MISSING_TIMER_UNDER_BUDGET;
        } else if (next.holdUntilMs !== null && now < next.holdUntilMs) {
            next.lastDecisionReason = POST_FX_LADDER_REASONS.MISSING_COOL_DOWN;
        } else {
            beginEvaluation(next, scores.pending, 'step', stepBaselineMs(next, ring), now);
            next.lastDegradationReason = MISSED_REASONS[median.driver];
            transition(next, next.level + 1, POST_FX_LADDER_REASONS.DEMOTE, now, median, scores);
        }
        return finish(next);
    }

    if (next.level > POST_FX_LEVELS.FULL) {
        if (next.nextProbeAtMs !== null && now < next.nextProbeAtMs) {
            next.lastDecisionReason = POST_FX_LADDER_REASONS.PROBE_BACKOFF;
        } else if (!windowFull) {
            next.lastDecisionReason = POST_FX_LADDER_REASONS.PACED;
        } else if (next.missShare >= config.probeMissShare && !vetoWaived && timerOver) {
            // Frames already miss and the timer says the GPU is the reason.
            next.lastDecisionReason = POST_FX_LADDER_REASONS.HOLD_GPU_OVER_BUDGET;
        } else {
            beginEvaluation(next, scores.pending, 'probe', next.pacingMs / next.pacingCount, now);
            transition(next, next.level - 1, POST_FX_LADDER_REASONS.PROBE, now, median, scores);
        }
        return finish(next);
    }

    next.lastDecisionReason = POST_FX_LADDER_REASONS.PACED;
    return finish(next);
}

export function createPostFxLadder(options = {}) {
    let state = initialState(normalizeOptions(options));
    const size = state.options.scoreWindowFrames;
    const scores = {
        pending: {}, transition: {}, totalTransition: {},
        cursor: 0, slots: Array.from({ length: size }, createScoreSlot),
        sorted: new Array(size), median: { score: 0, driver: 'none', components: null },
    };
    const ring = new Float64Array(state.options.pacingWindow);

    return {
        update(metrics = NO_METRICS, nowMs = Date.now()) {
            return advancePostFxLadder(state, metrics, nowMs, ring, scores);
        },
        step(metrics = NO_METRICS, nowMs = Date.now()) {
            return this.update(metrics, nowMs);
        },
        /** A disjoint GPU clock invalidates the median, but not display pacing. */
        invalidateTimer() {
            state = { ...state, scoreWindow: [], lastScore: 0, lastDriver: 'none', timerVeto: 'waived' };
        },
        getOverride() { return state.override; },
        getLevel() {
            return state.override ?? state.level;
        },
        getState() {
            return {
                ...state, effectiveLevel: this.getLevel(), options: { ...state.options },
                latchSamples: state.latchSamples.slice(),
                scoreWindow: state.scoreWindow.map(sample => ({ ...sample, components: { ...sample.components } })),
                pending: state.pending && { ...state.pending },
                lastTransitionMetrics: state.lastTransitionMetrics && { ...state.lastTransitionMetrics },
            };
        },
        setOverride(levelOrNull) {
            state = { ...state, override: clampLevel(levelOrNull) };
            return this.getLevel();
        },
        /** The timer veto budget. A latch replaces it with half the period. */
        setBudgetMs(budgetMs) {
            state = { ...state, budgetMs: positive(budgetMs, state.budgetMs) };
            return state.budgetMs;
        },
        /** Forget the latched period (screen or DPR change); the level holds while it re-latches. */
        relatch() {
            state = {
                ...state,
                periodMs: null,
                refreshHz: null,
                provisional: false,
                latchSamples: [],
                pending: null,
                lastDecisionReason: POST_FX_LADDER_REASONS.LATCHING,
            };
            clearPacingFields(state);
            return this.getState();
        },
        /** Drop the pacing window (the page was hidden); a pending probe or step restarts its window. */
        clearPacing() {
            state = { ...state, skipInterval: true, latchSamples: [], missShare: 0 };
            clearPacingFields(state);
            return this.getState();
        },
        /**
         * Return from a suspension (Dashboard) at the last paced level, keeping
         * the latched period and every backoff; the pacing window and the timer
         * scores restart.
         */
        resume() {
            state = {
                ...state,
                level: state.pacedLevel,
                skipInterval: true,
                latchSamples: [],
                missShare: 0,
                pending: null,
                scoreWindow: [],
                uploadGraceUntilMs: null,
                lastDecisionReason: POST_FX_LADDER_REASONS.RESUME,
            };
            clearPacingFields(state);
            return this.getState();
        },
        reset(level = POST_FX_LEVELS.FULL) {
            const skipInterval = state.lastSampleAtMs !== null;
            state = initialState(state.options, level, skipInterval);
            return this.getState();
        },
    };
}

// CPU effects share the active compositor's budget on either rendering path.
export function worldEffectLevel(renderer) {
    return renderer?.gpuWorld?._compositeQualityLevel
        ?? (renderer?.postFx?.isActive?.() === true ? renderer.postFx.ladder.getLevel() : 0);
}

// Independent of display pacing. Samples are timed world submissions, with
// their submission time and cumulative world frame count (readbacks can lag).
// Keep the shortest trailing window meeting both minima, never beyond 15 s.
const DUTY_MIN_SAMPLES = 32;
const DUTY_MIN_MS = 2000;
const DUTY_MAX_MS = 15000;
const DUTY_RECOVER_MS = 20000;
// The projected duty a recovery may reach, and the gain assumed for a lever
// whose own was dropped: just what a duty under the 9% floor can afford.
const DUTY_RECOVER_MAX = 0.135;
const DUTY_UNMEASURED_GAIN = 1.5;
// Below this an unfocused World is pacing itself, so its duty predicts nothing
// about full pace.
const DUTY_PACE_MIN_FPS = 25;
const CLOCK_SHIFT = 1.15;
// Chrome rounds timestamps to 65.5 us: a shorter mean cannot resolve a 15% shift.
const CLOCK_SPAN_MIN_MS = 0.25;
// Roundoff in the sliding sums must preserve the inclusive 1.15 and 0.135 bounds.
const DUTY_EPSILON = 1e-12;

function applicableDutyLever(lever, obs, fps) {
    switch (lever) {
        case 'pace30': return fps > 33;
        case 'zoomScale': return Number.isInteger(obs.zoom) && obs.zoom >= 2
            && (obs.fxDivisor ?? 1) === 1 && obs.fxScaleEligible === true;
        case 'terrainCadence': return obs.terrainCacheAvailable === true;
        case 'effects': return (obs.quality ?? 0) < POST_FX_LEVELS.REDUCED;
        default: return false;
    }
}

function sameDutyTarget(a, b) {
    return a && a.width === b.width && a.height === b.height && a.zoom === b.zoom
        && a.featureMask === b.featureMask && a.quality === b.quality && a.levers === b.levers;
}

function sameDutyLoad(a, b) {
    const near = (from, to) => Math.abs(to - from) <= Math.max(2, Math.ceil(from * 0.1));
    return near(a.records, b.records) && near(a.lights, b.lights);
}

// The present pass costs the same per pixel whatever the scene holds, so its
// ratio is the clock's alone. Null when either side did not time it.
function presentRatio(reference, spans, pixels) {
    const before = reference.spans.present / reference.pixels;
    const after = spans.present / pixels;
    return before > 0 && after > 0 ? after / before : null;
}

// One window's per-dispatch means against the reference (wind and ripple steps
// can skip individual frames, especially after pacing). `scene0` is no evidence
// where only one side served its ground from the cache. A clock drop must show
// in the present pass and in every span long enough to resolve one.
function compareClock(reference, spans, cached) {
    let before = 0;
    let after = 0;
    let slower = spans.present > 0 && reference.spans.present > 0;
    let changed = false;
    for (const name of new Set([...Object.keys(reference.spans), ...Object.keys(spans)])) {
        if (name === 'scene0' && cached !== reference.cached) continue;
        const from = reference.spans[name] ?? 0;
        const to = spans[name] ?? 0;
        if (!(from > 0 && to > 0)) {
            changed ||= Math.max(from, to) >= CLOCK_SPAN_MIN_MS;
            continue;
        }
        if (name !== 'present' && from < CLOCK_SPAN_MIN_MS) continue;
        before += from;
        after += to;
        if (to / from < CLOCK_SHIFT - DUTY_EPSILON) slower = false;
    }
    return { ratio: before > 0 ? after / before : 1, slower, changed };
}

export function createGpuDutyController({
    order = [], reportOnly = false, backend = 'webgpu', timerSupported = true, vendor = '',
    search = '', forcedLevel = null,
} = {}) {
    const params = new URLSearchParams(search);
    const mode = params.get('gpuDuty');
    const active = backend === 'webgpu' && timerSupported && forcedLevel == null
        && !params.has('quality') && params.get('postfx') !== '0' && mode !== '0'
        && (!params.has('sim') || mode === '1');
    reportOnly = reportOnly || vendor === 'apple' || mode === 'report';
    const nativeFx = params.get('fxScale') === 'native';
    const samples = [];
    let state, work, reference, rebase, pending, overSince, underSince, discardUntil, recoveredAt;
    let frameSum, spanSum, spanCount;

    function clearWindow() {
        samples.length = 0;
        frameSum = 0;
        spanSum = {};
        spanCount = {};
        state.sampleCount = 0;
        state.gpuDuty = state.dutyNorm = state.worldSubmittedFps = state.recommendedLever = null;
        overSince = underSince = null;
    }

    function reset(reason = 'initial') {
        state = {
            active, reportOnly, resetReason: reason, clockScale: 1,
            shedLevers: [], measuredGain: {}, recoveryWaitMs: DUTY_RECOVER_MS,
            pace30: false, zoomScale: false, terrainCadence: false, dutyFloor: POST_FX_LEVELS.FULL,
        };
        work = reference = rebase = pending = null;
        discardUntil = recoveredAt = -Infinity;
        clearWindow();
    }

    function accumulate(obs, sign) {
        frameSum += sign * obs.frameMs;
        for (const [name, ms] of Object.entries(obs.spans ?? {})) {
            if (!Number.isFinite(ms) || ms < 0) continue;
            spanSum[name] = (spanSum[name] ?? 0) + sign * ms;
            spanCount[name] = (spanCount[name] ?? 0) + sign;
        }
    }

    const frameMsNorm = () => frameSum / samples.length / state.clockScale;

    function step(lever, shed, now) {
        if (shed) {
            if (now - recoveredAt <= 30000) state.recoveryWaitMs = Math.min(320000, state.recoveryWaitMs * 2);
            recoveredAt = -Infinity;
            delete state.measuredGain[lever];
            // `effects` itself drops records and lights: its load is the first
            // one seen after the step.
            pending = { lever, frameMs: frameMsNorm(), fps: state.worldSubmittedFps, load: lever === 'effects' ? null : work };
            state.shedLevers.push(lever);
        } else {
            recoveredAt = now;
            state.shedLevers.pop();
            if (pending?.lever === lever) pending = null;
        }
        if (lever === 'effects') state.dutyFloor = shed ? POST_FX_LEVELS.REDUCED : POST_FX_LEVELS.FULL;
        else state[lever] = shed;
        discardUntil = now + 1000;
        clearWindow();
    }

    // The cache is gone, so the lever saves nothing. Left on the stack it would
    // hold back every lever shed before it.
    function dropTerrainCadence() {
        state.shedLevers = state.shedLevers.filter(name => name !== 'terrainCadence');
        state.terrainCadence = false;
        delete state.measuredGain.terrainCadence;
        if (pending?.lever === 'terrainCadence') pending = null;
        clearWindow();
    }

    // A new reference never inherits the old scale unchecked: the present pass
    // says what the clock did across the change. The same target may confirm
    // any scale; another one may only lower the scale carried into it, since
    // its fixed cost per pixel differs.
    function updateClock(means, key, firstMs) {
        const pixels = key.width * key.height;
        const next = scale => ({ spans: means, pixels, cached: state.terrainCadence, scale });
        if (!reference) {
            reference = next(1);
            state.clockScale = 1;
            return;
        }
        const present = presentRatio(reference, means, pixels);
        if (rebase) {
            const scale = present === null ? 1 : reference.scale * present;
            state.clockScale = scale < CLOCK_SHIFT - DUTY_EPSILON ? 1 : Math.min(scale, rebase.maxScale);
            // The window still mixes in samples of the old work.
            if (firstMs < rebase.sinceMs) return;
            reference = next(state.clockScale);
            rebase = null;
            return;
        }
        const { ratio, slower, changed } = compareClock(reference, means, state.terrainCadence);
        if (ratio < 1 || changed) {
            reference = next(Math.max(1, Math.min(state.clockScale, reference.scale * (present ?? Math.min(1, ratio)))));
            state.clockScale = reference.scale;
        } else state.clockScale = slower ? reference.scale * ratio : reference.scale;
    }

    function sample(obs) {
        const { nowMs: now, frameMs } = obs;
        if (!active || !Number.isFinite(now) || !Number.isFinite(frameMs) || frameMs < 0
            || now < discardUntil || now <= samples.at(-1)?.nowMs) return;
        if (state.terrainCadence && obs.terrainCacheAvailable === false) dropTerrainCadence();
        const key = {
            width: obs.width, height: obs.height, zoom: obs.zoom, featureMask: obs.featureMask,
            quality: obs.quality, records: obs.records ?? 0, lights: obs.lights ?? 0,
            // Pacing changes clock residency without changing per-frame work, and
            // the cached ground changes one span, which `compareClock` leaves out.
            levers: state.shedLevers.filter(name => name !== 'pace30' && name !== 'terrainCadence').join(','),
        };
        if (!sameDutyTarget(work, key)) {
            work = key;
            rebase = { sinceMs: now, maxScale: state.clockScale };
            clearWindow();
        } else if (!sameDutyLoad(work, key)) {
            // The duty is still the duty: only what the clock compares restarts.
            work = key;
            rebase = { sinceMs: now, maxScale: rebase?.maxScale ?? Infinity };
        }
        // A gain measured across two loads would credit the lever with the change.
        if (pending && pending.lever !== 'pace30') {
            pending.load ??= key;
            if (!sameDutyLoad(pending.load, key)) pending = null;
        }
        samples.push(obs);
        accumulate(obs, 1);
        while (now - samples[0].nowMs > DUTY_MAX_MS
            || (samples.length > DUTY_MIN_SAMPLES && now - samples[1].nowMs >= DUTY_MIN_MS)) {
            accumulate(samples.shift(), -1);
        }
        state.sampleCount = samples.length;
        const first = samples[0];
        const elapsed = now - first.nowMs;
        const fps = obs.submittedFps ?? (obs.worldFrames - first.worldFrames) * 1000 / elapsed;
        if (samples.length < DUTY_MIN_SAMPLES || elapsed < DUTY_MIN_MS || !Number.isFinite(fps) || fps < 0) {
            state.gpuDuty = state.dutyNorm = state.worldSubmittedFps = state.recommendedLever = null;
            overSince = underSince = null;
            return;
        }
        const means = {};
        for (const name in spanCount) if (spanCount[name]) means[name] = spanSum[name] / spanCount[name];
        updateClock(means, key, first.nowMs);
        state.worldSubmittedFps = fps;
        state.gpuDuty = frameSum / samples.length * fps / 1000;
        state.dutyNorm = state.gpuDuty / state.clockScale;
        if (pending) {
            // Pacing saves submissions, the other levers GPU time per frame. The
            // World also paces itself, so neither may be credited with the other.
            const gain = pending.lever === 'pace30' ? pending.fps / fps : pending.frameMs / frameMsNorm();
            if (Number.isFinite(gain)) {
                state.measuredGain[pending.lever] = gain;
                pending = null;
            }
        }
        overSince = state.dutyNorm > 0.15 + DUTY_EPSILON ? overSince ?? now : null;
        underSince = state.dutyNorm < 0.09 - DUTY_EPSILON ? underSince ?? now : null;
        const next = overSince === null ? null : order.find(lever => !state.shedLevers.includes(lever)
            && applicableDutyLever(lever, obs, fps)
            && !(lever === 'zoomScale' && nativeFx));
        state.recommendedLever = next ?? null;
        if (reportOnly) return;
        const last = state.shedLevers.at(-1);
        if (next && now - overSince >= 6000) step(next, true, now);
        else if (last && underSince !== null && now - underSince >= state.recoveryWaitMs
            && canRecover(last, fps)) step(last, false, now);
    }

    function canRecover(lever, fps) {
        let gain = state.measuredGain[lever] ?? DUTY_UNMEASURED_GAIN;
        if (lever === 'pace30') {
            if (fps < DUTY_PACE_MIN_FPS) return false;
            gain = Math.max(gain, 60 / fps);
        }
        return state.dutyNorm * gain <= DUTY_RECOVER_MAX + DUTY_EPSILON;
    }

    reset();
    return {
        sample, reset,
        getState: () => ({ ...state, shedLevers: [...state.shedLevers], measuredGain: { ...state.measuredGain } }),
    };
}
