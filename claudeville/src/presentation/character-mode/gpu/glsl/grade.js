import { RECEIVER_LUMA_CEILING, SNOW_ALBEDOS } from '../../../../config/artPalette.js';
import {
    AFTERGLOW, SEA_FRESNEL_Y, SEA_FRESNEL_BANDS, SEA_FRESNEL_WEIGHT, SEA_FRESNEL_FAR, WATER_MAX_SATURATION,
    WATER_DAY_MAX_SATURATION, WATER_NIGHT_MAX_SATURATION,
} from '../../GradeEvaluator.js';

// 1.2 — the pool strength (luma of colour x course weight x energy, the
// `strength` stepPool reads) at which a warm course lands on its C1 stop in
// full: a village lantern's or brazier's thin rim course at night (0.21-0.26)
// already does, a faint light lands in proportion. The Canvas pool stamp
// (CanvasGrade) lands on the same rule.
export const LAND_FULL_STRENGTH = 0.2;

export function diurnalConstants(wgsl) {
    const fields = {
        ALPENGLOW_TINT: AFTERGLOW.alpenglowTint, ALPENGLOW_GAIN: AFTERGLOW.alpenglowGain,
        ALPENGLOW_SHARE: AFTERGLOW.alpenglowShare, SEA_FRESNEL_Y, SEA_FRESNEL_BANDS,
        SEA_FRESNEL_WEIGHT, SEA_FRESNEL_FAR,
    };
    return Object.entries(fields).map(([name, value]) => {
        const vector = Array.isArray(value);
        const type = vector ? `vec${value.length}${wgsl ? 'f' : ''}` : (wgsl ? 'f32' : 'float');
        const init = vector ? `${type}(${value.map(v => v.toFixed(2)).join(', ')})` : value.toFixed(2);
        return wgsl ? `const ${name}: ${type} = ${init};` : `const ${type} ${name} = ${init};`;
    }).join('\n');
}

// C2 — the grade is no longer six constant phase rows. `GradeEvaluator`
// interpolates eight authored daily keys plus weather and moon rows on the
// CPU; every backend runs this one GLSL block on the unpremultiplied albedo
// (resident scene pass, hybrid PostFx) or its CPU mirror (Canvas), then adds
// local light pools and authored emission after it, so lit pixels are exempt
// from the night desaturation.
export const GRADE_UNIFORM_NAMES = Object.freeze([
    'u_gradeExposure', 'u_gradeSaturation', 'u_gradeGain', 'u_gradeLift',
    'u_gradeGamma', 'u_gradePurkinje', 'u_gradeShadow', 'u_gradeHighlight',
    'u_gradeEdge', 'u_edgeAlpha', 'u_poolGain',
]);

