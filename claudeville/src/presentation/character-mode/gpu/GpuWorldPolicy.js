import { finite } from '../../../domain/utils/ColorMath.js';
import { isMobileProfile } from '../../shared/ProfileMode.js';
export { EFFECT_BUDGET, effectBudgetMode, shedEffectsForLevel } from './GpuEffectBudget.js';
export {
    LAND_FULL_STRENGTH, diurnalConstants, GRADE_UNIFORM_NAMES, GRADE_CONSTANTS, gradeLiteral, gradeGlsl, GRADE_GLSL,
    uploadGradeUniforms,
} from './glsl/grade.js';
export {
    CLOUD_TILE_SIZE, CLOUD_TILE_WORLD_SCALE, CLOUD_SECOND_OCTAVE, CLOUD_FIELD_PERIOD, LONE_CLOUD_THRESHOLDS,
    CLOUD_PLANE, CLOUD_PLANE_CORE, CLOUD_INT_CONSTANTS, SEA_SUN_LIFT_STOPS, SEA_SUN_LIFT_FLOOR, SEA_SKY_WEIGHT,
    SEA_STATE, cloudPlaneScale, SEA_LIFT_SLEW, seaSunLiftStops, cloudCoveredShare, cloudFieldAt, cloudNoiseIntAt,
    sortedCloudField, CUMULUS_STAMPS, cumulusCount, buildCloudShadowTile, clearDayHazeWeight, clearNightHazeWeight,
    aerialPerspectiveStrength, aerialHazeStart,
} from './GpuCloudField.js';
export {
    GPU_MATERIAL_CLASSES, materialClassId, GPU_RECORD_FLAGS, GPU_DEPTH_SORT_Y_MIN, GPU_DEPTH_KEY_STEPS_PER_PX,
    GPU_DEPTH_KEY_MAX, gpuDepthKey, GPU_PARTICLE_INSTANCE_BYTES, GPU_PARTICLE_SHAPES, SMOKE_PUFF_LIT_GAIN,
    SMOKE_PUFF_SHADE_GAIN, GPU_PARTICLE_FLAGS, GPU_PARTICLE_MOTIF_SIZE, assignGpuRecordV9Fields, normalizeGpuRecord,
    validGpuRecord, gpuRecordPageable, buildStableGpuBatches, createBatchSplitStats, batchSplitSnapshot,
} from './GpuRecordContract.js';
export {
    GPU_ATTENTION_LIGHT_PRIORITY, GPU_LIGHT_COLOR_ENCODING, setGpuLightColor, gpuLightColorForShader,
    isAttentionLight, LIGHT_ROLE_CODES, setAttentionLightFocus, getAttentionLightFocus, clampGpuLights,
    MAX_LIGHT_RECORDS, LIGHT_RECORD_ROWS, LIGHT_TILE_PX, LIGHT_TILE_SLOTS, LIGHT_TILE_STRIDE, LIGHT_RECORD_FLAGS,
    LIGHT_BREATH_SHIFT, LIGHT_BREATH_MASK, LIGHT_BREATH_SCALE, WATER_COLUMN_REACH, lightLaysColumn,
    createLightBinScratch, ATTENTION_LIGHT_CAP, ATTENTION_TILE_SLOTS, attentionLightCap, FIXTURE_LIGHT_RESERVE,
    binGpuLights, localLightPhaseForLighting,
} from './GpuLightBinning.js';

const GPU_WORLD_RENDERER_MODES = Object.freeze({
    WEBGL: 'webgl',
    CANVAS: 'canvas',
    // Wave 10 Stage A — opt-in only (`?renderer=webgpu`), never a default.
    WEBGPU: 'webgpu',
});

// Whether a WebGPU world on this canvas starts with Frontier, asked before it exists too (`_queueWebGpuSwitch`).
export function defaultFrontier(canvas, option) {
    const query = new URLSearchParams(globalThis.location?.search);
    if (query.get('frontier') === '0' || query.has('debugCaptureTargets')) return false;
    if (isMobileProfile()) return false;
    return option ?? (query.get('frontier') === '1' || (Boolean(canvas?.ownerDocument) && !query.has('sim')));
}

export const FRONTIER_SHED_ORDER = Object.freeze(['shafts', 'gi', 'mirrorCadence', 'windRippleDensity']);
export const GPU_DUTY_SHED_ORDER = Object.freeze(['pace30', 'zoomScale', 'terrainCadence', 'effects']);

