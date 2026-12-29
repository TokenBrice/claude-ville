// Step overlay passes (reflection ripples, swell caps, static dashes,
// caustics, near/deep dashes, still paws, specks, rain rings, swash) and
// dirty-rect overlay planning/rebuilding.

import { BAYER4 as CB_BAYER4 } from '../../domain/utils/ColorMath.js';
import { COAST_FIELD_FLAGS, OCEAN_HORIZON_WORLD_Y } from './SeaContract.js';
import { DEEP_DASH_DENSITY } from './gpu/GpuFrameState.js';
import {
    DEEP_CREST_RUN,
    NEAR_SHORE_DASH_DENSITY,
    SURF_GLOW_RGB,
    SWELL_SET_NORMAL,
    SWELL_SET_SHARE,
} from './gpu/WorldLookConstants.js';
import { GRASS_GUST_STOPS } from './GroundBake.js';
import { shadeGroundAt } from './ShadeField.js';
import {
    CHUNK_CELLS_X, CHUNK_H, CHUNK_W, CLS_CREST, CLS_EMPTY, CLS_FOAM,
    SEA_NONE, SEA_RISE_SHIFT, STILL_BLOCK_H, STILL_BLOCK_W, STILL_CREST, STILL_FLAGS,
    STORM_DASH_DENSITY, SWASH_CLASS, SWASH_GLOW, SWASH_SET, SWASH_WAVE, WATER_BAYER4,
    boundsIntersect, canalStroke, chunkHasNoNearCrest, chunkId, createBounds, expandBounds,
    fract, hasBounds, hash12, isSeaNearCrest, latticeHash12, layerCanvas,
    lowerBoundRange, lowerBoundTexel, posMod, to01, u32Of,
} from './CanvasWaterGeometry.js';
import {
    gustAt, gustBound, markColourLut, shownStopAt, sunDropAt, syncChunkGust,
} from './CanvasWaterChunks.js';

// BI-8 — the summer surf glow's crest stop, opaque (laid after the grade at
// the glow's strength).
const SURF_GLOW_U32 = ((255 << 24) | (SURF_GLOW_RGB[2] << 16) | (SURF_GLOW_RGB[1] << 8) | SURF_GLOW_RGB[0]) >>> 0;
// W6.11 — the grass gust course's lifted colour per stop (hazed cache albedo,
// like the terrain cache it lands on; the frame's grade applies to both).
const GRASS_GUST_LIFT = GRASS_GUST_STOPS.map(pair => u32Of(to01(pair[1])));

