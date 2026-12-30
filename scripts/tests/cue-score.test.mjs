import test from 'node:test';
import assert from 'node:assert/strict';

import {
    anchoredCueDelayMs,
    cueNoteDue,
    cueNoteOffsetsMs,
    cueScoreDiagnostics,
    publishCueScore,
    resetCueScore,
    scheduleAccent,
} from '../../claudeville/src/presentation/shared/audio/CueScore.js';
import {
    ACTIVITY_TIERS,
    CALM_ENERGY_MAX_TIER,
    initialTierForWorking,
    sectionForCounts,
    tierForWorking,
    updateActivityTier,
    updateWorkingSection,
} from '../../claudeville/src/presentation/shared/audio/BgmDirector.js';
import { CueGovernor } from '../../claudeville/src/presentation/shared/audio/CueGovernor.js';
import { CueKit } from '../../claudeville/src/presentation/shared/audio/cues/CueKit.js';

test('a council cue carries one note per gathered member, capped at five', () => {
    assert.equal(cueNoteOffsetsMs('council', { teamSize: 2 }).length, 2);
    assert.equal(cueNoteOffsetsMs('council', { teamSize: 4 }).length, 4);
    assert.equal(cueNoteOffsetsMs('council', { teamSize: 9 }).length, 5);
    assert.deepEqual(cueNoteOffsetsMs('recovery'), [0, 200]);
});

test('the needs-you ladder rings the ship\'s bell by repetition: L2 one pair, L1 two, L3 and L4 three', () => {
    assert.deepEqual(cueNoteOffsetsMs('summons', { level: 2 }), [0, 150]);
    assert.deepEqual(cueNoteOffsetsMs('summons', {}), [0, 150, 650, 800]);
    assert.deepEqual(cueNoteOffsetsMs('summons', { level: 3 }), [0, 150, 650, 800, 1300, 1450]);
    assert.deepEqual(cueNoteOffsetsMs('summons', { level: 4 }), cueNoteOffsetsMs('summons', { level: 3 }));
});

test('a reminder rings its family\'s entry voice, and each family stops at its own top level', () => {
    assert.deepEqual(cueNoteOffsetsMs('reminder', { family: 'needsYou', level: 2 }), [0, 150]);
    // Errors hold at L3: the cracked bell's figure twice, 1.2 s apart.
    assert.deepEqual(cueNoteOffsetsMs('reminder', { family: 'errors', level: 4 }), [0, 400, 1200, 1600]);
    assert.deepEqual(cueNoteOffsetsMs('reminder', { family: 'errors', level: 2 }), [0, 400]);
    // Quota stops at L2: one set of ticks.
    assert.deepEqual(cueNoteOffsetsMs('reminder', { family: 'quota', level: 4 }), [0, 260, 620]);
});

test('the hour counts only when asked: the great bell stands for six, singles ≥ 1 s apart', () => {
    const phrase = cueNoteOffsetsMs('hourBell', { hour: 15 });
    assert.equal(phrase.length, 4);
    const count = (hour, extra = {}) => cueNoteOffsetsMs('hourBell', { hour, count: true, ...extra }).slice(phrase.length);
    assert.equal(count(12).length, 7, 'noon: the great bell + six');
    assert.equal(count(9).length, 4, 'nine: the great bell + three');
    assert.equal(count(15).length, 3, 'three: three singles');
    assert.equal(count(18).length, 1, 'six: the great bell alone');
    for (const hour of [9, 12, 15]) {
        const strikes = count(hour);
        assert.ok(strikes[0] - phrase[phrase.length - 1] >= 1000, 'the count waits for the phrase to ring');
        for (let i = 1; i < strikes.length; i++) assert.ok(strikes[i] - strikes[i - 1] >= 1000, `${hour}:00 strike ${i}`);
    }
    assert.equal(count(12, { soft: true }).length, 0, 'the soft 21:00 chime never counts');
    assert.equal(count(12, { phase: 'night' }).length, 0);
});

test('the return digest plays at most five notes within 1.2 s, and an empty digest plays nothing', () => {
    const notes = cueNoteOffsetsMs('digest', { notes: ['red', 'red', 'amber', 'gold', 'gold', 'stone', 'stone'] });
    assert.equal(notes.length, 5);
    assert.ok(notes[notes.length - 1] <= 1200);
    assert.equal(cueNoteOffsetsMs('digest', { notes: [] }), null);
});

test('with no admitted cue every accent is already due', () => {
    resetCueScore();
    assert.equal(cueNoteDue('recovery', 'agent-1', 0, 1000), true);
    assert.equal(cueNoteDue('recovery', 'agent-1', 1, 1000), true);
});

