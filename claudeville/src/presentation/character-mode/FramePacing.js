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
// FP-1b: an ambient-only frame renders at 30 fps. Every stepped ambient
// cadence is 12 Hz or slower (docs/motion-budget.md), so each of its steps
// still shows for at least two frames; what would visibly step at 30 fps
// holds the World at 60 (`ambientFrame` below). `AMBIENT_FRAME_PACING` is the
// one switch: false renders every frame at 60 fps, as FP-1a alone did.
//
// FP-1c: a crowd whose frames overrun the 60 fps budget cannot show 60 fps
// anyway, yet a single fast walker kept every tick rendering, with no idle
// time left on the main thread. While the rolling frame work says so
// (`recordWorkMs`), a fast walker alone no longer refuses the 30 fps cadence.
// 30 fps is the floor: nothing here paces slower, and window focus is never
// an input.

export const FRAME_PACING_FPS = 60;
export const FRAME_PACING_INTERVAL_MS = 1000 / FRAME_PACING_FPS;
// Opposite ends of ±1.5 ms timestamp jitter can be 3 ms apart.
export const FRAME_PACING_TOLERANCE_MS = 3.1;
const CLOCK_DRIFT_MS = 0.02; // A nominal 60 Hz panel can report 60.05 Hz.
export const AMBIENT_FRAME_PACING = true;
export const AMBIENT_FRAME_PACING_FPS = 30;
export const AMBIENT_FRAME_PACING_INTERVAL_MS = 1000 / AMBIENT_FRAME_PACING_FPS;
// Pointer input holds 60 fps this long, so hover feedback, a click and the
// first drag frame are never paced.
export const AMBIENT_INPUT_HOLD_MS = 1000;

// FP-1b — a hull on screen moving faster than this (screen px per 60 Hz
// frame, the stroll rung) holds the World at 60 fps, like a fast walker.
export const FAST_VESSEL_PX_PER_FRAME = 0.5625;

// FP-1c — the crowd overrun latches while at least CROWD_PACING_AGENTS bodies
// are in view and the rolling frame work is over CROWD_OVERRUN_ENTER_MS, and
// clears at either exit bound. The gaps keep the cadence from flapping.
export const CROWD_PACING_AGENTS = 24;
const CROWD_PACING_EXIT_AGENTS = 18;
export const CROWD_OVERRUN_ENTER_MS = 14;
export const CROWD_OVERRUN_EXIT_MS = 11;
const WORK_EMA_ALPHA = 0.05; // About the last 20 frames.
// One long task (a terrain bake, a GC pause) must not latch by itself.
const WORK_SAMPLE_CAP_MS = 50;
const WORK_MIN_SAMPLES = 60;

// The pacing state whose crowd overruns (one World renders at a time).
// `ambientFrame` reads it, as its callers judge a frame without the state.
let overrunPacing = null;

