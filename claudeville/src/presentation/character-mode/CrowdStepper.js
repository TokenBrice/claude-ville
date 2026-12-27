import { MAP_SIZE, TILE_WIDTH, TILE_HEIGHT } from '../../config/constants.js';
import { inVillageMasonry, PORTAL_SPAWN_TILE, VILLAGE_GATE } from '../../config/townPlan.js';
import { waypointFloorAt } from './WorldAgentSprite.js';
import { createWalkClearance } from './WalkClearance.js';
import { bridgeCrossingTiles, bridgeLaneOffsetFor, laneAxisForBridgeOrientation } from './MovementSteering.js';
import { BridgeTrafficController } from './BridgeTrafficController.js';
import { DIRECTIONS } from './SpriteSheet.js';
import {
    POSE_CLEARANCE_PX, POSE_OCCLUSION_COST, poseOverlapCost, REST_SEAT_BUILDING_TYPE, standsOnFixture,
} from './VisitTileAllocator.js';
import {
    DENSE_CROWD_AGENTS,
    ORCA_AGENT_RADIUS,
    ORCA_BRIDGE_PASS_RADIUS,
    ORCA_SWING_RADIUS,
    ORCA_TAU,
    ORCA_TAU_OBST,
    ORCA_Y_SCALE,
    computePreferredVelocity,
    isAgentPlanted,
    isOpposingTwoWayBridgePair,
    solveOrcaVelocity,
    stepCrowdOrca, sharesAvoidancePlane,
} from './CrowdOrca.js';
import { supportHeight } from './SurfaceProjection.js';
import { tileToWorld, worldToTile, worldTileX, worldTileY } from './Projection.js';
import { summarizeCrowdClusterEntries } from './CrowdClusters.js';

// A roster Map that tracks structural mutations (set/delete/clear) in O(1)
// with zero read/iteration overhead so spatial gate bins invalidate even on
// same-size replacements between crowd steps.
class TrackedRosterMap extends Map {
    constructor(entries) {
        super(entries);
        this.revision = 0;
    }

    set(key, value) {
        this.revision++;
        return super.set(key, value);
    }

    delete(key) {
        const deleted = super.delete(key);
        if (deleted) this.revision++;
        return deleted;
    }

    clear() {
        if (this.size > 0) this.revision++;
        return super.clear();
    }
}

export function createTrackedRosterMap(entries) {
    return new TrackedRosterMap(entries);
}

// A held step was already animated by AgentMotionController this frame.
function undoHeldStride(sprite) {
    if (!(sprite._stepLength > 0) || sprite._preStepFrame == null) return;
    sprite.frame = sprite.walkFrame = sprite._preStepFrame;
    sprite._strideDistance = sprite._preStepDistance;
    sprite._stridePhase = sprite._preStepPhase;
    sprite._stepLength = 0;
    sprite._stridePhaseStale = true;
}

