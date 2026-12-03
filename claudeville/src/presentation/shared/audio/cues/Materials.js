// The struck material palette (plan 3.1, S1; CUE-2, SOTA-5). Pure data and
// pure maths: CueKit turns a recipe into nodes, the tests read the same rows.
//
// A recipe is a modal strike: partial rows `[ratio, relGain, t60Frac,
// doubletCents]` — an oscillator at f0·ratio whose envelope rises linearly in
// `attack` to relGain and falls with T60 = D · t60Frac · Dmul; `doubletCents`
// > 0 splits the row into two sines at ±cents (a slow bloom), `doubletHz`
// (by row index) splits by ±Hz instead (a crack's roughness). `strike` is the
// transient: band-passed noise (`rel` puts its centre at f0·rel), `thud` a
// low-passed knock under it. `lp` is the voice low-pass (0 = none).
//
const freezeRows = rows => Object.freeze(rows.map(row => Object.freeze([...row])));

function recipe({ D, attack, lp = 0, partials, doubletHz = null, strike = null, thud = null }) {
    return Object.freeze({
        D,
        attack,
        lp,
        partials: freezeRows(partials),
        doubletHz: doubletHz ? Object.freeze({ ...doubletHz }) : null,
        strike: strike ? Object.freeze({ ...strike }) : null,
        thud: thud ? Object.freeze({ ...thud }) : null,
    });
}

export const RECIPES = Object.freeze({
    // The base for the awakening's day and night bell.
    chime: recipe({
        D: 1.4, attack: 0.004, lp: 3200,
        partials: [[1, 1.0, 1.0, 1.2], [2.0, 0.12, 0.6, 0], [3.0, 0.18, 0.45, 1.5], [4.2, 0.05, 0.25, 0]],
        strike: { hz: 1500, q: 0.7, dur: 0.005, gain: 0.045 },
    }),
    // Needs-you only: bright bronze handbell, hard clapper, long ring, dry.
    handbell: recipe({
        D: 2.2, attack: 0.0015, lp: 0,
        partials: [[1, 1.0, 1.0, 1.5], [2.0, 0.30, 0.7, 0], [3.0, 0.45, 0.5, 2.0], [4.2, 0.18, 0.3, 0], [5.4, 0.08, 0.18, 0], [6.8, 0.04, 0.1, 0]],
        strike: { hz: 3200, q: 1.8, dur: 0.003, gain: 0.12 },
    }),
    // Error: cracked minor-third bell. Prime split ±3.5 Hz (7 Hz beating),
    // nominal ±5 Hz; a soft fracture of noise on the attack. Its weight sits
    // in the nominal and the upper partials, so a low bell still clears the
    // 0.5–4 kHz band over music (S2 band rule).
    cracked: recipe({
        D: 4.0, attack: 0.002, lp: 3200,
        partials: [[0.5, 0.1, 0.9, 0], [1, 0.35, 0.9, 0], [1.2, 0.3, 0.6, 0], [1.5, 0.2, 0.5, 0], [2, 0.9, 0.8, 0], [3, 0.7, 0.6, 0], [4, 0.3, 0.6, 0], [5, 0.2, 0.4, 0]],
        doubletHz: { 1: 3.5, 4: 5 },
        strike: { hz: 2200, q: 3, dur: 0.08, gain: 0.04 },
    }),
    oak: recipe({
        D: 0.18, attack: 0.001, lp: 3000,
        partials: [[1, 1.0, 1.0, 0], [2.52, 0.35, 0.45, 0], [4.1, 0.12, 0.25, 0]],
        strike: { hz: 2000, q: 1, dur: 0.003, gain: 0.35 },
    }),
});

export const MATERIALS = Object.freeze(Object.keys(RECIPES));

export function material(name) {
    const found = RECIPES[name];
    if (!found) throw new RangeError(`Unknown material: ${name}`);
    return found;
}

export const ESCAPEMENT = Object.freeze({
    // Narrow (SIG-1: Q 8): a muted steel click, no bright clapper.
    click: Object.freeze({ hz: 1600, q: 8, dur: 0.006, gain: 0.4 }),
    bodySemi: 12, // A5, a 25 ms wooden body
    bodyGain: 0.9,
    bodyT60: 0.4,
    // The ritardando is in the timing; the level falls only a little.
    levels: Object.freeze([1, 0.9, 0.8]),
    air: 0.08,
});
export const HORN = Object.freeze({
    // A2 + E3 + a detuned A2, sawtooth, low-passed; a 1.4 s swell.
    voices: Object.freeze([Object.freeze([-24, 1, 1]), Object.freeze([-17, 0.6, 1]), Object.freeze([-24, 0.5, 1.004])]),
    lp: 700,
    rise: 0.45,
    hold: 0.9,
    end: 1.4,
});
export const LANTERN_OUT = Object.freeze({ fromHz: 2000, toHz: 300, q: 1.2, sec: 0.7 });

// Prime-partial peak gains per material at the 0.72 cue stage (palette `G`).
// Registry nominals (Loudness.js) are measured with these.
export const LEVELS = Object.freeze({
    chime: 0.050, handbell: 0.063, cracked: 0.100,
    oak: 0.060, tick: 0.115, horn: 0.008, lantern: 0.05,
});

function bellMetal(tierce) {
    return recipe({
        ...RECIPES.chime,
        partials: [[0.5, 0.22, 1.0, 1.0], [1, 1.0, 1.0, 1.2], [tierce, 0.18, 0.4, 0], [2.0, 0.12, 0.6, 0], [3.0, 0.18, 0.45, 1.5]],
    });
}

const AWAKEN_DAY_BELL = bellMetal(1.25);
const AWAKEN_NIGHT_BELL = bellMetal(1.2);

export function awakenBell(phase) {
    return phase === 'night' ? AWAKEN_NIGHT_BELL : AWAKEN_DAY_BELL;
}

/**
 * One strike of `r` at fundamental `f0`, as oscillator rows: each partial's
 * frequencies (two for a doublet), its peak gain relative to the prime and
 * its T60. Partials at or above sampleRate / 2.2 are dropped. `endSec` is how
 * long after the strike the last partial is ≥ 66 dB down (1.1 · T60).
 */
export function strikePlan(r, f0, { Dmul = 1, sampleRate = 48000 } = {}) {
    const D = r.D * Dmul;
    const partials = [];
    let endSec = 0;
    r.partials.forEach(([ratio, gain, t60Frac, cents], index) => {
        const t60 = Math.max(0.02, D * t60Frac);
        const centre = f0 * ratio;
        const splitHz = r.doubletHz?.[index];
        const freqs = splitHz
            ? [centre - splitHz, centre + splitHz]
            : cents > 0
                ? [centre * Math.pow(2, -cents / 1200), centre * Math.pow(2, cents / 1200)]
                : [centre];
        const audible = freqs.filter(hz => hz > 0 && hz < sampleRate / 2.2);
        if (!audible.length) return;
        partials.push({ ratio, freqs: audible, gain, t60 });
        endSec = Math.max(endSec, r.attack + 1.1 * t60);
    });
    const transient = r.strike
        ? { hz: r.strike.rel ? f0 * r.strike.rel : r.strike.hz, q: r.strike.q, dur: r.strike.dur, gain: r.strike.gain }
        : null;
    if (transient) endSec = Math.max(endSec, transient.dur * 6);
    if (r.thud) endSec = Math.max(endSec, r.thud.dur * 6);
    return { attack: r.attack, lp: r.lp, partials, transient, thud: r.thud, endSec };
}
