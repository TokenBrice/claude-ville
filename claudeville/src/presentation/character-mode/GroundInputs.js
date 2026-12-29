// Lattice, surfaces and sampled inputs shared by the ground passes.

import { ART_RAMPS, TERRAIN_HAZE_COURSES } from '../../config/artPalette.js';
import { MAP_SIZE, TILE_WIDTH, TILE_HEIGHT } from '../../config/constants.js';
import { DISTRICT_PROPS, FOREST_FLOOR_REGIONS, WORLD_TREE } from '../../config/scenery.js';
import { COMMAND_QUEUE, REST_SEATS, TOWN_ROAD_ROUTES, YARD_MATERIALS } from '../../config/townPlan.js';
import { BUILDING_GROUNDING_PROFILES } from '../../config/buildingGrounding.js';
import {
    latticeHash, hasTerrainCellLuma, hasTerrainMacroLuma, readTerrainCellLuma, readTerrainMacroLuma, stoneFrame,
} from './TerrainTileset.js';
import { buildingCenterToWorld, tileToWorld } from './Projection.js';
import { TREE_SPRITES, treeSpriteKey } from './FoliageRenderer.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import { EAVE_REACH } from './GroundWeatherField.js';

export const GROUND_CLASS = Object.freeze({
    NONE: 0,
    GRASS: 1,
    DIRT: 2,
    ROAD: 3,
    PLAZA: 4,
    SAND: 5,
    WATER: 6,
});

// X-5 — the colour lattice is one decision per world px (the canvas was
// always 2560 px wide, so VRAM is unchanged); the published fields stay on
// the 2×1 grid every consumer (GroundWeatherField, FrostMelt's shade, the
// puddle courses, WorldFrameRenderer) reads.
export const GROUND_COLOR_TEXEL_W = 1;
export const GROUND_FIELD_TEXEL_W = 2;
export const COLOR_TEXEL_W = GROUND_COLOR_TEXEL_W;
export const FIELD_TEXEL_W = GROUND_FIELD_TEXEL_W;
export const HALF_W = TILE_WIDTH / 2;
export const HALF_H = TILE_HEIGHT / 2;

// Slicing: a yield at least every GROUND_BAND_ROWS rows and as soon as a
// slice has worked GROUND_SLICE_MS (the diamond's middle rows are the widest).
// Every pass checks the clock per row (or per tree, per decal batch), and the
// one-off setup steps (input grids, textures, occluders, the large planes,
// the crown field, the canvas upload) each end their own slice, so the
// longest measured slice stays within GROUND_SLICE_CAP_MS (`stats.maxSliceMs`)
// with a row's worth of headroom over the soft target.
export const GROUND_BAND_ROWS = 64;
export const GROUND_SLICE_MS = 5;
const GROUND_SLICE_CAP_MS = 9;
// The transient working-set ceiling of one base bake (the large typed
// planes it holds at once, accounted in `stats.peakBytes`).
export const GROUND_BAKE_BUDGET = Object.freeze({ bandRows: GROUND_BAND_ROWS, sliceMs: GROUND_SLICE_MS, sliceCapMs: GROUND_SLICE_CAP_MS, peakBytes: 56 * 1024 * 1024 });

// The coast's signed distance per texel, quantized to 1/256 tile (Int16);
// > 0 exactly where the distance is > 0 (written inline by the main loop).
// Texels outside the island diamond keep SD_UNVISITED.
export const SD_SCALE = 256;
export const SD_UNVISITED = -32768;

// The colour-lattice columns [SPAN[0], SPAN[1]] of row `row` that lie inside
// the island diamond (with a 2-texel margin; empty when SPAN[0] > SPAN[1]):
// every full-lattice pass skips the empty corners of the bounding box.
const SPAN = new Int32Array(2);
export function diamondSpan(row, cols, texelW = COLOR_TEXEL_W) {
    const N = MAP_SIZE;
    const sy = -HALF_H + row + 0.5;
    const x0 = -N * HALF_W;
    const sxLo = Math.max(-HALF_W - 2 * sy, 2 * sy - TILE_WIDTH * (N - 0.5));
    const sxHi = Math.min(HALF_W + 2 * sy, TILE_WIDTH * (N - 0.5) - 2 * sy);
    SPAN[0] = Math.max(0, Math.floor((sxLo - x0) / texelW) - 2);
    SPAN[1] = Math.min(cols - 1, Math.ceil((sxHi - x0) / texelW) + 2);
    return SPAN;
}

// The stop plane carries the ramp stop (bits 0–2) and two flags: the kerb
// row + 1 (bits 3–4) and a bake-owned footing face (bit 6, never snowed).
export const STOP_MASK = 7;
export const KERB_SHIFT = 3;
export const KERB_MASK = 3 << KERB_SHIFT;
export const FOOTING_FLAG = 64;
// W2.4 — the texel lies on an avenue's worn centre band (|t| <= WORN_HALF_ROWS
// rows, setts and plaza alike): the winter re-tone tramples its snow.
export const WORN_FLAG = 32;
// GW-1 — the texel was laid on the cool limestone ramp (`plazaCool`: the
// plaza's cool stones, the medallion's rays, the cool flag yards); the
// weather field gives it surface 9 so a wet step stays on its own ramp.
export const COOL_FLAG = 128;
export const GROUND_STOP_FLAGS = Object.freeze({ STOP_MASK, KERB_SHIFT, KERB_MASK, FOOTING: FOOTING_FLAG, COOL: COOL_FLAG, WORN: WORN_FLAG });

// ---- surfaces -------------------------------------------------------------

export const S_GRASS = 0;
export const S_SAND = 1;
export const S_DIRT = 2;
export const S_ROAD = 3;
export const S_PLAZA = 4;
export const S_FLAG = 5;
export const S_GRAVEL = 6;
export const S_CINDER = 7;
export const S_EARTH = 8;

const YARD_SURFACE_IDS = Object.freeze({ flag: S_FLAG, gravel: S_GRAVEL, cinder: S_CINDER, earth: S_EARTH });
// The flag yards laid in the cool limestone sibling (the Tavern's is warm).
const COOL_FLAG_YARDS = new Set(['archive', 'portal']);

export const hexRgb = (hex) => [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
];
export const mixRgb = (a, b, t) => [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
];
export const ramp = (key) => ART_RAMPS[key].map(hexRgb);

export const GRASS = ramp('grass');
export const DIRT = ramp('dirt');
export const ROAD = ramp('road');
export const PLAZA = ramp('plaza');
export const PLAZA_COOL = ramp('plazaCool');
export const CINDER = ramp('cinder');
export const SAND = ramp('sand');
export const FOLIAGE = ramp('foliage');
const SUN = ramp('foliageSun');
// Grass drift ramps derived from C1 (same value ladder, shifted hue): dry
// grass leans toward the earth ramp, lush grass toward the sage foliage,
// spring's fresh flush one step toward the sunlit foliage's yellow-green.
// W2.4 (spec 02 §2.6.5) — one such turf set per season ramp on the shared
// grass value ladder: summer and autumn keep `grass`, winter lies on the
// dormant straw `grassDormant`, spring on `grassSpring` once the blossom is
// out (before it, half the meadow in patches: `groundTurfFor`).
function turfSet(base) {
    const derive = (fn) => Object.freeze(base.map(fn));
    return Object.freeze({
        grass: Object.freeze(base),
        dry: derive((c, i) => mixRgb(c, DIRT[Math.max(0, i - 1)], 0.18)),
        lush: derive((c, i) => mixRgb(c, FOLIAGE[Math.min(4, i + 1)], 0.18)),
        fresh: derive((c, i) => mixRgb(c, SUN[Math.min(SUN.length - 1, i + 3)], 0.3)),
    });
}
export const GROUND_TURF = Object.freeze({
    summer: turfSet(GRASS),
    dormant: turfSet(ramp('grassDormant')),
    spring: turfSet(ramp('grassSpring')),
});
// The world-anchored patch field (3–4 tile patches) of the meadow already on
// spring turf before the blossom, its threshold (0.54: half the island's
// area, measured over the map) and the seam's dither reach.
const TURF_BUD_ON = 0.54;
const TURF_BUD_SEAM = 0.06;
const budGrid = () => subGrid('bud', (tx, ty) => vnoise(tx / 3.4, ty / 3.4, 1331));