// The numbers GRADE_GLSL and its WebGPU twin (wgsl/grade.js GRADE_WGSL) share,
// each interpolated into both dialects at the precision written here, so the
// two shaders cannot drift apart and a change here changes both (CanvasGrade
// mirrors the pool/land stops on the CPU).
export const GRADE_CONSTANTS = Object.freeze({
    WATER_MAX_SATURATION: Object.freeze({ value: WATER_MAX_SATURATION, digits: 3 }),
    WATER_DAY_MAX_SATURATION: Object.freeze({ value: WATER_DAY_MAX_SATURATION, digits: 3 }),
    // NE v0.67.1 S
    WATER_NIGHT_MAX_SATURATION: Object.freeze({ value: WATER_NIGHT_MAX_SATURATION, digits: 3 }),
    POOL_RIM: Object.freeze({ value: Object.freeze([1.484, 0.914, 0.430]), digits: 3 }),
    POOL_MID: Object.freeze({ value: Object.freeze([1.208, 0.981, 0.577]), digits: 3 }),
    POOL_CORE: Object.freeze({ value: Object.freeze([1.089, 0.995, 0.786]), digits: 3 }),
    LAND_MID: Object.freeze({ value: Object.freeze([1.346, 0.948, 0.504]), digits: 3 }),
    LAND_SHARE: Object.freeze({ value: Object.freeze([0.84, 0.88, 0.90]), digits: 2 }),
    // Ambient-only falloff: six held courses, lower energy than the old
    // three-course discs; attention and authored ramp receivers stay unchanged.
    // NE v0.67.1 A: warm outer rings without lifting pool weights.
    AMBIENT_POOL_STOPS: Object.freeze({ value: Object.freeze([0.04, 0.12, 0.25, 0.40, 0.58, 0.75]), digits: 2 }),
    AMBIENT_POOL_WEIGHTS: Object.freeze({ value: Object.freeze([0.035, 0.10, 0.20, 0.32, 0.50, 0.76]), digits: 3 }),
    AMBIENT_POOL_CHROMA: Object.freeze({ value: Object.freeze([0.40, 0.55, 0.68, 0.80, 0.90, 1.00]), digits: 2 }),
    AMBIENT_POOL_SHARE: Object.freeze({ value: Object.freeze([0.30, 0.45, 0.58, 0.72, 0.84, 0.92]), digits: 2 }),
    LAND_FULL_STRENGTH: Object.freeze({ value: LAND_FULL_STRENGTH, digits: 2 }),
    RECEIVER_LUMA_CEILING: Object.freeze({ value: RECEIVER_LUMA_CEILING, digits: 4 }),
    RECEIVER_HEADROOM: Object.freeze({ value: 0.018, digits: 3 }),
    RECEIVER_OKL_CEILING: Object.freeze({ value: 0.836, digits: 3 }),
    ATTENTION_OKL_CEILING: Object.freeze({ value: 0.852, digits: 3 }),
    // The vignette's dither: the cell in screen px and the share of its radius
    // over which each course crosses.
    VIGNETTE_CELL: Object.freeze({ value: 4, digits: 1 }),
    VIGNETTE_DITHER: Object.freeze({ value: 0.16, digits: 2 }),
    // Hue and light are separate on a standing sprite. The night grade turns a
    // villager's value down but hands back this share of the costume's own
    // colour at that value, and a warm pool lays only this share of its own
    // hue on a body or a prop (1 on ground and walls).
    BODY_NIGHT_HUE: Object.freeze({ value: 0.75, digits: 2 }),
    BODY_POOL_LAND: Object.freeze({ value: 0.12, digits: 2 }),
    PROP_POOL_LAND: Object.freeze({ value: 0.4, digits: 2 }),
});

/** One GRADE_CONSTANTS entry as shader literal text (`1.484, 0.914, 0.430` for a triple). */
export function gradeLiteral(constants, name) {
    const { value, digits } = constants[name];
    return Array.isArray(value) ? value.map(lane => lane.toFixed(digits)).join(', ') : value.toFixed(digits);
}

