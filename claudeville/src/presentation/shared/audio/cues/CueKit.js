// Admitted cues always publish their score. Only the attention voices and
// link-loss cue synthesize sound here; the awakening has its own entry point.
import { degreeSemi, guardSemi, noteHz, phaseKey, roleSemi, tonicTriad } from '../MusicalScale.js';
import { CUE_LANES, isUrgentCueLane } from '../CueGovernor.js';
import { URGENT_TRIM_MEMORY_MS, cueTrimDb, isUrgentLevelLane } from '../CueLevel.js';
import { makeFilter } from '../Filters.js';
import { DUCK_DEPTHS, VOICE_REGISTRY } from '../Loudness.js';
import { ARRIVAL_LEAP, AURORA_FIGURE, HOUR_FIGURE } from '../Motifs.js';
import {
    anchoredCueDelayMs,
    cueNoteOffsetsMs,
    cueScoreKey,
    cueSourceEventId,
    hourCount,
    ladderLevel,
    publishCueScore,
    reminderVoice,
    shipBellPairs,
} from '../CueScore.js';
import { eventBus } from '../../../../domain/events/DomainEvent.js';
import { EVENTS } from '../../../../domain/events/eventNames.js';
import { place } from '../SpatialField.js';
import {
    ESCAPEMENT,
    HORN,
    LANTERN_OUT,
    LEVELS as G,
    awakenBell,
    material,
    strikePlan,
} from './Materials.js';

// The v0.69 sound policy, shared by both presets and enforced at synthesis.
export const URGENT_SOUNDING = Object.freeze(new Set(['summons', 'distress', 'limit', 'reminder', 'linkLost']));

const COOLDOWNS_MS = {
    arrival: 20000,
    departure: 20000,
    distress: 30000,
    limit: 30000,
    recovery: 30000,
    council: 60000,
    hourBell: 55 * 60000,
    aurora: 120000,
    summons: 45000,
    // The ladder and the governor's reminder caps pace reminders (S7).
    reminder: 0,
    answered: 2000,
    // Outcomes arrive aggregated by the director (1.5 s, exact counts); the
    // kind cooldown only stops a double delivery. Major: one release a time.
    turnDone: 1500,
    subagentReturn: 1500,
    commit: 1500,
    mended: 1500,
    dispatch: 3000,
    toolFailed: 3000,
    pushFailed: 3000,
    push: 3000,
    release: 5 * 60000,
    linkLost: 60000,
    linkRestored: 60000,
    digest: 60000,
};

export function cuePlacementKind(kind) {
    return URGENT_SOUNDING.has(kind) && kind !== 'linkLost' ? 'signal' : null;
}

// Signals use the close, dry placement. Link loss and awakening are centred.
const ISLAND_AIR = Object.freeze({ linkLost: 0.2, awaken: 0.15 });

function cuePlacement(kind, cue) {
    const placementKind = cuePlacementKind(kind);
    return placementKind
        ? place(cue.spot ?? null, { kind: placementKind })
        : { pan: 0, gain: 1, lowpassHz: null, air: ISLAND_AIR[kind] ?? 0 };
}

// Clock cues and the once-per-return digest are exempt from the global
// chatter budget.
const UNBUDGETED = new Set(['hourBell', 'digest']);
// Routine and scenery bursts collapse into one representative; everything
// else carries its own identity (councils, outcomes already aggregated by
// the director, reminders, link cues, the digest).
const AGGREGATED = new Set(['arrival', 'departure', 'recovery', 'hourBell', 'aurora']);

// The kind decides the lane: the directors already chose the kind from the
// agent's bucket (ActionableRouting), so status is never consulted again here.
const LANE_BY_KIND = Object.freeze({
    arrival: CUE_LANES.ROUTINE,
    departure: CUE_LANES.ROUTINE,
    recovery: CUE_LANES.ROUTINE,
    council: CUE_LANES.ROUTINE,
    distress: CUE_LANES.ERRORS,
    limit: CUE_LANES.QUOTA,
    summons: CUE_LANES.NEEDS_YOU,
    // The non-urgent signal lane: plays while hidden, dropped only under an
    // urgent guard (3.3, 3.7: link cues are not scenery, which is suppressed
    // while hidden).
    reminder: CUE_LANES.REMINDER,
    answered: CUE_LANES.REMINDER,
    linkLost: CUE_LANES.REMINDER,
    linkRestored: CUE_LANES.REMINDER,
    turnDone: CUE_LANES.OUTCOME,
    subagentReturn: CUE_LANES.OUTCOME,
    toolFailed: CUE_LANES.OUTCOME,
    pushFailed: CUE_LANES.OUTCOME,
    commit: CUE_LANES.OUTCOME,
    mended: CUE_LANES.OUTCOME,
    push: CUE_LANES.OUTCOME,
    release: CUE_LANES.OUTCOME,
    dispatch: CUE_LANES.OUTCOME,
    hourBell: CUE_LANES.SCENERY,
    aurora: CUE_LANES.SCENERY,
    digest: CUE_LANES.SCENERY,
});

export function laneForCueKind(kind) {
    return LANE_BY_KIND[kind] || null;
}

// A reminder uses its family's entry voice and retained trim.
function voiceKind(kind, cue) {
    return kind === 'reminder' ? reminderVoice(cue).kind : kind;
}