/**
 * W2.4 — the turf a base bake lays (spec 02 §2.6.5): `{ primary, alt, bud }`
 * of GROUND_TURF sets. Winter is dormant, spring with the blossom out (or no
 * stage) spring, summer and autumn summer; a spring before the blossom lays
 * summer turf with `alt` spring on the patches `turfAt` picks (half the
 * meadow, step-snapped: every texel on one of the two ramps).
 */
export function groundTurfFor(season, phenology = null) {
    if (season === 'winter') return Object.freeze({ primary: GROUND_TURF.dormant, alt: null, bud: null });
    if (season === 'spring' && !(phenology?.blossom ?? true)) {
        return Object.freeze({ primary: GROUND_TURF.summer, alt: GROUND_TURF.spring, bud: budGrid() });
    }
    return Object.freeze({ primary: season === 'spring' ? GROUND_TURF.spring : GROUND_TURF.summer, alt: null, bud: null });
}

// The turf set at tile (tx, ty), texel (col, row): `primary`, or `alt` on
// the bud patches (a 2x2 Bayer seam within TURF_BUD_SEAM of their edge).
export function turfAt(turf, tx, ty, col, row) {
    if (!turf.alt) return turf.primary;
    const n = subSample(turf.bud, tx, ty);
    const d = n - TURF_BUD_ON;
    const seam = d < TURF_BUD_SEAM && d > -TURF_BUD_SEAM ? BAYER[(row & 1) * 2 + (col & 1)] * 0.16 : 0;
    return d + seam < 0 ? turf.alt : turf.primary;
}
// The turf at the texel (col, row) of a bake whose lattice starts at (x0, y0).
export function turfAtTexel(turf, x0, y0, col, row) {
    if (!turf.alt) return turf.primary;
    const sx = x0 + col + 0.5;
    const sy = y0 + row + 0.5;
    return turfAt(turf, sx / TILE_WIDTH + sy / TILE_HEIGHT, sy / TILE_HEIGHT - sx / TILE_WIDTH, col, row);
}
// The terrain cache's far-row haze (IsometricRenderer
// `_bakeAtmosphericPerspective`): six flat courses, far apex first, each
// multiplied over the baked ground (half-strength cool tint toward white),
// so no land texel keeps its raw ramp colour. Exported so the cache-matching
// palette steps below can name the colours the cache really holds.
export { TERRAIN_HAZE_COURSES };
// W6.11 — the grass gust course's palette step: [from, to] pairs, a grass
// ramp's stop 3 (the verge stems and the meadow's upper course) to its stop
// 4, under each haze course (the canvas multiply rounds a·h/255). The GPU
// scene and the Canvas overlay match `from` exactly on the terrain cache and
// write `to`, so a lifted texel keeps its row's haze. W2.4 (R10) — every
// season's turf ramps (summer, dormant, spring × grass, dry, lush), summer's
// first so its pairs keep their indices.
const hazed = (rgb, h) => Object.freeze(rgb.map((c, i) => Math.round(c * h[i] / 255)));
export const GRASS_GUST_RAMPS = Object.freeze([GROUND_TURF.summer, GROUND_TURF.dormant, GROUND_TURF.spring]
    .flatMap((t) => [t.grass, t.dry, t.lush]));
export const GRASS_GUST_STOPS = Object.freeze(GRASS_GUST_RAMPS.flatMap((r) => TERRAIN_HAZE_COURSES
    .map((h) => Object.freeze([hazed(r[3], h), hazed(r[4], h)])))
    .filter((pair, i, all) => all.findIndex(other => other[0].join() === pair[0].join()) === i));

// Every colour a base bake's texel can take: the stone and soil ramps plus
// its turf (`groundTurfFor`).
export function rampTableFor(turf) {
    const alt = turf.alt || turf.primary;
    return [turf.primary.grass, turf.primary.dry, turf.primary.lush, SAND, DIRT, ROAD, PLAZA, PLAZA_COOL, CINDER, alt.grass, alt.dry, alt.lush];
}

// Per surface: ramp, texture set (soft grounds only), ramp offset (steps),
// texture contrast, published class. W1.1 — grass no longer reads a drawing
// (its stop is the macro sweep's), and laid stone is built from units.
export const SURFACES = [
    /* grass  */ { ramp: GRASS, tex: null, offset: 0, contrast: 0, cls: GROUND_CLASS.GRASS },
    /* sand   */ { ramp: SAND, tex: 'sand', offset: -0.2, contrast: 0.8, cls: GROUND_CLASS.SAND },
    /* dirt   */ { ramp: DIRT, tex: 'dirt', offset: 0, contrast: 1.0, cls: GROUND_CLASS.DIRT },
    /* road   */ { ramp: ROAD, tex: null, offset: 0, contrast: 0, cls: GROUND_CLASS.ROAD },
    /* plaza  */ { ramp: PLAZA, tex: null, offset: 0, contrast: 0, cls: GROUND_CLASS.PLAZA },
    /* flag   */ { ramp: PLAZA_COOL, tex: null, offset: 0, contrast: 0, cls: GROUND_CLASS.PLAZA },
    /* gravel */ { ramp: ROAD, tex: null, offset: 0, contrast: 0, cls: GROUND_CLASS.ROAD },
    /* cinder */ { ramp: CINDER, tex: null, offset: 0, contrast: 0, cls: GROUND_CLASS.DIRT },
    /* earth  */ { ramp: DIRT, tex: 'earth', offset: 0.3, contrast: 0.95, cls: GROUND_CLASS.DIRT },
];

export const isPavingSurface = (s) => s === S_ROAD || s === S_PLAZA || s === S_FLAG || s === S_GRAVEL;

// The avenue's worn centre line (|t| rows from the route's axis).
export const WORN_HALF_ROWS = 5.6;

// Texture sources: full-class cells of the land Wang sheets (cell 0 = all
// lower class, 15 = all upper class). Colours are discarded; only the
// luminance drawing is kept and re-toned onto the ramps. Only the soft
// grounds read a drawing since W1.1: dirt, the yard earth (the loam drawing
// mirrored, a period of its own beside the dirt paths), sand with a second
// period, and marsh reed in place of sand on freshwater (river and lagoon)
// banks. Trailing source fields are transforms, applied in order: 'mirror'
// flips the drawing, 'destripe' strips the full-length row and column lines
// the tileset model rolls into organic ground (a cell repeats every tile, so
// such a line draws the tile grid across a whole district).
export const TEXTURE_SOURCES = Object.freeze({
    dirt: [['terrain.grass-dirt', 15]],
    earth: [['terrain.grass-dirt', 15, 'mirror']],
    sand: [['terrain.grass-shore', 15], ['terrain.sand-alt', 15, 'destripe']],
    marsh: [['terrain.marsh-reed', 15, 'destripe']],
});
// Pass 1 (P1-A) — seamless 128×128 (4×4 tile period) NB3 macro-grain plates.
// Soft grounds prefer these at 4-tile period (falling back to TEXTURE_SOURCES
// if unloaded); meadow grass and stone BODY texels take subtle zero-mean grain.
export const MACRO_GRAIN_SOURCES = Object.freeze({
    meadow: 'terrain.grain.meadow',
    dirt: 'terrain.grain.dirt',
    sand: 'terrain.grain.sand',
    marsh: 'terrain.grain.marsh',
    cobble: 'terrain.grain.cobble',
    plaza: 'terrain.grain.plaza',
    // Phase 2-B — dressed-ashlar face grain for the terrace retaining walls.
    ashlar: 'terrain.grain.ashlar',
});
const STONE_Z_CLIP = 2.4;

