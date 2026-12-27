import { trailSampleId } from '../../infrastructure/ChronicleStore.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { isAttentionStatus } from '../../domain/services/StatusResolver.js';
import { canvasPixelCount, releaseCanvasBackingStore } from './CanvasBudget.js';
import { tileToWorld, worldToTile } from './Projection.js';
import { ART_RAMPS } from '../../config/artPalette.js';
import { groundOptionsFor, groundStateAt, liquidPrecipitation, snowBucketOf } from './GroundState.js';
import { dottedCurve } from './EffectStamps.js';

const CAPTURE_INTERVAL_MS = 1000;
// The live route is sampled every second in memory. The stored one feeds the
// 5-minute replay grain and a coarse route after a reload, so one row per agent
// per interval is enough.
const PERSIST_INTERVAL_MS = 30000;
const CROWD_PERSIST_INTERVAL_MS = 60000;
const CROWD_AGENTS = 100;
// In a crowd, errored and rate-limited routes share this many overlays. An
// agent waiting on the operator always keeps its own.
const MAX_CROWD_ACTION_OVERLAYS = 24;
const REPAINT_INTERVAL_MS = 2000;
const PRUNE_INTERVAL_MS = 60000;
const RETAIN_MS = 60 * 60 * 1000;
const MIN_SAMPLE_DISTANCE_TILES = 0.2;
const MAX_SAMPLES_PER_AGENT = 720;
const MAX_TOTAL_SAMPLES = 12000;
const MAX_FOOTPRINTS = 600;
const MAX_PENDING_SAMPLES = 4000;
const COMPACT_TO_RATIO = 0.8;
const MAX_RENDER_SAMPLES_PER_AGENT = 240;
const MAX_RENDER_SAMPLES_TOTAL = 4000;
const MAX_SELECTED_RENDER_SAMPLES = 24;
const MAX_ACTION_RENDER_SAMPLES = 12;
const DIRECT_RENDER_SAMPLE_LIMIT = 512;
const CAMERA_MOTION_MODES = Object.freeze([
    'stationary',
    'manual-pan',
    'follow',
    'director-glide',
]);
const PHASE_COLORS = {
    morning: '255, 218, 128',
    afternoon: '232, 224, 194',
    dusk: '255, 164, 96',
    night: '112, 174, 255',
};

export function trailPersistIntervalMs(agentCount) {
    return agentCount >= CROWD_AGENTS ? CROWD_PERSIST_INTERVAL_MS : PERSIST_INTERVAL_MS;
}

function pageIsVisible() {
    return typeof document === 'undefined' || document.visibilityState === 'visible';
}

function sampleListToLimit(samples, limit, recentTailLimit = 0) {
    const target = Math.max(1, Math.floor(limit));
    if (!Array.isArray(samples) || samples.length <= target) return samples;
    if (target === 1) return [samples.at(-1)];
    if (target === 2) return [samples[0], samples.at(-1)];

    // Keep a denser recent tail while preserving evenly spaced history so the
    // one-hour route remains recognizable after compaction.
    const recentCount = Math.min(target, Math.max(Math.min(Math.floor(target / 4), 120), recentTailLimit));
    const historyCount = target - recentCount;
    if (historyCount === 0) return samples.slice(-target);
    const historyEnd = samples.length - recentCount;
    const compacted = [];
    for (let index = 0; index < historyCount; index++) {
        const sourceIndex = historyCount === 1
            ? 0
            : Math.round(index * Math.max(0, historyEnd - 1) / (historyCount - 1));
        compacted.push(samples[sourceIndex]);
    }
    compacted.push(...samples.slice(-recentCount));
    return compacted;
}

function timerNow() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
}

function cameraPose(camera) {
    return {
        x: Number(camera?.x) || 0,
        y: Number(camera?.y) || 0,
        zoom: Number(camera?.zoom) || 1,
    };
}

