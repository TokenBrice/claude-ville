import {
    EVENSONG_BARS,
    EVENSONG_BEATS_PER_BAR,
    EVENSONG_BPM,
    EVENSONG_CLOSE_LEAP_SEMIS,
    EVENSONG_DAY_BARS,
    EVENSONG_GAIN_DB,
    EVENSONG_MAX_LEAP_STEPS,
    EVENSONG_MAX_NOTES_PER_BAR,
    EVENSONG_VOICES,
    isForbiddenSamePitchPair,
    normalizeEvensongKey,
    pentatonicScaleInRange,
} from '../../../claudeville/src/presentation/shared/audio/bgm/Evensong.js';
import { CHORDS, RANGES } from '../../../claudeville/src/presentation/shared/audio/bgm/ScoreKit.js';

const EPS = 1e-6;

function voiceTimeline(notes) {
    const out = [];
    let at = 0;
    for (const entry of notes || []) {
        const [pitch, beats] = entry;
        if (pitch != null) out.push({ start: at, dur: beats, pitch });
        at += beats;
    }
    return { line: out, total: at };
}

function checkBarAlignment(notes, expectedBars, beatsPerBar, label, errors) {
    const expectedTotal = expectedBars * beatsPerBar;
    let at = 0;
    const barSums = new Array(expectedBars).fill(0);
    for (let i = 0; i < notes.length; i++) {
        const entry = notes[i];
        if (!Array.isArray(entry) || entry.length < 2) {
            errors.push(`${label}: malformed note entry at index ${i}`);
            continue;
        }
        const [, beats] = entry;
        if (!(typeof beats === 'number' && Number.isFinite(beats) && beats > 0)) {
            errors.push(`${label}: non-positive duration ${beats} at beat ${at}`);
            continue;
        }
        const startBar = Math.floor(at / beatsPerBar + EPS);
        const end = at + beats;
        const endBar = Math.floor((end - EPS) / beatsPerBar);
        if (startBar !== endBar) {
            errors.push(`${label}: note crosses bar line at beat ${at} (dur ${beats})`);
        } else if (startBar >= 0 && startBar < expectedBars) {
            barSums[startBar] += beats;
        }
        at = end;
    }
    if (Math.abs(at - expectedTotal) > EPS) {
        errors.push(`${label}: total duration ${at} beats, expected ${expectedTotal}`);
    }
    for (let b = 0; b < expectedBars; b++) {
        if (Math.abs(barSums[b] - beatsPerBar) > EPS) {
            errors.push(`${label}: bar ${b + 1} sums to ${barSums[b]} beats, expected ${beatsPerBar}`);
        }
    }
}

/**
 * Validate every Evensong grammar invariant (spec §5.5):
 *   - zero quick same-pitch pairs in every melodic voice
 *   - every lead note inside the lead voice's playable range
 *   - at most 4 notes per bar in bars 1–14
 *   - zero consecutive melodic leaps exceeding 2 scale steps in bars 1–14,
 *     and none over 5 semitones inside the close or from bar 14 into it
 *   - exact bar durations (4 beats per bar across all 16 bars, total 64 beats)
 *   - zero percussion voices, -3 dB trim metadata
 * Returns `{ ok, errors }`.
 */
