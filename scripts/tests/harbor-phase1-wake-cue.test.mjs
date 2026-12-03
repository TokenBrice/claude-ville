// Phase 1 (1.3, 1.5) — the departing hull's 3-step V-wake taper and the
// push cue expectation.
//
// The wake: `wakeV`'s `taperStep` (3 → 2 → 1 → 0) shortens the open-water
// tail astern of the hull span to 0.65× and a brief 0.35× trailing foam, its
// fresh crest squaring down and step 1 foam only, so a leaving hull's wake
// softens as well as shortens on every hull class. Only stepped length, hold
// and courses change: every painted texel is the foam or crest tone at an
// ALPHA_QUANTA alpha, and a full wake (taper omitted or 3) is byte-identical.
//
// The cue: both directors declare an admitted aggregated outcome's score
// before its batch closes, so the harbor's cast-off peak (a `push` gate keyed
// `null`) waits for the push score instead of peaking ~1.3 s ahead of it. A
// push is expected under `null`, which a single-agent (agent-keyed) score and
// a multi-agent (`agentId: null`) score both clear.
import test from 'node:test';
import assert from 'node:assert/strict';

import { OUTCOME_AGGREGATE_MS, OutcomeRouter } from '../../claudeville/src/application/OutcomeSignals.js';
import {
    ALPHA_QUANTA,
    WAKE_TAPER,
    WAKE_TAPER_FULL,
    wakeTaperParams,
    wakeV,
} from '../../claudeville/src/presentation/character-mode/EffectStamps.js';
import { BgmDirector } from '../../claudeville/src/presentation/shared/audio/BgmDirector.js';
import { CueGovernor } from '../../claudeville/src/presentation/shared/audio/CueGovernor.js';
import { cueNoteDue, expectCueScore, publishCueScore, resetCueScore } from '../../claudeville/src/presentation/shared/audio/CueScore.js';
import { CueKit } from '../../claudeville/src/presentation/shared/audio/cues/CueKit.js';
import {
    OUTCOME_EXPECT_MS,
    SignalDirector,
    outcomeExpectationKey,
} from '../../claudeville/src/presentation/shared/audio/SignalDirector.js';

// ---------------------------------------------------------------------------
// The wake
// ---------------------------------------------------------------------------

const FOAM = '#91b2a8';
const CREST = '#d8ece4';
// The flagship's wake (HarborHulls: length ≈ 1.7 × frame, hold ≈ 0.8 × frame).
const FLAGSHIP = { length: 131, hold: 78 };

// A recording 2D context: every `fillRect` lands on a texel map (last write
// wins, as on a canvas) and in the call log with its tone and alpha.
function recordingContext() {
    const texels = new Map();
    const calls = [];
    const ctx = {
        fillStyle: '#000000',
        globalAlpha: 1,
        fillRect(x, y, w, h) {
            assert.ok(Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(w) && Number.isInteger(h),
                `fillRect on the art grid (${x}, ${y}, ${w}, ${h})`);
            calls.push({ x, y, w, h, fill: this.fillStyle, alpha: this.globalAlpha });
            for (let dy = 0; dy < h; dy++) {
                for (let dx = 0; dx < w; dx++) {
                    texels.set(`${x + dx},${y + dy}`, { fill: this.fillStyle, alpha: this.globalAlpha });
                }
            }
        },
    };
    return { ctx, texels, calls };
}

function drawWake(options = {}, dir = { x: 1, y: 0.5 }) {
    const rec = recordingContext();
    wakeV(rec.ctx, 0, 0, dir.x, dir.y, { color: FOAM, crest: CREST, thick: 2, ...options });
    let reach = 0;
    let crest = 0;
    for (const [key, texel] of rec.texels) {
        const [x, y] = key.split(',').map(Number);
        reach = Math.max(reach, Math.hypot(x, y * 2));
        if (texel.fill === CREST) crest++;
    }
    return { ...rec, reach, crest, painted: rec.texels.size, alphaAfter: rec.ctx.globalAlpha };
}