export function classifyTrailCameraMotion(camera, previousPose = null) {
    if (camera?.isDirectorGliding?.() || camera?._directorGlide) return 'director-glide';
    if (camera?.followTarget) return 'follow';
    const pose = cameraPose(camera);
    const moved = previousPose && (
        Math.abs(pose.x - previousPose.x) > 0.01
        || Math.abs(pose.y - previousPose.y) > 0.01
        || Math.abs(pose.zoom - previousPose.zoom) > 0.0001
    );
    if (camera?.dragging || camera?._momentum || moved) return 'manual-pan';
    return 'stationary';
}

export function resolveTrailRenderPolicy({
    totalSamples = 0,
    selectedAgentId = null,
    cameraMotion = 'stationary',
} = {}) {
    void totalSamples;
    void cameraMotion;
    return Object.freeze({
        historicalMode: 'none',
        cacheSpace: 'none',
        repaintOnCameraMotion: false,
        historicalVisibility: 'hidden',
        selectedMode: selectedAgentId ? 'recent-direct-overlay' : 'none',
        actionNeededMode: 'recent-direct-overlay',
    });
}

function createCameraMotionStats() {
    return Object.fromEntries(CAMERA_MOTION_MODES.map(mode => [mode, {
        frames: 0,
        drawTimeMs: 0,
        repaintCount: 0,
        repaintTimeMs: 0,
    }]));
}

// Shared trail vocabulary (plan 3.10 — one trail language). Both the
// persisted hour-trails below and the director's live replay trails in
// VillageDirectorOverlay draw through here: whole-texel dotted runs on the
// art grid (`dot`×`dot` texels every `step` texels of arc length, the dot
// phase carried across segments so the spacing never restarts), with alpha
// in TRAIL_ALPHA_STEPS whole steps by sample age — never an AA `stroke()`.
// Color semantics stay with the caller (phase palette vs status/team
// palette); `points` are world `{ x, y, ts }` in the caller's transform.
export const TRAIL_ALPHA_STEPS = 3;

// A snow or wet-sand footprint fades in the trail's whole steps, never a
// continuous ramp: its freshness (age × ground strength, 0..1) rounds up to
// one of TRAIL_ALPHA_STEPS levels, so a print holds its alpha, then drops a
// step. Zero (melted, dried or expired) stays zero.
export function footprintAlphaStep(fresh) {
    const value = Number(fresh);
    if (!(value > 0)) return 0;
    const level = Math.ceil(Math.min(1, value) * TRAIL_ALPHA_STEPS - 1e-9);
    return Math.max(1, level) / TRAIL_ALPHA_STEPS;
}

export function drawAgedTrailDots(ctx, points, {
    now = Date.now(),
    maxAgeMs = RETAIN_MS,
    baseAlpha = 0.18,
    dot = 1,
    step = 3,
    rgbForPoint = null,
} = {}) {
    if (!ctx || !Array.isArray(points) || points.length < 2 || !(baseAlpha > 0)) return;
    ctx.save();
    let travelled = 0;
    for (let i = 1; i < points.length; i++) {
        const previous = points[i - 1];
        const current = points[i];
        const x0 = Number(previous.x) || 0;
        const y0 = Number(previous.y) || 0;
        const x1 = Number(current.x) || 0;
        const y1 = Number(current.y) || 0;
        const length = Math.hypot(x1 - x0, y1 - y0);
        if (!(length > 0)) continue;
        const age = Math.max(0, now - (Number(current.ts) || now));
        const fresh = Math.max(0, 1 - age / maxAgeMs);
        const level = Math.max(1, Math.ceil(fresh * TRAIL_ALPHA_STEPS)) / TRAIL_ALPHA_STEPS;
        const color = rgbForPoint ? rgbForPoint(current, i) : '232, 224, 194';
        dottedCurve(ctx, x0, y0, (x0 + x1) / 2, (y0 + y1) / 2, x1, y1, {
            step,
            dot,
            color: `rgba(${color}, ${(level * baseAlpha).toFixed(3)})`,
            phase: -travelled,
            maxDots: 256,
        });
        travelled += length;
    }
    ctx.restore();
}

