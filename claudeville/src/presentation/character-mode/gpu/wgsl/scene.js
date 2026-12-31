import { sceneOptions } from '../GpuSceneOptions.js';
// Wave 10 (10.1 Stage A) — the WGSL twin of GpuWorldRenderer's record vertex
// stage (`quadVertexSource`) and of SCENE_FRAGMENT's surface chain, light
// loop and landings (contract §6 S1). Transliterated expression for
// expression from the GLSL, with every number interpolated from the JS
// constant the GLSL interpolates (never copied): GLSL `mod` is `glslMod`,
// `texture()` is `textureSampleLevel(..., 0.0)` on the same sampler state,
// `texelFetch` is `textureLoad` (the light records' is a storage-buffer read,
// `lightRecord`), an `out`/`inout` parameter is a
// `ptr<function, T>`, and GLSL's conditional expressions become `select`
// only where both arms are pure and in range (else an if/else, as GLSL
// evaluates one arm). The water-state helpers (coastFieldAt, applyWaterState,
// applyCoastSwash, mirrorStormColour, reflectionRippleUv, the water palette,
// `seaOpenWater`, `seaSkyTake`, `surfGlowTexel`), the fat-pixel taps, the atmosphere courses, the cue-run
// vertex are the other includes' (wgsl/water.js, fatTaps.js, atmosphere.js,
// cueRun.js); the grade and pool landings are grade.js; bindings, uniform
// blocks and the record struct are common.js. `assembleScene` (wgsl/index.js) concatenates them.
//
// Parity hazards (contract §3.2) handled here:
// - P2: every derivative is taken at the top of the fragment entry, in
//   uniform control flow, before any discard (as the GLSL does); the entry
//   also carries @diagnostic(off, derivative_uniformity).
// - P3/P12: every texelFetch site keeps the GLSL's own bounds check before
//   the textureLoad, and every float->int conversion the GLSL's clamp.
// - P8: the max(..., eps) guards are kept verbatim; the colour is clamped at
//   0 before the write.
// - Y / rasterization: ANGLE on Metal draws a GL framebuffer object mirrored
//   (GL row 0, the bottom, is the texture's first row), so its rasterizer
//   sees every scene-pass triangle at mirrored window coordinates; the
//   interpolants it produces there differ from an unmirrored draw by an ulp,
//   enough to flip a NEAREST lookup whose pixel centre falls exactly on a
//   texel seam (a 32-texel prop drawn 48 px tall). `sceneVs` therefore
//   draws the scene target in GL row order too (clip y negated, exact): the
//   scene/emission targets hold GL's rows (row 0 = bottom, as GL's FBO), and
//   @builtin(position) in sceneFs IS the GLSL's gl_FragCoord, read verbatim.
//   Passes that read the scene target sample it GL-style; captures flip it.
//   `markVs` (the mark pass, drawn on the presented frame: GL's default
//   framebuffer, which ANGLE does not mirror) keeps WebGPU's orientation.
// - Depth: GL writes z_ndc = key*2-1 over [-1, 1]; WebGPU's NDC z is the
//   window depth itself, so the vertex writes 1 - key/65535 directly.
import {
    LIGHT_BREATH_MASK,
    LIGHT_BREATH_SCALE,
    LIGHT_BREATH_SHIFT,
    LIGHT_RECORD_FLAGS,
    LIGHT_ROLE_CODES,
    LIGHT_TILE_PX,
    LIGHT_TILE_SLOTS,
    LIGHT_TILE_STRIDE,
    MAX_LIGHT_RECORDS,
    WATER_COLUMN_REACH,
} from '../GpuWorldPolicy.js';
import {
    APERTURE_WALL_AHEAD,
    MOON_PATH_SILVER_TINT,
    MOON_PATH_UNGRADE_MIX,
    WATER_COLUMN_GLINT,
    WATER_COLUMN_ROW_FAR,
    WATER_COLUMN_ROW_HOLD,
    WATER_COLUMN_ROW_NEAR,
    WATER_COLUMN_TICK_RATE,
    GRASS_GUST_ORDER_BASE,
    GRASS_GUST_ORDER_CAP,
    GRASS_GUST_ORDER_GAIN,
} from '../WorldLookConstants.js';
import { GRASS_GUST_STOPS } from '../../GroundBake.js';
import { GROUND_WET_WGSL } from '../GroundWetShader.js';
import { COAST_FIELD_FLAGS } from '../../SeaContract.js';
import { DRY_SAND_NIGHT_SCALE } from '../../CoastMood.js';
import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../../../config/constants.js';
import { GROUND_CAST_WATER_SHARE } from '../../RakingLight.js';
import { APERTURE_SPILL } from '../../LightSourceRegistry.js';
import { FIRELIGHT_DARK_SHARE, FIRELIGHT_PILOT_LANDMARK } from '../Firelight.js';
import { SUN_SHADE_WGSL } from '../SunShade.js';
import { MATERIAL_CLASS_IDS } from '../../MaterialRegistry.js';

const LIGHT_ROLE_ATTENTION = LIGHT_ROLE_CODES.attention;
// GpuWorldRenderer glslRgb in WGSL spelling (channel / 255 at six decimals).
const wgslRgb = (rgb) => `vec3f(${rgb.map(channel => (channel / 255).toFixed(6)).join(', ')})`;
const grassGustRgb = (side) => `array<vec3f, ${GRASS_GUST_STOPS.length}>(${GRASS_GUST_STOPS.map(pair => wgslRgb(pair[side])).join(', ')})`;

const sceneVertexWgsl = (capture = false) => /* wgsl */ `
// ---- The record vertex stage (quadVertexSource) ----------------------------
// The GLSL varyings, one location each except the four loc2 surface values
// (one vec4) and gate/ramp (one vec2): 13 locations. Interpolated fields keep
// GL's default (perspective, centre); per-record values are flat.
struct VsOut {
  @builtin(position) position: vec4f,
  ${capture ? '@location(13) @interpolate(flat) word: u32,' : ''}
  @location(0) uv: vec2f,
  @location(1) world: vec2f,
  // alpha, material, elevation, emissive (loc2)
  @location(2) surface: vec4f,
  // gate (loc3.y / 65535), ramp (loc3.z)
  @location(3) @interpolate(flat) gateRamp: vec2f,
  // 4.6 / B.1b — the fat path's record-local texel position.
  @location(4) texel: vec2f,
  @location(5) @interpolate(flat) originFrac: vec2f,
  @location(6) @interpolate(flat) uvClamp: vec4f,
  @location(7) @interpolate(flat) receiver: vec3f,
  @location(8) @interpolate(flat) layer: f32,
  @location(9) @interpolate(flat) identity: vec3u,
  @location(10) @interpolate(flat) flags: u32,
  @location(11) @interpolate(flat) texelRect: vec4i,
  // 3.8 / 3.11 — a reflect record's mirror axis and rect height.
  @location(12) @interpolate(flat) reflectAxis: vec2f,
}

// glRows: draw in GL row order (the scene target), see the header.
fn sceneVertex(vi: u32, ii: u32, glRows: bool) -> VsOut {
  let r = recs[ii];
  let response = recordLoc3(r);
  let receiver = recordLoc4(r);
  // Strip corners (0,0) (1,0) (0,1) (1,1), each coordinate selected from the
  // staged rect. B.3 — a cue-run batch draws six vertices per dot.
  let flags = u32(response.w + 0.5) | (recordLoc6(r).x << 16u);
  var corner = i32(vi);
  var rect = recordLoc0(r);
  var uvRect = recordLoc1(r);
  if (batch.cueRuns != 0u) { cueRunVertex(i32(vi), flags, &corner, &rect, &uvRect); }
  let right = (corner & 1) == 1;
  let bottom = corner >= 2;
  var world = vec2f(select(rect.x, rect.x + rect.z, right), select(rect.y, rect.y + rect.w, bottom));
  // 3.8 / 3.11 — a reflect record mirrors about its base.
  let mirrored = (flags & RECORD_FLAG_REFLECT) != 0u;
  let reflectBase = rect.y + rect.w;
  if (mirrored) { world.y = 2.0 * reflectBase - world.y; }
  var out: VsOut;
  out.reflectAxis = select(vec2f(0.0), vec2f(reflectBase, rect.w), mirrored);
  // V9 screenSpace (Wave 10 S5) — the rect is already in backing pixels
  // (top-left origin) and passes straight through.
  let screenSpace = (flags & RECORD_FLAG_SCREEN_SPACE) != 0u;
  var screen = world;
  if (!screenSpace) { screen = (world + frame.cameraXy) * frame.cameraScale; }
  var clip = vec2f(
    screen.x / max(1.0, frame.resolution.x) * 2.0 - 1.0,
    1.0 - screen.y / max(1.0, frame.resolution.y) * 2.0
  );
  if (glRows) { clip.y = -clip.y; }
  // 0.6 — the painter depth key (0 = far plane, 65535 = nearest).
  out.position = vec4f(clip, 1.0 - receiver.x / 65535.0, 1.0);
  out.uv = vec2f(select(uvRect.x, uvRect.z, right), select(uvRect.y, uvRect.w, bottom));
  out.world = world;
  out.surface = recordLoc2(r);
  out.gateRamp = vec2f(response.y / 65535.0, response.z);
  // PT-1 / M4 — a sprite record shades on its own origin's grid; ground-self
  // records (footY -1) and screen-space records keep the world grid.
  let worldGrid = screenSpace || receiver.y == RECEIVER_BIAS - 1.0;
  out.originFrac = select(fract(rect.xy), vec2f(0.0), worldGrid);
  // The record-rect clamp, inset half a texel but never past its centre.
  let uvLow = min(uvRect.xy, uvRect.zw);
  let uvHigh = max(uvRect.xy, uvRect.zw);
  let albedoTexels = vec2f(select(textureDimensions(albedo), textureDimensions(albedoPage), batch.albedoPaged != 0u));
  let inset = min(0.5 / albedoTexels, (uvHigh - uvLow) * 0.5);
  out.uvClamp = vec4f(uvLow + inset, uvHigh - inset);
  let texRect = floor(uvRect * albedoTexels.xyxy + 0.5);
  let texOrigin = min(texRect.xy, texRect.zw);
  out.texel = vec2f(select(texRect.x, texRect.z, right), select(texRect.y, texRect.w, bottom)) - texOrigin;
  out.texelRect = vec4i(vec2i(texOrigin), vec2i(max(abs(texRect.zw - texRect.xy) - 1.0, vec2f(0.0))));
  out.receiver = receiver.yzw - RECEIVER_BIAS;
  out.identity = vec3u(recordLoc5(r), recordLoc6(r).y);
  out.flags = flags;
  out.layer = response.x;
  return out;
}

`;

const MARK_VERTEX_WGSL = /* wgsl */ `
// The T1 mark pass (Wave 10 S5), drawn on the presented frame.
@vertex fn markVs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VsOut {
  return sceneVertex(vi, ii, false);
}
`;

export const MARK_SCENE_VERTEX_WGSL = sceneVertexWgsl() + MARK_VERTEX_WGSL;

