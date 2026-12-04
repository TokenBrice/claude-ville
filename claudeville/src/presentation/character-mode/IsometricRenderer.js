import { TILE_WIDTH, TILE_HEIGHT, MAP_SIZE } from '../../config/constants.js';
import { WORLD_BODY_FONT_11 } from '../../config/theme.js';
import { normalizeBuildingType } from '../../config/buildings.js';
import { REST_SEATS, VILLAGE_GATE } from '../../config/townPlan.js';
import { AMBIENT_SCENIC_POINTS, DISTRICT_PROPS } from '../../config/scenery.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { isAttentionStatus } from '../../domain/services/StatusResolver.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { AgentBiography } from '../../domain/value-objects/AgentBiography.js';
import { patinaFor } from '../../application/AgentBiographyService.js';
import { repoProfile } from '../shared/RepoColor.js';
import { Camera } from './Camera.js';
import { createMotionClock, advanceMotionClock, virtualFramesFor, SPEED_RUNGS } from './MotionClock.js';
import { AMBIENT_FRAME_PACING, FAST_VESSEL_PX_PER_FRAME, admitFrame, ambientFrame, createFramePacing, resetFramePacing } from './FramePacing.js';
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
    normalizeSpeechDisplay,
    overlayContextAttributes,
    publishDisplayStatus,
    readHdrHighlights,
    readSignageMode,
    readSpeechDisplay,
} from '../shared/DisplaySettings.js';
import { installP3OverlayInks, readDisplayMedia, setOverlayInksP3, watchDisplayMedia } from './DisplayColor.js';
import { CameraDirector } from './CameraDirector.js';
import { ParticleSystem } from './ParticleSystem.js';
import { AgentSprite, MUTUAL_CHAT_MAX_MS, ONE_SIDED_CHAT_GRACE_MS } from './AgentSprite.js';
import { WorldAgentSprite } from './WorldAgentSprite.js';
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
import { AtmosphereState, sourceEnergyFor } from './AtmosphereState.js';
import { WeatherRenderer } from './WeatherRenderer.js';
import { WildlifeRenderer } from './WildlifeRenderer.js';
import { FoliageRenderer } from './FoliageRenderer.js';
import { PropWinter, WINTER_PROPS } from './PropWinter.js';
import { SeasonalAmbience, phenologyForAtmosphere, seasonTokenForAtmosphere } from './SeasonalAmbience.js';
import { ambientEventsForHost, ambientDebugSnapshot } from './AmbientEvents.js';
import { ChimneySmoke } from './ChimneySmoke.js';
import { setPennantWeather } from './PixelPennant.js';
import { openGroundTiles } from './AmbientGround.js';
import { GROUND_CLASS, installGroundBake } from './GroundBake.js';
import { drawSunLift, releaseFrameShade } from './RakingLight.js';
import { releaseShadeField, shadeFieldBufferBytes } from './ShadeField.js';
import { OCEAN_HORIZON_WORLD_Y, coastDistanceProbe, drawCanvasWaterMood, drawOuterOcean, registerCoastBake, releaseOuterOcean, riverCurrentAt } from './CoastBake.js';
import { canvasWaterBudget, drawCanvasWaterState, releaseCanvasWaterLayers } from './CanvasWaterState.js';
import { REVEAL_SAMPLE_H, REVEAL_SAMPLE_W, sampleRevealBands, sampleRevealBandsAsync } from './RevealBands.js';
import { Compositor } from './Compositor.js';
import { HarborTraffic } from './HarborTraffic.js';
import { BridgeLanterns } from './BridgeLanterns.js';
import { LandmarkActivity } from './LandmarkActivity.js';
import { AgentEventStream } from './AgentEventStream.js';
import { bindSquadNotice, notifySquadWatchers } from './SquadNotice.js';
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
import { getBuildingApertureProfile } from './BuildingVisualRegistry.js';
import { InspectionGlass, GLASS_EVENT, readGlassSetting } from './InspectionGlass.js';
import { postcardFrame, strikePostcard } from './Postcard.js';
import { fireBreath, HEARTH_TONE } from './LightSourceRegistry.js';
import { applyTeamPlazaPreferences, getCouncilRingDiagnostics, releaseCouncilRingState } from './CouncilRing.js';
import { ArrivalDepartureController } from './ArrivalDeparture.js';
import { agentPathAlias, extractRecipientName } from '../../domain/services/RecipientResolver.js';
import { isAgentMessageTool } from '../../domain/services/ToolIdentity.js';
import { bucketCounts } from '../../domain/services/SignalLedger.js';
import { BUILDING_EVENTS } from '../../domain/events/DomainEvent.js';
import { ChronicleMonuments } from './ChronicleMonuments.js';
import { TrailRenderer } from './TrailRenderer.js';
import { Chronicler } from './Chronicler.js';
import { VillageDirector } from './VillageDirector.js';
import { VILLAGE_SURFACES, spillContact, supportHeight } from './SurfaceProjection.js';
import { tileToWorld, worldToTile, buildingCenterToWorld, tileToWorldElevated } from './Projection.js';
import { createThoughtCandidatePool } from './ThoughtColumn.js';
import { StaticPropSprite } from './StaticPropDrawables.js';
import { setRestSeatVisualBeat } from './RestSeats.js';
import { renderWorldFrame } from './WorldFrameRenderer.js';
import { createPostFx } from './postfx/PostFx.js';
import { createPostFxFeed } from './postfx/PostFxFeed.js';
import { createGpuWorldRenderer, probeWebgl2Raster, snapshotWebglFence } from './gpu/GpuWorldRenderer.js';
import {
    ARTIFACT_MIN_ZOOM,
    CAIRN_DOOR_ZONE_CAP,
    CAIRN_VIEW_CAP,
    admitReportCairn,
    assignWorkflowRibbons,
    resolveCarriedArtifact,
    selectCarriedArtifacts,
} from './CarriedArtifact.js';
import {
    effectBudgetMode,
    forcedGpuWorldRendererMode,
    isChromiumBrowser,
    localLightPhaseForLighting,
    resolveGpuWorldRendererMode,
    shouldProbeWebGpu,
    webGpuOutcomeSkipsProbe,
} from './gpu/GpuWorldPolicy.js';
import { NEUTRAL_GRADE } from './GradeEvaluator.js';
import { poolReceiverMask, poolReceiverMaskPixels, releasePoolReceiverMask } from './CanvasPoolMask.js';
import { emitterCutsVolatilePixels, releaseEmitterCutsBacking } from './EmitterCuts.js';
import {
    canvasGradeMultiply,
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
    releaseCanvasBackingStore,
    releaseCanvasMap,
    unifiedRendererResourceAccounting,
} from './CanvasBudget.js';
import { weatherSurfaceMarks } from './WeatherSurfaceMarks.js';
import { LIGHT_FADE_COLOR_CACHE_LIMIT, LIGHT_COLOR_RGB_CACHE_LIMIT, worldLightSources } from './WorldLightSources.js';
import { worldInput } from './WorldInput.js';
import { overlaySlotPlanner } from './OverlaySlotPlanner.js';
import { terrainSceneBuild } from './TerrainSceneBuild.js';
import { crowdStepper, PORTAL_COLD_SETTLE_LIMIT } from './CrowdStepper.js';

export { GATE_ENTRY_LANES } from './CrowdStepper.js';

// Keep the field through a quick return so midday shade is already in the first frame.
const SHADE_SUSPEND_GRACE_MS = 2000;
// #8 — cadence of harbor reconciliation while the World loop is stopped.
const HARBOR_SEMANTICS_IDLE_MS = 1000;
const WATER_FRAME_STEP = 0.03;
const NICKNAME_CACHE_LIMIT = 256;
const WORLD_FRAME_ERROR_REPORT_INTERVAL_MS = 5000;
const WORLD_FRAME_MAX_CONSECUTIVE_FAILURES = 3;
const WORLD_FRAME_RETRY_INITIAL_MS = 1000;
const WORLD_FRAME_RETRY_MAX_MS = 8000;
const WORLD_FALLBACK_PREP_TIMEOUT_MS = 5000;
const DEBUG_GLOBAL_OWNERS = new WeakMap();

