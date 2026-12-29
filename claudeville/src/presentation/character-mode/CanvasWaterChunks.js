// Deep swell chunks, resumable cold/drift cap-chunk builders, sea Fresnel LUT,
// gust field, sunlit course, and sea chunk canvas pooling/lifecycle.

import { BAYER4 as CB_BAYER4, finiteClamp01 as clamp01 } from '../../domain/utils/ColorMath.js';
import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../config/constants.js';
import { canvasPixelCount, releaseCanvasBackingStore } from './CanvasBudget.js';
import { cloudPlane, cloudSunlitTile, cloudTileSample } from './CloudShadowCourses.js';
import { canvasSeaMarkRgb } from './OuterOcean.js';
import { SEA_FRESNEL_BANDS, SEA_FRESNEL_REACH, SEA_FRESNEL_SEAM, SEA_FRESNEL_Y } from './CoastMood.js';
import {
    COAST_FIELD_FLAGS, seaBandBend, OCEAN_HORIZON_WORLD_Y,
    OPEN_SEA_BAND_DEPTH, OPEN_SEA_DEEPEST, OPEN_SEA_LIGHT_REACH, SEA_SEAM_ROWS,
} from './SeaContract.js';
import { DEEP_DASH_DENSITY, seaSunLift } from './gpu/GpuFrameState.js';
import {
    GRASS_GUST_ORDER_BASE,
    GRASS_GUST_ORDER_CAP,
    GRASS_GUST_ORDER_GAIN,
    NEAR_SHORE_DASH_DENSITY,
    SEA_BODY_ROWS,
    SEA_KEY_REACH,
    SEA_KEY_SHIFT,
    SEA_KEY_SPAN,
    SEA_KEY_WOBBLE,
    SEA_PAW_CAP_BASE,
    SEA_PAW_CAP_GAIN,
    SEA_PAW_THRESHOLD,
    SWELL_AMP_FLOOR,
    SWELL_AMP_RUN,
    SWELL_AMP_SPAN,
    SWELL_CALM_TILES,
    SWELL_CAP_CELL,
    SWELL_CHOP_FLOOR,
    SWELL_CHOP_LIT_ROWS,
    SWELL_CHOP_PERIOD,
    SWELL_CHOP_RUN,
    SWELL_CHOP_TROUGH_ROWS,
    SWELL_CHOP_WARP,
    SWELL_CHOP_WARP_CELL,
    SWELL_CLUSTER_CAPS,
    SWELL_CLUSTER_CELL,
    SWELL_CREST_GAPS,
    SWELL_CREST_HEIGHT,
    SWELL_CREST_RISE,
    SWELL_CREST_ROWS,
    SWELL_CREST_RUN,
    SWELL_FAR_CALM_TILES,
    SWELL_GAP_GAIN,
    SWELL_LIT_FLOOR,
    SWELL_LIT_ROWS,
    SWELL_LIT_STEPS,
    SWELL_LONE_CAPS,
    SWELL_PACKET_FLOOR,
    SWELL_PACKET_RUN,
    SWELL_PACKET_SPAN,
    SWELL_SET_GAIN,
    SWELL_SET_LEAD,
    SWELL_SET_NORMAL,
    SWELL_SET_PERIOD,
    SWELL_SET_SHARE_OPEN,
    SWELL_SET_WARP,
    SWELL_SET_WARP_FINE,
    SWELL_SET_WARP_MID,
    SWELL_SHORE_SD,
    SWELL_TROUGH_ROWS,
    SWELL_TURN_ROWS,
    SWELL_WARP_CELL,
    SWELL_WARP_FINE_CELL,
    SWELL_WARP_MID_CELL,
} from './gpu/WorldLookConstants.js';
import { cloudCoveredShare, SEA_SUN_LIFT_FLOOR } from './gpu/GpuWorldPolicy.js';
import { baseWindX, gustinessFor, windAt } from './Wind.js';
import { GRASS_GUST_STOPS } from './GroundBake.js';
import {
    CHUNK_CELLS_X, CHUNK_H, CHUNK_W, CLS_EMPTY, CLS_GRASS, EMPTY_I32, MAP_LAST,
    SEA_CANVAS_POOL_MAX, SEA_CREST_LINE, SEA_NONE, SEA_OPEN, SEA_OPEN_SEA, SEA_RISE_SHIFT,
    STORM_DASH_DENSITY, WATER_BAYER4,
    chunkId, clamp01f, createNoise2, fract, hash12, latticeHash12, openSeaStop,
    posMod, sameInt32Array, sampleNoise2, seaNearAt, seaNoise, swellForm, swellRun,
} from './CanvasWaterGeometry.js';

// Resumable row slice for cap chunk building so no single chunk overruns budget.
const CAP_ROW_SLICE = 16;
// Free bits 4..6 of `chunk.classes` carry drift-invariant body/chop state:
// 0 = body disabled, 1 = chop 0, 2 = chop +1, 3 = chop -1; bit 6 = litSteps 2.
const CLS_BODY_SHIFT = 4;
const CLS_LIT_TWO = 64;
const MAX_SWELL_TROUGH = Math.max(SWELL_TROUGH_ROWS[0], SWELL_TROUGH_ROWS[1]);
const MAX_SWELL_LIT = Math.max(SWELL_LIT_ROWS[0], SWELL_LIT_ROWS[1]);
const MAX_CHOP_TROUGH = Math.max(SWELL_CHOP_TROUGH_ROWS[0], SWELL_CHOP_TROUGH_ROWS[1]);
const MAX_CHOP_LIT = Math.max(SWELL_CHOP_LIT_ROWS[0], SWELL_CHOP_LIT_ROWS[1]);
const KEY_ZERO_SQ = (SEA_KEY_REACH + SEA_KEY_WOBBLE + SEA_KEY_SPAN * 0.5 + 1) ** 2;
const KEY_ONE_R = SEA_KEY_REACH - SEA_KEY_WOBBLE - SEA_KEY_SPAN * 0.5 - 1;
const KEY_ONE_SQ = KEY_ONE_R > 0 ? KEY_ONE_R * KEY_ONE_R : -1;
const CALM_ZERO_SQ = SWELL_CALM_TILES[0] * SWELL_CALM_TILES[0];
const FAR_CALM_ONE_SQ = SWELL_FAR_CALM_TILES[1] * SWELL_FAR_CALM_TILES[1];
const CLS_RAW_MASK = 7 | SEA_OPEN | SEA_OPEN_SEA;
// Past this many rows below the horizon every open-sea texel is the deepest
// stop (the seam contours included).
const SEA_FLAT_ROWS = OPEN_SEA_LIGHT_REACH + SEA_SEAM_ROWS + 2;
// 3.4 — the gust field: GRID x GRID texels over the view (at least 16 x 8
// world px), refilled from `Wind.windAt` on 125 ms steps of the motion clock.
const GUST_GRID = 128;
const GUST_STEP_MS = 125;

// Reusable module-level scratch for column-cached `seaBandBend`, Fresnel seams,
// and row-hoisted separable bilinear warp/key tables inside `stepCapDriftRows`
// (~32 KiB static total, 0 bytes per chunk, bit-identical IEEE-754 evaluation).
const _chunkBend7 = new Int8Array(CHUNK_W);
const _chunkBend8 = new Int8Array(CHUNK_W);
const _chunkFresnelBend = new Int8Array(CHUNK_W);
const _rowLiftLut = new Uint32Array(16);
const _rowStopsLiftLut = new Uint32Array(16);
let _warpChunkX0 = 0x7fffffff;
let _warpJyW = 0x7fffffff;
let _warpJyF = 0x7fffffff;
let _warpJyM = 0x7fffffff;
let _warpJyK = 0x7fffffff;
const _xNormal = new Float64Array(CHUNK_W);
const _xOverTw = new Float64Array(CHUNK_W);
const _dxkSq = new Float64Array(CHUNK_W);
const _jxW = new Int32Array(CHUNK_W);
const _fxW = new Float64Array(CHUNK_W);
const _topW = new Float64Array(CHUNK_W);
const _diffW = new Float64Array(CHUNK_W);
const _jxF = new Int32Array(CHUNK_W);
const _fxF = new Float64Array(CHUNK_W);
const _topF = new Float64Array(CHUNK_W);
const _diffF = new Float64Array(CHUNK_W);
const _jxM = new Int32Array(CHUNK_W);
const _fxM = new Float64Array(CHUNK_W);
const _topM = new Float64Array(CHUNK_W);
const _diffM = new Float64Array(CHUNK_W);
const _jxK = new Int32Array(CHUNK_W);
const _fxK = new Float64Array(CHUNK_W);
const _topK = new Float64Array(CHUNK_W);
const _diffK = new Float64Array(CHUNK_W);

function prepareWarpColumns(X0) {
    if (_warpChunkX0 === X0) return;
    _warpChunkX0 = X0;
    _warpJyW = _warpJyF = _warpJyM = _warpJyK = 0x7fffffff;
    const normal = SWELL_SET_NORMAL[0];
    const keyShiftX = SEA_KEY_SHIFT[0];
    const warpW0 = SWELL_WARP_CELL[0];
    const warpFineW0 = SWELL_WARP_FINE_CELL[0];
    const warpMidW0 = SWELL_WARP_MID_CELL[0];
    for (let lx = 0; lx < CHUNK_W; lx++) {
        const x = X0 + lx;
        _xNormal[lx] = x * normal;
        _xOverTw[lx] = (x + 0.5) / TILE_WIDTH;
        const dxk = x + 0.5 - keyShiftX;
        _dxkSq[lx] = dxk * dxk;

        const qxW = x / warpW0 + 3, jxW = Math.floor(qxW);
        let fxW = qxW - jxW; fxW = fxW * fxW * (3 - 2 * fxW);
        _jxW[lx] = jxW; _fxW[lx] = fxW;

        const qxF = x / warpFineW0 + 29, jxF = Math.floor(qxF);
        let fxF = qxF - jxF; fxF = fxF * fxF * (3 - 2 * fxF);
        _jxF[lx] = jxF; _fxF[lx] = fxF;

        const qxM = x / warpMidW0 + 61, jxM = Math.floor(qxM);
        let fxM = qxM - jxM; fxM = fxM * fxM * (3 - 2 * fxM);
        _jxM[lx] = jxM; _fxM[lx] = fxM;

        const qxK = x / 700 + 5, jxK = Math.floor(qxK);
        let fxK = qxK - jxK; fxK = fxK * fxK * (3 - 2 * fxK);
        _jxK[lx] = jxK; _fxK[lx] = fxK;
    }
}

function fillWarpBand(jxArr, fxArr, topArr, diffArr, jy) {
    let ix = 0x7fffffff, a = 0, b = 0, c = 0, d = 0;
    const jy13 = jy + 13;
    const jy14 = jy + 14;
    for (let lx = 0; lx < CHUNK_W; lx++) {
        const jx = jxArr[lx];
        if (jx !== ix) {
            ix = jx;
            a = latticeHash12(jx + 71, jy13);
            b = latticeHash12(jx + 72, jy13);
            c = latticeHash12(jx + 71, jy14);
            d = latticeHash12(jx + 72, jy14);
        }
        const fx = fxArr[lx];
        const top = a + (b - a) * fx;
        topArr[lx] = top;
        diffArr[lx] = (c + (d - c) * fx) - top;
    }
}

// ---------------------------------------------------------------------------
// The deep swell field (3.1 deepSwellLit) per world chunk.