/**
 * Shed one active control per window whose GPU timer p25 (the quality ladder's
 * reading) is over the ceiling: most of the window ran long, so a few spikes
 * never shed. Feed the returned flags into the next measurement; start from
 * requested flags when the tier or gate changes.
 */
export function resolveFrontierPolicy({
    backend, qualityTier = 'FULL', frontierFlags = {}, frameTimeMs = 0,
    ultrawide = false, reducedMotion = false, giEvidencePromoted = false,
} = {}) {
    const full = qualityTier === 'FULL' || qualityTier === 0;
    const reduced = qualityTier === 'REDUCED' || qualityTier === 1;
    const gpu = backend === GPU_WORLD_RENDERER_MODES.WEBGPU;
    const flags = {
        ...frontierFlags,
        giPilot: frontierFlags.giPilot === true,
        shafts: gpu && full && frontierFlags.shafts !== false,
        gi: gpu && full && frontierFlags.gi !== false && (giEvidencePromoted === true || frontierFlags.giPilot === true),
        mirrorCadence: gpu && (full || reduced) && !reducedMotion && frontierFlags.mirrorCadence !== false,
        windRippleDensity: gpu && (full || reduced) && !reducedMotion && frontierFlags.windRippleDensity !== false,
    };
    const frameCeilingMs = ultrawide ? 12.90 : 8.50;
    const shed = frameTimeMs > frameCeilingMs ? FRONTIER_SHED_ORDER.find(key => flags[key]) : null;
    if (shed) flags[shed] = false;
    return { frontierFlags: flags, shed: shed ?? null, frameCeilingMs, depthCorrectness: true, waterlineContact: true };
}


// Daytime bloom: only buildings with an open work gate (working Forge fire,
// awake Portal, working Command braziers) activate the daytime bloom path;
// static props (such as prop.plazaBrazier) never trigger daytime bloom on their
// own, and passive emitters stay at the 0.14 daylight core.
export const DAYTIME_WORK_BLOOM_CORE = 0.36;
export const DAYTIME_WORK_BLOOM_STRENGTH = 0.22;
export const DAYLIGHT_PASSIVE_CORE_SCALE = 0.14 / DAYTIME_WORK_BLOOM_CORE;

export function isDaytimeHighEnergyBuilding(buildingType, active, emissiveGate) {
    if (!active || !(emissiveGate > 0.01)) return false;
    return buildingType === 'forge' || buildingType === 'portal' || buildingType === 'command';
}

export function hasActiveBloomEmitters(batches) {
    if (!Array.isArray(batches)) return false;
    for (let b = 0; b < batches.length; b++) {
        const batch = batches[b];
        if (!batch?.emissiveTexture && !batch?.emissiveSource) continue;
        const records = batch.records;
        for (let r = 0; r < records.length; r++) {
            const rec = records[r];
            if (rec?.daytimeEmitter && rec.emissiveGate > 0.01) return true;
        }
    }
    return false;
}

export function createGpuTimingMetricsScratch() {
    return {
        cpu: {
            source: 'cpu-fallback',
            metrics: { uploadMs: 0, frameGapMs: 0, shaderCpuMs: 0 },
        },
        gpu: {
            source: 'gpu-timer',
            metrics: { uploadMs: 0, frameGapMs: 0, gpuMs: 0 },
        },
    };
}

export function selectGpuTimingMetrics({
    uploadMs = 0,
    shaderCpuMs = 0,
    gpuMs = null,
    gpuTimerSupported = false,
    frameGapMs = 0,
} = {}, scratch = null) {
    const useGpu = Boolean(
        gpuTimerSupported
        && gpuMs !== null
        && gpuMs !== undefined
        && Number.isFinite(Number(gpuMs)),
    );
    const result = scratch?.cpu && scratch?.gpu
        ? (useGpu ? scratch.gpu : scratch.cpu)
        : scratch || null;
    if (!result) {
        return {
            source: useGpu ? 'gpu-timer' : 'cpu-fallback',
            metrics: {
                uploadMs: Math.max(0, finite(uploadMs)),
                frameGapMs: Math.max(0, finite(frameGapMs)),
                ...(useGpu
                    ? { gpuMs: Math.max(0, finite(gpuMs)) }
                    : { shaderCpuMs: Math.max(0, finite(shaderCpuMs)) }),
            },
        };
    }
    const metrics = result.metrics ||= {};
    metrics.uploadMs = Math.max(0, finite(uploadMs));
    metrics.frameGapMs = Math.max(0, finite(frameGapMs));
    if (useGpu) {
        metrics.gpuMs = Math.max(0, finite(gpuMs));
        delete metrics.shaderCpuMs;
    } else {
        metrics.shaderCpuMs = Math.max(0, finite(shaderCpuMs));
        delete metrics.gpuMs;
    }
    result.source = useGpu ? 'gpu-timer' : 'cpu-fallback';
    return result;
}

