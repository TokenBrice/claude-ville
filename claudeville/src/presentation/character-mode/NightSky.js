// The night horizon. Coordinates along the sky run from 0 to 1. Each
// screen gets one composition, even when it spans several thousand pixels.
// The sea line is always the bottom edge. Panning changes the crop and the
// parallax offsets, never the shape or seed of a mountain or a curtain.
import { BAYER4, clamp, paddedHexToRgb01 } from '../../domain/utils/ColorMath.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import { canvasFramePreimage, canvasGradeKey } from './CanvasGrade.js';

const HEIGHT = 208;
// The air's own course colours are the reference for calendar tints. Keep
// the authored east-west variation and stardust when a key changes a stop.
export const NIGHT_AIR = Object.freeze({
    zenith: '#080c1e', upperBand: '#0d152d', midBand: '#17233f', horizon: '#263a5a', haze: '#354d78',
});
const HORIZON_RGB = paddedHexToRgb01(NIGHT_AIR.horizon);
const SHEET_DRIFT = 5 / 255;
const BLEED = 0.065;
const RIDGE_HEIGHT = 88;
const SEA_HEIGHT = 52;

function hash(x, y) {
    let v = Math.imul(x, 1597334677) ^ Math.imul(y, 3812015801);
    v = Math.imul(v ^ (v >>> 15), 2246822519);
    return ((v ^ (v >>> 13)) >>> 0) / 4294967296;
}

const mix = (a, b, t) => a + (b - a) * t;
function noise(x, seed) {
    const i = Math.floor(x), f = x - i;
    return mix(hash(i, seed), hash(i + 1, seed), f * f * (3 - 2 * f));
}

// In the Canvas and PostFx paths a second grade is applied to the completed
// scene; the reach also passes through the ground grade on both backends.
// Pre-expose directly via CanvasGrade.canvasFramePreimage so every compensated
// sheet lands on its authored night colours without a duplicate inverse curve.
export function preExpose(data, grade, { postFx = false, cache = null } = {}) {
    if (!grade) return;
    const map = cache || new Map();
    const rgb = [0, 0, 0];
    for (let i = 0; i < data.length; i += 4) {
        if (!data[i + 3]) continue;
        const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
        let packed = map.get(key);
        if (packed === undefined) {
            rgb[0] = data[i] / 255;
            rgb[1] = data[i + 1] / 255;
            rgb[2] = data[i + 2] / 255;
            const out = canvasFramePreimage(rgb, grade, { postFx });
            packed = (Math.round(clamp(out[0]) * 255) << 16)
                | (Math.round(clamp(out[1]) * 255) << 8)
                | Math.round(clamp(out[2]) * 255);
            map.set(key, packed);
        }
        data[i] = (packed >> 16) & 255;
        data[i + 1] = (packed >> 8) & 255;
        data[i + 2] = packed & 255;
    }
}

function sheet(cols, rows, paint, expose = null) {
    const canvas = document.createElement('canvas');
    canvas.width = cols;
    canvas.height = rows;
    const ctx = canvas.getContext('2d');
    const image = ctx?.createImageData?.(cols, rows);
    if (!image) { releaseCanvasBackingStore(canvas); return null; }
    paint(image.data, cols, rows);
    if (expose?.grade) preExpose(image.data, expose.grade, expose);
    ctx.putImageData(image, 0, 0);
    return canvas;
}

// A long tilted rift in the Milky Way. Split the band into broad islands
// of starlight with a dark lane, a lilac bank and blue dust on either side.
function dust(x) {
    return 0.79 - 1.1 * x + 0.09 * Math.sin(x * 7) + 0.065 * noise(x * 13, 23);
}