export function buildChunk(cx, cy, storm) {
    const wavelength = storm ? 14 : 22;
    // Non-storm chunks are cached under `storm = 0` and never query densities
    // above `DEEP_DASH_DENSITY` (`NEAR_SHORE_DASH_DENSITY <= DEEP_DASH_DENSITY`).
    const maxDensity = storm ? STORM_DASH_DENSITY : Math.max(DEEP_DASH_DENSITY, NEAR_SHORE_DASH_DENSITY);
    const count = new Int32Array(16);
    const cells = CHUNK_CELLS_X * CHUNK_H;
    const bucketOf = new Int8Array(cells).fill(-1);
    const phases = new Int16Array(cells);
    const hashes = new Uint8Array(cells);
    for (let ly = 0; ly < CHUNK_H; ly++) {
        const y = cy * CHUNK_H + ly;
        for (let lc = 0; lc < CHUNK_CELLS_X; lc++) {
            const cellX = cx * CHUNK_CELLS_X + lc;
            const h = hash12(cellX, y);
            if (h >= maxDensity) continue;
            const x = cellX * 3;
            const phase = (x * SWELL_SET_NORMAL[0] + y) / wavelength + 0.35 * Math.sin(x * 0.031) + 0.2 * Math.sin(y * 0.07 + x * 0.013);
            const B = Math.floor(phase * 16);
            const index = ly * CHUNK_CELLS_X + lc;
            const bucket = ((B % 16) + 16) % 16;
            bucketOf[index] = bucket;
            phases[index] = B;
            hashes[index] = Math.floor(h * 256);
            count[bucket]++;
        }
    }
    const start = new Int32Array(17);
    for (let b = 0; b < 16; b++) start[b + 1] = start[b] + count[b];
    const fill = start.slice(0, 16);
    const total = start[16];
    const index = new Uint16Array(total);
    const B = new Int16Array(total);
    const h = new Uint8Array(total);
    for (let i = 0; i < cells; i++) {
        const bucket = bucketOf[i];
        if (bucket < 0) continue;
        const at = fill[bucket]++;
        index[at] = i;
        B[at] = phases[i];
        h[at] = hashes[i];
    }
    return { start, index, B, h };
}

// ---------------------------------------------------------------------------
// 3.3 (a) — the static sea body and swell caps (SEA_SWELL_GLSL `seaBodyStop`
// and `swellCap` with no paw) per world chunk, on the texels that take them:
// the open sea, in-map open water and the sea's shelf (coast flag `sea`, past
// SWELL_SHORE_SD off the beach). `info` holds each texel's shown stop (an
// open texel's body stop, 0..6), flags and static rise, `lit` the texels with
// a rise, `body` the open texels whose body stop differs from the stop the
// terrain or the ocean strip painted; the paw lists hold the cap texels a
// cat's paw can light (open water inside a cluster's ellipse whose cluster
// is off without the paw): the paw's presence must exceed `need`, and the
// texel then rises `rise`.
//
// FP-10 — only the sea texels depend on the swell drift. A chunk with none
// (`driftFree`) carries over unchanged when the drift steps, and a drift
// rebuild (`prev`: the same chunk at the previous drift, on the same base)
// takes the previous chunk's texel classes (`classes`: each texel's sea
// class before the body and crest terms) and grass candidates instead of
// reclassifying them.

export function createCapChunkBuilder(base, cx, cy, drift = 0, prev = null, createSeaField = null) {
    const X0 = cx * CHUNK_W;
    const Y0 = cy * CHUNK_H;
    const known = prev?.classes || null;
    const [cw, ch] = SWELL_CAP_CELL;
    return {
        base, cx, cy, id: chunkId(cx, cy), drift, prev, createSeaField, X0, Y0,
        info: new Uint8Array(CHUNK_W * CHUNK_H).fill(SEA_NONE),
        classes: known || new Uint8Array(CHUNK_W * CHUNK_H).fill(SEA_NONE),
        known,
        body: [],
        seaTexels: 0,
        phase: 0, // 0 = sea rows, 1 = caps, 2 = grass/finalize
        ly: 0,
        capRow: Math.floor(Y0 / ch),
        capRowEnd: Y0 + CHUNK_H,
        capCells: null,
        pawIdx: [],
        pawGust: [],
        pawRise: [],
        minPawGust: Infinity,
        height: createNoise2(),
        packet: createNoise2(),
        crestHeight: createNoise2(),
        crestPacket: createNoise2(),
        chopHeight: createNoise2(),
        elapsedMs: 0,
        resumes: 0,
    };
}

