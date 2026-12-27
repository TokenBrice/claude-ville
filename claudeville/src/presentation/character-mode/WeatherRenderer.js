// claudeville/src/presentation/character-mode/WeatherRenderer.js
//
// Screen-space foreground weather. Intended to run after world sprites and
// particles, before labels and status badges, with the canvas transform reset.
//
// 0.10 — every layer here is on the pixel grammar: stepped courses with 4x4
// ordered-dither seams on the world's art-pixel grid, no gradients and no
// anti-aliased strokes. The weather is the village's own (AtmosphereState's
// timeline); nothing here reads agent, mood or director state (V3).

import { BAYER4, clampBetween as clamp, paddedHexToRgb01 as hexToRgb01, rgbLuma as lumaOf } from '../../domain/utils/ColorMath.js';
import { WEATHER_PRESETS, WEATHER_TYPES } from './AtmosphereState.js';
import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../config/constants.js';
import { RECEIVER_LUMA_CEILING, WEATHER_SNOW_COLORS } from '../../config/artPalette.js';
import { ornamentPlan, sampleFramePressure } from './MarkGovernor.js';
import { baseWindX, cloudCourseDrift, SNOW_WIND_SLOPE, windAt } from './Wind.js';
import { applyGradeToRgb, capSaturation, gradeKeyMinute } from './GradeEvaluator.js';
import { COAST_FIELD_FLAGS, OCEAN_HORIZON_WORLD_Y, overcastPearlShare, RAIN_START_PRECIPITATION } from './CoastBake.js';
import { extractPuddleSites, rainReach, rainReachesGround } from './GroundWeatherField.js';
import { lookStrength } from './LookStrengths.js';
import { precipitationIsFrozen } from './GroundState.js';

export function weatherEmbellishmentAllowed(level = 0) {
    return ornamentPlan({ level, motionScale: 1 }).ambientWeatherEmbellishment !== 'off';
}

export function weatherPassKeepsPrecipitation(level = 0) {
    const moving = ornamentPlan({ level, motionScale: 1 });
    const reduced = ornamentPlan({ level, motionScale: 0 });
    return moving.weather === 'on' && reduced.weather === 'static';
}

// Reduced motion shows one static weather frame, so the governor's level is
// latched per static scene (the weather's type and buckets, the zoom and the
// viewport) instead of read each frame: a level crossing on a busy host would
// otherwise pop the fog banks, the rain density and the ground haze between
// otherwise identical frames. With motion on the live level sheds at once but
// restores only once the lower level has held for WEATHER_RESTORE_HOLD_MS.
// That hold is the weather's own, on top of the post-FX ladder's recovery
// (PostFxLadder: one-level probes, `probeBackoffMs` apart and longer after a
// revert, each reverted if the pacing misses), so a probe that reverts within
// a few frames never flashes the fog banks and the full ground haze in.
const WEATHER_RESTORE_HOLD_MS = 4000;
const _staticPressure = { key: null, level: 0 };
const _livePressure = { level: null, lowerSinceMs: null };
export function weatherPressureLevel(atmosphere, reduced, { zoom = 1, width = 0, height = 0 } = {}) {
    const level = sampleFramePressure().level;
    if (!reduced) {
        _staticPressure.key = null;
        if (_livePressure.level === null || level >= _livePressure.level) {
            _livePressure.level = level;
            _livePressure.lowerSinceMs = null;
            return level;
        }
        const now = globalThis.performance?.now?.() ?? Date.now();
        _livePressure.lowerSinceMs ??= now;
        if (now - _livePressure.lowerSinceMs >= WEATHER_RESTORE_HOLD_MS) {
            _livePressure.level = level;
            _livePressure.lowerSinceMs = null;
        }
        return _livePressure.level;
    }
    const weather = atmosphere?.weather || {};
    const bucket = value => Math.round((Number(value) || 0) * 8);
    const key = `${weather.type}|${bucket(weather.intensity)}|${bucket(weather.fog)}|${bucket(weather.precipitation)}|${atmosphere?.phase}|${zoom}|${width}x${height}`;
    if (_staticPressure.key !== key) {
        _staticPressure.key = key;
        _staticPressure.level = level;
    }
    return _staticPressure.level;
}

const CLEAR_TYPES = new Set(['clear', 'partly-cloudy']);
const RAIN_TYPES = new Set(['rain', 'storm']);
const WEATHER_TYPE_SET = new Set(WEATHER_TYPES);

const MAX_FRAME_DT = 80;
// 6.7 — rain streak budget at a 1920×1080 view (scaled by area and smoothly by
// zoom; relaxed 2026-11-23, operator decision).
const RAIN_REFERENCE_AREA = 1920 * 1080;
const RAIN_STREAKS = 240;
const STORM_STREAKS = 420;
// Split by the layers' typical cell counts, discounting the dashed far
// layer. A wide view should still have all three depths of rain.
const STORM_RECT_BUDGETS = [2000, 3400, 2600];
const STORM_RECT_LIMIT = STORM_RECT_BUDGETS.reduce((total, budget) => total + budget, 0);
// Smooth zoom gain compensating for thinner 1-px streaks at wide zoom without
// an abrupt step above zoom 1.5, while staying within one candidate per
// RAIN_GROUND_CELL at zoom 3 in a full storm.
function rainZoomGain(zoom) {
    return clamp(2.0 / Math.pow(Math.max(0.5, Number(zoom) || 1), 1.3), 0.52, 2.2);
}
const SNOW_AREA_DENSITY = 3200;
const SNOW_MAX_FLAKES = 420;
const SNOW_MIN_FLAKES = 24;

const SPLASH_PRECIP_THRESHOLD = 0.15;
const SPLASH_STAMP_INTERVAL_MS = 120;
const SPLASH_STAMP_MIN_COUNT = 4;
const SPLASH_STAMP_MAX_COUNT = 10;
const SPLASH_FRAME_MS = 90;
// Reduced motion keeps this share of the visible open-ground tiles as static,
// world-anchored splash rings.
const SPLASH_STATIC_SHARE = 0.05;
// 6.7 — a splash is a 7×4 art-pixel crown in three frames (impact, crown,
// ring), anchored bottom-centre on the tile's ground point. `#` light, `+`
// dim rain tone.
export const SPLASH_FRAMES = Object.freeze([
    Object.freeze(['.......', '.......', '...#...', '..+++..']),
    Object.freeze(['.#...#.', '.......', '.......', '.+...+.']),
    Object.freeze(['.......', '.......', '.......', '+.....+']),
]);
export const RAIN_LIGHT = '#c4d6e2';
export const RAIN_DIM = '#96aabb';
// W2-B (§4.12) — 2-frame concentric rain puddle rings (2 × 120 ms):
// Frame A = 3×1 art-px (centre + left/right),
// Frame B = 5×3 art-px hollow ellipse outline (exact 8 px).
export const PUDDLE_RING_FRAME_MS = 120;
export const PUDDLE_RING_RATE_PER_10 = 1.5;
// The resident puddle courses draw nothing at or under this level.
const PUDDLE_LEVEL_EPSILON = 0.001;
export const PUDDLE_RING_FRAMES = Object.freeze([
    Object.freeze(['.....', '.###.', '.....']),
    Object.freeze(['.###.', '#...#', '.###.']),
]);

const DEFAULT_INTENSITY = {
    overcast: 0.38,
    rain: 0.64,
    fog: 0.58,
    storm: 0.82,
};

// Parallax rain on the art-pixel grid: three depth layers, each a field of
// streaks built from whole art-pixel cells (cell = round(zoom) CSS px) that
// step sideways with the wind. Far streaks are short, dim and dashed; near
// ones long, light and solid. saltOffset keeps each layer's streak positions
// disjoint.
export const RAIN_LAYERS = [
    { frac: 0.45, speedMul: 0.72, cells: [7, 11], color: RAIN_DIM, alpha: 0.62, dashed: true, windMul: 0.82, saltOffset: 0 },
    { frac: 0.35, speedMul: 1.0, cells: [9, 13], color: '#b4c6d4', alpha: 0.76, dashed: false, windMul: 1.0, saltOffset: 1300 },
    { frac: 0.2, speedMul: 1.4, cells: [12, 18], color: RAIN_LIGHT, alpha: 0.92, dashed: false, windMul: 1.18, saltOffset: 2600 },
];

// 4x4 Bayer in [0, 16).

// 0.10 — the screen washes (overcast darkening, fog lightening) are a
// vertical profile cut into flat courses of WASH_COURSE_ALPHA with ordered
// dither at each seam, cached as a narrow pattern tile on the art-pixel grid.
const WASH_COURSE_ALPHA = 1 / 48;
// Share of a course over which the seam dithers (the rest is flat).
const WASH_SEAM = 0.35;
const WASH_BUCKETS = 32;
// [screen-height fraction, share of the wash alpha] and one flat colour per
// wash: the overcast darkens toward the bottom of the frame, the fog wash
// lifts it (the old gradients' shapes, now in courses).
const OVERCAST_WASH = Object.freeze([[0, 0.70], [0.45, 0.42], [1, 1]]);
const FOG_WASH = Object.freeze([[0, 0], [0.36, 0.28], [1, 1]]);
const OVERCAST_WASH_RGB = Object.freeze([48, 58, 64]);
const FOG_WASH_RGB = Object.freeze([208, 222, 219]);
// LA-5 (look `la5`) — pearl overcast: under a dry cloud deck the overcast
// wash (and the drizzle's, which shares it) lifts toward this pale pearl
// instead of the near-black veil, so the deck reads as a large soft source,
// not a dimmer (CoastBake `overcastPearlShare`). Rain and storm keep the
// dark wash.
const OVERCAST_PEARL_RGB = Object.freeze([214, 220, 222]);

// 0.10 — fog banks: world-locked courses cut from a tileable value-noise
// field (period FOG_TILE_W × FOG_TILE_H world px at FOG_TEXEL world px per
// texel; octave cells ~5:1 along the iso horizontal, so the courses lie as
// long banks rather than blobs), drifting with the one wind (the cloud-course
// drift, Wind.js). Three flat courses with solid interiors; the ordered
// dither is held to FOG_SEAM_TEXELS either side of each seam (scaled by the
// field's local slope), so a bank reads calm at 1:1, not as checker mottle.
// The banks lie on the ground plane: both backends lay them in the ground
// pass (`groundFogLayer`), under every body, building and tree, so a
// villager standing in fog stays legible; only the screen wash veils them.
const FOG_TEXEL = 2;
const FOG_TILE_W = 1536;
const FOG_TILE_H = 768;
const FOG_COLOR = Object.freeze([224, 231, 229]);
const FOG_COURSE_ALPHA = Object.freeze([0.11, 0.2, 0.31]);
// Two octaves: the small third octave broke the courses into busy cells.
const FOG_OCTAVES = Object.freeze([[3, 8, 0.62], [6, 16, 0.38]]);
const FOG_SEAM_TEXELS = 1;
const FOG_BUCKETS = 8;
// W2-B (§4.11) — fog-bank density multiplier over coast `water` cells (canals,
// lagoon, open water), capped by FOG_BUCKETS; §4.10 dawn rose-gold crest mix.
export const FOG_WATER_DENSITY_BOOST = 1.35;
const DAWN_MIST_CREST_MIX = 0.22;
// LA-7 — sea fret: the banks lie full on the sea (the open sea past the
// shelf too), the lake and the rivers and thin to this share over land at
// look strength 1 (`la7`; 0 keeps today's even banks). The share rides the
// layer to the ground pass: the resident `ground:fog` records carry it as
// their alpha under the `seaFret` flag (the scene fragment's
// `seaFretAlpha`), and the Canvas pass cuts the land with the same rule's
// mask (WorldFrameRenderer `seaFretLandMask`). Covered water (docks,
// bridges) counts as land.
export const SEA_FRET_LAND_SHARE = 0.4;
// LA-7 — the thin mist: no fog weather and fog at or under this (every
// overcast knot carries 0.06–0.10, and a dry overcast lays its own mist).
// Its lowest-bucket banks read as camouflage blotches on the open sea, not
// as weather, so with the sea fret on they fade out (gone at strength 1);
// fog weather, rain (0.11–0.17) and storm keep their banks.
export const SEA_FRET_THIN_FOG = 0.1;

export function seaFretLandShare() {
    return 1 - (1 - SEA_FRET_LAND_SHARE) * lookStrength('la7');
}

// The share of the banks a thin mist keeps (1 for real fog).
export function seaFretMistShare(weather) {
    const thin = weather?.type !== 'fog' && !(Number(weather?.fog) > SEA_FRET_THIN_FOG);
    return thin ? 1 - lookStrength('la7') : 1;
}

// MS-1 — the dawn mist's share of the low mist's density at the dawn
// phase's middle (it rises and burns off as sin(progress × π), the ground
// haze field's dawn rule). r2: 0.35 (was 0.6), so a clear morning's mist
// over the water stays thin enough for the swell and the sun's road to read
// through it (the reviewer's ms1 0.5–0.7 captures); fog weather is unchanged.
export const DAWN_MIST_SHARE = 0.35;
// NE v0.67.1 M — water-only clear-night radiation mist: clings to sea, lagoon
// and rivers while leaving inland streets and villagers crisp (land 0.08).
export const NIGHT_MIST_SHARE = 0.32;
export const NIGHT_MIST_LAND_SHARE = 0.08;

/**
 * MS-1 — the resident low mist's density (look `ms1`, GpuFrameState
 * `resolveMist`): the fog banks' own strength (fog weather, rain's and the
 * storm's fog, a dry overcast's thin mist, the sea fret's share) or the
 * daily dawn mist, whichever is thicker, in FOG_BUCKETS steps. Weather and
 * clock only (V3); the banks' pressure gate does not apply (the mist is a
 * per-fragment term, not extra layers).
 */
export function mistDensity(atmosphere) {
    return mistBurnFor(atmosphere).density;
}

// MS-2 (look `ms2`) — the mist burns off: the real sun's elevation from
// `startDeg` to `fullDeg` sets a burn b in BURN_STEPS steps (minutes apart,
// never visibly animating). The land clears first (its share of the mist
// top falls over the first half of b), the water and the low shore last
// (over the second half). The dawn mist rises with the dawn phase and holds
// through the morning until the sun burns it off; fog weather keeps its
// weather density and the water, and only thins over the land, to
// `fogLandKeep` of it. No sun (night, b = 0): no change.
// r6: steps 32 (was 8): the mist's top and density move in 32nds, so a
// burn or rise step moves a thin share of the water, never a whole course.
export const MIST_BURN = Object.freeze({ startDeg: 0, fullDeg: 12, steps: 32, fogLandKeep: 0.85 });

