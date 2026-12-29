import { tileKey as formatTileKey } from './TileKey.js';
import { ART_RAMPS } from '../../config/artPalette.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { moodBehaviorMultiplier } from '../../domain/value-objects/AgentMood.js';
import { BUILDING_DEFS, normalizeBuildingType } from '../../config/buildings.js';
import { dirFromVelocity, WALK_FRAMES, IDLE_FRAMES, DIRECTIONS } from './SpriteSheet.js';
import { RITUAL_GESTURE_PERIOD_MS, ritualPhaseOffset, workStripGroup } from './RitualConductor.js';
import { pulseAlpha } from './PulsePolicy.js';
import { DISTRESS_LIMITED, WORK_STRIP_GROUPS } from './AgentDrawPhases.js';
import { tileToWorld, worldToTile } from './Projection.js';
import { resolveUpdateRouteBuilding } from './MovementRouting.js';
import { routePersonalityFor, ROUTE_PERSONALITIES } from './Pathfinder.js';
import { bridgeCrossingTiles, bridgeLaneShift } from './MovementSteering.js';
import { AgentAction, TravelGait, VERIFIED_CELEBRATION_MS, isPlanMode, resolveAgentAction, resolveTravelGait } from './ActionVocabulary.js';
import { isWaitingOnCrew } from '../../domain/services/StatusResolver.js';
import { isYourMove } from '../../domain/services/SignalLedger.js';
import { departedTableau } from './AgentGpuOverlayRenderer.js';
import { REF_DT_MS, SPEED_RUNGS, speedRungIndex } from './MotionClock.js';
import { DRINK_FRAME_BY_STEP, SEAT_FACING_DIR, tankardSipStep } from './RestSeats.js';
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

// One road set per terrain, shared by all sprites. Retain insertion rank
// across bins: equidistant roads must pick the same leg as the Set scan.
const roadIndexes = new WeakMap();
const ROAD_CELL = 4;

function nearestRoad(roads, origin, maxRadius, toward = null, pathfinder = null) {
    const x = Number(origin?.tileX), y = Number(origin?.tileY);
    if (!roads?.size || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    let index = roadIndexes.get(roads);
    if (index?.size !== roads.size) {
        const cells = new Map();
        let rank = 0;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const key of roads) {
            const comma = key.indexOf(',');
            if (comma < 0) continue;
            const tileX = Number(key.slice(0, comma)), tileY = Number(key.slice(comma + 1));
            if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) continue;
            const cx = Math.floor(tileX / ROAD_CELL), cy = Math.floor(tileY / ROAD_CELL);
            minX = Math.min(minX, cx);
            minY = Math.min(minY, cy);
            maxX = Math.max(maxX, cx);
            maxY = Math.max(maxY, cy);
            const cell = cx * 65536 + cy;
            let bucket = cells.get(cell);
            if (!bucket) cells.set(cell, bucket = []);
            bucket.push({ tileX, tileY, rank: rank++ });
        }
        index = { cells, size: roads.size, minX, minY, maxX, maxY };
        roadIndexes.set(roads, index);
    }
    const tx = Number(toward?.tileX), ty = Number(toward?.tileY);
    const dirX = Number.isFinite(tx) ? tx - x : 0;
    const dirY = Number.isFinite(ty) ? ty - y : 0;
    let best = null;
    let bestDist = Infinity;
    const x0 = Math.max(index.minX, Math.floor((x - maxRadius) / ROAD_CELL));
    const y0 = Math.max(index.minY, Math.floor((y - maxRadius) / ROAD_CELL));
    const x1 = Math.min(index.maxX, Math.floor((x + maxRadius) / ROAD_CELL));
    const y1 = Math.min(index.maxY, Math.floor((y + maxRadius) / ROAD_CELL));
    for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
            const bucket = index.cells.get(cx * 65536 + cy);
            if (!bucket) continue;
            for (const tile of bucket) {
                const dx = tile.tileX - x, dy = tile.tileY - y;
                if (dirX * dx + dirY * dy < 0) continue;
                const dist = Math.hypot(dx, dy);
                if (dist > maxRadius || dist > bestDist || (dist === bestDist && tile.rank >= best.rank)) continue;
                if (pathfinder && !pathfinder.isWalkable(tile.tileX, tile.tileY)) continue;
                best = tile;
                bestDist = dist;
            }
        }
    }
    return best && { tileX: best.tileX, tileY: best.tileY };
}

const WALK_PIXELS_PER_FRAME = 4.5;

// W8.7 — the authored run cycle (actionStrip group `run`, six frames, two
// strides) covers twice the walk's ground per frame, so at the top rung a
// runner turns its frame every 6 refreshes (10 fps) instead of the walk's 3:
// longer strides, calmer legs. Every rung divides it (V7 lattice).
export const RUN_STRIP_GROUP = TravelGait.RUN;
const RUN_PIXELS_PER_FRAME = 9;

// A strip the asset budget refuses (or is still decoding) is demanded again
// only after this long per model: every demand re-ranks the profile pins, and
// a crowd of one model asked on every frame. A resident strip is found by a
// demand-free peek, so one that lands mid-cooldown shows on the next frame.
const STRIP_REFUSAL_COOLDOWN_MS = 1500;
const STRIP_PEEK = Object.freeze({ request: false, companions: false });
const STRIP_DEMAND = Object.freeze({ companions: false });
const stripRefusals = new WeakMap(); // assets -> Map(sprite id -> { until, generation })

export function demandActionStrip(assets, spriteId, options = STRIP_DEMAND) {
    if (!spriteId || !assets?.getActionStrip) return null;
    let refusals = stripRefusals.get(assets);
    const refused = refusals?.get(spriteId);
    // A suspension moves the load generation: the resumed World asks at once.
    if (refused && refused.generation === assets._loadGeneration && performance.now() < refused.until
        && !assets.getActionStrip(spriteId, STRIP_PEEK)) return null;
    const strip = assets.getActionStrip(spriteId, options) || null;
    if (strip) {
        if (refused) refusals.delete(spriteId);
        return strip;
    }
    if (!refusals) stripRefusals.set(assets, refusals = new Map());
    const until = performance.now() + STRIP_REFUSAL_COOLDOWN_MS;
    if (refused) {
        refused.until = until;
        refused.generation = assets._loadGeneration;
    } else refusals.set(spriteId, { until, generation: assets._loadGeneration });
    return null;
}

// A selected or action-needed body outranks the strips that refused it.
export function clearActionStripRefusal(assets, spriteId) {
    stripRefusals.get(assets)?.delete(spriteId);
}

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

// 7.1 / 7.2 — the two occupancy places outside any building. The allocator
// picks the seat (nearest free) or the queue slot (wait rank); the queue keeps
// the Command route type so a status route to Command never re-picks it.
const REST_PLACE = Object.freeze({ type: 'rest-seat', restSeats: true, visitTiles: Object.freeze([]) });

// AG-6 — the held distress poses (`_distressPose`). An errored villager
// stands with its back to the operator (DIR_N, the one column no resting
// body ever holds). A rate-limited one sits the limit out on the ground,
// facing the camera side (SE/SW): the sit strip's seat line lands
// GROUND_SIT_SEAT_DY texels below its foot point, legs forward; a profile
// without a sit strip holds its eye-shut idle cell GROUND_SIT_FALLBACK_DROP
// texels lower, clipped at the ground. Static steps.
export const DISTRESS_ERRORED = 'errored';
export const GROUND_SIT_SEAT_DY = 1;

