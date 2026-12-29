// 3.12 — Canvas water parity: the resident water grammar on the 2D canvas.
//
// The resident scene pass (`applyWaterState`, `applyCoastSwash`,
// `reflectionRippleUv`, the 2.9 column landing in SCENE_FRAGMENT) and the
// composite's open sea (`shadeOpenSea`) shade the water per world texel on
// the one motion clock. Canvas cannot run a fragment program over its
// terrain cache, so it lands the same rules on the same world texels from
// the same bakes, as cached layers drawn in world space over the terrain
// (after the mood copy), in the resident priority order:
//
//  - the sea body (3.3 (a) `seaBodyStop`): open water (in-map texels as deep
//    as the open sea on their row, and the open sea) at its static body stop
//    (the sun-key courses, each swell set's lit slope and trough), one
//    canvas per world chunk holding only the texels it moves, drawn per
//    frame and rebuilt only with the palette or the ocean bake;
//  - the sunlit course (3.4): where the cloud field is clearest, open water
//    one stop lighter than its body stop (each chunk's lift canvas) masked by
//    the drifting sunlit tile, recomposited only when the drift crosses a
//    world texel or the view moves;
//  - the step overlay (view-sized, one texel per world px), rebuilt only when
//    a water step or the viewed rect changes: 3.7's reflection row ripple,
//    the static swell caps and crest strokes (3.3 (a) `swellCap`, cached per
//    world chunk: in-map open water, the sea's shelf and the open sea) with
//    C-W3 cat's paws adding caps on the 125 ms gust steps, 3.10's caustic net
//    (or, on the static frame, today's static dashes), 3.1's near-shore /
//    river current course (the baked cycle-offset field) and deep swell
//    crests (the world phase field; two stops lighter where the swell shoals
//    near the island), 3.10's seabed specks, 3.9's rain rings and 3.6's swash
//    and wet band; an open-sea mark takes its band and haze course
//    (`canvasSeaMarkRgb`), catching more of the sky inside the band;
//  - the Lighthouse sheen (2.7), rebuilt when the fan turns;
//  - the sun/moon path (3.2), screen-anchored like the resident path, the
//    pale day path thinning past NOON_GLINT_FULL_TEXEL backing px a texel,
//    rebuilt on the 6 Hz water step or a pan;
//  - the lamp columns (2.9), rebuilt on the 4 Hz ripple step or when a light
//    changes.
//
// Every lit texel takes an authored palette entry (the next shallower
// COAST_WATER_STOPS colour, FOAM_CREST, FOAM, a seabed speck, a caustic, the
// seaPath and beaconFire stops, a column landed on the C1 emissive ramp), then
// the Canvas water transform (the night / storm mood and V6's saturation cap
// moved before the frame grade, as the mood copy does), so it lands within
// palette tolerance of the resident frame. Reads no agent state; reduced
// motion and MINIMAL show the resident static frame (caps, static dashes,
// specks, the phase-0 caustics, a fixed 20 % ring set, the frozen path and
// columns).

import { finiteClamp01 as clamp01 } from '../../domain/utils/ColorMath.js';
import { ART_RAMPS } from '../../config/artPalette.js';
import { MAP_SIZE, TILE_HEIGHT } from '../../config/constants.js';
import * as CanvasGrade from './CanvasGrade.js';
import { cloudTileSample } from './CloudShadowCourses.js';
import { drawCarvedTerrainLayer } from './EmitterCuts.js';
import { footprintFieldFor } from './FootprintField.js';
import { waterMaxSaturation } from './GradeEvaluator.js';
import { canvasGlint, canvasSeaKey, canvasSeaMarkRgb, openSeaHazeRows } from './OuterOcean.js';
import {
    canvasWaterBakeBudget, stepCanvasWaterBake, foamNightScale, mirrorStormDrop,
    WATER_SUN_BAND, waterMoodFor, waterMoodKey, waterSunBandFor, waterSurfaceRgb,
} from './CoastMood.js';
import {
    COAST_FIELD_FLAGS, RIVER_THREAD_AXES, seaBandBend, COAST_PALETTE, OCEAN_HORIZON_WORLD_Y,
} from './SeaContract.js';
import { FOOTPRINT_MARCH_STEPS, NOON_GLINT_GROW_GAIN, resolveStarlight, resolveSurfGlow, stillWaterWindShare, swellDriftRows } from './gpu/GpuFrameState.js';
import {
    QUAY_STONE,
    GLINT_DASH_DENSITY,
    GLINT_NOON_BASE,
    liftMoonPathRgb,
    MOON_DASH_HOLD,
    NOON_DASH_HOLD,
    NOON_GLINT_FULL_TEXEL,
    SEA_PAW_THRESHOLD,
    STARLIGHT_DENSITY,
    STARLIGHT_HOLD,
    STILL_MIRROR_BREAK,
    STILL_PAW_ORDER,
    STILL_PAW_RIPPLE,
    SWASH_PEEL_ROWS,
    SWASH_STEP_RATE,
    SWASH_STEP_TILES,
    SEA_BODY_ROWS,
    SEA_KEY_REACH,
    SEA_KEY_SHIFT,
    SEA_KEY_SPAN,
    SEA_KEY_WOBBLE,
    SWELL_AMP_FLOOR,
    SWELL_AMP_RUN,
    SWELL_AMP_SPAN,
    SWELL_CALM_TILES,
    SWELL_CHOP_FLOOR,
    SWELL_CHOP_LIT_ROWS,
    SWELL_CHOP_PERIOD,
    SWELL_CHOP_RUN,
    SWELL_CHOP_TROUGH_ROWS,
    SWELL_CHOP_WARP,
    SWELL_CHOP_WARP_CELL,
    SWELL_CREST_GAPS,
    SWELL_CREST_HEIGHT,
    SWELL_CREST_RISE,
    SWELL_CREST_ROWS,
    SWELL_CREST_RUN,
    SWELL_FAR_CALM_TILES,
    SWELL_LIT_FLOOR,
    SWELL_LIT_ROWS,
    SWELL_LIT_STEPS,
    SWELL_PACKET_FLOOR,
    SWELL_PACKET_RUN,
    SWELL_PACKET_SPAN,
    SWELL_SET_NORMAL,
    SWELL_SET_PERIOD,
    SWELL_SET_WARP,
    SWELL_SET_WARP_FINE,
    SWELL_SET_WARP_MID,
    SWELL_TROUGH_ROWS,
    SWELL_WARP_CELL,
    SWELL_WARP_FINE_CELL,
    SWELL_WARP_MID_CELL,
} from './gpu/WorldLookConstants.js';
import { GPU_LANDMARK_IDS } from './gpu/GpuSceneBuilder.js';
import { effectBudgetMode } from './gpu/GpuWorldPolicy.js';
import { GRASS_GUST_STOPS } from './GroundBake.js';
import { liquidPrecipitation } from './GroundState.js';
import {
    CHUNK_H, CHUNK_W, CLS_CREST, CLS_EMPTY, CLS_FOAM, CLS_GRASS,
    SEA_CANVAS_POOL_MAX, SEA_OPEN_SEA, STILL_BLOCK_H, STILL_BLOCK_W, STILL_CREST, STILL_FLAGS,
    STORM_DASH_DENSITY, SWASH_GLOW, SWASH_SET, SWASH_WAVE,
    boundsIntersect, cacheCanalTexel, chunkId, createBounds, createCoarseGrid, expandBounds,
    fract, goldRoad, hash12, hexRgb01, latticeNoise, layerCanvas, posMod, rgbKey,
    seaNoise, sunSparkAt, swellForm, swellRun, to01, u32Of, visibleWorldRect, waterBayer4,
} from './CanvasWaterGeometry.js';
import {
    buildChunk, capInfoAt, chunkSeaCanvas, createCapChunkBuilder,
    rebuildSun, recycleChunkCanvases, resolveGust, resolveSeaColorLut, resolveSun,
    stepCapChunkBuilder, trimCanvasPool,
} from './CanvasWaterChunks.js';
import { createOverlayReasons, planOverlayDirty, rebuildOverlay } from './CanvasWaterOverlays.js';
import { COLUMN_TICK_RATE, columnLightEligible, columnLights, rebuildColumns } from './CanvasWaterColumns.js';

export { goldRoad, sunSparkAt, swellRun } from './CanvasWaterGeometry.js';
export { canvasWaterBudget, releaseCanvasWaterLayers } from './CanvasWaterChunks.js';

// Local terrain-bake classes used only during base/swash classification.
const CLS_WET = 8;
const CLS_WET_DARK = 9;
const CLS_BEACH = 10;
const CLS_OTHER = 11;

// The step overlay covers the view snapped out to this grid (world px), so a
// slow pan or the continuous dolly reuses it until a water step comes due.
const OVERLAY_SNAP = 64;
const CHUNK_BUILDS_PER_FRAME = 16;
const CHUNK_CACHE_MIN = 96;
// 3.3 (a) — the static swell caps share the chunk grid; building them costs
// about a millisecond a chunk, so a frame builds until this budget is spent.
const CAP_BUILD_BUDGET_MS = 8;