/**
 * MS-1 / MS-2 — the low mist's density and its burn-off shares: `land`
 * multiplies the mist top's inland share, `sea` its share over water and
 * the waterline (GpuFrameState resolveMist -> u_mistBurn). At `look` 0 (or
 * at night) land = sea = 1 and the density is MS-1's. Date, clock, weather
 * and seed only.
 */
export function mistBurnFor(atmosphere, look = lookStrength('ms2')) {
    const weather = normalizeWeather(atmosphere);
    const banks = weather && weather.intensity > 0
        ? clamp(fogBankIntensity(weather, weatherLegibilityGate(weather, atmosphere)) * seaFretMistShare(weather), 0, 1)
        : 0;
    const progress = clamp(Number(atmosphere?.phaseProgress) || 0, 0, 1);
    const phase = atmosphere?.phase;
    const riseAndFall = phase === 'dawn' ? Math.sin(progress * Math.PI) * DAWN_MIST_SHARE : 0;
    const quantize = value => Math.round(clamp(value, 0, 1) * FOG_BUCKETS) / FOG_BUCKETS;
    const s = clamp(Number(look) || 0, 0, 1);
    if (!(s > 0)) return { density: quantize(Math.max(banks, riseAndFall)), land: 1, sea: 1, burn: 0 };
    const solar = atmosphere?.solar || {};
    const elevation = Number(solar.elevationDeg);
    const minute = Number(atmosphere?.clock?.minuteOfDay);
    const noon = Number(solar.solarNoonMinute);
    const morning = Number.isFinite(minute) && Number.isFinite(noon) ? minute < noon : phase === 'dawn';
    // The burn completes at MIST_BURN.fullDeg, or at the day's own noon
    // elevation where the sun never climbs that high (a high-latitude
    // winter), so the held dawn mist is gone by solar noon, never cut there.
    const noonDeg = Number(solar.noonElevationDeg);
    const fullDeg = Math.max(MIST_BURN.startDeg + 1, Math.min(MIST_BURN.fullDeg, Number.isFinite(noonDeg) ? noonDeg : MIST_BURN.fullDeg));
    const burn = Number.isFinite(elevation)
        ? Math.round(clamp((elevation - MIST_BURN.startDeg) / (fullDeg - MIST_BURN.startDeg), 0, 1) * MIST_BURN.steps) / MIST_BURN.steps
        : 0;
    // The dawn mist rises with the dawn phase, then holds until it burns off
    // (fully burnt by solar noon, so the hold ending there changes nothing).
    const held = phase === 'dawn' ? (progress < 0.5 ? Math.sin(progress * Math.PI) : 1) : (phase === 'day' && morning ? 1 : 0);
    const dawn = riseAndFall + (held * DAWN_MIST_SHARE - riseAndFall) * s;
    const landBurn = clamp(burn * 2, 0, 1);
    const seaBurn = clamp((burn - 0.5) * 2, 0, 1);
    // Each source lays its own top over land and over water; the higher wins
    // (no switch between them, so neither a thin bank nor rising fog steps
    // the whole layer in or out). The banks keep the water and thin over
    // land to fogLandKeep; the dawn mist burns off land first, water last.
    // The weather's banks in their own eighths (fog weather as before).
    const bankTop = quantize(banks);
    const bankLand = bankTop * (1 - s * (1 - MIST_BURN.fogLandKeep) * landBurn);
    const dawnLand = dawn * (1 - s * landBurn);
    const dawnSea = dawn * (1 - s * seaBurn);
    // NE v0.67.1 M — clear/partly-cloudy night radiation mist over water only
    // (land 0.08, sea 1.0), easing in/out across the first/last 15 % of night.
    const nightAir = phase === 'night' && (!weather || weather.type === 'clear' || weather.type === 'partly-cloudy');
    const nightEase = nightAir ? Math.min(clamp(progress / 0.15, 0, 1), clamp((1 - progress) / 0.15, 0, 1)) : 0;
    const nightSea = nightAir ? NIGHT_MIST_SHARE * nightEase * s : 0;
    const nightLand = nightSea * NIGHT_MIST_LAND_SHARE;
    const landTop = Math.max(bankLand, dawnLand, nightLand);
    const seaTop = Math.max(bankTop, dawnSea, nightSea);
    // The dawn mist's rise and burn move in MIST_BURN.steps.
    const density = Math.round(clamp(Math.max(landTop, seaTop), 0, 1) * MIST_BURN.steps) / MIST_BURN.steps;
    if (!(density > 0)) return { density: 0, land: 1, sea: 1, burn };
    const step = value => Math.round(clamp(value, 0, 1) * MIST_BURN.steps) / MIST_BURN.steps;
    return { density, land: step(landTop / density), sea: step(seaTop / density), burn };
}

// 0.10 — lightning. One schedule on the one motion clock drives the bolt
// here and the flash exposure both backends apply (C4 stepped quanta: a
// peak, four decaying steps, a re-strike at 470 ms). `stage` 1 shows the
// first bolt, 2 the re-strike; 0 is afterglow only.
const STRIKE_CYCLE_MS = 7200;
const FLASH_STEPS = Object.freeze([
    Object.freeze({ at: 0, scalar: 0.30, stage: 1 }),
    Object.freeze({ at: 83, scalar: 0.18, stage: 1 }),
    Object.freeze({ at: 166, scalar: 0.12, stage: 1 }),
    Object.freeze({ at: 250, scalar: 0.07, stage: 0 }),
    Object.freeze({ at: 333, scalar: 0.035, stage: 0 }),
    Object.freeze({ at: 470, scalar: 0.16, stage: 2 }),
    Object.freeze({ at: 553, scalar: 0.07, stage: 0 }),
    Object.freeze({ at: 636, scalar: 0.035, stage: 0 }),
    Object.freeze({ at: 720, scalar: 0, stage: 0 }),
]);
// The flash is an exposure step: every world and backdrop pixel is multiplied
// by (1 + scalar × gain × tint); the tint is a cool, slightly blue white.
// Gains are capped by 0.10's "peak luma ≤ the old flash" (the HEAD source-over
// diagonal veil, alpha 0.18 × intensity × legibility): a multiply lifts the
// brightest pixels most, and at night those are the lamp pools, so the night
// gain sits below the day one (measured at storm peaks at 5120×1440,
// 2560×1440 and 1512×982 DPR 2, both backends: frame mean and p99 luma stay
// under the old flash's; p99 at DPR 2 is the binding case).
const FLASH_GAIN_DAY = 0.27;
const FLASH_GAIN_NIGHT = 0.18;
const FLASH_TINT = Object.freeze([0.9, 0.97, 1.12]);
const BOLT_CORE = '#f4f8ff';
const BOLT_HALO = '#9fb8ff';
const BOLT_SPLASH = '#dfe9ff';
// Endpoint candidates tried per strike; a bolt that finds no open sea (or
// sky) is not drawn: the flash still lights the frame.
const BOLT_CANDIDATES = 24;
// The water mask is sampled at quarter resolution around each candidate: the
// endpoint and its splash ring must all be open sea.
const BOLT_MASK_STEP = 4;

export class WeatherRenderer {
    constructor({ assets = null } = {}) {
        this.assets = assets;
        this.sceneContext = null;
        this.elapsedMs = 0;
        this._rainTravel = { t: 0, x: 0, y: 0 };
        this._windTravel = { t: 0, x: 0 };
        this._curtainPaths = [];
        this._curtainCursor = 0;
        this._curtainWarming = false;
        this._lastSplashStamp = 0;
        this._splashStampSeed = 0;
        this._splashes = [];
        this._puddleRings = [];
        this._puddleRingAccum = 0;
        this._puddleRingSeed = 0;
        this._lastFrameDt = 16;
        this._lightningSheen = 0;
        this._lightGrade = null;
        this._washTile = null;
        this._washPattern = null;
        this._washKey = '';
        this._washColors = null;
        this._fogVariants = null;
        this._bolt = null;
        this._allowEmbellishment = true;
    }

    /**
     * W2-B (§4.11) — read-only lightning sheen scalar: 1 during the 83 ms
     * storm flash peak when motion is enabled, 0 otherwise / reduced motion.
     */
    get lightningSheen() {
        return this._lightningSheen;
    }

    setAssets(assets) {
        this.assets = assets || null;
    }

    // `{ camera, openGroundTiles }` — the camera phases every cell to the
    // world's art-pixel grid and anchors the world-locked layers (fog banks,
    // splashes, the lightning endpoint); `openGroundTiles()` lists the open
    // ground rain may splash on.
    setSceneContext(context) {
        this.sceneContext = context || null;
    }

    // `timeMs`: the MotionClock time (frozen under reduced motion). `strike`:
    // this frame's `stormStrikeAt` result (the same one the flash exposure
    // used). `seaAt(worldX, worldY)`: true on open sea, where a bolt may land.
    drawForeground(ctx, {
        canvas = ctx?.canvas,
        atmosphere = null,
        dt = 16,
        timeMs = 0,
        strike = null,
        seaAt = null,
        profileMark = null,
        // RN-1 — the share of the rain streaks and splashes the GPU world drew
        // this frame (`gpuRainField`); the overlay draws the rest.
        gpuRainShare = 0,
    } = {}) {
        if (!ctx || !canvas || !canvas.width || !canvas.height) return;

        this._lightningSheen = 0;
        const weather = normalizeWeather(atmosphere);
        if (!weather) return;
        this._lightGrade = atmosphere?.lightGrade || null;

        const precipitation = clamp(weather.precipitation, 0, 1);
        const fog = clamp(weather.fog, 0, 1);
        const cloudCover = clamp(weather.cloudCover, 0, 1);
        const legibility = weatherLegibilityGate(weather, atmosphere);
        const hasForegroundWeather = weather.intensity > 0
            && (!CLEAR_TYPES.has(weather.type) || precipitation > RAIN_START_PRECIPITATION || fog > 0.04 || cloudCover > 0.72);
        if (!hasForegroundWeather) return;

        const particleEnabled = atmosphere?.motion?.particleEnabled !== false;
        this._lightningSheen = lightningSheenFor(strike, particleEnabled ? 1 : 0);
        const level = weatherPressureLevel(atmosphere, !particleEnabled, {
            zoom: this.sceneContext?.camera?.zoom,
            width: canvas.width,
            height: canvas.height,
        });
        this._allowEmbellishment = weatherEmbellishmentAllowed(level);
        const frameDt = particleEnabled ? Math.max(0, Math.min(MAX_FRAME_DT, Number(dt) || 0)) : 0;
        this._lastFrameDt = frameDt;
        if (particleEnabled) {
            this.elapsedMs += frameDt;
        }

        const seed = seedFromAtmosphere(atmosphere, weather);
        const phaseMs = particleEnabled ? this.elapsedMs : 0;

        ctx.save();
        ctx.globalCompositeOperation = 'source-over';
        const washBudget = Math.min(1, 0.72 + (1 - fog) * 0.18) * legibility.wash;
        // L1-1 — once the grade owns the darkness (its weather row already
        // dims a storm night), the darkening washes spend half their alpha at
        // full night, so the overlay does not darken the same sky twice. The
        // fog wash lightens and keeps its budget.
        const darkWashBudget = washBudget * (1 - 0.5 * gradeNightOf(this._lightGrade));

        const overcastIntensity = weather.type === 'overcast' || cloudCover > 0.72
            ? Math.max(weather.intensity * 0.72, cloudCover * 0.54) * darkWashBudget
            : 0;
        const fogIntensity = fogWashIntensity(weather, legibility);
        // The first rain falls here; the sea's forecast squall (CoastBake
        // openSeaSquall) arrives before this same threshold.
        const rainActive = RAIN_TYPES.has(weather.type) || precipitation > RAIN_START_PRECIPITATION;
        const rainOvercastIntensity = rainActive
            ? Math.min(
                1,
                Math.max(cloudCover, weather.intensity)
                    * (weather.type === 'storm' ? 0.56 : 0.42),
            ) * darkWashBudget
            : 0;
        this._drawWeatherWash(
            ctx,
            canvas,
            overcastIntensity,
            fogIntensity * washBudget,
            rainOvercastIntensity,
            overcastPearlShare(weather),
        );
        profileMark?.('weather-wash');

        // The fog banks themselves lie on the ground plane, under the bodies
        // (`groundFogLayer`, drawn by the frame's ground pass). MS-1 (look
        // `ms1` > 0) retires the banks, the ground haze and the scene veil on
        // the GPU paths but keeps this wash: it is the overlay's stepped
        // distance veil, shared with Canvas, under the labels and marks.

        if (rainActive) {
            const storm = weather.type === 'storm';
            const rainIntensity = Math.max(precipitation, weather.intensity * (storm ? 0.86 : 0.72)) * legibility.rain;
            if (frozenPrecipitation(atmosphere)) {
                this._puddleRings.length = 0;
                this._puddleRingAccum = 0;
                this._drawSnow(ctx, canvas, { ...weather, intensity: rainIntensity }, phaseMs, seed, particleEnabled);
            } else {
                this._drawRain(ctx, canvas, { ...weather, intensity: rainIntensity }, phaseMs, seed, particleEnabled, timeMs, gpuRainShare, frameDt, atmosphere);
            }
        }
        // Reduced motion: `stormStrikeAt` never strikes, so no bolt and no flash.
        if (strike?.active && strike.stage > 0) this._drawLightningBolt(ctx, canvas, strike, seaAt);
        profileMark?.('weather-precipitation');

        ctx.restore();
    }

    draw(ctx, options = {}) {
        this.drawForeground(ctx, options);
    }

    dispose() {
        this.elapsedMs = 0;
        this._rainTravel = { t: 0, x: 0, y: 0 };
        this._windTravel = { t: 0, x: 0 };
        this._curtainPaths = [];
        this._curtainCursor = 0;
        this._curtainWarming = false;
        this._lastSplashStamp = 0;
        this._splashStampSeed = 0;
        this._splashes.length = 0;
        this._puddleRings.length = 0;
        this._puddleRingAccum = 0;
        this._puddleRingSeed = 0;
        this._lastFrameDt = 16;
        this._lightningSheen = 0;
        this.sceneContext = null;
        const fogTiles = Object.values(this._fogVariants || {}).flatMap(variant => [variant.canvas, variant.waterCanvas, variant.waterDeltaCanvas]);
        for (const tile of [this._washTile, ...fogTiles]) {
            if (!tile) continue;
            tile.width = 0;
            tile.height = 0;
        }
        this._washTile = null;
        this._washPattern = null;
        this._washKey = '';
        this._washColors = null;
        this._fogVariants = null;
        this._bolt = null;
    }