const LEVEL_LANE = Object.freeze({ summons: 'needsYou', distress: 'error', limit: 'limit', linkLost: 'scenery' });

// The fixed cue stage the registry's nominal loudness was measured through
// (mix-v2-nominal: trim 0 behind a 0.72 cue bus). Each cue's own trim gain
// carries it, so a registry value stays the level the voice really has.
const CUE_STAGE_GAIN = 0.72;

// Each voice's level at trim 0, matching its nominal in Loudness.js.
const VOICE_LEVEL_DB = Object.freeze({
    summons: -10.3,
    distress: -15.0,
    limit: -12.4,
    linkLost: 3,
    awaken: -11.4,
});

// The bed stays ducked this long past the last note, so it returns as the
// bell rings out rather than under its strike (S3). An urgent call holds the
// full 0.35 s with the scheduler's release; lighter cues
// give the bed back sooner, so the room they take stays within the
// ducked-time budget (≤ 5 % of an hour per bus, C-MIX-5).
const DUCK_HOLD_AFTER_LAST_NOTE_SEC = 0.35;
const LIGHT_DUCK_HOLD_SEC = 0.2;
const LIGHT_DUCK_RELEASE_SEC = 0.4;

const dbToGain = db => Math.pow(10, db / 20);

// Urgent cues carve the deepest room; the rest depend on the preset (only
// the Town band has a bed to duck). A reminder ducks as its ladder step
// does (SIG-2): L2 nothing, L3 like a routine cue, L4 like an urgent call.
function duckDepthsFor(kind, lane, cue) {
    const routine = cue.preset === 'townBand' ? DUCK_DEPTHS.townBand : null;
    if (kind === 'reminder') {
        const { level } = reminderVoice(cue);
        if (level <= 2) return null;
        return level >= 4 ? DUCK_DEPTHS.urgent : routine;
    }
    if (isUrgentCueLane(lane)) return DUCK_DEPTHS.urgent;
    return routine;
}

// Soften sudden sounds (7.7, UX-14): every duck but the needs-you call's is
// 30 % shallower, and struck bells open over ≥ 25 ms.
const SOFTEN_DUCK_SCALE = 0.7;
const SOFTEN_BELL_ATTACK_SEC = 0.025;

// The needs-you call stays whole under soften: its figure, its duck.
function isNeedsYouCall(kind, cue) {
    return kind === 'summons' || (kind === 'reminder' && reminderVoice(cue).kind === 'summons');
}

function softenedDepths(depths) {
    const out = {};
    for (const [bus, db] of Object.entries(depths)) out[bus] = Number(db) * SOFTEN_DUCK_SCALE;
    return out;
}

// The awakening (7.4, SCN-8): a latch and two small bells rising a fourth,
// as sound comes on. Outside the budgets, no caption, no score, no duck.
// The latch is two short metal modes, not noise: the first sound after an
// enable must not wait for the noise pool to build.
const AWAKEN_LATCH = Object.freeze([Object.freeze([2600, 0.5]), Object.freeze([3900, 0.3])]);
const AWAKEN_LATCH_T60_SEC = 0.02;
const AWAKEN_BELLS = Object.freeze([
    Object.freeze({ atSec: 0.07, semi: 7, gain: 0.5 }),   // E5
    Object.freeze({ atSec: 0.19, semi: 12, gain: 0.45 }), // A5
]);

// Fallback caption labels; the caption surface composes its own copy from
// the fields `_emitCue` forwards.
const CUE_LABELS = {
    arrival: 'Agent arrived',
    departure: 'Agent departed',
    distress: 'hit an error',
    limit: 'is rate limited',
    recovery: 'Agent recovered',
    council: 'Council gathering',
    hourBell: 'Hour bell',
    aurora: 'Chronicle milestone',
    summons: 'Agent needs you',
    reminder: 'Still waiting',
    answered: 'Answered',
    turnDone: 'Turn finished',
    subagentReturn: 'Sub-agent returned',
    toolFailed: 'Command failed',
    pushFailed: 'Push failed',
    commit: 'Committed',
    mended: 'Mended',
    push: 'Pushed',
    release: 'Released',
    dispatch: 'Sub-agents dispatched',
    linkLost: 'Live feed lost',
    linkRestored: 'Live feed restored',
    digest: 'While you were away',
};

// Cue fields the caption surface reads, forwarded when present.
const CAPTION_FIELDS = Object.freeze([
    'count', 'level', 'family', 'oldestMs', 'hour', 'teamName', 'teamSize', 'repo', 'version', 'status', 'soundOnly',
    'flock', 'clusterIndex', 'familyLine',
]);

// Web Audio needs a moment of lead time before the first note; the score is
// published with the same lead, so a published time is a heard time. The
// error's grace strike (−25 ms) sits inside it.
const START_LEAD_MS = 30;

const URGENT_GUARD_MS = Object.freeze({
    distress: 3300,
    limit: 3300,
    summons: 2800,
});

// A superseded note that has not sounded yet is released over this ramp, so
// cancelling it can never click (S8: every stop is a ≥ 60 ms ramp).
const CANCEL_RELEASE_SEC = 0.06;

// Flock strikes (SIG-10): after the lead's last note, 70 ms apart, −9 dB.
const FLOCK_GAP_MS = 220;
const FLOCK_SPACING_MS = 70;
const FLOCK_GAIN = 0.355;
const FLOCK_LEAD_MEMORY_SEC = 3;