function paintAir(rgba, width, height, palette) {
    const shifts = Object.keys(NIGHT_AIR).map(stop => {
        const base = paddedHexToRgb01(NIGHT_AIR[stop]);
        return paddedHexToRgb01(palette[stop]).map((v, i) => Math.round(255 * (v - base[i])));
    });
    for (let x = 0; x < width; x++) {
        const u = x / width;
        const axis = dust(u);
        const bank = noise(u * 17, 9) * 0.6 + noise(u * 39, 115) * 0.4;
        const east = 0.44 + 0.56 * Math.cos(12 * u - 2.8);
        for (let y = 0, at = x * 4; y < height; y++, at += width * 4) {
            const v = y / height;
            const d = v - axis;
            let cloud = 0;
            if (Math.abs(d) < 0.35) {
                const streak = noise(u * 32 + v * 4, 311) - 0.5;
                const speckle = hash(x, y);
                const b = d + streak * 0.09 + (hash(x >> 2, y >> 2) - 0.5) * 0.041;
                const lane = Math.min(1, Math.abs(b + 0.02) * 15);
                const body = Math.max(0, 1 - Math.abs(b) * 3.4);
                cloud = body * body * (0.51 + lane * 1.1) * bank * (0.55 + 0.9 * speckle);
                if (speckle > 0.951) cloud += body * (speckle - 0.951) * 37;
            }
            // Flat courses with ordered one-cell seams. The low horizon
            // lifts to cornflower on one side and sea glass on the other.
            const bias = (BAYER4[(x & 3) + ((y & 3) << 2)] - 8) / 28;
            const tier = Math.round((v * v * 0.77 + v * 0.23) * 26 + bias) / 26;
            const glow = tier * tier;
            const tint = shifts[Math.round(tier * 4)];
            rgba[at] = 8 + 14 * tier + (27 + east * 11) * glow + 38 * cloud + tint[0];
            rgba[at + 1] = 12 + 26 * tier + (47 - east * 12) * glow + 34 * cloud + tint[1];
            rgba[at + 2] = 30 + 49 * tier + (34 + east * 14) * glow + 57 * cloud + tint[2];
            // A tall sky exposes the top of this strip against the plate.
            rgba[at + 3] = Math.min(255, Math.floor(y / 2) * 32);
        }
    }
}

// The hem doubles back in projection. Walk along it instead of evaluating
// y(x) so the lit side of a fold can pass in front of a second veil.
// Each knot holds screen x, height from the zenith, strength and ray length.
const HIGH = [
    [-0.14, 0.55, 0.11, 0.34], [-0.02, 0.47, 0.34, 0.46],
    [0.095, 0.40, 0.58, 0.41], [0.155, 0.26, 0.72, 0.38],
    [0.163, 0.184, 0.23, 0.28], [0.125, 0.245, 0.35, 0.38],
    [0.175, 0.36, 0.83, 0.45], [0.253, 0.41, 0.74, 0.54],
    [0.307, 0.54, 0.41, 0.42], [0.333, 0.50, 0.28, 0.22],
    [0.39, 0.57, 0.22, 0.27], [0.46, 0.73, 0, 0.12],
];
const LOW = [
    [0.22, 0.86, 0, 0.12], [0.36, 0.71, 0.31, 0.33],
    [0.465, 0.57, 0.49, 0.40], [0.536, 0.416, 0.73, 0.52],
    [0.566, 0.445, 0.62, 0.51], [0.552, 0.514, 0.30, 0.45],
    [0.59, 0.565, 0.56, 0.38], [0.645, 0.546, 0.91, 0.61],
    [0.734, 0.367, 0.93, 0.72], [0.776, 0.35, 0.78, 0.55],
    [0.855, 0.26, 0.54, 0.64], [0.99, -0.25, 0.09, 0.49],
];
const ECHO = [
    [0.37, 0.77, 0, 0.08], [0.49, 0.72, 0.36, 0.16],
    [0.59, 0.69, 0.29, 0.23], [0.70, 0.54, 0.39, 0.34],
    [0.81, 0.47, 0.52, 0.41], [0.89, 0.45, 0.48, 0.46],
    [0.944, 0.53, 0.28, 0.25], [1.1, 0.36, 0.09, 0.38],
];

function curve(knots, i, t, c) {
    const a = knots[Math.max(0, i - 1)][c], b = knots[i][c];
    const d = knots[i + 1][c], e = knots[Math.min(knots.length - 1, i + 2)][c];
    return b + 0.5 * t * (d - a + t * (2 * a - 5 * b + 4 * d - e + t * (3 * (b - d) + e - a)));
}

