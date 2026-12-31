import { TILE_WIDTH, TILE_HEIGHT, MAP_SIZE } from '../../config/constants.js';
import { WORLD_BODY_FONT_11 } from '../../config/theme.js';
import { gitEventSources } from '../shared/GitEventIdentity.js';
import { normalizeBuildingType, VISIT_OVERFLOW_TILES } from '../../config/buildings.js';
import { APPROACH_FILES, REST_SEATS, VILLAGE_GATE } from '../../config/townPlan.js';
import { AMBIENT_SCENIC_POINTS, DISTRICT_PROPS } from '../../config/scenery.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { isAttentionStatus } from '../../domain/services/StatusResolver.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { repoProfile } from '../shared/RepoColor.js';
import { Camera } from './Camera.js';
import { createMotionClock } from './MotionClock.js';
import { AMBIENT_FRAME_PACING, FAST_VESSEL_PX_PER_FRAME, MAX_FRAME_SCALE, MAX_SIMULATION_MS, ambientFrame } from './FramePacing.js';
import { takeLiveMoment } from './EffectStamps.js';
import {
    createFrameEnvelope,
    recordFrameEnvelope,
    enableFrameEnvelopeRings,
    snapshotFrameEnvelope,
    getClientPerfMetrics,
    percentileAtSnapshot,
} from '../shared/ClientPerfMetrics.js';
import { HARBOR_FOCUS_FLEET_EVENT } from '../shared/HarborLedger.js';
import {
    DEFAULT_SPEECH_DISPLAY,
    HDR_HIGHLIGHTS_EVENT,
    SIGNAGE_EVENT,
    SPEECH_DISPLAY_EVENT,
    SURFACE_RELIEF_EVENT,
    normalizeSpeechDisplay,
    publishDisplayStatus,
    readHdrHighlights,
    readSignageMode,
    readSpeechDisplay,
    readSurfaceRelief,
} from '../shared/DisplaySettings.js';
import { readDisplayMedia, setOverlayInksP3, watchDisplayMedia } from './DisplayColor.js';
import { CameraDirector } from './CameraDirector.js';
import { ParticleSystem } from './ParticleSystem.js';
import { AgentSprite } from './AgentSprite.js';
import { BuildingSprite, lampsLitAt } from './BuildingSprite.js';
import { VillageCalendar } from './VillageCalendar.js';
import { IsleLandmarks } from './IsleLandmarks.js';
import { BehaviorTelemetry } from './BehaviorTelemetry.js';

import { SceneryEngine } from './SceneryEngine.js';
import { Pathfinder } from './Pathfinder.js';
import { createWalkClearance } from './WalkClearance.js';
import { BridgeTrafficController } from './BridgeTrafficController.js';
import { SpriteRenderer } from './SpriteRenderer.js';
import { DIRECTIONS, dirFromVelocity } from './SpriteSheet.js';
import { SkyRenderer } from './SkyRenderer.js';
import { AtmosphereState } from './AtmosphereState.js';
import { WeatherRenderer } from './WeatherRenderer.js';
import { WildlifeRenderer } from './WildlifeRenderer.js';
import { canopyPlan, FoliageRenderer, treeSpriteKey } from './FoliageRenderer.js';
import { PropWinter, WINTER_PROPS } from './PropWinter.js';
import { SeasonalAmbience, phenologyForAtmosphere, seasonTokenForAtmosphere } from './SeasonalAmbience.js';
import { ambientEventsForHost, ambientDebugSnapshot } from './AmbientEvents.js';
import { ChimneySmoke } from './ChimneySmoke.js';
import { setPennantWeather } from './PixelPennant.js';
import { openGroundTiles } from './AmbientGround.js';
import { GROUND_CLASS, installGroundBake } from './GroundBake.js';
import { drawSunLift } from './RakingLight.js';
import { shadeFieldBufferBytes } from './ShadeField.js';
import { OCEAN_HORIZON_WORLD_Y } from './SeaContract.js';
import { coastDistanceProbe, registerCoastBake, riverCurrentAt } from './CoastBake.js';
import { drawCanvasWaterMood } from './CoastMood.js';
import { drawOuterOcean } from './OuterOcean.js';
import { canvasWaterBudget, drawCanvasWaterState } from './CanvasWaterState.js';
import { REVEAL_SAMPLE_H, REVEAL_SAMPLE_W, sampleRevealBands, sampleRevealBandsAsync } from './RevealBands.js';
import { Compositor } from './Compositor.js';
import { HarborTraffic } from './HarborTraffic.js';
import { BridgeLanterns } from './BridgeLanterns.js';
import { LandmarkActivity } from './LandmarkActivity.js';
import { AgentEventStream } from './AgentEventStream.js';
import { bindSquadNotice } from './SquadNotice.js';
import { VERIFIED_OUTCOME_EVENT } from '../../domain/services/VerifiedOutcome.js';
import { RelationshipState } from './RelationshipState.js';
import { RitualConductor } from './RitualConductor.js';
import { VisitIntentManager } from './VisitIntentManager.js';
import VisitTileAllocator, { COMMAND_QUEUE_BUILDING_TYPE, REST_SEAT_BUILDING_TYPE } from './VisitTileAllocator.js';
import { LABEL_MAX_SPEAKERS, OVERLAY_GRID_CELL, OverlayOccupancyGrid } from './SlotAuction.js';
import { scenicScoreBias } from './DayRoutine.js';
import { getPulsePriority } from './PulsePolicy.js';
import { getActiveMarkGovernor, MarkGovernor, setActiveMarkGovernor } from './MarkGovernor.js';
import { CouncilRibbon } from './CouncilRibbon.js';
import { InspectionGlass, GLASS_EVENT, readGlassSetting } from './InspectionGlass.js';
import { postcardFrame, strikePostcard } from './Postcard.js';
import { applyTeamPlazaPreferences, getCouncilRingDiagnostics } from './CouncilRing.js';
import { ArrivalDepartureController } from './ArrivalDeparture.js';
import { BUILDING_EVENTS } from '../../domain/events/DomainEvent.js';
import { ChronicleMonuments } from './ChronicleMonuments.js';
import { TrailRenderer } from './TrailRenderer.js';
import { VillageDirector } from './VillageDirector.js';
import { VILLAGE_SURFACES, spillContact, supportHeight } from './SurfaceProjection.js';
import { tileToWorld, buildingCenterToWorld, tileToWorldElevated } from './Projection.js';
import { createThoughtCandidatePool } from './ThoughtColumn.js';
import { StaticPropSprite } from './StaticPropDrawables.js';
import { setRestSeatVisualBeat } from './RestSeats.js';
import { worldEffectLevel } from './postfx/PostFxLadder.js';
import { renderWorldFrame } from './WorldFrameRenderer.js';
import { snapshotWebglFence } from './gpu/WebglProbe.js';
import { installDelegateMethods } from './installDelegateMethods.js';
import { worldBackendController } from './WorldBackendController.js';
import {
    WORLD_FRAME_ERROR_REPORT_INTERVAL_MS,
    WORLD_FRAME_MAX_CONSECUTIVE_FAILURES,
    destroyWorld,
    initializeWorldLifecycle,
    invalidateViewportCaches,
    resumeAfterFrameFailure,
    setWorldModeActive,
    startWorld,
    worldLifecycle,
} from './WorldLifecycle.js';
import {
    ARTIFACT_MIN_ZOOM,
    CAIRN_DOOR_ZONE_CAP,
    CAIRN_VIEW_CAP,
    admitReportCairn,
    assignWorkflowRibbons,
    resolveCarriedArtifact,
    selectCarriedArtifacts,
} from './CarriedArtifact.js';
import { effectBudgetMode } from './gpu/GpuWorldPolicy.js';
import { poolReceiverMaskPixels } from './CanvasPoolMask.js';
import { emitterCutsVolatilePixels } from './EmitterCuts.js';
import {
    drawCanvasGradeGain,
    drawCanvasGradeGamma,
    drawCanvasGradeLift,
    drawCanvasGradeSaturation,
} from './CanvasGrade.js';
import { createLoneCloudPose, drawCloudShadowCourses, loneCloudPose } from './CloudShadowCourses.js';
import {
    CANVAS_BUDGET,
    canvasMapPixelCount,
    canvasPixelCount,
    gpuResourceAccounting,
    canvasDpr,
    unifiedRendererResourceAccounting,
} from './CanvasBudget.js';
import {
    NICKNAME_CACHE_LIMIT,
    agentRosterController,
    initializeAgentRosterState,
    isAgentDeparted,
} from './AgentRosterController.js';
import {
    canvasGradeFor,
    canvasPoolLights,
    initializeCanvasPoolLights,
} from './CanvasPoolLights.js';
import { framingSubjects } from './FramingSubjects.js';
import { weatherSurfaceMarks } from './WeatherSurfaceMarks.js';
import { LIGHT_FADE_COLOR_CACHE_LIMIT, LIGHT_COLOR_RGB_CACHE_LIMIT, worldLightSources } from './WorldLightSources.js';
import { isSelectableSprite, worldInput } from './WorldInput.js';
import { overlaySlotPlanner } from './OverlaySlotPlanner.js';
import { terrainSceneBuild } from './TerrainSceneBuild.js';
import { crowdStepper, PORTAL_COLD_SETTLE_LIMIT } from './CrowdStepper.js';

export { GATE_ENTRY_LANES } from './CrowdStepper.js';

function snapshotWorldAgents(world, target) {
    target.length = 0;
    const agents = world?.agents?.values?.();
    if (!agents) return target;
    for (const agent of agents) target.push(agent);
    return target;
}

// Mirror VisitTileAllocator._lineSlot's FIFO order once per busy door.
function readVisitLine(reservations, buildingType, now) {
    const waiting = [];
    let inside = 0;
    for (const reservation of reservations.values()) {
        if (reservation.buildingType !== buildingType || reservation.expiresAt <= now) continue;
        if (reservation.line) waiting.push(reservation);
        else inside++;
    }
    waiting.sort((a, b) => a.queuedAt - b.queuedAt || a.queueSeq - b.queueSeq);
    // Advance a gap from the front. Bidding for the entire tail at once
    // would send it back to places still occupied by its predecessors.
    const fileLength = APPROACH_FILES[buildingType]?.length || 0;
    const ringLength = VISIT_OVERFLOW_TILES[buildingType]?.length || 0;
    const held = new Set(waiting.map(entry => entry.slotId));
    const next = waiting.find((reservation, rank) => {
        if (reservation.queueIndex !== rank) return true;
        if (rank >= fileLength + ringLength) return false;
        const expected = rank < fileLength ? `${buildingType}:line:${rank}`
            : `${buildingType}:ring:${rank - fileLength}`;
        return reservation.slotId !== expected && !held.has(expected);
    });
    return { waiting, inside, next, ranks: new Map(waiting.map((entry, i) => [entry, i])) };
}

function nearestBuildingDoorKey(buildings, footX, footY) {
    if (!buildings) return null;
    const list = typeof buildings.values === 'function' ? buildings.values() : buildings;
    let bestKey = null;
    let bestDistSq = Infinity;
    for (const building of list) {
        if (!building) continue;
        const point = building.entrance
            ? tileToWorld(building.entrance.tileX, building.entrance.tileY)
            : buildingCenterToWorld(building);
        if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
        const dx = footX - point.x;
        const dy = footY - point.y;
        const distSq = dx * dx + dy * dy;
        if (distSq < bestDistSq) {
            bestDistSq = distSq;
            bestKey = String(building.type || building.id || `${point.x},${point.y}`);
        }
    }
    return bestKey;
}

// Covers the tallest selected bubble stack plus the sprite body. Agents beyond
// this screen-space apron cannot contribute pixels to the viewport.
const AGENT_SCREEN_CULL_MARGIN = 420;
const SLOW_SYSTEMS_INTERVAL_MS = 250;
const STATIONARY_COHORTS = 4;
// AgentMotionController advances at most MAX_FRAME_SCALE per update.
const MAX_DWELL_STEP_MS = MAX_SIMULATION_MS;
const STATIONARY_OVERLAP_INTERVAL_MS = 420;
// 2.4 — affinity proximity: how often ally pairs are re-evaluated.
const AFFINITY_PROXIMITY_INTERVAL_MS = 5000;
// Canvas counterpart to the GPU wetness shader's four-pixel ordered dither.
// Keep the same 2x2 Bayer ordering so the two paths share the same stepped
// visual grammar without introducing a second pattern.
export function orderedDither4(x = 0, y = 0) {
    const px = Math.floor(Number(x) || 0);
    const py = Math.floor(Number(y) || 0);
    return ((px + 2 * py) & 3) / 3;
}

// The Chronicle stores the live walker's floor together with its plan coordinates.
class WorldTrailRenderer extends TrailRenderer {
    _addSample(sample, pending) {
        if (pending && sample) {
            const sprite = this.sprites?.get(sample.agentId);
            sample.surfaceId = sprite?._surfaceIdAt?.(sample.tileX, sample.tileY) ?? sprite?.surfaceId
                ?? this.world?.agents?.get(sample.agentId)?.position?.surfaceId
                ?? VILLAGE_SURFACES.resolveLegacySurface(sample.tileX, sample.tileY)?.surfaceId;
        }
        return super._addSample(sample, pending);
    }
}

export class IsometricRenderer {
    constructor(world, options = {}) {
        this.world = world;
        this.surfaceRegistry = VILLAGE_SURFACES;
        this._spillwaySplashes = this.surfaceRegistry.spills.map(spill => {
            const { pool } = spillContact(spill, this.surfaceRegistry);
            const [a, b] = spill.edge;
            return { ...pool, slope: a[1] === b[1] ? 1 : -1 };
        });
        this.replay = options.replay || null;
        this.assets = options.assets || null;
        this.sprites = this.assets ? new SpriteRenderer(this.assets) : null;
        installGroundBake(this);
        registerCoastBake(this);
        this.compositor = this.assets ? new Compositor(this.assets) : null;
        this.canvas = null;
        this.ctx = null;
        this.fxCanvas = null;
        this.overlayCanvas = null;
        this.overlayCtx = null;
        this.postFx = null;
        this.postFxFeed = null;
        this.gpuWorld = null;
        this.worldRendererMode = 'canvas';
        this.worldBackendReason = null;
        this.worldBackendNotes = null;
        this._backendSessionNote = null;
        this._backendSelection = null;
        this._pendingWebGpu = null;
        this._worldSwap = null;
        // A failed WebGPU world's WebGL2 fallback while it is being built off
        // the frame (`_fallBackFromWebGpu`); the loop holds the last frame.
        this._fallbackPrep = null;
        this._postFxCanvasVisible = null;
        this.camera = null;
        this.cameraDirector = null;
        this.particleSystem = new ParticleSystem();
        this.buildingRenderer = this.assets
            ? new BuildingSprite(this.assets, this.sprites, this.particleSystem)
            : null;
        this.harborTraffic = new HarborTraffic({ sprites: this.sprites });
        this._harborSemanticsTimer = null;
        this.visitIntentManager = new VisitIntentManager({ world: this.world });
        this.visitTileAllocator = new VisitTileAllocator();
        this.atmosphereState = new AtmosphereState(this.replay
            ? { nowProvider: () => new Date(this.replay.replayClock.now) } : undefined);
        this.skyRenderer = new SkyRenderer({ assets: this.assets });
        this.weatherRenderer = new WeatherRenderer();
        // Weather renderer needs the AssetManager so its sprite-stamp helpers
        // (rain splashes, water ripples) can resolve atmosphere.* asset IDs.
        // Method is defensively optional because it only landed alongside the
        // stamp helpers.
        this.weatherRenderer.setAssets?.(this.assets);
        // Seasonal ambient particles (snow/petals/fireflies/leaves) routed
        // into the shared ParticleSystem. Atmosphere snapshot is captured
        // per-frame onto _lastAtmosphere by WorldFrameRenderer; fall back to
        // the raw AtmosphereState snapshot before the first frame runs.
        this.seasonalAmbience = new SeasonalAmbience({
            particleSystem: this.particleSystem,
            atmosphereStateGetter: () => this._lastAtmosphere ?? this.atmosphereState?.snapshot?.() ?? null,
            motionScaleGetter: () => this.motionScale ?? 1,
            viewportProvider: () => ({
                x: 0,
                y: 0,
                width: (this.canvas?.width ?? 0) / (this._screenDpr?.() || 1),
                height: (this.canvas?.height ?? 0) / (this._screenDpr?.() || 1),
            }),
            // C2 — anchor petal/leaf drift to visible tree canopies and
            // butterflies to flower tiles; snow falls anywhere in view. The
            // camera maps them into world space and gates the zoom budget.
            anchorsProvider: (kind) => this._seasonalDriftAnchors(kind),
            cameraGetter: () => this.camera,
            // BI-4 — the gust field's clock, and the river's current where a
            // falling leaf lands (the coast bake's water fields).
            motionTimeGetter: () => this.motionTimeMs || 0,
            riverCurrentAt: (x, y) => riverCurrentAt(this, x, y),
        });
        this.landmarkActivity = new LandmarkActivity({ world: this.world, sprites: this.sprites });
        this.chronicleStore = options.chronicleStore || null;
        this.modal = options.modal || null;
        // Application-layer services wired in App.js. All optional: the
        // renderer degrades to its pre-metaphor behavior when absent.
        this.moodService = options.moodService || null;
        this.biographyService = options.biographyService || null;
        this.affinityService = options.affinityService || null;
        initializeAgentRosterState(this);

        this._chronicleChannelListener = null;
        this.agentEventStream = null;
        this.relationshipState = null;
        this.ritualConductor = null;
        this.arrivalDeparture = null;
        this.chronicleMonuments = null;
        this.trailRenderer = null;
        this.villageDirector = new VillageDirector(this.world);
        this.pulsePriority = getPulsePriority();
        // #2 — value-hierarchy mark governor. Published as the active singleton
        // so the decorative draw paths (AgentSprite/CouncilRing/director overlay)
        // can consult it without the frame orchestrator threading it through.
        this.markGovernor = new MarkGovernor();
        setActiveMarkGovernor(this.markGovernor);
        this.gateDoorsOpen = false;
        this._gateDoorsOpenUntilMs = 0;
        this._gateDoorStateSprites = [];
        this._sortedSprites = [];
        this._allSpritesSnapshot = [];
        this._visibleSortedSprites = [];
        this._visibleSpriteCandidates = new Set();
        this._movingSprites = [];
        this._pairBuckets = new Map();
        this._pairColumnPool = [];
        this._pairBucketPool = [];
        this._pairIds = new Map();
        this._pairIdentityRanks = new Map();
        this._pairDuplicatePairs = new Map();
        this._spritesNeedSort = true;
        this._overlayPrioritizedSprites = [];
        this._overlayBubbleSprites = [];
        this._overlayBubbleOrder = [];
        this._overlayBubbleBaseRects = [];
        this._overlayBubbleClusters = [];
        this._overlayBubbleClusterCount = 0;
        this._overlayBubbleGroups = new Map();
        this._agentLabelHitRects = [];
        this._overlayRegionCounts = new Map();
        this._attentionWorldRects = [];
        this._attentionLayout = null;
        this._overlayNameRects = [];
        this._overlayNameGrid = this._createRectGrid();
        this._overlayClusterGrid = this._createRectGrid();
        // W5-C — shared 96 px flat typed-array overlay occupancy grids and
        // reusable ThoughtColumn candidate pool (zero per-frame allocations).
        this._overlayOccupancyGrid = new OverlayOccupancyGrid({ cellSize: OVERLAY_GRID_CELL });
        this._attentionOccupancyGrid = new OverlayOccupancyGrid({ cellSize: OVERLAY_GRID_CELL });
        this._thoughtCandidatePool = createThoughtCandidatePool(LABEL_MAX_SPEAKERS);
        this._labelAuctionStats = {
            frames: 0,
            plaques: 0,
            attention: 0,
            speakers: 0,
            placed: 0,
            filtered: 0,
            iterations: 0,
            totalPlaced: 0,
            totalFiltered: 0,
        };
        // W5-C — preallocated reusable ORCA crowd pools (zero per-frame heap churn).
        this._orcaPools = null;
        this._ensureOrcaPools();
        this._laneTiles = new Map();
        this._staticPropDrawables = [];
        this._drawables = [];
        this._familiarMoteDrawables = [];
        this._harborPendingSignature = null; // so the first state goes out even when empty
        initializeWorldLifecycle(this);
        // FP-1b — the ambient (30 fps) cadence: the last frame's verdict, the
        // camera it was judged on, and the last pointer input (rAF timebase).
        this._ambientHint = false;
        this._ambientCamera = { x: NaN, y: NaN, zoom: NaN };
        this._pointerInputAt = -Infinity;
        this.terrainCache = null;
        this.terrainCacheBounds = null;
        this.terrainCacheKey = '';
        this._cancelTerrainRestage();
        this.terrainCacheMeta = null;
        this._terrainCacheLimitWarningKey = '';
        this.foliageRenderer = new FoliageRenderer(this);
        // 5.2 — flora props' winter states (dormant beds, snow caps).
        this.propWinter = new PropWinter(this);
        this.wildlifeRenderer = new WildlifeRenderer(this);
        this.terrainSeed = [];
        this._motionClock = createMotionClock();
        // 6.1 — building parts and emitter cycles step on the one clock.
        if (this.buildingRenderer) this.buildingRenderer.motionClock = this._motionClock;
        this.waterFrame = 0;
        this.motionQuery = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-reduced-motion: reduce)') : null;
        this.motionScale = this.motionQuery?.matches ? 0 : 1;
        this.ritualConductor = new RitualConductor({ motionScale: this.motionScale });
        this.arrivalDeparture = new ArrivalDepartureController({ motionScale: this.motionScale });
        // The repo stones draw from `assets`.
        this.chronicleMonuments = new ChronicleMonuments({
            store: this.chronicleStore,
            assets: this.assets,
            // 8.2 — the release crown rides the release's own sloop.
            harbor: this.harborTraffic,
        });
        this.harborTraffic?.setActiveBannerProbe?.(() => this.chronicleMonuments?._activeBanners || null);
        // Phase 3.4 — the Maiden Voyage history persists in the Chronicle store.
        this.harborTraffic?.setMetaStore?.(this.chronicleStore);
        this._deferredChronicleBanners = [];
        this._lastChronicleBannerAt = -Infinity;
        // 6.7 — the Chronicle dressing layers read the planter's lifetime ledger;
        // 8.2 (M16) — the Harbor's day pennant reads the release records.
        if (this.buildingRenderer) {
            this.buildingRenderer.chronicleDressing = this.chronicleMonuments.planter.dressing;
            this.buildingRenderer.releaseDay = this.chronicleMonuments;
            // W6.10 — the calendar's landmark dressing (door wreaths).
            this.buildingRenderer.villageCalendar = (this.villageCalendar ||= new VillageCalendar());
        }
        this.trailRenderer = new WorldTrailRenderer({
            store: this.chronicleStore,
            world: this.world,
            sprites: this.agentSprites,
            motionScale: this.motionScale,
            surfaceAt: (worldX, worldY) => this._trailSurfaceAt(worldX, worldY),
        });
        this._visualBeat = null;
        this._workflowRibbons = { byAgentId: new Map(), byParentId: new Map() };
        this._compactionsPrimedOnce = false;
        this.particleSystem.setMotionEnabled(this.motionScale > 0);
        this._onMotionPreferenceChange = (event) => this._setMotionScale(event.matches ? 0 : 1);
        this._motionPreferenceBound = false;
        this._bindMotionPreference();
        initializeCanvasPoolLights(this);
        this.lightGradientCache = new Map();
        this.lightFadeColorCache = new Map();
        this.lightColorRgbCache = new Map();
        this._atmosphereEffectSpriteCache = new Map();
        this._lightFadeColorCacheEvictions = 0;
        this._lightColorRgbCacheEvictions = 0;
        this._frameLightSources = null;
        // Five staggered passes share a 250 ms period. Visits always go first.
        const phase = SLOW_SYSTEMS_INTERVAL_MS / 5;
        this._visitAccumulator = SLOW_SYSTEMS_INTERVAL_MS;
        this._chatMatchAccumulator = 4 * phase;
        this._activityAccumulator = 3 * phase;
        this._crowdStatsAccumulator = 2 * phase;
        this._summaryAccumulator = phase;
        this._nextStationaryCohort = 0;
        this._affinityProximityAccumulator = SLOW_SYSTEMS_INTERVAL_MS / 4;
        this._stationaryOverlapAccumulator = STATIONARY_OVERLAP_INTERVAL_MS / 2;
        this._activeAgentsSnapshot = [];
        this._completedDepartures = [];
        this._rainSplashAccumulator = 0;
        this._localAvoidanceMetrics = {
            laneCorrections: 0,
            separationPushes: 0,
            zeroDistancePairs: 0,
            progressClamps: 0,
            orcaFrames: 0,
            orcaLines: 0,
            strideAdjustments: 0,
            walkClamps: 0,
            waypointAdvances: 0,
        };
        this._crowdStats = this._emptyCrowdStats();
        this._lastAgentCount = 0;
        this._ritualSyncFrame = 0;
        this._lastRitualPoseMode = 'full';
        this.behaviorMetrics = {
            stationaryRetargets: 0,
            stationaryOverlapChecks: 0,
            scenicVisits: 0,
            parentCoherentChildren: 0,
            handoffIntents: 0,
        };
        this.behaviorTelemetry = new BehaviorTelemetry({
            buildingTypes: Array.from(this.world?.buildings?.values?.() || [], building => building.type),
        });
        this._chronicleNextUpdateAt = 0;
        this._chronicleUpdating = false;
        this._chronicleUpdatePromise = null;
        this._idleFrameDirty = true;
        this._idleLastRenderCamera = { x: NaN, y: NaN, zoom: NaN };
        this._idleResourceWorkObserved = false;
        this._harborFailedPushState = null;
        this._activeWorkingCount = 0;
        this._performanceSamples = null;
        this._frameEnvelope = createFrameEnvelope();
        this._frameTimer = null;
        this._frameHealthHelper = null;
        this._installFrameHealthHelper();