// 3.3 (a) — the resident sea body terms (SEA_SWELL_GLSL swellPhase,
// swellHeight, swellCrest, seaKeyReach, seaBodyStop) on one world texel,
// each noise field on its own cached lattice. `drift` is E2-03's swell drift
// in rows (GpuFrameState.swellDriftRows), as the resident `swellPhase` adds.
function seaField(drift = 0) {
    const warp = latticeNoise();
    const warpFine = latticeNoise();
    const warpMid = latticeNoise();
    const height = latticeNoise();
    const packet = latticeNoise();
    const crestHeight = latticeNoise();
    const crestPacket = latticeNoise();
    const key = latticeNoise();
    const chopWarp = latticeNoise();
    const chopHeight = latticeNoise();
    const normal = SWELL_SET_NORMAL[0];
    const swellHeight = (noise, pktNoise, along, set) => (
        clamp01((noise(along / SWELL_AMP_RUN + 17, set * 7.3) - SWELL_AMP_FLOOR) / SWELL_AMP_SPAN)
        * clamp01((pktNoise(along / SWELL_PACKET_RUN + set * 3.7 + 53, set * 2.9 + 11) - SWELL_PACKET_FLOOR) / SWELL_PACKET_SPAN)
    );
    const field = {
        phase(x, y) {
            return (x * normal + y + drift) / SWELL_SET_PERIOD
                + SWELL_SET_WARP * warp(x / SWELL_WARP_CELL[0] + 3, y / SWELL_WARP_CELL[1] + 11)
                + SWELL_SET_WARP_FINE * warpFine(x / SWELL_WARP_FINE_CELL[0] + 29, y / SWELL_WARP_FINE_CELL[1] + 5)
                + SWELL_SET_WARP_MID * warpMid(x / SWELL_WARP_MID_CELL[0] + 61, y / SWELL_WARP_MID_CELL[1] + 19);
        },
        // 0 none, 1 the underline, 2 the lead row.
        crest(x, y, s) {
            const rowsIn = fract(s) * SWELL_SET_PERIOD;
            if (rowsIn >= SWELL_CREST_ROWS + 2) return 0;
            const set = Math.floor(s);
            const along = x - normal * y;
            const jit = hash12(set, 5);
            const k = Math.floor(along / SWELL_CREST_RUN + jit);
            if (hash12(k + 13, set * 7 + 3) < SWELL_CREST_GAPS) return 0;
            const centre = (k - jit + 0.5) * SWELL_CREST_RUN;
            const halfLen = SWELL_CREST_RUN * 0.5 * (0.34 + 0.46 * hash12(k + 5, set + 1));
            const dx = Math.abs(along - centre);
            if (dx >= halfLen || swellRun(x, y, along, set) < 0.5 || swellHeight(crestHeight, crestPacket, centre, set) <= SWELL_CREST_HEIGHT) return 0;
            const r = rowsIn - Math.floor(Math.max(0, dx - halfLen + 4) * 0.5);
            return r < 0 ? 0 : (r < 1 ? SWELL_CREST_RISE[0] : (r < SWELL_CREST_ROWS ? SWELL_CREST_RISE[1] : 0));
        },
        keyReach(x, y) {
            const dx = x + 0.5 - SEA_KEY_SHIFT[0];
            const dy = (y + 0.5 - (MAP_SIZE - 1) * TILE_HEIGHT * 0.5 - SEA_KEY_SHIFT[1]) * 2;
            return Math.sqrt(dx * dx + dy * dy) - SEA_KEY_REACH + (key(x / 700 + 5, y / 350 + 9) - 0.5) * 2 * SEA_KEY_WOBBLE;
        },
        body(x, y, s, stop, excess, order) {
            const start = SEA_BODY_ROWS[0] - seaBandBend(x, 7);
            const end = SEA_BODY_ROWS[1] - seaBandBend(x, 8);
            if (clamp01((y - OCEAN_HORIZON_WORLD_Y - start) / (end - start)) <= order) return stop;
            const key = clamp01(0.5 - field.keyReach(x, y) / SEA_KEY_SPAN);
            const calm = clamp01((excess - SWELL_CALM_TILES[0]) / (SWELL_CALM_TILES[1] - SWELL_CALM_TILES[0]));
            const farCalm = clamp01((excess - SWELL_FAR_CALM_TILES[0]) / (SWELL_FAR_CALM_TILES[1] - SWELL_FAR_CALM_TILES[0]));
            const troughCalm = calm * (1 - 0.35 * farCalm);
            const along = x - normal * y;
            // The lit face at the end of a period climbs to the next
            // crest. Its run, height and trough share that crest's packet.
            const wave = Math.floor(s + 0.5);
            const h = swellHeight(height, packet, along, wave) * swellRun(x, y, along, wave)
                * (0.24 + 0.62 * seaNoise(along / 82, wave + 5));
            let form = swellForm(fract(s) * SWELL_SET_PERIOD, SWELL_SET_PERIOD, SWELL_CREST_ROWS,
                (SWELL_LIT_ROWS[0] + (SWELL_LIT_ROWS[1] - SWELL_LIT_ROWS[0]) * key) * h,
                (SWELL_TROUGH_ROWS[0] + (SWELL_TROUGH_ROWS[1] - SWELL_TROUGH_ROWS[0]) * key) * h * troughCalm, order);
            if (form === 0) {
                const c = (x * normal + y) / SWELL_CHOP_PERIOD
                    + SWELL_CHOP_WARP * chopWarp(x / SWELL_CHOP_WARP_CELL[0] + 41, y / SWELL_CHOP_WARP_CELL[1] + 23);
                const ch = clamp01((chopHeight(along / SWELL_CHOP_RUN + 7, Math.floor(c + 0.5) * 5.1) - SWELL_CHOP_FLOOR) / SWELL_AMP_SPAN)
                    * (1 - 0.30 * farCalm) * swellRun(x, y, along * 1.4, Math.floor(c + 0.5));
                form = swellForm(fract(c) * SWELL_CHOP_PERIOD, SWELL_CHOP_PERIOD, 0,
                    (SWELL_CHOP_LIT_ROWS[0] + (SWELL_CHOP_LIT_ROWS[1] - SWELL_CHOP_LIT_ROWS[0]) * key) * ch,
                    (SWELL_CHOP_TROUGH_ROWS[0] + (SWELL_CHOP_TROUGH_ROWS[1] - SWELL_CHOP_TROUGH_ROWS[0]) * key) * ch * troughCalm, order);
            }
            if (form < 0) {
                const litSteps = order >= farCalm ? SWELL_LIT_STEPS : 1;
                return Math.max(stop - litSteps, Math.min(stop, SWELL_LIT_FLOOR));
            }
            return Math.max(0, Math.min(6, stop + form));
        },
    };
    return field;
}

// ---------------------------------------------------------------------------
// The terrain base: texel classes and the per-bake lists, once per terrain
// cache and coast-field revision.

