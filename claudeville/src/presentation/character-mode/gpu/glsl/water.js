import { TILE_HEIGHT, TILE_WIDTH, MAP_SIZE } from '../../../../config/constants.js';
import {
    WATER_SKY_LIFT, WATER_FOAM_NIGHT_DIM, SEA_FRESNEL_REACH, SEA_FRESNEL_SEAM, SEA_FRESNEL_LIFT, WATER_CAST,
} from '../../CoastMood.js';
import {
    OCEAN_HORIZON_WORLD_Y, SEA_SEAM_PERIOD, SEA_SEAM_BAND, SEA_SEAM_OCTAVES, SEA_SEAM_ROWS, OPEN_SEA_LIGHT_REACH,
    OPEN_SEA_DEEPEST, OPEN_SEA_STOP_SEAM, COAST_PALETTE,
} from '../../SeaContract.js';
import { diurnalConstants, SEA_STATE, SEA_SUN_LIFT_FLOOR } from '../GpuWorldPolicy.js';
import {
    SWELL_SET_NORMAL, DEEP_CREST_RUN, SWELL_SET_SHARE, STARLIGHT_HOLD, STARLIGHT_DENSITY, SEA_CONTOUR_CELL,
    SEA_CONTOUR_ROWS, SWELL_CHOP_RUN, SWELL_LEE, SWELL_CHOP_PERIOD, SWELL_CHOP_WARP, SWELL_CHOP_WARP_CELL,
    GLINT_NOON_BASE, MOON_DASH_HOLD, GLINT_DASH_DENSITY, NOON_GLINT_FULL_TEXEL, NOON_DASH_HOLD,
    MOON_PATH_UNGRADE_MIX, MOON_PATH_SILVER_TINT, SWELL_NEAR_FADE, SWELL_SET_PERIOD, SWELL_SET_WARP,
    SWELL_WARP_CELL, SWELL_SET_WARP_FINE, SWELL_WARP_FINE_CELL, SWELL_SET_WARP_MID, SWELL_WARP_MID_CELL,
    SWELL_AMP_RUN, SWELL_AMP_FLOOR, SWELL_AMP_SPAN, SWELL_PACKET_RUN, SWELL_PACKET_FLOOR, SWELL_PACKET_SPAN,
    SWELL_CREST_ROWS, SWELL_CREST_RUN, SWELL_CREST_GAPS, SWELL_CREST_HEIGHT, SWELL_CREST_RISE, SWELL_CAP_CELL,
    SWELL_SET_LEAD, SWELL_SET_SHARE_OPEN, SWELL_SET_GAIN, SWELL_GAP_GAIN, SWELL_CLUSTER_CELL, SWELL_CLUSTER_CAPS,
    SWELL_LONE_CAPS, SEA_KEY_SHIFT, SEA_KEY_REACH, SEA_KEY_WOBBLE, SWELL_TURN_ROWS, SEA_BODY_ROWS, SEA_KEY_SPAN,
    SWELL_CALM_TILES, SWELL_FAR_CALM_TILES, SWELL_LIT_ROWS, SWELL_TROUGH_ROWS, SWELL_CHOP_FLOOR,
    SWELL_CHOP_LIT_ROWS, SWELL_CHOP_TROUGH_ROWS, SWELL_LIT_STEPS, SWELL_LIT_FLOOR, SEA_PAW_THRESHOLD,
    SEA_PAW_CAP_BASE, SEA_PAW_CAP_GAIN, SURF_GLOW_RGB,
} from '../WorldLookConstants.js';

// 3.4 — water mood (x: night, y: storm), CoastBake.waterMoodFor: night sits
// shallow water below lit ground in value, storm reads grey-green. The
// terrain bake stays phase-free; this recolour is the only time-of-day term.
// Shared by the in-map water (SCENE_FRAGMENT) and the open sea
// (COMPOSITE_FRAGMENT), so both recolour one stop to one value.
// CPU mirror: CoastBake.applyWaterMood (the Canvas twin).
export const WATER_MOOD_GLSL = `
uniform vec2 u_waterMood;
uniform vec4 u_waterSky;
uniform vec4 u_skyFar;
// The sky the sea mirrors (CoastBake.openSeaSky).
uniform vec3 u_seaSky;
uniform vec4 u_skyNear;
uniform float u_dawnShare;
uniform float u_snowLit;
uniform float u_crestFlash;
${diurnalConstants(false)}
// E2-01 — the sky on the sea (CoastBake.waterMoodFor, CPU twin
// CanvasGrade.applyWaterSky), on graded, capped water: the sky's hue at the
// water's value, lifted at most WATER_SKY_LIFT, never darker.
vec3 applyFlatWaterSky(vec3 color) {
    if (u_waterSky.w <= 0.0) return color;
    float l = dot(color, vec3(0.2126, 0.7152, 0.0722));
    float ls = max(1e-4, dot(u_waterSky.rgb, vec3(0.2126, 0.7152, 0.0722)));
    return clamp(mix(color, u_waterSky.rgb * (min(max(ls, l), l * ${WATER_SKY_LIFT.toFixed(2)}) / ls), u_waterSky.w), 0.0, 1.0);
}
vec3 applyWaterMood(vec3 color) {
    if (u_waterMood.y > 0.0) {
        float l = dot(color, vec3(0.2126, 0.7152, 0.0722));
        color = mix(color, l * vec3(0.90, 1.04, 0.97), u_waterMood.y * 0.72);
    }
    if (u_waterMood.x > 0.0) {
        float l = dot(color, vec3(0.2126, 0.7152, 0.0722));
        color = mix(color, l * vec3(0.78, 0.94, 1.10), u_waterMood.x * 0.55);
        // NE P2.4 — 18 % total drop at full night; blue hour (<= 0.5) stays byte-identical.
        color *= 1.0 - u_waterMood.x * 0.1 - 0.08 * smoothstep(0.5, 1.0, u_waterMood.x);
    }
    return clamp(color, 0.0, 1.0);
}
// V6 / NE v0.67.1 S — day 0.44, clear night 0.52, storm 0.37
// (CPU twin: GradeEvaluator.waterMaxSaturation).
float waterMaxSat() {
    float clear = mix(WATER_DAY_MAX_SATURATION, WATER_NIGHT_MAX_SATURATION, clamp(u_waterMood.x, 0.0, 1.0));
    return mix(clear, WATER_MAX_SATURATION, clamp(u_waterMood.y, 0.0, 1.0));
}
// NE v0.67.1 F — night dimming for shoreline foam and whitecaps (day stays 1.0; starlight and surf glow exempt).
float foamNightScale() {
    return 1.0 - ${WATER_FOAM_NIGHT_DIM.toFixed(2)} * u_waterMood.x;
}`;

