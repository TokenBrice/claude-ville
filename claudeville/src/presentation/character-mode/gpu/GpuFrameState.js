// The resident world's per-frame state, resolved once from the frame feed,
// the camera and the ladder level: pure (no GL, no DOM), so every world
// backend uploads the same values (docs/material-channel-contract.md,
// "Frame state"). A resolver that runs every frame fills a caller-owned
// scratch (`out` / `state`) instead of allocating; the scratch factories
// below build one per backend.
import { sceneOptions } from './GpuSceneOptions.js';
import { clampBetween as clamp, finite } from '../../../domain/utils/ColorMath.js';
import {
    aerialHazeStart,
    aerialPerspectiveStrength,
    binGpuLights,
    buildCloudShadowTile,
    cumulusCount,
    clampGpuLights,
    getAttentionLightFocus,
    clearDayHazeWeight,
    clearNightHazeWeight,
    CLOUD_FIELD_PERIOD,
    cloudPlaneScale,
    SEA_LIFT_SLEW,
    SEA_SKY_WEIGHT,
    SEA_STATE,
    seaSunLiftStops,
    LONE_CLOUD_THRESHOLDS,
    CLOUD_TILE_SIZE,
    cloudCoveredShare,
    createLightBinScratch,
    effectBudgetMode,
    hasActiveBloomEmitters,
    DAYTIME_WORK_BLOOM_CORE,
    DAYTIME_WORK_BLOOM_STRENGTH,
    gpuLightColorForShader,
    isAttentionLight,
    LIGHT_BREATH_SCALE,
    LIGHT_BREATH_SHIFT,
    LIGHT_RECORD_FLAGS,
    LIGHT_RECORD_ROWS,
    LIGHT_TILE_PX,
    LIGHT_TILE_STRIDE,
    WATER_COLUMN_REACH,
    LIGHT_ROLE_CODES,
    lightLaysColumn,
    localLightPhaseForLighting,
    MAX_LIGHT_RECORDS,
    sortedCloudField,
} from './GpuWorldPolicy.js';
import { gradeKeyMinute, NEUTRAL_GRADE } from '../GradeEvaluator.js';
import { ART_RAMPS } from '../../../config/artPalette.js';
import { POST_FX_LEVELS } from '../postfx/PostFxLadder.js';
import { localDateKey, sourceEnergyFor } from '../AtmosphereState.js';
import { lookStrength } from '../LookStrengths.js';
import { GROUND_BUCKET_MINUTES, groundOptionsFor, groundStateAt, liquidPrecipitation, snowBucketOf } from '../GroundState.js';
import { LANTERN_ID_PREFIX } from '../CarriedLantern.js';
import { baseWindX, cloudCourseDrift, gustinessFor, WIND_SPEED_BY_TYPE, windAt } from '../Wind.js';

// Shared crest density: a leaf export, also used by the WGSL beacon twin.
export const DEEP_DASH_DENSITY = 0.5;
// Local lights (and the occluder companions) come up past this phase.
const LOCAL_LIGHT_VISIBILITY_FLOOR = 0.04;
// 2.2 — the footprint march step count per ladder mode (the Canvas column
// march in CanvasWaterState reads it too).
export const FOOTPRINT_MARCH_STEPS = Object.freeze({ on: 8, 'four-steps': 4, off: 0 });
// 3.2 — the pale day path (kind 2) grows NOON_GLINT_GROW_GAIN x faster down
// the frame than the gold and silver paths.
export const NOON_GLINT_GROW_GAIN = 2.5;
// 3.5 — the authored ramp table: 11 material classes x 3 courses.
export { PALETTE_LUT_WIDTH, PALETTE_LUT_HEIGHT, agentPaletteLut } from '../AgentLayerRecords.js';
// 3.4 — the open sea's C-W3 gust field (R8, SEA_GUST_SIZE^2 over the view),
// refreshed on SEA_GUST_STEP_MS steps of the motion clock (an 8 Hz band).
const SEA_GUST_SIZE = 128;
const SEA_GUST_STEP_MS = 125;

const LIGHT_ROLE_POINT = LIGHT_ROLE_CODES.point;
const LIGHT_ROLE_ATTENTION = LIGHT_ROLE_CODES.attention;
const DEFAULT_LIGHT_COLOR = Object.freeze([1, 0.78, 0.42]);
const NO_LIGHTS = Object.freeze([]);

// 3.2 — the C1 `seaPath` ramp as (hi, lo) pairs per glint kind, 0..1:
// 1 gold (sunrise / golden hour), 2 pale (day), 3 silver (moon).
function seaPathPair(lo, hi) {
    return [hi, lo].flatMap(hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255));
}
const SEA_PATH_STOPS = Object.freeze({
    1: Object.freeze(seaPathPair(ART_RAMPS.seaPath[0], ART_RAMPS.seaPath[1])),
    2: Object.freeze(seaPathPair(ART_RAMPS.seaPath[2], ART_RAMPS.seaPath[3])),
    3: Object.freeze(seaPathPair(ART_RAMPS.seaPath[4], ART_RAMPS.seaPath[5])),
});