export function createFramePacing() {
    return {
        lastRenderMs: null, lastTickMs: null, carryMs: 0, intervalMs: null, ambient: false,
        heldTickMs: null, refreshMs: null, slept: false,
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
    if (pacing.crowdOverrun) overrunPacing = pacing;
    else if (overrunPacing === pacing) overrunPacing = null;
    return pacing.workEmaMs;
}

/**
 * FP-1b: whether a frame may wait for the ambient (30 fps) cadence. All of
 * these must hold: no body on screen walks above the stroll rung
 * (`fastWalker`), no hull on screen sails faster than FAST_VESSEL_PX_PER_FRAME
 * (`fastVessel`), the camera holds (`cameraMoving`: a drag, glide, follow or
 * zoom ease; the idle breath is allowed), no comet or lightning strike is in
 * flight, no C4 moment is playing, and the last pointer input is at least
 * AMBIENT_INPUT_HOLD_MS old (`msSinceInput`; NaN or Infinity = none).
 * FP-1c: while a crowd overruns the 60 fps budget (`crowdOverrun`, by default
 * the live verdict of `recordWorkMs`) a fast walker does not count; every
 * other cause still holds 60.
 */
export function ambientFrame({
    fastWalker = false,
    fastVessel = false,
    cameraMoving = false,
    cometInFlight = false,
    strikeActive = false,
    momentPlaying = false,
    msSinceInput = Infinity,
    crowdOverrun = overrunPacing !== null,
} = {}) {
    return AMBIENT_FRAME_PACING
        && (!fastWalker || crowdOverrun)
        && !fastVessel
        && !cameraMoving
        && !cometInFlight
        && !strikeActive
        && !momentPlaying
        && !(msSinceInput < AMBIENT_INPUT_HOLD_MS);
}

/** Forget the cadence and the rolling work (the loop stopped): the next tick renders at once. */
export function resetFramePacing(pacing) {
    pacing.lastRenderMs = null;
    pacing.lastTickMs = null;
    pacing.carryMs = 0;
    pacing.intervalMs = null;
    pacing.ambient = false;
    pacing.heldTickMs = null;
    pacing.refreshMs = null;
    pacing.slept = false;
    pacing.workMs = 0;
    pacing.workEmaMs = 0;
    pacing.workSamples = 0;
    pacing.crowdOverrun = false;
    if (overrunPacing === pacing) overrunPacing = null;
    return pacing;
}

/**
 * How long the loop may sleep before it arms the next rAF (0: arm it now), so
 * a 240 Hz panel does not wake the page for every refresh it will hold. The
 * sleep ends half a refresh before the next due tick, in whole ms (a timer
 * truncates a fraction and would fire early). Chrome answers a rAF armed from
 * idle at once with the last vsync's time, so that wake is a held tick and the
 * due one follows. An ambient sleep stops at the 60 fps slot first, so a
 * camera flight or an input since the last frame is still seen there. A sleep
 * too short to skip a tick is not taken (a 60 Hz panel at 60 fps never sleeps).
 */
export function frameSleepMs(pacing, nowMs, ambient = false) {
    const { lastRenderMs, refreshMs } = pacing;
    if (lastRenderMs === null || refreshMs === null) return 0;
    const armFromMs = lastRenderMs - pacing.carryMs - refreshMs / 2;
    let sleepMs = armFromMs + FRAME_PACING_INTERVAL_MS - nowMs;
    if (sleepMs <= 0 && ambient) sleepMs = armFromMs + AMBIENT_FRAME_PACING_INTERVAL_MS - nowMs;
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
 * `ambient` (FP-1b, see `ambientFrame`) paces this tick at 30 fps instead;
 * `pacing.ambient` keeps the cadence the last tick was judged on.
 */
export function admitFrame(pacing, tickMs, ambient = false) {
    const lastTick = pacing.lastTickMs;
    const lastRender = pacing.lastRenderMs;
    pacing.lastTickMs = tickMs;
    pacing.ambient = Boolean(ambient && AMBIENT_FRAME_PACING);
    // Two ticks in a row, the first held, measure the panel's refresh.
    if (pacing.heldTickMs !== null) pacing.refreshMs = Math.max(0, tickMs - pacing.heldTickMs);
    pacing.heldTickMs = null;
    if (lastRender === null || !(tickMs >= lastRender)) {
        pacing.lastRenderMs = tickMs;
        pacing.carryMs = 0;
        pacing.intervalMs = null;
        return true;
    }
    const targetMs = pacing.ambient ? AMBIENT_FRAME_PACING_INTERVAL_MS : FRAME_PACING_INTERVAL_MS;
    const elapsed = tickMs - lastRender;
    const owedMs = elapsed + Math.min(pacing.carryMs, targetMs);
    if (owedMs < targetMs - FRAME_PACING_TOLERANCE_MS) {
        pacing.heldTickMs = tickMs;
        pacing.slept = false;
        return false;
    }
    // Rendered straight out of a sleep: no spare tick was left, so the panel
    // may have changed. Measure it again before the next sleep.
    if (pacing.slept) pacing.refreshMs = null;
    pacing.slept = false;
    const carryMs = owedMs - targetMs;
    // After a paced skip, the next vsync may land almost a full period
    // late. Truncating that remainder to half loses frames around 72 Hz.
    // A real stall (no intervening tick) still gets at most half a period.
    const limit = tickMs - lastTick > 1.5 * targetMs ? targetMs / 2 : targetMs;
    const drift = lastTick === lastRender ? CLOCK_DRIFT_MS : 0;
    pacing.carryMs = carryMs < 0 ? Math.min(0, carryMs + drift) : Math.min(limit, carryMs);
    pacing.lastRenderMs = tickMs;
    pacing.intervalMs = Math.max(FRAME_PACING_INTERVAL_MS, tickMs - lastTick);
    return true;
}