    // 0.10 — the overcast darkening and fog lightening washes vary only with
    // screen height. Each is cut into flat courses of WASH_COURSE_ALPHA with a
    // 4x4 ordered dither at the seams, composited once into a 4-cell-wide
    // tile (one texel per art pixel) and laid over the frame as a pattern on
    // the art-pixel grid: one fill, rebaked only when a bucketed intensity,
    // the cell, the height or the grade course changes. No gradient anywhere.
    _drawWeatherWash(ctx, canvas, overcastIntensity, fogIntensity, rainOvercastIntensity = 0, pearlShare = 0) {
        const overcast = washBucket(overcastIntensity);
        const fog = washBucket(fogIntensity);
        const rain = washBucket(rainOvercastIntensity);
        if (!overcast && !fog && !rain) return;
        if (typeof document === 'undefined') return;
        const { cell, ox, oy } = this._artGrid();
        const rows = Math.ceil(canvas.height / cell) + 2;
        const graded = this._gradedWashColors();
        const pearl = washBucket(pearlShare);
        const key = `${rows}|${overcast}|${fog}|${rain}|${pearl}|${graded.key}`;
        if (key !== this._washKey || !this._washPattern) {
            const tile = this._washTile || document.createElement('canvas');
            tile.width = 4;
            tile.height = rows;
            const tctx = tile.getContext('2d');
            const image = tctx.createImageData(4, rows);
            const layers = [];
            // LA-5 — the overcast (and drizzle) veil, toward the pearl.
            const veil = pearl
                ? graded.overcast.map((channel, index) => channel + (graded.pearl[index] - channel) * (pearl / WASH_BUCKETS))
                : graded.overcast;
            if (overcast) layers.push({ stops: OVERCAST_WASH, alpha: (overcast / WASH_BUCKETS) * 0.14, rgb: veil });
            if (fog) layers.push({ stops: FOG_WASH, alpha: (fog / WASH_BUCKETS) * 0.12, rgb: graded.fog });
            if (rain) layers.push({ stops: OVERCAST_WASH, alpha: (rain / WASH_BUCKETS) * 0.14, rgb: veil });
            for (let y = 0; y < rows; y++) {
                const t = rows > 1 ? y / (rows - 1) : 1;
                for (let x = 0; x < 4; x++) {
                    const order = BAYER4[(y % 4) * 4 + x] / 16;
                    let r = 0;
                    let g = 0;
                    let b = 0;
                    let a = 0;
                    for (const layer of layers) {
                        // Flat courses; the ordered dither only mixes two
                        // neighbouring courses in a narrow band at each seam.
                        const raw = layer.alpha * washProfile(layer.stops, t);
                        const la = Math.floor(raw / WASH_COURSE_ALPHA + (order - 0.5) * WASH_SEAM + 0.5) * WASH_COURSE_ALPHA;
                        if (la <= 0) continue;
                        // Premultiplied source-over.
                        r = layer.rgb[0] * la + r * (1 - la);
                        g = layer.rgb[1] * la + g * (1 - la);
                        b = layer.rgb[2] * la + b * (1 - la);
                        a = la + a * (1 - la);
                    }
                    if (a <= 0) continue;
                    const offset = (y * 4 + x) * 4;
                    image.data[offset] = Math.round(r / a);
                    image.data[offset + 1] = Math.round(g / a);
                    image.data[offset + 2] = Math.round(b / a);
                    image.data[offset + 3] = Math.round(a * 255);
                }
            }
            tctx.putImageData(image, 0, 0);
            this._washTile = tile;
            this._washPattern = ctx.createPattern(tile, 'repeat-x');
            this._washKey = key;
        }
        const pattern = this._washPattern;
        if (!pattern) return;
        pattern.setTransform?.(new DOMMatrix([cell, 0, 0, cell, ox - cell, oy - cell]));
        ctx.save();
        ctx.imageSmoothingEnabled = false;
        ctx.fillStyle = pattern;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.restore();
    }

    // The overlay is ungraded on both backends, so the wash and fog colours
    // take the C2 grade here (a fog at night is a dim blue-grey, not white).
    // W2-B (§4.11): fog takes its hue from the graded sky/haze (capped at
    // S <= 0.18) at the legacy graded luma, blending back to legacy at night
    // so night = 1 stays byte-identical to v0.67.1.
    _gradedWashColors() {
        const grade = this._lightGrade;
        const key = grade?.cacheKey || 'neutral';
        if (this._washColors?.key === key) return this._washColors;
        const toGraded = rgb => (grade
            ? applyGradeToRgb(rgb.map(channel => channel / 255), grade).map(channel => Math.round(clamp(channel, 0, 1) * 255))
            : rgb.slice());
        let fog;
        if (grade) {
            const legacy01 = applyGradeToRgb(FOG_WASH_RGB.map(channel => channel / 255), grade);
            if (grade.horizonHaze && grade.skyHorizon) {
                const sky = capSaturation(
                    mix3(hexToRgb01(grade.horizonHaze), hexToRgb01(grade.skyHorizon), 0.35),
                    0.18,
                );
                const scale = lumaOf(legacy01) / Math.max(1e-4, lumaOf(sky));
                const tinted = sky.map(channel => channel * scale);
                const fog01 = mix3(tinted, legacy01, gradeNightOf(grade));
                fog = fog01.map(channel => Math.round(clamp(channel, 0, 1) * 255));
            } else {
                fog = legacy01.map(channel => Math.round(clamp(channel, 0, 1) * 255));
            }
        } else {
            fog = FOG_WASH_RGB.slice();
        }
        this._washColors = {
            key,
            overcast: toGraded(OVERCAST_WASH_RGB),
            pearl: toGraded(OVERCAST_PEARL_RGB),
            fog,
        };
        return this._washColors;
    }

    // 0.10 — this frame's fog banks for the ground pass, or null: the baked
    // three-course tile and the world origin of its lattice (period `width` ×
    // `height` world px, `texel` world px per texel), drifting with the
    // cloud-course drift (the one wind; fog blows at 0.1, so the banks barely
    // creep; reduced motion holds them). The frame renderer lays it on the
    // ground below the sea horizon, under every body, building and tree. The
    // tile is FOG_COLOR as-is (both backends grade the world downstream).
    // `landShare` is the LA-7 sea fret's share over land (1 = even banks).
    // W2-B (§4.10–4.11): top course takes a dawn rose-gold crest when dawn
    // share > 0; water density is boosted ×1.35 (capped at FOG_BUCKETS), with
    // safe ×1.0 fallback when no coast field is bound. W2-Fix-B: the boost
    // rides `waterDeltaCanvas` (null when unbound or when ×1.35 lifts no
    // bucket), which the ground pass lays over the coast `water` cells only.
    groundFogLayer({ atmosphere = null, viewport = null, timeMs = null, waterFields = null } = {}) {
        const weather = normalizeWeather(atmosphere);
        if (!weather || !(weather.intensity > 0) || typeof document === 'undefined') return null;
        const reduced = atmosphere?.motion?.particleEnabled === false;
        const level = weatherPressureLevel(atmosphere, reduced, {
            zoom: this.sceneContext?.camera?.zoom,
            width: viewport?.width,
            height: viewport?.height,
        });
        if (!weatherEmbellishmentAllowed(level)) return null;
        const legibility = weatherLegibilityGate(weather, atmosphere);
        const rawStrength = clamp(fogBankIntensity(weather, legibility) * seaFretMistShare(weather), 0, 1);
        const strength = Math.round(rawStrength * FOG_BUCKETS);
        if (strength <= 0) return null;
        const waterStrength = Math.min(FOG_BUCKETS, Math.round(clamp(rawStrength * FOG_WATER_DENSITY_BOOST, 0, 1) * FOG_BUCKETS));
        const dawnShare = Math.round(dawnMistShareOf(atmosphere) * 8) / 8;
        const skyHorizonHex = atmosphere?.lightGrade?.skyHorizon || atmosphere?.sky?.palette?.horizon || null;
        const topCourseRgb = dawnShare > 0 && skyHorizonHex
            ? mix3(FOG_COLOR, hexToRgb01(skyHorizonHex).map(c => c * 255), DAWN_MIST_CREST_MIX * dawnShare).map(c => Math.round(clamp(c, 0, 255)))
            : FOG_COLOR;
        const crestSuffix = dawnShare > 0 && skyHorizonHex ? `-d${Math.round(dawnShare * 8)}-${topCourseRgb.join(',')}` : '';
        const key = `ground-fog-${strength}${crestSuffix}`;
        const waterKey = `ground-fog-${waterStrength}${crestSuffix}`;
        const variants = this._fogVariants ||= {};
        const variant = variants.plain ||= {
            canvas: null,
            waterCanvas: null,
            waterDeltaCanvas: null,
            waterKey: '',
            layer: {
                canvas: null,
                waterCanvas: null,
                waterDeltaCanvas: null,
                waterKey: '',
                key: '',
                x: 0,
                y: 0,
                width: FOG_TILE_W,
                height: FOG_TILE_H,
                texel: FOG_TEXEL,
                top: OCEAN_HORIZON_WORLD_Y,
            },
        };
        if (variant.layer.key !== key || !variant.canvas) {
            variant.canvas = bakeFogBankTile(variant.canvas, strength / FOG_BUCKETS, FOG_COLOR, topCourseRgb);
        }
        const fields = waterFields || this.sceneContext?.waterFields?.() || this.sceneContext?.coastField || null;
        // W2-Fix-B — the boosted water banks and their delta over the land
        // banks (what the ground pass lays over the water cells), baked
        // only while a coast field is bound and the boost lifts a bucket.
        let waterCanvas = null;
        let waterDeltaCanvas = null;
        const deltaKey = `${key}>${waterKey}`;
        if (fields?.coastField && waterStrength > strength) {
            if (variant.waterKey !== deltaKey || !variant.waterCanvas || !variant.waterDeltaCanvas) {
                variant.waterCanvas = bakeFogBankTile(variant.waterCanvas, waterStrength / FOG_BUCKETS, FOG_COLOR, topCourseRgb);
                variant.waterDeltaCanvas = bakeFogWaterDeltaTile(variant.waterDeltaCanvas, strength / FOG_BUCKETS, waterStrength / FOG_BUCKETS, FOG_COLOR, topCourseRgb);
                variant.waterKey = deltaKey;
            }
            waterCanvas = variant.waterCanvas;
            waterDeltaCanvas = variant.waterDeltaCanvas;
        }
        const drift = cloudCourseDrift(reduced ? null : timeMs, weather);
        const layer = variant.layer;
        layer.canvas = variant.canvas;
        layer.waterCanvas = waterCanvas;
        layer.waterDeltaCanvas = waterDeltaCanvas;
        layer.waterKey = waterDeltaCanvas ? deltaKey : '';
        layer.key = key;
        layer.x = Math.round(drift.x);
        layer.y = Math.round(drift.y);
        layer.landShare = seaFretLandShare();
        layer.landStrength = strength / FOG_BUCKETS;
        layer.waterStrength = fields?.coastField ? waterStrength / FOG_BUCKETS : strength / FOG_BUCKETS;
        layer.waterDensityBoost = FOG_WATER_DENSITY_BOOST;
        layer.dawnCrestRgb = topCourseRgb;
        return layer;
    }

    // Integrate once per frame. Changes in wind or intensity affect only the
    // next step, even after hours of continuous precipitation.
    _travelAt(motion, phaseMs, wind, speed = 1) {
        const dt = phaseMs - motion.t;
        motion.t = phaseMs;
        motion.x += dt * wind * speed;
        if (motion.y != null) motion.y += dt * speed;
        return motion.x;
    }

    _drawRain(ctx, canvas, weather, phaseMs, seed, particleEnabled, timeMs = 0, gpuShare = 0, frameDt = this._lastFrameDt, atmosphere = null) {
        const intensity = clamp(weather.intensity, 0, 1);
        const storm = weather.type === 'storm';
        const grid = this._artGrid();
        const areaScale = (canvas.width * canvas.height) / RAIN_REFERENCE_AREA;
        let count = Math.round((storm ? STORM_STREAKS : RAIN_STREAKS) * areaScale * (0.45 + intensity * 0.55) * rainZoomGain(grid.zoom));
        if (!particleEnabled) count = Math.round(count * 0.5);
        if (!this._allowEmbellishment) count = Math.round(count * 0.62);
        // RN-1 — the GPU world draws `gpuShare` of the field in the world.
        const overlayShare = gpuShare > 0 ? clamp(1 - gpuShare, 0, 1) : 1;
        if (overlayShare < 1) count = Math.round(count * overlayShare);

        // C-W3 — the rain leans with the one wind: the streak slope reads the
        // gust at the view centre (stepped, so the whole field leans harder
        // while a gust passes), the sideways drift the knot wind (a drift
        // that followed the gust would jump the streaks).
        const drift = baseWindX(weather);
        // Reduced motion holds one lean (the gust field at time 0), so the
        // static streak frame never shifts as gusts pass.
        const lean = this._viewWind(canvas, particleEnabled ? timeMs : 0, weather);
        const pad = 48;
        const travel = canvas.height + pad * 2;
        const speed = particleEnabled ? (0.42 + intensity * 0.34) : 0;
        const sideways = particleEnabled ? this._travelAt(this._rainTravel, phaseMs, drift, speed) : 0;
        const fall = particleEnabled ? this._rainTravel.y : 0;
        // The overlay is ungraded: rain at night keeps the hue and gives up
        // some value so it never outshines the lamps.
        const night = clamp(Number(this._lightGrade?.night) || 0, 0, 1);
        const alphaScale = (0.8 + intensity * 0.2) * (1 - night * 0.4);

        ctx.save();
        for (let i = 0; i < RAIN_LAYERS.length; i++) {
            if (!particleEnabled && i !== 1) continue;
            const layer = RAIN_LAYERS[i];
            const layerCount = particleEnabled ? Math.round(count * layer.frac) : count;
            if (layerCount <= 0) continue;
            this._drawRainStreakLayer(ctx, canvas, grid, {
                count: layerCount,
                rectBudget: storm && overlayShare === 1
                    ? (particleEnabled ? STORM_RECT_BUDGETS[i] : STORM_RECT_LIMIT)
                    : Infinity,
                seed,
                sideways: sideways * layer.windMul * layer.speedMul * 0.34,
                lean: lean * layer.windMul,
                pad,
                travel,
                fall: fall * layer.speedMul,
                layer,
                alpha: layer.alpha * alphaScale,
            });
        }
        ctx.restore();

        // Storm fronts: wind-sheared parallelogram sheets of heavier air
        // drifting on the wind, only in heavy storms and only with motion (the
        // caller gates the flash the same way). `intensity` is already
        // legibility-gated, so a pressured scene drops below the threshold and
        // keeps its labels.
        if (this._allowEmbellishment && storm && intensity > 0.7 && particleEnabled) {
            this._drawRainCurtains(ctx, canvas, { intensity, windX: drift, lean, phaseMs, seed });
        }

        if (this._allowEmbellishment && (weather.precipitation > SPLASH_PRECIP_THRESHOLD || intensity > SPLASH_PRECIP_THRESHOLD)) {
            this._drawRainSplashes(ctx, grid, {
                intensity,
                precipitation: clamp(weather.precipitation, 0, 1),
                particleEnabled,
                seed,
                alphaScale,
                overlayShare,
                frameDt,
                atmosphere,
            });
        } else if (!particleEnabled) {
            this._puddleRings.length = 0;
            this._puddleRingAccum = 0;
        }
    }

