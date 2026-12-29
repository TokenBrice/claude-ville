// claudeville/src/presentation/character-mode/HorizonLife.js
//
// W6.7 (AW-P7 + AD-P13, no sails) — life on the far sea. Four AmbientEvents
// kinds draw here, each a tiny hand-authored pixel stamp on the art grid
// (1 world px = 1 texel), in two or three low-contrast sea tones, opaque and
// flat (never additive, never a status hue):
//
//   whale-spout     rare, calm day: a dark back breaks the surface and blows
//                   a 3-frame stepped plume, two or three times, drifting
//   dolphin-pod     rare, calm sea: three dark arcs leaping in turn as the
//                   pod travels along the coast
//   far-gull-wisp   frequent: 2–4 one-pixel birds in a V crossing (<= 10 s)
//   distant-shower  frequent while a front comes in (CoastBake
//                   .distantShowerFront): a faint dithered column on the
//                   upwind horizon, never rain on the island
//
// The whale, the pod and the gulls surface at FAR_SEA_STATIONS: open ocean
// three to six tiles off the island's north-east, north-west, south-west
// and south-east shores, where no ship lane, anchorage, sea exit or the
// release slip reaches and no landmark stands (the Runic Tide-Terrace, the
// sea stacks, the reef wreck, the beacon rock and the far shores). They move
// along their coast (never toward the island) by at most FAR_SEA_TRAVEL_PX
// (or a station's own `travelPx`). scripts/tests/water-life.test.mjs checks
// every station's whole sweep. The shower stays a horizon weather mark: it
// lies inside HORIZON_BAND_ROWS below the sea horizon and the draw clips it
// to that band. No ship, hull or sail is ever drawn (hulls are a git
// channel). The layer sorts under every world drawable. It reads the
// scheduler's live events, the atmosphere clock and the knot wind only
// (V3); the scheduler already holds it under reduced motion, frame pressure
// and the quiet gate.

import { ART_RAMPS } from '../../config/artPalette.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import { OCEAN_HORIZON_WORLD_Y } from './SeaContract.js';
import { applyGradeToRgb } from './GradeEvaluator.js';
import { tileToWorld } from './Projection.js';

/** Rows below the horizon line the distant shower may use (first row is +1). */
export const HORIZON_BAND_ROWS = 22;
/**
 * Where the whale, the pod and the gulls surface (tile coords, outside the
 * map) and the coast each one runs along: `ne` and `sw` travel on tile x
 * (parallel to the north-east and south-west shores), `se` and `nw` on tile y
 * (parallel to the south-east and north-west shores). The first four stations
 * sit inside the 1920×1080 AUTO frame's open sea (relaxed 2026-11-23,
 * operator decision), each with its typical ±60 px sweep, stamps included,
 * wholly in frame; two outer stations past its bottom edge keep taller views
 * populated as well. Stations stand at least 150 px apart. Every station's
 * full sweep (±FAR_SEA_TRAVEL_PX, or its own `travelPx` cap), stamps
 * included, clears the Runic Tide-Terrace, every OFFSHORE_SCENERY prop, the
 * Harbor ship lanes and every route the production composer smooths,
 * anchorages, exits and release slip, and the open-sea corridors. Inside the
 * 1080p frame only three pockets of open sea qualify (north-east, north-west
 * and south-west); the south-west one holds two stations, the western one
 * on a shorter sweep. The open sea past the Harbor inside the frame is the
 * fairway and the beacon rock's, so no station stands there.
 */