        // Generate deterministic terrain seed so the village keeps its geography across reloads.
        for (let y = 0; y < MAP_SIZE; y++) {
            for (let x = 0; x < MAP_SIZE; x++) {
                this.terrainSeed.push(this._tileNoise(x, y));
            }
        }

        // Path tiles (near buildings)
        this.pathTiles = new Set();
        this.townSquareTiles = new Set();
        this.mainAvenueTiles = new Set();
        this.avenueTiles = new Set();
        this.dirtPathTiles = new Set();
        this.busyWalkTiles = new Set();
        this.commandCenterRoadTiles = new Set();
        this._generatePaths();

        // Scenery (water, shorelines, bridges, vegetation, rocks)
        this.scenery = new SceneryEngine({
            world: this.world,
            terrainSeed: this.terrainSeed,
            tileNoise: (x, y) => this._tileNoise(x, y),
            smoothNoise: (x, y, scale) => this._smoothNoise(x, y, scale),
        });
        this.waterTiles = this.scenery.getWaterTiles();
        this.shoreTiles = this.scenery.getShoreTiles();
        this.wetShoreTiles = this.scenery.getWetShoreTiles?.() || new Set();
        this.deepWaterTiles = this.scenery.getDeepWaterTiles();
        this.lagoonWaterTiles = this.scenery.getLagoonWaterTiles();
        this.waterMeta = this.scenery.getWaterMeta?.() || new Map();
        this.harborWaterApronTiles = this._buildHarborWaterApronTiles();

        // Bridges (Task 5): two authored river crossings only.
        this.scenery.generateBridges();
        this.bridgeTiles = this.scenery.getBridgeTiles();
        // Harbor ships moor and sail on the live water (HarborLayout's field).
        this.harborTraffic?.setWaterMask?.(this.waterTiles, this.bridgeTiles);
        this.bridgeLanterns = new BridgeLanterns({ renderer: this });
        this.bridgeSpans = this._buildBridgeSpans();
        this._waterTileDescriptors = this._buildWaterTileDescriptors();
        for (const [key] of Array.from(this.yardTiles.entries())) {
            if (this.waterTiles.has(key) && !this.bridgeTiles.has(key)) {
                this.yardTiles.delete(key);
                if (!this.roadMaterialTiles.has(key)) this.pathTiles.delete(key);
            }
        }
        for (const key of this.bridgeTiles.keys()) {
            this.pathTiles.add(key);
        }
        this._generateFrontageSpurs();
        // Re-classify so newly-pathified bridge and spur tiles take their
        // material. _classifyRoadMaterials *adds* to mainAvenueTiles,
        // dirtPathTiles and busyWalkTiles, so clear first to keep the paved and
        // earth sets exclusive.
        this.mainAvenueTiles.clear();
        this.dirtPathTiles.clear();
        this.busyWalkTiles.clear();
        const command = this._getCommandBuilding();
        const plazaHub = this._commandPlazaHub(command);
        this._classifyRoadMaterials(plazaHub.x, plazaHub.y);
        // 3.3 — scenery keeps the whole old building ring clear even though
        // only the frontage is road now, so trees/boulders/props place exactly
        // as before and never crowd a wall.
        this.sceneryClearTiles = new Set([...this.pathTiles, ...this.yardClearTiles]);

        // Now that bridges are in pathTiles, generate terrain features so
        // bridges don't get tagged with reeds/flowers/stones/mushrooms.
        this.featureTiles = new Map();
        this._generateTerrainFeatures();

        // Flat vegetation (bushes, grass tufts) — populated after terrain features
        // so noise samples don't compete and after bridges so they're skipped.
        this.scenery.generateFlatVegetation(this.sceneryClearTiles, this.bridgeTiles);
        this.bushTiles = this.scenery.getBushTiles();
        this.grassTuftTiles = this.scenery.getGrassTuftTiles();
        this.flowerTiles = this.scenery.getFlowerTiles();

        // Trees (Y-sorted props): clumped 1× trees from SceneryEngine, drawn
        // from the foliage renderer's shared canopy and lean-frame images
        // (plinth-free sprites, one pixel grid, one wind).
        this.scenery.generateTrees(
            this.sceneryClearTiles,
            this.bridgeTiles,
            (tileX, tileY) => this._isInBridgeTreeExclusion(tileX, tileY),
            coastDistanceProbe(this),
            (tileX, tileY) => this._nearMainAvenue(tileX, tileY),
        );
        this.treePropSprites = this.foliageRenderer.createTreeProps(this.scenery.getTreeProps());

        // Boulders (Y-sorted props)
        this.scenery.generateBoulders(this.sceneryClearTiles, this.bridgeTiles);
        this.boulderPropSprites = this.scenery.getBoulderProps().map((b) => {
            // variant 'a' → mossy, 'b' → granite; size driven by scale threshold.
            const species = b.variant === 'b' ? 'granite' : 'mossy';
            const size = (b.scale ?? 1) >= 1.0 ? 'large' : 'small';
            const id = `veg.boulder.${species}.${size}`;
            return new StaticPropSprite({
                tileX: b.tileX,
                tileY: b.tileY,
                id,
                bounds: this._assetPropBounds(id, 0.62),
                splitForOcclusion: false,
                drawFn: (ctx, x, y) => { if (this.sprites) this.sprites.drawSprite(ctx, id, x, y, this._winterPropOpts(id)); },
            });
        });
        this.districtPropSprites = [...this._buildDistrictPropSprites(), ...this._buildTerraceProps()];
        this._staticPropSprites = [
            ...this.treePropSprites,
            ...this.boulderPropSprites,
            ...this.districtPropSprites,
        ];
        for (const sprite of this._staticPropSprites) {
            if (!sprite.terraceFrame && !Number.isFinite(sprite.supportH)) {
                sprite.supportH = supportHeight(sprite.tileX, sprite.tileY, this.surfaceRegistry);
                sprite.y -= sprite.supportH;
            }
        }
        // The cached flora and roofed props (and the bridge's near-rail
        // slices, cut from the bridge image; the gatehouse, whose towers and
        // arch take roof snow; the wall runs, whose walk takes it) that
        // repaint when the winter state steps.
        this._winterPropSprites = this._staticPropSprites.filter((sprite) => WINTER_PROPS[sprite.id]
            || sprite.id === VILLAGE_GATE.id
            || sprite.id?.startsWith?.('civic.pine.')
            || sprite.id?.startsWith?.('quarry.')
            || sprite.id === 'guild.tavern.arbor'
            || sprite.id?.startsWith?.('bridge.rail.')
            || sprite.id?.startsWith?.('village.wall.'));
        this._staticPropDrawables = this._buildStaticPropDrawables();
        this._staticPropFastDrawables = this._buildStaticPropFastDrawables();
        this._staticPropFastFrameDrawables = [];
        this._staticPropVisibleFrameDrawables = [];
        // 3.4 — props are static after init, so the footprint index the
        // name-tag slot clamp queries is built once here.
        this._propFootprintIndex = this._buildPropFootprintIndex(this._staticPropSprites);

        // Walkability grid + Pathfinder (Task 11). VB-15 — bodies route on the
        // gate's walk component only: the Pathfinder's copy closes every tile
        // no route from the gate reaches, so no boot spawn or nearest-walkable
        // snap lands in a sealed pocket. The ground grid itself (AmbientGround's
        // splashes and fireflies, monument sites, the debug overlay) keeps
        // every open tile.
        this.walkabilityGrid = this.scenery.getWalkabilityGrid();
        this.pathfinder = new Pathfinder(this.walkabilityGrid.slice(), { surfaceRegistry: this.surfaceRegistry });
        this.pathfinder.keepReachableFrom(VILLAGE_GATE.inside);
        this._walkClearance = createWalkClearance({
            buildings: this.world?.buildings,
            bridgeTiles: this.bridgeTiles,
            pathfinder: this.pathfinder,
            getCoastField: () => this._coastField || this.coastField || null,
        });
        this.visitTileAllocator.updateContext({
            buildings: this.world?.buildings,
            agentSprites: this.agentSprites,
            pathfinder: this.pathfinder,
            bridgeTiles: this.bridgeTiles,
        });
        this._bridgeTraffic = new BridgeTrafficController({ bridgeTiles: this.bridgeTiles });
        this._bridgeTrafficSource = this.bridgeTiles;
        this._bridgeTrafficSize = this.bridgeTiles?.size || 0;

        this._generateCommandCenterAmbience();
        this._laneTiles = this._buildLaneTileIndex();
        this._routeVersion = (this._routeVersion || 0) + 1;
        this._plazaTiles = new Set();
        for (const [key, info] of this._laneTiles.entries()) {
            if (info?.plazaLike) this._plazaTiles.add(key);
        }
        this.ambientEmitters = [];
        this._generateAmbientEmitters();
        // 6.7 — occupancy-gated chimney smoke from the registry's chimney
        // anchors (one owner for every chimney column).
        this.chimneySmoke = new ChimneySmoke();

