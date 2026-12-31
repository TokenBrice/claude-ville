import { waterMoodFor } from '../CoastMood.js';
import { finite } from '../../../domain/utils/ColorMath.js';
import { isMobileProfile } from '../../shared/ProfileMode.js';
import { preferAgentModelCells, releaseAgentSheetPressure } from '../AgentLayerRecords.js';
import { NEUTRAL_SOURCE_ENERGY } from '../AtmosphereState.js';
import { createPostFxLadder, POST_FX_LEVELS } from '../postfx/PostFxLadder.js';
import { createGpuRainField, RAIN_DIM, RAIN_LAYERS, RAIN_LIGHT, SPLASH_FRAMES } from '../WeatherRenderer.js';
import { sceneOptions } from './GpuSceneOptions.js';
import { validTexturePatch, ALBEDO_PAGE_GUTTER, ALBEDO_PAGE_SIZE } from './GpuAlbedoPage.js';
import {
    createWorldFrame, resolveWorldFrame, resolveAtmosphereCourses, resolveMist, resolveMistBurn, resolveFrameGrade,
    resolveSeaState, resolveOccluderChannel, createLightFrameState, PALETTE_LUT_WIDTH, PALETTE_LUT_HEIGHT,
} from './GpuFrameState.js';
import {
    immutableSourceSignature, isImageSourceUnloaded, isImmutableTextureSource, GpuTextureCacheState,
    isEvictableAgentTexture, selectEvictionCandidates,
} from './GpuTextureCache.js';
import {
    selectGpuTimingMetrics, createGpuTimingMetricsScratch, GPU_PARTICLE_INSTANCE_BYTES, GPU_RECORD_FLAGS, gpuRecordPageable,
    shedEffectsForLevel,
} from './GpuWorldPolicy.js';

const BLOOM_SCALE = 0.375;

// Keep the native bloom budget up to the actual scene size. The blur
// passes continue to use the reciprocal texel size of their own inputs.
export function bloomExtent(fxSize, nativeSize = fxSize) {
    return Math.max(1, Math.min(fxSize, Math.floor(nativeSize * BLOOM_SCALE)));
}

export const TARGET_RETENTION_MS = 5000;
const GPU_MEMORY_BUDGET = 160 * 1024 * 1024;
const DESKTOP_WEBGPU_BUDGET = 256 * 1024 * 1024;
// Reserve the palette LUT and two RGBA8 ground-receiver fields in the source budget.
const RESERVED_SOURCE_BYTES = PALETTE_LUT_WIDTH * PALETTE_LUT_HEIGHT * 4 + 256 * 144 * 4 * 2;
export const MAX_CACHED_TEXTURE_BYTES = GPU_MEMORY_BUDGET - RESERVED_SOURCE_BYTES;
const MAX_CACHED_TEXTURES = 768;
export const GPU_PASS_NAMES = ['upload', 'scene', 'bloom', 'present'];
const MAX_PARTICLE_INSTANCES = 240;
const PASS_RING_CAPACITY = 32;
const EMA_ALPHA = 0.1;
// Latch a GPU veto from the rolling p25. Sample every frame while pacing misses build.
// Coprime with the 2- and 3-frame cadences, so timed frames see their on and off phases.
const GPU_TIMER_EVERY = 5;
const GPU_TIMER_DENSE_MISS_SHARE = 0.1;
export const GPU_TIMER_RING = 30;
const GPU_SPAN_RING = 32;
const MAX_SIDECAR_KEYS = 2048;