export function sceneWgsl(capture = false, cleanBed = false, kind = 'generic') {
    const withTerrain = kind !== 'sprite';
    const withSprites = kind !== 'terrain';
    const terrainBatch = kind === 'generic' ? 'batch.terrainBatch != 0u' : kind === 'terrain';
    return /* wgsl */ `
// NE P3.3b — named moon-path night lift constants (shared with openSea.js and GLSL twins).
const MOON_PATH_UNGRADE_MIX: f32 = ${MOON_PATH_UNGRADE_MIX.toFixed(2)};
const MOON_PATH_SILVER_TINT: vec3f = vec3f(${MOON_PATH_SILVER_TINT.map(v => v.toFixed(2)).join(', ')});
${sceneVertexWgsl(capture)}
// The scene MRT pass (scene + emission targets in GL row order).
@vertex fn sceneVs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VsOut {
  return sceneVertex(vi, ii, true);
}
${MARK_VERTEX_WGSL}
// ---- SCENE_FRAGMENT ---------------------------------------------------------
// The GLSL varyings, mirrored at the top of sceneFs so every helper reads them
// by their GLSL names (the water helpers read v_world and v_uvClamp).
var<private> v_uv: vec2f;
var<private> v_world: vec2f;
var<private> v_alpha: f32;
var<private> v_material: f32;
var<private> v_elevation: f32;
var<private> v_emissive: f32;
var<private> v_gate: f32;
var<private> v_ramp: f32;
var<private> v_originFrac: vec2f;
var<private> v_uvClamp: vec4f;
var<private> v_receiver: vec3f;
var<private> v_identity: vec3u;
var<private> v_flags: u32;
var<private> v_reflect: vec2f;
var<private> v_texel: vec2f;
var<private> v_texelRect: vec4i;
var<private> v_layer: f32;
// GLSL's gl_FragCoord: sceneFs's @builtin(position), the scene target being
// in GL row order (bottom-left origin, pixel centres).
var<private> glFragCoord: vec4f;

// B.1b — a paged record's albedo is its layer of the batch's page; the branch
// is uniform per batch.
fn albedoTexture(uv: vec2f) -> vec4f {
  if (batch.albedoPaged != 0u) { return textureSampleLevel(albedoPage, albedoSampler, uv, i32(v_layer), 0.0); }
  return textureSampleLevel(albedo, albedoSampler, uv, 0.0);
}
// Cache the raw sample only. Outer contours treat out-of-cell UVs as
// transparent, while the level-run test deliberately reads both neighbours
// even across a cell boundary.
${withSprites ? `fn rimAlpha(uv: vec2f, have: ptr<function, bool>, alpha: ptr<function, f32>) -> f32 {
  if (!*have) {
    *alpha = albedoTexture(uv).a;
    *have = true;
  }
  return *alpha;
}` : ''}
fn albedoTexel(texel: vec2i) -> vec4f {
  if (batch.albedoPaged != 0u) { return textureLoad(albedoPage, texel, i32(v_layer), 0); }
  return textureLoad(albedo, texel, 0);
}
fn albedoSize() -> vec2i {
  if (batch.albedoPaged != 0u) { return vec2i(textureDimensions(albedoPage)); }
  return vec2i(textureDimensions(albedo));
}

// 4.6 (PT-2, M4) — fat-pixel flight frames; footprints are taken at the top
// of the fragment entry.
var<private> fatOn: bool = false;
var<private> fatTexelFw: vec2f = vec2f(1.0);
var<private> fatWorldFw: vec2f = vec2f(1.0);
var<private> fatAlbedoPix: vec2f = vec2f(0.0);
var<private> fatAlbedoTaps: FatTaps;
var<private> fatTap: array<vec4f, 4>;
fn fatPremultiplied(c: vec4f) -> vec4f { return vec4f(c.rgb * c.a, c.a); }
// Recover the same premultiplied canvas byte as GL before filtering or lighting.
fn canvasStraight(c: vec4f) -> vec4f {
  let a = floor(c.a * 255.0 + 0.5);
  let straight = floor(c.rgb * a + 0.5) / max(a, 1.0);
  return vec4f(straight, c.a);
}
fn trailAlbedo(c: vec4f) -> vec4f {
  if ((v_flags & RECORD_FLAG_SUN_SELF) != 0u && v_receiver.x < -0.5) { return canvasStraight(c); }
  return c;
}
fn indexedAlbedo(p: vec2i) -> vec4f {
  let raw = trailAlbedo(albedoTexel(p));
${withSprites ? `  if (batch.hasMaterialMap == 0u || (v_flags & RECORD_FLAG_RECOLOR_INDEX) == 0u) { return raw; }
  let rgba = vec4i(raw * 255.0 + 0.5);
  let color = vec4f(rgba) / 255.0;
  let code = (i32(textureLoad(materialMap, p, 0).b * 255.0 + 0.5) >> 1u) & 63;
  if (code == 0) { return color; }
  let entry = textureLoad(paletteLut, vec2i(code, i32(v_ramp)), 0);
  if (code < 32) { return vec4f(entry.rgb, color.a); }
  let trim = textureLoad(paletteLut, vec2i(35, i32(v_ramp)), 0);
  if (trim.a > 0.5) {
    let delta = vec3i(trim.rgb * 255.0 + 0.5) - vec3i(entry.rgb * 255.0 + 0.5);
    return vec4f(vec3f(clamp(rgba.rgb + delta, vec3i(0), vec3i(255))) / 255.0, color.a);
  }
  return color;` : `  return raw;`}
}
fn sampleAlbedo(uv: vec2f) -> vec4f {
  if (!fatOn) {
${withSprites ? `    if ((v_flags & RECORD_FLAG_RECOLOR_INDEX) != 0u) { return indexedAlbedo(vec2i(uv * vec2f(albedoSize()))); }` : ''}
    return trailAlbedo(albedoTexture(uv));
  }
  let hi = v_texelRect.zw;
  let edge = vec2f(hi) + 0.5;
  let shift = floor((uv - clamp(v_uv, v_uvClamp.xy, v_uvClamp.zw)) * vec2f(albedoSize()) + 0.5);
  fatAlbedoPix = clamp(clamp(v_texel, vec2f(0.5), edge) + shift, vec2f(0.5), edge);
  // A shift the clamp cut short rests on the edge texel's centre.
  fatAlbedoPix = mix(fatAlbedoPix, vec2f(0.5), vec2f(uv == v_uvClamp.xy));
  fatAlbedoPix = mix(fatAlbedoPix, edge, vec2f(uv == v_uvClamp.zw));
  let t = fatTaps(fatAlbedoPix, fatTexelFw);
  fatAlbedoTaps = t;
  let lo = vec2i(0);
  let origin = v_texelRect.xy;
  let b = vec2i(t.base);
  fatTap[0] = indexedAlbedo(origin + clamp(b, lo, hi));
  if (!fatSeam(t)) { return fatTap[0]; }
  fatTap[1] = indexedAlbedo(origin + clamp(b + vec2i(1, 0), lo, hi));
  fatTap[2] = indexedAlbedo(origin + clamp(b + vec2i(0, 1), lo, hi));
  fatTap[3] = indexedAlbedo(origin + clamp(b + vec2i(1, 1), lo, hi));
  let m = mix(
    mix(fatPremultiplied(fatTap[0]), fatPremultiplied(fatTap[1]), t.w.x),
    mix(fatPremultiplied(fatTap[2]), fatPremultiplied(fatTap[3]), t.w.x),
    t.w.y);
  if (m.a > 0.0) { return vec4f(m.rgb / m.a, m.a); }
  return vec4f(0.0);
}

fn emissionTexel(uv: vec2f) -> vec4f {
  return canvasStraight(textureSampleLevel(emissiveMap, albedoSampler, uv, 0.0));
}
fn sampleEmission(uv: vec2f, albedoAlpha: f32) -> vec4f {
  if (!fatOn || !fatSeam(fatAlbedoTaps) || v_gate == 0.0) { return emissionTexel(uv); }
  var sum = vec4f(0.0);
  for (var i = 0; i < 4; i++) {
    let coverage = fatTapWeight(fatAlbedoTaps, i) * fatTap[i].a;
    if (coverage == 0.0) { continue; }
    let local = clamp(fatAlbedoTaps.base + fatTapOffset(i), vec2f(0.0), vec2f(v_texelRect.zw));
    let tapUv = (vec2f(v_texelRect.xy) + local + 0.5) / vec2f(albedoSize());
    sum += coverage * fatPremultiplied(emissionTexel(tapUv));
  }
  // Output applies albedo alpha once.
  if (sum.a > 0.0) { return vec4f(sum.rgb / sum.a, sum.a / albedoAlpha); }
  return vec4f(0.0);
}

fn materialNear(value: f32, goal: f32) -> f32 {
  return 1.0 - step(0.45, abs(value - goal));
}

// 2.2 — world-locked footprint occlusion (R4: a housed light skips the
// samples still inside its own housing).
fn footprintBlocked(fromPoint: vec2f, toPoint: vec2f, fromH: f32, toH: f32, ownLandmark: u32, lightLandmark: u32, fixture: bool) -> f32 {
  let steps = f32(frame.marchSteps);
  let lightCell = vec2i(floor((toPoint - frame.footprintRect.xy) / frame.footprintRect.z));
  var housed = frame.marchSteps > 0 && lightCell.x >= 0 && lightCell.y >= 0
    && lightCell.x < frame.footprintSize.x && lightCell.y < frame.footprintSize.y
    && textureLoad(footprint, lightCell, 0).r * 255.0 > toH + 2.0;
  for (var k = 0; k < 8; k++) {
    if (k >= frame.marchSteps) { break; }
    let s = frame.marchSteps - k;
    let t = f32(s) / (steps + 1.0);
    let p = mix(fromPoint, toPoint, t);
    if (fixture && distance(p, toPoint) < 10.0) { continue; }
    let cell = vec2i(floor((p - frame.footprintRect.xy) / frame.footprintRect.z));
    var occupied = false;
    if (cell.x >= 0 && cell.y >= 0 && cell.x < frame.footprintSize.x && cell.y < frame.footprintSize.y) {
      let field = textureLoad(footprint, cell, 0).rg;
      let landmark = u32(field.g * 255.0 + 0.5);
      occupied = !(landmark != 0u && (landmark == ownLandmark || landmark == lightLandmark))
        && field.r * 255.0 > mix(fromH, toH, t) + 2.0;
    }
    if (housed) {
      housed = occupied;
      continue;
    }
    if (occupied) { return 1.0; }
  }
  return 0.0;
}

// GW-1 / GW-2 — the ground weather field (GroundWetShader.js).
${GROUND_WET_WGSL.replace('batch.terrainBatch != 0u', terrainBatch)}

fn applyMaterialWeather(color0: vec3f, material: f32, px: vec2f) -> vec3f {
  var color = color0;
  let rain = frame.weather.x;
  let wetness = materialWetness(material);
  let foliage = materialNear(material, 4.0);
  // 3.2 — darkening follows the accumulated surface wetness.
  var wet = max(rain, frame.wetness) * wetness;
  // GW-1 — on the terrain the field steps wet texels one ramp stop down and
  // keeps (1 - gw1) of the uniform darkening below.
  let groundWet = applyGroundWet(color, px);
  color = groundWet.rgb;
  wet *= groundWet.a;
  color *= mix(1.0, 0.80, wet);
  color = mix(color, color * vec3f(0.82, 0.94, 1.08), wet * 0.24);
  color = mix(color, color * vec3f(0.86, 0.94, 0.82), rain * foliage * 0.12);
  return color;
}

${withTerrain ? `fn puddleAt(cell: vec2i) -> f32 {
  if (cell.x < 0 || cell.y < 0 || cell.x >= i32(frame.puddleRect.z) || cell.y >= i32(frame.puddleRect.w)) { return 0.0; }
  let mask = puddleByte(cell);
  return select(0.0, 1.0, mask > 0.0 && mask >= 1.0 - frame.puddles);
}

// 5.2 — a puddle reflects the graded sky in stepped opaque courses on the
// ground's own 2x1 texel grid.
fn applyPuddle(color: vec3f, world: vec2f) -> vec3f {
  let local = world - frame.puddleRect.xy;
  let cell = vec2i(i32(floor(local.x * 0.5)), i32(floor(local.y)));
  if (puddleAt(cell) < 0.5) { return color; }
  let groundLuma = dot(color, GRADE_LUMA);
  let cap = min(0.56, groundLuma * 1.30 + 0.06);
  var body = frame.puddleSky[0].xyz;
  let bodyLuma = dot(body, GRADE_LUMA);
  if (bodyLuma > cap) { body *= cap / max(bodyLuma, 1e-4); }
  body = mix(body, color, 0.28);
  if (puddleAt(cell + vec2i(0, -1)) < 0.5) { return color * 0.64; }
  if (puddleAt(cell + vec2i(0, 1)) < 0.5) {
    let glint = fract(sin(dot(vec2f(cell), vec2f(12.9898, 78.233))) * 43758.5453);
    if (glint < 0.42) {
      var edge = frame.puddleSky[1].xyz;
      let edgeLuma = dot(edge, GRADE_LUMA);
      let edgeCap = min(0.62, cap + 0.06);
      if (edgeLuma > edgeCap) { edge *= edgeCap / max(edgeLuma, 1e-4); }
      return edge;
    }
  }
  let depth = puddleByte(cell) - (1.0 - frame.puddles);
  if (depth < 0.12) { return mix(body, color, 0.5); }
  return body;
}` : ''}

// W6.11 — GpuWorldRenderer GRASS_GUST_GLSL: a grass ramp's hazed stop 3
// steps to its hazed stop 4 where the gust field passes the texel's static
// order.
const GRASS_GUST_FROM = ${grassGustRgb(0)};
const GRASS_GUST_TO = ${grassGustRgb(1)};
${withTerrain ? `fn applyGrassGust(color: vec3f, world: vec2f) -> vec3f {
  if (frame.grassGust <= 0.0 || color.g <= color.b) { return color; }
  var k = -1;
  for (var i = 0; i < ${GRASS_GUST_STOPS.length}; i++) {
    if (sameColour(color, GRASS_GUST_FROM[i])) { k = i; break; }
  }
  if (k < 0) { return color; }
  let texel = vec2f(floor(world.x * 0.5), floor(world.y));
  let gust = seaGustIntAt(vec2f(texel.x * 2.0, texel.y));
  if (gust <= 0.0) { return color; }
  let it = vec2i(floor(texel));
  let ru16 = vec2i(i32(((u32(it.x + 192311) % 384u) * 65536u) / 384u), ((it.y + 173) & 255) * 256);
  let rInt = cloudTileBilinear16(ru16);
  let bInt = i32(floor(waterBayer4(texel) * 16.0 + 0.5)) * 1044480;
  let orderInt = (rInt + bInt) / 2;
  let gustInt = i32(floor(gust * 16711680.0 + 0.5));
  let threshInt = min(${Math.round(GRASS_GUST_ORDER_CAP * 16711680)}, ${Math.round(GRASS_GUST_ORDER_BASE * 16711680)} + (gustInt / 1000) * ${Math.round(GRASS_GUST_ORDER_GAIN * 1000)} + ((gustInt % 1000) * ${Math.round(GRASS_GUST_ORDER_GAIN * 1000)}) / 1000);
  if (orderInt >= threshInt) { return color; }
  return GRASS_GUST_TO[k];
}

// The terrain record's local texels are world pixels from the bake origin.
// A wet cell may still contain a painted foam texel at the dithered edge.
fn wetSandColour(color: vec3f) -> bool { return sameColour(color, WET_SAND) || sameColour(color, WET_SAND_DARK); }
// NE v0.67.1 F — dry beach sand on terrainBatch (GLSL twin).
fn isDrySand(color: vec3f, material: f32, world: vec2f) -> bool {
  if (wetSandColour(color)) { return false; }
  if (materialNear(material, 1.0) > 0.5 || materialNear(material, 2.0) > 0.5 || materialNear(material, 7.0) > 0.5) { return false; }
  if (color.r < color.g || color.r <= color.b + 0.08) { return false; }
  var sd: f32;
  var flags: u32;
  let hasCoast = coastFieldAt(world, &sd, &flags);
  if (hasCoast && (sd > 0.0 || sd < -0.75)) { return false; }
  if (materialNear(material, 4.0) > 0.5) { return true; }
  return hasCoast && color.r > color.b + 0.12 && dot(color, GRADE_LUMA) > 0.45;
}
fn wetSandMaterial(block: vec4f, texel: vec2i) -> f32 {
  let quadrant = u32(((texel.x >> 1u) & 1) + (texel.y & 2));
  if ((u32(block.g * 255.0 + 0.5) & (1u << quadrant)) != 0u) { return floor(block.b * 255.0 + 0.5); }
  return select(v_material, floor(block.r * 255.0 + 0.5), block.a > 0.0);
}

// 4.6 — a terrain pixel a world-texel seam crosses on a flight frame: the
// per-cell surface chain runs on each tap's own authored texel at that
// texel's world point, blended by coverage.
fn fatTerrainSurface(centerBlock: vec4f, material: ptr<function, f32>, waterHue: ptr<function, bool>, seaPath: ptr<function, bool>) -> vec3f {
  let t = fatAlbedoTaps;
  let worldPerTexel = fatWorldFw / fatTexelFw;
  let weather = frame.weather.x > 0.001 || frame.wetness > 0.001;
  let centerBlockPos = vec2i(fatAlbedoPix) / 4;
  let baseMaterial = *material;
  var anyWater = false;
  var surface = vec3f(0.0);
  var sandKeyed = vec3f(0.0);
  var before = vec4f(0.0);
  var dominant = -1.0;
  var dominantPath = false;
  var dominantOpen = false;
  var dominantGlow = false;
  var dominantTake = 0.0;
  for (var i = 0; i < 4; i++) {
    let w = fatTapWeight(t, i) * fatTap[i].a;
    if (w <= 0.0) { continue; }
    let world = v_world + (t.base + fatTapOffset(i) + 0.5 - fatAlbedoPix) * worldPerTexel;
    var c = fatTap[i].rgb;
    var gone = false;
    c = mirrorStormColour(c, world, &gone);
    surfGlowTexel = false;
    if (frame.waterFx.w > 0.0) { c = applyCoastSwash(c, world); }
    let texel = vec2i(t.base + fatTapOffset(i));
    let crossesBlock = any(texel / 4 != centerBlockPos);
    var tapMaterial = baseMaterial;
    if ((centerBlock.g > 0.0 || crossesBlock) && wetSandColour(c) && batch.hasMaterialMap != 0u) {
      var block = centerBlock;
      if (crossesBlock) { block = textureLoad(materialMap, texel / 4, 0); }
      tapMaterial = wetSandMaterial(block, texel);
    }
    let tapWater = materialNear(tapMaterial, 8.0) > 0.5 || gone;
    anyWater = anyWater || tapWater;
    if (!tapWater) { c = applyGrassGust(c, world); }
    if (weather && !tapWater) { c = applyMaterialWeather(c, tapMaterial, world); }
    before += vec4f(c, 1.0) * w;
    var tapPath = false;
    seaOpenWater = false;
    seaSkyTake = 0.0;
    if (tapWater) { c = applyWaterState(c, world, &tapPath); }
    if (w > dominant) {
      dominant = w;
      *material = tapMaterial;
      dominantPath = tapPath;
      dominantOpen = seaOpenWater;
      dominantGlow = surfGlowTexel;
      dominantTake = seaSkyTake;
    }
    // Key the sand separately so the other taps retain their original coverage and rounding.
    if (tapMaterial != baseMaterial) { sandKeyed += applyAuthoredSunBand(c, tapMaterial) * w; }
    else { surface += c * w; }
  }
  seaOpenWater = dominantOpen;
  surfGlowTexel = dominantGlow;
  seaSkyTake = dominantTake;
  *seaPath = dominantPath;
  let pre = before.rgb / max(before.a, 1e-6);
  *waterHue = anyWater && !(pre.b < pre.r + 0.02 || pre.g < pre.r);
  if (before.a > 0.0) { return applyAuthoredSunBand(surface / before.a, baseMaterial) + sandKeyed / before.a; }
  return pre;
}` : ''}
${kind === 'generic' ? SUN_SHADE_WGSL : SUN_SHADE_WGSL.replace('bool(batch.terrainBatch)', String(kind === 'terrain'))}
fn applyAuthoredSunBand(color: vec3f, material: f32) -> vec3f {
  var response = 0.36;
  response = mix(response, 0.62, materialNear(material, 1.0));
  response = mix(response, 0.48, materialNear(material, 2.0));
  response = mix(response, 0.82, materialNear(material, 3.0));
  response = mix(response, 0.56, materialNear(material, 4.0));
  response = mix(response, 0.42, materialNear(material, 5.0));
  response = mix(response, 0.58, materialNear(material, 7.0));
  response = mix(response, 0.24, materialNear(material, 8.0));
  let keyFacing = clamp(0.5 + (-frame.sun.x - frame.sun.y) * 0.25, 0.0, 1.0);
  let rawBand = 0.84 + response * (0.12 + keyFacing * 0.12);
  // Clear daylight retires the 0.86 penalty on land/fabric/unlit (base 1.0)
  // and gives high-response stone/metal a crisp sunlit step (1.08); pre-dawn,
  // blue-hour and night (sunBand <= 0.35) keep the base curve untouched.
  // Water (material 8) keeps its authored 0.86 until SEA-1 fades it.
  let isWater = materialNear(material, 8.0);
  let baseQuant = select(1.0, 0.86, rawBand < 0.93);
  let sunnyQuant = select(select(1.0, 1.08, response >= 0.60 && rawBand >= 0.95), 0.86, isWater > 0.5);
  let sunBandW = clamp(frame.sun.w, 0.0, 1.0);
  var quantized = mix(baseQuant, sunnyQuant, smoothstep(0.35, 0.85, sunBandW));
  // SEA-1 — water's dim fades out with the look (sunlit water lifts instead).
  if (frame.cloud.w > 0.0) { quantized = mix(quantized, 1.0, materialNear(material, 8.0) * frame.cloud.w); }
  return color * mix(1.0, quantized, sunBandW);
}

// 2.9 — one light's water column at the art cell: how many water stops the
// texel is lifted (0 = no column texel, 1..5).
${withTerrain ? `fn columnLift(cell: vec2f, footX: f32, along: f32, reach: f32, energy: f32, halfNear: f32, tick: f32) -> f32 {
  if (along < 0.0 || along >= reach) { return 0.0; }
  let t = along / reach;
  let row = vec2f(cell.y, floor(footX));
  let hold = ${WATER_COLUMN_ROW_HOLD.toFixed(1)};
  let life = floor((tick + floor(waterHash12(row + vec2f(3.0, 17.0)) * hold)) / hold);
  let present = mix(${WATER_COLUMN_ROW_NEAR.toFixed(2)}, ${WATER_COLUMN_ROW_FAR.toFixed(2)}, t);
  if (waterHash12(row + vec2f(life * 7.0 + 11.0, life * 3.0 + 29.0)) >= present) { return 0.0; }
  let dx = cell.x - floor(footX) - floor(1.5 * sin(cell.y * 0.7 + tick));
  let halfWidth = floor(mix(halfNear, 1.0, t) + 0.5);
  let lo = -max(0.0, halfWidth + floor(waterHash12(row + vec2f(life * 5.0 + 41.0, 13.0)) * 3.0) - 1.0);
  let hi = max(0.0, halfWidth + floor(waterHash12(row + vec2f(life * 13.0 + 47.0, 19.0)) * 3.0) - 1.0);
  if (dx < lo || dx > hi) { return 0.0; }
  let spark = waterHash12(row + vec2f(life * 17.0 + 61.0, 23.0));
  if (hi - lo >= 4.0 && spark < 0.55 && dx == select(hi - 1.0, lo + 1.0, spark < 0.275)) { return 0.0; }
  let q = mix(0.8, 0.3, t) * energy + (waterHash12(row + vec2f(life * 19.0 + 71.0, 31.0)) - 0.5) * 0.3;
  var lift = step(0.12, q) * (1.0 + step(0.35, q) + step(0.75, q) + step(1.15, q));
  if (lift < 0.5) { return 0.0; }
  if (hi > lo && (dx == lo || dx == hi)) { return lift - 1.0; }
  if (abs(dx - 0.5 * (lo + hi)) < 0.75) { lift += 1.0; }
  if (t < 0.5 && waterHash12(row + vec2f(life * 11.0 + 53.0, 7.0)) < ${WATER_COLUMN_GLINT.toFixed(2)}) { lift += 1.0; }
  return min(lift, 5.0);
}

// 2.9 — the luma lift stops above the local water stop on the water ramp.
fn columnRampLuma(stop: i32, lift: f32) -> f32 {
  let i = stop - i32(lift + 0.5);
  var c = WATER_FOAM_CREST;
  if (i >= 0) {
    c = waterStopRgb(i);
  } else if (i == -1) {
    c = WATER_FOAM;
  }
  return dot(c, GRADE_LUMA);
}` : ''}

// What the surface half of main() hands the light half.
struct SurfaceSample {
  uv: vec2f,
  uvStepX: f32,
  reflectRecord: bool,
  albedo: vec4f,
  alpha: f32,
  material: f32,
  emissive: f32,
  emissionColor: vec3f,
  geometry: vec4f,
  surfaceCoded: bool,
  elevation: f32,
  color: vec3f,
  waterMaterial: bool,
  skyCourse: i32,
  poolAlbedo: vec3f,
  emitterWeight: f32,
  nightCarry: f32,
  receiverLuma: f32,
}

// LA-7 — sea fret (GLSL \`seaFretAlpha\`): a fog-bank record's own alpha is
// the banks' share over land; over water (coast flag \`water\`, or any cell
// off the map grid; never a covered cell) and off the coast lattice (or with
// the field absent) the bank keeps its full alpha.
fn seaFretAlpha(world: vec2f, landShare: f32) -> f32 {
  var sd = 0.0;
  var flags = 0u;
  if (!coastFieldAt(world, &sd, &flags)) { return 1.0; }
  if ((flags & ${COAST_FIELD_FLAGS.covered}u) != 0u) { return landShare; }
  let tile = vec2f(world.y / ${TILE_HEIGHT.toFixed(1)} + world.x / ${TILE_WIDTH.toFixed(1)}, world.y / ${TILE_HEIGHT.toFixed(1)} - world.x / ${TILE_WIDTH.toFixed(1)});
  let offMap = any(tile < vec2f(-0.5)) || any(tile > vec2f(${(MAP_SIZE - 0.5).toFixed(1)}));
  if ((flags & ${COAST_FIELD_FLAGS.water}u) != 0u || offMap) { return 1.0; }
  return landShare;
}

// Phase 2 (2.1) — whether a reflect record's texel lies over the open sea
// outside the map diamond (GLSL twin: SCENE_FRAGMENT reflectOverOpenSea;
// Canvas: HarborHulls hullReflectionGate). Same expression, same constants:
// off the coast lattice, or a cell with neither the water nor the wet-sand
// flag past CoastBake's outer split (u or v < -0.5, or > MAP_SIZE - 0.44).
${withSprites ? `fn reflectOverOpenSea(world: vec2f, inField: bool, flags: u32) -> bool {
  if (frame.coastRect.z <= 0.0 || world.y < OPEN_SEA_HORIZON_Y) { return false; }
  if (!inField) { return true; }
  if ((flags & ${COAST_FIELD_FLAGS.water | COAST_FIELD_FLAGS.wetSand}u) != 0u) { return false; }
  let c = floor((world - frame.coastRect.xy) * 0.5) * 2.0 + frame.coastRect.xy + 1.0;
  let u = c.y / ${TILE_HEIGHT.toFixed(1)} + c.x / ${TILE_WIDTH.toFixed(1)};
  let v = c.y / ${TILE_HEIGHT.toFixed(1)} - c.x / ${TILE_WIDTH.toFixed(1)};
  return min(u, v) < -0.5 || max(u, v) > ${(MAP_SIZE - 0.44).toFixed(2)};
}` : ''}

// main() up to the receiver knee's floor: the sampled, weathered, water-state
// and graded surface.
${cleanBed && withSprites ? `fn planarOwns(world: vec2f) -> bool {
  let p = vec2i(floor(world - frame.planarRect.xy));
  return (frame.frontier.x & 1u) != 0u && all(p >= vec2i(0)) && all(p < vec2i(frame.planarRect.zw)) && textureLoad(motifs, p, 0).r > 0.0;
}` : ''}
// x is absolute surface height. y identifies a visible wall (1) or pool (2).
// Along an orthographic view ray both plan coordinates advance by H / 32.
var<private> terraceHit: vec2f;
${withTerrain ? `fn terrainHit(world: vec2f) -> vec2f {
  let uv0 = vec2f(world.y * 2.0 + world.x, world.y * 2.0 - world.x) / 64.0;
${sceneOptions.terrainMask ? `  let q = vec2i(floor(uv0 + 0.5));
  if (all(q >= vec2i(0)) && all(q < vec2i(40))) {
    let c = q * 16 / 40;
    let b = u32(c.x + 16 * c.y);
    let word = batch.terrainMask[b >> 7u][(b >> 5u) & 3u];
    if ((word & (1u << (b & 31u))) == 0u) { return vec2f(0.0); }
  }
` : ''}  let lo = vec2i(floor(uv0 + 0.5 + f32(batch.surfaceOffset.x) / 32.0));
  let hi = vec2i(floor(uv0 + 0.5 + f32(batch.surfaceOffset.y) / 32.0));
  var best = vec2f(-2048.0, 0.0);
  for (var j = lo.y; j <= hi.y; j++) {
    for (var i = lo.x; i <= hi.x; i++) {
      let cell = vec2i(i,j);
      if (any(cell < vec2i(0)) || any(cell >= vec2i(textureDimensions(occluderMap)))) { continue; }
      let raw = round(textureLoad(occluderMap, cell, 0) * 255.0);
      let local = uv0 - vec2f(cell) + 0.5;
      let plane = select(vec3f(0.0), raw.rgb - 128.0, raw.a > 0.0);
      let top = (plane.x + dot(plane.yz, local)) / (1.0 - (plane.y + plane.z) / 32.0);
      let front = (1.0 - max(local.x, local.y)) * 32.0;
      let h = min(top, front);
      if (h > best.x && h >= -min(local.x, local.y) * 32.0 && (h >= -1.0 || h == top)) {
        best = vec2f(h, select(select(0.0, 2.0, raw.a == 2.0), 1.0, h < top && raw.a > 0.0 && top > 0.0));
      }
    }
  }
  return select(best, vec2f(0.0), best.x == -2048.0);
}` : ''}
fn sceneSurface() -> SurfaceSample {
  // V9 — sample inside the record's own source rect.
  var uv = clamp(v_uv, v_uvClamp.xy, v_uvClamp.zw);
  // 2.1 — one source texel along world +x, before any non-uniform branch.
  let uvStepX = select(1.0, -1.0, dpdx(v_uv.x) < 0.0) / f32(albedoSize().x);
  // 4.6 — flight-frame footprints, in uniform control flow.
  fatTexelFw = max(fwidth(v_texel), vec2f(1e-5));
  fatWorldFw = max(fwidth(v_world), vec2f(1e-5));
  fatOn = batch.fatPixels != 0u && (v_flags & RECORD_FLAG_FAT_OPT_OUT) == 0u;
  terraceHit = vec2f(0.0);
${withTerrain ? `  if (${terrainBatch} && batch.hasOccluderMap != 0u) {
    terraceHit = terrainHit(floor(v_world) + 0.5);
    if (terraceHit.y == 1.0) { fatOn = false; }
  }` : ''}
  // 3.8 / 3.11 — reflect records.
${withSprites ? `  let reflectRecord = (v_flags & RECORD_FLAG_REFLECT) != 0u;
  var reflectRow = 0.0;
  var reflectSd = 0.0;
  var rowKeep = 1.0;
  var reflectOpen = false;
  if (reflectRecord) {
    ${cleanBed ? 'if (planarOwns(v_world)) { discard; }' : ''}
    reflectRow = floor(v_world.y - v_reflect.x);
    var reflectTaps = FatTaps(vec2f(0.0, reflectRow), vec2f(0.0));
    if (fatOn) { reflectTaps = fatTaps(v_world - vec2f(0.0, v_reflect.x), fatWorldFw); }
    rowKeep = mix(step(glslMod(reflectTaps.base.y, 5.0), 3.5), step(glslMod(reflectTaps.base.y + 1.0, 5.0), 3.5), reflectTaps.w.y);
    if (rowKeep <= 0.0) { discard; }
    var reflectFlags = 0u;
    let reflectInField = coastFieldAt(v_world, &reflectSd, &reflectFlags);
    // Phase 2 (2.1) — past the outer shelf the hull reflects on the open sea.
    reflectOpen = reflectOverOpenSea(v_world, reflectInField, reflectFlags);
    if (!reflectOpen && (!reflectInField || (reflectFlags & 4u) == 0u)) { discard; }
    let tick = select(floor(frame.timeMs * 0.004 * frame.motionScale), 0.0, frame.motionScale <= 0.0);
    let ripple = clamp(floor(1.5 * sin(reflectRow * 0.9 + tick * 0.7)), -1.0, 1.0);
    uv.x = clamp(uv.x + ripple * uvStepX, v_uvClamp.x, v_uvClamp.z);
  }
  // 2.9 (WS) — a building or tree ground cast over painted water.
  var castOnWater = false;
  if ((v_flags & RECORD_FLAG_GROUND_CAST) != 0u) {
    var castSd = 0.0;
    var castFlags = 0u;
    castOnWater = coastFieldAt(v_world, &castSd, &castFlags)
      && (castFlags & ${COAST_FIELD_FLAGS.water}u) != 0u
      && (castFlags & ${COAST_FIELD_FLAGS.covered}u) == 0u;
    if (castOnWater) {
      let castRow = floor(v_world.y);
      let castTick = floor(frame.timeMs * ${WATER_COLUMN_TICK_RATE} * frame.waterFx.x);
      var castTaps = FatTaps(vec2f(0.0, castRow), vec2f(0.0));
      if (fatOn) { castTaps = fatTaps(v_world, fatWorldFw); }
      rowKeep = mix(step(glslMod(castTaps.base.y + castTick, 3.0), 1.5), step(glslMod(castTaps.base.y + 1.0 + castTick, 3.0), 1.5), castTaps.w.y);
      if (rowKeep <= 0.0) { discard; }
      let castWobble = floor(1.5 * sin(castRow * 0.7 + castTick));
      uv.x = clamp(uv.x - castWobble * uvStepX, v_uvClamp.x, v_uvClamp.z);
    }
  }` : `  let reflectRecord = false;
  let rowKeep = 1.0;
  let castOnWater = false;`}
${withTerrain ? `  if (${terrainBatch} && terraceHit.y == 0.0 && frame.waterFx.x > 0.0) { uv = reflectionRippleUv(uv, uvStepX); }` : ''}
  ${capture ? 'captureCastOnWater = castOnWater;' : ''}
  var albedoRgba = sampleAlbedo(uv);
  var recordAlpha = v_alpha;
  if ((v_flags & RECORD_FLAG_SEA_FRET) != 0u) { recordAlpha = seaFretAlpha(v_world, v_alpha); }
  var alpha = albedoRgba.a * recordAlpha * rowKeep * select(1.0, ${GROUND_CAST_WATER_SHARE.toFixed(2)}, castOnWater);
  if (alpha < 0.01) { discard; }
${withSprites ? `  if (reflectRecord) {
    let course = clamp(floor(reflectRow / max(1.0, v_reflect.y) * 3.0 + bayer4(floor(v_world)) - 0.5), 0.0, 2.0);
    alpha *= select(select(0.16, 0.28, course < 1.5), 0.42, course < 0.5);
    let reflectCell = floor(v_world);
    var reflectStop = waterStopRgb(waterStopForSd(reflectSd));
    if (reflectOpen) { reflectStop = seaStopRgb(openSeaStop(openSeaDepth(reflectCell), waterBayer4(reflectCell))); }
    albedoRgba = vec4f(mix(albedoRgba.rgb, reflectStop, 0.38), albedoRgba.a);
  }` : ''}
  var sidecar = vec4f(0.0);
${withSprites ? `  let recolorRecord = (v_flags & RECORD_FLAG_RECOLOR_INDEX) != 0u;` : `  let recolorRecord = false;`}
  if (batch.hasMaterialMap != 0u && !(reflectRecord && recolorRecord)) { sidecar = textureSampleLevel(materialMap, albedoSampler, uv, 0.0); }
  let packedMap = (v_flags & RECORD_FLAG_PACKED_GEOMETRY) != 0u;
  let materialId = floor(sidecar.r * 255.0 + 0.5);
  var material = select(v_material, materialId, sidecar.a > 0.0 && !(packedMap && materialId > 254.5));
${withTerrain ? `  if (terraceHit.y == 1.0) { material = 1.0; }
  if (terraceHit.y == 2.0) { material = 8.0; }` : ''}
  var emissive = v_emissive;
  var emissionColor = albedoRgba.rgb;
  var unlitPane = false;
  if (batch.hasEmissiveMap != 0u) {
    let authoredEmission = sampleEmission(uv, albedoRgba.a);
    // The emissive channel owns both hue (RGB) and contribution (A).
    emissionColor = authoredEmission.rgb;
    // A garment slot an authored turn moved (LUT alpha 254) glows in its new hue.
${withSprites ? `    if (recolorRecord && batch.hasMaterialMap != 0u) {
      let code = (i32(textureLoad(materialMap, vec2i(uv * vec2f(albedoSize())), 0).b * 255.0 + 0.5) >> 1u) & 63;
      if (code > 0 && code < 32) {
        let entry = textureLoad(paletteLut, vec2i(code, i32(v_ramp)), 0);
        if (entry.a < 0.999) { emissionColor = entry.rgb; }
      }
    }` : ''}
    unlitPane = authoredEmission.a > 0.0 && v_gate == 0.0 && v_emissive == 0.0;
    emissive = authoredEmission.a * 2.0 * clamp(v_gate, 0.0, 1.0);
  } else if (batch.hasMaterialMap != 0u) {
    unlitPane = !packedMap && sidecar.b > 0.5 && v_gate == 0.0 && v_emissive == 0.0;
    // A material map without an authored emissive channel is non-emissive.
    emissionColor = vec3f(0.0);
    emissive = 0.0;
  }
  // 3.1 — the reviewed emissive-core share.
  emissive *= frame.coreEnergy;
  var geometry = vec4f(0.0);
  if (packedMap) {
    let strength = select(sidecar.b, f32(u32(sidecar.b * 255.0 + 0.5) & 1u), recolorRecord);
    if (frame.packedGeometry != 0u && strength > 0.0) { geometry = vec4f(sidecar.g, strength, 0.0, 1.0); }
  } else if (batch.hasOccluderMap != 0u && ${kind === 'generic' ? 'batch.terrainBatch == 0u' : kind !== 'terrain'}) {
    geometry = textureSampleLevel(occluderMap, albedoSampler, uv, 0.0);
  }
  // 2.3 — a surface-coded landmark carries its true height in R.
  let surfaceCoded = geometry.a > 0.0 && (v_flags & RECORD_FLAG_SURFACE_CODE) != 0u;
  var elevation = v_elevation;
  if (geometry.a > 0.0) { elevation = select(geometry.r, min(1.0, geometry.r * 255.0 / 128.0), surfaceCoded); }
  let px = nativePixel(vec2f(glFragCoord.x, frame.resolution.y - glFragCoord.y));
  var color = albedoRgba.rgb;
  if (frame.frontier.w != 0u && frame.motionScale > 0.0 && (material == 4.0 || material == 5.0)) {
    let gust = seaGustIntAt(floor(v_world));
    if (gust > 0.4 && bayer4(floor(v_world)) < gust * 0.25) { color *= 1.0625; }
  }
  var waterMaterial = false;
  var seaPath = false;
  var waterHue = false;
${withTerrain ? `  if (${terrainBatch} && fatOn && fatSeam(fatAlbedoTaps)) {
    // 4.6 — a seam pixel on a flight frame runs the chain below per tap.
    color = fatTerrainSurface(sidecar, &material, &waterHue, &seaPath);
    waterMaterial = materialNear(material, 8.0) > 0.5;
  } else` : ''}
  {
    // 3.7 — a mirror texel the rain gave back to the water is water.
    var mirrorGone = false;
    color = mirrorStormColour(color, v_world, &mirrorGone);
${withTerrain ? `    // 3.6 — the swash laps the baked shore before any weather darkening.
    if (${terrainBatch} && terraceHit.y == 0.0 && frame.waterFx.w > 0.0) { color = applyCoastSwash(color, v_world); }
    if (${terrainBatch} && sidecar.g > 0.0 && wetSandColour(color)) { material = wetSandMaterial(sidecar, vec2i(v_texel)); }` : ''}
    waterMaterial = materialNear(material, 8.0) > 0.5 || mirrorGone;
${withTerrain ? `    // W6.11 — the grass gust course steps the authored albedo first.
    if (${terrainBatch} && !waterMaterial) { color = applyGrassGust(color, v_world); }` : ''}
    if (!waterMaterial && (frame.weather.x > 0.001 || frame.wetness > 0.001)) { color = applyMaterialWeather(color, material, v_world); }
    waterHue = waterMaterial && !(color.b < color.r + 0.02 || color.g < color.r);
    if (waterMaterial) { color = applyWaterState(color, v_world, &seaPath); }
    color = applyAuthoredSunBand(color, material);
  }
  // SD-2 — a receiver steps down under the sun's shade, before the grade; a
  // sun trail the field already covers is not drawn.
  var sunBase = color;
  var shadeStep = 1.0;
  if (frame.shadeRect.w > 0.0 && batch.additive == 0u) {
    if (sunTrailHidden()) { discard; }
    shadeStep = sunShadeStep(geometry, surfaceCoded, select(0.0, clamp(emissive, 0.0, 1.0), batch.hasEmissiveMap != 0u));
    color *= shadeStep;
    // SD-3 — then the sun lifts what it reaches (frame.shade.y 0 = off;
    // water is SEA-1's).
    sunBase = color;
    if (frame.shade.y > 0.0 && !waterMaterial) { color = sunLift(color, ${terrainBatch} && v_receiver.x < -0.5, frame.shade.y, select(0.0, clamp(emissive, 0.0, 1.0), batch.hasEmissiveMap != 0u)); }
  }
  // 1.2 — the pools light the ungraded surface.
  // SD-3 — the pools light the unlifted surface (the sun's lift is not lamp light).
  let poolAlbedo = sunBase;
  // 1.1 — C2 time-of-day and weather grade.
  // SD-3 — a lifted texel is held under the candle after the grade too.
  let sunLifted = any(color != sunBase);
${withTerrain ? `  // NE v0.67.1 F — unlit dry sand dims at night while lit lamp pools retain full poolAlbedo.
  if (${terrainBatch} && !waterMaterial && frame.waterMood.x > 0.0 && isDrySand(color, material, v_world)) {
    color *= mix(1.0, ${DRY_SAND_NIGHT_SCALE.toFixed(2)}, frame.waterMood.x);
  }` : ''}
  let face = i32(floor(geometry.b * 255.0 / 64.0));
  // The furnace mouth emits its own light, independent of wall orientation.
  let faced = surfaceCoded && (v_flags & RECORD_FLAG_FACE_GRADE) != 0u && !reflectRecord
      && material != ${MATERIAL_CLASS_IDS.fire}.0;
  var k = NO_FACE;
  if (faced) { k = frame.faceKey[face]; }
  else if (${terrainBatch} && !waterMaterial && frame.shadeRect.w > 0.0) {
    k = select(frame.faceKey.x, frame.faceExtra.x, sunVerdict == 2.0);
  }
  var refN: vec3f;
  let snow = frame.snowLit > 0.0 && !waterMaterial && batch.additive == 0u && isSnowAlbedo(albedoRgba.rgb);
  color = applyTimeGradeFaced(color, batch.additive == 0u, k, snow, &refN);
  if (sunLifted) {
    var baseRef: vec3f;
    color = sunLiftGraded(color, applyTimeGradeFaced(sunBase, true, k, snow, &baseRef));
  }
${withSprites ? `  if (v_identity.x != 0u && v_receiver.x > -0.5 && !reflectRecord) { color = bodyNightHue(color, sunBase, frame.waterMood.x); }
  if (faced && (v_flags & RECORD_FLAG_GOLDEN_RIM) != 0u && frame.faceExtra.z > 0.0 && (face == 1 || face == 3) && albedoRgba.a >= 0.5) {
    let delta = 1.0 / vec2f(albedoSize());
    let left = clamp(uv - vec2f(delta.x, 0.0), v_uvClamp.xy, v_uvClamp.zw);
    let top = clamp(uv - vec2f(0.0, delta.y), v_uvClamp.xy, v_uvClamp.zw);
    if (albedoTexture(left).a < 0.5 || albedoTexture(top).a < 0.5) {
      let r = frame.faceExtra.z;
      let hue = frame.gradeHighlight / dot(frame.gradeHighlight, GRADE_LUMA);
      color = faceGuard(color * (1.0 + 0.30 * r) * mix(vec3f(1.0), hue, 0.5 * r), refN);
    }
  }
  if (!recolorRecord && !reflectRecord && v_identity.z > 0u && frame.faceExtra.w > 0.0
      && floor(v_texel.y) < f32(v_identity.z) && (!surfaceCoded || face != 2)) {
    let hue = ALPENGLOW_TINT / dot(ALPENGLOW_TINT, GRADE_LUMA);
    color = faceGuard(color * mix(vec3f(1.0), hue * ALPENGLOW_GAIN, frame.faceExtra.w * ALPENGLOW_SHARE), refN);
  }
  if (faced && face == 1 && unlitPane && frame.skyNear.w > 0.0) {
    color = faceGuard(mix(color, frame.skyFar.rgb, 0.42 * frame.skyNear.w), refN);
  }` : ''}
  // V6 — graded water stays quiet; the 3.2 path is held at HSL L <= 0.70.
  var skyCourse = 3;
  var sd: f32;
  var flags: u32;
  if (waterMaterial && frame.skyFar.w > 0.0 && ${terrainBatch} && coastFieldAt(v_world, &sd, &flags)
      && (flags & ${COAST_FIELD_FLAGS.sea}u) != 0u) {
    skyCourse = fresnelCourse(floor(v_world));
  }
  if (waterHue) {
    if (seaPath) {
      // NE P3.3b — lift lit moon-path stops out of the night grade like emitters:
      // the ungraded stop is a named seaPath colour, kept silver under V6 and seaPathCap.
      if (frame.glint.z > 2.5 && frame.waterMood.x > 0.0) {
        color = capSaturation(mix(color, poolAlbedo * MOON_PATH_SILVER_TINT, MOON_PATH_UNGRADE_MIX * frame.waterMood.x), waterMaxSat());
      }
      color = seaPathCap(color);
    } else {
      color = capSaturation(applyWaterSky(color, skyCourse), waterMaxSat());
      // SEA-2 / SEA-3 — open water's share of the cool sky (applyWaterState).
      if (skyCourse == 3 && seaSkyTake > 0.0) { color = capSaturation(seaSkyHue(color, frame.waterSky.rgb, seaSkyTake), waterMaxSat()); }
    }
  }
  // BI-8 — the summer surf glow over the graded crest (albedo only).
${withTerrain ? '  if (surfGlowTexel) { color = mix(color, SURF_GLOW, frame.surfGlow); }' : ''}
  // GW-1 — wet paving tops take one course of the graded sky.
  if (terraceHit.y != 1.0) { color = applyWetSheen(color, v_world); }
${withTerrain ? `  // 5.2 — puddles take the graded sky over the graded street.
  if (terraceHit.y != 1.0 && batch.puddleGround != 0u && frame.puddles > 0.0) { color = applyPuddle(color, v_world); }` : ''}
  color = applyGradeVignette(color, px, frame.nativeResolution);
  // 1.3 / NE P1.3 — emitters keep their own light, and at night lift off dark
  // slate glass albedo toward their authored emissive colour (day stays identical).
  let emitterWeight = select(0.0, clamp(emissive, 0.0, 1.0), batch.hasEmissiveMap != 0u);
  let nightCarry = clamp((frame.poolGain - 0.15) / 1.05, 0.0, 1.0);
  let emitterBase = max(poolAlbedo, emissionColor * (clamp(0.5 + 0.5 * emissive, 0.0, 1.0) * nightCarry));
  color = mix(color, emitterBase, emitterWeight);
  var s: SurfaceSample;
  s.uv = uv;
  s.uvStepX = uvStepX;
  s.reflectRecord = reflectRecord;
  s.albedo = albedoRgba;
  s.alpha = alpha;
  s.material = material;
  s.emissive = emissive;
  s.emissionColor = emissionColor;
  s.geometry = geometry;
  s.surfaceCoded = surfaceCoded;
  s.elevation = elevation;
  s.color = color;
  s.waterMaterial = waterMaterial;
  s.skyCourse = skyCourse;
  s.poolAlbedo = poolAlbedo;
  s.emitterWeight = emitterWeight;
  s.nightCarry = nightCarry;
  // V5 — the receiver knee's floor: the graded value before any local light.
  s.receiverLuma = dot(color, GRADE_LUMA);
  return s;
}

// The GLSL's texelFetch(u_lightData, ivec2(i, row), 0): the same floats, from
// the light-record storage buffer (common.js).
fn lightRecord(i: i32, row: i32) -> vec4f {
  return lightData[row * ${MAX_LIGHT_RECORDS} + i];
}

// v0.74 — shared surface-v1 oct64 normal decoder and guarded sampler used by
// both sceneLight (local and directional relief) and SURFACE_DEPTH_WGSL (H16 depth).
${withSprites ? `fn oct64Normal(id: u32) -> vec3f {
  let p = vec2f(f32(id & 7u), f32(id >> 3u)) * (2.0 / 7.0) - 1.0;
  let z = 1.0 - abs(p.x) - abs(p.y);
  let folded = (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  return normalize(vec3f(select(p, folded, z < 0.0), z));
}

struct SurfaceV1Sample {
  heightPx: f32,
  normal: vec3f,
  ao: f32,
  curvature: u32,
  protectInk: bool,
  valid: bool,
}

fn sampleSurfaceV1(uv: vec2f) -> SurfaceV1Sample {
  let empty = SurfaceV1Sample(0.0, vec3f(0.0, 0.0, 1.0), 0.0, 0u, false, false);
  if ((v_flags & RECORD_FLAG_SURFACE_DEPTH) == 0u || (frame.frontier.x & 4u) == 0u) { return empty; }
  let origin = select(vec2i(0), v_texelRect.xy, batch.albedoPaged != 0u);
  let coord = vec2i(uv * batch.albedoSize) - origin + batch.surfaceOffset;
  let dims = vec2i(textureDimensions(motifs));
  if (any(coord < vec2i(0)) || any(coord >= dims)) { return empty; }
  let raw = vec4u(round(textureLoad(motifs, coord, 0) * 255.0));
  if ((raw.a & 128u) == 0u || raw.b >= 64u) { return empty; }
  return SurfaceV1Sample(
    f32(raw.r | (raw.g << 8u)) / 16.0,
    oct64Normal(raw.b),
    f32(raw.a & 15u) / 15.0,
    (raw.a >> 4u) & 3u,
    (raw.a & 64u) != 0u,
    true
  );
}` : ''}

// v0.75 Pass 1 (P1-D) — zero-VRAM analytic 2:1 ground micro-relief normal pass
// for terrain:static (cobblestones, plaza flagstones, medallion, 3 px kerbs,
// ashlar dais stairs, cliff/bank ledges, and earth/meadow micro-grain).
${withTerrain ? `struct GroundReliefSample {
  normal: vec3f,
  weight: f32,
  crevice: f32,
  valid: bool,
}

fn sampleGroundMicroRelief(uv: vec2f, material: f32, receiverLuma: f32) -> GroundReliefSample {
  let empty = GroundReliefSample(vec3f(0.0, 0.0, 1.0), 0.0, 0.0, false);
  if ((v_flags & RECORD_FLAG_RELIEF) == 0u || (frame.frontier.x & 4u) == 0u) { return empty; }
  if (materialNear(material, 8.0) > 0.5 || receiverLuma <= 0.05) { return empty; }
  let reliefStrength = clamp(frame.surfaceReliefStrength, 0.0, 2.0);
  // Terrace walls clear fatOn for nearest albedo even during flight.
  if (reliefStrength <= 0.0 || batch.albedoPaged != 0u || batch.fatPixels != 0u || terraceHit.y == 2.0) { return empty; }
  if (batch.puddleGround != 0u && frame.puddles > 0.0 && terraceHit.y != 1.0) {
    let local = v_world - frame.puddleRect.xy;
    if (puddleAt(vec2i(floor(local * vec2f(0.5, 1.0)))) > 0.5) { return empty; }
  }
  let dims = vec2i(textureDimensions(albedo));
  if (dims.x < 3 || dims.y < 3) { return empty; }
  var matWeight = 0.35;
  if (materialNear(material, ${MATERIAL_CLASS_IDS.stone}.0) > 0.5 || materialNear(material, ${MATERIAL_CLASS_IDS.cobble}.0) > 0.5) {
    matWeight = 1.0;
  } else if (materialNear(material, ${MATERIAL_CLASS_IDS.earth}.0) > 0.5 || materialNear(material, ${MATERIAL_CLASS_IDS.timber}.0) > 0.5) {
    matWeight = 0.55;
  } else if (materialNear(material, ${MATERIAL_CLASS_IDS.foliage}.0) > 0.5) {
    matWeight = 0.35;
  }
  let lo = vec2i(0);
  let hi = dims - vec2i(1);
  let p = clamp(vec2i(uv * batch.albedoSize), lo, hi);
  let hC = dot(textureLoad(albedo, p, 0).rgb, GRADE_LUMA);
  if (hC <= 0.05) { return empty; }
  let hL = dot(textureLoad(albedo, clamp(p + vec2i(-1, 0), lo, hi), 0).rgb, GRADE_LUMA);
  let hR = dot(textureLoad(albedo, clamp(p + vec2i(1, 0), lo, hi), 0).rgb, GRADE_LUMA);
  let hU = dot(textureLoad(albedo, clamp(p + vec2i(0, -1), lo, hi), 0).rgb, GRADE_LUMA);
  let hD = dot(textureLoad(albedo, clamp(p + vec2i(0, 1), lo, hi), 0).rgb, GRADE_LUMA);
  let gx = hR - hL;
  let gy = hD - hU;
  let k = 4.5 * matWeight;
  let n = normalize(vec3f(-gx * k, -gy * k, 1.0));
  let avg = 0.25 * (hL + hR + hU + hD);
  let crevice = clamp((avg - hC) * 3.5, 0.0, 1.0);
  return GroundReliefSample(n, matWeight, crevice, true);
}` : ''}

// Baked occlusion survives shade and overcast. Fade it as lamps take
// over at night, independently of the direct sun and convex highlights.
${withSprites ? `fn surfaceReliefCourse(surfV1: SurfaceV1Sample, reliefStrength: f32, sunlit: bool, nightCarry: f32) -> f32 {
  let aoGain = min(0.21, 0.14 * reliefStrength);
  let concave = select(select(0.0, -0.02, surfV1.curvature == 2u), -0.04, surfV1.curvature == 3u);
  var rawCourse = (-aoGain * surfV1.ao + concave * reliefStrength) * (1.0 - nightCarry);
  if (sunlit) {
    let sunZ = mix(0.95, 0.45, frame.sun.z);
    let ndots = dot(surfV1.normal, normalize(vec3f(frame.sun.xy, sunZ)));
    let convex = select(0.0, 0.04 * max(0.0, ndots), surfV1.curvature == 1u);
    rawCourse += (0.16 * ndots + convex) * reliefStrength * frame.sun.w;
  }
  return clamp(round(rawCourse * 16.0) / 16.0, -0.375, 0.375);
}` : ''}

// main() from the receiver classification on: the light loop, the column,
// ramp, pool and rim landings, fog, emission and the atmosphere
// courses. Returns the lit colour; the baked rim's night alpha is written
// back into the sample.
fn sceneLight(surf: ptr<function, SurfaceSample>) -> vec3f {
  let px = nativePixel(vec2f(glFragCoord.x, frame.resolution.y - glFragCoord.y));
  let uv = (*surf).uv;
  let uvStepX = (*surf).uvStepX;
  let reflectRecord = (*surf).reflectRecord;
  let albedoRgba = (*surf).albedo;
  let material = (*surf).material;
  let geometry = (*surf).geometry;
  let waterMaterial = (*surf).waterMaterial;
  let poolAlbedo = (*surf).poolAlbedo;
  let receiverLuma = (*surf).receiverLuma;
  var color = (*surf).color;
  // v0.74 HD-2D — sample per-texel surface-v1 normals/AO/curvature once for
  // local light relief coupling (strictly skipped on protectInk or when off).
${withSprites ? `  let surfV1 = sampleSurfaceV1(uv);` : ''}
  let reliefStrength = clamp(frame.surfaceReliefStrength, 0.0, 2.0);
  let diffuse = !fatOn && !reflectRecord && batch.additive == 0u && (*surf).emitterWeight == 0.0;
${withSprites ? `  let surfReliefActive = diffuse && surfV1.valid && !surfV1.protectInk && reliefStrength > 0.0;` : ''}
  let sunlit = frame.sun.w > 0.0 && (frame.shadeRect.w <= 0.0 || (sunVerdict > -0.5 && sunVerdict < 1.5));
${withSprites ? `  if (surfReliefActive) {
    let course = surfaceReliefCourse(surfV1, reliefStrength, sunlit, (*surf).nightCarry);
    let warmLift = mix(vec3f(1.0), vec3f(1.06, 1.01, 0.92), frame.sun.z * clamp(course * 3.0, 0.0, 1.0));
    let relieved = clamp(color * (1.0 + course) * warmLift, vec3f(0.0), vec3f(1.0));
    if (course > 0.0) { color = sunLiftGraded(relieved, color); } else { color = relieved; }
  }` : ''}
${withTerrain ? `  // v0.75 P1-D — zero-VRAM analytic micro-relief on terrain:static (strictly
  // skipped on surface-v1 pages, water, dark ink crevices, or reliefStrength == 0).
  var groundRelief = GroundReliefSample(vec3f(0.0, 0.0, 1.0), 0.0, 0.0, false);
  let groundEligible = diffuse && ${kind === 'terrain' ? '' : '!surfV1.valid && '}!waterMaterial && reliefStrength > 0.0;
  var groundAttempted = groundEligible${sceneOptions.receiverLights ? ' && sunlit' : ''};
  if (groundAttempted) {
    groundRelief = sampleGroundMicroRelief(uv, material, receiverLuma);
  }
  var groundReliefActive = groundRelief.valid;
  if (groundReliefActive && sunlit) {
    let sunZ = mix(0.95, 0.45, frame.sun.z);
    let sunDir = normalize(vec3f(frame.sun.xy, sunZ));
    // Relative slope response against flat ground (0, 0, 1) preserves the
    // island's calibrated value ladder while carving cobble/kerb bevels.
    let slopeDot = dot(groundRelief.normal, sunDir) - sunDir.z;
    let angleBoost = mix(0.60, 1.35, frame.sun.z);
    let sunTerm = slopeDot * 0.22 * angleBoost * groundRelief.weight * reliefStrength * frame.sun.w;
    let creviceTerm = -groundRelief.crevice * 0.08 * mix(0.75, 1.15, frame.sun.z) * groundRelief.weight * reliefStrength * frame.sun.w;
    let rawCourse = sunTerm + creviceTerm;
    let course = clamp(round(rawCourse * 32.0) / 32.0, -0.22, 0.22);
    let reliefTint = select(
      mix(vec3f(1.0), vec3f(0.94, 0.96, 1.05), clamp(-course * 3.0, 0.0, 1.0) * mix(0.45, 0.90, frame.sun.z)),
      mix(vec3f(1.0), vec3f(1.06, 1.01, 0.92), clamp(course * 3.5, 0.0, 1.0) * mix(0.35, 1.0, frame.sun.z)),
      course > 0.0
    );
    let relieved = clamp(color * (1.0 + course) * reliefTint, vec3f(0.0), vec3f(1.0));
    if (course > 0.0) { color = sunLiftGraded(relieved, color); } else { color = relieved; }
  }` : ''}
  // 3.2 — the wet receiver is classified lazily.
  var wetReceiver = -1.0;
  let waterReceiver = materialNear(material, 8.0);
  // 3.5 — a pilot pixel collects the admitted light as one scalar.
${withSprites ? `  let recolorRecord = (v_flags & RECORD_FLAG_RECOLOR_INDEX) != 0u;
  var rampPixel = frame.hasPaletteLut != 0u && !recolorRecord && v_ramp > 0.5 && v_ramp < 3.5;` : `  let rampPixel = false;`}
  var admitted = 0.0;
  var rampHue = vec3f(0.0);
  var rampSteps = 0.0;
  // NL-1 — whether the strongest ramp light is the landmark's own low light.
  var rampOwn = false;
  var rampBreath = 1.0;
  // 1.2 — ambient light pools, accumulated and landed once after the loop.
  var poolLight = vec3f(0.0);
  var poolDepth = 0.0;
  var reflectionLight = vec3f(0.0);
  // GW-2 — the strongest lamp mirror at this texel (applyGroundMirror) and
  // the texel's mirror share (groundMirrorAt, read lazily; -1 unread).
  var groundMirror = vec3f(0.0);
  var mirrorReceiver = -1.0;
  var attentionLight = vec3f(0.0);
  var attentionLuma = 0.0;
  var attentionDepth = 0.0;
  // PT-1 — courses quantize on the record's own texel grid.
  let artCell = floor(v_world - v_originFrac);
  var poolOrder = bayer4(artCell);
  let artTopLeftPx = (artCell + v_originFrac + 0.5 + frame.cameraXy) * frame.cameraScale;
  // V5 / V9 — the receiver: ground point, height, facing and class.
  let artPoint = artCell + v_originFrac + 0.5;
  var recvGround = artPoint;
  var recvH = 0.0;
  var recvNormal = vec2f(0.0, 1.0);
  var recvHalfWidth = 10.0;
  var recvClass = 0;
  var roofFace = false;
  let ownOwner = v_identity.x;
  let ownLandmark = v_identity.y;
${withSprites ? `  if (v_receiver.x > -0.5) {
    if ((*surf).surfaceCoded) {
      let code = floor(geometry.b * 255.0 + 0.5);
      let face = floor(code / 64.0);
      recvH = floor(geometry.r * 255.0 + 0.5);
      recvGround = vec2f(artPoint.x, artPoint.y + recvH);
      if (face > 0.5 && face < 2.5) {
        recvClass = 1;
        recvNormal = vec2f(select(0.70710678, -0.70710678, face < 1.5), 0.70710678);
      }
      roofFace = face > 2.5;
    } else if (ownLandmark != 0u && v_receiver.z > -0.5) {
      let edgeY = v_receiver.z - abs(artPoint.x - v_receiver.y) * 0.5;
      if (artPoint.y < edgeY - 1.0) {
        recvClass = 1;
        recvGround = vec2f(artPoint.x, edgeY);
        recvH = edgeY - artPoint.y;
        recvNormal = vec2f(select(0.70710678, -0.70710678, artPoint.x < v_receiver.y), 0.70710678);
      }
    } else {
      let axisProp = (v_flags & RECORD_FLAG_RECEIVER_AXIS) != 0u;
      recvClass = select(select(3, 4, axisProp), 2, ownOwner != 0u);
      recvGround = vec2f(artPoint.x, select(max(v_receiver.x, artPoint.y), v_receiver.x, recvClass == 2));
      recvH = max(0.0, v_receiver.x - artPoint.y);
      if (recvClass == 2 || recvClass == 4) {
        if (recvClass == 2) {
          recvHalfWidth = 10.0;
        } else {
          recvHalfWidth = max(8.0, 0.5 * (v_uvClamp.z - v_uvClamp.x) / abs(uvStepX));
        }
        let across = clamp((artPoint.x - v_receiver.y) / recvHalfWidth, -0.85, 0.85);
        recvNormal = vec2f(across, sqrt(1.0 - across * across));
      }
    }
  }
  // v0.74 HD-2D — upgrade receiver planar normal with surface-v1 oct64 XY.
  if (surfReliefActive && (recvClass == 1 || recvClass == 3 || recvClass == 4)) {
    let nxyLen = length(surfV1.normal.xy);
    if (nxyLen > 0.05) {
      let surfXy = surfV1.normal.xy / nxyLen;
      let blend = clamp(0.55 * reliefStrength, 0.0, 0.85);
      let mixedN = mix(recvNormal, surfXy, blend);
      let mixedLen = length(mixedN);
      if (mixedLen > 0.05) { recvNormal = mixedN / mixedLen; }
    }
  }
  // R3 — a wall or a raised face-0 landmark texel takes its courses per 2x2
  // art cell; an upright 3.5 ramp record the same cells about its own foot.
  // NL-1 — with the tuned ramp on, a landmark's ground texels take the pools.
  if (frame.firelight.y > 0.5 && recvClass == 0 && recvH <= 16.0 && ownLandmark != ${FIRELIGHT_PILOT_LANDMARK}u) { rampPixel = false; }
  let rampUpright = rampPixel && recvClass == 3;
  if (rampUpright || (ownLandmark != 0u && (recvClass == 1 || (recvClass == 0 && recvH > 0.5 && !rampPixel)))) {
    let cellShift = floor(artCell * 0.5) * 2.0 + 0.5 - artCell;
    poolOrder = bayer4(floor(artCell * 0.5));
    if (recvClass == 1) {
      let footShift = -sign(recvNormal.x) * 0.5 * cellShift.x;
      recvGround += vec2f(cellShift.x, footShift);
      recvH += footShift - cellShift.y;
    } else if (rampUpright) {
      let cellPoint = artPoint + cellShift;
      recvGround = vec2f(cellPoint.x, max(v_receiver.x, cellPoint.y));
      recvH = max(0.0, v_receiver.x - cellPoint.y);
    } else {
      recvGround += cellShift;
    }
  }
  // 2.5 / 2.1 — the baked 2.4 rim stays tagged at half alpha so light passes
  // skip it, and renders at an opaque daytime floor (0.96 -> 1.0 with
  // nightCarry; relaxed 2026-11-23, operator decision).
  let bakedRim = recvClass != 0 && !reflectRecord && albedoRgba.a > 0.4 && albedoRgba.a < 0.6
    && max(albedoRgba.r, max(albedoRgba.g, albedoRgba.b)) < 0.16;` : `  let bakedRim = false;`}
  ${capture ? `
  var region = (captureWord >> 16u) & 15u;
  if (${terrainBatch} && waterMaterial) { region = 2u; }
  if (region == 4u && roofFace) { region = 3u; }
  var tags = 0u;
  if (reflectRecord || captureCastOnWater || (waterMaterial && frame.waterFx.x > 0.0
      && uv.x != clamp(v_uv.x, v_uvClamp.x, v_uvClamp.z))) { tags |= 1u; }
  let cloud = cloudCourseAt(cloudSeamField(artCell, cloudNoiseAt(artCell), bayer4(artCell), 2.0));
  if (frame.cloud.z > 0.0 && fwidth(cloud) > 0.0) { tags |= 2u; }
  if (bakedRim) { tags |= 4u; }
  if (frame.shadeRect.w > 0.0 && fwidth(sunVerdict) > 0.0) { tags |= 8u; }
  captureWord = (captureWord & 0xff00ffffu) | (region << 16u) | (tags << 20u);
  ` : ''}
  let nightCarry = (*surf).nightCarry;
${withSprites ? `  // 2.1 — a backlit figure wears one rim.
  var haveLeft = false;
  var leftAlpha = 0.0;
  var haveRight = false;
  var rightAlpha = 0.0;
  var haveTop = false;
  var topAlpha = 0.0;
  var backReach = 0.0;
  var rimReach = 0.0;
  var rimLight = vec3f(0.0);
  var rimSteps = 0.0;` : ''}
  // 2.3 — a roof takes no local light; 2.4 — the clustered or flat walk.
  let clusteredLights = frame.lightTileGrid.z != 0;
  var lightTile = vec2i(0);
  var receiverLights = select(frame.lightCount, 0, roofFace || reflectRecord);
${sceneOptions.receiverLights ? `  // Flat ground and water walk a sparse mask that ends the loop by itself. Upright
  // receivers accept nearly every union light, so they walk the pairs in order.
  let sparseLights = waterMaterial || (recvClass == 0 && recvH == 0.0);
  var receiverMask = 0u;
  var lightPair = 0u;
  var lightPairWord = -1;` : ''}
  if (clusteredLights && receiverLights > 0) {
    lightTile = clamp(
      vec2i(px) / vec2i(${LIGHT_TILE_PX}),
      vec2i(0),
      frame.lightTileGrid.xy - 1
    );
${sceneOptions.receiverLights ? `    if (sparseLights) {
      let coord = vec2i(lightTile.x * ${LIGHT_TILE_STRIDE} + select(13, 17, waterMaterial), lightTile.y);
      receiverMask = textureLoad(lightTiles, coord, 0).r | (textureLoad(lightTiles, coord + vec2i(1, 0), 0).r << 16u);
      receiverLights = select(0, ${LIGHT_TILE_SLOTS}, receiverMask != 0u);
    } else {
      receiverLights = i32(textureLoad(lightTiles, vec2i(lightTile.x * ${LIGHT_TILE_STRIDE}, lightTile.y), 0).r);
    }` : `    receiverLights = i32(textureLoad(lightTiles, vec2i(lightTile.x * ${LIGHT_TILE_STRIDE}, lightTile.y), 0).r);`}
  }
  // 4.6 — the art cells a flight frame's seam pixel covers.
  var cellTaps = FatTaps(artCell, vec2f(0.0));
  if (fatOn) { cellTaps = fatTaps(v_world - v_originFrac, fatWorldFw); }
  let seamTaps = fatSeam(cellTaps);
  // 2.9 — only painted, uncovered terrain water takes a column.
${withTerrain ? `  var columnSd = 0.0;
  var columnCoast = 0u;
  let columnReceiver = waterMaterial && ${terrainBatch} && receiverLights > 0
    && coastFieldAt(v_world, &columnSd, &columnCoast)
    && (columnCoast & ${COAST_FIELD_FLAGS.water}u) != 0u
    && (columnCoast & ${COAST_FIELD_FLAGS.covered}u) == 0u;
  let columnTick = floor(frame.timeMs * ${WATER_COLUMN_TICK_RATE} * frame.waterFx.x);
  var columnLight = vec3f(0.0);
  var columnTap = vec4f(0.0);` : `  let columnReceiver = false;`}
  // 4.6 — a flat ground receiver's pools per covered cell.
  let poolTaps = seamTaps && recvClass == 0 && recvH < 0.5 && !rampPixel && !waterMaterial && receiverLights > 0;
  var poolTapLight = array<vec3f, 4>(vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0));
  var poolTapDepth = vec4f(0.0);
  var attentionTapLight = array<vec3f, 4>(vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0));
  var attentionTapLuma = vec4f(0.0);
  var attentionTapDepth = vec4f(0.0);
  var bodyMaxLight = vec3f(0.0);
  var bodyMaxLuma = 0.0;
${withSprites ? `  var surfRimLight = vec3f(0.0);
  var surfRimPeak = 0.0;` : ''}
${withTerrain ? `  var groundRimLight = vec3f(0.0);
  var groundRimPeak = 0.0;` : ''}
  for (var n = 0; n < ${MAX_LIGHT_RECORDS}; n++) {
    if (n >= receiverLights) { break; }
    var i = n;
    if (clusteredLights) {
${sceneOptions.receiverLights ? `      var bit = u32(n);
      if (sparseLights) {
        if (receiverMask == 0u) { break; }
        bit = firstTrailingBit(receiverMask);
        receiverMask &= receiverMask - 1u;
      }
      let word = i32(bit >> 1u);
      if (word != lightPairWord) {
        lightPairWord = word;
        lightPair = textureLoad(lightTiles, vec2i(lightTile.x * ${LIGHT_TILE_STRIDE} + 1 + word, lightTile.y), 0).r;
      }
      i = i32((lightPair >> ((bit & 1u) * 8u)) & 255u);` : `      i = i32(textureLoad(lightTiles, vec2i(lightTile.x * ${LIGHT_TILE_STRIDE} + 1 + n, lightTile.y), 0).r);`}
    }
    let light = lightRecord(i, 0);
    let lightShape = lightRecord(i, 1);
    let lightH = lightShape.x;
    let role = lightShape.w;
    let attention = role > ${(LIGHT_ROLE_ATTENTION - 0.5).toFixed(1)};
    var backlitRim = false;
    // 2.9 — water takes no diffuse pool and no attention light: an admitted
    // aperture or fixture lays a broken column of its own hue.
${withTerrain ? `    if (waterMaterial) {
      if (!columnReceiver || attention) { continue; }
      let columnMeta = lightRecord(i, 3);
      let columnFlags = u32(columnMeta.z + 0.5);
      if ((columnFlags & ${LIGHT_RECORD_FLAGS.waterColumn}u) == 0u) { continue; }
      let columnStart = light.y + select(0.0, lightH, (columnFlags & ${LIGHT_RECORD_FLAGS.waterOnly}u) != 0u);
      let columnReach = light.z * ${WATER_COLUMN_REACH.toFixed(2)} * max(1.0, columnMeta.w);
      let columnAlong = artCell.y + 0.5 - columnStart;
      if (columnAlong < -1.0 || columnAlong >= columnReach + 1.0) { continue; }
      let columnColor = lightRecord(i, 2);
      let columnEnergy = light.w * columnColor.a;
      let halfNear = 2.0 + floor(light.z / 32.0);
      var lift = vec4f(0.0);
      for (var t = 0; t < 4; t++) {
        if (t > 0 && !seamTaps) { break; }
        if (fatTapWeight(cellTaps, t) <= 0.0) { continue; }
        let cell = cellTaps.base + fatTapOffset(t);
        lift[t] = columnLift(cell, light.x, cell.y + 0.5 - columnStart, columnReach, columnEnergy, halfNear, columnTick);
      }
      if (max(max(lift.x, lift.y), max(lift.z, lift.w)) < 0.5) { continue; }
      if (frame.marchSteps > 0 && footprintBlocked(recvGround, light.xy, 0.0, lightH, ownLandmark,
        u32(columnMeta.y + 0.5), role > 1.5 && role < 2.5) > 0.5) { continue; }
      columnTap = max(columnTap, lift);
      columnLight += columnColor.rgb * columnEnergy;
      continue;
    }` : `    if (waterMaterial) { continue; }`}
    // V5 — falloff in iso ground space; 2.4 — a facade aperture's height
    // counts at APERTURE_SPILL below it.
    let facadeAperture = role > 0.5 && role < 1.5 && dot(lightShape.yz, lightShape.yz) > 0.25;
    let spill = select(1.0, ${APERTURE_SPILL.toFixed(2)}, facadeAperture);
    let toReceiver = vec3f(recvGround.x - light.x, (recvGround.y - light.y) * 2.0, recvH - lightH);
    let lampBand = max(0.0, lightH - 24.0) * spill;
    var falloffV = vec3f(toReceiver.xy, max(0.0, abs(recvH - lightH) - 24.0) * select(1.0, spill, recvH < lightH));
    let reachSquared = light.z * light.z + lampBand * lampBand;
${withSprites ? `    // A body takes one falloff for the whole figure.
    if (recvClass == 2) {
      falloffV = vec3f(v_receiver.y - light.x, (v_receiver.x - light.y) * 2.0,
        max(0.0, abs(20.0 - lightH) - 24.0) * select(1.0, spill, lightH > 20.0));
    }` : ''}
${sceneOptions.receiverLights ? `    if (dot(falloffV, falloffV) > reachSquared * select(1.0, 1.5625, recvClass == 2) * 1.00001) { continue; }` : ''}
    let falloffD = length(falloffV);
    var falloffReach = sqrt(reachSquared);
    if (recvClass == 2) { falloffReach *= 1.25; }
    if (falloffD >= falloffReach) { continue; }
    let lightMeta = lightRecord(i, 3);
    let lightFlags = u32(lightMeta.z + 0.5);
    // 2.9 — a water-only light lights nothing else.
    if ((lightFlags & ${LIGHT_RECORD_FLAGS.waterOnly}u) != 0u) { continue; }
    // 2.5 — an attention light lights its owner's ground and body only.
    if (attention && recvClass != 0 && (ownOwner == 0u || ownOwner != u32(lightMeta.x + 0.5))) { continue; }
    let lightColor = lightRecord(i, 2);
${withSprites ? `    // Facing and class-0 surface relief share one true distance.
    var receiverDistance = 0.0;
    if (recvClass != 0 || surfReliefActive) { receiverDistance = length(toReceiver); }` : ''}
    var falloff = 1.0 - smoothstep(0.0, falloffReach, falloffD);
    // An aperture emits into its face's half-space; R3 — a wall takes a
    // window's light only across the street.
    let ahead = dot(lightShape.yz, toReceiver.xy);
    // NL-1 — a low door or arch lights its own reveal on a tuned ramp record.
    var ownJamb = false;
    if (facadeAperture) {
      ownJamb = frame.firelight.y > 0.5 && ownLandmark != ${FIRELIGHT_PILOT_LANDMARK}u && rampPixel && recvClass == 1 && lightH <= 40.0
        && abs(recvGround.x - light.x) <= 14.0 && recvH <= lightH + 24.0;
      falloff *= select(clamp(0.30 + 1.4 * ahead / max(length(toReceiver.xy), 1.0), 0.0, 1.0), 0.35, ownJamb);
      if (!ownJamb && recvClass == 1 && (ahead < ${APERTURE_WALL_AHEAD.toFixed(1)} || recvH > lightH)) { falloff = 0.0; }
    }
    // Receiver response: up-facing, wall facing, body/hull Lambert + fill,
    // or the backlit 1-texel crisp rim on true opaque sprite edges.
    var response = 1.0;
    if (recvClass == 0) {
      response = select(0.0, 1.0, lightH + 12.0 >= recvH);
    }
${withSprites ? `    else {
      let facing = clamp(-dot(recvNormal, toReceiver.xy) / max(receiverDistance, 1.0), -1.0, 1.0);
      if (recvClass == 2 || recvClass == 4) {
        let axisTo = vec2f(v_receiver.y - light.x, (v_receiver.x - light.y) * 2.0);
        let planar = length(axisTo);
        var front = 1.0;
        if (!(attention || planar < 2.0)) { front = -axisTo.y / planar; }
        if (front < -0.3) {
          response = 0.0;
          // NL-2 — a straight-behind lamp lights it too; the rim takes only the
          // 1-px outer contour on true opaque texels (albedoRgba.a >= 0.75),
          // never the half-alpha bakedRim halo outside hats and staves.
          let lateral = abs(axisTo.x) >= 0.8 * recvHalfWidth;
          if (albedoRgba.a >= 0.75 && falloff > 0.12 && (lateral || frame.firelight.x > 0.0)) {
            backReach = max(backReach, falloff);
            var outer = false;
            if (lateral) {
              let rimStep = vec2f(select(-1.0, 1.0, axisTo.x < 0.0) * uvStepX, 0.0);
              let rimUv = uv + rimStep;
              outer = any(rimUv < v_uvClamp.xy) || any(rimUv > v_uvClamp.zw)
                || (axisTo.x < 0.0 && rimAlpha(rimUv, &haveRight, &rightAlpha) < 0.75)
                || (axisTo.x >= 0.0 && rimAlpha(rimUv, &haveLeft, &leftAlpha) < 0.75);
            }
            if (frame.firelight.x > 0.0 && !outer
              && rimAlpha(uv + vec2f(uvStepX, 0.0), &haveRight, &rightAlpha) >= 0.75
              && rimAlpha(uv - vec2f(uvStepX, 0.0), &haveLeft, &leftAlpha) >= 0.75) {
              let upStep = vec2f(0.0, -1.0 / f32(albedoSize().y));
              let topUv = uv + upStep;
              outer = any(topUv < v_uvClamp.xy) || any(topUv > v_uvClamp.zw)
                || rimAlpha(topUv, &haveTop, &topAlpha) < 0.75;
            }
            if (outer && recvH <= lightH + 28.0 + 36.0 * frame.firelight.x && falloff >= rimReach) {
              response = 0.95;
              backlitRim = true;
            }
          }
        } else {
          var fill = 0.0;
          if (falloff > 0.08) {
            fill = clamp(0.62 * falloff, 0.2, 0.36) * clamp((front + 0.4) / 0.1, 0.0, 1.0);
          }
          response = max(facing, fill / max(falloff, 0.01));
        }
      } else {
        response = clamp(select(0.15, 0.0, facadeAperture && recvClass == 1) + 0.85 * facing, 0.0, 1.0);
        if (ownJamb) { response = max(response, 0.5); }
      }
    }` : ''}
    var shape = falloff * response;
    // 4.6 — per covered cell (poolTaps, flat ground only).
    var tapShape = vec4f(0.0);
    var tapCourse = false;
    if (poolTaps) {
      let tapZ = max(0.0, abs(recvH - lightH) - 24.0) * select(1.0, spill, recvH < lightH);
      for (var t = 0; t < 4; t++) {
        if (fatTapWeight(cellTaps, t) <= 0.0) { continue; }
        let tapCell = cellTaps.base + fatTapOffset(t);
        let tapTo = toReceiver.xy + (tapCell - artCell) * vec2f(1.0, 2.0);
        var tapFalloff = 1.0 - smoothstep(0.0, falloffReach, length(vec3f(tapTo, tapZ)));
        if (facadeAperture) {
          tapFalloff *= clamp(0.30 + 1.4 * dot(lightShape.yz, tapTo) / max(length(tapTo), 1.0), 0.0, 1.0);
        }
        tapShape[t] = tapFalloff * response;
        tapCourse = tapCourse || ambientPoolSteps(tapShape[t], bayer4(tapCell)) > 0.5;
      }
    }
    // 2.2 — the footprint march, only where this light lays a course.
    var blocked = 0.0;
    if (!attention && frame.marchSteps > 0 && (ambientPoolSteps(shape, poolOrder) > 0.5 || tapCourse)) {
      blocked = footprintBlocked(recvGround, light.xy, recvH, lightH, ownLandmark, u32(lightMeta.y + 0.5),
        role > 1.5 && role < 2.5);
    }
    shape *= 1.0 - blocked * 0.92;
    tapShape *= 1.0 - blocked * 0.92;
    // v0.74 HD-2D — stepped 3D incidence, crevice AO and convex bevel rim on local lights.
${withSprites ? `    var surfRimWeight = 0.0;
    if (surfReliefActive && !attention && !backlitRim && shape > 0.0) {
      let toLight3 = -toReceiver / max(receiverDistance, 1.0);
      let ndotl = dot(surfV1.normal, toLight3);
      let ndotlStep = floor(clamp(ndotl * 0.5 + 0.5, 0.0, 1.0) * 4.0 + 0.5) * 0.25;
      let incidenceGain = mix(1.0, 0.70 + 0.60 * ndotlStep, clamp(0.65 * reliefStrength, 0.0, 1.0));
      let aoStep = floor(surfV1.ao * 4.0 + 0.5) * 0.25;
      let aoAtten = 1.0 - clamp(0.32 * reliefStrength, 0.0, 0.50) * aoStep;
      let curvMod = select(
        select(1.0, 1.0 - clamp(0.14 * reliefStrength, 0.0, 0.22), surfV1.curvature == 3u),
        1.0 + clamp(0.18 * reliefStrength, 0.0, 0.30) * step(0.35, ndotlStep),
        surfV1.curvature == 1u
      );
      let reliefMod = incidenceGain * aoAtten * curvMod;
      shape = clamp(shape * reliefMod, 0.0, 1.25);
      if (poolTaps) { tapShape = clamp(tapShape * reliefMod, vec4f(0.0), vec4f(1.25)); }
      if (surfV1.curvature == 1u && ndotl > 0.15) {
        surfRimWeight = step(0.15, ndotl) * (0.5 + 0.5 * step(0.50, ndotl)) * clamp(shape, 0.0, 1.0);
      }
    }` : ''}
${withTerrain ? `${sceneOptions.receiverLights ? `    if (groundEligible && !groundAttempted && !attention && !backlitRim && shape > 0.0) {
      groundAttempted = true;
      groundRelief = sampleGroundMicroRelief(uv, material, receiverLuma);
      groundReliefActive = groundRelief.valid;
    }` : ''}
    if (groundReliefActive && !attention && !backlitRim && shape > 0.0) {
      let lightDir2D = -toReceiver.xy;
      let lightDirLen = length(lightDir2D);
      var grazing = 0.0;
      if (lightDirLen > 0.5) {
        grazing = dot(groundRelief.normal.xy, normalize(lightDir2D));
      }
      let grazeStep = round(clamp(grazing, -1.0, 1.0) * 4.0) * 0.25;
      let strengthClamped = clamp(reliefStrength, 0.0, 1.65);
      let grazeGain = 1.0 + grazeStep * 0.36 * groundRelief.weight * strengthClamped;
      let mortarAtten = 1.0 - groundRelief.crevice * 0.28 * groundRelief.weight * strengthClamped;
      let groundMod = clamp(grazeGain * mortarAtten, 0.55, 1.35);
      shape = clamp(shape * groundMod, 0.0, 1.25);
      if (poolTaps) { tapShape = clamp(tapShape * groundMod, vec4f(0.0), vec4f(1.25)); }
      if (grazeStep > 0.20) {
        let localPeak = grazeStep * groundRelief.weight * clamp(shape, 0.0, 1.0);
        let contrib = lightColor.rgb * light.w * lightColor.a * localPeak;
        let contribLuma = dot(contrib, GRADE_LUMA);
        if (contribLuma > groundRimPeak) {
          groundRimPeak = contribLuma;
          groundRimLight = contrib;
        }
      }
    }` : ''}
${withSprites ? `    if (backlitRim) {
      rimReach = falloff;
      // One course for the whole rim (no Bayer order).
      rimSteps = poolSteps(shape, 0.5);
      rimLight = lightColor.rgb * light.w * lightColor.a;
      continue;
    }` : ''}
    if (attention) {
      // The strongest action-needed course wins instead of summing.
      let attentionSteps = poolSteps(shape, poolOrder);
      let lit = lightColor.rgb * poolWeight(attentionSteps) * light.w * lightColor.a;
      let litLuma = dot(lit, GRADE_LUMA);
      if (litLuma > attentionLuma) {
        attentionLight = lit;
        attentionLuma = litLuma;
      }
      attentionDepth = max(attentionDepth, attentionSteps);
      if (poolTaps) {
        for (var t = 0; t < 4; t++) {
          if (fatTapWeight(cellTaps, t) <= 0.0) { continue; }
          let tapSteps = poolSteps(tapShape[t], bayer4(cellTaps.base + fatTapOffset(t)));
          let tapLit = lightColor.rgb * poolWeight(tapSteps) * light.w * lightColor.a;
          let tapLuma = dot(tapLit, GRADE_LUMA);
          if (tapLuma > attentionTapLuma[t]) {
            attentionTapLight[t] = tapLit;
            attentionTapLuma[t] = tapLuma;
          }
          attentionTapDepth[t] = max(attentionTapDepth[t], tapSteps);
        }
      }
      continue;
    }
    // NL-1 — the tuned ramp is firelight: a cool light lands as a pool.
    let lightHue = lightColor.rgb / max(dot(lightColor.rgb, GRADE_LUMA), 0.001);
    let rampLight = rampPixel && !(frame.firelight.y > 0.5 && ownLandmark != ${FIRELIGHT_PILOT_LANDMARK}u && clamp((lightHue.r - lightHue.b) * 1.25, 0.0, 1.0) < 0.5);
    let steps = select(ambientPoolSteps(shape, poolOrder), poolSteps(shape, poolOrder), rampLight);
${withSprites ? `    if (surfRimWeight > 0.0 && steps > 0.5) {
      let rimContrib = lightColor.rgb * light.w * lightColor.a * surfRimWeight;
      let rimLuma = dot(rimContrib, GRADE_LUMA);
      if (rimLuma > surfRimPeak) {
        surfRimPeak = rimLuma;
        surfRimLight = rimContrib;
      }
    }` : ''}
    if (rampLight) {
      // 3.5 / 2.1 — a ramp pixel takes the strongest light's stepped course.
      // 2.6 — course selection reads the steady unbreathed intensity so 140 ms
      // fire-breath dips never strobe a ramp wall across step cliffs.
      let breathQ = (lightFlags >> ${LIGHT_BREATH_SHIFT}u) & ${LIGHT_BREATH_MASK}u;
      let lightBreath = select(1.0, f32(breathQ) / ${LIGHT_BREATH_SCALE.toFixed(1)}, breathQ > 0u);
      let rampShare = steps * 0.15 * (light.w / lightBreath) * lightColor.a;
      // NL-1 — only the landmark's own low lights earn the floor.
      let rampOwnLight = u32(lightMeta.y + 0.5) == ownLandmark && lightH <= 40.0;
      if (rampShare > admitted) {
        admitted = rampShare;
        rampHue = lightColor.rgb;
        rampSteps = steps;
        rampOwn = rampOwnLight;
        rampBreath = lightBreath;
      }
    } else {
      let contrib = lightColor.rgb * ambientPoolWeight(steps) * light.w * lightColor.a;
      poolLight += contrib;
      if (recvClass == 2) {
        let contribLuma = dot(contrib, GRADE_LUMA);
        if (contribLuma > bodyMaxLuma) {
          bodyMaxLuma = contribLuma;
          bodyMaxLight = contrib;
        }
      }
      poolDepth = max(poolDepth, steps);
      if (poolTaps) {
        for (var t = 0; t < 4; t++) {
          if (fatTapWeight(cellTaps, t) <= 0.0) { continue; }
          let tapSteps = ambientPoolSteps(tapShape[t], bayer4(cellTaps.base + fatTapOffset(t)));
          poolTapLight[t] += lightColor.rgb * ambientPoolWeight(tapSteps) * light.w * lightColor.a;
          poolTapDepth[t] = max(poolTapDepth[t], tapSteps);
        }
      }
    }
    // The source's own hue lies on wet ground in front of its foot.
    if (recvClass == 0 && (lightFlags & ${LIGHT_RECORD_FLAGS.wetReflection | LIGHT_RECORD_FLAGS.groundMirror}u) != 0u) {
      // GW-2 — on flat ground over the field (the terrain, and the
      // ground-self aprons drawn over it) a puddle or wet paving texel
      // takes a groundMirror light's column over the streak.
      if ((lightFlags & ${LIGHT_RECORD_FLAGS.groundMirror}u) != 0u && frame.groundWeather.y > 0.0 && frame.groundWeather.z > 0.5 && recvH < 0.5) {
        if (mirrorReceiver < 0.0) { mirrorReceiver = groundMirrorAt(recvGround); }
        if (mirrorReceiver > 0.0) {
          let mirror = lightColor.rgb * mirrorReceiver * groundMirrorColumn(light.xy, lightH, recvGround)
            * frame.groundWeather.y * light.w * lightColor.a * (1.0 - blocked);
          if (dot(mirror, GRADE_LUMA) > dot(groundMirror, GRADE_LUMA)) { groundMirror = mirror; }
        }
      }
      if (wetReceiver < 0.0) {
        wetReceiver = max(
          materialNear(material, 7.0),
          max(materialNear(material, 1.0), materialNear(material, 6.0))
        ) * frame.wetness * materialWetness(material);
      }
      if (wetReceiver > 0.01 && (lightFlags & ${LIGHT_RECORD_FLAGS.wetReflection}u) != 0u) {
        let drop = v_world.y - light.y;
        let footReach = step(0.0, drop) * (1.0 - smoothstep(0.0, light.z * 1.30, drop));
        let lateral = 1.0 - smoothstep(0.0, light.z * 0.26, abs(v_world.x - light.x));
        let wetCourse = step(0.55, fract((floor(v_world.x) + floor(v_world.y) * 0.5) * 0.125 + 0.37));
        reflectionLight += lightColor.rgb * wetReceiver * footReach * lateral * wetCourse
          * light.w * lightColor.a * (1.0 - blocked) * 0.22;
      }
    }
  }
${withTerrain ? `  // 2.9 — the columns land once, emissive-exempt, on the water ramp.
  if (max(max(columnTap.x, columnTap.y), max(columnTap.z, columnTap.w)) > 0.5) {
    let columnHue = columnLight / max(dot(columnLight, GRADE_LUMA), 0.001);
    let columnWarm = clamp((columnHue.r - columnHue.b) * 1.25, 0.0, 1.0);
    let columnCool = mix(vec3f(1.0), columnHue, 0.7);
    let columnStop = waterStopForSd(columnSd);
    var columnLanded = vec3f(0.0);
    for (var t = 0; t < 4; t++) {
      let w = fatTapWeight(cellTaps, t);
      if (w <= 0.0) { continue; }
      let lift = columnTap[t];
      var tapOut = color;
      if (lift > 0.5) {
        let y = max(columnRampLuma(columnStop, lift), receiverLuma + 0.03 * lift);
        let stop = mix(columnCool, select(select(LAND_RIM, LAND_MID, lift > 2.5), LAND_CORE, lift > 3.5), columnWarm);
        tapOut = mix(color, onStop(stop, y), 0.88);
        tapOut = okCeiling(tapOut, color, RECEIVER_OKL_CEILING);
      }
      columnLanded += tapOut * w;
    }
    color = columnLanded;
  }` : ''}
${withSprites ? `  // 3.5 — the authored ramp landing: two thresholds pick the course, and a
  // lit course lands on the strongest light's C1 stop.
  if (rampPixel && admitted > 0.0) {
    // NL-1 — inside its own low light's second pool course, the tuned ramp
    // lands at least its first course.
    var course = step(0.14, admitted) + step(0.45, admitted);
    if (frame.firelight.y > 0.5 && ownLandmark != ${FIRELIGHT_PILOT_LANDMARK}u && rampOwn) { course = max(course, step(1.5, rampSteps)); }
    let ramp = textureLoad(paletteLut, vec2i(i32(clamp(material, 0.0, 10.0)), i32(course)), 0);
    var rampLit = receiverKnee(
      color * (ramp.rgb * 2.0) + vec3f(ramp.a * 0.25) * step(0.5, course) + reflectionLight,
      receiverLuma
    );
    if (course > 0.5) {
      let hue = rampHue / max(dot(rampHue, GRADE_LUMA), 0.001);
      let warm = clamp((hue.r - hue.b) * 1.25, 0.0, 1.0);
      let stop = mix(mix(vec3f(1.0), hue, 0.7),
        select(select(LAND_CORE, LAND_MID, rampSteps < 2.5), LAND_RIM, rampSteps < 1.5), warm);
      let y = dot(rampLit, GRADE_LUMA);
      let share = select(select(LAND_SHARE.z, LAND_SHARE.y, rampSteps < 2.5), LAND_SHARE.x, rampSteps < 1.5);
      rampLit = okCeiling(mix(rampLit, onStop(stop, y), share), color, RECEIVER_OKL_CEILING);
      if (rampBreath < 1.0) { rampLit = mix(color, rampLit, rampBreath); }
    }
    color = rampLit;
    reflectionLight = vec3f(0.0);
  }` : ''}
  // 1.2 / V5 — the pools land once, stepped (stepPool, grade.js).
  // LM-02 — diminishing-returns multi-light accumulation on bodies + ink-gated
  // lift in the costume's own hue (bodies only, so ground/wall pools keep full
  // lift) and a small share of the warm stop so visors, eyes, blades and cloth
  // colours stay apart.
  if (recvClass == 2 && bodyMaxLuma > 0.0) {
    poolLight = bodyMaxLight + 0.22 * (poolLight - bodyMaxLight);
  }
  let albedoLuma = dot(poolAlbedo, GRADE_LUMA);
  let inkKeep = smoothstep(0.05, 0.14, albedoLuma);
  let darkness = (1.0 - smoothstep(0.04, 0.18, albedoLuma)) * select(1.0, inkKeep, recvClass == 2);
  let darkShare = select(select(0.0, ${FIRELIGHT_DARK_SHARE.toFixed(3)}, recvClass == 0 && frame.firelight.y > 0.5 && ownLandmark != ${FIRELIGHT_PILOT_LANDMARK}u),
    ${FIRELIGHT_DARK_SHARE.toFixed(3)} * frame.firelight.x, recvClass == 2);
  var bodyLift = vec3f(0.0);
  if (recvClass == 2) {
    bodyLift = poolLight * min((0.15 + 0.15 * frame.firelight.x) * frame.poolGain,
      (0.045 + 0.055 * frame.firelight.x) / max(dot(poolLight, GRADE_LUMA), 0.01)) * inkKeep
      * mix(vec3f(1.0), poolAlbedo / max(albedoLuma, 0.05), 0.7);
  }
  bodyLift += poolLight * (darkShare * darkness);
  let poolLand = select(select(1.0, PROP_POOL_LAND, recvClass == 3), BODY_POOL_LAND, recvClass == 2);
  let poolInkGuard = select(0.0, 1.0, recvClass == 2);
  if (poolTaps) {
    // 4.6 — each covered cell's pools land and blend by coverage; a cell
    // whose lights equal the previous cell's reuses that landing.
    var poolLanded = vec3f(0.0);
    var tapOut = color;
    var prev = -1;
    for (var t = 0; t < 4; t++) {
      let w = fatTapWeight(cellTaps, t);
      if (w <= 0.0) { continue; }
      if (prev < 0 || any(poolTapLight[t] != poolTapLight[prev]) || poolTapDepth[t] != poolTapDepth[prev]
        || any(attentionTapLight[t] != attentionTapLight[prev]) || attentionTapDepth[t] != attentionTapDepth[prev]) {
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
  if (any(groundMirror != vec3f(0.0))) { color = applyGroundMirror(color, groundMirror); }
  // v0.74 HD-2D — stepped 1/16 convex bevel rim highlight from the strongest local light.
${withSprites ? `  if (surfReliefActive && surfRimPeak > 0.01) {
    let rimStep = floor(clamp(surfRimPeak * 0.35 * reliefStrength, 0.0, 0.25) * 16.0 + 0.5) / 16.0;
    if (rimStep > 0.0) {
      let rimHue = surfRimLight / max(surfRimPeak, 0.001);
      color = okCeiling(lumaKnee(color + rimHue * rimStep, receiverLuma), color, RECEIVER_OKL_CEILING);
    }
  }
  // v0.75 P1-D — stepped 1/32 raking bevel highlight on lantern-lit ground masonry.` : ''}
${withTerrain ? `  if (groundReliefActive && groundRimPeak > 0.01) {
    let rimStep = floor(clamp(groundRimPeak * 0.22 * reliefStrength, 0.0, 0.15625) * 32.0 + 0.5) / 32.0;
    if (rimStep > 0.0) {
      let rimHue = groundRimLight / max(groundRimPeak, 0.001);
      color = okCeiling(lumaKnee(color + rimHue * rimStep, receiverLuma), color, RECEIVER_OKL_CEILING);
    }
  }
  // 2.1 — a lit 1-px outer contour rim texel (opaque texels only) takes the lamp's own hue at a stepped value.` : ''}
${withSprites ? `  if (rimReach > 0.0 && rimReach >= backReach - 0.001 && rimSteps > 0.5) {
    let rimCourse = rimSteps;
    // NL-2 — the rim lands up to one course brighter with the strength.
    let rimY = 0.26 + 0.10 * frame.firelight.x + (0.1 + 0.02 * frame.firelight.x) * rimCourse;
    let rimHue = rimLight / max(dot(rimLight, GRADE_LUMA), 0.01);
    let rimStop = select(select(LAND_CORE, LAND_MID, rimCourse < 2.5), LAND_RIM, rimCourse < 1.5);
    let rim = receiverKnee(onStop(mix(rimHue, rimStop, 0.6), rimY), receiverLuma);
    if (dot(rim, GRADE_LUMA) > dot(color, GRADE_LUMA)) { color = rim; }
  }
  // Daytime 1-texel upper-left sun rim on sunlit villager body contours
  // (opaque contour only; never the half-alpha bakedRim halo, capped well
  // below NEEDS YOU and waiting candles).
  if (recvClass == 2 && !reflectRecord && albedoRgba.a >= 0.75 && sunVerdict > -0.5 && sunVerdict < 1.5
    && frame.shade.y > 0.0 && frame.sun.w > 0.3 && recvH > 10.0) {
    let leftUv = uv - vec2f(uvStepX, 0.0);
    let topUv = uv + vec2f(0.0, -1.0 / f32(albedoSize().y));
    let leftOuter = any(leftUv < v_uvClamp.xy) || any(leftUv > v_uvClamp.zw)
      || rimAlpha(leftUv, &haveLeft, &leftAlpha) < 0.75;
    let topOuter = any(topUv < v_uvClamp.xy) || any(topUv > v_uvClamp.zw)
      || rimAlpha(topUv, &haveTop, &topAlpha) < 0.75;
    if (leftOuter || topOuter) {
      let rimStrength = clamp(frame.shade.y / 0.21875, 0.0, 1.0) * clamp(frame.sun.w, 0.0, 1.0)
        * smoothstep(0.04, 0.14, dot(color, GRADE_LUMA));
      var sunRimColor = mix(color, vec3f(1.0, 0.94, 0.78), 0.30 * rimStrength);
      let rimY = dot(sunRimColor, GRADE_LUMA);
      if (rimY > 0.72) { sunRimColor *= 0.72 / rimY; }
      if (dot(sunRimColor, GRADE_LUMA) > dot(color, GRADE_LUMA)) { color = sunRimColor; }
    }
  }
  // NE P3.4 — night 1-texel upper-left moonlight rim on villager body contours
  // (opaque contour only; capped at 0.50 luma so NEEDS YOU stays brightest;
  // Canvas keeps its declared lower tier with no rim).
  if (recvClass == 2 && !reflectRecord && albedoRgba.a >= 0.75 && nightCarry > 0.15 && recvH > 8.0) {
    let leftUv = uv - vec2f(uvStepX, 0.0);
    let topUv = uv + vec2f(0.0, -1.0 / f32(albedoSize().y));
    let leftOuter = any(leftUv < v_uvClamp.xy) || any(leftUv > v_uvClamp.zw)
      || rimAlpha(leftUv, &haveLeft, &leftAlpha) < 0.75;
    let topOuter = any(topUv < v_uvClamp.xy) || any(topUv > v_uvClamp.zw)
      || rimAlpha(topUv, &haveTop, &topAlpha) < 0.75;
    if (leftOuter || topOuter) {
      var moonRimColor = mix(color, vec3f(0.70, 0.82, 1.0), 0.34 * nightCarry * frame.glintStops[0].w);
      let rimY = dot(moonRimColor, GRADE_LUMA);
      if (rimY > 0.50) { moonRimColor *= 0.50 / rimY; }
      if (dot(moonRimColor, GRADE_LUMA) > dot(color, GRADE_LUMA)) { color = moonRimColor; }
    }
  }` : ''}

  if (frame.mist.w > 0.0) {
    // MS-1 — the low mist (MIST_WGSL) replaces the screen-Y veil.
    if (frame.mist.x > 0.0) {
      var mistSd = 0.0;
      var mistFlags = 0u;
      var mistNear = select(0.0, 1.0, frame.coastRect.z > 0.0);
      if (coastFieldAt(recvGround, &mistSd, &mistFlags)) { mistNear = clamp((mistSd + 2.0) * 0.5, 0.0, 1.0); }
      let mistH = select((*surf).elevation * 128.0, recvH, v_receiver.x > -0.5);
      var mist = mistCourse(recvGround, mistH, mistNear, mistH > 0.5, bayer4(floor(artCell * 0.5)));
      // NE v0.67.1 M — silver-indigo tint on clear-night water mist; fog keeps frame.fogColor.
      let nightWaterMist = smoothstep(0.5, 1.0, frame.waterMood.x) * smoothstep(0.45, 0.65, mistNear) * (1.0 - clamp(frame.weather.y / 0.30, 0.0, 1.0));
      let mistColor = mix(frame.fogColor, vec3f(0.20, 0.28, 0.42), nightWaterMist);
      let crestTint = select(mistColor, mix(mistColor, frame.skyFar.rgb, 0.22 * frame.dawnShare), mist == 1.0);
      if (recvClass == 2) { mist = min(mist, 1.0); }
      color = applyMist(color, mist, crestTint, batch.additive != 0u);
    }
  } else {
    let fog = clamp(frame.weather.y, 0.0, 1.0);
    let groundFog = fog * (1.0 - (*surf).elevation * 0.72) * smoothstep(0.18, 0.98, (frame.nativeResolution.y - px.y) / max(1.0, frame.nativeResolution.y));
    // Fog veils toward the C2 haze colour but may raise luma by at most 0.06.
    var fogged = mix(color, frame.fogColor, groundFog * 0.48);
    let fogRise = dot(fogged - color, GRADE_LUMA);
    if (fogRise > 0.06) { fogged = mix(color, fogged, 0.06 / fogRise); }
    color = fogged;
  }
  let emission = (*surf).emissionColor * (*surf).emissive;
  // NE P1.3 — night emitters lift from 0.42 to 0.62 with nightCarry (day stays 0.42).
  color += emission * (0.42 + 0.20 * nightCarry);
  // 1.3 — hue-preserving protection after emission.
  color /= max(1.0, max(color.r, max(color.g, color.b)));
  // 1.4 + 1.6 — cloud courses and aerial haze on this record's own grid;
  // open water takes the squall's courses (RG-5).
  if (seamTaps) {
    color = fatAtmosphereCourses(color, cellTaps, waterMaterial);
  } else {
    // On water the haze courses follow the sea's swell contours (N3).
    var contourPx = 0.0;
    if (waterMaterial) { contourPx = seaContourRows(artCell) * frame.cameraScale; }
    color = applySeaCourses(color, artCell, poolOrder, artTopLeftPx.y + contourPx, batch.additive != 0u);
  }
${withSprites ? `  if (bakedRim && batch.additive == 0u) {
    (*surf).alpha = max((*surf).alpha, v_alpha * mix(0.96, 1.0, nightCarry));
  }` : ''}
  return color;
}

// The emission target: exactly the GLSL's outEmission (alpha = coverage).
// 10.2/10.3 stage the §7.1 role in this alpha through the blend state, not
// here (GpuWgpuPipelines BLEND_*_ROLE: the batch's role is the pass's blend
// constant), so every display path runs this same fragment.
fn sceneEmission(surf: SurfaceSample) -> vec4f {
  let emission = surf.emissionColor * surf.emissive;
  return vec4f(emission * surf.alpha, select(0.0, 1.0, surf.alpha > 0.0));
}

struct SceneOut {
  @location(0) color: vec4f,
  @location(1) emission: vec4f,
}

fn setSceneInputs(in: VsOut) {
  glFragCoord = in.position;
  v_uv = in.uv;
  v_world = in.world;
  v_alpha = in.surface.x;
  v_material = in.surface.y;
  v_elevation = in.surface.z;
  v_emissive = in.surface.w;
  v_gate = in.gateRamp.x;
  v_ramp = in.gateRamp.y;
  v_originFrac = in.originFrac;
  v_uvClamp = in.uvClamp;
  v_receiver = in.receiver;
  v_identity = in.identity;
  v_flags = in.flags;
  v_reflect = in.reflectAxis;
  v_texel = in.texel;
  v_texelRect = in.texelRect;
  v_layer = in.layer;
}

@diagnostic(off, derivative_uniformity)
fn renderScene(in: VsOut, emitterRoles: bool) -> SceneOut {
  setSceneInputs(in);
  var surf = sceneSurface();
  // SD-3 — the finished lifted texel stays under the waiting candle.
  var color = sunLiftFinal(sceneLight(&surf));
  if (surf.skyCourse < 3) { color = seaReceiver(color); }
  var out: SceneOut;
  out.color = vec4f(max(color, vec3f(0.0)) * surf.alpha, surf.alpha);
  out.emission = sceneEmission(surf);
  if (emitterRoles) {
    out.emission.a = select(0.0, 1.0, v_identity.x == 0u && !surf.reflectRecord && surf.emissive > 0.0);
  }
  return out;
}

@fragment fn sceneFs(in: VsOut) -> SceneOut { return renderScene(in, false); }
@fragment fn emitterRoleFs(in: VsOut) -> SceneOut { return renderScene(in, true); }
${capture ? `
var<private> captureWord: u32;
var<private> captureCastOnWater: bool;
@vertex fn captureVs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32, @location(0) word: u32) -> VsOut {
  var out = sceneVertex(vi, ii, true);
  out.word = word;
  return out;
}
@fragment fn captureFs(in: VsOut) -> @location(0) u32 {
  setSceneInputs(in);
  captureWord = in.word;
  var surf = sceneSurface();
  _ = sceneLight(&surf);
  return captureWord;
}
@fragment fn captureMarkFs(in: VsOut) -> @location(0) u32 {
  if (textureSampleLevel(albedo, albedoSampler, clamp(in.uv, in.uvClamp.xy, in.uvClamp.zw), 0.0).a < 0.01) { discard; }
  return in.word;
}` : ''}
`;
}

export const SCENE_WGSL = sceneWgsl();

// Binding 15 is the sprite's registered surface-v1 page on this pipeline.
export const surfaceDepthWgsl = (kind = 'generic') => /* wgsl */ `
struct SurfaceOut {
  @location(0) color: vec4f,
  @location(1) emission: vec4f,
  @builtin(frag_depth) depth: f32,
}

fn surfaceFragment(in: VsOut, roles: bool) -> SurfaceOut {
  let shaded = renderScene(in, roles);
  if (shaded.color.a <= 0.0 || (batch.writesDepth != 0u && shaded.color.a < 0.5)) { discard; }
${kind !== 'terrain' ? `  // Ground-layer decals (ground:shade, building/tree/agent casts, cues, haze,
  // fog, reflections and terrain-baked cache overlays: footY == -1, no depth
  // write) draw right after terrain:static and before every standing sprite.
  // Passing them cleanly without writing depth preserves terrain's terrace
  // depths while preventing flat-ground z-fighting across zoom levels and
  // depth rejection on raised terraces.
  if (${kind === 'generic' ? 'batch.terrainBatch == 0u' : kind !== 'terrain'} && batch.writesDepth == 0u && in.receiver.x < -0.5) {
    return SurfaceOut(shaded.color, shaded.emission, 0.0);
  }` : ''}
  let color = shaded.color;
  let screenSpace = (v_flags & RECORD_FLAG_SCREEN_SPACE) != 0u;
  // Reconstruct world Y from glFragCoord and frame uniforms rather than the
  // quad-interpolated varying so quads of different sizes agree bit-for-bit at
  // every pixel and fractional zoom.
  let depthY = select((frame.resolution.y - glFragCoord.y) / max(1e-5, frame.cameraScale) - frame.cameraXy.y, in.world.y, screenSpace);
${kind !== 'terrain' ? `  var h = batch.supportH + select(0.0, max(0.0, in.receiver.x - depthY), in.receiver.x > -0.5);
${kind === 'generic' ? `  if (batch.terrainBatch != 0u) {
    h = terraceHit.x;
  } else ` : '  '}if ((v_flags & RECORD_FLAG_SURFACE_CODE) != 0u && batch.hasOccluderMap != 0u) {
    let pixel = textureSampleLevel(occluderMap, albedoSampler, clamp(in.uv, in.uvClamp.xy, in.uvClamp.zw), 0.0);
    if (pixel.a > 0.0) { h = batch.supportH + round(pixel.r * 255.0); }
  }
  let surfUv = clamp(in.uv, in.uvClamp.xy, in.uvClamp.zw);
  let surfV1 = sampleSurfaceV1(surfUv);
  if (surfV1.valid) {
    h = batch.supportH + surfV1.heightPx;
  }` : `  let h = terraceHit.x;`}
  let Y = 2.0 * (depthY + h);
  // Keep standing sprites strictly in front of coplanar terrain (h = 0, rank 0)
  // — including prop legs below footY and surfacePage ground aprons tested with
  // depthCompare 'less' — while keeping the rank span below one H16 step.
  let rank = select(min(batch.sublayerRank, 7u) + 1u, 0u, ${kind === 'generic' ? 'batch.terrainBatch != 0u' : kind === 'terrain'});
  let D = Y + h / 2.0 + f32(rank) / 128.0;
  return SurfaceOut(color, shaded.emission, clamp((6144.0 - D) / 8192.0, 0.000001, 0.999999));
}
@fragment fn surfaceFs(in: VsOut) -> SurfaceOut { return surfaceFragment(in, false); }
@fragment fn surfaceRolesFs(in: VsOut) -> SurfaceOut { return surfaceFragment(in, true); }
`;
export const SURFACE_DEPTH_WGSL = surfaceDepthWgsl();

// Follows `sceneWgsl(true)` and `SURFACE_DEPTH_WGSL`: the capture word under the
// scene pass's own discards and depth.
export const CAPTURE_SURFACE_WGSL = /* wgsl */ `
struct CaptureSurfaceOut {
  @location(0) word: u32,
  @builtin(frag_depth) depth: f32,
}
@fragment fn captureSurfaceFs(in: VsOut) -> CaptureSurfaceOut {
  captureWord = in.word;
  let surface = surfaceFragment(in, false);
  return CaptureSurfaceOut(captureWord, surface.depth);
}
`;