// ---- tile codes and layer membership --------------------------------------

// Sand and water are not tile layers: both come from the coast field.
const T_GRASS = 0;
const T_DIRT = 1;
const T_ROAD = 2;
const T_PLAZA = 3;
const T_YARD = 4;
const T_YARD_PAVED = 5;
const T_AVENUE = 6;

const M_DIRT = 1;
export const M_YARD = 2;
export const M_ROAD = 4;
export const M_PLAZA = 8;

// W1.1 — avenues and the plaza meet the grass at a kerb (no earth shoulder);
// lanes and docks keep theirs.
export const TILE_MASK = [
    /* grass */ 0,
    /* dirt  */ M_DIRT,
    /* road (lane, dock) */ M_DIRT | M_ROAD,
    /* plaza */ M_ROAD | M_PLAZA,
    /* yard  */ M_YARD,
    /* paved yard */ M_ROAD | M_YARD,
    /* avenue */ M_ROAD,
];

// Ordered layers: later wins. `amp` is the organic edge offset (tiles of
// membership), `jitter` a per-texel offset, `thr` the threshold. Paved yards
// also count as road, so stone meets stone without an earth seam; a yard's
// own edge is laid true when it is paved (`pavedAmp`).
export const LAYERS = [
    { bit: M_DIRT, thr: 0.47, amp: 0.15, jitter: 0.025, surface: S_DIRT },
    { bit: M_ROAD, thr: 0.48, amp: 0.03, jitter: 0, surface: S_ROAD },
    { bit: M_YARD, thr: 0.5, amp: 0.12, jitter: 0.025, pavedAmp: 0.03, surface: -1 },
    { bit: M_PLAZA, thr: 0.5, amp: 0.02, jitter: 0, surface: S_PLAZA },
];
export const ROAD_THR = LAYERS[1].thr;

// District drift anchors (4.7/3.2): warmth > 0 dries the grass toward earth,
// < 0 cools it toward sage; value shifts ramp steps. Gaussian, ~6-tile reach.
const DISTRICT_DRIFT = Object.freeze({
    forge: { warm: 0.75, value: 0.1 },
    mine: { warm: 0.6, value: 0 },
    taskboard: { warm: 0.4, value: 0.1 },
    command: { warm: 0.15, value: 0.15 },
    harbor: { warm: 0.3, value: 0.1 },
    archive: { warm: -0.6, value: -0.1 },
    tavern: { warm: -0.35, value: 0 },
    portal: { warm: -0.5, value: -0.2 },
    watchtower: { warm: -0.3, value: -0.1 },
});

export const BAYER = [0, 2, 3, 1].map(v => v / 4 - 0.375);

// ---- noise ----------------------------------------------------------------

export const hash2 = latticeHash;

export function vnoise(x, y, s) {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const fx = x - xi;
    const fy = y - yi;
    const u = fx * fx * (3 - 2 * fx);
    const v = fy * fy * (3 - 2 * fy);
    const a = hash2(xi, yi, s);
    const b = hash2(xi + 1, yi, s);
    const c = hash2(xi, yi + 1, s);
    const d = hash2(xi + 1, yi + 1, s);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

export const fbm = (x, y, s) => 0.62 * vnoise(x * 1.1, y * 1.1, s) + 0.38 * vnoise(x * 2.9, y * 2.9, s + 7);

// Smooth static fields sampled SUB_PER_TILE times per tile (from tile −1)
// and read bilinearly: the 1×1 lattice never pays a value noise per texel
// for a field that varies over tiles.
const SUB_PER_TILE = 4;
const SUB_N = (MAP_SIZE + 2) * SUB_PER_TILE + 1;
const subGrids = new Map();
function subGrid(id, fn) {
    let grid = subGrids.get(id);
    if (grid) return grid;
    grid = new Float32Array(SUB_N * SUB_N);
    for (let j = 0; j < SUB_N; j++) {
        const ty = -1 + j / SUB_PER_TILE;
        for (let i = 0; i < SUB_N; i++) grid[j * SUB_N + i] = fn(-1 + i / SUB_PER_TILE, ty);
    }
    subGrids.set(id, grid);
    return grid;
}
export function subSample(grid, tx, ty) {
    let gx = (tx + 1) * SUB_PER_TILE;
    let gy = (ty + 1) * SUB_PER_TILE;
    if (gx < 0) gx = 0; else if (gx > SUB_N - 1.001) gx = SUB_N - 1.001;
    if (gy < 0) gy = 0; else if (gy > SUB_N - 1.001) gy = SUB_N - 1.001;
    const xi = gx | 0;
    const yi = gy | 0;
    const fx = gx - xi;
    const fy = gy - yi;
    const i = yi * SUB_N + xi;
    const top = grid[i] + (grid[i + 1] - grid[i]) * fx;
    const bottom = grid[i + SUB_N] + (grid[i + SUB_N + 1] - grid[i + SUB_N]) * fx;
    return top + (bottom - top) * fy;
}
// 2.6 — the meadow's macro sweeps: broad flat sun and shade patches of 3–5
// tiles (the drift's own 0.5 share is added per texel).
export const sweepGrid = () => subGrid('sweep', (tx, ty) => 1.6 * (vnoise(tx / 4.2, ty / 4.2, 61) - 0.5)
    + 0.8 * (vnoise(tx / 1.9 + 11, ty / 1.9, 62) - 0.5));
export const sandWidthGrid = () => subGrid('sand', (tx, ty) => vnoise(tx / 2.6, ty / 2.6, 21));
export const seasonPatchGrid = (salt) => subGrid(`season${salt}`, (tx, ty) => vnoise(tx / 2.6, ty / 2.6, salt));

// 1D runs along screen x (row-independent, so a joint across a kerb is one
// vertical line): bit 0 marks a run's first px, bit 1 the run's parity.
const runCache = new Map();
export function runs(id, min, max, salt) {
    let marks = runCache.get(id);
    if (marks) return marks;
    const cols = MAP_SIZE * TILE_WIDTH;
    marks = new Uint8Array(cols + 16);
    let x = Math.floor(hash2(salt, 3, 7) * max);
    for (let k = 0; x < marks.length; k++) {
        const len = min + Math.floor(hash2(k, salt, 11) * (max - min + 1));
        for (let j = 0; j < len && x + j < marks.length; j++) marks[x + j] = (j === 0 ? 1 : 0) | ((k & 1) << 1);
        x += len;
    }
    runCache.set(id, marks);
    return marks;
}
// Kerb blocks of 6 or 8 px. GroundDecals uses the same runs for path and dune edges.
export const kerbBlocks = () => runs('kerb', 6, 8, 1601);

// ---- inputs ---------------------------------------------------------------

export function buildTileGrid(r) {
    const N = MAP_SIZE;
    const code = new Uint8Array(N * N);
    const yardSurface = new Uint8Array(N * N);
    const yardCool = new Uint8Array(N * N);
    // W1.1 — avenue tiles end at a kerb. `renderer.avenueTiles` when the
    // renderer publishes it; until then the paved set less the tiles whose
    // authored route material is a lane or a dock.
    const avenueSet = r.avenueTiles instanceof Set ? r.avenueTiles : null;
    const material = r.roadMaterialTiles instanceof Map ? r.roadMaterialTiles : null;
    const avenue = (key) => (avenueSet ? avenueSet.has(key)
        : !(material && (material.get(key) === 'lane' || material.get(key) === 'dock')));
    for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
            const key = `${x},${y}`;
            const i = y * N + x;
            const bridge = r.bridgeTiles?.has(key);
            // The frontage apron is the yard even where a route crosses it.
            const yardType = r.yardTiles?.get(key);
            const yard = yardType ? YARD_MATERIALS[yardType] : null;
            let c = T_GRASS;
            if (r.townSquareTiles?.has(key)) c = T_PLAZA;
            else if (yard) c = yard.paved ? T_YARD_PAVED : T_YARD;
            else if (r.mainAvenueTiles?.has(key) || bridge) c = avenue(key) ? T_AVENUE : T_ROAD;
            else if (r.dirtPathTiles?.has(key) || r.pathTiles?.has(key)) c = T_DIRT;
            code[i] = c;
            if (yard) {
                yardSurface[i] = YARD_SURFACE_IDS[yard.surface] ?? S_EARTH;
                yardCool[i] = COOL_FLAG_YARDS.has(yardType) ? 1 : 0;
            }
        }
    }
    return { code, yardSurface, yardCool };
}

