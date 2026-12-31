import test from 'node:test';
import assert from 'node:assert/strict';
import {
    AMBIENT_FRAME_PACING,
    AMBIENT_FRAME_PACING_FPS,
    AMBIENT_INPUT_HOLD_MS,
    FRAME_PACING_INTERVAL_MS,
    MAX_FRAME_SCALE,
    admitFrame,
    ambientFrame,
    createFramePacing,
    frameSleepMs,
    invalidateRefresh,
    recordWorkMs,
    resetFramePacing,
    simulationStepMs,
} from '../../claudeville/src/presentation/character-mode/FramePacing.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { ParticleSystem } from '../../claudeville/src/presentation/character-mode/ParticleSystem.js';
import { createPostFxLadder, POST_FX_LEVELS } from '../../claudeville/src/presentation/character-mode/postfx/PostFxLadder.js';

// A seeded stream of rAF tick timestamps on a `hz` panel, with per-tick
// jitter of up to `jitterMs` either side of the vsync.
function ticks(hz, seconds, { jitterMs = 0, seed = 7 } = {}) {
    let state = seed;
    const random = () => ((state = (state * 16807) % 2147483647) / 2147483647);
    const out = [];
    for (let index = 0; index * (1000 / hz) < seconds * 1000; index++) {
        out.push(index * (1000 / hz) + (random() * 2 - 1) * jitterMs);
    }
    return out;
}

function run(stream) {
    const pacing = createFramePacing();
    const intervals = [];
    let rendered = 0;
    for (const tick of stream) {
        if (!admitFrame(pacing, tick)) continue;
        rendered++;
        if (pacing.intervalMs !== null) intervals.push(pacing.intervalMs);
    }
    return { rendered, intervals, ticks: stream.length };
}

test('the first tick renders at once and reports no interval', () => {
    const pacing = createFramePacing();
    assert.equal(admitFrame(pacing, 1000), true);
    assert.equal(pacing.intervalMs, null);
});

test('a 240 Hz panel renders every fourth tick at exactly 60 fps, each paced at the 60 Hz period', () => {
    const { rendered, intervals } = run(ticks(240, 10));
    assert.equal(rendered, 600);
    for (const interval of intervals) assert.ok(Math.abs(interval - FRAME_PACING_INTERVAL_MS) < 1e-6, String(interval));
});

test('a 60 Hz display never drops a frame, with vsync jitter or a slightly fast clock', () => {
    for (const [hz, jitterMs, seconds] of [[60, 1.5, 60], [59.94, 0.5, 600], [60.05, 0.5, 600], [30, 1, 60]]) {
        const { rendered, ticks: total } = run(ticks(hz, seconds, { jitterMs }));
        assert.equal(rendered, total, `${hz} Hz ±${jitterMs} ms dropped ${total - rendered} of ${total} ticks`);
    }
});

test('paced skips keep their phase at integer refresh rates up to 360 Hz', () => {
    for (const [target, simulate] of [[60, run], [30, runAmbient]]) {
        for (let hz = target; hz <= 360; hz++) {
            for (const jitterMs of [0, 0.3]) {
                const { rendered } = simulate(ticks(hz, 10, { jitterMs }));
                assert.ok(Math.abs(rendered - target * 10) <= 2,
                    `${hz} Hz ±${jitterMs} ms rendered ${rendered / 10} fps at ${target} fps target`);
            }
        }
    }
});

test('a skipped tick changes nothing but the tick clock', () => {
    const pacing = createFramePacing();
    admitFrame(pacing, 0);
    const before = { ...pacing };
    assert.equal(admitFrame(pacing, 4.2), false);
    assert.deepEqual({ ...pacing, lastTickMs: before.lastTickMs, heldTickMs: before.heldTickMs }, before);
    assert.equal(pacing.lastTickMs, 4.2);
});