export const FAR_SEA_STATIONS = Object.freeze([
    // North-east, west of the Tide-Terrace and the far shores (84% of the
    // full sweep in frame).
    Object.freeze({ tileX: 12.25, tileY: -3.5, coast: 'ne' }),
    // North-west, north of the west sea stack (100% in frame).
    Object.freeze({ tileX: -3.5, tileY: 13.5, coast: 'nw' }),
    // South-west, east of the south-west sea stack (81% in frame).
    Object.freeze({ tileX: 24.25, tileY: 43, coast: 'sw' }),
    // South-west, 159 px west along the same shore: the pocket's west end,
    // so its sweep is capped at 100 px (84% in frame).
    Object.freeze({ tileX: 20.875, tileY: 44.5, coast: 'sw', travelPx: 100 }),
    // Outer stations: south-east past the south fairway, and south-west.
    Object.freeze({ tileX: 43, tileY: 32, coast: 'se' }),
    Object.freeze({ tileX: 31, tileY: 43, coast: 'sw' }),
]);
/** The farthest a far-sea event moves from its station along its coast (world px). */
export const FAR_SEA_TRAVEL_PX = 130;
/** A station's own travel cap (a tight pocket may set `travelPx` below the default). */
export function farSeaTravelPx(station) {
    const travel = Number(station?.travelPx);
    return Number.isFinite(travel) && travel > 0 ? Math.min(FAR_SEA_TRAVEL_PX, travel) : FAR_SEA_TRAVEL_PX;
}
export const HORIZON_LIFE_KINDS = Object.freeze(['whale-spout', 'dolphin-pod', 'far-gull-wisp', 'distant-shower']);
const KIND_SET = new Set(HORIZON_LIFE_KINDS);

// v0.74.0 — authored horizontal pixel-art sprite strips for far-sea wildlife
// (low-contrast sea tones, zero status hues, no vessels — V3). Each event
// draws its animated sprite frame when loaded via `renderer.assets`, falling
// back cleanly to `horizonLifeStamps` pixel stamps before load.
export const HORIZON_FAUNA_SPRITES = Object.freeze({
    'whale-spout': Object.freeze({
        id: 'fauna.horizon.whale',
        frames: 4,
        frameW: 48,
        frameH: 24,
        anchorX: 24,
        anchorY: 21,
    }),
    'dolphin-pod': Object.freeze({
        id: 'fauna.horizon.dolphins',
        frames: 4,
        frameW: 36,
        frameH: 18,
        anchorX: 18,
        anchorY: 16,
    }),
    'far-gull-wisp': Object.freeze({
        id: 'fauna.horizon.gulls',
        frames: 3,
        frameW: 32,
        frameH: 16,
        anchorX: 16,
        anchorY: 8,
    }),
});
// World px per px of travel along each coast (the iso tile axes, 2:1).
const COAST_AXIS = Object.freeze({
    ne: Object.freeze([2 / Math.sqrt(5), 1 / Math.sqrt(5)]),
    sw: Object.freeze([2 / Math.sqrt(5), 1 / Math.sqrt(5)]),
    nw: Object.freeze([-2 / Math.sqrt(5), 1 / Math.sqrt(5)]),
    se: Object.freeze([-2 / Math.sqrt(5), 1 / Math.sqrt(5)]),
});
const STATION_WORLD = FAR_SEA_STATIONS.map(s => ({
    ...tileToWorld(s.tileX, s.tileY),
    axis: COAST_AXIS[s.coast],
    travel: farSeaTravelPx(s),
}));
// Tones: the open sea's own ramp. Against the far water (about deepWater[1]
// once graded) the backs sit two to three steps darker (`back`, the void
// ramp's sea-toned top), the plume, the splashes and the birds two to three
// steps lighter (`light`, `crest`); `mid` is the shower's streak and a
// dolphin's wet sheen. Measured on the zoom-1 frame: sea #2d3e48, a
// deepWater[1] back read as #314149 — invisible — hence the wider steps.
const TONES = Object.freeze({
    back: ART_RAMPS.void[2],
    mid: ART_RAMPS.deepWater[2],
    light: ART_RAMPS.shallowWater[1],
    crest: ART_RAMPS.shallowWater[2],
});
const SHOWER_ALPHA = Object.freeze([0.12, 0.2, 0.28]);

const TOP = OCEAN_HORIZON_WORLD_Y + 1;
const BOTTOM = OCEAN_HORIZON_WORLD_Y + HORIZON_BAND_ROWS;

function unit(seed, salt) {
    const s = Math.sin((Number(seed) || 0) * 12.9898 * 1000 + salt * 78.233) * 43758.5453;
    return s - Math.floor(s);
}

// A band stamp (the shower): rows clamped to the horizon band.
function pushBand(out, x, y, w, h, tone, alpha = 1) {
    const top = Math.max(TOP, Math.round(y));
    const bottom = Math.min(BOTTOM, Math.round(y) + h);
    if (bottom <= top || w <= 0) return;
    out.push({ x: Math.round(x), y: top, w, h: bottom - top, tone, alpha });
}

