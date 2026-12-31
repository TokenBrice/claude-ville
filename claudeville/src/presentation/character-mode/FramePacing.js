// FP-1a: the World never renders faster than 60 fps, on every backend.
// Motion is authored at 60 Hz (docs/motion-budget.md), so faster frames only
// repeat pixels: a 240 Hz panel rendered every rAF tick, four times the frames
// for the same picture.
//
// A tick renders once the time since the last rendered tick reaches the
// pacing interval, less a small tolerance so a 60 Hz display's slightly early
// ticks never drop. Keep both early and late phase across consecutive
// renders. A faster display can render several ticks in a row before the
// next skip (e.g. eight of nine at 67.5 Hz).
//
// Ambient frames target 30 fps while focused and 20 fps while unfocused.
// Interaction always takes the 60 fps lane. Crowd pressure
// is measured per renderer for diagnostics only.

const FRAME_PACING_FPS = 60;
export const FRAME_PACING_INTERVAL_MS = 1000 / FRAME_PACING_FPS;
// Opposite ends of ±1.5 ms timestamp jitter can be 3 ms apart.
const FRAME_PACING_TOLERANCE_MS = 3.1;
const REFRESH_MAX_AGE_MS = 8000;
const UNFOCUSED_FPS = 20;
// The longest step one World update simulates: a whole frame at 20 fps.
export const MAX_SIMULATION_MS = 50;
// The same step in the 16 ms units that per-frame timers and particles use.
export const MAX_FRAME_SCALE = MAX_SIMULATION_MS / 16;
const CLOCK_DRIFT_MS = 0.02; // A nominal 60 Hz panel can report 60.05 Hz.
export const AMBIENT_FRAME_PACING = true;
export const AMBIENT_FRAME_PACING_FPS = 30;
export const AMBIENT_FRAME_PACING_INTERVAL_MS = 1000 / AMBIENT_FRAME_PACING_FPS;
// Pointer input holds 60 fps this long, so hover feedback, a click and the
// first drag frame are never paced.
export const AMBIENT_INPUT_HOLD_MS = 1000;

// FP-1b — a hull on screen moving faster than this (screen px per 60 Hz
// frame, the stroll rung) holds the World at 60 fps, like an urgent run.
export const FAST_VESSEL_PX_PER_FRAME = 0.5625;

// FP-1c — the crowd overrun latches while at least CROWD_PACING_AGENTS bodies
// are in view and the rolling frame work is over CROWD_OVERRUN_ENTER_MS, and
// clears at either exit bound. The gaps stabilize the diagnostic.
const CROWD_PACING_AGENTS = 24;
const CROWD_PACING_EXIT_AGENTS = 18;
const CROWD_OVERRUN_ENTER_MS = 14;
const CROWD_OVERRUN_EXIT_MS = 11;
const WORK_EMA_ALPHA = 0.05; // About the last 20 frames.
// One long task (a terrain bake, a GC pause) must not latch by itself.
const WORK_SAMPLE_CAP_MS = 50;
const WORK_MIN_SAMPLES = 60;

function targetFps(ambient, unfocused) {
    if (!AMBIENT_FRAME_PACING || !ambient) return FRAME_PACING_FPS;
    return unfocused ? UNFOCUSED_FPS : AMBIENT_FRAME_PACING_FPS;
}

export function createFramePacing() {
    return {
        lastRenderMs: null, lastTickMs: null, carryMs: 0, intervalMs: null, ambient: false,
        targetFps: FRAME_PACING_FPS, lastRenderFps: FRAME_PACING_FPS, simulationCarryMs: 0,
        heldTickMs: null, refreshMs: null, refreshAtMs: null, slept: false,
        workMs: 0, workEmaMs: 0, workSamples: 0, crowdOverrun: false,
    };
}

/**
 * FP-1c: note one frame's main-thread work (update plus render, ms) and how
 * many bodies it had in view. Keeps `pacing.workMs` (the last sample),
 * `pacing.workEmaMs` (the rolling mean, each sample capped at
 * WORK_SAMPLE_CAP_MS) and `pacing.crowdOverrun`; returns the rolling mean.
 */