// One scanline per ray in a vertical column. Hem light falls quickly in
// clear air below the sheet. Higher up, blue overtakes green, then violet.
function veil(pixels, w, h, knots, seed) {
    const span = w / (1 + 2 * BLEED);
    const xAt = u => Math.round((u + BLEED) * span);
    let previous = xAt(knots[0][0]);
    for (let i = 0; i < knots.length - 1; i++) {
        const steps = Math.ceil(span * Math.abs(knots[i + 1][0] - knots[i][0])) + 24;
        for (let n = 1; n <= steps; n++) {
            const t = n / steps;
            const target = xAt(curve(knots, i, t, 0));
            if (target === previous) continue;
            const s = i + t;
            const detail = noise(s * 5.7, seed) - 0.5;
            const arc = curve(knots, i, t, 1) + 0.025 * (noise(s * 2.9, seed) - 0.5) + 0.009 * detail;
            const gain = curve(knots, i, t, 2) * (0.73 + 0.5 * noise(s * 3, seed + 17));
            const tall = curve(knots, i, t, 3) * h;
            const violet = noise(s * 1.7, seed + 7);
            const facing = target > previous ? 1 : -1;
            while (previous !== target) {
                const x = previous += facing;
                if (x < 0 || x >= w) continue;
                const grain = hash(x, seed);
                const fold = noise(x / 8, seed);
                const shafts = noise(x / 2.1, seed + 1);
                const turn = Math.min(1, Math.abs(curve(knots, i, t + 0.01, 0) - curve(knots, i, t - 0.01, 0)) * 1700);
                const light = gain * (0.35 + 0.65 * turn) * (0.48 + 0.45 * fold + 0.39 * shafts + 0.27 * grain);
                const beam = tall * (0.56 + 0.55 * fold + 0.34 * shafts + 0.32 * grain);
                const base = h * arc + 1.7 * fold + 0.8 * shafts;
                const violetRay = violet + 0.24 * shafts;
                const reach = Math.min(h - 1, Math.ceil(base + 0.24 * tall));
                for (let y = Math.max(0, Math.floor(base - beam)); y <= reach; y++) {
                    const at = 4 * (y * w + x);
                    const u = base - y;
                    const a = u / beam;
                    const fade = u >= 0 ? 1 - a : Math.max(0, 1 + u / (tall * 0.23));
                    const edge = Math.max(0, 1 - Math.abs(u - 1) / (0.065 * tall + 0.8));
                    const body = Math.max(0, 1 - Math.abs(u - 0.08 * tall) / (u < tall * 0.08 ? 0.15 * tall : 0.47 * beam));
                    const high = Math.max(0, 1 - Math.abs(a - 0.48) * 1.95) * violetRay;
                    const falloff = light * fade * fade;
                    const emerald = body * body * falloff;
                    const lip = edge * edge * light;
                    const purple = high * fade * light;
                    // At the turns the curtains overlap. Screen the two
                    // layers together so a fold keeps its colour and detail.
                    const r = 8 * falloff + 10 * emerald + 45 * lip + 95 * purple;
                    const g = 49 * falloff + 99 * emerald + 39 * lip + 15 * purple;
                    const b = 64 * falloff + 39 * emerald + 8 * lip + 148 * purple;
                    pixels[at] += r * (1 - pixels[at] / 190);
                    pixels[at + 1] += g * (1 - pixels[at + 1] / 201);
                    pixels[at + 2] += b * (1 - pixels[at + 2] / 208);
                    pixels[at + 3] = 255;
                }
            }
        }
    }
}

// Project the rays by reading from the sheet, in whole pixels. Projecting
// each source texel outwards leaves dotted gaps between diverging rays.
function incline(pixels, w, h) {
    const row = new Uint32Array(w);
    const packed = new Uint32Array(pixels.buffer);
    for (let y = 0; y < h; y++) {
        const line = packed.subarray(y * w, (y + 1) * w);
        row.set(line);
        const bend = (0.47 - y / h) * 0.12;
        for (let x = 0; x < w; x++) {
            const u = x / w - 0.43;
            const dx = Math.round((0.17 + 0.8 * u) * bend * w);
            line[x] = row[Math.min(w - 1, Math.max(0, x - dx))];
        }
    }
}

function paintCurtain(pixels, w, h) {
    veil(pixels, w, h, HIGH, 39);
    veil(pixels, w, h, LOW, 97);
    incline(pixels, w, h);
}

function paintEcho(pixels, w, h) {
    veil(pixels, w, h, ECHO, 129);
    incline(pixels, w, h);
}