// VQ-11 — the armoured sheets (Luna, Sol and their .b) sit on a bench strip
// whose greaves show the shins hanging below the ground line; their ground
// sit clips at the seat line, on the ground, as a bench clips at its seat.
// Robes hide the shins, so the robed sheets keep their whole strip.
const GROUND_SIT_CLIPPED = new Set([
    'agent.codex.gpt56luna', 'agent.codex.gpt56luna.b', 'agent.codex.gpt56sol', 'agent.codex.gpt56sol.b', 'agent.codex.gpt56sol.c',
]);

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

// V7 — travel speed rung per state (indices into SPEED_RUNGS): WORKING keeps
// the top rung (M27), WAITING and the other awake states walk at 1.125, IDLE
// at 0.75, and a scenic stroll at 0.5625.
const RUNG_STROLL = 0;
const RUNG_IDLE = 1;
const RUNG_WAITING = 3;
const RUNG_WORKING = 4;
export const IDLE_FRAME_TICK_MS = 500;
const FIDGET_COOLDOWN_MIN_MS = 4000;
const FIDGET_COOLDOWN_RANGE_MS = 5000;
const FOOTFALL_FRAMES = new Set([0, Math.floor(WALK_FRAMES / 2)]);

// 2.2 — full ping-pong action strip cadence (`medium` band, per-agent seeded
// phase) and fallback beat step. Reduced motion holds the group's static row.
const ACTION_BEAT_MS = 600;
const ACTION_STRIP_STEP_MS = Object.freeze({
    read: 420,
    think: 440,
    plan: 440,
    talk: 360,
    celebrate: 320,
});

// Linger over the text, then sweep the leaf and settle. These are the four
// authored read rows. Only the hold lengths change, with no second book.
const READING_BEATS = [0, 1, 1, 2, 3, 3, 3, 2, 1];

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
const DOZE_CADENCE_MIN_MS = 1800;
const DOZE_CADENCE_RANGE_MS = 801;
const WAIT_HOLD_MIN_MS = 3000;
const WAIT_HOLD_RANGE_MS = 2001;
const WAIT_BECKON_FRAME_MS = 220;

// 1-column head-glance pairs strictly within STRIP_FACINGS (SE<->E, W<->SW).
const PETITIONER_GLANCE_NEIGHBOR = Object.freeze({ 1: 2, 2: 1, 6: 7, 7: 6 });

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
    [AgentAction.TALK]: 'talk',
    [AgentAction.CELEBRATE]: 'celebrate',
});

// W3-D — a still worker's return when a real tool fires: one beat at a run.
const STILL_WORK_RUN_BOOST_MS = 900;

// A place's identity beyond its role, for places that name a target tile (a
// squall shelter): `_syncRestPlace` re-picks when it changes.
function placeKeyOf(place) {
    if (!place || typeof place !== 'object') return null;
    if (typeof place.key === 'string' && place.key) return place.key;
    const target = place.target;
    if (!target || !Number.isFinite(Number(target.tileX)) || !Number.isFinite(Number(target.tileY))) {
        return place.role && place.building?.type ? `${place.role}:${place.building.type}` : null;
    }
    return `${place.role || 'place'}:${place.building?.type || ''}:${Number(target.tileX)},${Number(target.tileY)}`;
}

