import { sceneOptions } from '../GpuSceneOptions.js';
import { TILE_HEIGHT, TILE_WIDTH, MAP_SIZE } from '../../../../config/constants.js';
import { COAST_PALETTE, DEPTH_BOUNDS, COAST_FIELD_FLAGS, RIVER_THREAD_AXES } from '../../SeaContract.js';
import { DRY_SAND_NIGHT_SCALE } from '../../CoastMood.js';
import { GRASS_GUST_STOPS } from '../../GroundBake.js';
import { CUE_RUN_GLSL } from '../../GroundCueRecords.js';
import { APERTURE_SPILL } from '../../LightSourceRegistry.js';
import { glslMaterialWeatherFunctions, MATERIAL_CLASS_IDS } from '../../MaterialRegistry.js';
import { GROUND_CAST_WATER_SHARE } from '../../RakingLight.js';
import { FIRELIGHT_PILOT_LANDMARK, FIRELIGHT_DARK_SHARE } from '../Firelight.js';
import { DEEP_DASH_DENSITY } from '../GpuFrameState.js';
import { RECEIVER_BIAS } from '../GpuRecordLayout.js';
import {
    LIGHT_ROLE_CODES, GPU_RECORD_FLAGS, GRADE_GLSL, SEA_STATE, LIGHT_TILE_PX, LIGHT_TILE_SLOTS, LIGHT_TILE_STRIDE, MAX_LIGHT_RECORDS,
    LIGHT_RECORD_FLAGS, WATER_COLUMN_REACH, LIGHT_BREATH_SHIFT, LIGHT_BREATH_MASK, LIGHT_BREATH_SCALE,
} from '../GpuWorldPolicy.js';
import { GROUND_WET_UNIFORMS_GLSL, GROUND_WET_GLSL, GROUND_WET_MIRROR_GLSL } from '../GroundWetShader.js';
import { SUN_SHADE_GLSL } from '../SunShade.js';
import {
    GRASS_GUST_ORDER_CAP, GRASS_GUST_ORDER_BASE, GRASS_GUST_ORDER_GAIN, QUAY_STONE, SWASH_STEP_RATE,
    SWASH_PEEL_ROWS, SWASH_STEP_TILES, SUN_SPARK_SHARE, STILL_MIRROR_BREAK, SWELL_SHORE_SD, CANAL_ROW_SHADER,
    STILL_PAW_RIPPLE, STILL_PAW_ORDER, NEAR_SHORE_DASH_DENSITY, WATER_COLUMN_ROW_HOLD, WATER_COLUMN_ROW_NEAR,
    WATER_COLUMN_ROW_FAR, WATER_COLUMN_GLINT, WATER_COLUMN_TICK_RATE, APERTURE_WALL_AHEAD,
} from '../WorldLookConstants.js';
import { ATMOSPHERE_COURSES_GLSL } from './atmosphere.js';
import { glslRgbArray, WATER_MOOD_GLSL, SEA_SWELL_GLSL, SEA_WEATHER_GLSL, WATER_PALETTE_GLSL } from './water.js';

// V5 / 2.1 — the resident loop's attention light role code (light record
// row 1 w, fed by PostFxFeed from LIGHT_ROLE_CODES: point (omni), aperture
// (lobed facade emitter), fixture (free-standing lamp), attention (its
// owner only)).
const LIGHT_ROLE_ATTENTION = LIGHT_ROLE_CODES.attention;

export function quadVertexSource(capture = false) {
    return `#version 300 es
precision highp float;
precision highp sampler2D;
precision highp int;
${capture ? 'layout(location = 7) in uint a_captureWord; flat out uint v_captureWord;' : ''}
layout(location = 0) in vec4 a_rect;
layout(location = 1) in vec4 a_uvRect;
layout(location = 2) in vec4 a_surface;
layout(location = 3) in vec4 a_response;
layout(location = 4) in vec4 a_receiver;
layout(location = 5) in uvec2 a_identity;
layout(location = 6) in uvec2 a_extended;
uniform vec3 u_camera;
uniform vec2 u_resolution;
uniform sampler2D u_albedo;
// B.1b — the batch's texture-array page (unit 14) when u_albedoPaged; the
// record's layer rides loc3.x.
uniform highp sampler2DArray u_albedoPage;
uniform bool u_albedoPaged;
out vec2 v_uv;
out vec2 v_world;
out float v_alpha;
out float v_material;
out float v_elevation;
out float v_emissive;
flat out float v_gate;
flat out float v_ramp;
flat out vec2 v_originFrac;
flat out vec4 v_uvClamp;
flat out vec3 v_receiver;
flat out uvec3 v_identity;
flat out uint v_flags;
flat out float v_layer;
// 4.6 / B.1b — the fat path's record-local texel position (0 at the source
// rect's origin corner, whole texels at the corners) and the rect in whole
// albedo texels (origin in the texture or page layer, last local texel), so a
// paged and an unpaged record compute bit-identical tap weights.
out vec2 v_texel;
flat out ivec4 v_texelRect;
// 3.8 / 3.11 — a reflect record's mirror axis (world y of its rect base) and
// its rect height; zero for every other record.
flat out vec2 v_reflect;
${CUE_RUN_GLSL}
void main() {
    ${capture ? 'v_captureWord = a_captureWord;' : ''}
    // Strip corners (0,0) (1,0) (0,1) (1,1). Each coordinate is selected from
    // the staged rect, never interpolated, so every edge is the staged value.
    // B.3 — a ground-cue batch holding dot runs draws six vertices per dot
    // (GroundCueRecords.CUE_RUN_GLSL); the rect and uv rect become the dot's.
    uint flags = uint(a_response.w + 0.5) | (a_extended.x << 16u);
    int corner = gl_VertexID;
    vec4 rect = a_rect;
    vec4 uvRect = a_uvRect;
    if (u_cueRuns) cueRunVertex(gl_VertexID, flags, corner, rect, uvRect);
    bool right = (corner & 1) == 1;
    bool bottom = corner >= 2;
    vec2 world = vec2(right ? rect.x + rect.z : rect.x, bottom ? rect.y + rect.w : rect.y);
    // 3.8 / 3.11 — a \`reflect\` record is its source's water twin: the rect is
    // the source's own, mirrored here about its base (the waterline or the
    // feet), so the top row lands deepest and the uv runs unchanged.
    bool mirrored = (flags & ${GPU_RECORD_FLAGS.reflect}u) != 0u;
    float reflectBase = rect.y + rect.w;
    if (mirrored) world.y = 2.0 * reflectBase - world.y;
    v_reflect = mirrored ? vec2(reflectBase, rect.w) : vec2(0.0);
    // V9 \`screenSpace\` (Wave 10 S5) — the rect is already in backing pixels
    // (top-left origin): it passes straight through, never world->screen, so
    // camera pan and zoom cannot move it. Only the T1 mark pass draws such
    // records; their v_world is that backing position (no world shading).
    bool screenSpace = (flags & ${GPU_RECORD_FLAGS.screenSpace}u) != 0u;
    vec2 screen = screenSpace ? world : (world + u_camera.xy) * u_camera.z;
    vec2 clip = vec2(
        screen.x / max(1.0, u_resolution.x) * 2.0 - 1.0,
        1.0 - screen.y / max(1.0, u_resolution.y) * 2.0
    );
    // 0.6 — the painter depth key (0 = far plane, 65535 = nearest).
    gl_Position = vec4(clip, (1.0 - a_receiver.x / 65535.0) * 2.0 - 1.0, 1.0);
    v_uv = vec2(right ? uvRect.z : uvRect.x, bottom ? uvRect.w : uvRect.y);
    v_world = world;
    v_alpha = a_surface.x;
    v_material = a_surface.y;
    v_elevation = a_surface.z;
    v_emissive = a_surface.w;
    v_gate = a_response.y / 65535.0;
    v_ramp = a_response.z;
    // PT-1 / M4 — a sprite record quantizes world-grid shading from its own
    // origin, so a body resting between world texels (the backing-pixel grid)
    // still lights in whole k x k blocks. Ground-self records (footY -1:
    // terrain, casts, marks, cues) and screen-space records keep the world grid.
    bool worldGrid = screenSpace || a_receiver.y == ${RECEIVER_BIAS - 1}.0;
    v_originFrac = worldGrid ? vec2(0.0) : fract(rect.xy);
    // The record-rect clamp: sampling never leaves the record's own source
    // rect (atlas neighbours), inset half a texel but never past its centre.
    vec2 uvLow = min(uvRect.xy, uvRect.zw);
    vec2 uvHigh = max(uvRect.xy, uvRect.zw);
    vec2 albedoTexels = vec2(u_albedoPaged ? textureSize(u_albedoPage, 0).xy : textureSize(u_albedo, 0));
    vec2 inset = min(0.5 / albedoTexels, (uvHigh - uvLow) * 0.5);
    v_uvClamp = vec4(uvLow + inset, uvHigh - inset);
    vec4 texRect = floor(uvRect * albedoTexels.xyxy + 0.5);
    vec2 texOrigin = min(texRect.xy, texRect.zw);
    v_texel = vec2(right ? texRect.z : texRect.x, bottom ? texRect.w : texRect.y) - texOrigin;
    v_texelRect = ivec4(texOrigin, max(abs(texRect.zw - texRect.xy) - 1.0, vec2(0.0)));
    v_receiver = a_receiver.yzw - ${RECEIVER_BIAS}.0;
    v_identity = uvec3(a_identity, a_extended.y);
    v_flags = flags;
    v_layer = a_response.x;
}`;
}

export const QUAD_VERTEX = quadVertexSource();

const GRASS_GUST_GLSL = `
uniform float u_grassGust;
${glslRgbArray('GRASS_GUST_FROM', GRASS_GUST_STOPS.map(pair => pair[0]))}
${glslRgbArray('GRASS_GUST_TO', GRASS_GUST_STOPS.map(pair => pair[1]))}
vec3 applyGrassGust(vec3 color, vec2 world) {
    if (u_grassGust <= 0.0 || color.g <= color.b) return color;
    int k = -1;
    for (int i = 0; i < ${GRASS_GUST_STOPS.length}; i++) {
        if (sameColour(color, GRASS_GUST_FROM[i])) { k = i; break; }
    }
    if (k < 0) return color;
    vec2 texel = vec2(floor(world.x * 0.5), floor(world.y));
    float gust = seaGustIntAt(vec2(texel.x * 2.0, texel.y));
    if (gust <= 0.0) return color;
    ivec2 it = ivec2(floor(texel));
    ivec2 ru16 = ivec2(int(((uint(it.x + 192311) % 384u) * 65536u) / 384u), ((it.y + 173) & 255) * 256);
    int rInt = cloudTileBilinear16(ru16);
    int bInt = int(floor(waterBayer4(texel) * 16.0 + 0.5)) * 1044480;
    int orderInt = (rInt + bInt) / 2;
    int gustInt = int(floor(gust * 16711680.0 + 0.5));
    int threshInt = min(${Math.round(GRASS_GUST_ORDER_CAP * 16711680)}, ${Math.round(GRASS_GUST_ORDER_BASE * 16711680)} + (gustInt / 1000) * ${Math.round(GRASS_GUST_ORDER_GAIN * 1000)} + ((gustInt % 1000) * ${Math.round(GRASS_GUST_ORDER_GAIN * 1000)}) / 1000);
    if (orderInt >= threshInt) return color;
    return GRASS_GUST_TO[k];
}`;

// 4.6 (PT-2) — the fat-pixel coverage of one screen pixel on a texel grid
// (albedo texels, or world texels for the world-grid terms): the 2x2 tap
// block's low corner and its blend weights from the pixel's footprint `fw`
// (grid units per screen px). A pixel inside one texel gets that texel alone;
// a pixel a seam crosses gets the adjacent texels by the share it covers.
// Shared by SCENE_FRAGMENT (albedo, terrain chain, atmosphere courses) and
// COMPOSITE_FRAGMENT (the open sea).
export const FAT_TAPS_GLSL = `
// Coverage below 1/64 of a pixel snaps to the texel the pixel sits in, so a
// frame at integer k and offset is exactly the nearest frame.
const float FAT_SNAP = 1.0 / 64.0;
struct FatTaps { vec2 base; vec2 w; };
FatTaps fatTaps(vec2 pix, vec2 fw) {
    vec2 seam = floor(pix + 0.5);
    vec2 q = seam + clamp((pix - seam) / fw, -0.5, 0.5) - 0.5;
    vec2 base = floor(q);
    vec2 w = q - base;
    vec2 up = step(1.0 - FAT_SNAP, w);
    base += up;
    w *= (1.0 - up) * step(FAT_SNAP, w);
    return FatTaps(base, w);
}
bool fatSeam(FatTaps t) { return t.w.x > 0.0 || t.w.y > 0.0; }
// Tap i of the 2x2 block: offset (i & 1, i >> 1) and its coverage weight.
vec2 fatTapOffset(int i) { return vec2(float(i & 1), float(i >> 1)); }
float fatTapWeight(FatTaps t, int i) {
    vec2 o = fatTapOffset(i);
    return mix(1.0 - t.w.x, t.w.x, o.x) * mix(1.0 - t.w.y, t.w.y, o.y);
}
`;

