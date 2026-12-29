// 2.9 — Lamp columns on the water: light source filtering, 2.2 footprint
// occlusion march, receiver color resolution, and sparse dirty-tile uploads.

import { finiteClamp01 as clamp01 } from '../../domain/utils/ColorMath.js';
import { sourceEnergyFor } from './AtmosphereState.js';
import * as CanvasGrade from './CanvasGrade.js';
import { COAST_FIELD_FLAGS, COAST_PALETTE, DEPTH_BOUNDS } from './SeaContract.js';
import {
    WATER_COLUMN_GLINT,
    WATER_COLUMN_ROW_FAR,
    WATER_COLUMN_ROW_HOLD,
    WATER_COLUMN_ROW_NEAR,
} from './gpu/WorldLookConstants.js';
import {
    isAttentionLight,
    LIGHT_ROLE_CODES,
    lightLaysColumn,
    localLightPhaseForLighting,
    WATER_COLUMN_REACH,
} from './gpu/GpuWorldPolicy.js';
import {
    CLS_CREST, CLS_EMPTY, CLS_FOAM, EMPTY_I32,
    boundsIntersect, coarseGridIntersects, hasBounds, hash12f, hexRgb01, layerCanvas, u32Of,
} from './CanvasWaterGeometry.js';

// Maximum entries retained in `state.columnMemo` per palette.
const COLUMN_MEMO_MAX = 4096;
// Dirty upload tile size (world px) for sparse column canvas updates.
const COL_TILE = 128;
// 2.9 — the columns' ripple step (the 4 Hz reflection-ripple step).
export const COLUMN_TICK_RATE = 0.004;
const LANTERN_COLUMN_RGB = [1, 0xd5 / 255, 0x6a / 255];

// ---------------------------------------------------------------------------
// 2.9 — the lamp columns on the water (the resident light loop's column).