test('a late frame reports its real interval, then the cadence catches up within the cap', () => {
    const pacing = createFramePacing();
    admitFrame(pacing, 0);
    // The main thread held the next rAF until the eighth 240 Hz vsync.
    assert.equal(admitFrame(pacing, 33.33), true);
    assert.ok(pacing.intervalMs > FRAME_PACING_INTERVAL_MS * 1.5, 'a real overrun still reads as a miss');
    assert.equal(admitFrame(pacing, 37.5), false);
    assert.equal(admitFrame(pacing, 41.67), true, 'the carried lateness admits the next frame early');
    assert.equal(pacing.intervalMs, FRAME_PACING_INTERVAL_MS);
    assert.equal(admitFrame(pacing, 45.83), false);
    assert.equal(admitFrame(pacing, 54.17), false);
    assert.equal(admitFrame(pacing, 58.33), true, 'then the 60 fps cadence resumes');
});

test('a reset or a clock that ran backwards renders the next tick at once', () => {
    const pacing = createFramePacing();
    admitFrame(pacing, 100);
    resetFramePacing(pacing);
    assert.equal(admitFrame(pacing, 101), true);
    assert.equal(pacing.intervalMs, null);
    assert.equal(admitFrame(pacing, 50), true);
    assert.equal(pacing.intervalMs, null);
});

// FP-5: lane 04's replay. On a 240 Hz panel whose 7 ms frames miss its
// 4.17 ms period, the uncapped loop latched 240 Hz, a 2.08 ms veto budget,
// and flapped FULL <-> REDUCED. Paced intervals latch the 60 Hz period.
function replayLadder({ paced, minutes = 10 }) {
    const vsync = 1000 / 240;
    const ladder = createPostFxLadder({ maxLevel: POST_FX_LEVELS.MINIMAL });
    const pacing = createFramePacing();
    let state = 7;
    const random = () => ((state = (state * 16807) % 2147483647) / 2147483647);
    let t = 0;
    let lastTick = 0;
    let frames = 0;
    let busyUntil = 0;
    let changes = 0;
    let level = ladder.getLevel();
    while (t < minutes * 60000) {
        t += vsync;
        if (t < busyUntil) continue;
        let intervalMs = t - lastTick;
        lastTick = t;
        if (paced) {
            if (!admitFrame(pacing, t)) continue;
            intervalMs = pacing.intervalMs;
        }
        frames++;
        // Boot frames are light enough for every vsync; then 6-8 ms of work.
        busyUntil = t + (frames < 90 ? 1 : 7 * (0.85 + 0.3 * random()));
        if (intervalMs === null) continue;
        ladder.update({ uploadMs: 0.5 * (0.6 + 0.8 * random()), gpuMs: 1.8, frameGapMs: intervalMs, intervalMs }, t);
        if (ladder.getLevel() !== level) {
            changes++;
            level = ladder.getLevel();
        }
    }
    return { changes, state: ladder.getState(), level };
}

test('paced intervals latch the 60 Hz period and stop the 240 Hz FULL/REDUCED flapping', () => {
    const uncapped = replayLadder({ paced: false });
    assert.equal(uncapped.state.refreshHz, 240, 'the replay reproduces the uncapped latch');
    assert.ok(uncapped.changes >= 4, `the uncapped replay should flap (changed ${uncapped.changes} times)`);

    const paced = replayLadder({ paced: true });
    assert.equal(paced.state.refreshHz, 60);
    assert.ok(Math.abs(paced.state.budgetMs - FRAME_PACING_INTERVAL_MS / 2) < 1e-6);
    assert.equal(paced.level, POST_FX_LEVELS.FULL);
    assert.ok(paced.changes <= 2, `the boot climb to FULL is the only change (changed ${paced.changes} times)`);
});

// FP-1b: ambient-only frames at 30 fps.
function runAmbient(stream, ambientAt = () => true) {
    const pacing = createFramePacing();
    const intervals = [];
    let rendered = 0;
    for (const tick of stream) {
        if (!admitFrame(pacing, tick, ambientAt(tick))) continue;
        rendered++;
        if (pacing.intervalMs !== null) intervals.push(pacing.intervalMs);
    }
    return { rendered, intervals };
}

test('the ambient switch is on for the review build and ambient frames pace at 30 fps', () => {
    assert.equal(AMBIENT_FRAME_PACING, true);
    assert.equal(AMBIENT_FRAME_PACING_FPS, 30);
    for (const hz of [60, 75, 90, 120, 144, 165, 240]) {
        const { rendered } = runAmbient(ticks(hz, 10, { jitterMs: hz === 60 ? 1.5 : 0 }));
        assert.ok(rendered <= 10 * 31 && rendered >= 10 * 29, `${hz} Hz renders ${rendered / 10} ambient fps`);
    }
});

