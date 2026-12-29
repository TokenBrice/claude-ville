// Shared pure geometry, lattice hashes, bounds, coarse grids, canal strokes,
// and swell-run math for Canvas water parity.

import { BAYER4 as CB_BAYER4, finiteClamp01 as clamp01 } from '../../domain/utils/ColorMath.js';
import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../config/constants.js';
import { COAST_FIELD_FLAGS, openSeaDepthAt, openSeaStopAt } from './SeaContract.js';
import {
    CANAL_BENDS,
    SUN_SPARK_SHARE,
    SWELL_CHOP_PERIOD,
    SWELL_CHOP_RUN,
    SWELL_CHOP_WARP,
    SWELL_CHOP_WARP_CELL,
    SWELL_LEE,
    SWELL_NEAR_FADE,
    SWELL_SET_NORMAL,
    SWELL_TURN_ROWS,
} from './gpu/WorldLookConstants.js';

// Texel classes of the terrain bake shared across water modules.
export const CLS_FOAM = 6;
export const CLS_CREST = 7;
export const CLS_GRASS = 12;
export const CLS_EMPTY = 255;

// BI-3 — swash class/glow bits and wave/set cycle lengths.
export const SWASH_CLASS = 15;
export const SWASH_GLOW = 16;
export const SWASH_WAVE = 12;
export const SWASH_SET = 48;

// BI-1 — still-water paw block dimensions, coast flags, and crest code.
export const STILL_BLOCK_W = 16;
export const STILL_BLOCK_H = 8;
export const STILL_FLAGS = COAST_FIELD_FLAGS.water | COAST_FIELD_FLAGS.lagoon;
export const STILL_CREST = 7;

// World chunks shared by deep swell and static cap/body caches.
export const CHUNK_W = 384;
export const CHUNK_H = 192;
export const CHUNK_CELLS_X = CHUNK_W / 3;
export const STORM_DASH_DENSITY = 0.7;
export const SEA_CANVAS_POOL_MAX = 24;

// Coarse presence grid cell size (world px) for dry-land rejection of rain
// rings and column lights.
const COARSE_GRID_W = 16;
const COARSE_GRID_H = 8;

export const EMPTY_I32 = new Int32Array(0);
const SEA_NEAR_LO_SQ = 0.75 * 0.75;
const SEA_NEAR_HI_SQ = (1.5 + 0.2 * SWELL_NEAR_FADE) ** 2;

// Chunk texel flags: bits 0-2 the stop (SEA_NONE: no caps here), then open
// water (the sunlit course and paws), a crest-line texel (its rise is the
// line's), the open sea (colour by band and haze); bits 4-5 the static rise.
export const SEA_NONE = 7;
export const SEA_OPEN = 8;
export const SEA_RISE_SHIFT = 4;
export const SEA_CREST_LINE = 64;
export const SEA_OPEN_SEA = 128;

export function fract(x) {
    return x - Math.floor(x);
}

// Fast clamp for known-finite floating-point expressions in hot loops.
export function clamp01f(v) {
    return v <= 0 ? 0 : (v >= 1 ? 1 : v);
}

// SEA_SWELL_GLSL waterHash12.
export function hash12(x, y) {
    let px = fract(x * 0.1031);
    let py = fract(y * 0.1031);
    let pz = px;
    const d = px * (py + 33.33) + py * (pz + 33.33) + pz * (px + 33.33);
    px += d;
    py += d;
    pz += d;
    return fract((px + py) * pz);
}

// SEA_SWELL_GLSL waterLatticeHash: integer arithmetic on an integer lattice
// point, bit-exact with both shader dialects (seaNoise, the static swell
// caps, the rain rings).
export function latticeHash12(x, y) {
    let h = (Math.imul(x, 1597334677) ^ Math.imul(y, 3812015801)) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 2246822519) >>> 0;
    h = (h ^ (h >>> 13)) >>> 0;
    return (h >>> 8) / 16777216;
}

