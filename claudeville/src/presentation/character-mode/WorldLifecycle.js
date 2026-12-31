import { eventBus } from '../../domain/events/DomainEvent.js';
import { getClientPerfMetrics } from '../shared/ClientPerfMetrics.js';
import { disposeAgentRosterState } from './AgentRosterController.js';
import { AgentSprite } from './AgentSprite.js';
import { canvasDpr, releaseCanvasBackingStore, releaseCanvasMap } from './CanvasBudget.js';
import { releaseCanvasPoolLights } from './CanvasPoolLights.js';
import { releasePoolReceiverMask } from './CanvasPoolMask.js';
import { releaseCanvasWaterLayers } from './CanvasWaterState.js';
import { releaseCouncilRingState } from './CouncilRing.js';
import { releaseOcclusionFrame } from './DrawablePass.js';
import { releaseEffectStamps } from './EffectStamps.js';
import { releaseEmitterCutsBacking } from './EmitterCuts.js';
import { admitFrame, createFramePacing, frameSleepMs, resetFramePacing, simulationStepMs } from './FramePacing.js';
import { getActiveMarkGovernor, setActiveMarkGovernor } from './MarkGovernor.js';
import { advanceMotionClock, virtualFramesFor } from './MotionClock.js';
import { releaseOuterOcean } from './OuterOcean.js';
import { releaseFrameShade } from './RakingLight.js';
import { releaseShadeField } from './ShadeField.js';
import { SpriteRenderer } from './SpriteRenderer.js';
import { releaseWorldFrameCaches } from './WorldFrameRenderer.js';

// #8 — cadence of harbor reconciliation while the World loop is stopped.
const HARBOR_SEMANTICS_IDLE_MS = 1000;
const WATER_FRAME_STEP = 0.03;
export const WORLD_FRAME_ERROR_REPORT_INTERVAL_MS = 5000;
export const WORLD_FRAME_MAX_CONSECUTIVE_FAILURES = 3;
const WORLD_FRAME_RETRY_INITIAL_MS = 1000;
const WORLD_FRAME_RETRY_MAX_MS = 8000;
const WORLD_RESUME_RETRY_DELAYS_MS = [1000, 2000, 4000];
// Keep the field through a quick return so midday shade is already in the first frame.
const SHADE_SUSPEND_GRACE_MS = 2000;
// A tab switch keeps the World's caches (the terrain above all: a re-bake can
// take seconds); only a tab hidden this long gives them back.
const HIDDEN_RELEASE_GRACE_MS = 5 * 60 * 1000;
// `frameId` while the loop sleeps between frames: a frame is still pending.
const FRAME_SLEEPING = -1;
const DEBUG_GLOBAL_OWNERS = new WeakMap();

// The renderer and backend share one generation and one pending frame. Keep
// these fields on the renderer so async completions see the current state.
export function initializeWorldLifecycle(renderer) {
    renderer._contextLost = false;
    renderer._disposed = false;
    renderer.running = false;
    renderer.frameId = null;
    renderer._frameSleepTimer = null;
    renderer._framePacing = createFramePacing();
    renderer.pacingMode = 'auto';

    renderer._worldModeActive = true;
    renderer._worldResourcesSuspended = false;
    renderer._worldResourceGeneration = 0;
    renderer._worldResumePromise = null;
    renderer._worldResumeGeneration = null;
    renderer._worldResumeFailures = 0;
    renderer._worldResumeRetryTimer = null;

    // 0.3 — the boot reveal waits for the opening pose (App._openWorld).
    renderer._firstFrameReason = 'boot-pending';
    renderer.presentGeneration = 0;
    renderer._worldSpritesDirty = false;
    // VB-4 — between pauseForVisibility and resumeFromVisibility the agent
    // handlers take the inactive branch: no frame would advance a walk.
    renderer._visibilityPaused = false;
    renderer._onModeChanged = null;
    renderer._debugGlobals = new Map();

    renderer._frameFailureStats = {
        total: 0,
        consecutive: 0,
        lastStage: null,
        lastMessage: null,
        lastAt: 0,
        lastReportedAt: -Infinity,
        byStage: {},
        paused: false,
    };
    renderer._frameFailureRecoveryTimer = null;
    renderer._frameFailureRetryMs = WORLD_FRAME_RETRY_INITIAL_MS;
    renderer._frameFailureEpisode = false;
}

export function startWorld(renderer, canvas) {
    if (renderer.initializeWorldBackend(canvas) === false) return false;
    // #8 — the harbor's semantics (reconcile + `harbor:updated`) stay
    // live while the World loop is stopped (Dashboard mode), so the
    // sidebar ledger and the Dashboard lane chips never freeze. While the
    // loop runs, `_update` reconciles and this timer does nothing.
    renderer._harborSemanticsTimer = typeof setInterval === 'function'
        ? setInterval(() => renderer._reconcileHarborWhileWorldStopped(), HARBOR_SEMANTICS_IDLE_MS)
        : null;

    renderer._initializeWorldScene(canvas);
    renderer._subscribeWorldEvents();
    renderer._bindWorldInput(canvas);
    renderer._onModeChanged = (mode) => renderer.setWorldModeActive(mode !== 'dashboard');
    renderer._unsubscribers.push(eventBus.on('mode:changed', renderer._onModeChanged));

    renderer._bindTheatreWhisper();
    renderer.running = true;
    renderer._startLoop();
    return true;
}

