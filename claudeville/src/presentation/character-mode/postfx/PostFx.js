import { clampBetween as clamp } from '../../../domain/utils/ColorMath.js';
import { createPostFxLadder, POST_FX_LEVELS } from './PostFxLadder.js';
import {
    canvasPixelCount,
    gpuResourceAccounting,
    unifiedRendererResourceAccounting,
} from '../CanvasBudget.js';
import {
    GRADE_GLSL,
    GRADE_UNIFORM_NAMES,
    isAttentionLight,
    localLightPhaseForLighting,
    uploadGradeUniforms,
} from '../gpu/GpuWorldPolicy.js';
import { NEUTRAL_GRADE } from '../GradeEvaluator.js';
import { sourceEnergyFor } from '../AtmosphereState.js';

const MAX_LIGHTS = 48;
const MAX_HAZE_ANCHORS = 8;
const EMA_ALPHA = 0.1;
const GOD_RAY_SCALE = 0.25;

const FULLSCREEN_VERTEX = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[](
    vec2(-1.0, -1.0),
    vec2( 3.0, -1.0),
    vec2(-1.0,  3.0)
);
const vec2 UV[3] = vec2[](
    vec2(0.0, 0.0),
    vec2(2.0, 0.0),
    vec2(0.0, 2.0)
);
out vec2 v_uv;
void main() {
    gl_Position = vec4(POS[gl_VertexID], 0.0, 1.0);
    v_uv = UV[gl_VertexID];
}`;

const MAIN_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_uv;
layout(location = 0) out vec4 outColor;

uniform sampler2D u_source;
uniform sampler2D u_waterMask;
// V5 — the pools' ground-receiver mask (world px, one texel each): a pool
// lands only where it is set (open water, wall faces and roofs stay out).
// Origin and size are staged in backing px (the world rect through the
// camera: x zoom·dpr, plus the render offset), so a cell maps onto its own
// world texel.
uniform sampler2D u_poolMask;
uniform vec2 u_poolMaskOrigin;
uniform vec2 u_poolMaskSize;
uniform vec2 u_resolution;
uniform vec2 u_sourceTexel;
uniform vec2 u_maskTexel;
uniform vec2 u_rayTexel;
uniform vec2 u_flow;
uniform vec3 u_sun;
${GRADE_GLSL}
// Backing pixels per art pixel (zoom x dpr): light pools step on this grid.
uniform float u_artPixel;
// Where that grid starts (backing px, 0..u_artPixel): the camera's snapped
// render offset, so per-texel terms land on the texels the world drew.
uniform vec2 u_artOrigin;
uniform float u_time;
uniform float u_motionScale;
uniform bool u_reducedMotion;
uniform bool u_waterEnabled;
uniform bool u_displacementEnabled;
uniform bool u_godRaysEnabled;
uniform bool u_grainEnabled;
uniform int u_hazeCount;
uniform int u_lightCount;
// Slots [0, u_attentionCount) are action-needed lights.
uniform int u_attentionCount;
uniform vec4 u_haze[8];
uniform vec4 u_lights[48];
// V5 — per light: (height above the foot, face normal nx, ng, role code).
uniform vec4 u_lightGeo[48];
uniform vec4 u_lightColors[48];

float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
}

vec4 sourceAt(vec2 uv) {
    vec2 c = clamp(uv, vec2(0.0), vec2(1.0));
    return texture(u_source, vec2(c.x, 1.0 - c.y));
}

// Offsets are in art pixels (texels, the contract's +/-2 / +/-1 envelopes):
// each is rounded to whole texels and scaled to backing pixels, so a
// displaced texel moves as one block and the art grid never shears.
vec2 quantizedPixels(vec2 px) {
    vec2 a = floor(abs(px) + 0.5);
    return sign(px) * a * max(1.0, u_artPixel) * u_sourceTexel;
}

float waterAt(vec2 uv) {
    if (!u_waterEnabled) return 0.0;
    vec2 c = clamp(uv, vec2(0.0), vec2(1.0));
    return texture(u_waterMask, vec2(c.x, 1.0 - c.y)).r;
}

vec2 scenePixels() {
    // Feed coordinates are top-left; v_uv is the conventional bottom-left GL
    // coordinate, so this conversion keeps all masks and lights upright.
    return vec2(v_uv.x * u_resolution.x, (1.0 - v_uv.y) * u_resolution.y);
}

// The art-pixel cell under this fragment (index), and its centre in scene
// pixels.
vec2 artCell() {
    return floor((scenePixels() - u_artOrigin) / max(1.0, u_artPixel));
}

vec2 artCellPixels() {
    float art = max(1.0, u_artPixel);
    return (artCell() + 0.5) * art + u_artOrigin;
}

vec2 animatedPhase() {
    float phase = u_reducedMotion ? 0.37 : u_time * 0.001 * u_motionScale;
    return vec2(phase, phase * 1.6180339 + 0.7);
}

vec2 effectOffset(vec2 uv) {
    if (!u_displacementEnabled) return vec2(0.0);
    vec2 px = vec2(0.0);
    vec2 hazePx = vec2(0.0);
    vec2 phase = animatedPhase();
    // One displacement per art-pixel cell, never per backing pixel.
    vec2 cellPx = artCellPixels();
    float water = waterAt(uv);
    if (water > 0.001) {
        vec2 wave = vec2(
            sin(cellPx.y * 0.065 + phase.x * 2.2),
            cos(cellPx.x * 0.052 + phase.y * 1.7)
        );
        // Flow is capped to the contract's +/-2 texel displacement envelope.
        px += clamp(wave * u_flow * 2.0, vec2(-2.0), vec2(2.0)) * water;
    }
    for (int i = 0; i < 8; i++) {
        if (i >= u_hazeCount) break;
        vec4 anchor = u_haze[i];
        vec2 delta = cellPx - anchor.xy;
        float radius = max(1.0, anchor.z);
        float influence = (1.0 - smoothstep(0.0, radius, length(delta))) * anchor.w;
        float shimmer = sin(dot(delta, vec2(0.071, 0.053)) + phase.x * 3.0 + float(i));
        hazePx += vec2(shimmer, cos(shimmer + phase.y)) * influence;
    }
    // Heat haze owns a tighter +/-1 texel envelope than water's +/-2 budget.
    px += clamp(hazePx, vec2(-1.0), vec2(1.0));
    return quantizedPixels(clamp(px, vec2(-2.0), vec2(2.0)));
}

float bayer2(vec2 a) {
    a = floor(a);
    return fract(dot(a, vec2(0.5, a.y * 0.75)));
}

float bayer4(vec2 p) {
    return bayer2(0.5 * p) * 0.25 + bayer2(p);
}

// C2 — the same grade the resident renderer runs on its albedo. The hybrid
// source already carries the sky, so the whole frame is graded.
vec3 applyGrade(vec3 color) {
    color = applyTimeGrade(color, true);
    return max(applyGradeVignette(color, scenePixels(), u_resolution), vec3(0.0));
}

// 1.2 parity — the resident renderer's stepped multiplicative pools, ground
// courses only (V5: a flattened frame has no receiver facing, rim or
// occlusion): each light is stepped per art pixel from its foot, in iso
// ground space (screen y doubled, a 2:1 ellipse) with its height term and
// aperture lobe, the courses accumulate, and the pool multiplies the
// ungraded source colour on the C1 ramp. Action-needed lights take the same
// courses, but the strongest one at the pixel wins (no sum), and land outside
// V5's receiver knee, as on the resident path. No water or wet reflection.
// V5 — the receiver mask at one art cell: alpha 1 where a pool may land. The
// ground is white in it and a villager keeps the body cell's own colours, which
// tells the two apart. A cell outside the mask rect is a receiver (the mask
// only covers the frame's pool reach), so a missing or unbounded mask changes
// nothing.
vec4 poolReceiver(vec2 cellPx) {
    if (u_poolMaskSize.x < 1.0 || u_poolMaskSize.y < 1.0) return vec4(1.0);
    vec2 local = (cellPx - u_poolMaskOrigin) / u_poolMaskSize;
    if (local.x < 0.0 || local.y < 0.0 || local.x >= 1.0 || local.y >= 1.0) return vec4(1.0);
    // Uploaded top-down (UNPACK_FLIP_Y = false): local.y matches canvas row order.
    return texture(u_poolMask, local);
}

vec3 applyPools(vec3 graded, vec3 albedo) {
    vec2 cell = artCell();
    vec2 p = artCellPixels();
    vec4 mask = poolReceiver(p);
    float receiver = mask.a;
    if (receiver <= 0.0) return graded;
    bool body = min(mask.r, min(mask.g, mask.b)) < 0.99;
    float order = bayer4(cell);
    vec3 acc = vec3(0.0);
    float depth = 0.0;
    vec3 attention = vec3(0.0);
    float attentionLuma = 0.0;
    float attentionDepth = 0.0;
    for (int i = 0; i < 48; i++) {
        if (i >= u_lightCount) break;
        vec4 light = u_lights[i];
        vec4 geo = u_lightGeo[i];
        float radius = max(1.0, light.z);
        // V5 — the ground course from the light's foot: the height term
        // (geo.x, PostFxFeed's ground-course height: the resident 24 px band
        // and aperture spill) over the reach sqrt(r^2 + h^2), and a facade
        // aperture's half-space lobe judged on the ground plane.
        vec2 ground = (p - light.xy) * vec2(1.0, 2.0);
        float d = length(vec3(ground, geo.x));
        float t = d / sqrt(radius * radius + geo.x * geo.x);
        if (t >= 1.0) continue;
        float lobe = geo.w > 0.5 && geo.w < 1.5 && dot(geo.yz, geo.yz) > 0.25
            ? clamp(0.30 + 1.4 * dot(geo.yz, ground) / max(length(ground), 1.0), 0.0, 1.0)
            : 1.0;
        float shape = (1.0 - smoothstep(0.0, 1.0, t)) * lobe;
        bool marked = i < u_attentionCount;
        float steps = marked ? poolSteps(shape, order) : ambientPoolSteps(shape, order);
        float weight = marked ? poolWeight(steps) : ambientPoolWeight(steps);
        vec3 lit = u_lightColors[i].rgb * weight * light.w * u_lightColors[i].a;
        if (i < u_attentionCount) {
            float litLuma = dot(lit, GRADE_LUMA);
            if (litLuma > attentionLuma) {
                attention = lit;
                attentionLuma = litLuma;
            }
            attentionDepth = max(attentionDepth, steps);
        } else {
            acc += lit;
            depth = max(depth, steps);
        }
    }
    return stepPool(graded, acc * receiver, depth, attention * receiver, attentionDepth, albedo, vec3(0.0), body ? BODY_POOL_LAND : 1.0, body ? 1.0 : 0.0);
}

vec3 applyGodRays(vec3 color, vec2 uv) {
    if (!u_godRaysEnabled || u_sun.z <= 0.001) return color;
    vec2 sunUv = vec2(u_sun.x / u_resolution.x, 1.0 - u_sun.y / u_resolution.y);
    vec2 towardSun = sunUv - uv;
    vec3 ray = vec3(0.0);
    float weight = 0.0;
    for (int i = 1; i <= 8; i++) {
        float f = float(i) / 8.0;
        // Coarse quarter-resolution taps provide the low-res ray buffer's
        // soft character without spending a fifth fullscreen draw.
        vec2 rayUv = uv + towardSun * f * 0.18;
        rayUv = floor(rayUv / u_rayTexel + 0.5) * u_rayTexel;
        vec3 sampleColor = sourceAt(rayUv).rgb;
        float luminance = dot(sampleColor, vec3(0.2126, 0.7152, 0.0722));
        ray += sampleColor * luminance * (1.0 - f);
        weight += 1.0 - f;
    }
    return color + (ray / max(weight, 0.001)) * u_sun.z * 0.13;
}

void main() {
    vec2 displacement = effectOffset(v_uv);
    vec2 sceneUv = clamp(v_uv + displacement, vec2(0.0), vec2(1.0));
    vec4 scene = sourceAt(sceneUv);

    vec3 albedo = scene.rgb;
    scene.rgb = applyGrade(scene.rgb);
    if (u_lightCount > 0) scene.rgb = applyPools(scene.rgb, albedo);
    scene.rgb = applyGodRays(scene.rgb, sceneUv);

    // Static phase under reduced motion; otherwise the grain term advances only
    // through motionScale, matching the renderer's motion policy. Both terms
    // step per art-pixel cell, so a flat texel stays one colour.
    if (u_grainEnabled) {
        vec2 grainCell = artCell();
        float grainPhase = u_reducedMotion ? 0.37 : u_time * 0.00013 * u_motionScale;
        float grain = hash21(grainCell + vec2(grainPhase * 37.0, grainPhase * 19.0)) - 0.5;
        float ordered = (mod(grainCell.x + 2.0 * grainCell.y, 4.0) - 1.5) / 255.0;
        scene.rgb += grain * 0.006 + ordered * 0.35;
    }
    outColor = vec4(max(scene.rgb, vec3(0.0)), 1.0);
}`;