// The same hash in the GPU's float32 arithmetic, every step rounded as the
// shader rounds it: at the column's row and life inputs (hundreds to
// thousands) float32 and double `waterHash12` part ways, and the 2.9
// columns must hash the rows the resident `columnLift` hashes.
const f32 = Math.fround;
const HASH_SCALE_F32 = f32(0.1031);
const HASH_BIAS_F32 = f32(33.33);
function fract32(value) {
    return f32(value - Math.floor(value));
}
export function hash12f(x, y) {
    let px = fract32(f32(f32(x) * HASH_SCALE_F32));
    let py = fract32(f32(f32(y) * HASH_SCALE_F32));
    let pz = px;
    const d = f32(f32(f32(px * f32(py + HASH_BIAS_F32)) + f32(py * f32(pz + HASH_BIAS_F32))) + f32(pz * f32(px + HASH_BIAS_F32)));
    px = f32(px + d);
    py = f32(py + d);
    pz = f32(pz + d);
    return fract32(f32(f32(px + py) * pz));
}

// SEA_SWELL_GLSL waterBayer4 on a world texel.
function bayer2(x, y) {
    const ax = Math.floor(x);
    const ay = Math.floor(y);
    return fract(ax * 0.5 + ay * ay * 0.75);
}
export function waterBayer4(x, y) {
    return bayer2(x * 0.5, y * 0.5) * 0.25 + bayer2(x, y);
}
// Integer world coordinates repeat `waterBayer4` every 4x4 texels (exact IEEE-754).
export const WATER_BAYER4 = new Float64Array(16);
for (let by = 0; by < 4; by++) {
    for (let bx = 0; bx < 4; bx++) WATER_BAYER4[(by << 2) | bx] = waterBayer4(bx, by);
}

export function openSeaStop(x, y) {
    return openSeaStopAt(openSeaDepthAt(x, y), CB_BAYER4[((y & 3) << 2) | (x & 3)] / 16);
}

// SEA_SWELL_GLSL seaNoise: bilinear value noise on smoothstep weights.
export function seaNoise(qx, qy) {
    const ix = Math.floor(qx);
    const iy = Math.floor(qy);
    let fx = qx - ix;
    let fy = qy - iy;
    fx = fx * fx * (3 - 2 * fx);
    fy = fy * fy * (3 - 2 * fy);
    const a = latticeHash12(ix + 71, iy + 13);
    const b = latticeHash12(ix + 72, iy + 13);
    const c = latticeHash12(ix + 71, iy + 14);
    const d = latticeHash12(ix + 72, iy + 14);
    const top = a + (b - a) * fx;
    return top + (c + (d - c) * fx - top) * fy;
}

// SEA_SWELL_GLSL islandExcess / seaNear at a world texel's centre: tiles
// past the island diamond, and how near the swell shoals (0.6 in the map, 1
// on the outer shelf, 0 past SWELL_NEAR_FADE tiles).
export const MAP_LAST = MAP_SIZE - 0.56;
function excessAt(x, y) {
    const u = (y + 0.5) / TILE_HEIGHT + (x + 0.5) / TILE_WIDTH;
    const v = (y + 0.5) / TILE_HEIGHT - (x + 0.5) / TILE_WIDTH;
    const du = u - Math.max(-0.44, Math.min(MAP_LAST, u));
    const dv = v - Math.max(-0.44, Math.min(MAP_LAST, v));
    return Math.sqrt(du * du + dv * dv);
}
function seaNearOf(excess) {
    return excess < 1.5 ? 0.6 + 0.4 * (excess / 1.5) : clamp01(1 - (excess - 1.5) / SWELL_NEAR_FADE);
}
export function seaNearAt(x, y) {
    return seaNearOf(excessAt(x, y));
}

// Fast exact `seaNearAt(x, y) > 0.8`: inside the island diamond excess is 0
// (seaNear = 0.6 <= 0.8), outside check squared bounds without Math.sqrt
// unless within 1e-9 of either threshold.
export function isSeaNearCrest(x, y) {
    const u = (y + 0.5) / TILE_HEIGHT + (x + 0.5) / TILE_WIDTH;
    const v = (y + 0.5) / TILE_HEIGHT - (x + 0.5) / TILE_WIDTH;
    const du = u < -0.44 ? u + 0.44 : (u > MAP_LAST ? u - MAP_LAST : 0);
    const dv = v < -0.44 ? v + 0.44 : (v > MAP_LAST ? v - MAP_LAST : 0);
    if (du === 0 && dv === 0) return false;
    const sq = du * du + dv * dv;
    if (sq > SEA_NEAR_LO_SQ + 1e-9 && sq < SEA_NEAR_HI_SQ - 1e-9) return true;
    if (sq < SEA_NEAR_LO_SQ - 1e-9 || sq > SEA_NEAR_HI_SQ + 1e-9) return false;
    return seaNearOf(Math.sqrt(sq)) > 0.8;
}