function* buildBase(renderer) {
    const cache = renderer.terrainCache;
    const bounds = renderer.terrainCacheBounds;
    const fields = renderer._coastBake?.waterFields;
    if (!cache || !bounds || !fields?.cols) return null;
    const tw = cache.width;
    const th = cache.height;
    const ctx = cache.getContext('2d');
    // Later passes sample arbitrary neighbours. Keep the source only for this
    // build and read it in strips so the transfer itself fits in a slice.
    const src = new Uint8ClampedArray(tw * th * 4);
    const stripRows = Math.max(1, Math.floor(65536 / tw));
    for (let y = 0; y < th; y += stripRows) {
        src.set(ctx.getImageData(0, y, tw, Math.min(stripRows, th - y)).data, y * tw * 4);
        yield;
    }
    const bx = Math.round(bounds.x);
    const by = Math.round(bounds.y);
    const n = tw * th;
    const cls = new Uint8Array(n);
    const keys = new Map(COAST_PALETTE.stops.map((rgb, k) => [rgbKey(rgb), k]));
    keys.set(rgbKey(COAST_PALETTE.foam), CLS_FOAM);
    keys.set(rgbKey(COAST_PALETTE.foamCrest), CLS_CREST);
    keys.set(rgbKey(COAST_PALETTE.wetSand), CLS_WET);
    keys.set(rgbKey(COAST_PALETTE.wetSandDark), CLS_WET_DARK);
    GRASS_GUST_STOPS.forEach((pair, k) => keys.set(rgbKey(pair[0]), CLS_GRASS + k));
    for (let i = 0, p = 0; i < n; i++, p += 4) {
        if ((i & 16383) === 0) yield;
        if (src[p + 3] === 0) { cls[i] = CLS_EMPTY; continue; }
        const r = src[p];
        const g = src[p + 1];
        const b = src[p + 2];
        const k = keys.get((r << 16) | (g << 8) | b);
        if (k !== undefined) { cls[i] = k; continue; }
        // The resident swash's beach test: any warm, light ground texel.
        cls[i] = r > b + 30.6 && r >= g && (r * 0.2126 + g * 0.7152 + b * 0.0722) > 114.75 ? CLS_BEACH : CLS_OTHER;
    }
    const { x: fx, y: fy, cols, rows, cycleOffset, coastField } = fields;
    const base = { key: `${renderer.terrainCacheKey}|${fields.revision}`, tw, th, bx, by, cls, fx, fy, cols, rows, cycleOffset, coastField };
    const texelAt = (x, y) => {
        const tx = x - bx;
        const ty = y - by;
        return tx < 0 || ty < 0 || tx >= tw || ty >= th ? -1 : ty * tw + tx;
    };
    base.texelAt = texelAt;

    // 3.1 near-shore and river dashes by their course bucket (offset & 15).
    // BI-1 — `still`: the dash's origin is on still water (a lagoon's
    // shoreward band), whose density the knot wind sets.
    // Iterating `oy` outside `c` builds `threads`, `collars` and `eddies` in
    // strictly ascending texel index (`i = ty * tw + tx`) order for row slicing.
    // Row-major traversal already sorts each bucket by (y, x). Keep the
    // buckets separate to avoid one uninterruptible full-field sort.
    const nearCells = Array.from({ length: 16 }, () => []);
    let nearCount = 0;
    const threads = [], collars = [[], [], []], eddies = [[], []];
    const nearBounds = createBounds();
    const threadsBounds = createBounds();
    const collarBounds = createBounds();
    const eddyBounds = createBounds();
    const canalMask = COAST_FIELD_FLAGS.water | COAST_FIELD_FLAGS.lagoon | COAST_FIELD_FLAGS.reflection
        | COAST_FIELD_FLAGS.covered | COAST_FIELD_FLAGS.cliffSurf;
    const stone = new Set(QUAY_STONE.map(rgbKey));
    base.runoff = [];
    for (let bay = 0; bay < 4; bay++) {
        for (let dx = 0; dx < 2; dx++) for (let dy = -3; dy <= 8; dy++) {
            const x = -423 + bay * 52 + dx, y = 505 + bay * 26 + dy;
            const at = texelAt(x, y) * 4;
            if (at < 0 || !src[at + 3] || !stone.has((src[at] << 16) | (src[at + 1] << 8) | src[at + 2])) continue;
            base.runoff.push({ x, y, dx, dy, bay });
            expandBounds(threadsBounds, x, y);
        }
    }
    for (let r = 0; r < rows; r++) {
        yield;
        for (let oy = 0; oy < 2; oy++) {
            const y = fy + 2 * r + oy;
            for (let c = 0; c < cols; c++) {
                const cell = r * cols + c;
                const offset = cycleOffset[cell];
                // The spring and the dredged mouth extend past the river's
                // tile classification. Still require uncovered water albedo.
                const X = fx + c * 2;
                if (y >= 361 && y < 928 && X >= -712 && X < 368
                    && ((offset >= 16 && offset < 16 + RIVER_THREAD_AXES.length)
                        || (y < 401 && X < -612) || (X >= 80 && y >= 775))
                    && (coastField[cell * 2 + 1] & canalMask) === COAST_FIELD_FLAGS.water) {
                    for (let x = X; x < X + 2; x++) {
                        const i = texelAt(x, y);
                        if (i >= 0 && cls[i] <= 5) cacheCanalTexel(threads, threadsBounds, i, x, y);
                    }
                }
                if (offset >= 16) {
                    if (offset === 255 || offset < 32) continue;
                    for (let ox = 0; ox < 2; ox++) {
                        const x = fx + 2 * c + ox, i = texelAt(x, y);
                        if (i < 0) continue;
                        const lane = oy * 2 + ox;
                        if (offset === 113) {
                            for (let f = 0; f < 2; f++) if (coastField[cell * 2] & (1 << (lane + 4 * f))) {
                                eddies[f].push(i);
                                expandBounds(eddyBounds, x, y);
                            }
                        } else if (offset >= 32) {
                            const digit = Math.floor((offset - 32) / 3 ** lane) % 3;
                            if (digit === 1) {
                                collars[0].push(i);
                                if (posMod(x, 4)) collars[1].push(i);
                                collars[2].push(i);
                                expandBounds(collarBounds, x, y);
                            } else if (digit === 2 && posMod(x, 6) < 2) {
                                collars[2].push(i);
                                expandBounds(collarBounds, x, y);
                            }
                        }
                    }
                    continue;
                }
                const still = offset < 16 && (coastField[cell * 2 + 1] & STILL_FLAGS) === STILL_FLAGS ? 1 : 0;
                for (let x = X; x < X + 2; x++) {
                    if (((x % 3) + 3) % 3 !== 0) continue;
                    const cx = x / 3;
                    const h = hash12(cx, y);
                    if (h >= STORM_DASH_DENSITY) continue;
                    nearCells[offset & 15].push(x, y, Math.floor(h * 256), hash12(cx + 17, y + 31) < 0.25 ? 1 : 0, still);
                    nearCount++;
                    expandBounds(nearBounds, x, y, 3, 1);
                }
            }
        }
    }
    const near = {
        start: new Int32Array(17),
        x: new Int16Array(nearCount),
        y: new Int16Array(nearCount),
        h: new Uint8Array(nearCount),
        cap: new Uint8Array(nearCount),
        still: new Uint8Array(nearCount),
    };
    let at = 0;
    for (let b = 0; b < nearCells.length; b++) {
        const bucket = nearCells[b];
        for (let j = 0; j < bucket.length; j += 5, at++) {
            if ((at & 8191) === 0) yield;
            near.x[at] = bucket[j];
            near.y[at] = bucket[j + 1];
            near.h[at] = bucket[j + 2];
            near.cap[at] = bucket[j + 3];
            near.still[at] = bucket[j + 4];
        }
        near.start[b + 1] = at;
        nearCells[b] = null;
    }
    base.near = near;
    base.threads = Int32Array.from(threads);
    base.collars = collars.map(list => Uint32Array.from(list));
    base.eddies = eddies.map(list => Uint32Array.from(list));
    base.nearBounds = nearBounds;
    base.threadsBounds = threadsBounds;
    base.collarBounds = collarBounds;
    base.eddyBounds = eddyBounds;

    // 3.10 specks (static, stops 0-1) and the caustic net's eight states on
    // stops 0-1 plus sunlit river and lagoon stop 2 (shade checked per frame).
    // Also record the world-aligned coarse water presence grid for fast rain culling.
    const specks = [];
    const caustic = Array.from({ length: 8 }, () => []);
    const specksBounds = createBounds();
    const causticBounds = createBounds();
    let wx0 = Infinity, wy0 = Infinity, wx1 = -Infinity, wy1 = -Infinity;
    const waterGrid = createCoarseGrid(bx, by, tw, th);
    const wBits = waterGrid.bits;
    const wCols = waterGrid.cols;
    const wGx0 = waterGrid.gx0;
    const wGy0 = waterGrid.gy0;
    for (let ty = 0; ty < th; ty++) {
        if ((ty & 1) === 0) yield;
        const y = by + ty;
        const wRowBit = ((y - wGy0) >> 3) * wCols;
        const tRow = ty * tw;
        const yMod3 = posMod(y, 3) === 1;
        let rowHasWater = false;
        for (let tx = 0; tx < tw; tx++) {
            const i = tRow + tx;
            const k = cls[i];
            if (k > 5) continue;
            const x = bx + tx;
            if (!rowHasWater) {
                rowHasWater = true;
                if (y < wy0) wy0 = y;
                if (y + 1 > wy1) wy1 = y + 1;
            }
            if (x < wx0) wx0 = x;
            if (x + 1 > wx1) wx1 = x + 1;
            const wBit = wRowBit + ((x - wGx0) >> 4);
            wBits[wBit >> 3] |= 1 << (wBit & 7);
            if (k > 2) continue;
            if (k === 2) {
                const c = Math.floor((x - fx) / 2);
                const r = Math.floor((y - fy) / 2);
                if (c < 0 || r < 0 || c >= cols || r >= rows) continue;
                const flags = coastField[(r * cols + c) * 2 + 1];
                if (!(flags & COAST_FIELD_FLAGS.water) || (flags & COAST_FIELD_FLAGS.sea)) continue;
            } else if (hash12(Math.floor(x / 2) + 3, y + 71) < 0.04) {
                specks.push(i);
                expandBounds(specksBounds, x, y);
            }
            if (!yMod3) continue;
            for (let step = 0; step < 8; step++) {
                if (sunSparkAt(x, y, step)) {
                    caustic[step].push(i);
                    expandBounds(causticBounds, x, y);
                }
            }
        }
    }
    base.specks = Uint32Array.from(specks);
    base.caustic = caustic.map(list => Uint32Array.from(list));
    base.specksBounds = specksBounds;
    base.causticBounds = causticBounds;
    base.waterBounds = { x0: wx0, y0: wy0, x1: wx1, y1: wy1 };
    base.waterGrid = waterGrid;

    // 3.6 swash states and 3.7 ripple texels, off the coast field. BI-3: one
    // list per global step of the 12-step wave, each texel at its own band's
    // step of it, and the texels a set's big wave turns at its peak, by the
    // global step of the 48-step set their band meets it (`swashBig`).
    // Built in row-major order (`oy` outside `c`) so every list is sorted by `i`.
    const swash = Array.from({ length: SWASH_WAVE }, () => []);
    const swashBig = Array.from({ length: SWASH_SET }, () => []);
    const ripple = [];
    const swashBounds = createBounds();
    const rippleBounds = createBounds();
    const reflectionAt = (x, y) => {
        const c = Math.floor((x - fx) / 2);
        const r = Math.floor((y - fy) / 2);
        if (c < 0 || r < 0 || c >= cols || r >= rows || texelAt(x, y) < 0) return false;
        return (coastField[(r * cols + c) * 2 + 1] & COAST_FIELD_FLAGS.reflection) !== 0;
    };
    const colourAt = (i) => (src[i * 4] << 16) | (src[i * 4 + 1] << 8) | src[i * 4 + 2];
    for (let r = 0; r < rows; r++) {
        yield;
        for (let oy = 0; oy < 2; oy++) {
            const y = fy + r * 2 + oy;
            for (let c = 0; c < cols; c++) {
                const cell = (r * cols + c) * 2;
                const flags = coastField[cell + 1];
                if (!(flags & (COAST_FIELD_FLAGS.swash | COAST_FIELD_FLAGS.reflection))) continue;
                const sd = (coastField[cell] - 128) / 64;
                for (let ox = 0; ox < 2; ox++) {
                    const x = fx + c * 2 + ox;
                    const i = texelAt(x, y);
                    if (i < 0) continue;
                    const k = cls[i];
                    if (flags & COAST_FIELD_FLAGS.swash) {
                        const cliff = (flags & COAST_FIELD_FLAGS.cliffSurf) !== 0;
                        const lagoon = (flags & COAST_FIELD_FLAGS.lagoon) !== 0;
                        const band = Math.floor(y / SWASH_PEEL_ROWS);
                        let touched = false;
                        for (let step = 0; step < SWASH_WAVE; step++) {
                            const code = swashCode(k, sd, posMod(step + band, SWASH_WAVE), x, y, cliff, lagoon);
                            if (code) { swash[step].push(i, code); touched = true; }
                        }
                        const peak = lagoon ? 0 : swashCode(k, sd, 3, x, y, cliff, false, true);
                        if (!lagoon && peak !== swashCode(k, sd, 3, x, y, cliff)) {
                            swashBig[posMod(3 - band, SWASH_SET)].push(i, peak);
                            touched = true;
                        }
                        if (touched) expandBounds(swashBounds, x, y);
                    }
                    if (flags & COAST_FIELD_FLAGS.reflection) {
                        const own = colourAt(i);
                        const left = reflectionAt(x - 1, y) ? colourAt(i - 1) : own;
                        const right = reflectionAt(x + 1, y) ? colourAt(i + 1) : own;
                        if (left === own && right === own) continue;
                        ripple.push(i, Math.floor(hash12(y, 7) * 8), left, right);
                        expandBounds(rippleBounds, x, y);
                    }
                }
            }
        }
    }
    for (let step = 0; step < swash.length; step++) {
        yield;
        swash[step] = Uint32Array.from(swash[step]);
    }
    base.swash = swash;
    base.swashBig = swashBig.map(list => Uint32Array.from(list));
    base.ripple = Uint32Array.from(ripple);
    base.swashBounds = swashBounds;
    base.rippleBounds = rippleBounds;
    base.still = yield* buildStillPaws(base, fields.mirrorStops);

    // 2.9 — the colour of every column-receiving texel (coast flag `water`,
    // not `covered`) that is no water class (a baked mirror, a dither
    // blend), by ascending texel index, for the column landing, plus a coarse
    // receiver grid to skip dry-land lights and rows before scanning.
    const recvIdx = [];
    const recvRgb = [];
    const recvGrid = createCoarseGrid(bx, by, tw, th);
    const rBits = recvGrid.bits;
    const rCols = recvGrid.cols;
    const rGx0 = recvGrid.gx0;
    const rGy0 = recvGrid.gy0;
    let rx0 = Infinity, ry0 = Infinity, rx1 = -Infinity, ry1 = -Infinity;
    let sx0 = Infinity, sy0 = Infinity, sx1 = -Infinity, sy1 = -Infinity;
    for (let ty = 0; ty < th; ty++) {
        if ((ty & 1) === 0) yield;
        const y = by + ty;
        const r = Math.floor((y - fy) / 2);
        if (r < 0 || r >= rows) continue;
        const tRow = ty * tw;
        const fRow = r * cols;
        const rRowBit = ((y - rGy0) >> 3) * rCols;
        for (let tx = 0; tx < tw; tx++) {
            const i = tRow + tx;
            const k = cls[i];
            if (k === CLS_EMPTY) continue;
            const x = bx + tx;
            const c = Math.floor((x - fx) / 2);
            if (c < 0 || c >= cols) continue;
            const flags = coastField[(fRow + c) * 2 + 1];
            if ((flags & STILL_FLAGS) === STILL_FLAGS) {
                if (x < sx0) sx0 = x;
                if (x + 1 > sx1) sx1 = x + 1;
                if (y < sy0) sy0 = y;
                if (y + 1 > sy1) sy1 = y + 1;
            }
            if (!(flags & COAST_FIELD_FLAGS.water) || (flags & COAST_FIELD_FLAGS.covered)) continue;
            const rBit = rRowBit + ((x - rGx0) >> 4);
            rBits[rBit >> 3] |= 1 << (rBit & 7);
            if (x < rx0) rx0 = x;
            if (x + 1 > rx1) rx1 = x + 1;
            if (y < ry0) ry0 = y;
            if (y + 1 > ry1) ry1 = y + 1;
            if (k <= CLS_CREST) continue;
            recvIdx.push(i);
            recvRgb.push(colourAt(i));
        }
    }
    base.recvIdx = Uint32Array.from(recvIdx);
    base.recvRgb = Uint32Array.from(recvRgb);
    base.recvGrid = recvGrid;
    base.recvBounds = { x0: rx0, y0: ry0, x1: rx1, y1: ry1 };
    base.stillWaterBounds = { x0: sx0, y0: sy0, x1: sx1, y1: sy1 };
    return base;
}

