// The loudness contract (plan S2, C-MIX-7): one table read by the engine's
// meters and by the audio probe, so a level claim is always measured against
// the same numbers. Pure data; importable from Node as well as the browser.
//
// Units: LUFS / LU are ITU-R BS.1770-4 (K-weighted, gated for -I); every
// target is measured at the engine output at the default slider unless a
// field says otherwise. "A" is the Anchor A scene below.

// Gain (dB) on the program sum that makes Anchor A true on the current bed.
// Applied twice in the master (S3): on the bed sum and on the cue sum, so a
// cue keeps the level relation it was measured with. Re-measured and the
// probe re-baselined at the end of Waves 1, 4 and 6.
// Wave 4 (the world stratum: sea + wind + birds, the day arc): the
// virtual-clock anchor scene (scripts/audio/lib/scenes.mjs `anchor`: seed
// 0x5eed, July day progress 0.5, clear, 4 working + 1 idle, hum and music
// trims at step 0, standard volume step 6, worklet limiter; LUFS-I over the
// 60 s after a 10 s warmup, `node scripts/audio/probe.mjs --only scenes`)
// read −36.8 LUFS-I at 27.9 dB with the sea in (sea A − 4.2, wind A − 2.6,
// birds A − 4.7 alone); 26.7 dB makes it −38.0.
export const PROGRAM_TRIM_DB = 26.7;

// Slider law (UX-8, S2 "Slider semantics"): steps 0-10, 0 = off.
// Master volume: 3.6 dB per step, step 10 = unity, the last gain before the
// fade (after the limiter), so a step changes level only.
const VOLUME_STEP_DB = 3.6;
export const STANDARD_VOLUME_STEP = 6;

function stepGain(step, dbPerStep) {
    const s = Math.max(0, Math.min(10, Math.round(Number(step))));
    if (!Number.isFinite(s) || s === 0) return 0;
    return Math.pow(10, (s - 10) * dbPerStep / 20);
}

export function volumeStepGain(step) {
    return stepGain(step, VOLUME_STEP_DB);
}

// Note-timed duck depths in dB on the music bus.
export const DUCK_DEPTHS = Object.freeze({
    townBand: Object.freeze({ music: -2 }),
    urgent: Object.freeze({ music: -9 }),
});
// Total ducked time per bus, as a fraction of an hour (C-MIX-5).
export const DUCKED_TIME_BUDGET = 0.05;

// Scene-keyed targets, keyed to the probe's named scenes. Relative fields
// name their reference in the key: `overA` is LU over Anchor A's LUFS-I,
// `overBed` is LU over the scene's bed.
export const LOUDNESS_TARGETS = Object.freeze({
    // Town band. The band stem's ST max excludes cues: a needs-you over the
    // band is meant to lift the program ST max past it.
    townBand: Object.freeze({ lufsI: -31, toleranceLu: 1, bandStemStMax: -28 }),
    // At full slider.
    ceiling: Object.freeze({ truePeakDbtp: -1, urgentGrMaxDb: 3 }),
});

// The program limiter's sample ceiling (dBFS). The worklet detects sample
// peaks, not true peaks; 0.5 dB under the −1 dBTP ceiling above covers the
// inter-sample overshoot of a worst-case burst (the probe's +14 dBFS limiter
// unit read −0.64 dBTP at a −1 dBFS sample ceiling). The no-AudioWorklet
// fallback (emergency path only) is not bound by this: its true peak can
// pass −1 dBTP.
export const LIMITER_CEILING_DBFS = -1.5;

// Audibility lane windows: LU of the cue over the `bedWindowSec` of bed
// before it. Per bed context a lane has `min` and/or `max`; `ceiling` caps
// every context. A cue received over silence is exempt from its ceiling
// (the trim never pulls it below 0 dB) and is gated only by the limiter GR.
export const AUDIBILITY_WINDOWS = Object.freeze({
    bedWindowSec: 3,
    lanes: Object.freeze({
        needsYou: Object.freeze({
            village: Object.freeze({ min: 10 }),
            music: Object.freeze({ min: 8 }),
            ceiling: 12,
        }),
        error: Object.freeze({
            village: Object.freeze({ min: 8 }),
            music: Object.freeze({ min: 6 }),
            ceiling: 12,
        }),
        limit: Object.freeze({
            village: Object.freeze({ min: 6 }),
            music: Object.freeze({ min: 4 }),
            ceiling: 10,
        }),
        routine: Object.freeze({
            village: Object.freeze({ min: 3, max: 6 }),
            music: Object.freeze({ min: 3, max: 6 }),
        }),
        // Also at least 3 LU under the routine cue it accompanies.
        outcomeMinor: Object.freeze({
            village: Object.freeze({ min: 0, max: 3 }),
            // Town band only (Village music is off the bed during cues): a knock may sit 1 LU under the band.
            music: Object.freeze({ min: -1, max: 3 }),
            underRoutineLu: 3,
        }),
        outcomeMedium: Object.freeze({
            village: Object.freeze({ min: 3, max: 6 }),
            music: Object.freeze({ min: 3, max: 6 }),
        }),
        // Release; one active globally.
        outcomeMajor: Object.freeze({
            village: Object.freeze({ min: 4, max: 8 }),
            music: Object.freeze({ min: 4, max: 8 }),
        }),
        // Hour chime, aurora, link cues, the return digest.
        scenery: Object.freeze({
            village: Object.freeze({ min: 0, max: 5 }),
            music: Object.freeze({ min: 0, max: 5 }),
        }),
    }),
    // Urgent cues (needs-you, error) also need spectral room, not just LU.
    urgentBandRule: Object.freeze({
        // Over music: 0.5-4 kHz energy in [t, t + 1.2 s] vs [t - 3 s, t).
        overMusic: Object.freeze({ bandHz: Object.freeze([500, 4000]), afterSec: 1.2, beforeSec: 3, minRiseDb: 6 }),
        // Over non-music beds: at least two third-octave bands rise by 6 dB.
        overBed: Object.freeze({ thirdOctaveBands: 2, minRiseDb: 6 }),
    }),
});