    // The world's art-pixel grid on screen (CSS px): one cell per art pixel,
    // phased to the camera so weather cells line up with the world's texels.
    _artGrid() {
        const camera = this.sceneContext?.camera || null;
        const zoom = Math.max(0.1, Number(camera?.zoom) || 1);
        const cell = Math.max(1, Math.round(zoom));
        const ox = mod(Number(camera?.renderOffsetX) || 0, cell);
        const oy = mod(Number(camera?.renderOffsetY) || 0, cell);
        return { camera, zoom, cell, ox, oy };
    }

    // `windAt` under the middle of the view (screen-space layers lean as one).
    _viewWind(canvas, timeMs, weather) {
        const camera = this.sceneContext?.camera;
        if (!camera?.screenToWorld) return baseWindX(weather);
        const centre = camera.screenToWorld(canvas.width / 2, canvas.height / 2);
        return windAt(centre.x, centre.y, timeMs, weather, (this._windScratch ||= { x: 0, gust: 0 })).x;
    }

    // One parallax layer: seeded streaks falling on the layer's own offset,
    // each a run of whole cells that steps one cell sideways per 1/|lean|
    // cells down. All cells go into one path, filled once.
    _drawRainStreakLayer(ctx, canvas, grid, { count, seed, sideways, lean: wind, pad, travel, fall, layer, alpha, rectBudget = STORM_RECT_LIMIT }) {
        const { cell, ox, oy } = grid;
        const xSpan = canvas.width + pad * 2;
        const [minCells, maxCells] = layer.cells;
        const lean = clamp(wind * 0.8, -1.5, 1.5);
        ctx.globalAlpha = clamp(alpha, 0, 1);
        ctx.fillStyle = layer.color;
        ctx.beginPath();
        for (let i = 0; i < count; i++) {
            const s = i + layer.saltOffset;
            const cells = minCells + Math.floor(random01(seed, s + 17) * (maxCells - minCells + 1));
            // Reserve a complete streak. A solid run changes column at most
            // once per row, and every change starts one more rectangle.
            const runs = layer.dashed ? Math.ceil(cells / 2)
                : Math.min(cells, 1 + Math.abs(Math.round((cells - 1) * lean)));
            if (rectBudget < runs) break;
            rectBudget -= runs;
            const y = ((random01(seed, s + 211) * travel + fall) % travel) - pad;
            const rawX = random01(seed, s + 101) * xSpan - pad + sideways;
            const x = wrap(rawX, -pad, canvas.width + pad);
            const headX = ox + Math.floor((x - ox) / cell) * cell;
            const headY = oy + Math.floor((y - oy) / cell) * cell;
            if (layer.dashed) {
                for (let k = 0; k < cells; k += 2) {
                    ctx.rect(headX + Math.round(k * lean) * cell, headY + k * cell, cell, cell);
                }
                continue;
            }
            let start = 0;
            let column = 0;
            for (let k = 1; k <= cells; k++) {
                const next = Math.round(k * lean);
                if (next === column && k !== cells) continue;
                ctx.rect(headX + column * cell, headY + start * cell, cell, (k - start) * cell);
                column = next;
                start = k;
            }
        }
        ctx.fill();
        ctx.globalAlpha = 1;
    }

    // Winter precipitation (C-05 / V4): world-anchored drifting flakes on a
    // fixed 512×512 world-space tile lattice (zoom-invariant, 30 fps vertical
    // fall + 8 Hz horizontal sway) distributed across all visible tiles in
    // golden-ratio round-robin order so wide viewports (5120×1440) keep even
    // full-height coverage within the documented 24–420 flake cap, with a 2×1
    // C1 cool-slate underside rim (`WEATHER_SNOW_COLORS.shadow`) under 2×2
    // flakes. Reduced motion snaps to a frozen half-count world field.
    _drawSnow(ctx, canvas, weather, phaseMs, seed, particleEnabled) {
        const intensity = clamp(weather.intensity, 0, 1);
        const area = canvas.width * canvas.height;
        const density = weather.type === 'storm' ? 1.18 : 1;
        const animatedScale = particleEnabled ? 1 : 0.5;
        const maxFlakes = Math.max(1, Math.round(SNOW_MAX_FLAKES * animatedScale));
        const minFlakes = Math.max(1, Math.round(SNOW_MIN_FLAKES * animatedScale));
        const targetCount = Math.min(
            maxFlakes,
            Math.max(
                minFlakes,
                Math.floor((area / (SNOW_AREA_DENSITY * 1.4)) * (0.35 + intensity * 0.85) * density * animatedScale),
            ),
        );
        const alpha = Math.min(0.7, (particleEnabled ? 0.42 : 0.3) + intensity * 0.28);
        const { camera, zoom, cell, ox, oy } = this._artGrid();
        const worldLocked = Boolean(camera?.worldToScreen && camera?.screenToWorld);
        const view = worldLocked
            ? this._visibleWorldRect(camera)
            : { left: 0, top: 0, right: canvas.width, bottom: canvas.height };
        const padW = worldLocked ? Math.ceil(24 / Math.max(0.25, zoom)) : 24;
        const windTravel = particleEnabled
            ? this._travelAt(this._windTravel, phaseMs, baseWindX(weather)) * SNOW_WIND_SLOPE : 0;
        const TILE = 512;
        // The fall is continuous (main's rule; flakes snap to the art grid),
        // the sway steps at 8 Hz.
        const fallMs = particleEnabled ? phaseMs : 0;
        const swayMs = particleEnabled ? Math.floor(phaseMs / 125) * 125 : 0;

        const cap = SNOW_MAX_FLAKES;
        if (!this._snowFlakeX || this._snowFlakeX.length < cap) {
            this._snowFlakeX = new Int32Array(cap);
            this._snowFlakeY = new Int32Array(cap);
            this._snowFlakeS = new Uint8Array(cap);
        }
        const flakeX = this._snowFlakeX;
        const flakeY = this._snowFlakeY;
        const flakeS = this._snowFlakeS;
        let drawn = 0;

        if (worldLocked) {
            const tx0 = Math.floor((view.left - padW) / TILE);
            const tx1 = Math.floor((view.right + padW) / TILE);
            const ty0 = Math.floor((view.top - padW) / TILE);
            const ty1 = Math.floor((view.bottom + padW) / TILE);
            const tilesX = Math.max(1, tx1 - tx0 + 1);
            const tilesY = Math.max(1, ty1 - ty0 + 1);
            const tileCount = tilesX * tilesY;
            const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
            let stride = Math.max(1, Math.round(tileCount * 0.6180339887));
            while (tileCount > 1 && gcd(stride, tileCount) !== 1) stride = (stride % (tileCount - 1)) + 1;
            // The screen-area target spread over the visible tiles, with room
            // for the flakes each tile places off screen, so the density on
            // screen holds at every zoom (a zoom-in adds flakes, never moves one).
            const tileLimit = Math.ceil(targetCount / tileCount) * 4 + 4;

            for (let i = 0; i < tileLimit && drawn < targetCount; i++) {
                for (let t = 0; t < tileCount && drawn < targetCount; t++) {
                    const slot = (t * stride) % tileCount;
                    const tx = tx0 + (slot % tilesX);
                    const ty = ty0 + Math.floor(slot / tilesX);
                    const tileSalt = (((tx * 73856093) ^ (ty * 19349663)) >>> 0) % 9973;
                    const k = tileSalt * 131 + i;
                    const xRand = random01(seed, k + 101);
                    const yRand = random01(seed, k + 211);
                    const fallSpeed = 0.045 + random01(seed, k + 331) * 0.045;
                    const size = random01(seed, k + 419) < 0.3 ? 1 : 2;
                    const fall = particleEnabled ? fallMs * fallSpeed : 0;
                    const swayPhase = random01(seed, k + 521) * Math.PI * 2;
                    const swayAmp = 3 + random01(seed, k + 617) * 4.5;
                    const sway = particleEnabled ? Math.sin(swayMs * 0.0016 + swayPhase) * swayAmp : 0;
                    const drift = windTravel * fallSpeed;
                    const wx = tx * TILE + mod(xRand * TILE + sway + drift, TILE);
                    const wy = ty * TILE + mod(yRand * TILE + fall, TILE);
                    const screen = camera.worldToScreen(wx, wy);
                    if (screen.x < -16 || screen.x > canvas.width + 16 || screen.y < -16 || screen.y > canvas.height + 16) continue;
                    flakeX[drawn] = ox + Math.round((screen.x - ox) / cell) * cell;
                    flakeY[drawn] = oy + Math.round((screen.y - oy) / cell) * cell;
                    flakeS[drawn] = size;
                    drawn++;
                }
            }
        } else {
            const spanW = canvas.width + 48;
            const spanH = canvas.height + 48;
            for (let i = 0; i < targetCount && drawn < cap; i++) {
                const fallSpeed = 0.06 + random01(seed, i + 331) * 0.06;
                const fall = particleEnabled ? fallMs * fallSpeed : 0;
                const sway = particleEnabled ? Math.sin(swayMs * 0.0016 + random01(seed, i + 521) * Math.PI * 2) * 5 : 0;
                const sx = -24 + mod(random01(seed, i + 101) * spanW + sway + windTravel * fallSpeed + 24, spanW);
                const sy = -24 + mod(random01(seed, i + 211) * spanH + fall + 24, spanH);
                flakeX[drawn] = ox + Math.round((sx - ox) / cell) * cell;
                flakeY[drawn] = oy + Math.round((sy - oy) / cell) * cell;
                flakeS[drawn] = random01(seed, i + 419) < 0.3 ? 1 : 2;
                drawn++;
            }
        }

        ctx.save();
        // 1) Cool-slate 2x1 underside shadow row under 2x2 flakes (C1 palette).
        ctx.fillStyle = WEATHER_SNOW_COLORS.shadow;
        ctx.globalAlpha = clamp(alpha * 0.42, 0, 1);
        ctx.beginPath();
        for (let i = 0; i < drawn; i++) {
            if (flakeS[i] === 2) ctx.rect(flakeX[i], flakeY[i] + 2 * cell, 2 * cell, cell);
        }
        ctx.fill();

        // 2) Crisp flake bodies.
        ctx.fillStyle = WEATHER_SNOW_COLORS.body;
        ctx.globalAlpha = clamp(alpha, 0, 1);
        ctx.beginPath();
        for (let i = 0; i < drawn; i++) {
            const s = flakeS[i] * cell;
            ctx.rect(flakeX[i], flakeY[i], s, s);
        }
        ctx.fill();
        ctx.restore();
    }