export function initializeWorldRenderer(renderer, canvas) {
    renderer.width = Math.max(1, Math.floor(canvas?.width || 1));
    renderer.height = Math.max(1, Math.floor(canvas?.height || 1));
    renderer.fxView = null;
    renderer._nativeCamera = { xy: [0, 0], scale: 0 };
    renderer._worldFrame = createWorldFrame();
    renderer.frames = 0;
    // The look-back batch merge (GpuRecordContract), a field so A/B frames can flip it.
    renderer.batchMerge = sceneOptions.batchMerge;
    renderer.records = 0;
    renderer.batches = 0;
    renderer.markRecords = 0;
    renderer.markRoleRecords = 0;
    renderer.lateMarkRecords = 0;
    renderer.lateMarkRoleRecords = 0;
    renderer.lightCount = 0;
    renderer.sourceEnergy = NEUTRAL_SOURCE_ENERGY;
    renderer.wetReflectionCount = 0;
    renderer.localLightPhase = 0;
    renderer.uploadMs = null;
    renderer.cpuMs = null;
    renderer.shaderCpuMs = null;
    renderer.gpuMs = null;
    renderer.passSamplingEnabled = false;
    renderer._passCursor = 0;
    renderer._sampledPass = null;
    renderer.gpuDisjointDiscards = 0;
    renderer._passStarted = 0;
    renderer._passUploadBytes = 0;
    renderer._passResults = Object.fromEntries(GPU_PASS_NAMES.map(name => [name, {
        samples: new Array(PASS_RING_CAPACITY).fill(null),
        count: 0, next: 0, gpuSum: 0, gpuCount: 0, cpuSum: 0, latest: null,
    }]));
    renderer.qualityTimingSource = 'cpu-fallback';
    renderer._qualityTimingScratch = createGpuTimingMetricsScratch();
    renderer._qualityTimingInput = {
        uploadMs: 0,
        shaderCpuMs: 0,
        gpuMs: null,
        gpuTimerSupported: false,
        frameGapMs: 0,
    };
    renderer.gpuTimerErrors = 0;
    renderer.frameGapMs = null;
    renderer.uploads = 0;
    renderer.uploadBytes = 0;
    renderer.skippedOccluderUploads = 0;
    renderer.textureBytes = 0;
    renderer.textureEvictions = 0;
    // DISABLED uses the MINIMAL resident composition, so pacing stops at MINIMAL.
    // Start at full quality. Reduced motion and reused frames may never
    // supply enough display intervals to finish even one probe.
    renderer.qualityLadder = createPostFxLadder({ maxLevel: POST_FX_LEVELS.MINIMAL });
    renderer.gpuMsP25 = null;
    renderer._gpuTimerRing = null;
    renderer._gpuTimerEvery = GPU_TIMER_EVERY;
    renderer._pendingPresentIntervalMs = null;
    renderer._presentIntervalsNoted = false;
    renderer._displayDpr = null;
    renderer._displayScreenWidth = 0;
    renderer._displayScreenHeight = 0;
    renderer._lightFrame = createLightFrameState();
    renderer.lightAdmission = renderer._lightFrame.admission;
    renderer.lightClusterOverride = null;
    renderer._debugLoad = null;
    renderer._frameLoadPasses = 0;
    renderer._frameLoadArm = null;
    renderer._frameUploadMs = 0;
    renderer._lastRenderAtMs = null;
    renderer._textureEntries = new Map();
    renderer._textureCacheState = new GpuTextureCacheState();
    renderer._cachedTextureBytes = 0;
    renderer._textureCacheNeedsTrim = false;
    renderer._lastTextureTrimFrame = 0;
    renderer.vertexBufferBytes = 0;
    // ParticleSystem.packGpuInstances writes through these views.
    renderer._particleBytes = new ArrayBuffer(MAX_PARTICLE_INSTANCES * GPU_PARTICLE_INSTANCE_BYTES);
    renderer._particleViews = {
        f32: new Float32Array(renderer._particleBytes),
        u16: new Uint16Array(renderer._particleBytes),
        u8: new Uint8Array(renderer._particleBytes),
        capacity: MAX_PARTICLE_INSTANCES,
    };
    renderer._particleCount = 0;
    renderer._particleMotifTexture = null;
    renderer.particleInstances = 0;
    renderer._rain = createGpuRainField();
    renderer.rainShare = 0;
    renderer.rainInstances = 0;
    renderer._batchScratch = [];
    renderer._albedoPage = null;
    renderer.emptyAlbedoPage = null;
    // The batcher calls this for every normalized record.
    renderer._pageRecord = (record) => (
        renderer._albedoPage && gpuRecordPageable(record, ALBEDO_PAGE_SIZE - ALBEDO_PAGE_GUTTER)
            ? renderer._albedoPage.place(record)
            : null
    );
    renderer._normalizedRecordScratch = [];
    renderer.cloudCourses = 0;
    renderer.aerialHaze = 0;
    renderer.footprintMarchSteps = 0;
    renderer._sourceCensus = {
        atlasRecords: 0,
        individualRecords: 0,
        batchCount: 0,
        uploadBytes: 0,
    };
}

export function resizeWorldBacking(renderer, width, height) {
    renderer._canvasGeneration = (renderer._canvasGeneration || 0) + 1;
    renderer.width = Math.max(1, Math.floor(finite(width, renderer.width)));
    renderer.height = Math.max(1, Math.floor(finite(height, renderer.height)));
    if (renderer.canvas) {
        if (renderer.canvas.width !== renderer.width) renderer.canvas.width = renderer.width;
        if (renderer.canvas.height !== renderer.height) renderer.canvas.height = renderer.height;
    }
}

// Keep running sums so per-frame diagnostics never scan the sample ring.
export function recordPass(renderer, sample) {
    const ring = renderer._passResults[sample.pass];
    const evicted = ring.samples[ring.next];
    if (evicted) {
        ring.cpuSum -= evicted.cpuMs;
        if (evicted.gpuMs != null) {
            ring.gpuSum -= evicted.gpuMs;
            ring.gpuCount -= 1;
        }
    }
    ring.samples[ring.next] = sample;
    ring.next = (ring.next + 1) % PASS_RING_CAPACITY;
    ring.count = Math.min(PASS_RING_CAPACITY, ring.count + 1);
    ring.cpuSum += sample.cpuMs;
    if (sample.gpuMs != null) {
        ring.gpuSum += sample.gpuMs;
        ring.gpuCount += 1;
    }
    ring.latest = sample;
}

function notePresentInterval(renderer, intervalMs) {
    if (!renderer._presentIntervalsNoted) {
        renderer._presentIntervalsNoted = true;
        globalThis.document?.addEventListener?.('visibilitychange', renderer._onVisibilityChange);
    }
    renderer._pendingPresentIntervalMs = intervalMs;
    const dpr = globalThis.devicePixelRatio || 1;
    const screenWidth = globalThis.screen?.width || 0;
    const screenHeight = globalThis.screen?.height || 0;
    if (dpr !== renderer._displayDpr
        || screenWidth !== renderer._displayScreenWidth
        || screenHeight !== renderer._displayScreenHeight) {
        if (renderer._displayDpr !== null) {
            renderer.qualityLadder.relatch();
            renderer._pendingPresentIntervalMs = null;
        }
        renderer._displayDpr = dpr;
        renderer._displayScreenWidth = screenWidth;
        renderer._displayScreenHeight = screenHeight;
    }
}

export function recordFrameTimerSample(renderer, gpuMs) {
    renderer.gpuMs = ema(renderer.gpuMs, gpuMs);
    const ring = renderer._gpuTimerRing ||= {
        samples: new Float64Array(GPU_TIMER_RING),
        sorted: new Float64Array(GPU_TIMER_RING),
        count: 0,
        next: 0,
    };
    ring.samples[ring.next] = gpuMs;
    ring.next = (ring.next + 1) % GPU_TIMER_RING;
    ring.count = Math.min(GPU_TIMER_RING, ring.count + 1);
    const sorted = ring.sorted.subarray(0, ring.count);
    sorted.set(ring.samples.subarray(0, ring.count));
    sorted.sort();
    renderer.gpuMsP25 = sorted[Math.floor((ring.count - 1) * 0.25)];
    return sorted;
}