// Two-slot lattice noise cache for swell height / packet / chop-height fields:
// `set` alternates between 2 adjacent integers across warped rows, so 2 slots
// avoid thrashing while staying O(1) and preserving exact `seaNoise` math.
export function createNoise2() {
    return {
        ix0: 0x7fffffff, iy0: 0x7fffffff, a0: 0, b0: 0, c0: 0, d0: 0,
        ix1: 0x7fffffff, iy1: 0x7fffffff, a1: 0, b1: 0, c1: 0, d1: 0,
        next: 0,
    };
}
export function sampleNoise2(s, qx, qy) {
    const jx = Math.floor(qx);
    const jy = Math.floor(qy);
    let a, b, c, d;
    if (jx === s.ix0 && jy === s.iy0) {
        a = s.a0; b = s.b0; c = s.c0; d = s.d0;
    } else if (jx === s.ix1 && jy === s.iy1) {
        a = s.a1; b = s.b1; c = s.c1; d = s.d1;
    } else {
        a = latticeHash12(jx + 71, jy + 13);
        b = latticeHash12(jx + 72, jy + 13);
        c = latticeHash12(jx + 71, jy + 14);
        d = latticeHash12(jx + 72, jy + 14);
        if (s.next === 0) {
            s.ix0 = jx; s.iy0 = jy; s.a0 = a; s.b0 = b; s.c0 = c; s.d0 = d;
            s.next = 1;
        } else {
            s.ix1 = jx; s.iy1 = jy; s.a1 = a; s.b1 = b; s.c1 = c; s.d1 = d;
            s.next = 0;
        }
    }
    let fx = qx - jx;
    let fy = qy - jy;
    fx = fx * fx * (3 - 2 * fx);
    fy = fy * fy * (3 - 2 * fy);
    const top = a + (b - a) * fx;
    return top + (c + (d - c) * fx - top) * fy;
}

// Conservative O(1) proof that no texel in chunk `[X0..X0+CHUNK_W-1] x [Y0..Y0+CHUNK_H-1]`
// can pass `isSeaNearCrest` (either wholly inside island diamond or past outer near-fade).
export function chunkHasNoNearCrest(X0, Y0) {
    const xMax = X0 + CHUNK_W - 1;
    const yMax = Y0 + CHUNK_H - 1;
    const uMin = (Y0 + 0.5) / TILE_HEIGHT + (X0 + 0.5) / TILE_WIDTH;
    const uMax = (yMax + 0.5) / TILE_HEIGHT + (xMax + 0.5) / TILE_WIDTH;
    const vMin = (Y0 + 0.5) / TILE_HEIGHT - (xMax + 0.5) / TILE_WIDTH;
    const vMax = (yMax + 0.5) / TILE_HEIGHT - (X0 + 0.5) / TILE_WIDTH;
    if (uMin >= -0.44 && uMax <= MAP_LAST && vMin >= -0.44 && vMax <= MAP_LAST) return true;
    const minDu = uMin > MAP_LAST ? uMin - MAP_LAST : (uMax < -0.44 ? -0.44 - uMax : 0);
    const minDv = vMin > MAP_LAST ? vMin - MAP_LAST : (vMax < -0.44 ? -0.44 - vMax : 0);
    return minDu * minDu + minDv * minDv > SEA_NEAR_HI_SQ + 1e-6;
}

