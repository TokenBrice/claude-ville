// 3.4 / 3.5 / 3.7 — the continuous coast field, the baked water ramp, the
// land-only stratified cliff, the cached outer ocean and the baked landmark
// reflections (the Opus 5.5 aesthetic plan, Wave 3).
//
// Water used to be stamped per tile: two flat tones met at hard 64x32 diamond
// steps, outlined by contour strokes, and the map edge fenced the east sea in
// a teal rim plus a sand-and-cliff slab. Here the coastline comes from one
// sub-tile field instead:
//
//   visual water tiles (8 samples/tile, the map edge is open sea for sea and
//   harbor) -> two box blurs (~0.5 tile) + low-frequency value noise ->
//   threshold 0.5 -> Euclidean distance to that contour = `signedDistance`
//   (tiles; > 0 water, < 0 land).
//
// The terrain bake classifies every 2x2 world-px lattice cell near water from
// that distance: wet sand -> dithered foam lace -> five quantized depth stops
// on the C1 water ramps (4x4 Bayer at each boundary), with sparse 2:1 ripple
// dashes. Walkability is untouched: the field is purely visual.
//
// Time of day never enters the terrain cache (0.3). Night and storm water
// change through `waterMoodFor()`: the resident scene shader applies it to
// water-material fragments, the Canvas and hybrid PostFx paths draw a
// recoloured copy of the baked water (the mood, then V6's water saturation
// cap in front of their frame grade; rebuilt per mood bucket and grade
// key), and the cached outer ocean bakes both into its palette.
//
// W2.4 (four seasons) — from snow bucket 2 a calm lagoon or pond (depth cap
// 3, never a river or the sea) freezes along its rim (`ICE_BAND`): 2–4 px of
// `snow` ice that is land to the bake (no mirror, swash or foam; the foam
// lace moves to the ice edge). W2 OA-W4 — the Canvas water mood bakes the
// sky into the sea's world-anchored Fresnel courses (`SEA_FRESNEL_*`).

import { BAYER4, clamp01, rgbLuma } from '../../domain/utils/ColorMath.js';
import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../config/constants.js';
import { ART_RAMPS } from '../../config/artPalette.js';
import {
    AMBIENT_GROUND_PROPS,
    BATHYMETRY_FEATURES,
    BOULDERS,
    DISTRICT_PROPS,
    SCENERY_CLEARINGS,
    SCENIC_POINT_PROPS,
    WATER_POLYLINES,
    WORLD_TREE,
    inWorldTreeIslet,
} from '../../config/scenery.js';
import { YARD_MATERIALS } from '../../config/townPlan.js';
import { BUILDING_GROUNDING_PROFILES } from '../../config/buildingGrounding.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import { civicVaultMask, forEachSpringPool, hasCivicMasonry } from './CivicMasonry.js';
import { HARBOR_PIER_DECKS } from './HarborLayout.js';
import { offshoreSceneryReflectionSources, SEA_ARCH_ID } from './OffshoreScenery.js';
import { capeReach, paintCapeRocks, paintTideSteps } from './LimestoneShore.js';
import * as CanvasGrade from './CanvasGrade.js';
import { emissiveSidecarFor } from './EmitterCuts.js';
import { cloudCourseDrift } from './Wind.js';
import { moonRoadFor, seaSunLift, sunRoadFor } from './gpu/GpuFrameState.js';
import { SEA_SUN_LIFT_FLOOR } from './gpu/GpuWorldPolicy.js';
import { lookStrength } from './LookStrengths.js';
import { ashlarGrainStop } from './TerraceWallPattern.js';
import { liquidPrecipitation, snowBucketOf } from './GroundState.js';
import {
    SEA_FRESNEL_Y,
    SEA_FRESNEL_WEIGHT,
    SEA_FRESNEL_FAR,
    SEA_FRESNEL_BANDS,
    SEA_FRESNEL_REACH,
    SEA_FRESNEL_SEAM,
    seaFresnelGate,
} from './GradeEvaluator.js';

const HALF_W = TILE_WIDTH / 2;
const HALF_H = TILE_HEIGHT / 2;

// Field resolution and the out-of-map margin it models (tiles).
const SUB = 8;
const PAD = 6;
const GRID = (MAP_SIZE + PAD * 2) * SUB;
// Invalidate stored coast fields as well as the in-memory terrain pass.
const SHORE_REVISION = 2;
const BLUR_RADIUS = 4;
const NOISE_PERIOD = 3;
const NOISE_AMPLITUDE = 0.10;

// Water classification bands, in tiles of signed distance.
const WET_SAND_EDGE = -0.05;
const WET_SAND_BAND = -0.18;
const WET_SAND_DITHER = -0.27;
const FOAM_BAND = 0.09;
const FOAM_SPARSE_BAND = 0.16;
// Stop k + 1 starts at DEPTH_BOUNDS[k]. Spread across 0.42..3.40 tiles so
// shallow turquoise bands wrap beaches, coves, rivers and the World Ash islet
// cleanly before stepping into coastal blue open sea (narrowed 2026-11-24 from
// 0.55..3.90, operator decision: the wider ring read as a glowing halo).
export const DEPTH_BOUNDS = Object.freeze([0.42, 0.95, 1.65, 2.50, 3.40]);
// Half-width (tiles of signed distance) of the ordered seam where one depth
// stop hands to the next: ~one world texel either side, so every stop is a
// solid band and only its edge dithers (a wider band read as a full-field
// checker once every texel took its own Bayer decision).
const DEPTH_DITHER_HALF = 0.03;
const RIPPLE_SEED_DENSITY = 0.011;
// How far (tiles) the shelf may continue past the map edges into the ocean;
// its deepening (see `outerShelfSd`) reaches the deepest stop before this.
// The open sea (GpuWorldRenderer) bends its stop seams only past it.
const OUTER_SHELF_TILES = 4;
// Far-edge land (NW/NE, whose cliff faces away from the camera) scallops
// organically on a two-octave cove/spit contour (`BACK_SHORE_COVE` inward,
// `BACK_SHORE_SPIT` seaward), clamped away from buildings, clearings & props.
const BACK_SHORE_SD = 0.3;
const BACK_SHORE_BASE = -0.36;
const BACK_SHORE_COVE = 0.56;
const BACK_SHORE_SPIT = 0.44;
const BACK_SHORE_CAPE_RADIUS = 0.90;
// Value-noise wobble (tiles of signed distance) on the outer shelf contours.
const SHELF_WOBBLE = 0.4;
// 3.5 — under the SW/SE cliffs the shelf starts at the cliff's foot on stop
// 2, a shallow apron the boulders stand in.
const SHELF_CLIFF_SD = 1.0;
// Shelf deepening per tile past the edge: gentle across the first 1.5
// tiles (the shallow stops keep their width), steeper beyond.
const SHELF_NEAR_TILES = 1.5;
const SHELF_NEAR_RATE = 0.8;
const SHELF_FAR_RATE = 2.0;
// A second, low-frequency wobble (period ~8.6 tiles) past the first tile and
// a half, so the stop 3-4-5 contours meander instead of running as straight
// 2:1 lines parallel to the map edge.
const SHELF_FAR_WOBBLE = 0.7;
// The halo's width: a low-frequency value noise along the map edge (period
// ~14 tiles, sampled at the nearest in-map point) scales how fast the water
// past the surf deepens, 0.3x (a wide bank) to 1.55x (a drop-off), so the
// island's outline stops echoing the map diamond. The scale hands back to 1
// between SHELF_NEAR_TILES and SHELF_WIDTH_FADE_TILES, so at the shelf's
// limit (OUTER_SHELF_TILES) every contour has reached the open sea's body
// exactly as before. 1.55x is the most that keeps the depth monotonic across
// the hand-back (1 - 4 x 0.55 / 2.5 > 0); a slower rate always is.
const SHELF_WIDTH_WIDEN = 0.7;
const SHELF_WIDTH_NARROW = 0.55;
const SHELF_WIDTH_CONTRAST = 1.8;
const SHELF_WIDTH_FREQ = 0.21;
const SHELF_WIDTH_FADE_TILES = OUTER_SHELF_TILES;
// 3.3 — the outer shelf continues the in-map sea's own field (stops 2-4)
// into the open sea's body (stop 5). Where the sea already reaches stop 5 at
// the edge, the field is held deep enough that no wobble can lift a texel
// back to stop 4 (a dotted line along the map edge otherwise).
const SHELF_SEA_EDGE_SD = DEPTH_BOUNDS[4] + DEPTH_DITHER_HALF + SHELF_WOBBLE + SHELF_FAR_WOBBLE;
// How far past its last contour (tiles of signed distance) the shelf keeps
// painting the deepest stop before it leaves texels clear for the open sea.
const SHELF_HANDOVER_SD = 0.35;
// Stop cap of outer-shelf cells: the deepest open-sea stop.
const OUTER_CAP = DEPTH_BOUNDS.length;
// Grade night weight below which water keeps its day mood (see waterMoodFor).
const WATER_NIGHT_FLOOR = 0.15;
// E2-01 — the sky on the sea. At the working zoom the sky is off-frame and
// the sea, half the frame, stands in for it: graded water takes
// WATER_SKY_WEIGHT of the grade's own sky-horizon colour (warm at golden
// hour, violet at the blue hour, the pewter of an overcast), plus
// WATER_SKY_COVER x the cloud cover and WATER_SKY_FOG x the fog, halved at
// night (`waterMoodFor` .sky / .skyWeight; CanvasGrade.applyWaterSky and its
// GLSL / WGSL twins mix it in after V6's cap). The sky lends its hue at the
// water's own value, lifting it by at most WATER_SKY_LIFT (an overcast's pale
// sky) and never darkening it, so the night lane's value grade stands.
// Weather and clock only, never agents. Relaxed 2026-11-23 (operator decision:
// brighter daytime sky reflection on clear blue water; still halved at night).
const WATER_SKY_WEIGHT = 0.24;
const WATER_SKY_COVER = 0.12;
const WATER_SKY_FOG = 0.08;
// LA-3 (look `la3`) — the golden sea. At golden hour the land's split tone is
// an amber key over violet shadows; the sea, half this frame, took the warm
// horizon into water the violet shadow tint had already crushed and landed
// grey, darker than the midnight sea. Instead it takes the cool of the
// golden-hour sky (`goldenSeaSky`: the zenith blue shaded by the land's own
// shadow violet) at up to GOLDEN_SEA_WEIGHT: the complementary violet-blue
// under the amber island, at the water's value lifted at most WATER_SKY_LIFT
// and capped by V6 after, so it stays cool and never turns amber
// (`goldenSeaShare`).
const GOLDEN_SEA_WEIGHT = 0.4;
const GOLDEN_SEA_SPLIT = Object.freeze([0.3, 0.7]);
// LA-5 (look `la5`) — pearl overcast: under a dry cloud deck the sea takes up
// to OVERCAST_SEA_WEIGHT more of the deck's pewter (the grade's overcast sky
// horizon), so the bright cover reaches the water (`overcastSeaShare`).
const OVERCAST_SEA_WEIGHT = 0.15;
const OVERCAST_SEA_COVER = Object.freeze([0.6, 0.85]);
export { SEA_FRESNEL_LIFT, WATER_SKY_LIFT } from './CanvasGrade.js';
// Canvas rebake buckets: the weight in 1/32, the sky in 1/32 a channel.
const WATER_SKY_STEPS = 32;

// W2 OA-W4 (spec 02 §4.9) — the sky in the sea, on world-anchored courses
// (never the river or a lagoon): course boundaries at world y, each bent
// +-14 rows by its seam band (`seaBandBend`) and crossed over +-12 rows
// (SEA_FRESNEL_SEAM) on a 4x4 Bayer order; per course (0 far .. 3 near) the
// sky weight floor and the share of the far sky (`grade.seaFar`, the painted
// sky's rose or blue above the horizon, else `skyHorizon`) in the sky colour,
// at the water's value lifted at most SEA_FRESNEL_LIFT.
// Course 3 is today's water exactly, and the gate (1 by day, 0 from night
// 0.85) keeps the night bit-exact.
export { SEA_FRESNEL_Y, SEA_FRESNEL_WEIGHT, SEA_FRESNEL_FAR, SEA_FRESNEL_BANDS, SEA_FRESNEL_REACH, SEA_FRESNEL_SEAM, seaFresnelGate };
export const SEA_FRESNEL_NEAR = SEA_FRESNEL_Y.length;

// W2.4 (spec 02 §4.13) — calm-lagoon rim ice by snow bucket (tiles of signed
// distance into the water, jittered x0.75–1.25 per texel pair), its inner
// half `snow[1]` and outer half `snow[0]` across a 1-texel Bayer seam.
export const ICE_BAND = Object.freeze([0, 0, 0.07, 0.10, 0.13]);
const ICE_SEAM = 0.03;
const LAGOON_CAP = 3;

// Cliff (3.5) face height in world px (varied +-CLIFF_FACE_WOBBLE).
const CLIFF_FACE = 34;
// 3.5 — the cliff face's reflection alpha courses by distance from its foot.
const REFLECTION_ALPHAS = Object.freeze([0.42, 0.28, 0.16]);

function hexRgb(hex) {
    const value = parseInt(String(hex).slice(1), 16);
    return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function mixRgb(a, b, t) {
    return [
        Math.round(a[0] + (b[0] - a[0]) * t),
        Math.round(a[1] + (b[1] - a[1]) * t),
        Math.round(a[2] + (b[2] - a[2]) * t),
    ];
}

const SHALLOW = ART_RAMPS.shallowWater.map(hexRgb);
const DEEP = ART_RAMPS.deepWater.map(hexRgb);
const SAND = ART_RAMPS.sand.map(hexRgb);
const SNOW = ART_RAMPS.snow.map(hexRgb);
// GroundBake's SNOW_TONE_BY_RANK (kept here: GroundBake imports this module).
const SPIT_SNOW_TONE_BY_RANK = Object.freeze([1, 2, 3, 3, 4]);
const DIRT = ART_RAMPS.dirt.map(hexRgb);
const TIMBER = ART_RAMPS.timber.map(hexRgb);
const STONE = ART_RAMPS.stone.map(hexRgb);
const CLIFF = ART_RAMPS.cliff.map(hexRgb);
const TIDE = ART_RAMPS.tideline.map(hexRgb);
const ASHLAR = ART_RAMPS.ashlar.map(hexRgb);
const GRASS = ART_RAMPS.grass.map(hexRgb);
const SPRING_GRASS = ART_RAMPS.grassSpring.map(hexRgb);
const DORMANT_GRASS = ART_RAMPS.grassDormant.map(hexRgb);
function bankGrass(renderer) {
    const season = renderer._terrainSeason;
    return season === 'spring' ? SPRING_GRASS : season === 'winter' || season === 'autumn' ? DORMANT_GRASS : GRASS;
}
const SLATE = ART_RAMPS.slate.map(hexRgb);
const BEACON_MIRROR_RGB = hexRgb(ART_RAMPS.beaconFire[2]);

// Exact six-course atmospheric perspective multipliers matching GroundBake's
// TERRAIN_HAZE_COURSES so outer-spit dry sand crosses u=-0.5/v=-0.5 seamlessly.
const COAST_HAZE_PROFILE = [[0, [196, 214, 232]], [0.5, [232, 240, 248]], [1, [255, 255, 255]]];
const COAST_HAZE_COURSES = Object.freeze(Array.from({ length: 6 }, (_, course) => {
    const t = (course + 0.5) / 6;
    const k = t < 0.5 ? 0 : 1;
    const [t0, c0] = COAST_HAZE_PROFILE[k];
    const [t1, c1] = COAST_HAZE_PROFILE[k + 1];
    const f = (t - t0) / (t1 - t0);
    return Object.freeze(c0.map((c, i) => Math.round(255 - (255 - (c + (c1[i] - c) * f)) * 0.5)));
}));
function coastHazeRgb(rgb, worldY) {
    const topY = -HALF_H;
    const totalRows = Math.ceil((MAP_SIZE * TILE_HEIGHT) / 2);
    const row = Math.max(0, Math.min(totalRows - 1, Math.floor((worldY - topY) / 2)));
    const h = COAST_HAZE_COURSES[Math.max(0, Math.min(5, Math.floor(((row + 0.5) / totalRows) * 6)))];
    return [Math.round((rgb[0] * h[0]) / 255), Math.round((rgb[1] * h[1]) / 255), Math.round((rgb[2] * h[2]) / 255)];
}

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
const FOAM = Object.freeze(SHALLOW[2]);
const FOAM_CREST = Object.freeze(mixRgb(SHALLOW[2], [226, 232, 220], 0.45));
const WET_SAND = Object.freeze(mixRgb(SAND[1], SHALLOW[0], 0.34));
const WET_SAND_DARK = Object.freeze(mixRgb(SAND[0], DEEP[2], 0.5));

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

const CLIFF_STRATA = Object.freeze({
    sw: {
        root: TIMBER[0], highlight: CLIFF[5], upper: CLIFF[3], lit: CLIFF[4], joint: CLIFF[1], bed: CLIFF[2],
        speck: CLIFF[4], seam: CLIFF[0], lower: CLIFF[2], lowLit: CLIFF[3], lowJoint: CLIFF[0],
        stain: TIDE[1], foot: TIDE[1], wet: TIDE[0],
    },
    se: {
        root: TIMBER[0], highlight: CLIFF[4], upper: CLIFF[2], lit: CLIFF[3], joint: CLIFF[0], bed: CLIFF[1],
        speck: CLIFF[3], seam: CLIFF[0], lower: CLIFF[1], lowLit: CLIFF[2], lowJoint: CLIFF[0],
        stain: TIDE[0], foot: TIDE[0], wet: TIDE[0],
    },
});

const BAYER4_UNIT = Object.freeze(BAYER4.map(value => value / 16));

function bayer(i, j) {
    return BAYER4_UNIT[((j & 3) << 2) | (i & 3)];
}

function hash2(i, j, salt = 0) {
    let h = Math.imul(i | 0, 0x27d4eb2d) ^ Math.imul(j | 0, 0x165667b1) ^ Math.imul(salt | 0, 0x9e3779b1);
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function smooth01(t) {
    return t * t * (3 - 2 * t);
}

function valueNoise(u, v) {
    const x = u / NOISE_PERIOD;
    const y = v / NOISE_PERIOD;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = smooth01(x - x0);
    const fy = smooth01(y - y0);
    const a = hash2(x0, y0, 7);
    const b = hash2(x0 + 1, y0, 7);
    const c = hash2(x0, y0 + 1, 7);
    const d = hash2(x0 + 1, y0 + 1, 7);
    return (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
}

const SEA_REGIONS = new Set(['sea', 'openSea', 'harbor']);

function isVisualWater(renderer, key) {
    return renderer.waterTiles?.has(key) || renderer.harborWaterApronTiles?.has(key);
}

function regionAt(renderer, key) {
    if (renderer.harborWaterApronTiles?.has(key) && !renderer.waterTiles?.has(key)) return 'harbor';
    const meta = renderer.waterMeta?.get?.(key);
    if (meta?.region) return meta.region;
    if (renderer.lagoonWaterTiles?.has(key)) return 'lagoon';
    return 'sea';
}

// Deepest stop a water body may reach: rivers stay light, lagoons stop two
// short of the open sea, the sea and the Harbor reach the open sea's body.
const RIVER_CAP = 2;
const RIVER_STOP_LIMIT = 3;
const RIVER_DEPTH_BOUNDS = Object.freeze([0.30, 0.62, 0.98]);

function depthCapFor(region) {
    if (region === 'river') return RIVER_CAP;
    if (region === 'lagoon') return 3;
    return DEPTH_BOUNDS.length;
}

function buildingFootprintKeys(renderer) {
    const keys = new Set();
    for (const building of renderer.world?.buildings?.values?.() || []) {
        const x0 = building.position?.tileX;
        const y0 = building.position?.tileY;
        if (!Number.isFinite(x0) || !Number.isFinite(y0)) continue;
        for (let y = y0; y < y0 + (building.height || 1); y++) {
            for (let x = x0; x < x0 + (building.width || 1); x++) keys.add(`${x},${y}`);
        }
    }
    return keys;
}

// Water may grow only into shore tiles that carry nothing: no road, plaza,
// building footprint or bridge. It may always shrink (convex corners become
// sand), which never hides anything semantic.
function growableLand(renderer, key, footprints) {
    if (!renderer.shoreTiles?.has(key)) return false;
    if (footprints.has(key)) return false;
    return !(renderer.pathTiles?.has(key)
        || renderer.townSquareTiles?.has(key)
        || renderer.mainAvenueTiles?.has(key)
        || renderer.commandCenterRoadTiles?.has(key)
        || renderer.dirtPathTiles?.has(key)
        || renderer.bridgeTiles?.has(key));
}

// Synchronous draws and private staging walk exactly the same bands.
// Leave headroom in the 5 ms target for the last band and job bookkeeping.
const COAST_SLICE_MS = 3.5;
// The two fixed limestone stamps are single calls into LimestoneShore.
// Give each its own turn so it never starts at the end of another band.
const FRESH_SLICE = Symbol('fresh slice');

function completeCoastWork(work) {
    let step;
    do step = work.next(); while (!step.done);
    return step.value;
}

const coastNow = () => performance.now();

function coastStepper(begin) {
    // Bake timings count work, excluding the gaps between idle callbacks.
    let elapsed = 0, started, work;
    const activeTime = () => elapsed + performance.now() - started;
    const stepFn = ctx => {
        stepFn.freshSlice = false;
        started = performance.now();
        work ||= begin(ctx, activeTime);
        do {
            const step = work.next();
            if (step.done) return true;
            if (step.value === FRESH_SLICE) {
                stepFn.freshSlice = true;
                break;
            }
        } while (performance.now() - started < COAST_SLICE_MS);
        elapsed = activeTime();
        return false;
    };
    stepFn.freshSlice = false;
    return stepFn;
}

function* boxBlur(src, dst, tmp, radius, width = GRID, height = GRID) {
    const span = radius * 2 + 1;
    for (let y = 0; y < height; y++) {
        if ((y & 15) === 0) yield;
        const row = y * width;
        let sum = 0;
        for (let k = -radius; k <= radius; k++) sum += src[row + Math.min(width - 1, Math.max(0, k))];
        for (let x = 0; x < width; x++) {
            tmp[row + x] = sum / span;
            const add = Math.min(width - 1, x + radius + 1);
            const sub = Math.max(0, x - radius);
            sum += src[row + add] - src[row + sub];
        }
    }
    for (let x = 0; x < width; x++) {
        if ((x & 15) === 0) yield;
        let sum = 0;
        for (let k = -radius; k <= radius; k++) sum += tmp[Math.min(height - 1, Math.max(0, k)) * width + x];
        for (let y = 0; y < height; y++) {
            dst[y * width + x] = sum / span;
            const add = Math.min(height - 1, y + radius + 1);
            const sub = Math.max(0, y - radius);
            sum += tmp[add * width + x] - tmp[sub * width + x];
        }
    }
}

// Match waterInputs in the lazily loaded WebGPU renderer. Restrict the
// blur to the Harbor's padded footprint, then use its exact 1 px Bayer
// collar. The coast outside the live mask keeps its painted reflections.
function* planarOwnership(renderer) {
    const tiles = [];
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (let v = 0; v < MAP_SIZE; v++) for (let u = 0; u < MAP_SIZE; u++) {
        const key = u + ',' + v;
        if (!renderer.harborWaterApronTiles?.has(key) && renderer.waterMeta?.get(key)?.region !== 'harbor') continue;
        const x = (u - v) * HALF_W, y = (u + v) * HALF_H;
        left = Math.min(left, x - HALF_W); right = Math.max(right, x + HALF_W);
        top = Math.min(top, y - HALF_H); bottom = Math.max(bottom, y + HALF_H);
        tiles.push({ x, y });
    }
    if (!tiles.length) return () => false;
    const x0 = left - 64, y0 = top - 64;
    const cols = (right - left) / 2 + 65, rows = (bottom - top) / 2 + 65;
    const seed = new Uint8Array(cols * rows);
    for (const { x, y } of tiles) {
        yield;
        for (let j = -HALF_H; j < HALF_H; j += 2) for (let i = -HALF_W; i < HALF_W; i += 2) {
            if (Math.abs(i + 1) / HALF_W + Math.abs(j + 1) / HALF_H <= 1) {
                seed[((y + j - y0) >> 1) * cols + ((x + i - x0) >> 1)] = 1;
            }
        }
    }
    const blurred = new Float32Array(seed.length), tmp = new Float32Array(seed.length);
    yield* boxBlur(seed, blurred, tmp, 14, cols, rows);
    yield* boxBlur(blurred, blurred, tmp, 14, cols, rows);
    for (let j = 0; j < rows; j++) {
        if (!(j & 15)) yield;
        for (let i = 0; i < cols; i++) {
            const k = j * cols + i;
            if (!seed[k] && blurred[k] < 0.24) continue;
            seed[k] = 1;
            const x = x0 + i * 2, y = y0 + j * 2;
            left = Math.min(left, x); right = Math.max(right, x + 2);
            top = Math.min(top, y); bottom = Math.max(bottom, y + 2);
        }
    }
    left -= 10; top -= 10;
    const w = Math.min(1024, right + 10 - left), h = Math.min(512, bottom + 10 - top);
    const edge = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        if (!(y & 15)) yield;
        const row = ((y + top - y0) >> 1) * cols;
        for (let x = 0; x < w; x++) {
            if (!seed[row + ((x + left - x0) >> 1)]) continue;
            const k = y * w + x;
            edge[k] = 1 + Math.min(8, edge[k - 1] || 0, edge[k - w] || 0);
        }
    }
    for (let k = edge.length - 1; k >= 0; k--) {
        if (!(k & 8191)) yield;
        if (edge[k]) edge[k] = Math.min(edge[k], 1 + (edge[k + 1] || 0), 1 + (edge[k + w] || 0));
    }
    return (x, y) => x >= left && x < left + w && y >= top && y < top + h
        && bayer(x, y) < (edge[(y - top) * w + x - left] - 1) / 8;
}

function coastFieldKey(renderer) {
    return [
        0,
        renderer.waterTiles?.size || 0,
        renderer.harborWaterApronTiles?.size || 0,
        renderer.shoreTiles?.size || 0,
        renderer.bridgeTiles?.size || 0,
        renderer.pathTiles?.size || 0,
    ].join(':');
}

function backShoreGuard(renderer, footprints) {
    const blocked = [];
    const seen = new Set();
    const addSet = (set) => {
        for (const key of set || []) {
            if (seen.has(key)) continue;
            const comma = key.indexOf(',');
            if (comma < 0) continue;
            const tx = Number(key.slice(0, comma));
            const ty = Number(key.slice(comma + 1));
            if (!Number.isFinite(tx) || !Number.isFinite(ty) || (tx > 4 && ty > 4)) continue;
            seen.add(key);
            blocked.push([tx, ty]);
        }
    };
    addSet(footprints);
    addSet(renderer.pathTiles);
    addSet(renderer.townSquareTiles);
    addSet(renderer.mainAvenueTiles);
    addSet(renderer.commandCenterRoadTiles);
    addSet(renderer.dirtPathTiles);
    addSet(renderer.bridgeTiles);
    addSet(renderer.harborWaterApronTiles);
    const props = [];
    for (const list of [DISTRICT_PROPS, AMBIENT_GROUND_PROPS, SCENIC_POINT_PROPS, BOULDERS]) {
        for (const p of list || []) {
            if (Number.isFinite(p?.tileX) && Number.isFinite(p?.tileY) && (p.tileX <= 4 || p.tileY <= 4)) {
                props.push([p.tileX, p.tileY]);
            }
        }
    }
    const clearings = (SCENERY_CLEARINGS || []).filter(c => c.centerX - c.radius < 2.5 || c.centerY - c.radius < 2.5);
    return { blocked, props, clearings };
}

function backShoreCoveAllow(tx, ty, guard) {
    let allow = 1;
    for (let i = 0; i < guard.blocked.length; i++) {
        const [bx, by] = guard.blocked[i];
        const d = Math.hypot(tx - bx, ty - by);
        if (d < 2.2) allow = Math.min(allow, Math.max(0, (d - 1.25) / 0.95));
        if (allow <= 0) return 0;
    }
    for (let i = 0; i < guard.props.length; i++) {
        const [px, py] = guard.props[i];
        const d = Math.hypot(tx - px, ty - py);
        if (d < 1.35) allow = Math.min(allow, Math.max(0, (d - 0.85) / 0.50));
        if (allow <= 0) return 0;
    }
    for (let i = 0; i < guard.clearings.length; i++) {
        const c = guard.clearings[i];
        const d = Math.hypot(tx - c.centerX, ty - c.centerY);
        const core = c.radius * 0.32;
        if (d < core + 0.45) allow = Math.min(allow, Math.max(0, (d - core) / 0.45));
        if (allow <= 0) return 0;
    }
    return allow;
}

function backShoreWave(along, saltA, saltB) {
    const n1 = valueNoise(along * 0.34 + saltA, saltB);
    const n2 = valueNoise(along * 0.86 + saltA * 2.1, saltB + 6.7);
    return Math.max(-1, Math.min(1, (0.68 * (n1 - 0.5) + 0.32 * (n2 - 0.5)) * 3.1));
}

function backShoreEndTaper(along) {
    // Smoothly tuck seaward spits and coves back inside the map edge across the
    // last ~4 tiles before the SW curtain-wall bastion (v -> MAP_SIZE) and SE
    // Lighthouse cliff (u -> MAP_SIZE) so zero outer land crosses the lower handover.
    const t = Math.max(0, Math.min(1, (MAP_SIZE - 1.4 - along) / 3.8));
    return t * t * (3 - 2 * t);
}

function backShoreIsSea(u, v, guard) {
    const endNW = backShoreEndTaper(v);
    const endNE = backShoreEndTaper(u);
    const wNW = backShoreWave(v, 7.3, 3.1);
    const wNE = backShoreWave(u, 41.9, 14.7);
    const offNW = wNW > 0 ? wNW * BACK_SHORE_COVE * backShoreCoveAllow(0, v, guard) : wNW * BACK_SHORE_SPIT;
    const offNE = wNE > 0 ? wNE * BACK_SHORE_COVE * backShoreCoveAllow(u, 0, guard) : wNE * BACK_SHORE_SPIT;
    const shoreU = -0.10 + (BACK_SHORE_BASE + 0.10 + offNW) * endNW - capeReach(v, true);
    const shoreV = -0.10 + (BACK_SHORE_BASE + 0.10 + offNE) * endNE - capeReach(u, false);
    const R = BACK_SHORE_CAPE_RADIUS;
    const du = u - (shoreU + R);
    const dv = v - (shoreV + R);
    if (du < 0 && dv < 0) return Math.hypot(du, dv) > R;
    return u < shoreU || v < shoreV;
}

function backShoreRock(u, v, guard) {
    return Math.min(u, v) < 0.9 && Math.max(u, v) < MAP_SIZE - 1
        && (Math.max(u, v) < BACK_SHORE_CAPE_RADIUS || backShoreCoveAllow(Math.max(0, u), Math.max(0, v), guard) === 0);
}

// Bank zones per shore tile: 1 earth bank (fresh water), 2 dressed ashlar
// (paved shore, the river's town reach), 3 timber piles (harbour water),
// 4 the Forge's mossy quay, 5 back-shore rock (no face), 6 the Watchtower's
// rock headland (W1 council fix: the point the lighthouse stands on meets
// the sea in cliff strata over a tideline foot, never a beach).
function* classifyBankTiles(renderer, signed, caps, guard) {
    const zones = new Uint8Array(MAP_SIZE * MAP_SIZE);
    const harbor = [...(renderer.world?.buildings?.values?.() || [])].find(b => b.type === 'harbor');
    const tower = [...(renderer.world?.buildings?.values?.() || [])].find(b => b.type === 'watchtower');
    for (let v = 0; v < MAP_SIZE; v++) for (let u = 0; u < MAP_SIZE; u++) {
        if (u === 0) yield;
        const tile = v * MAP_SIZE + u;
        const gx = (u + PAD) * SUB, gy = (v + PAD) * SUB;
        let shore = false, rock = false;
        for (let j = 0; j < SUB; j++) for (let i = 0; i < SUB; i++) {
            if (Math.abs(signed[(gy + j) * GRID + gx + i]) > 1 / SUB) continue;
            shore = true;
            rock ||= backShoreRock(u - 0.5 + (i + 0.5) / SUB, v - 0.5 + (j + 0.5) / SUB, guard);
        }
        const islet = WORLD_TREE.islet;
        const wx = (u - v) * HALF_W, wy = (u + v) * HALF_H;
        if (!shore || Math.hypot((wx - islet.centerX) / islet.radiusX, (wy - islet.centerY) / islet.radiusY) < 1.35) continue;
        let paved = false, harborWater = false;
        for (let y = v - 1; y <= v + 1; y++) for (let x = u - 1; x <= u + 1; x++) {
            const key = `${x},${y}`;
            paved ||= renderer.pathTiles?.has(key) || renderer.townSquareTiles?.has(key) || YARD_MATERIALS[renderer.yardTiles?.get(key)]?.paved;
            harborWater ||= regionAt(renderer, key) === 'harbor';
        }
        const inHarbor = harbor?.position && u >= harbor.position.tileX && u < harbor.position.tileX + harbor.width
            && v >= harbor.position.tileY && v < harbor.position.tileY + harbor.height;
        const headland = tower?.position && u >= tower.position.tileX - 1 && u <= tower.position.tileX + tower.width + 1
            && v >= tower.position.tileY && v <= tower.position.tileY + tower.height + 2;
        if (u >= 26 && u <= 30 && v >= 25 && v <= 29) zones[tile] = 4;
        else if (headland) zones[tile] = 6;
        else if (harborWater && !inHarbor) zones[tile] = 3;
        else if (paved || (caps[tile] === RIVER_CAP && u < 23)) zones[tile] = 2;
        else if (caps[tile] <= 3) zones[tile] = 1;
        else if (rock) zones[tile] = 5;
    }
    return zones;
}

function* buildCoastField(renderer, now = coastNow) {
    const started = now();
    const n = GRID;
    const seed = new Float32Array(n * n);
    const footprints = buildingFootprintKeys(renderer);
    const backGuard = backShoreGuard(renderer, footprints);
    // Per tile (padded grid): 1 water, 0 land; `growMask` marks land that may
    // take water, `tileCap` the deepest stop allowed near that tile.
    const tiles = MAP_SIZE + PAD * 2;
    const tileWater = new Uint8Array(tiles * tiles);
    const tileGrow = new Uint8Array(tiles * tiles);
    for (let ty = -PAD; ty < MAP_SIZE + PAD; ty++) {
        yield;
        for (let tx = -PAD; tx < MAP_SIZE + PAD; tx++) {
            const inside = tx >= 0 && ty >= 0 && tx < MAP_SIZE && ty < MAP_SIZE;
            const cx = Math.min(MAP_SIZE - 1, Math.max(0, tx));
            const cy = Math.min(MAP_SIZE - 1, Math.max(0, ty));
            const key = `${cx},${cy}`;
            let water = isVisualWater(renderer, key);
            if (water && !inside) water = SEA_REGIONS.has(regionAt(renderer, key));
            const index = (ty + PAD) * tiles + (tx + PAD);
            tileWater[index] = water ? 1 : 0;
            tileGrow[index] = !water && inside && growableLand(renderer, key, footprints) ? 1 : 0;
        }
    }
    // The world ash's islet (scenery.js WORLD_TREE.islet) is seeded per
    // sub-sample from its oval, not from whole tiles, so its shore rounds and
    // wanders like a basin coast; those samples skip the land clamp below.
    // Likewise, the NW/NE back-shores seed from `backShoreIsSea` so their
    // beaches curve into scalloped coves and shingle spits.
    const islet = WORLD_TREE.islet;
    const isletReach = Math.max(islet.radiusX, islet.radiusY) * 1.3;
    const isletSample = new Uint8Array(n * n);
    const backSeaSample = new Uint8Array(n * n);
    for (let gy = 0; gy < n; gy++) {
        yield;
        const ty = Math.floor(gy / SUB);
        const y = (gy + 0.5) / SUB - PAD;
        const v = y - 0.5;
        for (let gx = 0; gx < n; gx++) {
            const index = gy * n + gx;
            const tIdx = ty * tiles + Math.floor(gx / SUB);
            seed[index] = tileWater[tIdx];
            const x = (gx + 0.5) / SUB - PAD;
            const u = x - 0.5;
            const wx = (x - y) * TILE_WIDTH / 2;
            const wy = (x + y) * TILE_HEIGHT / 2;
            if (Math.abs(wx - islet.centerX) <= isletReach && Math.abs(wy - islet.centerY) <= isletReach
                && (seed[index] || renderer.scenery?.isWorldTreeIslet?.(`${Math.floor(x)},${Math.floor(y)}`))) {
                isletSample[index] = 1;
                seed[index] = inWorldTreeIslet(wx, wy) ? 0 : 1;
                continue;
            }
            // Seed NW/NE outer-ocean samples across the full padded band (including
            // v >= MAP_SIZE and u >= MAP_SIZE) so the signed-distance field never
            // sees a fake land edge extending past the SW bastion or SE cliff.
            if (!tileWater[tIdx] && (u < 0.85 || v < 0.85)) {
                if (backShoreIsSea(u, v, backGuard)) {
                    backSeaSample[index] = 1;
                    seed[index] = 1;
                } else if (u < MAP_SIZE + 0.5 && v < MAP_SIZE + 0.5
                    && ((u < 0.72 && backShoreEndTaper(v) > 0.05 && backShoreCoveAllow(0, v, backGuard) > 0.05)
                        || (v < 0.72 && backShoreEndTaper(u) > 0.05 && backShoreCoveAllow(u, 0, backGuard) > 0.05))) {
                    backSeaSample[index] = 1;
                }
            }
        }
    }
    const blurred = new Float32Array(n * n);
    const tmp = new Float32Array(n * n);
    yield* boxBlur(seed, blurred, tmp, BLUR_RADIUS);
    yield* boxBlur(blurred, seed, tmp, BLUR_RADIUS);
    const value = seed;
    for (let gy = 0; gy < n; gy++) {
        if ((gy & 3) === 0) yield;
        const v = (gy + 0.5) / SUB - PAD - 0.5;
        const ty = Math.floor(gy / SUB);
        for (let gx = 0; gx < n; gx++) {
            const u = (gx + 0.5) / SUB - PAD - 0.5;
            const index = gy * n + gx;
            let f = value[index] + (valueNoise(u, v) - 0.5) * 2 * NOISE_AMPLITUDE;
            const tIndex = ty * tiles + Math.floor(gx / SUB);
            if (!tileWater[tIndex] && !tileGrow[tIndex] && !isletSample[index] && !backSeaSample[index]) f = Math.min(f, 0.48);
            value[index] = f;
        }
    }
    // Signed distance: seed each sample next to the 0.5 contour with its
    // sub-sample distance to the crossing, then carry the nearest seed out in
    // two passes. The distance to it is Euclidean in tile space, so the depth
    // contours round every corner (a chamfer's octagons read as chevrons).
    const dist = blurred;
    dist.fill(1e6);
    const near = new Int32Array(n * n).fill(-1);
    for (let gy = 0; gy < n; gy++) {
        if ((gy & 3) === 0) yield;
        for (let gx = 0; gx < n; gx++) {
            const index = gy * n + gx;
            const f = value[index] - 0.5;
            let best = 1e6;
            if (gx + 1 < n) {
                const g = value[index + 1] - 0.5;
                if ((f > 0) !== (g > 0)) best = Math.min(best, f / (f - g));
            }
            if (gx > 0) {
                const g = value[index - 1] - 0.5;
                if ((f > 0) !== (g > 0)) best = Math.min(best, f / (f - g));
            }
            if (gy + 1 < n) {
                const g = value[index + n] - 0.5;
                if ((f > 0) !== (g > 0)) best = Math.min(best, f / (f - g));
            }
            if (gy > 0) {
                const g = value[index - n] - 0.5;
                if ((f > 0) !== (g > 0)) best = Math.min(best, f / (f - g));
            }
            dist[index] = best;
            if (best < 1e6) near[index] = index;
        }
    }
    const crossing = tmp;
    crossing.set(dist);
    const carry = (index, gx, gy, from) => {
        const seedAt = near[from];
        if (seedAt < 0 || seedAt === near[index]) return;
        const dx = gx - seedAt % n;
        const dy = gy - Math.floor(seedAt / n);
        const d = Math.sqrt(dx * dx + dy * dy) + crossing[seedAt];
        if (d >= dist[index]) return;
        dist[index] = d;
        near[index] = seedAt;
    };
    for (let gy = 0; gy < n; gy++) {
        if ((gy & 3) === 0) yield;
        for (let gx = 0; gx < n; gx++) {
            const index = gy * n + gx;
            if (gx > 0) carry(index, gx, gy, index - 1);
            if (gy > 0) {
                carry(index, gx, gy, index - n);
                if (gx > 0) carry(index, gx, gy, index - n - 1);
                if (gx + 1 < n) carry(index, gx, gy, index - n + 1);
            }
        }
    }
    for (let gy = n - 1; gy >= 0; gy--) {
        if ((gy & 3) === 0) yield;
        for (let gx = n - 1; gx >= 0; gx--) {
            const index = gy * n + gx;
            if (gx + 1 < n) carry(index, gx, gy, index + 1);
            if (gy + 1 < n) {
                carry(index, gx, gy, index + n);
                if (gx + 1 < n) carry(index, gx, gy, index + n + 1);
                if (gx > 0) carry(index, gx, gy, index + n - 1);
            }
        }
    }
    const signed = new Float32Array(n * n);
    for (let index = 0; index < signed.length; index++) {
        if ((index & 4095) === 0) yield;
        const d = Math.min(dist[index], 64 * SUB) / SUB;
        signed[index] = value[index] > 0.5 ? d : -d;
    }

    // The deepest stop allowed per in-map tile: the cap of the nearest water
    // body within one tile (land tiles inherit it for their wet margin).
    const caps = new Uint8Array(MAP_SIZE * MAP_SIZE);
    for (let ty = 0; ty < MAP_SIZE; ty++) {
        yield;
        for (let tx = 0; tx < MAP_SIZE; tx++) {
            let cap = 0;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const x = tx + dx;
                    const y = ty + dy;
                    if (x < 0 || y < 0 || x >= MAP_SIZE || y >= MAP_SIZE) continue;
                    const key = `${x},${y}`;
                    if (!isVisualWater(renderer, key)) continue;
                    cap = Math.max(cap, depthCapFor(regionAt(renderer, key)));
                }
            }
            caps[ty * MAP_SIZE + tx] = cap || depthCapFor('sea');
        }
    }

    const bankZone = yield* classifyBankTiles(renderer, signed, caps, backGuard);
    return coastFieldFrom({
        bankZone,
        shoreRevision: SHORE_REVISION,
        key: coastFieldKey(renderer),
        sub: SUB,
        pad: PAD,
        grid: n,
        signed,
        caps,
        buildMs: now() - started,
    });
}