function push(out, x, y, w, h, tone) {
    out.push({ x: Math.round(x), y: Math.round(y), w, h, tone, alpha: 1 });
}

// The seeded far-sea point of an event that has come `distance` px along its
// station's coast in `heading` (±1) (from a seeded start within ±30 px, the
// total held to the station's travel cap), and the screen-x sign of that heading for
// mirroring a stamp.
const farPoint = { x: 0, y: 0, facing: 1 };
function farSeaPoint(seed, salt, heading, distance, progress = null) {
    const station = STATION_WORLD[Math.min(STATION_WORLD.length - 1, Math.floor(unit(seed, salt) * STATION_WORLD.length))];
    const start = Math.round((unit(seed, salt + 0.5) - 0.5) * 60);
    // A pod runs the length of the station. Starting near the middle
    // would leave it leaping in place for the second half of a long slot.
    const d = progress != null ? heading * station.travel * (2 * progress - 1)
        : Math.max(-station.travel, Math.min(station.travel, start + heading * distance));
    farPoint.x = Math.round(station.x + station.axis[0] * d);
    farPoint.y = Math.round(station.y + station.axis[1] * d);
    farPoint.facing = station.axis[0] * heading < 0 ? -1 : 1;
    return farPoint;
}

// The whale: up to three blows across the event; each surfaces a long low
// back for 3.8 s and steps the plume low → tall → full puff → drifting
// (V4 stepped), the blowhole toward the head (the way it swims).
function whaleStamps(event, t, span, out) {
    const blows = 2 + Math.floor(unit(event.seed, 1) * 2);
    const dir = unit(event.seed, 2) < 0.5 ? -1 : 1;
    // Swims ~1 px every 2 s along its coast.
    const whale = farSeaPoint(event.seed, 3, dir, Math.floor(t / 2000));
    const wx = whale.x;
    const wy = whale.y;
    const at = lx => wx + lx * whale.facing;
    const span1 = (a, b, y, tone) => push(out, Math.min(at(a), at(b)), y, Math.abs(b - a) + 1, 1, tone);
    for (let i = 0; i < blows; i++) {
        const blowAt = span * (0.15 + 0.7 * (i / Math.max(1, blows - 1)));
        const local = t - blowAt;
        if (local < -1200 || local >= 2600) continue;
        // The back (~1.5× scale): a broad dark hump rising toward the head,
        // with crisp foam highlights where it breaks the surface.
        span1(-9, 8, wy, 'back');
        span1(-6, 5, wy - 1, 'back');
        span1(-3, 2, wy - 2, 'back');
        span1(-2, 1, wy - 2, 'mid');
        span1(-11, -10, wy, 'light');
        push(out, at(-9), wy + 1, 2, 1, 'crest');
        span1(9, 10, wy, 'light');
        push(out, at(8), wy + 1, 1, 1, 'crest');
        if (local < 0) continue;
        const frame = local < 250 ? 0 : local < 700 ? 1 : local < 1500 ? 2 : 3;
        const hole = at(3);
        if (frame === 0) {
            // The first jet.
            push(out, hole, wy - 7, 2, 5, 'light');
            push(out, hole, wy - 7, 1, 2, 'crest');
        } else if (frame === 1) {
            // Tall and narrow, its tip already white.
            push(out, hole, wy - 11, 2, 9, 'light');
            push(out, hole, wy - 12, 2, 2, 'crest');
            push(out, hole - 1, wy - 10, 1, 2, 'light');
        } else if (frame === 2) {
            // The bloom: a generous spray, white at its core, on a thinning stem.
            push(out, hole, wy - 9, 2, 7, 'light');
            push(out, hole - 2, wy - 10, 1, 1, 'light');
            push(out, hole - 1, wy - 10, 3, 1, 'crest');
            push(out, hole + 2, wy - 10, 1, 1, 'light');
            push(out, hole - 3, wy - 12, 2, 2, 'light');
            push(out, hole - 1, wy - 12, 4, 2, 'crest');
            push(out, hole + 3, wy - 12, 2, 2, 'light');
            push(out, hole - 2, wy - 14, 2, 1, 'light');
            push(out, hole, wy - 14, 2, 1, 'crest');
            push(out, hole + 2, wy - 14, 2, 1, 'light');
            push(out, hole, wy - 15, 2, 1, 'light');
        } else {
            // The mist hangs and breaks into a dithered cloud, the stem gone.
            push(out, hole - 2, wy - 10, 1, 1, 'light');
            push(out, hole + 2, wy - 10, 1, 1, 'light');
            push(out, hole - 3, wy - 12, 2, 1, 'light');
            push(out, hole, wy - 12, 2, 1, 'crest');
            push(out, hole + 3, wy - 12, 2, 1, 'light');
            push(out, hole - 2, wy - 14, 2, 1, 'light');
            push(out, hole + 2, wy - 14, 2, 1, 'light');
            push(out, hole, wy - 15, 2, 1, 'light');
        }
    }
}