test('the ladder still hears the 60 Hz display interval at the ambient cadence', () => {
    const { intervals } = runAmbient(ticks(60, 5));
    assert.ok(intervals.length > 100);
    for (const interval of intervals) assert.ok(Math.abs(interval - FRAME_PACING_INTERVAL_MS) < 1e-6);
});

test('a frame that stops being ambient renders at the next 60 fps tick', () => {
    const pacing = createFramePacing();
    const renderedAt = [];
    for (const tick of ticks(240, 2)) {
        if (admitFrame(pacing, tick, tick < 1000)) renderedAt.push(tick);
    }
    const before = renderedAt.filter(tick => tick < 1000);
    const after = renderedAt.filter(tick => tick >= 1000);
    assert.ok(before.length <= 31, `the ambient second rendered ${before.length}`);
    assert.ok(after.length >= 59 && after.length <= 61, `the 60 fps second rendered ${after.length}`);
    assert.ok(after[0] - 1000 <= FRAME_PACING_INTERVAL_MS, 'no 30 fps hold carries past the switch');
    assert.equal(pacing.ambient, false);
});

test('ambientFrame holds 60 fps for every listed cause and for pointer input inside a second', () => {
    assert.equal(ambientFrame({}), true);
    for (const cause of ['fastWalker', 'fastVessel', 'cameraMoving', 'cometInFlight', 'strikeActive', 'momentPlaying']) {
        assert.equal(ambientFrame({ [cause]: true }), false, cause);
    }
    assert.equal(ambientFrame({ msSinceInput: AMBIENT_INPUT_HOLD_MS - 1 }), false);
    assert.equal(ambientFrame({ msSinceInput: AMBIENT_INPUT_HOLD_MS }), true);
    assert.equal(ambientFrame({ msSinceInput: NaN }), true, 'no input yet');
});

test('a reset forgets the ambient cadence', () => {
    const pacing = createFramePacing();
    admitFrame(pacing, 0, true);
    assert.equal(pacing.ambient, true);
    resetFramePacing(pacing);
    assert.equal(pacing.ambient, false);
});

// The loop on a `hz` panel. A rAF armed from idle answers at once with the
// last vsync's time (`missed`, Chrome) or waits for the next vsync; a sleep
// ends up to `lateMs` late, and an admitted frame works for `busyMs`.
function sleepLoop(hz, seconds, { sleeps = true, missed = true, ambientAt = () => false, unfocused = false, lateMs = 1, busyMs = 5 } = {}) {
    const vsync = 1000 / hz;
    const pacing = createFramePacing();
    const renderedAt = [];
    const intervals = [];
    let state = 7;
    const random = () => ((state = (state * 16807) % 2147483647) / 2147483647);
    let ticks = 0;
    let now = 0;
    let idle = false;
    while (now < seconds * 1000) {
        const sleepMs = sleeps ? frameSleepMs(pacing, now, ambientAt(now), unfocused) : 0;
        if (sleepMs > 0) {
            now += sleepMs + random() * lateMs;
            idle = true;
            continue;
        }
        const last = Math.floor(now / vsync + 1e-6) * vsync;
        const tick = idle && missed ? last : last + vsync;
        idle = false;
        ticks++;
        now = Math.max(now, tick) + 0.05;
        if (!admitFrame(pacing, tick, ambientAt(tick), unfocused)) continue;
        renderedAt.push(tick);
        if (pacing.intervalMs !== null) intervals.push(pacing.intervalMs);
        now += busyMs;
    }
    return { rendered: renderedAt.length, renderedAt, intervals, ticks };
}

test('sleeping between frames renders the same frames from half the 240 Hz ticks or fewer', () => {
    for (const ambient of [false, true]) {
        const ambientAt = () => ambient;
        const awake = sleepLoop(240, 10, { sleeps: false, ambientAt });
        const slept = sleepLoop(240, 10, { ambientAt });
        assert.deepEqual(slept.renderedAt, awake.renderedAt);
        assert.ok(slept.ticks <= slept.rendered * 2.1, `${slept.ticks} of ${awake.ticks} ticks for ${slept.rendered} frames`);
        for (const interval of slept.intervals) assert.ok(Math.abs(interval - FRAME_PACING_INTERVAL_MS) < 1e-6);
    }
});