// Cold cap-chunk row slice (`!known`): classifies terrain/open sea, packs
// drift-invariant body/chop/litSteps bits into `classes`, and evaluates drift.
function stepCapColdRows(b, lyStart, lyEnd) {
    const { base, X0, Y0, drift, info, classes, body, height, packet, crestHeight, crestPacket, chopHeight } = b;
    const { cls, fx: fieldX, fy: fieldY, cols, rows, coastField, tw, th, bx, by } = base;
    const normal = SWELL_SET_NORMAL[0];
    const keyBaseY = (MAP_SIZE - 1) * TILE_HEIGHT * 0.5 + SEA_KEY_SHIFT[1];
    const warpW0 = SWELL_WARP_CELL[0], warpH0 = SWELL_WARP_CELL[1];
    const warpFineW0 = SWELL_WARP_FINE_CELL[0], warpFineH0 = SWELL_WARP_FINE_CELL[1];
    const warpMidW0 = SWELL_WARP_MID_CELL[0], warpMidH0 = SWELL_WARP_MID_CELL[1];
    const chopWarpW0 = SWELL_CHOP_WARP_CELL[0], chopWarpH0 = SWELL_CHOP_WARP_CELL[1];
    const litDelta = SWELL_LIT_ROWS[1] - SWELL_LIT_ROWS[0];
    const troughDelta = SWELL_TROUGH_ROWS[1] - SWELL_TROUGH_ROWS[0];
    const chopLitDelta = SWELL_CHOP_LIT_ROWS[1] - SWELL_CHOP_LIT_ROWS[0];
    const chopTroughDelta = SWELL_CHOP_TROUGH_ROWS[1] - SWELL_CHOP_TROUGH_ROWS[0];
    const calmSpan = SWELL_CALM_TILES[1] - SWELL_CALM_TILES[0];
    const farCalmSpan = SWELL_FAR_CALM_TILES[1] - SWELL_FAR_CALM_TILES[0];
    const chunkOutOfTerrainX = X0 + CHUNK_W <= bx || X0 >= bx + tw;

    for (let lx = 0; lx < CHUNK_W; lx++) {
        const x = X0 + lx;
        _chunkBend7[lx] = seaBandBend(x, 7);
        _chunkBend8[lx] = seaBandBend(x, 8);
    }

    for (let ly = lyStart; ly < lyEnd; ly++) {
        const y = Y0 + ly;
        if (y < OCEAN_HORIZON_WORLD_Y) continue;
        const qyW = y / warpH0 + 11, jyW = Math.floor(qyW); let fyW = qyW - jyW; fyW = fyW * fyW * (3 - 2 * fyW);
        const qyF = y / warpFineH0 + 5, jyF = Math.floor(qyF); let fyF = qyF - jyF; fyF = fyF * fyF * (3 - 2 * fyF);
        const qyM = y / warpMidH0 + 19, jyM = Math.floor(qyM); let fyM = qyM - jyM; fyM = fyM * fyM * (3 - 2 * fyM);
        const qyK = y / 350 + 9, jyK = Math.floor(qyK); let fyK = qyK - jyK; fyK = fyK * fyK * (3 - 2 * fyK);
        const qyC = y / chopWarpH0 + 23, jyC = Math.floor(qyC); let fyC = qyC - jyC; fyC = fyC * fyC * (3 - 2 * fyC);

        let ixW = 0x7fffffff, aW = 0, bW = 0, cW = 0, dW = 0;
        let ixF = 0x7fffffff, aF = 0, bF = 0, cF = 0, dF = 0;
        let ixM = 0x7fffffff, aM = 0, bM = 0, cM = 0, dM = 0;
        let ixK = 0x7fffffff, aK = 0, bK = 0, cK = 0, dK = 0;
        let ixC = 0x7fffffff, aC = 0, bC = 0, cC = 0, dC = 0;

        const rowOff = ly * CHUNK_W;
        const ty = y - by;
        const inTerrainY = !chunkOutOfTerrainX && ty >= 0 && ty < th;
        const terrainRow = ty * tw;
        const r = Math.floor((y - fieldY) / 2);
        const inFieldY = r >= 0 && r < rows;
        const yOverTh = (y + 0.5) / TILE_HEIGHT;
        const keyDy = (y + 0.5 - keyBaseY) * 2;
        const keyDy2 = keyDy * keyDy;
        const bayerRow = (y & 3) << 2;
        const relHorizon = y - OCEAN_HORIZON_WORLD_Y;
        const flatOpenSea = relHorizon >= SEA_FLAT_ROWS;
        const normalY = normal * y;

        for (let lx = 0; lx < CHUNK_W; lx++) {
            const idx = rowOff + lx;
            const x = X0 + lx;
            const tx = x - bx;
            const i = inTerrainY && tx >= 0 && tx < tw ? terrainRow + tx : -1;
            const k = i < 0 ? CLS_EMPTY : cls[i];
            let v = SEA_NONE;
            if (k === CLS_EMPTY) {
                v = (flatOpenSea ? OPEN_SEA_DEEPEST : openSeaStop(x, y)) | SEA_OPEN | SEA_OPEN_SEA;
            } else if (k >= 2 && k <= 5) {
                const seaS = flatOpenSea ? OPEN_SEA_DEEPEST : openSeaStop(x, y);
                if (k >= seaS) {
                    v = k | SEA_OPEN;
                } else if (inFieldY) {
                    const c = Math.floor((x - fieldX) / 2);
                    if (c >= 0 && c < cols) {
                        const cell = (r * cols + c) * 2;
                        if ((coastField[cell + 1] & COAST_FIELD_FLAGS.sea) && (coastField[cell] - 128) / 64 > SWELL_SHORE_SD) v = k;
                    }
                }
            }
            if (v === SEA_NONE) {
                classes[idx] = SEA_NONE;
                continue;
            }

            let bodyCode = 0;
            let litTwo = 0;
            let keyVal = 0;
            let tCalm = 0;
            const order = WATER_BAYER4[bayerRow | (x & 3)];

            if (v & SEA_OPEN) {
                const start = SEA_BODY_ROWS[0] - _chunkBend7[lx];
                const end = SEA_BODY_ROWS[1] - _chunkBend8[lx];
                if (clamp01f((relHorizon - start) / (end - start)) > order) {
                    const qxK = x / 700 + 5, jxK = Math.floor(qxK);
                    if (jxK !== ixK) {
                        ixK = jxK;
                        aK = latticeHash12(jxK + 71, jyK + 13); bK = latticeHash12(jxK + 72, jyK + 13);
                        cK = latticeHash12(jxK + 71, jyK + 14); dK = latticeHash12(jxK + 72, jyK + 14);
                    }
                    let fxK = qxK - jxK; fxK = fxK * fxK * (3 - 2 * fxK);
                    const topK = aK + (bK - aK) * fxK;
                    const nK = topK + (cK + (dK - cK) * fxK - topK) * fyK;
                    const dxk = x + 0.5 - SEA_KEY_SHIFT[0];
                    const keyReach = Math.sqrt(dxk * dxk + keyDy2) - SEA_KEY_REACH + (nK - 0.5) * 2 * SEA_KEY_WOBBLE;
                    keyVal = clamp01f(0.5 - keyReach / SEA_KEY_SPAN);

                    const xOverTw = (x + 0.5) / TILE_WIDTH;
                    const u = yOverTh + xOverTw;
                    const vv = yOverTh - xOverTw;
                    const du = u < -0.44 ? u + 0.44 : (u > MAP_LAST ? u - MAP_LAST : 0);
                    const dv = vv < -0.44 ? vv + 0.44 : (vv > MAP_LAST ? vv - MAP_LAST : 0);
                    const excess = du === 0 ? Math.abs(dv) : (dv === 0 ? Math.abs(du) : Math.sqrt(du * du + dv * dv));
                    const calm = clamp01f((excess - SWELL_CALM_TILES[0]) / calmSpan);
                    const farCalm = clamp01f((excess - SWELL_FAR_CALM_TILES[0]) / farCalmSpan);
                    tCalm = calm * (1 - 0.35 * farCalm);
                    litTwo = order >= farCalm ? 1 : 0;

                    const qxC = x / chopWarpW0 + 41, jxC = Math.floor(qxC);
                    if (jxC !== ixC) {
                        ixC = jxC;
                        aC = latticeHash12(jxC + 71, jyC + 13); bC = latticeHash12(jxC + 72, jyC + 13);
                        cC = latticeHash12(jxC + 71, jyC + 14); dC = latticeHash12(jxC + 72, jyC + 14);
                    }
                    let fxC = qxC - jxC; fxC = fxC * fxC * (3 - 2 * fxC);
                    const topC = aC + (bC - aC) * fxC;
                    const nC = topC + (cC + (dC - cC) * fxC - topC) * fyC;
                    const c = (x * normal + y) / SWELL_CHOP_PERIOD + SWELL_CHOP_WARP * nC;
                    const cFloor = Math.floor(c);
                    const cRowsIn = (c - cFloor) * SWELL_CHOP_PERIOD;
                    let chopForm = 0;
                    if (cRowsIn < MAX_CHOP_TROUGH || SWELL_CHOP_PERIOD - cRowsIn < MAX_CHOP_LIT) {
                        const along = x - normalY;
                        const chop = Math.floor(c + 0.5);
                        const ch = clamp01f((sampleNoise2(chopHeight, along / SWELL_CHOP_RUN + 7, chop * 5.1) - SWELL_CHOP_FLOOR) / SWELL_AMP_SPAN)
                            * (1 - 0.30 * farCalm) * swellRun(x, y, along * 1.4, chop);
                        chopForm = swellForm(cRowsIn, SWELL_CHOP_PERIOD, 0,
                            (SWELL_CHOP_LIT_ROWS[0] + chopLitDelta * keyVal) * ch,
                            (SWELL_CHOP_TROUGH_ROWS[0] + chopTroughDelta * keyVal) * ch * tCalm, order);
                    }
                    bodyCode = chopForm === 0 ? 1 : (chopForm > 0 ? 2 : 3);
                }
            }
            classes[idx] = v | (bodyCode << CLS_BODY_SHIFT) | (litTwo ? CLS_LIT_TWO : 0);

            b.seaTexels++;
            const qxW = x / warpW0 + 3, jxW = Math.floor(qxW);
            if (jxW !== ixW) {
                ixW = jxW;
                aW = latticeHash12(jxW + 71, jyW + 13); bW = latticeHash12(jxW + 72, jyW + 13);
                cW = latticeHash12(jxW + 71, jyW + 14); dW = latticeHash12(jxW + 72, jyW + 14);
            }
            let fxW = qxW - jxW; fxW = fxW * fxW * (3 - 2 * fxW);
            const topW = aW + (bW - aW) * fxW;
            const nW = topW + (cW + (dW - cW) * fxW - topW) * fyW;

            const qxF = x / warpFineW0 + 29, jxF = Math.floor(qxF);
            if (jxF !== ixF) {
                ixF = jxF;
                aF = latticeHash12(jxF + 71, jyF + 13); bF = latticeHash12(jxF + 72, jyF + 13);
                cF = latticeHash12(jxF + 71, jyF + 14); dF = latticeHash12(jxF + 72, jyF + 14);
            }
            let fxF = qxF - jxF; fxF = fxF * fxF * (3 - 2 * fxF);
            const topF = aF + (bF - aF) * fxF;
            const nF = topF + (cF + (dF - cF) * fxF - topF) * fyF;

            const qxM = x / warpMidW0 + 61, jxM = Math.floor(qxM);
            if (jxM !== ixM) {
                ixM = jxM;
                aM = latticeHash12(jxM + 71, jyM + 13); bM = latticeHash12(jxM + 72, jyM + 13);
                cM = latticeHash12(jxM + 71, jyM + 14); dM = latticeHash12(jxM + 72, jyM + 14);
            }
            let fxM = qxM - jxM; fxM = fxM * fxM * (3 - 2 * fxM);
            const topM = aM + (bM - aM) * fxM;
            const nM = topM + (cM + (dM - cM) * fxM - topM) * fyM;

            const s = (x * normal + y + drift) / SWELL_SET_PERIOD
                + SWELL_SET_WARP * nW
                + SWELL_SET_WARP_FINE * nF
                + SWELL_SET_WARP_MID * nM;
            const sFloor = Math.floor(s);
            const rowsIn = (s - sFloor) * SWELL_SET_PERIOD;

            if (bodyCode !== 0) {
                const painted = v & 7;
                let form = 0;
                const inTroughBand = rowsIn >= SWELL_CREST_ROWS && (rowsIn - SWELL_CREST_ROWS) < MAX_SWELL_TROUGH;
                const inLitBand = (SWELL_SET_PERIOD - rowsIn) < MAX_SWELL_LIT;
                if (inTroughBand || inLitBand) {
                    const along = x - normalY;
                    const wave = sFloor + Number(inLitBand);
                    const h = clamp01f((sampleNoise2(height, along / SWELL_AMP_RUN + 17, wave * 7.3) - SWELL_AMP_FLOOR) / SWELL_AMP_SPAN)
                        * clamp01f((sampleNoise2(packet, along / SWELL_PACKET_RUN + wave * 3.7 + 53, wave * 2.9 + 11) - SWELL_PACKET_FLOOR) / SWELL_PACKET_SPAN)
                        * swellRun(x, y, along, wave) * (0.24 + 0.62 * seaNoise(along / 82, wave + 5));
                    form = swellForm(rowsIn, SWELL_SET_PERIOD, SWELL_CREST_ROWS,
                        (SWELL_LIT_ROWS[0] + litDelta * keyVal) * h,
                        inTroughBand ? (SWELL_TROUGH_ROWS[0] + troughDelta * keyVal) * h * tCalm : 0, order);
                }
                if (form === 0 && bodyCode !== 1) form = bodyCode === 2 ? 1 : -1;
                let shown;
                if (form < 0) {
                    const litSteps = litTwo ? SWELL_LIT_STEPS : 1;
                    shown = Math.max(painted - litSteps, Math.min(painted, SWELL_LIT_FLOOR));
                } else {
                    shown = Math.max(0, Math.min(6, painted + form));
                }
                if (shown !== painted) {
                    v = (v & ~7) | shown;
                    body.push(idx);
                }
            }

            if (rowsIn < SWELL_CREST_ROWS + 2) {
                const along = x - normalY;
                const jit = hash12(sFloor, 5);
                const ck = Math.floor(along / SWELL_CREST_RUN + jit);
                if (hash12(ck + 13, sFloor * 7 + 3) >= SWELL_CREST_GAPS) {
                    const centre = (ck - jit + 0.5) * SWELL_CREST_RUN;
                    const halfLen = SWELL_CREST_RUN * 0.5 * (0.34 + 0.46 * hash12(ck + 5, sFloor + 1));
                    const dx = Math.abs(along - centre);
                    if (dx < halfLen && swellRun(x, y, along, sFloor) >= 0.5) {
                        const ch = clamp01f((sampleNoise2(crestHeight, centre / SWELL_AMP_RUN + 17, sFloor * 7.3) - SWELL_AMP_FLOOR) / SWELL_AMP_SPAN)
                            * clamp01f((sampleNoise2(crestPacket, centre / SWELL_PACKET_RUN + sFloor * 3.7 + 53, sFloor * 2.9 + 11) - SWELL_PACKET_FLOOR) / SWELL_PACKET_SPAN);
                        if (ch > SWELL_CREST_HEIGHT) {
                            const cr = rowsIn - Math.floor(Math.max(0, dx - halfLen + 4) * 0.5);
                            const crest = cr < 0 ? 0 : (cr < 1 ? SWELL_CREST_RISE[0] : (cr < SWELL_CREST_ROWS ? SWELL_CREST_RISE[1] : 0));
                            if (crest) v |= SEA_CREST_LINE | (crest << SEA_RISE_SHIFT);
                        }
                    }
                }
            }
            info[idx] = v;
        }
    }
}