// Voice registry: every cue, grain and musical voice declares its raw
// nominal loudness so trims and the probe can predict where it lands.
// Shape: { [voiceId]: { nominalLufsM, plr } }
//   voiceId       stable id, e.g. 'cue.needsYou', 'work.forge.anvil', 'music.isle.lead'
//   nominalLufsM  momentary max (LUFS-M) of one voice render at unit gain,
//                 pre-trim, in the bedLoudness() domain: at the bus stage,
//                 before PROGRAM_TRIM, fade and volume
//   plr           peak-to-loudness ratio (dB): sample peak dBFS minus nominalLufsM; null until measured
// Cue nominals are measured at the cue bus input, with the 0.72 stage and
// without Island Air. Summons uses the L1 ship's bell; reminders keep their
// family's trim. Distress and limit use their in-context PLRs for the cap.
export const VOICE_REGISTRY = Object.freeze({
    'cue.summons': Object.freeze({ nominalLufsM: -39.8, plr: 7.7 }),
    'cue.distress': Object.freeze({ nominalLufsM: -40.2, plr: 9.8 }),
    'cue.limit': Object.freeze({ nominalLufsM: -44.0, plr: 10.1 }),
    'cue.linkLost': Object.freeze({ nominalLufsM: -40.1, plr: 15.1 }),
    // Wave 7: the awakening (a two-mode latch + two soft-mallet bells, trim
    // 0), 14.2 LU under the L1 needs-you call in one offline render (M-max
    // −27.9 vs −13.7 at volume step 10; PLR 8.8).
    'cue.awaken': Object.freeze({ nominalLufsM: -54.0, plr: 8.8 }),
    // Wave 6 music instruments (music/Instruments.js, 6.1): one note at vel 1
    // and gainDb 0 (lead voices A4; counter, engine, harp and pad A3; bass voices
    // and the tom A2; two beats at 84 bpm; a brushes note that long is a
    // swish), mono placed centre at equal power, all bakes resident, seed 1.
    // Every instrument's level is calibrated so its role phrase (a lead
    // line, a counter line, a walking bass, eighth-note engine, a harp
    // arpeggio, whole-note pad, a four-bar percussion pattern) reads
    // INSTRUMENT_REFERENCE_LUFS (−36.9 LUFS-I, today's chip lead) ± 0.2 LU,
    // so a seat's dB fader is its stem level re the lead (MUSL-2).
    'music.whistle': Object.freeze({ nominalLufsM: -36.3, plr: 1.2 }),
    'music.lute': Object.freeze({ nominalLufsM: -35.8, plr: 10.5 }),
    'music.harp': Object.freeze({ nominalLufsM: -34.3, plr: 4.8 }),
    'music.upright': Object.freeze({ nominalLufsM: -33.7, plr: 8.1 }),
    'music.marimba': Object.freeze({ nominalLufsM: -37.3, plr: 8.5 }),
    'music.musicBox': Object.freeze({ nominalLufsM: -34.7, plr: 3.3 }),
    'music.fiddle': Object.freeze({ nominalLufsM: -36.2, plr: 0.8 }),
    'music.concertina': Object.freeze({ nominalLufsM: -35.4, plr: 3.1 }),
    'music.dulcimer': Object.freeze({ nominalLufsM: -36.5, plr: 13.2 }),
    'music.hurdyGurdy': Object.freeze({ nominalLufsM: -34.6, plr: 2.0 }),
    'music.shawm': Object.freeze({ nominalLufsM: -36.7, plr: 2.0 }),
    'music.cittern': Object.freeze({ nominalLufsM: -36.9, plr: 12.5 }),
    'music.brushes': Object.freeze({ nominalLufsM: -32.2, plr: 6.2 }),
    'music.brush': Object.freeze({ nominalLufsM: -36.8, plr: 20.2 }),
    'music.shaker': Object.freeze({ nominalLufsM: -35.1, plr: 15.4 }),
    'music.lowTom': Object.freeze({ nominalLufsM: -34.7, plr: 13.8 }),
    'music.rim': Object.freeze({ nominalLufsM: -36.6, plr: 20.8 }),
    'music.bodhran': Object.freeze({ nominalLufsM: -38.2, plr: 14.0 }),
    'music.stomp': Object.freeze({ nominalLufsM: -35.6, plr: 16.0 }),
    'music.tambourine': Object.freeze({ nominalLufsM: -35.1, plr: 16.5 }),
});

// Memory table (S8): resident AudioBuffer bytes per SampleBank client
// (length × channels × 4), MiB-based. The noise pool counts under `noise`
// although it is built by the engine, not baked. Rates are each client's
// planned bake rate; a client may store a band-limited colour lower.
const MIB = 1024 * 1024;
export const MEMORY_BUDGET = Object.freeze({
    totalBytes: 32 * MIB,
    air: 1.5 * MIB,        // Island Air IRs (2), 48 kHz
    noise: 8 * MIB,        // noise buffer pool, ≤ 48 kHz
    music: 10 * MIB,       // music instruments (6.1), 12–24 kHz (every bake resident ≈ 9.4 MiB)
    cueStrikes: 2 * MIB,   // optional; the node path is the default, 48 kHz
});