// Needs-you: the ship's bell on E5, the same by day and night (S1). Its last
// strike rings longest, so the call rings on ≥ 1.6× the limit's ticks.
const SHIP_BELL_SEMI = 7;
const LAST_RING_DMUL = 2;
// A soft mallet: no strike transient, a rounded attack.
const SOFT_MALLET_ATTACK_SEC = 0.004;
// Error: the cracked bell's falling fifth, E4 → A3; its grace flam.
const ERROR_SEMIS = Object.freeze([-5, -12]);
const ERROR_GRACE_SEC = 0.025;
// Answered (Signals only): a hand-damped handbell strike on the tonic A4.
const ANSWERED_SEMI = 0;
// Outcomes: mode-neutral A and E (open fifths), the same by day and night.
const OUTCOME_SEMIS = Object.freeze({ E4: -5, A3: -12, A5: 12, E6: 19, A6: 24 });
// The mend's step over its bar (semitones): a whole tone, else a minor third.
const MEND_LEADS = Object.freeze([2, 3]);
// The hour count: the great bell (A2) stands for six, singles on A3.
const GREAT_BELL_SEMI = -24;
const HOUR_STRIKE_SEMI = -12;
// Relit: a rising fourth on glass, E4 → A4, key degrees 5 → 1.
const RELIT_FIGURE = Object.freeze([[5, -1], [1, 0]]);
// The digest's first and second notes per colour.
const DIGEST_SEMIS = Object.freeze({
    red: [-5, -12],
    amber: [7, 2],
    gold: [12, 19],
    stone: [0, -5],
});

// A cue's chord role for a key degree of the motif's leap.
const DEGREE_ROLE = Object.freeze({ 1: 'root', 3: 'third', 5: 'fifth' });
const ARRIVAL_ROLES = Object.freeze([DEGREE_ROLE[ARRIVAL_LEAP.from], DEGREE_ROLE[ARRIVAL_LEAP.to]]);
const COUNCIL_ROLES = Object.freeze(['root', 'fifth', 'octave', 'third', 'high']);

// The bed context a cue is levelled against when the director names none.
function bedContextFor(cue) {
    if (cue.bed === 'village' || cue.bed === 'music') return cue.bed;
    return cue.preset === 'townBand' ? 'music' : 'village';
}

function monotonicNow() {
    return performance.now();
}

// Audio-clock → monotonic clock. `getOutputTimestamp` pairs the two properly,
// so a note's published time is when it is *heard*, output latency included;
// without it the pairing falls back to this instant in both clocks.
export function monotonicTimeForAudioTime(engine, audioTime, perfNow = monotonicNow) {
    const ctx = engine?.context;
    const now = perfNow();
    if (!ctx) return now;
    let contextTime = ctx.currentTime;
    let performanceTime = now;
    const stamp = typeof ctx.getOutputTimestamp === 'function' ? ctx.getOutputTimestamp() : null;
    if (stamp
        && Number.isFinite(stamp.contextTime) && stamp.contextTime > 0
        && Number.isFinite(stamp.performanceTime) && stamp.performanceTime > 0) {
        contextTime = stamp.contextTime;
        performanceTime = stamp.performanceTime;
    }
    return performanceTime + (audioTime - contextTime) * 1000;
}

// Resolve the score's pitches against the phase key or the sounding chord.
function pitchRules(clock, cue, t, offsetsMs) {
    const idleKey = phaseKey(cue.phase);
    const music = time => Boolean(clock?.playing?.(time));
    const chord = time => (music(time) ? clock.chordAt(time) : tonicTriad(idleKey));
    const key = time => (music(time) ? clock.keyAt(time) : idleKey);
    const at = i => t + (offsetsMs[i] || 0) / 1000;
    const guarded = (semi, time) => (music(time) ? guardSemi(semi, chord(time)) : semi);
    return {
        at,
        role: (role, i) => noteHz(roleSemi(role, chord(at(i)))),
        fixed: (semi, i) => noteHz(guarded(semi, at(i))),
        degree: (degree, octave, i) => noteHz(guarded(degreeSemi(degree, key(at(i)), octave), at(i))),
        colourClashes: (semi, time) => music(time) && guardSemi(semi, chord(time)) !== semi,
    };
}

function hornVoices(P) {
    return HORN.voices.filter(([semi]) => !P.colourClashes(semi, P.at(0)));
}

function signalVoice(kind, cue) {
    return kind === 'reminder' ? reminderVoice(cue) : { kind, level: kind === 'summons' ? ladderLevel(cue.level) : 1 };
}

