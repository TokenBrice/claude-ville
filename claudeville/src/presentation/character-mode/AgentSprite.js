import {
    agentLayerRecords, bodyWithHead, canvasPoseCell, avatarIdleCell, headLayer, headPose, layerRecord,
    modelLayerSheet,
} from './AgentLayerRecords.js';
import { resolveObservation } from '../../domain/services/ObservationCertainty.js';
import { drawEventShape } from '../shared/EventShapes.js';
import { isWaitingOnCrew, TurnState } from '../../domain/services/StatusResolver.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { modelBehaviorProfile, moodBehaviorMultiplier } from '../../domain/value-objects/AgentMood.js';
import { THEME, STATUS_VISUALS, PROVIDER_HUES, WORLD_BODY_FONT_11, WORLD_DISPLAY_FONT_8 } from '../../config/theme.js';
import { ART_RAMPS } from '../../config/artPalette.js';
import { packGeometryPixels } from './gpu/GpuSceneBuilder.js';
import { agentSignature, drawAgentSignature, defaultSpriteIdForProvider, getModelVisualIdentity, providerPaletteKey } from '../shared/ModelVisualIdentity.js';
import { agentTrimAccent, harnessAccent } from '../shared/TeamColor.js';
import { SpriteSheet, resolveActionFrame, WALK_FRAMES, IDLE_FRAMES, DIRECTIONS, DEFAULT_CELL } from './SpriteSheet.js';
import { getActiveMarkGovernor, MarkTier, stillWorkState, formatComposingSliver } from './MarkGovernor.js';
import { RITUAL_GESTURE_PERIOD_MS, SCENIC_POINT_POSTURE, ritualPhaseOffset } from './RitualConductor.js';
import {
    drawForgeContact,
    drawWorkDownbeat,
    resolveWorkDownbeatStrip,
    ritualOverlayIdForProvider,
    RITUAL_FX_ID_PREFIX,
} from './WorkDownbeats.js';
import { pulseAlpha, pulseBand01Frame } from './PulsePolicy.js';
import { drawToolGlyphBadge, PLAN_MODE_GLYPH, PLAN_MODE_GLYPH_COLOR, TOOL_GLYPH_COLOR, toolGlyphKey } from './ToolGlyphBadge.js';
import { elbowLeaderFills, isAttentionStatus } from './AttentionPlates.js';
import {
    THOUGHT_CHAR_ADVANCE,
    THOUGHT_CHIP,
    THOUGHT_CLOCK_WIDTH,
    THOUGHT_COUNT_GAP,
    THOUGHT_HEAD,
    THOUGHT_HISTORY,
    THOUGHT_HISTORY_LIMIT,
    THOUGHT_LEADER_TIP,
    THOUGHT_PAINT,
    THOUGHT_STACK_STEP,
    createThoughtColumn,
    layoutThoughtColumn,
    needsConfidenceMark,
    speakerTagFor,
    thoughtFittedText,
    thoughtLateralShift,
    thoughtLeader,
} from './ThoughtColumn.js';
import { repoProfile } from '../shared/RepoColor.js';
import {
    IDENTITY_LABEL,
    LABEL_INK,
    WALNUT,
    drawOutlinedMotif,
    fitLabelText,
    identityLabelTop,
    measureLabelText,
    paintOutlinedText,
    paintThoughtPlate,
    snapScreenOrigin,
} from './WorldLabelKit.js';
import { agentPaletteVariant, sourceGeneration, resolveHeadAccessory, snowCapTexels } from './Compositor.js';
import { fillPixelEllipse } from './PixelShapes.js';
import {
    actionNeededRingColor,
    drawSelectionChevron,
    groundMarkDepth,
    resolveGroundMarks,
    routineStatusGate,
    selectionChevronClearance,
} from './AgentGroundMarks.js';
import { DISTRESS_LIMITED, IMPOSTOR_BOX, WORK_STRIP_GROUPS, holdsWorkPose, bodyPlacement, bodyPlacementMoving, clearBodyFrame, drawAtScreenPosition, releaseXraySilhouetteCache, validSpriteSource } from './AgentDrawPhases.js';
import { AgentBehaviorState } from './AgentBehaviorState.js';
import { classifyTool } from '../../domain/services/ToolIdentity.js';
import { dialogueSourceLabel } from '../../config/dialogue.js';
import { tileToWorld, worldTileX, worldTileY } from './Projection.js';
import {
    registerRendererResourceEstimateProvider,
    releaseCanvasBackingStore,
} from './CanvasBudget.js';
import { AgentAction, isPlanMode, resolveAgentAction } from './ActionVocabulary.js';
import { AgentGpuOverlayRenderer, departedTableau } from './AgentGpuOverlayRenderer.js';
import { codexPoseGripped } from './CodexWeaponPose.js';
import { CODEX_WEAPON_ASSETS, CodexEquipmentRenderer, codexEquipmentCache, equipmentRecordBuilder } from './CodexEquipmentRenderer.js';
import { snapBodyPx } from './MotionClock.js';
import { gradeTone } from './EffectStamps.js';
import { atWorkstation, drawRequest } from './GuildGestures.js';
import { CANDLE_OFFSET, FALLBACK_SEAT_DROP, queueCandleStamp, seatLineOffset, seatStoneStamps, tankardLift, tankardSipStep, tankardStamp } from './RestSeats.js';
import { materialClassId } from './MaterialRegistry.js';
import { LANTERN_SET_DOWN, carriedLanternStamp } from './CarriedLantern.js';
import { NEON_PRISM_GAP, NEON_PRISM_ID_PREFIX, neonEffortPrismStamp, neonPrismApex, neonPrismHoverLift } from './NeonEffortPrism.js';
import {
    COS_CROWN_GAP, COS_CROWN_ID_PREFIX, COS_UPDRAFT_ID_PREFIX, COS_WINGS_ID_PREFIX, GLOBAL_COS_LEVITATION_BASE_PX,
    clearChiefOfStaffRegaliaCache, cosCrownStamp, cosRegaliaHoverLift, cosUpdraftFrame, cosUpdraftStamp,
    cosWingsOrigin, cosWingsStamp, normalizeChiefOfStaffScope,
} from './ChiefOfStaffRegalia.js';
import {
    CLAUDE_HALO_ID_PREFIX,
    claudeEffortHaloStamp,
    claudeHaloHeadCenterY,
    claudeHaloHoverLift,
    isClaudeWizardIdentity,
} from './ClaudeEffortHalo.js';
import {
    PROVIDER_REGALIA_ID_PREFIX,
    behindHeadEffortOrigin,
    effortHeadOffsetX,
    providerEffortRegaliaFamily,
    providerEffortRegaliaHeadCenterY,
    providerEffortRegaliaHoverLift,
    providerEffortRegaliaStamp,
} from './ProviderEffortRegalia.js';
import {
    ARTIFACT_MIN_ZOOM,
    ARTIFACT_SIZE,
    artifactSetDownRect,
    artifactWalkingRect,
    carriedArtifactStamp,
    reportCairnRect,
    reportCairnStamp,
    shouldSuppressToolGlyphForArtifact,
    workflowRibbonStamp,
} from './CarriedArtifact.js';
import { waitAgeTier, waitAnchor } from '../../domain/services/SignalLedger.js';
import { routineHash } from './CrowdRoutine.js';
import { postcardFrame } from './Postcard.js';
import { AgentMotionController, GROUND_SIT_SEAT_DY, DISTRESS_ERRORED, IDLE_FRAME_TICK_MS, RUN_STRIP_GROUP, demandActionStrip } from './AgentMotionController.js';
import {
    ACTIVE_PROFILE_REFS,
    BODY_MARK_ALPHA_MIN,
    GPU_AGENT_CHANNEL_ATLAS_RECORDS,
    IMPOSTOR_HALF_WIDTHS,
    IMPOSTOR_OUTLINE,
    IMPOSTOR_TOP,
    XRAY_PALETTES,
    authoredEmissionSource,
    bodyMarkPixels,
    cacheWeatherCell,
    cellOpaqueRowRuns,
    clearOverlayStampCache,
    drawOverlayStamp,
    drawXraySilhouetteAtScreenPosition,
    evictUnpinnedAgentCaches,
    facingGeometry,
    fallbackCellContentBounds,
    footAnchorRow,
    getBudgetImpostorPoseCell,
    getXraySilhouetteCanvas,
    measureCellContentBounds,
    measureCellRowRuns,
    memoizedToolClassification,
    packedGeometrySource,
    prepareProcessedSpriteCanvas,
    recountSharedAgentCachePixels,
    releaseProfileOwnership,
    releaseSharedAgentCaches,
    sharedAgentCacheStats,
    sheetMetadataEntry,
    syncProfileOwnership,
    touchWeatherCell,
    weatherCellKey,
} from './AgentRenderCaches.js';
import { installDelegateMethods } from './installDelegateMethods.js';

export { QUAY_PLACES } from './AgentMotionController.js';
export { CODEX_WEAPON_ASSETS };
export { BODY_MARK_ALPHA_MIN, cellOpaqueRowRuns, bodyMarkPixels };

function agentVisualIdentity(agent) {
    return getModelVisualIdentity(agent?.model, agent?.effort, agent?.provider, agent?.id, {
        chiefOfStaffScope: agent?.chiefOfStaffScope,
    });
}

function usesSovereignLivery(chiefOfStaffScope, identity) {
    return normalizeChiefOfStaffScope(chiefOfStaffScope) === 'global' && identity?.modelClass === 'neon';
}

// The simulator's review lineup holds its authored tiles through the gate
// queue and automatic visit routing. Live sprites keep their motion delegate.
function holdLineupPose(particleSystem, dt) {
    const pose = this.agent.simLineupPose;
    if (!pose || this.leaving || this.agent.isDeparted) {
        delete this.update;
        return this.update(particleSystem, dt);
    }
    // The selected example must retain its ring even when the camera opens
    // on the whole formation and clears the normal follow selection.
    if (pose.selected) this.selected = true;
    if (this._lineupPose !== pose || this.moving || this.isArrivalPending()) {
        this._releaseVisitReservation();
        this.setArrivalState('visible');
        this.setTilePosition(pose.tileX, pose.tileY);
        this._straightWalk = false;
        this.animState = 'idle';
        this.direction = pose.direction;
        this.frame = 0;
        this._lineupPose = pose;
    }
}

// The stagger is per identity. Heat and strain only change its modulus.
function moteSeeds(sprite) {
    const id = sprite.agent?.id || '';
    if (sprite._moteSeeds?.id === id) return sprite._moteSeeds;
    return sprite._moteSeeds = {
        id,
        moodMote: Math.abs(sprite._hash(`${id}:mood-mote`)),
        strainSweat: Math.abs(sprite._hash(`${id}:strain-sweat`)),
        tokenFlow: Math.abs(sprite._hash(`${id}:token-flow`)),
    };
}

// A resolved action owns its hands. Only the three contact strips invite a
// ritual beat. In particular a read cell already contains the turning book.
function visibleToolRitual(sprite, geometry) {
    const ritual = sprite._toolRitual;
    if (!ritual?.pose || geometry?.lod || sprite.moving || sprite.chatting || departedTableau(sprite)
        || sprite.agent?.status === AgentStatus.WAITING_ON_USER || geometry?.markPose?.inspecting
        || sprite.observation?.state === 'stale' || (ritual.agentId && ritual.agentId !== sprite.agent?.id)) return null;
    const cell = sprite._poseCell;
    if (cell?.source === 'strip' && !WORK_STRIP_GROUPS.has(cell.group)) return null;
    return ritual;
}

// 7.1 — a stone seat drawn under its sitter lights as masonry, not as cloth.
const SEAT_STONE_MATERIAL = materialClassId('stone');
// NL-4 — the carried lantern's record shades as fire (no key response).
const LANTERN_MATERIAL = materialClassId('fire');
// Neon's floating effort prism shades as glass-rune alongside its body.
const NEON_PRISM_MATERIAL = materialClassId('glass-rune');
// Claude wizards' behind-head arcane effort halo shares glass-rune shading.
const CLAUDE_HALO_MATERIAL = materialClassId('glass-rune');
// The updraft rises from Layer 0 behind the wings on Layer 1. The prism and crown share Layer 3.
const EFFORT_MARK_GPU_SPECS = Object.freeze({
    cosUpdraft: Object.freeze({
        field: '_cosUpdraftGpuRecord',
        slot: 'cos-updraft',
        prefix: COS_UPDRAFT_ID_PREFIX,
        elevation: 0.38,
        writesDepth: false,
        material: NEON_PRISM_MATERIAL,
    }),
    cosWings: Object.freeze({
        field: '_cosWingsGpuRecord',
        slot: 'cos-wings',
        prefix: COS_WINGS_ID_PREFIX,
        elevation: 0.50,
        writesDepth: false,
        material: NEON_PRISM_MATERIAL,
    }),
    cosCrown: Object.freeze({
        field: '_cosCrownGpuRecord',
        slot: 'cos-crown',
        prefix: COS_CROWN_ID_PREFIX,
        elevation: 0.56,
        writesDepth: undefined,
        material: NEON_PRISM_MATERIAL,
    }),
    prism: Object.freeze({
        field: '_neonPrismGpuRecord',
        slot: 'prism',
        prefix: NEON_PRISM_ID_PREFIX,
        elevation: 0.56,
        writesDepth: undefined,
        material: NEON_PRISM_MATERIAL,
    }),
    halo: Object.freeze({
        field: '_claudeHaloGpuRecord',
        slot: 'halo',
        prefix: CLAUDE_HALO_ID_PREFIX,
        elevation: 0.5,
        writesDepth: false,
        material: CLAUDE_HALO_MATERIAL,
    }),
    regalia: Object.freeze({
        field: '_providerRegaliaGpuRecord',
        slot: 'regalia',
        prefix: PROVIDER_REGALIA_ID_PREFIX,
        elevation: 0.5,
        writesDepth: false,
        material: null,
    }),
});

function canLayoutEffortMark(sprite, dx, dy, bounds) {
    return !departedTableau(sprite)
        && !sprite.isArrivalPending?.()
        && Boolean(bounds)
        && Number.isFinite(dx)
        && Number.isFinite(dy);
}

function effortMarkRecord(sprite, mark, spec) {
    const source = mark?.source || mark?.stamp;
    const body = sprite._gpuFrameRecord;
    if (!source || !body) return null;
    let record = sprite[spec.field];
    if (!record) {
        record = {
            sx: 0, sy: 0, elevation: spec.elevation, occluder: 0, emissive: 0, emissiveGate: 1, ownerSlot: 0,
            materialSource: null, occluderSource: null, sourceKind: 'individual',
        };
        if (spec.writesDepth === false) record.writesDepth = false;
        if (spec.material !== null) record.material = spec.material;
        sprite[spec.field] = record;
    }
    record.id = record.stableKey = markRecordId(sprite, spec.slot, spec.prefix);
    if (spec.material === null) record.material = materialClassId(mark.materialName || 'glass-rune');
    const textureKey = mark.key || source.__cvPrismKey || source.__cvHaloKey;
    if (record.source !== source || record.textureKey !== textureKey) {
        record.source = source;
        record.textureKey = textureKey;
        record.sidecarKey = `${textureKey}:channels`;
        record.textureRevision = record.sidecarRevision = textureKey;
        record.sourceWidth = mark.width ?? source.width;
        record.sourceHeight = mark.height ?? source.height;
        record.sw = record.width = record.sourceWidth;
        record.sh = record.height = record.sourceHeight;
    }
    record.emissiveSource = mark.emissive !== undefined ? (mark.emissive || null) : (source.__cvEmissive || null);
    record.x = mark.x;
    record.y = mark.y;
    record.alpha = body.alpha;
    record.shadeExempt = body.shadeExempt;
    return record;
}

// Plan 2.1 (C3): villagers draw at exactly one world texel per authored pixel,
// the same density as buildings, trees and tiles. Hit bounds come from the
// body actually drawn (`_bodyBox`); these are only the pre-first-draw default,
// sized to a median 1:1 body (~56 px tall, ~34 px wide).
const DEFAULT_BODY_BOX = Object.freeze({ left: -17, right: 17, top: -58, bottom: 3 });
const HIT_PAD = 3;
// Only a resident body without a layer profile samples a strip's own companions.
const STRIP_WITH_COMPANIONS = Object.freeze({ companions: true });
// S12 — the model signature clasp is a detail mark (z >= 3 or selected).
const SIGNATURE_MIN_ZOOM = 3;

// AP-2 — how long a chat may stay one-sided (the partner never pointed back)
// before the cleanup pass ends it and the body resumes its route.
export const ONE_SIDED_CHAT_GRACE_MS = 8000;
// Cap on mutual chats driven by an unchanged static messaging tool call so a
// lingering SendMessage snapshot cannot pin two villagers indefinitely.
export const MUTUAL_CHAT_MAX_MS = 12000;
export { effortHeadOffsetX as providerRegaliaHeadOffsetX };

// V7 — the foot anchor of a body whose sheet is not ready yet.
const FALLBACK_FOOT_ANCHOR = Object.freeze({ cx2: DEFAULT_CELL - 1, maxY: DEFAULT_CELL - 18 });
// The Tavern patron's tankard at rest: its near edge `x` texels out from the
// body's centre on the facing side, its foot `y` texels above the seat line.
const TANKARD_HOLD = Object.freeze({ x: 3, y: 9 });
// AG-4 — a patron's wait on the shared 1/5/15-min ladder (SignalLedger
// `waitAgeTier`): from PATRON_SET_DOWN_TIER (5 min) the patron rests its tankard
// at its side between sips, `x` texels out and its foot
// `y` above the seat line: on the trestle table's top at a beer-garden seat,
// on the floor beside a bar stool. From PATRON_SLUMP_TIER (15 min) the seated
// body also slumps PATRON_SLUMP_TEXELS lower behind its seat. Held steps,
// never a tween, so reduced motion shows the same.
const TANKARD_SET_DOWN = Object.freeze({
    tavern: Object.freeze({ x: 9, y: 10 }),
    stool: Object.freeze({ x: 6, y: -3 }),
});
const PATRON_SET_DOWN_TIER = 2;
const GROUND_SIT_FALLBACK_DROP = 8;
// The rate-limited frost tint: the body's own silhouette in cold slate, laid
// over it at this alpha (`_getFrozenTintCell`), on every backend (VQ-9).
const FROZEN_TINT_ALPHA = 0.38;
// EF-6 — snow on the still: how long a body stands still in lying snow before
// its hat and shoulders hold a course of it, from which zoom that course
// shows, and how it lights on the resident path (matte as cloth, so it never
// wears the sheen of plate).
const SNOW_STILL_MS = 6 * 60 * 1000;
const SNOW_CAP_MIN_ZOOM = 2;
const SNOW_CAP_MATERIAL = materialClassId('fabric');
const LONG_DIRECTION_NAMES = Object.freeze({
    s: 'south', se: 'south-east', e: 'east', ne: 'north-east', n: 'north', nw: 'north-west', w: 'west', sw: 'south-west',
});
const THINK_PULSE_FRAME_SCALE = 20;
const THINK_DOT_PHASE_FRAMES = 60;
// Status visuals, mood tones, and model-tier crests now live in theme.js (#1
// House Palette) so World and Dashboard share one color authority.
// 2.5 — how long the parent holds its static receive mark after a child's
// return lands. Bounded to the lifecycle cue window; no pulse is allocated, so
// reduced motion shows the identical held mark.
const RECEIVE_BEAT_MS = 1400;
// The rain glaze over the shoulders (a darkening of the cloth, not paint).
const RAIN_SHOULDER_ALPHA = 0.34;
// Freezing breath: two held steps of a short puff per seeded cycle.
const BREATH_CYCLE_MS = 3200;
const BREATH_PUFF_MS = 520;