// Screen-wide profiles leave two bays open to the last light at sea level.
const RANGE = [
    [-0.1, 25], [0.03, 32], [0.075, 61], [0.085, 53], [0.117, 75], [0.16, 26],
    [0.2, 35], [0.24, 12], [0.33, 4], [0.39, 18], [0.425, 33], [0.48, 15],
    [0.53, 29], [0.586, 63], [0.606, 37], [0.635, 45], [0.68, 17], [0.768, 4],
    [0.813, 19], [0.865, 29], [0.889, 49], [0.92, 35], [0.962, 61], [1.1, 29],
];
const CAPES = [
    [-0.1, 46], [0.044, 22], [0.06, 27], [0.084, 8], [0.155, 23], [0.215, 5],
    [0.24, 2], [0.31, -8], [0.40, 14], [0.427, 9], [0.463, 19], [0.517, 6],
    [0.598, 24], [0.624, 15], [0.665, 20], [0.732, -8], [0.85, 1], [0.897, 16],
    [0.946, 4], [1.03, 34], [1.1, 23],
];

function profile(shape, u, x) {
    let i = 0;
    while (i + 2 < shape.length && u > shape[i + 1][0]) i++;
    const [a, left] = shape[i], [b, right] = shape[i + 1];
    const h = mix(left, right, (u - a) / (b - a));
    const erosion = 12 * noise(x / 17, 72) + 6 * noise(x / 5, 17) + 3 * noise(x / 1.5, 43);
    return Math.round(h + (erosion - 10) * Math.min(1, Math.max(0, h) / 12));
}

function ridge(pixels, width, height, near) {
    const sky = near ? [36, 54, 75] : [43, 70, 101];
    const dark = near ? [11, 18, 35] : [20, 33, 61];
    const light = near ? [19, 32, 56] : [32, 51, 80];
    const rim = [62, 91, 119], snow = [92, 125, 154];
    const shape = near ? CAPES : RANGE;
    for (let x = 0; x < width; x++) {
        const u = x / width * (1 + 2 * BLEED) - BLEED;
        const h = profile(shape, u, x);
        const sunward = h - profile(shape, u - 4 / width, x - 4);
        const pine = near && h > 6 ? Math.floor(hash(x, 68) ** 4 * 6) : 0;
        for (let j = 0; j < h + pine; j++) {
            const below = h - 1 - j;
            const stratum = (x + below * 0.69 + noise(x / 13, 7) * 10) / 8;
            const slope = noise(stratum, 34) + (noise(x / 3, j >> 2) - 0.5) * 0.39;
            let c = near ? (j < h * 0.55 ? dark : light) : slope > 0.52 ? dark : light;
            if (below < 0) c = dark;
            else if (!near && j > 15) {
                const cap = (j - 15) * 0.011 + sunward * 0.08 + (1 - slope) * 0.33;
                if (below < cap * 14 && slope < cap) c = below < 2 && j > 35 ? snow : rim;
                if (slope > 0.75 && below > 3) c = dark;
            }
            const air = clamp(1 - j / (near ? 14 : 37));
            const at = 4 * ((height - j - 1) * width + x);
            for (let k = 0; k < 3; k++) pixels[at + k] = mix(c[k], sky[k], air * air * 0.88);
            pixels[at + 3] = 255;
        }
    }
}

// Small, warm shore lights recede into three coves. Paint them and their
// broken reflections in the near cape's own coordinates, so a pan cannot
// separate a light from its reflection.
const COVES = [[0.153, 9], [0.434, 5], [0.642, 6], [0.906, 11]];

function coastLights(data, width, height, sea) {
    for (const [u, count] of COVES) {
        const center = Math.round(width * (u + BLEED) / (1 + 2 * BLEED));
        for (let i = 0; i < count; i++) {
            const x = center + Math.round((i - count * 0.5) * 3.4);
            const n = hash(i, center);
            const y = height - 3 - Math.floor(n * n * 5);
            if (x < 2 || x >= width - 2) continue;
            if (!sea) {
                const at = 4 * (y * width + x);
                if (!data[at + 3]) continue;
                data[at] = 175 + n * 73;
                data[at + 1] = 119 + n * 75;
                data[at + 2] = 84 + n * 45;
                data[at - 4] += 61;
                data[at - 3] += 35;
                data[at + width * 4] += 42;
                data[at + width * 4 + 1] += 19;
            } else {
                for (let j = 1; j < 4 + n * 8; j++) {
                    const glint = hash(j, x);
                    if (glint < 0.44) continue;
                    const at = 4 * (j * width + x + Math.round(glint * 4 - 3));
                    data[at] = 219;
                    data[at + 1] = 149;
                    data[at + 2] = 87;
                    data[at + 3] = (12 - j) * 9;
                }
            }
        }
    }
}