function scorePitches(kind, cue, offsetsMs, P) {
    const { E4, A3, A5, E6, A6 } = OUTCOME_SEMIS;
    switch (kind) {
        case 'summons':
        case 'distress':
        case 'limit':
        case 'reminder': {
            const voice = signalVoice(kind, cue);
            if (voice.kind === 'distress') return offsetsMs.map((_, i) => noteHz(ERROR_SEMIS[i % ERROR_SEMIS.length]));
            if (voice.kind === 'limit') return offsetsMs.map(() => noteHz(ESCAPEMENT.bodySemi));
            const hz = noteHz(SHIP_BELL_SEMI);
            const pitches = offsetsMs.map(() => hz);
            if (voice.level >= 4) pitches[0] = [hz, ...new Set(hornVoices(P).map(([semi]) => noteHz(semi)))];
            return pitches;
        }
        case 'arrival': return ARRIVAL_ROLES.map(P.role);
        case 'departure': return ['fifth', 'root'].map(P.role);
        case 'recovery': return ['third', 'octave'].map(P.role);
        case 'council': return COUNCIL_ROLES.slice(0, offsetsMs.length).map(P.role);
        case 'aurora': return AURORA_FIGURE.notes.map(({ degree, octave }, i) => P.degree(degree, octave, i));
        case 'hourBell': {
            const phrase = HOUR_FIGURE.notes;
            return offsetsMs.map((_, i) => {
                if (i < phrase.length) return P.degree(phrase[i].degree, phrase[i].octave, i);
                return P.fixed(i === phrase.length && hourCount(cue.hour) >= 6 ? GREAT_BELL_SEMI : HOUR_STRIKE_SEMI, i);
            });
        }
        case 'answered': return [noteHz(ANSWERED_SEMI)];
        case 'turnDone': return [P.fixed(E4, 0)];
        case 'toolFailed':
        case 'pushFailed': return [E4, A3].map(P.fixed);
        case 'commit': return [P.fixed(A5, 0)];
        case 'mended': {
            const barHz = P.fixed(A5, 1);
            const bar = Math.round(12 * Math.log2(barHz / noteHz(0)));
            const lead = MEND_LEADS.find(up => !P.colourClashes(bar + up, P.at(0))) ?? MEND_LEADS[0];
            return [P.fixed(bar + lead, 0), barHz];
        }
        case 'push': return [A5, E6].map(P.fixed);
        case 'release':
            return [...[A3, A5, E6, A6].map(P.fixed), [E4, A6, E6].map(semi => P.fixed(semi, 4))];
        case 'linkLost': return [P.fixed(A3, 0)];
        case 'linkRestored': return RELIT_FIGURE.map(([degree, octave], i) => P.degree(degree, octave, i));
        case 'digest': {
            const seen = new Set();
            return offsetsMs.map((_, i) => {
                const semis = DIGEST_SEMIS[cue.notes[i]] ?? DIGEST_SEMIS.stone;
                const repeated = seen.has(semis);
                seen.add(semis);
                return P.fixed(semis[repeated ? 1 : 0], i);
            });
        }
        default: return offsetsMs.map(() => null);
    }
}

export class CueKit {
    constructor(engine, governor) {
        this.engine = engine;
        this.governor = governor;
        this.lastCue = null;
        this.lastLevel = null;
        // Foreground urgent trims ({ at, trimDb }) for a wake with no bed read.
        this._urgentTrims = [];
        // The last sounding urgent call per lane, for its flock (SIG-10).
        this._leads = new Map();
        // 7.4's one-time family caption lines, armed by the controller.
        this._familyLines = null;
    }

    // Returns true when the governor accepted the cue. Routine cues sound
    // after the short aggregation window; urgent lanes sound immediately.
    // `{ test: true }` (a preview or the invite's sample call) sounds the
    // voice at once, outside the governor and its cooldowns, and captions
    // nothing: it is not a fact.
    play(kind, options = {}) {
        const cooldownMs = COOLDOWNS_MS[kind];
        const lane = laneForCueKind(kind);
        if (cooldownMs == null || !lane) return false;
        if (options.test) return this._playAccepted({ ...options, kind, lane }) !== false;
        return this.governor.submit({
            ...options,
            kind,
            lane,
            cooldownMs,
            guardMs: URGENT_GUARD_MS[kind],
            budget: !UNBUDGETED.has(kind),
            aggregate: AGGREGATED.has(kind),
        }, (cue, stage) => this._playAccepted(cue, stage));
    }

    // With no active audio context this still emits the cue event for captions
    // and other accessibility consumers; it simply skips synthesis. Either way
    // the cue's real note times reach the shared score, so visual accents land
    // on the note that carries them.
    _playAccepted(cue = {}, {
        prepare = false,
        announceOnly = false,
        delayMs = 0,
    } = {}) {
        const { kind, lane } = cue;
        if (announceOnly) return this._emitCue(cue);
        const soundingKind = URGENT_SOUNDING.has(kind);
        if (cue.flock && soundingKind) return this._playFlock(cue);

        const offsetsMs = cueNoteOffsetsMs(kind, cue);
        if (!offsetsMs) return false;
        const identity = {
            kind,
            agentId: cue.agentId ?? null,
            teamName: cue.teamName ?? null,
            sourceEventId: cueSourceEventId(cue),
        };
        const canSound = soundingKind && Boolean(this.engine?.context && this.engine?.started) && !cue.announceOnly;
        const clock = this.engine?.musicClock;

        // A preview with no sound has nothing to show.
        if (!canSound && cue.test) return false;
        if (!canSound) {
            // The muted route uses the same score at the monotonic now, so
            // every accent appears at once instead of waiting for an audio
            // permission that may never arrive. A body-led cue whose accent
            // is already declared (the release crown's cream frame, declared
            // before its peal is admitted) takes its carrying note on the
            // accent's own time: the mark keeps the time it chose.
            const pitches = scorePitches(kind, cue, offsetsMs, pitchRules(clock, cue, 0, offsetsMs));
            const now = monotonicNow();
            const startMs = now + anchoredCueDelayMs(kind, cueScoreKey(cue), offsetsMs, 0, 0, now);
            publishCueScore({ ...identity, startMs, offsetsMs, pitches, silent: true });
            if (prepare) return () => {};
            return this._emitCue(cue);
        }

        const cancels = [];
        let t = this.engine.now() + (START_LEAD_MS + Math.max(0, Number(delayMs) || 0)) / 1000;
        // Link loss keeps its scenery timing over a playing band.
        if (kind === 'linkLost' && clock?.playing(t)) {
            const { beatSec, beatsPerBar } = clock.snapshot(t);
            if (beatSec > 0) t = clock.nextGrid(t, { maxWaitSec: beatSec * beatsPerBar });
        }
        const P = pitchRules(clock, cue, t, offsetsMs);
        const pitches = scorePitches(kind, cue, offsetsMs, P);
        const sink = this._openSink(kind, cue, t, cancels);
        this._playVoice(kind, cue, sink, P, pitches);
        this._closeSink(sink);
        this._duck(kind, lane, cue, t, offsetsMs, cancels);
        if (isUrgentCueLane(lane)) {
            this._leads.set(lane, { t, lastMs: offsetsMs.at(-1), trimDb: sink.trimDb });
        }
        publishCueScore({
            ...identity,
            startMs: monotonicTimeForAudioTime(this.engine, t),
            offsetsMs,
            pitches,
            silent: false,
        });

        if (prepare) return () => { for (const cancel of cancels) cancel(); };
        if (cue.test) return true;
        return this._emitCue(this._withFamilyLine(cue));
    }