// Two staggered surfacings, then a longer submerged leg. All three
// dolphins keep moving along the coast while submerged. Stamps and loaded
// strips share the same timing, facing and position.
const DOLPHIN_PERIOD_MS = 2400;
const DOLPHINS = Object.freeze([[0, 0], [-16, 0.22], [16, 0.45]]);
function dolphinPod(event, t, span, out, spec = null) {
    const along = unit(event.seed, 5) < 0.5 ? -1 : 1;
    const pod = farSeaPoint(event.seed, 6, along, 0, t / span);
    const dir = pod.facing;
    const wy = pod.y;
    let count = 0;
    for (const [dx, offset] of DOLPHINS) {
        const cycle = t / DOLPHIN_PERIOD_MS + offset;
        const phase = cycle % 1;
        if (Math.floor(cycle) % 3 === 2 || phase >= 0.60) continue;
        const x = pod.x + dx;
        if (spec) {
            const frame = phase < 0.14 ? 0 : phase < 0.34 ? 1 : phase < 0.46 ? 2 : 3;
            writePooledDraw(out, count++, spec, frame, x, wy, dir);
            continue;
        }
        // Mirror the stamp to the direction of travel.
        const at = (lx) => x + lx * dir;
        const span1 = (a, b, y, tone) => push(out, Math.min(at(a), at(b)), y, Math.abs(b - a) + 1, 1, tone);
        if (phase < 0.14) {
            span1(-1, 2, wy, 'back');
            span1(0, 2, wy - 1, 'back');
            push(out, at(2), wy - 2, 1, 1, 'back');
            push(out, at(1), wy - 1, 1, 1, 'mid');
            span1(-3, -2, wy, 'light');
            push(out, at(-1), wy + 1, 1, 1, 'crest');
        } else if (phase < 0.34) {
            span1(-1, 2, wy - 5, 'back');
            span1(-2, 3, wy - 4, 'back');
            span1(0, 2, wy - 5, 'mid');
            span1(-3, -2, wy - 3, 'back');
            span1(3, 4, wy - 3, 'back');
            push(out, at(-4), wy - 2, 1, 2, 'back');
            push(out, at(5), wy - 2, 1, 2, 'back');
            span1(-4, -3, wy, 'light');
            push(out, at(5), wy, 1, 1, 'crest');
        } else if (phase < 0.46) {
            span1(3, 5, wy - 2, 'back');
            span1(4, 6, wy - 1, 'back');
            span1(3, 5, wy, 'back');
            push(out, at(4), wy - 2, 1, 1, 'mid');
            push(out, at(6), wy, 1, 1, 'crest');
        } else if (phase < 0.60) {
            span1(4, 5, wy - 2, 'crest');
            span1(3, 6, wy - 1, 'light');
            push(out, at(2), wy, 2, 1, 'light');
            push(out, at(6), wy, 2, 1, 'light');
            push(out, at(4), wy, 2, 1, 'crest');
        }
    }
}

