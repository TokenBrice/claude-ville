// Wave 10 (10.1 Stage A) — the WGSL twins of the water includes in
// GpuWorldRenderer: WATER_MOOD_GLSL, the swell half of SEA_SWELL_GLSL (the
// hash and seam/contour fields are wgsl/seam.js), SEA_WEATHER_GLSL and
// WATER_PALETTE_GLSL (WATER_WGSL, shared by the scene and the composite), and
// SCENE_FRAGMENT's water block from `sameColour` to `applyWaterState`
// (WATER_SCENE_WGSL, scene module only: it reads the coast lattice fields and
// the batch). Expression for expression the GLSL, every number interpolated
// from the same JS constants with the same formatting; GLSL `out` parameters
// are `ptr<function, T>`, GLSL uniforms are `frame.*` / `batch.*`
// (wgsl/common.js). Needs WGSL_COMMON (glslMod), SEAM_WGSL, and ATMOSPHERE_WGSL
// (cloudNoiseAt, cloudSeamField).
import {
    COAST_FIELD_FLAGS, RIVER_THREAD_AXES, COAST_PALETTE, DEPTH_BOUNDS, OPEN_SEA_DEEPEST, OPEN_SEA_LIGHT_REACH,
    OPEN_SEA_STOP_SEAM,
} from '../../SeaContract.js';
import {
    SEA_FRESNEL_LIFT, SEA_FRESNEL_REACH, SEA_FRESNEL_SEAM, WATER_CAST, WATER_FOAM_NIGHT_DIM, WATER_SKY_LIFT,
} from '../../CoastMood.js';
import {
    CANAL_ROW_SHADER,
    QUAY_STONE,
    DEEP_CREST_RUN,
    GLINT_DASH_DENSITY,
    GLINT_NOON_BASE,
    MOON_DASH_HOLD,
    NEAR_SHORE_DASH_DENSITY,
    NOON_DASH_HOLD,
    NOON_GLINT_FULL_TEXEL,
    SEA_BODY_ROWS,
    SEA_KEY_REACH,
    SEA_KEY_SHIFT,
    SEA_KEY_SPAN,
    SEA_KEY_WOBBLE,
    SUN_SPARK_SHARE,
    SEA_PAW_CAP_BASE,
    SEA_PAW_CAP_GAIN,
    SEA_PAW_THRESHOLD,
    STARLIGHT_DENSITY,
    STARLIGHT_HOLD,
    STILL_MIRROR_BREAK,
    STILL_PAW_ORDER,
    STILL_PAW_RIPPLE,
    SURF_GLOW_RGB,
    SWASH_PEEL_ROWS,
    SWASH_STEP_RATE,
    SWASH_STEP_TILES,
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
    SWELL_LEE,
    SWELL_LIT_FLOOR,
    SWELL_LIT_ROWS,
    SWELL_LIT_STEPS,
    SWELL_LONE_CAPS,
    SWELL_NEAR_FADE,
    SWELL_PACKET_FLOOR,
    SWELL_PACKET_RUN,
    SWELL_PACKET_SPAN,
    SWELL_SET_GAIN,
    SWELL_SET_LEAD,
    SWELL_SET_NORMAL,
    SWELL_SET_PERIOD,
    SWELL_SET_SHARE,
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
} from '../WorldLookConstants.js';
import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../../../config/constants.js';
import { DEEP_DASH_DENSITY } from '../GpuFrameState.js';
import { SEA_STATE, SEA_SUN_LIFT_FLOOR } from '../GpuWorldPolicy.js';

// GpuWorldRenderer glslRgb / glslRgbArray, in WGSL spelling: the same
// channel / 255 at six decimals, so both dialects hold the same f32.
function wgslRgb(rgb) {
    return `vec3f(${rgb.map(channel => (channel / 255).toFixed(6)).join(', ')})`;
}
function wgslRgbArray(name, list) {
    return `const ${name} = array<vec3f, ${list.length}>(${list.map(wgslRgb).join(', ')});`;
}

const WATER_MOOD_WGSL = /* wgsl */ `
fn applyFlatWaterSky(color: vec3f) -> vec3f {
    if (frame.waterSky.w <= 0.0) { return color; }
    let l = dot(color, vec3f(0.2126, 0.7152, 0.0722));
    let ls = max(1e-4, dot(frame.waterSky.rgb, vec3f(0.2126, 0.7152, 0.0722)));
    return clamp(mix(color, frame.waterSky.rgb * (min(max(ls, l), l * ${WATER_SKY_LIFT.toFixed(2)}) / ls), frame.waterSky.w), vec3f(0.0), vec3f(1.0));
}
fn applyWaterMood(color0: vec3f) -> vec3f {
    var color = color0;
    if (frame.waterMood.y > 0.0) {
        let l = dot(color, vec3f(0.2126, 0.7152, 0.0722));
        color = mix(color, l * vec3f(0.90, 1.04, 0.97), frame.waterMood.y * 0.72);
    }
    if (frame.waterMood.x > 0.0) {
        let l = dot(color, vec3f(0.2126, 0.7152, 0.0722));
        color = mix(color, l * vec3f(0.78, 0.94, 1.10), frame.waterMood.x * 0.55);
        // NE P2.4 — 18 % total drop at full night; blue hour (<= 0.5) stays byte-identical.
        color *= 1.0 - frame.waterMood.x * 0.1 - 0.08 * smoothstep(0.5, 1.0, frame.waterMood.x);
    }
    return clamp(color, vec3f(0.0), vec3f(1.0));
}
// V6 / NE v0.67.1 S — day 0.44, clear night 0.52, storm 0.37 (CPU twin: GradeEvaluator.waterMaxSaturation).
fn waterMaxSat() -> f32 {
    let clear = mix(WATER_DAY_MAX_SATURATION, WATER_NIGHT_MAX_SATURATION, clamp(frame.waterMood.x, 0.0, 1.0));
    return mix(clear, WATER_MAX_SATURATION, clamp(frame.waterMood.y, 0.0, 1.0));
}
// NE v0.67.1 F — night dimming for shoreline foam and whitecaps (day stays 1.0; starlight and surf glow exempt).
fn foamNightScale() -> f32 {
    return 1.0 - ${WATER_FOAM_NIGHT_DIM.toFixed(2)} * frame.waterMood.x;
}`;

