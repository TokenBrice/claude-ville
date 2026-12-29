// Stereo correlation and octave-band decay of the Island Air impulse response.
import { biquad, midOf, round } from '../lib/dsp.mjs';

function icc(L, R) {
    let lr = 0;
    let ll = 0;
    let rr = 0;
    for (let i = 0; i < L.length; i++) { lr += L[i] * R[i]; ll += L[i] * L[i]; rr += R[i] * R[i]; }
    return lr / Math.sqrt(ll * rr + 1e-30);
}

// Schroeder backward integration, T20 fit (−5…−25 dB) ×3, per octave band on
// the mid channel; C80 and ICC. For impulse-response renders (S5 Island Air).
export function rt60(L, R, fs, { bands = [250, 500, 1000, 2000, 4000] } = {}) {
    const m = midOf(L, R);
    let pk = 0;
    for (const v of m) pk = Math.max(pk, Math.abs(v));
    let on = 0;
    while (on < m.length && Math.abs(m[on]) < pk * 0.01) on++;
    const out = {};
    for (const fc of bands) {
        const y = biquad(biquad(m, 'bp', fc, fs, 1.414), 'bp', fc, fs, 1.414);
        const e = new Float64Array(y.length);
        let s = 0;
        for (let i = y.length - 1; i >= on; i--) { s += y[i] * y[i]; e[i] = s; }
        const e0 = e[on];
        const db = i => 10 * Math.log10(e[i] / e0 + 1e-30);
        let i5 = on;
        while (i5 < y.length && db(i5) > -5) i5++;
        let i25 = i5;
        while (i25 < y.length && db(i25) > -25) i25++;
        let sx = 0;
        let sy = 0;
        let sxx = 0;
        let sxy = 0;
        let k = 0;
        for (let i = i5; i < i25; i += 16) { const x = i / fs; const v = db(i); sx += x; sy += v; sxx += x * x; sxy += x * v; k++; }
        const slope = (k * sxy - sx * sy) / (k * sxx - sx * sx);
        out[`t60_${fc}`] = round(-60 / slope, 2);
    }
    let early = 0;
    let late = 0;
    const c80 = on + Math.round(0.08 * fs);
    for (let i = on; i < m.length; i++) { if (i < c80) early += m[i] * m[i]; else late += m[i] * m[i]; }
    out.c80Db = round(10 * Math.log10(early / late));
    out.icc = round(icc(L, R), 3);
    return out;
}