// Drift cap-chunk row slice (`known !== null`): reuses drift-invariant terrain
// class, chop form, body mask and lit-steps bits from `known` (0 extra bytes),
// and hoists separable bilinear warp/key bands across rows (0 ULP change).
function stepCapDriftRows(b, lyStart, lyEnd) {
    const { X0, Y0, drift, info, known, body, height, packet, crestHeight, crestPacket } = b;
    const normal = SWELL_SET_NORMAL[0];
    const keyBaseY = (MAP_SIZE - 1) * TILE_HEIGHT * 0.5 + SEA_KEY_SHIFT[1];
    const warpH0 = SWELL_WARP_CELL[1];
    const warpFineH0 = SWELL_WARP_FINE_CELL[1];
    const warpMidH0 = SWELL_WARP_MID_CELL[1];
    const litBase = SWELL_LIT_ROWS[0];
    const litDelta = SWELL_LIT_ROWS[1] - litBase;
    const troughBase = SWELL_TROUGH_ROWS[0];
    const troughDelta = SWELL_TROUGH_ROWS[1] - troughBase;
    const calmSpan = SWELL_CALM_TILES[1] - SWELL_CALM_TILES[0];
    const farCalmSpan = SWELL_FAR_CALM_TILES[1] - SWELL_FAR_CALM_TILES[0];

    prepareWarpColumns(X0);

    // O(1) chunk-level bounds for `tCalm === 0.65` and `keyVal === 0` (exact IEEE-754).
    const cXMax = X0 + CHUNK_W - 1;
    const cYMax = Y0 + CHUNK_H - 1;
    const cKeyDy0 = (Y0 + 0.5 - keyBaseY) * 2;
    const cKeyDy1 = (cYMax + 0.5 - keyBaseY) * 2;
    const minKeyDy = (cKeyDy0 <= 0 && cKeyDy1 >= 0) ? 0 : Math.min(Math.abs(cKeyDy0), Math.abs(cKeyDy1));
    const cDx0 = X0 + 0.5 - SEA_KEY_SHIFT[0];
    const cDx1 = cXMax + 0.5 - SEA_KEY_SHIFT[0];
    const minKeyDx = (cDx0 <= 0 && cDx1 >= 0) ? 0 : Math.min(Math.abs(cDx0), Math.abs(cDx1));
    const chunkKeyZero = (minKeyDx * minKeyDx + minKeyDy * minKeyDy) >= KEY_ZERO_SQ;

    const uMin = (Y0 + 0.5) / TILE_HEIGHT + (X0 + 0.5) / TILE_WIDTH;
    const uMax = (cYMax + 0.5) / TILE_HEIGHT + (cXMax + 0.5) / TILE_WIDTH;
    const vMin = (Y0 + 0.5) / TILE_HEIGHT - (cXMax + 0.5) / TILE_WIDTH;
    const vMax = (cYMax + 0.5) / TILE_HEIGHT - (X0 + 0.5) / TILE_WIDTH;
    const minDu = uMax < -0.44 ? (-0.44 - uMax) : (uMin > MAP_LAST ? (uMin - MAP_LAST) : 0);
    const minDv = vMax < -0.44 ? (-0.44 - vMax) : (vMin > MAP_LAST ? (vMin - MAP_LAST) : 0);
    const chunkFarCalm = (minDu * minDu + minDv * minDv) >= FAR_CALM_ONE_SQ + 1e-9;

    // Register-local 2-slot fast caches for height/packet noise (avoids `sampleNoise2`
    // call overhead when `sFloor` alternates between 2 adjacent integers across rows).
    let hIx0 = height.ix0, hIy0 = height.iy0, hA0 = height.a0, hB0 = height.b0, hC0 = height.c0, hD0 = height.d0;
    let hIx1 = height.ix1, hIy1 = height.iy1, hA1 = height.a1, hB1 = height.b1, hC1 = height.c1, hD1 = height.d1;
    let pIx0 = packet.ix0, pIy0 = packet.iy0, pA0 = packet.a0, pB0 = packet.b0, pC0 = packet.c0, pD0 = packet.d0;
    let pIx1 = packet.ix1, pIy1 = packet.iy1, pA1 = packet.a1, pB1 = packet.b1, pC1 = packet.c1, pD1 = packet.d1;
    // Register-local caches for sFloor-invariant vertical noise weights & crest runs (bit-identical).
    let bSFloor = 0x7fffffff, bJyH = 0, bFyH = 0, bJyP = 0, bFyP = 0, bPShift = 0;
    let cSFloor = 0x7fffffff, cJit = 0, cCk = 0x7fffffff, cPass = false, cCentre = 0, cHalfLen = 0, cHeightOk = false;

    for (let ly = lyStart; ly < lyEnd; ly++) {
        const y = Y0 + ly;
        if (y < OCEAN_HORIZON_WORLD_Y) continue;
        const qyW = y / warpH0 + 11, jyW = Math.floor(qyW); let fyW = qyW - jyW; fyW = fyW * fyW * (3 - 2 * fyW);
        const qyF = y / warpFineH0 + 5, jyF = Math.floor(qyF); let fyF = qyF - jyF; fyF = fyF * fyF * (3 - 2 * fyF);
        const qyM = y / warpMidH0 + 19, jyM = Math.floor(qyM); let fyM = qyM - jyM; fyM = fyM * fyM * (3 - 2 * fyM);
        const qyK = chunkKeyZero ? 0 : y / 350 + 9;
        const jyK = chunkKeyZero ? 0 : Math.floor(qyK);
        let fyK = chunkKeyZero ? 0 : qyK - jyK;
        if (!chunkKeyZero) fyK = fyK * fyK * (3 - 2 * fyK);

        if (jyW !== _warpJyW) { _warpJyW = jyW; fillWarpBand(_jxW, _fxW, _topW, _diffW, jyW); }
        if (jyF !== _warpJyF) { _warpJyF = jyF; fillWarpBand(_jxF, _fxF, _topF, _diffF, jyF); }
        if (jyM !== _warpJyM) { _warpJyM = jyM; fillWarpBand(_jxM, _fxM, _topM, _diffM, jyM); }

        const rowOff = ly * CHUNK_W;
        const yOverTh = (y + 0.5) / TILE_HEIGHT;
        const keyDy = (y + 0.5 - keyBaseY) * 2;
        const keyDy2 = keyDy * keyDy;
        const bayerRow = (y & 3) << 2;
        const normalY = normal * y;
        const yPlusDrift = y + drift;

        for (let lx = 0; lx < CHUNK_W; lx++) {
            const idx = rowOff + lx;
            const cByte = known[idx];
            let v = cByte & CLS_RAW_MASK;
            if (v === SEA_NONE) continue;

            b.seaTexels++;
            const s = (_xNormal[lx] + yPlusDrift) / SWELL_SET_PERIOD
                + SWELL_SET_WARP * (_topW[lx] + _diffW[lx] * fyW)
                + SWELL_SET_WARP_FINE * (_topF[lx] + _diffF[lx] * fyF)
                + SWELL_SET_WARP_MID * (_topM[lx] + _diffM[lx] * fyM);
            const sFloor = Math.floor(s);
            const rowsIn = (s - sFloor) * SWELL_SET_PERIOD;

            const bodyCode = (cByte >> CLS_BODY_SHIFT) & 3;
            if (bodyCode !== 0) {
                const painted = v & 7;
                let form = 0;
                const tin = rowsIn - SWELL_CREST_ROWS;
                const inTroughBand = tin >= 0 && tin < MAX_SWELL_TROUGH;
                const lin = SWELL_SET_PERIOD - rowsIn;
                const inLitBand = !inTroughBand && lin < MAX_SWELL_LIT;
                if (inTroughBand || inLitBand) {
                    const wave = sFloor + Number(inLitBand);
                    if (wave !== bSFloor) {
                        bSFloor = wave;
                        const qyH = wave * 7.3;
                        bJyH = Math.floor(qyH);
                        const tH = qyH - bJyH;
                        bFyH = tH * tH * (3 - 2 * tH);
                        const qyP = wave * 2.9 + 11;
                        bJyP = Math.floor(qyP);
                        const tP = qyP - bJyP;
                        bFyP = tP * tP * (3 - 2 * tP);
                        bPShift = wave * 3.7 + 53;
                    }
                    const along = (X0 + lx) - normalY;
                    const qxH = along / SWELL_AMP_RUN + 17;
                    const jxH = Math.floor(qxH);
                    let nh;
                    if (jxH === hIx0 && bJyH === hIy0) {
                        let fx = qxH - jxH; fx = fx * fx * (3 - 2 * fx);
                        const top = hA0 + (hB0 - hA0) * fx;
                        nh = top + (hC0 + (hD0 - hC0) * fx - top) * bFyH;
                    } else if (jxH === hIx1 && bJyH === hIy1) {
                        let fx = qxH - jxH; fx = fx * fx * (3 - 2 * fx);
                        const top = hA1 + (hB1 - hA1) * fx;
                        nh = top + (hC1 + (hD1 - hC1) * fx - top) * bFyH;
                    } else {
                        nh = sampleNoise2(height, qxH, wave * 7.3);
                        hIx0 = height.ix0; hIy0 = height.iy0; hA0 = height.a0; hB0 = height.b0; hC0 = height.c0; hD0 = height.d0;
                        hIx1 = height.ix1; hIy1 = height.iy1; hA1 = height.a1; hB1 = height.b1; hC1 = height.c1; hD1 = height.d1;
                    }
                    const h1 = clamp01f((nh - SWELL_AMP_FLOOR) / SWELL_AMP_SPAN);
                    if (h1 > 0) {
                        const qxP = along / SWELL_PACKET_RUN + bPShift;
                        const jxP = Math.floor(qxP);
                        let np;
                        if (jxP === pIx0 && bJyP === pIy0) {
                            let fx = qxP - jxP; fx = fx * fx * (3 - 2 * fx);
                            const top = pA0 + (pB0 - pA0) * fx;
                            np = top + (pC0 + (pD0 - pC0) * fx - top) * bFyP;
                        } else if (jxP === pIx1 && bJyP === pIy1) {
                            let fx = qxP - jxP; fx = fx * fx * (3 - 2 * fx);
                            const top = pA1 + (pB1 - pA1) * fx;
                            np = top + (pC1 + (pD1 - pC1) * fx - top) * bFyP;
                        } else {
                            np = sampleNoise2(packet, qxP, wave * 2.9 + 11);
                            pIx0 = packet.ix0; pIy0 = packet.iy0; pA0 = packet.a0; pB0 = packet.b0; pC0 = packet.c0; pD0 = packet.d0;
                            pIx1 = packet.ix1; pIy1 = packet.iy1; pA1 = packet.a1; pB1 = packet.b1; pC1 = packet.c1; pD1 = packet.d1;
                        }
                        const h = h1 * clamp01f((np - SWELL_PACKET_FLOOR) / SWELL_PACKET_SPAN)
                            * swellRun(X0 + lx, y, along, wave) * (0.24 + 0.62 * seaNoise(along / 82, wave + 5));
                        if (h > 0) {
                            if (inTroughBand) {
                                if (tin < MAX_SWELL_TROUGH * h) {
                                    let tCalm;
                                    if (chunkFarCalm) {
                                        tCalm = 0.65;
                                    } else {
                                        const xOverTw = _xOverTw[lx];
                                        const u = yOverTh + xOverTw;
                                        const vv = yOverTh - xOverTw;
                                        const du = u < -0.44 ? u + 0.44 : (u > MAP_LAST ? u - MAP_LAST : 0);
                                        const dv = vv < -0.44 ? vv + 0.44 : (vv > MAP_LAST ? vv - MAP_LAST : 0);
                                        if (du === 0 && dv === 0) {
                                            tCalm = 0;
                                        } else {
                                            const eSq = du * du + dv * dv;
                                            if (eSq <= CALM_ZERO_SQ - 1e-9) {
                                                tCalm = 0;
                                            } else if (eSq >= FAR_CALM_ONE_SQ + 1e-9) {
                                                tCalm = 0.65;
                                            } else {
                                                const excess = du === 0 ? Math.abs(dv) : (dv === 0 ? Math.abs(du) : Math.sqrt(eSq));
                                                const calm = clamp01f((excess - SWELL_CALM_TILES[0]) / calmSpan);
                                                const farCalm = clamp01f((excess - SWELL_FAR_CALM_TILES[0]) / farCalmSpan);
                                                tCalm = calm * (1 - 0.35 * farCalm);
                                            }
                                        }
                                    }
                                    if (tCalm > 0 && tin < MAX_SWELL_TROUGH * h * tCalm) {
                                        let keyVal;
                                        if (chunkKeyZero) {
                                            keyVal = 0;
                                        } else {
                                            const rSq = _dxkSq[lx] + keyDy2;
                                            if (rSq >= KEY_ZERO_SQ) {
                                                keyVal = 0;
                                            } else if (rSq <= KEY_ONE_SQ) {
                                                keyVal = 1;
                                            } else {
                                                if (jyK !== _warpJyK) { _warpJyK = jyK; fillWarpBand(_jxK, _fxK, _topK, _diffK, jyK); }
                                                const nK = _topK[lx] + _diffK[lx] * fyK;
                                                keyVal = clamp01f(0.5 - (Math.sqrt(rSq) - SEA_KEY_REACH + (nK - 0.5) * 2 * SEA_KEY_WOBBLE) / SEA_KEY_SPAN);
                                            }
                                        }
                                        const trough = (troughBase + troughDelta * keyVal) * h * tCalm;
                                        if (tin < trough) {
                                            const order = WATER_BAYER4[bayerRow | ((X0 + lx) & 3)];
                                            const turnT = Math.max(Math.min(SWELL_TURN_ROWS, trough * 0.45), 1e-4);
                                            if ((tin >= turnT || order < tin / turnT)
                                                && (tin < trough * 0.55 || order >= (tin - trough * 0.55) / Math.max(trough * 0.45, 1e-4))) {
                                                form = 1;
                                            }
                                        }
                                    }
                                }
                            } else if (lin < MAX_SWELL_LIT * h) {
                                let keyVal;
                                if (chunkKeyZero) {
                                    keyVal = 0;
                                } else {
                                    const rSq = _dxkSq[lx] + keyDy2;
                                    if (rSq >= KEY_ZERO_SQ) {
                                        keyVal = 0;
                                    } else if (rSq <= KEY_ONE_SQ) {
                                        keyVal = 1;
                                    } else {
                                        if (jyK !== _warpJyK) { _warpJyK = jyK; fillWarpBand(_jxK, _fxK, _topK, _diffK, jyK); }
                                        const nK = _topK[lx] + _diffK[lx] * fyK;
                                        keyVal = clamp01f(0.5 - (Math.sqrt(rSq) - SEA_KEY_REACH + (nK - 0.5) * 2 * SEA_KEY_WOBBLE) / SEA_KEY_SPAN);
                                    }
                                }
                                const lit = (litBase + litDelta * keyVal) * h;
                                const linBody = lin - Math.min(1, lit * 0.25);
                                if (linBody > 0 && lin < lit) {
                                    const order = WATER_BAYER4[bayerRow | ((X0 + lx) & 3)];
                                    const turnL = Math.max(Math.min(SWELL_TURN_ROWS, lit * 0.45), 1e-4);
                                    if ((linBody >= turnL || order < linBody / turnL)
                                        && (lin < lit * 0.55 || order >= (lin - lit * 0.55) / Math.max(lit * 0.45, 1e-4))) {
                                        form = -1;
                                    }
                                }
                            }
                        }
                    }
                }
                if (form === 0 && bodyCode !== 1) form = bodyCode === 2 ? 1 : -1;
                let shown;
                if (form < 0) {
                    const litSteps = (cByte & CLS_LIT_TWO) !== 0 ? SWELL_LIT_STEPS : 1;
                    shown = Math.max(painted - litSteps, Math.min(painted, SWELL_LIT_FLOOR));
                } else {
                    shown = Math.max(0, Math.min(6, painted + form));
                }
                if (shown !== painted) {
                    v = (v & ~7) | shown;
                    body.push(idx);
                }
            }

            if (rowsIn < SWELL_CREST_ROWS + 2) {
                const along = (X0 + lx) - normalY;
                if (sFloor !== cSFloor) {
                    cSFloor = sFloor;
                    cJit = hash12(sFloor, 5);
                    cCk = 0x7fffffff;
                }
                const ck = Math.floor(along / SWELL_CREST_RUN + cJit);
                if (ck !== cCk) {
                    cCk = ck;
                    cPass = hash12(ck + 13, sFloor * 7 + 3) >= SWELL_CREST_GAPS;
                    if (cPass) {
                        cCentre = (ck - cJit + 0.5) * SWELL_CREST_RUN;
                        cHalfLen = SWELL_CREST_RUN * 0.5 * (0.34 + 0.46 * hash12(ck + 5, sFloor + 1));
                        const ch = clamp01f((sampleNoise2(crestHeight, cCentre / SWELL_AMP_RUN + 17, sFloor * 7.3) - SWELL_AMP_FLOOR) / SWELL_AMP_SPAN)
                            * clamp01f((sampleNoise2(crestPacket, cCentre / SWELL_PACKET_RUN + sFloor * 3.7 + 53, sFloor * 2.9 + 11) - SWELL_PACKET_FLOOR) / SWELL_PACKET_SPAN);
                        cHeightOk = ch > SWELL_CREST_HEIGHT;
                    } else {
                        cHeightOk = false;
                    }
                }
                if (cHeightOk) {
                    const dx = Math.abs(along - cCentre);
                    if (dx < cHalfLen && swellRun(X0 + lx, y, along, sFloor) >= 0.5) {
                        const cr = rowsIn - Math.floor(Math.max(0, dx - cHalfLen + 4) * 0.5);
                        const crest = cr < 0 ? 0 : (cr < 1 ? SWELL_CREST_RISE[0] : (cr < SWELL_CREST_ROWS ? SWELL_CREST_RISE[1] : 0));
                        if (crest) v |= SEA_CREST_LINE | (crest << SEA_RISE_SHIFT);
                    }
                }
            }
            info[idx] = v;
        }
    }
}