test('a sleep never costs a frame at any refresh rate, and a 60 Hz panel at 60 fps never sleeps', () => {
    for (const hz of [60, 75, 90, 100, 120, 144, 165, 240, 360]) {
        for (const ambient of [false, true]) for (const missed of [true, false]) {
            const ambientAt = () => ambient;
            const awake = sleepLoop(hz, 10, { sleeps: false, ambientAt });
            const slept = sleepLoop(hz, 10, { ambientAt, missed });
            assert.ok(Math.abs(slept.rendered - awake.rendered) <= 1, `${hz} Hz: ${slept.rendered} of ${awake.rendered}`);
            if (hz === 60 && !ambient) assert.equal(slept.ticks, awake.ticks);
        }
    }
});

function measured240() {
    const pacing = createFramePacing();
    for (const tick of [0, 1, 2, 3, 4]) admitFrame(pacing, tick * 1000 / 240);
    assert.ok(Math.abs(pacing.refreshMs - 1000 / 240) < 1e-6);
    assert.equal(pacing.refreshAtMs, 4000 / 240);
    return pacing;
}

test('direct 240 Hz admissions keep sleeping without refreshing the sample age', () => {
    const pacing = measured240();
    const measuredAt = pacing.refreshAtMs;
    for (let i = 2; i <= 480; i++) {
        assert.ok(frameSleepMs(pacing, Math.ceil(pacing.lastRenderMs)) > 0);
        assert.equal(admitFrame(pacing, i * 1000 / 60), true);
        assert.equal(pacing.refreshAtMs, measuredAt);
        assert.equal(pacing.intervalMs, FRAME_PACING_INTERVAL_MS);
    }
});

test('a wake more than 25 ms past the planned wake requires a new refresh sample', () => {
    const pacing = measured240();
    assert.ok(frameSleepMs(pacing, 17) > 0);
    const late = pacing.lastTickMs + 26;
    assert.equal(admitFrame(pacing, late), true);
    assert.equal(pacing.intervalMs, 26);
    assert.equal(pacing.refreshMs, null);
    assert.equal(pacing.refreshAtMs, null);
    assert.equal(frameSleepMs(pacing, late), 0);
    admitFrame(pacing, late + 4);
    admitFrame(pacing, late + 8);
    assert.equal(pacing.refreshMs, 4);
});

test('an 8 s old refresh expires before sleeping again without resetting phase or work', () => {
    const pacing = measured240();
    recordWorkMs(pacing, 7);
    const now = pacing.refreshAtMs + 8000;
    admitFrame(pacing, now);
    const carry = pacing.carryMs;
    assert.ok(frameSleepMs(pacing, now) > 0);
    assert.equal(frameSleepMs(pacing, now + 1), 0);
    assert.equal(pacing.refreshMs, null);
    assert.equal(pacing.refreshAtMs, null);
    assert.equal(pacing.slept, false);
    assert.equal(pacing.lastRenderMs, now);
    assert.equal(pacing.carryMs, carry);
    assert.equal(pacing.workEmaMs, 7);
});

test('only consecutive ticks after a hold measure refresh, and clock reversal invalidates it', () => {
    const pacing = measured240();
    admitFrame(pacing, 20);
    invalidateRefresh(pacing);
    admitFrame(pacing, 24);
    assert.equal(pacing.refreshMs, null);
    admitFrame(pacing, 24);
    assert.equal(pacing.refreshMs, null);
    admitFrame(pacing, 75);
    assert.equal(pacing.refreshMs, null);
    admitFrame(pacing, 79);
    admitFrame(pacing, 83);
    assert.equal(pacing.refreshMs, 4);
    admitFrame(pacing, 1);
    assert.equal(pacing.refreshMs, null);
    assert.equal(pacing.intervalMs, null);
});