    // W2-B (§4.12) — 2–3 wind-sheared parallelogram sheets of heavier storm
    // air drifting on the wind. Each sheet shears with the streak `lean`
    // (`clamp(wind * 0.8, -1.5, 1.5)` cells per cell of fall), draws two flat
    // courses per cell-row (outer alpha * 0.5, inner core layered to alpha * 1)
    // with 2-cell 4×4 Bayer horizontal edges, a ragged cloud base
    // (`hash(columnCell) % 4` cells), and a 6-cell 50 % Bayer bottom splash
    // band. Zero full-height fillRect bars.
    _drawRainCurtains(ctx, canvas, { intensity, windX, lean = null, phaseMs, seed }) {
        const count = intensity > 0.86 ? 3 : 2;
        // L1-1 — the curtains darken; like the washes they spend half their
        // alpha at full night.
        const baseAlpha = Math.min(0.1, 0.04 + (intensity - 0.7) * 0.2) * (1 - 0.5 * gradeNightOf(this._lightGrade));
        if (baseAlpha <= 0.005) return;
        const span = canvas.width + canvas.width * 0.6;
        const drift = clamp(Number(windX) || 0, -1.4, 1.4);
        const wind = Number.isFinite(lean) ? lean : drift;
        const shear = Math.round(clamp(wind * 0.8, -1.5, 1.5) * 8) / 8;
        const windTravel = this._travelAt(this._windTravel, phaseMs, drift);
        const { cell } = this._artGrid();
        const totalRows = Math.ceil(canvas.height / cell);
        const screenCols = Math.ceil(canvas.width / cell);
        if (!(totalRows > 0) || !(screenCols > 0)) return;
        const bottomBandStart = Math.max(0, totalRows - 6);
        const retained = typeof Path2D === 'function';
        const key = `${seed}|${cell}|${totalRows}|${canvas.width}|${shear}`;
        // Each course is one Path2D. Rotate the first candidate so even
        // consecutive gusts give every sheet a turn. On cold start leave
        // a travel-only frame between courses as the front builds up.
        let rebuild = -1;
        if (retained && !this._curtainWarming) {
            for (let j = 0; j < count * 2; j++) {
                const slot = (this._curtainCursor + j) % (count * 2);
                if (this._curtainPaths[slot]?.key === key) continue;
                rebuild = slot;
                this._curtainCursor = slot + 1;
                break;
            }
        }
        this._curtainWarming = rebuild >= 0 && !this._curtainPaths[rebuild];

        ctx.save();
        ctx.fillStyle = 'rgb(18, 26, 38)';
        for (let i = 0; i < count; i++) {
            const curtainSeed = i * 311;
            const width = canvas.width * (0.32 + random01(seed, curtainSeed + 7) * 0.22);
            const speed = 0.018 + random01(seed, curtainSeed + 13) * 0.014;
            const phase = random01(seed, curtainSeed + 19);
            // Move with the wind; wrap across an extended span so a curtain
            // re-enters from the upwind edge.
            const travel = (windTravel * speed) + phase * span;
            const leftBase = Math.round((wrap(travel, -width, span) - width * 0.5) / cell) * cell;
            // Anchor mid-height to leftBase so strong wind shear stays framed.
            const anchor = Math.round(totalRows * 0.5 * shear) * cell;
            const leftCell = Math.round((leftBase - anchor) / cell);
            const alpha = baseAlpha * (0.7 + random01(seed, curtainSeed + 29) * 0.5);
            const outerCells = Math.max(4, Math.round(width / cell));
            const innerCells = Math.max(2, Math.round((width * 0.5) / cell));
            const innerOffsetCells = Math.round((outerCells - innerCells) / 2);

            const drawSheetCourse = (offsetCells, courseCells) => {
                // Retain the stepped sheet in local coordinates. A moving
                // curtain costs one translated fill per course, with no new
                // subpaths until the lean or viewport changes.
                const slot = i * 2 + Number(offsetCells > 0);
                const paint = cached => {
                    ctx.save();
                    // A queued path keeps its own mid-height anchor.
                    ctx.translate(leftBase - cached.anchor, 0);
                    ctx.fill(cached.path);
                    ctx.restore();
                };
                if (retained && slot !== rebuild) {
                    const cached = this._curtainPaths[slot];
                    if (cached) paint(cached);
                    return;
                }
                const path = retained ? new Path2D() : ctx;
                const origin = path === ctx ? leftCell : 0;
                const minCol = path === ctx ? 0 : -Infinity;
                const maxCol = path === ctx ? screenCols : Infinity;
                if (path === ctx) ctx.beginPath();
                for (let row = 0; row < totalRows; row++) {
                    const rowY = row * cell;
                    const rowShear = Math.round(row * shear);
                    const c0 = origin + offsetCells + rowShear;
                    const c1 = c0 + courseCells;
                    const visStart = Math.max(minCol, c0);
                    const visEnd = Math.min(maxCol, c1);
                    if (visStart >= visEnd) continue;
                    const bayerRow = (row & 3) * 4;
                    const isTopRagged = row < 4;
                    const isBottomMist = row >= bottomBandStart;

                    if (!isTopRagged && !isBottomMist) {
                        // Left 2-cell 4×4 Bayer feathered edge.
                        if (c0 >= minCol && c0 < maxCol && BAYER4[bayerRow + (c0 & 3)] < 5) {
                            path.rect(c0 * cell, rowY, cell, cell);
                        }
                        if (c0 + 1 >= minCol && c0 + 1 < maxCol && c0 + 1 < c1 - 2 && BAYER4[bayerRow + ((c0 + 1) & 3)] < 11) {
                            path.rect((c0 + 1) * cell, rowY, cell, cell);
                        }
                        // Solid interior strip for this row (height === cell).
                        const midStart = Math.max(minCol, c0 + 2);
                        const midEnd = Math.min(maxCol, c1 - 2);
                        if (midEnd > midStart) {
                            path.rect(midStart * cell, rowY, (midEnd - midStart) * cell, cell);
                        }
                        // Right 2-cell 4×4 Bayer feathered edge.
                        if (c1 - 2 >= minCol && c1 - 2 < maxCol && c1 - 2 >= c0 + 2 && BAYER4[bayerRow + ((c1 - 2) & 3)] < 11) {
                            path.rect((c1 - 2) * cell, rowY, cell, cell);
                        }
                        if (c1 - 1 >= minCol && c1 - 1 < maxCol && BAYER4[bayerRow + ((c1 - 1) & 3)] < 5) {
                            path.rect((c1 - 1) * cell, rowY, cell, cell);
                        }
                        continue;
                    }

                    // Top 4 ragged cloud-base rows and bottom 6 misty splash rows.
                    let runStart = null;
                    for (let col = visStart; col < visEnd; col++) {
                        let draw = true;
                        if (isTopRagged) {
                            const sheetCol = col - origin - rowShear;
                            const startRow = hashCurtainColumn(seed, curtainSeed, sheetCol) & 3;
                            if (row < startRow) draw = false;
                        }
                        if (draw) {
                            const b = BAYER4[bayerRow + (col & 3)];
                            const dEdge = Math.min(col - c0, c1 - 1 - col);
                            const edgeLimit = dEdge === 0 ? 5 : dEdge === 1 ? 11 : 16;
                            const limit = isBottomMist ? Math.min(edgeLimit, 8) : edgeLimit;
                            if (b >= limit) draw = false;
                        }
                        if (draw) {
                            if (runStart === null) runStart = col;
                        } else if (runStart !== null) {
                            path.rect(runStart * cell, rowY, (col - runStart) * cell, cell);
                            runStart = null;
                        }
                    }
                    if (runStart !== null) {
                        path.rect(runStart * cell, rowY, (visEnd - runStart) * cell, cell);
                    }
                }
                if (path === ctx) ctx.fill();
                else {
                    const cached = { key, path, anchor };
                    this._curtainPaths[slot] = cached;
                    paint(cached);
                }
            };

            ctx.globalAlpha = alpha * 0.5;
            drawSheetCourse(0, outerCells);
            drawSheetCourse(innerOffsetCells, innerCells);
        }
        ctx.restore();
    }

    // 6.7 — splashes land on open ground the viewer can see: tiles that are
    // walkable, dry, and not behind a building's opaque art (the overlay has
    // no depth). Each is a three-frame pixel crown in world-anchored cells, so
    // it pans with the ground. Water keeps its own rain ripples.
    // W2-B (§4.12) — active puddle sites also spawn 2-frame concentric rings.
    _drawRainSplashes(ctx, grid, {
        intensity,
        precipitation,
        particleEnabled,
        seed,
        alphaScale,
        overlayShare = 1,
        frameDt = this._lastFrameDt,
        atmosphere = null,
    }) {
        this._drawPuddleRings(ctx, grid, {
            precipitation,
            particleEnabled,
            seed,
            alphaScale,
            frameDt,
            atmosphere,
        });
        // Flat GPU rain reserves raised receivers for their projected Canvas crowns.
        const drawRaised = overlayShare < 1 && this.sceneContext?.gpuRainProjectsTerraces?.() === false;
        if (!(overlayShare > 0) && !drawRaised) return;
        const camera = grid.camera;
        const tiles = this.sceneContext?.openGroundTiles?.() || null;
        if (!camera?.worldToScreen || !camera?.screenToWorld || !tiles?.length) return;
        const view = this._visibleWorldRect(camera);
        const driveT = Math.min(1, Math.max(intensity, precipitation));
        const alpha = clamp((0.35 + driveT * 0.3) * alphaScale, 0, 1);

        if (!particleEnabled) {
            // Reduced motion: a static ring on a fixed share of the visible
            // open tiles, chosen by each tile's own hash so it never re-rolls.
            for (const tile of tiles) {
                const share = drawRaised && tile.supportH > 0 ? 1 : overlayShare;
                if (tile.seed >= SPLASH_STATIC_SHARE * share || !inRect(tile, view)) continue;
                this._stampSplash(ctx, grid, tile.x, tile.y, 2, alpha);
            }
            return;
        }

        const now = this.elapsedMs;
        if (now < this._lastSplashStamp) this._lastSplashStamp = now;
        if (now - this._lastSplashStamp >= SPLASH_STAMP_INTERVAL_MS) {
            this._lastSplashStamp = now;
            this._splashStampSeed = (this._splashStampSeed + 1) >>> 0;
            const visible = [];
            for (const tile of tiles) if (inRect(tile, view)) visible.push(tile);
            if (visible.length) {
                let count = Math.round(SPLASH_STAMP_MIN_COUNT + (SPLASH_STAMP_MAX_COUNT - SPLASH_STAMP_MIN_COUNT) * driveT);
                if (!drawRaised && overlayShare < 1) count = Math.round(count * overlayShare);
                const field = this.sceneContext?.groundWeatherField?.();
                const reach = rainReach(atmosphere?.weather);
                const stampSeed = (seed + Math.imul(this._splashStampSeed + 1, 0x85ebca6b)) >>> 0;
                for (let i = 0; i < count; i++) {
                    const tile = visible[Math.floor(random01(stampSeed, i + 11) * visible.length)];
                    if (drawRaised && !(tile.supportH > 0) && random01(stampSeed, i + 71) >= overlayShare) continue;
                    // Anywhere near the middle of the tile's diamond.
                    const u = random01(stampSeed, i + 29) - 0.5;
                    const v = random01(stampSeed, i + 53) - 0.5;
                    const x = Math.round(tile.x + (u - v) * TILE_WIDTH / 2 * 0.6);
                    const y = Math.round(tile.y + (u + v) * TILE_HEIGHT / 2 * 0.6);
                    if (rainReachesGround(field, x, y + (tile.supportH || 0), reach)) {
                        this._splashes.push({ x, y, born: now });
                    }
                }
            }
        }
        let next = 0;
        for (const splash of this._splashes) {
            const frame = Math.floor((now - splash.born) / SPLASH_FRAME_MS);
            if (frame < 0 || frame >= SPLASH_FRAMES.length) continue;
            this._splashes[next++] = splash;
            this._stampSplash(ctx, grid, splash.x, splash.y, frame, alpha);
        }
        this._splashes.length = next;
    }

    // W2-B (§4.12) — 2-frame concentric rain puddle rings on active visible
    // puddle sites from GroundWeatherField. Rate: `1.5 * precip` per second per
    // 10 visible sites, <= 1 active ring per site, 2 × 120 ms frames, coloured
    // from graded `skyHorizon` lifted 1 stop under `RECEIVER_LUMA_CEILING`.
    // Strictly off under reduced motion.
    _drawPuddleRings(ctx, grid, { precipitation, particleEnabled, seed, alphaScale = 1, frameDt = 16, atmosphere = null }) {
        if (!particleEnabled || !(precipitation > SPLASH_PRECIP_THRESHOLD)) {
            this._puddleRings.length = 0;
            this._puddleRingAccum = 0;
            return;
        }
        const camera = grid.camera;
        if (!camera?.worldToScreen || !camera?.screenToWorld) return;
        const sites = this._resolvePuddleSites();
        if (!sites || !sites.length) return;

        const now = this.elapsedMs;
        const totalLifeMs = PUDDLE_RING_FRAMES.length * PUDDLE_RING_FRAME_MS;

        const field = this.sceneContext?.groundWeatherField?.();
        const reach = rainReach(atmosphere?.weather);
        const rawPuddles = this.sceneContext?.puddleLevel?.() ?? atmosphere?.groundState?.puddles;
        const puddleLevel = Number.isFinite(Number(rawPuddles)) ? clamp(Number(rawPuddles), 0, 1) : 0;
        const exposed = site => puddleLevel > PUDDLE_LEVEL_EPSILON
            && !(site.threshold > puddleLevel) && rainReachesGround(field, site.x, site.y, reach);

        // Expire finished rings first and index currently occupied sites so
        // every site holds at most 1 active ring.
        const activeSites = new Set();
        let kept = 0;
        for (const ring of this._puddleRings) {
            const age = now - ring.born;
            if (age < 0 || age >= totalLifeMs || !exposed(ring.site)) continue;
            this._puddleRings[kept++] = ring;
            activeSites.add(ring.site);
        }
        this._puddleRings.length = kept;

        const view = this._visibleWorldRect(camera);
        // W2-Fix-B — rings ride the ground history's standing water: no level
        // (or a dry one) means no rings, matching the resident puddle courses
        // that draw nothing at `puddles <= 0.001`.
        const visible = [];
        for (const site of puddleLevel > PUDDLE_LEVEL_EPSILON ? sites : []) {
            if (!inRect(site, view) || !exposed(site)) continue;
            visible.push(site);
        }

        if (visible.length > 0 && frameDt > 0) {
            const ratePerSec = PUDDLE_RING_RATE_PER_10 * precipitation * (visible.length / 10);
            this._puddleRingAccum = Math.min(
                visible.length,
                this._puddleRingAccum + ratePerSec * (frameDt / 1000),
            );
            if (this._puddleRingAccum >= 1) {
                const free = [];
                for (const site of visible) {
                    if (!activeSites.has(site)) free.push(site);
                }
                while (this._puddleRingAccum >= 1 && free.length > 0) {
                    this._puddleRingSeed = (this._puddleRingSeed + 1) >>> 0;
                    const pickSeed = (seed + Math.imul(this._puddleRingSeed, 0x9e3779b1)) >>> 0;
                    const pickIdx = Math.floor(random01(pickSeed, 17) * free.length);
                    const site = free[pickIdx];
                    free[pickIdx] = free[free.length - 1];
                    free.pop();
                    activeSites.add(site);
                    this._puddleRings.push({ site, x: site.x, y: site.y, born: now });
                    this._puddleRingAccum -= 1;
                }
                if (free.length === 0) this._puddleRingAccum = 0;
            }
        }

        if (!this._puddleRings.length) return;
        const color = puddleRingColor(this._lightGrade, atmosphere?.sky?.palette?.horizon);
        const ringAlpha = clamp((0.55 + precipitation * 0.3) * alphaScale, 0, 1);
        for (const ring of this._puddleRings) {
            const age = now - ring.born;
            const frame = Math.floor(age / PUDDLE_RING_FRAME_MS);
            if (frame < 0 || frame >= PUDDLE_RING_FRAMES.length) continue;
            this._stampPuddleRing(ctx, grid, ring.x, ring.y, frame, color, ringAlpha);
        }
    }

    _resolvePuddleSites() {
        const direct = this.sceneContext?.puddleSites?.();
        if (Array.isArray(direct)) return direct;
        const field = this.sceneContext?.groundWeatherField?.()
            || this.sceneContext?.groundWeather
            || this.sceneContext?.groundPuddleMask?.()
            || null;
        return field ? extractPuddleSites(field, true) : null;
    }