// A software rasterizer (SwiftShader, llvmpipe, lavapipe, WARP) runs the
// resident diorama's shaders on the CPU: its cost grows with the whole shader
// (every branch), so the scene and composite programs JIT for seconds on the
// first frame and then draw at a few frames per second, with the main thread
// blocked on each frame's readback. The Canvas world is the faster picture
// there. Matched on the unmasked renderer string (the browser's own
// `failIfMajorPerformanceCaveat` judgement is the other signal).
export { isSoftwareRasterizer } from './WebglProbe.js';

// The renderer `?renderer=` forces: exactly `webgl`, `webgpu` or `canvas` (any
// case), else null. Only a forced mode may skip the software-raster probe; an
// empty or unknown value takes the default like no parameter at all.
export function forcedGpuWorldRendererMode(search = '') {
    const params = search instanceof URLSearchParams
        ? search
        : new URLSearchParams(String(search || '').replace(/^\?/, ''));
    const requested = String(params.get('renderer') || '').trim().toLowerCase();
    return Object.values(GPU_WORLD_RENDERER_MODES).includes(requested) ? requested : null;
}

// Stage B (webgpu contract §8.1, §9.3): WebGPU is the default only in a
// Chromium-family browser (Dawn: the engine the parity gate measured).
// `navigator.userAgentData.brands` names Chromium in Chrome, Edge, Brave and
// Opera; where it is absent or empty (an insecure context, a UA override) the
// UA string decides. Safari (its own WebGPU compiler, not yet gated in
// Safari) and Firefox never match: they default to WebGL2.
const CHROMIUM_BRAND_PATTERN = /^(chromium|google chrome)$/i;
const CHROMIUM_UA_PATTERN = /\b(?:headless)?(?:chrome|chromium)\/\d/i;

export function isChromiumBrowser(nav = globalThis.navigator) {
    const brands = nav?.userAgentData?.brands;
    if (Array.isArray(brands) && brands.length) {
        return brands.some(entry => CHROMIUM_BRAND_PATTERN.test(String(entry?.brand || '').trim()));
    }
    return CHROMIUM_UA_PATTERN.test(String(nav?.userAgent || ''));
}

// Whether backend selection should request a WebGPU adapter, device and
// pipelines before `show()`: `?renderer=webgpu` anywhere, or no forced mode
// in a Chromium browser (`chromium`) whose WebGL2 rasterizer is hardware (a
// software one takes the Canvas world before any adapter is requested).
// Never under `?postfx=0` or without `navigator.gpu` (`gpu`). FP-9: nor by
// default when a recent boot of this browser build found no adapter
// (`knownNoAdapter`, `webGpuOutcomeSkipsProbe`); `?renderer=webgpu` still
// requests one.
export function shouldProbeWebGpu(search = '', { chromium = false, gpu = false, softwareRaster = false, knownNoAdapter = false } = {}) {
    const params = search instanceof URLSearchParams
        ? search
        : new URLSearchParams(String(search || '').replace(/^\?/, ''));
    if (!gpu || params.get('postfx') === '0') return false;
    const forced = forcedGpuWorldRendererMode(params);
    if (forced) return forced === GPU_WORLD_RENDERER_MODES.WEBGPU;
    return chromium && !softwareRaster && !knownNoAdapter;
}

// FP-9 — a browser with no WebGPU adapter (Linux Chrome without its WebGPU
// flags) still imported the WebGPU module graph and asked for an adapter on
// every boot. The boot that finds none stores `{ v: 2, webgpu: 'no-adapter',
// ua, at }`; a default boot of the same user agent within the recheck window
// skips the resolution. A browser update (a new user agent) or six hours later
// probes again. A browser that presented WebGPU before (`everReady`), or whose
// GPU process just crashed (`crashReloadAt`), can miss its adapter for a
// moment: there the outcome neither counts nor is stored. Records before v2
// could hold such a moment, so they are ignored.
export const WEBGPU_NO_ADAPTER_RECHECK_MS = 6 * 60 * 60 * 1000;
const GPU_CRASH_RECENT_MS = 10 * 60 * 1000;

