import { World } from '../domain/entities/World.js';
import { Building } from '../domain/entities/Building.js';
import { BUILDING_DEFS } from '../config/buildings.js';
import { BUILDING_EVENTS, createUsagePublisher, eventBus } from '../domain/events/DomainEvent.js';
import { QUOTA_THROTTLE_RATIO } from '../config/constants.js';
import { i18n } from '../config/i18n.js';
import { STATUS_VISUALS, STATUS_CSS_VARS } from '../config/theme.js';

import { ClaudeDataSource } from '../infrastructure/ClaudeDataSource.js';
import { WebSocketClient } from '../infrastructure/WebSocketClient.js';
import { ChronicleStore } from '../infrastructure/ChronicleStore.js';

import {
    VillagePhase,
    LinkState,
    ProviderHealth,
    initialVillageState,
    reduceVillageState,
} from '../application/VillageState.js';
import { AgentManager, countAgentSessions } from '../application/AgentManager.js';
import { ModeManager } from '../application/ModeManager.js';
import { SessionWatcher } from '../application/SessionWatcher.js';
import { NotificationService } from '../application/NotificationService.js';
import { AttentionService } from '../application/AttentionService.js';
import { ChronicleLog } from '../application/ChronicleLog.js';
import { SpendLedger } from '../application/SpendLedger.js';
import { AuroraGate } from '../application/AuroraGate.js';
import { AgentBiographyService } from '../application/AgentBiographyService.js';
import { MoodService } from '../application/MoodService.js';
import { RelationshipAffinityService } from '../application/RelationshipAffinityService.js';

import { TopBar } from './shared/TopBar.js';
import { DashboardObservers } from './dashboard-mode/DashboardObservers.js';
import { isStripProfile } from './shared/ProfileMode.js';
import { Sidebar } from './shared/Sidebar.js';
import { Toast } from './shared/Toast.js';
import { Modal } from './shared/Modal.js';
import { DisposerRegistry } from './shared/DisposerRegistry.js';
import { emitAgentSelected, emitAgentDeselected, resetAgentSelection } from './shared/AgentSelection.js';
import { installRepoColors, uninstallRepoColors } from './shared/RepoColor.js';
import { installVerifiedOutcomeMemory, uninstallVerifiedOutcomeMemory } from './character-mode/ActionVocabulary.js';
import { sessionDetailsService } from './shared/SessionDetailsService.js';
import { ClientPerfMetrics } from './shared/ClientPerfMetrics.js';
import { getModelVisualIdentity } from './shared/ModelVisualIdentity.js';
import { browserStorage } from './shared/DisplaySettings.js';

import { AssetManager } from './character-mode/AssetManager.js';
import { Compositor } from './character-mode/Compositor.js';
import { precipitationIsFrozen } from './character-mode/GroundState.js';
import { setRestSeatVisualBeat } from './character-mode/RestSeats.js';
import { createLiveAtmosphereSnapshot } from './character-mode/AtmosphereState.js';
import { solarDayFor } from '../domain/services/SolarClock.js';

import { bootFailureCode, createVillageBootSurfaces } from './VillageBootSurfaces.js';
import {
    bindGlobalKeyboardNavigation,
    frameAttention,
    initCameraModeControl,
    initReadControl,
    initWorldDock,
    mountWorldTools,
    openWorld,
    resetRetoldHarbor,
} from './WorldShellControls.js';
import {
    bindWorldCanvasHost,
    initWorldFrameRecovery,
    initWorldReveal,
    installPerfDebugHelpers,
} from './WorldCanvasHost.js';

export function chronicleSkyCode(snap) {
    const wx = snap?.weather;
    if (!wx) return null;
    return {
        cloud: Math.round(Math.max(0, Math.min(1, Number(wx.cloudCover) || 0)) * 3),
        rain: wx.type === 'rain' || wx.type === 'storm' ? (wx.type === 'storm' ? 2 : 1) : 0,
        snow: precipitationIsFrozen(snap.effectiveDate?.getMonth(), wx) ? 1 : 0,
        moon: Math.round(Math.max(0, Math.min(1, Number(snap.sky?.moon?.phase?.illumination ?? snap.sky?.moon?.illumination ?? 0))) * 3),
    };
}

const LIFECYCLE_DRAIN_TIMEOUT_MS = 2000;
const INITIAL_WEBSOCKET_TIMEOUT_MS = 2500;
// Matches AssetManager's shortest character retry backoff.
const CHARACTER_REQUEST_RETRY_MS = 5_000;
const FEATURE_STYLES = Object.freeze({
    activity: 'css/activity-panel.css',
    dashboard: 'css/dashboard.css',
    modal: 'css/modal.css',
});

export class App {
    constructor() {
        this.world = null;
        this.dataSource = null;
        this.wsClient = null;
        this.agentManager = null;
        this.modeManager = null;
        this.sessionWatcher = null;
        this.notificationService = null;
        this.attentionService = null;
        this.chronicleLog = null;
        this.chroniclePanel = null;
        this.spendLedger = null;
        this.topBar = null;
        this.sidebar = null;
        this.stripProfile = isStripProfile();
        this.toast = null;
        this.modal = null;
        this.renderer = null;
        this.dashboardRenderer = null;
        this._dashboardObservers = null;
        this._modeIntent = 0;
        this.activityPanel = null;
        this.assets = null;
        this.chronicleStore = null;
        this.auroraGate = null;
        this.biographyService = null;
        this.moodService = null;
        this.affinityService = null;
        this.agentSimulator = null;
        this.simMode = false;
        this.latestUsage = null;
        this._publishUsage = createUsagePublisher();
        this._chroniclePruneInterval = null;
        this._chroniclePruneState = { promise: null };
        this._chronicleTasks = new Set();
        this._loomMiniatureResolver = null;
        this._worldCanvasHost = null;
        this._resizeWorldCanvas = null;
        this._loadRendererRetryHandle = null;
        this._loadRendererRetryScheduled = false;
        this._centerCameraHandle = null;
        this._locateFrame = null;
        this._stripAttentionId = null;
        this._worldReveal = null;
        this._worldFrameRecoveryDispose = null;
        this._perfDebugDispose = null;
        this._bootSurfaces = null;
        this._readControlCleanup = null;
        this._cameraModeCleanup = null;
        this._worldDockCleanup = null;
        this._globalKeydownDispose = null;
        this._eventUnsubscribers = [];
        this._onPageHide = null;
        this._bootPromise = null;
        this._bootController = null;
        this._providerController = null;
        this._destroyPromise = null;
        this._cleanupPromise = null;
        this._bootState = 'idle';
        this._destroyed = false;
        this._chronicleSignalsBound = false;
        this._agentFollowBound = false;
        this._deepLinkBound = false;
        this.villageState = initialVillageState();
        this._villageBound = false;
        this._wsSnapshotGeneration = 0;
        this._foundationReady = false;
        this._surfaceRenderQueued = false;
        this._usageRequested = false;
        this._retryPromise = null;
        this._rendererLoadPromise = null;
        this._rendererModulePromise = null;
        this._yamlParserPromise = null;
        this._dashboardModulePromise = null;
        this._dashboardLoadPromise = null;
        this._activityPanelLoadPromise = null;
        this._chroniclePanelLoadPromise = null;
        this._stylesheetPromises = new Map();
        this._onDashboardIntent = null;
        this._onDeferredModalIntent = null;
        this._onGlobalKeydown = null;
        this._deferredActivityBound = false;
        this._characterAssetsBound = false;
    }

    boot() {
        if (this._bootPromise) return this._bootPromise;
        if (this._bootState !== 'idle') return Promise.resolve(null);
        this._destroyed = false;
        this._bootState = 'booting';
        this._bootController = new AbortController();
        this._bindPageExit();
        // The module-level registries live as long as a booted app; an
        // earlier app's teardown uninstalled them.
        installRepoColors();
        installVerifiedOutcomeMemory();
        this._ownsModuleRegistries = true;
        this._bootPromise = this._bootOnce();
        return this._bootPromise;
    }