    _stampPuddleRing(ctx, grid, worldX, worldY, frame, color, alpha) {
        const { camera, cell, zoom } = grid;
        const rows = PUDDLE_RING_FRAMES[frame];
        const halfW = (rows[0].length - 1) / 2;
        const halfH = (rows.length - 1) / 2;
        const p = camera.worldToScreen(worldX, worldY);
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = color;
        for (let row = 0; row < rows.length; row++) {
            const line = rows[row];
            const dy = row - halfH;
            for (let col = 0; col < line.length; col++) {
                if (line[col] !== '#') continue;
                const dx = col - halfW;
                ctx.fillRect(Math.round(p.x + dx * zoom), Math.round(p.y + dy * zoom), cell, cell);
            }
        }
        ctx.restore();
    }

    _stampSplash(ctx, grid, worldX, worldY, frame, alpha) {
        const { camera, cell, zoom } = grid;
        const p = camera.worldToScreen(worldX - 3, worldY - 3);
        const rows = SPLASH_FRAMES[frame];
        ctx.save();
        ctx.globalAlpha = alpha;
        for (let row = 0; row < rows.length; row++) {
            const line = rows[row];
            for (let col = 0; col < line.length; col++) {
                const mark = line[col];
                if (mark === '.') continue;
                ctx.fillStyle = mark === '#' ? RAIN_LIGHT : RAIN_DIM;
                ctx.fillRect(Math.round(p.x + col * zoom), Math.round(p.y + row * zoom), cell, cell);
            }
        }
        ctx.restore();
    }

    _visibleWorldRect(camera) {
        const width = camera._viewportWidth?.() || 0;
        const height = camera._viewportHeight?.() || 0;
        const a = camera.screenToWorld(0, 0);
        const b = camera.screenToWorld(width, height);
        return { left: a.x - 8, top: a.y - 8, right: b.x + 8, bottom: b.y + 8 };
    }

    // 0.10 — the lightning bolt: midpoint displacement planned once per strike
    // in world space, rasterized every frame on the art-pixel grid
    // (`round(zoom)` px cells): a cream core (one cell, two side by side at
    // zoom ≤ 1 so it reads at the wide shots), a checkerboard `#9fb8ff` halo
    // beside it, 0–2 forks, and a stepped 2:1 splash ring where it meets the
    // sea. It lands only on open sea (a quarter-res sample of the water mask
    // around the endpoint and its ring) or ends in the sky above the horizon,
    // and its forks run only over open sea or sky; it never strikes the
    // island. The re-strike (stage 2) redraws the same channel without its
    // forks.
    _drawLightningBolt(ctx, canvas, strike, seaAt) {
        const grid = this._artGrid();
        const camera = grid.camera;
        if (!camera?.worldToScreen || !camera?.screenToWorld) return;
        if (!this._bolt || this._bolt.id !== strike.id || this._bolt.seed !== strike.seed) {
            this._bolt = planBolt(strike, canvas, camera, seaAt);
        }
        const bolt = this._bolt;
        if (!bolt.points) return;
        const { cell, ox, oy, zoom } = grid;
        const core = zoom <= 1 ? 2 : 1;
        const cellsOf = points => points.map((point) => {
            const screen = camera.worldToScreen(point.x, point.y);
            return { x: Math.floor((screen.x - ox) / cell), y: Math.floor((screen.y - oy) / cell) };
        });
        const main = rasterizeCells(cellsOf(bolt.points));
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        // Halo: every other cell beside the core, a checkerboard, never a blur.
        ctx.fillStyle = BOLT_HALO;
        ctx.beginPath();
        for (const c of main) {
            if (((c.x + c.y) & 1) === 0) continue;
            ctx.rect(ox + (c.x - 1) * cell, oy + c.y * cell, cell, cell);
            ctx.rect(ox + (c.x + core) * cell, oy + c.y * cell, cell, cell);
        }
        ctx.fill();
        if (strike.stage === 1) {
            // Forks: halo-coloured single cells, their last third broken.
            ctx.beginPath();
            for (const fork of bolt.forks) {
                const cells = rasterizeCells(cellsOf(fork));
                const taper = Math.floor(cells.length * 2 / 3);
                for (let i = 0; i < cells.length; i++) {
                    if (i >= taper && (i & 1)) continue;
                    ctx.rect(ox + cells[i].x * cell, oy + cells[i].y * cell, cell, cell);
                }
            }
            ctx.fill();
        }
        ctx.fillStyle = BOLT_CORE;
        ctx.beginPath();
        for (const c of main) ctx.rect(ox + c.x * cell, oy + c.y * cell, cell * core, cell);
        ctx.fill();
        if (bolt.sea) {
            // The splash grows over the strike's steps (4, 8, 12 art px, the
            // last broken); the re-strike throws one mid ring.
            const rx = strike.stage === 2 ? 6 : [4, 8, 12][Math.min(2, Math.max(0, strike.step))];
            const broken = strike.stage === 1 && strike.step >= 2;
            const count = Math.max(8, Math.round(rx * 1.6));
            ctx.fillStyle = BOLT_SPLASH;
            ctx.beginPath();
            for (let i = 0; i < count; i++) {
                if (broken && (i & 1)) continue;
                const angle = (i / count) * Math.PI * 2;
                const screen = camera.worldToScreen(
                    bolt.end.x + Math.cos(angle) * rx,
                    bolt.end.y + Math.sin(angle) * rx * 0.5,
                );
                ctx.rect(
                    ox + Math.floor((screen.x - ox) / cell) * cell,
                    oy + Math.floor((screen.y - oy) / cell) * cell,
                    cell,
                    cell,
                );
            }
            ctx.fill();
        }
        ctx.restore();
    }
}

/**
 * 0.10 — this frame's lightning, a pure function of the motion-clock time and
 * the village's own storm (never agent state). Returns a reused object:
 * `active`, the C4 `scalar` (0.30 → 0.035, re-strike 0.16), the per-channel
 * `exposure` both backends multiply the frame by (1 + exposure), the bolt
 * `stage` (1 strike, 2 re-strike, 0 afterglow), the `step` index, and the
 * strike `id`/`seed` that key the bolt's shape. Reduced motion (or particle
 * motion off) never strikes: no bolt and no flash.
 */
const _strike = { active: false, scalar: 0, exposure: [0, 0, 0], stage: 0, step: -1, id: -1, seed: 0, sheen: 0 };
export function stormStrikeAt(tMs, atmosphere, motionScale = 1) {
    const strike = _strike;
    strike.active = false;
    strike.scalar = 0;
    strike.stage = 0;
    strike.step = -1;
    strike.sheen = 0;
    strike.exposure[0] = 0;
    strike.exposure[1] = 0;
    strike.exposure[2] = 0;
    const weather = atmosphere?.weather;
    if (weather?.type !== 'storm') return strike;
    if (!(Number(motionScale) > 0) || atmosphere?.motion?.particleEnabled === false) return strike;
    const t = Math.max(0, Number(tMs) || 0);
    const seed = Number.isFinite(Number(weather.seed)) ? Number(weather.seed) >>> 0 : 0;
    const intensity = clamp(Number(weather.intensity) || 0, 0, 1);
    const cycle = Math.floor(t / STRIKE_CYCLE_MS);
    if (random01(seed, cycle + 701) > 0.18 + intensity * 0.10) return strike;
    const offset = 900 + random01(seed, cycle + 809) * 4700;
    const age = t - cycle * STRIKE_CYCLE_MS - offset;
    if (age < 0) return strike;
    let index = -1;
    for (let i = 0; i < FLASH_STEPS.length; i++) if (age >= FLASH_STEPS[i].at) index = i;
    const step = FLASH_STEPS[index];
    if (!step || step.scalar <= 0) return strike;
    const night = clamp(Number(atmosphere.lightGrade?.night) || 0, 0, 1);
    const gain = step.scalar * (FLASH_GAIN_DAY + (FLASH_GAIN_NIGHT - FLASH_GAIN_DAY) * night);
    strike.active = true;
    strike.scalar = step.scalar;
    strike.stage = step.stage;
    strike.step = index;
    strike.sheen = index === 0 ? 1 : 0;
    strike.id = cycle;
    strike.seed = (seed + Math.imul(cycle + 1, 0x27d4eb2f)) >>> 0;
    for (let channel = 0; channel < 3; channel++) strike.exposure[channel] = gain * FLASH_TINT[channel];
    return strike;
}

/**
 * W2-B (§4.11) — lightning sheen scalar for RoofWeather wet-course +1 pop and
 * sea swell crest lift: returns 1 during the 83 ms flash peak (step 0) when
 * motion is enabled, 0 otherwise / under reduced motion.
 */
export function lightningSheenFor(strike, motionScale = 1) {
    if (!(Number(motionScale) > 0)) return 0;
    return strike?.active && strike.step === 0 ? 1 : 0;
}

/**
 * The flash as an exposure step on a finished 2D frame: a flat `color-dodge`
 * fill of `e / (1 + e)` multiplies every pixel by `1 + e` per channel, the
 * same scale the resident composite applies to the island (`u_flash`). One
 * fillRect; no gradient, no veil.
 */
export function drawFlashExposure(ctx, width, height, strike) {
    if (!ctx || !strike?.active || !(width > 0) || !(height > 0)) return false;
    const e = strike.exposure;
    const channel = index => Math.round((255 * e[index]) / (1 + e[index]));
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'color-dodge';
    ctx.fillStyle = `rgb(${channel(0)}, ${channel(1)}, ${channel(2)})`;
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
    return true;
}

// RN-1 (look `rn1`) — rain that falls in the world. On the GPU paths the
// streaks and their splashes are one instanced draw in the scene pass
// (GpuWorldRenderer RAIN_VERTEX / RAIN_FRAGMENT, wgsl/rain.js), depth-tested
// LEQUAL against the painter depth: every RAIN_GROUND_CELL-square cell of the
// ground owns one candidate streak on a seeded ground point (a hash of the
// cell and the weather seed, so the field is world-anchored and nothing is
// packed per frame); it falls RAIN_FALL_HEIGHT world px onto that point,
// sorts at its painter depth (so a nearer building front, tower or crown
// hides it) and, on open ground (the overlay's own `openGroundTiles` rule),
// may land as the overlay's three-frame splash. The amount is the overlay's:
// the same streaks per screen area by zoom, storm, wide-shot gain, pressure
// and reduced-motion rules, the same layers (shares, lengths, colours,
// alphas, dashes, wind gains), the same lean (the gust under the view
// centre) and drift (the knot wind). The fall height is tall enough that a
// streak passing a landmark's upper face still has its ground point in front
// of it (the field thins over a tower's upper face by at most the tower's
// height over RAIN_FALL_HEIGHT). The look's strength is the share of the
// field that moves into the world: the overlay keeps the rest, so the amount
// of rain is the same at every strength. Snow, the storm curtains and the
// lightning stay on the overlay; MINIMAL and Canvas keep the overlay.
export const RAIN_GROUND_CELL = 32;
export const RAIN_FALL_HEIGHT = 2048;
// World px per ms of fall per overlay screen px per ms: the overlay's screen
// speed at zoom 4/3, so a zoom-1 shot reads a little calmer and a zoom-2 one
// a little brisker than today's screen-space field.
const RAIN_WORLD_SPEED_SHARE = 0.75;
const RAIN_MAX_INSTANCES = 65536;
export const RAIN_UNIFORM_FLAGS = Object.freeze({ static: 1, mask: 2 });
// The streak's sideways drift per px of fall (the overlay's `fall * drift * 0.34`).
export const RAIN_DRIFT_SLOPE = 0.34;

export function createGpuRainField() {
    return {
        share: 0,
        instances: 0,
        // view (cellX0, cellY0, cols, seed), fall (density, height, drift,
        // lean), phase (far, mid, near, alpha scale), splash (share, frame
        // fraction per unit speed, alpha, flags).
        uniforms: new Float32Array(16),
        motion: { phase: [0, 0, 0], lastTimeMs: null, seed: null },
    };
}

/**
 * RN-1 — this frame's world rain for the GPU draw, or `share` 0 (no draw):
 * a pure function of the weather, its seed, the clock and the camera (V3),
 * plus the integrated fall phase, which survives a GPU backend swap.
 * `on` is the quality ladder's answer (`EFFECT_BUDGET['world-rain']`),
 * `splashMask` whether the open-ground mask is bound.
 */
