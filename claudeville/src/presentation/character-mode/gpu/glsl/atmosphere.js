import { MIST } from '../GpuFrameState.js';
import { CLOUD_INT_CONSTANTS, CLOUD_PLANE } from '../GpuWorldPolicy.js';

// 1.4 + 1.6 — the world-locked cloud-shadow courses and the screen-Y aerial
// haze, quantized on one art pixel `cell`: a sprite record's own texel grid
// (its V9 origin fraction), the world grid for ground records and particles.
// They ran in the composite on the world grid, which split a body resting
// between world texels into 2+1 px sub-blocks. Per record the maths is the
// same: the cloud course is a multiply and the haze an affine map, so painter
// blending of the premultiplied records lands on the composite's old result
// on the world grid. The haze reads its screen row at the cell centre
// (`cellCentreY`, top-left px), so a course never changes inside one texel.
// Additive records (the ground haze field) take the multiply and the haze's
// scale, never its colour lift.
// 3.4 — the cloud field is the tile at two scales, `max(n1, 0.9 n2)` with n2
// 1.75x larger and offset (GpuWorldPolicy CLOUD_SECOND_OCTAVE), so the
// field repeats only every CLOUD_FIELD_PERIOD (7168 world px), wider than a
// 5120 z1 view; the thresholds are calibrated on that combined field. The
// open sea (COMPOSITE_FRAGMENT) calls the same helpers on the world grid, so
// a cloud edge crosses the coastline with no seam and no hue step.
// MS-1 (look `ms1`) — low mist with a top (GpuFrameState MIST, resolveMist):
// the top is a function of the ground point (the coast field's nearness to
// water, two stretched reads of the cloud tile drifting on the one wind), and
// a texel takes stepped courses by how far its own height above ground lies
// below it, so wall bases, quays, decks and water sit in banded mist while
// roofs, crowns, masts and upper bodies stand clear. Solid courses; the
// world-anchored ordered dither lies only in a seam scaled by the depth's
// slope per 2-px mist cell (the spike's fixed 0.8-course seam mottled flat
// water). The scene fragment and the open sea (height 0) call it; at u_mist.w
// 0 neither does and today's screen-Y veil runs. Of today's five fog layers
// the mist replaces the veil, the `ground:fog` banks and the `ground:haze`
// field (WorldFrameRenderer drops both records; the dawn mist feeds the
// density); the overlay wash (WeatherRenderer) and the aerial haze
// (applyAerialHaze, C2 aerial perspective) stay. Needs u_cloudTile and
// GRADE_LUMA. WGSL twin: wgsl/atmosphere.js MIST_WGSL.
const mistNumber = value => value.toFixed(2);
export const MIST_GLSL = `
// x: density (0 = none), yz: the wind drift (world px, whole mist cells),
// w: the look strength (0 = today's veil and fog-bank records).
uniform vec4 u_mist;
// MS-2 — the burn-off shares (land, sea) of the top (WeatherRenderer
// mistBurnFor; (1, 1) = MS-1's top): the land clears first as the sun climbs.
uniform vec2 u_mistBurn;
float mistTopAt(vec2 ground, float near) {
    vec2 p = floor(ground * 0.5) * 2.0 + u_mist.yz;
    float n1 = textureLod(u_cloudTile, fract(p / vec2(${MIST.scaleA.map(mistNumber).join(', ')})), 0.0).r;
    float n2 = textureLod(u_cloudTile, fract(p / vec2(${MIST.scaleB.map(mistNumber).join(', ')}) + vec2(${MIST.offsetB.map(mistNumber).join(', ')})), 0.0).r;
    float swell = clamp((0.55 * n1 + 0.45 * n2 - 0.30) / 0.30, 0.0, 1.0);
    return u_mist.x * u_mist.w * mix(${mistNumber(MIST.inland)} * u_mistBurn.x, u_mistBurn.y, near) * (${mistNumber(MIST.topBase)} + ${mistNumber(MIST.topSwell)} * swell);
}
// Course 0-3 for a point depth world px below the top: course 1 from the top
// down, each ${MIST.coursePx} px deep; the ordered dither only in a seam above each
// course edge as wide as the depth's own change per mist cell.
float mistCourseAt(float depth, float slope, float order) {
    float f = max(depth / ${mistNumber(MIST.coursePx)} + 1.0, 0.0);
    float k = floor(f);
    float seam = clamp(slope / ${mistNumber(MIST.coursePx)}, ${mistNumber(MIST.seamMin)}, 0.5);
    if (f - k > 1.0 - seam && (f - k - (1.0 - seam)) / seam > order) k += 1.0;
    return min(k, 3.0);
}
// The course of a texel h world px above ground; an upright texel's own
// height adds 2 px per cell to the slope; the top's slope is read from two
// neighbour cells only in the upper half of a course (where a seam can lie).
float mistCourse(vec2 ground, float h, float near, bool upright, float order) {
    float top = mistTopAt(ground, near);
    float f = max((top - h) / ${mistNumber(MIST.coursePx)} + 1.0, 0.0);
    float slope = upright ? 2.0 : 0.0;
    if (f - floor(f) > 0.5) {
        slope += max(abs(mistTopAt(ground + vec2(2.0, 0.0), near) - top), abs(mistTopAt(ground + vec2(0.0, 2.0), near) - top));
    }
    float k = mistCourseAt(top - h, slope, order);
    // r6 — under one course of top, the first course lies only where the top
    // reaches ${MIST.thin} of a course; the ordered dither breaks that edge
    // and nothing else. (As a fill of top / course > order it set one texel
    // in sixteen over the whole land for as long as a thin mist lay.)
    if (top < ${mistNumber(MIST.coursePx)} && (top / ${mistNumber(MIST.coursePx)} - ${mistNumber(MIST.thin)}) / ${mistNumber(MIST.seamMin)} <= order) k = 0.0;
    return k;
}
// Toward the C2 fog colour by course; the luma rise held under
// ${MIST.riseShare} of the way to the fog colour + ${MIST.riseFloor} (today's top bank course under
// the old veil's cap). Additive records only dim: mist adds no light.
vec3 applyMist(vec3 color, float course, vec3 fogColor, bool additive) {
    if (course < 0.5) return color;
    float w = course < 1.5 ? ${mistNumber(MIST.courseMix[0])} : course < 2.5 ? ${mistNumber(MIST.courseMix[1])} : ${mistNumber(MIST.courseMix[2])};
    if (additive) return color * (1.0 - w);
    vec3 misted = mix(color, fogColor, w);
    float rise = dot(misted - color, GRADE_LUMA);
    float cap = ${mistNumber(MIST.riseShare)} * max(dot(fogColor - color, GRADE_LUMA), 0.0) + ${mistNumber(MIST.riseFloor)};
    if (rise > cap) misted = mix(color, misted, cap / rise);
    return misted;
}`;
export const ATMOSPHERE_COURSES_GLSL = `
uniform vec2 u_nativeResolution;
uniform vec2 u_fxPad;
uniform float u_fxDivisor;
vec2 nativePixel(vec2 p) { return p * u_fxDivisor - u_fxPad; }

uniform sampler2D u_cloudTile;
int cloudTileByte(int x, int y) {
    return int(texelFetch(u_cloudTile, ivec2(x & 255, y & 255), 0).r * 255.0 + 0.5);
}
int cloudTileBilinear16(ivec2 u16) {
    ivec2 s = (u16 - ivec2(128)) & ivec2(65535);
    ivec2 t0 = s >> 8;
    ivec2 f = s & ivec2(255);
    int a = cloudTileByte(t0.x, t0.y);
    int b = cloudTileByte(t0.x + 1, t0.y);
    int c = cloudTileByte(t0.x, t0.y + 1);
    int d = cloudTileByte(t0.x + 1, t0.y + 1);
    int top = a * 256 + (b - a) * f.x;
    int bot = c * 256 + (d - c) * f.x;
    return top * 256 + (bot - top) * f.y;
}
// xy: world-space drift offset (world px, wrapped to CLOUD_FIELD_PERIOD),
// z: darkening per course (0 = off).
uniform vec4 u_cloud;
// W6.3 — a lone fair-weather cumulus: xy the field point under its centre
// (the drift puts it there), z its radius in world px (0 = the field as is).
// Inside, the field leans on a dome (0.3 field + 0.7 dome), so one soft
// patch shows instead of the field's 1024 px lattice of peaks.
uniform vec4 u_cloudLone;
// Noise thresholds for course 1/2/3 at the current cover.
uniform vec3 u_cloudThresholds;
// rgb: C2 horizon haze, a: strength at the top of the frame (0 = off).
uniform vec4 u_haze;
// Vertical reach of screen-Y aerial haze (0.30 clear -> 0.55 fog).
uniform float u_hazeStart;
// SEA-1 — u_cloud.w is the sea1 look strength: above 0 the field lies on the
// ground plane (GpuWorldPolicy CLOUD_PLANE; u_cloud.xy then in plane units).
// PERF-01 — branchless unsigned integer bilinear constants derived from
// CLOUD_INT_CONSTANTS so GLSL, WGSL and JS cloudFieldAt match identically.
int cloudNoiseIntAt(ivec2 ic) {
    bool on = u_cloud.w > 0.0;
    uvec2 per = on ? uvec2(${CLOUD_INT_CONSTANTS.planePeriod[0]}u, ${CLOUD_INT_CONSTANTS.planePeriod[1]}u) : uvec2(${CLOUD_INT_CONSTANTS.periodPx}u);
    uvec2 sc = on ? uvec2(${CLOUD_INT_CONSTANTS.planeScale100[0]}u, ${CLOUD_INT_CONSTANTS.planeScale100[1]}u) : uvec2(${CLOUD_INT_CONSTANTS.u16PerPx * 100}u);
    uvec2 hf = on ? uvec2(${CLOUD_INT_CONSTANTS.planeHalf100[0] + 50}u, ${CLOUD_INT_CONSTANTS.planeHalf100[1] + 50}u) : uvec2(${CLOUD_INT_CONSTANTS.u16Half * 100 + 50}u);
    uvec2 iw = uvec2(ic + ivec2(${CLOUD_INT_CONSTANTS.shiftLcm})) % per;
    uvec2 base = (iw * sc + hf) / 100u;
    uvec2 icloud = uvec2(ivec2(floor(u_cloud.xy * ${CLOUD_INT_CONSTANTS.u16PerPx.toFixed(1)} + 0.5)) + ivec2(${CLOUD_INT_CONSTANTS.periodU16}));
    uvec2 ip = (base + icloud) % ${CLOUD_INT_CONSTANTS.periodU16}u;
    int n1 = cloudTileBilinear16(ivec2(ip & 65535u));
    uvec2 u2 = ((ip * ${CLOUD_INT_CONSTANTS.oct2Num}u + ${CLOUD_INT_CONSTANTS.oct2Half}u) / ${CLOUD_INT_CONSTANTS.oct2Den}u
        + uvec2(${CLOUD_INT_CONSTANTS.oct2OffsetU16[0]}u, ${CLOUD_INT_CONSTANTS.oct2OffsetU16[1]}u)) & 65535u;
    uint b2 = uint(cloudTileBilinear16(ivec2(u2)));
    int n2 = int((b2 * ${CLOUD_INT_CONSTANTS.oct2WeightNum}u + ${Math.floor(CLOUD_INT_CONSTANTS.oct2WeightDen / 2)}u) / ${CLOUD_INT_CONSTANTS.oct2WeightDen}u);
    return max(n1, n2);
}
float cloudNoiseAt(vec2 cell) {
    ivec2 ic = ivec2(floor(cell));
    float n = float(cloudNoiseIntAt(ic)) / 16711680.0;
    if (u_cloudLone.z > 0.0) {
        vec2 p = cell + 0.5 + u_cloud.xy;
        if (u_cloud.w > 0.0) p = (cell + 0.5) * vec2(${CLOUD_PLANE.map(v => v.toFixed(2)).join(', ')}) + u_cloud.xy;
        vec2 d = p - u_cloudLone.xy;
        d -= 7168.0 * floor(d / 7168.0 + 0.5);
        n = mix(n, 1.0 - length(d) / u_cloudLone.z, 0.7);
    }
    return n;
}
// Solid courses, dithered only in a 1-2 texel seam at each edge.
float cloudSeamField(vec2 cell, float n, float order, float seamAt) {
    if (seamAt == 2.0) {
        vec2 p = cell + 0.5 + u_cloudLone.xy;
        if (u_cloudLone.z > 0.0) p = vec2(2100.0, 1000.0) + (cell + 0.5 - u_cloudLone.xy) * (120.0 / u_cloudLone.z);
        vec2 uv = fract(p / vec2(3200.0, 1280.0));
        float id = round(texelFetch(u_cloudTile, ivec2(floor(uv * 256.0)), 0).g * 255.0);
        if (id == 0.0 || (u_cloudLone.z > 0.0 ? id != 4.0 : id > u_cloudLone.w)) return 0.0;
        float d = textureLod(u_cloudTile, uv, 0.0).b * (255.0 / 128.0) + (order - 0.5) * 0.08;
        return d <= 0.55 ? u_cloudThresholds.y : d <= 1.0 ? u_cloudThresholds.x : 0.0;
    }
    if (u_cloud.w <= 0.0) { return min(n, u_cloudThresholds.x - 0.001); }
    float near = min(min(abs(n - u_cloudThresholds.x), abs(n - u_cloudThresholds.y)),
        min(abs(n - u_cloudThresholds.z), abs(n - seamAt)));
    if (near > 0.03) return n;
    if (u_cloudLone.z <= 0.0) {
        ivec2 ic = ivec2(floor(cell));
        int n0 = int(floor(n * 16711680.0 + 0.5));
        int slope = max(abs(cloudNoiseIntAt(ic + ivec2(1, 0)) - n0), abs(cloudNoiseIntAt(ic + ivec2(0, 1)) - n0));
        int ord16 = int(floor(order * 16.0 + 0.5)) - 8;
        return float(n0 + (ord16 * slope) / 8) / 16711680.0;
    }
    float slope = max(abs(cloudNoiseAt(cell + vec2(1.0, 0.0)) - n), abs(cloudNoiseAt(cell + vec2(0.0, 1.0)) - n));
    return n + (order - 0.5) * 2.0 * slope;
}
float cloudCourseAt(float m) {
    return step(u_cloudThresholds.x, m) + step(u_cloudThresholds.y, m) + step(u_cloudThresholds.z, m);
}
// Slightly cool shade: blue loses less than red.
vec3 applyCloudCourse(vec3 color, float course) {
    return color * (vec3(1.0) - course * u_cloud.z * 0.64);
}
// 48 solid haze courses down the upper frame; each hands to the next in a
// two-texel ordered seam (its height from the curve's slope at this row), so
// the haze never lays a full-field checker over flat water.
vec3 applyAerialHaze(vec3 color, float order, float cellCentreY, bool additive) {
    if (u_haze.a > 0.0) {
        float yTop = (cellCentreY * u_fxDivisor - u_fxPad.y) / max(1.0, u_nativeResolution.y);
        float hazeStart = max(0.05, u_hazeStart);
        float t = clamp((hazeStart - yTop) / hazeStart, 0.0, 1.0);
        float level = pow(t, 1.4) * u_haze.a * 48.0;
        float perTexel = 48.0 * u_haze.a * 1.4 * pow(max(t, 1e-4), 0.4) / (hazeStart * max(1.0, u_nativeResolution.y)) * max(1.0, u_camera.z * u_fxDivisor);
        float seam = clamp(2.0 * perTexel, 1e-3, 1.0);
        float k = floor(level);
        float f = level - k;
        if (f > 1.0 - seam && (f - (1.0 - seam)) / seam > order) k += 1.0;
        float haze = k / 48.0;
        if (haze > 0.0) {
            float l = dot(color, vec3(0.2126, 0.7152, 0.0722));
            // NE v0.67.1 C — clear day (0.30) -> haze * 3.0; clear night (0.35) -> haze * 4.0; overcast/fog (0.55) -> haze * 8.0.
            float clearAir = clamp((0.55 - hazeStart) / 0.25, 0.0, 1.0);
            color = mix(color, mix(vec3(l), color, 0.8), min(1.0, haze * mix(8.0, 3.0, clearAir)));
            color = additive ? color * (1.0 - haze) : mix(color, u_haze.rgb, haze);
        }
    }
    return color;
}
vec3 applyAtmosphereCourses(vec3 color, vec2 cell, float order, float cellCentreY, bool additive) {
    if (u_cloud.z > 0.0) color = applyCloudCourse(color, cloudCourseAt(cloudSeamField(cell, cloudNoiseAt(cell), order, 2.0)));
    return applyAerialHaze(color, order, cellCentreY, additive);
}
${MIST_GLSL}`;
export const ATMOSPHERE_COURSE_UNIFORM_NAMES = ['u_nativeResolution', 'u_fxPad', 'u_fxDivisor', 'u_cloudTile', 'u_cloud', 'u_cloudThresholds', 'u_haze', 'u_hazeStart', 'u_cloudLone', 'u_mist', 'u_mistBurn'];
