// Heraldic Envoy Pennon for remote peer villagers (Option 1 — Phase 2 visuals).
//
// Pure code-drawn 18×28 world-texel pixel-art back-banner rendered strictly
// from the C1 ART_RAMPS cool silver-glacier blue palette with a gilded collar
// and 1-texel warm-black keyline (`#140e0a`). Rises on a tall steel-tipped
// staff behind the trailing shoulder in Layer 1 (`weaponBack`) on both Canvas
// and WebGPU/WebGL2 so it stays unmistakably readable in daylight and night
// without colliding with model robes, front weapons, centered effort halos,
// attention bells, or ground rings.
//
// Two gentle wind frames step on MotionClock (static on frame 0 when
// `motionScale <= 0` for reduced motion). Only 4 tiny canvases are cached
// across the entire roster (`east|west` × `0|1`) and shared as immutable GPU
// textures (`__cvGroundKey` set).

import { ART_RAMPS } from '../../config/artPalette.js';

export const ENVOY_PENNON_WIDTH = 18;
export const ENVOY_PENNON_HEIGHT = 28;
export const ENVOY_PENNON_WIND_STEP_MS = 900;

const KEYLINE_HEX = '#140e0a';

// Strictly on-ramp C1 tones: snow silver finial/highlight, glacier-ice upper
// trim, cool silver-blue & glacial-aqua cloth, wet-slate lower fold, brass
// spear-collar, steel pole, and the shared warm-black keyline.
export const ENVOY_PENNON_COLORS = Object.freeze({
    k: KEYLINE_HEX,
    f: ART_RAMPS.snow[4],
    h: ART_RAMPS.seaPath[3],
    c: ART_RAMPS.seaPath[5],
    m: ART_RAMPS.shallowWater[2],
    s: ART_RAMPS.wetSlate[3],
    g: ART_RAMPS.trimGold[2],
    r: ART_RAMPS.snow[2],
    p: ART_RAMPS.stone[3],
});

// East-facing villager (trailing side = left): steel staff at cols 14..15,
// swallowtail cloth streams cleanly left behind the trailing shoulder/hat.
const EAST_FRAMES = Object.freeze([
    Object.freeze([
        '..............kk..',
        '.............kffk.',
        '............kfhfk.',
        '....kkkkkkkkkkggk.',
        '.kkkkfffffhhccrpk.',
        'kfffhhhhhhcffcrpk.',
        '.khhccccccfhhcrpk.',
        '..kccmmmmmmffcrpk.',
        '...kmmmmmccmmcrpk.',
        '..kmmmmssssmmcrpk.',
        '.kmmmssssssmmcrpk.',
        'kmmsssssssssskrpk.',
        '.kkkkkssssssskrpk.',
        '.....kkkkkkkkkrpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '..............kk..',
    ]),
    Object.freeze([
        '..............kk..',
        '.............kffk.',
        '............kfhfk.',
        '..kkkkkkkkkkkkggk.',
        'kfffhhhhhhccccrpk.',
        '.kffhhhhhhcffcrpk.',
        '..khhcccccfhhcrpk.',
        '...kccmmmmmffcrpk.',
        '..kmmmmmmccmmcrpk.',
        '.kmmmmsssssmmcrpk.',
        'kmmmssssssssmcrpk.',
        '.kkkksssssssskrpk.',
        '....kkkkkkkkkkrpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '.............krpk.',
        '..............kk..',
    ]),
]);

const WEST_FRAMES = Object.freeze(
    EAST_FRAMES.map(rows => Object.freeze(rows.map(row => [...row].reverse().join('')))),
);

const STAMP_CACHE = new Map();

function hashOffset(value) {
    const text = String(value || '');
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0) % (ENVOY_PENNON_WIND_STEP_MS * 2);
}

/** Pure 18×28 row strings for one facing side (`'east'` or `'west'`) and wind frame (`0` or `1`). */
export function envoyPennonRows(side = 'east', frame = 0) {
    const bank = side === 'west' ? WEST_FRAMES : EAST_FRAMES;
    return bank[frame ? 1 : 0];
}

/** Deterministic 2-frame wind step on MotionClock; frozen at 0 under reduced motion. */
export function envoyPennonFrame(nowMs = 0, agentId = '', motionScale = 1) {
    if (!(Number(motionScale) > 0)) return 0;
    const t = Math.max(0, Number(nowMs) || 0) + hashOffset(agentId);
    return Math.floor(t / ENVOY_PENNON_WIND_STEP_MS) % 2;
}

/** Cached crisp pixel-art pennon canvas (`__cvGroundKey` set for shared GPU upload). */
export function envoyPennonStamp(side = 'east', frame = 0) {
    if (typeof document === 'undefined') return null;
    const normalizedSide = side === 'west' ? 'west' : 'east';
    const normalizedFrame = frame ? 1 : 0;
    const key = `envoy-pennon:${normalizedSide}:${normalizedFrame}`;
    const cached = STAMP_CACHE.get(key);
    if (cached) return cached;

    const rows = envoyPennonRows(normalizedSide, normalizedFrame);
    const canvas = document.createElement('canvas');
    canvas.width = ENVOY_PENNON_WIDTH;
    canvas.height = ENVOY_PENNON_HEIGHT;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = false;
    for (let y = 0; y < rows.length; y++) {
        const row = rows[y];
        for (let x = 0; x < row.length; x++) {
            const color = ENVOY_PENNON_COLORS[row[x]];
            if (!color) continue;
            ctx.fillStyle = color;
            ctx.fillRect(x, y, 1, 1);
        }
    }
    canvas.__cvGroundKey = key;
    canvas.__cvImmutable = true;
    STAMP_CACHE.set(key, canvas);
    return canvas;
}

/**
 * World-texel top-left placement of the Envoy Pennon relative to the drawn
 * body bounds so the staff stands right behind the trailing shoulder edge and
 * the swallowtail rises cleanly clear of hats/pauldrons to the trailing side,
 * well clear of centered effort halos and attention bells.
 */
export function envoyPennonPlacement({ dx, dy, bounds, west = false, width = ENVOY_PENNON_WIDTH } = {}) {
    if (!bounds || !Number.isFinite(dx) || !Number.isFinite(dy)) return null;
    const x = west
        ? Math.round(dx + bounds.maxX - 2)
        : Math.round(dx + bounds.minX - (width - 3));
    const y = Math.round(dy + bounds.minY - 10);
    return { x, y };
}