// 1.3 — the hybrid bloom is the resident one: its source is the emitter
// cuts' own emission (EmitterCuts `drawCanvasEmitterCuts`, rgb x a stored at
// half, so x 2 here), never a threshold over the graded frame, and the same
// 3x3 box extract and five-tap blur as GpuWorldRenderer's BLOOM_FRAGMENT.
const BLOOM_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
layout(location = 0) out vec4 outColor;
uniform sampler2D u_input;
uniform vec2 u_texel;
uniform bool u_extract;

vec3 sampleAt(vec2 uv) { return texture(u_input, clamp(uv, vec2(0.0), vec2(1.0))).rgb; }
vec3 emissionAt(vec2 uv) {
    vec2 c = clamp(uv, vec2(0.0), vec2(1.0));
    vec4 e = texture(u_input, vec2(c.x, 1.0 - c.y));
    return e.rgb * e.a * 2.0;
}

void main() {
    vec3 sum = vec3(0.0);
    if (u_extract) {
        for (int x = -1; x <= 1; x++) {
            for (int y = -1; y <= 1; y++) {
                sum += emissionAt(v_uv + vec2(float(x), float(y)) * u_texel * 2.0);
            }
        }
        sum /= 9.0;
    } else {
        sum = sampleAt(v_uv) * 0.20;
        sum += sampleAt(v_uv + vec2( 1.0,  1.0) * u_texel * 2.0) * 0.20;
        sum += sampleAt(v_uv + vec2(-1.0,  1.0) * u_texel * 2.0) * 0.20;
        sum += sampleAt(v_uv + vec2( 1.0, -1.0) * u_texel * 2.0) * 0.20;
        sum += sampleAt(v_uv + vec2(-1.0, -1.0) * u_texel * 2.0) * 0.20;
    }
    outColor = vec4(sum, 1.0);
}`;

const COMPOSITE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
layout(location = 0) out vec4 outColor;
uniform sampler2D u_scene;
uniform sampler2D u_bloom;
uniform float u_bloomStrength;
void main() {
    vec3 scene = texture(u_scene, clamp(v_uv, vec2(0.0), vec2(1.0))).rgb;
    vec3 bloom = texture(u_bloom, clamp(v_uv, vec2(0.0), vec2(1.0))).rgb;
    outColor = vec4(scene + bloom * u_bloomStrength, 1.0);
}`;

