import { finite, clampBetween as clamp } from '../../../domain/utils/ColorMath.js';
import { sceneOptions, terrainMaskFor } from './GpuSceneOptions.js';
import { SURFACE_RELIEF_DEFAULT, normalizeSurfaceRelief, surfaceReliefStrengthFor } from '../../shared/DisplaySettings.js';
import { coastFieldTexels } from '../CoastBake.js';
import { mirrorStormDrop, waterMoodFor } from '../CoastMood.js';
import { openSeaSky, openSeaHazeRows, openSeaSquall } from '../OuterOcean.js';
import { HDR_HIGHLIGHTS_DEFAULT, resolveDisplayColor } from '../DisplayColor.js';
import { NEUTRAL_GRADE } from '../GradeEvaluator.js';
import { CUE_RUN_VERTICES } from '../GroundCueRecords.js';
import { lookStrength } from '../LookStrengths.js';
import { particleMotifMask } from '../ParticleSystem.js';
import { rainSplashMask, gpuRainField } from '../WeatherRenderer.js';
import { resolveFirelight } from './Firelight.js';
import { GpuAlbedoPage } from './GpuAlbedoPage.js';
import { GpuFrameReuse, stageGpuFrameBindings } from './GpuFrameReuse.js';
import {
    createWaterFx, createAtmosphereCourses, createSeaState, createSeaWeather, createPuddleUniforms, cloudTile,
    resolveCamera, resolveFxCamera, resolveFrameGrade, resolveWeatherUniform, resolveWaterFx, resolveDiurnalFrame, resolveLights,
    resolvePaletteLut, agentPaletteLut, resolvePuddles, resolveSeaWeather, resolveOccluderChannel, resolveFatPixels,
} from './GpuFrameState.js';
import {
    createRecordStaging, stageGpuRecords, RECORD_INSTANCE_BYTES, RECORD_HEAD_BYTES, RECORD_OFFSETS,
    RECORD_TAIL_RESPONSE, RECORD_TAIL_RECEIVER,
} from './GpuRecordLayout.js';
import {
    EFFECT_BUDGET, defaultFrontier, GRADE_UNIFORM_NAMES, GPU_PARTICLE_INSTANCE_BYTES, CLOUD_TILE_SIZE,
    GPU_RECORD_FLAGS, effectBudgetMode, uploadGradeUniforms, MAX_LIGHT_RECORDS, LIGHT_RECORD_ROWS,
    LIGHT_TILE_STRIDE, buildStableGpuBatches,
} from './GpuWorldPolicy.js';
import {
    GpuWorldRendererShared, initializeWorldRenderer, TARGET_RETENTION_MS, bloomExtent, resizeWorldBacking,
    trimTextureCache, recordPass, recordFrameTimerSample, captureRecordWords, GPU_PASS_NAMES, worldDiagnostics,
    accountSourceTextures, worldMemoryBudgets, MAX_CACHED_TEXTURE_BYTES, RAIN_SPLASH_BITS,
} from './GpuWorldRendererShared.js';
import { resolveSunShade } from './SunShade.js';
import { ATMOSPHERE_COURSE_UNIFORM_NAMES } from './glsl/atmosphere.js';
import { BLOOM_FRAGMENT } from './glsl/bloom.js';
import {
    FULLSCREEN_VERTEX, COMPOSITE_FRAGMENT, MARK_FRAGMENT, COMPOSITE_P3_FRAGMENT, MARK_P3_FRAGMENT, P3_EMISSION_UNIT,
    DEBUG_LOAD_FRAGMENT,
} from './glsl/composite.js';
import { PARTICLE_VERTEX, PARTICLE_FRAGMENT } from './glsl/particle.js';
import { RAIN_VERTEX, RAIN_FRAGMENT } from './glsl/rain.js';
import { QUAD_VERTEX, SCENE_FRAGMENT, sceneFragmentSource, quadVertexSource, captureFragmentSource } from './glsl/scene.js';
import { SEA_WEATHER_UNIFORM_NAMES } from './glsl/water.js';
import { POST_FX_LEVELS } from '../postfx/PostFxLadder.js';
import { SCENE_SAMPLER_UNITS } from './WorldLookConstants.js';

export * from './WorldLookConstants.js';
export { snapshotWebglFence } from './WebglProbe.js';
export { SCENE_FRAGMENT } from './glsl/scene.js';
export { MIST_GLSL } from './glsl/atmosphere.js';
export { SEA_SWELL_GLSL } from './glsl/water.js';
export { RAIN_VERTEX, RAIN_FRAGMENT } from './glsl/rain.js';

const OPEN_SEA_ZERO4 = new Float32Array(4);

// V9 / B.1a — one instance per record (GpuRecordLayout: the 72-byte layout,
// the head-only default tail, the shared staging), drawn as a 4-vertex
// TRIANGLE_STRIP with every attribute at divisor 1; loc5 is read through
// vertexAttribIPointer. A head-only batch's draw disables arrays 3-5 and the
// vertex stage reads the tail as constant generic attributes. WebGL2 has no
// base instance: every batch re-points its attributes at its own byte range
// (`_pointRecordInstances`).
const SCENE_DEPTH_BYTES_PER_PIXEL = EFFECT_BUDGET['particle-depth'].cost.attachmentBytesPerPixel;
// GW-1 / GW-2 — the ground-weather uniform with no field bound.
const ZERO_GROUND_WEATHER = new Float32Array(4);
const PARTICLE_SAMPLER_UNITS = Object.freeze({ motifs: 0, cloudTile: 1 });
// 3.3 / 3.4 — the composite's open sea reads the cloud tile and the C-W3
// gust field on its own units.
const COMPOSITE_SAMPLER_UNITS = Object.freeze({ scene: 0, bloom: 1, cloudTile: 2, seaGust: 3 });
// V9 typed-texture formats: `bytesPerTexel` is the real resident size (the
// cache's accounting unit), never the x4 of an RGBA canvas.
const TEXTURE_FORMATS = Object.freeze({
    rgba8: Object.freeze({ internalFormat: 'RGBA8', format: 'RGBA', type: 'UNSIGNED_BYTE', bytesPerTexel: 4, array: Uint8Array }),
    r8: Object.freeze({ internalFormat: 'R8', format: 'RED', type: 'UNSIGNED_BYTE', bytesPerTexel: 1, array: Uint8Array }),
    rg8: Object.freeze({ internalFormat: 'RG8', format: 'RG', type: 'UNSIGNED_BYTE', bytesPerTexel: 2, array: Uint8Array }),
    r16ui: Object.freeze({ internalFormat: 'R16UI', format: 'RED_INTEGER', type: 'UNSIGNED_SHORT', bytesPerTexel: 2, array: Uint16Array }),
    rgba32f: Object.freeze({ internalFormat: 'RGBA32F', format: 'RGBA', type: 'FLOAT', bytesPerTexel: 16, array: Float32Array }),
});

function compileShader(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return shader;
}

function validateShader(gl, shader) {
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(shader) || 'unknown shader error');
    }
}

function validateProgram(gl, program, vertex, fragment) {
    try {
        // Preserve vertex/fragment/link error precedence, even though all
        // compilation and linking commands have already been issued.
        validateShader(gl, vertex);
        validateShader(gl, fragment);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            throw new Error(gl.getProgramInfoLog(program) || 'unknown program link error');
        }
    } catch (error) {
        gl.deleteProgram(program);
        throw error;
    } finally {
        gl.deleteShader(vertex);
        gl.deleteShader(fragment);
    }
}

function createProgram(gl, vertexSource, fragmentSource, pendingPrograms = null) {
    const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
    const program = gl.createProgram();
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (pendingPrograms) {
        pendingPrograms.push({ program, vertex, fragment });
    } else {
        // On-demand P3 and debug-load programs remain synchronous.
        validateProgram(gl, program, vertex, fragment);
    }
    return program;
}

function validatePrograms(gl, pendingPrograms) {
    for (let index = 0; index < pendingPrograms.length; index++) {
        const { program, vertex, fragment } = pendingPrograms[index];
        try {
            validateProgram(gl, program, vertex, fragment);
        } catch (error) {
            // The failed program is already released. Commands for the rest
            // of the batch were issued, but none of their handles may leak.
            for (let remaining = index + 1; remaining < pendingPrograms.length; remaining++) {
                const pending = pendingPrograms[remaining];
                gl.deleteShader(pending.vertex);
                gl.deleteShader(pending.fragment);
                gl.deleteProgram(pending.program);
            }
            throw error;
        }
    }
}

function uniformLocations(gl, program, names) {
    return names.reduce((out, name) => {
        out[name] = gl.getUniformLocation(program, name);
        return out;
    }, {});
}

export { captureRecordWords, RAIN_SPLASH_BITS };
export { isEvictableAgentTexture as evictableAgentTexture } from './GpuTextureCache.js';

function deleteSourceTexture(renderer, texture) {
    renderer.gl.deleteTexture(texture);
}

export class GpuWorldRenderer extends GpuWorldRendererShared {
    constructor(canvas, { enabled = true } = {}) {
        super();
        this.canvas = canvas || null;
        this.enabled = Boolean(enabled);
        this.supported = false;
        this.contextHealthy = false;
        this.disposed = false;
        this.suspended = false;
        initializeWorldRenderer(this, canvas);
        this.groundReliefSupported = defaultFrontier(canvas);
        this.setSurfaceRelief();
        this.timerExtension = null;
        this.pendingGpuQueries = [];
        this._activePassQuery = null;
        this._onVisibilityChange = () => {
            this._pendingPresentIntervalMs = null;
            this._lastRenderAtMs = null;
            this.qualityLadder.clearPacing();
        };
        const debugParams = new URLSearchParams(globalThis.location?.search || '');
        const debugLoadPasses = Number(debugParams.get('gpuLoad'));
        if (debugLoadPasses > 0) {
            this.setDebugLoad({ passes: debugLoadPasses, levels: debugParams.get('gpuLoadLevels') || 'full' });
        }
        this._deferredDeleteTextures = [];
        // V9 instance staging (GpuRecordLayout): one ArrayBuffer seen as
        // float32 and uint16.
        this._recordStaging = createRecordStaging();
        this._vertexScratchUsed = 0;
        this._pointedInstance = -1;
        // RN-1 — the world rain field (WeatherRenderer.gpuRainField) and the
        // share of the rain this frame drew (the overlay draws the rest).
        this._rainMaskTexture = null;
        this._albedoPagedBound = false;
        // GpuFrameState scratch, filled once per frame by its resolvers (the
        // light records and tile index live in `_lightFrame`, uploaded to
        // units 9 and 10 only on a revision change).
        this._lightTilesEmpty = new Uint16Array(1);
        this._camera = { xy: [0, 0], scale: 0 };
        this._waterFx = createWaterFx();
        this._atmosphereCourses = createAtmosphereCourses();
        this.mist = new Float32Array(4);
        this.mistBurn = Float32Array.from([1, 1]);
        this._seaState = createSeaState();
        this._seaWeather = createSeaWeather();
        this._puddles = createPuddleUniforms();
        this._renderErrorLogged = false;
        this._onContextLost = event => {
            event.preventDefault();
            this.contextHealthy = false;
            // A restored WebGL context has a new object namespace. Forget old
            // handles without deleting them; delete* on the restored context
            // produces INVALID_OPERATION warnings for every stale object.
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
            } catch (error) {
                console.warn('[GpuWorldRenderer] context restore failed:', error);
                this.contextHealthy = false;
            }
        };
        // 10.2 / 10.3 — the display path. WebGL never presents HDR (the
        // setting is only reported); P3 swaps in the P3 twins and the
        // display-p3 drawing buffer (DisplayColor.resolveDisplayColor).
        this.hdrMode = HDR_HIGHLIGHTS_DEFAULT;
        this.dynamicRangeHigh = false;
        this.colorGamutP3 = false;
        this._displayWant = resolveDisplayColor({ backend: 'webgl' });
        this._p3 = false;
        // 10.3 — the scene pass staged batch roles in the emission MRT's
        // alpha this frame (`_roleBlend`: OES_draw_buffers_indexed, fetched
        // with the P3 twins; without it no pixel is a role pixel).
        this._rolesWritten = false;
        this._roleBlend = null;
        this.compositeP3Program = null;
        this.compositeP3Uniforms = null;
        this.markP3Program = null;
        this.markP3Uniforms = null;