export class TrailRenderer {
    constructor({ store = null, world = null, sprites = null, motionScale = 1, surfaceAt = null } = {}) {
        this.store = store;
        this.world = world;
        this.sprites = sprites;
        this.motionScale = motionScale;
        this.surfaceAt = surfaceAt; // (worldX, worldY) => land material, 'sand', or 'wet-shore'
        this.footprints = [];
        this.snowBucket = 0;
        this.surfaceWetness = 0;
        this.samplesByAgent = new Map();
        this.pending = [];
        this._stored = new WeakSet(); // samples with a queued or written row
        this.cache = null;
        this.cacheKey = '';
        this.cacheBounds = null;
        this._lastCameraPose = null;
        this._lastCameraMotion = 'stationary';
        this.lastCaptureAt = 0;
        this.lastFlushAt = 0;
        this.lastRepaintAt = 0;
        this.lastPruneAt = 0;
        this.selectedAgentId = null;
        this.lease = null;
        this._loaded = false;
        this._paused = false;
        this._needsRepaint = true;
        this._totalSamples = 0;
        this._flushPromise = null;
        this._drainPromise = null;
        this._disposePromise = null;
        this._disposed = false;
        this._lifecycleGeneration = 0;
        this._stats = {
            capturedSamples: 0,
            hydratedSamples: 0,
            duplicateDrops: 0,
            malformedDrops: 0,
            pendingDrops: 0,
            compactedSamples: 0,
            prunedSamples: 0,
            pruneRuns: 0,
            repaintCount: 0,
            repaintTimeMs: 0,
            directDrawCount: 0,
            directDrawTimeMs: 0,
            cacheDrawCount: 0,
            cacheDrawTimeMs: 0,
            selectedOverlayDraws: 0,
            actionOverlayDraws: 0,
            highWaterSamples: 0,
            highWaterCachePixels: 0,
            oversizedCacheFallbacks: 0,
            cameraMotion: createCameraMotionStats(),
        };
        this._unsubscribers = [
            eventBus.on('agent:selected', (agent) => this.setSelectedAgent(agent?.id || null)),
            eventBus.on('agent:deselected', () => this.setSelectedAgent(null)),
        ];
    }

    setMotionScale(scale) {
        this.motionScale = scale === 0 ? 0 : 1;
        this._needsRepaint = true;
    }

    setSelectedAgent(agentId) {
        if (this.selectedAgentId === agentId) return;
        this.selectedAgentId = agentId;
    }

    async hydrate(now = Date.now()) {
        if (this._disposed || this._paused || !this.store || this._loaded) return;
        const generation = this._lifecycleGeneration;
        try {
            const records = await this.store.queryRange('trailSamples', {
                index: 'ts',
                lower: now - RETAIN_MS,
                upper: now,
                limit: MAX_TOTAL_SAMPLES,
                direction: 'prev',
            });
            if (this._disposed || this._paused || generation !== this._lifecycleGeneration) return;
            let hydrated = 0;
            for (const record of Array.isArray(records) ? records.slice().reverse() : []) {
                this._stored.add(record);
                if (this._addSample(record, false)) hydrated++;
            }
            this._stats.hydratedSamples += hydrated;
            this._enforceGlobalCap();
        } catch { /* empty trail on storage failures */ }
        if (this._disposed || this._paused || generation !== this._lifecycleGeneration) return;
        this._loaded = true;
        this._needsRepaint = true;
    }