// Quiet ground behind the reading desks, petitioners and beer garden. Use
// standing places from the plan, never live bodies. One ring of neighbours
// feathers the change into the road, with no hard edge around a tile.
function markFrontage(grid, { tileX, tileY }) {
    for (let y = Math.ceil(tileY - 1); y <= tileY + 1; y++) {
        for (let x = Math.ceil(tileX - 1); x <= tileX + 1; x++) {
            if (x < 0 || y < 0 || x >= MAP_SIZE || y >= MAP_SIZE) continue;
            const i = y * MAP_SIZE + x;
            grid[i] = Math.max(grid[i], 1 - 0.4 * ((x - tileX) ** 2 + (y - tileY) ** 2));
        }
    }
}

// Macro value and warmth drift sampled at tile centres (bilinear per texel),
// plus the forest-floor weight (0 outside FOREST_FLOOR_REGIONS, 1 a third of
// the way in) that darkens the woods' grass by FOREST_FLOOR_STEP (5.4).
export function buildDriftGrid(r) {
    const N = MAP_SIZE;
    const value = new Float32Array(N * N);
    const warm = new Float32Array(N * N);
    const forest = new Float32Array(N * N);
    const frontage = new Float32Array(N * N);
    const anchors = [];
    for (const b of r.world?.buildings?.values?.() || []) {
        const drift = DISTRICT_DRIFT[b.type];
        if (!drift) continue;
        anchors.push({ x: b.position.tileX + b.width / 2 - 0.5, y: b.position.tileY + b.height / 2 - 0.5, ...drift });
        if (b.type !== 'archive' && b.type !== 'command' && b.type !== 'tavern') continue;
        for (const tile of b.visitTiles || []) markFrontage(frontage, tile);
        if (b.type === 'command') {
            for (const tile of COMMAND_QUEUE.slots) markFrontage(frontage, tile);
        } else if (b.type === 'tavern') {
            for (const seat of REST_SEATS) if (seat.building === 'tavern') markFrontage(frontage, seat);
        }
    }
    for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
            let v = (vnoise(x / 6.5, y / 6.5, 3) - 0.5) * 1.58 + (vnoise(x / 2.4 + 19, y / 2.4 + 7, 5) - 0.5) * 0.78;
            let w = (vnoise(x / 7.5 + 40, y / 7.5, 9) - 0.5) * 1.28;
            for (const a of anchors) {
                const d2 = ((x - a.x) ** 2 + (y - a.y) ** 2) / 36;
                if (d2 > 4) continue;
                const g = Math.exp(-d2);
                v += a.value * g;
                w += a.warm * g;
            }
            let f = 0;
            for (const region of FOREST_FLOOR_REGIONS) {
                const dx = (x + 0.5 - region.centerX) / region.radiusX;
                const dy = (y + 0.5 - region.centerY) / region.radiusY;
                const d = dx * dx + dy * dy;
                if (d >= 1) continue;
                const s = (1 - d) * (region.strength ?? 1);
                v -= 0.45 * s;
                w -= 0.7 * s;
                f = Math.max(f, Math.min(1, (1 - d) * 3));
            }
            value[y * N + x] = v;
            warm[y * N + x] = w;
            forest[y * N + x] = f;
        }
    }
    return { value, warm, forest, frontage };
}

// Bilinear read of a tile-centre grid at fractional tile (tx, ty).
export function bilin(grid, tx, ty) {
    const N = MAP_SIZE;
    let ix = Math.floor(tx);
    let iy = Math.floor(ty);
    const fx = tx - ix;
    const fy = ty - iy;
    const x0 = ix < 0 ? 0 : ix >= N ? N - 1 : ix;
    const y0 = iy < 0 ? 0 : iy >= N ? N - 1 : iy;
    ix += 1;
    iy += 1;
    const x1 = ix < 0 ? 0 : ix >= N ? N - 1 : ix;
    const y1 = iy < 0 ? 0 : iy >= N ? N - 1 : iy;
    return (grid[y0 * N + x0] * (1 - fx) + grid[y0 * N + x1] * fx) * (1 - fy)
        + (grid[y1 * N + x0] * (1 - fx) + grid[y1 * N + x1] * fx) * fy;
}

// A generator: a cold cell read (the sheet's first decode and readback) runs
// in a slice of its own.
export function* readTextures(r, due = () => false) {
    const out = {};
    const assets = r.assets;
    for (const [name, sources] of Object.entries(TEXTURE_SOURCES)) {
        const list = [];
        for (const [id, cell, ...transforms] of sources) {
            const image = assets?.get?.(id, { request: false }) ?? null;
            if (image && !hasTerrainCellLuma(image, cell)) yield;
            let luma = image ? readTerrainCellLuma(image, cell) : null;
            if (due()) yield;
            if (!luma) continue;
            for (const transform of transforms) luma = TEXTURE_TRANSFORMS[transform](luma);
            list.push(clipTexture(luma));
        }
        if (!list.length) list.push(proceduralTexture(name.length * 17));
        out[name] = list;
    }
    const macro = {};
    for (const [name, id] of Object.entries(MACRO_GRAIN_SOURCES)) {
        const image = assets?.get?.(id, { request: false }) ?? null;
        if (image && !hasTerrainMacroLuma(image)) yield;
        const luma = image ? readTerrainMacroLuma(image) : null;
        if (due()) yield;
        const limit = name === 'cobble' || name === 'plaza' || name === 'ashlar' ? STONE_Z_CLIP : Z_CLIP;
        macro[name] = luma ? clipTexture(luma, limit) : null;
    }
    out.macro = macro;
    return out;
}

// Removes each column's and row's mean (the separable stripe component) and
// re-normalises to unit deviation: a line running the whole cell goes, the
// 2D grain around it stays.
function destripeTexture(t) {
    const colMean = new Float32Array(32);
    const rowMean = new Float32Array(32);
    for (let v = 0; v < 32; v++) {
        for (let u = 0; u < 32; u++) {
            colMean[u] += t[v * 32 + u] / 32;
            rowMean[v] += t[v * 32 + u] / 32;
        }
    }
    const out = new Float32Array(t.length);
    let variance = 0;
    for (let v = 0; v < 32; v++) {
        for (let u = 0; u < 32; u++) {
            const z = t[v * 32 + u] - colMean[u] - rowMean[v];
            out[v * 32 + u] = z;
            variance += z * z;
        }
    }
    const sd = Math.sqrt(Math.max(1e-6, variance / out.length));
    for (let i = 0; i < out.length; i++) out[i] /= sd;
    return out;
}