/** GRADE_GLSL from a constants table (the shipped one is `GRADE_CONSTANTS`). */
export function gradeGlsl(constants = GRADE_CONSTANTS) {
    const k = name => gradeLiteral(constants, name);
    return `
uniform float u_gradeExposure;
uniform float u_gradeSaturation;
uniform vec3 u_gradeGain;
uniform vec3 u_gradeLift;
uniform vec3 u_gradeGamma;
uniform vec3 u_gradePurkinje;
uniform vec3 u_gradeShadow;
uniform vec3 u_gradeHighlight;
uniform vec4 u_faceExtra;
uniform vec4 u_faceKey;
uniform vec3 u_gradeEdge;
uniform float u_edgeAlpha;
// 1.2 — pool multiply strength from the grade (falls as the ambient rises).
uniform float u_poolGain;

const vec3 GRADE_LUMA = vec3(0.2126, 0.7152, 0.0722);

// Night desaturates toward a Purkinje-blue grey, the key light and weather
// set the ambient, the lift keeps a floor, and a luminance-keyed split tone
// gives golden hour warm highlights over violet shadows. \`lift\` is false for
// additive batches so a full-viewport additive field never lifts the void.
vec3 timeGradeBase(vec3 albedo, bool lift) {
    float lin = dot(albedo, GRADE_LUMA);
    vec3 c = mix(vec3(lin) * u_gradePurkinje, albedo, u_gradeSaturation);
    c = max(c, vec3(0.0)) * u_gradeGain * u_gradeExposure;
    if (lift) c = u_gradeLift + c * (1.0 - u_gradeLift);
    c = pow(max(c, vec3(0.0)), u_gradeGamma);
    return c;
}
vec3 lumaTint(float lin) {
    float sh = 1.0 - smoothstep(0.06, 0.42, lin);
    float hi = smoothstep(0.38, 0.82, lin);
    return mix(mix(vec3(1.0), u_gradeShadow, sh), u_gradeHighlight, hi);
}
vec3 applyTimeGrade(vec3 albedo, bool lift) {
    vec3 c = timeGradeBase(albedo, lift) * lumaTint(dot(albedo, GRADE_LUMA));
    return c / max(1.0, max(c.r, max(c.g, c.b)));
}

// V6 / NE v0.67.1 S — graded water held at WATER_DAY_MAX_SATURATION (0.44) by
// day, WATER_NIGHT_MAX_SATURATION (0.52) on clear nights, and blends back to
// WATER_MAX_SATURATION (0.37) in storm (HSV), pulled toward its own luma
// so hue, luma and the cool R−B sign are kept. CPU twin: GradeEvaluator.
const float WATER_MAX_SATURATION = ${k('WATER_MAX_SATURATION')};
const float WATER_DAY_MAX_SATURATION = ${k('WATER_DAY_MAX_SATURATION')};
const float WATER_NIGHT_MAX_SATURATION = ${k('WATER_NIGHT_MAX_SATURATION')};
vec3 capSaturation(vec3 c, float maxS) {
    float hi = max(c.r, max(c.g, c.b));
    float spread = hi - min(c.r, min(c.g, c.b));
    if (hi <= 0.0 || spread <= maxS * hi) return c;
    float y = dot(c, GRADE_LUMA);
    float k = clamp(maxS * y / max(1e-6, spread - maxS * (hi - y)), 0.0, 1.0);
    return y + (c - y) * k;
}

// 1.2 — stepped light pools. Each light is stepped on its own falloff
// \`shape\` (0..1, occlusion applied): three courses at 0.12 / 0.40 / 0.75
// with an ordered dither (\`order\` in [0, 1)) on the edges, so every pool has
// a rim, a mid ring and a core at ~0.8 / 0.54 / 0.33 of its radius whatever
// its intensity (a bright brazier no longer fills its disc with one flat
// core). The caller accumulates \`colour x poolWeight(steps) x energy\` and the
// deepest step at the pixel.
float poolSteps(float shape, float order) {
    float q = shape + (order - 0.5) * 0.08;
    return step(0.12, q) + step(0.40, q) + step(0.75, q);
}

float poolWeight(float steps) {
    return steps < 0.5 ? 0.0 : steps < 1.5 ? 0.30 : steps < 2.5 ? 0.54 : 0.76;
}

// Six ambient courses on the same world-texel Bayer seams. The outer veil
// is near-neutral and very faint, not another saturated orange ring.
const float AMBIENT_POOL_STOPS[6] = float[6](${k('AMBIENT_POOL_STOPS')});
const float AMBIENT_POOL_WEIGHTS[6] = float[6](${k('AMBIENT_POOL_WEIGHTS')});
const float AMBIENT_POOL_CHROMA[6] = float[6](${k('AMBIENT_POOL_CHROMA')});
const float AMBIENT_POOL_SHARE[6] = float[6](${k('AMBIENT_POOL_SHARE')});
int ambientPoolIndex(float steps) { return clamp(int(steps) - 1, 0, 5); }
float ambientPoolSteps(float shape, float order) {
    float q = shape + (order - 0.5) * 0.08;
    float steps = 0.0;
    for (int i = 0; i < 6; i++) steps += step(AMBIENT_POOL_STOPS[i], q);
    return steps;
}
float ambientPoolWeight(float steps) {
    return steps < 0.5 ? 0.0 : AMBIENT_POOL_WEIGHTS[ambientPoolIndex(steps)];
}

// Warm sources (lanterns, braziers, windows) land on the C1 emissive ramp —
// #ff9d4a rim, #ffcf7a mid, #ffe9b8 core, luma-normalised — so each course
// reads as its own amber step; cool/rune lights keep 70 % of their own hue.
const vec3 POOL_RIM = vec3(${k('POOL_RIM')});
const vec3 POOL_MID = vec3(${k('POOL_MID')});
const vec3 POOL_CORE = vec3(${k('POOL_CORE')});
// The course tint of an accumulated light (luma-normalised) and its strength.
vec3 poolTint(vec3 light, float steps, out float strength, out float warm) {
    float l = dot(light, GRADE_LUMA);
    vec3 hue = light / l;
    warm = clamp((hue.r - hue.b) * 1.25, 0.0, 1.0);
    strength = min(l, 1.0);
    vec3 ramp = steps < 1.5 ? POOL_RIM : steps < 2.5 ? POOL_MID : POOL_CORE;
    return mix(mix(vec3(1.0), hue, 0.7), ramp, warm);
}

vec3 ambientPoolTint(vec3 light, float steps, out float strength, out float warm) {
    float l = dot(light, GRADE_LUMA);
    vec3 hue = light / l;
    warm = clamp((hue.r - hue.b) * 1.25, 0.0, 1.0);
    strength = min(l, 1.0);
    int course = ambientPoolIndex(steps);
    vec3 ramp = mix(POOL_RIM, POOL_CORE, float(course) / 5.0);
    vec3 tint = mix(mix(vec3(1.0), hue, 0.7), ramp, warm);
    return mix(vec3(1.0), tint, AMBIENT_POOL_CHROMA[course]);
}

// 1.2 — where a warm pool lands. Light added onto a receiver keeps the
// receiver's hue (blue night grass + amber = lime, blue-grey stone + amber =
// khaki), so each warm course also pulls the lit pixel toward its own stop on
// the C1 emissive ramp at the pixel's luma: the rim on #ff9d4a, the mid ring
// half way to #ffcf7a, the core on #ffcf7a. The core lands one stop below the
// flame core (#ffe9b8), so the source still reads brighter and the core keeps
// its chroma. Luma is kept, so the receiver's texture stays in the value.
const vec3 LAND_RIM = POOL_RIM;
const vec3 LAND_MID = vec3(${k('LAND_MID')});
const vec3 LAND_CORE = POOL_MID;
// Share of the landing per course (rim, mid, core) at full pool light: high
// enough that a pool on night grass lands on its amber stop instead of
// reading as khaki or olive (the grass's own green keeps a sixth at most).
const vec3 LAND_SHARE = vec3(${k('LAND_SHARE')});
// The least share of the value a course lands with, whatever the pool adds:
// the thin outer course on night grass adds little value, so without a floor
// its green kept most of the pixel and it read khaki-olive beside the amber
// inner course. The floor is the pool's own strength over
// LAND_FULL_STRENGTH, one rule on every course: a deeper course only lies
// where more light falls, so an inner course never lands duller than the rim
// round it and no light, however faint, lands as a ring (a lantern lands
// every course in full, a faint light every course in part). Luma is kept,
// so the value ladder is unchanged.
const float LAND_FULL_STRENGTH = ${k('LAND_FULL_STRENGTH')};
// The stop at luma \`y\`, pulled toward grey only as far as the gamut needs
// (hue and luma kept).
vec3 onStop(vec3 stop, float y) {
    vec3 c = stop * y;
    float hi = max(c.r, max(c.g, c.b));
    return hi > 1.0 ? y + (c - y) * ((1.0 - y) / (hi - y)) : c;
}

// V5 — the receiver ceiling (C1 \`RECEIVER_LUMA_CEILING\`, encoded Rec.709
// luma, okL 0.80). Light that lifts a receiver above it, or above the
// receiver's own graded value where daylight already put it higher, keeps a
// quarter of the excess at the knee, so the cobble under a pool core keeps
// its texture instead of clipping to cream. Summed lamps can put several
// times the ceiling on bright stone, so the quarter-slope eases into a fixed
// headroom (0.018 luma) instead of running on to white; the course steps stay
// distinct because the curve never goes flat. The knee takes value only: the
// colour's offset from its luma is kept (fitted into gamut), so a pool keeps
// its warmth and chroma instead of greying as it is pulled down — scaling the
// colour by y2/y cost the plaza pools a third of their R−B.
const float RECEIVER_LUMA_CEILING = ${k('RECEIVER_LUMA_CEILING')};
const float RECEIVER_HEADROOM = ${k('RECEIVER_HEADROOM')};
const float NO_FACE = 9.0;
// C-W2 — lying snow is white paper to the key light: the frame's split tone
// turns it pink at sunrise and sand at golden hour. Texels painted in the
// snow ramp take a gentler one (blue-violet shade, cream light).
const vec3 SNOW_ALBEDO[${SNOW_ALBEDOS.length}] = vec3[${SNOW_ALBEDOS.length}](
    ${SNOW_ALBEDOS.map(c => `vec3(${c.map(v => `${v}.0`).join(', ')})`).join(',\n    ')});
bool isSnowAlbedo(vec3 albedo) {
    vec3 texel = albedo * 255.0;
    if (texel.b < texel.r) return false;
    for (int i = 0; i < ${SNOW_ALBEDOS.length}; i++) {
        vec3 d = abs(texel - SNOW_ALBEDO[i]);
        if (max(d.r, max(d.g, d.b)) < 1.6) return true;
    }
    return false;
}
vec3 faceTint(float k) {
    return k >= 0.0 ? mix(vec3(1.0), u_gradeHighlight, k) : mix(vec3(1.0), u_gradeShadow, -k);
}
bool warmBand(vec3 c) {
    return c.r >= c.g && c.g >= c.b && c.g - c.b >= 0.25 * (c.r - c.b) && c.r > c.b;
}
vec3 faceGuard(vec3 f, vec3 refN) {
    vec3 c = capSaturation(f, warmBand(f) && dot(f, GRADE_LUMA) > 0.50 ? 0.50 : 0.56);
    float cap = min(dot(refN, GRADE_LUMA) * 1.12, RECEIVER_LUMA_CEILING);
    float y = dot(c, GRADE_LUMA);
    if (y > cap) return c * (cap / y);
    return c;
}
vec3 applyTimeGradeFaced(vec3 albedo, bool lift, float k, bool snow, out vec3 refN) {
    vec3 base = timeGradeBase(albedo, lift);
    float lin = dot(albedo, GRADE_LUMA);
    vec3 tint = lumaTint(lin);
    if (snow) tint = mix(mix(vec3(1.0), u_gradeShadow, 0.45), mix(vec3(1.0), u_gradeHighlight, 0.25), smoothstep(0.62, 0.80, lin));
    vec3 r = base * tint;
    refN = r / max(1.0, max(r.r, max(r.g, r.b)));
    if (k > 1.5 || u_faceExtra.y <= 0.0) return refN;
    vec3 face = faceTint(k);
    if (snow) face = mix(vec3(1.0), face, k >= 0.0 ? 0.40 : 0.70);
    vec3 c = base * mix(tint, face, u_faceExtra.y);
    return faceGuard(c / max(1.0, max(c.r, max(c.g, c.b))), refN);
}
vec3 kneeValue(vec3 lit, float y, float ceilY) {
    float kneed = ceilY + RECEIVER_HEADROOM * (1.0 - exp(-(y - ceilY) * 0.25 / RECEIVER_HEADROOM));
    vec3 chroma = lit - y;
    float lo = min(chroma.r, min(chroma.g, chroma.b));
    float hi = max(chroma.r, max(chroma.g, chroma.b));
    float fit = 1.0;
    if (lo < 0.0) fit = min(fit, kneed / -lo);
    if (hi > 0.0) fit = min(fit, (1.0 - kneed) / hi);
    return kneed + chroma * fit;
}
vec3 lumaKnee(vec3 lit, float floorLuma) {
    float y = dot(lit, GRADE_LUMA);
    float ceilY = max(RECEIVER_LUMA_CEILING, floorLuma);
    return y <= ceilY ? lit : kneeValue(lit, y, ceilY);
}
// V5 — encoded luma under-reads saturated yellow and amber (#ffc71a sits at
// luma 0.80 but okL 0.87), so a lit receiver is also held at okL
// \`RECEIVER_OKL_CEILING\` (0.836: under 0.84 after 8-bit rounding), or at its
// own graded value (\`floorColour\`) where daylight or an authored emitter
// already put it higher. Scaling linear light by k scales okL by cbrt(k), so
// the cap is exact and keeps hue. Only a pixel with a channel above 0.74 can
// reach it (grey 0.74 is okL 0.79).
const float RECEIVER_OKL_CEILING = ${k('RECEIVER_OKL_CEILING')};
const float BODY_POOL_LAND = ${k('BODY_POOL_LAND')};
const float PROP_POOL_LAND = ${k('PROP_POOL_LAND')};
const float ATTENTION_OKL_CEILING = ${k('ATTENTION_OKL_CEILING')};
vec3 decodeSrgb(vec3 c) {
    c = max(c, vec3(0.0));
    return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
}
vec3 encodeSrgb(vec3 l) {
    l = max(l, vec3(0.0));
    return mix(l * 12.92, 1.055 * pow(l, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), l));
}
float okLightness(vec3 lin) {
    vec3 lms = vec3(
        dot(lin, vec3(0.4122214708, 0.5363325363, 0.0514459929)),
        dot(lin, vec3(0.2119034982, 0.6806995451, 0.1073969566)),
        dot(lin, vec3(0.0883024619, 0.2817188376, 0.6299787005))
    );
    lms = pow(max(lms, vec3(0.0)), vec3(1.0 / 3.0));
    return dot(lms, vec3(0.2104542553, 0.7936177850, -0.0040720468));
}
vec3 okCeiling(vec3 lit, vec3 floorColour, float ceilL) {
    if (max(lit.r, max(lit.g, lit.b)) <= 0.74) return lit;
    vec3 lin = decodeSrgb(lit);
    float l = okLightness(lin);
    if (l <= ceilL) return lit;
    float floorL = max(ceilL, okLightness(decodeSrgb(floorColour)));
    if (l <= floorL) return lit;
    float k = floorL / l;
    return encodeSrgb(lin * (k * k * k));
}
vec3 receiverKnee(vec3 lit, float floorLuma) {
    return okCeiling(lumaKnee(lit, floorLuma), vec3(floorLuma), RECEIVER_OKL_CEILING);
}

// A villager's costume names the agent, so the night grade takes a body's value
// and most of its hue stays: the graded luma in the albedo's own colour, by
// BODY_NIGHT_HUE of the night mood.
vec3 bodyNightHue(vec3 graded, vec3 albedo, float night) {
    vec3 own = albedo * (dot(graded, GRADE_LUMA) / max(dot(albedo, GRADE_LUMA), 0.02));
    return mix(graded, clamp(own, vec3(0.0), vec3(1.0)), ${k('BODY_NIGHT_HUE')} * night);
}

// V5 — the single landing function for local light. \`ambient\` is the summed
// ambient pool light and \`ambientSteps\` its deepest course; \`attention\` the
// strongest action-needed light at the pixel (max, never summed) and its
// course; \`reflection\` the summed water and wet-ground reflection adds. The
// light multiplies the albedo's luminance with 55 % of its chroma (AD-5; all
// of it on a body).
// Once the pools carry the frame (poolGain rises as the ambient falls), a
// warm course trades part of the graded ambient's blue night cast for its own
// hue (blue + amber would grey the pool into peach), and lands on its C1 stop
// in proportion to the share of the pixel's value the pool supplies: grass,
// stone and timber under a lantern read as warm courses of their own value,
// never lime or khaki (maintainer, round 2: warmer pools). Ambient pools and
// reflections land together through one receiver knee against the graded
// (pre-loop) luma. The attention course is added after that knee, so it is
// always the brightest pool, and eases into its own ceiling one headroom
// above the receivers' (okL <= 0.852): the T1 plate fill (okL 0.862) stays
// brighter than every lit world pixel. \`land\` scales the hue landing (1 on
// the ground and walls; BODY_POOL_LAND and PROP_POOL_LAND pass less, so a
// figure in a warm pool reads as warm light on its own costume colour, which
// names the agent, instead of an amber silhouette, and a flower box or a
// brazier's stone keeps its own). \`inkGuard\` (1 on villager bodies, 0 on ground/walls)
// suppresses the 0.035 albedo-free ambient pool lift on dark sprite ink so
// visors, eyes and outlines keep contrast without dimming ground/wall pools.
// Returns the lit colour.
vec3 stepPool(vec3 graded, vec3 ambient, float ambientSteps, vec3 attention, float attentionSteps, vec3 albedo, vec3 reflection, float land, float inkGuard) {
    bool lit = ambientSteps > 0.5 && dot(ambient, GRADE_LUMA) > 0.01;
    bool marked = attentionSteps > 0.5 && dot(attention, GRADE_LUMA) > 0.01;
    if (!lit && !marked && reflection == vec3(0.0)) return graded;
    float gradedLuma = dot(graded, GRADE_LUMA);
    float albedoLuma = dot(albedo, GRADE_LUMA);
    vec3 base = mix(vec3(albedoLuma), albedo, mix(0.55, 1.0, inkGuard));
    float inkKeep = mix(1.0, smoothstep(0.05, 0.14, albedoLuma), inkGuard);
    float carry = clamp((u_poolGain - 0.15) / 1.05, 0.0, 1.0);
    float strength;
    float warm;
    float landWarm = 0.0;
    vec3 result = graded;
    vec3 add = reflection;
    if (lit) {
        vec3 tint = ambientPoolTint(ambient, ambientSteps, strength, warm);
        vec3 pool = tint * strength;
        float adapt = min(1.0, strength * 1.5) * warm * (0.85 * 0.6) * carry * land;
        result = mix(graded, gradedLuma * tint, adapt);
        add += base * pool * u_poolGain + pool * (0.035 * inkKeep) * u_poolGain;
        landWarm = warm;
    }
    result = lumaKnee(result + add, gradedLuma);
    if (landWarm > 0.0) {
        float y = dot(result, GRADE_LUMA);
        float share = clamp((y - gradedLuma) / max(y, 0.02) * 1.6, 0.0, 1.0);
        int index = ambientPoolIndex(ambientSteps);
        vec3 stop = mix(vec3(1.0), mix(LAND_RIM, LAND_CORE, float(index) / 5.0), AMBIENT_POOL_CHROMA[index]);
        float course = AMBIENT_POOL_SHARE[index];
        share = max(share, min(1.0, strength / LAND_FULL_STRENGTH));
        result = mix(result, onStop(stop, y), landWarm * share * course * land);
    }
    result = okCeiling(result, graded, RECEIVER_OKL_CEILING);
    if (marked) {
        vec3 tint = poolTint(attention, attentionSteps, strength, warm);
        vec3 pool = tint * strength;
        if (!lit) {
            float adapt = min(1.0, strength * 1.5) * warm * (0.85 * 0.6) * carry;
            result = mix(result, dot(result, GRADE_LUMA) * tint, adapt);
        }
        result += base * pool * u_poolGain + pool * 0.035 * u_poolGain;
        float y = dot(result, GRADE_LUMA);
        float ceilY = max(RECEIVER_LUMA_CEILING + RECEIVER_HEADROOM, gradedLuma);
        if (y > ceilY) result = kneeValue(result, y, ceilY);
        result = okCeiling(result, graded, ATTENTION_OKL_CEILING);
    }
    return result;
}

// The stepped edge darkening. \`topLeftPx\` is in top-left screen pixels. The
// two courses cross on a 4x4 Bayer order, so no contour rings the frame (CPU
// twin: CanvasGrade.paintVignetteCells).
vec3 applyGradeVignette(vec3 color, vec2 topLeftPx, vec2 resolution) {
    vec2 centre = vec2(resolution.x * 0.5, resolution.y * 0.46);
    float inner = min(resolution.x, resolution.y) * 0.18;
    float outer = max(resolution.x, resolution.y) * 0.72;
    vec2 cell = floor(topLeftPx / ${k('VIGNETTE_CELL')});
    vec2 pair = floor(cell * 0.5);
    float order = fract(dot(pair, vec2(0.5, pair.y * 0.75))) * 0.25 + fract(dot(cell, vec2(0.5, cell.y * 0.75)));
    float t = clamp((distance((cell + 0.5) * ${k('VIGNETTE_CELL')}, centre) - inner) / max(1.0, outer - inner) + (order - 0.5) * ${k('VIGNETTE_DITHER')}, 0.0, 1.0);
    float edge = u_edgeAlpha * (step(0.62, t) * 0.4 + step(0.84, t) * 0.6);
    return color * mix(vec3(1.0), u_gradeEdge, edge);
}
`;
}

export const GRADE_GLSL = gradeGlsl();

/** Upload one evaluated C2 grade to a program that includes GRADE_GLSL. */
export function uploadGradeUniforms(gl, uniforms, grade) {
    gl.uniform1f(uniforms.u_gradeExposure, grade.exposure);
    gl.uniform1f(uniforms.u_gradeSaturation, grade.saturation);
    gl.uniform3fv(uniforms.u_gradeGain, grade.gain);
    gl.uniform3fv(uniforms.u_gradeLift, grade.lift);
    gl.uniform3fv(uniforms.u_gradeGamma, grade.gamma);
    gl.uniform3fv(uniforms.u_gradePurkinje, grade.purkinje);
    gl.uniform3fv(uniforms.u_gradeShadow, grade.shadowTint);
    gl.uniform3fv(uniforms.u_gradeHighlight, grade.highlightTint);
    gl.uniform3fv(uniforms.u_gradeEdge, grade.vignetteEdge);
    gl.uniform1f(uniforms.u_edgeAlpha, grade.vignetteAlpha);
    gl.uniform1f(uniforms.u_poolGain, grade.poolGain ?? 1);
}