// 3.6 applyCoastSwash on one texel of class `k` at its band's wave step
// `cyc`: 0 unchanged, else the class it becomes (CLS_FOAM, CLS_CREST, CLS_WET,
// CLS_WET_DARK) in the low nibble, with SWASH_GLOW on the sea's crest front
// during the in-steps (BI-8; such a code keeps CLS_CREST even over a baked
// crest). E2-05: at the cliff's foot (`cliff`) the front breaks over the
// mirror texels too. QW-4: a lagoon bank laps at half reach; BI-3: a set's
// big wave (`big`) reaches one lattice step further at its peak.
function swashCode(k, sd, cyc, x, y, cliff = false, lagoon = false, big = false) {
    let reach = cyc < 4 ? cyc : (cyc < 7 ? 6 - cyc : 0);
    let extent = cyc < 4 ? cyc : 3;
    if (lagoon) {
        reach *= 0.5;
        extent *= 0.5;
    } else if (big && reach > 2.5) {
        reach += 1;
    }
    if (sd > 0) {
        if (k === CLS_EMPTY || (!cliff && k > 5 && k !== CLS_FOAM && k !== CLS_CREST)) return 0;
        const front = 0.05 + reach * SWASH_STEP_TILES;
        let out = 0;
        if (sd < front - SWASH_STEP_TILES) out = CLS_FOAM;
        else if (sd < front) {
            if (cyc < 4 && !lagoon) return CLS_CREST | SWASH_GLOW;
            out = CLS_CREST;
        } else if (sd < front + 0.06 && waterBayer4(x, y) < 0.5) out = CLS_FOAM;
        return out === k ? 0 : out;
    }
    const darker = cyc < 4.5 ? 2 : (cyc < 6.5 ? 1 : 0);
    if (darker < 0.5 || sd <= -0.02 - extent * SWASH_STEP_TILES) return 0;
    if (k === CLS_WET_DARK) return 0;
    if (k === CLS_WET) return CLS_WET_DARK;
    if (k === CLS_BEACH) return darker > 1.5 ? CLS_WET_DARK : CLS_WET;
    return 0;
}

// BI-1 — still water's cat's paw candidates (the resident `stillPawAt`,
// `mirrorStormColour` and still block of `applyWaterState`): every texel on
// lagoon water a paw can turn, with the gust it must pass (`need`: the C-W3
// paw rule's static ruffle and order, then the stop's deeper share or a
// mirror's Bayer share) and the colour it takes (`colour`: a stop index,
// STILL_CREST for FOAM_CREST). A water stop steps one deeper, or one lighter
// on the static ripple set; a baked mirror gives way to the stop it was
// painted over (that stop's own paw step listed after it, so it wins when
// the gust passes both). Grouped by STILL_BLOCK_W x STILL_BLOCK_H world block
// with the block's lowest need, so a rebuild skips a block the gust field
// cannot reach.
function* buildStillPaws(base, mirrorStops) {
    const { bx, by, cls, fx, fy, cols, rows, cycleOffset, coastField, texelAt } = base;
    const stillAt = (x, y) => {
        const c = Math.floor((Math.floor(x / 3) * 3 - fx) / 2);
        const r = Math.floor((y - fy) / 2);
        if (c < 0 || r < 0 || c >= cols || r >= rows) return false;
        const offset = cycleOffset[r * cols + c];
        return (offset < 16 || offset > 31) && (coastField[(r * cols + c) * 2 + 1] & STILL_FLAGS) === STILL_FLAGS;
    };
    const { base: deepBase, gain: deepGain, cap: deepCap } = STILL_PAW_ORDER;
    // Bucket on insertion, preserving mirror-before-paw order within a
    // block. Only occupied block IDs need sorting, never the texels.
    const blocks = new Map();
    let n = 0;
    function add(block, x, y, need, colour) {
        let list = blocks.get(block);
        if (!list) blocks.set(block, list = []);
        list.push(x, y, need, colour);
        n++;
    }
    for (let r = 0; r < rows; r++) {
        yield;
        for (let c = 0; c < cols; c++) {
            const cell = r * cols + c;
            const flags = coastField[cell * 2 + 1];
            if ((flags & STILL_FLAGS) !== STILL_FLAGS) continue;
            const mirror = (flags & COAST_FIELD_FLAGS.reflection) !== 0;
            for (let oy = 0; oy < 2; oy++) {
                for (let ox = 0; ox < 2; ox++) {
                    const x = fx + c * 2 + ox;
                    const y = fy + r * 2 + oy;
                    const i = texelAt(x, y);
                    if (i < 0) continue;
                    const k = cls[i];
                    const stop = mirror && mirrorStops ? ((mirrorStops[cell * 2 + oy] >> (ox ? 4 : 0)) & 15) - 1 : -1;
                    if (k > 5 && stop < 0) continue;
                    const bayer = waterBayer4(x, y);
                    const ruffle = cloudTileSample(fract((x + 517) / 768) * 256, fract((y + 229) / 256) * 256);
                    const pawNeed = Math.max(0, SEA_PAW_THRESHOLD - (ruffle - 0.5) * 0.36 - (bayer - 0.5) * 0.06);
                    const block = Math.floor((y - by) / STILL_BLOCK_H) * 65536 + Math.floor((x - bx) / STILL_BLOCK_W);
                    let need = pawNeed;
                    let shown = k;
                    if (k > 5) {
                        if (bayer >= STILL_MIRROR_BREAK.cap) continue;
                        need = Math.max(pawNeed, (bayer - STILL_MIRROR_BREAK.base) / STILL_MIRROR_BREAK.gain);
                        shown = stop;
                        if (need < 1) add(block, x, y, need, stop);
                    }
                    if (!stillAt(x, y)) continue;
                    const order = 0.55 * cloudTileSample(fract((x + 211) / 144) * 256, fract((y + 91) / 48) * 256) + 0.45 * bayer;
                    if (hash12(x + 131, y + 57) < STILL_PAW_RIPPLE && order > 0.5) {
                        if (need < 1) add(block, x, y, need, shown === 0 ? STILL_CREST : shown - 1);
                    } else if (order < deepCap) {
                        const deep = Math.max(need, (order - deepBase) / deepGain);
                        if (deep < 1) add(block, x, y, deep, Math.min(shown + 1, 4));
                    }
                }
            }
        }
    }
    yield;
    const out = {
        x: new Int16Array(n),
        y: new Int16Array(n),
        need: new Float32Array(n),
        colour: new Uint8Array(n),
        start: [],
        blockX: [],
        blockY: [],
        blockNeed: [],
    };
    let at = 0;
    for (const block of Uint32Array.from(blocks.keys()).sort()) {
        const list = blocks.get(block);
        out.start.push(at);
        out.blockX.push(bx + (block % 65536) * STILL_BLOCK_W);
        out.blockY.push(by + Math.floor(block / 65536) * STILL_BLOCK_H);
        let minimum = Infinity;
        for (let j = 0; j < list.length; j += 4, at++) {
            if ((at & 8191) === 0) yield;
            out.x[at] = list[j];
            out.y[at] = list[j + 1];
            out.need[at] = list[j + 2];
            out.colour[at] = list[j + 3];
            minimum = Math.min(minimum, list[j + 2]);
        }
        out.blockNeed.push(minimum);
    }
    out.start.push(n);
    out.blocks = out.blockNeed.length;
    return out;
}

// ---------------------------------------------------------------------------
// Palette: every colour a layer writes, through the Canvas water transform.