test('wakeTaperParams: full is untouched; 2 and 1 shorten the open-water tail astern of the hull; 0 draws nothing', () => {
    assert.deepEqual([...WAKE_TAPER], [0, 0.35, 0.65, 1]);
    assert.equal(WAKE_TAPER_FULL, 3);
    assert.deepEqual(wakeTaperParams(131, 78), { length: 131, hold: 78, step: 3, foam: false });
    assert.deepEqual(wakeTaperParams(131, 78, 3), { length: 131, hold: 78, step: 3, foam: false });
    // The hull span (78) stays; the 53 px tail astern goes 0.65× and 0.35×;
    // the crest hold squares down at step 2 and step 1 is foam only.
    assert.deepEqual(wakeTaperParams(131, 78, 2), { length: 112, hold: 33, step: 2, foam: false });
    assert.deepEqual(wakeTaperParams(131, 78, 1), { length: 97, hold: 78, step: 1, foam: true });
    assert.equal(wakeTaperParams(131, 78, 0), null);
    // The stack50 wake (hold 158, tail 58) keeps a visible tail at every step.
    assert.deepEqual(wakeTaperParams(216, 158, 2), { length: 196, hold: 67, step: 2, foam: false });
    assert.deepEqual(wakeTaperParams(216, 158, 1), { length: 178, hold: 158, step: 1, foam: true });
    // Clamped and rounded: out-of-range steps never invent a fourth size.
    assert.deepEqual(wakeTaperParams(131, 78, 9), { length: 131, hold: 78, step: 3, foam: false });
    assert.equal(wakeTaperParams(131, 78, -2), null);
    assert.deepEqual(wakeTaperParams(131, 78, 1.6), wakeTaperParams(131, 78, 2));
    assert.deepEqual(wakeTaperParams(131, 78, 'nope'), { length: 131, hold: 78, step: 3, foam: false });
    // A tiny wake keeps wakeV's 4-texel floor; a hold past the length is
    // all hull span.
    assert.equal(wakeTaperParams(6, 2, 1).length, 4);
    assert.equal(wakeTaperParams(40, 90, 2).length, 40);
});

test('a full wake is byte-identical with the taper omitted or at step 3', () => {
    for (const dir of [{ x: 1, y: 0.5 }, { x: -1, y: 0.25 }, { x: 0, y: -1 }]) {
        const omitted = drawWake(FLAGSHIP, dir).calls;
        const full = drawWake({ ...FLAGSHIP, taperStep: 3 }, dir).calls;
        assert.deepEqual(full, omitted);
        assert.ok(omitted.length > 100);
    }
});

// The stack50 wake (HarborTraffic._wakeHeading: hold 0.8 × its 197 px
// frame, plus 24 + wakeScale 2.80 × 12 of open water).
const STACK50 = { length: 216, hold: 158 };

// The wake's open-water tail: how far its texels reach astern of the hull
// span (`hold`), and the crest texels out there.
function astern(wake, hold) {
    let crest = 0;
    let painted = 0;
    for (const [key, texel] of wake.texels) {
        const [x, y] = key.split(',').map(Number);
        if (Math.hypot(x, y * 2) <= hold + 1) continue;
        painted++;
        if (texel.fill === CREST) crest++;
    }
    return { tail: Math.max(0, wake.reach - hold), crest, painted };
}

for (const [name, wake] of [['flagship', FLAGSHIP], ['stack50', STACK50]]) {
    test(`the ${name} wake tapers in three visible steps: a shorter tail astern, a falling crest share`, () => {
        const steps = [3, 2, 1].map(taperStep => {
            const drawn = drawWake({ ...wake, taperStep });
            return { taperStep, ...drawn, astern: astern(drawn, wake.hold) };
        });
        for (const step of steps) {
            assert.ok(step.astern.painted > 0 && step.astern.tail >= 8,
                `step ${step.taperStep} still shows open water astern of the hull (${step.astern.tail.toFixed(1)} px)`);
        }
        for (let i = 1; i < steps.length; i++) {
            const prev = steps[i - 1];
            const cur = steps[i];
            assert.ok(cur.reach < prev.reach, `step ${cur.taperStep} reaches less far (${cur.reach} < ${prev.reach})`);
            assert.ok(cur.astern.tail < prev.astern.tail,
                `step ${cur.taperStep} has a shorter tail astern (${cur.astern.tail.toFixed(1)} < ${prev.astern.tail.toFixed(1)})`);
            assert.ok(cur.crest < prev.crest, `step ${cur.taperStep} paints fewer crest texels (${cur.crest} < ${prev.crest})`);
            assert.ok(cur.crest / cur.painted < prev.crest / prev.painted,
                `step ${cur.taperStep} has a lower crest share (${(cur.crest / cur.painted).toFixed(3)})`);
            assert.ok(cur.astern.crest <= prev.astern.crest, `step ${cur.taperStep} no brighter astern`);
        }
        // The tail astern follows the stepped factors (± the 2-row course
        // and snapping); step 1 is a brief trailing foam with no crest tone.
        const full = steps[0].astern.tail;
        assert.ok(Math.abs(steps[1].astern.tail / full - 0.65) < 0.1, `0.65× tail, got ${(steps[1].astern.tail / full).toFixed(3)}`);
        assert.ok(Math.abs(steps[2].astern.tail / full - 0.35) < 0.1, `0.35× tail, got ${(steps[2].astern.tail / full).toFixed(3)}`);
        assert.equal(steps[2].crest, 0, 'step 1 is foam only');
        // Every step still draws the foam's aged courses past its crest.
        for (const step of steps) assert.ok(step.painted > step.crest);
    });
}