// Punch-through guard: a drawing's sparse highlights or joints past ±Z_CLIP
// deviations would land two ramp stops off the surface and sparkle; clip
// them so grain stays grain.
const Z_CLIP = 1.8;
function clipTexture(t, limit = Z_CLIP) {
    return Float32Array.from(t, (z) => (z > limit ? limit : z < -limit ? -limit : z));
}

// Horizontal mirror of a 32x32 luminance texture: a new period from the same
// authored drawing.
function mirrorTexture(t) {
    const out = new Float32Array(t.length);
    for (let v = 0; v < 32; v++) {
        for (let u = 0; u < 32; u++) out[v * 32 + u] = t[v * 32 + (31 - u)];
    }
    return out;
}

const TEXTURE_TRANSFORMS = Object.freeze({ mirror: mirrorTexture, destripe: destripeTexture });

// No-assets fallback: a z-scored value-noise texture that tiles at 32.
function proceduralTexture(seed) {
    const t = new Float32Array(32 * 32);
    for (let v = 0; v < 32; v++) {
        for (let u = 0; u < 32; u++) {
            const n = 0.6 * vnoise(u / 4, v / 4, seed) + 0.4 * hash2(u, v, seed + 1);
            t[v * 32 + u] = (n - 0.5) * 3;
        }
    }
    return t;
}

// ---- W1.1 avenue frames ----------------------------------------------------

// Every authored route segment as a lattice frame for its setts: tile-space
// start (on the route's true centre line: a 2-wide brush is centred half a
// tile off its polyline), unit direction, cumulative length (so courses run
// on across a bend), the lip faces, and whether it is an avenue (worn
// centre line) or a civic arm (segmental fan courses). Static.
const FAN_ROUTES = new Set(['civic-west-arm', 'civic-east-arm']);
export const ROAD_FRAME_REACH = 1.6;
let roadFrames = null;
export function getRoadFrames() {
    if (roadFrames) return roadFrames;
    const N = MAP_SIZE;
    const segs = [];
    for (const route of TOWN_ROAD_ROUTES) {
        const width = Math.max(1, route.width || 1);
        const off = (-Math.floor((width - 1) / 2) + Math.floor(width / 2)) / 2;
        const points = route.points || [];
        let s0 = 0;
        for (let i = 0; i < points.length - 1; i++) {
            const ax = points[i][0] + off;
            const ay = points[i][1] + off;
            const bx = points[i + 1][0] + off;
            const by = points[i + 1][1] + off;
            const len = Math.hypot(bx - ax, by - ay);
            if (len < 1e-6) continue;
            const du = (bx - ax) / len;
            const dv = (by - ay) / len;
            segs.push({ ax, ay, du, dv, len, s0, avenue: route.material === 'avenue', fan: FAN_ROUTES.has(route.id), frame: stoneFrame(du, dv) });
            s0 += len;
        }
    }
    // Up to three nearest segments per tile, refined per texel.
    const cand = new Int16Array(N * N * 3).fill(-1);
    const dist = [0, 0, 0];
    for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
            const base = (y * N + x) * 3;
            dist[0] = dist[1] = dist[2] = Infinity;
            segs.forEach((s, k) => {
                const d = segDistance(s, x, y);
                if (d > ROAD_FRAME_REACH + 0.75) return;
                for (let j = 0; j < 3; j++) {
                    if (d < dist[j]) {
                        for (let m = 2; m > j; m--) { dist[m] = dist[m - 1]; cand[base + m] = cand[base + m - 1]; }
                        dist[j] = d;
                        cand[base + j] = k;
                        break;
                    }
                }
            });
        }
    }
    roadFrames = { segs, cand };
    return roadFrames;
}

export function segDistance(s, x, y) {
    const px = x - s.ax;
    const py = y - s.ay;
    let t = px * s.du + py * s.dv;
    t = t < 0 ? 0 : t > s.len ? s.len : t;
    return Math.hypot(px - s.du * t, py - s.dv * t);
}

// W2.4 — whether tile point (tx, ty) of tile index `tileI` lies on the worn
// centre band of its nearest avenue segment (the setts' own rule, §2.4).
export function wornCentreAt(frames, tileI, tx, ty) {
    const cb = tileI * 3;
    let seg = null;
    let best = ROAD_FRAME_REACH;
    for (let c = 0; c < 3; c++) {
        const si = frames.cand[cb + c];
        if (si < 0) break;
        const d = segDistance(frames.segs[si], tx, ty);
        if (d < best) { best = d; seg = frames.segs[si]; }
    }
    if (!seg?.avenue) return false;
    const t = ((ty - seg.ay) * seg.du - (tx - seg.ax) * seg.dv) * 32;
    return (t < 0 ? -t : t) <= WORN_HALF_ROWS;
}

// The Command Plaza's medallion centre: the civic fountain (scenery.js).
const CIVIC_FOUNTAIN = DISTRICT_PROPS.find(p => (p.id === 'prop.plazaFountain' || p.id === 'prop.runeFountain') && p.district === 'civic') || null;

// LANDMARK_PLINTH_FALLBACKS — authored painted-base plinth fallbacks
// (matching bake-surface-channel.mjs) for hero stone landmarks whose logical
// footprint sits behind their SW walls.
const LANDMARK_PLINTH_FALLBACKS = Object.freeze({
    archive: Object.freeze({ left: Object.freeze([40, 172]), bottom: Object.freeze([212, 230]), right: Object.freeze([300, 190]) }),
    portal: Object.freeze({ left: Object.freeze([36, 193]), bottom: Object.freeze([175, 258]), right: Object.freeze([275, 207]) }),
});

const _worldAshRootCache = new WeakMap();
const ASH_ROOT_ROWS = 72;

// Exact lower-72-row root-buttress distance & crevice field for `veg.tree.ash.world`
// (240x271, anchor [120, 270]). Returns null when assets or DOM canvas are absent.
function getWorldAshRootField(r, tree) {
    const sprite = TREE_SPRITES['ash.world'];
    const source = r.assets?.get?.(sprite.id, { request: false });
    if (!source || !source.width || typeof document === 'undefined') return null;
    let cached = _worldAshRootCache.get(source);
    if (!cached) {
        const w = sprite.width;
        const yStart = sprite.height - ASH_ROOT_ROWS;
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = ASH_ROOT_ROWS;
        const ctx = canvas.getContext?.('2d', { willReadFrequently: true });
        let rgba;
        try {
            if (!ctx?.drawImage || !ctx?.getImageData) return null;
            ctx.drawImage(source, 0, yStart, w, ASH_ROOT_ROWS, 0, 0, w, ASH_ROOT_ROWS);
            rgba = ctx.getImageData(0, 0, w, ASH_ROOT_ROWS).data;
        } finally {
            releaseCanvasBackingStore(canvas);
        }
        if (!rgba) return null;
        let opaqueCount = 0;
        const opaque = new Uint8Array(w * ASH_ROOT_ROWS);
        for (let i = 0; i < opaque.length; i++) {
            if (rgba[i * 4 + 3] > 128) { opaque[i] = 1; opaqueCount++; }
        }
        if (opaqueCount === 0) return null;
        // Exact min-distance in world px (clamped to 12) + concave root-bay score.
        const dist = new Float32Array(w * ASH_ROOT_ROWS).fill(12);
        const bay = new Uint8Array(w * ASH_ROOT_ROWS);
        const maxR = 10;
        // Separable: each row's nearest opaque column within maxR (`near`,
        // 255 none), then the 2D minimum over the (2·maxR + 1)² window as the
        // minimum over its rows of near² + dy² — the same window, the same
        // exact distances, in a fraction of the work.
        const near = new Uint8Array(w * ASH_ROOT_ROWS).fill(255);
        for (let y = 0; y < ASH_ROOT_ROWS; y++) {
            const row = y * w;
            let last = -1e9;
            for (let x = 0; x < w; x++) {
                if (opaque[row + x]) last = x;
                if (x - last <= maxR) near[row + x] = x - last;
            }
            last = 1e9;
            for (let x = w - 1; x >= 0; x--) {
                if (opaque[row + x]) last = x;
                if (last - x <= maxR && last - x < near[row + x]) near[row + x] = last - x;
            }
        }
        for (let y = 0; y < ASH_ROOT_ROWS; y++) {
            for (let x = 0; x < w; x++) {
                const idx = y * w + x;
                if (opaque[idx]) { dist[idx] = 0; continue; }
                let best2 = 144;
                for (let dy = -maxR; dy <= maxR; dy++) {
                    const yy = y + dy;
                    if (yy < 0 || yy >= ASH_ROOT_ROWS) continue;
                    const dx = near[yy * w + x];
                    if (dx === 255) continue;
                    const d2 = dx * dx + dy * dy;
                    if (d2 < best2) best2 = d2;
                }
                dist[idx] = Math.sqrt(best2);
                // Check if nestled in a root crotch (opaque root within 16 px left & right, or above).
                let hitL = 0, hitR = 0, hitUp = 0;
                for (let k = 1; k <= 16; k++) {
                    if (x - k >= 0 && opaque[y * w + (x - k)]) hitL = 1;
                    if (x + k < w && opaque[y * w + (x + k)]) hitR = 1;
                    if (k <= 8 && y - k >= 0 && opaque[(y - k) * w + x]) hitUp = 1;
                }
                if ((hitL && hitR) || (hitUp && (hitL || hitR))) bay[idx] = 1;
            }
        }
        cached = { w, h: ASH_ROOT_ROWS, anchorX: w / 2, anchorY: ASH_ROOT_ROWS - 1, opaque, dist, bay };
        _worldAshRootCache.set(source, cached);
    }
    const world = tileToWorld(tree.tileX, tree.tileY);
    return {
        ...cached,
        leftX: Math.round(world.x) - cached.anchorX,
        topY: Math.round(world.y) - cached.anchorY,
    };
}