function buildPalette(atmosphere, postFx, storm) {
    const mood = waterMoodFor(atmosphere);
    const sunBand = waterSunBandFor(atmosphere);
    const band = 1 + (WATER_SUN_BAND - 1) * sunBand;
    const grade = atmosphere?.lightGrade || null;
    const water = rgb01 => u32Of(CanvasGrade.canvasWaterPreimage(waterSurfaceRgb(rgb01, mood, sunBand), grade, { postFx, sky: mood }));
    // The depth stops, then the 3.3 (a) trough one stop below the deepest
    // (index 6: an open texel's body stop reaches it).
    const seaStops = [...COAST_PALETTE.stops, COAST_PALETTE.trough];
    const stops = seaStops.map(rgb => water(to01(rgb)));
    const cloudCover = clamp01(atmosphere?.weather?.cloudCover);
    const overcast = clamp01((cloudCover - 0.7) / 0.2);
    // Today's static dashes (the resident reduced-motion / MINIMAL frame).
    const staticDash = seaStops.map((rgb) => {
        const c = to01(rgb);
        const luma = c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
        let contrast = storm ? 0.16 : 0.10;
        contrast = contrast + (Math.min(contrast, 0.06) - contrast) * overcast * (1 - storm);
        contrast *= Math.max(storm ? 0.35 : 0.15, Math.min(1, (luma - 0.27) / 0.15));
        return water(c.map(v => v * (1 + contrast)));
    });
    // NE v0.67.1 F — dim shoreline foam at night; starlight stays un-dimmed.
    const fScale = foamNightScale(mood);
    const canal = [null, ...[0.22, 0.32, 0.72].map((weight, i) => {
        const tint = i === 0 ? COAST_PALETTE.stops[5] : COAST_PALETTE.foam.map(v => v * fScale);
        return COAST_PALETTE.stops.map(rgb => water(rgb.map((v, k) => (v + (tint[k] - v) * weight) / 255)));
    })];
    const classes = [];
    classes[CLS_FOAM] = water(to01(COAST_PALETTE.foam).map(v => v * fScale));
    classes[CLS_CREST] = water(to01(COAST_PALETTE.foamCrest).map(v => v * fScale));
    classes[CLS_WET] = u32Of(to01(COAST_PALETTE.wetSand));
    classes[CLS_WET_DARK] = u32Of(to01(COAST_PALETTE.wetSandDark));
    const starlight = water(to01(COAST_PALETTE.foamCrest));
    // The path: graded, held at HSL L <= 0.70 (seaPathCap), painted as the
    // preimage of that; fire glints preserve their warm receiver stops.
    // NE P3.3b — at night, lit moon-path stops (indices 4..5, kind 3) escape
    // the night grade like emitters: the ungraded stop is a named seaPath
    // colour lifted toward cool silver under the V6 cap and seaPathCap, laid
    // post-grade in drawCanvasWaterColumns because the night grade clips its
    // preimage. Sun stops (indices 0..3) and daytime frames stay unchanged.
    const pathOut = (hex, index) => {
        const raw = hexRgb01(hex).map(v => v * band);
        if (!grade) return u32Of(raw);
        const graded = CanvasGrade.canvasFrameGradeRgb(raw, grade, { postFx });
        if (index >= 4 && mood.night > 0) {
            const lifted = liftMoonPathRgb(graded, raw, mood.night, waterMaxSaturation(mood));
            const l = 0.5 * (Math.max(...lifted) + Math.min(...lifted));
            return u32Of(l > 0.70 ? lifted.map(v => v * 0.70 / l) : lifted);
        }
        const l = 0.5 * (Math.max(...graded) + Math.min(...graded));
        return u32Of(l > 0.70 ? CanvasGrade.canvasFramePreimage(graded.map(v => v * 0.70 / l), grade, { postFx }) : raw);
    };
    const path = ART_RAMPS.seaPath.map(pathOut);
    const mirrorMemo = new Map();
    const waterMemo = new Map();
    const convert = (memo, colour, capped) => {
        let out = memo.get(colour);
        if (out === undefined) {
            const c = [(colour >> 16) / 255, ((colour >> 8) & 255) / 255, (colour & 255) / 255];
            const moody = waterSurfaceRgb(c, mood, sunBand);
            out = u32Of(capped ? CanvasGrade.canvasWaterPreimage(moody, grade, { postFx, sky: mood }) : moody);
            memo.set(colour, out);
        }
        return out;
    };
    return {
        stops,
        canal,
        staticDash,
        classes,
        starlight,
        specks: COAST_PALETTE.seabedSpecks.map(rgb => water(to01(rgb))),
        caustics: COAST_PALETTE.caustics.map(rgb => water(to01(rgb))),
        path,
        // A rippled reflection texel: water colours as water, anything else
        // (a mirrored roof, timber) moody but uncapped, as the resident pass.
        ripple: (colour) => {
            const b = colour & 255;
            const g = (colour >> 8) & 255;
            const r = colour >> 16;
            return b >= r + 6 && g >= r ? convert(waterMemo, colour, true) : convert(mirrorMemo, colour, false);
        },
    };
}

// ---------------------------------------------------------------------------
// The frame's water state (the resident GpuFrameState `resolveWaterFx` for this canvas).

function resolveFx(renderer, atmosphere) {
    const level = renderer?.gpuWorld?._compositeQualityLevel
        ?? (renderer?.postFx?.isActive?.() === true ? renderer.postFx.ladder.getLevel() : 0);
    const motion = Math.max(0, Math.min(2, Number(renderer.motionScale ?? 1) || 0));
    const clock = effectBudgetMode('waterCrests', level) === 'on' ? motion : 0;
    const t = (((Number(renderer.motionTimeMs) || 0) % 1000000) + 1000000) % 1000000;
    const weather = atmosphere?.weather || {};
    const type = String(weather.type || 'clear');
    const raining = type === 'rain' || type === 'storm';
    const grade = atmosphere?.lightGrade || {};
    const zoom = Number(renderer.camera?.zoom) || 1;
    return {
        clock,
        t,
        starlight: resolveStarlight(atmosphere, weather, grade, atmosphere?.lighting?.moonFill ?? atmosphere?.sky?.moon?.fill, level),
        storm: type === 'storm' ? 1 : 0,
        // EN-4 — rings only where rain falls as rain (snow leaves none).
        rain: raining && effectBudgetMode('rainRings', level) !== 'off'
            ? liquidPrecipitation(atmosphere, weather)
            : 0,
        caustics: effectBudgetMode('shallowCaustics', level) === 'on'
            && !raining && (grade.daylight ?? 1 - (grade.night || 0)) > 0.5
            && (Number(grade.sunBand) || 0) > 0.3
            && clamp01(weather.cloudCover) < 0.5
            && (Number(grade.night) || 0) < 0.5
            && zoom >= 1.2,
        swash: effectBudgetMode('coastSwash', level) === 'on' && motion > 0,
        // 3.4 — the sunlit course and the cat's paws shed at MINIMAL.
        seaWeather: effectBudgetMode('sea-weather', level) === 'on',
        // W6.11 — the grass gust course: FULL only, never under reduced motion.
        grassGust: effectBudgetMode('grassGust', level) === 'on' && motion > 0,
        // BI-1 — still water's paws (FULL and REDUCED, never under reduced
        // motion) and the knot wind's share of its crests.
        stillPaws: effectBudgetMode('stillPaws', level) === 'on' && motion > 0,
        stillShare: stillWaterWindShare(weather),
        // BI-8 — the summer surf glow on the swash's crest front.
        surfGlow: resolveSurfGlow(atmosphere, weather, grade, atmosphere?.lighting?.moonFill ?? 0,
            effectBudgetMode('coastSwash', level) === 'on' && motion > 0),
        // E2-03 — the swell sets' drift, on the unwrapped motion clock.
        swellDrift: swellDriftRows(renderer.motionTimeMs),
        deepTick: Math.floor(t * 0.006 * clock),
        nearTick: Math.floor(t * 0.004 * clock),
        ringTick: Math.floor(t * 0.007 * clock),
        swashStep: Math.floor(t * SWASH_STEP_RATE * clock),
        rippleTick: Math.floor(t * 0.002 * clock),
        // 3.7 — heavy rain gives this share of the mirror texels back to
        // the water (the mood layer shows their stop); they no longer ripple.
        mirrorDrop: mirrorStormDrop(weather, atmosphere),
        columnTick: Math.floor(t * COLUMN_TICK_RATE * clock),
        // 2.2 — the column's footprint march (FULL 8, REDUCED 4, MINIMAL 0).
        march: FOOTPRINT_MARCH_STEPS[effectBudgetMode('footprint-occlusion', level)] ?? 0,
        horizonTop: OCEAN_HORIZON_WORLD_Y + openSeaHazeRows(weather.fog),
    };
}

function drawOverlayStarlight(renderer, fx, palette, sea, cursor, out, riseMap, x0, y0, w, rx0, ry0, rx1, ry1) {
    if (!(fx.starlight > 0) || sea.road?.kind !== 3) return;
    const view = sea.view;
    const gx = view.x0 + (sea.road.body?.xFrac ?? 0.5) * (view.x1 - view.x0);
    const grow = 0.12 * (sea.road.growScale ?? 1);
    const yStart = Math.max(ry0, fx.horizonTop);
    const caps = sea.caps;
    for (let y = yStart; y < ry1; y++) {
        const roadHalf = 0.95 * (5 + (y + 0.5 - view.y0) * grow);
        if (roadHalf <= 0) continue;
        const rowX0 = Math.max(rx0, Math.floor(gx - roadHalf) - 1);
        const rowX1 = Math.min(rx1, Math.ceil(gx + roadHalf) + 1);
        if (rowX0 >= rowX1) continue;
        const oRow = (y - y0) * w - x0;
        const cxEnd = Math.floor((rowX1 - 1) / 3);
        for (let cx = Math.floor(rowX0 / 3); cx <= cxEnd; cx++) {
            const xA = cx * 3 > rowX0 ? cx * 3 : rowX0;
            const xB = cx * 3 + 2 < rowX1 ? cx * 3 + 2 : rowX1;
            if (xA >= xB) continue;
            if (riseMap[oRow + xA] <= 0 && (xA + 1 >= xB || riseMap[oRow + xA + 1] <= 0)) continue;
            const seed = hash12(cx + 307, y + 43);
            const life = Math.floor((fx.deepTick + Math.floor(seed * STARLIGHT_HOLD)) / STARLIGHT_HOLD);
            if (hash12(cx + 311 + life * 7, y + 47 + life * 3) >= STARLIGHT_DENSITY * fx.starlight) continue;
            for (let x = xA; x < xB; x++) {
                const p = oRow + x;
                if (riseMap[p] <= 0) continue;
                if (Math.abs(x + 0.5 - gx) >= roadHalf) continue;
                let colour = palette.starlight;
                if (capInfoAt(caps, cursor, x, y) & SEA_OPEN_SEA) {
                    const c = canvasSeaMarkRgb(renderer, 'crest', x, y, true);
                    if (c >= 0) colour = ((255 << 24) | ((c & 255) << 16) | (c & 0xff00) | (c >> 16)) >>> 0;
                }
                out[p] = colour;
            }
        }
    }
}

