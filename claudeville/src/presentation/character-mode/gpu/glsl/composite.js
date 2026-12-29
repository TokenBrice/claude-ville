import {
    columnMajor, SRGB_TO_P3, OKLAB_LMS_FROM_LINEAR_SRGB, OKLAB_FROM_LMS_CBRT, LMS_CBRT_FROM_OKLAB,
    LINEAR_SRGB_FROM_OKLAB_LMS, EMISSION_LUMA, HDR_EMITTER_COURSE_LUMA, P3_ROLE_CHROMA,
} from '../../DisplayColor.js';
import { GRADE_GLSL, GPU_RECORD_FLAGS } from '../GpuWorldPolicy.js';
import { ATMOSPHERE_COURSES_GLSL } from './atmosphere.js';
import { OPEN_SEA_GLSL } from './openSea.js';
import { FAT_TAPS_GLSL } from './scene.js';
import { WATER_MOOD_GLSL, SEA_SWELL_GLSL, SEA_WEATHER_GLSL, WATER_PALETTE_GLSL } from './water.js';

// 0.1 — debug-only injected GPU load (`setDebugLoad`, `?gpuLoad=N`): one
// composite-sized pass (a scene fetch and ~20 ALU) that adds exactly zero,
// which no compiler can prove, so every pass executes and the frame is
// unchanged. Additive blending also keeps TBDR hidden-surface removal from
// culling the stacked full-screen draws.
export const DEBUG_LOAD_FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 v_uv;
layout(location = 0) out vec4 outColor;
uniform sampler2D u_scene;
void main() {
    vec3 c = texture(u_scene, v_uv).rgb;
    float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    vec3 g = mix(vec3(l), c * vec3(0.9, 0.95, 1.05) + vec3(0.02), 0.7);
    g = pow(max(g, vec3(0.0)), vec3(1.08));
    outColor = vec4(max(g - vec3(4.0), vec3(0.0)), 0.0);
}`;

// The shared record vertex stage.

export const FULLSCREEN_VERTEX = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[](vec2(-1.0,-1.0), vec2(3.0,-1.0), vec2(-1.0,3.0));
const vec2 UV[3] = vec2[](vec2(0.0,0.0), vec2(2.0,0.0), vec2(0.0,2.0));
out vec2 v_uv;
void main() {
    gl_Position = vec4(POS[gl_VertexID], 0.0, 1.0);
    v_uv = UV[gl_VertexID];
}`;

