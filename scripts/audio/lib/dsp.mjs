// Small DSP kernels shared by the metric libraries (pure Node): an in-place
// radix-2 FFT, RBJ biquads run over a whole signal, the mid channel and the
// biquad magnitude response.

const fftCache = new Map();
export function fftPlan(n) {
    let plan = fftCache.get(n);
    if (plan) return plan;
    const levels = Math.log2(n);
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
        let r = 0;
        for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
        rev[i] = r;
    }
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = -Math.sin(2 * Math.PI * i / n); }
    const window = hann(n);
    let wsum = 0, w2sum = 0;
    for (let i = 0; i < n; i++) { wsum += window[i]; w2sum += window[i] * window[i]; }
    plan = { n, rev, cos, sin, window, wsum, w2sum, re: new Float64Array(n), im: new Float64Array(n), mag2: new Float64Array(n / 2 + 1) };
    fftCache.set(n, plan);
    return plan;
}

// Windowed power spectrum |X_k|^2 (k = 0..n/2) of x[start .. start+n) (zero padded).
export function powerSpectrum(x, start, plan) {
    const { n, rev, window, re, im, mag2 } = plan;
    for (let i = 0; i < n; i++) {
        const j = start + i;
        re[rev[i]] = (j >= 0 && j < x.length ? x[j] : 0) * window[i];
        im[rev[i]] = 0;
    }
    transform(re, im, plan);
    for (let k = 0; k <= n / 2; k++) mag2[k] = re[k] * re[k] + im[k] * im[k];
    return mag2;
}

// Inputs are already in bit-reversed order.
function transform(re, im, { n, cos, sin }, inverse = false) {
    const direction = inverse ? -1 : 1;
    for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = n / size;
        for (let i = 0; i < n; i += size) {
            for (let j = 0, k = 0; j < half; j++, k += step) {
                const a = i + j, b = a + half;
                const tr = re[b] * cos[k] - im[b] * (direction * sin[k]);
                const ti = re[b] * (direction * sin[k]) + im[b] * cos[k];
                re[b] = re[a] - tr; im[b] = im[a] - ti;
                re[a] += tr; im[a] += ti;
            }
        }
    }
}

export function fft(re, im, inverse = false) {
    const plan = fftPlan(re.length);
    for (let i = 0; i < plan.n; i++) {
        const j = plan.rev[i];
        if (i < j) {
            [re[i], re[j]] = [re[j], re[i]];
            [im[i], im[j]] = [im[j], im[i]];
        }
    }
    transform(re, im, plan, inverse);
    if (inverse) for (let i = 0; i < plan.n; i++) { re[i] /= plan.n; im[i] /= plan.n; }
}

export function hann(n) {
    const w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
    return w;
}

// RBJ biquad over a whole signal. type: 'lp' | 'hp' | 'bp' (0 dB peak).
export function biquad(x, type, f0, fs, Q = Math.SQRT1_2) {
    const w = 2 * Math.PI * f0 / fs;
    const c = Math.cos(w);
    const a = Math.sin(w) / (2 * Q);
    let b0;
    let b1;
    let b2;
    if (type === 'hp') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; }
    else if (type === 'lp') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; }
    else if (type === 'bp') { b0 = a; b1 = 0; b2 = -a; }
    else throw new Error(`biquad type ${type}`);
    const a0 = 1 + a;
    const a1 = -2 * c;
    const a2 = 1 - a;
    return filterBiquad(x, [b0, b1, b2, a1, a2], a0);
}

export function filterBiquad(x, [b0, b1, b2, a1, a2], a0 = 1) {
    const y = new Float64Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
        const v = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
        x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
    }
    return y;
}

export function midOf(L, R, ArrayType = Float64Array) {
    const m = new ArrayType(L.length);
    for (let i = 0; i < L.length; i++) m[i] = 0.5 * (L[i] + R[i]);
    return m;
}

// |H(e^jw)|² of a normalised biquad [b0, b1, b2, a1, a2].
export function biquadMag2([b0, b1, b2, a1, a2], w) {
    const c1 = Math.cos(w);
    const s1 = Math.sin(w);
    const c2 = Math.cos(2 * w);
    const s2 = Math.sin(2 * w);
    const nr = b0 + b1 * c1 + b2 * c2;
    const ni = -(b1 * s1 + b2 * s2);
    const dr = 1 + a1 * c1 + a2 * c2;
    const di = -(a1 * s1 + a2 * s2);
    return (nr * nr + ni * ni) / (dr * dr + di * di);
}

// Welch PSD summed over the given channels, Hann `n`, `overlap` hop fraction.
export function welch(channels, { n = 8192, hop = n / 2, start = 0, end = channels[0].length } = {}) {
    const psd = new Float64Array(n / 2 + 1);
    const win = hann(n);
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    let frames = 0;
    for (let s = Math.max(0, start); s + n <= end; s += hop) {
        for (const ch of channels) {
            for (let i = 0; i < n; i++) { re[i] = ch[s + i] * win[i]; im[i] = 0; }
            fft(re, im);
            for (let k = 0; k <= n / 2; k++) psd[k] += re[k] * re[k] + im[k] * im[k];
        }
        frames++;
    }
    for (let k = 0; k <= n / 2; k++) psd[k] /= Math.max(1, frames);
    return psd;
}

export const round = (x, d = 1) => (Number.isFinite(x) ? Number(x.toFixed(d)) : null);

export function sliceStereo({ L, R }, sampleRate, from, to) {
    const start = Math.max(0, Math.round(from * sampleRate));
    const end = Math.min(L.length, Math.round(to * sampleRate));
    return { L: L.subarray(start, end), R: R.subarray(start, end) };
}