// 3.2 — the sun/moon path (glintDash), screen-anchored: its x is the sky
// body's screen x, its half-width grows down the frame. Only water texels
// (in-map stop <= 5 not masked by swash/foam, or open sea below horizonTop) take it.
function rebuildPath(state, base, fx, palette, view, glint) {
    const moon = glint.kind === 3;
    const baseWidth = glint.kind === 2 ? GLINT_NOON_BASE : 5;
    const grow = (glint.kind === 2 ? 0.12 * NOON_GLINT_GROW_GAIN : 0.12) * (glint.growScale ?? 1);
    const gx = view.x0 + clamp01(glint.body?.xFrac ?? 0.5) * (view.x1 - view.x0);
    const top = Math.max(Math.floor(view.y0), fx.horizonTop);
    const bottom = Math.ceil(view.y1);
    if (bottom <= top) return false;
    // NE P3.3 — wider moon road, denser dashes, and bright silver stop.
    const maxHalf = (baseWidth + (bottom - view.y0) * grow) * (moon ? 0.95 : 1);
    const px0 = Math.floor(gx - maxHalf) - 6;
    const pw = Math.ceil(maxHalf * 2) + 12;
    const layer = layerCanvas(state.path, pw, bottom - top);
    const out = layer.u32;
    const lo = palette.path[(glint.kind - 1) * 2];
    const hi = palette.path[(glint.kind - 1) * 2 + 1];
    const tick = fx.deepTick;
    const width = moon ? 6 : 3;
    // The pale day path thins past NOON_GLINT_FULL_TEXEL backing px a texel,
    // so a close zoom shows single glints, not a field of dashes.
    const density = moon
        ? 0.28
        : GLINT_DASH_DENSITY * (glint.kind === 2 ? Math.min(1, NOON_GLINT_FULL_TEXEL / Math.max(view.texelPx, 1e-3)) : 1);
    const thresh = density * glint.strength;
    const pale = glint.kind === 2;
    const { bx, by, tw, th, cls } = base;
    const mask = state.mask;
    const o = state.overlay;
    const ox = o?.x ?? 0;
    const oy = o?.y ?? 0;
    const ow = o?.canvas?.width || 0;
    const oh = o?.canvas?.height || 0;
    for (let y = top; y < bottom; y++) {
        const half = (baseWidth + (y + 0.5 - view.y0) * grow) * (moon ? 0.95 : 1);
        const c0 = Math.floor((gx - half) / width);
        const c1 = Math.floor((gx + half) / width);
        const ty = y - by;
        const inTerrainY = ty >= 0 && ty < th;
        const tRow = ty * tw;
        const inOverlayY = Boolean(mask && y >= oy && y < oy + oh);
        const mRow = (y - oy) * ow - ox;
        const outRow = (y - top) * pw - px0;
        for (let cx = c0; cx <= c1; cx++) {
            const xStart = cx * width;
            // Exact upper bound on `weight` across `[xStart, xStart + width - 1]`.
            let maxW = 1;
            if (xStart + width - 0.5 < gx) maxW = 1 - (gx - (xStart + width - 0.5)) / half;
            else if (xStart + 0.5 > gx) maxW = 1 - (xStart + 0.5 - gx) / half;
            if (maxW <= 0) continue;
            let life = 0;
            let glintTick = tick;
            let rollSun = 0;
            let sunThreshold = thresh;
            let rollMoon = 0;
            if (moon) {
                life = Math.floor((tick + Math.floor(hash12(cx + 37, y + 5) * MOON_DASH_HOLD)) / MOON_DASH_HOLD);
                rollMoon = hash12(cx + life * 5, y + life * 2);
                if (rollMoon >= thresh * maxW) continue;
            } else {
                glintTick = pale
                    ? Math.floor((tick + Math.floor(hash12(cx + 37, y + 5) * NOON_DASH_HOLD)) / NOON_DASH_HOLD)
                    : tick;
                rollSun = hash12(cx + glintTick * 7, y + glintTick * 3);
                if (rollSun >= thresh * maxW) continue;
                // The packet is shared across the whole three-texel dash.
                if (!pale) sunThreshold *= goldRoad(xStart + 1, y);
            }
            const tone = moon ? hash12(cx + 5, y + life * 11) : hash12(cx + 5, y + glintTick * 11);
            for (let x = xStart; x < xStart + width; x++) {
                const weight = 1 - Math.abs(x + 0.5 - gx) / half;
                if (weight <= 0) continue;
                let colour;
                if (moon) {
                    if (rollMoon >= density * glint.strength * Math.pow(weight, 1.25)) continue;
                    colour = tone < weight * 0.85 ? hi : lo;
                } else {
                    if (rollSun >= sunThreshold * weight) continue;
                    colour = tone < weight ? hi : lo;
                }
                if (inTerrainY) {
                    const tx = x - bx;
                    if (tx >= 0 && tx < tw) {
                        const k = cls[tRow + tx];
                        if (k !== CLS_EMPTY) {
                            if (k > 5) continue;
                            if (inOverlayY && x >= ox && x < ox + ow && mask[mRow + x]) continue;
                        }
                    }
                }
                out[outRow + x] = colour;
            }
        }
    }
    layer.ctx.putImageData(layer.image, 0, 0);
    layer.x = px0;
    layer.y = top;
    return true;
}

/**
 * 2.7 / 2.9 — warm beacon glints and lamp columns built this frame land on
 * the ungraded overlay after the frame grade (the resident pass does too),
 * carved by every sprite the depth pass drew over the
 * water (`drawCarvedTerrainLayer`). Call where the emitter cuts land, only
 * when the resident scene pass did not render the frame.
 */
export function drawCanvasWaterColumns(overlayCtx, renderer) {
    const state = renderer?._canvasWater;
    const glow = state?.glowDraw === true;
    const moonPath = state?.pathPostGrade === true;
    if (!state || (!state.columnsLive && !glow && !moonPath) || !renderer.camera) return;
    overlayCtx.save();
    renderer.camera.applyTransform(overlayCtx);
    overlayCtx.imageSmoothingEnabled = false;
    overlayCtx.globalCompositeOperation = 'source-over';
    // BI-8 — the summer surf glow over the graded crest, at its strength
    // (the resident `mix(graded, SURF_GLOW, u_surfGlow)`).
    if (glow) {
        state.glowDraw = false;
        overlayCtx.globalAlpha = Math.min(1, state.glowAlpha);
        drawCarvedTerrainLayer(overlayCtx, renderer, state.glow);
    }
    overlayCtx.globalAlpha = 1;
    // NE P3.3b — night moon-path glints land post-grade under the lamp columns.
    if (moonPath) {
        state.pathPostGrade = false;
        drawCarvedTerrainLayer(overlayCtx, renderer, state.path);
    }
    if (state.columnsLive) {
        state.columnsLive = false;
        drawCarvedTerrainLayer(overlayCtx, renderer, state.columns);
    }
    overlayCtx.restore();
}

/**
 * Draw the frame's water state over the terrain cache (after the mood copy),
 * in world space under the camera transform. Returns nothing; diagnostics
 * land on `renderer._canvasWater.stats`. Pass Infinity or { sync: true }
 * to finish the terrain base immediately (chunk budgets are independent).
 */