function stepCapCells(b, started, budgetMs) {
    const { X0, Y0, info, pawIdx, pawGust, pawRise } = b;
    const cells = b.capCells;
    const [cw, ch] = SWELL_CAP_CELL;
    const [kw, kh] = SWELL_CLUSTER_CELL;
    let row = b.capRow;
    let steps = 0;
    for (; row * ch < b.capRowEnd; row++) {
        const shift = posMod(row, 2) * cw * 0.5;
        const kx1 = Math.floor((X0 + CHUNK_W + shift) / cw) + 1;
        for (let kx = Math.floor((X0 + shift) / cw) - 1; kx <= kx1; kx++) {
            const hp = latticeHash12(kx + 211, row + 17);
            if (hp >= SWELL_CLUSTER_CAPS) continue;
            const centreX = kx * cw + cw * 0.5 - shift;
            const centreY = (row + 0.5) * ch;
            const inSet = fract(cells.phase(centreX, centreY) + SWELL_SET_LEAD) < SWELL_SET_SHARE_OPEN;
            const crow = Math.floor(centreY / kh);
            const clusterX = centreX + posMod(crow, 2) * kw * 0.5;
            const ckx = Math.floor(clusterX / kw);
            const hc = latticeHash12(ckx + 101, crow + 7);
            const ex = (clusterX - (ckx + 0.35 + 0.3 * latticeHash12(ckx + 103, crow + 9)) * kw) / (kw * 0.5);
            const ey = (centreY - (crow + 0.35 + 0.3 * latticeHash12(ckx + 107, crow + 3)) * kh) / (kh * 0.5);
            const inEllipse = ex * ex + ey * ey < 1;
            const len = 3 + Math.floor(latticeHash12(kx + 223, row + 5) * 5);
            const x0 = Math.floor(latticeHash12(kx + 227, row + 41) * (cw - len));
            const y0 = Math.floor(latticeHash12(kx + 229, row + 83) * (ch - 1));
            for (let trail = 0; trail < 2; trail++) {
                const ly = row * ch + y0 + trail - Y0;
                if (ly < 0 || ly >= CHUNK_H) continue;
                const y = Y0 + ly;
                const end = trail ? x0 + len - 1 : x0 + len;
                for (let at = trail ? x0 + 1 : x0; at < end; at++) {
                    const x = kx * cw + at - shift;
                    const lx = x - X0;
                    if (lx < 0 || lx >= CHUNK_W) continue;
                    const idx = ly * CHUNK_W + lx;
                    const v = info[idx];
                    if ((v & 7) === SEA_NONE || (v & SEA_CREST_LINE)) continue;
                    const near = seaNearAt(x, y);
                    const clusters = (0.10 + 0.35 * near) * (inSet ? SWELL_SET_GAIN : SWELL_GAP_GAIN + (1 - SWELL_GAP_GAIN) * near * near);
                    const inCluster = inEllipse && hc < clusters;
                    const presence = inCluster ? SWELL_CLUSTER_CAPS : SWELL_LONE_CAPS[0] + (SWELL_LONE_CAPS[1] - SWELL_LONE_CAPS[0]) * near;
                    const clusterRise = trail ? 1 : 2;
                    let rise = 0;
                    if (hp < presence) rise = trail || !(inCluster || near > 0.8) ? 1 : 2;
                    if (rise) info[idx] = (v & ~(3 << SEA_RISE_SHIFT)) | (rise << SEA_RISE_SHIFT);
                    if ((v & SEA_OPEN) && inEllipse && !inCluster && rise < clusterRise) {
                        const ruffle = cloudTileSample(fract((x + 517) / 768) * 256, fract((y + 229) / 256) * 256);
                        const bias = (ruffle - 0.5) * 0.36 + (WATER_BAYER4[((y & 3) << 2) | (x & 3)] - 0.5) * 0.06;
                        const gust = Math.max(0, SEA_PAW_THRESHOLD - bias, (hc - clusters - SEA_PAW_CAP_BASE) / SEA_PAW_CAP_GAIN);
                        if (gust < 1) {
                            pawIdx.push(idx);
                            pawGust.push(gust);
                            pawRise.push(clusterRise);
                            if (gust < b.minPawGust) b.minPawGust = gust;
                        }
                    }
                }
            }
        }
        if (++steps >= 8 && (row + 1) * ch < b.capRowEnd && performance.now() - started >= budgetMs) {
            b.capRow = row + 1;
            return false;
        }
    }
    return true;
}

function finalizeCapChunk(b) {
    const { base, X0, Y0, prev, info, classes, body } = b;
    const { cls, tw, th, bx, by } = base;
    const lit = [];
    if (b.seaTexels > 0) {
        for (let idx = 0; idx < info.length; idx++) {
            if ((info[idx] >> SEA_RISE_SHIFT) & 3) lit.push(idx);
        }
    }
    let grassIdx, grassNeed, grassK, minGrassNeed;
    if (prev) {
        grassIdx = prev.grassIdx;
        grassNeed = prev.grassNeed;
        grassK = prev.grassK;
        minGrassNeed = prev.minGrassNeed;
    } else {
        const gIdx = [];
        const gNeed = [];
        const gK = [];
        minGrassNeed = Infinity;
        if (X0 + CHUNK_W > bx && X0 < bx + tw && Y0 + CHUNK_H > by && Y0 < by + th) {
            for (let ly = 0; ly < CHUNK_H; ly++) {
                const y = Y0 + ly;
                const ty = y - by;
                if (ty < 0 || ty >= th) continue;
                const tRow = ty * tw;
                let lastTx = 0x7fffffff;
                let need = -1;
                const lx0 = Math.max(0, bx - X0);
                const lx1 = Math.min(CHUNK_W, bx + tw - X0);
                for (let lx = lx0; lx < lx1; lx++) {
                    const k = cls[tRow + (X0 + lx - bx)] - CLS_GRASS;
                    if (k < 0 || k >= GRASS_GUST_STOPS.length) continue;
                    const tx = Math.floor((X0 + lx) / 2);
                    if (tx !== lastTx) {
                        lastTx = tx;
                        const ruffle = cloudTileSample(fract((tx + 311) / 384) * 256, fract((y + 173) / 256) * 256);
                        const order = ruffle * 0.5 + WATER_BAYER4[((y & 3) << 2) | (tx & 3)] * 0.5;
                        need = order >= GRASS_GUST_ORDER_CAP ? -1 : Math.max(0, (order - GRASS_GUST_ORDER_BASE) / GRASS_GUST_ORDER_GAIN);
                    }
                    if (need < 0) continue;
                    gIdx.push(ly * CHUNK_W + lx);
                    gNeed.push(need);
                    gK.push(k);
                    if (need < minGrassNeed) minGrassNeed = need;
                }
            }
        }
        grassIdx = gIdx.length ? new Int32Array(gIdx) : EMPTY_I32;
        grassNeed = new Float32Array(gNeed);
        grassK = new Uint8Array(gK);
    }
    return {
        info,
        lit: lit.length ? new Int32Array(lit) : EMPTY_I32,
        body: body.length ? new Int32Array(body) : EMPTY_I32,
        pawIdx: b.pawIdx.length ? new Int32Array(b.pawIdx) : EMPTY_I32,
        pawGust: new Float32Array(b.pawGust),
        pawRise: new Uint8Array(b.pawRise),
        minPawGust: b.minPawGust,
        pawKey: '',
        pawLit: EMPTY_I32,
        grassIdx,
        grassNeed,
        grassK,
        minGrassNeed,
        driftFree: b.seaTexels === 0,
        classes,
        grassKey: '',
        grassLit: EMPTY_I32,
        buildMs: b.elapsedMs,
        resumes: b.resumes,
        bodyCanvas: null,
        bodyKey: '',
        liftCanvas: null,
        liftKey: '',
        shadeCanvas: null,
        shadeKey: '',
    };
}

// Advance a cap chunk builder in resumable row slices until either it completes
// (returns the finished chunk) or `performance.now() - started >= budgetMs`
// (returns null; caller retains the builder for next frame).
export function stepCapChunkBuilder(b, started, budgetMs) {
    const sliceStart = performance.now();
    if (b.phase === 0) {
        const isDrift = b.known !== null;
        while (b.ly < CHUNK_H) {
            const lyEnd = Math.min(CHUNK_H, b.ly + CAP_ROW_SLICE);
            if (isDrift) stepCapDriftRows(b, b.ly, lyEnd);
            else stepCapColdRows(b, b.ly, lyEnd);
            b.ly = lyEnd;
            if (b.ly < CHUNK_H && performance.now() - started >= budgetMs) {
                b.elapsedMs += performance.now() - sliceStart;
                b.resumes++;
                return null;
            }
        }
        b.phase = 1;
        b.capCells = b.seaTexels > 0 ? b.createSeaField(b.drift) : null;
        if (b.seaTexels > 0 && performance.now() - started >= budgetMs) {
            b.elapsedMs += performance.now() - sliceStart;
            b.resumes++;
            return null;
        }
    }
    if (b.phase === 1) {
        if (b.seaTexels > 0 && !stepCapCells(b, started, budgetMs)) {
            b.elapsedMs += performance.now() - sliceStart;
            b.resumes++;
            return null;
        }
        b.phase = 2;
    }
    const chunk = finalizeCapChunk(b);
    b.elapsedMs += performance.now() - sliceStart;
    chunk.buildMs = b.elapsedMs;
    return chunk;
}