export function gpuRainField(atmosphere, camera, { timeMs = 0, on = true, splashMask = false, viewport = null } = {}, out = createGpuRainField()) {
    out.share = 0;
    out.instances = 0;
    const share = on ? lookStrength('rn1') : 0;
    if (!(share > 0) || !camera?.screenToWorld) return out;
    const weather = normalizeWeather(atmosphere);
    if (!weather || !(weather.intensity > 0) || frozenPrecipitation(atmosphere)) return out;
    const precipitation = clamp(weather.precipitation, 0, 1);
    if (!(RAIN_TYPES.has(weather.type) || precipitation > RAIN_START_PRECIPITATION)) return out;
    // The overlay's own viewport (`drawForeground`'s canvas) when given, so
    // the reduced-motion pressure latch sees one size key per frame.
    const width = Number(viewport?.width ?? camera._viewportWidth?.()) || 0;
    const height = Number(viewport?.height ?? camera._viewportHeight?.()) || 0;
    if (!(width > 0) || !(height > 0)) return out;
    const particleEnabled = atmosphere?.motion?.particleEnabled !== false;
    const zoom = Math.max(0.1, Number(camera.zoom) || 1);
    const embellish = weatherEmbellishmentAllowed(weatherPressureLevel(atmosphere, !particleEnabled, { zoom: camera.zoom, width, height }));
    const storm = weather.type === 'storm';
    const intensity = clamp(Math.max(precipitation, weather.intensity * (storm ? 0.86 : 0.72)) * weatherLegibilityGate(weather, atmosphere).rain, 0, 1);
    // The overlay's streaks per CSS px², as candidates per ground cell.
    let perArea = (storm ? STORM_STREAKS : RAIN_STREAKS) * (0.45 + intensity * 0.55) * rainZoomGain(zoom) / RAIN_REFERENCE_AREA;
    if (!particleEnabled) perArea *= 0.5;
    if (!embellish) perArea *= 0.62;
    const density = clamp(perArea * zoom * zoom * RAIN_GROUND_CELL * RAIN_GROUND_CELL, 0, 1) * share;
    out.intensity = intensity;
    out.embellish = embellish;
    const rainWeather = { ...weather, intensity };
    const drift = baseWindX(rainWeather);
    const centre = camera.screenToWorld(width / 2, height / 2);
    const lean = windAt(centre.x, centre.y, particleEnabled ? timeMs : 0, rainWeather, (out._wind ||= { x: 0, gust: 0 })).x;
    const speed = (0.42 + intensity * 0.34) * RAIN_WORLD_SPEED_SHARE;
    const seed = seedFromAtmosphere(atmosphere, weather);
    const time = Number(timeMs) || 0;
    const motion = out.motion;
    const resume = particleEnabled && motion.lastTimeMs !== null && motion.seed === seed;
    const dt = resume ? clamp(time - motion.lastTimeMs, 0, MAX_FRAME_DT) : 0;
    for (let layer = 0; layer < RAIN_LAYERS.length; layer++) {
        const rate = speed * RAIN_LAYERS[layer].speedMul / RAIN_FALL_HEIGHT;
        const next = !particleEnabled ? random01(seed, 401 + layer)
            : resume ? motion.phase[layer] + dt * rate
                : time * rate;
        motion.phase[layer] = next - Math.floor(next);
    }
    motion.lastTimeMs = particleEnabled ? time : null;
    motion.seed = seed;
    const night = clamp(Number(atmosphere?.lightGrade?.night) || 0, 0, 1);
    const alphaScale = (0.8 + intensity * 0.2) * (1 - night * 0.4);
    const driveT = Math.min(1, Math.max(intensity, precipitation));
    let splashShare = 0;
    if (splashMask && embellish && (precipitation > SPLASH_PRECIP_THRESHOLD || intensity > SPLASH_PRECIP_THRESHOLD)) {
        if (!particleEnabled) {
            // A ground cell spans two tiles: the overlay's static share of tiles.
            splashShare = clamp(SPLASH_STATIC_SHARE * 2 * share, 0, 1);
        } else {
            // Splashes are decoupled from streak admission in the GPU shaders,
            // so every ground cell in view is a splash candidate.
            const stamps = (SPLASH_STAMP_MIN_COUNT + (SPLASH_STAMP_MAX_COUNT - SPLASH_STAMP_MIN_COUNT) * driveT) / SPLASH_STAMP_INTERVAL_MS;
            let speedShare = 0;
            for (const layer of RAIN_LAYERS) speedShare += layer.frac * layer.speedMul;
            const cells = (width * height) / (zoom * zoom) / (RAIN_GROUND_CELL * RAIN_GROUND_CELL);
            const landings = cells * speed * speedShare / RAIN_FALL_HEIGHT;
            splashShare = landings > 0 ? clamp(stamps * 1.8 * share / landings, 0, 1) : 0;
        }
    }
    if (!(density > 0) && !(splashShare > 0)) return out;
    const a = camera.screenToWorld(0, 0);
    const b = camera.screenToWorld(width, height);
    const reachX = RAIN_FALL_HEIGHT * Math.abs(drift) * 1.18 * RAIN_DRIFT_SLOPE + 24;
    const x0 = Math.floor((a.x - reachX) / RAIN_GROUND_CELL);
    const y0 = Math.floor((a.y - 16) / RAIN_GROUND_CELL);
    const cols = Math.floor((b.x + reachX) / RAIN_GROUND_CELL) - x0 + 1;
    const rows = Math.floor((b.y + RAIN_FALL_HEIGHT + 16) / RAIN_GROUND_CELL) - y0 + 1;
    const u = out.uniforms;
    u[0] = x0;
    u[1] = y0;
    u[2] = cols;
    u[3] = seed & 0xffffff;
    u[4] = density;
    u[5] = RAIN_FALL_HEIGHT;
    u[6] = drift;
    u[7] = lean;
    u[8] = motion.phase[0];
    u[9] = motion.phase[1];
    u[10] = motion.phase[2];
    u[11] = alphaScale;
    u[12] = splashShare;
    u[13] = SPLASH_FRAME_MS * speed / RAIN_FALL_HEIGHT;
    u[14] = clamp((0.35 + driveT * 0.3) * alphaScale, 0, 1);
    u[15] = (particleEnabled ? 0 : RAIN_UNIFORM_FLAGS.static) | (splashMask ? RAIN_UNIFORM_FLAGS.mask : 0);
    out.instances = Math.min(RAIN_MAX_INSTANCES, cols * rows);
    out.share = share;
    return out;
}

/**
 * RN-1 — the open-ground splash mask: one R8 texel per map tile, 255 where
 * the overlay would splash (`openGroundTiles`). Cached per tile list.
 */
const _splashMasks = new WeakMap();
const _raisedSplashMasks = new WeakMap();
let _splashMaskRevision = 0;
export function rainSplashMask(tiles, projectsTerraces = false) {
    if (!Array.isArray(tiles) || !tiles.length) return null;
    const cache = projectsTerraces ? _raisedSplashMasks : _splashMasks;
    let mask = cache.get(tiles);
    if (mask) return mask;
    const data = new Uint8Array(MAP_SIZE * MAP_SIZE);
    for (const tile of tiles) {
        if (tile.tileX < 0 || tile.tileY < 0 || tile.tileX >= MAP_SIZE || tile.tileY >= MAP_SIZE) continue;
        if (!projectsTerraces && tile.supportH > 0) continue;
        data[tile.tileY * MAP_SIZE + tile.tileX] = 255 - Math.min(126, Math.max(0, Math.round(tile.supportH || 0)));
    }
    mask = Object.freeze({ width: MAP_SIZE, height: MAP_SIZE, format: 'r8', data, revision: `rain-splash-${++_splashMaskRevision}` });
    cache.set(tiles, mask);
    return mask;
}

// Endpoint first: open sea below the horizon, tried at hashed candidates,
// else a point in the sky band when the sky is in view, else no bolt. The
// channel runs from above the top of the view to it.
function planBolt(strike, canvas, camera, seaAt) {
    const seed = strike.seed;
    const width = canvas.width;
    const height = canvas.height;
    const horizon = camera.worldToScreen(0, OCEAN_HORIZON_WORLD_Y).y;
    const zoom = Math.max(0.1, Number(camera.zoom) || 1);
    let end = null;
    let sea = false;
    if (typeof seaAt === 'function') {
        const top = Math.max(horizon + 24, height * 0.3);
        for (let i = 0; i < BOLT_CANDIDATES && !end; i++) {
            const sx = width * (0.06 + random01(seed, 31 + i * 7) * 0.88);
            const sy = top + random01(seed, 37 + i * 7) * (height * 0.94 - top);
            if (!(sy < height * 0.94)) break;
            if (!openSeaAround(camera, seaAt, sx, sy, zoom)) continue;
            end = camera.screenToWorld(sx, sy);
            sea = true;
        }
    }
    // `seaAt(x, y, true)` also admits the sky band: fork channels and a sky
    // endpoint must be open (never over island art) too.
    const openAt = typeof seaAt === 'function' ? (point) => seaAt(point.x, point.y, true) : () => true;
    for (let i = 0; !end && i < 4 && horizon > height * 0.18; i++) {
        const sx = width * (0.15 + random01(seed, 211 + i * 5) * 0.7);
        const sy = Math.min(horizon, height) * (0.45 + random01(seed, 223 + i * 5) * 0.3);
        const candidate = camera.screenToWorld(sx, sy);
        if (openAt(candidate)) end = candidate;
    }
    if (!end) return { id: strike.id, seed, points: null, forks: [], end: null, sea: false };
    const endScreen = camera.worldToScreen(end.x, end.y);
    const start = camera.screenToWorld(endScreen.x + (random01(seed, 239) - 0.5) * width * 0.18, -8);
    const length = Math.hypot(end.x - start.x, end.y - start.y) || 1;
    const points = displaceBolt(start, end, seed, 6, length * 0.14);
    const forks = [];
    const forkCount = Math.min(2, Math.floor(random01(seed, 251) * 3));
    for (let f = 0; f < forkCount; f++) {
        const anchor = points[Math.floor(points.length * (0.25 + 0.4 * random01(seed, 263 + f)))];
        const side = random01(seed, 271 + f) < 0.5 ? -1 : 1;
        const baseReach = length * (0.12 + random01(seed, 281 + f) * 0.1);
        const spread = 0.4 + random01(seed, 293 + f) * 0.5;
        // The authored fork first, then the other side, then shorter; a fork
        // that would cross island art in every try is dropped.
        for (const [turn, share] of [[side, 1], [-side, 1], [side, 0.55], [-side, 0.55]]) {
            const reach = baseReach * share;
            const angle = Math.PI / 2 + turn * spread;
            const tip = { x: anchor.x + Math.cos(angle) * reach, y: anchor.y + Math.sin(angle) * reach };
            const fork = displaceBolt(anchor, tip, (seed + (f + 1) * 131) >>> 0, 4, reach * 0.2);
            if (!polylineOpen(fork, openAt)) continue;
            forks.push(fork);
            break;
        }
    }
    return { id: strike.id, seed, points, forks, end, sea };
}

// Every point along the polyline, sampled at least every BOLT_MASK_STEP
// world px, is open.
function polylineOpen(points, openAt) {
    const probe = { x: 0, y: 0 };
    for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / BOLT_MASK_STEP));
        for (let s = i === 1 ? 0 : 1; s <= steps; s++) {
            probe.x = a.x + ((b.x - a.x) * s) / steps;
            probe.y = a.y + ((b.y - a.y) * s) / steps;
            if (!openAt(probe)) return false;
        }
    }
    return true;
}

// The water mask at quarter resolution: the endpoint and the extremes of its
// splash ring, each snapped to a 4 px sample, must all be open sea.
function openSeaAround(camera, seaAt, sx, sy, zoom) {
    const rx = 14 * zoom;
    const ry = 7 * zoom;
    const samples = [[0, 0], [-rx, 0], [rx, 0], [0, -ry], [0, ry], [-rx * 0.7, -ry * 0.7], [rx * 0.7, ry * 0.7]];
    for (const [dx, dy] of samples) {
        const qx = Math.floor((sx + dx) / BOLT_MASK_STEP) * BOLT_MASK_STEP + BOLT_MASK_STEP / 2;
        const qy = Math.floor((sy + dy) / BOLT_MASK_STEP) * BOLT_MASK_STEP + BOLT_MASK_STEP / 2;
        const world = camera.screenToWorld(qx, qy);
        if (!seaAt(world.x, world.y)) return false;
    }
    return true;
}

// Recursive midpoint displacement between two world points.
function displaceBolt(a, b, seed, depth, jitter) {
    let segments = [a, b];
    let amplitude = jitter;
    for (let d = 0; d < depth; d++) {
        const next = [segments[0]];
        for (let i = 0; i < segments.length - 1; i++) {
            const p = segments[i];
            const q = segments[i + 1];
            const off = (random01(seed, d * 211 + i * 17 + 3) - 0.5) * amplitude;
            const dx = q.x - p.x;
            const dy = q.y - p.y;
            const len = Math.hypot(dx, dy) || 1;
            next.push({ x: (p.x + q.x) / 2 + (-dy / len) * off, y: (p.y + q.y) / 2 + (dx / len) * off }, q);
        }
        segments = next;
        amplitude *= 0.5;
    }
    return segments;
}

// Bresenham through cell-space points: one cell per step, no gaps, no AA.
function rasterizeCells(points) {
    const cells = [];
    for (let i = 1; i < points.length; i++) {
        let x0 = points[i - 1].x;
        let y0 = points[i - 1].y;
        const x1 = points[i].x;
        const y1 = points[i].y;
        const dx = Math.abs(x1 - x0);
        const dy = -Math.abs(y1 - y0);
        const sx = x0 < x1 ? 1 : -1;
        const sy = y0 < y1 ? 1 : -1;
        let err = dx + dy;
        for (;;) {
            if (i === 1 || x0 !== points[i - 1].x || y0 !== points[i - 1].y) cells.push({ x: x0, y: y0 });
            if (x0 === x1 && y0 === y1) break;
            const e2 = 2 * err;
            if (e2 >= dy) { err += dy; x0 += sx; }
            if (e2 <= dx) { err += dx; y0 += sy; }
        }
    }
    return cells;
}

function washBucket(intensity) {
    return Math.round(clamp(Number(intensity) || 0, 0, 1) * WASH_BUCKETS);
}

// Piecewise-linear alpha profile down the screen, `stops` = [[t, share]].
function washProfile(stops, t) {
    if (t <= stops[0][0]) return stops[0][1];
    for (let i = 1; i < stops.length; i++) {
        const [t1, v1] = stops[i];
        if (t <= t1) {
            const [t0, v0] = stops[i - 1];
            return v0 + (v1 - v0) * ((t - t0) / Math.max(1e-6, t1 - t0));
        }
    }
    return stops[stops.length - 1][1];
}

// A periodic value-noise field (fBm, two octaves) over the fog tile's
// texel grid, cut into three flat courses by covered share. The field keeps
// its local slope (per texel) so the ordered dither at each seam spans a
// fixed FOG_SEAM_TEXELS either side, whatever the gradient. The field is
// built once; the tile is rebaked (into the reused canvas) per strength
// bucket.
let _fogField = null;
function fogField() {
    if (_fogField) return _fogField;
    const w = FOG_TILE_W / FOG_TEXEL;
    const h = FOG_TILE_H / FOG_TEXEL;
    const values = new Float32Array(w * h);
    for (const [px, py, amp] of FOG_OCTAVES) {
        const at = (ix, iy) => random01(0x5f0c + px, (iy % py) * 131 + (ix % px));
        for (let y = 0; y < h; y++) {
            const gy = (y / h) * py;
            const y0 = Math.floor(gy);
            const fy = gy - y0;
            const sy = fy * fy * (3 - 2 * fy);
            for (let x = 0; x < w; x++) {
                const gx = (x / w) * px;
                const x0 = Math.floor(gx);
                const fx = gx - x0;
                const sx = fx * fx * (3 - 2 * fx);
                const top = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * sx;
                const bottom = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * sx;
                values[y * w + x] += amp * (top + (bottom - top) * sy);
            }
        }
    }
    // Largest per-texel change (wrapped central differences).
    const slope = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
        const up = ((y + h - 1) % h) * w;
        const down = ((y + 1) % h) * w;
        for (let x = 0; x < w; x++) {
            const left = (x + w - 1) % w;
            const right = (x + 1) % w;
            slope[y * w + x] = Math.max(
                Math.abs(values[y * w + right] - values[y * w + left]),
                Math.abs(values[down + x] - values[up + x]),
            ) / 2;
        }
    }
    const sorted = Float32Array.from(values).sort();
    _fogField = { w, h, values, slope, sorted };
    return _fogField;
}