// Wave 10 S5 / T1 (contract §7.4) — the attention-mark pass: the V9 mark
// records (AttentionPlates `attentionMarkRecords`, flag screenSpace, rects in
// backing pixels) drawn after the composite onto the presented frame, so no
// grade, fog, flash, bloom or particle ever touches them, exactly like the
// ungraded overlay they replace. Every mark texel is opaque or empty, so the
// premultiplied source-over leaves the texel's own bytes (or the frame). The
// §7.1 role rides the record flags (actionMark = role 2); 10.2's mark gain
// applies here, per record — the SDR frame writes the texel unchanged.
export const MARK_FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2D;
precision highp int;
in vec2 v_uv;
flat in vec4 v_uvClamp;
layout(location = 0) out vec4 outColor;
uniform sampler2D u_albedo;
void main() {
    vec4 texel = texture(u_albedo, clamp(v_uv, v_uvClamp.xy, v_uvClamp.zw));
    outColor = vec4(texel.rgb * texel.a, texel.a);
}`;

export const COMPOSITE_FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2D;
precision highp int;
in vec2 v_uv;
layout(location = 0) out vec4 outColor;
uniform sampler2D u_scene;
uniform sampler2D u_bloom;
uniform float u_bloomStrength;
// 0.10 — the lightning flash as an exposure step: the island is multiplied by
// (1 + u_flash) per channel, the same scale the 2D backdrop takes (0 = none).
// The cloud courses and aerial haze are shaded per record
// (ATMOSPHERE_COURSES_GLSL), on each record's own texel grid.
uniform vec3 u_flash;
// The camera (offset xy, zoom z) and backing size, for world-grid shading.
uniform vec3 u_camera;
uniform vec2 u_resolution;
// 4.6 — a flight frame (fractional k or camera offset): the open sea's world
// texels take the scene's coverage seams.
uniform bool u_fatPixels;
${FAT_TAPS_GLSL}
${GRADE_GLSL}
${ATMOSPHERE_COURSES_GLSL}
${WATER_MOOD_GLSL}
uniform vec4 u_glint;
${SEA_SWELL_GLSL}
${SEA_WEATHER_GLSL}
${WATER_PALETTE_GLSL}
${OPEN_SEA_GLSL}
void main() {
    vec4 scene = texture(u_scene, clamp(v_uv, vec2(0.0), vec2(1.0)));
    vec3 bloom = vec3(0.0);
    if (u_bloomStrength != 0.0) {
        bloom = texture(u_bloom, clamp(v_uv, vec2(0.0), vec2(1.0))).rgb;
    }
    vec3 color = scene.rgb;
    float alpha = scene.a;
    // 3.3 — the open sea below the horizon, under everything the scene drew.
    if (u_seaOn && alpha < 1.0) {
        vec2 fragPx = vec2(gl_FragCoord.x, u_resolution.y - gl_FragCoord.y);
        vec2 world = fragPx / u_camera.z - u_camera.xy;
        FatTaps taps = FatTaps(floor(world), vec2(0.0));
        if (u_fatPixels) taps = fatTaps(world, vec2(1.0 / u_camera.z));
        if (fatSeam(taps)) {
            // 4.6 — a pixel a world-texel seam crosses: each covered cell's
            // shade by coverage; cells above the horizon are clear sky.
            vec4 sea = vec4(0.0);
            for (int i = 0; i < 4; i++) {
                float w = fatTapWeight(taps, i);
                vec2 cell = taps.base + fatTapOffset(i);
                if (w > 0.0 && cell.y >= OPEN_SEA_HORIZON_Y) sea += vec4(shadeOpenSea(cell), 1.0) * w;
            }
            color += sea.rgb * (1.0 - alpha);
            alpha += sea.a * (1.0 - alpha);
        } else if (world.y >= OPEN_SEA_HORIZON_Y) {
            color += shadeOpenSea(floor(world)) * (1.0 - alpha);
            alpha = 1.0;
        }
    }
    color *= vec3(1.0) + u_flash;
    outColor = vec4(color + bloom * u_bloomStrength, alpha);
}`;