test('a display change during sleep preserves phase if the last vsync precedes the planned wake', () => {
    const pacing = measured240();
    assert.ok(frameSleepMs(pacing, 17) > 0);
    invalidateRefresh(pacing);
    assert.equal(admitFrame(pacing, 7000 / 240), false);
    assert.equal(admitFrame(pacing, 8000 / 240), true);
    assert.ok(Math.abs(pacing.refreshMs - 1000 / 240) < 1e-6);
});

test('unfocused sleep checks both faster slots and preserves 20 fps on high-refresh panels', () => {
    const pacing = measured240();
    let now = 17;
    for (const slot of [2, 3, 4]) {
        now += frameSleepMs(pacing, now, true, true);
        assert.equal(now, Math.ceil(slot * FRAME_PACING_INTERVAL_MS - pacing.refreshMs / 2));
    }
    assert.equal(frameSleepMs(pacing, now, true, true), 0);
    for (const hz of [60, 75, 90, 100, 120, 144, 165, 240, 360]) {
        for (const missed of [true, false]) {
            const result = sleepLoop(hz, 10, { missed, ambientAt: () => true, unfocused: true });
            assert.equal(result.rendered, 200, `${hz} Hz, missed=${missed}`);
        }
    }
});

test('crowd pressure remains diagnostic even during urgent runs', () => {
    const pacing = createFramePacing();
    for (let i = 0; i < 60; i++) recordWorkMs(pacing, 16, 24);
    assert.equal(pacing.crowdOverrun, true);
    assert.equal(ambientFrame({ fastWalker: true }), false);
    assert.equal(ambientFrame({ fastWalker: true, crowdOverrun: true }), false);
    assert.equal(ambientFrame(), true);
});

test('an ambient sleep still sees a flight or an input at the 60 fps slot', () => {
    const { renderedAt } = sleepLoop(240, 2, { ambientAt: now => now < 1000 });
    const first = renderedAt.find(tick => tick >= 1000);
    assert.ok(first - 1000 <= FRAME_PACING_INTERVAL_MS, `first 60 fps frame after ${first - 1000} ms`);
});

function unfocusedPacing() {
    const pacing = createFramePacing();
    admitFrame(pacing, 0, true, true);
    assert.equal(pacing.targetFps, 20);
    return pacing;
}

test('20 fps simulation keeps real time over alternating 66.7 / 33.3 ms gaps', () => {
    for (const [late, early] of [[200 / 3, 100 / 3], [66.7, 33.3], [66.6, 33.4], [69.6, 30.4]]) {
        const pacing = unfocusedPacing();
        let simulated = 0;
        for (let i = 0; i < 100; i++) {
            for (const gap of [late, early]) {
                const step = simulationStepMs(pacing, gap);
                assert.ok(step <= 50, `${step} ms step`);
                simulated += step;
            }
        }
        assert.ok(Math.abs(simulated - 10_000) < 1e-6, `${late}/${early}: ${simulated} of 10000 ms`);
    }
});

test('a simulation stall is dropped, never repaid, and clears earlier debt', () => {
    const pacing = unfocusedPacing();
    assert.equal(simulationStepMs(pacing, 66.7), 50);
    assert.ok(pacing.simulationCarryMs > 16);
    assert.equal(simulationStepMs(pacing, 84), 50);
    assert.equal(pacing.simulationCarryMs, 0);
    assert.equal(simulationStepMs(pacing, 33.3), 33.3);
    // A run of late frames owes at most one step.
    for (let i = 0; i < 10; i++) assert.equal(simulationStepMs(pacing, 66.7), 50);
    assert.ok(pacing.simulationCarryMs <= FRAME_PACING_INTERVAL_MS + 3.1);
    const focused = createFramePacing();
    admitFrame(focused, 0, true);
    assert.equal(simulationStepMs(focused, 66.7), 50);
    assert.equal(focused.simulationCarryMs, 0, 'only the 20 fps cadence carries');
});

test('a negative or invalid gap simulates nothing, and a reset or cadence change drops the debt', () => {
    for (const gap of [-5, NaN, undefined]) {
        const pacing = unfocusedPacing();
        simulationStepMs(pacing, 66.7);
        assert.equal(simulationStepMs(pacing, gap), 0, String(gap));
        assert.equal(pacing.simulationCarryMs, 0, String(gap));
    }
    const pacing = unfocusedPacing();
    simulationStepMs(pacing, 66.7);
    admitFrame(pacing, 66.7, true);
    assert.equal(pacing.simulationCarryMs, 0);
    admitFrame(pacing, 120, true, true);
    simulationStepMs(pacing, 66.7);
    resetFramePacing(pacing);
    assert.equal(pacing.simulationCarryMs, 0);
});