    async update(agents, now = Date.now(), atmosphere = null) {
        if (this._disposed || this._paused) return;
        const generation = this._lifecycleGeneration;
        await this.hydrate(now);
        if (this._disposed || this._paused || generation !== this._lifecycleGeneration) return;
        const visible = pageIsVisible();
        if (!visible && this.lease) {
            this.releaseLease();
        }
        if (visible && !this.lease && this.store) {
            try {
                const lease = this.store.acquireCaptureLease();
                if (lease.acquired) this.lease = lease;
            } catch { /* read-only fallback */ }
        }
        if (this.lease && !this.lease.renew()) this.lease = null;

        this._updateFootprintWeather(atmosphere, now, visible && this.lease);
        if (visible && this.lease && now - this.lastCaptureAt >= CAPTURE_INTERVAL_MS) {
            this._capturePositions(agents, now, atmosphere, false);
        }
        const agentCount = agents?.size ?? agents?.length ?? 0;
        if (visible && this.lease && now - this.lastFlushAt >= trailPersistIntervalMs(agentCount)) {
            this._queueLatestSamples();
            await this.flush(now);
            if (this._disposed || this._paused || generation !== this._lifecycleGeneration) return;
        }
        this._pruneMemory(now);
    }

    /** Take one sample per agent now and store every one of them. */
    capture(agents, now = Date.now(), atmosphere = null) {
        if (this._disposed || this._paused) return;
        this._updateFootprintWeather(atmosphere, now, true);
        this._capturePositions(agents, now, atmosphere);
    }

    _updateFootprintWeather(atmosphere, now, persist) {
        const date = atmosphere?.effectiveDate;
        const ground = date instanceof Date && Number.isFinite(date.getTime())
            ? groundStateAt(date, groundOptionsFor(atmosphere)) : null;
        if (!ground && !Number.isFinite(atmosphere?.snowBucket) && !Number.isFinite(atmosphere?.surfaceWetness)) return;
        this.snowBucket = atmosphere?.snowBucket ?? snowBucketOf(ground?.snowCover);
        this.surfaceWetness = atmosphere?.surfaceWetness ?? Math.max(ground?.wetness || 0, liquidPrecipitation(atmosphere));
        // Clear impressions as the last snow melts or the sand finishes drying.
        if (!this.footprints.length) return;
        this.footprints = this.footprints.filter(print => {
            if (now - print.ts >= RETAIN_MS) return false;
            if (this._footprintStrength(print) > 0) return true;
            this._eraseFootprint(print, persist);
            return false;
        });
    }

    _footprintStrength(print) {
        if (print.footprint === 'snow') return Math.min(1, this.snowBucket / 2);
        if (print.footprint === 'wet-shore') {
            const at = tileToWorld(print.tileX, print.tileY);
            const surface = this.surfaceAt?.(at.x, at.y);
            if (surface === 'wet-shore') return 1;
            if (surface === 'water' || surface === 'shallow' || surface === 'deep') return 0;
        }
        return Math.min(1, this.surfaceWetness / 0.35);
    }