function finite(value, fallback = 0) {
    return Number.isFinite(Number(value)) ? Number(value) : fallback;
}

function compileShader(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const info = gl.getShaderInfoLog(shader) || 'unknown shader error';
        gl.deleteShader(shader);
        throw new Error(info);
    }
    return shader;
}

function createProgram(gl, vertexSource, fragmentSource) {
    const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
    let fragment;
    try {
        fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
    } catch (error) {
        gl.deleteShader(vertex);
        throw error;
    }
    const program = gl.createProgram();
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const info = gl.getProgramInfoLog(program) || 'unknown program error';
        gl.deleteProgram(program);
        throw new Error(info);
    }
    return program;
}

function setEma(previous, sample) {
    const value = Math.max(0, finite(sample));
    return previous === null ? value : previous + (value - previous) * EMA_ALPHA;
}

function timingNow() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
}

class PostFxInstance {
    constructor(canvas, enabled) {
        this.canvas = canvas;
        this.enabled = enabled !== false;
        this.supported = false;
        this.contextHealthy = false;
        this.disposed = false;
        this.suspended = false;
        this.width = Math.max(1, Math.floor(canvas?.width || 1));
        this.height = Math.max(1, Math.floor(canvas?.height || 1));
        this.frames = 0;
        this.lightCount = 0;
        this.uploadMs = null;
        this.maskUploadMs = null;
        this.waterMaskUploadMs = null;
        this.poolMaskUploadMs = null;
        this.emissionUploadMs = null;
        this.setupCpuMs = null;
        this.shaderCpuMs = null;
        // Backward-compatible alias for diagnostics consumers. It now means
        // shader-command CPU only; setup and full-frame upload stay separate.
        this.cpuMs = null;
        this.gpuMs = null;
        this.frameGapMs = 0;
        this.renderTotalCpuMs = null;
        this.textureBytes = 0;
        this.resourceBytes = gpuResourceAccounting();
        this.sourceCanvasPixels = 0;
        this.unifiedResources = unifiedRendererResourceAccounting();
        this._frameMaskUploadMs = 0;
        this.uploadCounters = {
            source: 0,
            waterMaskFull: 0,
            waterMaskSkipped: 0,
            poolMaskFull: 0,
            poolMaskPartial: 0,
            poolMaskSkipped: 0,
            emissionFull: 0,
            emissionPartial: 0,
            emissionSkipped: 0,
        };
        this.pendingGpuQueries = [];
        this.timerExtension = null;
        this.ladder = createPostFxLadder();
        this._ladderMetrics = {};
        this._onVisibilityChange = () => {
            this._lastRenderEndMs = null;
            this._pendingPresentIntervalMs = null;
            this.ladder.clearPacing();
        };
        this.sourceTexture = null;
        this.waterMaskTexture = null;
        this.poolMaskTexture = null;
        this.poolMaskCanvas = null;
        this.poolMaskWidth = 0;
        this.poolMaskHeight = 0;
        this.poolMaskRevision = null;
        this.poolMaskSize = [0, 0];
        this.emissionTexture = null;
        this.emissionCanvas = null;
        this.emissionWidth = 0;
        this.emissionHeight = 0;
        this.emissionRevision = null;
        this.sceneTarget = null;
        this.bloomA = null;
        this.bloomB = null;
        this.maskCanvas = null;
        this.maskWidth = 1;
        this.maskHeight = 1;
        this.maskRevision = null;
        // Reused per-frame uniform staging; sized to the shader array bounds.
        this.hazeValues = new Float32Array(MAX_HAZE_ANCHORS * 4);
        this.lightValues = new Float32Array(MAX_LIGHTS * 4);
        this.lightGeo = new Float32Array(MAX_LIGHTS * 4);
        this.lightColors = new Float32Array(MAX_LIGHTS * 4);
        this._onContextLost = event => {
            event.preventDefault();
            this.contextHealthy = false;
            this._abandonGpuResources();
        };
        this._onContextRestored = () => {
            if (this.disposed) return;
            if (this.suspended) {
                this.contextHealthy = true;
                return;
            }
            try {
                this._initResources();
                this.contextHealthy = true;
                this.resize(this.width, this.height);
            } catch {
                this.contextHealthy = false;
            }
        };

        if (!canvas || typeof canvas.getContext !== 'function') return;
        try {
            this.gl = canvas.getContext('webgl2', {
                alpha: true,
                premultipliedAlpha: true,
                antialias: false,
                depth: false,
                stencil: false,
                preserveDrawingBuffer: false,
            });
            if (!this.gl) return;
            this.contextHealthy = true;
            this._initResources();
            this.resize(this.width, this.height);
            if (!this.contextHealthy) {
                this._releaseGpuResources();
                return;
            }
            canvas.addEventListener?.('webglcontextlost', this._onContextLost, false);
            canvas.addEventListener?.('webglcontextrestored', this._onContextRestored, false);
            globalThis.document?.addEventListener?.('visibilitychange', this._onVisibilityChange);
            this.supported = true;
        } catch (error) {
            console.warn('[PostFx] init failed, staying on Canvas 2D grade:', error);
            this.contextHealthy = false;
            this.dispose();
        }
    }

