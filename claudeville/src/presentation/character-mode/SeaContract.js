import { ART_RAMPS } from '../../config/artPalette.js';
import { TILE_WIDTH, TILE_HEIGHT } from '../../config/constants.js';
import { WATER_POLYLINES } from '../../config/scenery.js';
import { BAYER4, rgbLuma, clamp01 } from '../../domain/utils/ColorMath.js';

export const HALF_W = TILE_WIDTH / 2;
export const HALF_H = TILE_HEIGHT / 2;

// Stop k + 1 starts at DEPTH_BOUNDS[k]. Spread across 0.42..3.40 tiles so
// shallow turquoise bands wrap beaches, coves, rivers and the World Ash islet
// cleanly before stepping into coastal blue open sea (narrowed 2026-11-24 from
// 0.55..3.90, operator decision: the wider ring read as a glowing halo).
export const DEPTH_BOUNDS = Object.freeze([0.42, 0.95, 1.65, 2.50, 3.40]);

export function hexRgb(hex) {
    const value = parseInt(String(hex).slice(1), 16);
    return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

export function mixRgb(a, b, t) {
    return [
        Math.round(a[0] + (b[0] - a[0]) * t),
        Math.round(a[1] + (b[1] - a[1]) * t),
        Math.round(a[2] + (b[2] - a[2]) * t),
    ];
}

export const SHALLOW = ART_RAMPS.shallowWater.map(hexRgb);
export const DEEP = ART_RAMPS.deepWater.map(hexRgb);
export const SAND = ART_RAMPS.sand.map(hexRgb);

export const TIDE = ART_RAMPS.tideline.map(hexRgb);

// Light falls off quickly over the pale rock shelf. Turn through green
// shallows into petrol blue under the bridge, then join the open sea.
// The named stops are shared by the bake, shader matching and Canvas. The
// atmospheric saturation limit still applies after the light and sky grade.
export const COAST_WATER_STOPS = Object.freeze([
    [94, 167, 156],
    [80, 140, 146],
    [53, 116, 131],
    [38, 96, 121],
    mixRgb(DEEP[1], DEEP[2], 0.37),
    DEEP[1],
].map(Object.freeze));
// The open sea's stops (COMPOSITE_FRAGMENT and the Canvas `drawOuterOcean`).
export const OPEN_SEA_STOPS = COAST_WATER_STOPS;
// 3.3 (a) — one stop below the deepest, on the same C1 deep ramp at the same
// step: a swell's trough and the far sea's deeper course (`seaBodyStop`).
// Shaded only, never baked, so no exact-match cycle ever reads it.
export const SEA_TROUGH = Object.freeze(mixRgb(DEEP[1], DEEP[0], 0.45));
export const FOAM = Object.freeze(SHALLOW[2]);
export const FOAM_CREST = Object.freeze(mixRgb(SHALLOW[2], [226, 232, 220], 0.45));
export const WET_SAND = Object.freeze(mixRgb(SAND[1], SHALLOW[0], 0.34));
export const WET_SAND_DARK = Object.freeze(mixRgb(SAND[0], DEEP[2], 0.5));

// 3.10 — seabed specks (2x1, stops 0-1) and the caustic half step, authored
// once so every water texel stays a named CoastBake colour.
const SEABED_SPECKS = Object.freeze([
    Object.freeze(mixRgb(COAST_WATER_STOPS[0], SAND[0], 0.3)),
    Object.freeze(mixRgb(COAST_WATER_STOPS[1], SAND[0], 0.3)),
]);
const CAUSTICS = Object.freeze([
    Object.freeze(mixRgb(COAST_WATER_STOPS[0], FOAM, 0.5)),
    Object.freeze(mixRgb(COAST_WATER_STOPS[1], COAST_WATER_STOPS[0], 0.5)),
    Object.freeze(mixRgb(COAST_WATER_STOPS[2], COAST_WATER_STOPS[1], 0.5)),
]);

/**
 * Every colour the resident water shader may compare against or write, in
 * 0-255 sRGB. A texel cycles only when its ungraded albedo matches one of
 * these exactly (3.1, 3.6, 3.9, 3.10), and a lit texel only ever takes
 * another entry, so the water stays on the C1 / CoastBake palette.
 */
export const COAST_PALETTE = Object.freeze({
    stops: COAST_WATER_STOPS,
    foam: FOAM,
    foamCrest: FOAM_CREST,
    wetSand: WET_SAND,
    wetSandDark: WET_SAND_DARK,
    seabedSpecks: SEABED_SPECKS,
    caustics: CAUSTICS,
    trough: SEA_TROUGH,
});

const BAYER4_UNIT = Object.freeze(BAYER4.map(value => value / 16));

export function bayer(i, j) {
    return BAYER4_UNIT[((j & 3) << 2) | (i & 3)];
}

export function hash2(i, j, salt = 0) {
    let h = Math.imul(i | 0, 0x27d4eb2d) ^ Math.imul(j | 0, 0x165667b1) ^ Math.imul(salt | 0, 0x9e3779b1);
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function smooth01(t) {
    return t * t * (3 - 2 * t);
}

// Synchronous draws and private staging walk exactly the same bands.
// Leave headroom in the 5 ms target for the last band and job bookkeeping.
export const COAST_SLICE_MS = 3.5;

export const CLASS_NONE = 0;
export const CLASS_WET = 1;
export const CLASS_FOAM = 2;
export const CLASS_WATER = 3;

export const STOP_LUMA = COAST_WATER_STOPS.map(rgbLuma);

export const COAST_FIELD_FLAGS = Object.freeze({
    reflection: 1,
    swash: 2,
    water: 4,
    wetSand: 8,
    // 3.3 (a) — the sea's own water (sea and Harbor bodies and the outer
    // shelf; never a lagoon, pond or river), where the swell caps may lie.
    sea: 16,
    // A hard contact at a cliff, bank, pier, piling, boulder or sea stack.
    cliffSurf: 32,
    // A water cell the terrain bake covered with a dock, pier deck, bridge
    // span or foundation (staticReflections' `covered`): land for 2.9 casts.
    covered: 64,
    // QW-4 / BI-1 — a cell by sheltered still water (the tile's depth cap is
    // a lagoon's, 3: a lagoon, pond or lake and its banks, never the sea's
    // or a lone river's): its swash laps at half reach, and its water takes
    // the still-water cat's paws.
    lagoon: 128,
});

// Authored river axes (tile coords) with each segment's arc length from the
// river's source, chained across polylines that share an end point, so the
// current's offset never jumps where two strokes meet.
export function riverAxes() {
    const segments = [];
    const ends = [];
    for (const line of WATER_POLYLINES) {
        if (line.region !== 'river' || !Array.isArray(line.points) || line.points.length < 2) continue;
        const [x0, y0] = line.points[0];
        let s = ends.find(end => end.x === x0 && end.y === y0)?.s ?? 0;
        for (let k = 1; k < line.points.length; k++) {
            const [ax, ay] = line.points[k - 1];
            const [bx, by] = line.points[k];
            const length = Math.hypot(bx - ax, by - ay);
            if (length > 0) segments.push({ ax, ay, dx: bx - ax, dy: by - ay, length, s, reach: line.width + 0.3 });
            s += length;
        }
        const [xe, ye] = line.points[line.points.length - 1];
        ends.push({ x: xe, y: ye, s });
    }
    return segments;
}

// Screen-space transverse coordinate for each authored downstream reach. All
// current reaches advance in +x. Snap each slope to the pixel-art lattice.
export const RIVER_THREAD_AXES = riverAxes().map(seg => {
    const x = (seg.ax - seg.ay) * HALF_W, y = (seg.ax + seg.ay) * HALF_H;
    const slope = (seg.dx + seg.dy) * HALF_H / ((seg.dx - seg.dy) * HALF_W);
    const snapped = Math.min(1, Math.max(0, Math.round(slope * 2) / 2));
    return [snapped, Math.round(y - x * snapped)];
});

// The horizon sits this many tiles above the island's north vertex, so the
// sea surrounds all four edges and no land ever stands against the sky.
const HORIZON_MARGIN_TILES = 4;

/**
 * The sea horizon in world px: four tiles above the island's north vertex.
 * SkyRenderer anchors its horizon haze band and the sun's lowest position on
 * the same line, so the sky plate only ever meets sea.
 */
export const OCEAN_HORIZON_WORLD_Y = -HALF_H - HORIZON_MARGIN_TILES * TILE_HEIGHT;

// World px below the horizon over which the open sea lightens from its
// deepest stop to stop 2 at the horizon (one stop per 90 px).
export const OPEN_SEA_LIGHT_REACH = 360;
export const OPEN_SEA_DEEPEST = OPEN_SEA_STOPS.length - 1;
// 3.3 (d) / WS-11 — the sky-reflection band under the haze courses: four
// courses mixing the sky the sea mirrors (`openSeaSky`) into the graded sea,
// heavy enough that the golden-hour sky's rose carries down all four as they
// fade into the sea.
export const OPEN_SEA_BAND_DEPTH = 128;
export const OPEN_SEA_BAND_WEIGHTS = Object.freeze([0.60, 0.46, 0.34, 0.24]);
// The haze courses at the very top step from the sky plate's haze into the sea.
export const OPEN_SEA_HAZE_WEIGHTS = Object.freeze([1, 0.6, 0.28]);
// 3.3 (d) — the share of the band's last course over which it dithers out
// into the sea (a Bayer seam, not a hard edge), and how much more of the sky
// a swell mark (a cap, a crest) inside the band takes than its course, so the
// band carries the sea's texture as light flecks, never dark holes.
export const OPEN_SEA_BAND_TAIL = 0.45;
export const OPEN_SEA_BAND_MARK_LIFT = 0.16;

// 3.3 / N3 — the open sea's stop seams wander instead of running as ruled
// horizontal lines: each seam band (SEA_SEAM_BAND world rows, one stop seam
// in its middle) bends its seam by a 1-D contour of whole world rows
// (+-SEA_SEAM_ROWS, two octaves of value noise on an integer hash, periodic
// over SEA_SEAM_PERIOD world px so the Canvas strip tiles it). GLSL twin:
// SEA_SWELL_GLSL seaSeamRows (the same hash, the same float32 steps).
export const SEA_SEAM_PERIOD = 1280;
export const SEA_SEAM_BAND = (OPEN_SEA_LIGHT_REACH / (OPEN_SEA_DEEPEST - 2));
export const SEA_SEAM_OCTAVES = Object.freeze([320, 128]);
export const SEA_SEAM_ROWS = 14;

function seaSeamLattice(k, salt) {
    let h = (Math.imul(k, 1597334677) ^ Math.imul(salt + 4096, 3812015801)) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 2246822519) >>> 0;
    h = (h ^ (h >>> 13)) >>> 0;
    return (h >>> 8) / 16777216;
}

export function seaSeamOctave(x, lx, salt) {
    const f32 = Math.fround;
    const cells = SEA_SEAM_PERIOD / lx;
    const k = Math.floor(x / lx);
    const f = f32((x - k * lx) / lx);
    const s = f32(f32(f * f) * f32(3 - f32(2 * f)));
    const k0 = ((k % cells) + cells) % cells;
    const k1 = k0 + 1 < cells ? k0 + 1 : 0;
    const a = seaSeamLattice(k0, salt);
    const b = seaSeamLattice(k1, salt);
    return f32(a + f32(f32(b - a) * s));
}

const _seamTables = [];
function seamTable(band) {
    let table = _seamTables[band];
    if (table) return table;
    table = new Int8Array(SEA_SEAM_PERIOD);
    const f32 = Math.fround;
    for (let x = 0; x < SEA_SEAM_PERIOD; x++) {
        const n = f32(f32(seaSeamOctave(x, SEA_SEAM_OCTAVES[0], band * 2) * f32(0.7))
            + f32(seaSeamOctave(x, SEA_SEAM_OCTAVES[1], band * 2 + 1) * f32(0.3)));
        const wide = f32(f32(f32(n - 0.5) * 2) * SEA_SEAM_ROWS);
        const short = band >= 7 ? Math.abs(((x + 19 * band) % 128) - 64) / 16 - 2 : 0;
        table[x] = Math.max(-14, Math.min(14, Math.floor(wide + short + 0.5)));
    }
    _seamTables[band] = table;
    return table;
}

export function seaBandBend(x, band) {
    return seamTable(band)[((Math.floor(x) % SEA_SEAM_PERIOD) + SEA_SEAM_PERIOD) % SEA_SEAM_PERIOD];
}

/** Whole world rows the open sea's stop seam near world texel (x, y) bends. */
function seaSeamRowsAt(x, y) {
    const t = y - OCEAN_HORIZON_WORLD_Y;
    if (t < SEA_SEAM_BAND * 0.5 || t >= SEA_SEAM_BAND * 3.5) return 0;
    const band = Math.floor((t + SEA_SEAM_BAND * 0.5) / SEA_SEAM_BAND);
    return seamTable(band)[((Math.floor(x) % SEA_SEAM_PERIOD) + SEA_SEAM_PERIOD) % SEA_SEAM_PERIOD];
}

/**
 * Continuous open-sea depth at world texel (x, y): 2 at the horizon, the
 * deepest stop OPEN_SEA_LIGHT_REACH below it, its seams bent by
 * `seaSeamRowsAt`. GLSL twin: SEA_SWELL_GLSL openSeaDepth.
 */
export function openSeaDepthAt(x, y) {
    return 2 + (OPEN_SEA_DEEPEST - 2) * clamp01((y + 0.5 + seaSeamRowsAt(x, y) - OCEAN_HORIZON_WORLD_Y) / OPEN_SEA_LIGHT_REACH);
}

// The seam (in depth units) over which one open-sea stop dithers into the
// next deeper one: twelve world rows across each bent boundary.
export const OPEN_SEA_STOP_SEAM = 12 * (OPEN_SEA_DEEPEST - 2) / OPEN_SEA_LIGHT_REACH;

/**
 * The stop a continuous depth takes at one world texel: the lighter stop,
 * with the next deeper one dithered in over the last OPEN_SEA_STOP_SEAM on
 * the 4x4 Bayer `order` of that texel. GLSL twin: openSeaStop.
 */
export function openSeaStopAt(depth, order) {
    let stop = Math.floor(depth);
    const frac = depth - stop;
    const start = 1 - OPEN_SEA_STOP_SEAM;
    if (stop < OPEN_SEA_DEEPEST && frac > start && (frac - start) / OPEN_SEA_STOP_SEAM > order) stop += 1;
    return Math.min(OPEN_SEA_DEEPEST, stop);
}

export function putRgb(data, o, rgb) {
    data[o] = rgb[0];
    data[o + 1] = rgb[1];
    data[o + 2] = rgb[2];
    data[o + 3] = 255;
}

// World rect under the current transform (camera applied, no rotation).
export function visibleWorldRect(ctx) {
    const m = ctx.getTransform?.();
    const width = ctx.canvas?.width || 0;
    const height = ctx.canvas?.height || 0;
    if (!m || !(m.a > 0) || !(m.d > 0) || !width || !height) return null;
    return {
        x0: -m.e / m.a,
        x1: (width - m.e) / m.a,
        y0: -m.f / m.d,
        y1: (height - m.f) / m.d,
    };
}