        if (!canvas?.getContext) return;
        try {
            this.gl = canvas.getContext('webgl2', {
                alpha: true,
                premultipliedAlpha: true,
                antialias: false,
                preserveDrawingBuffer: false,
                // B.2 — nothing reads the default framebuffer's depth: the
                // painter depth (0.6) is the scene target's own DEPTH16
                // renderbuffer and bloom/composite run with DEPTH_TEST off.
                depth: false,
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
            this.supported = true;
        } catch (error) {
            console.warn('[GpuWorldRenderer] initialization failed:', error);
            this.contextHealthy = false;
            this.dispose();
        }
    }

    _initResources() {
        const gl = this.gl;
        this._releaseGpuResources();
        // Submit the entire cold batch before any status/location query can
        // fence the driver's shader compiler. Construction stays synchronous.
        const pendingPrograms = [];
        this.sceneProgram = createProgram(gl, QUAD_VERTEX,
            sceneOptions.specialize ? sceneFragmentSource('sprite') : SCENE_FRAGMENT, pendingPrograms);
        this.particleProgram = createProgram(gl, PARTICLE_VERTEX, PARTICLE_FRAGMENT, pendingPrograms);
        this.rainProgram = createProgram(gl, RAIN_VERTEX, RAIN_FRAGMENT, pendingPrograms);
        this.bloomProgram = createProgram(gl, FULLSCREEN_VERTEX, BLOOM_FRAGMENT, pendingPrograms);
        this.compositeProgram = createProgram(gl, FULLSCREEN_VERTEX, COMPOSITE_FRAGMENT, pendingPrograms);
        this.markProgram = createProgram(gl, QUAD_VERTEX, MARK_FRAGMENT, pendingPrograms);
        if (sceneOptions.specialize) {
            this.terrainProgram = createProgram(gl, QUAD_VERTEX, sceneFragmentSource('terrain'), pendingPrograms);
            // All links are in flight. Only scene errors can use the generic fallback.
            const sprite = pendingPrograms.shift();
            const terrain = pendingPrograms.pop();
            try {
                validatePrograms(gl, pendingPrograms);
            } catch (error) {
                for (const { program, vertex, fragment } of [sprite, terrain]) {
                    gl.deleteShader(vertex);
                    gl.deleteShader(fragment);
                    gl.deleteProgram(program);
                }
                this.terrainProgram = this.sceneProgram = null;
                throw error;
            }
            try {
                validatePrograms(gl, [sprite, terrain]);
            } catch (error) {
                if (gl.isProgram(this.sceneProgram)) gl.deleteProgram(this.sceneProgram);
                this.terrainProgram = this.sceneProgram = null;
                this.sceneProgram = createProgram(gl, QUAD_VERTEX, SCENE_FRAGMENT);
                console.warn('[GpuWorldRenderer] using generic scene shader:', error);
            }
        } else validatePrograms(gl, pendingPrograms);
        this.timerExtension = gl.getExtension?.('EXT_disjoint_timer_query_webgl2') || null;
        const sceneNames = [
            'u_camera', 'u_resolution', 'u_fatPixels', 'u_albedo', 'u_albedoPage', 'u_albedoPaged', 'u_materialMap', 'u_emissiveMap',
            'u_hasMaterialMap', 'u_occluderMap', 'u_hasOccluderMap', 'u_surfaceOffset', 'u_packedGeometry', 'u_hasEmissiveMap', 'u_emitterRoles',
            ...GRADE_UNIFORM_NAMES,
            'u_fogColor', 'u_weather', 'u_time', 'u_motionScale',
            'u_sun', 'u_moonFill', 'u_surfaceReliefStrength', 'u_overcast', 'u_additive',
            'u_lightCount', 'u_lightData', 'u_lightTiles', 'u_lightTileGrid',
            'u_footprint', 'u_footprintRect', 'u_footprintSize', 'u_marchSteps',
            'u_shadeField', 'u_shadeRect', 'u_shade',
            'u_coreEnergy', 'u_skyFar', 'u_skyNear', 'u_faceKey', 'u_faceExtra', 'u_dawnShare', 'u_crestFlash', 'u_snowLit',
            'u_waterMood', 'u_waterSky', 'u_seaSky', 'u_swellDrift',
            'u_cycleOffset', 'u_coastField', 'u_coastRect', 'u_mirrorRect', 'u_mirrorBreak', 'u_waterFx', 'u_glint', 'u_glintStops[0]',
            'u_starlight',
            'u_terrainBatch', 'u_terrainMask[0]', 'u_cueRuns',
            'u_wetness',
            'u_puddleMask', 'u_puddleRect', 'u_puddles', 'u_puddleSky', 'u_puddleGround', 'u_groundWeather',
            'u_paletteLut', 'u_hasPaletteLut', 'u_firelight',
            ...ATMOSPHERE_COURSE_UNIFORM_NAMES,
            ...SEA_WEATHER_UNIFORM_NAMES,
            'u_grassGust', 'u_stillWater', 'u_surfGlow',
        ];
        this.sceneUniforms = uniformLocations(gl, this.sceneProgram, sceneNames);
        if (this.terrainProgram) {
            this.terrainUniforms = uniformLocations(gl, this.terrainProgram, sceneNames);
            // Record by name so uniforms optimized out of either program still
            // reach the other one. Texture bindings are shared across programs.
            this._sceneNames = Object.fromEntries(sceneNames.map(name => [name, name]));
            this._sharedUniforms = new GlFrameCommands(gl);
        }
        this.particleUniforms = uniformLocations(gl, this.particleProgram, [
            'u_camera', 'u_resolution', 'u_motifs', 'u_coreEnergy', ...GRADE_UNIFORM_NAMES,
            ...ATMOSPHERE_COURSE_UNIFORM_NAMES,
        ]);
        this.rainUniforms = uniformLocations(gl, this.rainProgram, [
            'u_camera', 'u_resolution', 'u_rainView', 'u_rainFall', 'u_rainPhase', 'u_rainSplash', 'u_rainMask',
        ]);
        this.bloomUniforms = uniformLocations(gl, this.bloomProgram, ['u_input', 'u_texel', 'u_blur']);
        this.compositeUniforms = uniformLocations(gl, this.compositeProgram, [
            'u_scene', 'u_bloom', 'u_bloomStrength', 'u_flash',
            'u_camera', 'u_resolution',
            ...GRADE_UNIFORM_NAMES, ...ATMOSPHERE_COURSE_UNIFORM_NAMES,
            'u_skyFar', 'u_skyNear', 'u_faceKey', 'u_faceExtra', 'u_dawnShare', 'u_crestFlash',
            'u_waterMood', 'u_waterSky', 'u_swellDrift', 'u_seaOn', 'u_time', 'u_weather', 'u_waterFx', 'u_glint', 'u_glintStops[0]',
            'u_starlight',
            'u_seaSunBand', 'u_fogColor', 'u_seaHaze', 'u_seaSky', 'u_seaSunlit', 'u_seaLift', 'u_seaState',
            'u_seaGust', 'u_seaGustRect', 'u_squall', 'u_squallFall', 'u_fatPixels',
        ]);
        this.markUniforms = uniformLocations(gl, this.markProgram, [
            'u_resolution', 'u_albedo', 'u_albedoPage',
        ]);
        // V9 record VAO: six instance attributes (divisor 1), re-pointed per
        // batch by `_pointRecordInstances`; the strip corner is gl_VertexID.
        this.vao = gl.createVertexArray();
        this.vertexBuffer = gl.createBuffer();
        gl.bindVertexArray(this.vao);
        for (let location = 0; location <= 6; location++) {
            gl.enableVertexAttribArray(location);
            gl.vertexAttribDivisor(location, 1);
        }
        gl.bindVertexArray(null);
        this._pointedInstance = -1;
        this._recordTailArrays = true;
        // T1 mark VAO: the same six V9 attributes over the mark pass's own
        // buffer, full 72-byte records (every mark carries its flags).
        this.markVao = gl.createVertexArray();
        this.markBuffer = gl.createBuffer();
        this.markBufferBytes = 0;
        gl.bindVertexArray(this.markVao);
        for (let location = 0; location <= 6; location++) {
            gl.enableVertexAttribArray(location);
            gl.vertexAttribDivisor(location, 1);
        }
        gl.bindVertexArray(null);
        // 0.6 particle VAO: one static layout over its own small buffer.
        this.particleVao = gl.createVertexArray();
        this.particleBuffer = gl.createBuffer();
        gl.bindVertexArray(this.particleVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.particleBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, this._particleBytes.byteLength, gl.DYNAMIC_DRAW);
        const particleStride = GPU_PARTICLE_INSTANCE_BYTES;
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 4, gl.FLOAT, false, particleStride, 0);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 1, gl.UNSIGNED_SHORT, false, particleStride, 24);
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, particleStride, 16);
        gl.enableVertexAttribArray(3);
        gl.vertexAttribIPointer(3, 4, gl.UNSIGNED_BYTE, particleStride, 20);
        for (let location = 0; location <= 3; location++) gl.vertexAttribDivisor(location, 1);
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        // RN-1 — the rain draw reads no attributes (gl_VertexID / gl_InstanceID).
        this.rainVao = gl.createVertexArray();
        this.emptyMaterialTexture = this._createTexture(1, 1, {
            data: new Uint8Array([0, 0, 0, 0]),
            filter: gl.NEAREST,
        });
        // 1.4 — the baked cloud field. Linear sampling of a smooth noise
        // value; the scene and particle programs quantize it into dithered
        // art-pixel courses on each record's own grid.
        this.cloudTileTexture = this._createTexture(CLOUD_TILE_SIZE, CLOUD_TILE_SIZE, {
            data: cloudTile().data,
            filter: gl.LINEAR,
        });
        gl.bindTexture(gl.TEXTURE_2D, this.cloudTileTexture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
        gl.bindTexture(gl.TEXTURE_2D, null);
        // B.1b — the page reallocates on demand; its 1x1x1 stand-in keeps
        // unit 14 complete for batches drawn before any page exists.
        // Page uploads run before scene binding, with the default read
        // framebuffer. Avoid a synchronous driver query on every dirty page.
        const pageGl = new GlBindMirror(gl, { pageUpload: true }).gl;
        this._albedoPage = new GpuAlbedoPage(pageGl, SCENE_SAMPLER_UNITS.albedoPage);
        this.emptyAlbedoPage = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0 + SCENE_SAMPLER_UNITS.albedoPage);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.emptyAlbedoPage);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.activeTexture(gl.TEXTURE0);
        this._textureEntries.clear();
        this._textureCacheState?.clearResident();
        // A restored context is a fresh binding namespace; the mirror is
        // rebuilt with it (PF-5).
        this._bindMirror = new GlBindMirror(gl);
    }

    // V9 typed-texture creation. `format` names a TEXTURE_FORMATS row: RGBA8
    // (targets, canvases), R8 / RG8 (masks and fields), R16UI (integer
    // indices, read through a usampler2D) and RGBA32F (data rows). Typed
    // fields upload with UNPACK_ALIGNMENT 1 and are read with texelFetch, so
    // they are always nearest-sampled; integer and float32 textures are not
    // filterable in WebGL2.
    _createTexture(width, height, { data = null, filter = null, format = 'rgba8' } = {}) {
        const gl = this.gl;
        const spec = TEXTURE_FORMATS[format];
        if (!spec) throw new Error(`unknown GPU texture format: ${format}`);
        const texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        const sampling = format === 'rgba8' ? (filter ?? gl.NEAREST) : gl.NEAREST;
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, sampling);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, sampling);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        if (format !== 'rgba8') gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl[spec.internalFormat], width, height, 0,
            gl[spec.format], gl[spec.type], data);
        if (format !== 'rgba8') gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        gl.bindTexture(gl.TEXTURE_2D, null);
        return texture;
    }

    _flushDeferredTextureDeletes() {
        const list = this._deferredDeleteTextures;
        if (!list?.length) return;
        for (let index = 0; index < list.length; index++) this.gl?.deleteTexture?.(list[index]);
        list.length = 0;
    }

    _createTarget(width, height, { attachments = 1, filter = null, depth = false } = {}) {
        const gl = this.gl;
        const framebuffer = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        const textures = [];
        const drawBuffers = [];
        for (let index = 0; index < attachments; index++) {
            const texture = this._createTexture(width, height, { filter: index === 1 ? gl.LINEAR : filter });
            textures.push(texture);
            const attachment = gl.COLOR_ATTACHMENT0 + index;
            gl.framebufferTexture2D(gl.FRAMEBUFFER, attachment, gl.TEXTURE_2D, texture, 0);
            drawBuffers.push(attachment);
        }
        // 0.6 — the painter depth: a DEPTH_COMPONENT16 renderbuffer, written
        // by opaque sprite records and read (LEQUAL) by the particle draw, then
        // invalidated before the scene target is unbound.
        let depthBuffer = null;
        if (depth) {
            depthBuffer = gl.createRenderbuffer();
            gl.bindRenderbuffer(gl.RENDERBUFFER, depthBuffer);
            gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, width, height);
            gl.bindRenderbuffer(gl.RENDERBUFFER, null);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthBuffer);
        }
        gl.drawBuffers(drawBuffers);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            for (const texture of textures) gl.deleteTexture(texture);
            if (depthBuffer) gl.deleteRenderbuffer(depthBuffer);
            gl.deleteFramebuffer(framebuffer);
            throw new Error('GPU world framebuffer is incomplete');
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return { framebuffer, textures, depthBuffer, width, height, attachments };
    }

    _releaseTarget(target) {
        if (!target || !this.gl) return;
        this.gl.deleteFramebuffer(target.framebuffer);
        for (const texture of target.textures || []) this.gl.deleteTexture(texture);
        if (target.depthBuffer) this.gl.deleteRenderbuffer(target.depthBuffer);
    }

    _releaseGpuResources() {
        const gl = this.gl;
        if (!gl) return;
        if (gl.isContextLost?.()) {
            this._abandonGpuResources();
            return;
        }
        for (const sample of this.pendingGpuQueries) gl.deleteQuery?.(sample.query);
        this.pendingGpuQueries.length = 0;
        this.timerExtension = null;
        this._releaseTarget(this.sceneTarget);
        this._releaseTarget(this.bloomA);
        this._releaseTarget(this.bloomB);
        this._flushDeferredTextureDeletes?.();
        const deletedTextures = new Set();
        for (const entry of this._textureEntries?.values?.() || []) {
            const texture = entry.backing?.texture || entry.texture;
            if (texture && !deletedTextures.has(texture)) {
                deletedTextures.add(texture);
                gl.deleteTexture(texture);
            }
        }
        this._albedoPage?.release();
        this._albedoPage = null;
        if (this.emptyAlbedoPage) gl.deleteTexture(this.emptyAlbedoPage);
        if (this.emptyMaterialTexture) gl.deleteTexture(this.emptyMaterialTexture);
        if (this.cloudTileTexture) gl.deleteTexture(this.cloudTileTexture);
        if (this.vertexBuffer) gl.deleteBuffer(this.vertexBuffer);
        if (this.vao) gl.deleteVertexArray(this.vao);
        if (this.particleBuffer) gl.deleteBuffer(this.particleBuffer);
        if (this.particleVao) gl.deleteVertexArray(this.particleVao);
        if (this.rainVao) gl.deleteVertexArray(this.rainVao);
        if (this.markBuffer) gl.deleteBuffer(this.markBuffer);
        if (this.markVao) gl.deleteVertexArray(this.markVao);
        for (const program of [this.sceneProgram, this.terrainProgram, this.particleProgram, this.rainProgram, this.bloomProgram, this.compositeProgram, this.markProgram, this.compositeP3Program, this.markP3Program, this._attributionProgram]) {
            if (program) gl.deleteProgram(program);
        }
        this._abandonGpuResources();
    }

    _abandonGpuResources() {
        this._frameReuse?.reset();
        this._stagedShaderTimeMs = undefined;
        this.sceneTarget = null;
        this.bloomA = null;
        this.bloomB = null;
        this._targetNeedsEmission = false;
        this._targetNeedsBloom = false;
        this._lastEmissionUseAt = -Infinity;
        this._lastBloomUseAt = -Infinity;
        if (this._deferredDeleteTextures) this._deferredDeleteTextures.length = 0;
        this._textureEntries?.clear?.();
        this._textureCacheState?.clearResident();
        this._albedoPage?.abandon();
        this._albedoPage = null;
        this.emptyAlbedoPage = null;
        this.emptyMaterialTexture = null;
        this.cloudTileTexture = null;
        this.vertexBuffer = null;
        this.vao = null;
        this.particleBuffer = null;
        this.particleVao = null;
        this.sceneProgram = null;
        this.terrainProgram = null;
        this.terrainUniforms = null;
        this._sharedUniforms = null;
        this._batchProgram = null;
        this._attributionProgram = null;
        this.particleProgram = null;
        this.bloomProgram = null;
        this.compositeProgram = null;
        this.markProgram = null;
        this.compositeP3Program = null;
        this.markP3Program = null;
        this._roleBlend = null;
        this.markBuffer = null;
        this.markVao = null;
        this.markBufferBytes = 0;
        this._pointedInstance = -1;
        this._particleMotifTexture = null;
        this.rainVao = null;
        this.rainProgram = null;
        this._rainMaskTexture = null;
        this.textureBytes = 0;
        this._cachedTextureBytes = 0;
        this._textureCacheNeedsTrim = false;
        this.vertexBufferBytes = 0;
        this.pendingGpuQueries.length = 0;
        this.timerExtension = null;
        this._invalidateGpuTimer();
    }

    _ensureTargets(needsEmission = this._targetNeedsEmission, needsBloom = this._targetNeedsBloom) {
        const gl = this.gl;
        const now = performance.now();
        if (needsEmission) this._lastEmissionUseAt = now;
        if (needsBloom) this._lastBloomUseAt = now;
        this._targetNeedsEmission = needsEmission;
        this._targetNeedsBloom = needsBloom;
        const sameSize = this.sceneTarget?.width === this.width && this.sceneTarget?.height === this.height;
        const keepEmission = needsEmission || (sameSize && this.sceneTarget?.textures[1]
            && now - this._lastEmissionUseAt < TARGET_RETENTION_MS);
        const keepBloom = needsBloom || (sameSize && this.bloomA
            && now - this._lastBloomUseAt < TARGET_RETENTION_MS);
        const bloomWidth = bloomExtent(this.width, this.fxView?.nativeWidth);
        const bloomHeight = bloomExtent(this.height, this.fxView?.nativeHeight);
        const emissionChanged = Boolean(this.sceneTarget?.textures[1]) !== Boolean(keepEmission);
        const bloomChanged = Boolean(this.bloomA) !== Boolean(keepBloom)
            || (this.bloomA && (this.bloomA.width !== bloomWidth || this.bloomA.height !== bloomHeight));
        if (sameSize && !emissionChanged && !bloomChanged) return;
        // Allocation binds on the current unit; preserve the scene uniforms'
        // source binding when promotion happens after their resolution.
        const bound = gl.getParameter(gl.TEXTURE_BINDING_2D);
        if (!sameSize) {
            this._releaseTarget(this.sceneTarget);
            this.sceneTarget = this._createTarget(this.width, this.height, { attachments: keepEmission ? 2 : 1, filter: gl.NEAREST, depth: true });
        } else if (emissionChanged) {
            const target = this.sceneTarget;
            gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
            gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
            if (keepEmission) {
                target.textures[1] = this._createTexture(this.width, this.height, { filter: gl.LINEAR });
                gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, target.textures[1], 0);
            } else {
                gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, null, 0);
                gl.deleteTexture(target.textures.pop());
            }
            target.attachments = target.textures.length;
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }
        if (bloomChanged) {
            this._releaseTarget(this.bloomA);
            this._releaseTarget(this.bloomB);
            this.bloomA = keepBloom ? this._createTarget(bloomWidth, bloomHeight, { filter: gl.LINEAR }) : null;
            this.bloomB = keepBloom ? this._createTarget(bloomWidth, bloomHeight, { filter: gl.LINEAR }) : null;
        }
        gl.bindTexture(gl.TEXTURE_2D, bound && gl.isTexture(bound) ? bound : null);
        this._updateTextureBytes();
    }

    _updateTextureBytes() {
        const target = this.sceneTarget;
        const sceneBytes = target ? target.width * target.height * 4 * target.textures.length : 0;
        const sceneDepthBytes = target?.depthBuffer ? target.width * target.height * SCENE_DEPTH_BYTES_PER_PIXEL : 0;
        const bloomBytes = (this.bloomA ? this.bloomA.width * this.bloomA.height * 4 : 0)
            + (this.bloomB ? this.bloomB.width * this.bloomB.height * 4 : 0);
        this.textureBytes = sceneBytes + sceneDepthBytes + bloomBytes + this._cachedTextureBytes
            + (this._albedoPage?.bytes || 0);
    }

    resize(width, height) {
        this.lastFrameReused = false;
        resizeWorldBacking(this, width, height);
        if (this.canvas) {
            this.canvas.style.pointerEvents = 'none';
            this.canvas.style.imageRendering = 'pixelated';
        }
        if (!this.gl || !this.contextHealthy || this.suspended) return;
        try {
            this._ensureTargets();
        } catch (error) {
            this.contextHealthy = false;
            console.warn('[GpuWorldRenderer] resize failed:', error);
        }
    }

    isActive() {
        return Boolean(this.enabled && this.supported && this.contextHealthy && !this.disposed && !this.suspended);
    }

    setEnabled(enabled) {
        this.enabled = Boolean(enabled);
    }

    suspend() {
        if (this.disposed || this.suspended) return;
        this.suspended = true;
        this._releaseGpuResources();
        this.textureBytes = 0;
    }

    resume() {
        if (this.disposed || !this.suspended || !this.gl) return this.isActive();
        if (this.gl.isContextLost?.()) {
            // Resumed while the context is lost (a GPU-process crash): the
            // pending `webglcontextrestored` rebuilds an unsuspended world.
            this.suspended = false;
            this.contextHealthy = false;
            return false;
        }
        try {
            this.suspended = false;
            this.contextHealthy = true;
            this._initResources();
            this.resize(this.width, this.height);
            // 0.1 — a Dashboard return resumes the last paced level (the
            // display period stays latched) instead of re-climbing from
            // MINIMAL; the timer ring holds pre-suspend spans, so it restarts.
            this.qualityLadder.resume();
            this._invalidateGpuTimer();
            this._lastRenderAtMs = null;
            this._pendingPresentIntervalMs = null;
            return this.contextHealthy;
        } catch (error) {
            this.suspended = true;
            this.contextHealthy = false;
            console.warn('[GpuWorldRenderer] resume failed; Canvas fallback remains active:', error);
            return false;
        }
    }

    _textureHandle(entry) { return entry.texture; }

    _typedFormat(format) { return this.gl && TEXTURE_FORMATS[format]; }

    // texImage2D can resize existing storage.
    _needsNewStorage() { return false; }

    _discardTexture(texture, inFrame) {
        if (inFrame) (this._deferredDeleteTextures ||= []).push(texture);
        else this.gl.deleteTexture(texture);
    }

    _uploadField(target, spec, storageChanged) {
        const gl = this.gl;
        const { width, height, format, source } = target;
        const bound = gl.getParameter(gl.TEXTURE_BINDING_2D);
        try {
            if (!target.texture) target.texture = this._createTexture(width, height, { data: source, format });
            else {
                gl.bindTexture(gl.TEXTURE_2D, target.texture);
                gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
                gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl[spec.format], gl[spec.type], source);
                gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
            }
        } finally {
            gl.bindTexture(gl.TEXTURE_2D, storageChanged && bound && !gl.isTexture(bound) ? null : bound);
        }
    }

    _uploadImage(target, updates, previousTexture) {
        const gl = this.gl;
        const { width, height, source } = target;
        // Restore the caller's active unit so the bind mirror stays truthful.
        const bound = gl.getParameter?.(gl.TEXTURE_BINDING_2D) ?? null;
        let uploadedBytes = 0;
        try {
            if (!target.texture) target.texture = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, target.texture);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
            if (previousTexture && updates) {
                // Seed the new revision with all prior patches, including texels absent from this update.
                const previousFramebuffer = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
                const framebuffer = gl.createFramebuffer();
                try {
                    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, framebuffer);
                    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, previousTexture, 0);
                    gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 0, 0, width, height, 0);
                } finally {
                    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previousFramebuffer);
                    gl.deleteFramebuffer(framebuffer);
                }
            }
            if (updates) {
                for (const update of updates) {
                    if (!update?.source) continue;
                    if (update.sx != null || update.sy != null) {
                        try {
                            gl.pixelStorei(gl.UNPACK_ROW_LENGTH, update.source.width);
                            gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, Math.floor(update.sx || 0));
                            gl.pixelStorei(gl.UNPACK_SKIP_ROWS, Math.floor(update.sy || 0));
                            gl.texSubImage2D(gl.TEXTURE_2D, 0, Math.floor(update.x || 0), Math.floor(update.y || 0),
                                Math.floor(update.width || update.source.width), Math.floor(update.height || update.source.height), gl.RGBA, gl.UNSIGNED_BYTE, update.source);
                        } finally {
                            gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
                            gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
                            gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
                        }
                    } else {
                        gl.texSubImage2D(
                            gl.TEXTURE_2D,
                            0,
                            Math.max(0, Math.floor(update.x || 0)),
                            Math.max(0, Math.floor(update.y || 0)),
                            gl.RGBA,
                            gl.UNSIGNED_BYTE,
                            update.source,
                        );
                    }
                    uploadedBytes += Math.max(0, Math.floor(update.width || update.source.width || 0))
                        * Math.max(0, Math.floor(update.height || update.source.height || 0)) * 4;
                }
            } else {
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
                uploadedBytes = width * height * 4;
            }
            return uploadedBytes;
        } finally {
            gl.bindTexture(gl.TEXTURE_2D, bound && gl.isTexture(bound) ? bound : null);
        }
    }

    _nonTextureBytes() {
        return (this.vertexBufferBytes || 0) + (this.particleBuffer ? this._particleBytes.byteLength : 0);
    }

    _trimTextureCache(protectedFrame = this.frames + 1) {
        this._flushDeferredTextureDeletes();
        trimTextureCache(this, protectedFrame, deleteSourceTexture);
    }

    _beginPass(name) {
        if (this._sampledPass !== name) return;
        this._passStarted = performance.now();
        this._passUploadBytes = this.uploadBytes;
        this._activePassQuery = this._beginGpuTimer();
    }

    _endPass(name, draws, bytes) {
        if (this._sampledPass !== name) return;
        const cpuMs = performance.now() - this._passStarted;
        const sample = { pass: name, draws, bytes: bytes + this.uploadBytes - this._passUploadBytes, cpuMs };
        if (this._activePassQuery) this._endGpuTimer(this._activePassQuery, sample);
        else recordPass(this, { ...sample, gpuMs: null });
        this._activePassQuery = null;
    }

    _beginGpuTimer() {
        if (!this.timerExtension || !this.gl?.createQuery) return null;
        let query = null;
        try {
            query = this.gl.createQuery();
            if (!query) return null;
            this.gl.beginQuery(this.timerExtension.TIME_ELAPSED_EXT, query);
            return query;
        } catch {
            this.gl.deleteQuery?.(query);
            this.gpuTimerErrors++;
            return null;
        }
    }

    _endGpuTimer(query, metadata = null) {
        if (!query || !this.timerExtension) return;
        try {
            const gl = this.gl;
            gl.endQuery(this.timerExtension.TIME_ELAPSED_EXT);
            this.pendingGpuQueries.push({ query, ...metadata });
            if (this.pendingGpuQueries.length > 8) {
                gl.deleteQuery?.(this.pendingGpuQueries.shift().query);
            }
        } catch {
            this.gpuTimerErrors++;
            if (!metadata?.pass) this.gpuMs = null;
            this.gl.deleteQuery?.(query);
        }
    }

    _invalidateGpuTimer() {
        this.gpuMs = null;
        this._gpuTimerRing = null;
        this.gpuMsP25 = null;
        this.qualityTimingSource = 'cpu-fallback';
        this.qualityLadder?.invalidateTimer();
    }

    _pollGpuQueries() {
        if (!this.timerExtension || !this.pendingGpuQueries.length) return;
        const gl = this.gl;
        if (gl.getParameter(this.timerExtension.GPU_DISJOINT_EXT)) {
            // Even not-yet-available queries intersect this invalid interval.
            this.gpuDisjointDiscards += this.pendingGpuQueries.length;
            for (const sample of this.pendingGpuQueries) gl.deleteQuery?.(sample.query);
            this.pendingGpuQueries.length = 0;
            this._invalidateGpuTimer();
            return;
        }
        for (let index = 0; index < this.pendingGpuQueries.length;) {
            const sample = this.pendingGpuQueries[index];
            try {
                if (!gl.getQueryParameter(sample.query, gl.QUERY_RESULT_AVAILABLE)) {
                    index++;
                    continue;
                }
                const gpuMs = Number(gl.getQueryParameter(sample.query, gl.QUERY_RESULT)) / 1e6;
                if (Number.isFinite(gpuMs) && gpuMs >= 0) {
                    if (sample.pass) recordPass(this, { ...sample, query: undefined, gpuMs });
                    else this._recordFrameTimerSample(gpuMs, sample.arm);
                }
            } catch {
                this.gpuTimerErrors++;
                if (!sample.pass) this.gpuMs = null;
            }
            this.pendingGpuQueries.splice(index, 1);
            gl.deleteQuery?.(sample.query);
        }
    }

    _recordFrameTimerSample(gpuMs, arm = undefined) {
        recordFrameTimerSample(this, gpuMs);
        if (arm !== undefined) this._debugLoad?.samples?.[arm]?.push(gpuMs);
    }

    // V9 / B.1a — one instance per record, every batch in one buffer at its
    // own byte offset (GpuRecordLayout.stageGpuRecords): 72 bytes, or the
    // 48-byte head alone when every record of the batch has the default tail.
    _stageFrameVertices(batches, upload = true) {
        const staging = this._recordStaging;
        const byteLength = stageGpuRecords(batches, staging);
        const floats = byteLength / Float32Array.BYTES_PER_ELEMENT;
        this._vertexScratchUsed = floats;
        if (upload) this._uploadFrameVertices(byteLength);
        return byteLength;
    }

    _uploadFrameVertices(byteLength) {
        const staging = this._recordStaging;
        const floats = byteLength / Float32Array.BYTES_PER_ELEMENT;
        const gl = this.gl;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
        const allocatedBytes = this.vertexBufferBytes || 0;
        if (byteLength > allocatedBytes) {
            gl.bufferData(gl.ARRAY_BUFFER, byteLength, gl.DYNAMIC_DRAW);
            this.vertexBufferBytes = byteLength;
        }
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, staging.f32, 0, floats);
        this._pointedInstance = -1;
    }

    // WebGL2 has no base instance: point the V9 attributes at the batch's own
    // byte range (skipped when that range is already current). A head-only
    // batch disables arrays 3-5 and sets the default tail as constant generic
    // attributes instead.
    _pointRecordInstances(batch) {
        const offset = batch.instanceOffset;
        if (this._pointedInstance === offset) return;
        const gl = this.gl;
        const stride = batch.tail ? RECORD_INSTANCE_BYTES : RECORD_HEAD_BYTES;
        gl.vertexAttribPointer(0, 4, gl.FLOAT, false, stride, offset + RECORD_OFFSETS.loc0);
        gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, offset + RECORD_OFFSETS.loc1);
        gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, offset + RECORD_OFFSETS.loc2);
        if (batch.tail) {
            if (!this._recordTailArrays) {
                for (let location = 3; location <= 6; location++) gl.enableVertexAttribArray(location);
                this._recordTailArrays = true;
            }
            gl.vertexAttribPointer(3, 4, gl.UNSIGNED_SHORT, false, stride, offset + RECORD_OFFSETS.loc3);
            gl.vertexAttribPointer(4, 4, gl.UNSIGNED_SHORT, false, stride, offset + RECORD_OFFSETS.loc4);
            gl.vertexAttribIPointer(5, 2, gl.UNSIGNED_SHORT, stride, offset + RECORD_OFFSETS.loc5);
            gl.vertexAttribIPointer(6, 2, gl.UNSIGNED_SHORT, stride, offset + RECORD_OFFSETS.loc6);
        } else if (this._recordTailArrays !== false) {
            for (let location = 3; location <= 6; location++) gl.disableVertexAttribArray(location);
            gl.vertexAttrib4fv(3, RECORD_TAIL_RESPONSE);
            gl.vertexAttrib4fv(4, RECORD_TAIL_RECEIVER);
            gl.vertexAttribI4ui(5, 0, 0, 0, 0);
            gl.vertexAttribI4ui(6, 0, 0, 0, 0);
            this._recordTailArrays = false;
        }
        this._pointedInstance = offset;
    }

    _setCameraUniforms(uniforms, camera) {
        const gl = this._uniformGl || this.gl;
        const fx = this.fxView;
        const view = this._camera = resolveFxCamera(camera, fx, this._camera);
        gl.uniform3f(uniforms.u_camera, view.xy[0], view.xy[1], view.scale);
        if (uniforms.u_fxDivisor != null) {
            gl.uniform2f(uniforms.u_nativeResolution, fx?.nativeWidth ?? this.width, fx?.nativeHeight ?? this.height);
            gl.uniform2f(uniforms.u_fxPad, fx?.padX ?? 0, fx?.padY ?? 0);
            gl.uniform1f(uniforms.u_fxDivisor, fx?.divisor ?? 1);
        }
    }

    _setBatchUniforms(uniforms, batch, flags) {
        const gl = this._uniformGl || this.gl;
        const albedo = batch.albedoTexture;
        if (!albedo) return 0;
        const material = batch.materialTexture;
        const units = SCENE_SAMPLER_UNITS;
        // B.1b — a paged batch samples the page already bound on its unit.
        const paged = Boolean(batch.page);
        if (paged !== this._albedoPagedBound) {
            gl.uniform1i(uniforms.u_albedoPaged, paged ? 1 : 0);
            this._albedoPagedBound = paged;
        }
        if (!paged) {
            gl.activeTexture(gl.TEXTURE0 + units.albedo);
            gl.bindTexture(gl.TEXTURE_2D, albedo);
        }
        // PF-5 — the has-map flags gate the shader's samples (ternaries in
        // SCENE_FRAGMENT), so a batch without a sidecar need not rebind the
        // unit: the last complete texture sits there (seeded to the empty
        // texture once per frame in `_stageGlUniforms`) and is never read.
        // The sampler-unit uniforms never change per batch either; they are
        // staged once with the seed.
        setBatchFlag(gl, flags, uniforms.u_additive, batch.blend === 'add' ? 1 : 0);
        if (uniforms.u_emitterRoles) {
            const emitterRoles = this._rolesWritten && batch.emissiveTexture && batch.blend !== 'add' && !batch.cueRuns;
            setBatchFlag(gl, flags, uniforms.u_emitterRoles, emitterRoles ? 1 : 0);
        }
        setBatchFlag(gl, flags, uniforms.u_hasMaterialMap, material ? 1 : 0);
        if (material) {
            gl.activeTexture(gl.TEXTURE0 + units.material);
            gl.bindTexture(gl.TEXTURE_2D, material);
        }
        if (uniforms.u_emissiveMap) {
            setBatchFlag(gl, flags, uniforms.u_hasEmissiveMap, batch.emissiveTexture ? 1 : 0);
            if (batch.emissiveTexture) {
                gl.activeTexture(gl.TEXTURE0 + units.emissive);
                gl.bindTexture(gl.TEXTURE_2D, batch.emissiveTexture);
            }
        }
        if (uniforms.u_occluderMap) {
            setBatchFlag(gl, flags, uniforms.u_hasOccluderMap, batch.occluderTexture ? 1 : 0);
            if (batch.occluderTexture) {
                gl.activeTexture(gl.TEXTURE0 + units.occluder);
                gl.bindTexture(gl.TEXTURE_2D, batch.occluderTexture);
            }
        }
        if (uniforms['u_terrainMask[0]'] && batch.records[0]?.id === 'terrain:static') {
            const mask = terrainMaskFor(batch.records[0], true);
            gl.uniform4iv(uniforms['u_terrainMask[0]'], new Int32Array(mask.buffer, mask.byteOffset, 8));
        }
        if (uniforms.u_surfaceOffset) {
            const off = batch.records[0]?.surfaceOffset;
            gl.uniform2f(uniforms.u_surfaceOffset, off ? finite(off[0], 0) : 0, off ? finite(off[1], 0) : 0);
        }
        if (uniforms.u_puddleGround || uniforms.u_terrainBatch) {
            const terrain = batch.records[0]?.id === 'terrain:static';
            if (uniforms.u_puddleGround) setBatchFlag(gl, flags, uniforms.u_puddleGround, this._puddleActive && terrain ? 1 : 0);
            if (uniforms.u_terrainBatch) setBatchFlag(gl, flags, uniforms.u_terrainBatch, terrain ? 1 : 0);
        }
        // 4.6 — fat pixels per batch: on a flight frame, unless the batch's
        // records opt out (V9 fatOptOut: backing-pixel textures such as the
        // ground-cue layer).
        if (uniforms.u_fatPixels) {
            const optOut = ((batch.records[0]?.flags || 0) & GPU_RECORD_FLAGS.fatOptOut) !== 0;
            setBatchFlag(gl, flags, uniforms.u_fatPixels, this.fatPixelsFrame && !optOut ? 1 : 0);
        }
        setBatchFlag(gl, flags, uniforms.u_cueRuns, batch.cueRuns ? 1 : 0);
    }

    _stageSceneBatch(batch, flags) {
        const terrain = this.terrainProgram && batch.records[0]?.id === 'terrain:static';
        const program = terrain ? this.terrainProgram : this.sceneProgram;
        if (this._batchProgram !== program) {
            this._uniformGl.useProgram(program);
            this._batchProgram = program;
            this._albedoPagedBound = null;
            flags.clear();
        }
        this._setBatchUniforms(terrain ? this.terrainUniforms : this.sceneUniforms, batch, flags);
    }

    _drawBatch(batch) {
        if (!batch.albedoTexture) return 0;
        const gl = this.gl;
        this._pointRecordInstances(batch);
        if (batch.cueRuns) {
            // B.3 — six vertices per dot of every run (GroundCueRecords).
            gl.drawArraysInstanced(gl.TRIANGLES, 0, CUE_RUN_VERTICES, batch.count);
        } else {
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.count);
        }
        return batch.records.length;
    }

    // 3.1 / 3.6 — the coast lattice fields on units 7 (cycle offset, R8) and
    // 8 (coast field + 3.7 mirror stops, RGBA8), uploaded through the V9 typed path once per coast
    // bake. MINIMAL (crests frozen, swash off) leaves both unbound and
    // `u_coastRect.z` 0, so every reader early-outs.
    _bindWaterFields(uniforms, fields, qualityLevel) {
        const gl = this._uniformGl || this.gl;
        let cycle = null;
        let coast = null;
        const live = effectBudgetMode('waterCrests', qualityLevel) === 'on'
            || effectBudgetMode('coastSwash', qualityLevel) === 'on';
        const baked = fields?.cols > 0 && fields?.rows > 0;
        if (live && baked) {
            cycle = this.uploadTypedTexture('field:cycle-offset', {
                width: fields.cols, height: fields.rows, format: 'r8', data: fields.cycleOffset, revision: fields.revision,
            });
        }
        // EN-7 — the coast field stays bound at MINIMAL for its mirror
        // stops alone (`u_mirrorRect`); every other reader keeps
        // `u_coastRect` 0 there.
        if (baked) {
            coast = this.uploadTypedTexture('field:coast', {
                width: fields.cols, height: fields.rows, format: 'rgba8', data: coastFieldTexels(fields), revision: fields.revision,
            });
        }
        const present = Boolean(cycle && coast);
        gl.activeTexture(gl.TEXTURE0 + SCENE_SAMPLER_UNITS.cycleOffset);
        gl.bindTexture(gl.TEXTURE_2D, present ? cycle : this.emptyMaterialTexture);
        gl.uniform1i(uniforms.u_cycleOffset, SCENE_SAMPLER_UNITS.cycleOffset);
        gl.activeTexture(gl.TEXTURE0 + SCENE_SAMPLER_UNITS.coastField);
        gl.bindTexture(gl.TEXTURE_2D, coast || this.emptyMaterialTexture);
        gl.uniform1i(uniforms.u_coastField, SCENE_SAMPLER_UNITS.coastField);
        if (present) gl.uniform4f(uniforms.u_coastRect, fields.x, fields.y, fields.cols, fields.rows);
        else gl.uniform4f(uniforms.u_coastRect, 0, 0, 0, 0);
        if (coast) gl.uniform4f(uniforms.u_mirrorRect, fields.x, fields.y, fields.cols, fields.rows);
        else gl.uniform4f(uniforms.u_mirrorRect, 0, 0, 0, 0);
        this.waterFieldsActive = present;
    }

    _bindSceneSamplers(gl, uniforms) {
        // B.1b — the albedo page (or its stand-in) stays on unit 14;
        // unit 0 starts empty in case a paged batch draws first.
        gl.activeTexture(gl.TEXTURE0 + SCENE_SAMPLER_UNITS.albedoPage);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, this._albedoPage?.texture || this.emptyAlbedoPage);
        gl.uniform1i(uniforms.u_albedoPage, SCENE_SAMPLER_UNITS.albedoPage);
        gl.activeTexture(gl.TEXTURE0 + SCENE_SAMPLER_UNITS.albedo);
        gl.bindTexture(gl.TEXTURE_2D, this.emptyMaterialTexture);
        gl.uniform1i(uniforms.u_albedo, SCENE_SAMPLER_UNITS.albedo);
        gl.uniform1i(uniforms.u_albedoPaged, 0);
        // PF-5 — seed the sidecar units and their (never-changing) sampler
        // uniforms once per frame: per-batch staging then only binds a
        // sidecar that exists, instead of rebinding the empty texture for
        // every batch without one.
        const sidecarUnits = [
            [uniforms.u_materialMap, SCENE_SAMPLER_UNITS.material],
            [uniforms.u_emissiveMap, SCENE_SAMPLER_UNITS.emissive],
            [uniforms.u_occluderMap, SCENE_SAMPLER_UNITS.occluder],
        ];
        for (const [location, unit] of sidecarUnits) {
            if (!location) continue;
            gl.uniform1i(location, unit);
            gl.activeTexture(gl.TEXTURE0 + unit);
            gl.bindTexture(gl.TEXTURE_2D, this.emptyMaterialTexture);
        }
    }

    _setSceneUniforms(feed, camera, qualityLevel = POST_FX_LEVELS.FULL, batches = null, uniforms = this.sceneUniforms) {
        const gl = this._uniformGl || this.gl;
        const frame = this._resolveWorldFrame(feed, camera, qualityLevel, batches);
        const { grade, weather, sun, moonFill } = frame;
        // B.2 — packed agent geometry follows the occluder channel toggle
        // (render() sets it before the scene pass), as its uploads did.
        gl.uniform1i(uniforms.u_packedGeometry, this._occluderChannelSkipped ? 0 : 1);
        this._setCameraUniforms(uniforms, camera);
        gl.uniform2f(uniforms.u_resolution, this.width, this.height);
        uploadGradeUniforms(gl, uniforms, grade);
        gl.uniform3fv(uniforms.u_fogColor, grade.fogColor);
        gl.uniform1f(uniforms.u_overcast, frame.overcast);
        gl.uniform4fv(uniforms.u_weather, weather);
        gl.uniform4f(uniforms.u_sun, sun[0], sun[1], sun[2], sun[3]);
        this._resolveSeaWeather(qualityLevel, camera, feed);
        this._uploadAtmosphereCourses(uniforms, SCENE_SAMPLER_UNITS.cloudTile);
        this._uploadSeaWeather(uniforms, SCENE_SAMPLER_UNITS.seaGust);
        // 3.1 — one envelope, three consumers: the core here, the spill on each
        // admitted light below, and the bloom share in `_present`.
        gl.uniform1f(uniforms.u_coreEnergy, frame.coreEnergy);
        gl.uniform1f(uniforms.u_moonFill, moonFill);
        gl.uniform1f(uniforms.u_surfaceReliefStrength, this.surfaceReliefStrength);
        const water = resolveWaterFx(feed, camera, qualityLevel, grade, moonFill, this.fxView?.nativeWidth ?? this.width, this._waterFx);
        gl.uniform4fv(uniforms.u_waterFx, water.fx);
        gl.uniform1f(uniforms.u_starlight, water.starlight);
        gl.uniform1f(uniforms.u_swellDrift, water.swellDrift);
        gl.uniform1f(uniforms.u_surfGlow, water.surfGlow);
        gl.uniform4fv(uniforms.u_glint, water.glint);
        gl.uniform3fv(uniforms['u_glintStops[0]'], water.stops);
        this._bindWaterFields(uniforms, feed.coastWater, qualityLevel);
        const atmosphere = feed.atmosphere || null;
        gl.uniform1f(uniforms.u_mirrorBreak, mirrorStormDrop(feed.weather || atmosphere?.weather, atmosphere));
        const mood = waterMoodFor({ lightGrade: grade, weather: feed.weather || feed.atmosphere?.weather });
        const diurnal = resolveDiurnalFrame(feed, grade);
        gl.uniform3fv(uniforms.u_seaSky, openSeaSky(atmosphere).horizon);
        gl.uniform4fv(uniforms.u_skyFar, diurnal.skyFar);
        gl.uniform4fv(uniforms.u_skyNear, diurnal.skyNear);
        gl.uniform4fv(uniforms.u_faceKey, diurnal.faceKey);
        gl.uniform4fv(uniforms.u_faceExtra, diurnal.faceExtra);
        gl.uniform1f(uniforms.u_dawnShare, diurnal.dawnShare);
        gl.uniform1f(uniforms.u_snowLit, diurnal.snowLit);
        gl.uniform1f(uniforms.u_crestFlash, diurnal.crestFlash);
        gl.uniform2f(uniforms.u_waterMood, mood.night, mood.storm);
        gl.uniform4f(uniforms.u_waterSky, mood.sky[0], mood.sky[1], mood.sky[2], mood.skyWeight);
        // 0.1 / 2.2 / 2.4 / 3.2 — the frame's lights (resolveLights): ranked
        // admission, the tile index, the wet-reflection slots (FULL eight,
        // REDUCED four, MINIMAL none; the static wet darkening still reads)
        // and the footprint march. Bins always span 64 native backing pixels.
        const lightFrame = resolveLights(feed, camera, qualityLevel, {
            width: this.fxView?.nativeWidth ?? this.width,
            height: this.fxView?.nativeHeight ?? this.height,
            view: this.fxView ? resolveCamera(camera, 1, this._nativeCamera) : this._camera,
            clusterOverride: this.lightClusterOverride,
            state: this._lightFrame,
        });
        const wetness = frame.wetness;
        gl.uniform1f(uniforms.u_wetness, wetness);
        this.wetReflectionCount = lightFrame.wetReflectionCount;
        this._uploadPuddles(uniforms, feed, qualityLevel);
        // 3.5 — the authored ramp table. An absent, wrong-sized, or shed table
        // leaves the pilot with today's additive response.
        const lutSource = resolvePaletteLut(qualityLevel, feed);
        const lut = this.uploadTypedTexture('lut:palette-ramp', agentPaletteLut);
        this.paletteLutActive = Boolean(lutSource && lut);
        gl.activeTexture(gl.TEXTURE0 + SCENE_SAMPLER_UNITS.paletteLut);
        gl.bindTexture(gl.TEXTURE_2D, lut || this.emptyMaterialTexture);
        gl.uniform1i(uniforms.u_paletteLut, SCENE_SAMPLER_UNITS.paletteLut);
        gl.uniform1i(uniforms.u_hasPaletteLut, this.paletteLutActive ? 1 : 0);
        // NL-2 / NL-1 — firelight on people and the tuned ramp (Firelight.js).
        const firelight = resolveFirelight(this._firelight ||= new Float32Array(2));
        gl.uniform2f(uniforms.u_firelight, firelight[0], firelight[1]);
        // Keep the existing time channel inside float32's precise range. The
        // one-million-ms period closes on both shader phase multipliers.
        const shaderTimeMs = shaderClockMs(feed);
        gl.uniform1f(uniforms.u_time, shaderTimeMs);
        gl.uniform1f(uniforms.u_motionScale, feed.reducedMotion ? 0 : clamp(finite(feed.motionScale, 1), 0, 2));

        this.localLightPhase = lightFrame.localLightPhase;
        const recordTexture = this.uploadTypedTexture('light:records', {
            width: MAX_LIGHT_RECORDS,
            height: LIGHT_RECORD_ROWS,
            format: 'rgba32f',
            data: lightFrame.records,
            revision: lightFrame.recordsRevision,
        });
        const tileTexture = lightFrame.tiles
            ? this.uploadTypedTexture('light:tiles', {
                width: lightFrame.tilesX * LIGHT_TILE_STRIDE,
                height: lightFrame.tilesY,
                format: 'r16ui',
                data: lightFrame.tiles,
                revision: lightFrame.tilesRevision,
            })
            : this.uploadTypedTexture('light:tiles-empty', {
                width: 1, height: 1, format: 'r16ui', data: this._lightTilesEmpty,
            });
        this.lightCount = lightFrame.count;
        gl.uniform1i(uniforms.u_lightCount, lightFrame.count);
        gl.activeTexture(gl.TEXTURE0 + SCENE_SAMPLER_UNITS.lightData);
        gl.bindTexture(gl.TEXTURE_2D, recordTexture);
        gl.uniform1i(uniforms.u_lightData, SCENE_SAMPLER_UNITS.lightData);
        gl.activeTexture(gl.TEXTURE0 + SCENE_SAMPLER_UNITS.lightTiles);
        gl.bindTexture(gl.TEXTURE_2D, tileTexture);
        gl.uniform1i(uniforms.u_lightTiles, SCENE_SAMPLER_UNITS.lightTiles);
        gl.uniform3i(uniforms.u_lightTileGrid, lightFrame.tilesX, lightFrame.tilesY, lightFrame.clusters ? 1 : 0);
        // 2.2 — the footprint field on unit 6, uploaded once per map/scenery
        // revision, and this level's march length.
        const field = lightFrame.footprint;
        const fieldTexture = field?.data
            ? this.uploadTypedTexture('field:footprint', {
                width: field.width,
                height: field.height,
                format: 'rg8',
                data: field.data,
                revision: field.revision ?? null,
            })
            : null;
        this.footprintMarchSteps = fieldTexture ? lightFrame.marchSteps : 0;
        gl.activeTexture(gl.TEXTURE0 + SCENE_SAMPLER_UNITS.footprint);
        gl.bindTexture(gl.TEXTURE_2D, fieldTexture || this.emptyMaterialTexture);
        gl.uniform1i(uniforms.u_footprint, SCENE_SAMPLER_UNITS.footprint);
        gl.uniform3f(uniforms.u_footprintRect, finite(field?.originX), finite(field?.originY), fieldTexture ? finite(field.cell, 4) : 0);
        gl.uniform2i(uniforms.u_footprintSize, fieldTexture ? field.width : 0, fieldTexture ? field.height : 0);
        gl.uniform1i(uniforms.u_marchSteps, this.footprintMarchSteps);
        // SD-2 — the sun's shade field on unit 2, uploaded once per built
        // field (off: the empty texture and u_shadeRect 0, so no fragment
        // reads it).
        const sunShade = resolveSunShade(feed, this._sunShade ||= {});
        const shadeTexture = sunShade.texture ? this.uploadTypedTexture('field:shade', sunShade.texture) : null;
        gl.activeTexture(gl.TEXTURE0 + SCENE_SAMPLER_UNITS.shadeField);
        gl.bindTexture(gl.TEXTURE_2D, shadeTexture || this.emptyMaterialTexture);
        gl.uniform1i(uniforms.u_shadeField, SCENE_SAMPLER_UNITS.shadeField);
        gl.uniform4f(uniforms.u_shadeRect, sunShade.rect[0], sunShade.rect[1], sunShade.rect[2], shadeTexture ? sunShade.rect[3] : 0);
        gl.uniform4fv(uniforms.u_shade, sunShade.steps);
    }

    _renderScene(batches, camera, feed, qualityLevel = POST_FX_LEVELS.FULL) {
        const gl = this.gl;
        // PF-1 — a direct frame issued the scene uniforms at staging time
        // (nothing between touches program or unit state); a recorded frame
        // replays them. Both paths run the binds through the mirror (PF-5).
        if (!this._directFrame) this._sceneCommands.replay(this._bindMirror);
        const flags = this._directFrame ? new Map() : null;
        const bloomEnabled = this._frameBloomStrength > 0;
        const roles = this._rolesWritten ? this._roleBlend : null;
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneTarget.framebuffer);
        gl.drawBuffers(bloomEnabled || roles
            ? [gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]
            : [gl.COLOR_ATTACHMENT0]);
        gl.viewport(0, 0, this.width, this.height);
        gl.clearColor(0, 0, 0, 0);
        // 0.6 — the particle draw leaves depthMask false, and a masked depth
        // clear is a no-op: open the mask before clearing to the far plane.
        gl.depthMask(true);
        gl.clearDepth(1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.depthFunc(gl.ALWAYS);
        let depthWrites = true;
        let boundRole = 0;
        if (roles) gl.blendColor(0, 0, 0, 0);
        for (let index = 0; index < batches.length; index++) {
            const batch = batches[index];
            const add = batch.blend === 'add';
            if (add) gl.blendFunc(gl.ONE, gl.ONE);
            else gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
            if (roles) {
                this._blendRole(roles, add, batch.emissiveTexture && !batch.cueRuns);
                const role = batch.emissiveTexture && !(batch.records[0]?.ownerSlot > 0) ? 1 : 0;
                if (role !== boundRole) {
                    gl.blendColor(0, 0, 0, role);
                    boundRole = role;
                }
            }
            // Painter order still decides every colour (depthFunc ALWAYS);
            // opaque sprite batches also leave their depth key behind.
            if (batch.writesDepth !== depthWrites) {
                depthWrites = batch.writesDepth === true;
                gl.depthMask(depthWrites);
            }
            if (this._directFrame) {
                // PF-1 — per-batch uniforms must interleave with the draws, so
                // a direct frame issues them here instead of replaying.
                this._uniformGl = this._bindMirror.gl;
                this._stageSceneBatch(batch, flags);
                this._uniformGl = null;
            } else {
                this._batchCommands[index].replay(this._bindMirror);
            }
            this._drawBatch(batch);
        }
        if (boundRole) gl.blendColor(0, 0, 0, 0);
        this._renderParticles(camera, roles);
        this._renderRain(camera, roles);
        // The painter depth never leaves the pass.
        gl.invalidateFramebuffer(gl.FRAMEBUFFER, [gl.DEPTH_ATTACHMENT]);
        return bloomEnabled;
    }

    // 0.6 — every live world particle in one instanced draw, LEQUAL against
    // the painter depth, never writing it. Lit particles take the frame grade
    // uploaded here; emissive ones feed bloom with their own coverage.
    _setParticleUniforms(camera) {
        const gl = this._uniformGl || this.gl;
        const uniforms = this.particleUniforms;
        gl.useProgram(this.particleProgram);
        this._setCameraUniforms(uniforms, camera);
        gl.uniform2f(uniforms.u_resolution, this.width, this.height);
        uploadGradeUniforms(gl, uniforms, this._frameGradeForComposite || NEUTRAL_GRADE);
        gl.uniform1f(uniforms.u_coreEnergy, this._frameCoreEnergy ?? clamp(finite(this.sourceEnergy?.core, 1), 0, 2));
        gl.activeTexture(gl.TEXTURE0 + PARTICLE_SAMPLER_UNITS.motifs);
        gl.bindTexture(gl.TEXTURE_2D, this._particleMotifTexture);
        gl.uniform1i(uniforms.u_motifs, PARTICLE_SAMPLER_UNITS.motifs);
        this._uploadAtmosphereCourses(uniforms, PARTICLE_SAMPLER_UNITS.cloudTile);
    }

    _renderParticles(camera, roles = null) {
        const count = this._particleCount;
        if (!count || !this._particleMotifTexture) return;
        const gl = this.gl;
        if (this._directFrame) {
            // PF-1 — the particle uniforms are issued straight from the pass.
            this._uniformGl = this._bindMirror.gl;
            this._setParticleUniforms(camera);
            this._uniformGl = null;
        } else {
            this._particleCommands.replay(this._bindMirror);
        }
        gl.bindVertexArray(this.particleVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.particleBuffer);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, this._particleViews.u8, 0, count * GPU_PARTICLE_INSTANCE_BYTES);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        if (roles) this._blendRole(roles, false);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(false);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
        gl.depthFunc(gl.ALWAYS);
        gl.bindVertexArray(this.vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
    }

    // RN-1 — this frame's world rain (look `rn1`; EFFECT_BUDGET `world-rain`,
    // off at MINIMAL, where the overlay keeps the whole field) and its
    // open-ground splash mask, before the scene pass binds anything.
    _prepareRain(feed, camera, qualityLevel) {
        const mask = lookStrength('rn1') > 0 ? rainSplashMask(feed?.rainSplashTiles?.()) : null;
        this._rainMaskTexture = mask ? this.uploadTypedTexture('rain:splash-mask', mask) : null;
        const field = gpuRainField(feed?.atmosphere, camera, {
            timeMs: feed?.timeMs,
            viewport: feed?.rainViewport,
            on: effectBudgetMode('world-rain', qualityLevel) === 'on',
            splashMask: Boolean(this._rainMaskTexture),
        }, this._rain);
        this.rainInstances = field.instances;
        this.rainShare = field.instances > 0 ? field.share : 0;
    }

    // RN-1 — the world rain in one instanced draw of two quads per ground
    // cell (the streak and its splash), LEQUAL against the painter depth,
    // never writing it. No attributes: the field is the cell grid hashed in
    // the vertex stage. Its uniforms are issued straight from the pass (a
    // live field changes every frame; the reuse gate reads the same floats).
    _renderRain(camera, roles = null) {
        const count = this.rainInstances;
        if (!count || !this.rainProgram) return;
        const gl = this.gl;
        const bind = this._bindMirror.gl;
        const uniforms = this.rainUniforms;
        const u = this._rain.uniforms;
        gl.useProgram(this.rainProgram);
        this._setCameraUniforms(uniforms, camera);
        gl.uniform2f(uniforms.u_resolution, this.width, this.height);
        gl.uniform4f(uniforms.u_rainView, u[0], u[1], u[2], u[3]);
        gl.uniform4f(uniforms.u_rainFall, u[4], u[5], u[6], u[7]);
        gl.uniform4f(uniforms.u_rainPhase, u[8], u[9], u[10], u[11]);
        gl.uniform4f(uniforms.u_rainSplash, u[12], u[13], u[14], u[15]);
        bind.activeTexture(gl.TEXTURE0 + PARTICLE_SAMPLER_UNITS.motifs);
        bind.bindTexture(gl.TEXTURE_2D, this._rainMaskTexture || this.emptyMaterialTexture);
        gl.uniform1i(uniforms.u_rainMask, PARTICLE_SAMPLER_UNITS.motifs);
        gl.bindVertexArray(this.rainVao);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        if (roles) this._blendRole(roles, false);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(false);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 12, count);
        gl.depthFunc(gl.ALWAYS);
        gl.bindVertexArray(this.vao);
    }

    // 10.3 — attachment 1 (emission) under staged roles: colour exactly as
    // the pass's blendFunc, alpha = the blend constant's role (source-over)
    // or the role beneath (additive).
    _blendRole(ext, additive, emitterRoles = false) {
        const gl = this.gl;
        if (additive) ext.blendFuncSeparateiOES(1, gl.ONE, gl.ONE, gl.ZERO, gl.ONE);
        else if (emitterRoles) ext.blendFuncSeparateiOES(1, gl.ONE, gl.ZERO, gl.ONE, gl.ZERO);
        else ext.blendFuncSeparateiOES(1, gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.CONSTANT_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    }

    _setBloomUniforms(blur) {
        const gl = this._uniformGl || this.gl;
        gl.useProgram(this.bloomProgram);
        gl.uniform1i(this.bloomUniforms.u_input, 0);
        gl.uniform2f(this.bloomUniforms.u_texel,
            1 / (blur ? this.bloomA.width : this.width),
            1 / (blur ? this.bloomA.height : this.height));
        gl.uniform1i(this.bloomUniforms.u_blur, blur ? 1 : 0);
    }

    _renderBloom() {
        const gl = this.gl;
        // PF-5 — the pass's input binds route through the mirror so it stays
        // truthful for the composite and mark passes that follow.
        const binds = this._bindMirror.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomA.framebuffer);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
        gl.viewport(0, 0, this.bloomA.width, this.bloomA.height);
        binds.activeTexture(gl.TEXTURE0);
        binds.bindTexture(gl.TEXTURE_2D, this.sceneTarget.textures[1]);
        if (this._directFrame) {
            this._uniformGl = binds;
            this._setBloomUniforms(false);
            this._uniformGl = null;
        } else this._bloomCommandsA.replay(this._bindMirror);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomB.framebuffer);
        gl.viewport(0, 0, this.bloomB.width, this.bloomB.height);
        binds.bindTexture(gl.TEXTURE_2D, this.bloomA.textures[0]);
        if (this._directFrame) {
            this._uniformGl = binds;
            this._setBloomUniforms(true);
            this._uniformGl = null;
        } else this._bloomCommandsB.replay(this._bindMirror);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    setSurfaceRelief(mode = SURFACE_RELIEF_DEFAULT) {
        this.surfaceReliefMode = normalizeSurfaceRelief(mode);
        this.surfaceReliefStrength = this.groundReliefSupported ? surfaceReliefStrengthFor(this.surfaceReliefMode) : 0;
        return this.surfaceReliefMode;
    }

    /**
     * 10.2 / 10.3 — the HDR setting and the screen's media queries (the
     * caller re-sends them on the setting's event and on each query's
     * `change`). WebGL only takes the P3 path: a display-p3 drawing buffer
     * and the P3 twins; everything else stays the shipped program and bytes.
     */
    setDisplayColor({ hdrMode = this.hdrMode, dynamicRangeHigh = this.dynamicRangeHigh, colorGamutP3 = this.colorGamutP3 } = {}) {
        this._displayWant = resolveDisplayColor({ backend: 'webgl', hdrMode, dynamicRangeHigh, colorGamutP3 });
        this.hdrMode = this._displayWant.mode;
        this.dynamicRangeHigh = dynamicRangeHigh === true;
        this.colorGamutP3 = colorGamutP3 === true;
        const p3 = this._displayWant.p3 && 'drawingBufferColorSpace' in (this.gl || {});
        if (p3 === this._p3) return;
        this._p3 = p3;
        if (this.gl) this.gl.drawingBufferColorSpace = p3 ? 'display-p3' : 'srgb';
    }

    // The P3 twins compile on first use (a P3 screen only).
    _ensureP3Programs() {
        if (this.compositeP3Program && this.markP3Program) return true;
        const gl = this.gl;
        try {
            this._roleBlend = gl.getExtension('OES_draw_buffers_indexed') || null;
            this.compositeP3Program = createProgram(gl, FULLSCREEN_VERTEX, COMPOSITE_P3_FRAGMENT);
            this.compositeP3Uniforms = uniformLocations(gl, this.compositeP3Program, [...Object.keys(this.compositeUniforms), 'u_emission', 'u_roles']);
            this.markP3Program = createProgram(gl, QUAD_VERTEX, MARK_P3_FRAGMENT);
            this.markP3Uniforms = uniformLocations(gl, this.markP3Program, Object.keys(this.markUniforms));
            return true;
        } catch (error) {
            console.warn('[GpuWorldRenderer] P3 twins unavailable; staying sRGB:', error);
            this._p3 = false;
            gl.drawingBufferColorSpace = 'srgb';
            return false;
        }
    }

    _setCompositeUniforms(qualityLevel, camera, feed) {
        const gl = this._uniformGl || this.gl;
        // 10.3 — the P3 twin on a display-p3 drawing buffer, else the shipped program.
        const p3 = this._p3 && this._ensureP3Programs();
        const uniforms = p3 ? this.compositeP3Uniforms : this.compositeUniforms;
        gl.useProgram(p3 ? this.compositeP3Program : this.compositeProgram);
        gl.uniform1i(uniforms.u_scene, COMPOSITE_SAMPLER_UNITS.scene);
        gl.uniform1i(uniforms.u_bloom, COMPOSITE_SAMPLER_UNITS.bloom);
        // The same resolved strength controls target allocation and sampling.
        gl.uniform1f(uniforms.u_bloomStrength, this._frameBloomStrength);
        const flash = feed.flash;
        gl.uniform3f(uniforms.u_flash, finite(flash?.[0], 0), finite(flash?.[1], 0), finite(flash?.[2], 0));
        // The beam and open sea use the same padded projection as the scene.
        this._setCameraUniforms(uniforms, camera);
        gl.uniform1i(uniforms.u_fatPixels, this.fatPixelsFrame ? 1 : 0);
        gl.uniform2f(uniforms.u_resolution, this.width, this.height);
        this._uploadOpenSeaUniforms(qualityLevel, camera, feed, uniforms);
        gl.activeTexture(gl.TEXTURE0 + COMPOSITE_SAMPLER_UNITS.scene);
        gl.bindTexture(gl.TEXTURE_2D, this.sceneTarget.textures[0]);
        gl.activeTexture(gl.TEXTURE0 + COMPOSITE_SAMPLER_UNITS.bloom);
        gl.bindTexture(gl.TEXTURE_2D, this._targetNeedsBloom ? this.bloomB.textures[0] : this.emptyMaterialTexture);
        if (p3) {
            gl.uniform1i(uniforms.u_emission, P3_EMISSION_UNIT);
            gl.uniform1i(uniforms.u_roles, this._rolesWritten ? 1 : 0);
            gl.activeTexture(gl.TEXTURE0 + P3_EMISSION_UNIT);
            gl.bindTexture(gl.TEXTURE_2D, this.sceneTarget.textures[1] || this.emptyMaterialTexture);
        }
    }

    _present(qualityLevel = POST_FX_LEVELS.FULL, camera = null, feed = {}) {
        const gl = this.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.drawBuffers([gl.BACK]);
        gl.viewport(0, 0, this.width, this.height);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        if (this._directFrame) {
            // PF-1 — the composite uniforms are issued straight from the pass.
            this._uniformGl = this._bindMirror.gl;
            this._setCompositeUniforms(qualityLevel, camera, feed);
            this._uniformGl = null;
        } else this._compositeCommands.replay(this._bindMirror);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        if (this._frameLoadPasses > 0) this._drawDebugLoad(this._frameLoadPasses);
    }

    // Wave 10 S5 / T1 — the attention-mark pass (MARK_FRAGMENT) onto the
    // presented frame: `marks` are V9 screen-space records in draw order
    // (AttentionPlates `attentionMarkRecords`), batched by texture without
    // reordering, full 72-byte records on the mark VAO. `markRecords` is how
    // many were drawn this frame; the overlay prints only the plate ink when
    // it equals the frame's mark count, else it draws the whole plate.
    // `late` (drawLateMarks) counts into `lateMarkRecords` instead.
    _setMarkUniforms() {
        const gl = this._uniformGl || this.gl;
        const p3 = this._p3 && this._ensureP3Programs();
        const uniforms = p3 ? this.markP3Uniforms : this.markUniforms;
        gl.useProgram(p3 ? this.markP3Program : this.markProgram);
        gl.uniform2f(uniforms.u_resolution, this.width, this.height);
        gl.uniform1i(uniforms.u_albedo, SCENE_SAMPLER_UNITS.albedo);
        gl.uniform1i(uniforms.u_albedoPage, SCENE_SAMPLER_UNITS.albedoPage);
    }

    _renderMarks(marks, late = false, prepared = null) {
        if (late) {
            this.lateMarkRecords = 0;
            this.lateMarkRoleRecords = 0;
        } else {
            this.markRecords = 0;
            this.markRoleRecords = 0;
        }
        if (!marks?.length || !this.markProgram) return;
        const gl = this.gl;
        const batches = prepared || this._stageMarkInputs(marks);
        const staging = this._markStaging;
        const byteLength = this._markByteLength;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.markBuffer);
        if (byteLength > this.markBufferBytes) {
            gl.bufferData(gl.ARRAY_BUFFER, byteLength, gl.DYNAMIC_DRAW);
            this.markBufferBytes = byteLength;
        }
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, staging.f32, 0, byteLength / Float32Array.BYTES_PER_ELEMENT);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.drawBuffers([gl.BACK]);
        gl.viewport(0, 0, this.width, this.height);
        gl.disable(gl.DEPTH_TEST);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        // PF-5 — the pass's binds route through the mirror; PF-1 has a direct
        // frame (and the late pass) stage the mark uniforms right here.
        const binds = this._bindMirror.gl;
        if (prepared) this._markCommands.replay(this._bindMirror);
        else {
            this._uniformGl = binds;
            this._setMarkUniforms();
            this._uniformGl = null;
        }
        gl.bindVertexArray(this.markVao);
        binds.activeTexture(gl.TEXTURE0 + SCENE_SAMPLER_UNITS.albedo);
        const stride = RECORD_INSTANCE_BYTES;
        let drawn = 0;
        let role = 0;
        for (let index = 0; index < batches.length; index++) {
            const batch = batches[index];
            const first = batch.records[0];
            const texture = this._textureFor(batch.textureKey, batch.source, first?.textureRevision);
            if (!texture) continue;
            binds.bindTexture(gl.TEXTURE_2D, texture);
            const offset = batch.instanceOffset;
            gl.vertexAttribPointer(0, 4, gl.FLOAT, false, stride, offset + RECORD_OFFSETS.loc0);
            gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, offset + RECORD_OFFSETS.loc1);
            gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, offset + RECORD_OFFSETS.loc2);
            gl.vertexAttribPointer(3, 4, gl.UNSIGNED_SHORT, false, stride, offset + RECORD_OFFSETS.loc3);
            gl.vertexAttribPointer(4, 4, gl.UNSIGNED_SHORT, false, stride, offset + RECORD_OFFSETS.loc4);
            gl.vertexAttribIPointer(5, 2, gl.UNSIGNED_SHORT, stride, offset + RECORD_OFFSETS.loc5);
            gl.vertexAttribIPointer(6, 2, gl.UNSIGNED_SHORT, stride, offset + RECORD_OFFSETS.loc6);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.count);
            drawn += batch.count;
            for (let recordIndex = 0; recordIndex < batch.count; recordIndex++) {
                if (batch.records[recordIndex].flags & GPU_RECORD_FLAGS.actionMark) role++;
            }
        }
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
        if (late) {
            this.lateMarkRecords = drawn;
            this.lateMarkRoleRecords = role;
        } else {
            this.markRecords = drawn;
            this.markRoleRecords = role;
        }
    }

    /**
     * 10.2 — marks the overlay hands over after this frame rendered (the C4
     * verified-success cream peak frame, then the frame's T1 marks again so
     * they stay above it, as the overlay stacks them): the mark pass once
     * more onto the same drawing buffer, later in the task. Call it in the
     * same task as a `render` that returned true. Returns the records drawn
     * (`lateMarkRecords`); the caller repaints on the overlay when that falls
     * short of `marks.length`.
     */
    drawLateMarks(marks) {
        this.lateMarkRecords = 0;
        this.lateMarkRoleRecords = 0;
        if (!this._freshOutputThisTask || !this.isActive() || !marks?.length) return 0;
        this._renderMarks(marks, true);
        if (this.lateMarkRecords) this._frameReuse?.invalidate();
        return this.lateMarkRecords;
    }

    /**
     * 0.1 — debug-only GPU-side load for the ladder acceptance run and V2
     * K-slope receipts; off unless set here or by `?gpuLoad=<passes>`.
     * `{ passes, levels }`: `levels: 'full'` (default) draws only at FULL, a
     * load the ladder can shed; `'all'` draws at every level, so shedding
     * cannot help. `{ schedule: [{ id, passes }, …] }` interleaves arms per
     * frame instead, times every frame, and files each whole-frame timer
     * sample under its arm id (`takeDebugLoadSamples()`). `null` or 0 turns it
     * off.
     */
    setDebugLoad(config = null) {
        const previous = this._debugLoad;
        const spec = typeof config === 'number' ? { passes: config } : config;
        const schedule = Array.isArray(spec?.schedule) && spec.schedule.length
            ? spec.schedule.map((arm, index) => ({
                id: String(arm?.id ?? index),
                passes: Math.max(0, Math.floor(finite(arm?.passes))),
            }))
            : null;
        const passes = Math.max(0, Math.floor(finite(spec?.passes)));
        if (!schedule && passes === 0) {
            if (previous?.program && this.gl?.isProgram?.(previous.program)) this.gl.deleteProgram(previous.program);
            this._debugLoad = null;
            return null;
        }
        this._debugLoad = {
            passes,
            levels: spec.levels === 'all' ? 'all' : 'full',
            schedule,
            cursor: 0,
            samples: schedule ? Object.fromEntries(schedule.map(arm => [arm.id, []])) : null,
            program: previous?.program ?? null,
            owner: previous?.owner ?? null,
            sceneLocation: previous?.sceneLocation ?? null,
        };
        return { passes, levels: this._debugLoad.levels, schedule };
    }

    _drawDebugLoad(passes) {
        const gl = this.gl;
        const load = this._debugLoad;
        // The program follows the composite program's lifetime: suspend,
        // resume and context restore all recreate the composite.
        if (!load.program || load.owner !== this.compositeProgram) {
            if (load.program && gl.isProgram(load.program)) gl.deleteProgram(load.program);
            load.program = createProgram(gl, FULLSCREEN_VERTEX, DEBUG_LOAD_FRAGMENT);
            load.owner = this.compositeProgram;
            load.sceneLocation = gl.getUniformLocation(load.program, 'u_scene');
        }
        gl.useProgram(load.program);
        // TEXTURE0 still holds the scene target from the composite.
        gl.uniform1i(load.sceneLocation, 0);
        gl.blendFunc(gl.ONE, gl.ONE);
        for (let index = 0; index < passes; index++) gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }

    // 5.2 — the puddle courses (GpuFrameState.resolvePuddles): GroundBake's
    // R8 site mask on scene unit 11 (uploaded once per ground bake through
    // the V9 typed path, bound only while the C-W2 ground history holds
    // puddles), the puddle level, and the graded sky palette's upper band
    // and horizon the water reflects.
    _uploadPuddles(uniforms, feed, qualityLevel) {
        const gl = this._uniformGl || this.gl;
        const puddles = resolvePuddles(feed, this._puddles, qualityLevel);
        const mask = puddles.mask;
        // GW-1 / GW-2 — the ground weather field (RGBA8, raw bytes) takes
        // this unit instead of the R8 mask while either look is on.
        const texture = mask
            ? this.uploadTypedTexture(puddles.textureKey, {
                width: mask.cols,
                height: mask.rows,
                format: puddles.format,
                data: mask.data,
                revision: puddles.revision,
            })
            : null;
        this._puddleActive = Boolean(texture);
        gl.activeTexture(gl.TEXTURE0 + SCENE_SAMPLER_UNITS.puddleMask);
        gl.bindTexture(gl.TEXTURE_2D, texture || this.emptyMaterialTexture);
        gl.uniform1i(uniforms.u_puddleMask, SCENE_SAMPLER_UNITS.puddleMask);
        gl.uniform1f(uniforms.u_puddles, texture ? puddles.puddles : 0);
        gl.uniform4fv(uniforms.u_groundWeather, texture ? puddles.groundWeather : ZERO_GROUND_WEATHER);
        if (!texture) return;
        gl.uniform4fv(uniforms.u_puddleRect, puddles.rect);
        gl.uniform3fv(uniforms.u_puddleSky, puddles.sky);
    }

    _uploadAtmosphereCourses(uniforms, unit) {
        const gl = this._uniformGl || this.gl;
        const courses = this._atmosphereCourses;
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, this.cloudTileTexture);
        gl.uniform1i(uniforms.u_cloudTile, unit);
        gl.uniform4fv(uniforms.u_cloud, courses.cloud);
        gl.uniform3fv(uniforms.u_cloudThresholds, courses.thresholds);
        gl.uniform4fv(uniforms.u_cloudLone, courses.lone);
        gl.uniform4fv(uniforms.u_haze, courses.haze);
        gl.uniform1f(uniforms.u_hazeStart, courses.hazeStart);
        // MS-1 — the low mist (prepareFrame's resolveMist; zero = today's veil).
        gl.uniform4fv(uniforms.u_mist, this.mist);
        gl.uniform2fv(uniforms.u_mistBurn, this.mistBurn);
    }

    // 3.3 / 3.4 — the composite's open sea: the scene pass's grade, water
    // mood, weather, water clock and path (`_waterFx`), the sky's horizon
    // colours, this frame's cloud courses, the gust field and the forecast
    // squall (both from `_resolveSeaWeather`, shared with the scene's in-map
    // open water). `sea-weather` sheds the sunlit course, the cat's paws and
    // the squall at MINIMAL (the island's cloud courses shed there too).
    _uploadOpenSeaUniforms(qualityLevel, camera, feed, uniforms = this.compositeUniforms) {
        const gl = this._uniformGl || this.gl;
        const grade = this._frameGradeForComposite || resolveFrameGrade(feed);
        const atmosphere = feed.atmosphere || null;
        const weather = feed.weather || atmosphere?.weather || null;
        gl.uniform1i(uniforms.u_seaOn, 1);
        uploadGradeUniforms(gl, uniforms, grade);
        gl.uniform3fv(uniforms.u_fogColor, grade.fogColor);
        gl.uniform1f(uniforms.u_seaSunBand, clamp(finite(grade.sunBand, 1), 0, 1));
        const mood = waterMoodFor({ lightGrade: grade, weather });
        const diurnal = resolveDiurnalFrame(feed, grade);
        gl.uniform4fv(uniforms.u_skyFar, diurnal.skyFar);
        gl.uniform4fv(uniforms.u_skyNear, diurnal.skyNear);
        gl.uniform4fv(uniforms.u_faceKey, diurnal.faceKey);
        gl.uniform4fv(uniforms.u_faceExtra, diurnal.faceExtra);
        gl.uniform1f(uniforms.u_dawnShare, diurnal.dawnShare);
        gl.uniform1f(uniforms.u_crestFlash, diurnal.crestFlash);
        gl.uniform2f(uniforms.u_waterMood, mood.night, mood.storm);
        gl.uniform4f(uniforms.u_waterSky, mood.sky[0], mood.sky[1], mood.sky[2], mood.skyWeight);
        gl.uniform4fv(uniforms.u_weather, this._frameWeather || resolveWeatherUniform(feed));
        const shaderTimeMs = shaderClockMs(feed);
        gl.uniform1f(uniforms.u_time, shaderTimeMs);
        gl.uniform4fv(uniforms.u_waterFx, this._waterFx.fx);
        gl.uniform1f(uniforms.u_starlight, this._waterFx.starlight);
        gl.uniform1f(uniforms.u_swellDrift, this._waterFx.swellDrift);
        gl.uniform4fv(uniforms.u_glint, this._waterFx.glint);
        gl.uniform3fv(uniforms['u_glintStops[0]'], this._waterFx.stops);
        const sky = openSeaSky(atmosphere);
        gl.uniform4f(uniforms.u_seaHaze, sky.haze[0], sky.haze[1], sky.haze[2], openSeaHazeRows(weather?.fog));
        gl.uniform3fv(uniforms.u_seaSky, sky.horizon);
        this._uploadAtmosphereCourses(uniforms, COMPOSITE_SAMPLER_UNITS.cloudTile);
        this._uploadSeaWeather(uniforms, COMPOSITE_SAMPLER_UNITS.seaGust);
        this.openSeaDiagnostics = { squall: Boolean(this._seaWeatherFrame?.squall), paws: Boolean(this._seaWeatherFrame?.gust), sunlit: finite(this._seaWeatherFrame?.sunlit, 0) > 0 };
    }

    // 3.3 / 3.4 — the frame's sea weather (GpuFrameState.resolveSeaWeather,
    // SEA_WEATHER_GLSL) for both the scene's in-map open water and the
    // composite's open sea: the sunlit ceiling, the gust field and the
    // squall, resolved once per frame so both passes read the same step. The
    // gust upload (V9 typed path) runs here, before either pass binds a
    // sampler.
    _resolveSeaWeather(qualityLevel, camera, feed) {
        const frame = this._seaWeatherFrame || (this._seaWeatherFrame = { sunlit: 0, gust: null, grassGust: 0, squall: null });
        // RG-5 — the forecast squall and its shower, for the open sea and the
        // in-map open water alike (`sea-weather` sheds it at MINIMAL).
        frame.squall = effectBudgetMode('sea-weather', qualityLevel) === 'on'
            ? openSeaSquall(feed.weather || feed.atmosphere?.weather || null, feed.timeMs)
            : null;
        const sea = resolveSeaWeather(qualityLevel, camera, feed, {
            courses: this._atmosphereCourses,
            width: this.fxView?.nativeWidth ?? this.width,
            height: this.fxView?.nativeHeight ?? this.height,
        }, this._seaWeather);
        const gust = sea.gust;
        frame.sunlit = sea.sunlit;
        frame.grassGust = sea.grassGust;
        frame.stillPaws = sea.stillPaws;
        frame.stillShare = sea.stillShare;
        frame.gust = gust
            ? this.uploadTypedTexture('sea:gust', {
                width: gust.width,
                height: gust.height,
                format: 'r8',
                data: gust.data,
                revision: gust.revision,
            })
            : null;
    }

    _uploadSeaWeather(uniforms, unit) {
        const gl = this._uniformGl || this.gl;
        const frame = this._seaWeatherFrame;
        const gust = frame?.gust || null;
        gl.uniform1f(uniforms.u_seaSunlit, finite(frame?.sunlit, 0));
        // SEA-1 — the sunlit water's lift in stops (resolveAtmosphereCourses).
        gl.uniform1f(uniforms.u_seaLift, finite(this._atmosphereCourses?.lift, 0));
        // SEA-2 / SEA-3 — the sky on lit water and the sea state (prepareFrame).
        gl.uniform4fv(uniforms.u_seaState, this._seaState.uniform);
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, gust || this.emptyMaterialTexture);
        if (gust) {
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        }
        gl.uniform1i(uniforms.u_seaGust, unit);
        gl.uniform4fv(uniforms.u_seaGustRect, gust ? this._seaWeather.gustState.rect : OPEN_SEA_ZERO4);
        const squall = frame?.squall || null;
        gl.uniform4f(uniforms.u_squall, squall?.x ?? 0, squall?.y ?? 0, squall?.halfWidth ?? 1, squall?.strength ?? 0);
        gl.uniform1f(uniforms.u_squallFall, squall?.fall ?? 0);
        // W6.11 — the scene's grass gust course (the composite has no grass).
        if (uniforms.u_grassGust) gl.uniform1f(uniforms.u_grassGust, gust ? finite(frame?.grassGust, 0) : 0);
        // BI-1 — still water's paws (the same field) and the knot wind's share.
        if (uniforms.u_stillWater) gl.uniform2f(uniforms.u_stillWater, gust ? finite(frame?.stillPaws, 0) : 0, finite(frame?.stillShare, 1));
    }

    hasPendingGpuQueries() {
        return this.pendingGpuQueries.length > 0;
    }

    ensureFreshOutput(force = false) {
        if (!force && this._freshOutputThisTask) return true;
        const input = this._lastRenderInput;
        if (!input) return false;
        const previous = input.forceFreshOutput;
        input.forceFreshOutput = true;
        try {
            // A readback/late-mark rescue repaints the same logical frame; it
            // must not add a second pacing or timing sample.
            return this.render(input, true);
        } finally {
            input.forceFreshOutput = previous;
        }
    }

    async debugCaptureTargets(opts = {}) {
        const { width, height, gl } = this;
        const out = { width, height, composite: null, scene: null, emission: null, attribution: null,
            attributionFormat: null, rowOrder: 'top-left', channelOrder: 'rgba' };
        if (!this.ensureFreshOutput()) return out;
        const read = (framebuffer, attachment) => {
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, framebuffer);
            gl.readBuffer(attachment);
            const bottomUp = new Uint8Array(width * height * 4);
            gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bottomUp);
            const topDown = new Uint8Array(bottomUp.length);
            const stride = width * 4;
            for (let y = 0; y < height; y++) {
                topDown.set(bottomUp.subarray(y * stride, (y + 1) * stride), (height - 1 - y) * stride);
            }
            return topDown;
        };
        try {
            out.composite = read(null, gl.BACK);
            if (opts?.compositeOnly === true) return out;
            out.scene = read(this.sceneTarget.framebuffer, gl.COLOR_ATTACHMENT0);
            if (this.sceneTarget.attachments >= 2) out.emission = read(this.sceneTarget.framebuffer, gl.COLOR_ATTACHMENT1);
            gl.readBuffer(gl.COLOR_ATTACHMENT0);
            if (opts?.includeAttribution) {
                out.attribution = this._captureAttribution(read);
                out.attributionFormat = 'rgba8';
            }
            return out;
        } finally {
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }
    }

    _captureAttribution(read) {
        const gl = this.gl;
        if (!this._attributionProgram) {
            const fragment = captureFragmentSource();
            this._attributionProgram = createProgram(gl, quadVertexSource(true), fragment);
            this._attributionUniforms = uniformLocations(gl, this._attributionProgram,
                [...Object.keys(this.sceneUniforms), 'u_captureMark']);
        }
        const { records, marks, camera, feed = {} } = this._lastRenderInput;
        const scene = this._batchScratch;
        const overlays = this._stageMarkInputs(marks);
        const words = [captureRecordWords(records, this._normalizedRecordScratch, scene),
            captureRecordWords(marks || [], this._markNormalized, overlays, records.length, true)];
        const target = this._createTarget(this.width, this.height);
        const wordBuffer = gl.createBuffer();
        const dither = gl.isEnabled(gl.DITHER);
        try {
            this._uploadBatchTextures(scene, !this._occluderChannelSkipped);
            if (overlays.length) {
                gl.bindBuffer(gl.ARRAY_BUFFER, this.markBuffer);
                gl.bufferData(gl.ARRAY_BUFFER, this._markStaging.f32.subarray(0, this._markByteLength / 4), gl.DYNAMIC_DRAW);
                this.markBufferBytes = this._markByteLength;
            }
            this._bindMirror.invalidate();
            const uniforms = this._attributionUniforms;
            gl.useProgram(this._attributionProgram);
            this._setSceneUniforms(feed, camera, this._preparedQualityLevel, scene, uniforms);
            this._bindSceneSamplers(gl, uniforms);
            gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
            gl.viewport(0, 0, this.width, this.height);
            gl.disable(gl.BLEND);
            gl.disable(gl.DEPTH_TEST);
            gl.disable(gl.DITHER);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.bindVertexArray(this.vao);
            gl.enableVertexAttribArray(7);
            gl.vertexAttribDivisor(7, 1);
            const flags = new Map();
            this._albedoPagedBound = null;
            for (const [pass, batches] of [scene, overlays].entries()) {
                let offset = 0;
                gl.uniform1i(uniforms.u_captureMark, pass);
                gl.bindBuffer(gl.ARRAY_BUFFER, wordBuffer);
                gl.bufferData(gl.ARRAY_BUFFER, words[pass], gl.STREAM_DRAW);
                this._pointedInstance = -1;
                for (const batch of batches) {
                    gl.bindBuffer(gl.ARRAY_BUFFER, wordBuffer);
                    gl.vertexAttribIPointer(7, 1, gl.UNSIGNED_INT, 4, offset);
                    offset += batch.count * 4;
                    gl.bindBuffer(gl.ARRAY_BUFFER, pass ? this.markBuffer : this.vertexBuffer);
                    this._setBatchUniforms(uniforms, batch, flags);
                    this._drawBatch(batch);
                }
            }
            return read(target.framebuffer, gl.COLOR_ATTACHMENT0);
        } finally {
            gl.bindVertexArray(this.vao);
            gl.disableVertexAttribArray(7);
            gl.bindVertexArray(null);
            gl.bindBuffer(gl.ARRAY_BUFFER, null);
            gl.deleteBuffer(wordBuffer);
            this._releaseTarget(target);
            if (dither) gl.enable(gl.DITHER);
            this._frameReuse?.invalidate();
            this._trimTextureCache(this.frames);
            this._pointedInstance = -1;
            this._bindMirror.invalidate();
        }
    }

    _buildSceneBatches(records) {
        return buildStableGpuBatches(records, this._batchScratch, this._normalizedRecordScratch, this._pageRecord, false, null, this.batchMerge);
    }

    _stageMarkInputs(marks) {
        this._markByteLength = 0;
        const batches = this._markBatches ||= [];
        if (!marks?.length) {
            batches.length = 0;
            return batches;
        }
        buildStableGpuBatches(marks, batches, this._markNormalized ||= []);
        this._markStaging ||= createRecordStaging();
        this._markByteLength = stageGpuRecords(batches, this._markStaging, { fullTail: true });
        for (const batch of batches) {
            batch.albedoTexture = this._textureFor(batch.textureKey, batch.source, batch.records[0]?.textureRevision);
        }
        return batches;
    }

    // PF-1 — a live clock (feed.timeMs advanced since the previous staged
    // frame) puts a new value in u_time on both the scene and composite
    // programs, so the byte gate below can never match: recording, tracking
    // and replaying ~3,000 commands per frame would buy nothing. Such frames
    // pass `direct = true`: the scene uniforms are issued straight to the GL
    // (they are pure program/unit state, and nothing between staging and the
    // scene pass touches it), while the per-batch, bloom, mark, particle and
    // composite staging moves to the pass that draws it, preserving today's
    // exact command order. Fixed-timeline frames (a frozen motion clock,
    // reduced motion, a rescue repaint) keep the record/compare/replay path
    // that FP-2's idle hold and the frame-skip tests rely on. With two scene
    // programs, both paths stage the shared frame values once by uniform
    // name. Direct batches still bypass recording and issue at draw time.
    _stageGlUniforms(feed, camera, qualityLevel, batches, marks, direct = false) {
        const gl = this.gl;
        const scene = this._sceneCommands ||= new GlFrameCommands(gl);
        const particle = this._particleCommands ||= new GlFrameCommands(gl);
        const composite = this._compositeCommands ||= new GlFrameCommands(gl);
        const bloomA = this._bloomCommandsA ||= new GlFrameCommands(gl);
        const bloomB = this._bloomCommandsB ||= new GlFrameCommands(gl);
        const mark = this._markCommands ||= new GlFrameCommands(gl);
        const batchCommands = this._batchCommands ||= [];
        scene.begin();
        particle.begin();
        composite.begin();
        bloomA.begin();
        bloomB.begin();
        mark.begin();
        try {
            const stagingGl = direct ? this._bindMirror.gl : scene.gl;
            const shared = this._sharedUniforms;
            shared?.begin();
            this._uniformGl = shared?.gl || stagingGl;
            const uniforms = shared ? this._sceneNames : this.sceneUniforms;
            stagingGl.useProgram(this.sceneProgram);
            this._setSceneUniforms(feed, camera, qualityLevel, batches, uniforms);
            this._bindSceneSamplers(this._uniformGl, uniforms);
            this._batchProgram = this.sceneProgram;
            if (shared) {
                shared.uploadScene(stagingGl, this.sceneUniforms, true);
                stagingGl.useProgram(this.terrainProgram);
                shared.uploadScene(stagingGl, this.terrainUniforms, false);
                this._batchProgram = this.terrainProgram;
            }
            this._frameBloomStrength = this.lightCount > 0 || this._daytimeWorkBloom ? this._worldFrame.bloomStrength : 0;
            const bloomEnabled = this._frameBloomStrength > 0;
            const roles = this._p3 && this._ensureP3Programs() ? this._roleBlend : null;
            this._rolesWritten = roles !== null;
            this._ensureTargets(bloomEnabled || roles !== null, bloomEnabled);
            this._albedoPagedBound = false;
            if (direct) {
                // A direct frame records nothing: the batch streams from the
                // previous recorded frame are cleared too, so nothing stale
                // can reach a later replay.
                for (let index = 0; index < batches.length; index++) batchCommands[index]?.begin();
                return;
            }
            // The first batch records every flag, so replay starts from known values.
            const flags = new Map();
            for (let index = 0; index < batches.length; index++) {
                const commands = batchCommands[index] ||= new GlFrameCommands(gl);
                commands.begin();
                this._uniformGl = commands.gl;
                this._stageSceneBatch(batches[index], flags);
            }
            if (bloomEnabled) {
                this._uniformGl = bloomA.gl;
                this._setBloomUniforms(false);
                this._uniformGl = bloomB.gl;
                this._setBloomUniforms(true);
            }
            if (marks?.length && this.markProgram) {
                this._uniformGl = mark.gl;
                this._setMarkUniforms();
            }
            this._uniformGl = particle.gl;
            if (this._particleCount && this._particleMotifTexture) this._setParticleUniforms(camera);
            this._uniformGl = composite.gl;
            this._setCompositeUniforms(qualityLevel, camera, feed);
        } finally {
            this._uniformGl = null;
        }
    }

    render(input = {}, repeatOutput = false) {
        const { records = [], camera = null, feed = {}, particles = null, marks = null, forceFreshOutput = false } = input;
        this._freshOutputThisTask = false;
        // FP-2 — true only after a frame the byte gate reused: its staged
        // inputs equal the presented frame's (IsometricRenderer._canSkipIdleFrame).
        this.lastFrameReused = false;
        this._directFrame = false;
        if (!this.isActive() || !camera || !records.length) return false;
        const gl = this.gl;
        const timerWasPending = this.hasPendingGpuQueries();
        const started = performance.now();
        const frameGapMs = repeatOutput || this._lastRenderAtMs == null ? 0 : started - this._lastRenderAtMs;
        if (!repeatOutput) this._lastRenderAtMs = started;
        // 0.1 — the pacing sample is the display interval the loop noted for
        // this frame; a render outside that cadence (a resize redraw, a
        // gpu-burst) carries none. Without a noting loop the render gap stands in.
        const presentIntervalMs = repeatOutput ? null
            : this._presentIntervalsNoted ? this._pendingPresentIntervalMs : frameGapMs;
        if (!repeatOutput) this._pendingPresentIntervalMs = null;
        this._frameUploadMs = 0;
        const occluderChannelEnabled = this._preparedFeed === feed
            ? resolveOccluderChannel(feed)
            : this.prepareFrame(feed);
        const qualityLevel = this._preparedQualityLevel;
        this._preparedFeed = null;
        let gpuTimer = null;
        this._setOccluderChannel(occluderChannelEnabled);
        // 4.6 — this frame's fat-pixel gate (Camera.latchGpuFrame ran first);
        // `fatPixelsOverride` (true / false; null = derived) forces it for the
        // byte-identity A/B.
        this.fatPixelsFrame = resolveFatPixels(camera, this.fatPixelsOverride, this.fxView);
        try {
            // Timer results are asynchronous. Polling only availability keeps
            // this path non-blocking; until the first clean result arrives the
            // existing CPU submission measurement remains the ladder fallback.
            this._pollGpuQueries();
            // B.1b — pageable records go onto the albedo page; a frame whose
            // sources overflow it repacks once and is batched again.
            const page = this._albedoPage;
            page?.beginFrame(this.frames);
            let batches = this._buildSceneBatches(records);
            if (page?.repackIfOverflowed()) {
                batches = this._buildSceneBatches(records);
                page.endRepackPass();
                this._updateTextureBytes();
            }
            if (!batches.length) return false;
            // One pass replaces (never nests inside) the whole-frame query on
            // one frame in twelve. Only whole-frame results feed the ladder.
            this._sampledPass = !repeatOutput && this.passSamplingEnabled && this.frames % 12 === 0
                ? GPU_PASS_NAMES[this._passCursor++ % GPU_PASS_NAMES.length] : null;
            this._beginPass('upload');
            const byteLength = this._stageFrameVertices(batches, false);
            this._uploadBatchTextures(batches, occluderChannelEnabled);
            // 0.6 — the live world particles, packed with the Canvas geometry;
            // the event-shape motifs ride one cached R8 field (V9 typed path).
            this._particleCount = particles?.packGpuInstances
                ? particles.packGpuInstances(this._particleViews)
                : 0;
            this.particleInstances = this._particleCount;
            if (this._particleCount > 0) {
                const motifs = particleMotifMask();
                this._particleMotifTexture = this.uploadTypedTexture('particle:motifs', {
                    width: motifs.width,
                    height: motifs.height,
                    format: 'r8',
                    data: motifs.data,
                    revision: motifs.revision,
                });
            }
            this._prepareRain(feed, camera, qualityLevel);
            this._endPass('upload', 0, this._vertexScratchUsed * 4);
            let atlasRecords = 0;
            let individualRecords = 0;
            for (let index = 0; index < records.length; index++) {
                if (records[index]?.sourceKind === 'atlas') atlasRecords += 1;
                else individualRecords += 1;
            }
            this._sourceCensus = {
                atlasRecords,
                individualRecords,
                batchCount: batches.length,
                uploadBytes: this.uploadBytes,
            };
            gl.bindVertexArray(this.vao);
            gl.enable(gl.BLEND);
            // 0.6 — painter's depth: records keep painter order (ALWAYS) and
            // opaque sprite batches write their key; particles test LEQUAL.
            gl.enable(gl.DEPTH_TEST);
            gl.depthFunc(gl.ALWAYS);
            gl.disable(gl.CULL_FACE);
            // 0.1 — this frame's debug load: a K-slope arm, or a fixed load at
            // FULL only (sheddable) or at every level.
            this._frameLoadPasses = 0;
            this._frameLoadArm = null;
            const load = this._debugLoad;
            if (load?.schedule) {
                const arm = load.schedule[load.cursor++ % load.schedule.length];
                this._frameLoadPasses = arm.passes;
                this._frameLoadArm = arm.id;
            } else if (load && (load.levels === 'all' || qualityLevel === POST_FX_LEVELS.FULL)) {
                this._frameLoadPasses = load.passes;
            }
            // PF-1 — the frame's shader clock, exactly as `_setSceneUniforms`
            // will stage it into u_time. An advance since the previous staged
            // frame makes the byte gate unable to match, so the whole
            // record/track/replay machinery is skipped for this frame.
            const shaderTimeMs = shaderClockMs(feed);
            this._directFrame = this._stagedShaderTimeMs !== undefined
                && !Object.is(shaderTimeMs, this._stagedShaderTimeMs);
            this._stagedShaderTimeMs = shaderTimeMs;
            // PF-5 — everything above this point (page uploads, batch texture
            // uploads) binds on its own; from here the staged binds go
            // through the mirror.
            this._bindMirror?.invalidate();
            this._stageGlUniforms(feed, camera, qualityLevel, batches, marks, this._directFrame);
            const markBatches = this._directFrame ? null : this._stageMarkInputs(marks);
            let reuse = null;
            if (this._directFrame) {
                // The presented output no longer matches the committed reuse
                // baseline; one recorded frame later re-primes it.
                this._frameReuse?.invalidate();
            } else {
                reuse = (this._frameReuse ||= new GpuFrameReuse()).begin();
                reuse.bytes(this._recordStaging.f32, byteLength);
                reuse.bytes(this._particleViews.u8, this._particleCount * GPU_PARTICLE_INSTANCE_BYTES);
                // RN-1 — the rain field's uniforms and instance count.
                reuse.bytes(this._rain.uniforms, this.rainInstances > 0 ? this._rain.uniforms.byteLength : 0);
                reuse.scalar(this.rainInstances);
                if (this._markStaging) reuse.bytes(this._markStaging.f32, this._markByteLength);
                this._sceneCommands.track(reuse);
                this._particleCommands.track(reuse);
                this._compositeCommands.track(reuse);
                this._bloomCommandsA.track(reuse);
                this._bloomCommandsB.track(reuse);
                this._markCommands.track(reuse);
                for (let index = 0; index < batches.length; index++) this._batchCommands[index].track(reuse);
                stageGpuFrameBindings(reuse, this, batches, markBatches);
                const fresh = forceFreshOutput || timerWasPending || this.hasPendingGpuQueries()
                    || this._debugLoad || this.passSamplingEnabled;
                if (!fresh && reuse.unchanged()) {
                    this.skippedFrames = (this.skippedFrames || 0) + 1;
                    this.lastFrameReused = true;
                    return true;
                }
            }
            this._uploadFrameVertices(byteLength);
            const timeThisFrame = !repeatOutput
                && (this._frameLoadArm !== null || this.frames % this._gpuTimerEvery === 0);
            gpuTimer = this._sampledPass || !timeThisFrame ? null : this._beginGpuTimer();
            this._beginPass('scene');
            const bloomEnabled = this._renderScene(batches, camera, feed, qualityLevel);
            this._endPass('scene', batches.length, this.width * this.height * 4 * (bloomEnabled || this._rolesWritten ? 2 : 1));
            gl.disable(gl.BLEND);
            gl.disable(gl.DEPTH_TEST);
            this._beginPass('bloom');
            if (bloomEnabled) this._renderBloom();
            this._endPass('bloom', bloomEnabled ? 2 : 0,
                bloomEnabled ? this.bloomA.width * this.bloomA.height * 8 : 0);
            gl.enable(gl.BLEND);
            this._beginPass('present');
            this._present(qualityLevel, camera, feed);
            this._renderMarks(marks, false, markBatches);
            this.lateMarkRecords = 0;
            this.lateMarkRoleRecords = 0;
            this._endPass('present', 1, this.width * this.height * 4);
            this._endGpuTimer(gpuTimer, this._frameLoadArm !== null ? { arm: this._frameLoadArm } : null);
            gpuTimer = null;
            this._trimTextureCache();
            // PF-5 — the cleanup bind goes through the mirror so a later
            // `drawLateMarks` cannot skip a bind the raw context lost.
            this._bindMirror.gl.bindTexture(gl.TEXTURE_2D, null);
            gl.bindBuffer(gl.ARRAY_BUFFER, null);
            gl.bindVertexArray(null);
            let renderedRecords = 0;
            for (let index = 0; index < batches.length; index++) {
                renderedRecords += batches[index].records.length;
            }
            this.records = renderedRecords;
            this.batches = batches.length;
            this.frames++;
            // A direct frame never began a reuse comparison; the baseline was
            // invalidated above instead (PF-1).
            if (reuse) reuse.commit();
            this._lastRenderInput = input;
            this._freshOutputThisTask = true;
            queueMicrotask(this._expireFreshOutput ||= () => { this._freshOutputThisTask = false; });
            if (repeatOutput) return true;
            this._recordFrameTiming(started, frameGapMs, presentIntervalMs, Boolean(this.timerExtension));
            return true;
        } catch (error) {
            gpuTimer ||= this._activePassQuery;
            this._activePassQuery = null;
            if (gpuTimer) {
                try {
                    gl.endQuery(this.timerExtension?.TIME_ELAPSED_EXT);
                } catch {
                    // Context loss or a driver error may already have ended it.
                }
                gl.deleteQuery?.(gpuTimer);
            }
            if (!this._renderErrorLogged) {
                this._renderErrorLogged = true;
                console.warn('[GpuWorldRenderer] render failed; Canvas fallback remains active:', error);
            }
            this.contextHealthy = false;
            return false;
        }
    }

    getDiagnostics() {
        return {
            ...worldDiagnostics(this),
            // 10.2 / 10.3 — the display path (Shift-D's display row). WebGL
            // never presents HDR; P3 swaps the drawing buffer's colour space.
            hdrEnabled: false,
            hdrMode: this.hdrMode,
            hdrReason: this._displayWant.reason,
            dynamicRangeHigh: this.dynamicRangeHigh,
            colorGamutP3: this.colorGamutP3,
            p3Enabled: this._p3,
            canvasFormat: 'rgba8unorm',
            canvasColorSpace: this.gl?.drawingBufferColorSpace || 'srgb',
            canvasToneMapping: 'standard',
            gpuTimerSupported: Boolean(this.timerExtension),
            gpuTimerExtension: this.timerExtension ? 'EXT_disjoint_timer_query_webgl2' : null,
            gpuTimerPendingQueries: this.pendingGpuQueries.length,
            gpuTimerErrors: this.gpuTimerErrors,
            materialAttachments: this.sceneTarget?.textures.length || 0,
            resources: this.getResourceAccounting(),
        };
    }

    getResourceAccounting() {
        if (this.suspended || !this.contextHealthy) {
            return { textures: {}, attachments: {}, buffers: {} };
        }
        const { pinnedSourceBytes, evictableSourceBytes, atlasPages } = accountSourceTextures(this);
        const targetBytes = target => target ? target.width * target.height * 4 : 0;
        const depthBytes = target => target?.depthBuffer
            ? target.width * target.height * SCENE_DEPTH_BYTES_PER_PIXEL
            : 0;
        const emissionBytes = this.sceneTarget?.textures[1] ? targetBytes(this.sceneTarget) : 0;
        const attachmentBytes = targetBytes(this.sceneTarget) + emissionBytes + depthBytes(this.sceneTarget)
            + targetBytes(this.bloomA) + targetBytes(this.bloomB);
        const bufferBytes = (this.vertexBufferBytes || 0) + (this.particleBuffer ? this._particleBytes.byteLength : 0);
        const pageBytes = this._albedoPage?.bytes || 0;
        const pinnedBytes = pinnedSourceBytes + pageBytes + attachmentBytes + bufferBytes;
        return {
            textures: {
                pinnedSources: pinnedSourceBytes,
                evictableSources: evictableSourceBytes,
                albedoPage: pageBytes,
            },
            pinnedBytes,
            evictableBytes: evictableSourceBytes,
            totalBytes: pinnedBytes + evictableSourceBytes,
            ...worldMemoryBudgets(this),
            atlasPages,
            liveBodyAtlas: atlasPages.find(page => page.name === 'agent-frame-atlas') || null,
            cachedSourceOverageBytes: Math.max(0, pinnedSourceBytes + evictableSourceBytes - MAX_CACHED_TEXTURE_BYTES),
            attachments: {
                sceneColor: targetBytes(this.sceneTarget),
                sceneEmission: emissionBytes,
                sceneDepth: depthBytes(this.sceneTarget),
                bloomA: targetBytes(this.bloomA),
                bloomB: targetBytes(this.bloomB),
            },
            buffers: {
                vertices: this.vertexBufferBytes || 0,
                particles: this.particleBuffer ? this._particleBytes.byteLength : 0,
            },
        };
    }

    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        this.canvas?.removeEventListener?.('webglcontextlost', this._onContextLost, false);
        this.canvas?.removeEventListener?.('webglcontextrestored', this._onContextRestored, false);
        globalThis.document?.removeEventListener?.('visibilitychange', this._onVisibilityChange);
        this.setDebugLoad(null);
        this._releaseGpuResources();
        this.contextHealthy = false;
        this.textureBytes = 0;
    }
}

