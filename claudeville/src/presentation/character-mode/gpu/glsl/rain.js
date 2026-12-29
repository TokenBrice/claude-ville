import { TILE_WIDTH, TILE_HEIGHT, MAP_SIZE } from '../../../../config/constants.js';
import { RAIN_UNIFORM_FLAGS, RAIN_GROUND_CELL, RAIN_DRIFT_SLOPE } from '../../WeatherRenderer.js';
import { GPU_DEPTH_SORT_Y_MIN, GPU_DEPTH_KEY_STEPS_PER_PX, GPU_DEPTH_KEY_MAX } from '../GpuWorldPolicy.js';
import { RAIN_LAYER_TABLE, rainF, rainLayerChoice, rainFrameChoice, RAIN_SPLASH_BITS } from '../GpuWorldRendererShared.js';

// RN-1 — rain in the world (look `rn1`, WeatherRenderer `gpuRainField`): one
// instanced draw after the particles, two quads per ground cell of the view
// (the streak, then its splash), LEQUAL against the painter depth and never
// writing it, so a streak passes behind every building front, tower and
// crown nearer than its ground point. No attributes and no per-frame
// packing: the cell's ground point, layer, length and fall offset are hashes
// of the cell and the weather seed. The overlay's grammar on the world grid:
// a streak is one texel per row stepping sideways round(row x lean), the far
// layer dashed, in the overlay's ungraded rain colours and alphas; a splash
// is the overlay's three-frame 7x4 crown on open ground (the R8 tile mask),
// held on its ring frame under reduced motion. Nothing feeds bloom.
const RT = RAIN_LAYER_TABLE;
const RAIN_HASH_GLSL = `
uint rainHash(uint v) {
    uint x = v;
    x ^= x >> 16u;
    x *= 0x7feb352du;
    x ^= x >> 15u;
    x *= 0x846ca68bu;
    x ^= x >> 16u;
    return x;
}
float rainU01(uint h) {
    return float(h >> 8u) / 16777216.0;
}`;