const LANE_STEERING = Object.freeze({
    correctionPx: 0.55,
    denseCorrectionPx: 0.42,
    arrivalDistancePx: 18,
    minimumCorrectionPx: 0.18,
    avenueOffsetPx: 4.4,
    dirtOffsetPx: 3.4,
    plazaOffsetPx: 2.2,
    // A landmark deck (not planks or docks) is walkable on its centre column
    // only; its hint's `laneOffsetPx` (scenery.js BRIDGE_HINTS) sets the two
    // files from the measured clear deck (the central bridge: 8 px, both
    // files on the planks between the rails). This is the fallback for a
    // hint without one.
    bridgeOffsetPx: 10,
});
const PAIR_BUCKET_DEFAULT_PX = 40;
// W5-C — final slot-entry fan (`_fanArrivals`, trimmed to 10 px approach).
// Walkers use 2D ORCA (`CrowdOrca.js`) for continuous avoidance; only the last
// 10 px of slot entry fans around an already-occupied standing slot.
const PERFORMING_FAN = Object.freeze({
    radiusXPx: 16,
    radiusYPx: 8,
    overlapXPx: 14,
    overlapYPx: 8,
    stackPx: 3,
    minApproachPx: 1,
    approachPx: 10,
});
// Ring places after the anchor in units of the radii: beside it (east and
// west, the stable hash mirroring the set), in front, behind, then the four
// corners. Every place clears the anchor's body box and its neighbours'.
const FAN_RING_PLACES = Object.freeze([[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]);
// A seated (7.1 'rest') or queued (7.2 'queue') villager holds an exact
// authored point; the fan never moves or re-aims it.
const FAN_EXEMPT_ROLES = new Set(['rest', 'queue']);

function fanOverlapCost(a, b, surfaces) {
    const dx = a.x - b.x;
    if (Math.abs(dx) >= POSE_CLEARANCE_PX) return 0;
    let dy = a.y - b.y;
    if (surfaces) {
        dy -= supportHeight(worldTileX(a.x, a.y), worldTileY(a.x, a.y), surfaces, a.surfaceId) ?? 0;
        dy += supportHeight(worldTileX(b.x, b.y), worldTileY(b.x, b.y), surfaces, b.surfaceId) ?? 0;
    }
    return poseOverlapCost(dx, dy);
}

// Standing bodies and claimed stops of one `_fanArrivals` pass, in columns as
// wide as the pose clearance: any body that can cost a place lies in the
// place's own column or a neighbouring one. Each body's support height is read
// once, and the columns keep no sprite after `clear`.
const FAN_COLUMNS = Math.ceil(MAP_SIZE * TILE_WIDTH / POSE_CLEARANCE_PX) + 2;
const fanColumn = x => Math.max(0, Math.min(FAN_COLUMNS - 1,
    Math.floor((Number.isFinite(x) ? x : 0) / POSE_CLEARANCE_PX) + (FAN_COLUMNS >> 1)));
const fanSupport = (body, surfaces) => (surfaces
    ? supportHeight(worldTileX(body.x, body.y), worldTileY(body.x, body.y), surfaces, body.surfaceId) ?? 0
    : 0);

class FanColumns {
    heads = new Int32Array(FAN_COLUMNS).fill(-1);
    next = new Int32Array(64);
    x = new Float64Array(64);
    y = new Float64Array(64);
    support = new Float64Array(64);
    bodies = [];
    count = 0;

    clear() {
        this.heads.fill(-1);
        this.bodies.length = 0;
        this.count = 0;
        return this;
    }

    add(body, surfaces) {
        const i = this.count++;
        if (i === this.next.length) {
            for (const key of ['next', 'x', 'y', 'support']) {
                const grown = new this[key].constructor(i * 2);
                grown.set(this[key]);
                this[key] = grown;
            }
        }
        const column = fanColumn(body.x);
        this.x[i] = body.x;
        this.y[i] = body.y;
        this.support[i] = fanSupport(body, surfaces);
        this.bodies[i] = body;
        this.next[i] = this.heads[column];
        this.heads[column] = i;
    }

    // The first body added that a stop would land inside, else null.
    bodyAt(x, y, self) {
        let first = this.count;
        const last = Math.min(FAN_COLUMNS - 1, fanColumn(x) + 1);
        for (let column = Math.max(0, fanColumn(x) - 1); column <= last; column++) {
            for (let i = this.heads[column]; i >= 0; i = this.next[i]) {
                if (i < first && this.bodies[i] !== self
                    && Math.abs(this.x[i] - x) < PERFORMING_FAN.overlapXPx
                    && Math.abs(this.y[i] - y) < PERFORMING_FAN.overlapYPx) first = i;
            }
        }
        return first < this.count ? this.bodies[first] : null;
    }

    // The worst pose cost a body puts on a place, plus the body box when
    // `boxes`. Stops counting once the cost reaches `limit`.
    costAt(place, self, surfaces, limit, boxes = false) {
        const { x, y } = place;
        const height = fanSupport(place, surfaces);
        let cost = 0;
        const last = Math.min(FAN_COLUMNS - 1, fanColumn(x) + 1);
        for (let column = Math.max(0, fanColumn(x) - 1); column <= last; column++) {
            for (let i = this.heads[column]; i >= 0; i = this.next[i]) {
                const dx = x - this.x[i];
                if (Math.abs(dx) >= POSE_CLEARANCE_PX || this.bodies[i] === self) continue;
                const dy = y - this.y[i];
                if (boxes && Math.abs(dx) < PERFORMING_FAN.overlapXPx && Math.abs(dy) < PERFORMING_FAN.overlapYPx) {
                    cost = Math.max(cost, Math.hypot(dx, dy) < PERFORMING_FAN.stackPx ? Infinity : 1000);
                }
                cost = Math.max(cost, poseOverlapCost(dx, dy - height + this.support[i]));
                if (cost >= limit) return cost;
            }
        }
        return cost;
    }
}

// 7.4 — sessions that arrive together enter the village gate in two
// parallel files: each waits hidden until a lane's entry point has no body
// within GATE_ENTRY_GAP_PX, so a restart that lands dozens of sessions in one
// frame walks in spaced, never as a stacked knot. Both lanes run straight
// through the arch along -tileY, from `outsideY` to `insideY`, symmetric on
// the arch's axis (tile column 19.0): both round to walkable column 19, stay
// clear of the masonry jambs (`archHalfWidth - reach = 0.42`) and clear the
// gate lantern fixture at (18, 37) on exit.
const GATE_ENTRY_GAP_PX = 24;
export const GATE_ENTRY_LANES = Object.freeze([
    Object.freeze({ tileX: 18.70, outsideY: 39.35, insideY: 36.6 }),
    Object.freeze({ tileX: 19.30, outsideY: 39.35, insideY: 36.6 }),
]);
// 7.4 — subagents emerging from the Portal Gate step out in two spaced files
// (mirroring GATE_ENTRY_LANES, 32 px apart, both walkable and fixture-free);
// Portal uses a tighter 16 px clearance so workers on its adjacent slots
// (4,34) and (6,34) (19.7 px from the lane entries) never starve the queue.
// A cold-load burst larger than PORTAL_COLD_SETTLE_LIMIT settles at its
// destinations instead of piling up at the Portal, and any queued entry that
// waits past PORTAL_QUEUE_MAX_WAIT_MS falls back to settleAtDestination.
export const PORTAL_COLD_SETTLE_LIMIT = 4;
const PORTAL_ENTRY_GAP_PX = 16;
const PORTAL_QUEUE_MAX_WAIT_MS = 4000;
const PORTAL_ENTRY_LANES = Object.freeze([
    Object.freeze({ tileX: 4.55, outsideY: 34.0, insideY: 35.0 }),
    Object.freeze({ tileX: 5.45, outsideY: 34.0, insideY: 35.0 }),
]);

const CROWD_CLUSTER_TILE_SIZE = 4;
const CROWD_CLUSTER_TOP_LIMIT = 12;

// 30 Hz solve floor for a busy village: from DENSE_CROWD_AGENTS bodies on, a
// walker with no body close by integrates its last solved velocity for one
// frame between solves, and still takes every stride, blocker and walkability
// check on that frame. Two walkers close about 2 scaled px in a held frame, so
// 16 px of clearance keeps them well apart until the next solve. A frame longer
// than 17 ms always solves everyone.
const SOLVE_HOLD_MAX_FRAME_MS = 17;
const SOLVE_HOLD_CLEAR_SQ = 16 * 16;

// The gatehouse mouth that holds the doors open, in tiles.
const GATE_DOOR_ZONE = Object.freeze({ minX: 17, maxX: 21, minY: 38, maxY: 39.5 });
const GATE_DOOR_BOX = Object.freeze({
    x0: (GATE_DOOR_ZONE.minX - GATE_DOOR_ZONE.maxY) * TILE_WIDTH / 2,
    x1: (GATE_DOOR_ZONE.maxX - GATE_DOOR_ZONE.minY) * TILE_WIDTH / 2,
    y0: (GATE_DOOR_ZONE.minX + GATE_DOOR_ZONE.minY) * TILE_HEIGHT / 2,
    y1: (GATE_DOOR_ZONE.maxX + GATE_DOOR_ZONE.maxY) * TILE_HEIGHT / 2,
});

function inGateDoorZone(x, y) {
    if (!(y >= GATE_DOOR_BOX.y0 && y <= GATE_DOOR_BOX.y1)) return false;
    const tileX = worldTileX(x, y);
    const tileY = worldTileY(x, y);
    return tileX >= GATE_DOOR_ZONE.minX && tileX <= GATE_DOOR_ZONE.maxX
        && tileY >= GATE_DOOR_ZONE.minY && tileY <= GATE_DOOR_ZONE.maxY;
}

// Broad phase for the stride, bridge and gate-door probes only. The ORCA solver
// builds its own context and solves the whole frame before integrating.
const BIN_PX = 40;
const BIN_COLUMNS = Math.ceil(MAP_SIZE * TILE_WIDTH / BIN_PX) + 2;
const BIN_ROWS = Math.ceil(MAP_SIZE * TILE_HEIGHT / BIN_PX) + 2;
const binX = x => Math.max(0, Math.min(BIN_COLUMNS - 1, Math.floor((Number.isFinite(x) ? x : 0) / BIN_PX) + (BIN_COLUMNS >> 1)));
const binY = y => Math.max(0, Math.min(BIN_ROWS - 1, Math.floor((Number.isFinite(y) ? y : 0) / BIN_PX) + 1));

class StrideBins {
    heads = new Int32Array(BIN_COLUMNS * BIN_ROWS);
    next = new Int32Array(0);
    hits = new Int32Array(0);

    build(agents) {
        this.heads.fill(-1);
        this.previous = null;
        this.maxRadius = ORCA_AGENT_RADIUS;
        if (this.next.length < agents.length) {
            this.next = new Int32Array(agents.length * 2);
            this.hits = new Int32Array(this.next.length);
        }
        for (let i = agents.length - 1; i >= 0; i--) {
            const a = agents[i];
            const cell = binY(a.y) * BIN_COLUMNS + binX(a.x);
            a.binCell = cell;
            a.binIndex = i;
            this.next[i] = this.heads[cell];
            this.heads[cell] = i;
            this.maxRadius = Math.max(this.maxRadius, a.radius);
        }
    }

    // The previous stride's final walkability clamp runs after strideSteer.
    // Re-bin its actual position before the next probe sees it.
    advance(desc) {
        const a = this.previous;
        this.previous = desc;
        if (!a) return;
        const cell = binY(a.y) * BIN_COLUMNS + binX(a.x);
        if (cell === a.binCell) return;
        const i = a.binIndex;
        let prev = this.heads[a.binCell];
        if (prev === i) this.heads[a.binCell] = this.next[i];
        else {
            while (prev >= 0 && this.next[prev] !== i) prev = this.next[prev];
            if (prev >= 0) this.next[prev] = this.next[i];
        }
        a.binCell = cell;
        this.next[i] = this.heads[cell];
        this.heads[cell] = i;
    }

    query(x, y, radius, endX = x, endY = y) {
        const x0 = binX(Math.min(x, endX) - radius);
        const x1 = binX(Math.max(x, endX) + radius);
        const y0 = binY(Math.min(y, endY) - radius / ORCA_Y_SCALE);
        const y1 = binY(Math.max(y, endY) + radius / ORCA_Y_SCALE);
        let count = 0;
        for (let row = y0; row <= y1; row++) {
            for (let col = x0; col <= x1; col++) {
                for (let i = this.heads[row * BIN_COLUMNS + col]; i >= 0; i = this.next[i]) {
                    this.hits[count++] = i;
                }
            }
        }
        return count;
    }
}

// Forward-progress cone (cos 45° ≈ 0.707; relaxed to cos 75° ≈ 0.259
// when a neighbor lies directly ahead within combined radius): ORCA
// peels cleanly around neighbors on walkable ground without orbiting
// waypoints, and yields cleanly on contact frames in narrow corridors
// when lateral bypass is unwalkable.
const MIN_FORWARD_DOT = 0.70710678;
const MAX_LATERAL_SIN = Math.sqrt(1 - MIN_FORWARD_DOT * MIN_FORWARD_DOT);
const MIN_CLOSE_FORWARD_DOT = 0.25881905;
const MAX_CLOSE_LATERAL_SIN = Math.sqrt(1 - MIN_CLOSE_FORWARD_DOT * MIN_CLOSE_FORWARD_DOT);
export function strideSteer(renderer, pools, desc, proposedX, proposedY) {
    const sprite = desc.sprite;
    if (!sprite) {
        pools.scratchSteer.x = proposedX;
        pools.scratchSteer.y = proposedY;
        return pools.scratchSteer;
    }
    if (sprite._stopLookActiveMs > 0) return null;
    if (typeof sprite.steeredPosition === 'function') {
        const blocker = renderer._findNarrowCorridorBlocker(desc, pools.agents, pools.activeCount, pools.scratchBlocker);
        const inWalkOut = (sprite._followYieldMs || 0) < 0 || sprite._steeringStallMs >= 1500;
        const onBridgeDeck = Boolean(desc.bridgeSpanId)
            && desc.bridgeZone === 'deck'
            && desc.bridgeDir !== 0;
        const onBridgeEntryLanding = Boolean(desc.bridgeSpanId)
            && desc.bridgeZone === 'landing'
            && desc.bridgeDir !== 0
            && desc.bridgeProgress < 0.5;
        const onBridgeExitLanding = Boolean(desc.bridgeSpanId)
            && desc.bridgeZone === 'landing'
            && desc.bridgeDir !== 0
            && desc.bridgeProgress >= 0.5;
        const onTwoWayDeck = onBridgeDeck && desc.bridgeMode === 'two-way';
        const onTwoWayEntryLanding = onBridgeEntryLanding && desc.bridgeMode === 'two-way';
        const onTwoWayBridge = onTwoWayDeck || onTwoWayEntryLanding;
        const onAnyBridgeCorridor = onBridgeDeck || onBridgeEntryLanding;
        let targetX = proposedX;
        let targetY = proposedY;
        let clampedCloseSide = 0;
        let stepFx = 0;
        let stepFy = 0;
        let stepLen = 0;
        if (desc.hasStep && desc.stepLength > 1e-6) {
            const stepDx = desc.origX - desc.x;
            const stepDy = desc.origY - desc.y;
            stepLen = Math.hypot(stepDx, stepDy);
            if (stepLen > 1e-6) {
                stepFx = stepDx / stepLen;
                stepFy = stepDy / stepLen;
            }
            const isFinalLeg = !(sprite.waypoints?.length > 1);
            const distToWp = Number.isFinite(desc.targetX) && Number.isFinite(desc.targetY)
                ? Math.hypot(desc.targetX - desc.x, desc.targetY - desc.y)
                : Infinity;
            // On the final step into a final destination (even one on
            // a bridge deck), preserve clean arrival before two-way
            // deck clamping can overshoot it.
            if (isFinalLeg && !blocker && distToWp <= Math.max(12, stepLen * 2.5)) {
                pools.scratchSteer.x = desc.origX;
                pools.scratchSteer.y = desc.origY;
                return pools.scratchSteer;
            }
            // Design C: on a two-way bridge deck (or entering its stair
            // mouth), constrain steps monotonically along the bridge
            // travel axis and keep each walker inside its own directional
            // lane half so ORCA can never induce a backward 4-frame limit
            // cycle or push a walker across the centerline into oncoming
            // traffic. Exiting walkers on the wide bank landing are left
            // unconstrained so they turn freely onto off-axis bank targets.
            if (onTwoWayBridge && stepLen > 1e-6) {
                const travelX = desc.bridgeDir * desc.bridgeTangentX;
                const travelY = desc.bridgeDir * desc.bridgeTangentY;
                const perpX = desc.bridgePerpX;
                const perpY = desc.bridgePerpY;
                const desiredCross = desc.bridgeDir * desc.bridgeLaneOffset;
                const maxCross = 12.5;
                const minLaneHalf = onTwoWayDeck ? 0.5 : -2.0;

                if (blocker && blocker.sameDirection) {
                    // Same-direction bridge queue: hold cleanly single-file
                    // without swerving into the opposing lane.
                    sprite._followGap = blocker.other.sprite?._gaitSpeed || true;
                    if (!inWalkOut && renderer._isSpritePositionWalkable(sprite, desc.x, desc.y)) {
                        desc.yieldHold = true;
                        desc.yieldKind = true;
                        pools.frameWalkClamps++;
                        return null;
                    }
                } else if (blocker && !blocker.sameDirection) {
                    // Opposing conflict on a two-way bridge (e.g. straddler):
                    // asymmetric right-of-way prevents mutual freeze while
                    // preserving ORCA's lateral peel component.
                    const hasPriority = renderer._hasBridgeRightOfWay(desc, blocker.other);
                    if (hasPriority) {
                        const pCrossStep = (proposedX - desc.x) * perpX + (proposedY - desc.y) * perpY;
                        const crossErr = desiredCross - desc.bridgeCrossOffset;
                        // A waiting walker at the mouth can push the exit
                        // stride off the deck and trigger repeated reroutes.
                        // Follow our lane until the landing is clear.
                        const blendedCross = onTwoWayDeck && blocker.other.bridgeZone === 'landing'
                            ? crossErr : pCrossStep * 0.65 + crossErr * 0.35;
                        const crossDelta = Math.max(-stepLen * 0.65, Math.min(stepLen * 0.65, blendedCross));
                        const alongDelta = Math.sqrt(Math.max(0.09, stepLen * stepLen - crossDelta * crossDelta));
                        const gx = desc.x + travelX * alongDelta + perpX * crossDelta;
                        const gy = desc.y + travelY * alongDelta + perpY * crossDelta;
                        const keptGuide = sprite.steeredPosition(gx, gy);
                        if (keptGuide && renderer._isSpritePositionWalkable(sprite, keptGuide.x, keptGuide.y)) {
                            pools.scratchSteer.x = keptGuide.x;
                            pools.scratchSteer.y = keptGuide.y;
                            return pools.scratchSteer;
                        }
                    } else if (!inWalkOut && renderer._isSpritePositionWalkable(sprite, desc.x, desc.y)) {
                        desc.yieldHold = true;
                        desc.yieldKind = 'knot';
                        pools.frameWalkClamps++;
                        return null;
                    }
                } else {
                    // Clear in own directional lane: enforce monotonic
                    // travel-axis progress and stay within own lane half.
                    const pDx = proposedX - desc.x;
                    const pDy = proposedY - desc.y;
                    const pAlong = pDx * travelX + pDy * travelY;
                    const pCrossStep = pDx * perpX + pDy * perpY;
                    const nextCross = desc.bridgeCrossOffset + pCrossStep;
                    const signedNextCross = nextCross * desc.bridgeDir;
                    const alignedApproach = stepFx * travelX + stepFy * travelY > 0.5;
                    const outsideLaneHalf = onTwoWayDeck
                        ? (signedNextCross < minLaneHalf || Math.abs(nextCross) > maxCross)
                        : (signedNextCross < minLaneHalf);
                    const slowAlong = onTwoWayDeck
                        ? (pAlong < stepLen * 0.45)
                        : (alignedApproach && pAlong < stepLen * 0.25);
                    if (slowAlong || outsideLaneHalf) {
                        const crossErr = desiredCross - desc.bridgeCrossOffset;
                        const crossDelta = Math.max(-stepLen * 0.5, Math.min(stepLen * 0.5, crossErr));
                        const alongDelta = Math.sqrt(Math.max(0.25, stepLen * stepLen - crossDelta * crossDelta));
                        targetX = desc.x + travelX * alongDelta + perpX * crossDelta;
                        targetY = desc.y + travelY * alongDelta + perpY * crossDelta;
                        const keptLane = sprite.steeredPosition(targetX, targetY);
                        if (keptLane && renderer._isSpritePositionWalkable(sprite, keptLane.x, keptLane.y)) {
                            pools.scratchSteer.x = keptLane.x;
                            pools.scratchSteer.y = keptLane.y;
                            return pools.scratchSteer;
                        }
                    }
                }
            } else if (onAnyBridgeCorridor && blocker && blocker.sameDirection) {
                // Platoon / narrow bridge same-direction following: keep
                // single-file spacing without trying lateral bypasses.
                sprite._followGap = blocker.other.sprite?._gaitSpeed || true;
                if (!inWalkOut && renderer._isSpritePositionWalkable(sprite, desc.x, desc.y)) {
                    desc.yieldHold = true;
                    desc.yieldKind = true;
                    pools.frameWalkClamps++;
                    return null;
                }
            } else if (onAnyBridgeCorridor && blocker && !blocker.sameDirection) {
                // Opposing contact on a platoon span (e.g. cold spawn on
                // deck or exiting past a held approacher): higher-progress
                // walker clears out while preserving ORCA's lateral peel.
                if (renderer._hasBridgeRightOfWay(desc, blocker.other) && stepLen > 1e-6) {
                    const travelX = desc.bridgeDir * desc.bridgeTangentX;
                    const travelY = desc.bridgeDir * desc.bridgeTangentY;
                    const perpX = desc.bridgePerpX;
                    const perpY = desc.bridgePerpY;
                    const pCrossStep = (proposedX - desc.x) * perpX + (proposedY - desc.y) * perpY;
                    const crossDelta = Math.max(-stepLen * 0.65, Math.min(stepLen * 0.65, pCrossStep));
                    const alongDelta = Math.sqrt(Math.max(0.09, stepLen * stepLen - crossDelta * crossDelta));
                    const gx = desc.x + travelX * alongDelta + perpX * crossDelta;
                    const gy = desc.y + travelY * alongDelta + perpY * crossDelta;
                    const keptOut = sprite.steeredPosition(gx, gy);
                    if (keptOut && renderer._isSpritePositionWalkable(sprite, keptOut.x, keptOut.y)) {
                        pools.scratchSteer.x = keptOut.x;
                        pools.scratchSteer.y = keptOut.y;
                        return pools.scratchSteer;
                    }
                    const straightOut = sprite.steeredPosition(desc.x + travelX * stepLen, desc.y + travelY * stepLen);
                    if (straightOut && renderer._isSpritePositionWalkable(sprite, straightOut.x, straightOut.y)) {
                        pools.scratchSteer.x = straightOut.x;
                        pools.scratchSteer.y = straightOut.y;
                        return pools.scratchSteer;
                    }
                } else if (!inWalkOut && renderer._isSpritePositionWalkable(sprite, desc.x, desc.y)) {
                    desc.yieldHold = true;
                    desc.yieldKind = 'knot';
                    pools.frameWalkClamps++;
                    return null;
                }
            } else if (
                onBridgeExitLanding
                && blocker
                && !blocker.sameDirection
                && blocker.other?.bridgeSpanId === desc.bridgeSpanId
                && blocker.other?.bridgeHold === true
                && stepLen > 1e-6
            ) {
                // Exiting walker blocked at the landing mouth by a
                // bridge-held opposing waiter: peel around into open
                // bank space or step smoothly off-span so the deck
                // always drains and releases the waiting platoon.
                const bypassSide = renderer._hasLateralBypassRoom(desc, blocker, pools.agents, pools.activeCount);
                if (bypassSide !== 0) {
                    const bx = desc.x + (stepFx * MIN_CLOSE_FORWARD_DOT + (-stepFy * bypassSide) * MAX_CLOSE_LATERAL_SIN) * stepLen;
                    const by = desc.y + (stepFy * MIN_CLOSE_FORWARD_DOT + (stepFx * bypassSide) * MAX_CLOSE_LATERAL_SIN) * stepLen;
                    const keptExitPeel = sprite.steeredPosition(bx, by);
                    if (keptExitPeel && renderer._isSpritePositionWalkable(sprite, keptExitPeel.x, keptExitPeel.y)) {
                        pools.scratchSteer.x = keptExitPeel.x;
                        pools.scratchSteer.y = keptExitPeel.y;
                        return pools.scratchSteer;
                    }
                }
                if (renderer._isSpritePositionWalkable(sprite, desc.origX, desc.origY)) {
                    pools.scratchSteer.x = desc.origX;
                    pools.scratchSteer.y = desc.origY;
                    return pools.scratchSteer;
                }
            }
            // On the final step into a waypoint (or right after turning
            // a waypoint corner inside AgentSprite.update), preserve the
            // sprite's clean waypoint landing when no neighbor blocks ahead.
            // On the last 10 px into a final stop whose target AND stride
            // clear every same-plane truly stationary body box, walk
            // straight in instead of orbiting outside ORCA's 23 px disc.
            const clearFinalPlantedStop = renderer._isFinalStopClearOfStationary(
                desc,
                blocker,
                pools.agents,
                pools.activeCount,
            );
            if ((!blocker && distToWp <= Math.max(12, stepLen * 2.5)) || clearFinalPlantedStop) {
                pools.scratchSteer.x = desc.origX;
                pools.scratchSteer.y = desc.origY;
                return pools.scratchSteer;
            }
            const propDx = proposedX - desc.x;
            const propDy = proposedY - desc.y;
            const propLen = Math.hypot(propDx, propDy);
            if (!(propLen > 1e-6)) {
                if (blocker && !inWalkOut) {
                    // In open plazas/roads, peel laterally around the
                    // blocker instead of stalling; yield only when
                    // neither lateral side is clear (narrow corridor).
                    const bypassSide = !onAnyBridgeCorridor && stepLen > 1e-6
                        ? renderer._hasLateralBypassRoom(desc, blocker, pools.agents, pools.activeCount)
                        : 0;
                    if (bypassSide !== 0) {
                        const bx75 = desc.x + (stepFx * MIN_CLOSE_FORWARD_DOT + (-stepFy * bypassSide) * MAX_CLOSE_LATERAL_SIN) * stepLen;
                        const by75 = desc.y + (stepFy * MIN_CLOSE_FORWARD_DOT + (stepFx * bypassSide) * MAX_CLOSE_LATERAL_SIN) * stepLen;
                        const k75 = sprite.steeredPosition(bx75, by75);
                        if (k75 && renderer._isSpritePositionWalkable(sprite, k75.x, k75.y)) {
                            pools.scratchSteer.x = k75.x;
                            pools.scratchSteer.y = k75.y;
                            return pools.scratchSteer;
                        }
                        const bx45 = desc.x + (stepFx * MIN_FORWARD_DOT + (-stepFy * bypassSide) * MAX_LATERAL_SIN) * stepLen;
                        const by45 = desc.y + (stepFy * MIN_FORWARD_DOT + (stepFx * bypassSide) * MAX_LATERAL_SIN) * stepLen;
                        const k45 = sprite.steeredPosition(bx45, by45);
                        if (k45 && renderer._isSpritePositionWalkable(sprite, k45.x, k45.y)) {
                            pools.scratchSteer.x = k45.x;
                            pools.scratchSteer.y = k45.y;
                            return pools.scratchSteer;
                        }
                    }
                    if (renderer._isSpritePositionWalkable(sprite, desc.x, desc.y)) {
                        desc.yieldHold = true;
                        desc.yieldKind = blocker.sameDirection ? true : 'knot';
                        pools.frameWalkClamps++;
                        return null;
                    }
                }
                pools.scratchSteer.x = desc.origX;
                pools.scratchSteer.y = desc.origY;
                return pools.scratchSteer;
            }
            if (stepLen > 1e-6) {
                const ox = propDx / propLen;
                const oy = propDy / propLen;
                const dot = ox * stepFx + oy * stepFy;
                const minDot = blocker ? MIN_CLOSE_FORWARD_DOT : MIN_FORWARD_DOT;
                const maxSin = blocker ? MAX_CLOSE_LATERAL_SIN : MAX_LATERAL_SIN;
                if (dot < minDot) {
                    const cross = stepFx * oy - stepFy * ox;
                    const side = Math.abs(cross) > 1e-6
                        ? (cross > 0 ? 1 : -1)
                        : ((renderer._stableHash(desc.id || '') & 1) ? 1 : -1);
                    const cdx = stepFx * minDot + (-stepFy * side) * maxSin;
                    const cdy = stepFy * minDot + (stepFx * side) * maxSin;
                    targetX = desc.x + cdx * stepLen;
                    targetY = desc.y + cdy * stepLen;
                    if (blocker) clampedCloseSide = side;
                }
            }
        }
        const kept = sprite.steeredPosition(targetX, targetY);
        if (kept && renderer._isSpritePositionWalkable(sprite, kept.x, kept.y)) {
            pools.scratchSteer.x = kept.x;
            pools.scratchSteer.y = kept.y;
            return pools.scratchSteer;
        }
        // If a 75° close peel hit a corridor wall, try a 45° peel, or the
        // opposite clear lateral side in open space, before yielding.
        if (blocker && stepLen > 1e-6 && !onAnyBridgeCorridor) {
            if (clampedCloseSide !== 0) {
                const altX = desc.x + (stepFx * MIN_FORWARD_DOT + (-stepFy * clampedCloseSide) * MAX_LATERAL_SIN) * stepLen;
                const altY = desc.y + (stepFy * MIN_FORWARD_DOT + (stepFx * clampedCloseSide) * MAX_LATERAL_SIN) * stepLen;
                const kept45 = sprite.steeredPosition(altX, altY);
                if (kept45 && renderer._isSpritePositionWalkable(sprite, kept45.x, kept45.y)) {
                    pools.scratchSteer.x = kept45.x;
                    pools.scratchSteer.y = kept45.y;
                    return pools.scratchSteer;
                }
            }
            const bypassSide = renderer._hasLateralBypassRoom(desc, blocker, pools.agents, pools.activeCount);
            if (bypassSide !== 0 && bypassSide !== clampedCloseSide) {
                const ox75 = desc.x + (stepFx * MIN_CLOSE_FORWARD_DOT + (-stepFy * bypassSide) * MAX_CLOSE_LATERAL_SIN) * stepLen;
                const oy75 = desc.y + (stepFy * MIN_CLOSE_FORWARD_DOT + (stepFx * bypassSide) * MAX_CLOSE_LATERAL_SIN) * stepLen;
                const k75 = sprite.steeredPosition(ox75, oy75);
                if (k75 && renderer._isSpritePositionWalkable(sprite, k75.x, k75.y)) {
                    pools.scratchSteer.x = k75.x;
                    pools.scratchSteer.y = k75.y;
                    return pools.scratchSteer;
                }
                const ox45 = desc.x + (stepFx * MIN_FORWARD_DOT + (-stepFy * bypassSide) * MAX_LATERAL_SIN) * stepLen;
                const oy45 = desc.y + (stepFy * MIN_FORWARD_DOT + (stepFx * bypassSide) * MAX_LATERAL_SIN) * stepLen;
                const k45 = sprite.steeredPosition(ox45, oy45);
                if (k45 && renderer._isSpritePositionWalkable(sprite, k45.x, k45.y)) {
                    pools.scratchSteer.x = k45.x;
                    pools.scratchSteer.y = k45.y;
                    return pools.scratchSteer;
                }
            }
        }
        // Narrow-corridor / bridge-landing yield: when ORCA's steered step
        // is unwalkable AND a neighbor lies ahead within combined radius,
        // hold cleanly on the contact frame (`_followYield`) instead of
        // marching straight through the neighbor (bounded by `_yieldToLeader`
        // knot timeout so opposing walkers never deadlock).
        if (blocker && !inWalkOut && renderer._isSpritePositionWalkable(sprite, desc.x, desc.y)) {
            desc.yieldHold = true;
            desc.yieldKind = blocker.sameDirection ? true : 'knot';
            pools.frameWalkClamps++;
            return null;
        }
        // No neighbor blocking ahead (or escaping unwalkable start / knot walk-out):
        // try AgentSprite's own stepped position BEFORE screen-axis crab fallbacks.
        if (desc.hasStep && renderer._isSpritePositionWalkable(sprite, desc.origX, desc.origY)) {
            pools.scratchSteer.x = desc.origX;
            pools.scratchSteer.y = desc.origY;
            pools.frameWalkClamps++;
            return pools.scratchSteer;
        }
        const keptX = sprite.steeredPosition(targetX, desc.y);
        if (keptX && renderer._isSpritePositionWalkable(sprite, keptX.x, keptX.y)) {
            pools.scratchSteer.x = keptX.x;
            pools.scratchSteer.y = keptX.y;
            pools.frameWalkClamps++;
            return pools.scratchSteer;
        }
        const keptY = sprite.steeredPosition(desc.x, targetY);
        if (keptY && renderer._isSpritePositionWalkable(sprite, keptY.x, keptY.y)) {
            pools.scratchSteer.x = keptY.x;
            pools.scratchSteer.y = keptY.y;
            pools.frameWalkClamps++;
            return pools.scratchSteer;
        }
        // Always keep AgentSprite's own stepped position when escaping an
        // unwalkable wall edge rather than rewinding back onto it.
        if (desc.hasStep) {
            pools.scratchSteer.x = desc.origX;
            pools.scratchSteer.y = desc.origY;
            pools.frameWalkClamps++;
            return pools.scratchSteer;
        }
        pools.frameWalkClamps++;
        return null;
    }
    if (renderer._isSpritePositionWalkable(sprite, proposedX, proposedY)) {
        pools.scratchSteer.x = proposedX;
        pools.scratchSteer.y = proposedY;
        return pools.scratchSteer;
    }
    if (renderer._isSpritePositionWalkable(sprite, proposedX, desc.y)) {
        pools.scratchSteer.x = proposedX;
        pools.scratchSteer.y = desc.y;
        pools.frameWalkClamps++;
        return pools.scratchSteer;
    }
    if (renderer._isSpritePositionWalkable(sprite, desc.x, proposedY)) {
        pools.scratchSteer.x = desc.x;
        pools.scratchSteer.y = proposedY;
        pools.frameWalkClamps++;
        return pools.scratchSteer;
    }
    pools.frameWalkClamps++;
    return null;
}

// Marks the walkers that integrate last frame's solve this frame. Half of
// them hold on each frame, so the solves stay evenly spread. Anyone the
// operator follows, and anyone near a body, a bridge, a yield, a corner or
// their stop, solves every frame.
function holdClearSolves(pools, activeCount, dtMs) {
    if (activeCount < DENSE_CROWD_AGENTS || dtMs > SOLVE_HOLD_MAX_FRAME_MS) return 0;
    const frame = pools.stats.frames;
    let held = 0;
    for (let i = 0; i < activeCount; i++) {
        const desc = pools.agents[i];
        const sprite = desc.sprite;
        const solve = sprite._orcaSolve;
        desc.holdVelocity = false;
        if (desc.planted || !solve || ((frame + solve.phase) & 1) !== 0) continue;
        if (solve.frame !== frame - 1 || !(solve.nearestSq >= SOLVE_HOLD_CLEAR_SQ)) continue;
        if (sprite.selected || sprite.hovered || sprite.chatPartner || desc.bridgeSpanId || desc.wasYielding) continue;
        if (solve.targetX !== sprite.targetX || solve.targetY !== sprite.targetY) continue;
        if (Math.hypot(desc.targetX - desc.x, desc.targetY - desc.y) <= LANE_STEERING.arrivalDistancePx) continue;
        desc.holdVelocity = true;
        desc.heldVx = solve.vx;
        desc.heldVy = solve.vy;
        held++;
    }
    return held;
}

// The descriptors outlive the step (the gate doors read their positions),
// so each lands on its body's final foot and lets the sprite go: a
// departed villager must not stay reachable from the pools.
function releaseOrcaSprites(pools, activeCount, agentSprites) {
    let roster = 0;
    for (let i = 0; i < activeCount; i++) {
        const desc = pools.agents[i];
        const sprite = desc.sprite;
        if (agentSprites?.get(sprite.agent?.id) === sprite) roster++;
        desc.x = sprite.x;
        desc.y = sprite.y;
        desc.sprite = null;
    }
    const rosterRev = typeof agentSprites?.revision === 'number' ? agentSprites.revision : -1;
    pools.binnedRoster = pools.bins && rosterRev >= 0 && roster === agentSprites?.size ? roster : -1;
    pools.binnedRosterRevision = pools.binnedRoster >= 0 ? rosterRev : -1;
    pools.binnedRosterMap = pools.binnedRoster >= 0 ? agentSprites : null;
    pools.seenSet.clear();
    pools.scratchBlocker.other = null;
    if (pools.bins) pools.bins.previous = null;
}

export const crowdStepper = {
    _parentSpriteFor(agent, { requireWorldAgent = false } = {}) {
        const parentId = agent?.parentSessionId;
        if (requireWorldAgent && parentId && !this.world?.agents?.has?.(parentId)) return null;
        return parentId ? this.agentSprites.get(parentId) : null;
    },

    _beginRelationshipArrival(agent) {
        if (this.replay?.recorded) return false;
        const sprite = this.agentSprites.get(agent?.id);
        if (!sprite || !this.arrivalDeparture) return false;
        const parentSprite = this._parentSpriteFor(agent);
        const now = performance.now();
        if (agent.parentSessionId) {
            // The child already has a Portal entry. Only a live, visible
            // parent can replace that entry with a dispatch.
            if (!parentSprite || parentSprite.leaving || parentSprite._archiveAnim || parentSprite.agent?.isDeparted
                || parentSprite.isArrivalPending?.() || this.arrivalDeparture.isArrivalPending?.(agent.parentSessionId)) return false;
            // 6.3 — the dispatch comet flies 2–3 tiles from the parent to a
            // free visit tile, so the arc reads and the bodies never stack.
            // Reduced motion lands the child on the same tile without a comet.
            const landing = this._subagentLandingTile(agent, parentSprite);
            if (!landing) return false;
            sprite.setTilePosition?.(landing.tileX, landing.tileY);
            const started = this.arrivalDeparture.beginSubagentDispatch(parentSprite, sprite, {
                now,
                onLanded: () => this._resolveLandingOverlap(sprite),
            });
            // The pending state dropped any reservation; hold the landing visit
            // tile for the child so its first visit pick keeps it there instead
            // of walking back into its parent's cluster.
            if (landing?.building && landing.tile) {
                this.visitTileAllocator?.allocate?.({ agent, sprite, building: landing.building, candidates: [landing.tile] });
            }
            if (started || this.motionScale <= 0) {
                this.gateTransits.delete(agent.id);
                if (this._portalEntryQueue?.length) {
                    this._portalEntryQueue = this._portalEntryQueue.filter(entry => entry.sprite !== sprite);
                }
                if (!started) this._resolveLandingOverlap(sprite);
                this._markSpritesDirty();
                return true;
            }
            return false;
        }
        // 6.2 — top-level sessions keep the gate walk-in: _beginAgentGateArrival
        // placed the body outside the gate, the materialize beat plays there,
        // and the walk resumes when the body lands. Reduced motion leaves the
        // body inside the gate with the static rune notch only.
        const started = this.arrivalDeparture.beginAgentArrival(agent, sprite, {
            now,
            onLanded: () => {
                if (this.agentSprites.get(agent.id) !== sprite || sprite.leaving) return;
                if (this._isGateTransit(sprite, 'departure')) return;
                this._walkInThroughGate(agent, sprite);
                this._markSpritesDirty();
            },
        });
        if (started) this._markSpritesDirty();
        return Boolean(started);
    },

    // Where a dispatched child lands: a free tile 2–3 tiles from its parent.
    // Building visit tiles in that band come first (the child lands where work
    // happens); otherwise a walkable tile on a 2.5-tile ring. A tile is free
    // when no live body stands within 0.9 tiles and no other agent holds a
    // visit reservation on it.
    _subagentLandingTile(agent, parentSprite) {
        const parentTile = typeof parentSprite?._screenToTile === 'function'
            ? parentSprite._screenToTile(parentSprite.x, parentSprite.y)
            : null;
        if (!parentTile || !Number.isFinite(parentTile.tileX) || !Number.isFinite(parentTile.tileY)) return null;
        const bodies = [];
        for (const other of this.agentSprites.values()) {
            if (!other || other.agent?.id === agent?.id || other.leaving) continue;
            const tile = other._screenToTile?.(other.x, other.y);
            if (tile && Number.isFinite(tile.tileX) && Number.isFinite(tile.tileY)) bodies.push(tile);
        }
        const reservations = this.visitTileAllocator?.reservations;
        const clearance = this._ensureWalkClearance?.();
        const crossings = bridgeCrossingTiles(this.bridgeTiles);
        const isFree = (tileX, tileY) => {
            const point = tileToWorld(tileX, tileY);
            if (standsOnFixture(point.x, point.y) || crossings.has(`${Math.round(tileX)},${Math.round(tileY)}`)) return false;
            if (clearance) {
                if (!clearance.isTileClear(tileX, tileY)) return false;
            } else if (this.pathfinder && (!this.pathfinder.isWalkable(Math.round(tileX), Math.round(tileY)) || inVillageMasonry(tileX, tileY))) {
                return false;
            }
            for (const body of bodies) {
                const dx = body.tileX - tileX;
                const dy = body.tileY - tileY;
                if (dx * dx + dy * dy < 0.81) return false;
            }
            if (reservations) {
                for (const reservation of reservations.values()) {
                    if (reservation.agentId === agent?.id) continue;
                    const dx = reservation.tileX - tileX;
                    const dy = reservation.tileY - tileY;
                    if (dx * dx + dy * dy < 0.36) return false;
                }
            }
            return true;
        };
        const jitter = this._gateJitter(agent, 'land-side', 1) + 0.5;
        // The child joins its parent's work, so the parent's building wins a
        // tie; any building's visit tile in the band beats open ground.
        const parentBuilding = parentSprite.getBehaviorDebugSnapshot?.()?.building || null;
        let best = null;
        let bestScore = Infinity;
        for (const building of this.world?.buildings?.values?.() || []) {
            for (const tile of building?.visitTiles || []) {
                const tileX = Number(tile?.tileX);
                const tileY = Number(tile?.tileY);
                if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) continue;
                const dist = Math.hypot(tileX - parentTile.tileX, tileY - parentTile.tileY);
                if (dist < 2 || dist > 3.25) continue;
                if (!isFree(tileX, tileY)) continue;
                const score = Math.abs(dist - 2.5)
                    + (building.type === parentBuilding ? 0 : 1)
                    + ((this._gateJitter(agent, `land:${tileX},${tileY}`, 1) + 0.5) * 0.3);
                if (score < bestScore) {
                    best = { tileX, tileY, building, tile };
                    bestScore = score;
                }
            }
        }
        if (best) return best;
        const steps = 12;
        const first = Math.floor(jitter * steps) % steps;
        for (const radius of [2.5, 2, 3]) {
            for (let i = 0; i < steps; i++) {
                const angle = ((first + i) % steps) / steps * Math.PI * 2;
                const tileX = parentTile.tileX + Math.cos(angle) * radius;
                const tileY = parentTile.tileY + Math.sin(angle) * radius;
                if (isFree(tileX, tileY)) return { tileX, tileY };
            }
        }
        return null;
    },

    // After a dispatched child lands, a body that walked onto its tile during
    // the flight sends the child to its own visit instead of stacking.
    _resolveLandingOverlap(sprite) {
        if (!sprite || sprite.leaving || this.agentSprites.get(sprite.agent?.id) !== sprite) return;
        for (const other of this.agentSprites.values()) {
            if (other === sprite || other.leaving || other.isArrivalPending?.()) continue;
            if (Math.hypot(other.x - sprite.x, other.y - sprite.y) < 20) {
                if (sprite.retargetVisit?.()) this._markSpritesDirty();
                return;
            }
        }
    },

    _beginRelationshipDeparture(agent) {
        const sprite = this.agentSprites.get(agent?.id);
        const parentSprite = this._parentSpriteFor(agent, { requireWorldAgent: true });
        const now = performance.now();

        if (parentSprite) {
            const childPoint = sprite
                ? { x: sprite.x, y: sprite.y }
                : { x: parentSprite.x, y: parentSprite.y };
            const merge = sprite
                ? this.arrivalDeparture?.beginSubagentMerge?.(
                    agent,
                    childPoint,
                    parentSprite,
                    { now },
                )
                : null;
            if (!merge) {
                this.arrivalDeparture?.recordSubagentCompletion?.(
                    agent,
                    childPoint,
                    parentSprite,
                    { now },
                );
            }
            if (sprite) this._removeAgentSprite(agent.id);
            return true;
        }

        const lastTile = sprite && typeof sprite._screenToTile === 'function'
            ? sprite._screenToTile(sprite.x, sprite.y)
            : (agent?.position ? {
                tileX: agent.position.tileX ?? agent.position.x,
                tileY: agent.position.tileY ?? agent.position.y,
                surfaceId: agent.position.surfaceId,
            } : null);

        // Orphan subagent: parent vanished mid-flight. Animate a return wisp to
        // the Portal Gate instead of fading in place at the child's last tile.
        const parentRef = agent?.parentSessionId;
        if (parentRef) {
            const portalScreenPoint = this._tileToWorld(PORTAL_SPAWN_TILE.tileX, PORTAL_SPAWN_TILE.tileY);
            this.arrivalDeparture?.recordOrphanReturn?.(agent, lastTile, portalScreenPoint, { now });
            if (sprite) this._removeAgentSprite(agent.id);
            return true;
        }

        // EF-2 — a body that walks out takes the column at the gate, whose
        // residue is its sigil; without motion the sigil lands where it stands.
        if (this.motionScale <= 0) this.arrivalDeparture?.recordDeparture?.(agent, lastTile, { now, parentAlive: false });
        return false;
    },

    _gateJitter(agent, axis = 'x', amount = 0.18) {
        const seed = String(agent?.id || '') + axis;
        let hash = 0;
        for (let i = 0; i < seed.length; i++) hash = Math.imul(hash ^ seed.charCodeAt(i), 16777619);
        const unit = ((hash >>> 0) / 4294967295) - 0.5;
        return unit * amount;
    },

    _beginAgentGateArrival(agent, sprite) {
        if (!sprite) return;
        if (this.replay?.recorded) {
            sprite.setTilePosition(agent.position.tileX, agent.position.tileY, agent.position);
            return;
        }

        // Subagents emerge from the Portal Gate through a two-lane release
        // queue (matching the village gate queue) so simultaneous arrivals
        // never stack on PORTAL_SPAWN_TILE; with motion, mid-session dispatch
        // comets (6.3) relocate them beside the parent instead.
        const parentRef = agent?.parentSessionId;
        if (parentRef) {
            if (this.motionScale <= 0) {
                sprite.setTilePosition?.(
                    PORTAL_SPAWN_TILE.tileX + this._gateJitter(agent, 'portal-x', 0.32),
                    PORTAL_SPAWN_TILE.tileY + this._gateJitter(agent, 'portal-y', 0.22),
                );
                return;
            }
            sprite.setTilePosition?.(PORTAL_SPAWN_TILE.tileX, PORTAL_SPAWN_TILE.tileY);
            this._walkInThroughPortal(agent, sprite);
            return;
        }

        if (this.motionScale <= 0) {
            sprite.setTilePosition?.(
                VILLAGE_GATE.inside.tileX + this._gateJitter(agent, 'arrival-x', 0.32),
                VILLAGE_GATE.inside.tileY + this._gateJitter(agent, 'arrival-y', 0.22),
            );
            return;
        }

        sprite.setTilePosition?.(
            VILLAGE_GATE.outside.tileX + this._gateJitter(agent, 'outside-x', 0.28),
            VILLAGE_GATE.outside.tileY + this._gateJitter(agent, 'outside-y', 0.18),
        );
        this._walkInThroughGate(agent, sprite);
    },

    // 7.4 — the walk-in joins the gate entry queue; a clear gate mouth lets
    // it in at once, otherwise it waits hidden (pending) for its turn.
    _walkInThroughGate(agent, sprite) {
        const queue = this._gateEntryQueue ||= [];
        if (!queue.some(entry => entry.sprite === sprite)) queue.push({ agent, sprite });
        sprite.setArrivalState?.('pending');
        this._releaseGateEntries();
    },

    // Lets the head of the gate entry queue in through the first gate lane
    // whose entry point has no visible body within GATE_ENTRY_GAP_PX (the
    // body just let in blocks its own lane). An entry whose villager left,
    // departs or is shown by someone else drops.
    _releaseGateEntries() {
        const queue = this._gateEntryQueue;
        while (queue?.length) {
            const { agent, sprite } = queue[0];
            const live = this.agentSprites.get(agent.id);
            if (live !== sprite || sprite.leaving || sprite._archiveAnim || !sprite.isArrivalPending?.() || this._isGateTransit(sprite, 'departure')) {
                queue.shift();
                if (sprite._archiveAnim || live !== sprite) this.gateTransits.delete(agent.id);
                continue;
            }
            const lane = GATE_ENTRY_LANES.find(entry => this._gateLaneClear(entry));
            if (!lane) return;
            queue.shift();
            sprite.setTilePosition?.(lane.tileX, lane.outsideY);
            sprite.walkStraightToTile?.(lane.tileX, lane.insideY);
            this.gateTransits.set(agent.id, { type: 'arrival', gate: true, lane, since: Date.now() });
            this._markSpritesDirty();
        }
    },

    // True when no visible body stands within `gapPx` of the lane's entry
    // point. Parallel arrival lanes ignore bodies already walking in on a
    // different lane of the same gate so two files enter abreast even when
    // lane entries sit closer than GATE_ENTRY_GAP_PX (21.5 px at the arch).
    _gateLaneClear(lane, { gapPx = GATE_ENTRY_GAP_PX, portal = false } = {}) {
        const entry = tileToWorld(lane.tileX, lane.outsideY);
        const gapSq = gapPx * gapPx;
        for (const other of this.agentSprites.values()) {
            if (other.isArrivalPending?.() || other._archiveAnim) continue;
            const transit = this.gateTransits?.get?.(other.agent?.id);
            if (transit?.type === 'arrival' && transit.lane && transit.lane !== lane && Boolean(transit.portal) === Boolean(portal)) {
                continue;
            }
            const dx = other.x - entry.x;
            const dy = other.y - entry.y;
            if (dx * dx + dy * dy < gapSq) return false;
        }
        return true;
    },

    // 7.4 — subagent Portal arrivals join a two-lane release queue so fleets
    // emerge spaced by at least PORTAL_ENTRY_GAP_PX instead of piling on one
    // tile.
    _walkInThroughPortal(agent, sprite) {
        const queue = this._portalEntryQueue ||= [];
        if (!queue.some(entry => entry.sprite === sprite)) {
            queue.push({ agent, sprite, queuedAt: Date.now() });
        }
        sprite.setArrivalState?.('pending');
        if (!this._deferPortalRelease) this._releasePortalEntries();
    },

    _releasePortalEntries(now = Date.now()) {
        const queue = this._portalEntryQueue;
        if (!queue?.length) return;
        // Cold-load burst arriving on the first populated snapshot: count both
        // still-queued subagents and any already-released Portal arrivals from
        // the same cold burst so the > PORTAL_COLD_SETTLE_LIMIT threshold
        // settles consistently from 5 on both init and snapshot paths.
        if (!this._coldPortalSettled && !this.replay?.recorded) {
            const liveBurst = [];
            const seenBurst = new Set();
            for (const [agentId, transit] of this.gateTransits.entries()) {
                if (transit?.type !== 'arrival' || !transit.portal) continue;
                const sprite = this.agentSprites.get(agentId);
                if (!sprite || sprite.leaving || sprite._archiveAnim) {
                    this.gateTransits.delete(agentId);
                    continue;
                }
                if (!seenBurst.has(sprite)) {
                    seenBurst.add(sprite);
                    liveBurst.push(sprite);
                }
            }
            for (const entry of queue) {
                const live = this.agentSprites.get(entry.agent?.id);
                if (live === entry.sprite && !entry.sprite.leaving && !entry.sprite._archiveAnim
                    && entry.sprite.isArrivalPending?.() && !this._isGateTransit(entry.sprite, 'departure')
                    && !seenBurst.has(entry.sprite)) {
                    seenBurst.add(entry.sprite);
                    liveBurst.push(entry.sprite);
                }
            }
            if (liveBurst.length > PORTAL_COLD_SETTLE_LIMIT) {
                this._coldPortalSettled = true;
                this._updateVisitSystems(now);
                this._settlePortalColdBurst(liveBurst);
                return;
            }
        }
        while (queue.length) {
            const entry = queue[0];
            const { agent, sprite } = entry;
            const live = this.agentSprites.get(agent.id);
            if (live !== sprite || sprite.leaving || sprite._archiveAnim || !sprite.isArrivalPending?.() || this._isGateTransit(sprite, 'departure')) {
                queue.shift();
                if (sprite._archiveAnim || live !== sprite) this.gateTransits.delete(agent.id);
                continue;
            }
            if (!Number.isFinite(entry.queuedAt)) entry.queuedAt = now;
            if (now - entry.queuedAt >= PORTAL_QUEUE_MAX_WAIT_MS) {
                queue.shift();
                this.gateTransits.delete(agent.id);
                this.arrivalDeparture?.dispatches?.delete?.(agent.id);
                sprite.settleAtDestination?.();
                this._markSpritesDirty();
                continue;
            }
            const lane = PORTAL_ENTRY_LANES.find(l => this._gateLaneClear(l, { gapPx: PORTAL_ENTRY_GAP_PX, portal: true }));
            if (!lane) return;
            queue.shift();
            sprite.setTilePosition?.(lane.tileX, lane.outsideY);
            sprite.walkStraightToTile?.(lane.tileX, lane.insideY);
            this.gateTransits.set(agent.id, { type: 'arrival', gate: true, portal: true, lane, since: now });
            this._markSpritesDirty();
        }
    },

    // Settle a cold-load burst of > 4 subagents directly at their allocated
    // destinations so the initial fleet never forms a Portal pile-up.
    _settlePortalColdBurst(sprites) {
        if (!sprites?.length) return;
        const settledSet = new Set(sprites);
        if (this._portalEntryQueue?.length) {
            this._portalEntryQueue = this._portalEntryQueue.filter(entry => !settledSet.has(entry.sprite));
        }
        const burstAgents = [];
        for (const sprite of sprites) {
            if (!sprite || sprite.leaving) continue;
            const agentId = sprite.agent?.id;
            if (agentId) {
                this.gateTransits.delete(agentId);
                this.arrivalDeparture?.dispatches?.delete?.(agentId);
            }
            if (sprite.agent) burstAgents.push(sprite.agent);
        }
        if (burstAgents.length > 0) {
            this._dispatchVisitSlotBatches(burstAgents, Date.now(), { includePending: true });
        }
        for (const sprite of sprites) {
            if (!sprite || sprite.leaving) continue;
            sprite.settleAtDestination?.();
        }
        this.visitTileAllocator?.updateContext?.({
            buildings: this.world?.buildings,
            agentSprites: this.agentSprites,
            pathfinder: this.pathfinder,
        });
        this._markSpritesDirty();
    },

    _beginAgentGateDeparture(agent) {
        const sprite = this.agentSprites.get(agent.id);
        if (!sprite || this.motionScale <= 0) {
            this._removeAgentSprite(agent.id);
            return;
        }

        sprite.selected = false;
        // Walk out as the villager it was, not as the grey departed tableau.
        sprite.leaving = true;
        sprite.walkToTile?.(
            VILLAGE_GATE.outside.tileX + this._gateJitter(agent, 'depart-x', 0.30),
            VILLAGE_GATE.outside.tileY + this._gateJitter(agent, 'depart-y', 0.20),
        );
        this.gateTransits.set(agent.id, { type: 'departure', since: Date.now() });
        this._markSpritesDirty();
    },

    // A villager leaves the moment its agent departs; the exit runs once.
    // Subagents merge back into their parent, orphans return to the Portal
    // Gate, and top-level sessions walk out through the village gate.
    _beginAgentDeparture(agent) {
        if (this.replay?.recorded) return this._removeAgentSprite(agent.id, { fade: false });
        const sprite = this.agentSprites.get(agent?.id);
        if (!sprite || sprite._archiveAnim || this._isGateTransit(sprite, 'departure')) return;
        const handled = this._beginRelationshipDeparture(agent);
        if (!handled) this._beginAgentGateDeparture(agent);
    },

    // EF-2 — a walk out has reached the gate's arch mouth: the column takes
    // the body home from its own captured silhouette, so the body goes in
    // this frame with no fade. Without a column (reduced motion, six at the
    // gate already) the sigil lands here alone and the body keeps its fade.
    _finishGateDeparture(agentId) {
        const sprite = this.agentSprites.get(agentId);
        if (!sprite) return;
        const now = performance.now();
        const column = this.arrivalDeparture?.beginDeparture?.(sprite.agent, sprite, { now }) || null;
        if (!column) {
            const tile = typeof sprite._screenToTile === 'function' ? sprite._screenToTile(sprite.x, sprite.y) : null;
            this.arrivalDeparture?.recordDeparture?.(sprite.agent, tile, { now });
        }
        this._removeAgentSprite(agentId, { fade: !column });
    },

    // Session came back while its villager was still walking to the gate:
    // turn around where it stands instead of popping back to the gate.
    _returnFromGateDeparture(agent, sprite) {
        this.gateTransits.delete(agent.id);
        sprite.leaving = false;
        sprite.retargetVisit?.();
        this._markSpritesDirty();
    },

    _isGateTransit(sprite, type = null) {
        const transit = this.gateTransits.get(sprite?.agent?.id);
        return Boolean(transit && (!type || transit.type === type));
    },

    _isInGateChannelZone(sprite) {
        if (!sprite || !Number.isFinite(sprite.x) || !Number.isFinite(sprite.y)) return false;
        const halfW = TILE_WIDTH * 0.5;
        const halfH = TILE_HEIGHT * 0.5;
        const tx = (sprite.x / halfW + sprite.y / halfH) * 0.5;
        const ty = (sprite.y / halfH - sprite.x / halfW) * 0.5;
        return Math.abs(tx - VILLAGE_GATE.tileX) <= 1.2 && ty >= 36.6 && ty <= 40.2;
    },

    _isGateChannelTransit(sprite) {
        const transit = this.gateTransits.get(sprite?.agent?.id);
        if (!transit) return false;
        if (transit.gate) return true;
        // Departing villagers stay inside ORCA throughout their walk across the
        // village and only switch to gate-channel transit once physically in the gate channel.
        if (transit.type === 'departure') {
            if (!Number.isFinite(sprite?.x) || !Number.isFinite(sprite?.y)) return true;
            return this._isInGateChannelZone(sprite);
        }
        return false;
    },

    _updateGateDoorState(now = performance.now()) {
        for (const [agentId] of this.gateTransits) {
            const sprite = this.agentSprites.get(agentId);
            if (!sprite || sprite._archiveAnim) this.gateTransits.delete(agentId);
        }
        const wasOpen = this.gateDoorsOpen;
        const wantOpen = this.gateTransits.size > 0 || this._hasAgentNearGate();
        if (wantOpen) this._gateDoorsOpenUntilMs = now + 1500; // 1.5s grace timer
        this.gateDoorsOpen = wantOpen || now < this._gateDoorsOpenUntilMs;
        // The gatehouse and its threshold glow paint from caches (the gate's
        // depth slices share one), so a door flip must repaint them.
        if (this.gateDoorsOpen !== wasOpen) {
            for (const sprite of this._gateDoorStateSprites) sprite.invalidateCache();
        }
    },

    // Note: when motionScale=0, _beginAgentGateArrival short-circuits BEFORE
    // adding to gateTransits, so doors stay closed during reduced-motion
    // spawns. This mirrors the no-walk policy: if the agent doesn't visibly
    // walk in, the doors don't visibly open.
    _hasAgentNearGate() {
        // The last crowd step's bins answer while they cover the whole roster;
        // a small, empty or just-changed one is walked instead.
        const pools = this._orcaPools;
        const bins = pools?.bins;
        if (
            bins
            && pools.binnedRoster >= 0
            && pools.binnedRosterMap === this.agentSprites
            && pools.binnedRoster === this.agentSprites.size
            && pools.binnedRosterRevision === this.agentSprites.revision
        ) {
            const count = bins.query(GATE_DOOR_BOX.x0, GATE_DOOR_BOX.y0, BIN_PX, GATE_DOOR_BOX.x1, GATE_DOOR_BOX.y1);
            for (let k = 0; k < count; k++) {
                const desc = pools.agents[bins.hits[k]];
                if (desc && inGateDoorZone(desc.x, desc.y)) return true;
            }
            return false;
        }
        for (const sprite of this.agentSprites.values()) {
            if (sprite && inGateDoorZone(sprite.x, sprite.y)) return true;
        }
        return false;
    },

    // Walk-blocked ground for a steering step (lane discipline, pair pushes,
    // the bend round standing bodies, fan places): continuous clearance against
    // the walk grid, building footprints (+0.25 tile pad, open floors exempt),
    // walk exclusions, village masonry, and the coast signed-distance curve
    // (off walkable bridges). Precomputed flat boxes keep it allocation-free.
    _ensureWalkClearance() {
        if (this._walkClearance) return this._walkClearance;
        if (!this.world?.buildings && !this.bridgeTiles && !this._coastField && !this.coastField) return null;
        this._walkClearance = createWalkClearance({
            buildings: this.world?.buildings,
            bridgeTiles: this.bridgeTiles,
            pathfinder: this.pathfinder,
            getCoastField: () => this._coastField || this.coastField || null,
        });
        return this._walkClearance;
    },

    _isWorldPointWalkable(x, y) {
        const clearance = this._ensureWalkClearance();
        if (clearance) return clearance.isWorldClear(x, y);
        if (!this.pathfinder) return true;
        const tx = (x / (TILE_WIDTH / 2) + y / (TILE_HEIGHT / 2)) * 0.5;
        const ty = (y / (TILE_HEIGHT / 2) - x / (TILE_WIDTH / 2)) * 0.5;
        return this.pathfinder.isWalkable(Math.round(tx), Math.round(ty))
            && !inVillageMasonry(tx, ty);
    },

    _isSpritePositionWalkable(sprite, x, y) {
        if (!this.pathfinder || typeof sprite?._screenToTile !== 'function') return true;
        if (this.pathfinder.surfaceRegistry) {
            const tx = worldTileX(x, y), ty = worldTileY(x, y);
            if (!this.pathfinder.surfaceSegmentClear(worldTileX(sprite.x, sprite.y), worldTileY(sprite.x, sprite.y),
                tx, ty, sprite.surfaceId, waypointFloorAt(sprite, tx, ty))) return false;
        }
        return this._isWorldPointWalkable(x, y);
    },

    // A place `sprite` may stand on: walkable, and covering no fixture
    // (brazier, lantern, well, cart, bench it does not sit on).
    _isSpriteStandable(sprite, x, y) {
        return this._isSpritePositionWalkable(sprite, x, y) && !standsOnFixture(x, y, sprite?._restSeat?.id || null);
    },

    // Only evaluated on a new conversation or when its recipient changes
    // tile. A messenger must leave the faces in the petitioners' line clear.
    _chatPositionCost(sender, target, x, y) {
        if (standsOnFixture(x, y, null)) return Infinity;
        let cost = 0;
        for (const other of this.agentSprites.values()) {
            if (other === sender || other === target || other.moving || other.isArrivalPending?.()) continue;
            if (Math.abs(other.x - x) >= POSE_CLEARANCE_PX) continue;
            cost += fanOverlapCost({ x, y }, other, this.surfaceRegistry);
        }
        return cost;
    },

    _buildLaneTileIndex() {
        const lanes = new Map();
        if (!this.pathTiles?.size) return lanes;
        const crossings = bridgeCrossingTiles(this.bridgeTiles);
        for (const key of this.pathTiles) {
            if (!this._isRoadLikeTileKey(key)) continue;
            const tile = this._parseTileKey(key);
            if (!tile) continue;
            if (this.pathfinder && !this.pathfinder.isWalkable(tile.tileX, tile.tileY)) continue;
            const bridge = this.bridgeTiles?.get?.(key);
            const crossing = crossings.get(key);
            const bridgeLanding = Boolean(crossing?.landing);
            const bridgeAxis = laneAxisForBridgeOrientation(bridge?.orientation || (bridgeLanding ? crossing.info?.orientation : null));
            const axis = bridgeAxis || this._bestRoadAxis(tile.tileX, tile.tileY);
            if (!axis) continue;
            const center = tileToWorld(tile.tileX, tile.tileY);
            const next = tileToWorld(tile.tileX + axis.dx, tile.tileY + axis.dy);
            const vx = next.x - center.x;
            const vy = next.y - center.y;
            const length = Math.hypot(vx, vy);
            if (length <= 0) continue;
            const degree = this._roadNeighborCount(tile.tileX, tile.tileY);
            const material = this._roadMaterialForKey(key);
            const plazaLike = this.townSquareTiles?.has(key) || degree >= 4;
            lanes.set(key, {
                tileKey: key,
                tileX: tile.tileX,
                tileY: tile.tileY,
                tangentX: vx / length,
                tangentY: vy / length,
                perpX: -vy / length,
                perpY: vx / length,
                laneOffset: bridgeLanding
                    ? bridgeLaneOffsetFor(crossing.info, true)
                    : bridge?.kind === 'landmark'
                    ? bridgeLaneOffsetFor(bridge, false)
                    : plazaLike
                    ? LANE_STEERING.plazaOffsetPx
                    : material === 'avenue'
                        ? LANE_STEERING.avenueOffsetPx
                        : LANE_STEERING.dirtOffsetPx,
                bridgeLanding,
                material,
                degree,
                plazaLike,
            });
        }
        return lanes;
    },

    _isRoadLikeTileKey(key) {
        return !!(
            this.pathTiles?.has(key) &&
            (
                this.mainAvenueTiles?.has(key) ||
                this.dirtPathTiles?.has(key) ||
                this.commandCenterRoadTiles?.has(key) ||
                this.bridgeTiles?.has?.(key)
            )
        );
    },

    _roadMaterialForKey(key) {
        if (this.bridgeTiles?.has?.(key)) return 'bridge';
        if (this.mainAvenueTiles?.has(key) || this.commandCenterRoadTiles?.has(key)) return 'avenue';
        if (this.dirtPathTiles?.has(key)) return 'dirt';
        return 'path';
    },

    _roadNeighborCount(tileX, tileY) {
        let count = 0;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (dx === 0 && dy === 0) continue;
                if (this._isRoadLikeTileKey(`${tileX + dx},${tileY + dy}`)) count++;
            }
        }
        return count;
    },

    _bestRoadAxis(tileX, tileY) {
        const axes = [
            { dx: 1, dy: 0 },
            { dx: 0, dy: 1 },
            { dx: 1, dy: 1 },
            { dx: 1, dy: -1 },
        ];
        let best = null;
        let bestScore = 0;
        for (const axis of axes) {
            let score = 0;
            if (this._isRoadLikeTileKey(`${tileX + axis.dx},${tileY + axis.dy}`)) score++;
            if (this._isRoadLikeTileKey(`${tileX - axis.dx},${tileY - axis.dy}`)) score++;
            if (score > bestScore) {
                best = axis;
                bestScore = score;
            }
        }
        return best;
    },

    _ensureLaneIntIndex() {
        const lanes = this._laneTiles;
        if (
            this._laneTilesByInt
            && this._laneTilesByIntSource === lanes
            && this._laneTilesByIntSize === (lanes?.size || 0)
        ) {
            return this._laneTilesByInt;
        }
        const byInt = this._laneTilesByInt || (this._laneTilesByInt = new Map());
        byInt.clear();
        if (lanes?.size) {
            for (const lane of lanes.values()) {
                if (!lane || !Number.isFinite(lane.tileX) || !Number.isFinite(lane.tileY)) continue;
                byInt.set(((lane.tileX + 1024) << 12) | (lane.tileY + 1024), lane);
            }
        }
        this._laneTilesByIntSource = lanes || null;
        this._laneTilesByIntSize = lanes?.size || 0;
        return byInt;
    },

    _getCrossingIntSet(crossingMap) {
        if (!crossingMap || !crossingMap.size) return null;
        if (
            this._crossingIntSet
            && this._crossingIntSource === crossingMap
            && this._crossingIntSize === crossingMap.size
        ) {
            return this._crossingIntSet;
        }
        const set = this._crossingIntSet || (this._crossingIntSet = new Set());
        set.clear();
        for (const key of crossingMap.keys()) {
            const comma = String(key).indexOf(',');
            if (comma < 0) continue;
            const tx = Number(String(key).slice(0, comma));
            const ty = Number(String(key).slice(comma + 1));
            if (!Number.isFinite(tx) || !Number.isFinite(ty)) continue;
            set.add(((tx + 1024) << 12) | (ty + 1024));
        }
        this._crossingIntSource = crossingMap;
        this._crossingIntSize = crossingMap.size;
        return set;
    },

    _laneInfoForSprite(sprite) {
        if (!sprite || !this._laneTiles?.size) return null;
        const sx = sprite.x;
        const sy = sprite.y;
        if (!Number.isFinite(sx) || !Number.isFinite(sy)) return null;
        const halfW = TILE_WIDTH * 0.5;
        const halfH = TILE_HEIGHT * 0.5;
        const tileX = (sx / halfW + sy / halfH) * 0.5;
        const tileY = (sy / halfH - sx / halfW) * 0.5;
        const baseX = Math.round(tileX);
        const baseY = Math.round(tileY);
        const byInt = this._ensureLaneIntIndex();
        const direct = byInt.get(((baseX + 1024) << 12) | (baseY + 1024));
        if (direct) return direct;

        let best = null;
        let bestDistSq = 1.15 * 1.15;
        for (let dx = -1; dx <= 1; dx++) {
            const cx = baseX + dx;
            const cxShift = (cx + 1024) << 12;
            for (let dy = -1; dy <= 1; dy++) {
                const candidate = byInt.get(cxShift | (baseY + dy + 1024));
                if (!candidate) continue;
                const ddx = tileX - candidate.tileX;
                const ddy = tileY - candidate.tileY;
                const distSq = ddx * ddx + ddy * ddy;
                if (distSq <= bestDistSq) {
                    best = candidate;
                    bestDistSq = distSq;
                }
            }
        }
        return best;
    },

    _laneSideForSprite(sprite, lane) {
        const vx = Number(sprite?.targetX) - Number(sprite?.x);
        const vy = Number(sprite?.targetY) - Number(sprite?.y);
        const along = vx * lane.tangentX + vy * lane.tangentY;
        if (Math.abs(along) > 0.05) return along >= 0 ? 1 : -1;
        return (this._stableHash(sprite?.agent?.id || sprite?.id || '') % 2) === 0 ? 1 : -1;
    },

    _ensureBridgeTraffic() {
        if (!this.bridgeTiles?.size) return null;
        if (!this._bridgeTraffic) {
            this._bridgeTraffic = new BridgeTrafficController({ bridgeTiles: this.bridgeTiles });
            this._bridgeTrafficSource = this.bridgeTiles;
            this._bridgeTrafficSize = this.bridgeTiles.size;
        } else if (
            this._bridgeTrafficSource !== this.bridgeTiles
            || this._bridgeTrafficSize !== this.bridgeTiles.size
        ) {
            this._bridgeTraffic.setBridgeTiles(this.bridgeTiles);
            this._bridgeTrafficSource = this.bridgeTiles;
            this._bridgeTrafficSize = this.bridgeTiles.size;
        }
        return this._bridgeTraffic;
    },

    // Strict total order for same-direction walkers sharing a bridge span
    // (deck, landing, or approach). Returns true iff `other` strictly precedes
    // `desc` in the bridge zipper order using pure per-agent keys with no
    // pairwise epsilons or zone-dependent offsets:
    //   1. Unheld walkers strictly precede `bridgeHold` walkers.
    //   2. Higher quantized along-span tile progress (`Math.floor(along * 16)`).
    //   3. Closer to the span's canonical directional lane (`bridgeSpanLaneOffset`).
    //   4. Deterministic stable ID tie-break.
    // Because every tuple key depends solely on one walker, the order is
    // irreflexive, antisymmetric, and strictly transitive (a true DAG).
    _isSameDirBridgeLeader(desc, other) {
        if (!desc || !other || !desc.bridgeSpanId || desc.bridgeSpanId !== other.bridgeSpanId) return false;
        if (desc.bridgeDir === 0 || other.bridgeDir !== desc.bridgeDir) return false;
        const aHeld = desc.bridgeHold === true;
        const bHeld = other.bridgeHold === true;
        if (aHeld !== bHeld) return !bHeld;
        const aBucket = Math.floor((desc.bridgeAlongCoord || 0) * 16);
        const bBucket = Math.floor((other.bridgeAlongCoord || 0) * 16);
        if (aBucket !== bBucket) return bBucket > aBucket;
        const desiredCross = desc.bridgeDir * (desc.bridgeSpanLaneOffset || 0);
        const distA = Math.abs((desc.bridgeCrossOffset || 0) - desiredCross);
        const distB = Math.abs((other.bridgeCrossOffset || 0) - desiredCross);
        if (distA !== distB) return distB < distA;
        return String(other.id || '') < String(desc.id || '');
    },

    // Zero-allocation check that a walker's final stop (within the 10 px fan
    // approach band) AND its proposed stride step clear every same-plane truly
    // stationary (`planted && !moving`) body box, so `_fanArrivals` spots never
    // orbit outside ORCA's 23 px disc while never stepping into any body box.
    _isFinalStopClearOfStationary(desc, blocker, agents, activeCount) {
        const sprite = desc?.sprite;
        if (!sprite || (sprite.waypoints?.length > 1)) return false;
        if (!blocker?.other?.planted || blocker.other.sprite?.moving === true) return false;
        if (!Number.isFinite(desc.targetX) || !Number.isFinite(desc.targetY)) return false;
        if (Math.hypot(desc.targetX - desc.x, desc.targetY - desc.y) > PERFORMING_FAN.approachPx) return false;
        const chatPartner = sprite.chatPartner || null;
        const ox = desc.hasStep ? desc.origX : desc.x;
        const oy = desc.hasStep ? desc.origY : desc.y;
        const bins = this._orcaPools?.agents === agents && this._orcaPools.bins;
        const count = bins ? bins.query(desc.targetX, desc.targetY, PERFORMING_FAN.overlapXPx, ox, oy) : activeCount;
        for (let k = 0; k < count; k++) {
            const cand = agents[bins ? bins.hits[k] : k];
            if (!cand || cand === desc || !sharesAvoidancePlane(desc, cand)) continue;
            if (cand.sprite === sprite || cand.sprite === chatPartner) continue;
            if (!cand.planted || cand.sprite?.moving === true) continue;
            if (
                Math.abs(desc.targetX - cand.x) < PERFORMING_FAN.overlapXPx
                && Math.abs(desc.targetY - cand.y) < PERFORMING_FAN.overlapYPx
            ) {
                return false;
            }
            if (
                desc.hasStep
                && Math.abs(ox - cand.x) < PERFORMING_FAN.overlapXPx
                && Math.abs(oy - cand.y) < PERFORMING_FAN.overlapYPx
            ) {
                const curBox = Math.max(
                    Math.abs(desc.x - cand.x) / PERFORMING_FAN.overlapXPx,
                    Math.abs(desc.y - cand.y) / PERFORMING_FAN.overlapYPx,
                );
                const nextBox = Math.max(
                    Math.abs(ox - cand.x) / PERFORMING_FAN.overlapXPx,
                    Math.abs(oy - cand.y) / PERFORMING_FAN.overlapYPx,
                );
                if (nextBox <= curBox) {
                    return false;
                }
            }
        }
        return !desc.hasStep || this._isSpritePositionWalkable(sprite, ox, oy);
    },

    // Asymmetric right-of-way for opposing walkers on a bridge span:
    // the walker already deeper on the deck (higher progress toward its exit)
    // keeps advancing so opposing traffic never freezes symmetrically.
    _hasBridgeRightOfWay(desc, other) {
        if (!desc || !other) return false;
        if (other.planted && other.sprite?.moving !== true) return false;
        const aOnDeck = desc.bridgeZone === 'deck';
        const bOnDeck = other.bridgeZone === 'deck';
        if (aOnDeck && !bOnDeck) return true;
        if (!aOnDeck && bOnDeck) return false;
        if (desc.bridgeSpanId && desc.bridgeSpanId === other.bridgeSpanId) {
            const diff = (desc.bridgeProgress || 0) - (other.bridgeProgress || 0);
            if (Math.abs(diff) > 0.03) return diff > 0;
        }
        return String(desc.id || '') < String(other.id || '');
    },

    // Zero-allocation check for a same-tier ORCA neighbor lying ahead of `desc`
    // within combined body radius (used to hold cleanly in narrow corridors /
    // bridge landings instead of passing through).
    _findNarrowCorridorBlocker(desc, agents, activeCount, outBlocker) {
        if (!desc || !agents || activeCount <= 1) return null;
        let fx = 0;
        let fy = 0;
        if (desc.hasStep) {
            fx = desc.origX - desc.x;
            fy = desc.origY - desc.y;
        }
        let fLen = Math.hypot(fx, fy);
        if (!(fLen > 1e-6) && Number.isFinite(desc.targetX) && Number.isFinite(desc.targetY)) {
            fx = desc.targetX - desc.x;
            fy = desc.targetY - desc.y;
            fLen = Math.hypot(fx, fy);
        }
        if (!(fLen > 1e-6)) return null;
        fx /= fLen;
        fy /= fLen;

        const ax = desc.x;
        const ay = desc.y;
        const aRad = desc.radius;
        const aSprite = desc.sprite;
        const chatPartner = aSprite?.chatPartner || null;

        let bestOther = null;
        let bestDistSq = Infinity;
        const bins = this._orcaPools?.agents === agents && this._orcaPools.bins;
        const count = bins ? bins.query(ax, ay, aRad + bins.maxRadius + (desc.wasYielding ? 4.5 : 0),
            desc.hasStep ? desc.origX : ax, desc.hasStep ? desc.origY : ay) : activeCount;
        let bestIndex = activeCount;
        for (let k = 0; k < count; k++) {
            const j = bins ? bins.hits[k] : k;
            const other = agents[j];
            if (!other || other === desc || !sharesAvoidancePlane(desc, other)) continue;
            if (aSprite && (other.sprite === aSprite || other.sprite === chatPartner)) continue;
            const opposingTwoWay = isOpposingTwoWayBridgePair(desc, other);
            const minOpposingCross = (desc.bridgeZone === 'landing' || other.bridgeZone === 'landing') ? 7.5 : 9.0;
            if (
                opposingTwoWay
                && (desc.bridgeCrossOffset * other.bridgeCrossOffset) <= 0
                && Math.abs(desc.bridgeCrossOffset - other.bridgeCrossOffset) >= minOpposingCross
            ) {
                // Dedicated two-way bridge lanes: opposing walkers cleanly on
                // opposite sides of the centerline glide past without blocking.
                continue;
            }
            // Acyclic zipper order for same-direction walkers on a bridge span:
            // never let a front-most walker yield to a same-direction peer
            // behind or beside it in the landing funnel.
            const sameBridgeDir = Boolean(
                desc.bridgeSpanId
                && other.bridgeSpanId === desc.bridgeSpanId
                && desc.bridgeDir !== 0
                && other.bridgeDir === desc.bridgeDir
                && other.sprite?.moving === true,
            );
            if (sameBridgeDir && !this._isSameDirBridgeLeader(desc, other)) {
                continue;
            }
            const exitingPastHeld = Boolean(
                desc.bridgeSpanId
                && other.bridgeSpanId === desc.bridgeSpanId
                && !desc.bridgeHold
                && other.bridgeHold === true
                && desc.bridgeDir !== 0
                && other.bridgeDir === -desc.bridgeDir
                && (desc.bridgeZone === 'deck' || (desc.bridgeZone === 'landing' && (desc.bridgeProgress || 0) >= 0.5)),
            );
            const rx = other.x - ax;
            const ry = other.y - ay;
            const rawDistSq = rx * rx + ry * ry;
            // Stacked bodies (< 6 px) separate actively instead of freezing in yield.
            if (rawDistSq < 36) continue;
            const sy = ry * ORCA_Y_SCALE;
            const distSq = rx * rx + sy * sy;
            const baseCombR = aRad + other.radius;
            const combR = (opposingTwoWay || exitingPastHeld)
                ? Math.min(baseCombR, ORCA_BRIDGE_PASS_RADIUS * 2)
                : baseCombR;
            // Sustain yield with a 1-stride release margin while holding in
            // `_yieldToLeader` (`wasYielding`) so `_followKnotMs` never resets
            // on the next frame when `_stepStartX` is NaN.
            const effR = desc.wasYielding ? (combR + 4.5) : combR;
            const effRSq = effR * effR;
            let inRange = distSq <= effRSq;
            if (!inRange && desc.hasStep) {
                const srx = other.x - desc.origX;
                const sry = (other.y - desc.origY) * ORCA_Y_SCALE;
                if (srx * srx + sry * sry < combR * combR) inRange = true;
            }
            if (!inRange) continue;
            const rawDist = Math.sqrt(rawDistSq);
            if ((rx * fx + ry * fy) < 0.35 * rawDist) continue;
            // Equal distances retain the original descriptor order across bins.
            if (distSq < bestDistSq || (distSq === bestDistSq && j < bestIndex)) {
                bestIndex = j;
                bestDistSq = distSq;
                bestOther = other;
            }
        }
        if (!bestOther) return null;

        let sameDirection = false;
        if (!bestOther.planted && !bestOther.sprite?._followYield) {
            const bSpd = Math.hypot(bestOther.vx || 0, bestOther.vy || 0);
            if (bSpd > 1e-3 && ((bestOther.vx * fx + bestOther.vy * fy) / bSpd) > 0.35) {
                sameDirection = true;
            }
        } else if (
            desc.bridgeSpanId
            && bestOther.bridgeSpanId === desc.bridgeSpanId
            && desc.bridgeDir !== 0
            && bestOther.bridgeDir === desc.bridgeDir
            && bestOther.sprite?.moving === true
            && bestOther.sprite?._followYield !== 'knot'
            && !(desc.bridgeZone === 'deck' && bestOther.bridgeHold === true)
            && this._isSameDirBridgeLeader(desc, bestOther)
        ) {
            // A same-direction leader strictly ahead in the acyclic bridge order
            // (and not itself knotted or blocking a deck walker while bridge-held)
            // is a file blocker.
            sameDirection = true;
        }
        outBlocker.other = bestOther;
        outBlocker.distSq = bestDistSq;
        outBlocker.sameDirection = sameDirection;
        return outBlocker;
    },

    // Zero-allocation pure-perpendicular corridor-width probe: returns the clear
    // away side (+1 or -1) if at least one lateral stride perpendicular to the
    // walker's heading is walkable and clear of neighbors; returns 0 only in a
    // genuine narrow corridor or wall-pinched landing where the walker must yield.
    _hasLateralBypassRoom(desc, blocker, agents, activeCount) {
        const sprite = desc.sprite;
        const other = blocker?.other;
        if (!sprite || !other) return 0;
        let dx = desc.hasStep ? (desc.origX - desc.x) : ((Number.isFinite(desc.targetX) ? desc.targetX : desc.x) - desc.x);
        let dy = desc.hasStep ? (desc.origY - desc.y) : ((Number.isFinite(desc.targetY) ? desc.targetY : desc.y) - desc.y);
        let len = Math.hypot(dx, dy);
        if (!(len > 1e-6)) {
            dx = (Number.isFinite(desc.targetX) ? desc.targetX : desc.x) - desc.x;
            dy = (Number.isFinite(desc.targetY) ? desc.targetY : desc.y) - desc.y;
            len = Math.hypot(dx, dy);
            if (!(len > 1e-6)) return 0;
        }
        const fx = dx / len;
        const fy = dy / len;
        const px = -fy;
        const py = fx;
        const dotPerp = (other.x - desc.x) * px + (other.y - desc.y) * py;
        const awaySide = dotPerp >= 0 ? -1 : 1;
        const probeDist = 4.5;
        const selfR = desc.radius || ORCA_AGENT_RADIUS;

        for (let pass = 0; pass < 2; pass++) {
            const side = pass === 0 ? awaySide : -awaySide;
            const lx = desc.x + px * side * probeDist;
            const ly = desc.y + py * side * probeDist;
            if (!this._isSpritePositionWalkable(sprite, lx, ly)) continue;
            const bdx = other.x - lx;
            const bdy = (other.y - ly) * ORCA_Y_SCALE;
            if (bdx * bdx + bdy * bdy < blocker.distSq) continue;
            let sideClear = true;
            const bins = this._orcaPools?.agents === agents && this._orcaPools.bins;
            const count = bins ? bins.query(lx, ly, (selfR + bins.maxRadius) * 0.85) : activeCount;
            for (let k = 0; k < count; k++) {
                const cand = agents[bins ? bins.hits[k] : k];
                if (!cand || cand === desc || cand === other) continue;
                if (!sharesAvoidancePlane(desc, cand)) continue;
                const cdx = cand.x - lx;
                const cdy = (cand.y - ly) * ORCA_Y_SCALE;
                const curDx = cand.x - desc.x;
                const curDy = (cand.y - desc.y) * ORCA_Y_SCALE;
                const nextSq = cdx * cdx + cdy * cdy;
                const curSq = curDx * curDx + curDy * curDy;
                const minSep = (selfR + (cand.radius || ORCA_AGENT_RADIUS)) * 0.85;
                if (nextSq < minSep * minSep && nextSq < curSq) {
                    sideClear = false;
                    break;
                }
            }
            if (sideClear) return side;
        }
        return 0;
    },

    // W5-C — lazy-initialized preallocated pools for the 2D ORCA crowd solver.
    // Reused across frames (zero per-frame heap allocations) and safe on
    // `Object.create(IsometricRenderer.prototype)` test harnesses.
    _ensureOrcaPools() {
        if (this._orcaPools) return this._orcaPools;
        // VisitTileAllocator.js contract: walkers may pass road-edge fixtures
        // (`FIXTURE_FEET` restricts standing/fanning places only, not road
        // transit). Only live wildlife and explicit dynamic obstacles enter
        // ORCA's solid-disc obstacle list so lanterns, stalls, and bridge
        // posts never trap walkers on narrow corridors.
        const obstacles = [];
        const pools = {
            pool: [],
            agents: [],
            activeCount: 0,
            obstacles,
            staticFixtureCount: 0,
            wildlifePool: [],
            seenSet: new Set(),
            strideBins: new StrideBins(),
            bins: null,
            // Roster size/revision the bins cover whole, or -1 when they skip a body.
            binnedRoster: -1,
            binnedRosterRevision: -1,
            binnedRosterMap: null,
            nextPhase: 0,
            scratchSteer: { x: 0, y: 0 },
            scratchBlocker: { other: null, distSq: Infinity, sameDirection: false },
            scratchOutVel: new Float64Array(2),
            scratchPrefVel: new Float64Array(2),
            compatNeighbors: [],
            compatSolveOptions: { dt: 1 / 60, maxSpeed: 60, neighborCount: 0 },
            frameWalkClamps: 0,
            stats: {
                frames: 0,
                agents: 0,
                moving: 0,
                planted: 0,
                obstacles: 0,
                lines: 0,
                totalLines: 0,
                maxAgents: 0,
                strideAdjustments: 0,
                walkClamps: 0,
                waypointAdvances: 0,
                swingArcs: 0,
                poolCapacity: 0,
                heldSolves: 0,
                tau: ORCA_TAU,
                tauObst: ORCA_TAU_OBST,
                yScale: ORCA_Y_SCALE,
            },
            stepOptions: null,
        };
        const steerStride = (desc, x, y) => {
            pools.bins?.advance(desc);
            return strideSteer(this, pools, desc, x, y);
        };
        const isWalkable = (desc, x, y) => {
            const sprite = desc.sprite;
            return !sprite || this._isSpritePositionWalkable(sprite, x, y);
        };
        pools.stepOptions = {
            dt: 1 / 60,
            integrate: true,
            contextSteering: true,
            arrivalRadius: 0.05,
            queryCells: 1,
            strideSteer: steerStride,
            isWalkable,
        };
        this._orcaPools = pools;
        return pools;
    },

    _acquireOrcaDescriptor(pools, index) {
        let desc = pools.pool[index];
        if (!desc) {
            desc = {
                id: '',
                sprite: null,
                x: 0,
                y: 0,
                startX: 0,
                startY: 0,
                vx: 0,
                vy: 0,
                targetX: NaN,
                targetY: NaN,
                gaitSpeed: 45,
                radius: ORCA_AGENT_RADIUS,
                planted: false,
                surfaceTier: 0,
                swingActive: false,
                swingRadius: ORCA_SWING_RADIUS,
                swingX: NaN,
                swingY: NaN,
                swingOffsetX: NaN,
                swingOffsetY: NaN,
                direction: 's',
                hasStep: false,
                stepLength: 0,
                origX: 0,
                origY: 0,
                wasYielding: false,
                yieldHold: false,
                yieldKind: false,
                holdVelocity: null,
                heldVx: 0,
                heldVy: 0,
                nearestSq: Infinity,
                supportH: 0,
                bridgeSpanId: null,
                bridgeMode: null,
                bridgeDir: 0,
                bridgeZone: null,
                bridgeProgress: 0,
                bridgeAlongCoord: 0,
                bridgeTangentX: 0,
                bridgeTangentY: 0,
                bridgePerpX: 0,
                bridgePerpY: 0,
                bridgeLaneOffset: 0,
                bridgeSpanLaneOffset: 0,
                bridgeCrossOffset: 0,
                bridgeHold: false,
            };
            pools.pool[index] = desc;
            pools.stats.poolCapacity = pools.pool.length;
        }
        return desc;
    },

    _populateOrcaObstacles(pools, extraObstacles = null) {
        const obstacles = pools.obstacles;
        const includeFixtures = this._disableStaticOrcaFixtures !== true;
        obstacles.length = includeFixtures ? pools.staticFixtureCount : 0;
        let wildlifeIdx = 0;

        const wildlife = this.wildlifeRenderer;
        const livestock = wildlife?._livestockPoses;
        if (Array.isArray(livestock)) {
            for (let i = 0; i < livestock.length; i++) {
                const pose = livestock[i];
                if (!pose || !pose.route || !(pose.alpha > 0.05)) continue;
                if (!Number.isFinite(pose.x) || !Number.isFinite(pose.y)) continue;
                let obs = pools.wildlifePool[wildlifeIdx];
                if (!obs) {
                    obs = { x: 0, y: 0, radius: 10, tau: ORCA_TAU_OBST, surfaceTier: 0, kind: 'wildlife' };
                    pools.wildlifePool[wildlifeIdx] = obs;
                }
                wildlifeIdx++;
                obs.x = pose.x;
                obs.y = pose.y;
                obs.radius = 10;
                obs.surfaceTier = 0;
                obstacles.push(obs);
            }
        }
        const deer = wildlife?._deerPose;
        if (deer && deer.walking && deer.alpha > 0.05) {
            const dx = Number.isFinite(deer.x)
                ? deer.x
                : (Number.isFinite(deer.tileX) && Number.isFinite(deer.tileY)
                    ? (deer.tileX - deer.tileY) * (TILE_WIDTH * 0.5)
                    : NaN);
            const dy = Number.isFinite(deer.y)
                ? deer.y
                : (Number.isFinite(deer.tileX) && Number.isFinite(deer.tileY)
                    ? (deer.tileX + deer.tileY) * (TILE_HEIGHT * 0.5)
                    : NaN);
            if (Number.isFinite(dx) && Number.isFinite(dy)) {
                let obs = pools.wildlifePool[wildlifeIdx];
                if (!obs) {
                    obs = { x: 0, y: 0, radius: 11, tau: ORCA_TAU_OBST, surfaceTier: 0, kind: 'wildlife' };
                    pools.wildlifePool[wildlifeIdx] = obs;
                }
                wildlifeIdx++;
                obs.x = dx;
                obs.y = dy;
                obs.radius = 11;
                obs.surfaceTier = 0;
                obstacles.push(obs);
            }
        }
        if (Array.isArray(extraObstacles)) {
            for (let i = 0; i < extraObstacles.length; i++) {
                if (extraObstacles[i]) obstacles.push(extraObstacles[i]);
            }
        }
        return obstacles;
    },

    _fillOrcaDescriptor(desc, sprite, forcePlanted, dtSec, fallbackIdx) {
        const hasSteerFn = typeof sprite.steeredPosition === 'function';
        const planted = forcePlanted
            || sprite.planted === true
            || sprite.moving === false
            || sprite.chatting === true
            || sprite._stopLookActiveMs > 0
            || Boolean(sprite.isArrivalPending?.())
            || (hasSteerFn && !Number.isFinite(sprite._stepStartX));

        const hasStep = !planted
            && Number.isFinite(sprite._stepStartX)
            && Number.isFinite(sprite._stepStartY)
            && Number(sprite._stepLength) > 0;
        const baseX = hasStep ? sprite._stepStartX : (Number.isFinite(sprite.x) ? sprite.x : 0);
        const baseY = hasStep ? sprite._stepStartY : (Number.isFinite(sprite.y) ? sprite.y : 0);
        const origX = Number.isFinite(sprite.x) ? sprite.x : baseX;
        const origY = Number.isFinite(sprite.y) ? sprite.y : baseY;

        let gaitSpeed = 45;
        if (Number.isFinite(sprite.gaitSpeed) && sprite.gaitSpeed > 0) {
            gaitSpeed = sprite.gaitSpeed;
        } else if (Number.isFinite(sprite._gaitSpeed) && sprite._gaitSpeed > 0) {
            gaitSpeed = sprite._gaitSpeed <= 10 ? sprite._gaitSpeed * 60 : sprite._gaitSpeed;
        } else if (hasStep) {
            gaitSpeed = sprite._stepLength / dtSec;
        } else if (Number.isFinite(sprite.maxSpeed) && sprite.maxSpeed > 0) {
            gaitSpeed = sprite.maxSpeed;
        }

        let tx = Number(sprite.targetX);
        let ty = Number(sprite.targetY);
        // Fold road/bridge lane lateral bias into Context Steering desired target.
        if (
            !planted
            && Number.isFinite(tx)
            && Number.isFinite(ty)
            && this._laneTiles?.size > 0
            && !sprite.chatPartner
            && !sprite.chatting
        ) {
            const toTargetDist = Math.hypot(tx - baseX, ty - baseY);
            if (toTargetDist > LANE_STEERING.arrivalDistancePx) {
                const lane = this._laneInfoForSprite(sprite);
                if (lane) {
                    const side = this._laneSideForSprite(sprite, lane);
                    const centerX = (lane.tileX - lane.tileY) * (TILE_WIDTH * 0.5);
                    const centerY = (lane.tileX + lane.tileY) * (TILE_HEIGHT * 0.5);
                    const currentOffset = (baseX - centerX) * lane.perpX + (baseY - centerY) * lane.perpY;
                    const desiredOffset = lane.laneOffset * side;
                    const correction = desiredOffset - currentOffset;
                    if (Math.abs(correction) >= LANE_STEERING.minimumCorrectionPx) {
                        const nudge = Math.max(-6, Math.min(6, correction));
                        tx += lane.perpX * nudge;
                        ty += lane.perpY * nudge;
                        this._markLaneDiscipline(sprite, lane.tileKey, side, desiredOffset);
                        if (this._localAvoidanceMetrics) this._localAvoidanceMetrics.laneCorrections++;
                    } else {
                        this._markLaneDiscipline(sprite, lane.tileKey, side, desiredOffset);
                    }
                } else {
                    sprite._laneDiscipline = null;
                }
            } else {
                sprite._laneDiscipline = null;
            }
        }

        let vx = 0;
        let vy = 0;
        if (!planted) {
            if (Number.isFinite(sprite._orcaVx) && Number.isFinite(sprite._orcaVy)) {
                vx = sprite._orcaVx;
                vy = sprite._orcaVy;
            } else if (hasStep) {
                vx = (origX - baseX) / dtSec;
                vy = (origY - baseY) / dtSec;
            } else if (Number.isFinite(sprite.vx) && Number.isFinite(sprite.vy)) {
                vx = sprite.vx;
                vy = sprite.vy;
            } else if (Number.isFinite(tx) && Number.isFinite(ty)) {
                const dx = tx - baseX;
                const dy = ty - baseY;
                const dist = Math.hypot(dx, dy);
                if (dist > 1e-4) {
                    vx = (dx / dist) * gaitSpeed;
                    vy = (dy / dist) * gaitSpeed;
                }
            }
        }

        const poseCell = sprite._poseCell;
        const swingActive = sprite.swingActive === true
            || (sprite.activePose === 'strike'
                && Number.isFinite(sprite.poseFrame)
                && Number.isFinite(sprite.contactFrame)
                && Math.abs(sprite.poseFrame - sprite.contactFrame) <= 1)
            || (poseCell?.source === 'strip' && poseCell?.group === 'strike');

        desc.id = this._spriteStableId(sprite, fallbackIdx);
        desc.sprite = sprite;
        desc.x = baseX;
        desc.y = baseY;
        desc.startX = baseX;
        desc.startY = baseY;
        desc.vx = vx;
        desc.vy = vy;
        desc.targetX = tx;
        desc.targetY = ty;
        desc.gaitSpeed = gaitSpeed;
        desc.radius = Number.isFinite(sprite.orcaRadius) && sprite.orcaRadius > 0
            ? sprite.orcaRadius
            : (Number.isFinite(sprite.radius) && sprite.radius > 0 ? sprite.radius : ORCA_AGENT_RADIUS);
        desc.planted = planted;
        // True multi-level terrain support height only — never bridge arch visual
        // lift over water (`getBridgeLift`), which otherwise blinds ORCA between
        // walkers at different heights on the same sloped bridge stairs.
        desc.supportH = this.surfaceRegistry
            ? (supportHeight(worldTileX(baseX, baseY), worldTileY(baseX, baseY), this.surfaceRegistry, sprite.surfaceId) ?? 0)
            : (Number.isFinite(sprite.supportH) ? sprite.supportH : 0);
        desc.surfaceTier = Number.isFinite(sprite.surfaceTier)
            ? sprite.surfaceTier
            : (Number.isFinite(sprite.agent?.surfaceTier) ? sprite.agent.surfaceTier : 0);
        desc.swingActive = swingActive;
        desc.swingRadius = Number.isFinite(sprite.swingRadius) && sprite.swingRadius > 0
            ? sprite.swingRadius
            : ORCA_SWING_RADIUS;
        desc.swingX = Number.isFinite(sprite.swingX) ? sprite.swingX : NaN;
        desc.swingY = Number.isFinite(sprite.swingY) ? sprite.swingY : NaN;
        desc.swingOffsetX = Number.isFinite(sprite.swingOffsetX) ? sprite.swingOffsetX : NaN;
        desc.swingOffsetY = Number.isFinite(sprite.swingOffsetY) ? sprite.swingOffsetY : NaN;
        // SpriteSheet.DIRECTIONS is ['s','se','e','ne','n','nw','w','sw'],
        // whereas CrowdOrca.DIR_X/Y is compass E..NE; always pass short direction
        // name so strike-swing discs align on all 8 facings.
        desc.direction = typeof sprite.direction === 'number'
            ? (DIRECTIONS[sprite.direction] || 's')
            : (sprite.direction || 's');
        desc.hasStep = hasStep;
        desc.stepLength = hasStep ? sprite._stepLength : 0;
        desc.origX = origX;
        desc.origY = origY;
        desc.wasYielding = false;
        desc.yieldHold = false;
        desc.yieldKind = false;
        desc.holdVelocity = null;
        // Clear pooled bridge fields so compatibility callers (e.g.
        // `_steerAroundStanding`) never inherit stale bridge metadata.
        desc.bridgeSpanId = null;
        desc.bridgeMode = null;
        desc.bridgeDir = 0;
        desc.bridgeZone = null;
        desc.bridgeProgress = 0;
        desc.bridgeAlongCoord = 0;
        desc.bridgeTangentX = 0;
        desc.bridgeTangentY = 0;
        desc.bridgePerpX = 0;
        desc.bridgePerpY = 0;
        desc.bridgeLaneOffset = 0;
        desc.bridgeSpanLaneOffset = 0;
        desc.bridgeCrossOffset = 0;
        desc.bridgeHold = false;
        return desc;
    },

    _markLaneDiscipline(sprite, tileKey, side, offsetPx) {
        const mark = sprite._laneDisciplineMark ||= { tileKey: '', side: 0, offsetPx: 0 };
        mark.tileKey = tileKey;
        mark.side = side;
        mark.offsetPx = offsetPx;
        sprite._laneDiscipline = mark;
    },

    // V7 — steering proposes a position; the body keeps its stride. A sprite
    // that stepped this refresh takes the proposal's course at its own step
    // length (AgentSprite.steeredPosition), so crowd nudges never break the
    // 4.5 px walk frame; one that did not step (a start beat, a pivot, a
    // stop, a look at a landmark) is not moved at all, so nothing skates.
    // Null = leave it.
    _strideKeptSteer(sprite, proposed) {
        if (sprite?._stopLookActiveMs > 0) return null;
        if (typeof sprite?.steeredPosition !== 'function') return proposed;
        return sprite.steeredPosition(proposed.x, proposed.y);
    },

    // W5-C — allocation-free 2D ORCA crowd step (`CrowdOrca.stepCrowdOrca`).
    // Replaces legacy reactive avoidance, follow-gap queues, landing hops, and
    // stack fans while preserving V7 stride lock, WalkClearance walkability,
    // planted immobility, and 10 px final arrival fanning.
    _stepOrcaCrowd(movingSprites, dt = 16, extraObstacles = null) {
        const pools = this._ensureOrcaPools();
        const metrics = this._localAvoidanceMetrics || (this._localAvoidanceMetrics = {
            laneCorrections: 0,
            separationPushes: 0,
            zeroDistancePairs: 0,
            progressClamps: 0,
            orcaFrames: 0,
            orcaLines: 0,
            strideAdjustments: 0,
            walkClamps: 0,
            waypointAdvances: 0,
        });
        const agents = pools.agents;
        const seen = pools.seenSet;
        agents.length = 0;
        seen.clear();
        pools.frameWalkClamps = 0;

        const dtMs = Math.max(1, Math.min(100, Number(dt) || 16.67));
        const dtSec = dtMs / 1000;
        let activeCount = 0;
        let movingCount = 0;
        let plantedCount = 0;
        let swingArcCount = 0;

        if (movingSprites?.length) {
            for (let i = 0; i < movingSprites.length; i++) {
                const sprite = movingSprites[i];
                if (!sprite || seen.has(sprite)) continue;
                seen.add(sprite);
                const wasYielding = Boolean(sprite._followYield);
                // Clear legacy reactive queue flags cleanly (re-asserted below if still blocked).
                sprite._followGap = false;
                sprite._followYield = false;
                const desc = this._acquireOrcaDescriptor(pools, activeCount);
                this._fillOrcaDescriptor(desc, sprite, false, dtSec, activeCount);
                desc.wasYielding = wasYielding;
                agents[activeCount++] = desc;
                if (desc.planted) plantedCount++;
                else movingCount++;
                if (desc.swingActive) swingArcCount++;
            }
        }

        if (this.agentSprites?.size > 0) {
            for (const sprite of this.agentSprites.values()) {
                if (!sprite || seen.has(sprite)) continue;
                // Keep walkers already inside the gate channel as solid ORCA
                // obstacles so approaching crowds don't pile at the gatehouse;
                // skip only hidden arrival-pending or archive-fading sprites.
                if (sprite.isArrivalPending?.() || sprite._archiveAnim) continue;
                seen.add(sprite);
                const desc = this._acquireOrcaDescriptor(pools, activeCount);
                this._fillOrcaDescriptor(desc, sprite, true, dtSec, activeCount);
                agents[activeCount++] = desc;
                plantedCount++;
                if (desc.swingActive) swingArcCount++;
            }
        }

        pools.activeCount = activeCount;

        // Design C — update hybrid bridge circulation controller before ORCA so
        // every descriptor carries its span/mode/lane metadata and platoon /
        // T-junction holds pause cleanly off the deck.
        const bridgeTraffic = this._ensureBridgeTraffic();
        if (bridgeTraffic) {
            bridgeTraffic.update(agents, activeCount, dtMs);
            for (let i = 0; i < activeCount; i++) {
                const desc = agents[i];
                const sprite = desc.sprite;
                if (!desc.bridgeHold || !sprite || !sprite.moving) continue;
                sprite._followYield = 'bridge';
                if ((sprite._followYieldMs || 0) < 0) sprite._followYieldMs = 0;
                desc.yieldHold = true;
                desc.yieldKind = 'bridge';
                undoHeldStride(sprite);
                if (!desc.planted) {
                    sprite.x = desc.startX;
                    sprite.y = desc.startY;
                    desc.x = desc.startX;
                    desc.y = desc.startY;
                    desc.vx = 0;
                    desc.vy = 0;
                    desc.planted = true;
                    movingCount--;
                    plantedCount++;
                }
                sprite._orcaVx = 0;
                sprite._orcaVy = 0;
                if (Number.isFinite(sprite.vx)) sprite.vx = 0;
                if (Number.isFinite(sprite.vy)) sprite.vy = 0;
            }
        }
        const bins = pools.bins = activeCount >= 16 ? pools.strideBins : null;
        bins?.build(agents);
        pools.binnedRoster = -1;
        if (bridgeTraffic) {
            // Smooth same-lane headway speed-matching on bridges: match the
            // nearest forward same-lane leader's gait rung before hard-yielding.
            const gapReach = ORCA_AGENT_RADIUS * 2.0 + 14;
            const gapReachSq = gapReach * gapReach;
            for (let i = 0; i < activeCount; i++) {
                const desc = agents[i];
                const sprite = desc.sprite;
                if (desc.planted || !sprite || !desc.bridgeSpanId || desc.bridgeDir === 0) continue;
                const tx = desc.bridgeDir * desc.bridgeTangentX;
                const ty = desc.bridgeDir * desc.bridgeTangentY;
                let nearestAlong = Infinity;
                let nearestGapSpeed = false;
                let nearestIndex = activeCount;
                const count = bins ? bins.query(desc.x, desc.y, gapReach) : activeCount;
                for (let k = 0; k < count; k++) {
                    const j = bins ? bins.hits[k] : k;
                    if (j === i) continue;
                    const other = agents[j];
                    if (
                        !other
                        || other.bridgeSpanId !== desc.bridgeSpanId
                        || other.bridgeDir !== desc.bridgeDir
                        || Math.abs(desc.bridgeCrossOffset - other.bridgeCrossOffset) >= 10
                    ) continue;
                    const rx = other.x - desc.x;
                    const ry = other.y - desc.y;
                    const along = rx * tx + ry * ty;
                    if (along <= 0 || along > nearestAlong || (along === nearestAlong && j >= nearestIndex)) continue;
                    const sy = ry * ORCA_Y_SCALE;
                    if (rx * rx + sy * sy <= gapReachSq) {
                        nearestIndex = j;
                        nearestAlong = along;
                        nearestGapSpeed = other.sprite?._gaitSpeed || true;
                    }
                }
                if (nearestGapSpeed !== false) {
                    sprite._followGap = nearestGapSpeed;
                }
            }
        }

        // Sustain narrow-corridor contact-frame yield for sprites holding in
        // AgentSprite._yieldToLeader ONLY while their blocker remains ahead and
        // no clear perpendicular lateral bypass exists (bounded by _yieldToLeader's knot timeout).
        for (let i = 0; i < activeCount; i++) {
            const desc = agents[i];
            const sprite = desc.sprite;
            if (desc.bridgeHold) continue;
            if (!desc.wasYielding || !desc.planted || !sprite || !sprite.moving) continue;
            if ((sprite._followYieldMs || 0) < 0) continue;
            const blocker = this._findNarrowCorridorBlocker(desc, agents, activeCount, pools.scratchBlocker);
            if (!blocker) continue;
            if (this._isFinalStopClearOfStationary(desc, blocker, agents, activeCount)) {
                continue;
            }
            const onBridgeCorridor = Boolean(desc.bridgeSpanId)
                && (desc.bridgeZone === 'deck' || (desc.bridgeZone === 'landing' && desc.bridgeProgress < 0.5));
            const exitingPastHeld = Boolean(desc.bridgeSpanId)
                && desc.bridgeZone === 'landing'
                && desc.bridgeProgress >= 0.5
                && blocker.other?.bridgeSpanId === desc.bridgeSpanId
                && blocker.other?.bridgeHold === true;
            if (!blocker.sameDirection && (exitingPastHeld || (onBridgeCorridor && this._hasBridgeRightOfWay(desc, blocker.other)))) {
                continue;
            }
            if (onBridgeCorridor || this._hasLateralBypassRoom(desc, blocker, agents, activeCount) === 0) {
                sprite._followYield = blocker.sameDirection ? true : 'knot';
            }
        }

        const obstacles = this._populateOrcaObstacles(pools, extraObstacles);
        let lines = 0;
        let adjustments = 0;
        let waypointAdvances = 0;
        let held = 0;

        if (movingCount > 0) {
            held = holdClearSolves(pools, activeCount, dtMs);
            pools.stepOptions.dt = dtSec;
            lines = stepCrowdOrca(agents, dtSec, obstacles, pools.stepOptions);
            bins?.advance(null);

            const obstructRadius = ORCA_AGENT_RADIUS * 2.0;
            const obstructRadiusSq = obstructRadius * obstructRadius;
            const halfW = TILE_WIDTH * 0.5;
            const halfH = TILE_HEIGHT * 0.5;

            for (let i = 0; i < activeCount; i++) {
                const desc = agents[i];
                const sprite = desc.sprite;
                if (!sprite) continue;
                // If steering keeps returning a walker to the same
                // narrow bank, follow its legal route until it clears
                // the bend. Traffic holds above always take precedence.
                const goal = sprite.waypoints?.[0];
                const distance = Math.hypot(sprite.targetX - desc.origX, sprite.targetY - desc.origY);
                if (sprite._steeringGoal !== goal || distance < sprite._steeringBest - 2) {
                    sprite._steeringGoal = goal;
                    sprite._steeringBest = distance;
                    sprite._steeringStallMs = 0;
                } else if (goal && (desc.hasStep || desc.wasYielding)) {
                    sprite._steeringStallMs = (sprite._steeringStallMs || 0) + dtMs;
                }
                if (desc.planted || isAgentPlanted(desc)) {
                    sprite._orcaVx = 0;
                    sprite._orcaVy = 0;
                    if (Number.isFinite(sprite.vx)) sprite.vx = 0;
                    if (Number.isFinite(sprite.vy)) sprite.vy = 0;
                    continue;
                }
                if (desc.holdVelocity === false) {
                    const solve = sprite._orcaSolve ||= {
                        phase: (pools.nextPhase ^= 1), frame: 0, vx: 0, vy: 0, nearestSq: 0, targetX: NaN, targetY: NaN,
                    };
                    solve.frame = pools.stats.frames;
                    solve.vx = desc.heldVx;
                    solve.vy = desc.heldVy;
                    solve.nearestSq = desc.nearestSq;
                    solve.targetX = sprite.targetX;
                    solve.targetY = sprite.targetY;
                }

                let finalX;
                let finalY;
                if (desc.yieldHold) {
                    // Narrow-corridor contact-frame yield: hold at pre-step start
                    // and pause AgentSprite's walk stride cleanly via `_followYield`.
                    finalX = desc.startX;
                    finalY = desc.startY;
                    undoHeldStride(sprite);
                    sprite._followYield = desc.yieldKind || 'knot';
                } else {
                    // Never rewind a sprite that already stepped in AgentSprite.update()
                    // back to its pre-step start when ORCA declined to integrate.
                    const stepMoved = desc.hasStep && Number.isFinite(sprite._stepStartX)
                        ? Math.hypot(desc.x - sprite._stepStartX, desc.y - sprite._stepStartY)
                        : 1;
                    const keepStep = desc.hasStep && (stepMoved < 1e-5 || sprite._steeringStallMs >= 500)
                        && this._isSpritePositionWalkable(sprite, desc.origX, desc.origY);
                    finalX = keepStep ? desc.origX : desc.x;
                    finalY = keepStep ? desc.origY : desc.y;
                }

                // Store actual realized velocity rather than raw unclamped solver velocity.
                const refStartX = desc.hasStep && Number.isFinite(sprite._stepStartX) ? sprite._stepStartX : desc.startX;
                const refStartY = desc.hasStep && Number.isFinite(sprite._stepStartY) ? sprite._stepStartY : desc.startY;
                const realVx = (finalX - refStartX) / dtSec;
                const realVy = (finalY - refStartY) / dtSec;
                sprite._orcaVx = realVx;
                sprite._orcaVy = realVy;
                if (Number.isFinite(sprite.vx)) sprite.vx = realVx;
                if (Number.isFinite(sprite.vy)) sprite.vy = realVy;

                if (Math.hypot(finalX - desc.origX, finalY - desc.origY) > 0.001) {
                    adjustments++;
                }
                sprite.x = finalX;
                sprite.y = finalY;

                // Advance past an obstructed or bypassed non-crossing intermediate
                // waypoint as soon as the line to the next waypoint is walkable so
                // walkers never backtrack or orbit a waypoint they already passed.
                if (Array.isArray(sprite.waypoints) && sprite.waypoints.length > 1) {
                    const distToWp = Math.hypot(sprite.targetX - sprite.x, sprite.targetY - sprite.y);
                    let shouldAdvance = distToWp <= 14;
                    if (!shouldAdvance) {
                        const count = bins ? bins.query(sprite.targetX, sprite.targetY, obstructRadius) : activeCount;
                        for (let k = 0; k < count; k++) {
                            const j = bins ? bins.hits[k] : k;
                            if (j === i) continue;
                            const other = agents[j];
                            if (!other.planted || !sharesAvoidancePlane(desc, other)) continue;
                            const dx = sprite.targetX - other.x;
                            const dy = (sprite.targetY - other.y) * ORCA_Y_SCALE;
                            if (dx * dx + dy * dy < obstructRadiusSq) {
                                shouldAdvance = true;
                                break;
                            }
                        }
                    }
                    if (shouldAdvance) {
                        const nextWp = sprite.waypoints[1];
                        const crossingMap = sprite._crossingTiles?.();
                        let onCrossing = false;
                        if (crossingMap?.size) {
                            const wtx = Math.round((sprite.targetX / halfW + sprite.targetY / halfH) * 0.5);
                            const wty = Math.round((sprite.targetY / halfH - sprite.targetX / halfW) * 0.5);
                            const crossingInts = this._getCrossingIntSet(crossingMap);
                            onCrossing = Boolean(crossingInts?.has(((wtx + 1024) << 12) | (wty + 1024)));
                        }
                        let canAdvanceCrossing = false;
                        if (onCrossing && nextWp && desc.bridgeDir !== 0 && (desc.bridgeZone === 'deck' || desc.bridgeZone === 'landing')) {
                            const travelX = desc.bridgeDir * desc.bridgeTangentX;
                            const travelY = desc.bridgeDir * desc.bridgeTangentY;
                            const pastPlane = (sprite.x - sprite.targetX) * travelX + (sprite.y - sprite.targetY) * travelY >= -4;
                            const nextAhead = (nextWp.x - sprite.targetX) * travelX + (nextWp.y - sprite.targetY) * travelY > 4;
                            canAdvanceCrossing = pastPlane && nextAhead;
                        }
                        if ((!onCrossing || canAdvanceCrossing) && nextWp && sprite._isScreenSegmentWalkable?.(sprite.x, sprite.y, nextWp.x, nextWp.y)) {
                            sprite.waypoints.shift();
                            sprite.targetX = nextWp.x;
                            sprite.targetY = nextWp.y;
                            waypointAdvances++;
                        }
                    }
                }
            }
        }

        const stats = pools.stats;
        stats.frames++;
        stats.agents = activeCount;
        stats.moving = movingCount;
        stats.planted = plantedCount;
        stats.obstacles = obstacles.length;
        stats.lines = lines;
        stats.totalLines += lines;
        if (activeCount > stats.maxAgents) stats.maxAgents = activeCount;
        stats.strideAdjustments += adjustments;
        stats.walkClamps += pools.frameWalkClamps;
        stats.waypointAdvances += waypointAdvances;
        stats.swingArcs = swingArcCount;
        stats.poolCapacity = pools.pool.length;
        stats.heldSolves = held;

        metrics.orcaFrames = (metrics.orcaFrames || 0) + 1;
        metrics.orcaLines = (metrics.orcaLines || 0) + lines;
        metrics.strideAdjustments = (metrics.strideAdjustments || 0) + adjustments;
        metrics.walkClamps = (metrics.walkClamps || 0) + pools.frameWalkClamps;
        metrics.waypointAdvances = (metrics.waypointAdvances || 0) + waypointAdvances;
        if (adjustments > 0) {
            metrics.separationPushes = (metrics.separationPushes || 0) + adjustments;
            this._markSpritesDirty();
        }

        if (movingSprites?.length) {
            this._fanArrivals(movingSprites);
        }
        releaseOrcaSprites(pools, activeCount, this.agentSprites);
        return lines;
    },

    _applyLocalAvoidance(movingSprites, dt = 16, extraObstacles = null) {
        return this._stepOrcaCrowd(movingSprites, dt, extraObstacles);
    },

    getCrowdOrcaDiagnostics() {
        const stats = this._orcaPools?.stats;
        if (!stats) {
            return {
                frames: 0,
                agents: 0,
                moving: 0,
                planted: 0,
                obstacles: 0,
                lines: 0,
                totalLines: 0,
                maxAgents: 0,
                strideAdjustments: 0,
                walkClamps: 0,
                waypointAdvances: 0,
                swingArcs: 0,
                poolCapacity: 0,
                heldSolves: 0,
                tau: ORCA_TAU,
                tauObst: ORCA_TAU_OBST,
                yScale: ORCA_Y_SCALE,
            };
        }
        return { ...stats };
    },

    getBridgeTrafficDiagnostics() {
        return this._bridgeTraffic ? this._bridgeTraffic.getDiagnostics() : null;
    },

    // W5-C — thin ORCA-backed compatibility delegate for direct standing-avoidance
    // callers; live simulation runs all planted + moving bodies inside `_stepOrcaCrowd`.
    _steerAroundStanding(movingSprites, headings) {
        if (!movingSprites?.length || !this.agentSprites?.size) return 0;
        const pools = this._ensureOrcaPools();
        const neighbors = pools.compatNeighbors;
        neighbors.length = 0;
        // This borrows the step's descriptors, so its bins no longer match.
        pools.binnedRoster = -1;
        let poolIdx = 0;
        const dtSec = 1 / 60;
        for (const sprite of this.agentSprites.values()) {
            if (!sprite || !this._isPlanted(sprite) || this._isGateTransit(sprite, 'departure')) continue;
            const desc = this._acquireOrcaDescriptor(pools, poolIdx++);
            this._fillOrcaDescriptor(desc, sprite, true, dtSec, poolIdx - 1);
            neighbors.push(desc);
        }
        if (!neighbors.length) return 0;

        let steered = 0;
        const obstructRadius = ORCA_AGENT_RADIUS * 2.0;
        const obstructRadiusSq = obstructRadius * obstructRadius;
        const solveOpts = pools.compatSolveOptions;
        solveOpts.dt = dtSec;
        solveOpts.neighborCount = neighbors.length;

        for (let i = 0; i < movingSprites.length; i++) {
            const walker = movingSprites[i];
            if (!walker || this._isPlanted(walker)) continue;
            const stop = this._fanStopOf(walker);
            if (stop.reach <= PERFORMING_FAN.approachPx) continue;

            const desc = this._acquireOrcaDescriptor(pools, poolIdx);
            this._fillOrcaDescriptor(desc, walker, false, dtSec, poolIdx);
            const heading = headings?.get?.(walker) || null;
            const desVx = heading ? heading.x * desc.gaitSpeed : desc.vx;
            const desVy = heading ? heading.y * desc.gaitSpeed : desc.vy;
            solveOpts.maxSpeed = desc.gaitSpeed;

            computePreferredVelocity(
                desc,
                desVx,
                desVy,
                desc.gaitSpeed,
                neighbors,
                null,
                pools.scratchPrefVel,
                solveOpts,
            );
            solveOrcaVelocity(
                desc,
                pools.scratchPrefVel[0],
                pools.scratchPrefVel[1],
                neighbors,
                null,
                pools.scratchOutVel,
                solveOpts,
            );

            let outVx = pools.scratchOutVel[0];
            let outVy = pools.scratchOutVel[1];
            const hLen = Math.hypot(desVx, desVy);
            if (hLen > 1e-6) {
                const hx = desVx / hLen;
                const hy = desVy / hLen;
                const along = outVx * hx + outVy * hy;
                const lateral = -outVx * hy + outVy * hx;
                // When already inside the planted body's disc dead-on, peel out
                // along the Context Steering starboard tangent instead of reversing.
                if (along < 0 && Math.abs(lateral) < desc.gaitSpeed * 0.5) {
                    const pLat = -pools.scratchPrefVel[0] * hy + pools.scratchPrefVel[1] * hx;
                    const sideSign = pLat < -1e-6 ? -1 : 1;
                    outVx = (-hy * sideSign) * desc.gaitSpeed;
                    outVy = (hx * sideSign) * desc.gaitSpeed;
                }
            }

            const proposedX = desc.x + outVx * dtSec;
            const proposedY = desc.y + outVy * dtSec;
            pools.scratchSteer.x = proposedX;
            pools.scratchSteer.y = proposedY;
            const kept = this._strideKeptSteer(walker, pools.scratchSteer);
            if (
                !kept
                || Math.hypot(kept.x - walker.x, kept.y - walker.y) <= 0.001
                || !this._isSpritePositionWalkable(walker, kept.x, kept.y)
            ) continue;

            walker.x = kept.x;
            walker.y = kept.y;
            walker._orcaVx = outVx;
            walker._orcaVy = outVy;

            if (Array.isArray(walker.waypoints) && walker.waypoints.length > 1) {
                let targetObstructed = false;
                for (let j = 0; j < neighbors.length; j++) {
                    const body = neighbors[j];
                    const dx = walker.targetX - body.x;
                    const dy = (walker.targetY - body.y) * ORCA_Y_SCALE;
                    if (dx * dx + dy * dy < obstructRadiusSq) {
                        targetObstructed = true;
                        break;
                    }
                }
                if (targetObstructed) {
                    const nextWp = walker.waypoints[1];
                    const crossingMap = walker._crossingTiles?.();
                    let onCrossing = false;
                    if (crossingMap?.size) {
                        const halfW = TILE_WIDTH * 0.5;
                        const halfH = TILE_HEIGHT * 0.5;
                        const wtx = Math.round((walker.targetX / halfW + walker.targetY / halfH) * 0.5);
                        const wty = Math.round((walker.targetY / halfH - walker.targetX / halfW) * 0.5);
                        const crossingInts = this._getCrossingIntSet(crossingMap);
                        onCrossing = Boolean(crossingInts?.has(((wtx + 1024) << 12) | (wty + 1024)));
                    }
                    if (!onCrossing && nextWp && walker._isScreenSegmentWalkable?.(kept.x, kept.y, nextWp.x, nextWp.y)) {
                        walker.waypoints.shift();
                        walker.targetX = nextWp.x;
                        walker.targetY = nextWp.y;
                    }
                }
            }
            steered++;
        }
        for (let i = 0; i <= poolIdx; i++) if (pools.pool[i]) pools.pool[i].sprite = null;
        neighbors.length = 0;
        return steered;
    },

    // 7.4 — the fan ring's places around an anchor, in visit-slot order: the
    // first villager keeps the anchor, the next ones stand beside it (east and
    // west first, the stable hash picking the side), then in front, behind and
    // on the corners. Whole texels, so a standing body stays on the grid.
    _fanRingPlace(anchor, index, hashKey, scale = 1) {
        if (index <= 0) return { x: Math.round(anchor.x), y: Math.round(anchor.y) };
        const side = this._stableHash(hashKey) % 2 ? 1 : -1;
        const [ux, uy] = FAN_RING_PLACES[(index - 1) % FAN_RING_PLACES.length];
        return {
            x: Math.round(anchor.x + ux * side * PERFORMING_FAN.radiusXPx * scale),
            y: Math.round(anchor.y + uy * PERFORMING_FAN.radiusYPx * scale),
        };
    },

    // The anchor of the fan `occupant` stands in: its recorded anchor while it
    // still stands on that anchor's ring, else its own foot. A body keeps
    // `_fanAnchor` after it walks on, and fanning round a stale anchor aimed
    // a walker's last leg straight across the island (over water and baked
    // fixtures such as the well) to a ring by some old stop.
    _fanAnchorOf(occupant) {
        const anchor = occupant._fanAnchor;
        if (anchor && Math.abs(occupant.x - anchor.x) <= PERFORMING_FAN.radiusXPx * 2 + 1
            && Math.abs(occupant.y - anchor.y) <= PERFORMING_FAN.radiusYPx * 2 + 1) return anchor;
        return occupant;
    },

    // Rank both rings once at arrival. A clear hand or face beats a shorter
    // sidestep. Keep the physical box test separate from visual spacing so
    // narrow yards still have a fallback and ORCA's walking radius is unchanged.
    // `taken` is this pass's FanColumns, or any iterable of bodies.
    _freeFanPlace(sprite, anchor, startIndex, taken, hashKey) {
        const surfaces = this.surfaceRegistry;
        let columns = taken;
        if (!(taken instanceof FanColumns)) {
            columns = new FanColumns();
            for (const body of taken) columns.add(body, surfaces);
        }
        const from = sprite.waypoints?.at(-2) || sprite;
        let best = null, bestCost = Infinity;
        for (let scale = 1; scale <= 2; scale++) {
            for (let index = startIndex; index <= FAN_RING_PLACES.length; index++) {
                const place = this._fanRingPlace(anchor, index, hashKey, scale);
                const cost = columns.costAt(place, sprite, surfaces, bestCost, true);
                if (cost >= bestCost || !this._isSpriteStandable(sprite, place.x, place.y)) continue;
                if (scale > 1 && !this._isSpritePositionWalkable(sprite, (anchor.x + place.x) / 2, (anchor.y + place.y) / 2)) continue;
                if (sprite._isScreenSegmentWalkable?.(from.x, from.y, place.x, place.y) === false) continue;
                best = place;
                bestCost = cost;
                if (!cost) return best;
            }
        }
        return best;
    },

    // 7.4 — a walker on its last leg (a visit, or a chat approach) whose stop
    // lands inside a villager already standing there (performing, talking,
    // seated, queued), or on the stop of a walker that lands first, takes the
    // next place on that body's fan ring, so it walks into the fan instead of
    // onto a body.
    _fanArrivals(movingSprites) {
        if (this.motionScale <= 0) return;
        const surfaces = this.surfaceRegistry;
        const arrivals = this._fanArrivalOrder ||= [];
        arrivals.length = 0;
        const claimed = this._fanClaimed ||= [];
        claimed.length = 0;
        const stopScratch = this._fanStopScratch ||= { x: 0, y: 0, reach: 0 };
        for (const sprite of movingSprites) {
            if (this._isGateChannelTransit(sprite)) continue;
            // A sidestep can take the walker back outside the 10 px approach.
            // Keep its destination claimed until it lands or changes route.
            if (sprite._fanTarget) {
                const end = sprite.waypoints?.at(-1);
                if (sprite._fanTarget.x === (end?.x ?? sprite.targetX) && sprite._fanTarget.y === (end?.y ?? sprite.targetY)) {
                    claimed.push(sprite._fanTarget);
                    continue;
                }
            }
            const stop = this._fanStopOf(sprite, stopScratch);
            if (!(stop.reach <= PERFORMING_FAN.approachPx)) continue;
            // A seat (7.1) or petitioner place (7.2) is an exact point: never re-aimed.
            if (FAN_EXEMPT_ROLES.has(sprite.visitRole)) {
                claimed.push({ x: stop.x, y: stop.y });
                continue;
            }
            sprite._fanReach = stop.reach;
            arrivals.push(sprite);
        }
        if (!arrivals.length) {
            claimed.length = 0;
            return;
        }
        // Standing bodies first, then the stops claimed ahead of each arrival.
        const taken = (this._fanTaken ||= new FanColumns()).clear();
        for (const sprite of this.agentSprites.values()) {
            if (sprite && this._isPlanted(sprite) && !sprite.isArrivalPending?.() && !sprite._archiveAnim) taken.add(sprite, surfaces);
        }
        for (const stop of claimed) taken.add(stop, surfaces);
        claimed.length = 0;
        // The nearer stop lands first and keeps its place.
        arrivals.sort((a, b) => a._fanReach - b._fanReach || this._spriteStableId(a).localeCompare(this._spriteStableId(b)));
        for (const sprite of arrivals) {
            const stop = this._fanStopOf(sprite, stopScratch);
            if (!(stop.reach > PERFORMING_FAN.minApproachPx)) {
                taken.add({ x: stop.x, y: stop.y }, surfaces);
                continue;
            }
            const stacked = taken.bodyAt(stop.x, stop.y, sprite);
            const canStay = !stacked && this._isSpriteStandable(sprite, stop.x, stop.y);
            // A stop on a fixture or failing continuous clearance fans onto a clear neighbour.
            if (canStay && taken.costAt(stop, sprite, surfaces, POSE_OCCLUSION_COST) < POSE_OCCLUSION_COST) {
                taken.add({ x: stop.x, y: stop.y }, surfaces);
                continue;
            }
            // A screen-column conflict may be a whole tile away. Fan from
            // the actual stop in that case, never across the intervening tile.
            const anchor = stacked ? this._fanAnchorOf(stacked) : { x: stop.x, y: stop.y };
            const place = this._freeFanPlace(sprite, anchor, 1, taken, `${sprite._lastBuildingType}|${anchor.x | 0},${anchor.y | 0}`);
            if (!place || (canStay && taken.costAt(place, sprite, surfaces, POSE_OCCLUSION_COST) >= POSE_OCCLUSION_COST)) {
                taken.add({ x: stop.x, y: stop.y }, surfaces);
                continue;
            }
            const last = sprite.waypoints?.length ? sprite.waypoints.length - 1 : -1;
            if (last >= 0) sprite.waypoints[last] = { ...sprite.waypoints[last], x: place.x, y: place.y };
            if (last <= 0) {
                sprite.targetX = place.x;
                sprite.targetY = place.y;
            }
            sprite._fanTarget = place;
            sprite._fanAnchor = { x: anchor.x, y: anchor.y };
            taken.add({ x: place.x, y: place.y }, surfaces);
            this._localAvoidanceMetrics.fannedArrivals = (this._localAvoidanceMetrics.fannedArrivals || 0) + 1;
        }
        arrivals.length = 0;
        taken.clear();
    },

    // Where a walker will stop (its route's last point) and how far it still
    // walks to get there. Past PERFORMING_FAN.approachPx the walk is not summed
    // further: `reach` then only says "farther than that", and x/y are unset.
    _fanStopOf(sprite, out = (this._fanStopScratch ||= { x: 0, y: 0, reach: 0 })) {
        const tx = Number(sprite.targetX);
        const ty = Number(sprite.targetY);
        let reach = Math.hypot(tx - sprite.x, ty - sprite.y);
        const route = sprite.waypoints;
        if (!(route?.length > 1)) {
            out.x = tx;
            out.y = ty;
            out.reach = reach;
            return out;
        }
        for (let index = 1; index < route.length; index++) {
            if (reach > PERFORMING_FAN.approachPx) {
                out.x = NaN;
                out.y = NaN;
                out.reach = reach;
                return out;
            }
            reach += Math.hypot(route[index].x - route[index - 1].x, route[index].y - route[index - 1].y);
        }
        const final = route[route.length - 1];
        out.x = Number(final.x);
        out.y = Number(final.y);
        out.reach = reach;
        return out;
    },

    _forEachNearbySpritePair(sprites, cellSize, visitor) {
        const size = Math.max(1, Number(cellSize) || PAIR_BUCKET_DEFAULT_PX);
        const buckets = this._pairBuckets;
        const columns = this._pairColumnPool;
        const pool = this._pairBucketPool;
        const ids = this._pairIds;
        const identityRanks = this._pairIdentityRanks;
        const duplicatePairs = this._pairDuplicatePairs;
        buckets.clear();
        ids.clear();
        identityRanks.clear();
        duplicatePairs.clear();
        for (let index = 0; index < columns.length; index++) columns[index].clear();
        for (let index = 0; index < pool.length; index++) pool[index].sprites.length = 0;
        let columnCount = 0;
        let bucketCount = 0;
        for (let index = 0; index < sprites.length; index++) {
            const sprite = sprites[index];
            if (!sprite) continue;
            const repeated = ids.has(sprite);
            ids.set(sprite, this._spriteStableId(sprite, index));
            if (repeated) continue;
            const cellX = Math.floor(sprite.x / size);
            const cellY = Math.floor(sprite.y / size);
            let column = buckets.get(cellX);
            if (!column) {
                column = columns[columnCount] || (columns[columnCount] = new Map());
                columnCount++;
                buckets.set(cellX, column);
            }
            let bucket = column.get(cellY);
            if (!bucket) {
                bucket = pool[bucketCount] || (pool[bucketCount] = { cellX: 0, cellY: 0, rank: 0, sprites: [] });
                bucket.cellX = cellX;
                bucket.cellY = cellY;
                bucket.rank = bucketCount++;
                column.set(cellY, bucket);
            }
            bucket.sprites.push(sprite);
        }
        let duplicateIdentities = false;
        for (let index = 0; index < bucketCount; index++) {
            const entries = pool[index].sprites;
            for (let entry = 0; entry < entries.length; entry++) {
                const sprite = entries[entry];
                const id = ids.get(sprite);
                let rank = identityRanks.get(id);
                if (rank === undefined) {
                    rank = identityRanks.size;
                    identityRanks.set(id, rank);
                } else {
                    duplicateIdentities = true;
                }
                ids.set(sprite, rank);
            }
        }

        // Earlier insertion ranks already visited the reverse neighborhood.
        // Keep the old ox/oy and sprite order: separation steering is ordered.
        for (let index = 0; index < bucketCount; index++) {
            const bucket = pool[index];
            for (let ox = -1; ox <= 1; ox++) {
                if (!Number.isFinite(bucket.cellX) && ox !== -1) continue;
                const column = buckets.get(bucket.cellX + ox);
                if (!column) continue;
                for (let oy = -1; oy <= 1; oy++) {
                    if (!Number.isFinite(bucket.cellY) && oy !== -1) continue;
                    const other = column.get(bucket.cellY + oy);
                    if (!other || other.rank < bucket.rank) continue;
                    for (let ai = 0; ai < bucket.sprites.length; ai++) {
                        const a = bucket.sprites[ai];
                        const idA = ids.get(a);
                        const start = other === bucket ? ai + 1 : 0;
                        for (let bi = start; bi < other.sprites.length; bi++) {
                            const b = other.sprites[bi];
                            const idB = ids.get(b);
                            if (a === b || idA === idB) continue;
                            // Normal rosters have one sprite per identity. If an
                            // identity repeats, retain the old first-pair rule.
                            if (duplicateIdentities) {
                                const pair = Math.min(idA, idB) * identityRanks.size + Math.max(idA, idB);
                                if (duplicatePairs.has(pair)) continue;
                                duplicatePairs.set(pair, true);
                            }
                            if (visitor(a, b) === false) return false;
                        }
                    }
                }
            }
        }
        return true;
    },

    _spriteStableId(sprite, fallbackIndex = 0) {
        return String(
            sprite?.agent?.id ||
            sprite?.id ||
            `${Math.round(Number(sprite?.x) || 0)}:${Math.round(Number(sprite?.y) || 0)}:${fallbackIndex}`
        );
    },

    _stableHash(value) {
        const text = String(value || '');
        let hash = 2166136261;
        for (let i = 0; i < text.length; i++) {
            hash ^= text.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
        }
        return hash >>> 0;
    },

    _emptyCrowdStats() {
        return {
            agentCount: 0,
            visibleAgents: 0,
            movingAgents: 0,
            clusterCellSize: CROWD_CLUSTER_TILE_SIZE,
            minClusterSize: 3,
            denseClusterCount: 0,
            maxClusterSize: 0,
            congestedAgents: 0,
            clusters: [],
        };
    },

    _sampleBehaviorTelemetry(now) {
        const telemetry = this.behaviorTelemetry;
        if (!telemetry?.beginSample(now, this.visitTileAllocator?.metrics)) return;
        for (const sprite of this.agentSprites.values()) {
            if (!sprite || this._isGateTransit(sprite, 'departure') || sprite.isArrivalPending?.()) continue;
            const behavior = sprite.behavior;
            // Residence begins at an observed arrival, not when a route is
            // assigned. Walkers and scenic/rest/queue stops remain outside the
            // nine buildings; this is not the semantic work/light population.
            const arrived = !sprite.moving && behavior?.visitStartedAt != null;
            const destination = arrived ? behavior.building : null;
            telemetry.observeAgent(
                sprite.agent?.id,
                destination,
                destination,
                Boolean(sprite.moving),
                sprite._thoughtFiltered === true, // filtered by the thought budget
                sprite.bubbleSlot ?? null,
                Number(sprite.bubbleLateral) || 0,
            );
        }
        telemetry.endSample();
    },

    _summarizeCrowdClusters() {
        const entries = [];
        let visibleAgents = 0;
        let movingAgents = 0;
        for (const sprite of this.agentSprites.values()) {
            if (!sprite || this._isGateTransit(sprite, 'departure') || sprite.isArrivalPending?.()) continue;
            const tile = worldToTile(sprite.x, sprite.y);
            if (!tile || !Number.isFinite(tile.tileX) || !Number.isFinite(tile.tileY)) continue;
            visibleAgents++;
            if (sprite.moving) movingAgents++;
            entries.push({
                agentId: sprite.agent?.id ?? null,
                tileX: tile.tileX,
                tileY: tile.tileY,
                moving: !!sprite.moving,
                status: sprite.agent?.status || 'unknown',
                provider: sprite.agent?.provider || 'unknown',
                teamName: sprite.agent?.teamName || null,
            });
        }

        // W7.11 — the director's work cohorts fold into the same clusters:
        // one aura and one tab per working building.
        const summary = summarizeCrowdClusterEntries(entries, {
            cellSize: CROWD_CLUSTER_TILE_SIZE,
            topLimit: CROWD_CLUSTER_TOP_LIMIT,
            includeDominantProvider: true,
            includeStatusCounts: true,
            cohorts: this.villageDirector?.getSnapshot?.()?.workCohorts || null,
        });

        return {
            agentCount: this.agentSprites.size,
            visibleAgents,
            movingAgents,
            clusterCellSize: CROWD_CLUSTER_TILE_SIZE,
            minClusterSize: summary.minClusterSize,
            denseClusterCount: summary.clusters.length,
            maxClusterSize: summary.maxClusterSize,
            congestedAgents: summary.congestedAgents,
            clusters: summary.clusters,
        };
    },

    _resolveStationaryOverlaps() {
        this._resolveDuplicateRestSeats();
        const now = Date.now();
        const candidates = Array.from(this.agentSprites.values()).filter((sprite) => (
            sprite &&
            !sprite.moving &&
            !sprite.chatting &&
            !sprite.chatPartner &&
            !sprite.selected &&
            !this._isGateTransit(sprite, 'departure') &&
            !sprite.isArrivalPending?.() &&
            !FAN_EXEMPT_ROLES.has(sprite.visitRole) &&
            this._canStationaryRetarget(sprite, now)
        ));
        this.behaviorMetrics.stationaryOverlapChecks++;
        const threshold = this.agentSprites.size >= 50 ? 26 : 24;
        const maxRetargets = this.agentSprites.size >= 50 ? 5 : 2;
        let retargets = 0;
        this._forEachNearbySpritePair(candidates, threshold + 8, (a, b) => {
            if (retargets >= maxRetargets) return false;
            const dx = a.x - b.x;
            const dy = a.y - b.y;
            const dist = Math.hypot(dx, dy);
            // 7.4 — an exact stack (dist 0) is an overlap too; the stable
            // hash settles which of the two moves when neither rerouted last.
            if (dist >= threshold) return true;
            const sameBuilding = a._lastBuildingType && a._lastBuildingType === b._lastBuildingType;
            if (!sameBuilding && dist > 14) return true;
            const aRerouted = a.behavior?.lastRerouteAt || 0;
            const bRerouted = b.behavior?.lastRerouteAt || 0;
            const loser = aRerouted === bRerouted
                ? (this._stableHash(`${this._spriteStableId(a)}|${this._spriteStableId(b)}`) % 2 ? a : b)
                : aRerouted < bRerouted ? a : b;
            if (loser.retargetVisit?.()) {
                retargets++;
                this.behaviorMetrics.stationaryRetargets++;
            }
            return retargets < maxRetargets;
        });
    },

    _resolveDuplicateRestSeats() {
        if (!this.agentSprites?.size) return;
        const claimantsBySeat = new Map();
        for (const sprite of this.agentSprites.values()) {
            if (
                !sprite
                || sprite.visitRole !== 'rest'
                || !sprite._restSeat?.id
                || sprite.leaving
                || sprite._archiveAnim
                || sprite.chatting
                || sprite.chatPartner
                || sprite.isArrivalPending?.()
                || sprite.agent?.isDeparted === true
            ) {
                continue;
            }
            const seatId = sprite._restSeat.id;
            let list = claimantsBySeat.get(seatId);
            if (!list) {
                list = [];
                claimantsBySeat.set(seatId, list);
            }
            list.push(sprite);
        }
        for (const [seatId, claimants] of claimantsBySeat) {
            if (claimants.length < 2) continue;
            const slotId = `seat:${seatId}`;
            const reservations = this.visitTileAllocator?.reservations;
            const agentReservationIds = this.visitTileAllocator?.agentReservationIds;
            const hasActiveSeatReservation = (sprite) => {
                const agentId = sprite.agent?.id != null ? String(sprite.agent.id) : null;
                if (!agentId || !reservations || !agentReservationIds) return false;
                const resId = agentReservationIds.get(agentId);
                const res = resId ? reservations.get(resId) : null;
                return Boolean(res && res.buildingType === REST_SEAT_BUILDING_TYPE && res.slotId === slotId);
            };
            claimants.sort((a, b) => {
                const aRes = hasActiveSeatReservation(a) ? 0 : 1;
                const bRes = hasActiveSeatReservation(b) ? 0 : 1;
                if (aRes !== bRes) return aRes - bRes;
                const aSeated = a._seatedSeat?.()?.id === seatId ? 0 : 1;
                const bSeated = b._seatedSeat?.()?.id === seatId ? 0 : 1;
                if (aSeated !== bSeated) return aSeated - bSeated;
                const aArrived = Number(a.behavior?.arrivedAt ?? Infinity);
                const bArrived = Number(b.behavior?.arrivedAt ?? Infinity);
                if (aArrived !== bArrived) return aArrived - bArrived;
                return this._spriteStableId(a).localeCompare(this._spriteStableId(b));
            });
            for (let i = 1; i < claimants.length; i++) {
                if (claimants[i].reallocateRestSeat?.() && this.behaviorMetrics) {
                    this.behaviorMetrics.stationaryRetargets = (this.behaviorMetrics.stationaryRetargets || 0) + 1;
                }
            }
        }
    },

    // 7.4 — a body on its feet at one point: standing, or a walker that has
    // not stepped (a start beat, a pivot, giving way) or stopped to look at a
    // landmark.
    _isPlanted(sprite) {
        return !sprite.moving || !Number.isFinite(sprite._stepStartX) || sprite._stopLookActiveMs > 0;
    },

    _canStationaryRetarget(sprite, now = Date.now()) {
        const state = sprite.behavior?.state;
        if (state === 'performing' || state === 'cooldown' || state === 'chatting' || state === 'chat-approach' || state === 'blocked') return false;
        if (String(sprite._lastBuildingType || '').startsWith('ambient:') && state === 'lingering') return false;
        const arrivedAt = Number(sprite.behavior?.arrivedAt || 0);
        if (arrivedAt && now - arrivedAt < 2500) return false;
        return true;
    },
};