const CADENCES = { 20: [true, true], 30: [true, false], 60: [false, false] };

test('a cadence speedup never renders two frames closer than the faster cadence', () => {
    for (const hz of [120, 144, 240]) {
        const vsync = 1000 / hz;
        for (const [from, to] of [[30, 60], [20, 60], [20, 30]]) {
            // Every phase of the switch inside the slow interval, with and
            // without a stall that ends on the switch or one tick before it
            // (the slow cadence then still carries its lateness).
            for (const stallTicks of [0, 9, 14]) for (const rest of [0, 1]) for (let phase = 0; phase < hz / from; phase++) {
                const pacing = createFramePacing();
                const switchAt = 9 * hz / from + phase;
                const rendered = [];
                for (let tick = 0; tick < switchAt + hz; tick++) {
                    if (tick >= switchAt - rest - stallTicks && tick < switchAt - rest) continue;
                    if (admitFrame(pacing, tick * vsync, ...CADENCES[tick < switchAt ? from : to])) rendered.push(tick * vsync);
                }
                const first = rendered.findIndex(at => at >= switchAt * vsync);
                const gap = rendered[first + 1] - rendered[first];
                const name = `${from}->${to} at ${hz} Hz, phase ${phase}, stall ${stallTicks}: ${gap} ms`;
                assert.ok(gap >= 1000 / to - 3.1 - 1e-6, name);
                assert.ok(rendered[first] - rendered[first - 1] >= 1000 / to - 3.1 - 1e-6, name);
            }
        }
    }
});

test('an early wake from a paced sleep admits an interaction frame once, then holds 60 fps', () => {
    for (const unfocused of [false, true]) {
        const vsync = 1000 / 240;
        const pacing = createFramePacing();
        let tick = 0;
        while (pacing.refreshMs === null) admitFrame(pacing, tick++ * vsync, true, unfocused);
        while (!admitFrame(pacing, tick * vsync, true, unfocused)) tick++;
        const last = tick;
        const slept = frameSleepMs(pacing, last * vsync, true, unfocused);
        assert.ok(slept > 0);
        // Pointer input cuts the sleep short on the next vsync: too soon to render.
        assert.equal(admitFrame(pacing, (last + 1) * vsync, false, false), false);
        const rendered = [];
        for (tick = last + 2; tick < last + 240; tick++) if (admitFrame(pacing, tick * vsync, false, false)) rendered.push(tick - last);
        assert.deepEqual(rendered.slice(0, 4), [4, 8, 12, 16], `unfocused=${unfocused}`);
        // Woken late in the ambient interval, the switch renders at once.
        const late = createFramePacing();
        admitFrame(late, 0, true, unfocused);
        assert.equal(admitFrame(late, 7 * vsync, false, false), true);
        assert.equal(admitFrame(late, 8 * vsync, false, false), false, 'no second frame 4.17 ms later');
        assert.equal(admitFrame(late, 11 * vsync, false, false), true);
    }
});

test('20 updates of 50 ms advance per-frame timers and particles by a full second', () => {
    assert.equal(MAX_FRAME_SCALE * 16, 50);
    const particles = new ParticleSystem();
    particles.spawn('sparkle', 0, 0, 1);
    const [particle] = particles.particles;
    Object.assign(particle, { life: 100, vx: 1, gravity: 0 });
    const sprite = new AgentSprite({ id: 'timer', position: { tileX: 20, tileY: 20 } });
    sprite.waitTimer = 100;
    sprite.moving = false;
    const { x } = particle;
    for (let i = 0; i < 20; i++) {
        particles.update(50);
        sprite.update(null, 50);
    }
    assert.equal((100 - particle.life) * 16, 1000);
    assert.ok(Math.abs((particle.x - x) * 16 - 1000) < 1e-9);
    assert.equal((100 - sprite.waitTimer) * 16, 1000);
});
