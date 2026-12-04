import { tileKey as formatTileKey } from './TileKey.js';
import {
    agentLayerRecords, bodyWithHead, canvasPoseCell, avatarIdleCell, equipmentLayer, headLayer, headPose, layerRecord,
    modelLayerSheet, paletteIdentity, layerCacheStats, clearLayerCaches,
} from './AgentLayerRecords.js';
import { resolveObservation } from './ObservationCertainty.js';
import { drawEventShape, clearEventShapeCache } from '../shared/EventShapes.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { modelBehaviorProfile, moodBehaviorMultiplier } from '../../domain/value-objects/AgentMood.js';
import { BUILDING_DEFS, normalizeBuildingType } from '../../config/buildings.js';
import { THEME, STATUS_VISUALS, PROVIDER_HUES, WORLD_BODY_FONT_11, WORLD_DISPLAY_FONT_8 } from '../../config/theme.js';
import { ART_RAMPS } from '../../config/artPalette.js';
import { packGeometryPixels } from './gpu/GpuSceneBuilder.js';
import { agentSignature, drawAgentSignature, clearAgentSignatureCache, getModelVisualIdentity, providerPaletteKey } from '../shared/ModelVisualIdentity.js';
import { agentTrimAccent } from '../shared/TeamColor.js';
import { SpriteSheet, dirFromVelocity, resolveActionFrame, WALK_FRAMES, IDLE_FRAMES, DIRECTIONS, DEFAULT_CELL } from './SpriteSheet.js';
import { getActiveMarkGovernor, MarkTier, stillWorkState, formatComposingSliver } from './MarkGovernor.js';
import { RITUAL_GESTURE_PERIOD_MS, SCENIC_POINT_POSTURE, ritualPhaseOffset, workStripGroup } from './RitualConductor.js';
import { drawWorkDownbeat } from './WorkDownbeats.js';
import { pulseAlpha, pulseBand01Frame } from './PulsePolicy.js';
import { drawToolGlyphBadge, PLAN_MODE_GLYPH, PLAN_MODE_GLYPH_COLOR, toolGlyphKey } from './ToolGlyphBadge.js';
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
import { Compositor, agentPaletteVariant, bakeSpriteOutline, sourceGeneration, resolveHeadAccessory, snowCapTexels } from './Compositor.js';
import { fillPixelEllipse } from './PixelShapes.js';
import {
    actionNeededRingColor,
    drawGroundMarks,
    drawSelectionChevron,
    groundMarkDepth,
    resolveGroundMarks,
    routineStatusGate,
    selectionChevronClearance,
} from './AgentGroundMarks.js';
import { AgentBehaviorState } from './AgentBehaviorState.js';
import { classifyTool } from '../../domain/services/ToolIdentity.js';
import { dialogueSourceLabel } from '../../config/dialogue.js';
import { tileToWorld, worldToTile } from './Projection.js';
import { resolveUpdateRouteBuilding } from './MovementRouting.js';
import { routePersonalityFor, ROUTE_PERSONALITIES } from './Pathfinder.js';
import { bridgeCrossingTiles, bridgeLaneShift } from './MovementSteering.js';
import {
    RESOURCE_OWNERSHIP,
    registerRendererResourceEstimateProvider,
    releaseCanvasBackingStore,
    releaseCanvasMap,
    shouldEvictAtHighWater,
    unpinnedCacheKeys,
} from './CanvasBudget.js';
import { AgentAction, TravelGait, VERIFIED_CELEBRATION_MS, isPlanMode, resolveAgentAction, resolveTravelGait } from './ActionVocabulary.js';
import { isWaitingOnCrew } from '../../domain/services/StatusResolver.js';
import { AgentGpuOverlayRenderer, departedTableau } from './AgentGpuOverlayRenderer.js';
import { codexPoseGripped, codexWeaponPose, drawCodexGauntlet } from './CodexWeaponPose.js';
import { bakeWeaponFrame, rasterWeaponSource } from './WeaponFrames.js';
import { clearDetachedCodexWrench } from './CodexEngineerGrips.js';
import { REF_DT_MS, SPEED_RUNGS, snapBodyPx, speedRungIndex } from './MotionClock.js';
import { gradeTone } from './EffectStamps.js';
import { CANDLE_OFFSET, DRINK_FRAME_BY_STEP, FALLBACK_SEAT_DROP, SEAT_FACING_DIR, queueCandleStamp, seatLineOffset, seatStoneStamps, tankardLift, tankardSipStep, tankardStamp } from './RestSeats.js';
import { materialClassId } from './MaterialRegistry.js';
import { LANTERN_SET_DOWN, carriedLanternStamp } from './CarriedLantern.js';
import { NEON_PRISM_GAP, NEON_PRISM_ID_PREFIX, neonEffortPrismStamp, neonPrismHoverLift } from './NeonEffortPrism.js';
import {
    CLAUDE_HALO_ID_PREFIX,
    claudeEffortHaloStamp,
    claudeHaloHeadCenterY,
    claudeHaloHoverLift,
    isClaudeWizardIdentity,
} from './ClaudeEffortHalo.js';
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
import { AMBIENT_SCENIC_POINTS } from '../../config/scenery.js';
import { VILLAGE_GATE, inVillageMasonry } from '../../config/townPlan.js';
import {
    ERRAND_GAP_MS,
    ERRAND_LEG_TIMEOUT_MS,
    STROLL_LEG_TIMEOUT_MS,
    errandChoice,
    errandCooldownMs,
    errandDwellMs,
    precipitationFrozenFor,
    routineHash,
    sitDurationMs,
    squallShelter,
    stillWorkRoutine,
    strollDwellMs,
    strollRetryMs,
    advanceSubagentWait,
    windDownDwellMs,
    windDownStop,
} from './CrowdRoutine.js';
import { buildingWeightForHour, buildingWeightsForHour, sitScaleForHour, strollCapForHour } from './DayRoutine.js';
import { homeDistrictFor } from './HomeDistrict.js';
import { WIND_DOWN_GATE_FACING, WIND_DOWN_GATE_TILES } from './ArrivalDeparture.js';
import { postcardFrame } from './Postcard.js';

// 7.1 — a stone seat drawn under its sitter lights as masonry, not as cloth.
const SEAT_STONE_MATERIAL = materialClassId('stone');
// NL-4 — the carried lantern's record shades as fire (no key response).
const LANTERN_MATERIAL = materialClassId('fire');
// Neon's floating effort prism shades as glass-rune alongside its body.
const NEON_PRISM_MATERIAL = materialClassId('glass-rune');
// Claude wizards' behind-head arcane effort halo shares glass-rune shading.
const CLAUDE_HALO_MATERIAL = materialClassId('glass-rune');

// Plan 2.1 (C3): villagers draw at exactly one world texel per authored pixel,
// the same density as buildings, trees and tiles. Hit bounds come from the
// body actually drawn (`_bodyBox`); these are only the pre-first-draw default,
// sized to a median 1:1 body (~56 px tall, ~34 px wide).
const DEFAULT_BODY_BOX = Object.freeze({ left: -17, right: 17, top: -58, bottom: 3 });
const HIT_PAD = 3;
// S12 — the model signature clasp is a detail mark (z >= 3 or selected).
const SIGNATURE_MIN_ZOOM = 3;
// Plan 2.7 — crowd-pressure bodies use the baked 0.5x LOD sheet at world scale 1.
const CROWD_LOD_SCALE = 0.5;
// Impostor token (plan 2.1/2.7 retune): a whole-pixel provider diamond sized
// against the 1:1 body (48–75 world px) — about a third of its height, as the
// old kite was of the 82–120 px bodies. Half-widths per row from the apex
// (y = -16) to the toe (y = 2); the feet anchor is y = 0.
const IMPOSTOR_TOP = -16;
const IMPOSTOR_HALF_WIDTHS = Object.freeze([1, 2, 3, 3, 4, 5, 5, 6, 6, 7, 7, 6, 6, 5, 4, 3, 3, 2, 1]);
const IMPOSTOR_OUTLINE = '#070a0c';
// Stamp box (feet-relative) covering shadow, outline and the apex status cell.
const IMPOSTOR_BOX = Object.freeze({ left: -9, top: -22, width: 18, height: 28 });
const BUDGET_IMPOSTOR_BODY_BOX = Object.freeze({
    left: IMPOSTOR_BOX.left + 1,
    right: IMPOSTOR_BOX.left + IMPOSTOR_BOX.width - 1,
    top: IMPOSTOR_BOX.top + 1,
    bottom: 3,
});
const XRAY_SILHOUETTE_CACHE_MAX = 16;

function parseHexRgb(value) {
    const raw = String(value || '#ffffff').replace('#', '');
    return Object.freeze([
        parseInt(raw.slice(0, 2), 16) || 0,
        parseInt(raw.slice(2, 4), 16) || 0,
        parseInt(raw.slice(4, 6), 16) || 0,
    ]);
}

const XRAY_PALETTES = Object.freeze({
    working: Object.freeze({
        rim: parseHexRgb(ART_RAMPS.snow[0]),
        rimAlpha: 148,
        fill: parseHexRgb(ART_RAMPS.slate[1]),
        fillAlpha: 88,
        dither: true,
    }),
    selected: Object.freeze({
        rim: parseHexRgb(ART_RAMPS.trimGold[3]),
        rimAlpha: 245,
        fill: parseHexRgb(ART_RAMPS.trimGold[1]),
        fillAlpha: 108,
        dither: false,
    }),
});

function releaseXraySilhouetteCache(cache) {
    if (!cache || typeof cache.values !== 'function') return;
    for (const entry of cache.values()) {
        releaseCanvasBackingStore(entry?.canvas || entry);
    }
    cache.clear();
}
const WALK_PIXELS_PER_FRAME = 4.5;
// W8.7 — the authored run cycle (actionStrip group `run`, six frames, two
// strides) covers twice the walk's ground per frame, so at the top rung a
// runner turns its frame every 6 refreshes (10 fps) instead of the walk's 3:
// longer strides, calmer legs. Every rung divides it (V7 lattice).
const RUN_STRIP_GROUP = TravelGait.RUN;
const RUN_PIXELS_PER_FRAME = 9;
// W8.7 — a run starts only after this much unbroken travel on a due run (two
// walk cycles, 0.6 s at the top rung): the body sets off on walk frames, and
// a trailing walker in a file (a hold or a rung drop every few hundred ms)
// never flips between the run row and the walk sheet.
const RUN_ENTRY_PX = 2 * 6 * WALK_PIXELS_PER_FRAME;
// V7 — the distance-driven stride turns its frame a quarter refresh ahead of
// each whole-refresh boundary, so rAF timing jitter never splits a steady hold
// of 3 refreshes into 2 + 4; a quarter also clears both 120 Hz refreshes.
const STRIDE_PHASE_REFRESHES = 0.25;
// V7 — a route step shorter than this (world px) may not move a body a whole
// backing pixel at k >= 2 (a 0-px step on screen): corner and stop slivers
// fold into a neighbouring step instead.
const STEP_SLIVER_PX = 0.5;
// ±45° travel changes must persist this long before the body turns, so a
// one-tile zig-zag in an 8-connected path does not twitch the facing.
const DIRECTION_HOLD_MS = 70;
// V7 — one facing writer: the body turns one 45° column per TURN_STEP_MS.
const TURN_STEP_MS = 55;
// V7 — gait beats. On arrival the body holds its nearest contact frame (feet
// planted) before settling into idle; leaving rest it holds the push-off
// frame before the first step. Neither beat moves the body.
const STOP_BEAT_MS = 80;
const START_BEAT_MS = 60;
const PUSH_OFF_FRAME = 1;
// 7.4 — a trailing walker that gives way plants for at least
// FOLLOW_YIELD_MIN_MS (a deliberate beat, never a one-refresh stutter), at
// most FOLLOW_YIELD_MAX_MS while its queue has no walking head (a knot), and
// resumes FOLLOW_YIELD_ENTRY_PX into its contact frame. After a knot wait
// that ran to the cap it walks at least FOLLOW_YIELD_WALK_OUT_MS before it
// may give way again.
const FOLLOW_YIELD_MIN_MS = 120;
const FOLLOW_YIELD_MAX_MS = 1500;
const FOLLOW_YIELD_WALK_OUT_MS = 500;
const FOLLOW_YIELD_ENTRY_PX = 0.5;
// Behavior states of a body that reached its visit and stands at it.
const ARRIVED_BEHAVIOR_STATES = new Set(['performing', 'lingering', 'cooldown']);
// A chat begins once the approach comes within CHAT_START_PX of its partner.
// 7.4 — an approach re-aimed onto a fan place (at most one ring radius from
// a body that itself stands within CHAT_START_PX) begins it on arrival there.
const CHAT_START_PX = 35;
const CHAT_FAN_REACH_PX = CHAT_START_PX + 24;
// AP-2 — how long a chat may stay one-sided (the partner never pointed back)
// before the cleanup pass ends it and the body resumes its route.
export const ONE_SIDED_CHAT_GRACE_MS = 8000;
// Cap on mutual chats driven by an unchanged static messaging tool call so a
// lingering SendMessage snapshot cannot pin two villagers indefinitely.
export const MUTUAL_CHAT_MAX_MS = 12000;
// Camera-facing rank per direction (S, SE, E, NE, N, NW, W, SW): S/SE/SW show
// the face, E/W the profile, NE/N/NW the back. An exact reversal turns through
// the side with the higher rank, so the operator sees a face, never a back.
const FACING_FRONT_RANK = Object.freeze([2, 2, 1, 0, 0, 0, 1, 2]);
const DIR_SE = 1;
const DIR_E = 2;
const DIR_NE = 3;
const DIR_N = 4;
const DIR_NW = 5;
const DIR_W = 6;
const DIR_SW = 7;
// The facing toward a world bearing for a body at rest: a back-facing bearing
// (NE, N, NW) turns to the profile on its side, since the turned back is the
// errored body's one signature (AG-6).
function frontFacingDir(dx, dy) {
    const dir = dirFromVelocity(dx, dy);
    if (dir == null || FACING_FRONT_RANK[dir] !== 0) return dir;
    return dir === DIR_NE ? DIR_E : dir === DIR_NW ? DIR_W : dx >= 0 ? DIR_E : DIR_W;
}
// 7.3 — the facings the work and wait strips are authored for (manifest
// `directions: [se, e, w, sw]`, V7 work facings). A body about to play one
// of those strips turns to the nearest of these, since any other column
// resolves to no cell and would show the plain idle.
const STRIP_FACINGS = Object.freeze([1, 2, 6, 7]);
// V7 — per-direction foot anchors share the bounds cache under these keys.
const FOOT_ANCHOR_KEYS = Object.freeze(DIRECTIONS.map((_, direction) => `anchor:${direction}`));
// 7.1 / 7.2 — the two occupancy places outside any building. The allocator
// picks the seat (nearest free) or the queue slot (wait rank); the queue keeps
// the Command route type so a status route to Command never re-picks it.
const REST_PLACE = Object.freeze({ type: 'rest-seat', restSeats: true, visitTiles: Object.freeze([]) });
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
const PATRON_SLUMP_TIER = 3;
const PATRON_SLUMP_TEXELS = 4; // J39 — was 3
// AG-6 — the held distress poses (`_distressPose`). An errored villager
// stands with its back to the operator (DIR_N, the one column no resting
// body ever holds). A rate-limited one sits the limit out on the ground,
// facing the camera side (SE/SW): the sit strip's seat line lands
// GROUND_SIT_SEAT_DY texels below its foot point, legs forward; a profile
// without a sit strip holds its eye-shut idle cell GROUND_SIT_FALLBACK_DROP
// texels lower, clipped at the ground. Static steps.
const DISTRESS_ERRORED = 'errored';
const DISTRESS_LIMITED = 'limited';
const GROUND_SIT_SEAT_DY = 1;
const GROUND_SIT_FALLBACK_DROP = 8;
// VQ-11 — the armoured sheets (Luna, Sol and their .b) sit on a bench strip
// whose greaves show the shins hanging below the ground line; their ground
// sit clips at the seat line, on the ground, as a bench clips at its seat.
// Robes hide the shins, so the robed sheets keep their whole strip.
const GROUND_SIT_CLIPPED = new Set([
    'agent.codex.gpt56luna', 'agent.codex.gpt56luna.b', 'agent.codex.gpt56sol', 'agent.codex.gpt56sol.b',
]);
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
const QUEUE_PLACE = Object.freeze({ type: 'command', commandQueue: true, visitTiles: Object.freeze([]) });
// W4.4 / W4.8 — a scenic point as a place (the renderer's scenic shape): the
// harbour quay an errand or a wind-down walks to.
function scenicPlace(point) {
    return Object.freeze({
        type: `ambient:${point.id}`,
        label: point.reason,
        district: point.district || 'ambient',
        capacity: { ambient: 1, work: 1 },
        routeViaRoads: true,
        visitTiles: Object.freeze([{
            tileX: point.tileX,
            tileY: point.tileY,
            slotId: `ambient:${point.id}`,
            scenic: true,
            reason: point.reason,
        }]),
        containsVisitPoint: (tileX, tileY) => Math.hypot(Number(tileX) - point.tileX, Number(tileY) - point.tileY) <= 0.8,
    });
}
// VB-6 — the harbour's two loiter points stand in open water, so each quay
// place keeps its point's identity (pose, label) but stands on the quay: the
// pier landing, and the shore by the garden lamp above it. Both are walkable
// ground off every visit slot, queue file and fixture box. A stop the
// allocator or the router refuses rests at the Tavern (_crowdLegRefused).
const QUAY_STANDING_TILES = Object.freeze({
    'harbor-rail': Object.freeze({ tileX: 26, tileY: 20 }),
    'harbor-ledger': Object.freeze({ tileX: 25, tileY: 19 }),
});
export const QUAY_PLACES = Object.freeze(AMBIENT_SCENIC_POINTS
    .filter((point) => QUAY_STANDING_TILES[point.id])
    .map((point) => scenicPlace({ ...point, ...QUAY_STANDING_TILES[point.id] })));
// W4.8 — the last wind-down leg: stand inside the gate, facing out.
const GATE_PLACE = Object.freeze({
    type: 'ambient:gate-winddown',
    label: 'gate',
    district: 'gate',
    capacity: { ambient: WIND_DOWN_GATE_TILES.length, work: WIND_DOWN_GATE_TILES.length },
    routeViaRoads: true,
    visitTiles: Object.freeze(WIND_DOWN_GATE_TILES.map((tile, index) => Object.freeze({
        tileX: tile.tileX,
        tileY: tile.tileY,
        slotId: `gate-winddown:${index}`,
        scenic: true,
        reason: 'wind-down',
        facingPoint: WIND_DOWN_GATE_FACING,
    }))),
});
// How often a petitioner re-reads its queue slot (ranks move only when the
// waiting set changes), and how soon a failed seat/queue pick may retry.
const QUEUE_REFRESH_MS = 500;
const PLACE_RETRY_MS = 2000;
// AG-2 — how often a patron standing at the Tavern asks again, so it takes
// the first seat that frees.
const STAND_REFRESH_MS = 2000;
const LONG_DIRECTION_NAMES = Object.freeze({
    s: 'south', se: 'south-east', e: 'east', ne: 'north-east', n: 'north', nw: 'north-west', w: 'west', sw: 'south-west',
});
// V7 — travel speed rung per state (indices into SPEED_RUNGS): WORKING keeps
// the top rung (M27), WAITING and the other awake states walk at 1.125, IDLE
// at 0.75, and a scenic stroll at 0.5625.
const RUNG_STROLL = 0;
const RUNG_IDLE = 1;
const RUNG_WAITING = 3;
const RUNG_WORKING = 4;
const IDLE_FRAME_TICK_MS = 500;
const FIDGET_COOLDOWN_MIN_MS = 4000;
const FIDGET_COOLDOWN_RANGE_MS = 5000;
const THINK_PULSE_FRAME_SCALE = 20;
const THINK_DOT_PHASE_FRAMES = 60;
const FOOTFALL_FRAMES = new Set([0, Math.floor(WALK_FRAMES / 2)]);
// Status visuals, mood tones, and model-tier crests now live in theme.js (#1
// House Palette) so World and Dashboard share one color authority.
// 2.5 — how long the parent holds its static receive mark after a child's
// return lands. Bounded to the lifecycle cue window; no pulse is allocated, so
// reduced motion shows the identical held mark.
const RECEIVE_BEAT_MS = 1400;
// 2.2 — full ping-pong action strip cadence (`medium` band, per-agent seeded
// phase) and fallback beat step. Reduced motion holds the group's static row.
const ACTION_BEAT_MS = 600;
const ACTION_STRIP_STEP_MS = Object.freeze({
    read: 420,
    think: 440,
    celebrate: 320,
});
// 7.3 — authored work strips (relaxed 2026-11-23, operator decision):
// arrived WORKING villagers hold/cycle their tool-class work strip for the
// whole tool call on a seeded burst/pause cycle (2-3 s work, 1.5-2.5 s
// breather), while RitualConductor keeps its 6-ritual cap for sparks and
// overlays. During an admitted ritual the strip stays locked to the ritual's
// gesture period so the contact frame lands on the WorkDownbeat strike.
const WORK_STRIP_GROUPS = new Set(['strike', 'tinker', 'gaze']);
const WORK_STRIP_PERIOD_MS = Object.freeze({
    strike: 540,
    tinker: 780,
    gaze: 960,
});
const WORK_BURST_MIN_MS = 2000;
const WORK_BURST_RANGE_MS = 1001;
const WORK_BREATHER_MIN_MS = 1500;
const WORK_BREATHER_RANGE_MS = 1001;
// 7.1 / 7.2 — gentle seated and waiting idle strip cadences (relaxed
// 2026-11-23, operator decision; reduced motion and stale state hold static).
const SIT_CADENCE_MIN_MS = 1400;
const SIT_CADENCE_RANGE_MS = 801;
const WAIT_HOLD_MIN_MS = 3000;
const WAIT_HOLD_RANGE_MS = 2001;
const WAIT_BECKON_FRAME_MS = 220;
// 1-column head-glance pairs strictly within STRIP_FACINGS (SE<->E, W<->SW).
const PETITIONER_GLANCE_NEIGHBOR = Object.freeze({ 1: 2, 2: 1, 6: 7, 7: 6 });
// Explicit per-frame idle breathing bob (replaces sine rounding that evaluated
// to 0 on every IDLE frame and scenic posture).
const IDLE_BOB_BY_FRAME = Object.freeze([0, 0, -1, 0]);
// Brief head-drop recoil on a rejected push (3 s; mid-walk pushes latch until
// arrival like verified wins).
const PUSH_RECOIL_MS = 3000;
const PUSH_RECOIL_DROP_PX = 3;
const PUSH_RECOIL_LIVE_MS = 30_000;
const MID_WALK_LATCH_MAX_MS = 60_000;
// Agent actions a profile may author as a body pose. A profile without the
// group resolves no cell, so the procedural chip stays in charge.
const ACTION_STRIP_GROUPS = Object.freeze({
    [AgentAction.READ]: 'read',
    [AgentAction.THINK]: 'think',
    [AgentAction.CELEBRATE]: 'celebrate',
});
// 2.3 — how long the resolved command slip shows its wax seal. Static mark,
// bounded to the lifecycle event that earned it.
const SEALED_SLIP_MS = 1800;

// Immutable composed sheets share alpha archaeology, not body placement.
// PF-3 — every sheet is indexed twice: by canvas identity (the live sheet's
// own measurements, never evicted while the canvas lives) and by content
// generation (the committed profile key plus the asset version it baked
// against; the profile key already encodes sprite, palette, variant,
// accessory, equipment, weapon-scrub class and team trim). A re-baked sheet
// — a cache eviction behind identical pixels, fresh canvas object — inherits
// its measured cells through the generation index instead of re-scanning
// them. The generation index is bounded, least-recently-used first and never
// smaller than the live profile set; a miss there only costs the measure the
// identity index always cost.
const SHEET_CONTENT_METADATA = new Map();
const SHEET_CANVAS_METADATA = new WeakMap();

function sheetMetadataEntryLimit() {
    return Math.max(48, ACTIVE_PROFILE_REFS.size);
}

function sheetContentMetadata(contentKey) {
    let metadata = SHEET_CONTENT_METADATA.get(contentKey);
    if (metadata) {
        SHEET_CONTENT_METADATA.delete(contentKey);
        SHEET_CONTENT_METADATA.set(contentKey, metadata);
        return metadata;
    }
    metadata = new Map();
    SHEET_CONTENT_METADATA.set(contentKey, metadata);
    while (SHEET_CONTENT_METADATA.size > sheetMetadataEntryLimit()) {
        SHEET_CONTENT_METADATA.delete(SHEET_CONTENT_METADATA.keys().next().value);
    }
    return metadata;
}

function sheetCanvasMetadata(source) {
    let metadata = SHEET_CANVAS_METADATA.get(source);
    if (!metadata) {
        metadata = new Map();
        SHEET_CANVAS_METADATA.set(source, metadata);
    }
    return metadata;
}

// One metadata entry under `key`, shared across a sheet's re-bakes: the
// canvas-identity index answers first, the content generation inherits, and
// only a miss under both computes (once) and writes both.
function sheetMetadataEntry(source, contentKey, key, compute) {
    const byCanvas = sheetCanvasMetadata(source);
    let value = byCanvas.get(key);
    if (value) return value;
    const shared = contentKey != null ? sheetContentMetadata(contentKey) : null;
    if (shared) {
        value = shared.get(key);
        if (value) {
            byCanvas.set(key, value);
            return value;
        }
    }
    value = compute();
    byCanvas.set(key, value);
    if (shared) shared.set(key, value);
    return value;
}

function validSpriteSource(source) {
    return Boolean(source?.width > 0 && source?.height > 0);
}

function fallbackCellContentBounds(cell) {
    return { minX: 24, minY: 12, maxX: cell.sw - 24, maxY: cell.sh - 18 };
}

// Opaque content bounds of one cell inside an immutable composed sheet.
function measureCellContentBounds(source, cell, contentKey = null) {
    if (!validSpriteSource(source)) return fallbackCellContentBounds(cell);
    const key = `${cell.sx},${cell.sy},${cell.sw},${cell.sh}`;
    return sheetMetadataEntry(source, contentKey, key, () => {
        const scratch = document.createElement('canvas');
        scratch.width = cell.sw;
        scratch.height = cell.sh;
        const scratchCtx = scratch.getContext('2d', { willReadFrequently: true });
        scratchCtx.imageSmoothingEnabled = false;
        scratchCtx.drawImage(source, cell.sx, cell.sy, cell.sw, cell.sh, 0, 0, cell.sw, cell.sh);
        const data = scratchCtx.getImageData(0, 0, cell.sw, cell.sh).data;
        let minX = cell.sw;
        let minY = cell.sh;
        let maxX = 0;
        let maxY = 0;
        for (let y = 0; y < cell.sh; y++) {
            for (let x = 0; x < cell.sw; x++) {
                if (data[(y * cell.sw + x) * 4 + 3] < 16) continue;
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
            }
        }
        return maxX > minX && maxY > minY
            ? { minX, minY, maxX, maxY }
            : fallbackCellContentBounds(cell);
    });
}

// W3-D — body marks (rain shoulders, mended hem, salt cuff) are body
// pixels: only a texel at least this opaque is body (the compositor's baked
// rim is OUTLINE_ALPHA 128, so it never counts), and every mark keeps one
// texel in from its run's ends, off the silhouette's own outline.
export const BODY_MARK_ALPHA_MIN = 200;
// The rain glaze over the shoulders (a darkening of the cloth, not paint).
const RAIN_SHOULDER_ALPHA = 0.34;
// Freezing breath: two held steps of a short puff per seeded cycle.
const BREATH_CYCLE_MS = 3200;
const BREATH_PUFF_MS = 520;
// W3-D — a still worker's return when a real tool fires: one beat at a run.
const STILL_WORK_RUN_BOOST_MS = 900;

/**
 * Per-row opaque runs of one RGBA cell: `rows[y]` is a flat list of
 * inclusive `[x0, x1, x0, x1, ...]` spans of texels whose alpha is at least
 * `alphaMin`, left to right; an empty list for a clear row.
 */
export function cellOpaqueRowRuns(data, width, height, alphaMin = BODY_MARK_ALPHA_MIN) {
    const rows = new Array(height);
    for (let y = 0; y < height; y++) {
        const runs = [];
        let start = -1;
        for (let x = 0; x < width; x++) {
            const opaque = data[(y * width + x) * 4 + 3] >= alphaMin;
            if (opaque && start < 0) start = x;
            if (!opaque && start >= 0) {
                runs.push(start, x - 1);
                start = -1;
            }
        }
        if (start >= 0) runs.push(start, width - 1);
        rows[y] = runs;
    }
    return rows;
}

// Opaque row runs of one cell inside an immutable composed sheet or strip,
// cached beside its content bounds.
function measureCellRowRuns(source, cell, contentKey = null) {
    if (!validSpriteSource(source) || typeof document === 'undefined') return null;
    const key = `runs|${cell.sx},${cell.sy},${cell.sw},${cell.sh}`;
    return sheetMetadataEntry(source, contentKey, key, () => {
        const scratch = document.createElement('canvas');
        scratch.width = cell.sw;
        scratch.height = cell.sh;
        const scratchCtx = scratch.getContext('2d', { willReadFrequently: true });
        if (!scratchCtx) return null;
        scratchCtx.imageSmoothingEnabled = false;
        scratchCtx.drawImage(source, cell.sx, cell.sy, cell.sw, cell.sh, 0, 0, cell.sw, cell.sh);
        return cellOpaqueRowRuns(scratchCtx.getImageData(0, 0, cell.sw, cell.sh).data, cell.sw, cell.sh);
    });
}

// The runs of row `y` shrunk one texel at each end (empty where a run is
// under three texels wide), as `[x0, x1]` pairs.
function insetRuns(rows, y) {
    const runs = rows[y] || [];
    const out = [];
    for (let i = 0; i + 1 < runs.length; i += 2) {
        const a = runs[i] + 1;
        const b = runs[i + 1] - 1;
        if (b >= a) out.push([a, b]);
    }
    return out;
}

/**
 * W3-D — where one drawn body cell's marks land, in cell texels, read off its
 * own opaque row runs (`cellOpaqueRowRuns`) so no mark texel is ever off the
 * body:
 * - `shoulders`: the rain glaze, two rows at ~39 % of the body's height (the
 *   shoulder line, under the head and hat brim), every inset run of each row;
 * - `stitches`: 1..4 single texels two apart, centred in the widest inset run
 *   3 rows above the lowest body row (4 rows when that row has no room);
 * - `cuff`: 2 single texels 1 row above the lowest body row (2 rows when that
 *   row has no room), one per leg when the row shows two;
 * - `mouth`: the face's outer texel on the facing side at ~24 % of the body's
 *   height, where a breath puff starts (the puff itself is air, off the body).
 * Each list is empty (`mouth` null) when not asked for or with no room.
 */
export function bodyMarkPixels(rows, {
    shoulders = false,
    stitches = 0,
    saltCuff = false,
    breath = false,
    west = false,
} = {}) {
    const out = { shoulders: [], stitches: [], cuff: [], mouth: null, top: -1, bottom: -1 };
    if (!Array.isArray(rows)) return out;
    let top = -1;
    let bottom = -1;
    for (let y = 0; y < rows.length; y++) {
        if (!rows[y]?.length) continue;
        if (top < 0) top = y;
        bottom = y;
    }
    out.top = top;
    out.bottom = bottom;
    if (top < 0 || bottom - top < 8) return out;
    const height = bottom - top;
    if (shoulders) {
        const y0 = top + Math.round(height * 0.39);
        for (const y of [y0, y0 + 1]) {
            for (const [a, b] of insetRuns(rows, y)) out.shoulders.push({ x: a, y, w: b - a + 1 });
        }
    }
    const count = Math.max(0, Math.min(4, Math.trunc(Number(stitches) || 0)));
    if (count > 0) {
        for (const y of [bottom - 3, bottom - 4]) {
            let widest = null;
            for (const run of insetRuns(rows, y)) {
                if (!widest || run[1] - run[0] > widest[1] - widest[0]) widest = run;
            }
            if (!widest) continue;
            const span = widest[1] - widest[0] + 1;
            const n = Math.min(count, span);
            const gap = n > 1 && span >= 2 * n - 1 ? 2 : 1;
            const used = (n - 1) * gap + 1;
            const start = widest[0] + Math.floor((span - used) / 2);
            for (let i = 0; i < n; i++) out.stitches.push({ x: start + i * gap, y });
            break;
        }
    }
    if (saltCuff) {
        for (const y of [bottom - 1, bottom - 2]) {
            const runs = insetRuns(rows, y);
            if (!runs.length) continue;
            if (runs.length >= 2) {
                const first = runs[0];
                const last = runs[runs.length - 1];
                out.cuff = [
                    { x: (first[0] + first[1]) >> 1, y },
                    { x: (last[0] + last[1]) >> 1, y },
                ];
                break;
            }
            const [a, b] = runs[0];
            if (b - a < 2) continue;
            const third = Math.max(1, Math.floor((b - a + 1) / 3));
            out.cuff = [{ x: a + third - 1, y }, { x: b - third + 1, y }];
            break;
        }
    }
    if (breath) {
        const y = top + Math.round(height * 0.24);
        const runs = rows[y] || [];
        if (runs.length) out.mouth = { x: west ? runs[0] : runs[runs.length - 1], y };
    }
    return out;
}

// A place's identity beyond its role, for places that name a target tile (a
// squall shelter): `_syncRestPlace` re-picks when it changes.
function placeKeyOf(place) {
    if (!place || typeof place !== 'object') return null;
    if (typeof place.key === 'string' && place.key) return place.key;
    const target = place.target;
    if (!target || !Number.isFinite(Number(target.tileX)) || !Number.isFinite(Number(target.tileY))) return null;
    return `${place.role || 'place'}:${place.building?.type || ''}:${Number(target.tileX)},${Number(target.tileY)}`;
}

function tileKeyOf(tile) {
    return tile && Number.isFinite(Number(tile.tileX)) && Number.isFinite(Number(tile.tileY))
        ? formatTileKey(Number(tile.tileX), Number(tile.tileY)) : null;
}

function rectsOverlap(a, b) {
    return Boolean(a && b) && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function easeOutCubic(t) {
    const c = Math.max(0, Math.min(1, t));
    return 1 - Math.pow(1 - c, 3);
}

// V7 — a body rides the backing-pixel grid only while it is on the move; a
// stop-and-look pause is a stop, so the body rests on a whole texel through it.
function bodyPlacementMoving(sprite) {
    return Boolean(sprite.moving) && !(sprite._stopLookActiveMs > 0);
}

// Smallest angle (radians) between a direction column and a screen-space
// bearing in atan2 space (y down), matching SpriteSheet.dirFromVelocity.
function angleOffDirection(direction, bearing) {
    const turn = Math.PI * 2;
    const delta = (2 - direction) * (Math.PI / 4) - bearing;
    return Math.abs((((delta + Math.PI) % turn) + turn) % turn - Math.PI);
}

// 0.5 — a building's footprint centre in tile units. The domain Building
// keeps its origin in `position` (tileX, tileY); plain layout objects carry
// `x`/`y`. Null when neither is finite.
function buildingCentreTile(building) {
    const bx = Number(building?.position?.tileX ?? building?.x);
    const by = Number(building?.position?.tileY ?? building?.y);
    if (!Number.isFinite(bx) || !Number.isFinite(by)) return null;
    return {
        tileX: bx + (Number(building.width) || 1) / 2,
        tileY: by + (Number(building.height) || 1) / 2,
    };
}

// The contact frame (feet planted: walk frames 0 and 3) nearest a walk frame.
function nearestContactFrame(frame) {
    const half = WALK_FRAMES / 2;
    const f = ((frame % WALK_FRAMES) + WALK_FRAMES) % WALK_FRAMES;
    return Math.abs(f - half) < Math.min(f, WALK_FRAMES - f) ? half : 0;
}

// True when a change of course from heading a to heading b turns three or
// more 45° columns (135° or more): the walker plants and pivots there.
function sharpCourseChange(ax, ay, bx, by) {
    const from = dirFromVelocity(ax, ay);
    const to = dirFromVelocity(bx, by);
    if (from == null || to == null) return false;
    const columns = (to - from + 8) % 8;
    return Math.min(columns, 8 - columns) >= 3;
}

// 3.13 — congestion treatment: the gait drops whole speed rungs when the
// destination/current building is over visit capacity (0.6× from the top rung
// lands two rungs down).
const CONGESTION_GAIT_SCALE = 0.6;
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
const AMBIENT_BUILDING_SEQUENCE = [
    'command',
    'taskboard',
    'forge',
    'mine',
    'portal',
    'harbor',
    'archive',
    'watchtower',
];
const PROVIDER_HOME_BUILDINGS = {
    antigravity: 'portal',
    claude: 'command',
    codex: 'forge',
    gemini: 'portal',
    kimi: 'portal',
    omp: 'taskboard',
    opencode: 'portal',
    deepseek: 'archive',
    zai: 'archive',
};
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
const TOOL_CLASSIFICATION_CACHE_LIMIT = 160;
const TOOL_CLASSIFICATION_CACHE = new Map();
const PROCESSED_SPRITE_CACHE = new Map();
const PROCESSED_SPRITE_CACHE_ENTRY_LIMIT = 24;
const PROCESSED_SPRITE_CACHE_PIXEL_LIMIT = 12_500_000;
let processedSpriteCachePixels = 0;
const CODEX_EQUIPMENT_CACHE = new Map();
// Baked weapon frames (3.8): one per (source, flip, scale, angle), shared by
// every sprite; a full roster of weapons, gear and grips over 8 facings.
const CODEX_EQUIPMENT_CACHE_ENTRY_LIMIT = 320;
const CODEX_EQUIPMENT_CACHE_PIXEL_LIMIT = 2_000_000;
let codexEquipmentCachePixels = 0;
const SHARED_DERIVED_HIGH_WATER_ESTIMATE_BYTES = 192 * 1024 * 1024;
const ACTIVE_PROFILE_REFS = new Map();
const PRIVATE_DERIVED_CACHE_ESTIMATES = new Map();
const GPU_AGENT_CHANNEL_ATLAS_RECORDS = new Map();
// B.2 — V9 packed geometry (flag 32): one canvas per authored material +
// occluder sidecar pair, R material id (255 = none), G height, B strength
// (0 = none), A presence. It replaces the separate occluder companion, so the
// agent atlas carries one geometry channel instead of two. Keyed by both
// source identities (including null); regenerated art has new source objects.
// A frame crop packs inline; a sheet-size pair packs inline at most once per
// CHANNEL_WORK_GAP_MS, and otherwise waits for the derived-art queue (one job
// per idle tick, even when every tick arrives through its timeout under a busy crowd).
const PACKED_GEOMETRY_CACHE = new Map();
const PACKED_GEOMETRY_CACHE_PIXEL_LIMIT = 16_000_000;
const PACKED_GEOMETRY_INLINE_PIXELS = 65_536;
let packedGeometryCachePixels = 0;
// Emissive sources proven all-transparent carry no authored emission and are
// dropped from the agent atlas (a zero emissive map shades exactly like none).
const AUTHORED_EMISSION = new WeakMap();
const CHANNEL_SOURCE_IDS = new WeakMap();
let channelSourceSerial = 0;

function channelSourceId(source) {
    let id = CHANNEL_SOURCE_IDS.get(source);
    if (!id) {
        id = ++channelSourceSerial;
        CHANNEL_SOURCE_IDS.set(source, id);
    }
    return id;
}

// Straight (non-premultiplied) RGBA of a channel source through a
// software-backed scratch canvas; authored channel alpha is 0 or 255.
function readChannelPixels(source, width, height) {
    if (!source) return null;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0);
    const data = ctx.getImageData(0, 0, width, height).data;
    canvas.width = 0;
    canvas.height = 0;
    return data;
}

function packGeometryChannels(material, occluder) {
    const base = material || occluder;
    const width = base?.width || 0;
    const height = base?.height || 0;
    if (!width || !height || typeof document === 'undefined') return null;
    if (material && occluder && (occluder.width !== width || occluder.height !== height)) return null;
    const pixels = packGeometryPixels(
        readChannelPixels(material, width, height),
        readChannelPixels(occluder, width, height),
        width * height,
    );
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    // CPU-backed: it only feeds the CPU agent atlas, and a GPU-backed canvas
    // kept a GPU upload of every sheet-size put (2.6 MB each).
    canvas.getContext('2d', { willReadFrequently: true })?.putImageData(new ImageData(pixels, width, height), 0, 0);
    return canvas;
}

// Evicted canvases are only dropped from the cache (never released): a record
// built this frame may still sample one, and the GC frees it afterwards.
function trimPackedGeometryCache() {
    for (const [key, entry] of PACKED_GEOMETRY_CACHE) {
        if (packedGeometryCachePixels <= PACKED_GEOMETRY_CACHE_PIXEL_LIMIT) break;
        if (!entry.canvas) continue;
        PACKED_GEOMETRY_CACHE.delete(key);
        packedGeometryCachePixels -= entry.canvas.width * entry.canvas.height;
    }
}

// The packed geometry canvas for one sidecar pair, or null while it is being
// packed (the body then takes its record defaults, like a pending crop).
function packedGeometrySource(material, occluder, assets) {
    const base = material || occluder;
    if (!validSpriteSource(base)) return null;
    const key = `${material ? channelSourceId(material) : 0}:${occluder ? channelSourceId(occluder) : 0}:${base.width}x${base.height}`;
    let entry = PACKED_GEOMETRY_CACHE.get(key);
    if (entry?.canvas) {
        PACKED_GEOMETRY_CACHE.delete(key);
        PACKED_GEOMETRY_CACHE.set(key, entry);
        return entry.canvas;
    }
    if (!entry) {
        entry = { canvas: null };
        PACKED_GEOMETRY_CACHE.set(key, entry);
    }
    const pending = entry;
    const build = () => {
        if (PACKED_GEOMETRY_CACHE.get(key) !== pending || pending.canvas) {
            material = null;
            occluder = null;
            return;
        }
        pending.canvas = packGeometryChannels(material, occluder);
        material = null;
        occluder = null;
        if (!pending.canvas) {
            PACKED_GEOMETRY_CACHE.delete(key);
            return;
        }
        packedGeometryCachePixels += pending.canvas.width * pending.canvas.height;
        trimPackedGeometryCache();
    };
    runChannelWork(base.width * base.height, `packed-geometry:${key}`, assets, build);
    return pending.canvas;
}

const CHANNEL_WORK_GAP_MS = 32;
let lastChannelWorkAt = -Infinity;

function runChannelWork(pixels, key, assets, build) {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (pixels <= PACKED_GEOMETRY_INLINE_PIXELS || now - lastChannelWorkAt >= CHANNEL_WORK_GAP_MS) {
        if (pixels > PACKED_GEOMETRY_INLINE_PIXELS) lastChannelWorkAt = now;
        build();
        return;
    }
    assets?.enqueueDerivedArt?.({ key, kind: 'agent', onScreen: true, build });
}

// The emissive source when it carries authored emission; null once a scan
// proves it transparent. Unscanned sources pass through (identical shading).
function authoredEmissionSource(emissive, assets) {
    if (!emissive) return null;
    const known = AUTHORED_EMISSION.get(emissive);
    if (known === true) return emissive;
    if (known === false) return null;
    runChannelWork((emissive.width || 0) * (emissive.height || 0), `authored-emission:${channelSourceId(emissive)}`, assets, () => {
        if (AUTHORED_EMISSION.has(emissive)) return;
        const data = readChannelPixels(emissive, emissive.width || 0, emissive.height || 0);
        let authored = false;
        for (let i = 3; data && i < data.length; i += 4) {
            if (data[i] > 0) {
                authored = true;
                break;
            }
        }
        AUTHORED_EMISSION.set(emissive, authored);
    });
    return AUTHORED_EMISSION.get(emissive) === false ? null : emissive;
}

function canvasEstimateBytes(canvas) {
    return Math.max(0, Number(canvas?.width) || 0) * Math.max(0, Number(canvas?.height) || 0) * 4;
}

function entryProfileKey(entry) {
    return entry?.profileKey || entry?.__cvProfileKey || '';
}

function entryIsPinned(entry, profiles) {
    if (profiles.has(entryProfileKey(entry))) return true;
    for (const key of entry?.__cvProfileKeys || []) {
        if (profiles.has(key)) return true;
    }
    return false;
}

function activeProfilePins() {
    return new Set(ACTIVE_PROFILE_REFS.keys());
}

function releaseSharedEntry(entry) {
    for (const canvas of [entry?.canvas, entry?.albedo, entry?.lod, entry]) {
        if (typeof canvas?.getContext === 'function') releaseCanvasBackingStore(canvas);
    }
}

// FP-8 — the processed-sprite LRU holds at least every live distinct
// identity (live profiles are pinned anyway), so a departed identity is not
// evicted the moment the roster passes 24; the pixel cap still bounds memory.
function processedSpriteEntryLimit() {
    return Math.max(PROCESSED_SPRITE_CACHE_ENTRY_LIMIT, ACTIVE_PROFILE_REFS.size);
}

function oldestUnpinnedCacheKey(map) {
    const profiles = activeProfilePins();
    for (const [key, entry] of map) {
        if (!entryIsPinned(entry, profiles)) return key;
    }
    return null;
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
const CODEX_EQUIPMENT_BY_CLASS = Object.freeze({
    codex: 'engineerWrench',
    spark: 'multitool',
    gpt54: 'engineerWrench',
    gpt55: 'runeblade',
    gpt56sol: 'dawnblade',
    gpt56terra: 'earthbreaker',
    gpt56luna: 'crescentSaber',
    gpt6astra: 'worldsplitter',
});
// Exported so the layering invariant is testable: a weapon whose sprite is
// authored empty-handed must not be forced behind the body, or the villager
// grips air while the blade hides in its own silhouette.
export const CODEX_WEAPON_ASSETS = Object.freeze({
    worldsplitter: {
        id: 'equipment.codex.worldsplitter',
        fallback: 'polearm',
        pose: 'polearmUpright',
        anchor: [36, 68],
        scale: 0.78,
        hands: 'single',
    },
    runeblade: {
        id: 'equipment.codex.runeblade',
        fallback: 'runeblade',
        pose: 'rightHand',
        anchor: [31, 70],
        scale: 0.62,
        hands: 'single',
    },
    greatsword: {
        id: 'equipment.codex.greatsword',
        fallback: 'greatsword',
        pose: 'greatswordShoulder',
        backLayer: 'always',
        anchor: [36, 82],
        scale: 0.56,
        hands: 'single',
    },
    polearm: {
        id: 'equipment.codex.polearm',
        fallback: 'polearm',
        pose: 'polearmUpright',
        anchor: [44, 74],
        scale: 0.70,
        hands: 'double',
        handSpacing: 13,
        handVector: [-7, 12],
    },
    engineerWrench: {
        id: 'equipment.codex.engineerWrench',
        fallback: 'wrench',
        pose: 'shoulderRest',
        backPose: 'backCarry',
        anchor: [34, 70],
        scale: 0.62,
        hands: 'single',
    },
    dawnblade: {
        id: 'equipment.codex.dawnblade',
        fallback: 'greatsword',
        pose: 'greatswordShoulder',
        // No `backLayer: 'always'` here, unlike `greatsword`. That entry pairs
        // with procedural heavy armour drawn on the front layer, so its blade
        // has to sit behind the body. Sol's armour is baked into the sprite and
        // its hands are authored empty to grip a runtime greatblade, so forcing
        // the blade behind the body hid ~62% of it and left the grip holding
        // air. Falling through to the default rule keeps the blade in hand and
        // moves it behind the body only when the villager faces away.
        anchor: [36, 82],
        scale: 0.56,
        hands: 'single',
    },
    earthbreaker: {
        id: 'equipment.codex.earthbreaker',
        fallback: 'wrench',
        pose: 'shoulderRest',
        backPose: 'backCarry',
        anchor: [34, 70],
        scale: 0.62,
        hands: 'single',
    },
    crescentSaber: {
        id: 'equipment.codex.crescentSaber',
        fallback: 'runeblade',
        pose: 'rightHand',
        anchor: [31, 70],
        scale: 0.5,
        hands: 'single',
    },
});
const INTENT_SOURCE_MOTION = Object.freeze({
    chat: { dwell: 1.0, speed: 1.2, stableMs: 3000 },
    alert: { dwell: 1.15, speed: 1.18, stableMs: 9000 },
    git: { dwell: 0.9, speed: 1.14, stableMs: 8000 },
    handoff: { dwell: 1.0, speed: 1.04, stableMs: 6500 },
    tool: { dwell: 1.0, speed: 1.0, stableMs: 5500 },
    token: { dwell: 0.95, speed: 1.02, stableMs: 5000 },
    team: { dwell: 1.18, speed: 0.96, stableMs: 7000 },
    subagent: { dwell: 1.12, speed: 0.98, stableMs: 7000 },
    quota: { dwell: 1.25, speed: 0.9, stableMs: 9000 },
    ambient: { dwell: 1.0, speed: 0.9, stableMs: 0 },
});
const PHASE_MOTION = Object.freeze({
    reading: { dwell: 1.12, speed: 0.96 },
    editing: { dwell: 0.95, speed: 1.05 },
    testing: { dwell: 0.92, speed: 1.06 },
    researching: { dwell: 1.18, speed: 0.94 },
    coordinating: { dwell: 1.08, speed: 1.0 },
    git: { dwell: 0.88, speed: 1.1 },
    'quota/resource': { dwell: 1.22, speed: 0.9 },
    waiting: { dwell: 1.35, speed: 0.84 },
    watching: { dwell: 1.35, speed: 0.84 },
});
const MIN_INTENT_STABLE_MS = 2200;
const MAX_INTENT_STABLE_MS = 12000;
const SAME_INTENT_BUILDING_PRIORITY_DELTA = 10;
const LOCAL_DIRECT_PATH_TILE_DISTANCE = 4.5;

function toolInputCacheKey(input) {
    if (input == null) return '';
    if (typeof input === 'string') return input;
    if (typeof input === 'number' || typeof input === 'boolean') return String(input);
    try {
        return JSON.stringify(input);
    } catch {
        return String(input);
    }
}

function memoizedToolClassification(tool, input) {
    const key = `${String(tool || '')}\u0000${toolInputCacheKey(input)}`;
    if (TOOL_CLASSIFICATION_CACHE.has(key)) return TOOL_CLASSIFICATION_CACHE.get(key);
    let classified = null;
    try {
        classified = classifyTool(tool, input) || null;
    } catch {
        classified = null;
    }
    TOOL_CLASSIFICATION_CACHE.set(key, classified);
    if (TOOL_CLASSIFICATION_CACHE.size > TOOL_CLASSIFICATION_CACHE_LIMIT) {
        TOOL_CLASSIFICATION_CACHE.delete(TOOL_CLASSIFICATION_CACHE.keys().next().value);
    }
    return classified;
}

export class AgentSprite {
    static sharedCacheStats() {
        // Canvas implementations do not expose allocation sizes. All byte
        // values below estimate RGBA backing from dimensions; cache entries
        // are counted once here regardless of how many sprites reference them.
        const privateDerivedEstimateBytes = [...PRIVATE_DERIVED_CACHE_ESTIMATES.values()]
            .reduce((sum, bytes) => sum + bytes, 0);
        const activeSpriteCount = [...ACTIVE_PROFILE_REFS.values()]
            .reduce((sum, refs) => sum + refs.owners.size, 0);
        let gpuAgentChannelCellSize = 1;
        let hasGpuAgentMaterialAtlas = false;
        let hasGpuAgentEmissiveAtlas = false;
        for (const record of GPU_AGENT_CHANNEL_ATLAS_RECORDS.values()) {
            const cell = Math.max(1, Math.ceil(Math.max(record.sw || 1, record.sh || 1)));
            gpuAgentChannelCellSize = Math.max(gpuAgentChannelCellSize, cell);
            hasGpuAgentMaterialAtlas ||= record.material;
            hasGpuAgentEmissiveAtlas ||= record.emissive;
        }
        const gpuAgentAtlasCapacity = Math.max(activeSpriteCount, GPU_AGENT_CHANNEL_ATLAS_RECORDS.size, 1);
        const gpuAgentAtlasColumns = Math.max(1, Math.ceil(Math.sqrt(gpuAgentAtlasCapacity)));
        const gpuAgentAtlasRows = Math.max(1, Math.ceil(gpuAgentAtlasCapacity / gpuAgentAtlasColumns));
        const gpuAgentChannelAtlasEstimateBytes = gpuAgentAtlasColumns
            * gpuAgentChannelCellSize
            * gpuAgentAtlasRows
            * gpuAgentChannelCellSize
            * 4;
        // The material atlas is the packed geometry atlas (material + occluder).
        const gpuAgentMaterialAtlasEstimateBytes = hasGpuAgentMaterialAtlas
            ? gpuAgentChannelAtlasEstimateBytes
            : 0;
        const gpuAgentEmissiveAtlasEstimateBytes = hasGpuAgentEmissiveAtlas
            ? gpuAgentChannelAtlasEstimateBytes
            : 0;
        const packedGeometryEstimateBytes = packedGeometryCachePixels * 4;
        const compositorCanvases = new Set(Compositor.shared()?.cache?.values?.() || []);
        for (const refs of ACTIVE_PROFILE_REFS.values()) {
            if (refs.baseCanvas) compositorCanvases.add(refs.baseCanvas);
        }
        const processedSpriteEstimateBytes = processedSpriteCachePixels * 4;
        const compositorEstimateBytes = [...compositorCanvases]
            .reduce((sum, canvas) => sum + canvasEstimateBytes(canvas), 0);
        const codexEquipmentEstimateBytes = codexEquipmentCachePixels * 4;
        // Despite the cache name, these are Canvas source backings. Their GL
        // uploads remain separate GPU-owned leaves in the renderer ledger.
        const layerStats = layerCacheStats();
        const cpuDerivedEstimateBytes = compositorEstimateBytes
            + processedSpriteEstimateBytes
            + codexEquipmentEstimateBytes
            + layerStats.layerCacheBytes
            + packedGeometryEstimateBytes
            + privateDerivedEstimateBytes
            + gpuAgentMaterialAtlasEstimateBytes
            + gpuAgentEmissiveAtlasEstimateBytes;
        return {
            processedSpriteSheets: PROCESSED_SPRITE_CACHE.size,
            processedSpritePixels: processedSpriteCachePixels,
            processedSpriteEntryLimit: processedSpriteEntryLimit(),
            processedSpritePixelLimit: PROCESSED_SPRITE_CACHE_PIXEL_LIMIT,
            codexEquipmentAssets: CODEX_EQUIPMENT_CACHE.size,
            codexEquipmentPixels: codexEquipmentCachePixels,
            codexEquipmentEstimateBytes,
            ...layerStats,
            gpuEquippedSheetPixelLimit: 0,
            gpuEquippedSheets: 0,
            gpuEquippedSheetEstimateBytes: 0,
            gpuEquippedMaxComposeMs: 0,
            packedGeometrySheets: PACKED_GEOMETRY_CACHE.size,
            packedGeometryEstimateBytes,
            processedSpriteEstimateBytes,
            compositorEstimateBytes,
            privateDerivedEstimateBytes,
            gpuAgentMaterialAtlasEstimateBytes,
            gpuAgentEmissiveAtlasEstimateBytes,
            cpuDerivedEstimateBytes,
            ownership: {
                compositorSpriteSheets: {
                    ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                    estimateBytes: compositorEstimateBytes,
                },
                processedSpriteSheets: {
                    ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                    estimateBytes: processedSpriteEstimateBytes,
                },
                codexEquipmentCanvases: {
                    ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                    estimateBytes: codexEquipmentEstimateBytes,
                },
                agentLayerSheets: {
                    ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                    estimateBytes: layerStats.layerCacheBytes,
                },
                packedGeometrySheets: {
                    ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                    estimateBytes: packedGeometryEstimateBytes,
                },
                perSpriteEffectCells: {
                    ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                    estimateBytes: privateDerivedEstimateBytes,
                },
                gpuAgentMaterialAtlas: {
                    ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                    estimateBytes: gpuAgentMaterialAtlasEstimateBytes,
                },
                gpuAgentEmissiveAtlas: {
                    ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                    estimateBytes: gpuAgentEmissiveAtlasEstimateBytes,
                },
            },
            activeProfileKeys: [...ACTIVE_PROFILE_REFS.keys()].sort(),
            selectedProfilePins: [...ACTIVE_PROFILE_REFS]
                .filter(([, refs]) => refs.selectedOwners.size > 0)
                .map(([key]) => key)
                .sort(),
            primaryProfilePins: [...ACTIVE_PROFILE_REFS]
                .filter(([, refs]) => refs.primaryOwners.size > 0)
                .map(([key]) => key)
                .sort(),
            sharedDerivedHighWaterEstimateBytes: SHARED_DERIVED_HIGH_WATER_ESTIMATE_BYTES,
            toolClassifications: TOOL_CLASSIFICATION_CACHE.size,
        };
    }

    static evictUnpinnedSharedCaches({
        highWaterEstimateBytes = SHARED_DERIVED_HIGH_WATER_ESTIMATE_BYTES,
    } = {}) {
        const candidates = [];
        const compositor = Compositor.shared();
        for (const [key, canvas] of compositor?.cache || []) {
            candidates.push({ key: `compositor:${key}`, cacheKey: key, cache: compositor.cache, entry: canvas, estimateBytes: canvasEstimateBytes(canvas) });
        }
        for (const [key, canvas] of PROCESSED_SPRITE_CACHE) {
            candidates.push({ key: `processed:${key}`, cacheKey: key, cache: PROCESSED_SPRITE_CACHE, entry: canvas, estimateBytes: canvasEstimateBytes(canvas) });
        }
        for (const [key, entry] of CODEX_EQUIPMENT_CACHE) {
            candidates.push({ key: `equipment:${key}`, cacheKey: key, cache: CODEX_EQUIPMENT_CACHE, entry, estimateBytes: canvasEstimateBytes(entry.canvas) });
        }
        let residentEstimateBytes = candidates.reduce((sum, entry) => sum + entry.estimateBytes, 0);
        if (!shouldEvictAtHighWater(residentEstimateBytes, highWaterEstimateBytes)) {
            return { evicted: [], residentEstimateBytes };
        }
        const profiles = activeProfilePins();
        const pinnedKeys = new Set(candidates
            .filter((candidate) => entryIsPinned(candidate.entry, profiles))
            .map((candidate) => candidate.key));
        const evictable = new Set(unpinnedCacheKeys(candidates, pinnedKeys));
        const evicted = [];
        for (const candidate of candidates) {
            if (!evictable.has(candidate.key)) continue;
            candidate.cache.delete(candidate.cacheKey);
            releaseSharedEntry(candidate.entry);
            evicted.push(candidate.key);
            residentEstimateBytes -= candidate.estimateBytes;
            if (!shouldEvictAtHighWater(residentEstimateBytes, highWaterEstimateBytes)) break;
        }
        AgentSprite._recountSharedCachePixels();
        if (compositor) {
            compositor.cachePixels = [...compositor.cache.values()]
                .reduce((sum, canvas) => sum + canvasEstimateBytes(canvas) / 4, 0);
        }
        return { evicted, residentEstimateBytes: Math.max(0, residentEstimateBytes) };
    }

    static _recountSharedCachePixels() {
        processedSpriteCachePixels = [...PROCESSED_SPRITE_CACHE.values()]
            .reduce((sum, canvas) => sum + canvasEstimateBytes(canvas) / 4, 0);
        codexEquipmentCachePixels = [...CODEX_EQUIPMENT_CACHE.values()]
            .reduce((sum, entry) => sum + canvasEstimateBytes(entry.canvas) / 4, 0);

    }

    static releaseSharedCaches() {
        // Drop cache ownership without mutating backing stores. A renderer
        // replacement can overlap briefly with the previous renderer, and the
        // incoming sprites may already reference one of these shared canvases.
        PROCESSED_SPRITE_CACHE.clear();
        CODEX_EQUIPMENT_CACHE.clear();
        clearLayerCaches();
        PACKED_GEOMETRY_CACHE.clear();
        TOOL_CLASSIFICATION_CACHE.clear();
        SHEET_CONTENT_METADATA.clear();
        AgentSprite.clearOverlayStampCache();
        clearAgentSignatureCache();
        clearEventShapeCache();
        processedSpriteCachePixels = 0;
        codexEquipmentCachePixels = 0;
        packedGeometryCachePixels = 0;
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
            recentScenic: [],
        };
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
        this._frozenTintCellCache = new Map();
        this._cellBoundsCache = new Map();
        // Accessory hysteresis state (D2). `undefined` means no accessory has
        // been committed yet, so the first one applies immediately.
        this._committedAccessory = undefined;
        this._accessoryCandidate = null;
        this._accessoryCandidateSince = 0;
        this._bubbleLayoutCacheKey = '';
        this._bubbleLayoutCache = null;
        this._activityTrail = [];
        this._dialogueDisplayKey = null;
        this._dialogueDisplayUntil = 0;
        this._activitySnapshot = this._captureActivitySnapshot(agent);

        if (!deferInitialTarget) this._pickTarget();
    }

    releaseRenderResources() {
        // Sprite sheets are shared with the compositor and Dashboard avatars, so
        // drop our references without zeroing their backing stores. Cell effects
        // are private to this AgentSprite and can be released immediately.
        releaseCanvasMap(this._frozenTintCellCache);
        releaseXraySilhouetteCache(this._xraySilhouetteCache);
        this._cellBoundsCache.clear();
        this.spriteCanvas = null;
        this.spriteSheet = null;
        this._spriteProfileKey = '';
        this._spriteIdentity = null;
        this._drawProfile = null;
        this._committedDrawProfile = null;
        this._gpuFrameRecord = null;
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
        this._neonPrismMark = null;
        this._neonPrismGpuRecord = null;
        this._claudeHaloMark = null;
        this._claudeHaloGpuRecord = null;
        this._lowZoomImpostor = false;
        this.gpuOverlayRenderer?.releaseRenderResources?.();
        this._bubbleLayoutCacheKey = '';
        this._bubbleLayoutCache = null;
        this._releaseProfileOwnership();
        PRIVATE_DERIVED_CACHE_ESTIMATES.delete(this._resourceOwnerKey);
        GPU_AGENT_CHANNEL_ATLAS_RECORDS.delete(this._resourceOwnerKey);
    }

    _syncProfileOwnership(profileKey, assetIds) {
        if (this._ownedProfileKey && this._ownedProfileKey !== profileKey) {
            this._releaseProfileOwnership();
        }
        let refs = ACTIVE_PROFILE_REFS.get(profileKey);
        if (!refs) {
            refs = {
                owners: new Map(),
                selectedOwners: new Set(),
                primaryOwners: new Set(),
                assetIds: new Set(),
                assets: this.assets,
                baseCanvas: null,
            };
            ACTIVE_PROFILE_REFS.set(profileKey, refs);
        }
        const primary = this.selected
            || this.agent?.status === AgentStatus.ERRORED
            || this.agent?.status === AgentStatus.WAITING_ON_USER;
        refs.owners.set(this._resourceOwnerKey, { selected: this.selected, primary });
        if (this.selected) refs.selectedOwners.add(this._resourceOwnerKey);
        else refs.selectedOwners.delete(this._resourceOwnerKey);
        if (primary) refs.primaryOwners.add(this._resourceOwnerKey);
        else refs.primaryOwners.delete(this._resourceOwnerKey);
        for (const id of assetIds) {
            if (id) refs.assetIds.add(id);
        }
        refs.assets?.retainProfileAssets?.(profileKey, [...refs.assetIds], {
            selected: refs.selectedOwners.size > 0,
            primary: refs.primaryOwners.size > 0,
        });
        this._ownedProfileKey = profileKey;
    }

    _releaseProfileOwnership() {
        const profileKey = this._ownedProfileKey;
        if (!profileKey) return;
        const refs = ACTIVE_PROFILE_REFS.get(profileKey);
        if (refs) {
            refs.owners.delete(this._resourceOwnerKey);
            refs.selectedOwners.delete(this._resourceOwnerKey);
            refs.primaryOwners.delete(this._resourceOwnerKey);
            if (refs.owners.size === 0) {
                refs.assets?.releaseProfileAssets?.(profileKey);
                ACTIVE_PROFILE_REFS.delete(profileKey);
            } else {
                refs.assets?.retainProfileAssets?.(profileKey, [...refs.assetIds], {
                    selected: refs.selectedOwners.size > 0,
                    primary: refs.primaryOwners.size > 0,
                });
            }
        }
        this._ownedProfileKey = '';
    }

    _updatePrivateDerivedEstimate() {
        let pixels = 0;
        if (this._frozenTintCellCache) {
            for (const canvas of this._frozenTintCellCache.values()) {
                pixels += (canvas?.width || 0) * (canvas?.height || 0);
            }
        }
        if (this._xraySilhouetteCache) {
            for (const entry of this._xraySilhouetteCache.values()) {
                pixels += (entry?.canvas?.width || 0) * (entry?.canvas?.height || 0);
            }
        }
        if (pixels > 0) PRIVATE_DERIVED_CACHE_ESTIMATES.set(this._resourceOwnerKey, pixels * 4);
        else PRIVATE_DERIVED_CACHE_ESTIMATES.delete(this._resourceOwnerKey);
    }

    // V7 — route beside the chat partner and remember the partner's tile: the
    // approach re-routes only when the partner reaches another tile, never
    // per frame, so its target and path hold still while it walks.
    _routeToChatPartner() {
        const partner = this.chatPartner;
        const partnerTile = worldToTile(partner.x, partner.y);
        this._chatPartnerTileX = Math.round(partnerTile.tileX);
        this._chatPartnerTileY = Math.round(partnerTile.tileY);
        const offsetX = this.x < partner.x ? -25 : 25;
        const chatTargetX = partner.x + offsetX;
        const chatTargetY = partner.y;
        const targetTile = this._screenToTile(chatTargetX, chatTargetY);
        this._assignTarget(chatTargetX, chatTargetY, targetTile.tileX, targetTile.tileY);
        this._chatApproachRoute = true;
    }

    _pickTarget() {
        // Move to the partner position when there is a chat partner
        if (this.chatPartner) {
            this._releaseVisitReservation();
            this.behavior.transition('chat-approach', 'chat');
            this._lastPathTileKey = null; // force fresh path on every chat entry
            this._routeToChatPartner();
            this.moving = true;
            this.waitTimer = 0;
            return;
        }

        // 7.1 / 7.2 / W4.3 / W4.4 / W4.8 — a place-holding status takes its
        // place: a rest seat or a stroll, the queue slot, an errand, a
        // wind-down leg (_restPlaceForState). A failed pick falls back to a visit.
        if (this._routeToRestPlace()) return;
        const intent = this._activeVisitIntent();
        this._itineraryNextStop(intent);
        let buildingType = intent?.building || this._targetBuildingTypeForState();
        let building = this._ambientDestination(intent);

        if (!building && buildingType) {
            building = this._buildingForType(buildingType);
        }

        if (!building) {
            building = this._fallbackBuildingForState();
        }
        // Dwell expiry is also a re-pick entry point; honor arrival commitment
        // here as well as in the fresh-intent update path.
        const arrivedAt = this.behavior?.arrivedAt;
        if (intent && intent.priority < 90 && building.type !== this.behavior?.building
            && arrivedAt != null && Date.now() - arrivedAt < 5000
            && Number(intent.priority) <= Number(this._lastIntentSnapshot?.priority ?? 0)) {
            this.waitTimer = this._waitDurationForState();
            return;
        }

        const seed = Math.abs(this._hash(`${this.agent.id}:${building.type}:${this._targetCycle++}`));
        const previousSlotId = this._lastVisitSlotId;
        const visitTarget = this._visitTileForBuilding(building, seed, intent);
        if (this._routeToVisitTarget(building, intent, visitTarget, { previousSlotId })) return;
        if (this._recoverBlockedTarget({ building, intent, seed, failedTarget: visitTarget })) return;

        this.behavior.transition('blocked', 'no-route');
        this.waitTimer = 90;
    }

    _itineraryNextStop(intent) {
        const itinerary = this.behavior?.currentItinerary;
        if (this.motionScale <= 0 || this.agent?.status !== AgentStatus.WORKING
            || !intent || intent.id !== this.behavior?.intentId
            || itinerary?.inferred !== false || intent.itinerary?.inferred !== false
            || itinerary.currentIndex <= intent.itinerary.currentIndex) return null;
        // getIntentForAgent returns the manager-owned record; advancing it
        // keeps update-route evidence aligned with this real itinerary leg.
        intent.itinerary = { ...itinerary, route: [...itinerary.route] };
        intent.building = itinerary.currentStop;
        intent.targetTile = null;
        intent.targetSlotIndex = null;
        return itinerary.currentStop;
    }

    _routeToVisitTarget(building, intent, visitTarget, {
        reason = null,
        state = null,
        blockedReason = 'no-route',
        recovery = null,
        viaWaypoints = undefined,
        previousSlotId = this._lastVisitSlotId,
        role = null,
    } = {}) {
        if (!building || !visitTarget) return false;
        const targetTileX = Number(visitTarget.tileX);
        const targetTileY = Number(visitTarget.tileY);
        if (!Number.isFinite(targetTileX) || !Number.isFinite(targetTileY)) return false;
        const previousTarget = this.behavior?.targetTile;
        const sameSlot = previousSlotId && visitTarget.slotId
            ? previousSlotId === visitTarget.slotId
            : previousTarget?.tileX === targetTileX && previousTarget?.tileY === targetTileY;
        const bodyTile = sameSlot ? this._screenToTile(this.x, this.y) : null;
        const holdSlot = !this.moving && sameSlot && this.behavior?.building === building.type
            && Math.hypot(bodyTile.tileX - targetTileX, bodyTile.tileY - targetTileY) <= 0.6;

        const screen = tileToWorld(targetTileX, targetTileY);
        this._lastBuildingType = building.type;
        this._lastIntentId = intent?.id || null;
        // `_routeToRestPlace` names the place it routed to after this returns.
        this._placeKey = null;
        this._lastTargetTile = { tileX: targetTileX, tileY: targetTileY };
        this._lastVisitSlotId = visitTarget.slotId || null;
        this._lastVisitFacingPoint = visitTarget.facingPoint ? { ...visitTarget.facingPoint } : null;
        this._lastVisitMeta = visitTarget.meta ? { ...visitTarget.meta } : null;
        // V8 — the occupancy role every building count reads: a rest seat and
        // a queue slot are never visits, so their bodies never count as work.
        // W4.3 / W4.4 / W4.8 — a routine leg passes its own role ('stroll',
        // 'errand', 'winddown'); none is ever a working visit either.
        this.visitRole = role || (building.restSeats ? 'rest' : building.commandQueue ? 'queue' : null);
        this._restSeat = building.restSeats ? visitTarget.meta?.seat || null : null;
        // AG-1 / AG-2 — the building whose patron this rest place makes it
        // (a Tavern seat or the standing room beside one); read by its plaque.
        this._restBuilding = building.restSeats ? visitTarget.meta?.restBuilding || null : null;

        const routeReason = reason || this._routeReasonFor(building, intent);
        if (holdSlot) {
            // Keep the arrival timestamp and held pose; allocating the same
            // work slot is not a new path or a new arrival.
            if (intent) this._adoptIntentWithoutRetarget(intent);
            else this._rememberRouteIntent(null);
            if (this.behavior.visitStartedAt == null) this.behavior.visitStartedAt = Date.now();
            this.waitTimer = this._waitDurationForState();
            return true;
        }
        this.behavior.setRoute({
            state: state || this._routeStateFor(building, intent),
            intent,
            building: building.type,
            reason: routeReason,
            targetTile: this._lastTargetTile,
            phase: intent?.phase || this._phaseForAgentState(building?.type),
            interruptible: intent?.interruptible,
        });
        this._rememberRouteIntent(intent);

        const waypoints = viaWaypoints === undefined
            ? this._waypointsForVisitTarget(building, targetTileX, targetTileY)
            : viaWaypoints;
        this._assignTarget(screen.x, screen.y, targetTileX, targetTileY, waypoints);
        this.moving = this._targetReachable;
        if (!this._targetReachable) {
            this.behavior.recordBlocked({
                reason: blockedReason,
                building: building.type,
                intent,
                targetTile: this._lastTargetTile,
                recovery,
                fromTile: this._screenToTile(this.x, this.y),
            });
            return false;
        }
        if (intent?.id && this._blockedIntentId === intent.id) {
            this._blockedIntentId = null;
            this._blockedIntentRetryAfter = 0;
        }
        this.waitTimer = 0;
        return true;
    }

    // 7.1 / 7.2 — the place this status waits at, or null: IDLE rests on a
    // seat, WAITING_ON_USER stands in the Command queue. W4.3 / W4.4 / W4.8 —
    // a living-crowd leg of the current status (a stroll, an errand, a
    // wind-down stop) is a place too: `{ role, building }`. A long wait on
    // subagents rests on a seat as IDLE does (_waitsForPint).
    _restPlaceForState() {
        const status = this.agent?.status;
        if (status === AgentStatus.WAITING_ON_USER) return QUEUE_PLACE;
        if (this._waitsForPint(Date.now())) return REST_PLACE;
        const leg = this._crowd.status === status ? this._crowd.place : null;
        if (leg) return leg;
        if (status === AgentStatus.IDLE) return REST_PLACE;
        return null;
    }

    _routeToRestPlace() {
        let place = this._restPlaceForState();
        if (!place || !this.allocateVisitTile) return false;
        let target = this._placeTarget(place);
        if (!target && place.role) {
            // A routine leg the cap (or the map) refused: back to the plain place.
            this._crowdLegRefused(Date.now());
            place = this._restPlaceForState();
            target = place ? this._placeTarget(place) : null;
        }
        if (!target) return false;
        this._placeRetryAt = 0;
        const routed = this._routeToVisitTarget(place.building || place, null, target, {
            role: place.role || null,
            reason: place.role || null,
        });
        if (routed) this._placeKey = placeKeyOf(place);
        if (!routed && place.role) this._crowdLegRefused(Date.now());
        return routed;
    }

    _placeTarget(place) {
        const building = place.building || place;
        const allocated = this.allocateVisitTile({
            agent: this.agent,
            sprite: this,
            building,
            role: place.role || null,
            routineCap: place.routineCap ?? null,
            dayHour: this._dayHour(),
            restAt: this._restAtFor(place),
        });
        if (!allocated || !Number.isFinite(Number(allocated.tileX)) || !Number.isFinite(Number(allocated.tileY))) return null;
        this._lastReservationId = allocated.reservationId || null;
        this._lastReservationRenewedAt = Date.now();
        return {
            tileX: Number(allocated.tileX),
            tileY: Number(allocated.tileY),
            slotId: allocated.slotId || null,
            facingPoint: allocated.facingPoint ? { ...allocated.facingPoint } : null,
            meta: {
                reservationId: allocated.reservationId || null,
                slotId: allocated.slotId || null,
                buildingType: allocated.buildingType || building.type,
                queueGroup: allocated.queueGroup || null,
                queueIndex: Number.isInteger(allocated.queueIndex) ? allocated.queueIndex : null,
                queueDepth: Number.isInteger(allocated.queueDepth) ? allocated.queueDepth : null,
                queueOverflow: !!allocated.queueOverflow,
                overflow: !!allocated.overflow,
                seat: allocated.seat || null,
                restBuilding: allocated.restBuilding || null,
            },
        };
    }

    // AG-2 (Q1) — a lead waiting on its own subagents, and a finished session
    // winding down at the Tavern, rest at the Tavern only: its seats, then
    // standing room there, never Command's steps or the pier. An idle
    // villager takes the nearest free seat anywhere.
    _restAtFor(place) {
        if (place !== REST_PLACE) return null;
        if (this._subagentWait?.pint === true) return 'tavern';
        const crowd = this._crowd;
        return crowd?.phase === 'winddown-stop' && crowd.place === REST_PLACE ? 'tavern' : null;
    }

    // Holding its place: arrived at a seat or queue slot and standing there.
    _holdsRestPlace() {
        return Boolean(this.visitRole) && !this.moving && this.waitTimer > 0;
    }

    // The seat this villager sits on right now (arrived, not walking), else
    // null. An overflow stander holds a place but no seat.
    _seatedSeat() {
        const seat = this._restSeat;
        if (!seat || this.visitRole !== 'rest' || this.moving || this.chatting || departedTableau(this)) return null;
        const world = tileToWorld(seat.tileX, seat.tileY);
        return Math.abs(world.x - this.x) < 1 && Math.abs(world.y - this.y) < 1 ? seat : null;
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

    // AG-6 / VQ-11 — world Y of the ground sitter's last drawn body row, or
    // null for the whole strip: the lowered fallback clips at the ground; an
    // armoured sheet's sit strip clips at its seat line.
    _groundSitClipLine(pose, drawY) {
        if (pose?.group !== 'sit') return drawY + 2;
        return GROUND_SIT_CLIPPED.has(this._spriteIdentity?.spriteId) ? drawY + GROUND_SIT_SEAT_DY : null;
    }

    // World Y of the seated body cell's top edge. A sit strip lands its
    // declared seat line (manifest `seatLine`, cell px per facing) on the
    // seat's front edge; without one the strip keeps the V7 foot anchor. The
    // lowered-body fallback drops the standing idle cell FALLBACK_SEAT_DROP
    // texels. The beer garden table occludes authored legs with its front slice.
    _seatedBodyY(seat, pose, anchor, drawY) {
        if (pose?.group === 'sit' || pose?.group === 'drink') {
            const lines = pose.strip?.meta?.groups?.[pose.group]?.seatLine;
            const short = DIRECTIONS[this.direction];
            const row = Number(lines?.[short] ?? lines?.[LONG_DIRECTION_NAMES[short]]);
            if (Number.isFinite(row)) return drawY + seatLineOffset(seat) - row;
            return drawY - anchor.maxY + 2;
        }
        return drawY - anchor.maxY + 2 + FALLBACK_SEAT_DROP;
    }

    // A status whose place differs from the one held (or a place wanted but
    // not held) re-picks at once, so an idle body goes to sit, a new
    // petitioner joins the line, and a resumed worker stands up and leaves.
    // A place that names its own target (a squall shelter) must match that
    // target too: a seated idle villager stands up and runs for cover, and
    // a nearer shelter re-aims it. A plain work visit (role null) is never a
    // place, so a still worker's station is left alone.
    _syncRestPlace(now) {
        if (this.chatPartner || this.chatting || this.leaving || this.isArrivalPending?.() || this._straightWalk) return;
        const place = this._restPlaceForState();
        const wanted = place === REST_PLACE ? 'rest' : place === QUEUE_PLACE ? 'queue' : place?.role || null;
        const wantedKey = placeKeyOf(place);
        if (wanted === (this.visitRole || null) && (wantedKey === null || wantedKey === (this._placeKey ?? null))) return;
        if (wanted && now < (this._placeRetryAt || 0)) return;
        this._placeRetryAt = now + PLACE_RETRY_MS;
        this._releaseVisitReservation();
        this._lastPathTileKey = null;
        this.waitTimer = 0;
        this._pickTarget();
    }

    // Called every dwell frame while a place is held: the timer never runs
    // out, the seat faces its authored way, and a petitioner walks to its new
    // slot when the waiting set (and so its rank) changed.
    _holdRestPlace(now, dt = 0) {
        // Crowd spacing may shift an arrival's stop by a few px; a sitter
        // lands exactly on its seat point, between the seat's two slices.
        const held = this._restSeat;
        if (held && this.visitRole === 'rest') {
            const world = tileToWorld(held.tileX, held.tileY);
            if (Math.hypot(world.x - this.x, world.y - this.y) <= 24) {
                this.x = this.targetX = world.x;
                this.y = this.targetY = world.y;
            }
        }
        this.waitTimer = Math.max(this.waitTimer, 60);
        this._renewVisitReservation();
        this._markCrowdArrival(now);
        // AG-5 — risen for a blocked child: face it (in the Command queue or
        // at the Pharos) while its state holds; then sit back, or face the bar.
        // A back-facing bearing turns to the profile on the child's side, so
        // the lead never shows the errored body's turned back.
        const child = this._risenForChild();
        if (child) {
            this._risenFacing = true;
            this._setFacingGoal(frontFacingDir(child.x - this.x, child.y - this.y));
        } else if (this._risenFacing) {
            this._risenFacing = false;
            if (!this._restSeat) this._faceBuilding(this._buildingForType(this._lastBuildingType), this._lastVisitFacingPoint);
        }
        const seat = this._seatedSeat();
        const glance = this._squadGlanceFacing(now);
        if (seat) {
            if (!child) this._setFacingGoal(glance ?? SEAT_FACING_DIR[seat.facing]);
            return;
        }
        if (glance != null && !child) this._setFacingGoal(glance);
        if (this.visitRole === 'queue' && !glance && !child && dt > 0) {
            this._advancePetitionerGlance(dt);
        }
        if (this.visitRole === 'rest' && !this._restSeat && this._restBuilding && now >= (this._standRefreshAt || 0)) {
            // AG-2 — a patron standing at the Tavern takes a seat once one frees.
            this._standRefreshAt = now + STAND_REFRESH_MS;
            const target = this._placeTarget(REST_PLACE);
            const current = this._lastTargetTile;
            if (!target || (current && current.tileX === target.tileX && current.tileY === target.tileY)) return;
            this._lastPathTileKey = null;
            this._routeToVisitTarget(REST_PLACE, null, target);
            return;
        }
        if (this.visitRole !== 'queue' || now < (this._queueRefreshAt || 0)) return;
        this._queueRefreshAt = now + QUEUE_REFRESH_MS;
        const target = this._placeTarget(QUEUE_PLACE);
        if (!target) return;
        const current = this._lastTargetTile;
        if (current && current.tileX === target.tileX && current.tileY === target.tileY) return;
        this._lastPathTileKey = null;
        this._routeToVisitTarget(QUEUE_PLACE, null, target);
    }

    // 7.2 (relaxed 2026-11-23) — subtle 1-column head glances for queued
    // petitioners, staying strictly within STRIP_FACINGS (SE<->E, W<->SW).
    // Holds still under reduced motion or stale observation.
    _advancePetitionerGlance(dt) {
        if (this.motionScale <= 0 || this.observation?.state === 'stale' || this.chatting || this.chatPartner || this._distressPose?.()) {
            this._petitionerGlanceActiveMs = 0;
            return;
        }
        if (this._petitionerGlanceActiveMs > 0) {
            this._petitionerGlanceActiveMs -= dt;
            if (this._petitionerGlanceActiveMs <= 0) {
                this._petitionerGlanceActiveMs = 0;
                if (this._petitionerBaseFacing != null) {
                    this._setFacingGoal(this._petitionerBaseFacing);
                    this._petitionerBaseFacing = null;
                }
            }
            return;
        }
        if (this._petitionerGlanceCooldownMs == null) {
            this._petitionerGlanceCooldownMs = 1500 + this._fidgetRandom() * 2500;
        }
        this._petitionerGlanceCooldownMs -= dt;
        if (this._petitionerGlanceCooldownMs <= 0) {
            const base = this._facingGoal ?? this.direction;
            const neighbor = PETITIONER_GLANCE_NEIGHBOR[base];
            const allowed = this._authoredStripFacings();
            if (neighbor != null && (!allowed || allowed.includes(neighbor))) {
                this._petitionerBaseFacing = base;
                this._setFacingGoal(neighbor);
                this._petitionerGlanceActiveMs = 700 + this._fidgetRandom() * 450;
            }
            this._petitionerGlanceCooldownMs = 2600 + this._fidgetRandom() * 3200;
        }
    }

    // Latch verified wins that arrive mid-walk until the villager arrives at
    // its destination so the 5 s celebration never expires during transit.
    observeVerifiedOutcome(outcome, now = Date.now()) {
        if (!outcome || departedTableau(this)) return null;
        if (this.moving || this.isArrivalPending()) {
            this._pendingCelebration = {
                kind: outcome.kind,
                at: Number(outcome.at) || now,
                expiresAt: now + MID_WALK_LATCH_MAX_MS,
            };
            return { latched: true };
        }
        const base = Number.isFinite(Number(outcome.at)) ? Math.max(now, Number(outcome.at)) : now;
        const until = base + VERIFIED_CELEBRATION_MS;
        this._celebrationUntil = Math.max(this._celebrationUntil || 0, until);
        return { latched: false, until };
    }

    // Trigger the 3 s head-drop recoil on a rejected push (latched mid-walk).
    triggerPushRecoil(now = Date.now()) {
        if (departedTableau(this)) return;
        if (this.moving || this.isArrivalPending()) {
            this._pendingPushRecoil = { expiresAt: now + MID_WALK_LATCH_MAX_MS };
            return;
        }
        this._pushRecoilUntil = Math.max(this._pushRecoilUntil || 0, now + PUSH_RECOIL_MS);
    }

    _observeRejectedPushes(now = Date.now()) {
        const events = this.agent?.gitEvents;
        if (!Array.isArray(events) || !events.length) return;
        for (const ev of events) {
            if (!ev || typeof ev !== 'object') continue;
            const type = String(ev.type || ev.kind || '').toLowerCase();
            if (type !== 'push') continue;
            const status = String(ev.status || '').toLowerCase();
            const stderr = String(ev.stderr || ev.error || ev.reason || '');
            const rejected = status === 'rejected' || status === 'failed'
                || ev.success === false
                || (ev.exitCode != null && Number.isFinite(Number(ev.exitCode)) && Number(ev.exitCode) !== 0)
                || /\brejected\b|non-fast-forward|failed to push/i.test(stderr);
            if (!rejected) continue;
            const ts = Number(ev.timestamp ?? ev.completedAt ?? ev.ts ?? 0);
            const key = String(ev.id || ev.commandHash || `${type}:${ts}`);
            if (this._seenRejectedPushIds.has(key)) continue;
            this._seenRejectedPushIds.add(key);
            if (Number.isFinite(ts) && ts > 0 && now - ts > PUSH_RECOIL_LIVE_MS) continue;
            this.triggerPushRecoil(now);
        }
    }

    _pushRecoilDrop(now = Date.now()) {
        if (!(this._pushRecoilUntil > now) || departedTableau(this)) return 0;
        if (this.motionScale <= 0) return PUSH_RECOIL_DROP_PX;
        const remaining = this._pushRecoilUntil - now;
        if (remaining > 600) return PUSH_RECOIL_DROP_PX;
        if (remaining > 300) return Math.max(1, PUSH_RECOIL_DROP_PX - 1);
        return 1;
    }

    // D7 — a nearby squadmate's verified win (`SquadNotice`): a body holding
    // a seat or a queue place faces the world point until `until`, then
    // turns back to the facing it had. Facing makes no claim of its own.
    noticeSquadmate(point, until) {
        if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y) || !Number.isFinite(until)) return;
        const restore = this._squadGlance?.restore ?? null;
        this._squadGlance = { x: point.x, y: point.y, until, restore };
    }

    _squadGlanceFacing(now) {
        const glance = this._squadGlance;
        if (!glance) return null;
        if (now >= glance.until) {
            this._squadGlance = null;
            // A body that left its place meanwhile keeps its own facing.
            if (glance.restore != null && now - glance.until < 1000) this._setFacingGoal(glance.restore);
            return null;
        }
        if (glance.restore == null) glance.restore = this._facingGoal ?? this.direction;
        return frontFacingDir(glance.x - this.x, glance.y - this.y);
    }

    // W4.9 — the local hour (fractional) of the atmosphere clock, or the
    // wall clock without a renderer.
    _dayHour() {
        const hour = Number(this.getDayHour?.());
        if (Number.isFinite(hour)) return hour;
        const now = new Date();
        return now.getHours() + now.getMinutes() / 60;
    }

    // W4.3 / W4.4 / W4.8 — the living crowd (CrowdRoutine). An IDLE villager
    // alternates its seat with a scenic stroll; a WORKING agent between
    // intents runs a short errand; a COMPLETED one winds down at the quay or
    // the Tavern, then waits inside the gate. Each leg is a place
    // (_restPlaceForState), so _syncRestPlace walks it, and a status change or
    // a real intent ends it the same frame. No leg starts under reduced
    // motion: every body then holds its place on its static frame.
    _advanceCrowdRoutine(now) {
        const crowd = this._crowd;
        const status = this.agent?.status || null;
        if (crowd.status !== status) this._resetCrowdRoutine(status);
        if (this.agent?.isDeparted === true) {
            crowd.place = null;
            return;
        }
        if (this.chatPartner || this.chatting || this.leaving || this.isArrivalPending?.() || this._straightWalk) return;
        if (status === AgentStatus.IDLE) this._advanceIdleLoop(now);
        else if (this._waitsForPint(now)) return;
        else if (status === AgentStatus.WORKING) this._advanceErrand(now);
        else if (status === AgentStatus.COMPLETED) this._advanceWindDown(now);
    }

    _waitsForPint(now) {
        const completed = this.agent?.status === AgentStatus.COMPLETED;
        this._subagentWait = advanceSubagentWait(this._subagentWait, this.agent, now, {
            hasLiveSubagents: completed && this.hasLiveSubagents?.(this.agent.id) === true,
        });
        return this._subagentWait?.pint === true;
    }

    _resetCrowdRoutine(status) {
        const crowd = this._crowd;
        // A think belongs to one WORKING stretch: a status change ends it.
        this._endStillWork();
        crowd.status = status;
        crowd.phase = status === AgentStatus.IDLE ? 'sit' : null;
        crowd.place = null;
        crowd.sitSince = null;
        crowd.until = 0;
        crowd.legStartedAt = 0;
        crowd.arrivedAt = null;
        crowd.intentSeenAt = 0;
    }

    _beginCrowdLeg(place, phase, now) {
        const crowd = this._crowd;
        crowd.phase = phase;
        crowd.place = place;
        crowd.legStartedAt = now;
        crowd.arrivedAt = null;
    }

    // Sit ≥ MIN_SIT_MS (seeded, so a tavern table stands up at different times),
    // stroll to a scenic point, dwell, sit again. The seat is released when
    // the stroll leaves (_syncRestPlace) and a seat is picked afresh after.
    _advanceIdleLoop(now) {
        const crowd = this._crowd;
        const id = this.agent.id;
        // W3-D — a squall (storm or heavy rain, never falling snow) drives
        // idle villagers to the nearest shelter at a run. The leg is its own
        // place (role 'shelter', its target tile in the key), so a villager
        // already on a seat stands up for it (_syncRestPlace).
        const shelter = this._weather
            ? squallShelter(this.agent, this._weather, this._screenToTile(this.x, this.y), {
                frozen: this._weatherFrozen(),
                date: this._weatherDate ?? null,
            })
            : null;
        if (shelter && this.motionScale > 0) {
            const targetKey = `${shelter.building}:${shelter.target?.tileX},${shelter.target?.tileY}`;
            if (crowd.phase !== 'shelter' || crowd.shelterKey !== targetKey) {
                const shelterBuilding = this._buildingForType(shelter.building)
                    || { type: shelter.building, visitTiles: [shelter.target] };
                crowd.shelterKey = targetKey;
                this._beginCrowdLeg({
                    role: 'shelter',
                    building: shelterBuilding,
                    target: shelter.target,
                    gait: 'run',
                    key: `shelter:${targetKey}`,
                }, 'shelter', now);
            }
            return;
        }
        if (crowd.phase === 'shelter') {
            crowd.phase = 'sit';
            crowd.place = null;
            crowd.shelterKey = null;
            crowd.sitSince = null;
            crowd.arrivedAt = null;
        }
        if (crowd.phase === 'stroll') {
            const dwelt = crowd.arrivedAt != null && now - crowd.arrivedAt >= strollDwellMs(id, crowd.cycle);
            const lost = crowd.arrivedAt == null && now - crowd.legStartedAt >= STROLL_LEG_TIMEOUT_MS;
            if (dwelt || lost) {
                crowd.cycle++;
                crowd.phase = 'sit';
                crowd.place = null;
                crowd.sitSince = null;
                crowd.arrivedAt = null;
            }
            return;
        }
        // The sit clock starts once the body holds its seat (or stands by one).
        if (this.visitRole !== 'rest' || this.moving) return;
        if (crowd.sitSince == null) {
            crowd.sitSince = now;
            crowd.until = now + sitDurationMs(id, crowd.cycle, sitScaleForHour(this._dayHour()));
        }
        if (now < crowd.until || this.motionScale <= 0 || !this.getAmbientDestination) return;
        const routineCap = strollCapForHour(this._dayHour());
        const destination = this.getAmbientDestination({
            agent: this.agent,
            sprite: this,
            recentBuildings: [...this.behavior.recentBuildings, ...crowd.recentScenic],
            cycle: this._targetCycle + crowd.cycle,
            role: 'stroll',
            routineCap,
        });
        if (!destination) {
            crowd.until = now + strollRetryMs(id, crowd.cycle);
            return;
        }
        crowd.recentScenic = [...crowd.recentScenic.slice(-2), destination.type];
        this._beginCrowdLeg({ role: 'stroll', building: destination, routineCap }, 'stroll', now);
    }

    // Between intents: ERRAND_GAP_MS after the last real intent, a short
    // errand from the recent-phase table. Any real intent ends it at once.
    _advanceErrand(now) {
        const crowd = this._crowd;
        const id = this.agent.id;
        // A real visit intent owns the route. Still-work never re-aims a body
        // that follows one: routing here would clear `_lastIntentId`, and the
        // update reroute would send the body back on every arrival.
        if (this._activeVisitIntent()) {
            this._endStillWork();
            crowd.intentSeenAt = now;
            crowd.place = null;
            crowd.arrivedAt = null;
            return;
        }
        if (this._advanceStillWork(now)) {
            crowd.place = null;
            crowd.arrivedAt = null;
            return;
        }
        if (crowd.place) {
            const dwelt = crowd.arrivedAt != null && now - crowd.arrivedAt >= errandDwellMs(id, crowd.cycle);
            const lost = crowd.arrivedAt == null && now - crowd.legStartedAt >= ERRAND_LEG_TIMEOUT_MS;
            if (dwelt || lost) this._endErrand(now);
            return;
        }
        if (!crowd.intentSeenAt || now - crowd.intentSeenAt < ERRAND_GAP_MS || now < crowd.cooldownUntil) return;
        if (this.motionScale <= 0 || this.moving) return;
        const hour = this._dayHour();
        const choice = errandChoice({
            agentId: id,
            cycle: crowd.cycle,
            recentBuildings: this.behavior.recentBuildings,
            currentBuilding: this._lastBuildingType,
            homeDistrict: homeDistrictFor(this.agent, { districtWeights: buildingWeightsForHour(hour), now }),
            weightFor: (type) => buildingWeightForHour(hour, type),
        });
        const building = choice?.kind === 'quay'
            ? QUAY_PLACES[routineHash(`${id}:quay:${crowd.cycle}`) % QUAY_PLACES.length]
            : this._buildingForType(choice?.building);
        if (!building) {
            this._endErrand(now);
            return;
        }
        this._beginCrowdLeg({ role: 'errand', kind: choice.kind, building }, 'errand', now);
    }

    // W3-D — Long Think (I2): a still worker keeps its own building's work
    // tiles (never an errand, so its room and tally hold). Only a body that
    // already works at a building qualifies: one with no building yet is
    // never invented into the Archive. The station is the tile it already
    // stands on (its own allocated slot), and each leg of the pace is an
    // ordinary work visit (role null), so `_syncRestPlace` never releases and
    // re-picks it. Arrived, the dwell holds for the whole think. True while
    // still-work owns the body.
    _advanceStillWork(now) {
        const ownBuilding = this._lastBuildingType ? this._buildingForType(this._lastBuildingType) : null;
        const still = ownBuilding
            ? stillWorkRoutine(this.agent, now, ownBuilding, {
                station: this._stillWorkStation || this._lastTargetTile,
                previousPose: this._stillWorkPose,
                reducedMotion: this.motionScale <= 0,
            })
            : null;
        if (!still?.stillWorkPose) {
            // The think ended on a real tool: one beat at a run back to work.
            if (still?.gait === 'run' && this._stillWorkPose) this._stillWorkRunBoostUntil = now + STILL_WORK_RUN_BOOST_MS;
            this._endStillWork();
            return false;
        }
        this._stillWorkPose = still.stillWorkPose;
        if (!this._stillWorkStation) {
            const stand = this._lastTargetTile || still.target;
            this._stillWorkStation = stand ? { tileX: stand.tileX, tileY: stand.tileY } : null;
        }
        const target = still.target || null;
        this._stillWorkTarget = target ? { ...target } : null;
        if (this.moving) return true;
        const targetKey = tileKeyOf(target);
        if (targetKey && targetKey !== tileKeyOf(this._lastTargetTile) && targetKey !== this._stillWorkRefusedKey) {
            const routed = this._routeToVisitTarget(ownBuilding, null, {
                ...target,
                facingPoint: still.facingPoint || target.facingPoint || null,
            }, { role: null, reason: 'still-work' });
            if (routed) {
                this._stillWorkRefusedKey = null;
                return true;
            }
            // An unreachable pace tile is not retried this think: hold here.
            this._stillWorkRefusedKey = targetKey;
        }
        this.waitTimer = Math.max(this.waitTimer || 0, 60);
        return true;
    }

    _endStillWork() {
        this._stillWorkPose = null;
        this._stillWorkStation = null;
        this._stillWorkTarget = null;
        this._stillWorkRefusedKey = null;
    }

    // Whether this body's current leg is urgent enough to run: the one-beat
    // return from a think to a real tool, or a squall shelter run.
    _urgentRunDue(now = Date.now()) {
        if (departedTableau(this) || this.chatPartner) return false;
        if (this.agent?.status === AgentStatus.WORKING && (this._stillWorkRunBoostUntil || 0) > now) return true;
        const crowd = this._crowd;
        return crowd?.place?.gait === 'run' && crowd.status === (this.agent?.status || null);
    }

    // The sky's precipitation is frozen (falling snow, never rain): its own
    // flag, else the month of `_weatherDate` (GroundState), else settled snow
    // on the props when the sky carries no flag and no date is known.
    _weatherFrozen(weather = this._weather) {
        if (!weather) return false;
        const date = this._weatherDate ?? null;
        if (precipitationFrozenFor(weather, { date })) return true;
        if (typeof weather.frozen === 'boolean' || date !== null) return false;
        return (Number(this.getSnowBucket?.()) || 0) > 0;
    }

    _endErrand(now) {
        const crowd = this._crowd;
        crowd.place = null;
        crowd.arrivedAt = null;
        crowd.cooldownUntil = now + errandCooldownMs(this.agent.id, crowd.cycle++);
    }

    // Last building → the quay or the Tavern → a brief rest → inside the gate,
    // where it waits for removal. Subagents return to their parent instead.
    _advanceWindDown(now) {
        const crowd = this._crowd;
        if (this.agent.isSubagent || this.motionScale <= 0) return;
        const id = this.agent.id;
        if (crowd.phase == null) {
            const stop = windDownStop(id) === 'quay'
                ? { role: 'winddown', building: QUAY_PLACES[routineHash(`${id}:quay`) % QUAY_PLACES.length] }
                : REST_PLACE;
            this._beginCrowdLeg(stop, 'winddown-stop', now);
            return;
        }
        if (crowd.phase !== 'winddown-stop') return;
        const dwelt = crowd.arrivedAt != null && now - crowd.arrivedAt >= windDownDwellMs(id);
        const lost = crowd.arrivedAt == null && now - crowd.legStartedAt >= STROLL_LEG_TIMEOUT_MS;
        if (dwelt || lost) this._beginCrowdLeg({ role: 'winddown', building: GATE_PLACE }, 'winddown-gate', now);
    }

    // A leg the allocator refused (cap reached, no free point) or the router
    // could not reach: the stroller stays seated and asks again later, the
    // worker cools down, a refused quay stop rests at the Tavern instead
    // (VB-6), and a refused gate leg gives way to the ordinary roam.
    _crowdLegRefused(now) {
        const crowd = this._crowd;
        const role = crowd.place?.role || null;
        const quayStop = role === 'winddown' && crowd.phase === 'winddown-stop';
        crowd.place = null;
        crowd.arrivedAt = null;
        if (role === 'stroll') {
            crowd.phase = 'sit';
            crowd.sitSince = now;
            crowd.until = now + strollRetryMs(this.agent.id, crowd.cycle);
        } else if (role === 'errand') {
            crowd.cooldownUntil = now + errandCooldownMs(this.agent.id, crowd.cycle++);
        } else if (quayStop) {
            this._beginCrowdLeg(REST_PLACE, 'winddown-stop', now);
        } else if (role === 'winddown') {
            crowd.phase = 'done';
        }
    }

    // Held-place frame (_holdRestPlace): the first one on a leg's place starts
    // its dwell; a scenic stop or the gate turns the body to look.
    _markCrowdArrival(now) {
        const crowd = this._crowd;
        const place = crowd.place;
        if (!place || crowd.arrivedAt != null) return;
        const role = place === REST_PLACE ? 'rest' : place.role;
        if (role !== this.visitRole) return;
        crowd.arrivedAt = now;
        if (role === 'rest' || role === 'errand') return;
        const point = this._lastVisitFacingPoint;
        if (point && Number.isFinite(Number(point.x)) && Number.isFinite(Number(point.y))) {
            const world = tileToWorld(Number(point.x), Number(point.y));
            this._setFacingGoal(dirFromVelocity(world.x - this.x, world.y - this.y));
            return;
        }
        const landmark = this._nearestLandmarkBuilding();
        if (landmark) this._faceBuilding(landmark);
    }

    _routeStateFor(building, intent) {
        if (intent) return 'traveling';
        return building.type?.startsWith('ambient:') ? 'wandering' : 'roaming';
    }

    _routeReasonFor(building, intent) {
        if (intent?.reason) return intent.reason;
        if (building.type?.startsWith('ambient:')) return 'scenic';
        return this.agent.status === AgentStatus.IDLE ? 'ambient' : 'status';
    }

    _phaseForAgentState(buildingType = this._lastBuildingType) {
        if (this.agent.status === AgentStatus.WAITING) return 'waiting';
        const type = String(buildingType || '').toLowerCase();
        if (type === 'harbor') return 'git';
        if (type === 'mine') return 'quota/resource';
        if (type === 'forge') return 'editing';
        if (type === 'taskboard') return 'testing';
        if (type === 'archive') return 'reading';
        if (type === 'portal') return 'researching';
        return 'coordinating';
    }

    _waypointsForVisitTarget(building, targetTileX, targetTileY) {
        if (building.routeViaRoads) return this._roadWaypointsForScenic(targetTileX, targetTileY);
        if (this.agent?.status !== AgentStatus.IDLE || !this.getRoadTiles) return null;
        const fromTile = this._screenToTile(this.x, this.y);
        const tileDist = Math.hypot(
            Number(targetTileX) - Number(fromTile.tileX),
            Number(targetTileY) - Number(fromTile.tileY),
        );
        return Number.isFinite(tileDist) && tileDist > 6
            ? this._roadWaypointsForScenic(targetTileX, targetTileY)
            : null;
    }

    _recoverBlockedTarget({ building, intent, seed, failedTarget }) {
        const baseReason = this._routeReasonFor(building, intent);
        const alternateCandidates = this._alternateVisitCandidates(building, failedTarget);
        if (alternateCandidates.length > 0) {
            const alternateTarget = this._visitTileForBuilding(building, seed + 101, intent, alternateCandidates);
            if (this._routeToVisitTarget(building, intent, alternateTarget, {
                reason: `${baseReason}:alternate-slot`,
                blockedReason: 'alternate-slot-unreachable',
                recovery: 'alternate-slot',
            })) {
                this._recordBlockedRecovery('alternate-slot', building, alternateTarget);
                return true;
            }
        }

        const roadTarget = this._nearestRoadOrWalkableFallback(failedTarget, building);
        if (roadTarget && this._routeToVisitTarget(building, intent, roadTarget, {
            reason: `${baseReason}:nearest-road`,
            blockedReason: 'nearest-road-unreachable',
            recovery: 'nearest-road',
            viaWaypoints: null,
        })) {
            this._recordBlockedRecovery(roadTarget.recoverySource || 'nearest-road', building, roadTarget);
            return true;
        }

        const scenicBuilding = this._scenicRecoveryBuilding(building);
        if (scenicBuilding) {
            const scenicTarget = this._visitTileForBuilding(scenicBuilding, seed + 211, null);
            if (this._routeToVisitTarget(scenicBuilding, null, scenicTarget, {
                reason: 'blocked:scenic-fallback',
                blockedReason: 'scenic-fallback-unreachable',
                recovery: 'scenic-fallback',
            })) {
                this._deferBlockedIntent(intent);
                this._recordBlockedRecovery('scenic-fallback', scenicBuilding, scenicTarget);
                return true;
            }
        }

        const fallbackBuilding = this._blockedFallbackBuilding(building);
        if (fallbackBuilding) {
            const fallbackTarget = this._visitTileForBuilding(fallbackBuilding, seed + 307, null);
            if (this._routeToVisitTarget(fallbackBuilding, null, fallbackTarget, {
                reason: 'blocked:fallback-building',
                blockedReason: 'fallback-building-unreachable',
                recovery: 'fallback-building',
            })) {
                this._deferBlockedIntent(intent);
                this._recordBlockedRecovery('fallback-building', fallbackBuilding, fallbackTarget);
                return true;
            }
        }

        this._recordBlockedRecovery('failed', building, failedTarget);
        this._deferBlockedIntent(intent, 3500);
        return false;
    }

    _deferBlockedIntent(intent, retryDelayMs = 5500) {
        if (!intent?.id) return;
        this._blockedIntentId = intent.id;
        this._blockedIntentRetryAfter = Date.now() + retryDelayMs;
    }

    _alternateVisitCandidates(building, failedTarget) {
        if (!building || !Array.isArray(building.visitTiles) || building.visitTiles.length <= 1) return [];
        const failedX = Math.round(Number(failedTarget?.tileX));
        const failedY = Math.round(Number(failedTarget?.tileY));
        return building.visitTiles.filter((tile) => {
            const tileX = Math.round(Number(tile?.tileX ?? tile?.x));
            const tileY = Math.round(Number(tile?.tileY ?? tile?.y));
            if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) return false;
            return tileX !== failedX || tileY !== failedY;
        });
    }

    _nearestRoadOrWalkableFallback(failedTarget, building) {
        const origin = {
            tileX: Number(failedTarget?.tileX),
            tileY: Number(failedTarget?.tileY),
        };
        if (!Number.isFinite(origin.tileX) || !Number.isFinite(origin.tileY)) return null;

        const road = this._nearestTileInSet(this.getRoadTiles?.(), origin, 9);
        if (road) {
            return {
                ...road,
                facingPoint: failedTarget?.facingPoint || this._buildingFacingPoint(building),
                recoverySource: 'nearest-road',
                meta: { recovery: 'nearest-road' },
            };
        }

        if (this.pathfinder?.nearestWalkable) {
            const nearest = this.pathfinder.nearestWalkable(Math.round(origin.tileX), Math.round(origin.tileY), 7);
            if (nearest) {
                return {
                    tileX: nearest.tileX,
                    tileY: nearest.tileY,
                    facingPoint: failedTarget?.facingPoint || this._buildingFacingPoint(building),
                    recoverySource: 'nearest-walkable',
                    meta: { recovery: 'nearest-walkable' },
                };
            }
        }
        return null;
    }

    _nearestTileInSet(tileSet, origin, maxRadius = 9) {
        if (!tileSet || !tileSet.size) return null;
        let best = null;
        let bestDist = Infinity;
        for (const key of tileSet) {
            const comma = String(key).indexOf(',');
            if (comma < 0) continue;
            const tileX = Number(String(key).slice(0, comma));
            const tileY = Number(String(key).slice(comma + 1));
            if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) continue;
            const dist = Math.hypot(tileX - origin.tileX, tileY - origin.tileY);
            if (dist > maxRadius || dist >= bestDist) continue;
            bestDist = dist;
            best = { tileX, tileY };
        }
        return best;
    }

    _scenicRecoveryBuilding(blockedBuilding) {
        if (!this.getAmbientDestination) return null;
        const scenic = this.getAmbientDestination({
            agent: this.agent,
            sprite: this,
            recentBuildings: this.behavior.recentBuildings,
            cycle: this._targetCycle + 17,
            blockedBuilding: blockedBuilding?.type || null,
        });
        if (!scenic || scenic.type === blockedBuilding?.type) return null;
        return scenic;
    }

    _blockedFallbackBuilding(blockedBuilding) {
        const candidates = [
            this._fallbackBuildingForState(),
            this._buildingForType('command'),
            this._buildingForType('taskboard'),
            BUILDING_DEFS[0],
        ].filter(Boolean);
        const seen = new Set();
        for (const candidate of candidates) {
            if (!candidate?.type || seen.has(candidate.type)) continue;
            seen.add(candidate.type);
            if (candidate.type !== blockedBuilding?.type) return candidate;
        }
        return candidates[0] || null;
    }

    _buildingFacingPoint(building) {
        const finite = (value) => Number.isFinite(Number(value));
        const raw = building?.facingPoint;
        if (raw && finite(raw.x ?? raw.tileX) && finite(raw.y ?? raw.tileY)) {
            return { x: Number(raw.x ?? raw.tileX), y: Number(raw.y ?? raw.tileY) };
        }
        const centre = buildingCentreTile(building);
        return centre ? { x: centre.tileX, y: centre.tileY } : null;
    }

    _recordBlockedRecovery(reason, building, target) {
        this._lastBlockedRecovery = {
            reason,
            building: building?.type || null,
            targetTile: target ? { tileX: target.tileX, tileY: target.tileY } : null,
            at: Date.now(),
        };
    }

    _roadWaypointsForScenic(targetTileX, targetTileY) {
        if (!this.getRoadTiles) return null;
        const fromTile = this._screenToTile(this.x, this.y);
        const toTile = { tileX: targetTileX, tileY: targetTileY };
        const entry = this._findNearestRoadTile(fromTile, toTile);
        const exit = this._findNearestRoadTile(toTile, fromTile);
        const waypoints = [];
        const fx = Math.round(fromTile.tileX);
        const fy = Math.round(fromTile.tileY);
        const tx = Math.round(targetTileX);
        const ty = Math.round(targetTileY);
        if (entry && (Math.round(entry.tileX) !== fx || Math.round(entry.tileY) !== fy)) {
            waypoints.push(entry);
        }
        if (exit && (Math.round(exit.tileX) !== tx || Math.round(exit.tileY) !== ty)) {
            const last = waypoints[waypoints.length - 1];
            if (!last || Math.round(last.tileX) !== Math.round(exit.tileX) || Math.round(last.tileY) !== Math.round(exit.tileY)) {
                waypoints.push(exit);
            }
        }
        return waypoints.length > 0 ? waypoints : null;
    }

    _fallbackBuildingForState() {
        const preferred = this.agent.status === AgentStatus.WORKING
            ? this._targetBuildingTypeForState()
            : this._ambientBuildingTypeForState();
        return this._buildingForType(preferred) || BUILDING_DEFS[0];
    }

    _ambientBuildingTypeForState() {
        const seed = Math.abs(this._hash(`${this.agent.id}:ambient:${this._targetCycle}`));
        const lastKnown = this.agent.lastKnownBuildingType || null;

        if (this.agent.status === AgentStatus.WORKING) {
            return this._targetBuildingTypeForState();
        }
        if (this.agent.status === AgentStatus.WAITING) {
            return lastKnown || 'taskboard';
        }
        if (this.agent.status === AgentStatus.ERRORED) {
            return 'watchtower';
        }
        if (this.agent.status === AgentStatus.RATE_LIMITED) {
            return 'watchtower';
        }
        if (this.agent.status === AgentStatus.WAITING_ON_USER) {
            return 'command';
        }

        if (lastKnown && (seed % 100) < this._lastKnownRevisitWeight()) return lastKnown;
        if (this.teamPlazaPreference && this.agent.teamName && (seed % 6) < 4) return 'command';
        if (this.agent.isSubagent && (seed % 6) < 2) return 'command';
        const totalTokens = (this.agent.tokens?.input || 0) + (this.agent.tokens?.output || 0);
        if (totalTokens > 0 && seed % 8 === 0 && this._recentBuildingCount('mine') < 2) return 'mine';

        const providerHome = PROVIDER_HOME_BUILDINGS[this._providerKey()];
        if (providerHome && seed % 11 === 0 && this._recentBuildingCount(providerHome) < 2) return providerHome;

        return this._ambientSequenceChoice(seed);
    }

    _lastKnownRevisitWeight() {
        const age = Number(this.agent.activityAgeMs);
        if (!Number.isFinite(age)) return 5;
        if (age <= 30000) return 35;
        if (age <= 90000) return 15;
        return 5;
    }

    _ambientSequenceChoice(seed) {
        for (let offset = 0; offset < AMBIENT_BUILDING_SEQUENCE.length; offset++) {
            const candidate = AMBIENT_BUILDING_SEQUENCE[(seed + offset) % AMBIENT_BUILDING_SEQUENCE.length];
            if (this._recentBuildingCount(candidate) < 2) return candidate;
        }
        return AMBIENT_BUILDING_SEQUENCE[seed % AMBIENT_BUILDING_SEQUENCE.length];
    }

    _recentBuildingCount(type) {
        return this.behavior.recentCount(type);
    }

    _ambientDestination(intent = null) {
        if (intent || this.agent.status !== AgentStatus.IDLE || !this.getAmbientDestination) return null;
        if ((this._targetCycle % 3) !== 1) return null;
        return this.getAmbientDestination({
            agent: this.agent,
            sprite: this,
            recentBuildings: this.behavior.recentBuildings,
            cycle: this._targetCycle,
        });
    }

    _visitTileForBuilding(building, seed, intent = null, candidatesOverride = null) {
        const allocated = this.allocateVisitTile?.({
            agent: this.agent,
            sprite: this,
            building,
            intent,
            candidates: candidatesOverride,
        });
        if (allocated && Number.isFinite(Number(allocated.tileX)) && Number.isFinite(Number(allocated.tileY))) {
            this._lastReservationId = allocated.reservationId || null;
            this._lastReservationRenewedAt = Date.now();
            this._lastVisitSlotId = allocated.slotId || null;
            this._lastVisitFacingPoint = allocated.facingPoint ? { ...allocated.facingPoint } : null;
            this._lastVisitMeta = {
                reservationId: allocated.reservationId || null,
                slotId: allocated.slotId || null,
                slotIndex: allocated.slotIndex ?? null,
                buildingType: allocated.buildingType || building?.type || null,
                queueGroup: allocated.queueGroup || null,
                queueIndex: Number.isInteger(allocated.queueIndex) ? allocated.queueIndex : null,
                queueDepth: Number.isInteger(allocated.queueDepth) ? allocated.queueDepth : null,
                queueOverflow: !!allocated.queueOverflow,
                overflow: !!allocated.overflow,
                scenic: !!allocated.scenic,
                relatedCluster: !!allocated.relatedCluster,
                score: Number.isFinite(Number(allocated.score)) ? Number(allocated.score) : null,
            };
            return {
                tileX: Number(allocated.tileX),
                tileY: Number(allocated.tileY),
                slotId: allocated.slotId || null,
                facingPoint: allocated.facingPoint ? { ...allocated.facingPoint } : null,
                meta: this._lastVisitMeta,
            };
        }
        this._lastReservationId = null;
        this._lastVisitMeta = null;
        const candidates = Array.isArray(candidatesOverride) && candidatesOverride.length
            ? candidatesOverride
            : Array.isArray(building.visitTiles) && building.visitTiles.length
            ? building.visitTiles
            : building.entrance
                ? [building.entrance]
                : [{
                    tileX: (building.x ?? building.position?.tileX ?? 0) + Math.floor((building.width || 1) / 2),
                    tileY: (building.y ?? building.position?.tileY ?? 0) + (building.height || 1),
                }];
        const chosen = candidates[seed % candidates.length];
        const jitterScale = this.agent.status === AgentStatus.WORKING ? 0.64 : 0.78;
        const jitterX = (this._noise(seed, 11) - 0.5) * jitterScale;
        const jitterY = (this._noise(seed, 17) - 0.5) * jitterScale;
        const facingPoint = chosen?.facingPoint
            ? { ...chosen.facingPoint }
            : this._buildingFacingPoint(building);
        this._lastVisitSlotId = chosen?.slotId || null;
        this._lastVisitFacingPoint = facingPoint;
        return {
            tileX: Number(chosen.tileX) + jitterX,
            tileY: Number(chosen.tileY) + jitterY,
            slotId: chosen?.slotId || null,
            facingPoint,
            meta: {
                reservationId: null,
                slotId: chosen?.slotId || null,
                slotIndex: null,
                buildingType: building?.type || null,
                fallback: true,
            },
        };
    }

    _buildingForType(type) {
        const normalized = normalizeBuildingType(type);
        if (!normalized) return null;
        return this.getBuilding?.(normalized)
            || BUILDING_DEFS.find((b) => b.type === normalized)
            || null;
    }

    _activeVisitIntent() {
        const intent = this.getIntentForAgent?.(this.agent?.id);
        if (
            intent?.id &&
            this._blockedIntentId === intent.id &&
            Date.now() < this._blockedIntentRetryAfter
        ) {
            return null;
        }
        return intent?.building ? intent : null;
    }

    _rememberRouteIntent(intent) {
        if (!intent) {
            this._lastIntentSnapshot = null;
            this._intentStableUntil = 0;
            return;
        }
        const now = Date.now();
        const sourceProfile = INTENT_SOURCE_MOTION[intent.source] || INTENT_SOURCE_MOTION.tool;
        const ttlRemaining = Number.isFinite(Number(intent.expiresAt))
            ? Math.max(0, Number(intent.expiresAt) - now)
            : sourceProfile.stableMs;
        const priority = Number(intent.priority);
        const priorityBonus = Number.isFinite(priority) ? Math.max(0, priority - 70) * 45 : 0;
        const stableMs = Math.max(
            MIN_INTENT_STABLE_MS,
            Math.min(MAX_INTENT_STABLE_MS, sourceProfile.stableMs + priorityBonus, ttlRemaining || sourceProfile.stableMs),
        );
        this._intentStableUntil = now + stableMs;
        this._lastIntentSnapshot = {
            id: intent.id || null,
            source: intent.source || null,
            building: intent.building || null,
            reason: intent.reason || null,
            phase: intent.phase || null,
            goal: intent.goal || null,
            itinerary: this._cloneIntentItinerary(intent.itinerary),
            priority: Number.isFinite(priority) ? priority : null,
            expiresAt: Number.isFinite(Number(intent.expiresAt)) ? Number(intent.expiresAt) : null,
            interruptible: intent.interruptible !== false,
            stableUntil: this._intentStableUntil,
        };
    }

    _cloneIntentItinerary(itinerary) {
        if (!itinerary) return null;
        return {
            ...itinerary,
            route: Array.isArray(itinerary.route) ? [...itinerary.route] : [],
        };
    }

    _adoptIntentWithoutRetarget(intent) {
        if (!intent?.id) return;
        this._lastIntentId = intent.id;
        this._rememberRouteIntent(intent);
        this.behavior.acceptIntent?.(intent, {
            building: this._lastBuildingType,
            reason: intent.reason || 'same-building-intent',
            targetTile: this._lastTargetTile,
            phase: intent.phase,
            interruptible: intent.interruptible,
        });
    }

    _shouldRetargetForIntent(intent, nextBuildingType, nextIntentId) {
        const buildingChanged = nextBuildingType !== this._lastBuildingType;
        const nextPriority = Number(intent?.priority ?? 0);
        // Alerts and chat always preempt, even a just-arrived work visit.
        if (this.chatPartner || nextPriority >= 90
            || this.agent.status === AgentStatus.ERRORED
            || this.agent.status === AgentStatus.RATE_LIMITED
            || this.agent.status === AgentStatus.WAITING_ON_USER) return true;
        const now = Date.now();
        const currentPriority = Number(this._lastIntentSnapshot?.priority ?? 0);
        const arrivedAt = this.behavior?.arrivedAt;
        if (arrivedAt != null && now - arrivedAt < 5000 && nextPriority <= currentPriority) return false;
        if (!nextIntentId) return buildingChanged;
        if (!this._lastIntentSnapshot || !this._lastIntentSnapshot.id) return true;
        if (nextIntentId === this._lastIntentSnapshot.id) return buildingChanged;
        const priorityDelta = Number.isFinite(nextPriority) && Number.isFinite(currentPriority)
            ? nextPriority - currentPriority
            : 0;
        if (priorityDelta >= SAME_INTENT_BUILDING_PRIORITY_DELTA) return true;
        if (!buildingChanged) return false;
        if (now >= this._intentStableUntil && this.behavior?.interruptible !== false) return true;
        return false;
    }

    _releaseVisitReservation() {
        if (!this._lastReservationId && !this.agent?.id) return;
        this.releaseVisitReservation?.(this.agent?.id, this._lastReservationId);
        this._lastReservationId = null;
        this._lastVisitSlotId = null;
        this._lastVisitFacingPoint = null;
        this._lastVisitMeta = null;
        this._lastReservationRenewedAt = 0;
        this.visitRole = null;
        this._restSeat = null;
        this._restBuilding = null;
    }

    _renewVisitReservation() {
        if (!this._lastReservationId || !this.agent?.id || !this.renewVisitReservation) return;
        const now = Date.now();
        if (now - this._lastReservationRenewedAt < 5000) return;
        if (this.renewVisitReservation(this.agent.id, this._lastReservationId)) {
            this._lastReservationRenewedAt = now;
            return;
        }
        this._lastReservationRenewedAt = now;
        // A rest reservation that expired (e.g. during a hidden tab) or was
        // superseded must be re-claimed; if another villager took the seat,
        // move to the newly allocated free place.
        if (
            this.visitRole === 'rest'
            && !this.leaving
            && !this.chatting
            && !this.chatPartner
            && !this.isArrivalPending?.()
            && this.allocateVisitTile
        ) {
            const target = this._placeTarget(REST_PLACE);
            if (!target) return;
            const sameSeat = Boolean(this._restSeat && target.meta?.seat?.id === this._restSeat.id);
            const current = this._lastTargetTile;
            const sameTile = Boolean(current && current.tileX === target.tileX && current.tileY === target.tileY);
            if (sameSeat || (!this._restSeat && !target.meta?.seat && sameTile)) return;
            this._lastPathTileKey = null;
            this._routeToVisitTarget(REST_PLACE, null, target);
        }
    }

    _assignTarget(targetScreenX, targetScreenY, targetTileX, targetTileY, viaWaypoints = null) {
        this._targetReachable = true;
        // A new route: any fan place (7.4), chat-approach mark and straight
        // walk belong to the old one.
        this._fanTarget = null;
        this._chatApproachRoute = false;
        this._straightWalk = false;
        if (!this.pathfinder) {
            this.targetX = targetScreenX;
            this.targetY = targetScreenY;
            this.waypoints = [];
            return;
        }
        this._snapToNearestWalkable();
        const fromTile = this._screenToTile(this.x, this.y);
        const viaKey = viaWaypoints?.length
            ? '|' + viaWaypoints.map((w) => `${Math.round(w.tileX)},${Math.round(w.tileY)}`).join('|')
            : '';
        const tileKey = `${formatTileKey(Math.round(targetTileX), Math.round(targetTileY))}${viaKey}`;
        if (tileKey === this._lastPathTileKey && this.waypoints.length > 0 && this._pathAgeFrames < 30) {
            this._pathAgeFrames++;
            return;
        }
        this._pathAgeFrames = 0;
        this._lastPathTileKey = tileKey;
        const finalTarget = { tileX: targetTileX, tileY: targetTileY };
        let tilePath = this._findStitchedPath(fromTile, finalTarget, viaWaypoints);
        const finalTile = tilePath[tilePath.length - 1];
        const targetTile = {
            tileX: Math.round(targetTileX),
            tileY: Math.round(targetTileY),
        };
        if (
            !finalTile
            || Math.max(
                Math.abs(finalTile.tileX - targetTile.tileX),
                Math.abs(finalTile.tileY - targetTile.tileY),
            ) > 1
        ) {
            this._targetReachable = false;
            this._releaseVisitReservation();
            this.waypoints = [];
            this.targetX = this.x;
            this.targetY = this.y;
            return;
        }
        this.waypoints = tilePath.map((t) => ({
            ...tileToWorld(t),
        }));
        if (
            this._isScreenPointWalkable(targetScreenX, targetScreenY)
        ) {
            this.waypoints[this.waypoints.length - 1] = { x: targetScreenX, y: targetScreenY };
        }
        this._keepBridgeLanes(tilePath, fromTile);
        const head = this.waypoints[0];
        this.targetX = head.x;
        this.targetY = head.y;
    }

    // BR-3 — a route's waypoints on a landmark deck or landing move onto the
    // walker's lane (the side IsometricRenderer._laneSideForSprite steers it
    // to). Deck tiles use `laneOffsetPx`; landing tiles use
    // `landingLaneOffsetPx` (e.g. ±4 px on the central bridge to keep opposing
    // streams split at the stairs, tapering to 0 on bridges without one). The
    // route's end never moves, nor does a waypoint whose lane point or adjacent
    // segment would cross unwalkable tiles.
    _keepBridgeLanes(tilePath, fromTile) {
        const crossings = this._crossingTiles();
        if (!crossings.size) return;
        const points = this.waypoints;
        const crossingAt = (index) => {
            const tile = index < 0 ? fromTile : tilePath[index];
            return tile ? crossings.get(`${Math.round(tile.tileX)},${Math.round(tile.tileY)}`) : undefined;
        };
        for (let index = 0; index < points.length - 1; index++) {
            const crossing = crossingAt(index);
            if (crossing?.info.kind !== 'landmark') continue;
            const prev = index > 0 ? tileToWorld(tilePath[index - 1]) : { x: this.x, y: this.y };
            const next = tileToWorld(tilePath[index + 1]);
            const shift = bridgeLaneShift(crossing.info, next.x - prev.x, next.y - prev.y, {
                landing: Boolean(crossing.landing),
            });
            if (!shift) continue;
            const x = points[index].x + shift.x;
            const y = points[index].y + shift.y;
            const prevPoint = index > 0 ? points[index - 1] : { x: this.x, y: this.y };
            const nextPoint = points[index + 1];
            if (
                this._isScreenPointWalkable(x, y)
                && this._isScreenSegmentWalkable(prevPoint.x, prevPoint.y, x, y)
                && this._isScreenSegmentWalkable(x, y, nextPoint.x, nextPoint.y)
            ) {
                points[index] = { x, y };
            }
        }
    }

    // BR-3 / BR-5 — the crossing tiles of this body's bridge map, built once
    // per map (the renderer builds the map once per terrain).
    _crossingTiles() {
        if (!this._crossingTileMap || this._crossingTilesFor !== this.bridgeTiles) {
            this._crossingTilesFor = this.bridgeTiles;
            this._crossingTileMap = bridgeCrossingTiles(this.bridgeTiles);
        }
        return this._crossingTileMap;
    }

    // BR-5 — the body stands on a bridge deck or landing tile: no chat and no
    // stop-and-look starts there.
    standsOnCrossing() {
        const crossings = this._crossingTiles();
        if (!crossings.size) return false;
        const tile = worldToTile(this.x, this.y);
        return crossings.has(`${Math.round(tile.tileX)},${Math.round(tile.tileY)}`);
    }

    // Gate apron behind the village gatehouse wall: excluded from chat matching
    // and chat start so arrivals walk clear into open plaza before pairing.
    standsOnGateApron() {
        if (!Number.isFinite(this.x) || !Number.isFinite(this.y)) return false;
        const tile = worldToTile(this.x, this.y);
        return tile.tileY >= 36.5 && Math.abs(tile.tileX - VILLAGE_GATE.tileX) <= 2.5;
    }

    // The fan place (7.4) this body's route ends on, when the renderer re-aimed
    // the route's last point there; else null.
    _routeEndFanPlace() {
        const fan = this._fanTarget;
        if (!fan) return null;
        const end = this.waypoints?.length ? this.waypoints[this.waypoints.length - 1] : { x: this.targetX, y: this.targetY };
        return end && end.x === fan.x && end.y === fan.y ? fan : null;
    }

    _findStitchedPath(fromTile, toTile, viaWaypoints) {
        if (!viaWaypoints || viaWaypoints.length === 0) {
            return this.pathfinder.findPath(fromTile, toTile, this.bridgeTiles, this._pathOptions(fromTile, toTile));
        }
        const stitched = [];
        let leg = fromTile;
        const legs = [...viaWaypoints, toTile];
        for (const next of legs) {
            if (Math.round(leg.tileX) === Math.round(next.tileX) && Math.round(leg.tileY) === Math.round(next.tileY)) {
                continue;
            }
            const segment = this.pathfinder.findPath(leg, next, this.bridgeTiles, this._pathOptions(leg, next));
            if (segment.length === 0) {
                return this.pathfinder.findPath(fromTile, toTile, this.bridgeTiles, this._pathOptions(fromTile, toTile));
            }
            // Pathfinder.findPath already omits `leg` and returns simplified corners,
            // so deduplicate only an exact repeated point rather than dropping the
            // next leg's first corner.
            const last = stitched[stitched.length - 1];
            if (last && segment[0] && last.tileX === segment[0].tileX && last.tileY === segment[0].tileY) {
                segment.shift();
            }
            stitched.push(...segment);
            leg = stitched[stitched.length - 1] || next;
        }
        if (stitched.length === 0) {
            return this.pathfinder.findPath(fromTile, toTile, this.bridgeTiles, this._pathOptions(fromTile, toTile));
        }
        return stitched;
    }

    _pathOptions(fromTile, toTile) {
        const distance = Math.hypot(
            Number(toTile?.tileX) - Number(fromTile?.tileX),
            Number(toTile?.tileY) - Number(fromTile?.tileY),
        );
        const routing = this.getRoutingContext?.();
        const standingTiles = routing?.standingTiles;
        const standingVersion = routing?.standingVersion || '';
        if (Number.isFinite(distance) && distance <= LOCAL_DIRECT_PATH_TILE_DISTANCE) {
            return standingTiles?.size ? { standingTiles, standingVersion } : null;
        }
        const roadTiles = this.getRoadTiles?.();
        const bridgeTiles = this.bridgeTiles;
        const laneTiles = routing?.laneTiles;
        if (!roadTiles?.size && !bridgeTiles?.size && !laneTiles?.size && !standingTiles?.size) return null;
        let plazaTiles = routing?.plazaTiles;
        if (!plazaTiles) {
            if (this._routeLaneMap !== laneTiles) {
                this._routeLaneMap = laneTiles;
                this._routePlazaTiles = new Set();
                for (const [key, info] of laneTiles?.entries?.() || []) {
                    if (info?.plazaLike) this._routePlazaTiles.add(key);
                }
            }
            plazaTiles = this._routePlazaTiles;
        }

        const personalityBucket = routePersonalityFor(this.agent?.sessionId || this.agent?.id || this.agent?.agentId);
        const weights = ROUTE_PERSONALITIES[personalityBucket];
        // Cache the authored crossing ids with the terrain map, not per trip.
        if (this._routeBridgeMap !== bridgeTiles) {
            this._routeBridgeMap = bridgeTiles;
            const ids = [...new Set([...(bridgeTiles?.values?.() || [])]
                .map(info => info?.bridgeId).filter(Boolean))].sort();
            const riverIds = ids.filter(id => id.includes('river'));
            this._routeBridgeIds = riverIds.length >= 2 ? riverIds : ids;
        }
        const bridgeIds = this._routeBridgeIds || [];
        const preferredBridgeId = bridgeIds[weights.bridgePreference % bridgeIds.length] || '';

        return {
            preferRoads: true,
            roadTiles,
            preferredTiles: roadTiles,
            laneTiles,
            plazaTiles,
            bridgeTiles,
            congestionTiles: routing?.congestionTiles,
            congestionVersion: routing?.congestionVersion || '',
            standingTiles,
            standingVersion,
            personalityBucket,
            preferredBridgeId,
            weights,
            cacheKey: `roads:${roadTiles?.size || 0}:lanes:${laneTiles?.size || 0}:plazas:${plazaTiles?.size || 0}:bridges:${bridgeTiles?.size || 0}`,
        };
    }

    _findNearestRoadTile(fromTile, towardTile, maxRadius = 6) {
        const roads = this.getRoadTiles?.();
        if (!roads || !roads.size) return null;
        const fx = Number(fromTile?.tileX);
        const fy = Number(fromTile?.tileY);
        const tx = Number(towardTile?.tileX);
        const ty = Number(towardTile?.tileY);
        if (!Number.isFinite(fx) || !Number.isFinite(fy)) return null;
        const dirX = Number.isFinite(tx) ? tx - fx : 0;
        const dirY = Number.isFinite(ty) ? ty - fy : 0;
        const hasDir = (dirX !== 0 || dirY !== 0);
        let best = null;
        let bestDist = Infinity;
        for (const key of roads) {
            const comma = key.indexOf(',');
            if (comma < 0) continue;
            const rx = Number(key.slice(0, comma));
            const ry = Number(key.slice(comma + 1));
            if (!Number.isFinite(rx) || !Number.isFinite(ry)) continue;
            if (this.pathfinder && !this.pathfinder.isWalkable(rx, ry)) continue;
            const dx = rx - fx;
            const dy = ry - fy;
            const dist = Math.hypot(dx, dy);
            if (dist > maxRadius) continue;
            if (hasDir && (dirX * dx + dirY * dy) < 0) continue;
            if (dist < bestDist) {
                bestDist = dist;
                best = { tileX: rx, tileY: ry };
            }
        }
        return best;
    }

    _isScreenPointWalkable(x, y) {
        if (this.isPointWalkable) return this.isPointWalkable(x, y);
        if (!this.pathfinder) return true;
        const tile = this._screenToTile(x, y);
        return this.pathfinder.isWalkable(Math.round(tile.tileX), Math.round(tile.tileY))
            && !inVillageMasonry(tile.tileX, tile.tileY);
    }

    _isScreenSegmentWalkable(x0, y0, x1, y1) {
        if (!this.pathfinder) return true;
        const dist = Math.hypot(x1 - x0, y1 - y0);
        if (dist <= 4) return this._isScreenPointWalkable(x1, y1);
        const steps = Math.min(48, Math.max(4, Math.ceil(dist / 6)));
        for (let step = 1; step <= steps; step++) {
            const t = step / steps;
            if (!this._isScreenPointWalkable(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t)) return false;
        }
        return true;
    }

    _screenToTile(x, y) {
        return worldToTile(x, y);
    }

    _snapToNearestWalkable(maxRadius = 8) {
        if (!this.pathfinder || typeof this.pathfinder.nearestWalkable !== 'function') return false;
        const tile = this._screenToTile(this.x, this.y);
        const tileX = Math.round(tile.tileX);
        const tileY = Math.round(tile.tileY);
        if (this.pathfinder.isWalkable(tileX, tileY)) return false;

        const nearest = this.pathfinder.nearestWalkable(tileX, tileY, maxRadius);
        if (!nearest) return false;

        const screen = tileToWorld(nearest);
        this.x = screen.x;
        this.y = screen.y;
        this.targetX = screen.x;
        this.targetY = screen.y;
        this.waypoints = [];
        this._lastPathTileKey = null;
        return true;
    }

    _targetBuildingTypeForState() {
        if (this.agent.status === AgentStatus.WORKING) {
            return resolveUpdateRouteBuilding({
                agent: this.agent,
                status: this.agent.status,
                targetBuilding: this.agent.targetBuildingType,
                lastKnownBuilding: this.agent.lastKnownBuildingType,
            });
        }
        if (this.agent.status === AgentStatus.WAITING) return this.agent.targetBuildingType || this.agent.lastKnownBuildingType || 'taskboard';
        if (this.agent.status === AgentStatus.IDLE) return this._ambientBuildingTypeForState();
        return null;
    }

    _waitDurationForState() {
        const intent = this._currentMotionIntent();
        let base = 90;
        if (this.agent.status === AgentStatus.WORKING) {
            base = 300; // Five seconds on the shared virtual 60 Hz clock.
            const pendingSince = this.agent.turnState === 'tool_pending' ? this.agent.pendingSince : null;
            if (pendingSince != null && Number.isFinite(Number(pendingSince))) {
                const observedMs = Math.max(0, Date.now() - Number(pendingSince));
                base += Math.min(180, observedMs / REF_DT_MS * 0.25);
            }
        }
        if (this.agent.status === AgentStatus.WAITING) base = 180;
        if (this.agent.status === AgentStatus.IDLE) base = 310;

        const priority = Number(intent?.priority);
        const priorityBonus = Number.isFinite(priority) ? (priority - 60) * 0.9 : 0;
        const ttlMs = Number.isFinite(Number(intent?.expiresAt))
            ? Math.max(0, Number(intent.expiresAt) - Date.now())
            : 0;
        const ttlBonus = ttlMs > 0 ? Math.min(85, ttlMs / 900) : 0;
        const seed = Math.abs(this._hash(`${this.agent.id}:${intent?.id || this._lastBuildingType || 'ambient'}:${this._lastVisitSlotId || ''}`));
        const jitter = Math.floor((this._noise(seed, 29) - 0.5) * 44);
        const dwell = (base + priorityBonus + ttlBonus + jitter) * this._intentDwellMultiplier(intent);
        const minimum = this.agent.status === AgentStatus.WORKING ? 240 : 45;
        return Math.round(this._clamp(dwell, minimum, 480));
    }

    // V7 — travel speed is always a whole rung (px per 16.67 ms), so the
    // distance-driven legs hold each walk frame for the same whole number of
    // refreshes. The state picks the rung; intent, model temperament and mood
    // move it at most one rung, and only WORKING may walk the top rung, so the
    // gait still ranks urgency (WORKING > WAITING > IDLE). Congestion drops
    // whole rungs. A chat approach walks the top rung; it never sprints.
    _speedForState() {
        const top = SPEED_RUNGS.length - 1;
        if (this.chatPartner) return SPEED_RUNGS[this._followRung(top)];
        const status = this.agent.status;
        // W3-D — a squall shelter run and a think's one-beat return to a real
        // tool take the top rung (and the run strip, `_runGaitDue`); a still
        // worker's pace between its two tiles is the gentlest stroll.
        if (this._urgentRunDue()) {
            let rung = top;
            if (this._congestedBuilding()) rung = Math.min(rung, speedRungIndex(SPEED_RUNGS[rung] * CONGESTION_GAIT_SCALE));
            return SPEED_RUNGS[this._followRung(rung)];
        }
        if (status === AgentStatus.WORKING && this._stillWorkPose === 'pace-work') {
            return SPEED_RUNGS[this._followRung(RUNG_STROLL)];
        }
        let base = RUNG_WAITING;
        if (status === AgentStatus.WORKING) base = RUNG_WORKING;
        else if (status === AgentStatus.IDLE) {
            const type = this._lastBuildingType;
            base = typeof type === 'string' && type.startsWith('ambient:') ? RUNG_STROLL : RUNG_IDLE;
        }
        const temperament = this._intentSpeedMultiplier(this._currentMotionIntent())
            * this._modelBehavior.walkPace
            * this._moodGaitMultiplier();
        const ceiling = base === RUNG_WORKING ? RUNG_WORKING : RUNG_WORKING - 1;
        let rung = this._clamp(
            speedRungIndex(SPEED_RUNGS[base] * temperament),
            Math.max(0, base - 1),
            Math.min(base + 1, ceiling),
        );
        if (this._congestedBuilding()) rung = Math.min(rung, speedRungIndex(SPEED_RUNGS[rung] * CONGESTION_GAIT_SCALE));
        return SPEED_RUNGS[this._followRung(rung)];
    }

    // 7.4 — the trailing walker of a same-course pair (marked by the
    // renderer's local avoidance with its leader's gait) keeps a loose file
    // one rung below the slower of itself and that leader.
    _followRung(rung) {
        if (!this._followGap) return rung;
        const leaderRung = typeof this._followGap === 'number' ? speedRungIndex(this._followGap) : rung;
        return Math.max(0, Math.min(rung, leaderRung) - 1);
    }

    // 7.4 — a trailing walker closer than the renderer's yield gap behind its
    // leader (`_followYield`) plants on its nearest contact frame and waits
    // while the leader draws ahead; it resumes on that frame, the stride
    // re-phased like after any hold. One wait lasts at least
    // FOLLOW_YIELD_MIN_MS. A 'file' wait (its chain of leaders ends at a
    // walker that steps) lasts as long as the queue; a 'knot' wait (a planted
    // head, or walkers waiting on each other) at most FOLLOW_YIELD_MAX_MS,
    // then the body walks FOLLOW_YIELD_WALK_OUT_MS before it may wait again,
    // so no knot can lock. Under reduced motion the body just stands on its
    // static frame for the wait.
    _yieldToLeader(dt) {
        // A bridge traffic lock hold always overrides any post-knot walk-out
        // window so the walker plants cleanly instead of moonwalking in place.
        if (this._followYield === 'bridge' && (this._followYieldMs || 0) < 0) {
            this._followYieldMs = 0;
        }
        const waited = this._followYieldMs || 0;
        if (waited < 0) {
            this._followYieldMs = Math.min(0, waited + dt);
            return false;
        }
        const beat = waited > 0 && waited < FOLLOW_YIELD_MIN_MS;
        if (!this._followYield && !beat) {
            this._followYieldMs = 0;
            this._followKnotMs = 0;
            return false;
        }
        if (this._followYield === 'knot') {
            this._followKnotMs = (this._followKnotMs || 0) + dt;
        } else if (this._followYield) {
            // Active non-knot wait ('bridge' or moving file) resets knot timer;
            // a falsy `_followYield` during the 120 ms `beat` preserves
            // `_followKnotMs` so oscillating yields can never livelock at 0 ms.
            this._followKnotMs = 0;
        }
        if (this._followKnotMs >= FOLLOW_YIELD_MAX_MS) {
            this._followYieldMs = -FOLLOW_YIELD_WALK_OUT_MS;
            this._followKnotMs = 0;
            return false;
        }
        const animated = this.motionScale > 0;
        if (animated && !(this._followYieldMs > 0)) {
            const contact = nearestContactFrame(this.frame);
            // Half a pixel into the contact frame, so re-taking the stride
            // phase (at most a quarter step) never shows the frame before it.
            this._strideDistance = WALK_FRAMES * WALK_PIXELS_PER_FRAME
                + contact * WALK_PIXELS_PER_FRAME + FOLLOW_YIELD_ENTRY_PX - this._stridePhase;
            this.frame = contact;
            this.walkFrame = contact;
        }
        this._followYieldMs = (this._followYieldMs || 0) + dt;
        this._stepStartX = NaN;
        this._stepLength = 0;
        this._gaitSpeed = 0;
        this._stridePhaseStale = true;
        this.animState = animated ? 'walk' : 'idle';
        return true;
    }

    /** Mood remains primary: tired/distressed drag, anxious/proud quicken. */
    _moodGaitMultiplier() {
        return moodBehaviorMultiplier(this.agent?.mood, 'walkPace');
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

    // #40 — true when the agent is in an error/limit incident and storming the
    // Pharos. Errored/rate-limited agents already route to the watchtower (see
    // `_ambientBuildingTypeForState`); this drives the distinct distressed gait
    // and the recovery relief beat.
    _isStorming() {
        const status = this.agent?.status;
        return status === AgentStatus.ERRORED || status === AgentStatus.RATE_LIMITED;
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

    // AG-6 — the one facing a distress pose holds, else null. The ground
    // sitter faces SE or SW (its sit strip's columns), on its building's side.
    _distressFacing() {
        const pose = this._distressPose();
        if (pose === DISTRESS_ERRORED) return DIR_N;
        if (pose !== DISTRESS_LIMITED) return null;
        const bearing = this._workBearing;
        const side = bearing == null ? (this._idlePhaseFrames & 1 ? 1 : -1) : Math.cos(bearing);
        return side >= 0 ? DIR_SE : DIR_SW;
    }

    // AG-5 — a lead waiting on its subagents at its rest place stands up
    // while one of its children is observed waiting on the operator or
    // errored: returns that child's sprite, else null. Never inferred from
    // the wait itself; the renderer reads the child's own status.
    _risenForChild() {
        if (this.visitRole !== 'rest' || this.moving || this.chatting || this._subagentWait?.pint !== true) return null;
        return this.getBlockedChild?.(this.agent?.id) || null;
    }

    /** Destination/current building when over visit capacity, else null. */
    _congestedBuilding() {
        const type = this._lastBuildingType
            || this.agent?.targetBuildingType
            || this.agent?.lastKnownBuildingType
            || null;
        if (!type) return null;
        const building = this._buildingForType(type);
        return building?.isCongested?.() ? building : null;
    }

    _currentMotionIntent() {
        const activeIntent = this._activeVisitIntent();
        if (activeIntent?.id && activeIntent.id === this._lastIntentId) return activeIntent;
        return this._lastIntentSnapshot;
    }

    _intentDwellMultiplier(intent) {
        if (!intent) return 1;
        const sourceProfile = INTENT_SOURCE_MOTION[intent.source] || INTENT_SOURCE_MOTION.tool;
        const phaseProfile = PHASE_MOTION[intent.phase] || null;
        return (sourceProfile.dwell || 1) * (phaseProfile?.dwell || 1);
    }

    _intentSpeedMultiplier(intent) {
        if (!intent) return 1;
        const sourceProfile = INTENT_SOURCE_MOTION[intent.source] || INTENT_SOURCE_MOTION.tool;
        const phaseProfile = PHASE_MOTION[intent.phase] || null;
        const priority = Number(intent.priority);
        const priorityFactor = Number.isFinite(priority)
            ? this._clamp(1 + ((priority - 70) / 260), 0.86, 1.16)
            : 1;
        const expiresAt = Number(intent.expiresAt);
        const ttlFactor = Number.isFinite(expiresAt) && expiresAt - Date.now() < 6000 ? 1.06 : 1;
        return (sourceProfile.speed || 1) * (phaseProfile?.speed || 1) * priorityFactor * ttlFactor;
    }

    _clamp(value, min, max) {
        return Math.max(min, Math.min(max, value));
    }

    setMotionScale(scale) {
        this.motionScale = scale;
        // Turning on reduced motion cancels an acknowledgement already in flight.
        if (!(scale > 0)) {
            this._handoffAckStart = null;
            // V7 — reduced motion snaps: a turn in progress lands on its goal
            // and the gait beats end, so the static frame is the settled one.
            if (this._facingGoal != null) this.direction = this._facingGoal;
            this._facingGoal = null;
            this._facingPivot = false;
            this._startBeatMs = 0;
            this._stopBeatMs = 0;
        }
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

    setTeamPlazaPreference(enabled) {
        this.teamPlazaPreference = !!enabled;
    }

    setFamilyPlazaPreference(tileX, tileY) {
        // route to AgentBehaviorState (30 s TTL).
        this.behavior?.setFamilyPlazaPreference?.(tileX, tileY);
    }

    setTilePosition(tileX, tileY) {
        const screen = tileToWorld(tileX, tileY);
        this.x = screen.x;
        this.y = screen.y;
        this.targetX = screen.x;
        this.targetY = screen.y;
        this.moving = false;
        this.waitTimer = 0;
        this.waypoints = [];
        this._lastPathTileKey = null;
        this._resetWalkCycle();
    }

    walkToTile(tileX, tileY) {
        const screen = tileToWorld(tileX, tileY);
        this._releaseVisitReservation();
        this.chatPartner = null;
        this.chatting = false;
        this.chatSinceMs = null;
        this._chatStartMsgKey = null;
        this.chatBubbleAnim = 0;
        this.setArrivalState('visible');
        this._lastPathTileKey = null;
        this._assignTarget(screen.x, screen.y, tileX, tileY);
        this.moving = this._targetReachable;
        this.waitTimer = 0;
    }

    // 7.4 — a straight walk to a tile point, off the tile-centre path grid:
    // the gate lanes run parallel through the arch, which tile centres would
    // fold into one file. The caller guarantees the line is walkable. The
    // walk is finished before any reroute: a body sent to its work mid-lane
    // would leave the lanes for the tile grid inside the arch, and its gate
    // transit would last its whole trip instead of the lane.
    walkStraightToTile(tileX, tileY) {
        const start = { x: this.x, y: this.y };
        this.walkToTile(tileX, tileY);
        if (!this.moving) return;
        // The path's start snap lifts a body off a lane entry outside the walk
        // grid (the east lane's rounds to 20,39) onto the nearest walkable
        // tile in the gate mouth, where every file stacked and the entry
        // queue saw its lane clear. The straight walk starts where it was put.
        this.x = start.x;
        this.y = start.y;
        const screen = tileToWorld(tileX, tileY);
        this.waypoints = [{ x: screen.x, y: screen.y }];
        this.targetX = screen.x;
        this.targetY = screen.y;
        this._straightWalk = true;
    }

    retargetVisit() {
        if (this.chatting || this.chatPartner || this.isArrivalPending()) return false;
        // 7.1 / 7.2 — a seated villager or a petitioner in line keeps its place.
        if (this._holdsRestPlace()) return false;
        this._releaseVisitReservation();
        this._lastPathTileKey = null;
        this.waitTimer = 0;
        this._pickTarget();
        return true;
    }

    reallocateRestSeat() {
        if (
            this.visitRole !== 'rest'
            || this.leaving
            || this.chatting
            || this.chatPartner
            || this.isArrivalPending?.()
            || !this.allocateVisitTile
        ) {
            return false;
        }
        this._releaseVisitReservation();
        this._lastPathTileKey = null;
        this.waitTimer = 0;
        return this._routeToRestPlace();
    }

    // VB-4 — a body that arrived while nothing was drawn (a hidden tab, a
    // sleeping laptop) is not replayed through the gate: it picks its place
    // and stands there now, as a reduced-motion body cuts to its route's end.
    settleAtDestination() {
        this.setArrivalState('visible');
        this._lastPathTileKey = null;
        this.waitTimer = 0;
        this._pickTarget();
        if (this.moving) this._cutToRouteEnd(REF_DT_MS, null);
    }

    hasReachedTarget(tolerance = 6) {
        return Math.hypot(this.targetX - this.x, this.targetY - this.y) <= tolerance;
    }

    applyAgentUpdate(agent) {
        if (!agent) return;
        const now = Date.now();
        this._pruneActivityTrail(now);
        const previous = this._activitySnapshot || this._captureActivitySnapshot(this.agent, now);
        this.agent = agent;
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

    update(particleSystem, dt = 16) {
        // V7 — no step yet this refresh: steering never moves a held body.
        this._stepStartX = NaN;
        this._stepLength = 0;
        if (this.isArrivalPending()) {
            this._advanceIdleAnimation(dt);
            return;
        }
        // Lingering departures are a static finished tableau, not an active
        // participant. Clear stale travel/chat state once, then allocate no
        // cadence, particles, paths, or animation work on subsequent frames.
        if (departedTableau(this)) {
            if (!this._departedResting) {
                this._departedResting = true;
                this.moving = false;
                this.chatting = false;
                this.chatPartner = null;
                this.chatSinceMs = null;
                this._chatStartMsgKey = null;
                this.waypoints = [];
                this.targetX = this.x;
                this.targetY = this.y;
                this.animState = 'idle';
                this.frame = 0;
                this._resetWalkCycle();
            }
            return;
        }
        this._departedResting = false;
        this._trackStillness();
        const frameScale = Math.max(0, Math.min(3, dt / 16));
        this.statusAnim += 0.05 * this.motionScale * frameScale;
        this._advanceMoodPostureMotes(particleSystem);
        this._advanceContextStrainSweat(particleSystem);
        this._advanceDistressRecovery(particleSystem);
        this._advanceTokenFlowMotes(particleSystem, frameScale);
        this._observeRejectedPushes(Date.now());
        // 7.3 — a body whose strip is due turns to an authored strip facing.
        this._holdStripFacing();
        // AG-6 — a planted errored or rate-limited body turns to its pose.
        this._setFacingGoal(this._distressFacing());
        // V7 — the one facing writer turns one column toward its goal.
        this._advanceFacing(dt);

        // Handle chatting state
        if (this.chatting) {
            this._faceChatPartner();
            this.chatBubbleAnim += 0.06 * this.motionScale * frameScale;
            this._advanceIdleAnimation(dt);
            return; // Do not move while chatting
        }

        // Moving toward the chat partner; start chatting when close. The
        // approach faces its own path; both turn to each other once it stops.
        if (this.chatPartner) {
            const partner = this.chatPartner;
            const cpDx = partner.x - this.x;
            const cpDy = partner.y - this.y;
            const cpDist = Math.sqrt(cpDx * cpDx + cpDy * cpDy);
            // 7.4 — a chat approach the renderer re-aimed onto a fan place
            // (another body already stands at its stop) walks on to that
            // place and begins the chat there; stopping at the first point
            // within CHAT_START_PX would stand it inside that body. BR-5 —
            // no chat starts while either body stands on a bridge deck or
            // landing: a pair heading across meets on the first tile past it.
            const fanPlace = this._chatApproachRoute ? this._routeEndFanPlace() : null;
            if ((fanPlace ? !this.moving && cpDist < CHAT_FAN_REACH_PX : cpDist < CHAT_START_PX)
                && !this.standsOnCrossing() && !partner.standsOnCrossing?.()
                && !this.standsOnGateApron() && !partner.standsOnGateApron?.()) {
                // AP-2 — the partner is already in (or promised to) another
                // chat: this approach would stand one-sided, so it ends and
                // the body resumes its route instead of stacking on the pair.
                if (partner.chatting || (partner.chatPartner && partner.chatPartner !== this)) {
                    this.endChat();
                    return;
                }
                this.chatting = true;
                this.chatSinceMs = Date.now();
                this.behavior.transition('chatting', 'chat');
                this.chatBubbleAnim = 0;
                this.moving = false;
                this._beginStopBeat();
                this._setFacingGoal(dirFromVelocity(cpDx, cpDy));
                // Put the partner in chat state too
                if (!partner.chatting) {
                    partner.chatPartner = this;
                    partner.chatting = true;
                    partner.chatSinceMs = Date.now();
                    partner.behavior?.transition?.('chatting', 'chat');
                    partner.chatBubbleAnim = 0;
                    partner.moving = false;
                    partner._beginStopBeat();
                    // Partner turns back to face us.
                    partner._setFacingGoal(dirFromVelocity(-cpDx, -cpDy));
                }
                return;
            }
            const partnerTile = worldToTile(partner.x, partner.y);
            if (Math.round(partnerTile.tileX) !== this._chatPartnerTileX
                || Math.round(partnerTile.tileY) !== this._chatPartnerTileY) {
                this._routeToChatPartner();
            }
        }

        // W4.3 / W4.4 / W4.8 — advance the living-crowd routine first, so a
        // real intent ends an errand before the reroute below reads places.
        if (!this.chatPartner) this._advanceCrowdRoutine(Date.now());
        // Reroute immediately when status or fresh tool changes the intended
        // building. A status that waits at a place (7.1 seat, 7.2 queue) owns
        // its route through _syncRestPlace instead. A straight gate walk
        // finishes first (walkStraightToTile).
        if (!this.chatPartner && !this._straightWalk && !this._restPlaceForState()) {
            const activeIntent = this._activeVisitIntent();
            let curBuilding = resolveUpdateRouteBuilding({
                agent: this.agent,
                activeIntentBuilding: activeIntent?.building,
                status: this.agent.status,
                currentBuilding: this._lastBuildingType,
                targetBuilding: this.agent.targetBuildingType,
                lastKnownBuilding: this.agent.lastKnownBuildingType,
            });
            if (!activeIntent && this._blockedIntentId && Date.now() < this._blockedIntentRetryAfter) {
                curBuilding = this._lastBuildingType;
            }
            const curIntentId = activeIntent?.id || null;
            const buildingChanged = curBuilding !== this._lastBuildingType;
            const intentChanged = curIntentId && curIntentId !== this._lastIntentId;
            if ((buildingChanged || intentChanged) && this._shouldRetargetForIntent(activeIntent, curBuilding, curIntentId)) {
                this._lastBuildingType = curBuilding;
                this._pickTarget();
            } else if (intentChanged && !buildingChanged) {
                this._adoptIntentWithoutRetarget(activeIntent);
            }
        }
        this._syncRestPlace(Date.now());

        if (this.waitTimer > 0) {
            // 7.1 / 7.2 — a held seat or queue slot: no timeout; petitioners
            // may still glance 1 column aside inside STRIP_FACINGS.
            if (!this.moving && this.visitRole) {
                this._holdRestPlace(Date.now(), dt);
                this._advanceIdleAnimation(dt);
                return;
            }
            if (!this.moving) {
                this._snapToNearestWalkable();
                this._restWorkFacing();
            }
            this._renewVisitReservation();
            this._advanceFidget(dt);
            this.waitTimer -= frameScale;
            if (this.waitTimer <= 0) {
                if (this.behavior.cooldownUntil > Date.now()) {
                    this.behavior.transition('cooldown', this.behavior.reason);
                    this.waitTimer = Math.max(10, Math.ceil((this.behavior.cooldownUntil - Date.now()) / 16));
                    this._advanceIdleAnimation(dt);
                    return;
                }
                // Reduced motion: an arrived body holds its place. Only a new
                // building or intent (the reroute above) moves it, so bodies
                // never cut between the tiles of one visit.
                if (this.motionScale <= 0 && !this.chatPartner && ARRIVED_BEHAVIOR_STATES.has(this.behavior.state)) {
                    this.waitTimer = this._waitDurationForState();
                    this._advanceIdleAnimation(dt);
                    return;
                }
                this.behavior.finishVisit();
                this._pickTarget();
            }
            this._advanceIdleAnimation(dt);
            return;
        }

        if (!this.moving) {
            this._snapToNearestWalkable();
            this._restWorkFacing();
            this._advanceIdleAnimation(dt);
            this._renewVisitReservation();
            this._pickTarget();
            return;
        }

        this._renewVisitReservation();

        // Reduced motion: no animated travel. The body cuts to the end of its
        // route on its static frame and arrives there this update, so every
        // building's visitors and working set stay as true as with motion on.
        if (this.motionScale <= 0) {
            this._cutToRouteEnd(dt, particleSystem);
            return;
        }

        // IDLE strollers stop-and-look at landmarks 1-2 s every 18-30 s.
        if (this.visitRole !== 'rest' && this._advanceIdleStopAndLook(dt)) {
            this._advanceIdleAnimation(dt);
            return;
        }

        // V7 — the start beat and a planted pivot hold the body on its feet.
        // A held frame is a planted walk frame, never a run pose.
        if (this._holdGait(dt) || this._yieldToLeader(dt)) {
            this._running = false;
            this._runEntryPx = 0;
            return;
        }

        // V7 — travel is a whole speed rung per 16.67 ms and carries through
        // waypoints, so neither the pace nor the stride phase breaks at a
        // corner. A new rung re-phases the stride (see _advanceWalkAnimation);
        // the first step after a sharp corner is the part of the step the
        // corner cut short, which puts the stride back on its lattice. The
        // step reads the motion clock's display-latched dt, so every refresh
        // of a steady walk steps the same distance whatever the host jitter.
        const speed = this._speedForState();
        if (speed !== this._gaitSpeed) this._stridePhaseStale = true;
        this._gaitSpeed = speed;
        const strideDt = this._motionClock ? this._motionClock.strideDtMs : dt;
        let remaining = speed * Math.max(0, Math.min(3, strideDt / REF_DT_MS));
        if (this._strideShortStep > 0) {
            // The part of the step a sharp corner cut short. A sliver of it
            // (under STEP_SLIVER_PX) rides on this full step instead, so no
            // refresh translates by less than a backing pixel (a 0-px step).
            remaining = this._strideShortStep >= STEP_SLIVER_PX
                ? Math.min(remaining, this._strideShortStep)
                : remaining + this._strideShortStep;
            this._strideShortStep = 0;
        }
        this._stepStartX = this.x;
        this._stepStartY = this.y;
        let travelled = 0;
        let headingX = this.targetX - this.x;
        let headingY = this.targetY - this.y;
        let reroutedThisUpdate = false;
        while (remaining > 0) {
            const dx = this.targetX - this.x;
            const dy = this.targetY - this.y;
            const dist = Math.sqrt(dx * dx + dy * dy);
            // V7 — a stop or a sharp corner a sliver beyond this step is
            // reached now: the body plants there instead of creeping onto it
            // by a step that would not move it a backing pixel.
            const sliverToStop = dist > remaining && dist - remaining < STEP_SLIVER_PX
                && this._stopsAtTarget(dx, dy);
            if (dist > remaining && !sliverToStop) {
                const nextX = this.x + (dx / dist) * remaining;
                const nextY = this.y + (dy / dist) * remaining;
                // Guard against lateral drift (lane steering / avoidance) pulling
                // a walker off its corridor across water or blocked tiles.
                if (!this._straightWalk && !reroutedThisUpdate && this.pathfinder
                    && !this._isScreenPointWalkable(nextX, nextY)
                    && this._isScreenPointWalkable(this.x, this.y)
                    && this._rerouteAroundBlockedStep()) {
                    reroutedThisUpdate = true;
                    continue;
                }
                this.x = nextX;
                this.y = nextY;
                travelled += remaining;
                headingX = dx;
                headingY = dy;
                break;
            }
            this.x = this.targetX;
            this.y = this.targetY;
            travelled += dist;
            remaining -= dist;
            if (dist > 0) {
                headingX = dx;
                headingY = dy;
            }
            if (this.waypoints && this.waypoints.length > 0) {
                this.waypoints.shift();
                if (this.waypoints.length > 0) {
                    this.targetX = this.waypoints[0].x;
                    this.targetY = this.waypoints[0].y;
                    // A sharp corner (135° or more) ends the step on the corner
                    // and the next update pivots before the body walks on, so
                    // it never steps backward on its old facing.
                    if (sharpCourseChange(headingX, headingY, this.targetX - this.x, this.targetY - this.y)) {
                        this._strideShortStep = remaining;
                        break;
                    }
                    continue;
                }
            }
            this._arriveAtTarget(travelled, headingX, headingY, dt, particleSystem);
            return;
        }
        this._advanceWalkAnimation(travelled, headingX, headingY, dt, particleSystem);
    }

    // Short reroute when lateral steering drift puts the next step onto
    // unwalkable ground or water (e.g. pond tile 17,21 north of central bridge).
    _rerouteAroundBlockedStep() {
        if (!this.pathfinder || typeof this.pathfinder.findPath !== 'function') return false;
        const now = Date.now();
        if (this._lastDriftRerouteAt && now - this._lastDriftRerouteAt < 180) return false;
        const dest = this.waypoints?.length ? this.waypoints[this.waypoints.length - 1] : { x: this.targetX, y: this.targetY };
        if (!dest || !Number.isFinite(dest.x) || !Number.isFinite(dest.y)) return false;
        const fromTile = this._screenToTile(this.x, this.y);
        const destTile = this._screenToTile(dest.x, dest.y);
        const tilePath = this.pathfinder.findPath(fromTile, destTile, this.bridgeTiles, this._pathOptions(fromTile, destTile));
        if (!tilePath?.length) return false;
        this._lastDriftRerouteAt = now;
        this.waypoints = tilePath.map((t) => ({ ...tileToWorld(t) }));
        if (this._isScreenPointWalkable(dest.x, dest.y)) {
            this.waypoints[this.waypoints.length - 1] = { x: dest.x, y: dest.y };
        }
        this._keepBridgeLanes(tilePath, fromTile);
        this.targetX = this.waypoints[0].x;
        this.targetY = this.waypoints[0].y;
        return true;
    }

    // Reduced motion — the route collapses to its last point: the body stands
    // there facing along its course, then arrives like a walker would.
    _cutToRouteEnd(dt, particleSystem) {
        const last = this.waypoints?.length ? this.waypoints[this.waypoints.length - 1] : null;
        const endX = Number.isFinite(Number(last?.x)) ? Number(last.x) : this.targetX;
        const endY = Number.isFinite(Number(last?.y)) ? Number(last.y) : this.targetY;
        const headingX = endX - this.x;
        const headingY = endY - this.y;
        this.x = endX;
        this.y = endY;
        this.targetX = endX;
        this.targetY = endY;
        if (this.waypoints) this.waypoints.length = 0;
        this._stepStartX = NaN;
        this._stepLength = 0;
        this._arriveAtTarget(Math.hypot(headingX, headingY), headingX, headingY, dt, particleSystem);
    }

    // The body has reached its route's end: plant, record the arrival, face
    // the visit and start its dwell.
    _arriveAtTarget(travelled, headingX, headingY, dt, particleSystem) {
        this._advanceWalkAnimation(travelled, headingX, headingY, dt, particleSystem);
        this._stepStartX = NaN;
        this.moving = false;
        const wasStraightWalk = this._straightWalk;
        this._straightWalk = false;
        this.behavior.arrive({
            state: this._lastIntentId ? 'performing' : 'lingering',
            cooldownMs: this._lastIntentId ? 2000 : 0,
            phase: this._lastIntentSnapshot?.phase || this._phaseForAgentState(),
            interruptible: this._lastIntentSnapshot?.interruptible,
        });
        const arrivedAt = Date.now();
        if (!wasStraightWalk && this._pendingCelebration) {
            const pending = this._pendingCelebration;
            this._pendingCelebration = null;
            if (arrivedAt <= pending.expiresAt && !departedTableau(this)) {
                const until = arrivedAt + VERIFIED_CELEBRATION_MS;
                this._celebrationUntil = Math.max(this._celebrationUntil || 0, until);
                this.onCelebrationArrived?.(this, pending, until);
            }
        }
        if (!wasStraightWalk && this._pendingPushRecoil) {
            const pendingRecoil = this._pendingPushRecoil;
            this._pendingPushRecoil = null;
            if (arrivedAt <= pendingRecoil.expiresAt && !departedTableau(this)) {
                this._pushRecoilUntil = Math.max(this._pushRecoilUntil || 0, arrivedAt + PUSH_RECOIL_MS);
            }
        }
        if (!this.chatPartner) this._faceBuilding(this._buildingForType(this._lastBuildingType), this._lastVisitFacingPoint);
        this.waitTimer = this.chatPartner ? 10 : this._waitDurationForState();
        this._beginStopBeat();
        if (!wasStraightWalk && !this.chatPartner && !this.visitRole && this.agent?.status === AgentStatus.WORKING && this.agent?.currentTool) {
            this.onArrive?.(this);
        }
    }

    // True when the body plants at its current target: the route's last
    // point, or a sharp corner (see sharpCourseChange). `dx`, `dy` is the
    // course onto the target.
    _stopsAtTarget(dx, dy) {
        const next = this.waypoints?.[1];
        if (!next) return true;
        return sharpCourseChange(dx, dy, next.x - this.targetX, next.y - this.targetY);
    }

    // V7 — where renderer steering (lane discipline, local avoidance) may put
    // this body, asked with the position it proposes. A body that stepped
    // this refresh keeps its step's length about the step's start and takes
    // only the steering's change of course: the stride stays on its lattice,
    // so every walk frame covers 4.5 px of the body's real travel, and a
    // crowd nudge never speeds a walker up, stalls it or pushes it past its
    // route progress. Null when the body did not step this refresh (a start
    // beat, a planted pivot, a stop, reduced motion): it never skates.
    // FP-8 — one reused point per body: the renderer reads it at once.
    steeredPosition(x, y) {
        if (!Number.isFinite(this._stepStartX) || !(this._stepLength > 0)) return null;
        const dx = x - this._stepStartX;
        const dy = y - this._stepStartY;
        const length = Math.sqrt(dx * dx + dy * dy);
        if (!(length > 1e-6)) return null;
        const scale = this._stepLength / length;
        const out = this._steeredScratch ||= { x: 0, y: 0 };
        out.x = this._stepStartX + dx * scale;
        out.y = this._stepStartY + dy * scale;
        return out;
    }

    // #42 — resolve the terrain class under the sprite's current world position
    // and map it to the matching footfall particle preset. No callback (or an
    // unwalkable deep-water class) yields the default dirt-dust 'footstep'.
    _footfallPresetForSurface() {
        if (!this.getTileType) return 'footstep';
        const { tileX, tileY } = worldToTile(this.x, this.y);
        const surface = this.getTileType(tileX, tileY);
        switch (surface) {
            case 'cobble': return 'cobbleScuff';
            case 'grass': return 'grassMote';
            case 'shallow': return 'shallowSplash';
            default: return 'footstep';
        }
    }

    _advanceWalkAnimation(distance, dx, dy, dt, particleSystem) {
        this.animState = this.motionScale > 0 ? 'walk' : 'idle';
        this._updateFacingDirection(dx, dy, dt);

        if (this.motionScale <= 0) {
            this.frame = 0;
            this.frameTimer = 0;
            this.walkFrame = 0;
            this._running = false;
            this._runEntryPx = 0;
            return;
        }

        // V7 — the stride counts the body's net travel this refresh; renderer
        // steering keeps that length (`steeredPosition`), so a frame change
        // always covers 4.5 px of real travel.
        this._stepLength = Number.isFinite(this._stepStartX)
            ? Math.hypot(this.x - this._stepStartX, this.y - this._stepStartY)
            : Math.max(0, distance);

        // W8.7 — a due run starts after RUN_ENTRY_PX of unbroken travel and
        // ends the refresh it stops being due. A gait change keeps the current
        // frame index: the stride is re-based onto the new frame length and
        // its phase re-taken below.
        const runDue = this._runGaitDue();
        this._runEntryPx = runDue ? (this._runEntryPx || 0) + this._stepLength : 0;
        const running = runDue && (Boolean(this._running) || this._runEntryPx >= RUN_ENTRY_PX);
        const pixelsPerFrame = running ? RUN_PIXELS_PER_FRAME : WALK_PIXELS_PER_FRAME;
        if (running !== Boolean(this._running)) {
            this._running = running;
            this._strideDistance = (this.frame % WALK_FRAMES) * pixelsPerFrame;
            this._stridePhase = 0;
            this._stridePhaseStale = true;
        }

        // Distance-driven stride: one walk frame per 4.5 px of travel, so the
        // feet never slide. V7 — every rung divides 4.5 px, so at a steady pace
        // the stride lands on the same lattice each refresh, and the phase
        // keeps every frame boundary a quarter step off that lattice: half a
        // 120 Hz refresh from the nearest refresh at 60 or 120 Hz, so timing
        // jitter never splits a steady hold. A hold, a new rung or a short
        // corner step moves the lattice, so the phase is re-taken: of the two
        // phases half a step apart, the one nearest the old, so a boundary
        // moves by at most a quarter step.
        const previousFrame = this.frame % WALK_FRAMES;
        const speed = this._gaitSpeed;
        this._strideDistance += this._stepLength;
        this.frame = Math.floor((this._strideDistance + this._stridePhase) / pixelsPerFrame) % WALK_FRAMES;
        this.walkFrame = this.frame;
        this.frameTimer = 0;
        if (this._stridePhaseStale && speed > 0) {
            const half = speed / 2;
            const target = (((speed * STRIDE_PHASE_REFRESHES - (this._strideDistance % half)) % half) + half) % half;
            this._stridePhase = target + Math.round((this._stridePhase - target) / half) * half;
            this._stridePhaseStale = false;
        }

        if (
            particleSystem &&
            this.agent.status === AgentStatus.WORKING &&
            previousFrame !== this.frame &&
            FOOTFALL_FRAMES.has(this.frame)
        ) {
            const footSide = this.frame === 0 ? -3 : 3;
            particleSystem.spawn(this._footfallPresetForSurface(), this.x + footSide, this._visualAnchorY() + 3, 1, {
                sortY: this._depthSortY ?? this.y,
            });
        }
    }

    // V7 — gait beats that keep the feet planted. Leaving rest, the body holds
    // its push-off frame for START_BEAT_MS while it turns toward its path; a
    // turn of 135° or more pivots in place until the facing arrives. The body
    // never translates on a held frame, so nothing skates.
    _holdGait(dt) {
        if (this.motionScale <= 0) return false;
        const courseX = this.targetX - this.x;
        const courseY = this.targetY - this.y;
        if (!this._strideActive) {
            this._strideActive = true;
            this._startBeatMs = START_BEAT_MS;
            this._stopBeatMs = 0;
            this._strideDistance = PUSH_OFF_FRAME * WALK_PIXELS_PER_FRAME;
            this._stridePhase = 0;
            this._stridePhaseStale = true;
            this.frame = PUSH_OFF_FRAME;
            this.walkFrame = PUSH_OFF_FRAME;
            this._candidateDirection = null;
            this._candidateDirectionMs = 0;
            this._setFacingGoal(dirFromVelocity(courseX, courseY));
        } else if (!this._facingPivot) {
            // A sharp change of course (a corner or a new target behind the
            // walker) turns before the first step, never after it.
            const heading = this._facingGoal ?? this.direction;
            const course = dirFromVelocity(courseX, courseY);
            if (course != null) {
                const columns = (course - heading + 8) % 8;
                if (Math.min(columns, 8 - columns) >= 3) this._setFacingGoal(course);
            }
        }
        if (this._startBeatMs > 0) this._startBeatMs -= dt;
        else if (!this._facingPivot) return false;
        // Time passes on a held frame while the stride does not, so the first
        // step after the hold re-takes the stride phase.
        this._stridePhaseStale = true;
        this.animState = 'walk';
        return true;
    }

    _advanceIdleAnimation(dt) {
        // V7 — the stop beat holds its contact frame, then idle takes over.
        if (this._stopBeatMs > 0) {
            this._stopBeatMs -= dt;
            if (this._stopBeatMs > 0 && this.motionScale > 0) return;
            this._settleIdle();
            return;
        }
        this.animState = 'idle';
        if (this.motionScale <= 0) {
            this.frame = 0;
            this.frameTimer = 0;
            return;
        }
        this.frameTimer += dt;
        const tick = IDLE_FRAME_TICK_MS;
        while (this.frameTimer > tick) {
            this.frame = (this.frame + 1) % IDLE_FRAMES;
            this.frameTimer -= tick;
        }
    }

    // Travel facing: the path's heading becomes the facing goal. A ±45°
    // change must persist DIRECTION_HOLD_MS first (one-tile zig-zags); a
    // larger one is a real change of course and starts turning at once.
    // Reduced motion debounces every change, then snaps.
    _updateFacingDirection(dx, dy, dt) {
        const dir = dirFromVelocity(dx, dy);
        const heading = this._facingGoal ?? this.direction;
        if (dir == null || dir === heading) {
            this._candidateDirection = null;
            this._candidateDirectionMs = 0;
            return;
        }
        const columns = (dir - heading + 8) % 8;
        if (this.motionScale > 0 && columns !== 1 && columns !== 7) {
            this._candidateDirection = null;
            this._candidateDirectionMs = 0;
            this._setFacingGoal(dir);
            return;
        }
        if (this._candidateDirection !== dir) {
            this._candidateDirection = dir;
            this._candidateDirectionMs = 0;
        }
        this._candidateDirectionMs += dt;
        if (this._candidateDirectionMs >= DIRECTION_HOLD_MS) {
            this._candidateDirection = null;
            this._candidateDirectionMs = 0;
            this._setFacingGoal(dir);
        }
    }

    // V7 — the one facing writer. Every source (travel, chat, building,
    // fidget, landmark look) names a goal here; only _advanceFacing and the
    // reduced-motion snap write `direction`, one 45° column per TURN_STEP_MS.
    // An exact reversal turns through the camera-facing side (a face, never a
    // back); a turn of 135° or more plants the stride so the body pivots.
    _setFacingGoal(dir) {
        if (dir == null) return;
        // AG-6 — a held distress pose keeps its one facing against every
        // other writer (building, fidget, glance); a chat or a step ends it.
        const held = this._distressFacing();
        if (held != null && dir !== held) return;
        if (this.motionScale <= 0) {
            this.direction = dir;
            this._facingGoal = null;
            this._facingPivot = false;
            return;
        }
        if (dir === this._facingGoal) return;
        if (dir === this.direction) {
            this._facingGoal = null;
            this._facingPivot = false;
            return;
        }
        const from = this.direction;
        const columns = (dir - from + 8) % 8;
        let sign = columns < 4 ? 1 : -1;
        if (columns === 4) {
            const viaPlus = FACING_FRONT_RANK[(from + 2) % 8] * 4 + FACING_FRONT_RANK[(from + 1) % 8];
            const viaMinus = FACING_FRONT_RANK[(from + 6) % 8] * 4 + FACING_FRONT_RANK[(from + 7) % 8];
            sign = viaMinus > viaPlus ? -1 : 1;
        }
        const turning = this._facingGoal != null;
        // A fresh turn takes its first column on the next update.
        if (!turning) this._facingTurnMs = TURN_STEP_MS;
        this._facingPivot = (turning && this._facingPivot) || Math.min(columns, 8 - columns) >= 3;
        this._facingGoal = dir;
        this._facingTurnSign = sign;
    }

    _advanceFacing(dt) {
        const goal = this._facingGoal;
        if (goal == null) return;
        if (this.motionScale <= 0 || goal === this.direction) {
            this.direction = goal;
            this._facingGoal = null;
            this._facingPivot = false;
            return;
        }
        this._facingTurnMs += dt;
        if (this._facingTurnMs < TURN_STEP_MS) return;
        // One column per update at most: no refresh ever turns more than 45°.
        this._facingTurnMs = Math.min(this._facingTurnMs - TURN_STEP_MS, TURN_STEP_MS);
        this.direction = (this.direction + this._facingTurnSign + 8) % 8;
        if (this.direction === goal) {
            this._facingGoal = null;
            this._facingPivot = false;
        }
    }

    // Chat facing is literal: partners face each other along the true
    // bearing (work facing never applies).
    _faceChatPartner() {
        if (!this.chatPartner) return;
        this._setFacingGoal(dirFromVelocity(this.chatPartner.x - this.x, this.chatPartner.y - this.y));
    }

    _faceBuilding(building, facingPoint = null) {
        if (!building && !facingPoint) return;
        const point = this._resolveBuildingFacingPoint(building, facingPoint);
        if (!point) return;
        let center = tileToWorld({ tileX: point.tileX, tileY: point.tileY });
        // A slot whose facing point is its own tile gives no bearing; the
        // body then addresses the building's centre instead.
        if (building && Math.abs(center.x - this.x) < 1 && Math.abs(center.y - this.y) < 1) {
            const centre = buildingCentreTile(building);
            if (centre) center = tileToWorld(centre);
        }
        const bearingX = center.x - this.x;
        const bearingY = center.y - this.y;
        const trueDir = dirFromVelocity(bearingX, bearingY);
        if (trueDir == null) return;
        this._workBearing = Math.atan2(bearingY, bearingX);
        this._setFacingGoal(this._workFacing(trueDir, bearingX));
    }

    // 0.5 / V7 — work facing (M20). A villager at its building stands
    // side-on instead of showing the operator its back: a north bearing turns
    // to NE or NW, toward the door's side (`doorDx`, world px from the body to
    // the facing point), NE turns to E and NW to W. Each result stays within
    // 67.5° of the true bearing, so the body still addresses its building.
    // 7.3 — while a work, wait or gaze strip plays (or its ritual is about to),
    // the body takes the nearest authored strip facing instead (_stripFacing).
    _workFacing(trueDir, doorDx = 0) {
        let dir;
        if (trueDir === DIR_NE) dir = DIR_E;
        else if (trueDir === DIR_NW) dir = DIR_W;
        else if (trueDir !== DIR_N) dir = trueDir;
        else if (doorDx > 0) dir = DIR_NE;
        else if (doorDx < 0) dir = DIR_NW;
        // Dead under the door: a stable per-agent side from the seeded phase.
        else dir = this._idlePhaseFrames & 1 ? DIR_NE : DIR_NW;
        return this._wantsStripFacing() ? this._stripFacing(dir, doorDx) : dir;
    }

    // 7.3 — authored direction indices for the strip currently due (or pending
    // ritual), or null when the body has no restricted strip facing. Honors
    // each strip group's manifest `directions` (e.g. celebrate on claude.opus
    // omits 'e', claude.sonnet omits 'se') and falls back to STRIP_FACINGS when
    // the strip asset is not yet loaded.
    _authoredStripFacings() {
        let group = null;
        const active = this.actionStripGroup();
        if (active === 'sit' || active === 'drink') return null;
        if (active) {
            group = active;
        } else {
            const ritual = this._toolRitual;
            const pendingWork = ritual
                && WORK_STRIP_GROUPS.has(ritual.stripGroup)
                && (!ritual.agentId || ritual.agentId === this.agent?.id)
                && ritual.phase === 'pending';
            if (pendingWork) group = ritual.stripGroup;
        }
        if (!group) return null;
        const spriteId = this._spriteIdentity?.spriteId;
        const strip = spriteId ? this.assets?.getActionStrip?.(spriteId) : null;
        const groupMeta = strip?.meta?.groups?.[group];
        if (groupMeta) {
            if (!Array.isArray(groupMeta.directions) || groupMeta.directions.length === 0) return null;
            const indices = groupMeta.directions
                .map((key) => DIRECTIONS.indexOf(key))
                .filter((idx) => idx >= 0);
            return indices.length ? indices : null;
        }
        if (group === 'wait' || WORK_STRIP_GROUPS.has(group) || group === 'celebrate' || group === 'think') {
            return STRIP_FACINGS;
        }
        return null;
    }

    _wantsStripFacing() {
        return Boolean(this._authoredStripFacings());
    }

    // The strip facing nearest the true bearing to the building (or queue
    // slot ahead), chosen from the active group's authored directions.
    _stripFacing(dir, doorDx = 0, allowed = this._authoredStripFacings() || STRIP_FACINGS) {
        if (allowed.includes(dir)) return dir;
        const bearing = this._workBearing ?? (2 - dir) * (Math.PI / 4);
        const side = doorDx > 0 ? 1 : doorDx < 0 ? -1 : (this._idlePhaseFrames & 1 ? 1 : -1);
        let best = null;
        let bestOff = Infinity;
        for (const candidate of allowed) {
            // Ties (a dead-north or dead-south bearing) go to the door's side:
            // E and SE are the +x side, W and SW the -x side.
            const east = candidate === DIR_E || candidate === DIR_SE || candidate === DIR_NE;
            const off = angleOffDirection(candidate, bearing) + ((east ? 1 : -1) === side ? 0 : 1e-6);
            if (off < bestOff) {
                bestOff = off;
                best = candidate;
            }
        }
        return best ?? dir;
    }

    // Per update: a standing body whose strip is due turns to its strip
    // facing (a ritual admitted, celebration started, or petitioner arrived
    // while facing a column the strip does not author). Seated, walking and
    // chatting bodies keep their own facing writers.
    _holdStripFacing() {
        if (this.moving || this.chatting || this.chatPartner || this._seatedSeat()) return;
        const allowed = this._authoredStripFacings();
        if (!allowed) return;
        const heading = this._facingGoal ?? this.direction;
        if (allowed.includes(heading)) return;
        const bearing = this._workBearing;
        this._setFacingGoal(this._stripFacing(heading, bearing == null ? 0 : Math.cos(bearing), allowed));
    }

    // 0.5 — a villager at rest never settles with its back to the operator.
    // A back-facing heading left by travel (an aborted start, a blocked or
    // re-picked route) turns to its work facing; NE/NW stays only when the
    // bearing to its building is north. Chat facing is exempt.
    _restWorkFacing() {
        if (this.chatting || this.chatPartner) return;
        const heading = this._facingGoal ?? this.direction;
        if (FACING_FRONT_RANK[heading] !== 0) return;
        const bearing = this._workBearing;
        const doorDx = bearing == null ? 0 : Math.cos(bearing);
        if (heading !== DIR_N && bearing != null && dirFromVelocity(doorDx, Math.sin(bearing)) === DIR_N) return;
        this._setFacingGoal(this._workFacing(heading, doorDx));
    }

    // 0.5 — a fidget glances one column aside from the work facing, never into
    // a back-facing column (NE, N, NW) and never past the half-plane facing
    // its building; while a strip plays, never off its authored facings (7.3).
    // With neither side open the villager holds still.
    _fidgetGlance(sign) {
        const from = this._facingGoal ?? this.direction;
        const first = (from + sign + 8) % 8;
        if (this._glanceAllowed(first)) return first;
        const second = (from - sign + 8) % 8;
        return this._glanceAllowed(second) ? second : null;
    }

    _glanceAllowed(dir) {
        if (FACING_FRONT_RANK[dir] === 0) return false;
        const allowed = this._authoredStripFacings();
        if (allowed && !allowed.includes(dir)) return false;
        const bearing = this._workBearing;
        return bearing == null || angleOffDirection(dir, bearing) <= Math.PI / 2 + 1e-9;
    }

    _resolveBuildingFacingPoint(building, explicitFacingPoint = null) {
        const finite = (value) => Number.isFinite(Number(value));
        const wrap = (raw) => {
            if (!raw) return null;
            const fx = Number(raw.x ?? raw.tileX);
            const fy = Number(raw.y ?? raw.tileY);
            if (!finite(fx) || !finite(fy)) return null;
            return { tileX: fx, tileY: fy };
        };
        const fromExplicit = wrap(explicitFacingPoint);
        if (fromExplicit) return fromExplicit;
        const fromLastVisit = wrap(this._lastVisitFacingPoint);
        if (fromLastVisit) return fromLastVisit;
        const visitFacing = wrap(this._currentVisitTileEntry(building)?.facingPoint);
        if (visitFacing) return visitFacing;
        const fromBuilding = wrap(building?.facingPoint);
        if (fromBuilding) return fromBuilding;
        return buildingCentreTile(building);
    }

    _currentVisitTileEntry(building) {
        if (!building || !Array.isArray(building.visitTiles) || !this._lastTargetTile) return null;
        const tx = Math.round(this._lastTargetTile.tileX);
        const ty = Math.round(this._lastTargetTile.tileY);
        for (const entry of building.visitTiles) {
            if (!entry) continue;
            if (Math.round(Number(entry.tileX)) === tx && Math.round(Number(entry.tileY)) === ty) return entry;
        }
        return null;
    }

    _advanceFidget(dt) {
        if (this.motionScale <= 0 || this.chatting || this.chatPartner) return;
        if (this._fidgetActiveMs > 0) {
            this._fidgetActiveMs -= dt;
            if (this._fidgetActiveMs <= 0) {
                this._fidgetActiveMs = 0;
                this._faceBuilding(this._buildingForType(this._lastBuildingType), this._lastVisitFacingPoint);
            }
            return;
        }
        if (this._fidgetCooldownMs == null) {
            this._fidgetCooldownMs = this._nextFidgetCooldownMs();
        }
        // Re-anchor 4-9 s nudges back to building facingPoint when dwelling.
        if (this._anchorReinforceMs == null) {
            this._anchorReinforceMs = 4000 + this._fidgetRandom() * 5000;
        }
        this._anchorReinforceMs -= dt;
        if (this._anchorReinforceMs <= 0) {
            const building = this._buildingForType(this._lastBuildingType);
            if (building) this._faceBuilding(building, this._lastVisitFacingPoint);
            this._anchorReinforceMs = 4000 + this._fidgetRandom() * 5000;
        }
        this._fidgetCooldownMs -= dt;
        if (this._fidgetCooldownMs <= 0) {
            const glance = this._fidgetGlance(this._fidgetRandom() > 0.5 ? 1 : -1);
            if (glance != null) this._setFacingGoal(glance);
            this._fidgetActiveMs = 600 + this._fidgetRandom() * 400;
            this._fidgetCooldownMs = this._nextFidgetCooldownMs();
        }
    }

    // 2.4 — seeded fidget stream (xorshift on the id-derived seed). Repeatable
    // per agent, allocation-free, and never consulted for mood or rank.
    _fidgetRandom() {
        let seed = this._fidgetSeed;
        seed ^= seed << 13; seed >>>= 0;
        seed ^= seed >>> 17;
        seed ^= seed << 5; seed >>>= 0;
        this._fidgetSeed = seed || 1;
        return this._fidgetSeed / 4294967296;
    }

    // Pulse band: `intrinsic` (slow). The band only detunes when a discrete
    // fidget may recur; reduced motion exits before allocating cadence state.
    _nextFidgetCooldownMs() {
        const bandScale = pulseAlpha('intrinsic', this.statusAnim, this.motionScale, 0.9, 1.1);
        const moodScale = moodBehaviorMultiplier(this.agent?.mood, 'fidgetInterval');
        const base = FIDGET_COOLDOWN_MIN_MS + this._fidgetRandom() * FIDGET_COOLDOWN_RANGE_MS;
        return base * this._modelBehavior.fidgetInterval * moodScale * bandScale;
    }

    _advanceIdleStopAndLook(dt) {
        // Every 18-30 s, IDLE agents pause 1-2 s and face a landmark.
        if (this.motionScale <= 0 || this.chatPartner || this.chatting) return false;
        if (this.agent?.status !== AgentStatus.IDLE) return false;
        if (this._stopLookActiveMs > 0) {
            this._stopLookActiveMs -= dt;
            if (this._stopLookActiveMs <= 0) {
                this._stopLookActiveMs = 0;
            }
            return true;
        }
        if (this._stopLookCooldownMs == null) {
            this._stopLookCooldownMs = 18000 + Math.random() * 12000;
        }
        this._stopLookCooldownMs -= dt;
        if (this._stopLookCooldownMs <= 0) {
            // BR-5 — a look due on a bridge deck or landing is skipped, not
            // saved for the far landing, so looks never bunch at a deck's ends.
            if (this.standsOnCrossing()) {
                this._stopLookCooldownMs = 18000 + Math.random() * 12000;
                return false;
            }
            // V7 — the stroller stops on a contact frame before it looks.
            this._beginStopBeat();
            const nearest = this._nearestLandmarkBuilding();
            if (nearest) this._faceBuilding(nearest);
            this._stopLookActiveMs = 1000 + Math.random() * 1000;
            this._stopLookCooldownMs = 18000 + Math.random() * 12000;
            return true;
        }
        return false;
    }

    _nearestLandmarkBuilding() {
        let best = null;
        let bestDist = Infinity;
        for (const def of BUILDING_DEFS) {
            if (!def || typeof def.x !== 'number' || typeof def.y !== 'number') continue;
            const cx = def.x + (Number(def.width) || 1) / 2;
            const cy = def.y + (Number(def.height) || 1) / 2;
            const center = tileToWorld({ tileX: cx, tileY: cy });
            const dist = Math.hypot(center.x - this.x, center.y - this.y);
            if (dist < bestDist) {
                bestDist = dist;
                best = def;
            }
        }
        return best;
    }

    // Settle at rest at once: the stride and travel-facing debounce clear and
    // the body takes its seeded idle phase. Every stop goes through here.
    _resetWalkCycle() {
        this._strideActive = false;
        this._startBeatMs = 0;
        this._followYieldMs = 0;
        this._strideDistance = 0;
        this._strideShortStep = 0;
        this._running = false;
        this._runEntryPx = 0;
        this._candidateDirection = null;
        this._candidateDirectionMs = 0;
        this._settleIdle();
    }

    _settleIdle() {
        this._stopBeatMs = 0;
        this.walkFrame = 0;
        // 3.1 — resume idle on the agent's seeded phase so agents arriving
        // together do not re-synchronize their breathing.
        this.frameTimer = this._idlePhaseTimerMs;
        this.frame = this._idlePhaseFrames;
        this.animState = 'idle';
    }

    // V7 — the stop beat: a walker lands on its nearest contact frame (feet
    // planted) and holds it for STOP_BEAT_MS before its idle phase takes over.
    // Reduced motion, or a body already at rest, settles at once.
    _beginStopBeat() {
        const walking = this.motionScale > 0 && this.animState === 'walk';
        const frame = this.frame;
        this._resetWalkCycle();
        if (!walking) return;
        this.frame = nearestContactFrame(frame);
        this.walkFrame = this.frame;
        this.animState = 'walk';
        this._stopBeatMs = STOP_BEAT_MS;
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
        const tile = worldToTile(this.x, this.y);
        const lift = Number(this.getBridgeLift(tile.tileX, tile.tileY)) || 0;
        return Math.max(0, lift);
    }

    _visualAnchorY() {
        return this.y - this._currentBridgeLift();
    }

    withBridgeLift(callback) {
        if (typeof callback !== 'function') return undefined;
        const lift = this._currentBridgeLift();
        if (lift <= 0) return callback();
        // Rendering reads this.y throughout the anchored effect stack. Shift it
        // only for the synchronous draw, then restore the base Y so painter
        // sorting, movement, routing, and relationship geometry stay unchanged.
        const baseY = this.y;
        this.y = baseY - lift;
        try {
            return callback();
        } finally {
            this.y = baseY;
        }
    }

    draw(ctx, zoom = 1, renderMode = 'full') {
        return this.withBridgeLift(() => this._drawAtScreenPosition(ctx, zoom, renderMode));
    }

    _drawAtScreenPosition(ctx, zoom = 1, renderMode = 'full') {
        this._zoom = zoom;
        // The body-frame marks (carried lantern and artifact, workflow
        // ribbon, Report Cairn) are laid out by this frame's 1:1 body only. A
        // hidden, impostor, overview or crowd-LOD frame keeps none, so no GPU
        // record or Canvas blit stands at the last full-body position.
        this._lanternMark = null;
        this._artifactMark = null;
        this._ribbonMark = null;
        this._cairnMark = null;

        // A pending body (materialize beat, dispatch comet, gate entry queue)
        // is hidden on both backends: no stale GPU record stands in for it.
        if (this.isArrivalPending()) {
            this._lowZoomImpostor = false;
            this._gpuFrameRecord = null;
            this._layerFrame = null;
            return;
        }

        // V7 — the one placement value of this frame (snapBodyPx). The body
        // (Canvas and GPU record), crowd LOD, impostors, ground marks, x-ray,
        // body box, hit test and every head or name anchor read it, so no
        // per-agent layer detaches by a sub-texel from the body.
        const placeDpr = Number(ctx?.canvas?._claudeVilleDpr) || 1;
        const placeMoving = bodyPlacementMoving(this);
        this._placeDpr = placeDpr;
        this._placeX = snapBodyPx(this.x, placeMoving, zoom, placeDpr);
        this._placeY = snapBodyPx(this.y, placeMoving, zoom, placeDpr);

        // Archive fade. The renderer sets `_archiveAnim = { startedAt }` on
        // agent:removed and disposes the sprite when progress >= 1; our job is
        // the visual fade + sparkle flash + pinned FINAL bubble. We wrap the
        // remaining draw body in save/restore so alpha unwinds cleanly.
        const archiveProgress = this._archiveFadeProgress();
        if (archiveProgress >= 1) {
            this._lowZoomImpostor = false;
            this._gpuFrameRecord = null;
            this._layerFrame = null;
            return;
        }
        let archivePushed = false;
        if (archiveProgress > 0) {
            ctx.save();
            // Reduced-motion (motionScale === 0): hard cut, no ramp.
            const fadeAlpha = this.motionScale > 0 ? Math.max(0, 1 - archiveProgress) : 0;
            ctx.globalAlpha *= fadeAlpha;
            // #32 — departure dissolves upward: lift the whole sprite a few
            // pixels as it fades so it reads as rising away, not vanishing in
            // place. Eased so the drift accelerates with the fade. Reduced
            // motion already hard-cuts (fadeAlpha 0), so the shift is unseen.
            if (this.motionScale > 0) {
                ctx.translate(0, -easeOutCubic(archiveProgress) * 9);
            }
            archivePushed = true;
        }

        const currentStatus = this.agent?.status || null;
        if (currentStatus !== this._lastStatus) {
            if (currentStatus === AgentStatus.COMPLETED) this._completedAtMs = Date.now();
            // 2.3 — the command slip is sealed only here, on the observed
            // lifecycle transition out of the wait. A pending approval, however
            // old, never earns the seal.
            if (this._lastStatus === AgentStatus.WAITING_ON_USER && this._lastWaitReason === 'approval') {
                this._sealedSlipUntil = Date.now() + SEALED_SLIP_MS;
            }
            this._lastStatus = currentStatus;
        }
        if (currentStatus === AgentStatus.WAITING_ON_USER) this._lastWaitReason = this.agent?.waitReason || null;

        const budgetMode = renderMode !== 'full' && !this.selected && !this.hovered
            && ![AgentStatus.WAITING_ON_USER, AgentStatus.ERRORED, AgentStatus.RATE_LIMITED].includes(this.agent?.status);
        this._lowZoomImpostor = false;
        this._neonPrismMark = null;
        this._claudeHaloMark = null;
        if (budgetMode && !this.gpuWorldEnabled) {
            this._setBodyBox(
                this._placeX,
                this._placeY,
                this._placeX + BUDGET_IMPOSTOR_BODY_BOX.left,
                this._placeY + BUDGET_IMPOSTOR_BODY_BOX.top,
                this._placeX + BUDGET_IMPOSTOR_BODY_BOX.right,
                this._placeY + BUDGET_IMPOSTOR_BODY_BOX.bottom,
            );
            this._budgetImpostorXray = true;
            this._drawBudgetImpostor(ctx);
            if (departedTableau(this)) this.gpuOverlayRenderer.drawDepartedTreatment(ctx);
            if (!this._onOpenFloor && !this.selected && !this._occludedByWorld && !this._behindBuilding) this._drawNameTag(ctx);
            if (archivePushed) ctx.restore();
            return;
        }
        this._budgetImpostorXray = false;

        if (!this.compositor) {
            this._gpuFrameRecord = null;
            this._layerFrame = null;
            if (archivePushed) ctx.restore();
            return;
        }

        const profile = this._resolveDrawProfile();
        let { identity, spriteId, profileKey } = profile;
        const { paletteKey, variant, accessory, equipmentAssetId, accessoryAssetId, cleanupKey, teamTrim } = profile;
        // 2.4 — the signature belongs to (agent id, canonical sprite family).
        this.signature(spriteId);

        const layered = Boolean(this.compositor.accessoryImage && this.assets?.get);
        const modelSource = layered ? this.assets.get(spriteId) : null;
        const accessorySource = layered && accessoryAssetId ? this.assets.get(accessoryAssetId) : null;
        const committed = this._committedDrawProfile;
        const sourcesChanged = committed && (committed.compositor !== profile.compositor
            || committed.assets !== profile.assets || committed.compositorAssets !== profile.compositorAssets);
        if (!validSpriteSource(this.spriteCanvas) || this._spriteProfileKey !== profileKey
            || sourcesChanged
            || (layered && accessorySource !== this._layerProfile?.accessorySource)
            || (modelSource && modelSource !== this.spriteCanvas)) {
            const profileRefs = ACTIVE_PROFILE_REFS.get(profileKey);
            const shared = profileRefs?.baseProfile;
            const sharedCanvas = shared?.compositor === profile.compositor && shared.assets === profile.assets
                && shared.compositorAssets === profile.compositorAssets ? profileRefs.baseCanvas : null;
            // Plan 2.4 — the shared rim is baked into the sheet both backends
            // sample. Sheets that get their baked weapon scrubbed take the rim
            // after the scrub (_prepareSpriteCanvas), so no ghost outline is
            // left where the weapon was.
            const baseCanvas = layered ? modelSource : sharedCanvas
                || this.compositor.spriteFor(spriteId, paletteKey, variant, accessory, teamTrim, {
                    outline: cleanupKey === 'raw',
                });
            const spriteCanvas = layered ? baseCanvas : this._prepareSpriteCanvas(baseCanvas, identity, profileKey);
            if (validSpriteSource(spriteCanvas)) {
                // Commit the body, bounds and GPU source generation together.
                // A pending lazy sheet leaves the previous generation intact.
                const spriteSheet = new SpriteSheet(spriteCanvas);
                this._syncProfileOwnership(profileKey, [spriteId, equipmentAssetId, accessoryAssetId]);
                if (!layered) {
                    baseCanvas.__cvProfileKeys ||= new Set();
                    baseCanvas.__cvProfileKeys.add(profileKey);
                }
                const committedRefs = ACTIVE_PROFILE_REFS.get(profileKey);
                if (committedRefs) {
                    committedRefs.baseCanvas = layered ? null : baseCanvas;
                    committedRefs.baseProfile = layered ? null : profile;
                }
                this._gpuBaseSpriteCanvas = baseCanvas;
                this._layerProfile = layered ? {
                    palette: paletteIdentity(spriteId, variant, teamTrim, this.assets.palettes?.[paletteKey]?.trim),
                    paletteKey, accessory, identity, accessorySource,
                    boundsKey: [spriteId, cleanupKey, accessory, sourceGeneration(accessorySource)].join('|'),
                } : null;
                if (layered) baseCanvas.__cvSourceGeneration ??= String(sourceGeneration(baseCanvas));
                this._equipmentAssetId = equipmentAssetId;
                this.spriteCanvas = spriteCanvas;
                this.spriteSheet = spriteSheet;
                this._spriteProfileKey = profileKey;
                this._spriteIdentity = identity;
                this._committedDrawProfile = profile;
                releaseCanvasMap(this._frozenTintCellCache);
                releaseXraySilhouetteCache(this._xraySilhouetteCache);
                this._updatePrivateDerivedEstimate();
                this._cellBoundsCache.clear();
            }
        }

        if (!validSpriteSource(this.spriteCanvas) || !this.spriteSheet) {
            this._gpuFrameRecord = null;
            this._layerFrame = null;
            if (archivePushed) ctx.restore();
            return;
        }
        if (this._spriteProfileKey !== profileKey || (sourcesChanged && this._committedDrawProfile !== profile)) {
            identity = this._spriteIdentity;
            profileKey = this._spriteProfileKey;
            spriteId = identity.spriteId || profileKey.split('|')[0];
        }
        this._syncProfileOwnership(profileKey, []);

        // The update loop owns the body's pose (walk, stop beat, idle);
        // lingering departures and reduced motion hold a resting idle frame
        // even if stale movement state remains on the projected agent.
        if (departedTableau(this) || this.motionScale <= 0) this.animState = 'idle';

        // Plan 2.7 — crowd-pressure GPU bodies sample the baked 0.5x LOD sheet
        // at world scale 1, so they stay on the world's texel grid instead of
        // a fractional nearest minification. Selected, hovered and
        // action-needed agents never take this branch and stay 1:1. V7 — the
        // LOD cell stands on the same per-direction foot anchor as the 1:1
        // body; its own bounds only size the body box.
        if (budgetMode) {
            // 7.1 — a seated crowd body holds its still idle cell, lowered
            // onto the seat and clipped at the seat line like the 1:1 fallback.
            // AG-5 — a lead risen for its blocked child stands.
            const seat = this._risenForChild() ? null : this._seatedSeat();
            let cell = seat
                ? this.spriteSheet.cell('idle', this.direction, 0)
                : this.spriteSheet.cell(this.animState, this.direction, this.frame);
            const bounds = this._getCellContentBounds(cell);
            const anchor = this._stableFootAnchor(this.direction);
            const drawX = this._placeX;
            const drawY = this._placeY;
            const dx = drawX - Math.round(anchor.cx2 * CROWD_LOD_SCALE / 2);
            const dy = drawY + 2 - Math.floor(anchor.maxY * CROWD_LOD_SCALE) + (seat ? FALLBACK_SEAT_DROP : 0);
            if (seat) {
                const rows = Math.max(1, Math.ceil((drawY + seatLineOffset(seat) - dy + 1) / CROWD_LOD_SCALE));
                if (rows < cell.sh) cell = { ...cell, sh: rows };
            }
            const contentTopY = dy + Math.floor(bounds.minY * CROWD_LOD_SCALE);
            this._setBodyBox(
                drawX,
                drawY,
                dx + Math.floor(bounds.minX * CROWD_LOD_SCALE),
                contentTopY,
                dx + Math.ceil((bounds.maxX + 1) * CROWD_LOD_SCALE),
                drawY + 3,
            );
            const poseCell = this._poseCell || (this._poseCell = {
                sx: 0, sy: 0, sw: 0, sh: 0, source: 'sheet', group: null, meta: null, now: null, canvas: null, dx: 0, dy: 0, drawScale: 1,
            });
            poseCell.sx = cell.sx;
            poseCell.sy = cell.sy;
            poseCell.sw = cell.sw;
            poseCell.sh = cell.sh;
            poseCell.source = 'sheet';
            poseCell.group = null;
            poseCell.meta = null;
            poseCell.now = null;
            poseCell.canvas = this.spriteCanvas;
            poseCell.dx = dx;
            poseCell.dy = dy;
            poseCell.drawScale = CROWD_LOD_SCALE;
            this._layoutGroundMarks(this._stableContentWidth() * CROWD_LOD_SCALE);
            const frameGeometry = this._frameGeometry || (this._frameGeometry = {});
            frameGeometry.cell = cell;
            frameGeometry.dx = dx;
            frameGeometry.dy = dy;
            frameGeometry.bounds = bounds;
            frameGeometry.cellSize = undefined;
            frameGeometry.drawScale = CROWD_LOD_SCALE;
            frameGeometry.poseGroup = null;
            frameGeometry.poseFrame = -1;
            frameGeometry.markCell = null;
            frameGeometry.markPose = null;
            frameGeometry.seated = false;
            frameGeometry.lod = true;
            const recordArgs = this._gpuRecordArgs || (this._gpuRecordArgs = {});
            recordArgs.cell = cell;
            recordArgs.dx = dx;
            recordArgs.dy = dy;
            recordArgs.drawScale = CROWD_LOD_SCALE;
            recordArgs.profileKey = profileKey;
            recordArgs.spriteId = spriteId;
            recordArgs.alpha = 1;
            recordArgs.contentTopY = contentTopY;
            recordArgs.identity = identity;
            recordArgs.frameGeometry = frameGeometry;
            recordArgs.pose = null;
            recordArgs.lod = true;
            recordArgs.layer = null;
            this._setGpuFrameRecord(recordArgs);
            if (!this.gpuWorldEnabled) this._drawBudgetImpostor(ctx);
            if (!this.gpuWorldEnabled && !departedTableau(this) && !this._occludedByWorld && !this._behindBuilding) {
                this._drawToolGlyphBadge(ctx, this._labelTopY(contentTopY));
            }
            if (!this.gpuWorldEnabled && !this._onOpenFloor && !this.selected && !this._occludedByWorld && !this._behindBuilding) {
                this._drawNameTag(ctx);
            }
            if (archivePushed) ctx.restore();
            return;
        }

        if (!this.gpuWorldEnabled && !this.selected && zoom < 1) {
            this._lowZoomImpostor = true;
            this._gpuFrameRecord = null;
            this._layerFrame = null;
            // Plan 2.3 — the overview keeps the same single contact shadow.
            this._layoutGroundMarks(this._stableContentWidth());
            drawGroundMarks(ctx, this._groundMarks);
            this._drawLowZoomImpostor(ctx, zoom);
            if (departedTableau(this)) {
                this.gpuOverlayRenderer.drawDepartedTreatment(ctx);
            }
            // T1 — waiting, errored and rate-limited agents are marked by the
            // overlay's attention beacon and plate (AttentionPlates.js), which
            // hold at every zoom, including this overview.
            if (!this._occludedByWorld && !this._behindBuilding) this._drawToolGlyphBadge(ctx);
            if (archivePushed) ctx.restore();
            return;
        }

        // #13 — tired villagers hold an eye-shut idle frame; the posture cue
        // supplies the override so the slump reads as a held rest, not motion.
        const posture = this._moodPostureCue();
        // #41 — when there is no active mood override, a villager parked at a
        // scenic loiter point adopts a place-specific resting stance (lean,
        // read, gaze). Mood always wins; scenic posture only fills the neutral
        // idle case. Purely static (no pulse), so reduced motion shows the same.
        if (posture.staticDy === 0 && posture.bobScale === 1 && posture.idleFrame == null) {
            const scenic = this._scenicPostureCue();
            if (scenic) {
                if (Number.isFinite(scenic.staticDy)) posture.staticDy = scenic.staticDy;
                if (Number.isFinite(scenic.bobScale)) posture.bobScale = scenic.bobScale;
                if (scenic.idleFrame != null) posture.idleFrame = scenic.idleFrame;
            }
        }
        // 7.1 — a seated villager holds one still frame: the sit strip's held
        // row, else the idle row-6 cell lowered onto the seat (fallback).
        // AG-5 — a lead risen for its blocked child stands at its place.
        // AG-6 — a distress pose holds one idle frame too: the errored back
        // stands still, the ground sitter's fallback shuts its eyes.
        const seat = this._risenForChild() ? null : this._seatedSeat();
        const distress = this._distressPose();
        const settledThink = !seat && !distress && this.animState === 'idle' && this._stillWorkSettled();
        const renderFrame = seat
            ? 0
            : distress
                ? (distress === DISTRESS_LIMITED ? IDLE_FRAMES - 1 : 0)
                : settledThink
                    ? 0
                    : (this.animState === 'idle' && posture.idleFrame != null)
                        ? posture.idleFrame
                        : this.frame;
        const cell = this.spriteSheet.cell(seat || distress ? 'idle' : this.animState, this.direction, renderFrame);
        // 2.2 — an authored action pose replaces the idle body for this frame.
        // Geometry stays the base cell's (same 92 px cell, same feet anchor), so
        // only the source image and source rect change and the body never jumps.
        let pose = this._actionStripPose(identity, spriteId);
        let bodyCell = pose ? pose.cell : cell;
        // The drawn cell before any seat clip: the W3-D body marks read its
        // own opaque rows (`_bodyMarkRuns`).
        const markCell = bodyCell;
        const markPose = pose;
        const bodySource = pose ? pose.source : this.spriteCanvas;
        const poseCell = this._poseCell || (this._poseCell = {
            sx: 0, sy: 0, sw: 0, sh: 0, source: 'sheet', group: null, meta: null, now: null, canvas: null, dx: 0, dy: 0, drawScale: 1,
        });
        poseCell.sx = bodyCell.sx;
        poseCell.sy = bodyCell.sy;
        poseCell.sw = bodyCell.sw;
        poseCell.sh = bodyCell.sh;
        poseCell.source = pose ? 'strip' : 'sheet';
        poseCell.group = pose ? pose.group : null;
        poseCell.meta = pose ? pose.strip.meta : null;
        poseCell.now = pose ? pose.now : null;
        poseCell.canvas = bodySource;
        // Where this cell was laid out (world texels); the x-ray re-blits it.
        poseCell.dx = 0;
        poseCell.dy = 0;
        poseCell.drawScale = 1;
        const cellSize = this.spriteSheet?.cellSize || 92;
        const bounds = this._getCellContentBounds(this._layerProfile ? bodyCell : cell, pose);
        // Explicit 0 / 0 / -1 / 0 breathing step keyed by `this.frame` (seeded
        // per agent via `_idlePhaseFrames`), replacing the sine rounding that
        // collapsed to 0 on every IDLE frame and scenic posture.
        // #40 — distressed villagers carry a head-down drop while storming the
        // Pharos, layered on the idle bob (animated) or the static posture
        // offset (reduced motion). Walking keeps the drop so the gait reads
        // hunched all the way to the watchtower.
        const distressDrop = this._distressPostureDrop();
        const recoilDrop = this._pushRecoilDrop(Date.now());
        // 7.3 — an authored wait or work pose holds its own frame: no idle bob.
        // W3-D — a settled still worker holds its frame too (no breathing bob).
        const heldStrip = Boolean(seat) || settledThink || (pose && (pose.group === 'wait' || WORK_STRIP_GROUPS.has(pose.group)));
        const idleBob = posture.bobScale > 0 && recoilDrop === 0
            ? (IDLE_BOB_BY_FRAME[((this.frame % IDLE_FRAMES) + IDLE_FRAMES) % IDLE_FRAMES] || 0)
            : 0;
        // AG-6 — a held distress pose stands on its feet, still: the pose
        // replaces the hunch's whole-body drop while planted.
        const bobY = departedTableau(this)
            ? 2
            : distress
            ? 0
            : this.animState === 'idle' && !heldStrip
            ? this.motionScale > 0
                ? idleBob + distressDrop + recoilDrop
                : posture.staticDy + distressDrop + recoilDrop
            : distressDrop + recoilDrop;
        // #28 — handoff acknowledgement: a single 180ms upward dip-and-settle so
        // the baton landing reads as the child nodding back. Half-sine envelope;
        // never fires under reduced motion (setHandoffAck guards motionScale 0).
        let ackBobY = 0;
        if (Number.isFinite(this._handoffAckStart) && this.motionScale > 0) {
            const ackAge = this._motionNowMs() - this._handoffAckStart;
            if (ackAge >= 0 && ackAge < 180) {
                ackBobY = -Math.round(Math.sin((ackAge / 180) * Math.PI) * 2.4);
            } else {
                this._handoffAckStart = null;
            }
        }
        // W3-D — the PairAffinity ally nod: a 1-texel dip on the motion clock
        // (`_motionNowMs`), so a capture or a scrub repeats it exactly.
        if (Number.isFinite(this._allyNodStart) && this.motionScale > 0) {
            const nodAge = this._motionNowMs() - this._allyNodStart;
            if (nodAge >= 0 && nodAge < 180) {
                ackBobY += Math.round(Math.sin((nodAge / 180) * Math.PI));
            } else {
                this._allyNodStart = null;
            }
        }
        // V7 — every cell of this facing (walk, idle, action strip, GPU
        // record) stands on one foot anchor at the frame's placement, so arm
        // swing or a lifted foot never shifts the whole body. The per-frame
        // bounds only size the body box, labels and hit test.
        const anchor = this._stableFootAnchor(this.direction);
        const drawX = this._placeX;
        const drawY = this._placeY;
        // #36 — context-strain tremble: a tiny ±1px horizontal shiver once the
        // context window is nearly full (ratio >= 0.85), so the body language
        // reads as strain. Reduced motion (motionScale 0) skips the shiver.
        const trembleX = seat || distress ? 0 : this._contextStrainTremble();
        const dx = drawX - Math.round(anchor.cx2 / 2) + trembleX;
        const dy = seat
            ? this._seatedBodyY(seat, pose, anchor, drawY) + (this._patronWaitTier() >= PATRON_SLUMP_TIER ? PATRON_SLUMP_TEXELS : 0)
            : distress === DISTRESS_LIMITED
                ? this._groundSitBodyY(pose, anchor, drawY)
                : drawY - anchor.maxY + 2 + bobY + ackBobY;
        // AG-6 — the ground sitter's lowered fallback body is clipped at the
        // ground line; the sit strip keeps its legs, stretched forward, except
        // on the armoured sheets (VQ-11).
        const clipLine = seat
            ? drawY + seatLineOffset(seat)
            : distress === DISTRESS_LIMITED ? this._groundSitClipLine(pose, drawY) : null;
        // The open trestle table hides the seated legs only where its boards overlap them.
        const behindTable = seat?.occluder === 'tavern' && (pose?.group === 'sit' || pose?.group === 'drink');
        if (clipLine != null && !behindTable) {
            const rows = Math.max(1, clipLine - dy + 1);
            if (rows < bodyCell.sh) {
                bodyCell = { ...bodyCell, sh: rows };
                if (pose) pose = { ...pose, cell: bodyCell };
                this._poseCell.sh = rows;
            }
        }
        this._poseCell.dx = dx;
        this._poseCell.dy = dy;
        this._layoutNeonPrismMark(identity, dx, dy, bounds, cellSize);
        this._layoutClaudeHaloMark(identity, spriteId, dx, dy, bounds, cellSize);
        const bodyTopY = dy + bounds.minY;
        const neonTopY = this._neonPrismMark ? this._neonPrismMark.baseY : bodyTopY;
        const haloTopY = this._claudeHaloMark ? this._claudeHaloMark.baseY : bodyTopY;
        const contentTopY = Math.min(bodyTopY, neonTopY, haloTopY);
        this._setBodyBox(drawX, drawY, dx + bounds.minX, contentTopY, dx + bounds.maxX + 1, dy + bounds.maxY + 1);
        // Plan 2.3 — one contact shadow, plus a ring only when it means
        // something. Painted before the body so the body covers the back arc.
        this._layoutGroundMarks(this._stableContentWidth());
        if (!this.gpuWorldEnabled) drawGroundMarks(ctx, this._groundMarks);
        // W8.7 — a strip group whose held-weapon hand is authored (the run
        // rows) keeps the runtime weapon in that hand; any other strip pose
        // with a sheathed grip parks it (below).
        const poseGripFrame = pose ? this._poseGripFrame(spriteId, pose) : -1;
        const frameGeometry = this._frameGeometry || (this._frameGeometry = {});
        frameGeometry.cell = cell;
        frameGeometry.dx = dx;
        frameGeometry.dy = dy;
        frameGeometry.bounds = bounds;
        frameGeometry.cellSize = cellSize;
        frameGeometry.drawScale = 1;
        frameGeometry.poseGroup = poseGripFrame >= 0 ? pose.group : null;
        frameGeometry.poseFrame = poseGripFrame;
        frameGeometry.markCell = markCell;
        frameGeometry.markPose = markPose;
        // Seated bodies omit hem and cuff marks where furniture can hide them.
        frameGeometry.seated = Boolean(seat) || distress === DISTRESS_LIMITED;
        frameGeometry.lod = false;
        this._layoutLanternMark(frameGeometry);
        this._layoutArtifactMark(frameGeometry);
        this._layoutRibbonMark(frameGeometry);
        this._layoutCairnMark(frameGeometry);
        const recordArgs = this._gpuRecordArgs || (this._gpuRecordArgs = {});
        recordArgs.cell = pose ? cell : bodyCell;
        recordArgs.dx = dx;
        recordArgs.dy = dy;
        recordArgs.drawScale = 1;
        recordArgs.profileKey = profileKey;
        recordArgs.spriteId = spriteId;
        recordArgs.alpha = archiveProgress > 0 ? Math.max(0, 1 - archiveProgress) : 1;
        recordArgs.contentTopY = contentTopY;
        recordArgs.identity = identity;
        recordArgs.frameGeometry = frameGeometry;
        // 2.2 — the resident renderer samples the same authored cell the
        // Canvas body blits, so both backends show one pose.
        recordArgs.pose = pose;
        recordArgs.lod = false;
        recordArgs.layer = null;
        this._setGpuFrameRecord(recordArgs);
        // Agent records are submitted independently of terrain coverage, even
        // beyond the island. Only the resident backend owns their body paint.
        const canvasBody = !this.gpuWorldEnabled;
        const departedBody = departedTableau(this) && !this.gpuWorldEnabled;
        if (departedBody) {
            ctx.save();
            ctx.filter = 'grayscale(0.9) saturate(0.25) brightness(0.72)';
            ctx.globalAlpha *= 0.72;
        }
        // An authored pose owns its own hands: a strip that declares a sheathed
        // grip parks the runtime weapon instead of painting it over the prop,
        // unless its group authors the weapon hand (`poseGripFrame`).
        const sheathed = Boolean(pose && poseGripFrame < 0 && pose.strip?.meta?.grip?.sheathe);
        const seatStones = this._seatStoneStamps();
        if (canvasBody) {
            // 7.1 — a stone seat's top face under the sitter, before the body.
            if (seatStones) ctx.drawImage(seatStones.back.canvas, this._placeX + seatStones.back.x, this._placeY + seatStones.back.y);
            if (!sheathed) this._drawCodexEquipment(ctx, identity, frameGeometry, 'back');
            if (this._claudeHaloMark) {
                ctx.drawImage(this._claudeHaloMark.stamp, this._claudeHaloMark.x, this._claudeHaloMark.y);
            }
            // Plan 2.4 — the rim is baked into the sheet; Canvas lifts the
            // tagged half-alpha rim to match the GPU daytime opaque floor.
            const layer = this._layerFrame;
            if (layer?.canvas) ctx.drawImage(layer.canvas, dx, dy);
            else ctx.drawImage(bodySource, bodyCell.sx, bodyCell.sy, bodyCell.sw, bodyCell.sh, dx, dy, bodyCell.sw, bodyCell.sh);
        }
        if (canvasBody && this._layerFrame?.hat) {
            const hat = this._layerFrame.hat;
            ctx.drawImage(hat.source, hat.sx, hat.sy, hat.sw, hat.sh, dx + hat.x, dy + hat.y, hat.sw, hat.sh);
        }
        if (canvasBody && this._neonPrismMark) {
            ctx.drawImage(this._neonPrismMark.stamp, this._neonPrismMark.x, this._neonPrismMark.y);
        }
        // Frozen/darkened body tint while rate-limited — static overlay, so it
        // reads identically under reduced motion. One owner per backend: this
        // Canvas blit, or the resident record `_frostTintRecord` lays over the
        // body from the same cell (VQ-9).
        const frozen = this.agent?.status === AgentStatus.RATE_LIMITED;
        const snowSettled = this._snowSettled(zoom);
        const weatherSource = this._layerProfile && (frozen || snowSettled)
            ? this._dressedCell(bodyCell, pose) : pose?.source;
        const weatherCell = this._layerProfile && weatherSource ? { ...bodyCell, sx: 0, sy: 0 } : bodyCell;
        const frost = frozen && !canvasBody ? (this._frostTintState ||= {}) : null;
        if (frost) {
            frost.cell = weatherCell;
            frost.dx = dx;
            frost.dy = dy;
            frost.source = weatherSource;
            frost.identity = identity;
            frost.frameGeometry = frameGeometry;
        }
        this._frostTint = frost;
        if (frozen && canvasBody) this._drawFrozenTint(ctx, weatherCell, dx, dy, weatherSource);
        // EF-6 — the snow course rides the cell it rests on: blitted here,
        // under the front gear, on Canvas; one resident record over the body
        // (`_snowCapRecord`) on the GPU path.
        let snow = null;
        if (snowSettled) {
            snow = this._snowCapState ||= {};
            snow.cell = weatherCell;
            snow.source = weatherSource;
            snow.dx = dx;
            snow.dy = dy;
            snow.identity = identity;
            snow.frameGeometry = frameGeometry;
            snow.frame = this._gpuFrameRecord;
            if (canvasBody) {
                const stamp = this._snowCapCell(weatherCell, weatherSource);
                if (stamp) ctx.drawImage(stamp, dx + stamp.__cvSnowX, dy + stamp.__cvSnowY);
            }
        }
        this._snowCap = snow;
        if (canvasBody && !sheathed) this._drawCodexEquipment(ctx, identity, frameGeometry, 'front');
        // One order on both backends (AgentLayerRecords LAYER_ORDER), all
        // after the body in its depth slot. Layer 5 rides the front gear: the
        // carried artifact, the workflow ribbon. Layer 6 stands beside the
        // feet: 7.1 the stone seat's front faces over the sitter's legs, 7.2
        // the petitioner's floor candle, NL-4 the set-down lantern, the
        // Tavern patron's tankard, and the lead's Report Cairn.
        if (canvasBody) {
            const artifact = this._artifactMark;
            if (artifact) ctx.drawImage(artifact.stamp, artifact.x, artifact.y);
            const ribbon = this._ribbonMark;
            if (ribbon) ctx.drawImage(ribbon.stamp, ribbon.x, ribbon.y);
            if (seatStones) ctx.drawImage(seatStones.front.canvas, this._placeX + seatStones.front.x, this._placeY + seatStones.front.y);
            const candle = this._queueCandleMark();
            if (candle) ctx.drawImage(candle.stamp, candle.x, candle.y);
            const lantern = this._lanternMark;
            if (lantern) ctx.drawImage(lantern.stamp, lantern.x, lantern.y);
            const tankard = this._tankardMark();
            if (tankard) ctx.drawImage(tankard.stamp, tankard.x, tankard.y);
            const cairn = this._cairnMark;
            if (cairn) ctx.drawImage(cairn.stamp, cairn.x, cairn.y);
        }
        if (departedBody) ctx.restore();
        // These marks belong to the body frame and have exactly one owner
        // per backend: this Canvas pass, or the resident renderer's ungraded
        // overlay (AgentGpuOverlayRenderer.draw), which replays the identical
        // geometry from the frame record. Running both would strike every mark
        // twice on the GPU path — compounded alpha on any frame where the
        // Canvas layer shows through, and double the annotation work always.
        if (!departedTableau(this) && !this.gpuWorldEnabled) {
            this._drawPatinaAndWeatherBody(ctx, frameGeometry);
            this._drawSignatureMark(ctx, frameGeometry);
            this._drawReceiveBeat(ctx, frameGeometry);
            this._drawStanceOverlay(ctx, frameGeometry);
            this._drawActionPoseOverlay(ctx, frameGeometry);
            this._drawToolRitualOverlay(ctx, frameGeometry);
        }
        if (departedTableau(this) && !this.gpuWorldEnabled) {
            this.gpuOverlayRenderer.drawDepartedTreatment(ctx);
        }

        // Plan 2.5 — selection frames the character, never veils it: the pixel
        // ring is on the ground (above) and a small chevron floats over the
        // head. The resident renderer draws the chevron on its ungraded overlay.
        if (this.selected && !this.gpuWorldEnabled) this._drawSelectionChevron(ctx, contentTopY);

        // Everything anchored over the head clears the chevron, so no label
        // ever crosses the body. On the resident backend the ungraded overlay
        // (AgentGpuOverlayRenderer.draw) is the one owner of the chat bubble,
        // emote, plan and retry glyphs and name plate; striking them here too
        // drew each twice per frame. Thoughts belong to neither: both backends
        // paint them in the thought layer (drawThought) above the world.
        if (!this.gpuWorldEnabled) {
            const occluded = Boolean(this._occludedByWorld || this._behindBuilding);
            if (!occluded || this.selected) {
                const labelTopY = this._labelTopY(contentTopY);
                const toolGlyphDrawn = !departedTableau(this) && Boolean(this._drawToolGlyphBadge(ctx, labelTopY));
                if (this.chatting && !departedTableau(this)) {
                    this._drawChatEffect(ctx, labelTopY);
                }
                if (!departedTableau(this) && !toolGlyphDrawn) this._drawStatusEmote(ctx, labelTopY);
                // Plan-mode and retry glyphs sit above the silhouette. The tool
                // glyph or status emote (kind != null) wins the slot; otherwise
                // plan-mode glyph renders slightly higher. Retry glyph renders to
                // the right.
                if (!departedTableau(this)) {
                    if (!toolGlyphDrawn) this._drawPlanModeGlyph(ctx, labelTopY);
                    this._drawRetryGlyph(ctx, labelTopY);
                }
            }
            if (!this._onOpenFloor && !this.selected && !occluded) this._drawNameTag(ctx);
        }

        // Sparkle flash during the first 200 ms of the archive fade.
        // Reduced-motion skips entirely; otherwise we draw a brief radial puff
        // around the sprite head using the status color (no ParticleSystem
        // access from inside draw — keep it procedural and self-contained).
        if (archiveProgress > 0 && this.motionScale > 0) {
            this._drawArchiveSparkle(ctx, contentTopY, archiveProgress);
        }
        if (archivePushed) ctx.restore();
    }

    _resolveDrawProfile() {
        const { id, model, effort, provider, teamName, agentColor } = this.agent;
        const { assets, compositor } = this;
        const compositorAssets = compositor.assets;
        const cached = this._drawProfile;
        const sameInputs = cached && cached.id === id && cached.model === model && cached.effort === effort
            && cached.provider === provider && cached.teamName === teamName && cached.agentColor === agentColor
            && cached.compositor === compositor && cached.assets === assets && cached.compositorAssets === compositorAssets;
        const providerKey = sameInputs ? cached.providerKey : this._providerKey();
        const identity = sameInputs ? cached.identity : getModelVisualIdentity(model, effort, provider, id);
        const spriteId = sameInputs ? cached.spriteId : (identity.spriteId || `agent.${providerKey}.base`);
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
        const profileKey = `${spriteId}|${paletteKey}|${variant}|${accessory || '_'}|${equipmentKey}|${cleanupKey}|${teamTrim || '_'}`;
        const equipmentAssetId = CODEX_WEAPON_ASSETS[equipmentKey]?.id || null;
        const accessoryAssetId = accessory
            ? accessory.startsWith('overlay.') ? accessory : `overlay.accessory.${accessory}`
            : null;
        return (this._drawProfile = {
            id, model, effort, provider, teamName, agentColor, assets, compositor, compositorAssets, headBare, headCovered,
            identity, spriteId, providerKey, paletteKey, variant, accessory, equipmentAssetId,
            accessoryAssetId, cleanupKey, teamTrim, profileKey,
        });
    }

    _prepareSpriteCanvas(baseCanvas, identity, profileKey) {
        if (!validSpriteSource(baseCanvas)) return null;
        if (!this._shouldScrubBakedCodexWeapon(identity)) return baseCanvas;
        const cacheKey = `${profileKey}|${sourceGeneration(baseCanvas)}`;
        if (PROCESSED_SPRITE_CACHE.has(cacheKey)) {
            const cached = PROCESSED_SPRITE_CACHE.get(cacheKey);
            PROCESSED_SPRITE_CACHE.delete(cacheKey);
            PROCESSED_SPRITE_CACHE.set(cacheKey, cached);
            return cached;
        }

        const canvas = document.createElement('canvas');
        canvas.width = baseCanvas.width;
        canvas.height = baseCanvas.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(baseCanvas, 0, 0);
        this._clearBakedCodexSidearmPixels(ctx, canvas.width, canvas.height, identity.modelClass);
        // Plan 2.4 — the rim follows the scrub so it traces only what remains.
        bakeSpriteOutline(ctx, canvas.width, canvas.height, Math.round(canvas.width / DIRECTIONS.length) || DEFAULT_CELL);
        PROCESSED_SPRITE_CACHE.set(cacheKey, canvas);
        canvas.__cvProfileKey = profileKey;
        // The scrub derives from the composed sheet, so it inherits its
        // source generation: its pixels moved when the composed sheet's did.
        canvas.__cvSourceGeneration = baseCanvas.__cvSourceGeneration;
        processedSpriteCachePixels += canvas.width * canvas.height;
        while (
            PROCESSED_SPRITE_CACHE.size > processedSpriteEntryLimit()
            || processedSpriteCachePixels > PROCESSED_SPRITE_CACHE_PIXEL_LIMIT
        ) {
            const oldestKey = oldestUnpinnedCacheKey(PROCESSED_SPRITE_CACHE);
            // The new generation is pinned only after preparation succeeds.
            if (oldestKey == null || oldestKey === cacheKey) break;
            const oldest = PROCESSED_SPRITE_CACHE.get(oldestKey);
            PROCESSED_SPRITE_CACHE.delete(oldestKey);
            processedSpriteCachePixels -= (oldest?.width || 0) * (oldest?.height || 0);
            releaseSharedEntry(oldest);
        }
        processedSpriteCachePixels = Math.max(0, processedSpriteCachePixels);
        return canvas;
    }

    _shouldScrubBakedCodexWeapon(identity) {
        if (!identity) return false;
        // These sheets are empty-handed (GPT-5.4 is cleaned by Compositor
        // before placing crests). Color-key scrubbing eats their real wrists.
        if (['agent.codex.base', 'agent.codex.gpt53spark', 'agent.codex.gpt54', 'agent.codex.gpt55',
            'agent.codex.gpt55.high', 'agent.codex.gpt55.xhigh'].includes(identity.spriteId)) return false;
        // Explicit opt-out (GPT-5.6 triad): armor colors overlap the scrub
        // selectors, and the base sprites are generated empty-handed.
        if (identity.suppressBakedWeapon === false) return false;
        if (identity.suppressBakedWeapon) return true;
        const modelClass = String(identity.modelClass || '').toLowerCase();
        return Object.prototype.hasOwnProperty.call(CODEX_EQUIPMENT_BY_CLASS, modelClass);
    }

    _clearBakedCodexSidearmPixels(ctx, width, height, modelClass = 'codex', originX = 0, originY = 0, cellSize = Math.round(width / DIRECTIONS.length) || 92) {
        const rows = Math.floor(height / cellSize);
        if (!Number.isFinite(cellSize) || cellSize <= 0 || rows <= 0) return;

        if (this._normalizedBakedWeaponClass(modelClass) === 'gpt54') {
            if (originX || originY || width === cellSize) {
                ctx.save();
                ctx.translate(-originX, -originY);
                clearDetachedCodexWrench(ctx, cellSize * DIRECTIONS.length, originY + height);
                ctx.restore();
            } else clearDetachedCodexWrench(ctx, width, height);
            return;
        }

        const image = ctx.getImageData(0, 0, width, height);
        const data = image.data;
        const marks = new Uint8Array(width * height);
        const selectors = this._bakedWeaponSelectorsForClass(modelClass);
        for (let row = 0; row < rows; row++) {
            for (let col = 0; col < width / cellSize; col++) {
                const zones = this._bakedWeaponMaskZonesForClass(modelClass, DIRECTIONS[col + originX / cellSize], cellSize);
                for (const zone of zones) {
                    this._markBakedWeaponPixels(data, marks, width, col * cellSize, row * cellSize, zone, selectors);
                }
            }
        }

        const expanded = new Uint8Array(marks.length);
        for (let y = 1; y < height - 1; y++) {
            for (let x = 1; x < width - 1; x++) {
                const idx = y * width + x;
                if (!marks[idx]) continue;
                for (let oy = -1; oy <= 1; oy++) {
                    for (let ox = -1; ox <= 1; ox++) expanded[(y + oy) * width + x + ox] = 1;
                }
            }
        }
        for (let i = 0; i < expanded.length; i++) {
            if (!expanded[i]) continue;
            data[i * 4 + 3] = 0;
        }
        ctx.putImageData(image, 0, 0);
    }

    _bakedWeaponSelectorsForClass(modelClass) {
        const normalizedClass = this._normalizedBakedWeaponClass(modelClass);
        return {
            brightBlade: (r, g, b) => r > 168 && g > 168 && b > 152,
            cyanBlade: normalizedClass === 'spark'
                ? (r, g, b) => g > 180 && b > 150 && Math.abs(g - b) < 56 && r < 170
                : (r, g, b) => g > 150 && b > 150 && Math.abs(g - b) < 56 && r < 170,
            greyMetal: (r, g, b) => r > 78 && g > 78 && b > 78 && Math.max(r, g, b) - Math.min(r, g, b) < 42,
            goldHilt: normalizedClass === 'gpt54'
                ? (r, g, b) => r > 150 && g > 95 && g < 170 && b < 95
                : normalizedClass === 'spark'
                    ? (r, g, b) => r > 165 && g > 95 && g < 190 && b < 95
                    : (r, g, b) => r > 150 && g > 95 && g < 190 && b < 95,
        };
    }

    _bakedWeaponMaskZonesForClass(modelClass, directionKey, cellSize) {
        const z = (x1, y1, x2, y2) => ({
            x1: Math.round(x1 * cellSize),
            y1: Math.round(y1 * cellSize),
            x2: Math.round(x2 * cellSize),
            y2: Math.round(y2 * cellSize),
        });
        const zones = {
            s: [z(0.08, 0.46, 0.40, 0.98), z(0.62, 0.46, 0.92, 0.98)],
            se: [z(0.42, 0.43, 0.96, 0.96)],
            e: [z(0.46, 0.40, 0.98, 0.90)],
            ne: [z(0.46, 0.36, 0.98, 0.88)],
            n: [z(0.08, 0.46, 0.38, 0.96), z(0.62, 0.46, 0.92, 0.96)],
            nw: [z(0.02, 0.36, 0.54, 0.88)],
            w: [z(0.02, 0.40, 0.54, 0.90)],
            sw: [z(0.04, 0.43, 0.58, 0.96)],
        };
        const normalizedClass = this._normalizedBakedWeaponClass(modelClass);
        if (normalizedClass === 'spark') {
            return {
                ...zones,
                s: [z(0.09, 0.50, 0.34, 0.96), z(0.66, 0.50, 0.88, 0.96)],
                se: [z(0.48, 0.46, 0.94, 0.94)],
            }[directionKey] || [];
        }
        if (normalizedClass === 'gpt54') {
            return {
                ...zones,
                nw: [z(0.00, 0.35, 0.58, 0.90)],
                w: [z(0.00, 0.39, 0.58, 0.92)],
            }[directionKey] || [];
        }
        return zones[directionKey] || [];
    }

    _normalizedBakedWeaponClass(modelClass) {
        const normalizedClass = String(modelClass || '').toLowerCase();
        return normalizedClass === 'codex' ? 'gpt54' : normalizedClass;
    }

    _markBakedWeaponPixels(data, marks, width, originX, originY, zone, selectors) {
        const x1 = Math.max(0, originX + zone.x1);
        const y1 = Math.max(0, originY + zone.y1);
        const x2 = Math.min(width - 1, originX + zone.x2);
        const y2 = Math.min(Math.floor(data.length / 4 / width) - 1, originY + zone.y2);
        for (let y = y1; y <= y2; y++) {
            for (let x = x1; x <= x2; x++) {
                const p = (y * width + x) * 4;
                const a = data[p + 3];
                if (a < 16) continue;
                const r = data[p];
                const g = data[p + 1];
                const b = data[p + 2];
                if (
                    selectors.brightBlade(r, g, b) ||
                    selectors.cyanBlade(r, g, b) ||
                    selectors.greyMetal(r, g, b) ||
                    selectors.goldHilt(r, g, b)
                ) {
                    marks[y * width + x] = 1;
                }
            }
        }
    }

    // Context-window pressure: mirrors contextRatio() in LandmarkActivity.js /
    // VisitIntentManager.js. Returns the matching CONTEXT_PRESSURE_LEVELS entry
    // or null when fullness is unknown or below the lowest threshold.
    _contextPressureLevel() {
        const tokens = this.agent?.tokens || {};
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
        const offset = Math.abs(this._hash(`${this.agent?.id || ''}:strain-sweat`)) % period;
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

    // Contact-shadow width follows the body's idle silhouette for its current
    // facing, so the shadow does not shimmer with swinging arms mid-stride.
    _stableContentWidth() {
        if (!validSpriteSource(this.spriteCanvas) || !this.spriteSheet) return DEFAULT_BODY_BOX.right - DEFAULT_BODY_BOX.left;
        const bounds = this._getCellContentBounds(this.spriteSheet.cell('idle', this.direction, 0));
        return bounds.maxX - bounds.minX + 1;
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
        this._groundMarks = resolveGroundMarks({
            x: this._placeX,
            y: this._placeY,
            contentWidth,
            status,
            selected: this.selected,
            hovered: this.hovered,
            accent: this._providerAccentColor(),
            trim: this._providerTrimColor(),
            repo: this._repoRingColor,
            routineStatus: this._routineStatusAdmitted,
            routineAlpha: routineGate?.alpha ?? null,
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
        if (this._poseCell?.group === 'drink') return null;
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
        record.id = `agent:${this.agent?.id}:tavern-tankard`;
        record.stableKey = record.id;
        record.textureKey = `agent-ground:${stamp.__cvGroundKey}`;
        record.source = stamp;
        record.sourceWidth = stamp.width;
        record.sourceHeight = stamp.height;
        record.sw = record.width = stamp.width;
        record.sh = record.height = stamp.height;
        record.x = mark.x;
        record.y = mark.y;
        return record;
    }

    // 7.1 — the stone seat (a Command step) this villager sits
    // on: { back, front } stamps drawn in its own depth slot, so the stone
    // exists only under a sitter. Null standing, or on a timber seat.
    _seatStoneStamps() {
        const seat = this._seatedSeat();
        return seat ? seatStoneStamps(seat) : null;
    }

    _seatStoneRecord(stamp, part) {
        const records = this._seatStoneRecordCache || (this._seatStoneRecordCache = {});
        const record = records[part] || (records[part] = {
            sx: 0, sy: 0, alpha: 1, elevation: 0.34, occluder: 0.2, emissive: 0, ownerSlot: 0, material: SEAT_STONE_MATERIAL,
        });
        record.id = `agent:${this.agent?.id}:seat-stone:${part}`;
        record.stableKey = record.id;
        record.textureKey = `agent-ground:${stamp.canvas.__cvGroundKey}`;
        record.source = stamp.canvas;
        record.sourceWidth = stamp.canvas.width;
        record.sourceHeight = stamp.canvas.height;
        record.sw = record.width = stamp.canvas.width;
        record.sh = record.height = stamp.canvas.height;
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
        const stamp = this.lanternCarried === true && !departedTableau(this) ? carriedLanternStamp() : null;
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
        record.id = `carried-lantern:${this.agent?.id}`;
        record.stableKey = record.id;
        record.textureKey = stamp.__cvGroundKey;
        record.sidecarKey = `${record.textureKey}:channels`;
        record.emissiveSource = stamp.__cvEmissive || null;
        record.textureRevision = record.textureKey;
        record.sidecarRevision = record.textureKey;
        record.source = stamp;
        record.sourceWidth = stamp.width;
        record.sourceHeight = stamp.height;
        record.sw = record.width = stamp.width;
        record.sh = record.height = stamp.height;
        record.x = mark.x;
        record.y = mark.y;
        return record;
    }

    // Neon's apex effort cue (xhigh/max/ultra): a crisp floating starlight-cyan
    // prism diamond centred above the head, riding the head layer (layer 3) on
    // both Canvas 2D and GPU backends so the body silhouette stays untouched.
    _layoutNeonPrismMark(identity, dx, dy, bounds, cellSize) {
        if (
            identity?.modelClass !== 'neon'
            || departedTableau(this)
            || this.isArrivalPending?.()
            || !bounds
            || !Number.isFinite(dx)
            || !Number.isFinite(dy)
        ) {
            this._neonPrismMark = null;
            return;
        }
        const stamp = neonEffortPrismStamp(identity.effortTier);
        if (!stamp) {
            this._neonPrismMark = null;
            return;
        }
        const centerX = Math.round(dx + cellSize / 2);
        const baseY = Math.round(dy + bounds.minY) - stamp.height - NEON_PRISM_GAP;
        const hover = neonPrismHoverLift(this.agent?.id, this._motionNowMs(), this.motionScale > 0);
        const mark = this._neonPrismMarkState || (this._neonPrismMarkState = {
            kind: 'neon-prism', stamp: null, x: 0, y: 0, baseY: 0,
        });
        mark.stamp = stamp;
        mark.x = centerX - (stamp.width >> 1);
        mark.y = baseY + hover;
        mark.baseY = baseY;
        this._neonPrismMark = mark;
    }

    _neonPrismRecord() {
        const mark = this._neonPrismMark;
        const body = this._gpuFrameRecord;
        if (!mark?.stamp || !body) return null;
        const stamp = mark.stamp;
        const record = this._neonPrismGpuRecord || (this._neonPrismGpuRecord = {
            sx: 0, sy: 0, elevation: 0.56, occluder: 0, emissive: 0, emissiveGate: 1, ownerSlot: 0,
            material: NEON_PRISM_MATERIAL, materialSource: null, occluderSource: null, sourceKind: 'individual',
        });
        record.id = `${NEON_PRISM_ID_PREFIX}${this.agent?.id}`;
        record.stableKey = record.id;
        record.textureKey = stamp.__cvPrismKey;
        record.sidecarKey = `${stamp.__cvPrismKey}:channels`;
        record.emissiveSource = stamp.__cvEmissive || null;
        record.textureRevision = record.textureKey;
        record.sidecarRevision = record.textureKey;
        record.source = stamp;
        record.sourceWidth = stamp.width;
        record.sourceHeight = stamp.height;
        record.sw = record.width = stamp.width;
        record.sh = record.height = stamp.height;
        record.x = mark.x;
        record.y = mark.y;
        record.alpha = body.alpha;
        record.shadeExempt = body.shadeExempt;
        return record;
    }

    // Claude wizards' apex effort cue (xhigh/max/ultra): a crisp pixel-art
    // arcane halo framed behind the head and shoulders, riding layer 1
    // (`weaponBack` slot, painted before `body`) on both Canvas 2D and GPU
    // backends so hoods, pointed hats, and Fable's star-crown stay crisp.
    _layoutClaudeHaloMark(identity, spriteId, dx, dy, bounds, cellSize) {
        if (
            !isClaudeWizardIdentity(identity)
            || departedTableau(this)
            || this.isArrivalPending?.()
            || !bounds
            || !Number.isFinite(dx)
            || !Number.isFinite(dy)
        ) {
            this._claudeHaloMark = null;
            return;
        }
        const stamp = claudeEffortHaloStamp(identity.effortTier, identity.modelClass);
        if (!stamp) {
            this._claudeHaloMark = null;
            return;
        }
        const centerX = Math.round(dx + cellSize / 2);
        const headY = claudeHaloHeadCenterY(spriteId || identity.spriteId, bounds, cellSize);
        const baseY = Math.round(dy + headY) - (stamp.height >> 1);
        const hover = claudeHaloHoverLift(this.agent?.id, this._motionNowMs(), this.motionScale > 0);
        const mark = this._claudeHaloMarkState || (this._claudeHaloMarkState = {
            kind: 'claude-halo', stamp: null, x: 0, y: 0, baseY: 0,
        });
        mark.stamp = stamp;
        mark.x = centerX - (stamp.width >> 1);
        mark.y = baseY + hover;
        mark.baseY = baseY;
        this._claudeHaloMark = mark;
    }

    _claudeHaloRecord() {
        const mark = this._claudeHaloMark;
        const body = this._gpuFrameRecord;
        if (!mark?.stamp || !body) return null;
        const stamp = mark.stamp;
        const record = this._claudeHaloGpuRecord || (this._claudeHaloGpuRecord = {
            sx: 0, sy: 0, elevation: 0.5, occluder: 0, emissive: 0, emissiveGate: 1, ownerSlot: 0,
            writesDepth: false, material: CLAUDE_HALO_MATERIAL, materialSource: null, occluderSource: null,
            sourceKind: 'individual',
        });
        record.id = `${CLAUDE_HALO_ID_PREFIX}${this.agent?.id}`;
        record.stableKey = record.id;
        record.textureKey = stamp.__cvHaloKey;
        record.sidecarKey = `${stamp.__cvHaloKey}:channels`;
        record.emissiveSource = stamp.__cvEmissive || null;
        record.textureRevision = record.textureKey;
        record.sidecarRevision = record.textureKey;
        record.source = stamp;
        record.sourceWidth = stamp.width;
        record.sourceHeight = stamp.height;
        record.sw = record.width = stamp.width;
        record.sh = record.height = stamp.height;
        record.x = mark.x;
        record.y = mark.y;
        record.alpha = body.alpha;
        record.shadeExempt = body.shadeExempt;
        return record;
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
        return this._markStampRecord(this._artifactMark, 'artifact', `carried-artifact:${this.agent?.id}`);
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
        return this._markStampRecord(this._ribbonMark, 'ribbon', `workflow-ribbon:${this.agent?.id}`);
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
        return this._markStampRecord(this._cairnMark, 'cairn', `report-cairn:${this.agent?.id}`);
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

    // W3-D — the deterministic motion clock (ms) body gestures read: an
    // explicit `_motionTimeMs` pin (a capture or a test), else the renderer's
    // shared motion clock, else 0. Never the wall clock, so a Canvas capture
    // or a sim scrub repeats every gesture exactly.
    _motionNowMs() {
        const pinned = this._motionTimeMs;
        if (pinned !== null && pinned !== undefined && Number.isFinite(Number(pinned))) return Number(pinned);
        const elapsed = Number(this._motionClock?.elapsedMs);
        return Number.isFinite(elapsed) ? elapsed : 0;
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
        record.id = `agent:${this.agent?.id}:queue-candle`;
        record.stableKey = record.id;
        record.textureKey = `agent-ground:${stamp.__cvGroundKey}`;
        record.source = stamp;
        record.sourceWidth = stamp.width;
        record.sourceHeight = stamp.height;
        record.sw = record.width = stamp.width;
        record.sh = record.height = stamp.height;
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
    _labelTopY(contentTopY) {
        return this.selected ? contentTopY - selectionChevronClearance(this._zoom || 1) - 1 : contentTopY;
    }

    // X-ray pass: re-blits the body cell exactly as this frame laid it out
    // (same pose, same V7 placement) with alpha, so a selected agent stays
    // visible behind a building's front-half. Avoids the full-sprite-sheet
    // blit that drawing via SpriteRenderer.drawSilhouette would produce
    // against multi-direction agent sheets.
    drawXraySilhouette(ctx, mode = 'selected', occluders = null) {
        return this.withBridgeLift(() => this._drawXraySilhouetteAtScreenPosition(ctx, mode, occluders));
    }

    _xrayPalette(mode) {
        return mode === 'working' ? XRAY_PALETTES.working : XRAY_PALETTES.selected;
    }

    _getXraySilhouetteCanvas(body, dstW, dstH, mode) {
        if (typeof document === 'undefined') return null;
        const key = `${mode}|${body.sx},${body.sy},${body.sw}x${body.sh}|${dstW}x${dstH}`;
        const cache = this._xraySilhouetteCache || (this._xraySilhouetteCache = new Map());
        const existing = cache.get(key);
        if (existing) {
            if (existing.source === body.canvas) {
                cache.delete(key);
                cache.set(key, existing);
                return existing.canvas;
            }
            cache.delete(key);
            releaseCanvasBackingStore(existing.canvas);
        }
        while (cache.size >= XRAY_SILHOUETTE_CACHE_MAX) {
            const oldestKey = cache.keys().next().value;
            const oldest = cache.get(oldestKey);
            cache.delete(oldestKey);
            releaseCanvasBackingStore(oldest?.canvas);
        }
        const canvas = document.createElement('canvas');
        canvas.width = dstW;
        canvas.height = dstH;
        const sctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!sctx) return null;
        sctx.imageSmoothingEnabled = false;
        sctx.clearRect(0, 0, dstW, dstH);
        sctx.drawImage(body.canvas, body.sx, body.sy, body.sw, body.sh, 0, 0, dstW, dstH);
        const imgData = sctx.getImageData(0, 0, dstW, dstH);
        const data = imgData.data;
        const opaque = new Uint8Array(dstW * dstH);
        for (let i = 0, p = 3; i < opaque.length; i++, p += 4) {
            if (data[p] > 24) opaque[i] = 1;
        }
        const { rim, rimAlpha, fill, fillAlpha, dither } = this._xrayPalette(mode);
        for (let y = 0; y < dstH; y++) {
            const row = y * dstW;
            for (let x = 0; x < dstW; x++) {
                const idx = row + x;
                const p = idx * 4;
                if (!opaque[idx]) {
                    data[p + 3] = 0;
                    continue;
                }
                const isRim = x === 0 || y === 0 || x === dstW - 1 || y === dstH - 1
                    || !opaque[idx - 1] || !opaque[idx + 1]
                    || !opaque[idx - dstW] || !opaque[idx + dstW];
                if (isRim) {
                    data[p] = rim[0];
                    data[p + 1] = rim[1];
                    data[p + 2] = rim[2];
                    data[p + 3] = rimAlpha;
                } else if (!dither || (((x + y) & 1) === 0)) {
                    data[p] = fill[0];
                    data[p + 1] = fill[1];
                    data[p + 2] = fill[2];
                    data[p + 3] = fillAlpha;
                } else {
                    data[p + 3] = 0;
                }
            }
        }
        sctx.putImageData(imgData, 0, 0);
        cache.set(key, { source: body.canvas, canvas });
        this._updatePrivateDerivedEstimate();
        return canvas;
    }

    _getBudgetImpostorPoseCell() {
        if (typeof document === 'undefined') return null;
        let canvas = AgentSprite._budgetImpostorMaskCanvas;
        if (!canvas) {
            canvas = document.createElement('canvas');
            canvas.width = IMPOSTOR_BOX.width;
            canvas.height = IMPOSTOR_BOX.height;
            const ictx = canvas.getContext('2d');
            if (!ictx) return null;
            ictx.imageSmoothingEnabled = false;
            ictx.translate(-IMPOSTOR_BOX.left, -IMPOSTOR_BOX.top);
            ictx.fillStyle = IMPOSTOR_OUTLINE;
            ictx.fillRect(-1, IMPOSTOR_TOP - 1, 2, 1);
            IMPOSTOR_HALF_WIDTHS.forEach((half, index) => {
                ictx.fillRect(-half - 1, IMPOSTOR_TOP + index, (half + 1) * 2, 1);
            });
            ictx.fillRect(-1, IMPOSTOR_TOP + IMPOSTOR_HALF_WIDTHS.length, 2, 1);
            ictx.fillRect(-3, IMPOSTOR_TOP - 5, 6, 6);
            AgentSprite._budgetImpostorMaskCanvas = canvas;
        }
        return {
            canvas,
            sx: 0,
            sy: 0,
            sw: IMPOSTOR_BOX.width,
            sh: IMPOSTOR_BOX.height,
            dx: this._placeX + IMPOSTOR_BOX.left,
            dy: this._placeY + IMPOSTOR_BOX.top,
            drawScale: 1,
        };
    }

    _drawXraySilhouetteAtScreenPosition(ctx, mode = 'selected', occluders = null) {
        if (this._lowZoomImpostor || (!this.selected && this._zoom < 1)) return;
        const body = this._budgetImpostorXray ? this._getBudgetImpostorPoseCell() : this._poseCell;
        if ((!this._budgetImpostorXray && !this.spriteCanvas) || !body?.canvas || !(body.sw > 0) || !(body.sh > 0)) return;
        const drawScale = body.drawScale || 1;
        const dstW = Math.max(1, Math.round(body.sw * drawScale));
        const dstH = Math.max(1, Math.round(body.sh * drawScale));
        const dstX = Math.round(body.dx);
        const dstY = Math.round(body.dy);
        const silhouette = this._getXraySilhouetteCanvas(body, dstW, dstH, mode);
        if (!silhouette) return;

        let hasValidOccluders = false;
        if (Array.isArray(occluders)) {
            for (let i = 0; i < occluders.length; i++) {
                if (occluders[i]?.image) {
                    hasValidOccluders = true;
                    break;
                }
            }
        }
        if (hasValidOccluders && typeof document !== 'undefined') {
            const scratch = AgentSprite._xrayMaskScratch || (AgentSprite._xrayMaskScratch = document.createElement('canvas'));
            if (scratch.width < dstW) scratch.width = dstW;
            if (scratch.height < dstH) scratch.height = dstH;
            const mctx = scratch.getContext('2d');
            if (mctx) {
                mctx.setTransform(1, 0, 0, 1, 0, 0);
                mctx.imageSmoothingEnabled = false;
                mctx.globalAlpha = 1;
                mctx.globalCompositeOperation = 'source-over';
                mctx.clearRect(0, 0, dstW, dstH);
                for (let i = 0; i < occluders.length; i++) {
                    const occ = occluders[i];
                    if (!occ?.image) continue;
                    const localTop = occ.rowStart > 0 ? Math.max(0, Math.floor(occ.dy + occ.rowStart - dstY)) : 0;
                    if (localTop >= dstH) continue;
                    if (Array.isArray(occ.clipRanges)) {
                        for (let r = 0; r < occ.clipRanges.length; r++) {
                            const [x0, x1] = occ.clipRanges[r];
                            const localLeft = Math.max(0, Math.floor(x0 - dstX));
                            const localRight = Math.min(dstW, Math.ceil(x1 - dstX));
                            if (localRight <= localLeft) continue;
                            mctx.save();
                            mctx.beginPath();
                            mctx.rect(localLeft, localTop, localRight - localLeft, dstH - localTop);
                            mctx.clip();
                            mctx.drawImage(occ.image, Math.round(occ.dx - dstX), Math.round(occ.dy - dstY));
                            mctx.restore();
                        }
                    } else if (localTop > 0) {
                        mctx.save();
                        mctx.beginPath();
                        mctx.rect(0, localTop, dstW, dstH - localTop);
                        mctx.clip();
                        mctx.drawImage(occ.image, Math.round(occ.dx - dstX), Math.round(occ.dy - dstY));
                        mctx.restore();
                    } else {
                        mctx.drawImage(occ.image, Math.round(occ.dx - dstX), Math.round(occ.dy - dstY));
                    }
                }
                mctx.globalCompositeOperation = 'source-in';
                mctx.drawImage(silhouette, 0, 0);
                mctx.globalCompositeOperation = 'source-over';
                ctx.save();
                ctx.imageSmoothingEnabled = false;
                ctx.globalAlpha = 1;
                ctx.drawImage(scratch, 0, 0, dstW, dstH, dstX, dstY, dstW, dstH);
                ctx.restore();
                return;
            }
        }
        ctx.save();
        ctx.imageSmoothingEnabled = false;
        ctx.globalAlpha = 1;
        ctx.drawImage(silhouette, dstX, dstY);
        ctx.restore();
    }

    setGpuWorldEnabled(enabled) {
        this.gpuOverlayRenderer.setEnabled(enabled);
    }

    getGpuWorldRecords() {
        const records = this.gpuOverlayRenderer.getRecords();
        const body = this._gpuFrameRecord;
        if (!body) return records;
        const layer = this._layerFrame;
        const geometry = body.frameGeometry;
        const equipment = layer && !layer.sheathed && geometry && this._runtimeCodexEquipment(this._spriteIdentity);
        const weapon = side => equipment && layerRecord(body, equipmentLayer(this, this._spriteIdentity, geometry, side), 'weapon-'+side, geometry);
        const stones = this._seatStoneStamps();
        return agentLayerRecords({ body,
            seatBack: stones && this._seatStoneRecord(stones.back, 'back'),
            weaponBack: weapon('back') || this._claudeHaloRecord(), frost: this._frostTintRecord(), snow: this._snowCapRecord(),
            hat: (layer?.hat && layerRecord(body, layer.hat, 'head', geometry)) || this._neonPrismRecord(),
            weaponFront: weapon('front'), artifact: this._artifactRecord(), ribbon: this._ribbonRecord(),
            seatFront: stones && this._seatStoneRecord(stones.front, 'front'),
            candle: this._queueCandleRecord(), tankard: this._tankardRecord(), lantern: this._lanternRecord(),
            cairn: this._cairnRecord(),
        });
    }

    // VQ-9 — the rate-limited frost tint on the resident path: the cold slate
    // cell the Canvas body blits (`_getFrozenTintCell`), one record over the
    // body in its own depth slot at FROZEN_TINT_ALPHA of the body's alpha.
    // A body sampling its baked gear keeps the front gear clear of the tint,
    // as the Canvas draws that gear over it.
    _frostTintRecord() {
        const tint = this._frostTint;
        const body = this._gpuFrameRecord;
        if (!tint || !body || this.agent?.status !== AgentStatus.RATE_LIMITED) return null;
        const canvas = this._getFrozenTintCell(tint.cell, tint.source, body.bakedGear ? tint : null);
        if (!canvas) return null;
        const record = this._frostGpuRecord || (this._frostGpuRecord = {
            sx: 0, sy: 0, elevation: 0.52, occluder: 0, emissive: 0, urgentPose: true, shadeExempt: true,
        });
        record.id = `agent:${this.agent?.id}:frost-tint`;
        record.stableKey = record.id;
        record.textureKey = `agent-frost:${canvas.__cvFrostKey}`;
        record.source = canvas;
        record.sourceWidth = canvas.width;
        record.sourceHeight = canvas.height;
        record.sw = record.width = canvas.width;
        record.sh = record.height = canvas.height;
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
        const draw = () => this.gpuOverlayRenderer.draw(ctx, zoom, annotationMode);
        return typeof this.withBridgeLift === 'function' ? this.withBridgeLift(draw) : draw();
    }

    _setGpuFrameRecord(record) {
        const profile = this._layerProfile;
        const pose = record.pose;
        this._layerFrame = null;
        let sheet = null;
        if (profile) {
            const scrub = this._layerScrub(pose);
            if (this.gpuWorldEnabled) {
                sheet = modelLayerSheet(this.assets, record.spriteId, pose?.strip, pose?.group, scrub, packGeometryPixels, pose?.cell || record.cell, record.lod);
            } else {
                const cell = pose?.cell || record.cell;
                this._layerFrame = {
                    canvas: canvasPoseCell(this.assets, profile.palette, pose?.source || this.spriteCanvas, cell, pose?.strip, scrub),
                    hat: this._cellHead(cell, pose, record.drawScale, true),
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
            const hat = this._cellHead(original, pose, record.drawScale, false);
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
        const key = `${source?.__cvDressedKey || sourceGeneration(source)}:${cell.sx},${cell.sy},${cell.sw},${cell.sh}${gear ? ':gear' : ''}`;
        const cached = this._frozenTintCellCache.get(key);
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
        // The resident record's texture key: the profile and the cell.
        canvas.__cvFrostKey = `${this._spriteProfileKey}|${key}`;
        this._frozenTintCellCache.set(key, canvas);
        this._updatePrivateDerivedEstimate();
        return canvas;
    }

    // EF-6 — the body's own stillness: since when it has stood in one place.
    // A step, or a relocation (reduced motion moves without walking), starts
    // it over.
    _trackStillness() {
        if (this.moving || this.x !== this._stillX || this.y !== this._stillY) {
            this._stillSince = null;
            this._stillX = this.x;
            this._stillY = this.y;
        } else if (this._stillSince == null) {
            this._stillSince = Date.now();
        }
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
    // when the cell has no level top. Cached with the frost tint cells, so a
    // sheet change or a release drops both. `gear` (a resident body whose
    // sampled sheet bakes its front gear in) clears that gear's texels, as the
    // Canvas draws the gear over the snow.
    _snowCapCell(cell, source = null, gear = null) {
        const sheet = source || this.spriteCanvas;
        if (!sheet) return null;
        const key = `snow:${source?.__cvDressedKey || sourceGeneration(source)}:${cell.sx},${cell.sy},${cell.sw},${cell.sh}${gear ? ':gear' : ''}`;
        const cached = this._frozenTintCellCache.get(key);
        if (cached !== undefined) return cached;
        const scratch = document.createElement('canvas');
        scratch.width = cell.sw;
        scratch.height = cell.sh;
        const scratchCtx = scratch.getContext('2d', { willReadFrequently: true });
        scratchCtx.imageSmoothingEnabled = false;
        scratchCtx.drawImage(sheet, cell.sx, cell.sy, cell.sw, cell.sh, 0, 0, cell.sw, cell.sh);
        const texels = snowCapTexels(scratchCtx.getImageData(0, 0, cell.sw, cell.sh).data, cell.sw, cell.sh);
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
            stamp.__cvSnowKey = `${this._spriteProfileKey}|${key}`;
        }
        this._frozenTintCellCache.set(key, stamp);
        this._updatePrivateDerivedEstimate();
        return stamp;
    }

    // EF-6 — the snow course on the resident path: one record over the body
    // in its own depth slot, lit as the body is lit, and redrawn on the
    // body's own pose cadence so it never parts from the hat for a frame.
    _snowCapRecord() {
        const snow = this._snowCap;
        const body = this._gpuFrameRecord;
        if (!snow || !body || snow.frame !== body) return null;
        const stamp = this._snowCapCell(snow.cell, snow.source, body.bakedGear ? snow : null);
        if (!stamp) return null;
        const record = this._snowGpuRecord || (this._snowGpuRecord = {
            sx: 0, sy: 0, elevation: 0.52, occluder: 0, emissive: 0, material: SNOW_CAP_MATERIAL,
        });
        record.id = `agent:${this.agent?.id}:snow-cap`;
        record.stableKey = record.id;
        record.textureKey = `agent-snow:${stamp.__cvSnowKey}`;
        record.source = stamp;
        record.sourceWidth = stamp.width;
        record.sourceHeight = stamp.height;
        record.sw = record.width = stamp.width;
        record.sh = record.height = stamp.height;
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
        const key = [cell.sx, cell.sy, cell.sw, cell.sh, pose?.group || '', sourceGeneration(pose?.source),
            this.assets?.assetVersion].join(',');
        const cached = this._cellBoundsCache.get(key);
        if (cached) return cached;
        const contentKey = this._sheetContentKey();
        const bounds = this._layerProfile
            ? sheetMetadataEntry(pose?.source || this.spriteCanvas, contentKey, contentKey+'|'+key, () =>
                measureCellContentBounds(this._dressedCell(cell, pose), { ...cell, sx: 0, sy: 0 }))
            : measureCellContentBounds(this.spriteCanvas, cell, contentKey);
        this._cellBoundsCache.set(key, bounds);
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
        if (!validSpriteSource(this.spriteCanvas) || !this.spriteSheet) {
            return { cx2: DEFAULT_CELL - 1, maxY: DEFAULT_CELL - 18 };
        }
        const anchorKey = FOOT_ANCHOR_KEYS[direction] ?? `anchor:${direction}`;
        const key = this._layerProfile ? this._sheetContentKey()+anchorKey : anchorKey;
        return sheetMetadataEntry(this.spriteCanvas, this._sheetContentKey(), key, () => {
            const sheet = this.spriteSheet;
            const idle = this._getCellContentBounds(sheet.cell('idle', direction, 0));
            let maxY = idle.maxY;
            for (let frame = 0; frame < WALK_FRAMES; frame++) {
                maxY = Math.max(maxY, this._getCellContentBounds(sheet.cell('walk', direction, frame)).maxY);
            }
            for (let frame = 1; frame < IDLE_FRAMES; frame++) {
                maxY = Math.max(maxY, this._getCellContentBounds(sheet.cell('idle', direction, frame)).maxY);
            }
            return { cx2: idle.minX + idle.maxX, maxY };
        });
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

    _drawCodexEquipment(ctx, identity, frameGeometry, layer = 'front', directionOverride = null) {
        const equipment = this._normalizedCodexEquipment(this._runtimeCodexEquipment(identity));
        if (!equipment) return;

        const directionKey = directionOverride || DIRECTIONS[this.direction] || 's';
        const geometry = this._codexWeaponGeometry(frameGeometry, directionKey);
        if (this.assets?.has?.(identity?.spriteId)) {
            geometry.authoredGrip = codexWeaponPose(identity.spriteId, frameGeometry, directionKey, equipment);
        }
        const heavyGearBaked = identity?.codexHeavyGearBaked && this.assets?.has?.(identity.spriteId);
        const heavyArmor = !heavyGearBaked && (equipment === 'greatsword' || equipment === 'polearm');
        const warlord = equipment === 'polearm';
        const assetDef = CODEX_WEAPON_ASSETS[equipment] || null;
        const assetDrawsBehindBody = geometry.authoredGrip
            ? geometry.authoredGrip.backLayer
            : assetDef && this._assetWeaponBackLayer(assetDef, directionKey);

        if (equipment === 'multitool' && geometry.authoredGrip) {
            if (layer === (assetDrawsBehindBody ? 'back' : 'front')) {
                this._drawWeaponAt(ctx, geometry.authoredGrip, geometry.drawScale, 'multitool', c => this._drawCodexMultitool(c));
            }
            if (layer === (geometry.authoredGrip.behindBody ? 'back' : 'front')) {
                drawCodexGauntlet(ctx, geometry.authoredGrip, geometry.drawScale);
            }
            return;
        }

        if (layer === 'back') {
            if (heavyArmor) {
                this._drawWeaponAt(ctx, geometry.torso, geometry.drawScale, `cape:${warlord ? 1 : 0}:${directionKey}`,
                    c => this._drawCodexCape(c, warlord, directionKey));
            }

            if (assetDef && assetDrawsBehindBody) {
                this._drawCodexAssetEquipment(ctx, assetDef, geometry, directionKey, 'asset');
                if (geometry.authoredGrip?.behindBody) {
                    this._drawCodexAssetEquipment(ctx, assetDef, geometry, directionKey, 'hands');
                }
            } else if (!geometry.authoredGrip && equipment === 'engineerWrench' && this._weaponBackCarryDirection(directionKey)) {
                this._drawWeaponAt(ctx, geometry.backCarry, geometry.drawScale, 'backWrench', c => this._drawCodexBackWrench(c));
            }
            return;
        }

        if (layer !== 'front') return;

        if (heavyArmor) {
            this._drawWeaponAt(ctx, geometry.torso, geometry.drawScale, `armor:${warlord ? 1 : 0}:${directionKey}`,
                c => this._drawCodexHeavyArmor(c, warlord, directionKey));
            this._drawWeaponAt(ctx, geometry.head, geometry.drawScale, `helmet:${warlord ? 1 : 0}:${directionKey}`,
                c => this._drawCodexHeavyHelmet(c, warlord, directionKey));
        }

        if (assetDef) {
            if (!assetDrawsBehindBody) this._drawCodexAssetEquipment(ctx, assetDef, geometry, directionKey, 'asset');
            if (!geometry.authoredGrip?.behindBody) this._drawCodexAssetEquipment(ctx, assetDef, geometry, directionKey, 'hands');
            return;
        }

        if (equipment === 'multitool') {
            this._drawWeaponAt(ctx, geometry.rightHand, geometry.drawScale, 'multitool+grip', c => {
                this._drawCodexMultitool(c);
                this._drawWeaponGripHand(c);
            });
        } else if (equipment === 'runeblade') {
            this._drawWeaponAt(ctx, geometry.rightHand, geometry.drawScale, 'runeblade+grip', c => {
                this._drawCodexRuneblade(c);
                this._drawWeaponGripHand(c);
            });
        } else if (equipment === 'swordShield') {
            this._drawWeaponAt(ctx, geometry.shield, geometry.drawScale, `shield:${geometry.shieldSlim ? 1 : 0}`,
                c => this._drawCodexShield(c, geometry.shieldSlim));
            this._drawWeaponAt(ctx, geometry.rightHand, geometry.drawScale, 'runeblade+grip', c => {
                this._drawCodexRuneblade(c);
                this._drawWeaponGripHand(c);
            });
        } else if (equipment === 'greatsword') {
            this._drawWeaponAt(ctx, geometry.twoHanded, geometry.drawScale, 'greatsword+grips', c => {
                this._drawCodexGreatsword(c);
                this._drawWeaponGripHands(c);
            });
        } else if (equipment === 'polearm') {
            this._drawWeaponAt(ctx, geometry.polearm, geometry.drawScale, 'polearm+grips', c => {
                this._drawCodexPolearm(c);
                this._drawWeaponGripHands(c);
            });
        } else if (equipment === 'engineerWrench') {
            this._drawWeaponAt(ctx, geometry.shoulderRest, geometry.drawScale, 'shoulderWrench+grip', c => {
                this._drawCodexShoulderWrench(c);
                this._drawWeaponGripHand(c);
            });
        }
    }

    _runtimeHeadAccessory(identity, agent = this.agent) {
        // The effort crest always wins; otherwise a bare-head sheet wears a
        // cosmetic overlay chosen by hash(agent.id) (W8.2a). Sheets flagged
        // `headCovered` take none. Permanent — apply immediately (D2).
        const spriteId = identity?.spriteId || `agent.${this._providerKey()}.base`;
        const entry = this.compositor?.assets?.getEntry?.(spriteId) || null;
        return this._commitAccessoryImmediate(resolveHeadAccessory({
            effortAccessory: identity?.effortAccessory || null,
            allowEffort: identity?.allowRuntimeEffortAccessory !== false,
            agentId: agent?.id ?? null,
            headCovered: entry?.headCovered === true,
            headBare: entry?.headBare === true,
        }));
    }

    _commitAccessoryImmediate(id) {
        this._committedAccessory = id;
        this._accessoryCandidate = id;
        this._accessoryCandidateSince = Date.now();
        return id;
    }

    _runtimeCodexEquipment(identity) {
        if (identity?.allowRuntimeEffortWeapon === false) return null;
        const explicitEquipment = identity?.equipment ?? identity?.codexEquipment ?? null;
        if (explicitEquipment) return explicitEquipment;
        const modelClass = String(identity?.modelClass || '').toLowerCase();
        const classEquipment = CODEX_EQUIPMENT_BY_CLASS[modelClass];
        if (classEquipment) return classEquipment;
        return identity?.effortWeapon ?? null;
    }

    _normalizedCodexEquipment(equipment) {
        const normalized = String(equipment || '').trim();
        if (!normalized) return null;
        if (normalized === 'sword') return 'runeblade';
        if (normalized === 'wrench') return 'engineerWrench';
        if (normalized === 'warlord') return 'polearm';
        return normalized;
    }

    _drawCodexAssetEquipment(ctx, assetDef, geometry, directionKey, part = 'asset') {
        const poseName = this._weaponPoseName(assetDef, directionKey);
        const pose = geometry.authoredGrip || geometry[poseName] || geometry.rightHand;
        if (!pose) return;

        if (part === 'asset') {
            // The PNG (or, until it loads, its vector fallback) is one source;
            // the asset version keys the frame so a late load re-bakes it.
            const source = this.assets?.has?.(assetDef.id) ? 'asset' : `fallback:${assetDef.fallback || '_'}`;
            this._drawWeaponAt(ctx, {
                ...pose,
                scale: (pose.scale || 1) * (assetDef.scale || 1),
            }, geometry.drawScale, `${assetDef.id}:${source}:${this.assets?.assetVersion || '_'}`,
            c => this._drawCodexWeaponAssetImage(c, assetDef));
            return;
        }

        if (geometry.authoredGrip) {
            drawCodexGauntlet(ctx, pose, geometry.drawScale);
            return;
        }
        const double = assetDef.hands === 'double';
        const handKey = double ? `grips:${assetDef.handSpacing || 11}:${assetDef.handVector || '_'}` : 'grip';
        this._drawWeaponAt(ctx, pose, geometry.drawScale, handKey, c => {
            if (double) this._drawWeaponGripHands(c, assetDef.handSpacing || 11, assetDef.handVector);
            else this._drawWeaponGripHand(c);
        });
    }

    // 3.8 — one baked frame per (source, flip, scale, angle): the unrotated
    // source rasterized at one pixel per texel, then cleanEdge-resampled
    // through the pose at one output pixel per world texel (WeaponFrames.js).
    // Shared across sprites; nothing is rotated or scaled at draw time.
    _bakedWeaponFrame(sourceKey, paint, pose, drawScale) {
        const scale = drawScale * (pose.scale || 1);
        const angle = pose.angle || 0;
        const flipX = Boolean(pose.flipX);
        const cacheKey = `${sourceKey}|${flipX ? 1 : 0}|${scale.toFixed(4)}|${angle.toFixed(4)}`;
        const existing = CODEX_EQUIPMENT_CACHE.get(cacheKey);
        if (existing) return existing;

        const source = rasterWeaponSource(paint);
        if (!source) return null;
        const cached = { ...bakeWeaponFrame(source, { angle, scale, flipX }), profileKey: this._spriteProfileKey };
        CODEX_EQUIPMENT_CACHE.set(cacheKey, cached);
        codexEquipmentCachePixels += cached.canvas.width * cached.canvas.height;
        while (
            CODEX_EQUIPMENT_CACHE.size > CODEX_EQUIPMENT_CACHE_ENTRY_LIMIT
            || codexEquipmentCachePixels > CODEX_EQUIPMENT_CACHE_PIXEL_LIMIT
        ) {
            const oldestKey = oldestUnpinnedCacheKey(CODEX_EQUIPMENT_CACHE);
            if (oldestKey == null) break;
            const oldest = CODEX_EQUIPMENT_CACHE.get(oldestKey);
            CODEX_EQUIPMENT_CACHE.delete(oldestKey);
            codexEquipmentCachePixels -= (oldest?.canvas?.width || 0) * (oldest?.canvas?.height || 0);
            releaseSharedEntry(oldest);
        }
        codexEquipmentCachePixels = Math.max(0, codexEquipmentCachePixels);
        return cached;
    }

    _drawCodexWeaponAssetImage(ctx, assetDef) {
        const img = this.assets?.has?.(assetDef.id) ? this.assets.get(assetDef.id) : null;
        if (img) {
            const dims = this.assets.getDims(assetDef.id) || { w: img.width, h: img.height };
            const [ax, ay] = this._codexWeaponAssetAnchor(assetDef);
            ctx.drawImage(img, Math.round(-ax), Math.round(-ay), dims.w, dims.h);
            return;
        }
        this._drawCodexWeaponFallback(ctx, assetDef.fallback);
    }

    _codexWeaponAssetAnchor(assetDef) {
        const entryAnchor = this.assets?.getEntry?.(assetDef.id)?.anchor;
        if (Array.isArray(entryAnchor) && entryAnchor.length >= 2) return entryAnchor;
        return assetDef.anchor || [0, 0];
    }

    _drawCodexWeaponFallback(ctx, fallback) {
        if (fallback === 'runeblade') this._drawCodexRuneblade(ctx);
        else if (fallback === 'greatsword') this._drawCodexGreatsword(ctx);
        else if (fallback === 'polearm') this._drawCodexPolearm(ctx);
        else if (fallback === 'wrench') this._drawCodexShoulderWrench(ctx);
    }

    _weaponPoseName(assetDef, directionKey) {
        if (assetDef.backPose && this._weaponBackCarryDirection(directionKey)) return assetDef.backPose;
        return assetDef.pose || 'rightHand';
    }

    _assetWeaponBackLayer(assetDef, directionKey) {
        if (assetDef.backLayer === 'always') return true;
        if (Array.isArray(assetDef.backLayerDirections)) return assetDef.backLayerDirections.includes(directionKey);
        if (assetDef.backPose) return this._weaponBackCarryDirection(directionKey);
        return directionKey === 'n' || directionKey === 'ne' || directionKey === 'nw';
    }

    _codexWeaponGeometry({ dx, dy, bounds, drawScale = 1 }, directionKey) {
        const contentWidth = Math.max(1, bounds.maxX - bounds.minX);
        const contentHeight = Math.max(1, bounds.maxY - bounds.minY);
        const centerX = dx + (bounds.minX + bounds.maxX) * drawScale / 2;
        const headY = dy + (bounds.minY + contentHeight * 0.19) * drawScale;
        const shoulderY = dy + (bounds.minY + contentHeight * 0.36) * drawScale;
        const torsoY = dy + (bounds.minY + contentHeight * 0.56) * drawScale;
        const bodyWidth = Math.max(22, Math.min(42, contentWidth));
        const sideSign = ['sw', 'w', 'nw', 'n'].includes(directionKey) ? -1 : 1;
        const handYOffset = {
            s: 4, se: 1, e: -2, ne: -7,
            n: -8, nw: -7, w: -2, sw: 1,
        }[directionKey] ?? 0;
        const rightHand = {
            x: centerX + sideSign * bodyWidth * 0.32 * drawScale,
            y: torsoY + handYOffset * drawScale,
            flipX: sideSign < 0,
            angle: this._heldWeaponLeanForDirection(directionKey),
            scale: 0.96,
        };
        const twoHanded = {
            x: centerX + sideSign * bodyWidth * 0.13 * drawScale,
            y: torsoY + (handYOffset - 2) * drawScale,
            flipX: sideSign < 0,
            angle: this._greatswordLeanForDirection(directionKey),
            scale: 1.06,
        };
        const greatswordShoulder = {
            x: centerX + sideSign * bodyWidth * 0.24 * drawScale,
            y: shoulderY + 7 * drawScale,
            flipX: sideSign < 0,
            angle: this._greatswordLeanForDirection(directionKey),
            scale: 1.00,
        };
        const polearmUpright = {
            x: centerX + sideSign * bodyWidth * 0.40 * drawScale,
            y: torsoY + (handYOffset + 4) * drawScale,
            flipX: sideSign < 0,
            angle: this._polearmLeanForDirection(directionKey),
            scale: 1.00,
        };
        const shoulderRest = {
            x: centerX + sideSign * bodyWidth * 0.30 * drawScale,
            y: shoulderY,
            flipX: sideSign < 0,
            angle: this._wrenchShoulderLeanForDirection(directionKey),
            scale: 0.94,
        };
        const shieldYOffset = {
            s: -8, se: -10, e: -11, ne: -14,
            n: -14, nw: -14, w: -11, sw: -10,
        }[directionKey] ?? -8;
        const shieldOutset = (directionKey === 'e' || directionKey === 'w')
            ? 0.56
            : ['ne', 'nw', 'se', 'sw'].includes(directionKey)
                ? 0.58
                : 0.62;
        const shield = {
            x: centerX - sideSign * bodyWidth * shieldOutset * drawScale,
            y: torsoY + shieldYOffset * drawScale,
            flipX: sideSign < 0,
            angle: sideSign * (directionKey === 'e' || directionKey === 'w' ? -0.16 : -0.06),
            scale: directionKey === 'e' || directionKey === 'w' ? 0.80 : 0.88,
        };
        const backCarry = {
            x: centerX + sideSign * bodyWidth * 0.10 * drawScale,
            y: shoulderY + 3 * drawScale,
            flipX: sideSign < 0,
            angle: directionKey === 'n' ? -0.06 : 0.04,
            scale: 0.96,
        };
        const torso = {
            x: centerX,
            y: shoulderY + 2 * drawScale,
            flipX: false,
            angle: 0,
            scale: 1,
        };
        const head = {
            x: centerX,
            y: headY,
            flipX: false,
            angle: 0,
            scale: 1,
        };
        return {
            drawScale,
            head,
            torso,
            rightHand,
            twoHanded,
            polearm: polearmUpright,
            greatswordShoulder,
            polearmUpright,
            shoulderRest,
            shield,
            backCarry,
            shieldSlim: ['e', 'w', 'ne', 'nw'].includes(directionKey),
        };
    }

    // `paint(ctx)` draws the piece unrotated with its grip at the origin;
    // `sourceKey` names that painting for the shared frame cache.
    _drawWeaponAt(ctx, pose, drawScale, sourceKey, paint) {
        const frame = this._bakedWeaponFrame(sourceKey, paint, pose, drawScale);
        if (!frame) return;
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(frame.canvas, Math.round(pose.x) + frame.offsetX, Math.round(pose.y) + frame.offsetY);
    }

    _weaponBackCarryDirection(directionKey) {
        return directionKey === 'n' || directionKey === 'ne' || directionKey === 'nw';
    }

    _heldWeaponLeanForDirection(directionKey) {
        // Kept shallow so a hand-held blade reads as gripped upright; the old
        // -0.34/-0.38 leans tilted long sabers diagonally across the head.
        if (directionKey === 'e' || directionKey === 'w') return -0.14;
        if (directionKey === 'ne' || directionKey === 'nw') return -0.18;
        if (directionKey === 'n') return -0.20;
        if (directionKey === 'se' || directionKey === 'sw') return -0.04;
        return 0.08;
    }

    _wrenchShoulderLeanForDirection(directionKey) {
        if (directionKey === 'e' || directionKey === 'w') return -0.45;
        if (directionKey === 'se' || directionKey === 'sw') return -0.20;
        if (directionKey === 's') return -0.05;
        return -0.30;
    }

    _greatswordLeanForDirection(directionKey) {
        if (directionKey === 'e' || directionKey === 'w') return -0.50;
        if (directionKey === 'ne' || directionKey === 'nw') return -0.54;
        if (directionKey === 'n') return -0.55;
        if (directionKey === 'se' || directionKey === 'sw') return -0.48;
        return -0.46;
    }

    _polearmLeanForDirection(directionKey) {
        if (directionKey === 'ne' || directionKey === 'nw' || directionKey === 'n') return -0.58;
        if (directionKey === 'e' || directionKey === 'w') return -0.56;
        return -0.54;
    }

    _drawCodexMultitool(ctx) {
        this._drawWeaponStroke(ctx, '#0b2430', 5, [[-6, 5], [6, -3]]);
        this._drawWeaponStroke(ctx, '#7f8f9b', 3, [[-6, 5], [6, -3]]);
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(3, -8, 9, 6);
        ctx.fillStyle = '#dce8ec';
        ctx.fillRect(5, -7, 5, 2);
        ctx.fillRect(9, -6, 3, 4);
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(9, -4, 4, 2);
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(-5, 3, 8, 5);
        ctx.fillStyle = '#b47a35';
        ctx.fillRect(-4, 4, 6, 3);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-1, 4, 2, 2);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(-3, 5, 1, 1);
    }

    _drawCodexRuneblade(ctx) {
        this._drawTaperedBlade(ctx, 0, -2, 10, -29, 4.0, 0.7);
        ctx.strokeStyle = '#7be3d7';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(2, -7);
        ctx.lineTo(8, -24);
        ctx.stroke();
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(4, -17, 2, 2);
        this._drawWeaponStroke(ctx, '#0b2430', 5, [[-8, 4], [8, 7]]);
        this._drawWeaponStroke(ctx, '#f8c45f', 3, [[-8, 4], [8, 7]]);
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(-2, 5, 5, 11);
        ctx.fillStyle = '#b47a35';
        ctx.fillRect(-1, 6, 3, 9);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-4, 15, 8, 3);
    }

    _drawCodexGreatsword(ctx, ornate = false) {
        this._drawTaperedBlade(ctx, 0, 2, 14, ornate ? -54 : -48, ornate ? 6.6 : 5.7, 0.9);
        ctx.strokeStyle = ornate ? '#bff7ee' : '#7be3d7';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(2, -4);
        ctx.lineTo(12, ornate ? -43 : -38);
        ctx.stroke();
        if (ornate) {
            ctx.fillStyle = '#7be3d7';
            ctx.fillRect(7, -34, 3, 3);
            ctx.fillRect(10, -24, 2, 2);
        }
        this._drawWeaponStroke(ctx, '#0b2430', 6, [[-11, 7], [11, 10]]);
        this._drawWeaponStroke(ctx, '#f8c45f', 4, [[-11, 7], [11, 10]]);
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(-3, 8, 7, 19);
        ctx.fillStyle = '#8a5a2a';
        ctx.fillRect(-2, 9, 5, 17);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-5, 25, 11, 4);
        if (ornate) {
            ctx.fillStyle = '#fff1b8';
            ctx.fillRect(-1, 11, 3, 12);
        }
    }

    _drawCodexPolearm(ctx) {
        this._drawWeaponStroke(ctx, '#071015', 5, [[-11, 23], [15, -38]]);
        this._drawWeaponStroke(ctx, '#2f2321', 3, [[-11, 23], [15, -38]]);
        this._drawWeaponStroke(ctx, '#d7a456', 1, [[-7, 15], [12, -31]]);
        ctx.fillStyle = '#071015';
        this._fillWeaponPolygon(ctx, [[9, -42], [23, -52], [17, -31], [10, -25], [13, -37]]);
        ctx.fillStyle = '#dce8ec';
        this._fillWeaponPolygon(ctx, [[12, -40], [21, -48], [16, -33], [12, -28], [14, -37]]);
        ctx.fillStyle = '#55c7f0';
        this._fillWeaponPolygon(ctx, [[13, -38], [18, -43], [15, -35], [13, -32]]);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(8, -31, 10, 4);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(10, -30, 3, 3);
        ctx.fillStyle = '#071015';
        this._fillWeaponPolygon(ctx, [[0, -36], [10, -47], [9, -34], [2, -29]]);
        ctx.fillStyle = '#a6b2b8';
        this._fillWeaponPolygon(ctx, [[2, -35], [8, -42], [8, -35], [3, -31]]);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-16, 24, 9, 4);
    }

    _drawCodexShield(ctx, slim = false, ornate = false) {
        const outline = slim
            ? [[-7, -15], [9, -11], [8, 8], [1, 18], [-7, 9]]
            : [[-13, -17], [12, -12], [10, 9], [0, 19], [-11, 9]];
        const face = slim
            ? [[-5, -13], [7, -9], [6, 7], [1, 15], [-5, 7]]
            : [[-10, -14], [9, -10], [8, 7], [0, 16], [-9, 7]];
        ctx.fillStyle = '#0b2430';
        this._fillWeaponPolygon(ctx, outline);
        ctx.fillStyle = ornate ? '#a6b2b8' : '#7f8f9b';
        this._fillWeaponPolygon(ctx, face);
        ctx.fillStyle = ornate ? '#2e5360' : '#214b5a';
        this._fillWeaponPolygon(ctx, face.map(([x, y]) => [x + (slim ? 1 : 2), y + 2]));
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(slim ? 0 : -1, -7, 3, 12);
        ctx.fillRect(slim ? -3 : -5, -2, slim ? 9 : 12, 3);
        if (ornate) {
            ctx.fillStyle = '#7be3d7';
            ctx.fillRect(slim ? 1 : 0, -11, 2, 4);
            ctx.fillRect(slim ? 1 : 0, 7, 2, 3);
            ctx.fillStyle = '#fff1b8';
            ctx.fillRect(slim ? -4 : -6, -1, slim ? 11 : 14, 1);
        }
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(slim ? 3 : 5, -5, slim ? 5 : 6, 9);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(slim ? 4 : 6, -4, slim ? 3 : 4, 7);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(slim ? 3 : 5, -1, slim ? 6 : 8, 2);
        ctx.fillStyle = 'rgba(223, 252, 255, 0.75)';
        ctx.fillRect(slim ? -3 : -7, -10, slim ? 3 : 4, 2);
    }

    _drawCodexCape(ctx, majestic = false, directionKey = 's') {
        const sideBias = ['e', 'ne', 'se'].includes(directionKey)
            ? -3
            : ['w', 'nw', 'sw'].includes(directionKey)
                ? 3
                : 0;
        const topHalf = majestic ? 22 : 17;
        const bottomHalf = majestic ? 25 : 19;
        const length = majestic ? 56 : 46;
        const lift = directionKey === 'n' ? -4 : 0;
        const cape = [
            [-topHalf + sideBias, -3 + lift],
            [topHalf + sideBias, -3 + lift],
            [bottomHalf + sideBias + 5, length],
            [0 + sideBias, length + (majestic ? 8 : 4)],
            [-bottomHalf + sideBias - 5, length],
        ];
        ctx.fillStyle = '#0b1118';
        this._fillWeaponPolygon(ctx, cape.map(([x, y]) => [x, y + 2]));
        ctx.fillStyle = majestic ? '#3e183f' : '#26364c';
        this._fillWeaponPolygon(ctx, cape);
        ctx.fillStyle = majestic ? '#64305f' : '#38536b';
        this._fillWeaponPolygon(ctx, [
            [-7 + sideBias, 0 + lift],
            [topHalf - 2 + sideBias, 0 + lift],
            [bottomHalf - 5 + sideBias, length - 2],
            [1 + sideBias, length + (majestic ? 5 : 2)],
        ]);
        ctx.strokeStyle = majestic ? '#f8c45f' : '#7be3d7';
        ctx.lineWidth = majestic ? 2 : 1;
        ctx.beginPath();
        ctx.moveTo(-topHalf + sideBias, -1 + lift);
        ctx.lineTo(-bottomHalf + sideBias - 3, length - 1);
        ctx.moveTo(topHalf + sideBias, -1 + lift);
        ctx.lineTo(bottomHalf + sideBias + 3, length - 1);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(255, 241, 184, 0.62)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(sideBias, 4 + lift);
        ctx.lineTo(sideBias - 4, length - 6);
        ctx.moveTo(sideBias + 10, 7 + lift);
        ctx.lineTo(sideBias + 7, length - 13);
        ctx.stroke();
    }

    _drawCodexHeavyArmor(ctx, warlord = false, directionKey = 's') {
        const sideView = directionKey === 'e' || directionKey === 'w';
        const torsoW = sideView ? 14 : (warlord ? 22 : 18);
        const armorTop = -4;
        ctx.fillStyle = '#081218';
        ctx.fillRect(-torsoW / 2 - 3, armorTop - 1, torsoW + 6, 32);
        ctx.fillStyle = warlord ? '#233340' : '#263a43';
        this._fillWeaponPolygon(ctx, [
            [-torsoW / 2, armorTop],
            [torsoW / 2, armorTop],
            [torsoW / 2 - 3, 26],
            [0, 32],
            [-torsoW / 2 + 3, 26],
        ]);
        ctx.fillStyle = warlord ? '#526878' : '#415862';
        this._fillWeaponPolygon(ctx, [
            [-torsoW / 2 + 3, 1],
            [torsoW / 2 - 2, 0],
            [torsoW / 2 - 5, 13],
            [0, 18],
            [-torsoW / 2 + 4, 13],
        ]);
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(-torsoW / 2 - 2, 15, torsoW + 4, 3);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-torsoW / 2 + 1, 16, torsoW - 2, 1);
        ctx.fillRect(-2, 1, 4, 16);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(-2, 7, 4, 4);

        const pauldronY = warlord ? -3 : 0;
        const shoulderReach = warlord ? 7 : 5;
        const shoulderDrop = warlord ? 6 : 5;
        const leftPauldron = [
            [-torsoW / 2, pauldronY],
            [-torsoW / 2 - shoulderReach, pauldronY + 2],
            [-torsoW / 2 - shoulderReach + 2, pauldronY + shoulderDrop],
            [-torsoW / 2 - 1, pauldronY + shoulderDrop + 1],
        ];
        const rightPauldron = leftPauldron.map(([x, y]) => [-x, y]);
        ctx.fillStyle = '#071015';
        this._fillWeaponPolygon(ctx, leftPauldron);
        this._fillWeaponPolygon(ctx, rightPauldron);
        ctx.fillStyle = warlord ? '#657682' : '#4d626b';
        this._fillWeaponPolygon(ctx, leftPauldron.map(([x, y], index) => [
            x + 1,
            y + (index === 0 ? 1 : 0),
        ]));
        this._fillWeaponPolygon(ctx, rightPauldron.map(([x, y], index) => [
            x - 1,
            y + (index === 0 ? 1 : 0),
        ]));
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(Math.round(-torsoW / 2 - shoulderReach + 3), pauldronY + 2, shoulderReach - 2, 1);
        ctx.fillRect(Math.round(torsoW / 2 + 1), pauldronY + 2, shoulderReach - 2, 1);
        if (warlord) {
            ctx.fillStyle = '#fff1b8';
            ctx.fillRect(-torsoW / 2 - 5, pauldronY + 1, 3, 1);
            ctx.fillRect(torsoW / 2 + 2, pauldronY + 1, 3, 1);
            ctx.fillStyle = '#7be3d7';
            ctx.fillRect(-torsoW / 2 - 3, 7, 1, 2);
            ctx.fillRect(torsoW / 2 + 2, 7, 1, 2);
        }
    }

    _drawCodexHeavyHelmet(ctx, warlord = false, directionKey = 's') {
        const visorHidden = directionKey === 'n' || directionKey === 'nw' || directionKey === 'ne';
        ctx.fillStyle = '#071015';
        this._fillWeaponPolygon(ctx, [
            [-12, -7],
            [-9, -14],
            [0, -18],
            [9, -14],
            [12, -7],
            [9, 7],
            [-9, 7],
        ]);
        ctx.fillStyle = warlord ? '#61717b' : '#4b6068';
        this._fillWeaponPolygon(ctx, [
            [-9, -7],
            [-7, -12],
            [0, -15],
            [7, -12],
            [9, -7],
            [7, 5],
            [-7, 5],
        ]);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-8, -7, 16, 2);
        ctx.fillRect(-1, -14, 3, 20);
        if (!visorHidden) {
            ctx.fillStyle = '#091015';
            ctx.fillRect(-6, -4, 12, 4);
            ctx.fillStyle = '#7be3d7';
            ctx.fillRect(-5, -3, 10, 1);
        }
        ctx.fillStyle = '#26343c';
        ctx.fillRect(-10, -2, 3, 10);
        ctx.fillRect(7, -2, 3, 10);
        if (warlord) {
            ctx.fillStyle = '#0b1118';
            this._fillWeaponPolygon(ctx, [[-5, -15], [0, -26], [5, -15]]);
            ctx.fillStyle = '#f8c45f';
            this._fillWeaponPolygon(ctx, [[-3, -14], [0, -22], [3, -14]]);
            ctx.fillStyle = '#7be3d7';
            ctx.fillRect(-1, -19, 3, 4);
            ctx.fillStyle = '#fff1b8';
            ctx.fillRect(-12, -10, 4, 2);
            ctx.fillRect(8, -10, 4, 2);
        }
    }

    _drawCodexBackArsenal(ctx, directionKey = 's') {
        const lean = directionKey === 'e' || directionKey === 'ne' || directionKey === 'se' ? 2
            : directionKey === 'w' || directionKey === 'nw' || directionKey === 'sw' ? -2
                : 0;
        this._drawWeaponStroke(ctx, '#081015', 5, [[-22 + lean, 36], [-5 + lean, -18]]);
        this._drawWeaponStroke(ctx, '#7f8f9b', 2, [[-22 + lean, 36], [-5 + lean, -18]]);
        this._drawTaperedBlade(ctx, -5 + lean, -16, -2 + lean, -33, 3.2, 0.6);
        this._drawWeaponStroke(ctx, '#081015', 5, [[23 + lean, 37], [6 + lean, -15]]);
        this._drawWeaponStroke(ctx, '#8a5a2a', 2, [[23 + lean, 37], [6 + lean, -15]]);
        ctx.fillStyle = '#081015';
        ctx.fillRect(2 + lean, -24, 12, 8);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(4 + lean, -22, 8, 4);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(7 + lean, -21, 2, 2);
    }

    _drawCodexShoulderWrench(ctx) {
        this._drawWeaponStroke(ctx, '#0b2430', 6, [[-5, 16], [9, -13]]);
        this._drawWeaponStroke(ctx, '#8a5a2a', 3, [[-5, 16], [9, -13]]);
        this._drawWeaponStroke(ctx, '#d7a456', 1, [[-3, 10], [8, -11]]);
        this._drawCodexWrenchHead(ctx, 9, -17);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(3, -2, 2, 2);
    }

    _drawCodexBackWrench(ctx) {
        this._drawWeaponStroke(ctx, '#0b2430', 6, [[-10, 23], [13, -20]]);
        this._drawWeaponStroke(ctx, '#8a5a2a', 3, [[-10, 23], [13, -20]]);
        this._drawWeaponStroke(ctx, '#d7a456', 1, [[-7, 16], [12, -18]]);
        this._drawCodexWrenchHead(ctx, 13, -24);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(2, 0, 2, 2);
    }

    _drawCodexWrenchHead(ctx, x, y) {
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(x - 8, y - 4, 17, 10);
        ctx.fillStyle = '#7f8f9b';
        ctx.fillRect(x - 6, y - 2, 13, 6);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(x - 5, y - 1, 9, 3);
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(x + 3, y - 5, 7, 4);
        ctx.fillRect(x + 4, y + 4, 6, 4);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(x - 2, y, 2, 2);
    }

    _drawWeaponGripHand(ctx) {
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(-4, -2, 8, 7);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(-3, -1, 6, 5);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-1, 0, 3, 3);
    }

    _drawWeaponGripHands(ctx, spacing = 11, vector = null) {
        const secondX = Array.isArray(vector) ? vector[0] : 0;
        const secondY = Array.isArray(vector) ? vector[1] : spacing;
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(-5, -2, 10, 6);
        ctx.fillRect(secondX - 5, secondY - 2, 10, 6);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(-4, -1, 8, 4);
        ctx.fillRect(secondX - 4, secondY - 1, 8, 4);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-1, 0, 3, 3);
        ctx.fillRect(secondX - 1, secondY, 3, 3);
    }

    _drawWeaponStroke(ctx, color, width, points) {
        if (!points.length) return;
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.lineCap = 'square';
        ctx.lineJoin = 'miter';
        ctx.beginPath();
        ctx.moveTo(Math.round(points[0][0]), Math.round(points[0][1]));
        for (let i = 1; i < points.length; i++) {
            ctx.lineTo(Math.round(points[i][0]), Math.round(points[i][1]));
        }
        ctx.stroke();
    }

    _drawTaperedBlade(ctx, x0, y0, x1, y1, baseHalfWidth, tipHalfWidth) {
        const dx = x1 - x0;
        const dy = y1 - y0;
        const length = Math.hypot(dx, dy) || 1;
        const px = -dy / length;
        const py = dx / length;
        const outline = this._bladePolygon(x0, y0, x1, y1, baseHalfWidth + 1.8, tipHalfWidth + 1.2, px, py);
        const blade = this._bladePolygon(x0, y0, x1, y1, baseHalfWidth, tipHalfWidth, px, py);

        ctx.fillStyle = '#0b2430';
        this._fillWeaponPolygon(ctx, outline);
        ctx.fillStyle = '#dce8ec';
        this._fillWeaponPolygon(ctx, blade);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(x0 + px * baseHalfWidth * 0.35), Math.round(y0 + py * baseHalfWidth * 0.35));
        ctx.lineTo(Math.round(x1 - dx * 0.12), Math.round(y1 - dy * 0.12));
        ctx.stroke();
        ctx.strokeStyle = '#55c7f0';
        ctx.beginPath();
        ctx.moveTo(Math.round(x0 - px * baseHalfWidth * 0.55), Math.round(y0 - py * baseHalfWidth * 0.55));
        ctx.lineTo(Math.round(x1 - dx * 0.22), Math.round(y1 - dy * 0.22));
        ctx.stroke();
    }

    _bladePolygon(x0, y0, x1, y1, baseHalfWidth, tipHalfWidth, px, py) {
        return [
            [x0 + px * baseHalfWidth, y0 + py * baseHalfWidth],
            [x1 + px * tipHalfWidth, y1 + py * tipHalfWidth],
            [x1, y1],
            [x1 - px * tipHalfWidth, y1 - py * tipHalfWidth],
            [x0 - px * baseHalfWidth, y0 - py * baseHalfWidth],
        ];
    }

    _fillWeaponPolygon(ctx, points) {
        if (!points.length) return;
        ctx.beginPath();
        ctx.moveTo(Math.round(points[0][0]), Math.round(points[0][1]));
        for (let i = 1; i < points.length; i++) {
            ctx.lineTo(Math.round(points[i][0]), Math.round(points[i][1]));
        }
        ctx.closePath();
        ctx.fill();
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
        if (this.chatting || departedTableau(this) || this.animState !== 'idle') return null;
        let group = this.actionStripGroup();
        if (!group) return null;
        const strip = this.assets?.getActionStrip?.(spriteId);
        if (!strip?.image || !strip.meta) return null;
        const now = Date.now();
        // A Tavern patron whose strip authors the drink drinks instead of
        // sitting (same seated body; the strip draws its own tankard).
        // AG-4 — between sips a long-waiting patron sets its tankard beside it.
        if (group === 'sit' && this._seatedSeat()?.building === 'tavern' && this._stripAuthors(strip.meta, 'drink')
            && !this._tankardRestsBetweenSips(now)) group = 'drink';
        // Profiles without an authored `gaze` group (8/40 older sheets) fall
        // back to `read` for lookups instead of dropping to plain idle.
        if (group === 'gaze' && !strip.meta.groups?.gaze && strip.meta.groups?.read) group = 'read';
        const cell = resolveActionFrame(strip.meta, group, this.direction, this._actionStripFrame(strip.meta, group, now));
        if (!cell) return null;
        return { group, cell, source: this._actionStripSource(identity, spriteId, strip), strip, now };
    }

    // W8.7 — the run cycle's cell for the stride frame (`_advanceWalkAnimation`
    // turns it every RUN_PIXELS_PER_FRAME of travel, so the feet keep pace).
    _runStripPose(identity, spriteId) {
        const strip = this._runStrip(spriteId);
        if (!strip) return null;
        const cell = resolveActionFrame(strip.meta, RUN_STRIP_GROUP, this.direction, this.frame);
        if (!cell) return null;
        return { group: RUN_STRIP_GROUP, cell, source: this._actionStripSource(identity, spriteId, strip), strip, now: Date.now() };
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

    // The loaded strip when this profile ships a `run` group, else null: a
    // profile without one walks byte-identically at every rung.
    _runStrip(spriteId = this._spriteIdentity?.spriteId) {
        const strip = spriteId ? this.assets?.getActionStrip?.(spriteId) : null;
        return strip?.image && strip.meta?.groups?.[RUN_STRIP_GROUP] ? strip : null;
    }

    // W8.7 — the gait for this stride (`resolveTravelGait`): a run needs the
    // top rung, an urgent trip and this profile's `run` strip.
    _runGaitDue() {
        const topRung = this._gaitSpeed === SPEED_RUNGS[SPEED_RUNGS.length - 1];
        const departed = departedTableau(this);
        const hasRunStrip = Boolean(this._runStrip());
        // W3-D — an urgent routine leg (a squall shelter run, a think's
        // one-beat return to a real tool) runs as an urgent trip does: on the
        // top rung, with this profile's run strip.
        const gait = this._urgentRunDue() && topRung && !departed && hasRunStrip
            ? TravelGait.RUN
            : resolveTravelGait({
                status: this.agent?.status,
                chatApproach: Boolean(this.chatPartner),
                errand: Boolean(this._crowd?.place),
                topRung,
                departed,
                hasRunStrip,
            });
        return gait === TravelGait.RUN;
    }

    // Current action vocabulary including any mid-walk verified win latched
    // until arrival.
    _resolveAction(now = Date.now()) {
        if (this._celebrationUntil > now && !departedTableau(this) && !this.chatting) {
            return AgentAction.CELEBRATE;
        }
        return resolveAgentAction(this.agent, { chatting: this.chatting, now });
    }

    // Which authored group the current truth asks for. The wait row wins for
    // action-needed villagers (2.3); a verified celebration preempts active
    // work strips (including Harbor's 30 s tinker); arrived WORKING villagers
    // resolve their tool-class work strip for the whole tool call (preferring
    // `gaze` at Portal and `read` at Archive); reading and thinking keep their
    // groups.
    actionStripGroup() {
        // 7.1 — a villager on its seat sits; AG-5 — a lead risen for its
        // blocked child stands on the plain body.
        if (this._seatedSeat()) return this._risenForChild() ? null : 'sit';
        // AG-6 — the rate-limited body sits on the ground (held sit row);
        // the errored one stands on the plain body, its back turned.
        const distress = this._distressPose();
        if (distress) return distress === DISTRESS_LIMITED ? 'sit' : null;
        if (this.agent?.status === AgentStatus.WAITING_ON_USER) return 'wait';
        const action = this._resolveAction();
        if (action === AgentAction.CELEBRATE) return 'celebrate';
        // W3-D — two minutes into a think the still worker settles: it holds
        // the thinking row's still frame at its station (`_actionStripFrame`).
        if (this._stillWorkSettled()) return 'think';
        const building = this._lastBuildingType
            || this.agent?.targetBuildingType
            || this.agent?.lastKnownBuildingType
            || null;
        const admitted = this._admittedWorkStripGroup();
        if (admitted) return building === 'archive' && admitted === 'gaze' ? 'read' : admitted;
        const sustained = this._sustainedWorkStripGroup(building);
        if (sustained) return sustained;
        return ACTION_STRIP_GROUPS[action] || null;
    }

    // W3-D — Long Think settled ('sit-work', from 120 s of silence): the still
    // worker stands at its station and holds one still thinking frame. Pacing
    // ('pace-work') walks its two tiles at the gentlest stroll instead.
    _stillWorkSettled() {
        return this._stillWorkPose === 'sit-work' && !this.moving
            && this.agent?.status === AgentStatus.WORKING && !departedTableau(this);
    }

    _admittedWorkStripGroup() {
        const ritual = this._toolRitual;
        if (!ritual || !WORK_STRIP_GROUPS.has(ritual.stripGroup)) return null;
        if (ritual.agentId && ritual.agentId !== this.agent?.id) return null;
        return ritual.phase === 'playing' || ritual.phase === 'fading' ? ritual.stripGroup : null;
    }

    // 7.3 (relaxed 2026-11-23) — whole-call work strip for an arrived WORKING
    // villager, decoupled from RitualConductor's 6-ritual spark cap. Prefers
    // `gaze` at the Portal and `read` at the Archive.
    _sustainedWorkStripGroup(building = this._lastBuildingType || this.agent?.targetBuildingType || this.agent?.lastKnownBuildingType || null) {
        if (this.moving && this.motionScale > 0) return null;
        if (this.agent?.status !== AgentStatus.WORKING) return null;
        if (this.visitRole || isWaitingOnCrew(this.agent)) return null;
        const tool = this.agent?.currentTool;
        if (!tool) return null;
        const group = workStripGroup(tool, building);
        if (building === 'archive' && group === 'gaze') return 'read';
        if (building === 'portal' && !group) return 'gaze';
        if (group) return group;
        if (building === 'taskboard' || building === 'harbor') return 'tinker';
        return null;
    }

    // True when the strip's `group` has a cell for this facing.
    _stripAuthors(meta, group) {
        const groupMeta = meta?.groups?.[group];
        if (!groupMeta) return false;
        const directions = groupMeta.directions;
        return !Array.isArray(directions) || directions.includes(DIRECTIONS[this.direction]);
    }

    _actionStripFrame(meta, group, now = Date.now()) {
        // The Tavern drink: the hold row at rest, the sip frames on the
        // patron's seeded sip clock (the procedural tankard's own clock).
        // A sip is ambience, not evidence of work, so a stale observation
        // (a long wait on subagents is resident) keeps drinking.
        if (group === 'drink') {
            const step = tankardSipStep(this.agent?.id, now, this.motionScale > 0);
            return step < 0 ? 'hold' : DRINK_FRAME_BY_STEP[step];
        }
        // Static band for reduced motion or a stale observation (C1).
        if (this.motionScale <= 0 || this.observation?.state === 'stale') return 'hold';
        // W3-D — a settled still worker holds the think row's still frame.
        if (group === 'think' && this._stillWorkSettled()) return 'hold';
        const rows = meta?.groups?.[group]?.rows;
        const first = Number(rows?.[0]);
        const span = Number(rows?.[1]) - first + 1;
        if (!Number.isInteger(first) || !(span > 1)) return 'hold';
        // 7.1 (relaxed 2026-11-23) — seated patrons breathe/shift across the
        // 2-row `sit` strip on a seeded 1.4-2.2 s cadence; AG-6 rate-limited
        // ground sitters stay static.
        if (group === 'sit') {
            if (this._distressPose?.()) return 'hold';
            const seed = Math.abs(this._hash(`${this.agent?.id ?? ''}:sit`));
            const stepMs = SIT_CADENCE_MIN_MS + (seed % SIT_CADENCE_RANGE_MS);
            const cycleMs = stepMs * span;
            const offset = (seed >>> 3) % cycleMs;
            return Math.floor((((now + offset) % cycleMs) + cycleMs) % cycleMs / stepMs);
        }
        // 7.2 (relaxed 2026-11-23) — petitioners hold for a seeded 3-5 s then
        // play their 3-frame beckon (~220 ms/frame).
        if (group === 'wait') {
            const seed = Math.abs(this._hash(`${this.agent?.id ?? ''}:wait`));
            const holdMs = WAIT_HOLD_MIN_MS + (seed % WAIT_HOLD_RANGE_MS);
            const beckonMs = span * WAIT_BECKON_FRAME_MS;
            const cycleMs = holdMs + beckonMs;
            const offset = (seed >>> 3) % cycleMs;
            const phase = (((now + offset) % cycleMs) + cycleMs) % cycleMs;
            if (phase < holdMs) return 'hold';
            return Math.min(span - 1, Math.floor((phase - holdMs) / WAIT_BECKON_FRAME_MS));
        }
        if (WORK_STRIP_GROUPS.has(group)) return this._workStripFrame(meta.groups[group], span, now, group);
        // Full ping-pong across all authored rows (e.g. 0->1->2->3->2->1 for
        // 4-frame `read`, 0->1->2->1 for 3-frame `think`/`celebrate`) on a
        // per-agent seeded phase offset and slight cadence spread so crowds
        // never tick in lockstep.
        const cycleLen = span > 2 ? (span - 1) * 2 : span;
        const baseStepMs = ACTION_STRIP_STEP_MS[group] || ACTION_BEAT_MS;
        const spread = ritualPhaseOffset(`${this.agent?.id ?? ''}:${group}:cadence`, 91) - 45;
        const stepMs = Math.max(260, baseStepMs + spread);
        const periodMs = cycleLen * stepMs;
        const offset = ritualPhaseOffset(`${this.agent?.id ?? ''}:${group}`, periodMs);
        const pos = Math.floor((((now + offset) % periodMs) + periodMs) % periodMs / stepMs);
        return pos < span ? pos : cycleLen - pos;
    }

    // During an admitted ritual, runs one strip cycle per gesture period locked
    // to `ritualDownbeat` (shared per-agent phase offset). Outside a ritual,
    // plays a seeded burst/pause cycle (2-3 s work, 1.5-2.5 s hold breather)
    // for the full duration of the tool call.
    _workStripFrame(groupMeta, span, now = Date.now(), group = null) {
        const ritual = this._toolRitual;
        const admitted = ritual
            && (!ritual.agentId || ritual.agentId === this.agent?.id)
            && (ritual.phase === 'playing' || ritual.phase === 'fading')
            && WORK_STRIP_GROUPS.has(ritual.stripGroup);
        const contact = Number.isInteger(groupMeta?.contactFrame) ? groupMeta.contactFrame : 0;
        if (admitted) {
            const period = RITUAL_GESTURE_PERIOD_MS[ritual.pose];
            if (!period || ritual.motionEnabled === false) return 'hold';
            const offset = ritualPhaseOffset(ritual.agentId, period);
            const clock = (((now + offset) % period) + period) % period;
            const step = Math.floor((clock / period) * span);
            return (contact + step) % span;
        }
        // Sustained whole-call work strip: seeded burst/breather cycle.
        const seed = Math.abs(this._hash(`${this.agent?.id ?? ''}:work-burst`));
        const burstMs = WORK_BURST_MIN_MS + (seed % WORK_BURST_RANGE_MS);
        const pauseMs = WORK_BREATHER_MIN_MS + ((seed >>> 4) % WORK_BREATHER_RANGE_MS);
        const cycleMs = burstMs + pauseMs;
        const cyclePhase = (((now + ((seed >>> 8) % cycleMs)) % cycleMs) + cycleMs) % cycleMs;
        if (cyclePhase >= burstMs) return 'hold';
        const period = WORK_STRIP_PERIOD_MS[group] || 720;
        const offset = ritualPhaseOffset(this.agent?.id, period);
        const clock = (((now + offset) % period) + period) % period;
        const step = Math.floor((clock / period) * span);
        return (contact + step) % span;
    }

    // The strip's contact point for this facing in world texels, or null: the
    // manifest group's `contact` map holds the contact frame's hand joint in
    // cell px, keyed by short direction.
    _workStripContact(frameGeometry) {
        const cell = this._poseCell;
        if (cell?.source !== 'strip' || !WORK_STRIP_GROUPS.has(cell.group) || !frameGeometry) return null;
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
        const identity = getModelVisualIdentity(this.agent?.model, this.agent?.effort, this.agent?.provider, this.agent?.id);
        return identity.spriteId || `agent.${this._providerKey()}.base`;
    }

    /** Accent tone for the signature clasp: team trim first, then provider trim. */
    signatureAccent() {
        return this._teamTrimAccent() || this._providerTrimColor();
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
        let portrait = profile && avatarIdleCell(this.compositor, profile.palette.model, profile.paletteKey,
            profile.palette.variant, profile.accessory, this._teamTrimAccent());
        if (!portrait && !this.spriteCanvas && this.compositor?.accessoryImage) {
            const identity = getModelVisualIdentity(this.agent?.model, this.agent?.effort, this.agent?.provider, this.agent?.id);
            const provider = this._providerKey();
            portrait = avatarIdleCell(this.compositor, identity.spriteId || `agent.${provider}.base`, identity.paletteKey || provider,
                this._hashVariant(), this._runtimeHeadAccessory(identity, this.agent), this._teamTrimAccent());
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
        const identity = getModelVisualIdentity(this.agent?.model, this.agent?.effort, this.agent?.provider, this.agent?.id);
        const provider = this._providerKey();
        return this.compositor.spriteFor(
            identity.spriteId || `agent.${provider}.base`,
            identity.paletteKey || provider,
            this._hashVariant(),
            this._runtimeHeadAccessory(identity, this.agent),
            this._teamTrimAccent(),
            { outline: !this._shouldScrubBakedCodexWeapon(identity) },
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

    static _overlayStampCache = new Map();
    static _overlayStampPixels = 0;
    static _overlayStampFontsReady = false;

    static clearOverlayStampCache() {
        for (const stamp of AgentSprite._overlayStampCache.values()) {
            stamp.canvas.width = 0;
            stamp.canvas.height = 0;
        }
        AgentSprite._overlayStampCache.clear();
        AgentSprite._overlayStampPixels = 0;
    }

    _drawOverlayStamp(ctx, identity, left, top, width, height, paint) {
        // A flattened stamp composites translucent overlaps differently from
        // the original source-over sequence; fading plaques keep vector paint.
        if (ctx.globalAlpha !== 1) {
            paint(ctx);
            return;
        }
        if (!AgentSprite._overlayStampFontsReady && document.fonts) {
            AgentSprite._overlayStampFontsReady = true;
            document.fonts.ready.then(() => AgentSprite.clearOverlayStampCache());
        }
        const transform = ctx.getTransform();
        // Plaques cancel camera zoom before this call: retain the resulting
        // device scale, not a coarse zoom bucket that would blur their text.
        const scaleX = Math.round(transform.a * 1e6) / 1e6;
        const scaleY = Math.round(transform.d * 1e6) / 1e6;
        const pixelLeft = Math.floor(left * scaleX);
        const pixelTop = Math.floor(top * scaleY);
        const pixelWidth = Math.ceil((left + width) * scaleX) - pixelLeft;
        const pixelHeight = Math.ceil((top + height) * scaleY) - pixelTop;
        const key = `${identity}|${scaleX}|${scaleY}|${ctx.font}`;
        const cache = AgentSprite._overlayStampCache;
        let stamp = cache.get(key);
        if (stamp) {
            cache.delete(key);
            cache.set(key, stamp);
        } else {
            const canvas = document.createElement('canvas');
            canvas.width = pixelWidth;
            canvas.height = pixelHeight;
            const stampCtx = canvas.getContext('2d');
            stampCtx.setTransform(scaleX, 0, 0, scaleY, -pixelLeft, -pixelTop);
            stampCtx.globalAlpha = 1;
            stampCtx.font = ctx.font;
            stampCtx.direction = ctx.direction;
            stampCtx.shadowColor = ctx.shadowColor;
            stampCtx.shadowBlur = ctx.shadowBlur;
            stampCtx.shadowOffsetX = ctx.shadowOffsetX;
            stampCtx.shadowOffsetY = ctx.shadowOffsetY;
            paint(stampCtx);
            stamp = { canvas, pixels: pixelWidth * pixelHeight };
            if (stamp.pixels <= 4 * 1024 * 1024) {
                while (cache.size && (cache.size >= 240 ||
                    AgentSprite._overlayStampPixels + stamp.pixels > 4 * 1024 * 1024)) {
                    const oldestKey = cache.keys().next().value;
                    const oldest = cache.get(oldestKey);
                    AgentSprite._overlayStampPixels -= oldest.pixels;
                    oldest.canvas.width = 0;
                    oldest.canvas.height = 0;
                    cache.delete(oldestKey);
                }
                cache.set(key, stamp);
                AgentSprite._overlayStampPixels += stamp.pixels;
            }
        }
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        ctx.shadowColor = 'transparent';
        ctx.shadowBlur = 0;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = 0;
        ctx.drawImage(stamp.canvas, Math.round(transform.e) + pixelLeft, Math.round(transform.f) + pixelTop);
        ctx.restore();
        if (stamp.pixels > 4 * 1024 * 1024) {
            stamp.canvas.width = 0;
            stamp.canvas.height = 0;
        }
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
            routineStatus: this._routineStatusAdmitted !== false,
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
                color: planMode ? PLAN_MODE_GLYPH_COLOR : (this._statusVisual()?.color || LABEL_INK.text),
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
            color: planMode ? PLAN_MODE_GLYPH_COLOR : (this._statusVisual()?.color || LABEL_INK.text),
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
            ctx.beginPath();
            ctx.arc(sx, sy, size, 0, Math.PI * 2);
            ctx.fill();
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
        const box = 8;
        const r = box / 2;
        ctx.strokeStyle = '#f6cf60';
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.arc(0, 0, r, Math.PI * 0.25, Math.PI * 1.85);
        ctx.stroke();
        ctx.fillStyle = '#f6cf60';
        const ax = Math.cos(Math.PI * 1.85) * r;
        const ay = Math.sin(Math.PI * 1.85) * r;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(ax - 2, ay - 2);
        ctx.lineTo(ax + 1, ay - 2);
        ctx.closePath();
        ctx.fill();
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

        if (status === AgentStatus.WORKING && this.agent?.isToolFresh) {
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
        const offset = Math.abs(this._hash(`${this.agent?.id || ''}:mood-mote`)) % period;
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
        this._tokenFlowBurn *= Math.pow(0.985, Math.max(0, frameScale));
        if (this._tokenFlowBurn < 0.01) this._tokenFlowBurn = 0;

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
        const offset = Math.abs(this._hash(`${this.agent?.id || ''}:token-flow`)) % period;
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
        const tokens = this.agent?.tokens || {};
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
        const ritual = this._toolRitual;
        if (this.observation?.state === 'stale' || !ritual?.pose || this.chatting || this.moving) return;
        const { dx, dy, bounds, drawScale } = frameGeometry || {};
        if (!bounds || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
        const contentWidth = Math.max(1, bounds.maxX - bounds.minX);
        const contentHeight = Math.max(1, bounds.maxY - bounds.minY);
        const centerX = dx + (bounds.minX + bounds.maxX) * drawScale / 2;
        const handY = dy + (bounds.minY + contentHeight * 0.62) * drawScale;
        const headY = dy + (bounds.minY + contentHeight * 0.18) * drawScale;
        const directionKey = DIRECTIONS[this.direction] || 's';
        const sideSign = ['sw', 'w', 'nw', 'n'].includes(directionKey) ? -1 : 1;
        const animated = this.motionScale > 0 && ritual.motionEnabled !== false;
        const period = RITUAL_GESTURE_PERIOD_MS[ritual.pose] || 700;
        // Triangle 0..1..0 over the gesture cycle drives the swing/lift amount;
        // static variant pins the gesture at its rest (0). Seeded per agent to
        // stay locked to `ritualDownbeat` without global lockstep.
        const offset = ritualPhaseOffset(ritual.agentId ?? this.agent?.id, period);
        const phase = animated ? ((((Date.now() + offset) % period) + period) % period) / period : 0;
        const swing = animated ? (phase < 0.5 ? phase * 2 : (1 - phase) * 2) : 0;
        // 3.3 — the gesture marks are procedural 2-6px props; scale the whole
        // gesture group by the body's drawScale so the mark keeps its
        // proportion to the villager instead of vanishing next to it. Static
        // poses (reduced motion) scale identically.
        const gestureScale = Math.max(1, Number(drawScale) || 1);
        ctx.save();
        // 7.3 — an authored work strip owns the gesture (no procedural tool
        // over its empty hands); the beat lands on the strip's contact point
        // when the contact frame is on screen.
        const stripContact = this._workStripContact(frameGeometry);
        if (stripContact) {
            if (animated) {
                drawWorkDownbeat(ctx, ritual, Math.round(stripContact.x), Math.round(stripContact.y), {
                    side: sideSign,
                    scale: gestureScale,
                    contact: this._poseCell.group,
                    // Keep the beat on the body cell's clock, even if this
                    // overlay is drawn across a gesture-cycle boundary.
                    now: this._poseCell.now,
                });
            }
            ctx.restore();
            return;
        }
        if (ritual.phase === 'fading') ctx.globalAlpha *= 0.5;
        switch (ritual.pose) {
            case 'hammer':
                this._drawGestureScaled(ctx, centerX, handY, gestureScale, () => this._drawHammerGesture(ctx, 0, 0, sideSign, swing));
                break;
            case 'page':
                this._drawGestureScaled(ctx, centerX, handY, gestureScale, () => this._drawPageGesture(ctx, 0, 0, animated, phase));
                break;
            case 'pick':
                this._drawGestureScaled(ctx, centerX, handY, gestureScale, () => this._drawPickGesture(ctx, 0, 0, sideSign, swing));
                break;
            case 'scroll':
                this._drawGestureScaled(ctx, centerX, handY, gestureScale, () => this._drawScrollGesture(ctx, 0, 0, swing));
                break;
            case 'conjure':
                this._drawGestureScaled(ctx, centerX, handY, gestureScale, () => this._drawConjureGesture(ctx, 0, 0, swing));
                break;
            case 'signal':
                this._drawGestureScaled(ctx, centerX, headY, gestureScale, () => this._drawSignalGesture(ctx, 0, 0, sideSign, swing));
                break;
            case 'haul':
                this._drawGestureScaled(ctx, centerX, handY, gestureScale, () => this._drawHaulGesture(ctx, 0, 0, swing));
                break;
            case 'scan':
                this._drawGestureScaled(ctx, centerX, headY, gestureScale, () => this._drawScanGesture(ctx, 0, 0, sideSign, swing));
                break;
        }
        // 6.6 — the Minor-tier work beat lands on the gesture's strike (every
        // third one); the static pose under reduced motion strikes nothing.
        if (animated) {
            const atHead = ritual.pose === 'signal' || ritual.pose === 'scan';
            drawWorkDownbeat(ctx, ritual, Math.round(centerX), Math.round(atHead ? headY : handY), {
                side: sideSign,
                scale: gestureScale,
            });
        }
        ctx.restore();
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
        if (poseGroup === 'wait' || this._sealedSlipUntil > Date.now()) {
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
        // 2.2 / 7.3 — one instrument per fact: suppress the procedural chip
        // whenever an authored action/work/celebrate strip already carries it.
        if (poseGroup === 'read' && action === AgentAction.READ) return;
        if (poseGroup === 'think' && action === AgentAction.THINK) return;
        if (poseGroup === 'celebrate' && action === AgentAction.CELEBRATE) return;
        if (WORK_STRIP_GROUPS.has(poseGroup) && (action === AgentAction.WORK || action === AgentAction.READ)) return;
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

    // 2.3 — what the held palm is holding, from `agent.waitReason` alone:
    // an open letter (question), a closed command slip still awaiting its seal
    // (approval), or an unrolled plan (plan_review). Never inferred from
    // elapsed time, and an unknown reason draws nothing so the generic
    // needs-you mark stays the only claim. Static band throughout.
    _drawWaitReasonProp(ctx, frameGeometry) {
        const sealed = this._sealedSlipUntil > Date.now();
        const reason = sealed ? 'approval' : this.agent?.waitReason;
        if (!['question', 'approval', 'plan_review'].includes(reason)) return;
        const { dx, dy, bounds, drawScale } = frameGeometry || {};
        if (!bounds || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
        const width = Math.max(1, bounds.maxX - bounds.minX);
        const height = Math.max(1, bounds.maxY - bounds.minY);
        const scale = Math.max(1, Number(drawScale) || 1);
        ctx.save();
        ctx.translate(
            Math.round(dx + (bounds.minX + width * 0.74) * drawScale),
            Math.round(dy + (bounds.minY + height * 0.5) * drawScale),
        );
        ctx.scale(scale, scale);
        if (reason === 'question') {
            // Open letter: an unfolded sheet, its fold still creased.
            ctx.fillStyle = '#f4ead0'; ctx.fillRect(-5, -4, 10, 8);
            ctx.fillStyle = '#3a2c1c'; ctx.fillRect(-5, -4, 10, 1);
            ctx.fillRect(-4, -3, 3, 1); ctx.fillRect(1, -3, 3, 1);
            ctx.fillRect(-3, 0, 6, 1); ctx.fillRect(-3, 2, 4, 1);
        } else if (reason === 'approval') {
            // Closed command slip. The wax ring stays open until a resolving
            // lifecycle event is observed; a pending wait is never sealed.
            ctx.fillStyle = '#e6d7ae'; ctx.fillRect(-5, -3, 10, 6);
            ctx.fillStyle = '#3a2c1c'; ctx.fillRect(-5, -3, 10, 1); ctx.fillRect(-5, 2, 10, 1);
            ctx.fillStyle = sealed ? '#c2413a' : '#8a5a52';
            if (sealed) {
                ctx.fillRect(1, -2, 4, 4);
            } else {
                ctx.fillRect(1, -2, 4, 1); ctx.fillRect(1, 1, 4, 1);
                ctx.fillRect(1, -1, 1, 2); ctx.fillRect(4, -1, 1, 2);
            }
        } else {
            // Unrolled plan: a wide sheet with ruled lines and curled ends.
            ctx.fillStyle = '#f0e6c8'; ctx.fillRect(-7, -4, 14, 8);
            ctx.fillStyle = '#6b4a2a'; ctx.fillRect(-8, -4, 1, 8); ctx.fillRect(7, -4, 1, 8);
            ctx.fillStyle = '#3a2c1c';
            ctx.fillRect(-5, -2, 10, 1); ctx.fillRect(-5, 0, 8, 1); ctx.fillRect(-5, 2, 6, 1);
        }
        ctx.restore();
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
        if (swing > 0.9) {
            ctx.fillStyle = '#fff3a3';
            ctx.fillRect(bx + sideSign * 1 - 1, y - 5, 2, 2);
        }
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
        ctx.strokeStyle = '#9feaff';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(bx, by, r, 0, Math.PI * 2);
        ctx.stroke();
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
    _paintImpostorStamp(ctx, { provider, statusColor, signature, accent }) {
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
        ctx.fillStyle = IMPOSTOR_OUTLINE;
        ctx.fillRect(-3, IMPOSTOR_TOP - 5, 6, 6);
        ctx.fillStyle = statusColor;
        ctx.fillRect(-2, IMPOSTOR_TOP - 4, 4, 4);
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
            const key = `impostor-low-zoom|${args.provider}|${args.trim}|${args.signature.key}|${args.accent}|${args.statusColor}`;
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
            const key = `impostor-budget|${args.provider}|${args.trim}|${args.signature.key}|${args.accent}|${args.statusColor}`;
            this._drawOverlayStamp(ctx, key, IMPOSTOR_BOX.left, IMPOSTOR_BOX.top, IMPOSTOR_BOX.width, IMPOSTOR_BOX.height, paint);
        } else {
            paint(ctx);
        }
        ctx.restore();
    }

    _providerTrimColor(agent = this.agent) {
        const identity = getModelVisualIdentity(agent?.model, agent?.effort, agent?.provider);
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
        const dx = screenX - snapBodyPx(this.x, moving, zoom, this._placeDpr || 1);
        const dy = screenY - snapBodyPx(this.y - this._currentBridgeLift(), moving, zoom, this._placeDpr || 1);
        return dx > box.left - HIT_PAD && dx < box.right + HIT_PAD
            && dy > box.top - HIT_PAD && dy < Math.max(box.bottom, 4) + HIT_PAD;
    }
}

function providerMoteColor(agent) {
    const provider = String(agent?.provider || '').toLowerCase();
    const identity = getModelVisualIdentity(agent?.model, agent?.effort, agent?.provider);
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
    const identity = getModelVisualIdentity(agent?.model, agent?.effort, agent?.provider);
    if (identity.family && FAMILIAR_MOTE_SHAPES[identity.family]) {
        return FAMILIAR_MOTE_SHAPES[identity.family];
    }
    return FAMILIAR_MOTE_SHAPES[String(agent?.provider || '').toLowerCase()] || 'dot';
}

// One provider-family mote glyph. All shapes are static geometry; the orbit
// itself already freezes under reduced motion.
function drawFamiliarMoteShape(ctx, shape, x, y, r) {
    const cx = Math.round(x);
    const cy = Math.round(y);
    const rr = Math.max(2, Math.round(r));
    ctx.beginPath();
    switch (shape) {
        case 'rune':
            ctx.moveTo(cx, cy - rr);
            ctx.lineTo(cx + Math.round(rr * 0.7), cy);
            ctx.lineTo(cx, cy + rr);
            ctx.lineTo(cx - Math.round(rr * 0.7), cy);
            ctx.closePath();
            ctx.fill();
            return;
        case 'chip':
            ctx.fillRect(cx - Math.round(rr * 0.8), cy - Math.round(rr * 0.8), Math.round(rr * 1.6), Math.round(rr * 1.6));
            return;
        case 'orb':
            ctx.strokeStyle = ctx.fillStyle;
            ctx.lineWidth = 1.2;
            ctx.arc(cx, cy, Math.max(1.5, rr - 1), 0, Math.PI * 2);
            ctx.stroke();
            return;
        case 'crescent':
            ctx.arc(cx, cy, rr, Math.PI * 0.25, Math.PI * 1.75);
            ctx.arc(cx + Math.round(rr * 0.4), cy, Math.max(1, Math.round(rr * 0.75)), Math.PI * 1.75, Math.PI * 0.25, true);
            ctx.closePath();
            ctx.fill();
            return;
        case 'arrow':
            ctx.moveTo(cx, cy - rr);
            ctx.lineTo(cx + Math.round(rr * 0.8), cy + Math.round(rr * 0.7));
            ctx.lineTo(cx - Math.round(rr * 0.8), cy + Math.round(rr * 0.7));
            ctx.closePath();
            ctx.fill();
            return;
        case 'star':
            ctx.fillRect(cx - 1, cy - rr, 2, rr * 2);
            ctx.fillRect(cx - rr, cy - 1, rr * 2, 2);
            return;
        case 'hex':
            ctx.moveTo(cx, cy - rr);
            ctx.lineTo(cx - Math.round(rr * 0.87), cy - Math.round(rr * 0.5));
            ctx.lineTo(cx - Math.round(rr * 0.87), cy + Math.round(rr * 0.5));
            ctx.lineTo(cx, cy + rr);
            ctx.lineTo(cx + Math.round(rr * 0.87), cy + Math.round(rr * 0.5));
            ctx.lineTo(cx + Math.round(rr * 0.87), cy - Math.round(rr * 0.5));
            ctx.closePath();
            ctx.fill();
            return;
        default:
            ctx.arc(cx, cy, rr, 0, Math.PI * 2);
            ctx.fill();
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

    for (const entry of entries) {
        const { orbitX, orbitY, radius, color, shape } = entry;
        const alpha = Math.min(1, 0.58 * lightBoost * selectedBoost);

        ctx.globalAlpha = alpha;
        ctx.fillStyle = parentSprite._rgba?.(color, 0.30) || color;
        ctx.beginPath();
        ctx.arc(orbitX, orbitY, radius + 3, 0, Math.PI * 2);
        ctx.fill();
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