// Rolling per-span means over the last 32 timed frames. A span the frame did not
// encode counts as 0, so the means add up to the mean frame's covered time even
// when a pass runs on a cadence. The window lives on the timer ring: whatever
// resets the ladder's samples resets these too.
export function recordTimerSpans(renderer, names, spans, frameMs) {
    const stride = names.length + 1;
    const window = renderer._gpuTimerRing.spanWindow ||= {
        samples: new Float64Array(GPU_SPAN_RING * stride),
        count: 0,
        next: 0,
        frameMs: null,
        coverage: null,
        spans: Object.fromEntries(names.map(name => [name, { meanMs: 0, lastMs: null }])),
    };
    const { samples } = window;
    const row = window.next * stride;
    samples[row] = frameMs;
    for (let index = 0; index < names.length; index++) {
        const ms = spans[names[index]];
        samples[row + index + 1] = ms ?? 0;
        window.spans[names[index]].lastMs = ms ?? null;
    }
    window.next = (window.next + 1) % GPU_SPAN_RING;
    window.count = Math.min(GPU_SPAN_RING, window.count + 1);
    const mean = column => {
        let sum = 0;
        for (let index = 0; index < window.count; index++) sum += samples[index * stride + column];
        return sum / window.count;
    };
    window.frameMs = mean(0);
    let covered = 0;
    for (let index = 0; index < names.length; index++) {
        covered += window.spans[names[index]].meanMs = mean(index + 1);
    }
    window.coverage = window.frameMs > 0 ? covered / window.frameMs : null;
}

// Adapter limits are capability hints, not a VRAM measurement. Missing
// limits on a desktop WebGPU device do not imply a constrained adapter.
export function worldMemoryBudgets(renderer) {
    const adapter = renderer.adapter;
    const limits = adapter?.limits ?? renderer.device?.limits;
    const constrained = renderer.adapterInfo?.isFallbackAdapter || adapter?.info?.isFallbackAdapter || adapter?.isFallbackAdapter
        || limits?.maxTextureDimension2D < 8192 || limits?.maxBufferSize < DESKTOP_WEBGPU_BUDGET;
    const desktop = renderer.backend === 'webgpu' && !isMobileProfile() && !constrained;
    const gpuMemoryBudgetBytes = desktop ? DESKTOP_WEBGPU_BUDGET : GPU_MEMORY_BUDGET;
    const otherBytes = renderer.textureBytes - renderer._cachedTextureBytes + renderer._nonTextureBytes();
    const maxCachedTextureBytes = gpuMemoryBudgetBytes - RESERVED_SOURCE_BYTES;
    const sourceBudgetBytes = Math.min(maxCachedTextureBytes,
        Math.max(0, gpuMemoryBudgetBytes - otherBytes));
    return { gpuMemoryBudgetBytes, sourceBudgetBytes, maxCachedTextureBytes };
}

export function trimTextureCache(renderer, protectedFrame, destroyTexture, skipKey = null) {
    const { gpuMemoryBudgetBytes, sourceBudgetBytes: sourceBudget, maxCachedTextureBytes } = worldMemoryBudgets(renderer);
    const cache = renderer._textureCache();
    const bytes = renderer._cachedTextureBytes;
    // Constrained backends keep their immediate 160 MiB trim. Desktop
    // WebGPU can absorb a one-frame spike without dropping the working set.
    const desktop = gpuMemoryBudgetBytes === DESKTOP_WEBGPU_BUDGET;
    const overBytes = desktop ? cache.confirmBytePressure(protectedFrame, bytes, sourceBudget) : bytes > sourceBudget;
    if (sourceBudget > 0 && bytes <= sourceBudget * 0.8) releaseAgentSheetPressure();
    const grace = bytes > sourceBudget && !overBytes;
    // Still reclaim cold sources above the absolute cache ceiling during grace.
    const trimBudget = grace ? maxCachedTextureBytes : sourceBudget;
    const overCount = renderer._textureEntries.size > MAX_CACHED_TEXTURES;
    if (bytes <= trimBudget && !overCount) {
        renderer._textureCacheNeedsTrim = grace;
        return;
    }
    if (!renderer._textureCacheNeedsTrim && sourceBudget === renderer._lastSourceBudget && renderer.frames - renderer._lastTextureTrimFrame < 120) return;
    renderer._lastSourceBudget = sourceBudget;
    renderer._lastTextureTrimFrame = renderer.frames;
    renderer._textureCacheNeedsTrim = grace;
    const candidates = selectEvictionCandidates(renderer._textureEntries, { protectedFrame, overBytes, skipKey });
    const evict = ({ key, entry, isLive, evictableSheet, lastUsed }, bytePressure) => {
        const { freedBytes, destroyedTexture } = cache.detachEntry(key, entry, { removeEntry: true });
        if (destroyedTexture) destroyTexture(renderer, destroyedTexture);
        if (evictableSheet && (isLive || (bytePressure && protectedFrame - lastUsed <= 60))) {
            preferAgentModelCells(key, { pressure: bytePressure });
        }
        renderer._textureEntries.delete(key);
        renderer._cachedTextureBytes -= freedBytes;
        renderer.textureEvictions++;
        cache.recordEviction(key, freedBytes, { isLive });
    };
    let deferredLive = null;
    for (const candidate of candidates) {
        const needBytes = renderer._cachedTextureBytes > trimBudget;
        const needCount = renderer._textureEntries.size > MAX_CACHED_TEXTURES;
        if (!needBytes && !needCount) break;
        if (grace && !needCount && candidate.evictableSheet && protectedFrame - candidate.lastUsed <= 60) continue;
        if (candidate.isLive && (!needBytes || grace)) {
            (deferredLive ||= []).push(candidate);
            continue;
        }
        evict(candidate, needBytes && !grace);
    }
    // Under count-only pressure (`size > MAX_CACHED_TEXTURES` with bytes
    // within budget), cold entries absorb the trim first; if the cache is
    // still over the key cap after exhausting cold entries, trim live
    // eligible sheets down to `MAX_CACHED_TEXTURES`.
    if (deferredLive && renderer._textureEntries.size > MAX_CACHED_TEXTURES) {
        for (const candidate of deferredLive) {
            if (renderer._textureEntries.size <= MAX_CACHED_TEXTURES) break;
            evict(candidate, false);
        }
    }
    if (desktop && renderer._cachedTextureBytes <= sourceBudget) {
        cache.confirmBytePressure(protectedFrame, renderer._cachedTextureBytes, sourceBudget);
        renderer._textureCacheNeedsTrim = false;
    }
    renderer._updateTextureBytes();
}