export function setWorldModeActive(renderer, active) {
    const nextActive = Boolean(active);
    if (renderer._worldModeActive === nextActive) {
        if (!nextActive) renderer._suspendWorldModeResources({ deferShade: true });
        else void renderer._beginWorldModeResume();
        return;
    }
    if (!nextActive) {
        renderer.setTheatreMode(false, true);
        renderer.setReadLock(false);
        renderer._clearCouncilFocus();
        renderer.inspectionGlass?.onBlur();
        renderer.inspectionGlass?.setArmed(false);
        eventBus.emit('world:glass-armed', false);
        renderer.postcardStudio?.close();
        renderer._closeFleetCard();
        renderer._closeQuotaLedgerCard();
    }
    renderer._worldModeActive = nextActive;
    renderer._lastFrameTime = performance.now();
    if (nextActive) {
        void renderer._beginWorldModeResume();
    } else {
        renderer._worldResourceGeneration++;
        renderer._stopLoop();
        renderer._suspendWorldModeResources({ deferShade: true });
    }
}

export function invalidateViewportCaches(renderer) {
    renderer._invalidateIdleFrame();
    releaseCanvasPoolLights(renderer);
    releaseCanvasMap(renderer.lightGradientCache);
    if (renderer.skyRenderer?.dispose) renderer.skyRenderer.dispose();
    else renderer.skyRenderer?.releaseCache?.();
    renderer.trailRenderer?.releaseCache?.();
}

