import { MAP_SIZE, TILE_HEIGHT } from '../../config/constants.js';
import { clamp01 } from '../../domain/utils/ColorMath.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import * as CanvasGrade from './CanvasGrade.js';
import {
    colourTo01, hexTo01, waterSunBandFor, waterSurfaceRgb, waterMoodFor, fresnelKey, SEA_FRESNEL_NEAR,
    seaFresnelCourseAt, OCEAN_REBAKE_MIN_MS, clearCoastLayers,
} from './CoastMood.js';
import { SEA_FRESNEL_Y, SEA_FRESNEL_REACH } from './GradeEvaluator.js';
import {
    HALF_W, HALF_H, hash2, OPEN_SEA_STOPS, SEA_TROUGH, FOAM_CREST, OPEN_SEA_BAND_WEIGHTS, OPEN_SEA_BAND_DEPTH,
    OPEN_SEA_BAND_TAIL, OPEN_SEA_HAZE_WEIGHTS, SEA_SEAM_PERIOD, seaSeamOctave, SEA_SEAM_OCTAVES,
    OPEN_SEA_BAND_MARK_LIFT, bayer, openSeaStopAt, openSeaDepthAt, OCEAN_HORIZON_WORLD_Y, OPEN_SEA_LIGHT_REACH,
    SEA_SEAM_ROWS, putRgb, visibleWorldRect, OPEN_SEA_DEEPEST,
} from './SeaContract.js';
import { cloudCourseDrift } from './Wind.js';
import { sunRoadFor, moonRoadFor } from './gpu/GpuFrameState.js';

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

// Canvas: the band's course seams wander by up to this many whole world rows
// (the resident `seaContourRows` amplitude) on a contour periodic over the
// strip (SEA_SEAM_PERIOD), deepening from level at the haze over 96 rows.
const CANVAS_BAND_CONTOUR_ROWS = 14;
const CANVAS_BAND_CONTOUR_RAMP = 96;

/** Haze course depth (world px) at the horizon: 16, 20 or 24 with fog. */
export function openSeaHazeRows(fog) {
    return 16 + Math.round(clamp01(fog) * 2) * 4;
}

function css255(rgb01) {
    return rgb01.map(channel => Math.round(Math.max(0, Math.min(1, channel)) * 255));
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
    clearCoastLayers(renderer);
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