const SEA_SWELL_WGSL = /* wgsl */ `
fn deepSwellLit(p: vec2f, tick: f32, storm: f32, density: f32) -> f32 {
    let cell = floor(floor(p) / vec2f(3.0, 1.0));
    if (waterHash12(cell) >= mix(density, 0.7, storm)) { return 0.0; }
    let o = cell * vec2f(3.0, 1.0);
    let wavelength = mix(22.0, 14.0, storm);
    let phase = dot(o, vec2f(${SWELL_SET_NORMAL[0].toFixed(2)}, 1.0)) / wavelength + 0.35 * sin(o.x * 0.031) + 0.2 * sin(o.y * 0.07 + o.x * 0.013);
    let wave = phase + tick / 16.0;
    let band = fract(wave);
    let lit = band < 0.0625 || (band < 0.125 && waterBayer4(floor(p)) >= 0.5);
    if (!lit) { return 0.0; }
    let run = vec2f(floor(wave), floor(dot(o, vec2f(1.0, -${SWELL_SET_NORMAL[0].toFixed(2)})) / ${DEEP_CREST_RUN.toFixed(1)}));
    if (waterHash12(run + vec2f(59.0, 11.0)) >= ${SWELL_SET_SHARE.toFixed(2)}) { return 0.0; }
    return select(1.0, 2.0, storm > 0.5 && waterHash12(cell + vec2f(17.0, 31.0)) < 0.25);
}
fn inMoonRoad(p: vec2f) -> bool {
    let screen = nativePixel((p + 0.5 + frame.cameraXy) * frame.cameraScale);
    if (frame.glint.z < 2.5 || abs(screen.x - frame.glint.x) >= frame.cameraScale * frame.fxDivisor * 0.95 * (5.0 + screen.y * frame.glint.w)) { return false; }
    return true;
}
fn starlightAt(p: vec2f, cap: f32, strength: f32, tick: f32) -> bool {
    if (!inMoonRoad(p)) { return false; }
    if (strength <= 0.0 || cap < 0.5) { return false; }
    let cell = floor(p / vec2f(3.0, 1.0));
    let seed = waterHash12(cell + vec2f(307.0, 43.0));
    let life = floor((tick + floor(seed * ${STARLIGHT_HOLD.toFixed(1)})) / ${STARLIGHT_HOLD.toFixed(1)});
    return p.x - cell.x * 3.0 < 2.0
        && waterHash12(cell + vec2f(311.0 + life * 7.0, 47.0 + life * 3.0)) < ${STARLIGHT_DENSITY.toFixed(2)} * strength;
}
// One soft gap per run, staggered by wave and displaced inside the run.
// The lee damps the long forms only. Contact foam and wakes keep their own masks.
fn swellRun(p: vec2f, along: f32, band: f32) -> f32 {
    let run = along / ${SWELL_CHOP_RUN.toFixed(1)} + band * 0.375
        + 0.24 * (seaNoise(p / vec2f(113.0, 49.0)) - 0.5);
    let gap = 0.29 + 0.42 * waterLatticeHash(vec2f(floor(run) + 83.0, band));
    let d = (p - vec2f(${SWELL_LEE.map(v => v.toFixed(1)).join(', ')})) / vec2f(108.0, 112.0);
    let width = 0.01 + 0.04 * fract(gap * 7.0);
    return smoothstep(width, width + 0.185, abs(fract(run) - gap)) * smoothstep(0.06, 1.0, dot(d, d));
}
fn chopPhase(p: vec2f) -> f32 {
    return dot(p, vec2f(${SWELL_SET_NORMAL[0].toFixed(2)}, 1.0)) / ${SWELL_CHOP_PERIOD.toFixed(1)}
        + ${SWELL_CHOP_WARP.toFixed(2)} * seaNoise(p / vec2f(${SWELL_CHOP_WARP_CELL[0].toFixed(1)}, ${SWELL_CHOP_WARP_CELL[1].toFixed(1)}) + vec2f(41.0, 23.0));
}
// Low sunlight catches the faces of the existing chop. Leave a different
// quiet interval behind each crest, shared by the warm sky and its dashes.
fn goldRoad(cell: vec2f) -> f32 {
    let p = vec2f(floor(cell.x / 3.0) * 3.0 + 1.0, cell.y);
    let c = chopPhase(p);
    let hollow = 0.25 + 0.50 * waterLatticeHash(vec2f(floor(c), 97.0));
    let along = dot(p, vec2f(1.0, -${SWELL_SET_NORMAL[0].toFixed(2)}));
    let run = swellRun(p, along * 1.4, floor(c));
    let quiet = 0.02 + 0.06 * fract(hollow * 7.0);
    return smoothstep(quiet, quiet + 0.14, abs(fract(c) - hollow)) * (0.30 + 0.70 * run);
}
fn glintDash(p: vec2f, fragPx: vec2f, glint: vec4f, texelPx: f32, tick: f32) -> f32 {
    if (glint.z < 0.5 || glint.y <= 0.0) { return 0.0; }
    let moon = glint.z > 2.5;
    let pale = glint.z > 1.5 && !moon;
    let base = select(5.0, ${GLINT_NOON_BASE.toFixed(1)}, pale);
    let halfWidth = (base + fragPx.y * glint.w) * select(1.0, 0.95, moon);
    let weight = 1.0 - abs(fragPx.x - glint.x) / max(texelPx, 1e-3) / halfWidth;
    if (weight <= 0.0) { return 0.0; }
    if (moon) {
        // NE P3.3 — wider moon road, denser dashes, and bright silver stop.
        let cell = floor(floor(p) / vec2f(6.0, 1.0));
        let life = floor((tick + floor(waterHash12(cell + vec2f(37.0, 5.0)) * ${MOON_DASH_HOLD.toFixed(1)})) / ${MOON_DASH_HOLD.toFixed(1)});
        if (waterHash12(cell + vec2f(life * 5.0, life * 2.0)) >= 0.28 * glint.y * pow(weight, 1.25)) { return 0.0; }
        return select(1.0, 2.0, waterHash12(cell + vec2f(5.0, life * 11.0)) < weight * 0.85);
    }
    let cell = floor(floor(p) / vec2f(3.0, 1.0));
    let density = ${GLINT_DASH_DENSITY.toFixed(2)} * select(1.0, min(1.0, ${NOON_GLINT_FULL_TEXEL.toFixed(1)} / max(texelPx, 1e-3)), pale);
    let glintTick = select(
        tick,
        floor((tick + floor(waterHash12(cell + vec2f(37.0, 5.0)) * ${NOON_DASH_HOLD.toFixed(1)})) / ${NOON_DASH_HOLD.toFixed(1)}),
        pale,
    );
    let roll = waterHash12(cell + vec2f(glintTick * 7.0, glintTick * 3.0));
    let threshold = density * glint.y * weight;
    if (roll >= threshold || (!pale && roll >= threshold * goldRoad(p))) { return 0.0; }
    return select(1.0, 2.0, waterHash12(cell + vec2f(5.0, glintTick * 11.0)) < weight);
}
// SEA-2 — inside the sun's road (GLSL inSunRoad).
fn inSunRoad(p: vec2f, fragPx: vec2f, glint: vec4f, texelPx: f32) -> bool {
    if (glint.z < 0.5 || glint.z > 2.5 || glint.y <= 0.0) { return false; }
    let base = select(5.0, ${GLINT_NOON_BASE.toFixed(1)}, glint.z > 1.5);
    return abs(fragPx.x - glint.x) / max(texelPx, 1e-3) < base + fragPx.y * glint.w
        && (glint.z > 1.5 || goldRoad(p) > 0.5);
}
fn seaPathCap(c: vec3f) -> vec3f {
    let l = 0.5 * (max(c.r, max(c.g, c.b)) + min(c.r, min(c.g, c.b)));
    if (l > 0.70) { return c * (0.70 / l); }
    return c;
}
fn islandExcess(w: vec2f) -> f32 {
    let uv = vec2f(w.y / ${TILE_HEIGHT.toFixed(1)} + w.x / ${TILE_WIDTH.toFixed(1)}, w.y / ${TILE_HEIGHT.toFixed(1)} - w.x / ${TILE_WIDTH.toFixed(1)});
    let edge = clamp(uv, vec2f(-0.44), vec2f(${(MAP_SIZE - 0.56).toFixed(2)}));
    return length(uv - edge);
}
fn seaNear(excess: f32) -> f32 {
    if (excess < 1.5) { return mix(0.6, 1.0, excess / 1.5); }
    return clamp(1.0 - (excess - 1.5) / ${SWELL_NEAR_FADE.toFixed(1)}, 0.0, 1.0);
}
fn swellPhase(p: vec2f) -> f32 {
    return (dot(p, vec2f(${SWELL_SET_NORMAL[0].toFixed(2)}, 1.0)) + frame.swellDrift) / ${SWELL_SET_PERIOD.toFixed(1)}
        + ${SWELL_SET_WARP.toFixed(2)} * seaNoise(p / vec2f(${SWELL_WARP_CELL[0].toFixed(1)}, ${SWELL_WARP_CELL[1].toFixed(1)}) + vec2f(3.0, 11.0))
        + ${SWELL_SET_WARP_FINE.toFixed(2)} * seaNoise(p / vec2f(${SWELL_WARP_FINE_CELL[0].toFixed(1)}, ${SWELL_WARP_FINE_CELL[1].toFixed(1)}) + vec2f(29.0, 5.0))
        + ${SWELL_SET_WARP_MID.toFixed(2)} * seaNoise(p / vec2f(${SWELL_WARP_MID_CELL[0].toFixed(1)}, ${SWELL_WARP_MID_CELL[1].toFixed(1)}) + vec2f(61.0, 19.0));
}
fn swellHeight(along: f32, setId: f32) -> f32 {
    let base = clamp((seaNoise(vec2f(along / ${SWELL_AMP_RUN.toFixed(1)} + 17.0, setId * 7.3)) - ${SWELL_AMP_FLOOR.toFixed(2)}) / ${SWELL_AMP_SPAN.toFixed(2)}, 0.0, 1.0);
    if (base <= 0.0) { return 0.0; }
    let packet = clamp((seaNoise(vec2f(along / ${SWELL_PACKET_RUN.toFixed(1)} + setId * 3.7 + 53.0, setId * 2.9 + 11.0)) - ${SWELL_PACKET_FLOOR.toFixed(2)}) / ${SWELL_PACKET_SPAN.toFixed(2)}, 0.0, 1.0);
    return base * packet;
}
fn swellCrest(p: vec2f, s: f32) -> f32 {
    let rowsIn = fract(s) * ${SWELL_SET_PERIOD.toFixed(1)};
    if (rowsIn >= ${(SWELL_CREST_ROWS + 2).toFixed(1)}) { return 0.0; }
    let setId = floor(s);
    let along = dot(p, vec2f(1.0, -${SWELL_SET_NORMAL[0].toFixed(2)}));
    let jit = waterHash12(vec2f(setId, 5.0));
    let k = floor(along / ${SWELL_CREST_RUN.toFixed(1)} + jit);
    if (waterHash12(vec2f(k + 13.0, setId * 7.0 + 3.0)) < ${SWELL_CREST_GAPS.toFixed(2)}) { return 0.0; }
    let centre = (k - jit + 0.5) * ${SWELL_CREST_RUN.toFixed(1)};
    let halfLen = ${(SWELL_CREST_RUN * 0.5).toFixed(1)} * (0.34 + 0.46 * waterHash12(vec2f(k + 5.0, setId + 1.0)));
    let dx = abs(along - centre);
    if (dx >= halfLen || swellRun(p, along, floor(s)) < 0.5 || swellHeight(centre, setId) <= ${SWELL_CREST_HEIGHT.toFixed(2)}) { return 0.0; }
    let r = rowsIn - floor(max(0.0, dx - halfLen + 4.0) * 0.5);
    if (r < 0.0) { return 0.0; }
    if (r < 1.0) { return ${SWELL_CREST_RISE[0].toFixed(1)}; }
    if (r < ${SWELL_CREST_ROWS.toFixed(1)}) { return ${SWELL_CREST_RISE[1].toFixed(1)}; }
    return 0.0;
}
fn swellCap(p: vec2f, s: f32, near: f32, paw: f32) -> f32 {
    let crest = swellCrest(p, s);
    if (crest > 0.5) { return crest + frame.crestFlash; }
    let row = floor(p.y / ${SWELL_CAP_CELL[1].toFixed(1)});
    let x = p.x + glslMod(row, 2.0) * ${(SWELL_CAP_CELL[0] * 0.5).toFixed(1)};
    let k = vec2f(floor(x / ${SWELL_CAP_CELL[0].toFixed(1)}), row);
    let centre = vec2f(k.x * ${SWELL_CAP_CELL[0].toFixed(1)} + ${(SWELL_CAP_CELL[0] * 0.5).toFixed(1)} - glslMod(row, 2.0) * ${(SWELL_CAP_CELL[0] * 0.5).toFixed(1)}, (row + 0.5) * ${SWELL_CAP_CELL[1].toFixed(1)});
    let inSet = fract(swellPhase(centre) + ${SWELL_SET_LEAD.toFixed(2)}) < ${SWELL_SET_SHARE_OPEN.toFixed(2)};
    let clusters = mix(0.10, 0.45, near) * select(mix(${SWELL_GAP_GAIN.toFixed(2)}, 1.0, near * near), ${SWELL_SET_GAIN.toFixed(2)}, inSet) + paw;
    let crow = floor(centre.y / ${SWELL_CLUSTER_CELL[1].toFixed(1)});
    let cx = centre.x + glslMod(crow, 2.0) * ${(SWELL_CLUSTER_CELL[0] * 0.5).toFixed(1)};
    let ck = vec2f(floor(cx / ${SWELL_CLUSTER_CELL[0].toFixed(1)}), crow);
    var inCluster = false;
    if (waterLatticeHash(ck + vec2f(101.0, 7.0)) < clusters) {
        let at = (ck + 0.35 + 0.3 * vec2f(waterLatticeHash(ck + vec2f(103.0, 9.0)), waterLatticeHash(ck + vec2f(107.0, 3.0)))) * vec2f(${SWELL_CLUSTER_CELL[0].toFixed(1)}, ${SWELL_CLUSTER_CELL[1].toFixed(1)});
        let d = (vec2f(cx, centre.y) - at) / vec2f(${(SWELL_CLUSTER_CELL[0] * 0.5).toFixed(1)}, ${(SWELL_CLUSTER_CELL[1] * 0.5).toFixed(1)});
        inCluster = dot(d, d) < 1.0;
    }
    let presence = select(mix(${SWELL_LONE_CAPS[0].toFixed(3)}, ${SWELL_LONE_CAPS[1].toFixed(2)}, near), ${SWELL_CLUSTER_CAPS.toFixed(2)}, inCluster);
    if (waterLatticeHash(k + vec2f(211.0, 17.0)) >= presence) { return 0.0; }
    let local = vec2f(x - k.x * ${SWELL_CAP_CELL[0].toFixed(1)}, p.y - row * ${SWELL_CAP_CELL[1].toFixed(1)});
    let len = 3.0 + floor(waterLatticeHash(k + vec2f(223.0, 5.0)) * 5.0);
    let x0 = floor(waterLatticeHash(k + vec2f(227.0, 41.0)) * (${SWELL_CAP_CELL[0].toFixed(1)} - len));
    let y0 = floor(waterLatticeHash(k + vec2f(229.0, 83.0)) * ${(SWELL_CAP_CELL[1] - 1).toFixed(1)});
    if (local.y == y0 && local.x >= x0 && local.x < x0 + len) {
        return select(1.0, 2.0, inCluster || near > 0.8);
    }
    return select(0.0, 1.0, local.y == y0 + 1.0 && local.x >= x0 + 1.0 && local.x < x0 + len - 1.0);
}
fn seaKeyReach(p: vec2f) -> f32 {
    let d = vec2f(p.x + 0.5 - ${SEA_KEY_SHIFT[0].toFixed(1)}, (p.y + 0.5 - ${((MAP_SIZE - 1) * TILE_HEIGHT * 0.5 + SEA_KEY_SHIFT[1]).toFixed(1)}) * 2.0);
    return length(d) - ${SEA_KEY_REACH.toFixed(1)} + (seaNoise(p / vec2f(700.0, 350.0) + vec2f(5.0, 9.0)) - 0.5) * ${(2 * SEA_KEY_WOBBLE).toFixed(1)};
}
fn swellForm(rowsIn: f32, period: f32, crestRows: f32, lit: f32, trough: f32, order: f32) -> f32 {
    let tin = rowsIn - crestRows;
    let turnT = max(min(${SWELL_TURN_ROWS.toFixed(1)}, trough * 0.45), 1e-4);
    if (tin >= 0.0 && tin < trough && (tin >= turnT || order < tin / turnT)
        && (tin < trough * 0.55 || order >= (tin - trough * 0.55) / max(trough * 0.45, 1e-4))) { return 1.0; }
    let lin = period - rowsIn;
    let linBody = lin - min(1.0, lit * 0.25);
    let turnL = max(min(${SWELL_TURN_ROWS.toFixed(1)}, lit * 0.45), 1e-4);
    return select(0.0, -1.0, linBody > 0.0 && lin < lit && (linBody >= turnL || order < linBody / turnL)
        && (lin < lit * 0.55 || order >= (lin - lit * 0.55) / max(lit * 0.45, 1e-4)));
}
fn seaBodyBend(x: f32, band: f32) -> f32 {
    let wide = (0.7 * seaSeamOctave(x, 320.0, 2.0 * band) + 0.3 * seaSeamOctave(x, 128.0, 2.0 * band + 1.0) - 0.5) * 28.0;
    let fine = abs(glslMod(x + 19.0 * band, 128.0) - 64.0) / 16.0 - 2.0;
    if (band < 7.0) { return clamp(floor(wide + 0.5), -14.0, 14.0); }
    return clamp(floor(wide + fine + 0.5), -14.0, 14.0);
}
fn seaReceiver(color: vec3f) -> vec3f {
    let limit = waterMaxSat();
    let c = capSaturation(color, limit);
    let cap = min(1.0, RECEIVER_LUMA_CEILING / max(dot(c, GRADE_LUMA), 1e-4));
    let bytes = floor(clamp(c * cap, vec3f(0.0), vec3f(1.0)) * 255.0);
    // Floor at landing to preserve the value ceiling, then fit the largest channel.
    let lo = min(bytes.r, min(bytes.g, bytes.b));
    return min(bytes, vec3f(floor(lo / (1.0 - limit) + 1e-5))) / 255.0;
}
fn fresnelCourse(cell: vec2f) -> i32 {
    for (var i = 0; i < 3; i++) {
        let distanceY = cell.y - SEA_FRESNEL_Y[i];
        if (distanceY < -${SEA_FRESNEL_REACH.toFixed(1)}) { return i; }
        if (distanceY < ${SEA_FRESNEL_REACH.toFixed(1)}) {
            let bend = seaBodyBend(cell.x, SEA_FRESNEL_BANDS[i]);
            if (distanceY - bend + ${SEA_FRESNEL_SEAM.toFixed(1)} <= waterBayer4(cell) * ${(2 * SEA_FRESNEL_SEAM).toFixed(1)}) { return i; }
        }
    }
    return 3;
}
fn applyWaterSky(baseColor: vec3f, course: i32) -> vec3f {
    if (course == 3) { return applyFlatWaterSky(baseColor); }
    let color = capSaturation(baseColor, mix(waterMaxSat(), 0.28, frame.faceExtra.w * SEA_FRESNEL_FAR[course]));
    let weight = max(frame.waterSky.w, SEA_FRESNEL_WEIGHT[course] * frame.skyFar.w);
    let sky = mix(frame.waterSky.rgb, frame.seaSky, SEA_FRESNEL_FAR[course]);
    let y = dot(color, GRADE_LUMA);
    let skyY = max(1e-4, dot(sky, GRADE_LUMA));
    let targetSky = clamp(sky * (min(max(skyY, y), y * ${SEA_FRESNEL_LIFT.toFixed(2)}) / skyY), vec3f(0.0), vec3f(1.0));
    let bed = vec3u(floor(decodeSrgb(color) * 65535.0 + 0.5));
    let ray = vec3u(floor(decodeSrgb(targetSky) * 65535.0 + 0.5));
    let f = u32(floor(weight * 256.0 + 0.5));
    let landed = ((256u - f) * bed + f * ray + vec3u(128u)) / vec3u(256u);
    let c = encodeSrgb(vec3f(landed) / 65535.0);
    return c * min(1.0, RECEIVER_LUMA_CEILING / max(dot(c, GRADE_LUMA), 1e-4));
}
fn seaBodyStop(p: vec2f, s: f32, stop: f32, excess: f32, order: f32) -> f32 {
    let start = ${SEA_BODY_ROWS[0].toFixed(1)} - seaBodyBend(p.x, 7.0);
    let end = ${SEA_BODY_ROWS[1].toFixed(1)} - seaBodyBend(p.x, 8.0);
    if (clamp((p.y - OPEN_SEA_HORIZON_Y - start) / (end - start), 0.0, 1.0) <= order) { return stop; }
    let key = clamp(0.5 - seaKeyReach(p) / ${SEA_KEY_SPAN.toFixed(1)}, 0.0, 1.0);
    let calm = clamp((excess - ${SWELL_CALM_TILES[0].toFixed(1)}) / ${(SWELL_CALM_TILES[1] - SWELL_CALM_TILES[0]).toFixed(1)}, 0.0, 1.0);
    let farCalm = clamp((excess - ${SWELL_FAR_CALM_TILES[0].toFixed(1)}) / ${(SWELL_FAR_CALM_TILES[1] - SWELL_FAR_CALM_TILES[0]).toFixed(1)}, 0.0, 1.0);
    let troughCalm = calm * (1.0 - 0.35 * farCalm);
    let along = dot(p, vec2f(1.0, -${SWELL_SET_NORMAL[0].toFixed(2)}));
    // Both sides of a crest take their envelope from that crest.
    let wave = floor(s + 0.5);
    let h = swellHeight(along, wave) * swellRun(p, along, wave)
        * (0.24 + 0.62 * seaNoise(vec2f(along / 82.0, wave + 5.0)));
    var form = 0.0;
    if (h > 0.0) {
        form = swellForm(fract(s) * ${SWELL_SET_PERIOD.toFixed(1)}, ${SWELL_SET_PERIOD.toFixed(1)}, ${SWELL_CREST_ROWS.toFixed(1)},
            mix(${SWELL_LIT_ROWS[0].toFixed(1)}, ${SWELL_LIT_ROWS[1].toFixed(1)}, key) * h,
            mix(${SWELL_TROUGH_ROWS[0].toFixed(1)}, ${SWELL_TROUGH_ROWS[1].toFixed(1)}, key) * h * troughCalm, order);
    }
    if (form == 0.0) {
        let c = chopPhase(p);
        let chop = floor(c + 0.5);
        let ch = clamp((seaNoise(vec2f(along / ${SWELL_CHOP_RUN.toFixed(1)} + 7.0, chop * 5.1)) - ${SWELL_CHOP_FLOOR.toFixed(2)}) / ${SWELL_AMP_SPAN.toFixed(2)}, 0.0, 1.0)
            * (1.0 - 0.30 * farCalm) * swellRun(p, along * 1.4, chop);
        if (ch > 0.0) {
            form = swellForm(fract(c) * ${SWELL_CHOP_PERIOD.toFixed(1)}, ${SWELL_CHOP_PERIOD.toFixed(1)}, 0.0,
                mix(${SWELL_CHOP_LIT_ROWS[0].toFixed(1)}, ${SWELL_CHOP_LIT_ROWS[1].toFixed(1)}, key) * ch,
                mix(${SWELL_CHOP_TROUGH_ROWS[0].toFixed(1)}, ${SWELL_CHOP_TROUGH_ROWS[1].toFixed(1)}, key) * ch * troughCalm, order);
        }
    }
    if (form < 0.0) {
        let litSteps = select(1.0, ${SWELL_LIT_STEPS.toFixed(1)}, order >= farCalm);
        return max(stop - litSteps, min(stop, ${SWELL_LIT_FLOOR.toFixed(1)}));
    }
    return clamp(stop + form, 0.0, 6.0);
}
const OPEN_SEA_REACH: f32 = ${OPEN_SEA_LIGHT_REACH.toFixed(1)};
const OPEN_SEA_DEEPEST: f32 = ${OPEN_SEA_DEEPEST.toFixed(1)};
const OPEN_SEA_SEAM: f32 = ${OPEN_SEA_STOP_SEAM.toFixed(5)};
fn openSeaDepth(cell: vec2f) -> f32 {
    return 2.0 + (OPEN_SEA_DEEPEST - 2.0) * clamp((cell.y + 0.5 + seaSeamRows(cell) - OPEN_SEA_HORIZON_Y) / OPEN_SEA_REACH, 0.0, 1.0);
}
fn openSeaStop(depth: f32, order: f32) -> f32 {
    var stop = floor(depth);
    let frac = depth - stop;
    if (stop < OPEN_SEA_DEEPEST && frac > 1.0 - OPEN_SEA_SEAM && (frac - (1.0 - OPEN_SEA_SEAM)) / OPEN_SEA_SEAM > order) { stop += 1.0; }
    return min(stop, OPEN_SEA_DEEPEST);
}`;