// 3.9 — the ring stamps per life stage, offsets from the ring centre.
const RING_STAGES = Object.freeze([
    [[0, 0]],
    [[-1, 0], [1, 0]],
    [[-1, -1], [0, -1], [1, -1], [-1, 1], [0, 1], [1, 1], [-2, 0], [2, 0]],
    [[-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [-2, 2], [-1, 2], [0, 2], [1, 2], [2, 2],
        [-3, -1], [3, -1], [-3, 1], [3, 1], [-4, 0], [4, 0]],
]);

export function createOverlayReasons() {
    return {
        glint: 0, base: 0, palette: 0, rect: 0, clock: 0, collar: 0, eddy: 0,
        starlight: 0, deep: 0, near: 0, ring: 0, swash: 0, ripple: 0, still: 0,
        surfGlow: 0, caustics: 0, shade: 0, rain: 0, grass: 0, horizon: 0,
        pending: 0, sun: 0, gust: 0, sea: 0, drift: 0,
    };
}

const OVERLAY_REASON_NAMES = Object.freeze([
    'glint', 'glint', 'base', 'palette', 'rect', 'rect', 'rect', 'rect', 'clock',
    'collar', 'eddy', 'starlight', 'deep', 'near', 'ring', 'swash', 'ripple',
    'still', 'still', 'surfGlow', 'caustics', 'shade', 'rain', 'swash', 'grass',
    'horizon', 'pending', 'sun', 'gust', 'sea', 'drift', 'ripple',
]);

// Clear a sub-rectangle `(rx0..rx1, ry0..ry1)` (world coords) in the overlay buffers.
function clearSubRect(buf, w, x0, y0, rx0, ry0, rx1, ry1) {
    const lx0 = rx0 - x0;
    const lx1 = rx1 - x0;
    const ly0 = ry0 - y0;
    const ly1 = ry1 - y0;
    if (lx0 === 0 && lx1 === w) {
        buf.fill(0, ly0 * w, ly1 * w);
        return;
    }
    for (let ly = ly0; ly < ly1; ly++) {
        const base = ly * w;
        buf.fill(0, base + lx0, base + lx1);
    }
}

// Dedicated monomorphic overlay pass helpers (avoids megamorphic callbacks and
// keeps every hot loop within TurboFan's inlining budget).

function drawOverlayRipple(base, fx, palette, out, x0, y0, w, rx0, ry0, rx1, ry1) {
    const ripple = base.ripple;
    if (!ripple.length || !boundsIntersect(base.rippleBounds, rx0, ry0, rx1, ry1)) return;
    const { tw, th, bx, by } = base;
    const ty0 = Math.max(0, ry0 - by);
    const ty1 = Math.min(th, ry1 - by);
    if (ty0 >= ty1) return;
    const rTick = fx.rippleTick;
    const mDrop = fx.mirrorDrop;
    const mDrop16 = mDrop * 16;
    const start = lowerBoundTexel(ripple, 4, ty0 * tw);
    const endIdx = ty1 * tw;
    for (let k = start; k < ripple.length; k += 4) {
        const i = ripple[k];
        if (i >= endIdx) break;
        const phase = (ripple[k + 1] + rTick) & 7;
        if (phase !== 0 && phase !== 4) continue;
        const ty = (i / tw) | 0;
        const x = bx + (i - ty * tw);
        if (x < rx0 || x >= rx1) continue;
        const y = by + ty;
        if (mDrop > 0 && CB_BAYER4[((y & 3) << 2) | (x & 3)] < mDrop16) continue;
        out[(y - y0) * w + (x - x0)] = palette.ripple(ripple[k + (phase === 0 ? 2 : 3)]);
    }
}

function drawOverlayCaps(state, renderer, base, fx, palette, sea, out, riseMap, x0, y0, w, rx0, ry0, rx1, ry1) {
    const caps = sea.caps;
    const sun = sea.sun;
    const gust = sea.gust;
    const grassGust = fx.grassGust;
    const stops = palette.stops;
    const stripEnd = state.seaLutStripEnd;
    for (let cy = Math.floor(ry0 / CHUNK_H); cy * CHUNK_H < ry1; cy++) {
        const Y0 = cy * CHUNK_H;
        const ly0 = Math.max(0, ry0 - Y0);
        const ly1 = Math.min(CHUNK_H, ry1 - Y0);
        const idxLo = ly0 * CHUNK_W;
        const idxHi = ly1 * CHUNK_W;
        const chunkBelowStrip = Y0 >= stripEnd;
        for (let cx = Math.floor(rx0 / CHUNK_W); cx * CHUNK_W < rx1; cx++) {
            const chunk = caps.get(chunkId(cx, cy));
            if (!chunk) continue;
            const X0 = cx * CHUNK_W;
            const wholeX = X0 >= rx0 && X0 + CHUNK_W <= rx1;
            const info = chunk.info;
            const lit = chunk.lit;
            if (lit.length) {
                const start = ly0 > 0 ? lowerBoundRange(lit, 0, lit.length, idxLo) : 0;
                if (chunkBelowStrip && !sun) {
                    for (let n = start; n < lit.length; n++) {
                        const idx = lit[n];
                        if (idx >= idxHi) break;
                        const ly = (idx / CHUNK_W) | 0;
                        const x = X0 + idx - ly * CHUNK_W;
                        if (!wholeX && (x < rx0 || x >= rx1)) continue;
                        const v = info[idx];
                        const rise = (v >> SEA_RISE_SHIFT) & 3;
                        const p = (Y0 + ly - y0) * w + (x - x0);
                        riseMap[p] = rise;
                        const s = (v & 7) > rise ? (v & 7) - rise : 0;
                        out[p] = stops[s];
                    }
                } else {
                    for (let n = start; n < lit.length; n++) {
                        const idx = lit[n];
                        if (idx >= idxHi) break;
                        const ly = (idx / CHUNK_W) | 0;
                        const x = X0 + idx - ly * CHUNK_W;
                        if (!wholeX && (x < rx0 || x >= rx1)) continue;
                        const y = Y0 + ly;
                        const v = info[idx];
                        const rise = (v >> SEA_RISE_SHIFT) & 3;
                        const p = (y - y0) * w + (x - x0);
                        riseMap[p] = rise;
                        out[p] = markColourLut(state, renderer, base, palette, v, x, y, rise + (sun ? sunDropAt(sun, v, x, y) : 0));
                    }
                }
            }
            if (!gust) continue;
            syncChunkGust(chunk, cx, cy, gust, grassGust);
            const pawLit = chunk.pawLit;
            if (pawLit && pawLit.length) {
                const pawIdx = chunk.pawIdx;
                const pawRise = chunk.pawRise;
                for (let k = 0; k < pawLit.length; k++) {
                    const n = pawLit[k];
                    const idx = pawIdx[n];
                    if (idx < idxLo || idx >= idxHi) continue;
                    const ly = (idx / CHUNK_W) | 0;
                    const x = X0 + idx - ly * CHUNK_W;
                    if (!wholeX && (x < rx0 || x >= rx1)) continue;
                    const y = Y0 + ly;
                    const v = info[idx];
                    const rise = pawRise[n];
                    const p = (y - y0) * w + (x - x0);
                    riseMap[p] = rise;
                    out[p] = markColourLut(state, renderer, base, palette, v, x, y, rise + (sun ? sunDropAt(sun, v, x, y) : 0));
                }
            }
            if (!grassGust) continue;
            const grassLit = chunk.grassLit;
            if (grassLit && grassLit.length) {
                const grassIdx = chunk.grassIdx;
                const grassK = chunk.grassK;
                for (let k = 0; k < grassLit.length; k++) {
                    const n = grassLit[k];
                    const idx = grassIdx[n];
                    if (idx < idxLo || idx >= idxHi) continue;
                    const ly = (idx / CHUNK_W) | 0;
                    const x = X0 + idx - ly * CHUNK_W;
                    if (!wholeX && (x < rx0 || x >= rx1)) continue;
                    out[(Y0 + ly - y0) * w + (x - x0)] = GRASS_GUST_LIFT[grassK[n]];
                }
            }
        }
    }
}

function drawOverlayStaticDash(base, fx, palette, sea, cursor, out, riseMap, x0, y0, w, rx0, ry0, rx1, ry1) {
    if (!boundsIntersect(base.waterBounds, rx0, ry0, rx1, ry1)) return;
    const { cls, bx, by, tw, th } = base;
    const storm = fx.storm;
    const cw = storm ? 6 : 8;
    const ch = storm ? 3 : 4;
    const presence = storm ? 0.55 : 0.30;
    const cy0 = Math.floor(Math.max(ry0, base.waterBounds.y0) / ch);
    const cyEnd = Math.min(ry1, base.waterBounds.y1);
    const cx0 = Math.floor(Math.max(rx0, base.waterBounds.x0) / cw);
    const cxEnd = Math.min(rx1, base.waterBounds.x1);
    const caps = sea.caps;
    const sun = sea.sun;
    const staticDash = palette.staticDash;
    for (let cy = cy0; cy * ch < cyEnd; cy++) {
        for (let cx = cx0; cx * cw < cxEnd; cx++) {
            const seed = fract(Math.sin(cx * 12.9898 + cy * 78.233) * 43758.5453);
            if (fract(seed * 31.7) > presence || Math.floor(seed * 4) % 4 !== 0) continue;
            const dashX = cx * cw + Math.floor(seed * (cw - 2));
            const y = cy * ch + Math.floor(fract(seed * 7.13) * ch);
            if (y < ry0 || y >= ry1) continue;
            const ty = y - by;
            if (ty < 0 || ty >= th) continue;
            const tRow = ty * tw;
            const oRow = (y - y0) * w - x0;
            for (let x = dashX; x <= dashX + 2; x++) {
                if (x < rx0 || x >= rx1) continue;
                const p = oRow + x;
                if (riseMap[p]) continue;
                const tx = x - bx;
                if (tx < 0 || tx >= tw) continue;
                const k = cls[tRow + tx];
                if (k <= 5) out[p] = staticDash[shownStopAt(caps, cursor, sun, k, x, y)];
            }
        }
    }
}

function drawOverlayCaustics(base, causticList, shade, palette, out, x0, y0, w, rx0, ry0, rx1, ry1) {
    if (!causticList || !causticList.length || !boundsIntersect(base.causticBounds, rx0, ry0, rx1, ry1)) return;
    const { tw, th, bx, by, cls } = base;
    const ty0 = Math.max(0, ry0 - by);
    const ty1 = Math.min(th, ry1 - by);
    if (ty0 >= ty1) return;
    const start = lowerBoundTexel(causticList, 1, ty0 * tw);
    const endIdx = ty1 * tw;
    const caustics = palette.caustics;
    for (let n = start; n < causticList.length; n++) {
        const i = causticList[n];
        if (i >= endIdx) break;
        const ty = (i / tw) | 0;
        const x = bx + (i - ty * tw);
        if (x < rx0 || x >= rx1) continue;
        const y = by + ty;
        const k = cls[i];
        if (k === 2 && shade && shadeGroundAt(shade, x, y)) continue;
        out[(y - y0) * w + (x - x0)] = caustics[k];
    }
}

function drawOverlayNear(base, fx, palette, sea, cursor, out, riseMap, x0, y0, w, rx0, ry0, rx1, ry1) {
    if (!boundsIntersect(base.nearBounds, rx0, ry0, rx1, ry1)) return;
    const { tw, th, bx, by, cls, near } = base;
    const storm = fx.storm;
    const density = (storm ? STORM_DASH_DENSITY : NEAR_SHORE_DASH_DENSITY) * 256;
    const stillDensity = storm ? density : NEAR_SHORE_DASH_DENSITY * fx.stillShare * 256;
    const foamCol = palette.classes[CLS_FOAM];
    const crestCol = palette.classes[CLS_CREST];
    const stops = palette.stops;
    const caps = sea.caps;
    const sun = sea.sun;
    const nX = near.x;
    const nY = near.y;
    const nH = near.h;
    const nCap = near.cap;
    const nStill = near.still;
    for (let ci = 0; ci < 2; ci++) {
        const course = ci === 0 ? 1 : 2;
        const bucket = (((course === 2 ? 14 : 15) - fx.nearTick) % 16 + 16) % 16;
        const bStart = near.start[bucket];
        const bEnd = near.start[bucket + 1];
        const nStart = lowerBoundRange(nY, bStart, bEnd, ry0);
        for (let n = nStart; n < bEnd; n++) {
            const y = nY[n];
            if (y >= ry1) break;
            if (nH[n] >= (nStill[n] ? stillDensity : density)) continue;
            const ox = nX[n];
            if (ox + 3 <= rx0 || ox >= rx1) continue;
            const ty = y - by;
            if (ty < 0 || ty >= th) continue;
            const cap = storm && nCap[n];
            const xStart = ox > rx0 ? ox : rx0;
            const xEnd = ox + 3 < rx1 ? ox + 3 : rx1;
            const tRow = ty * tw;
            const oRow = (y - y0) * w - x0;
            for (let x = xStart; x < xEnd; x++) {
                const tx = x - bx;
                if (tx < 0 || tx >= tw) continue;
                const k = cls[tRow + tx];
                if (k > 5) continue;
                const p = oRow + x;
                if (cap) {
                    out[p] = foamCol;
                    continue;
                }
                const b = shownStopAt(caps, cursor, sun, k, x, y);
                if (course === 2) {
                    out[p] = b <= 1 ? crestCol : stops[b - 1];
                } else {
                    const r = riseMap[p] > 1 ? riseMap[p] : 1;
                    out[p] = stops[b > r ? b - r : 0];
                }
            }
        }
    }
}

function drawOverlayDeep(state, renderer, base, fx, palette, sea, out, riseMap, x0, y0, w, rx0, ry0, rx1, ry1) {
    const { tw, th, bx, by, cls, fx: fieldX, fy: fieldY, cols, rows, cycleOffset, coastField } = base;
    const storm = fx.storm;
    const lead = ((-fx.deepTick % 16) + 16) % 16;
    const trail = (lead + 1) % 16;
    const inMapDensity = storm ? STORM_DASH_DENSITY : null;
    const seaDensity = (storm ? STORM_DASH_DENSITY : DEEP_DASH_DENSITY) * 256;
    const deepTick = fx.deepTick;
    const normal0 = SWELL_SET_NORMAL[0];
    const foamCol = palette.classes[CLS_FOAM];
    const stops = palette.stops;
    const stillShare = fx.stillShare;
    const caps = sea.caps;
    const sun = sea.sun;
    const stripEnd = state.seaLutStripEnd;
    for (let cy = Math.floor(ry0 / CHUNK_H); cy * CHUNK_H < ry1; cy++) {
        const Y0 = cy * CHUNK_H;
        if (Y0 + CHUNK_H <= OCEAN_HORIZON_WORLD_Y) continue;
        const ly0 = Math.max(0, ry0 - Y0);
        const ly1 = Math.min(CHUNK_H, ry1 - Y0);
        const cellLo = ly0 * CHUNK_CELLS_X;
        const cellHi = ly1 * CHUNK_CELLS_X;
        const yOutOfTerrain = Y0 + CHUNK_H <= by || Y0 >= by + th;
        const chunkBelowStrip = Y0 >= stripEnd;
        for (let cx = Math.floor(rx0 / CHUNK_W); cx * CHUNK_W < rx1; cx++) {
            const chunk = state.chunks.get(`${cx},${cy},${storm}`);
            if (!chunk) continue;
            const capChunk = caps.get(chunkId(cx, cy)) || null;
            const capInfo = capChunk ? capChunk.info : null;
            const X0 = cx * CHUNK_W;
            const chunkOutsideTerrain = yOutOfTerrain || X0 + CHUNK_W <= bx || X0 >= bx + tw;
            if (chunkOutsideTerrain && !capInfo) continue;
            const wholeX = X0 >= rx0 && X0 + CHUNK_W <= rx1;
            const noNearCrest = chunkHasNoNearCrest(X0, Y0);
            const cIndex = chunk.index;
            const cB = chunk.B;
            const cH = chunk.h;
            const baseCellX = cx * CHUNK_CELLS_X;

            for (let bi = 0; bi < 2; bi++) {
                const bucket = bi === 0 ? lead : trail;
                const isLead = bi === 0;
                const bStart = chunk.start[bucket];
                const bEnd = chunk.start[bucket + 1];
                const nStart = ly0 > 0 ? lowerBoundRange(cIndex, bStart, bEnd, cellLo) : bStart;
                let lastWave = 0x7fffffff;
                let lastRun = 0x7fffffff;
                let lastPass = false;
                if (chunkOutsideTerrain) {
                    const fastStops = chunkBelowStrip && !sun;
                    if (fastStops && !storm && noNearCrest && wholeX && isLead) {
                        for (let n = nStart; n < bEnd; n++) {
                            const index = cIndex[n];
                            if (index >= cellHi) break;
                            const ly = index >> 7;
                            const y = Y0 + ly;
                            if (y < OCEAN_HORIZON_WORLD_Y) continue;
                            const ox = X0 + (index & 127) * 3;
                            const wave = (cB[n] + deepTick) >> 4;
                            const run = Math.floor((ox - y * normal0) / DEEP_CREST_RUN);
                            if (wave !== lastWave || run !== lastRun) {
                                lastWave = wave;
                                lastRun = run;
                                lastPass = hash12(wave + 59, run + 11) < SWELL_SET_SHARE;
                            }
                            if (!lastPass) continue;
                            const p0 = (y - y0) * w + (ox - x0);
                            const c0 = ly * CHUNK_W + (ox - X0);
                            const v0 = capInfo[c0];
                            if (v0 !== SEA_NONE) {
                                const r0 = riseMap[p0];
                                const l0 = r0 > 1 ? r0 : 1;
                                const s0 = v0 & 7;
                                out[p0] = stops[s0 > l0 ? s0 - l0 : 0];
                            }
                            const v1 = capInfo[c0 + 1];
                            if (v1 !== SEA_NONE) {
                                const r1 = riseMap[p0 + 1];
                                const l1 = r1 > 1 ? r1 : 1;
                                const s1 = v1 & 7;
                                out[p0 + 1] = stops[s1 > l1 ? s1 - l1 : 0];
                            }
                            const v2 = capInfo[c0 + 2];
                            if (v2 !== SEA_NONE) {
                                const r2 = riseMap[p0 + 2];
                                const l2 = r2 > 1 ? r2 : 1;
                                const s2 = v2 & 7;
                                out[p0 + 2] = stops[s2 > l2 ? s2 - l2 : 0];
                            }
                        }
                    } else {
                        for (let n = nStart; n < bEnd; n++) {
                            const index = cIndex[n];
                            if (index >= cellHi) break;
                            const ly = index >> 7;
                            const y = Y0 + ly;
                            if (y < OCEAN_HORIZON_WORLD_Y) continue;
                            const lc = index & 127;
                            const ox = X0 + lc * 3;
                            if (!wholeX && (ox + 3 <= rx0 || ox >= rx1)) continue;
                            const wave = (cB[n] + deepTick) >> 4;
                            const run = Math.floor((ox - y * normal0) / DEEP_CREST_RUN);
                            if (wave !== lastWave || run !== lastRun) {
                                lastWave = wave;
                                lastRun = run;
                                lastPass = hash12(wave + 59, run + 11) < SWELL_SET_SHARE;
                            }
                            if (!lastPass) continue;
                            const cap = storm && hash12(baseCellX + lc + 17, y + 31) < 0.25;
                            const bayerRow = (y & 3) << 2;
                            const oRow = (y - y0) * w - x0;
                            const capRow = ly * CHUNK_W - X0;
                            const xStart = ox > rx0 ? ox : rx0;
                            const xEnd = ox + 3 < rx1 ? ox + 3 : rx1;
                            for (let x = xStart; x < xEnd; x++) {
                                if (!isLead && WATER_BAYER4[bayerRow | (x & 3)] < 0.5) continue;
                                const p = oRow + x;
                                if (cap) { out[p] = foamCol; continue; }
                                const v = capInfo[capRow + x];
                                if (v === SEA_NONE) continue;
                                const rOld = riseMap[p];
                                const crest = noNearCrest || rOld >= 2 ? 1 : (isSeaNearCrest(x, y) ? 2 : 1);
                                const lighter = rOld > crest ? rOld : crest;
                                if (fastStops) {
                                    const s = (v & 7) > lighter ? (v & 7) - lighter : 0;
                                    out[p] = stops[s];
                                } else {
                                    out[p] = markColourLut(state, renderer, base, palette, v, x, y, lighter + (sun ? sunDropAt(sun, v, x, y) : 0));
                                }
                            }
                        }
                    }
                } else {
                    for (let n = nStart; n < bEnd; n++) {
                        const index = cIndex[n];
                        if (index >= cellHi) break;
                        const ly = index >> 7;
                        const y = Y0 + ly;
                        const lc = index & 127;
                        const ox = X0 + lc * 3;
                        if (!wholeX && (ox + 3 <= rx0 || ox >= rx1)) continue;
                        const ty = y - by;
                        const inTy = ty >= 0 && ty < th;
                        const tRow = ty * tw;
                        // Reject dry-land / shallow-stop cells before hashing.
                        if (inTy) {
                            const tx0 = ox - bx;
                            if (tx0 >= 0 && tx0 + 2 < tw) {
                                const p0 = tRow + tx0;
                                const kA = cls[p0], kB = cls[p0 + 1], kC = cls[p0 + 2];
                                if ((kA < 2 || (kA > 5 && kA !== CLS_EMPTY))
                                    && (kB < 2 || (kB > 5 && kB !== CLS_EMPTY))
                                    && (kC < 2 || (kC > 5 && kC !== CLS_EMPTY))) continue;
                            }
                        } else if (y < OCEAN_HORIZON_WORLD_Y) {
                            continue;
                        }
                        const wave = (cB[n] + deepTick) >> 4;
                        const run = Math.floor((ox - y * normal0) / DEEP_CREST_RUN);
                        if (wave !== lastWave || run !== lastRun) {
                            lastWave = wave;
                            lastRun = run;
                            lastPass = hash12(wave + 59, run + 11) < SWELL_SET_SHARE;
                        }
                        if (!lastPass) continue;
                        const hq = cH[n];
                        const cap = storm && hash12(baseCellX + lc + 17, y + 31) < 0.25;
                        const bayerRow = (y & 3) << 2;
                        const oRow = (y - y0) * w - x0;
                        const capRow = ly * CHUNK_W - X0;
                        const xStart = ox > rx0 ? ox : rx0;
                        const xEnd = ox + 3 < rx1 ? ox + 3 : rx1;
                        let origin = -1;
                        let calm = 1;
                        for (let x = xStart; x < xEnd; x++) {
                            if (!isLead && WATER_BAYER4[bayerRow | (x & 3)] < 0.5) continue;
                            const tx = x - bx;
                            const k0 = inTy && tx >= 0 && tx < tw ? cls[tRow + tx] : CLS_EMPTY;
                            if (k0 === CLS_EMPTY) {
                                if (y < OCEAN_HORIZON_WORLD_Y || hq >= seaDensity) continue;
                            } else {
                                if (k0 > 5 || k0 < 2) continue;
                                if (origin < 0) {
                                    const fc = Math.floor((ox - fieldX) / 2);
                                    const fr = Math.floor((y - fieldY) / 2);
                                    if (fc < 0 || fr < 0 || fc >= cols || fr >= rows) {
                                        origin = 255;
                                    } else {
                                        const fCell = fr * cols + fc;
                                        origin = cycleOffset[fCell];
                                        if (origin === 255 && (coastField[fCell * 2 + 1] & STILL_FLAGS) === STILL_FLAGS) calm = stillShare;
                                    }
                                }
                                if (origin !== 255) continue;
                                const density = (inMapDensity ?? (k0 >= 3 ? DEEP_DASH_DENSITY : NEAR_SHORE_DASH_DENSITY) * calm) * 256;
                                if (hq >= density) continue;
                            }
                            const p = oRow + x;
                            if (cap) { out[p] = foamCol; continue; }
                            const v = capInfo ? capInfo[capRow + x] : SEA_NONE;
                            if (k0 === CLS_EMPTY && v === SEA_NONE) continue;
                            const rOld = riseMap[p];
                            const crest = !noNearCrest && (v & 7) !== SEA_NONE && rOld < 2 && isSeaNearCrest(x, y) ? 2 : 1;
                            const lighter = rOld > crest ? rOld : crest;
                            out[p] = (v & 7) === SEA_NONE
                                ? stops[k0 > lighter ? k0 - lighter : 0]
                                : markColourLut(state, renderer, base, palette, v, x, y, lighter + (sun ? sunDropAt(sun, v, x, y) : 0));
                        }
                    }
                }
            }
        }
    }
}

function drawOverlayStill(base, gust, palette, out, x0, y0, w, rx0, ry0, rx1, ry1) {
    const still = base.still;
    if (!gust || !still || still.blocks <= 0) return;
    const stops = palette.stops;
    const crestCol = palette.classes[CLS_CREST];
    const bStart = lowerBoundRange(still.blockY, 0, still.blocks, ry0 - STILL_BLOCK_H + 1);
    for (let b = bStart; b < still.blocks; b++) {
        const by0 = still.blockY[b];
        if (by0 >= ry1) break;
        const bx0 = still.blockX[b];
        if (bx0 + STILL_BLOCK_W <= rx0 || bx0 >= rx1) continue;
        if (gustBound(gust, bx0, by0, STILL_BLOCK_W, STILL_BLOCK_H) <= still.blockNeed[b]) continue;
        const nEnd = still.start[b + 1];
        for (let n = still.start[b]; n < nEnd; n++) {
            const x = still.x[n];
            const y = still.y[n];
            if (x < rx0 || x >= rx1 || y < ry0 || y >= ry1 || gustAt(gust, x, y) <= still.need[n]) continue;
            const c = still.colour[n];
            out[(y - y0) * w + (x - x0)] = c === STILL_CREST ? crestCol : stops[c];
        }
    }
}

function drawOverlaySpecks(base, palette, out, x0, y0, w, rx0, ry0, rx1, ry1) {
    const specks = base.specks;
    if (!specks.length || !boundsIntersect(base.specksBounds, rx0, ry0, rx1, ry1)) return;
    const { tw, th, bx, by, cls } = base;
    const ty0 = Math.max(0, ry0 - by);
    const ty1 = Math.min(th, ry1 - by);
    if (ty0 >= ty1) return;
    const start = lowerBoundTexel(specks, 1, ty0 * tw);
    const endIdx = ty1 * tw;
    const specCols = palette.specks;
    for (let n = start; n < specks.length; n++) {
        const i = specks[n];
        if (i >= endIdx) break;
        const ty = (i / tw) | 0;
        const x = bx + (i - ty * tw);
        if (x < rx0 || x >= rx1) continue;
        out[(by + ty - y0) * w + (x - x0)] = specCols[cls[i]];
    }
}

function drawOverlayRain(base, fx, palette, sea, cursor, out, x0, y0, w, rx0, ry0, rx1, ry1) {
    if (!(fx.rain > 0) || !boundsIntersect(base.waterBounds, rx0, ry0, rx1, ry1)) return;
    const { tw, th, bx, by, cls, waterGrid } = base;
    const storm = fx.storm;
    const clock = fx.clock;
    const sw = storm ? 8 : 12;
    const sh = storm ? 4 : 6;
    const rx = storm ? 2 : 4;
    const ry = storm ? 1 : 2;
    const live = 0.55 * fx.rain;
    const rCy0 = Math.floor(Math.max(ry0, base.waterBounds.y0) / sh);
    const rCyEnd = Math.min(ry1, base.waterBounds.y1);
    const rCx0 = Math.floor(Math.max(rx0, base.waterBounds.x0) / sw);
    const rCxEnd = Math.min(rx1, base.waterBounds.x1);
    const wBits = waterGrid.bits;
    const wCols = waterGrid.cols;
    const wRows = waterGrid.rows;
    const wGx0 = waterGrid.gx0;
    const wGy0 = waterGrid.gy0;
    const foamCol = palette.classes[CLS_FOAM];
    const stops = palette.stops;
    const caps = sea.caps;
    const sun = sea.sun;
    const ringTick = fx.ringTick;
    for (let cy = rCy0; cy * sh < rCyEnd; cy++) {
        const cellY0 = cy * sh;
        const gr0 = (cellY0 - wGy0) >> 3;
        if (storm) {
            if (gr0 < 0 || gr0 >= wRows) continue;
            const wRowOff = gr0 * wCols;
            for (let cx = rCx0; cx * sw < rCxEnd; cx++) {
                const cellX0 = cx * sw;
                const gc = (cellX0 - wGx0) >> 4;
                if (gc < 0 || gc >= wCols) continue;
                const bit = wRowOff + gc;
                if (!(wBits[bit >> 3] & (1 << (bit & 7)))) continue;
                const seed = latticeHash12(cx + 41, cy + 7);
                let stage = 2;
                let life = 0;
                if (clock > 0) {
                    const s = ringTick + Math.floor(seed * 5);
                    life = Math.floor(s / 5);
                    stage = s % 5;
                    if (stage > 2 || latticeHash12(cx + 43, cy + 11 + life * 4096) >= live) continue;
                } else if (seed >= Math.min(0.20, live)) {
                    continue;
                }
                const centreX = cellX0 + rx + Math.floor(latticeHash12(cx + 47, cy + 13 + life * 4096) * (sw - rx * 2));
                const centreY = cellY0 + ry + Math.floor(latticeHash12(cx + 29, cy + 17 + life * 4096) * (sh - ry * 2));
                const offsets = RING_STAGES[stage];
                for (let oi = 0; oi < offsets.length; oi++) {
                    const x = centreX + offsets[oi][0];
                    const y = centreY + offsets[oi][1];
                    if (x < rx0 || x >= rx1 || y < ry0 || y >= ry1) continue;
                    const tx = x - bx;
                    const ty = y - by;
                    if (tx < 0 || ty < 0 || tx >= tw || ty >= th) continue;
                    const k = cls[ty * tw + tx];
                    if (k > 5) continue;
                    const b = shownStopAt(caps, cursor, sun, k, x, y);
                    out[(y - y0) * w + (x - x0)] = b === 0 ? foamCol : stops[b - 1];
                }
            }
        } else {
            const gr1 = (cellY0 + sh - 1 - wGy0) >> 3;
            const rA = gr0 < 0 ? 0 : gr0;
            const rB = gr1 >= wRows ? wRows - 1 : gr1;
            if (rA > rB) continue;
            for (let cx = rCx0; cx * sw < rCxEnd; cx++) {
                const cellX0 = cx * sw;
                const gc0 = (cellX0 - wGx0) >> 4;
                const gc1 = (cellX0 + sw - 1 - wGx0) >> 4;
                const cA = gc0 < 0 ? 0 : gc0;
                const cB = gc1 >= wCols ? wCols - 1 : gc1;
                if (cA > cB) continue;
                let hasW = false;
                for (let r = rA; r <= rB && !hasW; r++) {
                    const rowBit = r * wCols;
                    for (let c = cA; c <= cB; c++) {
                        const bit = rowBit + c;
                        if (wBits[bit >> 3] & (1 << (bit & 7))) { hasW = true; break; }
                    }
                }
                if (!hasW) continue;
                const seed = latticeHash12(cx + 41, cy + 7);
                let stage = 2;
                let life = 0;
                if (clock > 0) {
                    const s = ringTick + Math.floor(seed * 5);
                    life = Math.floor(s / 5);
                    stage = s % 5;
                    if (stage > 3 || latticeHash12(cx + 43, cy + 11 + life * 4096) >= live) continue;
                } else if (seed >= Math.min(0.20, live)) {
                    continue;
                }
                const centreX = cellX0 + rx + Math.floor(latticeHash12(cx + 47, cy + 13 + life * 4096) * (sw - rx * 2));
                const centreY = cellY0 + ry + Math.floor(latticeHash12(cx + 29, cy + 17 + life * 4096) * (sh - ry * 2));
                const offsets = RING_STAGES[stage];
                for (let oi = 0; oi < offsets.length; oi++) {
                    const x = centreX + offsets[oi][0];
                    const y = centreY + offsets[oi][1];
                    if (x < rx0 || x >= rx1 || y < ry0 || y >= ry1) continue;
                    const tx = x - bx;
                    const ty = y - by;
                    if (tx < 0 || ty < 0 || tx >= tw || ty >= th) continue;
                    const k = cls[ty * tw + tx];
                    if (k > 5) continue;
                    const b = shownStopAt(caps, cursor, sun, k, x, y);
                    out[(y - y0) * w + (x - x0)] = b === 0 ? foamCol : stops[b - 1];
                }
            }
        }
    }
}

function drawOverlaySwash(base, palette, collarList, eddyList, swashList, swashBigList, fx, out, mask, glowOut, x0, y0, w, rx0, ry0, rx1, ry1) {
    const { tw, th, bx, by, cls } = base;
    const ty0 = Math.max(0, ry0 - by);
    const ty1 = Math.min(th, ry1 - by);
    if (ty0 >= ty1) return;
    const startIdx = ty0 * tw;
    const endIdx = ty1 * tw;
    const stops = palette.stops;
    const foamCol = palette.classes[CLS_FOAM];
    const pClasses = palette.classes;

    const tick = fx.deepTick;
    if (fx.rain > 0 && fx.swash) {
        for (const { x, y, dx, dy, bay } of base.runoff) {
            if (x < rx0 || x >= rx1 || y < ry0 || y >= ry1 || fx.rain <= (bay * 3 % 4) * 0.1875) continue;
            const age = (tick + bay * 5) % 12;
            const lead = posMod(dy - 6 - age * 3, 12);
            out[(y - y0) * w + (x - x0)] = dx === 0 && lead < 4 ? foamCol : stops[2];
        }
    }
    const threads = base.threads;
    if (threads.length && boundsIntersect(base.threadsBounds, rx0, ry0, rx1, ry1)) {
        for (let n = lowerBoundTexel(threads, 4, startIdx); n < threads.length; n += 4) {
            const i = threads[n];
            if (i >= endIdx) break;
            const ty = (i / tw) | 0;
            const x = bx + (i - ty * tw);
            if (x < rx0 || x >= rx1) continue;
            const y = by + ty;
            const stroke = canalStroke(x, y, threads[n + 1], threads[n + 2], threads[n + 3], tick, fx.rain);
            if (stroke) out[(y - y0) * w + (x - x0)] = palette.canal[stroke][cls[i]];
        }
    }
    if (collarList.length && boundsIntersect(base.collarBounds, rx0, ry0, rx1, ry1)) {
        for (let n = lowerBoundTexel(collarList, 1, startIdx); n < collarList.length; n++) {
            const i = collarList[n];
            if (i >= endIdx) break;
            const ty = (i / tw) | 0;
            const x = bx + (i - ty * tw);
            if (x < rx0 || x >= rx1) continue;
            const p = (by + ty - y0) * w + (x - x0);
            out[p] = foamCol;
            mask[p] = 1;
        }
    }
    if (eddyList.length && boundsIntersect(base.eddyBounds, rx0, ry0, rx1, ry1)) {
        for (let n = lowerBoundTexel(eddyList, 1, startIdx); n < eddyList.length; n++) {
            const i = eddyList[n];
            if (i >= endIdx) break;
            const ty = (i / tw) | 0;
            const x = bx + (i - ty * tw);
            if (x < rx0 || x >= rx1) continue;
            const p = (by + ty - y0) * w + (x - x0);
            out[p] = foamCol;
            mask[p] = 1;
        }
    }
    if (swashList && boundsIntersect(base.swashBounds, rx0, ry0, rx1, ry1)) {
        if (swashList.length) {
            for (let k = lowerBoundTexel(swashList, 2, startIdx); k < swashList.length; k += 2) {
                const i = swashList[k];
                if (i >= endIdx) break;
                const ty = (i / tw) | 0;
                const x = bx + (i - ty * tw);
                if (x < rx0 || x >= rx1) continue;
                const p = (by + ty - y0) * w + (x - x0);
                const code = swashList[k + 1];
                const c = code & SWASH_CLASS;
                if (c !== cls[i]) {
                    out[p] = pClasses[c];
                    mask[p] = 1;
                }
                if (glowOut && (code & SWASH_GLOW)) glowOut[p] = SURF_GLOW_U32;
            }
        }
        if (swashBigList.length) {
            for (let k = lowerBoundTexel(swashBigList, 2, startIdx); k < swashBigList.length; k += 2) {
                const i = swashBigList[k];
                if (i >= endIdx) break;
                const ty = (i / tw) | 0;
                const x = bx + (i - ty * tw);
                if (x < rx0 || x >= rx1) continue;
                const p = (by + ty - y0) * w + (x - x0);
                const code = swashBigList[k + 1];
                const c = code & SWASH_CLASS;
                out[p] = c && c !== cls[i] ? pClasses[c] : 0;
                mask[p] = 1;
                if (glowOut) glowOut[p] = code & SWASH_GLOW ? SURF_GLOW_U32 : 0;
            }
        }
    }
}

// `sea`: the frame's cap chunks (`caps`), the sunlit tile and its offset
// (`sun`, null when off) and the gust field (`gust`, null in calm air).
// `plan`: `{ full, dirtyRects, updateGlow }` — when `!full`, clears, draws and
// uploads only the dirty chunk/row rectangles (including newly transparent pixels).
export function rebuildOverlay(state, base, fx, palette, rect, renderer, sea, plan, drawStarlight) {
    const parts = state.stats.overlayParts;
    parts.clearMs = 0;
    parts.rippleMs = 0;
    parts.capsMs = 0;
    parts.staticDashMs = 0;
    parts.causticsMs = 0;
    parts.nearMs = 0;
    parts.deepMs = 0;
    parts.starlightMs = 0;
    parts.stillMs = 0;
    parts.specksMs = 0;
    parts.rainMs = 0;
    parts.swashMs = 0;
    parts.uploadMs = 0;

    let t0 = performance.now();
    const { x0, y0, w, h } = rect;
    const full = Boolean(plan?.full);
    const layer = layerCanvas(state.overlay, w, h, false);
    const needFull = full || layer.resized;
    const out = layer.u32;
    const cells = w * h;
    let mask = state.mask;
    let riseMap = state.rise;
    const allocMask = !mask || mask.length !== cells;
    if (allocMask) {
        mask = state.mask = new Uint8Array(cells);
        riseMap = state.rise = new Uint8Array(cells);
    } else if (!riseMap || riseMap.length !== cells) {
        riseMap = state.rise = new Uint8Array(cells);
    }
    const dirtyRects = needFull || allocMask ? [{ x0, y0, x1: x0 + w, y1: y0 + h }] : plan.dirtyRects;
    if (needFull || allocMask) {
        if (!layer.resized) out.fill(0);
        if (!allocMask) {
            mask.fill(0);
            riseMap.fill(0);
        }
    } else {
        for (let d = 0; d < dirtyRects.length; d++) {
            const dr = dirtyRects[d];
            clearSubRect(out, w, x0, y0, dr.x0, dr.y0, dr.x1, dr.y1);
            clearSubRect(mask, w, x0, y0, dr.x0, dr.y0, dr.x1, dr.y1);
            clearSubRect(riseMap, w, x0, y0, dr.x0, dr.y0, dr.x1, dr.y1);
        }
    }
    let t1 = performance.now();
    parts.clearMs = t1 - t0;

    const clock = fx.clock;
    const shade = fx.caustics ? (renderer._shadeFieldState?.ready?.field || null) : null;
    const causticList = fx.caustics ? base.caustic[clock > 0 ? Math.floor(fx.t * 0.004 * clock) % 8 : 0] : null;
    const collarList = base.collars[Math.floor(fx.t * clock / 300) % 3];
    const eddyList = base.eddies[Math.floor(fx.t * 0.003 * clock) % 2];
    const swashList = clock > 0 && fx.swash ? base.swash[posMod(fx.swashStep, SWASH_WAVE)] : null;
    const swashBigList = clock > 0 && fx.swash ? base.swashBig[posMod(fx.swashStep, SWASH_SET)] : null;
    const capCursor = { id: -1, chunk: null };

    // Update glow layer only when needed (swash/surfGlow/rect changed).
    const wantGlow = clock > 0 && fx.swash && fx.surfGlow > 0;
    const doGlow = wantGlow && (needFull || plan.updateGlow || !state.glowValid);
    let glow = null;
    let glowOut = null;
    let glowFull = false;
    if (doGlow) {
        glow = layerCanvas(state.glow, w, h, false);
        glowOut = glow.u32;
        glowFull = needFull || glow.resized || !state.glowValid;
        if (glowFull) {
            if (!glow.resized) glowOut.fill(0);
        } else {
            for (let d = 0; d < dirtyRects.length; d++) {
                const dr = dirtyRects[d];
                clearSubRect(glowOut, w, x0, y0, dr.x0, dr.y0, dr.x1, dr.y1);
            }
        }
    } else if (!wantGlow) {
        state.glowLive = false;
        state.glowValid = false;
    }

    let dirtyArea = 0;
    for (let d = 0; d < dirtyRects.length; d++) {
        const dr = dirtyRects[d];
        const rx0 = dr.x0;
        const ry0 = dr.y0;
        const rx1 = dr.x1;
        const ry1 = dr.y1;
        if (rx0 >= rx1 || ry0 >= ry1) continue;
        dirtyArea += (rx1 - rx0) * (ry1 - ry0);

        t0 = performance.now();
        if (clock > 0) drawOverlayRipple(base, fx, palette, out, x0, y0, w, rx0, ry0, rx1, ry1);
        t1 = performance.now(); parts.rippleMs += t1 - t0; t0 = t1;

        drawOverlayCaps(state, renderer, base, fx, palette, sea, out, riseMap, x0, y0, w, rx0, ry0, rx1, ry1);
        t1 = performance.now(); parts.capsMs += t1 - t0; t0 = t1;

        if (clock <= 0) drawOverlayStaticDash(base, fx, palette, sea, capCursor, out, riseMap, x0, y0, w, rx0, ry0, rx1, ry1);
        t1 = performance.now(); parts.staticDashMs += t1 - t0; t0 = t1;

        if (causticList) drawOverlayCaustics(base, causticList, shade, palette, out, x0, y0, w, rx0, ry0, rx1, ry1);
        t1 = performance.now(); parts.causticsMs += t1 - t0; t0 = t1;

        if (clock > 0) {
            drawOverlayNear(base, fx, palette, sea, capCursor, out, riseMap, x0, y0, w, rx0, ry0, rx1, ry1);
            t1 = performance.now(); parts.nearMs += t1 - t0; t0 = t1;

            drawOverlayDeep(state, renderer, base, fx, palette, sea, out, riseMap, x0, y0, w, rx0, ry0, rx1, ry1);
            t1 = performance.now(); parts.deepMs += t1 - t0; t0 = t1;
        }

        drawStarlight(renderer, fx, palette, sea, capCursor, out, riseMap, x0, y0, w, rx0, ry0, rx1, ry1);
        t1 = performance.now(); parts.starlightMs += t1 - t0; t0 = t1;

        if (clock > 0 && fx.stillPaws && sea.gust) drawOverlayStill(base, sea.gust, palette, out, x0, y0, w, rx0, ry0, rx1, ry1);
        t1 = performance.now(); parts.stillMs += t1 - t0; t0 = t1;

        drawOverlaySpecks(base, palette, out, x0, y0, w, rx0, ry0, rx1, ry1);
        t1 = performance.now(); parts.specksMs += t1 - t0; t0 = t1;

        if (fx.rain > 0) drawOverlayRain(base, fx, palette, sea, capCursor, out, x0, y0, w, rx0, ry0, rx1, ry1);
        t1 = performance.now(); parts.rainMs += t1 - t0; t0 = t1;

        drawOverlaySwash(base, palette, collarList, eddyList, swashList, swashBigList, fx, out, mask, glowOut, x0, y0, w, rx0, ry0, rx1, ry1);
        t1 = performance.now(); parts.swashMs += t1 - t0;
    }

    // Upload dirty region(s): coalesce scattered dirty rects into a single
    // upload when >2 rects or union overhead is small to avoid per-call Skia barriers.
    const uploadDirty = (targetLayer, isFull) => {
        if (isFull) {
            targetLayer.ctx.putImageData(targetLayer.image, 0, 0);
            return;
        }
        if (dirtyRects.length === 1) {
            const dr = dirtyRects[0];
            if (dr.x0 < dr.x1 && dr.y0 < dr.y1) {
                if (dr.x0 === x0 && dr.y0 === y0 && dr.x1 === x0 + w && dr.y1 === y0 + h) {
                    targetLayer.ctx.putImageData(targetLayer.image, 0, 0);
                } else {
                    targetLayer.ctx.putImageData(targetLayer.image, 0, 0, dr.x0 - x0, dr.y0 - y0, dr.x1 - dr.x0, dr.y1 - dr.y0);
                }
            }
            return;
        }
        let ux0 = x0 + w, uy0 = y0 + h, ux1 = x0, uy1 = y0;
        for (let d = 0; d < dirtyRects.length; d++) {
            const dr = dirtyRects[d];
            if (dr.x0 >= dr.x1 || dr.y0 >= dr.y1) continue;
            if (dr.x0 < ux0) ux0 = dr.x0;
            if (dr.y0 < uy0) uy0 = dr.y0;
            if (dr.x1 > ux1) ux1 = dr.x1;
            if (dr.y1 > uy1) uy1 = dr.y1;
        }
        if (ux0 >= ux1 || uy0 >= uy1) return;
        const unionArea = (ux1 - ux0) * (uy1 - uy0);
        if (dirtyRects.length > 2 || unionArea <= dirtyArea * 1.6) {
            if (ux0 === x0 && uy0 === y0 && ux1 === x0 + w && uy1 === y0 + h) {
                targetLayer.ctx.putImageData(targetLayer.image, 0, 0);
            } else {
                targetLayer.ctx.putImageData(targetLayer.image, 0, 0, ux0 - x0, uy0 - y0, ux1 - ux0, uy1 - uy0);
            }
            return;
        }
        for (let d = 0; d < dirtyRects.length; d++) {
            const dr = dirtyRects[d];
            if (dr.x0 < dr.x1 && dr.y0 < dr.y1) {
                targetLayer.ctx.putImageData(targetLayer.image, 0, 0, dr.x0 - x0, dr.y0 - y0, dr.x1 - dr.x0, dr.y1 - dr.y0);
            }
        }
    };
    t0 = performance.now();
    if (doGlow) {
        let glowing = false;
        if (boundsIntersect(base.swashBounds, x0, y0, x0 + w, y0 + h)) {
            const gy0 = Math.max(0, base.swashBounds.y0 - y0);
            const gy1 = Math.min(h, base.swashBounds.y1 - y0);
            const gx0 = Math.max(0, base.swashBounds.x0 - x0);
            const gx1 = Math.min(w, base.swashBounds.x1 - x0);
            for (let ly = gy0; ly < gy1 && !glowing; ly++) {
                const row = ly * w;
                for (let lx = gx0; lx < gx1; lx++) {
                    if (glowOut[row + lx]) { glowing = true; break; }
                }
            }
        }
        if (glowing) {
            uploadDirty(glow, glowFull);
            glow.x = x0;
            glow.y = y0;
            state.glowLive = true;
            state.glowValid = true;
        } else {
            state.glowLive = false;
            state.glowValid = false;
        }
    }
    uploadDirty(layer, needFull || allocMask);
    parts.uploadMs = performance.now() - t0;
    layer.x = x0;
    layer.y = y0;
    return dirtyArea;
}

// Plan dirty chunk/row rectangles for a warm overlay rebuild, keeping the
// resulting pixels identical to a full rebuild while skipping untouched areas.
function starlightBoundsFor(fx, glint, view, y1) {
    if (!(fx.starlight > 0) || glint?.kind !== 3) return null;
    const gx = view.x0 + (glint.body?.xFrac ?? 0.5) * (view.x1 - view.x0);
    const grow = 0.12 * (glint.growScale ?? 1);
    const maxHalf = 0.95 * (5 + (y1 + 0.5 - view.y0) * grow);
    return { x0: Math.floor(gx - maxHalf) - 3, y0: fx.horizonTop, x1: Math.ceil(gx + maxHalf) + 3, y1 };
}

export function planOverlayDirty(state, base, fx, rect, view, glint, sun, gust, tokens, newDeepChunks, newCapChunks, capsSwapped) {
    const prev = state.overlayTokens;
    const { x0, y0, w, h } = rect;
    const x1 = x0 + w;
    const y1 = y0 + h;
    const reasons = [];
    const changed = new Set();
    if (!prev || !state.overlayValid) {
        state.prevStarlightBounds = starlightBoundsFor(fx, glint, view, y1);
        return { full: true, dirtyRects: [{ x0, y0, x1, y1 }], reasons: ['init'], updateGlow: true, maskChangedBounds: { x0, y0, x1, y1 } };
    }
    for (let idx = 0; idx < tokens.length; idx++) {
        if (tokens[idx] !== prev[idx]) {
            const name = OVERLAY_REASON_NAMES[idx];
            if (name && !changed.has(name)) {
                changed.add(name);
                reasons.push(name);
                state.stats.overlayReasons[name]++;
            }
        }
    }
    if ((newDeepChunks.length || newCapChunks.length) && !changed.has('pending')) {
        changed.add('pending');
        reasons.push('pending');
        state.stats.overlayReasons.pending++;
    }
    if (!changed.size) return null;

    // Structural / global changes force a clean full-overlay rebuild.
    if (changed.has('base') || changed.has('palette') || changed.has('rect')
        || changed.has('clock') || changed.has('sea') || changed.has('horizon') || changed.has('sun')) {
        state.prevStarlightBounds = starlightBoundsFor(fx, glint, view, y1);
        return { full: true, dirtyRects: [{ x0, y0, x1, y1 }], reasons, updateGlow: true, maskChangedBounds: { x0, y0, x1, y1 } };
    }

    const cX0 = Math.floor(x0 / CHUNK_W);
    const cY0 = Math.floor(y0 / CHUNK_H);
    const cX1 = Math.floor((x1 - 1) / CHUNK_W);
    const cY1 = Math.floor((y1 - 1) / CHUNK_H);
    const gridW = cX1 - cX0 + 1;
    const gridH = cY1 - cY0 + 1;
    const dirtyGrid = new Uint8Array(gridW * gridH);
    const extraRects = [];
    let anyDirty = false;
    const markChunk = (cx, cy) => {
        if (cx < cX0 || cx > cX1 || cy < cY0 || cy > cY1) return;
        dirtyGrid[(cy - cY0) * gridW + (cx - cX0)] = 1;
        anyDirty = true;
    };
    const markBounds = (b) => {
        if (!hasBounds(b)) return;
        const bx0 = Math.max(x0, b.x0);
        const by0 = Math.max(y0, b.y0);
        const bx1 = Math.min(x1, b.x1);
        const by1 = Math.min(y1, b.y1);
        if (bx0 >= bx1 || by0 >= by1) return;
        extraRects.push({ x0: bx0, y0: by0, x1: bx1, y1: by1 });
        anyDirty = true;
    };

    // Track exact union bounds of any mask-writing feature that changed (for path reuse).
    const maskBounds = createBounds();
    const expandMaskBounds = (b) => {
        if (!hasBounds(b)) return;
        expandBounds(maskBounds, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
    };

    if (changed.has('drift') || capsSwapped) {
        for (let cy = cY0; cy <= cY1; cy++) {
            for (let cx = cX0; cx <= cX1; cx++) {
                const chunk = state.caps.get(chunkId(cx, cy));
                if (chunk && !chunk.driftFree) markChunk(cx, cy);
            }
        }
    }
    for (let i = 0; i < newDeepChunks.length; i++) markChunk(newDeepChunks[i][0], newDeepChunks[i][1]);
    for (let i = 0; i < newCapChunks.length; i++) markChunk(newCapChunks[i][0], newCapChunks[i][1]);

    if (changed.has('deep')) {
        const storm = fx.storm;
        for (let cy = cY0; cy <= cY1; cy++) {
            if ((cy + 1) * CHUNK_H <= OCEAN_HORIZON_WORLD_Y) continue;
            for (let cx = cX0; cx <= cX1; cx++) {
                if (state.chunks.has(`${cx},${cy},${storm}`)) markChunk(cx, cy);
            }
        }
        markBounds(base.threadsBounds);
        const curStar = starlightBoundsFor(fx, glint, view, y1);
        if (curStar) markBounds(curStar);
    }
    if (changed.has('starlight') || changed.has('glint')) {
        const prevStar = state.prevStarlightBounds;
        if (prevStar) markBounds(prevStar);
        const cur = starlightBoundsFor(fx, glint, view, y1);
        if (cur) markBounds(cur);
        state.prevStarlightBounds = cur;
    }
    if (changed.has('near')) markBounds(base.nearBounds);
    if (changed.has('rain')) markBounds(base.threadsBounds);
    if (changed.has('still')) {
        markBounds(base.nearBounds);
        markBounds(base.stillWaterBounds);
    }
    if (changed.has('ripple')) markBounds(base.rippleBounds);
    if (changed.has('caustics') || changed.has('shade')) markBounds(base.causticBounds);
    if (changed.has('rain') || changed.has('ring')) markBounds(base.waterBounds);
    if (changed.has('collar')) { markBounds(base.collarBounds); expandMaskBounds(base.collarBounds); }
    if (changed.has('eddy')) { markBounds(base.eddyBounds); expandMaskBounds(base.eddyBounds); }
    const updateGlow = changed.has('swash') || changed.has('surfGlow');
    if (changed.has('swash')) {
        markBounds(base.swashBounds);
        expandMaskBounds(base.swashBounds);
    } else if (changed.has('surfGlow') && fx.clock > 0 && fx.swash && fx.surfGlow > 0) {
        // Glow toggled on without a swash step: repaint all visible swashBounds.
        markBounds(base.swashBounds);
    }

    if (changed.has('gust') || changed.has('grass') || changed.has('still')) {
        for (let cy = cY0; cy <= cY1; cy++) {
            for (let cx = cX0; cx <= cX1; cx++) {
                const chunk = state.caps.get(chunkId(cx, cy));
                if (!chunk) continue;
                if (syncChunkGust(chunk, cx, cy, gust, fx.grassGust)) markChunk(cx, cy);
            }
        }
        const still = base.still;
        if (still && still.blocks > 0) {
            if (!state.stillWasActive || state.stillWasActive.length !== still.blocks) {
                state.stillWasActive = new Uint8Array(still.blocks);
            }
            const wasActive = state.stillWasActive;
            const activeNow = fx.clock > 0 && fx.stillPaws && gust != null;
            const bStart = lowerBoundRange(still.blockY, 0, still.blocks, y0 - STILL_BLOCK_H + 1);
            const stillDirty = createBounds();
            for (let b = bStart; b < still.blocks; b++) {
                const by0 = still.blockY[b];
                if (by0 >= y1) break;
                const bx0 = still.blockX[b];
                if (bx0 + STILL_BLOCK_W <= x0 || bx0 >= x1) continue;
                const nowOn = activeNow && gustBound(gust, bx0, by0, STILL_BLOCK_W, STILL_BLOCK_H) > still.blockNeed[b] ? 1 : 0;
                if (nowOn || wasActive[b]) expandBounds(stillDirty, bx0, by0, STILL_BLOCK_W, STILL_BLOCK_H);
                wasActive[b] = nowOn;
            }
            if (hasBounds(stillDirty)) markBounds(stillDirty);
        }
    }

    if (!anyDirty) {
        // Every changed input (e.g. light gust step) produced zero actual pixel deltas.
        return { full: false, dirtyRects: [], reasons, updateGlow, maskChangedBounds: hasBounds(maskBounds) ? maskBounds : null };
    }

    // Fold any extraRects into the chunk grid unless the entire dirty set is a
    // single small sub-chunk rect with no dirty chunks (e.g. collar/eddy step).
    let chunkDirtyCount = 0;
    for (let i = 0; i < dirtyGrid.length; i++) if (dirtyGrid[i]) chunkDirtyCount++;

    const dirtyRects = [];
    if (chunkDirtyCount === 0 && extraRects.length) {
        // Merge extraRects into one tight union rect clipped to `rect` — handles
        // tiny shore-only updates (swash, collar, eddy, ripple, near) without
        // expanding out to 384x192 chunk boundaries over open sea.
        let ux0 = x1, uy0 = y1, ux1 = x0, uy1 = y0;
        for (let i = 0; i < extraRects.length; i++) {
            const er = extraRects[i];
            if (er.x0 < ux0) ux0 = er.x0;
            if (er.y0 < uy0) uy0 = er.y0;
            if (er.x1 > ux1) ux1 = er.x1;
            if (er.y1 > uy1) uy1 = er.y1;
        }
        if (ux0 < ux1 && uy0 < uy1) dirtyRects.push({ x0: ux0, y0: uy0, x1: ux1, y1: uy1 });
    } else {
        for (let i = 0; i < extraRects.length; i++) {
            const er = extraRects[i];
            const ex0 = Math.floor(er.x0 / CHUNK_W);
            const ey0 = Math.floor(er.y0 / CHUNK_H);
            const ex1 = Math.floor((er.x1 - 1) / CHUNK_W);
            const ey1 = Math.floor((er.y1 - 1) / CHUNK_H);
            for (let cy = ey0; cy <= ey1; cy++) {
                for (let cx = ex0; cx <= ex1; cx++) markChunk(cx, cy);
            }
        }
        // Merge horizontally adjacent dirty chunks on each chunk row, then merge
        // vertically adjacent strips sharing `(x0, x1)` so multi-row dirty bands
        // (e.g. every `deep` tick below horizon) clear, draw, and upload once.
        let totalDirtyChunks = 0;
        for (let i = 0; i < dirtyGrid.length; i++) if (dirtyGrid[i]) totalDirtyChunks++;
        if (totalDirtyChunks === dirtyGrid.length) {
            return { full: true, dirtyRects: [{ x0, y0, x1, y1 }], reasons, updateGlow, maskChangedBounds: hasBounds(maskBounds) ? maskBounds : null };
        }
        let prevStrips = [];
        for (let gy = 0; gy < gridH; gy++) {
            const ry0 = Math.max(y0, (cY0 + gy) * CHUNK_H);
            const ry1 = Math.min(y1, (cY0 + gy + 1) * CHUNK_H);
            const curStrips = [];
            let gx = 0;
            while (gx < gridW) {
                while (gx < gridW && !dirtyGrid[gy * gridW + gx]) gx++;
                if (gx >= gridW) break;
                const startGx = gx;
                while (gx < gridW && dirtyGrid[gy * gridW + gx]) gx++;
                const rx0 = Math.max(x0, (cX0 + startGx) * CHUNK_W);
                const rx1 = Math.min(x1, (cX0 + gx) * CHUNK_W);
                if (rx0 >= rx1 || ry0 >= ry1) continue;
                let merged = null;
                for (let pi = 0; pi < prevStrips.length; pi++) {
                    const ps = prevStrips[pi];
                    if (ps.x0 === rx0 && ps.x1 === rx1 && ps.y1 === ry0) {
                        ps.y1 = ry1;
                        merged = ps;
                        break;
                    }
                }
                if (merged) {
                    curStrips.push(merged);
                } else {
                    const strip = { x0: rx0, y0: ry0, x1: rx1, y1: ry1 };
                    dirtyRects.push(strip);
                    curStrips.push(strip);
                }
            }
            prevStrips = curStrips;
        }
    }

    return {
        full: false,
        dirtyRects,
        reasons,
        updateGlow,
        maskChangedBounds: hasBounds(maskBounds) ? maskBounds : null,
    };
}