function coastFieldFrom(snapshot) {
    const { signed, caps, sub, pad, grid: n } = snapshot;
    const signedDistance = (u, v) => {
        let gx = (u + 0.5 + pad) * sub - 0.5;
        let gy = (v + 0.5 + pad) * sub - 0.5;
        if (gx < 0) gx = 0; else if (gx > n - 1.001) gx = n - 1.001;
        if (gy < 0) gy = 0; else if (gy > n - 1.001) gy = n - 1.001;
        const x0 = gx | 0;
        const y0 = gy | 0;
        const fx = gx - x0;
        const fy = gy - y0;
        const i = y0 * n + x0;
        const top = signed[i] + (signed[i + 1] - signed[i]) * fx;
        const bottom = signed[i + n] + (signed[i + n + 1] - signed[i + n]) * fx;
        return top + (bottom - top) * fy;
    };

    return {
        ...snapshot,
        signedDistance,
        isWater: (u, v) => signedDistance(u, v) > 0,
        // Iso inverse of the tile projection: world px -> fractional tile.
        signedDistanceAtWorld: (wx, wy) => signedDistance(wy / TILE_HEIGHT + wx / TILE_WIDTH, wy / TILE_HEIGHT - wx / TILE_WIDTH),
        depthCapAt(tx, ty) {
            const x = Math.min(MAP_SIZE - 1, Math.max(0, Math.round(tx)));
            const y = Math.min(MAP_SIZE - 1, Math.max(0, Math.round(ty)));
            return caps[y * MAP_SIZE + x];
        },
    };
}

/**
 * The shared coast field (also consumed by GroundBake for its sand edge).
 * Cached on the renderer; rebuilt only when the water/shore/scenery inputs
 * change. `signedDistance(tx, ty)` is in tiles: > 0 water, < 0 land.
 */
export function getCoastField(renderer) {
    if (renderer._coastField?.key === coastFieldKey(renderer)) return renderer._coastField;
    return completeCoastWork(prepareCoastField(renderer));
}

function* prepareCoastField(renderer, now) {
    if (renderer._coastField?.key === coastFieldKey(renderer)) return renderer._coastField;
    renderer._coastField = yield* buildCoastField(renderer, now);
    renderer.coastField = renderer._coastField;
    return renderer._coastField;
}

/**
 * The coast field's `signedDistance` built once without caching it on the
 * renderer, for tree placement: trees are planted before the Command roads
 * join the path set, so a cached build here would carry a key that is
 * about to change.
 */
export function coastDistanceProbe(renderer) {
    return completeCoastWork(buildCoastField(renderer)).signedDistance;
}

export function coastArtifactInputsSettled(renderer) {
    for (const building of renderer.world?.buildings?.values?.() || []) {
        const id = `building.${building.type}`;
        if (!renderer.assets?.getEntry?.(id)?.emissiveSidecar) continue;
        const glow = emissiveSidecarFor(renderer.assets, id);
        if (!glow || !(glow.naturalWidth || glow.width) || !(glow.naturalHeight || glow.height)
            || glow.complete === false) return false;
    }
    return true;
}

// Installed coast state: the continuous field and its accessors, the classified
// coast/depth/cap/outer arrays, cliff/reflection roles, mirror bases and accents,
// coverage, and all cycle/RG/mirror-stop texture inputs (including lazy texels).
// Building references must resolve to this World's objects, never IDB clones.
export function captureCoastArtifact(renderer) {
    const field = renderer._coastField;
    const bake = renderer._coastBake;
    if (!field || !bake || bake.coast?.layer || bake.coast?.baked) return null;
    const { signedDistance, isWater, signedDistanceAtWorld, depthCapAt, ...fieldData } = field;
    const coast = bake.coast ? { ...bake.coast } : null;
    if (coast?.mirrorAccents) {
        const buildingKey = new Map([...renderer.world.buildings].map(([id, building]) => [building, id]));
        coast.mirrorAccents = coast.mirrorAccents.map(({ building, texels, ...accent }) => ({
            ...accent,
            buildingId: buildingKey.get(building),
            texels: texels.map(({ building: owner, ...texel }) => ({ ...texel, buildingId: buildingKey.get(owner) })),
        }));
    }
    return { field: fieldData, bake: { ...bake, coast, waterFields: bake.waterFields ? { ...bake.waterFields } : null } };
}

function byteField(value, count, Type = Uint8Array) {
    return value instanceof Type && value.length === count;
}

export function validCoastArtifact(snapshot) {
    const field = snapshot?.field;
    const bake = snapshot?.bake;
    if (field?.shoreRevision !== SHORE_REVISION || field.sub !== SUB || field.pad !== PAD || field.grid !== GRID
        || typeof field.key !== 'string' || !Number.isFinite(field.buildMs)
        || !byteField(field.signed, GRID * GRID, Float32Array)
        || !byteField(field.bankZone, MAP_SIZE * MAP_SIZE)
        || !byteField(field.caps, MAP_SIZE * MAP_SIZE)
        || !bake || typeof bake.key !== 'string' || !Number.isFinite(bake.fieldMs) || !Number.isFinite(bake.bakeMs)) return false;
    // W6.3 — the quay-course sample is optional (an older bake lacks it).
    if (bake.tideCourse != null && !(bake.tideCourse instanceof Uint8Array && bake.tideCourse.length % TIDE_COURSE_STRIDE === 0)) return false;
    const coast = bake.coast;
    if (coast === null) return bake.waterFields === null;
    if (!coast || !Number.isInteger(coast.x) || !Number.isInteger(coast.y)
        || !Number.isInteger(coast.cols) || !Number.isInteger(coast.rows)
        || coast.cols <= 0 || coast.rows <= 0 || coast.cols * coast.rows > 7_000_000
        || coast.baked !== null || coast.layer !== undefined) return false;
    const count = coast.cols * coast.rows;
    if (!byteField(coast.classes, count) || !byteField(coast.depth, count, Float32Array)
        || !byteField(coast.caps, count) || !byteField(coast.outer, count)) return false;
    for (const name of ['reflect', 'covered']) if (coast[name] !== undefined && !byteField(coast[name], count)) return false;
    if (coast.mirrorBase !== undefined && !byteField(coast.mirrorBase, count * 4)) return false;
    if (!Array.isArray(coast.mirrorAccents)) return false;
    for (const accent of coast.mirrorAccents) {
        if (accent.buildingId === undefined || typeof accent.type !== 'string' || !Array.isArray(accent.texels)) return false;
        for (const t of accent.texels) {
            // Fixture lamps use their baked RGB directly; only emissive window
            // accents carry sheet coordinates for the later room-gate lookup.
            if (t.buildingId !== accent.buildingId || !['at', 'x', 'y'].every(k => Number.isInteger(t[k]))
                || typeof t.lamp !== 'boolean'
                || (t.lamp ? !['sx', 'sy'].every(k => t[k] === undefined || Number.isInteger(t[k]))
                    : !['sx', 'sy'].every(k => Number.isInteger(t[k])))
                || !Array.isArray(t.rgb) || t.rgb.length !== 3 || !t.rgb.every(Number.isFinite)) return false;
        }
    }
    const water = bake.waterFields;
    return water?.cols === coast.cols && water.rows === coast.rows && water.x === coast.x && water.y === coast.y
        && typeof water.key === 'string' && typeof water.revision === 'string' && Number.isFinite(water.bakeMs)
        && byteField(water.cycleOffset, count) && byteField(water.coastField, count * 2) && byteField(water.mirrorStops, count * 2)
        && (water.texels === undefined || byteField(water.texels, count * 4));
}

function releaseCoastMoodLayer(layer) {
    if (!layer) return;
    releaseCanvasBackingStore(layer.canvas);
    releaseCanvasBackingStore(layer.back?.canvas);
    layer.canvas = null;
    if (layer.back) layer.back.canvas = null;
}

function releaseMirrorAccentLayers(cached) {
    if (!cached?.variants) return;
    for (const layers of cached.variants.values()) {
        for (const layer of layers || []) {
            releaseCanvasBackingStore(layer?.canvas);
            releaseCanvasBackingStore(layer?.emissive);
            if (layer?.rainCuts) {
                for (const cut of layer.rainCuts.values()) {
                    releaseCanvasBackingStore(cut?.canvas);
                    releaseCanvasBackingStore(cut?.emissive);
                }
                layer.rainCuts.clear();
            }
        }
    }
    cached.variants.clear();
}

function releaseTideOverlay(overlay) {
    if (!overlay?.layers) return;
    for (const layer of overlay.layers) releaseCanvasBackingStore(layer?.canvas);
}

export function restoreCoastArtifact(renderer, snapshot) {
    if (!validCoastArtifact(snapshot)) throw new Error('Invalid terrain coast artifact');
    const coast = snapshot.bake.coast ? { ...snapshot.bake.coast } : null;
    if (coast?.mirrorAccents) {
        coast.mirrorAccents = coast.mirrorAccents.map(({ buildingId, texels, ...accent }) => {
            const building = renderer.world.buildings.get(buildingId);
            if (!building || building.type !== accent.type) throw new Error('Unresolved terrain mirror building');
            return {
                ...accent,
                building,
                texels: texels.map(({ buildingId: owner, ...texel }) => ({ ...texel, building })),
            };
        });
    }
    const field = coastFieldFrom(snapshot.field);
    renderer._coastField = renderer.coastField = field;
    renderer._coastBake = { ...snapshot.bake, coast };
    releaseCoastMoodLayer(renderer._coastMoodLayer);
    renderer._coastMoodLayer = null;
    releaseMirrorAccentLayers(renderer._mirrorAccentLayers);
    renderer._mirrorAccentLayers = null;
    releaseTideOverlay(renderer._tideOverlay);
    renderer._tideOverlay = null;
}

// ---------------------------------------------------------------------------
// Water classification (3.4)

// Cell classes kept per lattice cell for reflections and the Canvas mood
// layer: 0 untouched, 1 wet sand, 2 foam, 3.. water stop k = class - 3.
const CLASS_NONE = 0;
const CLASS_WET = 1;
const CLASS_FOAM = 2;
const CLASS_WATER = 3;

function depthStop(sd, cap, i, j) {
    const bounds = cap === RIVER_CAP ? RIVER_DEPTH_BOUNDS : DEPTH_BOUNDS;
    const limit = cap === RIVER_CAP ? RIVER_STOP_LIMIT : cap;
    let stop = 0;
    const threshold = bayer(i, j);
    for (let k = 0; k < bounds.length && k < limit; k++) {
        const bound = bounds[k];
        if (sd >= bound + DEPTH_DITHER_HALF) {
            stop = k + 1;
            continue;
        }
        if (sd > bound - DEPTH_DITHER_HALF) {
            const p = (sd - (bound - DEPTH_DITHER_HALF)) / (DEPTH_DITHER_HALF * 2);
            if (p > threshold) stop = k + 1;
        }
        break;
    }
    return stop;
}

// Class of a lattice cell from its signed distance (tiles): dithered wet sand
// on the land side, the foam lace at the waterline, then the depth stops.
function waterClass(sd, cap, i, j, offset = 0) {
    if (sd <= 0) {
        if (sd < WET_SAND_DITHER) return CLASS_NONE;
        if (sd < WET_SAND_BAND && bayer(i, j) > 0.5) return CLASS_NONE;
        return CLASS_WET;
    }
    if (sd < FOAM_BAND && bayer(i, j) < 0.5) return CLASS_FOAM;
    if (sd < FOAM_SPARSE_BAND && bayer(i + 1, j + 2) < 0.1875) return CLASS_FOAM;
    return CLASS_WATER + depthStop(sd + offset, cap, i, j);
}

function isRippleSeed(i, j) {
    return hash2(i, j, 131) < RIPPLE_SEED_DENSITY;
}

function* coastTileList(renderer) {
    const out = [];
    for (let ty = 0; ty < MAP_SIZE; ty++) {
        yield;
        for (let tx = 0; tx < MAP_SIZE; tx++) {
            let near = (tx <= 1 && ty < MAP_SIZE - 1) || (ty <= 1 && tx < MAP_SIZE - 1);
            for (let dy = -1; dy <= 1 && !near; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const x = tx + dx;
                    const y = ty + dy;
                    if (x < 0 || y < 0 || x >= MAP_SIZE || y >= MAP_SIZE) continue;
                    if (isVisualWater(renderer, `${x},${y}`)) { near = true; break; }
                }
            }
            if (near) out.push(tx, ty);
        }
    }
    return out;
}

// W1 council fix — a wet-sand cell whose nearest shore is a bank face (bank
// zones 1–4 and 6) keeps no strand: the face meets the land directly, never
// a sand strip on top of it. Walks down the coast field's gradient to the
// contour and reads the zone of the tiles there (the contour's own tile and
// the one a third of a tile seaward, which the classifier marks).
function faceBanked(field, u, v, sd) {
    const zones = field.bankZone;
    if (!zones) return false;
    const e = 0.04;
    const gx = field.signedDistance(u + e, v) - field.signedDistance(u - e, v);
    const gy = field.signedDistance(u, v + e) - field.signedDistance(u, v - e);
    const g = Math.hypot(gx, gy);
    if (!(g > 1e-6)) return false;
    const reach = sd < 0 ? -sd : 0;
    for (let k = 0; k < 2; k++) {
        const d = reach + k * 0.34;
        const x = Math.round(u + gx / g * d);
        const y = Math.round(v + gy / g * d);
        if (x < 0 || y < 0 || x >= MAP_SIZE || y >= MAP_SIZE) continue;
        const zone = zones[y * MAP_SIZE + x];
        if (zone !== 0 && zone !== 5) return true;
    }
    return false;
}

function landPaved(renderer, wx, wy, tx, ty) {
    const ground = renderer.groundField;
    const CLASS = ground?.CLASS;
    if (ground?.classAt && CLASS) {
        const cls = ground.classAt(wx, wy);
        return cls === CLASS.ROAD || cls === CLASS.PLAZA;
    }
    const key = `${tx},${ty}`;
    return Boolean(renderer.pathTiles?.has(key) || renderer.townSquareTiles?.has(key)
        || renderer.mainAvenueTiles?.has(key) || renderer.commandCenterRoadTiles?.has(key));
}

/**
 * Classify every 2x2 lattice cell of the coast tiles. Returns a compact
 * record: the world-px rect it covers and a per-cell class/colour buffer.
 */
function* classifyCoast(renderer, field) {
    const list = yield* coastTileList(renderer);
    if (!list.length) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < list.length; k += 2) {
        if ((k & 15) === 0) yield;
        const cx = (list[k] - list[k + 1]) * HALF_W;
        const cy = (list[k] + list[k + 1]) * HALF_H;
        minX = Math.min(minX, cx - HALF_W);
        maxX = Math.max(maxX, cx + HALF_W);
        minY = Math.min(minY, cy - HALF_H);
        maxY = Math.max(maxY, cy + HALF_H);
    }
    // The shelf continues past every map edge into the outer ocean: where
    // the sea reaches the edge a shallow margin deepens into it, and along
    // the far (NW/NE) edges land ends in a beach instead of a cut.
    const southY = (MAP_SIZE - 1) * TILE_HEIGHT + HALF_H;
    maxY = Math.max(maxY, southY + OUTER_SHELF_TILES * TILE_HEIGHT);
    minY = Math.min(minY, -HALF_H - OUTER_SHELF_TILES * TILE_HEIGHT);
    minX = Math.min(minX, -(MAP_SIZE * HALF_W) - OUTER_SHELF_TILES * TILE_WIDTH);
    maxX = Math.max(maxX, MAP_SIZE * HALF_W + OUTER_SHELF_TILES * TILE_WIDTH);
    minX = Math.floor(minX / 2) * 2;
    minY = Math.floor(minY / 2) * 2;
    const cols = Math.ceil((maxX - minX) / 2);
    const rows = Math.ceil((maxY - minY) / 2);
    const classes = new Uint8Array(cols * rows);
    const depth = new Float32Array(cols * rows);
    // Per cell: the stop cap its texels bake under (0 = not coast), and 1
    // for outer-shelf cells, whose texels hand over to the open sea.
    const caps = new Uint8Array(cols * rows);
    const outer = new Uint8Array(cols * rows);
    for (let k = 0; k < list.length; k += 2) {
        if ((k & 15) === 0) yield;
        const tx = list[k];
        const ty = list[k + 1];
        const cap = field.caps[ty * MAP_SIZE + tx] || depthCapFor('sea');
        const cx = (tx - ty) * HALF_W;
        const cy = (tx + ty) * HALF_H;
        const c0 = Math.floor((cx - HALF_W - minX) / 2);
        const c1 = Math.ceil((cx + HALF_W - minX) / 2);
        const r0 = Math.floor((cy - HALF_H - minY) / 2);
        const r1 = Math.ceil((cy + HALF_H - minY) / 2);
        for (let r = Math.max(0, r0); r < Math.min(rows, r1); r++) {
            const wy = minY + r * 2 + 1;
            for (let c = Math.max(0, c0); c < Math.min(cols, c1); c++) {
                const wx = minX + c * 2 + 1;
                const u = wy / TILE_HEIGHT + wx / TILE_WIDTH;
                const v = wy / TILE_HEIGHT - wx / TILE_WIDTH;
                // A cell straddling the world diamond's edge belongs to the
                // edge tile, so no transparent 1 px teeth open onto the ocean.
                const ut = Math.min(MAP_SIZE - 1, Math.max(0, Math.floor(u + 0.5)));
                const vt = Math.min(MAP_SIZE - 1, Math.max(0, Math.floor(v + 0.5)));
                if (ut !== tx || vt !== ty) continue;
                if (u < -0.56 || v < -0.56 || u > MAP_SIZE - 0.44 || v > MAP_SIZE - 0.44) continue;
                const sd = field.signedDistance(u, v);
                const cell = r * cols + c;
                depth[cell] = sd;
                const cls = waterClass(sd, cap, wx - 1, wy - 1);
                if (cls === CLASS_WET && (landPaved(renderer, wx, wy, tx, ty) || faceBanked(field, u, v, sd))) continue;
                caps[cell] = cap;
                classes[cell] = cls;
            }
        }
    }
    // Outer shelf: cells beyond the map edges take the signed distance at the
    // nearest in-map point plus how far past the edge they sit (`outerShelfSd`),
    // so the shelf deepens through stops 4-6 into the open sea. Land on the far
    // edges, whose cliff faces away, is held BACK_SHORE_SD inland so it grows
    // a wobbling wet-sand and foam beach; under the SW/SE cliffs the shelf
    // starts at stop 3. Every texel here is clamped to the open sea's stop at
    // its row, and the texels that come out as the deepest stop stay clear:
    // the open sea (COMPOSITE_FRAGMENT / `drawOuterOcean`) paints them with
    // the same per-texel rule, so the handover has no seam.
    const first = -0.44;
    const last = MAP_SIZE - 0.56;
    for (let r = 0; r < rows; r++) {
        yield;
        const wy = minY + r * 2 + 1;
        for (let c = 0; c < cols; c++) {
            const wx = minX + c * 2 + 1;
            const u = wy / TILE_HEIGHT + wx / TILE_WIDTH;
            const v = wy / TILE_HEIGHT - wx / TILE_WIDTH;
            const lower = u > MAP_SIZE - 0.44 || v > MAP_SIZE - 0.44;
            if (!lower && u >= -0.5 && v >= -0.5) continue;
            const cell = r * cols + c;
            if (caps[cell] || classes[cell] !== CLASS_NONE) continue;
            const uc = Math.min(Math.max(u, first), last);
            const vc = Math.min(Math.max(v, first), last);
            // N8 — the distance past the diamond is Euclidean in tile space,
            // so past a map corner the shelf contours round into arcs
            // instead of straight chevrons echoing the diamond.
            const excess = Math.hypot(u - uc, v - vc);
            if (excess > OUTER_SHELF_TILES) continue;
            const sd = outerShelfSd(field, u, v, uc, vc, excess, lower);
            depth[cell] = sd;
            caps[cell] = OUTER_CAP;
            outer[cell] = 1;
            const cls = outerClass(waterClass(sd, OUTER_CAP, wx - 1, wy - 1), wx - 1, wy - 1);
            if (cls !== CLASS_NONE) classes[cell] = cls;
        }
    }
    return { x: minX, y: minY, cols, rows, classes, depth, caps, outer, bankZone: field.bankZone, contactFoot: new Map() };
}

// 3.3 — the outer shelf's signed distance (tiles) past the map edge.
function outerShelfSd(field, u, v, uc, vc, excess, lower) {
    const edgeSd = field.signedDistance(uc, vc);
    const seaEdge = field.signedDistance(Math.max(uc, 0.25), Math.max(vc, 0.25)) > 0.35;
    if (edgeSd > 0 && (lower || seaEdge)) {
        const base = Math.min(edgeSd, SHELF_SEA_EDGE_SD);
        const shore = Math.max(0, Math.min(excess, (FOAM_SPARSE_BAND - base) / SHELF_NEAR_RATE));
        const reach = shore + (excess - shore) * shelfWidthScale(uc, vc, excess);
        const deepen = Math.min(reach, SHELF_NEAR_TILES) * SHELF_NEAR_RATE
            + Math.max(0, reach - SHELF_NEAR_TILES) * SHELF_FAR_RATE;
        return base + deepen + (valueNoise(u + 17, v - 11) - 0.5) * 2 * SHELF_WOBBLE * Math.min(1, reach)
            + (valueNoise(u * 0.35 + 41, v * 0.35 - 23) - 0.5) * 2 * SHELF_FAR_WOBBLE
                * Math.min(1, Math.max(0, (reach - 0.5) / 1.5));
    }
    if (!lower) {
        const rawSd = field.signedDistance(u, v);
        if (rawSd <= FOAM_SPARSE_BAND) return rawSd;
        const waterReach = (rawSd - FOAM_SPARSE_BAND) * shelfWidthScale(uc, vc, excess);
        const deepen = Math.min(waterReach, SHELF_NEAR_TILES) * SHELF_NEAR_RATE
            + Math.max(0, waterReach - SHELF_NEAR_TILES) * SHELF_FAR_RATE;
        return FOAM_SPARSE_BAND + deepen
            + (valueNoise(u + 17, v - 11) - 0.5) * 2 * SHELF_WOBBLE * Math.min(1, waterReach)
            + (valueNoise(u * 0.35 + 41, v * 0.35 - 23) - 0.5) * 2 * SHELF_FAR_WOBBLE
                * Math.min(1, Math.max(0, (waterReach - 0.5) / 1.5));
    }
    const landShare = Math.min(1, Math.max(0, -edgeSd / BACK_SHORE_SD));
    const base = SHELF_CLIFF_SD * landShare;
    const cliffReach = Math.max(0, excess - (CLIFF_FACE / TILE_HEIGHT) * landShare);
    const shore = Math.max(0, Math.min(cliffReach, (FOAM_SPARSE_BAND - base) / SHELF_NEAR_RATE));
    const reach = shore + (cliffReach - shore) * shelfWidthScale(uc, vc, excess);
    const deepen = Math.min(reach, SHELF_NEAR_TILES) * SHELF_NEAR_RATE
        + Math.max(0, reach - SHELF_NEAR_TILES) * SHELF_FAR_RATE;
    return base + deepen + (valueNoise(u + 17, v - 11) - 0.5) * 2 * SHELF_WOBBLE * Math.min(1, reach)
        + (valueNoise(u * 0.35 + 41, v * 0.35 - 23) - 0.5) * 2 * SHELF_FAR_WOBBLE
            * Math.min(1, Math.max(0, (reach - 0.5) / 1.5));
}

// The halo width's scale on the reach at `excess` tiles past the map edge
// point (uc, vc): low-frequency noise (contrast stretched, so the extremes
// are common rather than rare) near the edge, handing back to 1 by
// SHELF_WIDTH_FADE_TILES (monotonic in `excess`).
function shelfWidthScale(uc, vc, excess) {
    const n = valueNoise(uc * SHELF_WIDTH_FREQ + 13, vc * SHELF_WIDTH_FREQ + 29);
    const spread = Math.min(1, Math.max(-1, (n - 0.5) * 2 * SHELF_WIDTH_CONTRAST));
    const scale = 1 + spread * (spread < 0 ? SHELF_WIDTH_WIDEN : SHELF_WIDTH_NARROW);
    const hand = Math.min(1, Math.max(0, (excess - SHELF_NEAR_TILES) / (SHELF_WIDTH_FADE_TILES - SHELF_NEAR_TILES)));
    return scale + (1 - scale) * hand;
}

// An outer-shelf texel's class at world texel (x, y): the shelf paints only
// where it is shallower than the open sea's own stop at that texel; every
// other outer texel is left clear for the open sea, which paints the same
// stop plus the horizon's haze and sky-reflection courses (so no shelf
// trapezoid sits under the horizon band north of the island).
function outerClass(cls, x, y) {
    if (cls < CLASS_WATER) return cls;
    const stop = cls - CLASS_WATER;
    return stop >= openSeaStopAt(openSeaDepthAt(x, y), bayer(x, y)) ? CLASS_NONE : cls;
}

// The signed distance at one texel (ox, oy in {0, 1}) of cell (c, r):
// bilinear between the cell centre and its neighbours, a quarter cell away.
// Only neighbours on the same side of the map edge count: an in-map cell
// keeps the field's raw distance (often far past its stop cap near the
// edge), so blending it into an outer-shelf texel would push that texel to
// the deepest stop and leave it clear, a 1-texel seam along the whole edge.
function texelSd(coast, c, r, ox, oy) {
    const { cols, rows, depth, caps, outer } = coast;
    const self = r * cols + c;
    const own = depth[self];
    const side = outer[self];
    const at = (cc, rr) => {
        if (cc < 0 || rr < 0 || cc >= cols || rr >= rows) return own;
        const k = rr * cols + cc;
        return caps[k] && outer[k] === side ? depth[k] : own;
    };
    const nc = ox ? c + 1 : c - 1;
    const nr = oy ? r + 1 : r - 1;
    const top = own + (at(nc, r) - own) * 0.25;
    const below = at(c, nr);
    const bottom = below + (at(nc, nr) - below) * 0.25;
    return top + (bottom - top) * 0.25;
}

// Per-texel roles in the coast buffer beyond the water classes: an outer
// texel the open sea paints (left clear), a cliff or boulder texel, and a
// baked reflection (a mixed colour, not a stop).
const TEXEL_OPEN = 249;
const TEXEL_LAND = 250;
const TEXEL_MIRROR = 251;

// `snowCover` (0..1, the ground bake's snow bucket / 4): the outer spits take
// snow by the in-map sand's rule (GroundBake: sand lies at 0.6 of the cover,
// a texel snowy under 0.1 + 0.88 x that, each by the snow stop of its rank),
// on their own world-locked noise, so a winter beach has no bare seam at the
// map edge.
function outerSpitSandRgb(x, y, sd, snowCover) {
    const col = x >> 1;
    const pocket = valueNoise(x / 84, y / 42 + 13.7);
    let rgb;
    let rank;
    // The last high tide left a broken line of pale shell and dark shingle
    // on the dry side of the capes. Trace the same contour as the foam.
    const wrack = Math.abs(x) < 620 && sd < -0.35 && sd > -0.43 && hash2(col, y, 821) < 0.35;
    if (wrack) {
        rank = hash2(col, y, 823) < 0.45 ? 2 : 4;
        rgb = rank === 2 ? CLIFF[3] : SAND[4];
    } else if (pocket > 0.44 && hash2(col, y, 813) < (pocket - 0.44) * 0.32) {
        const g = hash2(col, y, 817);
        rank = g > 0.66 ? 4 : g > 0.26 ? 3 : 2;
        rgb = STONE[rank];
    } else {
        const n = valueNoise(x / 18, y / 9 + 4.3);
        rank = n > 0.62 ? 3 : n < 0.28 ? 1 : 2;
        rgb = SAND[rank];
    }
    if (snowCover > 0) {
        const noise = valueNoise(x / 30, y / 15 + 9.1) + bayer(col, y) * 0.1;
        if (noise < 0.1 + snowCover * 0.6 * 0.88) rgb = SNOW[SPIT_SNOW_TONE_BY_RANK[rank]];
    }
    return coastHazeRgb(rgb, y);
}

// 3.3 (c) — every coast colour decision per world texel: the class of each
// texel from its own signed distance and its own Bayer threshold, sparse 3x1
// ripple dashes one stop lighter in the middle stops. `buf.role` keeps each
// texel's class for the cliff and the reflections.
// Index the few authored features by tile so most sea texels take the fast path.
const bathyTiles = new Map();
for (const f of BATHYMETRY_FEATURES) {
    const points = f.points || [f.center];
    const r = f.r || Math.max(f.rx, f.ry);
    const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
    for (let v = Math.floor(Math.min(...ys) - r); v <= Math.max(...ys) + r; v++) {
        for (let u = Math.floor(Math.min(...xs) - r); u <= Math.max(...xs) + r; u++) {
            const key = v * 128 + u;
            if (!bathyTiles.has(key)) bathyTiles.set(key, []);
            bathyTiles.get(key).push(f);
        }
    }
}

export function bathyOffset(u, v) {
    const features = bathyTiles.get(Math.floor(v) * 128 + Math.floor(u));
    if (!features) return 0;
    let offset = 0;
    for (const f of features) {
        let d2 = Infinity;
        if (f.points) {
            for (let i = 1; i < f.points.length; i++) {
                const [x, y] = f.points[i - 1];
                const dx = f.points[i][0] - x, dy = f.points[i][1] - y;
                const t = clamp01(((u - x) * dx + (v - y) * dy) / (dx * dx + dy * dy));
                d2 = Math.min(d2, ((u - x - t * dx) ** 2 + (v - y - t * dy) ** 2) / (f.r * f.r));
            }
        } else {
            const du = u - f.center[0], dv = v - f.center[1];
            const angle = f.angle || 0, cs = Math.cos(angle), sn = Math.sin(angle);
            d2 = ((du * cs + dv * sn) / (f.rx || f.r)) ** 2 + ((dv * cs - du * sn) / (f.ry || f.r)) ** 2;
        }
        if (d2 < 1) offset += f.offset * (1 - d2) ** 2;
    }
    return offset;
}