    // 7.4: after an enable the controller arms one line per urgent family;
    // the next urgent cue that really sounds carries its family's line in
    // its caption, then the line is spent. `null` disarms.
    armFamilyLine(lines) {
        this._familyLines = lines && typeof lines === 'object' ? { ...lines } : null;
    }

    _withFamilyLine(cue) {
        const line = this._familyLines && isUrgentCueLane(cue.lane) ? this._familyLines[cue.kind] : null;
        if (!line) return cue;
        this._familyLines = null;
        return { ...cue, familyLine: line };
    }

    _playVoice(kind, cue, sink, P, pitches) {
        if (kind === 'linkLost') {
            this._strike(sink, P.at(0), pitches[0], material('oak'), { gain: G.oak * 0.8, lp: 1200 });
            this._sweep(sink, P.at(0), LANTERN_OUT, G.lantern, { peakAt: 0.02 });
            return;
        }
        const voice = signalVoice(kind, cue);
        if (voice.kind === 'summons') this._shipBell(sink, P, voice.level, pitches[1]);
        else if (voice.kind === 'distress') this._crackedBell(sink, P, voice.level, pitches);
        else this._escapement(sink, P, voice.level);
    }

    // Needs-you: the ship's bell — a quick double strike on E5 (second ×0.85),
    // the pair repeated every 650 ms, every strike ringing on; L2 one pair
    // ×0.6, L1 two pairs, L3 three, L4 three with the watchtower horn under.
    _shipBell(sink, P, L, hz) {
        const pairs = shipBellPairs(L);
        const handbell = material('handbell');
        const gain = G.handbell * 0.85 * (L === 2 ? 0.6 : 1);
        for (let k = 0; k < pairs; k++) {
            this._strike(sink, P.at(2 * k), hz, handbell, { gain, Dmul: 1, whole: true });
            this._strike(sink, P.at(2 * k + 1), hz, handbell, { gain: gain * 0.85, Dmul: k === pairs - 1 ? LAST_RING_DMUL : 1, whole: true });
        }
        if (L >= 4) this._horn(sink, P.at(0), hornVoices(P));
    }

    // Error: the cracked bell — a flam onto E4, then the heavy fall to A3.
    // An errors reminder: L2 once at ×0.6, L3 twice, 1.2 s apart.
    _crackedBell(sink, P, L, [high, low]) {
        const cracked = material('cracked');
        const scale = L === 2 ? 0.6 : 1;
        const figures = L >= 3 ? 2 : 1;
        for (let k = 0; k < figures; k++) {
            const first = 2 * k;
            this._strike(sink, P.at(first) - ERROR_GRACE_SEC, high, cracked, { gain: G.cracked * 0.3 * scale, Dmul: 0.4 });
            this._strike(sink, P.at(first), high, cracked, { gain: G.cracked * 0.9 * scale });
            this._strike(sink, P.at(first + 1), low, cracked, { gain: G.cracked * 1.1 * scale, Dmul: 1.1 });
        }
    }

    // Rate limit: three escapement ticks slowing down (a quota reminder: −3 dB).
    _escapement(sink, P, level) {
        const scale = level === 2 ? 0.708 : 1;
        ESCAPEMENT.levels.forEach((g, i) => {
            this._tick(sink, P.at(i), G.tick * g * scale);
        });
    }

    // The awakening (7.4): the latch at once, two small bells after it,
    // placed centre-front at trim 0 through the cue bus. It bypasses the
    // governor (outside the budgets), captions nothing and publishes no
    // score. Returns true when it sounded.
    playAwaken({ phase = 'day' } = {}) {
        if (!this.engine?.context || !this.engine.started) return false;
        const t = this.engine.now() + START_LEAD_MS / 1000;
        const sink = this._openSink('awaken', {}, t, [], { trimDb: 0 });
        const { voice, nodes } = this._voiceGain(sink, G.tick * 0.2);
        const sources = [];
        for (const [hz, g] of AWAKEN_LATCH) this._mode(t, voice, hz, g, AWAKEN_LATCH_T60_SEC, sources, nodes);
        this._track(sink, t, voice, sources, nodes);
        const chime = awakenBell(phase);
        for (const bell of AWAKEN_BELLS) {
            // A soft mallet: no noise transient, so nothing here waits on the noise pool.
            this._strike(sink, t + bell.atSec, noteHz(bell.semi), chime, { gain: G.chime * bell.gain, Dmul: 0.8, soft: true });
        }
        this._closeSink(sink);
        return true;
    }