export function createBounds() {
    return { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
}
export function expandBounds(b, x, y, w = 1, h = 1) {
    if (x < b.x0) b.x0 = x;
    if (y < b.y0) b.y0 = y;
    if (x + w > b.x1) b.x1 = x + w;
    if (y + h > b.y1) b.y1 = y + h;
}
export function hasBounds(b) {
    return b && b.x0 < b.x1 && b.y0 < b.y1;
}
export function boundsIntersect(a, x0, y0, x1, y1) {
    return a && a.x0 < x1 && a.x1 > x0 && a.y0 < y1 && a.y1 > y0;
}

// First index `k` (multiple of `stride`) in row-sorted `list` with `list[k] >= target`.
export function lowerBoundTexel(list, stride, target) {
    let lo = 0;
    let hi = list.length / stride;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (list[mid * stride] < target) lo = mid + 1;
        else hi = mid;
    }
    return lo * stride;
}

export function lowerBoundRange(arr, lo, hi, target) {
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (arr[mid] < target) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

// World-aligned coarse presence bitset (16x8 world px cells): storm 8x4 rain
// cells and 8-row column bands map to single aligned coarse cells.
export function createCoarseGrid(bx, by, tw, th) {
    const gx0 = Math.floor(bx / COARSE_GRID_W) * COARSE_GRID_W;
    const gy0 = Math.floor(by / COARSE_GRID_H) * COARSE_GRID_H;
    const cols = Math.ceil((bx + tw - gx0) / COARSE_GRID_W);
    const rows = Math.ceil((by + th - gy0) / COARSE_GRID_H);
    return { gx0, gy0, cols, rows, bits: new Uint8Array(Math.ceil((cols * rows) / 8)) };
}
export function coarseGridIntersects(grid, x0, y0, x1, y1) {
    const c0 = Math.max(0, Math.floor((x0 - grid.gx0) / COARSE_GRID_W));
    const c1 = Math.min(grid.cols - 1, Math.floor((x1 - 1 - grid.gx0) / COARSE_GRID_W));
    if (c0 > c1) return false;
    const r0 = Math.max(0, Math.floor((y0 - grid.gy0) / COARSE_GRID_H));
    const r1 = Math.min(grid.rows - 1, Math.floor((y1 - 1 - grid.gy0) / COARSE_GRID_H));
    if (r0 > r1) return false;
    const { cols, bits } = grid;
    for (let r = r0; r <= r1; r++) {
        const row = r * cols;
        for (let c = c0; c <= c1; c++) {
            const bit = row + c;
            if (bits[bit >> 3] & (1 << (bit & 7))) return true;
        }
    }
    return false;
}

export function sameInt32Array(a, b) {
    if (a === b) return true;
    const la = a ? a.length : 0;
    const lb = b ? b.length : 0;
    if (la !== lb) return false;
    for (let i = 0; i < la; i++) if (a[i] !== b[i]) return false;
    return true;
}

// A seaNoise field whose lattice corners are cached between calls: a chunk
// walks it texel by texel, so the corners change only across a cell.
export function latticeNoise() {
    let ix = NaN;
    let iy = NaN;
    let a = 0;
    let b = 0;
    let c = 0;
    let d = 0;
    return (qx, qy) => {
        const jx = Math.floor(qx);
        const jy = Math.floor(qy);
        if (jx !== ix || jy !== iy) {
            ix = jx;
            iy = jy;
            a = latticeHash12(jx + 71, jy + 13);
            b = latticeHash12(jx + 72, jy + 13);
            c = latticeHash12(jx + 71, jy + 14);
            d = latticeHash12(jx + 72, jy + 14);
        }
        let fx = qx - jx;
        let fy = qy - jy;
        fx = fx * fx * (3 - 2 * fx);
        fy = fy * fy * (3 - 2 * fy);
        const top = a + (b - a) * fx;
        return top + (c + (d - c) * fx - top) * fy;
    };
}

// Same staggered gaps and sheltered water as SEA_SWELL_GLSL. The first
// bake and subsequent drift slices use the same world coordinates.
function smoothStep(lo, hi, value) {
    const t = clamp01f((value - lo) / (hi - lo));
    return t * t * (3 - 2 * t);
}

export function swellRun(x, y, along, band) {
    const run = along / SWELL_CHOP_RUN + band * 0.375
        + 0.24 * (seaNoise(x / 113, y / 49) - 0.5);
    const gap = 0.29 + 0.42 * latticeHash12(Math.floor(run) + 83, band);
    const dx = (x - SWELL_LEE[0]) / 108;
    const dy = (y - SWELL_LEE[1]) / 112;
    const width = 0.01 + 0.04 * fract(gap * 7.0);
    return smoothStep(width, width + 0.185, Math.abs(fract(run) - gap)) * smoothStep(0.06, 1, dx * dx + dy * dy);
}

export function goldRoad(x, y) {
    const c = (x * SWELL_SET_NORMAL[0] + y) / SWELL_CHOP_PERIOD
        + SWELL_CHOP_WARP * seaNoise(x / SWELL_CHOP_WARP_CELL[0] + 41, y / SWELL_CHOP_WARP_CELL[1] + 23);
    const hollow = 0.25 + 0.50 * latticeHash12(Math.floor(c), 97);
    const along = x - SWELL_SET_NORMAL[0] * y;
    const run = swellRun(x, y, along * 1.4, Math.floor(c));
    const quiet = 0.02 + 0.06 * fract(hollow * 7.0);
    return smoothStep(quiet, quiet + 0.14, Math.abs(fract(c) - hollow)) * (0.30 + 0.70 * run);
}

// SEA_SWELL_GLSL swellForm: +1 in the trough, -1 on the lit slope, else 0.
export function swellForm(rowsIn, period, crestRows, lit, trough, order) {
    const tin = rowsIn - crestRows;
    const turnT = Math.max(Math.min(SWELL_TURN_ROWS, trough * 0.45), 1e-4);
    if (tin >= 0 && tin < trough && (tin >= turnT || order < tin / turnT)
        && (tin < trough * 0.55 || order >= (tin - trough * 0.55) / Math.max(trough * 0.45, 1e-4))) return 1;
    const lin = period - rowsIn;
    const linBody = lin - Math.min(1, lit * 0.25);
    const turnL = Math.max(Math.min(SWELL_TURN_ROWS, lit * 0.45), 1e-4);
    return linBody > 0 && lin < lit && (linBody >= turnL || order < linBody / turnL)
        && (lin < lit * 0.55 || order >= (lin - lit * 0.55) / Math.max(lit * 0.45, 1e-4)) ? -1 : 0;
}

export const posMod = (a, n) => ((a % n) + n) % n;
export const chunkId = (cx, cy) => (cx + 32768) * 65536 + (cy + 32768);

export function rgbKey(rgb) {
    return (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
}

export function u32Of(rgb01) {
    const r = Math.round(clamp01(rgb01[0]) * 255);
    const g = Math.round(clamp01(rgb01[1]) * 255);
    const b = Math.round(clamp01(rgb01[2]) * 255);
    return ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

export function hexRgb01(hex) {
    const v = parseInt(String(hex).slice(1), 16);
    return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}

export function to01(rgb) {
    return [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
}

// World rect under the current transform (camera applied, no rotation).
export function visibleWorldRect(ctx) {
    const m = ctx.getTransform?.();
    const width = ctx.canvas?.width || 0;
    const height = ctx.canvas?.height || 0;
    if (!m || !(m.a > 0) || !(m.d > 0) || !width || !height) return null;
    return { x0: -m.e / m.a, x1: (width - m.e) / m.a, y0: -m.f / m.d, y1: (height - m.f) / m.d, texelPx: m.a };
}

export function layerCanvas(layer, w, h, clear = true) {
    if (!layer.canvas || layer.canvas.width !== w || layer.canvas.height !== h) {
        layer.canvas ||= document.createElement('canvas');
        layer.canvas.width = w;
        layer.canvas.height = h;
        layer.ctx = layer.canvas.getContext('2d');
        layer.image = new ImageData(w, h);
        layer.u32 = new Uint32Array(layer.image.data.buffer);
        layer.resized = true;
    } else {
        layer.resized = false;
        if (clear) layer.u32.fill(0);
    }
    return layer;
}

// ---------------------------------------------------------------------------
// The terrain base: texel classes and the per-bake lists, once per terrain
// cache and coast-field revision.

export function sunSparkAt(x, y, step) {
    if (posMod(y, 3) !== 1) return false;
    const h = latticeHash12(Math.floor(x / 6) + step * 17, Math.floor(y / 3) + 3);
    const sx = 1 + Math.floor(fract(h * 7.31) * 3), lx = posMod(x, 6);
    return h < SUN_SPARK_SHARE && (lx === sx || (fract(h * 13.7) < 0.35 && lx === sx + 1));
}

// The spring turns through the last spill contact. Beyond row 401, use
// the same projected bends as the scene shaders, including the channel.
function canalCross(x, y) {
    if (y < 401) {
        const fall = y - 361;
        return -656 + Math.floor(fall * (fall / 32 - 1.5)) - x;
    }
    for (let i = 1; i < CANAL_BENDS.length; i++) {
        const [right, bottom] = CANAL_BENDS[i];
        if (x >= right) continue;
        const [left, top] = CANAL_BENDS[i - 1];
        return y - top - Math.floor((x - left) * (bottom - top) / (right - left));
    }
    return y - 888;
}

// Cache just the two possible rows of each facet, plus the small areas
// where moving arcs can touch. Keep the list sorted for dirty row slicing.
export function cacheCanalTexel(threads, bounds, i, x, y) {
    const t = canalCross(x, y);
    const s = y < 401 ? y - 1067 - t : x;
    const lane = Math.floor((t + 4) / 8);
    const bend = Math.floor(Math.abs(posMod(s + lane * 23, 96) - 48) / 12) - 2;
    const row = t - 8 * lane - bend;
    const thread = Math.abs(lane) <= Math.min(4, 1 + (y - 361) / 24) && (row === 0 || row === 1);
    const arch = x >= -184 && x <= -101 && y >= 686 && y <= 726;
    const drain = x >= -449 && x < -241 && Math.abs(y - 521 - 26 * Math.floor((x + 449) / 52)) <= 14;
    if (!thread && !arch && !drain) return;
    threads.push(i, s, lane, thread ? row : -1);
    expandBounds(bounds, x, y);
}

function archWake(x, y, tick) {
    const south = x < -142;
    const dx = x + (south ? 166 : 119);
    const dy = y - (south ? 717 : 695);
    const r = Math.sqrt(dx * dx + 4 * dy * dy);
    const inner = r < 12;
    if (Math.abs(r - (inner ? 9 : 16)) > 1) return 0;
    const turn = dy < 0 ? 1 + dx / r : 3 - dx / r;
    const phase = posMod(turn * 4 + (south ? -tick : tick) + (inner ? 6 : 0), 16);
    if (phase < 2) return 3;
    return phase < 6 || (phase >= 8 && phase < 10) ? 2 : 0;
}

function quayRipple(x, y, tick, rain) {
    const bay = Math.floor((x + 449) / 52);
    const dx = x + 423 - bay * 52;
    const dy = y - 521 - bay * 26;
    const age = (tick + bay * 5) % 12;
    if (dy < -2 || dy > 14 || rain <= (bay * 3 % 4) * 0.1875) return 0;
    if (Math.abs(dx) <= 2 && dy <= 1 && age < 6) return 3;
    const u = dx - Math.floor(age * 0.5), v = dy * 2 - Math.floor(age * 0.5);
    if (Math.abs(Math.sqrt(u * u + v * v) - 3 - age * 1.5) > 1 || (dy > 1 && dx > 0 && dx < 4)) return 0;
    return age < 4 ? 3 : 2;
}

export function canalStroke(x, y, s, lane, row, tick, rain) {
    if (rain > 0 && x >= -449 && x < -241) {
        const ripple = quayRipple(x, y, tick, rain);
        if (ripple) return ripple;
    }
    if (x >= -184 && x <= -101 && y >= 686 && y <= 726) {
        const curl = archWake(x, y, tick);
        if (curl) return curl;
    }
    if (row < 0) return 0;
    const side = Math.abs(lane);
    const run = s - tick * (side <= 1 ? 2 : 1) + lane * 17;
    const h = latticeHash12(Math.floor(run / 36), lane);
    const density = (0.94 - side * 0.18) * clamp01((368 - x) / 176);
    if (h >= density) return 0;
    const at = posMod(run, 36) - Math.floor(fract(h * 8) * 9);
    const span = 10 + Math.floor(fract(h * 32) * 12);
    if (at < 0 || at >= span) return 0;
    if (row === 1) return at >= 3 && at < span - 4 ? 1 : 0;
    if (at >= span - 3) return side <= 1 ? 3 : 2;
    return at < span - 5 ? 2 : 0;
}