const SEA_WEATHER_WGSL = /* wgsl */ `
// SEA-2 / SEA-3 — the sea state (GLSL u_seaState -> frame.seaState).
fn seaCalm() -> bool { return frame.seaState.y > -0.5 && frame.seaState.y < 0.5; }
fn seaFresh() -> bool { return frame.seaState.y > 1.5 && frame.seaState.y < 2.5; }
fn seaCalmLane(p: vec2f) -> bool {
    return textureSampleLevel(cloudTile, cloudSampler, fract(p / vec2f(${SEA_STATE.lane.map(v => v.toFixed(1)).join(', ')}) + vec2f(${SEA_STATE.laneOffset.map(v => v.toFixed(2)).join(', ')})), 0.0).r > ${SEA_STATE.laneThreshold.toFixed(2)};
}
fn seaStreakAt(p: vec2f) -> f32 {
    let density = abs(frame.seaState.w);
    if (density <= 0.0) { return 0.0; }
    let row = floor(p.y / ${SEA_STATE.streakRow.toFixed(1)});
    if (p.y - row * ${SEA_STATE.streakRow.toFixed(1)} > 0.5) { return 0.0; }
    let x = p.x - frame.seaState.z;
    let seg = floor(x / ${SEA_STATE.streakCell.toFixed(1)});
    if (waterLatticeHash(vec2f(seg, row) + vec2f(401.0, 19.0)) >= density) { return 0.0; }
    let len = ${SEA_STATE.streakLength[0].toFixed(1)} + floor(waterLatticeHash(vec2f(seg, row) + vec2f(409.0, 23.0)) * ${SEA_STATE.streakLength[1].toFixed(1)});
    let local = x - seg * ${SEA_STATE.streakCell.toFixed(1)};
    if (local >= len) { return 0.0; }
    let lead = select(len - 1.0 - local, local, frame.seaState.w < 0.0);
    return select(1.0, 2.0, lead < 2.0);
}
fn seaSkyHue(c: vec3f, sky: vec3f, w: f32) -> vec3f {
    let ls = dot(sky, GRADE_LUMA);
    if (ls < 0.01) { return c; }
    let l = dot(c, GRADE_LUMA);
    return clamp(mix(c, sky * (l / ls), w), vec3f(0.0), vec3f(1.0));
}
// SEA-1 — open water's lifted body stop (GLSL seaLiftedStop).
fn seaLiftedStop(stop: f32, lift0: f32, m: f32, order: f32) -> f32 {
    // In the cloud shade the water sits one stop below the lit water.
    var lift = lift0;
    if (frame.cloud.z > 0.0 && m >= frame.cloudThresholds.x) { lift -= 1.0; }
    // r2 — a stop arriving with the sun sweeps in on the sea's Bayer order.
    lift = floor(lift + order);
    if (lift <= 0.0) { return stop; }
    return max(stop - lift, min(stop, ${SEA_SUN_LIFT_FLOOR.toFixed(1)}));
}
fn seaGustAt(cell: vec2f) -> f32 {
    if (frame.frontier.w != 0u) {
        let p = vec2i(floor((cell - frame.seaGustRect.xy) / frame.seaGustRect.zw));
        return textureLoad(seaGust, p, 0).b;
    }
    if (frame.seaGustRect.z <= 0.0) { return 0.0; }
    let g = (cell + 0.5 - frame.seaGustRect.xy) / (frame.seaGustRect.zw * 128.0);
    if (any(g < vec2f(0.0)) || any(g >= vec2f(1.0))) { return 0.0; }
    return textureSampleLevel(seaGust, seaGustSampler, g, 0.0).r;
}
fn seaGustIntAt(cell: vec2f) -> f32 {
    if (frame.frontier.w != 0u) {
        let p = vec2i(floor((cell - frame.seaGustRect.xy) / frame.seaGustRect.zw));
        return textureLoad(seaGust, p, 0).b;
    }
    if (frame.seaGustRect.z <= 0.0) { return 0.0; }
    let num = vec2i(floor(cell)) * 2 + vec2i(1) - vec2i(floor(frame.seaGustRect.xy)) * 2;
    let den = vec2i(floor(frame.seaGustRect.zw)) * 2;
    if (num.x < 0 || num.y < 0 || num.x >= den.x * 128 || num.y >= den.y * 128) { return 0.0; }
    let s = clamp(vec2i((vec2u(num) * 256u) / vec2u(den)) - vec2i(128), vec2i(0), vec2i(32512));
    let p0 = clamp(s >> vec2u(8u), vec2i(0), vec2i(127));
    let p1 = clamp(p0 + vec2i(1), vec2i(0), vec2i(127));
    let f = s & vec2i(255);
    let a = i32(textureLoad(seaGust, vec2i(p0.x, p0.y), 0).r * 255.0 + 0.5);
    let b = i32(textureLoad(seaGust, vec2i(p1.x, p0.y), 0).r * 255.0 + 0.5);
    let c = i32(textureLoad(seaGust, vec2i(p0.x, p1.y), 0).r * 255.0 + 0.5);
    let d = i32(textureLoad(seaGust, vec2i(p1.x, p1.y), 0).r * 255.0 + 0.5);
    let top = a * 256 + (b - a) * f.x;
    let bot = c * 256 + (d - c) * f.x;
    return f32(top * 256 + (bot - top) * f.y) / 16711680.0;
}
fn seaPawAt(cell: vec2f, gust: f32, order: f32) -> bool {
    if (gust <= 0.0) { return false; }
    let ruffle = textureSampleLevel(cloudTile, cloudSampler, fract((cell + vec2f(517.0, 229.0)) / vec2f(768.0, 256.0)), 0.0).r;
    return gust + (ruffle - 0.5) * 0.36 + (order - 0.5) * 0.06 > ${SEA_PAW_THRESHOLD.toFixed(2)};
}
fn seaPawCaps(cell: vec2f, order: f32) -> f32 {
    let gust = seaGustAt(cell);
    if (seaPawAt(cell, gust, order)) { return ${SEA_PAW_CAP_BASE.toFixed(2)} + ${SEA_PAW_CAP_GAIN.toFixed(2)} * gust; }
    return 0.0;
}
fn squallShade(cell: vec2f, n: f32, order: f32) -> f32 {
    if (frame.squall.w <= 0.0) { return 0.0; }
    let d = (cell + 0.5 - frame.squall.xy) / vec2f(frame.squall.z, frame.squall.z * 0.5);
    let edge = length(d) + (n - 0.5) * 0.5 + (order - 0.5) * 3.0 / frame.squall.z;
    if (edge >= 1.0) { return 0.0; }
    var courses = 1.0;
    if (edge < 0.5) { courses = 3.0; } else if (edge < 0.78) { courses = 2.0; }
    let h = waterHash12(vec2f(floor(cell.x / 2.0), 409.0));
    if (h < 0.45 && glslMod(cell.y - frame.squallFall + floor(h * 97.0), 24.0) < 12.0 + h * 10.0) { courses += 1.0; }
    return courses * frame.squall.w;
}`;