export function drawCanvasWaterState(ctx, renderer, atmosphere, options) {
    const view = visibleWorldRect(ctx);
    if (!view) return;
    const state = renderer._canvasWater ||= {
        base: null,
        baseWork: null,
        chunks: new Map(),
        caps: new Map(),
        capWork: null,
        nextCaps: null,
        nextCapWork: null,
        canvasPool: [],
        overlay: {},
        overlayValid: false,
        path: {},
        pathMaskEpoch: 0,
        sun: {},
        // BI-8 — the swash's glowing crest front, laid after the grade.
        glow: {},
        glowLive: false,
        glowValid: false,
        glowDraw: false,
        glowAlpha: 0,
        // 3.3 (a) — the cap chunks holding sea canvases (`chunkSeaCanvas`).
        seaCanvasChunks: new Set(),
        seaLutKey: '',
        seaLutSpec: null,
        seaLutActive: false,
        seaLutFresnel: false,
        seaLutStripEnd: -Infinity,
        seaLutBandEnd: -Infinity,
        seaLut: new Uint32Array(28),
        columns: {},
        columnMemo: new Map(),
        columnPixels: [],
        columnNextPixels: [],
        columnDirtyTiles: null,
        columnForceFull: true,
        columnAccP: [],
        columnAccR: [],
        columnAccG: [],
        columnAccB: [],
        columnAccLift: [],
        columnAccBaseI: [],
        columnAccSd: [],
        gust: null,
        mask: null,
        maskEpoch: 0,
        rise: null,
        stillWasActive: null,
        prevStarlightBounds: null,
        overlayKey: '',
        overlayTokens: null,
        pathKey: '',
        sunKey: '',
        columnKey: '',
        paletteKey: '',
        palette: null,
        stats: {
            baseMs: 0,
            overlayMs: 0,
            overlayBuilds: 0,
            overlayArea: 0,
            overlayDirtyArea: 0,
            overlayReasons: createOverlayReasons(),
            overlayLastReasons: [],
            overlayParts: {
                clearMs: 0, rippleMs: 0, capsMs: 0, staticDashMs: 0, causticsMs: 0,
                nearMs: 0, deepMs: 0, starlightMs: 0, stillMs: 0, specksMs: 0,
                rainMs: 0, swashMs: 0, uploadMs: 0,
            },
            pathMs: 0,
            pathBuilds: 0,
            pathSkips: 0,
            pathArea: 0,
            chunks: 0,
            chunksPending: 0,
            caps: 0,
            capsPending: 0,
            nextCapsPending: 0,
            capMs: 0,
            capBuilds: 0,
            capChunkMs: 0,
            capMaxChunkMs: 0,
            capColdBuilds: 0,
            capDriftBuilds: 0,
            capResumes: 0,
            capSwaps: 0,
            sunMs: 0,
            sunBuilds: 0,
            seaCanvasMs: 0,
            seaCanvasBuilds: 0,
            columnMs: 0,
            columnBuilds: 0,
            columns: 0,
            activeColumns: 0,
        },
    };
    const fields = renderer._coastBake?.waterFields;
    const baseKey = `${renderer.terrainCacheKey}|${fields?.revision}`;
    if (state.base?.key === baseKey) {
        state.baseWork = null;
    } else {
        const cache = renderer.terrainCache;
        // A replacement surface can have the same key after recovery. Never
        // resume a readback against the previous (possibly released) canvas.
        if (state.baseWork?.key !== baseKey || state.baseWork.cache !== cache || state.baseWork.fields !== fields) {
            state.baseWork = { key: baseKey, cache, fields, work: buildBase(renderer), elapsed: 0 };
            state.glowDraw = state.pathPostGrade = state.columnsLive = false;
        }
        const job = state.baseWork;
        const budget = canvasWaterBakeBudget(options, cache?.width * cache?.height);
        const result = stepCanvasWaterBake(renderer, job, budget);
        if (!result.done) {
            // Frozen captures wait for these counts before sampling. No cap
            // can be published until the new terrain base is complete.
            state.stats.capsPending = 1;
            return;
        }
        state.baseWork = null;
        state.base = result.value;
        if (state.base) state.base.buildMs = job.elapsed;
        state.stats.capsPending = 0;
        state.caps.clear();
        state.capWork = null;
        state.nextCaps = null;
        state.nextCapWork = null;
        for (const chunk of state.seaCanvasChunks) recycleChunkCanvases(state, chunk, 0);
        state.seaCanvasChunks.clear();
        trimCanvasPool(state, 0);
        state.overlayKey = '';
        state.overlayTokens = null;
        state.overlayValid = false;
        state.glowValid = false;
        state.stillWasActive = null;
        state.prevStarlightBounds = null;
        state.pathKey = '';
        state.sunKey = '';
        state.columnKey = '';
        state.columnForceFull = true;
        state.columnPixels.length = 0;
        state.columns.contentBounds = null;
        state.maskEpoch++;
        if (state.base) state.stats.baseMs = state.base.buildMs;
    }
    const base = state.base;
    if (!base) return;
    const fx = resolveFx(renderer, atmosphere);
    const postFx = renderer.postFx?.isActive?.() === true;
    const mood = waterMoodFor(atmosphere);
    const cloudStep = Math.round(clamp01((clamp01(atmosphere?.weather?.cloudCover) - 0.7) / 0.2) * 8);
    const paletteKey = `${waterMoodKey(mood)}:${waterSunBandFor(atmosphere)}|${CanvasGrade.canvasGradeKey(atmosphere?.lightGrade || null, { postFx })}|${fx.storm}|${cloudStep}`;
    if (state.paletteKey !== paletteKey) {
        state.palette = buildPalette(atmosphere, postFx, fx.storm);
        state.paletteKey = paletteKey;
        state.columnMemo.clear();
    }
    const palette = state.palette;
    const rect = {
        x0: Math.floor((view.x0 - 8) / OVERLAY_SNAP) * OVERLAY_SNAP,
        y0: Math.floor((view.y0 - 8) / OVERLAY_SNAP) * OVERLAY_SNAP,
    };
    rect.w = Math.ceil((view.x1 + 8) / OVERLAY_SNAP) * OVERLAY_SNAP - rect.x0;
    rect.h = Math.ceil((view.y1 + 8) / OVERLAY_SNAP) * OVERLAY_SNAP - rect.y0;
    const cX0 = Math.floor(rect.x0 / CHUNK_W);
    const cY0 = Math.floor(rect.y0 / CHUNK_H);
    const cX1 = Math.floor((rect.x0 + rect.w - 1) / CHUNK_W);
    const cY1 = Math.floor((rect.y0 + rect.h - 1) / CHUNK_H);

    // The deep field's chunks over the rect, a few built per frame.
    const newDeepChunks = [];
    let chunksPending = 0;
    if (fx.clock > 0) {
        let built = 0;
        let visible = 0;
        for (let cy = cY0; cy <= cY1; cy++) {
            if ((cy + 1) * CHUNK_H <= OCEAN_HORIZON_WORLD_Y) continue;
            for (let cx = cX0; cx <= cX1; cx++) {
                visible++;
                const key = `${cx},${cy},${fx.storm}`;
                const hit = state.chunks.get(key);
                if (hit) {
                    state.chunks.delete(key);
                    state.chunks.set(key, hit);
                } else if (built < CHUNK_BUILDS_PER_FRAME) {
                    state.chunks.set(key, buildChunk(cx, cy, fx.storm));
                    newDeepChunks.push([cx, cy]);
                    built++;
                } else {
                    chunksPending++;
                }
            }
        }
        const cap = Math.max(CHUNK_CACHE_MIN, visible * 2);
        for (const key of state.chunks.keys()) {
            if (state.chunks.size <= cap) break;
            state.chunks.delete(key);
        }
        state.stats.chunks = state.chunks.size;
    }
    state.stats.chunksPending = chunksPending;

    // 3.3 (a) — the cap chunks over the rect, built in resumable row slices
    // within `CAP_BUILD_BUDGET_MS`. E2-03: when the swell drift steps, visible
    // chunks rebuild for `nextDrift` into `nextCaps` while the current
    // generation keeps drawing, and swap in atomically once every visible chunk
    // is complete.
    const newCapChunks = [];
    let capsPending = 0;
    let nextPending = 0;
    let capsSwapped = false;
    {
        const started = performance.now();
        let visible = 0;
        if (!state.caps.size && !state.capWork) state.capsDrift = fx.swellDrift;
        if (fx.swellDrift !== state.capsDrift && !state.nextCaps) {
            state.nextCaps = new Map();
            state.nextDrift = fx.swellDrift;
            state.nextCapWork = null;
        }
        // Drop any paused partial chunk that scrolled off-screen (bounded O(1)).
        const workInView = (w) => w && w.cx >= cX0 && w.cx <= cX1 && w.cy >= cY0 && w.cy <= cY1 && (w.cy + 1) * CHUNK_H > OCEAN_HORIZON_WORLD_Y;
        if (state.capWork && (!workInView(state.capWork) || state.caps.has(state.capWork.id))) state.capWork = null;
        if (state.nextCapWork && (!state.nextCaps || !workInView(state.nextCapWork) || state.nextCaps.has(state.nextCapWork.id))) state.nextCapWork = null;

        // First resume any in-progress cold cap chunk before starting new ones.
        if (state.capWork && performance.now() - started < CAP_BUILD_BUDGET_MS) {
            const w = state.capWork;
            const prevResumes = w.resumes;
            const done = stepCapChunkBuilder(w, started, CAP_BUILD_BUDGET_MS);
            if (w.resumes > prevResumes) state.stats.capResumes++;
            if (done) {
                state.caps.set(w.id, done);
                newCapChunks.push([w.cx, w.cy]);
                state.capWork = null;
                state.stats.capBuilds++;
                state.stats.capColdBuilds++;
                state.stats.capChunkMs = done.buildMs;
                if (done.buildMs > state.stats.capMaxChunkMs) state.stats.capMaxChunkMs = done.buildMs;
            }
        }
        // Resume any in-progress next-generation drift chunk.
        if (state.nextCapWork && !state.capWork && performance.now() - started < CAP_BUILD_BUDGET_MS) {
            const w = state.nextCapWork;
            const prevResumes = w.resumes;
            const done = stepCapChunkBuilder(w, started, CAP_BUILD_BUDGET_MS);
            if (w.resumes > prevResumes) state.stats.capResumes++;
            if (done) {
                state.nextCaps.set(w.id, done);
                state.nextCapWork = null;
                state.stats.capBuilds++;
                state.stats.capDriftBuilds++;
                state.stats.capChunkMs = done.buildMs;
                if (done.buildMs > state.stats.capMaxChunkMs) state.stats.capMaxChunkMs = done.buildMs;
            }
        }

        for (let cy = cY0; cy <= cY1; cy++) {
            if ((cy + 1) * CHUNK_H <= OCEAN_HORIZON_WORLD_Y) continue;
            for (let cx = cX0; cx <= cX1; cx++) {
                visible++;
                const id = chunkId(cx, cy);
                const hit = state.caps.get(id);
                if (hit) {
                    state.caps.delete(id);
                    state.caps.set(id, hit);
                } else if (!state.capWork && performance.now() - started < CAP_BUILD_BUDGET_MS) {
                    const builder = createCapChunkBuilder(base, cx, cy, state.capsDrift, null, seaField);
                    const done = stepCapChunkBuilder(builder, started, CAP_BUILD_BUDGET_MS);
                    if (done) {
                        state.caps.set(id, done);
                        newCapChunks.push([cx, cy]);
                        state.stats.capBuilds++;
                        state.stats.capColdBuilds++;
                        state.stats.capChunkMs = done.buildMs;
                        if (done.buildMs > state.stats.capMaxChunkMs) state.stats.capMaxChunkMs = done.buildMs;
                    } else {
                        state.capWork = builder;
                        state.stats.capResumes++;
                        capsPending++;
                    }
                } else {
                    capsPending++;
                }
                if (state.nextCaps && !state.nextCaps.has(id)) {
                    const current = state.caps.get(id) || null;
                    if (current?.driftFree) {
                        state.nextCaps.set(id, current);
                    } else if (!state.nextCapWork && performance.now() - started < CAP_BUILD_BUDGET_MS) {
                        const builder = createCapChunkBuilder(base, cx, cy, state.nextDrift, current, seaField);
                        const done = stepCapChunkBuilder(builder, started, CAP_BUILD_BUDGET_MS);
                        if (done) {
                            state.nextCaps.set(id, done);
                            state.stats.capBuilds++;
                            state.stats.capDriftBuilds++;
                            state.stats.capChunkMs = done.buildMs;
                            if (done.buildMs > state.stats.capMaxChunkMs) state.stats.capMaxChunkMs = done.buildMs;
                        } else {
                            state.nextCapWork = builder;
                            state.stats.capResumes++;
                            nextPending++;
                        }
                    } else {
                        nextPending++;
                    }
                }
            }
        }
        if (state.nextCaps && !nextPending && !state.nextCapWork) {
            state.caps = state.nextCaps;
            state.capsDrift = state.nextDrift;
            state.nextCaps = null;
            state.nextCapWork = null;
            state.capWork = null;
            capsPending = 0;
            capsSwapped = true;
            state.stats.capSwaps++;
        }
        const cap = Math.max(CHUNK_CACHE_MIN, visible * 2);
        for (const id of state.caps.keys()) {
            if (state.caps.size <= cap) break;
            const evicted = state.caps.get(id);
            if (evicted && state.seaCanvasChunks.has(evicted)) {
                recycleChunkCanvases(state, evicted);
                state.seaCanvasChunks.delete(evicted);
            }
            state.caps.delete(id);
        }
        state.stats.caps = state.caps.size;
        state.stats.capsPending = capsPending || (renderer._coastMoodLayer?.work ? 1 : 0);
        state.stats.nextCapsPending = nextPending;
        state.stats.capMs = performance.now() - started;
    }

    // 3.3 (a) — the sea body under every mark, from the visible chunks; recycle
    // off-screen/replaced chunk canvases BEFORE acquiring new ones so warm pools
    // stay small (`poolCap <= SEA_CANVAS_POOL_MAX`) and overflow backing releases.
    const seaKey = canvasSeaKey(renderer);
    const seaCanvasKey = `${paletteKey}|${seaKey}`;
    resolveSeaColorLut(state, renderer, palette, seaCanvasKey);
    const shown = new Set();
    const visibleChunks = [];
    for (let cy = cY0; cy <= cY1; cy++) {
        for (let cx = cX0; cx <= cX1; cx++) {
            const chunk = state.caps.get(chunkId(cx, cy));
            if (!chunk) continue;
            shown.add(chunk);
            visibleChunks.push([chunk, cx, cy]);
        }
    }
    const poolCap = Math.min(SEA_CANVAS_POOL_MAX, Math.max(8, shown.size));
    for (const chunk of state.seaCanvasChunks) {
        if (shown.has(chunk)) continue;
        recycleChunkCanvases(state, chunk, poolCap);
        state.seaCanvasChunks.delete(chunk);
    }
    trimCanvasPool(state, poolCap);
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    for (let i = 0; i < visibleChunks.length; i++) {
        const [chunk, cx, cy] = visibleChunks[i];
        const canvas = chunkSeaCanvas(state, chunk, cx, cy, palette, seaCanvasKey, renderer, false);
        if (canvas) ctx.drawImage(canvas, cx * CHUNK_W, cy * CHUNK_H);
    }
    const weather = atmosphere?.weather || {};
    const sun = resolveSun(renderer, atmosphere, fx, rect);
    const gust = resolveGust(state, fx, rect, weather);
    const glint = canvasGlint(atmosphere);

    // Exact inputs consumed by the overlay: gate inactive clocks/features so
    // unused ticks (e.g. rain rings in clear air, sun xFrac by day) never
    // trigger rebuilds.
    const starlightOn = fx.starlight > 0 && glint?.kind === 3;
    const overlayTokens = [
        starlightOn ? glint.kind : 0,
        starlightOn ? `${glint.body?.xFrac ?? 0.5}:${glint.growScale ?? 1}:${view.x0},${view.y0},${view.x1}` : '',
        base.key, paletteKey, rect.x0, rect.y0, rect.w, rect.h, fx.clock > 0 ? 1 : 0,
        Math.floor(fx.t * fx.clock / 300) % 3,
        Math.floor(fx.t * 0.003 * fx.clock) % 2,
        fx.starlight,
        fx.clock > 0 ? fx.deepTick : 0,
        fx.clock > 0 ? fx.nearTick : 0,
        fx.rain > 0 && fx.clock > 0 ? fx.ringTick : 0,
        fx.clock > 0 && fx.swash ? posMod(fx.swashStep, SWASH_SET) : -1,
        fx.clock > 0 ? fx.rippleTick : 0,
        fx.clock > 0 && fx.stillPaws ? 1 : 0,
        fx.clock > 0 ? Math.round(fx.stillShare * 256) : 0,
        fx.clock > 0 && fx.swash && fx.surfGlow > 0 ? 1 : 0,
        fx.caustics ? (fx.clock > 0 ? Math.floor(fx.t * 0.004 * fx.clock) % 8 : 0) : -1,
        fx.caustics ? (renderer._shadeFieldState?.ready?.revision ?? 0) : 0,
        Math.round(fx.rain * 64),
        fx.swash ? 1 : 0,
        fx.grassGust ? 1 : 0,
        fx.horizonTop,
        0,
        sun?.key ?? '',
        gust?.key ?? '',
        seaKey,
        state.capsDrift,
        Math.round(fx.mirrorDrop * 16),
    ];

    // 3.4 — the sunlit course, under every mark. Depends only on caps, never on deep chunks.
    if (sun && seaKey) {
        const sunKey = `${base.key}|${seaCanvasKey}|${sun.key}|${rect.x0},${rect.y0},${rect.w},${rect.h}|${capsPending}|${state.capsDrift}`;
        if (state.sunKey !== sunKey) {
            const started = performance.now();
            rebuildSun(state, renderer, rect, sun, palette, seaCanvasKey);
            state.sunKey = sunKey;
            state.stats.sunMs = performance.now() - started;
            state.stats.sunBuilds++;
        }
        ctx.drawImage(state.sun.canvas, state.sun.x, state.sun.y);
    }

    const plan = planOverlayDirty(state, base, fx, rect, view, glint, sun, gust, overlayTokens, newDeepChunks, newCapChunks, capsSwapped);
    let maskChangedBounds = null;
    if (plan) {
        state.overlayTokens = overlayTokens;
        state.stats.overlayLastReasons = plan.reasons;
        if (plan.full || plan.dirtyRects.length) {
            const started = performance.now();
            const dirtyArea = rebuildOverlay(state, base, fx, palette, rect, renderer, { caps: state.caps, sun, gust, view, road: glint }, plan, drawOverlayStarlight);
            state.overlayValid = true;
            state.overlayKey = overlayTokens.join('|');
            state.stats.overlayMs = performance.now() - started;
            state.stats.overlayArea = rect.w * rect.h;
            state.stats.overlayDirtyArea = dirtyArea;
            state.stats.overlayBuilds++;
            if (plan.maskChangedBounds) {
                maskChangedBounds = plan.maskChangedBounds;
                state.maskEpoch++;
            }
        }
    }
    // BI-8 — this frame's glow, consumed by `drawCanvasWaterColumns`.
    if (!(fx.clock > 0 && fx.swash && fx.surfGlow > 0)) {
        state.glowLive = false;
        state.glowValid = false;
    }
    state.glowAlpha = fx.surfGlow;
    state.glowDraw = state.glowLive && fx.surfGlow > 0;
    ctx.drawImage(state.overlay.canvas, state.overlay.x, state.overlay.y);

    // 3.2 — the path. Depends only on its own parameters, its two palette stops,
    // `base.key`, `fx.horizonTop`, and `state.mask` over the path's own rect.
    const moonPostGrade = Boolean(glint && glint.kind === 3 && mood.night > 0 && atmosphere?.lightGrade);
    if (glint) {
        const loCol = palette.path[(glint.kind - 1) * 2];
        const hiCol = palette.path[(glint.kind - 1) * 2 + 1];
        const texelKey = glint.kind === 2 ? view.texelPx : 0;
        const pathInputKey = `${base.key}|${loCol},${hiCol}|${fx.horizonTop}|${fx.deepTick}|${glint.kind}|${Math.round(glint.strength * 64)}|${Math.round((glint.growScale ?? 1) * 64)}|${Math.round((glint.body?.xFrac ?? 0.5) * 4096)}|${Math.round(view.x0)},${Math.round(view.y0)},${Math.round(view.x1)},${Math.round(view.y1)}|${texelKey}`;
        let maskOverlap = false;
        if (state.pathKey === pathInputKey && state.pathMaskEpoch !== state.maskEpoch) {
            if (!state.pathOn || !state.path.canvas) {
                maskOverlap = true;
            } else if (maskChangedBounds) {
                maskOverlap = boundsIntersect(
                    maskChangedBounds,
                    state.path.x,
                    state.path.y,
                    state.path.x + state.path.canvas.width,
                    state.path.y + state.path.canvas.height,
                );
            } else {
                maskOverlap = true;
            }
        }
        if (pathInputKey !== state.pathKey || maskOverlap) {
            const started = performance.now();
            state.pathOn = rebuildPath(state, base, fx, palette, view, glint);
            state.pathKey = pathInputKey;
            state.pathMaskEpoch = state.maskEpoch;
            state.stats.pathMs = performance.now() - started;
            state.stats.pathBuilds++;
            state.stats.pathArea = state.pathOn && state.path.canvas ? state.path.canvas.width * state.path.canvas.height : 0;
        } else {
            state.pathMaskEpoch = state.maskEpoch;
            state.stats.pathSkips++;
        }
        if (state.pathOn && !moonPostGrade) ctx.drawImage(state.path.canvas, state.path.x, state.path.y);
    }
    state.pathLive = Boolean(glint && state.pathOn);
    state.pathPostGrade = Boolean(moonPostGrade && state.pathOn);

    // 2.9 — the lamp columns land last, over the water state and the path,
    // clipped by the 2.2 footprint march (the field the resident pass binds).
    const lights = columnLights(renderer, atmosphere);
    const eligibleLights = lights.length ? lights.filter(l => columnLightEligible(base, rect, l)) : lights;
    state.stats.columns = lights.length;
    state.stats.activeColumns = eligibleLights.length;
    if (eligibleLights.length) {
        const grade = atmosphere?.lightGrade || null;
        const field = fx.march > 0 ? footprintFieldFor(renderer, GPU_LANDMARK_IDS) : null;
        const lightKey = eligibleLights.map(l => `${l.x.toFixed(1)},${l.y.toFixed(1)},${Math.round(l.height)},${Math.round(l.reach)},${Math.round(l.rgb[0] * 256)},${Math.round(l.rgb[1] * 256)},${Math.round(l.rgb[2] * 256)}`).join(';');
        const columnKey = `${base.key}|${paletteKey}|${rect.x0},${rect.y0},${rect.w},${rect.h}|${fx.columnTick}|${fx.march}:${field?.revision ?? 0}|${lightKey}`;
        if (columnKey !== state.columnKey) {
            const started = performance.now();
            state.columnsOn = rebuildColumns(state, base, fx, palette, rect, eligibleLights, grade, postFx, field);
            state.columnKey = columnKey;
            state.stats.columnMs = performance.now() - started;
            state.stats.columnBuilds++;
        }
        // Laid after the grade by `drawCanvasWaterColumns`.
        state.columnsLive = state.columnsOn === true;
    } else {
        state.columnKey = '';
        state.columnForceFull = true;
        state.columnPixels.length = 0;
        state.columns.contentBounds = null;
        state.columnsLive = false;
    }
    ctx.restore();
}