// 2–4 gulls in a V crossing along the coast at ~12 px/s, each a three-texel
// "v" whose wings lift a texel on its own 0.5 s beat.
function gullWispStamps(event, t, out) {
    const count = 2 + Math.floor(unit(event.seed, 8) * 3);
    const along = unit(event.seed, 9) < 0.5 ? -1 : 1;
    // The flock crosses its station: 60 px short of it to 60 px past (10 s).
    const leader = farSeaPoint(event.seed, 10, along, Math.floor(t / 83) - 60);
    const dir = leader.facing;
    // The flock flies a few rows above the water it crosses.
    const lead = leader.x;
    const gy = leader.y - 8 - Math.floor(unit(event.seed, 11) * 5);
    const beat = Math.floor(t / 500);
    for (let i = 0; i < count; i++) {
        const rank = Math.ceil(i / 2);
        const side = i % 2 === 0 ? 1 : -1;
        const bx = lead - dir * rank * 5;
        const by = gy + side * rank * 2;
        const lift = (beat + i) % 2 === 0 ? -1 : 0;
        push(out, bx - 1, by + lift, 1, 1, 'light');
        push(out, bx + 1, by + lift, 1, 1, 'light');
        push(out, bx, by + 1 + lift, 1, 1, 'light');
    }
}

// A faint dithered column on the upwind horizon, filling in and thinning in
// three alpha steps, its streak texels stepping down every 0.5 s.
function showerStamps(event, t, span, windX, out) {
    const sign = Number(windX) < 0 ? -1 : 1;
    const x0 = Math.round(-sign * (300 + unit(event.seed, 12) * 800));
    const width = 18 + Math.floor(unit(event.seed, 13) * 14);
    // Drifts downwind ~1 px every 4 s.
    const cx = x0 + sign * Math.floor(t / 4000);
    const p = span > 0 ? t / span : 0;
    const step = p < 0.1 || p > 0.9 ? 0 : p < 0.2 || p > 0.8 ? 1 : 2;
    const alpha = SHOWER_ALPHA[step];
    const fall = Math.floor(t / 500) % 3;
    for (let lx = 0; lx < width; lx++) {
        // Ragged foot: the column reaches 12–17 rows down, deepest mid-span.
        const edge = Math.min(lx, width - 1 - lx);
        const depth = 12 + Math.min(5, edge >> 1) - ((lx * 7) % 3 === 0 ? 1 : 0);
        if ((lx * 5) % 3 === 1) continue;
        for (let ly = (lx + fall) % 3; ly < depth; ly += 3) {
            pushBand(out, cx + lx, TOP + ly, 1, 2, 'mid', alpha);
        }
    }
}

/**
 * The stamps a live horizon event draws at atmosphere clock `clockMs`:
 * `[{ x, y, w, h, tone, alpha }]` in integer world px, every one inside the
 * band below the sea horizon. Empty outside the event or for any other kind.
 */
export function horizonLifeStamps(event, clockMs, { windX = 0 } = {}, out = []) {
    out.length = 0;
    if (!event || !KIND_SET.has(event.kind)) return out;
    const span = event.endMs - event.startMs;
    const t = clockMs - event.startMs;
    if (!(span > 0) || !(t >= 0) || t >= span) return out;
    if (event.kind === 'whale-spout') whaleStamps(event, t, span, out);
    else if (event.kind === 'dolphin-pod') dolphinPod(event, t, span, out);
    else if (event.kind === 'far-gull-wisp') gullWispStamps(event, t, out);
    else showerStamps(event, t, span, windX, out);
    return out;
}

/** The live horizon events (frequent and rare tiers) of a renderer (a shared array). */
const LIVE = [];
export function liveHorizonEvents(renderer) {
    const events = renderer?.ambientEvents;
    LIVE.length = 0;
    for (const tier of ['rare', 'occasional', 'frequent']) {
        const event = events?.[tier];
        if (event && KIND_SET.has(event.kind)) LIVE.push(event);
    }
    return LIVE;
}

/**
 * The animated sprite draw descriptors a live far-sea wildlife event emits at
 * atmosphere clock `clockMs`: `[{ spriteId, frame, x, y, facing, frameW, frameH, anchorX, anchorY }]`.
 * Follows the exact same station sweeps, blow/leap/beat schedules and facing
 * directions as `horizonLifeStamps`. Empty for `distant-shower` or outside the event.
 */