// The lift, swell body and crest must land on the same course as the bed they replace.
function swellColour(renderer, base, palette, flags, stop, x, y, marked) {
    const ocean = renderer._outerOcean;
    const outside = (flags & SEA_OPEN_SEA) !== 0;
    if (!ocean || y - OCEAN_HORIZON_WORLD_Y >= ocean.stripRows) return palette.stops[stop];
    if (!outside) {
        if (!ocean.spec?.fresnel) return palette.stops[stop];
        const c = Math.floor((x - base.fx) / 2);
        const r = Math.floor((y - base.fy) / 2);
        if (c < 0 || r < 0 || c >= base.cols || r >= base.rows
            || !(base.coastField[(r * base.cols + c) * 2 + 1] & COAST_FIELD_FLAGS.sea)) return palette.stops[stop];
    }
    const rgb = canvasSeaMarkRgb(renderer, stop, x, y, marked, outside);
    return rgb < 0 ? palette.stops[stop] : (0xff000000 | ((rgb & 255) << 16) | (rgb & 0xff00) | (rgb >> 16)) >>> 0;
}

// Below the horizon reflection/haze band (`y >= bandEnd`) and for all in-map
// Fresnel sea pixels (`!outside`), `canvasSeaMarkRgb` depends solely on the
// Fresnel course (0..3) and water stop (0..6) — 28 entries total (112 bytes).
const FRESNEL_Y0 = SEA_FRESNEL_Y[0];
const FRESNEL_Y1 = SEA_FRESNEL_Y[1];
const FRESNEL_Y2 = SEA_FRESNEL_Y[2];
const FRESNEL_SAFE_Y = [
    FRESNEL_Y0 - 32,
    (FRESNEL_Y0 + FRESNEL_Y1) >> 1,
    (FRESNEL_Y1 + FRESNEL_Y2) >> 1,
    FRESNEL_Y2 + 32,
];

export function resolveSeaColorLut(state, renderer, palette, seaCanvasKey) {
    const ocean = renderer._outerOcean;
    const spec = ocean?.spec || null;
    if (state.seaLutKey === seaCanvasKey && state.seaLutSpec === spec) return;
    state.seaLutKey = seaCanvasKey;
    state.seaLutSpec = spec;
    const lut = state.seaLut;
    if (!ocean || !spec) {
        state.seaLutActive = false;
        state.seaLutFresnel = false;
        state.seaLutStripEnd = -Infinity;
        state.seaLutBandEnd = -Infinity;
        for (let c = 0; c < 4; c++) {
            for (let s = 0; s < 7; s++) lut[c * 7 + s] = palette.stops[s];
        }
        return;
    }
    state.seaLutActive = true;
    state.seaLutFresnel = Boolean(spec.fresnel);
    state.seaLutStripEnd = OCEAN_HORIZON_WORLD_Y + ocean.stripRows;
    // `CANVAS_BAND_CONTOUR_ROWS` is 14 in CoastBake; +16 guarantees `band >= OPEN_SEA_BAND_DEPTH` and `j >= hazeRows`.
    state.seaLutBandEnd = OCEAN_HORIZON_WORLD_Y + (spec.hazeRows || 0) + OPEN_SEA_BAND_DEPTH + 16;
    for (let c = 0; c < 4; c++) {
        const sy = FRESNEL_SAFE_Y[c];
        const baseOff = c * 7;
        for (let s = 0; s < 7; s++) {
            const rgb = canvasSeaMarkRgb(renderer, s, 0, sy, false, false);
            lut[baseOff + s] = rgb < 0 ? palette.stops[s] : (0xff000000 | ((rgb & 255) << 16) | (rgb & 0xff00) | (rgb >> 16)) >>> 0;
        }
    }
}

// Constant Fresnel course `0..3` for row `y`, or `-1/-2/-3` if `y` falls inside
// one of the three Fresnel seam bands `SEA_FRESNEL_Y[i] ± SEA_FRESNEL_REACH`.
function fresnelRowKind(y) {
    if (y < FRESNEL_Y0 - SEA_FRESNEL_REACH) return 0;
    if (y < FRESNEL_Y0 + SEA_FRESNEL_REACH) return -1;
    if (y < FRESNEL_Y1 - SEA_FRESNEL_REACH) return 1;
    if (y < FRESNEL_Y1 + SEA_FRESNEL_REACH) return -2;
    if (y < FRESNEL_Y2 - SEA_FRESNEL_REACH) return 2;
    if (y < FRESNEL_Y2 + SEA_FRESNEL_REACH) return -3;
    return 3;
}

// The seam's Bayer crossing in integers: d + seam <= order / 16 x 2 seam.
function beforeFresnelSeam(d, order) {
    return (d + SEA_FRESNEL_SEAM) * 8 <= order * SEA_FRESNEL_SEAM;
}

function fresnelCourseAtPoint(x, y, rk) {
    if (rk >= 0) return rk;
    const bandIdx = -rk - 1;
    const dist = y - SEA_FRESNEL_Y[bandIdx];
    const bend = seaBandBend(x, SEA_FRESNEL_BANDS[bandIdx]);
    return beforeFresnelSeam(dist - bend, CB_BAYER4[((y & 3) << 2) | (x & 3)]) ? bandIdx : bandIdx + 1;
}

export function markColourLut(state, renderer, base, palette, v, x, y, lighter) {
    const s = (v & 7) > lighter ? (v & 7) - lighter : 0;
    if (y >= state.seaLutStripEnd) return palette.stops[s];
    const outside = (v & SEA_OPEN_SEA) !== 0;
    if (!outside) {
        if (!state.seaLutFresnel) return palette.stops[s];
        const c = Math.floor((x - base.fx) / 2);
        const r = Math.floor((y - base.fy) / 2);
        if (c < 0 || r < 0 || c >= base.cols || r >= base.rows
            || !(base.coastField[(r * base.cols + c) * 2 + 1] & COAST_FIELD_FLAGS.sea)) return palette.stops[s];
        const course = fresnelCourseAtPoint(x, y, fresnelRowKind(y));
        return state.seaLut[course * 7 + s];
    }
    if (y >= state.seaLutBandEnd) {
        const course = state.seaLutFresnel ? fresnelCourseAtPoint(x, y, fresnelRowKind(y)) : 3;
        return state.seaLut[course * 7 + s];
    }
    return swellColour(renderer, base, palette, v, s, x, y, true);
}

export function capInfoAt(caps, cursor, x, y) {
    const cx = Math.floor(x / CHUNK_W);
    const cy = Math.floor(y / CHUNK_H);
    const id = chunkId(cx, cy);
    if (id !== cursor.id) {
        cursor.id = id;
        cursor.chunk = caps.get(id) || null;
    }
    return cursor.chunk ? cursor.chunk.info[(y - cy * CHUNK_H) * CHUNK_W + (x - cx * CHUNK_W)] : SEA_NONE;
}

export function sunDropAt(sun, v, x, y) {
    const s = v & 7;
    if (s === SEA_NONE) return 0;
    let raw;
    if (sun.uniform1) {
        raw = sun.lift;
    } else {
        const t = sun.texel || 1;
        const lit = sun.mask[posMod(Math.floor((y + sun.oy) / t), sun.height) * sun.width + posMod(Math.floor((x + sun.ox) / t), sun.width)];
        raw = lit ? sun.lift : sun.shadeLift;
    }
    const lift = (v & SEA_OPEN) ? raw : (raw > 1 ? raw - 1 : 0);
    if (!lift || sun.floor == null) return lift;
    return s - Math.max(s - lift, Math.min(s, sun.floor));
}

export function shownStopAt(caps, cursor, sun, k, x, y) {
    const v = capInfoAt(caps, cursor, x, y);
    const stop = (v & SEA_OPEN) ? (v & 7) : k;
    if (!sun || (v & 7) === SEA_NONE) return stop;
    let raw;
    if (sun.uniform1) {
        raw = sun.lift;
    } else {
        const t = sun.texel || 1;
        const lit = sun.mask[posMod(Math.floor((y + sun.oy) / t), sun.height) * sun.width + posMod(Math.floor((x + sun.ox) / t), sun.width)];
        raw = lit ? sun.lift : sun.shadeLift;
    }
    const lift = (v & SEA_OPEN) ? raw : (raw > 1 ? raw - 1 : 0);
    if (!lift) return stop;
    return sun.floor != null ? Math.max(stop - lift, Math.min(stop, sun.floor)) : stop - lift;
}

// Update a cap chunk's gust-lit paw and grass lists for `gust`, returning
// whether either list changed relative to what was previously drawn.
export function syncChunkGust(chunk, cx, cy, gust, grassOn) {
    const X0 = cx * CHUNK_W;
    const Y0 = cy * CHUNK_H;
    let changed = false;
    if (!gust) {
        if (chunk.pawLit && chunk.pawLit.length > 0) changed = true;
        chunk.pawLit = EMPTY_I32;
        chunk.pawKey = '';
        if (chunk.grassLit && chunk.grassLit.length > 0) changed = true;
        chunk.grassLit = EMPTY_I32;
        chunk.grassKey = '';
        return changed;
    }
    if (chunk.pawKey !== gust.key) {
        const prev = chunk.pawLit;
        let next = EMPTY_I32;
        if (chunk.pawIdx.length > 0 && gustBound(gust, X0, Y0, CHUNK_W, CHUNK_H) > chunk.minPawGust) {
            const on = [];
            for (let n = 0; n < chunk.pawIdx.length; n++) {
                const idx = chunk.pawIdx[n];
                const ly = (idx / CHUNK_W) | 0;
                if (gustAt(gust, X0 + idx - ly * CHUNK_W, Y0 + ly) > chunk.pawGust[n]) on.push(n);
            }
            if (on.length) next = Int32Array.from(on);
        }
        if (!sameInt32Array(prev, next)) changed = true;
        chunk.pawLit = next;
        chunk.pawKey = gust.key;
    }
    if (!grassOn) {
        if (chunk.grassLit && chunk.grassLit.length > 0) changed = true;
        chunk.grassLit = EMPTY_I32;
        chunk.grassKey = '';
    } else if (chunk.grassKey !== gust.key) {
        const prev = chunk.grassLit;
        let next = EMPTY_I32;
        if (chunk.grassIdx.length > 0 && gustBound(gust, X0, Y0, CHUNK_W, CHUNK_H) > chunk.minGrassNeed) {
            const on = [];
            let lastLeft = -1;
            let g = 0;
            for (let n = 0; n < chunk.grassIdx.length; n++) {
                const idx = chunk.grassIdx[n];
                const left = idx & ~1;
                if (left !== lastLeft) {
                    lastLeft = left;
                    const ly = (left / CHUNK_W) | 0;
                    g = gustAt(gust, X0 + left - ly * CHUNK_W, Y0 + ly);
                }
                if (g > 0 && g > chunk.grassNeed[n]) on.push(n);
            }
            if (on.length) next = Int32Array.from(on);
        }
        if (!sameInt32Array(prev, next)) changed = true;
        chunk.grassLit = next;
        chunk.grassKey = gust.key;
    }
    return changed;
}

// BI-1 — the most a rect of world px can read from the gust field: the
// largest grid sample its bilinear fetch (`gustAt`) can weigh there.
export function gustBound(gust, x, y, w, h) {
    const last = GUST_GRID - 1;
    const i0 = Math.max(0, Math.floor((x + 0.5 - gust.x0) / gust.cellX - 0.5));
    const i1 = Math.min(last, Math.floor((x + w - 0.5 - gust.x0) / gust.cellX - 0.5) + 1);
    const j0 = Math.max(0, Math.floor((y + 0.5 - gust.y0) / gust.cellY - 0.5));
    const j1 = Math.min(last, Math.floor((y + h - 0.5 - gust.y0) / gust.cellY - 0.5) + 1);
    let most = 0;
    for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
            if (gust.data[j * GUST_GRID + i] > most) most = gust.data[j * GUST_GRID + i];
        }
    }
    return most;
}