function documentHidden() {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

// Benchmarks can pin focus or force the interactive cadence regardless of tab focus.
function unfocused(renderer) {
    return renderer.pacingMode !== 'focused' && renderer.pacingMode !== 'active'
        && typeof document !== 'undefined' && document.hasFocus?.() === false;
}

// Check both when arming the retry and when it fires. A tab can lose its
// context or leave World mode during the backoff.
function canResumeWorld(renderer) {
    return !renderer._disposed
        && renderer.running
        && renderer._worldModeActive
        && !renderer._contextLost
        && !documentHidden();
}

function canRecoverFrame(renderer) {
    return canResumeWorld(renderer) && !renderer._worldResourcesSuspended;
}

function cancelWorldResumeRetry(renderer) {
    clearTimeout(renderer._worldResumeRetryTimer);
    renderer._worldResumeRetryTimer = null;
}

export function resumeAfterFrameFailure(renderer) {
    if (!canRecoverFrame(renderer)) return false;
    renderer._resumeFrameFailures();
    renderer._invalidateIdleFrame();
    renderer._lastFrameTime = performance.now();
    renderer._startLoop();
    return renderer.frameId !== null;
}

export function destroyWorld(renderer) {
    if (renderer._disposed) return;
    renderer._disposed = true;
    renderer._biographyReadGeneration++;
    renderer._worldResourceGeneration++;
    renderer.running = false;
    renderer._stopLoop();
    renderer.disposeWorldBackend();
    detachWorldControls(renderer);
    clearWorldSnapshots(renderer);

    const alreadySuspended = renderer._worldResourcesSuspended;
    renderer._suspendWorldModeResources();
    if (alreadySuspended) renderer.releaseVolatileCaches();
    releaseEffectStamps();
    disposeWorldScene(renderer);
}

function detachWorldControls(renderer) {
    if (renderer.camera) {
        renderer.camera.detach();
    }
    renderer.cameraDirector?.dispose?.();
    renderer.cameraDirector = null;
    renderer._offscreenCueState?.dispose?.();
    renderer._unbindMotionPreference();
    for (const unsub of renderer._unsubscribers) {
        unsub();
    }
    renderer._unsubscribers = [];
    if (renderer._invalidateWorldInputRect) renderer._unbindWorldInput();
    if (renderer._chronicleChannelListener && renderer.chronicleStore?.channel?.removeEventListener) {
        renderer.chronicleStore.channel.removeEventListener('message', renderer._chronicleChannelListener);
    }
    renderer._chronicleChannelListener = null;
    renderer.setTheatreMode(false, true);
    renderer._clearCouncilFocus();
    renderer.setReadLock(false);
    renderer.postcardStudio?.destroy();
    renderer.retoldScrubber?.destroy();
    renderer._onModeChanged = null;
}

function clearWorldSnapshots(renderer) {
    renderer._sortedSprites = [];
    renderer._allSpritesSnapshot.length = 0;
    renderer._activeAgentsSnapshot.length = 0;
    renderer._completedDepartures.length = 0;
    renderer._visibleSortedSprites.length = 0;
    renderer._visibleSpriteCandidates.clear();
    renderer._overlayPrioritizedSprites.length = 0;
    renderer._overlayBubbleSprites.length = 0;
    renderer._overlayBubbleOrder.length = 0;
    renderer._overlayBubbleBaseRects.length = 0;
    if (renderer._thoughtSeated) renderer._thoughtSeated.length = 0;
    renderer._agentLabelHitRects.length = 0;
    renderer._overlayNameRects.length = 0;
    renderer._overlayNameGrid.buckets.clear();
    renderer._overlayClusterGrid.buckets.clear();
    renderer._spritesNeedSort = true;
}

function disposeWorldScene(renderer) {
    disposeAgentRosterState(renderer);
    renderer._workflowRibbons?.byAgentId?.clear?.();
    renderer._workflowRibbons?.byParentId?.clear?.();
    AgentSprite.releaseSharedCaches?.();
    renderer.compositor?.dispose?.();
    renderer.particleSystem.clear();
    renderer.buildingRenderer?.dispose?.();
    renderer.trailRenderer?.dispose?.();
    renderer.trailRenderer = null;
    renderer.agentEventStream?.dispose?.();
    renderer._unbindSquadNotice?.();
    renderer._unbindSquadNotice = null;
    renderer._unbindVerifiedOutcomes?.();
    renderer._unbindVerifiedOutcomes = null;
    releaseCouncilRingState(renderer.relationshipState);
    renderer.relationshipState?.dispose?.();
    if (renderer._harborSemanticsTimer) clearInterval(renderer._harborSemanticsTimer);
    renderer._harborSemanticsTimer = null;
    renderer.harborTraffic?.dispose?.();
    renderer.landmarkActivity?.dispose?.();
    renderer.chronicleMonuments?.dispose?.();
    if (renderer._deferredChronicleBanners) renderer._deferredChronicleBanners.length = 0;
    renderer.ritualConductor?.dispose?.();
    renderer.villageDirector?.dispose?.();
    if (getActiveMarkGovernor() === renderer.markGovernor) setActiveMarkGovernor(null);
    renderer._releaseFrameHealthHelper();
    renderer._releaseDebugGlobals();
    renderer.agentEventStream = null;
    renderer.relationshipState = null;
    renderer.ritualConductor = null;
    renderer.villageDirector = null;
    renderer.visitIntentManager?.dispose?.();
    renderer.visitTileAllocator?.dispose?.();
    renderer._pairBuckets.clear();
    renderer._pairIds.clear();
    renderer._pairIdentityRanks.clear();
    renderer._pairDuplicatePairs.clear();
    renderer._pairColumnPool.length = 0;
    renderer._pairBucketPool.length = 0;
    if (renderer._orcaPools) {
        renderer._orcaPools.agents.length = 0;
        renderer._orcaPools.obstacles.length = 0;
        renderer._orcaPools.seenSet.clear();
    }
    renderer.foliageRenderer?.clear?.();
    renderer._atmosphereEffectSpriteCache.clear();
    renderer.weatherRenderer?.dispose?.();
    renderer.atmosphereState?.dispose?.();
    // SeasonalAmbience holds no resources today; the optional chain keeps
    // the lifecycle hook in place if a dispose method lands.
    renderer.seasonalAmbience?.dispose?.();
    renderer._overlayDirtyTracker?.reset();
    renderer._routineSlotMemo = null;
    renderer.overlayCtx = null;
    renderer.overlayCanvas = null;
    renderer.fxCanvas = null;
}

// Visibility, context loss, volatile-cache release, mode suspension/resume,
// synchronous renderNow, and frame-loop coordination live here.
export const worldLifecycle = {
    _installDebugGlobal(name, value) {
        if (typeof window === 'undefined' || !name) return;
        if (!this._debugGlobals.has(name)) {
            this._debugGlobals.set(name, {
                hadOwn: Object.prototype.hasOwnProperty.call(window, name),
                previous: window[name],
                value,
            });
        } else {
            this._debugGlobals.get(name).value = value;
        }
        if (value && (typeof value === 'object' || typeof value === 'function')) {
            DEBUG_GLOBAL_OWNERS.set(value, this);
        }
        window[name] = value;
    },

    _installFrameHealthHelper() {
        if (typeof window === 'undefined') return;
        if (!this._frameHealthHelper) {
            this._frameHealthHelper = () => this.frameHealth();
        }
        const existing = window.__claudeVillePerf || {};
        if (existing.frameHealth === this._frameHealthHelper) return;
        window.__claudeVillePerf = {
            ...existing,
            frameHealth: this._frameHealthHelper,
        };
    },

    _releaseFrameHealthHelper() {
        if (typeof window === 'undefined') return;
        const perf = window.__claudeVillePerf;
        if (!perf || perf.frameHealth !== this._frameHealthHelper) return;
        delete perf.frameHealth;
    },

    _releaseDebugGlobals() {
        if (typeof window === 'undefined') {
            this._debugGlobals.clear();
            return;
        }
        for (const [name, entry] of this._debugGlobals) {
            if (window[name] !== entry.value) continue;
            const previousOwner = entry.previous && (typeof entry.previous === 'object' || typeof entry.previous === 'function')
                ? DEBUG_GLOBAL_OWNERS.get(entry.previous)
                : null;
            if (entry.hadOwn && (!previousOwner || previousOwner.running)) window[name] = entry.previous;
            else delete window[name];
        }
        this._debugGlobals.clear();
    },

    _startLoop(immediate = false) {
        if (
            !this.running
            || this._disposed
            || this.frameId !== null
            || !this._worldModeActive
            || this._worldResourcesSuspended
            || this._contextLost
            || this._frameFailureStats.paused
        ) return;
        if (documentHidden()) return;
        const nowMs = performance.now();
        const sleepMs = immediate ? 0 : frameSleepMs(this._framePacing, nowMs,
            this.pacingMode !== 'active' && this._ambientTick(nowMs), unfocused(this));
        if (sleepMs > 0) {
            this.frameId = FRAME_SLEEPING;
            this._frameSleepTimer = setTimeout(() => this._wakeLoop(false), sleepMs);
            return;
        }
        this.frameId = requestAnimationFrame(frameTime => this._loop(frameTime));
    },

    // Timers recheck the next deadline. Input and focus arm rAF immediately.
    _wakeLoop(immediate = true) {
        if (this.frameId !== FRAME_SLEEPING) return;
        clearTimeout(this._frameSleepTimer);
        this._frameSleepTimer = null;
        this.frameId = null;
        this._startLoop(immediate);
    },

    _stopLoop() {
        cancelWorldResumeRetry(this);
        this._cancelFrameFailureRecovery();
        if (this.frameId !== null) {
            if (this.frameId === FRAME_SLEEPING) clearTimeout(this._frameSleepTimer);
            else cancelAnimationFrame(this.frameId);
            this.frameId = null;
        }
        this._frameSleepTimer = null;
        resetFramePacing(this._framePacing);
        this._fpsFrames = 0;
        this._fpsWindowStart = null;
        eventBus.emit('fps:updated', null);
    },

    _loop(frameTime) {
        if (!this.running) return;
        this.frameId = null;
        if (!this._worldModeActive || this._contextLost) return;
        if (documentHidden()) return;
        // Held ticks only re-arm the loop. They leave simulation and telemetry alone.
        const tickMs = Number.isFinite(frameTime) ? frameTime : performance.now();
        const ambient = this.pacingMode !== 'active' && this._ambientTick(tickMs);
        if (!admitFrame(this._framePacing, tickMs, ambient, unfocused(this))) {
            this._startLoop();
            return;
        }
        let now = 0;
        let frameGapMs = 0;
        let perf = null;
        let updateToken = null;
        let renderToken = null;
        let stage = 'pacing';
        let updateMs = 0;
        let renderMs = 0;
        let updateStart = 0;
        let renderStart = 0;
        try {
            now = performance.now();
            updateStart = now;
            renderStart = now;
            frameGapMs = Number.isFinite(this._lastFrameTime) ? now - this._lastFrameTime : 0;
            const dt = simulationStepMs(this._framePacing, Number.isFinite(this._lastFrameTime) ? frameGapMs : 16);
            // Only uninterrupted rAF timestamps are display-interval samples,
            // and the ladder hears the paced interval (FP-5): never under the
            // 60 fps period, so a frame the cap held is not a missed frame.
            const presentIntervalMs = this._framePacing.intervalMs;
            if (this._lastFrameTime === this._lastLoopFrameTime && presentIntervalMs !== null) {
                this.gpuWorld?.notePresentInterval?.(presentIntervalMs);
                this.postFx?.notePresentInterval?.(presentIntervalMs);
            }
            this._settleAfterFrameGap(now); // VB-4: no parade after a long gap
            this._lastLoopFrameTime = now;
            this._lastFrameTime = now;
            stage = 'fallback-prep';
            if (this.shouldHoldFallbackFrame(now)) return;
            if (this._frameFailureStats.paused) return;
            stage = 'clock';
            advanceMotionClock(this._motionClock, dt, this.motionScale ?? 1);
            // Keep the film at real playback speed across a missed frame.
            // Scene motion still uses its short, clamped stride delta.
            if (this._worldFramePresented && this.replay && !this.retoldScrubber?.paused) {
                this.replay.advanceReplay((frameGapMs || dt) * (this.retoldScrubber?.speed || 1), this.motionScale <= 0);
                const clock = this.replay.replayClock;
                if (this.retoldScrubber && clock && clock.now !== this._scrubClockMs) {
                    this._scrubClockMs = clock.now;
                    this.retoldScrubber.update({ progress: clock.playhead / clock.duration, clockMs: clock.now });
                }
            }
            stage = 'idle';
            const skipIdlePaint = this._canSkipIdleFrame(Date.now());
            this.waterFrame = virtualFramesFor(this.motionTimeMs) * WATER_FRAME_STEP;
            perf = getClientPerfMetrics();
            stage = 'update';
            if (perf?.enabled) updateToken = perf.beginRenderStage('world-update');
            this._update(dt);
            const afterUpdate = performance.now();
            updateMs = afterUpdate - updateStart;
            if (updateToken) {
                perf.endRenderStage(updateToken);
                updateToken = null;
            }
            if (skipIdlePaint && !this._requiresFreshGpuOutput()) {
                stage = 'telemetry';
                this._recordFrameEnvelope(updateMs, 0, afterUpdate - updateStart, frameGapMs, null);
                if (this._performanceSamples) this._recordPerformanceSample(updateMs, 0, afterUpdate - updateStart);
                this._trackFps(now);
                this._recordFrameSuccess();
                return;
            }
            stage = 'render';
            renderStart = afterUpdate;
            if (perf?.enabled) renderToken = perf.beginRenderStage('world-render');
            // Stage B — a WebGPU world that finished compiling after a
            // WebGL2 mount takes over at this frame when it draws it; a
            // failed WebGPU world hands over to its WebGL2 fallback the same way.
            const worldSwap = this._beginWorldSwap();
            const allowTerrainArtifactWait = !this._worldFramePresented
                && this._worldResourceGeneration === 0
                && (this._firstFrameReason === 'boot' || this._firstFrameReason === 'boot-pending');
            const painted = this._renderWithFallback(dt, allowTerrainArtifactWait, worldSwap);
            const afterRender = performance.now();
            renderMs = afterRender - renderStart;
            if (painted !== false) {
                this._recordIdleRenderState();
                this.presentGeneration += 1;
                this._signalFirstFrame();
            }
            if (renderToken) {
                perf.endRenderStage(renderToken);
                renderToken = null;
            }
            this._recordFrameEnvelope(updateMs, renderMs, afterRender - updateStart, frameGapMs, null);
            if (this._performanceSamples) {
                this._recordPerformanceSample(updateMs, renderMs, afterRender - updateStart);
            }
            stage = 'telemetry';
            this._trackFps(now);
            this._recordFrameSuccess();
        } catch (error) {
            const failedAt = performance.now();
            if (stage === 'update') {
                updateMs = failedAt - updateStart;
            } else if (stage === 'render') {
                updateMs = renderStart - updateStart;
                renderMs = failedAt - renderStart;
            }
            this._reportFrameFailure(error, stage, now);
            this._recordFrameEnvelope(updateMs, renderMs, failedAt - updateStart, frameGapMs, stage);
        } finally {
            this._noteAmbientFrame();
            try {
                if (updateToken) perf?.endRenderStage?.(updateToken);
                if (renderToken) perf?.endRenderStage?.(renderToken);
            } catch (error) {
                this._reportFrameFailure(error, 'telemetry');
            } finally {
                this._startLoop();
            }
        }
    },

    _reportFrameFailure(error, stage, now = performance.now()) {
        const stats = this._frameFailureStats;
        const message = error instanceof Error ? error.message : String(error);
        const changed = stats.lastStage !== stage || stats.lastMessage !== message;
        stats.total++;
        stats.consecutive++;
        stats.lastStage = stage;
        stats.lastMessage = message;
        stats.lastAt = now;
        stats.byStage[stage] = (stats.byStage[stage] || 0) + 1;
        this._invalidateIdleFrame();
        if (stage === 'render') this._resetContextAfterFrameFailure();
        const tripped = !stats.paused && stats.consecutive >= WORLD_FRAME_MAX_CONSECUTIVE_FAILURES;
        if (tripped) {
            stats.paused = true;
            this._frameFailureEpisode = true;
            this._stopLoop();
            this._scheduleFrameFailureRecovery();
        }
        // A changing fault can report sooner, but never at frame rate.
        const reportIntervalMs = changed ? 1000 : WORLD_FRAME_ERROR_REPORT_INTERVAL_MS;
        if (!tripped && now - stats.lastReportedAt < reportIntervalMs) return;
        stats.lastReportedAt = now;
        const detail = {
            stage,
            message: stats.lastMessage,
            total: stats.total,
            consecutive: stats.consecutive,
            paused: stats.paused,
            retrying: this._frameFailureEpisode,
        };
        try { console.error(`[IsometricRenderer] ${stage} frame failed`, error); } catch (_) { /* no-op */ }
        try { eventBus.emit('world:frame-error', detail); } catch (_) { /* keep the frame loop alive */ }
    },

    _resumeFrameFailures() {
        this._cancelFrameFailureRecovery();
        this._frameFailureStats.paused = false;
        this._frameFailureStats.consecutive = 0;
    },

    _cancelFrameFailureRecovery() {
        if (this._frameFailureRecoveryTimer != null) {
            clearTimeout(this._frameFailureRecoveryTimer);
            this._frameFailureRecoveryTimer = null;
        }
    },

    _scheduleFrameFailureRecovery() {
        if (this._frameFailureRecoveryTimer !== null || !canRecoverFrame(this)) return;
        const generation = this._worldResourceGeneration;
        const delay = this._frameFailureRetryMs;
        this._frameFailureRetryMs = Math.min(WORLD_FRAME_RETRY_MAX_MS, delay * 2);
        this._frameFailureRecoveryTimer = setTimeout(() => {
            this._frameFailureRecoveryTimer = null;
            if (generation !== this._worldResourceGeneration) return;
            this.resumeAfterFrameFailure();
        }, delay);
    },

    _recordFrameSuccess() {
        const recovering = this._frameFailureEpisode;
        this._resumeFrameFailures();
        this._frameFailureRetryMs = WORLD_FRAME_RETRY_INITIAL_MS;
        this._frameFailureEpisode = false;
        if (recovering) eventBus.emit('world:frame-recovered', { total: this._frameFailureStats.total });
    },

    pauseForVisibility() {
        this.gpuWorld?.resetGpuDuty?.('visibility');
        this._visibilityPaused = true;
        this._worldResourceGeneration++;
        this._stopLoop();
        this.pauseBackendRecovery?.();
        if (this._worldResourcesSuspended) this.assets?.suspend?.();
        this.trailRenderer?.pause?.();
        // Nothing costly on hand (Dashboard, or no terrain yet): no grace.
        if (!this.terrainCache && !this._terrainResident && !this._terrainRestage && !this._shadeFieldState) {
            this.releaseVolatileCaches();
            return;
        }
        this._hiddenReleaseTimer ??= setTimeout(() => {
            this._hiddenReleaseTimer = null;
            if (this._visibilityPaused && !this._disposed) this.releaseVolatileCaches();
        }, HIDDEN_RELEASE_GRACE_MS);
    },

    resumeFromVisibility({ active = true } = {}) {
        this.gpuWorld?.resetGpuDuty?.('visibility');
        cancelHiddenRelease(this);
        this._visibilityPaused = false;
        this._worldModeActive = Boolean(active);
        this._lastFrameTime = performance.now();
        if (this._worldModeActive) {
            void this._beginWorldModeResume();
        } else {
            this._worldResourceGeneration++;
            this._stopLoop();
            this._suspendWorldModeResources();
        }
    },

    // A lost 2D World context. App reloads the page on a real GPU-process
    // crash (it blanks every accelerated canvas, module caches included);
    // this in-place path serves a crash App may not reload for
    // (`canvasFallback`: a second one within its window, which also drops the
    // GPU world for the Canvas world) and a synthetic loss. The loss only
    // stops the loop (resizing a DOM canvas to zero here would stop the
    // browser restoring it); the restore runs a Dashboard trip: drop every
    // World resource, rebuild them all.
    handleContextLost() {
        this._contextLost = true;
        this._surfacesPainted = false;
        this._worldResourceGeneration++;
        this._stopLoop();
        this.pauseBackendRecovery?.();
        this.releaseVolatileCaches();
    },

    handleContextRestored({ canvasFallback = false } = {}) {
        this._contextLost = false;
        this._resumeFrameFailures();
        this._lastFrameTime = performance.now();
        if (canvasFallback) {
            // Canvas can still be waiting for WebGPU when WebGL2 failed to
            // start. Cancel the compile or drop its already queued world.
            this._backendSessionNote = 'GPU process crashed twice in 2 min: Canvas world, no reload';
            this.releaseResolvedBackend();
            this._dropToCanvasWorld(this.worldBackendNotes?.webgpu ?? 'not probed');
        }
        if (!this._worldModeActive) return Promise.resolve(false);
        this._suspendWorldModeResources({ keepSurfaces: true });
        return this._beginWorldModeResume();
    },

    releaseVolatileCaches({ deferShade = false } = {}) {
        cancelHiddenRelease(this);
        if (deferShade && this._shadeFieldState?.ready) {
            this._shadeReleaseTimer ??= setTimeout(() => releaseWorldShade(this), SHADE_SUSPEND_GRACE_MS);
        } else {
            releaseWorldShade(this);
        }
        this._releaseTerrainArtifactWork();
        for (const pass of this._terrainBakePasses || []) pass.release?.();
        for (const entry of this._wallPaintCache?.values?.() || []) {
            releaseCanvasBackingStore(entry?.albedo);
            releaseCanvasBackingStore(entry?.surface);
        }
        this._wallPaintCache?.clear?.();
        releaseCanvasBackingStore(this.terrainCache);
        this.terrainCache = null;
        this._terrainResident = null;
        this.terrainCacheKey = '';
        this._cancelTerrainRestage();
        this.terrainCacheBounds = null;
        this.terrainCacheMeta = null;
        releaseCanvasPoolLights(this);
        releasePoolReceiverMask(this);
        releaseEmitterCutsBacking(this);
        releaseCanvasWaterLayers(this._canvasWater);
        releaseOuterOcean(this);
        releaseCanvasMap(this.lightGradientCache);
        this.lightFadeColorCache?.clear?.();
        this.lightColorRgbCache?.clear?.();
        releaseOcclusionFrame(this.sprites);
        releaseWorldFrameCaches(this);
        this._thoughtCrowns?.clear();
        this._attentionState = this._attentionLayout = null;
        if (this.skyRenderer?.dispose) this.skyRenderer.dispose();
        else this.skyRenderer?.releaseCache?.();
        this.propWinter?.release?.();
        this.buildingRenderer?.roofWeather?.release?.();
        (this.coastBake ?? this._coastBake)?.release?.();
        this.wildlifeRenderer?.releaseCache?.();
        this.trailRenderer?.pause?.();
        this.weatherRenderer?.dispose?.();
        // The water mask is a viewport-sized volatile surface like the rest of
        // this list; `fillWater` rebuilds it on the next frame. Without this it
        // survived context loss, which the lifecycle smoke reports as leaked
        // volatile pixels.
        this.postFxFeed?.dispose?.();
        releaseCanvasBackingStore(this._semanticGroundCanvas);
        this._semanticGroundCanvas = null;
        this._semanticGroundKey = null;
        // 0.2 — the ground-cue stamp atlas (and the pooled records that point
        // at it) rebuilds from the first painted cue after release.
        releaseCanvasBackingStore(this._groundCueRecorder?.atlas?.canvas);
        this._groundCueRecorder = null;
        this._groundCueRecords = null;
        releaseCanvasBackingStore(this._gpuAgentFrameAtlas);
        this._gpuAgentFrameAtlas = null;
        releaseCanvasBackingStore(this._gpuAgentMaterialAtlas);
        this._gpuAgentMaterialAtlas = null;
        releaseCanvasBackingStore(this._gpuAgentEmissiveAtlas);
        this._gpuAgentEmissiveAtlas = null;
        this._gpuAgentMaterialAtlasState = null;
        this._gpuAgentEmissiveAtlasState = null;
        this._gpuAgentAlbedoTextureUpdates = [];
        this._gpuAgentMaterialTextureUpdates = [];
        this._gpuAgentEmissiveTextureUpdates = [];
        this._gpuAgentFrameAtlasSignature = '';
        this._gpuAgentFrameAtlasRevision = 0;
        this._gpuAgentAtlasSlots?.clear?.();
        this._gpuAgentAtlasFreeSlots = null;
        this._gpuAgentAtlasFrameKeys?.clear?.();
        this._gpuAgentAtlasPoses?.clear?.();
        this._gpuAgentAtlasNextSlot = 0;
        this._gpuAgentAtlasRosterSignature = '';
        this._gpuAgentAtlasUpdatedAt = 0;
        for (const entry of this._gpuPackedMaterialSidecars?.values?.() || []) {
            releaseCanvasBackingStore(entry?.canvas);
        }
        this._gpuPackedMaterialSidecars?.clear?.();
        releaseCanvasBackingStore(this._gpuTerrainMaterialSidecar?.canvas);
        this._gpuTerrainMaterialSidecar = null;
    },

    // `keepSurfaces` (a context restore): the viewport canvases stay sized, so
    // the page's loading bands show through the cleared surfaces while the
    // resources rebuild, never a black 0x0 opaque canvas.
    _suspendWorldModeResources({ keepSurfaces = false, deferShade = false } = {}) {
        cancelWorldResumeRetry(this);
        this._cancelFrameFailureRecovery();
        this._cancelFallbackPrep();
        this._clearWorldSwap?.();
        // Always forward suspension so an in-flight decoded-asset reload is
        // aborted even when the renderer already released its own surfaces.
        this.assets?.suspend?.();
        if (this._worldResourcesSuspended) return;
        this.releaseVolatileCaches({ deferShade });
        for (const sprite of this.agentSprites.values()) sprite?.releaseRenderResources?.();
        AgentSprite.releaseSharedCaches?.();
        this.compositor?.releaseCache?.();
        this.foliageRenderer?.releaseCache?.();
        this.councilRibbon?.releaseCache?.();
        this._atmosphereEffectSpriteCache.clear();
        const staticSprites = new Set(
            this._staticPropDrawables.map(drawable => drawable?.payload?.sprite).filter(Boolean),
        );
        for (const sprite of staticSprites) sprite.releaseCache?.();
        this.postFxFeed?.dispose?.();
        this.postFx?.suspend?.();
        this.gpuWorld?.suspend?.();
        this._surfacesPainted = false;
        if (!keepSurfaces) {
            releaseCanvasBackingStore(this.fxCanvas);
            releaseCanvasBackingStore(this.canvas);
            // The UI surface is as volatile as the world backing store; keeping it
            // alive in Dashboard mode would retain a full-screen alpha canvas.
            releaseCanvasBackingStore(this.overlayCanvas);
        }
        this._worldResourcesSuspended = true;
    },

    _beginWorldModeResume(retry = 0) {
        if (!canResumeWorld(this)) return Promise.resolve(false);

        clearTimeout(this._shadeReleaseTimer);
        this._shadeReleaseTimer = null;
        const generation = this._worldResourceGeneration;
        if (this._worldResumePromise && this._worldResumeGeneration === generation) {
            return this._worldResumePromise;
        }
        if (this._worldResourcesSuspended) this._stopLoop();
        const operation = Promise.resolve()
            .then(() => this._resumeWorldModeResources(generation))
            .then((ready) => {
                if (!ready || generation !== this._worldResourceGeneration || !canResumeWorld(this)) return false;
                this._resumeFrameFailures();
                if (this._worldSpritesDirty) this._reconcileSpritesWithWorld();
                this.invalidateViewportCaches();
                this._startLoop();
                return this.frameId !== null;
            })
            .catch((err) => {
                if (
                    !this._disposed
                    && this._worldModeActive
                    && generation === this._worldResourceGeneration
                ) {
                    this._worldResumeFailures++;
                    console.error('[IsometricRenderer] World asset resume failed:', err);
                }
                return false;
            });
        const wrapped = operation.finally(() => {
            if (this._worldResumePromise === wrapped) {
                this._worldResumePromise = null;
                this._worldResumeGeneration = null;
            }
            if (generation !== this._worldResourceGeneration || this.frameId !== null || !canResumeWorld(this)) return;
            if (!this._worldResourcesSuspended) {
                this._startLoop();
                return;
            }
            // A rejected or unready asset load leaves no frame to drive recovery.
            // Only automatic retries consume this resume's backoff budget.
            if (retry >= WORLD_RESUME_RETRY_DELAYS_MS.length) return;
            this._worldResumeRetryTimer = setTimeout(() => {
                this._worldResumeRetryTimer = null;
                if (generation === this._worldResourceGeneration) void this._beginWorldModeResume(retry + 1);
            }, WORLD_RESUME_RETRY_DELAYS_MS[retry]);
        });
        this._worldResumePromise = wrapped;
        this._worldResumeGeneration = generation;
        return wrapped;
    },

    async _resumeWorldModeResources(generation = this._worldResourceGeneration) {
        if (this._disposed || !this.running || !this._worldModeActive) return false;
        if (!this._worldResourcesSuspended) {
            this.trailRenderer?.resume?.();
            if (!this.terrainCache && !this._terrainResident && this._terrainArtifactNeedsRead) {
                this._prepareTerrainArtifactRead();
                const prep = this._terrainArtifactPreparation;
                if (prep) {
                    let timer = null;
                    await Promise.race([
                        prep.then(() => (this._terrainArtifactRead ? this._terrainArtifactReadPromise : null)),
                        new Promise((resolve) => { timer = setTimeout(resolve, 250); }),
                    ]);
                    clearTimeout(timer);
                }
                if (
                    this._disposed
                    || !this.running
                    || !this._worldModeActive
                    || this._contextLost
                    || generation !== this._worldResourceGeneration
                ) return false;
            }
            return true;
        }
        if (this.assets?.resume) {
            const assetsReadyPromise = this.assets.resume();
            this._prepareTerrainArtifactRead();
            const assetsReady = await assetsReadyPromise;
            if (!assetsReady) return false;
        }
        if (
            this._disposed
            || !this.running
            || !this._worldModeActive
            || this._contextLost
            || generation !== this._worldResourceGeneration
        ) return false;
        if (!this._worldResourcesSuspended) return true;
        const width = Math.round(
            (this.canvas?._claudeVilleCssWidth || this.canvas?.clientWidth || 0)
            * (canvasDpr(this.canvas)),
        );
        const height = Math.round(
            (this.canvas?._claudeVilleCssHeight || this.canvas?.clientHeight || 0)
            * (canvasDpr(this.canvas)),
        );
        if (this.canvas && width > 0 && height > 0) {
            this.canvas.width = width;
            this.canvas.height = height;
            this.ctx = this.canvas.getContext('2d', { alpha: false });
            if (this.ctx) SpriteRenderer.disableSmoothing(this.ctx);
            this._resizeAuxiliaryBackingStores(width, height);
        }
        this.postFx?.resume?.();
        this.gpuWorld?.resume?.();
        for (const sprite of this.agentSprites.values()) {
            sprite.setGpuWorldEnabled?.(this.gpuWorld?.isActive?.() === true);
        }
        this.trailRenderer?.resume?.();
        this._worldResourcesSuspended = false;
        this.camera?.onViewportResize?.();
        return true;
    },

    // 0.3 (b) — draw one frame synchronously, outside the loop. The resize
    // closure calls it after reallocating the canvases (which clears them), so
    // a cleared backing store never presents. Nothing draws before the loop's
    // first frame (which runs the first update), nor while the World is still
    // covered and its terrain is not on hand: no cleared canvas can show then,
    // and drawing would finish the loop's sliced cold bake in this one task.
    // Returns whether it drew.
    // A failed WebGPU world's pending fallback resolves here and the frame
    // draws on it, never on the failed world's Canvas stand-in.
    renderNow() {
        // The caller may have cleared the canvases; only a new frame counts.
        this._surfacesPainted = false;
        if (
            !this.running
            || this._disposed
            || !this._worldModeActive
            || this._worldResourcesSuspended
            || this._visibilityPaused
            || this._contextLost
            || this._frameFailureStats.paused
            || !this.camera
            || !this._lastAtmosphere
            || (this._firstFrameReason && !this.terrainCache && !this._terrainResident)
        ) return false;
        if (documentHidden()) return false;
        const previousFreshOutput = this._forceFreshGpuOutput;
        this._forceFreshGpuOutput = true;
        try {
            if (!this._fallbackPrep && !this._worldSwap && this.worldRendererMode === 'webgpu' && this.gpuWorld?.failure) {
                this._fallBackFromWebGpu({ inFrame: true });
            } else {
                this._stepFallbackPrep({ now: true });
            }
            const swap = this._worldSwap?.fallback ? this._beginWorldSwap() : null;
            const painted = this._renderWithFallback(0, false, swap);
            if (painted === false || this.gpuWorld?.lastFrameHeld) {
                this._recordFrameSuccess();
                return false;
            }
            this._recordIdleRenderState();
            this.presentGeneration += 1;
            this._signalFirstFrame();
            this._recordFrameSuccess();
        } catch (error) {
            this._reportFrameFailure(error, 'render');
            return false;
        } finally {
            this._forceFreshGpuOutput = previousFreshOutput;
        }
        return true;
    },

    _requiresFreshGpuOutput() {
        return Boolean(
            this._requiresExactGpuOutput()
            || this._idleFrameDirty
            || this.gpuWorld?.hasPendingGpuQueries?.()
        );
    },

    // Someone reads or freezes this frame, or it is the first one back after a
    // failure: no pass may come from a cache.
    _requiresExactGpuOutput() {
        return Boolean(
            this._forceFreshGpuOutput
            || this._frameFailureEpisode
            || this._firstFrameReason
            || this._revealSnapshotPending
            || this._worldSwap
            || this._contextLost
            || this.gpuWorld?._readbackPending
        );
    },

    _pendingIdleResourceWork() {
        const assets = this.assets;
        const pending = Boolean(
            this._worldResumePromise
            || this._chronicleUpdatePromise
            || assets?._loadPromise
            || assets?._materialLoadPromise
            || assets?._characterLoads?.size
            || assets?._derivedArtQueue?.size
            || this.foliageRenderer?.hasPendingWork?.()
            || this.buildingRenderer?.roofWeather?.hasPendingWork
            || this.gpuWorld?.hasPendingGpuQueries?.()
            || this._firstFrameReason
            || this._revealSnapshotPending
        );
        if (pending) {
            this._idleResourceWorkObserved = true;
            return true;
        }
        // Resource completion can change drawable pixels without a domain
        // event. Force exactly one post-completion frame before becoming idle.
        if (this._idleResourceWorkObserved) {
            this._idleResourceWorkObserved = false;
            return true;
        }
        return false;
    },

    _resetContextAfterFrameFailure() {
        // A painter can throw with saves and a clip still on either canvas.
        for (const ctx of [this.ctx, this.overlayCtx]) {
            if (!ctx) continue;
            try {
                if (typeof ctx.reset === 'function') ctx.reset();
                else if (ctx.canvas) ctx.canvas.width = ctx.canvas.width;
                if (ctx === this.overlayCtx) this._resetScreenTransform(ctx);
            } catch { /* context recovery is best-effort */ }
        }
    },
};

function cancelHiddenRelease(renderer) {
    clearTimeout(renderer._hiddenReleaseTimer);
    renderer._hiddenReleaseTimer = null;
}

function releaseWorldShade(renderer) {
    clearTimeout(renderer._shadeReleaseTimer);
    renderer._shadeReleaseTimer = null;
    releaseFrameShade(renderer);
    releaseShadeField(renderer);
}