    _initResources() {
        const gl = this.gl;
        this._releaseGpuResources();
        this.vao = gl.createVertexArray();
        gl.bindVertexArray(this.vao);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.CULL_FACE);
        gl.disable(gl.BLEND);
        this.mainProgram = createProgram(gl, FULLSCREEN_VERTEX, MAIN_FRAGMENT);
        this.bloomProgram = createProgram(gl, FULLSCREEN_VERTEX, BLOOM_FRAGMENT);
        this.compositeProgram = createProgram(gl, FULLSCREEN_VERTEX, COMPOSITE_FRAGMENT);
        this.timerExtension = gl.getExtension?.('EXT_disjoint_timer_query_webgl2') || null;
        this.sourceTexture = this._createTexture(1, 1);
        this.waterMaskTexture = this._createTexture(1, 1);
        this.poolMaskTexture = this._createTexture(1, 1);
        this.poolMaskOrigin = [0, 0];
        this.poolMaskSize = [0, 0];
        this.poolMaskCanvas = null;
        this.poolMaskWidth = 0;
        this.poolMaskHeight = 0;
        this.poolMaskRevision = null;
        this.emissionTexture = this._createTexture(1, 1);
        this.emissionCanvas = null;
        this.emissionWidth = 1;
        this.emissionHeight = 1;
        this.emissionRevision = null;
        this.maskCanvas = null;
        this.maskWidth = 1;
        this.maskHeight = 1;
        this.maskRevision = null;
        this._cacheUniformLocations();
        gl.bindVertexArray(null);
    }

    _cacheUniformLocations() {
        const gl = this.gl;
        const locations = (program, names) => names.reduce((out, name) => {
            out[name] = gl.getUniformLocation(program, name);
            return out;
        }, {});
        this.mainUniforms = locations(this.mainProgram, [
            'u_source', 'u_waterMask', 'u_poolMask', 'u_poolMaskOrigin', 'u_poolMaskSize', 'u_resolution', 'u_sourceTexel', 'u_maskTexel', 'u_rayTexel',
            'u_flow', 'u_sun', ...GRADE_UNIFORM_NAMES, 'u_artPixel', 'u_artOrigin',
            'u_time', 'u_motionScale',
            'u_reducedMotion', 'u_waterEnabled', 'u_displacementEnabled',
            'u_godRaysEnabled',
            'u_grainEnabled', 'u_hazeCount', 'u_lightCount', 'u_attentionCount',
            'u_haze[0]', 'u_lights[0]', 'u_lightGeo[0]', 'u_lightColors[0]',
        ]);
        this.bloomUniforms = locations(this.bloomProgram, ['u_input', 'u_texel', 'u_extract']);
        this.compositeUniforms = locations(this.compositeProgram, ['u_scene', 'u_bloom', 'u_bloomStrength']);
    }

    _createTexture(width, height) {
        const gl = this.gl;
        const texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindTexture(gl.TEXTURE_2D, null);
        return texture;
    }

    _createTarget(width, height) {
        const gl = this.gl;
        const texture = this._createTexture(width, height);
        const framebuffer = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.deleteFramebuffer(framebuffer);
            gl.deleteTexture(texture);
            throw new Error('PostFX framebuffer is incomplete');
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return { framebuffer, texture, width, height };
    }

    _releaseTarget(target) {
        if (!target || !this.gl) return;
        this.gl.deleteFramebuffer(target.framebuffer);
        this.gl.deleteTexture(target.texture);
    }

    _releaseGpuResources() {
        const gl = this.gl;
        if (!gl) return;
        if (gl.isContextLost?.()) {
            this._abandonGpuResources();
            return;
        }
        this._releaseTarget(this.sceneTarget);
        this._releaseTarget(this.bloomA);
        this._releaseTarget(this.bloomB);
        this.sceneTarget = null;
        this.bloomA = null;
        this.bloomB = null;
        if (this.sourceTexture) gl.deleteTexture(this.sourceTexture);
        if (this.waterMaskTexture) gl.deleteTexture(this.waterMaskTexture);
        if (this.poolMaskTexture) gl.deleteTexture(this.poolMaskTexture);
        if (this.emissionTexture) gl.deleteTexture(this.emissionTexture);
        this.sourceTexture = null;
        this.waterMaskTexture = null;
        this.poolMaskTexture = null;
        this.poolMaskCanvas = null;
        this.poolMaskWidth = 0;
        this.poolMaskHeight = 0;
        this.poolMaskRevision = null;
        this.emissionTexture = null;
        this.emissionCanvas = null;
        this.emissionWidth = 0;
        this.emissionHeight = 0;
        this.emissionRevision = null;
        if (this.mainProgram) gl.deleteProgram(this.mainProgram);
        if (this.bloomProgram) gl.deleteProgram(this.bloomProgram);
        if (this.compositeProgram) gl.deleteProgram(this.compositeProgram);
        this.mainProgram = null;
        this.bloomProgram = null;
        this.compositeProgram = null;
        if (this.vao) gl.deleteVertexArray(this.vao);
        this.vao = null;
    }

    _abandonGpuResources() {
        this.sceneTarget = null;
        this.bloomA = null;
        this.bloomB = null;
        this.sourceTexture = null;
        this.waterMaskTexture = null;
        this.poolMaskTexture = null;
        this.poolMaskCanvas = null;
        this.poolMaskWidth = 0;
        this.poolMaskHeight = 0;
        this.poolMaskRevision = null;
        this.emissionTexture = null;
        this.emissionCanvas = null;
        this.emissionWidth = 0;
        this.emissionHeight = 0;
        this.emissionRevision = null;
        this.mainProgram = null;
        this.bloomProgram = null;
        this.compositeProgram = null;
        this.vao = null;
        this.pendingGpuQueries.length = 0;
        this.gpuMs = null;
        this.ladder.invalidateTimer();
        this.timerExtension = null;
        this.textureBytes = 0;
        this.resourceBytes = gpuResourceAccounting();
        this.unifiedResources = unifiedRendererResourceAccounting({
            visibleCanvasPixels: this.sourceCanvasPixels,
            gpu: this.resourceBytes,
        });
    }

    _updateTextureBytes() {
        const targetBytes = target => target ? target.width * target.height * 4 : 0;
        this.resourceBytes = gpuResourceAccounting({
            textures: {
                source: this.sourceTexture ? this.width * this.height * 4 : 0,
                waterMask: this.waterMaskTexture ? this.maskWidth * this.maskHeight * 4 : 0,
                poolMask: this.poolMaskTexture ? Math.max(1, this.poolMaskWidth) * Math.max(1, this.poolMaskHeight) * 4 : 0,
                emission: this.emissionTexture ? this.emissionWidth * this.emissionHeight * 4 : 0,
            },
            attachments: {
                presentation: this.gl ? this.width * this.height * 4 : 0,
                sceneColor: targetBytes(this.sceneTarget),
                bloomA: targetBytes(this.bloomA),
                bloomB: targetBytes(this.bloomB),
            },
        });
        this.textureBytes = this.resourceBytes.totalBytes;
        this.unifiedResources = unifiedRendererResourceAccounting({
            visibleCanvasPixels: this.sourceCanvasPixels,
            gpu: this.resourceBytes,
        });
    }

    _ensureTargets(level) {
        if (level >= POST_FX_LEVELS.MINIMAL) {
            this._releaseTarget(this.sceneTarget);
            this._releaseTarget(this.bloomA);
            this._releaseTarget(this.bloomB);
            this.sceneTarget = null;
            this.bloomA = null;
            this.bloomB = null;
            this._updateTextureBytes();
            return;
        }

        const bloomScale = level === POST_FX_LEVELS.REDUCED ? 0.25 : 0.5;
        const bloomWidth = Math.max(1, Math.floor(this.width * bloomScale));
        const bloomHeight = Math.max(1, Math.floor(this.height * bloomScale));
        const needsSecondBloom = level === POST_FX_LEVELS.FULL;
        const targetsMatch = this.sceneTarget?.width === this.width
            && this.sceneTarget?.height === this.height
            && this.bloomA?.width === bloomWidth
            && this.bloomA?.height === bloomHeight
            && (needsSecondBloom
                ? this.bloomB?.width === bloomWidth && this.bloomB?.height === bloomHeight
                : !this.bloomB);
        if (targetsMatch) return;

        this._releaseTarget(this.sceneTarget);
        this._releaseTarget(this.bloomA);
        this._releaseTarget(this.bloomB);
        this.sceneTarget = this._createTarget(this.width, this.height);
        this.bloomA = this._createTarget(bloomWidth, bloomHeight);
        this.bloomB = needsSecondBloom ? this._createTarget(bloomWidth, bloomHeight) : null;
        this._updateTextureBytes();
    }

    resize(backingWidth, backingHeight) {
        const width = Math.max(1, Math.floor(finite(backingWidth, this.width)));
        const height = Math.max(1, Math.floor(finite(backingHeight, this.height)));
        this.width = width;
        this.height = height;
        if (this.canvas) {
            if (this.canvas.width !== width) this.canvas.width = width;
            if (this.canvas.height !== height) this.canvas.height = height;
            if (this.canvas.style) {
                this.canvas.style.pointerEvents = 'none';
                this.canvas.style.imageRendering = 'pixelated';
            }
        }
        if (!this.gl || !this.contextHealthy || this.suspended) return;
        const gl = this.gl;
        try {
            gl.bindTexture(gl.TEXTURE_2D, this.sourceTexture);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            gl.bindTexture(gl.TEXTURE_2D, null);
            this._ensureTargets(this.ladder.getLevel());
        } catch (error) {
            this.contextHealthy = false;
            console.warn('[PostFx] resize failed:', error);
        }
    }

    isActive() {
        return Boolean(this.enabled && this.supported && this.contextHealthy && !this.disposed
            && !this.suspended
            && this.ladder.getLevel() < POST_FX_LEVELS.DISABLED);
    }

    suspend() {
        if (this.disposed || this.suspended) return;
        this.suspended = true;
        if (this.gl && !this.gl.isContextLost?.()) {
            for (const query of this.pendingGpuQueries) this.gl.deleteQuery(query);
        }
        this.pendingGpuQueries.length = 0;
        this._releaseGpuResources();
        this.textureBytes = 0;
        this.sourceCanvasPixels = 0;
        this.resourceBytes = gpuResourceAccounting();
        this.unifiedResources = unifiedRendererResourceAccounting({
            visibleCanvasPixels: this.sourceCanvasPixels,
            gpu: this.resourceBytes,
        });
    }

    resume() {
        if (this.disposed || !this.suspended || !this.gl) return this.isActive();
        try {
            this.suspended = false;
            this._lastRenderEndMs = null;
            this._pendingPresentIntervalMs = null;
            this.gpuMs = null;
            this.ladder.resume();
            this._initResources();
            this.contextHealthy = true;
            this.resize(this.width, this.height);
            return this.contextHealthy;
        } catch (error) {
            this.suspended = true;
            this.contextHealthy = false;
            console.warn('[PostFx] resume failed; Canvas grade remains active:', error);
            return false;
        }
    }

    setEnabled(enabled) {
        this.enabled = Boolean(enabled);
    }

    setLevelOverride(levelOrNull) {
        const level = this.ladder.setOverride(levelOrNull);
        if (this.gl && this.contextHealthy) this.resize(this.width, this.height);
        return level;
    }

    _canSubRectUpload(gl) {
        return typeof gl.UNPACK_ROW_LENGTH === 'number'
            && typeof gl.UNPACK_SKIP_PIXELS === 'number'
            && typeof gl.UNPACK_SKIP_ROWS === 'number';
    }

    _uploadCanvasRects(gl, canvas, width, height, rects) {
        if (!Array.isArray(rects) || !rects.length || !this._canSubRectUpload(gl)) {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
            return 'full';
        }
        const MAX_SUBRECT_CALLS = 6;
        const clamped = [];
        let dirtyPixels = 0;
        let ux0 = width;
        let uy0 = height;
        let ux1 = 0;
        let uy1 = 0;
        for (let i = 0; i < rects.length; i++) {
            const r = rects[i];
            if (!r) continue;
            const x = Math.max(0, Math.min(width, Math.floor(r.x)));
            const y = Math.max(0, Math.min(height, Math.floor(r.y)));
            const rw = Math.max(0, Math.min(width - x, Math.ceil(r.w)));
            const rh = Math.max(0, Math.min(height - y, Math.ceil(r.h)));
            if (rw <= 0 || rh <= 0) continue;
            clamped.push({ x, y, w: rw, h: rh });
            dirtyPixels += rw * rh;
            if (x < ux0) ux0 = x;
            if (y < uy0) uy0 = y;
            if (x + rw > ux1) ux1 = x + rw;
            if (y + rh > uy1) uy1 = y + rh;
        }
        if (dirtyPixels <= 0) return 'skipped';
        const fullArea = width * height;
        if (dirtyPixels >= fullArea * 0.5) {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
            return 'full';
        }
        // When many scattered dirty rects would incur excessive per-call
        // texSubImage2D overhead, collapse to their tight union rect if it
        // still covers under half the texture; otherwise do one full upload.
        let uploadList = clamped;
        if (clamped.length > MAX_SUBRECT_CALLS) {
            const uw = ux1 - ux0;
            const uh = uy1 - uy0;
            if (uw * uh >= fullArea * 0.5) {
                gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
                return 'full';
            }
            uploadList = [{ x: ux0, y: uy0, w: uw, h: uh }];
        }
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, width);
        try {
            for (let i = 0; i < uploadList.length; i++) {
                const r = uploadList[i];
                gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, r.x);
                gl.pixelStorei(gl.UNPACK_SKIP_ROWS, r.y);
                gl.texSubImage2D(gl.TEXTURE_2D, 0, r.x, r.y, r.w, r.h, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
            }
        } finally {
            gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
            gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
            gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
        }
        return 'partial';
    }

    _uploadSource(sourceCanvas) {
        const gl = this.gl;
        if (!sourceCanvas || !this.sourceTexture) return false;
        const started = timingNow();
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.sourceTexture);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, sourceCanvas);
        gl.bindTexture(gl.TEXTURE_2D, null);
        const ended = timingNow();
        this.uploadMs = setEma(this.uploadMs, ended - started);
        this.uploadCounters.source++;
        return true;
    }

    _uploadMask(maskCanvas, revision = null) {
        const gl = this.gl;
        if (!maskCanvas || !this.waterMaskTexture) return false;
        const width = Math.max(1, Math.floor(maskCanvas.width || 1));
        const height = Math.max(1, Math.floor(maskCanvas.height || 1));
        const storageChanged = this.maskCanvas !== maskCanvas
            || this.maskWidth !== width
            || this.maskHeight !== height;
        // The feed reuses one mask canvas and redraws it in place on camera
        // moves, so identity alone would freeze the GPU copy at its first
        // pose; the revision counter marks in-place repaints.
        const contentChanged = revision !== null && revision !== this.maskRevision;
        if (!storageChanged && !contentChanged) {
            this.uploadCounters.waterMaskSkipped++;
            this.waterMaskUploadMs = setEma(this.waterMaskUploadMs, 0);
            return true;
        }
        const started = timingNow();
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.waterMaskTexture);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        if (storageChanged) {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, maskCanvas);
            this.maskCanvas = maskCanvas;
            this.maskWidth = width;
            this.maskHeight = height;
            this._updateTextureBytes();
        } else {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, maskCanvas);
        }
        this.maskRevision = revision;
        gl.bindTexture(gl.TEXTURE_2D, null);
        const dt = Math.max(0, timingNow() - started);
        this.waterMaskUploadMs = setEma(this.waterMaskUploadMs, dt);
        this._frameMaskUploadMs += dt;
        this.uploadCounters.waterMaskFull++;
        return true;
    }

    // V5 — the pools' receiver mask (world px, one texel each). Reuses the
    // GPU copy when revision is unchanged, patches only the changed body
    // sub-rectangles when prevRevision matches the GPU copy, and falls back to
    // a full refresh on resize, pan, static rebuild, skipped frames, or
    // context restore.
    _uploadPoolMask(mask) {
        const gl = this.gl;
        if (!mask?.canvas || !this.poolMaskTexture) {
            // After a skipped mask, dirty rects cannot patch the old GPU copy.
            this.poolMaskRevision = null;
            this.poolMaskSize[0] = this.poolMaskSize[1] = 0;
            return false;
        }
        const width = Math.max(1, Math.floor(mask.canvas.width || 1));
        const height = Math.max(1, Math.floor(mask.canvas.height || 1));
        this.poolMaskOrigin[0] = finite(mask.x, 0);
        this.poolMaskOrigin[1] = finite(mask.y, 0);
        this.poolMaskSize[0] = width;
        this.poolMaskSize[1] = height;
        const storageChanged = this.poolMaskCanvas !== mask.canvas
            || this.poolMaskWidth !== width
            || this.poolMaskHeight !== height;
        const contentChanged = mask.revision !== this.poolMaskRevision;
        if (!storageChanged && !contentChanged) {
            this.uploadCounters.poolMaskSkipped++;
            this.poolMaskUploadMs = setEma(this.poolMaskUploadMs, 0);
            return true;
        }
        const started = timingNow();
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.poolMaskTexture);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        if (storageChanged) {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, mask.canvas);
            this.poolMaskCanvas = mask.canvas;
            this.poolMaskWidth = width;
            this.poolMaskHeight = height;
            this._updateTextureBytes();
            this.uploadCounters.poolMaskFull++;
        } else if (mask.fullRefresh !== true
            && this.poolMaskRevision !== null
            && mask.prevRevision === this.poolMaskRevision
            && Array.isArray(mask.dirtyRects)
            && mask.dirtyRects.length > 0) {
            const mode = this._uploadCanvasRects(gl, mask.canvas, width, height, mask.dirtyRects);
            if (mode === 'partial') this.uploadCounters.poolMaskPartial++;
            else if (mode === 'skipped') this.uploadCounters.poolMaskSkipped++;
            else this.uploadCounters.poolMaskFull++;
        } else {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, mask.canvas);
            this.uploadCounters.poolMaskFull++;
        }
        this.poolMaskRevision = mask.revision;
        gl.bindTexture(gl.TEXTURE_2D, null);
        const dt = Math.max(0, timingNow() - started);
        this.poolMaskUploadMs = setEma(this.poolMaskUploadMs, dt);
        this._frameMaskUploadMs += dt;
        return true;
    }

    // 1.3 — the bloom source (EmitterCuts' emission layer). Reuses the GPU
    // copy when EmitterCuts marks the emission revision unchanged, patches its
    // dirty bounding box when only a sub-region changed, and performs a full
    // upload on resize, context restore, or skipped revisions.
    _uploadEmission(canvas) {
        const gl = this.gl;
        if (!canvas?.width || !canvas?.height || !this.emissionTexture) return false;
        const width = canvas.width;
        const height = canvas.height;
        const meta = canvas._cvEmissionMeta || null;
        const hasRevision = meta !== null && meta.revision !== undefined && meta.revision !== null;
        const storageChanged = this.emissionCanvas !== canvas
            || this.emissionWidth !== width
            || this.emissionHeight !== height;
        if (!storageChanged && hasRevision && meta.revision === this.emissionRevision) {
            this.uploadCounters.emissionSkipped++;
            this.emissionUploadMs = setEma(this.emissionUploadMs, 0);
            return true;
        }
        const started = timingNow();
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.emissionTexture);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        if (storageChanged) {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
            this.emissionCanvas = canvas;
            this.emissionWidth = width;
            this.emissionHeight = height;
            this._updateTextureBytes();
            this.uploadCounters.emissionFull++;
        } else if (hasRevision
            && meta.fullRefresh !== true
            && this.emissionRevision !== null
            && meta.prevRevision === this.emissionRevision
            && meta.dirtyRect) {
            const mode = this._uploadCanvasRects(gl, canvas, width, height, [meta.dirtyRect]);
            if (mode === 'partial') this.uploadCounters.emissionPartial++;
            else if (mode === 'skipped') this.uploadCounters.emissionSkipped++;
            else this.uploadCounters.emissionFull++;
        } else {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
            this.uploadCounters.emissionFull++;
        }
        this.emissionRevision = hasRevision ? meta.revision : null;
        gl.bindTexture(gl.TEXTURE_2D, null);
        const dt = Math.max(0, timingNow() - started);
        this.emissionUploadMs = setEma(this.emissionUploadMs, dt);
        this._frameMaskUploadMs += dt;
        return true;
    }

    _beginTimer() {
        if (!this.timerExtension) return null;
        const gl = this.gl;
        const query = gl.createQuery();
        gl.beginQuery(this.timerExtension.TIME_ELAPSED_EXT, query);
        return query;
    }

    _endTimer(query) {
        if (!query || !this.timerExtension) return;
        const gl = this.gl;
        gl.endQuery(this.timerExtension.TIME_ELAPSED_EXT);
        this.pendingGpuQueries.push(query);
        if (this.pendingGpuQueries.length > 4) {
            const stale = this.pendingGpuQueries.shift();
            gl.deleteQuery(stale);
        }
    }

    _pollGpuQueries() {
        if (!this.timerExtension) return;
        const gl = this.gl;
        if (gl.getParameter(this.timerExtension.GPU_DISJOINT_EXT)) {
            // A pending result can straddle the disjoint even if unavailable.
            for (const query of this.pendingGpuQueries) gl.deleteQuery(query);
            this.pendingGpuQueries.length = 0;
            this.gpuMs = null;
            this.ladder.invalidateTimer();
            return;
        }
        for (let i = this.pendingGpuQueries.length - 1; i >= 0; i--) {
            const query = this.pendingGpuQueries[i];
            if (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) continue;
            this.pendingGpuQueries.splice(i, 1);
            this.gpuMs = setEma(this.gpuMs, gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6);
            gl.deleteQuery(query);
        }
    }

    _setMainUniforms(feed, level) {
        const gl = this.gl;
        const uniforms = this.mainUniforms;
        const reducedMotion = Boolean(feed?.reducedMotion);
        const motionScale = reducedMotion ? 0 : clamp(finite(feed?.motionScale, 1), 0, 2);
        const lighting = feed?.lighting || {};
        // C2 — the one evaluated grade, shared with the resident renderer.
        const lightGrade = feed?.lightGrade || NEUTRAL_GRADE;
        const flow = feed?.water
            ? [clamp(finite(feed.water.flowX), -1, 1), clamp(finite(feed.water.flowY), -1, 1)]
            : [0, 0];
        const sun = feed?.sun || null;
        const effectRich = level <= POST_FX_LEVELS.REDUCED;
        const fullEffects = level === POST_FX_LEVELS.FULL;
        const sunValues = fullEffects && sun ? [
            finite(sun.x), finite(sun.y), clamp(finite(sun.intensity, 0), 0, 1),
        ] : [0, 0, 0];

        gl.uniform1i(uniforms.u_source, 0);
        gl.uniform1i(uniforms.u_waterMask, 1);
        gl.uniform1i(uniforms.u_poolMask, 2);
        // V5 — the pool mask rect in backing px: world x zoom·dpr + the
        // camera's render offset (PostFxFeed `offsetX/Y`), unclamped.
        const worldScale = Math.max(0.01, finite(feed?.viewport?.zoom, 1) * finite(feed?.viewport?.dpr, 1));
        gl.uniform2f(uniforms.u_poolMaskOrigin,
            finite(this.poolMaskOrigin?.[0], 0) * worldScale + finite(feed?.viewport?.offsetX, 0),
            finite(this.poolMaskOrigin?.[1], 0) * worldScale + finite(feed?.viewport?.offsetY, 0));
        gl.uniform2f(uniforms.u_poolMaskSize,
            finite(this.poolMaskSize?.[0], 0) * worldScale, finite(this.poolMaskSize?.[1], 0) * worldScale);
        // The source, scene target, and presentation coordinates always match
        // backing pixels; only auxiliary bloom buffers are sub-resolution.
        gl.uniform2f(uniforms.u_resolution, this.width, this.height);
        gl.uniform2f(uniforms.u_sourceTexel, 1 / this.width, 1 / this.height);
        gl.uniform2f(uniforms.u_maskTexel, 1 / this.maskWidth, 1 / this.maskHeight);
        gl.uniform2f(uniforms.u_rayTexel, 1 / (this.width * GOD_RAY_SCALE), 1 / (this.height * GOD_RAY_SCALE));
        gl.uniform2f(uniforms.u_flow, flow[0], flow[1]);
        gl.uniform3f(uniforms.u_sun, sunValues[0], sunValues[1], sunValues[2]);
        uploadGradeUniforms(gl, uniforms, lightGrade);
        const viewport = feed?.viewport || {};
        gl.uniform1f(uniforms.u_artPixel, Math.max(1, finite(viewport.zoom, 1) * finite(viewport.dpr, 1)));
        gl.uniform2f(uniforms.u_artOrigin, finite(viewport.artOriginX, 0), finite(viewport.artOriginY, 0));
        // 3.1 — one exposure envelope: the hybrid pools spend the same spill
        // share as the resident pools they must match.
        this._poolEnergy = clamp(finite(sourceEnergyFor(lighting).spill, 1), 0, 2);
        const beacon = Number(lighting.beaconIntensity);
        const ambient = Number(lighting.ambientLight);
        const nightFactor = clamp(Number.isFinite(beacon) ? beacon
            : (Number.isFinite(ambient) ? 1 - ambient : 0), 0, 1);
        this._glowNightFactor = nightFactor;
        this._localLightPhase = localLightPhaseForLighting(lighting);
        gl.uniform1f(uniforms.u_time, finite(feed?.timeMs));
        gl.uniform1f(uniforms.u_motionScale, motionScale);
        gl.uniform1i(uniforms.u_reducedMotion, reducedMotion ? 1 : 0);
        const waterEnabled = effectRich && Boolean(feed?.water?.mask);
        gl.uniform1i(uniforms.u_waterEnabled, waterEnabled ? 1 : 0);
        gl.uniform1i(uniforms.u_displacementEnabled, effectRich ? 1 : 0);
        gl.uniform1i(uniforms.u_godRaysEnabled, fullEffects ? 1 : 0);
        gl.uniform1i(uniforms.u_grainEnabled, effectRich ? 1 : 0);

        this.hazeValues.fill(0);
        const haze = Array.isArray(feed?.haze) ? feed.haze : [];
        const hazeCount = effectRich ? Math.min(MAX_HAZE_ANCHORS, haze.length) : 0;
        for (let i = 0; i < hazeCount; i++) {
            const anchor = haze[i] || {};
            this.hazeValues[i * 4] = finite(anchor.x);
            this.hazeValues[i * 4 + 1] = finite(anchor.y);
            this.hazeValues[i * 4 + 2] = Math.max(1, finite(anchor.radius, 1));
            this.hazeValues[i * 4 + 3] = clamp(finite(anchor.strength), 0, 1);
        }
        gl.uniform1i(uniforms.u_hazeCount, hazeCount);
        gl.uniform4fv(uniforms['u_haze[0]'], this.hazeValues);

        this.lightValues.fill(0);
        this.lightColors.fill(0);
        this.lightGeo.fill(0);
        const lights = effectRich && Array.isArray(feed?.lights) ? feed.lights : [];
        let lightCount = 0;
        let attentionCount = 0;
        // 1.2 parity with the resident pools: night-only prop lights spend
        // the beacon factor, every pool spends the envelope's spill share.
        // Action-needed lights go first, so the cap never drops one; the
        // shader takes their per-pixel max instead of a sum, and they stay
        // outside the envelope, as on the GPU.
        const poolEnergy = this._poolEnergy ?? 1;
        const lanternsVisible = (this._glowNightFactor ?? 0) > 0.05;
        for (let pass = 0; pass < 2; pass++) {
            if (pass === 1) attentionCount = lightCount;
            for (let i = 0; i < lights.length && lightCount < MAX_LIGHTS; i++) {
                const light = lights[i] || {};
                const attention = isAttentionLight(light);
                if (attention !== (pass === 0)) continue;
                if (light.kind === 'beam') continue; // beam wedges are not radial stamps in the 2D path
                if (light.waterOnly) continue; // 2.9: the Lighthouse lamp lights only its water column (GPU)
                if (light.night && !lanternsVisible) continue; // 2D gate: prop halos only after dusk
                if (!light.night && this._localLightPhase <= 0.04) continue;
                if (!Number.isFinite(Number(light.x)) || !Number.isFinite(Number(light.y))) continue;
                const offset = lightCount * 4;
                this.lightValues[offset] = finite(light.x);
                this.lightValues[offset + 1] = finite(light.y);
                this.lightValues[offset + 2] = Math.max(1, finite(light.radius, 1));
                this.lightValues[offset + 3] = Math.max(0, finite(light.intensity, 1));
                // V5 — the height term and aperture lobe of the light's ground
                // course, in backing px (PostFxFeed `heightPx`).
                this.lightGeo[offset] = Math.max(0, finite(light.heightPx, 0));
                this.lightGeo[offset + 1] = finite(light.nx, 0);
                this.lightGeo[offset + 2] = finite(light.ng, 0);
                this.lightGeo[offset + 3] = finite(light.role, 0);
                this.lightColors[offset] = clamp(finite(light.r, 255) / 255, 0, 1);
                this.lightColors[offset + 1] = clamp(finite(light.g, 255) / 255, 0, 1);
                this.lightColors[offset + 2] = clamp(finite(light.b, 255) / 255, 0, 1);
                this.lightColors[offset + 3] = (light.night ? this._glowNightFactor ?? 0 : 1)
                    * (attention ? 1 : poolEnergy);
                lightCount++;
            }
        }
        this.lightCount = lightCount;
        gl.uniform1i(uniforms.u_lightCount, lightCount);
        gl.uniform1i(uniforms.u_attentionCount, attentionCount);
        gl.uniform4fv(uniforms['u_lights[0]'], this.lightValues);
        gl.uniform4fv(uniforms['u_lightGeo[0]'], this.lightGeo);
        gl.uniform4fv(uniforms['u_lightColors[0]'], this.lightColors);
    }

    notePresentInterval(intervalMs) {
        this._pendingPresentIntervalMs = intervalMs;
    }

    render(sourceCanvas, feed = {}) {
        if (!this.isActive() || !this.gl || !sourceCanvas) return false;
        const gl = this.gl;
        try {
            const frameStart = timingNow();
            const sourcePixels = canvasPixelCount(sourceCanvas);
            if (sourcePixels !== this.sourceCanvasPixels) {
                this.sourceCanvasPixels = sourcePixels;
                this._updateTextureBytes();
            }
            this._frameMaskUploadMs = 0;
            this._pollGpuQueries();
            const level = this.ladder.getLevel();
            if (!this._uploadSource(sourceCanvas)) return false;
            const setupStart = timingNow();
            this._ensureTargets(level);
            if (level <= POST_FX_LEVELS.REDUCED && feed?.water?.mask) {
                this._uploadMask(feed.water.mask, feed.water.maskRevision ?? null);
            }
            this._uploadPoolMask(level <= POST_FX_LEVELS.REDUCED ? feed?.poolMask : null);
            const emission = level <= POST_FX_LEVELS.REDUCED && feed?.emission
                ? this._uploadEmission(feed.emission)
                : false;
            if (!emission) {
                // Discontinuity: consuming no emission invalidates the stored
                // GPU emission revision so a subsequent disjoint emitter forces
                // a full upload instead of patching over stale pixels.
                this.emissionRevision = null;
            }
            const setupSample = Math.max(0, timingNow() - setupStart - this._frameMaskUploadMs);
            this.setupCpuMs = setEma(this.setupCpuMs, setupSample);
            this.maskUploadMs = setEma(this.maskUploadMs, this._frameMaskUploadMs);

            const shaderStart = timingNow();
            gl.bindVertexArray(this.vao);
            const timer = this._beginTimer();
            const minimal = level === POST_FX_LEVELS.MINIMAL;
            gl.bindFramebuffer(gl.FRAMEBUFFER, minimal ? null : this.sceneTarget.framebuffer);
            gl.viewport(0, 0, this.width, this.height);
            gl.useProgram(this.mainProgram);
            this._setMainUniforms(feed, level);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, this.sourceTexture);
            if (!minimal) {
                gl.activeTexture(gl.TEXTURE1);
                gl.bindTexture(gl.TEXTURE_2D, this.waterMaskTexture);
                gl.activeTexture(gl.TEXTURE2);
                gl.bindTexture(gl.TEXTURE_2D, this.poolMaskTexture);
            }
            gl.drawArrays(gl.TRIANGLES, 0, 3);

            if (!minimal) {
                // 1.3 — the resident rule: the emitters' own emission blooms,
                // at 0.72 (FULL) or 0.42 (REDUCED) of the envelope's bloom
                // share; nothing emitting means no bloom at all.
                let bloomTexture = this.bloomA.texture;
                if (emission) {
                    gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomA.framebuffer);
                    gl.viewport(0, 0, this.bloomA.width, this.bloomA.height);
                    gl.useProgram(this.bloomProgram);
                    gl.uniform1i(this.bloomUniforms.u_input, 0);
                    gl.uniform2f(this.bloomUniforms.u_texel, 1 / this.width, 1 / this.height);
                    gl.uniform1i(this.bloomUniforms.u_extract, 1);
                    gl.activeTexture(gl.TEXTURE0);
                    gl.bindTexture(gl.TEXTURE_2D, this.emissionTexture);
                    gl.drawArrays(gl.TRIANGLES, 0, 3);
                    if (level === POST_FX_LEVELS.FULL) {
                        gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomB.framebuffer);
                        gl.viewport(0, 0, this.bloomB.width, this.bloomB.height);
                        gl.uniform1i(this.bloomUniforms.u_extract, 0);
                        gl.uniform2f(this.bloomUniforms.u_texel, 1 / this.bloomA.width, 1 / this.bloomA.height);
                        gl.bindTexture(gl.TEXTURE_2D, this.bloomA.texture);
                        gl.drawArrays(gl.TRIANGLES, 0, 3);
                        bloomTexture = this.bloomB.texture;
                    }
                }

                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                gl.viewport(0, 0, this.width, this.height);
                gl.useProgram(this.compositeProgram);
                gl.uniform1i(this.compositeUniforms.u_scene, 0);
                gl.uniform1i(this.compositeUniforms.u_bloom, 1);
                const bloomShare = level === POST_FX_LEVELS.FULL ? 0.72 : 0.42;
                const bloomEnergy = clamp(finite(sourceEnergyFor(feed?.lighting).bloom, 1), 0, 2);
                gl.uniform1f(this.compositeUniforms.u_bloomStrength, emission ? bloomShare * bloomEnergy : 0);
                gl.activeTexture(gl.TEXTURE0);
                gl.bindTexture(gl.TEXTURE_2D, this.sceneTarget.texture);
                gl.activeTexture(gl.TEXTURE1);
                gl.bindTexture(gl.TEXTURE_2D, bloomTexture);
                gl.drawArrays(gl.TRIANGLES, 0, 3);
            }
            this._endTimer(timer);

            gl.bindTexture(gl.TEXTURE_2D, null);
            gl.bindVertexArray(null);
            const frameEnd = timingNow();
            this.shaderCpuMs = setEma(this.shaderCpuMs, frameEnd - shaderStart);
            this.cpuMs = this.shaderCpuMs;
            this.renderTotalCpuMs = setEma(this.renderTotalCpuMs, frameEnd - frameStart);
            // Gap between consecutive renders catches driver stalls that the
            // instrumented upload/cpu/gpu windows cannot see.
            const frameGapMs = this._lastRenderEndMs != null ? frameEnd - this._lastRenderEndMs : 0;
            this.frameGapMs = frameGapMs;
            this._lastRenderEndMs = frameEnd;
            const dpr = feed.viewport?.dpr ?? globalThis.devicePixelRatio ?? 1;
            const changed = this._displayDpr != null && this._displayDpr !== dpr;
            this._displayDpr = dpr;
            if (changed) this.ladder.relatch();
            const intervalMs = changed ? null : this._pendingPresentIntervalMs;
            this._pendingPresentIntervalMs = null;
            const metrics = this._ladderMetrics;
            metrics.intervalMs = intervalMs;
            metrics.uploadMs = this.uploadMs || 0;
            metrics.auxUploadMs = this.maskUploadMs || 0;
            metrics.setupCpuMs = this.setupCpuMs || 0;
            metrics.shaderCpuMs = this.shaderCpuMs || 0;
            metrics.gpuMs = this.gpuMs;
            metrics.frameGapMs = frameGapMs;
            this.ladder.update(metrics, frameEnd);
            this.frames++;
            return true;
        } catch (error) {
            // A poisoned context flag with no trace makes shader bugs
            // undiagnosable; warn once, then fall back silently.
            if (!this._renderErrorLogged) {
                this._renderErrorLogged = true;
                console.warn('[PostFx] render failed, falling back to Canvas 2D grade:', error);
            }
            this.contextHealthy = false;
            return false;
        }
    }

    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        globalThis.document?.removeEventListener?.('visibilitychange', this._onVisibilityChange);
        this.canvas?.removeEventListener?.('webglcontextlost', this._onContextLost, false);
        this.canvas?.removeEventListener?.('webglcontextrestored', this._onContextRestored, false);
        if (this.gl && !this.gl.isContextLost?.()) {
            for (const query of this.pendingGpuQueries) this.gl.deleteQuery(query);
        }
        this._releaseGpuResources();
        this.pendingGpuQueries.length = 0;
        this.textureBytes = 0;
        this.resourceBytes = gpuResourceAccounting();
        this.sourceCanvasPixels = 0;
        this.unifiedResources = unifiedRendererResourceAccounting();
        this.contextHealthy = false;
    }

    getResourceAccounting() {
        return {
            textures: { ...(this.resourceBytes?.textures || {}) },
            attachments: { ...(this.resourceBytes?.attachments || {}) },
            buffers: { ...(this.resourceBytes?.buffers || {}) },
            groupTotals: { ...(this.resourceBytes?.groupTotals || {}) },
            totalBytes: Number(this.resourceBytes?.totalBytes) || 0,
        };
    }

    getDiagnostics() {
        const ladder = this.ladder.getState();
        return {
            supported: this.supported,
            active: this.isActive(),
            suspended: this.suspended,
            level: this.ladder.getLevel(),
            uploadMs: this.uploadMs ?? 0,
            maskUploadMs: this.maskUploadMs ?? 0,
            waterMaskUploadMs: this.waterMaskUploadMs ?? 0,
            poolMaskUploadMs: this.poolMaskUploadMs ?? 0,
            emissionUploadMs: this.emissionUploadMs ?? 0,
            setupCpuMs: this.setupCpuMs ?? 0,
            shaderCpuMs: this.shaderCpuMs ?? 0,
            gpuMs: this.timerExtension ? this.gpuMs : null,
            // Compatibility for existing diagnostics readers.
            cpuMs: this.cpuMs ?? 0,
            renderTotalCpuMs: this.renderTotalCpuMs ?? 0,
            frameGapMs: this.frameGapMs,
            uploadCounters: { ...this.uploadCounters },
            textureBytes: this.textureBytes,
            resources: this.getResourceAccounting(),
            unifiedResources: {
                canvas: { ...(this.unifiedResources?.canvas || {}) },
                canvasBytes: this.unifiedResources?.canvasBytes || 0,
                gpuBytes: this.unifiedResources?.gpuBytes || 0,
                totalBytes: this.unifiedResources?.totalBytes || 0,
                budgetBytes: this.unifiedResources?.budgetBytes || 0,
            },
            ladder: {
                effectiveLevel: ladder.effectiveLevel,
                lastScore: ladder.lastScore,
                lastDriver: ladder.lastDriver,
                lastDecisionReason: ladder.lastDecisionReason,
                lastDegradationReason: ladder.lastDegradationReason,
                lastTransitionAtMs: ladder.lastTransitionAtMs,
                lastTransitionMetrics: ladder.lastTransitionMetrics
                    ? { ...ladder.lastTransitionMetrics }
                    : null,
                override: ladder.override,
                budgetMs: ladder.budgetMs ?? null,
                refreshHz: ladder.refreshHz ?? null,
                missShare: ladder.missShare ?? null,
                timerVeto: ladder.timerVeto ?? null,
            },
            frames: this.frames,
        };
    }
}

export function createPostFx({ canvas, enabled = true } = {}) {
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    const instance = new PostFxInstance(canvas, enabled);
    return instance.supported ? instance : null;
}
