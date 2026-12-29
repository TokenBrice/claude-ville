import { eventBus } from '../../domain/events/DomainEvent.js';
import { getClientPerfMetrics } from '../shared/ClientPerfMetrics.js';
import { AgentSprite } from './AgentSprite.js';
import { releaseCanvasBackingStore, releaseCanvasMap } from './CanvasBudget.js';
import { releaseCouncilRingState } from './CouncilRing.js';
import { releaseEffectStamps } from './EffectStamps.js';
import { admitFrame, createFramePacing, frameSleepMs, resetFramePacing } from './FramePacing.js';
import { getActiveMarkGovernor, setActiveMarkGovernor } from './MarkGovernor.js';
import { advanceMotionClock, virtualFramesFor } from './MotionClock.js';

// #8 — cadence of harbor reconciliation while the World loop is stopped.
const HARBOR_SEMANTICS_IDLE_MS = 1000;
const WATER_FRAME_STEP = 0.03;
export const WORLD_FRAME_ERROR_REPORT_INTERVAL_MS = 5000;
export const WORLD_FRAME_MAX_CONSECUTIVE_FAILURES = 3;
const WORLD_FRAME_RETRY_INITIAL_MS = 1000;
const WORLD_FRAME_RETRY_MAX_MS = 8000;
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

    renderer._worldModeActive = true;
    renderer._worldResourcesSuspended = false;
    renderer._worldResourceGeneration = 0;
    renderer._worldResumePromise = null;
    renderer._worldResumeGeneration = null;
    renderer._worldResumeFailures = 0;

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
    releaseCanvasBackingStore(renderer.atmosphereVignetteCache);
    renderer.atmosphereVignetteCache = null;
    renderer.atmosphereVignetteCacheKey = '';
    releaseCanvasBackingStore(renderer._fastVignetteStamp);
    renderer._fastVignetteStamp = null;
    renderer._fastVignetteStampKey = '';
    releaseCanvasBackingStore(renderer._poolLayer);
    releaseCanvasBackingStore(renderer._poolShadeLayer);
    renderer._poolLayer = null;
    renderer._poolShadeLayer = null;
    renderer._poolLayerRect = null;
    releaseCanvasMap(renderer.lightGradientCache);
    if (renderer.skyRenderer?.dispose) renderer.skyRenderer.dispose();
    else renderer.skyRenderer?.releaseCache?.();
    renderer.trailRenderer?.releaseCache?.();
}

function documentHidden() {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

// Check both when arming the retry and when it fires. A tab can lose its
// context or leave World mode during the backoff.
function canRecoverFrame(renderer) {
    return !renderer._disposed
        && renderer.running
        && renderer._worldModeActive
        && !renderer._worldResourcesSuspended
        && !renderer._contextLost
        && !documentHidden();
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
    renderer.chronicler?.destroy?.();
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
    renderer.agentSprites.clear();
    renderer._nicknames.clear();
    renderer._patinaByIdentity?.clear?.();
    renderer._benchClaimsByIdentity?.clear?.();
    renderer._benchPatinaBySeat?.clear?.();
    renderer._restSeatBackProps?.clear?.();
    renderer._seatedSeatByAgent?.clear?.();
    renderer._allyNodCooldowns?.clear?.();
    renderer._occupancySummary = null;
    renderer._cairnScratch = null;
    renderer._childTrimById?.clear?.();
    renderer._workflowRibbons?.byAgentId?.clear?.();
    renderer._workflowRibbons?.byParentId?.clear?.();
    AgentSprite.releaseSharedCaches?.();
    renderer.compositor?.dispose?.();
    renderer.gateTransits.clear();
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
    renderer.overlayCtx = null;
    renderer.overlayCanvas = null;
    renderer.fxCanvas = null;
}

// The backend owns visibility and context changes, surface allocation and
// renderNow. These hooks coordinate its pauses and resumes with the frame loop.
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

    _startLoop() {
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
        const sleepMs = frameSleepMs(this._framePacing, nowMs, this._ambientTick(nowMs));
        if (sleepMs > 0) {
            this.frameId = FRAME_SLEEPING;
            this._frameSleepTimer = setTimeout(() => this._wakeLoop(), sleepMs);
            return;
        }
        this.frameId = requestAnimationFrame(frameTime => this._loop(frameTime));
    },

    // The sleep between frames is over, or input arrived during it.
    _wakeLoop() {
        if (this.frameId !== FRAME_SLEEPING) return;
        clearTimeout(this._frameSleepTimer);
        this.frameId = null;
        this._startLoop();
    },

    _stopLoop() {
        this._cancelFrameFailureRecovery();
        if (this.frameId !== null) {
            if (this.frameId === FRAME_SLEEPING) clearTimeout(this._frameSleepTimer);
            else cancelAnimationFrame(this.frameId);
            this.frameId = null;
        }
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
        // FP-1a: at most 60 fps on every backend (FP-1b: 30 for an ambient-only
        // frame). A tick the cap holds only re-arms rAF: no update, clock,
        // envelope or FPS sample.
        const tickMs = Number.isFinite(frameTime) ? frameTime : performance.now();
        if (!admitFrame(this._framePacing, tickMs, this._ambientTick(tickMs))) {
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
            const dt = this._lastFrameTime ? Math.min(50, now - this._lastFrameTime) : 16;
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
};