test('a naive length-only shrink would brighten the wake; the taper does not', () => {
    // The regression the taper exists for: 0.35× length at the full hold is
    // almost all crest.
    const naive = drawWake({ length: Math.round(FLAGSHIP.length * 0.35), hold: FLAGSHIP.hold });
    const full = drawWake(FLAGSHIP);
    const tapered = drawWake({ ...FLAGSHIP, taperStep: 1 });
    assert.ok(naive.crest / naive.painted > full.crest / full.painted, 'the naive shrink is brighter');
    assert.ok(tapered.crest / tapered.painted < full.crest / full.painted, 'the taper is softer');
});

test('every tapered texel is a stepped palette tone at an ALPHA_QUANTA alpha', () => {
    for (const taperStep of [3, 2, 1]) {
        const { calls, alphaAfter } = drawWake({ ...FLAGSHIP, taperStep });
        for (const call of calls) {
            assert.ok(call.fill === FOAM || call.fill === CREST, `step ${taperStep}: tone ${call.fill}`);
            assert.ok(ALPHA_QUANTA.includes(call.alpha), `step ${taperStep}: alpha ${call.alpha}`);
            assert.ok(call.alpha > 0);
            assert.ok(call.h === 1 || call.h === 2, 'one- or two-row courses only');
            assert.equal(call.w, 1);
        }
        assert.equal(alphaAfter, 1, 'the caller\'s alpha is restored');
    }
    // Within a caller's alpha the courses stay on the quanta's grid.
    const rec = recordingContext();
    rec.ctx.globalAlpha = 0.66;
    wakeV(rec.ctx, 0, 0, 1, 0.5, { ...FLAGSHIP, color: FOAM, crest: CREST, thick: 2, taperStep: 2 });
    for (const call of rec.calls) {
        assert.ok(ALPHA_QUANTA.some(q => Math.abs(call.alpha - 0.66 * q) < 1e-9), `alpha ${call.alpha}`);
    }
    assert.equal(rec.ctx.globalAlpha, 0.66);
});

test('taper step 0 paints nothing and leaves the context untouched', () => {
    const { calls, alphaAfter } = drawWake({ ...FLAGSHIP, taperStep: 0 });
    assert.equal(calls.length, 0);
    assert.equal(alphaAfter, 1);
});

// ---------------------------------------------------------------------------
// The push cue expectation
// ---------------------------------------------------------------------------

// An outcome router on a hand-driven clock, emitting into the director.
function manualRouter(director) {
    const timers = [];
    let now = 0;
    const router = new OutcomeRouter({
        emit: outcome => director._playOutcome(outcome),
        now: () => now,
        setTimer: (fn, ms) => {
            const timer = { fn, at: now + ms, done: false };
            timers.push(timer);
            return timer;
        },
        clearTimer: (timer) => { if (timer) timer.done = true; },
    });
    return {
        router,
        advance(ms) {
            now += ms;
            for (const timer of timers) {
                if (!timer.done && timer.at <= now) {
                    timer.done = true;
                    timer.fn();
                }
            }
        },
    };
}

// The cue arbiter on an engine that has started but has no audio context:
// CueKit takes its muted route and publishes a silent score at once, which is
// all the gate reads.
function cues(engine) {
    const governor = new CueGovernor({ maxPerMinute: 60, minSpacingMs: 0 });
    return { kit: new CueKit(engine, governor), governor };
}

function signalsDirector({ started = true } = {}) {
    const engine = { started };
    const director = new SignalDirector({ engine, cues: cues(engine) });
    const clock = manualRouter(director);
    director._outcomes = clock.router;
    return { director, ...clock };
}