function tileKeyOf(tile) {
    return tile && Number.isFinite(Number(tile.tileX)) && Number.isFinite(Number(tile.tileY))
        ? formatTileKey(Number(tile.tileX), Number(tile.tileY)) : null;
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

export const AgentMotionController = {
    // V7 — route beside the chat partner and remember the partner's tile: the
    // approach re-routes only when the partner reaches another tile, never
    // per frame, so its target and path hold still while it walks.
    _routeToChatPartner() {
        const partner = this.chatPartner;
        const partnerTile = worldToTile(partner.x, partner.y);
        this._chatPartnerTileX = Math.round(partnerTile.tileX);
        this._chatPartnerTileY = Math.round(partnerTile.tileY);
        // A lateral 25 px offset can snap to the partner's own tile beside
        // a wall. Try both shoulders, including the two cobbles along the
        // isometric axes, within the conversation radius.
        const side = this.x < partner.x ? -1 : 1;
        let chatTargetX = partner.x + side * 25;
        let chatTargetY = partner.y;
        let best = Infinity;
        for (const [dx, dy] of [[33, 0], [30, 15], [30, -15], [-33, 0], [-30, 15], [-30, -15]]) {
            const x = partner.x + side * dx;
            const y = partner.y + dy;
            if (!this._isScreenPointWalkable(x, y)) continue;
            const cost = this.chatPositionCost?.(this, partner, x, y) ?? 0;
            if (cost >= best) continue;
            best = cost;
            chatTargetX = x;
            chatTargetY = y;
            if (!cost) break;
        }
        const targetTile = this._screenToTile(chatTargetX, chatTargetY);
        this._assignTarget(chatTargetX, chatTargetY, targetTile.tileX, targetTile.tileY);
        this._chatApproachRoute = true;
    },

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

        // A seated listener kept its reservation through endChat().
        if (this._seatedSeat() && this._lastReservationId && this._restPlaceForState() === REST_PLACE) {
            this._renewVisitReservation();
            this.waitTimer = 1;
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
        if (!visitTarget) return;
        if (this._routeToVisitTarget(building, intent, visitTarget, { previousSlotId })) return;
        if (this._recoverBlockedTarget({ building, intent, seed, failedTarget: visitTarget })) return;

        this.behavior.transition('blocked', 'no-route');
        this.waitTimer = 90;
    },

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
    },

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
            if (intent) this._adoptIntentWithoutRetarget(intent, true);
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
    },

    // 7.1 / 7.2 — the place this status waits at, or null: IDLE and a finished
    // lead waiting for your next prompt rest on a seat, WAITING_ON_USER stands in the Command queue. W4.3 / W4.4 / W4.8 —
    // a living-crowd leg of the current status (a stroll, an errand, a
    // wind-down stop) is a place too: `{ role, building }`. A long wait on
    // subagents rests on a seat as IDLE does (_waitsForPint).
    _restPlaceForState() {
        const status = this.agent?.status;
        if (status === AgentStatus.WAITING_ON_USER) return QUEUE_PLACE;
        if (this._waitsForPint(Date.now())) return REST_PLACE;
        const leg = this._crowd.status === status ? this._crowd.place : null;
        if (leg) return leg;
        if (status === AgentStatus.IDLE || isYourMove(this.agent)) return REST_PLACE;
        return null;
    },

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
        if (!target && place === REST_PLACE) {
            // A packed town has no spare seat or standing tile. Hold here
            // and let the normal seat refresh pick up the next vacancy.
            this.moving = false;
            this.waypoints = [];
            this.visitRole = 'rest';
            this._restSeat = null;
            this._lastTargetTile = this._screenToTile(this.x, this.y);
            this._standRefreshAt = Date.now() + STAND_REFRESH_MS;
            this.waitTimer = 1;
            return true;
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
    },

    _placeTarget(place, refreshTick = null) {
        const building = place.building || place;
        const allocated = this.allocateVisitTile({
            agent: this.agent,
            sprite: this,
            building,
            role: place.role || null,
            routineCap: place.routineCap ?? null,
            dayHour: this._dayHour(),
            restAt: this._restAtFor(place),
            refreshTick,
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
                line: !!allocated.line,
                overflow: !!allocated.overflow,
                seat: allocated.seat || null,
                restBuilding: allocated.restBuilding || null,
            },
        };
    },

    // AG-2 (Q1) — a lead waiting on its own subagents, and a finished session
    // winding down at the Tavern, rest at the Tavern only: its seats, then
    // standing room there, never Command's steps or the pier. An idle
    // villager takes the nearest free seat anywhere.
    _restAtFor(place) {
        if (place !== REST_PLACE) return null;
        if (this._subagentWait?.pint === true) return 'tavern';
        const crowd = this._crowd;
        return crowd?.phase === 'winddown-stop' && crowd.place === REST_PLACE ? 'tavern' : null;
    },

    // Holding its place: arrived at a seat or queue slot and standing there.
    _holdsRestPlace() {
        return Boolean(this.visitRole) && !this.moving && this.waitTimer > 0;
    },

    // The seat this villager sits on right now (arrived, not walking), else
    // null. An overflow stander holds a place but no seat.
    _seatedSeat() {
        const seat = this._restSeat;
        if (!seat || this.visitRole !== 'rest' || this.moving || departedTableau(this)) return null;
        const world = tileToWorld(seat.tileX, seat.tileY);
        return Math.abs(world.x - this.x) < 1 && Math.abs(world.y - (this._drawBaseY ?? this.y)) < 1 ? seat : null;
    },

    // AG-6 / VQ-11 — world Y of the ground sitter's last drawn body row, or
    // null for the whole strip: the lowered fallback clips at the ground; an
    // armoured sheet's sit strip clips at its seat line.
    _groundSitClipLine(pose, drawY) {
        if (pose?.group !== 'sit') return drawY + 2;
        return GROUND_SIT_CLIPPED.has(this._spriteIdentity?.spriteId) ? drawY + GROUND_SIT_SEAT_DY : null;
    },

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
    },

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
        if (this.visitRole === 'rest' && !this._restSeat && this.allocateVisitTile && now >= (this._standRefreshAt || 0)) {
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
        const target = this._placeTarget(QUEUE_PLACE, Math.floor(now / QUEUE_REFRESH_MS));
        if (!target) return;
        const current = this._lastTargetTile;
        if (current && current.tileX === target.tileX && current.tileY === target.tileY) return;
        this._lastPathTileKey = null;
        this._routeToVisitTarget(QUEUE_PLACE, null, target);
    },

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
    },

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
    },

    // Trigger the 3 s head-drop recoil on a rejected push (latched mid-walk).
    triggerPushRecoil(now = Date.now()) {
        if (departedTableau(this)) return;
        if (this.moving || this.isArrivalPending()) {
            this._pendingPushRecoil = { expiresAt: now + MID_WALK_LATCH_MAX_MS };
            return;
        }
        this._pushRecoilUntil = Math.max(this._pushRecoilUntil || 0, now + PUSH_RECOIL_MS);
    },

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
    },

    _pushRecoilDrop(now = Date.now()) {
        if (!(this._pushRecoilUntil > now) || departedTableau(this)) return 0;
        if (this.motionScale <= 0) return PUSH_RECOIL_DROP_PX;
        const remaining = this._pushRecoilUntil - now;
        if (remaining > 600) return PUSH_RECOIL_DROP_PX;
        if (remaining > 300) return Math.max(1, PUSH_RECOIL_DROP_PX - 1);
        return 1;
    },

    // D7 — a nearby squadmate's verified win (`SquadNotice`): a body holding
    // a seat or a queue place faces the world point until `until`, then
    // turns back to the facing it had. Facing makes no claim of its own.
    noticeSquadmate(point, until) {
        if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y) || !Number.isFinite(until)) return;
        const restore = this._squadGlance?.restore ?? null;
        this._squadGlance = { x: point.x, y: point.y, until, restore };
    },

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
    },

    // W4.9 — the local hour (fractional) of the atmosphere clock, or the
    // wall clock without a renderer.
    _dayHour() {
        const hour = Number(this.getDayHour?.());
        if (Number.isFinite(hour)) return hour;
        const now = new Date();
        return now.getHours() + now.getMinutes() / 60;
    },

    // W4.3 / W4.4 / W4.8 — the living crowd (CrowdRoutine). An IDLE villager
    // alternates its seat with a scenic stroll; a WORKING agent between
    // intents runs a short errand; a COMPLETED one winds down at the quay or
    // the Tavern, then waits inside the gate, but not while its next move is
    // yours (it keeps its seat). Each leg is a place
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
    },

    _waitsForPint(now) {
        const completed = this.agent?.status === AgentStatus.COMPLETED;
        this._subagentWait = advanceSubagentWait(this._subagentWait, this.agent, now, {
            hasLiveSubagents: completed && this.hasLiveSubagents?.(this.agent.id) === true,
        });
        return this._subagentWait?.pint === true;
    },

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
        crowd.shelterRetryAt = 0;
    },

    _beginCrowdLeg(place, phase, now) {
        const crowd = this._crowd;
        crowd.phase = phase;
        crowd.place = place;
        crowd.legStartedAt = now;
        crowd.arrivedAt = null;
    },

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
            if (now < crowd.shelterRetryAt) return;
            const targetKey = `${shelter.building}:${shelter.target?.tileX},${shelter.target?.tileY}`;
            if (crowd.phase !== 'shelter') {
                // Only covered positions are eligible, never the building's
                // ordinary work/lawn slots. The allocator shares these across doors.
                const shelterBuilding = { type: shelter.building, visitTiles: shelter.tiles };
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
        crowd.shelterRetryAt = 0;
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
    },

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
    },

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
    },

    _endStillWork() {
        this._stillWorkPose = null;
        this._stillWorkStation = null;
        this._stillWorkTarget = null;
        this._stillWorkRefusedKey = null;
    },

    // Whether this body's current leg is urgent enough to run: the one-beat
    // return from a think to a real tool, or a squall shelter run.
    _urgentRunDue(now = Date.now()) {
        if (departedTableau(this) || this.chatPartner) return false;
        if (this.agent?.status === AgentStatus.WORKING && (this._stillWorkRunBoostUntil || 0) > now) return true;
        const crowd = this._crowd;
        return crowd?.place?.gait === 'run' && crowd.status === (this.agent?.status || null);
    },

    // The sky's precipitation is frozen (falling snow, never rain): its own
    // flag, else the month of `_weatherDate` (GroundState), else settled snow
    // on the props when the sky carries no flag and no date is known.
    _weatherFrozen(weather = this._weather) {
        if (!weather) return false;
        const date = this._weatherDate ?? null;
        if (precipitationFrozenFor(weather, { date })) return true;
        if (typeof weather.frozen === 'boolean' || date !== null) return false;
        return (Number(this.getSnowBucket?.()) || 0) > 0;
    },

    _endErrand(now) {
        const crowd = this._crowd;
        crowd.place = null;
        crowd.arrivedAt = null;
        crowd.cooldownUntil = now + errandCooldownMs(this.agent.id, crowd.cycle++);
    },

    // Last building → the quay or the Tavern → a brief rest → inside the gate,
    // where it waits for removal. Subagents return to their parent instead.
    _advanceWindDown(now) {
        const crowd = this._crowd;
        // Your next prompt can be hours away: a lead that waits for it sits
        // still, and only a settled one heads for the gate.
        if (isYourMove(this.agent)) {
            crowd.phase = null;
            crowd.place = null;
            return;
        }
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
    },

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
        if (role === 'shelter') {
            crowd.phase = 'sit';
            crowd.shelterKey = null;
            crowd.sitSince = null;
            crowd.shelterRetryAt = now + PLACE_RETRY_MS;
        } else if (role === 'stroll') {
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
    },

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
    },

    _routeStateFor(building, intent) {
        if (intent) return 'traveling';
        return building.type?.startsWith('ambient:') ? 'wandering' : 'roaming';
    },

    _routeReasonFor(building, intent) {
        if (intent?.reason) return intent.reason;
        if (building.type?.startsWith('ambient:')) return 'scenic';
        return this.agent.status === AgentStatus.IDLE ? 'ambient' : 'status';
    },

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
    },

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
    },

    _recoverBlockedTarget({ building, intent, seed, failedTarget }) {
        const baseReason = this._routeReasonFor(building, intent);
        const alternateCandidates = this._alternateVisitCandidates(building, failedTarget);
        if (alternateCandidates.length > 0) {
            const alternateTarget = this._visitTileForBuilding(building, seed + 101, intent, alternateCandidates);
            if (!alternateTarget) return true; // The allocator has scheduled a capacity retry.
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
    },

    _deferBlockedIntent(intent, retryDelayMs = 5500) {
        if (!intent?.id) return;
        this._blockedIntentId = intent.id;
        this._blockedIntentRetryAfter = Date.now() + retryDelayMs;
    },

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
    },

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
    },

    _nearestTileInSet(tileSet, origin, maxRadius = 9) {
        return nearestRoad(tileSet, origin, maxRadius);
    },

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
    },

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
    },

    _buildingFacingPoint(building) {
        const finite = (value) => Number.isFinite(Number(value));
        const raw = building?.facingPoint;
        if (raw && finite(raw.x ?? raw.tileX) && finite(raw.y ?? raw.tileY)) {
            return { x: Number(raw.x ?? raw.tileX), y: Number(raw.y ?? raw.tileY) };
        }
        const centre = buildingCentreTile(building);
        return centre ? { x: centre.tileX, y: centre.tileY } : null;
    },

    _recordBlockedRecovery(reason, building, target) {
        this._lastBlockedRecovery = {
            reason,
            building: building?.type || null,
            targetTile: target ? { tileX: target.tileX, tileY: target.tileY } : null,
            at: Date.now(),
        };
    },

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
    },

    _fallbackBuildingForState() {
        const preferred = this.agent.status === AgentStatus.WORKING
            ? this._targetBuildingTypeForState()
            : this._ambientBuildingTypeForState();
        return this._buildingForType(preferred) || BUILDING_DEFS[0];
    },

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
    },

    _lastKnownRevisitWeight() {
        const age = Number(this.agent.activityAgeMs);
        if (!Number.isFinite(age)) return 5;
        if (age <= 30000) return 35;
        if (age <= 90000) return 15;
        return 5;
    },

    _ambientSequenceChoice(seed) {
        for (let offset = 0; offset < AMBIENT_BUILDING_SEQUENCE.length; offset++) {
            const candidate = AMBIENT_BUILDING_SEQUENCE[(seed + offset) % AMBIENT_BUILDING_SEQUENCE.length];
            if (this._recentBuildingCount(candidate) < 2) return candidate;
        }
        return AMBIENT_BUILDING_SEQUENCE[seed % AMBIENT_BUILDING_SEQUENCE.length];
    },

    _recentBuildingCount(type) {
        return this.behavior.recentCount(type);
    },

    _ambientDestination(intent = null) {
        if (intent || this.agent.status !== AgentStatus.IDLE || !this.getAmbientDestination) return null;
        if ((this._targetCycle % 3) !== 1) return null;
        return this.getAmbientDestination({
            agent: this.agent,
            sprite: this,
            recentBuildings: this.behavior.recentBuildings,
            cycle: this._targetCycle,
        });
    },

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
                line: !!allocated.line,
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
        if (this.allocateVisitTile) {
            // The allocator owns capacity. Hold here until the next retry or a new intent.
            this._releaseVisitReservation();
            this._lastBuildingType = building.type;
            this._lastIntentId = intent?.id || null;
            this._lastTargetTile = null;
            this._lastPathTileKey = null;
            this._targetReachable = false;
            this.moving = false;
            this.waypoints = [];
            this.targetX = this.x;
            this.targetY = this.y;
            this.waitTimer = 60 + seed % 30;
            this.behavior.transition('blocked', 'capacity');
            return null;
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
    },

    _buildingForType(type) {
        const normalized = normalizeBuildingType(type);
        if (!normalized) return null;
        return this.getBuilding?.(normalized)
            || BUILDING_DEFS.find((b) => b.type === normalized)
            || null;
    },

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
    },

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
    },

    _cloneIntentItinerary(itinerary) {
        if (!itinerary) return null;
        return {
            ...itinerary,
            route: Array.isArray(itinerary.route) ? [...itinerary.route] : [],
        };
    },

    _adoptIntentWithoutRetarget(intent, allocated = false) {
        if (!intent?.id) return;
        if (!allocated && this.allocateVisitTile && intent.building === this._lastBuildingType) {
            const building = this._buildingForType(intent.building);
            if (building) {
                const target = this._visitTileForBuilding(building, 0, intent);
                if (!target) return;
                if (target.tileX !== this._lastTargetTile?.tileX || target.tileY !== this._lastTargetTile?.tileY) {
                    this._routeToVisitTarget(building, intent, target);
                    return;
                }
            }
        }
        this._lastIntentId = intent.id;
        this._rememberRouteIntent(intent);
        this.behavior.acceptIntent?.(intent, {
            building: this._lastBuildingType,
            reason: intent.reason || 'same-building-intent',
            targetTile: this._lastTargetTile,
            phase: intent.phase,
            interruptible: intent.interruptible,
        });
    },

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
    },

    _releaseVisitReservation() {
        // endChat releases the approacher's route. A seated recipient never
        // left its place and still owns it when ordinary activity resumes.
        if (this.chatting && this._seatedSeat() && this._restPlaceForState() === REST_PLACE) return;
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
    },

    _renewVisitReservation() {
        if (!this._lastReservationId || !this.agent?.id || !this.renewVisitReservation) return;
        const now = Date.now();
        if (now - this._lastReservationRenewedAt < 5000) return;
        if (this.renewVisitReservation(this.agent.id, this._lastReservationId)) {
            this._lastReservationRenewedAt = now;
            return;
        }
        this._lastReservationRenewedAt = now;
        if (this._lastVisitMeta?.line && !this.chatPartner && !this.leaving) {
            this._lastPathTileKey = null;
            this.waitTimer = 0;
            this._pickTarget();
            return;
        }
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
    },

    _assignTarget(targetScreenX, targetScreenY, targetTileX, targetTileY, viaWaypoints = null) {
        this._driftFailures = 0;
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
        // Cuts never play intermediate waypoints. The reachability check
        // uses the same directed surface graph as a fully animated walk.
        const instant = this.motionScale <= 0 && this.pathfinder.instantTarget?.(fromTile, finalTarget);
        const tilePath = instant ? [instant] : this._findStitchedPath(fromTile, finalTarget, viaWaypoints);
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
    },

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
    },

    // BR-3 / BR-5 — the crossing tiles of this body's bridge map, built once
    // per map (the renderer builds the map once per terrain).
    _crossingTiles() {
        if (!this._crossingTileMap || this._crossingTilesFor !== this.bridgeTiles) {
            this._crossingTilesFor = this.bridgeTiles;
            this._crossingTileMap = bridgeCrossingTiles(this.bridgeTiles);
        }
        return this._crossingTileMap;
    },

    // BR-5 — the body stands on a bridge deck or landing tile: no chat and no
    // stop-and-look starts there.
    standsOnCrossing() {
        const crossings = this._crossingTiles();
        if (!crossings.size) return false;
        const tile = worldToTile(this.x, this.y);
        return crossings.has(`${Math.round(tile.tileX)},${Math.round(tile.tileY)}`);
    },

    // Gate apron behind the village gatehouse wall: excluded from chat matching
    // and chat start so arrivals walk clear into open plaza before pairing.
    standsOnGateApron() {
        if (!Number.isFinite(this.x) || !Number.isFinite(this.y)) return false;
        const tile = worldToTile(this.x, this.y);
        return tile.tileY >= 36.5 && Math.abs(tile.tileX - VILLAGE_GATE.tileX) <= 2.5;
    },

    // The fan place (7.4) this body's route ends on, when the renderer re-aimed
    // the route's last point there; else null.
    _routeEndFanPlace() {
        const fan = this._fanTarget;
        if (!fan) return null;
        const end = this.waypoints?.length ? this.waypoints[this.waypoints.length - 1] : { x: this.targetX, y: this.targetY };
        return end && end.x === fan.x && end.y === fan.y ? fan : null;
    },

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
    },

    _pathOptions(fromTile, toTile) {
        const distance = Math.hypot(
            Number(toTile?.tileX) - Number(fromTile?.tileX),
            Number(toTile?.tileY) - Number(fromTile?.tileY),
        );
        const routing = this.getRoutingContext?.();
        const routeVersion = routing?.routeVersion;
        const standingTiles = routing?.standingTiles;
        const standingVersion = routing?.standingVersion || '';
        if (Number.isFinite(distance) && distance <= LOCAL_DIRECT_PATH_TILE_DISTANCE) {
            return standingTiles?.size || routeVersion != null ? { standingTiles, standingVersion, routeVersion } : null;
        }
        const roadTiles = this.getRoadTiles?.();
        const bridgeTiles = this.bridgeTiles;
        const laneTiles = routing?.laneTiles;
        if (!roadTiles?.size && !bridgeTiles?.size && !laneTiles?.size && !standingTiles?.size) {
            return routeVersion != null ? { routeVersion } : null;
        }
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
            routeVersion,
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
    },

    _findNearestRoadTile(fromTile, towardTile, maxRadius = 6) {
        return nearestRoad(this.getRoadTiles?.(), fromTile, maxRadius, towardTile, this.pathfinder);
    },

    _isScreenPointWalkable(x, y) {
        if (this.isPointWalkable) return this.isPointWalkable(x, y);
        if (!this.pathfinder) return true;
        const tile = this._screenToTile(x, y);
        return this.pathfinder.isWalkable(Math.round(tile.tileX), Math.round(tile.tileY))
            && !inVillageMasonry(tile.tileX, tile.tileY);
    },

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
    },

    _screenToTile(x, y) {
        return worldToTile(x, y);
    },

    _snapToNearestWalkable(maxRadius = 8) {
        if (!this.pathfinder || typeof this.pathfinder.nearestWalkable !== 'function') return false;
        const tile = this._screenToTile(this.x, this.y);
        const tileX = Math.round(tile.tileX);
        const tileY = Math.round(tile.tileY);
        if (this.pathfinder.isWalkable(tileX, tileY)) return false;

        const nearest = this.pathfinder.nearestWalkable(tileX, tileY, maxRadius, tile.surfaceId);
        if (!nearest) return false;

        const screen = tileToWorld(nearest);
        this.x = screen.x;
        this.y = screen.y;
        this.targetX = screen.x;
        this.targetY = screen.y;
        this.waypoints = [];
        this._lastPathTileKey = null;
        return true;
    },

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
    },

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
    },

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
    },

    // 7.4 — the trailing walker of a same-course pair (marked by the
    // renderer's local avoidance with its leader's gait) keeps a loose file
    // one rung below the slower of itself and that leader.
    _followRung(rung) {
        if (!this._followGap) return rung;
        const leaderRung = typeof this._followGap === 'number' ? speedRungIndex(this._followGap) : rung;
        return Math.max(0, Math.min(rung, leaderRung) - 1);
    },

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
    },