export function isRecentGpuCrash(crashReloadAt, now = Date.now()) {
    const age = now - Number(crashReloadAt);
    return Number(crashReloadAt) > 0 && age >= 0 && age < GPU_CRASH_RECENT_MS;
}

// `ua` and `userAgent` name the same thing; both normalize as the store does.
export function webGpuOutcomeSkipsProbe(record, {
    now = Date.now(), ua, userAgent = '', everReady = false, crashReloadAt = 0,
} = {}) {
    if (record?.v !== 2 || record.webgpu !== 'no-adapter' || record.ua !== String((ua ?? userAgent) || '')) return false;
    if (everReady || isRecentGpuCrash(crashReloadAt, now)) return false;
    const age = now - Number(record.at);
    return age >= 0 && age < WEBGPU_NO_ADAPTER_RECHECK_MS;
}

// A WebGPU start failure (`prepareGpuWorldWebGPU`'s reason). 'transient': the
// GPU process or device went away mid-start, so a fresh adapter may succeed at
// once; a missing adapter counts only where one is expected
// (`adapterExpected`). 'permanent': this browser or build cannot run the World
// on WebGPU, so no later try helps. Anything else is 'unknown'.
const WEBGPU_TRANSIENT_PATTERN = /instance dropped|poperrorscope|device (?:is |was )?lost|device-request-failed/i;
const WEBGPU_PERMANENT_PATTERN = /fallback-adapter|no-navigator-gpu|wgsl|validation|\brecord\b|recordinstance/i;

export function classifyWebGpuFailure(reason, { adapterExpected = false } = {}) {
    const text = String(reason || '');
    if (WEBGPU_TRANSIENT_PATTERN.test(text) || (adapterExpected && text === 'no-adapter')) return 'transient';
    return WEBGPU_PERMANENT_PATTERN.test(text) ? 'permanent' : 'unknown';
}

// Precedence, first match wins:
// 1. `?renderer=canvas` → Canvas.
// 2. `?renderer=webgpu` → WebGPU when a hardware adapter, its device and the
//    world's pipelines were had (`webgpu`); Canvas on a fallback (software)
//    adapter (`webgpuSoftware`); else WebGL2, else Canvas.
// 3. `?renderer=webgl` → WebGL2 wherever it exists (a software rasterizer
//    included), else Canvas.
// 4. No forced mode: a software WebGL2 rasterizer or a fallback WebGPU
//    adapter → Canvas; a Chromium browser (`chromium`) with a WebGPU world
//    (`webgpu`) → WebGPU (Stage B); else hardware WebGL2 → WebGL2; else
//    Canvas. Safari and Firefox (`chromium` false) default to WebGL2.
export function resolveGpuWorldRendererMode(search = '', {
    webgl2 = true, softwareRaster = false, webgpu = false, webgpuSoftware = false, chromium = false,
} = {}) {
    const forced = forcedGpuWorldRendererMode(search);
    if (forced === GPU_WORLD_RENDERER_MODES.CANVAS) return GPU_WORLD_RENDERER_MODES.CANVAS;
    if (forced === GPU_WORLD_RENDERER_MODES.WEBGPU) {
        if (webgpu) return GPU_WORLD_RENDERER_MODES.WEBGPU;
        if (webgpuSoftware) return GPU_WORLD_RENDERER_MODES.CANVAS;
        return webgl2 ? GPU_WORLD_RENDERER_MODES.WEBGL : GPU_WORLD_RENDERER_MODES.CANVAS;
    }
    if (forced === GPU_WORLD_RENDERER_MODES.WEBGL) {
        return webgl2 ? GPU_WORLD_RENDERER_MODES.WEBGL : GPU_WORLD_RENDERER_MODES.CANVAS;
    }
    if (softwareRaster || webgpuSoftware) return GPU_WORLD_RENDERER_MODES.CANVAS;
    if (chromium && webgpu) return GPU_WORLD_RENDERER_MODES.WEBGPU;
    return webgl2 ? GPU_WORLD_RENDERER_MODES.WEBGL : GPU_WORLD_RENDERER_MODES.CANVAS;
}