// Contact occluders bucketed by tile so each texel tests only its neighbours.
export function buildOccluders(r) {
    const N = MAP_SIZE;
    const buckets = new Array(N * N);
    const add = (occ, reach) => {
        const x0 = Math.max(0, Math.floor(occ.minX - reach));
        const x1 = Math.min(N - 1, Math.ceil(occ.maxX + reach));
        const y0 = Math.max(0, Math.floor(occ.minY - reach));
        const y1 = Math.min(N - 1, Math.ceil(occ.maxY + reach));
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) (buckets[y * N + x] ||= []).push(occ);
        }
    };
    for (const b of r.world?.buildings?.values?.() || []) {
        const profile = BUILDING_GROUNDING_PROFILES[b.type];
        const minX = b.position.tileX - 0.5;
        const minY = b.position.tileY - 0.5;
        // EY-3 — `shelter`: the share of the snow its contact AO keeps off
        // (buildingGrounding.js; an open frame like the Task board spares little).
        const shelter = profile?.shelter ?? 1;
        // EN-3 — the painted plinth's front edges where the profile has them.
        const plinth = plinthOccluder(r, b, profile, minX, minY);
        if (plinth) add({ ...plinth, reach: 0.95, strength: 1, shelter }, 1.4);
        else add({ kind: 0, minX, minY, maxX: minX + b.width, maxY: minY + b.height, reach: 0.95, strength: 1, shelter }, 1.4);
    }
    const treeProps = r.scenery?.getTreeProps?.() || [];
    let hasWorldAsh = false;
    const addTreeOccluder = (t) => {
        if (t.species === 'ash' || t.size === 'world') {
            hasWorldAsh = true;
            const world = tileToWorld(t.tileX, t.tileY);
            const wx = world.x - 3;
            const wy = world.y - 28;
            const cx = (wx / HALF_W + wy / HALF_H) * 0.5;
            const cy = (wy / HALF_H - wx / HALF_W) * 0.5;
            const ashField = getWorldAshRootField(r, t);
            add({
                kind: 3, wx, wy, rx: 78, ry: 44, cx, cy,
                minX: cx - 1.7, maxX: cx + 1.7, minY: cy - 1.7, maxY: cy + 1.7,
                reach: 1.0, strength: ashField ? 0.62 : 0.92, shelter: 1, ashField,
            }, 1.3);
            return;
        }
        if (t.size === 'tall') {
            const world = tileToWorld(t.tileX, t.tileY);
            const wx = world.x;
            const wy = world.y - 6;
            const cx = (wx / HALF_W + wy / HALF_H) * 0.5;
            const cy = (wy / HALF_H - wx / HALF_W) * 0.5;
            add({
                kind: 3, wx, wy, rx: 28, ry: 15, cx, cy,
                minX: cx - 0.5, maxX: cx + 0.5, minY: cy - 0.5, maxY: cy + 0.5,
                reach: 1.0, strength: 0.90, shelter: 1,
            }, 0.7);
            return;
        }
        const small = t.size === 'small';
        const cx = t.tileX - 0.04;
        const cy = t.tileY - 0.04;
        const reach = small ? 0.36 : 0.48;
        add({ kind: 1, cx, cy, minX: cx, maxX: cx, minY: cy, maxY: cy, reach, strength: small ? 0.78 : 0.86, shelter: 1 }, reach + 0.1);
    };
    for (const t of treeProps) addTreeOccluder(t);
    if (!hasWorldAsh && r.scenery?.isWorldTreeIsletTile) {
        addTreeOccluder({ tileX: WORLD_TREE.tileX, tileY: WORLD_TREE.tileY, species: 'ash', size: 'world', variant: 0 });
    }
    for (const p of r._staticPropSprites || []) {
        if (p.id === 'fantasy.tree') continue;
        const cx = p.tileX;
        const cy = p.tileY;
        add({ kind: 1, cx, cy, minX: cx, maxX: cx, minY: cy, maxY: cy, reach: 0.34, strength: 0.55, shelter: 1 }, 0.4);
    }
    return buckets;
}

// Item 5 — building footprints bucketed for the weather field's eaves and
// long sun shade (SUN_SHADE_REACH tiles on the down-light sides, the contact
// AO's own asymmetry stretched).
const SUN_SHADE_REACH = 1.6;
export function buildSunOccluders(r) {
    const N = MAP_SIZE;
    const buckets = new Array(N * N);
    for (const b of r.world?.buildings?.values?.() || []) {
        // The drawn base: sprites stand on [tileX, tileX + width] in the
        // bake's tile coordinates (Projection.buildingCenterToWorld), half a
        // tile down-screen of the contact AO's logical footprint.
        const minX = b.position.tileX;
        const minY = b.position.tileY;
        // EY-3 — the eaves spare the rain by the profile's shelter share too,
        // so the ground under the open Task board wets.
        const shelter = BUILDING_GROUNDING_PROFILES[b.type]?.shelter ?? 1;
        const occ = { minX, minY, maxX: minX + b.width, maxY: minY + b.height, shelter };
        const reach = SUN_SHADE_REACH * 1.4;
        for (let y = Math.max(0, Math.floor(minY - reach)); y <= Math.min(N - 1, Math.ceil(occ.maxY + reach)); y++) {
            for (let x = Math.max(0, Math.floor(minX - reach)); x <= Math.min(N - 1, Math.ceil(occ.maxX + reach)); x++) {
                (buckets[y * N + x] ||= []).push(occ);
            }
        }
    }
    return buckets;
}