/** Mood remains primary: tired/distressed drag, anxious/proud quicken. */
    _moodGaitMultiplier() {
        return moodBehaviorMultiplier(this.agent?.mood, 'walkPace');
    },

    // #40 — true when the agent is in an error/limit incident and storming the
    // Pharos. Errored/rate-limited agents already route to the watchtower (see
    // `_ambientBuildingTypeForState`); this drives the distinct distressed gait
    // and the recovery relief beat.
    _isStorming() {
        const status = this.agent?.status;
        return status === AgentStatus.ERRORED || status === AgentStatus.RATE_LIMITED;
    },

    // AG-6 — the one facing a distress pose holds, else null. The ground
    // sitter faces SE or SW (its sit strip's columns), on its building's side.
    _distressFacing() {
        const pose = this._distressPose();
        if (pose === DISTRESS_ERRORED) return DIR_N;
        if (pose !== DISTRESS_LIMITED) return null;
        const bearing = this._workBearing;
        const side = bearing == null ? (this._idlePhaseFrames & 1 ? 1 : -1) : Math.cos(bearing);
        return side >= 0 ? DIR_SE : DIR_SW;
    },

    // AG-5 — a lead waiting on its subagents at its rest place stands up
    // while one of its children is observed waiting on the operator or
    // errored: returns that child's sprite, else null. Never inferred from
    // the wait itself; the renderer reads the child's own status.
    _risenForChild() {
        if (this.visitRole !== 'rest' || this.moving || this.chatting || this._subagentWait?.pint !== true) return null;
        return this.getBlockedChild?.(this.agent?.id) || null;
    },