// The long broken waterline beneath the ridges. Use the same horizontal
// composition as the light overhead and leave open water between strokes.
function paintReach(data, width, height) {
    for (let y = 0; y < height; y++) {
        const s = 1 - y / height;
        const phase = hash(109, y);
        for (let x = 0; x < width; x++) {
            const n = noise((x + 59 * phase) / (5 + (y >> 1)), y);
            const u = x / width * (1 + 2 * BLEED) - BLEED;
            const bay = Math.max(0, 1 - Math.abs(u - 0.286) * 9, 0.91 - Math.abs(u - 0.774) * 7);
            const v = (y < 1 ? 0.75 : phase * 0.38 + n * 0.62);
            const at = (y * width + x) * 4;
            data[at] = 65 + v * 21;
            data[at + 1] = 96 + v * (25 + bay * 64);
            data[at + 2] = 142 + v * (18 + bay * 38);
            data[at + 3] = s * s * (y === 0 ? 118 : 38 + 21 * v + (v > 0.74 ? (56 + 112 * bay) : 0));
        }
    }
}

function paintStars(p, width, height, sparks) {
    const count = Math.round(width * height / 346);
    for (let i = 0; i < count; i++) {
        const u = hash(i, 331);
        const y = Math.floor((i % 3 !== 0 ? hash(i, 71) : dust(u) + (hash(i, 15) + hash(i, 177) - 1) * 0.31) * height);
        if (y < 0 || y > height * 0.87) continue;
        const x = Math.floor(u * width);
        const light = hash(i, 41);
        const warm = hash(i, 61) > 0.81;
        const power = (0.13 + 0.87 * light ** 4) * Math.min(1, (height * 0.87 - y) / 22);
        const add = (dx, dy, f) => {
            const at = ((y + dy) * width + x + dx) * 4;
            if (x + dx < 0 || x + dx >= width || at < 0 || at >= p.length) return;
            p[at] += (warm ? 226 : 150) * power * f;
            p[at + 1] += 185 * power * f;
            p[at + 2] += (warm ? 136 : 236) * power * f;
        };
        const twinkle = light > 0.965 && power > 0.6;
        if (twinkle) sparks.push({ x, y, phase: i, warm });
        add(0, 0, twinkle ? 0.4 : 1);
        if (light < 0.977) continue;
        for (const k of [-1, 1]) {
            add(k, 0, 0.37);
            add(0, k, 0.44);
            add(0, k * 2, 0.19);
            add(k, k, 0.08);
            add(k, -k, 0.08);
            if (light > 0.989) {
                add(k * 2, 0, 0.17);
                add(0, k * 3, 0.18);
            }
        }
    }
}

// Shared surface for WebGPU, WebGL and Canvas. Pixel counts are independent
// of backing DPR. Never bake an offscreen horizon. Bounded horizontal bleed
// lets a moving camera and the light field drift without a visible seam.
export class NightSky {
    constructor() {
        this.cols = 0;
        this.strength = 0;
        this.airKey = '';
        this.gradeProbe = this.bakedProbe = null;
        this.reachGradeKey = '';
    }

    *canvases() {
        for (const layer of [this.air, this.curtain, this.echo, this.far, this.near, this.reach]) {
            if (layer) yield layer;
        }
    }

    release() {
        for (const c of this.canvases()) releaseCanvasBackingStore(c);
        this.air = this.curtain = this.echo = this.far = this.near = this.reach = null;
        this.sparks = [];
        this.cols = 0;
        this.airKey = '';
        this.gradeProbe = this.bakedProbe = null;
        this.reachGradeKey = '';
        this.reachOrigin = null;
        this.strength = 0;
    }

    // The horizon samples the shared blue tones of the air, ridges and water.
    // Compare its preimage to the last bake, so small changes accumulate and
    // fading sheets tolerate more drift. Probe once per immutable frame grade.
    _sheetProbe(grade, postFx, timeline) {
        if (!grade) return null;
        const baked = this.bakedProbe;
        if (baked?.postFx === postFx && (baked.grade === grade
            || (grade.cacheKey && baked.grade.cacheKey === grade.cacheKey))) return baked;
        if (this.gradeProbe?.grade !== grade || this.gradeProbe.postFx !== postFx) {
            this.gradeProbe = { grade, postFx, rgb: canvasFramePreimage(HORIZON_RGB, grade, { postFx }) };
        }
        if (!baked || baked.postFx !== postFx || timeline?.frozen || timeline?.hourOverride != null) {
            return this.gradeProbe;
        }
        const rgb = this.gradeProbe.rgb;
        for (let i = 0; i < 3; i++) {
            if (Math.abs(rgb[i] - baked.rgb[i]) * this.strength >= SHEET_DRIFT) return this.gradeProbe;
        }
        return baked;
    }