    async _bootOnce() {
        try {
            console.log('[App] ClaudeVille boot started...');

            // 0. Stamp --cv-status-* from STATUS_VISUALS so CSS and canvas can
            // never fork (plan 1.1); reset.css holds identical fallbacks.
            if (this.stripProfile) {
                document.querySelector?.('meta[name="theme-color"]')?.setAttribute('content', '#140e0a');
            }
            this._stampStatusCssVars();
            this._ensureBootStatus();
            this._renderVillageSurfaces();
            await new Promise((resolve) => requestAnimationFrame(resolve));
            if (this._destroyed) return null;

            const params = new URLSearchParams(location.search);
            const retold = params.has('retold');
            this._dispatchVillage({ type: 'sync-start', retold });
            this._advanceFromStarting();

            const simMode = retold || params.get('sim') === '1';
            this.simMode = simMode;
            this._bootFoundation();
            this._bindVillageObservations();
            if (simMode && !this.agentSimulator) {
                const mod = await import('./character-mode/__simfixture__/AgentSimulator.js');
                if (this._destroyed) return null;
                const recordedDay = retold
                    ? await (await import('../application/ChronicleScenario.js')).loadChronicleScenario(params.get('retold'), solarDayFor)
                    : null;
                const scenario = retold
                    ? null
                    : await mod.loadAuthoredScenario(params.get('scenario') || params.get('simScenario'));
                if (this._destroyed) return null;
                if (retold && !recordedDay) {
                    this._dispatchVillage({ type: 'no-recorded-samples' });
                    this._bootState = 'ready';
                    return this;
                }
                this.retoldDay = recordedDay;
                this.agentSimulator = new mod.default({
                    world: this.world,
                    recordedDay, timelapse: params.get('timelapse') === '1',
                    onRewind: () => this.renderer?.harborTraffic?.reset?.(),
                    // A frozen cast must be seeded before any real-time tool changes.
                    scenario: scenario && params.get('simInitial') === '1' ? { ...scenario, timeline: [] } : scenario,
                });
                this.agentSimulator.start();
            }

            const signal = this._bootController?.signal;

            // 5. Start the independent boot work together. Character image
            // loading joins only after the initial snapshot tells us which
            // profiles are actually resident; parser/module/network discovery
            // does not need to wait for that data dependency.
            if (!this.assets) this.assets = new AssetManager({ useStripGroups: true });
            const assetMetadataPromise = this.assets.prepareMetadata({ signal, parser: this._loadYamlParser() });
            // Observe failures immediately while the snapshot is still pending.
            assetMetadataPromise.catch(() => {});
            const rendererModulePromise = this._getRendererModule();
            // Fetch the most-recent terrain candidate while sprite assets load;
            // the first frame validates its key against settled season/snow.
            this._terrainArtifactBoot ||= import('./character-mode/TerrainArtifactStore.js').then(({ TerrainArtifactStore }) => {
                const store = new TerrainArtifactStore();
                return { store, prefetched: store.prefetchLatest() };
            }).catch(() => null);
            // Stage B — the default WebGPU world (adapter, device, pipelines)
            // resolves beside the asset fetch; `_loadRenderer` takes it over.
            rendererModulePromise
                .then(({ IsometricRenderer }) => {
                    if (this._destroyed || signal?.aborted) return;
                    IsometricRenderer?.prewarmBackend?.(window.location.search);
                    signal?.addEventListener('abort', () => IsometricRenderer?.releasePrewarmedBackend?.(), { once: true });
                })
                .catch(() => {});
            if (!this.stripProfile) {
                this._startDashboardObservers();
                // The first switch can retry a failed preload.
                void this._preloadDashboard().catch(() => {});
            }
            const renderParams = new URLSearchParams(location.search);
            const materialWorldRequested = renderParams.get('renderer') !== 'canvas'
                && renderParams.get('postfx') !== '0';
            let assetsReady = null;
            const beginResidentAssets = (snapshotResult) => {
                if (assetsReady || this._destroyed || signal?.aborted) return;
                if (snapshotResult?.source === 'websocket' && !simMode && !this.sessionWatcher) {
                    this.sessionWatcher = new SessionWatcher(
                        this.agentManager, this.wsClient, this.dataSource, { publishUsage: this._publishUsage },
                    );
                    this.sessionWatcher.start();
                }
                const snapshotKnown = snapshotResult?.ok === true;
                assetsReady = assetMetadataPromise.then(() => {
                    const characterIds = snapshotKnown
                        ? this._residentCharacterIds()
                        : null;
                    if (this._destroyed || signal?.aborted) return false;
                    const ready = this.assets.load({ signal, characterIds, materialAssets: materialWorldRequested });
                    // load() starts the decode generation. Overlap seasonal art
                    // with base decode and terrain prefetch without gating boot.
                    void import('./character-mode/SeasonalAmbience.js').then(({ seasonTokenForMonth }) => {
                        if (this._destroyed || signal?.aborted) return;
                        const date = new Date(this.agentSimulator?.replayClock?.now ?? Date.now());
                        const season = seasonTokenForMonth(date.getMonth());
                        if (season === 'autumn' || season === 'winter') {
                            return this.assets.requestSeasonalAssets?.(season, { signal });
                        }
                    }).catch(() => {});
                    // From this point onward the manager has either a known
                    // narrowed set or the legacy all-character policy.
                    this._bindCharacterAssetRequests();
                    return ready;
                });
                // Boot may still be waiting for the source that started this load.
                assetsReady.catch(() => {});
            };
            const sourceResult = await this._syncVillageSources({
                signal,
                onSnapshot: beginResidentAssets,
            });
            if (!assetsReady) beginResidentAssets({ ok: sourceResult?.snapshotKnown === true });
            if (this._destroyed) return null;

            // A normal WebSocket init already includes usage. REST usage is a
            // fallback only, so the same payload is not transferred and parsed
            // twice during a healthy boot.
            if (!simMode && sourceResult?.source !== 'websocket' && !this._usageRequested && this.dataSource) {
                this._usageRequested = true;
                this.dataSource.getUsage({ signal }).then(usage => {
                    if (this._destroyed || signal?.aborted || this.villageState.source === 'websocket') return;
                    if (usage) this._publishUsage(usage);
                }).catch((err) => {
                    if (!signal?.aborted && err?.name !== 'AbortError') {
                        console.warn('[App] Failed to read usage:', err.message);
                    }
                });
            }

            // 6. Start session watching (skipped in sim mode)
            if (!simMode && !this.sessionWatcher) {
                this.sessionWatcher = new SessionWatcher(
                    this.agentManager, this.wsClient, this.dataSource, { publishUsage: this._publishUsage },
                );
                this.sessionWatcher.start();
            }

            // 7. Handle canvas resizing (run before the renderer so the canvas size is set)
            if (!this._resizeWorldCanvas) this._bindResize();

            // 8. Join the asset and renderer-module branches only when both are
            // ready to mount the World surface.
            const [, rendererModule] = await Promise.all([
                assetsReady,
                rendererModulePromise,
            ]);
            if (this._destroyed) return null;
            console.log('[App] sprite assets loaded');
            if (!this.renderer) await this._loadRenderer(rendererModule);
            if (this._destroyed) return null;

            // 9. Selection plumbing is critical; the panel itself is not. Its
            // module and stylesheet load together on the first selection.
            this._bindAgentFollow();
            this._bindDeepLink();
            if (this.renderer?.selectedAgent) {
                emitAgentSelected(this.renderer.selectedAgent);
            }
            this._applyDeepLink();

            // 10. Apply initial i18n
            this._applyI18n();
            this._renderVillageSurfaces();

            if (this._destroyed) return null;
            this._bootState = 'ready';
            console.log('[App] ClaudeVille boot complete!');
            return this;
        } catch (err) {
            if (this._destroyed) {
                await this._cleanupOwned();
                return null;
            }
            this._handleBootFailure(err);
            return null;
        }
    }

    _stampStatusCssVars() {
        const rootStyle = document.documentElement?.style;
        if (!rootStyle) return;
        for (const [status, varName] of Object.entries(STATUS_CSS_VARS)) {
            const color = STATUS_VISUALS[status]?.color;
            if (color) rootStyle.setProperty(varName, color);
        }
    }

    _currentChronicleSkyCode() {
        const snap = this.renderer?._lastAtmosphere
            || this.renderer?.atmosphereState?.snapshot?.()
            || createLiveAtmosphereSnapshot();
        return chronicleSkyCode(snap);
    }

    _readDashboardAtmosphere() {
        if (this.modeManager?.getCurrentMode() !== 'dashboard') return null;
        return this.renderer?.atmosphereState?.snapshot() ?? createLiveAtmosphereSnapshot();
    }