export function recordWorkMs(pacing, workMs, visibleAgents = 0) {
    if (!pacing) return 0;
    if (!(workMs >= 0 && workMs < Infinity)) return pacing.workEmaMs;
    const sample = Math.min(WORK_SAMPLE_CAP_MS, workMs);
    pacing.workMs = workMs;
    pacing.workEmaMs = pacing.workSamples
        ? pacing.workEmaMs + (sample - pacing.workEmaMs) * WORK_EMA_ALPHA
        : sample;
    pacing.workSamples++;
    pacing.crowdOverrun = pacing.crowdOverrun
        ? visibleAgents >= CROWD_PACING_EXIT_AGENTS && pacing.workEmaMs > CROWD_OVERRUN_EXIT_MS
        : visibleAgents >= CROWD_PACING_AGENTS
            && pacing.workSamples >= WORK_MIN_SAMPLES
            && pacing.workEmaMs > CROWD_OVERRUN_ENTER_MS;
    return pacing.workEmaMs;
}

/** Duty pacing can defer urgent travel. Live cues and interaction always wake. */
export function ambientFrame({
    dutyPaced = false,
    fastWalker = false,
    fastVessel = false,
    cameraMoving = false,
    cometInFlight = false,
    strikeActive = false,
    momentPlaying = false,
    msSinceInput = Infinity,
} = {}) {
    return AMBIENT_FRAME_PACING
        && (dutyPaced || (!fastWalker && !fastVessel))
        && !cameraMoving
        && !cometInFlight
        && !strikeActive
        && !momentPlaying
        && !(msSinceInput < AMBIENT_INPUT_HOLD_MS);
}

// At 20 fps a perfectly ordinary late vsync can exceed the simulation cap.
// Repay at most one 60 Hz step (and its timestamp jitter: a 30 Hz panel's
// two-tick gap can read 66.7 ms) on shorter frames, never a stall.
const MAX_SIMULATION_CARRY_MS = FRAME_PACING_INTERVAL_MS + FRAME_PACING_TOLERANCE_MS;
export function simulationStepMs(pacing, gapMs) {
    const gap = gapMs > 0 ? gapMs : 0;
    const carry = pacing.targetFps === UNFOCUSED_FPS && gapMs >= 0
        && gap <= MAX_SIMULATION_MS + MAX_SIMULATION_CARRY_MS;
    const elapsed = gap + (carry ? pacing.simulationCarryMs : 0);
    const step = Math.min(MAX_SIMULATION_MS, elapsed);
    pacing.simulationCarryMs = carry ? Math.min(MAX_SIMULATION_CARRY_MS, elapsed - step) : 0;
    return step;
}

// The phase owed to the next frame. Time left over from a slower cadence is
// not lateness at a faster one: spending it there would render two frames one
// vsync apart, so a speedup keeps only the early (negative) part.
function carriedMs(pacing, fps, carryMs = pacing.carryMs) {
    return fps > pacing.lastRenderFps ? Math.min(0, carryMs) : carryMs;
}

/** A display change invalidates the refresh estimate without disturbing frame phase or work history. */
export function invalidateRefresh(pacing) {
    if (!pacing) return;
    pacing.refreshMs = null;
    pacing.refreshAtMs = null;
    pacing.heldTickMs = null;
    pacing.slept = false;
}

/** Forget the cadence and the rolling work when the loop stops. */
export function resetFramePacing(pacing) {
    return Object.assign(pacing, createFramePacing());
}

/**
 * How long the loop may sleep before it arms the next rAF (0: arm it now), so
 * a 240 Hz panel does not wake the page for every refresh it will hold. The
 * sleep ends half a refresh before the next due tick, in whole ms (a timer
 * truncates a fraction and would fire early). Chrome answers a rAF armed from
 * idle at once with the last vsync's time, so that wake is a held tick and the
 * due one follows. Recheck focus and interaction at each intervening 60 fps
 * slot before sleeping on to the 30 or 20 fps deadline. A sleep
 * too short to skip a tick is not taken (a 60 Hz panel at 60 fps never sleeps).
 */