// 3.1 / 3.2 — the sea's shared crest and path grammar, uniform-free so the
// in-map water (SCENE_FRAGMENT) and the open ocean (COMPOSITE_FRAGMENT)
// light the same dashes on the same step (M7: the ocean shares the phase).
// `p` is a world texel (world px), `tick` the 6 Hz water step
// floor(u_time * 0.006 * scale), `storm` 0/1.
//  - deepSwellLit: 3x1 dash cells present at `density` (0.7 in a storm), a
//    phase field over world texels along the swell's normal (SWELL_SET_NORMAL,
//    wavelength 22, 14 in a storm) stepped 16 times a period; the lead band
//    is lit and the band behind it half-lit on a 4x4 Bayer. Crests travel
//    toward decreasing phase (up the screen, onto the island's camera-facing
//    shores), level with the swell sets they ride. 0 unlit, 1 lit (the next
//    shallower stop), 2 storm whitecap (FOAM, one lit crest cell in four).
//  - glintDash: sparse 3x1 dashes under the sky body's screen x, half-width
//    5 + fragY * grow texels, re-hashed every tick; `texelPx` is backing px
//    per world texel. 0 none, 1 the lo seaPath stop, 2 the hi stop. The moon
//    (kind 3) lays a calmer path: longer 6x1 dashes at half the density, one
//    tone (lo), each dash holding for MOON_DASH_HOLD ticks on its own phase
//    (never a whole-path re-hash), thinning to the edge as weight squared
//    over 0.7 of the sun's width, so it tapers instead of ending in a cut.
//  - seaPathCap: a graded path stop held at HSL L <= 0.70, hue kept.
//  - openSeaDepth / openSeaStop: the open sea's stop at a world row (CoastBake
//    openSeaDepthAt / openSeaStopAt): solid stops, the next deeper one
//    dithered in over a two-texel seam. The in-map water uses it to know
//    which of its texels are open water (as deep as the open sea there).
export const SEA_SWELL_GLSL = `
// E2-03 — the swell sets' drift (rows, GpuFrameState.swellDriftRows).
uniform float u_swellDrift;
float waterHash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}
// waterHash12 on an integer lattice point, in integer arithmetic: bit-exact
// on every GPU and in the Canvas twin. The float hash's threshold compares
// flip under different FMA contraction (WebGL2 vs WebGPU on Vulkan), so
// seaNoise (the swell's sets, heights and chop), the static swell caps and
// the rain rings use this.
float waterLatticeHash(vec2 p) {
    highp uint x = uint(int(p.x));
    highp uint y = uint(int(p.y));
    highp uint h = (x * 1597334677u) ^ (y * 3812015801u);
    h = (h ^ (h >> 16u)) * 2246822519u;
    h ^= h >> 13u;
    return float(h >> 8u) / 16777216.0;
}
float waterBayer2(vec2 a) {
    a = floor(a);
    return fract(dot(a, vec2(0.5, a.y * 0.75)));
}
float waterBayer4(vec2 p) {
    return waterBayer2(0.5 * p) * 0.25 + waterBayer2(p);
}
float deepSwellLit(vec2 p, float tick, float storm, float density) {
    vec2 cell = floor(floor(p) / vec2(3.0, 1.0));
    if (waterHash12(cell) >= mix(density, 0.7, storm)) return 0.0;
    vec2 o = cell * vec2(3.0, 1.0);
    float wavelength = mix(22.0, 14.0, storm);
    float phase = dot(o, vec2(${SWELL_SET_NORMAL[0].toFixed(2)}, 1.0)) / wavelength + 0.35 * sin(o.x * 0.031) + 0.2 * sin(o.y * 0.07 + o.x * 0.013);
    float wave = phase + tick / 16.0;
    float band = fract(wave);
    bool lit = band < 0.0625 || (band < 0.125 && waterBayer4(floor(p)) >= 0.5);
    if (!lit) return 0.0;
    // Swell arrives in sets: each crest (its id is constant as it travels)
    // is broken into DEEP_CREST_RUN-texel runs along its length and
    // SWELL_SET_SHARE of them carry dashes, re-drawn for the next crest.
    // Dense crest lines, a calm sea: M7's ever-changed share stays near
    // density x share.
    vec2 run = vec2(floor(wave), floor(dot(o, vec2(1.0, -${SWELL_SET_NORMAL[0].toFixed(2)})) / ${DEEP_CREST_RUN.toFixed(1)}));
    if (waterHash12(run + vec2(59.0, 11.0)) >= ${SWELL_SET_SHARE.toFixed(2)}) return 0.0;
    return storm > 0.5 && waterHash12(cell + vec2(17.0, 31.0)) < 0.25 ? 2.0 : 1.0;
}
bool inMoonRoad(vec2 p) {
    vec2 screen = nativePixel((p + 0.5 + u_camera.xy) * u_camera.z);
    if (u_glint.z < 2.5 || abs(screen.x - u_glint.x) >= u_camera.z * u_fxDivisor * 0.95 * (5.0 + screen.y * u_glint.w)) { return false; }
    return true;
}
bool starlightAt(vec2 p, float cap, float strength, float tick) {
    if (!inMoonRoad(p)) { return false; }
    if (strength <= 0.0 || cap < 0.5) return false;
    vec2 cell = floor(p / vec2(3.0, 1.0));
    float seed = waterHash12(cell + vec2(307.0, 43.0));
    float life = floor((tick + floor(seed * ${STARLIGHT_HOLD.toFixed(1)})) / ${STARLIGHT_HOLD.toFixed(1)});
    return p.x - cell.x * 3.0 < 2.0
        && waterHash12(cell + vec2(311.0 + life * 7.0, 47.0 + life * 3.0)) < ${STARLIGHT_DENSITY.toFixed(2)} * strength;
}
float seaNoise(vec2 q) {
    vec2 i = floor(q);
    vec2 f = q - i;
    f = f * f * (3.0 - 2.0 * f);
    float a = waterLatticeHash(i + vec2(71.0, 13.0));
    float b = waterLatticeHash(i + vec2(72.0, 13.0));
    float c = waterLatticeHash(i + vec2(71.0, 14.0));
    float d = waterLatticeHash(i + vec2(72.0, 14.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float seaContourRows(vec2 cell) {
    float n = seaNoise(cell / vec2(${SEA_CONTOUR_CELL[0].toFixed(1)}, ${SEA_CONTOUR_CELL[1].toFixed(1)})) * 0.7
        + seaNoise(cell / vec2(${(SEA_CONTOUR_CELL[0] * 0.29).toFixed(1)}, ${(SEA_CONTOUR_CELL[1] * 0.36).toFixed(1)}) + vec2(17.0, 5.0)) * 0.3;
    return floor((n - 0.5) * 2.0 * ${SEA_CONTOUR_ROWS.toFixed(1)} + 0.5);
}
// One soft gap per run, staggered by wave and displaced inside the run.
// The lee damps the long forms only. Contact foam and wakes keep their own masks.
float swellRun(vec2 p, float along, float band) {
    float run = along / ${SWELL_CHOP_RUN.toFixed(1)} + band * 0.375
        + 0.24 * (seaNoise(p / vec2(113.0, 49.0)) - 0.5);
    float gap = 0.29 + 0.42 * waterLatticeHash(vec2(floor(run) + 83.0, band));
    vec2 d = (p - vec2(${SWELL_LEE.map(v => v.toFixed(1)).join(', ')})) / vec2(108.0, 112.0);
    float width = 0.01 + 0.04 * fract(gap * 7.0);
    return smoothstep(width, width + 0.185, abs(fract(run) - gap)) * smoothstep(0.06, 1.0, dot(d, d));
}
float chopPhase(vec2 p) {
    return dot(p, vec2(${SWELL_SET_NORMAL[0].toFixed(2)}, 1.0)) / ${SWELL_CHOP_PERIOD.toFixed(1)}
        + ${SWELL_CHOP_WARP.toFixed(2)} * seaNoise(p / vec2(${SWELL_CHOP_WARP_CELL[0].toFixed(1)}, ${SWELL_CHOP_WARP_CELL[1].toFixed(1)}) + vec2(41.0, 23.0));
}
// Low sunlight catches the faces of the existing chop. Leave a different
// quiet interval behind each crest, shared by the warm sky and its dashes.
float goldRoad(vec2 cell) {
    vec2 p = vec2(floor(cell.x / 3.0) * 3.0 + 1.0, cell.y);
    float c = chopPhase(p);
    float hollow = 0.25 + 0.50 * waterLatticeHash(vec2(floor(c), 97.0));
    float along = dot(p, vec2(1.0, -${SWELL_SET_NORMAL[0].toFixed(2)}));
    float run = swellRun(p, along * 1.4, floor(c));
    float quiet = 0.02 + 0.06 * fract(hollow * 7.0);
    return smoothstep(quiet, quiet + 0.14, abs(fract(c) - hollow)) * (0.30 + 0.70 * run);
}
float glintDash(vec2 p, vec2 fragPx, vec4 glint, float texelPx, float tick) {
    if (glint.z < 0.5 || glint.y <= 0.0) return 0.0;
    bool moon = glint.z > 2.5;
    // The pale day path is a broad sparse sparkle (3.2): a wider base under a
    // high sun (its grow rate is wider too, see GpuFrameState resolveWaterFx), thinning as
    // texels grow past NOON_GLINT_FULL_TEXEL backing px, so a close zoom shows
    // single glints, not a field of dashes.
    bool pale = glint.z > 1.5 && !moon;
    float base = pale ? ${GLINT_NOON_BASE.toFixed(1)} : 5.0;
    float halfWidth = (base + fragPx.y * glint.w) * (moon ? 0.95 : 1.0);
    float weight = 1.0 - abs(fragPx.x - glint.x) / max(texelPx, 1e-3) / halfWidth;
    if (weight <= 0.0) return 0.0;
    if (moon) {
        // NE P3.3 — wider moon road, denser dashes, and bright silver stop.
        vec2 cell = floor(floor(p) / vec2(6.0, 1.0));
        float life = floor((tick + floor(waterHash12(cell + vec2(37.0, 5.0)) * ${MOON_DASH_HOLD.toFixed(1)})) / ${MOON_DASH_HOLD.toFixed(1)});
        if (waterHash12(cell + vec2(life * 5.0, life * 2.0)) >= 0.28 * glint.y * pow(weight, 1.25)) return 0.0;
        return waterHash12(cell + vec2(5.0, life * 11.0)) < weight * 0.85 ? 2.0 : 1.0;
    }
    vec2 cell = floor(floor(p) / vec2(3.0, 1.0));
    float density = ${GLINT_DASH_DENSITY.toFixed(2)} * (pale ? min(1.0, ${NOON_GLINT_FULL_TEXEL.toFixed(1)} / max(texelPx, 1e-3)) : 1.0);
    float glintTick = pale
        ? floor((tick + floor(waterHash12(cell + vec2(37.0, 5.0)) * ${NOON_DASH_HOLD.toFixed(1)})) / ${NOON_DASH_HOLD.toFixed(1)})
        : tick;
    float roll = waterHash12(cell + vec2(glintTick * 7.0, glintTick * 3.0));
    float threshold = density * glint.y * weight;
    if (roll >= threshold || (!pale && roll >= threshold * goldRoad(p))) return 0.0;
    return waterHash12(cell + vec2(5.0, glintTick * 11.0)) < weight ? 2.0 : 1.0;
}
// SEA-2 — whether a texel lies inside the sun's road (glintDash's lane, a
// sun path only, never the moon's): the warm sky stays inside it.
bool inSunRoad(vec2 p, vec2 fragPx, vec4 glint, float texelPx) {
    if (glint.z < 0.5 || glint.z > 2.5 || glint.y <= 0.0) return false;
    float base = glint.z > 1.5 ? ${GLINT_NOON_BASE.toFixed(1)} : 5.0;
    return abs(fragPx.x - glint.x) / max(texelPx, 1e-3) < base + fragPx.y * glint.w
        && (glint.z > 1.5 || goldRoad(p) > 0.5);
}
vec3 seaPathCap(vec3 c) {
    float l = 0.5 * (max(c.r, max(c.g, c.b)) + min(c.r, min(c.g, c.b)));
    return l > 0.70 ? c * (0.70 / l) : c;
}
// NE P3.3b — named moon-path night lift constants (shared by in-map water and open sea).
const float MOON_PATH_UNGRADE_MIX = ${MOON_PATH_UNGRADE_MIX.toFixed(2)};
const vec3 MOON_PATH_SILVER_TINT = vec3(${MOON_PATH_SILVER_TINT.map(v => v.toFixed(2)).join(', ')});
const float OPEN_SEA_HORIZON_Y = ${OCEAN_HORIZON_WORLD_Y.toFixed(1)};
// 3.3 / N3 — long swell contours: smooth world-anchored fields in whole
// world rows (every seam they bend is a stepped staircase), so the open
// sea's horizontal seams wander instead of ruling straight lines across the
// frame. No clock.
//  - seaSeamRows: the depth-stop seams (CoastBake seaSeamRowsAt is its exact
//    CPU twin, which the terrain bake's outer shelf and in-map clamp read):
//    one 1-D contour per seam band on an integer hash, periodic over
//    SEA_SEAM_PERIOD world px so the Canvas strip can tile it.
//  - seaContourRows: the reflection band's and the aerial haze's seams on
//    water (GPU only, the same function in the scene and the composite).
float seaSeamLattice(float k, float salt) {
    highp uint h = (uint(int(k)) * 1597334677u) ^ (uint(int(salt) + 4096) * 3812015801u);
    h = (h ^ (h >> 16u)) * 2246822519u;
    h ^= h >> 13u;
    return float(h >> 8u) / 16777216.0;
}
float seaSeamOctave(float x, float lx, float salt) {
    float cells = ${SEA_SEAM_PERIOD.toFixed(1)} / lx;
    float k = floor(x / lx);
    float f = (x - k * lx) / lx;
    float s = f * f * (3.0 - 2.0 * f);
    float k0 = k - floor(k / cells) * cells;
    float k1 = k0 + 1.0 < cells ? k0 + 1.0 : 0.0;
    float a = seaSeamLattice(k0, salt);
    float b = seaSeamLattice(k1, salt);
    return a + (b - a) * s;
}
float seaSeamRows(vec2 cell) {
    float t = cell.y - OPEN_SEA_HORIZON_Y;
    if (t < ${SEA_SEAM_BAND.toFixed(1)} * 0.5 || t >= ${SEA_SEAM_BAND.toFixed(1)} * 3.5) return 0.0;
    float band = floor((t + ${SEA_SEAM_BAND.toFixed(1)} * 0.5) / ${SEA_SEAM_BAND.toFixed(1)});
    float n = seaSeamOctave(cell.x, ${SEA_SEAM_OCTAVES[0].toFixed(1)}, band * 2.0) * 0.7
        + seaSeamOctave(cell.x, ${SEA_SEAM_OCTAVES[1].toFixed(1)}, band * 2.0 + 1.0) * 0.3;
    return floor((n - 0.5) * 2.0 * ${SEA_SEAM_ROWS.toFixed(1)} + 0.5);
}
// Tiles past the island diamond (CoastBake's outer-shelf \`excess\`: Euclidean
// in tile space, so its contours round past the map corners); 0 in the map.
float islandExcess(vec2 w) {
    vec2 uv = vec2(w.y / ${TILE_HEIGHT.toFixed(1)} + w.x / ${TILE_WIDTH.toFixed(1)}, w.y / ${TILE_HEIGHT.toFixed(1)} - w.x / ${TILE_WIDTH.toFixed(1)});
    vec2 edge = clamp(uv, vec2(-0.44), vec2(${(MAP_SIZE - 0.56).toFixed(2)}));
    return length(uv - edge);
}
// 3.3 (a) — how near the island a sea texel is, from its excess: 0.6 in the
// map, 1 on the outer shelf (1.5 tiles out, where the swell shoals), 0 past
// SWELL_NEAR_FADE tiles. Continuous across the map edge (excess 0 there).
float seaNear(float excess) {
    return excess < 1.5 ? mix(0.6, 1.0, excess / 1.5) : clamp(1.0 - (excess - 1.5) / ${SWELL_NEAR_FADE.toFixed(1)}, 0.0, 1.0);
}
// 3.3 (a) — the swell's set coordinate at world texel p: whole units count
// sets, fract x SWELL_SET_PERIOD is the rows below the set's crest. Sets run
// near level along SWELL_SET_NORMAL, bent by two octaves of a slow field.
float swellPhase(vec2 p) {
    return (dot(p, vec2(${SWELL_SET_NORMAL[0].toFixed(2)}, 1.0)) + u_swellDrift) / ${SWELL_SET_PERIOD.toFixed(1)}
        + ${SWELL_SET_WARP.toFixed(2)} * seaNoise(p / vec2(${SWELL_WARP_CELL[0].toFixed(1)}, ${SWELL_WARP_CELL[1].toFixed(1)}) + vec2(3.0, 11.0))
        + ${SWELL_SET_WARP_FINE.toFixed(2)} * seaNoise(p / vec2(${SWELL_WARP_FINE_CELL[0].toFixed(1)}, ${SWELL_WARP_FINE_CELL[1].toFixed(1)}) + vec2(29.0, 5.0))
        + ${SWELL_SET_WARP_MID.toFixed(2)} * seaNoise(p / vec2(${SWELL_WARP_MID_CELL[0].toFixed(1)}, ${SWELL_WARP_MID_CELL[1].toFixed(1)}) + vec2(61.0, 19.0));
}
// A set's height (0 calm .. 1) at \`along\` (world px along the set) on set
// \`set\`: value noise over SWELL_AMP_RUN modulated by SWELL_PACKET_RUN.
float swellHeight(float along, float set) {
    float base = clamp((seaNoise(vec2(along / ${SWELL_AMP_RUN.toFixed(1)} + 17.0, set * 7.3)) - ${SWELL_AMP_FLOOR.toFixed(2)}) / ${SWELL_AMP_SPAN.toFixed(2)}, 0.0, 1.0);
    if (base <= 0.0) return 0.0;
    float packet = clamp((seaNoise(vec2(along / ${SWELL_PACKET_RUN.toFixed(1)} + set * 3.7 + 53.0, set * 2.9 + 11.0)) - ${SWELL_PACKET_FLOOR.toFixed(2)}) / ${SWELL_PACKET_SPAN.toFixed(2)}, 0.0, 1.0);
    return base * packet;
}
// A set's crest at world texel p (\`s\` its swellPhase): SWELL_CREST_ROWS rows
// on the crest, broken along the set into one stroke per SWELL_CREST_RUN
// cell (0.34-0.80 of the cell, SWELL_CREST_GAPS of the cells none), drawn only
// where the set runs high at the stroke's centre; the stroke's last texels
// step down 2:1 into the trough. 0 none, 1 the underline, 2 the lead row.
float swellCrest(vec2 p, float s) {
    float rowsIn = fract(s) * ${SWELL_SET_PERIOD.toFixed(1)};
    if (rowsIn >= ${(SWELL_CREST_ROWS + 2).toFixed(1)}) return 0.0;
    float set = floor(s);
    float along = dot(p, vec2(1.0, -${SWELL_SET_NORMAL[0].toFixed(2)}));
    float jit = waterHash12(vec2(set, 5.0));
    float k = floor(along / ${SWELL_CREST_RUN.toFixed(1)} + jit);
    if (waterHash12(vec2(k + 13.0, set * 7.0 + 3.0)) < ${SWELL_CREST_GAPS.toFixed(2)}) return 0.0;
    float centre = (k - jit + 0.5) * ${SWELL_CREST_RUN.toFixed(1)};
    float halfLen = ${(SWELL_CREST_RUN * 0.5).toFixed(1)} * (0.34 + 0.46 * waterHash12(vec2(k + 5.0, set + 1.0)));
    float dx = abs(along - centre);
    if (dx >= halfLen || swellRun(p, along, floor(s)) < 0.5 || swellHeight(centre, set) <= ${SWELL_CREST_HEIGHT.toFixed(2)}) return 0.0;
    float r = rowsIn - floor(max(0.0, dx - halfLen + 4.0) * 0.5);
    return r < 0.0 ? 0.0 : (r < 1.0 ? ${SWELL_CREST_RISE[0].toFixed(1)} : (r < ${SWELL_CREST_ROWS.toFixed(1)} ? ${SWELL_CREST_RISE[1].toFixed(1)} : 0.0));
}
// 3.3 (a) / 3.4 — static swell caps on the sea (in-map open water, the sea's
// shelf and the open sea alike, so they cross the map edge unbroken), for a
// texel whose swellPhase is \`s\`. Each set leads with its crest strokes
// (swellCrest). A cap is a 3-7 texel lead row with a solid trail row beneath
// it two texels shorter, one per SWELL_CAP_CELL texel cell on a
// half-staggered grid. Caps gather into crest clusters: one 2.5:1 cluster per
// SWELL_CLUSTER_CELL cell, present at 0.10 far out to 0.45 near the island
// (3.3 (a)'s presence), SWELL_SET_GAIN x over each set's lit slope and crest
// and SWELL_GAP_GAIN x in the calm between, so the sea reads in sets of crest
// clusters at z1, never an even grain. Inside a cluster SWELL_CLUSTER_CAPS of
// the cells carry a cap; between clusters a sparse background
// (SWELL_LONE_CAPS far to near). A C-W3 cat's paw (\`paw\`, from its gust)
// adds clusters: the wind lays a patch of extra caps. A cluster's leads are
// two stops lighter, a lone cap's one (two where the swell shoals near the
// island); the trail one. Static (no clock).
// Returns the stops lighter: 0 none, 1, 2.
float swellCap(vec2 p, float s, float near, float paw) {
    float crest = swellCrest(p, s);
    if (crest > 0.5) return crest + u_crestFlash;
    float row = floor(p.y / ${SWELL_CAP_CELL[1].toFixed(1)});
    float x = p.x + mod(row, 2.0) * ${(SWELL_CAP_CELL[0] * 0.5).toFixed(1)};
    vec2 k = vec2(floor(x / ${SWELL_CAP_CELL[0].toFixed(1)}), row);
    // The cap cell's centre (world texels) decides its cluster, so a cluster
    // edge never cuts a cap.
    vec2 centre = vec2(k.x * ${SWELL_CAP_CELL[0].toFixed(1)} + ${(SWELL_CAP_CELL[0] * 0.5).toFixed(1)} - mod(row, 2.0) * ${(SWELL_CAP_CELL[0] * 0.5).toFixed(1)}, (row + 0.5) * ${SWELL_CAP_CELL[1].toFixed(1)});
    bool inSet = fract(swellPhase(centre) + ${SWELL_SET_LEAD.toFixed(2)}) < ${SWELL_SET_SHARE_OPEN.toFixed(2)};
    // Near the island the swell shoals and breaks up: the calm gaps between
    // sets fill with clusters too (the gap gain rises to 1 as near^2).
    float clusters = mix(0.10, 0.45, near) * (inSet ? ${SWELL_SET_GAIN.toFixed(2)} : mix(${SWELL_GAP_GAIN.toFixed(2)}, 1.0, near * near)) + paw;
    float crow = floor(centre.y / ${SWELL_CLUSTER_CELL[1].toFixed(1)});
    float cx = centre.x + mod(crow, 2.0) * ${(SWELL_CLUSTER_CELL[0] * 0.5).toFixed(1)};
    vec2 ck = vec2(floor(cx / ${SWELL_CLUSTER_CELL[0].toFixed(1)}), crow);
    bool inCluster = false;
    if (waterLatticeHash(ck + vec2(101.0, 7.0)) < clusters) {
        vec2 at = (ck + 0.35 + 0.3 * vec2(waterLatticeHash(ck + vec2(103.0, 9.0)), waterLatticeHash(ck + vec2(107.0, 3.0)))) * vec2(${SWELL_CLUSTER_CELL[0].toFixed(1)}, ${SWELL_CLUSTER_CELL[1].toFixed(1)});
        vec2 d = (vec2(cx, centre.y) - at) / vec2(${(SWELL_CLUSTER_CELL[0] * 0.5).toFixed(1)}, ${(SWELL_CLUSTER_CELL[1] * 0.5).toFixed(1)});
        inCluster = dot(d, d) < 1.0;
    }
    float presence = inCluster ? ${SWELL_CLUSTER_CAPS.toFixed(2)} : mix(${SWELL_LONE_CAPS[0].toFixed(3)}, ${SWELL_LONE_CAPS[1].toFixed(2)}, near);
    if (waterLatticeHash(k + vec2(211.0, 17.0)) >= presence) return 0.0;
    vec2 local = vec2(x - k.x * ${SWELL_CAP_CELL[0].toFixed(1)}, p.y - row * ${SWELL_CAP_CELL[1].toFixed(1)});
    float len = 3.0 + floor(waterLatticeHash(k + vec2(223.0, 5.0)) * 5.0);
    float x0 = floor(waterLatticeHash(k + vec2(227.0, 41.0)) * (${SWELL_CAP_CELL[0].toFixed(1)} - len));
    float y0 = floor(waterLatticeHash(k + vec2(229.0, 83.0)) * ${(SWELL_CAP_CELL[1] - 1).toFixed(1)});
    if (local.y == y0 && local.x >= x0 && local.x < x0 + len) {
        return inCluster || near > 0.8 ? 2.0 : 1.0;
    }
    return local.y == y0 + 1.0 && local.x >= x0 + 1.0 && local.x < x0 + len - 1.0 ? 1.0 : 0.0;
}
// 3.3 (a) — how far world texel p sits past the sun-key ring (iso px, x and
// 2y from the ring's centre SEA_KEY_SHIFT toward the upper-left key, less
// SEA_KEY_REACH, the edge wandering on value noise): negative inside.
float seaKeyReach(vec2 p) {
    vec2 d = vec2(p.x + 0.5 - ${SEA_KEY_SHIFT[0].toFixed(1)}, (p.y + 0.5 - ${((MAP_SIZE - 1) * TILE_HEIGHT * 0.5 + SEA_KEY_SHIFT[1]).toFixed(1)}) * 2.0);
    return length(d) - ${SEA_KEY_REACH.toFixed(1)} + (seaNoise(p / vec2(700.0, 350.0) + vec2(5.0, 9.0)) - 0.5) * ${(2 * SEA_KEY_WOBBLE).toFixed(1)};
}
// A swell's form at \`rowsIn\` rows below its crest (\`crestRows\` of crest,
// \`period\` rows to the next): +1 inside its trough (the \`trough\` rows under
// the crest), -1 on its lit slope (the \`lit\` rows above the next crest),
// each eased in over a Bayer turnaround feather (SWELL_TURN_ROWS rows, at
// most 45 % of the band), solid to 55 % and Bayer-faded over the rest; else 0.
float swellForm(float rowsIn, float period, float crestRows, float lit, float trough, float order) {
    float tin = rowsIn - crestRows;
    float turnT = max(min(${SWELL_TURN_ROWS.toFixed(1)}, trough * 0.45), 1e-4);
    if (tin >= 0.0 && tin < trough && (tin >= turnT || order < tin / turnT)
        && (tin < trough * 0.55 || order >= (tin - trough * 0.55) / max(trough * 0.45, 1e-4))) return 1.0;
    float lin = period - rowsIn;
    float linBody = lin - min(1.0, lit * 0.25);
    float turnL = max(min(${SWELL_TURN_ROWS.toFixed(1)}, lit * 0.45), 1e-4);
    return linBody > 0.0 && lin < lit && (linBody >= turnL || order < linBody / turnL)
        && (lin < lit * 0.55 || order >= (lin - lit * 0.55) / max(lit * 0.45, 1e-4)) ? -1.0 : 0.0;
}
// 3.3 (a) — the sea body's stop at an open-water texel p (in-map water as
// deep as the open sea, or the open sea) over its horizon stop \`stop\`, \`s\`
// its swellPhase: the set's form (its lit slope SWELL_LIT_STEPS stops lighter
// above the crest, never past SWELL_LIT_FLOOR, its trough one stop darker below it, each scaled by the set's
// height and widening, the lit slope, or narrowing, the trough, with the sun
// key; the trough stilled near the island), else the chop's form; taking
// over from the horizon's stops across SEA_BODY_ROWS on a Bayer ramp. 0..6
// (6 is WATER_TROUGH, one stop below the deepest). Static (no clock).
float seaBodyBend(float x, float band) {
    float wide = (0.7 * seaSeamOctave(x, 320.0, 2.0 * band) + 0.3 * seaSeamOctave(x, 128.0, 2.0 * band + 1.0) - 0.5) * 28.0;
    float fine = abs(mod(x + 19.0 * band, 128.0) - 64.0) / 16.0 - 2.0;
    if (band < 7.0) { return clamp(floor(wide + 0.5), -14.0, 14.0); }
    return clamp(floor(wide + fine + 0.5), -14.0, 14.0);
}
vec3 seaReceiver(vec3 color) {
    float limit = waterMaxSat();
    vec3 c = capSaturation(color, limit);
    float cap = min(1.0, RECEIVER_LUMA_CEILING / max(dot(c, GRADE_LUMA), 1e-4));
    vec3 bytes = floor(clamp(c * cap, vec3(0.0), vec3(1.0)) * 255.0);
    // Floor at landing to preserve the value ceiling, then fit the largest channel.
    float lo = min(bytes.r, min(bytes.g, bytes.b));
    return min(bytes, vec3(floor(lo / (1.0 - limit) + 1e-5))) / 255.0;
}
int fresnelCourse(vec2 cell) {
    for (int i = 0; i < 3; i++) {
        float distanceY = cell.y - SEA_FRESNEL_Y[i];
        if (distanceY < -${SEA_FRESNEL_REACH.toFixed(1)}) { return i; }
        if (distanceY < ${SEA_FRESNEL_REACH.toFixed(1)}) {
            float bend = seaBodyBend(cell.x, SEA_FRESNEL_BANDS[i]);
            if (distanceY - bend + ${SEA_FRESNEL_SEAM.toFixed(1)} <= waterBayer4(cell) * ${(2 * SEA_FRESNEL_SEAM).toFixed(1)}) { return i; }
        }
    }
    return 3;
}
vec3 applyWaterSky(vec3 baseColor, int course) {
    if (course == 3) { return applyFlatWaterSky(baseColor); }
    vec3 color = capSaturation(baseColor, mix(waterMaxSat(), 0.28, u_faceExtra.w * SEA_FRESNEL_FAR[course]));
    float weight = max(u_waterSky.w, SEA_FRESNEL_WEIGHT[course] * u_skyFar.w);
    vec3 sky = mix(u_waterSky.rgb, u_seaSky, SEA_FRESNEL_FAR[course]);
    float y = dot(color, GRADE_LUMA);
    float skyY = max(1e-4, dot(sky, GRADE_LUMA));
    vec3 targetSky = clamp(sky * (min(max(skyY, y), y * ${SEA_FRESNEL_LIFT.toFixed(2)}) / skyY), vec3(0.0), vec3(1.0));
    uvec3 bed = uvec3(floor(decodeSrgb(color) * 65535.0 + 0.5));
    uvec3 ray = uvec3(floor(decodeSrgb(targetSky) * 65535.0 + 0.5));
    uint f = uint(floor(weight * 256.0 + 0.5));
    uvec3 landed = ((256u - f) * bed + f * ray + uvec3(128u)) / uvec3(256u);
    vec3 c = encodeSrgb(vec3(landed) / 65535.0);
    return c * min(1.0, RECEIVER_LUMA_CEILING / max(dot(c, GRADE_LUMA), 1e-4));
}
float seaBodyStop(vec2 p, float s, float stop, float excess, float order) {
    float start = ${SEA_BODY_ROWS[0].toFixed(1)} - seaBodyBend(p.x, 7.0);
    float end = ${SEA_BODY_ROWS[1].toFixed(1)} - seaBodyBend(p.x, 8.0);
    if (clamp((p.y - OPEN_SEA_HORIZON_Y - start) / (end - start), 0.0, 1.0) <= order) return stop;
    float key = clamp(0.5 - seaKeyReach(p) / ${SEA_KEY_SPAN.toFixed(1)}, 0.0, 1.0);
    float calm = clamp((excess - ${SWELL_CALM_TILES[0].toFixed(1)}) / ${(SWELL_CALM_TILES[1] - SWELL_CALM_TILES[0]).toFixed(1)}, 0.0, 1.0);
    float farCalm = clamp((excess - ${SWELL_FAR_CALM_TILES[0].toFixed(1)}) / ${(SWELL_FAR_CALM_TILES[1] - SWELL_FAR_CALM_TILES[0]).toFixed(1)}, 0.0, 1.0);
    float troughCalm = calm * (1.0 - 0.35 * farCalm);
    float along = dot(p, vec2(1.0, -${SWELL_SET_NORMAL[0].toFixed(2)}));
    // Both sides of a crest take their envelope from that crest.
    float wave = floor(s + 0.5);
    float h = swellHeight(along, wave) * swellRun(p, along, wave)
        * (0.24 + 0.62 * seaNoise(vec2(along / 82.0, wave + 5.0)));
    float form = h > 0.0 ? swellForm(fract(s) * ${SWELL_SET_PERIOD.toFixed(1)}, ${SWELL_SET_PERIOD.toFixed(1)}, ${SWELL_CREST_ROWS.toFixed(1)},
        mix(${SWELL_LIT_ROWS[0].toFixed(1)}, ${SWELL_LIT_ROWS[1].toFixed(1)}, key) * h,
        mix(${SWELL_TROUGH_ROWS[0].toFixed(1)}, ${SWELL_TROUGH_ROWS[1].toFixed(1)}, key) * h * troughCalm, order) : 0.0;
    if (form == 0.0) {
        float c = chopPhase(p);
        float chop = floor(c + 0.5);
        float ch = clamp((seaNoise(vec2(along / ${SWELL_CHOP_RUN.toFixed(1)} + 7.0, chop * 5.1)) - ${SWELL_CHOP_FLOOR.toFixed(2)}) / ${SWELL_AMP_SPAN.toFixed(2)}, 0.0, 1.0)
            * (1.0 - 0.30 * farCalm) * swellRun(p, along * 1.4, chop);
        if (ch > 0.0) {
            form = swellForm(fract(c) * ${SWELL_CHOP_PERIOD.toFixed(1)}, ${SWELL_CHOP_PERIOD.toFixed(1)}, 0.0,
                mix(${SWELL_CHOP_LIT_ROWS[0].toFixed(1)}, ${SWELL_CHOP_LIT_ROWS[1].toFixed(1)}, key) * ch,
                mix(${SWELL_CHOP_TROUGH_ROWS[0].toFixed(1)}, ${SWELL_CHOP_TROUGH_ROWS[1].toFixed(1)}, key) * ch * troughCalm, order);
        }
    }
    if (form < 0.0) {
        float litSteps = order >= farCalm ? ${SWELL_LIT_STEPS.toFixed(1)} : 1.0;
        return max(stop - litSteps, min(stop, ${SWELL_LIT_FLOOR.toFixed(1)}));
    }
    return clamp(stop + form, 0.0, 6.0);
}
const float OPEN_SEA_REACH = ${OPEN_SEA_LIGHT_REACH.toFixed(1)};
const float OPEN_SEA_DEEPEST = ${OPEN_SEA_DEEPEST.toFixed(1)};
const float OPEN_SEA_SEAM = ${OPEN_SEA_STOP_SEAM.toFixed(5)};
// The open sea's continuous depth at a world texel, its stop seams bent by
// seaSeamRows (CoastBake openSeaDepthAt).
float openSeaDepth(vec2 cell) {
    return 2.0 + (OPEN_SEA_DEEPEST - 2.0) * clamp((cell.y + 0.5 + seaSeamRows(cell) - OPEN_SEA_HORIZON_Y) / OPEN_SEA_REACH, 0.0, 1.0);
}
float openSeaStop(float depth, float order) {
    float stop = floor(depth);
    float frac = depth - stop;
    if (stop < OPEN_SEA_DEEPEST && frac > 1.0 - OPEN_SEA_SEAM && (frac - (1.0 - OPEN_SEA_SEAM)) / OPEN_SEA_SEAM > order) stop += 1.0;
    return min(stop, OPEN_SEA_DEEPEST);
}`;