const WATER_PALETTE_WGSL = [
    wgslRgbArray('WATER_STOPS', COAST_PALETTE.stops),
    `const WATER_FOAM: vec3f = ${wgslRgb(COAST_PALETTE.foam)};`,
    `const WATER_FOAM_CREST: vec3f = ${wgslRgb(COAST_PALETTE.foamCrest)};`,
    `const WET_SAND: vec3f = ${wgslRgb(COAST_PALETTE.wetSand)};`,
    `const WET_SAND_DARK: vec3f = ${wgslRgb(COAST_PALETTE.wetSandDark)};`,
    wgslRgbArray('SEABED_SPECKS', COAST_PALETTE.seabedSpecks),
    wgslRgbArray('CAUSTICS', COAST_PALETTE.caustics),
    `const WATER_CAST: vec3f = vec3f(${WATER_CAST.join(', ')});`,
    `const WATER_TROUGH: vec3f = ${wgslRgb(COAST_PALETTE.trough)};`,
    // A const array indexed by a runtime value is legal WGSL; the accessor
    // keeps call sites that index by a computed stop readable.
    'fn waterStopRgb(i: i32) -> vec3f { return WATER_STOPS[i]; }',
    'fn seaStopRgb(stop: f32) -> vec3f { if (stop > 5.5) { return WATER_TROUGH; } return WATER_STOPS[i32(max(stop, 0.0))]; }',
    `const SURF_GLOW: vec3f = ${wgslRgb(SURF_GLOW_RGB)};`,
].join('\n');