// `#rrggbb` → [r, g, b] in 0..1, or `fallback` for anything else.
function hexRgb01(hex, fallback) {
    const text = String(hex || '');
    if (!/^#[0-9a-f]{6}$/i.test(text)) return fallback;
    return [1, 3, 5].map(index => parseInt(text.slice(index, index + 2), 16) / 255);
}

// The baked tile plus the combined field's sorted values (3.4: two octaves
// of the tile, CLOUD_SECOND_OCTAVE), so a cover fraction maps to an exact
// noise threshold (the covered share of the ground equals the cover).
let _cloudTile = null;
export function cloudTile() {
    if (_cloudTile) return _cloudTile;
    const data = buildCloudShadowTile(CLOUD_TILE_SIZE);
    _cloudTile = { data, sorted: sortedCloudField(data, CLOUD_TILE_SIZE) };
    return _cloudTile;
}

export function cloudThreshold(coveredShare) {
    const { sorted } = cloudTile();
    const index = Math.round(clamp(1 - coveredShare, 0, 1) * (sorted.length - 1));
    return sorted[index];
}

const NO_FRONTIER_ROW = Object.freeze([0, 0, 0, 0]);

export function resolveFrontierFrame(featureMask = 0, { planarRect, waterH = 0, basinHandle = 0, fieldRevision = 0 } = {}) {
    return {
        planarRect: featureMask & 1 && planarRect ? planarRect : NO_FRONTIER_ROW,
        basinParams: featureMask ? [waterH, 2, 8, 2] : NO_FRONTIER_ROW,
        depthRange: featureMask ? [-2048, 6144, 1 / 8192, 8] : NO_FRONTIER_ROW,
        frontier: featureMask ? [featureMask, basinHandle, fieldRevision, 0] : NO_FRONTIER_ROW,
    };
}

const EMPTY_WEATHER = Object.freeze({});

export function createWorldFrame() {
    return { sun: [0, 0, 0, 0], weather: [0, 0, 0, 0] };
}

// All vectors belong to the renderer. The caller applies the light-count
// gate after admission, when the frame's actual light count is known.
export function resolveWorldFrame(feed, level, out, batches = null, hdr = false) {
    const grade = out.grade = resolveFrameGrade(feed);
    const lighting = feed.lighting;
    const sun = lighting?.sunDirIso;
    out.sun[0] = finite(sun?.x, -0.7071);
    out.sun[1] = finite(sun?.y, -0.7071);
    out.sun[2] = clamp(finite(lighting?.sunWarmth), 0, 1);
    out.sun[3] = clamp(finite(grade.sunBand, 1), 0, 1);
    out.moonFill = clamp(finite(lighting?.moonFill, 0), 0, 1);
    out.wetness = clamp(finite(feed.wetness, 0), 0, 1);
    const cover = clamp(finite(feed.atmosphere?.weather?.cloudCover, 0), 0, 1);
    out.overcast = clamp((cover - 0.7) / 0.2, 0, 1);
    resolveWeatherUniform(feed, level, out.weather);

    const energy = out.energy = sourceEnergyFor(lighting);
    const work = out.daytimeWorkBloom = energy.bucket === 'daylight' && hasActiveBloomEmitters(batches);
    out.coreEnergy = work ? DAYTIME_WORK_BLOOM_CORE : clamp(finite(energy.core, 1), 0, 2);
    const bloom = work ? DAYTIME_WORK_BLOOM_STRENGTH : clamp(finite(energy.bloom, 1), 0, 2);
    const mode = effectBudgetMode('bloom', level);
    const strength = mode === 'off' ? 0 : mode === 'reduced' ? 0.42 : 0.72;
    out.bloomStrength = strength * bloom * (hdr ? 0.5 : 1);
    return out;
}

/** The frame's light grade (C2), or the neutral grade. */
export function resolveFrameGrade(feed = {}) {
    return feed.atmosphere?.lightGrade || feed.lightGrade || NEUTRAL_GRADE;
}

/** Shared scene and open-sea uniforms. Older fixture grades disable the extra courses. */
export function resolveDiurnalFrame(feed, grade = resolveFrameGrade(feed)) {
    const minute = feed.atmosphere?.clock?.minuteOfDay;
    const sunrise = gradeKeyMinute('sunrise', feed.atmosphere?.solar || undefined);
    // The first blue exposure step is >= 0.06048 even at full night.
    // The next step peaks at 0.054432 even in daylight.
    const crestFlash = !feed.reducedMotion && finite(feed.motionScale, 1) > 0 && feed.atmosphere?.motion?.particleEnabled !== false
        && feed.flash?.[2] >= 0.057 ? 1 : 0;
    return {
        dawnShare: Number.isFinite(minute) ? clamp(1 - Math.abs(minute - sunrise) / 60, 0, 1) : 0,
        crestFlash,
        snowLit: snowBucketOf(feed.snowCover) > 0 ? 1 : 0,
        // The horizon itself (window glints, dawn mist). The sea mirrors `openSeaSky`.
        skyFar: [...hexRgb01(grade.skyHorizon, [0, 0, 0]), grade.seaFresnelGate ?? 0],
        skyNear: [...hexRgb01(grade.skyTop, [0, 0, 0]), grade.windowGlint ?? 0],
        faceKey: grade.faceKey ?? [0, 0, 0, 0],
        faceExtra: [grade.faceShade ?? 0, grade.faceMix ?? 0, grade.rimStrength ?? 0, grade.afterglow ?? 0],
    };
}

/**
 * `u_weather`: (rain, fog, storm, intensity), rain the liquid share (EN-4:
 * winter precipitation falls as snow, so 0), sheared by the ladder's
 * `weather-amplitude` (REDUCED x0.72 rain and intensity, MINIMAL no rain,
 * storm or intensity). Supply a vector to reuse it across frames.
 */
export function resolveWeatherUniform(feed = {}, level = POST_FX_LEVELS.FULL, uniform = [0, 0, 0, 0]) {
    const weather = feed.weather || feed.atmosphere?.weather || EMPTY_WEATHER;
    const type = String(weather.type || 'clear');
    const rainy = type === 'rain' || type === 'storm' || type === 'overcast';
    uniform[0] = rainy ? liquidPrecipitation(feed.atmosphere, weather) : 0;
    uniform[1] = clamp(finite(weather.fog, type === 'storm' ? 0.35 : 0), 0, 1);
    uniform[2] = type === 'storm' ? 1 : 0;
    uniform[3] = clamp(finite(weather.intensity), 0, 1);
    const mode = effectBudgetMode('weather-amplitude', level);
    if (mode === 'reduced') {
        uniform[0] *= 0.72;
        uniform[3] *= 0.72;
    } else if (mode === 'off') {
        uniform[0] = 0;
        uniform[2] = 0;
        uniform[3] = 0;
    }
    return uniform;
}

/**
 * 2.2 — the occluder companions (2.3's surface code, fog elevation) upload
 * whenever the local-light phase is up, at every ladder level (MINIMAL still
 * ships its lights), or while fog reads their height; never on a clear day.
 */
export function resolveOccluderChannel(feed = {}) {
    return localLightPhaseForLighting(feed.lighting) > LOCAL_LIGHT_VISIBILITY_FLOOR
        || resolveWeatherUniform(feed)[1] !== 0
        // MS-1 — the low mist reads the surface-coded height too (dawn mist).
        || (finite(feed.mistDensity, 0) > 0 && lookStrength('ms1') > 0)
        // SD-2 — the sun's shade reads each texel's face by day (`feed.sunShade`).
        || Boolean(feed.sunShade) || resolveFrameGrade(feed).faceMix > 0;
}

// MS-1 (look `ms1`) — low mist with a top. Its top over a ground point is
// density × look × mix(inland, 1, near) × (topBase + topSwell × swell) world
// px, `near` the coast field's nearness to water (1 on water and the
// waterline, 0 two tiles inland) and `swell` two stretched reads of the cloud
// tile (scales in world px, the drift's wrap period their common multiple).
// A fragment takes up to three solid courses of `coursePx` by how far its own
// height above ground lies below the top (a top under `thin` of a course lays
// none), mixed `courseMix` toward the C2 fog colour; the luma rise never
// passes `riseShare` of the way to the fog colour
// plus `riseFloor` (today's top bank course under the old veil's cap). A body
// takes at most course 1. The density (fog weather or the daily dawn mist)
// comes from WeatherRenderer.mistDensity.
export const MIST = Object.freeze({
    // C-03 — periods of 3584 x 320 and 1536 x 192 world px (the two layers
    // repeat together every 10752 x 960) stretch the wisps about 11:1 and 8:1
    // along the wind, on land and sea alike, and keep a 5120x1440 view (4880
    // px wide) clear of a visible horizontal repeat.
    scaleA: Object.freeze([3584, 320]),
    scaleB: Object.freeze([1536, 192]),
    offsetB: Object.freeze([0.31, 0.17]),
    wrap: Object.freeze([10752, 960]),
    topBase: 14,
    topSwell: 34,
    inland: 0.3,
    // Real fog weather lifts the inland share to 0.75 while dawn radiation mist
    // keeps `inland` (0.3) (relaxed 2026-11-23, operator decision).
    fogInland: 0.75,
    coursePx: 12,
    // The share of a course a thin top must reach before the first course lies.
    thin: 0.25,
    seamMin: 0.04,
    courseMix: Object.freeze([0.14, 0.26, 0.38]),
    riseShare: 0.31,
    riseFloor: 0.06,
});

/**
 * MS-1 — the frame's mist uniform: [density, drift x, drift y, look]. The
 * density is the feed's stepped `mistDensity` (weather and clock only); the
 * drift is the one wind's cloud-course drift (Wind.js), wrapped to MIST.wrap
 * and stepped to whole 2-px mist cells, held under reduced motion; the look
 * is `ms1`. All zero at look 0 or MINIMAL (`low-mist` off): the shaders then
 * run today's veil and the frame keeps its fog-bank records.
 */
export function resolveMist(feed = {}, level = POST_FX_LEVELS.FULL, out = new Float32Array(4)) {
    out.fill(0);
    const look = effectBudgetMode('low-mist', level) === 'on' ? clamp(lookStrength('ms1'), 0, 1) : 0;
    if (!(look > 0)) return out;
    out[3] = look;
    out[0] = clamp(finite(feed.mistDensity, 0), 0, 1);
    if (out[0] > 0) {
        const moving = !feed.reducedMotion && finite(feed.motionScale, 1) > 0;
        const drift = cloudCourseDrift(moving ? finite(feed.timeMs, 0) : null, feed.atmosphere?.weather);
        const step = (value, period) => Math.round((((-value % period) + period) % period) / 2) * 2 % period;
        out[1] = step(drift.x, MIST.wrap[0]);
        out[2] = step(drift.y, MIST.wrap[1]);
    }
    return out;
}

/**
 * MS-2 — the mist's burn-off shares `u_mistBurn` (land, sea): the feed's
 * `mistBurn` (WeatherRenderer.mistBurnFor) while the mist runs, else (1, 1),
 * which leaves MS-1's top as it is.
 */
export function resolveMistBurn(feed = {}, mist = null, out = Float32Array.from([1, 1])) {
    const on = mist && mist[3] > 0;
    const weather = feed.atmosphere?.weather;
    const rawFog = clamp(finite(weather?.fog, 0), 0, 1);
    const fogLift = weather?.type === 'fog' ? 1 : clamp((rawFog - 0.25) / 0.35, 0, 1);
    const inlandScale = 1 + ((MIST.fogInland / MIST.inland) - 1) * fogLift;
    out[0] = on ? clamp(finite(feed.mistBurn?.[0], 1), 0, 1) * inlandScale : 1;
    out[1] = on ? clamp(finite(feed.mistBurn?.[1], 1), 0, 1) : 1;
    return out;
}

// The cloud tile's red channel at (u, v) in [0, 1), bilinear with repeat on
// texel centres: the shaders' linear sampler (the CPU twin for the mist top).
function cloudTileAt(u, v) {
    const { data } = cloudTile();
    const size = CLOUD_TILE_SIZE;
    const x = u * size - 0.5;
    const y = v * size - 0.5;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const at = (ix, iy) => data[((((iy % size) + size) % size) * size + (((ix % size) + size) % size)) * 4] / 255;
    const top = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * fx;
    const bottom = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * fx;
    return top + (bottom - top) * fy;
}

/**
 * MS-1 / MS-2 — the CPU twin of MIST_GLSL `mistTopAt`: the mist's top (world
 * px above the ground) over `ground` with nearness `near` (1 water, 0 two
 * tiles inland), the frame's `mist` uniform and `burn` (land, sea). The
 * halo gate (MistHalos) reads it; within a float's rounding of the shaders.
 */
export function mistTopAt(ground, near, mist, burn = [1, 1]) {
    if (!mist || !(mist[0] > 0) || !(mist[3] > 0)) return 0;
    const fract = value => value - Math.floor(value);
    const px = Math.floor(ground.x * 0.5) * 2 + mist[1];
    const py = Math.floor(ground.y * 0.5) * 2 + mist[2];
    const n1 = cloudTileAt(fract(px / MIST.scaleA[0]), fract(py / MIST.scaleA[1]));
    const n2 = cloudTileAt(fract(px / MIST.scaleB[0] + MIST.offsetB[0]), fract(py / MIST.scaleB[1] + MIST.offsetB[1]));
    const swell = clamp((0.55 * n1 + 0.45 * n2 - 0.30) / 0.30, 0, 1);
    const n = clamp(near, 0, 1);
    const share = MIST.inland * burn[0] + (burn[1] - MIST.inland * burn[0]) * n;
    return mist[0] * mist[3] * share * (MIST.topBase + MIST.topSwell * swell);
}

/**
 * 4.6 (PT-5) — the world layer's camera: Camera.renderOffsetGpuX/Y (the
 * unrounded offset on a flight frame at k >= 2, else the rounded one), in
 * world px, and the backing scale (backing px = (world + xy) x scale).
 * `xy` stays in doubles: CPU consumers (2.4's light tiles) bin on it.
 */
export function resolveCamera(camera, scale = 1, out = { xy: [0, 0], scale: 0 }) {
    const dpr = Math.max(0.25, finite(camera?._dpr?.(), 1));
    const zoom = Math.max(0.01, finite(camera?.zoom, 1));
    const roundedX = Math.round(finite(camera?.x) * zoom * dpr) / dpr;
    const roundedY = Math.round(finite(camera?.y) * zoom * dpr) / dpr;
    out.xy[0] = finite(camera?.renderOffsetGpuX, finite(camera?.renderOffsetX, roundedX)) / zoom;
    out.xy[1] = finite(camera?.renderOffsetGpuY, finite(camera?.renderOffsetY, roundedY)) / zoom;
    out.scale = zoom * dpr * scale;
    return out;
}

// The padded FX origin is translated in backing pixels. Projection adds
// camera.xy in world units before multiplying by the effective scale.
export function resolveFxCamera(camera, view, out) {
    const resolved = resolveCamera(camera, view?.scale ?? 1, out);
    if (view) {
        const nativeScale = resolved.scale * view.divisor;
        resolved.xy[0] += view.padX / nativeScale;
        resolved.xy[1] += view.padY / nativeScale;
    }
    return resolved;
}

/**
 * 4.6 (PT-2) — a flight frame samples fat pixels: exactly when the backing
 * scale k = zoom × dpr or the camera offset (in backing px) is fractional.
 * A boolean `override` forces the gate (the byte-identity A/B).
 */
export function resolveFatPixels(camera, override = null, view = null) {
    if (typeof override === 'boolean') return override;
    const dpr = Math.max(0.25, finite(camera?._dpr?.(), 1));
    const zoom = Math.max(0.01, finite(camera?.zoom, 1));
    const fractional = (value) => Math.abs(value - Math.round(value)) > 1e-4;
    const offsetX = finite(camera?.renderOffsetGpuX, finite(camera?.renderOffsetX, 0)) * dpr;
    const offsetY = finite(camera?.renderOffsetGpuY, finite(camera?.renderOffsetY, 0)) * dpr;
    const z = view?.divisor ?? 1;
    return fractional(zoom * dpr / z) || fractional((offsetX + (view?.padX ?? 0)) / z)
        || fractional((offsetY + (view?.padY ?? 0)) / z);
}

export function createWaterFx() {
    return { fx: new Float32Array(4), glint: new Float32Array(4), stops: new Float32Array(6), starlight: 0, swellDrift: 0, surfGlow: 0 };
}

/**
 * BI-1 — the share of still water's crests (the near-shore dashes and the
 * deep crests on lagoon water) the knot wind lays: none in fog (glassy), all
 * of today's from a partly cloudy breeze up. Weather only (V3).
 */
const STILL_WATER_WIND = Object.freeze([WIND_SPEED_BY_TYPE.fog, WIND_SPEED_BY_TYPE['partly-cloudy']]);
export function stillWaterWindShare(weather) {
    const [glassy, breeze] = STILL_WATER_WIND;
    return clamp((Math.abs(baseWindX(weather)) - glassy) / (breeze - glassy), 0, 1);
}

/**
 * BI-8 (D6) — the summer surf glow, a rare clock-and-weather phenomenon: on
 * a calm, moonless July-to-September night of a bloom (a seeded share of
 * nights, keyed by the evening's local date so it never flips at midnight),
 * the sea's breaking crest front glows. Strength in [0, 1]: the grade's
 * night, the moon's light on the water (`moonFill`, none from 0.30), the
 * knot wind (none from 0.45, a light breeze) and look `bi8`. Never in rain;
 * never reads agent state (V3). 0 when the swash it rides is off (reduced
 * motion, MINIMAL).
 */
export const SURF_GLOW_MONTHS = Object.freeze([6, 7, 8]);
const SURF_GLOW_BLOOM_SHARE = 0.15;
const SURF_GLOW_MOON = Object.freeze([0.1, 0.3]);
const SURF_GLOW_CALM_WIND = Object.freeze([0.35, 0.45]);
const bloomMemo = { minute: NaN, bloom: false };
export function surfGlowBloomNight(date) {
    const minute = Math.floor(date.getTime() / 60000);
    if (minute === bloomMemo.minute) return bloomMemo.bloom;
    const evening = new Date(date.getTime() - 12 * 3600 * 1000);
    let bloom = false;
    if (SURF_GLOW_MONTHS.includes(evening.getMonth())) {
        let h = 2166136261;
        for (const ch of `${localDateKey(evening)}|surf-glow`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
        h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
        h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
        bloom = ((h ^ (h >>> 16)) >>> 8) / 16777216 < SURF_GLOW_BLOOM_SHARE;
    }
    bloomMemo.minute = minute;
    bloomMemo.bloom = bloom;
    return bloom;
}
export function resolveSurfGlow(atmosphere, weather, grade, moonFill, swashOn) {
    const night = clamp(finite(grade?.night, 0), 0, 1);
    if (!swashOn || !(night > 0) || weather?.type === 'rain' || weather?.type === 'storm') return 0;
    const strength = lookStrength('bi8');
    const date = atmosphere?.effectiveDate || atmosphere?.clock?.date;
    if (!(strength > 0) || !(date instanceof Date) || !surfGlowBloomNight(date)) return 0;
    const dark = clamp((SURF_GLOW_MOON[1] - finite(moonFill, 0)) / (SURF_GLOW_MOON[1] - SURF_GLOW_MOON[0]), 0, 1);
    const calm = clamp((SURF_GLOW_CALM_WIND[1] - Math.abs(baseWindX(weather))) / (SURF_GLOW_CALM_WIND[1] - SURF_GLOW_CALM_WIND[0]), 0, 1);
    return strength * night * dark * calm;
}

/**
 * E2-03 — rolling swell sets: the sea's swell sets (with their crest strokes
 * and the caps gathered on them) creep one world row up the screen every
 * SWELL_DRIFT_STEP_MS of the motion clock, the phase every copy of
 * `swellPhase` adds as drift / SWELL_SET_PERIOD. A pure function of the
 * motion clock, so reduced motion (a frozen clock) holds the sea still and a
 * re-rendered frame lands on the same rows; it wraps after
 * SWELL_DRIFT_WRAP_ROWS rows (200 set periods, about 4.2 hours of motion
 * clock) to keep the shaders' float phase exact.
 */
// Relaxed 2026-11-23 (operator decision): ~2 px/s shoreward roll (~2 Hz).
export const SWELL_DRIFT_STEP_MS = 500;
export const SWELL_DRIFT_WRAP_ROWS = 30000;
export function swellDriftRows(motionTimeMs) {
    const t = Number(motionTimeMs);
    if (!(t > 0)) return 0;
    return Math.floor(t / SWELL_DRIFT_STEP_MS) % SWELL_DRIFT_WRAP_ROWS;
}

// LA-1 — the sun's road follows the sun's own visibility (`sky.sun.alpha`)
// instead of popping on and off at the 0.02 visibility edge: below
// SUN_ROAD_NARROW_ALPHA (the last hour before sunset, the first half hour
// after sunrise) a low sun keeps the gold road, never the pale noon sparkle,
// and the road narrows toward the body; below SUN_ROAD_FADE_ALPHA (its last
// minutes) the road fades out with it. A body with no alpha reads as fully
// up. Shared by `resolveWaterFx` (WebGL2, WebGPU) and CoastBake `canvasGlint`.
// LA-1b (look `la1b`) — fog veils the road: from SUN_ROAD_FOG_START the
// weather's fog thins its dashes, and a fog bank (SUN_ROAD_FOG_FULL and up,
// the fog type's 0.78) hides it at the look's full strength. Before, the road
// showed through fog, whose cover (0.61) sits under the 0.7 cloud gate.
const SUN_ROAD_FADE_ALPHA = 0.15;
export const SUN_ROAD_NARROW_ALPHA = 0.5;
export const SUN_ROAD_FOG_START = 0.05;
export const SUN_ROAD_FOG_FULL = 0.6;
function smooth01(t) {
    const x = clamp(t, 0, 1);
    return x * x * (3 - 2 * x);
}
/**
 * SEA-1 — the sunlit water's lift in stops (GpuWorldPolicy
 * seaSunLiftStops; fractional on the real sun's elevation, the shaders
 * dither the fraction in) at a `sea1` strength under the C2 sun band, veiled by fog
 * on the sun road's own rule (a fog bank hides the sun, so nothing lifts).
 * Both GPU backends (`u_seaLift`) and Canvas (CanvasWaterState) read it.
 */
/**
 * r6 — move the frame's shown lift (`state.lift`) toward `target` by at most
 * SEA_LIFT_SLEW a 6 Hz water tick. `tick` null (a held clock: reduced
 * motion, a frozen frame), the first frame (no tick yet) and a gap of more
 * than SEA_LIFT_SNAP_TICKS (a hidden tab, a resumed clock) land on the
 * target at once, so pinned captures stay deterministic. Returns the lift.
 */
const SEA_LIFT_SNAP_TICKS = 12;
export function slewSeaLift(state, target, tick) {
    const last = state.liftTick;
    state.liftTick = tick;
    if (tick == null || last == null || tick < last || tick - last > SEA_LIFT_SNAP_TICKS) return target;
    const step = SEA_LIFT_SLEW * (tick - last);
    const shown = finite(state.lift, target);
    return shown + Math.max(-step, Math.min(step, target - shown));
}

export function seaSunLift(strength, grade, weather, elevationDeg) {
    const veil = smooth01((finite(weather?.fog, 0) - SUN_ROAD_FOG_START) / (SUN_ROAD_FOG_FULL - SUN_ROAD_FOG_START));
    // r2 — on the real sun's elevation (fractional, in sixteenths): a stop
    // per SEA_LIFT_ELEVATIONS entry, the fog veil scaling the whole lift.
    const lift = seaSunLiftStops(strength, finite(grade?.sunBand, 0), elevationDeg);
    return Number.isFinite(Number(elevationDeg)) ? Math.round(lift * (1 - veil) * 16) / 16
        : seaSunLiftStops(strength, finite(grade?.sunBand, 0) * (1 - veil));
}

/**
 * SEA-3 — the sea state at a `sea3` strength from the knot wind (Wind.js
 * baseWindX; date, clock and seed only): 0 calm, 1 breeze (today's sea),
 * 2 fresh, 3 storm (the weather's own storm, today's storm sea). `prev`
 * holds a state across its threshold by SEA_STATE.hysteresis.
 */
export function seaStateFor(weather, strength, prev = -1) {
    if (weather?.type === 'storm') return 3;
    const speed = Math.abs(baseWindX(weather));
    const calm = SEA_STATE.calm * strength;
    const fresh = SEA_STATE.fresh + (1 - strength) * 0.4;
    const h = SEA_STATE.hysteresis;
    if (prev === 0 && speed < calm + h) return 0;
    if (prev === 2 && speed >= fresh - h) return 2;
    return speed < calm ? 0 : speed >= fresh ? 2 : 1;
}

export function createSeaState() {
    return { uniform: Float32Array.from([0, -1, 0, 0]), state: -1, tick: null, shift: 0 };
}

/**
 * SEA-2 / SEA-3 — `u_seaState`: (the sky's share on lit open water, the sea
 * state −1 off / 0 calm / 1 breeze / 2 fresh / 3 storm, the whitecap
 * streaks' downwind shift in whole world px, the streak density). Off
 * (0, −1, 0, 0) at MINIMAL (`sea-weather`) or with both looks at 0. The
 * state follows the knot wind and changes only on a new 6 Hz water tick;
 * the shift slides one px downwind per two ticks, held under reduced motion
 * (a static frame). `night` is the water mood's night (CoastBake
 * waterMoodFor): the sky's share fades with it, so night is unchanged.
 */
export function resolveSeaState(feed = {}, level = POST_FX_LEVELS.FULL, night = 0, out = createSeaState()) {
    const on = effectBudgetMode('sea-weather', level) === 'on';
    const sky = on ? clamp(lookStrength('sea2'), 0, 1) : 0;
    const sea = on ? clamp(lookStrength('sea3'), 0, 1) : 0;
    const u = out.uniform;
    u[0] = sky > 0 ? Math.round(sky * SEA_SKY_WEIGHT * (1 - clamp(finite(night, 0), 0, 1)) * 32) / 32 : 0;
    if (!(sea > 0)) {
        out.state = -1;
        out.tick = null;
        u[1] = -1;
        u[2] = 0;
        u[3] = 0;
        return out;
    }
    const weather = feed.atmosphere?.weather || feed.weather || {};
    const moving = !feed.reducedMotion && finite(feed.motionScale, 1) > 0;
    const tick = Math.floor(finite(feed.timeMs, 0) * 0.006);
    // r2 (D3) — the state follows the weather under reduced motion too (a
    // static frame per state; the motion clock is held there, so it is read
    // every frame); only the streak shift needs the clock.
    if (out.state < 0 || !moving || tick !== out.stateTick) {
        out.state = seaStateFor(weather, sea, out.state);
        out.stateTick = tick;
    }
    if (Number.isFinite(feed.seaStreakShift)) {
        const wrap = SEA_STATE.streakWrap;
        out.shift = ((Math.round(feed.seaStreakShift) % wrap) + wrap) % wrap;
        out.tick = tick;
    } else if (moving) {
        if (out.tick !== null && tick > out.tick) {
            const steps = Math.min(8, Math.floor(tick / 2) - Math.floor(out.tick / 2));
            const wrap = SEA_STATE.streakWrap;
            out.shift = (((out.shift + (baseWindX(weather) < 0 ? -steps : steps)) % wrap) + wrap) % wrap;
        }
        out.tick = tick;
    }
    u[1] = out.state;
    u[2] = out.shift;
    // The density, signed by the wind (the streaks' downwind lead).
    u[3] = out.state === 2 ? (baseWindX(weather) < 0 ? -1 : 1) * SEA_STATE.streakDensity * sea : 0;
    return out;
}

export function sunRoadFor(sun, rake, cloudCover, fog = 0, fogLook = lookStrength('la1b'), out = {}) {
    if (!sun?.visible || !(finite(cloudCover, 0) < 0.7)) return null;
    const alpha = clamp(finite(sun.alpha, 1), 0, 1);
    const r = clamp(finite(rake, 0), 0, 1);
    const fade = smooth01((alpha - 0.02) / (SUN_ROAD_FADE_ALPHA - 0.02));
    const high = smooth01((alpha - 0.02) / (SUN_ROAD_NARROW_ALPHA - 0.02));
    const kind = r >= 0.4 || high < 1 ? 1 : 2;
    const veil = clamp(finite(fogLook, 0), 0, 1)
        * smooth01((finite(fog, 0) - SUN_ROAD_FOG_START) / (SUN_ROAD_FOG_FULL - SUN_ROAD_FOG_START));
    out.kind = kind;
    out.strength = (0.35 + 0.65 * r) * fade * (1 - veil);
    out.growScale = kind === 1 ? 0.55 + 0.45 * high : 1;
    return out;
}

// LA-4b (look `la4`) — the moon's road on every moonlit night. At 0 it is the
// old rule: a moon at least MOON_ROAD_FILL full (moonFill: illumination x the
// moon's alpha x cloud transmission) lays a road of strength moonFill, any
// smaller moon none, so about 30 % of clear nights had one and it popped on
// at full strength when the night began. At 1 every visible moon lays one:
// its strength is the fill itself (a crescent's faint, a full moon's as
// bright as before) times the moon's altitude, which grows the road in over
// the first MOON_ROAD_RISE_Y of the sky plate above the arc's foot
// (MOON_ARC_BASE_Y, where buildMoon rises and sets it) and fades it out over
// the same span before it sets. A body without yFrac reads as high. Clear
// air only, as before (cover < 0.5, no rain). Shared like `sunRoadFor`.
export const MOON_ROAD_FILL = 0.5;
export const MOON_ARC_BASE_Y = 0.44;
export const MOON_ROAD_RISE_Y = 0.1;
export function moonRoadFor(moon, moonFill, cloudCover, raining, look = lookStrength('la4'), out = {}) {
    if (!moon?.visible || !(finite(cloudCover, 0) < 0.5) || raining) return null;
    const fill = clamp(finite(moonFill, 0), 0, 1);
    const before = fill >= MOON_ROAD_FILL ? fill : 0;
    const k = clamp(finite(look, 0), 0, 1);
    let strength = before;
    if (k > 0) {
        const y = Number(moon.yFrac);
        const altitude = Number.isFinite(y) ? smooth01((MOON_ARC_BASE_Y - y) / MOON_ROAD_RISE_Y) : 1;
        strength += (fill * altitude - before) * k;
    }
    if (!(strength > 0)) return null;
    out.kind = 3;
    out.strength = strength;
    out.growScale = 1;
    return out;
}

// The per-frame road `resolveWaterFx` fills (a frame resolver never allocates).
const ROAD_SCRATCH = { kind: 0, strength: 0, growScale: 1 };

// Night-only sparkle shares the water/path budget but not the moon-path gate:
// a small moon leaves the sea to the stars; a full moon takes it over.
export function resolveStarlight(atmosphere, weather, grade, moonFill, level) {
    if (effectBudgetMode('waterCrests', level) !== 'on'
        || weather?.type === 'rain' || weather?.type === 'storm') return 0;
    const night = clamp(finite(grade?.night, 0), 0, 1);
    const stars = clamp(finite(atmosphere?.sky?.starsAlpha, night), 0, 1);
    const clear = 1 - clamp(finite(weather?.cloudCover, 0), 0, 1);
    const darkMoon = 1 - clamp(finite(moonFill, 0), 0, 1);
    // NE P3.3 — keep a 0.25 starlight floor on bright-moon nights.
    return night * stars * clear * (0.25 + 0.75 * darkMoon * darkMoon);
}

/**
 * 3.1 / 3.2 / 3.6 / 3.9 / 3.10 — the water state from the clock, the
 * village's own weather and sky, and the ladder (EFFECT_BUDGET `waterCrests`,
 * `glitterPath`, `rainRings`, `coastSwash`, `shallowCaustics`):
 * `fx` = (water clock, rain rings, caustics, swash), `glint` = (screen x in
 * backing px of a `width`-wide frame, strength, kind 0 off / 1 gold / 2 pale
 * / 3 silver, grow), `stops` = the kind's two seaPath stops (hi, lo). The
 * scene pass and the composite's open sea read the same values.
 */
export function resolveWaterFx(feed, camera, level, grade, moonFill, width, out = createWaterFx()) {
    const { fx, glint, stops } = out;
    const motion = feed.reducedMotion ? 0 : clamp(finite(feed.motionScale, 1), 0, 2);
    out.swellDrift = swellDriftRows(feed.timeMs);
    // One water clock: every cycle freezes on its static frame under
    // reduced motion and at MINIMAL.
    fx[0] = effectBudgetMode('waterCrests', level) === 'on' ? motion : 0;
    const weather = feed.weather || feed.atmosphere?.weather || {};
    const type = String(weather.type || 'clear');
    const raining = type === 'rain' || type === 'storm';
    // EN-4 — rings only where rain falls as rain (snow leaves none).
    fx[1] = raining && effectBudgetMode('rainRings', level) !== 'off'
        ? liquidPrecipitation(feed.atmosphere, weather)
        : 0;
    const cloudCover = clamp(finite(weather.cloudCover, 0), 0, 1);
    out.starlight = resolveStarlight(feed.atmosphere, weather, grade, moonFill, level);
    const zoom = finite(camera?.zoom, 1);
    fx[2] = effectBudgetMode('shallowCaustics', level) === 'on'
        && finite(grade.daylight, 1 - finite(grade.night, 0)) > 0.5
        && !raining
        && finite(grade.sunBand, 0) > 0.3
        && cloudCover < 0.5
        && finite(grade.night, 0) < 0.5
        && zoom >= 1.2
        ? 1 : 0;
    fx[3] = effectBudgetMode('coastSwash', level) === 'on' && motion > 0 ? 1 : 0;
    // BI-8 — the summer surf glow rides the swash's crest front.
    out.surfGlow = resolveSurfGlow(feed.atmosphere, weather, grade, moonFill, fx[3] > 0);
    // 3.2 — the sky body's screen x (the sky spans the canvas), gold near
    // sunrise and golden hour (the grade's rake) at full strength and under
    // a low sun, pale and sparse (0.35) toward noon (`sunRoadFor`, LA-1 and
    // LA-1b), silver under the moon in clear air (`moonRoadFor`, LA-4b);
    // none under heavy cloud or when the body is hidden.
    glint.fill(0);
    stops.fill(0);
    if (effectBudgetMode('glitterPath', level) === 'off') return out;
    const sun = feed.atmosphere?.sky?.sun;
    const moon = feed.atmosphere?.sky?.moon;
    const sunRoad = sunRoadFor(sun, grade.rake, cloudCover, weather.fog, lookStrength('la1b'), ROAD_SCRATCH);
    const road = sunRoad || moonRoadFor(moon, moonFill, cloudCover, raining, lookStrength('la4'), ROAD_SCRATCH);
    if (!road || !(road.strength > 0)) return out;
    const { kind, strength, growScale } = road;
    const xFrac = finite((sunRoad ? sun : moon).xFrac, 0.5);
    const texelPx = Math.max(0.01, zoom * Math.max(0.25, finite(camera?._dpr?.(), 1)));
    glint[0] = xFrac * width;
    glint[1] = strength;
    glint[2] = kind;
    // The pale day path spreads into a broad sparse sparkle under a high sun.
    glint[3] = (kind === 2 ? 0.12 * NOON_GLINT_GROW_GAIN : 0.12) * growScale / texelPx;
    stops.set(SEA_PATH_STOPS[kind]);
    return out;
}

export function createAtmosphereCourses() {
    return {
        cloud: new Float32Array(4),
        thresholds: new Float32Array(3),
        haze: new Float32Array(4),
        // W6.3 — the lone fair-weather cumulus: (field x, field y, radius, 0).
        lone: new Float32Array(4),
        // 3.4 — noise ceiling of the open sea's sunlit course (0 = off).
        sunlit: 0,
        // SEA-1 — the sunlit water's lift in whole stops (0 = off).
        lift: 0,
        // Diagnostics: courses drawn (0 or 3) and the aerial haze strength.
        courses: 0,
        aerialHaze: 0,
        hazeStart: 0.55,
    };
}

/**
 * 1.4 + 1.6 — the frame's world-locked cloud-shadow courses and screen-Y
 * aerial perspective: `cloud` = (drift x, drift y wrapped to
 * CLOUD_FIELD_PERIOD, darkening per course, 0), `thresholds` = the three
 * courses' noise thresholds (2 = none), `haze` = (fog rgb, strength), and
 * `sunlit` the open sea's sunlit-course ceiling.
 */
export function resolveAtmosphereCourses(level, camera, feed, grade, out = createAtmosphereCourses()) {
    // Cover sets the covered share (`cloudCoveredShare`: none below cover
    // 0.15, so a fair-weather sky casts no blobs; partly cloudy ~38 %);
    // overcast/rain get none (the grade flattens instead) and the night
    // has no sun to cast them. Darkening per course is 8.5 %: three
    // courses reach ~25 % at the thickest core (course 1 ~0.92).
    const cover = clamp(finite(feed.atmosphere?.weather?.cloudCover, 0), 0, 1);
    const cloudMode = effectBudgetMode('cloud-courses', level);
    const cloudStrength = cloudMode === 'off' ? 0 : clamp(finite(grade.cloudShadow, 0), 0, 1);
    const covered = cloudCoveredShare(cover);
    // C-W3 — the one wind: the courses drift at 3 + 7·|windX| world px/s
    // along it (a third of that down-screen), integrated over the motion
    // clock in Wind.js so both backends agree and a wind change never
    // jumps them; frozen under reduced motion.
    const moving = !feed.reducedMotion && finite(feed.motionScale, 1) > 0;
    const drift = cloudCourseDrift(moving ? finite(feed.timeMs, 0) : null, feed.atmosphere?.weather);
    // SEA-1 (look `sea1`, FULL and REDUCED: `sea-weather`) — the field on the
    // ground plane (CLOUD_PLANE: the drift in plane units), one firm course
    // with a one-step rim, and the sunlit water's lift (the shaders read the
    // strength from `cloud[3]`; 0 = today's field, rings and sunlit course).
    const plane = effectBudgetMode('sea-weather', level) === 'on' ? clamp(lookStrength('sea1'), 0, 1) : 0;
    const [planeX, planeY] = cloudPlaneScale(plane);
    out.courses = cloudStrength > 0.02 && covered > 0 ? 3 : 0;
    if (out.courses) {
        // Wrapped to the combined field's period for float precision.
        const period = CLOUD_FIELD_PERIOD;
        out.cloud[0] = ((-drift.x * planeX % period) + period) % period;
        out.cloud[1] = ((-drift.y * planeY % period) + period) % period;
        out.cloud[2] = 0.125 * cloudStrength;
        // Land stamps return the thresholds themselves, while the sea
        // compares drifted noise in [0, 1] against the same rim.
        out.thresholds[0] = cloudThreshold(covered);
        out.thresholds[1] = cloudThreshold(covered * 0.55);
        out.thresholds[2] = plane > 0 ? 2 : cloudThreshold(covered * 0.22);
        // 3.4 — sun on water: the sea's clearest share, 0.8 of the
        // covered share (where the field is lowest), takes one stop
        // lighter while the sun band is up; no clouds, no course (the
        // sea keeps its own stops, uniform).
        // SEA-1 replaces it with the lift outside the shade (the shaders).
        out.sunlit = plane <= 0 && clamp(finite(grade.sunBand, 0), 0, 1) > 0.3 ? cloudThreshold(1 - covered * 0.8) : 0;
    } else {
        out.cloud.fill(0);
        out.thresholds.fill(2);
        out.sunlit = 0;
    }
    // W6.3 — a lone cumulus (AmbientEvents `lone-cloud`, posed by
    // CloudShadowCourses.loneCloudPose) only where the field casts nothing
    // of its own: the drift puts its field point under the pose's centre,
    // the shader leans the field on a dome there, and two courses cut it.
    // Off at MINIMAL (`cloud-courses`) and frozen out under reduced motion.
    out.lone.fill(0);
    out.lone[0] = ((-drift.x % 3200) + 3200) % 3200;
    out.lone[1] = ((-drift.y % 1280) + 1280) % 1280;
    out.lone[3] = cumulusCount(covered);
    const lone = feed.loneCloud;
    if (!out.courses && moving && cloudStrength > 0.02 && lone?.active && lone.radius > 0) {
        const period = CLOUD_FIELD_PERIOD;
        out.courses = 2;
        out.cloud[0] = (((lone.fieldX - lone.x * planeX) % period) + period) % period;
        out.cloud[1] = (((lone.fieldY - lone.y * planeY) % period) + period) % period;
        out.cloud[2] = 0.125 * cloudStrength;
        out.thresholds[0] = LONE_CLOUD_THRESHOLDS[0];
        out.thresholds[1] = LONE_CLOUD_THRESHOLDS[1];
        out.thresholds[2] = 2;
        out.lone[0] = lone.x;
        out.lone[1] = lone.y;
        out.lone[2] = lone.radius;
    }
    out.cloud[3] = plane;
    // r6 / r8 — the lift. The frame's slewed value travels in the feed
    // (`seaLift`, WorldFrameRenderer slews it a sixteenth a second), so a
    // frozen frame context draws identically on any renderer; without it
    // (a bare feed) the target, unslewed.
    const liftTarget = seaSunLift(plane, grade, feed.atmosphere?.weather, feed.atmosphere?.solar?.elevationDeg);
    out.lift = plane > 0 && Number.isFinite(feed.seaLift) ? feed.seaLift : liftTarget;

    const hazeMode = effectBudgetMode('aerial-perspective', level);
    const fog = clamp(finite(feed.atmosphere?.weather?.fog, 0), 0, 1);
    const night = clamp(finite(grade?.night, 0), 0, 1);
    const daylight = Number.isFinite(grade?.daylight) ? grade.daylight : Math.max(0, 1 - night);
    const clearDay = clearDayHazeWeight(fog, daylight, cover);
    // NE v0.67.1 C — clear-night haze weight (0.06 strength, 0.35 start).
    const clearNight = clearNightHazeWeight(fog, night, cover);
    const haze = hazeMode === 'off' ? 0 : aerialPerspectiveStrength(finite(camera?.zoom, 1), fog, clearDay, clearNight);
    out.aerialHaze = haze;
    out.hazeStart = aerialHazeStart(fog, clearDay, clearNight);
    const hazeColor = grade.fogColor || [0.6, 0.7, 0.78];
    out.haze[0] = hazeColor[0];
    out.haze[1] = hazeColor[1];
    out.haze[2] = hazeColor[2];
    out.haze[3] = haze;
    return out;
}

function createSeaGustState() {
    return {
        data: new Uint8Array(SEA_GUST_SIZE * SEA_GUST_SIZE),
        width: SEA_GUST_SIZE,
        height: SEA_GUST_SIZE,
        rect: new Float32Array(4),
        key: '',
        revision: 0,
        wind: { x: 0, gust: 0 },
    };
}

/**
 * 3.4 — C-W3 cat's paws: `Wind.windAt` gusts on a world-locked 128 x 128
 * grid over a `width` x `height` backing-px view (texels 2:1, at least
 * 16 x 8 world px), refreshed on 125 ms steps of the motion clock (frozen
 * under reduced motion) or when the grid moves: `state` ({ data (R8),
 * width, height, rect = (x0, y0, cell x, cell y), revision }), or null in
 * calm air.
 */
function resolveSeaGustRect(camera, feed, weather, width, height, state = createSeaGustState()) {
    if (gustinessFor(baseWindX(weather)) <= 0) return null;
    const dpr = Math.max(0.25, finite(camera?._dpr?.(), 1));
    const zoom = Math.max(0.01, finite(camera?.zoom, 1));
    const originX = -finite(camera?.renderOffsetX, Math.round(finite(camera?.x) * zoom * dpr) / dpr) / zoom;
    const originY = -finite(camera?.renderOffsetY, Math.round(finite(camera?.y) * zoom * dpr) / dpr) / zoom;
    const viewW = width / (zoom * dpr);
    const viewH = height / (zoom * dpr);
    const cellX = Math.max(16, Math.ceil(viewW / (SEA_GUST_SIZE - 8) / 8) * 8);
    const cellY = Math.max(cellX / 2, Math.ceil(viewH / (SEA_GUST_SIZE - 8) / 4) * 4);
    const x0 = Math.floor(originX / cellX) * cellX - cellX * 4;
    const y0 = Math.floor(originY / cellY) * cellY - cellY * 4;
    const t = Math.floor(finite(feed.timeMs, 0) / SEA_GUST_STEP_MS) * SEA_GUST_STEP_MS;
    const key = `${x0},${y0},${cellX},${cellY},${t},${weather?.windX},${weather?.type},${weather?.seed}`;
    if (key !== state.key) {
        for (let j = 0; j < SEA_GUST_SIZE; j++) {
            const wy = y0 + (j + 0.5) * cellY;
            for (let i = 0; i < SEA_GUST_SIZE; i++) {
                state.data[j * SEA_GUST_SIZE + i] = Math.round(windAt(x0 + (i + 0.5) * cellX, wy, t, weather, state.wind).gust * 255);
            }
        }
        state.key = key;
        state.revision += 1;
        state.rect[0] = x0;
        state.rect[1] = y0;
        state.rect[2] = cellX;
        state.rect[3] = cellY;
    }
    return state;
}

export function createSeaWeather() {
    return { sunlit: 0, gust: null, grassGust: 0, stillPaws: 0, stillShare: 1, gustState: createSeaGustState() };
}

/**
 * 3.3 / 3.4 — the frame's sea weather (SEA_WEATHER_GLSL) for both the
 * scene's in-map open water and the composite's open sea: `sunlit` (the
 * atmosphere courses' sunlit ceiling) and `gust` (the gust field, see
 * `resolveSeaGustRect`, or null). `sea-weather` sheds both at MINIMAL.
 * W6.11 — `grassGust` (1 or 0): the scene's grass gust course reads the same
 * field while `grassGust` is on (FULL only) and the motion clock runs; the
 * reduced-motion and shed frame is the baked grass, unlifted.
 * BI-1 — `stillPaws` (1 or 0): still water's cat's paws read the same field
 * while `stillPaws` is on (FULL and REDUCED) and the motion clock runs (the
 * reduced-motion frame is the glassy baked lake); `stillShare`: the knot
 * wind's share of still water's crests (`stillWaterWindShare`).
 */
export function resolveSeaWeather(level, camera, feed, { courses = null, width = 0, height = 0 } = {}, out = createSeaWeather()) {
    const seaWeather = effectBudgetMode('sea-weather', level) === 'on';
    const weather = feed.weather || feed.atmosphere?.weather || null;
    out.sunlit = seaWeather ? finite(courses?.sunlit, 0) : 0;
    out.gust = seaWeather ? resolveSeaGustRect(camera, feed, weather, width, height, out.gustState) : null;
    const moving = !feed.reducedMotion && finite(feed.motionScale, 1) > 0;
    out.grassGust = out.gust && moving && effectBudgetMode('grassGust', level) === 'on' ? 1 : 0;
    out.stillPaws = out.gust && moving && effectBudgetMode('stillPaws', level) === 'on' ? 1 : 0;
    out.stillShare = stillWaterWindShare(weather);
    return out;
}

export function createLightFrameState() {
    const floats = MAX_LIGHT_RECORDS * LIGHT_RECORD_ROWS * 4;
    return {
        // Results.
        records: new Float32Array(floats),
        recordsRevision: 0,
        count: 0,
        tiles: null,
        tilesRevision: 0,
        tilesX: 1,
        tilesY: 1,
        clusters: false,
        admission: {
            cap: 0, admitted: 0, offered: 0, culled: 0, overCap: 0, tileFull: 0, maxPerTile: 0,
            clusters: false, tiles: 0, daylight: true,
        },
        wetReflectionCount: 0,
        groundMirrorCount: 0,
        marchSteps: 0,
        footprint: null,
        localLightPhase: 0,
        energy: null,
        // Scratch carried frame to frame.
        admissionCache: { source: null, sourceLength: 0, ranked: [], admitted: [], snapshots: [] },
        bins: createLightBinScratch(),
        binInputs: { lights: [], slots: new Uint16Array(MAX_LIGHT_RECORDS), count: -1 },
        colorScratch: [0, 0, 0],
        recordsPrev: new Float32Array(floats),
        recordsCount: -1,
        tileIndex: new Uint16Array(0),
        packedTiles: new Uint16Array(0),
    };
}

// Snapshot in ranked order, including culled lights and fixture eligibility.
// The feed mutates slots in place and may also replace them between frames.
// Only geometry and admission affect the bins. Always pack fresh record values.
function reuseLightBins(state, ranked, view, width, height, cap, wet) {
    const inputs = state.binInputs;
    const { lights } = inputs;
    const { admitted } = state.bins;
    const focus = getAttentionLightFocus();
    let same = inputs.count === ranked.length && inputs.cap === cap && inputs.wet === wet
        && inputs.width === width && inputs.height === height && inputs.scale === view.scale
        && inputs.cameraX === view.xy[0] && inputs.cameraY === view.xy[1]
        && inputs.focus === focus;
    for (let i = 0; i < ranked.length; i++) {
        const light = ranked[i];
        const prev = lights[i] ||= {};
        if (prev.footX !== light.footX || prev.footY !== light.footY || prev.radiusWorld !== light.radiusWorld
            || prev.height !== light.height || prev.columnReach !== light.columnReach || prev.waterOnly !== light.waterOnly
            || prev.attention !== light.attention || prev.role !== light.role || prev.id !== light.id) {
            same = false;
            prev.footX = light.footX;
            prev.footY = light.footY;
            prev.radiusWorld = light.radiusWorld;
            prev.height = light.height;
            prev.columnReach = light.columnReach;
            prev.waterOnly = light.waterOnly;
            prev.attention = light.attention;
            prev.role = light.role;
            prev.id = light.id;
        }
    }
    if (same) {
        for (let i = 0; i < admitted.length; i++) admitted[i] = ranked[inputs.slots[i]];
        return true;
    }
    inputs.count = ranked.length;
    inputs.cap = cap;
    inputs.wet = wet;
    inputs.width = width;
    inputs.height = height;
    inputs.scale = view.scale;
    inputs.cameraX = view.xy[0];
    inputs.cameraY = view.xy[1];
    inputs.focus = focus;
    binGpuLights(ranked, inputs, state.bins);
    // Admission is an ordered subsequence of ranked.
    for (let i = 0, slot = 0; i < ranked.length && slot < admitted.length; i++) {
        if (ranked[i] === admitted[slot]) inputs.slots[slot++] = i;
    }
    return false;
}

// R16UI tile: union count, 12 low-byte-first pairs, then ground, upright
// and water masks (two words each). Bits address positions in the union,
// never global light indices. Keep the CPU union intact for admission reuse.
// Shaders walk the ground and water masks. Upright receivers walk the union
// pairs instead, so the upright mask only documents and tests that set.
export function packReceiverTiles(bins, view, wet, out) {
    const { index, admitted, tilesX } = bins;
    if (out?.length !== index.length) out = new Uint16Array(index.length);
    else out.fill(0);
    if (!sceneOptions.receiverLights) {
        out.set(index);
        return out;
    }
    const s = Math.max(1e-6, finite(view.scale, 1));
    const [cx, cy] = view.xy;
    // Inverse projection of the same one-world + two-backing pixel margin
    // used by the union. Compute it once per tile, outside the slot loop.
    for (let tile = 0, base = 0; base < index.length; tile++, base += LIGHT_TILE_STRIDE) {
        const count = index[base];
        if (!count) continue;
        out[base] = count;
        const tx = tile % tilesX;
        const ty = Math.floor(tile / tilesX);
        const left = (tx * LIGHT_TILE_PX - 2) / s - cx - 1;
        const right = ((tx + 1) * LIGHT_TILE_PX + 2) / s - cx + 1;
        const top = (ty * LIGHT_TILE_PX - 2) / s - cy - 1;
        const bottom = ((ty + 1) * LIGHT_TILE_PX + 2) / s - cy + 1;
        let ground = 0, upright = 0, water = 0;
        for (let n = 0; n < count; n++) {
            const slot = index[base + n + 1];
            out[base + 1 + (n >>> 1)] |= slot << ((n & 1) * 8);
            const light = admitted[slot];
            const x = light.footX, y = light.footY;
            const r = Math.max(1, finite(light.radiusWorld, 64));
            const bit = 1 << n;
            const only = light.waterOnly === true;
            if (!only) {
                upright |= bit;
                if (x + r >= left && x - r < right && y - r / 2 < bottom
                    && y + r * (wet ? 1.3 : 0.5) >= top) ground |= bit;
            }
            if (only || lightLaysColumn(light)) {
                const half = 7 + Math.floor(r / 32);
                const start = y + (only ? Math.max(0, finite(light.height)) : 0);
                const end = start + WATER_COLUMN_REACH * r * Math.max(1, finite(light.columnReach, 1));
                if (x + half >= left && x - half < right && start - 2 < bottom && end + 2 >= top) water |= bit;
            }
        }
        out[base + 13] = ground;
        out[base + 14] = ground >>> 16;
        out[base + 15] = upright;
        out[base + 16] = upright >>> 16;
        out[base + 17] = water;
        out[base + 18] = water >>> 16;
    }
    return out;
}

// 2.4 — the light records and tile index move their revision only on change.
function sameLightRecords(next, prev, count, rowStride, prevCount) {
    if (count !== prevCount) return false;
    for (let row = 0; row < 4; row++) {
        const start = row * rowStride;
        for (let i = start; i < start + count * 4; i++) if (next[i] !== prev[i]) return false;
    }
    return true;
}

function sameTypedArray(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

/**
 * 0.1 / 2.2 / 2.4 / 3.2 — light admission for a `width` x `height` backing-px
 * frame seen through `view` (resolveCamera's result for this frame; resolved
 * from `camera` when absent). `clampGpuLights` ranks the feed (attention >
 * aperture > fixture > point), `binGpuLights` admits in that order up to the
 * declared `light-admission` count (FULL 128, REDUCED 64, MINIMAL 24;
 * attention past it) while every 64x64 backing-px tile a light reaches has
 * one of its `LIGHT_TILE_SLOTS` (24) slots free; daylight admits none. Fills `state`
 * (createLightFrameState) and returns it:
 *   records             RGBA32F, LIGHT_RECORD_ROWS rows x MAX_LIGHT_RECORDS:
 *                       row 0 (foot x, foot y, ground radius, intensity),
 *                       row 1 (height, nx, ng, role), row 2 (rgb, envelope
 *                       share), row 3 (owner slot, landmark id, flags,
 *                       column reach); `recordsRevision` moves on change
 *   count               admitted lights
 *   tiles               the R16UI tile index (tilesX * LIGHT_TILE_STRIDE x
 *                       tilesY) while `clusters`, else null; `tilesRevision`
 *   admission           the diagnostics block (getDiagnostics().lightAdmission)
 *   wetReflectionCount  3.2 — FULL 8, REDUCED 4, MINIMAL or dry 0
 *   footprint, marchSteps  2.2 — the footprint field (null when no light
 *                       is admitted) and this level's march length when it
 *                       carries data
 * `clusterOverride` true / false forces the tiled walk; null follows
 * EFFECT_BUDGET `light-clusters`.
 */
export function resolveLights(feed, camera, level, {
    width = 0,
    height = 0,
    view = null,
    clusterOverride = null,
    state = createLightFrameState(),
} = {}) {
    const wetness = clamp(finite(feed.wetness, 0), 0, 1);
    state.wetReflectionCount = wetness <= 0.01 || level >= POST_FX_LEVELS.MINIMAL
        ? 0
        : level >= POST_FX_LEVELS.REDUCED ? 4 : 8;
    // GW-2 — with the lamp mirrors on, every admitted fixed light (never an
    // attention light or a carried lantern) carries LIGHT_RECORD_FLAGS.
    // groundMirror at FULL, the first 8 at REDUCED: a mirror is a short
    // column on puddle and wet paving texels only, no new light record, and
    // admission order is not nearness, so a cap would pick the mirrored
    // lamps arbitrarily. The 3.2 streak keeps its own 8 / 4 slots.
    state.groundMirrorCount = state.wetReflectionCount > 0 && lookStrength('gw2') > 0
        ? (level >= POST_FX_LEVELS.REDUCED ? 8 : MAX_LIGHT_RECORDS)
        : 0;
    const energy = sourceEnergyFor(feed.lighting);
    state.energy = energy;
    state.localLightPhase = localLightPhaseForLighting(feed.lighting);
    const daylightSuppressesLights = state.localLightPhase <= LOCAL_LIGHT_VISIBILITY_FLOOR;
    const lightLimit = daylightSuppressesLights
        ? 0
        : Math.min(MAX_LIGHT_RECORDS, effectBudgetMode('light-admission', level));
    const candidateCap = Math.max(MAX_LIGHT_RECORDS, Array.isArray(feed.lights) ? feed.lights.length : 0);
    const ranked = daylightSuppressesLights
        ? NO_LIGHTS
        : clampGpuLights(feed.lights, candidateCap, candidateCap, state.admissionCache);
    // Admission uses the native projection. Both fragment shaders convert
    // their FX position back to this grid before looking up a tile.
    const frameView = view || resolveCamera(camera);
    const reused = reuseLightBins(state, ranked, frameView, width, height, lightLimit, state.wetReflectionCount > 0);
    const bins = state.bins;
    const lights = bins.admitted;
    const clusters = lights.length > 0 && (clusterOverride == null
        ? effectBudgetMode('light-clusters', level) === 'on'
        : Boolean(clusterOverride));
    const admission = state.admission;
    admission.cap = lightLimit;
    admission.admitted = lights.length;
    admission.offered = bins.visible;
    admission.culled = bins.culled;
    admission.overCap = bins.overCap;
    admission.tileFull = bins.tileFull;
    admission.maxPerTile = bins.maxPerTile;
    admission.clusters = clusters;
    admission.tiles = bins.tilesX * bins.tilesY;
    admission.daylight = daylightSuppressesLights;
    // V5 / 2.4 — each admitted light's record: foot, ground radius,
    // intensity; emitter height, face normal, role; colour and envelope
    // share; owner slot, landmark id, flags, column reach. PostFxFeed
    // supplies every light's world geometry.
    const records = state.records;
    const rowStride = MAX_LIGHT_RECORDS * 4;
    let wetSlots = state.wetReflectionCount;
    let mirrorSlots = state.groundMirrorCount;
    for (let index = 0; index < lights.length; index++) {
        const light = lights[index];
        const color = gpuLightColorForShader(light, DEFAULT_LIGHT_COLOR, state.colorScratch);
        const offset = index * 4;
        const attention = isAttentionLight(light);
        const rawBreath = Number(light.fireBreath);
        const breathQ = !attention && Number.isFinite(rawBreath) && rawBreath > 0 && rawBreath < 1
            ? Math.min(LIGHT_BREATH_SCALE - 1, Math.max(1, Math.round(rawBreath * LIGHT_BREATH_SCALE)))
            : 0;
        const rawIntensity = finite(light.intensity, 1);
        records[offset] = finite(light.footX);
        records[offset + 1] = finite(light.footY);
        records[offset + 2] = Math.max(1, finite(light.radiusWorld, 64));
        // Align the transmitted breathing intensity to the packed 12-bit breath
        // step so `light.w / lightBreath` in the shaders recovers the steady
        // unbreathed intensity without rounding jitter across ramp thresholds.
        records[offset + 3] = breathQ > 0
            ? clamp((rawIntensity / rawBreath) * (breathQ / LIGHT_BREATH_SCALE), 0, 3)
            : clamp(rawIntensity, 0, 3);
        records[rowStride + offset] = Math.max(0, finite(light.height, 0));
        records[rowStride + offset + 1] = finite(light.nx, 0);
        records[rowStride + offset + 2] = finite(light.ng, 0);
        records[rowStride + offset + 3] = attention ? LIGHT_ROLE_ATTENTION : finite(light.role, LIGHT_ROLE_POINT);
        records[2 * rowStride + offset] = color[0];
        records[2 * rowStride + offset + 1] = color[1];
        records[2 * rowStride + offset + 2] = color[2];
        // The spill share of the envelope rides here, so an action-needed
        // overlay light keeps its full read outside the exposure budget.
        records[2 * rowStride + offset + 3] = (light.night
            ? clamp(finite(feed.lighting?.beaconIntensity, 0), 0, 1)
            : 1) * (attention ? 1 : clamp(finite(energy.spill, 1), 0, 2));
        let flags = 0;
        // A carried lantern (NL-4) lights its carrier's ground; it never
        // takes a wet reflection or mirror (the column would lie under the
        // body), nor a slot a fixed lamp could use.
        const fixed = !attention && !String(light.id || '').startsWith(LANTERN_ID_PREFIX);
        if (fixed && wetSlots > 0) {
            flags |= LIGHT_RECORD_FLAGS.wetReflection;
            wetSlots--;
        }
        if (fixed && mirrorSlots > 0) {
            flags |= LIGHT_RECORD_FLAGS.groundMirror;
            mirrorSlots--;
        }
        if (light.waterOnly === true) flags |= LIGHT_RECORD_FLAGS.waterOnly | LIGHT_RECORD_FLAGS.waterColumn;
        else if (lightLaysColumn(light)) flags |= LIGHT_RECORD_FLAGS.waterColumn;
        if (breathQ > 0) flags |= breathQ << LIGHT_BREATH_SHIFT;
        records[3 * rowStride + offset] = Math.max(0, Math.round(finite(light.ownerSlot, 0)));
        records[3 * rowStride + offset + 1] = Math.max(0, Math.round(finite(light.landmarkId, 0)));
        records[3 * rowStride + offset + 2] = flags;
        records[3 * rowStride + offset + 3] = Math.max(1, finite(light.columnReach, 1));
    }
    if (!sameLightRecords(records, state.recordsPrev, lights.length, rowStride, state.recordsCount)) {
        state.recordsPrev.set(records);
        state.recordsRevision++;
    }
    state.recordsCount = lights.length;
    state.count = lights.length;
    state.clusters = clusters;
    state.tilesX = bins.tilesX;
    state.tilesY = bins.tilesY;
    if (clusters && (!reused || !state.tiles)) {
        // Receiver spans can change while the union spans stay identical.
        const index = state.packedTiles = packReceiverTiles(bins, frameView, state.wetReflectionCount > 0, state.packedTiles);
        if (state.tileIndex.length !== index.length) {
            state.tileIndex = new Uint16Array(index.length);
            state.tilesRevision++;
            state.tileIndex.set(index);
        } else if (!sameTypedArray(index, state.tileIndex)) {
            state.tileIndex.set(index);
            state.tilesRevision++;
        }
    }
    state.tiles = clusters ? state.tileIndex : null;
    // 2.2 — the footprint field and this level's march length (FULL 8,
    // REDUCED 4, MINIMAL 0; 0 in daylight or before a field exists).
    const field = lights.length > 0 ? feed.footprint : null;
    state.footprint = field || null;
    state.marchSteps = field?.data
        ? FOOTPRINT_MARCH_STEPS[effectBudgetMode('footprint-occlusion', level)] ?? 0
        : 0;
    return state;
}

// GW-1 — the wet level the field's drying order is read against: the C-W2
// ground history's wetness only (GroundState.groundStateAt over the frame's
// own atmosphere; a feed may pin it as `groundWetness`). It is 0 under
// overcast drizzle and in winter (snow), which the history ignores. The
// history steps once per 10-minute bucket; through the first
// GROUND_EASE_MINUTES after each bucket edge the level eases from the
// previous bucket's value to this one's, a pure function of the clock (no
// stored state: a pinned or frozen frame, or reduced motion, reads the level
// of its instant), so the per-texel thresholds wet and dry the street
// progressively through that minute instead of in one frame.
export const GROUND_EASE_MINUTES = 1;

/** The eased ground history at the frame's clock: { wetness, puddles }, or null without a date. */
export function easedGroundState(atmosphere) {
    const date = atmosphere?.effectiveDate;
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
    const options = groundOptionsFor(atmosphere);
    const now = groundStateAt(date, options);
    const minute = date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60 + date.getMilliseconds() / 60000;
    const t = (minute - now.bucketMinute) / GROUND_EASE_MINUTES;
    if (!(t < 1)) return now;
    const prev = groundStateAt(new Date(date.getTime() - GROUND_BUCKET_MINUTES * 60000), options);
    const k = clamp(t, 0, 1);
    return { wetness: prev.wetness + (now.wetness - prev.wetness) * k, puddles: prev.puddles + (now.puddles - prev.puddles) * k,
        bucketPuddles: now.puddles };
}

// The puddle level the feed carries (the bucket's), eased the same way when
// it is the frame atmosphere's own history.
function easedPuddlesFor(feed) {
    const puddles = finite(feed.puddles, 0);
    const eased = feed.atmosphere ? easedGroundState(feed.atmosphere) : null;
    const bucket = eased?.bucketPuddles ?? eased?.puddles;
    return eased && Math.abs(bucket - puddles) < 1e-6 ? eased.puddles : puddles;
}

function groundWetnessFor(feed) {
    if (Number.isFinite(feed.groundWetness)) return feed.groundWetness;
    return easedGroundState(feed.atmosphere)?.wetness ?? 0;
}

/**
 * GW-1 / GW-2 — the frame's ground-weather uniform: [gw1, gw2, field bound
 * 0/1, wet level]. All zero with both looks at 0, without a weather field,
 * or while the ground is dry and unpuddled: the shaders then run today's
 * uniform wet darkening and the R8 puddle mask.
 */
export function resolveGroundWeather(feed = {}, out = new Float32Array(4), level = POST_FX_LEVELS.FULL) {
    out.fill(0);
    const gw1 = clamp(finite(lookStrength('gw1'), 0), 0, 1);
    const gw2 = clamp(finite(lookStrength('gw2'), 0), 0, 1);
    const field = feed.puddleMask?.weather;
    if (!(gw1 > 0 || gw2 > 0) || !field?.data || effectBudgetMode('wet-ground', level) !== 'on') return out;
    const wet = clamp(finite(groundWetnessFor(feed), 0), 0, 1);
    if (!(wet > 0.001 || finite(feed.puddles, 0) > 0.001)) return out;
    out[0] = gw1;
    out[1] = gw2;
    out[2] = 1;
    out[3] = wet;
    return out;
}

export function createPuddleUniforms() {
    return {
        groundWeather: new Float32Array(4),
        format: 'r8',
        textureKey: 'ground:puddle-mask',
        revision: null,
        mask: null,
        rect: new Float32Array(4),
        puddles: 0,
        sky: new Float32Array(6),
        ground: false,
        palette: undefined,
    };
}

/**
 * 5.2 — the puddle courses: GroundBake's R8 site `mask` ({ data, cols,
 * rows, x0, y0, revision }, present only while the C-W2 ground history
 * holds puddles), `rect` = (origin x, origin y, cols, rows), the puddle
 * level `puddles` (0 without a mask), and `sky` = the graded sky palette's
 * [upper band, horizon] the water reflects. `ground`: the terrain record
 * takes puddles this frame.
 */
export function resolvePuddles(feed, out = createPuddleUniforms(), level = POST_FX_LEVELS.FULL) {
    const puddles = clamp(easedPuddlesFor(feed), 0, 1);
    // GW-1 / GW-2 — with either look on, the ground weather field (RGBA8 on
    // the same grid; its A is the puddle byte) takes the puddle unit while
    // the ground is wet or puddled, and the R8 mask is not uploaded.
    const groundWeather = resolveGroundWeather(feed, out.groundWeather, level);
    out.groundWeather = groundWeather;
    const field = groundWeather[2] > 0 ? feed.puddleMask.weather : null;
    const mask = field || (puddles > 0.001 && feed.puddleMask?.data ? feed.puddleMask : null);
    out.mask = mask;
    out.format = field ? 'rgba8' : 'r8';
    out.textureKey = field ? 'ground:weather-field' : 'ground:puddle-mask';
    out.revision = mask ? feed.puddleMask.revision : null;
    out.ground = Boolean(mask);
    out.puddles = mask ? puddles : 0;
    if (!mask) return out;
    out.rect[0] = finite(mask.x0, 0);
    out.rect[1] = finite(mask.y0, 0);
    out.rect[2] = mask.cols;
    out.rect[3] = mask.rows;
    const palette = feed.skyPalette;
    if (palette !== out.palette) {
        out.palette = palette;
        out.sky.set([
            ...hexRgb01(palette?.upperBand, [0.62, 0.72, 0.80]),
            ...hexRgb01(palette?.horizon, [0.80, 0.84, 0.86]),
        ]);
    }
    return out;
}

/**
 * 3.5 — the authored ramp table's source (PALETTE_LUT_WIDTH x
 * PALETTE_LUT_HEIGHT), or null when absent, wrong-sized or shed (MINIMAL):
 * the pilot then keeps today's additive response.
 */
export function resolvePaletteLut(level, feed) {
    const source = level >= POST_FX_LEVELS.MINIMAL ? null : feed.paletteLut || null;
    return source
        && source.width === 11
        && source.height === 3
        ? source
        : null;
}