/** Destination/current building when over visit capacity, else null. */
    _congestedBuilding() {
        const type = this._lastBuildingType
            || this.agent?.targetBuildingType
            || this.agent?.lastKnownBuildingType
            || null;
        if (!type) return null;
        const building = this._buildingForType(type);
        return building?.isCongested?.() ? building : null;
    },

    _currentMotionIntent() {
        const activeIntent = this._activeVisitIntent();
        if (activeIntent?.id && activeIntent.id === this._lastIntentId) return activeIntent;
        return this._lastIntentSnapshot;
    },

    _intentDwellMultiplier(intent) {
        if (!intent) return 1;
        const sourceProfile = INTENT_SOURCE_MOTION[intent.source] || INTENT_SOURCE_MOTION.tool;
        const phaseProfile = PHASE_MOTION[intent.phase] || null;
        return (sourceProfile.dwell || 1) * (phaseProfile?.dwell || 1);
    },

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
    },

    _clamp(value, min, max) {
        return Math.max(min, Math.min(max, value));
    },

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
    },

    setTeamPlazaPreference(enabled) {
        this.teamPlazaPreference = !!enabled;
    },

    setFamilyPlazaPreference(tileX, tileY) {
        // route to AgentBehaviorState (30 s TTL).
        this.behavior?.setFamilyPlazaPreference?.(tileX, tileY);
    },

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
    },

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
    },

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
    },

    retargetVisit() {
        if (this.chatting || this.chatPartner || this.isArrivalPending()) return false;
        // 7.1 / 7.2 — a seated villager or a petitioner in line keeps its place.
        if (this._holdsRestPlace()) return false;
        this._releaseVisitReservation();
        this._lastPathTileKey = null;
        this.waitTimer = 0;
        this._pickTarget();
        return true;
    },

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
    },

    // VB-4 — a body that arrived while nothing was drawn (a hidden tab, a
    // sleeping laptop) is not replayed through the gate: it picks its place
    // and stands there now, as a reduced-motion body cuts to its route's end.
    settleAtDestination() {
        this.setArrivalState('visible');
        this._lastPathTileKey = null;
        this.waitTimer = 0;
        this._pickTarget();
        if (this.moving) this._cutToRouteEnd(REF_DT_MS, null);
    },

    hasReachedTarget(tolerance = 6) {
        return Math.hypot(this.targetX - this.x, this.targetY - this.y) <= tolerance;
    },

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
                this.chatting = false;
                this._releaseVisitReservation?.();
                this.moving = false;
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
            const seat = this._seatedSeat();
            if (seat) {
                this._renewVisitReservation();
                this._setFacingGoal(SEAT_FACING_DIR[seat.facing]);
            } else this._faceChatPartner();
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
            // Two senders may already occupy the same tile when a message
            // arrives. Finish the approach before locking both bodies there.
            const clearingPartner = this._chatApproachRoute && this.moving && Math.abs(cpDx) < 25 && cpDist < CHAT_START_PX;
            if (!clearingPartner && (fanPlace ? !this.moving && cpDist < CHAT_FAN_REACH_PX : cpDist < CHAT_START_PX)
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
                    if (!partner._seatedSeat?.()) partner._setFacingGoal(dirFromVelocity(-cpDx, -cpDy));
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
        if (!this.leaving && !this.chatPartner) this._advanceCrowdRoutine(Date.now());
        // The slow allocator can advance a file while this sprite is still
        // walking or dwelling. Consume its reservation before the next step.
        if (!this.leaving && this._lineAdvance) {
            const advance = this._lineAdvance;
            this._lineAdvance = null;
            if (!this.chatPartner && !this._straightWalk && !this._restPlaceForState()
                && this._lastBuildingType === advance.buildingType) {
                this._lastPathTileKey = null;
                this.waitTimer = 0;
                this._pickTarget();
            }
        }
        // Reroute immediately when status or fresh tool changes the intended
        // building. A status that waits at a place (7.1 seat, 7.2 queue) owns
        // its route through _syncRestPlace instead. A straight gate walk
        // finishes first (walkStraightToTile).
        if (!this.leaving && !this.chatPartner && !this._straightWalk && !this._restPlaceForState()) {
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
        if (this.leaving && !this.moving) return;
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
                if (this.motionScale <= 0 && !this.chatPartner && !this._lastVisitMeta?.line
                    && ARRIVED_BEHAVIOR_STATES.has(this.behavior.state)) {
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
            const partial = dist > remaining && !sliverToStop;
            const nextX = partial ? this.x + (dx / dist) * remaining : this.targetX;
            const nextY = partial ? this.y + (dy / dist) * remaining : this.targetY;
            // Validate short final steps too. A failed or throttled reroute
            // leaves the walker planted on its last legal point.
            if (!this._straightWalk && this.pathfinder
                && !this._isScreenSegmentWalkable(this.x, this.y, nextX, nextY)
                && this._isScreenPointWalkable(this.x, this.y)) {
                // At a bridge mouth a sideways crowd correction can leave
                // the next stride grazing the bank. Slide along the legal
                // edge before asking the grid for a fresh route.
                if (partial && this._isScreenPointWalkable(this.targetX, this.targetY)) {
                    const tile = this._screenToTile(this.x, this.y);
                    const dest = this._screenToTile(this.targetX, this.targetY);
                    for (const axis of ['tileX', 'tileY']) {
                        const delta = dest[axis] - tile[axis];
                        if (Math.abs(delta) < 0.01) continue;
                        const end = tileToWorld({ ...tile, [axis]: dest[axis] });
                        const scale = Math.min(1, remaining / Math.hypot(end.x - this.x, end.y - this.y));
                        const x = this.x + (end.x - this.x) * scale;
                        const y = this.y + (end.y - this.y) * scale;
                        if (!this._isScreenSegmentWalkable(this.x, this.y, x, y)) continue;
                        headingX = x - this.x;
                        headingY = y - this.y;
                        this.x = x;
                        this.y = y;
                        travelled += Math.hypot(headingX, headingY);
                        remaining = 0;
                        break;
                    }
                    if (!remaining) break;
                }
                if (!reroutedThisUpdate && this._rerouteAroundBlockedStep()) {
                    reroutedThisUpdate = true;
                    continue;
                }
                break;
            }
            if (partial) {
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
    },

    // Short reroute when lateral steering drift puts the next step onto
    // unwalkable ground or water (e.g. pond tile 17,21 north of central bridge).
    _rerouteAroundBlockedStep() {
        if (!this.pathfinder || typeof this.pathfinder.findPath !== 'function') return false;
        const now = Date.now();
        if (this._lastDriftRerouteAt != null && now - this._lastDriftRerouteAt < 180) return false;
        const dest = this.waypoints?.length ? this.waypoints[this.waypoints.length - 1] : { x: this.targetX, y: this.targetY };
        if (!dest || !Number.isFinite(dest.x) || !Number.isFinite(dest.y)) return false;
        const fromTile = this._screenToTile(this.x, this.y);
        const destTile = this._screenToTile(dest.x, dest.y);
        this._lastDriftRerouteAt = now;
        const tilePath = this.pathfinder.findPath(fromTile, destTile, this.bridgeTiles, this._pathOptions(fromTile, destTile));
        if (!tilePath?.length) {
            this._driftFailures = (this._driftFailures || 0) + 1;
            if (this._driftFailures < 3) return false;
            this._driftFailures = 0;
            this.behavior.recordBlocked({
                reason: 'blocked-step', building: this._lastBuildingType,
                intent: this._lastIntentSnapshot, targetTile: destTile, fromTile,
            });
            this.waypoints = [];
            this.moving = false;
            this.targetX = this.x;
            this.targetY = this.y;
            this._lastPathTileKey = null;
            if (!this.leaving) {
                this._deferBlockedIntent(this._lastIntentSnapshot);
                this._releaseVisitReservation();
                this._pickTarget();
            }
            return false;
        }
        this._driftFailures = 0;
        this.waypoints = tilePath.map((t) => ({ ...tileToWorld(t) }));
        if (this._isScreenPointWalkable(dest.x, dest.y)) {
            this.waypoints[this.waypoints.length - 1] = { x: dest.x, y: dest.y };
        }
        this._keepBridgeLanes(tilePath, fromTile);
        this.targetX = this.waypoints[0].x;
        this.targetY = this.waypoints[0].y;
        return true;
    },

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
    },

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
        if (!this.leaving && !wasStraightWalk && !this.chatPartner && !this.visitRole && this.agent?.status === AgentStatus.WORKING && this.agent?.currentTool) {
            this.onArrive?.(this);
        }
    },

    // True when the body plants at its current target: the route's last
    // point, or a sharp corner (see sharpCourseChange). `dx`, `dy` is the
    // course onto the target.
    _stopsAtTarget(dx, dy) {
        const next = this.waypoints?.[1];
        if (!next) return true;
        return sharpCourseChange(dx, dy, next.x - this.targetX, next.y - this.targetY);
    },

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
    },

    // #42 — resolve the terrain class under the sprite's current world position
    // and map it to the matching footfall particle preset. No callback (or an
    // unwalkable deep-water class) yields the default dirt-dust 'footstep'.
    _footfallPresetForSurface() {
        if (!this.getTileType) return 'footstep';
        const { tileX, tileY } = worldToTile(this.x, this.y);
        const surface = this.getTileType(tileX, tileY);
        if (surface !== 'shallow' && this.getSnowBucket?.() > 0) return 'snow';
        switch (surface) {
            case 'cobble': return 'cobbleScuff';
            case 'grass': return 'grassMote';
            case 'shallow': return 'shallowSplash';
            default: return 'footstep';
        }
    },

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
        this._preStepFrame = this.frame;
        this._preStepDistance = this._strideDistance;
        this._preStepPhase = this._stridePhase;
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
            const preset = this._footfallPresetForSurface();
            particleSystem.spawn(preset, this.x + footSide, this._visualAnchorY() + 3, 1, {
                ...(preset === 'snow' ? {
                    tag: 'snow-scuff', colors: ART_RAMPS.snow, direction: 'up', gravity: true,
                    size: [1, 2], life: [8, 14], speed: [0.25, 0.55], spread: [1, 2],
                } : null),
                sortY: this._depthSortY ?? this.y,
            });
        }
    },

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
    },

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
    },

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
    },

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
    },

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
    },

    // Chat facing is literal: partners face each other along the true
    // bearing (work facing never applies).
    _faceChatPartner() {
        if (!this.chatPartner) return;
        this._setFacingGoal(dirFromVelocity(this.chatPartner.x - this.x, this.chatPartner.y - this.y));
    },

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
    },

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
    },

    // 7.3 — authored direction indices for the strip currently due (or pending
    // ritual), or null when the body has no restricted strip facing. Honors
    // each strip group's manifest `directions` (e.g. celebrate on claude.opus
    // omits 'e', claude.sonnet omits 'se') and falls back to STRIP_FACINGS when
    // the strip asset is not yet loaded.
    _authoredStripFacings() {
        let group = null;
        const active = this.actionStripGroup();
        if (active === 'sit' || active === 'drink' || active === 'doze') return null;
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
        const strip = demandActionStrip(this.assets, spriteId);
        const groupMeta = strip?.meta?.groups?.[group];
        if (groupMeta) {
            if (!Array.isArray(groupMeta.directions) || groupMeta.directions.length === 0) return null;
            const indices = groupMeta.directions
                .map((key) => DIRECTIONS.indexOf(key))
                .filter((idx) => idx >= 0);
            return indices.length ? indices : null;
        }
        if (group === 'wait' || WORK_STRIP_GROUPS.has(group) || group === 'celebrate' || group === 'think' || group === 'plan') {
            return STRIP_FACINGS;
        }
        if (group === 'errored') return [DIR_N];
        return null;
    },

    _wantsStripFacing() {
        return Boolean(this._authoredStripFacings());
    },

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
    },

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
    },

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
    },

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
    },

    _glanceAllowed(dir) {
        if (FACING_FRONT_RANK[dir] === 0) return false;
        const allowed = this._authoredStripFacings();
        if (allowed && !allowed.includes(dir)) return false;
        const bearing = this._workBearing;
        return bearing == null || angleOffDirection(dir, bearing) <= Math.PI / 2 + 1e-9;
    },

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
    },

    _currentVisitTileEntry(building) {
        if (!building || !Array.isArray(building.visitTiles) || !this._lastTargetTile) return null;
        const tx = Math.round(this._lastTargetTile.tileX);
        const ty = Math.round(this._lastTargetTile.tileY);
        for (const entry of building.visitTiles) {
            if (!entry) continue;
            if (Math.round(Number(entry.tileX)) === tx && Math.round(Number(entry.tileY)) === ty) return entry;
        }
        return null;
    },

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
    },

    // 2.4 — seeded fidget stream (xorshift on the id-derived seed). Repeatable
    // per agent, allocation-free, and never consulted for mood or rank.
    _fidgetRandom() {
        let seed = this._fidgetSeed;
        seed ^= seed << 13; seed >>>= 0;
        seed ^= seed >>> 17;
        seed ^= seed << 5; seed >>>= 0;
        this._fidgetSeed = seed || 1;
        return this._fidgetSeed / 4294967296;
    },

    // Pulse band: `intrinsic` (slow). The band only detunes when a discrete
    // fidget may recur; reduced motion exits before allocating cadence state.
    _nextFidgetCooldownMs() {
        const bandScale = pulseAlpha('intrinsic', this.statusAnim, this.motionScale, 0.9, 1.1);
        const moodScale = moodBehaviorMultiplier(this.agent?.mood, 'fidgetInterval');
        const base = FIDGET_COOLDOWN_MIN_MS + this._fidgetRandom() * FIDGET_COOLDOWN_RANGE_MS;
        return base * this._modelBehavior.fidgetInterval * moodScale * bandScale;
    },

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
            this._stopLookCooldownMs = 18000 + this._fidgetRandom() * 12000;
        }
        this._stopLookCooldownMs -= dt;
        if (this._stopLookCooldownMs <= 0) {
            // BR-5 — a look due on a bridge deck or landing is skipped, not
            // saved for the far landing, so looks never bunch at a deck's ends.
            if (this.standsOnCrossing()) {
                this._stopLookCooldownMs = 18000 + this._fidgetRandom() * 12000;
                return false;
            }
            // V7 — the stroller stops on a contact frame before it looks.
            this._beginStopBeat();
            const nearest = this._nearestLandmarkBuilding();
            if (nearest) this._faceBuilding(nearest);
            this._stopLookActiveMs = 1000 + this._fidgetRandom() * 1000;
            this._stopLookCooldownMs = 18000 + this._fidgetRandom() * 12000;
            return true;
        }
        return false;
    },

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
    },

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
    },

    _settleIdle() {
        this._stopBeatMs = 0;
        this.walkFrame = 0;
        // 3.1 — resume idle on the agent's seeded phase so agents arriving
        // together do not re-synchronize their breathing.
        this.frameTimer = this._idlePhaseTimerMs;
        this.frame = this._idlePhaseFrames;
        this.animState = 'idle';
    },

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
    },

    // W3-D — the deterministic motion clock (ms) body gestures read: an
    // explicit `_motionTimeMs` pin (a capture or a test), else the renderer's
    // shared motion clock, else 0. Never the wall clock, so a Canvas capture
    // or a sim scrub repeats every gesture exactly.
    _motionNowMs() {
        const pinned = this._motionTimeMs;
        if (pinned !== null && pinned !== undefined && Number.isFinite(Number(pinned))) return Number(pinned);
        const elapsed = Number(this._motionClock?.elapsedMs);
        return Number.isFinite(elapsed) ? elapsed : 0;
    },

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
    },

    // The loaded strip when this profile ships a `run` group, else null: a
    // profile without one walks byte-identically at every rung.
    _runStrip(spriteId = this._spriteIdentity?.spriteId) {
        const strip = demandActionStrip(this.assets, spriteId);
        return strip?.image && strip.meta?.groups?.[RUN_STRIP_GROUP] ? strip : null;
    },

    // W8.7 — the gait for this stride (`resolveTravelGait`): a run needs the
    // top rung, an urgent trip and this profile's `run` strip. The strip is
    // asked for last, so a body that would walk anyway never demands one.
    _runGaitDue() {
        if (this._gaitSpeed !== SPEED_RUNGS[SPEED_RUNGS.length - 1] || departedTableau(this)) return false;
        // W3-D — an urgent routine leg (a squall shelter run, a think's
        // one-beat return to a real tool) runs as an urgent trip does: on the
        // top rung, with this profile's run strip.
        const eligible = this._urgentRunDue() || resolveTravelGait({
            status: this.agent?.status,
            chatApproach: Boolean(this.chatPartner),
            errand: Boolean(this._crowd?.place),
            topRung: true,
            hasRunStrip: true,
        }) === TravelGait.RUN;
        return eligible && Boolean(this._runStrip());
    },

    // Current action vocabulary including any mid-walk verified win latched
    // until arrival.
    _resolveAction(now = Date.now()) {
        if (this._celebrationUntil > now && !departedTableau(this) && !this.chatting) {
            return AgentAction.CELEBRATE;
        }
        return resolveAgentAction(this.agent, { chatting: this.chatting, now });
    },

    // Which authored group the current truth asks for. The wait row wins for
    // action-needed villagers (2.3); a verified celebration preempts active
    // work strips (including Harbor's 30 s tinker); arrived WORKING villagers
    // resolve their tool-class work strip for the whole tool call (preferring
    // `gaze` at Portal and `read` at Archive); reading and thinking keep their
    // groups.
    actionStripGroup() {
        // 7.1 — a villager on its seat sits; AG-5 — a lead risen for its
        // blocked child stands on the plain body.
        if (this._seatedSeat()) {
            if (this._risenForChild()) return null;
            if (!this.chatting && this.nightPhase === true && this.agent?.status === AgentStatus.IDLE) return 'doze';
            return 'sit';
        }
        // AG-6 — the rate-limited body sits on the ground (held sit row);
        // the errored one turns its back (held north-only `errored` row,
        // falling back to the plain north body when absent or while turning).
        const distress = this._distressPose();
        if (distress) return distress === DISTRESS_LIMITED ? 'sit' : 'errored';
        if (this.agent?.status === AgentStatus.WAITING_ON_USER) return 'wait';
        const action = this._resolveAction();
        if (action === AgentAction.CELEBRATE) return 'celebrate';
        const planning = isPlanMode(this.agent) || this.behavior?.planMode === true;
        // W3-D — two minutes into a think the still worker settles: it holds
        // the thinking (or plan) row's still frame at its station.
        if (this._stillWorkSettled()) return planning ? 'plan' : 'think';
        const building = this._lastBuildingType
            || this.agent?.targetBuildingType
            || this.agent?.lastKnownBuildingType
            || null;
        const admitted = this._admittedWorkStripGroup();
        if (admitted) return building === 'archive' && admitted === 'gaze' ? 'read' : admitted;
        if (planning && action === AgentAction.THINK) return 'plan';
        const sustained = this._sustainedWorkStripGroup(building);
        if (sustained) return sustained;
        return ACTION_STRIP_GROUPS[action] || null;
    },

    // W3-D — Long Think settled ('sit-work', from 120 s of silence): the still
    // worker stands at its station and holds one still thinking frame. Pacing
    // ('pace-work') walks its two tiles at the gentlest stroll instead.
    _stillWorkSettled() {
        return this._stillWorkPose === 'sit-work' && !this.moving
            && this.agent?.status === AgentStatus.WORKING && !departedTableau(this);
    },

    _admittedWorkStripGroup() {
        const ritual = this._toolRitual;
        if (!ritual || !WORK_STRIP_GROUPS.has(ritual.stripGroup)) return null;
        if (ritual.agentId && ritual.agentId !== this.agent?.id) return null;
        return ritual.phase === 'playing' || ritual.phase === 'fading' ? ritual.stripGroup : null;
    },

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
    },

    // True when the strip's `group` has a cell for this facing.
    _stripAuthors(meta, group) {
        const groupMeta = meta?.groups?.[group];
        if (!groupMeta) return false;
        const directions = groupMeta.directions;
        return !Array.isArray(directions) || directions.includes(DIRECTIONS[this.direction]);
    },

    _actionStripFrame(meta, group, now = Date.now()) {
        // The Tavern drink: the hold row at rest, the sip frames on the
        // patron's seeded sip clock (the procedural tankard's own clock).
        // A sip is ambience, not evidence of work, so a stale observation
        // (a long wait on subagents is resident) keeps drinking.
        if (group === 'drink') {
            const step = tankardSipStep(this.agent?.id, now, this.motionScale > 0);
            return step < 0 ? 'hold' : DRINK_FRAME_BY_STEP[step];
        }
        // Static band for reduced motion, a stale observation (C1), or the held errored pose (AG-6).
        if (this.motionScale <= 0 || this.observation?.state === 'stale' || group === 'errored') return 'hold';
        // W3-D — a settled still worker holds the think/plan row's still frame.
        if ((group === 'think' || group === 'plan') && this._stillWorkSettled()) return 'hold';
        const rows = meta?.groups?.[group]?.rows;
        const first = Number(rows?.[0]);
        const span = Number(rows?.[1]) - first + 1;
        if (!Number.isInteger(first) || !(span > 1)) return 'hold';
        // Seated night-time nap gently cycles the settled nodded rows (1..2)
        // on a seeded 1.8-2.6 s slow cadence (hold on reduced motion / stale).
        if (group === 'doze') {
            if (span < 3) return 'hold';
            const seed = Math.abs(this._hash(`${this.agent?.id ?? ''}:doze`));
            const stepMs = DOZE_CADENCE_MIN_MS + (seed % DOZE_CADENCE_RANGE_MS);
            const cycleMs = stepMs * 2;
            const offset = (seed >>> 3) % cycleMs;
            return 1 + Math.floor((((now + offset) % cycleMs) + cycleMs) % cycleMs / stepMs);
        }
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
        const desk = group === 'read' && span === 4 && this._lastVisitMeta?.queueGroup === 'archive-desk';
        const cycleLen = desk ? READING_BEATS.length : span > 2 ? (span - 1) * 2 : span;
        const baseStepMs = ACTION_STRIP_STEP_MS[group] || ACTION_BEAT_MS;
        const spread = ritualPhaseOffset(`${this.agent?.id ?? ''}:${group}:cadence`, 91) - 45;
        const stepMs = Math.max(260, baseStepMs + spread);
        const periodMs = cycleLen * stepMs;
        const offset = ritualPhaseOffset(`${this.agent?.id ?? ''}:${group}`, periodMs);
        const pos = Math.floor((((now + offset) % periodMs) + periodMs) % periodMs / stepMs);
        if (desk) return READING_BEATS[pos];
        return pos < span ? pos : cycleLen - pos;
    },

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
            const offset = ritualPhaseOffset(ritual.agentId, period, now);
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
        // Fit whole swings into each smith's seeded burst. Finish on the
        // low recovery frame before lifting the billet to inspect it, then
        // start overhead again. Admitted strikes use the conductor above.
        if (group === 'strike' && span === 6 && this._lastBuildingType === 'forge') {
            const swings = Math.round(burstMs / period);
            return Math.floor(cyclePhase * swings * span / burstMs) % span;
        }
        const offset = ritualPhaseOffset(this.agent?.id, period);
        const clock = (((now + offset) % period) + period) % period;
        const step = Math.floor((clock / period) * span);
        return (contact + step) % span;
    },
};