    _capturePositions(agents, now, atmosphere, persist = true) {
        this.lastCaptureAt = now;
        const list = agents?.values ? agents.values() : (agents || []);
        for (const agent of list) {
            const position = this._capturePosition(agent);
            if (!agent?.id || !position) continue;
            const tileX = Number(position.tileX);
            const tileY = Number(position.tileY);
            if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) continue;
            const sample = {
                id: trailSampleId(agent.id, now),
                agentId: agent.id,
                provider: agent.provider || '',
                model: agent.model || '',
                ts: now,
                tileX,
                tileY,
                dayProgress: Number(atmosphere?.dayProgress ?? 0),
                phase: atmosphere?.phase || this._phaseFromDate(now),
            };
            const sprite = this.sprites?.get?.(agent.id);
            if (this.motionScale && sprite?.moving && sprite._stepLength > 0 && !agent.isDeparted) {
                const surface = this.surfaceAt?.(sprite.x, sprite.y) ?? sprite.getTileType?.(tileX, tileY);
                if (surface !== 'shallow' && surface !== 'deep' && surface !== 'water') {
                    if (this.snowBucket >= 1) sample.footprint = 'snow';
                    else if (surface === 'wet-shore') sample.footprint = surface;
                    else if (surface === 'sand' && this.surfaceWetness >= 0.35) sample.footprint = 'sand';
                }
            }
            if (!this._addSample(sample, true)) continue;
            this._stats.capturedSamples++;
            if (persist && this.store) this._queueSample(this.samplesByAgent.get(String(agent.id)).at(-1));
        }
        this._enforceGlobalCap();
    }

    async flush(now = Date.now()) {
        this.lastFlushAt = now;
        if (this._flushPromise) {
            await this._flushPromise;
        }
        if (!this.pending.length || !this.store) return 0;
        const batch = this.pending.splice(0, this.pending.length);
        const store = this.store;
        const operation = Promise.resolve()
            .then(() => store.bulkPut('trailSamples', batch))
            .catch(() => 0);
        this._flushPromise = operation;
        try {
            return await operation;
        } finally {
            if (this._flushPromise === operation) this._flushPromise = null;
        }
    }

    drain(now = Date.now()) {
        if (this._drainPromise) return this._drainPromise;
        const drain = (async () => {
            let flushed = 0;
            while (this._flushPromise || (this.pending.length && this.store)) {
                if (this._flushPromise) await this._flushPromise;
                if (this.pending.length && this.store) flushed += Number(await this.flush(now)) || 0;
            }
            return flushed;
        })();
        const wrapped = drain.finally(() => {
            if (this._drainPromise === wrapped) this._drainPromise = null;
        });
        this._drainPromise = wrapped;
        return wrapped;
    }

    draw(ctx, camera, viewport, now = Date.now(), preserveTransform = false) {
        if (this._disposed || this._paused || !ctx || !camera || !viewport) return;
        const drawStartedAt = timerNow();
        const motionMode = classifyTrailCameraMotion(camera, this._lastCameraPose);
        const policy = resolveTrailRenderPolicy({
            totalSamples: this._totalSamples,
            selectedAgentId: this.selectedAgentId,
            cameraMotion: motionMode,
        });
        this._lastCameraMotion = motionMode;
        try {
            if (this.cache) this.releaseCache();
            // Ambient history is deliberately invisible. Only a short recent
            // route for selection or action-needed state survives, preventing
            // long-lived paths from webbing over the authored village.
            this._drawSemanticTrailOverlays(ctx, camera, now, preserveTransform);
        } finally {
            this._recordCameraMotionDraw(motionMode, drawStartedAt);
            this._lastCameraPose = cameraPose(camera);
        }
    }

    dispose() {
        if (this._disposePromise) return this._disposePromise;
        this._disposed = true;
        this._paused = true;
        this._lifecycleGeneration++;
        this.releaseLease();
        this._disposePromise = this.drain();
        for (const off of this._unsubscribers) off?.();
        this._unsubscribers = [];
        this.releaseCache();
        return this._disposePromise;
    }

    pause() {
        if (this._disposed) return;
        if (!this._paused) {
            this._paused = true;
            this._lifecycleGeneration++;
        }
        this.releaseLease();
        this.releaseCache();
    }

    resume() {
        if (this._disposed || !this._paused) return;
        this._paused = false;
        this._lifecycleGeneration++;
        this._needsRepaint = true;
    }

    releaseLease() {
        // The writer leaves with each agent's last known place queued.
        if (this.lease) this._queueLatestSamples();
        this.lease?.release?.();
        this.lease = null;
    }

    releaseCache() {
        releaseCanvasBackingStore(this.cache);
        this.cache = null;
        this.cacheKey = '';
        this.cacheBounds = null;
        this._needsRepaint = true;
    }

    getCanvasBudget() {
        return {
            volatilePixels: canvasPixelCount(this.cache),
            cacheKey: this.cacheKey,
            pendingSamples: this.pending.length,
            flushInFlight: this._flushPromise !== null,
            ...this.getDiagnostics(),
        };
    }

    getDiagnostics() {
        const cameraMotion = Object.fromEntries(Object.entries(this._stats.cameraMotion).map(([mode, stats]) => [
            mode,
            { ...stats },
        ]));
        return {
            ...this._stats,
            cameraMotion,
            totalSamples: this._totalSamples,
            agentsWithSamples: this.samplesByAgent.size,
            pendingSamples: this.pending.length,
            paused: this._paused,
            loaded: this._loaded,
            perAgentLimit: MAX_SAMPLES_PER_AGENT,
            globalLimit: MAX_TOTAL_SAMPLES,
            pendingLimit: MAX_PENDING_SAMPLES,
            renderPerAgentLimit: MAX_RENDER_SAMPLES_PER_AGENT,
            renderGlobalLimit: MAX_RENDER_SAMPLES_TOTAL,
            directRenderLimit: DIRECT_RENDER_SAMPLE_LIMIT,
            actionRenderLimit: MAX_ACTION_RENDER_SAMPLES,
            minimumDistanceTiles: MIN_SAMPLE_DISTANCE_TILES,
            cacheSpace: this.cache ? 'world' : 'none',
            cacheBounds: this.cacheBounds ? { ...this.cacheBounds } : null,
            cameraMotionMode: this._lastCameraMotion,
            renderPolicy: resolveTrailRenderPolicy({
                totalSamples: this._totalSamples,
                selectedAgentId: this.selectedAgentId,
                cameraMotion: this._lastCameraMotion,
            }),
        };
    }

    _addSample(sample, live) {
        const agentId = String(sample?.agentId || '');
        const ts = Number(sample?.ts);
        const tileX = Number(sample?.tileX);
        const tileY = Number(sample?.tileY);
        if (!agentId || !Number.isFinite(ts) || !Number.isFinite(tileX) || !Number.isFinite(tileY)) {
            this._stats.malformedDrops++;
            return false;
        }
        const normalized = sample.agentId === agentId
            && sample.ts === ts
            && sample.tileX === tileX
            && sample.tileY === tileY
            ? sample
            : { ...sample, agentId, ts, tileX, tileY };
        let list = this.samplesByAgent.get(agentId) || [];
        const last = list.at(-1);
        if (last) {
            const dx = tileX - last.tileX;
            const dy = tileY - last.tileY;
            const sameSurface = (normalized.surfaceId ?? null) === (last.surfaceId ?? null);
            if (sameSurface && (
                Math.floor(last.ts / 1000) === Math.floor(ts / 1000)
                || dx * dx + dy * dy < MIN_SAMPLE_DISTANCE_TILES * MIN_SAMPLE_DISTANCE_TILES
            )) {
                this._stats.duplicateDrops++;
                return false;
            }
        }
        if (['snow', 'sand', 'wet-shore'].includes(normalized.footprint)) {
            this.footprints.push(normalized);
            if (this.footprints.length > MAX_FOOTPRINTS) this._eraseFootprint(this.footprints.shift(), live);
        }
        list.push(normalized);
        this._totalSamples++;
        if (list.length > MAX_SAMPLES_PER_AGENT) {
            const target = Math.max(2, Math.floor(MAX_SAMPLES_PER_AGENT * COMPACT_TO_RATIO));
            const compacted = sampleListToLimit(list, target);
            this._recordCompaction(list.length - compacted.length);
            this._totalSamples -= list.length - compacted.length;
            list = compacted;
        }
        this.samplesByAgent.set(agentId, list);
        this._stats.highWaterSamples = Math.max(this._stats.highWaterSamples, this._totalSamples);
        this._needsRepaint = true;
        return true;
    }

    _eraseFootprint(sample, persist) {
        // Overwrite just the impression in the same trail row. Later snow or
        // rain must not bring it back when another tab restores the hour.
        // A print that never got a row has nothing to erase.
        delete sample.footprint;
        if (persist && this.store && this._stored.has(sample)) this._queueSample(sample);
    }

    _queueLatestSamples() {
        if (!this.store) return;
        for (const samples of this.samplesByAgent.values()) {
            const latest = samples.at(-1);
            if (latest && !this._stored.has(latest)) this._queueSample(latest);
        }
    }

    _queueSample(sample) {
        this._stored.add(sample);
        this.pending.push(sample);
        if (this.pending.length > MAX_PENDING_SAMPLES) {
            const excess = this.pending.length - MAX_PENDING_SAMPLES;
            this.pending.splice(0, excess);
            this._stats.pendingDrops += excess;
        }
    }

    _shouldRepaint(now) {
        if (!this.cache) return true;
        if (this.motionScale === 0) return this._needsRepaint;
        return this._needsRepaint && now - this.lastRepaintAt >= REPAINT_INTERVAL_MS;
    }

    _drawSemanticTrailOverlays(ctx, camera, now, preserveTransform = false) {
        let drewAny = false;
        ctx.save();
        if (!preserveTransform) camera.applyTransform?.(ctx);
        if (this.footprints.length) {
            const alpha = ctx.globalAlpha;
            for (const print of this.footprints) {
                const age = 1 - Math.max(0, now - print.ts) / RETAIN_MS;
                const strength = this._footprintStrength(print);
                if (age <= 0 || strength <= 0) continue;
                const at = tileToWorld(print.tileX, print.tileY);
                ctx.globalAlpha = alpha * 0.45 * footprintAlphaStep(age * strength);
                ctx.fillStyle = print.footprint === 'snow' ? ART_RAMPS.slate[1] : ART_RAMPS.dirt[0];
                ctx.fillRect(Math.round(at.x) - 1, Math.round(at.y) - 1, 1, 2);
                ctx.fillRect(Math.round(at.x) + 1, Math.round(at.y), 1, 2);
            }
            ctx.globalAlpha = alpha;
        }
        let actionOverlaysLeft = (this.world?.agents?.size || 0) >= CROWD_AGENTS ? MAX_CROWD_ACTION_OVERLAYS : Infinity;
        for (const [agentId, samples] of this.samplesByAgent) {
            if (samples.length < 2) continue;
            const importance = this._trailImportance(agentId);
            if (importance === 'ambient') continue;
            if (importance === 'action-needed' && this._agentStatus(agentId) !== AgentStatus.WAITING_ON_USER
                && --actionOverlaysLeft < 0) continue;
            const limit = importance === 'selected'
                ? MAX_SELECTED_RENDER_SAMPLES
                : MAX_ACTION_RENDER_SAMPLES;
            const renderSamples = samples.slice(-limit);
            this._drawTrailPoints(ctx, this._worldTrailPoints(renderSamples), now, importance);
            if (importance === 'selected') this._stats.selectedOverlayDraws++;
            else this._stats.actionOverlayDraws++;
            drewAny = true;
        }
        ctx.restore();
        return drewAny;
    }

    _trailImportance(agentId) {
        if (agentId === this.selectedAgentId) return 'selected';
        return isAttentionStatus(this._agentStatus(agentId)) ? 'action-needed' : 'ambient';
    }

    _agentStatus(agentId) {
        return String(this.world?.agents?.get?.(agentId)?.status || '').toLowerCase();
    }

    _worldTrailPoints(samples) {
        const points = [];
        for (const sample of samples) {
            const world = tileToWorld(sample.tileX, sample.tileY);
            points.push({ x: world.x, y: world.y, ts: sample.ts, phase: sample.phase });
        }
        return points;
    }

    // Trails are whole-texel dotted runs in world texels: the dot is one art
    // texel (zoom screen px) at every scale, so no importance widens it into
    // a sub-texel smear. Selection packs the dots closer instead.
    _drawTrailPoints(ctx, points, now, importance = 'ambient') {
        if (points.length < 2) return;
        const selected = importance === 'selected';
        const actionNeeded = importance === 'action-needed';
        drawAgedTrailDots(ctx, points, {
            now,
            maxAgeMs: RETAIN_MS,
            baseAlpha: selected ? 0.30 : actionNeeded ? 0.28 : 0,
            dot: 1,
            step: selected ? 2 : 3,
            rgbForPoint: (point) => PHASE_COLORS[point.phase] || PHASE_COLORS.afternoon,
        });
    }

    _pruneMemory(now, { force = false } = {}) {
        if (!force && now - this.lastPruneAt < PRUNE_INTERVAL_MS) return;
        this.lastPruneAt = now;
        this._stats.pruneRuns++;
        const cutoff = now - RETAIN_MS;
        for (const [agentId, samples] of this.samplesByAgent) {
            let firstKept = 0;
            while (firstKept < samples.length && samples[firstKept].ts < cutoff) firstKept++;
            if (firstKept === 0) continue;
            samples.splice(0, firstKept);
            this._totalSamples -= firstKept;
            this._stats.prunedSamples += firstKept;
            if (!samples.length) this.samplesByAgent.delete(agentId);
            this._needsRepaint = true;
        }
    }

    _capturePosition(agent) {
        if (!agent?.id) return null;
        const sprite = this.sprites?.get?.(agent.id);
        if (sprite) {
            const x = Number(sprite.x);
            const y = Number(sprite.y);
            if (Number.isFinite(x) && Number.isFinite(y)) return worldToTile(x, y);
            return null;
        }
        return agent.position || null;
    }

    _enforceGlobalCap() {
        if (this._totalSamples <= MAX_TOTAL_SAMPLES) return;
        const targetPerAgent = Math.max(
            2,
            Math.floor(MAX_TOTAL_SAMPLES * COMPACT_TO_RATIO / Math.max(1, this.samplesByAgent.size)),
        );
        for (const [agentId, samples] of this.samplesByAgent) {
            const minimum = this._minimumRetainedSamples(agentId);
            const target = Math.max(targetPerAgent, minimum);
            if (samples.length <= target) continue;
            const compacted = sampleListToLimit(samples, target, minimum > 2 ? minimum : 0);
            const removed = samples.length - compacted.length;
            this.samplesByAgent.set(agentId, compacted);
            this._totalSamples -= removed;
            this._recordCompaction(removed);
        }
        if (this._totalSamples > MAX_TOTAL_SAMPLES) {
            for (const [agentId, samples] of this.samplesByAgent) {
                if (this._totalSamples <= MAX_TOTAL_SAMPLES) break;
                const remove = Math.min(
                    samples.length - this._minimumRetainedSamples(agentId),
                    this._totalSamples - MAX_TOTAL_SAMPLES,
                );
                if (remove <= 0) continue;
                samples.splice(0, remove);
                this._totalSamples -= remove;
                this._recordCompaction(remove);
            }
        }
        if (this._totalSamples > MAX_TOTAL_SAMPLES) {
            // A singleton per departed ID otherwise defeats the global bound.
            // Evict the least recently seen historical route, never a live body
            // or the recent points needed by selected/action-needed overlays.
            const historical = [...this.samplesByAgent]
                .filter(([agentId]) => this._minimumRetainedSamples(agentId) === 1)
                .sort((a, b) => a[1].at(-1).ts - b[1].at(-1).ts);
            for (const [agentId, samples] of historical) {
                if (this._totalSamples <= MAX_TOTAL_SAMPLES) break;
                this.samplesByAgent.delete(agentId);
                this._totalSamples -= samples.length;
                this._recordCompaction(samples.length);
            }
        }
        this._needsRepaint = true;
    }

    _minimumRetainedSamples(agentId) {
        const importance = this._trailImportance(agentId);
        if (importance === 'selected') return MAX_SELECTED_RENDER_SAMPLES;
        if (importance === 'action-needed') return MAX_ACTION_RENDER_SAMPLES;
        if (this.world?.agents?.has?.(agentId) || this.sprites?.has?.(agentId)) return 2;
        return 1;
    }

    _recordCompaction(removed) {
        if (removed > 0) this._stats.compactedSamples += removed;
    }

    _recordCameraMotionDraw(motionMode, startedAt) {
        const elapsed = Math.max(0, timerNow() - startedAt);
        const bucket = this._stats.cameraMotion[motionMode] || this._stats.cameraMotion.stationary;
        bucket.frames++;
        bucket.drawTimeMs += elapsed;
    }

    _phaseFromDate(now) {
        const hour = new Date(now).getHours();
        if (hour < 6 || hour >= 21) return 'night';
        if (hour < 12) return 'morning';
        if (hour < 18) return 'afternoon';
        return 'dusk';
    }
}