    _bootFoundation() {
        if (this._foundationReady) return;

        // 1. Initialize domain
        if (!this.world) {
            this.world = new World();
            for (const def of BUILDING_DEFS) {
                this.world.addBuilding(new Building(def));
            }
        }

        // 2. Initialize infrastructure
        if (!this.dataSource) this.dataSource = new ClaudeDataSource();
        if (!this.clientPerfMetrics) this.clientPerfMetrics = new ClientPerfMetrics();
        if (!this.wsClient) {
            this.wsClient = new WebSocketClient({
                performanceMetrics: this.clientPerfMetrics,
                publishUsage: this._publishUsage,
            });
        }
        if (!this.chronicleStore) {
            this.chronicleStore = new ChronicleStore(this.simMode
                ? { dbName: 'claudeville-chronicle-simulation' }
                : {});
            this._bindVillageObservations();
            const initialStore = this.chronicleStore;
            this._trackChronicleTask(this._runChroniclePrune().then(() => {
                if (!initialStore._closed) window.__chronicle = initialStore;
            }).catch((err) => {
                console.warn('[App] ChronicleStore unavailable:', err.message);
            }));
            this.biographyService = new AgentBiographyService({ store: this.chronicleStore }).start();
            this.affinityService = new RelationshipAffinityService({ store: this.chronicleStore }).start();
            this.auroraGate = new AuroraGate({ store: this.chronicleStore });
            this._chroniclePruneInterval = window.setInterval(() => {
                this._runChroniclePrune().catch((err) => {
                    console.warn('[App] ChronicleStore prune failed:', err.message);
                });
            }, 5 * 60 * 1000);
        } else {
            this._bindVillageObservations();
        }

        // 3. Initialize UI components
        if (!this.toast) this.toast = new Toast({ storage: browserStorage() });
        if (!this.modal) this.modal = new Modal();
        if (!this.attentionService) {
            this.attentionService = new AttentionService(this.world, { toast: this.toast });
        }
        if (!this.chronicleLog) {
            this.chronicleLog = new ChronicleLog({ store: this.chronicleStore }).start();
            this.chronicleLog.startMetaSampling?.({
                skyProvider: () => this._currentChronicleSkyCode(),
            });
            if (this.chronicleLog._metaSample) {
                this._trackChronicleTask(Promise.resolve(this.chronicleLog._metaSample).catch(() => {}));
            }
        }
        if (!this.spendLedger) {
            // A simulated or retold village has no server behind it, and an
            // older server has no such route: it is not asked again.
            let served = !this.simMode;
            this.spendLedger = new SpendLedger(this.world, {
                store: this.chronicleStore,
                readServerDay: async (date) => {
                    if (!served) return null;
                    const res = await fetch(`/api/spend${date ? `?date=${date}` : ''}`, { signal: AbortSignal.timeout(4000) });
                    served = res.status !== 404;
                    return res.ok ? res.json() : null;
                },
                onServerDay: () => this.topBar?._scheduleReactiveRender?.(),
            });
            this._trackChronicleTask(this.spendLedger.start().catch((err) => {
                console.warn('[App] SpendLedger unavailable:', err.message);
            }));
        }
        if (!this.chroniclePanel) {
            this.chroniclePanel = {
                open: () => this._openChroniclePanel(),
            };
        }
        if (!this.topBar) {
            let previousBeat;
            const onVisualBeatChange = beat => {
                if (beat === previousBeat) return;
                previousBeat = beat;
                setRestSeatVisualBeat(beat);
                this.renderer?.setVisualBeat?.(beat);
            };
            this._eventUnsubscribers.push(eventBus.on('audio:visual-beat', ({ beat }) => onVisualBeatChange(beat)));
            this.topBar = new TopBar(this.world, {
                modal: this.modal,
                attention: this.attentionService,
                chronicle: this.chroniclePanel,
                spendLedger: this.spendLedger,
                readDashboardAtmosphere: () => this._readDashboardAtmosphere(),
                simulation: this.simMode,
                refreshAtmosphere: snapshot => {
                    const next = this.renderer?.atmosphereState?.update({ now: snapshot?.effectiveDate });
                    this.renderer?._invalidateIdleFrame?.();
                    return next;
                },
                onVisualBeatChange,
                onAudioReady: audio => {
                    onVisualBeatChange(audio?.getVisualBeat?.() ?? null);
                    audio?.directors?.bgm?.setDayEventsProvider?.(async ({ day } = {}) => {
                        if (!this.chronicleLog) return [];
                        await Promise.resolve(this.chronicleLog.flush?.()).catch(() => {});
                        return (await this.chronicleLog.readDay?.(day)) ?? [];
                    });
                },
                frameAttention: () => this._frameAttention(),
                frameRemote: () => this._frameRemoteAgent(),
            });
        }
        if (!this.stripProfile && !this.sidebar) this.sidebar = new Sidebar(this.world);
        this._bindGlobalKeyboardNavigation();
        if (!this.stripProfile) {
            this._bindWorldEmptyState();
            this._initFirstRunHint();
            this._initReadControl();
            this._initCameraModeControl();
            this._initWorldDock();
        }
        this._initWorldReveal();
        this._initWorldFrameRecovery();

        // 4. Initialize application services
        if (!this.agentManager) {
            this.agentManager = new AgentManager(this.world, this.dataSource);
            this.agentManager.startDepartureSweep();
            this.agentManager.startStatusTick();
        }
        if (!this.modeManager) this.modeManager = new ModeManager();
        if (!this.notificationService) this.notificationService = new NotificationService(this.toast);
        if (!this.moodService) this.moodService = new MoodService().start();
        if (!this.stripProfile) this._bindDeferredDashboard();
        this._bindDeferredActivityPanel();
        this._bindDeferredModalCss();
        this._bindChronicleSignals();

        this._foundationReady = true;
    }

    _dispatchVillage(action, { render = true, coalesce = false } = {}) {
        this.villageState = reduceVillageState(this.villageState || initialVillageState(), action);
        if (action.type === 'snapshot' && this._pendingProviderRefresh && !this.villageState.scanning) {
            this._pendingProviderRefresh();
        }
        if (render) {
            eventBus.emit('village:state', this.villageState);
            if (coalesce) this._scheduleVillageSurfaceRender();
            else this._renderVillageSurfaces();
        }
        return this.villageState;
    }

    _scheduleVillageSurfaceRender() {
        if (this._destroyed || this._surfaceRenderQueued) return;
        this._surfaceRenderQueued = true;
        queueMicrotask(() => {
            this._surfaceRenderQueued = false;
            if (this._destroyed) return;
            this._renderVillageSurfaces();
        });
    }

    _advanceFromStarting() {
        // The reducer latches STARTING until a non-STARTING phase is stored,
        // so boot must advance the latch once loading begins.
        if (this.villageState?.phase !== VillagePhase.STARTING) return;
        this.villageState = { ...this.villageState, phase: VillagePhase.SYNCING };
        eventBus.emit('village:state', this.villageState);
        this._renderVillageSurfaces();
    }

    _bindVillageObservations() {
        if (this._villageBound) return;
        this._villageBound = true;

        const onWsState = (payload = {}) => {
            this._dispatchVillage({
                type: 'link',
                state: payload.state,
                attempts: payload.attempts,
                nextRetryAt: payload.nextRetryAt,
                lastErrorCode: payload.lastErrorCode,
                // EN-2 — link liveness: staleness keys on the last message.
                lastMessageAt: payload.lastMessageAt,
                stale: payload.stale,
            }, { coalesce: true });
        };
        const onWatcherState = (payload = {}) => {
            if (payload?.ok === true) {
                this._dispatchVillage({
                    type: 'snapshot',
                    source: 'polling',
                    agentCount: this.world?.agents?.size || 0,
                    at: payload.at || Date.now(),
                    scanning: payload.scanning,
                    staleAt: payload.staleAt,
                }, { coalesce: true });
                return;
            }
            if (payload?.ok === false) {
                this._dispatchVillage({
                    type: 'source-failed',
                    code: payload.code || 'session-poll-failed',
                }, { coalesce: true });
                return;
            }
            if (payload?.state === 'polling') {
                this._dispatchVillage({ type: 'link', state: LinkState.POLLING }, { coalesce: true });
            }
        };
        const onWsSnapshot = (data) => {
            if (!Array.isArray(data?.sessions)) return;
            this._wsSnapshotGeneration++;
            // NotificationService starts announcing joins on the first snapshot.
            if (!this.sessionWatcher) this.agentManager?.handleWebSocketMessage(data);
            this._dispatchVillage({
                type: 'snapshot',
                source: 'websocket',
                agentCount: countAgentSessions(data.sessions),
                at: Date.now(),
                scanning: data.scanning,
                staleAt: data.staleAt,
            }, { coalesce: true });
        };
        const onChronicleStatus = (payload = {}) => {
            this._dispatchVillage({
                type: 'storage',
                chronicle: payload.status || 'unknown',
            }, { coalesce: true });
        };

        this._eventUnsubscribers.push(eventBus.on('ws:state', onWsState));
        this._eventUnsubscribers.push(eventBus.on('watcher:state', onWatcherState));
        this._eventUnsubscribers.push(eventBus.on('ws:init', onWsSnapshot));
        this._eventUnsubscribers.push(eventBus.on('ws:update', onWsSnapshot));
        this._eventUnsubscribers.push(eventBus.on('chronicle:status', onChronicleStatus));
    }

    async _syncVillageSources({ signal = null, onSnapshot = null } = {}) {
        if (this._destroyed) return;
        if (this.simMode) {
            this.latestUsage = null;
            this._dispatchVillage({
                type: 'providers',
                providers: [{
                    id: 'sim',
                    name: 'Simulator',
                    health: ProviderHealth.HEALTHY,
                    sessions: this.world?.agents?.size || 0,
                }],
            });
            this._dispatchVillage({
                type: 'snapshot',
                source: 'simulator',
                agentCount: this.world?.agents?.size || 0,
                at: Date.now(),
            });
            const result = { ok: true, source: 'simulator', snapshotKnown: true };
            onSnapshot?.(result);
            return result;
        }

        this._pendingProviderRefresh = null;
        // A retry can overtake a slow provider response from the previous sync.
        this._providerController?.abort();
        this._providerController = new AbortController();
        const providerSignal = signal
            ? AbortSignal.any([signal, this._providerController.signal])
            : this._providerController.signal;
        const providersPromise = this._readProviders({ signal: providerSignal });
        const sessionsResult = await this._readInitialSnapshot({ signal });
        onSnapshot?.(sessionsResult);
        if (this._destroyed || signal?.aborted) {
            return { source: 'aborted', snapshotKnown: false };
        }
        // Provider health refines the village state independently of World mount.
        void providersPromise.then(result => {
            if (this._destroyed || providerSignal.aborted || !sessionsResult?.ok) return;
            // A snapshot clears an earlier provider failure. Restore it if needed.
            if (result.failed && !this.villageState.sourceFailed) {
                this._dispatchVillage({ type: 'source-failed', code: result.code || 'providers-failed' });
            }
            // /api/providers can beat the first scan. Refresh once it settles.
            if (this.villageState.providers.some(p => p.health === ProviderHealth.UNAVAILABLE && !p.lastSuccessAt)) {
                this._pendingProviderRefresh = () => {
                    this._pendingProviderRefresh = null;
                    void this._readProviders({ signal: providerSignal, refresh: true });
                };
                if (!this.villageState.scanning) this._pendingProviderRefresh();
            }
        });
        return {
            source: sessionsResult?.source || 'rest',
            snapshotKnown: sessionsResult?.ok === true,
        };
    }

    async _readInitialSnapshot({ signal = null } = {}) {
        const websocket = await this._waitForInitialWebSocketSnapshot({ signal });
        if (websocket?.ok || this._destroyed || signal?.aborted) return websocket;
        const rest = await this._readInitialSessions({ signal });
        return { source: 'rest', ...rest };
    }