    // A follower of an urgent call (SIG-10): its caption, its score, and one
    // soft strike of its family's voice after the lead's last note, placed at
    // its own agent and levelled with the lead.
    _playFlock(cue) {
        const { kind, lane } = cue;
        const index = Math.max(1, Math.trunc(Number(cue.clusterIndex) || 1));
        const identity = { kind, agentId: cue.agentId ?? null, teamName: null, sourceEventId: cueSourceEventId(cue) };
        const canSound = Boolean(this.engine?.context && this.engine?.started) && !cue.announceOnly;
        if (!canSound) {
            publishCueScore({ ...identity, startMs: monotonicNow(), offsetsMs: [0], silent: true });
            return this._emitCue(cue);
        }
        const now = this.engine.now();
        const earliest = now + START_LEAD_MS / 1000;
        const lead = this._leads.get(lane);
        const fresh = lead && now - lead.t < FLOCK_LEAD_MEMORY_SEC;
        const planned = fresh
            ? lead.t + (lead.lastMs + FLOCK_GAP_MS + (index - 1) * FLOCK_SPACING_MS) / 1000
            : earliest;
        const t = Math.max(earliest, planned);
        const sink = this._openSink(kind, cue, t, [], fresh ? { trimDb: lead.trimDb } : {});
        let hz = null;
        if (kind === 'summons') {
            hz = noteHz(SHIP_BELL_SEMI);
            this._strike(sink, t, hz, material('handbell'), { gain: G.handbell * 0.85 * FLOCK_GAIN, Dmul: 0.5, whole: true });
        } else if (kind === 'distress') {
            const semi = ERROR_SEMIS[(index - 1) % ERROR_SEMIS.length];
            hz = noteHz(semi);
            this._strike(sink, t, hz, material('cracked'), { gain: G.cracked * 0.9 * FLOCK_GAIN, Dmul: 0.5 });
        } else {
            hz = noteHz(ESCAPEMENT.bodySemi);
            this._tick(sink, t, G.tick * FLOCK_GAIN);
        }
        this._closeSink(sink);
        this._duck(kind, lane, cue, t, [0], []);
        publishCueScore({
            ...identity,
            startMs: monotonicTimeForAudioTime(this.engine, t),
            offsetsMs: [0],
            pitches: [hz],
            silent: false,
        });
        return this._emitCue(cue);
    }

    // One trim gain per cue into the cue bus, so overlapping cues each keep
    // their own bed-aware level, placed once (S5). The distance gain acts on
    // the direct path: the send is divided back out, so the air keeps the
    // cue's level and a far cue is quieter and relatively wetter (AMB-2). The
    // sink collects the cue's cancels and counts its live sources; the chain
    // is disposed when the last one has ended.
    _openSink(kind, cue, t, cancels, { trimDb = this._levelDb(kind, cue) } = {}) {
        const placement = cuePlacement(kind, cue);
        const out = this.engine.context.createGain();
        const voiceDb = VOICE_LEVEL_DB[voiceKind(kind, cue)] ?? 0;
        out.gain.value = CUE_STAGE_GAIN * dbToGain(trimDb + voiceDb) * placement.gain;
        const voice = this.engine.connectVoice(out, {
            bus: 'cue',
            pan: placement.pan,
            air: placement.air / placement.gain,
            lowpassHz: placement.lowpassHz,
        });
        this.lastLevel = { kind, trimDb, at: t };
        return { out, voice, cancels, trimDb, live: 0, closed: false };
    }

    _closeSink(sink) {
        sink.closed = true;
        if (sink.live === 0) this._disposeSink(sink);
    }

    _disposeSink(sink) {
        try { sink.out.disconnect(); } catch { /* gone */ }
        sink.voice?.dispose?.();
    }

    // Every source of a strike is counted on its sink; the strike's nodes are
    // released when its last source ends, the sink after its last strike.
    // A strike still ahead of the audio clock can be cancelled with a ramp.
    _track(sink, t, voiceGain, sources, nodes) {
        let pending = sources.length;
        sink.live += pending;
        const ended = () => {
            pending--;
            sink.live--;
            if (pending === 0) {
                for (const node of nodes) {
                    try { node.disconnect(); } catch { /* gone */ }
                }
            }
            if (sink.closed && sink.live === 0) this._disposeSink(sink);
        };
        for (const source of sources) source.onended = ended;
        let cancelled = false;
        sink.cancels.push(() => {
            if (cancelled) return;
            cancelled = true;
            const now = this.engine.now();
            if (t <= now) return;
            this.engine.releaseVoice({ sources, env: voiceGain, at: now, sec: CANCEL_RELEASE_SEC });
        });
    }