        // Event subscriptions
        this._unsubscribers = [];
        this.debugOverlay = null;
        this._debugOverlayModulePromise = null;
        this._terrainArtifactBoot = options.terrainArtifactBoot;
        this._prepareTerrainArtifactRead();
    }

    _isVisualWaterTile(tileX, tileY, key = `${tileX},${tileY}`) {
        return this.waterTiles.has(key) || this.harborWaterApronTiles?.has(key);
    }

    _waterMetaAt(tileX, tileY, key = `${tileX},${tileY}`) {
        return this.waterMeta?.get?.(key) || null;
    }

    _waterRegionAt(tileX, tileY, key = `${tileX},${tileY}`) {
        const meta = this._waterMetaAt(tileX, tileY, key);
        if (meta?.region) return meta.region;
        if (this.lagoonWaterTiles?.has(key)) return 'lagoon';
        if (this.deepWaterTiles?.has(key)) return 'sea';
        return 'water';
    }

    _waterProfileAt(tileX, tileY, key = `${tileX},${tileY}`) {
        const meta = this._waterMetaAt(tileX, tileY, key);
        if (meta?.weatherProfile) return meta.weatherProfile;
        const region = this._waterRegionAt(tileX, tileY, key);
        if (region === 'sea' || region === 'openSea') return 'openSea';
        return region;
    }

    // One record per open water tile: its screen centre and downstream unit
    // vector, for the Canvas lamp columns and PostFxFeed's water mask.
    _buildWaterTileDescriptors() {
        const descriptors = [];
        if (!this.waterTiles?.size) return descriptors;
        for (const key of this.waterTiles) {
            if (this.bridgeTiles?.has(key)) continue;
            const tile = this._parseTileKey(key);
            if (!tile) continue;
            const { tileX: x, tileY: y } = tile;
            const meta = this._waterMetaAt(x, y, key);
            const flowDirX = Number(meta?.flowDirX) || 0;
            const flowDirY = Number(meta?.flowDirY) || 0;
            const flowScreenX = (flowDirX - flowDirY) * TILE_WIDTH / 2;
            const flowScreenY = (flowDirX + flowDirY) * TILE_HEIGHT / 2;
            const flowScreenLength = Math.hypot(flowScreenX, flowScreenY) || 1;
            descriptors.push({
                x,
                y,
                key,
                screenX: (x - y) * TILE_WIDTH / 2,
                screenY: (x + y) * TILE_HEIGHT / 2,
                flowUnitX: flowScreenX / flowScreenLength,
                flowUnitY: flowScreenY / flowScreenLength,
            });
        }
        return descriptors;
    }

    _inMapBounds(tileX, tileY) {
        return tileX >= 0 && tileX <= MAP_SIZE - 1 && tileY >= 0 && tileY <= MAP_SIZE - 1;
    }

    _getCommandBuilding() {
        return this.world.buildings.get('command');
    }

    _generateAmbientEmitters() {
        const emitters = [
            { tileX: 4.8, tileY: 20.4, particleType: 'sparkle', chance: 0.018 },
            { tileX: 5.8, tileY: 21.2, particleType: 'sparkle', chance: 0.012 },
            { tileX: 28.0, tileY: 29.2, particleType: 'sparkle', chance: 0.016 },
            { tileX: 8.5, tileY: 12.0, particleType: 'sparkle', chance: 0.01 },
            { tileX: 13.4, tileY: 34.3, particleType: 'mineDust', chance: 0.016 },
            { tileX: 27.8, tileY: 29.2, particleType: 'forgeEmber', chance: 0.02 },
            { tileX: 3.4, tileY: 30.6, particleType: 'portalRune', chance: 0.022 },
            { tileX: 22.4, tileY: 33.1, particleType: 'questPing', chance: 0.014 },
            { tileX: 8.5, tileY: 16.8, particleType: 'archiveMote', chance: 0.022 },
            { tileX: 23.4, tileY: 17.8, particleType: 'sparkle', chance: 0.012 },
            { tileX: 32.5, tileY: 16.4, particleType: 'beaconMote', chance: 0.014 },
        ];

        this.ambientEmitters = emitters.map(emitter => ({
            ...emitter,
            ...tileToWorldElevated(emitter.tileX, emitter.tileY),
        }));
    }

    /**
     * Stage B — start resolving the WebGPU world for `search` now (App calls
     * this as soon as the module loads, beside the asset fetch). A no-op when
     * the search does not want WebGPU (`shouldProbeWebGpu`: `?renderer=webgpu`,
     * or no forced mode in a Chromium browser with `navigator.gpu` and a
     * hardware WebGL2 rasterizer). Returns whether a resolution is running.
     */
    static releasePrewarmedBackend() {
        worldBackendController.releasePrewarmedBackend();
    }

    static prewarmBackend(...args) {
        return worldBackendController.prewarmBackend(...args);
    }

    /**
     * Wave 10 (contract §4.1, §8.1) — the async half of backend selection,
     * awaited by App before the synchronous `show()`. It takes over the
     * `prewarmBackend` resolution (or starts one). `?renderer=webgpu` waits
     * for it; the default takes it only when it has already settled, else
     * `show()` mounts WebGL2 and switches once it is ready. Any failure is a
     * resolved `{ available: false, reason }`, never a throw, and `show()`
     * takes WebGL2 (a fallback adapter takes Canvas).
     */
    resolveBackend(...args) {
        return worldBackendController.resolveBackend.call(
            this,
            IsometricRenderer, // Owns the prewarm shared by all instances.
            ...args,
        );
    }

    show(canvas) {
        if (this._disposed) {
            console.warn('[IsometricRenderer] show skipped: renderer is disposed');
            return false;
        }
        if (!canvas || typeof canvas.getContext !== 'function') {
            console.warn('[IsometricRenderer] show skipped: invalid canvas element');
            return false;
        }
        if (this.running) {
            return true;
        }

        return startWorld(this, canvas);
    }

    _initializeWorldScene(canvas) {
        if (!this.villageDirector) {
            this.villageDirector = new VillageDirector(this.world);
            this.villageDirector.setMotionScale?.(this.motionScale);
            if (this.quotaState) this.villageDirector.setQuotaState?.(this.quotaState);
        }
        this._ensureTrailRenderer();
        this._contextLost = false;
        this.camera = new Camera(canvas);
        // 4.2 — automatic shots keep landmark silhouettes and their plates
        // clear of the frame's top edge and reserved chrome.
        this.camera.setSpriteMetrics((id) => (this.assets ? { dims: this.assets.getDims(id), anchor: this.assets.getAnchor(id), mask: this.assets.getMask?.(id) } : null));
        this.camera.attach();
        // WeatherRenderer draws the foreground weather on the overlay canvas
        // that sits above both Canvas and GPU world bases. The camera anchors
        // its world-locked layers and phases its cells to the art grid.
        this.weatherRenderer?.setSceneContext?.({
            camera: this.camera,
            // 6.7 — open ground the overlay may splash rain on (no building
            // art covers it); static per village, classified once.
            openGroundTiles: () => openGroundTiles(this),
            gpuRainProjectsTerraces: () => Boolean(this.gpuWorld?._frontierMask & 4),
            // W2.3 — baked puddle sites for 2-frame concentric rain rings.
            groundWeatherField: () => this.groundField?.weather || null,
            groundPuddleMask: () => this.groundPuddleMask || null,
            // W2-Fix-B — rings appear only where the ground history has
            // standing water (the same level the resident puddle courses
            // draw); dry ground under the first drops stays ringless.
            puddleLevel: () => this._groundState?.puddles ?? 0,
        });
        // #21 — cinematic director listens for VillageDirector camera cues and
        // drives time-boxed glides on the camera (abort-on-input is in Camera).
        this.cameraDirector?.dispose?.();
        this.stripProfile = document.documentElement?.dataset?.cvProfile === 'strip';
        this.cameraDirector = new CameraDirector(this.camera, { motionScale: this.motionScale, stripProfile: this.stripProfile });
        this.inspectionGlass = new InspectionGlass({ enabled: readGlassSetting() === 'on' });
        this.councilRibbon = new CouncilRibbon();
        this.signageMode = readSignageMode();
        this._speechDisplay = readSpeechDisplay();
        this._speechDisplayPlan = null;
        this.buildingRenderer?.setSignageMode?.(this.signageMode);
        this.buildingRenderer?.setTheatreMode?.(Boolean(this.theatreMode));
        this.harborTraffic?.setTheatreMode?.(Boolean(this.theatreMode));
        // #attract — idle attract camera defaults on; honor the persisted toggle.
        let autoCam = true;
        try { autoCam = window.localStorage?.getItem('cv-auto-camera') !== '0'; } catch (_) { /* storage unavailable */ }
        this.cameraDirector.setAutoMode(autoCam);
        this._bindMotionPreference();
        this._setMotionScale(this.motionQuery?.matches ? 0 : 1);
        this.atmosphereState?.installDebugHelper?.();
        if (!this.ritualConductor) {
            this.ritualConductor = new RitualConductor({ motionScale: this.motionScale });
        }

        this.buildingRenderer?.setBuildings(this.world.buildings);
        this.buildingRenderer?.setRitualConductor?.(this.ritualConductor);

        // Create sprites for existing agents
        const initialSubagents = [];
        this._deferPortalRelease = true;
        for (const agent of this.world.agents.values()) {
            this._addAgentSprite(agent);
            if (agent?.parentSessionId || agent?.isRemote) {
                const sprite = this.agentSprites.get(agent.id);
                if (sprite) initialSubagents.push(sprite);
            }
        }
        this._deferPortalRelease = false;
        this._syncRitualContext();

        this.agentEventStream?.dispose?.();
        this.relationshipState?.dispose?.();
        this.agentEventStream = new AgentEventStream(this.world, {
            shouldEmitToolEvent: (event, agent) => this._canAcceptToolRitual(event, agent),
            shouldEmitEvent: () => this._worldModeActive,
        });
        // D7 — seated and waiting squadmates face a celebrating villager.
        this._unbindSquadNotice?.();
        this._unbindSquadNotice = bindSquadNotice(() => this.agentSprites);
        this._unbindVerifiedOutcomes?.();
        this._unbindVerifiedOutcomes = eventBus.on(VERIFIED_OUTCOME_EVENT, (outcome) => {
            if (!outcome?.agentId) return;
            const sprite = this.agentSprites.get(String(outcome.agentId));
            sprite?.observeVerifiedOutcome?.(outcome);
        });
        this.relationshipState = new RelationshipState(this.world);
        this._replayActiveToolRituals({ force: true });
        this._updateVisitSystems(Date.now());
        this._refreshOccupancySummary();
        this._coldPortalSettled = this.world.agents.size > 0;
        if (initialSubagents.length > PORTAL_COLD_SETTLE_LIMIT && !this.replay?.recorded) {
            this._settlePortalColdBurst(initialSubagents);
        } else {
            this._releasePortalEntries();
        }
        this._installDebugGlobal('__relationshipState', () => this.relationshipState?.getSnapshot?.());
        this._installDebugGlobal('__visitIntents', () => this.visitIntentManager?.debugSnapshot?.() || null);
        this._installDebugGlobal('__visitReservations', () => this.visitTileAllocator?.debug?.() || null);
        this._installDebugGlobal('__agentBehavior', (agentId) => this.agentSprites.get(agentId)?.getBehaviorDebugSnapshot?.() || null);
        this._installDebugGlobal('__buildingCrowds', () => this.visitTileAllocator?.getBuildingLoads?.() || {});
        this._installDebugGlobal('__agentBehaviorStats', () => this._agentBehaviorStats());
        this._installDebugGlobal('__agentCrowds', () => this._crowdStats || this._summarizeCrowdClusters());
        this._installDebugGlobal('__villageDirector', () => this.villageDirector?.getSnapshot?.() || null);
        this._installDebugGlobal('__worldPerformance', () => this.getWorldPerformanceDiagnostics());
        this._installFrameHealthHelper();
    }

    _subscribeWorldEvents() {
        this._unsubscribers.push(
            eventBus.on('audio:evensong', ({ active }) => {
                this._evensongActive = Boolean(active);
                this._invalidateIdleFrame();
            }),
            eventBus.on('agent:added', (agent) => {
                if (!this._worldModeActive || this._visibilityPaused) {
                    this._worldSpritesDirty = true;
                    return;
                }
                this._addAgentSprite(agent);
                this._beginRelationshipArrival(agent);
            }),
            eventBus.on('agent:removed', (agent) => {
                if (!this._worldModeActive || this._visibilityPaused) {
                    this._removeAgentSprite(agent.id);
                    this._worldSpritesDirty = true;
                    return;
                }
                // The sprite usually left the moment the agent departed
                // (agent:updated); this only catches one that never did.
                this._beginAgentDeparture(agent);
            }),
            eventBus.on('agent:updated', (agent) => {
                if (!this._worldModeActive || this._visibilityPaused) {
                    const sprite = this.agentSprites.get(agent.id);
                    if (sprite?.applyAgentUpdate) sprite.applyAgentUpdate(agent);
                    else if (sprite) sprite.agent = agent;
                    // VB-4 — a hidden tab draws no walk-out: the villager
                    // leaves now instead of parading out when the tab returns.
                    if (sprite && agent.isDeparted && this._visibilityPaused) this._removeAgentSprite(agent.id);
                    this._worldSpritesDirty = true;
                    return;
                }
                const sprite = this.agentSprites.get(agent.id);
                if (!sprite) {
                    // The villager already walked out but its session came
                    // back inside the departed grace: it arrives again.
                    if (agent.isDeparted) return;
                    this._addAgentSprite(agent);
                    this._beginRelationshipArrival(agent);
                    return;
                }
                if (sprite._archiveAnim && !agent.isDeparted) {
                    this._addAgentSprite(agent);
                    return;
                }
                if (sprite.applyAgentUpdate) sprite.applyAgentUpdate(agent);
                else sprite.agent = agent;
                this._updateSummaryBucket(sprite);
                this._markSpritesDirty();
                if (agent.isDeparted) {
                    // No lingering ghost: a departed villager leaves at once.
                    this._beginAgentDeparture(agent);
                } else if (this._isGateTransit(sprite, 'departure')) {
                    // Session returned mid-exit: turn around at the gate.
                    this._returnFromGateDeparture(agent, sprite);
                }
            }),
            eventBus.on('subagent:dispatched', (payload) => {
                this._invalidateIdleFrame();
                this._enqueueSubagentSummonRitual(payload);
            }),
            // Presence changes move plaques and the building's work tier
            // (BuildingSprite reads the payload itself): wake an idle frame.
            eventBus.on(BUILDING_EVENTS.ACTIVE_AGENTS, (payload) => {
                if (!payload) return;
                this._invalidateIdleFrame();
            }),
            eventBus.on(BUILDING_EVENTS.SELECTED, () => this._invalidateIdleFrame()),
            eventBus.on(BUILDING_EVENTS.DESELECTED, () => this._invalidateIdleFrame()),
            // U-P3 — a Harbor ledger row (sidebar, building panel) focuses
            // its fleet and opens the fleet card. The World may be coming
            // back from the Dashboard this task, so wait one frame.
            eventBus.on(HARBOR_FOCUS_FLEET_EVENT, (query) => {
                if (!query?.project) return;
                requestAnimationFrame(() => {
                    if (this._disposed) return;
                    this._focusFleet(query);
                });
            }),
            // #attract — topbar toggle flips the idle-attract camera live.
            eventBus.on('camera:auto-camera', (payload) => this.cameraDirector?.setAutoMode?.(payload?.enabled !== false)),
            // 10.2 / 10.3 — SET's HDR highlights and the screen's media
            // queries (a window moved to or from an HDR / P3 screen).
            eventBus.on(SIGNAGE_EVENT, ({ mode }) => {
                this.signageMode = mode;
                this.buildingRenderer?.setSignageMode?.(mode);
                this._invalidateIdleFrame();
            }),
            eventBus.on(SPEECH_DISPLAY_EVENT, ({ mode } = {}) => {
                this.setSpeechDisplay(mode);
            }),
            eventBus.on(GLASS_EVENT, ({ mode }) => {
                this.inspectionGlass.setEnabled(mode === 'on');
                eventBus.emit('world:glass-armed', this.inspectionGlass.armed);
                this._invalidateIdleFrame();
            }),
            eventBus.on('world:read-unlock', () => this.setReadLock(false)),
            eventBus.on('world:glass-arm', () => eventBus.emit('world:glass-armed', this.inspectionGlass.toggleArmed())),
            eventBus.on(HDR_HIGHLIGHTS_EVENT, () => this._applyDisplayColor()),
            eventBus.on(SURFACE_RELIEF_EVENT, () => this._applyDisplayColor()),
            watchDisplayMedia(() => this._applyDisplayColor()),
            // 4.8 — earned nicknames & W3-D earned patina garnish agent sprites/benches.
            eventBus.on('biography:updated', (payload) => {
                const identityKey = payload?.identityKey;
                if (!identityKey) return;
                this._invalidateIdleFrame();
                const nickname = payload?.biography?.nickname || null;
                this._cacheNickname(identityKey, nickname);
                this._cachePatina(identityKey, payload?.biography || null);
                this._applyNicknames();
            }),
        );

        // Cross-tab nickname refresh: when another tab persists a biography,
        // AgentBiographyService drops its cached copy first (it registered on
        // the channel earlier), so this re-read sees the fresh record.
        if (this.biographyService && this.chronicleStore?.channel?.addEventListener) {
            this._chronicleChannelListener = (event) => {
                const identityKey = event?.data?.identityKey;
                if (this._disposed || event?.data?.type !== 'biography-updated' || !identityKey) return;
                const biographyService = this.biographyService;
                const generation = this._biographyReadGeneration;
                biographyService.getBiography(identityKey).then((biography) => {
                    if (this._disposed || generation !== this._biographyReadGeneration) return;
                    const nickname = biography?.nickname || null;
                    this._cacheNickname(identityKey, nickname);
                    this._cachePatina(identityKey, biography || null);
                    this._applyNicknames();
                    this._invalidateIdleFrame();
                }).catch(() => {});
            };
            this.chronicleStore.channel.addEventListener('message', this._chronicleChannelListener);
        }
    }

    setReadMode(on) {
        const next = Boolean(on);
        if (this._readMode === next) return;
        this._readMode = next;
        this._invalidateIdleFrame();
    }

    getReadMode() {
        return !postcardFrame() && Boolean(this._readMode || this._readLocked);
    }

    getSpeechDisplay() {
        return this._speechDisplay ?? DEFAULT_SPEECH_DISPLAY;
    }

    setSpeechDisplay(mode) {
        const next = normalizeSpeechDisplay(mode);
        if (this._speechDisplay === next) return next;
        this._speechDisplay = next;
        this._speechDisplayPlan = null;
        this._invalidateIdleFrame();
        return next;
    }

    setReadLock(locked) {
        this._readLocked = Boolean(locked);
        this.setReadMode(false);
        eventBus.emit('world:read-lock', this._readLocked);
        this._invalidateIdleFrame();
    }

    setTheatreMode(active, instant = false) {
        const root = globalThis.document?.documentElement;
        if (!root || (!active && !root.dataset.cvTheatre && !this.theatreMode)) return;
        this._endTheatreTransition?.();
        this.theatreMode = Boolean(active);
        this.buildingRenderer?.setTheatreMode?.(this.theatreMode);
        this.harborTraffic?.setTheatreMode?.(this.theatreMode);
        const whisper = document.getElementById('theatreWhisper');
        clearTimeout(this._whisperTimer);
        whisper?.toggleAttribute('data-visible', active);
        if (active) {
            this.setReadLock(false);
            this._scheduleWhisper(false, 4000);
        }
        const bar = document.getElementById('topbar');
        const settle = () => {
            this._endTheatreTransition?.();
            if (active) root.dataset.cvTheatre = 'settled';
            else delete root.dataset.cvTheatre;
        };
        if (instant || this.motionScale === 0) settle();
        else {
            root.dataset.cvTheatre = 'leaving';
            if (!active) {
                bar?.getBoundingClientRect();
                root.dataset.cvTheatre = 'returning';
            }
            const ended = event => {
                if (event.target === bar && event.propertyName === 'transform') settle();
            };
            const timer = setTimeout(settle, 140);
            bar?.addEventListener('transitionend', ended);
            this._endTheatreTransition = () => {
                clearTimeout(timer);
                bar?.removeEventListener('transitionend', ended);
                this._endTheatreTransition = null;
            };
        }
        this.retoldScrubber?.setTheatreMode(active);
        eventBus.emit('world:theatre', active);
        this._invalidateIdleFrame();
    }

    get restZoom() {
        return this.camera?._directorGlide?.toZoom ?? this.camera?.restZoomTarget ?? this.camera?.zoom;
    }

    _clearCouncilFocus() {
        this.focusedSquadIds = null;
        this.councilRibbon?.clear();
        this._invalidateIdleFrame();
    }

    _refreshCouncilFocus() {
        const selected = this.selectedAgent;
        const sprites = this.agentSprites;
        let lead = sprites.get(selected?.id);
        const ancestors = new Set();
        while (lead && !ancestors.has(lead.agent.id)) {
            ancestors.add(lead.agent.id);
            const parent = sprites.get(lead.agent.rootSessionId) || sprites.get(lead.agent.parentSessionId);
            if (!parent || parent === lead || parent.agent.isDeparted) break;
            lead = parent;
        }
        if (!lead || lead.agent.isDeparted) return this._clearCouncilFocus();
        const members = new Set([lead.agent.id]);
        const children = [];
        // Some providers only supply a parent. Walk until nested children have all joined.
        let previous;
        do {
            previous = members.size;
            for (const sprite of sprites.values()) {
                const a = sprite.agent;
                if (a.isDeparted || members.has(a.id)) continue;
                if (!members.has(a.parentSessionId) && !members.has(a.rootSessionId)) continue;
                members.add(a.id);
                children.push(sprite);
            }
        } while (members.size > previous);
        if (!children.length || !members.has(selected?.id)) return this._clearCouncilFocus();
        this.focusedSquadIds = members;
        this.councilRibbon.setSquad({ lead, children, selectedId: selected.id });
        this._invalidateIdleFrame();
    }

    // The overlay's reserved-hue P3 inks follow the live gamut query.
    _applyDisplayColor() {
        const media = readDisplayMedia();
        const hdrMode = readHdrHighlights();
        const surfaceReliefMode = readSurfaceRelief();
        setOverlayInksP3(media.colorGamutP3);
        const world = this.gpuWorld;
        // A WebGPU backend learns on its first HDR configure whether the
        // canvas tone-maps (Safari's opt-in does not) and reports it here.
        if (world) world.onDisplayChange = () => this._publishDisplayStatus(hdrMode, media, surfaceReliefMode);
        world?.setDisplayColor?.({ hdrMode, ...media });
        world?.setSurfaceRelief?.(surfaceReliefMode);
        this._publishDisplayStatus(hdrMode, media, surfaceReliefMode);
        this._invalidateIdleFrame();
    }

    _publishDisplayStatus(hdrMode, media, surfaceReliefMode = readSurfaceRelief()) {
        publishDisplayStatus({
            backend: this.worldRendererMode,
            hdrMode,
            surfaceReliefMode,
            ...media,
            toneMappingSupported: this.gpuWorld?.toneMappingSupported !== false,
            surfaceDepthSupported: this.worldRendererMode === 'webgpu'
                && Boolean(this.gpuWorld?.frontierEnabled && this.gpuWorld?.frontierConfig?.surfaceDepth),
        });
    }

    _toggleDebugOverlay(method) {
        if (this.debugOverlay) {
            this.debugOverlay[method]?.();
            this._invalidateIdleFrame();
            return Promise.resolve(true);
        }
        if (!this._debugOverlayModulePromise) {
            this._debugOverlayModulePromise = import('./DebugOverlay.js');
        }
        return this._debugOverlayModulePromise.then((module) => {
            if (this._disposed || !module.DebugOverlay) return false;
            if (!this.debugOverlay) this.debugOverlay = new module.DebugOverlay();
            this.debugOverlay[method]?.();
            this._invalidateIdleFrame();
            return true;
        }).catch((error) => {
            console.warn('[IsometricRenderer] Debug overlay unavailable:', error.message);
            this._debugOverlayModulePromise = null;
            return false;
        });
    }

    hide() {
        destroyWorld(this);
    }

    setWorldModeActive(active) {
        setWorldModeActive(this, active);
    }

    _ensureTrailRenderer() {
        if (this.trailRenderer) return;
        this.trailRenderer = new WorldTrailRenderer({
            store: this.chronicleStore,
            world: this.world,
            sprites: this.agentSprites,
            motionScale: this.motionScale,
            surfaceAt: (worldX, worldY) => this._trailSurfaceAt(worldX, worldY),
        });
    }

    _markSpritesDirty() {
        this._spritesNeedSort = true;
        this._invalidateIdleFrame();
    }

    _snapshotAllSprites() {
        const sprites = this._allSpritesSnapshot;
        sprites.length = 0;
        for (const sprite of this.agentSprites.values()) sprites.push(sprite);
        return sprites;
    }

    _agentVisibleOnScreen(sprite, viewport = this._screenViewport(), margin = AGENT_SCREEN_CULL_MARGIN) {
        if (!sprite || !viewport || !this.camera) return true;
        const point = this.camera.worldToScreen(sprite.x, sprite.y);
        return point.x >= -margin
            && point.x <= viewport.width + margin
            && point.y >= -margin
            && point.y <= viewport.height + margin;
    }

    _snapshotSortedSprites() {
        const viewport = this._screenViewport();
        const candidates = this._visibleSpriteCandidates;
        candidates.clear();
        let rosterOrder = 0;
        for (const sprite of this.agentSprites.values()) {
            sprite._rendererRosterOrder = rosterOrder++;
            if (this._agentVisibleOnScreen(sprite, viewport)) candidates.add(sprite);
        }

        // Retain the previous visible order so the common case only needs a
        // monotonicity scan. Remove sprites that left the apron in place, then
        // append newly-visible sprites before repairing the near-sorted list.
        const visible = this._visibleSortedSprites;
        let next = 0;
        for (let i = 0; i < visible.length; i++) {
            const sprite = visible[i];
            if (!candidates.has(sprite)) {
                sprite._occludedByWorld = false;
                sprite._behindBuilding = false;
                sprite._behindBuildingDrawable = null;
                if (sprite._worldOccluders) sprite._worldOccluders.length = 0;
                continue;
            }
            visible[next++] = sprite;
            candidates.delete(sprite);
        }
        visible.length = next;
        for (const sprite of this.agentSprites.values()) {
            if (candidates.has(sprite)) visible.push(sprite);
        }

        let ordered = true;
        for (let i = 1; i < visible.length; i++) {
            const previous = visible[i - 1];
            const current = visible[i];
            if (
                previous.y > current.y
                || (previous.y === current.y && previous._rendererRosterOrder > current._rendererRosterOrder)
            ) {
                ordered = false;
                break;
            }
        }
        if (!ordered) {
            // Agent motion is continuous, so the previous frame is almost
            // sorted. Insertion repair is linear for unchanged relative order
            // and moves only sprites that actually crossed in Y.
            for (let i = 1; i < visible.length; i++) {
                const sprite = visible[i];
                let insertAt = i;
                while (insertAt > 0) {
                    const previous = visible[insertAt - 1];
                    if (
                        previous.y < sprite.y
                        || (
                            previous.y === sprite.y
                            && previous._rendererRosterOrder <= sprite._rendererRosterOrder
                        )
                    ) break;
                    visible[insertAt] = visible[insertAt - 1];
                    insertAt--;
                }
                visible[insertAt] = sprite;
            }
        }
        this._sortedSprites = visible;
        this._spritesNeedSort = false;
        return visible;
    }

    _bindMotionPreference() {
        if (this._motionPreferenceBound || !this.motionQuery || !this._onMotionPreferenceChange) return;
        if (this.motionQuery.addEventListener) {
            this.motionQuery.addEventListener('change', this._onMotionPreferenceChange);
        } else if (this.motionQuery.addListener) {
            this.motionQuery.addListener(this._onMotionPreferenceChange);
        } else {
            return;
        }
        this._motionPreferenceBound = true;
    }

    _unbindMotionPreference() {
        if (!this._motionPreferenceBound || !this.motionQuery || !this._onMotionPreferenceChange) return;
        if (this.motionQuery.removeEventListener) {
            this.motionQuery.removeEventListener('change', this._onMotionPreferenceChange);
        } else if (this.motionQuery.removeListener) {
            this.motionQuery.removeListener(this._onMotionPreferenceChange);
        }
        this._motionPreferenceBound = false;
    }

    _setMotionScale(scale) {
        this._invalidateIdleFrame();
        this.motionScale = scale;
        this.buildingRenderer?.setMotionScale(scale);
        this.ritualConductor?.setMotionScale(scale);
        this.arrivalDeparture?.setMotionScale(scale);
        this.trailRenderer?.setMotionScale(scale);
        this.villageDirector?.setMotionScale(scale);
        this.harborTraffic?.setMotionScale(scale);
        this.landmarkActivity?.setMotionScale(scale);
        this.camera?.setReducedMotion?.(scale <= 0);
        this.cameraDirector?.setMotionScale?.(scale);
        this.particleSystem.setMotionEnabled(scale > 0);
        for (const sprite of this.agentSprites.values()) {
            sprite.setMotionScale(scale);
        }
        if (scale <= 0) {
            const departures = [];
            for (const [agentId, transit] of this.gateTransits.entries()) {
                if (transit.type === 'departure') {
                    departures.push(agentId);
                } else {
                    const sprite = this.agentSprites.get(agentId);
                    sprite?.setTilePosition?.(VILLAGE_GATE.inside.tileX, VILLAGE_GATE.inside.tileY);
                    this.gateTransits.delete(agentId);
                }
            }
            for (const agentId of departures) this._finishGateDeparture(agentId);
        }
    }

    get motionTimeMs() {
        return this._motionClock?.elapsedMs ?? 0;
    }

    setQuotaState(state) {
        // The Runic Tide-Terrace reads all four providers, so it takes the whole usage payload.
        (this.isleLandmarks ||= new IsleLandmarks(this)).setUsage(state);
        if (this._quotaLedgerCard?.isOpen) this._updateQuotaLedgerCard();
        const quota = state?.quota || state || null;
        this.quotaState = quota;
        this.buildingRenderer?.setQuotaState?.(quota);
        this.villageDirector?.setQuotaState?.(quota);
    }

    // 0.5/0.3 — one `world:first-frame` per World activation: the page opening
    // ('boot') and every return from Dashboard ('return'). The shell keeps the
    // world canvases transparent over the container's stepped bands until it
    // fires, so nothing black, half-built or at a stale pose is ever shown.
    // `_firstFrameReason` starts as 'boot-pending': frames drawn before
    // App._openWorld has applied the opening pose (playOpeningShot,
    // frameContent, or a scenario's `opening: false`) never report. It is a
    // reason string while armed and null once reported.
    armFirstFrameSignal(reason = 'return') {
        // A Dashboard return that lands before the opening keeps the boot gate.
        if (this._firstFrameReason === 'boot-pending' && reason !== 'boot') return;
        this._firstFrameReason = reason;
        this._revealSnapshotPending = null;
        this.camera?.setPresented?.(false);
        // A static scene may skip idle frames; the armed frame has to draw.
        this._invalidateIdleFrame();
    }

    // Snapshot in the render task (WebGL's drawing buffer expires after it),
    // then publish after GPU completion and the tiny readback, or the bounded
    // null fallback. Keep the activation armed so a backend swap cannot pass it.
    _signalFirstFrame() {
        const reason = this._firstFrameReason;
        if (!reason || reason === 'boot-pending' || this._revealSnapshotPending) return;
        const horizonY = this._horizonScreenFraction();
        const snapshot = this._revealSnapshotPending = {
            reason, horizonY, cell: this._revealCell(),
            sky: this._lastAtmosphere?.sky?.palette || null,
        };
        let pending;
        try {
            pending = this._sampleFrameBands(4, horizonY, true);
        } catch {
            pending = null;
        }
        Promise.resolve(pending).catch(() => null).then(measured => {
            // A Dashboard trip/re-arm or renderer teardown supersedes this
            // snapshot; it must never reveal a different activation.
            if (this._revealSnapshotPending !== snapshot || this._disposed) return;
            this._revealSnapshotPending = null;
            this._firstFrameReason = null;
            this.camera?.setPresented?.(true);
            eventBus.emit('world:first-frame', {
                ...snapshot, sea: measured?.sea || null, bands: measured?.bands || null,
            });
            this._scheduleTerrainArtifactWrite();
        });
    }

    // The sea horizon's screen fraction; 0 when it is at or above the top edge.
    _horizonScreenFraction() {
        const height = this._screenHeight();
        const y = this.camera?.worldToScreen?.(0, OCEAN_HORIZON_WORLD_Y)?.y;
        if (!(height > 0) || !Number.isFinite(y)) return 0;
        return Math.max(0, Math.min(1, y / height));
    }

    // The reveal bands dither on one art texel at the current zoom (CSS px).
    _revealCell() {
        return Math.max(1, Math.round(this.camera?.zoom || 1));
    }

    // The fx canvas is read through the World renderer's readout when it has
    // one: the WebGPU HDR canvas (rgba16float) cannot be drawn into a 2D
    // canvas, so it hands over an SDR copy of the frame this task presented.
    _sampleFrameBands(count, horizonY, asyncReadback = false) {
        let fx = this.fxCanvas;
        let readout = null;
        if (fx && fx.style.display !== 'none') {
            if (asyncReadback) {
                readout = this.gpuWorld?.snapshotReadoutSurface
                    ? this.gpuWorld.snapshotReadoutSurface(REVEAL_SAMPLE_W, REVEAL_SAMPLE_H)
                    : snapshotWebglFence((this.gpuWorld || this.postFx)?.gl);
                // A missing GPU fence/readout is an unreadable whole frame,
                // not a partial measurement of just the two Canvas layers.
                if (!readout) return Promise.resolve(null);
                fx = readout.surface || fx;
            } else if (this.gpuWorld?.readoutSurface) {
                fx = this.gpuWorld.readoutSurface(REVEAL_SAMPLE_W, REVEAL_SAMPLE_H);
            }
        }
        const surfaces = [this.canvas, fx, this.overlayCanvas];
        return asyncReadback
            ? sampleRevealBandsAsync(surfaces, { count, horizonY, ...readout })
            : sampleRevealBands(surfaces, { count, horizonY });
    }

    // 0.3 (c) — the World is about to be suspended for Dashboard: draw one
    // frame now and measure it as `count` stepped bands, which the container
    // holds until the return's first frame. Null when the World cannot draw.
    captureFrameBands(count = 8) {
        if (!this.renderNow()) return null;
        const horizonY = this._horizonScreenFraction();
        const measured = this._sampleFrameBands(count, horizonY);
        return measured ? { ...measured, horizonY, cell: this._revealCell() } : null;
    }

    // XP-5 — one postcard frame of this view, composited and saved as a PNG.
    strikePostcard(options) {
        return strikePostcard(this, options);
    }

    applyScenarioMetadata(metadata = {}) {
        if (!metadata || typeof metadata !== 'object') return false;
        this._scenarioMetadata = JSON.parse(JSON.stringify(metadata));

        const atmosphere = metadata.atmosphere || {};
        const motionScale = Number(
            atmosphere.motion?.motionScale
            ?? metadata.motionScale
            ?? (metadata.reducedMotion ? 0 : NaN)
        );
        if (Number.isFinite(motionScale)) {
            this._setMotionScale(this.replay && this.motionQuery?.matches ? 0 : Math.max(0, Math.min(1, motionScale)));
        }

        const clock = atmosphere.clock || null;
        const hour = Number(clock?.hours);
        if (!this.replay && Number.isFinite(hour)) {
            const minutes = Number(clock?.minutes);
            const seconds = Number(clock?.seconds);
            const hourValue = hour
                + (Number.isFinite(minutes) ? minutes / 60 : 0)
                + (Number.isFinite(seconds) ? seconds / 3600 : 0);
            this.atmosphereState?.setHour?.(hourValue);
            this.atmosphereState?.setTimelineMode?.('fixed');
        }

        if (atmosphere.weather) {
            this.atmosphereState?.setWeather?.(atmosphere.weather);
        }

        const camera = metadata.camera || {};
        const centerTile = camera.centerTile || null;
        if (centerTile) {
            const tileX = Number(centerTile.tileX);
            const tileY = Number(centerTile.tileY);
            if (Number.isFinite(tileX) && Number.isFinite(tileY)) {
                const center = tileToWorld(tileX, tileY);
                this.setCameraPose({ x: center.x, y: center.y, zoom: camera.zoom });
            }
        } else if (camera.zoom != null) {
            this.setCameraPose({ zoom: camera.zoom });
        }

        this.setPinnedAgentIds(metadata.pinnedAgentIds || []);

        if (metadata.selectedAgentId) {
            this.selectAgentById(metadata.selectedAgentId);
            if (this.selectedAgent && this.onAgentSelect) this.onAgentSelect(this.selectedAgent);
        }

        const selectedBuildingType = metadata.selectedBuildingType || metadata.selectedBuilding || null;
        if (selectedBuildingType) {
            const building = this._getBuildingByType(selectedBuildingType);
            if (building) {
                this.villageDirector?.setSelectedBuilding?.(building);
                eventBus.emit(BUILDING_EVENTS.SELECTED, building);
            }
        }

        if (metadata.replayActive === true) {
            this.villageDirector?.setReplayActive?.(true);
        }
        if (metadata.releaseParade) {
            this.villageDirector?.triggerReleaseParade?.(metadata.releaseParade);
        }

        return true;
    }

    _getBuildingByType(type) {
        const normalized = normalizeBuildingType(type);
        return normalized ? this.world?.buildings?.get?.(normalized) || null : null;
    }

    get laneTiles() {
        return this._laneTiles;
    }

    _allocateVisitTile(request = {}) {
        const building = request.building || this._getBuildingByType(request.intent?.building);
        const agentId = request.agent?.id || request.sprite?.agent?.id || request.intent?.agentId || null;
        const hasCustomCandidates = Array.isArray(request.candidates) && request.candidates.length > 0;
        if (
            agentId
            && building
            && !building.restSeats
            && !building.commandQueue
            && !hasCustomCandidates
            && !request.role
            && this._batchVisitAllocations?.size > 0
        ) {
            const cached = this._batchVisitAllocations.get(agentId);
            const reqType = normalizeBuildingType(building.type || request.intent?.building);
            const reqIntentId = request.intent?.id || null;
            if (
                cached
                && cached.buildingType === reqType
                && (cached.intentId === reqIntentId || !cached.intentId || !reqIntentId)
                && cached.allocation?.reservationId
                && this.visitTileAllocator?.reservations?.has?.(cached.allocation.reservationId)
            ) {
                this._batchVisitAllocations.delete(agentId);
                return cached.allocation;
            }
        }
        return this.visitTileAllocator?.allocate?.({
            ...request,
            building,
        }) || null;
    }

    // A subagent still at work (not finished, not an omp advisor, which lives
    // as long as its parent): its parent waits on it (AgentSprite._waitsForPint).
    // A finished child's own crew counts too, at any depth: a Codex or nested
    // Claude grandchild still holds its lead.
    _hasLiveSubagents(agentId, seen = new Set([agentId])) {
        for (const childId of this.relationshipState?.parentToChildren?.get(agentId) || []) {
            if (seen.has(childId)) continue;
            seen.add(childId);
            const child = this.world?.agents?.get(childId);
            if (!child || child.isDeparted || child.isAdvisor) continue;
            if (child.status !== AgentStatus.COMPLETED || this._hasLiveSubagents(childId, seen)) return true;
        }
        return false;
    }

    // AG-5 — the sprite of this lead's first live child observed waiting on
    // the operator or errored, else null: the lead stands up for it
    // (AgentSprite._risenForChild). Reads the child's own status only.
    _blockedChildSprite(agentId) {
        for (const childId of this.relationshipState?.parentToChildren?.get(agentId) || []) {
            const child = this.world?.agents?.get(childId);
            if (!child || child.isDeparted) continue;
            if (child.status !== AgentStatus.WAITING_ON_USER && child.status !== AgentStatus.ERRORED) continue;
            const sprite = this.agentSprites.get(childId);
            if (sprite && !sprite.leaving) return sprite;
        }
        return null;
    }

    // W4.9 — the local hour of the atmosphere clock (fractional; `setHour`
    // pins it): the one clock the daypart table (DayRoutine) reads.
    _dayHour() {
        const clock = this._lastAtmosphere?.clock ?? this.atmosphereState?.snapshot?.()?.clock;
        const minute = Number(clock?.minuteOfDay);
        if (Number.isFinite(minute)) return minute / 60;
        const now = new Date();
        return now.getHours() + now.getMinutes() / 60;
    }

    // W4.3 — a routine leg (`role`, e.g. 'stroll') over its cap gets no
    // destination, so `scenicVisits` counts only strolls that can happen.
    _getAmbientDestination({ agent, recentBuildings = [], cycle = 0, role = null, routineCap = null } = {}) {
        if (!agent?.id) return null;
        const allocator = this.visitTileAllocator;
        if (role && allocator?.routineHolders
            && allocator.routineHolders(role, Date.now(), agent.id) >= allocator.routineCap(role, routineCap)) return null;
        const seed = Math.abs(Math.floor(this._tileNoise(agent.id.length + cycle * 7, cycle + String(agent.id).charCodeAt(0)) * 100000));
        const recent = new Set(recentBuildings);
        const provider = String(agent.provider || '').toLowerCase();
        const model = String(agent.model || '').toLowerCase();
        const sprite = this.agentSprites.get(agent.id);
        const sourceTile = sprite?._screenToTile?.(sprite.x, sprite.y) || agent.position || null;
        const hour = this._dayHour();
        const weighted = AMBIENT_SCENIC_POINTS
            .map((point, index) => {
                let score = index * 0.1 + ((seed + index * 17) % 37);
                if (sourceTile) score += Math.hypot((sourceTile.tileX || 0) - point.tileX, (sourceTile.tileY || 0) - point.tileY) * 1.4;
                // W4.9 — the daypart tilts the pick (golden hour to the shore).
                score += scenicScoreBias(hour, point);
                if (recent.has(`ambient:${point.id}`)) score += 80;
                if (provider === 'gemini' && point.tags?.includes('portal')) score -= 12;
                if (provider === 'codex' && point.tags?.includes('forge')) score -= 10;
                if (provider === 'claude' && point.tags?.includes('command')) score -= 8;
                if (provider === 'kimi' && point.tags?.includes('portal')) score -= 10;
                if (provider === 'opencode' && point.tags?.includes('portal')) score -= 8;
                if (model.includes('deepseek') && point.tags?.includes('archive')) score -= 10;
                if (model.includes('glm') && point.tags?.includes('archive')) score -= 10;
                if (agent.teamName && point.district === 'civic') score -= 6;
                if (agent.isSubagent && point.tags?.includes('command')) score -= 7;
                if (this.pathfinder && !this.pathfinder.isWalkable(Math.round(point.tileX), Math.round(point.tileY))) score += 1000;
                return { point, score };
            })
            .sort((a, b) => a.score - b.score);
        const point = weighted[0]?.point;
        if (!point || weighted[0].score >= 1000) return null;
        this.behaviorMetrics.scenicVisits++;
        return {
            type: `ambient:${point.id}`,
            label: point.reason,
            district: point.district || 'ambient',
            capacity: { ambient: 1, work: 1 },
            routeViaRoads: true,
            visitTiles: [{
                tileX: point.tileX,
                tileY: point.tileY,
                slotId: `ambient:${point.id}`,
                scenic: true,
                reason: point.reason,
            }],
            containsVisitPoint: (tileX, tileY) => Math.hypot(Number(tileX) - point.tileX, Number(tileY) - point.tileY) <= 0.8,
        };
    }

    // W5-C — slow-tick grouped visit-slot batch dispatch via
    // `VisitTileAllocator.allocateBuildingBatch`, running Hungarian / ε-auction,
    // 15% hysteresis, and squad formation anchors live across each building.
    _dispatchVisitSlotBatches(agents, now = Date.now(), { includePending = false } = {}) {
        const allocator = this.visitTileAllocator;
        if (!allocator || typeof allocator.allocateBuildingBatch !== 'function') return 0;
        const cache = this._batchVisitAllocations || (this._batchVisitAllocations = new Map());
        for (const [cachedAgentId, entry] of cache.entries()) {
            if (
                !entry?.allocation?.reservationId
                || (now - entry.at) > 2000
                || !allocator.reservations?.has?.(entry.allocation.reservationId)
            ) {
                cache.delete(cachedAgentId);
            }
        }

        const groupsByBuilding = this._visitBatchGroups || (this._visitBatchGroups = new Map());
        groupsByBuilding.clear();

        for (let i = 0; i < agents.length; i++) {
            const agent = agents[i];
            if (
                !agent?.id
                || agent.isDeparted
                || agent.status === AgentStatus.WAITING_ON_USER
                || agent.status === AgentStatus.IDLE
                || agent.status === AgentStatus.COMPLETED
            ) {
                continue;
            }
            const sprite = this.agentSprites?.get?.(agent.id) || null;
            if (sprite) {
                if (
                    sprite.leaving
                    || sprite._archiveAnim
                    || sprite.chatting
                    || sprite.chatPartner
                    || sprite._subagentWait?.pint === true
                    || (!includePending && sprite.isArrivalPending?.())
                ) {
                    continue;
                }
                if (
                    sprite.visitRole === 'rest'
                    || sprite.visitRole === 'queue'
                    || sprite.visitRole === 'stroll'
                    || sprite.visitRole === 'winddown'
                    || sprite.visitRole === 'shelter'
                ) {
                    continue;
                }
            }

            const intent = this.visitIntentManager?.getIntentForAgent?.(agent.id, now) || null;
            if (!intent && sprite?.visitRole === 'errand') continue;

            const rawType = intent?.building
                || (agent.status === AgentStatus.WORKING
                    ? (sprite?._lastBuildingType || agent.targetBuildingType || agent.lastKnownBuildingType)
                    : null);
            const buildingType = normalizeBuildingType(rawType);
            if (!buildingType) continue;

            const building = this._getBuildingByType(buildingType);
            if (!building || building.restSeats || building.commandQueue) continue;

            // Respect AgentSprite's 5s arrival commitment cooldown so batch
            // pre-allocation never steals a settled visitor's current slot early.
            const arrivedAt = sprite?.behavior?.arrivedAt;
            if (
                intent
                && intent.priority < 90
                && buildingType !== sprite?.behavior?.building
                && arrivedAt != null
                && (now - arrivedAt) < 5000
                && Number(intent.priority) <= Number(sprite?._lastIntentSnapshot?.priority ?? 0)
            ) {
                continue;
            }

            const existingId = allocator.agentReservationIds?.get?.(agent.id) || null;
            const existing = existingId ? allocator.reservations?.get?.(existingId) || null : null;
            const hasLiveReservation = Boolean(
                existing
                && existing.expiresAt > now
                && existing.buildingType === buildingType
            );
            const intentChanged = Boolean(intent?.id && sprite && intent.id !== sprite._lastIntentId);
            const buildingChanged = Boolean(sprite && sprite._lastBuildingType !== buildingType);
            // Motion renews the reservation and calls _pickTarget on dwell
            // expiry. A zero wait timer alone can persist across slow ticks.
            const unchanged = hasLiveReservation && !intentChanged && !buildingChanged && !includePending;
            if (unchanged && !existing.line) continue;

            let group = groupsByBuilding.get(buildingType);
            if (!group) {
                group = { building, requests: [] };
                groupsByBuilding.set(buildingType, group);
            }
            if (unchanged && existing.line && existing.intentId === (intent?.id ?? null)
                && existing.buildingCapacity > 0 && Number.isInteger(existing.queueIndex)) {
                const line = group.line ||= readVisitLine(allocator.reservations, buildingType, now);
                const capacity = building.visitCapacity ?? existing.buildingCapacity;
                // Fill every vacancy immediately. Only one additional visitor
                // per door needs to step forward on this tick.
                const vacancies = capacity - line.inside;
                if (existing !== line.next && (vacancies <= 0 || line.ranks.get(existing) >= vacancies)) continue;
            }
            group.requests.push({ agent, sprite, building, intent, wasQueued: existing?.line === true });
        }

        let dispatched = 0;
        for (const [buildingType, group] of groupsByBuilding.entries()) {
            if (!group.requests.length) continue;
            const results = allocator.allocateBuildingBatch(buildingType, group.requests, {
                building: group.building,
                now,
            });
            dispatched += group.requests.length;
            if (!Array.isArray(results)) continue;
            for (let i = 0; i < group.requests.length; i++) {
                const allocated = results[i];
                const req = group.requests[i];
                if (!allocated?.reservationId || !req?.agent?.id) continue;
                if (req.sprite && (req.wasQueued || allocated.line) && !includePending
                    && req.sprite._lastBuildingType === buildingType) {
                    req.sprite._lineAdvance = { buildingType };
                }
                cache.set(req.agent.id, {
                    buildingType,
                    intentId: req.intent?.id || null,
                    allocation: allocated,
                    at: now,
                });
            }
        }
        groupsByBuilding.clear();
        return dispatched;
    }

    _updateVisitSystems(now = Date.now()) {
        const agents = snapshotWorldAgents(this.world, this._activeAgentsSnapshot ||= []);
        this.visitIntentManager?.reconcile?.(agents, now);
        this.visitTileAllocator?.updateContext?.({
            buildings: this.world?.buildings,
            agentSprites: this.agentSprites,
            pathfinder: this.pathfinder,
        });
        this._dispatchVisitSlotBatches(agents, now);
        // 3.13 — sprites read congestion computed from allocator occupancy.
        const buildingLoads = this.visitTileAllocator?.getBuildingLoads?.();
        if (buildingLoads) this.world?.applyVisitLoads?.(buildingLoads, now);
        return agents;
    }

    _agentBehaviorStats() {
        const intents = this.visitIntentManager?.snapshot?.()?.intents || [];
        const reservations = this.visitTileAllocator?.snapshot?.() || {};
        const byBuilding = {};
        const byState = {};
        for (const sprite of this.agentSprites.values()) {
            const snap = sprite.getBehaviorDebugSnapshot?.();
            if (!snap) continue;
            if (snap.building) byBuilding[snap.building] = (byBuilding[snap.building] || 0) + 1;
            if (snap.behaviorState) byState[snap.behaviorState] = (byState[snap.behaviorState] || 0) + 1;
        }
        const intentSources = {};
        for (const intent of intents) {
            intentSources[intent.source] = (intentSources[intent.source] || 0) + 1;
        }
        const derivedMetrics = {
            ...this.behaviorMetrics,
            parentCoherentChildren: intents.filter((intent) => intent.reason === 'follow-parent-work').length,
            handoffIntents: intents.filter((intent) => intent.source === 'handoff').length,
        };
        return {
            agentCount: this.agentSprites.size,
            metricsScope: 'since renderer start',
            byBuilding,
            byState,
            intentSources,
            behaviorMetrics: derivedMetrics,
            rollingBehavior: this.behaviorTelemetry?.metrics || null,
            ritualOverflow: this.ritualConductor?.getOverflowCount?.() || 0,
            allocatorMetrics: reservations.metrics || {},
            reservationCount: reservations.reservationCount || 0,
            buildingCrowds: reservations.buildings || {},
            crowd: this._crowdStats || this._summarizeCrowdClusters(),
            localAvoidance: { ...this._localAvoidanceMetrics },
            orca: this.getCrowdOrcaDiagnostics(),
            labelAuction: this.getLabelAuctionDiagnostics(),
        };
    }

    _syncRitualContext() {
        const context = this._ritualContext ||= {
            isAgentVisible: (agentId) => {
                const sprite = this.agentSprites.get(agentId);
                return isSelectableSprite(this, sprite) && !sprite.isArrivalPending?.();
            },
        };
        context.world = this.world;
        context.agentSprites = this.agentSprites;
        this.ritualConductor?.setContext?.(context);
    }

    _canAcceptToolRitual(event) {
        if (!this._worldModeActive) return false;
        return this.ritualConductor?.canAccept?.(event) ?? true;
    }

    // Mirror active pose-bearing rituals onto agent sprites each frame so
    // tool-heavy states read on the character (reading / typing / thinking).
    _syncToolRitualPoses() {
        const renderMode = this._lastRenderStats?.quality?.agentRenderMode || 'full';
        if (renderMode === 'minimal') {
            if (this._lastRitualPoseMode !== 'minimal') {
                for (const sprite of this.agentSprites.values()) {
                    sprite.setToolRitualPose?.(null);
                }
            }
            this._lastRitualPoseMode = 'minimal';
            return;
        }
        if (renderMode === 'compact' && this._ritualSyncFrame % 2 !== 0) return;
        this._lastRitualPoseMode = renderMode;
        const poses = this.ritualConductor?.getAgentPoses?.() || null;
        for (const [agentId, sprite] of this.agentSprites) {
            sprite.setToolRitualPose?.(poses?.get(agentId) || null);
        }
    }

    // Re-trigger ritual admission when a WORKING villager arrives at its
    // building (events emitted mid-walk are rejected by RitualConductor.canAccept).
    _enqueueArrivalRitual(sprite) {
        if (!this._worldModeActive || !this.ritualConductor || !sprite?.agent) return;
        const agent = sprite.agent;
        if (agent.status !== AgentStatus.WORKING || !agent.currentTool) return;
        const building = sprite._lastBuildingType
            || agent.targetBuildingType
            || agent.lastKnownBuildingType
            || null;
        if (!building) return;
        this._syncRitualContext();
        this.ritualConductor.enqueue({
            agentId: agent.id,
            provider: agent.provider || null,
            tool: agent.currentTool,
            input: agent.currentToolInput || null,
            ts: Date.now(),
            building,
        });
    }

    _enqueueSubagentSummonRitual(payload) {
        if (!this._worldModeActive || !this.ritualConductor) return;
        const parentId = payload?.parentId;
        if (!parentId) return;
        // Defensive fallback: AgentEventStream._onAdded should already enrich
        // the dispatched payload, but if subagent_type was added to the world
        // agent after the event fired, surface it here so the ritual label
        // ("SUMMON: code-reviewer") still resolves.
        const childAgent = payload?.childId ? this.world?.agents?.get?.(payload.childId) : null;
        const childAgentName = payload?.childAgentName
            || childAgent?.agentName
            || childAgent?.name
            || null;
        const childSubagentType = payload?.childSubagentType
            || childAgent?.subagent_type
            || childAgent?.subagentType
            || null;
        const targetName = childAgentName || childSubagentType || null;
        this.ritualConductor.enqueue({
            agentId: parentId,
            tool: 'Task',
            input: null,
            ts: payload?.ts || Date.now(),
            building: 'portal',
            childAgentName,
            childSubagentType,
            commandLifecycle: {
                kind: 'spawn',
                targetAgentId: payload?.childId || null,
                targetName,
            },
        });
    }

    _replayActiveToolRituals(options) {
        const force = options?.force ?? false;
        const renderMode = this._lastRenderStats?.quality?.agentRenderMode || 'full';
        if (!force && renderMode !== 'full' && this._ritualSyncFrame % 4 !== 0) return 0;
        this._syncRitualContext();
        const replay = this._ritualReplayOptions ||= {
            force: false,
            shouldEmit: (event, agent) => this._canAcceptToolRitual(event, agent),
        };
        replay.force = force;
        return this.agentEventStream?.emitInitialToolEvents?.(replay) || 0;
    }

    invalidateViewportCaches() {
        invalidateViewportCaches(this);
    }

    _screenDpr() {
        return canvasDpr(this.canvas);
    }

    _screenWidth() {
        return this.canvas?._claudeVilleCssWidth || this.canvas?.clientWidth || this.canvas?.width || 0;
    }

    _screenHeight() {
        return this.canvas?._claudeVilleCssHeight || this.canvas?.clientHeight || this.canvas?.height || 0;
    }

    _screenViewport() {
        const width = this._screenWidth();
        const height = this._screenHeight();
        return {
            width,
            height,
            _claudeVilleCssWidth: width,
            _claudeVilleCssHeight: height,
            _claudeVilleDpr: this._screenDpr(),
        };
    }

    _resetScreenTransform(ctx) {
        const dpr = this._screenDpr();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        SpriteRenderer.disableSmoothing(ctx);
    }

    // 5.2 — steps the flora props' winter state from the season and the C-W2
    // snow bucket (called once a frame after the ground state). A step drops
    // the derived images and repaints the sorted flora props; the `cache`
    // layer ones and the bridges rebake with the terrain, whose staged key
    // carries the season, the snow bucket and `propWinter.key` (so a
    // seasonal overlay sheet decoding after this season's first bake still
    // restages it). The idle frame is invalidated so that restage runs.
    _syncPropWinter() {
        if (!this.propWinter.sync(this._currentSeasonToken(), this._groundState?.snowCover)) return;
        for (const sprite of this._winterPropSprites || []) sprite.invalidateCache();
        this._invalidateIdleFrame?.();
    }

    _invalidateIdleFrame() {
        this._idleFrameDirty = true;
    }

    _cameraIdleStable() {
        const camera = this.camera;
        if (!camera) return false;
        const state = camera.motionState?.() ?? Camera.prototype.motionState.call(camera);
        if (!state.settled) return false;
        const last = this._idleLastRenderCamera;
        return camera.x === last.x && camera.y === last.y && camera.zoom === last.zoom;
    }

    _hasTimedIdleTransition(now = Date.now()) {
        if (this.debugOverlay?.enabled || this.debugOverlay?.pathDebugEnabled) return true;
        // AgentSprite.update (routing, dwelling, chat, movement) runs on a
        // skipped frame too, so a villager standing or chatting needs a paint
        // only for its own timers (pose, bubble, label), and the director's
        // recent tool events only for theirs: one per slow interval.
        let slowTimers = Boolean(this.villageDirector?.toolEvents?.length);
        for (const sprite of this.agentSprites.values()) {
            if (sprite._archiveAnim || sprite.moving) return true;
            if (!sprite.agent?.isDeparted || sprite.chatting || sprite.chatPartner) slowTimers = true;
        }
        if (slowTimers && !(now - this._idleLastRenderAtMs < SLOW_SYSTEMS_INTERVAL_MS)) return true;
        if (this.gateTransits.size || this.gateDoorsOpen || now < this._gateDoorsOpenUntilMs) return true;
        const arrival = this.arrivalDeparture;
        if (
            arrival?.arrivals?.size
            || arrival?.dispatches?.size
            || arrival?.merges?.size
            || arrival?.sigils?.length
            || arrival?.completionCues?.length
            || arrival?.orphanReturns?.length
        ) return true;
        if (this.ritualConductor?.rituals?.length || this.particleSystem?.particles?.length) return true;

        if (now >= this._chronicleNextUpdateAt) return true;

        const director = this.villageDirector;
        if (
            director?.replayActive
            || director?.scenes?.length
            || director?._recoveries?.size
            || director?._pendingBiographyBanners?.length
            || director?.presenceExpiryDue?.(now)
        ) return true;
        const harbor = this.harborTraffic;
        if (
            harbor?._hasTimedLifecycle
            || harbor?.storageTransfers?.size
            || harbor?.harborCrates?.size
            || harbor?.state?.pushEvents?.size
            || harbor?._pendingRepoSummaries?.length
        ) return true;

        // The live clock changes sky, light and deterministic weather. Under
        // reduced motion (the only state that skips) the atmosphere reads it in
        // whole seconds (FP-2, WorldFrameRenderer), so the scene is timeless
        // until the second the last painted frame used has passed.
        if (
            !this.atmosphereState?._frozenDate
            && !Number.isFinite(this.atmosphereState?._hourOverride)
            && (this.replay?.replayClock.now ?? (now - (now % 1000))) !== this._idleLastRenderClockMs
        ) {
            return true;
        }
        const atmosphere = this._lastAtmosphere;
        const weather = atmosphere?.weather;
        const weatherProgress = Number(weather?.transitionProgress);
        if (
            !atmosphere
            || (weather?.timelineMode === 'auto' && weatherProgress > 0 && weatherProgress < 1)
            || (
                weather?.previousType !== weather?.nextType
                && weatherProgress > 0
                && weatherProgress < 1
            )
            || (Number(weather?.precipitation) || 0) > 0.001
            || (Number(this._surfaceWetness) || 0) > 0.001
        ) return true;
        return false;
    }

    _canSkipIdleFrame(now = Date.now()) {
        // FP-2 — a resident world skips only after its byte gate confirmed the
        // static scene: the last rendered frame staged exactly the inputs it
        // had already presented, so nothing this predicate cannot see was
        // still changing. Every changed input renders and re-confirms.
        if (this.gpuWorld?.isActive?.()) {
            if (this.gpuWorld.lastFrameReused !== true) return false;
            // Keep painting through the flight latch and the 150 ms dwell.
            if (this.camera && Boolean(this.gpuWorld.fxView) !== Boolean(this._fxScaleWanted?.())) return false;
        }
        return this.motionScale <= 0
            && !this.inspectionGlass?.isActive()
            && !this._idleFrameDirty
            && this._cameraIdleStable()
            && !this._hasTimedIdleTransition(now)
            && !this._pendingIdleResourceWork();
    }

    _recordIdleRenderState() {
        this._worldFramePresented = true;
        this._idleLastRenderClockMs = this._atmosphereClockMs;
        this._idleLastRenderAtMs = Date.now();
        const camera = this.camera;
        if (camera) {
            this._idleLastRenderCamera.x = camera.x;
            this._idleLastRenderCamera.y = camera.y;
            this._idleLastRenderCamera.zoom = camera.zoom;
        }
        this._idleFrameDirty = false;
    }

    // FP-1b — ambient frames wait for the focused or unfocused cadence (FramePacing.js
    // `ambientFrame`). The verdict on the last frame (walkers, comets,
    // strikes, moments, a camera that moved) holds until the next one; what
    // can change between frames (camera easing, pointer input and duty
    // pacing after a timestamp readback) is read at the tick.
    _ambientTick(tickMs, dutyPaced = this.gpuWorld?.dutyState?.pace30 ?? false) {
        if (!AMBIENT_FRAME_PACING || !this._ambientHint) return false;
        return ambientFrame({
            dutyPaced, fastWalker: this._fastWalker, fastVessel: this._fastVessel,
            cameraMoving: this._cameraEasing(), msSinceInput: tickMs - this._pointerInputAt,
        });
    }

    _noteAmbientFrame() {
        const momentPlaying = takeLiveMoment();
        if (!AMBIENT_FRAME_PACING) return;
        try {
            const arrival = this.arrivalDeparture;
            this._fastWalker = this._fastWalkerOnScreen();
            this._fastVessel = this._fastVesselOnScreen();
            this._ambientHint = ambientFrame({
                cameraMoving: this._cameraMovedSinceAmbientFrame() || this._cameraEasing(),
                cometInFlight: Boolean(arrival?.dispatches?.size || arrival?.merges?.size || arrival?.orphanReturns?.length),
                strikeActive: this._frameStrikeActive === true,
                momentPlaying,
            });
        } catch {
            this._ambientHint = false;
        }
    }

    // Only an urgent trip with the run strip engaged needs 60 fps.
    _fastWalkerOnScreen() {
        const now = Date.now();
        const sprites = this._visibleSortedSprites;
        for (let index = 0; index < sprites.length; index++) {
            const sprite = sprites[index];
            if (sprite?.moving && sprite._running && sprite._urgentRunDue?.(now)) return true;
        }
        return false;
    }

    // A hull in view sailing faster than FAST_VESSEL_PX_PER_FRAME; the
    // harbor answers from its own clock (false until it implements the probe).
    _fastVesselOnScreen() {
        const camera = this.camera;
        if (!camera || !this.harborTraffic?.hasFastVisibleHull) return false;
        const { width, height } = this._screenViewport();
        const topLeft = camera.screenToWorld(0, 0);
        const bottomRight = camera.screenToWorld(width, height);
        const viewport = {
            left: topLeft.x,
            top: topLeft.y,
            right: bottomRight.x,
            bottom: bottomRight.y,
            zoom: camera.zoom,
            thresholdPxPerFrame: FAST_VESSEL_PX_PER_FRAME,
        };
        return this.harborTraffic?.hasFastVisibleHull?.(viewport) ?? false;
    }

    _cameraEasing() {
        const camera = this.camera;
        if (!camera) return false;
        return (camera.motionState?.() ?? Camera.prototype.motionState.call(camera)).moving;
    }

    // A follow spring or a soft follow moves the camera without an easing
    // flag; the idle breath (`_idleDrift`) is ambient.
    _cameraMovedSinceAmbientFrame() {
        const camera = this.camera;
        if (!camera) return false;
        const last = this._ambientCamera;
        const moved = !camera._idleDrift && (
            !(Math.abs(camera.x - last.x) <= 0.01)
            || !(Math.abs(camera.y - last.y) <= 0.01)
            || camera.zoom !== last.zoom
        );
        last.x = camera.x;
        last.y = camera.y;
        last.zoom = camera.zoom;
        return moved;
    }

    resumeAfterFrameFailure() {
        return resumeAfterFrameFailure(this);
    }

    // Emit a smoothed FPS reading roughly twice a second; TopBar renders it.
    _trackFps(now) {
        // The first callback establishes the baseline, not a frame interval.
        // Use a null check because a timestamp of zero is valid in tests.
        if (this._fpsWindowStart == null) {
            this._fpsWindowStart = now;
            this._fpsFrames = 0;
            return;
        }
        this._fpsFrames = (this._fpsFrames || 0) + 1;
        const elapsed = now - this._fpsWindowStart;
        if (elapsed >= 500) {
            eventBus.emit('fps:updated', Math.round((this._fpsFrames * 1000) / elapsed));
            // Broadcast the frame's atmosphere snapshot at the same throttled
            // cadence; the ambient audio director listens so sound tracks the
            // same sky the renderer draws (including debug/mood overrides).
            if (this._lastAtmosphere) eventBus.emit('atmosphere:updated', this._lastAtmosphere);
            this._fpsFrames = 0;
            this._fpsWindowStart = now;
        }
    }

    startPerformanceProfile() {
        this._performanceSamples = {
            slots: new Array(600),
            index: 0,
            count: 0,
            capacity: 600,
        };
        this._frameTimingSamples?.clear?.();
        enableFrameEnvelopeRings(this._frameEnvelope);
        return true;
    }

    stopPerformanceProfile() {
        const profile = this.getPerformanceProfile();
        this._performanceSamples = null;
        if (!getClientPerfMetrics()?.enabled) this._frameEnvelope.ringsEnabled = false;
        return profile;
    }

    getPerformanceProfile() {
        return {
            enabled: Boolean(this._performanceSamples),
            samples: this._collectPerformanceSamples(),
            renderTimings: this._snapshotRenderTimings(),
        };
    }

    frameHealth() {
        // The pressure governor reads this during rendering. Full backend
        // diagnostics also snapshot textures, passes and staging buffers.
        const gpu = this.gpuWorld;
        const postFx = this.postFx;
        const ladder = (gpu?.qualityLadder ?? postFx?.ladder)?.getState();
        const duty = gpu?.dutyState;
        return snapshotFrameEnvelope(this._frameEnvelope, {
            gpuMs: gpu?.gpuMs ?? (postFx?.timerExtension ? postFx.gpuMs : null),
            qualityLevel: ladder || duty ? Math.max(ladder?.effectiveLevel ?? 0, duty?.dutyFloor ?? 0) : undefined,
            qualityReason: ladder?.lastDecisionReason,
        });
    }

    _syncFrameEnvelopeRings() {
        const requested = Boolean(this._performanceSamples || getClientPerfMetrics()?.enabled);
        if (requested) enableFrameEnvelopeRings(this._frameEnvelope);
        else this._frameEnvelope.ringsEnabled = false;
    }

    _recordFrameEnvelope(updateMs, renderMs, totalMs, frameGapMs, failureStage) {
        this._syncFrameEnvelopeRings();
        recordFrameEnvelope(this._frameEnvelope, updateMs, renderMs, totalMs, frameGapMs, failureStage);
    }

    _recordPerformanceSample(updateMs, renderMs, totalMs) {
        const ring = this._performanceSamples;
        if (!ring) return;
        let slot = ring.slots[ring.index];
        if (!slot) {
            slot = {
                updateMs: 0,
                renderMs: 0,
                totalMs: 0,
                agentCount: 0,
                renderMode: null,
            };
            ring.slots[ring.index] = slot;
        }
        slot.updateMs = updateMs;
        slot.renderMs = renderMs;
        slot.totalMs = totalMs;
        slot.agentCount = this.agentSprites.size;
        slot.renderMode = this._lastRenderStats?.quality?.agentRenderMode || null;
        ring.index += 1;
        if (ring.index >= ring.capacity) ring.index = 0;
        if (ring.count < ring.capacity) ring.count += 1;
    }

    _collectPerformanceSamples() {
        const ring = this._performanceSamples;
        if (!ring || ring.count === 0) return [];
        const samples = new Array(ring.count);
        const start = ring.count < ring.capacity ? 0 : ring.index;
        for (let i = 0; i < ring.count; i++) {
            const slot = ring.slots[(start + i) % ring.capacity];
            samples[i] = slot
                ? {
                    updateMs: slot.updateMs,
                    renderMs: slot.renderMs,
                    totalMs: slot.totalMs,
                    agentCount: slot.agentCount,
                    renderMode: slot.renderMode,
                }
                : null;
        }
        return samples;
    }

    _snapshotRenderTimings() {
        const timer = this._frameTimer;
        const rings = this._frameTimingSamples;
        if (!timer && !rings) return this._lastRenderStats?.timings || null;
        const markCount = timer?.markCount || 0;
        const segments = [];
        for (let i = 0; i < markCount; i++) {
            const label = timer.markLabels[i];
            const ring = rings?.get(label);
            segments.push({
                label,
                ms: timer.markMs[i],
                p50: ring ? percentileAtSnapshot(ring.values, 0.5, ring.count) : null,
                p95: ring ? percentileAtSnapshot(ring.values, 0.95, ring.count) : null,
            });
        }
        if (segments.length > 1) {
            segments.sort((a, b) => (Number(b.p95) || 0) - (Number(a.p95) || 0));
        }
        const totalRing = rings?.get('total');
        return {
            totalMs: timer?.lastTotalMs ?? this._lastRenderStats?.timings?.totalMs ?? 0,
            totalP50: totalRing ? percentileAtSnapshot(totalRing.values, 0.5, totalRing.count) : null,
            totalP95: totalRing ? percentileAtSnapshot(totalRing.values, 0.95, totalRing.count) : null,
            segments,
        };
    }

    // Building Sheet (shared/BuildingPanelModel.js) — a narrow, read-only,
    // plain-data projection for ONE building `type`, so the shared panel never
    // reaches into sprites, the allocator or RestSeats. Bounded O(agents +
    // reservations); no village-wide sort; no render state is touched.
    // Occupants and route agents are agent ID strings (never live entities;
    // the model resolves them against the world). Occupants use the domain
    // visit test; route agents are live walkers whose effective intent (the
    // same one `behaviorByAgentId` reports) names `type`, else a WORKING
    // agent's current-tool target — never `lastKnownBuildingType` or the
    // sprite's previous building, so a finished agent walking away is not
    // inbound. `todosUpdatedAt` copies the Task Board slate's plan clock so
    // the panel orders plans as the canvas does. Tavern
    // patrons follow BuildingSprite._arrivedPatronBuilding: seated on a Tavern
    // REST_SEAT (`_seatedSeat()`), standing in REST_STANDS.tavern room
    // (`_holdsRestPlace()`), else inbound; a crew wait is `_subagentWait.pint`.
    getBuildingPanelSnapshot(type, now = Date.now()) {
        const key = normalizeBuildingType(String(type || '').trim().toLowerCase()) || '';
        const snapshot = {
            occupants: [],
            routeAgents: [],
            reservations: [],
            behaviorByAgentId: new Map(),
            squads: [],
            tavernPatrons: null,
            forgeWorkload: null,
            mineAssay: null,
            todosUpdatedAt: null,
        };
        if (!key) return snapshot;
        const building = this.world?.buildings?.get?.(key) || null;
        const agents = this.world?.agents?.values ? [...this.world.agents.values()] : [];
        const sprites = this.agentSprites;
        const isLive = agent => Boolean(agent?.id) && !agent.isDeparted;
        const relevant = new Set();
        const effectiveIntent = sprite => sprite?.behavior?.currentIntent || sprite?._lastIntentSnapshot || null;
        const intentBuilding = sprite => effectiveIntent(sprite)?.building || null;

        const tavern = key === 'tavern'
            ? {
                seatCapacity: REST_SEATS.filter(seat => seat.building === 'tavern').length,
                seated: [],
                standing: [],
                inbound: [],
            }
            : null;
        const patronIds = new Set();

        for (const agent of agents) {
            if (!isLive(agent)) continue;
            const sprite = sprites?.get?.(agent.id) || null;
            if (tavern && sprite?.visitRole === 'rest') {
                const seat = sprite._seatedSeat?.() || null;
                const restAt = seat?.building || sprite._restBuilding || null;
                if (restAt === 'tavern') {
                    const wait = sprite._subagentWait;
                    const waitingOnCrew = wait?.pint === true;
                    let crewOutCount = 0;
                    if (waitingOnCrew) {
                        for (const childId of this.relationshipState?.parentToChildren?.get?.(agent.id) || []) {
                            const child = this.world?.agents?.get?.(childId);
                            if (child && !child.isDeparted) crewOutCount++;
                        }
                        if (!crewOutCount) crewOutCount = Math.max(0, Number(agent.backgroundPending?.count) || 0);
                    }
                    const holds = !sprite.moving && (typeof sprite._holdsRestPlace !== 'function' || sprite._holdsRestPlace());
                    const seatKind = seat ? (seat.occluder === 'stool' ? 'bar' : 'garden') : holds ? 'standing' : 'inbound';
                    const entry = {
                        agentId: agent.id,
                        seatId: seat?.id || null,
                        seatKind,
                        waitingOnCrew,
                        crewWaitSince: waitingOnCrew && wait.since > 0 ? wait.since : null,
                        crewOutCount,
                    };
                    if (seatKind === 'bar' || seatKind === 'garden') tavern.seated.push(entry);
                    else if (seatKind === 'standing') tavern.standing.push(entry);
                    else tavern.inbound.push(entry);
                    patronIds.add(agent.id);
                    relevant.add(agent.id);
                    continue;
                }
            }
            if (building?.isAgentVisiting?.(agent)) {
                if (!tavern) {
                    snapshot.occupants.push(agent.id);
                    relevant.add(agent.id);
                }
                continue;
            }
            if (!sprite?.moving) continue;
            const target = normalizeBuildingType(String(
                intentBuilding(sprite) || (agent.status === 'working' ? agent.targetBuildingType : '') || '',
            ).trim().toLowerCase());
            if (target !== key) continue;
            snapshot.routeAgents.push(agent.id);
            relevant.add(agent.id);
        }
        if (tavern) snapshot.tavernPatrons = tavern;

        for (const reservation of this.visitTileAllocator?.reservations?.values?.() || []) {
            if (!reservation?.agentId || (Number(reservation.expiresAt) || 0) <= now) continue;
            const reservationType = String(reservation.buildingType || '');
            const standard = normalizeBuildingType(reservationType) === key;
            const queue = key === 'command' && reservationType === COMMAND_QUEUE_BUILDING_TYPE;
            const rest = key === 'tavern' && reservationType === REST_SEAT_BUILDING_TYPE
                && (reservation.restBuilding || reservation.seat?.building) === 'tavern';
            if (!standard && !queue && !rest) continue;
            snapshot.reservations.push({
                id: reservation.id || null,
                agentId: reservation.agentId,
                buildingType: reservationType,
                slotId: reservation.slotId || null,
                queueIndex: Number.isInteger(reservation.queueIndex) ? reservation.queueIndex : null,
                queueOverflow: Boolean(reservation.queueOverflow),
                overflow: Boolean(reservation.overflow),
                restBuilding: rest ? 'tavern' : null,
                // A petitioner's wait rank; rank 0 is the longest waiter (#1).
                ...(queue ? { rank: reservation.queueIndex ?? 0 } : {}),
            });
            relevant.add(reservation.agentId);
        }

        for (const agent of agents) {
            if (isLive(agent) && agent.targetBuildingType === key) relevant.add(agent.id);
        }
        for (const id of relevant) {
            const sprite = sprites?.get?.(id) || null;
            if (!sprite) continue;
            const intent = effectiveIntent(sprite);
            snapshot.behaviorByAgentId.set(id, {
                currentIntent: intent ? {
                    reason: intent.reason || null,
                    label: intent.label || null,
                    building: intent.building || null,
                } : null,
                state: sprite.behavior?.state || null,
                moving: Boolean(sprite.moving),
                visitRole: sprite.visitRole || null,
                patron: patronIds.has(id),
            });
        }

        if (key === 'command') {
            const squads = this.relationshipState?.getSnapshot?.()?.squads;
            snapshot.squads = Array.isArray(squads) ? squads.map(squad => ({ ...squad })) : [];
        }
        if (key === 'forge') snapshot.forgeWorkload = this.landmarkActivity?.getForgeWorkload?.(now) || null;
        if (key === 'mine') snapshot.mineAssay = this.landmarkActivity?.getMineAssay?.(now) || null;
        if (key === 'taskboard') {
            const clock = this.buildingRenderer?._taskboardBoardModel?.todosUpdatedAt
                || this._taskboardBoard?.todosUpdatedAt
                || null;
            if (clock && typeof clock.entries === 'function') snapshot.todosUpdatedAt = new Map(clock.entries());
        }
        return snapshot;
    }

    _updateStationarySprite(sprite, particleSink, dt, stagger) {
        const elapsed = (sprite._deferredDwellMs || 0) + Math.min(dt, MAX_DWELL_STEP_MS);
        // A zero timer picks a new route. Wake on the exact frame a dwell
        // expires, even when this sprite's cohort isn't due yet.
        const dwellDue = sprite.waitTimer <= 0 || (!sprite.visitRole && sprite.waitTimer <= elapsed / 16);
        if (stagger && !dwellDue && !sprite._lineAdvance && !sprite.selected
            && this.selectedAgent?.id !== sprite.agent.id && !isAttentionStatus(sprite.agent.status)) {
            if (sprite._stationaryCohort == null) {
                sprite._stationaryCohort = this._nextStationaryCohort;
                this._nextStationaryCohort = (this._nextStationaryCohort + 1) % STATIONARY_COHORTS;
            }
            if (sprite._stationaryCohort !== this._ritualSyncFrame % STATIONARY_COHORTS) {
                sprite._deferredDwellMs = elapsed;
                return;
            }
        }

        if (!sprite._deferredDwellMs) {
            sprite.update(particleSink, dt);
            return;
        }

        // Split only stationary time. Never replay a stride if an intent,
        // reservation or dwell transition starts a walk during catch-up.
        sprite._deferredDwellMs = 0;
        let remaining = elapsed;
        while (remaining > MAX_DWELL_STEP_MS) {
            sprite.update(null, MAX_DWELL_STEP_MS);
            if (sprite.moving || sprite.chatPartner || sprite.chatting) return;
            remaining -= MAX_DWELL_STEP_MS;
        }
        sprite.update(particleSink, remaining);
    }

    _update(dt = 16) {
        this._ritualSyncFrame = (this._ritualSyncFrame + 1) % 1000000;

        // Update camera follow
        if (this.camera) {
            // #attract — let the idle-attract director consider a move before the
            // camera ticks, so any glide it starts advances this same frame.
            this.cameraDirector?.update({
                now: performance.now(),
                dt,
                agentSprites: this.agentSprites,
                gateTransits: this.gateTransits,
                snapshot: this.villageDirector?.getSnapshot?.() || null,
                plaqueCounts: this.buildingRenderer?._plaqueCounts || null,
                plaquePatrons: this.buildingRenderer?.plaquePatrons || null,
            });
            // #50 — pass wall-clock time so the camera can measure idle duration
            // for the Ken-Burns drift independently of accumulated dt.
            this.camera.update(dt, performance.now());
            this.camera.updateFollow(dt);
        }
        if (this._fleetCard?.isOpen) this._updateFleetCard();
        if (this._quotaLedgerCard?.isOpen) this._updateQuotaLedgerCard();
        this._refreshHoverPlate();

        const now = performance.now();
        const chronicleNow = Date.now();
        // Never defer the visit tick (including waiting_on_user). Reconcile
        // intents and allocate from that same snapshot in _updateVisitSystems.
        this._visitAccumulator += dt;
        this._chatMatchAccumulator += dt;
        this._activityAccumulator += dt;
        this._summaryAccumulator += dt;
        // Pick the most overdue 250 ms slow pass (tie-break: visit > chat >
        // activity > summary) so synthetic high-dt frames cannot starve peers.
        let periodicWorkRan = true;
        let relationshipTick = false;
        let activityTick = false;
        let dueSlowPass = -1;
        let maxSlowOverdue = SLOW_SYSTEMS_INTERVAL_MS;
        if (this._visitAccumulator >= maxSlowOverdue) {
            dueSlowPass = 0;
            maxSlowOverdue = this._visitAccumulator;
        }
        if (this._chatMatchAccumulator > maxSlowOverdue || (dueSlowPass < 0 && this._chatMatchAccumulator >= SLOW_SYSTEMS_INTERVAL_MS)) {
            dueSlowPass = 1;
            maxSlowOverdue = this._chatMatchAccumulator;
        }
        if (this._activityAccumulator > maxSlowOverdue || (dueSlowPass < 0 && this._activityAccumulator >= SLOW_SYSTEMS_INTERVAL_MS)) {
            dueSlowPass = 2;
            maxSlowOverdue = this._activityAccumulator;
        }
        if (this._summaryAccumulator > maxSlowOverdue || (dueSlowPass < 0 && this._summaryAccumulator >= SLOW_SYSTEMS_INTERVAL_MS)) {
            dueSlowPass = 3;
        }
        if (dueSlowPass === 0) {
            this._visitAccumulator %= SLOW_SYSTEMS_INTERVAL_MS;
            this._updateVisitSystems(chronicleNow);
        } else if (dueSlowPass === 1) {
            relationshipTick = true;
            this._chatMatchAccumulator %= SLOW_SYSTEMS_INTERVAL_MS;
            if (!this.replay?.recorded) {
                this._updateChatMatching();
                this.agentEventStream?.reconcileChatPairs?.(this.agentSprites);
            }
            this.relationshipState?.reconcile?.({ agentSprites: this.agentSprites, now });
            applyTeamPlazaPreferences(this.relationshipState, this.agentSprites);
        } else if (dueSlowPass === 2) {
            activityTick = true;
            this._activityAccumulator %= SLOW_SYSTEMS_INTERVAL_MS;
        } else if (dueSlowPass === 3) {
            this._summaryAccumulator %= SLOW_SYSTEMS_INTERVAL_MS;
            this._refreshOccupancySummary();
        } else {
            periodicWorkRan = false;
        }
        this._releaseGateEntries();
        this._releasePortalEntries();
        if (!this._coldPortalSettled && this.agentSprites.size > 0) this._coldPortalSettled = true;
        // Admit one periodic pass per frame. Leave collisions due for the
        // next frame and carry overshoot so frame jitter cannot lock phases.
        this._affinityProximityAccumulator += dt;
        if (!periodicWorkRan && this._affinityProximityAccumulator >= AFFINITY_PROXIMITY_INTERVAL_MS) {
            this._affinityProximityAccumulator %= AFFINITY_PROXIMITY_INTERVAL_MS;
            periodicWorkRan = true;
            this._applyAffinityProximity(chronicleNow);
        }
        this.arrivalDeparture?.update?.(now);
        if (!periodicWorkRan && chronicleNow >= this._chronicleNextUpdateAt) {
            this._chronicleNextUpdateAt = chronicleNow + 1000;
            periodicWorkRan = true;
            this._updateChronicleSystems(chronicleNow);
        }

        // Walkers, chat and transit always run at the admitted frame rate.
        // Only stationary bodies beyond the full screen apron may defer.
        const staggerDwell = this.agentSprites.size >= 100;
        let shouldResort = false;
        const completedDepartures = this._completedDepartures;
        completedDepartures.length = 0;
        const viewport = this._screenViewport();
        const frameMotionTimeMs = this.motionTimeMs;
        const frameLightGrade = this._lastAtmosphere?.lightGrade || null;
        const frameNightPhase = this._lastAtmosphere?.phase === 'night';
        for (const sprite of this.agentSprites.values()) {
            if (sprite._archiveAnim) {
                sprite._lastReservationId = null;
                continue;
            }
            sprite._motionTimeMs = frameMotionTimeMs;
            sprite.overlayLightGrade = frameLightGrade;
            sprite.nightPhase = frameNightPhase;
            const visible = this._agentVisibleOnScreen(sprite, viewport);
            const particleSink = visible ? this.particleSystem : null;
            const transit = this.gateTransits.get(sprite.agent?.id);
            if (this.replay?.recorded) {
                sprite._deferredDwellMs = 0;
                const position = sprite.agent.position;
                if (position !== sprite._lastRecordedPosition) {
                    sprite.setTilePosition(position.tileX, position.tileY, position);
                    sprite._lastRecordedPosition = position;
                }
            } else if (((staggerDwell && !visible) || sprite._deferredDwellMs)
                && !sprite.moving && !transit && !sprite.leaving && !sprite._straightWalk
                && !sprite.isArrivalPending?.()
                && !sprite.chatting && !sprite.chatPartner && !this._chatApproachClaims?.has(sprite)) {
                this._updateStationarySprite(sprite, particleSink, dt, staggerDwell && !visible);
            } else {
                if (sprite._deferredDwellMs) sprite._deferredDwellMs = 0;
                sprite.update(particleSink, dt);
            }
            if (transit && !sprite.moving && sprite.hasReachedTarget?.()) {
                if (transit.type === 'departure') {
                    completedDepartures.push(sprite.agent.id);
                } else {
                    this.gateTransits.delete(sprite.agent.id);
                    // 7.4 — through the gate, the villager walks on to its
                    // work instead of loitering in the gate mouth, where the
                    // next arrivals of its file would land on it.
                    if (transit.gate) sprite.waitTimer = 0;
                }
            }
            if (sprite._lastSortedY !== sprite.y) {
                shouldResort = true;
                sprite._lastSortedY = sprite.y;
            }
        }
        for (const agentId of completedDepartures) this._finishGateDeparture(agentId);
        if (shouldResort) {
            this._markSpritesDirty();
        }

        // W5-C — allocation-free 2D ORCA crowd solver with Context Steering,
        // V7 stride lock, WalkClearance walkability clamping, and 10 px final arrival fan.
        const movingSprites = this._movingSprites;
        movingSprites.length = 0;
        for (const sprite of this.agentSprites.values()) {
            if (sprite.moving && !sprite.chatting && !this._isGateChannelTransit(sprite)) {
                movingSprites.push(sprite);
            }
        }
        this._applyLocalAvoidance(movingSprites, dt);
        this._crowdStatsAccumulator += dt;
        this._stationaryOverlapAccumulator += dt;
        const crowdDue = this._crowdStatsAccumulator >= SLOW_SYSTEMS_INTERVAL_MS;
        const overlapDue = this._stationaryOverlapAccumulator >= STATIONARY_OVERLAP_INTERVAL_MS;
        if (!periodicWorkRan && (crowdDue || (!overlapDue && this.agentSprites.size !== this._lastAgentCount))) {
            // An unscheduled roster refresh must leave the regular phase intact.
            if (crowdDue) this._crowdStatsAccumulator %= SLOW_SYSTEMS_INTERVAL_MS;
            this._lastAgentCount = this.agentSprites.size;
            this._crowdStats = this._summarizeCrowdClusters();
            this._sampleBehaviorTelemetry(Date.now());
        } else if (!periodicWorkRan && overlapDue) {
            this._stationaryOverlapAccumulator %= STATIONARY_OVERLAP_INTERVAL_MS;
            if (!this.replay?.recorded) this._resolveStationaryOverlaps();
        }

        // These consumers need every live position but do not require painter
        // order. Defer Y ordering until the render path has viewport-culled.
        const allSpritesSnapshot = this._snapshotAllSprites();
        if (!this.replay?.recorded) {
            for (const sprite of allSpritesSnapshot) sprite.storeWalkPosition?.();
        }
        this._replayActiveToolRituals();
        this.ritualConductor?.update?.(dt);
        this._syncToolRitualPoses();

        // Ship motion is visual and stays frame-smooth. Git/source semantics
        // only need the existing 250ms application cadence.
        this.harborTraffic?.advance?.(dt);
        const pendingGit = this.replay?.pendingGit;
        this.landmarkActivity?.advance?.(dt);
        if (activityTick || pendingGit?.length) {
            const agents = snapshotWorldAgents(this.world, this._activeAgentsSnapshot);
            const harborSources = pendingGit?.length
                ? [...agents, { gitEvents: pendingGit.splice(0) }] : agents;
            this.harborTraffic?.reconcile?.(harborSources, chronicleNow, this.replay?.recorded
                ? { incremental: true } : { repositorySources: this.world?.repositoryGitSources });
            this._harborFailedPushState = this.harborTraffic?.getFailedPushState?.(chronicleNow) || null;
            let activeWorkingCount = 0;
            for (const agent of agents) {
                if (agent?.status === AgentStatus.WORKING) activeWorkingCount++;
            }
            this._activeWorkingCount = activeWorkingCount;
            this.villageDirector?.setHarborState?.(this._harborFailedPushState);
            this.buildingRenderer?.setHarborStatus?.({
                failedPushActive: Boolean(this._harborFailedPushState?.hasFailedPush),
                activeWorkingCount,
            });
            if (this.harborTraffic?.consumeChecksPassFlash?.()) {
                this.buildingRenderer?.triggerWatchtowerChecksFlash?.(Date.now());
            }
            this._syncWave3LiveSystems(agents, allSpritesSnapshot, Date.now());
            if (activityTick) this.landmarkActivity?.reconcile?.(agents, allSpritesSnapshot, chronicleNow);
        }
        const updateNow = Date.now();
        this.villageDirector?.update?.(this, dt, updateNow);
        this.buildingRenderer?.setZoom?.(this.camera?.zoom, this.restZoom);

        // Update building renderer (pass agent sprite positions)
        this.buildingRenderer?.setAgentSprites(allSpritesSnapshot);
        this.buildingRenderer?.update(dt);
        if (relationshipTick && this.focusedSquadIds) this._refreshCouncilFocus();
        this._updateAmbientEffects(dt);
        this._updateChimneySmoke();
        // 6.5 — every pennant and flag steps from this frame's wind and clock.
        setPennantWeather(this._lastAtmosphere?.weather || null, this.motionTimeMs);

        // Reap any agent sprites whose 800ms archive-fade window has expired
        // before the particle update so the next frame draws the final state.
        this._pruneArchiveFadedSprites(Date.now());

        // Seasonal ambience emits drift particles into the shared particle
        // system, capped at ~4 spawns/sec and gated by reduced motion inside
        // SeasonalAmbience.update().
        this.seasonalAmbience?.update?.(dt);

        // W6.2 / W6.3 — the date-seeded ambient events (clock, calendar and
        // the village's own weather only, V3) and the lone cloud's pose.
        this.ambientEvents = ambientEventsForHost(this, updateNow);
        this.ambientLoneCloud = loneCloudPose(
            this.ambientEvents?.frequent,
            this._lastAtmosphere?.effectiveDate?.getTime?.() ?? updateNow,
            this._lastAtmosphere?.weather || null,
            this.ambientLoneCloud || createLoneCloudPose(),
        );

        // Rain splashes at agent feet, gated by weather + reduced motion.
        this._updateRainSplashes(dt);

        // Update particles
        this.particleSystem.update(dt);
    }

    _updateChronicleSystems(now = Date.now()) {
        if (this._chronicleUpdating || this._disposed) return;
        this._chronicleUpdating = true;
        // Trail capture can await hydration across several visit ticks.
        const agents = snapshotWorldAgents(this.world, this._chronicleAgents ||= []);
        const context = {
            waterTiles: this.waterTiles,
            blockedTiles: this._monumentBlockedTiles(),
        };
        // W6.10 — the calendar turns at most once a local midnight (and holds
        // its turn through a live release reveal).
        const lampsLit = lampsLitAt(this._lastAtmosphere);
        (this.villageCalendar ||= new VillageCalendar()).update(this._atmosphereClockMs ?? now, {
            lampsLit,
            revealLive: this.chronicleMonuments?.releaseRevealLive?.() === true,
        });
        const pending = Promise.allSettled([
            this.chronicleMonuments?.update?.(gitEventSources(agents, this.world?.repositoryGitSources), context, now),
            this.trailRenderer?.update?.(agents, now, this._lastAtmosphere),
        ]);
        this._chronicleUpdatePromise = pending;
        pending.finally(() => {
            agents.length = 0;
            if (this._chronicleUpdatePromise === pending) this._chronicleUpdatePromise = null;
            this._chronicleUpdating = false;
            this._reconcileChronicleBanners(Date.now());
            this._invalidateIdleFrame();
        });
    }

    drainChronicleUpdates() {
        return this._chronicleUpdatePromise || Promise.resolve([]);
    }

    _monumentBlockedTiles() {
        if (this._monumentBlockedTilesCache) return this._monumentBlockedTilesCache;
        const out = new Set();
        const grid = this.walkabilityGrid || [];
        if (!grid.length) {
            this._monumentBlockedTilesCache = out;
            return out;
        }
        for (let y = 0; y < MAP_SIZE; y++) {
            for (let x = 0; x < MAP_SIZE; x++) {
                if (!grid[y * MAP_SIZE + x]) out.add(`${x},${y}`);
            }
        }
        this._monumentBlockedTilesCache = out;
        return out;
    }

    _parseTileKey(key) {
        const comma = String(key).indexOf(',');
        if (comma < 0) return null;
        const tileX = Number(String(key).slice(0, comma));
        const tileY = Number(String(key).slice(comma + 1));
        if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) return null;
        return { tileX, tileY };
    }

    // #42 — surface material under a tile, used to key terrain-aware footfall
    // particles (dirt→dust, cobble→scuff, grass→motes, shallow→splash). Reuses
    // the same tile Sets the terrain bake classifies from, so footfalls match
    // the ground the renderer drew. Bridges read as cobble (planked stone deck);
    // deep water never receives footfalls (agents don't walk it).
    _surfaceMaterialAt(tileX, tileY) {
        const key = `${Math.round(tileX)},${Math.round(tileY)}`;
        if (this.waterTiles?.has(key) && !this.bridgeTiles?.has(key)) {
            return this.deepWaterTiles?.has(key) ? 'deep' : 'shallow';
        }
        if (this.bridgeTiles?.has(key)) return 'cobble';
        if (this.mainAvenueTiles?.has(key) || this.commandCenterRoadTiles?.has(key)) return 'cobble';
        if (this.dirtPathTiles?.has(key) || this.pathTiles?.has(key)) return 'dirt';
        return 'grass';
    }

    _updateAmbientEffects(dt = 16) {
        if (!this.motionScale || this.ambientEmitters.length === 0) return;

        const maxParticles = this.particleSystem.maxParticles || 240;
        const activeParticles = this.particleSystem.particles.length || 0;
        if (activeParticles > maxParticles - 40) return;

        const particleBudget = Math.max(0.22, 1 - activeParticles / maxParticles);
        let spawned = 0;
        for (const emitter of this.ambientEmitters) {
            if (spawned >= 1) break;
            const localBudget = this._ambientEmitterBudget(emitter);
            const frameScale = Math.max(0, Math.min(MAX_FRAME_SCALE, dt / 16));
            const chance = 1 - Math.pow(1 - Math.max(0, Math.min(1, emitter.chance * particleBudget * localBudget)), frameScale);
            if (Math.random() < chance) {
                // 0.6 — the mote rises 18 px over its emitter's ground point.
                this.particleSystem.spawn(emitter.particleType, emitter.x, emitter.y - 18, 1, { sortY: emitter.y });
                spawned++;
            }
        }
    }

    // 6.7 — chimney smoke rides its own interval (not the one-ambient-spawn
    // cap above): gated by working presence (V8 isWorkingVisitor, via
    // BuildingSprite.getWorkingPresence), wind-leaned, flattened by rain.
    _updateChimneySmoke() {
        if (!this.motionScale || !this.chimneySmoke) return;
        this.chimneySmoke.update({
            now: this.motionTimeMs,
            timeMs: this.motionTimeMs,
            buildings: this.world?.buildings,
            assets: this.assets,
            presence: this.buildingRenderer?.getWorkingPresence?.() || null,
            particleSystem: this.particleSystem,
            atmosphere: this._lastAtmosphere,
            heatFor: type => (type === 'forge' ? this.buildingRenderer?._forgeGlowIntensity?.() ?? 0 : 0),
            sortYFor: (building, localY, localX) => this.buildingRenderer?.particleSortY?.(building, localY, localX) ?? null,
        });
    }

    // Reduced motion: the chimneys that would be smoking show a static wisp.
    // `lightGrade` is passed only for the ungraded resident overlay.
    _drawChimneySmokeStatic(ctx, lightGrade = null) {
        if (this.motionScale > 0 || !this.chimneySmoke) return;
        this.chimneySmoke.drawStatic(ctx, {
            buildings: this.world?.buildings,
            assets: this.assets,
            presence: this.buildingRenderer?.getWorkingPresence?.() || null,
            atmosphere: this._lastAtmosphere,
            lightGrade,
            weather: this._lastAtmosphere?.weather || null,
        });
    }

    _ambientEmitterBudget(emitter) {
        const nearHarbor = emitter.tileX >= 30 && emitter.tileY >= 15 && emitter.tileY <= 25;
        const nearCommand = emitter.tileX >= 16 && emitter.tileX <= 24 && emitter.tileY >= 16 && emitter.tileY <= 23;
        if (nearCommand) return 0.9;
        if (nearHarbor) return 0.45;
        return 0.65;
    }

    _render(dt = 16, allowTerrainArtifactWait = false, options = null) {
        // #2 — reset the mark governor once per frame before any draw pass runs.
        // Region size scales with zoom so a "screen region" stays roughly fixed
        // in screen pixels regardless of the integer zoom level.
        this.markGovernor.beginFrame({
            regionSize: 200 / (this.camera?.zoom || 1),
            motionScale: this.motionScale,
        });
        this._syncSemanticSummary();
        return renderWorldFrame(this, dt, allowTerrainArtifactWait, options);
    }

    _syncSemanticSummary() {
        let el = this._semanticSummaryEl;
        if (!el || !el.isConnected) {
            el = typeof document !== 'undefined' ? document.getElementById('worldSemanticSummary') : null;
            this._semanticSummaryEl = el;
        }
        if (!el) return;
        const summary = this._occupancySummary?.size === this.agentSprites.size
            ? this._occupancySummary : this._refreshOccupancySummary();
        if (!summary.dirty && summary.selected === this.selectedAgent?.name && summary.element === el) return;
        summary.dirty = false;
        summary.selected = this.selectedAgent?.name;
        summary.element = el;
        const { counts } = summary;
        const selected = this.selectedAgent?.name ? ` Selected ${this.selectedAgent.name}.` : '';
        const text = `Village: ${counts.total} agents. ${counts.needsYou} need you, ${counts.errors} errored, ${counts.quota} quota-limited, ${counts.yourMove} your move, ${counts.watchlist} waiting, ${counts.working} working.${selected}`;
        if (el.textContent !== text) el.textContent = text;
    }

    _reconcileHarborWhileWorldStopped(now = Date.now()) {
        if (this._disposed || !this.harborTraffic) return false;
        if (this.frameId != null) return false;
        if (typeof document !== 'undefined' && document.hidden) return false;
        const agents = snapshotWorldAgents(this.world, this._stoppedHarborAgents ||= []);
        this.harborTraffic.reconcile(agents, now, { repositorySources: this.world?.repositoryGitSources });
        agents.length = 0;
        this._harborFailedPushState = this.harborTraffic.getFailedPushState?.(now) || null;
        const repos = this.harborTraffic.getPendingRepoSummaries?.() ?? [];
        const signature = this._harborPendingReposSignature(repos);
        if (signature === this._harborPendingSignature) return true;
        this._harborPendingSignature = signature;
        eventBus.emit('harbor:updated', repos);
        return true;
    }

    _harborPendingReposSignature(repos = []) {
        if (!Array.isArray(repos) || repos.length === 0) return '';
        return repos
            .map(repo => [
                repo.project || repo.projectPath || repo.path || repo.name || '',
                repo.branch || '',
                repo.pendingCommits ?? repo.count ?? repo.pending ?? '',
                repo.failedPushes ?? '',
                Math.floor((Number(repo.latestEventTime) || 0) / 1000),
                Math.floor((Number(repo.oldestCommitTime) || 0) / 60_000),
                repo.profile?.accent || '',
            ].join(':'))
            .sort()
            .join('|');
    }

    _enumerateFamiliarMoteDrawables(atmosphere = null) {
        const drawables = this._familiarMoteDrawables;
        // The light pass collects the families before the depth draw.
        const now = performance.now();
        for (const family of drawables) {
            family.now = now;
            family.sortY = family.parentSprite.y - 50;
            family.motionScale = this.motionScale;
            family.lighting = atmosphere?.lighting;
        }
        return drawables;
    }

    _reconcileChronicleBanners(now = Date.now()) {
        const list = this.chronicleMonuments?._activeBanners;
        if (!Array.isArray(list)) return null;
        const deferred = this._deferredChronicleBanners || (this._deferredChronicleBanners = []);
        const maxSimultaneous = 2;
        const seenText = new Set();
        let write = 0;
        for (let i = 0; i < list.length; i++) {
            const b = list[i];
            if (!b || Number(b.expiresAt || 0) <= now) continue;
            const key = b.text || `${b.tier || ''}:${b.project || ''}`;
            if (seenText.has(key)) continue;
            seenText.add(key);
            if (write < maxSimultaneous) {
                list[write++] = b;
            } else if (deferred.length < 12) {
                deferred.push(b);
            }
        }
        list.length = write;
        while (list.length < maxSimultaneous && deferred.length > 0) {
            const next = deferred.shift();
            if (!next) continue;
            const key = next.text || `${next.tier || ''}:${next.project || ''}`;
            if (seenText.has(key)) continue;
            seenText.add(key);
            const dur = Math.max(2000, (Number(next.expiresAt || 0) - Number(next.startedAt || 0)) || 6000);
            next.startedAt = now;
            next.expiresAt = now + dur;
            list.push(next);
        }
        return list;
    }

    _prepareThought(sprite, s) {
        if (!overlaySlotPlanner._prepareThought.call(this, sprite, s)) return false;
        if (sprite._thoughtRank >= 2 && this._thoughtViewWorld) {
            const top = Math.min(sprite._thoughtColumn.top, sprite._thoughtColumnTagged.top);
            const shift = Math.ceil((this._thoughtViewWorld.top - sprite.bubbleBaseY) / s - top);
            if (shift > 0) {
                sprite.bubbleBaseY += shift * s;
                sprite.bubbleAnchorDy -= shift;
            }
        }
        return true;
    }

    _agentLabelPriority(sprite, now = performance.now()) {
        const priority = overlaySlotPlanner._agentLabelPriority.call(this, sprite, now);
        // Give a newly admitted routine name a brief tie-break over peers.
        // Collision and occlusion tests still decide whether it fits.
        if (priority >= 800 || sprite.overlaySlot == null || sprite.labelPlate) {
            sprite._routineNamedAt = null;
            return priority;
        }
        sprite._routineNamedAt ??= now;
        return now - sprite._routineNamedAt < 500 ? priority + 1 : priority;
    }

    _drawTerrain(ctx, profileMark = null) {
        SpriteRenderer.disableSmoothing(ctx);
        const cached = this._getTerrainCache();
        if (cached) {
            ctx.drawImage(cached.canvas, cached.bounds.x, cached.bounds.y, cached.bounds.w, cached.bounds.h);
        } else {
            this._drawStaticTerrainSurface(ctx);
        }
        // SD-3 — the sun's lift on the bare terrain, before anything lies on it.
        drawSunLift(ctx);
        profileMark?.('terrain-surface');
        this._drawDynamicWaterHighlights(ctx);
        profileMark?.('water-highlights');
        this._drawWeatherPuddles(ctx);
        profileMark?.('weather-puddles');
        this._drawSurfaceWetnessMarks(ctx, 'ground');
        profileMark?.('surface-wetness');
    }

    _getVisibleTileBounds(margin = 5) {
        return this.camera.getViewportTileBounds(margin);
    }

    // Season token for the live atmosphere, using SeasonalAmbience's shared
    // month→season mapping so the baked ground and the drift particles agree.
    _currentSeasonToken() {
        const atmosphere = this._lastAtmosphere ?? this.atmosphereState?.snapshot?.() ?? null;
        return seasonTokenForAtmosphere(atmosphere) || 'summer';
    }

    // BI-2 — the woods' weekly stage for the same date (a frozen
    // PHENOLOGY_STAGES row; summer without one): the canopies and the
    // ground's leaf litter follow it.
    _currentPhenology() {
        return phenologyForAtmosphere(this._lastAtmosphere ?? this.atmosphereState?.snapshot?.() ?? null);
    }

    // C2 — screen-space spawn anchors for SeasonalAmbience drift. 'canopy'
    // returns visible tree-canopy tops (leaves/petals fall from them), 'flower'
    // returns visible flower tiles (butterflies rise from them). Memoized per
    // frame (keyed on waterFrame) so ~4 spawns/s don't re-scan the scenery each
    // time. Returns [] when nothing of that kind is on screen → the caller falls
    // back to viewport-random spawning.
    _seasonalDriftAnchors(kind) {
        const frameToken = this.waterFrame;
        if (this._driftAnchorFrame !== frameToken || !this._driftAnchorCache) {
            this._driftAnchorFrame = frameToken;
            this._driftAnchorCache = { canopy: null, flower: null };
        }
        const cache = this._driftAnchorCache;
        if (cache[kind]) return cache[kind];
        const points = kind === 'flower'
            ? this._collectFlowerAnchors()
            : this._collectCanopyAnchors();
        cache[kind] = points;
        return points;
    }

    _collectCanopyAnchors() {
        const out = [];
        const camera = this.camera;
        if (!camera) return out;
        const vp = this._screenViewport();
        const zoom = camera.zoom || 1;
        // Spring petals come from flowering crowns. Autumn leaves can
        // still fall from any deciduous tree that has not shed its canopy.
        const petals = this.foliageRenderer?.season === 'spring';
        for (const tree of this.treePropSprites || []) {
            const crown = tree.tree || tree;
            if (petals && !canopyPlan(crown.species, Number(crown.variant), 'spring')?.blossom) continue;
            const key = treeSpriteKey(crown);
            if (key.startsWith('pine.') || key === 'ash.world' || this.foliageRenderer?._shedOf?.(key) >= 1) continue;
            const wx = (tree.tileX - tree.tileY) * TILE_WIDTH / 2;
            const wy = (tree.tileX + tree.tileY) * TILE_HEIGHT / 2;
            const p = camera.worldToScreen(wx, wy);
            if (p.x < -20 || p.y < -20 || p.x > vp.width + 20 || p.y > vp.height + 20) continue;
            // Up onto the canopy: 60 % of the sprite's height (30 texels on a
            // 51-px oak, the crown of a tall woodland tree, plan 5.5); `lift`
            // is that height in world px, down to the tree's ground line.
            const lift = Math.round(-(tree.bounds?.top ?? -50) * 0.6);
            out.push({ x: p.x, y: p.y - lift * zoom, lift, species: crown.species });
            if (out.length >= 48) break;
        }
        return out;
    }

    _collectFlowerAnchors() {
        const out = [];
        const camera = this.camera;
        if (!camera || !this.flowerTiles) return out;
        const vp = this._screenViewport();
        for (const key of this.flowerTiles.keys()) {
            const comma = key.indexOf(',');
            if (comma < 0) continue;
            const tileX = Number(key.slice(0, comma));
            const tileY = Number(key.slice(comma + 1));
            const wx = (tileX - tileY) * TILE_WIDTH / 2;
            const wy = (tileX + tileY) * TILE_HEIGHT / 2;
            const p = camera.worldToScreen(wx, wy);
            if (p.x < -20 || p.y < -20 || p.x > vp.width + 20 || p.y > vp.height + 20) continue;
            out.push({ x: p.x, y: p.y - 6 });
            if (out.length >= 48) break;
        }
        return out;
    }

    // 3.12 — the Canvas water on the resident grammar: the mood copy of the
    // baked water (3.4), then its state (CanvasWaterState: the sunlit course,
    // swell caps and paws, crests, current, swash, rings, caustics, specks,
    // reflection ripple, the Lighthouse sheen, the sun/moon path and the 2.9
    // lamp columns).
    _drawDynamicWaterHighlights(ctx) {
        const atmosphere = this._replaySea?.atmosphere ?? this._lastAtmosphere;
        drawCanvasWaterMood(ctx, this, atmosphere);
        drawCanvasWaterState(ctx, this, atmosphere);
    }

    // 3.4 — the outer ocean beyond the island: one cached, quarter-resolution
    // canvas of dithered depth bands (deepest at the island, lighter only
    // toward the horizon, three static swell rows), scaled nearest-neighbour
    // with the camera. Rebaked by CoastBake only when the quantized grade,
    // water mood, horizon haze or glint bucket changes; one drawImage per
    // frame replaces the old per-frame gradients and animated swells. On the
    // resident path the 2D canvas is ungraded, so the palette arrives
    // pre-graded; Canvas grades the whole frame afterwards.
    _drawDistantSeaHorizon(ctx, atmosphere, { gpuGraded = false } = {}) {
        if (this.replay && !gpuGraded) {
            // Recolor the baked sea strip and its water chunks together. The
            // sky and the procedural swell continue at the frame clock.
            const second = Math.floor(this.replay.replayClock.playhead / 1000);
            if (this._replaySea?.second !== second) this._replaySea = { second, atmosphere };
            atmosphere = this._replaySea.atmosphere;
        }
        drawOuterOcean(ctx, this, atmosphere, { gpuGraded });
    }

    _waterOpenness(tileX, tileY) {
        const meta = this._waterMetaAt(tileX, tileY);
        if (Number.isFinite(Number(meta?.openness))) return Number(meta.openness);
        let waterNeighbors = 0;
        let checks = 0;
        for (let y = tileY - 1; y <= tileY + 1; y++) {
            for (let x = tileX - 1; x <= tileX + 1; x++) {
                if (x === tileX && y === tileY) continue;
                checks++;
                if (this.waterTiles.has(`${x},${y}`)) waterNeighbors++;
            }
        }
        return checks ? waterNeighbors / checks : 0;
    }

    _isOpenSeaTile(tileX, tileY, openness = null) {
        const key = `${tileX},${tileY}`;
        if (!this.waterTiles.has(key) || this.bridgeTiles?.has(key)) return false;
        if (!this.deepWaterTiles.has(key)) return false;
        const open = openness ?? this._waterOpenness(tileX, tileY);
        if (open < 0.62) return false;
        const region = this._waterRegionAt(tileX, tileY, key);
        const profile = this._waterProfileAt(tileX, tileY, key);
        return region === 'openSea' || region === 'sea' || profile === 'openSea';
    }

    _drawSkyCanopy(ctx, atmosphere = null, dt = 16, motionScale = null) {
        const canvas = this._screenViewport();
        if (!canvas || !this.skyRenderer) return;
        ctx.save();
        this._resetScreenTransform(ctx);
        this.skyRenderer.drawCanopy(ctx, { canvas, camera: this.camera, atmosphere, dt, motionScale });
        ctx.restore();
    }

    _tileToWorld(tileX, tileY) {
        return tileToWorld(tileX, tileY);
    }

    setVisualBeat(beat) {
        this._visualBeat = beat || null;
        this.ritualConductor?.setVisualBeat?.(this._visualBeat);
        this.chimneySmoke?.setVisualBeat?.(this._visualBeat);
        this.wildlifeRenderer?.setVisualBeat?.(this._visualBeat);
        setRestSeatVisualBeat(this._visualBeat);
    }

    _trailSurfaceAt(worldX, worldY) {
        const classes = this.groundField?.CLASS || GROUND_CLASS;
        const cls = this.groundField?.classAt?.(worldX, worldY);
        if (cls === classes.WATER) return 'water';
        if (cls === classes.SAND) {
            const coastField = this._coastField || this.coastField;
            const dist = coastField?.signedDistanceAtWorld?.(worldX, worldY);
            // CoastBake WET_SAND_DITHER is -0.27 tiles on land; keep swash tolerance to +0.65.
            if (Number.isFinite(dist) && dist >= -0.27 && dist <= 0.65) return 'wet-shore';
            return 'sand';
        }
        return 'land';
    }

    _syncWave3LiveSystems(agents, allSprites, now) {
        const weather = this._lastAtmosphere?.weather || null;
        const lightGrade = this._lastAtmosphere?.lightGrade || null;
        const hasMotionTime = Number.isFinite(this.motionTimeMs);
        const motionTimeMs = hasMotionTime ? this.motionTimeMs : null;
        const archive = this.world?.buildings?.get?.('archive');
        const archivePoint = archive ? buildingCenterToWorld(archive) : null;
        const bell = this._evensongActive && archive && DISTRICT_PROPS.find(p => p.id === 'prop.quotaTerraceApron');
        const bellPoint = bell && tileToWorldElevated(bell.tileX, bell.tileY, undefined, this.surfaceRegistry);
        this._seatedSeatByAgent ||= new Map();
        this._allyNodCooldowns ||= new Map();

        // 1. Live-only compaction rites (never backfill on first sight).
        if (!this._compactionsPrimedOnce && agents.length > 0) {
            this._compactionsPrimedOnce = true;
            this.arrivalDeparture?.primeCompactions?.(agents);
        } else if (this.arrivalDeparture) {
            for (const agent of agents) {
                if (!agent?.compactions?.length) continue;
                const sprite = this.agentSprites?.get?.(agent.id);
                if (sprite) {
                    this.arrivalDeparture.observeAgentCompactions(agent, sprite, {
                        archivePoint,
                        wallNow: now,
                    });
                }
            }
        }

        // 2. Weather/clock/grade refs on sprites + physical sit/leave bench patina observation.
        const liveIds = this._wave3LiveIds ||= new Set();
        liveIds.clear();
        let hasMovingAgent = false;
        for (const sprite of allSprites) {
            const agent = sprite?.agent;
            if (!agent?.id) continue;
            if (sprite.moving) hasMovingAgent = true;
            liveIds.add(agent.id);
            sprite._weather = weather;
            sprite._weatherDate = this._lastAtmosphere?.effectiveDate || null;
            sprite.overlayLightGrade = lightGrade;
            sprite.nightPhase = this._lastAtmosphere?.phase === 'night';
            if (hasMotionTime) sprite._motionTimeMs = motionTimeMs;
            const seatId = sprite._seatedSeat?.()?.id || null;
            if (bellPoint && !seatId && !sprite.moving && !sprite.chatting
                && sprite.animState === 'idle' && !isAgentDeparted(agent) && !sprite.isArrivalPending?.()) {
                sprite._setFacingGoal?.(dirFromVelocity(bellPoint.x - sprite.x,
                    bellPoint.y - (sprite._visualAnchorY?.() ?? sprite.y)));
            }
            if (!this._seatedSeatByAgent.has(agent.id)) {
                // First sighting baseline: never double-count an already-seated villager on reload.
                this._seatedSeatByAgent.set(agent.id, seatId);
            } else {
                const prevSeat = this._seatedSeatByAgent.get(agent.id) || null;
                if (seatId !== prevSeat) {
                    this._seatedSeatByAgent.set(agent.id, seatId);
                    const repoColorIndex = agent.projectPath ? (repoProfile(agent.projectPath)?.pennantIndex ?? 0) : 0;
                    this.biographyService?.observeRestSeat?.(agent, seatId, repoColorIndex);
                }
            }
        }
        for (const id of this._seatedSeatByAgent.keys()) {
            if (!liveIds.has(id)) this._seatedSeatByAgent.delete(id);
        }

        // 3. Carried artifacts (EFFECT_BUDGET['carried-artifacts']) & workflow ribbons.
        const level = worldEffectLevel(this);
        const artifactBudget = effectBudgetMode('carried-artifacts', level);
        const zoom = this.camera?.zoom || 1;
        const showArtifacts = zoom >= ARTIFACT_MIN_ZOOM && artifactBudget > 0;
        const mends = this.agentEventStream?._mends || null;
        const artifactCandidates = this._artifactCandidates ||= [];
        artifactCandidates.length = 0;
        for (const sprite of allSprites) {
            sprite.carriedArtifact = null;
            if (!showArtifacts || !sprite?.agent?.id) continue;
            const resolved = resolveCarriedArtifact(sprite.agent, {
                now,
                mendLedger: mends,
                casualStroll: sprite.visitRole === 'stroll'
                    || sprite.visitRole === 'errand'
                    || sprite.visitRole === 'winddown',
                idleWalk: sprite.agent.status === AgentStatus.IDLE && Boolean(sprite.moving),
            });
            if (resolved) {
                artifactCandidates.push({
                    id: sprite.agent.id,
                    sprite,
                    x: sprite.x,
                    y: sprite.y,
                    moving: sprite.moving,
                    selected: sprite.selected,
                    artifact: resolved,
                });
            }
        }
        if (artifactCandidates.length) {
            const camera = this.camera;
            const canvas = camera?.canvas;
            const centre = camera ? {
                x: -camera.x + (canvas?._claudeVilleCssWidth || canvas?.clientWidth || 0) / (2 * zoom),
                y: -camera.y + (canvas?._claudeVilleCssHeight || canvas?.clientHeight || 0) / (2 * zoom),
            } : null;
            const admittedArtifacts = selectCarriedArtifacts(artifactCandidates, {
                budget: artifactBudget,
                zoom,
                centre,
            });
            for (const entry of admittedArtifacts) {
                if (entry.sprite) entry.sprite.carriedArtifact = entry.artifact;
            }
            artifactCandidates.length = 0;
        }
        this._workflowRibbons = assignWorkflowRibbons(agents);
        const ribbonsByAgentId = this._workflowRibbons?.byAgentId || null;
        for (const sprite of allSprites) {
            if (!sprite) continue;
            const id = sprite.agent?.id;
            sprite.workflowRibbon = id != null && ribbonsByAgentId
                ? ribbonsByAgentId.get(String(id)) || null
                : null;
        }

        // 4. Passing PairAffinity ally nod (quiet 1px head dip with 30 s pair cooldown).
        if (this._allyNodCooldowns.size) {
            for (const [pairKey, expiry] of this._allyNodCooldowns) {
                if (expiry <= now) this._allyNodCooldowns.delete(pairKey);
            }
        }
        if (hasMovingAgent && this.motionScale > 0 && allSprites.length >= 2) {
            this._syncAllyNods(allSprites, now, hasMotionTime ? motionTimeMs : now);
        }
    }

    _admitFrameReportCairns(sortedSprites, zoom = this.camera?.zoom || 1) {
        // Only previously admitted leads (at most CAIRN_VIEW_CAP) can carry a
        // stale mark. Clear those even if they just left the screen apron.
        if (!this._cairnScratch) {
            this._cairnScratch = { previous: [], doorCounts: new Map(), returnedTrims: [] };
            for (const sprite of sortedSprites || []) {
                if (sprite) sprite._cairnSpec = null;
            }
        }
        const { previous, doorCounts, returnedTrims } = this._cairnScratch;
        for (const sprite of previous) sprite._cairnSpec = null;
        previous.length = 0;
        if (Number(zoom) < ARTIFACT_MIN_ZOOM || !sortedSprites?.length) return [];

        const { squadsByParent, rollupByParent } = this._occupancySummary || this._refreshOccupancySummary();
        if (!squadsByParent.size && !rollupByParent.size) return [];
        const childTrims = this._childTrimById;
        doorCounts.clear();
        const gov = this.markGovernor || getActiveMarkGovernor();
        const admittedCairns = [];
        let viewCount = 0;

        for (const sprite of sortedSprites) {
            if (viewCount >= CAIRN_VIEW_CAP) break;
            const agent = sprite?.agent;
            if (!agent?.id || sprite.moving || isAgentDeparted(agent) || sprite.isArrivalPending?.()) continue;
            const entry = squadsByParent.get(agent.id);
            const rollup = rollupByParent.get(agent.id);
            if (!entry && !rollup) continue;

            const completedLive = entry ? entry.completedLiveIds.size : 0;
            const departedOrRetained = entry ? entry.departedOrRetainedIds.size : 0;
            const returned = completedLive + Math.max(departedOrRetained, Number(rollup?.returned) || 0);
            const liveOutstanding = entry ? entry.outstandingIds.size : 0;
            const rollupOutstanding = Math.max(0, (Number(rollup?.out) || 0) - completedLive);
            const outstanding = Math.max(liveOutstanding, rollupOutstanding);
            if (returned + outstanding <= 0) continue;

            // Keep returnedTrims index-aligned with returned units (never strip null trims).
            returnedTrims.length = 0;
            if (entry) {
                for (const childId of entry.returnedOrder) {
                    const childSprite = this.agentSprites.get(childId) || null;
                    returnedTrims.push(childSprite?._providerTrimColor?.() || childTrims.get(childId) || null);
                }
            }
            while (returnedTrims.length < returned) returnedTrims.push(null);

            const footX = Number.isFinite(sprite._placeX) ? sprite._placeX : sprite.x;
            const footY = Number.isFinite(sprite._placeY) ? sprite._placeY : sprite.y;
            const doorKey = nearestBuildingDoorKey(this.world?.buildings, footX, footY);
            const doorCount = doorKey ? (doorCounts.get(doorKey) || 0) : 0;
            if (doorKey && doorCount >= CAIRN_DOOR_ZONE_CAP) continue;

            const dirName = typeof sprite.direction === 'string'
                ? sprite.direction
                : (DIRECTIONS[sprite.direction] || '');
            const west = /w$/.test(dirName);

            const admitted = admitReportCairn({
                id: agent.id,
                returned,
                outstanding,
                returnedTrims,
                footX,
                footY,
                west,
                governor: gov,
                viewCount,
                doorCount,
            });
            if (!admitted) continue;
            sprite._cairnSpec = admitted;
            previous.push(sprite);
            admittedCairns.push(admitted);
            viewCount += 1;
            if (doorKey) doorCounts.set(doorKey, doorCount + 1);
        }
        return admittedCairns;
    }

    // 1.4 / 3.4 Canvas parity — called from the Canvas terrain pass with the
    // world transform applied, over the whole visible rect below the sea
    // horizon (island and sea), so the sea carries the island's shadows.
    // Motion time matches the resident composite's clock.
    _drawCloudShadowCourses(ctx, atmosphere = null, perfNow = 0) {
        const m = ctx.getTransform?.();
        const width = ctx.canvas?.width || 0;
        const height = ctx.canvas?.height || 0;
        if (!m || !(m.a > 0) || !(m.d > 0) || !width || !height) return false;
        const x0 = -m.e / m.a;
        const x1 = (width - m.e) / m.a;
        const y0 = Math.max(OCEAN_HORIZON_WORLD_Y, -m.f / m.d);
        const y1 = (height - m.f) / m.d;
        if (!(y1 > y0)) return false;
        return drawCloudShadowCourses(ctx, {
            coast: this._coastBake,
            atmosphere,
            region: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }],
            timeMs: this.motionTimeMs ?? perfNow,
            reducedMotion: !((this.motionScale ?? 1) > 0),
            lone: this.ambientLoneCloud,
        });
    }

    _drawAtmosphere(ctx, atmosphere = null, dt = 16, ambientLightSources = null, profileMark = null) {
        const canvas = this._screenViewport();
        if (this._shouldUseFastAtmosphere()) {
            this._drawFastAtmosphereWash(
                ctx,
                canvas,
                atmosphere,
                dt,
                ambientLightSources,
                profileMark,
            );
            return;
        }
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';

        // C2 — grade the finished world layer with the evaluated grade: the
        // night desaturation, the cached ambient multiply (with its stepped
        // vignette) and the lift floor, in the resident shader's order.
        const { grade } = canvasGradeFor(atmosphere);
        drawCanvasGradeSaturation(ctx, canvas.width, canvas.height, grade);
        ctx.save();
        ctx.globalCompositeOperation = 'multiply';
        ctx.drawImage(this._getAtmosphereVignette(canvas, atmosphere), 0, 0, canvas.width, canvas.height);
        ctx.restore();
        drawCanvasGradeGain(ctx, canvas.width, canvas.height, grade);
        drawCanvasGradeLift(ctx, canvas.width, canvas.height, grade);
        drawCanvasGradeGamma(ctx, canvas.width, canvas.height, grade);
        profileMark?.('atmosphere-grade');

        // 3.2 — source-coloured wet reflections come before the halos: the
        // patch below a lamp belongs to the ground, the halo to the air.
        this._drawWetSourceReflections(ctx, canvas, atmosphere);
        // 1.2 — stepped multiplicative pools at the real emitters, shared with
        // the fast path, landed once through the pool layer.
        const pools = this._beginPoolLayer(ctx, canvas);
        this._drawLightGlowStamps(pools, canvas, atmosphere, ambientLightSources);
        this._drawLanternGlows(pools, canvas, atmosphere);
        this._landPoolLayer(ctx);
        profileMark?.('atmosphere-lights');

        ctx.restore();
    }

    _drawFastAtmosphereWash(
        ctx,
        canvas,
        atmosphere = null,
        dt = 16,
        ambientLightSources = null,
        profileMark = null,
    ) {
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';

        // E1 (fast path) — the same C2 grade as the cached overlay path: the
        // desaturation and lift fills around a small quarter-size multiply
        // stamp (5.1) whose stepped vignette survives the nearest stretch.
        const { grade } = canvasGradeFor(atmosphere);
        drawCanvasGradeSaturation(ctx, canvas.width, canvas.height, grade);
        ctx.save();
        ctx.globalCompositeOperation = 'multiply';
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(this._getFastVignetteStamp(canvas, atmosphere), 0, 0, canvas.width, canvas.height);
        ctx.restore();
        drawCanvasGradeGain(ctx, canvas.width, canvas.height, grade);
        drawCanvasGradeLift(ctx, canvas.width, canvas.height, grade);
        drawCanvasGradeGamma(ctx, canvas.width, canvas.height, grade);
        profileMark?.('atmosphere-grade');

        // 3.2 — the fast path keeps the same capped, cached wet reflections.
        this._drawWetSourceReflections(ctx, canvas, atmosphere);
        // E3 — restore light glows on the fast path (previously dropped exactly
        // when zoomed into a building at night), capped at the ~12 nearest.
        this._drawFastPathLightGlows(ctx, canvas, atmosphere, ambientLightSources);
        profileMark?.('atmosphere-lights');

        ctx.restore();
    }

    ambientDiagnostics() {
        return ambientDebugSnapshot(this);
    }

    getWorldPerformanceDiagnostics() {
        const liveSpriteCanvases = new Set();
        for (const sprite of this.agentSprites.values()) {
            if (sprite?.spriteCanvas) liveSpriteCanvases.add(sprite.spriteCanvas);
        }
        let liveSpriteCanvasPixels = 0;
        for (const canvas of liveSpriteCanvases) liveSpriteCanvasPixels += canvasPixelCount(canvas);
        return {
            frameFailures: {
                ...(this._frameFailureStats || {}),
                byStage: { ...(this._frameFailureStats?.byStage || {}) },
                reportIntervalMs: WORLD_FRAME_ERROR_REPORT_INTERVAL_MS,
                maxConsecutive: WORLD_FRAME_MAX_CONSECUTIVE_FAILURES,
            },
            boundedState: {
                lightFadeColors: this.lightFadeColorCache?.size || 0,
                lightFadeColorLimit: LIGHT_FADE_COLOR_CACHE_LIMIT,
                lightFadeColorEvictions: this._lightFadeColorCacheEvictions || 0,
                lightColorRgbEntries: this.lightColorRgbCache?.size || 0,
                lightColorRgbLimit: LIGHT_COLOR_RGB_CACHE_LIMIT,
                lightColorRgbEvictions: this._lightColorRgbCacheEvictions || 0,
                nicknames: this._nicknames?.size || 0,
                nicknameLimit: NICKNAME_CACHE_LIMIT,
                liveSpriteCanvases: liveSpriteCanvases.size,
                liveSpriteCanvasPixels,
            },
            waterDescriptors: {
                total: this._waterTileDescriptors?.length || 0,
                canvasWater: this._canvasWater?.stats || null,
            },
            harbor: this.harborTraffic?.getDiagnostics?.() || null,
            trails: this.trailRenderer?.getDiagnostics?.() || null,
            events: this.agentEventStream?.getDiagnostics?.() || null,
            landmarks: this.landmarkActivity?.getDiagnostics?.() || null,
            monuments: this.chronicleMonuments?.getDiagnostics?.() || null,
            visits: this.visitIntentManager?.getDiagnostics?.() || null,
            allocator: this.visitTileAllocator?.getDiagnostics?.() || null,
            orca: this.getCrowdOrcaDiagnostics(),
            labelAuction: this.getLabelAuctionDiagnostics(),
            behavior: this.behaviorTelemetry?.metrics || null,
            ambient: this.ambientDiagnostics(),
            relationships: this.relationshipState?.getDiagnostics?.() || null,
            council: getCouncilRingDiagnostics(this.relationshipState),
            pathfinder: this.pathfinder?.getDiagnostics?.() || null,
            gpuWorld: this.gpuWorld?.getDiagnostics?.() || null,
            worldRendererMode: this.worldRendererMode,
            worldBackendReason: this.worldBackendReason,
        };
    }

    getDiagnostics() {
        return {
            orca: this.getCrowdOrcaDiagnostics(),
            labelAuction: this.getLabelAuctionDiagnostics(),
            allocator: this.visitTileAllocator?.getDiagnostics?.() || null,
            crowd: this._crowdStats || this._summarizeCrowdClusters(),
            performance: this.getWorldPerformanceDiagnostics(),
        };
    }

    getCanvasBudget() {
        const sky = this.skyRenderer?.getCanvasBudget?.() || {};
        const trail = this.trailRenderer?.getCanvasBudget?.() || {};
        const postFxFeed = this.postFxFeed?.getCanvasBudget?.() || {};
        const postFxResources = this.postFx?.getResourceAccounting?.() || gpuResourceAccounting();
        const gpuWorldResources = this.gpuWorld?.getResourceAccounting?.() || {
            textures: {},
            attachments: {},
            buffers: {},
        };
        const gpuResources = gpuResourceAccounting({
            textures: {
                ...Object.fromEntries(Object.entries(postFxResources.textures || {}).map(([name, bytes]) => [`postfx.${name}`, bytes])),
                ...Object.fromEntries(Object.entries(gpuWorldResources.textures || {}).map(([name, bytes]) => [`gpuWorld.${name}`, bytes])),
            },
            attachments: {
                ...Object.fromEntries(Object.entries(postFxResources.attachments || {}).map(([name, bytes]) => [`postfx.${name}`, bytes])),
                ...Object.fromEntries(Object.entries(gpuWorldResources.attachments || {}).map(([name, bytes]) => [`gpuWorld.${name}`, bytes])),
            },
            buffers: {
                ...Object.fromEntries(Object.entries(postFxResources.buffers || {}).map(([name, bytes]) => [`postfx.${name}`, bytes])),
                ...Object.fromEntries(Object.entries(gpuWorldResources.buffers || {}).map(([name, bytes]) => [`gpuWorld.${name}`, bytes])),
            },
        });
        let wallPaint = 0;
        for (const entry of this._wallPaintCache?.values() || []) {
            wallPaint += canvasPixelCount(entry.albedo) + canvasPixelCount(entry.surface);
        }
        const volatile = {
            wallPaint,
            wildlife: this.wildlifeRenderer?.getCanvasBudget?.()?.volatilePixels || 0,
            roofWeather: this.buildingRenderer?.roofWeather?.getCanvasBudget?.()?.volatilePixels || 0,
            hazeField: canvasPixelCount(this._hazeField),
            canvasPuddleLayer: canvasPixelCount(this._canvasPuddleLayer),
            seaFretBanks: canvasPixelCount(this._seaFretBanks),
            fastVignette: canvasPixelCount(this._fastVignetteStamp),
            poolLayer: canvasPixelCount(this._poolLayer),
            poolShadeLayer: canvasPixelCount(this._poolShadeLayer),
            gpuPackedMaterialSidecars: canvasMapPixelCount(this._gpuPackedMaterialSidecars),
            gpuTerrainMaterialSidecar: canvasPixelCount(this._gpuTerrainMaterialSidecar),
            terrain: canvasPixelCount(this.terrainCache),
            sky: sky.volatilePixels || 0,
            trail: trail.volatilePixels || 0,
            postFxMask: postFxFeed.volatilePixels || 0,
            atmosphere: canvasPixelCount(this.atmosphereVignetteCache),
            lightGradients: canvasMapPixelCount(this.lightGradientCache),
            ...canvasWaterBudget(this._canvasWater),
            outerOcean: canvasPixelCount(this._outerOcean?.strip),
            poolReceiverMask: poolReceiverMaskPixels(this),
            emitterCuts: emitterCutsVolatilePixels(this).total,
            gpuAgentAtlas: canvasPixelCount(this._gpuAgentFrameAtlas),
            gpuAgentMaterialAtlas: canvasPixelCount(this._gpuAgentMaterialAtlas),
            gpuAgentEmissiveAtlas: canvasPixelCount(this._gpuAgentEmissiveAtlas),
            semanticGround: canvasPixelCount(this._semanticGroundCanvas),
            groundCueAtlas: canvasPixelCount(this._groundCueRecorder?.atlas?.canvas),
            shadeField: canvasPixelCount(this._shadeFieldState?.canvas),
        };
        const volatilePixels = Object.values(volatile).reduce((sum, value) => sum + value, 0);
        const visibleCanvasPixels = canvasPixelCount(this.canvas);
        const overlayCanvasPixels = canvasPixelCount(this.overlayCanvas);
        const retainedAssetPixels = this.foliageRenderer?.getRetainedPixels?.() || 0;
        const shadeBufferBytes = shadeFieldBufferBytes(this);
        const resources = unifiedRendererResourceAccounting({
            visibleCanvasPixels: visibleCanvasPixels + overlayCanvasPixels,
            volatileCanvasPixels: volatilePixels,
            retainedCanvasPixels: retainedAssetPixels,
            gpu: gpuResources,
            cpuDerivedEstimates: { 'shadeField.buffers': shadeBufferBytes },
        });
        return {
            budgets: CANVAS_BUDGET,
            dpr: this._screenDpr(),
            running: this.running,
            worldModeActive: this._worldModeActive,
            worldResourcesSuspended: this._worldResourcesSuspended,
            worldResumeInFlight: this._worldResumePromise !== null,
            worldResumeFailures: this._worldResumeFailures,
            rafPending: this.frameId !== null,
            visibleCanvasPixels,
            volatile,
            volatilePixels,
            shadeFieldBufferBytes: shadeBufferBytes,
            retainedAssetPixels,
            domCanvasPixels: canvasPixelCount(this.fxCanvas) + overlayCanvasPixels,
            resources,
            cacheCounts: {
                lightGradients: this.lightGradientCache?.size || 0,
                lightFadeColors: this.lightFadeColorCache?.size || 0,
                lightColorRgb: this.lightColorRgbCache?.size || 0,
                fantasyForestTrees: this.foliageRenderer?.cacheSize || 0,
            },
            cacheStats: {
                assets: this.assets?.cacheStats?.() || null,
                compositor: this.compositor?.cacheStats?.() || null,
                agentSprites: AgentSprite.sharedCacheStats?.() || null,
            },
            gpu: this.gpuWorld?.getDiagnostics?.() || null,
            terrainCache: this.getTerrainCacheDiagnostics(),
            runtime: this.getWorldPerformanceDiagnostics(),
        };
    }

    _drawAtmosphereDebug(ctx, atmosphere) {
        if (!atmosphere) return;
        const lighting = atmosphere.lighting || {};
        const motion = atmosphere.motion || {};
        const clock = atmosphere.clock || {};
        const weather = atmosphere.weather || {};
        const reactions = atmosphere.reactions || {};
        const lines = [
            `ATM ${atmosphere.phase} ${(atmosphere.phaseProgress || 0).toFixed(2)}`,
            `CLOCK ${clock.label || '--:--'}:${String(clock.seconds ?? 0).padStart(2, '0')}  MIN ${Math.floor(clock.minuteOfDay ?? 0)}`,
            `WX ${weather.type || 'clear'} ${(weather.intensity || 0).toFixed(2)} R${(weather.precipitation || 0).toFixed(2)} F${(weather.fog || 0).toFixed(2)}  WIND ${motion.windX ?? 0}`,
            `LIGHT A${(lighting.ambientLight ?? 1).toFixed(2)} S${(lighting.shadowAlpha ?? 0).toFixed(2)} B${(lighting.lightBoost ?? 1).toFixed(2)}`,
            `REACT P${(reactions.puddleAlpha || 0).toFixed(2)} W${(reactions.windowWarmth || 0).toFixed(2)} G${(reactions.warmGlint || 0).toFixed(2)}`,
            `MOTION D${motion.driftEnabled ? 1 : 0} P${motion.particleEnabled ? 1 : 0}`,
            `RITUALS ${(this.ritualConductor?.getSnapshot?.() || []).length} OVER ${this.ritualConductor?.getOverflowCount?.() || 0}`,
            `SKY ${atmosphere.cacheKey}`,
        ];
        const panelHeight = 16 + lines.length * 14;
        ctx.save();
        ctx.font = WORLD_BODY_FONT_11;
        ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = 'rgba(4, 10, 18, 0.72)';
        ctx.fillRect(12, 58, 520, panelHeight);
        ctx.fillStyle = 'rgba(142, 204, 255, 0.48)';
        ctx.fillRect(12, 58, 520, 1);
        ctx.fillRect(12, 58 + panelHeight - 1, 520, 1);
        ctx.fillRect(12, 59, 1, panelHeight - 2);
        ctx.fillRect(531, 59, 1, panelHeight - 2);
        ctx.fillStyle = '#cce9ff';
        for (let i = 0; i < lines.length; i++) {
            ctx.fillText(lines[i], 20, 77 + i * 14);
        }
        ctx.restore();
    }
}

// Keep the prewarm entry points static. The class adapts resolveBackend and
// extends the overlay planner's thought placement and label priority.
installDelegateMethods(IsometricRenderer.prototype, [
    agentRosterController,
    canvasPoolLights,
    framingSubjects,
    terrainSceneBuild,
    crowdStepper,
    worldInput,
    worldLifecycle,
    overlaySlotPlanner,
    { methods: worldBackendController, skip: ['prewarmBackend', 'releasePrewarmedBackend'] },
    worldLightSources,
    weatherSurfaceMarks,
]);