function bandDirector({ started = true } = {}) {
    const engine = { started };
    const director = new BgmDirector({ engine, cues: cues(engine) });
    director._atmosphereOff?.();
    // Owning the signals: running and heard.
    director.running = true;
    director.paused = false;
    const clock = manualRouter(director);
    director._outcomes = clock.router;
    return { director, ...clock };
}

const PRESETS = [
    ['Signals', signalsDirector],
    ['Town band', bandDirector],
];

test('a push is expected under null; every other aggregated kind keeps its agent', () => {
    assert.equal(outcomeExpectationKey({ kind: 'push', agentId: 'a', repo: 'r' }), null);
    assert.equal(outcomeExpectationKey({ kind: 'dispatch', agentId: 'p' }), 'p');
    assert.equal(outcomeExpectationKey({ kind: 'subagentReturn', agentId: 'p' }), 'p');
    assert.equal(outcomeExpectationKey({ kind: 'commit' }), null);
    assert.equal(OUTCOME_EXPECT_MS, OUTCOME_AGGREGATE_MS + 600);
});

test('CueScore: a null expectation is cleared by an agent-keyed and by a null-keyed push score', () => {
    resetCueScore();
    expectCueScore('push', null, OUTCOME_EXPECT_MS);
    assert.equal(cueNoteDue('push', null, 0), false);
    publishCueScore({ kind: 'push', agentId: 'a', offsetsMs: [0, 140], startMs: performance.now() - 1 });
    assert.equal(cueNoteDue('push', null, 0), true);

    resetCueScore();
    expectCueScore('push', null, OUTCOME_EXPECT_MS);
    publishCueScore({ kind: 'push', agentId: null, offsetsMs: [0, 140], startMs: performance.now() - 1 });
    assert.equal(cueNoteDue('push', null, 0), true);
    resetCueScore();
});

for (const [preset, make] of PRESETS) {
    test(`${preset}: a single-agent push holds the cast-off gate until its score publishes`, () => {
        resetCueScore();
        const { director, advance } = make();
        director._submitOutcomes([{ kind: 'push', agentId: 'a', repo: 'claude-ville' }]);
        assert.equal(cueNoteDue('push', null, 0), false, 'held while the batch is open');
        advance(OUTCOME_AGGREGATE_MS - 1);
        assert.equal(cueNoteDue('push', null, 0), false, 'still held one ms before it closes');
        advance(1);
        assert.equal(cueNoteDue('push', null, 0), true, 'the published score releases it');
        assert.equal(cueNoteDue('push', 'a', 0), true);
        director._outcomes.destroy();
        resetCueScore();
    });

    test(`${preset}: a multi-agent push batch (agentId null) releases the gate`, () => {
        resetCueScore();
        const { director, advance } = make();
        director._submitOutcomes([
            { kind: 'push', agentId: 'a', repo: 'claude-ville' },
            { kind: 'push', agentId: 'b', repo: 'claude-ville' },
        ]);
        assert.equal(cueNoteDue('push', null, 0), false);
        advance(OUTCOME_AGGREGATE_MS);
        assert.equal(cueNoteDue('push', null, 0), true);
        director._outcomes.destroy();
        resetCueScore();
    });

    test(`${preset}: a muted village (engine not started) never waits`, () => {
        resetCueScore();
        const { director } = make({ started: false });
        director._submitOutcomes([{ kind: 'push', agentId: 'a', repo: 'claude-ville' }]);
        assert.equal(cueNoteDue('push', null, 0), true);
        director._outcomes.destroy();
        resetCueScore();
    });

    test(`${preset}: an outcome emitted at once declares no expectation`, () => {
        resetCueScore();
        const { director } = make();
        director._submitOutcomes([{ kind: 'pushFailed', agentId: 'a', repo: 'claude-ville' }]);
        assert.equal(cueNoteDue('pushFailed', 'a', 0), true);
        director._outcomes.destroy();
        resetCueScore();
    });

    test(`${preset}: a dispatch is still expected under its parent agent`, () => {
        resetCueScore();
        const { director } = make();
        director._submitOutcomes([{ kind: 'dispatch', agentId: 'p', childId: 'c' }]);
        assert.equal(cueNoteDue('dispatch', 'p', 0), false);
        assert.equal(cueNoteDue('dispatch', 'q', 0), true, 'another parent\'s comet is not held');
        director._outcomes.destroy();
        resetCueScore();
    });
}