// W2.4 — the rim ice of a lagoon texel at signed distance `sd` (tiles) with
// band `band`: `snow[1]` on the inner (shore) half, `snow[0]` on the outer,
// a 1-texel 4x4 Bayer seam between.
function rimIceRgb(sd, band, x, y) {
    const d = sd - band / 2;
    const inner = d < -ICE_SEAM / 2 || (d < ICE_SEAM / 2 && bayer(x, y) < 0.5);
    return SNOW[inner ? 1 : 0];
}

/** W2.4 — the rim ice band (tiles) of a lagoon at snow bucket `bucket` (0 none). */
export function rimIceBand(bucket) {
    return ICE_BAND[Math.max(0, Math.min(4, Math.round(Number(bucket) || 0)))];
}

/** W2.4 — the jittered rim ice reach (tiles) at world texel (x, y) for `band`. */
export function rimIceReach(band, x, y) {
    return band * (0.75 + 0.5 * hash2(x >> 1, y, 977));
}

function* paintCoastTexels(buf, coast, snowCover = 0) {
    const { data, w, role } = buf;
    const { cols, rows, caps, outer } = coast;
    // W2.4 — the calm lagoons' rim ice (the snow bucket is snowCover x 4).
    const iceBand = rimIceBand(snowCover * 4);
    coast.iceBand = iceBand;
    coast.ice = iceBand > 0 ? new Uint8Array(cols * rows) : null;
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            if ((c & 255) === 0) yield;
            const cell = r * cols + c;
            const cap = caps[cell];
            if (!cap) continue;
            const frozen = iceBand > 0 && cap === LAGOON_CAP && !outer[cell];
            for (let oy = 0; oy < 2; oy++) {
                const y = coast.y + r * 2 + oy;
                for (let ox = 0; ox < 2; ox++) {
                    const x = coast.x + c * 2 + ox;
                    const sd = texelSd(coast, c, r, ox, oy);
                    const u = (y + 0.5) / TILE_HEIGHT + (x + 0.5) / TILE_WIDTH;
                    const v = (y + 0.5) / TILE_HEIGHT - (x + 0.5) / TILE_WIDTH;
                    let sdClass = sd;
                    if (frozen && sd > 0) {
                        // Ice is land to the bake: no mirror, swash or foam;
                        // the foam lace starts at the ice's edge instead.
                        const reach = rimIceReach(iceBand, x, y);
                        const at = (r * 2 + oy) * w + c * 2 + ox;
                        if (sd < reach) {
                            role[at] = TEXEL_LAND;
                            putRgb(data, at * 4, rimIceRgb(sd, iceBand, x, y));
                            coast.ice[cell] = 1;
                            continue;
                        }
                        if (sd - reach < FOAM_SPARSE_BAND) sdClass = sd - reach;
                    }
                    let cls = waterClass(sdClass, cap, x, y, sd > 0 ? bathyOffset(u, v) : 0);
                    const at = (r * 2 + oy) * w + c * 2 + ox;
                    if (outer[cell] && cls >= CLASS_WATER) {
                        const kept = outerClass(cls, x, y);
                        // 3.3 — where the open sea is at its deepest too, the
                        // shelf keeps painting its deepest stop a little past
                        // its last contour, so the terrain ends inside one stop
                        // and its 4-5 contour is its own, never the handover.
                        const handover = kept === CLASS_NONE && cls === CLASS_WATER + OPEN_SEA_DEEPEST
                            && sd < DEPTH_BOUNDS[4] + SHELF_HANDOVER_SD + (seaBandBend(x, 9) + 12 * (bayer(x, y) - 0.5)) / TILE_HEIGHT
                            && openSeaStopAt(openSeaDepthAt(x, y), bayer(x, y)) === OPEN_SEA_DEEPEST;
                        if (kept === CLASS_NONE && !handover) {
                            role[at] = TEXEL_OPEN;
                            continue;
                        }
                    } else if (cls >= CLASS_WATER) {
                        // 3.3 — in-map water is never deeper than the open sea
                        // on its row: near the horizon the sea lightens toward
                        // stop 2, and the island's far-corner sea follows it
                        // (no deep in-map wedge against a lighter ocean).
                        cls = Math.min(cls, CLASS_WATER + openSeaStopAt(openSeaDepthAt(x, y), bayer(x, y)));
                    }
                    if (cls === CLASS_NONE) {
                        if (outer[cell] && sd <= 0) {
                            const u = y / TILE_HEIGHT + x / TILE_WIDTH;
                            const v = y / TILE_HEIGHT - x / TILE_WIDTH;
                            if (u <= MAP_SIZE - 0.44 && v <= MAP_SIZE - 0.44) {
                                role[at] = TEXEL_LAND;
                                putRgb(data, at * 4, outerSpitSandRgb(x, y, sd, snowCover));
                                markCell(coast, x, y, { land: true });
                            }
                        }
                        continue;
                    }
                    if (cls >= CLASS_WATER + 2 && cls <= CLASS_WATER + 3
                        && (isRippleSeed(x, y) || isRippleSeed(x - 1, y) || isRippleSeed(x - 2, y))) {
                        cls -= 1;
                    }
                    role[at] = cls;
                    putRgb(data, at * 4, colourForClass(cls, sd));
                    // A cell whose centre fell to the open sea (or land) but
                    // holds a painted water texel is water for the material
                    // map, so that texel takes the water response too.
                    if (cls >= CLASS_FOAM && coast.classes[cell] === CLASS_NONE) coast.classes[cell] = cls;
                }
            }
        }
    }
}

function colourForClass(cls, sd) {
    if (cls === CLASS_WET) return sd > WET_SAND_EDGE ? WET_SAND_DARK : WET_SAND;
    if (cls === CLASS_FOAM) return sd < FOAM_BAND * 0.5 ? FOAM_CREST : FOAM;
    return COAST_WATER_STOPS[cls - CLASS_WATER];
}

// ---------------------------------------------------------------------------
// The coast buffer: the coast rect's pixels, one world texel each.

function bufferIndex(buf, x, y) {
    const i = x - buf.x;
    const j = y - buf.y;
    return i < 0 || j < 0 || i >= buf.w || j >= buf.h ? -1 : j * buf.w + i;
}

// The water stop index a texel shows (or would show, for an open-sea texel),
// or -1 when it is not open water.
function texelStop(buf, at, x, y) {
    const role = buf.role[at];
    if (role === TEXEL_OPEN) return openSeaStopAt(openSeaDepthAt(x, y), bayer(x, y));
    return role >= CLASS_WATER && role < TEXEL_OPEN ? role - CLASS_WATER : -1;
}

// Mark the coast lattice cell under texel (x, y): water material for an
// open-sea texel a reflection or cliff now paints, the reflection course for
// the resident row ripple (3.6's G flag), and land under a cliff face.
function markCell(coast, x, y, { water = false, reflect = 0, land = false } = {}) {
    const c = (x - coast.x) >> 1;
    const r = (y - coast.y) >> 1;
    if (c < 0 || r < 0 || c >= coast.cols || r >= coast.rows) return;
    const cell = r * coast.cols + c;
    if (land) coast.classes[cell] = CLASS_NONE;
    if (water && coast.classes[cell] < CLASS_WATER) coast.classes[cell] = CLASS_WATER + OPEN_SEA_DEEPEST;
    if (reflect) {
        coast.reflect ||= new Uint8Array(coast.classes.length);
        coast.reflect[cell] = Math.max(coast.reflect[cell], reflect);
    }
}

// 3.7 — the water stop a mirror texel (coast buffer index `at`, `w` texels a
// row) was painted over, + 1 (0: not a mirror), for the storm fade.
function recordContact(coast, at, src, alpha) {
    const coverage = Math.round(alpha * 255);
    if (coverage > 0) coast.contactSamples.set(at, (src[0] | (src[1] << 8) | (src[2] << 16) | (coverage << 24)) >>> 0);
}

// Fine coverage is finalized after the opaque bridge decks and foundations land.
function* packCoastContacts(samples, exposure, cols) {
    const stride = cols * 2;
    const byRow = [];
    let count = 0, visited = 0;
    for (const at of samples.keys()) {
        if ((++visited & 1023) === 0) yield;
        const x = at % stride, y = Math.floor(at / stride);
        if (!(exposure[(y >> 1) * cols + (x >> 1)] & (1 << ((x & 1) + 2 * (y & 1))))) continue;
        (byRow[y] ||= []).push(at);
        count++;
    }
    const bytes = new Uint8Array(count * 8);
    const view = new DataView(bytes.buffer);
    let offset = 0;
    for (const row of byRow) {
        if (!row) continue;
        yield;
        for (const at of row.sort((a, b) => a - b)) {
            view.setUint32(offset, at, true);
            view.setUint32(offset + 4, samples.get(at), true);
            offset += 8;
        }
    }
    return bytes;
}

function markMirrorBase(coast, w, at, stop) {
    coast.mirrorBase ||= new Uint8Array(w * coast.rows * 2);
    coast.mirrorBase[at] = Math.max(0, stop) + 1;
}

function readRgb(data, o) {
    return [data[o], data[o + 1], data[o + 2]];
}

// 3.5 — a reflected cliff texel: `mix(stopColour, src x MIRROR_DIM, a)`.
const MIRROR_DIM = 0.84;
function mirrorRgb(base, src, alpha) {
    return mixRgb(base, [src[0] * MIRROR_DIM, src[1] * MIRROR_DIM, src[2] * MIRROR_DIM], alpha);
}

// ---------------------------------------------------------------------------
// The shoreline mass (3.5)

// Cliff geometry in world px: the face height wanders +-CLIFF_FACE_WOBBLE on
// three octaves of value noise (a 48 px swell, a 17 px ripple and a 7 px
// grain, amplitudes CLIFF_FACE_OCTAVE_AMPS), so the waterline moves at
// least 6 px along any four-tile run even after its 2:1 slope is removed;
// boulders (2:1, rx 3-5, ry 2-3) pile along the foot in two rows.
const CLIFF_FACE_WOBBLE = 8;
const CLIFF_FACE_SWELL_PX = 48;
const CLIFF_FACE_RIPPLE_PX = 17;
const CLIFF_FACE_GRAIN_PX = 7;
const CLIFF_FACE_OCTAVE_AMPS = Object.freeze([6, 6, 3]);
// The revetment: a back row seated up on the wet foot and a front row
// standing in the water, each present at a low-frequency "heap" share, so
// the rubble runs in heaps and thin stretches, never as an even dotted row;
// together they cover 60-80 % of the foot (3.5).
const BOULDER_ROWS = Object.freeze([
    Object.freeze({ salt: 0, lift: 3, presence: 0.25, heap: 0.55 }),
    Object.freeze({ salt: 1, lift: 0, presence: 0.38, heap: 0.45 }),
]);
const BOULDER_HEAP_PX = 56;
// Rock fractures: at most one per cell of this many columns (upper / lower
// stratum), on this share of cells, so blocks read as bedded rock rather
// than planks.
const FRACTURE_CELL_UPPER = 13;
const FRACTURE_CELL_LOWER = 8;
const FRACTURE_SHARE = 0.6;
// The palisade band of the cliff's mirror: the village wall stands back from
// the edge (its base PALISADE_SETBACK_MAX rows above it at most), so in the
// water its lowest 2 x setback rows hide behind the face's own mirror and the
// band shows the wall from there up (within PALISADE_REACH rows of its base),
// at most PALISADE_ROWS rows (`palisadeColumns`).
const PALISADE_ROWS = 14;
const PALISADE_SETBACK_MAX = 16;
const PALISADE_SPAN = 4;
const PALISADE_REACH = 72;

function edgeSides() {
    const last = MAP_SIZE - 1;
    const east = { x: last * HALF_W + HALF_W, y: last * HALF_H };
    const south = { x: 0, y: last * TILE_HEIGHT + HALF_H };
    const west = { x: -last * HALF_W - HALF_W, y: last * HALF_H };
    return [
        // SE face: tileX = MAP-1 edge, faces down-right, in key shadow.
        { a: east, b: south, face: 'se', edgeU: true, salt: 1 },
        // SW face: tileY = MAP-1 edge, faces down-left, takes the key.
        { a: south, b: west, face: 'sw', edgeU: false, salt: 2 },
    ];
}

function edgeYAt(side, x) {
    const t = (x + 0.5 - side.a.x) / (side.b.x - side.a.x);
    return Math.floor(side.a.y + (side.b.y - side.a.y) * t);
}

function cliffFaceAt(side, x, plain) {
    if (plain) return CLIFF_FACE;
    const swell = valueNoise(x / CLIFF_FACE_SWELL_PX, side.salt * 7.3);
    const ripple = valueNoise(x / CLIFF_FACE_RIPPLE_PX, side.salt * 7.3 + 19.1);
    const grain = valueNoise(x / CLIFF_FACE_GRAIN_PX, side.salt * 7.3 + 41.7);
    const [a, b, c] = CLIFF_FACE_OCTAVE_AMPS;
    const wobble = Math.round((swell - 0.5) * 2 * a + (ripple - 0.5) * 2 * b + (grain - 0.5) * 2 * c);
    return CLIFF_FACE + Math.max(-CLIFF_FACE_WOBBLE, Math.min(CLIFF_FACE_WOBBLE, wobble));
}

// A partial vertical fracture in a stratum `rows` tall: at most one per
// `cell` columns, present on FRACTURE_SHARE of cells, running a hashed span
// of rows; the column right of it is the next block's lit edge. Null where
// column `x` is neither.
function fractureAt(x, cell, salt, rows) {
    const k = Math.floor(x / cell);
    if (hash2(k, salt, 409) > FRACTURE_SHARE) return null;
    const at = k * cell + Math.floor(hash2(k, salt, 401) * (cell - 1));
    if (x !== at && x !== at + 1) return null;
    const from = Math.floor(hash2(k, salt, 419) * 4);
    return { lit: x === at + 1, from, to: Math.max(from + 3, rows - Math.floor(hash2(k, salt, 421) * 5)) };
}

// Edge tiles whose columns keep a plain face with no revetment: building
// footprints, the Harbor slip (its water apron) and bridges.
function cliffPlainTiles(renderer) {
    const keys = buildingFootprintKeys(renderer);
    for (const key of renderer.harborWaterApronTiles || []) keys.add(key);
    for (const key of renderer.bridgeTiles || []) keys.add(key);
    return keys;
}

// The village wall sprites' pixels, for the palisade band of the reflection.
function* wallPixels(renderer) {
    const out = [];
    for (const sprite of renderer.districtPropSprites || []) {
        yield;
        if (!String(sprite?.id || '').startsWith('village.wall.')) continue;
        const cached = sprite._getCachedCanvas?.();
        const canvas = cached?.canvas;
        if (!canvas?.width || !canvas.height) continue;
        try {
            const data = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height).data;
            out.push({ x: cached.x, y: cached.y, w: canvas.width, h: canvas.height, data });
        } catch {
            // A tainted or lost canvas simply reflects no palisade.
        }
    }
    return out;
}

function wallTexel(walls, x, y) {
    for (const wall of walls) {
        const i = x - wall.x;
        const j = y - wall.y;
        if (i < 0 || j < 0 || i >= wall.w || j >= wall.h) continue;
        const o = (j * wall.w + i) * 4;
        if (wall.data[o + 3] >= 128) return readRgb(wall.data, o);
    }
    return null;
}

// Per column of one side, where the palisade stands behind the edge: `lift`
// (2 x its setback, the rows of it the face's mirror hides) and `rows` (how
// many of its rows above those the band shows). The setback is the median of
// the nearest wall texel over +-PALISADE_SPAN columns, so neither the gaps
// between pickets nor a low post foot moves the base.
function* palisadeColumns(walls, side, x0, x1) {
    const out = new Map();
    if (!walls.length) return out;
    const setback = new Map();
    for (let x = x0; x < x1; x++) {
        if ((x & 15) === 0) yield;
        const edgeY = edgeYAt(side, x);
        for (let k = 0; k < PALISADE_SETBACK_MAX; k++) {
            if (!wallTexel(walls, x, edgeY - 1 - k)) continue;
            setback.set(x, k);
            break;
        }
    }
    for (let x = x0; x < x1; x++) {
        if ((x & 15) === 0) yield;
        const near = [];
        for (let dx = -PALISADE_SPAN; dx <= PALISADE_SPAN; dx++) {
            const k = setback.get(x + dx);
            if (k != null) near.push(k);
        }
        if (!near.length) continue;
        near.sort((a, b) => a - b);
        const base = near[near.length >> 1];
        const edgeY = edgeYAt(side, x);
        let top = -1;
        for (let k = base + PALISADE_REACH; k >= base && top < 0; k--) {
            if (wallTexel(walls, x, edgeY - 1 - k)) top = k;
        }
        const lift = base * 2;
        const rows = Math.min(PALISADE_ROWS, top + 1 - lift);
        if (rows > 0) out.set(x, { lift, rows });
    }
    return out;
}

// The boulder revetment along one side: two rows of overlapping 2:1 boulders
// (a back row up on the wet foot, a front row standing in the water), each
// present where a low-frequency heap noise allows, hash-seeded, back to front.
function sideBoulders(side, x0, x1, plainAt) {
    const boulders = [];
    for (const row of BOULDER_ROWS) {
        let x = x0 + row.salt * 2;
        let slot = 0;
        while (x < x1) {
            const s = slot * 2 + row.salt;
            const rx = 3 + Math.floor(hash2(s, side.salt, 311) * 3);
            const ry = 2 + Math.floor(hash2(s, side.salt, 313) * 2);
            const cx = x + rx;
            const heap = valueNoise(cx / BOULDER_HEAP_PX, side.salt * 3.1 + row.salt * 5.7);
            if (hash2(s, side.salt, 317) < row.presence + row.heap * heap && !plainAt(cx)) {
                const foot = edgeYAt(side, cx) + cliffFaceAt(side, cx, false);
                boulders.push({ cx, cy: foot - row.lift + Math.floor(hash2(s, side.salt, 331) * 2), rx, ry, dark: side.face === 'se' });
            }
            x += Math.max(3, Math.round(rx * (0.9 + hash2(s, side.salt, 337) * 0.8)));
            slot += 1;
        }
    }
    return boulders.sort((a, b) => a.cy - b.cy);
}

function boulderRgb(b, x, y) {
    const dx = x + 0.5 - b.cx, dy = y + 0.5 - b.cy;
    if (Math.abs(dx) + 2 * Math.abs(dy) > b.rx || (dx / b.rx) ** 2 + (dy / b.ry) ** 2 > 1) return null;
    const facet = dx + 2 * dy;
    return CLIFF[facet < -0.4 * b.rx ? 4 : facet > 0.5 * b.rx ? 0 : 2];
}

/**
 * 3.5 — the island's camera-facing land edges (SW, SE): a 2:1 stepped top
 * and three strata whose face height wanders +-8 px on low-frequency noise,
 * a boulder revetment at the wet foot (plain under building footprints, the
 * Harbor slip and bridges), the waterline under the lowest boulder texel,
 * surf lace hugging it, one shallow stop dithered out over 4 texels, and the
 * face, boulders and palisade reflected at REFLECTION_ALPHAS with every 3rd
 * row dropped. Only where the edge tile is land: where the sea reaches the
 * map edge it meets the outer shelf.
 */
// Land-to-sea cliff end taper (world px): where a cliff edge meets open sea
// (notably the SW cliff under the SE sea tower at x = -1 meeting SE sea at
// x = 0), taper the cliff face, boulders, surf lace and reflection into a
// shaded corner return instead of shearing vertically on a 1 px line.
const CLIFF_END_TAPER_PX = 12;
const CLIFF_END_RETURN_PX = 6;
const CLIFF_END_BOULDER_CLEAR_PX = 8;

function* paintStratifiedCliff(buf, coast, field, renderer) {
    const grass = bankGrass(renderer);
    const edgeLimit = MAP_SIZE - 0.5 - 0.06;
    const plainTiles = cliffPlainTiles(renderer);
    const walls = yield* wallPixels(renderer);
    // E2-05 — each boulder column's waterline (world x -> y), for the swash.
    coast.cliffFoot = new Map();
    const { data, role } = buf;
    const set = (x, y, rgb, kind) => {
        const at = bufferIndex(buf, x, y);
        if (at < 0) return;
        putRgb(data, at * 4, rgb);
        role[at] = kind;
    };
    const sides = [];
    for (const side of edgeSides()) {
        const x0 = Math.ceil(Math.min(side.a.x, side.b.x));
        const x1 = Math.floor(Math.max(side.a.x, side.b.x));
        const info = new Map();
        for (let x = x0; x < x1; x++) {
            if ((x & 15) === 0) yield;
            const edgeY = edgeYAt(side, x);
            const wy = edgeY - 1;
            const u = wy / TILE_HEIGHT + (x + 0.5) / TILE_WIDTH;
            const v = wy / TILE_HEIGHT - (x + 0.5) / TILE_WIDTH;
            const su = side.edgeU ? Math.min(u, edgeLimit) : u;
            const sv = side.edgeU ? v : Math.min(v, edgeLimit);
            const tx = side.edgeU ? MAP_SIZE - 1 : Math.min(MAP_SIZE - 1, Math.max(0, Math.floor(su + 0.5)));
            const ty = side.edgeU ? Math.min(MAP_SIZE - 1, Math.max(0, Math.floor(sv + 0.5))) : MAP_SIZE - 1;
            info.set(x, {
                edgeY,
                land: field.signedDistance(su, sv) <= 0,
                plain: plainTiles.has(`${tx},${ty}`),
                along: Math.floor(side.edgeU ? v : u),
            });
        }
        sides.push({ side, x0, x1, info });
    }
    const seInfo = sides.find(item => item.side.face === 'se')?.info;
    const swInfo = sides.find(item => item.side.face === 'sw')?.info;
    const landAcross = (x) => (x < 0 ? swInfo?.get(x)?.land : seInfo?.get(x)?.land) === true;
    for (const { side, x0, x1, info } of sides) {
        const strata = CLIFF_STRATA[side.face];
        // Distance (px) from each land column to a sea-facing cliff end (left
        // or right, including across the south vertex x = -1 / x = 0).
        const endDist = new Map();
        for (let x = x0; x < x1; x++) {
            if ((x & 15) === 0) yield;
            if (!info.get(x)?.land) continue;
            let seaLeft = CLIFF_END_TAPER_PX + 1;
            let seaRight = CLIFF_END_TAPER_PX + 1;
            for (let d = 1; d <= CLIFF_END_TAPER_PX; d++) {
                if (seaLeft > CLIFF_END_TAPER_PX && !landAcross(x - d)) seaLeft = d;
                if (seaRight > CLIFF_END_TAPER_PX && !landAcross(x + d)) seaRight = d;
            }
            const dist = Math.min(seaLeft, seaRight);
            if (dist <= CLIFF_END_TAPER_PX) endDist.set(x, { dist, seaRight });
        }
        const boulders = sideBoulders(side, x0, x1, (x) => {
            const rx = Math.round(x);
            const at = info.get(rx);
            const end = endDist.get(rx);
            return !at || !at.land || at.plain || (end != null && end.dist <= CLIFF_END_BOULDER_CLEAR_PX);
        });
        const palisade = yield* palisadeColumns(walls, side, x0, x1);
        // Face strata, one texel column at a time: the stepped courses, block
        // joints (dark, with the next block's left edge lit by the upper-left
        // key) in both strata, grit in the sandstone and short water stains
        // running down from the seam.
        const foot = new Map();
        const upSalt = side.salt + 11;
        const loSalt = side.salt + 13;
        for (let x = x0; x < x1; x++) {
            if ((x & 15) === 0) yield;
            const col = info.get(x);
            if (!col.land) continue;
            const end = endDist.get(x);
            const endT = end ? (end.dist - 0.5) / CLIFF_END_TAPER_PX : 1;
            const endSmooth = end ? endT * endT * (3 - 2 * endT) : 1;
            const colStrata = side.face === 'sw' && end && end.seaRight <= CLIFF_END_RETURN_PX ? CLIFF_STRATA.se : strata;
            const rawFaceH = cliffFaceAt(side, x, col.plain);
            const faceH = end ? Math.max(4, Math.round(rawFaceH * (0.22 + 0.78 * endSmooth))) : rawFaceH;
            const extra = faceH - CLIFF_FACE;
            const wobble = Math.floor(hash2(col.along, side.salt, 71) * 3) - 1;
            const lip = Math.floor(5 * valueNoise(x / 8, side.salt));
            const maxY = col.edgeY + faceH;
            let y = col.edgeY;
            const run = (height, pick) => {
                const clamped = Math.max(0, Math.min(height, maxY - y));
                for (let k = 0; k < clamped; k++, y++) {
                    set(x, y, pick(k), TEXEL_LAND);
                    markCell(coast, x, y, { land: true });
                }
            };
            run(end ? Math.min(2, Math.max(1, Math.floor(faceH * 0.18))) : 2 + lip, k => grass[k < 2 ? 4 : 3]);
            run(1, () => CLIFF[0]);
            run(1, () => (hash2(x >> 2, col.along, 29) > 0.2 ? colStrata.highlight : colStrata.upper));
            const upperTop = y;
            const upperRows = end
                ? Math.max(1, Math.round(Math.max(0, maxY - y - 2) * 0.5))
                : Math.max(4, 12 + wobble + Math.ceil(extra / 2));
            const up = fractureAt(x, FRACTURE_CELL_UPPER, upSalt, upperRows);
            // One darker bedding course per rock block, at a hashed height.
            const bed = 4 + Math.floor(hash2(Math.floor(x / FRACTURE_CELL_UPPER), upSalt, 427) * Math.max(1, upperRows - 7));
            run(upperRows, k => (up && !up.lit && k >= up.from && k < up.to ? colStrata.joint
                : up?.lit && k >= up.from && k < up.from + 2 ? colStrata.lit
                    : k === bed ? colStrata.bed : colStrata.upper));
            // Sparse 2x1 grit in the sandstone so the course is not a flat band.
            if (!end && !up && hash2(x >> 1, col.along, 43) < 0.16) set(x, upperTop + 2 + Math.floor(hash2(x >> 1, 5, 61) * 8), colStrata.speck, TEXEL_LAND);
            run(1, () => colStrata.seam);
            const lowerRows = end
                ? Math.max(1, Math.round(Math.max(0, maxY - y - 1) * 0.55))
                : Math.max(3, 11 - wobble - lip + Math.floor(extra / 2));
            const lo = fractureAt(x, FRACTURE_CELL_LOWER, loSalt, lowerRows);
            const stain = !end && hash2(x >> 1, side.salt, 431) < 0.09 ? 3 + Math.floor(hash2(x >> 1, side.salt, 433) * 6) : 0;
            run(lowerRows, k => (k < stain ? colStrata.stain
                : lo && !lo.lit && k >= lo.from && k < lo.to ? colStrata.lowJoint
                    : lo?.lit && k >= lo.from && k < lo.from + 2 ? colStrata.lowLit : colStrata.lower));
            run(end ? Math.min(2, Math.max(0, maxY - y - 1)) : 4, () => colStrata.foot);
            run(Math.max(1, maxY - y), () => colStrata.wet);
            const fissure = Math.floor(x / 33);
            const start = fissure * 33 + 2 + Math.floor(hash2(fissure, side.salt, 401) * 15);
            for (let row = 0; row < faceH; row++) {
                const dx = x - start - Math.floor(row / 4);
                let rgb;
                if (row >= faceH - 5) rgb = TIDE[row >= faceH - 2 && hash2(x, row, 449) < 0.3 ? 2 : 1];
                else if (row >= lip + 3 && (dx === 0 || dx === 1)) rgb = CLIFF[dx ? 3 : 0];
                else if (row >= lip && row <= lip + 2 && Math.abs(x - start) <= (row === lip ? 0 : 2)
                    && hash2(fissure, side.salt, 403) < 1 / 3) rgb = grass[row === lip ? 4 : 2];
                if (rgb) set(x, col.edgeY + row, rgb, TEXEL_LAND);
            }
            foot.set(x, y);
        }
        // The revetment over the wet foot and into the water.
        for (const b of boulders) {
            yield;
            for (let y = Math.floor(b.cy - b.ry); y <= Math.ceil(b.cy + b.ry); y++) {
                for (let x = Math.floor(b.cx - b.rx); x <= Math.ceil(b.cx + b.rx); x++) {
                    if (((x + 0.5 - b.cx) / b.rx) ** 2 + ((y + 0.5 - b.cy) / b.ry) ** 2 > 1) continue;
                    const col = info.get(x);
                    const end = endDist.get(x);
                    if (!col?.land || col.plain || (end != null && end.dist <= CLIFF_END_BOULDER_CLEAR_PX)) continue;
                    const rgb = boulderRgb(b, x, y);
                    if (!rgb) continue;
                    set(x, y, rgb, TEXEL_LAND);
                    markCell(coast, x, y, { land: true });
                    foot.set(x, Math.max(foot.get(x) ?? 0, y + 1));
                }
            }
        }
        // The ledges join the cliff before its surf and mirror are taken.
        // Only solid columns advance the foot. A pool inside a ledge keeps
        // its own water material, separate from the moving seaward collar.
        if (side.face === 'sw') {
            const exposed = x => info.get(x)?.land && !info.get(x).plain;
            yield FRESH_SLICE;
            paintTideSteps(x => info.get(x).edgeY, (x, y, rgb) => {
                if (!exposed(x) || y < info.get(x).edgeY) return;
                set(x, y, rgb, TEXEL_LAND);
                markCell(coast, x, y, { land: true });
                if (y >= foot.get(x)) foot.set(x, y + 1);
            }, (x, y, stop) => {
                if (!exposed(x)) return;
                set(x, y, stop < 0 ? FOAM : COAST_WATER_STOPS[stop], CLASS_WATER + stop);
                const cell = ((y - coast.y) >> 1) * coast.cols + ((x - coast.x) >> 1);
                coast.classes[cell] = CLASS_WATER + Math.max(0, stop);
                coast.depth[cell] = stop > 0 ? DEPTH_BOUNDS[stop - 1] + 0.1 : 0.2;
            }, snowBucketOf(renderer._groundState?.snowCover));
        }
        // Waterline, lace, the shallow foot and the reflection per column.
        for (let x = x0; x < x1; x++) {
            if ((x & 15) === 0) yield;
            const col = info.get(x);
            if (!col.land) continue;
            const waterline = foot.get(x);
            if (waterline == null) continue;
            const end = endDist.get(x);
            const endT = end ? (end.dist - 0.5) / CLIFF_END_TAPER_PX : 1;
            const endSmooth = end ? endT * endT * (3 - 2 * endT) : 1;
            if (!end || end.dist > 4) coast.cliffFoot.set(x, waterline);
            recordFoot(coast, x, waterline);
            let y = waterline;
            // Surf lace hugging the boulder bases: clustered runs (a coarse
            // and a fine hash), two foam buckets, a sparse second texel.
            const lace = hash2(x >> 3, side.salt + 4, 37) * 0.6 + hash2(x >> 1, 1, 41) * 0.4;
            let laceRows = lace < 0.6 ? (hash2(x >> 1, waterline, 83) < 0.4 ? 2 : 1) : 0;
            if (end) laceRows = end.dist <= 3 ? 0 : end.dist <= 7 ? Math.min(laceRows, 1) : laceRows;
            for (let k = 0; k < laceRows; k++, y++) {
                const at = bufferIndex(buf, x, y);
                if (at < 0 || texelStop(buf, at, x, y) < 0) break;
                set(x, y, k === 0 && lace < 0.22 ? FOAM_CREST : FOAM, CLASS_FOAM);
                markCell(coast, x, y, { water: true });
            }
            // One shallow stop at the foot, dithered out over 4 texels.
            const shallowRows = end ? Math.max(0, Math.round(4 * endSmooth)) : 4;
            for (let k = 0; k < shallowRows; k++) {
                const at = bufferIndex(buf, x, y + k);
                if (at < 0) break;
                const stop = texelStop(buf, at, x, y + k);
                if (stop < 0) break;
                if (bayer(x, y + k) >= 1 - k / Math.max(1, shallowRows)) continue;
                set(x, y + k, COAST_WATER_STOPS[Math.max(0, stop - 1)], CLASS_WATER + Math.max(0, stop - 1));
                markCell(coast, x, y + k, { water: true });
            }
            // The mirror: the face (with its boulders) above the waterline,
            // then the palisade standing behind the edge (`palisadeColumns`),
            // three alpha courses by distance, every 3rd row dropped,
            // jittered a texel on a hash. Attenuated over land-to-sea ends so
            // reflection and sun glints feather cleanly around the headland.
            const faceRows = waterline - col.edgeY;
            const wall = palisade.get(x);
            const rawLength = faceRows + (wall ? wall.rows : 0);
            const length = end ? Math.round(rawLength * endSmooth) : rawLength;
            for (let k = 0; k < length; k++) {
                const ty = y + k;
                const at = bufferIndex(buf, x, ty);
                if (at < 0) break;
                const stop = texelStop(buf, at, x, ty);
                if (stop < 0) break;
                if (k % 3 === 2) continue;
                if (end && bayer(x, ty) >= endSmooth) continue;
                const sy = waterline - 1 - k;
                const jitter = hash2(x >> 1, ty, 97) < 0.18 ? 1 : 0;
                let src = null;
                if (sy >= col.edgeY) {
                    const from = bufferIndex(buf, x + jitter, sy);
                    if (from >= 0 && buf.role[from] === TEXEL_LAND) src = readRgb(data, from * 4);
                } else if (wall) {
                    src = wallTexel(walls, x + jitter, sy - wall.lift);
                }
                if (!src) continue;
                const course = Math.min(REFLECTION_ALPHAS.length - 1, Math.floor((k * REFLECTION_ALPHAS.length) / Math.max(1, length)));
                const alpha = REFLECTION_ALPHAS[course] * (end ? 0.45 + 0.55 * endSmooth : 1);
                const base = buf.role[at] === TEXEL_OPEN ? COAST_WATER_STOPS[stop] : readRgb(data, at * 4);
                if (coast.contactSamples) {
                    recordContact(coast, at, src, alpha);
                }
                if (coast.planarOwns?.(x, ty)) {
                    if (buf.role[at] === TEXEL_OPEN) set(x, ty, base, CLASS_WATER + stop);
                    continue;
                }
                set(x, ty, mirrorRgb(base, src, alpha), TEXEL_MIRROR);
                markCell(coast, x, ty, { water: true, reflect: course + 1 });
                markMirrorBase(coast, buf.w, at, stop);
            }
        }
    }
    yield* fillMirrorCellHoles(buf, coast);
}