test('an accent waits for its own note and then stays drawn', () => {
    resetCueScore();
    publishCueScore({ kind: 'recovery', agentId: 'agent-1', startMs: 5000, offsetsMs: [0, 200] });
    assert.equal(cueNoteDue('recovery', 'agent-1', 0, 4900), false);
    assert.equal(cueNoteDue('recovery', 'agent-1', 1, 5100), false);
    assert.equal(cueNoteDue('recovery', 'agent-1', 0, 5000), true);
    assert.equal(cueNoteDue('recovery', 'agent-1', 1, 5210), true);
    assert.equal(cueNoteDue('recovery', 'agent-1', 1, 5210), true);
});

test('members past the last note land on the final one', () => {
    resetCueScore();
    publishCueScore({ kind: 'council', teamName: 'Blue', startMs: 0, offsetsMs: [0, 280, 560] });
    assert.equal(cueNoteDue('council', 'Blue', 6, 559), false);
    assert.equal(cueNoteDue('council', 'Blue', 6, 560), true);
});

test('another cue of the same kind never claims a different body\'s notes', () => {
    resetCueScore();
    publishCueScore({ kind: 'recovery', agentId: 'agent-1', startMs: 9000, offsetsMs: [0, 200] });
    assert.equal(cueNoteDue('recovery', 'agent-1', 0, 8000), false);
    assert.equal(cueNoteDue('recovery', 'agent-2', 0, 8000), true);
});

test('a declared accent snaps to a near note and keeps a far time of its own', () => {
    resetCueScore();
    publishCueScore({ kind: 'arrival', agentId: 'agent-1', startMs: 1000, offsetsMs: [0, 220] });
    assert.equal(scheduleAccent('agent-1', 1150, 'arrival', 1000), 1220);
    assert.equal(scheduleAccent('agent-1', 4000, 'arrival', 1000), 4000);
});

test('an accent declared before the cue pulls its carrying note onto itself', () => {
    resetCueScore();
    const now = 1000;
    const landing = now + 3000;
    assert.equal(scheduleAccent('agent-7', landing, 'arrival', now), landing);
    // The second arrival note (offset 220 ms) must ring at the declared time.
    const delay = anchoredCueDelayMs('arrival', 'agent-7', [0, 220], 180, 30, now);
    assert.equal(now + 30 + delay + 220, landing);
});

test('an accent beyond the anchor bound leaves the cue where it was', () => {
    resetCueScore();
    scheduleAccent('agent-8', 60000, 'arrival', 1000);
    assert.equal(anchoredCueDelayMs('arrival', 'agent-8', [0, 220], 180, 30, 1000), 180);
});

test('a kind with no body accent is never anchored', () => {
    resetCueScore();
    scheduleAccent('agent-9', 4000, 'recovery', 1000);
    assert.equal(anchoredCueDelayMs('recovery', 'agent-9', [0, 200], 180, 30, 1000), 180);
});

test('a muted release peal takes its first note on the crown frame declared before it', () => {
    // The Signals preset voices a release announce-only: a silent score. The
    // crown declares its cream frame first, so note 0 is that frame, not the
    // admission time (whose notes would all be past when the crown peaks).
    resetCueScore();
    const kit = new CueKit({ context: null, started: false }, new CueGovernor({ minSpacingMs: 0 }));
    const crownAt = performance.now() + 817;
    scheduleAccent(null, crownAt, 'release');
    kit.play('release', { agentId: null });
    assert.equal(cueNoteDue('release', null, 0, crownAt - 1), false);
    assert.equal(cueNoteDue('release', null, 0, crownAt + 0.01), true);

    // With no accent declared the muted score is due at once, as before.
    resetCueScore();
    new CueKit({ context: null, started: false }, new CueGovernor({ minSpacingMs: 0 })).play('release', { agentId: null });
    assert.equal(cueNoteDue('release', null, 0, performance.now()), true);
});

test('the score diagnostics report drawn accents and their lag', () => {
    resetCueScore();
    publishCueScore({ kind: 'recovery', agentId: 'agent-1', startMs: 2000, offsetsMs: [0, 200] });
    cueNoteDue('recovery', 'agent-1', 0, 2004);
    cueNoteDue('recovery', 'agent-1', 1, 2209);
    const diagnostics = cueScoreDiagnostics();
    assert.equal(diagnostics.notesDrawn, 2);
    assert.equal(diagnostics.maxLagMs, 9);
    assert.deepEqual(diagnostics.lags, [4, 9]);
});

test('the score table stays bounded', () => {
    resetCueScore();
    for (let i = 0; i < 20; i++) {
        publishCueScore({ kind: 'recovery', agentId: `agent-${i}`, startMs: 0, offsetsMs: [0] });
    }
    const diagnostics = cueScoreDiagnostics();
    assert.equal(diagnostics.scores, diagnostics.caps.scores);
    assert.equal(diagnostics.published, 20);
});