const DEFAULT_COLUMN_RGB = [1, 0.78, 0.42];
const _rgbCache = new Map();
function lightRgb01(color) {
    const key = String(color || '');
    let rgb = _rgbCache.get(key);
    if (rgb) return rgb;
    rgb = DEFAULT_COLUMN_RGB;
    if (/^#[0-9a-f]{6}$/i.test(key)) {
        rgb = hexRgb01(key);
    } else {
        const match = key.match(/(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/);
        if (match) rgb = [clamp01(match[1] / 255), clamp01(match[2] / 255), clamp01(match[3] / 255)];
    }
    if (_rgbCache.size >= 128) _rgbCache.clear();
    _rgbCache.set(key, rgb);
    return rgb;
}

// The frame's column-laying lights, as the resident feed admits them: every
// aperture and fixture (never an attention or omni light) by its foot, the
// Lighthouse lamp's water-only column from its mirror point (its height
// below the foot) at its reach, and the prop lanterns (fixtures on their
// tile, lit by the beacon); none while daylight suppresses the lamps. Each
// carries its energy (intensity x envelope share, the resident record's
// w x colour alpha), its hue weighted by that energy and what the footprint
// march reads (its foot, height, landmark id and whether it is a fixture).
export function columnLights(renderer, atmosphere) {
    const lighting = atmosphere?.lighting || null;
    if (localLightPhaseForLighting(lighting) <= 0.04) return [];
    const spill = Math.max(0, Math.min(2, Number(sourceEnergyFor(lighting).spill ?? 1) || 0));
    const beacon = clamp01(lighting?.beaconIntensity);
    const out = [];
    const add = (footX, footY, height, waterOnly, radius, columnReach, rgb, intensity, share, landmark, fixture) => {
        const energy = Math.max(0, Math.min(3, intensity)) * share;
        if (!Number.isFinite(footX) || !Number.isFinite(footY) || !(energy > 0)) return;
        const r = Math.max(1, radius);
        out.push({
            x: footX,
            y: footY + (waterOnly ? height : 0),
            footY,
            height,
            landmark,
            fixture,
            reach: r * WATER_COLUMN_REACH * Math.max(1, columnReach),
            halfNear: 2 + Math.floor(r / 32),
            energy,
            rgb: [rgb[0] * energy, rgb[1] * energy, rgb[2] * energy],
        });
    };
    const sources = renderer._frameLightSources?.ambient || renderer._frameLightSources?.building || [];
    const lamp = renderer.buildingRenderer?.lighthouseColumnSource?.() || null;
    for (const src of lamp ? [...sources, lamp] : sources) {
        if (!src) continue;
        const role = LIGHT_ROLE_CODES[src.role] ?? (src.attention ? LIGHT_ROLE_CODES.attention : LIGHT_ROLE_CODES.point);
        if (src.waterOnly !== true && !lightLaysColumn({ id: src.id, attention: src.attention, role })) continue;
        if (isAttentionLight(src)) continue;
        const wx = Number(src.x ?? src.origin?.x);
        const wy = Number(src.y ?? src.origin?.y);
        add(Number(src.ground?.x ?? wx), Number(src.ground?.y ?? wy), Math.max(0, Number(src.height) || 0),
            src.waterOnly === true, Number(src.radius ?? 64) || 0, Number(src.columnReach) || 1,
            lightRgb01(src.color), Number(src.intensity ?? 1) || 0, spill,
            Math.max(0, Math.round(Number(src.landmarkId) || 0)), role === LIGHT_ROLE_CODES.fixture);
    }
    // D4 — only the lamps already caught on the Lamplighter's Round.
    const lanterns = (renderer._litLanternGlowSources || renderer._lanternGlowSources)?.call(renderer) || [];
    const zoom = Math.max(1e-6, Number(renderer.camera?.zoom) || 1);
    const lanternRadius = Math.max(9, Math.round(14 * zoom)) / zoom;
    for (const src of lanterns) {
        if (!src) continue;
        add(Number(src.x), Number(src.y) + 10, src.fixture === 'brazier' ? 16 : 24, false, lanternRadius, 1,
            LANTERN_COLUMN_RGB, 1, beacon * spill, 0, true);
    }
    return out;
}

// SCENE_FRAGMENT `footprintBlocked` for a column texel (ground point rx, ry,
// height 0; never its own landmark): the segment to the light's foot marched
// in `steps` samples through the 2.2 footprint field while the ray rises to
// the light's height; a sample on the light's landmark or within 10 px of a
// fixture's foot never blocks, and the samples still inside a housing the
// foot stands in are skipped.
function columnBlocked(field, steps, rx, ry, light, homeHoused) {
    const { originX, originY, cell, width, height, data } = field;
    const lx = light.x;
    const lfy = light.footY;
    const lh = light.height;
    const lmk = light.landmark;
    const isFix = light.fixture;
    const dxr = lx - rx;
    const dyr = lfy - ry;
    let housed = homeHoused;
    const denominator = steps + 1;
    for (let k = 0; k < steps; k++) {
        const t = (steps - k) / denominator;
        const px = rx + dxr * t;
        const py = ry + dyr * t;
        if (isFix) {
            const dx = px - lx;
            const dy = py - lfy;
            const sq = dx * dx + dy * dy;
            if (sq < 100 - 1e-9 || (sq <= 100 + 1e-9 && Math.hypot(dx, dy) < 10)) continue;
        }
        const cx = Math.floor((px - originX) / cell);
        const cy = Math.floor((py - originY) / cell);
        const j = cx < 0 || cy < 0 || cx >= width || cy >= height ? -1 : (cy * width + cx) * 2;
        const landmark = j >= 0 ? data[j + 1] : 0;
        const occupied = j >= 0 && !(landmark !== 0 && landmark === lmk) && data[j] > lh * t + 2;
        if (housed) {
            housed = occupied;
            continue;
        }
        if (occupied) return true;
    }
    return false;
}

export function columnLightEligible(base, rect, light) {
    const footX = Math.floor(light.x);
    const span = light.halfNear + 4;
    const xStart = Math.max(rect.x0, footX - span);
    const xEnd = Math.min(rect.x0 + rect.w, footX + span + 1);
    if (xStart >= xEnd) return false;
    const yStart = Math.max(rect.y0, Math.ceil(light.y - 0.5));
    const yEnd = Math.min(rect.y0 + rect.h, Math.ceil(light.y - 0.5 + light.reach));
    if (yStart >= yEnd) return false;
    if (!boundsIntersect(base.recvBounds, xStart, yStart, xEnd, yEnd)) return false;
    return coarseGridIntersects(base.recvGrid, xStart, yStart, xEnd, yEnd);
}

// The terrain colour (0xRRGGBB) of a column-receiving texel that is no
// water class (base.recvIdx / recvRgb), or -1.
function receiverRgb(base, i) {
    const idx = base.recvIdx;
    let lo = 0;
    let hi = idx.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (idx[mid] === i) return base.recvRgb[mid];
        if (idx[mid] < i) lo = mid + 1;
        else hi = mid - 1;
    }
    return -1;
}