/**
 * W2-B (§4.11) — fog-bank course density multiplier by height: ×1.35 over
 * texels carrying the coast `water` flag (canals, lagoon, sea), ×1.0 elsewhere,
 * quantized and capped by FOG_BUCKETS.
 */
export function fogBankDensityAt(baseStrength, isWater = false) {
    const raw = clamp(Number(baseStrength) || 0, 0, 1) * (isWater ? FOG_WATER_DENSITY_BOOST : 1);
    return Math.min(FOG_BUCKETS, Math.round(clamp(raw, 0, 1) * FOG_BUCKETS)) / FOG_BUCKETS;
}

/**
 * True when `(worldX, worldY)` carries the coast `water` flag and is not
 * covered by a bridge or dock; safely returns false when no coast field is
 * bound.
 */
export function isCoastWaterAt(waterFields, worldX, worldY) {
    if (!waterFields?.coastField) return false;
    const { x, y, cols, rows, coastField } = waterFields;
    const c = Math.floor((worldX - x) / 2);
    const r = Math.floor((worldY - y) / 2);
    if (c < 0 || r < 0 || c >= cols || r >= rows) return false;
    const flags = coastField[(r * cols + c) * 2 + 1];
    return (flags & COAST_FIELD_FLAGS.water) !== 0 && (flags & COAST_FIELD_FLAGS.covered) === 0;
}

/**
 * W2-B (§4.11) — samples the fog-bank course (0..3) at a world coordinate,
 * applying the ×1.35 water-height boost when `waterFields` marks the cell as
 * water (safe ×1.0 fallback otherwise).
 */
export function fogCourseAtWorld(worldX, worldY, { strength = 0, driftX = 0, driftY = 0, waterFields = null } = {}) {
    const density = fogBankDensityAt(strength, isCoastWaterAt(waterFields, worldX, worldY));
    if (!(density > 0)) return 0;
    const { w, h, values, slope, sorted } = fogField();
    const tx = mod(Math.floor((worldX - driftX) / FOG_TEXEL), w);
    const ty = mod(Math.floor((worldY - driftY) / FOG_TEXEL), h);
    const index = ty * w + tx;
    const share = 0.3 + 0.34 * density;
    const threshold = s => sorted[Math.round((1 - clamp(s, 0, 1)) * (sorted.length - 1))];
    const n = values[index] + (BAYER4[(ty & 3) * 4 + (tx & 3)] / 16 - 0.5) * 2 * FOG_SEAM_TEXELS * slope[index];
    return (n >= threshold(share) ? 1 : 0)
        + (n >= threshold(share * 0.55) ? 1 : 0)
        + (n >= threshold(share * 0.25) ? 1 : 0);
}

/**
 * W2-B (§4.12) — concentric puddle ring colour: graded `skyHorizon` lifted 1
 * stop (×1.25), strictly capped so encoded Rec.709 luma <= RECEIVER_LUMA_CEILING
 * (0.74).
 */
export function puddleRingColor(grade = null, fallbackHex = RAIN_LIGHT) {
    const hex = grade?.skyHorizon || fallbackHex || RAIN_LIGHT;
    const base = hexToRgb01(hex);
    let rgb = base.map(channel => channel * 1.25);
    const peak = Math.max(1, rgb[0], rgb[1], rgb[2]);
    if (peak > 1) rgb = rgb.map(channel => channel / peak);
    const y = lumaOf(rgb);
    if (y > RECEIVER_LUMA_CEILING) {
        const scale = RECEIVER_LUMA_CEILING / y;
        rgb = rgb.map(channel => channel * scale);
    }
    const bytes = rgb.map(channel => Math.floor(clamp(channel, 0, 1) * 255));
    return `rgb(${bytes[0]}, ${bytes[1]}, ${bytes[2]})`;
}

function bakeFogBankTile(canvas, strength, rgb, topCourseRgb = rgb) {
    const { w, h } = fogField();
    const tile = canvas || document.createElement('canvas');
    tile.width = w;
    tile.height = h;
    const tctx = tile.getContext('2d', { willReadFrequently: true });
    const image = tctx.createImageData(w, h);
    fogBankTexels(image.data, strength, rgb, topCourseRgb);
    tctx.putImageData(image, 0, 0);
    return tile;
}

/**
 * W2-Fix-B (§4.11) — the water boost as a tile laid over the land banks:
 * per texel, `delta` over `land` composites to exactly the `water` texel
 * (source-over: a_d = (a_w − a_l) / (1 − a_l), and the colour solved so
 * a_d·C_d + (1 − a_d)·a_l·C_l = a_w·C_w). The boosted tile's courses cover
 * every texel the land tile does (a lower threshold, a higher alpha scale),
 * so the delta is never negative. Pure: fills and returns `out`.
 */
export function fogWaterDeltaTexels(out, landStrength, waterStrength, rgb, topCourseRgb = rgb) {
    const { w, h } = fogField();
    const land = fogBankTexels(new Uint8ClampedArray(w * h * 4), landStrength, rgb, topCourseRgb);
    const water = fogBankTexels(new Uint8ClampedArray(w * h * 4), waterStrength, rgb, topCourseRgb);
    for (let offset = 0; offset < out.length; offset += 4) {
        const aw = water[offset + 3] / 255;
        const al = land[offset + 3] / 255;
        if (!(aw > al) || al >= 1) {
            out[offset] = out[offset + 1] = out[offset + 2] = out[offset + 3] = 0;
            continue;
        }
        const ad = (aw - al) / (1 - al);
        for (let channel = 0; channel < 3; channel++) {
            out[offset + channel] = clamp((aw * water[offset + channel] - (1 - ad) * al * land[offset + channel]) / ad, 0, 255);
        }
        out[offset + 3] = Math.round(ad * 255);
    }
    return out;
}

function bakeFogWaterDeltaTile(canvas, landStrength, waterStrength, rgb, topCourseRgb = rgb) {
    const { w, h } = fogField();
    const tile = canvas || document.createElement('canvas');
    tile.width = w;
    tile.height = h;
    const tctx = tile.getContext('2d', { willReadFrequently: true });
    const image = tctx.createImageData(w, h);
    fogWaterDeltaTexels(image.data, landStrength, waterStrength, rgb, topCourseRgb);
    tctx.putImageData(image, 0, 0);
    return tile;
}

// The three-course bank texels at `strength` (RGBA8 into `data`).
function fogBankTexels(data, strength, rgb, topCourseRgb = rgb) {
    const { w, h, values, slope, sorted } = fogField();
    const share = 0.3 + 0.34 * strength;
    const threshold = s => sorted[Math.round((1 - clamp(s, 0, 1)) * (sorted.length - 1))];
    const t1 = threshold(share);
    const t2 = threshold(share * 0.55);
    const t3 = threshold(share * 0.25);
    const alphaScale = 0.5 + 0.5 * strength;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const index = y * w + x;
            const n = values[index] + (BAYER4[(y % 4) * 4 + (x % 4)] / 16 - 0.5) * 2 * FOG_SEAM_TEXELS * slope[index];
            const course = (n >= t1 ? 1 : 0) + (n >= t2 ? 1 : 0) + (n >= t3 ? 1 : 0);
            if (!course) continue;
            const c = course === 1 ? topCourseRgb : rgb;
            const offset = (y * w + x) * 4;
            data[offset] = c[0];
            data[offset + 1] = c[1];
            data[offset + 2] = c[2];
            data[offset + 3] = Math.round(FOG_COURSE_ALPHA[course - 1] * alphaScale * 255);
        }
    }
    return data;
}

function normalizeWeather(atmosphere) {
    const raw = atmosphere?.weather;
    const rawType = typeof raw === 'string'
        ? raw
        : raw?.type || atmosphere?.weatherType || atmosphere?.type || 'clear';
    const type = normalizeType(rawType);
    const rawIntensity = typeof raw === 'object' && raw
        ? raw.intensity
        : atmosphere?.intensity;
    const intensity = clamp(
        Number.isFinite(Number(rawIntensity))
            ? Number(rawIntensity)
            : DEFAULT_INTENSITY[type] || 0,
        0,
        1,
    );
    const preset = WEATHER_PRESETS[type] || WEATHER_PRESETS.clear;
    const windX = typeof raw === 'object' && raw ? raw.windX : atmosphere?.windX;
    const cloudCover = typeof raw === 'object' && raw && Number.isFinite(Number(raw.cloudCover))
        ? Number(raw.cloudCover)
        : preset.cloudCover;
    const precipitation = typeof raw === 'object' && raw && Number.isFinite(Number(raw.precipitation))
        ? Number(raw.precipitation)
        : preset.precipitation;
    const fog = typeof raw === 'object' && raw && Number.isFinite(Number(raw.fog))
        ? Number(raw.fog)
        : preset.fog;
    const seed = typeof raw === 'object' && raw ? raw.seed : null;

    return {
        type,
        intensity,
        windX,
        cloudCover: clamp(cloudCover, 0, 1),
        precipitation: clamp(precipitation, 0, 1),
        fog: clamp(fog, 0, 1),
        seed,
    };
}

// The fog's own strength (fog weather, or any weather carrying fog),
// legibility-gated: the screen wash and the ground banks both follow it.
// L1-1 — the C2 grade's night weight (0 by day, 1 at full night).
function gradeNightOf(grade) {
    return clamp(Number(grade?.night) || 0, 0, 1);
}

function fogWashIntensity(weather, legibility) {
    const fogActive = weather.fog > 0.04 || weather.type === 'fog';
    return fogActive
        ? Math.max(weather.fog, weather.type === 'fog' ? weather.intensity : 0) * legibility.fog
        : 0;
}

// The ground banks: the fog's strength, else a thin mist on a dry overcast.
function fogBankIntensity(weather, legibility) {
    const fog = fogWashIntensity(weather, legibility);
    if (fog > 0 || weather.fog > 0.04 || weather.type === 'fog') return fog;
    const rainActive = RAIN_TYPES.has(weather.type) || weather.precipitation > RAIN_START_PRECIPITATION;
    return !rainActive && weather.type === 'overcast' ? weather.intensity * 0.34 : 0;
}

function weatherLegibilityGate(weather, atmosphere) {
    const weatherIntensity = clamp(Number(weather?.intensity) || 0, 0, 1);
    const fog = clamp(Number(weather?.fog) || 0, 0, 1);
    const precipitation = clamp(Number(weather?.precipitation) || 0, 0, 1);
    const pressure = Math.max(fog * 0.95, precipitation * 0.62, weatherIntensity * (weather?.type === 'storm' ? 0.7 : 0.42));
    const configured = Number(atmosphere?.weatherLegibilityScale ?? atmosphere?.legibility?.weatherScale);
    const explicitScale = Number.isFinite(configured) ? clamp(configured, 0.45, 1.15) : null;
    const base = explicitScale ?? clamp(1 - pressure * 0.28, 0.68, 1);
    return {
        wash: base,
        fog: clamp(base + 0.06, 0.72, 1),
        rain: clamp(base + 0.08, 0.74, 1),
        flash: clamp(base + 0.16, 0.78, 1),
    };
}

function frozenPrecipitation(atmosphere) {
    const localDate = atmosphere?.clock?.localDate;
    let month = NaN;
    if (typeof localDate === 'string' && localDate.length >= 7) {
        month = Number(localDate.slice(5, 7));
    }
    if (!Number.isFinite(month) || month < 1 || month > 12) {
        const date = atmosphere?.effectiveDate;
        if (date instanceof Date) month = date.getMonth() + 1;
    }
    return precipitationIsFrozen(month - 1, atmosphere?.weather);
}

function normalizeType(type) {
    const value = String(type || 'clear').trim().toLowerCase().replace(/[\s_]+/g, '-');
    if (value === 'cloudy') return 'overcast';
    if (value === 'stormy' || value === 'thunderstorm') return 'storm';
    if (value === 'partlycloudy') return 'partly-cloudy';
    if (WEATHER_TYPE_SET.has(value)) {
        return value;
    }
    return 'clear';
}

function seedFromAtmosphere(atmosphere, weather) {
    if (Number.isFinite(Number(weather?.seed))) return Number(weather.seed) >>> 0;
    const key = [
        atmosphere?.cacheKey || '',
        atmosphere?.phase || '',
        weather.type,
    ].join('|');
    return hashString(key || weather.type);
}

function hashString(value) {
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) {
        hash ^= value.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

function random01(seed, salt) {
    let value = (seed + Math.imul(salt + 1, 0x9e3779b1)) >>> 0;
    value ^= value << 13;
    value ^= value >>> 17;
    value ^= value << 5;
    return (value >>> 0) / 4294967296;
}

function wrap(value, min, max) {
    const size = max - min;
    if (size <= 0) return min;
    return ((((value - min) % size) + size) % size) + min;
}

function mod(value, size) {
    return ((value % size) + size) % size;
}

function inRect(point, rect) {
    return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
}

function mix3(a, b, t) {
    return [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
    ];
}

// §4.10 — dawn mist share: `1 - |minute - sunrise| / 60` clamped to 0..1.
// W2-Fix-B — the crest keys on the grade's own sunrise key (the day's
// shifted 06:00), the same minute the resident `u_dawnShare` reads
// (GpuFrameState `resolveDiurnalFrame`), never the raw solar sunrise.
function dawnMistShareOf(atmosphere) {
    const minute = Number(atmosphere?.clock?.minuteOfDay);
    if (!Number.isFinite(minute)) return 0;
    const sunrise = gradeKeyMinute('sunrise', atmosphere?.solar || undefined);
    return clamp(1 - Math.abs(minute - sunrise) / 60, 0, 1);
}

// Deterministic integer hash for ragged rain-curtain cloud base columns.
function hashCurtainColumn(seed, curtainSeed, col) {
    let h = ((seed ^ curtainSeed) + Math.imul(col | 0, 0x27d4eb2d)) >>> 0;
    h ^= h >>> 15;
    h = Math.imul(h, 0x85ebca6b) >>> 0;
    h ^= h >>> 13;
    return h >>> 0;
}