test('the working count picks the arrangement band', () => {
    assert.equal(sectionForCounts({ working: 0 }), 'rest');
    assert.equal(sectionForCounts({ working: 3 }), 'light');
    assert.equal(sectionForCounts({ working: 11 }), 'steady');
    assert.equal(sectionForCounts({ working: 12 }), 'full');
});

test('an actionable wait does not collapse a busy working band (deceptive cadence and -2 dB dip signal the wait)', () => {
    assert.equal(sectionForCounts({ working: 24, actionable: 1 }), 'full');
    assert.equal(sectionForCounts({ working: 70, actionable: 3 }), 'full');
    assert.equal(sectionForCounts({ working: 2, actionable: 1 }), 'light');
});

test('activity tiers scale across 0 → 100+ working agents with Schmitt-trigger hysteresis and calm cap', () => {
    assert.equal(ACTIVITY_TIERS.length, 5);
    assert.equal(initialTierForWorking(0), 0);
    assert.equal(initialTierForWorking(3), 1);
    assert.equal(initialTierForWorking(10), 2);
    assert.equal(initialTierForWorking(30), 3);
    assert.equal(initialTierForWorking(70), 4);
    assert.equal(initialTierForWorking(100, { energyMode: 'calm' }), CALM_ENERGY_MAX_TIER);

    // Schmitt-trigger deadbands avoid oscillation around tier boundaries
    assert.equal(tierForWorking(9, 2), 2);
    assert.equal(tierForWorking(8, 2), 2);
    assert.equal(tierForWorking(7, 2), 1);
    assert.equal(tierForWorking(60, 4), 4);
    assert.equal(tierForWorking(55, 4), 3);

    // 1-tier step up holds 10 s; ≥2-tier surge holds 4 s; step down holds 60 s
    let st = { applied: 0, pending: null, pendingSince: 0 };
    st = updateActivityTier(st, { working: 4, now: 0 });
    assert.deepEqual([st.applied, st.pending], [0, 1]);
    st = updateActivityTier(st, { working: 4, now: 9_999 });
    assert.equal(st.applied, 0);
    st = updateActivityTier(st, { working: 4, now: 10_000 });
    assert.equal(st.applied, 1);

    // Surge from T1 → T4 (75 agents) completes in 4 s
    st = updateActivityTier(st, { working: 75, now: 20_000 });
    assert.deepEqual([st.applied, st.pending], [1, 4]);
    st = updateActivityTier(st, { working: 75, now: 24_000 });
    assert.equal(st.applied, 4);

    // Cool-down from T4 → T2 holds 60 s
    st = updateActivityTier(st, { working: 12, now: 30_000 });
    assert.deepEqual([st.applied, st.pending], [4, 2]);
    st = updateActivityTier(st, { working: 12, now: 89_000 });
    assert.equal(st.applied, 4);
    st = updateActivityTier(st, { working: 12, now: 90_000 });
    assert.equal(st.applied, 2);

    // Switching to Always calm caps immediately to T1
    st = updateActivityTier(st, { working: 80, now: 91_000, energyMode: 'calm' });
    assert.equal(st.applied, CALM_ENERGY_MAX_TIER);
});

test('resting takes the long quiet hold and resuming takes the short one', () => {
    const busy = { applied: 'steady', pending: null, pendingSince: 0 };
    const quiet = { counts: { working: 0 }, now: 0 };
    let state = updateWorkingSection(busy, quiet);
    assert.deepEqual([state.applied, state.pending], ['steady', 'rest']);
    state = updateWorkingSection(state, { ...quiet, now: 29000 });
    assert.equal(state.applied, 'steady');
    state = updateWorkingSection(state, { ...quiet, now: 30000 });
    assert.equal(state.applied, 'rest');

    const work = { counts: { working: 2 }, now: 30000 };
    state = updateWorkingSection(state, work);
    assert.deepEqual([state.applied, state.pending], ['rest', 'light']);
    state = updateWorkingSection(state, { ...work, now: 34000 });
    assert.equal(state.applied, 'light');
});

test('a count that flutters back never rewrites the arrangement', () => {
    let state = { applied: 'steady', pending: null, pendingSince: 0 };
    state = updateWorkingSection(state, { counts: { working: 20 }, now: 0 });
    assert.equal(state.pending, 'full');
    state = updateWorkingSection(state, { counts: { working: 6 }, now: 2000 });
    assert.deepEqual([state.applied, state.pending], ['steady', null]);
    state = updateWorkingSection(state, { counts: { working: 20 }, now: 3000 });
    assert.equal(state.pendingSince, 3000);
    state = updateWorkingSection(state, { counts: { working: 20 }, now: 6000 });
    assert.equal(state.applied, 'steady');
    state = updateWorkingSection(state, { counts: { working: 20 }, now: 7000 });
    assert.equal(state.applied, 'full');
});