    // A strike's own level gain → [voice low-pass] → the sink.
    _voiceGain(sink, gain, lp = 0) {
        const ctx = this.engine.context;
        const voice = ctx.createGain();
        voice.gain.value = gain;
        const nodes = [voice];
        if (lp > 0) {
            const filter = makeFilter(ctx, 'lowpass', lp, { q: 'gentle' });
            voice.connect(filter).connect(sink.out);
            nodes.push(filter);
        } else {
            voice.connect(sink.out);
        }
        return { voice, nodes };
    }

    // One modal strike of `recipe` at `hz` (plan 3.1): every partial its own
    // sine (two for a doublet) with a linear attack and its own T60, the
    // noise transient and thud on the attack. `gain` is the prime's peak; a
    // `soft` mallet leaves out the transient and rounds the attack.
    // Under soften every bell opens over ≥ 25 ms but the needs-you call's
    // (`whole`).
    _strike(sink, t, hz, recipe, { gain, Dmul = 1, lp = recipe.lp, soft = false, whole = false } = {}) {
        const ctx = this.engine.context;
        const plan = strikePlan(recipe, hz, { Dmul, sampleRate: ctx.sampleRate });
        if (soft) {
            plan.transient = null;
            plan.attack = Math.max(plan.attack, SOFT_MALLET_ATTACK_SEC);
        }
        if (this.engine.softened && !whole) plan.attack = Math.max(plan.attack, SOFTEN_BELL_ATTACK_SEC);
        const { voice, nodes } = this._voiceGain(sink, gain, lp);
        const sources = [];
        for (const partial of plan.partials) {
            const env = ctx.createGain();
            env.gain.setValueAtTime(0, t);
            env.gain.linearRampToValueAtTime(partial.gain / partial.freqs.length, t + plan.attack);
            env.gain.setTargetAtTime(0, t + plan.attack, partial.t60 / 6.91);
            env.connect(voice);
            nodes.push(env);
            const stopAt = t + plan.attack + 1.1 * partial.t60 + 0.05;
            for (const freq of partial.freqs) {
                const osc = ctx.createOscillator();
                osc.frequency.value = freq;
                osc.connect(env);
                osc.start(t);
                osc.stop(stopAt);
                sources.push(osc);
                nodes.push(osc);
            }
        }
        const bursts = [];
        if (plan.transient) bursts.push({ ...plan.transient, type: 'bandpass' });
        if (plan.thud) bursts.push({ hz: plan.thud.lp, q: 0.7, dur: plan.thud.dur, gain: plan.thud.gain, type: 'lowpass' });
        this._noiseBursts(t, voice, bursts, sources, nodes);
        this._track(sink, t, voice, sources, nodes);
    }

    // Filtered noise bursts at `t`, all from one pool grain read for the
    // longest of them (placed at its real start for its real length:
    // NoisePool.reserveOneShot), so a strike takes one read of the pool.
    // Each: 0 → gain in 0.5 ms, then a fall with τ = dur / 3.
    _noiseBursts(t, into, bursts, sources, nodes) {
        if (!bursts.length) return;
        const stop = t + Math.max(...bursts.map(b => b.dur)) * 6 + 0.02;
        const src = this._noiseGrain(t, stop);
        if (!src) return;
        const ctx = this.engine.context;
        for (const { hz, q, dur, gain, type } of bursts) {
            const filter = makeFilter(ctx, type, hz, { q });
            const env = ctx.createGain();
            env.gain.setValueAtTime(0, t);
            env.gain.linearRampToValueAtTime(gain, t + 0.0005);
            env.gain.setTargetAtTime(0, t + 0.0005, dur / 3);
            src.connect(filter).connect(env).connect(into);
            nodes.push(filter, env);
        }
        src.start(t);
        src.stop(stop);
        sources.push(src);
        nodes.push(src);
    }

    // A white-noise grain read from `t` until `stop`, placed by the pool
    // ≥ 5 s from every live lane for its whole read; null without a pool.
    _noiseGrain(t, stop) {
        const ctx = this.engine.context;
        return this.engine.noisePool?.reserveOneShot(ctx, 'white', stop - t, { at: t }) ?? null;
    }

    // A short sine mode: 1 ms attack, fall to silence with T60.
    _mode(t, into, hz, gain, t60, sources, nodes) {
        const ctx = this.engine.context;
        const osc = ctx.createOscillator();
        osc.frequency.value = hz;
        const env = ctx.createGain();
        env.gain.setValueAtTime(0, t);
        env.gain.linearRampToValueAtTime(gain, t + 0.001);
        env.gain.setTargetAtTime(0, t + 0.001, t60 / 6.91);
        osc.connect(env).connect(into);
        osc.start(t);
        osc.stop(t + 0.001 + 1.1 * t60 + 0.02);
        sources.push(osc);
        nodes.push(osc, env);
    }

    // Escapement tick: a steel click and a 25 ms wooden A5 body. No bell partials.
    _tick(sink, t, gain) {
        const { voice, nodes } = this._voiceGain(sink, gain);
        const sources = [];
        this._noiseBursts(t, voice, [{ ...ESCAPEMENT.click, type: 'bandpass' }], sources, nodes);
        this._mode(t, voice, noteHz(ESCAPEMENT.bodySemi), ESCAPEMENT.bodyGain, ESCAPEMENT.bodyT60, sources, nodes);
        this._track(sink, t, voice, sources, nodes);
    }