// A mirror cell's texels the open sea would paint (a dropped row, a gap
// between pickets, the end of a shorter column's mirror) take that stop in the
// bake, so no clear hole opens inside it: the Canvas mood copy treats every
// texel of a mirror cell as water, and a clear one lands black.
function* fillMirrorCellHoles(buf, coast) {
    const { reflect } = coast;
    if (!reflect) return;
    for (let cell = 0; cell < reflect.length; cell++) {
        if ((cell & 4095) === 0) yield;
        if (!reflect[cell]) continue;
        const c = cell % coast.cols;
        const r = (cell - c) / coast.cols;
        for (let oy = 0; oy < 2; oy++) {
            for (let ox = 0; ox < 2; ox++) {
                const x = coast.x + c * 2 + ox;
                const y = coast.y + r * 2 + oy;
                const at = bufferIndex(buf, x, y);
                if (at < 0 || buf.role[at] !== TEXEL_OPEN) continue;
                const stop = texelStop(buf, at, x, y);
                putRgb(buf.data, at * 4, COAST_WATER_STOPS[stop]);
                buf.role[at] = CLASS_WATER + stop;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// The bake pass (stage 'coast')

function recordFoot(coast, x, y) {
    const feet = coast.contactFoot;
    if (!feet.has(x)) feet.set(x, new Set());
    feet.get(x).add(y);
}

const ASHLAR_COURSES = [8, 6, 5, 3, 4];
// W1 council fix — the Forge's mossy quay face, top → bottom, as ashlar
// stops by facing (lit, mid, shade; `joint`: a dressed course, vertical
// joints): a lit coping over its drip line, an upper course, a bed joint and
// a lower course (repeated on a taller face), then the moss band and the
// dark wet waterline (`quayColour`).
const QUAY_FACE = Object.freeze([
    Object.freeze({ tones: [8, 7, 6] }),
    Object.freeze({ tones: [3, 2, 2] }),
    Object.freeze({ tones: [6, 5, 4], joint: true }),
    Object.freeze({ tones: [6, 5, 4], joint: true }),
    Object.freeze({ tones: [3, 2, 1] }),
    Object.freeze({ tones: [5, 4, 3], joint: true }),
    Object.freeze({ tones: [5, 4, 3], joint: true }),
]);
// The Watchtower headland's face (bank zone 6), top → bottom by facing
// (lit, mid, shade) on the cliff ramp: a lit lip, strata with a dark
// bedding joint, fracture lines in cells, and a tideline foot.
const HEADLAND_STRATA = Object.freeze([
    Object.freeze([5, 4, 3]), Object.freeze([3, 2, 2]), Object.freeze([4, 3, 2]), Object.freeze([1, 1, 0]),
    Object.freeze([3, 2, 1]), Object.freeze([4, 3, 2]), Object.freeze([2, 1, 1]), Object.freeze([3, 2, 1]),
]);
function headlandColour(x, row, height, facing) {
    const h = hash2(x, row, 951);
    if (row === height - 1) return TIDE[h < 0.6 ? 0 : 1];
    if (row === height - 2) return TIDE[h < 0.4 ? 1 : 2];
    // Rugged, not dressed: the strata step a row up or down every 8 px, and
    // a fracture in about half the 11 px cells runs part of the way down.
    const shift = Math.floor(hash2(x >> 3, 0, 957) * 3) - 1;
    const fk = Math.floor(x / 11);
    const crack = fk * 11 + Math.floor(hash2(fk, 0, 953) * 10);
    const depth = 1 + Math.floor(hash2(fk, 2, 959) * (height - 2));
    if (row >= 1 && row <= depth && hash2(fk, 1, 955) < 0.55 && (x === crack || x === crack + 1)) return x === crack ? CLIFF[0] : CLIFF[3];
    return CLIFF[HEADLAND_STRATA[Math.max(0, Math.min(HEADLAND_STRATA.length - 1, row + shift))][facing]];
}

// v0.76 B4 — the NB3 dressed-ashlar face grain (`terrain.grain.ashlar`, the
// ground bake's `macroPlates.ashlar`) inside a quay's dressed stone faces:
// TerraceWallPattern's zero-mean +-1 stop nudge, sampled in world px. Only a
// face texel moves; the coping and drip line, the bed joints, the vertical
// joints and their lit arris, and the two waterline rows (the tide's dry and
// wet courses, `quayDryStoneRgb` / `tideCourse`) never do, and the stop range
// keeps the nudge inside the ramp. Without a plate the face is unchanged.
const QUAY_GRAIN_STOPS = Object.freeze([2, ASHLAR.length - 2]);
function quayStoneGrain(tone, grain, x, y) {
    return ashlarGrainStop(tone, grain, x, y, QUAY_GRAIN_STOPS);
}

function quayColour(x, row, height, facing, y = 0, grain = null) {
    const h = hash2(x, row, 911);
    if (row === height - 1) return TIDE[h < 0.7 ? 0 : 1];
    if (row === height - 2) return TIDE[h < 0.5 ? 2 : 3];
    if (row === height - 3 && h < 0.45) return TIDE[h < 0.15 ? 3 : 2];
    const def = QUAY_FACE[Math.min(row, QUAY_FACE.length - 1)];
    let tone = def.tones[facing];
    if (def.joint) {
        const unitX = x + (row >= 5 ? 7 : 0);
        const block = Math.floor(unitX / 39);
        const span = [9, 13, 17][Math.floor(hash2(block, row >= 5, 921) * 3)];
        const joint = (unitX - block * 39) % span;
        tone += joint === 0 ? -2 : joint === 1 && facing < 2 ? 1 : 0;
        if (grain && joint !== 0 && !(joint === 1 && facing < 2) && row < height - 3) tone = quayStoneGrain(tone, grain, x, y);
    }
    return ASHLAR[Math.max(1, Math.min(ASHLAR.length - 1, tone))];
}
function bankColour(zone, x, row, height, facing, snow, grass, y = 0, grain = null) {
    const h = hash2(x, row, 911);
    if (zone === 1) {
        if (row === 0) {
            if (snow) return SNOW[facing === 2 ? 2 : 3];
            const tuft = hash2(x >> 1, 0, 913);
            return grass[facing === 2 ? (tuft < 0.32 ? 2 : 3) : (tuft < 0.28 ? 3 : 4)];
        }
        if (row === height - 1) {
            const mossCluster = hash2(x >> 2, 1, 915) < (facing === 2 ? 0.34 : 0.22);
            return mossCluster && h < 0.65 ? TIDE[2] : TIDE[0];
        }
        const rootPos = ((x % 11) + 11) % 11;
        if (row <= 2 && rootPos === 0 && hash2(x >> 2, 0, 917) < 0.65) return TIMBER[1];
        if (row === 1) return hash2(x, 1, 913) < 0.32 ? grass[facing === 2 ? 1 : 2] : facing === 2 ? TIMBER[0] : DIRT[0];
        const stoneCluster = Math.floor(x / 7);
        if (row >= 2 && hash2(stoneCluster, 0, 919) < 0.24 && (x - stoneCluster * 7) < 3) {
            const localX = x - stoneCluster * 7;
            const lit = row === 2 && localX === 0 && facing < 2;
            const cliffIdx = row === 2
                ? (facing === 2 ? 2 : (lit ? 4 : 3))
                : (facing === 2 ? 1 : 2);
            return CLIFF[cliffIdx];
        }
        if (row === 3 && ((x % 9) + 9) % 9 === 0) return SAND[0];
        return row === 2 ? DIRT[2 - facing] : facing === 2 ? TIMBER[0] : DIRT[1 - facing];
    }
    if (zone === 3) {
        const pile = ((x % 12) + 12) % 12;
        if (row === height - 1) return TIDE[(x & 3) === 3 ? 2 : 1];
        if (row === 0 || pile === 0) return TIMBER[3];
        if (pile === 1) return TIMBER[1];
        return (x & 3) === 3 ? (row === 5 ? TIDE[2] : TIMBER[0]) : TIMBER[row <= 2 ? 2 : 1];
    }
    if (zone === 4) return quayColour(x, row, height, facing, y, grain);
    if (zone === 6) return headlandColour(x, row, height, facing);
    const lowerCourse = row >= 4;
    const bandId = row === 0 ? 0 : lowerCourse ? 2 : 1;
    const unitX = x + (lowerCourse ? 7 : row === 0 ? 3 : 0);
    const block = Math.floor(unitX / 39);
    const span = [9, 13, 17][Math.floor(hash2(block, bandId, 921) * 3)];
    const joint = (unitX - block * 39) % span;
    if (row === height - 1) {
        if (joint === 0) return TIDE[0];
        const mossCluster = hash2(x >> 2, 0, 931) < (facing === 2 ? 0.30 : 0.20);
        if (mossCluster && h < 0.70) return TIDE[2];
        return TIDE[facing === 2 || h < 0.55 ? 0 : 1];
    }
    const course = ASHLAR_COURSES[Math.min(row, ASHLAR_COURSES.length - 1)];
    const stoneId = Math.floor(unitX / span);
    const weather = hash2(stoneId, bandId, 923);
    let tone = Math.max(2, course - facing);
    if (row === 0) {
        tone += (joint === 0 ? -2 : joint === 1 && facing < 2 ? 1 : 0)
            - Number(weather < 0.28);
    } else if (row === 3) {
        tone = Math.max(1, course - facing)
            + (joint === 0 ? -1 : (weather > 0.82 && joint > 1 ? 1 : 0));
    } else {
        tone += (joint === 0 ? -2 : joint === 1 && facing < 2 ? 1 : 0)
            + (weather < 0.26 ? -1 : (weather > 0.84 && facing < 2 && !lowerCourse ? 1 : 0));
        // Dressed stone faces only: not the coping (row 0), the bed course
        // (row 3), a joint or its arris, or the dry course over the waterline.
        if (grain && joint !== 0 && !(joint === 1 && facing < 2) && row < height - 2) tone = quayStoneGrain(tone, grain, x, y);
    }
    return ASHLAR[Math.max(1, Math.min(ASHLAR.length - 1, tone))];
}

// W1 council fix — a building whose grounding profile carries a `quay`
// (the Forge): its plinth front edges in world px, so the zone-4 face can
// reach below the wall's foot. Null without the profile or the anchor.
function quayFoot(renderer) {
    for (const b of renderer.world?.buildings?.values?.() || []) {
        const profile = BUILDING_GROUNDING_PROFILES[b.type];
        const quay = profile?.quay;
        const anchor = quay && profile.plinth ? renderer.assets?.getAnchor?.(`building.${b.type}`) : null;
        if (!anchor) continue;
        const cx = (b.position.tileX + b.width / 2 - b.position.tileY - b.height / 2) * HALF_W;
        const cy = (b.position.tileX + b.width / 2 + b.position.tileY + b.height / 2) * HALF_H;
        const pts = quay.edges.map(e => ({ x: cx + profile.plinth[e][0] - anchor[0], y: cy + profile.plinth[e][1] - anchor[1] }));
        return {
            drop: quay.drop,
            rows: quay.rows,
            at(x) {
                for (let k = 0; k < pts.length - 1; k++) {
                    const a = pts[k], e = pts[k + 1];
                    if (x >= Math.min(a.x, e.x) && x <= Math.max(a.x, e.x)) return a.y + (e.y - a.y) * (x - a.x) / ((e.x - a.x) || 1);
                }
                return null;
            },
        };
    }
    return null;
}

// The dressed ledge between a quay building's wall foot and the coping.
function quayLedge(x, y) {
    if (((x % 11) + 11) % 11 === 0) return ASHLAR[4];
    return ASHLAR[hash2(x, y, 941) < 0.3 ? 5 : 6];
}

// A bank face's facing (0 lit, 1 mid, 2 shade) from the coast field's
// gradient at the face's top texel. The bake and the tide's high-water dry
// course (`quayDryStoneRgb`) read it the same way.
function bankFaceFacing(field, x, y) {
    const gx = field.signedDistanceAtWorld(x + 1, y) - field.signedDistanceAtWorld(x - 1, y);
    const gy = field.signedDistanceAtWorld(x, y + 1) - field.signedDistanceAtWorld(x, y - 1);
    const side = 0.3 * Math.hypot(gx, gy);
    return gx < -side ? 0 : gx > side ? 2 : 1;
}

function* paintBanks(buf, coast, field, renderer) {
    const { w, h, role, data } = buf;
    const water = k => k >= CLASS_FOAM && k <= TEXEL_OPEN;
    const forge = [];
    const faces = [];
    const grass = bankGrass(renderer);
    const guard = backShoreGuard(renderer, buildingFootprintKeys(renderer));
    const snow = snowBucketOf(renderer._groundState?.snowCover) > 0;
    const quay = quayFoot(renderer);
    // v0.76 B4 — the ground bake's ashlar macro plate (null until it loads).
    const ashlarGrain = renderer?._terrainMacroPlates?.ashlar || null;
    const blocked = (x, y) => {
        const u = y / TILE_HEIGHT + x / TILE_WIDTH, v = y / TILE_HEIGHT - x / TILE_WIDTH;
        if (HARBOR_PIER_DECKS.some(deck => u >= deck.x0 && u <= deck.x1 && v >= deck.y0 && v <= deck.y1)) return true;
        const key = `${Math.round(u)},${Math.round(v)}`;
        return renderer.bridgeTiles?.has(key) || coast.covered?.[((y - buf.y) >> 1) * coast.cols + ((x - buf.x) >> 1)];
    };
    const land = (x, y, rgb) => {
        const at = bufferIndex(buf, x, y);
        if (at < 0) return;
        putRgb(data, at * 4, rgb);
        role[at] = TEXEL_LAND;
        markCell(coast, x, y, { land: true });
    };
    const boulder = (cx, cy, rx, ry) => {
        const b = { cx, cy, rx, ry };
        for (let x = Math.floor(cx - rx); x <= cx + rx; x++) {
            let foot;
            for (let y = Math.floor(cy - ry); y <= cy + ry; y++) {
                const rgb = boulderRgb(b, x, y);
                const at = bufferIndex(buf, x, y);
                if (!rgb || at < 0 || !water(role[at]) || blocked(x, y)) continue;
                land(x, y, rgb);
                foot = y + 1;
            }
            if (foot != null) recordFoot(coast, x, foot);
        }
    };
    for (let j = 1; j < h - 1; j++) for (let i = 0; i < w; i++) {
        if (i === 0) yield;
        const at = j * w + i;
        const wet = water(role[at]);
        if (wet === water(role[at - w])) continue;
        const x = buf.x + i, y = buf.y + j;
        const u = (y - 0.5) / TILE_HEIGHT + (x + 0.5) / TILE_WIDTH;
        const v = (y - 0.5) / TILE_HEIGHT - (x + 0.5) / TILE_WIDTH;
        if (!wet && backShoreRock(u, v, guard)) {
            for (let k = 0; k < 2 && j + k < h && !water(role[at + k * w]); k++) land(x, y + k, CLIFF[k ? 2 : 4]);
            for (let k = 1; k <= 3 && j >= k && water(role[at - k * w]); k++) {
                const t = at - k * w;
                const stop = Math.min(5, Math.max(0, texelStop(buf, t, x, y - k)) + 1);
                putRgb(data, t * 4, COAST_WATER_STOPS[stop]);
                role[t] = CLASS_WATER + stop;
            }
        }
        if (!wet || role[at - w] === TEXEL_LAND) continue;
        const tx = Math.round(u), ty = Math.round(v);
        if (tx < 0 || ty < 0 || tx >= MAP_SIZE || ty >= MAP_SIZE) continue;
        const zone = coast.bankZone[ty * MAP_SIZE + tx];
        if (!zone || zone === 5 || blocked(x, y)) continue;
        const maxH = zone === 1 ? 4 + Number(hash2(x >> 4, 0, 911) < 0.5) : zone + 4;
        // The Forge quay: where the shore runs under the wall, `lead` rows
        // (hidden behind the sprite, then the dressed ledge) carry the face
        // down to `drop` px under the plinth edge, where its courses start.
        let lead = 0;
        let courses = zone === 4 && quay ? quay.rows : maxH;
        if (zone === 4 && quay) {
            const foot = quay.at(x + 0.5);
            if (foot !== null) lead = Math.max(0, Math.ceil(foot + quay.drop - y));
        }
        let run = 0;
        while (run < lead + courses + 4 && j + run < h && water(role[at + run * w]) && !blocked(x, y + run)) run++;
        const height = Math.min(lead + courses, Math.max(0, run - 3));
        const facing = bankFaceFacing(field, x, y);
        for (let row = 0; row < height; row++) {
            land(x, y + row, row < lead ? quayLedge(x, y + row) : bankColour(zone, x, row - lead, height - lead, facing, snow, grass, y + row, ashlarGrain));
        }
        if (zone === 3 && x % 12 === 0 && !blocked(x, y - 1)) land(x, y - 1, TIMBER[3]);
        if (zone === 4 && height - lead === courses) forge.push({ x, y: y + lead, run: run - lead, rows: courses });
        faces.push({ x, y, height });
        for (let row = 0; row < Math.min(5, run - height); row++) {
            const t = at + (height + row) * w;
            if (row >= 3 && bayer(x, y + height + row) >= (row === 3 ? 0.5 : 0.25)) continue;
            const stop = Math.min(5, Math.max(0, texelStop(buf, t, x, y + height + row)) + 1);
            role[t] = CLASS_WATER + stop;
            putRgb(data, t * 4, COAST_WATER_STOPS[stop]);
            markCell(coast, x, y + height + row, { water: true });
        }
    }
    forge.sort((a, b) => a.x - b.x);
    for (let n = 0; n < forge.length; n++) {
        const { x, y, run, rows: fh } = forge[n];
        const at = share => n - Math.floor(forge.length * share);
        const pier = [at(0.30), at(0.75)].find(k => k >= 0 && k < 6);
        if (pier != null) {
            for (let row = 0; row < fh; row++) land(x, y + row, ASHLAR[pier === 0 ? 7 : pier === 5 ? 3 : 5]);
            if (run >= fh + 4) land(x, y + fh, TIDE[1]);
        }
        const stair = at(0.52), post = at(0.85);
        if (stair >= 0 && stair < 12) for (let k = 0; k <= Math.floor(stair / 4); k++) {
            land(x, y + 2 + 2 * k, ASHLAR[7]);
            land(x, y + 3 + 2 * k, ASHLAR[4]);
        }
        if (stair >= 0 && stair < 12) {
            const foot = 4 + 2 * Math.floor(stair / 4);
            for (let row = foot; row < fh; row++) {
                const at = bufferIndex(buf, x, y + row);
                role[at] = CLASS_WATER + 1;
                putRgb(data, at * 4, COAST_WATER_STOPS[1]);
                markCell(coast, x, y + row, { water: true });
            }
        }
        if (post >= 0 && post < 3) for (let row = -2; row < 7; row++) {
            if (!blocked(x, y + row)) land(x, y + row, row === 2 ? SLATE[2] : TIMBER[3 - post]);
        }
    }
    if (forge.length) {
        const { x, y } = forge[forge.length - 1];
        boulder(x, y + 10, 5, 3);
        boulder(x - 7, y + 11, 4, 2);
        boulder(x + 6, y + 12, 3, 2);
    }
    for (const f of BATHYMETRY_FEATURES) {
        if (f.kind !== 'reef') continue;
        const [u, v] = f.center, count = f.r >= 1.5 ? 5 : 3;
        for (let n = 0; n < count; n++) {
            const angle = 2 * Math.PI * (n / count + hash2(u, v, 931));
            const tx = u + f.r * 0.55 * Math.cos(angle), ty = v + f.r * 0.55 * Math.sin(angle);
            const rx = 3 + Math.floor(hash2(n, u, 933) * 3);
            boulder((tx - ty) * HALF_W, (tx + ty) * HALF_H, rx, Math.ceil(rx / 2));
        }
    }
    for (const { x, y, height } of faces) {
        yield;
        let foot = y;
        while (foot < y + height + 1 && role[bufferIndex(buf, x, foot)] === TEXEL_LAND) foot++;
        recordFoot(coast, x, foot);
        for (let k = 0; k < foot - y; k++) {
            const at = bufferIndex(buf, x, foot + k), from = bufferIndex(buf, x, foot - 1 - k);
            if (at < 0 || !water(role[at]) || blocked(x, foot + k)) break;
            const stop = texelStop(buf, at, x, foot + k);
            if (stop < 0 || k % 3 === 2 || role[from] !== TEXEL_LAND) continue;
            const course = Math.min(2, Math.floor(3 * k / (foot - y)));
            if (coast.contactSamples) {
                recordContact(coast, at, readRgb(data, from * 4), REFLECTION_ALPHAS[course]);
                if (coast.planarOwns(x, foot + k)) continue;
            }
            const rgb = mirrorRgb(readRgb(data, at * 4), readRgb(data, from * 4), REFLECTION_ALPHAS[course]);
            putRgb(data, at * 4, rgb);
            role[at] = TEXEL_MIRROR;
            markCell(coast, x, foot + k, { water: true, reflect: course + 1 });
            markMirrorBase(coast, w, at, stop);
        }
    }
}

// A whole terrain readback/copy can take longer than a slice by itself.
// The algorithms need random access across bands, so assemble a contiguous
// buffer but transfer only a small strip to/from the staged canvas at once.
const COAST_TRANSFER_ROWS = 32;

function* readCoastImage(ctx, x, y, w, h, staged) {
    if (!staged || !ctx.createImageData) return ctx.getImageData(x, y, w, h);
    const data = new Uint8ClampedArray(w * h * 4);
    for (let row = 0; row < h; row += COAST_TRANSFER_ROWS) {
        yield;
        const band = ctx.getImageData(x, y + row, w, Math.min(h - row, COAST_TRANSFER_ROWS));
        data.set(band.data, row * w * 4);
    }
    return { data, w, h, banded: true };
}

function* writeCoastImage(ctx, image, x, y) {
    if (!image.banded) {
        ctx.putImageData(image, x, y);
        return;
    }
    const { w, h, data } = image;
    let band;
    for (let row = 0; row < h; row += COAST_TRANSFER_ROWS) {
        yield;
        const rows = Math.min(h - row, COAST_TRANSFER_ROWS);
        if (band?.height !== rows) band = ctx.createImageData(w, rows);
        band.data.set(data.subarray(row * w * 4, (row + rows) * w * 4));
        ctx.putImageData(band, x, y + row);
    }
}

function* paintCoast(ctx, coast, field, renderer, staged) {
    const transform = ctx.getTransform?.();
    const pure = transform && transform.a === 1 && transform.d === 1 && transform.b === 0 && transform.c === 0
        && Number.isInteger(transform.e) && Number.isInteger(transform.f);
    const w = coast.cols * 2;
    const h = coast.rows * 2;
    let image;
    let px = 0;
    let py = 0;
    if (pure) {
        px = coast.x + transform.e;
        py = coast.y + transform.f;
        image = yield* readCoastImage(ctx, px, py, w, h, staged);
    } else {
        image = new ImageData(w, h);
    }
    const buf = { data: image.data, w, h, x: coast.x, y: coast.y, role: new Uint8Array(w * h) };
    const bucket = snowBucketOf(renderer?._groundState?.snowCover);
    yield* paintCoastTexels(buf, coast, bucket / 4);
    yield* paintBanks(buf, coast, field, renderer);
    yield FRESH_SLICE;
    paintCapeRocks((x, y, rgb) => {
        const at = bufferIndex(buf, x, y);
        if (at < 0) return;
        buf.role[at] = TEXEL_LAND;
        putRgb(buf.data, at * 4, rgb);
        markCell(coast, x, y, { land: true });
    }, bucket);
    yield* paintStratifiedCliff(buf, coast, field, renderer);
    if (pure) {
        // Keep the coast on the CPU. The intervening terrain draws use
        // this rect as a transparent overlay, consumed one strip at a time
        // before the sole upload. A recording context without clearRect
        // still gets a standalone coast pass.
        const overlay = typeof ctx.clearRect === 'function';
        if (overlay) ctx.clearRect(coast.x, coast.y, w, h);
        else {
            yield* writeCoastImage(ctx, image, px, py);
            ctx.getImageData(px, py, 1, 1);
        }
        coast.baked = { image, overlay, role: buf.role, w, h };
        return;
    }
    // Uncached fallback (terrain over the surface budget): stamp through a
    // layer so the camera transform applies. No static reflections there.
    coast.layer ||= (() => {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').putImageData(image, 0, 0);
        return canvas;
    })();
    ctx.drawImage(coast.layer, coast.x, coast.y);
}

// The transparent overlay cannot multiply against the retained terrain.
// Scan the ribbon at pixel centres, preserving the bed's alpha and roles.
export function multiplyCoastRibbon(coast, points, rgb, alpha) {
    const { image: { data }, w, h } = coast.baked;
    const scale = rgb.map(c => 1 - alpha + alpha * c / 255);
    const top = Math.max(coast.y, Math.floor(Math.min(...points.map(p => p.y))));
    const bottom = Math.min(coast.y + h, Math.ceil(Math.max(...points.map(p => p.y))));
    for (let y = top; y < bottom; y++) {
        const cuts = [];
        let a = points.at(-1);
        for (const b of points) {
            if ((a.y > y + 0.5) !== (b.y > y + 0.5)) {
                const x = a.x + (b.x - a.x) * (y + 0.5 - a.y) / (b.y - a.y);
                cuts.push(Math.ceil(x - 0.5));
            }
            a = b;
        }
        cuts.sort((a, b) => a - b);
        for (let i = 0; i < cuts.length; i += 2) {
            const end = Math.min(coast.x + w, cuts[i + 1]);
            for (let x = Math.max(coast.x, cuts[i]); x < end; x++) {
                const o = ((y - coast.y) * w + x - coast.x) * 4;
                for (let c = 0; c < 3; c++) data[o + c] *= scale[c];
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Contact reflections flip about the first exposed water row in each column.
// Terrain geometry, cutout sprites and light ribbons share that foot.
const REFLECTION_BASE_SD = -0.3;
export const MAX_CONTACT_GAP = 10;
const MIRROR_VALUE = 0.72;
const STATIC_REFLECTION_ALPHAS = Object.freeze([0.68, 0.48, 0.28]);
const STATIC_REFLECTION_COURSE_SHARES = Object.freeze([0.3, 0.62]);
// The value floor, in water stops below the texel's own (near the water's
// start and after); past the deepest stop each further stop keeps
// MIRROR_DEEP_STEP of the luma.
const MIRROR_STOP_DROP = Object.freeze({ near: 2, far: 1 });
const MIRROR_NEAR_SHARE = 0.3;
const MIRROR_DEEP_STEP = 0.84;
// Rows past the waterline a source mirrors: a share of its height, clamped.
const MIRROR_REACH_SHARE = 0.6;
const MIRROR_REACH_MIN = 36;
const MIRROR_REACH_MAX = 112;
// Tall sources (see above).
const MIRROR_TALL_FROM = 160;
const MIRROR_TALL_SPAN = 200;
const MIRROR_TALL_REACH = 48;
const MIRROR_TALL_LIGHTEN = 0.2;
// Columns a tall mirror's edges give up per row of reach (x tallness), at
// most MIRROR_TAPER_SHARE of the row run's width a side: the taper thins the
// edges, never eats the core.
const MIRROR_TAPER = 0.1;
const MIRROR_TAPER_SHARE = 0.12;
// A tower's mirror (tallness >= MIRROR_CORE_TALL) has a core, the texels of
// a row run inside its dithered edges and the whole of its narrow runs (the
// lantern posts, the finial): the shaft keeps the near course's alpha
// (MIRROR_CORE_COURSE) and value range to the lantern, lightened only
// MIRROR_CORE_LIGHTEN (x tallness) and broken on MIRROR_CORE_BREAK_SHARE of
// the ripple rows (the edges MIRROR_BREAK_SHARE), so a tower mirrors as a
// dense inverted column whose edges ripple and thin.
const MIRROR_CORE_LIGHTEN = 0.04;
const MIRROR_CORE_COURSE = 0;
const MIRROR_CORE_TALL = 0.75;
const MIRROR_BREAK_SHARE = 0.6;
const MIRROR_CORE_BREAK_SHARE = 0.15;
// Silhouette edge dither (see above).
const MIRROR_EDGE_COLS = 8;
const MIRROR_EDGE_MIN_RUN = 12;
// The rows of water under the waterline that stay crisp (no ripple).
const MIRROR_CRISP_ROWS = 3;
// A building column whose bottom sits more than this above the 2:1 line
// through its lowest feet is an overhang, not a waterline.
const MIRROR_GROUND_TOL = 8;
// Hot texels on a source without a sidecar keep MIRROR_LIT_RATIO more of
// their value, at least MIRROR_LIT_ALPHA opaque; an emissive sidecar texel
// counts from MIRROR_EMISSIVE_ALPHA and lights its accent at
// MIRROR_ACCENT_VALUE (its lit look: albedo + 0.84 x A x emission, the
// scene pass's emitter).
const MIRROR_LIT_RATIO = 1.3;
const MIRROR_LIT_ALPHA = 0.9;
const MIRROR_EMISSIVE_ALPHA = 26;
const MIRROR_ACCENT_VALUE = 0.85;
// Half-width (px) of the 2:1 envelope over a building's bottom profile.
const MIRROR_ENVELOPE_PX = 12;
const MIRROR_RIPPLE_EVERY = 4;
// Pier-span columns of `building.harbor` (seaward of the house/quay footprint)
// cast short, crisp local reflections under their decks rather than inheriting
// the tall warehouse's 112+ px mirror reach.
const HARBOR_PIER_MIRROR_REACH = 4;
const HARBOR_PIER_MIRROR_SHAPE = Object.freeze({ reach: HARBOR_PIER_MIRROR_REACH, squash: 1, tall: 0 });
// The last rows of a mirror's reach dither out on the Bayer order.
const MIRROR_FADE_ROWS = 16;

/**
 * 3.7 — heavy rain breaks the still mirrors: from `from` precipitation (rain
 * or storm) a share of every mirror texel gives way to its water stop on the
 * Bayer order, all of them at from + span, in `steps` buckets. The resident
 * shader (`mirrorStormColour`, on `u_weather.x`) and the Canvas mood layer
 * read the same rule. EN-4 — only liquid rain breaks them: winter
 * precipitation falls as snow (`atmosphere`'s date). EN-7 — one value per
 * frame, unscaled by the quality ladder: the GPU shaders' `u_mirrorBreak`,
 * the Canvas mood layer and both accent paths read `mirrorStormDrop`.
 */
const MIRROR_STORM = Object.freeze({ from: 0.3, span: 0.4, steps: 8 });
export function mirrorRainDrop(precipitation) {
    const share = Math.max(0, Math.min(1, ((Number(precipitation) || 0) - MIRROR_STORM.from) / MIRROR_STORM.span));
    return Math.floor(share * MIRROR_STORM.steps + 0.5) / MIRROR_STORM.steps;
}
export function mirrorStormDrop(weather, atmosphere = null) {
    const type = weather?.type;
    if (type !== 'rain' && type !== 'storm') return 0;
    return mirrorRainDrop(liquidPrecipitation(atmosphere, weather));
}

function mirrorCourse(r, reach) {
    const [first, second] = STATIC_REFLECTION_COURSE_SHARES;
    return r < reach * first ? 0 : r < reach * second ? 1 : 2;
}

// A source `height` px tall: `{ reach, squash, tall }` (rows mirrored past
// the waterline, source rows per mirror row, tallness 0..1).
function mirrorShape(height) {
    const tall = Math.max(0, Math.min(1, (height - MIRROR_TALL_FROM) / MIRROR_TALL_SPAN));
    const reach = Math.max(MIRROR_REACH_MIN,
        Math.min(MIRROR_REACH_MAX + Math.round(MIRROR_TALL_REACH * tall), Math.round(height * MIRROR_REACH_SHARE)));
    const cover = MIRROR_REACH_SHARE + (1 - MIRROR_REACH_SHARE) * tall;
    return { reach, squash: Math.max(1, (height * cover) / reach), tall };
}

/**
 * 2.9 / 3.7 — where a source row lands in a sprite's static mirror: the
 * mirror rows below the column's waterline (its `waterlineProfile` axis, the
 * world row under the column's lowest opaque texel on the 2:1 envelope; the
 * land `gap` never shifts it) of the row `rowsAboveWaterline` rows above that
 * axis, for a sprite `spriteHeight` px tall. The Lighthouse lamp's water
 * column starts here, on the lamp's own mirror.
 */
export function mirrorRowOf(spriteHeight, rowsAboveWaterline) {
    return Math.max(0, Math.round((rowsAboveWaterline - 1) / mirrorShape(spriteHeight).squash));
}

// Ripple rows: every `every`-th row drops in 16-texel runs on a hash (a
// `share` of the runs), so the mirror reads as horizontal breaks, never
// vertical stripes. The core's breaks are a subset of the edges'.
function brokenRow(wx, row, r, every, share) {
    return r % every === every - 1 && hash2(wx >> 4, row, 7) < share;
}

function rippleEvery(shape) {
    return shape.tall >= 0.5 ? 3 : MIRROR_RIPPLE_EVERY;
}

// Whole-texel sideways shift (up to `amp`) of a three-row band.
function rippleShift(row, amp) {
    const h = hash2(Math.floor(row / 3), 0, 17);
    return h < 0.14 ? -amp : h > 0.86 ? amp : 0;
}

// A lit accent on a source without an emissive sidecar: fire, a lamp.
function hotTexel(rgb) {
    return rgb[0] >= 220 && rgb[1] >= 90 && rgb[0] - rgb[2] >= 150;
}

const STOP_LUMA = COAST_WATER_STOPS.map(rgbLuma);
function stopLuma(k) {
    const last = STOP_LUMA.length - 1;
    return k <= last ? STOP_LUMA[k] : STOP_LUMA[last] * MIRROR_DEEP_STEP ** (k - last);
}

export function staticMirrorRgb(base, src, alpha, lit) {
    const value = lit ? Math.min(1, MIRROR_VALUE * MIRROR_LIT_RATIO) : MIRROR_VALUE;
    if (lit) {
        return mixRgb(base, [src[0] * value, src[1] * value, src[2] * value], Math.max(alpha, MIRROR_LIT_ALPHA));
    }
    // C-03 — Quantize reflected value into 4 calm architectural bands (clamping
    // dark ink outlines above 0.28) and retain the local C1 COAST_WATER_STOPS
    // chromaticity so shallow cyan water never turns into a brown oil slick.
    const qL = Math.max(0.28, Math.round((rgbLuma(src) / 255) * 4) / 4);
    const targetLuma = qL * value * 255;
    const baseLuma = Math.max(16, rgbLuma(base));
    const scale = targetLuma / baseLuma;
    const waterTinted = [
        Math.min(255, base[0] * scale),
        Math.min(255, base[1] * scale),
        Math.min(255, base[2] * scale),
    ];
    const tinted = mixRgb(src.map(c => c * value), waterTinted, 0.62);
    return mixRgb(base, tinted, alpha);
}

// Detect narrow vertical pier piling tips (`run <= 8` px) that terminate
// cleanly into transparent water rows below, even when a nearer isometric pier
// deck crosses lower down in the same sprite column.
export function detectPilingTips(pixels) {
    return completeCoastWork(detectPilingTipsBands(pixels));
}

function* detectPilingTipsBands(pixels) {
    const { w, h, data } = pixels;
    const opaque = (x, y) => x >= 0 && x < w && y >= 0 && y < h && data[(y * w + x) * 4 + 3] >= 128;
    const raw = [];
    for (let sy = 8; sy < h; sy++) {
        if ((sy & 7) === 0) yield;
        let sx = 0;
        while (sx < w) {
            if (!(opaque(sx, sy) && !opaque(sx, sy + 1))) { sx += 1; continue; }
            let end = sx;
            while (end + 1 < w) {
                let match = false;
                for (let dy = -1; dy <= 1; dy++) {
                    const ny = sy + dy;
                    if (ny >= 8 && ny < h && opaque(end + 1, ny) && !opaque(end + 1, ny + 1)) { match = true; break; }
                }
                if (!match) break;
                end += 1;
            }
            const run = end - sx + 1;
            if (run >= 2 && run <= 8) {
                const mid = (sx + end) >> 1;
                let by = sy;
                while (by + 1 < h && opaque(mid, by + 1)) by += 1;
                let clearBelow = 0;
                for (let k = 1; k <= 8; k++) { if (!opaque(mid, by + k)) clearBelow += 1; else break; }
                let shaftAbove = 0;
                for (let k = 0; k < 10; k++) { if (opaque(mid, by - k)) shaftAbove += 1; else break; }
                let l4 = mid, r4 = mid;
                while (l4 > 0 && opaque(l4 - 1, by - 4)) l4 -= 1;
                while (r4 + 1 < w && opaque(r4 + 1, by - 4)) r4 += 1;
                if (clearBelow >= 5 && shaftAbove >= 6 && (r4 - l4 + 1) <= 9) {
                    const colY = new Int32Array(run);
                    for (let k = 0; k < run; k++) {
                        let cy = sy;
                        if (!opaque(sx + k, cy) && cy > 0 && opaque(sx + k, cy - 1)) cy -= 1;
                        while (cy + 1 < h && opaque(sx + k, cy + 1)) cy += 1;
                        colY[k] = cy + 1;
                    }
                    raw.push({ sx, end, run, y: by + 1, colY });
                }
            }
            sx = end + 1;
        }
    }
    const dedup = [];
    for (const t of raw) {
        if (!dedup.some(u => Math.abs(u.sx - t.sx) <= 2 && Math.abs(u.y - t.y) <= 2)) dedup.push(t);
    }
    return dedup;
}

// The value floor: where the course's darkest mirror (black at `alpha`)
// would sit more than `drop` stops below the texel's own stop, the mirror's
// value range is compressed into [that floor, the stop] on a square curve
// (the texel moves toward the stop, keeping its hue): the dark mass sits
// near the floor and the source's light details rise out of it, so a dark
// wall over a light shallow stop keeps its shape but stays water.
function mirrorFloor(rgb, base, stop, drop, alpha) {
    const floor = stopLuma(stop + drop);
    const lb = rgbLuma(base);
    const lowest = lb * (1 - alpha);
    const l = rgbLuma(rgb);
    if (lowest >= floor || l >= lb) return rgb;
    const share = Math.max(0, l - lowest) / Math.max(1e-6, lb - lowest);
    const target = floor + share * share * (lb - floor);
    if (l >= target) return rgb;
    return mixRgb(rgb, base, Math.min(1, (target - l) / (lb - l)));
}

// A building's waterline per sprite column (world y of the first row under
// it, or null): its lowest opaque texel, pushed down to the 2:1 line through
// any lower foot within MIRROR_ENVELOPE_PX, so the span between two posts
// (or under an arch) mirrors about the line the posts stand on. `grounded`
// is false where that line still sits more than MIRROR_GROUND_TOL above the
// 2:1 line through the source's lowest feet at any distance (an overhang).
export function waterlineProfile(pixels, y, options) {
    return completeCoastWork(waterlineProfileBands(pixels, y, options));
}

function* waterlineProfileBands(pixels, y, { bridge = false, pierColumn = null } = {}) {
    const { w, h, data } = pixels;
    const bottom = new Float64Array(w).fill(-Infinity);
    for (let sx = 0; sx < w; sx++) {
        if ((sx & 15) === 0) yield;
        for (let sy = h - 1; sy >= 0; sy--) {
            const o = (sy * w + sx) * 4;
            if (data[o + 3] < 128 || (bridge && sy >= 0.6 * h && rgbLuma(readRgb(data, o)) < 25.5)) continue;
            bottom[sx] = y + sy + 1;
            break;
        }
    }
    // The unrestricted 2:1 envelope is the max of two running slopes.
    // Only the short, local envelope needs to visit individual neighbours.
    const ground = bottom.slice();
    for (let x = 1; x < w; x++) ground[x] = Math.max(ground[x], ground[x - 1] - 0.5);
    for (let x = w - 2; x >= 0; x--) ground[x] = Math.max(ground[x], ground[x + 1] - 0.5);
    const axis = new Array(w).fill(null);
    const grounded = new Uint8Array(w);
    for (let sx = 0; sx < w; sx++) {
        if ((sx & 15) === 0) yield;
        if (bottom[sx] === -Infinity) continue;
        let best = bottom[sx];
        const envelope = pierColumn?.(sx, bottom[sx]) ? 0 : MIRROR_ENVELOPE_PX;
        for (let k = 1; k <= envelope; k++) {
            const left = sx - k >= 0 ? bottom[sx - k] - k / 2 : -Infinity;
            const right = sx + k < w ? bottom[sx + k] - k / 2 : -Infinity;
            best = Math.max(best, left, right);
        }
        axis[sx] = Math.round(best);
        grounded[sx] = best >= ground[sx] - MIRROR_GROUND_TOL ? 1 : 0;
    }
    return { axis, grounded };
}

// The overlay is mostly empty. Composite it straight into the retained
// bed, recording solid coverage before any reflection can change its RGB.
// 1 = bridge, 2 = arch shadow, 3 = other opaque terrain over water.
function* mergeCoastOverlay(ctx, baked, px, py, structure) {
    const { w, h, role, image } = baked;
    const data = image.data;
    const words = new Uint32Array(data.buffer, data.byteOffset, w * h);
    const rows = baked.overlay || image.banded ? COAST_TRANSFER_ROWS : h;
    for (let y = 0; y < h; y += rows) {
        yield;
        const band = ctx.getImageData(px, py + y, w, Math.min(rows, h - y)).data;
        const overlay = new Uint32Array(band.buffer, band.byteOffset, band.length / 4);
        for (let i = 0, at = y * w; i < overlay.length; i++, at++) {
            if (!(i & 16383)) yield;
            const a = band[i * 4 + 3];
            if (!a || (!baked.overlay && words[at] === overlay[i])) continue;
            const kind = role[at], o = at * 4;
            const wet = kind === TEXEL_MIRROR || (kind >= CLASS_FOAM && kind <= TEXEL_OPEN);
            if (baked.overlay && a < 255 && data[o + 3]) {
                // Leave faint foundation washes off exact water stops.
                const alpha = a / 255;
                const back = (1 - alpha) * data[o + 3] / 255;
                const out = alpha + back;
                if (wet && a < 128) continue;
                for (let c = 0; c < 3; c++) data[o + c] = (band[i * 4 + c] * alpha + data[o + c] * back) / out;
                data[o + 3] = out * 255;
            } else words[at] = overlay[i];
            if (wet && a >= 128) structure[at] = 3;
        }
    }
}

// Only the painted water inside each lip participates. Masonry and ivy
// crossing the basin keep their land material and stay dry in the rain.
function registerSpringPools(buf, coast, structure) {
    const colors = new Map();
    for (const [i, rgb] of [...SHALLOW, ...DEEP].entries()) {
        colors.set((rgb[0] << 16) | (rgb[1] << 8) | rgb[2], [1, 0, 0, 5, 4, 2][i]);
    }
    const { data, role } = buf;
    forEachSpringPool((x, y) => {
        for (let dx = -32; dx < 32; dx++) {
            const reach = 16 - (Math.abs(dx) >> 1);
            for (let dy = -reach; dy < reach; dy++) {
                if (Math.abs(dy + (dx >> 1)) > 10) continue;
                const at = bufferIndex(buf, x + dx, y + dy), o = at * 4;
                const stop = colors.get((data[o] << 16) | (data[o + 1] << 8) | data[o + 2]);
                if (at < 0 || stop === undefined) continue;
                const cell = ((y + dy - coast.y) >> 1) * coast.cols + ((x + dx - coast.x) >> 1);
                role[at] = coast.classes[cell] = CLASS_WATER + stop;
                coast.depth[cell] = 0.35;
                structure[at] = 0;
                putRgb(data, o, COAST_WATER_STOPS[stop]);
            }
        }
    });
}

function imagePixels(source, cache) {
    if (!source) return null;
    if (cache.has(source)) return cache.get(source);
    let pixels = null;
    const width = source.naturalWidth || source.width;
    const height = source.naturalHeight || source.height;
    if (width && height) {
        try {
            let canvas = source;
            if (!canvas.getContext) {
                canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                canvas.getContext('2d').drawImage(source, 0, 0);
            }
            pixels = { data: canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, width, height).data, w: width, h: height };
        } catch {
            pixels = null;
        }
    }
    cache.set(source, pixels);
    return pixels;
}

// Split one opaque column span, bottom up, where the authored height says the
// surface changes. A wall keeps one ground line (y + height) and flips about
// it; a deck keeps one height, and its underside reflects unflipped (`flat`).
function heightRuns(out, heights, x, start, end) {
    const lift = y => heights?.data[(y * heights.w + x) * 4] || 0;
    for (let y = end - 1; y >= start;) {
        const h = lift(y);
        let wall = y;
        let deck = y;
        while (wall > start && Math.abs(wall - 1 + lift(wall - 1) - y - h) <= 1) wall--;
        while (deck > start && Math.abs(lift(deck - 1) - h) <= 1) deck--;
        const flat = deck < wall;
        const top = flat ? deck : wall;
        out.push({ start: top, end: y + 1, foot: y + 1 + h, flat });
        y = top - 1;
    }
}

// Rows of a piling above its tip that stand in the water below any deck.
const PILING_SHAFT_ROWS = 12;

// A single screen column can cross the house, the quay and all three piers.
// Each run of it (`heightRuns`) reflects about its own waterline.
export function harborMirrorProfile(base, occluder) {
    if (!base?.width || base.complete === false) return null;
    const cache = new Map();
    const pixels = imagePixels(base, cache);
    if (!pixels) return null;
    const heights = imagePixels(occluder, cache);
    const { w, h, data } = pixels;
    const columns = Array.from({ length: w }, () => []);
    for (let x = 0; x < w; x++) {
        let start = -1;
        for (let y = 0; y <= h; y++) {
            if (y < h && data[(y * w + x) * 4 + 3] >= 128) {
                if (start < 0) start = y;
            } else if (start >= 0) {
                heightRuns(columns[x], heights, x, start, y);
                start = -1;
            }
        }
    }
    // Even when a deck crosses the same column, its piling touches water at
    // the first transparent row, independently of the adjacent raised deck.
    for (const tip of detectPilingTips(pixels)) for (let k = 0; k < tip.run; k++) {
        const x = tip.sx + k;
        const end = tip.colY[k];
        const shaft = end - PILING_SHAFT_ROWS;
        const runs = columns[x].filter(run => run.end <= shaft || run.start >= end);
        const cut = columns[x].find(run => run.start < shaft && run.end > shaft && run.end <= end);
        if (cut) runs.push({ ...cut, end: shaft, foot: cut.flat ? cut.foot - cut.end + shaft : cut.foot });
        runs.push({ start: shaft, end, foot: end, flat: false });
        columns[x] = runs;
    }
    return columns;
}

const ALWAYS_GROUNDED = () => true;

// A landmark's lamp: its static `fixture` manifest layers (the Pharos lamp,
// bottom-centre anchored in base-local px, as `partDrawsFor` draws it) laid
// over a copy of its sheet when always-on by day, and `lamp`, a mask of their
// opaque texels (null when it has none). Lamp-gated (`gate: 'lamps'`) fixtures
// stay unlit in daytime `pixels` so the noon bay reflects dark lantern glass,
// while `lamp` still marks their accent (`MIRROR_LAMP_GROUP`) at night.
function withLampLayers(sheet, entry, id, assets, cache) {
    let pixels = sheet;
    let lamp = null;
    for (const [name, layer] of Object.entries(entry?.layers || {})) {
        if (layer?.fixture !== true || layer.cycle || layer.frames !== undefined || !Array.isArray(layer.anchor)) continue;
        const art = imagePixels(assets?.get?.(`${id}.${name}`), cache);
        if (!art) continue;
        const daytimeVisible = layer.gate !== 'lamps';
        if (!lamp) {
            if (daytimeVisible) pixels = { data: sheet.data.slice(), w: sheet.w, h: sheet.h };
            lamp = new Uint8Array(sheet.w * sheet.h);
        } else if (daytimeVisible && pixels === sheet) {
            pixels = { data: sheet.data.slice(), w: sheet.w, h: sheet.h };
        }
        const left = Math.round(layer.anchor[0] - art.w / 2);
        const top = Math.round(layer.anchor[1] - art.h);
        for (let ay = 0; ay < art.h; ay++) {
            for (let ax = 0; ax < art.w; ax++) {
                const sx = left + ax;
                const sy = top + ay;
                const a = (ay * art.w + ax) * 4;
                if (sx < 0 || sy < 0 || sx >= sheet.w || sy >= sheet.h || art.data[a + 3] < 128) continue;
                const o = (sy * sheet.w + sx) * 4;
                if (daytimeVisible) {
                    pixels.data[o] = art.data[a];
                    pixels.data[o + 1] = art.data[a + 1];
                    pixels.data[o + 2] = art.data[a + 2];
                    pixels.data[o + 3] = 255;
                }
                lamp[sy * sheet.w + sx] = 1;
            }
        }
    }
    return { pixels, lamp };
}

// Sprite reflection sources: `{ pixels, glow, lamp, building, x, y, gap,
// shape, sortY, axisAt(sx), groundedAt(sx) }` in world px; `glow` is the
// emissive sidecar's pixels (or null), `lamp` the lamp mask
// (withLampLayers), `gap` how many land rows the mirror may skip below the
// waterline, `shape` its mirrorShape.
function* reflectionSources(renderer, field) {
    const out = [];
    const cache = new Map();
    const near = (wx, wy) => Math.max(field.signedDistanceAtWorld(wx, wy), field.signedDistanceAtWorld(wx, wy + MAX_CONTACT_GAP)) > REFLECTION_BASE_SD;
    const assets = renderer.assets;
    const buildings = renderer.buildingRenderer;
    for (const building of renderer.world?.buildings?.values?.() || []) {
        yield;
        // The set-back Lighthouse stands on its plinth; only the Pharos light reaches the water.
        if (building.type === 'watchtower') continue;
        const entry = assets?.getEntry?.(`building.${building.type}`);
        const id = entry?.id || `building.${building.type}`;
        const image = assets?.get?.(id);
        const anchor = assets?.getAnchor?.(id);
        const center = buildings?._buildingScreenCenter?.(building);
        if (!image || !anchor || !center) continue;
        const x0 = building.position.tileX;
        const y0 = building.position.tileY;
        const w = building.width || 1;
        const h = building.height || 1;
        const frontX = (x0 + w - 1 - (y0 + h - 1)) * HALF_W;
        const frontY = (x0 + w - 1 + y0 + h - 1) * HALF_H + HALF_H;
        const leftX = (x0 - (y0 + h - 1)) * HALF_W - HALF_W;
        const rightX = (x0 + w - 1 - y0) * HALF_W + HALF_W;
        const edgeY = wx => Math.round(frontY - Math.abs(wx - frontX) / 2);
        if (!near(frontX, frontY) && !near(leftX + 4, edgeY(leftX + 4)) && !near(rightX - 4, edgeY(rightX - 4))) continue;
        const sheet = imagePixels(image, cache);
        if (!sheet) continue;
        const { pixels, lamp } = withLampLayers(sheet, entry, id, assets, cache);
        const glow = imagePixels(emissiveSidecarFor(assets, id), cache);
        const x = Math.round(center.x - anchor[0]);
        const y = Math.round(center.y - anchor[1]);
        const harbor = building.type === 'harbor';
        const pierColumn = harbor ? (sx, base) => base / TILE_HEIGHT + (x + sx) / TILE_WIDTH > x0 + w + 0.05 : null;
        const { axis, grounded } = yield* waterlineProfileBands(pixels, y, { pierColumn });
        const shape = harbor ? { reach: 36, squash: 1, tall: 0 } : mirrorShape(pixels.h);
        // Data-driven pier-span cap for the Harbor: columns whose waterline
        // projects seaward past the building footprint (x0 + w) sit on pier
        // spans, so they mirror at HARBOR_PIER_MIRROR_REACH instead of the
        // tall house's reach. Independent of Harbor art details.
        const shapeAt = building.type === 'harbor'
            ? (sx) => {
                const base = axis[sx];
                if (base == null) return shape;
                const u = base / TILE_HEIGHT + (x + sx) / TILE_WIDTH;
                return u > x0 + w + 0.05 ? HARBOR_PIER_MIRROR_SHAPE : shape;
            }
            : null;
        out.push({
            pixels,
            glow: glow && glow.w === pixels.w && glow.h === pixels.h ? glow : null,
            lamp,
            building,
            x,
            y,
            pierColumn,
            shape,
            shapeAt,
            sortY: frontY,
            axisAt: sx => axis[sx],
            groundedAt: sx => grounded[sx] === 1,
        });
    }
    const foliage = renderer.foliageRenderer;
    for (const sprite of renderer.treePropSprites || []) {
        yield;
        if (!near(sprite.x, sprite.y)) continue;
        const frame = foliage?._frame?.(sprite.tree, 0, false, true);
        const pixels = imagePixels(frame?.canvas, cache);
        if (!pixels) continue;
        const baseY = Math.round(sprite.y);
        out.push({
            pixels,
            glow: null,
            x: Math.round(sprite.x) - frame.anchorX,
            y: baseY - frame.anchorY,
            shape: mirrorShape(frame.anchorY),
            sortY: baseY,
            axisAt: () => baseY,
            groundedAt: ALWAYS_GROUNDED,
        });
    }
    for (const sprite of [...(renderer.boulderPropSprites || []), ...(renderer.districtPropSprites || [])]) {
        yield;
        // A bridge's near-rail slices redraw the bridge sprite, mirrored whole below.
        if (String(sprite.id || '').startsWith('bridge.rail.')) continue;
        if (!near(sprite.x, sprite.y)) continue;
        const cached = sprite._getCachedCanvas?.();
        const pixels = imagePixels(cached?.canvas, cache);
        if (!pixels) continue;
        const baseY = Math.round(sprite.y);
        out.push({
            pixels,
            glow: null,
            x: cached.x,
            y: cached.y,
            shape: mirrorShape(baseY - cached.y),
            sortY: baseY,
            axisAt: () => baseY,
            groundedAt: ALWAYS_GROUNDED,
        });
    }
    // Landmark bridges (painted into the terrain bake): the span's sprite,
    // each column about its own waterline, so the arch meets its mirror at
    // the water. `structure` marks its texels as covering the water.
    for (const span of renderer.bridgeSpans || []) {
        yield;
        const placement = renderer._bridgeSpritePlacement?.(span);
        const pixels = imagePixels(placement?.img, cache);
        if (!pixels || pixels.w !== placement.dims?.w || pixels.h !== placement.dims?.h) continue;
        const { axis, grounded } = yield* waterlineProfileBands(pixels, placement.y, { bridge: true });
        const spring = axis.filter(y => y != null);
        if (!spring.length) continue;
        const reach = Math.max(5, Math.max(...spring) - Math.min(...spring));
        out.push({
            pixels,
            glow: null,
            x: placement.x,
            y: placement.y,
            shape: { reach, squash: 1, tall: 0 },
            vault: span.id === 'central-river-bridge' ? civicVaultMask(placement.img) : null,
            civic: span.style !== 'rustic',
            sortY: placement.y + pixels.h,
            structure: true,
            axisAt: sx => axis[sx],
            groundedAt: sx => grounded[sx] === 1,
        });
    }
    // Every sea stack mirrors on the bake, whichever layer draws it: the
    // east-channel stacks are depth-sorted standing drawables (Phase 2 Track
    // 2B), the western ones ground records; both keep their static reflection.
    for (const record of offshoreSceneryReflectionSources(renderer)) {
        yield;
        const arch = record.id === SEA_ARCH_ID;
        if (!arch && !record.textureKey.startsWith('offshore:prop.seaStack')) continue;
        const pixels = imagePixels(record.source, cache);
        if (!pixels) continue;
        const { axis } = yield* waterlineProfileBands(pixels, record.y, { pierColumn: ALWAYS_GROUNDED });
        // Skip suspended stone. A reflection starting at the vault's
        // underside would fill in the opening with a second, inverted arch.
        if (arch) {
            for (let sx = 0; sx < axis.length; sx++) {
                if (axis[sx] < record.footY - 16) axis[sx] = null;
            }
        }
        out.push({ pixels, x: record.x, y: record.y, sortY: record.footY, stack: true, arch, gap: 0,
            shape: { reach: arch ? 28 : Math.min(48, Math.round(0.6 * pixels.h)), squash: 1, tall: 0 },
            axisAt: sx => axis[sx], groundedAt: ALWAYS_GROUNDED });
    }
    // Far first, so a nearer object's reflection overwrites a farther one's.
    return out.sort((a, b) => a.sortY - b.sortY);
}

function* staticReflections(ctx, renderer, banded) {
    const bake = renderer._coastBake;
    const coast = bake?.coast;
    const baked = coast?.baked;
    if (!baked) return;
    coast.baked = null;
    const transform = ctx.getTransform?.();
    if (!transform || transform.a !== 1 || transform.d !== 1 || !Number.isInteger(transform.e) || !Number.isInteger(transform.f)) return;
    const field = getCoastField(renderer);
    const { w, h, role, image } = baked;
    const px = coast.x + transform.e;
    const py = coast.y + transform.f;
    const data = image.data;
    const buf = { data, w, h, x: coast.x, y: coast.y, role };
    const structure = new Uint8Array(w * h);
    yield* mergeCoastOverlay(ctx, baked, px, py, structure);
    if (hasCivicMasonry(renderer.surfaceRegistry)) registerSpringPools(buf, coast, structure);
    const sources = yield* reflectionSources(renderer, field);
    // The arch reaches beyond the four-tile shelf. Admit clear ocean under
    // its feet to the normal reflection pass without enlarging the bake.
    for (const source of sources) {
        yield;
        if (!source.arch) continue;
        for (let sx = 0; sx < source.pixels.w; sx++) {
            if ((sx & 31) === 0) yield;
            const base = source.axisAt(sx);
            if (base == null) continue;
            const x = source.x + sx;
            for (let y = base; y < base + source.shape.reach; y++) {
                const at = bufferIndex(buf, x, y);
                if (at < 0 || role[at] || data[at * 4 + 3]) continue;
                role[at] = TEXEL_OPEN;
                coast.depth[((y - coast.y) >> 1) * coast.cols + ((x - coast.x) >> 1)] = DEPTH_BOUNDS[4];
            }
        }
    }
    const { cols } = coast;
    const accents = new Map();
    const command = [...renderer.world?.buildings?.values?.() || []].find(b => b.type === 'command');
    // The structure mask is independent of the original water roles.
    for (const source of sources) {
        yield;
        if (!source.structure) continue;
        const { pixels } = source;
        for (let sy = 0; sy < pixels.h; sy++) {
            if ((sy & 7) === 0) yield;
            for (let sx = 0; sx < pixels.w; sx++) {
                const vault = source.vault?.[sy * pixels.w + sx];
                if (!vault && pixels.data[(sy * pixels.w + sx) * 4 + 3] < 128) continue;
                const at = bufferIndex(buf, source.x + sx, source.y + sy);
                if (at >= 0) {
                    const o = (sy * pixels.w + sx) * 4;
                    const shadow = sy >= 0.6 * pixels.h && rgbLuma(readRgb(pixels.data, o)) < 25.5;
                    structure[at] = shadow ? 2 : 1;
                    // The painted shadow of the Command vault is a dark
                    // return, broken into short blue runs below the spring.
                    if (vault && role[at] >= CLASS_WATER && role[at] !== TEXEL_LAND) {
                        const x = source.x + sx, y = source.y + sy;
                        const line = hash2(x >> 3, y, 921);
                        const stop = line < 0.18 ? 3 : line < 0.48 ? 4 : 5;
                        putRgb(data, at * 4, COAST_WATER_STOPS[stop]);
                        structure[at] = 2;
                        markCell(coast, x, y, { water: true, reflect: 1 });
                        markMirrorBase(coast, w, at, stop);
                        if (command && line < 0.12 && (x & 7) < 3) {
                            accents.set(at, { building: command, at, x, y, lamp: true, bridge: true, rgb: hexRgb(ART_RAMPS.trimGold[0]) });
                        }
                    }
                }
            }
        }
    }
    const waterKind = at => role[at] === TEXEL_MIRROR || (role[at] >= CLASS_FOAM && role[at] <= TEXEL_OPEN);
    const covered = at => structure[at] === 1 || structure[at] === 3;
    // Keep fine admission for collars on all backends. A bank or plank
    // in one lane cannot cancel foam in the other three.
    const exposed = new Uint8Array(coast.classes.length);
    if (coast.contactSamples) bake.exposure = new Uint8Array(exposed.length);
    const first = new Int32Array(w).fill(h), last = new Int32Array(w);
    for (let y = 0; y < h; y++) {
        yield;
        for (let x = 0, at = y * w; x < w; x++, at++) {
            if (!waterKind(at)) continue;
            const cell = (y >> 1) * cols + (x >> 1);
            if (covered(at)) {
                coast.covered ||= new Uint8Array(exposed.length);
                coast.covered[cell] = 1;
                if (structure[at] === 3 && role[at] !== TEXEL_OPEN) {
                    first[x] = Math.min(first[x], y);
                    last[x] = y + 1;
                }
                if (coast.mirrorBase) coast.mirrorBase[at] = 0;
                continue;
            }
            const bit = 1 << ((x & 1) + 2 * (y & 1));
            exposed[cell] |= bit;
            if (bake.exposure && role[at] >= CLASS_WATER) bake.exposure[cell] |= bit;
        }
    }
    coast.exposed = exposed;
    // Paint one mirror texel over its water stop (under the value floor).
    // Returns the stop's colour.
    const write = (x, y, at, src, glowing, course, alphaScale = 1, drop = MIRROR_STOP_DROP.far) => {
        const open = role[at] === TEXEL_OPEN;
        const stop = open ? openSeaStopAt(openSeaDepthAt(x, y), bayer(x, y))
            : role[at] === TEXEL_MIRROR ? Math.max(0, (coast.mirrorBase?.[at] || 1) - 1) : Math.max(0, role[at] - CLASS_WATER);
        const base = COAST_WATER_STOPS[stop];
        const alpha = STATIC_REFLECTION_ALPHAS[course] * alphaScale;
        if (coast.contactSamples) recordContact(coast, at, src, alpha);
        if (coast.planarOwns?.(x, y)) {
            if (open) {
                putRgb(data, at * 4, base);
                markCell(coast, x, y, { water: true });
            }
            accents.delete(at);
            return base;
        }
        let rgb = staticMirrorRgb(base, src, alpha, glowing);
        if (!glowing) rgb = mirrorFloor(rgb, base, stop, drop, alpha);
        putRgb(data, at * 4, rgb);
        accents.delete(at);
        markCell(coast, x, y, { water: true, reflect: course + 1 });
        markMirrorBase(coast, w, at, stop);
        return base;
    };
    // Walk one world column down from its waterline row `base`: land and
    // surf before the water count against `gap`; a dock or pier over the
    // water and the surf after it are skipped (they stay on top); land after
    // the water began ends the mirror. Courses, reach and the tail fade count
    // from `base` (d), never from where the water begins, so two columns
    // with different beach widths meet on one course seam; the ripple rows
    // count from the water (`wet`). `sample(d, y, shift)` gives the source
    // texel `[rgb, lit, emitter]` mirrored into row `base + d`, `shift`
    // columns over (the ripple and the course's streak run), or null. Each
    // hit goes to `stage(x, y, at, hit, course, d, wet, keep, broken)`, `keep` false
    // on a broken ripple row or the tail's dither (`broken`: the ripple row
    // alone, which a tall mirror's core may keep).
    const walk = (wx, base, gap, shape, sample, stage) => {
        const { reach } = shape;
        const every = rippleEvery(shape);
        let foot = base;
        while (foot <= base + gap) {
            const at = bufferIndex(buf, wx, foot);
            if (at >= 0 && waterKind(at) && !covered(at)) break;
            foot++;
        }
        if (foot > base + gap) return;
        for (let d = 0; d < reach; d++) {
            const y = foot + d, wet = d;
            const at = bufferIndex(buf, wx, y);
            if (at < 0 || !waterKind(at)) break;
            if (covered(at)) continue;
            const course = mirrorCourse(d, reach);
            const shift = wet <= 6 ? 0 : rippleShift(Math.floor(wet / 2) * 3, 1);
            const hit = sample(d, y, shift, course);
            if (!hit) continue;
            const fadeRows = reach >= MIRROR_REACH_MIN ? MIRROR_FADE_ROWS : Math.max(4, Math.floor(reach * 0.4));
            const fade = d - (reach - fadeRows);
            const broken = wet > 6 && brokenRow(wx, y, wet, every, MIRROR_BREAK_SHARE);
            const bandY = y >> 1;
            const segX = (wx + (bandY & 1) * 4) >> 3;
            const fadeShare = fade / fadeRows;
            const faded = fade > 0 && (hash2(bandY, 0, 61) < fadeShare * 0.55 || hash2(segX, bandY, 67) < fadeShare);
            stage(wx, y, at, hit, course, d, wet, !broken && !faded, broken && !faded);
        }
    };
    // Other terrain-painted structures over water (docks, causeways,
    // foundations): each column's covered run mirrors about its foot into
    // the water under it, pre-clustered so 1px plank/stone ink never smears.
    const dockShape = { reach: MIRROR_REACH_MIN, squash: 1, tall: 0 };
    const writeNow = (x, y, at, hit, course, d, wet, keep) => {
        // walk has already skipped any gap or intervening cover.
        if (d === 0) recordFoot(coast, x, y);
        if (keep) write(x, y, at, hit[0], hit[1], course, 0.85, wet < MIRROR_REACH_MIN * MIRROR_NEAR_SHARE ? MIRROR_STOP_DROP.near : MIRROR_STOP_DROP.far);
    };
    for (let i = 0; i < w; i++) {
        if ((i & 3) === 0) yield;
        let run = 0;
        for (let j = first[i]; j <= last[i] && j < h; j++) {
            const at = j * w + i;
            if (structure[at] === 1 || structure[at] === 2) {
                run = 0;
                continue;
            }
            if (waterKind(at) && role[at] !== TEXEL_OPEN && covered(at)) {
                run += 1;
                continue;
            }
            if (run > 0) {
                const top = j - run;
                walk(coast.x + i, coast.y + j, MAX_CONTACT_GAP, dockShape, (d, y, shift) => {
                    if (d >= run) return null;
                    const si = Math.max(0, Math.min(w - 1, i + shift));
                    const sj = j - 1 - d;
                    if (sj < top) return null;
                    const sat = sj * w + si;
                    if (!covered(sat)) return null;
                    const src = readRgb(data, sat * 4);
                    return [src, hotTexel(src), null];
                }, writeNow);
            }
            run = 0;
        }
    }
    // Sprites, each column about its own waterline, staged per source so
    // only the pieces joined to its grounded waterline land.
    for (const source of sources) {
        yield;
        const { pixels, glow, lamp, shape } = source;
        const gap = source.gap ?? MAX_CONTACT_GAP;
        const every = rippleEvery(shape);
        const staged = [];
        const rows = new Map();
        // Local to one silhouette, including dropped rows for connectivity.
        const slot = new Map();
        for (let sx = 0; sx < pixels.w; sx++) {
            if ((sx & 7) === 0) yield;
            const base = source.axisAt(sx);
            if (base == null || base <= source.y) continue;
            const grounded = source.groundedAt(sx);
            const colShape = source.shapeAt ? source.shapeAt(sx) : shape;
            const colGap = colShape === shape ? gap : Math.min(gap, MAX_CONTACT_GAP);
            if ((source.stack || source.structure) && waterKind(bufferIndex(buf, source.x + sx, base))) {
                recordFoot(coast, source.x + sx, base);
            }
            walk(source.x + sx, base, colGap, colShape, (d, y, shift, course) => {
                const sy = base - 1 - Math.round(d * colShape.squash) - source.y;
                if (sy < 0 || sy >= pixels.h) return null;
                const tx = Math.max(0, Math.min(pixels.w - 1, sx + shift));
                const o = (sy * pixels.w + tx) * 4;
                if (pixels.data[o + 3] < 128) return null;
                const src = readRgb(pixels.data, o);
                if (source.civic && sy >= pixels.h * 0.6 && rgbLuma(src) < 25.5) return [src, false, null, true];
                // The Pharos lamp (a fixture layer): clustered base by day, lit accent at the lamp's gate.
                if (lamp?.[sy * pixels.w + tx]) return [src, true, { lamp: true }];
                const emission = glow ? glow.data[o + 3] : 0;
                const lit = glow ? emission >= MIRROR_EMISSIVE_ALPHA : hotTexel(src);
                return [src, lit, lit && glow ? { sx: tx, sy, o, emission } : null];
            }, (x, y, at, hit, course, d, wet, keep, broken) => {
                slot.set(at, staged.length);
                if (!rows.has(y)) rows.set(y, []);
                rows.get(y).push(staged.length);
                staged.push({ x, y, at, hit, course, d, wet, keep, broken, core: false, seed: grounded && wet < MIRROR_CRISP_ROWS, reach: colShape.reach, tall: colShape.tall });
            });
        }
        // Horizontal wave-finger edge trim on every row run of this mirror
        // (its columns come in order): runs wider than MIRROR_EDGE_MIN_RUN
        // step back their left and right ends on 2-row hashed fingers
        // (`leftFinger`/`rightFinger`), and a tall mirror's taper eats further
        // into its edges with distance (`leftCut`/`rightCut`). Narrow runs
        // (posts, piles) stay crisp; interior texels of tall mirrors form its core.
        for (const list of rows.values()) {
            yield;
            let start = 0;
            while (start < list.length) {
                let end = start;
                while (end + 1 < list.length && staged[list[end + 1]].x === staged[list[end]].x + 1) end += 1;
                const run = end - start + 1;
                const cols = Math.max(0, Math.min(MIRROR_EDGE_COLS, Math.floor((run - MIRROR_EDGE_MIN_RUN) / 4)));
                const rowY = staged[list[start]].y;
                const band = rowY >> 1;
                const leftFinger = Math.round(hash2(band, start >> 3, 53) * cols);
                const rightFinger = Math.round(hash2(band, end >> 3, 59) * cols);
                for (let n = start; n <= end; n++) {
                    const texel = staged[list[n]];
                    // A tower's narrow runs (its lantern posts, the finial) stay crisp.
                    const colTower = texel.tall >= MIRROR_CORE_TALL;
                    const taper = colTower && run < MIRROR_EDGE_MIN_RUN ? 0
                        : Math.min(Math.floor(texel.d * texel.tall * MIRROR_TAPER), Math.floor(run * MIRROR_TAPER_SHARE));
                    const span = Math.max(cols, taper > 0 ? MIRROR_EDGE_COLS : 0);
                    if (!span) {
                        texel.core = colTower;
                        continue;
                    }
                    const leftCut = taper + leftFinger;
                    const rightCut = taper + rightFinger;
                    if (n - start >= span + taper && end - n >= span + taper) {
                        texel.core = colTower;
                        continue;
                    }
                    if (n - start < leftCut || end - n < rightCut) texel.keep = false;
                }
                start = end + 1;
            }
        }
        for (let k = 0; k < staged.length; k++) {
            if ((k & 1023) === 0) yield;
            const texel = staged[k];
            if (texel.core && texel.broken && !brokenRow(texel.x, texel.y, texel.wet, every, MIRROR_CORE_BREAK_SHARE)) texel.keep = true;
        }
        // The pieces joined (8-connected, dropped texels included) to a
        // grounded waterline row.
        const joined = new Uint8Array(staged.length);
        const queue = [];
        for (let k = 0; k < staged.length; k++) {
            if ((k & 255) === 0) yield;
            if (staged[k].seed) {
                joined[k] = 1;
                queue.push(k);
            }
        }
        let visited = 0;
        while (queue.length) {
            if ((++visited & 255) === 0) yield;
            const { x, y } = staged[queue.pop()];
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const at = bufferIndex(buf, x + dx, y + dy);
                    const k = slot.get(at);
                    if (k === undefined || joined[k]) continue;
                    joined[k] = 1;
                    queue.push(k);
                }
            }
        }
        for (let k = 0; k < staged.length; k++) {
            if ((k & 255) === 0) yield;
            const { x, y, at, hit, course, wet, keep, core, reach, tall } = staged[k];
            if (!keep || !joined[k]) continue;
            // The core keeps the middle course's alpha and the near value
            // range to the end of its reach (the shaft stays one mass).
            const colAlphaScale = 1 - MIRROR_TALL_LIGHTEN * tall;
            const colCoreScale = 1 - MIRROR_CORE_LIGHTEN * tall;
            const drop = core || wet < reach * MIRROR_NEAR_SHARE ? MIRROR_STOP_DROP.near : MIRROR_STOP_DROP.far;
            const base = write(x, y, at, hit[0], hit[1] && !glow && !lamp, core ? Math.min(course, MIRROR_CORE_COURSE) : course,
                core ? colCoreScale : colAlphaScale, drop);
            if (hit[3] && !coast.planarOwns?.(x, y)) {
                const stop = Math.max(0, coast.mirrorBase[at] - 1);
                putRgb(data, at * 4, COAST_WATER_STOPS[Math.min(5, stop + 2)]);
            }
            const emitter = hit[2];
            if (!emitter || !source.building) continue;
            // The mirror lamp takes subdued warm cream; glass keeps its
            // authored albedo plus scene emission.
            const lit = emitter.lamp
                ? BEACON_MIRROR_RGB.map(c => c * MIRROR_ACCENT_VALUE)
                : [0, 1, 2].map(c => Math.min(255, (hit[0][c] + ((0.84 * emitter.emission) / 255) * glow.data[emitter.o + c]) * MIRROR_ACCENT_VALUE));
            accents.set(at, { building: source.building, at, x, y, sx: emitter.sx, sy: emitter.sy, lamp: emitter.lamp === true, rgb: mixRgb(base, lit, MIRROR_LIT_ALPHA) });
        }
        // Each admitted piling has its own axis, reach and contact collar:
        // scoped strictly to `building.harbor` (its 14 water-standing pier
        // pilings; zero stray hits on inland buildings or bridges).
        if (source.building?.type === 'harbor') {
            const tips = yield* detectPilingTipsBands(pixels);
            for (const tip of tips) {
                let onWater = 0;
                for (let k = 0; k < tip.run; k++) {
                    const wx = source.x + tip.sx + k;
                    const wy = source.y + tip.colY[k];
                    const at0 = bufferIndex(buf, wx, wy);
                    if (at0 >= 0 && waterKind(at0) && !covered(at0)) onWater += 1;
                }
                if (onWater < Math.ceil(tip.run * 0.5)) continue;
                for (let k = 0; k < tip.run; k++) {
                    const wx = source.x + tip.sx + k;
                    const wy = source.y + tip.colY[k];
                    if (!source.pierColumn(k + tip.sx, wy)) continue;
                    recordFoot(coast, wx, wy);
                    const reach = 14 + Math.floor(hash2(tip.sx, tip.y, 947) * 9);
                    for (let row = 0; row < reach; row++) {
                        const at = bufferIndex(buf, wx, wy + row);
                        if (at < 0 || !waterKind(at) || covered(at)) break;
                        const sy = tip.colY[k] - 1 - row;
                        if (sy < 0) break;
                        const shift = row >= 3 && row % 3 === 2 ? (row % 6 < 3 ? 1 : -1) : 0;
                        const sx = tip.sx + k + shift;
                        if (sx < tip.sx || sx > tip.end) continue;
                        const o = (sy * pixels.w + sx) * 4;
                        if (pixels.data[o + 3] >= 128) write(wx, wy + row, at, readRgb(pixels.data, o), false, mirrorCourse(row, reach));
                    }
                }
            }
        }
    }
    const eddies = new Map();
    const dot = (x, y, frame) => {
        const at = bufferIndex(buf, x, y);
        if (at < 0 || !waterKind(at) || covered(at)) return;
        const dx = x - coast.x, dy = y - coast.y;
        const cell = (dy >> 1) * cols + (dx >> 1);
        const bit = 4 * frame + 2 * (dy & 1) + (dx & 1);
        eddies.set(cell, (eddies.get(cell) || 0) | (1 << bit));
    };
    for (const source of sources) {
        yield;
        if (!source.structure) continue;
        const w = source.pixels.w;
        for (const start of [0, Math.ceil(w / 2)]) {
            let tip = -1, foot;
            for (let sx = start; sx < Math.min(w, start + Math.ceil(w / 2)); sx++) {
                const base = source.axisAt(sx);
                if (base == null) continue;
                for (let gap = 0; gap <= MAX_CONTACT_GAP; gap++) {
                    const y = base + gap, at = bufferIndex(buf, source.x + sx, y);
                    if (at < 0 || !waterKind(at) || covered(at)) continue;
                    if (foot == null || y > foot) { tip = sx; foot = y; }
                    break;
                }
            }
            if (tip < 0) continue;
            const x = source.x + tip, y = foot;
            for (let frame = 0; frame < 2; frame++) {
                for (let k = -2; k <= 2; k++) dot(x + k - 2, y + (Math.abs(k) === 2 ? 0 : 2), frame);
                dot(x - 4, y + 1, frame);
                dot(x, y + 1, frame);
                for (let k = 0; k < 6; k++) {
                    if (frame && k % 3 === 2) continue;
                    dot(x + k + frame, y + 2 + Math.floor(k / 2), frame);
                    dot(x + k + frame, y + 2 - Math.floor(k / 2), frame);
                }
            }
        }
    }
    coast.eddies = eddies;
    // The accents still standing, per landmark.
    const byBuilding = new Map();
    let visitedAccents = 0;
    for (const accent of accents.values()) {
        if (!(visitedAccents++ & 255)) yield;
        let list = byBuilding.get(accent.building);
        if (!list) byBuilding.set(accent.building, list = []);
        list.push(accent);
    }
    coast.mirrorAccents = [...byBuilding].map(([building, texels]) => ({ building, type: building.type, texels }));
    if (coast.contactSamples) {
        bake.contacts = yield* packCoastContacts(coast.contactSamples, bake.exposure, cols);
        delete coast.contactSamples;
        delete coast.planarOwns;
    }
    yield* writeCoastImage(ctx, image, px, py);
}

// ---------------------------------------------------------------------------
// 3.7 lit mirror accents at runtime

const NO_ACCENT_LAYERS = Object.freeze([]);
// The accent group of a landmark's lamp (withLampLayers): the Pharos lamp.
const MIRROR_LAMP_GROUP = -2;
const MIRROR_BRIDGE_GROUP = -3;

/**
 * The bake's lit mirror accents cut per landmark and 6.3 glass group:
 * `[{ building, type, group, canvas, emissive, x, y, w, h, key }]` (world px;
 * `canvas` the accents' lit colours, `emissive` an all-emitter sidecar with
 * no emission of its own). Group k >= 1 is room k - 1 (hall panes, group 0,
 * never light); -1 is off-glass (a lantern, the hearth); MIRROR_LAMP_GROUP
 * the Lighthouse lamp. Built once the landmarks' glass maps have loaded;
 * empty without accents.
 */
// Group the reflected pane by connected source pixels. A room can have several
// widely separated windows, each with its own eight-row ribbon.
function ribbonTexels(list, pad, sway, fields) {
    const source = new Map(), result = [];
    for (const t of list) {
        const key = t.sy * 65536 + t.sx;
        if (!source.has(key)) source.set(key, []);
        source.get(key).push(t);
    }
    while (source.size) {
        const queue = [source.keys().next().value];
        let left = Infinity, right = -Infinity, top = Infinity;
        let brightest = list[0].rgb, peak = -1;
        while (queue.length) {
            const key = queue.pop(), hits = source.get(key);
            if (!hits) continue;
            source.delete(key);
            for (const t of hits) {
                left = Math.min(left, t.x); right = Math.max(right, t.x); top = Math.min(top, t.y);
                const luma = rgbLuma(t.rgb);
                if (luma > peak) { brightest = t.rgb; peak = luma; }
            }
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
                const neighbor = key + dy * 65536 + dx;
                if (source.has(neighbor)) queue.push(neighbor);
            }
        }
        for (let row = 0; row < 8; row++) {
            if (row % 3 === 2) continue;
            for (let x = left - pad + sway; x <= right + pad + sway; x++) {
                const y = top + row;
                if (row >= 6 && bayer(x, y) >= 0.5) continue;
                const c = (x - fields.x) >> 1, r = (y - fields.y) >> 1;
                if (c < 0 || r < 0 || c >= fields.cols || r >= fields.rows) continue;
                const flags = fields.coastField[(r * fields.cols + c) * 2 + 1];
                if ((flags & (COAST_FIELD_FLAGS.water | COAST_FIELD_FLAGS.covered)) === COAST_FIELD_FLAGS.water) result.push({ x, y, rgb: brightest });
            }
        }
    }
    return result;
}

export function mirrorAccentLayers(renderer) {
    const accents = renderer?._coastBake?.coast?.mirrorAccents;
    if (!accents?.length || typeof document === 'undefined') return NO_ACCENT_LAYERS;
    const cached = renderer._mirrorAccentLayers;
    const tick = Math.floor((renderer.motionTimeMs || 0) * 0.006);
    const sway = (renderer.motionScale ?? 1) > 0 ? [0, 1, 0, -1][tick & 3] : 0;
    let variants;
    if (cached?.accents === accents) {
        variants = cached.variants;
    } else {
        releaseMirrorAccentLayers(cached);
        variants = new Map();
    }
    if (variants.has(sway)) return variants.get(sway);
    const glass = renderer.buildingRenderer?.roomGlass || null;
    const layers = [];
    let complete = true;
    for (const { building, type, texels } of accents) {
        const map = glass?.map?.(type) || null;
        if (!map && glass && !glass.resolved(type)) {
            complete = false;
            continue;
        }
        const groups = new Map();
        for (const texel of texels) {
            const gx = texel.sx - (map?.left ?? 0);
            const gy = texel.sy - (map?.top ?? 0);
            const group = texel.bridge ? MIRROR_BRIDGE_GROUP : texel.lamp ? MIRROR_LAMP_GROUP
                : map && gx >= 0 && gy >= 0 && gx < map.w && gy < map.h ? map.group[gy * map.w + gx] : -1;
            if (group === 0) continue;
            if (!groups.has(group)) groups.set(group, []);
            groups.get(group).push(texel);
        }
        for (const [group, panes] of groups) {
            const fields = renderer._coastBake.waterFields;
            const list = group <= MIRROR_LAMP_GROUP || !fields ? panes : ribbonTexels(panes, type === 'forge' && group === -1 ? 2 : 1, sway, fields);
            if (!list.length) continue;
            let x0 = Infinity;
            let y0 = Infinity;
            let x1 = -Infinity;
            let y1 = -Infinity;
            for (const t of list) {
                x0 = Math.min(x0, t.x);
                y0 = Math.min(y0, t.y);
                x1 = Math.max(x1, t.x);
                y1 = Math.max(y1, t.y);
            }
            const lw = x1 - x0 + 1;
            const lh = y1 - y0 + 1;
            const canvas = document.createElement('canvas');
            const emissive = document.createElement('canvas');
            canvas.width = emissive.width = lw;
            canvas.height = emissive.height = lh;
            const albedo = new ImageData(lw, lh);
            const glow = new ImageData(lw, lh);
            for (const t of list) {
                const o = ((t.y - y0) * lw + t.x - x0) * 4;
                albedo.data[o] = t.rgb[0];
                albedo.data[o + 1] = t.rgb[1];
                albedo.data[o + 2] = t.rgb[2];
                albedo.data[o + 3] = 255;
                glow.data[o + 3] = 128;
            }
            canvas.getContext('2d', { willReadFrequently: true }).putImageData(albedo, 0, 0);
            emissive.getContext('2d', { willReadFrequently: true }).putImageData(glow, 0, 0);
            layers.push({ building, type, group, canvas, emissive, x: x0, y: y0, w: lw, h: lh, key: `mirror-accent:${type}:${group}:${sway}` });
        }
    }
    if (complete) variants.set(sway, layers);
    renderer._mirrorAccentLayers = { accents, variants };
    return layers;
}

/**
 * A mirror accent layer's lit share now: its room's gate (BuildingSprite
 * `roomGate`, a dark room lights nothing), off-glass the landmark's night
 * shift at night (as 2.4's aperture lights), the Lighthouse lamp exactly
 * while its water column burns (`lighthouseColumnSource`, the clock's lamp
 * course: a safety light, never work). The rain's break is spatial, not a
 * gate: `mirrorAccentRainCut`.
 */
export function mirrorAccentGate(renderer, layer, atmosphere) {
    if (layer.group === MIRROR_BRIDGE_GROUP) {
        const span = renderer.bridgeSpans?.find(s => s.id === 'central-river-bridge');
        return span && renderer.bridgeLightsLit?.(span) ? 1 : 0;
    }
    const buildings = renderer?.buildingRenderer;
    if (!buildings) return 0;
    const gate = layer.group === MIRROR_LAMP_GROUP
        ? (buildings.lighthouseColumnSource?.() ? 1 : 0)
        : layer.group > 0
            ? buildings.roomGate?.(layer.type, layer.group - 1)
            : (buildings._nightShiftLit?.(layer.type) || 0) * (buildings._nightWindowGate?.() || 0);
    return Math.max(0, Math.min(1, Number(gate) || 0));
}

// The Bayer ranks (0..15) a mirror accent layer holds texels at, once per layer.
function mirrorAccentRanks(layer) {
    if (layer.ranks) return layer.ranks;
    const { width, height } = layer.canvas;
    const data = layer.canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, width, height).data;
    const ranks = new Array(16).fill(false);
    for (let j = 0; j < height; j++) {
        for (let i = 0; i < width; i++) {
            if (data[(j * width + i) * 4 + 3] > 0) ranks[bayer(layer.x + i, layer.y + j) * 16] = true;
        }
    }
    layer.ranks = ranks;
    return ranks;
}

/**
 * EN-7 — the texels of a mirror accent layer drawn now: an accent texel
 * lies on its mirror's texel and goes with it in the rain, on the same
 * world-locked Bayer rank (`bayer(x, y) < drop`: the shaders'
 * `waterBayer4`, the mood layer's orders), so a lamp keeps its reflection
 * where its mirror survives. `share` (Canvas: the room gate x core; the GPU
 * dims the whole cut instead, 1) keeps that share of the surviving ranks,
 * lowest first, so a fading room thins what the rain left and goes dark
 * only at its gate's 0 (any gate above 0 keeps at least the lowest occupied
 * surviving rank). `drop` is the frame's one mirror break
 * (`mirrorStormDrop`). `layer` itself while dry and whole, null when no
 * texel is kept; each (drop, share) step is cut once per layer (`key` names
 * the step).
 */
export function mirrorAccentRainCut(layer, drop, share = 1) {
    const lo = Math.max(0, Math.min(16, Math.round((Number(drop) || 0) * 16)));
    const gate = Math.max(0, Math.min(1, Number(share) || 0));
    let hi = lo + Math.round(gate * (16 - lo));
    if (gate > 0) {
        const occupied = mirrorAccentRanks(layer);
        let any = false;
        for (let rank = lo; rank < hi; rank++) any ||= occupied[rank];
        while (!any && hi < 16) any = occupied[hi++];
    }
    if (hi <= lo) return null;
    if (lo === 0 && hi === 16) return layer;
    const cuts = layer.rainCuts ||= new Map();
    const id = `${lo}:${hi}`;
    if (cuts.has(id)) return cuts.get(id);
    let kept = 0;
    const cutCanvas = source => {
        const canvas = document.createElement('canvas');
        canvas.width = source.width;
        canvas.height = source.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(source, 0, 0);
        const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
        kept = 0;
        for (let j = 0; j < canvas.height; j++) {
            for (let i = 0; i < canvas.width; i++) {
                const o = (j * canvas.width + i) * 4 + 3;
                if (image.data[o] === 0) continue;
                const rank = bayer(layer.x + i, layer.y + j) * 16;
                if (rank < lo || rank >= hi) image.data[o] = 0;
                else kept++;
            }
        }
        ctx.putImageData(image, 0, 0);
        return canvas;
    };
    const emissive = cutCanvas(layer.emissive);
    const canvas = cutCanvas(layer.canvas);
    let result = null;
    if (kept > 0) {
        result = { ...layer, canvas, emissive, rainCuts: null, ranks: null, key: `${layer.key}:cut${id}` };
    } else {
        releaseCanvasBackingStore(emissive);
        releaseCanvasBackingStore(canvas);
    }
    cuts.set(id, result);
    return result;
}

// 1 bakes a clean water bed with its reflection contacts kept apart, for the
// planar mirror. An incoming WebGPU world decides before it draws: a bake for
// the interim WebGL2 world would be thrown away and the mirror wait for a second.
export function terrainSubstrateRevision(renderer) {
    const world = renderer._worldSwap?.gpuWorld ?? renderer._pendingWebGpu ?? renderer.gpuWorld;
    return renderer.substrateRevision ?? world?.substrateRevision ?? 0;
}

function* bakeCoastSurface(ctx, r, staged, now = coastNow) {
    const started = now();
    const field = yield* prepareCoastField(r, now);
    const coast = yield* classifyCoast(r, field);
    const clean = terrainSubstrateRevision(r) === 1;
    if (clean && coast) {
        coast.contactSamples = new Map();
        coast.planarOwns = yield* planarOwnership(r);
    }
    if (coast) yield* paintCoast(ctx, coast, field, r, staged);
    r._coastBake = {
        ...(clean ? { exposure: new Uint8Array(0), contacts: new Uint8Array(0) } : {}),
        coast,
        fieldMs: field.buildMs,
        bakeMs: now() - started,
        key: coastFieldKey(r),
        waterFields: null,
    };
    releaseCoastMoodLayer(r._coastMoodLayer);
    r._coastMoodLayer = null;
    releaseMirrorAccentLayers(r._mirrorAccentLayers);
    r._mirrorAccentLayers = null;
    releaseTideOverlay(r._tideOverlay);
    r._tideOverlay = null;
}

function* bakeReflectionSurface(ctx, r, staged, now = coastNow) {
    const bake = r._coastBake;
    if (!bake?.coast) return;
    const started = now();
    yield* staticReflections(ctx, r, staged);
    bake.reflectMs = now() - started;
    bake.waterFields = yield* bakeWaterFields(r, bake.coast, getCoastField(r), now);
    bake.tideCourse = yield* captureTideCourse(ctx, r, staged);
}

function surfacePass(work) {
    return {
        onSurface: true,
        prepare(renderer) {
            return coastStepper((ctx, now) => work(ctx, renderer, true, now));
        },
        draw(ctx, renderer) {
            completeCoastWork(work(ctx, renderer, false));
        },
    };
}

/**
 * Register the coast bake on a renderer. The 'coast' pass paints wet sand,
 * foam and every water texel over the ground bake, then the shoreline mass;
 * the 'finish' pass (after bridges, foundations and ground props) bakes the
 * static reflections and the resident water fields.
 */
export function registerCoastBake(renderer) {
    const offCoast = renderer.registerTerrainBakePass({
        id: 'coast-field',
        stage: 'coast',
        release() {
            releaseCoastMoodLayer(renderer._coastMoodLayer);
            renderer._coastMoodLayer = null;
            releaseMirrorAccentLayers(renderer._mirrorAccentLayers);
            renderer._mirrorAccentLayers = null;
            releaseTideOverlay(renderer._tideOverlay);
            renderer._tideOverlay = null;
        },
        // The snow bucket keys the outer spits' winter sand (outerSpitSandRgb).
        revision: r => `e${SHORE_REVISION}:${coastFieldKey(r)}|s${snowBucketOf(r._groundState?.snowCover)}${terrainSubstrateRevision(r) === 1 ? "|bed1" : ""}`,
        prepareInputs: r => r._coastField?.key === coastFieldKey(r) ? null
            : coastStepper((_, now) => prepareCoastField(r, now)),
        ...surfacePass(bakeCoastSurface),
    });
    const offReflections = renderer.registerTerrainBakePass({
        id: 'coast-reflections',
        stage: 'finish',
        // Tree frames and building sheets load after the first bake: the
        // reflections rebake once they can be read.
        revision: r => reflectionSourcesKey(r),
        ...surfacePass(bakeReflectionSurface),
    });
    return () => {
        offCoast();
        offReflections();
    };
}

// The bake's `tideCourse` (sampleTideCourse) from the terrain canvas the
// finish pass draws into, limited to the feet's bounding rows. Null where
// the pass draws through a scaled transform (the uncached fallback keeps no
// artifact; the tide then recomputes the dry course).
function* captureTideCourse(ctx, renderer, staged) {
    const bake = renderer._coastBake;
    const field = renderer._coastField;
    const t = ctx.getTransform?.();
    if (!bake?.waterFields || !field?.bankZone || !t || t.a !== 1 || t.d !== 1 || t.b !== 0 || t.c !== 0
        || !Number.isInteger(t.e) || !Number.isInteger(t.f)) return null;
    const feet = yield* quayWaterlineFeetBands(bake.waterFields, field.bankZone, { caps: field.caps || null });
    if (!feet.length) return new Uint8Array(0);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const foot of feet) {
        x0 = Math.min(x0, foot.x); x1 = Math.max(x1, foot.x);
        y0 = Math.min(y0, foot.y - TIDE_BAKED_WET_ROWS - 1); y1 = Math.max(y1, foot.y - TIDE_BAKED_WET_ROWS);
    }
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    const { data } = yield* readCoastImage(ctx, x0 + t.e, y0 + t.f, w, h, staged);
    return sampleTideCourse(feet, (x, y) => {
        const o = ((y - y0) * w + (x - x0)) * 4;
        return data[o + 3] ? [data[o], data[o + 1], data[o + 2]] : null;
    });
}

function reflectionSourcesKey(renderer) {
    const trees = renderer.treePropSprites?.length && renderer.foliageRenderer?._frame?.(renderer.treePropSprites[0].tree, 0, false, true) ? 1 : 0;
    let buildings = 0;
    let glows = 0;
    let lamps = 0;
    for (const building of renderer.world?.buildings?.values?.() || []) {
        const entry = renderer.assets?.getEntry?.(`building.${building.type}`);
        const id = entry?.id || `building.${building.type}`;
        if (renderer.assets?.get?.(id)) buildings += 1;
        if (renderer.assets && emissiveSidecarFor(renderer.assets, id)) glows += 1;
        for (const [name, layer] of Object.entries(entry?.layers || {})) {
            if (layer?.fixture === true && !layer.cycle && renderer.assets.get(`${id}.${name}`)) lamps += 1;
        }
    }
    return `${trees}:${buildings}:${glows}:${lamps}:${offshoreSceneryReflectionSources(renderer).length}`;
}

// ---------------------------------------------------------------------------
// Resident water fields (3.1 cycle offset, 3.6 coast field)
//
// Both live on the coast lattice (one texel per 2x2 world-px cell, origin
// `coast.x/y`) and upload once per coast bake through the V9 typed path.
//
// Cycle offset (R8, unit 7): 0..15 = shoreward swell band (the lit band
// marches one band toward the waterline per 250 ms step), 16..31 = river
// current band (marches downstream), 255 = no near-shore cycle (the deep-sea
// phase field takes over on deep stops).
//
// Coast field (RG8 on the CPU, `coastField`): R = signed distance,
// `round(sd * 64) + 128` clamped to a byte (tiles, > 0 water); G =
// COAST_FIELD_FLAGS bits. 3.7 — `mirrorStops` (two bytes a cell) holds the
// water stop each of the cell's four texels was painted over when a mirror
// replaced it (`coast.mirrorBase`), one nibble a texel (stop + 1, 0 none):
// byte 0 the cell's top row, byte 1 its bottom row, low nibble the left
// texel. Only an uncovered water cell's mirror texels carry one (the rain
// gives exactly those back to the water). The GPU uploads both as one RGBA8
// texture (`coastFieldTexels`, unit 8: RG the field, BA the mirror stops).

const CYCLE_NONE = 255;
const CYCLE_MIN_SD = FOAM_BAND;
const CYCLE_MAX_SD = 2.2;
const CYCLE_BANDS_PER_TILE = 9;
const CYCLE_JITTER = 1.2;
const CYCLE_CURRENT_GROUP = 16;
const COAST_SD_SCALE = 64;
const COAST_SD_BIAS = 128;
// The swash may draw from this far up the beach to this far out to sea.
const SWASH_LAND_SD = -0.35;
const SWASH_WATER_SD = 0.36;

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
function riverAxes() {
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

// Find the authored downstream reach for this cell's current lattice.
function riverArcAt(axes, u, v) {
    let best = null;
    let bestDistance = Infinity;
    for (const seg of axes) {
        const t = Math.max(0, Math.min(1, ((u - seg.ax) * seg.dx + (v - seg.ay) * seg.dy) / (seg.length * seg.length)));
        const distance = Math.hypot(u - seg.ax - seg.dx * t, v - seg.ay - seg.dy * t);
        if (distance > seg.reach || distance >= bestDistance) continue;
        bestDistance = distance;
        best = seg;
    }
    return best;
}

// Screen-space transverse coordinate for each authored downstream reach. All
// current reaches advance in +x. Snap each slope to the pixel-art lattice.
export const RIVER_THREAD_AXES = riverAxes().map(seg => {
    const x = (seg.ax - seg.ay) * HALF_W, y = (seg.ax + seg.ay) * HALF_H;
    const slope = (seg.dx + seg.dy) * HALF_H / ((seg.dx - seg.dy) * HALF_W);
    const snapped = Math.min(1, Math.max(0, Math.round(slope * 2) / 2));
    return [snapped, Math.round(y - x * snapped)];
});

// BI-4b — the river's current at a world point: the downstream unit direction
// (world px) of the nearest river axis where the resident water fields put the
// point on the current course (cycle offsets 16–31), else null; never under a
// bridge, dock or pier (`covered`). A leaf that lands there floats with it.
let _riverAxes = null;
export function riverCurrentAt(renderer, worldX, worldY) {
    const fields = renderer?._coastBake?.waterFields;
    if (!fields?.cycleOffset) return null;
    const c = Math.floor((worldX - fields.x) / 2);
    const r = Math.floor((worldY - fields.y) / 2);
    if (c < 0 || r < 0 || c >= fields.cols || r >= fields.rows) return null;
    const cell = r * fields.cols + c;
    const offset = fields.cycleOffset[cell];
    if (offset < CYCLE_CURRENT_GROUP || offset >= CYCLE_CURRENT_GROUP + 16
        || (fields.coastField?.[cell * 2 + 1] & COAST_FIELD_FLAGS.covered)) return null;
    const u = worldY / TILE_HEIGHT + worldX / TILE_WIDTH;
    const v = worldY / TILE_HEIGHT - worldX / TILE_WIDTH;
    let best = null;
    let bestDistance = Infinity;
    for (const seg of (_riverAxes ||= riverAxes())) {
        const t = Math.max(0, Math.min(1, ((u - seg.ax) * seg.dx + (v - seg.ay) * seg.dy) / (seg.length * seg.length)));
        const distance = Math.hypot(u - seg.ax - seg.dx * t, v - seg.ay - seg.dy * t);
        if (distance < bestDistance) { bestDistance = distance; best = seg; }
    }
    if (!best) return null;
    const x = (best.dx - best.dy) * TILE_WIDTH / 2;
    const y = (best.dx + best.dy) * TILE_HEIGHT / 2;
    const length = Math.hypot(x, y) || 1;
    return { x: x / length, y: y / length };
}

// One base-three digit per world texel: 0 water, 1 contact row, 2 second row.
function* contactFootCodes(coast) {
    const codes = new Uint8Array(coast.classes.length);
    for (const [x, feet] of coast.contactFoot) {
        if (!(x & 63)) yield;
        const dx = x - coast.x;
        if (dx < 0 || dx >= coast.cols * 2) continue;
        for (const foot of feet) for (let row = 0; row < 2; row++) {
            const dy = foot + row - coast.y;
            if (dy < 0 || dy >= coast.rows * 2 || (row && feet.has(foot + 1))) continue;
            const cell = (dy >> 1) * coast.cols + (dx >> 1);
            const lane = (dx & 1) + 2 * (dy & 1);
            if (coast.exposed && !(coast.exposed[cell] & (1 << lane))) continue;
            codes[cell] += (row + 1) * 3 ** lane;
        }
    }
    return codes;
}

function* bakeWaterFields(renderer, coast, field, now) {
    const started = now();
    const { cols, rows, classes, depth } = coast;
    const reflect = coast.reflect || null;
    const cycleOffset = new Uint8Array(cols * rows).fill(CYCLE_NONE);
    const coastField = new Uint8Array(cols * rows * 2);
    const mirrorStops = new Uint8Array(cols * rows * 2);
    const mirrorBase = coast.mirrorBase || null;
    const texelW = cols * 2;
    // Per-tile lookups, once: river channel tiles and tiles the swash never
    // touches (building footprints, bridges).
    const tileRiver = new Uint8Array(MAP_SIZE * MAP_SIZE);
    const tileBlocked = new Uint8Array(MAP_SIZE * MAP_SIZE);
    const footprints = buildingFootprintKeys(renderer);
    for (let ty = 0; ty < MAP_SIZE; ty++) {
        yield;
        for (let tx = 0; tx < MAP_SIZE; tx++) {
            const key = `${tx},${ty}`;
            const index = ty * MAP_SIZE + tx;
            tileRiver[index] = isVisualWater(renderer, key) && regionAt(renderer, key) === 'river' ? 1 : 0;
            tileBlocked[index] = footprints.has(key) || renderer.bridgeTiles?.has?.(key) ? 1 : 0;
        }
    }
    const axes = riverAxes();
    const collars = yield* contactFootCodes(coast);
    const i0 = coast.x >> 1;
    const j0 = coast.y >> 1;
    for (let r = 0; r < rows; r++) {
        const wy = coast.y + r * 2 + 1;
        for (let c = 0; c < cols; c++) {
            if ((c & 511) === 0) yield;
            const wx = coast.x + c * 2 + 1;
            const cell = r * cols + c;
            const u = wy / TILE_HEIGHT + wx / TILE_WIDTH;
            const v = wy / TILE_HEIGHT - wx / TILE_WIDTH;
            const cls = classes[cell];
            const sd = cls !== CLASS_NONE ? depth[cell] : field.signedDistance(u, v);
            let flags = 0;
            if (reflect?.[cell] > 0) flags |= COAST_FIELD_FLAGS.reflection;
            if (coast.covered?.[cell] && coast.exposed?.[cell]) coast.covered[cell] = 0;
            if (coast.covered?.[cell]) flags |= COAST_FIELD_FLAGS.covered;
            if (cls >= CLASS_FOAM) flags |= COAST_FIELD_FLAGS.water;
            if (cls === CLASS_WET) flags |= COAST_FIELD_FLAGS.wetSand;
            const inMap = u >= -0.5 && v >= -0.5 && u <= MAP_SIZE - 0.5 && v <= MAP_SIZE - 0.5;
            const tx = Math.min(MAP_SIZE - 1, Math.max(0, Math.floor(u + 0.5)));
            const ty = Math.min(MAP_SIZE - 1, Math.max(0, Math.floor(v + 0.5)));
            const tile = ty * MAP_SIZE + tx;
            // Breaker-eligible: sea, harbor and lagoon shores (a river keeps
            // its current, never surf; caps: river 2, lagoon 3, sea 4).
            // W2.4 — a frozen lagoon rim never laps: no swash on its ice or
            // on the shore behind it (`coast.ice`, the band's widest reach).
            const iced = coast.iceBand > 0 && field.caps[tile] === LAGOON_CAP
                && (coast.ice?.[cell] === 1 || sd < coast.iceBand * 1.25);
            if (inMap && sd > SWASH_LAND_SD && sd < SWASH_WATER_SD && !tileBlocked[tile]
                && field.caps[tile] > 2 && !iced
                && (sd > 0 || !landPaved(renderer, wx, wy, tx, ty))) {
                flags |= COAST_FIELD_FLAGS.swash;
            }
            if (inMap && field.caps[tile] === 3) flags |= COAST_FIELD_FLAGS.lagoon;
            if (cls >= CLASS_WATER && (!inMap || field.caps[tile] > 3)) flags |= COAST_FIELD_FLAGS.sea;
            const collar = collars[cell];
            if (collar) {
                flags |= COAST_FIELD_FLAGS.cliffSurf | COAST_FIELD_FLAGS.water;
                flags &= ~COAST_FIELD_FLAGS.swash;
                cycleOffset[cell] = 32 + collar;
            }
            coastField[cell * 2] = Math.max(0, Math.min(255, Math.round(sd * COAST_SD_SCALE) + COAST_SD_BIAS));
            coastField[cell * 2 + 1] = flags;
            if (mirrorBase && reflect?.[cell] > 0 && cls >= CLASS_WATER && !coast.covered?.[cell]) {
                for (let oy = 0; oy < 2; oy++) {
                    const at = (r * 2 + oy) * texelW + c * 2;
                    mirrorStops[cell * 2 + oy] = Math.min(15, mirrorBase[at]) | (Math.min(15, mirrorBase[at + 1]) << 4);
                }
            }
            if (collar || coast.covered?.[cell] || cls < CLASS_WATER || sd <= CYCLE_MIN_SD) continue;
            const jitter = hash2(i0 + c, j0 + r, 223) * CYCLE_JITTER;
            const arc = inMap && tileRiver[tile] ? riverArcAt(axes, u, v) : null;
            if (arc != null) {
                cycleOffset[cell] = CYCLE_CURRENT_GROUP + axes.indexOf(arc);
            } else if (sd < CYCLE_MAX_SD) {
                cycleOffset[cell] = Math.floor(sd * CYCLE_BANDS_PER_TILE + jitter) % 16;
            }
        }
    }
    delete coast.exposed;
    for (const [cell, mask] of coast.eddies || []) {
        if (coast.covered?.[cell]) continue;
        cycleOffset[cell] = 113;
        coastField[cell * 2] = mask;
        coastField[cell * 2 + 1] |= COAST_FIELD_FLAGS.cliffSurf;
    }
    return {
        key: coastFieldKey(renderer),
        revision: `${coastFieldKey(renderer)}:${cols}x${rows}:${performance.now().toFixed(0)}`,
        x: coast.x,
        y: coast.y,
        cols,
        rows,
        cycleOffset,
        coastField,
        mirrorStops,
        bakeMs: now() - started,
    };
}

/**
 * The resident coast field texture (unit 8, RGBA8, one texel a coast cell):
 * RG = `coastField`, BA = `mirrorStops`. Built once per water-field bake.
 */
export function coastFieldTexels(fields) {
    if (fields.texels) return fields.texels;
    const n = fields.cols * fields.rows;
    const out = new Uint8Array(n * 4);
    for (let k = 0; k < n; k++) {
        out[k * 4] = fields.coastField[k * 2];
        out[k * 4 + 1] = fields.coastField[k * 2 + 1];
        out[k * 4 + 2] = fields.mirrorStops[k * 2];
        out[k * 4 + 3] = fields.mirrorStops[k * 2 + 1];
    }
    fields.texels = out;
    return out;
}

// ---------------------------------------------------------------------------
// Water mood (night / storm) shared by the GPU shader, Canvas and the ocean

/**
 * `{ night, storm }` in 0..1, quantized to 1/8 so consumers can bucket. Night
 * pulls water below lit ground in value and toward a cool grey; storm reads
 * grey-green. Both are observed atmosphere state, never agent state.
 */
export function waterMoodFor(atmosphere) {
    const grade = atmosphere?.lightGrade || null;
    const weather = atmosphere?.weather || null;
    // The grade's night weight lingers at ~0.1 through sunrise (06:00) and
    // the morning; water leaves its night mood below this floor, so the
    // dawn sea takes the sunrise key instead of staying night-dark.
    const rawNight = Math.max(0, Math.min(1, Number(grade?.night) || 0));
    const night = Math.max(0, (rawNight - WATER_NIGHT_FLOOR) / (1 - WATER_NIGHT_FLOOR));
    const type = weather?.type || 'clear';
    const intensity = Math.max(0, Math.min(1, Number(weather?.intensity) || 0));
    const storm = type === 'storm' ? 0.6 + 0.4 * intensity : type === 'rain' ? 0.45 * intensity : 0;
    const q = value => Math.round(Math.max(0, Math.min(1, value)) * WATER_SKY_STEPS) / WATER_SKY_STEPS;
    let horizon = grade?.skyHorizon ? colourTo01(grade.skyHorizon) : null;
    const cover = Math.max(0, Math.min(1, Number(weather?.cloudCover) || 0));
    const fog = Math.max(0, Math.min(1, Number(weather?.fog) || 0));
    const quantNight = Math.round(night * 8) / 8;
    let weight = WATER_SKY_WEIGHT + WATER_SKY_COVER * cover + WATER_SKY_FOG * fog;
    if (horizon) {
        // LA-5 — the pearl overcast's pewter sea.
        const deck = overcastSeaShare(weather);
        if (deck > 0) weight += OVERCAST_SEA_WEIGHT * deck;
        // LA-3 — the golden sea takes the cool of the golden-hour sky.
        const golden = goldenSeaShare(grade);
        if (golden > 0) {
            const cool = goldenSeaSky(grade);
            horizon = horizon.map((channel, index) => channel + (cool[index] - channel) * golden);
            weight += (Math.max(weight, GOLDEN_SEA_WEIGHT) - weight) * golden;
        }
    }
    const skyWeight = horizon
        ? q(weight * (1 - 0.5 * quantNight))
        : 0;
    return {
        night: quantNight,
        storm: Math.round(storm * 8) / 8,
        sky: skyWeight > 0 ? horizon.map(q) : [0, 0, 0],
        skyWeight,
    };
}

/**
 * LA-3 (look `la3`) — the golden sea's share, 0..1: how violet the grade's
 * shadow split is (blue over green, from GOLDEN_SEA_SPLIT[0] to [1]), times
 * the look. The golden-hour key's split (0.76) is whole; sunrise (0.20), the
 * blue hour (0.24) and noon never reach it, and a cloud deck flattens it with
 * the land's split tone, so clock and weather alone set it.
 */
export function goldenSeaShare(grade, look = lookStrength('la3')) {
    const tint = grade?.shadowTint;
    if (!Array.isArray(tint) || !(look > 0)) return 0;
    const t = Math.max(0, Math.min(1, (tint[2] - tint[1] - GOLDEN_SEA_SPLIT[0]) / (GOLDEN_SEA_SPLIT[1] - GOLDEN_SEA_SPLIT[0])));
    return Math.min(1, look) * t * t * (3 - 2 * t);
}

/**
 * LA-3 — the golden sea's sky, 0..1: half the grade's zenith blue (skyTop),
 * half the land's shadow violet (shadowTint), each at full value (its peak
 * channel 1), so blue leads and the mix is a violet-blue.
 */
function goldenSeaSky(grade) {
    const tint = grade.shadowTint;
    const top = colourTo01(grade.skyTop) || tint;
    const tintPeak = Math.max(1e-6, ...tint);
    const topPeak = Math.max(1e-6, ...top);
    return tint.map((channel, index) => 0.5 * (channel / tintPeak + top[index] / topPeak));
}

/**
 * LA-5 (look `la5`) — how pearl the overcast is, 0..1: the look on a dry sky,
 * fading out as the precipitation rises past the overcast's drizzle (~0.04)
 * over PEARL_RAIN_PRECIPITATION, so rain (0.56 and up) and storm keep their
 * dark wash and sea, and a rain front's arrival never steps either. Weather
 * only. WeatherRenderer's overcast wash reads it too.
 */
const PEARL_RAIN_PRECIPITATION = Object.freeze([0.05, 0.3]);
export function overcastPearlShare(weather, look = lookStrength('la5')) {
    if (!(look > 0)) return 0;
    const [start, full] = PEARL_RAIN_PRECIPITATION;
    const t = Math.max(0, Math.min(1, ((Number(weather?.precipitation) || 0) - start) / (full - start)));
    return Math.min(1, look) * (1 - t * t * (3 - 2 * t));
}

/** LA-5 — the pewter sea's share: the pearl times a cloud deck (OVERCAST_SEA_COVER). */
function overcastSeaShare(weather, look = lookStrength('la5')) {
    const pearl = overcastPearlShare(weather, look);
    if (!(pearl > 0)) return 0;
    const cover = Math.max(0, Math.min(1, Number(weather?.cloudCover) || 0));
    const t = Math.max(0, Math.min(1, (cover - OVERCAST_SEA_COVER[0]) / (OVERCAST_SEA_COVER[1] - OVERCAST_SEA_COVER[0])));
    return pearl * t * t * (3 - 2 * t);
}

// W2 OA-W4 — a mood-layer memo key's course unit (above the colour's 24 RGB
// and 3 flag bits).
const FRESNEL_KEY_UNIT = 1 << 27;

/**
 * W2 OA-W4 — the Fresnel course (0 far .. 2, SEA_FRESNEL_NEAR = none) of a
 * sea texel at world (x, y): course boundary b lies at SEA_FRESNEL_Y[b] bent
 * by `seaBandBend(x, SEA_FRESNEL_BANDS[b])` (+-14 rows), crossed within
 * +-SEA_FRESNEL_SEAM rows on the 4x4 Bayer order. Pure, world-anchored (pans
 * never swim).
 */
export function seaFresnelCourseAt(x, y) {
    return CanvasGrade.seaFresnelCourse(x, y, seaBandBend);
}

/**
 * W2 OA-W4 — the water mood of each Fresnel course 0..2 (null when the
 * courses are off: no sky colour, or the gate shut at night): the sky weight
 * `max(mood.skyWeight, SEA_FRESNEL_WEIGHT[c] x gate)` and the sky
 * `mix(mood.sky, seaFar, SEA_FRESNEL_FAR[c])`, both on the 1/32 buckets,
 * with `seaFar` = `grade.seaFar` (else `skyHorizon`) and the gate
 * `grade.seaFresnelGate` (else `seaFresnelGate(grade.night)`). `key` names
 * the inputs for the Canvas rebake key.
 */
export function seaFresnelMoods(mood, grade) {
    if (!grade) return null;
    const q = value => Math.round(Math.max(0, Math.min(1, value)) * WATER_SKY_STEPS) / WATER_SKY_STEPS;
    const rawGate = Number(grade.seaFresnelGate ?? seaFresnelGate(grade.night ?? 0));
    const gate = q(Number.isFinite(rawGate) ? rawGate : 0);
    const far = colourTo01(grade.seaFar || grade.skyHorizon);
    if (!(gate > 0) || !far) return null;
    const seaFar = far.map(q);
    const base = { sky: mood?.sky || [0, 0, 0], skyWeight: mood?.skyWeight || 0 };
    const moods = [];
    for (let c = 0; c < SEA_FRESNEL_NEAR; c++) {
        const { sky, skyWeight } = CanvasGrade.seaCourseSky(base, seaFar, gate, c);
        moods.push({ ...mood, sky: sky.map(q), skyWeight: q(skyWeight) });
    }
    return { moods, gate, seaFar, key: `f${gate}:${seaFar.join(',')}` };
}

// Both bakes must swap courses together when the horizon or the night gate changes.
function fresnelKey(mood, grade) {
    if (!(grade?.seaFresnelGate > 0)) return '';
    const glow = grade.afterglow > 0 ? `:a${grade.afterglow}` : '';
    return `f${Math.round(grade.seaFresnelGate * 256)}:${grade.seaFar ?? grade.skyHorizon}:${waterMoodKey(mood)}${glow}`;
}

/** The Canvas rebake key of a `waterMoodFor` result. */
export function waterMoodKey(mood) {
    return `${mood?.night || 0}:${mood?.storm || 0}:${mood?.skyWeight || 0}:${(mood?.sky || []).join(',')}`;
}

// CPU mirror of the GLSL `applyWaterMood` in GpuWorldRenderer (0..1 channels).
export function applyWaterMood(rgb, mood) {
    let [r, g, b] = rgb;
    const night = mood?.night || 0;
    const storm = mood?.storm || 0;
    if (storm > 0) {
        const l = r * 0.2126 + g * 0.7152 + b * 0.0722;
        const k = storm * 0.72;
        r += (l * 0.90 - r) * k;
        g += (l * 1.04 - g) * k;
        b += (l * 0.97 - b) * k;
    }
    if (night > 0) {
        const l = r * 0.2126 + g * 0.7152 + b * 0.0722;
        const k = night * 0.55;
        // NE P2.4 (relaxes L1-4, D-4) — 18 % total drop at full night
        // (10 % + 8 % smoothstep over night 0.5..1) so the sea sits below the
        // land; blue hour (night <= 0.5) stays byte-identical.
        const t = Math.max(0, Math.min(1, (night - 0.5) / 0.5));
        const scale = 1 - night * 0.1 - 0.08 * t * t * (3 - 2 * t);
        r += (l * 0.78 - r) * k; r *= scale;
        g += (l * 0.94 - g) * k; g *= scale;
        b += (l * 1.10 - b) * k; b *= scale;
    }
    return [Math.max(0, Math.min(1, r)), Math.max(0, Math.min(1, g)), Math.max(0, Math.min(1, b))];
}

// The resident water surface after its mood (GLSL `WATER_CAST` and the sun
// band water takes in `applyAuthoredSunBand` / `shadeOpenSea`: x0.86 at full
// band), quantized to 1/16 of the band so the Canvas layers rebake rarely.
export const WATER_CAST = Object.freeze([0.94, 0.98, 1.03]);
export const WATER_SUN_BAND = 0.86;
// SEA-1 (look `sea1`) — the dim fades out with the look, as the resident
// `mix(1, 0.86, band × (1 − sea1))`: sunlit water lifts instead.
export function waterSunBandFor(atmosphere) {
    const fade = 1 - Math.max(0, Math.min(1, lookStrength('sea1')));
    return Math.round(Math.max(0, Math.min(1, Number(atmosphere?.lightGrade?.sunBand) || 0)) * fade * 16) / 16;
}

/** Canvas: the resident water colour before the grade (mood, cast, band). */
export function waterSurfaceRgb(rgb, mood, sunBand = 0) {
    const moody = applyWaterMood(rgb, mood);
    const band = 1 + (WATER_SUN_BAND - 1) * sunBand;
    return moody.map((channel, index) => Math.max(0, Math.min(1, channel * WATER_CAST[index] * band)));
}

// NE v0.67.1 F — night dimming for pale shoreline foam and unlit dry sand
// rings (day stays byte-identical because mood.night = 0 outside dusk/night).
export const WATER_FOAM_NIGHT_DIM = 0.22;
export const DRY_SAND_NIGHT_SCALE = 0.84;

export function foamNightScale(mood) {
    return 1 - WATER_FOAM_NIGHT_DIM * Math.max(0, Math.min(1, Number(mood?.night) || 0));
}

// A mood-layer colour flag (above the 24 RGB bits): a 3.7 mirror texel,
// a shoreline foam texel, or a dry-sand beach texel.
const MIRROR_UNCAPPED = 1 << 24;
const FOAM_MARK = 1 << 25;
const SAND_UNCAPPED = 1 << 26;
// The water stops and shoreline foam as 0xRRGGBB.
const STOP_INTS = COAST_WATER_STOPS.map(rgb => (rgb[0] << 16) | (rgb[1] << 8) | rgb[2]);
const STOP_COLOURS = new Set(STOP_INTS);
const FOAM_COLOURS = new Set([
    (FOAM[0] << 16) | (FOAM[1] << 8) | FOAM[2],
    (FOAM_CREST[0] << 16) | (FOAM_CREST[1] << 8) | FOAM_CREST[2],
]);

function wateryPixel(r, g, b) {
    // Water stops are all blue/teal-dominant; sand, foam, timber and stone
    // are not. Keeps docks, piers and shore props out of the mood recolour.
    return b >= r + 6 && g >= r;
}

// The renderer draws the mood and the water state back to back. Split a
// seven-millisecond frame allowance between them. Small standalone surfaces
// still finish in one draw unless a budget was explicitly supplied.
export function canvasWaterBakeBudget(options, texels) {
    if (options?.sync || options?.golden) return Infinity;
    const budget = typeof options === 'number' ? options : options?.budgetMs;
    if (typeof budget === 'number' && budget >= 0) return budget;
    return texels <= 32768 ? Infinity : COAST_SLICE_MS;
}

// Advance at least one band even on a zero budget. A reduced-motion frame
// can go idle as soon as it returns, so invalidate after it records its
// clean state. All actual work stays on the renderer's normal draw path.
export function stepCanvasWaterBake(renderer, job, budget) {
    const started = performance.now();
    let step;
    do {
        step = job.work.next();
    } while (!step.done && (budget === Infinity || performance.now() - started < budget));
    job.elapsed += performance.now() - started;
    if (!step.done && renderer.motionScale <= 0 && renderer._invalidateIdleFrame) {
        queueMicrotask(() => {
            if (!renderer._disposed) renderer._invalidateIdleFrame();
        });
    }
    return step;
}

function moodMask(size) {
    return {
        pixels: new Int32Array(size),
        colours: new Int32Array(size),
        mirrorStops: new Int8Array(size),
        orders: new Uint8Array(size),
        mirrorSea: new Uint8Array(size),
        courses: new Uint8Array(size),
    };
}

// Classify once per terrain, independent of lighting. Compact each strip
// before keeping it so empty land doesn't reserve six full-map arrays.
function* buildMoodMask(layer, renderer) {
    const { coast, w, h, stripRows } = layer;
    const bounds = renderer.terrainCacheBounds;
    const sx = coast.x - bounds.x;
    const sy = coast.y - bounds.y;
    const ctx = renderer.terrainCache.getContext('2d');
    const coastField = renderer._coastBake.waterFields?.coastField;
    const reflect = coast.reflect;
    const groundField = renderer.groundField;
    const scratch = moodMask(w * stripRows);
    const names = Object.keys(scratch);
    const bands = [];
    let size = 0;
    for (let y = 0; y < h; y += stripRows) {
        const end = Math.min(h, y + stripRows);
        const src = ctx.getImageData(sx, sy + y, w, end - y).data;
        let count = 0;
        for (let r = y / 2; r < end / 2; r++) {
            if (r !== y / 2) yield;
            for (let c = 0; c < coast.cols; c++) {
                const cell = r * coast.cols + c;
                // A handover cell the open sea claims can still paint some of
                // its texels with a stop (each texel decides on its own sd):
                // those take the mood and the cap too, or the map edge shows.
                const cls = coast.classes[cell];
                const water = cls >= CLASS_WATER;
                const foamCell = cls >= CLASS_FOAM;
                const mirror = water && reflect?.[cell] > 0;
                const stormable = mirror && !coast.covered?.[cell];
                const seaCell = coastField ? (coastField[cell * 2 + 1] & COAST_FIELD_FLAGS.sea) !== 0 : false;
                const isSeaShelf = seaCell && (coastField[cell * 2] - 128) / 64 > 0.8;
                for (let oy = 0; oy < 2; oy++) {
                    for (let ox = 0; ox < 2; ox++) {
                        const at = (r * 2 + oy) * w + c * 2 + ox;
                        const p = (at - y * w) * 4;
                        // Transparent gaps in offshore mirrors belong to the
                        // open sea. Applying a mood here would stamp black.
                        if (src[p + 3] === 0) continue;
                        const colour = (src[p] << 16) | (src[p + 1] << 8) | src[p + 2];
                        const isFoam = foamCell && FOAM_COLOURS.has(colour);
                        const watery = water ? wateryPixel(src[p], src[p + 1], src[p + 2]) : src[p + 3] > 0 && (STOP_COLOURS.has(colour) || isFoam);
                        // NE v0.67.1 F — warm dry sand only (r >= g rejects grass/foliage).
                        const isSand = !watery && !mirror && cls === CLASS_NONE && src[p + 3] > 0
                            && src[p] >= src[p + 1] && src[p] > src[p + 2] + 20
                            && (groundField?.classAt?.(coast.x + c * 2 + ox + 0.5, coast.y + r * 2 + oy + 0.5) === 5
                                || (coast.outer?.[cell] && src[p] > src[p + 2] + 30
                                    && (0.2126 * src[p] + 0.7152 * src[p + 1] + 0.0722 * src[p + 2]) > 115));
                        if (!watery && !mirror && !isSand) continue;
                        scratch.pixels[count] = at * 4;
                        const flag = isSand ? SAND_UNCAPPED : isFoam ? FOAM_MARK : (watery ? 0 : MIRROR_UNCAPPED);
                        scratch.colours[count] = colour | flag;
                        const base = stormable ? (coast.mirrorBase?.[at] || 0) : 0;
                        scratch.mirrorStops[count] = base - 1;
                        scratch.orders[count] = Math.round(bayer(coast.x + c * 2 + ox, coast.y + r * 2 + oy) * 16);
                        scratch.mirrorSea[count] = isSeaShelf ? 1 : 0;
                        scratch.courses[count] = seaCell && watery && !isFoam
                            ? seaFresnelCourseAt(coast.x + c * 2 + ox, coast.y + r * 2 + oy) : SEA_FRESNEL_NEAR;
                        count++;
                    }
                }
            }
        }
        if (count) {
            const band = {};
            for (const name of names) band[name] = scratch[name].slice(0, count);
            bands.push(band);
            size += count;
        }
        yield;
    }
    const mask = moodMask(size);
    let offset = 0;
    for (const band of bands) {
        for (const name of names) mask[name].set(band[name], offset);
        offset += band.pixels.length;
        yield;
    }
    Object.assign(layer, mask);
    layer.source = null;
}

// Keep the last two complete moods until one backing store is needed again.
// Switching straight back to the last lighting needs no upload at all.
function publishMood(layer, frame) {
    const { canvas, ctx, moodKey, gradeKey, identity } = layer;
    layer.back = canvas ? { canvas, ctx, moodKey, gradeKey, identity } : null;
    Object.assign(layer, frame);
    layer.bakedAt = performance.now();
}

// Recolour and upload one strip at a time into a private backing store.
// Pixels are cell-major within each pair of rows, so every even strip
// boundary is also a boundary in the sparse mask.
function* paintMood(layer, target) {
    const { mood, sunBand, grade, postFx, drop, seaLift, fresnel } = target;
    const memo = new Map();
    let changed = false;
    // A texel the rain gives back to the water shows its stop; a surviving
    // mirror texel on sunlit open water lifts proportionally with seaLift
    // (matching GLSL/WGSL liftMirrorColour).
    const colourAt = (k) => {
        const mStop = layer.mirrorStops[k];
        if (mStop >= 0) {
            if (drop > 0 && layer.orders[k] < drop * 16) return STOP_INTS[mStop];
            if (seaLift > 0 && mStop >= 2) {
                const at = layer.pixels[k] >> 2;
                const wx = layer.x + (at % layer.w);
                const wy = layer.y + Math.floor(at / layer.w);
                const order = layer.orders[k] / 16;
                const isOpen = mStop >= openSeaStopAt(openSeaDepthAt(wx, wy), order);
                const effLift = isOpen ? seaLift : (layer.mirrorSea[k] && seaLift > 1 ? seaLift - 1 : 0);
                if (effLift > 0) {
                    const liftSteps = Math.floor(effLift + order);
                    const lifted = Math.max(mStop - liftSteps, Math.min(mStop, SEA_SUN_LIFT_FLOOR));
                    if (lifted < mStop) {
                        const scale = STOP_LUMA[lifted] / Math.max(13, STOP_LUMA[mStop]);
                        const raw = layer.colours[k];
                        const r = Math.min(255, Math.round(((raw >> 16) & 255) * scale));
                        const g = Math.min(255, Math.round(((raw >> 8) & 255) * scale));
                        const b = Math.min(255, Math.round((raw & 255) * scale));
                        return (raw & MIRROR_UNCAPPED) | (r << 16) | (g << 8) | b;
                    }
                }
            }
        }
        return layer.colours[k];
    };
    const fScale = foamNightScale(mood);
    const sScale = 1 + (DRY_SAND_NIGHT_SCALE - 1) * (mood?.night || 0);
    const preimage = (rgb, course) => CanvasGrade.canvasWaterPreimage(rgb, grade, { postFx, sky: mood, course });
    // A texel's memo key: its colour (with the flag bits), plus its
    // Fresnel course above them while the courses are on.
    const keyAt = fresnel
        ? (k) => {
            const course = layer.courses[k];
            return colourAt(k) + (course < SEA_FRESNEL_NEAR ? (course + 1) * FRESNEL_KEY_UNIT : 0);
        }
        : colourAt;
    const { w, h, stripRows } = layer;
    if (!layer.back) {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        layer.back = { canvas, ctx: canvas.getContext('2d') };
    }
    const frame = layer.back;
    frame.moodKey = ''; // A partially overwritten buffer cannot be reused as a hit.
    let k = 0;
    for (let y = 0; y < h; y += stripRows) {
        const start = y * w * 4;
        const rows = Math.min(stripRows, h - y);
        const image = layer.image?.height === rows ? layer.image : new ImageData(w, rows);
        if (rows === stripRows) layer.image = image;
        const data = image.data;
        data.fill(0);
        for (; k < layer.pixels.length && layer.pixels[k] < start + data.length; k++) {
            if ((k & 4095) === 0) yield;
            const key = keyAt(k);
            let out = memo.get(key);
            if (out === undefined) {
                const colour = key % FRESNEL_KEY_UNIT;
                const rawRgb = [((colour >> 16) & 255) / 255, ((colour >> 8) & 255) / 255, (colour & 255) / 255];
                let rgb;
                if (colour & SAND_UNCAPPED) {
                    rgb = rawRgb.map(v => v * sScale);
                } else {
                    const baseRgb = (colour & FOAM_MARK) ? rawRgb.map(v => v * fScale) : rawRgb;
                    rgb = waterSurfaceRgb(baseRgb, mood, sunBand);
                    const course = Math.floor(key / FRESNEL_KEY_UNIT) - 1;
                    if (!(colour & MIRROR_UNCAPPED)) rgb = preimage(rgb, course >= 0 ? course : SEA_FRESNEL_NEAR);
                }
                out = (Math.round(rgb[0] * 255) << 16) | (Math.round(rgb[1] * 255) << 8) | Math.round(rgb[2] * 255);
                memo.set(key, out);
            }
            if (out !== (layer.colours[k] & 0xffffff) || key % FRESNEL_KEY_UNIT !== layer.colours[k]) changed = true;
            const p = layer.pixels[k] - start;
            data[p] = out >> 16;
            data[p + 1] = (out >> 8) & 255;
            data[p + 2] = out & 255;
            data[p + 3] = 255;
        }
        frame.ctx.putImageData(image, 0, y);
        if (y + rows < h) yield;
    }
    frame.identity = !changed;
    frame.moodKey = target.moodKey;
    frame.gradeKey = target.gradeKey;
    publishMood(layer, frame);
}

function* bakeMood(layer, renderer) {
    if (!layer.pixels) yield* buildMoodMask(layer, renderer);
    // Sample the latest request after classification. Finish one coherent
    // palette even if the live clock changes again during the upload.
    layer.painting = layer.target;
    yield* paintMood(layer, layer.painting);
    layer.painting = null;
}

/**
 * Canvas and hybrid PostFx: draw a recoloured copy of the baked water over
 * the terrain: the night/storm mood, the resident water cast and sun band
 * (`waterSurfaceRgb`), then V6's water saturation cap moved in front of the
 * grade that runs over the finished frame (CanvasGrade
 * `canvasWaterPreimage`). The 3.7 mirror texels (warm timber, roofs) take the
 * mood uncapped, as the resident pass does. Built lazily from the terrain
 * cache and rebuilt when the mood or band bucket changes, or the grade key
 * does (at most once per OCEAN_REBAKE_MIN_MS, like the outer ocean). The
 * water's motion, path and sheen follow (CanvasWaterState). A numeric
 * budget or { budgetMs } overrides the default. Infinity, { sync: true }
 * and { golden: true } complete the requested mood before returning.
 */
export function drawCanvasWaterMood(ctx, renderer, atmosphere, options) {
    drawCanvasMoodLayer(ctx, renderer, atmosphere, options);
}

function drawCanvasMoodLayer(ctx, renderer, atmosphere, options) {
    const mood = waterMoodFor(atmosphere);
    const sunBand = waterSunBandFor(atmosphere);
    const grade = atmosphere?.lightGrade || null;
    const postFx = renderer?.postFx?.isActive?.() === true;
    const gradeKey = CanvasGrade.canvasGradeKey(grade, { postFx });
    const coast = renderer._coastBake?.coast;
    const cache = renderer.terrainCache;
    const bounds = renderer.terrainCacheBounds;
    if (!coast || !cache || !bounds) return;
    let layer = renderer._coastMoodLayer;
    const revision = renderer._coastBake.waterFields?.revision;
    if (!layer || layer.cacheKey !== renderer.terrainCacheKey || layer.coast !== coast
        || layer.revision !== revision || (layer.source && layer.source !== cache)) {
        releaseCoastMoodLayer(layer);
        const w = coast.cols * 2;
        const h = coast.rows * 2;
        layer = renderer._coastMoodLayer = {
            cacheKey: renderer.terrainCacheKey, coast, revision, source: cache,
            x: coast.x, y: coast.y, w, h,
            stripRows: Math.min(h, Math.max(1, Math.floor(16384 / w)) * 2),
            moodKey: '', elapsed: 0,
        };
    }
    const drop = mirrorStormDrop(atmosphere?.weather, atmosphere);
    const seaLift = seaSunLift(lookStrength('sea1'), grade, atmosphere?.weather, atmosphere?.sky?.sun?.elevationDeg);
    // W2 OA-W4 — the sea's Fresnel courses (none at night: bit-exact).
    const fresnel = fresnelKey(mood, grade);
    const moodKey = `${waterMoodKey(mood)}:${sunBand}:${drop}:${seaLift}:${fresnel}`;
    const now = performance.now();
    const due = layer.moodKey !== moodKey || !(now - layer.bakedAt < OCEAN_REBAKE_MIN_MS);
    const budget = canvasWaterBakeBudget(options, layer.w * layer.h);
    const changed = layer.moodKey !== moodKey || layer.gradeKey !== gradeKey;
    if (!changed) {
        layer.work = layer.painting = null;
    } else if (layer.work || due || (options && budget === Infinity)) {
        if (layer.back?.moodKey === moodKey && layer.back.gradeKey === gradeKey) {
            publishMood(layer, layer.back);
        } else {
            layer.target = { mood, sunBand, grade, postFx, drop, seaLift, fresnel, moodKey, gradeKey };
            // Supersede an old weather bucket without discarding the mask.
            // Grade-only drift keeps the existing ocean rebake cadence.
            if (layer.painting && (layer.painting.moodKey !== moodKey
                || (budget === Infinity && layer.painting.gradeKey !== gradeKey))) {
                layer.work = null;
            }
            if (!layer.work) {
                layer.elapsed = 0;
                layer.work = bakeMood(layer, renderer);
            }
            if (stepCanvasWaterBake(renderer, layer, budget).done) layer.work = null;
        }
    }
    if (layer.canvas && !layer.identity) ctx.drawImage(layer.canvas, layer.x, layer.y);
}

// ---------------------------------------------------------------------------
// GPU water material sidecar

/**
 * Repaint the water class of the quarter-res terrain material map from the
 * baked coast cells, so GPU water state (shimmer, night mood, reflections)
 * follows the organic shore and the outer shelf instead of the tile
 * diamonds. A block counts as water if any of its lattice cells is foam or
 * water. In a mixed block G marks exposed wet-sand cells (one bit per
 * 2×2 quadrant in row order), and B holds their land class. Only water and
 * `replaceableIds` (bare ground classes) change, so bridge timber and
 * paving retain their materials.
 */
export function paintCoastWaterMaterial(ctx, renderer, cached, scale, waterId, landId, replaceableIds = []) {
    const coast = renderer._coastBake?.coast;
    if (!coast || !cached?.bounds) return;
    const step = 1 / scale;
    const x0 = Math.max(0, Math.floor((coast.x - cached.bounds.x) * scale));
    const y0 = Math.max(0, Math.floor((coast.y - cached.bounds.y) * scale));
    const x1 = Math.min(ctx.canvas.width, Math.ceil((coast.x + coast.cols * 2 - cached.bounds.x) * scale));
    const y1 = Math.min(ctx.canvas.height, Math.ceil((coast.y + coast.rows * 2 - cached.bounds.y) * scale));
    if (x1 <= x0 || y1 <= y0) return;
    const image = ctx.getImageData(x0, y0, x1 - x0, y1 - y0);
    const data = image.data;
    const w = x1 - x0;
    const span = Math.max(1, Math.round(step / 2));
    for (let py = y0; py < y1; py++) {
        const r0 = Math.floor((cached.bounds.y + py * step - coast.y) / 2);
        for (let px = x0; px < x1; px++) {
            const o = ((py - y0) * w + (px - x0)) * 4;
            const current = data[o];
            // Unpainted blocks lie outside the map diamond: the outer shelf's
            // water claims them (so night/storm mood reach it too); anything
            // else there keeps the record's own material.
            const unpainted = data[o + 3] === 0;
            if (!unpainted && current !== waterId && !replaceableIds.includes(current)) continue;
            const c0 = Math.floor((cached.bounds.x + px * step - coast.x) / 2);
            let water = false;
            let wetSand = 0;
            for (let dr = 0; dr < span; dr++) {
                const r = r0 + dr;
                if (r < 0 || r >= coast.rows) continue;
                for (let dc = 0; dc < span; dc++) {
                    const c = c0 + dc;
                    if (c < 0 || c >= coast.cols) continue;
                    const cell = r * coast.cols + c;
                    const cls = coast.classes[cell];
                    if (cls >= CLASS_FOAM) water = true;
                    if (span === 2 && cls === CLASS_WET && !coast.covered?.[cell] && !coast.reflect?.[cell]) {
                        wetSand |= 1 << (dr * 2 + dc);
                    }
                }
            }
            if (unpainted && !water) continue;
            const land = unpainted || current === waterId ? landId : current;
            data[o] = water ? waterId : land;
            data[o + 1] = water ? wetSand : 0;
            data[o + 2] = water && wetSand ? land : 0;
            data[o + 3] = 255;
        }
    }
    ctx.putImageData(image, x0, y0);
}

// ---------------------------------------------------------------------------
// The open sea (3.3 / 3.4): the sea around the whole island, out to the horizon
//
// One grammar on both backends, on the 1-world-texel grid (C3 water addendum):
// below the horizon the sea lightens from its deepest stop (OPEN_SEA_DEEPEST,
// stop 5) to stop 2 over OPEN_SEA_LIGHT_REACH world px, every texel choosing
// its stop on a 4x4 Bayer (`openSeaStopAt`). Around the island the terrain
// bake's outer shelf deepens S2..S4 and leaves clear every texel that would be the deepest
// stop, so the handover is the same per-texel decision on both sides. The top
// rows take the sky: haze courses meeting the sky plate, then a four-course
// sky-reflection band (WS-11) whose first course continues under the haze and
// whose last dithers out into the sea; a swell mark in the band catches more
// of the sky (OPEN_SEA_BAND_MARK_LIFT). Below the band the sea body takes its
// static field (3.3 (a) `seaBodyStop`: sun-key courses and each swell set's
// lit slope and trough, down to SEA_TROUGH); swell caps, crest strokes and
// the sunlit course sit one or two stops lighter than it.
//  - WebGL: COMPOSITE_FRAGMENT shades every scene.a < 1 pixel below the
//    horizon with this grammar on the shader's clock (the body, caps,
//    crests, the sun/moon path, cloud courses, the sunlit course, cat's
//    paws, the squall), graded exactly like in-map water; the 2D backdrop
//    keeps only the sky.
//  - Canvas and hybrid PostFx: `drawOuterOcean` paints the preimage's stops,
//    haze and band with world-anchored fills; CanvasWaterState lays the body
//    field and the sunlit course per world chunk and every mark (caps,
//    crests, paws, the path) over it with `canvasSeaMarkRgb`.

const OCEAN_REBAKE_MIN_MS = 900;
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
const OPEN_SEA_HAZE_WEIGHTS = Object.freeze([1, 0.6, 0.28]);
// 3.3 (d) — the share of the band's last course over which it dithers out
// into the sea (a Bayer seam, not a hard edge), and how much more of the sky
// a swell mark (a cap, a crest) inside the band takes than its course, so the
// band carries the sea's texture as light flecks, never dark holes.
export const OPEN_SEA_BAND_TAIL = 0.45;
export const OPEN_SEA_BAND_MARK_LIFT = 0.16;
// Canvas: the band's course seams wander by up to this many whole world rows
// (the resident `seaContourRows` amplitude) on a contour periodic over the
// strip (SEA_SEAM_PERIOD), deepening from level at the haze over 96 rows.
const CANVAS_BAND_CONTOUR_ROWS = 14;
const CANVAS_BAND_CONTOUR_RAMP = 96;

/** Haze course depth (world px) at the horizon: 16, 20 or 24 with fog. */
export function openSeaHazeRows(fog) {
    return 16 + Math.round(clamp01(fog) * 2) * 4;
}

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

function seaSeamOctave(x, lx, salt) {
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

function css255(rgb01) {
    return rgb01.map(channel => Math.round(Math.max(0, Math.min(1, channel)) * 255));
}

function hexTo01(hex) {
    return hexRgb(hex).map(channel => channel / 255);
}

function colourTo01(value) {
    if (Array.isArray(value) && value.length >= 3) {
        return value.slice(0, 3).map(channel => (channel > 1 ? channel / 255 : channel));
    }
    if (typeof value !== 'string') return null;
    if (/^#[0-9a-f]{6}$/i.test(value)) return hexTo01(value);
    const match = value.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
    return match ? [Number(match[1]) / 255, Number(match[2]) / 255, Number(match[3]) / 255] : null;
}

/**
 * The sky colours the sea takes at the horizon, 0..1, as the sky plate paints
 * them on the resident path: `haze` (the plate's horizon course, which the
 * top haze courses meet) and `horizon` (the sky just above it, which the
 * reflection band and the Fresnel courses mirror). The band is the sky's
 * reflection as the path is the sun's (3.3 (d), orchestrator decision a): it
 * takes the far sea's sky (`grade.seaFar`), rose at golden hour, and the
 * painted horizon at night (`seaFresnelGate`), fading into the sea over four
 * courses; V6's cool rule holds the sea body below it.
 */
export function openSeaSky(atmosphere) {
    const palette = atmosphere?.sky?.palette;
    const grade = atmosphere?.lightGrade;
    const haze = colourTo01(palette?.haze)
        || colourTo01(grade?.horizonHaze)
        || colourTo01(palette?.horizon)
        || hexTo01('#8fb9cf');
    const horizon = colourTo01(palette?.horizon) || haze;
    const far = colourTo01(grade?.seaFar) || horizon;
    const gate = grade?.seaFresnelGate || 0;
    return { haze, horizon: horizon.map((v, i) => v + (far[i] - v) * gate) };
}

/**
 * 3.4 — the forecast squall: while the timeline's next knot is rain or storm,
 * one dark course patch drifts in from the upwind sea over the SQUALL_WINDOW
 * of transition progress that ends as the first rain falls (WeatherRenderer
 * starts its streaks once precipitation passes RAIN_START_PRECIPITATION), so
 * it approaches first and its leading edge reaches the island's upwind
 * vertex as the rain begins. The timeline's own future, so it is truthful;
 * its streak columns fall on the motion clock (frozen under reduced motion).
 * Null when there is none.
 */
export const SQUALL_HALF_WIDTH = 640;
const SQUALL_TRAVEL = 2600;
const SQUALL_STREAK_STEP_MS = 125;
const SQUALL_WINDOW = 0.15;
/**
 * The precipitation at which rain starts to fall on screen (WeatherRenderer's
 * streaks and wash, whatever the weather type), shared so the squall always
 * arrives before it.
 */
export const RAIN_START_PRECIPITATION = 0.02;

// Transition progress at which the first rain falls. Precipitation rises
// linearly in the progress from the dry knot before it, so its rate is
// precipitation / progress.
function squallFlipProgress(progress, precipitation) {
    if (!(progress > 0) || !(precipitation > 0)) return 0.5;
    return Math.min(0.5, RAIN_START_PRECIPITATION * progress / precipitation);
}

// The squall's approach phase in [0, 1) while the forecast squall is on the
// sea (0 as it appears, 1 as the first rain falls), or -1 when there is none.
function squallApproachPhase(weather) {
    const type = weather?.type || 'clear';
    const next = weather?.nextType || type;
    const progress = Number(weather?.transitionProgress);
    if (type === 'rain' || type === 'storm' || (next !== 'rain' && next !== 'storm')) return -1;
    const flip = squallFlipProgress(progress, Number(weather?.precipitation));
    // The approach may use the whole transition before the first rain.
    const span = Math.min(SQUALL_WINDOW, flip);
    if (!(progress >= flip - span && progress < flip)) return -1;
    return (progress - (flip - span)) / span;
}

/**
 * W6.4 — the weather is about to turn: true over exactly the window the
 * forecast squall crosses the sea (the timeline's next knot is rain or
 * storm and the first rain is minutes away), so the fauna that anticipate
 * it and the squall itself agree. A pure function of the timeline (V3).
 */
export function squallApproach(weather) {
    return squallApproachPhase(weather) >= 0;
}

/**
 * W6.7 — the distant shower's qualifying window, wider than the squall's:
 * while the island is still dry and the timeline turns to overcast, rain or
 * storm, from the start of that transition until the first rain falls (the
 * whole transition toward an overcast knot). A far column on the horizon,
 * never rain on the island. A pure function of the timeline (V3).
 */
export function distantShowerFront(weather) {
    const type = weather?.type || 'clear';
    const next = weather?.nextType || type;
    if (type === 'rain' || type === 'storm' || type === 'fog' || type === next) return false;
    if (next !== 'overcast' && next !== 'rain' && next !== 'storm') return false;
    const progress = Number(weather?.transitionProgress);
    if (!(progress >= 0)) return false;
    if (next === 'overcast') return progress < 1;
    return progress < squallFlipProgress(progress, Number(weather?.precipitation));
}

// E2-04 — showers on the sea while it rains: the squall's patch, kept on the
// sea once the rain falls (precipitation >= RAIN_START_PRECIPITATION) at
// SHOWER_STRENGTH of its courses (scaled down in light rain), carried
// downwind by the cloud courses' drift (`cloudCourseDrift`, the motion clock,
// so reduced motion holds it) across a loop SHOWER_MARGIN world px wider than
// the island and the patch on either side, so it wraps far off-frame; each
// pass crosses on its own seeded row within SHOWER_ROW_SPREAD of the
// island's middle. A pure function of the weather and the motion clock (V3).
export const SHOWER_STRENGTH = 0.6;
const SHOWER_MARGIN = 1400;
const SHOWER_ROW_SPREAD = 900;
const SHOWER_FULL_PRECIPITATION = 0.6;

function openSeaShower(weather, motionTimeMs) {
    const precipitation = Number(weather?.precipitation);
    if (!(precipitation >= RAIN_START_PRECIPITATION)) return null;
    const reach = MAP_SIZE * HALF_W + SQUALL_HALF_WIDTH + SHOWER_MARGIN;
    const span = reach * 2;
    const drift = cloudCourseDrift(motionTimeMs, weather);
    const along = (Number(drift?.x) || 0) + reach;
    const pass = Math.floor(along / span);
    return {
        x: Math.round(along - pass * span - reach),
        y: (MAP_SIZE - 1) * HALF_H + Math.round((hash2(pass, 17, 431) - 0.5) * SHOWER_ROW_SPREAD),
        halfWidth: SQUALL_HALF_WIDTH,
        strength: SHOWER_STRENGTH * Math.max(0.35, Math.min(1, precipitation / SHOWER_FULL_PRECIPITATION)),
        fall: (Math.floor((Number(motionTimeMs) || 0) / SQUALL_STREAK_STEP_MS) * 3) % 48,
    };
}

export function openSeaSquall(weather, motionTimeMs = 0) {
    const s = squallApproachPhase(weather);
    if (s < 0) return openSeaShower(weather, motionTimeMs);
    const windX = Number(weather?.windX);
    const sign = Number.isFinite(windX) && windX < 0 ? -1 : 1;
    const islandHalf = MAP_SIZE * HALF_W;
    const reach = islandHalf + SQUALL_HALF_WIDTH + SQUALL_TRAVEL * (1 - s);
    return {
        x: -sign * reach,
        y: (MAP_SIZE - 1) * HALF_H + TILE_HEIGHT * 4,
        halfWidth: SQUALL_HALF_WIDTH,
        // Builds from a first thin course to its full two as it nears.
        strength: Math.min(1, 0.4 + s),
        fall: (Math.floor((Number(motionTimeMs) || 0) / SQUALL_STREAK_STEP_MS) * 3) % 48,
    };
}

// The Canvas palette: the preimage of what the frame grade turns into the
// capped graded water (the same surface + preimage as the Canvas water mood
// layer), and the sky colours' preimage; `graded` keeps the finished colours
// the band and haze courses mix, as the resident composite mixes them.
function oceanPalette(atmosphere, postFx, mood, course) {
    const grade = atmosphere?.lightGrade || null;
    const sunBand = waterSunBandFor(atmosphere);
    const pre = [...OPEN_SEA_STOPS, SEA_TROUGH, FOAM_CREST].map((rgb) => {
        const c = waterSurfaceRgb(rgb.map(channel => channel / 255), mood, sunBand);
        return grade ? CanvasGrade.canvasWaterPreimage(c, grade, { postFx, sky: mood, course }) : c;
    });
    const sky = openSeaSky(atmosphere);
    const preimage = rgb => (grade ? CanvasGrade.canvasFramePreimage(rgb, grade, { postFx }) : rgb);
    return {
        water: pre.map(css255),
        haze: css255(preimage(sky.haze)),
        horizon: css255(preimage(sky.horizon)),
        graded: {
            water: pre.map(c => (grade ? CanvasGrade.canvasFrameGradeRgb(c, grade, { postFx }) : c)),
            haze: sky.haze,
            horizon: sky.horizon,
        },
        preimage,
    };
}

// The Canvas path's kind and strength (the resident pass resolves its own
// `u_glint`): gold near golden hour and under a low sun, pale by day, silver
// under the moon in clear air; none under heavy cloud. CanvasWaterState
// lays the path on the in-map water and the open sea alike.
export function canvasGlint(atmosphere) {
    const sky = atmosphere?.sky;
    const weather = atmosphere?.weather || {};
    const cover = clamp01(weather.cloudCover);
    const raining = weather.type === 'rain' || weather.type === 'storm';
    // LA-1, LA-1b, LA-4b — the same roads as the resident pass
    // (`sunRoadFor`, `moonRoadFor`).
    const road = sunRoadFor(sky?.sun, atmosphere?.lightGrade?.rake, cover, weather.fog);
    if (road) return road.strength > 0 ? { ...road, body: sky.sun } : null;
    const moonFill = clamp01(atmosphere?.lighting?.moonFill ?? sky?.moon?.fill);
    const moonRoad = moonRoadFor(sky?.moon, moonFill, cover, raining);
    return moonRoad ? { ...moonRoad, body: sky.moon } : null;
}

function oceanKey(atmosphere, postFx) {
    const mood = waterMoodFor(atmosphere);
    const fresnel = fresnelKey(mood, atmosphere?.lightGrade);
    const palette = oceanPalette(atmosphere, postFx, mood, SEA_FRESNEL_NEAR);
    const q = rgb => rgb.map(channel => channel >> 2).join('.');
    const hazeRows = openSeaHazeRows(atmosphere?.weather?.fog);
    return {
        palette,
        fresnel,
        coursePalettes: [],
        paletteFor: course => oceanPalette(atmosphere, postFx, mood, course),
        hazeRows,
        shades: new Map(),
        key: `${postFx ? 'p' : 'c'}|${palette.water.map(q).join(',')}|${q(palette.haze)}|${q(palette.horizon)}|${hazeRows}|${fresnel}`,
    };
}

function putRgb(data, o, rgb) {
    data[o] = rgb[0];
    data[o + 1] = rgb[1];
    data[o + 2] = rgb[2];
    data[o + 3] = 255;
}

// Course of the sky-reflection band `band` rows under the haze: four solid
// courses (OPEN_SEA_BAND_WEIGHTS; 4 and past = the sea), each handing to the
// next in a 2-row ordered seam; the last dithers out into the sea over
// OPEN_SEA_BAND_TAIL of its depth.
function bandCourse(band, order) {
    const n = OPEN_SEA_BAND_WEIGHTS.length;
    if (band >= OPEN_SEA_BAND_DEPTH) return n;
    const p = (band / OPEN_SEA_BAND_DEPTH) * n;
    let k = Math.floor(p);
    const seam = k > n - 1.5 ? OPEN_SEA_BAND_TAIL : 2 * n / OPEN_SEA_BAND_DEPTH;
    if (p - k > 1 - seam && (p - k - (1 - seam)) / seam > order) k += 1;
    return Math.min(k, n);
}

// The haze courses (OPEN_SEA_HAZE_WEIGHTS; 3 = none): solid, with a 1-row
// seam into the next.
function hazeCourse(j, rows, order) {
    const n = OPEN_SEA_HAZE_WEIGHTS.length;
    if (j >= rows) return n;
    const p = (j / rows) * n;
    let k = Math.floor(p);
    const seam = Math.min(1, n / rows);
    if (p - k > 1 - seam && (p - k - (1 - seam)) / seam > order) k += 1;
    return Math.min(k, n);
}

// Whole rows the band's course seams bend at world column x (periodic over
// the strip), two octaves of the seam lattice on their own salts.
let _bandContour = null;
function bandContourAt(x) {
    if (!_bandContour) {
        _bandContour = new Int8Array(SEA_SEAM_PERIOD);
        for (let i = 0; i < SEA_SEAM_PERIOD; i++) {
            const n = seaSeamOctave(i, SEA_SEAM_OCTAVES[0], 40) * 0.7 + seaSeamOctave(i, SEA_SEAM_OCTAVES[1], 41) * 0.3;
            _bandContour[i] = Math.floor((n - 0.5) * 2 * CANVAS_BAND_CONTOUR_ROWS + 0.5);
        }
    }
    return _bandContour[((Math.floor(x) % SEA_SEAM_PERIOD) + SEA_SEAM_PERIOD) % SEA_SEAM_PERIOD];
}

// The band course at world column `x`, `j` rows below the horizon: its first
// course continues under the haze, its seams bend on the contour.
function bandCourseAt(spec, x, j, order) {
    const under = j - spec.hazeRows;
    const band = Math.max(0, under) + Math.floor(bandContourAt(x) * Math.max(0, Math.min(1, under / CANVAS_BAND_CONTOUR_RAMP)) + 0.5);
    return bandCourse(band, order);
}

// An open-sea texel of stop `stop` (already lightened) on band course `bk`
// and haze course `hk`, as the composite shades it on the graded sea: the
// band mixes the sky's horizon colour in (held at HSL L <= 0.70), a marked
// texel (a cap, a crest) taking OPEN_SEA_BAND_MARK_LIFT more of it, then the
// haze courses; painted as the frame preimage. Memoized per bake.
function seaShade(spec, stop, bk, hk, marked, course) {
    const s = stop === 'crest' ? OPEN_SEA_STOPS.length + 1 : Math.max(0, Math.min(OPEN_SEA_STOPS.length, stop));
    const key = (((s * 8 + bk) * 4 + hk) * 2 + (marked ? 1 : 0)) * 4 + course;
    let out = spec.shades.get(key);
    if (out) return out;
    const { graded, preimage, water } = course === SEA_FRESNEL_NEAR ? spec.palette
        : (spec.coursePalettes[course] ||= spec.paletteFor(course));
    let w = OPEN_SEA_BAND_WEIGHTS[bk] ?? 0;
    if (marked && w > 0) w += OPEN_SEA_BAND_MARK_LIFT;
    const h = OPEN_SEA_HAZE_WEIGHTS[hk] ?? 0;
    if (w > 0 || h > 0) {
        let c = graded.water[s];
        if (w > 0) {
            c = c.map((channel, index) => channel + (graded.horizon[index] - channel) * w);
            const l = 0.5 * (Math.max(...c) + Math.min(...c));
            if (l > 0.70) c = c.map(channel => channel * 0.70 / l);
        }
        if (h > 0) c = c.map((channel, index) => channel + (graded.haze[index] - channel) * h);
        out = css255(preimage(c));
    } else {
        out = water[s];
    }
    spec.shades.set(key, out);
    return out;
}

// One Canvas horizon-strip texel: `i` the world column (periodic over the
// strip, SEA_SEAM_PERIOD), `j` the row below the horizon. Mirrors the
// resident shader's stop (seams bent by `seaSeamRowsAt`), band and haze
// rules.
function canvasSeaTexel(i, j, spec) {
    const order = bayer(i, j);
    const stop = openSeaStopAt(openSeaDepthAt(i, OCEAN_HORIZON_WORLD_Y + j), order);
    const course = spec.fresnel ? seaFresnelCourseAt(i, OCEAN_HORIZON_WORLD_Y + j) : SEA_FRESNEL_NEAR;
    return seaShade(spec, stop, bandCourseAt(spec, i, j, order), hazeCourse(j, spec.hazeRows, order), false, course);
}

function stripRowsFor(spec) {
    const rows = Math.max(OPEN_SEA_LIGHT_REACH + SEA_SEAM_ROWS, spec.hazeRows + OPEN_SEA_BAND_DEPTH + CANVAS_BAND_CONTOUR_ROWS) + 4;
    return spec.fresnel ? Math.max(rows, SEA_FRESNEL_Y[2] + SEA_FRESNEL_REACH - OCEAN_HORIZON_WORLD_Y) : rows;
}

// The horizon strip: every row whose stop or sky mix still varies, one seam
// period wide (the stop seams wander over it); below it the deepest stop.
// CanvasWaterState lays the 3.3 (a) body field and 3.4's sunlit course over
// it per chunk.
function bakeCanvasSea(state, spec) {
    const rows = stripRowsFor(spec);
    const canvas = state.strip ||= document.createElement('canvas');
    canvas.width = SEA_SEAM_PERIOD;
    canvas.height = rows;
    const image = new ImageData(SEA_SEAM_PERIOD, rows);
    for (let j = 0; j < rows; j++) {
        for (let i = 0; i < SEA_SEAM_PERIOD; i++) putRgb(image.data, (j * SEA_SEAM_PERIOD + i) * 4, canvasSeaTexel(i, j, spec));
    }
    canvas.getContext('2d').putImageData(image, 0, 0);
    state.stripRows = rows;
    state.spec = spec;
}

// World rect under the current transform (camera applied, no rotation).
function visibleWorldRect(ctx) {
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

function paintOcean(ctx, state, strip, deep, rect) {
    const top = OCEAN_HORIZON_WORLD_Y;
    const stripBottom = top + state.stripRows;
    const left = Math.floor(rect.x0) - 1;
    const right = Math.ceil(rect.x1) + 1;
    const bottom = Math.ceil(rect.y1) + 1;
    if (rect.y0 < stripBottom) {
        for (let x = Math.floor(left / SEA_SEAM_PERIOD) * SEA_SEAM_PERIOD; x < right; x += SEA_SEAM_PERIOD) {
            ctx.drawImage(strip, x, top);
        }
    }
    const deepTop = Math.max(stripBottom, Math.floor(rect.y0));
    if (bottom > deepTop) {
        ctx.fillStyle = `rgb(${deep[0]}, ${deep[1]}, ${deep[2]})`;
        ctx.fillRect(left, deepTop, right - left, bottom - deepTop);
    }
}

/**
 * The open sea on the 2D canvas (world space, camera transform applied) for
 * the Canvas and hybrid PostFx paths: the horizon strip (stops, haze courses,
 * the reflection band) and the deepest stop below it. Its marks (swell caps,
 * crests, cat's paws, the sunlit course, the sun/moon path) land over it with
 * the in-map water's (CanvasWaterState). Rebaked only when the quantized
 * palette or fog changes, at most about once a second outside weather flips.
 * On the resident path (`gpuGraded`) the composite paints the open sea, so
 * the backdrop keeps only the sky.
 */
export function drawOuterOcean(ctx, renderer, atmosphere, { gpuGraded = false } = {}) {
    if (gpuGraded) return;
    const view = visibleWorldRect(ctx);
    if (!view || view.y1 <= OCEAN_HORIZON_WORLD_Y) return;
    const state = renderer._outerOcean || (renderer._outerOcean = { key: '', bakedAt: -Infinity });
    const now = performance.now();
    const postFx = renderer?.postFx?.isActive?.() === true;
    const spec = oceanKey(atmosphere, postFx);
    const weatherKey = `${atmosphere?.weather?.type || 'clear'}|${postFx}`;
    const due = now - state.bakedAt >= OCEAN_REBAKE_MIN_MS || state.weatherKey !== weatherKey
        || state.spec?.fresnel !== spec.fresnel;
    if (!state.strip || (state.key !== spec.key && due)) {
        const started = performance.now();
        bakeCanvasSea(state, spec);
        state.key = spec.key;
        state.hazeRows = spec.hazeRows;
        state.weatherKey = weatherKey;
        state.bakedAt = now;
        state.bakeMs = performance.now() - started;
    }
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    paintOcean(ctx, state, state.strip, state.spec.palette.water[OPEN_SEA_DEEPEST], view);
    ctx.restore();
}

export function releaseOuterOcean(renderer) {
    // A paused mask read holds the old terrain. Drop both sides of the
    // upload even when this camera never needed the outer-ocean strip.
    releaseCoastMoodLayer(renderer._coastMoodLayer);
    renderer._coastMoodLayer = null;
    releaseMirrorAccentLayers(renderer._mirrorAccentLayers);
    renderer._mirrorAccentLayers = null;
    releaseTideOverlay(renderer._tideOverlay);
    renderer._tideOverlay = null;
    const state = renderer._outerOcean;
    if (!state) return;
    releaseCanvasBackingStore(state.strip);
    state.strip = null;
    state.key = '';
    state.spec = null;
}

/** The ocean bake's key (a mark colour cache follows it), or '' before it. */
export function canvasSeaKey(renderer) {
    return renderer?._outerOcean?.spec ? renderer._outerOcean.key : '';
}

/**
 * The colour (0xRRGGBB) of an open-sea texel at world (x, y) of stop `stop`
 * (after its marks' and the sunlit course's lightening), as the ocean bake
 * shades it: band and haze courses by row, a mark (`marked`) catching
 * OPEN_SEA_BAND_MARK_LIFT more of the sky. Memoized per bake; -1 before it.
 * `stop = 'crest'` selects the named FOAM_CREST for sparse night starlight,
 * through the same water grade, band and haze as numeric depth stops.
 */
export function canvasSeaMarkRgb(renderer, stop, x, y, marked, outer = true) {
    const state = renderer?._outerOcean;
    const spec = state?.spec;
    if (!spec) return -1;
    const j = y - OCEAN_HORIZON_WORLD_Y;
    let bk = OPEN_SEA_BAND_WEIGHTS.length;
    let hk = OPEN_SEA_HAZE_WEIGHTS.length;
    if (outer && j < state.stripRows) {
        const order = bayer(x, j);
        bk = bandCourseAt(spec, x, j, order);
        hk = hazeCourse(j, spec.hazeRows, order);
    }
    const course = spec.fresnel ? seaFresnelCourseAt(x, y) : SEA_FRESNEL_NEAR;
    const rgb = seaShade(spec, stop, bk, hk, marked, course);
    return (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
}

// ---------------------------------------------------------------------------
// W6.3 (spec 04 §5.6) — the real lunar tide's two coast effects, as runtime
// overlays over the one coast bake: no new bake pass, no overlay state in the
// coast artifact (it keeps only the bake's small `tideCourse` sample of the
// quay courses), and nothing at all while the tide is level. `atmosphere.lunarTide`
// (AtmosphereState) carries `level` (L, −2 … +2) and `sandbarExposed`
// (h ≤ −0.92).
//
// Quay wet course: `clamp(1 − L, 0, 3)` dark wet-stone rows on the quay faces
// (bank zones 2 dressed ashlar, 3 Harbor piles, 4 the Forge quay) above the
// waterline, where that water is the tide's (the sea and the Harbor: a
// depth cap above the lagoon's; never a river or a lagoon). The bake's own
// tideline row (foot.y − 1) is the level course (L = 0: one row), so the
// overlay paints only what the tide changes: at low water the rows it adds
// above that course (L = −1: one, L = −2: two), and at high water (L ≥ 1:
// none) the baked course itself, repainted with the dry face texel the bake
// laid directly above it (foot.y − 2). The waterline is the contact foot the
// bake encoded into the resident water field (`cycleOffset` 33 … 112, one
// base-three digit a texel: 1 = the first water row under a face), which the
// artifact already carries.
//
// Sandbar: one authored spit, the tombolo that joins the World Ash islet to
// the mainland across the shallow channel south of it, east of the mossy
// boulder baked on the mainland tongue, drawn only while the sandbar is
// exposed, on the sand and tideline ramps, every texel opaque, and only over
// open water: never a cell the terrain bake covered (`coast.covered`: a
// boulder, dock or foundation baked over the water) and never inside its
// `keepClear` boxes.
export const TIDE_WET_COURSE_ZONES = Object.freeze([2, 3, 4]);
const TIDE_BAKED_WET_ROWS = 1;
const TIDE_MAX_WET_ROWS = 3;
const TIDE_FOOT_CODE_MIN = 33;
const TIDE_FOOT_CODE_MAX = 32 + 80;
// Rows above a foot at which the face's bank zone is read (the bake reads it
// at the face's top; a dressed face is five or more rows).
const TIDE_ZONE_PROBE_ROWS = Object.freeze([4, 1, 7]);
const TIDE_LAYER_CHUNK_PX = 192;
const NO_TIDE_LAYERS = Object.freeze([]);

/** The quay wet course in rows for a tide level: clamp(1 − L, 0, 3). */
export function tideWetCourseRows(level) {
    const L = Math.max(-2, Math.min(2, Math.round(Number(level) || 0)));
    return Math.max(0, Math.min(TIDE_MAX_WET_ROWS, 1 - L));
}

function tileValueAtTexel(table, x, y) {
    const u = (y - 0.5) / TILE_HEIGHT + (x + 0.5) / TILE_WIDTH;
    const v = (y - 0.5) / TILE_HEIGHT - (x + 0.5) / TILE_WIDTH;
    const tx = Math.round(u);
    const ty = Math.round(v);
    if (tx < 0 || ty < 0 || tx >= MAP_SIZE || ty >= MAP_SIZE) return 0;
    return table[ty * MAP_SIZE + tx] || 0;
}

/**
 * The quay waterline: every contact-foot texel the bake encoded into the
 * water field's `cycleOffset` whose face is a quay (`TIDE_WET_COURSE_ZONES`),
 * `{ x, y, zone }` (y = the first water row under the face), sorted by x
 * then y. With the field's per-tile depth `caps`, only feet on tidal water
 * (a cap above LAGOON_CAP: the sea and the Harbor) count. Pure.
 */
export function quayWaterlineFeet(waterFields, bankZone, options) {
    return completeCoastWork(quayWaterlineFeetBands(waterFields, bankZone, options));
}

function* quayWaterlineFeetBands(waterFields, bankZone, { zones = TIDE_WET_COURSE_ZONES, caps = null } = {}) {
    const out = [];
    if (!waterFields?.cycleOffset || !bankZone) return out;
    const { cols, rows, x: originX, y: originY, cycleOffset } = waterFields;
    for (let r = 0; r < rows; r++) {
        if ((r & 3) === 0) yield;
        for (let c = 0; c < cols; c++) {
            const value = cycleOffset[r * cols + c];
            if (value < TIDE_FOOT_CODE_MIN || value > TIDE_FOOT_CODE_MAX) continue;
            let code = value - 32;
            for (let texel = 0; texel < 4; texel++, code = Math.floor(code / 3)) {
                if (code % 3 !== 1) continue;
                const x = originX + c * 2 + (texel & 1);
                const y = originY + r * 2 + (texel >> 1);
                if (caps && !(tileValueAtTexel(caps, x, y + 1) > LAGOON_CAP)) continue;
                let zone = 0;
                for (const rowsUp of TIDE_ZONE_PROBE_ROWS) {
                    zone = tileValueAtTexel(bankZone, x, y - rowsUp);
                    if (zone) break;
                }
                if (zones.includes(zone)) out.push({ x, y, zone });
            }
        }
    }
    return out.sort((a, b) => (a.x - b.x) || (a.y - b.y));
}

// A quay face's full height in rows by bank zone, as the bake lays it
// (paintBanks: `zone + 4`, the Forge quay its grounding profile's courses).
const FORGE_QUAY_ROWS = Object.values(BUILDING_GROUNDING_PROFILES).find(profile => profile?.quay?.rows)?.quay.rows ?? 8;
const TIDE_FACE_ROWS = Object.freeze({ 2: 6, 3: 7, 4: FORGE_QUAY_ROWS });

/**
 * The dry face texel the bake laid directly above a quay foot's wet course
 * (foot.y − 2): the bake's own `bankColour` at the face row above the
 * waterline course, faced from the coast field's gradient at the face's top
 * exactly as the bake faced it (`bankFaceFacing`). Without a field the face
 * reads mid-facing. Pure.
 */
export function quayDryStoneRgb(foot, field = null) {
    const rows = TIDE_FACE_ROWS[foot.zone] ?? TIDE_FACE_ROWS[2];
    const facing = typeof field?.signedDistanceAtWorld === 'function'
        ? bankFaceFacing(field, foot.x, foot.y - rows)
        : 1;
    return bankColour(TIDE_FACE_ROWS[foot.zone] ? foot.zone : 2, foot.x, rows - 2, rows, facing, false, GRASS);
}

/**
 * One bank face texel exactly as the bake paints it (`paintBanks` below any
 * quay ledge): zone, column x, face row of `height`, facing (0 lit, 1 mid,
 * 2 shade), the texel's world y and the ashlar macro plate (`grain`, null
 * unloaded). Summer, no snow. Pure.
 */
export function quayFaceRgb(zone, x, row, height, facing, { y = 0, grain = null } = {}) {
    return bankColour(zone, x, row, height, facing, false, GRASS, y, grain);
}

// The bake's own sample of every quay foot's two face rows (`tideCourse`):
// TIDE_COURSE_STRIDE bytes a foot, in `quayWaterlineFeet` order, the final
// terrain colour of the dry row (foot.y − 2, RGB) then of the wet course
// (foot.y − 1, RGB).
export const TIDE_COURSE_STRIDE = 6;
const TIDELINE_KEYS = new Set(TIDE.map(([r, g, b]) => (r << 16) | (g << 8) | b));

/**
 * Sample the quay courses for `feet` through `rgbAt(x, y)` (the final terrain
 * colour, `[r, g, b]`): `Uint8Array(feet.length * TIDE_COURSE_STRIDE)`. Pure.
 */
export function sampleTideCourse(feet, rgbAt) {
    const out = new Uint8Array((feet?.length || 0) * TIDE_COURSE_STRIDE);
    for (let i = 0; i < out.length / TIDE_COURSE_STRIDE; i++) {
        const { x, y } = feet[i];
        const dry = rgbAt(x, y - TIDE_BAKED_WET_ROWS - 1) || [0, 0, 0];
        const wet = rgbAt(x, y - TIDE_BAKED_WET_ROWS) || [0, 0, 0];
        out.set([dry[0], dry[1], dry[2], wet[0], wet[1], wet[2]], i * TIDE_COURSE_STRIDE);
    }
    return out;
}

/**
 * The quay-course texels a tide level changes over the bake: `{ x, y, rgb }`.
 * Low water (L < 0) adds rows TIDE_BAKED_WET_ROWS + 1 … `tideWetCourseRows`
 * above each foot on the tideline ramp's two wet-stone stops; high water
 * (L ≥ 1) repaints the baked wet course (foot.y − 1) with the dry face texel
 * directly above it (foot.y − 2), so no wet row shows; level water (L = 0)
 * changes nothing. With the bake's `course` sample (`sampleTideCourse`) the
 * dry texel is the baked one, and a foot whose wet course a structure or
 * prop covers (its sampled course off the tideline ramp: a Forge stair, a
 * pier deck, a baked boulder) is left alone at every level; without it the
 * dry texel is recomputed (`quayDryStoneRgb`). Pure.
 */
export function quayWetCourseTexels(feet, level, { field = null, course = null } = {}) {
    const L = Math.max(-2, Math.min(2, Math.round(Number(level) || 0)));
    const out = [];
    if (L === 0 || !Array.isArray(feet)) return out;
    const sampled = course instanceof Uint8Array && course.length === feet.length * TIDE_COURSE_STRIDE ? course : null;
    const intact = i => {
        if (!sampled) return true;
        const o = i * TIDE_COURSE_STRIDE + 3;
        return TIDELINE_KEYS.has((sampled[o] << 16) | (sampled[o + 1] << 8) | sampled[o + 2]);
    };
    if (L > 0) {
        for (let i = 0; i < feet.length; i++) {
            if (!intact(i)) continue;
            const foot = feet[i];
            const o = i * TIDE_COURSE_STRIDE;
            const rgb = sampled ? [sampled[o], sampled[o + 1], sampled[o + 2]] : quayDryStoneRgb(foot, field);
            out.push({ x: foot.x, y: foot.y - TIDE_BAKED_WET_ROWS, rgb, dry: true });
        }
        return out;
    }
    const rows = tideWetCourseRows(L);
    for (let i = 0; i < feet.length; i++) {
        if (!intact(i)) continue;
        const foot = feet[i];
        for (let k = TIDE_BAKED_WET_ROWS + 1; k <= rows; k++) {
            const y = foot.y - k;
            out.push({ x: foot.x, y, rgb: TIDE[hash2(foot.x, y, 977) < 0.35 ? 0 : 1] });
        }
    }
    return out;
}

// The authored spit, world px: a centre line from the mainland shore (south,
// rooted on its beach) to the islet's sand (north) across the open channel
// east of the mossy boulder (scenery DISTRICT_PROPS `veg.boulder.mossy.large`
// at tile 22, 10: world (384, 512), a 64 px sprite anchored at [32, 40]),
// its half-width wide at both roots and pinched at the waist. `keepClear`
// lists world boxes no sandbar texel may enter: that boulder's whole sprite
// box, so the bar can never lie on the rock whatever the bake covered.
export const WORLD_ASH_SANDBAR = Object.freeze({
    points: Object.freeze([
        Object.freeze([427, 522]),
        Object.freeze([431, 509]),
        Object.freeze([431, 497]),
        Object.freeze([435, 485]),
        Object.freeze([441, 471]),
    ]),
    rootHalfWidth: 7,
    waistHalfWidth: 4,
    // A slow swell in the half-width along the spit (texels), so its flanks
    // bulge and pinch like a drift bar rather than run ruler-straight.
    swell: 1,
    minWaterSd: 0.02,
    keepClear: Object.freeze([
        Object.freeze({ x0: 352, y0: 472, x1: 416, y1: 536 }),
    ]),
});

function sandbarDistance(x, y, points) {
    let best = Infinity;
    let bestT = 0;
    let length = 0;
    const segments = [];
    for (let k = 1; k < points.length; k++) {
        const [ax, ay] = points[k - 1];
        const [bx, by] = points[k];
        const len = Math.hypot(bx - ax, by - ay);
        segments.push({ ax, ay, dx: bx - ax, dy: by - ay, len, from: length });
        length += len;
    }
    for (const seg of segments) {
        const t = Math.max(0, Math.min(1, ((x - seg.ax) * seg.dx + (y - seg.ay) * seg.dy) / (seg.len * seg.len || 1)));
        const d = Math.hypot(x - (seg.ax + seg.dx * t), y - (seg.ay + seg.dy * t));
        if (d < best) {
            best = d;
            bestT = (seg.from + seg.len * t) / (length || 1);
        }
    }
    return { d: best, t: bestT };
}

/**
 * The sandbar's texels, `{ x, y, rgb }`, every one opaque and on the sand or
 * tideline ramp: SAND[1] body, a SAND[2] crest down the centre (solid, then
 * an ordered-dither seam), a SAND[0] rim, and on the south-facing lip a wet
 * tideline fleck.
 * `isWaterAt(x, y)` keeps it on the channel's open water; the shape's
 * `keepClear` boxes are never painted. Pure.
 */
export function worldAshSandbarTexels(isWaterAt = () => true, shape = WORLD_ASH_SANDBAR) {
    const { points, rootHalfWidth, waistHalfWidth } = shape;
    const keepClear = shape.keepClear || NO_TIDE_LAYERS;
    const cleared = (x, y) => keepClear.some(box => x >= box.x0 && x < box.x1 && y >= box.y0 && y < box.y1);
    const swell = Number(shape.swell) || 0;
    const halfWidthAt = t => waistHalfWidth + (rootHalfWidth - waistHalfWidth) * Math.pow(Math.abs(2 * t - 1), 1.5)
        + swell * Math.sin(t * Math.PI * 3 + 0.7) * Math.sin(t * Math.PI);
    const xs = points.map(p => p[0]);
    const ys = points.map(p => p[1]);
    const x0 = Math.floor(Math.min(...xs) - rootHalfWidth - 1);
    const x1 = Math.ceil(Math.max(...xs) + rootHalfWidth + 1);
    const y0 = Math.floor(Math.min(...ys) - rootHalfWidth - 1);
    const y1 = Math.ceil(Math.max(...ys) + rootHalfWidth + 1);
    const inside = (x, y) => {
        const { d, t } = sandbarDistance(x + 0.5, y + 0.5, points);
        const edge = halfWidthAt(t) + (hash2(x >> 1, y >> 1, 983) - 0.5) * (swell ? 1.8 : 1.2);
        return d <= edge ? { d, edge } : null;
    };
    const out = [];
    for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
            const hit = inside(x, y);
            if (!hit || cleared(x, y) || !isWaterAt(x, y)) continue;
            let rgb = SAND[1];
            if (!inside(x, y + 1)) rgb = hash2(x, y, 989) < 0.4 ? TIDE[2] : SAND[0];
            else if (hit.d >= hit.edge - 1) rgb = SAND[0];
            else if (hit.d <= hit.edge * 0.3 || (hit.d <= hit.edge * 0.5 && bayer(x, y) < 0.5)) rgb = SAND[2];
            out.push({ x, y, rgb });
        }
    }
    return out;
}

/**
 * The texels the tide adds this frame: `{ wet, sandbar }` (arrays of
 * `{ x, y, rgb }`). Both empty — and nothing read or allocated past the
 * test — while the tide is level (L = 0, sandbar shut) or the coast has not
 * baked.
 */
export function tideOverlayTexels(renderer, tide) {
    const level = Math.max(-2, Math.min(2, Math.round(Number(tide?.level) || 0)));
    const sandbar = tide?.sandbarExposed === true;
    if (level === 0 && !sandbar) return { wet: NO_TIDE_LAYERS, sandbar: NO_TIDE_LAYERS };
    const bake = renderer?._coastBake;
    const field = renderer?._coastField;
    if (!bake?.waterFields || !field?.bankZone) return { wet: NO_TIDE_LAYERS, sandbar: NO_TIDE_LAYERS };
    const feet = level === 0 ? NO_TIDE_LAYERS : quayWaterlineFeet(bake.waterFields, field.bankZone, { caps: field.caps || null });
    const minSd = WORLD_ASH_SANDBAR.minWaterSd;
    const coast = bake.coast;
    return {
        wet: quayWetCourseTexels(feet, level, { field, course: bake.tideCourse ?? null }),
        sandbar: sandbar && typeof field.signedDistanceAtWorld === 'function'
            ? worldAshSandbarTexels((x, y) => field.signedDistanceAtWorld(x + 0.5, y + 0.5) > minSd && !coastCellCovered(coast, x, y))
            : NO_TIDE_LAYERS,
    };
}

// True where the terrain bake covered the coast lattice cell under world
// texel (x, y) with a structure or a baked prop (a boulder, dock, pier deck
// or foundation laid over the water: `coast.covered`).
function coastCellCovered(coast, x, y) {
    const covered = coast?.covered;
    if (!covered) return false;
    const c = (x - coast.x) >> 1;
    const r = (y - coast.y) >> 1;
    if (c < 0 || r < 0 || c >= coast.cols || r >= coast.rows) return false;
    return covered[r * coast.cols + c] === 1;
}

function tideLayerCanvas(texels) {
    if (!texels.length || typeof document === 'undefined') return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const t of texels) {
        x0 = Math.min(x0, t.x); y0 = Math.min(y0, t.y);
        x1 = Math.max(x1, t.x); y1 = Math.max(y1, t.y);
    }
    const width = x1 - x0 + 1;
    const height = y1 - y0 + 1;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    const image = ctx.createImageData(width, height);
    for (const t of texels) {
        const o = ((t.y - y0) * width + (t.x - x0)) * 4;
        image.data[o] = t.rgb[0];
        image.data[o + 1] = t.rgb[1];
        image.data[o + 2] = t.rgb[2];
        image.data[o + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
    return { canvas, x: x0, y: y0, width, height };
}

function chunkTexels(texels) {
    const chunks = new Map();
    for (const t of texels) {
        const key = `${Math.floor(t.x / TIDE_LAYER_CHUNK_PX)},${Math.floor(t.y / TIDE_LAYER_CHUNK_PX)}`;
        if (!chunks.has(key)) chunks.set(key, []);
        chunks.get(key).push(t);
    }
    return [...chunks.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The tide's overlay layers for this frame, world px, cached on the renderer
 * per (water-field bake, level, sandbar): `{ id, kind: 'wet' | 'sandbar',
 * material, canvas, x, y, width, height, textureKey }`, the wet course split
 * into TIDE_LAYER_CHUNK_PX chunks so each culls on its own. The shared empty
 * array while the tide is level.
 */
export function tideOverlayLayers(renderer, tide) {
    const level = Math.max(-2, Math.min(2, Math.round(Number(tide?.level) || 0)));
    const sandbar = tide?.sandbarExposed === true;
    if (level === 0 && !sandbar) return NO_TIDE_LAYERS;
    const revision = renderer?._coastBake?.waterFields?.revision;
    if (!revision) return NO_TIDE_LAYERS;
    const key = `${revision}|L${level}|S${sandbar ? 1 : 0}`;
    if (renderer._tideOverlay?.key === key) return renderer._tideOverlay.layers;
    const texels = tideOverlayTexels(renderer, { level, sandbarExposed: sandbar });
    const layers = [];
    for (const [chunk, group] of chunkTexels(texels.wet)) {
        const layer = tideLayerCanvas(group);
        if (layer) layers.push({ ...layer, id: `tide-wet:${chunk}`, kind: 'wet', material: 'stone', textureKey: `tide-wet:${key}:${chunk}` });
    }
    const bar = tideLayerCanvas(texels.sandbar);
    if (bar) layers.push({ ...bar, id: 'tide-sandbar', kind: 'sandbar', material: 'earth', textureKey: `tide-sandbar:${key}` });
    releaseTideOverlay(renderer._tideOverlay);
    renderer._tideOverlay = { key, layers: Object.freeze(layers) };
    return renderer._tideOverlay.layers;
}