export function worldDiagnostics(renderer) {
    const quality = renderer.qualityLadder.getState();
    const duty = renderer.dutyState;
    const level = Math.max(quality.effectiveLevel, duty?.dutyFloor ?? POST_FX_LEVELS.FULL);
    const budgets = worldMemoryBudgets(renderer);
    return {
        supported: renderer.supported,
        active: renderer.isActive(),
        contextHealthy: renderer.contextHealthy,
        suspended: renderer.suspended,
        width: renderer.width,
        height: renderer.height,
        nativeWidth: renderer.fxView?.nativeWidth ?? renderer.width,
        nativeHeight: renderer.fxView?.nativeHeight ?? renderer.height,
        fxWidth: renderer.width,
        fxHeight: renderer.height,
        fxDivisor: renderer.fxView?.divisor ?? 1,
        fxScale: renderer.fxView?.scale ?? 1,
        fxPad: [renderer.fxView?.padX ?? 0, renderer.fxView?.padY ?? 0],
        frames: renderer.frames,
        skippedFrames: renderer.skippedFrames || 0,
        records: renderer.records,
        batches: renderer.batches,
        markRecords: renderer.markRecords,
        markRoleRecords: renderer.markRoleRecords,
        lateMarkRecords: renderer.lateMarkRecords,
        lateMarkRoleRecords: renderer.lateMarkRoleRecords,
        lights: renderer.lightCount,
        localLightPhase: renderer.localLightPhase,
        // 3.1/3.2 receipts an operator can read in Shift-D beside the bands.
        exposureBucket: renderer.sourceEnergy?.bucket ?? 'unreviewed',
        wetReflections: renderer.wetReflectionCount,
        // C2 / 1.4 / 1.6 receipts: which grade keys are blending, and
        // whether the record passes spent their cloud fetch and haze mix.
        gradeKey: renderer._frameGradeForComposite?.key ?? null,
        gradeExposure: renderer._frameGradeForComposite?.exposure ?? null,
        cloudCourses: renderer.cloudCourses,
        aerialHaze: renderer.aerialHaze,
        uploads: renderer.uploads,
        uploadBytes: renderer.uploadBytes,
        skippedOccluderUploads: renderer.skippedOccluderUploads,
        uploadMs: renderer.uploadMs ?? 0,
        cpuMs: renderer.cpuMs ?? 0,
        shaderCpuMs: renderer.shaderCpuMs ?? 0,
        // 0.1 — raw EMA beside the contention-robust p25 the ladder reads.
        gpuMs: renderer.gpuMs,
        gpuMsP25: renderer.gpuMsP25,
        gpuTimerSamples: renderer._gpuTimerRing?.count ?? 0,
        gpuTimerEvery: renderer._gpuTimerEvery,
        gpuDisjointDiscards: renderer.gpuDisjointDiscards,
        passSamplingEnabled: renderer.passSamplingEnabled,
        passes: Object.fromEntries(GPU_PASS_NAMES.map(name => {
            const ring = renderer._passResults[name];
            return [name, {
                gpuMs: ring.gpuCount ? ring.gpuSum / ring.gpuCount : null,
                cpuMs: ring.count ? ring.cpuSum / ring.count : null,
                draws: ring.latest?.draws ?? null,
                bytes: ring.latest?.bytes ?? null,
                samples: ring.count,
            }];
        })),
        qualityTimingSource: renderer.qualityTimingSource,
        frameGapMs: renderer.frameGapMs ?? 0,
        textureBytes: renderer.textureBytes,
        residentTextureBytes: renderer.textureBytes,
        ...budgets,
        cachedTextureBytes: renderer._cachedTextureBytes,
        cachedTextureCapBytes: budgets.maxCachedTextureBytes,
        cachedTextureCapExceeded: renderer._cachedTextureBytes > budgets.maxCachedTextureBytes,
        cachedTextures: renderer._textureEntries.size,
        // B.1b — layers, bytes, slots, paged/overflow records this frame.
        albedoPage: renderer._albedoPage?.getDiagnostics() || null,
        textureCache: renderer._textureCache().getDiagnostics({
            cachedKeys: renderer._textureEntries.size,
            cachedBytes: renderer._cachedTextureBytes,
            pageDiagnostics: renderer._albedoPage?.getDiagnostics() || null,
        }),
        textureEvictions: renderer.textureEvictions,
        maxCachedTextures: MAX_CACHED_TEXTURES,
        // 0.6 — live world particles drawn this frame (one instanced draw).
        particleInstances: renderer.particleInstances,
        // 2.2 — the footprint march length this frame (0 = off).
        footprintMarchSteps: renderer.footprintMarchSteps,
        bloomScale: BLOOM_SCALE,
        duty: duty ? renderer._dutyController.getState() : { active: false, reportOnly: false },
        qualityLevel: level,
        qualityReason: quality.lastDecisionReason,
        shedEffects: shedEffectsForLevel(level),
        shedReason: quality.lastDecisionReason,
        qualityDegradationReason: quality.lastDegradationReason,
        qualityTransitionReason: quality.lastTransitionReason,
        qualityTransitionAtMs: quality.lastTransitionAtMs,
        qualityTransitionMetrics: quality.lastTransitionMetrics,
        qualityTransitions: quality.transitions,
        pacing: {
            refreshHz: quality.refreshHz,
            periodMs: quality.periodMs,
            budgetMs: quality.budgetMs,
            timerVeto: quality.timerVeto,
            missShare: quality.missShare,
            intervals: Math.min(quality.pacingCount, quality.options.pacingWindow),
            window: quality.options.pacingWindow,
            pending: quality.pending ? `${quality.pending.kind} from ${quality.pending.fromLevel}` : null,
            pacedLevel: quality.pacedLevel,
            coolDownUntilMs: quality.holdUntilMs,
            nextProbeAtMs: quality.nextProbeAtMs,
            sampledAtMs: quality.lastSampleAtMs,
        },
        lightAdmission: { ...renderer.lightAdmission },
        debugLoad: renderer._debugLoad
            ? { passes: renderer._debugLoad.passes, levels: renderer._debugLoad.levels, arms: renderer._debugLoad.schedule?.length ?? 0 }
            : null,
        atlasRecords: renderer._sourceCensus?.atlasRecords || 0,
        individualRecords: renderer._sourceCensus?.individualRecords || 0,
        sourceBatchCount: renderer._sourceCensus?.batchCount || renderer.batches,
        sourceUploadBytes: renderer._sourceCensus?.uploadBytes || renderer.uploadBytes,
    };
}