// The shader clock's exact staged value: `u_time` reads this verbatim (kept
// inside float32's precise range by wrapping at one million milliseconds).
function shaderClockMs(feed) {
    return ((finite(feed.timeMs, Date.now()) % 1000000) + 1000000) % 1000000;
}

// PF-5 — a mirror of the GL's active texture unit and per-unit bindings so
// no-op `activeTexture`/`bindTexture` pairs (the per-batch sidecar rebinds of
// `emptyMaterialTexture`) never reach the driver. The mirror is the truth
// only between `invalidate()` calls: every writer outside it (albedo page
// uploads, typed-texture restores, the marks pass) either restores the
// binding it read from the raw GL or runs before the frame re-seeds it.
class GlBindMirror {
    constructor(gl, { pageUpload = false } = {}) {
        this._gl = gl;
        this._unit = null;
        this._bound = new Map();
        const functions = new Map();
        const mirror = this;
        this.gl = new Proxy(gl, {
            get(target, name) {
                if (pageUpload) {
                    if (name === 'getParameter') return key => key === gl.READ_FRAMEBUFFER_BINDING ? null : gl.getParameter(key);
                } else {
                    if (name === 'activeTexture') return unit => mirror.active(unit);
                    if (name === 'bindTexture') return (bindTarget, texture) => mirror.bind(bindTarget, texture);
                }
                let fn = functions.get(name);
                if (!fn) {
                    const value = target[name];
                    fn = typeof value === 'function' ? value.bind(target) : value;
                    functions.set(name, fn);
                }
                return fn;
            },
        });
    }