// Eave cover (full within 60 % of EAVE_REACH of the wall, then fading) and
// sun shade (1 at the wall's foot, 0 at SUN_SHADE_REACH on the down-light
// sides, far shorter on the lit sides), 0–1 each, into `out`.
export function sunShadeAt(bucket, tx, ty, out) {
    let eave = 0;
    let shade = 0;
    for (let i = 0; i < bucket.length; i++) {
        const o = bucket[i];
        const dx = tx < o.minX ? o.minX - tx : tx > o.maxX ? tx - o.maxX : 0;
        const dy = ty < o.minY ? o.minY - ty : ty > o.maxY ? ty - o.maxY : 0;
        const d = Math.hypot(dx, dy);
        const e = (d < EAVE_REACH * 0.6 ? 1 : d < EAVE_REACH ? (EAVE_REACH - d) / (EAVE_REACH * 0.4) : 0) * o.shelter;
        if (e > eave) eave = e;
        const ex = tx < o.minX ? dx / 0.35 : dx / 1.35;
        const ey = ty < o.minY ? dy / 0.6 : dy / 1.0;
        const s = 1 - Math.hypot(ex, ey) / SUN_SHADE_REACH;
        if (s > shade) shade = s;
    }
    out[0] = eave;
    out[1] = shade > 0 ? shade ** 0.7 : 0;
}

// EN-3 — a building's painted plinth front edges in world px: the profile's
// `plinth` points (sprite px of base.png, the surface channel's own anchors)
// or the landmark fallback, placed through the sprite anchor. Null without a
// plinth or the sprite anchor.
export function plinthWorld(r, b, profile) {
    const base = profile?.plinth || LANDMARK_PLINTH_FALLBACKS[b.type];
    const anchor = base && r.assets?.getAnchor?.(`building.${b.type}`);
    if (!anchor || (!profile?.plinth && !anchor[0] && !anchor[1])) return null;
    const centre = buildingCenterToWorld(b, r.surfaceRegistry ? null : undefined);
    const at = ([px, py]) => ({ x: centre.x + px - anchor[0], y: centre.y + py - anchor[1] });
    return { left: at(base.left), bottom: at(base.bottom), right: at(base.right) };
}

// EN-3 — a building's contact occluder on its painted plinth, turned into
// the bake's tile coordinates. Its front sides are the two authored edges
// (left → bottom faces +ty, bottom → right faces +tx), each with its outward
// unit normal; the back sides stay the logical footprint's, under the
// sprite. E1 — an authored footing moves the front edges down by its
// `aoShiftRows`, so the ground's contact shadow starts at the footing's foot.
function plinthOccluder(r, b, profile, minX, minY) {
    const world = plinthWorld(r, b, profile);
    if (!world) return null;
    const shift = profile?.footing?.aoShiftRows || 0;
    const tile = ({ x, y }) => {
        const sy = y + shift;
        return { x: x / TILE_WIDTH + sy / TILE_HEIGHT, y: sy / TILE_HEIGHT - x / TILE_WIDTH };
    };
    const left = tile(world.left);
    const corner = tile(world.bottom);
    const right = tile(world.right);
    const normal = (a, c, axis) => {
        const dx = c.x - a.x;
        const dy = c.y - a.y;
        const len = Math.hypot(dx, dy) || 1;
        const n = { x: dy / len, y: -dx / len };
        return n[axis] >= 0 ? n : { x: -n.x, y: -n.y };
    };
    return {
        kind: 2, minX, minY, corner,
        maxX: Math.max(corner.x, right.x, left.x), maxY: Math.max(corner.y, left.y, right.y),
        ny: normal(left, corner, 'y'),
        nx: normal(corner, right, 'x'),
    };
}

// `sheltered`: each occluder weighted by its shelter share (EY-3: the snow
// the eaves keep off), instead of the contact AO itself.
export function occlusionAt(bucket, tx, ty, sheltered = false) {
    let ao = 0;
    for (let i = 0; i < bucket.length; i++) {
        const o = bucket[i];
        let d;
        if (o.kind === 2) {
            // EN-3 — beyond the painted plinth's front edges, as kind 0.
            const ox = tx - o.corner.x;
            const oy = ty - o.corner.y;
            const beyondX = ox * o.nx.x + oy * o.nx.y;
            const beyondY = ox * o.ny.x + oy * o.ny.y;
            const ex = beyondX > 0 ? beyondX / 1.35 : tx < o.minX ? (o.minX - tx) / 0.65 : 0;
            const ey = beyondY > 0 ? beyondY / 1.0 : ty < o.minY ? (o.minY - ty) / 0.8 : 0;
            if (ex === 0 && ey === 0) {
                if (!sheltered) return 1;
                if (o.shelter > ao) ao = o.shelter;
                continue;
            }
            d = Math.sqrt(ex * ex + ey * ey);
        } else if (o.kind === 0) {
            // Down-light sides (+tx is screen lower-right, +ty lower-left)
            // take the longer contact shadow; the lit up-left side the least.
            const ex = tx < o.minX ? (o.minX - tx) / 0.65 : tx > o.maxX ? (tx - o.maxX) / 1.35 : 0;
            const ey = ty < o.minY ? (o.minY - ty) / 0.8 : ty > o.maxY ? (ty - o.maxY) / 1.0 : 0;
            if (ex === 0 && ey === 0) {
                if (!sheltered) return 1;
                if (o.shelter > ao) ao = o.shelter;
                continue;
            }
            d = Math.sqrt(ex * ex + ey * ey);
        } else if (o.kind === 3) {
            const sx = (tx - ty) * HALF_W;
            const sy = (tx + ty) * HALF_H;
            let baseAo = 0;
            const dEll = Math.hypot((sx - o.wx) / o.rx, (sy - o.wy) / o.ry);
            if (dEll < o.reach) {
                baseAo = (1 - dEll / o.reach) ** 1.5 * o.strength;
            }
            if (o.ashField) {
                const fx = Math.floor(sx - o.ashField.leftX);
                const fy = Math.floor(sy - o.ashField.topY);
                if (fx >= 0 && fy >= 0 && fx < o.ashField.w && fy < o.ashField.h) {
                    const idx = fy * o.ashField.w + fx;
                    const dp = o.ashField.dist[idx];
                    const reachPx = o.ashField.bay[idx] ? 9.5 : 6.5;
                    if (dp < reachPx) {
                        const rootAo = dp === 0 ? 1 : (1 - dp / reachPx) ** 1.35 * (o.ashField.bay[idx] ? 0.98 : 0.88);
                        if (rootAo > baseAo) baseAo = rootAo;
                    }
                }
            }
            const a = baseAo * (sheltered ? o.shelter : 1);
            if (a > ao) ao = a;
            continue;
        } else {
            d = Math.hypot(tx - o.cx, (ty - o.cy) * 1.15);
        }
        if (d >= o.reach) continue;
        const a = (1 - d / o.reach) ** 1.5 * o.strength * (sheltered ? o.shelter : 1);
        if (a > ao) ao = a;
    }
    return ao;
}