    _waitForInitialWebSocketSnapshot({ signal = null } = {}) {
        if (!this.wsClient || !this.agentManager || this._destroyed || signal?.aborted) {
            return Promise.resolve({ ok: false, failed: false, source: 'websocket' });
        }
        const wsClient = this.wsClient;

        return new Promise((resolve) => {
            let settled = false;
            let timeoutHandle = null;
            const unsubscribers = [];
            const finish = (result) => {
                if (settled) return;
                settled = true;
                if (timeoutHandle !== null) window.clearTimeout(timeoutHandle);
                for (const unsubscribe of unsubscribers) unsubscribe?.();
                signal?.removeEventListener?.('abort', onAbort);
                resolve(result);
            };
            const onInit = (data) => {
                if (!Array.isArray(data?.sessions)) return;
                finish({
                    ok: true,
                    failed: false,
                    source: 'websocket',
                    count: countAgentSessions(data.sessions),
                });
            };
            const onDisconnected = () => finish({
                ok: false,
                failed: true,
                source: 'websocket',
            });
            const onAbort = () => {
                finish({
                    ok: false,
                    failed: false,
                    source: 'websocket',
                });
                if (this._destroyed) wsClient.disconnect();
            };

            unsubscribers.push(eventBus.on('ws:init', onInit));
            unsubscribers.push(eventBus.on('ws:update', onInit));
            unsubscribers.push(eventBus.on('ws:disconnected', onDisconnected));
            signal?.addEventListener?.('abort', onAbort, { once: true });
            timeoutHandle = window.setTimeout(() => finish({
                ok: false,
                failed: true,
                source: 'websocket',
            }), INITIAL_WEBSOCKET_TIMEOUT_MS);
            wsClient.connect();
        });
    }

    async _readProviders({ signal = null, refresh = false } = {}) {
        if (!this.dataSource) {
            this._dispatchVillage({ type: 'source-failed', code: 'source-unavailable' });
            this._dispatchVillage({ type: 'providers', providers: [] });
            return { failed: true, code: 'source-unavailable' };
        }
        try {
            const providers = await this.dataSource.getProviders({ signal, rejectOnError: true });
            if (this._destroyed || signal?.aborted) return { failed: false };
            this._dispatchVillage({ type: 'providers', providers });
            return { failed: false };
        } catch (err) {
            // A failed background refresh leaves the last known health intact.
            if (refresh || this._destroyed || signal?.aborted || err?.name === 'AbortError') return { failed: false };
            console.error('[App] Failed to read providers:', err);
            const code = this._failureCode(err, 'providers-failed');
            this._dispatchVillage({ type: 'source-failed', code });
            this._dispatchVillage({ type: 'providers', providers: [] });
            return { failed: true, code };
        }
    }

    async _readInitialSessions({ signal = null } = {}) {
        const dataSource = this.dataSource;
        const wsGenAtStart = this._wsSnapshotGeneration;
        if (!dataSource) {
            this._dispatchVillage({ type: 'source-failed', code: 'source-unavailable' });
            return { ok: false, failed: true };
        }

        try {
            const [sessions, teams] = await Promise.all([
                dataSource.getSessions({ signal }),
                this.agentManager && !this.sessionWatcher ? dataSource.getTeams({ signal }) : null,
            ]);
            if (this._destroyed || signal?.aborted) return { ok: false, failed: false };
            if (this._wsSnapshotGeneration !== wsGenAtStart) return { ok: true, failed: false, source: 'websocket' };
            if (Array.isArray(sessions)) this.agentManager?.handleWebSocketMessage({ sessions, teams });
            this._dispatchVillage({
                type: 'snapshot',
                source: 'rest',
                agentCount: this.world?.agents?.size ?? countAgentSessions(sessions),
                at: Date.now(),
                scanning: sessions.scanning,
                staleAt: sessions.staleAt,
            });
            return { ok: true, failed: false };
        } catch (err) {
            if (this._destroyed || signal?.aborted) return { ok: false, failed: false };
            if (this._wsSnapshotGeneration !== wsGenAtStart) return { ok: true, failed: false, source: 'websocket' };
            if (err?.name === 'AbortError') return { ok: false, failed: false };
            // Snapshot then fail in one turn: DEGRADED is unreachable until
            // providersKnown and lastSnapshotAt are both set, and a lone
            // source-failed would leave the operator stuck on SYNCING without retry.
            this._dispatchVillage({
                type: 'snapshot',
                agentCount: this.world?.agents?.size || 0,
                at: Date.now(),
            }, { render: false });
            this._dispatchVillage({
                type: 'source-failed',
                code: this._failureCode(err, 'session-read-failed'),
            }, { render: false });
            this._dispatchVillage({ type: 'link', state: LinkState.SYNCING });
            return { ok: false, failed: true };
        }
    }

    _failureCode(err, fallback = 'boot-failed') {
        return bootFailureCode(err, fallback);
    }

    _handleBootFailure(err) {
        console.error('[App] boot failed:', err);
        this._bootState = 'failed';
        this._dispatchVillage({ type: 'boot-failed', code: this._failureCode(err, 'boot-failed') });
    }

    async _retryVillage() {
        if (this._destroyed) return null;
        if (this._retryPromise) return this._retryPromise;
        this._retryPromise = this._retryVillageOnce();
        try {
            return await this._retryPromise;
        } finally {
            this._retryPromise = null;
        }
    }

    async _retryVillageOnce() {
        const failed = this.villageState?.phase === VillagePhase.FAILED || this._bootState === 'failed';
        this._dispatchVillage({ type: 'retry' });
        this._bootSurfaces?.setRetryDisabled(true);
        try {
            if (failed) {
                this._bootPromise = null;
                this._bootState = 'idle';
                return await this.boot();
            }
            // Provider errors can expose Retry before the assets are ready.
            // Only boot owns the initial renderer mount.
            if (this._bootState === 'booting') await this._bootPromise;
            if (this._destroyed || this._bootState === 'failed') return null;
            await this._syncVillageSources({ signal: this._bootController?.signal });
            if (this._rendererLoadPromise) await this._rendererLoadPromise;
            this._renderVillageSurfaces();
            return this;
        } catch (err) {
            this._handleBootFailure(err);
            return null;
        } finally {
            this._bootSurfaces?.setRetryDisabled(false);
        }
    }

    _getBootSurfaces() {
        if (!this._bootSurfaces) {
            this._bootSurfaces = createVillageBootSurfaces({
                getState: () => this.villageState,
                getWorld: () => this.world,
                getMode: () => this.modeManager?.getCurrentMode() || 'character',
                switchMode: (mode) => this.modeManager?.switchMode(mode),
                getSimulator: () => this.agentSimulator,
                isStripProfile: () => this.stripProfile,
                isDestroyed: () => this._destroyed,
                isRetrying: () => Boolean(this._retryPromise),
                onRetry: () => { void this._retryVillage(); },
                onDispatchSnapshot: (agentCount, opts) => this._dispatchVillage({ type: 'snapshot', agentCount }, opts),
                onScheduleRender: () => this._scheduleVillageSurfaceRender(),
                onRenderRequested: () => this._renderVillageSurfaces(),
            });
            this._eventUnsubscribers?.push(() => {
                this._bootSurfaces?.dispose();
                this._bootSurfaces = null;
            });
        }
        return this._bootSurfaces;
    }

    _ensureBootStatus() {
        this._getBootSurfaces().ensureBootStatus();
    }

    _renderVillageSurfaces() {
        if (this._destroyed) return;
        this._ensureBootStatus();
        this._getBootSurfaces().render();
    }

    _frameAttention() {
        return frameAttention({
            world: this.world,
            modeManager: this.modeManager,
            attentionService: this.attentionService,
            renderer: this.renderer,
            getStripAttentionId: () => this._stripAttentionId,
            setStripAttentionId: (id) => { this._stripAttentionId = id; },
        });
    }

    _frameRemoteAgent() {
        const remotes = [...(this.world?.agents?.values?.() || [])]
            .filter(agent => agent && !agent.isDeparted && agent.isRemote)
            .sort((a, b) => String(a.id).localeCompare(String(b.id)));
        if (!remotes.length) return false;
        const index = (this._remoteFrameIndex ?? 0) % remotes.length;
        this._remoteFrameIndex = (index + 1) % remotes.length;
        return this._focusAgentById(remotes[index].id);
    }

    _bindWorldEmptyState() {
        this._getBootSurfaces().bindWorldEmptyState();
    }

    _initReadControl() {
        if (this._readControlCleanup) return;
        const dispose = initReadControl({ getRenderer: () => this.renderer });
        if (!dispose) return;
        this._readControlCleanup = () => {
            dispose();
            this._readControlCleanup = null;
        };
    }

    _initCameraModeControl() {
        if (this._cameraModeCleanup) return;
        const dispose = initCameraModeControl({ getRenderer: () => this.renderer });
        if (!dispose) return;
        this._cameraModeCleanup = () => {
            dispose();
            this._cameraModeCleanup = null;
        };
    }

    _initWorldDock() {
        if (this._worldDockCleanup) return;
        const dispose = initWorldDock();
        this._worldDockCleanup = () => {
            dispose();
            this._worldDockCleanup = null;
        };
    }

    _initWorldReveal() {
        if (this._worldReveal) return;
        const reveal = initWorldReveal({
            getRenderer: () => this.renderer,
            getTopBar: () => this.topBar,
            getWorldCanvas: () => this._worldCanvasHost?.getCanvas?.() || null,
            paintBands: (payload) => this._paintRevealBands(payload),
        });
        if (!reveal) return;
        this._worldReveal = reveal;
        this._eventUnsubscribers?.push(() => {
            reveal.dispose();
            if (this._worldReveal === reveal) this._worldReveal = null;
        });
    }

    _initWorldFrameRecovery() {
        if (this._worldFrameRecoveryDispose) return;
        const dispose = initWorldFrameRecovery({ getToast: () => this.toast });
        this._worldFrameRecoveryDispose = () => {
            dispose();
            this._worldFrameRecoveryDispose = null;
        };
        this._eventUnsubscribers?.push(this._worldFrameRecoveryDispose);
    }

    _paintRevealBands(payload = {}) {
        return this._worldReveal?.paintBands(payload) ?? false;
    }

    _initFirstRunHint() {
        this._getBootSurfaces().initFirstRunHint();
    }