function isAgentDeparted(agent) {
    return agent?.isDeparted === true
        || (agent?.departedAt != null && Number.isFinite(Number(agent.departedAt)));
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

function rebuildBenchPatina(renderer) {
    const claims = renderer._benchClaimsByIdentity ||= new Map();
    const bySeat = renderer._benchPatinaBySeat ||= new Map();
    const bestBySeat = new Map();
    for (const [identityKey, bench] of claims) {
        const seatId = bench?.seatId;
        if (!seatId) continue;
        const tier = bench.rune ? 2 : bench.hollow ? 1 : 0;
        const sits = Number(bench.sits) || 0;
        const prev = bestBySeat.get(seatId);
        if (
            !prev
            || tier > prev.tier
            || (tier === prev.tier && sits > prev.sits)
            || (tier === prev.tier && sits === prev.sits && identityKey < prev.identityKey)
        ) {
            bestBySeat.set(seatId, { identityKey, bench, tier, sits });
        }
    }
    const seats = new Set([
        ...bySeat.keys(),
        ...bestBySeat.keys(),
    ]);
    let anyChanged = false;
    for (const seatId of seats) {
        const prev = bySeat.get(seatId) || null;
        const next = bestBySeat.get(seatId)?.bench || null;
        if (next) bySeat.set(seatId, next);
        else bySeat.delete(seatId);
        const changed = Boolean(prev?.hollow) !== Boolean(next?.hollow)
            || Boolean(prev?.rune) !== Boolean(next?.rune)
            || ((Boolean(prev?.rune) || Boolean(next?.rune))
                && (prev?.repoColorIndex ?? 0) !== (next?.repoColorIndex ?? 0));
        if (changed) {
            anyChanged = true;
            renderer._restSeatBackProps?.get(seatId)?.invalidateCache?.();
        }
    }
    if (anyChanged) renderer._invalidateIdleFrame?.();
}


// Stage B (webgpu contract §8.1) — the default WebGPU world (module, hardware
// adapter, device, every pipeline) resolves from the moment App has loaded
// this module (`IsometricRenderer.prewarmBackend`, beside the asset fetch),
// so on a warm shader cache it is ready by the mount. One still compiling at
// the mount (a cold cache: the first boot after a WGSL, browser or driver
// change) never delays the first frame: the World mounts WebGL2 and switches
// to WebGPU once it is ready and the reveal is done (`_queueWebGpuSwitch`).
// `?renderer=webgpu` waits for it instead.
let earlyWebGpu = null;

// FP-9 — the last WebGPU resolution's outcome on this browser build
// (`webGpuOutcomeSkipsProbe`): a found adapter clears it.
const WEBGPU_OUTCOME_KEY = 'cv-webgpu-outcome';
function knownNoWebGpuAdapter() {
    try {
        const record = JSON.parse(globalThis.localStorage?.getItem(WEBGPU_OUTCOME_KEY) || 'null');
        return webGpuOutcomeSkipsProbe(record, { userAgent: globalThis.navigator?.userAgent });
    } catch (_) {
        return false;
    }
}
function storeWebGpuOutcome(value) {
    try {
        if (value?.available) globalThis.localStorage?.removeItem(WEBGPU_OUTCOME_KEY);
        else if (value?.reason === 'no-adapter') {
            globalThis.localStorage?.setItem(WEBGPU_OUTCOME_KEY, JSON.stringify({ webgpu: 'no-adapter', ua: String(globalThis.navigator?.userAgent || ''), at: Date.now() }));
        }
    } catch (_) { /* storage unavailable */ }
}

function wantsWebGpu(params) {
    const softwareRaster = !forcedGpuWorldRendererMode(params) && probeWebgl2Raster().softwareRaster;
    return shouldProbeWebGpu(params, {
        chromium: isChromiumBrowser(globalThis.navigator),
        gpu: Boolean(globalThis.navigator?.gpu),
        softwareRaster,
        knownNoAdapter: knownNoWebGpuAdapter(),
    });
}

function resolveWebGpuWorld() {
    const entry = { settled: false, value: null, promise: null };
    entry.promise = import('./gpu/GpuWorldRendererWebGPU.js')
        .then(async module => ({ ...(await module.prepareGpuWorldWebGPU()), create: module.createGpuWorldRendererWebGPU }))
        .catch(error => ({ available: false, reason: String(error?.message || error) }))
        .then((value) => {
            entry.settled = true;
            entry.value = value;
            storeWebGpuOutcome(value);
            return value;
        });
    return entry;
}

function releaseWebGpuWorld(entry) {
    entry?.promise.then(value => value?.device?.destroy?.());
}

function createPreparedWebGpuWorld(prepared, canvas) {
    let world;
    try {
        world = prepared.create({ canvas, enabled: true, device: prepared.device, adapter: prepared.adapter, pipelines: prepared.pipelines });
        return world;
    } finally {
        if (!world) prepared.device?.destroy?.();
    }
}




// Staged WebGPU fallback recovery runs outside the hot rAF frame so the last
// good frame stays visible on screen, while using a next-task timer instead of
// low-priority `requestIdleCallback` (which can defer up to its 100 ms timeout
// per stage under host or GPU-process contention).
function scheduleFallbackStep(callback) {
    return setTimeout(callback, 0);
}

// Viewport-size gates for the cheap sky/atmosphere/prop paths. CSS pixels, not
// backing pixels: a sharper display is not a bigger scene.
const FAST_ATMOSPHERE_CSS_PIXELS = 800_000;
// Covers the tallest selected bubble stack plus the sprite body. Agents beyond
// this screen-space apron cannot contribute pixels to the viewport.
const AGENT_SCREEN_CULL_MARGIN = 420;
// C2 — the Canvas fallback grades with the same evaluated grade as the
// resident and hybrid paths. A multiply overlay carries the ambient (exposure
// x gain, with the split tone folded to its mid-weight), the stepped edge and
// the vignette; `_drawAtmosphere` adds the desaturation and lift fills.
function canvasGradeFor(atmosphere = null) {
    const grade = atmosphere?.lightGrade || NEUTRAL_GRADE;
    const base = canvasGradeMultiply(grade);
    return { grade, base, edge: grade.vignetteEdge, edgeAlpha: grade.vignetteAlpha };
}

// The overlay is rebuilt only when its visible colours move a 1/64 step.
function canvasGradeOverlayKey(atmosphere = null) {
    const { base, edge, edgeAlpha } = canvasGradeFor(atmosphere);
    return [...base, ...edge, edgeAlpha].map(value => Math.round(value * 64)).join(',');
}

// The resident vignette's two hard courses (t >= 0.62 at 40 %, t >= 0.84 at
// 100 %), as duplicate gradient stops: stepped, never a smooth ramp.
function addSteppedVignetteStops(gradient, colorAt, edgeAlpha) {
    gradient.addColorStop(0, colorAt(0));
    gradient.addColorStop(0.619, colorAt(0));
    gradient.addColorStop(0.62, colorAt(edgeAlpha * 0.4));
    gradient.addColorStop(0.839, colorAt(edgeAlpha * 0.4));
    gradient.addColorStop(0.84, colorAt(edgeAlpha));
    gradient.addColorStop(1, colorAt(edgeAlpha));
}

function gradeColorForCanvas(channels = []) {
    return `rgb(${channels.map(channel => Math.round(channel * 255)).join(', ')})`;
}
// Archive fade: keep the sprite in the draw loop for this many ms after
// `agent:removed` so the sibling AgentSprite fade/sparkle animation can play.
const ARCHIVE_FADE_DURATION_MS = 800;
// VB-4 — a loop gap past this settles the world at once (_settleAfterFrameGap),
// and a departure or a gate arrival older than this is over: no walk, no fade.
const LONG_FRAME_GAP_MS = 10_000;
const STALE_TRANSIT_MS = 30_000;
// 2.4 — affinity proximity: how often ally pairs are re-evaluated, and how
// many warm pairs get a shared plaza preference per pass (keeps idle
// drift bounded in dense worlds).
const AFFINITY_PROXIMITY_INTERVAL_MS = 5000;
const MAX_AFFINITY_PROXIMITY_PAIRS = 6;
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
            return { ...pool, receivingTile: spill.lower[0] };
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
        // #8 — the harbor's semantics (reconcile + `harbor:updated`) stay
        // live while the World loop is stopped (Dashboard mode), so the
        // sidebar ledger and the Dashboard lane chips never freeze. While the
        // loop runs, `_update` reconciles and this timer does nothing.
        this._harborSemanticsTimer = typeof setInterval === 'function'
            ? setInterval(() => this._reconcileHarborWhileWorldStopped(), HARBOR_SEMANTICS_IDLE_MS)
            : null;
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
        this._nicknames = new Map(); // identityKey -> earned nickname
        this._biographyReadGeneration = 0;
        this._affinityProximityAccumulator = 0;
        this._allyTetherPairs = []; // warmest idle ally pairs, drawn as tethers

        this._chronicleChannelListener = null;
        this.agentEventStream = null;
        this.relationshipState = null;
        this.ritualConductor = null;
        this.arrivalDeparture = null;
        this.chronicleMonuments = null;
        this.trailRenderer = null;
        this.chronicler = null;
        this.villageDirector = new VillageDirector(this.world);
        this.pulsePriority = getPulsePriority();
        // #2 — value-hierarchy mark governor. Published as the active singleton
        // so the decorative draw paths (AgentSprite/CouncilRing/director overlay)
        // can consult it without the frame orchestrator threading it through.
        this.markGovernor = new MarkGovernor();
        setActiveMarkGovernor(this.markGovernor);
        this.agentSprites = new Map();
        this.gateTransits = new Map();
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
        this._cutawayContext = { harborPendingRepos: [], compactionEvents: [] };
        this._laneTiles = new Map();
        this._staticPropDrawables = [];
        this._drawables = [];
        this._familiarMoteDrawables = [];
        this._harborPendingSignature = '';
        this._contextLost = false;
        this._disposed = false;
        this.running = false;
        this.frameId = null;
        this._framePacing = createFramePacing();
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
        this._patinaByIdentity = new Map();
        this._benchClaimsByIdentity = new Map();
        this._benchPatinaBySeat = new Map();
        this._restSeatBackProps = new Map();
        this._seatedSeatByAgent = new Map();
        this._allyNodCooldowns = new Map();
        this._childTrimById = new Map();
        this._workflowRibbons = { byAgentId: new Map(), byParentId: new Map() };
        this._compactionsPrimedOnce = false;
        this.chronicler = new Chronicler({ motionScale: this.motionScale });
        this.particleSystem.setMotionEnabled(this.motionScale > 0);
        this._onMotionPreferenceChange = (event) => this._setMotionScale(event.matches ? 0 : 1);
        this._motionPreferenceBound = false;
        this._bindMotionPreference();
        this.atmosphereVignetteCache = null;
        this.atmosphereVignetteCacheKey = '';
        this._fastVignetteStamp = null;
        this._fastVignetteStampKey = '';
        this._poolLayer = null;
        this._poolShadeLayer = null;
        this._poolLayerRect = null;
        this.lightGradientCache = new Map();
        this.lightFadeColorCache = new Map();
        this.lightColorRgbCache = new Map();
        this._atmosphereEffectSpriteCache = new Map();
        this._lightFadeColorCacheEvictions = 0;
        this._lightColorRgbCacheEvictions = 0;
        this._frameLightSources = null;
        this.selectedAgent = null;
        this.onAgentSelect = null;
        this._chatMatchAccumulator = 250;
        this._activeAgentsSnapshot = [];
        this._stationaryOverlapAccumulator = 0;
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
        this._crowdStatsAccumulator = 0;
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
        this._worldModeActive = true;
        this._worldResourcesSuspended = false;
        this._worldResourceGeneration = 0;
        this._worldResumePromise = null;
        this._worldResumeGeneration = null;
        this._worldResumeFailures = 0;
        // 0.3 — the boot reveal waits for the opening pose (App._openWorld).
        this._firstFrameReason = 'boot-pending';
        this.presentGeneration = 0;
        this._worldSpritesDirty = false;
        // VB-4 — between pauseForVisibility and resumeFromVisibility the agent
        // handlers take the inactive branch: no frame would advance a walk.
        this._visibilityPaused = false;
        this._idleFrameDirty = true;
        this._idleLastRenderCamera = { x: NaN, y: NaN, zoom: NaN };
        this._idleResourceWorkObserved = false;
        this._harborFailedPushState = null;
        this._activeWorkingCount = 0;
        this._onModeChanged = null;
        this._debugGlobals = new Map();
        this._frameFailureStats = {
            total: 0,
            consecutive: 0,
            lastStage: null,
            lastMessage: null,
            lastAt: 0,
            lastReportedAt: -Infinity,
            byStage: {},
            paused: false,
        };
        this._frameFailureRecoveryTimer = null;
        this._frameFailureRetryMs = WORLD_FRAME_RETRY_INITIAL_MS;
        this._frameFailureEpisode = false;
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

    _generatePaths() {
        return terrainSceneBuild._generatePaths.call(this);
    }

    _buildingFrontageKeys(building) {
        return terrainSceneBuild._buildingFrontageKeys.call(this, building);
    }

    _generateFrontageSpurs() {
        return terrainSceneBuild._generateFrontageSpurs.call(this);
    }

    _buildingApproachTiles(building) {
        return terrainSceneBuild._buildingApproachTiles.call(this, building);
    }

    _buildHarborWaterApronTiles() {
        return terrainSceneBuild._buildHarborWaterApronTiles.call(this);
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

    _generatePlannedRoads() {
        return terrainSceneBuild._generatePlannedRoads.call(this);
    }

    _addRoadPolyline(...args) {
        return terrainSceneBuild._addRoadPolyline.call(this, ...args);
    }

    _addRoadSegment(from, to, ...args) {
        return terrainSceneBuild._addRoadSegment.call(this, from, to, ...args);
    }

    _generateGateApproach() {
        return terrainSceneBuild._generateGateApproach.call(this);
    }

    _markRoadMaterial(key, material) {
        return terrainSceneBuild._markRoadMaterial.call(this, key, material);
    }

    _buildingRoadDestination(building) {
        return terrainSceneBuild._buildingRoadDestination.call(this, building);
    }

    _commandPlazaHub(command) {
        return terrainSceneBuild._commandPlazaHub.call(this, command);
    }

    _generateTownSquare(centerX, centerY) {
        return terrainSceneBuild._generateTownSquare.call(this, centerX, centerY);
    }

    _addTownRoad(fromX, fromY, toX, toY) {
        return terrainSceneBuild._addTownRoad.call(this, fromX, fromY, toX, toY);
    }

    _classifyRoadMaterials(plazaHubX, plazaHubY) {
        return terrainSceneBuild._classifyRoadMaterials.call(this, plazaHubX, plazaHubY);
    }

    _generateTerrainFeatures() {
        return terrainSceneBuild._generateTerrainFeatures.call(this);
    }

    _generateCommandCenterAmbience() {
        return terrainSceneBuild._generateCommandCenterAmbience.call(this);
    }

    _inMapBounds(tileX, tileY) {
        return tileX >= 0 && tileX <= MAP_SIZE - 1 && tileY >= 0 && tileY <= MAP_SIZE - 1;
    }

    _getCommandBuilding() {
        return this.world.buildings.get('command');
    }

    _addCommandRoadLine(startX, startY, endX, endY) {
        return terrainSceneBuild._addCommandRoadLine.call(this, startX, startY, endX, endY);
    }

    _markCommandRoadTile(tileX, tileY) {
        return terrainSceneBuild._markCommandRoadTile.call(this, tileX, tileY);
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

    _tileNoise(tileX, tileY) {
        return terrainSceneBuild._tileNoise.call(this, tileX, tileY);
    }

    _smoothNoise(x, y, ...args) {
        return terrainSceneBuild._smoothNoise.call(this, x, y, ...args);
    }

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
    }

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
    }

    _releaseFrameHealthHelper() {
        if (typeof window === 'undefined') return;
        const perf = window.__claudeVillePerf;
        if (!perf || perf.frameHealth !== this._frameHealthHelper) return;
        delete perf.frameHealth;
    }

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
    }

    /**
     * Stage B — start resolving the WebGPU world for `search` now (App calls
     * this as soon as the module loads, beside the asset fetch). A no-op when
     * the search does not want WebGPU (`shouldProbeWebGpu`: `?renderer=webgpu`,
     * or no forced mode in a Chromium browser with `navigator.gpu` and a
     * hardware WebGL2 rasterizer). Returns whether a resolution is running.
     */
    static prewarmBackend(search = globalThis.location?.search || '') {
        const key = String(search || '');
        if (earlyWebGpu?.search === key) return true;
        releaseWebGpuWorld(earlyWebGpu?.entry);
        earlyWebGpu = null;
        if (!wantsWebGpu(new URLSearchParams(key))) return false;
        earlyWebGpu = { search: key, entry: resolveWebGpuWorld() };
        return true;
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
    async resolveBackend(search = window.location.search) {
        this.releaseResolvedBackend();
        if (this._disposed) return null;
        const key = String(search || '');
        IsometricRenderer.prewarmBackend(key);
        const entry = earlyWebGpu?.search === key ? earlyWebGpu.entry : null;
        earlyWebGpu = null;
        if (!entry) return null;
        this._pendingWebGpu = entry;
        if (forcedGpuWorldRendererMode(new URLSearchParams(key)) === 'webgpu') await entry.promise;
        if (this._pendingWebGpu !== entry) return null;
        if (entry.settled) {
            this._pendingWebGpu = null;
            this._resolvedBackend = entry.value;
            return entry.value;
        }
        return { available: false, pending: true, reason: 'compiling' };
    }

    releaseResolvedBackend() {
        this._resolvedBackend?.device?.destroy?.();
        this._resolvedBackend = null;
        releaseWebGpuWorld(this._pendingWebGpu);
        this._pendingWebGpu = null;
    }

    // §8.1 — `worldBackendReason` (Shift-D, diagnostics) and one console line
    // naming the World backend and why, so a field report is diagnosable;
    // `worldBackendNotes` holds the same parts for Shift-D's rows. A session
    // note (`_backendSessionNote`: the GPU-crash Canvas policy) belongs to the
    // selection, not to either backend's outcome.
    _noteWorldBackend(webgpuNote) {
        const { forced = null, postFxEnabled = true, webglNote = 'not probed' } = this._backendSelection || {};
        const selection = `${forced ? `?renderer=${forced}` : 'default'}${postFxEnabled ? '' : ' ?postfx=0'}`;
        const session = this._backendSessionNote || null;
        this.worldBackendNotes = { selection, session, webgpu: String(webgpuNote), webgl2: webglNote };
        this.worldBackendReason = `${selection}${session ? ` (${session})` : ''} · webgpu ${webgpuNote} · webgl2 ${webglNote}`;
        console.info(`[IsometricRenderer] world backend: ${this.worldRendererMode} (${this.worldBackendReason})`);
    }

    // Stage B — the WebGPU world finished compiling after a WebGL2 mount:
    // build it on a fresh fx canvas (off the document) and hand it to the
    // loop, which swaps it in at a frame boundary (`_beginWorldSwap`).
    _queueWebGpuSwitch(entry) {
        this._pendingWebGpu = entry;
        return entry.promise.then((prepared) => {
            if (this._pendingWebGpu !== entry) return;
            this._pendingWebGpu = null;
            if (!prepared?.available || !this.running || this._disposed || this.worldRendererMode !== 'webgl' || !this.fxCanvas) {
                prepared?.device?.destroy?.();
                if (this.running && this.worldRendererMode === 'webgl') this._noteWorldBackend(`unavailable: ${prepared?.reason || 'renderer changed'}`);
                return;
            }
            const canvas = this.fxCanvas.cloneNode(false);
            const next = createPreparedWebGpuWorld(prepared, canvas);
            if (this._disposed || !next?.isActive?.()) {
                next?.dispose?.();
                if (!this._disposed) this._noteWorldBackend('failed to start');
                return;
            }
            this._worldSwap = { gpuWorld: next, canvas, previous: null };
            this._invalidateIdleFrame();
        });
    }

    // The swap waits for a healthy WebGL2 world and no armed first-frame
    // signal (the reveal samples the fx canvas it presented). The frame then
    // renders on the WebGPU world; `_endWorldSwap` keeps it only if it drew.
    // The WebGPU ladder starts at the level WebGL2 shows (and any override):
    // a fresh ladder would open at MINIMAL while it latches, a visible drop.
    // A fallback swap (`_fallBackFromWebGpu`) runs the other way, from a
    // failed (inactive) WebGPU world to a fresh WebGL2 one, and runs on an
    // armed first frame too: that frame's reveal then samples the WebGL2
    // canvas it drew, never a Canvas-world frame of the failed one.
    _beginWorldSwap() {
        const swap = this._worldSwap;
        if (!swap || (this._firstFrameReason && !swap.fallback) || !this.gpuWorld) return null;
        if (!swap.fallback && !this.gpuWorld.isActive?.()) return null;
        this._worldSwap = null;
        swap.previous = this.gpuWorld;
        swap.gpuWorld.resize?.(swap.previous.width, swap.previous.height);
        // Both backends keep the same fall history even if the swap frame is retried.
        if (swap.previous._rain && swap.gpuWorld._rain) swap.gpuWorld._rain.motion = swap.previous._rain.motion;
        const ladder = swap.previous.qualityLadder?.getState?.();
        if (ladder && swap.gpuWorld.qualityLadder) {
            swap.gpuWorld.qualityLadder.reset(ladder.level);
            if (ladder.override != null) swap.gpuWorld.qualityLadder.setOverride(ladder.override);
        }
        this.gpuWorld = swap.gpuWorld;
        this.worldRendererMode = swap.gpuWorld.backend || 'webgl';
        this._applyDisplayColor();
        return swap;
    }

    _endWorldSwap(swap) {
        const next = swap.gpuWorld;
        if (this.gpuWorld === next && next.isActive?.() && next.frames > 0) {
            // The frame drew on the new canvas in this task: it replaces the
            // old canvas before the page presents, so no frame is skipped.
            this._replaceFxCanvas(swap.canvas);
            this._postFxCanvasVisible = null;
            this._setPostFxCanvasVisible(true);
            swap.previous.dispose?.();
            this._noteWorldBackend(swap.fallback || 'ready (switched from WebGL2 after compiling)');
            return;
        }
        // Not drawn (a Canvas-required frame, or a failure): this frame's
        // Canvas fallback stands and the previous world resumes (a failed
        // WebGPU one stays inactive, so Canvas draws); a healthy next world
        // retries on the next frame.
        if (this.gpuWorld === next) {
            this.gpuWorld = swap.previous;
            this.worldRendererMode = swap.previous.backend || 'webgl';
            this._applyDisplayColor();
        }
        if (next.isActive?.() && this.running && this.gpuWorld === swap.previous) {
            this._worldSwap = { gpuWorld: next, canvas: swap.canvas, previous: null, fallback: swap.fallback };
            return;
        }
        next.dispose?.();
        if (!this.running) return;
        if (swap.fallback && this.gpuWorld === swap.previous) this._dropToCanvasWorld(`${swap.fallback} · WebGL2 fallback failed`);
        else if (!swap.fallback) this._noteWorldBackend('failed to start');
    }

    // An unrecoverable WebGPU world (its `failure`: a frame exception, a
    // validation or out-of-memory error in its frame scope, a destroyed
    // device, a failed rebuild) swaps in reverse to a fresh WebGL2 world on
    // a cloned fx canvas (without WebGL2, the Canvas world for the session).
    // An asynchronous failure, found at a frame's start, left the last good
    // frame presented: the loop holds it (draws nothing) while idle tasks
    // build the WebGL2 world, re-bake the terrain canvas and draw the swap
    // frame (`_stepFallbackPrep`, through `renderNow`), so no loop frame
    // carries that work and the camera resumes with an ordinary step. A frame
    // exception (`inFrame`) left a broken frame in this task: the fallback
    // resolves now and `_loop` renders that frame again in the same task.
    _fallBackFromWebGpu({ inFrame = false } = {}) {
        const failure = this.gpuWorld?.failure;
        if (!failure || this.worldRendererMode !== 'webgpu' || this._worldSwap || this._fallbackPrep || !this.fxCanvas) return;
        const prep = {
            note: `failed in frame: ${failure.summary}`,
            failed: this.gpuWorld,
            stage: 'build',
            startedAt: performance.now(),
            canvas: null,
            next: null,
            timerId: null,
        };
        this._fallbackPrep = prep;
        try {
            if (inFrame) this._stepFallbackPrep({ now: true });
            else prep.timerId = scheduleFallbackStep(() => {
                prep.timerId = null;
                this._stepFallbackPrep({ prep });
            });
        } catch (error) {
            this._failFallbackPrep(prep, error);
        }
    }

    // One staged task of the pending fallback: build the WebGL2 world; re-bake
    // the terrain canvas it uploads; arm the swap and draw it (`renderNow`).
    // `now` (a frame exception, or `renderNow` drawing during the hold) builds
    // and arms in this task and leaves the bake to the frame about to draw.
    // A World that stopped, left for Dashboard or changed world meanwhile
    // drops the pending fallback; the next frame starts it again.
    _stepFallbackPrep({ now = false, prep = this._fallbackPrep } = {}) {
        if (!prep || prep !== this._fallbackPrep) return;
        if (prep.timerId != null) {
            clearTimeout(prep.timerId);
            prep.timerId = null;
        }
        try {
            if (
                !this.running
                || this._disposed
                || !this._worldModeActive
                || this._worldResourcesSuspended
                || this._contextLost
                || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
                || this.gpuWorld !== prep.failed
            ) {
                this._cancelFallbackPrep();
                return;
            }
            if (performance.now() - prep.startedAt >= WORLD_FALLBACK_PREP_TIMEOUT_MS) {
                throw new Error('World fallback preparation exceeded its 5 s frame hold');
            }
            if (prep.stage === 'build') {
                prep.canvas = this.fxCanvas.cloneNode(false);
                prep.next = createGpuWorldRenderer({ canvas: prep.canvas, enabled: true });
                prep.stage = 'bake';
                if (!now) {
                    prep.timerId = scheduleFallbackStep(() => {
                        prep.timerId = null;
                        this._stepFallbackPrep({ prep });
                    });
                    return;
                }
            } else if (prep.stage === 'bake' && !now) {
                this._getTerrainCache();
                prep.stage = 'swap';
                prep.timerId = scheduleFallbackStep(() => {
                    prep.timerId = null;
                    this._stepFallbackPrep({ prep });
                });
                return;
            }
            if (prep.next?.isActive?.()) {
                this._worldSwap = { gpuWorld: prep.next, canvas: prep.canvas, previous: null, fallback: prep.note };
                this._fallbackPrep = null;
            } else {
                this._cancelFallbackPrep();
                this._dropToCanvasWorld(`${prep.note} · WebGL2 unavailable`);
            }
            this._invalidateIdleFrame();
            if (now) return;
            // A hold is not a motion interval; resume with an ordinary step.
            this._lastFrameTime = null;
            this.renderNow();
        } catch (error) {
            this._failFallbackPrep(prep, error);
        }
    }

    _failFallbackPrep(prep, error) {
        if (prep?.timerId != null) {
            clearTimeout(prep.timerId);
            prep.timerId = null;
        }
        if (this._fallbackPrep === prep) this._fallbackPrep = null;
        if (this._worldSwap?.gpuWorld === prep.next) this._worldSwap = null;
        try {
            prep.next?.dispose?.();
        } catch (disposeError) {
            this._reportFrameFailure(disposeError, 'fallback-dispose');
        }
        prep.next = null;
        this._reportFrameFailure(error, `fallback-${prep.stage}`);
        try {
            this._dropToCanvasWorld(`${prep.note} · ${error?.message || error} · Canvas recovery`);
        } catch (recoveryError) {
            this._reportFrameFailure(recoveryError, 'fallback-canvas');
        } finally {
            this._lastFrameTime = null;
            this._invalidateIdleFrame();
            this._startLoop();
        }
    }

    _cancelFallbackPrep() {
        const prep = this._fallbackPrep;
        this._fallbackPrep = null;
        if (prep?.timerId != null) {
            clearTimeout(prep.timerId);
            prep.timerId = null;
        }
        const next = prep?.next;
        if (prep) prep.next = null;
        next?.dispose?.();
    }

    // The Canvas world for the rest of the session (no GPU world at all).
    _dropToCanvasWorld(note) {
        const prep = this._fallbackPrep;
        const swap = this._worldSwap;
        const previous = this.gpuWorld;
        this._fallbackPrep = null;
        if (prep?.timerId != null) {
            clearTimeout(prep.timerId);
            prep.timerId = null;
        }
        this._worldSwap = null;
        this.gpuWorld = null;
        this.worldRendererMode = 'canvas';
        this._postFxCanvasVisible = null;
        try {
            this._setPostFxCanvasVisible(false);
            this._applyDisplayColor();
            this._noteWorldBackend(note);
        } finally {
            try {
                prep?.next?.dispose?.();
            } finally {
                try {
                    swap?.gpuWorld?.dispose?.();
                } finally {
                    previous?.dispose?.();
                }
            }
        }
    }

    // Every #worldFxCanvas replacement goes through here: the new element
    // takes the live one's CSS box and App's resize bookkeeping (a resize
    // since the clone would otherwise leave it at a stale box), and App's
    // resize resolves the surfaces from the DOM, so later resizes reach it.
    _replaceFxCanvas(next) {
        const current = this.fxCanvas;
        if (!current || !next || current === next) return;
        next.style.width = current.style.width;
        next.style.height = current.style.height;
        next._claudeVilleDpr = current._claudeVilleDpr;
        next._claudeVilleCssWidth = current._claudeVilleCssWidth;
        next._claudeVilleCssHeight = current._claudeVilleCssHeight;
        current.replaceWith(next);
        this.fxCanvas = next;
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

        this.canvas = canvas;
        this.fxCanvas = canvas.parentElement?.querySelector?.('#worldFxCanvas') || null;
        this.overlayCanvas = canvas.parentElement?.querySelector?.('#worldOverlayCanvas') || null;
        // alpha:false matches App.js resize; the sky pass repaints the full
        // viewport opaquely every frame (context attributes are fixed by the
        // first getContext call, so every main-canvas site must agree).
        this.ctx = canvas.getContext('2d', { alpha: false });
        if (!this.ctx) {
            console.warn('[IsometricRenderer] show skipped: failed to get 2d context');
            return false;
        }
        this._resizeAuxiliaryBackingStores(canvas.width, canvas.height);
        if (!this.overlayCtx) {
            console.warn('[IsometricRenderer] show skipped: failed to get overlay 2d context');
            return false;
        }
        // The parity, lifecycle, memory, and reference-hardware gates promote
        // the GPU-resident diorama to the default on a hardware rasterizer; a
        // software one (SwiftShader, llvmpipe) takes the Canvas world.
        // Stage B: a Chromium browser takes WebGPU when `resolveBackend` had
        // its adapter, device and pipelines (still compiling: WebGL2 now, and
        // the switch once ready); Safari and Firefox take WebGL2.
        // `?renderer=canvas` keeps the production fallback, `?renderer=webgl`
        // forces WebGL2 and `?renderer=webgpu` WebGPU (only these skip the
        // probe; an empty or unknown value probes like no parameter), and
        // `?postfx=0` is the allocation-free escape. Any WebGPU failure
        // before or at this synchronous mount lands on WebGL2 first.
        const params = new URLSearchParams(window.location.search);
        const postFxEnabled = params.get('postfx') !== '0';
        const forced = forcedGpuWorldRendererMode(params);
        const chromium = isChromiumBrowser(globalThis.navigator);
        const webgpu = this._resolvedBackend;
        const pendingWebGpu = this._pendingWebGpu;
        this._resolvedBackend = null;
        this._pendingWebGpu = null;
        const raster = forced ? { webgl2: true, softwareRaster: false } : probeWebgl2Raster();
        const requestedMode = resolveGpuWorldRendererMode(params, {
            ...raster,
            webgpu: webgpu?.available === true,
            webgpuSoftware: webgpu?.isFallbackAdapter === true,
            chromium,
        });
        this.gpuWorld = null;
        let webgpuStartFailed = false;
        if (postFxEnabled && requestedMode === 'webgpu' && this.fxCanvas) {
            const world = createPreparedWebGpuWorld(webgpu, this.fxCanvas);
            if (this._disposed) {
                world?.dispose?.();
                releaseWebGpuWorld(pendingWebGpu);
                return false;
            }
            this.gpuWorld = world;
            if (!this.gpuWorld?.isActive?.()) {
                // The canvas already holds a WebGPU context: WebGL2 needs a
                // fresh element in its place.
                console.warn('[IsometricRenderer] WebGPU world failed to start; falling back to WebGL2');
                webgpuStartFailed = true;
                this.gpuWorld?.dispose?.();
                this.gpuWorld = null;
                this._replaceFxCanvas(this.fxCanvas.cloneNode(false));
            }
        } else {
            webgpu?.device?.destroy?.();
        }
        if (!this.gpuWorld && postFxEnabled && (requestedMode === 'webgl' || requestedMode === 'webgpu') && this.fxCanvas) {
            this.gpuWorld = createGpuWorldRenderer({ canvas: this.fxCanvas, enabled: true });
        }
        this.worldRendererMode = this.gpuWorld?.isActive?.() ? (this.gpuWorld.backend || 'webgl') : 'canvas';
        const switchLater = Boolean(pendingWebGpu) && this.worldRendererMode === 'webgl';
        if (pendingWebGpu && !switchLater) releaseWebGpuWorld(pendingWebGpu);
        // §8.1 — one console line naming the backend and why (field reports).
        let webgpuNote = chromium ? 'not requested' : 'not requested (not Chromium)';
        if (chromium && !forced && !raster.softwareRaster && knownNoWebGpuAdapter()) webgpuNote = 'not requested (no adapter on a recent boot)';
        if (webgpuStartFailed) webgpuNote = 'failed to start';
        else if (switchLater) webgpuNote = 'compiling (switches when ready)';
        else if (webgpu) webgpuNote = webgpu.available ? 'ready' : `unavailable: ${webgpu.reason}`;
        this._backendSelection = {
            forced,
            postFxEnabled,
            webglNote: forced ? 'not probed' : (raster.webgl2 ? (raster.softwareRaster ? 'software' : 'hardware') : 'none'),
        };
        this._noteWorldBackend(webgpuNote);
        if (switchLater) this._queueWebGpuSwitch(pendingWebGpu);
        this._applyDisplayColor();
        this.postFx = (!this.gpuWorld && postFxEnabled && this.fxCanvas)
            ? createPostFx({ canvas: this.fxCanvas, enabled: true })
            : null;
        this.postFxFeed = createPostFxFeed();
        this.postFx?.resize?.(canvas.width, canvas.height);
        this.gpuWorld?.resize?.(canvas.width, canvas.height);
        for (const sprite of this.agentSprites.values()) {
            sprite.setGpuWorldEnabled?.(this.gpuWorld?.isActive?.() === true);
        }
        this._postFxCanvasVisible = null;
        this._setPostFxCanvasVisible(
            this.gpuWorld?.isActive?.() === true || this.postFx?.isActive?.() === true,
        );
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
            if (agent?.parentSessionId) {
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

        // Subscribe to domain events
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
                if (sprite.applyAgentUpdate) sprite.applyAgentUpdate(agent);
                else sprite.agent = agent;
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

        worldInput._bindWorldInput.call(this, canvas);
        this._onModeChanged = (mode) => this.setWorldModeActive(mode !== 'dashboard');
        this._unsubscribers.push(eventBus.on('mode:changed', this._onModeChanged));

        worldInput._bindTheatreWhisper.call(this);
        this.running = true;
        this._startLoop();
        return true;
    }

    _handleDebugShortcut(event, ...args) {
        return worldInput._handleDebugShortcut.call(this, event, ...args);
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

    _releaseWorldKeys(event) {
        return worldInput._releaseWorldKeys.call(this, event);
    }

    setReadLock(locked) {
        this._readLocked = Boolean(locked);
        this.setReadMode(false);
        eventBus.emit('world:read-lock', this._readLocked);
        this._invalidateIdleFrame();
    }

    _scheduleWhisper(visible, delay) {
        return worldInput._scheduleWhisper.call(this, visible, delay);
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

    frameWorldAgent(id) {
        const sprite = this.agentSprites.get(id);
        if (!sprite || sprite.agent?.isDeparted) return false;
        if (isAttentionStatus(sprite.agent?.status) && this.cameraDirector?.frameAttention([sprite])) return true;
        this.camera.noteUserInput?.();
        return this.camera.glideToWorld({ minX: sprite.x, maxX: sprite.x, minY: sprite.y - 60, maxY: sprite.y },
            { owner: 'user', maxZoom: this.camera.shotTier?.('medium') || 2, userAdjustedOnComplete: true });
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

    _updateGlassCutaway(now = Date.now()) {
        const glass = this.inspectionGlass;
        const buildings = this.buildingRenderer;
        if (!buildings) return;
        if (!glass?.enabled || postcardFrame()) {
            buildings.setGlassCutawayTarget?.(null, { resolved: true });
            buildings._updateInspection?.();
            return;
        }
        const zoom = this.restZoom;
        const center = glass.getCenter();
        const point = center && zoom >= 2 && this.camera?.screenToWorld?.(center.x, center.y);
        const type = point && buildings.hitTest?.(point.x, point.y)?.type;
        const cutawayEligible = Boolean(type && (getBuildingApertureProfile(type) || buildings.supportsCutaway?.(type)));
        const model = buildings.getApertureModel?.() || null;
        // Real user selection only — never treat The Glass's own cutaway
        // (`trigger: 'glass'` / `source: 'glass'`) as a selection cutaway.
        const selectionCutawayActive = Boolean(
            buildings._selectedBuildingType
            && model
            && (model.trigger === 'selection' || (model.trigger == null && model.source !== 'glass'))
        );
        const cut = glass.updateCutaway({
            buildingId: cutawayEligible ? type : null,
            zoom,
            selectionCutawayActive,
            nowMs: now,
        });
        // InspectionGlass.updateCutaway is the single owner of the 300ms dwell
        // and 400ms exit state machine; forward the resolved target cleanly.
        if (typeof buildings.setGlassCutawayTarget === 'function') {
            buildings.setGlassCutawayTarget(cut.buildingId || null, { resolved: true });
            buildings._updateInspection?.();
            return;
        }
        // Fallback for pre-W5-B unit-test doubles without `setGlassCutawayTarget`.
        if (!selectionCutawayActive && 'model' in buildings) {
            buildings.model = cut.buildingId ? { buildingType: cut.buildingId, source: cut.source } : null;
        }
    }

    // 10.2 / 10.3 — the world renderer's display path from the stored HDR
    // setting and the media queries (DisplayColor.resolveDisplayColor picks
    // the path; WebGL and Canvas never present HDR). SET reads the status.
    // The overlay's reserved-hue P3 inks follow the live gamut query.
    _applyDisplayColor() {
        const media = readDisplayMedia();
        const hdrMode = readHdrHighlights();
        setOverlayInksP3(media.colorGamutP3);
        const world = this.gpuWorld;
        // A WebGPU backend learns on its first HDR configure whether the
        // canvas tone-maps (Safari's opt-in does not) and reports it here.
        if (world) world.onDisplayChange = () => this._publishDisplayStatus(hdrMode, media);
        world?.setDisplayColor?.({ hdrMode, ...media });
        this._publishDisplayStatus(hdrMode, media);
        this._invalidateIdleFrame();
    }

    _publishDisplayStatus(hdrMode, media) {
        publishDisplayStatus({
            backend: this.worldRendererMode,
            hdrMode,
            ...media,
            toneMappingSupported: this.gpuWorld?.toneMappingSupported !== false,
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
        if (this._disposed) return;
        this._disposed = true;
        this._biographyReadGeneration++;
        this._worldResourceGeneration++;
        this.running = false;
        this._stopLoop();
        this.postFx?.dispose?.();
        this.postFx = null;
        this.gpuWorld?.dispose?.();
        this.gpuWorld = null;
        this.worldRendererMode = 'canvas';
        this.worldBackendReason = null;
        this.worldBackendNotes = null;
        this.releaseResolvedBackend();
        this._cancelFallbackPrep();
        this._worldSwap?.gpuWorld?.dispose?.();
        this._worldSwap = null;
        this.postFxFeed?.dispose?.();
        this.postFxFeed = null;
        this._setPostFxCanvasVisible(false);
        if (this.camera) {
            this.camera.detach();
        }
        this.cameraDirector?.dispose?.();
        this.cameraDirector = null;
        this._offscreenCueState?.dispose?.();
        this._unbindMotionPreference();
        for (const unsub of this._unsubscribers) {
            unsub();
        }
        this._unsubscribers = [];
        worldInput._unbindWorldInput.call(this);
        if (this._chronicleChannelListener && this.chronicleStore?.channel?.removeEventListener) {
            this.chronicleStore.channel.removeEventListener('message', this._chronicleChannelListener);
        }
        this._chronicleChannelListener = null;
        this.setTheatreMode(false, true);
        this._clearCouncilFocus();
        this.setReadLock(false);
        this.postcardStudio?.destroy();
        this.retoldScrubber?.destroy();
        this._onModeChanged = null;
        this.chronicler?.destroy?.();
        this._sortedSprites = [];
        this._allSpritesSnapshot.length = 0;
        this._visibleSortedSprites.length = 0;
        this._visibleSpriteCandidates.clear();
        this._overlayPrioritizedSprites.length = 0;
        this._overlayBubbleSprites.length = 0;
        this._overlayBubbleOrder.length = 0;
        this._overlayBubbleBaseRects.length = 0;
        if (this._thoughtSeated) this._thoughtSeated.length = 0;
        this._agentLabelHitRects.length = 0;
        this._overlayNameRects.length = 0;
        this._overlayNameGrid.buckets.clear();
        this._overlayClusterGrid.buckets.clear();
        this._spritesNeedSort = true;
        this._suspendWorldModeResources();
        this.agentSprites.clear();
        this._nicknames.clear();
        this._patinaByIdentity?.clear?.();
        this._benchClaimsByIdentity?.clear?.();
        this._benchPatinaBySeat?.clear?.();
        this._restSeatBackProps?.clear?.();
        this._seatedSeatByAgent?.clear?.();
        this._allyNodCooldowns?.clear?.();
        this._childTrimById?.clear?.();
        this._workflowRibbons?.byAgentId?.clear?.();
        this._workflowRibbons?.byParentId?.clear?.();
        AgentSprite.releaseSharedCaches?.();
        this.compositor?.dispose?.();
        this.gateTransits.clear();
        this.particleSystem.clear();
        this.buildingRenderer?.dispose?.();
        this.releaseVolatileCaches();
        this.trailRenderer?.dispose?.();
        this.trailRenderer = null;
        this.agentEventStream?.dispose?.();
        this._unbindSquadNotice?.();
        this._unbindSquadNotice = null;
        this._unbindVerifiedOutcomes?.();
        this._unbindVerifiedOutcomes = null;
        releaseCouncilRingState(this.relationshipState);
        this.relationshipState?.dispose?.();
        if (this._harborSemanticsTimer) clearInterval(this._harborSemanticsTimer);
        this._harborSemanticsTimer = null;
        this.harborTraffic?.dispose?.();
        this.landmarkActivity?.dispose?.();
        this.chronicleMonuments?.dispose?.();
        if (this._deferredChronicleBanners) this._deferredChronicleBanners.length = 0;
        this.ritualConductor?.dispose?.();
        this.villageDirector?.dispose?.();
        if (getActiveMarkGovernor() === this.markGovernor) setActiveMarkGovernor(null);
        this._releaseFrameHealthHelper();
        this._releaseDebugGlobals();
        this.agentEventStream = null;
        this.relationshipState = null;
        this.ritualConductor = null;
        this.villageDirector = null;
        this.visitIntentManager?.dispose?.();
        this.visitTileAllocator?.dispose?.();
        this._pairBuckets.clear();
        this._pairIds.clear();
        this._pairIdentityRanks.clear();
        this._pairDuplicatePairs.clear();
        this._pairColumnPool.length = 0;
        this._pairBucketPool.length = 0;
        if (this._orcaPools) {
            this._orcaPools.agents.length = 0;
            this._orcaPools.obstacles.length = 0;
            this._orcaPools.seenSet.clear();
        }
        this.foliageRenderer?.clear?.();
        this._atmosphereEffectSpriteCache.clear();
        this.weatherRenderer?.dispose?.();
        this.skyRenderer?.releaseCache?.();
        this.atmosphereState?.dispose?.();
        // SeasonalAmbience holds no resources today; the optional chain keeps
        // the lifecycle hook in place if a dispose method lands.
        this.seasonalAmbience?.dispose?.();
        this.overlayCtx = null;
        this.overlayCanvas = null;
        this.fxCanvas = null;
    }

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
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        this.frameId = requestAnimationFrame(frameTime => this._loop(frameTime));
    }

    _stopLoop() {
        this._cancelFrameFailureRecovery();
        if (this.frameId !== null) {
            cancelAnimationFrame(this.frameId);
            this.frameId = null;
        }
        resetFramePacing(this._framePacing);
        this._fpsFrames = 0;
        this._fpsWindowStart = null;
        eventBus.emit('fps:updated', null);
    }

    setWorldModeActive(active) {
        const nextActive = Boolean(active);
        if (this._worldModeActive === nextActive) {
            if (!nextActive) this._suspendWorldModeResources({ deferShade: true });
            else void this._beginWorldModeResume();
            return;
        }
        if (!nextActive) {
            this.setTheatreMode(false, true);
            this.setReadLock(false);
            this._clearCouncilFocus();
            this.inspectionGlass?.onBlur();
            this.inspectionGlass?.setArmed(false);
            eventBus.emit('world:glass-armed', false);
            this.postcardStudio?.close();
            this._closeFleetCard();
            this._closeQuotaLedgerCard();
        }
        this._worldModeActive = nextActive;
        this._lastFrameTime = performance.now();
        if (nextActive) {
            void this._beginWorldModeResume();
        } else {
            this._worldResourceGeneration++;
            this._stopLoop();
            this._suspendWorldModeResources({ deferShade: true });
        }
    }

    pauseForVisibility() {
        this._visibilityPaused = true;
        this._worldResourceGeneration++;
        this._stopLoop();
        if (this._worldResourcesSuspended) this.assets?.suspend?.();
        this.releaseVolatileCaches({ deferShade: true });
    }

    resumeFromVisibility({ active = true } = {}) {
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
    }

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
        this._worldResourceGeneration++;
        this._stopLoop();
        this.releaseVolatileCaches();
    }

    handleContextRestored({ canvasFallback = false } = {}) {
        this._contextLost = false;
        this._resumeFrameFailures();
        this._lastFrameTime = performance.now();
        if (canvasFallback && this.worldRendererMode !== 'canvas') {
            // A session policy, not a WebGPU outcome: the note sits in the
            // selection slot (the webgpu/webgl2 slots keep what they said).
            this._backendSessionNote = 'GPU process crashed twice in 2 min: Canvas world, no reload';
            this._dropToCanvasWorld(this.worldBackendNotes?.webgpu ?? 'not probed');
        }
        if (!this._worldModeActive) return Promise.resolve(false);
        this._suspendWorldModeResources({ keepSurfaces: true });
        return this._beginWorldModeResume();
    }

    _releaseWorldShade() {
        clearTimeout(this._shadeReleaseTimer);
        this._shadeReleaseTimer = null;
        releaseFrameShade(this);
        releaseShadeField(this);
    }

    releaseVolatileCaches({ deferShade = false } = {}) {
        if (deferShade && this._shadeFieldState?.ready) {
            this._shadeReleaseTimer ??= setTimeout(() => this._releaseWorldShade(), SHADE_SUSPEND_GRACE_MS);
        } else {
            this._releaseWorldShade();
        }
        this._releaseTerrainArtifactWork();
        releaseCanvasBackingStore(this.terrainCache);
        this.terrainCache = null;
        this._terrainResident = null;
        this.terrainCacheKey = '';
        this._cancelTerrainRestage();
        this.terrainCacheBounds = null;
        this.terrainCacheMeta = null;
        releaseCanvasBackingStore(this.atmosphereVignetteCache);
        this.atmosphereVignetteCache = null;
        this.atmosphereVignetteCacheKey = '';
        releaseCanvasBackingStore(this._fastVignetteStamp);
        this._fastVignetteStamp = null;
        this._fastVignetteStampKey = '';
        releaseCanvasBackingStore(this._poolLayer);
        releaseCanvasBackingStore(this._poolShadeLayer);
        this._poolLayer = null;
        this._poolShadeLayer = null;
        this._poolLayerRect = null;
        releasePoolReceiverMask(this);
        releaseEmitterCutsBacking(this);
        releaseCanvasWaterLayers(this._canvasWater);
        releaseOuterOcean(this);
        releaseCanvasMap(this.lightGradientCache);
        this.lightFadeColorCache?.clear?.();
        this.lightColorRgbCache?.clear?.();
        this.skyRenderer?.releaseCache?.();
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

    // `keepSurfaces` (a context restore): the viewport canvases stay sized, so
    // the page's loading bands show through the cleared surfaces while the
    // resources rebuild, never a black 0x0 opaque canvas.
    _suspendWorldModeResources({ keepSurfaces = false, deferShade = false } = {}) {
        this._cancelFrameFailureRecovery();
        // Always forward suspension so an in-flight decoded-asset reload is
        // aborted even when the renderer already released its own surfaces.
        this.assets?.suspend?.();
        if (this._worldResourcesSuspended) return;
        this.releaseVolatileCaches({ deferShade });
        for (const sprite of this.agentSprites.values()) sprite?.releaseRenderResources?.();
        AgentSprite.releaseSharedCaches?.();
        this.compositor?.releaseCache?.();
        this.foliageRenderer?.releaseCache?.();
        this._atmosphereEffectSpriteCache.clear();
        const staticSprites = new Set(
            this._staticPropDrawables.map(drawable => drawable?.payload?.sprite).filter(Boolean),
        );
        for (const sprite of staticSprites) sprite.releaseCache?.();
        this.postFxFeed?.dispose?.();
        this.postFx?.suspend?.();
        this.gpuWorld?.suspend?.();
        if (!keepSurfaces) {
            releaseCanvasBackingStore(this.fxCanvas);
            releaseCanvasBackingStore(this.canvas);
            // The UI surface is as volatile as the world backing store; keeping it
            // alive in Dashboard mode would retain a full-screen alpha canvas.
            releaseCanvasBackingStore(this.overlayCanvas);
        }
        this._worldResourcesSuspended = true;
    }

    _beginWorldModeResume() {
        if (
            this._disposed
            || !this.running
            || !this._worldModeActive
            || this._contextLost
            || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
        ) return Promise.resolve(false);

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
                if (
                    !ready
                    || this._disposed
                    || !this.running
                    || !this._worldModeActive
                    || generation !== this._worldResourceGeneration
                    || this._contextLost
                    || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
                ) return false;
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
            if (generation === this._worldResourceGeneration && this.frameId === null) {
                this._startLoop();
            }
        });
        this._worldResumePromise = wrapped;
        this._worldResumeGeneration = generation;
        return wrapped;
    }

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
    }

    _reconcileSpritesWithWorld() {
        const liveIds = new Set(this.world?.agents?.keys?.() || []);
        for (const agentId of Array.from(this.agentSprites.keys())) {
            if (!liveIds.has(agentId)) this._removeAgentSprite(agentId);
        }
        const prevDefer = this._deferPortalRelease;
        this._deferPortalRelease = true;
        try {
            for (const agent of this.world?.agents?.values?.() || []) {
                if (agent.isDeparted) {
                    // Departed while world mode was inactive: walk out now, and
                    // never spawn a sprite for one that already left.
                    if (this.agentSprites.has(agent.id)) this._beginAgentDeparture(agent);
                    continue;
                }
                this._addAgentSprite(agent);
            }
        } finally {
            this._deferPortalRelease = prevDefer;
        }
        if (!this._deferPortalRelease) this._releasePortalEntries();
        this._worldSpritesDirty = false;
    }

    // VB-4 — the first frame after a gap of over 10 s (a hidden tab, a sleeping
    // laptop, a long Dashboard visit) settles the world at once instead of
    // replaying it. A body whose session ended over 30 s ago leaves with no
    // walk and no fade; a session that arrived while nothing was drawn, or
    // one still queued at or walking in through the gate (nobody watched that
    // walk either), stands at its destination. Departures in their first
    // 30 s still walk out. `_loop` calls this before it stamps the frame.
    _settleAfterFrameGap(now) {
        const lastFrameAt = this._lastLoopFrameTime;
        if (!Number.isFinite(lastFrameAt) || now - lastFrameAt <= LONG_FRAME_GAP_MS) return;
        if (this._worldSpritesDirty) this._reconcileSpritesWithWorld();
        if (this.replay?.recorded) return;
        this.visitTileAllocator?.updateContext?.({
            buildings: this.world?.buildings,
            agentSprites: this.agentSprites,
            pathfinder: this.pathfinder,
        });
        const wallNow = Date.now();
        for (const [agentId, sprite] of Array.from(this.agentSprites)) {
            const transit = this.gateTransits.get(agentId);
            const agent = this.world?.agents?.get?.(agentId) || null;
            if (!agent || agent.isDeparted || sprite._archiveAnim || sprite.leaving || transit?.type === 'departure') {
                const leftAt = Number(agent?.departedAt ?? sprite.agent?.departedAt) || transit?.since || null;
                if (!leftAt || wallNow - leftAt > STALE_TRANSIT_MS) this._removeAgentSprite(agentId, { fade: false });
                continue;
            }
            if (Number(sprite.addedAt) >= lastFrameAt || sprite.isArrivalPending?.() || transit?.type === 'arrival') {
                this.gateTransits.delete(agentId);
                if (this._gateEntryQueue?.length) this._gateEntryQueue = this._gateEntryQueue.filter(entry => entry.sprite !== sprite);
                if (this._portalEntryQueue?.length) this._portalEntryQueue = this._portalEntryQueue.filter(entry => entry.sprite !== sprite);
                this.arrivalDeparture?.arrivals?.delete(agentId);
                this.arrivalDeparture?.dispatches?.delete(agentId);
                sprite.settleAtDestination?.();
            }
        }
        this._markSpritesDirty();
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

    _enumeratePropDrawables() {
        return terrainSceneBuild._enumeratePropDrawables.call(this);
    }

    _buildStaticPropDrawables() {
        return terrainSceneBuild._buildStaticPropDrawables.call(this);
    }

    _buildStaticPropFastDrawables() {
        return terrainSceneBuild._buildStaticPropFastDrawables.call(this);
    }

    _enumerateVisibleStaticPropDrawables() {
        return terrainSceneBuild._enumerateVisibleStaticPropDrawables.call(this);
    }

    _cachedPropDepthDrawable(sprite, ...args) {
        return terrainSceneBuild._cachedPropDepthDrawable.call(this, sprite, ...args);
    }

    _shouldUseFastStaticProps() {
        return terrainSceneBuild._shouldUseFastStaticProps.call(this);
    }

    _enumerateFastPropDrawables() {
        return terrainSceneBuild._enumerateFastPropDrawables.call(this);
    }

    _propVisibleOnScreen(prop, viewport) {
        return terrainSceneBuild._propVisibleOnScreen.call(this, prop, viewport);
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
        this.chronicler?.setMotionScale(scale);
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

    setCameraPose({ x, y, camX, camY, zoom } = {}) {
        if (!this.camera) return false;
        // An explicit pose (scenario metadata, capture tooling) ends any glide
        // in flight, such as the opening shot, instead of being overwritten.
        this.camera.abortDirectorGlide?.();
        const nextZoom = Number(zoom);
        if (Number.isFinite(nextZoom) && nextZoom > 0) {
            this.camera.zoom = this.camera.resolveRestingZoom?.(nextZoom)
                ?? Math.max(this.camera.minZoom || 1, Math.min(this.camera.maxZoom || 3, nextZoom));
            this.camera._zoomAnimation = null;
        }

        const centerX = Number.isFinite(Number(x)) ? Number(x) : Number(camX);
        const centerY = Number.isFinite(Number(y)) ? Number(y) : Number(camY);
        if (Number.isFinite(centerX) && Number.isFinite(centerY)) {
            const viewportWidth = this.camera.canvas?._claudeVilleCssWidth
                || this.camera.canvas?.clientWidth
                || this.camera.canvas?.width
                || 0;
            const viewportHeight = this.camera.canvas?._claudeVilleCssHeight
                || this.camera.canvas?.clientHeight
                || this.camera.canvas?.height
                || 0;
            this.camera.stopFollow?.();
            this.camera.x = -centerX + viewportWidth / (2 * this.camera.zoom);
            this.camera.y = -centerY + viewportHeight / (2 * this.camera.zoom);
        }

        this.camera._clampToBounds?.();
        if (this._worldModeActive) this._startLoop();
        return {
            x: this.camera.x,
            y: this.camera.y,
            zoom: this.camera.zoom,
        };
    }

    _cameraAgentFrameWeight(sprite) {
        const agent = sprite?.agent;
        if (!agent) return 0;
        let weight = isAttentionStatus(agent.status) ? 4 : 0;
        if (agent.status === AgentStatus.WAITING) weight = 3;
        if (agent.status === AgentStatus.WORKING) weight = 2;
        if (sprite?.moving) weight += 1;
        if (agent.currentTool) weight += 1;
        return weight;
    }

    _agentBuildingFramePoint(agent) {
        const type = normalizeBuildingType(
            agent?.targetBuildingType
            || agent?.lastKnownBuildingType
            || agent?.buildingType
            || agent?.building,
        );
        if (!type) return null;
        const building = this.world?.buildings?.get?.(type);
        const center = building ? buildingCenterToWorld(building) : null;
        return Number.isFinite(center?.x) && Number.isFinite(center?.y) ? center : null;
    }

    _worldBoxForCameraPoints(points) {
        const finite = (points || []).filter(point => Number.isFinite(point?.x) && Number.isFinite(point?.y));
        if (!finite.length) return null;
        const xs = finite.map(p => p.x);
        const ys = finite.map(p => p.y);
        return {
            minX: Math.min(...xs),
            maxX: Math.max(...xs),
            minY: Math.min(...ys),
            maxY: Math.max(...ys),
        };
    }

    _contentFrameBox() {
        const activePoints = [];
        const settledAgentPoints = [];
        const snapshot = this.villageDirector?.getSnapshot?.() || null;
        for (const cohort of snapshot?.workCohorts || []) {
            if (Number.isFinite(cohort?.center?.x) && Number.isFinite(cohort?.center?.y)) {
                activePoints.push({ x: cohort.center.x, y: cohort.center.y });
            }
        }
        for (const sprite of this.agentSprites.values()) {
            if (!sprite || sprite._archiveAnim || sprite.agent?.isDeparted || this._isGateTransit(sprite, 'departure')) {
                continue;
            }
            const enteringAtGate = Boolean(sprite.isArrivalPending?.() || this._isGateTransit(sprite, 'arrival'));
            const hasPoint = Number.isFinite(sprite.x) && Number.isFinite(sprite.y);
            if (hasPoint && !enteringAtGate) {
                settledAgentPoints.push({ x: sprite.x, y: sprite.y });
            }
            if (this._cameraAgentFrameWeight(sprite) > 0) {
                const buildingPoint = this._agentBuildingFramePoint(sprite.agent);
                if (buildingPoint) activePoints.push(buildingPoint);
                if (hasPoint && !enteringAtGate) activePoints.push({ x: sprite.x, y: sprite.y });
            }
        }

        const hotBuildingPoints = [];
        const buildingSignals = snapshot?.buildingSignals || [];
        for (const signal of buildingSignals.slice(0, 3)) {
            if ((Number(signal?.heat) || 0) < 0.18) continue;
            if (Number.isFinite(signal?.center?.x) && Number.isFinite(signal?.center?.y)) {
                hotBuildingPoints.push({ x: signal.center.x, y: signal.center.y });
            }
        }

        if (activePoints.length) {
            return this._worldBoxForCameraPoints([...activePoints, ...hotBuildingPoints.slice(0, 2)]);
        }
        if (hotBuildingPoints.length) return this._worldBoxForCameraPoints(hotBuildingPoints);
        if (settledAgentPoints.length) return this._worldBoxForCameraPoints(settledAgentPoints);

        const buildingPoints = [];
        if (this.world?.buildings) {
            for (const building of this.world.buildings.values()) {
                const center = buildingCenterToWorld(building);
                if (Number.isFinite(center?.x) && Number.isFinite(center?.y)) {
                    buildingPoints.push(center);
                }
            }
        }
        return this._worldBoxForCameraPoints(buildingPoints);
    }

    // Densest active district cluster sized to fit the medium shot scale (z2 at
    // 1920 × 1080 and 1440 × 900) for the opening establishing shot. Excludes
    // walkers entering at the gate or Portal so live boots never drift SW.
    _openingContentFrameBox() {
        const snapshot = this.villageDirector?.getSnapshot?.() || null;
        const clusters = new Map();
        const addCluster = (key, center, weight, extraPoint = null) => {
            if (!Number.isFinite(center?.x) || !Number.isFinite(center?.y)) return;
            const entry = clusters.get(key) || { key, center: { x: center.x, y: center.y }, weight: 0, points: [] };
            entry.weight += weight;
            if (extraPoint && Number.isFinite(extraPoint.x) && Number.isFinite(extraPoint.y)) {
                entry.points.push(extraPoint);
            }
            clusters.set(key, entry);
        };

        for (const cohort of snapshot?.workCohorts || []) {
            if (!cohort?.type || !cohort?.center) continue;
            const weight = (Number(cohort.working) || 0) * 3 + (Number(cohort.waiting) || 0) * 2 + (Number(cohort.total) || 0);
            addCluster(`b:${cohort.type}`, cohort.center, Math.max(1, weight));
        }
        for (const sprite of this.agentSprites.values()) {
            if (!sprite || sprite._archiveAnim || sprite.agent?.isDeparted || this._isGateTransit(sprite, 'departure')) {
                continue;
            }
            const weight = this._cameraAgentFrameWeight(sprite);
            if (!(weight > 0)) continue;
            const enteringAtGate = Boolean(sprite.isArrivalPending?.() || this._isGateTransit(sprite, 'arrival'));
            const point = !enteringAtGate && Number.isFinite(sprite.x) && Number.isFinite(sprite.y)
                ? { x: sprite.x, y: sprite.y }
                : null;
            const bType = normalizeBuildingType(
                sprite.agent?.targetBuildingType
                || sprite.agent?.lastKnownBuildingType
                || sprite.agent?.buildingType
                || sprite.agent?.building,
            );
            const buildingPoint = this._agentBuildingFramePoint(sprite.agent);
            if (bType && buildingPoint) {
                addCluster(`b:${bType}`, buildingPoint, weight, point);
            } else if (point) {
                addCluster(`a:${sprite.agent?.id || clusters.size}`, point, weight, point);
            }
        }
        for (const signal of (snapshot?.buildingSignals || []).slice(0, 3)) {
            if ((Number(signal?.heat) || 0) < 0.18 || !signal?.type || !signal?.center) continue;
            addCluster(`b:${signal.type}`, signal.center, Number(signal.heat) || 0.2);
        }

        const ranked = [...clusters.values()].sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key));
        if (!ranked.length) return this._contentFrameBox();

        const camera = this.camera;
        const w = camera?._viewportWidth?.() || 0;
        const h = camera?._viewportHeight?.() || 0;
        const mediumZoom = camera?.shotZoom?.('medium') || camera?.tierZoom?.(2) || 2;
        const padPx = 96;
        const maxW = w > 0 ? Math.max(160, (w - padPx * 2) / mediumZoom) : Infinity;
        const maxH = h > 0 ? Math.max(160, (h - padPx * 2) / mediumZoom) : Infinity;

        const lead = ranked[0];
        const box = {
            minX: lead.center.x - 40,
            maxX: lead.center.x + 40,
            minY: lead.center.y - 60,
            maxY: lead.center.y + 40,
        };
        const tryMerge = (pt, rx = 40, ryUp = 60, ryDown = 40) => {
            const minX = Math.min(box.minX, pt.x - rx);
            const maxX = Math.max(box.maxX, pt.x + rx);
            const minY = Math.min(box.minY, pt.y - ryUp);
            const maxY = Math.max(box.maxY, pt.y + ryDown);
            if ((maxX - minX) <= maxW && (maxY - minY) <= maxH) {
                box.minX = minX;
                box.maxX = maxX;
                box.minY = minY;
                box.maxY = maxY;
                return true;
            }
            return false;
        };
        for (const pt of lead.points) tryMerge(pt, 20, 76, 6);
        for (const cluster of ranked.slice(1)) {
            if (tryMerge(cluster.center)) {
                for (const pt of cluster.points) tryMerge(pt, 20, 76, 6);
            }
        }
        return box;
    }

    // Frame the camera on live work first (fallback: hot buildings, all agents,
    // building centers, then map core) so ClaudeVille opens on the village story
    // rather than a diluted all-sprite overview.
    frameContent() {
        if (!this.camera) return;
        const targetBox = this._contentFrameBox();
        if (!targetBox) {
            this.camera.centerOnMap();
            this.camera._userAdjusted = false;
            return;
        }

        // #45/8.3 — the first World paint opens on the whole island. The flag
        // is set only when the shot actually starts (5.7), so a failed attempt
        // (e.g. missing viewport) retries on the next re-frame.
        if (!this._didEstablishingShot && this.playOpeningShot({ targetBox: this._openingContentFrameBox() })) return;

        // 5.7/8.1/4.1 — later re-frames (relayout, the F key) glide in the
        // director vocabulary and settle on the default frame tier (3, or the
        // closest rung that fits, DPR-2 half rungs included), land-weighted
        // (4.2); a box spanning most of the island widens to the survey shot
        // (`scales.survey`, z1 on the DPR-1 ultrawide) instead of being cropped.
        const maxZoom = this.camera.defaultFrameTier;
        const minZoom = this.camera.frameTierFloorForBox(targetBox);
        if (this.camera.glideToWorld(targetBox, { owner: 'system', maxZoom, minZoom })) return;
        this.camera.fitToWorldBox(targetBox, { maxZoom, minZoom });
        this.camera._userAdjusted = false;
    }

    // 8.3 — the opening shot: whole island at the survey tier, hold, then one
    // move onto the content box or an authored pose (scenario metadata). Never
    // fights a follow that already owns the frame.
    playOpeningShot({ targetBox = null, targetPose = null } = {}) {
        if (this._didEstablishingShot || !this.camera || this.camera.followTarget) return false;
        const started = this.camera.establishingShot(this._fullIslandWorldBox(), { targetBox, targetPose });
        if (started) this._didEstablishingShot = true;
        return started;
    }

    // #45 — the full island's axis-aligned world box, framing the whole iso
    // diamond for the opening overview hold.
    _fullIslandWorldBox() {
        const corners = [
            tileToWorld(0, 0),
            tileToWorld(MAP_SIZE, 0),
            tileToWorld(MAP_SIZE, MAP_SIZE),
            tileToWorld(0, MAP_SIZE),
        ];
        const xs = corners.map(c => c.x);
        const ys = corners.map(c => c.y);
        return {
            minX: Math.min(...xs),
            maxX: Math.max(...xs),
            minY: Math.min(...ys),
            maxY: Math.max(...ys),
        };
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

    // 0.3 (b) — draw one frame synchronously, outside the loop. The resize
    // closure calls it after reallocating the canvases (which clears them), so
    // a cleared backing store never presents. Nothing draws before the loop's
    // first frame (which runs the first update). Returns whether it drew.
    // A failed WebGPU world's pending fallback resolves here and the frame
    // draws on it, never on the failed world's Canvas stand-in.
    renderNow() {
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
        ) return false;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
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
            if (painted === false) {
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
            const hasFreshSlot = Boolean(
                existing
                && existing.expiresAt > now
                && existing.buildingType === buildingType
                && !existing.line
            );
            const intentChanged = Boolean(intent?.id && sprite && intent.id !== sprite._lastIntentId);
            const buildingChanged = Boolean(sprite && sprite._lastBuildingType !== buildingType);
            const readyToRepick = Boolean(sprite && !sprite.moving && !(sprite.waitTimer > 0));
            if (hasFreshSlot && !intentChanged && !buildingChanged && !readyToRepick && !includePending) {
                continue;
            }

            let group = groupsByBuilding.get(buildingType);
            if (!group) {
                group = { building, requests: [] };
                groupsByBuilding.set(buildingType, group);
            }
            group.requests.push({ agent, sprite, building, intent });
        }

        let dispatched = 0;
        for (const [buildingType, group] of groupsByBuilding.entries()) {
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
        const agents = Array.from(this.world?.agents?.values?.() || []);
        this._activeAgentsSnapshot = agents;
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
        this.ritualConductor?.setContext?.({
            world: this.world,
            agentSprites: this.agentSprites,
            isAgentVisible: (agentId) => {
                const sprite = this.agentSprites.get(agentId);
                return Boolean(sprite && !sprite.isArrivalPending?.() && !this._isGateTransit(sprite, 'departure'));
            },
        });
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

    _replayActiveToolRituals({ force = false } = {}) {
        const renderMode = this._lastRenderStats?.quality?.agentRenderMode || 'full';
        if (!force && renderMode !== 'full' && this._ritualSyncFrame % 4 !== 0) return 0;
        this._syncRitualContext();
        return this.agentEventStream?.emitInitialToolEvents?.({
            force,
            shouldEmit: (event, agent) => this._canAcceptToolRitual(event, agent),
        }) || 0;
    }

    _handleWorldKeyboardCommand(event) {
        return worldInput._handleWorldKeyboardCommand.call(this, event);
    }

    _handleCameraKeyboardCommand(event, activeElement) {
        return worldInput._handleCameraKeyboardCommand.call(this, event, activeElement);
    }

    _isKeyboardEditTarget(element) {
        return worldInput._isKeyboardEditTarget.call(this, element);
    }

    _worldOwnsFocus(element) {
        return worldInput._worldOwnsFocus.call(this, element);
    }

    _isModalOpen() {
        return worldInput._isModalOpen.call(this);
    }

    _cycleAgentSelection(...args) {
        return worldInput._cycleAgentSelection.call(this, ...args);
    }

    _zoomByKeyboard(...args) {
        return worldInput._zoomByKeyboard.call(this, ...args);
    }

    invalidateViewportCaches() {
        this._invalidateIdleFrame();
        releaseCanvasBackingStore(this.atmosphereVignetteCache);
        this.atmosphereVignetteCache = null;
        this.atmosphereVignetteCacheKey = '';
        releaseCanvasBackingStore(this._fastVignetteStamp);
        this._fastVignetteStamp = null;
        this._fastVignetteStampKey = '';
        releaseCanvasBackingStore(this._poolLayer);
        releaseCanvasBackingStore(this._poolShadeLayer);
        this._poolLayer = null;
        this._poolShadeLayer = null;
        this._poolLayerRect = null;
        releaseCanvasMap(this.lightGradientCache);
        this.skyRenderer?.releaseCache?.();
        this.trailRenderer?.releaseCache?.();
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

    _resizeAuxiliaryBackingStores(width, height) {
        const backingWidth = Math.max(0, Math.round(Number(width) || 0));
        const backingHeight = Math.max(0, Math.round(Number(height) || 0));
        for (const surface of [this.fxCanvas, this.overlayCanvas]) {
            if (!surface) continue;
            if (surface.width !== backingWidth) surface.width = backingWidth;
            if (surface.height !== backingHeight) surface.height = backingHeight;
            surface._claudeVilleDpr = canvasDpr(this.canvas);
            surface._claudeVilleCssWidth = this.canvas?._claudeVilleCssWidth || this.canvas?.clientWidth || 0;
            surface._claudeVilleCssHeight = this.canvas?._claudeVilleCssHeight || this.canvas?.clientHeight || 0;
        }
        // 10.3 — on a P3 screen the overlay is display-p3 from its first
        // getContext (App's resize or here; attributes never change later),
        // and its reserved status and C4 hues draw as their P3 variants.
        this.overlayCtx = this.overlayCanvas?.getContext?.('2d', overlayContextAttributes()) || null;
        if (this.overlayCtx) installP3OverlayInks(this.overlayCtx);
        if (this.overlayCtx) SpriteRenderer.disableSmoothing(this.overlayCtx);
        if (backingWidth > 0 && backingHeight > 0) {
            this.postFx?.resize?.(backingWidth, backingHeight);
            this.gpuWorld?.resize?.(backingWidth, backingHeight);
        }
    }

    _setPostFxCanvasVisible(active) {
        const visible = Boolean(active);
        if (this._postFxCanvasVisible === visible) return;
        this._postFxCanvasVisible = visible;
        if (this.fxCanvas) this.fxCanvas.style.display = visible ? 'block' : 'none';
    }

    _addAgentSprite(agent) {
        const existing = this.agentSprites.get(agent.id);
        if (existing) {
            if (existing.applyAgentUpdate) existing.applyAgentUpdate(agent);
            else existing.agent = agent;
            if (this._isGateTransit(existing, 'departure')) {
                this._returnFromGateDeparture(agent, existing);
            }
            this._markSpritesDirty();
            return;
        }
        if (!this.agentSprites.has(agent.id)) {
            const sprite = new WorldAgentSprite(agent, {
                pathfinder: this.pathfinder,
                bridgeTiles: this.bridgeTiles,
                assets: this.assets,
                compositor: this.compositor,
                getIntentForAgent: (agentId) => this.visitIntentManager?.getIntentForAgent?.(agentId) || null,
                getBuilding: (type) => this._getBuildingByType(type),
                getBridgeLift: (tileX, tileY, surfaceId) => this.getBridgeLift(tileX, tileY) || supportHeight(tileX, tileY, this.surfaceRegistry, surfaceId),
                allocateVisitTile: (request) => this._allocateVisitTile(request),
                releaseVisitReservation: (agentId) => this.visitTileAllocator?.release?.(agentId),
                renewVisitReservation: (agentId, reservationId) => this.visitTileAllocator?.renew?.(agentId, null, reservationId),
                getAmbientDestination: (request) => this._getAmbientDestination(request),
                getDayHour: () => this._dayHour(),
                hasLiveSubagents: (agentId) => this._hasLiveSubagents(agentId),
                getBlockedChild: (agentId) => this._blockedChildSprite(agentId),
                getRoadTiles: () => this.pathTiles,
                getRoutingContext: () => ({
                    laneTiles: this.laneTiles,
                    plazaTiles: this._plazaTiles,
                    ...this.visitTileAllocator.getCongestionSnapshot(),
                }),
                getTileType: (tileX, tileY) => this._surfaceMaterialAt(tileX, tileY),
                motionClock: this._motionClock,
                getSpeakerTag: (name) => this._speakerTagFor(name),
                getSnowBucket: () => this.propWinter?.bucket || 0,
                onArrive: (arrived) => this._enqueueArrivalRitual(arrived),
                onCelebrationArrived: (celebrant, _pending, until) => notifySquadWatchers(celebrant, this.agentSprites.values(), until),
                isPointWalkable: (x, y) => this._isWorldPointWalkable(x, y),
                // VB-15 — _beginAgentGateArrival places it below.
                deferInitialTarget: true,
            });
            sprite.setMotionScale(this.motionScale);
            sprite.setGpuWorldEnabled?.(this.gpuWorld?.isActive?.() === true);
            sprite.addedAt = performance.now();
            // Registered first: the gate entry queue lets in live sprites only.
            this.agentSprites.set(agent.id, sprite);
            this._beginAgentGateArrival(agent, sprite);
            this._primeNickname(sprite);
            this._markSpritesDirty();
        }
    }

    /** 4.8 / W3-D — push cached earned nicknames and patina onto every live sprite. */
    _applyNicknames() {
        if (!this._nicknames) return;
        for (const sprite of this.agentSprites.values()) {
            const identityKey = AgentBiography.identityKeyFor(sprite.agent);
            sprite.setNickname?.(identityKey ? this._nicknames.get(identityKey) || null : null);
            sprite._patina = identityKey ? this._patinaByIdentity?.get(identityKey) || null : null;
        }
    }

    _cachePatina(identityKey, biography) {
        if (!identityKey) return;
        this._patinaByIdentity ||= new Map();
        this._benchClaimsByIdentity ||= new Map();
        this._benchPatinaBySeat ||= new Map();
        const collaborators = this.affinityService?.collaboratorsFor?.(identityKey) ?? [];
        const patina = biography ? patinaFor(biography, collaborators) : null;
        this._patinaByIdentity.delete(identityKey);
        if (patina) this._patinaByIdentity.set(identityKey, patina);
        const bench = patina?.theirBench?.seatId ? patina.theirBench : null;
        this._benchClaimsByIdentity.delete(identityKey);
        if (bench) this._benchClaimsByIdentity.set(identityKey, bench);
        rebuildBenchPatina(this);
        this._pruneNicknameCache?.();
    }

    _cacheNickname(identityKey, nickname) {
        if (!identityKey) return;
        this._nicknames.delete(identityKey);
        if (nickname) this._nicknames.set(identityKey, nickname);
        this._pruneNicknameCache();
    }

    _pruneNicknameCache() {
        const overNicknames = (this._nicknames?.size || 0) > NICKNAME_CACHE_LIMIT;
        const overPatina = (this._patinaByIdentity?.size || 0) > NICKNAME_CACHE_LIMIT;
        const overBench = (this._benchClaimsByIdentity?.size || 0) > NICKNAME_CACHE_LIMIT;
        if (!overNicknames && !overPatina && !overBench) return;
        const liveIdentityKeys = new Set();
        for (const sprite of this.agentSprites?.values?.() || []) {
            const identityKey = AgentBiography.identityKeyFor(sprite.agent);
            if (identityKey) liveIdentityKeys.add(identityKey);
        }
        if (overNicknames) {
            for (const identityKey of this._nicknames.keys()) {
                if (this._nicknames.size <= NICKNAME_CACHE_LIMIT) break;
                if (!liveIdentityKeys.has(identityKey)) this._nicknames.delete(identityKey);
            }
        }
        if (overPatina) {
            for (const identityKey of this._patinaByIdentity.keys()) {
                if (this._patinaByIdentity.size <= NICKNAME_CACHE_LIMIT) break;
                if (!liveIdentityKeys.has(identityKey)) this._patinaByIdentity.delete(identityKey);
            }
        }
        if (overBench) {
            let benchChanged = false;
            for (const identityKey of this._benchClaimsByIdentity.keys()) {
                if (this._benchClaimsByIdentity.size <= NICKNAME_CACHE_LIMIT) break;
                if (!liveIdentityKeys.has(identityKey)) {
                    this._benchClaimsByIdentity.delete(identityKey);
                    benchChanged = true;
                }
            }
            if (benchChanged) rebuildBenchPatina(this);
        }
    }

    /** 4.8 — seed a new sprite's nickname from its persisted biography. */
    _primeNickname(sprite) {
        if (!this.biographyService || !sprite?.agent) return;
        const identityKey = AgentBiography.identityKeyFor(sprite.agent);
        if (!identityKey) return;
        if (this._nicknames.has(identityKey)) {
            const nickname = this._nicknames.get(identityKey);
            this._cacheNickname(identityKey, nickname);
            sprite.setNickname?.(nickname);
            if (this._patinaByIdentity?.has(identityKey)) {
                sprite._patina = this._patinaByIdentity.get(identityKey) || null;
            }
            return;
        }
        const biographyService = this.biographyService;
        const generation = this._biographyReadGeneration;
        const agentId = sprite.agent.id;
        biographyService.getBiography(identityKey).then((biography) => {
            if (
                this._disposed
                || generation !== this._biographyReadGeneration
                || this.agentSprites.get(agentId) !== sprite
                || AgentBiography.identityKeyFor(sprite.agent) !== identityKey
            ) return;
            const nickname = biography?.nickname || null;
            this._cachePatina(identityKey, biography || null);
            sprite._patina = this._patinaByIdentity.get(identityKey) || null;
            if (!nickname) return;
            this._cacheNickname(identityKey, nickname);
            sprite.setNickname?.(nickname);
        }).catch(() => {});
    }

    /**
     * 2.4 — affinity-driven proximity: the warmest 'allies' pairs of idle
     * villagers share a plaza preference (same 30 s TTL mechanism as
     * parent/child clustering), so long-standing collaborators idle together
     * while strangers keep their default spread.
     */
    _applyAffinityProximity(now = Date.now()) {
        this._allyTetherPairs = [];
        const snapshot = this.affinityService?.getSnapshot?.();
        if (!snapshot?.size) return;
        const spriteByIdentity = new Map();
        for (const sprite of this.agentSprites.values()) {
            if (sprite.agent?.status !== AgentStatus.IDLE) continue;
            if (sprite.isArrivalPending?.() || this._isGateTransit(sprite)) continue;
            const identityKey = AgentBiography.identityKeyFor(sprite.agent);
            if (identityKey && !spriteByIdentity.has(identityKey)) {
                spriteByIdentity.set(identityKey, sprite);
            }
        }
        if (spriteByIdentity.size < 2) return;
        const pairs = [];
        for (const affinity of snapshot.values()) {
            if (affinity?.tier?.(now) !== 'allies') continue;
            const a = spriteByIdentity.get(affinity.identityA);
            const b = spriteByIdentity.get(affinity.identityB);
            if (!a || !b || a === b) continue;
            pairs.push({ a, b, score: affinity.decayedScore?.(now) || 0 });
        }
        if (!pairs.length) return;
        pairs.sort((x, y) => y.score - x.score);
        const top = pairs.slice(0, MAX_AFFINITY_PROXIMITY_PAIRS);
        // Hold the warmest idle pairs so the frame renderer can draw their
        // tethers; the sprite refs stay live, so endpoints track movement.
        this._allyTetherPairs = top;
        for (const { a, b } of top) {
            const tileA = worldToTile(a.x, a.y);
            const tileB = worldToTile(b.x, b.y);
            const midX = (tileA.tileX + tileB.tileX) / 2;
            const midY = (tileA.tileY + tileB.tileY) / 2;
            a.setFamilyPlazaPreference?.(midX, midY);
            b.setFamilyPlazaPreference?.(midX, midY);
        }
    }

    _parentSpriteFor(agent, ...args) {
        return crowdStepper._parentSpriteFor.call(this, agent, ...args);
    }

    _beginRelationshipArrival(agent) {
        return crowdStepper._beginRelationshipArrival.call(this, agent);
    }

    _subagentLandingTile(agent, parentSprite) {
        return crowdStepper._subagentLandingTile.call(this, agent, parentSprite);
    }

    _resolveLandingOverlap(sprite) {
        return crowdStepper._resolveLandingOverlap.call(this, sprite);
    }

    _beginRelationshipDeparture(agent) {
        return crowdStepper._beginRelationshipDeparture.call(this, agent);
    }

    _gateJitter(agent, ...args) {
        return crowdStepper._gateJitter.call(this, agent, ...args);
    }

    _beginAgentGateArrival(agent, sprite) {
        return crowdStepper._beginAgentGateArrival.call(this, agent, sprite);
    }

    _walkInThroughGate(agent, sprite) {
        return crowdStepper._walkInThroughGate.call(this, agent, sprite);
    }

    _releaseGateEntries() {
        return crowdStepper._releaseGateEntries.call(this);
    }

    _gateLaneClear(lane, ...args) {
        return crowdStepper._gateLaneClear.call(this, lane, ...args);
    }

    _walkInThroughPortal(agent, sprite) {
        return crowdStepper._walkInThroughPortal.call(this, agent, sprite);
    }

    _releasePortalEntries(...args) {
        return crowdStepper._releasePortalEntries.call(this, ...args);
    }

    _settlePortalColdBurst(sprites) {
        return crowdStepper._settlePortalColdBurst.call(this, sprites);
    }

    _beginAgentGateDeparture(agent) {
        return crowdStepper._beginAgentGateDeparture.call(this, agent);
    }

    _beginAgentDeparture(agent) {
        return crowdStepper._beginAgentDeparture.call(this, agent);
    }

    _finishGateDeparture(agentId) {
        return crowdStepper._finishGateDeparture.call(this, agentId);
    }

    _returnFromGateDeparture(agent, sprite) {
        return crowdStepper._returnFromGateDeparture.call(this, agent, sprite);
    }

    _removeAgentSprite(agentId, { fade = true } = {}) {
        const sprite = this.agentSprites.get(agentId);
        if (!sprite) return;
        if (this.selectedAgent?.id === agentId) {
            this.selectedAgent = null;
            this.camera?.stopFollow?.();
        }
        this.gateTransits.delete(agentId);
        if (this._gateEntryQueue?.length) {
            this._gateEntryQueue = this._gateEntryQueue.filter(entry => entry.sprite !== sprite);
        }
        if (this._portalEntryQueue?.length) {
            this._portalEntryQueue = this._portalEntryQueue.filter(entry => entry.sprite !== sprite);
        }
        this.visitTileAllocator?.release?.(agentId);
        // Archive fade: defer the actual sprite disposal by
        // ARCHIVE_FADE_DURATION_MS so AgentSprite.draw() fade alpha + sparkle
        // puff can play. The sprite stays in agentSprites and is collected by
        // _pruneArchiveFadedSprites(). Reduced motion (motionScale === 0)
        // short-circuits to immediate disposal — there is no fade to play —
        // and so does a departure long over when the world is shown again
        // (`fade: false`, VB-4).
        const motionScale = this.motionScale ?? 1;
        if (fade && motionScale > 0 && !sprite._archiveAnim) {
            sprite._archiveAnim = {
                startedAt: Date.now(),
                total: ARCHIVE_FADE_DURATION_MS,
                agent: sprite.agent,
            };
            sprite.selected = false;
            this._markSpritesDirty();
            return;
        }
        sprite.releaseRenderResources?.();
        this.agentSprites.delete(agentId);
        this._markSpritesDirty();
    }

    // Sweep archive-fading sprites whose fade window has elapsed.
    // Called once per frame from `_update`.
    _pruneArchiveFadedSprites(nowMs = Date.now()) {
        let removed = false;
        for (const [agentId, sprite] of this.agentSprites) {
            const anim = sprite._archiveAnim;
            if (!anim) continue;
            if (nowMs - anim.startedAt >= anim.total) {
                this.gateTransits.delete(agentId);
                sprite.releaseRenderResources?.();
                this.agentSprites.delete(agentId);
                removed = true;
            }
        }
        if (removed) this._markSpritesDirty();
    }

    _isGateTransit(sprite, ...args) {
        return crowdStepper._isGateTransit.call(this, sprite, ...args);
    }

    _isInGateChannelZone(sprite) {
        return crowdStepper._isInGateChannelZone.call(this, sprite);
    }

    _isGateChannelTransit(sprite) {
        return crowdStepper._isGateChannelTransit.call(this, sprite);
    }

    _updateGateDoorState(...args) {
        return crowdStepper._updateGateDoorState.call(this, ...args);
    }

    // 5.2 — steps the flora props' winter state from the season and the C-W2
    // snow bucket (called once a frame after the ground state). A step drops
    // the derived images and repaints the sorted flora props; the `cache`
    // layer ones and the bridge rebake with the terrain, whose key already
    // carries the season and the snow bucket.
    _syncPropWinter() {
        if (!this.propWinter.sync(this._currentSeasonToken(), this._groundState?.snowCover)) return;
        for (const sprite of this._winterPropSprites || []) sprite.invalidateCache();
    }

    _winterPropOpts(id) {
        return terrainSceneBuild._winterPropOpts.call(this, id);
    }

    _hasAgentNearGate() {
        return crowdStepper._hasAgentNearGate.call(this);
    }

    _surfaceHidesBody(surface, sprite) {
        return worldInput._surfaceHidesBody.call(this, surface, sprite);
    }

    _handleClick(worldX, worldY, ...args) {
        return worldInput._handleClick.call(this, worldX, worldY, ...args);
    }

    _scheduleAgentHoverTest(worldX, worldY) {
        return worldInput._scheduleAgentHoverTest.call(this, worldX, worldY);
    }

    _sampleHoverPlate() {
        return worldInput._sampleHoverPlate.call(this);
    }

    _refreshHoverPlate(...args) {
        return worldInput._refreshHoverPlate.call(this, ...args);
    }

    _applyAgentHover(worldX, worldY) {
        return worldInput._applyAgentHover.call(this, worldX, worldY);
    }

    _ensureHoverPlate() {
        return worldInput._ensureHoverPlate.call(this);
    }

    _standsOnVisitTile(sprite, buildingType) {
        return worldInput._standsOnVisitTile.call(this, sprite, buildingType);
    }

    _screenRectForWorld(left, top, right, bottom) {
        return worldInput._screenRectForWorld.call(this, left, top, right, bottom);
    }

    _hoverPlateContent(hit, ...args) {
        return worldInput._hoverPlateContent.call(this, hit, ...args);
    }

    _setHoveredAgentSprite(sprite) {
        return worldInput._setHoveredAgentSprite.call(this, sprite);
    }

    _worldHoverInfo(worldX, worldY, ...args) {
        return worldInput._worldHoverInfo.call(this, worldX, worldY, ...args);
    }

    _shipHitSlop(...args) {
        return worldInput._shipHitSlop.call(this, ...args);
    }

    _agentNameFor(id) {
        return worldInput._agentNameFor.call(this, id);
    }

    _openFleetCard(query, ...args) {
        return worldInput._openFleetCard.call(this, query, ...args);
    }

    _closeFleetCard() {
        return worldInput._closeFleetCard.call(this);
    }

    _openQuotaLedgerCard(...args) {
        return worldInput._openQuotaLedgerCard.call(this, ...args);
    }

    _closeQuotaLedgerCard(opts) {
        return worldInput._closeQuotaLedgerCard.call(this, opts);
    }

    _updateQuotaLedgerCard() {
        return worldInput._updateQuotaLedgerCard.call(this);
    }

    _updateFleetCard() {
        return worldInput._updateFleetCard.call(this);
    }

    _focusFleet(query) {
        return worldInput._focusFleet.call(this, query);
    }

    _showTouchInfo(clientX, clientY) {
        return worldInput._showTouchInfo.call(this, clientX, clientY);
    }

    _dismissTouchInfo() {
        return worldInput._dismissTouchInfo.call(this);
    }

    _buildingVisitorTooltip(building) {
        return worldInput._buildingVisitorTooltip.call(this, building);
    }

    _invalidateIdleFrame() {
        this._idleFrameDirty = true;
    }

    _requiresFreshGpuOutput() {
        return Boolean(
            this._forceFreshGpuOutput
            || this._firstFrameReason
            || this._revealSnapshotPending
            || this._idleFrameDirty
            || this._worldSwap
            || this._contextLost
            || this.gpuWorld?.hasPendingGpuQueries?.()
            || this.gpuWorld?._readbackPending
        );
    }

    _cameraIdleStable() {
        const camera = this.camera;
        if (!camera) return false;
        if (
            camera.dragging
            || camera.followTarget
            || camera._momentum
            || camera._snapZoom
            || camera._zoomAnimation
            || camera._directorGlide
            || camera._idleDrift
            || camera._villageTour
            || camera._followEase
            || camera.isDirectorGliding?.()
        ) return false;
        const last = this._idleLastRenderCamera;
        return camera.x === last.x && camera.y === last.y && camera.zoom === last.zoom;
    }

    _hasTimedIdleTransition(now = Date.now()) {
        if (this.debugOverlay?.enabled || this.debugOverlay?.pathDebugEnabled) return true;
        // AgentSprite.update owns routing, dwelling, reservation renewal, chat
        // convergence and movement even under reduced motion. Only departed
        // tableaux are truly static enough to stop advancing.
        for (const sprite of this.agentSprites.values()) {
            if (!sprite.agent?.isDeparted) return true;
            if (sprite._archiveAnim || sprite.moving || sprite.chatting || sprite.chatPartner) return true;
        }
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
            || director?.toolEvents?.length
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

    _pendingIdleResourceWork() {
        const assets = this.assets;
        const pending = Boolean(
            this._worldResumePromise
            || this._chronicleUpdatePromise
            || assets?._loadPromise
            || assets?._materialLoadPromise
            || assets?._characterLoads?.size
            || assets?._derivedArtQueue?.size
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
    }

    _canSkipIdleFrame(now = Date.now()) {
        // FP-2 — a resident world skips only after its byte gate confirmed the
        // static scene: the last rendered frame staged exactly the inputs it
        // had already presented, so nothing this predicate cannot see was
        // still changing. Every changed input renders and re-confirms.
        if (this.gpuWorld?.isActive?.() && this.gpuWorld.lastFrameReused !== true) return false;
        return this.motionScale <= 0
            && !this.inspectionGlass?.isActive() && !this.inspectionGlass?.cutawayBuildingId
            && !this._idleFrameDirty
            && this._cameraIdleStable()
            && !this._hasTimedIdleTransition(now)
            && !this._pendingIdleResourceWork();
    }

    _recordIdleRenderState() {
        this._worldFramePresented = true;
        this._idleLastRenderClockMs = this._atmosphereClockMs;
        const camera = this.camera;
        if (camera) {
            this._idleLastRenderCamera.x = camera.x;
            this._idleLastRenderCamera.y = camera.y;
            this._idleLastRenderCamera.zoom = camera.zoom;
        }
        this._idleFrameDirty = false;
    }

    // FP-1b — ambient-only frames wait for the 30 fps cadence (FramePacing.js
    // `ambientFrame`). The verdict on the last frame (walkers, comets,
    // strikes, moments, a camera that moved) holds until the next one; what
    // can change between frames, the camera's own easing and the pointer, is
    // read at the tick.
    _ambientTick(tickMs) {
        if (!AMBIENT_FRAME_PACING || !this._ambientHint) return false;
        return ambientFrame({ cameraMoving: this._cameraEasing(), msSinceInput: tickMs - this._pointerInputAt });
    }

    _noteAmbientFrame() {
        const momentPlaying = takeLiveMoment();
        if (!AMBIENT_FRAME_PACING) return;
        try {
            const arrival = this.arrivalDeparture;
            this._ambientHint = ambientFrame({
                fastWalker: this._fastWalkerOnScreen(),
                fastVessel: this._fastVesselOnScreen(),
                cameraMoving: this._cameraMovedSinceAmbientFrame() || this._cameraEasing(),
                cometInFlight: Boolean(arrival?.dispatches?.size || arrival?.merges?.size || arrival?.orphanReturns?.length),
                strikeActive: this._frameStrikeActive === true,
                momentPlaying,
            });
        } catch {
            this._ambientHint = false;
        }
    }

    // A body in view (the render's own visible set) walking or running above
    // the stroll rung.
    _fastWalkerOnScreen() {
        const sprites = this._visibleSortedSprites;
        for (let index = 0; index < sprites.length; index++) {
            const sprite = sprites[index];
            if (sprite?.moving && (sprite._running || sprite._gaitSpeed > SPEED_RUNGS[0])) return true;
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
        return Boolean(camera && (
            camera.dragging
            || camera._momentum
            || camera._snapZoom
            || camera._zoomAnimation
            || camera._directorGlide
            || camera._villageTour
            || camera._followEase
            || camera.isDirectorGliding?.()
        ));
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

    _loop(frameTime) {
        if (!this.running) return;
        this.frameId = null;
        if (!this._worldModeActive || this._contextLost) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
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
            }
            this._settleAfterFrameGap(now); // VB-4: no parade after a long gap
            this._lastLoopFrameTime = now;
            this._lastFrameTime = now;
            stage = 'fallback-prep';
            this._fallBackFromWebGpu();
            if (this._fallbackPrep) {
                const prep = this._fallbackPrep;
                if (now - prep.startedAt < WORLD_FALLBACK_PREP_TIMEOUT_MS) return;
                this._failFallbackPrep(prep, new Error('World fallback preparation exceeded its 5 s frame hold'));
            }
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
    }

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
    }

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
    }

    _resumeFrameFailures() {
        this._cancelFrameFailureRecovery();
        this._frameFailureStats.paused = false;
        this._frameFailureStats.consecutive = 0;
    }

    _cancelFrameFailureRecovery() {
        if (this._frameFailureRecoveryTimer != null) {
            clearTimeout(this._frameFailureRecoveryTimer);
            this._frameFailureRecoveryTimer = null;
        }
    }

    _scheduleFrameFailureRecovery() {
        if (
            this._frameFailureRecoveryTimer !== null
            || this._disposed
            || !this.running
            || !this._worldModeActive
            || this._worldResourcesSuspended
            || this._contextLost
            || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
        ) return;
        const generation = this._worldResourceGeneration;
        const delay = this._frameFailureRetryMs;
        this._frameFailureRetryMs = Math.min(WORLD_FRAME_RETRY_MAX_MS, delay * 2);
        this._frameFailureRecoveryTimer = setTimeout(() => {
            this._frameFailureRecoveryTimer = null;
            if (generation !== this._worldResourceGeneration) return;
            this.resumeAfterFrameFailure();
        }, delay);
    }

    _recordFrameSuccess() {
        const recovering = this._frameFailureEpisode;
        this._resumeFrameFailures();
        this._frameFailureRetryMs = WORLD_FRAME_RETRY_INITIAL_MS;
        this._frameFailureEpisode = false;
        if (recovering) eventBus.emit('world:frame-recovered', { total: this._frameFailureStats.total });
    }

    resumeAfterFrameFailure() {
        if (
            this._disposed
            || !this.running
            || !this._worldModeActive
            || this._worldResourcesSuspended
            || this._contextLost
            || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
        ) return false;
        this._resumeFrameFailures();
        this._invalidateIdleFrame();
        this._lastFrameTime = performance.now();
        this._startLoop();
        return this.frameId !== null;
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
        return snapshotFrameEnvelope(this._frameEnvelope, {
            gpuMs: gpu?.gpuMs ?? (postFx?.timerExtension ? postFx.gpuMs : null),
            qualityLevel: ladder?.effectiveLevel,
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

    _updateChatMatching() {
        const senders = new Set();
        const senderMsgKeys = new Map();
        const spriteByRecipient = new Map();

        for (const sprite of this.agentSprites.values()) {
            if (this._isGateTransit(sprite)) continue;
            const agent = sprite.agent;
            if (!agent) continue;
            const aliases = [
                agent.name,
                agent.agentName,
                agent.agentId,
                agent.id,
                agentPathAlias(agent),
            ].filter(Boolean);

            for (const alias of aliases) {
                if (!spriteByRecipient.has(alias)) {
                    spriteByRecipient.set(alias, sprite);
                }
            }
        }

        // AP-2 — a recipient an approach already targets stays claimed by it
        // until that approach ends, so a pile of senders naming the same body
        // sends one walker, not a crowd.
        const claims = this._chatApproachClaims ||= new Map();
        for (const [claimed, claimant] of claims) {
            if (claimant.chatPartner !== claimed || !this.agentSprites.has(claimant.agent?.id)) {
                claims.delete(claimed);
            }
        }

        for (const sprite of this.agentSprites.values()) {
            if (this._isGateTransit(sprite)) continue;
            const agent = sprite.agent;
            if (!agent) continue;
            if (agent.status === AgentStatus.WORKING && agent.currentToolInput
                && isAgentMessageTool(agent.currentTool, agent.currentToolInput)) {
                const rawInput = typeof agent.currentToolInput === 'string'
                    ? agent.currentToolInput
                    : JSON.stringify(agent.currentToolInput);
                const msgKey = `${agent.currentTool || ''}|${rawInput}`;
                if (sprite._exhaustedChatMsgKey && sprite._exhaustedChatMsgKey !== msgKey) {
                    sprite._exhaustedChatMsgKey = null;
                }
                if (sprite._exhaustedChatMsgKey === msgKey) continue;
                senders.add(sprite);
                senderMsgKeys.set(sprite, msgKey);

                if (sprite.chatPartner) continue;

                const recipient = extractRecipientName(agent.currentToolInput);
                if (!recipient) continue;
                const target = spriteByRecipient.get(recipient);
                const claimant = target ? claims.get(target) : null;
                // AP-2 — start a chat only when the target has no partner and
                // is not chatting (nor under another sender's live approach):
                // a busy recipient is skipped and the sender retries on a later
                // matching pass instead of stacking on it. BR-5 — an approach
                // starts once neither body stands on a bridge deck, landing or
                // the gatehouse apron.
                if (target && target !== sprite && !target.chatPartner && !target.chatting
                    && (!claimant || claimant === sprite)
                    && !sprite.standsOnCrossing?.() && !target.standsOnCrossing?.()
                    && !sprite.standsOnGateApron?.() && !target.standsOnGateApron?.()) {
                    claims.set(target, sprite);
                    sprite._chatStartMsgKey = msgKey;
                    target._chatStartMsgKey = senderMsgKeys.get(target) ?? null;
                    sprite.startChat(target);
                }
            } else if (sprite._exhaustedChatMsgKey) {
                sprite._exhaustedChatMsgKey = null;
            }
        }

        // Clear chat state for agents not using SendMessage
        const now = Date.now();
        for (const sprite of this.agentSprites.values()) {
            if (this._isGateTransit(sprite)) continue;
            // AP-2 — a chat that has been one-sided for the grace period ends:
            // the body stops facing a partner that never answered and resumes
            // its route.
            if (sprite.chatting && sprite.chatPartner?.chatPartner !== sprite
                && now - (sprite.chatSinceMs || 0) > ONE_SIDED_CHAT_GRACE_MS) {
                sprite.endChat();
                continue;
            }
            // Cap mutual chats on unchanged static messaging tool calls at
            // MUTUAL_CHAT_MAX_MS so a static SendMessage never traps a pair.
            // Exhaust only when a participant's tool call still matches the
            // key recorded at chat start; a fresh message during an older chat
            // either re-anchors the cap window (same partner) or ends the old
            // chat without exhausting the fresh key.
            if (sprite.chatting && sprite.chatPartner?.chatPartner === sprite
                && sprite.chatSinceMs
                && now - sprite.chatSinceMs > MUTUAL_CHAT_MAX_MS) {
                const partner = sprite.chatPartner;
                const spriteKey = senderMsgKeys.get(sprite) ?? null;
                const partnerKey = senderMsgKeys.get(partner) ?? null;
                const spriteMatches = Boolean(spriteKey && sprite._chatStartMsgKey === spriteKey);
                const partnerMatches = Boolean(partnerKey && partner._chatStartMsgKey === partnerKey);
                if (spriteMatches || partnerMatches) {
                    if (spriteMatches) sprite._exhaustedChatMsgKey = spriteKey;
                    if (partnerMatches) partner._exhaustedChatMsgKey = partnerKey;
                    sprite.endChat();
                    if (partner.chatPartner === sprite) partner.endChat();
                    continue;
                }
                const spriteTarget = spriteKey ? spriteByRecipient.get(extractRecipientName(sprite.agent?.currentToolInput)) : null;
                const partnerTarget = partnerKey ? spriteByRecipient.get(extractRecipientName(partner.agent?.currentToolInput)) : null;
                const freshForOther = (spriteKey && sprite._chatStartMsgKey !== spriteKey && spriteTarget && spriteTarget !== partner)
                    || (partnerKey && partner._chatStartMsgKey !== partnerKey && partnerTarget && partnerTarget !== sprite);
                if (freshForOther) {
                    sprite.endChat();
                    if (partner.chatPartner === sprite) partner.endChat();
                    continue;
                }
                if (spriteKey && sprite._chatStartMsgKey !== spriteKey) {
                    sprite._chatStartMsgKey = spriteKey;
                    sprite.chatSinceMs = now;
                    partner.chatSinceMs = now;
                }
                if (partnerKey && partner._chatStartMsgKey !== partnerKey) {
                    partner._chatStartMsgKey = partnerKey;
                    sprite.chatSinceMs = now;
                    partner.chatSinceMs = now;
                }
            }
            if (sprite.chatPartner && !senders.has(sprite)) {
                // Keep it if the other side is still using SendMessage
                if (senders.has(sprite.chatPartner)) continue;
                const partner = sprite.chatPartner;
                sprite.endChat();
                if (partner.chatPartner === sprite) partner.endChat();
            }
        }
    }

    setPinnedAgentIds(ids) {
        const seen = new Set();
        this._pinnedAgentIds = Array.isArray(ids)
            ? ids.flatMap((id) => {
                const normalized = typeof id === 'string' ? id.trim() : '';
                if (!normalized || seen.has(normalized)) return [];
                seen.add(normalized);
                return [normalized];
            }).slice(0, 2)
            : [];
        this._forwardTaskboardCandidates();
        this._invalidateIdleFrame();
    }

    getPinnedAgentIds() {
        return [...(this._pinnedAgentIds || [])];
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

    _forwardTaskboardCandidates() {
        this.buildingRenderer?.setTaskboardCandidates?.([
            this.selectedAgent?.id,
            ...(this._pinnedAgentIds || []),
        ].filter(Boolean));
    }

    selectAgentById(agentId) {
        if (this.focusedSquadIds && !this.focusedSquadIds.has(agentId)) this._clearCouncilFocus();
        this._invalidateIdleFrame();
        if (agentId && !this.selectedAgent) this._inspectionPose = this.camera.capturePose();
        for (const sprite of this.agentSprites.values()) {
            sprite.selected = false;
        }
        if (agentId) {
            const sprite = this.agentSprites.get(agentId);
            if (sprite && !this._isGateTransit(sprite, 'departure')) {
                sprite.selected = true;
                this.selectedAgent = sprite.agent;
                this.camera.followAgent(sprite);
                this._forwardTaskboardCandidates();
                return;
            }
        }
        this.selectedAgent = null;
        this._forwardTaskboardCandidates();
        this.camera.stopFollow();
        if (this._inspectionPose && this.camera._lastUserInputAt === this._inspectionPose.inputAt) this.camera.restorePose(this._inspectionPose);
        this._inspectionPose = null;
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

        // Chat matching only depends on session/tool state, not frame-perfect motion.
        this._chatMatchAccumulator += dt;
        let slowSystemsTick = false;
        if (this._chatMatchAccumulator >= 250) {
            this._chatMatchAccumulator = 0;
            slowSystemsTick = true;
            if (!this.replay?.recorded) {
                this._updateChatMatching();
                this.agentEventStream?.reconcileChatPairs?.(this.agentSprites);
            }
        }
        const now = performance.now();
        const chronicleNow = Date.now();
        // Visit allocation and relationship clustering share the same semantic cadence.
        const agents = slowSystemsTick
            ? this._updateVisitSystems(chronicleNow)
            : this._activeAgentsSnapshot;
        if (slowSystemsTick) {
            this.relationshipState?.reconcile?.({ agentSprites: this.agentSprites, now });
            applyTeamPlazaPreferences(this.relationshipState, this.agentSprites);
        }
        this._releaseGateEntries();
        this._releasePortalEntries();
        if (!this._coldPortalSettled && this.agentSprites.size > 0) this._coldPortalSettled = true;
        // 2.4 — affinity proximity re-evaluates on a slow cadence; warmth
        // changes are gradual, so per-frame work would be wasted.
        this._affinityProximityAccumulator += dt;
        if (this._affinityProximityAccumulator >= AFFINITY_PROXIMITY_INTERVAL_MS) {
            this._affinityProximityAccumulator = 0;
            this._applyAffinityProximity(chronicleNow);
        }
        this.arrivalDeparture?.update?.(now);
        this.chronicler?.update?.(dt, chronicleNow);
        if (chronicleNow >= this._chronicleNextUpdateAt) {
            this._chronicleNextUpdateAt = chronicleNow + 1000;
            this._updateChronicleSystems(chronicleNow);
        }

        // Update agent sprites. Routing, reservations, chat convergence and
        // arrival/departure completion remain global: skipping those off-screen
        // would make villagers jump or arrive in the wrong state when revealed.
        // Particle emission is purely visual, so sprites beyond the generous
        // screen apron advance against a null sink while keeping all state.
        let shouldResort = false;
        const completedDepartures = [];
        const viewport = this._screenViewport();
        const frameMotionTimeMs = this.motionTimeMs;
        const frameLightGrade = this._lastAtmosphere?.lightGrade || null;
        for (const sprite of this.agentSprites.values()) {
            sprite._motionTimeMs = frameMotionTimeMs;
            sprite.overlayLightGrade = frameLightGrade;
            const particleSink = this._agentVisibleOnScreen(sprite, viewport)
                ? this.particleSystem
                : null;
            if (this.replay?.recorded) {
                const position = sprite.agent.position;
                if (position !== sprite._lastRecordedPosition) {
                    sprite.setTilePosition(position.tileX, position.tileY, position);
                    sprite._lastRecordedPosition = position;
                }
            } else {
                sprite.update(particleSink, dt);
            }
            const transit = this.gateTransits.get(sprite.agent?.id);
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
        if (this._crowdStatsAccumulator >= 250 || this.agentSprites.size !== this._lastAgentCount) {
            this._crowdStatsAccumulator = 0;
            this._lastAgentCount = this.agentSprites.size;
            this._crowdStats = this._summarizeCrowdClusters();
            this._sampleBehaviorTelemetry(Date.now());
        }
        this._stationaryOverlapAccumulator += dt;
        if (this._stationaryOverlapAccumulator >= 420) {
            this._stationaryOverlapAccumulator = 0;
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
        if (slowSystemsTick || pendingGit?.length) {
            const harborSources = pendingGit?.length
                ? [...this.world.agents.values(), { gitEvents: pendingGit.splice(0) }] : agents;
            this.harborTraffic?.reconcile?.(harborSources, chronicleNow, this.replay?.recorded ? { incremental: true } : undefined);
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
        }
        // VB-9 — the clock advances every frame; reconcile (four observers per
        // agent and the building counts) runs on the 250 ms tick, where its
        // input `agents` changes, as harborTraffic.reconcile does.
        this.landmarkActivity?.advance?.(dt);
        if (slowSystemsTick) this.landmarkActivity?.reconcile?.(agents, allSpritesSnapshot, chronicleNow);
        const updateNow = Date.now();
        this.villageDirector?.update?.(this, dt, updateNow);
        this.buildingRenderer?.setZoom?.(this.camera?.zoom, this.restZoom);

        // Update building renderer (pass agent sprite positions)
        this.buildingRenderer?.setAgentSprites(allSpritesSnapshot);
        this.buildingRenderer?.update(dt);
        this._updateGlassCutaway(updateNow);
        if (slowSystemsTick && this.focusedSquadIds) this._refreshCouncilFocus();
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
        const agents = Array.from(this.world?.agents?.values?.() || []);
        const context = {
            waterTiles: this.waterTiles,
            blockedTiles: this._monumentBlockedTiles(),
        };
        // W6.10 — the calendar turns at most once a local midnight (and holds
        // its turn through a live release reveal).
        const lampsLit = lampsLitAt(this._lastAtmosphere);
        (this.villageCalendar ||= new VillageCalendar()).update(now, {
            lampsLit,
            revealLive: this.chronicleMonuments?.releaseRevealLive?.() === true,
        });
        const pending = Promise.allSettled([
            this.chronicleMonuments?.update?.(agents, context, now),
            this.trailRenderer?.update?.(agents, now, this._lastAtmosphere),
        ]);
        this._chronicleUpdatePromise = pending;
        pending.finally(() => {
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

    _ensureWalkClearance() {
        return crowdStepper._ensureWalkClearance.call(this);
    }

    _isWorldPointWalkable(x, y) {
        return crowdStepper._isWorldPointWalkable.call(this, x, y);
    }

    _isSpritePositionWalkable(sprite, x, y) {
        return crowdStepper._isSpritePositionWalkable.call(this, sprite, x, y);
    }

    _isSpriteStandable(sprite, x, y) {
        return crowdStepper._isSpriteStandable.call(this, sprite, x, y);
    }

    _buildLaneTileIndex() {
        return crowdStepper._buildLaneTileIndex.call(this);
    }

    _parseTileKey(key) {
        const comma = String(key).indexOf(',');
        if (comma < 0) return null;
        const tileX = Number(String(key).slice(0, comma));
        const tileY = Number(String(key).slice(comma + 1));
        if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) return null;
        return { tileX, tileY };
    }

    _isRoadLikeTileKey(key) {
        return crowdStepper._isRoadLikeTileKey.call(this, key);
    }

    _roadMaterialForKey(key) {
        return crowdStepper._roadMaterialForKey.call(this, key);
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

    _roadNeighborCount(tileX, tileY) {
        return crowdStepper._roadNeighborCount.call(this, tileX, tileY);
    }

    _bestRoadAxis(tileX, tileY) {
        return crowdStepper._bestRoadAxis.call(this, tileX, tileY);
    }

    _ensureLaneIntIndex() {
        return crowdStepper._ensureLaneIntIndex.call(this);
    }

    _getCrossingIntSet(crossingMap) {
        return crowdStepper._getCrossingIntSet.call(this, crossingMap);
    }

    _laneInfoForSprite(sprite) {
        return crowdStepper._laneInfoForSprite.call(this, sprite);
    }

    _laneSideForSprite(sprite, lane) {
        return crowdStepper._laneSideForSprite.call(this, sprite, lane);
    }

    _ensureBridgeTraffic() {
        return crowdStepper._ensureBridgeTraffic.call(this);
    }

    _isSameDirBridgeLeader(desc, other) {
        return crowdStepper._isSameDirBridgeLeader.call(this, desc, other);
    }

    _isFinalStopClearOfStationary(desc, blocker, agents, activeCount) {
        return crowdStepper._isFinalStopClearOfStationary.call(this, desc, blocker, agents, activeCount);
    }

    _hasBridgeRightOfWay(desc, other) {
        return crowdStepper._hasBridgeRightOfWay.call(this, desc, other);
    }

    _findNarrowCorridorBlocker(desc, agents, activeCount, outBlocker) {
        return crowdStepper._findNarrowCorridorBlocker.call(this, desc, agents, activeCount, outBlocker);
    }

    _hasLateralBypassRoom(desc, blocker, agents, activeCount) {
        return crowdStepper._hasLateralBypassRoom.call(this, desc, blocker, agents, activeCount);
    }

    _ensureOrcaPools() {
        return crowdStepper._ensureOrcaPools.call(this);
    }

    _acquireOrcaDescriptor(pools, index) {
        return crowdStepper._acquireOrcaDescriptor.call(this, pools, index);
    }

    _populateOrcaObstacles(pools, ...args) {
        return crowdStepper._populateOrcaObstacles.call(this, pools, ...args);
    }

    _fillOrcaDescriptor(desc, sprite, forcePlanted, dtSec, fallbackIdx) {
        return crowdStepper._fillOrcaDescriptor.call(this, desc, sprite, forcePlanted, dtSec, fallbackIdx);
    }

    _markLaneDiscipline(sprite, tileKey, side, offsetPx) {
        return crowdStepper._markLaneDiscipline.call(this, sprite, tileKey, side, offsetPx);
    }

    _strideKeptSteer(sprite, proposed) {
        return crowdStepper._strideKeptSteer.call(this, sprite, proposed);
    }

    _stepOrcaCrowd(movingSprites, ...args) {
        return crowdStepper._stepOrcaCrowd.call(this, movingSprites, ...args);
    }

    _applyLocalAvoidance(movingSprites, ...args) {
        return crowdStepper._applyLocalAvoidance.call(this, movingSprites, ...args);
    }

    getCrowdOrcaDiagnostics() {
        return crowdStepper.getCrowdOrcaDiagnostics.call(this);
    }

    getBridgeTrafficDiagnostics() {
        return crowdStepper.getBridgeTrafficDiagnostics.call(this);
    }

    _steerAroundStanding(movingSprites, headings) {
        return crowdStepper._steerAroundStanding.call(this, movingSprites, headings);
    }

    _fanRingPlace(anchor, index, hashKey, ...args) {
        return crowdStepper._fanRingPlace.call(this, anchor, index, hashKey, ...args);
    }

    _fanAnchorOf(occupant) {
        return crowdStepper._fanAnchorOf.call(this, occupant);
    }

    _freeFanPlace(sprite, anchor, startIndex, taken, hashKey) {
        return crowdStepper._freeFanPlace.call(this, sprite, anchor, startIndex, taken, hashKey);
    }

    _fanArrivals(movingSprites) {
        return crowdStepper._fanArrivals.call(this, movingSprites);
    }

    _fanStopOf(sprite, ...args) {
        return crowdStepper._fanStopOf.call(this, sprite, ...args);
    }

    _forEachNearbySpritePair(sprites, cellSize, visitor) {
        return crowdStepper._forEachNearbySpritePair.call(this, sprites, cellSize, visitor);
    }

    _spriteStableId(sprite, ...args) {
        return crowdStepper._spriteStableId.call(this, sprite, ...args);
    }

    _stableHash(value) {
        return crowdStepper._stableHash.call(this, value);
    }

    _emptyCrowdStats() {
        return crowdStepper._emptyCrowdStats.call(this);
    }

    _sampleBehaviorTelemetry(now) {
        return crowdStepper._sampleBehaviorTelemetry.call(this, now);
    }

    _summarizeCrowdClusters() {
        return crowdStepper._summarizeCrowdClusters.call(this);
    }

    _resolveStationaryOverlaps() {
        return crowdStepper._resolveStationaryOverlaps.call(this);
    }

    _resolveDuplicateRestSeats() {
        return crowdStepper._resolveDuplicateRestSeats.call(this);
    }

    _isPlanted(sprite) {
        return crowdStepper._isPlanted.call(this, sprite);
    }

    _canStationaryRetarget(sprite, ...args) {
        return crowdStepper._canStationaryRetarget.call(this, sprite, ...args);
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
            const frameScale = Math.max(0, Math.min(3, dt / 16));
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

    _updateRainSplashes(...args) {
        return weatherSurfaceMarks._updateRainSplashes.call(this, ...args);
    }

    _ambientEmitterBudget(emitter) {
        const nearHarbor = emitter.tileX >= 30 && emitter.tileY >= 15 && emitter.tileY <= 25;
        const nearCommand = emitter.tileX >= 16 && emitter.tileX <= 24 && emitter.tileY >= 16 && emitter.tileY <= 23;
        if (nearCommand) return 0.9;
        if (nearHarbor) return 0.45;
        return 0.65;
    }

    _renderWithFallback(dt, allowTerrainArtifactWait, worldSwap) {
        const deferWebGpuFailureFallback = !worldSwap
            && this.worldRendererMode === 'webgpu'
            && !this._fallbackPrep
            && Boolean(this.fxCanvas);
        let painted;
        try {
            painted = this._render(
                dt,
                allowTerrainArtifactWait,
                deferWebGpuFailureFallback ? { deferWebGpuFailureFallback: true } : null,
            );
        } finally {
            if (worldSwap) this._endWorldSwap(worldSwap);
        }
        // A WebGPU frame that failed mid-render left no presented resident
        // output: resolve its WebGL2 (or Canvas) fallback in this task and
        // render again without deferring Canvas rescue, so even a failing
        // WebGL2 fallback still lands a complete Canvas frame.
        if (painted !== false && !worldSwap && this.worldRendererMode === 'webgpu' && this.gpuWorld?.failure) {
            this._fallBackFromWebGpu({ inFrame: true });
            const fallbackSwap = this._beginWorldSwap();
            if (fallbackSwap) {
                try {
                    painted = this._render(0);
                } finally {
                    this._endWorldSwap(fallbackSwap);
                }
            } else if (this.worldRendererMode === 'canvas') {
                painted = this._render(0);
            } else if (deferWebGpuFailureFallback) {
                painted = this._render(0, false, { forceCanvas: true });
            }
        }
        return painted;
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
        const buildings = this.buildingRenderer;
        const glassCut = buildings?.getApertureModel?.();
        if (postcardFrame() && glassCut?.source === 'glass') {
            buildings._apertureModel = null;
            try { return renderWorldFrame(this, dt, allowTerrainArtifactWait, options); }
            finally { buildings._apertureModel = glassCut; }
        }
        return renderWorldFrame(this, dt, allowTerrainArtifactWait, options);
    }

    _syncSemanticSummary() {
        let el = this._semanticSummaryEl;
        if (!el || !el.isConnected) {
            el = typeof document !== 'undefined' ? document.getElementById('worldSemanticSummary') : null;
            this._semanticSummaryEl = el;
        }
        if (!el) return;
        const agents = this._semanticSummaryAgents || (this._semanticSummaryAgents = []);
        agents.length = 0;
        for (const sprite of this.agentSprites.values()) {
            if (sprite?.agent) agents.push(sprite.agent);
        }
        const counts = bucketCounts(agents);
        const selected = this.selectedAgent?.name ? ` Selected ${this.selectedAgent.name}.` : '';
        const text = `Village: ${agents.length} agents. ${counts.needsYou} need you, ${counts.errors} errored, ${counts.quota} quota-limited, ${counts.watchlist} waiting, ${counts.working} working.${selected}`;
        if (text !== this._semanticSummaryText) { this._semanticSummaryText = text; el.textContent = text; }
    }

    _reconcileHarborWhileWorldStopped(now = Date.now()) {
        if (this._disposed || !this.harborTraffic) return false;
        if (this.frameId != null) return false;
        if (typeof document !== 'undefined' && document.hidden) return false;
        const agents = Array.from(this.world?.agents?.values?.() || []);
        this.harborTraffic.reconcile(agents, now);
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

    _agentRenderMode(...args) {
        return overlaySlotPlanner._agentRenderMode.call(this, ...args);
    }

    _createRectGrid(...args) {
        return overlaySlotPlanner._createRectGrid.call(this, ...args);
    }

    _beginRectGridFrame(grid) {
        return overlaySlotPlanner._beginRectGridFrame.call(this, grid);
    }

    _insertRectGridItem(grid, rect, ...args) {
        return overlaySlotPlanner._insertRectGridItem.call(this, grid, rect, ...args);
    }

    _rectGridHasOverlap(grid, rect) {
        return overlaySlotPlanner._rectGridHasOverlap.call(this, grid, rect);
    }

    _rectListHasOverlap(items, rect) {
        return overlaySlotPlanner._rectListHasOverlap.call(this, items, rect);
    }

    _firstRectGridOverlap(grid, rect) {
        return overlaySlotPlanner._firstRectGridOverlap.call(this, grid, rect);
    }

    _ensureOverlayAuctionPools() {
        return overlaySlotPlanner._ensureOverlayAuctionPools.call(this);
    }

    getLabelAuctionDiagnostics() {
        return overlaySlotPlanner.getLabelAuctionDiagnostics.call(this);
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

    _assignAgentOverlaySlots(sprites, ...args) {
        return overlaySlotPlanner._assignAgentOverlaySlots.call(this, sprites, ...args);
    }

    _screenRectToWorld(rect) {
        return overlaySlotPlanner._screenRectToWorld.call(this, rect);
    }

    _assignAgentBubbleSlots(sprites, ...args) {
        return overlaySlotPlanner._assignAgentBubbleSlots.call(this, sprites, ...args);
    }

    _prepareThought(sprite, s) {
        return overlaySlotPlanner._prepareThought.call(this, sprite, s);
    }

    _speakerTagFor(name) {
        return overlaySlotPlanner._speakerTagFor.call(this, name);
    }

    _layoutThoughtColumns(sprite) {
        return overlaySlotPlanner._layoutThoughtColumns.call(this, sprite);
    }

    _clearThoughtPlacement(sprite) {
        return overlaySlotPlanner._clearThoughtPlacement.call(this, sprite);
    }

    _thoughtSpeakerOnScreen(sprite, viewport, zoom) {
        return overlaySlotPlanner._thoughtSpeakerOnScreen.call(this, sprite, viewport, zoom);
    }

    _thoughtOccluderBase(sprite, s) {
        return overlaySlotPlanner._thoughtOccluderBase.call(this, sprite, s);
    }

    _thoughtCandidateRects(sprite, index, s, ...args) {
        return overlaySlotPlanner._thoughtCandidateRects.call(this, sprite, index, s, ...args);
    }

    _thoughtClampX(sprite, index, s, viewWorld) {
        return overlaySlotPlanner._thoughtClampX.call(this, sprite, index, s, viewWorld);
    }

    _thoughtBoundsViolationArea(body, viewWorld, reservedWorld) {
        return overlaySlotPlanner._thoughtBoundsViolationArea.call(this, body, viewWorld, reservedWorld);
    }

    _mergeIdenticalClusterBubbles(order, baseRects, ...args) {
        return overlaySlotPlanner._mergeIdenticalClusterBubbles.call(this, order, baseRects, ...args);
    }

    _foldRoutineClusterNames(cluster) {
        return overlaySlotPlanner._foldRoutineClusterNames.call(this, cluster);
    }

    _isRoutineFoldCandidate(sprite) {
        return overlaySlotPlanner._isRoutineFoldCandidate.call(this, sprite);
    }

    _bubbleMergeKey(sprite) {
        return overlaySlotPlanner._bubbleMergeKey.call(this, sprite);
    }

    _spriteWantsBubble(sprite) {
        return overlaySlotPlanner._spriteWantsBubble.call(this, sprite);
    }

    _agentLabelPriority(sprite, ...args) {
        return overlaySlotPlanner._agentLabelPriority.call(this, sprite, ...args);
    }

    _noteLabelToolChange(sprite, ...args) {
        return overlaySlotPlanner._noteLabelToolChange.call(this, sprite, ...args);
    }

    _collectAgentLabelHitRects(sprites) {
        return overlaySlotPlanner._collectAgentLabelHitRects.call(this, sprites);
    }

    _agentIdentityText(sprite) {
        return overlaySlotPlanner._agentIdentityText.call(this, sprite);
    }

    _agentIdentityRect(sprite, ...args) {
        return overlaySlotPlanner._agentIdentityRect.call(this, sprite, ...args);
    }

    _clampIdentityPlate(sprite, viewport, zoom) {
        return overlaySlotPlanner._clampIdentityPlate.call(this, sprite, viewport, zoom);
    }

    _nameRectHitsOtherBody(rect, owner, sprites) {
        return overlaySlotPlanner._nameRectHitsOtherBody.call(this, rect, owner, sprites);
    }

    _buildPropFootprintIndex(props) {
        return overlaySlotPlanner._buildPropFootprintIndex.call(this, props);
    }

    _nameSlotRectHitsProp(rect, spriteY) {
        return overlaySlotPlanner._nameSlotRectHitsProp.call(this, rect, spriteY);
    }

    _rectsOverlap(a, b) {
        return overlaySlotPlanner._rectsOverlap.call(this, a, b);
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
        for (const tree of this.treePropSprites || []) {
            const wx = (tree.tileX - tree.tileY) * TILE_WIDTH / 2;
            const wy = (tree.tileX + tree.tileY) * TILE_HEIGHT / 2;
            const p = camera.worldToScreen(wx, wy);
            if (p.x < -20 || p.y < -20 || p.x > vp.width + 20 || p.y > vp.height + 20) continue;
            // Up onto the canopy: 60 % of the sprite's height (30 texels on a
            // 51-px oak, the crown of a tall woodland tree, plan 5.5); `lift`
            // is that height in world px, down to the tree's ground line.
            const lift = Math.round(-(tree.bounds?.top ?? -50) * 0.6);
            out.push({ x: p.x, y: p.y - lift * zoom, lift });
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

    _getTerrainCache(...args) {
        return terrainSceneBuild._getTerrainCache.call(this, ...args);
    }

    _landTerrainBake(cacheCtx, canvas, bounds, dpr, season) {
        return terrainSceneBuild._landTerrainBake.call(this, cacheCtx, canvas, bounds, dpr, season);
    }

    _stageTerrainOffFrame(key, bounds, dpr, season, allowResident) {
        return terrainSceneBuild._stageTerrainOffFrame.call(this, key, bounds, dpr, season, allowResident);
    }

    _cancelTerrainRestage() {
        return terrainSceneBuild._cancelTerrainRestage.call(this);
    }

    _stepTerrainRestage(job) {
        return terrainSceneBuild._stepTerrainRestage.call(this, job);
    }

    _terrainSpritesLanded(ctx, bounds) {
        return terrainSceneBuild._terrainSpritesLanded.call(this, ctx, bounds);
    }

    _retryTerrainBake() {
        return terrainSceneBuild._retryTerrainBake.call(this);
    }

    releaseTerrainCanvas() {
        return terrainSceneBuild.releaseTerrainCanvas.call(this);
    }

    _persistedTerrainInputs(bounds, dpr, season) {
        return terrainSceneBuild._persistedTerrainInputs.call(this, bounds, dpr, season);
    }

    _persistedTerrainKey(bounds, dpr, season) {
        return terrainSceneBuild._persistedTerrainKey.call(this, bounds, dpr, season);
    }

    _prepareTerrainArtifactRead() {
        return terrainSceneBuild._prepareTerrainArtifactRead.call(this);
    }

    _readTerrainArtifact(key, bounds) {
        return terrainSceneBuild._readTerrainArtifact.call(this, key, bounds);
    }

    _prepareTerrainArtifactFrame(...args) {
        return terrainSceneBuild._prepareTerrainArtifactFrame.call(this, ...args);
    }

    _terrainArtifactReadAllowsBake(allowWait) {
        return terrainSceneBuild._terrainArtifactReadAllowsBake.call(this, allowWait);
    }

    _queueTerrainArtifactWrite(canvas, bounds, dpr, season) {
        return terrainSceneBuild._queueTerrainArtifactWrite.call(this, canvas, bounds, dpr, season);
    }

    _canPersistTerrainArtifact(write) {
        return terrainSceneBuild._canPersistTerrainArtifact.call(this, write);
    }

    _scheduleTerrainArtifactWrite() {
        return terrainSceneBuild._scheduleTerrainArtifactWrite.call(this);
    }

    _persistTerrainArtifact(write) {
        return terrainSceneBuild._persistTerrainArtifact.call(this, write);
    }

    _discardTerrainArtifactRead() {
        return terrainSceneBuild._discardTerrainArtifactRead.call(this);
    }

    _discardTerrainArtifactWrite() {
        return terrainSceneBuild._discardTerrainArtifactWrite.call(this);
    }

    _releaseTerrainArtifactWork() {
        return terrainSceneBuild._releaseTerrainArtifactWork.call(this);
    }

    dropTerrainResident() {
        return terrainSceneBuild.dropTerrainResident.call(this);
    }

    _terrainBakeKey(bounds, dpr, season, ...args) {
        return terrainSceneBuild._terrainBakeKey.call(this, bounds, dpr, season, ...args);
    }

    registerTerrainBakePass(pass) {
        return terrainSceneBuild.registerTerrainBakePass.call(this, pass);
    }

    _runTerrainBakePasses(ctx, stage) {
        return terrainSceneBuild._runTerrainBakePasses.call(this, ctx, stage);
    }

    _drawStaticTerrainSurface(ctx) {
        return terrainSceneBuild._drawStaticTerrainSurface.call(this, ctx);
    }

    _terrainSurfaceSteps(ctx) {
        return terrainSceneBuild._terrainSurfaceSteps.call(this, ctx);
    }

    _bakeAtmosphericPerspective(ctx) {
        return terrainSceneBuild._bakeAtmosphericPerspective.call(this, ctx);
    }

    _buildTerraceProps() {
        return terrainSceneBuild._buildTerraceProps.call(this);
    }

    _buildDistrictPropSprites() {
        return terrainSceneBuild._buildDistrictPropSprites.call(this);
    }

    _buildBridgeNearRailSprites() {
        return terrainSceneBuild._buildBridgeNearRailSprites.call(this);
    }

    _bridgeWalk(span) {
        return terrainSceneBuild._bridgeWalk.call(this, span);
    }

    _bridgeNearRailQuad(span, t0, t1) {
        return terrainSceneBuild._bridgeNearRailQuad.call(this, span, t0, t1);
    }

    _bridgeRailPoint(span, t, crossOffset, height) {
        return terrainSceneBuild._bridgeRailPoint.call(this, span, t, crossOffset, height);
    }

    _buildVillageWallSprites() {
        return terrainSceneBuild._buildVillageWallSprites.call(this);
    }

    _villageWallFixtureSprites(routeId, index, start, end, ...args) {
        return terrainSceneBuild._villageWallFixtureSprites.call(this, routeId, index, start, end, ...args);
    }

    _villageWallBrazierSprite(routeId, index, pier, cu, yb, wallSortY) {
        return terrainSceneBuild._villageWallBrazierSprite.call(this, routeId, index, pier, cu, yb, wallSortY);
    }

    _villageWallStoreSprite(routeId, index, layout, x1, x2, yb, wallSortY) {
        return terrainSceneBuild._villageWallStoreSprite.call(this, routeId, index, layout, x1, x2, yb, wallSortY);
    }

    _villageWallLanternLightSources(...args) {
        return worldLightSources._villageWallLanternLightSources.call(this, ...args);
    }

    _villageWallVisualEndTile(route, startTile, endTile) {
        return terrainSceneBuild._villageWallVisualEndTile.call(this, route, startTile, endTile);
    }

    _buildWatchtowerBeaconBuoySprites() {
        return terrainSceneBuild._buildWatchtowerBeaconBuoySprites.call(this);
    }

    _buildVillageWallTerminalSprites() {
        return terrainSceneBuild._buildVillageWallTerminalSprites.call(this);
    }

    _villageWallSeaTowerTile(endTile, prevTile) {
        return terrainSceneBuild._villageWallSeaTowerTile.call(this, endTile, prevTile);
    }

    _villageWallBounds(start, end) {
        return terrainSceneBuild._villageWallBounds.call(this, start, end);
    }

    _assetPropBounds(id, ...args) {
        return terrainSceneBuild._assetPropBounds.call(this, id, ...args);
    }

    _drawVillageGatehouse(ctx, originX, originY, ...args) {
        return terrainSceneBuild._drawVillageGatehouse.call(this, ctx, originX, originY, ...args);
    }

    _drawVillageGateDoors(ctx, originX, originY, ...args) {
        return terrainSceneBuild._drawVillageGateDoors.call(this, ctx, originX, originY, ...args);
    }

    _villageGateLanternSprites() {
        return terrainSceneBuild._villageGateLanternSprites.call(this);
    }

    _drawVillageWallSegment(ctx, originX, originY, start, end, ...args) {
        return terrainSceneBuild._drawVillageWallSegment.call(this, ctx, originX, originY, start, end, ...args);
    }

    _villageWallPaint(ax, ay, bx, by, ...args) {
        return terrainSceneBuild._villageWallPaint.call(this, ax, ay, bx, by, ...args);
    }

    _terrainCacheBounds() {
        return terrainSceneBuild._terrainCacheBounds.call(this);
    }

    _getTerrainCacheMeta(...args) {
        return terrainSceneBuild._getTerrainCacheMeta.call(this, ...args);
    }

    _emitTerrainCacheLimitWarning(meta) {
        return terrainSceneBuild._emitTerrainCacheLimitWarning.call(this, meta);
    }

    getTerrainCacheDiagnostics() {
        return terrainSceneBuild.getTerrainCacheDiagnostics.call(this);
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

    _drawWeatherPuddles(ctx) {
        return weatherSurfaceMarks._drawWeatherPuddles.call(this, ctx);
    }

    _drawShorePuddles(ctx, reactions, alphaBase, pulseFrame) {
        return weatherSurfaceMarks._drawShorePuddles.call(this, ctx, reactions, alphaBase, pulseFrame);
    }

    _drawSurfaceWetnessMarks(ctx, ...args) {
        return weatherSurfaceMarks._drawSurfaceWetnessMarks.call(this, ctx, ...args);
    }

    _getAtmosphereEffectSprite(id) {
        return weatherSurfaceMarks._getAtmosphereEffectSprite.call(this, id);
    }

    _drawAtmosphereEffectSprite(ctx, id, ...args) {
        return weatherSurfaceMarks._drawAtmosphereEffectSprite.call(this, ctx, id, ...args);
    }

    _drawTerrainOverlayTiles(ctx) {
        return terrainSceneBuild._drawTerrainOverlayTiles.call(this, ctx);
    }

    _mirroredPlankPlacement(id, wx, wy, useWinter) {
        return terrainSceneBuild._mirroredPlankPlacement.call(this, id, wx, wy, useWinter);
    }

    _drawMirroredPlankSprite(ctx, id, wx, wy, ...args) {
        return terrainSceneBuild._drawMirroredPlankSprite.call(this, ctx, id, wx, wy, ...args);
    }

    _litFarmBridgePlacement() {
        return terrainSceneBuild._litFarmBridgePlacement.call(this);
    }

    _drawHarborCausewayTile(ctx, screenX, screenY, ...args) {
        return terrainSceneBuild._drawHarborCausewayTile.call(this, ctx, screenX, screenY, ...args);
    }

    _buildBridgeSpans() {
        return terrainSceneBuild._buildBridgeSpans.call(this);
    }

    _bridgeSpanFromTiles(tiles, orientation, ...args) {
        return terrainSceneBuild._bridgeSpanFromTiles.call(this, tiles, orientation, ...args);
    }

    _tileToScreen(tileX, tileY) {
        return terrainSceneBuild._tileToScreen.call(this, tileX, tileY);
    }

    _drawLandmarkBridgeSpans(ctx) {
        return terrainSceneBuild._drawLandmarkBridgeSpans.call(this, ctx);
    }

    _bridgePoint(span, t, ...args) {
        return terrainSceneBuild._bridgePoint.call(this, span, t, ...args);
    }

    getBridgeLift(tileX, tileY) {
        return terrainSceneBuild.getBridgeLift.call(this, tileX, tileY);
    }

    _bridgeProfileLift(span, tileX, tileY) {
        return terrainSceneBuild._bridgeProfileLift.call(this, span, tileX, tileY);
    }

    _nearMainAvenue(tileX, tileY) {
        return terrainSceneBuild._nearMainAvenue.call(this, tileX, tileY);
    }

    _isInBridgeTreeExclusion(tileX, tileY) {
        return terrainSceneBuild._isInBridgeTreeExclusion.call(this, tileX, tileY);
    }

    _bridgeSidePoints(span, crossOffset, ...args) {
        return terrainSceneBuild._bridgeSidePoints.call(this, span, crossOffset, ...args);
    }

    _traceBridgeRibbon(ctx, leftPoints, rightPoints) {
        return terrainSceneBuild._traceBridgeRibbon.call(this, ctx, leftPoints, rightPoints);
    }

    _drawBridgeUnderDeckWaterShadow(ctx, span) {
        return terrainSceneBuild._drawBridgeUnderDeckWaterShadow.call(this, ctx, span);
    }

    _bridgeSpriteId(span) {
        return terrainSceneBuild._bridgeSpriteId.call(this, span);
    }

    _bridgeSpritePlacement(span) {
        return terrainSceneBuild._bridgeSpritePlacement.call(this, span);
    }

    _drawLandmarkBridgeSpan(ctx, span) {
        return terrainSceneBuild._drawLandmarkBridgeSpan.call(this, ctx, span);
    }

    _worldDiamondPoints() {
        return terrainSceneBuild._worldDiamondPoints.call(this);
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

    _familiarMoteLightSources(...args) {
        return worldLightSources._familiarMoteLightSources.call(this, ...args);
    }

    villageLampsLit() {
        return worldLightSources.villageLampsLit.call(this);
    }

    lampRoundLit() {
        return worldLightSources.lampRoundLit.call(this);
    }

    _litLanternGlowSources() {
        return worldLightSources._litLanternGlowSources.call(this);
    }

    _lanternGroundLightSources(...args) {
        return worldLightSources._lanternGroundLightSources.call(this, ...args);
    }

    _hearthLightSources(...args) {
        return worldLightSources._hearthLightSources.call(this, ...args);
    }

    _bridgeLightFixtures() {
        return worldLightSources._bridgeLightFixtures.call(this);
    }

    bridgeLightsLit(span) {
        return worldLightSources.bridgeLightsLit.call(this, span);
    }

    _attentionLightSources() {
        return worldLightSources._attentionLightSources.call(this);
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
        const liveIds = new Set();
        for (const sprite of allSprites) {
            const agent = sprite?.agent;
            if (!agent?.id) continue;
            liveIds.add(agent.id);
            sprite._weather = weather;
            sprite._weatherDate = this._lastAtmosphere?.effectiveDate || null;
            sprite.overlayLightGrade = lightGrade;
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
        const level = this.gpuWorld?._compositeQualityLevel
            ?? (this.postFx?.isActive?.() === true ? (this.postFx?.ladder?.effectiveLevel ?? 0) : 0);
        const artifactBudget = effectBudgetMode('carried-artifacts', level);
        const zoom = this.camera?.zoom || 1;
        const camera = this.camera;
        const canvas = camera?.canvas;
        const centre = camera ? {
            x: -camera.x + (canvas?._claudeVilleCssWidth || canvas?.clientWidth || 0) / (2 * zoom),
            y: -camera.y + (canvas?._claudeVilleCssHeight || canvas?.clientHeight || 0) / (2 * zoom),
        } : null;
        const mends = this.agentEventStream?._mends || null;
        const artifactCandidates = [];
        for (const sprite of allSprites) {
            sprite.carriedArtifact = null;
            if (!sprite?.agent?.id) continue;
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
        const admittedArtifacts = selectCarriedArtifacts(artifactCandidates, {
            budget: artifactBudget,
            zoom,
            centre,
        });
        for (const entry of admittedArtifacts) {
            if (entry.sprite) entry.sprite.carriedArtifact = entry.artifact;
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
        if (this.motionScale > 0 && allSprites.length >= 2) {
            const nodNow = hasMotionTime ? motionTimeMs : now;
            let collaboratorsByKey = null;
            for (let i = 0; i < allSprites.length; i++) {
                const a = allSprites[i];
                if (!a?.agent) continue;
                const keyA = AgentBiography.identityKeyFor(a.agent);
                if (!keyA) continue;
                for (let j = i + 1; j < allSprites.length; j++) {
                    const b = allSprites[j];
                    if (!b?.agent) continue;
                    if (!a.moving && !b.moving) continue;
                    const dx = a.x - b.x;
                    const dy = a.y - b.y;
                    if (dx * dx + dy * dy > 38 * 38) continue;
                    const keyB = AgentBiography.identityKeyFor(b.agent);
                    if (!keyB || keyB === keyA) continue;
                    const pairKey = keyA < keyB ? `${keyA}|${keyB}` : `${keyB}|${keyA}`;
                    if (now < (this._allyNodCooldowns.get(pairKey) || 0)) continue;
                    let isAlly = false;
                    if (typeof this.affinityService?.collaboratorsFor === 'function') {
                        collaboratorsByKey ||= new Map();
                        let collaborators = collaboratorsByKey.get(keyA);
                        if (!collaborators) {
                            collaborators = this.affinityService.collaboratorsFor(keyA, now) || [];
                            collaboratorsByKey.set(keyA, collaborators);
                        }
                        isAlly = collaborators.some(other => other?.identityKey === keyB && other?.tier === 'allies');
                    } else if (typeof a._patina?.allyNodEligible === 'function') {
                        isAlly = a._patina.allyNodEligible(keyB);
                    }
                    if (!isAlly) continue;
                    this._allyNodCooldowns.set(pairKey, now + 30_000);
                    a.triggerAllyNod?.(nodNow);
                    b.triggerAllyNod?.(nodNow);
                }
            }
        }
    }

    _admitFrameReportCairns(sortedSprites, zoom = this.camera?.zoom || 1) {
        for (const sprite of this.agentSprites?.values?.() || []) {
            if (sprite) sprite._cairnSpec = null;
        }
        for (const sprite of sortedSprites || []) {
            if (sprite) sprite._cairnSpec = null;
        }
        if (Number(zoom) < ARTIFACT_MIN_ZOOM || !sortedSprites?.length) return [];

        const returnedByParent = this.relationshipState?._returnedByParent;
        const rollupRows = this.relationshipState?.getSquadRollups?.()
            || this.relationshipState?.getSnapshot?.()?.squads
            || [];
        let hasSquadInput = Boolean(
            (returnedByParent && returnedByParent.size > 0)
            || rollupRows.length > 0,
        );
        if (!hasSquadInput) {
            for (const agent of this.world?.agents?.values?.() || []) {
                if (agent?.parentSessionId) { hasSquadInput = true; break; }
            }
        }
        if (!hasSquadInput) {
            for (const sprite of sortedSprites) {
                const agent = sprite?.agent;
                if (agent?.parentSessionId) { hasSquadInput = true; break; }
            }
        }
        if (!hasSquadInput) {
            this._childTrimById?.clear?.();
            return [];
        }

        const childTrims = this._childTrimById ||= new Map();
        const { spriteById, agentsById, squadsByParent, squads, retainedChildIds, rollupByParent, doorCounts, returnedTrims } =
            this._cairnScratch ||= {
                spriteById: new Map(), agentsById: new Map(), squadsByParent: new Map(), squads: [],
                retainedChildIds: new Set(), rollupByParent: new Map(), doorCounts: new Map(), returnedTrims: [],
            };
        spriteById.clear();
        agentsById.clear();
        squadsByParent.clear();
        retainedChildIds.clear();
        rollupByParent.clear();
        doorCounts.clear();
        for (const sprite of this.agentSprites?.values?.() || []) {
            if (sprite?.agent?.id) spriteById.set(sprite.agent.id, sprite);
        }
        for (const sprite of sortedSprites) {
            if (sprite?.agent?.id && !spriteById.has(sprite.agent.id)) {
                spriteById.set(sprite.agent.id, sprite);
            }
        }

        for (const agent of this.world?.agents?.values?.() || []) {
            if (agent?.id) agentsById.set(agent.id, agent);
        }
        for (const [id, sprite] of spriteById) {
            if (!agentsById.has(id) && sprite?.agent) agentsById.set(id, sprite.agent);
        }

        const ensureSquad = (parentId) => {
            let entry = squadsByParent.get(parentId);
            if (!entry) {
                const index = squadsByParent.size;
                entry = squads[index] ||= {
                    outstandingIds: new Set(),
                    completedLiveIds: new Set(),
                    departedOrRetainedIds: new Set(),
                    returnedOrder: [],
                    returnedSeen: new Set(),
                };
                entry.outstandingIds.clear();
                entry.completedLiveIds.clear();
                entry.departedOrRetainedIds.clear();
                entry.returnedOrder.length = 0;
                entry.returnedSeen.clear();
                squadsByParent.set(parentId, entry);
            }
            return entry;
        };
        const recordReturned = (entry, childId) => {
            if (!entry.returnedSeen.has(childId)) {
                entry.returnedSeen.add(childId);
                entry.returnedOrder.push(childId);
            }
        };

        for (const agent of agentsById.values()) {
            const parentId = agent.parentSessionId || null;
            if (!parentId) continue;
            const childSprite = spriteById.get(agent.id) || null;
            const trim = childSprite?._providerTrimColor?.() || null;
            if (trim) childTrims.set(agent.id, trim);
            retainedChildIds.add(agent.id);

            const entry = ensureSquad(parentId);
            if (isAgentDeparted(agent)) {
                entry.departedOrRetainedIds.add(agent.id);
                recordReturned(entry, agent.id);
            } else if (agent.status === AgentStatus.COMPLETED) {
                entry.completedLiveIds.add(agent.id);
                recordReturned(entry, agent.id);
            } else {
                entry.outstandingIds.add(agent.id);
            }
        }

        const returnedByParentMap = returnedByParent;
        if (returnedByParentMap && typeof returnedByParentMap.entries === 'function') {
            for (const [parentId, childIds] of returnedByParentMap.entries()) {
                const entry = ensureSquad(parentId);
                for (const childId of childIds || []) {
                    retainedChildIds.add(childId);
                    if (entry.outstandingIds.has(childId) || entry.completedLiveIds.has(childId)) continue;
                    entry.departedOrRetainedIds.add(childId);
                    recordReturned(entry, childId);
                }
            }
        }

        for (const row of rollupRows) {
            if (row?.parentId) rollupByParent.set(row.parentId, row);
        }

        for (const childId of childTrims.keys()) {
            if (!retainedChildIds.has(childId)) childTrims.delete(childId);
        }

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
                    const childSprite = spriteById.get(childId) || null;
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
            admittedCairns.push(admitted);
            viewCount += 1;
            if (doorKey) doorCounts.set(doorKey, doorCount + 1);
        }
        spriteById.clear();
        agentsById.clear();
        rollupByParent.clear();
        return admittedCairns;
    }

    // NL-4 (look `nl4`, CarriedLantern.js) — marks this frame's lantern
    // carriers (`sprite.lanternCarried`, read by the body's draw: every
    // eligible body, whatever the camera) and returns one small fixture light
    // per carrier that keeps a pool: EFFECT_BUDGET `carried-lanterns` (FULL
    // 24, REDUCED 12, MINIMAL 0; NE v0.67.1 L) nearest the view centre, with
    // moving carriers prioritised ahead of standing ones (priority 0 vs -1)
    // within lightRoleRank 4. The light's foot is the carrier's foot (no 2.8
    // cast on its own carrier), it never breathes (`fire` false), and status
    // never enters: only presence, place, the lamp clock and the round at its
    // tile.

    _carriedLanternLightSources(lighting) {
        return worldLightSources._carriedLanternLightSources.call(this, lighting);
    }

    _computeFrameLightSources(...args) {
        return worldLightSources._computeFrameLightSources.call(this, ...args);
    }

    _ensureWetReflectionPlan() {
        return worldLightSources._ensureWetReflectionPlan.call(this);
    }

    _planWetSourceReflections(sources) {
        return worldLightSources._planWetSourceReflections.call(this, sources);
    }

    _wetGroundTilesNear(worldX, worldY) {
        return worldLightSources._wetGroundTilesNear.call(this, worldX, worldY);
    }

    _wetReflectionCovers(worldX, worldY) {
        return worldLightSources._wetReflectionCovers.call(this, worldX, worldY);
    }

    _drawWetSourceReflections(ctx, canvas, ...args) {
        return worldLightSources._drawWetSourceReflections.call(this, ctx, canvas, ...args);
    }

    _getWetReflectionStamp(color, width, height, wetness) {
        return worldLightSources._getWetReflectionStamp.call(this, color, width, height, wetness);
    }

    _ambientLightSources(...args) {
        return worldLightSources._ambientLightSources.call(this, ...args);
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

    // 1.2 — the light pools, extracted so both the full atmosphere path and
    // the fast-atmosphere wash stamp them. Each pool is a cached `color-dodge`
    // stamp in three dithered art-pixel courses: it multiplies the graded
    // surface in the light's hue (texture shows through) instead of pasting a
    // screen-blended disc. `maxCount` bounds the stamp count; the fast path
    // pre-selects the nearest lights and passes them in. `ctx` is the pool
    // layer from `_beginPoolLayer`.
    _drawLightGlowStamps(ctx, canvas, atmosphere = null, ambientLightSources = null, maxCount = Infinity) {
        if (!this.buildingRenderer) return;
        // `localLightPhase` stays the admission gate (no lamps at noon); 3.1's
        // exposure envelope spill share is the pool energy, as on the GPU.
        // Action-needed lights stay outside the envelope (their own stepped,
        // capped course), as on the GPU.
        const localLightPhase = localLightPhaseForLighting(atmosphere?.lighting);
        if (localLightPhase <= 0.04) return;
        const spill = sourceEnergyFor(atmosphere?.lighting).spill;
        let drawn = 0;
        for (const light of ambientLightSources || this._ambientLightSources(atmosphere)) {
            if (drawn >= maxCount) break;
            if (light.kind && !['point', 'spark', 'orbit'].includes(light.kind)) continue;
            // V5 — Canvas parity is the ground courses only: the stamp lands
            // on the light's foot with the same height term and aperture lobe
            // as the resident loop (no facing, rim or occlusion here).
            const foot = light.ground || light;
            const p = this.camera.worldToScreen(foot.x, foot.y);
            if (p.x < -120 || p.y < -120 || p.x > canvas.width + 120 || p.y > canvas.height + 120) continue;
            const radius = light.radius * this.camera.zoom;
            const energy = (light.attention ? 1 : spill) * (light.intensity || 1);
            const stamp = this._getLightGlowStamp(light, radius, energy, atmosphere);
            this._stampPool(ctx, stamp, p.x, p.y);
            drawn++;
        }
    }

    // 1.2 — Canvas pools land like the resident sum-then-cap: every stamp's
    // dodge block is drawn into one pool layer with `lighten` (the strongest
    // course wins, so overlapping lamps never compound into a bleached white
    // disc) and its multiply block, when it has one, into a white shade
    // layer with `darken`. The shade lands with `multiply`, then the pools
    // with `color-dodge`. Stamped integer rectangles are decomposed into
    // pairwise-disjoint rects so clearing, masking, and landing never scan
    // empty space inside the union bounding box or touch an unused shade layer.
    _poolLayerCanvas(key, canvas, fill) {
        let layer = this[key];
        if (layer && layer.width === canvas.width && layer.height === canvas.height) return layer;
        releaseCanvasBackingStore(layer);
        layer = document.createElement('canvas');
        layer.width = canvas.width;
        layer.height = canvas.height;
        if (fill) {
            const layerCtx = layer.getContext('2d');
            layerCtx.fillStyle = fill;
            layerCtx.fillRect(0, 0, layer.width, layer.height);
        }
        this[key] = layer;
        if (key === '_poolLayer') {
            this._poolLayerRect = null;
            this._poolDirtyDodgeRects = null;
        } else if (key === '_poolShadeLayer') {
            this._poolShadeRect = null;
            this._poolDirtyShadeRects = null;
        } else {
            this._poolLayerRect = null;
        }
        return layer;
    }

    _beginPoolLayer(ctx, canvas) {
        const prevDodgeRects = this._poolDirtyDodgeRects;
        const prevShadeRects = this._poolDirtyShadeRects;
        const prevDodgeBbox = this._poolLayerRect;
        const prevShadeBbox = this._poolShadeRect;
        const prevShadeUsed = this._poolShadeUsed;
        const prevDodgeCanvas = this._poolLayer;
        const dodgeCanvas = this._poolLayerCanvas('_poolLayer', canvas, null);
        const dodge = dodgeCanvas.getContext('2d');
        const transform = ctx.getTransform();

        dodge.setTransform(1, 0, 0, 1, 0, 0);
        dodge.globalCompositeOperation = 'source-over';
        if (dodgeCanvas === prevDodgeCanvas) {
            if (prevDodgeRects && prevDodgeRects.length) {
                for (let i = 0; i < prevDodgeRects.length; i++) {
                    const r = prevDodgeRects[i];
                    dodge.clearRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
                }
            } else if (prevDodgeBbox) {
                dodge.clearRect(
                    prevDodgeBbox.x0,
                    prevDodgeBbox.y0,
                    prevDodgeBbox.x1 - prevDodgeBbox.x0,
                    prevDodgeBbox.y1 - prevDodgeBbox.y0,
                );
            }
        }
        dodge.setTransform(transform);
        dodge.imageSmoothingEnabled = false;
        dodge.globalCompositeOperation = 'lighten';

        let shade = null;
        const existingShade = this._poolShadeLayer;
        if (existingShade) {
            if (existingShade.width !== canvas.width || existingShade.height !== canvas.height) {
                releaseCanvasBackingStore(existingShade);
                this._poolShadeLayer = null;
            } else {
                shade = existingShade.getContext('2d');
                if (prevShadeRects && prevShadeRects.length) {
                    shade.setTransform(1, 0, 0, 1, 0, 0);
                    shade.globalCompositeOperation = 'source-over';
                    shade.fillStyle = '#ffffff';
                    for (let i = 0; i < prevShadeRects.length; i++) {
                        const r = prevShadeRects[i];
                        shade.fillRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
                    }
                } else if (prevShadeUsed && (prevShadeBbox || prevDodgeBbox)) {
                    const s = prevShadeBbox || prevDodgeBbox;
                    shade.setTransform(1, 0, 0, 1, 0, 0);
                    shade.globalCompositeOperation = 'source-over';
                    shade.fillStyle = '#ffffff';
                    shade.fillRect(s.x0, s.y0, s.x1 - s.x0, s.y1 - s.y0);
                }
            }
        }

        this._poolLayerRect = null;
        this._poolShadeRect = null;
        this._poolDirtyDodgeRects = null;
        this._poolDirtyShadeRects = null;
        this._poolShadeUsed = false;
        this._poolShadeReady = false;
        this._poolTransform = transform;
        this._poolDodgeOp = 'lighten';
        this._poolShadeOp = 'darken';
        if (this._poolDodgeStamps) this._poolDodgeStamps.length = 0;
        else this._poolDodgeStamps = [];
        if (this._poolShadeStamps) this._poolShadeStamps.length = 0;
        else this._poolShadeStamps = [];
        this._lightStampFrame = (this._lightStampFrame || 0) + 1;
        this._frameUncachedPoolKeys?.clear?.();
        this._poolFrameGrade = null;
        this._poolFrameReceiver = null;
        const pools = this._poolLayerContexts || (this._poolLayerContexts = {});
        pools.dodge = dodge;
        pools.shade = shade;
        return pools;
    }

    _stampPool(pools, stamp, x, y) {
        const cells = stamp._poolCells || stamp.width;
        const rows = stamp._poolRows || stamp.height;
        const width = cells * stamp._poolCellPx;
        const height = rows * stamp._poolCellPx;
        const left = Math.round(x - width / 2);
        const top = Math.round(y - height / 2);
        const m = this._poolTransform || pools.dodge.getTransform();
        const x0 = Math.max(0, Math.floor(left * m.a + m.e));
        const y0 = Math.max(0, Math.floor(top * m.d + m.f));
        const x1 = Math.min(pools.dodge.canvas.width, Math.ceil((left + width) * m.a + m.e));
        const y1 = Math.min(pools.dodge.canvas.height, Math.ceil((top + height) * m.d + m.f));
        if (x1 <= x0 || y1 <= y0) return;

        // On transparent dodge or opaque-white shade, `source-over` is
        // algebraically identical to `lighten`/`darken` when no earlier stamp
        // touched the rect, avoiding blend math on isolated lamps.
        const axisAligned = m.a > 0 && m.d > 0 && !m.b && !m.c;
        const dodgeStamps = this._poolDodgeStamps || (this._poolDodgeStamps = []);
        let dodgeOp = 'lighten';
        if (axisAligned) {
            let overlaps = false;
            for (let i = 0; i < dodgeStamps.length; i++) {
                const prev = dodgeStamps[i];
                if (x0 < prev.x1 && x1 > prev.x0 && y0 < prev.y1 && y1 > prev.y0) {
                    overlaps = true;
                    break;
                }
            }
            dodgeOp = overlaps ? 'lighten' : 'source-over';
        }
        if (this._poolDodgeOp !== dodgeOp) {
            pools.dodge.globalCompositeOperation = dodgeOp;
            this._poolDodgeOp = dodgeOp;
        }
        pools.dodge.drawImage(stamp, 0, 0, cells, rows, left, top, width, height);

        const bounds = { x0, y0, x1, y1 };
        dodgeStamps.push(bounds);
        const rect = this._poolLayerRect;
        this._poolLayerRect = rect
            ? { x0: Math.min(rect.x0, x0), y0: Math.min(rect.y0, y0), x1: Math.max(rect.x1, x1), y1: Math.max(rect.y1, y1) }
            : { x0, y0, x1, y1 };

        if (stamp._poolShade) {
            if (!this._poolShadeReady) {
                const shade = pools.shade || this._poolLayerCanvas(
                    '_poolShadeLayer',
                    this._poolLayer || pools.dodge.canvas,
                    '#ffffff',
                ).getContext('2d');
                shade.setTransform(m);
                shade.imageSmoothingEnabled = false;
                shade.globalCompositeOperation = 'darken';
                this._poolShadeOp = 'darken';
                pools.shade = shade;
                this._poolShadeReady = true;
            }
            const shadeStamps = this._poolShadeStamps || (this._poolShadeStamps = []);
            let shadeOp = 'darken';
            if (axisAligned) {
                let overlaps = false;
                for (let i = 0; i < shadeStamps.length; i++) {
                    const prev = shadeStamps[i];
                    if (x0 < prev.x1 && x1 > prev.x0 && y0 < prev.y1 && y1 > prev.y0) {
                        overlaps = true;
                        break;
                    }
                }
                shadeOp = overlaps ? 'darken' : 'source-over';
            }
            if (this._poolShadeOp !== shadeOp) {
                pools.shade.globalCompositeOperation = shadeOp;
                this._poolShadeOp = shadeOp;
            }
            pools.shade.drawImage(stamp, cells, 0, cells, rows, left, top, width, height);
            this._poolShadeUsed = true;
            shadeStamps.push(bounds);
            const shadeRect = this._poolShadeRect;
            this._poolShadeRect = shadeRect
                ? { x0: Math.min(shadeRect.x0, x0), y0: Math.min(shadeRect.y0, y0), x1: Math.max(shadeRect.x1, x1), y1: Math.max(shadeRect.y1, y1) }
                : { x0, y0, x1, y1 };
        }
    }

    // Partition the stamped area so blended pixels are landed exactly once.
    _disjointPoolRects(stamps, fallbackRect) {
        if (!stamps || !stamps.length) return fallbackRect ? [fallbackRect] : [];
        const n = stamps.length;
        if (n === 1) {
            const r = stamps[0];
            return [{ x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 }];
        }
        let ys = this._poolSweepYs;
        if (!ys || ys.length < n * 2) {
            ys = new Int32Array(Math.max(64, n * 2));
            this._poolSweepYs = ys;
        }
        const ySlice = ys.subarray(0, n * 2);
        for (let i = 0; i < n; i++) {
            ySlice[i * 2] = stamps[i].y0;
            ySlice[i * 2 + 1] = stamps[i].y1;
        }
        ySlice.sort();
        let yLen = 0;
        for (let i = 0; i < n * 2; i++) {
            if (i === 0 || ySlice[i] !== ySlice[i - 1]) ySlice[yLen++] = ySlice[i];
        }
        const sorted = stamps.slice().sort((a, b) => a.x0 - b.x0);
        const out = [];
        let prevBand = [];
        for (let yi = 0; yi + 1 < yLen; yi++) {
            const y0 = ySlice[yi];
            const y1 = ySlice[yi + 1];
            if (y1 <= y0) continue;
            const curBand = [];
            let cx0 = 0;
            let cx1 = -1;
            for (let i = 0; i < n; i++) {
                const r = sorted[i];
                if (r.y0 > y0 || r.y1 <= y0) continue;
                if (cx1 < 0) {
                    cx0 = r.x0;
                    cx1 = r.x1;
                } else if (r.x0 <= cx1) {
                    if (r.x1 > cx1) cx1 = r.x1;
                } else {
                    curBand.push({ x0: cx0, y0, x1: cx1, y1 });
                    cx0 = r.x0;
                    cx1 = r.x1;
                }
            }
            if (cx1 >= 0) curBand.push({ x0: cx0, y0, x1: cx1, y1 });
            let pIdx = 0;
            const nextPrev = [];
            for (let cIdx = 0; cIdx < curBand.length; cIdx++) {
                const cur = curBand[cIdx];
                while (pIdx < prevBand.length && prevBand[pIdx].x0 < cur.x0) pIdx++;
                if (
                    pIdx < prevBand.length
                    && prevBand[pIdx].x0 === cur.x0
                    && prevBand[pIdx].x1 === cur.x1
                    && prevBand[pIdx].y1 === cur.y0
                ) {
                    prevBand[pIdx].y1 = cur.y1;
                    nextPrev.push(prevBand[pIdx]);
                    pIdx++;
                } else {
                    out.push(cur);
                    nextPrev.push(cur);
                }
            }
            prevBand = nextPrev;
        }
        return out;
    }

    _landPoolLayer(ctx) {
        const rect = this._poolLayerRect;
        if (!rect || !this._poolLayer) return;

        const dodgeRects = this._disjointPoolRects(this._poolDodgeStamps, rect);
        const shadeRects = this._poolShadeUsed
            ? this._disjointPoolRects(this._poolShadeStamps, this._poolShadeRect || rect)
            : null;
        this._poolDirtyDodgeRects = dodgeRects;
        this._poolDirtyShadeRects = shadeRects;

        this._maskPoolLayers(rect, dodgeRects, shadeRects);
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.imageSmoothingEnabled = false;
        if (this._poolShadeUsed && this._poolShadeLayer && shadeRects && shadeRects.length) {
            ctx.globalCompositeOperation = 'multiply';
            for (let i = 0; i < shadeRects.length; i++) {
                const r = shadeRects[i];
                const rw = r.x1 - r.x0;
                const rh = r.y1 - r.y0;
                ctx.drawImage(this._poolShadeLayer, r.x0, r.y0, rw, rh, r.x0, r.y0, rw, rh);
            }
        }
        ctx.globalCompositeOperation = 'color-dodge';
        for (let i = 0; i < dodgeRects.length; i++) {
            const r = dodgeRects[i];
            const rw = r.x1 - r.x0;
            const rh = r.y1 - r.y0;
            ctx.drawImage(this._poolLayer, r.x0, r.y0, rw, rh, r.x0, r.y0, rw, rh);
        }
        ctx.restore();
    }

    // V5 — both pool layers keep only the frame's ground receivers
    // (`poolReceiverMask`: open water, wall faces, roofs and static props
    // drop out; villagers lay their own bodies back in), as the resident
    // light loop's receivers do. The mask is one texel per world px — the
    // pools' own art-pixel grid. Each disjoint stamped integer rectangle is
    // clipped individually so `destination-in` only touches stamped pixels and
    // never scans the full viewport or an unused shade layer.
    _maskPoolLayers(rect, dodgeRects = null, shadeRects = null) {
        const pools = this._poolLayerContexts;
        if (!pools?.dodge) return;
        const dpr = this._screenDpr?.() || 1;
        const topLeft = this.camera.screenToWorld(rect.x0 / dpr, rect.y0 / dpr);
        const bottomRight = this.camera.screenToWorld(rect.x1 / dpr, rect.y1 / dpr);
        const mask = poolReceiverMask(this, {
            x0: Math.min(topLeft.x, bottomRight.x),
            y0: Math.min(topLeft.y, bottomRight.y),
            x1: Math.max(topLeft.x, bottomRight.x),
            y1: Math.max(topLeft.y, bottomRight.y),
        });
        if (!mask) return;
        const maskLayer = (layerCtx, rects) => {
            if (!layerCtx || !rects || !rects.length) return;
            layerCtx.save();
            layerCtx.setTransform(1, 0, 0, 1, 0, 0);
            layerCtx.imageSmoothingEnabled = false;
            layerCtx.globalCompositeOperation = 'destination-in';
            for (let i = 0; i < rects.length; i++) {
                const r = rects[i];
                layerCtx.save();
                layerCtx.beginPath();
                layerCtx.rect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
                layerCtx.clip();
                this.camera.applyTransform(layerCtx);
                layerCtx.drawImage(mask.canvas, mask.x, mask.y);
                layerCtx.restore();
            }
            layerCtx.restore();
        };
        maskLayer(pools.dodge, dodgeRects || [rect]);
        if (this._poolShadeUsed && pools.shade) {
            maskLayer(pools.shade, shadeRects || [rect]);
        }
    }

    // C3 — torchlight at the baked lantern/brazier props, as the same stepped
    // multiplicative pools as every other emitter (1.2). Energy tracks the
    // beacon (night) factor x the envelope spill; braziers breathe in the 2.6
    // fire quanta (the same beat and id as their light record), lanterns hold
    // steady, and reduced motion holds every one at 1.
    // Only runs in the full atmosphere path (the fast path drops them by
    // design — that's E3's territory). `ctx` is the pool layer.
    _drawLanternGlows(ctx, canvas, atmosphere = null) {
        if (!lampsLitAt(atmosphere || this._lastAtmosphere)) return;
        const nightFactor = this._lanternNightFactor(atmosphere);
        if (nightFactor <= 0.05) return;
        const spill = sourceEnergyFor(atmosphere?.lighting).spill;
        const sources = this._litLanternGlowSources();
        if (!sources.length) return;

        const zoom = this.camera?.zoom || 1;
        const radius = Math.max(9, Math.round(14 * zoom));
        const motionTimeMs = this.motionTimeMs;
        const light = this._lanternPoolLight || (this._lanternPoolLight = {
            id: 'prop-lantern', kind: 'point', color: '#ffd56a', radius: 14,
        });

        for (const src of sources) {
            const p = this.camera.worldToScreen(src.x, src.y);
            if (p.x < -radius || p.y < -radius || p.x > canvas.width + radius || p.y > canvas.height + radius) continue;
            const breath = src.fixture === 'brazier'
                ? fireBreath(motionTimeMs, `village.brazier.${src.tileX}.${src.tileY}`, this.motionScale)
                : 1;
            const stamp = this._getLightGlowStamp(light, radius, nightFactor * spill * breath, atmosphere);
            this._stampPool(ctx, stamp, p.x, p.y);
        }
        // The hearths' smaller, dimmer pools (never breathing: no fire here
        // but the bonfire, which holds its static frame).
        const hearthRadius = Math.max(7, Math.round(10 * zoom));
        const hearthLight = this._hearthPoolLight || (this._hearthPoolLight = {
            id: 'prop-hearth', kind: 'point', color: HEARTH_TONE, radius: 10,
        });
        for (const src of this._hearthLightSources(atmosphere?.lighting)) {
            const p = this.camera.worldToScreen(src.ground.x, src.ground.y);
            if (p.x < -hearthRadius || p.y < -hearthRadius || p.x > canvas.width + hearthRadius || p.y > canvas.height + hearthRadius) continue;
            const stamp = this._getLightGlowStamp(hearthLight, hearthRadius, nightFactor * spill * 0.6, atmosphere);
            this._stampPool(ctx, stamp, p.x, p.y);
        }
    }

    _lanternNightFactor(...args) {
        return worldLightSources._lanternNightFactor.call(this, ...args);
    }

    _lanternGlowSources() {
        return worldLightSources._lanternGlowSources.call(this);
    }

    _shouldUseFastAtmosphere() {
        const cssPixels = this._screenWidth() * this._screenHeight();
        return cssPixels >= FAST_ATMOSPHERE_CSS_PIXELS && (this.camera?.zoom || 1) >= 1.5;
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

    // 5.1 — quarter-size cached multiply overlay for the fast atmosphere path.
    // The radial vignette uses the same formulas as _getAtmosphereVignette in
    // the stamp's own coordinate space, so the stretched blit matches the
    // full-size overlay's shape at a fraction of the blit cost.
    _getFastVignetteStamp(canvas, atmosphere = null) {
        const width = Math.max(1, Math.round(canvas.width / 4));
        const height = Math.max(1, Math.round(canvas.height / 4));
        const cacheKey = `${width}x${height}|${canvasGradeOverlayKey(atmosphere)}`;
        if (this._fastVignetteStamp && this._fastVignetteStampKey === cacheKey) {
            return this._fastVignetteStamp;
        }

        releaseCanvasBackingStore(this._fastVignetteStamp);
        const stamp = document.createElement('canvas');
        stamp.width = width;
        stamp.height = height;
        const stampCtx = stamp.getContext('2d');
        const grade = canvasGradeFor(atmosphere);
        const gradeBase = gradeColorForCanvas(grade.base);
        const gradeEdge = gradeColorForCanvas(grade.edge);
        stampCtx.fillStyle = gradeBase;
        stampCtx.fillRect(0, 0, width, height);
        const vignette = stampCtx.createRadialGradient(
            width * 0.5,
            height * 0.46,
            Math.min(width, height) * 0.18,
            width * 0.5,
            height * 0.5,
            Math.max(width, height) * 0.72,
        );
        addSteppedVignetteStops(vignette, (alpha) => this._withAlpha(gradeEdge, this._quantizedAlpha(alpha)), grade.edgeAlpha);
        stampCtx.fillStyle = vignette;
        stampCtx.fillRect(0, 0, width, height);

        this._fastVignetteStamp = stamp;
        this._fastVignetteStampKey = cacheKey;
        return stamp;
    }

    // E3 — pick the nearest visible lights to the viewport centre (after
    // culling) and stamp them via the shared additive helper. No new cache
    // surfaces; reuses _getLightGlowStamp.
    _drawFastPathLightGlows(ctx, canvas, atmosphere = null, ambientLightSources = null) {
        if (!this.buildingRenderer) return;
        const sources = ambientLightSources || this._ambientLightSources(atmosphere);
        const cx = canvas.width / 2;
        const cy = canvas.height / 2;
        const visible = [];
        for (const light of sources) {
            if (light.kind && !['point', 'spark', 'orbit'].includes(light.kind)) continue;
            const p = this.camera.worldToScreen(light.x, light.y);
            if (p.x < -120 || p.y < -120 || p.x > canvas.width + 120 || p.y > canvas.height + 120) continue;
            visible.push({ light, d2: (p.x - cx) ** 2 + (p.y - cy) ** 2 });
        }
        if (!visible.length) return;
        visible.sort((a, b) => (
            Number(Boolean(b.light.attention)) - Number(Boolean(a.light.attention))
            || (Number(b.light.priority) || 0) - (Number(a.light.priority) || 0)
            || a.d2 - b.d2
        ));
        let protectedCount = 0;
        while (protectedCount < visible.length && visible[protectedCount].light.attention) protectedCount++;
        const nearest = visible.slice(0, Math.max(12, protectedCount)).map(v => v.light);
        const pools = this._beginPoolLayer(ctx, canvas);
        this._drawLightGlowStamps(pools, canvas, atmosphere, nearest);
        this._landPoolLayer(ctx);
    }

    _getLightGlowStamp(light, radius, ...args) {
        return worldLightSources._getLightGlowStamp.call(this, light, radius, ...args);
    }

    _cacheLightGlowStamp(key, stamp, ...args) {
        return worldLightSources._cacheLightGlowStamp.call(this, key, stamp, ...args);
    }

    _getAtmosphereVignette(canvas, atmosphere = null) {
        const dpr = this._screenDpr();
        const cacheKey = `${canvas.width}x${canvas.height}@${dpr}|${canvasGradeOverlayKey(atmosphere)}`;
        if (this.atmosphereVignetteCache && this.atmosphereVignetteCacheKey === cacheKey) {
            return this.atmosphereVignetteCache;
        }

        releaseCanvasBackingStore(this.atmosphereVignetteCache);
        const overlay = document.createElement('canvas');
        overlay.width = Math.max(1, Math.round(canvas.width * dpr));
        overlay.height = Math.max(1, Math.round(canvas.height * dpr));
        const overlayCtx = overlay.getContext('2d');
        overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

        // E1 — the overlay is a brightness *multiplier*, blitted with a
        // `multiply` composite in _drawAtmosphere. Every pixel is an opaque
        // multiplier colour: near-white leaves the scene untouched, darker/warm
        // values grade it. Painting the opaque base first, then a
        // transparent→dark radial, keeps the whole overlay opaque while
        // darkening toward the edges (the vignette).
        const grade = canvasGradeFor(atmosphere);
        const gradeBase = gradeColorForCanvas(grade.base);
        const gradeEdge = gradeColorForCanvas(grade.edge);
        overlayCtx.fillStyle = gradeBase;
        overlayCtx.fillRect(0, 0, canvas.width, canvas.height);

        const vignette = overlayCtx.createRadialGradient(
            canvas.width * 0.5,
            canvas.height * 0.46,
            Math.min(canvas.width, canvas.height) * 0.18,
            canvas.width * 0.5,
            canvas.height * 0.5,
            Math.max(canvas.width, canvas.height) * 0.72,
        );
        addSteppedVignetteStops(vignette, (alpha) => this._withAlpha(gradeEdge, this._quantizedAlpha(alpha)), grade.edgeAlpha);
        overlayCtx.fillStyle = vignette;
        overlayCtx.fillRect(0, 0, canvas.width, canvas.height);

        this.atmosphereVignetteCache = overlay;
        this.atmosphereVignetteCacheKey = cacheKey;
        return overlay;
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
        const volatile = {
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

    _quantizedAlpha(value) {
        return worldLightSources._quantizedAlpha.call(this, value);
    }

    _cacheLightFadeColor(key, value) {
        return worldLightSources._cacheLightFadeColor.call(this, key, value);
    }

    _withAlpha(color, alpha) {
        return worldLightSources._withAlpha.call(this, color, alpha);
    }

    _parseLightColor(color) {
        return worldLightSources._parseLightColor.call(this, color);
    }

    _drawAmbientGroundProps(ctx) {
        return terrainSceneBuild._drawAmbientGroundProps.call(this, ctx);
    }

    _drawPropContactShadow(ctx, x, y, id, tileX, tileY) {
        return terrainSceneBuild._drawPropContactShadow.call(this, ctx, x, y, id, tileX, tileY);
    }

}