// Worn-to-the-door corridors: door point on the footprint edge → entrance →
// frontage spur, as tile-space segments.
export function buildWearSegments(r) {
    const segs = [];
    const spurs = new Map((r.frontageSpurs || []).map(s => [s.type, s.tiles]));
    for (const b of r.world?.buildings?.values?.() || []) {
        const e = b.entrance;
        if (!e) continue;
        const minX = b.position.tileX - 0.5;
        const minY = b.position.tileY - 0.5;
        const maxX = minX + b.width;
        const maxY = minY + b.height;
        const door = { x: Math.max(minX, Math.min(maxX, e.tileX)), y: Math.max(minY, Math.min(maxY, e.tileY)) };
        const points = [door, { x: e.tileX, y: e.tileY }];
        for (const t of spurs.get(b.type) || []) {
            const last = points[points.length - 1];
            if (t.tileX !== last.x || t.tileY !== last.y) points.push({ x: t.tileX, y: t.tileY });
        }
        // Stop the worn line a little short of the road it joins.
        for (let i = 0; i < points.length - 1; i++) {
            const a = points[i];
            const bpt = points[i + 1];
            const lastSeg = i === points.length - 2 && points.length > 2;
            const end = lastSeg ? { x: a.x + (bpt.x - a.x) * 0.6, y: a.y + (bpt.y - a.y) * 0.6 } : bpt;
            segs.push({ ax: a.x, ay: a.y, bx: end.x, by: end.y, paved: b.type === 'command', type: b.type });
        }
    }
    const N = MAP_SIZE;
    const buckets = new Array(N * N);
    for (const s of segs) {
        const x0 = Math.max(0, Math.floor(Math.min(s.ax, s.bx) - 1));
        const x1 = Math.min(N - 1, Math.ceil(Math.max(s.ax, s.bx) + 1));
        const y0 = Math.max(0, Math.floor(Math.min(s.ay, s.by) - 1));
        const y1 = Math.min(N - 1, Math.ceil(Math.max(s.ay, s.by) + 1));
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) (buckets[y * N + x] ||= []).push(s);
        }
    }
    return buckets;
}

export function segmentDistance(s, x, y) {
    const dx = s.bx - s.ax;
    const dy = s.by - s.ay;
    const len2 = dx * dx + dy * dy || 1e-6;
    const t = Math.max(0, Math.min(1, ((x - s.ax) * dx + (y - s.ay) * dy) / len2));
    return Math.hypot(x - (s.ax + dx * t), y - (s.ay + dy * t));
}

// W1.1 — the district yards' own fixtures: the Command forecourt (Chebyshev
// FORECOURT_REACH tiles of the keep's footprint), the Forge door (rust dust
// on its cobbles), the Mine footprint (doubled scree), and the Task board's
// frontage spur (twin cart ruts).
export const FORECOURT_REACH = 2;
export function buildYardPlan(r) {
    const plan = { forecourt: null, forgeDoor: null, mine: null };
    for (const b of r.world?.buildings?.values?.() || []) {
        const rect = { minX: b.position.tileX - 0.5, minY: b.position.tileY - 0.5, maxX: b.position.tileX + b.width - 0.5, maxY: b.position.tileY + b.height - 0.5 };
        if (b.type === 'command') plan.forecourt = rect;
        else if (b.type === 'mine') plan.mine = rect;
        else if (b.type === 'forge' && b.entrance) plan.forgeDoor = { x: b.entrance.tileX, y: b.entrance.tileY };
    }
    const fountain = CIVIC_FOUNTAIN && r.townSquareTiles?.has?.(`${Math.round(CIVIC_FOUNTAIN.tileX)},${Math.round(CIVIC_FOUNTAIN.tileY)}`)
        ? { x: CIVIC_FOUNTAIN.tileX, y: CIVIC_FOUNTAIN.tileY } : null;
    plan.medallion = fountain;
    return plan;
}
export const chebyshevOut = (rect, tx, ty) => Math.max(rect.minX - tx, tx - rect.maxX, rect.minY - ty, ty - rect.maxY, 0);

// The road layer's membership at fractional tile (tx, ty), with the same
// organic edge offset the main loop applies (the road layer reads 1 − fbm).
export function roadMembership(mask, tx, ty) {
    const N = MAP_SIZE;
    const ix = Math.floor(tx);
    const iy = Math.floor(ty);
    const fx = tx - ix;
    const fy = ty - iy;
    const xa = ix < 0 ? 0 : ix > N - 1 ? N - 1 : ix;
    const xb = ix + 1 < 0 ? 0 : ix + 1 > N - 1 ? N - 1 : ix + 1;
    const ya = iy < 0 ? 0 : iy > N - 1 ? N - 1 : iy;
    const yb = iy + 1 < 0 ? 0 : iy + 1 > N - 1 ? N - 1 : iy + 1;
    const b00 = mask[ya * N + xa] & M_ROAD ? 1 : 0;
    const b10 = mask[ya * N + xb] & M_ROAD ? 1 : 0;
    const b01 = mask[yb * N + xa] & M_ROAD ? 1 : 0;
    const b11 = mask[yb * N + xb] & M_ROAD ? 1 : 0;
    const sum = b00 + b10 + b01 + b11;
    if (sum === 4) return 1;
    if (sum === 0) return 0;
    const v = b00 * (1 - fx) * (1 - fy) + b10 * fx * (1 - fy) + b01 * (1 - fx) * fy + b11 * fx * fy;
    return v + (0.5 - fbm(tx * 1.7, ty * 1.7, 11)) * 2 * LAYERS[1].amp;
}

export const CROWN_DIST_SCALE = 64;

// Crown half-widths (world px) of the tree sheets (FoliageRenderer's sprite
// keys); the ground under a crown is the iso ellipse of that half-width and
// half its height.
const CROWN_RADIUS = Object.freeze({
    'oak.large': 26, 'oak.small': 9, 'pine.large': 13, 'willow.large': 20, 'willow.small': 12,
    // 5.5 — the woodland-only tall sheets (≈ 1.85× the large crowns).
    'oak.tall': 48, 'pine.tall': 20, 'willow.tall': 34,
    // W8.3d species: the crown half-widths of their sheets.
    'birch.small': 6, 'birch.large': 18, 'birch.tall': 20,
    'maple.large': 26, 'maple.tall': 50, 'poplar.tall': 16,
    // The world ash (scenery.js WORLD_TREE): its crown shades its whole islet.
    'ash.world': 119,
    // v0.73 alternate species silhouette variants.
    'oak.large.b': 26, 'pine.tall.b': 27, 'poplar.tall.b': 30,
});
// Leaves and needles fall around the trunk and drift downwind: the prevailing
// knot wind blows toward screen right, so the drop zone sits a fifth of a
// radius that way.
const DROP_DRIFT = 0.2;
export const CROWN_REACH = 1.5;

// The crown distance field in slices: a yield after the planes and between
// rows of a crown once `due()` (the World Ash's crown alone spans ~360 rows).
export function* crownFieldSlices(r, { cols, rows, x0, y0, texelW = COLOR_TEXEL_W, due = () => false }) {
    const trees = r.scenery?.getTreeProps?.() || [];
    const dist = new Uint8Array(cols * rows).fill(255);
    const owner = trees.length < 255 ? new Uint8Array(cols * rows).fill(255) : new Int16Array(cols * rows).fill(-1);
    yield;
    for (let index = 0; index < trees.length; index++) {
        const tree = trees[index];
        const rv = CROWN_RADIUS[treeSpriteKey(tree)] / 2;
        const rh = rv * 2 / texelW;
        const cc = ((tree.tileX - tree.tileY) * HALF_W - x0) / texelW + DROP_DRIFT * rh;
        const rc = (tree.tileX + tree.tileY) * HALF_H - y0;
        const c0 = Math.max(0, Math.floor(cc - rh * CROWN_REACH));
        const c1 = Math.min(cols - 1, Math.ceil(cc + rh * CROWN_REACH));
        const r0 = Math.max(0, Math.floor(rc - rv * CROWN_REACH));
        const r1 = Math.min(rows - 1, Math.ceil(rc + rv * CROWN_REACH));
        for (let row = r0; row <= r1; row++) {
            if (due()) yield;
            const dy = (row + 0.5 - rc) / rv;
            for (let col = c0; col <= c1; col++) {
                const d = Math.hypot((col + 0.5 - cc) / rh, dy);
                const q = d * CROWN_DIST_SCALE;
                if (q >= 255) continue;
                const i = row * cols + col;
                const b = Math.round(q);
                if (b < dist[i]) { dist[i] = b; owner[i] = index; }
            }
        }
    }
    return { trees, dist, owner };
}