    _bindPageExit() {
        if (this._onPageHide) return;
        this._onPageHide = (event) => {
            if (!event.persisted) void this.destroy();
        };
        window.addEventListener('pagehide', this._onPageHide);
    }

    _runChroniclePrune() {
        if (!this.chronicleStore) return Promise.resolve(null);
        const state = this._chroniclePruneState;
        if (state.promise) return state.promise;
        const store = this.chronicleStore;
        const prunePromise = store.open()
            .then(() => store.prune())
            .finally(() => {
                if (state.promise === prunePromise) state.promise = null;
            });
        state.promise = prunePromise;
        return prunePromise;
    }

    _loadYamlParser() {
        if (globalThis.jsyaml?.load) return Promise.resolve(globalThis.jsyaml);
        if (!this._yamlParserPromise) {
            this._yamlParserPromise = import('../../vendor/js-yaml.min.js').then(() => {
                if (!globalThis.jsyaml?.load) {
                    throw new Error('js-yaml did not expose its parser');
                }
                return globalThis.jsyaml;
            }).catch(error => {
                this._yamlParserPromise = null;
                throw error;
            });
        }
        return this._yamlParserPromise;
    }

    _residentCharacterIds() {
        const agents = this.world?.agents;
        if (!agents || typeof agents.values !== 'function') return null;
        const ids = new Set();
        for (const agent of agents.values()) {
            const identity = getModelVisualIdentity(agent?.model, agent?.effort, agent?.provider, agent?.id, {
                chiefOfStaffScope: agent?.chiefOfStaffScope,
            });
            if (identity?.spriteId?.startsWith('agent.')) ids.add(identity.spriteId);
        }
        return [...ids];
    }

    _bindCharacterAssetRequests() {
        if (this._characterAssetsBound) return;
        this._characterAssetsBound = true;
        // Sprite id -> earliest next attempt; Infinity while a request is in
        // flight. Updates arrive far more often than sheets load.
        const requestedIds = new Map();
        const request = (agent) => {
            const identity = getModelVisualIdentity(agent?.model, agent?.effort, agent?.provider, agent?.id, {
                chiefOfStaffScope: agent?.chiefOfStaffScope,
            });
            const id = identity?.spriteId;
            if (!id?.startsWith('agent.')) return;
            if (this.assets?.has?.(id, { request: false })) return;
            if (Date.now() < requestedIds.get(id)) return;
            requestedIds.set(id, Infinity);
            void this._loadYamlParser().then(() => (
                this.assets?.requestCharacterAssets?.(id, {
                    signal: this._bootController?.signal,
                })
            )).then((loaded) => {
                if (loaded) requestedIds.delete(id);
                else requestedIds.set(id, Date.now() + CHARACTER_REQUEST_RETRY_MS);
            }, (error) => {
                requestedIds.set(id, Date.now() + CHARACTER_REQUEST_RETRY_MS);
                if (!this._destroyed) {
                    console.warn('[App] Character assets failed to load:', error.message);
                }
            });
        };
        this._eventUnsubscribers.push(eventBus.on('agent:added', request));
        this._eventUnsubscribers.push(eventBus.on('agent:updated', request));
    }

    _getRendererModule() {
        if (!this._rendererModulePromise) {
            this._rendererModulePromise = import('./character-mode/IsometricRenderer.js').catch(error => {
                this._rendererModulePromise = null;
                throw error;
            });
        }
        return this._rendererModulePromise;
    }

    _ensureStylesheet(feature) {
        const href = FEATURE_STYLES[feature];
        if (!href) return Promise.reject(new Error(`Unknown feature stylesheet: ${feature}`));
        if (this._stylesheetPromises.has(feature)) return this._stylesheetPromises.get(feature);

        const existing = document.querySelector(`link[data-cv-feature-style="${feature}"]`);
        const promise = new Promise((resolve, reject) => {
            const link = existing || document.createElement('link');
            const onLoad = () => {
                link.dataset.cvLoaded = 'true';
                resolve(link);
            };
            const onError = () => {
                link.remove();
                reject(new Error(`Failed to load ${href}`));
            };
            if (link.dataset.cvLoaded === 'true' || link.sheet) {
                resolve(link);
                return;
            }
            link.addEventListener('load', onLoad, { once: true });
            link.addEventListener('error', onError, { once: true });
            if (!existing) {
                link.rel = 'stylesheet';
                link.href = href;
                link.dataset.cvFeatureStyle = feature;
                document.head.append(link);
            }
        }).catch((error) => {
            this._stylesheetPromises.delete(feature);
            throw error;
        });
        this._stylesheetPromises.set(feature, promise);
        return promise;
    }

    _stylesheetLoaded(feature) {
        const link = document.querySelector(`link[data-cv-feature-style="${feature}"]`);
        return Boolean(link && (link.dataset.cvLoaded === 'true' || link.sheet));
    }

    _bindDeferredDashboard() {
        if (this.stripProfile || this._onDashboardIntent) return;
        // Programmatic mode switches do not go through the button.
        this._eventUnsubscribers.push(eventBus.on('mode:changed', mode => {
            if (mode === 'dashboard' && !this.dashboardRenderer) void this._loadDashboard();
        }));
        const button = document.getElementById('btnModeDashboard');
        if (!button) return;
        const worldButton = document.getElementById('btnModeCharacter');
        const onWorldIntent = () => { this._modeIntent++; };
        worldButton?.addEventListener('click', onWorldIntent, true);
        this._eventUnsubscribers.push(() => worldButton?.removeEventListener('click', onWorldIntent, true));
        this._onDashboardIntent = (event) => {
            if (this.dashboardRenderer || this._destroyed) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            button.disabled = true;
            button.setAttribute('aria-busy', 'true');
            const intent = ++this._modeIntent;
            void this._loadDashboard().then((loaded) => {
                if (loaded && !this._destroyed && intent === this._modeIntent) this.modeManager?.switchMode('dashboard');
            }).finally(() => {
                if (!button.isConnected) return;
                button.disabled = false;
                button.removeAttribute('aria-busy');
            });
        };
        button.addEventListener('click', this._onDashboardIntent, true);
    }

    _bindGlobalKeyboardNavigation() {
        if (this._onGlobalKeydown) return;
        const { handler, dispose } = bindGlobalKeyboardNavigation({
            getModal: () => this.modal,
            getTopBar: () => this.topBar,
            getSidebar: () => this.sidebar,
            getRenderer: () => this.renderer,
            isStripProfile: () => this.stripProfile,
        });
        this._onGlobalKeydown = handler;
        this._globalKeydownDispose = () => {
            dispose();
            this._onGlobalKeydown = null;
            this._globalKeydownDispose = null;
        };
    }

    _bindDeferredActivityPanel() {
        if (this.stripProfile || this._deferredActivityBound) return;
        this._deferredActivityBound = true;
        this._deferredSelectionIntent = null;
        this._onDeferredInteractionClick = (event) => {
            this._deferredSelectionIntent = {
                origin: event.detail === 0 ? 'keyboard' : 'pointer',
                trigger: event.target,
            };
            queueMicrotask(() => { this._deferredSelectionIntent = null; });
        };
        this._onDeferredInteractionKeydown = (event) => {
            this._deferredSelectionIntent = { origin: 'keyboard', trigger: event.target };
            queueMicrotask(() => { this._deferredSelectionIntent = null; });
        };
        document.addEventListener('click', this._onDeferredInteractionClick, true);
        document.addEventListener('keydown', this._onDeferredInteractionKeydown, true);

        const deferred = [];
        this._detachDeferredActivity = () => {
            document.removeEventListener('click', this._onDeferredInteractionClick, true);
            document.removeEventListener('keydown', this._onDeferredInteractionKeydown, true);
            for (const off of deferred.splice(0)) off();
            this._onDeferredInteractionClick = this._onDeferredInteractionKeydown = null;
            this._detachDeferredActivity = null;
        };

        const queueSelection = (target, kind) => {
            if (!target) return;
            const selection = { target, kind, intent: this._deferredSelectionIntent };
            this._pendingActivitySelection = this.activityPanel ? null : selection;
            if (this.activityPanel) return;
            void this._loadActivityPanel().then((panel) => {
                if (this._pendingActivitySelection !== selection) return;
                this._pendingActivitySelection = null;
                if (!panel || this._destroyed) return;
                if (selection.intent) panel._selectionIntent = selection.intent;
                if (kind === 'agent') panel.show(target);
                else panel.showBuilding(target);
            });
        };
        deferred.push(eventBus.on('agent:selected', agent => queueSelection(agent, 'agent')));
        deferred.push(eventBus.on(BUILDING_EVENTS.SELECTED, building => queueSelection(building, 'building')));
        deferred.push(eventBus.on('agent:deselected', () => {
            if (this._pendingActivitySelection?.kind === 'agent') this._pendingActivitySelection = null;
        }));
        deferred.push(eventBus.on('agent:removed', (agent) => {
            const pending = this._pendingActivitySelection;
            if (pending?.kind === 'agent' && pending.target.id === agent?.id) this._pendingActivitySelection = null;
        }));
        deferred.push(eventBus.on(BUILDING_EVENTS.DESELECTED, () => {
            if (this._pendingActivitySelection?.kind === 'building') this._pendingActivitySelection = null;
        }));
        // A building panel never opens over the Dashboard once the import settles.
        deferred.push(eventBus.on('mode:changed', (mode) => {
            if (mode === 'dashboard' && this._pendingActivitySelection?.kind === 'building') this._pendingActivitySelection = null;
        }));
    }