const drawPool = [];
function writePooledDraw(out, index, spec, frame, x, y, facing) {
    let slot = drawPool[index];
    if (!slot) {
        slot = { spriteId: '', frame: 0, x: 0, y: 0, facing: 1, frameW: 0, frameH: 0, anchorX: 0, anchorY: 0 };
        drawPool[index] = slot;
    }
    slot.spriteId = spec.id;
    slot.frame = frame;
    slot.x = x;
    slot.y = y;
    slot.facing = facing;
    slot.frameW = spec.frameW;
    slot.frameH = spec.frameH;
    slot.anchorX = spec.anchorX;
    slot.anchorY = spec.anchorY;
    out.push(slot);
}

export function horizonLifeSpriteDraws(event, clockMs, out = []) {
    out.length = 0;
    if (!event) return out;
    const spec = HORIZON_FAUNA_SPRITES[event.kind];
    if (!spec) return out;
    const span = event.endMs - event.startMs;
    const t = clockMs - event.startMs;
    if (!(span > 0) || !(t >= 0) || t >= span) return out;

    let count = 0;
    if (event.kind === 'whale-spout') {
        const blows = 2 + Math.floor(unit(event.seed, 1) * 2);
        const dir = unit(event.seed, 2) < 0.5 ? -1 : 1;
        const whale = farSeaPoint(event.seed, 3, dir, Math.floor(t / 2000));
        for (let i = 0; i < blows; i++) {
            const blowAt = span * (0.15 + 0.7 * (i / Math.max(1, blows - 1)));
            const local = t - blowAt;
            if (local < -1200 || local >= 2600) continue;
            const frame = local < 250 ? 0 : local < 700 ? 1 : local < 1500 ? 2 : 3;
            writePooledDraw(out, count++, spec, frame, whale.x, whale.y, whale.facing);
        }
    } else if (event.kind === 'dolphin-pod') {
        dolphinPod(event, t, span, out, spec);
    } else if (event.kind === 'far-gull-wisp') {
        const along = unit(event.seed, 9) < 0.5 ? -1 : 1;
        const leader = farSeaPoint(event.seed, 10, along, Math.floor(t / 83) - 60);
        const gy = leader.y - 8 - Math.floor(unit(event.seed, 11) * 5);
        const frame = Math.floor(t / 280) % spec.frames;
        writePooledDraw(out, count++, spec, frame, leader.x, gy, leader.facing);
    }
    return out;
}

const stamps = [];
const spriteDraws = [];
const graded = new Map();
const gradedSprites = new Map();
let gradedFor = null;
/** What the last frame drew (Shift-D / perf), never agent-derived. */
export const horizonLifeStats = { kinds: [], stamps: 0 };

function syncGradeCache(grade) {
    if (gradedFor !== grade) {
        gradedFor = grade;
        graded.clear();
        for (const hit of gradedSprites.values()) releaseCanvasBackingStore(hit?.canvas);
        gradedSprites.clear();
    }
}

function toneColor(tone, grade) {
    const color = TONES[tone] || TONES.mid;
    if (!grade) return color;
    syncGradeCache(grade);
    let out = graded.get(color);
    if (out) return out;
    const n = Number.parseInt(color.slice(1), 16);
    const rgb = applyGradeToRgb([((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255], grade);
    const c = v => Math.round(Math.max(0, Math.min(1, v)) * 255);
    out = `rgb(${c(rgb[0])}, ${c(rgb[1])}, ${c(rgb[2])})`;
    graded.set(color, out);
    return out;
}

function gradedFaunaStrip(id, source, grade) {
    if (!grade || typeof document === 'undefined') return source;
    syncGradeCache(grade);
    const hit = gradedSprites.get(id);
    if (hit && hit.source === source) return hit.canvas;
    const w = source.width;
    const h = source.height;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const sctx = canvas.getContext?.('2d', { willReadFrequently: true });
    if (!sctx || typeof sctx.getImageData !== 'function' || typeof sctx.putImageData !== 'function') {
        return source;
    }
    sctx.imageSmoothingEnabled = false;
    sctx.drawImage(source, 0, 0);
    const image = sctx.getImageData(0, 0, w, h);
    const data = image?.data;
    if (!data) return source;
    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] === 0) continue;
        const rgb = applyGradeToRgb([data[i] / 255, data[i + 1] / 255, data[i + 2] / 255], grade);
        data[i] = Math.round(Math.max(0, Math.min(1, rgb[0])) * 255);
        data[i + 1] = Math.round(Math.max(0, Math.min(1, rgb[1])) * 255);
        data[i + 2] = Math.round(Math.max(0, Math.min(1, rgb[2])) * 255);
    }
    sctx.putImageData(image, 0, 0);
    gradedSprites.set(id, { source, canvas });
    return canvas;
}