// 3.3 / 3.4 — the sea's weather courses, shared by the in-map open water
// (SCENE_FRAGMENT applyWaterState, texels as deep as the open sea on their
// row) and the open sea (COMPOSITE_FRAGMENT shadeOpenSea), so each crosses
// the map edge unbroken (no reach fade from the island diamond):
//  - the sunlit course: one stop lighter where the (seamed) cloud field is
//    below u_seaSunlit (0 = off: no clouds, no sun, or MINIMAL);
//  - C-W3 cat's paws: where a gust (bilinear R8 field, u_seaGustRect origin
//    and texel size; z 0 = calm) ruffled by a static octave of the cloud tile
//    stretched 3:1 along the wind crosses SEA_PAW_THRESHOLD, the wind lays
//    extra swell caps (`seaPawCaps`, the presence `swellCap` adds), denser
//    with the gust. No flat darkening and no separate speckle.
// Needs ATMOSPHERE_COURSES_GLSL (u_cloudTile) and waterHash12.
export const SEA_WEATHER_GLSL = `
uniform float u_seaSunlit;
// SEA-1 — the sunlit water's lift in whole stops (GpuFrameState seaSunLift:
// sea1 x the C2 sun band, veiled by fog; 0 = off).
uniform float u_seaLift;
// SEA-2 / SEA-3 (GpuFrameState resolveSeaState, GpuWorldPolicy SEA_STATE):
// x the sky's share on lit open water (0 = off), y the sea state (-1 off =
// today's sea, 0 calm, 1 breeze, 2 fresh, 3 storm), z the whitecap streaks'
// downwind shift (whole world px, wrapped non-negative), w the streak
// density signed by the wind (< 0: the wind blows toward -x).
uniform vec4 u_seaState;
bool seaCalm() { return u_seaState.y > -0.5 && u_seaState.y < 0.5; }
bool seaFresh() { return u_seaState.y > 1.5 && u_seaState.y < 2.5; }
// SEA-3 — a calm sea's glassy lanes: long low bands of the cloud tile, static.
bool seaCalmLane(vec2 p) {
    return textureLod(u_cloudTile, fract(p / vec2(${SEA_STATE.lane.map(v => v.toFixed(1)).join(', ')}) + vec2(${SEA_STATE.laneOffset.map(v => v.toFixed(2)).join(', ')})), 0.0).r > ${SEA_STATE.laneThreshold.toFixed(2)};
}
// SEA-3 — a fresh sea's whitecap streak rows at world texel p: 2 a streak's
// two downwind texels (FOAM), 1 the rest of it (one stop lighter), else 0.
// Integer lattice hashes on whole texels: bit-exact on every backend.
float seaStreakAt(vec2 p) {
    float density = abs(u_seaState.w);
    if (density <= 0.0) return 0.0;
    float row = floor(p.y / ${SEA_STATE.streakRow.toFixed(1)});
    if (p.y - row * ${SEA_STATE.streakRow.toFixed(1)} > 0.5) return 0.0;
    float x = p.x - u_seaState.z;
    float seg = floor(x / ${SEA_STATE.streakCell.toFixed(1)});
    if (waterLatticeHash(vec2(seg, row) + vec2(401.0, 19.0)) >= density) return 0.0;
    float len = ${SEA_STATE.streakLength[0].toFixed(1)} + floor(waterLatticeHash(vec2(seg, row) + vec2(409.0, 23.0)) * ${SEA_STATE.streakLength[1].toFixed(1)});
    float local = x - seg * ${SEA_STATE.streakCell.toFixed(1)};
    if (local >= len) return 0.0;
    float lead = u_seaState.w < 0.0 ? local : len - 1.0 - local;
    return lead < 2.0 ? 2.0 : 1.0;
}
// SEA-2 — the sky's hue at the water's own value (no lift), share w.
vec3 seaSkyHue(vec3 c, vec3 sky, float w) {
    float ls = dot(sky, GRADE_LUMA);
    if (ls < 0.01) return c;
    float l = dot(c, GRADE_LUMA);
    return clamp(mix(c, sky * (l / ls), w), 0.0, 1.0);
}
uniform sampler2D u_seaGust;
uniform vec4 u_seaGustRect;
// SEA-1 — open water's body stop under the sun: outside the cloud shade (m,
// the seamed field, under the rim's threshold; everywhere under a clear sky)
// it rises \`lift\` stops (seaSunLift), inside it one stop less (the shade sits
// one stop below the lit water), never past SEA_SUN_LIFT_FLOOR, so the far
// rows never turn shoal-coloured and the swell's lit slope, body and trough
// stay three tones inside the lit water.
float seaLiftedStop(float stop, float lift, float m, float order) {
    // In the cloud shade the water sits one stop below the lit water.
    if (u_cloud.z > 0.0 && m >= u_cloudThresholds.x) lift -= 1.0;
    // r2 — a stop arriving with the sun sweeps in on the sea's own Bayer
    // order (the lift is in sixteenths), never the whole sea in one frame.
    lift = floor(lift + order);
    if (lift <= 0.0) return stop;
    return max(stop - lift, min(stop, ${SEA_SUN_LIFT_FLOOR.toFixed(1)}));
}
float seaGustAt(vec2 cell) {
    if (u_seaGustRect.z <= 0.0) return 0.0;
    vec2 g = (cell + 0.5 - u_seaGustRect.xy) / (u_seaGustRect.zw * 128.0);
    if (any(lessThan(g, vec2(0.0))) || any(greaterThanEqual(g, vec2(1.0)))) return 0.0;
    return textureLod(u_seaGust, g, 0.0).r;
}
// PERF-01 — exact integer bilinear gust lookup for sharp grass-gust thresholds.
float seaGustIntAt(vec2 cell) {
    if (u_seaGustRect.z <= 0.0) return 0.0;
    ivec2 num = ivec2(floor(cell)) * 2 + ivec2(1) - ivec2(floor(u_seaGustRect.xy)) * 2;
    ivec2 den = ivec2(floor(u_seaGustRect.zw)) * 2;
    if (num.x < 0 || num.y < 0 || num.x >= den.x * 128 || num.y >= den.y * 128) return 0.0;
    ivec2 s = clamp(ivec2((uvec2(num) * 256u) / uvec2(den)) - ivec2(128), ivec2(0), ivec2(32512));
    ivec2 p0 = clamp(s >> 8, ivec2(0), ivec2(127));
    ivec2 p1 = clamp(p0 + ivec2(1), ivec2(0), ivec2(127));
    ivec2 f = s & ivec2(255);
    int a = int(texelFetch(u_seaGust, ivec2(p0.x, p0.y), 0).r * 255.0 + 0.5);
    int b = int(texelFetch(u_seaGust, ivec2(p1.x, p0.y), 0).r * 255.0 + 0.5);
    int c = int(texelFetch(u_seaGust, ivec2(p0.x, p1.y), 0).r * 255.0 + 0.5);
    int d = int(texelFetch(u_seaGust, ivec2(p1.x, p1.y), 0).r * 255.0 + 0.5);
    int top = a * 256 + (b - a) * f.x;
    int bot = c * 256 + (d - c) * f.x;
    return float(top * 256 + (bot - top) * f.y) / 16711680.0;
}
// The gust field is coarse (a texel spans tens of world px): a static detail
// octave of the cloud tile, stretched along the wind, breaks its bilinear
// edges into streaky ruffled patches.
bool seaPawAt(vec2 cell, float gust, float order) {
    if (gust <= 0.0) return false;
    float ruffle = textureLod(u_cloudTile, fract((cell + vec2(517.0, 229.0)) / vec2(768.0, 256.0)), 0.0).r;
    return gust + (ruffle - 0.5) * 0.36 + (order - 0.5) * 0.06 > ${SEA_PAW_THRESHOLD.toFixed(2)};
}
float seaPawCaps(vec2 cell, float order) {
    float gust = seaGustAt(cell);
    return seaPawAt(cell, gust, order) ? ${SEA_PAW_CAP_BASE.toFixed(2)} + ${SEA_PAW_CAP_GAIN.toFixed(2)} * gust : 0.0;
}
// Forecast squall: centre xy and half-width z (world px), strength w (0 = none);
// streak fall offset (world px, stepped on the motion clock).
uniform vec4 u_squall;
uniform float u_squallFall;
// The squall (and its E2-04 shower) at a sea cell, in cloud courses times its
// strength, 0 outside it: three courses in the core stepping out to one at
// the rim, so it reads darker than any cloud shadow it crosses, and 2-px rain
// streak columns hanging under the patch. n is the cell's cloud field
// (cloudNoiseAt); the rim dithers over a two-texel seam only.
float squallShade(vec2 cell, float n, float order) {
    if (u_squall.w <= 0.0) return 0.0;
    vec2 d = (cell + 0.5 - u_squall.xy) / vec2(u_squall.z, u_squall.z * 0.5);
    float edge = length(d) + (n - 0.5) * 0.5 + (order - 0.5) * 3.0 / u_squall.z;
    if (edge >= 1.0) return 0.0;
    float courses = edge < 0.5 ? 3.0 : edge < 0.78 ? 2.0 : 1.0;
    float h = waterHash12(vec2(floor(cell.x / 2.0), 409.0));
    if (h < 0.45 && mod(cell.y - u_squallFall + floor(h * 97.0), 24.0) < 12.0 + h * 10.0) courses += 1.0;
    return courses * u_squall.w;
}`;
export const SEA_WEATHER_UNIFORM_NAMES = ['u_seaSunlit', 'u_seaLift', 'u_seaState', 'u_seaGust', 'u_seaGustRect', 'u_squall', 'u_squallFall'];