export function accountSourceTextures(renderer, isPinnedKey = null) {
    let pinnedSourceBytes = 0;
    let evictableSourceBytes = 0;
    const atlasPages = [];
    const backingState = new Map();
    for (const [name, entry] of renderer._textureEntries) {
        const bytes = entry.bytes || 0;
        const pinned = isPinnedKey?.(name) || entry.lastUsedFrame >= renderer.frames && !isEvictableAgentTexture(name);
        const handle = entry.backing || entry;
        const prev = backingState.get(handle);
        if (prev) {
            if (pinned) prev.pinned = true;
        } else {
            backingState.set(handle, { bytes: entry.backing ? entry.backing.bytes : bytes, pinned });
        }
        if (name.includes('world-pilot') || name.includes('agent-frame-atlas')) {
            atlasPages.push({ name, width: entry.width, height: entry.height, bytes, pinned });
        }
    }
    for (const state of backingState.values()) {
        if (state.pinned) pinnedSourceBytes += state.bytes;
        else evictableSourceBytes += state.bytes;
    }
    return { pinnedSourceBytes, evictableSourceBytes, atlasPages };
}

// Slots refer to the frozen input, including holes left by rejected records.
// Normalization and atlas placement may replace the original object.
export function captureRecordWords(raw, normalized, batches, offset = 0, marks = false) {
    if (offset + raw.length > 65535) throw new RangeError('Too many records for 16-bit attribution');
    // Merged batches draw out of input order, and one record may fill several slots.
    const slots = new Map();
    for (let index = raw.length - 1; index >= 0; index--) {
        for (const key of new Set([raw[index], normalized?.[index]])) {
            if (!key) continue;
            if (slots.has(key)) slots.get(key).push(index);
            else slots.set(key, [index]);
        }
    }
    return Uint32Array.from(batches.flatMap(batch => batch.records.map(record => {
        const index = slots.get(record)?.pop();
        if (index === undefined) throw new Error('Attribution batch differs from the frozen input');
        const source = raw[index];
        const id = String(source.id || source.debugId || source.key || '').toLowerCase();
        const kind = String(source.kind || source.role || '').toLowerCase();
        const flags = record.flags;
        let region = 1;
        if (flags & GPU_RECORD_FLAGS.reflect || id.includes('reflect') || kind === 'reflection') region = 8;
        else if (marks || flags & (GPU_RECORD_FLAGS.screenSpace | GPU_RECORD_FLAGS.cueRun | GPU_RECORD_FLAGS.actionMark)
            || /^(mark:|overlay\.)/.test(id) || kind === 'mark') region = 10;
        else if (/^(weather:|atmosphere\.|ground:fog)/.test(id) || /^(weather|rain)$/.test(kind)) region = 9;
        else if (id.startsWith('agent:') || kind.startsWith('agent')) {
            const attachment = Number.isFinite(source.layer) ? source.layer !== 2
                : /[-:](head|hat|weapon|attachment|artifact|cape|frost-tint|snow-cap)(?:[-:]|$)/.test(id);
            region = attachment || kind === 'agent-attachment' ? 7 : 6;
        } else if (/^building[.:]/.test(id) || kind.startsWith('building')) region = id.includes('roof') || kind === 'building-roof' ? 3 : 4;
        else if (id.startsWith('water:') || id.includes('coast-water') || kind === 'water') region = 2;
        else if (/^(prop[.:]|veg\.|bridge\.|dock\.)/.test(id) || kind === 'prop' || kind === 'tree') region = 5;
        const layer = Math.max(0, Math.min(255, source.layer | 0));
        return (offset + index + 1) | (region << 16) | (layer << 24);
    })));
}