    _loadActivityPanel() {
        if (this.activityPanel) return Promise.resolve(this.activityPanel);
        if (this._activityPanelLoadPromise) return this._activityPanelLoadPromise;
        this._activityPanelLoadPromise = Promise.all([
            this._ensureStylesheet('activity'),
            import('./shared/ActivityPanel.js'),
        ]).then(([, module]) => {
            if (this._destroyed || !module.ActivityPanel) return null;
            this.activityPanel = new module.ActivityPanel({
                world: () => this.world,
                renderer: () => this.renderer,
                harborTraffic: () => this.renderer?.harborTraffic || null,
                spendLedger: () => this.spendLedger,
                villageState: () => this.villageState,
                biographyService: () => this.biographyService,
                affinityService: () => this.affinityService,
                toast: this.toast,
                onFocusExternal: (agent) => this._focusExternalAgent(agent),
            });
            this._detachDeferredActivity?.();
            return this.activityPanel;
        }).catch((error) => {
            console.warn('[App] ActivityPanel failed to load:', error.message);
            this._activityPanelLoadPromise = null;
            return null;
        });
        return this._activityPanelLoadPromise;
    }

    _bindDeferredModalCss() {
        if (this._onDeferredModalIntent) return;
        this._onDeferredModalIntent = (event) => {
            if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
            // Every way into a modal: the version, the gear, and the SOUND
            // popover's MORE IN SETTINGS.
            const target = event.target?.closest?.(
                '.topbar__version, [aria-label="Open settings"], #soundMore',
            );
            if (!target || this._stylesheetLoaded('modal')) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            const request = this.modal.beginRequest();
            target.setAttribute('aria-busy', 'true');
            void this._ensureStylesheet('modal').then(() => {
                if (!this._destroyed && target.isConnected && this.modal.isRequestCurrent(request)) target.click();
            }).catch((error) => {
                console.warn('[App] Modal stylesheet failed to load:', error.message);
            }).finally(() => target.removeAttribute('aria-busy'));
        };
        document.addEventListener('click', this._onDeferredModalIntent, true);
        document.addEventListener('keydown', this._onDeferredModalIntent, true);
    }

    _getLoomMiniatureResolver(createLoomMiniatureResolver, live = true) {
        if (live && this._loomMiniatureResolver) return this._loomMiniatureResolver;
        const resolve = createLoomMiniatureResolver({
            getAssets: () => this.assets || this.renderer?.assets || null,
            getCompositor: () => this.renderer?.compositor || Compositor.shared(),
            getWorld: () => live ? this.world : null,
        });
        if (live) this._loomMiniatureResolver = resolve;
        return resolve;
    }

    async _openChroniclePanel() {
        const request = this.modal?.beginRequest();
        if (!this._chroniclePanelLoadPromise) {
            this._chroniclePanelLoadPromise = Promise.all([
                this._ensureStylesheet('modal'),
                import('./shared/ChroniclePanel.js'),
                import('./character-mode/ChronicleMiniatures.js'),
            ]).then(([, module, { createLoomMiniatureResolver }]) => {
                if (this._destroyed || !module.ChroniclePanel) return null;
                const panel = new module.ChroniclePanel({
                    modal: this.modal,
                    chronicleLog: this.chronicleLog,
                    spendLedger: this.spendLedger,
                    usageGetter: () => this.latestUsage,
                    toast: this.toast,
                    liveHistory: !this.simMode,
                    loomMiniatureResolver: this._getLoomMiniatureResolver(createLoomMiniatureResolver),
                    onExportTapestry: data => this._exportTapestry(data),
                    onOpenSettings: () => this.topBar?._openSettings?.(),
                });
                this.chroniclePanel = panel;
                return panel;
            }).catch((error) => {
                this._chroniclePanelLoadPromise = null;
                throw error;
            });
        }
        const panel = await this._chroniclePanelLoadPromise;
        if (this._destroyed || (this.modal && !this.modal.isRequestCurrent(request))) return;
        return panel?.open?.();
    }

    async _exportTapestry(inputData) {
        const { exportTapestry } = await import('./TapestryExport.js');
        if (this._destroyed || !this.modeManager) return;
        return exportTapestry(inputData, {
            isDestroyed: () => this._destroyed,
            getModeManager: () => this.modeManager,
            getRenderer: () => this.renderer,
            resizeWorldCanvas: () => this._resizeWorldCanvas?.(),
            getLiveMiniatureResolver: () => this._loomMiniatureResolver,
            getLoomMiniatureResolver: (factory, live) => this._getLoomMiniatureResolver(factory, live),
        });
    }

    _mountWorldTools(renderer) {
        return mountWorldTools(renderer, {
            getRenderer: () => this.renderer,
            getWorld: () => this.world,
            getModal: () => this.modal,
            getToast: () => this.toast,
            getRetoldDay: () => this.retoldDay,
            getAgentSimulator: () => this.agentSimulator,
            isDestroyed: () => this._destroyed,
            ensureStylesheet: (feature) => this._ensureStylesheet(feature),
            onResetRetoldHarbor: (targetRenderer, HarborTraffic) => this._resetRetoldHarbor(targetRenderer, HarborTraffic),
        });
    }

    _resetRetoldHarbor(renderer, HarborTraffic) {
        resetRetoldHarbor(renderer, HarborTraffic);
    }

    _loadRenderer(rendererModule = null) {
        this._rendererLoadPromise ??= this._loadRendererOnce(rendererModule).finally(() => {
            this._rendererLoadPromise = null;
        });
        return this._rendererLoadPromise;
    }

    async _loadRendererOnce(rendererModule) {
        let candidate = null;
        try {
            if (this._destroyed) return;
            const module = rendererModule || await this._getRendererModule();
            if (this._destroyed) return;
            const canvas = document.getElementById('worldCanvas');

            if (!module.IsometricRenderer) {
                throw new Error('IsometricRenderer module missing export');
            }

            if (!canvas) {
                if (!this._loadRendererRetryScheduled) {
                    this._loadRendererRetryScheduled = true;
                    this._loadRendererRetryHandle = requestAnimationFrame(() => {
                        this._loadRendererRetryHandle = null;
                        this._loadRendererRetryScheduled = false;
                        if (this._destroyed) return;
                        void this._loadRenderer().catch(error => this._handleBootFailure(error));
                    });
                }
                console.warn('[App] worldCanvas not found yet (retrying render mount)');
                return;
            }

            candidate = new module.IsometricRenderer(this.world, {
                replay: this.agentSimulator?.replayClock ? this.agentSimulator : null,
                assets: this.assets,
                terrainArtifactBoot: this._terrainArtifactBoot,
                chronicleStore: this.chronicleStore,
                modal: this.modal,
                moodService: this.moodService,
                biographyService: this.biographyService,
                affinityService: this.affinityService,
            });
            this._terrainArtifactBoot = null;
            // Wave 10 — the WebGPU world (`?renderer=webgpu`, and Stage B's
            // Chromium default) is resolved before the synchronous mount, so
            // no frame is presented before the backend is known. The default
            // never waits: one still compiling mounts WebGL2 and switches.
            await candidate.resolveBackend?.(window.location.search);
            if (this._destroyed) {
                candidate.hide?.();
                module.IsometricRenderer.releasePrewarmedBackend?.();
                return;
            }
            if (candidate.show(canvas) === false) {
                throw new Error('IsometricRenderer failed to mount');
            }
            candidate.setWorldModeActive?.(
                this.modeManager?.getCurrentMode?.() !== 'dashboard',
            );
            if (this.latestUsage) {
                candidate.setQuotaState?.(this.latestUsage);
                candidate.visitIntentManager?.setQuotaState(this.latestUsage);
            }

            candidate.onAgentSelect = (agent) => {
                if (agent) emitAgentSelected(agent);
                else emitAgentDeselected();
            };

            const scenarioMetadata = this.agentSimulator?.recorded ? null : this.agentSimulator?.getScenario?.()?.metadata || null;
            const scenarioApplied = candidate.applyScenarioMetadata?.(scenarioMetadata) || false;
            if (this._destroyed) {
                candidate.hide?.();
                return;
            }
            const previous = this.renderer;
            this.renderer = candidate;
            candidate.setVisualBeat?.(this.topBar?.audio?.getVisualBeat?.() ?? null);
            previous?.hide?.();
            await this._mountWorldTools(candidate);
            if (this._destroyed || this.renderer !== candidate) return;
            this._installPerfDebugHelper();
            // Framing waits one frame so the first update has placed the agent
            // sprites the content box is built from. That frame never reveals:
            // the boot signal stays 'boot-pending' until `_openWorld` has applied
            // the opening pose (0.3), so the first frame shown is the opening.
            this._centerCameraHandle = requestAnimationFrame(() => {
                this._centerCameraHandle = null;
                if (this._destroyed || this.renderer !== candidate || !candidate.camera) return;
                try {
                    this._openWorld(candidate, scenarioApplied ? scenarioMetadata : null);
                } catch (error) {
                    console.error('[App] World opening failed:', error);
                } finally {
                    candidate.armFirstFrameSignal?.('boot');
                }
            });

            console.log('[App] IsometricRenderer loaded');
        } catch (err) {
            candidate?.hide?.();
            if (this.renderer === candidate) this.renderer = null;
            throw err;
        }
    }

    _openWorld(renderer, scenarioMetadata = null) {
        openWorld(renderer, scenarioMetadata);
    }

    _startDashboardObservers() {
        if (this.stripProfile || this._destroyed) return;
        this._dashboardObservers ??= new DashboardObservers(this.world);
    }

    _stopDashboardObservers() {
        this._dashboardObservers?.destroy();
        this._dashboardObservers = null;
    }

    _preloadDashboard() {
        this._dashboardModulePromise ??= Promise.all([
            this._ensureStylesheet('dashboard'),
            import('./dashboard-mode/DashboardRenderer.js'),
        ]).then(([, module]) => module).catch(error => {
            this._dashboardModulePromise = null;
            throw error;
        });
        return this._dashboardModulePromise;
    }