// 10.3 (contract §7.5) — the P3 twins of the composite and the mark pass,
// derived from the shipped sources (which stay untouched: an sRGB screen
// never compiles these). The end of the frame becomes Display P3 numbers for
// the same colour (`drawingBufferColorSpace = 'display-p3'`); role-1 pixels
// (the emission MRT's alpha is the batch role, as on WebGPU: a building/prop
// emitter batch with an authored emissive sidecar, never a character) on an
// emitter course (luma >= 0.10) and action-needed mark records gain OKLab
// chroma x1.22 at their own lightness and hue. HDR never reaches WebGL (no
// drawing-buffer tone mapping).
export const P3_EMISSION_UNIT = 4;
const DISPLAY_COLOR_GLSL = `
const mat3 SRGB_TO_P3 = mat3(${columnMajor(SRGB_TO_P3)});
const mat3 OKLAB_LMS = mat3(${columnMajor(OKLAB_LMS_FROM_LINEAR_SRGB, 10)});
const mat3 OKLAB_LAB = mat3(${columnMajor(OKLAB_FROM_LMS_CBRT, 10)});
const mat3 OKLAB_LMS_INV = mat3(${columnMajor(LMS_CBRT_FROM_OKLAB, 10)});
const mat3 OKLAB_RGB = mat3(${columnMajor(LINEAR_SRGB_FROM_OKLAB_LMS, 10)});
const vec3 EMISSION_LUMA = vec3(${EMISSION_LUMA.join(', ')});
const float EMISSION_COURSE_LUMA = ${HDR_EMITTER_COURSE_LUMA[0].toFixed(2)};
const float P3_ROLE_CHROMA = ${P3_ROLE_CHROMA.toFixed(2)};
vec3 srgbEotf(vec3 c) { return mix(pow((c + 0.055) / 1.055, vec3(2.4)), c / 12.92, vec3(lessThanEqual(c, vec3(0.04045)))); }
vec3 srgbOetf(vec3 c) {
    c = max(c, vec3(0.0));
    return mix(1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, 12.92 * c, vec3(lessThanEqual(c, vec3(0.0031308))));
}
vec3 oklabFromLinearSrgb(vec3 c) {
    vec3 lms = OKLAB_LMS * c;
    return OKLAB_LAB * (sign(lms) * pow(abs(lms), vec3(1.0 / 3.0)));
}
vec3 p3FromOklab(vec3 lab) {
    vec3 lms = OKLAB_LMS_INV * lab;
    return SRGB_TO_P3 * (OKLAB_RGB * (lms * lms * lms));
}
bool outsideUnit(vec3 c) { return any(lessThan(c, vec3(-1e-4))) || any(greaterThan(c, vec3(1.0 + 1e-4))); }
vec3 p3RoleChroma(vec3 lin) {
    vec3 lab = oklabFromLinearSrgb(lin);
    vec3 p3 = p3FromOklab(vec3(lab.x, lab.yz * P3_ROLE_CHROMA));
    if (outsideUnit(p3)) {
        p3 = SRGB_TO_P3 * lin;
        float lo = 1.0;
        float hi = P3_ROLE_CHROMA;
        for (int i = 0; i < 8; i++) {
            float mid = 0.5 * (lo + hi);
            vec3 t = p3FromOklab(vec3(lab.x, lab.yz * mid));
            if (outsideUnit(t)) { hi = mid; } else { lo = mid; p3 = t; }
        }
    }
    return clamp(p3, vec3(0.0), vec3(1.0));
}
`;

function p3Twin(source, declarations, finalLine, tail) {
    if (source.split(finalLine).length !== 2 || source.split('void main() {').length !== 2) {
        throw new Error('P3 twin: the shipped shader changed shape');
    }
    return source.replace('void main() {', `${declarations}${DISPLAY_COLOR_GLSL}void main() {`).replace(finalLine, tail);
}

export const COMPOSITE_P3_FRAGMENT = p3Twin(COMPOSITE_FRAGMENT,
    'uniform sampler2D u_emission;\nuniform bool u_roles;\n',
    '    outColor = vec4(color + bloom * u_bloomStrength, alpha);',
    `    vec3 rgb = clamp(color + bloom * u_bloomStrength, 0.0, 1.0);
    float a = clamp(alpha, 0.0, 1.0);
    // Additive bloom can exceed coverage, including over transparent sky.
    float scale = a > 0.0 && all(lessThanEqual(rgb, vec3(a))) ? a : 1.0;
    vec3 lin = srgbEotf(rgb / scale);
    vec4 emission = texelFetch(u_emission, ivec2(gl_FragCoord.xy), 0);
    bool role = u_roles && emission.a >= 0.5 && dot(emission.rgb, EMISSION_LUMA) >= EMISSION_COURSE_LUMA;
    lin = role ? p3RoleChroma(lin) : SRGB_TO_P3 * lin;
    outColor = vec4(srgbOetf(lin) * scale, a);`);

export const MARK_P3_FRAGMENT = p3Twin(MARK_FRAGMENT,
    'flat in uint v_flags;\n',
    '    outColor = vec4(texel.rgb * texel.a, texel.a);',
    `    vec3 lin = srgbEotf(texel.rgb);
    lin = (v_flags & ${GPU_RECORD_FLAGS.actionMark}u) != 0u ? p3RoleChroma(lin) : SRGB_TO_P3 * lin;
    outColor = vec4(srgbOetf(lin) * texel.a, texel.a);`);