const rainRgb = hex => [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255);
const rainBits = mark => SPLASH_FRAMES.map(rows => rows.reduce((bits, line, row) => {
    for (let col = 0; col < line.length; col++) if (line[col] === mark) bits |= 1 << (row * line.length + col);
    return bits >>> 0;
}, 0));
export const RAIN_SPLASH_BITS = Object.freeze({ light: Object.freeze(rainBits('#')), dim: Object.freeze(rainBits('+')) });
export const rainF = value => value.toFixed(5);
// A per-layer constant as one nested choice on `layer` (GLSL and WGSL forms).
export function rainLayerChoice(values, wgsl = false) {
    const [a, b, c] = values;
    return wgsl ? `select(select(${c}, ${b}, layer == 1), ${a}, layer == 0)` : `(layer == 0 ? ${a} : (layer == 1 ? ${b} : ${c}))`;
}
export function rainFrameChoice(bits, wgsl = false) {
    const [a, b, c] = bits.map(value => `${value}u`);
    return wgsl ? `select(select(${c}, ${b}, frame == 1), ${a}, frame == 0)` : `(frame == 0 ? ${a} : (frame == 1 ? ${b} : ${c}))`;
}
// The layer tables both twins read (WeatherRenderer RAIN_LAYERS).
export const RAIN_LAYER_TABLE = Object.freeze({
    cut0: RAIN_LAYERS[0].frac,
    cut1: RAIN_LAYERS[0].frac + RAIN_LAYERS[1].frac,
    windMul: RAIN_LAYERS.map(layer => rainF(layer.windMul)),
    speedMul: RAIN_LAYERS.map(layer => rainF(layer.speedMul)),
    alpha: RAIN_LAYERS.map(layer => rainF(layer.alpha)),
    minCells: RAIN_LAYERS.map(layer => String(layer.cells[0])),
    maxCells: RAIN_LAYERS.map(layer => String(layer.cells[1])),
    dashed: RAIN_LAYERS.map(layer => (layer.dashed ? '1' : '0')),
    rgb: RAIN_LAYERS.map(layer => rainRgb(layer.color).map(rainF).join(', ')),
    light: rainRgb(RAIN_LIGHT).map(rainF).join(', '),
    dim: rainRgb(RAIN_DIM).map(rainF).join(', '),
});

function ema(previous, sample) {
    const value = Math.max(0, finite(sample));
    return previous == null ? value : previous + (value - previous) * EMA_ALPHA;
}

// Both backends own the same resident entries. Their hooks only deal with
// native texture handles, binding state, and issuing uploads or destruction.
export class GpuWorldRendererShared {
    supportsSceneCommands(request) {
        const commands = request?.commands;
        if (!commands?.length) return false;
        for (let index = 0; index < commands.length; index++) {
            const command = commands[index];
            if (!command?.source || !Number.isFinite(command.x) || !Number.isFinite(command.y)
                || !(command.width > 0) || !(command.height > 0)) return false;
        }
        return true;
    }

    setLightClusterOverride(value = null) {
        this.lightClusterOverride = value == null ? null : Boolean(value);
        return this.lightClusterOverride;
    }

    notePresentInterval(intervalMs) {
        notePresentInterval(this, intervalMs);
    }

    prepareFrame(feed = {}) {
        // Pacing never demotes past MINIMAL here; a QA override may still ask
        // for DISABLED (minimal-resident), which renders MINIMAL's composition
        // rather than swapping composition paths mid-scene (Canvas-only fauna
        // and water details sit beneath this surface and would blink).
        const ladderLevel = Math.min(this.qualityLadder.getLevel(), POST_FX_LEVELS.MINIMAL);
        const qualityLevel = Math.max(ladderLevel, this.dutyState?.dutyFloor ?? POST_FX_LEVELS.FULL);
        this._preparedQualityLevel = qualityLevel;
        this._preparedFeed = feed;
        // MS-1 — the low mist; WorldFrameRenderer reads it to drop the fog-bank records.
        this.mist = resolveMist(feed, qualityLevel, this.mist);
        // MS-2 — the burn-off shares (land, sea) of the mist's top.
        this.mistBurn = resolveMistBurn(feed, this.mist, this.mistBurn);
        // SEA-2 / SEA-3 — the sky on lit water and the sea state, once a frame.
        const seaNight = waterMoodFor({ lightGrade: resolveFrameGrade(feed), weather: feed.weather || feed.atmosphere?.weather }).night;
        this._seaState = resolveSeaState(feed, qualityLevel, seaNight, this._seaState);
        return resolveOccluderChannel(feed);
    }

    setPassSamplingEnabled(enabled) {
        this.passSamplingEnabled = Boolean(enabled);
    }

    takeDebugLoadSamples() {
        const samples = this._debugLoad?.samples;
        if (!samples) return null;
        const taken = {};
        for (const [id, values] of Object.entries(samples)) {
            taken[id] = values.slice();
            values.length = 0;
        }
        return taken;
    }

    hasResidentTexture(key, revision) {
        const entry = this._textureEntries.get(key);
        return Boolean(this.contextHealthy && entry?.texture && entry.source && entry.revision === revision);
    }

    _textureCache() {
        return this._textureCacheState || (this._textureCacheState = new GpuTextureCacheState());
    }

    _entryFor(key, format) {
        let entry = this._textureEntries.get(key);
        if (!entry) {
            entry = { texture: null, view: null, source: null, src: '', revision: null, width: 0, height: 0, bytes: 0, format, backing: null, lastUsedFrame: -1, checkedPass: 0 };
            this._textureEntries.set(key, entry);
            this._textureCacheNeedsTrim = true;
        }
        return entry;
    }

    _resolveWorldFrame(feed, camera, level, batches, hdr = false) {
        const frame = resolveWorldFrame(feed, level, this._worldFrame ||= createWorldFrame(), batches, hdr);
        this._frameGradeForComposite = frame.grade;
        this._frameWeather = frame.weather;
        this._compositeQualityLevel = level;
        this.sourceEnergy = frame.energy;
        this._daytimeWorkBloom = frame.daytimeWorkBloom;
        this._frameCoreEnergy = frame.coreEnergy;
        frame.courses = resolveAtmosphereCourses(level, camera, feed, frame.grade, this._atmosphereCourses);
        this.cloudCourses = frame.courses.courses;
        this.aerialHaze = frame.courses.aerialHaze;
        return frame;
    }