    async _loadDashboard() {
        if (this.stripProfile) return false;
        if (this.dashboardRenderer) return true;
        if (this._dashboardLoadPromise) return this._dashboardLoadPromise;
        this._dashboardLoadPromise = this._loadDashboardOnce().finally(() => {
            this._dashboardLoadPromise = null;
        });
        return this._dashboardLoadPromise;
    }

    async _loadDashboardOnce() {
        let candidate = null;
        try {
            if (this._destroyed) return;
            const module = await this._preloadDashboard();
            if (this._destroyed) return;
            if (module.DashboardRenderer) {
                const locate = agent => {
                    if (!agent?.id || this._destroyed) return;
                    this.modeManager.switchMode('character');
                    // The button both emits and calls back. Frame once after the canvas has resized.
                    cancelAnimationFrame(this._locateFrame);
                    this._locateFrame = requestAnimationFrame(async () => {
                        this._locateFrame = null;
                        const renderer = this.renderer;
                        await renderer?._worldResumePromise;
                        if (!this._destroyed && renderer?._worldModeActive) renderer.frameWorldAgent(agent.id);
                    });
                };
                this._startDashboardObservers();
                candidate = new module.DashboardRenderer(this.world, {
                    toast: this.toast,
                    initialUsage: this.latestUsage,
                    observers: this._dashboardObservers,
                    onLocateInWorld: locate,
                    onFocusExternal: (agent) => this._focusExternalAgent(agent),
                });
                // Seed state published before the first visit without replaying
                // selection or Harbor events to the rest of the application.
                if (this._selectedAgentId) candidate.selection._setSelectedId(this._selectedAgentId);
                if (this.sidebar?.harborRepos) candidate._onHarborUpdated(this.sidebar.harborRepos);
                if (this.modeManager?.getCurrentMode?.() === 'dashboard') candidate._onModeChanged('dashboard');
                if (this._destroyed) {
                    candidate.destroy?.();
                    return;
                }
                this.dashboardRenderer?.destroy?.();
                this.dashboardRenderer = candidate;
                console.log('[App] DashboardRenderer loaded');
                return true;
            }
        } catch (err) {
            candidate?.destroy?.();
            if (this.dashboardRenderer === candidate) this.dashboardRenderer = null;
            console.warn('[App] DashboardRenderer failed to load:', err.message);
            return false;
        }
        return false;
    }

    _bindAgentFollow() {
        if (this._agentFollowBound) return;
        this._agentFollowBound = true;
        // Follow the camera when an agent is selected
        this._eventUnsubscribers.push(eventBus.on('agent:selected', (agent) => {
            if (agent && this.renderer) {
                this.renderer.selectAgentById(agent.id);
            }
        }));
        this._eventUnsubscribers.push(eventBus.on('agents:pins-changed', (detail = {}) => {
            this.renderer?.setPinnedAgentIds?.(detail.pinnedAgentIds || []);
        }));


        // Stop following when the panel closes
        this._eventUnsubscribers.push(eventBus.on('agent:deselected', () => {
            if (this.renderer) {
                this.renderer.selectAgentById(null);
            }
        }));
    }

    _bindDeepLink() {
        if (this._deepLinkBound) return;
        this._deepLinkBound = true;
        this._selectedAgentId = null;
        this._pendingFocusAgent = null;
        // Mirror the current agent selection into the URL fragment so links
        // like /#agent=<id> can be shared.
        this._eventUnsubscribers.push(eventBus.on('agent:selected', (agent) => {
            if (!agent?.id) return;
            this._selectedAgentId = agent.id;
            // Absolute path + search: index.html's `<base href="/">` would
            // otherwise resolve a bare `#agent=` to `/`, dropping `/m/` and the query.
            history.replaceState(null, '', `${location.pathname}${location.search}#agent=${encodeURIComponent(agent.id)}`);
        }));
        this._eventUnsubscribers.push(eventBus.on('agent:deselected', () => {
            this._selectedAgentId = null;
            if (location.hash.startsWith('#agent=')) {
                history.replaceState(null, '', location.pathname + location.search);
            }
        }));
        this._eventUnsubscribers.push(eventBus.on('agent:superseded', ({ fromId, agent } = {}) => {
            if (!fromId || !agent?.id) return;
            const match = /^#agent=(.+)$/.exec(location.hash);
            let hashId = null;
            if (match) {
                try { hashId = decodeURIComponent(match[1]); } catch { hashId = null; }
            }
            if (this._selectedAgentId === fromId || hashId === fromId) {
                this._focusAgentById(agent.id);
            }
        }));
        this._eventUnsubscribers.push(eventBus.on('ws:focus', ({ sessionId, mode } = {}) => {
            this._focusAgentById(sessionId, { mode });
        }));
        this._eventUnsubscribers.push(eventBus.on('ws:message', (data) => {
            if (data?.type !== 'focus-external-result' || data.ok !== false) return;
            if (data.reason === 'busy' || data.reason === 'rate_limited') return;
            if (data.reason === 'unconfigured') {
                this.toast?.show('Hobotnica bridge is not configured', 'warning');
            } else if (data.reason === 'unreachable' || data.reason === 'timeout') {
                this.toast?.show('Could not reach Hobotnica', 'warning');
            } else {
                this.toast?.show('Hobotnica cockpit is not open', 'warning');
            }
        }));
        const consumePendingFocus = () => {
            const pending = this._pendingFocusAgent;
            if (!pending) return;
            if (Date.now() > pending.until) {
                this._pendingFocusAgent = null;
                return;
            }
            const target = this.world?.agents?.get?.(pending.id);
            if (target && !target.isDeparted) {
                this._pendingFocusAgent = null;
                this._focusAgentById(target.id, { mode: pending.mode });
            }
        };
        this._eventUnsubscribers.push(eventBus.on('agent:added', consumePendingFocus));
        this._eventUnsubscribers.push(eventBus.on('ws:update', consumePendingFocus));
        this._onHashChange = () => this._applyDeepLink();
        window.addEventListener('hashchange', this._onHashChange);
    }

    _focusAgentById(sessionId, { mode } = {}) {
        const id = typeof sessionId === 'string' ? sessionId.trim() : '';
        if (!id || this._destroyed) return false;
        const agent = this.world?.agents?.get?.(id);
        if (!agent) {
            this._pendingFocusAgent = { id, mode, until: Date.now() + 5000 };
            return false;
        }
        this._pendingFocusAgent = null;
        emitAgentSelected(agent);
        if (mode !== 'follow' && this.renderer?._worldModeActive) {
            this.renderer.frameWorldAgent?.(agent.id);
        }
        return true;
    }

    _focusExternalAgent(agent) {
        if (agent?.isRemote) return;
        const meta = agent?.hobotnica;
        if (!meta?.threadId || !this.wsClient) return;
        this.wsClient.send({
            type: 'focus-external',
            threadId: meta.threadId,
            ...(meta.subagentId ? { subagentId: meta.subagentId } : {}),
            ...(meta.childThreadId ? { childThreadId: meta.childThreadId } : {}),
            ...(meta.instanceId ? { instanceId: meta.instanceId } : {}),
            sessionId: agent.id,
        });
    }

    _applyDeepLink() {
        const match = /^#agent=(.+)$/.exec(location.hash);
        if (!match) return;
        let agentId;
        try {
            agentId = decodeURIComponent(match[1]);
        } catch {
            return;
        }
        this._focusAgentById(agentId);
    }

    _bindChronicleSignals() {
        if (this._chronicleSignalsBound) return;
        this._chronicleSignalsBound = true;
        this._eventUnsubscribers.push(eventBus.on('chronicle:milestone', (monument) => {
            this.auroraGate?.recordMilestone(monument);
            this._trackChronicleTask(this.auroraGate?.evaluate(Date.now(), {
                release: monument?.kind === 'release',
                majorVerified: monument?.kind === 'verified' && monument?.weight === 'major',
            }).then((result) => {
                if (result === 'fire') {
                    eventBus.emit('chronicle:aurora', { ts: Date.now(), reason: monument?.kind || 'milestone' });
                }
            }).catch(() => {}));
        }));

        this._eventUnsubscribers.push(eventBus.on('usage:updated', (usage) => {
            this.latestUsage = usage;
            this.renderer?.setQuotaState?.(usage);
            const fiveHour = Number(usage?.quota?.fiveHour);
            if (usage?.quotaAvailable !== false && Number.isFinite(fiveHour) && fiveHour > QUOTA_THROTTLE_RATIO) {
                eventBus.emit('quota:throttled', {
                    fiveHour, fiveHourResetsAt: usage.quota.fiveHourResetsAt, ts: Date.now(),
                });
            }
            this._trackChronicleTask(this.auroraGate?.handleUsageUpdate(usage).then((result) => {
                if (result === 'fire') {
                    eventBus.emit('chronicle:aurora', { ts: Date.now(), reason: 'quota-rollover' });
                }
            }).catch(() => {}));
        }));
        // `chronicle:aurora` is the audio cue's (BgmDirector, SignalDirector):
        // the sky never answers to the Chronicle or any agent event (V3).
    }

    _trackChronicleTask(task) {
        if (!task || typeof task.finally !== 'function') return task;
        const tasks = this._chronicleTasks;
        tasks.add(task);
        task.then(
            () => tasks.delete(task),
            () => tasks.delete(task),
        );
        return task;
    }

    _bindResize() {
        this._worldCanvasHost?.dispose();
        this._worldCanvasHost = bindWorldCanvasHost({
            getRenderer: () => this.renderer,
            getModeManager: () => this.modeManager,
            isDestroyed: () => this._destroyed,
            consumeReturnPose: () => this._worldReveal?.consumeReturnPose?.() || null,
        });
        this._resizeWorldCanvas = this._worldCanvasHost?.resize || null;
    }