// ---------------------------------------------------------------------------
// 3.4 — the sea's weather: the gust field (cat's paws) and the sunlit course.

// `Wind.windAt` gusts on a world-locked GUST_GRID^2 grid over the rect
// (texels 2:1, at least 16 x 8 world px), refilled on GUST_STEP_MS steps of
// the motion clock or when the grid moves; null in calm air.
export function resolveGust(state, fx, rect, weather) {
    if (!fx.seaWeather || gustinessFor(baseWindX(weather)) <= 0) return null;
    const cellX = Math.max(16, Math.ceil(rect.w / (GUST_GRID - 8) / 8) * 8);
    const cellY = Math.max(cellX / 2, Math.ceil(rect.h / (GUST_GRID - 8) / 4) * 4);
    const gx0 = Math.floor(rect.x0 / cellX) * cellX - cellX * 4;
    const gy0 = Math.floor(rect.y0 / cellY) * cellY - cellY * 4;
    const t = Math.floor(fx.t / GUST_STEP_MS) * GUST_STEP_MS;
    const key = `${gx0},${gy0},${cellX},${cellY},${t},${weather?.windX},${weather?.type},${weather?.seed}`;
    const gust = state.gust ||= { data: new Float32Array(GUST_GRID * GUST_GRID), wind: { x: 0, gust: 0 }, key: '' };
    if (gust.key !== key) {
        for (let j = 0; j < GUST_GRID; j++) {
            const wy = gy0 + (j + 0.5) * cellY;
            for (let i = 0; i < GUST_GRID; i++) {
                gust.data[j * GUST_GRID + i] = Math.round(windAt(gx0 + (i + 0.5) * cellX, wy, t, weather, gust.wind).gust * 255) / 255;
            }
        }
        Object.assign(gust, { key, x0: gx0, y0: gy0, cellX, cellY });
    }
    return gust;
}

// The gust at a world texel: the resident LINEAR fetch (clamped at the
// grid's edge, 0 outside it).
export function gustAt(gust, x, y) {
    const u = (x + 0.5 - gust.x0) / gust.cellX;
    const v = (y + 0.5 - gust.y0) / gust.cellY;
    if (u < 0 || v < 0 || u >= GUST_GRID || v >= GUST_GRID) return 0;
    const fu = u - 0.5;
    const fv = v - 0.5;
    const i0 = Math.floor(fu);
    const j0 = Math.floor(fv);
    const tu = fu - i0;
    const tv = fv - j0;
    const last = GUST_GRID - 1;
    const ia = Math.max(0, Math.min(last, i0));
    const ib = Math.max(0, Math.min(last, i0 + 1));
    const ja = Math.max(0, Math.min(last, j0)) * GUST_GRID;
    const jb = Math.max(0, Math.min(last, j0 + 1)) * GUST_GRID;
    const d = gust.data;
    const top = d[ja + ia] + (d[ja + ib] - d[ja + ia]) * tu;
    return top + (d[jb + ia] + (d[jb + ib] - d[jb + ia]) * tu - top) * tv;
}

// Memoize whether a sunlit tile mask is uniformly 1 (e.g., plane clear sky):
// drifting a uniform mask changes no pixel and `destination-in` is a no-op.
const _sunMaskUniform = new WeakMap();
function isUniformOneMask(tile) {
    if (!tile?.mask) return false;
    let cached = _sunMaskUniform.get(tile);
    if (cached !== undefined) return cached;
    const m = tile.mask;
    cached = true;
    for (let i = 0; i < m.length; i++) {
        if (!m[i]) { cached = false; break; }
    }
    _sunMaskUniform.set(tile, cached);
    return cached;
}

// The sunlit course: the field's clearest share while the sun band is up
// and the cloud courses cast (the resident `u_seaSunlit` rule), offset by
// the courses' own drift; null when off.
export function resolveSun(renderer, atmosphere, fx, rect) {
    const grade = atmosphere?.lightGrade || {};
    const weather = atmosphere?.weather || {};
    const covered = cloudCoveredShare(clamp01(weather.cloudCover));
    const motionTimeMs = (renderer.motionScale ?? 1) > 0 ? renderer.motionTimeMs : null;
    // SEA-1 (look `sea1` > 0) — sunlit water lifts by seaSunLiftStops (never
    // past SEA_SUN_LIFT_FLOOR) everywhere outside the cloud shade, also under
    // a clear sky; the lone cloud casts no gap in it (Canvas lower tier).
    const plane = cloudPlane();
    if (plane.on) {
        // r2 — whole stops on Canvas (its lift layers are cached per stop;
        // the GPU paths dither the fraction in): a declared lower tier.
        const lift = Math.round(seaSunLift(plane.strength, grade, weather, atmosphere?.solar?.elevationDeg));
        if (!fx.seaWeather || lift <= 0) return null;
        const shade = clamp01(grade.cloudShadow) > 0.02 ? covered : 0;
        const tile = cloudSunlitTile(shade, rect, motionTimeMs, weather);
        const uniform1 = isUniformOneMask(tile);
        const offset = tile.offset;
        // The cloud shade sits one stop below the lit water (seaLiftedStop).
        const shadeLift = shade > 0 ? lift - 1 : lift;
        return {
            tile, mask: tile.mask, width: tile.width, height: tile.height, texel: tile.texel, ox: offset.x, oy: offset.y,
            lift, shadeLift, floor: SEA_SUN_LIFT_FLOOR, uniform1,
            key: uniform1 ? `${tile.key}|${lift}|u1` : `${tile.key}|${lift}|${shadeLift}|${offset.x},${offset.y}`,
        };
    }
    if (!fx.seaWeather || clamp01(grade.cloudShadow) <= 0.02 || covered <= 0 || !(clamp01(grade.sunBand) > 0.3)) return null;
    const tile = cloudSunlitTile(covered, rect, motionTimeMs, weather);
    const uniform1 = isUniformOneMask(tile);
    const offset = tile.offset;
    return {
        tile, mask: tile.mask, width: tile.width, height: tile.height, ox: offset.x, oy: offset.y,
        lift: 1, floor: null, uniform1,
        key: uniform1 ? `${tile.key}|u1` : `${tile.key}|${offset.x},${offset.y}`,
    };
}

const WATER_CHUNK_CANVASES = ['bodyCanvas', 'liftCanvas', 'shadeCanvas'];
const WATER_LAYERS = ['overlay', 'path', 'sun', 'glow', 'columns'];

function* waterChunks(state) {
    yield* state.chunks?.values?.() || [];
    yield* state.caps?.values?.() || [];
    yield* state.nextCaps?.values?.() || [];
    yield* state.seaCanvasChunks || [];
    if (state.capWork?.prev) yield state.capWork.prev;
    if (state.nextCapWork?.prev) yield state.nextCapWork.prev;
}

function visitWaterCanvases(state, visit) {
    const seen = new Set();
    const once = (canvas, idle = false) => {
        if (!canvas || seen.has(canvas)) return;
        seen.add(canvas);
        visit(canvas, idle);
    };
    for (const name of WATER_LAYERS) once(state[name]?.canvas);
    for (const chunk of waterChunks(state)) {
        once(chunk?.canvas);
        for (const name of WATER_CHUNK_CANVASES) once(chunk?.[name]);
    }
    for (const canvas of state.canvasPool || []) once(canvas, true);
}

export function canvasWaterBudget(state) {
    let activeWaterLayers = 0;
    let idleWaterChunks = 0;
    if (state) visitWaterCanvases(state, (canvas, idle) => {
        if (idle) idleWaterChunks += canvasPixelCount(canvas);
        else activeWaterLayers += canvasPixelCount(canvas);
    });
    return { activeWaterLayers, idleWaterChunks };
}

export function releaseCanvasWaterLayers(state) {
    if (!state) return;
    state.baseWork = null;
    visitWaterCanvases(state, releaseCanvasBackingStore);
    for (const name of WATER_LAYERS) state[name] = {};
    for (const chunk of waterChunks(state)) {
        if (!chunk) continue;
        if (chunk.canvas) chunk.canvas = null;
        for (const name of WATER_CHUNK_CANVASES) {
            if (chunk[name]) chunk[name] = null;
        }
        chunk.bodyKey = chunk.liftKey = chunk.shadeKey = '';
    }
    if (state.canvasPool) state.canvasPool.length = 0;
    state.seaCanvasChunks?.clear?.();
    state.overlayValid = state.glowValid = state.glowLive = state.glowDraw = false;
    state.pathOn = state.pathLive = state.pathPostGrade = state.columnsOn = state.columnsLive = false;
    state.pathKey = state.sunKey = state.columnKey = '';
    state.columnForceFull = true;
}

export function trimCanvasPool(state, maxPool = SEA_CANVAS_POOL_MAX) {
    const pool = state.canvasPool;
    while (pool && pool.length > maxPool) {
        releaseCanvasBackingStore(pool.pop());
    }
}

function acquireChunkCanvas(state) {
    const pool = state.canvasPool;
    if (pool && pool.length) {
        const canvas = pool.pop();
        if (canvas.width !== CHUNK_W || canvas.height !== CHUNK_H) {
            canvas.width = CHUNK_W;
            canvas.height = CHUNK_H;
        }
        return canvas;
    }
    const canvas = document.createElement('canvas');
    canvas.width = CHUNK_W;
    canvas.height = CHUNK_H;
    return canvas;
}

export function recycleChunkCanvases(state, chunk, maxPool = SEA_CANVAS_POOL_MAX) {
    const pool = state.canvasPool;
    for (const name of WATER_CHUNK_CANVASES) {
        const c = chunk[name];
        if (c) {
            chunk[name] = null;
            if (pool && pool.length < maxPool) pool.push(c);
            else releaseCanvasBackingStore(c);
        }
    }
    chunk.bodyKey = '';
    chunk.liftKey = '';
    chunk.shadeKey = '';
}

function fillLiftLut(outLut, colorTable, baseOff, steps, floor) {
    outLut.fill(0);
    const nonOpenEff = floor != null ? Math.max(0, steps - 1) : 0;
    for (let s = 0; s < 7; s++) {
        if (nonOpenEff > 0) {
            const stop = floor != null ? Math.max(s - nonOpenEff, Math.min(s, floor)) : (s > 0 ? s - 1 : 0);
            outLut[s] = colorTable[baseOff + stop];
        }
        if (steps > 0) {
            const stop = floor != null ? Math.max(s - steps, Math.min(s, floor)) : (s > 0 ? s - 1 : 0);
            outLut[s | SEA_OPEN] = colorTable[baseOff + stop];
        }
    }
}