    _recordFrameTiming(started, frameGapMs, presentIntervalMs, timerSupported) {
        const totalMs = performance.now() - started;
        const shaderCpuMs = Math.max(0, totalMs - this._frameUploadMs);
        this.uploadMs = ema(this.uploadMs, this._frameUploadMs);
        this.shaderCpuMs = ema(this.shaderCpuMs, shaderCpuMs);
        this.cpuMs = ema(this.cpuMs, totalMs);
        this.frameGapMs = ema(this.frameGapMs, frameGapMs);
        const timingInput = this._qualityTimingInput;
        timingInput.uploadMs = this._frameUploadMs;
        timingInput.shaderCpuMs = shaderCpuMs;
        timingInput.gpuMs = this.gpuMsP25;
        timingInput.gpuTimerSupported = timerSupported;
        timingInput.frameGapMs = frameGapMs;
        const timing = selectGpuTimingMetrics(timingInput, this._qualityTimingScratch);
        timing.metrics.intervalMs = presentIntervalMs;
        this.qualityTimingSource = timing.source;
        const quality = this.qualityLadder.update(timing.metrics, started);
        this._gpuTimerEvery = quality.missShare >= GPU_TIMER_DENSE_MISS_SHARE ? 1 : GPU_TIMER_EVERY;
    }

    _setOccluderChannel(occluderChannelEnabled) {
        if (occluderChannelEnabled && this._occluderChannelSkipped) {
            const cache = this._textureCache();
            for (const [key, entry] of this._textureEntries) {
                // A versioned sidecar stays resident. _textureFor compares its source,
                // dimensions and revision, and falls back to a full copy after missed patches.
                if (entry.revision == null && key.startsWith('occluder:')) {
                    cache.invalidateEntrySource(entry);
                    entry._sourceInvalidated = true;
                }
            }
        }
        this._occluderChannelSkipped = !occluderChannelEnabled;
    }

    // The sidecar texture keys of one base key, built once instead of per batch and frame.
    _sidecarKeysFor(base) {
        const cache = this._sidecarKeys ||= new Map();
        let keys = cache.get(base);
        if (!keys) {
            if (cache.size >= MAX_SIDECAR_KEYS) cache.clear();
            cache.set(base, keys = { material: `material:${base}`, emissive: `emissive:${base}`, occluder: `occluder:${base}` });
        }
        return keys;
    }

    // `_textureFor`, checked once per upload pass: batches that split on anything
    // but this texture ask again for the same key, source and revision.
    _batchTextureFor(key, source, revision, updates) {
        let entry = this._textureEntries.get(key);
        if (entry?.texture && entry.checkedPass === this._uploadPass && entry.source === source
            && entry.revision === (revision ?? null)) return this._textureHandle(entry);
        const handle = this._textureFor(key, source, revision, updates);
        entry = handle && this._textureEntries.get(key);
        if (entry) entry.checkedPass = this._uploadPass;
        return handle;
    }

    _uploadBatchTextures(batches, occluderChannelEnabled = true) {
        this._uploadPass = (this._uploadPass || 0) + 1;
        // B.1b — the page's queued slot uploads first; a paged batch binds
        // the page and has no sidecars.
        const page = this._albedoPage;
        if (page) {
            const started = performance.now();
            const uploads = page.uploads;
            const bytes = page.flushUploads();
            if (bytes) {
                const elapsed = performance.now() - started;
                const count = page.uploads - uploads;
                this.uploads += count;
                this.uploadBytes += bytes;
                if (this._uploadByteKinds) this._uploadByteKinds.albedoPage += bytes;
                this._frameUploadMs += elapsed;
                this._textureCache().recordPageFlush(count, bytes, elapsed, page._frameSameFrameReuploads || 0);
            }
        }
        for (let index = 0; index < batches.length; index++) {
            const batch = batches[index];
            if (batch.page) {
                batch.albedoTexture = this._textureHandle(batch.page);
                batch.materialTexture = null;
                batch.emissiveTexture = null;
                batch.occluderTexture = null;
                continue;
            }
            const first = batch.records[0];
            const sidecar = this._sidecarKeysFor(batch.sidecarKey || batch.textureKey);
            batch.albedoTexture = this._batchTextureFor(
                batch.textureKey,
                batch.source,
                first?.textureRevision,
                first?.textureUpdates,
            );
            batch.materialTexture = batch.materialSource
                ? this._batchTextureFor(sidecar.material, batch.materialSource,
                    first?.materialRevision ?? first?.sidecarRevision, first?.materialTextureUpdates)
                : null;
            batch.emissiveTexture = batch.emissiveSource
                ? this._batchTextureFor(sidecar.emissive, batch.emissiveSource,
                    first?.emissiveRevision ?? first?.sidecarRevision, first?.emissiveTextureUpdates)
                : null;
            if (!occluderChannelEnabled && batch.occluderSource) this.skippedOccluderUploads++;
            batch.occluderTexture = first?.terrainPlanes ? this.uploadTypedTexture('terrain:planes', first.terrainPlanes)
                : (occluderChannelEnabled || (this._frontierMask & 4 && first?.flags & GPU_RECORD_FLAGS.surfaceCode)) && batch.occluderSource
                ? this._batchTextureFor(sidecar.occluder, batch.occluderSource,
                    first?.sidecarRevision, first?.occluderTextureUpdates)
                : null;
        }
    }

    // A texture sampled by a preceding batch must survive submission. Shared
    // owners keep their backing, even when one key moves to another revision.
    _detachTexture(key, entry, inFrame, invalidateBacking) {
        const { freedBytes, destroyedTexture } = entry.backing
            ? this._textureCache().detachEntry(key, entry, { invalidateBacking })
            : { freedBytes: entry.bytes || 0, destroyedTexture: entry.texture };
        if (destroyedTexture) this._discardTexture(destroyedTexture, inFrame);
        this._cachedTextureBytes = (this._cachedTextureBytes || 0) - freedBytes;
    }

    _recordUpload(key, bytes, started, kind) {
        const elapsed = performance.now() - started;
        this.uploads++;
        this.uploadBytes += bytes;
        if (this._uploadByteKinds) this._uploadByteKinds[kind] += bytes;
        this._frameUploadMs += elapsed;
        this._textureCache().recordUpload(key, bytes, elapsed, this.frames + 1);
        // Tells an upload into the same texture from none (LitGroundCache).
        const entry = this._textureEntries.get(key);
        if (entry) entry.uploadGeneration = this._uploadGeneration = (this._uploadGeneration || 0) + 1;
    }