function rectsOverlap(a, b) {
    return Boolean(a && b) && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

const PROVIDER_TRIM = Object.freeze(Object.fromEntries(
    Object.entries(PROVIDER_HUES).map(([key, hue]) => [key, hue.trim]),
));
const PROVIDER_BADGE_COLORS = Object.freeze(Object.fromEntries(
    Object.entries(PROVIDER_HUES).map(([key, hue]) => [key, hue.badge]),
));
// Context-window pressure ring thresholds, highest first. No ring below 0.75.
const CONTEXT_PRESSURE_LEVELS = Object.freeze([
    { threshold: 0.95, color: THEME.error, glow: 'rgba(239, 68, 68, 0.30)', pulseRate: 3.4 },
    { threshold: 0.85, color: THEME.waiting, glow: 'rgba(223, 140, 63, 0.24)', pulseRate: 2.4 },
    { threshold: 0.75, color: '#f2d36b', glow: 'rgba(242, 211, 107, 0.20)', pulseRate: 1.6 },
]);
const MAX_VISIBLE_FAMILIAR_MOTES = 3;
const ACTION_TRAIL_LIMIT = 2;
const DIALOGUE_BUBBLE_DISPLAY_MS = 10_000;
const ACTIVITY_BUBBLE_TTL_MS = 12000;
const ACTION_TRAIL_TTL_MS = ACTIVITY_BUBBLE_TTL_MS;
// Trail entries are capped upstream: adapters bound dialogue text and the
// renderer truncates by measured pixel width, so there is no character cap
// here. A second cap would silently re-introduce the mid-word truncation this
// rework removed.
// Provenance badge hues, keyed by dialogue kind. Only model-authored text gets
// a badge; harness status labels stay unbadged so the absence of a dot is
// itself information. Long-form reasoning ('thinking') is deliberately muted
// because it renders as a chip, not a quote.
const DIALOGUE_BADGE_COLORS = Object.freeze({
    intent: '#8ce99a',
    plan: '#8cd9ff',
    thinking: '#b3a6d9',
    assistant: '#ffd87a',
});

// The per-body record id of one mark, built once per agent.
function markRecordId(sprite, slot, prefix, suffix = '') {
    const agentId = sprite.agent?.id;
    let ids = sprite._markRecordIds;
    if (!ids || ids.agentId !== agentId) ids = sprite._markRecordIds = { agentId };
    return ids[slot] || (ids[slot] = `${prefix}${agentId}${suffix}`);
}

// The fields a stamp decides. Stamps are immutable, so a record that still
// shows the same one keeps them.
function stampRecord(record, stamp, prefix, key) {
    if (record.source === stamp) return;
    record.textureKey = prefix + key;
    record.source = stamp;
    record.sourceWidth = stamp.width;
    record.sourceHeight = stamp.height;
    record.sw = record.width = stamp.width;
    record.sh = record.height = stamp.height;
}

// Most slots hold one record or none; only a real pair takes an array.
function layerPair(first, second) {
    return first && second ? [first, second] : (first || second);
}

function sharedResourceEstimateLeaves() {
    const stats = AgentSprite.sharedCacheStats();
    return {
        cpuDerived: [{
            key: 'agent-sprite:shared-and-private-derived',
            estimateBytes: stats.cpuDerivedEstimateBytes,
        }],
    };
}

registerRendererResourceEstimateProvider(sharedResourceEstimateLeaves);
// W3.1 — the thought leader paints through one module-level fill so the
// per-frame elbow allocates no closure (AttentionPlates.elbowLeaderFills).
const THOUGHT_LEADER_SCRATCH = { x: 0, tailX: 0, fromY: 0, toY: 0 };
let leaderCtx = null;
function fillLeaderRect(ink, left, top, width, height) {
    leaderCtx.fillStyle = ink;
    leaderCtx.fillRect(left, top, width, height);
}

export class AgentSprite {
    static sharedCacheStats() {
        return sharedAgentCacheStats(codexEquipmentCache);
    }

    static evictUnpinnedSharedCaches(options) {
        return evictUnpinnedAgentCaches(codexEquipmentCache, options);
    }

    static _recountSharedCachePixels() {
        recountSharedAgentCachePixels(codexEquipmentCache);
    }

    static releaseSharedCaches() {
        releaseSharedAgentCaches(codexEquipmentCache);
        clearChiefOfStaffRegaliaCache();
    }

    constructor(agent, {
        pathfinder = null,
        bridgeTiles = null,
        assets = null,
        compositor = null,
        getIntentForAgent = null,
        getBuilding = null,
        getBridgeLift = null,
        allocateVisitTile = null,
        releaseVisitReservation = null,
        renewVisitReservation = null,
        getAmbientDestination = null,
        getDayHour = null,
        hasLiveSubagents = null,
        getBlockedChild = null,
        getRoadTiles = null,
        getRoutingContext = null,
        getTileType = null,
        motionClock = null,
        getSpeakerTag = null,
        getSnowBucket = null,
        onArrive = null,
        onCelebrationArrived = null,
        isPointWalkable = null,
        chatPositionCost = null,
        // VB-15 — the renderer places a new body itself (the gate or Portal
        // arrival), which drops any route picked here; it picks from there.
        deferInitialTarget = false,
    } = {}) {
        this.agent = agent;
        this.observation = resolveObservation(agent, Date.now());
        this.x = 0;
        this.y = 0;
        this.targetX = 0;
        this.targetY = 0;
        this.moving = false;
        this.walkFrame = 0;
        this.waitTimer = 0;
        this.selected = false;
        this._resourceOwnerKey = Symbol(String(agent?.id || 'agent'));
        this._ownedProfileKey = '';
        // 3.7 — hover affordance. The renderer's mousemove pass sets this via
        // setHovered(); draw() then shows a static trim ring + the name pill.
        this.hovered = false;
        // 3.1 — per-agent animation phase seeded from the agent id, so a crowd
        // no longer breathes, bobs, and pulses as one organism. Offsets are
        // deterministic; under reduced motion the frame pins to 0 as before.
        const animSeed = Math.abs(this._hash(`${agent?.id ?? ''}:anim`));
        this._idlePhaseFrames = animSeed % IDLE_FRAMES;
        this._idlePhaseTimerMs = (animSeed >>> 2) % IDLE_FRAME_TICK_MS;
        this.statusAnim = ((animSeed >>> 3) % 628) / 100;
        // 2.4 — the fidget stream is seeded from the same id hash, so an
        // agent's small idle nudges repeat run to run instead of drawing from
        // Math.random(). No bit from this stream ever becomes mood or rank.
        this._fidgetSeed = (animSeed ^ 0x9e3779b9) >>> 0 || 1;
        // 2.4 — bounded personal signature, resolved with the draw profile.
        this._signature = null;
        this._signatureFamily = '';
        // 2.2 — the body cell drawn last frame, published read-only for
        // consumers that mirror this body elsewhere (building aperture).
        this._poseCell = null;
        this._sealedSlipUntil = 0;
        this._lastWaitReason = null;
        this.motionScale = (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) ? 0 : 1;
        // R2-06 — immutable profile resolved only when agent telemetry changes;
        // update/draw hot paths read scalars and never allocate tier state.
        this._modelBehavior = modelBehaviorProfile(agent?.model, agent?.effort);
        this.lightingState = null;
        // The GPU-resident World path consumes a stable base-sprite record
        // after the Canvas draw has resolved identity, frame, bounds and pixel
        // snapping. Canvas remains authoritative for hit testing and fallback.
        this.gpuWorldEnabled = false;
        this._gpuFrameRecord = null;
        this._layerProfile = null;
        this._layerFrame = null;
        this.gpuOverlayRenderer = new AgentGpuOverlayRenderer(this);
        this._lastBuildingType = null;
        this._lastIntentId = null;
        this._lastTargetTile = null;
        this._lastReservationId = null;
        this._lastVisitSlotId = null;
        this._lastVisitFacingPoint = null;
        this._lastVisitMeta = null;
        this._lastIntentSnapshot = null;
        this._intentStableUntil = 0;
        this._blockedIntentId = null;
        this._blockedIntentRetryAfter = 0;
        this._lastReservationRenewedAt = 0;
        this._targetReachable = true;
        this._lastBlockedRecovery = null;
        this.behavior = new AgentBehaviorState();
        this._targetCycle = 0;
        this.nameTagSlot = 0;
        // Thought placement, committed per frame by
        // IsometricRenderer._assignAgentBubbleSlots (W3.1–W3.4): the candidate
        // slot (null = no thought this frame) and signed lateral step in half
        // column widths; an occluded column sits over a roof crown at
        // bubbleBaseY with its leader landing bubbleAnchorDy screen px below.
        this.bubbleSlot = null;
        this.bubbleLateral = 0;
        this.bubbleClampX = 0;
        this.bubbleOccluded = false;
        this.bubbleBaseY = 0;
        this.bubbleAnchorDy = 0;
        // 3.8 — identical-bubble merge (renderer groups cluster-mates sharing
        // the same head text): the representative carries bubbleMergedCount>1
        // and draws a ×N chip; members point at it via bubbleMergedInto and
        // skip their own bubble. Defaults: unmerged.
        this.bubbleMergedCount = 1;
        this.bubbleMergedInto = null;
        // #14 — set true by IsometricRenderer when this agent's name pill is
        // folded into its building's status-tally chip at low zoom.
        this.foldedIntoBuilding = false;
        // 4.8 — earned biography nickname ("the Shipwright"), pushed by the
        // renderer from AgentBiographyService; rendered as a name-tag suffix.
        this.nickname = null;
        this.labelAlpha = 1;
        this.plateOffFrame = false;
        this.gpuActionOverlay = false;
        // #28 — handoff acknowledgement bob. A child agent gives a short upward
        // dip when a parent's handoff baton lands on it. Null means inactive
        // since the motion clock can start at zero.
        this._handoffAckStart = null;
        this.teamPlazaPreference = false;
        this._arrivalState = 'visible';

        // Chat system
        this.chatPartner = null;     // Chat partner AgentSprite
        this.chatting = false;       // chatting flag
        this.chatTimer = 0;          // chat animation timer
        this.chatBubbleAnim = 0;     // speech bubble animation
        this.chatSinceMs = null;     // AP-2 — when this chat began (one-sided grace)

        // Active pose-bearing tool ritual record from RitualConductor (per
        // building work gesture: hammer / page / pick / scroll / …), synced by
        // the renderer per frame. Its 6.6 work beat is a pure function of the
        // ritual and the clock (WorkDownbeats), so no per-sprite beat state.
        this._toolRitual = null;
        // #13 — last mood-mote cadence cycle a fret/sparkle was emitted on, so
        // each distressed/proud beat fires a single mote (never under reduced
        // motion, never while moving — the static posture carries the cue then).
        this._moodMoteBeat = -1;
        // #36 — last cadence cycle a context-strain sweat bead was emitted on, so
        // each beat fires a single drop above 0.85 pressure (never under reduced
        // motion / while moving — the static arc + chip carry the cue then).
        this._strainSweatBeat = -1;
        // #34 — token-flow motes. While WORKING, tiny archive/beacon motes rise
        // off the villager and drift toward its bound building, density set by
        // recent token burn (the same total LandmarkActivity._observeTokens
        // tracks). `_tokenFlowTotal` is the last observed token total, `_tokenFlowBurn`
        // a decaying burn accumulator, and `_tokenFlowBeat` the last cadence cycle
        // a mote fired. Reduced motion never emits — token life stays invisible.
        this._tokenFlowTotal = null;
        this._tokenFlowBurn = 0;
        this._tokenFlowBeat = -1;

        this._lastStatus = agent?.status || null;
        this._completedAtMs = 0;
        this._departedResting = false;
        // #40 — error-distress story. While ERRORED/RATE_LIMITED the villager
        // storms the Pharos with a head-down distressed gait; on recovery it
        // straightens and sheds one relief spark. `_stormingLast` tracks the
        // prior storm state so the recovery beat fires exactly once.
        this._stormingLast = this._isStorming();
        this._reliefSparkAt = 0;

        const screen = tileToWorld(agent.position);
        this.x = screen.x;
        this.y = screen.y;

        this.pathfinder = pathfinder;
        this.bridgeTiles = bridgeTiles;
        this.getIntentForAgent = typeof getIntentForAgent === 'function' ? getIntentForAgent : null;
        this.getBuilding = typeof getBuilding === 'function' ? getBuilding : null;
        this.getBridgeLift = typeof getBridgeLift === 'function' ? getBridgeLift : null;
        this.allocateVisitTile = typeof allocateVisitTile === 'function' ? allocateVisitTile : null;
        this.releaseVisitReservation = typeof releaseVisitReservation === 'function' ? releaseVisitReservation : null;
        this.renewVisitReservation = typeof renewVisitReservation === 'function' ? renewVisitReservation : null;
        this.getAmbientDestination = typeof getAmbientDestination === 'function' ? getAmbientDestination : null;
        // W4.9 — the atmosphere clock's local hour (DayRoutine's one input).
        this.getDayHour = typeof getDayHour === 'function' ? getDayHour : null;
        // Whether this agent's subagents still run (_waitsForPint).
        this.hasLiveSubagents = typeof hasLiveSubagents === 'function' ? hasLiveSubagents : null;
        // AG-5 — this lead's first live child observed waiting on the
        // operator or errored (its sprite), else null (_risenForChild).
        this.getBlockedChild = typeof getBlockedChild === 'function' ? getBlockedChild : null;
        // EF-4 — the renderer's roster-aware speaker tag for a name.
        this.getSpeakerTag = typeof getSpeakerTag === 'function' ? getSpeakerTag : null;
        // EF-6 — the village's C-W2 snow bucket (0 bare, 1–4 lying snow).
        this.getSnowBucket = typeof getSnowBucket === 'function' ? getSnowBucket : null;
        this.onArrive = typeof onArrive === 'function' ? onArrive : null;
        this.onCelebrationArrived = typeof onCelebrationArrived === 'function' ? onCelebrationArrived : null;
        this._pendingCelebration = null;
        this._celebrationUntil = 0;
        this._seenRejectedPushIds = new Set();
        this._pendingPushRecoil = null;
        this._pushRecoilUntil = 0;
        this._petitionerGlanceCooldownMs = null;
        this._petitionerGlanceActiveMs = 0;
        this._petitionerBaseFacing = null;
        // Continuous clearance check shared with IsometricRenderer (footprint pad,
        // walk exclusions, village masonry and coast signed-distance curve).
        this.chatPositionCost = chatPositionCost;
        this.isPointWalkable = typeof isPointWalkable === 'function' ? isPointWalkable : null;
        this._stillSince = null;
        this._risenFacing = false;
        this._subagentWait = null;
        // W4.3 / W4.4 / W4.8 — the living-crowd routine (_advanceCrowdRoutine).
        this._crowd = {
            status: null,
            phase: null,
            place: null,
            cycle: 0,
            sitSince: null,
            until: 0,
            legStartedAt: 0,
            arrivedAt: null,
            intentSeenAt: 0,
            cooldownUntil: 0,
            shelterRetryAt: 0,
            recentScenic: [],
        };
        // Motion controller state (declared upfront for monomorphic hidden class)
        this.leaving = false;
        this.visitRole = null;
        this.nightPhase = false;
        this._placeKey = null;
        this._placeRetryAt = 0;
        this._restSeat = null;
        this._restBuilding = null;
        this._standRefreshAt = 0;
        this._queueRefreshAt = 0;
        this._lineAdvance = null;
        this._squadGlance = null;
        this._stillWorkPose = null;
        this._stillWorkStation = null;
        this._stillWorkTarget = null;
        this._stillWorkRefusedKey = null;
        this._stillWorkRunBoostUntil = 0;
        this._chatApproachRoute = false;
        this._chatStartMsgKey = null;
        this._straightWalk = false;
        this._fanTarget = null;
        this._crossingTileMap = null;
        this._crossingTilesFor = null;
        this._routeLaneMap = null;
        this._routePlazaTiles = null;
        this._routeBridgeMap = null;
        this._routeBridgeIds = null;
        this._followGap = null;
        this._followYield = null;
        this._followYieldMs = 0;
        this._followKnotMs = 0;
        this._driftFailures = 0;
        this._lastDriftRerouteAt = null;
        this._steeredScratch = null;
        this._preStepFrame = 0;
        this._preStepDistance = 0;
        this._preStepPhase = 0;
        this._running = false;
        this._runEntryPx = 0;
        this._fidgetActiveMs = 0;
        this._fidgetCooldownMs = null;
        this._anchorReinforceMs = null;
        this._stopLookActiveMs = 0;
        this._stopLookCooldownMs = null;
        this._stillX = null;
        this._stillY = null;
        this._motionTimeMs = null;
        this._weather = null;
        this._weatherDate = null;
        this._depthSortY = null;
        this._drawBaseY = null;
        this._workStripMemo = null;
        this.getRoadTiles = typeof getRoadTiles === 'function' ? getRoadTiles : null;
        this.getRoutingContext = typeof getRoutingContext === 'function' ? getRoutingContext : null;
        // #42 — renderer-supplied tile-class lookup (dirt/cobble/grass/shallow/
        // deep) used to key terrain-aware footfall particles to the ground under
        // each stride.
        this.getTileType = typeof getTileType === 'function' ? getTileType : null;
        // V7 — the renderer's one motion clock: travel reads its display-
        // latched stride dt (`strideDtMs`) so host jitter never splits a hold.
        this._motionClock = motionClock && typeof motionClock === 'object' ? motionClock : null;
        this.waypoints = [];
        this._lastPathTileKey = null;
        this._pathAgeFrames = 0;

        // Guard: agents spawn from a broad random band that can overlap rivers.
        // Snap to dry walkable ground before the first target is assigned.
        this._snapToNearestWalkable();

        // Sprite rendering fields
        this.assets = assets;
        this.compositor = compositor;
        this.direction = 0;          // 0..7 index into DIRECTIONS
        this.animState = 'idle';
        // 3.1 — idle breathing starts on the agent's seeded phase, not frame 0.
        this.frame = this._idlePhaseFrames;
        this.frameTimer = this._idlePhaseTimerMs;
        this._strideDistance = 0;
        // V7 — gait state: the rung this update walked at, the stride phase
        // (and whether a new rung or short step needs it re-taken), whether
        // the legs are mid-stride (false after any stop, so leaving rest plays
        // the start beat), and the two beat timers.
        this._gaitSpeed = 0;
        this._stridePhase = 0;
        this._stridePhaseStale = true;
        this._strideShortStep = 0;
        this._strideActive = false;
        // V7 — where this refresh's step began (NaN when the body did not
        // step) and how far it went: renderer steering keeps that length
        // (`steeredPosition`), so every walk frame covers 4.5 px of travel.
        this._stepStartX = NaN;
        this._stepStartY = NaN;
        this._stepLength = 0;
        this._startBeatMs = 0;
        this._stopBeatMs = 0;
        this._candidateDirection = null;
        this._candidateDirectionMs = 0;
        // V7 — one facing writer: the goal the stepper turns toward (null when
        // settled), which way it turns, the time banked toward the next
        // column, and whether a turn of 135° or more has planted the stride.
        this._facingGoal = null;
        this._facingTurnSign = 1;
        this._facingTurnMs = 0;
        this._facingPivot = false;
        // 0.5 — the screen bearing (radians) to the building last faced, so a
        // fidget glance never turns past that building's half-plane.
        this._workBearing = null;
        // V7 — the partner tile a chat approach last routed to; the approach
        // re-routes only when the partner changes tile.
        this._chatPartnerTileX = NaN;
        this._chatPartnerTileY = NaN;
        // V7 — the one placement value of the last draw (snapBodyPx) and the
        // backing DPR it was taken at; every per-agent layer reads it.
        this._placeX = this.x;
        this._placeY = this.y;
        this._placeDpr = 1;
        this.spriteCanvas = null;
        this.spriteSheet = null;     // cached SpriteSheet wrapper, set on first draw
        this._spriteProfileKey = '';
        this._spriteIdentity = null;
        // Plan 2.1 — the body actually laid out this frame, relative to the
        // feet anchor, in world texels. Drives hit-testing, head-anchored
        // particles and the resident overlay's label clearance.
        this._bodyBox = null;
        this._groundMarks = null;
        this._cosUpdraftMark = null;
        this._cosUpdraftGpuRecord = null;
        this._cosWingsMark = null;
        this._cosWingsGpuRecord = null;
        this._cosCrownMark = null;
        this._cosCrownGpuRecord = null;
        this._cellBoundsCache = new Map();
        // Accessory hysteresis state (D2). `undefined` means no accessory has
        // been committed yet, so the first one applies immediately.
        this._committedAccessory = undefined;
        this._bubbleLayoutCacheKey = '';
        this._bubbleLayoutCache = null;
        this._activityTrail = [];
        this._dialogueDisplayKey = null;
        this._dialogueDisplayUntil = 0;
        this._activitySnapshot = this._captureActivitySnapshot(agent);

        if (agent.simLineupPose) this.update = holdLineupPose;
        else if (!deferInitialTarget) this._pickTarget();
    }

    releaseRenderResources() {
        // Sprite sheets are shared with the compositor and Dashboard avatars, so
        // drop our references without zeroing their backing stores. The frost
        // and snow cells belong to one shared LRU, which owns their release.
        this._dropFrostRefs();
        this._dropSnowRefs();
        this._weatherCellKeys = null;
        this._footAnchors = null;
        releaseXraySilhouetteCache(this._xraySilhouetteCache);
        this._cellBoundsCache.clear();
        this.spriteCanvas = null;
        this.spriteSheet = null;
        this._spriteProfileKey = '';
        this._spriteIdentity = null;
        this._drawProfile = null;
        this._committedDrawProfile = null;
        clearBodyFrame(this);
        this._gpuBaseSpriteCanvas = null;
        this._layerProfile = null;
        this._layerFrame = null;
        this._layerFrameObj = null;
        this._layerDesc = null;
        this._layerCell = null;
        this._gpuRecordArgs = null;
        this._frameGeometry = null;
        this._poseCell = null;
        this._groundMarks = null;
        this._groundMarkMemo = null;
        this._cosUpdraftMark = this._cosUpdraftMarkState = null;
        this._cosUpdraftGpuRecord = null;
        this._cosWingsMark = this._cosWingsMarkState = null;
        this._cosWingsGpuRecord = null;
        this._cosCrownMark = this._cosCrownMarkState = null;
        this._cosCrownGpuRecord = null;
        this._neonPrismMark = null;
        this._neonPrismGpuRecord = null;
        this._claudeHaloMark = null;
        this._claudeHaloGpuRecord = null;
        this._providerRegaliaMark = null;
        this._providerRegaliaGpuRecord = null;
        this._portalNightGroundMark = false;
        this._ritualDownbeatGpuOwned = false;
        this._ritualDownbeatGpuRecord = null;
        this._forgeContact = null;
        this._lowZoomImpostor = false;
        this._bubbleLayoutCacheKey = '';
        this._bubbleLayoutCache = null;
        this._releaseProfileOwnership();
        GPU_AGENT_CHANNEL_ATLAS_RECORDS.delete(this._resourceOwnerKey);
    }

    _syncProfileOwnership(profileKey, assetIds) {
        syncProfileOwnership(this, profileKey, assetIds);
    }

    _releaseProfileOwnership() {
        releaseProfileOwnership(this);
    }

    // A profile commit (AgentDrawPhases) retires the cells this body borrowed.
    _updatePrivateDerivedEstimate() {
        this._dropFrostRefs();
        this._dropSnowRefs();
    }

    // Leaving the rate limit or the lying snow ends this body's hold on the
    // shared cell and on the dressed cell it was cut from.
    _dropFrostRefs() {
        this._frostTint = null;
        this._frostGpuRecord = null;
        if (this._frostTintState) this._frostTintState.source = null;
    }

    _dropSnowRefs() {
        this._snowCap = null;
        this._snowGpuRecord = null;
        if (this._snowCapState) this._snowCapState.source = null;
    }

    _restPlaceForState() {
        // Both the reroute and the seat synchronizer check this each tick.
        // An ordinary worker with no wait or crowd leg has no rest target.
        if (this.agent?.status === AgentStatus.WORKING && !this._crowd.place
            && this._subagentWait === null && this.agent.turnState !== TurnState.TOOL_PENDING
            && this.agent.turnState !== TurnState.AWAITING_INPUT) return null;
        return AgentMotionController._restPlaceForState.call(this);
    }

    // AG-6 — world Y of the ground sitter's body cell top: the sit strip's
    // seat line GROUND_SIT_SEAT_DY texels below the foot point, else the
    // standing idle cell lowered GROUND_SIT_FALLBACK_DROP texels.
    _groundSitBodyY(pose, anchor, drawY) {
        if (pose?.group === 'sit') {
            const lines = pose.strip?.meta?.groups?.sit?.seatLine;
            const short = DIRECTIONS[this.direction];
            const row = Number(lines?.[short] ?? lines?.[LONG_DIRECTION_NAMES[short]]);
            if (Number.isFinite(row)) return drawY + GROUND_SIT_SEAT_DY - row;
        }
        return drawY - anchor.maxY + 2 + GROUND_SIT_FALLBACK_DROP;
    }

    // World Y of the seated body cell's top edge. A sit strip lands its
    // declared seat line (manifest `seatLine`, cell px per facing) on the
    // seat's front edge; without one the strip keeps the V7 foot anchor. The
    // lowered-body fallback drops the standing idle cell FALLBACK_SEAT_DROP
    // texels. The beer garden table occludes authored legs with its front slice.
    _seatedBodyY(seat, pose, anchor, drawY) {
        if (pose?.group === 'sit' || pose?.group === 'drink' || pose?.group === 'doze') {
            const lines = pose.strip?.meta?.groups?.[pose.group]?.seatLine;
            const short = DIRECTIONS[this.direction];
            const row = Number(lines?.[short] ?? lines?.[LONG_DIRECTION_NAMES[short]]);
            if (Number.isFinite(row)) return drawY + seatLineOffset(seat) - row;
            return drawY - anchor.maxY + 2;
        }
        return drawY - anchor.maxY + 2 + FALLBACK_SEAT_DROP;
    }

    _waitsForPint(now) {
        // Crowd, route and rest checks all ask each tick. Only a pending
        // call, an awaiting lead or a completed lead can start a new wait.
        const agent = this.agent;
        if (this._subagentWait === null && agent?.status !== AgentStatus.COMPLETED
            && agent?.turnState !== TurnState.TOOL_PENDING && agent?.turnState !== TurnState.AWAITING_INPUT) return false;
        return AgentMotionController._waitsForPint.call(this, now);
    }

    // #13 — mood body language. `staticDy` is the resting head offset (also the
    // reduced-motion fallback: +down = hunch/slump, -up = proud lift), `bobScale`
    // scales the idle bob, and `idleFrame` (when set) pins a held idle frame so
    // the slump/hunch reads as a posture, not a mid-cycle pose. Distressed hunch
    // and tired slump both drop the head; proud lifts it.
    _moodPostureCue() {
        const mood = this.agent?.mood;
        const intensity = this._clamp(Number(mood?.intensity) || 0, 0, 1);
        if (!mood || intensity <= 0) return { bobScale: 1, staticDy: 0, idleFrame: null };
        if (mood.type === 'distressed') {
            // Head-down hunch with a tighter, faster fret in the bob.
            return { bobScale: 1 - 0.35 * intensity, staticDy: Math.round(2 * intensity) || 1, idleFrame: null };
        }
        if (mood.type === 'tired') {
            // Deeper slump; at strong fatigue hold the eye-shut idle frame.
            return {
                bobScale: 1 - 0.5 * intensity,
                staticDy: Math.round(3 * intensity) || 1,
                idleFrame: intensity >= 0.5 ? (IDLE_FRAMES - 1) : null,
            };
        }
        if (mood.type === 'anxious') {
            // Slight forward set remains visible as a static pose under reduced
            // motion; animated breathing tightens without overpowering alerts.
            return { bobScale: 1 + 0.15 * intensity, staticDy: 1, idleFrame: null };
        }
        if (mood.type === 'proud') return { bobScale: 1 + 0.25 * intensity, staticDy: -Math.round(2 * intensity) || -1, idleFrame: null };
        return { bobScale: 1, staticDy: 0, idleFrame: null };
    }

    // #41 — place-specific idle posture for a villager parked at a scenic loiter
    // point (leaning on the harbor rail, reading in the archive alcove, resting
    // on the forest stone). Applies only while standing still at an `ambient:<id>`
    // destination; layered on top of the mood cue. Static-only — the offsets are
    // the same under reduced motion (held frame / lean), so there is nothing to
    // disable. Returns null when not parked at a known scenic point.
    _scenicPostureCue() {
        if (this.moving) return null;
        const type = this._lastBuildingType;
        if (typeof type !== 'string' || !type.startsWith('ambient:')) return null;
        return SCENIC_POINT_POSTURE[type.slice('ambient:'.length)] || null;
    }

    // #40 — extra head-down drop (px) layered on the resting posture while
    // storming, so a distressed villager reads as hunched even apart from mood.
    // Errored hunches deepest. Used as both the animated bob bias and, under
    // reduced motion, the static head offset — the standing distress tableau.
    _distressPostureDrop() {
        if (!this._isStorming()) return 0;
        return this.agent?.status === AgentStatus.ERRORED ? 3 : 2;
    }

    // AG-6 — the held distress pose of a planted errored or rate-limited
    // body, else null: DISTRESS_ERRORED stands with its back to the
    // operator; DISTRESS_LIMITED sits the limit out on the ground. Read from
    // the observed status alone; walking keeps the hunched gait (#40), and a
    // chat or a seat owns the body instead.
    _distressPose() {
        if (this.moving || this.chatting || this.chatPartner || departedTableau(this) || this._seatedSeat()) return null;
        const status = this.agent?.status;
        if (status === AgentStatus.ERRORED) return DISTRESS_ERRORED;
        if (status === AgentStatus.RATE_LIMITED) return DISTRESS_LIMITED;
        return null;
    }

    // 3.7 — hover affordance. Driven by the renderer's mousemove hit-test
    // (rAF-throttled, same geometry as the click hit-test). Static marks only.
    setHovered(flag) {
        this.hovered = !!flag;
    }

    setNickname(nickname) {
        const value = String(nickname || '').trim();
        this.nickname = value || null;
    }

    // #28 — acknowledge a landed handoff baton. The renderer calls this on the
    // child sprite when the director's handoff arc terminates, producing a short
    // 180ms upward bob applied in draw(). Reduced motion (motionScale 0) shows no
    // bob, matching the static-arc fallback in the overlay.
    setHandoffAck(active) {
        if (!active || this.motionScale <= 0) return;
        this._handoffAckStart = this._motionNowMs();
    }

    setLightingState(lighting) {
        this.lightingState = lighting || null;
    }

    setArrivalState(state) {
        this._arrivalState = state === 'pending' ? 'pending' : 'visible';
        if (this._arrivalState === 'pending') {
            this._releaseVisitReservation();
            this.behavior.transition('departing', 'arrival-state');
            this.moving = false;
            this.waitTimer = 0;
            this.waypoints = [];
            this._lastPathTileKey = null;
        }
    }

    isArrivalPending() {
        return this._arrivalState === 'pending';
    }

    applyAgentUpdate(agent) {
        if (!agent) return;
        const now = Date.now();
        this._pruneActivityTrail(now);
        const previous = this._activitySnapshot || this._captureActivitySnapshot(this.agent, now);
        this.agent = agent;
        if (agent.simLineupPose) this.update = holdLineupPose;
        this.observation = resolveObservation(agent, now);
        if (this.observation.state === 'stale' && this._turnFrozenAt == null) this._turnFrozenAt = this.observation.observedAt ?? now;
        if (this.observation.state !== 'stale') this._turnFrozenAt = null;
        // Each newly started turn re-arms the completed-turn disclosure; a
        // repeated identical duration is a new fact, not a stale one.
        if (agent.turnStartedAt !== this._observedTurnStartedAt) {
            this._observedTurnStartedAt = agent.turnStartedAt;
            this._lastTurnShownAt = null;
        }
        this._turnSandSecond = null;
        this._modelBehavior = modelBehaviorProfile(agent.model, agent.effort);
        const current = this._captureActivitySnapshot(agent, now);
        if (previous?.key && current?.key && previous.key !== current.key) {
            this._rememberActivitySnapshot(previous, now);
        }
        this._activitySnapshot = current;
        // Feed tool transitions into behavior state for plan-mode tracking
        // and per-agent retry detection (no AgentEventStream edits).
        this._observeToolForBehavior(agent, previous, current);
    }

    _observeToolForBehavior(agent, previous, current) {
        if (!this.behavior?.observeToolTransition) return;
        const tool = String(agent?.currentTool || '').trim();
        if (!tool) return;
        if (previous?.key && current?.key && previous.key === current.key) return;
        const reason = this._classifyToolReason(tool, agent?.currentToolInput);
        this.behavior.observeToolTransition({
            tool,
            input: agent?.currentToolInput || null,
            reason,
        });
    }

    _classifyToolReason(tool, input) {
        try {
            const classified = classifyTool(tool, input);
            return classified?.reason || null;
        } catch {
            return null;
        }
    }

    /** Start chat (called from IsometricRenderer) */
    startChat(partnerSprite) {
        this._releaseVisitReservation();
        this.behavior.transition('chat-approach', 'chat');
        this.chatPartner = partnerSprite;
        this.chatting = false;
        this.chatBubbleAnim = 0;
        this._pickTarget(); // start moving toward the partner
    }

    /** End chat */
    // Renderer-synced tool ritual pose (see RitualConductor.getAgentPoses).
    setToolRitualPose(ritual) {
        const next = ritual && ritual.pose ? ritual : null;
        this._toolRitual = next;
    }

    endChat() {
        this._releaseVisitReservation();
        this.chatPartner = null;
        this.chatting = false;
        this.chatSinceMs = null;
        this._chatStartMsgKey = null;
        this.chatBubbleAnim = 0;
        this.behavior.finishVisit();
        this.behavior.transition('cooldown', 'chat-ended');
        this._pickTarget(); // resume normal behavior
    }

    getBehaviorDebugSnapshot() {
        const tile = this._screenToTile(this.x, this.y);
        const behavior = this.behavior.snapshot();
        return {
            agentId: this.agent?.id || null,
            name: this.agent?.displayName || this.agent?.name || null,
            status: this.agent?.status || null,
            building: this._lastBuildingType,
            intentId: this._lastIntentId,
            reservationId: this._lastReservationId,
            visitSlotId: this._lastVisitSlotId,
            visitFacingPoint: this._lastVisitFacingPoint ? { ...this._lastVisitFacingPoint } : null,
            visitMeta: this._lastVisitMeta ? { ...this._lastVisitMeta } : null,
            routeIntent: this._lastIntentSnapshot ? { ...this._lastIntentSnapshot } : null,
            intentStableUntil: this._intentStableUntil,
            blockedIntentId: this._blockedIntentId,
            blockedIntentRetryAfter: this._blockedIntentRetryAfter,
            lastBlockedRecovery: this._lastBlockedRecovery ? { ...this._lastBlockedRecovery } : null,
            behaviorState: behavior.state,
            behaviorReason: behavior.reason,
            goal: behavior.currentGoal || this._lastIntentSnapshot?.goal || null,
            itinerary: behavior.currentItinerary
                ? this._cloneIntentItinerary(behavior.currentItinerary)
                : this._cloneIntentItinerary(this._lastIntentSnapshot?.itinerary),
            recentBuildings: behavior.recentBuildings,
            behavior,
            targetTile: this._lastTargetTile ? { ...this._lastTargetTile } : null,
            tile,
            moving: this.moving,
            chatting: this.chatting,
            waypointCount: this.waypoints?.length || 0,
        };
    }

    _currentBridgeLift() {
        if (!this.getBridgeLift) return 0;
        const lift = Number(this.getBridgeLift(worldTileX(this.x, this.y), worldTileY(this.x, this.y))) || 0;
        return Math.max(0, lift);
    }

    _visualAnchorY() {
        return this.y - this._currentBridgeLift();
    }

    withBridgeLift(callback, lift = null) {
        if (typeof callback !== 'function') return undefined;
        lift ??= this._currentBridgeLift();
        if (lift <= 0) return callback();
        // Rendering reads this.y throughout the anchored effect stack. Shift it
        // only for the synchronous draw, then restore the base Y so painter
        // sorting, movement, routing, and relationship geometry stay unchanged.
        const baseY = this.y;
        // Occupancy is tested on the walk plane, including during a draw
        // high above it on the Archive terrace or Command steps.
        this._drawBaseY = baseY;
        this.y = baseY - lift;
        try {
            return callback();
        } finally {
            this.y = baseY;
            this._drawBaseY = null;
        }
    }

    draw(ctx, zoom = 1, renderMode = 'full') {
        const lift = this._currentBridgeLift();
        if (lift <= 0) return this._drawAtScreenPosition(ctx, zoom, renderMode);
        return this.withBridgeLift(() => this._drawAtScreenPosition(ctx, zoom, renderMode), lift);
    }

    _drawAtScreenPosition(ctx, zoom = 1, renderMode = 'full') {
        return drawAtScreenPosition.call(this, ctx, zoom, renderMode, ACTIVE_PROFILE_REFS);
    }

    _resolveDrawProfile() {
        const { id, model, effort, provider, teamName, agentColor, chiefOfStaffScope } = this.agent;
        const envoy = Boolean(this.agent?.isRemote);
        const { assets, compositor } = this;
        const compositorAssets = compositor.assets;
        const cached = this._drawProfile;
        const sameIdentity = cached && cached.id === id && cached.model === model && cached.effort === effort
            && cached.provider === provider && cached.chiefOfStaffScope === chiefOfStaffScope;
        const identity = sameIdentity ? cached.identity : agentVisualIdentity(this.agent);
        const sovereign = usesSovereignLivery(chiefOfStaffScope, identity);
        const sameInputs = sameIdentity && cached.teamName === teamName && cached.agentColor === agentColor
            && cached.envoy === envoy && cached.sovereign === sovereign
            && cached.compositor === compositor && cached.assets === assets && cached.compositorAssets === compositorAssets;
        const providerKey = sameInputs ? cached.providerKey : this._providerKey();
        const spriteId = sameInputs ? cached.spriteId : (identity.spriteId || defaultSpriteIdForProvider(providerKey));
        const entry = compositorAssets?.getEntry?.(spriteId);
        const headBare = entry?.headBare === true;
        const headCovered = entry?.headCovered === true;
        if (sameInputs && cached.headBare === headBare && cached.headCovered === headCovered) return cached;

        const paletteKey = identity.paletteKey || providerKey;
        const variant = this._hashVariant();
        const accessory = this._runtimeHeadAccessory(identity, this.agent);
        const equipmentKey = this._runtimeCodexEquipment(identity) || '_';
        const cleanupKey = this._shouldScrubBakedCodexWeapon(identity)
            ? `clean:${String(identity.modelClass || 'codex').toLowerCase()}`
            : 'raw';
        const teamTrim = this._teamTrimAccent();
        const profileKey = `${spriteId}|${paletteKey}|${variant}|${accessory || '_'}|${equipmentKey}|${cleanupKey}|${teamTrim || '_'}${envoy ? '|envoy' : ''}${sovereign ? '|sovereign' : ''}`;
        const equipmentAssetId = CODEX_WEAPON_ASSETS[equipmentKey]?.id || null;
        const accessoryAssetId = accessory
            ? accessory.startsWith('overlay.') ? accessory : `overlay.accessory.${accessory}`
            : null;
        return (this._drawProfile = {
            id, model, effort, provider, teamName, agentColor, envoy, sovereign, assets, compositor, compositorAssets, headBare, headCovered,
            identity, spriteId, providerKey, paletteKey, variant, accessory, equipmentAssetId, chiefOfStaffScope,
            accessoryAssetId, cleanupKey, teamTrim, profileKey,
        });
    }

    _prepareSpriteCanvas(baseCanvas, identity, profileKey) {
        if (!validSpriteSource(baseCanvas)) return null;
        if (!this._shouldScrubBakedCodexWeapon(identity)) return baseCanvas;
        return prepareProcessedSpriteCanvas(baseCanvas, identity, profileKey, (ctx, width, height, modelClass) => {
            this._clearBakedCodexSidearmPixels(ctx, width, height, modelClass);
        });
    }

    // Context-window pressure: mirrors contextRatio() in LandmarkActivity.js /
    // VisitIntentManager.js. Returns the matching CONTEXT_PRESSURE_LEVELS entry
    // or null when fullness is unknown or below the lowest threshold.
    _contextPressureLevel() {
        const tokens = this.agent?.tokens;
        if (!tokens) return null;
        const current = Number(tokens.contextWindow ?? 0) || 0;
        const max = Number(tokens.contextWindowMax ?? 0) || 0;
        if (current <= 0 || max <= 0) return null;
        const ratio = Math.max(0, Math.min(1, current / max));
        for (const level of CONTEXT_PRESSURE_LEVELS) {
            if (ratio >= level.threshold) return { ...level, ratio };
        }
        return null;
    }

    // #36 — strain body language: once context pressure crosses 0.85 the body
    // gains a tiny ±1px horizontal shiver, deepening slightly toward 1.0. Driven
    // by `statusAnim` so it freezes (returns 0) under reduced motion (motionScale
    // 0), where the held posture and the panel's context gauge carry the cue.
    _contextStrainTremble() {
        if (this.motionScale <= 0) return 0;
        const level = this._contextPressureLevel();
        if (!level || level.ratio < 0.85) return 0;
        const intensity = this._clamp((level.ratio - 0.85) / 0.15, 0.3, 1);
        return Math.round(Math.sin(this.statusAnim * 9) * intensity);
    }

    // #36 — sweat-drop emission at context-pressure ratio >= 0.85: a single cool
    // bead beads off the brow on a slow stagger, faster as fullness rises. Runs in
    // update() (pool live). Reduced motion (motionScale 0) emits nothing — the
    // held posture is the strain cue then.
    _advanceContextStrainSweat(particleSystem) {
        if (!particleSystem || this.motionScale <= 0) return;
        if (this.moving || this.chatting) return;
        const level = this._contextPressureLevel();
        if (!level || level.ratio < 0.85) return;
        // Cadence shortens as pressure rises (~1800 ms at 0.85 → ~900 ms near 1.0);
        // stagger per agent so a strained crowd does not bead in unison.
        const intensity = this._clamp((level.ratio - 0.85) / 0.15, 0, 1);
        const period = Math.round(1800 - intensity * 900);
        const offset = moteSeeds(this).strainSweat % period;
        const beat = Math.floor((Date.now() + offset) / period);
        if (beat === this._strainSweatBeat) return;
        this._strainSweatBeat = beat;
        // Bead off the temple (slightly off-centre, just under the head top).
        particleSystem.spawn('sweatDrop', this.x + 4, this._headTopY() + 8, 1, {
            spread: 1.5,
            sortY: this._depthSortY ?? this.y,
        });
    }

    // Plan 2.1 — records the body laid out this frame, relative to the feet
    // anchor, so hit-testing and head-anchored marks follow the real 1:1 body.
    _setBodyBox(anchorX, anchorY, left, top, right, bottom) {
        const box = this._bodyBox || (this._bodyBox = { left: 0, right: 0, top: 0, bottom: 0 });
        box.left = left - anchorX;
        box.right = right - anchorX;
        box.top = top - anchorY;
        box.bottom = bottom - anchorY;
    }

    // Top of the head in world texels (bridge lift included), from the last
    // laid-out body; the median 1:1 body before the first draw.
    _headTopY() {
        return this._visualAnchorY() + (this._bodyBox || DEFAULT_BODY_BOX).top;
    }

    attentionHead(ctx, camera) {
        const anchor = bodyPlacement(this, ctx, camera.zoom, this._visualAnchorY());
        const top = anchor.y + (this._bodyBox || DEFAULT_BODY_BOX).top;
        return camera.worldToScreen(anchor.x, this._labelTopY(top, camera.zoom));
    }

    // Contact-shadow width follows the body's idle silhouette for its current
    // facing, so the shadow does not shimmer with swinging arms mid-stride.
    _stableContentWidth() {
        if (!validSpriteSource(this.spriteCanvas) || !this.spriteSheet) return DEFAULT_BODY_BOX.right - DEFAULT_BODY_BOX.left;
        const stable = facingGeometry(this, this.direction);
        if (stable.width != null) return stable.width;
        const bounds = this._getCellContentBounds(this.spriteSheet.cell('idle', this.direction, 0));
        stable.width = bounds.maxX - bounds.minX + 1;
        return stable.width;
    }

    // Dusk/night gate for remote peer villagers' underfoot 4-point Portal
    // compass sigil: appears alongside carried lanterns or once civil twilight
    // drops ambientLight <= 0.55 (so indoor/queued remote villagers keep it at
    // night too), and stays completely absent during daylight.
    _isNightForPortalCue() {
        if (this.lanternCarried === true) return true;
        const ambient = Number(this.lightingState?.ambientLight);
        return Number.isFinite(ambient) && ambient <= 0.55;
    }

    // Plan 2.3 — the ground mark set all backends paint: one contact shadow,
    // Tier-A rings for action-needed states, static WORKING/WAITING arcs under
    // MarkGovernor WORKING tier (none under IDLE), and the gold selection or
    // cream hover ring. V7 — laid out at the body's own placement.
    _layoutGroundMarks(contentWidth) {
        const status = departedTableau(this) ? null : this.agent?.status;
        const routineGate = this._routineStatusGate(status);
        this._routineStatusAdmitted = Boolean(routineGate);
        this._repoRingColor = (routineGate || status === AgentStatus.IDLE || actionNeededRingColor(status))
            ? null
            : this._repoRingAccent();
        this._crewRingColor = departedTableau(this) ? null : harnessAccent(this.agent?.agentColor);
        this._portalNightGroundMark = Boolean(this.agent?.isRemote && !departedTableau(this) && this._isNightForPortalCue());
        this._groundMarks = resolveGroundMarks({
            x: this._placeX,
            y: this._placeY,
            contentWidth,
            status,
            selected: this.selected,
            hovered: this.hovered,
            repo: this._repoRingColor,
            crew: this._crewRingColor,
            routineStatus: this._routineStatusAdmitted,
            routineAlpha: routineGate?.alpha ?? null,
            stillWork: routineGate?.unconditional === true,
            portalNight: this._portalNightGroundMark,
            cosScope: departedTableau(this) ? null : (this.agent?.chiefOfStaffScope || null),
            memo: this._groundMarkMemo ||= {},
            // 2.8 — the body keeps its lamp choice between frames.
            owner: this,
        });
        return this._groundMarks;
    }

    _routineStatusGate(status) {
        if (status !== AgentStatus.WORKING && status !== AgentStatus.WAITING) return null;
        return routineStatusGate(getActiveMarkGovernor(), this.agent, this.x, this.y, Date.now());
    }

    // 7.2 — a petitioner standing in its queue slot, or at an overflow place
    // on the plaza (the 13th onward), has a floor candle beside its feet; the
    // wax steps down by its real wait age. It paints right after the body in
    // the body's own depth slot (Canvas and GPU), so a bridge deck or plaza
    // under the queue never hides it.
    _queueCandleMark() {
        if (this.visitRole !== 'queue' || this.moving || departedTableau(this)) return null;
        const anchor = waitAnchor(this.agent);
        const stamp = queueCandleStamp(anchor > 0 ? Math.max(0, Date.now() - anchor) : null);
        if (!stamp) return null;
        const mark = this._candleMark || (this._candleMark = { kind: 'queue-candle', stamp: null, x: 0, y: 0 });
        mark.stamp = stamp;
        mark.x = Math.round(this._placeX + CANDLE_OFFSET.x) - 2;
        mark.y = Math.round(this._placeY + CANDLE_OFFSET.y) - stamp.height + 1;
        return mark;
    }

    // The Tavern patron's tankard: held at the chest on its facing side, lifted
    // to the mouth on each seeded sip (RestSeats.tankardLift). Null for anyone
    // not seated at a Tavern table.
    _tankardMark() {
        const seat = this._seatedSeat();
        if (seat?.building !== 'tavern' || departedTableau(this)) return null;
        // An authored drink strip carries its own tankard.
        if (this._poseCell?.group === 'drink' || this._poseCell?.group === 'doze') return null;
        const southWest = seat.facing === 'south-west';
        const stamp = tankardStamp(southWest);
        if (!stamp) return null;
        // AG-5 — a lead risen for its blocked child leaves it set down too.
        const now = this._poseCell?.now ?? Date.now();
        const setDown = Boolean(this._risenForChild()) || this._tankardRestsBetweenSips(now);
        const hold = setDown ? TANKARD_SET_DOWN[seat.occluder] || TANKARD_SET_DOWN.tavern : TANKARD_HOLD;
        const lift = setDown ? 0 : tankardLift(this.agent?.id, now, this.motionScale > 0);
        const mark = this._tankard || (this._tankard = { kind: 'tavern-tankard', stamp: null, x: 0, y: 0 });
        const reach = hold.x - Math.round(lift / 3);
        mark.stamp = stamp;
        mark.x = Math.round(this._placeX + (southWest ? -reach - stamp.width : reach));
        mark.y = Math.round(this._placeY + seatLineOffset(seat) - hold.y - lift) - stamp.height;
        return mark;
    }

    _tankardRestsBetweenSips(now) {
        return this._patronWaitTier(now) >= PATRON_SET_DOWN_TIER
            && tankardSipStep(this.agent?.id, now, this.motionScale > 0) < 0;
    }

    // AG-4 — the wait tier (SignalLedger `waitAgeTier`) of a patron seated at
    // the Tavern while it waits on its subagents, else null: a wind-down or
    // idle drinker carries no wait.
    _patronWaitTier(now = Date.now()) {
        const wait = this._subagentWait;
        if (!wait?.pint || !(wait.since > 0) || this._seatedSeat()?.building !== 'tavern') return null;
        return waitAgeTier(Math.max(0, now - wait.since));
    }

    _tankardRecord() {
        const mark = this._tankardMark();
        if (!mark || !this._gpuFrameRecord) return null;
        const stamp = mark.stamp;
        const record = this._tankardGpuRecord || (this._tankardGpuRecord = { sx: 0, sy: 0, alpha: 1, elevation: 0.36, occluder: 0, emissive: 0 });
        record.id = record.stableKey = markRecordId(this, 'tankard', 'agent:', ':tavern-tankard');
        stampRecord(record, stamp, 'agent-ground:', stamp.__cvGroundKey);
        record.x = mark.x;
        record.y = mark.y;
        return record;
    }

    // Only a sitter has a Command step. Its front face goes behind an
    // authored sit and in front of the clipped standing fallback.
    _seatStoneStamps() {
        const seat = this._seatedSeat();
        return seat ? seatStoneStamps(seat, (this._poseCell?.group === 'sit' || this._poseCell?.group === 'doze') && !this._frameGeometry?.lod) : null;
    }

    _seatStoneRecord(stamp, part) {
        const records = this._seatStoneRecordCache || (this._seatStoneRecordCache = {});
        const record = records[part] || (records[part] = {
            sx: 0, sy: 0, alpha: 1, elevation: 0.34, occluder: 0.2, emissive: 0, ownerSlot: 0, material: SEAT_STONE_MATERIAL,
        });
        record.id = record.stableKey = markRecordId(this, part === 'back' ? 'stoneBack' : 'stoneFront', 'agent:', part === 'back' ? ':seat-stone:back' : ':seat-stone:front');
        stampRecord(record, stamp.canvas, 'agent-ground:', stamp.canvas.__cvGroundKey);
        record.x = this._placeX + stamp.x;
        record.y = this._placeY + stamp.y;
        return record;
    }

    // NL-4 — the carried lantern (CarriedLantern.js): the renderer sets
    // `lanternCarried` each frame from presence, the lamp clock and the
    // round alone. Walking, the stamp's ring hangs at the hand (the prop
    // chip's hand point, on the facing side); standing, it is set down beside
    // the feet. One static stamp for every status that carries one.
    _layoutLanternMark(frameGeometry) {
        const stamp = this.lanternCarried === true && !departedTableau(this)
            ? carriedLanternStamp(this.agent?.isRemote ? 'moon' : 'warm')
            : null;
        if (!stamp) {
            this._lanternMark = null;
            return;
        }
        const mark = this._lanternMarkState || (this._lanternMarkState = { kind: 'carried-lantern', stamp: null, x: 0, y: 0 });
        mark.stamp = stamp;
        const west = /w$/.test(DIRECTIONS[this.direction] || '');
        const { dx, dy, bounds } = frameGeometry || {};
        if (this.moving && bounds && Number.isFinite(dx) && Number.isFinite(dy)) {
            const width = Math.max(1, bounds.maxX - bounds.minX);
            const height = Math.max(1, bounds.maxY - bounds.minY);
            const handX = dx + bounds.minX + width * (west ? 0.28 : 0.72);
            mark.x = Math.round(handX - (stamp.width >> 1));
            mark.y = Math.round(dy + bounds.minY + height * 0.62);
        } else {
            mark.x = Math.round(this._placeX + (west ? -LANTERN_SET_DOWN.x - stamp.width : LANTERN_SET_DOWN.x));
            mark.y = Math.round(this._placeY + LANTERN_SET_DOWN.y) - stamp.height;
        }
        this._lanternMark = mark;
    }

    _lanternRecord() {
        const mark = this._lanternMark;
        if (!mark || !this._gpuFrameRecord) return null;
        const stamp = mark.stamp;
        // The core and glass emit through the stamp's emissive companion (as
        // the bridge candles' flames do: ungraded, into bloom); the iron
        // frame is plain albedo. Its id is not `agent:`-prefixed, so it stays
        // one shared individual texture instead of taking a slot in the
        // packed agent frame atlas (whose slots for extra per-agent records
        // are only reset on a roster change: twelve lanterns coming and going
        // overflowed it and sampled outside the atlas). Owner slot 0: it
        // takes light as a small prop, not as part of its carrier's body, so
        // its own pool (on the carrier's foot, 14 px up) lands one low
        // course on it instead of the body's full landing (a walker's stamp
        // at the hand measured 206-208; as a prop <= 167 away from a lamp).
        const record = this._lanternGpuRecord || (this._lanternGpuRecord = {
            sx: 0, sy: 0, alpha: 1, elevation: 0.3, occluder: 0, emissive: 0, emissiveGate: 1, ownerSlot: 0,
            material: LANTERN_MATERIAL, materialSource: null, occluderSource: null, sourceKind: 'individual',
        });
        record.id = record.stableKey = markRecordId(this, 'lantern', 'carried-lantern:');
        if (record.source !== stamp) {
            stampRecord(record, stamp, '', stamp.__cvGroundKey);
            record.sidecarKey = `${record.textureKey}:channels`;
            record.textureRevision = record.sidecarRevision = record.textureKey;
        }
        record.emissiveSource = stamp.__cvEmissive || null;
        record.x = mark.x;
        record.y = mark.y;
        return record;
    }

    // Neon's apex effort cue (xhigh/max/ultra): a crisp floating starlight-cyan
    // prism diamond centred above the head, riding the head layer (layer 3) on
    // both Canvas 2D and GPU backends so the body silhouette stays untouched.
    _layoutNeonPrismMark(identity, dx, dy, bounds, cellSize, group, direction, frame, spriteId = identity?.spriteId, hat = this._layerFrame?.hat) {
        if (identity?.modelClass !== 'neon' || normalizeChiefOfStaffScope(this.agent?.chiefOfStaffScope) === 'global'
            || !canLayoutEffortMark(this, dx, dy, bounds)) {
            this._neonPrismMark = null;
            return;
        }
        const stamp = neonEffortPrismStamp(identity.effortTier);
        if (!stamp) {
            this._neonPrismMark = null;
            return;
        }
        const [x, y] = neonPrismApex(spriteId, group, direction, frame, cellSize, bounds, hat);
        const baseY = Math.round(dy + y) - stamp.height - NEON_PRISM_GAP;
        const hover = neonPrismHoverLift(this.agent?.id, this._motionNowMs(), this.motionScale > 0);
        const mark = this._neonPrismMarkState || (this._neonPrismMarkState = {
            kind: 'neon-prism', stamp: null, x: 0, y: 0, baseY: 0,
        });
        mark.stamp = stamp;
        mark.x = Math.round(dx + x) - (stamp.width >> 1);
        mark.y = baseY + hover;
        mark.baseY = baseY;
        this._neonPrismMark = mark;
    }

    _neonPrismRecord() {
        return effortMarkRecord(this, this._neonPrismMark, EFFORT_MARK_GPU_SPECS.prism);
    }

    _layoutCosUpdraftMark(footX, footY, levitationPx) {
        this._cosUpdraftMark = null;
        if (!(levitationPx >= GLOBAL_COS_LEVITATION_BASE_PX)) return;
        const frame = cosUpdraftFrame(this.agent.id, this._motionNowMs(), this.motionScale > 0);
        const stamp = cosUpdraftStamp(frame);
        if (!stamp) return;
        const mark = this._cosUpdraftMarkState ||= { kind: 'cos-updraft' };
        mark.stamp = stamp;
        mark.key = stamp.__cvUpdraftKey;
        mark.x = Math.round(footX) - stamp.__anchorX;
        mark.y = Math.round(footY) - stamp.__anchorY;
        this._cosUpdraftMark = mark;
    }

    _cosUpdraftRecord() {
        return effortMarkRecord(this, this._cosUpdraftMark, EFFORT_MARK_GPU_SPECS.cosUpdraft);
    }

    _layoutCosRegaliaMarks(dx, dy, cellSize, spriteId, bounds, hat, poseGroup, direction, poseFrame) {
        this._cosWingsMark = null;
        this._cosCrownMark = null;
        const scope = normalizeChiefOfStaffScope(this.agent?.chiefOfStaffScope);
        if (!scope || !canLayoutEffortMark(this, dx, dy, bounds)) return;
        const wings = cosWingsStamp(scope, this.assets);
        if (!wings) return;
        // The global pose already carries the one-texel hover in dy.
        const hover = scope === 'global' ? 0 : cosRegaliaHoverLift(this.agent.id, this._motionNowMs(), this.motionScale > 0);
        const { x, baseY } = cosWingsOrigin(dx, dy, cellSize, spriteId, wings.width, wings.height,
            scope, poseGroup, direction, poseFrame);
        const back = this._cosWingsMarkState ||= { kind: 'cos-wings' };
        Object.assign(back, wings);
        back.x = x;
        back.baseY = baseY;
        back.y = baseY + hover;
        this._cosWingsMark = back;

        const stamp = cosCrownStamp(scope);
        if (!stamp) return;
        // Like the prism, the crest clears this frame's hat and tracks the
        // head even when a raised tool is the highest opaque pixel.
        const [headX, headY] = neonPrismApex(spriteId, poseGroup, direction, poseFrame, cellSize, bounds, hat);
        const crown = this._cosCrownMarkState ||= { kind: 'cos-crown' };
        crown.stamp = stamp;
        crown.x = Math.round(dx + headX) - (stamp.width >> 1);
        crown.baseY = Math.round(dy + headY) - stamp.height - COS_CROWN_GAP;
        crown.y = crown.baseY + hover;
        this._cosCrownMark = crown;
    }

    _cosWingsRecord() {
        return effortMarkRecord(this, this._cosWingsMark, EFFORT_MARK_GPU_SPECS.cosWings);
    }

    _cosCrownRecord() {
        return effortMarkRecord(this, this._cosCrownMark, EFFORT_MARK_GPU_SPECS.cosCrown);
    }

    // Provider-native behind-head effort regalia (DeepSeek, Gemini non-Neon,
    // Grok, Codex, Z.ai, Kimi) at apex reasoning tiers (xhigh/max/ultra): rides
    // Layer 1 behind the head/shoulders on Canvas 2D, WebGL2, and WebGPU with
    // its authored `.emissive.png` companion.
    _layoutProviderRegaliaMark(identity, spriteId, dx, dy, bounds, cellSize, poseGroup = null, direction = null, poseFrame = 0) {
        if (normalizeChiefOfStaffScope(this.agent?.chiefOfStaffScope) || !providerEffortRegaliaFamily(identity)
            || !canLayoutEffortMark(this, dx, dy, bounds)) {
            this._providerRegaliaMark = null;
            return;
        }
        const resolved = providerEffortRegaliaStamp(identity, identity.effortTier, this.assets);
        if (!resolved?.source) {
            this._providerRegaliaMark = null;
            return;
        }
        const model = spriteId || identity.spriteId;
        const headY = providerEffortRegaliaHeadCenterY(model, bounds, cellSize, poseGroup, direction, poseFrame);
        const { x, baseY } = behindHeadEffortOrigin(
            dx, dy, cellSize, model, headY, resolved.width, resolved.height, poseGroup, direction, poseFrame,
        );
        const hover = providerEffortRegaliaHoverLift(this.agent?.id, this._motionNowMs(), this.motionScale > 0);
        const mark = this._providerRegaliaMarkState || (this._providerRegaliaMarkState = {
            kind: 'provider-regalia',
            family: null,
            tier: null,
            overlayId: null,
            source: null,
            emissive: null,
            width: 0,
            height: 0,
            key: '',
            materialName: 'glass-rune',
            x: 0,
            y: 0,
            baseY: 0,
        });
        mark.family = resolved.family;
        mark.tier = resolved.tier;
        mark.overlayId = resolved.overlayId;
        mark.source = resolved.source;
        mark.emissive = resolved.emissive;
        mark.width = resolved.width;
        mark.height = resolved.height;
        mark.key = resolved.key;
        mark.materialName = resolved.materialName;
        mark.x = x;
        mark.y = baseY + hover;
        mark.baseY = baseY;
        this._providerRegaliaMark = mark;
    }

    _providerRegaliaRecord() {
        return effortMarkRecord(this, this._providerRegaliaMark, EFFORT_MARK_GPU_SPECS.regalia);
    }

    // Claude wizards' apex effort cue (xhigh/max/ultra): a crisp pixel-art
    // arcane halo framed behind the head and shoulders, riding layer 1
    // (`weaponBack` slot, painted before `body`) on both Canvas 2D and GPU
    // backends so hoods, pointed hats, and Fable's star-crown stay crisp.
    _layoutClaudeHaloMark(identity, spriteId, dx, dy, bounds, cellSize, group, direction, frame) {
        if (normalizeChiefOfStaffScope(this.agent?.chiefOfStaffScope) || !isClaudeWizardIdentity(identity)
            || !canLayoutEffortMark(this, dx, dy, bounds)) {
            this._claudeHaloMark = null;
            return;
        }
        const stamp = claudeEffortHaloStamp(identity.effortTier, identity.modelClass);
        if (!stamp) {
            this._claudeHaloMark = null;
            return;
        }
        const model = spriteId || identity.spriteId;
        const headY = claudeHaloHeadCenterY(model, bounds, cellSize, group, direction, frame);
        const { x, baseY } = behindHeadEffortOrigin(
            dx, dy, cellSize, model, headY, stamp.width, stamp.height, group, direction, frame,
        );
        const hover = claudeHaloHoverLift(this.agent?.id, this._motionNowMs(), this.motionScale > 0);
        const mark = this._claudeHaloMarkState || (this._claudeHaloMarkState = {
            kind: 'claude-halo', stamp: null, x: 0, y: 0, baseY: 0,
        });
        mark.stamp = stamp;
        mark.x = x;
        mark.y = baseY + hover;
        mark.baseY = baseY;
        this._claudeHaloMark = mark;
    }

    _claudeHaloRecord() {
        return effortMarkRecord(this, this._claudeHaloMark, EFFORT_MARK_GPU_SPECS.halo);
    }

    // Spec 04 §2.2 — carried artifact (6×6 code-drawn pixel stamp): held
    // centred on the trailing hand while walking, set down beside the feet
    // while standing, out past the body's own ground ring.
    _layoutArtifactMark(frameGeometry) {
        const artifact = this.carriedArtifact;
        if (!artifact?.kind || departedTableau(this) || (this._zoom || 1) < ARTIFACT_MIN_ZOOM) {
            this._artifactMark = null;
            return;
        }
        const stamp = carriedArtifactStamp(artifact.kind, { notches: artifact.notches || 1 });
        if (!stamp) {
            this._artifactMark = null;
            return;
        }
        const mark = this._artifactMarkState || (this._artifactMarkState = { kind: 'carried-artifact', stamp: null, x: 0, y: 0 });
        mark.stamp = stamp;
        const west = /w$/.test(DIRECTIONS[this.direction] || '');
        const { dx, dy, bounds } = frameGeometry || {};
        if (this.moving && bounds && Number.isFinite(dx) && Number.isFinite(dy)) {
            const rect = artifactWalkingRect({ bounds, west });
            mark.x = Math.round(dx + rect.x);
            mark.y = Math.round(dy + rect.y);
        } else {
            const rect = artifactSetDownRect({
                footX: this._placeX,
                footY: this._placeY,
                west,
                ringHalfWidth: this._groundRingReach(west),
            });
            mark.x = rect.x;
            mark.y = rect.y;
        }
        this._artifactMark = mark;
    }

    // Texels from the foot to the outermost pixel (keyline included) of this
    // frame's ground ring or arc on the trailing side, or null with none: the
    // contact shadow and its sun cast are not rings.
    _groundRingReach(west) {
        const foot = this._placeX;
        let reach = null;
        for (const mark of this._groundMarks || []) {
            if (!mark?.stamp || mark.kind === 'shadow' || mark.kind === 'cast') continue;
            const left = Number(mark.x);
            const right = left + (Number(mark.stamp.width) || 0) - 1;
            if (!Number.isFinite(left) || !Number.isFinite(right)) continue;
            const side = west ? right - foot : foot - left;
            if (side > 0) reach = Math.max(reach ?? 0, side);
        }
        return reach;
    }

    _artifactRecord() {
        return this._markStampRecord(this._artifactMark, 'artifact', markRecordId(this, 'artifact', 'carried-artifact:'));
    }

    // Spec 04 §3.5 — the workflow ribbon: a child of a parent's workflow run
    // (`workflowRibbon`, the renderer's `assignWorkflowRibbons` entry) wears
    // its run's swallowtail device (slot 0: 3×5; slot 1: 4×6) in the repo
    // accent, tied at the shoulder on the facing (pennon) side. A third run
    // (slot null) wears none. The run's name and count live in hover, READ
    // and The Glass; the badge is pixels only, so a postcard shows no words.
    _layoutRibbonMark(frameGeometry) {
        const ribbon = this.workflowRibbon;
        const slot = Number.isInteger(ribbon?.slot) ? ribbon.slot : null;
        const { dx, dy, bounds } = frameGeometry || {};
        if (slot === null || departedTableau(this) || (this._zoom || 1) < ARTIFACT_MIN_ZOOM
            || !bounds || !Number.isFinite(dx) || !Number.isFinite(dy)) {
            this._ribbonMark = null;
            return;
        }
        const stamp = workflowRibbonStamp(slot, this.thoughtRepoAccent());
        if (!stamp) {
            this._ribbonMark = null;
            return;
        }
        const mark = this._ribbonMarkState || (this._ribbonMarkState = { kind: 'workflow-ribbon', stamp: null, x: 0, y: 0 });
        mark.stamp = stamp;
        const west = /w$/.test(DIRECTIONS[this.direction] || '');
        const height = Math.max(1, bounds.maxY - bounds.minY);
        mark.x = Math.round(west ? dx + bounds.minX - 1 - stamp.width : dx + bounds.maxX + 2);
        mark.y = Math.round(dy + bounds.minY + height * 0.3);
        this._ribbonMark = mark;
    }

    _ribbonRecord() {
        return this._markStampRecord(this._ribbonMark, 'ribbon', markRecordId(this, 'ribbon', 'workflow-ribbon:'));
    }

    // Spec 04 §2.2 / §2.4 — this lead's Report Cairn (`_cairnSpec`, the
    // renderer's admitted cairn: units or bundle, and the side it won), one
    // cached stamp painted in this body's own depth slot right after it on
    // both backends, so it is lit, graded and occluded with its owner. It
    // stands where the side puts it at this frame's placement; when the
    // set-down artifact (higher in Spec 04 precedence) holds those texels,
    // the cairn takes the other side, else it is not drawn.
    _layoutCairnMark(frameGeometry) {
        const spec = this._cairnSpec;
        if (!spec || this.moving || departedTableau(this) || (this._zoom || 1) < ARTIFACT_MIN_ZOOM) {
            this._cairnMark = null;
            return;
        }
        const stamp = reportCairnStamp(spec);
        if (!stamp) {
            this._cairnMark = null;
            return;
        }
        const west = /w$/.test(DIRECTIONS[this.direction] || '');
        const place = side => reportCairnRect({
            footX: this._placeX,
            footY: this._placeY,
            west,
            side,
            width: stamp.width,
            height: stamp.height,
        });
        const side = spec.side === 'facing' ? 'facing' : 'trailing';
        let rect = place(side);
        const artifact = this._artifactMark;
        const held = artifact ? { x: artifact.x, y: artifact.y, w: ARTIFACT_SIZE, h: ARTIFACT_SIZE } : null;
        if (rectsOverlap(rect, held)) {
            rect = place(side === 'facing' ? 'trailing' : 'facing');
            if (rectsOverlap(rect, held)) {
                this._cairnMark = null;
                return;
            }
        }
        const mark = this._cairnMarkState || (this._cairnMarkState = { kind: 'report-cairn', stamp: null, x: 0, y: 0 });
        mark.stamp = stamp;
        mark.x = rect.x;
        mark.y = rect.y;
        this._cairnMark = mark;
    }

    _cairnRecord() {
        return this._markStampRecord(this._cairnMark, 'cairn', markRecordId(this, 'cairn', 'report-cairn:'));
    }

    // One small prop stamp riding this body's depth slot as its own record
    // (the carried artifact, the workflow ribbon, the Report Cairn). Like the
    // carried lantern, its id is not `agent:`-prefixed, so it stays a shared
    // individual texture outside the packed agent frame atlas.
    _markStampRecord(mark, slot, id) {
        if (!mark?.stamp || !this._gpuFrameRecord) return null;
        const stamp = mark.stamp;
        const records = this._markGpuRecords || (this._markGpuRecords = {});
        const record = records[slot] || (records[slot] = {
            sx: 0, sy: 0, alpha: 1, elevation: 0.34, occluder: 0, emissive: 0, ownerSlot: 0,
            material: 0, materialSource: null, occluderSource: null, sourceKind: 'individual',
        });
        record.id = id;
        record.stableKey = id;
        record.textureKey = stamp.__cvArtifactKey || stamp.__cvGroundKey || `${slot}:${mark.kind}`;
        record.textureRevision = record.textureKey;
        record.source = stamp;
        record.sourceWidth = stamp.width;
        record.sourceHeight = stamp.height;
        record.sw = record.width = stamp.width;
        record.sh = record.height = stamp.height;
        record.x = mark.x;
        record.y = mark.y;
        return record;
    }

    // W3-D — the PairAffinity ally nod (the renderer's pass of two allies):
    // stamped on the motion clock, whatever clock the caller holds.
    triggerAllyNod() {
        if (this.motionScale <= 0) return;
        this._allyNodStart = this._motionNowMs();
    }

    // S12 — the grade albedo marks take on the ungraded resident overlay, as
    // the signature clasp does; the Canvas world pass grades its own pixels.
    get _lightGrade() {
        return this.gpuWorldEnabled ? (this.overlayLightGrade || null) : null;
    }

    // The opaque row runs of the body cell this frame drew (the strip pose or
    // sheet cell, before any seat clip): a layered profile's dressed cell, an
    // action strip's own cell, else the composed sheet's. Null until loaded.
    _bodyMarkRuns(frameGeometry) {
        const cell = frameGeometry?.markCell || frameGeometry?.cell;
        if (!cell || !(cell.sw > 0) || !(cell.sh > 0)) return null;
        const pose = frameGeometry.markPose || null;
        if (this._layerProfile) {
            const owner = pose?.source || this.spriteCanvas;
            if (!validSpriteSource(owner) || typeof document === 'undefined') return null;
            const contentKey = this._sheetContentKey();
            const key = `runs|${contentKey}|${cell.sx},${cell.sy},${cell.sw},${cell.sh},${pose?.group || ''},${sourceGeneration(pose?.source)}`;
            return sheetMetadataEntry(owner, contentKey, key, () =>
                measureCellRowRuns(this._dressedCell(cell, pose), { ...cell, sx: 0, sy: 0 }));
        }
        const source = pose?.source || this.spriteCanvas;
        return measureCellRowRuns(source, cell, source === this.spriteCanvas ? this._sheetContentKey() : null);
    }

    // W3-D — strict-D8 earned patina (mended cloak hem stitches, salt at the
    // cuff) and weather acting (rain-darkened shoulders, freezing breath).
    // Every mark is laid on the drawn cell's own opaque rows (`bodyMarkPixels`)
    // one texel in from the silhouette, so none lands on transparent ground;
    // colours come from ART_RAMPS under this frame's grade (`_lightGrade`).
    // A half-scale crowd body carries none; a seated or ground-sitting body
    // has no hem or cuff to mark; falling snow never darkens the shoulders;
    // the breath puff shows on a still body at z >= 2 on the motion clock.
    _drawPatinaAndWeatherBody(ctx, frameGeometry) {
        const geometry = frameGeometry;
        if (!ctx || !geometry || geometry.lod || (Number(geometry.drawScale) || 1) < 1) return;
        const { dx, dy } = geometry;
        if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
        const zoom = this._zoom || 1;
        const patina = zoom >= ARTIFACT_MIN_ZOOM ? this._patina : null;
        const weather = this._weather || null;
        const seated = geometry.seated === true || Boolean(this._seatedSeat?.());
        const stitches = seated ? 0 : Math.min(4, Math.max(0, Math.trunc(Number(patina?.mendedStitches) || 0)));
        const saltCuff = !seated && patina?.saltCuff === true;
        const precipitating = (weather?.type === 'rain' || weather?.type === 'storm') && (Number(weather.precipitation) || 0) > 0.15;
        const shoulders = Boolean(precipitating && !seated && !this._weatherFrozen(weather));
        const breath = weather?.freezing === true && zoom >= 2 && this.motionScale > 0 && !this.moving
            && DIRECTIONS[this.direction] !== 'n';
        if (!stitches && !saltCuff && !shoulders && !breath) return;
        const runs = this._bodyMarkRuns(geometry);
        if (!runs) return;
        const west = /w$/.test(DIRECTIONS[this.direction] || '');
        const marks = bodyMarkPixels(runs, { shoulders, stitches, saltCuff, breath, west });
        const grade = this._lightGrade;
        const ox = Math.round(dx);
        const oy = Math.round(dy);
        ctx.save();
        const baseAlpha = ctx.globalAlpha;
        if (marks.shoulders.length) {
            ctx.globalAlpha = baseAlpha * RAIN_SHOULDER_ALPHA;
            ctx.fillStyle = gradeTone(ART_RAMPS.slate[0], grade);
            for (const run of marks.shoulders) ctx.fillRect(ox + run.x, oy + run.y, run.w, 1);
            ctx.globalAlpha = baseAlpha;
        }
        if (marks.stitches.length) {
            ctx.fillStyle = gradeTone(ART_RAMPS.snow[3], grade);
            for (const px of marks.stitches) ctx.fillRect(ox + px.x, oy + px.y, 1, 1);
        }
        if (marks.cuff.length) {
            ctx.fillStyle = gradeTone(ART_RAMPS.snow[2], grade);
            for (const px of marks.cuff) ctx.fillRect(ox + px.x, oy + px.y, 1, 1);
        }
        if (marks.mouth) {
            const seed = routineHash(this.agent?.id || '');
            const phaseMs = ((this._motionNowMs() + (seed % BREATH_CYCLE_MS)) % BREATH_CYCLE_MS + BREATH_CYCLE_MS) % BREATH_CYCLE_MS;
            if (phaseMs < BREATH_PUFF_MS) {
                const dirX = west ? -1 : 1;
                const late = phaseMs >= BREATH_PUFF_MS / 2;
                const mx = ox + marks.mouth.x + dirX;
                const my = oy + marks.mouth.y;
                ctx.fillStyle = gradeTone(ART_RAMPS.snow[3], grade);
                ctx.globalAlpha = baseAlpha * (late ? 0.22 : 0.45);
                if (late) ctx.fillRect(west ? mx - 4 : mx + 2, my - 2, 3, 2);
                else ctx.fillRect(west ? mx - 1 : mx, my, 2, 1);
            }
        }
        ctx.restore();
    }

    _queueCandleRecord() {
        const mark = this._queueCandleMark();
        if (!mark || !this._gpuFrameRecord) return null;
        const stamp = mark.stamp;
        // SD-2 — a wait's own mark: the sun's shade never dims it (`shadeExempt`).
        const record = this._candleRecord || (this._candleRecord = { sx: 0, sy: 0, alpha: 1, elevation: 0.3, occluder: 0, shadeExempt: true });
        record.id = record.stableKey = markRecordId(this, 'candle', 'agent:', ':queue-candle');
        stampRecord(record, stamp, 'agent-ground:', stamp.__cvGroundKey);
        record.x = mark.x;
        record.y = mark.y;
        // The flame and cream cap read by night; wax and dish are lit like
        // any prop (a small constant, never a pulse).
        record.emissive = stamp.__cvGroundKey.includes(':lit:') ? 0.3 : 0;
        return record;
    }

    // Plan 2.5 — the selected agent's chevron over the head. It lifts one
    // texel on the `selection` pulse band (the claimant the old ring used) and
    // holds still under reduced motion.
    _drawSelectionChevron(ctx, contentTopY) {
        const lift = pulseBand01Frame('selection', this.statusAnim * 20, this.motionScale) > 0.5 ? 1 : 0;
        drawSelectionChevron(ctx, this._placeX, contentTopY, this._zoom || 1, this.motionScale > 0 ? lift : 0);
    }

    // Top edge for head-anchored labels (bubbles, emotes, glyphs). The
    // selected agent's labels clear its chevron so nothing crosses the body.
    _labelTopY(contentTopY, zoom = this._zoom || 1) {
        return this.selected ? contentTopY - selectionChevronClearance(zoom) - 1 : contentTopY;
    }

    // X-ray pass: re-blits the body cell exactly as this frame laid it out
    // (same pose, same V7 placement) with alpha, so a selected agent stays
    // visible behind a building's front-half. Avoids the full-sprite-sheet
    // blit that drawing via SpriteRenderer.drawSilhouette would produce
    // against multi-direction agent sheets.
    drawXraySilhouette(ctx, mode = 'selected', occluders = null, contextReady = false) {
        return this.withBridgeLift(() => this._drawXraySilhouetteAtScreenPosition(ctx, mode, occluders, contextReady));
    }

    _xrayPalette(mode) {
        return mode === 'working' ? XRAY_PALETTES.working : XRAY_PALETTES.selected;
    }

    _getXraySilhouetteCanvas(body, dstW, dstH, mode) {
        return getXraySilhouetteCanvas(this, body, dstW, dstH, mode);
    }

    _getBudgetImpostorPoseCell() {
        return getBudgetImpostorPoseCell(this);
    }

    _drawXraySilhouetteAtScreenPosition(ctx, mode = 'selected', occluders = null, contextReady = false) {
        drawXraySilhouetteAtScreenPosition(this, ctx, mode, occluders, contextReady);
    }

    setGpuWorldEnabled(enabled, divisor = 1) {
        this._bodyFxDivisor = enabled ? divisor : 1;
        if (!enabled) this._ritualDownbeatGpuOwned = false;
        this.gpuOverlayRenderer.setEnabled(enabled);
    }

    getGpuWorldRecords() {
        this._ritualDownbeatGpuOwned = false;
        this._forgeContact = null;
        const records = this.gpuOverlayRenderer.getRecords();
        const body = this._gpuFrameRecord;
        if (!body) return records;
        const layer = this._layerFrame;
        const geometry = body.frameGeometry;
        const weapon = layer && !layer.sheathed && geometry
            ? equipmentRecordBuilder.call(this, body, layer, geometry) : null;
        const stones = this._seatStoneStamps();
        const backMarks = [
            weapon && weapon('back'),
            this._claudeHaloRecord() || this._providerRegaliaRecord(),
            this._cosWingsRecord(),
        ].filter(Boolean);
        const weaponBack = backMarks.length > 1 ? backMarks : (backMarks[0] || null);
        const hat = layerPair(layer?.hat && layerRecord(body, layer.hat, 'head', geometry),
            this._cosCrownRecord() || this._neonPrismRecord());
        const frontWeapon = weapon && weapon('front');
        const guild = geometry?.guild;
        const ritualFx = !geometry?.lod ? this._ritualDownbeatRecord(body) : null;
        if (ritualFx) this._ritualDownbeatGpuOwned = true;
        let weaponFront = null;
        if (guild) {
            const bench = this._markStampRecord(guild.bench, 'bench', markRecordId(this, 'bench', 'guild-bench:'));
            const tool = this._markStampRecord(guild.toolMark, 'tool', markRecordId(this, 'tool', 'guild-tool:'));
            bench.alpha = body.alpha ?? 1;
            if (tool) tool.alpha = bench.alpha;
            weaponFront = [frontWeapon, bench, tool, ritualFx];
        } else weaponFront = layerPair(frontWeapon, ritualFx);
        // A literal, not a pooled object: it never escapes agentLayerRecords, so
        // V8 drops it with that loop's iterators (about 2.5 KB a call otherwise).
        return agentLayerRecords({
            body, weaponBack, hat, weaponFront,
            seatBack: layerPair(stones && this._seatStoneRecord(stones.back, 'back'), this._cosUpdraftRecord()),
            frost: this._frostTintRecord(), snow: this._snowCapRecord(),
            artifact: this._artifactRecord(), ribbon: this._ribbonRecord(),
            seatFront: stones?.front && this._seatStoneRecord(stones.front, 'front'),
            candle: this._queueCandleRecord(), tankard: this._tankardRecord(), lantern: this._lanternRecord(),
            cairn: this._cairnRecord(),
        });
    }

    // Resolve the shared strike origin, side, scale, and clock for the active
    // work downbeat so Canvas 2D and GPU Layer-5 emissive emission never drift.
    _resolveToolRitualBeatSpec(frameGeometry) {
        const ritual = visibleToolRitual(this, frameGeometry);
        if (!ritual) return null;
        const { dx, dy, bounds, drawScale } = frameGeometry || {};
        if (!bounds || !Number.isFinite(dx) || !Number.isFinite(dy)) return null;
        const animated = this.motionScale > 0 && ritual.motionEnabled !== false;
        if (!animated && this._poseCell?.source === 'strip') return null;
        const stripContact = this._workStripContact(frameGeometry);
        const atHead = ritual.pose === 'signal' || ritual.pose === 'scan';
        const height = Math.max(1, bounds.maxY - bounds.minY);
        const direction = DIRECTIONS[this.direction];
        return {
            ritual,
            animated,
            x: Math.round(stripContact?.x ?? dx + (bounds.minX + bounds.maxX) * drawScale / 2),
            y: Math.round(stripContact?.y ?? dy + (bounds.minY + height * (atHead ? 0.18 : 0.62)) * drawScale),
            side: ['sw', 'w', 'nw', 'n'].includes(direction) ? -1 : 1,
            scale: Math.max(1, Number(drawScale) || 1),
            contact: stripContact ? this._poseCell.group : null,
            now: this._poseCell?.now ?? frameGeometry.ritualNow ?? Date.now(),
            fadingAlpha: ritual.phase === 'fading' ? 0.5 : 1,
        };
    }

    // Layer-5 GPU emissive record for provider-signature 4-frame craft ritual
    // strips. Runs ahead of AgentGpuOverlayRenderer.draw so WebGPU/WebGL2 get
    // native `.emissive.png` bloom while `_drawToolRitualOverlay` skips the
    // duplicate Canvas blit (`_ritualDownbeatGpuOwned`).
    _ritualDownbeatRecord(body = this._gpuFrameRecord) {
        if (!body?.frameGeometry || this.motionScale <= 0) return null;
        const spec = this._resolveToolRitualBeatSpec(body.frameGeometry);
        if (!spec?.animated) return null;
        const resolved = resolveWorkDownbeatStrip(spec.ritual, spec.x, spec.y, {
            side: spec.side,
            scale: spec.scale,
            now: spec.now,
            contact: spec.contact,
            provider: this._ritualProvider(),
            assets: this.assets,
        });
        if (resolved?.shed) {
            // MarkGovernor already evaluated and shed this beat on the GPU path;
            // mark it GPU-owned so the Canvas overlay does not double-admit it.
            this._ritualDownbeatGpuOwned = true;
            return null;
        }
        if (!resolved?.source) return null;
        const record = this._ritualDownbeatGpuRecord || (this._ritualDownbeatGpuRecord = {
            sy: 0, elevation: 0.54, occluder: 0, emissive: 0, emissiveGate: 1, ownerSlot: 0,
            writesDepth: false, materialSource: null, occluderSource: null, sourceKind: 'individual',
        });
        record.id = `${RITUAL_FX_ID_PREFIX}${this.agent?.id}`;
        record.stableKey = record.id;
        record.material = materialClassId(resolved.materialName || 'glass-rune');
        record.textureKey = resolved.key;
        record.sidecarKey = `${resolved.key}:channels`;
        record.emissiveSource = resolved.emissive || null;
        record.textureRevision = resolved.key;
        record.sidecarRevision = resolved.key;
        record.source = resolved.source;
        record.sourceWidth = resolved.source.width;
        record.sourceHeight = resolved.source.height;
        record.sx = resolved.sx;
        record.sw = resolved.sw;
        record.sh = resolved.sh;
        record.x = resolved.x;
        record.y = resolved.y;
        record.width = resolved.width;
        record.height = resolved.height;
        record.flipX = resolved.flipX;
        record.alpha = resolved.alpha * spec.fadingAlpha * (body.alpha ?? 1);
        // The small ember reflection lives on the shared overlay. Reuse this
        // admission and alpha, including a shed or fading strike.
        if (resolved.forgeContact) this._forgeContact = { x: resolved.px, y: resolved.py, alpha: record.alpha };
        record.shadeExempt = true;
        return record;
    }

    // VQ-9 — the rate-limited frost tint on the resident path: the cold slate
    // cell the Canvas body blits (`_getFrozenTintCell`), one record over the
    // body in its own depth slot at FROZEN_TINT_ALPHA of the body's alpha.
    // A body sampling its baked gear keeps the front gear clear of the tint,
    // as the Canvas draws that gear over it.
    _frostTintRecord() {
        const tint = this._frostTint;
        const body = this._gpuFrameRecord;
        if (this.agent?.status !== AgentStatus.RATE_LIMITED) {
            if (tint || this._frostGpuRecord) this._dropFrostRefs();
            return null;
        }
        if (!tint || !body) return null;
        const canvas = this._getFrozenTintCell(tint.cell, tint.source, body.bakedGear ? tint : null);
        if (!canvas) return null;
        const record = this._frostGpuRecord || (this._frostGpuRecord = {
            sx: 0, sy: 0, elevation: 0.52, occluder: 0, emissive: 0, urgentPose: true, shadeExempt: true,
        });
        record.id = record.stableKey = markRecordId(this, 'frost', 'agent:', ':frost-tint');
        stampRecord(record, canvas, 'agent-frost:', canvas.__cvFrostKey);
        record.x = tint.dx;
        record.y = tint.dy;
        record.alpha = FROZEN_TINT_ALPHA * body.alpha;
        record.material = body.material;
        record.poseKey = body.poseKey;
        return record;
    }

    // Plan 2.3 — ground marks (contact shadow + meaningful rings) for the
    // resident depth pass; painted just before this body's record.
    getGpuGroundRecords(sequence = 0) {
        return this.gpuOverlayRenderer.getGroundRecords(sequence);
    }

    drawGpuWorldOverlay(ctx, zoom = 1, annotationMode = 'full') {
        // Compatibility entry point: callers may invoke it on duck-typed hosts
        // that only own a gpuOverlayRenderer, so the lift wrapper is optional.
        if (typeof this.withBridgeLift !== 'function') return this.gpuOverlayRenderer.draw(ctx, zoom, annotationMode);
        if (this.withBridgeLift !== AgentSprite.prototype.withBridgeLift) {
            const renderer = this.gpuOverlayRenderer;
            return this.withBridgeLift(renderer.draw.bind(renderer, ctx, zoom, annotationMode));
        }
        const lift = this._currentBridgeLift();
        if (!(lift > 0)) return this.gpuOverlayRenderer.draw(ctx, zoom, annotationMode);
        // Mirror withBridgeLift without a per-sprite callback on the resident path.
        const baseY = this.y;
        this._drawBaseY = baseY;
        this.y = baseY - lift;
        try {
            return this.gpuOverlayRenderer.draw(ctx, zoom, annotationMode);
        } finally {
            this.y = baseY;
            this._drawBaseY = null;
        }
    }

    _setGpuFrameRecord(record) {
        const profile = this._layerProfile;
        const pose = record.pose;
        this._layerFrame = null;
        let sheet = null;
        if (profile) {
            const scrub = this._layerScrub(pose);
            if (this.gpuWorldEnabled) {
                sheet = modelLayerSheet(this.assets, record.spriteId, pose?.strip, pose?.group, scrub, packGeometryPixels, pose?.cell || record.cell, record.lod, {
                    envoy: Boolean(profile.palette?.envoy),
                    sovereign: Boolean(profile.palette?.sovereign),
                });
            } else {
                const cell = pose?.cell || record.cell;
                this._layerFrame = {
                    canvas: canvasPoseCell(this.assets, profile.palette, pose?.source || this.spriteCanvas, cell, pose?.strip, scrub),
                    hat: record.hat,
                };
            }
        }
        if (sheet) {
            const original = pose?.cell || record.cell;
            const cell = this._layerCell || (this._layerCell = { sx: 0, sy: 0, sw: 0, sh: 0 });
            cell.sx = original.sx - sheet.x;
            cell.sy = original.sy - sheet.y;
            cell.sw = original.sw;
            cell.sh = original.sh;
            if (record.lod) {
                cell.sx /= 2;
                cell.sy /= 2;
                cell.sw /= 2;
                cell.sh = Math.ceil(cell.sh / 2);
            }
            const hat = record.hat;
            const lf = this._layerFrameObj || (this._layerFrameObj = { hat: null, sheathed: false });
            lf.hat = hat;
            lf.sheathed = Boolean(pose?.strip?.meta?.grip?.sheathe && !(record.frameGeometry.poseFrame >= 0));
            this._layerFrame = lf;
            const layerDesc = this._layerDesc || (this._layerDesc = { sheet: null, cell: null, palette: null });
            layerDesc.sheet = sheet;
            layerDesc.cell = cell;
            layerDesc.palette = profile.palette;
            if (record === this._gpuRecordArgs) {
                record.layer = layerDesc;
                this.gpuOverlayRenderer.setFrameRecord(record);
            } else {
                this.gpuOverlayRenderer.setFrameRecord({ ...record, layer: layerDesc });
            }
        } else {
            if (record === this._gpuRecordArgs) record.layer = null;
            this.gpuOverlayRenderer.setFrameRecord(record);
        }
        const frame = this._gpuFrameRecord;
        if (!frame?.sharedLayer && (frame?.materialSource || frame?.emissiveSource)) {
            GPU_AGENT_CHANNEL_ATLAS_RECORDS.set(this._resourceOwnerKey, {
                sw: frame.sw,
                sh: frame.sh,
                material: Boolean(frame.materialSource),
                emissive: Boolean(frame.emissiveSource),
            });
        } else {
            GPU_AGENT_CHANNEL_ATLAS_RECORDS.delete(this._resourceOwnerKey);
        }
    }

    // B.2 — the agent atlas's channel sources: one packed geometry canvas per
    // material + occluder pair (null while it packs), and the emissive
    // companion only when it carries authored emission.
    _packedGeometrySource(material, occluder) {
        return packedGeometrySource(material, occluder, this.assets);
    }

    _authoredEmissionSource(emissive) {
        return authoredEmissionSource(emissive, this.assets);
    }

    _drawFrozenTint(ctx, cell, dx, dy, source = null) {
        const tinted = this._getFrozenTintCell(cell, source);
        if (!tinted) return;
        ctx.save();
        ctx.globalAlpha *= FROZEN_TINT_ALPHA;
        ctx.drawImage(tinted, dx, dy, cell.sw, cell.sh);
        ctx.restore();
    }

    // `gear` (the frame's `{ identity, frameGeometry }`): VQ-9 — a resident
    // body bakes its front gear over the body, where the Canvas draws it over
    // the tint, so this cell leaves that gear's texels clear.
    _getFrozenTintCell(cell, source = null, gear = null) {
        const sheet = source || this.spriteCanvas;
        if (!sheet) return null;
        const key = weatherCellKey(this, 'frost', cell, source, gear);
        const cached = touchWeatherCell(key);
        if (cached) return cached;

        const canvas = document.createElement('canvas');
        canvas.width = cell.sw;
        canvas.height = cell.sh;
        const tintCtx = canvas.getContext('2d');
        tintCtx.imageSmoothingEnabled = false;
        tintCtx.drawImage(sheet, cell.sx, cell.sy, cell.sw, cell.sh, 0, 0, cell.sw, cell.sh);
        tintCtx.globalCompositeOperation = 'source-in';
        tintCtx.fillStyle = '#2e4258';   // cold slate; drawn at low alpha over the body
        tintCtx.fillRect(0, 0, canvas.width, canvas.height);
        if (gear) {
            tintCtx.globalCompositeOperation = 'destination-out';
            this._drawCodexEquipment(tintCtx, gear.identity, { ...gear.frameGeometry, dx: 0, dy: 0 }, 'front');
        }
        // The resident record's texture key: one texture per shared cell.
        canvas.__cvFrostKey = key;
        return cacheWeatherCell(key, canvas);
    }

    // EF-6 — snow on the still: a body that has stood in one place for
    // SNOW_STILL_MS while snow lies in the village (the C-W2 bucket the flora
    // props and walls carry) holds one course of it on its hat and shoulders,
    // gone the moment it moves. Weather and the body's own stillness only,
    // never its status, so it reads as weather rather than a state. A detail
    // from SNOW_CAP_MIN_ZOOM: the overview shows the body as it is.
    _snowSettled(zoom) {
        return this._stillSince != null
            && zoom >= SNOW_CAP_MIN_ZOOM
            && Date.now() - this._stillSince >= SNOW_STILL_MS
            && (this.getSnowBucket?.() || 0) > 0
            && !this._onOpenFloor
            && !departedTableau(this);
    }

    // EF-6 — one body cell's snow course (Compositor.snowCapTexels) as a
    // stamp cropped to its texels, `__cvSnowX/Y` its offset in the cell; null
    // when the cell has no level top. Cached with the frost tint cells in the
    // shared weather LRU. `gear` (a resident body whose
    // sampled sheet bakes its front gear in) clears that gear's texels, as the
    // Canvas draws the gear over the snow.
    _snowCapCell(cell, source = null, gear = null) {
        const sheet = source || this.spriteCanvas;
        if (!sheet) return null;
        const key = weatherCellKey(this, 'snow', cell, source, gear);
        const cached = touchWeatherCell(key);
        if (cached !== undefined) return cached;
        const scratch = document.createElement('canvas');
        scratch.width = cell.sw;
        scratch.height = cell.sh;
        const scratchCtx = scratch.getContext('2d', { willReadFrequently: true });
        scratchCtx.imageSmoothingEnabled = false;
        scratchCtx.drawImage(sheet, cell.sx, cell.sy, cell.sw, cell.sh, 0, 0, cell.sw, cell.sh);
        const texels = snowCapTexels(scratchCtx.getImageData(0, 0, cell.sw, cell.sh).data, cell.sw, cell.sh);
        releaseCanvasBackingStore(scratch);
        let stamp = null;
        if (texels.length) {
            let minX = cell.sw;
            let minY = cell.sh;
            let maxX = 0;
            let maxY = 0;
            for (const [x, y] of texels) {
                minX = Math.min(minX, x);
                minY = Math.min(minY, y);
                maxX = Math.max(maxX, x);
                maxY = Math.max(maxY, y);
            }
            stamp = document.createElement('canvas');
            stamp.width = maxX - minX + 1;
            stamp.height = maxY - minY + 1;
            const stampCtx = stamp.getContext('2d');
            for (const [x, y, color] of texels) {
                stampCtx.fillStyle = color;
                stampCtx.fillRect(x - minX, y - minY, 1, 1);
            }
            if (gear) {
                stampCtx.globalCompositeOperation = 'destination-out';
                this._drawCodexEquipment(stampCtx, gear.identity, { ...gear.frameGeometry, dx: -minX, dy: -minY }, 'front');
            }
            stamp.__cvSnowX = minX;
            stamp.__cvSnowY = minY;
            stamp.__cvSnowKey = key;
        }
        return cacheWeatherCell(key, stamp);
    }

    // EF-6 — the snow course on the resident path: one record over the body
    // in its own depth slot, lit as the body is lit, and redrawn on the
    // body's own pose cadence so it never parts from the hat for a frame.
    _snowCapRecord() {
        const snow = this._snowCap;
        const body = this._gpuFrameRecord;
        if (!snow) {
            if (this._snowGpuRecord) this._dropSnowRefs();
            return null;
        }
        if (!body || snow.frame !== body) return null;
        const stamp = this._snowCapCell(snow.cell, snow.source, body.bakedGear ? snow : null);
        if (!stamp) return null;
        const record = this._snowGpuRecord || (this._snowGpuRecord = {
            sx: 0, sy: 0, elevation: 0.52, occluder: 0, emissive: 0, material: SNOW_CAP_MATERIAL,
        });
        record.id = record.stableKey = markRecordId(this, 'snow', 'agent:', ':snow-cap');
        stampRecord(record, stamp, 'agent-snow:', stamp.__cvSnowKey);
        record.x = snow.dx + stamp.__cvSnowX;
        record.y = snow.dy + stamp.__cvSnowY;
        record.alpha = body.alpha;
        record.poseKey = body.poseKey;
        record.urgentPose = body.urgentPose;
        record.shadeExempt = body.shadeExempt;
        return record;
    }

    _layerScrub(pose) {
        const identity = this._layerProfile.identity;
        return !pose && this._shouldScrubBakedCodexWeapon(identity)
            ? (ctx, w, h, x, y, size) => this._clearBakedCodexSidearmPixels(ctx, w, h, identity.modelClass, x, y, size)
            : null;
    }

    _cellHead(cell, pose, scale, day) {
        const profile = this._layerProfile;
        const head = headPose(cell, pose?.group, pose?.strip?.meta.groups[pose.group].rows[0] || 0);
        const dir = Math.floor(cell.sx / DEFAULT_CELL);
        return headLayer(this.compositor, profile.palette.model, profile.accessory, profile.paletteKey,
            head.group, head.frame, dir, scale, day);
    }

    _dressedCell(cell, pose) {
        const source = pose?.source || this.spriteCanvas;
        const body = canvasPoseCell(this.assets, this._layerProfile.palette, source, cell, pose?.strip, this._layerScrub(pose));
        const hat = this._cellHead(cell, pose, 1, true);
        const dressed = bodyWithHead(body, hat);
        dressed.__cvDressedKey = [sourceGeneration(source), cell.sx, cell.sy, cell.sh, hat?.key, hat?.x, hat?.y].join('|');
        return dressed;
    }

    _getCellContentBounds(cell, pose = null) {
        if (!validSpriteSource(this.spriteCanvas)) return fallbackCellContentBounds(cell);
        // A held pose often spans dozens of draws. Compare scalar inputs
        // before constructing a key. Profile swaps clear this same map.
        const cache = this._cellBoundsCache;
        const last = cache.get('last');
        const version = this.assets?.assetVersion;
        const generation = sourceGeneration(pose?.source);
        const group = pose?.group || '';
        if (last && last.sx === cell.sx && last.sy === cell.sy && last.sw === cell.sw && last.sh === cell.sh
            && last.group === group && last.generation === generation && last.version === version) return last.bounds;
        const key = [cell.sx, cell.sy, cell.sw, cell.sh, group, generation, version].join(',');
        let bounds = cache.get(key);
        if (!bounds) {
            const contentKey = this._sheetContentKey();
            bounds = this._layerProfile
                ? sheetMetadataEntry(pose?.source || this.spriteCanvas, contentKey, contentKey+'|'+key, () =>
                    measureCellContentBounds(this._dressedCell(cell, pose), { ...cell, sx: 0, sy: 0 }))
                : measureCellContentBounds(this.spriteCanvas, cell, contentKey);
            cache.set(key, bounds);
        }
        const memo = last || {};
        if (!last) cache.set('last', memo);
        memo.sx = cell.sx;
        memo.sy = cell.sy;
        memo.sw = cell.sw;
        memo.sh = cell.sh;
        memo.group = group;
        memo.generation = generation;
        memo.version = version;
        memo.bounds = bounds;
        return bounds;
    }

    // The generation this spriteCanvas baked against. The committed profile
    // key encodes every bake input; the asset version plus the compositor's
    // source-generation stamp (absent on sheets the compositor did not bake)
    // name the sheet's pixels — a replaced base or overlay is a new
    // generation even when assetVersion holds still. A re-bake of the same
    // generation (a cache eviction behind an identical sheet) shares its
    // measured metadata.
    _sheetContentKey() {
        const sourceGeneration = this.spriteCanvas?.__cvSourceGeneration;
        return `${this._layerProfile?.boundsKey || this._spriteProfileKey}|${this.assets?.assetVersion || 0}`
            + (sourceGeneration ? `|${sourceGeneration}` : '');
    }

    // V7 — the foot anchor of one facing: `cx2` (minX + maxX) of idle row 6
    // and `maxY`, the lowest opaque row over all ten rows of that column. Every
    // cell of the facing is placed by it, so the body shows the sway the
    // artist drew and no more. Shared only by the immutable source generation.
    _stableFootAnchor(direction) {
        if (!validSpriteSource(this.spriteCanvas) || !this.spriteSheet) return FALLBACK_FOOT_ANCHOR;
        const row = footAnchorRow(this);
        if (row[direction]) return row[direction];
        const sheet = this.spriteSheet;
        const idle = this._getCellContentBounds(sheet.cell('idle', direction, 0));
        let maxY = idle.maxY;
        for (let frame = 0; frame < WALK_FRAMES; frame++) {
            maxY = Math.max(maxY, this._getCellContentBounds(sheet.cell('walk', direction, frame)).maxY);
        }
        for (let frame = 1; frame < IDLE_FRAMES; frame++) {
            maxY = Math.max(maxY, this._getCellContentBounds(sheet.cell('idle', direction, frame)).maxY);
        }
        return row[direction] = { cx2: idle.minX + idle.maxX, maxY };
    }

    _statusVisual() {
        return this._statusVisualFor(this.agent);
    }

    _statusVisualFor(agent = this.agent) {
        // Sprite-level chatting flag overrides domain status because chat lifecycle
        // is driven by IsometricRenderer, not the adapter feed.
        if (agent === this.agent && this.chatting) return STATUS_VISUALS.chatting;
        const rawStatus = agent?.status;
        const status = typeof rawStatus === 'string' ? rawStatus : (rawStatus?.value || AgentStatus.IDLE);
        return STATUS_VISUALS[status] || STATUS_VISUALS[AgentStatus.IDLE];
    }

    _runtimeHeadAccessory(identity, agent = this.agent) {
        // The effort crest always wins; otherwise a bare-head sheet wears a
        // cosmetic overlay chosen by hash(agent.id) (W8.2a). Sheets flagged
        // `headCovered` take none. Permanent — apply immediately (D2).
        const spriteId = identity?.spriteId || defaultSpriteIdForProvider(this._providerKey());
        const entry = this.compositor?.assets?.getEntry?.(spriteId) || null;
        return this._commitAccessoryImmediate(resolveHeadAccessory({
            effortAccessory: identity?.effortAccessory || null,
            allowEffort: identity?.allowRuntimeEffortAccessory !== false
                && normalizeChiefOfStaffScope(agent?.chiefOfStaffScope) !== 'global',
            agentId: agent?.id ?? null,
            headCovered: entry?.headCovered === true,
            headBare: entry?.headBare === true,
        }));
    }

    _commitAccessoryImmediate(id) {
        this._committedAccessory = id;
        return id;
    }

    // --- Variant and accessory helpers (used by draw to select sprite) ---

    /**
     * W2.3 — the agent's 0..11 crowd variant (value step × bounded robe hue
     * band). `variant % 4` is the historical variant, so value and trim hold.
     */
    _hashVariant() {
        return agentPaletteVariant(this.agent.id, this.agent.model, this._providerKey());
    }

    // --- C2 action strips (plan 2.2 / 2.3) ---

    // Resolves the authored pose for this frame, or null when the character has
    // no strip, is walking, or is doing something the strip does not author.
    // Null is the contract's fallback: the procedural overlay stays in charge.
    _actionStripPose(identity, spriteId) {
        // Under reduced motion a body never plays its walk cycle (it holds
        // the idle frame even while `moving`), so it may hold a strip's static
        // row too: the waiting villager keeps its raised hand (7.3).
        const travelling = this.moving && this.motionScale > 0;
        if (travelling) return this._running && this.animState === 'walk' ? this._runStripPose(identity, spriteId) : null;
        if (departedTableau(this) || this.animState !== 'idle') return null;
        let group = this.chatting ? 'talk' : this.actionStripGroup();
        if (!group) return null;
        const strip = demandActionStrip(this.assets, spriteId,
            this.gpuWorldEnabled && !this._layerProfile ? STRIP_WITH_COMPANIONS : undefined);
        if (!strip?.image || !strip.meta) return null;
        const now = Date.now();
        // A Tavern patron whose strip authors the drink drinks instead of
        // sitting (same seated body; the strip draws its own tankard).
        // AG-4 — between sips a long-waiting patron sets its tankard beside it.
        if (group === 'doze' && !strip.meta.groups?.doze && strip.meta.groups?.sit) group = 'sit';
        if (group === 'sit' && this._seatedSeat()?.building === 'tavern' && this._stripAuthors(strip.meta, 'drink')
            && !this._tankardRestsBetweenSips(now)) group = 'drink';
        // Profiles without an authored `gaze` group fall back to `read`; `plan` falls back to `think`.
        if (group === 'gaze' && !strip.meta.groups?.gaze && strip.meta.groups?.read) group = 'read';
        if (group === 'plan' && !strip.meta.groups?.plan && strip.meta.groups?.think) group = 'think';
        const frame = this._actionStripFrame(strip.meta, group, now);
        // The smith turns the billet in the raised recoil hand during a
        // whole-call breather. An admitted ritual always owns its contact.
        const inspecting = group === 'strike' && frame === 'hold' && this._lastBuildingType === 'forge'
            && atWorkstation(this) && !this._admittedWorkStripGroup() && this.motionScale > 0
            && strip.meta.groups.strike?.contactFrame === 3;
        const cell = resolveActionFrame(strip.meta, group, this.direction, inspecting ? 4 : frame);
        if (!cell) return null;
        const frameIndex = cell.sy / strip.meta.cell - strip.meta.groups[group].rows[0];
        return { group, cell, source: this._actionStripSource(identity, spriteId, strip), strip, now, frameIndex, inspecting };
    }

    // W8.7 — the run cycle's cell for the stride frame (`_advanceWalkAnimation`
    // turns it every RUN_PIXELS_PER_FRAME of travel, so the feet keep pace).
    _runStripPose(identity, spriteId) {
        const strip = this._runStrip(spriteId);
        if (!strip) return null;
        const cell = resolveActionFrame(strip.meta, RUN_STRIP_GROUP, this.direction, this.frame);
        if (!cell) return null;
        const frameIndex = cell.sy / strip.meta.cell - strip.meta.groups[RUN_STRIP_GROUP].rows[0];
        return { group: RUN_STRIP_GROUP, cell, frameIndex, source: this._actionStripSource(identity, spriteId, strip), strip, now: Date.now() };
    }

    _actionStripSource(identity, spriteId, strip) {
        if (this._layerProfile) return strip.image;
        return this.compositor?.stripFor(`${spriteId}|${strip.path || 'actions'}`, strip.image, {
            baseSpriteId: spriteId,
            paletteKey: identity?.paletteKey || this._providerKey(),
            paletteVariant: this._hashVariant(),
            runtimeAccessory: this._runtimeHeadAccessory(identity, this.agent),
            teamTrim: this._teamTrimAccent(),
            cellSize: Number(strip.meta.cell) || DEFAULT_CELL,
            outline: true,
            envoy: Boolean(this.agent?.isRemote),
            sovereign: usesSovereignLivery(this.agent?.chiefOfStaffScope, identity),
        }) || strip.image;
    }

    // W8.7 — the frame within the pose's strip group when the profile authors
    // the held-weapon hand for that group (`codexPoseGripped`), else -1.
    _poseGripFrame(spriteId, pose) {
        if (!codexPoseGripped(spriteId, pose.group)) return -1;
        const rows = pose.strip?.meta?.groups?.[pose.group]?.rows;
        if (!Array.isArray(rows)) return -1;
        const stripCell = Number(pose.strip.meta.cell) || DEFAULT_CELL;
        return Math.floor(pose.cell.sy / stripCell) - Number(rows[0]);
    }

    _sustainedWorkStripGroup(building = undefined) {
        // Facing and drawing both need the whole-call classification. Only
        // cache the tool/building answer. Movement and crew waits stay live.
        const agent = this.agent;
        if (building === undefined || typeof agent?.currentTool !== 'string' || !agent.currentTool) {
            return AgentMotionController._sustainedWorkStripGroup.call(this, building);
        }
        if ((this.moving && this.motionScale > 0) || agent.status !== AgentStatus.WORKING
            || this.visitRole || isWaitingOnCrew(agent)) return null;
        const cached = this._workStripMemo;
        if (cached && cached.tool === agent.currentTool && cached.building === building) return cached.group;
        const group = AgentMotionController._sustainedWorkStripGroup.call(this, building);
        this._workStripMemo = { tool: agent.currentTool, building, group };
        return group;
    }

    // The strip's contact point for this facing in world texels, or null: the
    // manifest group's `contact` map holds the contact frame's hand joint in
    // cell px, keyed by short direction.
    _workStripContact(frameGeometry) {
        const cell = this._poseCell;
        if (cell?.source !== 'strip' || !WORK_STRIP_GROUPS.has(cell.group) || !frameGeometry) return null;
        if (frameGeometry.guild?.contact) return frameGeometry.guild.contact;
        const point = cell.meta?.groups?.[cell.group]?.contact?.[DIRECTIONS[this.direction]];
        const scale = Number(frameGeometry.drawScale) || 1;
        if (Array.isArray(point)) return { x: frameGeometry.dx + point[0] * scale, y: frameGeometry.dy + point[1] * scale };
        // No authored point: the body's hand height, still never a procedural tool.
        const bounds = frameGeometry.bounds || { minX: 0, maxX: 0, minY: 0, maxY: 0 };
        return {
            x: frameGeometry.dx + ((bounds.minX + bounds.maxX) / 2) * scale,
            y: frameGeometry.dy + (bounds.minY + (bounds.maxY - bounds.minY) * 0.62) * scale,
        };
    }

    /**
     * The body cell this sprite last drew: the authored strip cell when a pose
     * resolved, otherwise the base sheet cell. `canvas` is the bitmap the cell
     * belongs to. Null before the first draw.
     */
    currentPoseCell() {
        return this._poseCell;
    }

    // 2.4 — the bounded personal signature. `family` is the canonical sprite
    // family, so the mark stays subordinate to the model silhouette: the same
    // index under a different body is a different signature. Resolved once per
    // family change; the identity hash and the twelve palette variants above
    // are untouched.
    signature(family = null) {
        // Impostor paths draw before the hero path has pinned a family, so the
        // fallback resolves the same canonical sprite family rather than a
        // provider default: one agent keeps one mark through every LOD.
        const key = family ? String(family) : (this._signatureFamily || this._canonicalSpriteFamily());
        if (!this._signature || this._signatureFamily !== key) {
            this._signatureFamily = key;
            this._signature = agentSignature(this.agent?.id, key);
        }
        return this._signature;
    }

    _canonicalSpriteFamily() {
        const identity = agentVisualIdentity(this.agent);
        return identity.spriteId || defaultSpriteIdForProvider(this._providerKey());
    }

    /** Accent tone for the signature clasp: team trim first, sovereign gold for Global CoS, then provider trim. */
    signatureAccent() {
        const team = this._teamTrimAccent();
        if (team) return team;
        if (normalizeChiefOfStaffScope(this.agent?.chiefOfStaffScope) === 'global') return ART_RAMPS.trimGold[2];
        return this._providerTrimColor();
    }

    // 2.4 — one stamp for every distance. Screen-fixed cell size (1 px at
    // overview, 2 px from zoom 2). Static band: no pulse, no timer, identical
    // under reduced motion. Plan 2.5 / S12 — the clasp is a detail mark: only
    // at z >= 3 or on the selected body, so clustered bodies never stack
    // 3–4 chips; on the ungraded resident overlay it takes the C2 grade.
    _drawSignatureMark(ctx, frameGeometry) {
        const { dx, dy, bounds, drawScale } = frameGeometry || {};
        if (!bounds || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
        const zoom = this._zoom || 1;
        if (zoom < SIGNATURE_MIN_ZOOM && !this.selected) return;
        const width = Math.max(1, bounds.maxX - bounds.minX);
        const height = Math.max(1, bounds.maxY - bounds.minY);
        const grade = this.gpuWorldEnabled ? this.overlayLightGrade : null;
        ctx.save();
        ctx.translate(
            Math.round(dx + (bounds.minX + width * 0.3) * drawScale),
            Math.round(dy + (bounds.minY + height * 0.46) * drawScale),
        );
        ctx.scale(1 / zoom, 1 / zoom);
        drawAgentSignature(ctx, this.signature(), {
            x: 0,
            y: 0,
            pixel: zoom >= 2 ? 2 : 1,
            ink: gradeTone('#150f0c', grade),
            accent: gradeTone(this.signatureAccent(), grade),
        });
        ctx.restore();
    }

    // 2.5 — a snapshot miniature for lifecycle cues: the child's own idle row
    // cropped to content and copied as pixels, so a dispatch or a return never
    // holds a live reference to a sprite the renderer may dispose. Returns null
    // until the character sheet is loaded; callers retry.
    captureMiniature(size = 14) {
        const profile = this._layerProfile;
        const envoy = Boolean(this.agent?.isRemote);
        const identity = profile?.identity || agentVisualIdentity(this.agent);
        const sovereign = usesSovereignLivery(this.agent?.chiefOfStaffScope, identity);
        let portrait = profile && avatarIdleCell(this.compositor, profile.palette.model, profile.paletteKey,
            profile.palette.variant, profile.accessory, this._teamTrimAccent(), { envoy, sovereign });
        if (!portrait && !this.spriteCanvas && this.compositor?.accessoryImage) {
            const provider = this._providerKey();
            portrait = avatarIdleCell(this.compositor, identity.spriteId || defaultSpriteIdForProvider(provider), identity.paletteKey || provider,
                this._hashVariant(), this._runtimeHeadAccessory(identity, this.agent), this._teamTrimAccent(), { envoy, sovereign });
        }
        const source = portrait || this.spriteCanvas || (!this.compositor?.accessoryImage && this._composeBaseSheet());
        if (!source) return null;
        const sheet = source === this.spriteCanvas && this.spriteSheet ? this.spriteSheet : new SpriteSheet(source);
        const cell = portrait ? { sx: 0, sy: 0, sw: portrait.width, sh: portrait.height } : sheet.cell('idle', 0, 0);
        const bounds = this._cellContentBoundsOf(source, cell);
        const cropW = Math.max(1, bounds.maxX - bounds.minX + 1);
        const cropH = Math.max(1, bounds.maxY - bounds.minY + 1);
        const scale = Math.max(1, Math.round(size)) / cropH;
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(cropW * scale));
        canvas.height = Math.max(1, Math.round(cropH * scale));
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(source, cell.sx + bounds.minX, cell.sy + bounds.minY, cropW, cropH, 0, 0, canvas.width, canvas.height);
        return {
            agentId: this.agent?.id || null,
            canvas,
            signature: this.signature(),
            accent: this.signatureAccent(),
        };
    }

    // The composed base sheet for this agent's profile, resolved through the
    // shared Compositor cache. A child dispatched before its first draw has no
    // spriteCanvas yet, and it must still leave as itself.
    _composeBaseSheet() {
        if (!this.compositor) return null;
        const identity = agentVisualIdentity(this.agent);
        const provider = this._providerKey();
        return this.compositor.spriteFor(
            identity.spriteId || defaultSpriteIdForProvider(provider),
            identity.paletteKey || provider,
            this._hashVariant(),
            this._runtimeHeadAccessory(identity, this.agent),
            this._teamTrimAccent(),
            {
                outline: !this._shouldScrubBakedCodexWeapon(identity),
                envoy: Boolean(this.agent?.isRemote),
                sovereign: usesSovereignLivery(this.agent?.chiefOfStaffScope, identity),
            },
        );
    }

    // 2.5 — one static receive beat while a child's return lands here. Static
    // band: a held mark for a bounded window, identical under reduced motion,
    // and neutral — a child returned, which is not a claim that it succeeded.
    setReceiveBeat(now = Date.now(), duration = RECEIVE_BEAT_MS) {
        this._receiveBeatUntil = now + Math.max(0, duration);
    }

    _drawReceiveBeat(ctx, frameGeometry) {
        if (!(this._receiveBeatUntil > Date.now())) return;
        const { dx, dy, bounds, drawScale } = frameGeometry || {};
        if (!bounds || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
        const width = Math.max(1, bounds.maxX - bounds.minX);
        const height = Math.max(1, bounds.maxY - bounds.minY);
        const zoom = this._zoom || 1;
        ctx.save();
        ctx.translate(
            Math.round(dx + (bounds.minX + width * 0.5) * drawScale),
            Math.round(dy + (bounds.minY + height * 0.34) * drawScale),
        );
        ctx.scale(1 / zoom, 1 / zoom);
        drawEventShape(ctx, 'child-return', -8, -8, 1, '#e7d3a0');
        ctx.restore();
    }

    // Foreign miniature sheets share exact source/cell bounds without
    // polluting the instance's committed generation cache.
    _cellContentBoundsOf(source, cell) {
        if (source === this.spriteCanvas) return this._getCellContentBounds(cell);
        return measureCellContentBounds(source, cell);
    }

    // --- Provider / model helpers ---

    _providerKey(agent = this.agent) {
        return providerPaletteKey(agent);
    }

    // The craft ritual family a villager's work downbeats draw: its resolved
    // visual identity's palette (so a hosted model — `zai/glm-5.4` on
    // OpenCode, `kimi-k3.1-pro` on OMP — strikes its own authored ritual),
    // else its CLI provider. Both the Canvas overlay and the GPU Layer-5
    // record read this one key.
    _ritualProvider() {
        const agent = this.agent;
        if (!agent) return null;
        const cached = this._drawProfile;
        const paletteKey = cached && cached.id === agent.id && cached.model === agent.model
            && cached.effort === agent.effort && cached.provider === agent.provider
            && cached.chiefOfStaffScope === agent.chiefOfStaffScope
            ? cached.paletteKey
            : (agentVisualIdentity(agent)?.paletteKey || this._providerKey());
        return paletteKey && ritualOverlayIdForProvider(paletteKey) ? paletteKey : agent.provider;
    }

    // --- Utility helpers ---

    _hash(str) {
        let hash = 0;
        for (let i = 0; i < str.length; i++) {
            hash = ((hash << 5) - hash) + str.charCodeAt(i);
            hash |= 0;
        }
        return hash;
    }

    _noise(seed, salt) {
        const n = Math.sin((seed + salt) * 12.9898) * 43758.5453;
        return n - Math.floor(n);
    }

    // --- Status / UI overlay drawing ---

    // W3.1–W3.7 — the thought column, painted from the same ThoughtColumn
    // geometry and base point the renderer reserved: head bubble (or long-wait
    // clock), up to two older lines above it, and — when the renderer
    // displaced the column or lifted it over a roof — a one-pixel elbow leader
    // back to the speaker in the T1 grammar. Two phases, so the thought layer
    // strikes every leader before any column and a leader passes under a
    // bubble, never across its text. Static band: placement changes only when
    // the layout commits a new candidate; reduced motion paints the same frame.
    _drawStatus(ctx, phase) {
        if (this.decisionFocusMuted) return;
        // T1 — an action-needed head carries its beacon and attention plate;
        // the Activity Panel carries its words.
        if (isAttentionStatus(this.agent?.status)) return;
        const lateral = this.bubbleLateral || 0;
        const clampX = this.bubbleClampX || 0;
        const slot = this.bubbleSlot || 0;
        const occluded = this.bubbleOccluded === true;
        const leader = lateral !== 0 || clampX !== 0 || slot !== 0 || occluded;
        if (phase === THOUGHT_PAINT.LEADER && !leader) return;
        // The reservation pass built this frame's thread; the column phase
        // consumes it.
        const thread = this._statusThread || this._activityThread();
        if (phase === THOUGHT_PAINT.COLUMN) this._statusThread = null;
        // The long-wait clock is a glyph, not speech: it reports how long this
        // agent has been blocked and stays available even when the agent has
        // said nothing we can attribute.
        const useClock = this._shouldUseLongWaitClock();
        if (!useClock && !thread.length) return;
        // W3.7 — merged only into a fully identical column (thread and
        // attribution), whose representative draws it once with a ×N count.
        if (this.bubbleMergedInto && !this.selected) return;
        const repoAccent = useClock ? null : this.thoughtRepoAccent();
        const tag = !useClock && (lateral !== 0 || clampX !== 0 || occluded) ? this.thoughtSpeakerTag() : '';
        const column = layoutThoughtColumn(
            this._paintColumn || (this._paintColumn = createThoughtColumn()),
            thread, useClock, Boolean(repoAccent), tag.length, this.bubbleMergedCount || 1,
            this._thoughtHistoryLimit ?? THOUGHT_HISTORY_LIMIT,
            this._thoughtHeadMaxText ?? THOUGHT_HEAD.maxText,
        );
        const shiftX = thoughtLateralShift(column, lateral) + clampX;
        const slotShift = -slot * THOUGHT_STACK_STEP;
        const head = thread[0] || null;
        const accent = head?.accent || this._statusVisual().color;
        const s = 1 / (this._zoom || 1);
        ctx.save();
        // W3.2 — the reserved anchor and base, so the painted column is the
        // reserved one (the body's snapped x differs by under a pixel).
        ctx.translate(this._thoughtAnchorX ?? this._placeX, this.bubbleBaseY);
        ctx.scale(s, s);
        snapScreenOrigin(ctx);
        const geo = leader
            ? thoughtLeader(THOUGHT_LEADER_SCRATCH, column, shiftX, slotShift,
                occluded ? this.bubbleAnchorDy : THOUGHT_LEADER_TIP)
            : null;
        if (phase === THOUGHT_PAINT.LEADER) {
            leaderCtx = ctx;
            elbowLeaderFills(fillLeaderRect, geo.x, geo.fromY, 0, geo.toY, accent);
            leaderCtx = null;
        } else {
            const tailX = geo ? geo.tailX : 0;
            ctx.translate(shiftX, slotShift);
            if (useClock) this._drawLongWaitClock(ctx, accent, tailX);
            else this._drawThoughtHead(ctx, column, head, accent, tailX, repoAccent, tag);
            if (column.historyCount) this._drawThoughtHistory(ctx, column, thread);
        }
        ctx.restore();
    }

    // The thought layer (WorldFrameRenderer): every placed thought, on the
    // ungraded upper overlay of both backends, after the per-agent marks. A
    // speaker the depth pass hid behind a building keeps its body occluded;
    // only its column is admitted, over the building's crown (W3.4).
    drawThought(ctx, zoom, phase) {
        if (this.bubbleSlot == null || departedTableau(this) || this.chatting) return;
        this._zoom = zoom;
        this._drawStatus(ctx, phase);
    }

    // W3.6 — the repo pennant colour (the Harbor ship's and the sidebar's for
    // the same repo), re-read once a second so a re-slotted pennant follows.
    thoughtRepoAccent() {
        const project = this.agent?.projectPath || '';
        if (!project) return null;
        const now = Date.now();
        if (this._repoChipProject !== project || !(now < this._repoChipCheckAt)) {
            this._repoChipProject = project;
            this._repoChipAccent = repoProfile(project).accent || null;
            this._repoChipCheckAt = now + 1000;
        }
        return this._repoChipAccent;
    }

    thoughtSpeakerTag() {
        const name = this.agent?.name || this.agent?.displayName || '';
        // EF-4 — beside the live roster a fleet's shared words drop away
        // (lane-01-light → 01L); a lone sprite keeps the first three letters.
        if (this.getSpeakerTag) return this.getSpeakerTag(name) || '';
        if (name !== this._speakerTagName) {
            this._speakerTagName = name;
            this._speakerTag = speakerTagFor(name);
        }
        return this._speakerTag || '';
    }

    _drawLongWaitClock(ctx, accentColor, tailX = 0) {
        const top = THOUGHT_HEAD.centerY - THOUGHT_HEAD.height / 2;
        paintThoughtPlate(ctx, -THOUGHT_CLOCK_WIDTH / 2, top, THOUGHT_CLOCK_WIDTH, THOUGHT_HEAD.height, {
            trim: accentColor, tail: THOUGHT_HEAD.tail, tailX,
        });
        // The turn-sand hourglass motif, not an anti-aliased clock face.
        drawOutlinedMotif(ctx, 'turn-sand', -4, Math.round(THOUGHT_HEAD.centerY) - 4, { color: accentColor });
    }

    // Head bubble: [repo pennant][speaker tag][line][×N] with the provenance
    // dot in the trailing corner. The trim ring keeps the model trim; nothing
    // in it is a status hue.
    _drawThoughtHead(ctx, column, head, accentColor, tailX, repoAccent, tag) {
        const left = -column.headWidth / 2;
        const top = column.headTop;
        const cy = THOUGHT_HEAD.centerY;
        // Reasoning excerpts never wear speech styling: they trail thought
        // puffs where a quote hangs its notch.
        paintThoughtPlate(ctx, left, top, column.headWidth, column.headBottom - top, {
            trim: accentColor, tail: column.puffs ? 0 : column.tail, tailX, puffs: column.puffs,
        });

        const x0 = Math.round(left);
        if (repoAccent) {
            // A 3 × 7 swallowtail pennant: six full rows, then the two points.
            const px = x0 + THOUGHT_CHIP.inset;
            const py = cy - Math.floor(THOUGHT_CHIP.height / 2);
            ctx.fillStyle = repoAccent;
            ctx.fillRect(px, py, THOUGHT_CHIP.width, THOUGHT_CHIP.height - 1);
            ctx.fillRect(px, py + THOUGHT_CHIP.height - 1, 1, 1);
            ctx.fillRect(px + THOUGHT_CHIP.width - 1, py + THOUGHT_CHIP.height - 1, 1, 1);
        }
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        if (tag) {
            ctx.font = WORLD_DISPLAY_FONT_8;
            ctx.fillStyle = LABEL_INK.textDim;
            ctx.fillText(tag, x0 + column.chipZone, cy + 0.5);
        }
        ctx.font = WORLD_BODY_FONT_11;
        // The line the column sized and cut, so it fills its box; the measured
        // fit only re-cuts glyphs a fallback face draws wider, leaving slack.
        const source = String(head?.text || '');
        const text = thoughtFittedText(source, column.headKeep, needsConfidenceMark(source, head?.confidence) ? '?' : '');
        const textMax = column.textWidth + THOUGHT_CHAR_ADVANCE - 1;
        const layout = this._bubbleLayout(ctx, text, textMax, true);
        ctx.fillStyle = LABEL_INK.text;
        this._applyReadableTextShadow(ctx);
        ctx.fillText(layout.displayText, x0 + column.textLeft, cy, textMax);
        if (column.countWidth) {
            ctx.font = WORLD_DISPLAY_FONT_8;
            ctx.fillStyle = LABEL_INK.gold;
            ctx.fillText(`x${this.bubbleMergedCount}`, x0 + column.textLeft + column.textWidth + THOUGHT_COUNT_GAP, cy + 0.5);
        }
        ctx.shadowColor = 'transparent';
        // Provenance: a 2 px mark in the trailing corner, coloured by where the
        // line came from; present only for model-authored text.
        if (head?.badge) {
            ctx.fillStyle = head.badge;
            ctx.fillRect(Math.round(left + column.headWidth) - 5, Math.round(top) + 3, 2, 2);
        }
    }

    _drawThoughtHistory(ctx, column, thread) {
        ctx.font = WORLD_BODY_FONT_11;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        for (let i = 0; i < column.historyCount; i++) {
            const entry = thread[i + 1];
            const width = column.historyWidth[i];
            const left = -width / 2;
            const cy = column.historyCenterY[i];
            const textMax = column.historyTextWidth[i] + THOUGHT_CHAR_ADVANCE - 1;
            const text = thoughtFittedText(String(entry.text || ''), column.historyKeep[i]);
            const layout = this._bubbleLayout(ctx, text, textMax, true);
            ctx.save();
            ctx.globalAlpha *= i === 0 ? 0.74 : 0.56;
            paintThoughtPlate(ctx, left, cy - THOUGHT_HISTORY.height / 2, width, THOUGHT_HISTORY.height, {
                trim: entry.accent || this._providerTrimColor(), fill: '#18120e',
            });
            ctx.fillStyle = '#d9cbb0';
            this._applyReadableTextShadow(ctx);
            ctx.fillText(layout.displayText, Math.round(left) + THOUGHT_HISTORY.pad, cy, textMax);
            ctx.restore();
        }
    }

    // Derived from the agent, not from an activity entry: a blocked agent that
    // is saying nothing still needs its wait to be visible.
    _shouldUseLongWaitClock() {
        if (this.agent?.status !== AgentStatus.WAITING) return false;
        const age = Number(this.agent?.activityAgeMs);
        return Number.isFinite(age) && age > 60_000;
    }

    static clearOverlayStampCache() {
        clearOverlayStampCache();
    }

    _drawOverlayStamp(ctx, identity, left, top, width, height, paint) {
        drawOverlayStamp(ctx, identity, left, top, width, height, paint);
    }

    // Anchored over the head (plan 2.5: never across the body). `labelTopY`
    // is the head top, already raised past the selection chevron.
    _drawChatEffect(ctx, labelTopY = null) {
        if (this.decisionFocusMuted) return;
        ctx.save();
        const s = 1 / (this._zoom || 1);
        ctx.translate(this._placeX, Number.isFinite(labelTopY) ? labelTopY : this._headTopY());
        ctx.scale(s, s);

        // A conversation is always a message, not a tool invocation.
        const visual = this._statusVisual();
        const accent = visual?.color || '#72d071';
        const bubbleY = -20;
        const w = 30;
        const h = 24;
        this._drawOverlayStamp(ctx, `chat|${accent}`, -18, bubbleY - 15, 36, 36, (ctx) => {
            // EF-1 — the thought plate's carved board with its speech notch,
            // so a conversation wears the same pixel cut as every thought.
            paintThoughtPlate(ctx, -w / 2, bubbleY - h / 2, w, h, { trim: accent, tail: THOUGHT_HEAD.tail });
            drawEventShape(ctx, 'message-scroll', -8, bubbleY - 8, 1, accent);
        });

        ctx.restore();
    }

    // C5 identity (plan 5.2; maintainer decision D2). One entry point for both
    // backends:
    //   T2 plate — selected or renderer-marked (hovered / camera focus);
    //   T4 name  — text only, and only when the renderer admitted it
    //              (overlaySlot): the top-N most recent actors per screen
    //              region at zoom >= 1.6, or every verb while READ is held;
    //              a session the operator named (`agent.userNamed`) is
    //              always admitted, even under another agent's focus;
    //   nothing  — otherwise.
    // This replaces the old rule that identity never disappears at overview
    // LOD: below 1.6 a routine name hid the body it named. Identity stays one
    // hover away and in the Sidebar, and an agent that needs the operator is
    // always named by its T1 attention plate (AttentionPlates.js).
    // Canvas — a body on a landmark's open floor (the Tavern's bar) paints
    // between the building's halves, so its name would sit under the arcade
    // redrawn over it: the frame names it after the world instead, as the
    // resident overlay names every body (WorldFrameRenderer).
    drawDeferredNameTag(ctx) {
        if ((this._onOpenFloor || this.selected) && !this.gpuWorldEnabled && !this._lowZoomImpostor) {
            if (typeof this.withBridgeLift === 'function') this.withBridgeLift(() => this._drawNameTag(ctx));
            else this._drawNameTag(ctx);
        }
    }

    _drawNameTag(ctx) {
        // XP-5 — a postcard frame names no one (the T2 and T4 stamps are
        // cached text, out of the postcard text guard's reach).
        if (postcardFrame() || (this.decisionFocusRoutine && !this.agent?.userNamed) || this.isArrivalPending()) return;
        const plate = this.selected || this.labelPlate === true;
        if (plate) {
            // S13 — `plateOffFrame`: the body is outside the visible canvas,
            // so no plate floats at the edge (the T1 edge plate or the panel
            // carries its identity).
            if (!this.plateOffFrame) this._drawNamePlate(ctx);
            return;
        }
        if (isAttentionStatus(this.agent?.status)) return;
        if (this.overlaySlot == null || !((this.labelAlpha ?? 1) > 0)) return;
        this._drawRoutineName(ctx);
    }

    // Screen px from the feet to the T2/T4 label top: below this body's own
    // ground marks (shadow, status ring, selection/hover ring) plus a 2 px gap,
    // so a label never sits on the robe hem or the ring (plan 2.5).
    identityLabelTopPx(zoom = this._zoom || 1) {
        return identityLabelTop(zoom, groundMarkDepth({
            contentWidth: this._stableContentWidth(),
            status: departedTableau(this) ? null : this.agent?.status,
            selected: this.selected,
            hovered: this.hovered,
            repo: this._repoRingColor || null,
            crew: this._crewRingColor || null,
            routineStatus: this._routineStatusAdmitted !== false,
            portalNight: this._portalNightGroundMark === true,
            cosScope: departedTableau(this) ? null : (this.agent?.chiefOfStaffScope || null),
        }));
    }

    // T2 — square plate: parchment Departure Mono on dark walnut, 1 px
    // outline, 2 px bar and 1 px top in gold (selected) or brass (hover).
    // `labelShiftX/Y` (screen px, set by the renderer's label pass) keep the
    // plate inside the visible canvas when the body stands at its edge.
    _drawNamePlate(ctx) {
        const baseName = String(this.agent?.name || this.agent?.displayName || '').trim() || 'Agent';
        // 4.8 — an earned nickname renders as a title suffix on the plate.
        const text = this.nickname ? `${baseName} ${this.nickname}` : baseName;
        const zoom = this._zoom || 1;
        const trim = this.selected ? LABEL_INK.gold : LABEL_INK.brass;
        ctx.save();
        ctx.translate(this._placeX, this._placeY);
        ctx.scale(1 / zoom, 1 / zoom);
        ctx.shadowColor = 'transparent';
        ctx.font = WORLD_BODY_FONT_11;
        const shown = fitLabelText(ctx, text, IDENTITY_LABEL.maxTextWidth);
        const width = measureLabelText(ctx, shown) + IDENTITY_LABEL.platePadLeft + IDENTITY_LABEL.platePadRight;
        const height = IDENTITY_LABEL.plateHeight;
        const left = -Math.round(width / 2) + Math.round(this.labelShiftX || 0);
        const top = this.identityLabelTopPx(zoom) + Math.round(this.labelShiftY || 0);
        this._drawOverlayStamp(ctx, `plate|${shown}|${trim}`, left, top, width, height, (c) => {
            c.fillStyle = LABEL_INK.plateOutline;
            c.fillRect(left, top, width, height);
            c.fillStyle = LABEL_INK.plate;
            c.fillRect(left + 1, top + 1, width - 2, height - 2);
            c.fillStyle = trim;
            c.fillRect(left + 1, top + 1, width - 2, 1);
            c.fillRect(left + 1, top + 1, 2, height - 2);
            c.font = WORLD_BODY_FONT_11;
            c.textAlign = 'left';
            c.textBaseline = 'alphabetic';
            c.fillStyle = LABEL_INK.text;
            c.fillText(shown, left + IDENTITY_LABEL.platePadLeft, top + IDENTITY_LABEL.plateBaseline);
        });
        ctx.restore();
    }

    // T4 — text only: no panel, border or glyph specks; an 8-tap one-pixel
    // outline keeps it legible on any ground. READ verbs wear plaque gold.
    _drawRoutineName(ctx) {
        const baseName = String(this.agent?.name || this.agent?.displayName || '').trim() || 'Agent';
        const text = this.readVerb || baseName;
        const color = this.readVerb ? WALNUT.text : LABEL_INK.text;
        const zoom = this._zoom || 1;
        ctx.save();
        ctx.translate(this._placeX, this._placeY);
        ctx.scale(1 / zoom, 1 / zoom);
        ctx.shadowColor = 'transparent';
        ctx.font = WORLD_BODY_FONT_11;
        const shown = fitLabelText(ctx, text, IDENTITY_LABEL.maxTextWidth);
        const width = measureLabelText(ctx, shown) + 2;
        const height = IDENTITY_LABEL.textHeight;
        const left = -Math.round(width / 2);
        const top = this.identityLabelTopPx(zoom) + (this.overlaySlot || 0) * IDENTITY_LABEL.slotStep;
        this._drawOverlayStamp(ctx, `name|${shown}|${color}`, left, top, width, height, (c) => {
            c.font = WORLD_BODY_FONT_11;
            c.textAlign = 'left';
            c.textBaseline = 'alphabetic';
            paintOutlinedText(c, shown, left + 1, top + IDENTITY_LABEL.textBaseline, color);
        });
        ctx.restore();
    }

    // 5.6 — the trade glyph: the authored 8×8 EventShapes motif of the current
    // tool, in the status colour with a one-pixel dark outline. At zoom 1–2
    // (relaxed 2026-11-23, operator decision), WORKING villagers with a known
    // currentTool wear it static above the head (including while walking) under
    // MarkTier.WORKING, yielding to thoughts, chat, attention/T1 plates and
    // postcards. Below zoom 1 it stays under the feet for the overview impostor.
    // W7.10b — a body in plan mode carries the plan glyph instead.
    _drawToolGlyphBadge(ctx, contentTopY = null) {
        if (postcardFrame()) return false;
        if (this.isArrivalPending?.() || departedTableau(this)) return false;
        const status = this.agent?.status;
        if (isAttentionStatus(status)) return false;
        const tool = String(this.agent?.currentTool || '').trim();
        const planMode = this._inPlanMode();
        const zoom = this._zoom || 1;
        if (Number.isFinite(contentTopY)) {
            if (zoom < 1 || zoom > 2) return false;
            if (status !== AgentStatus.WORKING || !tool) return false;
            if (shouldSuppressToolGlyphForArtifact({ walking: this.moving, zoom, hasArtifact: Boolean(this._artifactMark) })) return false;
            if (this._thoughtOwnsHead() || this.chatting) return false;
            const step = zoom >= 1.5 ? 2 : 1;
            const motifSize = 8 * step;
            const glyphX = -motifSize / 2;
            const glyphY = -(motifSize + 10);
            const boxWorld = (motifSize + 2) / zoom;
            const gate = getActiveMarkGovernor()?.admit(MarkTier.WORKING, this._placeX, contentTopY, {
                rect: {
                    x: this._placeX + (glyphX - 1) / zoom,
                    y: contentTopY + (glyphY - 1) / zoom,
                    w: boxWorld,
                    h: boxWorld,
                },
                stableKey: `tool-glyph:${this.agent?.id || ''}`,
            });
            if (gate && !gate.draw) return false;
            const building = planMode ? null : memoizedToolClassification(tool, this.agent?.currentToolInput)?.building || null;
            ctx.save();
            ctx.translate(this._placeX, contentTopY);
            ctx.scale(1 / zoom, 1 / zoom);
            snapScreenOrigin(ctx);
            drawToolGlyphBadge(ctx, {
                glyph: planMode ? PLAN_MODE_GLYPH : toolGlyphKey(tool, building),
                color: planMode ? PLAN_MODE_GLYPH_COLOR : TOOL_GLYPH_COLOR,
                x: glyphX,
                y: glyphY,
                step,
            });
            ctx.restore();
            return true;
        }
        if (!tool && !planMode) return false;
        // Reuse the live tool classification so the glyph picks the same building
        // the agent is routing toward (web -> globe, mine -> pick, etc.).
        const building = planMode ? null : memoizedToolClassification(tool, this.agent?.currentToolInput)?.building || null;
        ctx.save();
        ctx.translate(this._placeX, this._placeY);
        ctx.scale(1 / zoom, 1 / zoom);
        snapScreenOrigin(ctx);
        drawToolGlyphBadge(ctx, {
            glyph: planMode ? PLAN_MODE_GLYPH : toolGlyphKey(tool, building),
            color: planMode ? PLAN_MODE_GLYPH_COLOR : TOOL_GLYPH_COLOR,
            x: -4,
            y: this.identityLabelTopPx(zoom),
        });
        ctx.restore();
        return true;
    }

    // W7.4 (D2: repo = colour) — the repo accent for the ground-ring course:
    // the same pennant colour as the bubble's repo chip, the Harbor ship and
    // the sidebar row. An ambient mark, so the governor sheds it first under
    // pressure or in a crowded region; a departed tableau carries none.
    _repoRingAccent() {
        if (departedTableau(this)) return null;
        const accent = this.thoughtRepoAccent();
        if (!accent) return null;
        const gate = getActiveMarkGovernor()?.admit(MarkTier.AMBIENT, this.x, this.y);
        return gate && !gate.draw ? null : accent;
    }

    // The sash accent (#rrggbb) used as the secondary trim palette swap
    // target: the teammate's harness colour, else the team hash, else null
    // when the agent is not part of any team (skip swap).
    _teamTrimAccent() {
        return agentTrimAccent(this.agent);
    }

    // Archive fade progress in [0, 1]. IsometricRenderer sets
    // `_archiveAnim = { startedAt }` on agent:removed; we read it here.
    // Returns 0 (no fade) when the field is missing or malformed.
    _archiveFadeProgress(now = Date.now()) {
        const startedAt = Number(this._archiveAnim?.startedAt);
        if (!Number.isFinite(startedAt) || startedAt <= 0) return 0;
        const elapsed = now - startedAt;
        if (elapsed <= 0) return 0;
        return Math.max(0, Math.min(1, elapsed / 800));
    }

    // Brief radial sparkle puff during the first 200 ms of the fade.
    // Procedural — does not poke the shared ParticleSystem from inside draw.
    _drawArchiveSparkle(ctx, contentTopY, progress) {
        const t = Math.min(1, progress / 0.25); // first 200ms of the 800ms fade
        if (t >= 1) return;
        const visual = this._statusVisual();
        const color = visual?.color || '#f2d36b';
        const headY = Number.isFinite(contentTopY) ? contentTopY + 12 : this._placeY - 36;
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha *= (1 - t) * 0.85;
        ctx.fillStyle = color;
        // ~5 sparkle dots radiating outward from the head.
        const baseRadius = 6 + t * 22;
        for (let i = 0; i < 5; i++) {
            const angle = (i / 5) * Math.PI * 2 + t * 0.6;
            const r = baseRadius + ((i * 13) % 7);
            const sx = this._placeX + Math.cos(angle) * r;
            const sy = headY + Math.sin(angle) * r * 0.55;
            const size = 1.6 + (1 - t) * 1.2;
            drawPixelDisc(ctx, sx, sy, size);
        }
        ctx.restore();
    }

    _activityThread() {
        const now = Date.now();
        // When archiving, pin a synthetic FINAL entry at the head of the
        // thread for the duration of the fade (~800 ms). The remaining slots
        // still show the agent's most recent real activity so the player can
        // read "what they did last" while they fade out.
        const archiveProgress = this._archiveFadeProgress(now);
        if (archiveProgress > 0 && archiveProgress < 1) {
            this._pruneActivityTrail(now);
            const previous = this._captureActivitySnapshot(this.agent, now);
            const visual = this._statusVisual();
            const finalEntry = {
                kind: 'final',
                key: 'archive:final',
                text: 'FINAL',
                accent: visual?.color || '#f2d36b',
                timestamp: now,
            };
            const trail = [previous, ...this._activityTrail]
                .filter((entry) => entry && entry.text);
            const deduped = [];
            const seen = new Set();
            for (const entry of [finalEntry, ...trail]) {
                const dedupeKey = entry.key || entry.text;
                if (seen.has(dedupeKey)) continue;
                seen.add(dedupeKey);
                deduped.push({ ...entry, count: 1 });
                if (deduped.length >= ACTION_TRAIL_LIMIT + 1) break;
            }
            return deduped;
        }
        this._pruneActivityTrail(now);
        const current = this._captureActivitySnapshot(this.agent, now);
        this._activitySnapshot = current;
        if (!this._activityBubbleVisible(now)) return [];
        const all = [current, ...this._activityTrail];
        const deduped = [];
        const seen = new Set();
        for (const entry of all) {
            if (!entry?.text) continue;
            if (entry.displayUntil <= now) continue;
            const dedupeKey = entry.key || entry.text;
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);
            // Collapse consecutive same-category tool entries into the most
            // recent label suffixed with ×N.
            const last = deduped[deduped.length - 1];
            if (
                last
                && last.kind === 'tool'
                && entry.kind === 'tool'
                && last.category
                && entry.category
                && last.category === entry.category
            ) {
                last.count = (last.count || 1) + 1;
                last.text = `${this._stripRunCount(last.text)} ×${last.count}`;
                continue;
            }
            deduped.push({ ...entry, count: 1 });
            if (deduped.length >= ACTION_TRAIL_LIMIT + 1) break;
        }
        return deduped;
    }

    _stripRunCount(text) {
        return String(text || '').replace(/\s×\d+$/, '');
    }

    // Hover text for this villager's current line: the full untrimmed wording
    // when the bubble had to shorten it, plus the exact origin. Reads the
    // snapshot the sprite already computed, so hovering costs no extra work.
    dialogueTooltip() {
        const entry = this._activitySnapshot;
        if (!entry?.text || !entry.source) return '';
        const body = entry.full || entry.text;
        return `${body}\n${dialogueSourceLabel(entry)}`;
    }

    // Null when the agent has nothing attributable to say. `_activityThread`
    // already skips textless entries, so silence propagates naturally: no
    // bubble, no chip, no fabricated 'IDLE' line.
    _captureActivitySnapshot(agent = this.agent, timestamp = Date.now()) {
        const entry = this._activityEntryForAgent(agent, timestamp);
        if (entry) {
            // Source identity survives duplicate polls and temporary silence.
            // Time the display from receipt, independently for each villager.
            const key = `${entry.key}:${entry.timestamp}`;
            if (key !== this._dialogueDisplayKey) {
                this._dialogueDisplayKey = key;
                this._dialogueDisplayUntil = timestamp + DIALOGUE_BUBBLE_DISPLAY_MS;
            }
            entry.displayUntil = this._dialogueDisplayUntil;
        }
        return entry;
    }

    _activityBubbleVisible(now = Date.now()) {
        return Boolean(this._activitySnapshot?.text) && now < this._dialogueDisplayUntil;
    }

    _activityEntryForAgent(agent = this.agent, timestamp = Date.now()) {
        if (!agent) return null;
        // Agent.speech() is the only source of villager words. It returns the
        // model's own text with provenance, or null — there is no preset pool
        // and no tool label dressed as speech. A line only outlives its normal
        // window when the agent is blocked on the operator, and it says so.
        const speech = typeof agent.speech === 'function' ? agent.speech(timestamp) : null;
        if (speech?.text) {
            const currentTool = String(agent.currentTool || '').trim();
            const classified = currentTool
                ? memoizedToolClassification(currentTool, agent.currentToolInput)
                : null;
            return {
                kind: speech.kind,
                shape: speech.shape,
                key: `speech:${speech.actionId || speech.source}:${speech.text}`,
                text: speech.text,
                full: speech.full,
                source: speech.source,
                fidelity: speech.fidelity,
                redacted: speech.redacted,
                held: speech.held === true,
                badge: DIALOGUE_BADGE_COLORS[speech.kind] || null,
                accent: this._providerTrimColor(agent),
                tool: currentTool || null,
                category: classified?.category || null,
                confidence: null,
                // The moment the model wrote it, not when we polled.
                timestamp: speech.observedAt,
            };
        }
        // Nothing attributable to say: silence. Status stays legible through
        // the existing non-text affordances — the selection ring, status
        // overlays, the tool glyph, and the long-wait clock in `_drawStatus` —
        // so an agent that is merely thinking no longer emits a word.
        return null;
    }

    _rememberActivitySnapshot(entry, timestamp = Date.now()) {
        if (!entry?.text || !entry?.key) return;
        // Status is harness state, not work the agent narrated.
        if (entry.kind === 'status') return;
        this._pruneActivityTrail(timestamp);
        const latest = this._activityTrail[0];
        if (latest?.key === entry.key) {
            latest.timestamp = Number.isFinite(Number(entry.timestamp)) ? Number(entry.timestamp) : timestamp;
            latest.confidence = Number.isFinite(Number(entry.confidence)) ? Number(entry.confidence) : null;
            return;
        }
        this._activityTrail.unshift({
            kind: entry.kind || 'tool',
            // Provenance travels with the trail entry so a historical line can
            // never be redrawn with more authority than it was captured with.
            shape: entry.shape || 'bubble',
            badge: entry.badge || null,
            source: entry.source || null,
            fidelity: entry.fidelity || null,
            redacted: entry.redacted === true,
            held: entry.held === true,
            full: entry.full || null,
            key: entry.key,
            text: entry.text,
            accent: entry.accent || this._providerTrimColor(),
            tool: entry.tool || null,
            category: entry.category || null,
            confidence: Number.isFinite(Number(entry.confidence)) ? Number(entry.confidence) : null,
            timestamp: Number.isFinite(Number(entry.timestamp)) ? Number(entry.timestamp) : timestamp,
            displayUntil: entry.displayUntil,
        });
        if (this._activityTrail.length > ACTION_TRAIL_LIMIT) {
            this._activityTrail.length = ACTION_TRAIL_LIMIT;
        }
    }

    _pruneActivityTrail(now = Date.now()) {
        if (!this._activityTrail.length) return;
        this._activityTrail = this._activityTrail.filter((entry) => {
            const timestamp = Number(entry?.timestamp);
            return Number.isFinite(timestamp) && now - timestamp <= ACTION_TRAIL_TTL_MS;
        });
    }

    _bubbleLayout(ctx, text, maxWidth, anchored) {
        const source = String(text || '');
        const fontStatus = typeof document !== 'undefined' ? document.fonts?.status || 'unknown' : 'unknown';
        const key = `${source}|${maxWidth}|${ctx.font}|${anchored ? 1 : 0}|${fontStatus}`;
        if (this._bubbleLayoutCacheKey === key && this._bubbleLayoutCache) return this._bubbleLayoutCache;
        let displayText = source;
        if (source && ctx.measureText(source).width > maxWidth) {
            // Binary search the longest prefix that fits with its ellipsis, then
            // retreat to the last word boundary. The previous implementation
            // shrank one character at a time (up to 80 measureText calls) and
            // cut mid-word, which is what produced unreadable fragments like
            // 'Reclassifying supplemen…'.
            let lo = 0;
            let hi = source.length;
            while (lo < hi) {
                const mid = (lo + hi + 1) >> 1;
                if (ctx.measureText(`${source.slice(0, mid)}…`).width <= maxWidth) lo = mid;
                else hi = mid - 1;
            }
            let cut = lo;
            const boundary = source.lastIndexOf(' ', cut);
            // Only honour a boundary that keeps most of the affordable width;
            // otherwise a long unbroken token (a path, a command) would collapse.
            if (boundary > cut * 0.5) cut = boundary;
            // Never split a surrogate pair: that emits replacement junk.
            const code = source.charCodeAt(cut - 1);
            if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
            const body = source.slice(0, Math.max(1, cut)).replace(/[\s,;:.\-]+$/, '');
            displayText = `${body}…`;
        }
        const layout = {
            displayText,
            textWidth: ctx.measureText(displayText).width,
        };
        this._bubbleLayoutCacheKey = key;
        this._bubbleLayoutCache = layout;
        return layout;
    }

    _applyReadableTextShadow(ctx) {
        ctx.shadowColor = 'rgba(8, 5, 4, 0.86)';
        ctx.shadowBlur = 0;
        ctx.shadowOffsetX = 1;
        ctx.shadowOffsetY = 1;
    }

    // Head emotes for the quiet states only. Waiting-on-user, errored and
    // rate-limited heads belong to the T1 beacon and attention plate
    // (AttentionPlates.js), so those states return null here.
    _statusEmoteKind() {
        const status = this.agent?.status;
        if (isAttentionStatus(status)) return null;
        if (status === AgentStatus.COMPLETED && this._completedAtMs > 0 && Date.now() - this._completedAtMs < 4000) {
            return 'completed';
        }
        if (this.agent?.isToolFresh && !this.chatting && status === AgentStatus.WORKING) {
            return 'thinking';
        }
        return null;
    }

    // W3.1 — a placed thought column owns the head space: its home bubble
    // covers the emote row and a displaced column's leader rises through it,
    // so the quiet head glyphs stand down rather than print dots on its text.
    // When bubbles are hidden (spoken stream / overview auto), head glyphs stay visible.
    _thoughtOwnsHead() {
        if (this._thoughtBubblesDrawn === false || this.renderer?._speechDisplayPlan?.drawBubbles === false) {
            return false;
        }
        return this.bubbleSlot != null && !this.bubbleMergedInto && !this.decisionFocusMuted;
    }

    _drawStatusEmote(ctx, contentTopY) {
        if (!Number.isFinite(contentTopY)) return;
        if (this._thoughtOwnsHead()) return;
        const kind = this._statusEmoteKind();
        if (!kind) return;
        ctx.save();
        const s = 1 / (this._zoom || 1);
        ctx.translate(this._placeX, contentTopY);
        ctx.scale(s, s);
        ctx.translate(0, -14);
        snapScreenOrigin(ctx);
        if (kind === 'completed') {
            // 0.4 — the small-victory check wears the completed status's own
            // parchment stone (STATUS_VISUALS.completed), not a foreign green.
            drawOutlinedMotif(ctx, 'check', -4, -4, { color: STATUS_VISUALS.completed.color });
        } else if (kind === 'thinking') {
            this._drawThinkingDotsGlyph(ctx, '#cfd6df');
        }
        ctx.restore();
    }

    // W7.10b — plan mode: the session's `permissionMode` (Claude) or a live
    // EnterPlanMode tool call (`behavior.planMode`, any provider).
    _inPlanMode() {
        return isPlanMode(this.agent) || this.behavior?.planMode === true;
    }

    _drawPlanModeGlyph(ctx, contentTopY) {
        // Hide when a status emote or the T1 beacon owns the slot.
        if (!Number.isFinite(contentTopY)) return;
        if (!this._inPlanMode()) return;
        if (this._thoughtOwnsHead()) return;
        if (this._statusEmoteKind() || isAttentionStatus(this.agent?.status)) return;
        ctx.save();
        const s = 1 / (this._zoom || 1);
        ctx.translate(this._placeX, contentTopY);
        ctx.scale(s, s);
        // The authored EnterPlanMode motif (8×8, outlined), centred on the
        // slot the stroked set-square used: static, whole texels.
        drawToolGlyphBadge(ctx, { glyph: PLAN_MODE_GLYPH, color: PLAN_MODE_GLYPH_COLOR, x: -4, y: -26 });
        ctx.restore();
    }

    _drawRetryGlyph(ctx, contentTopY) {
        if (!Number.isFinite(contentTopY)) return;
        if (!this.behavior?.isRetryGlyphActive?.()) return;
        if (this._thoughtOwnsHead()) return;
        ctx.save();
        const s = 1 / (this._zoom || 1);
        ctx.translate(this._placeX, contentTopY);
        ctx.scale(s, s);
        // Offset right so it doesn't collide with the emote stack.
        ctx.translate(12, -14);
        ctx.fillStyle = '#f6cf60';
        drawPixelDisc(ctx, 0, 0, 4, 'retry');
        ctx.fillRect(2, -2, 3, 1);
        ctx.fillRect(4, -4, 1, 2);
        ctx.restore();
    }

    // Three 2 px pixel dots outlined in #140e0a on the snapped screen grid (no arcs).
    _drawThinkingDotsGlyph(ctx, color) {
        const animated = this.motionScale > 0;
        const moodScale = moodBehaviorMultiplier(this.agent?.mood, 'thinkDuration');
        const duration = this._modelBehavior.thinkDuration * moodScale;
        for (let i = 0; i < 3; i++) {
            // Pulse band: `intrinsic` (slow). Heavy models hold each thought
            // beat longer; reduced motion keeps the complete three-dot glyph.
            ctx.globalAlpha = animated
                ? pulseAlpha(
                    'intrinsic',
                    this.statusAnim * THINK_PULSE_FRAME_SCALE / duration + i * THINK_DOT_PHASE_FRAMES,
                    this.motionScale,
                    0.42,
                    1,
                )
                : 1;
            const dx = -6 + i * 5;
            ctx.fillStyle = '#140e0a';
            ctx.fillRect(dx - 1, -2, 4, 4);
            ctx.fillStyle = color;
            ctx.fillRect(dx, -1, 2, 2);
        }
        ctx.globalAlpha = 1;
    }

    _drawStanceOverlay(ctx, frameGeometry) {
        const status = this.agent?.status;
        if (status === AgentStatus.IDLE && !this.chatting) return;
        const { dx, dy, bounds, drawScale } = frameGeometry || {};
        if (!bounds || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
        const contentWidth = Math.max(1, bounds.maxX - bounds.minX);
        const contentHeight = Math.max(1, bounds.maxY - bounds.minY);
        const centerX = dx + (bounds.minX + bounds.maxX) * drawScale / 2;
        const handY = dy + (bounds.minY + contentHeight * 0.62) * drawScale;
        const directionKey = DIRECTIONS[this.direction] || 's';
        const sideSign = ['sw', 'w', 'nw', 'n'].includes(directionKey) ? -1 : 1;
        const handX = centerX + sideSign * contentWidth * 0.30 * drawScale;
        // Pixel grammar: snapped texel stamps, no AA arcs or strokes.
        const px = Math.round(handX);
        const py = Math.round(handY);

        if (this.chatting) {
            const wavePhase = this.motionScale > 0 ? Math.floor(Date.now() / 600) % 2 : 0;
            const waveX = centerX + (wavePhase ? sideSign : -sideSign) * contentWidth * 0.34 * drawScale;
            ctx.save();
            ctx.fillStyle = '#f2d36b';
            ctx.fillRect(Math.round(waveX) - 1, Math.round(handY) - 1, 2, 2);
            ctx.restore();
            return;
        }

        if (status === AgentStatus.WORKING && this.agent?.isToolFresh && !frameGeometry.guild) {
            // Static 2×2 work dot in the status hue, no blink.
            ctx.save();
            ctx.fillStyle = this._statusVisual()?.color || '#7be39a';
            ctx.fillRect(px - 1, py - 1, 2, 2);
            ctx.restore();
            return;
        }

        if (status === AgentStatus.WAITING && !this._statusEmoteKind()) {
            // A 7-texel stepped chevron above the head.
            ctx.save();
            ctx.fillStyle = this._statusVisual()?.color || '#df8c3f';
            const baseX = Math.round(centerX);
            const baseY = Math.round(dy + (bounds.minY - 4) * drawScale);
            for (let i = -3; i <= 3; i++) ctx.fillRect(baseX + i, baseY + (3 - Math.abs(i)), 1, 1);
            ctx.restore();
            return;
        }
    }

    // #13 — mood body-language motes on a slow cadence: distressed sheds a
    // sinking fret speck near the head, proud lets a sparkle rise above it. One
    // mote per beat (a single medium pulse per agent) and never while a tool
    // ritual is mid-gesture, so it does not stack on the working glow. Reduced
    // motion (motionScale 0) or movement fires nothing — the static head-drop /
    // lift posture is the standing cue in that case.
    _advanceMoodPostureMotes(particleSystem) {
        if (!particleSystem || this.motionScale <= 0 || this.moving || this.chatting) return;
        // Defer to the building work-gesture so only one mote source is active.
        if (this._toolRitual?.pose && this._toolRitual.phase !== 'fading') return;
        const mood = this.agent?.mood;
        const intensity = this._clamp(Number(mood?.intensity) || 0, 0, 1);
        if (!mood || intensity <= 0) return;

        let preset = null;
        let period = 0;
        // Offsets from the top of the 1:1 head (plan 2.1), not the feet.
        let dy = 10;
        if (mood.type === 'distressed') { preset = 'fretMote'; period = 2200; dy = 4; }
        else if (mood.type === 'proud') { preset = 'sparkle'; period = 3400; dy = -4; }
        else return;

        // Stagger beats per agent so a crowd does not pulse in unison.
        const offset = moteSeeds(this).moodMote % period;
        const beat = Math.floor((Date.now() + offset) / period);
        if (beat === this._moodMoteBeat) return;
        this._moodMoteBeat = beat;
        particleSystem.spawn(preset, this.x, this._headTopY() + dy, 1, { sortY: this._depthSortY ?? this.y });
    }

    // #34 — token-flow motes. While the villager is WORKING and parked, recent
    // token burn (delta of the same total LandmarkActivity._observeTokens reads)
    // becomes ambient visible life: tiny motes rise off the chest and drift
    // toward the bound building's centre, denser when the burn is hot. The
    // building palette picks the mote — beacon-gold for command/portal/
    // watchtower, parchment-green archive motes elsewhere. Pulse band:
    // these claim the `medium` particle-emission budget alongside the mood/ritual
    // motes (mutually exclusive sources, gated below). Reduced motion (motionScale
    // 0) or any in-motion/chat/ritual state emits nothing.
    _advanceTokenFlowMotes(particleSystem, frameScale = 1) {
        // Decay the burn accumulator every frame so a burst fades over ~3 s.
        if (this._tokenFlowBurn !== 0) {
            this._tokenFlowBurn *= Math.pow(0.985, Math.max(0, frameScale));
            if (this._tokenFlowBurn < 0.01) this._tokenFlowBurn = 0;
        }

        // Fold this frame's token delta into the accumulator regardless of draw
        // gating, so the burn rate reflects real work even mid-walk.
        const total = this._tokenFlowTotalNow();
        if (this._tokenFlowTotal != null && total > this._tokenFlowTotal) {
            this._tokenFlowBurn = Math.min(1, this._tokenFlowBurn + (total - this._tokenFlowTotal) / 6000);
        }
        this._tokenFlowTotal = total;

        if (!particleSystem || this.motionScale <= 0) return;
        if (this.agent?.status !== AgentStatus.WORKING || this.moving || this.chatting) return;
        // Defer to the building work-gesture / mood beats so one mote source
        // leads; token motes fill the quiet stretches between gestures.
        if (this._toolRitual?.pose && this._toolRitual.phase !== 'fading') return;
        if (this._tokenFlowBurn <= 0.04) return;

        // Cadence shortens as burn rises (~620 ms hot → ~1500 ms cool); stagger
        // per agent so a busy crowd does not pulse in unison.
        const period = 1500 - Math.round(this._clamp(this._tokenFlowBurn, 0, 1) * 880);
        const offset = moteSeeds(this).tokenFlow % period;
        const beat = Math.floor((Date.now() + offset) / period);
        if (beat === this._tokenFlowBeat) return;
        this._tokenFlowBeat = beat;

        const type = String(this._lastBuildingType || '').toLowerCase();
        const beacon = type === 'command' || type === 'portal' || type === 'watchtower';
        const preset = beacon ? 'beaconMote' : 'archiveMote';

        // Drift toward the bound building centre (world space). The mote rises
        // off the chest, so bias velocity along the chest→building vector.
        const originX = this.x;
        const originY = this._headTopY() + 18;
        let driftX = 0;
        let driftY = -0.18; // gentle default rise when the building is unknown
        const center = this._tokenFlowBuildingCenter();
        if (center) {
            const dvx = center.x - originX;
            const dvy = center.y - originY;
            const mag = Math.hypot(dvx, dvy);
            if (mag > 1) {
                driftX = (dvx / mag) * 0.28;
                driftY = (dvy / mag) * 0.28;
            }
        }

        const count = this._tokenFlowBurn > 0.5 ? 2 : 1;
        particleSystem.spawn(preset, originX, originY, count, {
            spread: 4,
            windX: driftX,
            driftY,
            sortY: this._depthSortY ?? this.y,
        });
    }

    _tokenFlowTotalNow() {
        const tokens = this.agent?.tokens;
        if (!tokens) return 0;
        const input = Number(tokens.input ?? tokens.totalInput ?? 0) || 0;
        const output = Number(tokens.output ?? tokens.totalOutput ?? 0) || 0;
        const cacheRead = Number(tokens.cacheRead ?? 0) || 0;
        const cacheCreate = Number(tokens.cacheCreate ?? tokens.cacheWrite ?? 0) || 0;
        return input + output + cacheRead + cacheCreate;
    }

    _tokenFlowBuildingCenter() {
        const building = this._buildingForType(this._lastBuildingType);
        const point = this._buildingFacingPoint(building);
        if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
        const world = tileToWorld(point.x, point.y);
        return Number.isFinite(world?.x) && Number.isFinite(world?.y) ? world : null;
    }

    // #40 — fire one relief spark when the villager leaves the storm state
    // (ERRORED/RATE_LIMITED → recovered). The straighten is carried by the bob
    // (distress drop releases as the status changes); this adds a single rising
    // green-gold burst at the head. Reduced motion (motionScale 0) spawns
    // nothing — the upright static posture is the recovery cue on its own.
    _advanceDistressRecovery(particleSystem) {
        const storming = this._isStorming();
        if (this._stormingLast && !storming && this.motionScale > 0 && particleSystem) {
            this._reliefSparkAt = Date.now();
            particleSystem.spawn('distressRelief', this.x, this._headTopY() + 8, 7, { sortY: this._depthSortY ?? this.y });
        }
        this._stormingLast = storming;
    }

    // Tool ritual pose overlay driven by RitualConductor: a small procedural
    // work gesture at hand/tool height — hammer-tick at the forge, page-turn at
    // the archive, pick-swing at the mine, scroll-unfurl at the taskboard, plus
    // a conjure (portal), signal (command), haul (harbor),
    // and scan (watchtower). No new image assets; reduced motion renders each
    // gesture as a single static frame (no swing offset, no work beat).
    _drawToolRitualOverlay(ctx, frameGeometry) {
        const gpuOwnsBeat = this.gpuWorldEnabled && this._ritualDownbeatGpuOwned;
        this._ritualDownbeatGpuOwned = false;
        const spec = this._resolveToolRitualBeatSpec(frameGeometry);
        if (!spec) return;
        const { ritual, animated, x, y, side, scale, now, contact } = spec;
        if (gpuOwnsBeat && this._forgeContact) {
            const ember = this._forgeContact;
            drawForgeContact(ctx, ember.x, ember.y, ember.alpha);
        }
        if (contact && gpuOwnsBeat) return;
        ctx.save();
        ctx.globalAlpha *= spec.fadingAlpha;
        if (!contact) {
            this._drawGestureScaled(ctx, x, y, scale, () => this._drawRitualGesture(ctx, ritual, side, animated, now));
        }
        if (animated && !gpuOwnsBeat) {
            drawWorkDownbeat(ctx, ritual, x, y, { side, scale, now, contact, provider: this._ritualProvider(), assets: this.assets });
        }
        ctx.restore();
    }

    _drawRitualGesture(ctx, ritual, side, animated, now) {
        const period = RITUAL_GESTURE_PERIOD_MS[ritual.pose] || 700;
        const offset = animated ? ritualPhaseOffset(ritual.agentId, period, now) : 0;
        const phase = animated ? ((((now + offset) % period) + period) % period) / period : 0;
        // Like the six-frame strike strip, keep the hammer down for one
        // frame (77 ms) so the entire warm peak touches the head.
        const travel = ritual.pose === 'hammer' ? Math.max(0, (phase * 6 - 1) / 5) : phase;
        const swing = travel < 0.5 ? travel * 2 : (1 - travel) * 2;
        switch (ritual.pose) {
            case 'hammer':
                this._drawHammerGesture(ctx, 0, 0, side, swing);
                break;
            case 'page':
                this._drawPageGesture(ctx, 0, 0, animated, phase);
                break;
            case 'pick':
                this._drawPickGesture(ctx, 0, 0, side, swing);
                break;
            case 'scroll':
                this._drawScrollGesture(ctx, 0, 0, swing);
                break;
            case 'conjure':
                this._drawConjureGesture(ctx, 0, 0, swing);
                break;
            case 'signal':
                this._drawSignalGesture(ctx, 0, 0, side, swing);
                break;
            case 'haul':
                this._drawHaulGesture(ctx, 0, 0, swing);
                break;
            case 'scan':
                this._drawScanGesture(ctx, 0, 0, side, swing);
                break;
        }
    }

    // Static secondary evidence; execution status and primary marks are untouched.
    _drawObservationSeal(ctx) {
        if (this.observation?.state !== 'stale' || this.staleGrouped) return;
        const emphasized = this.selected || this.hovered;
        const gate = getActiveMarkGovernor()?.admit(emphasized ? MarkTier.PRIMARY : MarkTier.SECONDARY, this.x, this.y);
        if (gate && !gate.draw) return;
        ctx.save();
        const box = this._bodyBox || DEFAULT_BODY_BOX;
        ctx.translate(this._placeX + box.right + 6, this._placeY + box.top + 12);
        ctx.scale(1 / (this._zoom || 1), 1 / (this._zoom || 1));
        ctx.globalAlpha *= gate?.alpha ?? 1;
        drawEventShape(ctx, 'stale-seal', -8, -8, 1, '#d4c9ae');
        if (emphasized && !postcardFrame()) {
            const second = Math.floor(Date.now() / 1000);
            if (this._observationSecond !== second) {
                this._observationSecond = second;
                const at = this.observation.observedAt;
                this._observationLabel = at === null ? 'Last observed time unknown' : `Last observed ${Math.max(0, second - Math.floor(at / 1000))}s ago`;
            }
            ctx.font = WORLD_BODY_FONT_11;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(this._observationLabel, 12, 0);
        }
        ctx.restore();
    }

    // Static elapsed evidence on the common Canvas/GPU overlay; epoch-second
    // bucketing shares the UI cadence without allocating a per-agent timer.
    _drawTurnSand(ctx) {
        const now = Date.now();
        const second = Math.floor(now / 1000);
        if (this._turnSandSecond !== second) {
            this._turnSandSecond = second;
            const start = this.agent?.turnStartedAt;
            const stale = this.observation?.state === 'stale';
            if (stale && this._turnFrozenAt == null) this._turnFrozenAt = this.observation.observedAt ?? now;
            const observedNow = stale ? this._turnFrozenAt : now;
            const completed = this.agent?.turnState === 'completed' || this.agent?.status === AgentStatus.COMPLETED;
            this._turnSandAge = Number.isFinite(start) && !completed ? Math.max(0, observedNow - start) : null;
            const duration = this.agent?.lastTurnDurationMs;
            if (completed && Number.isFinite(duration) && duration >= 0 && this._lastTurnShownAt == null) this._lastTurnShownAt = now;
            const last = completed && Number.isFinite(duration) && duration >= 0 && now - this._lastTurnShownAt < 10000;
            const elapsed = last ? duration : this._turnSandAge;
            const seconds = Math.floor((elapsed ?? 0) / 1000);
            this._turnSandText = elapsed === null ? null : `${last ? 'Last turn ' : ''}${seconds >= 60 ? `${Math.floor(seconds / 60)}m ` : ''}${seconds % 60}s`;
        }
        if (!this._turnSandText) return;
        const stillWork = stillWorkState(this.agent, now);
        const composingSliver = Boolean(stillWork?.showTurnSand);
        const emphasized = this.selected || this.hovered;
        const LONG_TURN_MS = 5 * 60 * 1000;
        if (!emphasized && !composingSliver && !(this._turnSandAge >= LONG_TURN_MS)) return;
        const gate = composingSliver
            ? { draw: true, alpha: 1 }
            : getActiveMarkGovernor()?.admit(emphasized ? MarkTier.PRIMARY : MarkTier.SECONDARY, this.x, this.y);
        if (gate && !gate.draw) return;
        ctx.save();
        const box = this._bodyBox || DEFAULT_BODY_BOX;
        ctx.translate(this._placeX + box.right + 8, this._placeY + box.bottom - 14);
        ctx.scale(1 / (this._zoom || 1), 1 / (this._zoom || 1));
        ctx.fillStyle = '#e7d3a0';
        if (emphasized) {
            drawEventShape(ctx, 'turn-sand', -8, -8, 1, '#e7d3a0');
            ctx.font = WORLD_BODY_FONT_11;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            const label = composingSliver ? formatComposingSliver(stillWork.elapsedMs) : this._turnSandText;
            if (!postcardFrame() && label) ctx.fillText(label, 10, 0);
        } else ctx.fillRect(-2, -3, 2, 6);
        ctx.restore();
    }

    // Shared medium-distance action vocabulary for every provider family.
    // Static geometry carries the meaning; the optional two-frame lift uses a
    // seeded per-agent medium pulse band and freezes under reduced motion.
    _drawActionPoseOverlay(ctx, frameGeometry) {
        this._drawObservationSeal(ctx);
        this._drawTurnSand(ctx);
        const poseGroup = this._poseCell?.source === 'strip' ? this._poseCell.group : null;
        // 2.3 — the authored palm holds the wait subtype; nothing else may
        // occupy the prop slot while the village is waiting for its operator.
        if (this.agent?.status === AgentStatus.WAITING_ON_USER || poseGroup === 'wait'
            || (!poseGroup && this._sealedSlipUntil > Date.now())) {
            this._drawWaitReasonProp(ctx, frameGeometry);
            return;
        }
        // AG-6 — a held distress pose is the body's one claim: no tool chip.
        if (this.moving || this._distressPose?.()) return;
        const action = typeof this._resolveAction === 'function'
            ? this._resolveAction()
            : resolveAgentAction(this.agent, { chatting: this.chatting });
        if (!action) return;
        // VQ-1a — a lead resting at the Tavern on its subagents makes no work
        // claim of its own: the rest tableau and the plaque carry the crew's.
        if (action === AgentAction.WORK && this._subagentWait?.pint === true && this.visitRole === 'rest') return;
        // SM-7 — one chip per body: a chatting body already wears the message
        // bubble over its head, so the TALK scroll prop would be a second one.
        // A muted chatter (decision focus elsewhere) shows the prop instead,
        // unless its partner, standing against it, still wears the bubble:
        // the overlapping pair would read as one body with two chips. When
        // both are muted, only the lower id of the pair keeps the prop.
        if (action === AgentAction.TALK && this.chatting) {
            if (!this.decisionFocusMuted) return;
            const partner = this.chatPartner;
            if (partner?.chatting && !partner.decisionFocusMuted) return;
            if (partner?.chatting && String(partner.agent?.id) < String(this.agent?.id)) return;
        }
        // A work strip or visible building gesture owns the hands. LOD
        // and stale frames still keep their generic fallback.
        if ((action === AgentAction.READ || action === AgentAction.WORK)
            && (holdsWorkPose(poseGroup) || visibleToolRitual(this, frameGeometry))) return;
        if ((poseGroup === 'think' || poseGroup === 'plan') && action === AgentAction.THINK) return;
        if (poseGroup === 'talk' && action === AgentAction.TALK) return;
        if (poseGroup === 'celebrate' && action === AgentAction.CELEBRATE) return;
        const { dx, dy, bounds, drawScale } = frameGeometry || {};
        if (!bounds || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
        const width = Math.max(1, bounds.maxX - bounds.minX);
        const height = Math.max(1, bounds.maxY - bounds.minY);
        const x = dx + (bounds.minX + width * .72) * drawScale;
        // Hand height, like the tool-ritual gestures (0.62): at 0.42 the prop
        // landed on the chin of every hatted or helmeted body.
        const y = dy + (bounds.minY + height * .62) * drawScale;
        const scale = Math.max(1, Number(drawScale) || 1);
        const animated = this.motionScale > 0 && this.observation?.state !== 'stale';
        const offset = ritualPhaseOffset(this.agent?.id, 640);
        const beat = animated ? Math.floor((Date.now() + offset) / 320) % 2 : 0;
        const trim = this._providerTrimColor();
        ctx.save();
        ctx.translate(Math.round(x), Math.round(y - beat));
        ctx.scale(scale, scale);
        ctx.fillStyle = trim;
        ctx.strokeStyle = trim;
        ctx.lineWidth = 1;
        if (action === AgentAction.READ) {
            ctx.fillStyle = '#f0e6c8'; ctx.fillRect(-5, -2, 4, 5); ctx.fillRect(1, -2, 4, 5);
            ctx.fillStyle = trim; ctx.fillRect(0, -2, 1, 5); ctx.fillRect(-4, -1, 2, 1); ctx.fillRect(2, -1, 2, 1);
        } else if (action === AgentAction.WORK) {
            ctx.fillRect(-4, -1, 8, 2); ctx.fillRect(2, -4, 2, 8); ctx.fillStyle = THEME.text; ctx.fillRect(-5, -3, 2, 2);
        } else if (action === AgentAction.THINK) {
            ctx.fillRect(-3, 2, 2, 2); ctx.fillRect(0, -1, 3, 3); ctx.fillRect(3, -5, 4, 4);
        } else if (action === AgentAction.TALK) {
            drawEventShape(ctx, 'message-scroll', -8, -8, 1, trim);
        } else if (action === AgentAction.CELEBRATE) {
            drawEventShape(ctx, 'release-crown', -8, -8, 1, THEME.text);
        }
        ctx.restore();
    }

    _drawWaitReasonProp(ctx, frameGeometry) {
        drawRequest(ctx, this, frameGeometry, this._sealedSlipUntil > Date.now());
    }

    // 3.3 — pixel-snapped origin + uniform scale around one gesture mark.
    _drawGestureScaled(ctx, x, y, scale, drawFn) {
        ctx.save();
        ctx.translate(Math.round(x), Math.round(y));
        ctx.scale(scale, scale);
        drawFn();
        ctx.restore();
    }

    // Forge: a hammer head that lifts and strikes down on the downbeat.
    _drawHammerGesture(ctx, x, y, sideSign, swing) {
        const bx = Math.round(x + sideSign * 3);
        const lift = Math.round(swing * 5);
        ctx.fillStyle = '#6b4a2a';
        ctx.fillRect(bx - 1, y - 6 - lift, 2, 6);
        ctx.fillStyle = '#9aa3ad';
        ctx.fillRect(bx + sideSign * 1 - 2, y - 8 - lift, 4, 3);
    }

    // Archive: two pages with a turning leaf sweeping across the open book.
    _drawPageGesture(ctx, x, y, animated, phase) {
        const bx = Math.round(x);
        const by = Math.round(y);
        ctx.fillStyle = '#3a2c1c';
        ctx.fillRect(bx - 4, by - 3, 8, 4);
        ctx.fillStyle = '#f0e6c8';
        ctx.fillRect(bx - 3, by - 3, 3, 3);
        ctx.fillRect(bx + 1, by - 3, 3, 3);
        // Turning leaf slides from right page to left across the cycle.
        const leafX = animated ? Math.round(bx + 3 - phase * 6) : bx - 2;
        ctx.fillStyle = '#fffbe9';
        ctx.fillRect(leafX, by - 3, 1, 3);
    }

    // Mine: a pickaxe arcing up then chipping down on the downbeat.
    _drawPickGesture(ctx, x, y, sideSign, swing) {
        const bx = Math.round(x + sideSign * 2);
        const lift = Math.round(swing * 4);
        ctx.fillStyle = '#5a4326';
        ctx.fillRect(bx - 1, y - 6 - lift, 2, 6);
        ctx.fillStyle = '#8a8f96';
        ctx.fillRect(bx - 3, y - 7 - lift, 6, 1);
        if (swing > 0.9) {
            ctx.fillStyle = '#ffec99';
            ctx.fillRect(bx - 1, y - 1, 2, 1);
        }
    }

    // Taskboard: a scroll that unfurls (grows) toward the downbeat.
    _drawScrollGesture(ctx, x, y, swing) {
        const bx = Math.round(x);
        const by = Math.round(y);
        const open = 2 + Math.round(swing * 4);
        ctx.fillStyle = '#caa54a';
        ctx.fillRect(bx - 4, by - 2, 1, 4);
        ctx.fillRect(bx + 3, by - 2, 1, 4);
        ctx.fillStyle = '#f0e6c8';
        ctx.fillRect(bx - 3, by - open / 2, 6, open);
    }

    // Portal: a rune ring conjured, brightening on the downbeat.
    _drawConjureGesture(ctx, x, y, swing) {
        const bx = Math.round(x);
        const by = Math.round(y - 2);
        const r = 2 + swing * 2;
        ctx.globalAlpha *= 0.4 + swing * 0.6;
        ctx.fillStyle = '#9feaff';
        drawPixelDisc(ctx, bx, by, r, 'ring');
    }

    // Command: a small banner waving side to side.
    _drawSignalGesture(ctx, x, y, sideSign, swing) {
        const bx = Math.round(x + sideSign * 2);
        const by = Math.round(y);
        ctx.fillStyle = '#6b4a2a';
        ctx.fillRect(bx, by - 5, 1, 6);
        ctx.fillStyle = '#f2d36b';
        const wave = Math.round((swing - 0.5) * 2 * sideSign);
        ctx.fillRect(bx + sideSign, by - 5, sideSign * 4 + wave, 3);
    }

    // Harbor: a crate lifted on the downbeat, set down between beats.
    _drawHaulGesture(ctx, x, y, swing) {
        const bx = Math.round(x);
        const lift = Math.round(swing * 4);
        ctx.fillStyle = '#7a5a32';
        ctx.fillRect(bx - 3, y - 4 - lift, 6, 5);
        ctx.fillStyle = '#5a4326';
        ctx.fillRect(bx - 3, y - 2 - lift, 6, 1);
    }

    // Watchtower: a hand raised to shade the eyes, scanning the horizon.
    _drawScanGesture(ctx, x, y, sideSign, swing) {
        const bx = Math.round(x + sideSign * 1);
        const by = Math.round(y + 1);
        ctx.fillStyle = '#f2d36b';
        ctx.fillRect(bx, by - 1, sideSign * 4, 2);
        if (swing > 0.85) {
            ctx.fillStyle = '#fff2a3';
            ctx.fillRect(bx + sideSign * 4, by - 2, 1, 1);
        }
    }

    // One pixel stamp for both impostors: a snapped contact shadow, the
    // provider diamond with a 1 px dark outline, the agent signature, and the
    // status cell on the apex as the topmost mark. fillRect only — no arcs,
    // no strokes, nothing anti-aliased.
    _paintImpostorStamp(ctx, { provider, statusColor, signature, accent, remote = false, cosScope = null }) {
        fillPixelEllipse(ctx, 0, 3, 7, 2, 'rgba(7, 10, 12, 0.5)');
        ctx.fillStyle = IMPOSTOR_OUTLINE;
        ctx.fillRect(-1, IMPOSTOR_TOP - 1, 2, 1);
        IMPOSTOR_HALF_WIDTHS.forEach((half, index) => {
            ctx.fillRect(-half - 1, IMPOSTOR_TOP + index, (half + 1) * 2, 1);
        });
        ctx.fillRect(-1, IMPOSTOR_TOP + IMPOSTOR_HALF_WIDTHS.length, 2, 1);
        ctx.fillStyle = provider;
        IMPOSTOR_HALF_WIDTHS.forEach((half, index) => {
            ctx.fillRect(-half, IMPOSTOR_TOP + index, half * 2, 1);
        });
        drawAgentSignature(ctx, signature, { x: 0, y: -7, pixel: 1, accent });
        if (remote) {
            // Crisp silver-blue envoy crest beside the overview diamond so
            // remote vs local counts stay legible even at survey/crowd zoom.
            ctx.fillStyle = IMPOSTOR_OUTLINE;
            ctx.fillRect(-8, IMPOSTOR_TOP - 2, 5, 5);
            ctx.fillStyle = ART_RAMPS.seaPath[3];
            ctx.fillRect(-7, IMPOSTOR_TOP - 1, 3, 1);
            ctx.fillStyle = ART_RAMPS.wetSlate[3];
            ctx.fillRect(-7, IMPOSTOR_TOP, 3, 2);
        }
        ctx.fillStyle = IMPOSTOR_OUTLINE;
        ctx.fillRect(-3, IMPOSTOR_TOP - 5, 6, 6);
        ctx.fillStyle = statusColor;
        ctx.fillRect(-2, IMPOSTOR_TOP - 4, 4, 4);
        if (cosScope) {
            if (cosScope === 'global') {
                ctx.fillStyle = ART_RAMPS.clothCrimson[1];
                ctx.fillRect(-2, IMPOSTOR_TOP - 5, 4, 1);
                ctx.fillStyle = ART_RAMPS.trimGold[2];
                ctx.fillRect(-3, IMPOSTOR_TOP - 6, 1, 2);
                ctx.fillRect(2, IMPOSTOR_TOP - 6, 1, 2);
            }
            ctx.fillStyle = cosScope === 'global' ? ART_RAMPS.trimGold[3] : '#54deff';
            ctx.fillRect(-1, IMPOSTOR_TOP - 6, 2, 1);
        }
    }

    _impostorStampArgs() {
        const visual = this._statusVisual();
        const trim = this._providerTrimColor();
        return {
            trim,
            provider: this._providerAccentColor(),
            statusColor: visual?.color || trim,
            signature: this.signature(),
            accent: this.signatureAccent(),
            remote: this.agent?.isRemote === true,
            cosScope: departedTableau(this) ? null : normalizeChiefOfStaffScope(this.agent?.chiefOfStaffScope),
        };
    }

    // Overview (zoom < 1): no body is drawn and world texels are smaller than
    // screen pixels, so the token is stamped screen-fixed in whole screen
    // pixels at the feet — minifying it would blur every edge.
    _drawLowZoomImpostor(ctx, zoom = 1) {
        const args = this._impostorStampArgs();
        const z = zoom > 0 ? zoom : 1;
        ctx.save();
        ctx.translate(this._placeX, this._placeY);
        ctx.scale(1 / z, 1 / z);
        snapScreenOrigin(ctx);
        const paint = (target) => this._paintImpostorStamp(target, args);
        if (this.gpuWorldEnabled) {
            const key = `impostor-low-zoom|${args.provider}|${args.trim}|${args.signature.key}|${args.accent}|${args.statusColor}|${args.remote ? 1 : 0}|${args.cosScope || ''}`;
            this._drawOverlayStamp(ctx, key, IMPOSTOR_BOX.left, IMPOSTOR_BOX.top, IMPOSTOR_BOX.width, IMPOSTOR_BOX.height, paint);
        } else {
            paint(ctx);
        }
        ctx.restore();
    }

    // Crowd pressure (budget mode): world-scaled on the texel grid beside
    // the 0.5× LOD bodies, so integer zoom tiers land it on whole pixels.
    _drawBudgetImpostor(ctx) {
        const args = this._impostorStampArgs();
        ctx.save();
        ctx.translate(this._placeX, this._placeY);
        const paint = (target) => this._paintImpostorStamp(target, args);
        if (this.gpuWorldEnabled) {
            const key = `impostor-budget|${args.provider}|${args.trim}|${args.signature.key}|${args.accent}|${args.statusColor}|${args.remote ? 1 : 0}|${args.cosScope || ''}`;
            this._drawOverlayStamp(ctx, key, IMPOSTOR_BOX.left, IMPOSTOR_BOX.top, IMPOSTOR_BOX.width, IMPOSTOR_BOX.height, paint);
        } else {
            paint(ctx);
        }
        ctx.restore();
    }

    _providerTrimColor(agent = this.agent) {
        const identity = agentVisualIdentity(agent);
        return identity.trim?.[0] || PROVIDER_TRIM[this._providerKey(agent)] || PROVIDER_TRIM.default;
    }

    _providerAccentColor(agent = this.agent) {
        return PROVIDER_BADGE_COLORS[this._providerKey(agent)] || PROVIDER_BADGE_COLORS.default;
    }

    _rgba(color, alpha) {
        if (color.startsWith('#') && color.length === 7) {
            const r = parseInt(color.slice(1, 3), 16);
            const g = parseInt(color.slice(3, 5), 16);
            const b = parseInt(color.slice(5, 7), 16);
            return `rgba(${r}, ${g}, ${b}, ${alpha})`;
        }
        return color;
    }

    // Plan 2.1 — the hit box is the 1:1 body actually drawn (plus a small
    // pad and the contact shadow under the feet), so a click lands on the
    // villager, not on the air where the old 1.65x giant used to stand.
    hitTest(screenX, screenY) {
        if (this.isArrivalPending()) return false;
        const box = this._bodyBox || DEFAULT_BODY_BOX;
        // V7 — test against the placement the body is drawn at (bridge lift
        // included), recomputed from the current position.
        const moving = bodyPlacementMoving(this);
        const zoom = this._zoom || 1;
        // Use the last draw's effective DPR, including its resident FX divisor.
        const dpr = this._placeDpr || 1;
        const dx = screenX - snapBodyPx(this.x, moving, zoom, dpr);
        const dy = screenY - snapBodyPx(this.y - this._currentBridgeLift(), moving, zoom, dpr);
        return dx > box.left - HIT_PAD && dx < box.right + HIT_PAD
            && dy > box.top - HIT_PAD && dy < Math.max(box.bottom, 4) + HIT_PAD;
    }
}

installDelegateMethods(AgentSprite.prototype, [
    AgentMotionController,
    CodexEquipmentRenderer,
]);

function providerMoteColor(agent) {
    const provider = String(agent?.provider || '').toLowerCase();
    const identity = agentVisualIdentity(agent);
    if (identity.trim?.[0]) return identity.trim[0];
    return PROVIDER_TRIM[provider] || PROVIDER_TRIM.default;
}

// 6.3 — familiar motes wear their provider family's shape (mage rune, engineer
// chip, oracle orb, lunar crescent, ranger arrow, cosmic star, monk hex) so a
// parent's orbiting children read as little familiars, not identical dots.
const FAMILIAR_MOTE_SHAPES = Object.freeze({
    antigravity: 'orb',
    claude: 'rune',
    codex: 'chip',
    gemini: 'orb',
    kimi: 'crescent',
    deepseek: 'arrow',
    grok: 'star',
    zai: 'hex',
});

function providerMoteShape(agent) {
    const identity = agentVisualIdentity(agent);
    if (identity.family && FAMILIAR_MOTE_SHAPES[identity.family]) {
        return FAMILIAR_MOTE_SHAPES[identity.family];
    }
    return FAMILIAR_MOTE_SHAPES[String(agent?.provider || '').toLowerCase()] || 'dot';
}

// Hard-edged row runs. A ring leaves the interior untouched, including
// the underlying body. The retry glyph opens on the right for its arrow.
function drawPixelDisc(ctx, x, y, radius, shape = 'disc') {
    const cx = Math.round(x), cy = Math.round(y), r = Math.max(1, Math.round(radius));
    for (let dy = -r; dy <= r; dy++) {
        const span = Math.floor(Math.sqrt((r + 0.25) ** 2 - dy * dy));
        if (shape === 'disc') {
            ctx.fillRect(cx - span, cy + dy, 2 * span + 1, 1);
        } else if (shape === 'crescent') {
            ctx.fillRect(cx - span, cy + dy, Math.min(span + 1, Math.max(2, r - 1)), 1);
        } else if (Math.abs(dy) === r) {
            ctx.fillRect(cx - span, cy + dy, 2 * span + 1, 1);
        } else {
            const next = Math.floor(Math.sqrt((r + 0.25) ** 2 - (Math.abs(dy) + 1) ** 2));
            const width = Math.max(1, span - next);
            ctx.fillRect(cx - span, cy + dy, width, 1);
            if (shape !== 'retry' || dy < -1 || dy > 2) ctx.fillRect(cx + span - width + 1, cy + dy, width, 1);
        }
    }
}

function drawFamiliarMoteShape(ctx, shape, x, y, radius) {
    const cx = Math.round(x), cy = Math.round(y), r = Math.max(2, Math.round(radius));
    if (shape === 'orb') return drawPixelDisc(ctx, cx, cy, r - 1, 'ring');
    if (shape === 'crescent' || shape === 'dot') return drawPixelDisc(ctx, cx, cy, r, shape === 'dot' ? 'disc' : shape);
    for (let dy = -r; dy <= r; dy++) {
        const edge = r - Math.abs(dy);
        const span = shape === 'rune' ? Math.round(edge * 0.7)
            : shape === 'arrow' ? Math.floor((dy + r) / 2)
            : shape === 'star' ? (dy === 0 ? r : 0)
            : shape === 'hex' ? Math.min(r, edge * 2)
            : r - 1;
        ctx.fillRect(cx - span, cy + dy, 2 * span + 1, 1);
    }
}

function hashPhase(value) {
    const text = String(value || '');
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
        hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    }
    return (hash >>> 0) / 4294967295;
}

function familiarMoteEntries({
    parentSprite,
    childSprites = [],
    childAgents = [],
    now = performance.now(),
    motionScale = 1,
    maxVisible = MAX_VISIBLE_FAMILIAR_MOTES,
    motes = { entries: [] },
} = {}) {
    const { entries } = motes;
    const total = childSprites.length + childAgents.length;
    const limit = Math.max(0, Math.trunc(maxVisible));
    let count = 0;
    for (let i = 0; parentSprite && i < total && count < limit; i++) {
        const child = i < childSprites.length ? childSprites[i] : childAgents[i - childSprites.length];
        if (!child) continue;
        const entry = entries[count++] ||= {};
        entry.agent = child.agent || child;
    }
    entries.length = count;
    motes.hiddenCount = parentSprite ? total - count : 0;
    const motion = motionScale === 0 ? 0 : 1;
    for (let i = 0; i < count; i++) {
        const entry = entries[i];
        const { agent } = entry;
        const base = hashPhase(agent?.id || i);
        // 6.3 — persona-shaped orbit: each familiar keeps its own altitude,
        // eccentricity, pace, and size, all seeded from its id (the motion
        // claim is unchanged: one shared medium orbit, frozen under RM).
        const persona = hashPhase(`${agent?.id || i}:persona`);
        const orbitRx = 15 + persona * 6;
        const orbitRy = 5.5 + hashPhase(`${agent?.id || i}:bob`) * 3;
        const baseY = -46 - hashPhase(`${agent?.id || i}:alt`) * 8;
        const pace = 0.75 + persona * 0.5;
        const staticAngle = (Math.PI * 2 * i) / count;
        const angle = motion
            ? staticAngle + base * Math.PI * 2 + (now / 900) * pace * (i % 2 ? -1 : 1)
            : staticAngle;
        const orbitX = Math.cos(angle) * orbitRx;
        const orbitY = baseY + Math.sin(angle) * orbitRy;
        entry.index = i;
        entry.x = parentSprite.x + orbitX;
        entry.y = parentSprite.y + orbitY;
        entry.orbitX = orbitX;
        entry.orbitY = orbitY;
        entry.radius = 3.6 + persona * 1.6;
        entry.color = providerMoteColor(agent);
        entry.shape = providerMoteShape(agent);
    }
    return motes;
}

export function familiarMoteLightSources(options = {}, sources = []) {
    const { entries } = familiarMoteEntries(options);
    const boost = options.lighting?.lightBoost ?? 1;
    const parentId = options.parentSprite?.agent?.id || 'parent';
    for (const entry of entries) sources.push({
        id: `familiar:${parentId}:${entry.agent?.id || entry.index}`,
        kind: 'spark',
        x: entry.x,
        y: entry.y,
        color: entry.color,
        radius: 24,
        alpha: 0.18,
        intensity: 0.18 * boost,
    });
    return sources;
}

export function drawFamiliarMotes(ctx, options = {}) {
    const { parentSprite, zoom = 1, lighting = null } = options;
    if (!ctx || !parentSprite) return;
    const { entries, hiddenCount } = familiarMoteEntries(options);
    if (!entries.length && hiddenCount <= 0) return;

    const lightBoost = lighting?.lightBoost ?? 1;
    const selectedBoost = parentSprite.selected ? 1.4 : 1;
    const scale = 1 / (zoom || 1);

    ctx.save();
    ctx.translate(parentSprite.x, parentSprite.y);
    ctx.scale(scale, scale);
    snapScreenOrigin(ctx);

    for (const entry of entries) {
        const { orbitX, orbitY, radius, color, shape } = entry;
        const alpha = Math.min(1, 0.58 * lightBoost * selectedBoost);

        ctx.globalAlpha = alpha;
        ctx.fillStyle = parentSprite._rgba?.(color, 0.30) || color;
        drawPixelDisc(ctx, orbitX, orbitY, radius + 3);
        ctx.globalAlpha = Math.min(1, alpha + 0.18);
        ctx.fillStyle = color;
        // 6.3 — provider-family glyph replaces the identical-dot core.
        drawFamiliarMoteShape(ctx, shape, orbitX, orbitY, radius);
        ctx.globalAlpha = Math.min(1, alpha + 0.30);
        ctx.fillStyle = '#fff3bf';
        ctx.fillRect(Math.round(orbitX - 1), Math.round(orbitY - radius + 1), 2, 2);
    }

    if (hiddenCount > 0 && !postcardFrame()) {
        ctx.globalAlpha = parentSprite.selected ? 0.98 : 0.82;
        ctx.fillStyle = 'rgba(20, 14, 10, 0.88)';
        ctx.strokeStyle = '#f6cf60';
        ctx.lineWidth = 1;
        const x = 18;
        const y = -38;
        const w = 6 + String(hiddenCount).length * 8 + 8;
        ctx.fillRect(x - w / 2, y - 7, w, 13);
        ctx.strokeRect(x - w / 2 + 0.5, y - 6.5, w - 1, 12);
        ctx.fillStyle = '#f8ead1';
        ctx.font = WORLD_DISPLAY_FONT_8;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`+${hiddenCount}`, x, y);
    }

    ctx.restore();
}
