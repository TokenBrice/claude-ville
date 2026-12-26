export const BAYER4 = Object.freeze([0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]);

export function clampBetween(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

export function clamp(value, min = 0, max = 1) {
    return clampBetween(value, min, max);
}

export function clamp01(value) {
    return clamp(Number(value) || 0);
}

export function finite(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

export function finiteClamp01(value) {
    return clamp(finite(value));
}

// FNV-1a over UTF-16 code units.
export function fnv1aHash(input) {
    const text = String(input || '');
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
}

// The repo and loom palettes finish FNV-1a with Murmur3's fmix32.
export function fnv1aMixedHash(input) {
    let hash = fnv1aHash(input);
    hash ^= hash >>> 16;
    hash = Math.imul(hash, 0x85ebca6b);
    hash ^= hash >>> 13;
    hash = Math.imul(hash, 0xc2b2ae35);
    return (hash ^ (hash >>> 16)) >>> 0;
}

export function hash31(input) {
    const text = String(input || '');
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
        hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    }
    return Math.abs(hash);
}

function parseHex(hex) {
    return Number.parseInt(String(hex).replace('#', ''), 16);
}

export function hexToRgbObj(hex, fallback = 0) {
    const value = finite(parseHex(hex || ''), fallback);
    return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

export function hexToRgbTuple(hex) {
    const value = parseHex(hex);
    return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

export function hexToRgb01(hex) {
    const value = parseHex(hex);
    return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

// Sky and weather grade each hex pair independently, including malformed pairs.
export function paddedHexToRgb01(hex) {
    const value = String(hex || '#000000').replace('#', '').padEnd(6, '0').slice(0, 6);
    return [
        parseInt(value.slice(0, 2), 16) / 255,
        parseInt(value.slice(2, 4), 16) / 255,
        parseInt(value.slice(4, 6), 16) / 255,
    ];
}

export function rgbLuma(rgb) {
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function rgbToHsv(rgb) {
    const max = Math.max(rgb[0], rgb[1], rgb[2]);
    const min = Math.min(rgb[0], rgb[1], rgb[2]);
    const d = max - min;
    let h = 0;
    if (d > 1e-6) {
        if (max === rgb[0]) h = ((rgb[1] - rgb[2]) / d) % 6;
        else if (max === rgb[1]) h = (rgb[2] - rgb[0]) / d + 2;
        else h = (rgb[0] - rgb[1]) / d + 4;
        h = ((h * 60) + 360) % 360;
    }
    return [h, max <= 0 ? 0 : d / max, max];
}

function hsvToRgb([h, s, v]) {
    h = ((h % 360) + 360) % 360;
    const c = v * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = v - c;
    const sector = Math.floor(h / 60);
    const [r, g, b] = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][sector];
    return [r + m, g + m, b + m];
}

/**
 * A colour at `t` (0..1) along a ladder of 0..1 RGB stops, interpolated in
 * HSV. A straight RGB mix of a blue zenith and a warm horizon falls through
 * grey; when the ends are far apart in hue the ramp goes the way that passes
 * through violet and rose (never through green), as a real dusk sky does.
 */
export function sampleSkyLadder(ladder, t) {
    const span = (ladder.length - 1) * clamp(t);
    const index = Math.min(ladder.length - 2, Math.floor(span));
    const local = span - index;
    const a = rgbToHsv(ladder[index]);
    const b = rgbToHsv(ladder[index + 1]);
    // A near-grey end has no hue of its own: borrow the other end's.
    if (a[1] < 0.04) a[0] = b[0];
    if (b[1] < 0.04) b[0] = a[0];
    let dh = ((b[0] - a[0] + 540) % 360) - 180;
    const long = Math.abs(dh) > 110;
    if (long) {
        const mid = (((a[0] + dh / 2) % 360) + 360) % 360;
        if (mid < 200 && mid > 60) dh = dh > 0 ? dh - 360 : dh + 360;
    }
    // The long way round stays dusty (lilac and rose, not neon violet).
    const dust = long ? 1 - 0.45 * Math.sin(Math.PI * local) : 1;
    return hsvToRgb([
        a[0] + dh * local,
        (a[1] + (b[1] - a[1]) * local) * dust,
        a[2] + (b[2] - a[2]) * local,
    ]).map(channel => clamp(channel));
}