    _textureFor(key, source, revision = null, updates = null) {
        if (!source || source.width === 0 || source.height === 0 || isImageSourceUnloaded(source)) return null;
        const width = Math.max(1, Math.floor(source.width || source.videoWidth || 1));
        const height = Math.max(1, Math.floor(source.height || source.videoHeight || 1));
        let entry = this._textureEntries.get(key);
        const frame = this.frames + 1;
        // A released terrain canvas can only stand in for its exact live revision.
        if (source.gpuResident === true) {
            if (!entry || entry.revision !== revision || entry.width !== width || entry.height !== height) return null;
            this._textureCache().markUsed(entry, frame);
            return this._textureHandle(entry);
        }
        const cache = this._textureCache();
        const immutable = isImmutableTextureSource(source);
        const src = immutableSourceSignature(source);
        const storageChanged = !entry?.texture || entry.source !== source || (entry.src || '') !== src
            || entry.width !== width || entry.height !== height;
        if (!storageChanged && (immutable || entry.revision === revision)) {
            entry.revision = revision;
            cache.markUsed(entry, frame);
            return this._textureHandle(entry);
        }

        const prevBytes = this._cachedTextureBytes || 0;
        const hasUpdates = Array.isArray(updates) && updates.length > 0;
        const reusable = !hasUpdates && (!entry?._sourceInvalidated || immutable)
            ? cache.findReusableBacking(source, { width, height, format: 'rgba8', revision, src })
            : null;
        entry ||= this._entryFor(key, 'rgba8');
        const inFrame = cache.isBackingUsedInFrame(entry, frame);
        if (reusable) {
            const attached = entry.backing === reusable;
            if (!attached && (entry.backing || (entry.texture && entry.texture !== reusable.texture))) {
                this._detachTexture(key, entry, inFrame, false);
            }
            cache.attachEntry(key, entry, reusable, { reused: !attached });
        } else {
            const started = performance.now();
            // A patch must name the revision still resident after any held frames.
            const patch = !storageChanged && hasUpdates
                && updates.every(update => validTexturePatch(update, width, height, entry.revision));
            const shared = entry.backing?.refCount > 1;
            const fresh = shared || !entry.texture || inFrame || this._needsNewStorage(entry, width, height);
            const target = { key, texture: fresh ? null : entry.texture, view: fresh ? null : entry.view,
                width, height, format: 'rgba8', bytes: width * height * 4, source, src, revision };
            let uploaded;
            try {
                uploaded = this._uploadImage(target, patch ? updates : null, fresh ? entry.texture : null);
            } catch {
                if (fresh && target.texture) this._discardTexture(target.texture, false);
                // A partial patch cannot serve as the base on retry.
                cache.invalidateEntrySource(entry);
                entry.revision = null;
                return null;
            }
            if (fresh) this._detachTexture(key, entry, inFrame, !shared);
            if (entry.backing) {
                this._cachedTextureBytes += cache.updateExclusiveBacking(entry.backing, target);
            } else {
                cache.attachEntry(key, entry, cache.createBacking(target));
                this._cachedTextureBytes += target.bytes;
            }
            entry.width = width;
            entry.height = height;
            entry.bytes = target.bytes;
            entry.format = 'rgba8';
            this._recordUpload(key, uploaded, started, patch ? 'imagePatches' : 'wholeImages');
        }
        entry.source = source;
        entry.src = src;
        entry.revision = revision;
        entry._sourceInvalidated = false;
        if (storageChanged || this._cachedTextureBytes !== prevBytes) {
            this._textureCacheNeedsTrim = true;
            this._updateTextureBytes();
        }
        cache.markUsed(entry, frame);
        return this._textureHandle(entry);
    }

    uploadTypedTexture(key, { width, height, format, data, revision = null } = {}) {
        const spec = this._typedFormat(format);
        const w = Math.floor(finite(width));
        const h = Math.floor(finite(height));
        if (!spec || w <= 0 || h <= 0 || !(data instanceof spec.array)) return null;
        const bytes = w * h * spec.bytesPerTexel;
        if (data.byteLength < bytes) return null;
        const cache = this._textureCache();
        const prevBytes = this._cachedTextureBytes || 0;
        const entry = this._entryFor(key, format);
        const storageChanged = !entry.texture || entry.format !== format || entry.width !== w || entry.height !== h;
        if (storageChanged || entry.revision !== revision || entry.source !== data) {
            const started = performance.now();
            const inFrame = cache.isBackingUsedInFrame(entry, this.frames + 1);
            const fresh = storageChanged || inFrame || entry.backing?.refCount > 1;
            const target = { key, width: w, height: h, texture: fresh ? null : entry.texture,
                view: fresh ? null : entry.view, format, bytes, source: data, revision };
            // Publish a replacement only after the device accepted its data.
            try {
                this._uploadField(target, spec, storageChanged);
            } catch (error) {
                if (fresh && target.texture) this._discardTexture(target.texture, false);
                throw error;
            }
            if (fresh) this._detachTexture(key, entry, inFrame, true);
            if (entry.backing) cache.updateExclusiveBacking(entry.backing, { source: data, revision });
            else {
                cache.attachEntry(key, entry, cache.createBacking(target));
                if (fresh) this._cachedTextureBytes += bytes;
            }
            entry.source = data;
            entry.src = '';
            entry.revision = revision;
            this._recordUpload(key, bytes, started, 'typedFields');
            if (storageChanged || this._cachedTextureBytes !== prevBytes) {
                this._textureCacheNeedsTrim = true;
                this._updateTextureBytes();
            }
        }
        cache.markUsed(entry, this.frames + 1);
        return this._textureHandle(entry);
    }
}