// SCENE_FRAGMENT `columnRampLuma`: the luma `lift` stops above water stop
// `stop` on the water ramp (the depth stops, then foam and its crest).
const COLUMN_RAMP = [COAST_PALETTE.foamCrest, COAST_PALETTE.foam, ...COAST_PALETTE.stops]
    .map(rgb => (rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722) / 255);
function columnRampLuma(stop, lift) {
    return COLUMN_RAMP[Math.max(0, stop + 2 - lift)];
}

// SCENE_FRAGMENT `waterStopForSd`: the stop a signed distance (tiles) bakes
// to, ignoring the river/lagoon caps and the boundary dither.
function waterStopForSd(sd) {
    return (sd >= DEPTH_BOUNDS[0]) + (sd >= DEPTH_BOUNDS[1]) + (sd >= DEPTH_BOUNDS[2]) + (sd >= DEPTH_BOUNDS[3]);
}

function columnHash(pixel) {
    const hash = Math.imul(pixel, 2654435761);
    return (hash >>> 16) | (hash << 16);
}

// Each light lays its broken column (columnLift) from its start toward the
// camera on column-receiving terrain texels, as the resident `columnReceiver`
// (coast flag `water` and not `covered`: baked mirrors included, never a
// dock, deck, bridge span or foundation over the water), clipped by the
// footprint march (`field`, `fx.march` steps) so it never crosses a
// building. A texel keeps its strongest lift and the lights' energy-weighted
// hue, and lands once on its graded colour (`landWaterColumn`, its local
// stop from the coast field's signed distance). The layer holds that graded
// landing itself, cropped to the lit texels: the frame grade cannot reach a
// night amber from any ungraded colour (its preimage clips and turns lime),
// so `drawCanvasWaterColumns` lays it after the grade, on the ungraded
// overlay.
export function rebuildColumns(state, base, fx, palette, rect, lights, grade, postFx, field) {
    const rb = base.recvBounds;
    if (!hasBounds(rb)) {
        state.columnForceFull = true;
        state.columnPixels.length = 0;
        state.columns.contentBounds = null;
        return false;
    }
    const colX0 = Math.max(rect.x0, rb.x0);
    const colY0 = Math.max(rect.y0, rb.y0);
    const colX1 = Math.min(rect.x0 + rect.w, rb.x1);
    const colY1 = Math.min(rect.y0 + rect.h, rb.y1);
    if (colX0 >= colX1 || colY0 >= colY1) {
        state.columnForceFull = true;
        state.columnPixels.length = 0;
        state.columns.contentBounds = null;
        return false;
    }
    const colW = colX1 - colX0;
    const colH = colY1 - colY0;

    // Reusable open-addressed generational hash table for lit column texels
    // (O(1) clear per build, ~8x faster than JS Map for 10k-30k integer keys).
    let htCap = state.columnHtCap || 32768;
    let htMask = htCap - 1;
    let htKey = state.columnHtKey || (state.columnHtKey = new Int32Array(htCap));
    let htVal = state.columnHtVal || (state.columnHtVal = new Int32Array(htCap));
    let htGen = state.columnHtGen || (state.columnHtGen = new Uint32Array(htCap));
    state.columnHtCap = htCap;
    let gen = ((state.columnHtGenId || 0) + 1) >>> 0;
    if (gen === 0) {
        htGen.fill(0);
        gen = 1;
    }
    state.columnHtGenId = gen;
    const accP = state.columnAccP;
    const accR = state.columnAccR;
    const accG = state.columnAccG;
    const accB = state.columnAccB;
    const accLift = state.columnAccLift;
    const accBaseI = state.columnAccBaseI;
    const accSd = state.columnAccSd;
    let accCount = 0;

    const growHt = () => {
        const nextCap = htCap << 1;
        const nextMask = nextCap - 1;
        const nextKey = new Int32Array(nextCap);
        const nextVal = new Int32Array(nextCap);
        const nextGen = new Uint32Array(nextCap);
        for (let i = 0; i < accCount; i++) {
            const k = accP[i];
            let h = columnHash(k) & nextMask;
            while (nextGen[h] === gen) h = (h + 1) & nextMask;
            nextGen[h] = gen;
            nextKey[h] = k;
            nextVal[h] = i;
        }
        htCap = state.columnHtCap = nextCap;
        htMask = nextMask;
        htKey = state.columnHtKey = nextKey;
        htVal = state.columnHtVal = nextVal;
        htGen = state.columnHtGen = nextGen;
    };

    const tick = fx.columnTick;
    const steps = field ? fx.march : 0;
    const { cls, coastField, cols, rows, fx: fieldX, fy: fieldY, bx, by, tw, th, recvGrid } = base;
    const rBits = recvGrid.bits;
    const rCols = recvGrid.cols;
    const rRows = recvGrid.rows;
    const rGx0 = recvGrid.gx0;
    const rGy0 = recvGrid.gy0;

    // Flickering lamps can change between the water's 4 Hz ticks. Reuse the
    // other lamps' footprints while the terrain, shadow field and view match.
    const lightCacheScope = `${base.key}|${tick}|${steps}:${field?.revision ?? 0}|${colX0},${colY0},${colW},${colH}`;
    let lightCache = state.columnLightCache;
    if (!lightCache || state.columnLightCacheScope !== lightCacheScope) {
        if (!lightCache) lightCache = state.columnLightCache = new Map();
        else lightCache.clear();
        state.columnLightCacheScope = lightCacheScope;
    }

    for (let li = 0; li < lights.length; li++) {
        const light = lights[li];
        const lrgb0 = light.rgb[0];
        const lrgb1 = light.rgb[1];
        const lrgb2 = light.rgb[2];
        const lk = `${light.x},${light.y},${light.footY},${light.height},${light.reach},${light.halfNear},${light.energy},${light.landmark},${light.fixture ? 1 : 0}`;
        const cached = lightCache.get(lk);
        if (cached) {
            const cp = cached.p;
            const cl = cached.lift;
            const cb = cached.baseI;
            const cs = cached.sd;
            for (let k = 0; k < cp.length; k++) {
                const p = cp[k];
                const lift = cl[k];
                if ((accCount << 1) >= htCap) growHt();
                let h = columnHash(p) & htMask;
                while (htGen[h] === gen && htKey[h] !== p) h = (h + 1) & htMask;
                if (htGen[h] !== gen) {
                    const slot = accCount++;
                    htGen[h] = gen;
                    htKey[h] = p;
                    htVal[h] = slot;
                    accP[slot] = p;
                    accR[slot] = lrgb0;
                    accG[slot] = lrgb1;
                    accB[slot] = lrgb2;
                    accLift[slot] = lift;
                    accBaseI[slot] = cb[k];
                    accSd[slot] = cs[k];
                } else {
                    const slot = htVal[h];
                    accR[slot] += lrgb0;
                    accG[slot] += lrgb1;
                    accB[slot] += lrgb2;
                    if (lift > accLift[slot]) accLift[slot] = lift;
                }
            }
            continue;
        }
        const footX = Math.floor(light.x);
        const yEnd = Math.min(colY1, Math.ceil(light.y - 0.5 + light.reach));
        const span = light.halfNear + 4;
        const from = Math.max(colX0, footX - span);
        const to = Math.min(colX1 - 1, footX + span);
        if (from > to) continue;
        const yStart = Math.max(colY0, Math.ceil(light.y - 0.5));
        if (yStart >= yEnd) continue;
        const reach = light.reach;
        const energy = light.energy;
        const halfNear = light.halfNear;
        const oneMinusHalfNear = 1 - halfNear;
        let homeHoused = false;
        if (steps > 0) {
            const hcx = Math.floor((light.x - field.originX) / field.cell);
            const hcy = Math.floor((light.footY - field.originY) / field.cell);
            if (hcx >= 0 && hcy >= 0 && hcx < field.width && hcy < field.height) {
                homeHoused = field.data[(hcy * field.width + hcx) * 2] > light.height + 2;
            }
        }
        const gc0 = Math.max(0, (from - rGx0) >> 4);
        const gc1 = Math.min(rCols - 1, (to - rGx0) >> 4);
        if (gc0 > gc1) continue;
        const capP = [];
        const capL = [];
        const capB = [];
        const capS = [];
        let lastGr = -1;
        let bandHasRecv = false;
        for (let y = yStart; y < yEnd; y++) {
            const gr = (y - rGy0) >> 3;
            if (gr !== lastGr) {
                lastGr = gr;
                bandHasRecv = false;
                if (gr >= 0 && gr < rRows) {
                    const rowBit = gr * rCols;
                    for (let c = gc0; c <= gc1; c++) {
                        const bit = rowBit + c;
                        if (rBits[bit >> 3] & (1 << (bit & 7))) { bandHasRecv = true; break; }
                    }
                }
            }
            if (!bandHasRecv) {
                // Skip all remaining rows in this dry 8-row coarse band.
                y = rGy0 + ((gr + 1) << 3) - 1;
                continue;
            }
            const r = Math.floor((y - fieldY) / 2);
            if (r < 0 || r >= rows) continue;
            const ty = y - by;
            if (ty < 0 || ty >= th) continue;
            const along = y + 0.5 - light.y;
            if (along < 0 || along >= reach) continue;
            // Hoist all row-invariant `columnLift` hashes & bounds out of the x loop.
            const t = along / reach;
            const life = Math.floor((tick + Math.floor(hash12f(y + 3, footX + 17) * WATER_COLUMN_ROW_HOLD)) / WATER_COLUMN_ROW_HOLD);
            const present = WATER_COLUMN_ROW_NEAR + (WATER_COLUMN_ROW_FAR - WATER_COLUMN_ROW_NEAR) * t;
            if (hash12f(y + life * 7 + 11, footX + life * 3 + 29) >= present) continue;
            const q = (0.8 - 0.5 * t) * energy + (hash12f(y + life * 19 + 71, footX + 31) - 0.5) * 0.3;
            const baseLift = q >= 0.12 ? 1 + (q >= 0.35) + (q >= 0.75) + (q >= 1.15) : 0;
            if (baseLift === 0) continue;
            const wobble = Math.floor(1.5 * Math.sin(y * 0.7 + tick));
            const halfWidth = Math.floor(halfNear + oneMinusHalfNear * t + 0.5);
            const lo = -Math.max(0, halfWidth + Math.floor(hash12f(y + life * 5 + 41, footX + 13) * 3) - 1);
            const hi = Math.max(0, halfWidth + Math.floor(hash12f(y + life * 13 + 47, footX + 19) * 3) - 1);
            const xFrom = Math.max(from, footX + wobble + lo);
            const xTo = Math.min(to, footX + wobble + hi);
            if (xFrom > xTo) continue;
            const spark = hash12f(y + life * 17 + 61, footX + 23);
            const sparkSkip = hi - lo >= 4 && spark < 0.55 ? (spark < 0.275 ? lo + 1 : hi - 1) : 1e9;
            const mid = 0.5 * (lo + hi);
            const glintAdd = t < 0.5 && hash12f(y + life * 11 + 53, footX + 7) < WATER_COLUMN_GLINT ? 1 : 0;
            const tRow = ty * tw;
            const fRow = r * cols;
            const pRow = (y - colY0) * colW - colX0;
            for (let x = xFrom; x <= xTo; x++) {
                const dx = x - footX - wobble;
                if (dx === sparkSkip) continue;
                let lift;
                if (hi > lo && (dx === lo || dx === hi)) {
                    lift = baseLift - 1;
                    if (lift === 0) continue;
                } else {
                    lift = baseLift + (Math.abs(dx - mid) < 0.75 ? 1 : 0) + glintAdd;
                    if (lift > 5) lift = 5;
                }
                const tx = x - bx;
                if (tx < 0 || tx >= tw) continue;
                const i = tRow + tx;
                if (cls[i] === CLS_EMPTY) continue;
                const c = Math.floor((x - fieldX) / 2);
                if (c < 0 || c >= cols) continue;
                const cell = (fRow + c) * 2;
                const flags = coastField[cell + 1];
                if (!(flags & COAST_FIELD_FLAGS.water) || (flags & COAST_FIELD_FLAGS.covered)) continue;
                if (steps > 0 && columnBlocked(field, steps, x + 0.5, y + 0.5, light, homeHoused)) continue;
                const p = pRow + x;
                const sd = coastField[cell];
                capP.push(p);
                capL.push(lift);
                capB.push(i);
                capS.push(sd);
                if ((accCount << 1) >= htCap) growHt();
                let h = columnHash(p) & htMask;
                while (htGen[h] === gen && htKey[h] !== p) h = (h + 1) & htMask;
                if (htGen[h] !== gen) {
                    const slot = accCount++;
                    htGen[h] = gen;
                    htKey[h] = p;
                    htVal[h] = slot;
                    accP[slot] = p;
                    accR[slot] = lrgb0;
                    accG[slot] = lrgb1;
                    accB[slot] = lrgb2;
                    accLift[slot] = lift;
                    accBaseI[slot] = i;
                    accSd[slot] = sd;
                } else {
                    const slot = htVal[h];
                    accR[slot] += lrgb0;
                    accG[slot] += lrgb1;
                    accB[slot] += lrgb2;
                    if (lift > accLift[slot]) accLift[slot] = lift;
                }
            }
        }
        if (lightCache.size < 128) {
            lightCache.set(lk, {
                p: capP.length ? new Int32Array(capP) : EMPTY_I32,
                lift: new Uint8Array(capL),
                baseI: capB.length ? new Int32Array(capB) : EMPTY_I32,
                sd: new Uint8Array(capS),
            });
        }
    }
    if (!accCount) {
        state.columnForceFull = true;
        state.columnPixels.length = 0;
        state.columns.contentBounds = null;
        return false;
    }

    const layer = layerCanvas(state.columns, colW, colH, false);
    const moved = layer.x !== colX0 || layer.y !== colY0;
    const fullUpload = layer.resized || moved || state.columnForceFull === true;
    const out = layer.u32;
    const prevPixels = state.columnPixels;
    const nextPixels = state.columnNextPixels;
    nextPixels.length = 0;

    const tilesX = Math.ceil(colW / COL_TILE);
    const tilesY = Math.ceil(colH / COL_TILE);
    let dirtyTiles = null;
    if (fullUpload) {
        if (!layer.resized) out.fill(0);
    } else {
        const tileCount = tilesX * tilesY;
        dirtyTiles = state.columnDirtyTiles;
        if (!dirtyTiles || dirtyTiles.length !== tileCount) {
            dirtyTiles = state.columnDirtyTiles = new Uint8Array(tileCount);
        } else {
            dirtyTiles.fill(0);
        }
        for (let k = 0; k < prevPixels.length; k++) {
            const p = prevPixels[k];
            out[p] = 0;
            const px = p % colW;
            const py = (p - px) / colW;
            dirtyTiles[(py >> 7) * tilesX + (px >> 7)] = 1;
        }
    }

    let bx0 = colW;
    let by0 = colH;
    let bx1 = -1;
    let by1 = -1;
    const memo = state.columnMemo;
    let prevU = -1, prevStop = -1, prevLift = -1, prevQR = -1, prevQG = -1, prevQB = -1, prevColour = 0;
    for (let s = 0; s < accCount; s++) {
        const p = accP[s];
        const px = p % colW;
        const py = (p - px) / colW;
        if (px < bx0) bx0 = px;
        if (px > bx1) bx1 = px;
        if (py < by0) by0 = py;
        if (py > by1) by1 = py;

        const baseI = accBaseI[s];
        const k = cls[baseI];
        const stop = waterStopForSd((accSd[s] - 128) / 64);
        let u;
        if (k <= 5) u = palette.stops[k];
        else if (k === CLS_FOAM || k === CLS_CREST) u = palette.classes[k];
        else {
            const rgb = receiverRgb(base, baseI);
            u = rgb < 0 ? palette.stops[stop] : palette.ripple(rgb);
        }
        const ar = accR[s];
        const ag = accG[s];
        const ab = accB[s];
        const lift = accLift[s];
        const qR = Math.round(ar * 512);
        const qG = Math.round(ag * 512);
        const qB = Math.round(ab * 512);
        let colour;
        if (u === prevU && stop === prevStop && lift === prevLift && qR === prevQR && qG === prevQG && qB === prevQB) {
            colour = prevColour;
        } else {
            const key = `${u}|${stop}|${lift}|${qR},${qG},${qB}`;
            colour = memo.get(key);
            if (colour === undefined) {
                if (memo.size >= COLUMN_MEMO_MAX) memo.clear();
                const water = CanvasGrade.canvasFrameGradeRgb([(u & 255) / 255, ((u >> 8) & 255) / 255, ((u >> 16) & 255) / 255], grade, { postFx });
                colour = u32Of(CanvasGrade.landWaterColumn(water, [ar, ag, ab], lift, columnRampLuma(stop, lift)));
                memo.set(key, colour);
            }
            prevU = u; prevStop = stop; prevLift = lift; prevQR = qR; prevQG = qG; prevQB = qB; prevColour = colour;
        }
        out[p] = colour;
        nextPixels.push(p);
        if (dirtyTiles) dirtyTiles[(py >> 7) * tilesX + (px >> 7)] = 1;
    }

    if (fullUpload) {
        layer.ctx.putImageData(layer.image, 0, 0);
        state.columnForceFull = false;
    } else {
        // Vertically merge horizontally adjacent dirty 64x64 tiles to minimize upload calls.
        const rects = [];
        let prevStrips = [];
        for (let ty = 0; ty < tilesY; ty++) {
            const ry0 = ty * COL_TILE;
            const ry1 = Math.min(colH, ry0 + COL_TILE);
            const curStrips = [];
            let tx = 0;
            const rowOff = ty * tilesX;
            while (tx < tilesX) {
                while (tx < tilesX && !dirtyTiles[rowOff + tx]) tx++;
                if (tx >= tilesX) break;
                const tx0 = tx;
                while (tx < tilesX && dirtyTiles[rowOff + tx]) tx++;
                const rx0 = tx0 * COL_TILE;
                const rx1 = Math.min(colW, tx * COL_TILE);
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
                    rects.push(strip);
                    curStrips.push(strip);
                }
            }
            prevStrips = curStrips;
        }
        for (let i = 0; i < rects.length; i++) {
            const dr = rects[i];
            layer.ctx.putImageData(layer.image, 0, 0, dr.x0, dr.y0, dr.x1 - dr.x0, dr.y1 - dr.y0);
        }
    }

    prevPixels.length = 0;
    state.columnPixels = nextPixels;
    state.columnNextPixels = prevPixels;
    if (accP.length > 16384 && accCount < 4096) {
        accP.length = accR.length = accG.length = accB.length = accLift.length = accBaseI.length = accSd.length = 0;
    }
    layer.x = colX0;
    layer.y = colY0;
    layer.contentBounds = { sx: bx0, sy: by0, sw: bx1 - bx0 + 1, sh: by1 - by0 + 1 };
    return true;
}