    // The watchtower horn (L4), only under a call: A2 + E3 saws, low-passed,
    // a 1.4 s swell from the first note. Its fifth drops out rather than
    // clash with the band's chord.
    _horn(sink, t, voices) {
        const ctx = this.engine.context;
        const { voice, nodes } = this._voiceGain(sink, G.horn, HORN.lp);
        const sources = [];
        for (const [semi, g, detune] of voices) {
            const osc = ctx.createOscillator();
            osc.type = 'sawtooth';
            osc.frequency.value = noteHz(semi) * detune;
            const env = ctx.createGain();
            env.gain.setValueAtTime(0, t);
            env.gain.linearRampToValueAtTime(g, t + HORN.rise);
            env.gain.setValueAtTime(g, t + HORN.hold);
            env.gain.linearRampToValueAtTime(0, t + HORN.end);
            osc.connect(env).connect(voice);
            osc.start(t);
            osc.stop(t + HORN.end + 0.05);
            sources.push(osc);
            nodes.push(osc, env);
        }
        this._track(sink, t, voice, sources, nodes);
    }

    // Filtered noise swept from `fromHz` to `toHz` over `sec`, rising to its
    // peak at `peakAt` and falling linearly to silence at the sweep's end:
    // the lantern going out.
    _sweep(sink, t, { fromHz, toHz, q, sec }, gain, { peakAt }) {
        const end = t + Math.max(sec, peakAt + 0.06);
        const src = this._noiseGrain(t, end + 0.02);
        if (!src) return;
        const ctx = this.engine.context;
        const { voice, nodes } = this._voiceGain(sink, gain);
        const filter = makeFilter(ctx, 'bandpass', fromHz, { q });
        filter.frequency.setValueAtTime(fromHz, t);
        filter.frequency.exponentialRampToValueAtTime(toHz, t + sec);
        const env = ctx.createGain();
        env.gain.setValueAtTime(0, t);
        env.gain.linearRampToValueAtTime(1, t + peakAt);
        env.gain.linearRampToValueAtTime(0, end);
        src.connect(filter).connect(env).connect(voice);
        src.start(t);
        src.stop(end + 0.02);
        nodes.push(src, filter, env);
        this._track(sink, t, voice, [src], nodes);
    }

    // One read of the pre-duck bed at schedule time (S3). Urgent trims taken
    // over a known bed are remembered for a wake that has none to read. The
    // ladder takes its trim once, at entry, and holds it (`heldTrimDb`).
    _levelDb(kind, cue) {
        if (kind === 'reminder' && Number.isFinite(cue.heldTrimDb)) return cue.heldTrimDb;
        const lane = LEVEL_LANE[voiceKind(kind, cue)];
        const voice = VOICE_REGISTRY[`cue.${voiceKind(kind, cue)}`];
        const urgent = isUrgentLevelLane(lane);
        const bedLufs = this.engine.bedLoudness();
        const now = monotonicNow();
        if (urgent) this._urgentTrims = this._urgentTrims.filter(entry => now - entry.at < URGENT_TRIM_MEMORY_MS);
        const trimDb = cueTrimDb({
            lane,
            nominalLufsM: voice?.nominalLufsM,
            plr: voice?.plr,
            bedLufs,
            recentUrgentTrims: this._urgentTrims.map(entry => entry.trimDb),
            bed: bedContextFor(cue),
        });
        if (urgent && Number.isFinite(bedLufs)) this._urgentTrims.push({ at: now, trimDb });
        return trimDb;
    }

    // The bed yields from the first note to the last note + its hold. A cue
    // withdrawn before its first note sounds withdraws its duck with it, so
    // the bed never dips for a cue that did not play.
    _duck(kind, lane, cue, t, offsetsMs, cancels) {
        const table = duckDepthsFor(kind, lane, cue);
        if (!table) return;
        const light = table !== DUCK_DEPTHS.urgent;
        const depths = this.engine.softened && !isNeedsYouCall(kind, cue) ? softenedDepths(table) : table;
        const from = t + (offsetsMs[0] || 0) / 1000;
        const hold = light ? LIGHT_DUCK_HOLD_SEC : DUCK_HOLD_AFTER_LAST_NOTE_SEC;
        const until = t + (offsetsMs[offsetsMs.length - 1] || 0) / 1000 + hold;
        const token = this.engine.duck(light
            ? { from, until, depths, release: LIGHT_DUCK_RELEASE_SEC }
            : { from, until, depths });
        cancels.push(() => {
            if (this.engine.now() < from) token?.cancel?.();
        });
    }

    // A ceremony that absorbed an announced aggregate names it in `replaces`
    // (its caption identity plus the count it keeps), so the caption surface
    // swaps the aggregate's caption for the ceremony instead of stacking both.
    // The digest is sound-only: its caption is the digest toast.
    _emitCue(cue = {}) {
        const { kind, eventKind = kind, lane, agentId = null, label = null, replaces = null } = cue;
        const at = Date.now();
        this.lastCue = { kind: eventKind, lane, at };
        const payload = {
            kind: eventKind,
            agentId: agentId ?? null,
            label: String(label || CUE_LABELS[kind] || kind),
            at,
        };
        for (const field of CAPTION_FIELDS) {
            if (cue[field] !== undefined) payload[field] = cue[field];
        }
        if (kind === 'digest') payload.soundOnly = true;
        if (replaces) payload.replaces = replaces;
        eventBus.emit(EVENTS.AUDIO_CUE_PLAYED, payload);
        return true;
    }
}