// Match WGSL f32 sampling before palette, material and light thresholds.
export function sceneFragmentSource(kind = 'generic') {
    const withTerrain = kind !== 'sprite';
    const withSprites = kind !== 'terrain';
    const terrainBatch = kind === 'generic' ? 'u_terrainBatch' : kind === 'terrain';
    return `#version 300 es
precision highp float;
precision highp sampler2D;
precision highp int;
in vec2 v_uv;
in vec2 v_world;
in float v_alpha;
in float v_material;
in float v_elevation;
in float v_emissive;
flat in float v_gate;
flat in float v_ramp;
// V9 per-record values, flat: the record's origin fraction (sprite-origin
// shading grid), its source-rect clamp, receiver geometry (footY,
// frontCornerX, frontCornerY; integer world px, -1 = none/ground self),
// identity (ownerSlot, landmarkId) and flag bits.
flat in vec2 v_originFrac;
flat in vec4 v_uvClamp;
flat in vec3 v_receiver;
flat in uvec3 v_identity;
flat in uint v_flags;
flat in vec2 v_reflect;
in vec2 v_texel;
flat in ivec4 v_texelRect;
layout(location = 0) out vec4 outColor;
#ifdef CAPTURE_ATTRIBUTION
flat in uint v_captureWord;
uniform bool u_captureMark;
vec4 captureBytes(uint word) {
    return vec4(uvec4(word, word >> 8u, word >> 16u, word >> 24u) & 255u) / 255.0;
}
#else
layout(location = 1) out vec4 outEmission;
#endif
uniform sampler2D u_albedo;
// B.1b — a paged record's albedo is its layer (v_layer, loc3.x) of the
// batch's texture-array page on unit 14; every other record samples its own
// 2D texture on unit 0. The branch is uniform per batch. Every albedo read
// goes through these three helpers; a paged uv rect is a sub-rect of a
// layer, so a texel clamp is always the record rect (v_uvClamp), never the
// texture size.
uniform highp sampler2DArray u_albedoPage;
uniform bool u_albedoPaged;
flat in float v_layer;
vec4 albedoTexture(vec2 uv) {
    return u_albedoPaged ? textureLod(u_albedoPage, vec3(uv, v_layer), 0.0) : textureLod(u_albedo, uv, 0.0);
}
${withSprites ? `// Cache raw alpha. Only the outer contour tests use v_uvClamp.
float rimAlpha(vec2 uv, inout bool have, inout float alpha) {
    if (!have) {
        alpha = albedoTexture(uv).a;
        have = true;
    }
    return alpha;
}` : ''}
vec4 albedoTexel(ivec2 texel) {
    return u_albedoPaged ? texelFetch(u_albedoPage, ivec3(texel, int(v_layer)), 0) : texelFetch(u_albedo, texel, 0);
}
ivec2 albedoSize() {
    return u_albedoPaged ? textureSize(u_albedoPage, 0).xy : textureSize(u_albedo, 0);
}
// 4.6 (PT-2, M4) — fat-pixel flight frames. On a flight frame (u_fatPixels,
// per batch: k or the camera offset is fractional; a V9 fatOptOut record
// keeps nearest) every albedo texel covers its exact screen area: inside a
// texel the fragment takes that texel as authored, and a pixel a texel seam
// crosses blends the two (at a corner four) adjacent authored colours by
// coverage, premultiplied and divided by the blended alpha, so no texel is
// ever 2 px wide beside a 3 px one. The taps stay inside the record's own
// source rect (atlas and page neighbours never bleed). Positions and weights
// are measured in record-local texels (v_texel), the slot or atlas origin is
// added as an integer in the fetch, so a paged record is bit-identical to
// its unpaged twin. The footprints are
// fwidth taken at the top of main(), before any discard or record branch.
// Material and occluder sidecars stay nearest. Each wet-sand tap resolves
// its own material. Resting frames never enter this path.
uniform bool u_fatPixels;
${FAT_TAPS_GLSL}
bool fatOn = false;
vec2 fatTexelFw = vec2(1.0);
vec2 fatWorldFw = vec2(1.0);
// The last fat albedo sample: its record-local texel position, taps (straight
// colours, in fatTapOffset order) and weights, for the per-tap terrain chain.
vec2 fatAlbedoPix = vec2(0.0);
FatTaps fatAlbedoTaps;
vec4 fatTap[4];
vec4 fatPremultiplied(vec4 c) { return vec4(c.rgb * c.a, c.a); }
uniform bool u_hasMaterialMap;
uniform highp sampler2D u_materialMap;
${withSprites ? `uniform highp sampler2D u_paletteLut;` : ''}
// Canvas uploads can round a straight channel either way at a half-byte.
// Recover the stored premultiplied byte before filtering or lighting.
vec4 canvasStraight(vec4 c) {
    float a = floor(c.a * 255.0 + 0.5);
    vec3 straight = floor(c.rgb * a + 0.5) / max(a, 1.0);
    return vec4(straight, c.a);
}
vec4 trailAlbedo(vec4 c) {
    // Overlapping sun trails compound the difference (red 25 or 26 at alpha 120).
    if ((v_flags & ${GPU_RECORD_FLAGS.sunSelf}u) != 0u && v_receiver.x < -0.5) return canvasStraight(c);
    return c;
}
vec4 indexedAlbedo(ivec2 p) {
    vec4 color = trailAlbedo(albedoTexel(p));
${withSprites ? `    if (!u_hasMaterialMap || (v_flags & ${GPU_RECORD_FLAGS.recolorIndex}u) == 0u) return color;
    // Resolve on the authored byte grid before any filtering or lighting.
    ivec4 rgba = ivec4(color * 255.0 + 0.5);
    color = vec4(rgba) / 255.0;
    int code = (int(texelFetch(u_materialMap, p, 0).b * 255.0 + 0.5) >> 1) & 63;
    if (code == 0) return color;
    vec4 entry = texelFetch(u_paletteLut, ivec2(code, int(v_ramp)), 0);
    if (code < 32) return vec4(entry.rgb, color.a);
    vec4 target = texelFetch(u_paletteLut, ivec2(35, int(v_ramp)), 0);
    if (target.a > 0.5) {
        ivec3 delta = ivec3(target.rgb * 255.0 + 0.5) - ivec3(entry.rgb * 255.0 + 0.5);
        color.rgb = vec3(clamp(rgba.rgb + delta, 0, 255)) / 255.0;
    }` : ''}
    return color;
}
vec4 sampleAlbedo(vec2 uv) {
    if (!fatOn) {
${withSprites ? `        if ((v_flags & ${GPU_RECORD_FLAGS.recolorIndex}u) != 0u) return indexedAlbedo(ivec2(uv * vec2(albedoSize())));` : ''}
        return trailAlbedo(albedoTexture(uv));
    }
    // main() clamps uv to the record rect (edge texel centres) and moves it
    // only by whole texels (row ripples, the cast wobble), each clamped
    // again: the same steps in record-local texels.
    ivec2 hi = v_texelRect.zw;
    vec2 edge = vec2(hi) + 0.5;
    vec2 shift = floor((uv - clamp(v_uv, v_uvClamp.xy, v_uvClamp.zw)) * vec2(albedoSize()) + 0.5);
    fatAlbedoPix = clamp(clamp(v_texel, vec2(0.5), edge) + shift, vec2(0.5), edge);
    // A shift the clamp cut short rests on the edge texel's centre.
    fatAlbedoPix = mix(fatAlbedoPix, vec2(0.5), vec2(equal(uv, v_uvClamp.xy)));
    fatAlbedoPix = mix(fatAlbedoPix, edge, vec2(equal(uv, v_uvClamp.zw)));
    FatTaps t = fatTaps(fatAlbedoPix, fatTexelFw);
    fatAlbedoTaps = t;
    ivec2 lo = ivec2(0);
    ivec2 origin = v_texelRect.xy;
    ivec2 b = ivec2(t.base);
    fatTap[0] = indexedAlbedo(origin + clamp(b, lo, hi));
    if (!fatSeam(t)) return fatTap[0];
    fatTap[1] = indexedAlbedo(origin + clamp(b + ivec2(1, 0), lo, hi));
    fatTap[2] = indexedAlbedo(origin + clamp(b + ivec2(0, 1), lo, hi));
    fatTap[3] = indexedAlbedo(origin + clamp(b + ivec2(1, 1), lo, hi));
    vec4 m = mix(
        mix(fatPremultiplied(fatTap[0]), fatPremultiplied(fatTap[1]), t.w.x),
        mix(fatPremultiplied(fatTap[2]), fatPremultiplied(fatTap[3]), t.w.x),
        t.w.y);
    return m.a > 0.0 ? vec4(m.rgb / m.a, m.a) : vec4(0.0);
}

uniform sampler2D u_emissiveMap;
vec4 emissionTexel(vec2 uv) {
    return canvasStraight(textureLod(u_emissiveMap, uv, 0.0));
}
vec4 sampleEmission(vec2 uv, float albedoAlpha) {
    if (!fatOn || !fatSeam(fatAlbedoTaps) || v_gate == 0.0) return emissionTexel(uv);
    vec4 sum = vec4(0.0);
    for (int i = 0; i < 4; i++) {
        float coverage = fatTapWeight(fatAlbedoTaps, i) * fatTap[i].a;
        if (coverage == 0.0) continue;
        vec2 local = clamp(fatAlbedoTaps.base + fatTapOffset(i), vec2(0.0), vec2(v_texelRect.zw));
        vec2 tapUv = (vec2(v_texelRect.xy) + local + 0.5) / vec2(albedoSize());
        sum += coverage * fatPremultiplied(emissionTexel(tapUv));
    }
    // Return straight hue and contribution per covered texel. Output applies albedo alpha once.
    return sum.a > 0.0 ? vec4(sum.rgb / sum.a, sum.a / albedoAlpha) : vec4(0.0);
}
uniform sampler2D u_occluderMap;
uniform bool u_hasOccluderMap;
uniform vec2 u_surfaceOffset;
uniform highp ivec4 u_terrainMask[2];
// B.2 — V9 flag 32 (packedGeometry): the material map also carries the
// record's geometry (R material id, 255 = none; G height; B strength,
// 0 = none; A presence) in place of a separate occluder companion. Gated like
// the occluder upload it replaces (the occluder channel's frame toggle).
uniform bool u_packedGeometry;
uniform bool u_hasEmissiveMap;
uniform bool u_emitterRoles;
uniform vec2 u_resolution;
// The vertex stage's camera, read here to snap light pools to art pixels.
uniform vec3 u_camera;
uniform vec3 u_fogColor;
uniform vec4 u_weather;
// xy: iso sun direction, z: warmth, w: C2 sun-band share (0 at night and
// under overcast, so lit faces stop reading sunny).
uniform vec4 u_sun;
uniform float u_moonFill;
uniform float u_surfaceReliefStrength;
// C2 overcast flattening (cloudCover 0.7 -> 0.9): calms water shimmer.
uniform float u_overcast;
// Additive batches (the ground haze field) are graded without the lift so a
// full-viewport field never lifts the void.
uniform bool u_additive;
uniform float u_time;
uniform float u_motionScale;
// 2.2 — the footprint field (unit 6, FootprintField.js): u_footprintRect =
// (origin x, origin y, world px per texel), u_footprintSize its texels;
// u_marchSteps 0 turns the march off (MINIMAL, or no field yet).
uniform sampler2D u_footprint;
uniform vec3 u_footprintRect;
uniform ivec2 u_footprintSize;
uniform int u_marchSteps;
// 2.4 — the admitted lights (GpuWorldPolicy binGpuLights), u_lightCount of
// them, as columns of the RGBA32F light records on unit 9: row 0 = (foot x,
// foot y, ground radius, intensity) in world px, row 1 = (emitter height
// above the foot, face normal nx, ng (0, 0 = omni), role code 0 point /
// 1 aperture / 2 fixture / 3 attention), row 2 = rgb + the envelope share,
// row 3 = (owner slot, landmark id, LIGHT_RECORD_FLAGS, column reach). With
// u_lightTileGrid.z set, a fragment walks only its 64x64 backing-px tile's
// list in the R16UI index on unit 10 (texel (tx * 17, ty) = count, then the
// light indices); otherwise it walks all u_lightCount lights. Both walks
// visit the same lights in the same order wherever a light can reach.
uniform int u_lightCount;
uniform highp sampler2D u_lightData;
uniform highp usampler2D u_lightTiles;
uniform ivec3 u_lightTileGrid;
// 3.1 — the emissive-core share of the shared source-energy envelope. The
// spill/reflection share rides each light's own alpha channel (staged on the
// CPU) so action-needed overlays stay outside this budget, and the bloom share
// is applied once in the composite. One envelope, three consumers.
uniform float u_coreEnergy;
// 3.1 / 3.6 — the coast lattice fields, one texel per 2x2 world-px coast
// cell (CoastBake bakeWaterFields): unit 7 cycle offset (R8: 0-15 shoreward
// swell band, 16-31 river current band, 255 none), unit 8 coast field (RGBA8,
// \`coastFieldTexels\`: R = sd * 64 + 128 in tiles, > 0 water; G =
// COAST_FIELD_FLAGS bits 1 reflection, 2 swash-eligible, 4 painted water, 8
// wet sand, 16 sea, 64 covered by a dock or bridge, 128 lagoon (QW-4, BI-1);
// B / A = the 3.7 mirror
// stops of the cell's top / bottom texel row, see mirrorBaseStop). u_coastRect =
// (x0, y0, cols, rows) in world px / cells; z == 0 means absent.
uniform sampler2D u_cycleOffset;
uniform sampler2D u_coastField;
uniform vec4 u_coastRect;
// EN-7 — the 3.7 mirror stops' rect (the coast field's, bound at every
// ladder level so the rain breaks mirrors at MINIMAL too; z == 0 absent) and
// the frame's one rain break (CoastBake \`mirrorStormDrop\`: 0..1 in eighths,
// unscaled by the ladder; the accent cuts read the same value).
uniform vec4 u_mirrorRect;
uniform float u_mirrorBreak;
// x: the water clock's scale (u_motionScale; 0 under reduced motion and at
// MINIMAL = the static frame), y: precipitation for rain rings (0 = none),
// z: 3.10 caustics on, w: 3.6 swash on.
uniform vec4 u_waterFx;
uniform float u_starlight;
// BI-1 — still water (GpuFrameState.resolveSeaWeather): x 1 while its cat's
// paws run (EFFECT_BUDGET stillPaws, the motion clock, a gust field), y the
// near-shore dash share the knot wind lays on it (0 in fog, NEAR_SHORE_DASH_
// DENSITY from a partly cloudy breeze up).
uniform vec2 u_stillWater;
// BI-8 — the summer surf glow's strength over the graded crest (0 = off).
uniform float u_surfGlow;
// 3.2 — the sky body's path: (screenX backing px, strength, kind 0 off /
// 1 gold / 2 pale / 3 silver, grow = texels of half-width per backing row).
// The active kind's two raw seaPath stops: [0] hi, [1] lo.
uniform vec3 u_glintStops[2];
// True only for the terrain-cache batch: the swash and wet band touch the
// baked ground, never a sprite standing on it.
${kind === 'generic' ? 'uniform bool u_terrainBatch;' : `const bool u_terrainBatch = ${kind === 'terrain'};`}
// 3.2 — accumulated surface wetness from real precipitation history, and how
// many admitted sources may carry a wet reflection at this ladder level.
uniform float u_wetness;
// 3.5 — authored palette ramp for the Command pilot. 11 px wide (material
// class id) x 3 px tall (course: barely lit / mid / light). RGB is a tint
// multiplier encoded as texel * 2 (0.5 = x1.0), A an authored additive lift
// scaled by PALETTE_LUT_LIFT. Nearest-sampled; absent table = today response.

uniform bool u_hasPaletteLut;
// NL-2 / NL-1 (Firelight.resolveFirelight): x the firelight-on-people
// strength (look nl2), y 1 while the tuned ramp landing is on (look nl1 > 0).
uniform vec2 u_firelight;
// 3.2 — the first wetReflectionCount non-attention lights in admission
// order carry LIGHT_RECORD_FLAGS.wetReflection (light record row 3 z).
// 5.2 — puddles on the terrain record only (u_puddleGround): GroundBake's R8
// site mask (unit 11, one byte per 2x1-world-px texel over u_puddleRect =
// origin xy, cols, rows) holds water where mask >= 1 - u_puddles, the C-W2
// ground history's puddle level. u_puddleSky: the graded sky palette's
// [upper band, horizon] the water reflects.
uniform sampler2D u_puddleMask;
uniform vec4 u_puddleRect;
uniform float u_puddles;
uniform vec3 u_puddleSky[2];
uniform bool u_puddleGround;
${GROUND_WET_UNIFORMS_GLSL}

float materialNear(float value, float target) {
    return 1.0 - step(0.45, abs(value - target));
}

// 2.2 — world-locked footprint occlusion. The RG8 field on unit 6 holds, per
// 4x4-world-px ground texel, the tallest occluder standing there (R, world
// px) and its landmark id (G). The ground segment receiver foot -> light foot
// is marched in u_marchSteps steps (FULL 8, REDUCED 4, MINIMAL 0) while the
// ray rises from the receiver's height to the light's. A sample on the
// receiver's own landmark or the light's own landmark, or within 10 world px
// of a fixture's foot, never blocks: a facade never shadows its own window
// and a lamp post never shadows its lamp. Blocked when the field stands more
// than 2 world px above the ray. R4 — a light whose foot stands inside an
// occluder (a gathering's centre on a statue, a lamp in its post) is never
// shadowed by that housing: walking from the light, the samples still
// inside it are skipped. Without that, the sparse march blocks only the
// receivers near the foot (their samples crowd into the housing) and the
// pool becomes a ring round an unlit centre: status grammar, never a lamp.
float footprintBlocked(vec2 from, vec2 to, float fromH, float toH, uint ownLandmark, uint lightLandmark, bool fixture) {
    float steps = float(u_marchSteps);
    ivec2 lightCell = ivec2(floor((to - u_footprintRect.xy) / u_footprintRect.z));
    bool housed = u_marchSteps > 0 && lightCell.x >= 0 && lightCell.y >= 0
        && lightCell.x < u_footprintSize.x && lightCell.y < u_footprintSize.y
        && texelFetch(u_footprint, lightCell, 0).r * 255.0 > toH + 2.0;
    for (int k = 0; k < 8; k++) {
        if (k >= u_marchSteps) break;
        int s = u_marchSteps - k;
        float t = float(s) / (steps + 1.0);
        vec2 p = mix(from, to, t);
        if (fixture && distance(p, to) < 10.0) continue;
        ivec2 cell = ivec2(floor((p - u_footprintRect.xy) / u_footprintRect.z));
        bool occupied = false;
        if (cell.x >= 0 && cell.y >= 0 && cell.x < u_footprintSize.x && cell.y < u_footprintSize.y) {
            vec2 field = texelFetch(u_footprint, cell, 0).rg;
            uint landmark = uint(field.g * 255.0 + 0.5);
            occupied = !(landmark != 0u && (landmark == ownLandmark || landmark == lightLandmark))
                && field.r * 255.0 > mix(fromH, toH, t) + 2.0;
        }
        if (housed) {
            housed = occupied;
            continue;
        }
        if (occupied) return 1.0;
    }
    return 0.0;
}

${glslMaterialWeatherFunctions()}
${GRADE_GLSL}
${ATMOSPHERE_COURSES_GLSL}

float bayer2(vec2 a) {
    a = floor(a);
    return fract(dot(a, vec2(0.5, a.y * 0.75)));
}

// 4x4 ordered threshold in [0, 1) on whatever grid p is on.
float bayer4(vec2 p) {
    return bayer2(0.5 * p) * 0.25 + bayer2(p);
}

// GW-1 / GW-2 — the ground weather field (GroundWetShader.js).
${GROUND_WET_GLSL}
${GROUND_WET_MIRROR_GLSL}

vec3 applyMaterialWeather(vec3 color, float material, vec2 px) {
    float rain = u_weather.x;
    float wetness = materialWetness(material);
    float foliage = materialNear(material, 4.0);
    // 3.2 — darkening follows the accumulated surface wetness, not just live
    // precipitation, so a street stays wet as the rain stops and MINIMAL (with
    // weather amplitude shed) still shows the static wet course.
    float wet = max(rain, u_wetness) * wetness;
    // GW-1 — on the terrain the field steps wet texels one ramp stop down and
    // keeps (1 - gw1) of the uniform darkening below.
    vec4 groundWet = applyGroundWet(color, px);
    color = groundWet.rgb;
    wet *= groundWet.a;
    color *= mix(1.0, 0.80, wet);
    color = mix(color, color * vec3(0.82, 0.94, 1.08), wet * 0.24);
    color = mix(color, color * vec3(0.86, 0.94, 0.82), rain * foliage * 0.12);
    return color;
}

${withTerrain ? `float puddleAt(ivec2 cell) {
    if (cell.x < 0 || cell.y < 0 || cell.x >= int(u_puddleRect.z) || cell.y >= int(u_puddleRect.w)) return 0.0;
    float mask = puddleByte(cell);
    return mask > 0.0 && mask >= 1.0 - u_puddles ? 1.0 : 0.0;
}

// 5.2 — a puddle reflects the graded sky in stepped opaque courses on the
// ground's own 2x1 texel grid: a dark bank lip on the far (upper) rim, the
// sky body, and a sparse horizon glint along the near rim. The reflection
// is capped a little above the wet ground around it, so it is never the
// brightest thing on the street (lamp pools and marks stay above it).
vec3 applyPuddle(vec3 color, vec2 world) {
    vec2 local = world - u_puddleRect.xy;
    ivec2 cell = ivec2(floor(local.x * 0.5), floor(local.y));
    if (puddleAt(cell) < 0.5) return color;
    float groundLuma = dot(color, GRADE_LUMA);
    float cap = min(0.56, groundLuma * 1.30 + 0.06);
    vec3 body = u_puddleSky[0];
    float bodyLuma = dot(body, GRADE_LUMA);
    if (bodyLuma > cap) body *= cap / max(bodyLuma, 1e-4);
    // One course toward the street it lies in: the reflection is dim water,
    // not a hole cut to the sky.
    body = mix(body, color, 0.28);
    if (puddleAt(cell + ivec2(0, -1)) < 0.5) return color * 0.64;
    if (puddleAt(cell + ivec2(0, 1)) < 0.5) {
        float glint = fract(sin(dot(vec2(cell), vec2(12.9898, 78.233))) * 43758.5453);
        if (glint < 0.42) {
            vec3 edge = u_puddleSky[1];
            float edgeLuma = dot(edge, GRADE_LUMA);
            float edgeCap = min(0.62, cap + 0.06);
            if (edgeLuma > edgeCap) edge *= edgeCap / max(edgeLuma, 1e-4);
            return edge;
        }
    }
    // The shallow rim (the last 0.12 of the level above this texel's
    // threshold) lets more of the street through: the puddle reads as a
    // dish that dries from its edge.
    float depth = puddleByte(cell) - (1.0 - u_puddles);
    return depth < 0.12 ? mix(body, color, 0.5) : body;
}` : ''}

${WATER_MOOD_GLSL}

uniform vec4 u_glint;
${SEA_SWELL_GLSL}
${SEA_WEATHER_GLSL}

${WATER_PALETTE_GLSL}

bool sameColour(vec3 a, vec3 b) {
    return all(lessThan(abs(a - b), vec3(0.0019)));
}
${withTerrain ? GRASS_GUST_GLSL : ''}

// Index of the CoastBake depth stop an UNGRADED albedo is (0 shallowest ..
// 4 deepest), or -1: a texel cycles only by exact match, so reflections,
// dither blends, foam and flight-frame mixes are never recoloured.
int waterStopIndex(vec3 c) {
    for (int k = 0; k < ${COAST_PALETTE.stops.length}; k++) {
        if (sameColour(c, WATER_STOPS[k])) return k;
    }
    return -1;
}

// The stop a signed distance (tiles) bakes to, ignoring river/lagoon caps
// and the boundary dither (CoastBake DEPTH_BOUNDS). Index into WATER_STOPS.
int waterStopForSd(float sd) {
    return int(step(${DEPTH_BOUNDS[0].toFixed(2)}, sd) + step(${DEPTH_BOUNDS[1].toFixed(2)}, sd) + step(${DEPTH_BOUNDS[2].toFixed(2)}, sd) + step(${DEPTH_BOUNDS[3].toFixed(2)}, sd));
}

// 3.6 — the coast field at a world point; false outside the lattice or when
// the field is absent (MINIMAL, no coast). sd in tiles, flags as above.
bool coastFieldAt(vec2 world, out float sd, out uint flags) {
    sd = 0.0;
    flags = 0u;
    if (u_coastRect.z <= 0.0) return false;
    ivec2 cell = ivec2(floor((world - u_coastRect.xy) * 0.5));
    if (cell.x < 0 || cell.y < 0 || cell.x >= int(u_coastRect.z) || cell.y >= int(u_coastRect.w)) return false;
    vec2 field = texelFetch(u_coastField, cell, 0).rg;
    sd = (floor(field.r * 255.0 + 0.5) - 128.0) / 64.0;
    flags = uint(field.g * 255.0 + 0.5);
    return true;
}

// Phase 2 (2.1) — whether a reflect record's texel lies over the open sea
// (WGSL twin: wgsl/scene.js reflectOverOpenSea; Canvas: HarborHulls
// hullReflectionGate): at or below the horizon, with the coast field bound,
// either off the coast lattice or on a lattice cell with neither the painted
// water nor the wet-sand flag whose centre lies outside the map diamond on
// the outer shelf's own split (CoastBake classifyCoast: u or v < -0.5, or
// > MAP_SIZE - 0.44). The bake clears every outer-shelf cell as deep as the
// open sea to CLASS_NONE (TEXEL_OPEN: the open sea paints it), from the
// diamond's edge out through the Euclidean corner arcs, so the gate reads
// the outer region itself, not a shelf ring. Its only dry texels there (the
// far-edge spits and SW cliff faces) lie off every mooring and corridor
// footprint. The cell centre (an odd world px) keeps the test exact in f32
// and aligned with the bake's own per-cell flags, so no seam row opens.
${withSprites ? `bool reflectOverOpenSea(vec2 world, bool inField, uint flags) {
    if (u_coastRect.z <= 0.0 || world.y < OPEN_SEA_HORIZON_Y) return false;
    if (!inField) return true;
    if ((flags & ${COAST_FIELD_FLAGS.water | COAST_FIELD_FLAGS.wetSand}u) != 0u) return false;
    vec2 c = floor((world - u_coastRect.xy) * 0.5) * 2.0 + u_coastRect.xy + 1.0;
    float u = c.y / ${TILE_HEIGHT.toFixed(1)} + c.x / ${TILE_WIDTH.toFixed(1)};
    float v = c.y / ${TILE_HEIGHT.toFixed(1)} - c.x / ${TILE_WIDTH.toFixed(1)};
    return min(u, v) < -0.5 || max(u, v) > ${(MAP_SIZE - 0.44).toFixed(2)};
}` : ''}

float cycleOffsetAt(vec2 world) {
    if (u_coastRect.z <= 0.0) return 255.0;
    ivec2 cell = ivec2(floor((world - u_coastRect.xy) * 0.5));
    if (cell.x < 0 || cell.y < 0 || cell.x >= int(u_coastRect.z) || cell.y >= int(u_coastRect.w)) return 255.0;
    return floor(texelFetch(u_cycleOffset, cell, 0).r * 255.0 + 0.5);
}

${withTerrain ? `// 3.7 — the baked static reflections ripple by whole texel rows: on the
// terrain's reflection cells (3.6 G flag 1) each world row takes a one-texel
// shift left or right on two of eight 2 Hz steps, never toward a texel that
// is not itself a reflection cell (so land never slides onto the water). The
// caller runs it only on the water clock (a still frame under reduced motion
// and at MINIMAL).
vec2 reflectionRippleUv(vec2 uv, float uvStepX) {
    float sd;
    uint flags;
    if (!coastFieldAt(v_world, sd, flags) || (flags & 1u) == 0u) return uv;
    float row = floor(v_world.y);
    float phase = mod(floor(waterHash12(vec2(row, 7.0)) * 8.0) + floor(u_time * 0.002 * u_waterFx.x), 8.0);
    float dx = phase < 0.5 ? -1.0 : (abs(phase - 4.0) < 0.5 ? 1.0 : 0.0);
    if (dx == 0.0) return uv;
    float shiftedSd;
    uint shiftedFlags;
    if (!coastFieldAt(v_world + vec2(dx, 0.0), shiftedSd, shiftedFlags) || (shiftedFlags & 1u) == 0u) return uv;
    return vec2(clamp(uv.x + dx * uvStepX, v_uvClamp.x, v_uvClamp.z), uv.y);
}

// 3.6 — lapping swash on the baked shore (terrain batch, swash cells only):
// BI-3, a 12-step wave of SWASH_STEP_RATE steps (in 4, out 3, rest 5) that
// peels along the shore: each band of SWASH_PEEL_ROWS world rows meets it
// one step before the band above it, and the wave index travels with its
// front, so every fourth wave of a set reaches one lattice step further all
// along the beach. QW-4: lagoon banks (coast flag 128) lap at half reach
// and take no big wave. Seaward the foam sheet grows through four lattice
// steps (FOAM, a FOAM_CREST front, a Bayer FOAM wash edge) and falls back;
// up the beach the reach it left is wet sand two ramp steps darker, then
// one, then dry. Only exact shore colours change (stops, foam, the sand
// ramp, wet sand); roads, plazas, footprints and bridges are excluded by
// the bake's swash flag. BI-8: on the in-steps the sea's crest front sets
// surfGlowTexel while the summer surf glow is up (main() lays the glow).
bool surfGlowTexel = false;
// Rain slips down the vertical mortar joints before reaching the canal.
${glslRgbArray('QUAY_STONE', QUAY_STONE)}
vec3 quayRunoff(vec3 color, vec2 p) {
    float bay = floor((p.x + 423.0) / 52.0);
    float dx = p.x + 423.0 - bay * 52.0;
    float dy = p.y - 505.0 - bay * 26.0;
    if (dx > 1.0 || dy < -3.0 || dy > 8.0 || u_waterFx.y <= mod(bay * 3.0, 4.0) * 0.1875) { return color; }
    float age = mod(floor(u_time * 0.006 * u_waterFx.x) + bay * 5.0, 12.0);
    float lead = mod(dy - 6.0 - age * 3.0, 12.0);
    for (int k = 0; k < 5; k++) {
        if (sameColour(color, QUAY_STONE[k])) {
            return (dx == 0.0 && lead < 4.0 ? WATER_FOAM : WATER_STOPS[2]);
        }
    }
    return color;
}
vec3 applyCoastSwash(vec3 color, vec2 px) {
    if (u_waterFx.y > 0.0 && px.x >= -423.0 && px.x < -265.0 && px.y >= 502.0 && px.y < 592.0) {
        vec3 wetStone = quayRunoff(color, floor(px));
        if (!sameColour(wetStone, color)) { return wetStone; }
    }
    float sd;
    uint flags;
    if (!coastFieldAt(px, sd, flags) || (flags & 2u) == 0u) return color;
    float swashStep = floor(u_time * ${SWASH_STEP_RATE} * u_waterFx.x) + floor(px.y / ${SWASH_PEEL_ROWS.toFixed(1)});
    float cyc = mod(swashStep, 12.0);
    float reach = cyc < 4.0 ? cyc : (cyc < 7.0 ? 6.0 - cyc : 0.0);
    float extent = cyc < 4.0 ? cyc : 3.0;
    bool lagoon = (flags & ${COAST_FIELD_FLAGS.lagoon}u) != 0u;
    if (lagoon) {
        reach *= 0.5;
        extent *= 0.5;
    } else if (mod(floor(swashStep / 12.0), 4.0) < 0.5 && reach > 2.5) {
        reach += 1.0;
    }
    if (sd > 0.0) {
        // E2-05 — at the cliff's foot the front breaks over the mirror too.
        if ((flags & 32u) == 0u && waterStopIndex(color) < 0 && !sameColour(color, WATER_FOAM) && !sameColour(color, WATER_FOAM_CREST)) {
            return color;
        }
        float front = 0.05 + reach * ${SWASH_STEP_TILES.toFixed(3)};
        if (sd < front - ${SWASH_STEP_TILES.toFixed(3)}) return WATER_FOAM;
        if (sd < front) {
            surfGlowTexel = u_surfGlow > 0.0 && cyc < 3.5 && !lagoon;
            return WATER_FOAM_CREST;
        }
        if (sd < front + 0.06 && waterBayer4(floor(px)) < 0.5) return WATER_FOAM;
        return color;
    }
    float darker = cyc < 4.5 ? 2.0 : (cyc < 6.5 ? 1.0 : 0.0);
    if (darker < 0.5 || sd <= -0.02 - extent * ${SWASH_STEP_TILES.toFixed(3)}) return color;
    if (sameColour(color, WET_SAND_DARK)) return color;
    if (sameColour(color, WET_SAND)) return WET_SAND_DARK;
    // The ground bake's beach (the sand ramp under its drift, AO and far-row
    // haze) is never one exact colour: take any warm, light ground texel.
    // Grass, stone and timber fail the test and stay dry.
    bool beach = color.r > color.b + 0.12 && color.r >= color.g && dot(color, vec3(0.2126, 0.7152, 0.0722)) > 0.45;
    if (beach) return darker > 1.5 ? WET_SAND_DARK : WET_SAND;
    return color;
}` : ''}

// 3.9 — one rain ring pixel at world texel p: 12x6-texel cells (8x4 in a
// storm), active per life when hash < 0.55 x precipitation, a 5-stage life
// on 7 Hz steps (dot -> pair -> 2:1 ring -> wide ring -> none; storm cells
// skip the wide ring). The static frame is a fixed 20 % set of rings. The
// cell hashes are waterLatticeHash (integer, bit-exact across backends) with
// the life folded into the lattice row.
bool rainRingAt(vec2 p, float precipitation, float storm, float clock) {
    vec2 size = mix(vec2(12.0, 6.0), vec2(8.0, 4.0), storm);
    vec2 cell = floor(p / size);
    vec2 local = p - cell * size;
    float seed = waterLatticeHash(cell + vec2(41.0, 7.0));
    float stage = 2.0;
    float life = 0.0;
    if (clock > 0.0) {
        float s = floor(u_time * 0.007 * clock) + floor(seed * 5.0);
        life = floor(s / 5.0);
        stage = mod(s, 5.0);
        if (waterLatticeHash(cell + vec2(43.0, 11.0 + life * 4096.0)) >= 0.55 * precipitation) return false;
    } else if (seed >= min(0.20, 0.55 * precipitation)) {
        return false;
    }
    if (stage > 3.5 || (storm > 0.5 && stage > 2.5)) return false;
    vec2 room = storm > 0.5 ? vec2(2.0, 1.0) : vec2(4.0, 2.0);
    vec2 jitter = vec2(waterLatticeHash(cell + vec2(47.0, 13.0 + life * 4096.0)), waterLatticeHash(cell + vec2(29.0, 17.0 + life * 4096.0)));
    vec2 centre = room + floor(jitter * (size - room * 2.0));
    vec2 d = abs(local - centre);
    if (stage < 0.5) return d.x < 0.5 && d.y < 0.5;
    if (stage < 1.5) return d.y < 0.5 && abs(d.x - 1.0) < 0.5;
    if (stage < 2.5) return (abs(d.y - 1.0) < 0.5 && d.x < 1.5) || (d.y < 0.5 && abs(d.x - 2.0) < 0.5);
    return (abs(d.y - 2.0) < 0.5 && d.x < 2.5) || (abs(d.y - 1.0) < 0.5 && abs(d.x - 3.0) < 0.5)
        || (d.y < 0.5 && abs(d.x - 4.0) < 0.5);
}

// 3.10 — a calm caustic net over the clear-day shallows: two opposing iso
// phase fields (wavelengths 9 and 13) drifting one eighth per 4 Hz step,
// lit where either crosses its 0.92 band.
bool causticAt(vec2 p, float clock) {
    vec2 cell = floor(p / vec2(6.0, 3.0));
    float t8 = mod(floor(u_time * 0.004 * clock), 8.0);
    float h = waterLatticeHash(cell + vec2(t8 * 17.0, 3.0));
    vec2 local = floor(p) - cell * vec2(6.0, 3.0);
    float sx = 1.0 + floor(fract(h * 7.31) * 3.0);
    return h < ${SUN_SPARK_SHARE.toFixed(2)} && local.y == 1.0 && (local.x == sx || (fract(h * 13.7) < 0.35 && local.x == sx + 1.0));
}

// Today's static water frame (the reduced-motion and MINIMAL crest frame):
// sparse 3x1 dashes in 8x4 cells (6x3 in a storm) brightened on their
// phase-0 set, faded with depth. Kept verbatim so reduced motion is unchanged.
vec3 staticWaterDashes(vec3 color, vec2 px) {
    float depthLuma = dot(color, vec3(0.2126, 0.7152, 0.0722));
    color = applyWaterMood(color);
    float storm = step(0.5, u_weather.z);
    vec2 cellSize = mix(vec2(8.0, 4.0), vec2(6.0, 3.0), storm);
    vec2 cell = floor(px / cellSize);
    vec2 local = floor(px) - cell * cellSize;
    float seed = fract(sin(dot(cell, vec2(12.9898, 78.233))) * 43758.5453);
    float dashX = floor(seed * (cellSize.x - 2.0));
    float dashY = floor(fract(seed * 7.13) * cellSize.y);
    float present = step(fract(seed * 31.7), mix(0.30, 0.55, storm));
    float onDash = present * step(dashX, local.x) * step(local.x, dashX + 2.0) * (1.0 - step(0.5, abs(local.y - dashY)));
    float lit = 1.0 - step(0.5, mod(floor(seed * 4.0), 4.0));
    float contrast = mix(0.10, 0.16, storm);
    contrast = mix(contrast, min(contrast, 0.06), u_overcast * (1.0 - storm));
    contrast *= clamp((depthLuma - 0.27) / 0.15, mix(0.15, 0.35, storm), 1.0);
    return color * WATER_CAST * (1.0 + contrast * onDash * lit);
}

// 3.7 — the water stop the bake painted this texel's mirror over (0
// shallowest .. 4 deepest), or -1: not a mirror, or one in a cell a dock,
// deck or bridge covers (CoastBake \`mirrorStops\`: one nibble a texel, stop +
// 1, B the cell's top row, A its bottom row, low nibble the left texel).
int mirrorBaseStop(vec2 world) {
    if (u_mirrorRect.z <= 0.0) return -1;
    ivec2 texel = ivec2(floor(world - u_mirrorRect.xy));
    ivec2 cell = texel >> 1;
    if (cell.x < 0 || cell.y < 0 || cell.x >= int(u_mirrorRect.z) || cell.y >= int(u_mirrorRect.w)) return -1;
    vec2 rows = texelFetch(u_coastField, cell, 0).ba;
    int packed = int(((texel.y & 1) == 0 ? rows.x : rows.y) * 255.0 + 0.5);
    return (((texel.x & 1) == 0 ? packed : packed >> 4) & 15) - 1;
}

// BI-1 — the gust over a still-water texel where the C-W3 cat's paw passes
// (seaPawAt, the open sea's own rule), else 0; only while u_stillWater.x.
float stillPawAt(vec2 p) {
    if (u_stillWater.x <= 0.0) return 0.0;
    float gust = seaGustAt(p);
    return seaPawAt(p, gust, waterBayer4(p)) ? gust : 0.0;
}
vec3 mirrorStormColour(vec3 color, vec2 px, out bool gone) {
    gone = false;
    if (!${terrainBatch}) return color;
    // 3.7 — heavy rain breaks the still mirrors: \`u_mirrorBreak\` of the
    // baked mirror texels, on the Bayer order, give way to the exact water
    // stop the bake painted them over (the Canvas mood layer reads the same
    // stops). \`gone\` says the texel is water again, so it takes the water
    // state (the open sea's body, crests, mood) exactly as the stops beside it.
    float drop = u_mirrorBreak;
    // BI-1 — a cat's paw crossing still water breaks its baked mirrors on a
    // Bayer share that grows with the gust; they heal as it moves on. The
    // reflection and lagoon flags gate it before any gust fetch.
    float sd;
    uint flags;
    if (u_stillWater.x > 0.0 && coastFieldAt(px, sd, flags) && (flags & 1u) != 0u && (flags & ${COAST_FIELD_FLAGS.lagoon}u) != 0u) {
        float paw = stillPawAt(floor(px));
        if (paw > 0.0) drop = max(drop, min(${STILL_MIRROR_BREAK.cap.toFixed(2)}, ${STILL_MIRROR_BREAK.base.toFixed(2)} + ${STILL_MIRROR_BREAK.gain.toFixed(2)} * paw));
    }
    if (drop <= 0.0 || waterBayer4(floor(px)) >= drop) return color;
    int stop = mirrorBaseStop(px);
    if (stop < 0) return color;
    gone = true;
    return WATER_STOPS[stop];
}

// 3.1 / 3.2 / 3.9 / 3.10 — the resident water state on ungraded albedo.
// Palette-true cycling (V4): a lit texel takes the next shallower depth
// stop, FOAM_CREST on the two shallowest, FOAM for a storm whitecap; a rain
// ring one stop lighter; the shallows show seabed specks and, on clear days,
// a caustic half step; the sun/moon path takes a seaPath stop and leaves
// through \`seaPath\` (it skips the water mood and the saturation cap).
// 3.3 / 3.4 — open water (a texel as deep as the open sea on its row) takes
// the open sea's sunlit course and cat's paws (SEA_WEATHER_GLSL) exactly as
// the composite does, so they cross the map edge unbroken; a sunlit texel's
// colours then step from the stop one lighter. RG-5 — while a squall or
// shower is out, open water on the terrain also sets \`seaOpenWater\`, path
// dashes included, so main() lays the squall's courses on it as the
// composite does on the open sea (applySeaCourses).
bool seaOpenWater = false;
// SEA-2 / SEA-3 — the sky's share main() lays on this open-water texel
// after the grade (seaSkyHue with the cool water sky; 0 = none).
float seaSkyTake = 0.0;
// 3.7 / SEA-1 — proportional luma lift on baked mirror texels over sunlit open
// water, using mirrorBaseStop so reflections lift with the water beside them.
vec3 liftMirrorColour(vec3 color, vec2 px) {
    if (!${terrainBatch} || u_seaLift <= 0.0) return color;
    int mStop = mirrorBaseStop(px);
    if (mStop < 2) return color;
    vec2 p = floor(px);
    float order = waterBayer4(p);
    bool isOpen = float(mStop) >= openSeaStop(openSeaDepth(p), order);
    float mSd;
    uint mFlags;
    bool isShelf = !isOpen && coastFieldAt(px, mSd, mFlags) && (mFlags & ${COAST_FIELD_FLAGS.sea}u) != 0u && mSd > ${SWELL_SHORE_SD.toFixed(2)};
    float lift = isOpen ? u_seaLift : (isShelf && u_seaLift > 1.0 ? u_seaLift - 1.0 : 0.0);
    if (lift <= 0.0) return color;
    float m = u_cloud.z > 0.0 ? cloudSeamField(p, cloudNoiseAt(p), order, u_seaSunlit) : 1.0;
    float lifted = seaLiftedStop(float(mStop), lift, m, order);
    if (lifted >= float(mStop) - 0.5) return color;
    float baseL = max(0.05, dot(WATER_STOPS[mStop], GRADE_LUMA));
    float liftL = dot(seaStopRgb(lifted), GRADE_LUMA);
    return clamp(color * (liftL / baseL), 0.0, 1.0);
}
bool causticSurface(vec2 p, int stop);
float canalRow(float x) {
    ${CANAL_ROW_SHADER}
}
// Two opposing curls just downstream of the arch feet. Sweep broken arcs
// around 2:1 ellipses, leaving the centres and the main thread open.
float archWake(vec2 p, float tick) {
    bool south = p.x < -142.0;
    vec2 hub = (south ? vec2(-166.0, 717.0) : vec2(-119.0, 695.0));
    float dx = p.x - hub.x;
    float dy = p.y - hub.y;
    float r = sqrt(dx * dx + 4.0 * dy * dy);
    bool inner = r < 12.0;
    float rim = (inner ? 9.0 : 16.0);
    if (abs(r - rim) > 1.0) { return 0.0; }
    float u = dx / r;
    float turn = (dy < 0.0 ? 1.0 + u : 3.0 - u);
    float phase = mod(turn * 4.0 + (south ? -tick : tick) + (inner ? 6.0 : 0.0), 16.0);
    if (phase < 2.0) { return 3.0; }
    if (phase < 6.0 || (phase >= 8.0 && phase < 10.0)) { return 2.0; }
    return 0.0;
}
// Four scuppers over the canal. The plunge travels a little downstream
// before it opens into a half ring. Only liquid precipitation reaches here.
float quayRipple(vec2 p, float tick, float rain) {
    float bay = floor((p.x + 449.0) / 52.0);
    float dx = p.x + 423.0 - bay * 52.0;
    float dy = p.y - 521.0 - bay * 26.0;
    float age = mod(tick + bay * 5.0, 12.0);
    if (dy < -2.0 || dy > 14.0 || rain <= mod(bay * 3.0, 4.0) * 0.1875) { return 0.0; }
    if (abs(dx) <= 2.0 && dy <= 1.0 && age < 6.0) { return 3.0; }
    vec2 d = vec2(dx - floor(age * 0.5), dy * 2.0 - floor(age * 0.5));
    if (abs(length(d) - 3.0 - age * 1.5) > 1.0 || (dy > 1.0 && dx > 0.0 && dx < 4.0)) { return 0.0; }
    return (age < 4.0 ? 3.0 : 2.0);
}
float canalStroke(vec2 p, float tick, float rain) {
    if (rain > 0.0 && p.x >= -449.0 && p.x < -241.0) {
        float ripple = quayRipple(p, tick, rain);
        if (ripple > 0.0) { return ripple; }
    }
    if (p.x >= -184.0 && p.x <= -101.0 && p.y >= 686.0 && p.y <= 726.0) {
        float curl = archWake(p, tick);
        if (curl > 0.0) { return curl; }
    }
    // Follow the last spill (-656,361) down and left, then turn east.
    // Both coordinates meet the straight reach exactly on row 401.
    float t = p.y - canalRow(p.x);
    float s = p.x;
    if (p.y < 401.0) {
        float fall = p.y - 361.0;
        t = -656.0 + floor(fall * (fall / 32.0 - 1.5)) - p.x;
        s = p.y - 1067.0 - t;
    }
    float lane = floor((t + 4.0) / 8.0);
    float side = abs(lane);
    if (side > 4.0 || side > 1.0 + (p.y - 361.0) / 24.0) { return 0.0; }
    float bend = floor(abs(mod(s + lane * 23.0, 96.0) - 48.0) / 12.0) - 2.0;
    float row = t - 8.0 * lane - bend;
    if (row != 0.0 && row != 1.0) { return 0.0; }
    // The core overtakes the flanks. A dark underside, long jade facet,
    // skip and silver tip travel together, thinning into the channel.
    float run = s - tick * (side <= 1.0 ? 2.0 : 1.0) + lane * 17.0;
    float h = waterLatticeHash(vec2(floor(run / 36.0), lane));
    float density = (0.94 - side * 0.18) * clamp((368.0 - p.x) / 176.0, 0.0, 1.0);
    if (h >= density) { return 0.0; }
    float at = mod(run, 36.0) - floor(fract(h * 8.0) * 9.0);
    float span = 10.0 + floor(fract(h * 32.0) * 12.0);
    if (at < 0.0 || at >= span) { return 0.0; }
    if (row == 1.0) { return (at >= 3.0 && at < span - 4.0 ? 1.0 : 0.0); }
    if (at >= span - 3.0) { return (side <= 1.0 ? 3.0 : 2.0); }
    return (at < span - 5.0 ? 2.0 : 0.0);
}
vec3 applyWaterState(vec3 color, vec2 px, out bool seaPath) {
    seaPath = false;
    seaSkyTake = 0.0;
    // Only blue/teal albedo enters the water-stop path. Warm mirrors still take the water mood.
    float contactSd;
    uint contactFlags;
    if (coastFieldAt(px, contactSd, contactFlags) && (contactFlags & 64u) == 0u) {
        float offset = cycleOffsetAt(px);
        vec2 p = floor(px);

        if ((contactFlags & 32u) != 0u) {
            float lane = mod(p.x, 2.0) + 2.0 * mod(p.y, 2.0);
            float phase = mod(floor(u_time * u_waterFx.x / 300.0), 3.0);
            float digit = mod(floor((offset - 32.0) / pow(3.0, lane) + 0.00001), 3.0);
            bool eddy = offset == 113.0 && mod(floor((contactSd * 64.0 + 128.0) / exp2(lane + 4.0 * mod(floor(u_time * 0.003 * u_waterFx.x), 2.0))), 2.0) == 1.0;
            if (eddy || (offset < 113.0 && ((digit == 1.0 && (phase != 1.0 || mod(p.x, 4.0) != 0.0))
                || (digit == 2.0 && phase == 2.0 && mod(p.x, 6.0) < 2.0)))) { return applyWaterMood(WATER_FOAM * foamNightScale()) * WATER_CAST; }
        } else if (${terrainBatch} && (contactFlags & ${COAST_FIELD_FLAGS.water | COAST_FIELD_FLAGS.reflection | COAST_FIELD_FLAGS.lagoon}u) == 4u
            && p.x >= -712.0 && p.x < 368.0 && p.y >= 361.0 && p.y < 928.0
            && ((offset >= 16.0 && offset < ${(16 + RIVER_THREAD_AXES.length).toFixed(1)})
                || (p.y < 401.0 && p.x < -612.0) || (p.x >= 80.0 && p.y >= 775.0))) {
            float stroke = canalStroke(p, floor(u_time * 0.006 * u_waterFx.x), u_waterFx.y);
            if (stroke > 0.0 && waterStopIndex(color) >= 0) {
                if (stroke == 1.0) { return applyWaterMood(mix(color, WATER_STOPS[5], 0.22)) * WATER_CAST; }
                float light = (stroke == 3.0 ? 0.72 : 0.32);
                return applyWaterMood(mix(color, WATER_FOAM * foamNightScale(), light)) * WATER_CAST;
            }
        }
    }
    if (color.b < color.r + 0.02 || color.g < color.r) {
        // 3.7 — a baked reflection of warm timber or sandstone is still water:
        // it takes the night and storm mood like the stops around it.
        float sd;
        uint flags;
        if (${terrainBatch} && coastFieldAt(px, sd, flags) && (flags & 1u) != 0u) {
            return applyWaterMood(liftMirrorColour(color, px)) * WATER_CAST;
        }
        return color;
    }
    int stop = waterStopIndex(color);
    float clock = u_waterFx.x;
    vec2 p = floor(px);
    if (stop < 0) {
        vec3 lifted = liftMirrorColour(color, px);
        if (sameColour(color, WATER_FOAM) || sameColour(color, WATER_FOAM_CREST)) {
            lifted *= foamNightScale();
        }
        return clock <= 0.0 ? staticWaterDashes(lifted, px) : applyWaterMood(lifted) * WATER_CAST;
    }
    // SEA-1 — with the look on, open water is flagged under any sky, so
    // applySeaCourses gives it the open sea's cloud rule (the map edge).

    seaOpenWater = ${terrainBatch} && (u_squall.w > 0.0 || u_cloud.w > 0.0) && stop >= 2
        && float(stop) >= openSeaStop(openSeaDepth(p), waterBayer4(p));
    float storm = step(0.5, u_weather.z);
    float deepTick = floor(u_time * 0.006 * clock);
    // 3.2 — the path, on top of everything below it. Its screen terms read
    // the texel's centre pixel (as the composite does), so every dash is
    // whole texels of one tone at any zoom.
    float glint = glintDash(p, nativePixel((p + 0.5 + u_camera.xy) * u_camera.z), u_glint, u_camera.z * u_fxDivisor, deepTick);
    if (glint > 0.5) {
        seaPath = true;
        return u_glintStops[glint > 1.5 ? 0 : 1];
    }
    int base = stop;
    // 3.3 (a) / 3.4 — open water (as deep as the open sea on its row) takes
    // the open sea's body field (its sun-key course and each set's lit slope
    // and trough, seaBodyStop), its sunlit course, its swell caps and cat's
    // paws; the sea's shelf (the coast field's sea flag, past SWELL_SHORE_SD
    // off the beach, never a lagoon, pond or river) takes the swell caps, so
    // they wrap the island's halo and cross the map edge unbroken.
    float cap = 0.0;
    float near = 0.0;
    bool openWater = false;
    if (stop >= 2) {
        float order = waterBayer4(p);
        bool open = float(stop) >= openSeaStop(openSeaDepth(p), order);
        openWater = open;
        float sd;
        uint flags;
        bool shelf = !open && coastFieldAt(p, sd, flags) && (flags & ${COAST_FIELD_FLAGS.sea}u) != 0u && sd > ${SWELL_SHORE_SD.toFixed(2)};
        if (open || shelf) {
            float excess = islandExcess(p + 0.5);
            float s = swellPhase(p);
            near = seaNear(excess);
            if (open) base = int(seaBodyStop(p, s, float(stop), excess, order));
            // SEA-2 — a set's lit slope (lighter than the row's own stop).
            bool litSlope = base < stop;
            if (open && u_seaSunlit > 0.0 && cloudSeamField(p, cloudNoiseAt(p), order, u_seaSunlit) < u_seaSunlit) base = max(base - 1, 0);
            // SEA-1 — the open sea's lift (shadeOpenSea), so it crosses the map edge unbroken.
            // Above a 1-stop lift, the sea shelf lifts by (u_seaLift - 1) so stop 4 never
            // forms a dark moat between turquoise shallows and sunlit open sea.
            if (open && u_seaLift > 0.0) {
                float m = u_cloud.z > 0.0 ? cloudSeamField(p, cloudNoiseAt(p), order, u_seaSunlit) : 1.0;
                base = int(seaLiftedStop(float(base), u_seaLift, m, order));
            } else if (shelf && u_seaLift > 1.0) {
                float m = u_cloud.z > 0.0 ? cloudSeamField(p, cloudNoiseAt(p), order, u_seaSunlit) : 1.0;
                base = int(seaLiftedStop(float(base), u_seaLift - 1.0, m, order));
            }
            // SEA-3 — the open sea's sea state (shadeOpenSea): calm, no caps;
            // fresh, more cap clusters.
            float paw = open ? seaPawCaps(p, order) : 0.0;
            if (open && seaFresh()) paw += ${SEA_STATE.freshCaps.toFixed(2)};
            cap = open && seaCalm() ? 0.0 : swellCap(p, s, near, paw);
            // SEA-2 / SEA-3 — the cool sky on lit slopes, static caps and calm
            // lanes; inside the sun's road in-map water keeps its own colour
            // (the warm horizon is the open sea's).
            if (open) {
                float take = litSlope || cap > 0.0 ? u_seaState.x : 0.0;
                if (seaCalm() && seaCalmLane(p)) take = max(take, ${SEA_STATE.laneWeight.toFixed(2)});
                if (take > 0.0 && !inSunRoad(p, nativePixel((p + 0.5 + u_camera.xy) * u_camera.z), u_glint, u_camera.z * u_fxDivisor)) seaSkyTake = take;
            }
            if (starlightAt(p, cap, u_starlight, deepTick)) {
                return applyWaterMood(WATER_FOAM_CREST) * WATER_CAST;
            }
        }
    }
    if (base != stop) color = seaStopRgb(float(base));
    int lighter = max(base - 1, 0);
    vec3 shallower = base <= 1 ? WATER_FOAM_CREST * foamNightScale() : WATER_STOPS[lighter];
    if (u_waterFx.y > 0.0 && rainRingAt(p, u_waterFx.y, storm, clock)) {
        return applyWaterMood(base == 0 ? WATER_FOAM * foamNightScale() : WATER_STOPS[lighter]) * WATER_CAST;
    }
    bool shallows = stop <= 1;
    if (shallows && waterHash12(floor(p / vec2(2.0, 1.0)) + vec2(3.0, 71.0)) < 0.04) {
        return applyWaterMood(SEABED_SPECKS[stop]) * WATER_CAST;
    }
    if (cap > 0.5 && clock <= 0.0) return applyWaterMood(WATER_STOPS[max(base - int(cap), 0)]) * WATER_CAST;
    if (clock <= 0.0) {
        if (u_waterFx.z > 0.0 && causticSurface(p, stop) && causticAt(p, 0.0)) return applyWaterMood(CAUSTICS[stop]) * WATER_CAST;
        return staticWaterDashes(color, px);
    }
    // 3.1 — crests on 3x1 dash cells, the whole dash read at its origin.
    vec2 cell = floor(p / vec2(3.0, 1.0));
    vec2 origin = cell * vec2(3.0, 1.0);
    float offset = cycleOffsetAt(origin);
    // BI-1 — still water (lagoon water, never a river's current band; read
    // at the dash origin like the course) answers the wind: the knot wind's
    // share sets its dashes (glassy in fog), and inside a gust's cat's paw a
    // static order steps one stop deeper while a static few texels a stop
    // lighter are the ripples; world-locked, so a texel changes only as the
    // paw's front crosses it.
    float originSd;
    uint originFlags;
    bool still = (offset < 15.5 || offset > 31.5) && coastFieldAt(origin, originSd, originFlags)
        && (originFlags & ${COAST_FIELD_FLAGS.water}u) != 0u && (originFlags & ${COAST_FIELD_FLAGS.lagoon}u) != 0u;
    if (still) {
        float paw = stillPawAt(p);
        if (paw > 0.0) {
            float ruffle = textureLod(u_cloudTile, fract((p + vec2(211.0, 91.0)) / vec2(144.0, 48.0)), 0.0).r;
            float order = 0.55 * ruffle + 0.45 * waterBayer4(p);
            if (waterHash12(p + vec2(131.0, 57.0)) < ${STILL_PAW_RIPPLE.toFixed(2)} && order > 0.5) {
                return applyWaterMood(base == 0 ? WATER_FOAM_CREST * foamNightScale() : WATER_STOPS[lighter]) * WATER_CAST;
            }
            if (order < min(${STILL_PAW_ORDER.cap.toFixed(2)}, ${STILL_PAW_ORDER.base.toFixed(2)} + ${STILL_PAW_ORDER.gain.toFixed(2)} * paw)) {
                return applyWaterMood(WATER_STOPS[min(base + 1, 4)]) * WATER_CAST;
            }
        }
    }
    float calm = still ? u_stillWater.y : 1.0;
    float course = 0.0;
    if (offset < 15.5) {
        // Near shore and river current: lit on course entries 14 (the lead,
        // FOAM_CREST on the shallowest stops) and 15, stepping every 250 ms.
        if (waterHash12(cell) < mix(${NEAR_SHORE_DASH_DENSITY.toFixed(2)} * calm, 0.7, storm)) {
            float entry = mod(mod(offset, 16.0) + floor(u_time * 0.004 * clock), 16.0);
            course = entry > 14.5 ? 1.0 : (entry > 13.5 ? 2.0 : 0.0);
            if (course > 0.0 && storm > 0.5 && waterHash12(cell + vec2(17.0, 31.0)) < 0.25) course = 3.0;
        }
    } else if (stop >= 2 && !(openWater && seaCalm())) {
        if (offset < 200.0) { return applyWaterMood(color) * WATER_CAST; }
        float lit = deepSwellLit(p, deepTick, storm, (stop >= 3 ? ${DEEP_DASH_DENSITY.toFixed(2)} : ${NEAR_SHORE_DASH_DENSITY.toFixed(2)}) * calm);
        course = lit > 1.5 ? 3.0 : lit;
    }
    // SEA-3 — a fresh sea's whitecap streaks on open water (shadeOpenSea).
    float streak = openWater ? seaStreakAt(p) : 0.0;
    if (course > 2.5 || streak > 1.5) {
        seaSkyTake = 0.0;
        return applyWaterMood(WATER_FOAM * foamNightScale()) * WATER_CAST;
    }
    if (course > 1.5) return applyWaterMood(shallower) * WATER_CAST;
    // A swell cap, or a deep crest one stop lighter (two where the swell
    // shoals near the island), whichever is lighter.
    int rise = max(max(int(cap), int(streak)), course > 0.5 ? (offset > 31.5 && near > 0.8 ? 2 : 1) : 0);
    if (rise > 0) return applyWaterMood(WATER_STOPS[max(base - rise, 0)]) * WATER_CAST;
    if (u_waterFx.z > 0.0 && causticSurface(p, stop) && causticAt(p, clock)) return applyWaterMood(CAUSTICS[stop]) * WATER_CAST;
    return applyWaterMood(color) * WATER_CAST;
}

${withTerrain ? `// The terrain record's local texels are world pixels from the bake origin.
// A wet cell may still contain a painted foam texel at the dithered edge.
bool wetSandColour(vec3 color) { return sameColour(color, WET_SAND) || sameColour(color, WET_SAND_DARK); }
// NE v0.67.1 F — dry beach sand on terrainBatch: warm sand-hued texels
// (r >= g and r > b + 0.08, rejecting grass, foliage, cool stone and snow)
// in the shore band (material 4 on authored terrain or coastField sd in
// [-0.75, 0] for procedural terrain and outer spits). Wet sand stays exempt.
bool isDrySand(vec3 color, float material, vec2 world) {
    if (wetSandColour(color)) return false;
    if (materialNear(material, 1.0) > 0.5 || materialNear(material, 2.0) > 0.5 || materialNear(material, 7.0) > 0.5) return false;
    if (color.r < color.g || color.r <= color.b + 0.08) return false;
    float sd;
    uint flags;
    bool hasCoast = coastFieldAt(world, sd, flags);
    if (hasCoast && (sd > 0.0 || sd < -0.75)) return false;
    if (materialNear(material, 4.0) > 0.5) return true;
    return hasCoast && color.r > color.b + 0.12 && dot(color, GRADE_LUMA) > 0.45;
}
float wetSandMaterial(vec4 block, ivec2 texel) {
    int quadrant = ((texel.x >> 1) & 1) + (texel.y & 2);
    if ((int(block.g * 255.0 + 0.5) & (1 << quadrant)) != 0) return floor(block.b * 255.0 + 0.5);
    return block.a > 0.0 ? floor(block.r * 255.0 + 0.5) : v_material;
}
vec3 applyAuthoredSunBand(vec3 color, float material);

// 4.6 — a terrain pixel a world-texel seam crosses on a flight frame: the
// per-cell surface chain (3.6 swash, 3.2 weather, 3.1–3.10 water state) runs
// on each tap's own authored texel at that texel's world point, and the
// results blend by the same coverage as the albedo. Every stepped sea term
// (dashes, cycle, path, rings, paws, foam) then gets a 1-px coverage seam
// instead of a 2- or 3-px cell, and exact-colour tests never see a blend.
// The seaPath and lighthouse flags follow the dominant tap; waterHue reads
// the blended colour before the water state, as the resting path does.
vec3 fatTerrainSurface(vec4 centerBlock, inout float material, out bool waterHue, out bool seaPath) {
    FatTaps t = fatAlbedoTaps;
    vec2 worldPerTexel = fatWorldFw / fatTexelFw;
    bool weather = u_weather.x > 0.001 || u_wetness > 0.001;
    ivec2 centerBlockPos = ivec2(fatAlbedoPix) / 4;
    float baseMaterial = material;
    bool anyWater = false;
    vec3 surface = vec3(0.0);
    vec3 sandKeyed = vec3(0.0);
    vec4 before = vec4(0.0);
    float dominant = -1.0;
    bool dominantPath = false;
    bool dominantOpen = false;
    bool dominantGlow = false;
    float dominantTake = 0.0;
    for (int i = 0; i < 4; i++) {
        float w = fatTapWeight(t, i) * fatTap[i].a;
        if (w <= 0.0) continue;
        vec2 world = v_world + (t.base + fatTapOffset(i) + 0.5 - fatAlbedoPix) * worldPerTexel;
        vec3 c = fatTap[i].rgb;
        bool gone;
        c = mirrorStormColour(c, world, gone);
        surfGlowTexel = false;
        if (u_waterFx.w > 0.0) c = applyCoastSwash(c, world);
        ivec2 texel = ivec2(t.base + fatTapOffset(i));
        bool crossesBlock = any(notEqual(texel / 4, centerBlockPos));
        float tapMaterial = baseMaterial;
        if ((centerBlock.g > 0.0 || crossesBlock) && wetSandColour(c) && u_hasMaterialMap) {
            vec4 block = centerBlock;
            if (crossesBlock) block = texelFetch(u_materialMap, texel / 4, 0);
            tapMaterial = wetSandMaterial(block, texel);
        }
        bool tapWater = materialNear(tapMaterial, 8.0) > 0.5 || gone;
        anyWater = anyWater || tapWater;
        if (!tapWater) c = applyGrassGust(c, world);
        if (weather && !tapWater) c = applyMaterialWeather(c, tapMaterial, world);
        before += vec4(c, 1.0) * w;
        bool tapPath = false;
        seaOpenWater = false;
        seaSkyTake = 0.0;
        if (tapWater) c = applyWaterState(c, world, tapPath);
        if (w > dominant) {
            dominant = w;
            material = tapMaterial;
            dominantPath = tapPath;
            dominantOpen = seaOpenWater;
            dominantGlow = surfGlowTexel;
            dominantTake = seaSkyTake;
        }
        // Key the sand separately so the other taps retain their original coverage and rounding.
        if (tapMaterial != baseMaterial) sandKeyed += applyAuthoredSunBand(c, tapMaterial) * w;
        else surface += c * w;
    }
    seaOpenWater = dominantOpen;
    surfGlowTexel = dominantGlow;
    seaSkyTake = dominantTake;
    seaPath = dominantPath;
    vec3 pre = before.rgb / max(before.a, 1e-6);
    waterHue = anyWater && !(pre.b < pre.r + 0.02 || pre.g < pre.r);
    return before.a > 0.0 ? applyAuthoredSunBand(surface / before.a, baseMaterial) + sandKeyed / before.a : pre;
}

// Match the WebGPU stone bevels directly from the existing terrain albedo.
struct GroundReliefSample {
    vec3 normal;
    float weight;
    float crevice;
    bool valid;
};
GroundReliefSample sampleGroundMicroRelief(vec2 uv, float material, float receiverLuma, float terraceKind) {
    GroundReliefSample empty = GroundReliefSample(vec3(0.0, 0.0, 1.0), 0.0, 0.0, false);
    // Terrace walls clear fatOn for nearest albedo even during flight.
    if (!${terrainBatch} || u_albedoPaged || u_fatPixels || terraceKind == 2.0 || u_surfaceReliefStrength <= 0.0
        || materialNear(material, 8.0) > 0.5 || receiverLuma <= 0.05) return empty;
    if (u_puddleGround && u_puddles > 0.0 && terraceKind != 1.0) {
        vec2 local = v_world - u_puddleRect.xy;
        if (puddleAt(ivec2(floor(local * vec2(0.5, 1.0)))) > 0.5) return empty;
    }
    ivec2 dims = textureSize(u_albedo, 0);
    if (dims.x < 3 || dims.y < 3) return empty;
    float weight = 0.35;
    if (materialNear(material, ${MATERIAL_CLASS_IDS.stone}.0) > 0.5 || materialNear(material, ${MATERIAL_CLASS_IDS.cobble}.0) > 0.5) weight = 1.0;
    else if (materialNear(material, ${MATERIAL_CLASS_IDS.earth}.0) > 0.5 || materialNear(material, ${MATERIAL_CLASS_IDS.timber}.0) > 0.5) weight = 0.55;
    ivec2 lo = ivec2(0), hi = dims - ivec2(1);
    ivec2 p = clamp(ivec2(uv * vec2(dims)), lo, hi);
    float hC = dot(texelFetch(u_albedo, p, 0).rgb, GRADE_LUMA);
    if (hC <= 0.05) return empty;
    float hL = dot(texelFetch(u_albedo, clamp(p + ivec2(-1, 0), lo, hi), 0).rgb, GRADE_LUMA);
    float hR = dot(texelFetch(u_albedo, clamp(p + ivec2(1, 0), lo, hi), 0).rgb, GRADE_LUMA);
    float hU = dot(texelFetch(u_albedo, clamp(p + ivec2(0, -1), lo, hi), 0).rgb, GRADE_LUMA);
    float hD = dot(texelFetch(u_albedo, clamp(p + ivec2(0, 1), lo, hi), 0).rgb, GRADE_LUMA);
    vec3 n = normalize(vec3(vec2(hL - hR, hU - hD) * (4.5 * weight), 1.0));
    float crevice = clamp((0.25 * (hL + hR + hU + hD) - hC) * 3.5, 0.0, 1.0);
    return GroundReliefSample(n, weight, crevice, true);
}` : ''}
${SUN_SHADE_GLSL}
vec3 applyAuthoredSunBand(vec3 color, float material) {
    float response = 0.36;
    response = mix(response, 0.62, materialNear(material, 1.0));
    response = mix(response, 0.48, materialNear(material, 2.0));
    response = mix(response, 0.82, materialNear(material, 3.0));
    response = mix(response, 0.56, materialNear(material, 4.0));
    response = mix(response, 0.42, materialNear(material, 5.0));
    response = mix(response, 0.58, materialNear(material, 7.0));
    response = mix(response, 0.24, materialNear(material, 8.0));
    float keyFacing = clamp(0.5 + (-u_sun.x - u_sun.y) * 0.25, 0.0, 1.0);
    float rawBand = 0.84 + response * (0.12 + keyFacing * 0.12);
    // Clear daylight retires the 0.86 penalty on land/fabric/unlit (base 1.0)
    // and gives high-response stone/metal a crisp sunlit step (1.08); pre-dawn,
    // blue-hour and night (sunBand <= 0.35) keep the base curve untouched.
    // Water (material 8) keeps its authored 0.86 until SEA-1 fades it.
    float isWater = materialNear(material, 8.0);
    float baseQuant = rawBand < 0.93 ? 0.86 : 1.0;
    float sunnyQuant = isWater > 0.5 ? 0.86 : (response >= 0.60 && rawBand >= 0.95 ? 1.08 : 1.0);
    float sunBandW = clamp(u_sun.w, 0.0, 1.0);
    float quantized = mix(baseQuant, sunnyQuant, smoothstep(0.35, 0.85, sunBandW));
    // SEA-1 — water's dim fades out with the look (sunlit water lifts instead).
    if (u_cloud.w > 0.0) quantized = mix(quantized, 1.0, materialNear(material, 8.0) * u_cloud.w);
    return color * mix(1.0, quantized, sunBandW);
}
// 3.10 — caustics appear on stops 0..1 and on sunlit river/lagoon stop 2
// outside cast ground shade (defined after SUN_SHADE_GLSL so shadeGroundAt is in scope).
bool causticSurface(vec2 p, int stop) {
    if (stop <= 1) return true;
    if (stop != 2) return false;
    float cSd;
    uint cFlags;
    if (!coastFieldAt(p, cSd, cFlags)) return false;
    if ((cFlags & ${COAST_FIELD_FLAGS.water}u) == 0u || (cFlags & ${COAST_FIELD_FLAGS.sea}u) != 0u) return false;
    return !(u_shadeRect.w > 0.0 && shadeGroundAt(p));
}

// RG-5 — the atmosphere courses of one cell, with the squall on open water
// (\`seaOpenWater\`): the darker of its courses and the cloud course's, one
// multiply as on the open sea (shadeOpenSea), so the patch crosses the map
// edge unbroken. Every other texel takes applyAtmosphereCourses as is.
vec3 applySeaCourses(vec3 color, vec2 cell, float order, float cellCentreY, bool additive) {
    float squall = seaOpenWater ? squallShade(cell, cloudNoiseAt(cell), order) : 0.0;
    // SEA-1 — open water carries its light and shade in the lift (shade sits
    // one stop below the lit water, seaLiftedStop), so it takes no cloud
    // multiply (shadeOpenSea's rule): one firm edge, no contour ring.
    float seaSd;
    uint seaFlags;
    bool oneCourse = ${terrainBatch} && coastFieldAt(cell, seaSd, seaFlags) && (seaFlags & 16u) != 0u;
    if (squall <= 0.0 && !oneCourse) return applyAtmosphereCourses(color, cell, order, cellCentreY, additive);
    float cloud = u_cloud.z > 0.0 ? cloudCourseAt(cloudSeamField(cell, cloudNoiseAt(cell), order, 2.0)) * u_cloud.z : 0.0;
    if (oneCourse) cloud = 0.0;
    color *= vec3(1.0) - max(cloud, squall * 0.085) * vec3(1.0, 0.96, 0.84);
    return applyAerialHaze(color, order, cellCentreY, additive);
}

// 4.6 — the atmosphere courses (cloud shadow and aerial haze, stepped on the
// art cell) at a flight frame's seam pixel: each covered cell's courses on
// the pixel's own colour, blended by coverage, so a course edge or a Bayer
// dither cell never renders 2 px beside 3 px.
vec3 fatAtmosphereCourses(vec3 color, FatTaps t, bool waterMaterial) {
    vec3 sum = vec3(0.0);
    for (int i = 0; i < 4; i++) {
        float w = fatTapWeight(t, i);
        if (w <= 0.0) continue;
        vec2 cell = t.base + fatTapOffset(i);
        float rowPx = (cell.y + v_originFrac.y + 0.5 + u_camera.y) * u_camera.z
            + (waterMaterial ? seaContourRows(cell) * u_camera.z : 0.0);
        sum += applySeaCourses(color, cell, bayer4(cell), rowPx, u_additive) * w;
    }
    return sum;
}

// 2.9 — one light's water column at the art cell \`cell\`: how many water
// stops (0 = no column texel, 1..5) the texel is lifted. \`along\` runs from
// the column's start toward the camera over \`reach\` (world px). Every term
// is a whole texel on the art grid and steps with the 4 Hz ripple tick (0, a
// still column, under reduced motion and at MINIMAL):
// - rows: each is present on a hashed draw that thins from ROW_NEAR at the
//   start to ROW_FAR at the end and is re-drawn every ROW_HOLD ticks on its
//   own phase, so the breaks never run a fixed period;
// - dashes: a present row is a dash about the foot's texel shifted by the
//   row wobble floor(1.5 sin(row 0.7 + tick)), its half-width tapering from
//   \`halfNear\` at the start to 1 at the end, each end a hashed texel in or
//   out; a dash of 5 texels or more often loses its second texel from one
//   end, so a spark breaks off it;
// - value: the course share falls from 0.8 of the light's energy at the
//   start to 0.3 at the end, stepped (a hashed per-row jitter dithers each
//   course edge row by row, never a checker inside a one-row dash) to a
//   lift of 1 to 4 (a dim window's far end drops out; 4 needs more than a
//   window's energy); within a dash the end texels sit one stop under its
//   body and its middle texel (two on an even dash) one stop over, and a
//   hashed GLINT share of the near half's rows lifts the body one stop more
//   (never past 5).
${withTerrain ? `float columnLift(vec2 cell, float footX, float along, float reach, float energy, float halfNear, float tick) {
    if (along < 0.0 || along >= reach) return 0.0;
    float t = along / reach;
    vec2 row = vec2(cell.y, floor(footX));
    float hold = ${WATER_COLUMN_ROW_HOLD.toFixed(1)};
    float life = floor((tick + floor(waterHash12(row + vec2(3.0, 17.0)) * hold)) / hold);
    float present = mix(${WATER_COLUMN_ROW_NEAR.toFixed(2)}, ${WATER_COLUMN_ROW_FAR.toFixed(2)}, t);
    if (waterHash12(row + vec2(life * 7.0 + 11.0, life * 3.0 + 29.0)) >= present) return 0.0;
    float dx = cell.x - floor(footX) - floor(1.5 * sin(cell.y * 0.7 + tick));
    float halfWidth = floor(mix(halfNear, 1.0, t) + 0.5);
    float lo = -max(0.0, halfWidth + floor(waterHash12(row + vec2(life * 5.0 + 41.0, 13.0)) * 3.0) - 1.0);
    float hi = max(0.0, halfWidth + floor(waterHash12(row + vec2(life * 13.0 + 47.0, 19.0)) * 3.0) - 1.0);
    if (dx < lo || dx > hi) return 0.0;
    float spark = waterHash12(row + vec2(life * 17.0 + 61.0, 23.0));
    if (hi - lo >= 4.0 && spark < 0.55 && dx == (spark < 0.275 ? lo + 1.0 : hi - 1.0)) return 0.0;
    float q = mix(0.8, 0.3, t) * energy + (waterHash12(row + vec2(life * 19.0 + 71.0, 31.0)) - 0.5) * 0.3;
    float lift = step(0.12, q) * (1.0 + step(0.35, q) + step(0.75, q) + step(1.15, q));
    if (lift < 0.5) return 0.0;
    if (hi > lo && (dx == lo || dx == hi)) return lift - 1.0;
    if (abs(dx - 0.5 * (lo + hi)) < 0.75) lift += 1.0;
    if (t < 0.5 && waterHash12(row + vec2(life * 11.0 + 53.0, 7.0)) < ${WATER_COLUMN_GLINT.toFixed(2)}) lift += 1.0;
    return min(lift, 5.0);
}

// 2.9 — the luma \`lift\` stops above the local water stop on the water ramp
// (the CoastBake depth stops, then foam and its crest above the shallowest).
float columnRampLuma(int stop, float lift) {
    int i = stop - int(lift + 0.5);
    vec3 c = i >= 0 ? WATER_STOPS[i] : (i == -1 ? WATER_FOAM : WATER_FOAM_CREST);
    return dot(c, GRADE_LUMA);
}` : ''}

// LA-7 — sea fret: a fog-bank record (flag \`seaFret\`) carries the banks'
// share over land as its own alpha. Over water (coast flag \`water\`: the sea,
// the shelf, the lake and the rivers; every cell off the map grid, the open
// sea the outer pass paints; never a \`covered\` cell) and off the coast
// lattice the bank keeps the tile's full alpha; with the field absent
// (MINIMAL) every texel reads as water, today's even banks. Canvas:
// WorldFrameRenderer \`seaFretLandMask\`.
float seaFretAlpha(vec2 world, float landShare) {
    float sd;
    uint flags;
    if (!coastFieldAt(world, sd, flags)) return 1.0;
    if ((flags & ${COAST_FIELD_FLAGS.covered}u) != 0u) return landShare;
    vec2 tile = vec2(world.y / ${TILE_HEIGHT.toFixed(1)} + world.x / ${TILE_WIDTH.toFixed(1)}, world.y / ${TILE_HEIGHT.toFixed(1)} - world.x / ${TILE_WIDTH.toFixed(1)});
    bool offMap = any(lessThan(tile, vec2(-0.5))) || any(greaterThan(tile, vec2(${(MAP_SIZE - 0.5).toFixed(1)})));
    return (flags & ${COAST_FIELD_FLAGS.water}u) != 0u || offMap ? 1.0 : landShare;
}

// x is absolute surface height. y identifies a visible wall (1) or pool (2).
// Along an orthographic view ray both plan coordinates advance by H / 32.
${withTerrain ? `vec2 terrainHit(vec2 world) {
    vec2 uv0 = vec2(world.y * 2.0 + world.x, world.y * 2.0 - world.x) / 64.0;
${sceneOptions.terrainMask ? `    ivec2 q = ivec2(floor(uv0 + 0.5));
    if (all(greaterThanEqual(q, ivec2(0))) && all(lessThan(q, ivec2(40)))) {
        ivec2 c = q * 16 / 40;
        uint b = uint(c.x + 16 * c.y);
        uint word = uint(u_terrainMask[b >> 7u][(b >> 5u) & 3u]);
        if ((word & (1u << (b & 31u))) == 0u) return vec2(0.0);
    }
` : ''}    ivec2 lo = ivec2(floor(uv0 + 0.5 + u_surfaceOffset.x / 32.0));
    ivec2 hi = ivec2(floor(uv0 + 0.5 + u_surfaceOffset.y / 32.0));
    ivec2 dims = textureSize(u_occluderMap, 0);
    vec2 best = vec2(-2048.0, 0.0);
    for (int j = lo.y; j <= hi.y; j++) {
        for (int i = lo.x; i <= hi.x; i++) {
            ivec2 cell = ivec2(i, j);
            if (any(lessThan(cell, ivec2(0))) || any(greaterThanEqual(cell, dims))) continue;
            vec4 raw = round(texelFetch(u_occluderMap, cell, 0) * 255.0);
            vec2 local = uv0 - vec2(cell) + 0.5;
            vec3 plane = raw.a > 0.0 ? raw.rgb - 128.0 : vec3(0.0);
            float top = (plane.x + dot(plane.yz, local)) / (1.0 - (plane.y + plane.z) / 32.0);
            float front = (1.0 - max(local.x, local.y)) * 32.0;
            float h = min(top, front);
            if (h > best.x && h >= -min(local.x, local.y) * 32.0 && (h >= -1.0 || h == top)) {
                float kind = (h < top && raw.a > 0.0 && top > 0.0) ? 1.0 : (raw.a == 2.0 ? 2.0 : 0.0);
                best = vec2(h, kind);
            }
        }
    }
    return best.x == -2048.0 ? vec2(0.0) : best;
}` : ''}

void main() {
#ifdef CAPTURE_ATTRIBUTION
    if (u_captureMark) {
        if (albedoTexture(clamp(v_uv, v_uvClamp.xy, v_uvClamp.zw)).a < 0.01) discard;
        outColor = captureBytes(v_captureWord);
        return;
    }
#endif
    // V9 — sample inside the record's own source rect (never an atlas
    // neighbour), whatever sub-texel offset the record rests at.
    vec2 uv = clamp(v_uv, v_uvClamp.xy, v_uvClamp.zw);
    // 2.1 — one source texel along world +x (a mirrored record's u runs
    // backwards), for the body rim; taken before any non-uniform branch.
    float uvStepX = (dFdx(v_uv.x) < 0.0 ? -1.0 : 1.0) / float(albedoSize().x);
    // 4.6 — flight-frame footprints (albedo texels and world px per screen
    // px), in uniform control flow before any discard or record branch.
    fatTexelFw = max(fwidth(v_texel), vec2(1e-5));
    fatWorldFw = max(fwidth(v_world), vec2(1e-5));
    fatOn = u_fatPixels && (v_flags & ${GPU_RECORD_FLAGS.fatOptOut}u) == 0u;
    vec2 terraceHit = vec2(0.0);
${withTerrain ? `    if (${terrainBatch} && u_hasOccluderMap) {
        terraceHit = terrainHit(floor(v_world) + 0.5);
        if (terraceHit.y == 1.0) fatOn = false;
    }` : ''}
${withSprites ? `    // 3.8 / 3.11 — reflect records (hull and body water twins): only over
    // painted water (3.6's coast field, flag 4) or, Phase 2 (2.1), the open
    // sea past the outer shelf (reflectOverOpenSea), every fifth row dropped, a
    // whole-texel row ripple on the shared palette tick (a fixed per-row
    // offset under reduced motion), three Bayer alpha courses by depth below
    // the axis and 38 % toward the local water stop (the open sea's stop,
    // openSeaStop, past the shelf). No render target.
    bool reflectRecord = (v_flags & ${GPU_RECORD_FLAGS.reflect}u) != 0u;
    float reflectRow = 0.0;
    float reflectSd = 0.0;
    // 4.6 — the share of this pixel the dropped rows below leave standing:
    // at a flight frame's seam pixel a dropped world row keeps alpha by the
    // share of the pixel it covers instead of a hard 2- or 3-px row.
    float rowKeep = 1.0;
    bool reflectOpen = false;
    if (reflectRecord) {
        reflectRow = floor(v_world.y - v_reflect.x);
        FatTaps reflectTaps = FatTaps(vec2(0.0, reflectRow), vec2(0.0));
        if (fatOn) reflectTaps = fatTaps(v_world - vec2(0.0, v_reflect.x), fatWorldFw);
        rowKeep = mix(step(mod(reflectTaps.base.y, 5.0), 3.5), step(mod(reflectTaps.base.y + 1.0, 5.0), 3.5), reflectTaps.w.y);
        if (rowKeep <= 0.0) discard;
        uint reflectFlags = 0u;
        bool reflectInField = coastFieldAt(v_world, reflectSd, reflectFlags);
        // Phase 2 (2.1) — past the outer shelf the hull reflects on the open
        // sea too (reflectOverOpenSea), tinted toward the open sea's stop.
        reflectOpen = reflectOverOpenSea(v_world, reflectInField, reflectFlags);
        if (!reflectOpen && (!reflectInField || (reflectFlags & 4u) == 0u)) discard;
        float tick = u_motionScale <= 0.0 ? 0.0 : floor(u_time * 0.004 * u_motionScale);
        float ripple = clamp(floor(1.5 * sin(reflectRow * 0.9 + tick * 0.7)), -1.0, 1.0);
        uv.x = clamp(uv.x + ripple * uvStepX, v_uvClamp.x, v_uvClamp.z);
    }
    // 2.9 (WS) — a building or tree ground cast over painted water (3.6
    // flag 4; a dock, pier deck, bridge span or foundation the terrain bake
    // laid over the water carries flag \`covered\` and keeps the land cast):
    // held to GROUND_CAST_WATER_SHARE and broken by the water column's ripple
    // rows (every row with mod(row + tick, 3) == 2 dropped, each row shifted
    // by the column's wobble; the tick is frozen under reduced motion and at
    // MINIMAL), so a raking cast never lies on the sea as a hard
    // parallelogram. Canvas bakes the same rule at tick 0 (RakingLight).
    bool castOnWater = false;
    if ((v_flags & ${GPU_RECORD_FLAGS.groundCast}u) != 0u) {
        float castSd;
        uint castFlags;
        castOnWater = coastFieldAt(v_world, castSd, castFlags)
            && (castFlags & ${COAST_FIELD_FLAGS.water}u) != 0u
            && (castFlags & ${COAST_FIELD_FLAGS.covered}u) == 0u;
        if (castOnWater) {
            float castRow = floor(v_world.y);
            float castTick = floor(u_time * ${WATER_COLUMN_TICK_RATE} * u_waterFx.x);
            FatTaps castTaps = FatTaps(vec2(0.0, castRow), vec2(0.0));
            if (fatOn) castTaps = fatTaps(v_world, fatWorldFw);
            rowKeep = mix(step(mod(castTaps.base.y + castTick, 3.0), 1.5), step(mod(castTaps.base.y + 1.0 + castTick, 3.0), 1.5), castTaps.w.y);
            if (rowKeep <= 0.0) discard;
            float castWobble = floor(1.5 * sin(castRow * 0.7 + castTick));
            uv.x = clamp(uv.x - castWobble * uvStepX, v_uvClamp.x, v_uvClamp.z);
        }
    }` : `    bool reflectRecord = false;
    float rowKeep = 1.0;
    bool castOnWater = false;`}
${withTerrain ? `    if (${terrainBatch} && terraceHit.y == 0.0 && u_waterFx.x > 0.0) uv = reflectionRippleUv(uv, uvStepX);` : ''}
    vec4 albedo = sampleAlbedo(uv);
    float recordAlpha = (v_flags & ${GPU_RECORD_FLAGS.seaFret}u) != 0u ? seaFretAlpha(v_world, v_alpha) : v_alpha;
    float alpha = albedo.a * recordAlpha * rowKeep * (castOnWater ? ${GROUND_CAST_WATER_SHARE.toFixed(2)} : 1.0);
    if (alpha < 0.01) discard;
${withSprites ? `    if (reflectRecord) {
        float course = clamp(floor(reflectRow / max(1.0, v_reflect.y) * 3.0 + bayer4(floor(v_world)) - 0.5), 0.0, 2.0);
        alpha *= course < 0.5 ? 0.42 : course < 1.5 ? 0.28 : 0.16;
        vec2 reflectCell = floor(v_world);
        vec3 reflectStop = reflectOpen ? seaStopRgb(openSeaStop(openSeaDepth(reflectCell), waterBayer4(reflectCell))) : WATER_STOPS[waterStopForSd(reflectSd)];
        albedo.rgb = mix(albedo.rgb, reflectStop, 0.38);
    }
    bool recolorRecord = (v_flags & ${GPU_RECORD_FLAGS.recolorIndex}u) != 0u;` : `    bool recolorRecord = false;`}
    vec4 sidecar = u_hasMaterialMap && !(reflectRecord && recolorRecord) ? textureLod(u_materialMap, uv, 0.0) : vec4(0.0);
    bool packedMap = (v_flags & ${GPU_RECORD_FLAGS.packedGeometry}u) != 0u;
    float materialId = floor(sidecar.r * 255.0 + 0.5);
    float material = sidecar.a > 0.0 && !(packedMap && materialId > 254.5) ? materialId : v_material;
${withTerrain ? `    if (terraceHit.y == 1.0) material = 1.0;
    if (terraceHit.y == 2.0) material = 8.0;` : ''}
    float emissive = v_emissive;
    vec3 emissionColor = albedo.rgb;
    bool unlitPane = false;
    if (u_hasEmissiveMap) {
        vec4 authoredEmission = sampleEmission(uv, albedo.a);
        // The emissive channel owns both hue (RGB) and contribution (A). Do
        // not reconstruct authored emission from the albedo texture.
        emissionColor = authoredEmission.rgb;
        // A garment slot an authored turn moved (LUT alpha 254) glows in its new hue.
${withSprites ? `        if (recolorRecord && u_hasMaterialMap) {
            int code = (int(texelFetch(u_materialMap, ivec2(uv * vec2(albedoSize())), 0).b * 255.0 + 0.5) >> 1) & 63;
            if (code > 0 && code < 32) {
                vec4 entry = texelFetch(u_paletteLut, ivec2(code, int(v_ramp)), 0);
                if (entry.a < 0.999) emissionColor = entry.rgb;
            }
        }` : ''}
        unlitPane = authoredEmission.a > 0.0 && v_gate == 0.0 && v_emissive == 0.0;
        emissive = authoredEmission.a * 2.0 * clamp(v_gate, 0.0, 1.0);
    } else if (u_hasMaterialMap) {
        unlitPane = !packedMap && sidecar.b > 0.5 && v_gate == 0.0 && v_emissive == 0.0;
        // A material map without an authored emissive channel is explicitly
        // non-emissive; never infer a glow from its albedo pixels.
        emissionColor = vec3(0.0);
        emissive = 0.0;
    }
    // 3.1 — the reviewed emissive-core share replaces the old continuous
    // ambient ramp: authored emitters stay identifiable by day and reach full
    // energy once the exposure envelope says the village needs them.
    emissive *= u_coreEnergy;
    float strength = recolorRecord ? float(int(sidecar.b * 255.0 + 0.5) & 1) : sidecar.b;
    vec4 geometry = packedMap
        ? (u_packedGeometry && strength > 0.0 ? vec4(sidecar.g, strength, 0.0, 1.0) : vec4(0.0))
        : (u_hasOccluderMap && !${terrainBatch}) ? textureLod(u_occluderMap, uv, 0.0) : vec4(0.0);
    // 2.3 — a surface-coded landmark (V9 flag 16) carries the true height
    // above ground / 255 in R and its face and height code in B; its fog lift
    // runs over 128 world px (the old R was a row ramp reaching 1 at the
    // sprite's top). Other records keep their authored elevation.
    bool surfaceCoded = geometry.a > 0.0 && (v_flags & ${GPU_RECORD_FLAGS.surfaceCode}u) != 0u;
    float elevation = geometry.a > 0.0
        ? (surfaceCoded ? min(1.0, geometry.r * 255.0 / 128.0) : geometry.r)
        : v_elevation;
    vec2 px = nativePixel(vec2(gl_FragCoord.x, u_resolution.y - gl_FragCoord.y));
    vec3 color = albedo.rgb;
    // Clear weather is the overwhelmingly common case. Avoid the ordered
    // glint/material classification work when every weather contribution is
    // mathematically zero; rainy output remains byte-for-byte equivalent.
    // Water is never "wet": its storm/rain look is the water mood (mirrored
    // by the outer ocean), so the island's sea and the ocean stay one value.
    bool waterMaterial;
    bool seaPath = false;
    // V6 — the water cap holds the sea's own stops. A sprite record carrying
    // the water material (a red buoy) and a baked full-colour mirror (3.7)
    // keep their colour: only water-hued texels (applyWaterState's own gate)
    // are capped.
    bool waterHue = false;
${withTerrain ? `    if (${terrainBatch} && fatOn && fatSeam(fatAlbedoTaps)) {
        // 4.6 — a seam pixel on a flight frame runs the chain below per tap.
        color = fatTerrainSurface(sidecar, material, waterHue, seaPath);
        waterMaterial = materialNear(material, 8.0) > 0.5;
    } else` : ''}
    {
        // 3.7 — a mirror texel the rain gave back to the water is water.
        bool mirrorGone;
        color = mirrorStormColour(color, v_world, mirrorGone);
${withTerrain ? `        // 3.6 — the swash laps the baked shore before any weather darkening.
        if (${terrainBatch} && terraceHit.y == 0.0 && u_waterFx.w > 0.0) color = applyCoastSwash(color, v_world);
        if (${terrainBatch} && sidecar.g > 0.0 && wetSandColour(color)) material = wetSandMaterial(sidecar, ivec2(v_texel));` : ''}
        waterMaterial = materialNear(material, 8.0) > 0.5 || mirrorGone;
${withTerrain ? `        // W6.11 — the grass gust course steps the authored albedo first.
        if (${terrainBatch} && !waterMaterial) color = applyGrassGust(color, v_world);` : ''}
        if (!waterMaterial && (u_weather.x > 0.001 || u_wetness > 0.001)) color = applyMaterialWeather(color, material, v_world);
        waterHue = waterMaterial && !(color.b < color.r + 0.02 || color.g < color.r);
        if (waterMaterial) color = applyWaterState(color, v_world, seaPath);
        color = applyAuthoredSunBand(color, material);
    }
    // SD-2 — a receiver steps down under the sun's shade, before the grade
    // (so shade takes the hour's tint); a sun trail the field already covers
    // is not drawn. u_shadeRect.w 0 = no field this frame.
    vec3 sunBase = color;
    float shadeStep = 1.0;
    if (u_shadeRect.w > 0.0 && !u_additive) {
        if (sunTrailHidden()) discard;
        shadeStep = sunShadeStep(geometry, surfaceCoded, u_hasEmissiveMap ? clamp(emissive, 0.0, 1.0) : 0.0);
        color *= shadeStep;
        // SD-3 — then the sun lifts what it reaches (u_shade.y 0 = off;
        // water is SEA-1's).
        sunBase = color;
        if (u_shade.y > 0.0 && !waterMaterial) color = sunLift(color, ${terrainBatch} && v_receiver.x < -0.5, u_shade.y, u_hasEmissiveMap ? clamp(emissive, 0.0, 1.0) : 0.0);
    }
    // 1.2 — the pools light the ungraded surface, so warm light shows the real
    // cobble, grass and wall texture instead of a desaturated night albedo.
    // SD-3 — the pools light the unlifted surface (the sun's lift is not lamp light).
    vec3 poolAlbedo = sunBase;
    // 1.1 — C2 time-of-day and weather grade, before any local light or
    // authored emission.
    // SD-3 — a lifted texel is held under the candle after the grade too.
    bool sunLifted = color != sunBase;
${withTerrain ? `    // NE v0.67.1 F — unlit dry sand dims at night while lit lamp pools retain full poolAlbedo.
    if (${terrainBatch} && !waterMaterial && u_waterMood.x > 0.0 && isDrySand(color, material, v_world)) {
        color *= mix(1.0, ${DRY_SAND_NIGHT_SCALE.toFixed(2)}, u_waterMood.x);
    }` : ''}
    int face = int(floor(geometry.b * 255.0 / 64.0));
    // Fire has its own light. Keep the orange core out of the wall's
    // directional tint and saturation guard, including under the banked mask.
    bool faced = surfaceCoded && (v_flags & ${GPU_RECORD_FLAGS.faceGrade}u) != 0u && !reflectRecord
        && material != ${MATERIAL_CLASS_IDS.fire}.0;
    float k = NO_FACE;
    if (faced) { k = u_faceKey[face]; }
    else if (${terrainBatch} && !waterMaterial && u_shadeRect.w > 0.0) {
      k = sunVerdict == 2.0 ? u_faceExtra.x : u_faceKey.x;
    }
    vec3 refN;
    bool snow = u_snowLit > 0.0 && !waterMaterial && !u_additive && isSnowAlbedo(albedo.rgb);
    color = applyTimeGradeFaced(color, !u_additive, k, snow, refN);
    if (sunLifted) {
        vec3 baseRef;
        color = sunLiftGraded(color, applyTimeGradeFaced(sunBase, true, k, snow, baseRef));
    }
${withSprites ? `    if (v_identity.x != 0u && v_receiver.x > -0.5 && !reflectRecord) color = bodyNightHue(color, sunBase, u_waterMood.x);
    if (faced && (v_flags & ${GPU_RECORD_FLAGS.goldenRim}u) != 0u && u_faceExtra.z > 0.0 && (face == 1 || face == 3) && albedo.a >= 0.5) {
      vec2 delta = 1.0 / vec2(albedoSize());
      vec2 left = clamp(uv - vec2(delta.x, 0.0), v_uvClamp.xy, v_uvClamp.zw);
      vec2 top = clamp(uv - vec2(0.0, delta.y), v_uvClamp.xy, v_uvClamp.zw);
      if (albedoTexture(left).a < 0.5 || albedoTexture(top).a < 0.5) {
        float r = u_faceExtra.z;
        vec3 hue = u_gradeHighlight / dot(u_gradeHighlight, GRADE_LUMA);
        color = faceGuard(color * (1.0 + 0.30 * r) * mix(vec3(1.0), hue, 0.5 * r), refN);
      }
    }
    if (!recolorRecord && !reflectRecord && v_identity.z > 0u && u_faceExtra.w > 0.0
        && floor(v_texel.y) < float(v_identity.z) && (!surfaceCoded || face != 2)) {
      vec3 hue = ALPENGLOW_TINT / dot(ALPENGLOW_TINT, GRADE_LUMA);
      color = faceGuard(color * mix(vec3(1.0), hue * ALPENGLOW_GAIN, u_faceExtra.w * ALPENGLOW_SHARE), refN);
    }
    if (faced && face == 1 && unlitPane && u_skyNear.w > 0.0) {
      color = faceGuard(mix(color, u_skyFar.rgb, 0.42 * u_skyNear.w), refN);
    }` : ''}
    // V6 — graded water stays quiet at every hour (CoastBake's outer ocean
    // takes the same cap, so the two still meet without a seam). The 3.2
    // path is the one exception (M7): its seaPath stop keeps its colour and
    // is held at HSL L <= 0.70 instead.
    int skyCourse = 3;
    float sd;
    uint flags;
    if (waterMaterial && u_skyFar.w > 0.0 && ${terrainBatch} && coastFieldAt(v_world, sd, flags)
        && (flags & ${COAST_FIELD_FLAGS.sea}u) != 0u) {
        skyCourse = fresnelCourse(floor(v_world));
    }
    if (waterHue) {
        if (seaPath) {
            // NE P3.3b — lift lit moon-path stops out of the night grade like emitters:
            // the ungraded stop is a named seaPath colour, kept silver under V6 and seaPathCap.
            if (u_glint.z > 2.5 && u_waterMood.x > 0.0) {
                color = capSaturation(mix(color, poolAlbedo * MOON_PATH_SILVER_TINT, MOON_PATH_UNGRADE_MIX * u_waterMood.x), waterMaxSat());
            }
            color = seaPathCap(color);
        } else {
            color = capSaturation(applyWaterSky(color, skyCourse), waterMaxSat());
        }
    }
    // SEA-2 / SEA-3 — open water's share of the cool sky (applyWaterState).
    if (skyCourse == 3 && waterHue && !seaPath && seaSkyTake > 0.0) color = capSaturation(seaSkyHue(color, u_waterSky.rgb, seaSkyTake), waterMaxSat());
    // BI-8 — the summer surf glow: a glowing crest front takes its own light
    // over the graded crest (albedo only: no emission, no bloom, no light
    // record, so it lays no pool and stays far below the lamps).
${withTerrain ? '    if (surfGlowTexel) color = mix(color, SURF_GLOW, u_surfGlow);' : ''}
    // GW-1 — wet paving tops take one course of the graded sky.
    if (terraceHit.y != 1.0) color = applyWetSheen(color, v_world);
${withTerrain ? `    // 5.2 — puddles take the graded sky over the graded street.
    if (terraceHit.y != 1.0 && u_puddleGround && u_puddles > 0.0) color = applyPuddle(color, v_world);` : ''}
    color = applyGradeVignette(color, px, u_nativeResolution);
    // 1.3 / NE P1.3 — emitters keep their own light: a lit authored-emitter
    // pixel skips the grade in proportion to its lit contribution (emissive
    // already carries the occupancy gate and the core energy), and at night
    // lifts off dark slate glass albedo toward its authored emissive colour;
    // at daytime poolGain 0.15 nightCarry is 0 so day frames stay identical.
    float emitterWeight = u_hasEmissiveMap ? clamp(emissive, 0.0, 1.0) : 0.0;
    float nightCarry = clamp((u_poolGain - 0.15) / 1.05, 0.0, 1.0);
    vec3 emitterBase = max(poolAlbedo, emissionColor * (clamp(0.5 + 0.5 * emissive, 0.0, 1.0) * nightCarry));
    color = mix(color, emitterBase, emitterWeight);
    // V5 — the receiver knee's floor: the graded value before any local light.
    float receiverLuma = dot(color, GRADE_LUMA);
    float reliefStrength = clamp(u_surfaceReliefStrength, 0.0, 2.0);
${withTerrain ? `    bool sunlit = u_sun.w > 0.0 && (u_shadeRect.w <= 0.0 || (sunVerdict > -0.5 && sunVerdict < 1.5));
    GroundReliefSample groundRelief = GroundReliefSample(vec3(0.0, 0.0, 1.0), 0.0, 0.0, false);
    bool groundEligible = ${terrainBatch} && !waterMaterial && !reflectRecord && !u_additive && emitterWeight == 0.0;
    bool groundAttempted = groundEligible${sceneOptions.receiverLights ? ' && sunlit' : ''};
    if (groundAttempted) {
        groundRelief = sampleGroundMicroRelief(uv, material, receiverLuma, terraceHit.y);
    }
    float groundRimPeak = 0.0;
    vec3 groundRimLight = vec3(0.0);
    if (groundRelief.valid && sunlit) {
        vec3 sunDir = normalize(vec3(u_sun.xy, mix(0.95, 0.45, u_sun.z)));
        float slopeDot = dot(groundRelief.normal, sunDir) - sunDir.z;
        float angleBoost = mix(0.60, 1.35, u_sun.z);
        float sunTerm = slopeDot * 0.22 * angleBoost * groundRelief.weight * reliefStrength * u_sun.w;
        float creviceTerm = -groundRelief.crevice * 0.08 * mix(0.75, 1.15, u_sun.z) * groundRelief.weight * reliefStrength * u_sun.w;
        float course = clamp(round((sunTerm + creviceTerm) * 32.0) / 32.0, -0.22, 0.22);
        vec3 reliefTint = course > 0.0
            ? mix(vec3(1.0), vec3(1.06, 1.01, 0.92), clamp(course * 3.5, 0.0, 1.0) * mix(0.35, 1.0, u_sun.z))
            : mix(vec3(1.0), vec3(0.94, 0.96, 1.05), clamp(-course * 3.0, 0.0, 1.0) * mix(0.45, 0.90, u_sun.z));
        vec3 relieved = clamp(color * (1.0 + course) * reliefTint, vec3(0.0), vec3(1.0));
        color = course > 0.0 ? sunLiftGraded(relieved, color) : relieved;
    }` : ''}

    // 3.2 — the approved wet receiver is classified lazily: only a fragment
    // that a reflecting source actually reaches pays for the classification,
    // so an unlit street costs nothing. Water keeps its own reflection course;
    // timber, fabric and foliage never carry a source reflection.
    float wetReceiver = -1.0;
    float waterReceiver = materialNear(material, 8.0);
    // 3.5 — a pilot pixel collects the admitted light as one scalar instead of
    // adding it toward white; the authored ramp then decides what that much
    // light does to this material.
${withSprites ? `    bool rampPixel = u_hasPaletteLut && !recolorRecord && v_ramp > 0.5 && v_ramp < 3.5;` : `    bool rampPixel = false;`}
    float admitted = 0.0;
    // The strongest ramp light's own colour and pool course (3.5 landing).
    vec3 rampHue = vec3(0.0);
    float rampSteps = 0.0;
    // NL-1 — whether the strongest ramp light is one of the landmark's own
    // low lights (the tuned ramp's first-course floor).
    bool rampOwn = false;
    float rampBreath = 1.0;
    // 1.2 — ambient light pools: each light is stepped on its own falloff
    // (poolSteps), accumulated, and lands once after the loop. Distances are
    // measured from the art-pixel centre so course edges sit on the world
    // texel grid, in iso ground space (screen y doubled): a pool is a 2:1
    // ellipse on the ground, and a wall or figure above the light's ground
    // line gets a short wash, never a camera-facing disc.
    vec3 poolLight = vec3(0.0);
    float poolDepth = 0.0;
    // V5 — water and wet-ground reflections accumulate apart from the graded
    // colour and land through the same receiver knee as the pools.
    vec3 reflectionLight = vec3(0.0);
    // GW-2 — the strongest lamp mirror at this texel (applyGroundMirror) and
    // the texel's mirror share (groundMirrorAt, read lazily; -1 unread).
    vec3 groundMirror = vec3(0.0);
    float mirrorReceiver = -1.0;
    // Action-needed lights take the same stepped courses, but the strongest
    // one at the pixel wins instead of summing: a crowd of waiting agents
    // reads as one warm ground course under the bodies, never a bloom that
    // washes them out. Their beacon and plate carry the salience.
    vec3 attentionLight = vec3(0.0);
    float attentionLuma = 0.0;
    float attentionDepth = 0.0;
    // PT-1 — courses quantize on the record's own texel grid (its origin
    // fraction; 0 for ground and screen-space records), so a sprite resting
    // between world texels still lights in whole k x k blocks.
    vec2 artCell = floor(v_world - v_originFrac);
    float poolOrder = bayer4(artCell);
    vec2 artTopLeftPx = (artCell + v_originFrac + 0.5 + u_camera.xy) * u_camera.z;
    // V5 / V9 — the receiver: this art pixel's ground point, its height above
    // it and which way it faces, all in world px. Class 0 faces up (terrain
    // and every ground-self record, a landmark's apron, 2.3 decks, stairs and
    // roofs), 1 is a landmark wall facing its face's normal, 2 a body (fill
    // on the lamp side plus a 1-texel rim), 3 any other upright record (props,
    // effects), facing the camera, 4 an upright prop turning round its own
    // axis (V9 flag receiverAxis: a Harbor hull), lit like a body but never
    // by an attention light. A 2.3 surface code (flag 16) overrides the
    // analytic landmark geometry: its height puts the ground point straight
    // below the pixel. Analytic: above the footprint's front edges (from the
    // record's front corner) a wall, in front of them an apron.
    vec2 artPoint = artCell + v_originFrac + 0.5;
    vec2 recvGround = artPoint;
    float recvH = 0.0;
    vec2 recvNormal = vec2(0.0, 1.0);
    // A body's or hull's half-width round its axis (world px).
    float recvHalfWidth = 10.0;
    int recvClass = 0;
    bool roofFace = false;
    uint ownOwner = v_identity.x;
    uint ownLandmark = v_identity.y;
${withSprites ? `    if (v_receiver.x > -0.5) {
        if (surfaceCoded) {
            float code = floor(geometry.b * 255.0 + 0.5);
            float face = floor(code / 64.0);
            // R is the texel's true height (B carries it only to 4 px, beside
            // the face): an exact ground point per texel, so a wall's courses
            // follow its base line instead of a 4-row height stair (R3), and
            // the same height _lightFootFor stands a source on.
            recvH = floor(geometry.r * 255.0 + 0.5);
            recvGround = vec2(artPoint.x, artPoint.y + recvH);
            if (face > 0.5 && face < 2.5) {
                recvClass = 1;
                recvNormal = vec2(face < 1.5 ? -0.70710678 : 0.70710678, 0.70710678);
            }
            roofFace = face > 2.5;
        } else if (ownLandmark != 0u && v_receiver.z > -0.5) {
            float edgeY = v_receiver.z - abs(artPoint.x - v_receiver.y) * 0.5;
            if (artPoint.y < edgeY - 1.0) {
                recvClass = 1;
                recvGround = vec2(artPoint.x, edgeY);
                recvH = edgeY - artPoint.y;
                recvNormal = vec2(artPoint.x < v_receiver.y ? -0.70710678 : 0.70710678, 0.70710678);
            }
        } else {
            bool axisProp = (v_flags & ${GPU_RECORD_FLAGS.receiverAxis}u) != 0u;
            recvClass = ownOwner != 0u ? 2 : (axisProp ? 4 : 3);
            // Art hanging below its record's foot (a fence panel, a hull's
            // keel) is its own ground there, never a point above it: the
            // reach rect (lightReachRect) then holds every pixel it can light.
            // A body keeps its foot (one falloff for the whole figure).
            recvGround = vec2(artPoint.x, recvClass == 2 ? v_receiver.x : max(v_receiver.x, artPoint.y));
            recvH = max(0.0, v_receiver.x - artPoint.y);
            if (recvClass == 2 || recvClass == 4) {
                // A body (or hull) wraps round its axis (frontCornerX): the
                // texels on the lamp's side face it, the far side falls to
                // the fill. A hull's half-width is its record's.
                recvHalfWidth = recvClass == 2
                    ? 10.0
                    : max(8.0, 0.5 * (v_uvClamp.z - v_uvClamp.x) / abs(uvStepX));
                float across = clamp((artPoint.x - v_receiver.y) / recvHalfWidth, -0.85, 0.85);
                recvNormal = vec2(across, sqrt(1.0 - across * across));
            }
        }
    }
    // R3 — a wall, or a raised face-0 texel of a landmark (a deck, a soffit),
    // takes its courses per 2x2 art cell: the four texels share one ground
    // point (the cell's centre; a wall keeps its base line, stepping 1:2
    // along it), one height and one Bayer order, so a course edge on a
    // facade steps in whole 2x2 cells and never scatters single speckle
    // texels or a 1-px dotted vertical over timber and masonry. A 3.5 ramp
    // record standing upright (class 3: the Command gate layer's jambs and
    // threshold face the camera, its course edges run across its height)
    // takes the same cells about its own foot, so its warm landing never
    // leaves single orange texels on the stone. Flat ground, bodies, props
    // and the 3.5 ramp's steps keep the per-texel course.
    // NL-1 — with the tuned ramp on, a landmark's ground texels (an apron, a
    // deck, a quay, a plinth top: at most 16 px up) take the ground pools,
    // not the ramp (a high ledge keeps the ramp's response); the
    // Command pilot keeps its authored threshold landing.
    if (u_firelight.y > 0.5 && recvClass == 0 && recvH <= 16.0 && ownLandmark != ${FIRELIGHT_PILOT_LANDMARK}u) rampPixel = false;
    bool rampUpright = rampPixel && recvClass == 3;
    if (rampUpright || (ownLandmark != 0u && (recvClass == 1 || (recvClass == 0 && recvH > 0.5 && !rampPixel)))) {
        vec2 cellShift = floor(artCell * 0.5) * 2.0 + 0.5 - artCell;
        poolOrder = bayer4(floor(artCell * 0.5));
        if (recvClass == 1) {
            float footShift = -sign(recvNormal.x) * 0.5 * cellShift.x;
            recvGround += vec2(cellShift.x, footShift);
            recvH += footShift - cellShift.y;
        } else if (rampUpright) {
            vec2 cellPoint = artPoint + cellShift;
            recvGround = vec2(cellPoint.x, max(v_receiver.x, cellPoint.y));
            recvH = max(0.0, v_receiver.x - cellPoint.y);
        } else {
            recvGround += cellShift;
        }
    }
    // 2.5 / 2.1 — a translucent edge texel over a lit pool would show that
    // pool through itself. The baked 2.4 rim (a dark 1-texel outline tagged at
    // half alpha round bodies and props so light passes skip it) renders at an
    // opaque daytime floor (0.96, rising to 1.0 with nightCarry; relaxed
    // 2026-11-23, operator decision), keeping crisp ground separation by day
    // and blocking pools at night; a reflection twin keeps its own courses.
    bool bakedRim = recvClass != 0 && !reflectRecord && albedo.a > 0.4 && albedo.a < 0.6
        && max(albedo.r, max(albedo.g, albedo.b)) < 0.16;
    // 2.1 — a backlit figure wears one rim: the strongest lamp behind it
    // (backReach) lights the silhouette edge on its side: one opaque contour
    // texel (C-01; the half-alpha baked rim never takes it). Several lamps
    // behind a figure never outline both of its edges.
    bool haveLeft = false;
    float leftAlpha = 0.0;
    bool haveRight = false;
    float rightAlpha = 0.0;
    bool haveTop = false;
    float topAlpha = 0.0;
    float backReach = 0.0;
    float rimReach = 0.0;
    vec3 rimLight = vec3(0.0);
    float rimSteps = 0.0;` : `    bool bakedRim = false;`}
    // 2.3 — a roof (face 3) takes no local light at all: every lamp in the
    // village stands below or beside the roofs, so any course there would
    // be the old disc on the slates. A 3.11 reflection twin keeps its own
    // water-toned courses and takes none either (water takes no pool).
    // 2.4 — the walk: this fragment's 64x64 tile list when clustered, else
    // every admitted light; the same lights either way wherever one reaches.
    bool clusteredLights = u_lightTileGrid.z != 0;
    ivec2 lightTile = ivec2(0);
    int receiverLights = roofFace || reflectRecord ? 0 : u_lightCount;
${sceneOptions.receiverLights ? `    // Flat ground and water walk a sparse mask that ends the loop by itself.
    // Upright receivers accept nearly every union light, so they walk the
    // pairs in order.
    bool sparseLights = waterMaterial || (recvClass == 0 && recvH == 0.0);
    uint receiverMask = 0u;
    uint lightPair = 0u;
    int lightPairWord = -1;` : ''}
    if (clusteredLights && receiverLights > 0) {
        lightTile = clamp(
            ivec2(px) / ${LIGHT_TILE_PX},
            ivec2(0),
            u_lightTileGrid.xy - 1
        );
${sceneOptions.receiverLights ? `        if (sparseLights) {
            ivec2 coord = ivec2(lightTile.x * ${LIGHT_TILE_STRIDE} + (waterMaterial ? 17 : 13), lightTile.y);
            receiverMask = texelFetch(u_lightTiles, coord, 0).r | (texelFetch(u_lightTiles, coord + ivec2(1, 0), 0).r << 16u);
            receiverLights = receiverMask != 0u ? ${LIGHT_TILE_SLOTS} : 0;
        } else {
            receiverLights = int(texelFetch(u_lightTiles, ivec2(lightTile.x * ${LIGHT_TILE_STRIDE}, lightTile.y), 0).r);
        }` : `        receiverLights = int(texelFetch(u_lightTiles, ivec2(lightTile.x * ${LIGHT_TILE_STRIDE}, lightTile.y), 0).r);`}
    }
    // 4.6 — the art cells a flight frame's seam pixel covers (elsewhere one
    // cell at weight 1): the water columns, the flat-ground pools and the
    // atmosphere courses below take each covered cell's own course and blend
    // by coverage, so no course edge renders 2 px beside 3 px in flight.
    FatTaps cellTaps = FatTaps(artCell, vec2(0.0));
    if (fatOn) cellTaps = fatTaps(v_world - v_originFrac, fatWorldFw);
    bool seamTaps = fatSeam(cellTaps);
    // 2.9 — only painted, uncovered terrain water takes a column (3.6 coast
    // flags, as the raking casts): never a sprite whose quarter-resolution
    // material says water (a bridge rail, a log, pier beams, a facade) and
    // never a dock, deck, bridge span or foundation the terrain bake laid
    // over the water. The ripple step freezes under reduced motion; the
    // columns' summed hue and each covered cell's lift land after the loop.
${withTerrain ? `    float columnSd = 0.0;
    uint columnCoast = 0u;
    bool columnReceiver = waterMaterial && ${terrainBatch} && receiverLights > 0
        && coastFieldAt(v_world, columnSd, columnCoast)
        && (columnCoast & ${COAST_FIELD_FLAGS.water}u) != 0u
        && (columnCoast & ${COAST_FIELD_FLAGS.covered}u) == 0u;
    float columnTick = floor(u_time * ${WATER_COLUMN_TICK_RATE} * u_waterFx.x);
    vec3 columnLight = vec3(0.0);
    vec4 columnTap = vec4(0.0);` : `    bool columnReceiver = false;`}
    // 4.6 — a flat ground receiver's ambient and action-needed pools per
    // covered cell (a wall, deck, body or ramp keeps the fragment's course).
    bool poolTaps = seamTaps && recvClass == 0 && recvH < 0.5 && !rampPixel && !waterMaterial && receiverLights > 0;
    vec3 poolTapLight[4] = vec3[4](vec3(0.0), vec3(0.0), vec3(0.0), vec3(0.0));
    vec4 poolTapDepth = vec4(0.0);
    vec3 attentionTapLight[4] = vec3[4](vec3(0.0), vec3(0.0), vec3(0.0), vec3(0.0));
    vec4 attentionTapLuma = vec4(0.0);
    vec4 attentionTapDepth = vec4(0.0);
    vec3 bodyMaxLight = vec3(0.0);
    float bodyMaxLuma = 0.0;
    for (int n = 0; n < ${MAX_LIGHT_RECORDS}; n++) {
        if (n >= receiverLights) break;
${sceneOptions.receiverLights ? `        int i = n;
        if (clusteredLights) {
            int bit = n;
            if (sparseLights) {
                if (receiverMask == 0u) break;
                // The isolated bit is exactly representable as a power of two.
                bit = int(floatBitsToUint(float(receiverMask & (0u - receiverMask))) >> 23u) - 127;
                receiverMask &= receiverMask - 1u;
            }
            int word = bit >> 1;
            if (word != lightPairWord) {
                lightPairWord = word;
                lightPair = texelFetch(u_lightTiles, ivec2(lightTile.x * ${LIGHT_TILE_STRIDE} + 1 + word, lightTile.y), 0).r;
            }
            i = int((lightPair >> ((bit & 1) * 8)) & 255u);
        }` : `        int i = clusteredLights
            ? int(texelFetch(u_lightTiles, ivec2(lightTile.x * ${LIGHT_TILE_STRIDE} + 1 + n, lightTile.y), 0).r)
            : n;`}
        vec4 light = texelFetch(u_lightData, ivec2(i, 0), 0);
        vec4 lightShape = texelFetch(u_lightData, ivec2(i, 1), 0);
        float lightH = lightShape.x;
        float role = lightShape.w;
        bool attention = role > ${(LIGHT_ROLE_ATTENTION - 0.5).toFixed(1)};
        bool backlitRim = false;
        // 2.9 — water takes no diffuse pool (warm light on blue water would
        // lay a green disc on the sea) and never an attention light (2.5):
        // an aperture or fixture whose gate is lit (it is admitted) lays a
        // broken column of its own hue (columnLift) on column-receiving water
        // in front of its start: its foot, or for a water-only lamp high on
        // its tower (the Lighthouse) the lamp's mirror point, its height
        // below the foot. It runs WATER_COLUMN_REACH radii times its column
        // reach, its dashes taper from 2 texels either side of the foot's
        // texel (one more per 32 px of radius), and the footprint march clips
        // it so it never crosses a building. Each covered cell keeps its
        // strongest lift; the hue sums by the lights' energy.
${withTerrain ? `        if (waterMaterial) {
            if (!columnReceiver || attention) continue;
            vec4 columnMeta = texelFetch(u_lightData, ivec2(i, 3), 0);
            uint columnFlags = uint(columnMeta.z + 0.5);
            if ((columnFlags & ${LIGHT_RECORD_FLAGS.waterColumn}u) == 0u) continue;
            float columnStart = light.y + ((columnFlags & ${LIGHT_RECORD_FLAGS.waterOnly}u) != 0u ? lightH : 0.0);
            float columnReach = light.z * ${WATER_COLUMN_REACH.toFixed(2)} * max(1.0, columnMeta.w);
            float columnAlong = artCell.y + 0.5 - columnStart;
            if (columnAlong < -1.0 || columnAlong >= columnReach + 1.0) continue;
            vec4 columnColor = texelFetch(u_lightData, ivec2(i, 2), 0);
            float columnEnergy = light.w * columnColor.a;
            float halfNear = 2.0 + floor(light.z / 32.0);
            vec4 lift = vec4(0.0);
            for (int t = 0; t < 4; t++) {
                if (t > 0 && !seamTaps) break;
                if (fatTapWeight(cellTaps, t) <= 0.0) continue;
                vec2 cell = cellTaps.base + fatTapOffset(t);
                lift[t] = columnLift(cell, light.x, cell.y + 0.5 - columnStart, columnReach, columnEnergy, halfNear, columnTick);
            }
            if (max(max(lift.x, lift.y), max(lift.z, lift.w)) < 0.5) continue;
            if (u_marchSteps > 0 && footprintBlocked(recvGround, light.xy, 0.0, lightH, ownLandmark,
                uint(columnMeta.y + 0.5), role > 1.5 && role < 2.5) > 0.5) continue;
            columnTap = max(columnTap, lift);
            columnLight += columnColor.rgb * columnEnergy;
            continue;
        }` : `        if (waterMaterial) continue;`}
        // V5 — falloff between the receiver's ground point and the light's
        // foot in iso ground space (y doubled). Height counts only beyond a
        // 24 world px band around the lamp: a lantern, brazier or door light
        // lays its ground radius exactly and lights a wall up to its own
        // height and a little above it, while a lamp high on a tower (the
        // Lighthouse) reaches the street only faintly, and a facade far above
        // a low door light stays dark. The reach keeps the ground radius
        // under the foot. toReceiver keeps the true height for facing.
        // 2.4 — a window's light spills down its own face onto the street:
        // below a facade aperture its height counts at APERTURE_SPILL, so an
        // upper-floor window still lays a stepped course in front of its
        // wall base (fainter the higher it sits), never on the wall round it.
        bool facadeAperture = role > 0.5 && role < 1.5 && dot(lightShape.yz, lightShape.yz) > 0.25;
        float spill = facadeAperture ? ${APERTURE_SPILL.toFixed(2)} : 1.0;
        vec3 toReceiver = vec3(recvGround.x - light.x, (recvGround.y - light.y) * 2.0, recvH - lightH);
        float lampBand = max(0.0, lightH - 24.0) * spill;
        vec3 falloffV = vec3(toReceiver.xy, max(0.0, abs(recvH - lightH) - 24.0) * (recvH < lightH ? spill : 1.0));
        float reachSquared = light.z * light.z + lampBand * lampBand;
${withSprites ? `        // A body takes one falloff for the whole figure, from its foot on its
        // axis at mid-body height (only its facing varies across the
        // silhouette), and as a small upright cylinder it still catches a lamp
        // a little past the edge of the pool the lamp throws on the ground.
        if (recvClass == 2) {
            falloffV = vec3(v_receiver.y - light.x, (v_receiver.x - light.y) * 2.0,
                max(0.0, abs(20.0 - lightH) - 24.0) * (lightH > 20.0 ? spill : 1.0));
        }` : ''}
${sceneOptions.receiverLights ? `        if (dot(falloffV, falloffV) > reachSquared * (recvClass == 2 ? 1.5625 : 1.0) * 1.00001) continue;` : ''}
        float falloffD = length(falloffV);
        float falloffReach = sqrt(reachSquared);
        if (recvClass == 2) falloffReach *= 1.25;
        if (falloffD >= falloffReach) continue;
        vec4 lightMeta = texelFetch(u_lightData, ivec2(i, 3), 0);
        uint lightFlags = uint(lightMeta.z + 0.5);
        // 2.9 — a water-only light (the Lighthouse lamp) lights nothing else.
        if ((lightFlags & ${LIGHT_RECORD_FLAGS.waterOnly}u) != 0u) continue;
        // 2.5 — an attention light lights its owner's ground and its owner's
        // body only: never a neighbour, a wall or a prop.
        if (attention && recvClass != 0 && (ownOwner == 0u || ownOwner != uint(lightMeta.x + 0.5))) continue;
        vec4 lightColor = texelFetch(u_lightData, ivec2(i, 2), 0);
        float falloff = 1.0 - smoothstep(0.0, falloffReach, falloffD);
        // An aperture (window, door) emits into its face's half-space: the
        // street in front of the facade, never the wall around it (judged
        // on the ground plane, so a high window's spill still leans out).
        // R3 — a wall takes a window's light only across the street: its
        // ground point at least APERTURE_WALL_AHEAD world px (iso) in front
        // of the window's face line, at or below the window's own height
        // (a window spills down and out, never up a chimney), and facing it
        // (no 0.15 floor, below). A wall on or behind that line — the
        // window's own facade, a chimney or gable over the same base, a
        // lower house's wall facing the same way — stays dark, instead of
        // catching a thin course that the dither breaks into speckle.
        float ahead = dot(lightShape.yz, toReceiver.xy);
        // NL-1 — with the tuned ramp on, a low door or arch (emitter at most
        // 40 px up) lights its own reveal on a ramp record: wall texels within
        // 14 px of its axis and up to 24 px above it, at a third of its
        // falloff. A window stands higher and still never washes its own wall.
        bool ownJamb = false;
        if (facadeAperture) {
            ownJamb = u_firelight.y > 0.5 && ownLandmark != ${FIRELIGHT_PILOT_LANDMARK}u && rampPixel && recvClass == 1 && lightH <= 40.0
                && abs(recvGround.x - light.x) <= 14.0 && recvH <= lightH + 24.0;
            falloff *= ownJamb ? 0.35 : clamp(0.30 + 1.4 * ahead / max(length(toReceiver.xy), 1.0), 0.0, 1.0);
            if (!ownJamb && recvClass == 1 && (ahead < ${APERTURE_WALL_AHEAD.toFixed(1)} || recvH > lightH)) falloff = 0.0;
        }
        // Receiver response: an up-facing surface takes the light while the
        // lamp stands above it, and a deck, step or apron (face 0) up to 12
        // world px above a lamp standing at its foot still catches it (a door
        // light on its own steps). A wall responds by its facing. A body or
        // hull (class 2 / 4) is judged from its axis. Frontlit or side-lit
        // (front >= -0.3: the lamp on the camera's side of it or beside it)
        // it takes Lambert over its cylinder on the lamp side and, while its
        // foot stands in the lamp's reach, a one-course fill over the whole
        // figure (the lit ground's bounce: a figure in a pool never stands
        // black, yet keeps its costume colour); the fill only fades in the
        // last tenth before the lamp stands behind it. Backlit (the lamp
        // behind it: a Forge door, the Command steps) the camera side keeps
        // its own value
        // and the strongest lamp standing behind it and beside it (its foot
        // past most of the figure's half-width) lights a one-texel stepped
        // rim on true opaque contour texels of its side of the silhouette,
        // only up to a little above the lamp's own height: a robe's lamp-side
        // edge, never the hat's top or brim. A lamp hidden straight behind the
        // figure draws no rim (which side would be a coin toss); the figure
        // stands as a silhouette on its pool. Always on the record's own texel
        // grid.
        float response = 1.0;
        if (recvClass == 0) {
            response = lightH + 12.0 >= recvH ? 1.0 : 0.0;
        }
${withSprites ? `        else {
            float d = length(toReceiver);
            float facing = clamp(-dot(recvNormal, toReceiver.xy) / max(d, 1.0), -1.0, 1.0);
            if (recvClass == 2 || recvClass == 4) {
                vec2 axisTo = vec2(v_receiver.y - light.x, (v_receiver.x - light.y) * 2.0);
                float planar = length(axisTo);
                float front = attention || planar < 2.0 ? 1.0 : -axisTo.y / planar;
                if (front < -0.3) {
                    response = 0.0;
                    // NL-2 — with firelight on people (u_firelight.x > 0) a
                    // lamp straight behind the figure lights it too, and the
                    // rim takes only the 1-px outer contour on true opaque
                    // texels (albedo.a >= 0.75), never the half-alpha bakedRim
                    // halo outside hats and staves, reaching up to 36 px x the
                    // strength higher: lamp side and top only, never the far
                    // side, so it never reads as an outline.
                    bool lateral = abs(axisTo.x) >= 0.8 * recvHalfWidth;
                    if (albedo.a >= 0.75 && falloff > 0.12 && (lateral || u_firelight.x > 0.0)) {
                        backReach = max(backReach, falloff);
                        bool outer = false;
                        if (lateral) {
                            vec2 rimStep = vec2((axisTo.x < 0.0 ? 1.0 : -1.0) * uvStepX, 0.0);
                            vec2 rimUv = uv + rimStep;
                            outer = any(lessThan(rimUv, v_uvClamp.xy)) || any(greaterThan(rimUv, v_uvClamp.zw))
                                || (axisTo.x < 0.0 && rimAlpha(rimUv, haveRight, rightAlpha) < 0.75)
                                || (axisTo.x >= 0.0 && rimAlpha(rimUv, haveLeft, leftAlpha) < 0.75);
                        }
                        // A top texel is one on a level run of the contour
                        // (both side neighbours opaque): a slope's stair
                        // steps would trace the far side as an outline.
                        if (u_firelight.x > 0.0 && !outer
                            && rimAlpha(uv + vec2(uvStepX, 0.0), haveRight, rightAlpha) >= 0.75
                            && rimAlpha(uv - vec2(uvStepX, 0.0), haveLeft, leftAlpha) >= 0.75) {
                            vec2 upStep = vec2(0.0, -1.0 / float(albedoSize().y));
                            vec2 topUv = uv + upStep;
                            outer = any(lessThan(topUv, v_uvClamp.xy)) || any(greaterThan(topUv, v_uvClamp.zw))
                                || rimAlpha(topUv, haveTop, topAlpha) < 0.75;
                        }
                        if (outer && recvH <= lightH + 28.0 + 36.0 * u_firelight.x && falloff >= rimReach) {
                            response = 0.95;
                            backlitRim = true;
                        }
                    }
                } else {
                    float fill = falloff > 0.08
                        ? clamp(0.62 * falloff, 0.2, 0.36) * clamp((front + 0.4) / 0.1, 0.0, 1.0)
                        : 0.0;
                    response = max(facing, fill / max(falloff, 0.01));
                }
            } else {
                response = clamp((facadeAperture && recvClass == 1 ? 0.0 : 0.15) + 0.85 * facing, 0.0, 1.0);
                if (ownJamb) response = max(response, 0.5);
            }
        }` : ''}
        float shape = falloff * response;
        // 4.6 — per covered cell (poolTaps, flat ground only): the falloff
        // above at each covered cell's own ground point (its offset from this
        // cell added in iso ground space), on that cell's Bayer order.
        vec4 tapShape = vec4(0.0);
        bool tapCourse = false;
        if (poolTaps) {
            float tapZ = max(0.0, abs(recvH - lightH) - 24.0) * (recvH < lightH ? spill : 1.0);
            for (int t = 0; t < 4; t++) {
                if (fatTapWeight(cellTaps, t) <= 0.0) continue;
                vec2 tapCell = cellTaps.base + fatTapOffset(t);
                vec2 tapTo = toReceiver.xy + (tapCell - artCell) * vec2(1.0, 2.0);
                float tapFalloff = 1.0 - smoothstep(0.0, falloffReach, length(vec3(tapTo, tapZ)));
                if (facadeAperture) {
                    tapFalloff *= clamp(0.30 + 1.4 * dot(lightShape.yz, tapTo) / max(length(tapTo), 1.0), 0.0, 1.0);
                }
                tapShape[t] = tapFalloff * response;
                tapCourse = tapCourse || ambientPoolSteps(tapShape[t], bayer4(tapCell)) > 0.5;
            }
        }
        // 2.2 — the footprint march, only where this light lays a course.
        float blocked = 0.0;
        if (!attention && u_marchSteps > 0 && (ambientPoolSteps(shape, poolOrder) > 0.5 || tapCourse)) {
            blocked = footprintBlocked(recvGround, light.xy, recvH, lightH, ownLandmark, uint(lightMeta.y + 0.5),
                role > 1.5 && role < 2.5);
        }
        shape *= 1.0 - blocked * 0.92;
        tapShape *= 1.0 - blocked * 0.92;
${withTerrain ? `${sceneOptions.receiverLights ? `        if (groundEligible && !groundAttempted && !attention && !backlitRim && shape > 0.0) {
            groundAttempted = true;
            groundRelief = sampleGroundMicroRelief(uv, material, receiverLuma, terraceHit.y);
        }` : ''}
        if (groundRelief.valid && !attention && !backlitRim && shape > 0.0) {
            vec2 lightDir2D = -toReceiver.xy;
            float grazing = length(lightDir2D) > 0.5 ? dot(groundRelief.normal.xy, normalize(lightDir2D)) : 0.0;
            float grazeStep = round(clamp(grazing, -1.0, 1.0) * 4.0) * 0.25;
            float strengthClamped = clamp(reliefStrength, 0.0, 1.65);
            float grazeGain = 1.0 + grazeStep * 0.36 * groundRelief.weight * strengthClamped;
            float mortarAtten = 1.0 - groundRelief.crevice * 0.28 * groundRelief.weight * strengthClamped;
            shape = clamp(shape * clamp(grazeGain * mortarAtten, 0.55, 1.35), 0.0, 1.25);
            if (grazeStep > 0.20) {
                float localPeak = grazeStep * groundRelief.weight * clamp(shape, 0.0, 1.0);
                vec3 contrib = lightColor.rgb * light.w * lightColor.a * localPeak;
                float contribLuma = dot(contrib, GRADE_LUMA);
                if (contribLuma > groundRimPeak) {
                    groundRimPeak = contribLuma;
                    groundRimLight = contrib;
                }
            }
        }` : ''}
${withSprites ? `        if (backlitRim) {
            rimReach = falloff;
            // One course for the whole rim (no Bayer order): dithered along
            // a one-texel line it would read as a stitched dotted outline.
            rimSteps = poolSteps(shape, 0.5);
            rimLight = lightColor.rgb * light.w * lightColor.a;
            continue;
        }` : ''}
        if (attention) {
            // Outside the exposure budget (colour alpha is 1), inside the
            // courses; no water or wet reflection streak.
            float steps = poolSteps(shape, poolOrder);
            vec3 lit = lightColor.rgb * poolWeight(steps) * light.w * lightColor.a;
            float litLuma = dot(lit, GRADE_LUMA);
            if (litLuma > attentionLuma) {
                attentionLight = lit;
                attentionLuma = litLuma;
            }
            attentionDepth = max(attentionDepth, steps);
            if (poolTaps) {
                for (int t = 0; t < 4; t++) {
                    if (fatTapWeight(cellTaps, t) <= 0.0) continue;
                    float tapSteps = poolSteps(tapShape[t], bayer4(cellTaps.base + fatTapOffset(t)));
                    vec3 tapLit = lightColor.rgb * poolWeight(tapSteps) * light.w * lightColor.a;
                    float tapLuma = dot(tapLit, GRADE_LUMA);
                    if (tapLuma > attentionTapLuma[t]) {
                        attentionTapLight[t] = tapLit;
                        attentionTapLuma[t] = tapLuma;
                    }
                    attentionTapDepth[t] = max(attentionTapDepth[t], tapSteps);
                }
            }
            continue;
        }
        // NL-1 — the tuned ramp is firelight: a light that is not warm (the
        // Portal's lilac) lands on a ramp record as an ordinary pool.
        vec3 lightHue = lightColor.rgb / max(dot(lightColor.rgb, GRADE_LUMA), 0.001);
        bool rampLight = rampPixel && !(u_firelight.y > 0.5 && ownLandmark != ${FIRELIGHT_PILOT_LANDMARK}u && clamp((lightHue.r - lightHue.b) * 1.25, 0.0, 1.0) < 0.5);
        float steps = rampLight ? poolSteps(shape, poolOrder) : ambientPoolSteps(shape, poolOrder);
        if (rampLight) {
            // 3.5 / 2.1 — a ramp pixel takes the strongest light's stepped
            // course (0.15 per course of its own intensity, on the pools'
            // Bayer order), as a pool takes its deepest step, so the ramp's
            // course edges sit where the pool's do: a door light standing
            // on its steps lays its core on the middle of the flight and its
            // mid course round it, not one flat band.
            // 2.6 — course selection reads the steady unbreathed intensity so
            // 140 ms fire-breath dips never strobe a ramp wall across the
            // step(0.14) / step(0.45) cliffs; the breath modulates the landed
            // course smoothly below.
            uint breathQ = (lightFlags >> ${LIGHT_BREATH_SHIFT}u) & ${LIGHT_BREATH_MASK}u;
            float lightBreath = breathQ > 0u ? float(breathQ) / ${LIGHT_BREATH_SCALE.toFixed(1)} : 1.0;
            float rampShare = steps * 0.15 * (light.w / lightBreath) * lightColor.a;
            // NL-1 — only the landmark's own low lights (its fire, a door, a
            // hearth: at most 40 px up) earn the first-course floor; the
            // street's lamps keep the pilot response. (Summing several
            // lights' shares was tried and dropped: a row of the Archive's
            // windows striped its buttresses in 2x2 cells.)
            bool rampOwnLight = uint(lightMeta.y + 0.5) == ownLandmark && lightH <= 40.0;
            if (rampShare > admitted) {
                admitted = rampShare;
                rampHue = lightColor.rgb;
                rampSteps = steps;
                rampOwn = rampOwnLight;
                rampBreath = lightBreath;
            }
        } else {
            vec3 contrib = lightColor.rgb * ambientPoolWeight(steps) * light.w * lightColor.a;
            poolLight += contrib;
            if (recvClass == 2) {
                float contribLuma = dot(contrib, GRADE_LUMA);
                if (contribLuma > bodyMaxLuma) {
                    bodyMaxLuma = contribLuma;
                    bodyMaxLight = contrib;
                }
            }
            poolDepth = max(poolDepth, steps);
            if (poolTaps) {
                for (int t = 0; t < 4; t++) {
                    if (fatTapWeight(cellTaps, t) <= 0.0) continue;
                    float tapSteps = ambientPoolSteps(tapShape[t], bayer4(cellTaps.base + fatTapOffset(t)));
                    poolTapLight[t] += lightColor.rgb * ambientPoolWeight(tapSteps) * light.w * lightColor.a;
                    poolTapDepth[t] = max(poolTapDepth[t], tapSteps);
                }
            }
        }
        // The source's own hue lies on wet ground in front of its foot,
        // broken on the world grid and clipped by the footprint march, so it
        // never crosses a building. Action-needed lights never spend one of
        // these slots (LIGHT_RECORD_FLAGS.wetReflection).
        if (recvClass == 0 && (lightFlags & ${LIGHT_RECORD_FLAGS.wetReflection | LIGHT_RECORD_FLAGS.groundMirror}u) != 0u) {
            // GW-2 — on flat ground over the field (the terrain, and the
            // ground-self aprons drawn over it) a puddle or wet paving texel
            // takes a groundMirror light's column over the streak.
            if ((lightFlags & ${LIGHT_RECORD_FLAGS.groundMirror}u) != 0u && u_groundWeather.y > 0.0 && u_groundWeather.z > 0.5 && recvH < 0.5) {
                if (mirrorReceiver < 0.0) mirrorReceiver = groundMirrorAt(recvGround);
                if (mirrorReceiver > 0.0) {
                    vec3 mirror = lightColor.rgb * mirrorReceiver * groundMirrorColumn(light.xy, lightH, recvGround)
                        * u_groundWeather.y * light.w * lightColor.a * (1.0 - blocked);
                    if (dot(mirror, GRADE_LUMA) > dot(groundMirror, GRADE_LUMA)) groundMirror = mirror;
                }
            }
            if (wetReceiver < 0.0) {
                wetReceiver = max(
                    materialNear(material, 7.0),
                    max(materialNear(material, 1.0), materialNear(material, 6.0))
                ) * u_wetness * materialWetness(material);
            }
            if (wetReceiver > 0.01 && (lightFlags & ${LIGHT_RECORD_FLAGS.wetReflection}u) != 0u) {
                float drop = v_world.y - light.y;
                float footprint = step(0.0, drop) * (1.0 - smoothstep(0.0, light.z * 1.30, drop));
                float lateral = 1.0 - smoothstep(0.0, light.z * 0.26, abs(v_world.x - light.x));
                float wetCourse = step(0.55, fract((floor(v_world.x) + floor(v_world.y) * 0.5) * 0.125 + 0.37));
                reflectionLight += lightColor.rgb * wetReceiver * footprint * lateral * wetCourse
                    * light.w * lightColor.a * (1.0 - blocked) * 0.22;
            }
        }
    }
    // 2.9 — the columns land once, emissive-exempt: a column texel takes the
    // value \`lift\` stops above its local water stop on the water ramp
    // (columnRampLuma; never under the graded water plus 0.03 a stop), in
    // the light's hue on the C1 emissive ramp (lift 3 on the core stop, 2
    // half way, 1 on #ff9d4a; subdued receiver lights keep 70 % of their hue,
    // including the Lighthouse's warm cream), 12 % of the graded
    // water kept. The value follows the water's own ramp and the hue the
    // light, never one flat emissive stop. Held under the receiver okL
    // ceiling (the value ladder). A seam pixel blends its covered cells'
    // landings by coverage (4.6).
${withTerrain ? `    if (max(max(columnTap.x, columnTap.y), max(columnTap.z, columnTap.w)) > 0.5) {
        vec3 columnHue = columnLight / max(dot(columnLight, GRADE_LUMA), 0.001);
        float columnWarm = clamp((columnHue.r - columnHue.b) * 1.25, 0.0, 1.0);
        vec3 columnCool = mix(vec3(1.0), columnHue, 0.7);
        int columnStop = waterStopForSd(columnSd);
        vec3 columnLanded = vec3(0.0);
        for (int t = 0; t < 4; t++) {
            float w = fatTapWeight(cellTaps, t);
            if (w <= 0.0) continue;
            float lift = columnTap[t];
            vec3 tapOut = color;
            if (lift > 0.5) {
                float y = max(columnRampLuma(columnStop, lift), receiverLuma + 0.03 * lift);
                vec3 stop = mix(columnCool, lift > 3.5 ? LAND_CORE : (lift > 2.5 ? LAND_MID : LAND_RIM), columnWarm);
                tapOut = mix(color, onStop(stop, y), 0.88);
                tapOut = okCeiling(tapOut, color, RECEIVER_OKL_CEILING);
            }
            columnLanded += tapOut * w;
        }
        color = columnLanded;
    }` : ''}
${withSprites ? `    // 3.5 — two reviewed thresholds pick the dark / mid / light course. The
    // ramp multiplies the authored albedo and adds one authored lift, so slate
    // stays slate and gold reaches its own highlight instead of bleaching. The
    // ramp light and the pilot's reflections land through the receiver knee.
    // A lit course then lands on the strongest light's C1 stop by its pool
    // course, as the ground pool beside it does (a warm door light: the rim
    // on #ff9d4a, the mid half way to #ffcf7a, the core on #ffcf7a; a cool
    // light keeps 70 % of its own hue), at the course's value and its full
    // LAND_SHARE (the authored ramp already carries the light's value; the
    // landing only names its hue): blue-grey stone plus amber alone reads as
    // a cool grey lift, not lamplight.
    if (rampPixel && admitted > 0.0) {
        // NL-1 — inside its own low light's second pool course, the tuned
        // ramp lands at least its first ramp course, so dark stone beside
        // its fire never stays unlit.
        float course = step(0.14, admitted) + step(0.45, admitted);
        if (u_firelight.y > 0.5 && ownLandmark != ${FIRELIGHT_PILOT_LANDMARK}u && rampOwn) course = max(course, step(1.5, rampSteps));
        vec4 ramp = texelFetch(u_paletteLut, ivec2(clamp(material, 0.0, 10.0), course), 0);
        vec3 rampLit = receiverKnee(
            color * (ramp.rgb * 2.0) + vec3(ramp.a * 0.25) * step(0.5, course) + reflectionLight,
            receiverLuma
        );
        if (course > 0.5) {
            vec3 hue = rampHue / max(dot(rampHue, GRADE_LUMA), 0.001);
            float warm = clamp((hue.r - hue.b) * 1.25, 0.0, 1.0);
            vec3 stop = mix(mix(vec3(1.0), hue, 0.7),
                rampSteps < 1.5 ? LAND_RIM : (rampSteps < 2.5 ? LAND_MID : LAND_CORE), warm);
            float y = dot(rampLit, GRADE_LUMA);
            float share = rampSteps < 1.5 ? LAND_SHARE.x : (rampSteps < 2.5 ? LAND_SHARE.y : LAND_SHARE.z);
            rampLit = okCeiling(mix(rampLit, onStop(stop, y), share), color, RECEIVER_OKL_CEILING);
            if (rampBreath < 1.0) rampLit = mix(color, rampLit, rampBreath);
        }
        color = rampLit;
        reflectionLight = vec3(0.0);
    }` : ''}
    // 1.2 / V5 — the pools land once, stepped, multiplying the ungraded
    // albedo: ambient pools and reflections under the receiver knee, the
    // strongest action-needed course added outside it.
    // LM-02 — diminishing-returns multi-light accumulation on bodies + ink-gated
    // lift in the costume's own hue (bodies only, so ground/wall pools keep
    // full lift) and a small share of the warm stop (BODY_POOL_LAND) so
    // visors, eyes, blades and cloth colours stay apart in overlapping pools.
    if (recvClass == 2 && bodyMaxLuma > 0.0) {
        poolLight = bodyMaxLight + 0.22 * (poolLight - bodyMaxLight);
    }
    float albedoLuma = dot(poolAlbedo, GRADE_LUMA);
    float inkKeep = smoothstep(0.05, 0.14, albedoLuma);
    float darkness = (1.0 - smoothstep(0.04, 0.18, albedoLuma)) * (recvClass == 2 ? inkKeep : 1.0);
    float darkShare = recvClass == 2 ? ${FIRELIGHT_DARK_SHARE.toFixed(3)} * u_firelight.x
        : (recvClass == 0 && u_firelight.y > 0.5 && ownLandmark != ${FIRELIGHT_PILOT_LANDMARK}u ? ${FIRELIGHT_DARK_SHARE.toFixed(3)} : 0.0);
    vec3 bodyLift = (recvClass == 2
        ? poolLight * min((0.15 + 0.15 * u_firelight.x) * u_poolGain,
            (0.045 + 0.055 * u_firelight.x) / max(dot(poolLight, GRADE_LUMA), 0.01)) * inkKeep
            * mix(vec3(1.0), poolAlbedo / max(albedoLuma, 0.05), 0.7)
        : vec3(0.0)) + poolLight * (darkShare * darkness);
    float poolLand = recvClass == 2 ? BODY_POOL_LAND : recvClass == 3 ? PROP_POOL_LAND : 1.0;
    float poolInkGuard = recvClass == 2 ? 1.0 : 0.0;
    if (poolTaps) {
        // 4.6 — each covered cell's pools land on this pixel's colour and
        // blend by coverage; a cell whose lights equal the previous cell's
        // reuses that landing.
        vec3 poolLanded = vec3(0.0);
        vec3 tapOut = color;
        int prev = -1;
        for (int t = 0; t < 4; t++) {
            float w = fatTapWeight(cellTaps, t);
            if (w <= 0.0) continue;
            if (prev < 0 || poolTapLight[t] != poolTapLight[prev] || poolTapDepth[t] != poolTapDepth[prev]
                || attentionTapLight[t] != attentionTapLight[prev] || attentionTapDepth[t] != attentionTapDepth[prev]) {
                tapOut = stepPool(color, poolTapLight[t], poolTapDepth[t], attentionTapLight[t], attentionTapDepth[t],
                    poolAlbedo, reflectionLight + bodyLift, poolLand, poolInkGuard);
                prev = t;
            }
            poolLanded += tapOut * w;
        }
        color = poolLanded;
    } else {
        color = stepPool(color, poolLight, poolDepth, attentionLight, attentionDepth, poolAlbedo, reflectionLight + bodyLift,
            poolLand, poolInkGuard);
    }
    // GW-2 — a lamp mirror lands over the lit ground as its own course.
    if (groundMirror != vec3(0.0)) color = applyGroundMirror(color, groundMirror);
${withTerrain ? `    if (groundRimPeak > 0.01) {
        float rimStep = floor(clamp(groundRimPeak * 0.22 * reliefStrength, 0.0, 0.15625) * 32.0 + 0.5) / 32.0;
        if (rimStep > 0.0) {
            vec3 rimHue = groundRimLight / max(groundRimPeak, 0.001);
            color = okCeiling(lumaKnee(color + rimHue * rimStep, receiverLuma), color, RECEIVER_OKL_CEILING);
        }
    }` : ''}
${withSprites ? `    // 2.1 — a lit rim texel is the silhouette's 1-px outer contour on the
    // lamp's side (true opaque texels only, never the half-alpha bakedRim halo):
    // a multiply would leave the dark outline dark, so the rim takes the
    // lamp's own hue at a stepped value (one step per course), the pixel art
    // rim light, held under the receiver ceiling. Only the strongest lamp
    // behind the figure draws it (a lamp in front or beside it lights the
    // figure's lamp side through the Lambert term instead).
    if (rimReach > 0.0 && rimReach >= backReach - 0.001 && rimSteps > 0.5) {
        float rimCourse = rimSteps;
        // NL-2 — the rim lands up to one course brighter with the strength.
        float rimY = 0.26 + 0.10 * u_firelight.x + (0.1 + 0.02 * u_firelight.x) * rimCourse;
        vec3 rimHue = rimLight / max(dot(rimLight, GRADE_LUMA), 0.01);
        vec3 rimStop = rimCourse < 1.5 ? LAND_RIM : rimCourse < 2.5 ? LAND_MID : LAND_CORE;
        vec3 rim = receiverKnee(onStop(mix(rimHue, rimStop, 0.6), rimY), receiverLuma);
        if (dot(rim, GRADE_LUMA) > dot(color, GRADE_LUMA)) color = rim;
    }
    // Daytime 1-texel upper-left sun rim on sunlit villager body contours
    // (opaque contour only; never the half-alpha bakedRim halo, capped well
    // below NEEDS YOU and waiting candles).
    if (recvClass == 2 && !reflectRecord && albedo.a >= 0.75 && sunVerdict > -0.5 && sunVerdict < 1.5
        && u_shade.y > 0.0 && u_sun.w > 0.3 && recvH > 10.0) {
        vec2 leftUv = uv - vec2(uvStepX, 0.0);
        vec2 topUv = uv + vec2(0.0, -1.0 / float(albedoSize().y));
        bool leftOuter = any(lessThan(leftUv, v_uvClamp.xy)) || any(greaterThan(leftUv, v_uvClamp.zw))
            || rimAlpha(leftUv, haveLeft, leftAlpha) < 0.75;
        bool topOuter = any(lessThan(topUv, v_uvClamp.xy)) || any(greaterThan(topUv, v_uvClamp.zw))
            || rimAlpha(topUv, haveTop, topAlpha) < 0.75;
        if (leftOuter || topOuter) {
            float rimStrength = clamp(u_shade.y / 0.21875, 0.0, 1.0) * clamp(u_sun.w, 0.0, 1.0)
                * smoothstep(0.04, 0.14, dot(color, GRADE_LUMA));
            vec3 sunRimColor = mix(color, vec3(1.0, 0.94, 0.78), 0.30 * rimStrength);
            float rimY = dot(sunRimColor, GRADE_LUMA);
            if (rimY > 0.72) sunRimColor *= 0.72 / rimY;
            if (dot(sunRimColor, GRADE_LUMA) > dot(color, GRADE_LUMA)) color = sunRimColor;
        }
    }
    // NE P3.4 — night 1-texel upper-left moonlight rim on villager body contours
    // (opaque contour only; capped at 0.50 luma so NEEDS YOU stays brightest;
    // Canvas keeps its declared lower tier with no rim).
    if (recvClass == 2 && !reflectRecord && albedo.a >= 0.75 && nightCarry > 0.15 && recvH > 8.0) {
        vec2 leftUv = uv - vec2(uvStepX, 0.0);
        vec2 topUv = uv + vec2(0.0, -1.0 / float(albedoSize().y));
        bool leftOuter = any(lessThan(leftUv, v_uvClamp.xy)) || any(greaterThan(leftUv, v_uvClamp.zw))
            || rimAlpha(leftUv, haveLeft, leftAlpha) < 0.75;
        bool topOuter = any(lessThan(topUv, v_uvClamp.xy)) || any(greaterThan(topUv, v_uvClamp.zw))
            || rimAlpha(topUv, haveTop, topAlpha) < 0.75;
        if (leftOuter || topOuter) {
            vec3 moonRimColor = mix(color, vec3(0.70, 0.82, 1.0), 0.34 * nightCarry * u_moonFill);
            float rimY = dot(moonRimColor, GRADE_LUMA);
            if (rimY > 0.50) moonRimColor *= 0.50 / rimY;
            if (dot(moonRimColor, GRADE_LUMA) > dot(color, GRADE_LUMA)) color = moonRimColor;
        }
    }` : ''}

    if (u_mist.w > 0.0) {
        // MS-1 — the low mist (MIST_GLSL) replaces the screen-Y veil: the
        // receiver's ground point and height above it (a record without a
        // receiver stands at its authored elevation x 128 px, the 2.3 fog
        // lift's scale), courses on 2x2 art cells, a body at most course 1.
        if (u_mist.x > 0.0) {
            float mistSd;
            uint mistFlags;
            float mistNear = coastFieldAt(recvGround, mistSd, mistFlags)
                ? clamp((mistSd + 2.0) * 0.5, 0.0, 1.0)
                : (u_coastRect.z > 0.0 ? 1.0 : 0.0);
            float mistH = v_receiver.x > -0.5 ? recvH : elevation * 128.0;
            float mist = mistCourse(recvGround, mistH, mistNear, mistH > 0.5, bayer4(floor(artCell * 0.5)));
            // NE v0.67.1 M — silver-indigo tint on clear-night water mist; fog keeps u_fogColor.
            float nightWaterMist = smoothstep(0.5, 1.0, u_waterMood.x) * smoothstep(0.45, 0.65, mistNear) * (1.0 - clamp(u_weather.y / 0.30, 0.0, 1.0));
            vec3 mistColor = mix(u_fogColor, vec3(0.20, 0.28, 0.42), nightWaterMist);
            vec3 crestTint = mist == 1.0 ? mix(mistColor, u_skyFar.rgb, 0.22 * u_dawnShare) : mistColor;
            if (recvClass == 2) mist = min(mist, 1.0);
            color = applyMist(color, mist, crestTint, u_additive);
        }
    } else {
        float fog = clamp(u_weather.y, 0.0, 1.0);
        float groundFog = fog * (1.0 - elevation * 0.72) * smoothstep(0.18, 0.98, (u_nativeResolution.y - px.y) / max(1.0, u_nativeResolution.y));
        // Fog veils toward the C2 haze colour but may raise a pixel's luma by at
        // most 0.06: storm fog no longer lifts the blacks.
        vec3 fogged = mix(color, u_fogColor, groundFog * 0.48);
        float fogRise = dot(fogged - color, GRADE_LUMA);
        if (fogRise > 0.06) fogged = mix(color, fogged, 0.06 / fogRise);
        color = fogged;
    }
    vec3 emission = emissionColor * emissive;
    // NE P1.3 — night emitters lift from 0.42 to 0.62 with nightCarry (day stays 0.42).
    color += emission * (0.42 + 0.20 * nightCarry);
    // 1.3 — hue-preserving protection after emission: a lit emitter pushed
    // past 1 scales down on its brightest channel instead of clipping toward
    // cream or a flat hue.
    color /= max(1.0, max(color.r, max(color.g, color.b)));
    // 1.4 + 1.6 — cloud courses and aerial haze on this record's own grid;
    // on water the haze courses follow the sea's swell contours (N3, the
    // open sea's own rows, so they cross the map edge unbroken), and open
    // water takes the squall's courses (RG-5).
    color = seamTaps
        ? fatAtmosphereCourses(color, cellTaps, waterMaterial)
        : applySeaCourses(color, artCell, poolOrder,
            artTopLeftPx.y + (waterMaterial ? seaContourRows(artCell) * u_camera.z : 0.0), u_additive);
${withSprites ? `    if (bakedRim && !u_additive) alpha = max(alpha, v_alpha * mix(0.96, 1.0, nightCarry));` : ''}
    // SD-3 — every lifted texel stays under the waiting candle (SUN_LIFT_CANDLE).
    color = sunLiftFinal(color);
    if (skyCourse < 3) color = seaReceiver(color);
#ifdef CAPTURE_ATTRIBUTION
    uint word = v_captureWord;
    uint region = (word >> 16u) & 15u;
    if (${terrainBatch} && waterMaterial) region = 2u;
    if (region == 4u && roofFace) region = 3u;
    uint tags = 0u;
    if (reflectRecord || castOnWater || (waterMaterial && u_waterFx.x > 0.0
        && uv.x != clamp(v_uv.x, v_uvClamp.x, v_uvClamp.z))) tags |= 1u;
    float cloud = cloudCourseAt(cloudSeamField(artCell, cloudNoiseAt(artCell), bayer4(artCell), 2.0));
    if (u_cloud.z > 0.0 && fwidth(cloud) > 0.0) tags |= 2u;
    if (bakedRim) tags |= 4u;
    if (u_shadeRect.w > 0.0 && fwidth(sunVerdict) > 0.0) tags |= 8u;
    outColor = captureBytes((word & 0xff00ffffu) | (region << 16u) | (tags << 20u));
#else
    outColor = vec4(max(color, vec3(0.0)) * alpha, alpha);
    bool writeRole = u_emitterRoles ? v_identity.x == 0u && !reflectRecord && emissive > 0.0 : alpha > 0.0;
    outEmission = vec4(emission * alpha, writeRole ? 1.0 : 0.0);
#endif
}`;
}

export const SCENE_FRAGMENT = sceneFragmentSource();

export function captureFragmentSource() {
    return SCENE_FRAGMENT.replace('#version 300 es', '#version 300 es\n#define CAPTURE_ATTRIBUTION');
}