export const RAIN_VERTEX = `#version 300 es
precision highp float;
precision highp sampler2D;
precision highp int;
uniform vec3 u_camera;
uniform vec2 u_resolution;
// (cell x0, cell y0, cols, seed), (density, fall height, drift, lean),
// (phase far, mid, near, alpha scale), (splash share, frame fraction,
// splash alpha, flags: 1 static, 2 mask).
uniform vec4 u_rainView;
uniform vec4 u_rainFall;
uniform vec4 u_rainPhase;
uniform vec4 u_rainSplash;
uniform sampler2D u_rainMask;
out vec2 v_local;
flat out vec4 v_color;
flat out ivec4 v_shape;
flat out float v_lean;
${RAIN_HASH_GLSL}
void main() {
    int quad = gl_VertexID / 6;
    int vi = gl_VertexID - quad * 6;
    vec2 corner = vec2(vi == 1 || vi >= 4 ? 1.0 : 0.0, vi == 2 || vi == 3 || vi == 5 ? 1.0 : 0.0);
    int cols = max(1, int(u_rainView.z));
    int cx = int(u_rainView.x) + gl_InstanceID % cols;
    int cy = int(u_rainView.y) + gl_InstanceID / cols;
    uint h = rainHash((uint(cx + 32768) * 0x8da6b343u) ^ (uint(cy + 32768) * 0xd8163841u) ^ uint(u_rainView.w));
    uint flags = uint(u_rainSplash.w + 0.5);
    bool still = (flags & ${RAIN_UNIFORM_FLAGS.static}u) != 0u;
    float pick = rainU01(rainHash(h ^ 0x68e31da4u));
    int layer = still ? 1 : (pick < ${rainF(RT.cut0)} ? 0 : (pick < ${rainF(RT.cut1)} ? 1 : 2));
    vec2 ground = vec2(float(cx), float(cy)) * ${RAIN_GROUND_CELL}.0
        + floor(vec2(rainU01(rainHash(h + 1u)), rainU01(rainHash(h + 2u))) * ${RAIN_GROUND_CELL}.0);
    float phase = layer == 0 ? u_rainPhase.x : (layer == 1 ? u_rainPhase.y : u_rainPhase.z);
    float fall = fract(phase + rainU01(rainHash(h + 3u)));
    bool streak = rainU01(h) < u_rainFall.x;
    vec2 origin = vec2(0.0);
    vec2 size = vec2(0.0);
    vec4 color = vec4(0.0);
    ivec4 shape = ivec4(-1, 0, 0, 0);
    float leanOut = 0.0;
    if (quad == 0 && streak) {
        float windMul = ${rainLayerChoice(RT.windMul)};
        float lean = clamp(u_rainFall.w * 0.8 * windMul, -1.5, 1.5);
        int minCells = ${rainLayerChoice(RT.minCells)};
        int maxCells = ${rainLayerChoice(RT.maxCells)};
        int cells = minCells + int(floor(rainU01(rainHash(h + 4u)) * float(maxCells - minCells + 1)));
        float height = u_rainFall.y * (1.0 - fall);
        float bottomY = floor(ground.y - height);
        float bottomX = floor(ground.x - height * u_rainFall.z * windMul * ${rainF(RAIN_DRIFT_SLOPE)});
        float tail = floor(float(cells - 1) * lean + 0.5);
        float left = min(0.0, tail);
        origin = vec2(bottomX - tail + left, bottomY - float(cells - 1));
        size = vec2(abs(tail) + 1.0, float(cells));
        color = vec4(${rainLayerChoice(RT.rgb.map(rgb => `vec3(${rgb})`))}, ${rainLayerChoice(RT.alpha)} * u_rainPhase.w);
        shape = ivec4(0, int(left), ${rainLayerChoice(RT.dashed)}, 0);
        leanOut = lean;
    } else if (quad == 1 && (flags & ${RAIN_UNIFORM_FLAGS.mask}u) != 0u
        && rainU01(rainHash(h + 5u)) < u_rainSplash.x) {
        float speedMul = ${rainLayerChoice(RT.speedMul)};
        int frame = still ? 2 : int(floor(fall / max(u_rainSplash.y * speedMul, 0.000001)));
        vec2 iso = vec2(ground.x / ${TILE_WIDTH / 2}.0 + ground.y / ${TILE_HEIGHT / 2}.0, ground.y / ${TILE_HEIGHT / 2}.0 - ground.x / ${TILE_WIDTH / 2}.0) * 0.5;
        ivec2 tile = ivec2(floor(iso + 0.5));
        if (frame < 3 && tile.x >= 0 && tile.y >= 0 && tile.x < ${MAP_SIZE} && tile.y < ${MAP_SIZE}
            && texelFetch(u_rainMask, tile, 0).r > 0.5) {
            origin = ground - vec2(3.0, 3.0);
            size = vec2(7.0, 4.0);
            color = vec4(0.0, 0.0, 0.0, u_rainSplash.z);
            shape = ivec4(1, frame, 0, 0);
        }
    }
    v_local = corner * size;
    v_color = color;
    v_shape = shape;
    v_lean = leanOut;
    if (shape.x < 0) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
    }
    vec2 world = origin + corner * size;
    vec2 screen = (world + u_camera.xy) * u_camera.z;
    vec2 clip = vec2(
        screen.x / max(1.0, u_resolution.x) * 2.0 - 1.0,
        1.0 - screen.y / max(1.0, u_resolution.y) * 2.0
    );
    float key = clamp(floor((ground.y - (${GPU_DEPTH_SORT_Y_MIN}.0)) * ${GPU_DEPTH_KEY_STEPS_PER_PX}.0 + 0.5), 0.0, ${GPU_DEPTH_KEY_MAX}.0);
    gl_Position = vec4(clip, (1.0 - key / ${GPU_DEPTH_KEY_MAX}.0) * 2.0 - 1.0, 1.0);
}`;

export const RAIN_FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
in vec2 v_local;
flat in vec4 v_color;
flat in ivec4 v_shape;
flat in float v_lean;
layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outEmission;
void main() {
    ivec2 cell = ivec2(floor(v_local));
    vec3 rgb = v_color.rgb;
    if (v_shape.x == 0) {
        if (cell.x != int(floor(float(cell.y) * v_lean + 0.5)) - v_shape.y) discard;
        if (v_shape.z != 0 && (cell.y & 1) == 1) discard;
    } else {
        int frame = v_shape.y;
        uint bit = 1u << uint(cell.y * 7 + cell.x);
        if ((${rainFrameChoice(RAIN_SPLASH_BITS.light)} & bit) != 0u) {
            rgb = vec3(${RT.light});
        } else if ((${rainFrameChoice(RAIN_SPLASH_BITS.dim)} & bit) != 0u) {
            rgb = vec3(${RT.dim});
        } else {
            discard;
        }
    }
    outColor = vec4(rgb * v_color.a, v_color.a);
    outEmission = vec4(0.0);
}`;