// 3.3 (a) / 3.4 — a cap chunk's sea layer, cached per palette and ocean
// bake (`key`): `body` paints the open texels the body field moves off the
// stop the terrain or the ocean strip painted, at their body stop; `lift`
// paints every open texel one stop lighter than its body stop (the sunlit
// course's colours). An open-sea texel in the horizon strip takes its band
// and haze course (`canvasSeaMarkRgb`). Null when the chunk has nothing to
// paint.
export function chunkSeaCanvas(state, chunk, cx, cy, palette, key, renderer, lift) {
    if (!lift && !chunk.body.length) return null;
    // SEA-1 — the cloud shade's lift (one stop below the lit water) keeps its
    // own cached layer beside the lit one (`lift.slot`).
    const name = lift ? (lift.slot === 'shade' ? 'shadeCanvas' : 'liftCanvas') : 'bodyCanvas';
    const keyName = lift ? (lift.slot === 'shade' ? 'shadeKey' : 'liftKey') : 'bodyKey';
    if (chunk[keyName] === key) return chunk[name];
    const started = performance.now();
    const scratch = state.chunkScratch ||= (() => {
        const image = new ImageData(CHUNK_W, CHUNK_H);
        return { image, u32: new Uint32Array(image.data.buffer) };
    })();
    const { u32 } = scratch;
    u32.fill(0);
    const { info } = chunk;
    const X0 = cx * CHUNK_W;
    const Y0 = cy * CHUNK_H;
    const stripEnd = state.seaLutStripEnd;
    const bandEnd = state.seaLutBandEnd;
    const hasFresnel = state.seaLutFresnel;
    const lut = state.seaLut;
    const stops = palette.stops;
    const base = state.base;
    const belowStrip = Y0 >= stripEnd;

    if (lift) {
        const steps = lift.lift ?? 1;
        const floor = lift.floor ?? null;
        fillLiftLut(_rowStopsLiftLut, stops, 0, steps, floor);
        if (belowStrip) {
            for (let idx = 0; idx < info.length; idx++) {
                u32[idx] = _rowStopsLiftLut[info[idx] & 15];
            }
        } else {
            const { bx, by, tw, th, fx: fieldX, fy: fieldY, cols, rows, coastField } = base;
            const chunkOutOfTerrainX = X0 + CHUNK_W <= bx || X0 >= bx + tw;
            let loadedCourse = -2;
            let loadedSeamBand = -1;
            const nonOpenEff = floor != null ? Math.max(0, steps - 1) : 0;
            for (let ly = 0; ly < CHUNK_H; ly++) {
                const y = Y0 + ly;
                const rowOff = ly * CHUNK_W;
                if (y >= stripEnd) {
                    for (let lx = 0; lx < CHUNK_W; lx++) u32[rowOff + lx] = _rowStopsLiftLut[info[rowOff + lx] & 15];
                    continue;
                }
                const rowOutOfTerrain = chunkOutOfTerrainX || y < by || y >= by + th;
                const inBand = y < bandEnd;
                const rk = hasFresnel ? fresnelRowKind(y) : 3;
                if (!inBand && rk >= 0) {
                    if (loadedCourse !== rk) {
                        fillLiftLut(_rowLiftLut, lut, rk * 7, steps, floor);
                        loadedCourse = rk;
                    }
                    if (rowOutOfTerrain) {
                        for (let lx = 0; lx < CHUNK_W; lx++) u32[rowOff + lx] = _rowLiftLut[info[rowOff + lx] & 15];
                    } else if (!hasFresnel) {
                        for (let lx = 0; lx < CHUNK_W; lx++) {
                            const v = info[rowOff + lx];
                            u32[rowOff + lx] = (v & SEA_OPEN_SEA) ? _rowLiftLut[v & 15] : _rowStopsLiftLut[v & 15];
                        }
                    } else {
                        const fr = Math.floor((y - fieldY) / 2);
                        const inFr = fr >= 0 && fr < rows;
                        const fRow = fr * cols;
                        for (let lx = 0; lx < CHUNK_W; lx++) {
                            const v = info[rowOff + lx];
                            const v15 = v & 15;
                            if (v & SEA_OPEN_SEA) {
                                u32[rowOff + lx] = _rowLiftLut[v15];
                            } else if (_rowStopsLiftLut[v15]) {
                                const fc = Math.floor((X0 + lx - fieldX) / 2);
                                const isSea = inFr && fc >= 0 && fc < cols && (coastField[(fRow + fc) * 2 + 1] & COAST_FIELD_FLAGS.sea) !== 0;
                                u32[rowOff + lx] = isSea ? _rowLiftLut[v15] : _rowStopsLiftLut[v15];
                            }
                        }
                    }
                    continue;
                }
                if (!inBand && rk < 0) {
                    const bandIdx = -rk - 1;
                    if (loadedSeamBand !== bandIdx) {
                        const seamBand = SEA_FRESNEL_BANDS[bandIdx];
                        for (let lx = 0; lx < CHUNK_W; lx++) _chunkFresnelBend[lx] = seaBandBend(X0 + lx, seamBand);
                        loadedSeamBand = bandIdx;
                    }
                    const dist = y - SEA_FRESNEL_Y[bandIdx];
                    const bayerRow = (y & 3) << 2;
                    const c0Base = bandIdx * 7;
                    const c1Base = (bandIdx + 1) * 7;
                    const fr = Math.floor((y - fieldY) / 2);
                    const inFr = !rowOutOfTerrain && fr >= 0 && fr < rows;
                    const fRow = fr * cols;
                    for (let lx = 0; lx < CHUNK_W; lx++) {
                        const v = info[rowOff + lx];
                        const s = v & 7;
                        if (s === SEA_NONE) continue;
                        const eff = (v & SEA_OPEN) ? steps : nonOpenEff;
                        if (eff <= 0) continue;
                        const stop = floor != null ? Math.max(s - eff, Math.min(s, floor)) : (s > 0 ? s - 1 : 0);
                        const outside = (v & SEA_OPEN_SEA) !== 0;
                        if (!outside) {
                            const fc = Math.floor((X0 + lx - fieldX) / 2);
                            if (!inFr || fc < 0 || fc >= cols || !(coastField[(fRow + fc) * 2 + 1] & COAST_FIELD_FLAGS.sea)) {
                                u32[rowOff + lx] = stops[stop];
                                continue;
                            }
                        }
                        const courseBase = beforeFresnelSeam(dist - _chunkFresnelBend[lx], CB_BAYER4[bayerRow | ((X0 + lx) & 3)]) ? c0Base : c1Base;
                        u32[rowOff + lx] = lut[courseBase + stop];
                    }
                    continue;
                }
                // Horizon band (`y < bandEnd`, top ~160 rows): full `swellColour` for outside texels.
                const fr = Math.floor((y - fieldY) / 2);
                const inFr = hasFresnel && !rowOutOfTerrain && fr >= 0 && fr < rows;
                const fRow = fr * cols;
                for (let lx = 0; lx < CHUNK_W; lx++) {
                    const v = info[rowOff + lx];
                    const s = v & 7;
                    if (s === SEA_NONE) continue;
                    const eff = (v & SEA_OPEN) ? steps : nonOpenEff;
                    if (eff <= 0) continue;
                    const stop = floor != null ? Math.max(s - eff, Math.min(s, floor)) : (s > 0 ? s - 1 : 0);
                    if (v & SEA_OPEN_SEA) {
                        u32[rowOff + lx] = swellColour(renderer, base, palette, v, stop, X0 + lx, y, false);
                    } else if (!hasFresnel) {
                        u32[rowOff + lx] = stops[stop];
                    } else {
                        const fc = Math.floor((X0 + lx - fieldX) / 2);
                        if (inFr && fc >= 0 && fc < cols && (coastField[(fRow + fc) * 2 + 1] & COAST_FIELD_FLAGS.sea)) {
                            const course = fresnelCourseAtPoint(X0 + lx, y, rk);
                            u32[rowOff + lx] = lut[course * 7 + stop];
                        } else {
                            u32[rowOff + lx] = stops[stop];
                        }
                    }
                }
            }
        }
    } else if (belowStrip) {
        const body = chunk.body;
        for (let k = 0; k < body.length; k++) {
            const idx = body[k];
            u32[idx] = stops[info[idx] & 7];
        }
    } else {
        const body = chunk.body;
        const { fx: fieldX, fy: fieldY, cols, rows, coastField } = base;
        for (let k = 0; k < body.length; k++) {
            const idx = body[k];
            const v = info[idx];
            const stop = v & 7;
            const ly = (idx / CHUNK_W) | 0;
            const y = Y0 + ly;
            if (y >= stripEnd) {
                u32[idx] = stops[stop];
            } else if (!(v & SEA_OPEN_SEA)) {
                if (!hasFresnel) {
                    u32[idx] = stops[stop];
                } else {
                    const x = X0 + idx - ly * CHUNK_W;
                    const fc = Math.floor((x - fieldX) / 2);
                    const fr = Math.floor((y - fieldY) / 2);
                    if (fc >= 0 && fr >= 0 && fc < cols && fr < rows && (coastField[(fr * cols + fc) * 2 + 1] & COAST_FIELD_FLAGS.sea)) {
                        u32[idx] = lut[fresnelCourseAtPoint(x, y, fresnelRowKind(y)) * 7 + stop];
                    } else {
                        u32[idx] = stops[stop];
                    }
                }
            } else if (y >= bandEnd) {
                const course = hasFresnel ? fresnelCourseAtPoint(X0 + idx - ly * CHUNK_W, y, fresnelRowKind(y)) : 3;
                u32[idx] = lut[course * 7 + stop];
            } else {
                u32[idx] = swellColour(renderer, base, palette, v, stop, X0 + idx - ly * CHUNK_W, y, false);
            }
        }
    }
    if (!chunk[name]) chunk[name] = acquireChunkCanvas(state);
    chunk[name].getContext('2d').putImageData(scratch.image, 0, 0);
    chunk[keyName] = key;
    state.seaCanvasChunks.add(chunk);
    state.stats.seaCanvasMs = performance.now() - started;
    state.stats.seaCanvasBuilds++;
    return chunk[name];
}

// The sunlit course over the rect: every visible chunk's open texels one
// stop lighter (`chunkSeaCanvas` lift), masked by the drifting sunlit tile.
export function rebuildSun(state, renderer, rect, sun, palette, key) {
    const { x0, y0, w, h } = rect;
    const layer = state.sun;
    if (!layer.canvas || layer.canvas.width !== w || layer.canvas.height !== h) {
        layer.canvas ||= document.createElement('canvas');
        layer.canvas.width = w;
        layer.canvas.height = h;
        layer.ctx = layer.canvas.getContext('2d');
    }
    const c = layer.ctx;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalCompositeOperation = 'source-over';
    c.clearRect(0, 0, w, h);
    c.imageSmoothingEnabled = false;
    c.setTransform(1, 0, 0, 1, -x0, -y0);
    const liftKey = sun.floor != null ? `${key}|lift${sun.lift}` : key;
    for (let cy = Math.floor(y0 / CHUNK_H); cy * CHUNK_H < y0 + h; cy++) {
        for (let cx = Math.floor(x0 / CHUNK_W); cx * CHUNK_W < x0 + w; cx++) {
            const chunk = state.caps.get(chunkId(cx, cy));
            if (chunk && !chunk.driftFree) c.drawImage(chunkSeaCanvas(state, chunk, cx, cy, palette, liftKey, renderer, sun), cx * CHUNK_W, cy * CHUNK_H);
        }
    }
    if (!sun.uniform1) {
        const t = sun.texel || 1;
        const pattern = c.createPattern(sun.tile.canvas, 'repeat');
        pattern?.setTransform?.(new DOMMatrix([t, 0, 0, t, -sun.ox, -sun.oy]));
        c.globalCompositeOperation = 'destination-in';
        c.fillStyle = pattern;
        c.fillRect(x0, y0, w, h);
        // SEA-1 — under the lit layer, the shade's own lift (one stop less).
        if (sun.shadeLift > 0) {
            c.globalCompositeOperation = 'destination-over';
            const shade = { lift: sun.shadeLift, floor: sun.floor, slot: 'shade' };
            const shadeKey = `${key}|lift${sun.shadeLift}`;
            for (let cy = Math.floor(y0 / CHUNK_H); cy * CHUNK_H < y0 + h; cy++) {
                for (let cx = Math.floor(x0 / CHUNK_W); cx * CHUNK_W < x0 + w; cx++) {
                    const chunk = state.caps.get(chunkId(cx, cy));
                    if (chunk && !chunk.driftFree) c.drawImage(chunkSeaCanvas(state, chunk, cx, cy, palette, shadeKey, renderer, shade), cx * CHUNK_W, cy * CHUNK_H);
                }
            }
        }
    }
    c.globalCompositeOperation = 'source-over';
    layer.x = x0;
    layer.y = y0;
}