    _installPerfDebugHelper() {
        this._perfDebugDispose?.();
        this._perfDebugDispose = installPerfDebugHelpers({
            getRenderer: () => this.renderer,
            getClientPerfMetrics: () => this.clientPerfMetrics,
        });
    }

    _applyI18n() {
        document.querySelectorAll('[data-i18n]').forEach(el => {
            const key = el.dataset.i18n;
            const val = i18n.t(key);
            if (typeof val === 'string') {
                el.textContent = val;
            }
        });
    }

    destroy() {
        if (this._destroyPromise) return this._destroyPromise;
        this._destroyed = true;
        if (this._locateFrame != null) {
            cancelAnimationFrame(this._locateFrame);
            this._locateFrame = null;
        }
        this._destroyPromise = (async () => {
            await this._cleanupOwned();
            if (this._bootState !== 'failed') this._bootState = 'destroyed';
        })();
        return this._destroyPromise;
    }

    _cleanupOwned() {
        if (this._cleanupPromise) return this._cleanupPromise;
        this._cleanupPromise = this._cleanupOwnedOnce();
        return this._cleanupPromise;
    }

    async _cleanupOwnedOnce() {
        const renderer = this.renderer;
        const store = this.chronicleStore;
        const worldCanvas = this._worldCanvasHost?.getCanvas?.() || document.getElementById('worldCanvas');
        const worldFxCanvas = document.getElementById('worldFxCanvas');
        const worldOverlayCanvas = document.getElementById('worldOverlayCanvas');
        const removeDocumentListener = typeof document.removeEventListener === 'function'
            ? document.removeEventListener.bind(document) : null;

        const dispose = (...callbacks) => new DisposerRegistry('App').add(...callbacks).dispose();
        dispose(
            () => this._bootController?.abort(),
            () => this._providerController?.abort(),
            () => {
                if (typeof window?.clearInterval === 'function') window.clearInterval(this._chroniclePruneInterval);
            },
        );
        this._chroniclePruneInterval = null;
        dispose(
            () => this._loomMiniatureResolver?.clearCache?.(),
            () => { if (this._locateFrame != null) cancelAnimationFrame(this._locateFrame); },
            () => { if (this._loadRendererRetryHandle) cancelAnimationFrame(this._loadRendererRetryHandle); },
            () => { if (this._centerCameraHandle) cancelAnimationFrame(this._centerCameraHandle); },
        );
        this._loomMiniatureResolver = null;
        this._locateFrame = null;
        this._stripAttentionId = null;
        this._loadRendererRetryHandle = null;
        this._loadRendererRetryScheduled = false;
        this._centerCameraHandle = null;

        dispose(...this._eventUnsubscribers.splice(0));
        dispose(
            () => this._globalKeydownDispose?.(),
            () => document.getElementById('btnModeDashboard')?.removeEventListener?.('click', this._onDashboardIntent, true),
            () => removeDocumentListener?.('click', this._onDeferredModalIntent, true),
            () => removeDocumentListener?.('keydown', this._onDeferredModalIntent, true),
            () => this._detachDeferredActivity?.(),
        );
        this._onGlobalKeydown = null;
        this._globalKeydownDispose = null;
        this._onDashboardIntent = null;
        this._onDeferredModalIntent = null;
        this._onDeferredInteractionClick = null;
        this._onDeferredInteractionKeydown = null;
        this._deferredSelectionIntent = null;
        this._pendingActivitySelection = null;
        dispose(
            () => this._readControlCleanup?.(),
            () => this._cameraModeCleanup?.(),
            () => this._worldDockCleanup?.(),
            () => this._bootSurfaces?.dispose(),
            () => this._worldReveal?.dispose(),
            () => this._worldFrameRecoveryDispose?.(),
        );
        this._bootSurfaces = null;
        this._worldReveal = null;
        this._worldFrameRecoveryDispose = null;
        this._villageBound = false;
        this._foundationReady = false;
        this._deferredActivityBound = false;
        this._characterAssetsBound = false;
        this._chronicleSignalsBound = false;
        this._agentFollowBound = false;
        this._deepLinkBound = false;
        this._usageRequested = false;
        this.villageState = initialVillageState();
        dispose(resetAgentSelection);
        // The module registries belong to the app that booted them.
        if (this._ownsModuleRegistries) {
            this._ownsModuleRegistries = false;
            dispose(uninstallRepoColors, uninstallVerifiedOutcomeMemory);
        }

        dispose(
            () => this._worldCanvasHost?.dispose(),
            () => window.removeEventListener?.('pagehide', this._onPageHide),
            () => window.removeEventListener?.('hashchange', this._onHashChange),
        );
        this._worldCanvasHost = null;
        this._onPageHide = null;
        this._onHashChange = null;
        this._pendingFocusAgent = null;
        this._selectedAgentId = null;

        dispose(
            () => this.sessionWatcher?.stop?.(),
            () => this.wsClient?.disconnect?.(),
            () => this.agentManager?.stop?.(),
            () => this.agentSimulator?.stop?.(),
            () => this.notificationService?.destroy?.(),
            () => this.attentionService?.destroy?.(),
        );
        const writeDrain = dispose(
            () => this.chronicleLog?.stop?.(),
            () => this.spendLedger?.stop?.(),
        );
        dispose(
            () => this._stopDashboardObservers(),
            () => this.activityPanel?.destroy?.(),
            () => this.dashboardRenderer?.destroy?.(),
            () => this.chroniclePanel?.destroy?.(),
            () => sessionDetailsService.clear(),
            () => this.modeManager?.destroy?.(),
            () => this.sidebar?.destroy?.(),
        );
        const topBarStop = dispose(() => this.topBar?.destroy?.());
        dispose(() => this.modal?.destroy?.());
        dispose(
            () => this.toast?.destroy?.(),
            () => this.moodService?.stop?.(),
        );

        const storeStops = dispose(
            () => this.biographyService?.stop?.(),
            () => this.affinityService?.stop?.(),
        );
        const storeTasks = [storeStops, this._chroniclePruneState.promise, ...this._chronicleTasks];

        dispose(() => renderer?.pauseForVisibility?.());
        const rendererDrain = dispose(
            () => renderer?.drainChronicleUpdates?.(),
            () => {
                const trail = renderer?.trailRenderer;
                if (typeof trail?.dispose === 'function') return trail.dispose();
                if (typeof trail?.drain === 'function') return trail.drain();
                return trail?.flush?.();
            },
        );
        await this._settleLifecycleTasks([rendererDrain]);
        dispose(
            () => renderer?.hide?.(),
            ...[worldCanvas, worldFxCanvas, worldOverlayCanvas].filter(Boolean).map(canvas => () => {
                canvas.width = 0;
                canvas.height = 0;
            }),
        );
        const assetsDispose = dispose(() => this.assets?.dispose?.());

        // The write producers must finish before IndexedDB closes.
        await writeDrain;
        await this._settleLifecycleTasks(storeTasks);
        await this._settleLifecycleTasks([topBarStop, assetsDispose]);
        dispose(() => store?.close?.());

        if (typeof window !== 'undefined') {
            if (window.__chronicle === store) delete window.__chronicle;
            if (window.__claudeVilleApp === this) delete window.__claudeVilleApp;
            // Stop before unpublishing: the collector owns a PerformanceObserver and
            // a pending-delta ring that must not outlive the app instance.
            dispose(() => this.clientPerfMetrics?.stop?.());
            dispose(() => this._perfDebugDispose?.());
            this._perfDebugDispose = null;
        }

        this.renderer = null;
        this.dashboardRenderer = null;
        this._dashboardObservers = null;
        this._modeIntent = 0;
        this.activityPanel = null;
        this.assets = null;
        this.sessionWatcher = null;
        this.agentSimulator = null;
        this.notificationService = null;
        this.attentionService = null;
        this.chronicleLog = null;
        this.chroniclePanel = null;
        this.spendLedger = null;
        this.modeManager = null;
        this.sidebar = null;
        this.topBar = null;
        this.modal = null;
        this.toast = null;
        this.chronicleStore = null;
        this.auroraGate = null;
        this.biographyService = null;
        this.moodService = null;
        this.affinityService = null;
        this.agentManager = null;
        this.wsClient = null;
        this.dataSource = null;
        this.world = null;
        this.latestUsage = null;
        this._chroniclePruneState.promise = null;
        this._chronicleTasks.clear();
        this._resizeWorldCanvas = null;
        this._bootController = null;
        this._providerController = null;
        this._pendingProviderRefresh = null;
        this._rendererModulePromise = null;
        this._dashboardModulePromise = null;
        this._dashboardLoadPromise = null;
        this._activityPanelLoadPromise = null;
        this._chroniclePanelLoadPromise = null;
        this._stylesheetPromises.clear();
    }

    async _settleLifecycleTasks(tasks, timeoutMs = LIFECYCLE_DRAIN_TIMEOUT_MS) {
        const pending = tasks.filter(task => task && typeof task.then === 'function');
        if (!pending.length) return;
        let timeoutHandle = null;
        await Promise.race([
            Promise.allSettled(pending),
            new Promise(resolve => {
                timeoutHandle = window.setTimeout(resolve, timeoutMs);
            }),
        ]);
        if (timeoutHandle !== null) window.clearTimeout(timeoutHandle);
    }
}

function bootVillage() {
    const app = new App();
    window.__claudeVilleApp = app;
    app.boot();
}

// Module scripts normally run after parsing. Only an early import needs to
// wait for the DOM, never for unrelated images and other window load events.
if (globalThis.document?.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootVillage, { once: true });
} else if (globalThis.document?.readyState) {
    bootVillage();
}
