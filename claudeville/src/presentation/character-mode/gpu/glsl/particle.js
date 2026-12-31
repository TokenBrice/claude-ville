import {
    GRADE_GLSL, GPU_PARTICLE_SHAPES, SMOKE_PUFF_LIT_GAIN, SMOKE_PUFF_SHADE_GAIN, GPU_PARTICLE_MOTIF_SIZE,
    GPU_PARTICLE_FLAGS,
} from '../GpuWorldPolicy.js';
import { PARTICLE_EMISSION } from '../WorldLookConstants.js';
import { ATMOSPHERE_COURSES_GLSL } from './atmosphere.js';

// 0.6 — one instanced draw for every live world particle, after the record
// loop, depth-tested LEQUAL against the painter depth the sprite records
// wrote (and never writing it): a particle behind a nearer building front or
// body is hidden, one at or in front of its owner shows. Instances are laid
// out by GpuWorldPolicy (GPU_PARTICLE_INSTANCE_BYTES) and packed by
// ParticleSystem.packGpuInstances with the Canvas Particle.draw geometry, so
// both backends cut the same whole-texel rects.
export const PARTICLE_VERTEX = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec4 a_rect;
layout(location = 1) in float a_depthKey;
layout(location = 2) in vec4 a_color;
layout(location = 3) in uvec4 a_shape;
uniform vec3 u_camera;
uniform vec2 u_resolution;
out vec2 v_local;
out vec2 v_world;
flat out vec4 v_color;
flat out uvec4 v_shape;
flat out ivec2 v_size;
void main() {
    vec2 corner = vec2((gl_VertexID & 1) == 1 ? 1.0 : 0.0, gl_VertexID >= 2 ? 1.0 : 0.0);
    vec2 world = a_rect.xy + corner * a_rect.zw;
    vec2 screen = (world + u_camera.xy) * u_camera.z;
    vec2 clip = vec2(
        screen.x / max(1.0, u_resolution.x) * 2.0 - 1.0,
        1.0 - screen.y / max(1.0, u_resolution.y) * 2.0
    );
    gl_Position = vec4(clip, (1.0 - a_depthKey / 65535.0) * 2.0 - 1.0, 1.0);
    v_local = corner * a_rect.zw;
    v_world = world;
    v_color = a_color;
    v_shape = a_shape;
    v_size = ivec2(a_rect.zw + 0.5);
}`;

export const PARTICLE_FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2D;
precision highp int;
in vec2 v_local;
in vec2 v_world;
flat in vec4 v_color;
flat in uvec4 v_shape;
flat in ivec2 v_size;
layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outEmission;
uniform sampler2D u_motifs;
uniform vec2 u_resolution;
uniform vec3 u_camera;
uniform float u_coreEnergy;
${GRADE_GLSL}
${ATMOSPHERE_COURSES_GLSL}
float bayer2(vec2 a) {
    a = floor(a);
    return fract(dot(a, vec2(0.5, a.y * 0.75)));
}
float bayer4(vec2 p) {
    return bayer2(0.5 * p) * 0.25 + bayer2(p);
}
void main() {
    ivec2 cell = clamp(ivec2(floor(v_local)), ivec2(0), v_size - 1);
    vec3 rgb = v_color.rgb;
    uint shape = v_shape.x;
    if (shape == ${GPU_PARTICLE_SHAPES.smoke}u) {
        // 6.4 — a round smoke puff in three tones (ParticleSystem
        // smokePuffTone, same half-texel arithmetic): the lit rim faces the
        // upper-left key, the shade rim the lower right, both stepped from the
        // body tone by fixed per-channel gains before the grade.
        int radius = v_size.x / 2;
        int limit = 4 * radius * radius;
        ivec2 d = cell * 2 + 1 - 2 * radius;
        if (d.x * d.x + d.y * d.y > limit) discard;
        ivec2 lit = d - 2;
        ivec2 shade = d + (radius >= 4 ? 6 : 4);
        if (lit.x * lit.x + lit.y * lit.y > limit) {
            rgb = min(vec3(1.0), floor(rgb * 255.0 * vec3(${SMOKE_PUFF_LIT_GAIN.map((g) => g.toFixed(5)).join(', ')}) + 0.5) / 255.0);
        } else if (shade.x * shade.x + shade.y * shade.y > limit) {
            rgb = floor(rgb * 255.0 * vec3(${SMOKE_PUFF_SHADE_GAIN.map((g) => g.toFixed(5)).join(', ')}) + 0.5) / 255.0;
        }
    } else if (shape == ${GPU_PARTICLE_SHAPES.blob}u) {
        // A puff, not a tile: the four corner texels drop out.
        bool edgeX = cell.x == 0 || cell.x == v_size.x - 1;
        bool edgeY = cell.y == 0 || cell.y == v_size.y - 1;
        if (edgeX && edgeY) discard;
    } else if (shape == ${GPU_PARTICLE_SHAPES.wings}u) {
        // Two wing rects about a 1-texel body at half the wing's own value.
        if (cell.x == (v_size.x - 1) / 2) rgb = floor(floor(rgb * 255.0 + 0.5) * 0.5) / 255.0;
    } else if (shape == ${GPU_PARTICLE_SHAPES.motif}u) {
        ivec2 texel = ivec2(cell.x, int(v_shape.z) * ${GPU_PARTICLE_MOTIF_SIZE} + cell.y);
        if (texelFetch(u_motifs, texel, 0).r < 0.5) discard;
    }
    float alpha = v_color.a;
    if ((v_shape.y & ${GPU_PARTICLE_FLAGS.graded}u) != 0u) {
        // Matter (dust, smoke, leaves) takes the frame's C2 grade.
        vec2 px = nativePixel(vec2(gl_FragCoord.x, u_resolution.y - gl_FragCoord.y));
        rgb = applyGradeVignette(applyTimeGrade(rgb, true), px, u_nativeResolution);
    }
    // Light (embers, sparks, motes) keeps its colour and feeds bloom; its
    // emission alpha is its own coverage, so a fading spark never punches a
    // hole in the halo beneath it.
    vec3 emission = (v_shape.y & ${GPU_PARTICLE_FLAGS.emits}u) != 0u
        ? rgb * ${PARTICLE_EMISSION.toFixed(2)} * u_coreEnergy
        : vec3(0.0);
    // 1.4 + 1.6 — cloud courses and aerial haze on the world grid (colour
    // only; the bloom share above stays unshaded, as it was in the composite).
    vec2 artCell = floor(v_world);
    vec3 shaded = applyAtmosphereCourses(rgb, artCell, bayer4(artCell), (artCell.y + 0.5 + u_camera.y) * u_camera.z, false);
    outColor = vec4(shaded * alpha, alpha);
    outEmission = vec4(emission * alpha, alpha);
}`;