/** Shared by the scene and composite modules. */
export const WATER_WGSL = [WATER_MOOD_WGSL, SEA_SWELL_WGSL, SEA_WEATHER_WGSL, WATER_PALETTE_WGSL].join('\n');

/**
 * SCENE_FRAGMENT's water block (scene module only): the coast lattice reads,
 * the 3.7 row ripple, 3.6 swash, 3.9 rain rings, 3.10 caustics, the static
 * crest frame, 3.7's storm-broken mirrors and the resident water state.
 * Reads scene.js's `var<private>` varyings v_world / v_uvClamp.
 */
export const waterSceneWgsl = (kind = 'generic') => /* wgsl */ `
fn sameColour(a: vec3f, b: vec3f) -> bool {
    return all(abs(a - b) < vec3f(0.0019));
}
fn waterStopIndex(c: vec3f) -> i32 {
    for (var k = 0; k < ${COAST_PALETTE.stops.length}; k++) {
        if (sameColour(c, WATER_STOPS[k])) { return k; }
    }
    return -1;
}
fn waterStopForSd(sd: f32) -> i32 {
    return i32(step(${DEPTH_BOUNDS[0].toFixed(2)}, sd) + step(${DEPTH_BOUNDS[1].toFixed(2)}, sd) + step(${DEPTH_BOUNDS[2].toFixed(2)}, sd) + step(${DEPTH_BOUNDS[3].toFixed(2)}, sd));
}
fn coastFieldAt(world: vec2f, sd: ptr<function, f32>, flags: ptr<function, u32>) -> bool {
    *sd = 0.0;
    *flags = 0u;
    if (frame.coastRect.z <= 0.0) { return false; }
    let cell = vec2i(floor((world - frame.coastRect.xy) * 0.5));
    if (cell.x < 0 || cell.y < 0 || cell.x >= i32(frame.coastRect.z) || cell.y >= i32(frame.coastRect.w)) { return false; }
    let field = textureLoad(coastField, cell, 0).rg;
    *sd = (floor(field.r * 255.0 + 0.5) - 128.0) / 64.0;
    *flags = u32(field.g * 255.0 + 0.5);
    return true;
}
fn cycleOffsetAt(world: vec2f) -> f32 {
    if (frame.coastRect.z <= 0.0) { return 255.0; }
    let cell = vec2i(floor((world - frame.coastRect.xy) * 0.5));
    if (cell.x < 0 || cell.y < 0 || cell.x >= i32(frame.coastRect.z) || cell.y >= i32(frame.coastRect.w)) { return 255.0; }
    return floor(textureLoad(cycleOffset, cell, 0).r * 255.0 + 0.5);
}
${kind !== 'sprite' ? `fn reflectionRippleUv(uv: vec2f, uvStepX: f32) -> vec2f {
    var sd: f32;
    var flags: u32;
    if (!coastFieldAt(v_world, &sd, &flags) || (flags & 1u) == 0u) { return uv; }
    let row = floor(v_world.y);
    let phase = glslMod(floor(waterHash12(vec2f(row, 7.0)) * 8.0) + floor(frame.timeMs * 0.002 * frame.waterFx.x), 8.0);
    let dx = select(select(0.0, 1.0, abs(phase - 4.0) < 0.5), -1.0, phase < 0.5);
    if (dx == 0.0) { return uv; }
    var shiftedSd: f32;
    var shiftedFlags: u32;
    if (!coastFieldAt(v_world + vec2f(dx, 0.0), &shiftedSd, &shiftedFlags) || (shiftedFlags & 1u) == 0u) { return uv; }
    return vec2f(clamp(uv.x + dx * uvStepX, v_uvClamp.x, v_uvClamp.z), uv.y);
}
// BI-8 — the swash's crest front glows (GLSL surfGlowTexel).
var<private> surfGlowTexel: bool = false;
// Rain slips down the vertical mortar joints before reaching the canal.
${wgslRgbArray('QUAY_STONE', QUAY_STONE)}
fn quayRunoff(color: vec3f, p: vec2f) -> vec3f {
    let bay = floor((p.x + 423.0) / 52.0);
    let dx = p.x + 423.0 - bay * 52.0;
    let dy = p.y - 505.0 - bay * 26.0;
    if (dx > 1.0 || dy < -3.0 || dy > 8.0 || frame.waterFx.y <= glslMod(bay * 3.0, 4.0) * 0.1875) { return color; }
    let age = glslMod(floor(frame.timeMs * 0.006 * frame.waterFx.x) + bay * 5.0, 12.0);
    let lead = glslMod(dy - 6.0 - age * 3.0, 12.0);
    for (var k = 0; k < 5; k++) {
        if (sameColour(color, QUAY_STONE[k])) {
            return select(WATER_STOPS[2], WATER_FOAM, dx == 0.0 && lead < 4.0);
        }
    }
    return color;
}
fn applyCoastSwash(color: vec3f, px: vec2f) -> vec3f {
    if (frame.waterFx.y > 0.0 && px.x >= -423.0 && px.x < -265.0 && px.y >= 502.0 && px.y < 592.0) {
        let wetStone = quayRunoff(color, floor(px));
        if (!sameColour(wetStone, color)) { return wetStone; }
    }
    var sd: f32;
    var flags: u32;
    if (!coastFieldAt(px, &sd, &flags) || (flags & 2u) == 0u) { return color; }
    let swashStep = floor(frame.timeMs * ${SWASH_STEP_RATE} * frame.waterFx.x) + floor(px.y / ${SWASH_PEEL_ROWS.toFixed(1)});
    let cyc = glslMod(swashStep, 12.0);
    var reach = select(select(0.0, 6.0 - cyc, cyc < 7.0), cyc, cyc < 4.0);
    var extent = select(3.0, cyc, cyc < 4.0);
    let lagoon = (flags & ${COAST_FIELD_FLAGS.lagoon}u) != 0u;
    if (lagoon) {
        reach *= 0.5;
        extent *= 0.5;
    } else if (glslMod(floor(swashStep / 12.0), 4.0) < 0.5 && reach > 2.5) {
        reach += 1.0;
    }
    if (sd > 0.0) {
        if ((flags & ${COAST_FIELD_FLAGS.cliffSurf}u) == 0u && waterStopIndex(color) < 0 && !sameColour(color, WATER_FOAM) && !sameColour(color, WATER_FOAM_CREST)) {
            return color;
        }
        let front = 0.05 + reach * ${SWASH_STEP_TILES.toFixed(3)};
        if (sd < front - ${SWASH_STEP_TILES.toFixed(3)}) { return WATER_FOAM; }
        if (sd < front) {
            surfGlowTexel = frame.surfGlow > 0.0 && cyc < 3.5 && !lagoon;
            return WATER_FOAM_CREST;
        }
        if (sd < front + 0.06 && waterBayer4(floor(px)) < 0.5) { return WATER_FOAM; }
        return color;
    }
    let darker = select(select(0.0, 1.0, cyc < 6.5), 2.0, cyc < 4.5);
    if (darker < 0.5 || sd <= -0.02 - extent * ${SWASH_STEP_TILES.toFixed(3)}) { return color; }
    if (sameColour(color, WET_SAND_DARK)) { return color; }
    if (sameColour(color, WET_SAND)) { return WET_SAND_DARK; }
    let beach = color.r > color.b + 0.12 && color.r >= color.g && dot(color, vec3f(0.2126, 0.7152, 0.0722)) > 0.45;
    if (beach) { return select(WET_SAND, WET_SAND_DARK, darker > 1.5); }
    return color;
}` : ''}
fn rainRingAt(p: vec2f, precipitation: f32, storm: f32, clock: f32) -> bool {
    let size = mix(vec2f(12.0, 6.0), vec2f(8.0, 4.0), storm);
    let cell = floor(p / size);
    let local = p - cell * size;
    let seed = waterLatticeHash(cell + vec2f(41.0, 7.0));
    var stage = 2.0;
    var life = 0.0;
    if (clock > 0.0) {
        let s = floor(frame.timeMs * 0.007 * clock) + floor(seed * 5.0);
        life = floor(s / 5.0);
        stage = glslMod(s, 5.0);
        if (waterLatticeHash(cell + vec2f(43.0, 11.0 + life * 4096.0)) >= 0.55 * precipitation) { return false; }
    } else if (seed >= min(0.20, 0.55 * precipitation)) {
        return false;
    }
    if (stage > 3.5 || (storm > 0.5 && stage > 2.5)) { return false; }
    let room = select(vec2f(4.0, 2.0), vec2f(2.0, 1.0), storm > 0.5);
    let jitter = vec2f(waterLatticeHash(cell + vec2f(47.0, 13.0 + life * 4096.0)), waterLatticeHash(cell + vec2f(29.0, 17.0 + life * 4096.0)));
    let centre = room + floor(jitter * (size - room * 2.0));
    let d = abs(local - centre);
    if (stage < 0.5) { return d.x < 0.5 && d.y < 0.5; }
    if (stage < 1.5) { return d.y < 0.5 && abs(d.x - 1.0) < 0.5; }
    if (stage < 2.5) { return (abs(d.y - 1.0) < 0.5 && d.x < 1.5) || (d.y < 0.5 && abs(d.x - 2.0) < 0.5); }
    return (abs(d.y - 2.0) < 0.5 && d.x < 2.5) || (abs(d.y - 1.0) < 0.5 && abs(d.x - 3.0) < 0.5)
        || (d.y < 0.5 && abs(d.x - 4.0) < 0.5);
}
fn causticAt(p: vec2f, clock: f32) -> bool {
    let cell = floor(p / vec2f(6.0, 3.0));
    let t8 = glslMod(floor(frame.timeMs * 0.004 * clock), 8.0);
    let h = waterLatticeHash(cell + vec2f(t8 * 17.0, 3.0));
    let local = floor(p) - cell * vec2f(6.0, 3.0);
    let sx = 1.0 + floor(fract(h * 7.31) * 3.0);
    return h < ${SUN_SPARK_SHARE.toFixed(2)} && local.y == 1.0 && (local.x == sx || (fract(h * 13.7) < 0.35 && local.x == sx + 1.0));
}
fn staticWaterDashes(color0: vec3f, px: vec2f) -> vec3f {
    let depthLuma = dot(color0, vec3f(0.2126, 0.7152, 0.0722));
    let color = applyWaterMood(color0);
    let storm = step(0.5, frame.weather.z);
    let cellSize = mix(vec2f(8.0, 4.0), vec2f(6.0, 3.0), storm);
    let cell = floor(px / cellSize);
    let local = floor(px) - cell * cellSize;
    let seed = fract(sin(dot(cell, vec2f(12.9898, 78.233))) * 43758.5453);
    let dashX = floor(seed * (cellSize.x - 2.0));
    let dashY = floor(fract(seed * 7.13) * cellSize.y);
    let present = step(fract(seed * 31.7), mix(0.30, 0.55, storm));
    let onDash = present * step(dashX, local.x) * step(local.x, dashX + 2.0) * (1.0 - step(0.5, abs(local.y - dashY)));
    let lit = 1.0 - step(0.5, glslMod(floor(seed * 4.0), 4.0));
    var contrast = mix(0.10, 0.16, storm);
    contrast = mix(contrast, min(contrast, 0.06), frame.overcast * (1.0 - storm));
    contrast *= clamp((depthLuma - 0.27) / 0.15, mix(0.15, 0.35, storm), 1.0);
    return color * WATER_CAST * (1.0 + contrast * onDash * lit);
}
fn mirrorBaseStop(world: vec2f) -> i32 {
    if (frame.mirrorRect.z <= 0.0) { return -1; }
    let texel = vec2i(floor(world - frame.mirrorRect.xy));
    let cell = texel >> vec2u(1u);
    if (cell.x < 0 || cell.y < 0 || cell.x >= i32(frame.mirrorRect.z) || cell.y >= i32(frame.mirrorRect.w)) { return -1; }
    let rows = textureLoad(coastField, cell, 0).ba;
    let packed = i32(select(rows.y, rows.x, (texel.y & 1) == 0) * 255.0 + 0.5);
    return (select(packed >> 4u, packed, (texel.x & 1) == 0) & 15) - 1;
}
fn stillPawAt(p: vec2f) -> f32 {
    if (frame.stillWater.x <= 0.0) { return 0.0; }
    let gust = seaGustAt(p);
    if (seaPawAt(p, gust, waterBayer4(p))) { return gust; }
    return 0.0;
}
fn mirrorStormColour(color: vec3f, px: vec2f, gone: ptr<function, bool>) -> vec3f {
    *gone = false;
    if (${kind === 'generic' ? 'batch.terrainBatch == 0u' : kind !== 'terrain'}) { return color; }
    // EN-7 — the frame's one rain break (GLSL u_mirrorBreak).
    var drop = frame.mirrorBreak;
    var sd: f32;
    var flags: u32;
    if (frame.stillWater.x > 0.0 && coastFieldAt(px, &sd, &flags) && (flags & 1u) != 0u && (flags & ${COAST_FIELD_FLAGS.lagoon}u) != 0u) {
        let paw = stillPawAt(floor(px));
        if (paw > 0.0) { drop = max(drop, min(${STILL_MIRROR_BREAK.cap.toFixed(2)}, ${STILL_MIRROR_BREAK.base.toFixed(2)} + ${STILL_MIRROR_BREAK.gain.toFixed(2)} * paw)); }
    }
    if (drop <= 0.0 || waterBayer4(floor(px)) >= drop) { return color; }
    let stop = mirrorBaseStop(px);
    if (stop < 0) { return color; }
    *gone = true;
    return WATER_STOPS[stop];
}
// RG-5 — open terrain water under a squall or shower (GLSL seaOpenWater).
var<private> seaOpenWater: bool = false;
// SEA-2 / SEA-3 — the sky's share main() lays on this texel (GLSL seaSkyTake).
var<private> seaSkyTake: f32 = 0.0;
// 3.7 / SEA-1 — proportional luma lift on baked mirror texels over sunlit open water.
fn liftMirrorColour(color: vec3f, px: vec2f) -> vec3f {
    if (${kind === 'generic' ? 'batch.terrainBatch == 0u' : kind !== 'terrain'} || frame.seaLift <= 0.0) { return color; }
    let mStop = mirrorBaseStop(px);
    if (mStop < 2) { return color; }
    let p = floor(px);
    let order = waterBayer4(p);
    let isOpen = f32(mStop) >= openSeaStop(openSeaDepth(p), order);
    var mSd: f32;
    var mFlags: u32;
    let isShelf = !isOpen && coastFieldAt(px, &mSd, &mFlags) && (mFlags & ${COAST_FIELD_FLAGS.sea}u) != 0u && mSd > ${SWELL_SHORE_SD.toFixed(2)};
    let lift = select(select(0.0, frame.seaLift - 1.0, isShelf && frame.seaLift > 1.0), frame.seaLift, isOpen);
    if (lift <= 0.0) { return color; }
    var m = 1.0;
    if (frame.cloud.z > 0.0) { m = cloudSeamField(p, cloudNoiseAt(p), order, frame.seaSunlit); }
    let lifted = seaLiftedStop(f32(mStop), lift, m, order);
    if (lifted >= f32(mStop) - 0.5) { return color; }
    let baseL = max(0.05, dot(WATER_STOPS[mStop], GRADE_LUMA));
    let liftL = dot(seaStopRgb(lifted), GRADE_LUMA);
    return clamp(color * (liftL / baseL), vec3f(0.0), vec3f(1.0));
}
// 3.10 — caustics on stops 0..1 and sunlit river/lagoon stop 2 outside cast shade.
fn causticSurface(p: vec2f, stop: i32) -> bool {
    if (stop <= 1) { return true; }
    if (stop != 2) { return false; }
    var cSd: f32;
    var cFlags: u32;
    if (!coastFieldAt(p, &cSd, &cFlags)) { return false; }
    if ((cFlags & ${COAST_FIELD_FLAGS.water}u) == 0u || (cFlags & ${COAST_FIELD_FLAGS.sea}u) != 0u) { return false; }
    return !(frame.shadeRect.w > 0.0 && shadeGroundAt(p));
}
fn canalRow(x: f32) -> f32 {
    ${CANAL_ROW_SHADER}
}
// Two opposing curls just downstream of the arch feet. Sweep broken arcs
// around 2:1 ellipses, leaving the centres and the main thread open.
fn archWake(p: vec2f, tick: f32) -> f32 {
    let south = p.x < -142.0;
    let hub = select(vec2f(-119.0, 695.0), vec2f(-166.0, 717.0), south);
    let dx = p.x - hub.x;
    let dy = p.y - hub.y;
    let r = sqrt(dx * dx + 4.0 * dy * dy);
    let inner = r < 12.0;
    let rim = select(16.0, 9.0, inner);
    if (abs(r - rim) > 1.0) { return 0.0; }
    let u = dx / r;
    let turn = select(3.0 - u, 1.0 + u, dy < 0.0);
    let phase = glslMod(turn * 4.0 + select(tick, -tick, south) + select(0.0, 6.0, inner), 16.0);
    if (phase < 2.0) { return 3.0; }
    if (phase < 6.0 || (phase >= 8.0 && phase < 10.0)) { return 2.0; }
    return 0.0;
}
// Four scuppers over the canal. The plunge travels a little downstream
// before it opens into a half ring. Only liquid precipitation reaches here.
fn quayRipple(p: vec2f, tick: f32, rain: f32) -> f32 {
    let bay = floor((p.x + 449.0) / 52.0);
    let dx = p.x + 423.0 - bay * 52.0;
    let dy = p.y - 521.0 - bay * 26.0;
    let age = glslMod(tick + bay * 5.0, 12.0);
    if (dy < -2.0 || dy > 14.0 || rain <= glslMod(bay * 3.0, 4.0) * 0.1875) { return 0.0; }
    if (abs(dx) <= 2.0 && dy <= 1.0 && age < 6.0) { return 3.0; }
    let d = vec2f(dx - floor(age * 0.5), dy * 2.0 - floor(age * 0.5));
    if (abs(length(d) - 3.0 - age * 1.5) > 1.0 || (dy > 1.0 && dx > 0.0 && dx < 4.0)) { return 0.0; }
    return select(2.0, 3.0, age < 4.0);
}
fn canalStroke(p: vec2f, tick: f32, rain: f32) -> f32 {
    if (rain > 0.0 && p.x >= -449.0 && p.x < -241.0) {
        let ripple = quayRipple(p, tick, rain);
        if (ripple > 0.0) { return ripple; }
    }
    if (p.x >= -184.0 && p.x <= -101.0 && p.y >= 686.0 && p.y <= 726.0) {
        let curl = archWake(p, tick);
        if (curl > 0.0) { return curl; }
    }
    // Follow the last spill (-656,361) down and left, then turn east.
    // Both coordinates meet the straight reach exactly on row 401.
    var t = p.y - canalRow(p.x);
    var s = p.x;
    if (p.y < 401.0) {
        let fall = p.y - 361.0;
        t = -656.0 + floor(fall * (fall / 32.0 - 1.5)) - p.x;
        s = p.y - 1067.0 - t;
    }
    let lane = floor((t + 4.0) / 8.0);
    let side = abs(lane);
    if (side > 4.0 || side > 1.0 + (p.y - 361.0) / 24.0) { return 0.0; }
    let bend = floor(abs(glslMod(s + lane * 23.0, 96.0) - 48.0) / 12.0) - 2.0;
    let row = t - 8.0 * lane - bend;
    if (row != 0.0 && row != 1.0) { return 0.0; }
    // The core overtakes the flanks. A dark underside, long jade facet,
    // skip and silver tip travel together, thinning into the channel.
    let run = s - tick * select(1.0, 2.0, side <= 1.0) + lane * 17.0;
    let h = waterLatticeHash(vec2f(floor(run / 36.0), lane));
    let density = (0.94 - side * 0.18) * clamp((368.0 - p.x) / 176.0, 0.0, 1.0);
    if (h >= density) { return 0.0; }
    let at = glslMod(run, 36.0) - floor(fract(h * 8.0) * 9.0);
    let span = 10.0 + floor(fract(h * 32.0) * 12.0);
    if (at < 0.0 || at >= span) { return 0.0; }
    if (row == 1.0) { return select(0.0, 1.0, at >= 3.0 && at < span - 4.0); }
    if (at >= span - 3.0) { return select(2.0, 3.0, side <= 1.0); }
    return select(0.0, 2.0, at < span - 5.0);
}
fn applyWaterState(color0: vec3f, px: vec2f, seaPath: ptr<function, bool>) -> vec3f {
    *seaPath = false;
    seaSkyTake = 0.0;
    var color = color0;
    var contactSd: f32;
    var contactFlags: u32;
    if (coastFieldAt(px, &contactSd, &contactFlags) && (contactFlags & 64u) == 0u) {
        let offset = cycleOffsetAt(px);
        let p = floor(px);

        if ((contactFlags & 32u) != 0u) {
            let lane = glslMod(p.x, 2.0) + 2.0 * glslMod(p.y, 2.0);
            let phase = glslMod(floor(frame.timeMs * frame.waterFx.x / 300.0), 3.0);
            let digit = glslMod(floor((offset - 32.0) / pow(3.0, lane) + 0.00001), 3.0);
            let eddy = offset == 113.0 && glslMod(floor((contactSd * 64.0 + 128.0) / exp2(lane + 4.0 * glslMod(floor(frame.timeMs * 0.003 * frame.waterFx.x), 2.0))), 2.0) == 1.0;
            if (eddy || (offset < 113.0 && ((digit == 1.0 && (phase != 1.0 || glslMod(p.x, 4.0) != 0.0))
                || (digit == 2.0 && phase == 2.0 && glslMod(p.x, 6.0) < 2.0)))) { return applyWaterMood(WATER_FOAM * foamNightScale()) * WATER_CAST; }
        } else if (${kind === 'generic' ? 'batch.terrainBatch != 0u' : kind === 'terrain'} && (contactFlags & ${COAST_FIELD_FLAGS.water | COAST_FIELD_FLAGS.reflection | COAST_FIELD_FLAGS.lagoon}u) == 4u
            && p.x >= -712.0 && p.x < 368.0 && p.y >= 361.0 && p.y < 928.0
            && ((offset >= 16.0 && offset < ${(16 + RIVER_THREAD_AXES.length).toFixed(1)})
                || (p.y < 401.0 && p.x < -612.0) || (p.x >= 80.0 && p.y >= 775.0))) {
            let stroke = canalStroke(p, floor(frame.timeMs * 0.006 * frame.waterFx.x), frame.waterFx.y);
            if (stroke > 0.0 && waterStopIndex(color) >= 0) {
                if (stroke == 1.0) { return applyWaterMood(mix(color, WATER_STOPS[5], 0.22)) * WATER_CAST; }
                let light = select(0.32, 0.72, stroke == 3.0);
                return applyWaterMood(mix(color, WATER_FOAM * foamNightScale(), light)) * WATER_CAST;
            }
        }
    }
    if (color.b < color.r + 0.02 || color.g < color.r) {
        var sd: f32;
        var flags: u32;
        if (${kind === 'generic' ? 'batch.terrainBatch != 0u' : kind === 'terrain'} && coastFieldAt(px, &sd, &flags) && (flags & 1u) != 0u) {
            return applyWaterMood(liftMirrorColour(color, px)) * WATER_CAST;
        }
        return color;
    }
    let stop = waterStopIndex(color);
    let clock = frame.waterFx.x;
    let p = floor(px);
    if (stop < 0) {
        var lifted = liftMirrorColour(color, px);
        if (sameColour(color, WATER_FOAM) || sameColour(color, WATER_FOAM_CREST)) {
            lifted *= foamNightScale();
        }
        if (clock <= 0.0) { return staticWaterDashes(lifted, px); }
        return applyWaterMood(lifted) * WATER_CAST;
    }
    // SEA-1 — with the look on, open water is flagged under any sky (GLSL).

    seaOpenWater = ${kind === 'generic' ? 'batch.terrainBatch != 0u' : kind === 'terrain'} && (frame.squall.w > 0.0 || frame.cloud.w > 0.0) && stop >= 2
        && f32(stop) >= openSeaStop(openSeaDepth(p), waterBayer4(p));
    let storm = step(0.5, frame.weather.z);
    let deepTick = floor(frame.timeMs * 0.006 * clock);
    let glint = glintDash(p, nativePixel((p + 0.5 + frame.cameraXy) * frame.cameraScale), frame.glint, frame.cameraScale * frame.fxDivisor, deepTick);
    if (glint > 0.5) {
        *seaPath = true;
        return frame.glintStops[select(1, 0, glint > 1.5)].xyz;
    }
    var base = stop;
    var cap = 0.0;
    var near = 0.0;
    var openWater = false;
    if (stop >= 2) {
        let order = waterBayer4(p);
        let open = f32(stop) >= openSeaStop(openSeaDepth(p), order);
        openWater = open;
        var sd: f32;
        var flags: u32;
        let shelf = !open && coastFieldAt(p, &sd, &flags) && (flags & ${COAST_FIELD_FLAGS.sea}u) != 0u && sd > ${SWELL_SHORE_SD.toFixed(2)};
        if (open || shelf) {
            let excess = islandExcess(p + 0.5);
            let s = swellPhase(p);
            near = seaNear(excess);
            if (open) { base = i32(seaBodyStop(p, s, f32(stop), excess, order)); }
            // SEA-2 — a set's lit slope.
            let litSlope = base < stop;
            if (open && frame.seaSunlit > 0.0 && cloudSeamField(p, cloudNoiseAt(p), order, frame.seaSunlit) < frame.seaSunlit) { base = max(base - 1, 0); }
            // SEA-1 — the open sea's lift (shadeOpenSea); above 1 stop, shelf lifts by (seaLift - 1).
            if (open && frame.seaLift > 0.0) {
                var m = 1.0;
                if (frame.cloud.z > 0.0) { m = cloudSeamField(p, cloudNoiseAt(p), order, frame.seaSunlit); }
                base = i32(seaLiftedStop(f32(base), frame.seaLift, m, order));
            } else if (shelf && frame.seaLift > 1.0) {
                var m = 1.0;
                if (frame.cloud.z > 0.0) { m = cloudSeamField(p, cloudNoiseAt(p), order, frame.seaSunlit); }
                base = i32(seaLiftedStop(f32(base), frame.seaLift - 1.0, m, order));
            }
            var paw = 0.0;
            if (open) { paw = seaPawCaps(p, order); }
            // SEA-3 — calm: no caps; fresh: more cap clusters (GLSL).
            if (open && seaFresh()) { paw += ${SEA_STATE.freshCaps.toFixed(2)}; }
            if (open && seaCalm()) { cap = 0.0; } else { cap = swellCap(p, s, near, paw); }
            // SEA-2 / SEA-3 — the cool sky on lit slopes, static caps and calm lanes.
            if (open) {
                var take = 0.0;
                if (litSlope || cap > 0.0) { take = frame.seaState.x; }
                if (seaCalm() && seaCalmLane(p)) { take = max(take, ${SEA_STATE.laneWeight.toFixed(2)}); }
                if (take > 0.0 && !inSunRoad(p, nativePixel((p + 0.5 + frame.cameraXy) * frame.cameraScale), frame.glint, frame.cameraScale * frame.fxDivisor)) { seaSkyTake = take; }
            }
            if (starlightAt(p, cap, frame.starlight, deepTick)) {
                return applyWaterMood(WATER_FOAM_CREST) * WATER_CAST;
            }
        }
    }
    if (base != stop) { color = seaStopRgb(f32(base)); }
    let lighter = max(base - 1, 0);
    var shallower = WATER_FOAM_CREST * foamNightScale();
    if (base > 1) { shallower = WATER_STOPS[lighter]; }
    if (frame.waterFx.y > 0.0 && rainRingAt(p, frame.waterFx.y, storm, clock)) {
        if (base == 0) { return applyWaterMood(WATER_FOAM * foamNightScale()) * WATER_CAST; }
        return applyWaterMood(WATER_STOPS[lighter]) * WATER_CAST;
    }
    let shallows = stop <= 1;
    if (shallows && waterHash12(floor(p / vec2f(2.0, 1.0)) + vec2f(3.0, 71.0)) < 0.04) {
        return applyWaterMood(SEABED_SPECKS[stop]) * WATER_CAST;
    }
    if (cap > 0.5 && clock <= 0.0) { return applyWaterMood(WATER_STOPS[max(base - i32(cap), 0)]) * WATER_CAST; }
    if (clock <= 0.0) {
        if (frame.waterFx.z > 0.0 && causticSurface(p, stop) && causticAt(p, 0.0)) { return applyWaterMood(CAUSTICS[stop]) * WATER_CAST; }
        return staticWaterDashes(color, px);
    }
    let cell = floor(p / vec2f(3.0, 1.0));
    let origin = cell * vec2f(3.0, 1.0);
    let offset = cycleOffsetAt(origin);
    var originSd: f32;
    var originFlags: u32;
    let still = (offset < 15.5 || offset > 31.5) && coastFieldAt(origin, &originSd, &originFlags)
        && (originFlags & ${COAST_FIELD_FLAGS.water}u) != 0u && (originFlags & ${COAST_FIELD_FLAGS.lagoon}u) != 0u;
    if (still) {
        let paw = stillPawAt(p);
        if (paw > 0.0) {
            let ruffle = textureSampleLevel(cloudTile, cloudSampler, fract((p + vec2f(211.0, 91.0)) / vec2f(144.0, 48.0)), 0.0).r;
            let order = 0.55 * ruffle + 0.45 * waterBayer4(p);
            if (waterHash12(p + vec2f(131.0, 57.0)) < ${STILL_PAW_RIPPLE.toFixed(2)} && order > 0.5) {
                if (base == 0) { return applyWaterMood(WATER_FOAM_CREST * foamNightScale()) * WATER_CAST; }
                return applyWaterMood(WATER_STOPS[lighter]) * WATER_CAST;
            }
            if (order < min(${STILL_PAW_ORDER.cap.toFixed(2)}, ${STILL_PAW_ORDER.base.toFixed(2)} + ${STILL_PAW_ORDER.gain.toFixed(2)} * paw)) {
                return applyWaterMood(WATER_STOPS[min(base + 1, 4)]) * WATER_CAST;
            }
        }
    }
    let calm = select(1.0, frame.stillWater.y, still);
    var course = 0.0;
    if (offset < 15.5) {
        if (waterHash12(cell) < mix(${NEAR_SHORE_DASH_DENSITY.toFixed(2)} * calm, 0.7, storm)) {
            let entry = glslMod(glslMod(offset, 16.0) + floor(frame.timeMs * 0.004 * clock), 16.0);
            course = select(select(0.0, 2.0, entry > 13.5), 1.0, entry > 14.5);
            if (course > 0.0 && storm > 0.5 && waterHash12(cell + vec2f(17.0, 31.0)) < 0.25) { course = 3.0; }
        }
    } else if (stop >= 2 && !(openWater && seaCalm())) {
        if (offset < 200.0) { return applyWaterMood(color) * WATER_CAST; }
        var density = ${NEAR_SHORE_DASH_DENSITY.toFixed(2)};
        if (stop >= 3) { density = ${DEEP_DASH_DENSITY.toFixed(2)}; }
        let lit = deepSwellLit(p, deepTick, storm, density * calm);
        course = select(lit, 3.0, lit > 1.5);
    }
    // SEA-3 — a fresh sea's whitecap streaks on open water.
    var streak = 0.0;
    if (openWater) { streak = seaStreakAt(p); }
    if (course > 2.5 || streak > 1.5) {
        seaSkyTake = 0.0;
        return applyWaterMood(WATER_FOAM * foamNightScale()) * WATER_CAST;
    }
    if (course > 1.5) { return applyWaterMood(shallower) * WATER_CAST; }
    var crestRise = 0;
    if (course > 0.5) { crestRise = select(1, 2, offset > 31.5 && near > 0.8); }
    let rise = max(max(i32(cap), i32(streak)), crestRise);
    if (rise > 0) { return applyWaterMood(WATER_STOPS[max(base - rise, 0)]) * WATER_CAST; }
    if (frame.waterFx.z > 0.0 && causticSurface(p, stop) && causticAt(p, clock)) { return applyWaterMood(CAUSTICS[stop]) * WATER_CAST; }
    return applyWaterMood(color) * WATER_CAST;
}
`;

export const WATER_SCENE_WGSL = waterSceneWgsl();