export function frameSleepMs(pacing, nowMs, ambient = false, unfocused = false) {
    const { lastRenderMs, refreshMs, refreshAtMs } = pacing;
    if (lastRenderMs === null || refreshMs === null) return 0;
    if (nowMs - refreshAtMs > REFRESH_MAX_AGE_MS) {
        invalidateRefresh(pacing);
        return 0;
    }
    const fps = targetFps(ambient, unfocused);
    const armFromMs = lastRenderMs - carriedMs(pacing, fps) - refreshMs / 2;
    let sleepMs = armFromMs + FRAME_PACING_INTERVAL_MS - nowMs;
    if (sleepMs <= 0 && fps < FRAME_PACING_FPS) sleepMs = armFromMs + AMBIENT_FRAME_PACING_INTERVAL_MS - nowMs;
    if (sleepMs <= 0 && fps === UNFOCUSED_FPS) sleepMs = armFromMs + 1000 / UNFOCUSED_FPS - nowMs;
    if (!(sleepMs > refreshMs / 2)) return 0;
    sleepMs = Math.ceil(sleepMs);
    // The planned wake stands in for the ticks slept through: a paced sleep
    // is not a missed frame, a timer that fires late still is.
    pacing.lastTickMs = nowMs + sleepMs;
    pacing.heldTickMs = null;
    pacing.slept = true;
    return sleepMs;
}

/**
 * Admit or skip one rAF tick (`tickMs`, its timestamp). A skipped tick only
 * moves the tick clock; the loop re-arms rAF without updating anything. An
 * admitted tick sets `pacing.intervalMs` to its paced display interval: the
 * gap since the previous tick, rendered or skipped, never under the 60 fps
 * interval, so a frame the cap held is never read as a missed one. It is
 * null for the first tick after a reset (or a clock that ran backwards).
 * `ambient` and `targetFps` describe the cadence used to judge this tick.
 */
export function admitFrame(pacing, tickMs, ambient = false, unfocused = false) {
    const lastTick = pacing.lastTickMs;
    const lastRender = pacing.lastRenderMs;
    pacing.lastTickMs = tickMs;
    pacing.ambient = Boolean(ambient && AMBIENT_FRAME_PACING);
    const fps = targetFps(ambient, unfocused);
    if (fps !== pacing.targetFps) pacing.simulationCarryMs = 0;
    pacing.targetFps = fps;
    // Compare real vsyncs only. Even after a display change, the first rAF
    // can precede the planned wake stored in lastTick.
    const previousVsync = pacing.heldTickMs ?? lastRender;
    if (lastRender === null || !(tickMs >= previousVsync)) {
        invalidateRefresh(pacing);
        pacing.lastRenderMs = tickMs;
        pacing.lastRenderFps = fps;
        pacing.carryMs = 0;
        pacing.simulationCarryMs = 0;
        pacing.intervalMs = null;
        return true;
    }
    if (pacing.slept) {
        if (tickMs - lastTick > 1.5 * FRAME_PACING_INTERVAL_MS) invalidateRefresh(pacing);
    } else if (pacing.heldTickMs !== null) {
        const delta = tickMs - pacing.heldTickMs;
        if (delta > 0 && delta <= 50) {
            pacing.refreshMs = delta;
            pacing.refreshAtMs = tickMs;
        }
    }
    pacing.heldTickMs = null;
    pacing.slept = false;
    const targetMs = 1000 / fps;
    const elapsed = tickMs - lastRender;
    const owedMs = elapsed + Math.min(carriedMs(pacing, fps), targetMs);
    if (owedMs < targetMs - FRAME_PACING_TOLERANCE_MS) {
        pacing.heldTickMs = tickMs;
        return false;
    }
    const carryMs = carriedMs(pacing, fps, owedMs - targetMs);
    // After a paced skip, the next vsync may land almost a full period
    // late. Truncating that remainder to half loses frames around 72 Hz.
    // A real stall (no intervening tick) still gets at most half a period.
    const limit = tickMs - lastTick > 1.5 * targetMs ? targetMs / 2 : targetMs;
    const drift = lastTick === lastRender ? CLOCK_DRIFT_MS : 0;
    pacing.carryMs = carryMs < 0 ? Math.min(0, carryMs + drift) : Math.min(limit, carryMs);
    pacing.lastRenderMs = tickMs;
    pacing.lastRenderFps = fps;
    pacing.intervalMs = Math.max(FRAME_PACING_INTERVAL_MS, tickMs - lastTick);
    return true;
}