// The water palette the scene pass compares against and writes (CoastBake
// COAST_PALETTE, 0..1). Constants, so a texel's membership is exact.
function glslRgb(rgb) {
    return `vec3(${rgb.map(channel => (channel / 255).toFixed(6)).join(', ')})`;
}
export function glslRgbArray(name, list) {
    return `const vec3 ${name}[${list.length}] = vec3[${list.length}](${list.map(glslRgb).join(', ')});`;
}

export const WATER_PALETTE_GLSL = [
    glslRgbArray('WATER_STOPS', COAST_PALETTE.stops),
    `const vec3 WATER_FOAM = ${glslRgb(COAST_PALETTE.foam)};`,
    `const vec3 WATER_FOAM_CREST = ${glslRgb(COAST_PALETTE.foamCrest)};`,
    `const vec3 WET_SAND = ${glslRgb(COAST_PALETTE.wetSand)};`,
    `const vec3 WET_SAND_DARK = ${glslRgb(COAST_PALETTE.wetSandDark)};`,
    glslRgbArray('SEABED_SPECKS', COAST_PALETTE.seabedSpecks),
    glslRgbArray('CAUSTICS', COAST_PALETTE.caustics),
    // The light cool cast every water texel takes (CoastBake WATER_CAST, the
    // Canvas layers' `waterSurfaceRgb`); the time-of-day hue is the C2 grade's job.
    `const vec3 WATER_CAST = vec3(${WATER_CAST.join(', ')});`,
    // 3.3 (a) — the open water's shown stop (seaBodyStop, 0..6) as albedo:
    // the depth stops, then the trough one stop below the deepest.
    `const vec3 WATER_TROUGH = ${glslRgb(COAST_PALETTE.trough)};`,
    'vec3 seaStopRgb(float stop) { return stop > 5.5 ? WATER_TROUGH : WATER_STOPS[int(max(stop, 0.0))]; }',
    // BI-8 — the summer surf glow's crest stop (C1 `surfGlow`).
    `const vec3 SURF_GLOW = ${glslRgb(SURF_GLOW_RGB)};`,
].join('\n');