export function validateEvensongGrammar(score) {
    const errors = [];
    if (!score || typeof score !== 'object') {
        return { ok: false, errors: ['score must be an object'] };
    }

    const bpm = Number(score.bpm);
    const bpb = Number(score.beatsPerBar);
    if (bpm !== EVENSONG_BPM) errors.push(`bpm is ${score.bpm}, expected ${EVENSONG_BPM}`);
    if (bpb !== EVENSONG_BEATS_PER_BAR) errors.push(`beatsPerBar is ${score.beatsPerBar}, expected ${EVENSONG_BEATS_PER_BAR}`);

    // Band metadata: lead, bass, engine ONLY, -3 dB trim, zero percussion.
    const voices = Array.isArray(score.voices) ? score.voices : [];
    const forbiddenPerc = voices.filter(v => v === 'percussion' || v === 'groove');
    if (forbiddenPerc.length) errors.push(`percussion voices forbidden: ${forbiddenPerc.join(', ')}`);
    if (score.percussion != null) errors.push('score.percussion must be null');
    if (
        voices.length !== EVENSONG_VOICES.length
        || !EVENSONG_VOICES.every(v => voices.includes(v))
    ) {
        errors.push(`voices must be exactly [${EVENSONG_VOICES.join(', ')}], got [${voices.join(', ')}]`);
    }
    if (score.gainDb !== EVENSONG_GAIN_DB) {
        errors.push(`gainDb is ${score.gainDb}, expected ${EVENSONG_GAIN_DB}`);
    }

    // Chords check (16 bars, all valid ScoreKit chords).
    if (!Array.isArray(score.chords) || score.chords.length !== EVENSONG_BARS) {
        errors.push(`chords length is ${score.chords?.length}, expected ${EVENSONG_BARS}`);
    } else {
        score.chords.forEach((entry, bar) => {
            const parts = Array.isArray(entry) ? entry : [entry];
            if (!parts.length) errors.push(`bar ${bar + 1}: empty chord entry`);
            for (const name of parts) {
                if (!CHORDS[name]) errors.push(`bar ${bar + 1}: unknown chord ${JSON.stringify(name)}`);
            }
        });
    }

    if (!Array.isArray(score.melody)) {
        errors.push('melody must be an array');
        return { ok: false, errors };
    }
    if (!Array.isArray(score.bass)) {
        errors.push('bass must be an array');
        return { ok: false, errors };
    }

    // Exact bar durations: 4 beats per bar across all 16 bars, total 64 beats.
    const effectiveBpb = bpb > 0 ? bpb : EVENSONG_BEATS_PER_BAR;
    checkBarAlignment(score.melody, EVENSONG_BARS, effectiveBpb, 'melody', errors);
    checkBarAlignment(score.bass, EVENSONG_BARS, effectiveBpb, 'bass', errors);
    if (Array.isArray(score.counterNotes)) {
        checkBarAlignment(score.counterNotes, EVENSONG_BARS, effectiveBpb, 'counterNotes', errors);
    }

    const normKey = normalizeEvensongKey(score.key);
    const scale = pentatonicScaleInRange(normKey);
    const scaleIndex = new Map(scale.map((semi, idx) => [semi, idx]));
    const leadLow = RANGES.lead.low;
    const leadHigh = normKey.mode === 'minor' ? RANGES.nightLeadHigh : RANGES.lead.high;

    const lead = voiceTimeline(score.melody).line;
    const low = voiceTimeline(score.bass).line;

    // Lead range check.
    for (const note of lead) {
        if (note.pitch < leadLow || note.pitch > leadHigh) {
            errors.push(`lead pitch ${note.pitch} at beat ${note.start} outside ${leadLow}..${leadHigh}`);
        }
    }
    // Bass range check.
    for (const note of low) {
        if (note.pitch < RANGES.bass.low || note.pitch > RANGES.bass.high) {
            errors.push(`bass pitch ${note.pitch} at beat ${note.start} outside ${RANGES.bass.low}..${RANGES.bass.high}`);
        }
    }

    // Quick same-pitch pairs in every melodic voice.
    const voiceLines = [['melody', lead], ['bass', low]];
    if (Array.isArray(score.counterNotes)) {
        voiceLines.push(['counterNotes', voiceTimeline(score.counterNotes).line]);
    }
    for (const [voiceName, line] of voiceLines) {
        for (let i = 1; i < line.length; i++) {
            if (isForbiddenSamePitchPair(line[i - 1], line[i], bpm > 0 ? bpm : EVENSONG_BPM)) {
                errors.push(`${voiceName}: quick same-pitch pair on ${line[i].pitch} at beat ${line[i].start}`);
            }
        }
    }

    // Bars 1–14: at most 4 notes per bar, pentatonic scale membership, and
    // consecutive leaps <= 2 pentatonic scale steps.
    const dayBeatEnd = EVENSONG_DAY_BARS * effectiveBpb;
    const perBarCounts = new Array(EVENSONG_DAY_BARS).fill(0);
    const dayLead = [];
    const closeLead = [];

    for (const note of lead) {
        if (note.start < dayBeatEnd - EPS) {
            const bar = Math.floor(note.start / effectiveBpb + EPS);
            if (bar >= 0 && bar < EVENSONG_DAY_BARS) perBarCounts[bar]++;
            dayLead.push(note);
        } else {
            closeLead.push(note);
        }
    }

    for (let bar = 0; bar < EVENSONG_DAY_BARS; bar++) {
        if (perBarCounts[bar] > EVENSONG_MAX_NOTES_PER_BAR) {
            errors.push(`bar ${bar + 1}: ${perBarCounts[bar]} notes exceeds max ${EVENSONG_MAX_NOTES_PER_BAR}`);
        }
    }

    for (let i = 0; i < dayLead.length; i++) {
        const note = dayLead[i];
        if (!scaleIndex.has(note.pitch)) {
            errors.push(`bar ${Math.floor(note.start / effectiveBpb) + 1}: pitch ${note.pitch} not in ${normKey.tonic} ${normKey.mode} pentatonic`);
            continue;
        }
        if (i > 0 && scaleIndex.has(dayLead[i - 1].pitch)) {
            const steps = Math.abs(scaleIndex.get(note.pitch) - scaleIndex.get(dayLead[i - 1].pitch));
            if (steps > EVENSONG_MAX_LEAP_STEPS) {
                errors.push(`leap of ${steps} scale steps (${dayLead[i - 1].pitch} -> ${note.pitch}) at beat ${note.start}, max ${EVENSONG_MAX_LEAP_STEPS}`);
            }
        }
    }

    // Close (bars 15–16): consecutive leaps inside the close, and the step
    // from bar 14's last note into the close's first, <= 5 semitones (the
    // span of 2 pentatonic steps; the close's degree-2 suspension is not
    // pentatonic in minor, so the close is measured in semitones).
    const lastDay = dayLead[dayLead.length - 1];
    if (lastDay && closeLead.length && Math.floor(lastDay.start / effectiveBpb + EPS) === EVENSONG_DAY_BARS - 1) {
        const semis = Math.abs(closeLead[0].pitch - lastDay.pitch);
        if (semis > EVENSONG_CLOSE_LEAP_SEMIS) {
            errors.push(`leap of ${semis} semitones from bar ${EVENSONG_DAY_BARS} into the close (${lastDay.pitch} -> ${closeLead[0].pitch}) at beat ${closeLead[0].start}`);
        }
    }
    for (let i = 1; i < closeLead.length; i++) {
        const semis = Math.abs(closeLead[i].pitch - closeLead[i - 1].pitch);
        if (semis > EVENSONG_CLOSE_LEAP_SEMIS) {
            errors.push(`close leap of ${semis} semitones (${closeLead[i - 1].pitch} -> ${closeLead[i].pitch}) at beat ${closeLead[i].start}`);
        }
    }

    return { ok: errors.length === 0, errors };
}