/**
 * Draw the live horizon events in world space (camera transform applied).
 * On the resident overlay (ungraded) the tones wear the C2 grade; the Canvas
 * world pass draws the authored tones and is graded after the fact. The far
 * sea stamps lie outside the map by construction; the shower is clipped to
 * the horizon band.
 */
export function drawHorizonLife(ctx, renderer) {
    horizonLifeStats.kinds.length = 0;
    horizonLifeStats.stamps = 0;
    const live = liveHorizonEvents(renderer);
    if (!live.length || !(Number(renderer?.motionScale ?? 1) > 0)) return;
    const atmosphere = renderer._lastAtmosphere;
    const clock = atmosphere?.effectiveDate?.getTime?.() ?? Date.now();
    const grade = ctx === renderer.overlayCtx && atmosphere?.lightGrade?.gain ? atmosphere.lightGrade : null;
    ctx.save();
    for (const event of live) {
        const spec = HORIZON_FAUNA_SPRITES[event.kind];
        const asset = spec ? renderer?.assets?.get?.(spec.id) : null;
        if (spec && asset && asset.width >= spec.frameW * spec.frames && asset.height >= spec.frameH) {
            horizonLifeSpriteDraws(event, clock, spriteDraws);
            if (!spriteDraws.length) continue;
            horizonLifeStats.kinds.push(event.kind);
            horizonLifeStats.stamps += spriteDraws.length;
            const sheet = gradedFaunaStrip(spec.id, asset, grade);
            ctx.globalAlpha = 1;
            ctx.imageSmoothingEnabled = false;
            for (const d of spriteDraws) {
                const sx = d.frame * d.frameW;
                if (d.facing < 0) {
                    ctx.save();
                    ctx.translate(d.x, 0);
                    ctx.scale(-1, 1);
                    ctx.drawImage(sheet, sx, 0, d.frameW, d.frameH, -d.anchorX, d.y - d.anchorY, d.frameW, d.frameH);
                    ctx.restore();
                } else {
                    ctx.drawImage(sheet, sx, 0, d.frameW, d.frameH, d.x - d.anchorX, d.y - d.anchorY, d.frameW, d.frameH);
                }
            }
            continue;
        }
        horizonLifeStamps(event, clock, { windX: atmosphere?.weather?.windX }, stamps);
        if (!stamps.length) continue;
        horizonLifeStats.kinds.push(event.kind);
        horizonLifeStats.stamps += stamps.length;
        const banded = event.kind === 'distant-shower';
        if (banded) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(-1e5, TOP, 2e5, BOTTOM - TOP);
            ctx.clip();
        }
        for (const s of stamps) {
            ctx.globalAlpha = s.alpha;
            ctx.fillStyle = toneColor(s.tone, grade);
            ctx.fillRect(s.x, s.y, s.w, s.h);
        }
        if (banded) ctx.restore();
    }
    ctx.restore();
}

const HORIZON_LIFE_SCENE_ITEMS = Object.freeze([
    Object.freeze({
        sourceCategory: 'horizon-life',
        stableKey: 'horizon-life:far-sea',
        sortY: -2000000,
    }),
]);
const NO_ITEMS = Object.freeze([]);

// Overlay-safe like wildlife: the Canvas world pass draws it first of all
// drawables (under the island); the resident path replays it on the overlay
// ahead of every other overlay band.
export const HORIZON_LIFE_SCENE_CATEGORY = Object.freeze({
    id: 'horizon-life',
    sortBand: 5,
    enumerate({ renderer } = {}) {
        return liveHorizonEvents(renderer).length ? HORIZON_LIFE_SCENE_ITEMS : NO_ITEMS;
    },
    emitSceneCommands() {
        return null;
    },
    canvasFallback(ctx, drawable, zoom, context = {}) {
        if (context.renderer) drawHorizonLife(ctx, context.renderer);
    },
    unsupported: 'overlay-safe',
    overlayBand: 5,
});
