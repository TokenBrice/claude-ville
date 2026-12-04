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