    prepare(canvas, horizon, atmosphere, aurora, compensate = false, palette = NIGHT_AIR, postFx = false) {
        const cover = clamp(atmosphere?.weather?.cloudCover ?? 0);
        const strength = clamp(((atmosphere?.sky?.starsAlpha ?? 0) - 0.09) / 0.81)
            * clamp(1.18 - cover * 1.43);
        // Panning the horizon out of view only hides a live night sky.
        // Daybreak and a closed sky retire the sheets.
        this.strength = horizon > 0 ? strength : 0;
        if (!strength && this.cols) this.release();
        if (!this.strength || !(canvas.width > 0) || typeof document === 'undefined') return;
        const w = Math.ceil(canvas.width);
        const cols = w + 2 * Math.ceil(w * BLEED);
        // The reach renders on the graded ground pass on both backends:
        // Canvas fills when compensate && !postFx, resident grade otherwise.
        const reachPostFx = !compensate || postFx === true;

        if (this.cols !== w || compensate !== this.compensate) {
            const liveStrength = this.strength;
            this.release();
            this.strength = liveStrength;
            this.cols = w;
            this.compensate = compensate;
        }

        // Compensated sheets share the reach's curve. Keep the exact grade
        // that baked it for any sky layers added later in the same interval.
        const probe = this._sheetProbe(atmosphere.lightGrade, reachPostFx, atmosphere.timeline);
        const grade = probe?.grade;
        const gradeChanged = probe !== this.bakedProbe;
        const needsReachBake = !this.reach || gradeChanged;
        const key = palette === NIGHT_AIR ? '' : Object.values(palette).join(',');
        const skyGradeChanged = compensate && gradeChanged;
        const needsSkyBake = !this.far || !this.near || !this.air || this.airKey !== key
            || skyGradeChanged || (aurora && !this.curtain);
        const expose = grade && (needsReachBake || (compensate && needsSkyBake))
            ? { grade, postFx: reachPostFx, cache: new Map() } : null;
        const skyExpose = compensate ? expose : null;

        if (needsReachBake) {
            releaseCanvasBackingStore(this.reach);
            this.bakedProbe = probe;
            this.reachGradeKey = grade?.cacheKey
                ? `${reachPostFx ? 'p' : 'c'}${grade.cacheKey}` : canvasGradeKey(grade, { postFx: reachPostFx });
            this.reach = sheet(cols, SEA_HEIGHT, (p, cw, ch) => {
                paintReach(p, cw, ch);
                coastLights(p, cw, ch, true);
            }, expose);
        }

        if (!this.far || !this.near || skyGradeChanged) {
            releaseCanvasBackingStore(this.far);
            releaseCanvasBackingStore(this.near);
            this.far = sheet(cols, RIDGE_HEIGHT, (p, cw, ch) => ridge(p, cw, ch, false), skyExpose);
            this.near = sheet(cols, RIDGE_HEIGHT, (p, cw, ch) => {
                ridge(p, cw, ch, true);
                coastLights(p, cw, ch, false);
            }, skyExpose);
        }
        if (!this.air || this.airKey !== key || skyGradeChanged) {
            releaseCanvasBackingStore(this.air);
            this.airKey = key;
            this.sparks = [];
            this.air = sheet(w, HEIGHT, (pixels, cw, ch) => {
                paintAir(pixels, cw, ch, palette);
                paintStars(pixels, cw, ch, this.sparks);
            }, skyExpose);
        }
        if (aurora && (!this.curtain || skyGradeChanged)) {
            releaseCanvasBackingStore(this.curtain);
            releaseCanvasBackingStore(this.echo);
            // Whole 2 × 2 cells for the broad rays keep both layers within
            // the sky budget, including an extra column for odd viewports.
            this.curtain = sheet(Math.ceil(cols / 2), HEIGHT / 2, paintCurtain, skyExpose);
            this.echo = sheet(Math.ceil(cols / 2), HEIGHT / 2, paintEcho, skyExpose);
        } else if (!aurora && skyGradeChanged && (this.curtain || this.echo)) {
            releaseCanvasBackingStore(this.curtain);
            releaseCanvasBackingStore(this.echo);
            this.curtain = this.echo = null;
        }
    }