    active(unit) {
        if (this._unit === unit) return;
        this._unit = unit;
        this._gl.activeTexture(unit);
    }

    bind(bindTarget, texture) {
        let perUnit = this._bound.get(this._unit);
        if (!perUnit) this._bound.set(this._unit, perUnit = new Map());
        if (perUnit.get(bindTarget) === texture) return;
        perUnit.set(bindTarget, texture);
        this._gl.bindTexture(bindTarget, texture);
    }

    // Replay a recorded `activeTexture`/`bindTexture` command through the mirror.
    issue(name, args) {
        if (name === 'activeTexture') this.active(args[0]);
        else this.bind(args[0], args[1]);
    }

    invalidate() {
        this._unit = null;
        this._bound.clear();
    }
}

function setBatchFlag(gl, flags, location, value) {
    if (flags.get(location) === value) return;
    gl.uniform1i(location, value);
    flags.set(location, value);
}

// Stage the actual uniform setter stream and its sampler bindings once, then
// replay it only when repainting. Float/int conversion matches the GPU API.
// Command arguments and vector storage grow only when the stream shape grows.
class GlFrameCommands {
    constructor(gl) {
        this._gl = gl;
        this._commands = [];
        this._count = 0;
        const functions = new Map();
        const stage = this;
        this.gl = new Proxy(gl, {
            get(target, name) {
                const value = target[name];
                if (typeof value !== 'function') return value;
                let fn = functions.get(name);
                if (!fn) {
                    // The name is fixed per cached closure, so its command
                    // flags are computed once here, not per recorded call.
                    const spec = {
                        name,
                        uniform: String(name).startsWith('uniform'),
                        bind: name === 'activeTexture' || name === 'bindTexture',
                    };
                    spec.integer = /[iu]v?$/.test(name);
                    fn = spec.uniform || spec.bind || name === 'useProgram' || name === 'texParameteri'
                        ? function () { stage._record(spec, arguments); }
                        : value.bind(target);
                    functions.set(name, fn);
                }
                return fn;
            },
        });
    }