    drawAir(ctx, canvas, horizon, moon, aurora, timeMs, twinkle = null) {
        if (!this.strength || !this.air) return;
        const w = canvas.width, bleed = Math.ceil(w * BLEED);
        const top = Math.round(horizon) - HEIGHT;
        ctx.save();
        ctx.imageSmoothingEnabled = false;
        ctx.globalAlpha = this.strength;
        ctx.drawImage(this.air, 0, top);
        // Every spark has a dim baked centre. The budget limits motion only.
        const count = timeMs == null ? 0 : twinkle?.count ?? 0;
        const time = count ? Math.floor(timeMs / 125) / 8 * twinkle.rateScale : 0;
        for (let n = 0; n < this.sparks.length; n++) {
            const { x, y, phase, warm } = this.sparks[n];
            const alpha = n < count ? Math.round(3 + 3 * Math.sin(phase + time * (1.6 + n % 3))) / 8 : 0.9;
            ctx.globalAlpha = this.strength * alpha;
            ctx.fillStyle = warm ? '#ffe3bc' : '#c9ddff';
            ctx.fillRect(x, y + top, 1, 1);
        }
        if (aurora && this.curtain && this.echo) {
            const t = (timeMs || 0) / 1000;
            // A very slow divergence of two differently folded curtains. Draw
            // behind the lunar disc and keep the glow quieter in moonlight.
            const moonlight = moon?.visible ? (moon.alpha || 0) * (moon.phase?.illumination || 0) : 0;
            ctx.globalCompositeOperation = 'screen';
            const power = this.strength * (1 - moonlight * 0.24);
            ctx.globalAlpha = power * (0.86 + 0.08 * Math.sin(t * 0.14));
            ctx.drawImage(this.echo, -bleed - Math.round(bleed * 0.42 * Math.sin(t * 0.071)), top, this.echo.width * 2, HEIGHT);
            ctx.globalAlpha = power * (0.89 + 0.08 * Math.sin(t * 0.11));
            ctx.drawImage(this.curtain, -bleed + Math.round(bleed * 0.29 * Math.sin(t * 0.093)), top, this.curtain.width * 2, HEIGHT);
        }
        ctx.restore();
    }

    drawRange(ctx, camera, canvas, horizon, near) {
        if (!this.strength || !this.far || !this.near) return;
        const w = canvas.width, bleed = Math.ceil(w * BLEED);
        const pan = (camera?.x || 0) * (camera?.zoom || 1);
        const height = RIDGE_HEIGHT;
        ctx.save();
        ctx.imageSmoothingEnabled = false;
        ctx.globalAlpha = this.strength;
        const x = -bleed - Math.round(clamp(pan * (near ? 0.044 : 0.018), -bleed, bleed));
        if (near) {
            this.nearX = x;
            this.reachOrigin = camera?.screenToWorld?.(x, Math.round(horizon));
            this.zoom = camera?.zoom || 1;
        }
        ctx.drawImage(near ? this.near : this.far, x, Math.round(horizon) - height, this.near.width, height);
        ctx.restore();
    }

    // Share the near cape's parallax and project the reach back to the
    // ground pass. Every hull is painted after this layer on both backends.
    seaLayer() {
        if (!this.strength || !this.reach || !this.reachOrigin) return null;
        return {
            id: 'night-reach', canvas: this.reach,
            key: `night-reach:${this.reach.width}${this.reachGradeKey ? `:${this.reachGradeKey}` : ''}`,
            x: this.reachOrigin.x, y: this.reachOrigin.y,
            width: this.reach.width / this.zoom, height: SEA_HEIGHT / this.zoom,
            alpha: this.strength * 0.79,
        };
    }

    drawSea(ctx, width, horizon, zoom) {
        if (!this.strength || !this.reach || !(horizon > 0)) return;
        ctx.save();
        ctx.imageSmoothingEnabled = false;
        ctx.globalAlpha = this.strength * 0.79;
        ctx.drawImage(this.reach, this.nearX ?? 0, Math.round(horizon), this.reach.width, SEA_HEIGHT);
        ctx.restore();
    }
}