    begin() {
        this._count = 0;
    }

    _record(spec, args) {
        const index = this._count++;
        const command = this._commands[index] ||= {
            args: [], vectors: [], f32: new Float32Array(4), i32: new Int32Array(4),
        };
        command.name = spec.name;
        command.spec = spec;
        command.args.length = args.length;
        command.args[0] = args[0];
        const numeric = spec.integer ? command.i32 : command.f32;
        for (let arg = 1; arg < args.length; arg++) {
            const value = args[arg];
            if (spec.uniform && (Array.isArray(value) || ArrayBuffer.isView(value))) {
                const Type = spec.integer ? Int32Array : Float32Array;
                let vector = command.vectors[arg];
                if (!(vector instanceof Type) || vector.length !== value.length) {
                    vector = command.vectors[arg] = new Type(value.length);
                }
                vector.set(value);
                command.args[arg] = vector;
                numeric[arg - 1] = 0;
            } else if (spec.uniform) {
                numeric[arg - 1] = value;
                command.args[arg] = numeric[arg - 1];
            } else {
                command.args[arg] = value;
            }
        }
    }

    track(reuse) {
        reuse.scalar(this._count);
        for (let index = 0; index < this._count; index++) {
            const command = this._commands[index];
            const spec = command.spec;
            reuse.scalar(command.name);
            reuse.scalar(command.args.length);
            reuse.scalar(command.args[0]);
            if (spec.uniform) {
                reuse.bytes(spec.integer ? command.i32 : command.f32, (command.args.length - 1) * 4);
                for (let arg = 1; arg < command.args.length; arg++) {
                    const value = command.args[arg];
                    if (ArrayBuffer.isView(value)) reuse.bytes(value);
                }
            } else {
                for (let arg = 1; arg < command.args.length; arg++) reuse.scalar(command.args[arg]);
            }
        }
    }

    uploadScene(gl, locations, bindTextures) {
        for (let index = 0; index < this._count; index++) {
            const { name, args, spec } = this._commands[index];
            if (!spec.uniform) {
                if (bindTextures) gl[name].apply(gl, args);
                continue;
            }
            const key = args[0];
            const location = locations[key];
            if (location == null) continue;
            args[0] = location;
            gl[name].apply(gl, args);
            args[0] = key;
        }
    }

    // `mirror` (PF-5) drops no-op texture binds from the replayed stream; the
    // recorded commands themselves are unchanged, so the reuse compare is not.
    replay(mirror = null) {
        for (let index = 0; index < this._count; index++) {
            const command = this._commands[index];
            if (mirror && command.spec.bind) mirror.issue(command.name, command.args);
            else this._gl[command.name].apply(this._gl, command.args);
        }
    }
}

export function createGpuWorldRenderer({ canvas, enabled = true } = {}) {
    if (!canvas?.getContext) return null;
    const renderer = new GpuWorldRenderer(canvas, { enabled });
    return renderer.supported ? renderer : null;
}
