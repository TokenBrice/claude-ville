import { CIVIC_FURNITURE } from './CivicMasonry.js';
import { STONE_PINES } from './CoastalGardens.js';
import { activeAt, levelSite, samePlace, workTogether, WORKTABLE_SITES } from './GuildWork.js';
import { tileKey } from './TileKey.js';
import { normalizeBuildingType, VISIT_OVERFLOW_TILES } from '../../config/buildings.js';
import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../config/constants.js';
import { AMBIENT_GROUND_PROPS, DISTRICT_PROPS, SCENIC_POINT_PROPS } from '../../config/scenery.js';
import { APPROACH_FILES, COMMAND_QUEUE, COURTYARD_STANDS, inVillageMasonry, REST_SEATS, REST_STANDS } from '../../config/townPlan.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { compareByWaitAge, waitAnchor } from '../../domain/services/SignalLedger.js';
import { summarizeCrowdClusterEntries } from './CrowdClusters.js';
import { projectKeyFor, updateHomeDistrictContext } from './HomeDistrict.js';
import { errandCap, ROUTINE_ROLES, STROLL_CAP } from './CrowdRoutine.js';
import { restSeatStepBias } from './DayRoutine.js';
import { supportHeight } from './SurfaceProjection.js';
import { bridgeCrossingTiles } from './MovementSteering.js';
import { BUILDING_SINK_TYPES, buildingSinkTiles, fnv1a32, fnv1aString, SINK_IDS, tileKeyIndex } from './Pathfinder.js';
import {
    SLOT_FLOW_WEIGHT,
    SLOT_HUNGARIAN_MAX,
    SLOT_HYSTERESIS_FACTOR,
    SLOT_OVERFLOW_PENALTY,
    buildVisitSlotCost,
    solveSlotAssignment,
} from './SlotAuction.js';

// Spill searches run before some landmarks have any live reservations.
// Protect their authored places regardless of which queue fills first.
const AUTHORED_PLACES = new Set([
    ...BUILDING_SINK_TYPES.flatMap(type => buildingSinkTiles(type)),
    ...Object.values(COURTYARD_STANDS).flat(),
    ...REST_SEATS, ...COMMAND_QUEUE.slots, ...COMMAND_QUEUE.overflow,
].map(tile => tileKey(tile.tileX, tile.tileY)));

const DEFAULT_RESERVATION_TTL_MS = 20000;
const TILE_OCCUPANCY_RADIUS = 0.78;
const BUILDING_OCCUPANCY_RADIUS = 1.15;
const WALKABILITY_PENALTY = 240;
const RESERVED_PENALTY = 180;
const TILE_CROWD_PENALTY = 70;
const BUILDING_CROWD_PENALTY = 18;
// PL-P14 — past capacity a slot costs `over² × k`, so the allocator tells
// the 6th body at a five-slot building (over 1) from the 11th (over 6).
const OVER_CAPACITY_PENALTY_K = 130;
export function overCapacityPenalty(over) {
    const n = Math.max(0, Number(over) || 0);
    return n * n * OVER_CAPACITY_PENALTY_K;
}
const DISTANCE_WEIGHT = 0.15;
const SAME_AGENT_SLOT_BONUS = 90;
const RELATED_CLUSTER_BONUS = 45;
// Enough to absorb the cost of two side-by-side gestures, below the price
// of hiding a face, an explicit slot, or a route already adopted.
const WORKTABLE_BONUS = 48;
const RELATED_CLUSTER_RADIUS = 3.0;
const TARGET_SLOT_INDEX_BONUS = 80;
const LOCAL_CLUSTER_RADIUS = 2.4;
const LOCAL_CLUSTER_PENALTY = 12;
const CROWD_CLUSTER_CELL_SIZE = 4;
const CROWD_CLUSTER_TOP_LIMIT = 12;
const OCCUPANCY_CELLS = MAP_SIZE * MAP_SIZE;

// Plans 7.1 / 7.2 — occupancy places outside any building. Their reservations
// carry their own building types, so they never raise a building's load,
// capacity or congestion (V8: rest and queue occupants are not visitors).
export const REST_SEAT_BUILDING_TYPE = 'rest-seat';
export const COMMAND_QUEUE_BUILDING_TYPE = 'command-queue';
// A seat or queue place is held for as long as its occupant renews it (the
// sprite renews every 5 s while it waits); a vanished agent frees it in 60 s.
const PLACE_RESERVATION_TTL_MS = 60000;
// Where an idle villager stands when every seat is taken: beside the nearest
// seat, on the first free walkable tile of this ring (tile offsets).
const SEAT_STAND_RING = Object.freeze([
    [1, 1], [-1, 1], [1, -1], [-1, -1], [2, 0], [0, 2], [-2, 0], [0, -2], [2, 1], [1, 2], [-2, 1], [1, -2],
]);
// Seat ranking: a seat the walk search cannot reach ranks after every
// reachable one.
const SEAT_UNREACHED_STEPS = 10000;
const WALK_STEPS = Object.freeze([[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]);
const FACING_TILE_STEP = Object.freeze({ 'south-east': [1, 0], 'south-west': [0, 1] });

// A standing body never covers a fixture: a brazier, lantern, well, cart,
// stall, sign or crate, or a Tavern table it does not sit at. A body standing in
// front of a fixture is drawn over it, so its box (`FIXTURE_BODY.halfPx`
// either side of the foot, `heightPx` up) keeps off the fixture's standing
// part: the foot stays out of the box `half + halfPx` across, `backPx` behind
// and `heightPx - rise` in front of the fixture's foot. `half` is the
// half-width of the fixture sprite's standing part (alpha > 128, world px) and
// `rise` the height of that part's lowest row above the foot: a brazier's
// bowl, a stall's awning, a cart's bed, a lantern's post and lamp or a sign's
// post and arm (above their ground plinth), a Tavern table. A body
// behind a fixture is drawn under it. Walkers may pass; standing places
// (visit slots, the seat stand ring, fan places, landings, queue slots) are
// checked. Step, rim and pier seats draw only under a sitter, so they are no
// fixture.
const FIXTURE_BODY = Object.freeze({ halfPx: 16, heightPx: 60, backPx: 8 });

// Compare projected feet in world pixels. The nearer head can mask a book
// or tankard a full tile behind it. Give the 32 px body another 6 px on
// either side for gestures, with a smaller cost than hiding a face.
export const POSE_CLEARANCE_PX = 44;
export const POSE_OCCLUSION_COST = 68;
export function poseOverlapCost(dx, dy) {
    const x = Math.abs(dx), y = Math.abs(dy);
    if (x >= POSE_CLEARANCE_PX || y >= FIXTURE_BODY.heightPx) return 0;
    if (x < 14 && y < 12) return RESERVED_PENALTY;
    if (x < 28 && y < 44) return POSE_OCCLUSION_COST + (28 - x) * 0.5;
    if (x < 28) return 52;
    return y < 28 ? (POSE_CLEARANCE_PX - x) * 2 : 0;
}

function tilePoseCost(a, b, surfaces) {
    const dx = a.tileX - b.tileX, dy = a.tileY - b.tileY;
    const x = (dx - dy) * TILE_WIDTH / 2;
    if (Math.abs(x) >= POSE_CLEARANCE_PX) return 0;
    let y = (dx + dy) * TILE_HEIGHT / 2;
    if (surfaces) {
        y -= supportHeight(a.tileX, a.tileY, surfaces) ?? 0;
        y += supportHeight(b.tileX, b.tileY, surfaces) ?? 0;
    }
    return poseOverlapCost(x, y);
}

// Break up long diagonals and leave a through lane at the door whenever
// the wings offer an equally good stop. Explicit gathering targets win.
function doorCost(slot, entrance) {
    return slot.tileX === entrance?.tileX && slot.tileY === entrance?.tileY ? 14 : 0;
}

const FIXTURE_PARTS = Object.freeze({
    'prop.runeBrazier': [14, 0], 'prop.plazaBrazier': [14, 0], 'prop.lantern': [7, 16], 'prop.bridgeLanternPost': [6, 0],
    'prop.well': [22, 0], 'prop.oreCart': [19, 0], 'prop.flowerCart': [24, 0],
    'prop.marketStall': [32, 0], 'prop.marketStall.ochre': [32, 0], 'prop.marketStall.canvas': [32, 0],
    'prop.signpost': [13, 0], 'prop.noticePillar': [21, 0],
    'prop.runestone': [11, 0], 'prop.scrollCrates': [19, 0], 'prop.netRack': [14, 0],
    // W8.3c garden furniture (scenery.js DISTRICT_PROPS).
    'veg.hedgerow': [25, 0], 'prop.trellisArch': [22, 0], 'prop.torchSconce': [8, 0],
    'prop.cairn': [8, 0], 'prop.wellTrough': [21, 0], 'prop.laundryLine': [25, 0],
    // W8.3b avenue + farm (half-widths of the alpha > 128 standing part).
    'prop.marketStall.bread': [19, 0], 'prop.milestone': [7, 0],
    'prop.farm.dovecote': [16, 0], 'prop.farm.scarecrow': [16, 0], 'prop.farm.hayWagon': [25, 0],
    // W8.3a harbour quay, smithy and mine yards.
    'prop.saltCrates': [20, 0], 'prop.crabPots': [18, 0], 'prop.anchorChain': [17, 0], 'prop.bollardPair': [15, 0],
    'prop.fishRack': [22, 0], 'prop.firewoodStack': [22, 0], 'prop.bellowsBench': [19, 0], 'prop.barrelStack': [15, 0],
    'prop.grindstone': [15, 0], 'prop.toolRack': [20, 0], 'prop.wheelbarrow': [17, 0], 'prop.slagHeap': [18, 0],
    'prop.oreSacks': [18, 0],
    // The handcart by the mine road and the plaza fountain's basin.
    'prop.handcart': [22, 0], 'prop.plazaFountain': [29, 0],
    // A Tavern seat's bench and the trestle table in front of it: centred
    // TAVERN_TABLE_SHIFT_PX toward the sitter's facing side.
    tavern: [22, 0],
});
const TAVERN_TABLE_SHIFT_PX = Object.freeze({ 'south-east': 13, 'south-west': -13 });
// A tree's planter or root: authored places stand right in front of the civic
// cypresses, so only the foot itself is closed.
const TREE_FRONT_PX = 8;
const fixtureFoot = (tileX, tileY, [half, rise], seatId = null, shiftPx = 0, frontPx = FIXTURE_BODY.heightPx - rise) => Object.freeze({
    x: (tileX - tileY) * TILE_WIDTH / 2 + shiftPx,
    y: (tileX + tileY) * TILE_HEIGHT / 2,
    xPx: half + FIXTURE_BODY.halfPx,
    frontPx,
    seatId,
});
export const FIXTURE_FEET = Object.freeze([
    ...DISTRICT_PROPS.map(prop => [prop, prop.id]),
    ...SCENIC_POINT_PROPS.map(prop => [prop, prop.id]),
    ...AMBIENT_GROUND_PROPS.map(prop => [prop, `prop.${prop.type}`]),
].filter(([, id]) => FIXTURE_PARTS[id])
    .map(([prop, id]) => fixtureFoot(prop.tileX, prop.tileY, FIXTURE_PARTS[id]))
    // Procedural civic standees outside the prop tables: the clipped cypress
    // planters and the stone pines, footprint only (`TREE_FRONT_PX`), so no
    // body stands in one. Lecterns are reading places.
    .concat(CIVIC_FURNITURE.filter(([kind]) => kind === 'cypress')
        .map(([, tileX, tileY]) => fixtureFoot(tileX, tileY, [10, 0], null, 0, TREE_FRONT_PX)))
    .concat(STONE_PINES.map(({ tileX, tileY }) => fixtureFoot(tileX, tileY, [12, 0], null, 0, TREE_FRONT_PX)))
    .concat(REST_SEATS.filter(seat => seat.occluder === 'tavern')
        .map(seat => fixtureFoot(seat.tileX, seat.tileY, FIXTURE_PARTS.tavern, seat.id, TAVERN_TABLE_SHIFT_PX[seat.facing] || 0))));

const FIXTURE_CELL = 64;
const fixtureBins = new Map();
for (const foot of FIXTURE_FEET) {
    const x1 = Math.floor((foot.x + foot.xPx) / FIXTURE_CELL);
    const y1 = Math.floor((foot.y + foot.frontPx) / FIXTURE_CELL);
    for (let x = Math.floor((foot.x - foot.xPx) / FIXTURE_CELL); x <= x1; x++) {
        for (let y = Math.floor((foot.y - FIXTURE_BODY.backPx) / FIXTURE_CELL); y <= y1; y++) {
            const key = x * 65536 + y;
            let bin = fixtureBins.get(key);
            if (!bin) fixtureBins.set(key, bin = []);
            bin.push(foot);
        }
    }
}

// True when a body standing at world (x, y) covers a fixture, or stands on
// the village's stone (the curtain, gatehouse or sea tower: townPlan
// `inVillageMasonry`, a body's half-width of reach). `seatId` is the seat
// its body sits on, whose table it may cover.
export function standsOnFixture(x, y, seatId = null) {
    if (inVillageMasonry((x / (TILE_WIDTH / 2) + y / (TILE_HEIGHT / 2)) / 2, (y / (TILE_HEIGHT / 2) - x / (TILE_WIDTH / 2)) / 2, 0.3)) return true;
    const bin = fixtureBins.get(Math.floor(x / FIXTURE_CELL) * 65536 + Math.floor(y / FIXTURE_CELL));
    if (!bin) return false;
    for (let index = 0; index < bin.length; index++) {
        const foot = bin[index];
        if (seatId && foot.seatId === seatId) continue;
        const dy = y - foot.y;
        if (Math.abs(x - foot.x) < foot.xPx && dy > -FIXTURE_BODY.backPx && dy < foot.frontPx) return true;
    }
    return false;
}

const BUILDING_CAPACITY_OVERRIDES = Object.freeze({
    command: 5,
    taskboard: 4,
    forge: 4,
    mine: 4,
    archive: 4,
    portal: 4,
    harbor: 4,
    watchtower: 2,
});

const EMPTY = Object.freeze([]);
const REST_SEAT_TILES = new Set(REST_SEATS.map(seat => tileKey(seat.tileX, seat.tileY)));
// Watches rebuild on demand. The caps only bound one-off candidate tiles.
const SLOT_WATCH_LIMIT = 64;
const POSE_WATCH_LIMIT = 64;

// Every map tile around an origin, nearest square ring first.
const spirals = new Map();
function spiralFrom(origin) {
    const originKey = tileKey(origin.tileX, origin.tileY);
    let places = spirals.get(originKey);
    if (places) return places;
    places = [];
    for (let radius = 1; radius < MAP_SIZE; radius++) {
        for (let dx = -radius; dx <= radius; dx++) {
            const step = Math.abs(dx) === radius ? 1 : radius * 2;
            for (let dy = -radius; dy <= radius; dy += step) {
                const tileX = origin.tileX + dx, tileY = origin.tileY + dy;
                if (tileX < 0 || tileY < 0 || tileX >= MAP_SIZE || tileY >= MAP_SIZE) continue;
                places.push(Object.freeze({ tileX, tileY, key: tileKey(tileX, tileY) }));
            }
        }
    }
    spirals.set(originKey, places);
    return places;
}

function addMember(index, key, member) {
    let bucket = index.get(key);
    if (!bucket) index.set(key, bucket = new Set());
    bucket.add(member);
}

function removeMember(index, key, member) {
    const bucket = index.get(key);
    if (bucket?.delete(member) && !bucket.size) index.delete(key);
}

// Height changes projected y but never x. Neighbouring columns cover
// every possible overlap, including a body planted on a raised surface.
function poseColumn(tile) {
    return Math.floor((tile.tileX - tile.tileY) * TILE_WIDTH / 2 / POSE_CLEARANCE_PX);
}

// Slot watches are read several times per score. Whole map tiles, nearly every
// slot, get an integer key; anything else keeps its text one.
function slotKey({ tileX, tileY }) {
    return Number.isInteger(tileX) && Number.isInteger(tileY) && tileX >= 0 && tileY >= 0 && tileX < MAP_SIZE && tileY < MAP_SIZE
        ? tileY * MAP_SIZE + tileX : tileKey(tileX, tileY);
}

function tileDistance(a, b) {
    return Math.hypot((a.tileX || 0) - (b.tileX || 0), (a.tileY || 0) - (b.tileY || 0));
}

// The first index whose entry does not sort before (major, minor).
function lineRank(line, queuedAt, queueSeq) {
    let low = 0, high = line.length;
    while (low < high) {
        const mid = (low + high) >> 1, other = line[mid];
        if (other.queuedAt < queuedAt || (other.queuedAt === queuedAt && other.queueSeq < queueSeq)) low = mid + 1;
        else high = mid;
    }
    return low;
}

function distanceRank(entries, distance) {
    let low = 0, high = entries.length;
    while (low < high) {
        const mid = (low + high) >> 1;
        if (entries[mid].distance < distance) low = mid + 1;
        else high = mid;
    }
    return low;
}

// Keep reservation indexes synchronous even for queue/seat replacement,
// expiry and release during a batch. Building sets retain summation order.
// A stored reservation is immutable but for renewals, which only raise its expiry.
class Reservations extends Map {
    columns = new Map();
    buildings = new Map();
    tiles = new Map();
    slots = new Map();
    // Each door's waiting line, by arrival.
    lines = new Map();
    overflowCounts = new Map();
    // An added reservation can only shrink the free pool. A released tile
    // starts a new generation for every door, since spill ground is shared.
    exhaustedOverflow = new Map();
    // Spill pools whose rolling cursor steps back when a tile frees.
    spillPools = new Map();
    // building type -> slot tile -> reservations around that slot.
    around = new Map();
    // pose column -> slot tile -> the two strongest overlaps there.
    poses = new Map();
    poseSurfaces = null;
    // No reservation expires before this. A renewal may leave it early.
    nextExpiry = Infinity;

    set(key, value) {
        if (this.has(key)) this.delete(key, value);
        const column = poseColumn(value);
        addMember(this.columns, column, value);
        addMember(this.buildings, value.buildingType, value);
        addMember(this.tiles, tileKey(value.tileX, value.tileY), value);
        addMember(this.slots, value.slotId, value);
        if (value.line) {
            let line = this.lines.get(value.buildingType);
            if (!line) this.lines.set(value.buildingType, line = []);
            line.splice(lineRank(line, value.queuedAt, value.queueSeq), 0, value);
        }
        if (value.queueOverflow) {
            const group = value.queueGroup;
            this.overflowCounts.set(group, (this.overflowCounts.get(group) || 0) + 1);
        }
        for (const watch of this.around.get(value.buildingType)?.values() || EMPTY) {
            const entry = { reservation: value, distance: tileDistance(value, watch.slot) };
            watch.byDistance.splice(distanceRank(watch.byDistance, entry.distance), 0, entry);
            if (entry.distance <= RELATED_CLUSTER_RADIUS) watch.near.push(entry);
        }
        for (let c = column - 1; c <= column + 1; c++) {
            for (const { slot, top } of this.poses.get(c)?.values() || EMPTY) considerPose(top, slot, value, this.poseSurfaces);
        }
        // A missing expiry counts as already expired.
        if (!(value.expiresAt >= this.nextExpiry)) this.nextExpiry = value.expiresAt ?? -Infinity;
        return super.set(key, value);
    }

    delete(key, replacement = null) {
        const value = this.get(key);
        if (!value) return false;
        const tile = tileKey(value.tileX, value.tileY);
        const column = poseColumn(value);
        if (value.tileX !== replacement?.tileX || value.tileY !== replacement?.tileY) {
            this.exhaustedOverflow.clear();
            for (const pool of this.spillPools.values()) {
                const index = pool.indexes.get(tile);
                if (index < pool.cursor) pool.cursor = index;
            }
        }
        removeMember(this.columns, column, value);
        removeMember(this.buildings, value.buildingType, value);
        removeMember(this.tiles, tile, value);
        removeMember(this.slots, value.slotId, value);
        const line = this.lines.get(value.buildingType);
        const place = line ? line.indexOf(value) : -1;
        if (place >= 0) line.splice(place, 1);
        if (value.queueOverflow) {
            const group = value.queueGroup;
            const remaining = this.overflowCounts.get(group) - 1;
            if (remaining) this.overflowCounts.set(group, remaining);
            else this.overflowCounts.delete(group);
        }
        for (const watch of this.around.get(value.buildingType)?.values() || EMPTY) {
            for (const entries of [watch.byDistance, watch.near]) {
                const index = entries.findIndex(entry => entry.reservation === value);
                if (index >= 0) entries.splice(index, 1);
            }
        }
        for (let c = column - 1; c <= column + 1; c++) {
            const watched = this.poses.get(c);
            if (!watched) continue;
            for (const [watchKey, { slot }] of watched) {
                if (tilePoseCost(slot, value, this.poseSurfaces) > 0) watched.delete(watchKey);
            }
        }
        return super.delete(key);
    }

    clear() {
        this.exhaustedOverflow.clear();
        this.spillPools.clear();
        this.columns.clear();
        this.buildings.clear();
        this.tiles.clear();
        this.slots.clear();
        this.lines.clear();
        this.overflowCounts.clear();
        this.around.clear();
        this.poses.clear();
        this.nextExpiry = Infinity;
        super.clear();
    }

    heldByOther(key, agentId) {
        for (const other of this.tiles.get(key) || EMPTY) {
            if (other.agentId !== agentId) return true;
        }
        return false;
    }

    slotHeldByOther(slotId, agentId) {
        for (const other of this.slots.get(slotId) || EMPTY) {
            if (other.agentId !== agentId) return true;
        }
        return false;
    }

    atBuilding(type) {
        return this.buildings.get(type) || EMPTY;
    }

    lineAt(type) {
        return this.lines.get(type) || EMPTY;
    }

    aroundSlot(type, slot) {
        let watches = this.around.get(type);
        if (!watches) this.around.set(type, watches = new Map());
        const key = slotKey(slot);
        let watch = watches.get(key);
        if (!watch) {
            if (watches.size >= SLOT_WATCH_LIMIT) watches.clear();
            const entries = Array.from(this.atBuilding(type), reservation => ({
                reservation, distance: tileDistance(reservation, slot),
            }));
            watches.set(key, watch = {
                slot: { tileX: slot.tileX, tileY: slot.tileY },
                near: entries.filter(entry => entry.distance <= RELATED_CLUSTER_RADIUS),
                byDistance: entries.sort((a, b) => a.distance - b.distance),
            });
        }
        return watch;
    }
}

function considerPose(top, slot, other, surfaces) {
    const cost = tilePoseCost(slot, other, surfaces);
    if (cost <= top.second) return;
    if (other.agentId === top.owner) {
        if (cost > top.first) top.first = cost;
    } else if (cost > top.first) {
        top.second = top.first;
        top.first = cost;
        top.owner = other.agentId;
    } else {
        top.second = cost;
    }
}

export class VisitTileAllocator {
    constructor({
        reservationTtlMs = DEFAULT_RESERVATION_TTL_MS,
    } = {}) {
        this.reservationTtlMs = Math.max(1000, Number(reservationTtlMs) || DEFAULT_RESERVATION_TTL_MS);
        this.buildings = new Map();
        this.agentSprites = [];
        this.pathfinder = null;
        this.bridgeTiles = null;
        this.reservations = new Reservations();
        this._plantedColumns = new Map();
        this._teams = new Map();
        this._children = new Map();
        this._metaGeneration = 0;
        this.agentReservationIds = new Map();
        this.agentMeta = new Map();
        this._relatedCache = new Map();
        this._sequence = 0;
        this.metrics = {
            allocations: 0,
            rejected: 0,
            releases: 0,
            renewals: 0,
            expired: 0,
            staleReleases: 0,
            unwalkableSkipped: 0,
            scenicAllocations: 0,
            overflowAllocations: 0,
            clusteredAllocations: 0,
            queuedAllocations: 0,
            overCapacityAllocations: 0,
            clusterPressureAllocations: 0,
            routineRefusals: 0,
            batchSolves: 0,
            hungarianSolves: 0,
            auctionSolves: 0,
            hysteresisHolds: 0,
        };
        this._occupancyEntries = [];
        this._occupancyBuckets = new Map();
        this._occupancyByAgent = new Map();
        this._occupancyCounts = new Map();
        this._buildingOccupants = new WeakMap();
        this._spillGround = null;
        this._seatWalks = null;
        this._crowdClusters = [];
        this._sinkSync = new Map();
        this._queueRanking = null;
        this._checked = null;
        this._waitingAgents = [];
        // W5-C: reusable typed-array scratch for allocation-free batch slot solves.
        this._batchCostMatrix = new Float64Array(256);
        this._batchRawRow = new Float64Array(64);
        this._batchTieRow = new Float64Array(64);
        this._batchFlowRow = new Float64Array(64);
        this._batchClusterRow = new Float64Array(64);
        this._batchFacingRow = new Float64Array(64);
        this._batchAssign = new Int32Array(64);
        this._disposed = false;
    }

    updateContext({
        buildings = this.buildings,
        agentSprites = this.agentSprites,
        pathfinder = this.pathfinder,
        bridgeTiles = this.bridgeTiles,
    } = {}) {
        if (this._disposed) return this;
        this.buildings = this._normalizeBuildings(buildings);
        this.agentSprites = this._normalizeAgentSprites(agentSprites);
        this.pathfinder = pathfinder || null;
        this.bridgeTiles = bridgeTiles || null;
        this._rebuildAgentMeta();
        this._rebuildOccupancyIndex();
        this._syncPathfinderSinks();
        updateHomeDistrictContext(this.agentSprites);
        this.cleanup(Date.now());
        this._releaseStaleAgentReservations();
        return this;
    }

    // W0.2 — the Pathfinder's nine landmark sinks follow the live buildings
    // (their visit slots, entrance, outer ring and approach file), so a moved
    // or re-authored landmark keeps its flow field. Re-registered only when a
    // building or its slot list is replaced.
    _syncPathfinderSinks() {
        const pathfinder = this.pathfinder;
        if (typeof pathfinder?.setSinkTiles !== 'function') return;
        for (const type of BUILDING_SINK_TYPES) {
            const building = this.buildings.get(type);
            if (!building) continue;
            const visitTiles = Array.isArray(building.visitTiles) ? building.visitTiles : null;
            const synced = this._sinkSync.get(type);
            if (synced && synced.pathfinder === pathfinder && synced.building === building && synced.visitTiles === visitTiles) continue;
            this._sinkSync.set(type, { pathfinder, building, visitTiles });
            const tiles = buildingSinkTiles(type, visitTiles);
            if (building.entrance) tiles.push(building.entrance);
            pathfinder.setSinkTiles(SINK_IDS[type], tiles);
        }
    }

    _rebuildAgentMeta() {
        const generation = ++this._metaGeneration;
        for (const sprite of this.agentSprites) {
            const agent = sprite?.agent;
            const id = this._agentId(agent, sprite, null);
            if (!id) continue;
            const teamName = agent?.teamName || null;
            const parentSessionId = agent?.parentSessionId || null;
            let meta = this.agentMeta.get(id);
            if (!meta || meta.teamName !== teamName || meta.parentSessionId !== parentSessionId) {
                if (meta) this._unlinkAgent(id, meta);
                if (teamName) addMember(this._teams, teamName, id);
                if (parentSessionId) addMember(this._children, parentSessionId, id);
                this.agentMeta.set(id, meta = { teamName, parentSessionId });
                this._relatedCache.clear();
            }
            meta.isSubagent = !!agent?.isSubagent;
            meta.projectKey = projectKeyFor(agent);
            meta.generation = generation;
        }
        for (const [id, meta] of this.agentMeta) {
            if (meta.generation === generation) continue;
            this._unlinkAgent(id, meta);
            this.agentMeta.delete(id);
        }
    }

    _unlinkAgent(id, meta) {
        removeMember(this._teams, meta.teamName, id);
        removeMember(this._children, meta.parentSessionId, id);
        this._relatedCache.clear();
    }

    _relatedAgentIds(agentId) {
        if (!agentId) return null;
        if (this._relatedCache.has(agentId)) return this._relatedCache.get(agentId);
        const self = this.agentMeta.get(agentId);
        if (!self) {
            this._relatedCache.set(agentId, null);
            return null;
        }
        const related = new Set();
        if (self.parentSessionId) related.add(self.parentSessionId);
        for (const id of this._children.get(agentId) || EMPTY) related.add(id);
        for (const id of this._children.get(self.parentSessionId) || EMPTY) related.add(id);
        for (const id of this._teams.get(self.teamName) || EMPTY) related.add(id);
        related.delete(agentId);
        const result = related.size > 0 ? related : null;
        this._relatedCache.set(agentId, result);
        return result;
    }

    // `_relatedAgentIds` membership without building a crew-sized set.
    _isRelated(agentId, self, otherId) {
        if (otherId === agentId) return false;
        if (otherId === self.parentSessionId) return true;
        const other = this.agentMeta.get(otherId);
        return !!other && (other.parentSessionId === agentId
            || (!!self.parentSessionId && other.parentSessionId === self.parentSessionId)
            || (!!self.teamName && other.teamName === self.teamName));
    }

    _rebuildOccupancyIndex() {
        this._plantedColumns.clear();
        this.reservations.poses.clear();
        this._occupancyEntries = [];
        this._occupancyBuckets = new Map();
        this._occupancyByAgent.clear();
        this._occupancyCounts.clear();
        this._buildingOccupants = new WeakMap();
        for (const sprite of this.agentSprites) {
            const agentId = this._agentId(sprite?.agent, sprite, null);
            if (!agentId) continue;
            const tile = this._spriteTile(sprite) || this._agentTile(sprite?.agent);
            if (!tile) continue;
            const entry = {
                agentId,
                tileX: tile.tileX,
                tileY: tile.tileY,
                status: sprite?.agent?.status || null,
                teamName: sprite?.agent?.teamName || null,
                parentSessionId: sprite?.agent?.parentSessionId || null,
                moving: !!sprite?.moving,
                pending: !!sprite?.isArrivalPending?.(),
            };
            this._occupancyEntries.push(entry);
            const own = this._occupancyByAgent.get(agentId);
            if (own) own.push(entry);
            else this._occupancyByAgent.set(agentId, [entry]);
            if (!entry.moving && !entry.pending) addMember(this._plantedColumns, poseColumn(entry), entry);
            const key = this._occupancyBucketKey(tile.tileX, tile.tileY);
            const bucket = this._occupancyBuckets.get(key) || [];
            bucket.push(entry);
            this._occupancyBuckets.set(key, bucket);
        }
        this._crowdClusters = this._summarizeCrowdClustersFromEntries();
    }

    // BR-4 — a body counts on the tile the walk grid puts it on (rounded,
    // as the Pathfinder's keys are): flooring counted an off-centre deck
    // body on the bridge's unwalkable side span.
    _occupancyBucketKey(tileX, tileY) {
        return `${Math.round(Number(tileX) || 0)},${Math.round(Number(tileY) || 0)}`;
    }

    _nearbyOccupancyEntries(tileX, tileY, radius) {
        const x = Number(tileX);
        const y = Number(tileY);
        const r = Math.max(0, Number(radius) || 0);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !this._occupancyBuckets?.size) return [];
        const out = [];
        // Rounded buckets: bucket b holds [b - 0.5, b + 0.5), so these cover [x - r, x + r].
        for (let bx = Math.round(x - r); bx <= Math.round(x + r); bx++) {
            for (let by = Math.round(y - r); by <= Math.round(y + r); by++) {
                const bucket = this._occupancyBuckets.get(`${bx},${by}`);
                if (bucket?.length) out.push(...bucket);
            }
        }
        return out;
    }

    // Bodies near a tile, counted once per context. The caller subtracts its own.
    _bodiesAround(tileX, tileY, radius, ignoredAgentId) {
        const tile = { tileX, tileY };
        let counts = this._occupancyCounts.get(radius);
        if (!counts) this._occupancyCounts.set(radius, counts = new Map());
        const key = slotKey(tile);
        let count = counts.get(key);
        if (count === undefined) {
            count = 0;
            for (const entry of this._nearbyOccupancyEntries(tileX, tileY, radius)) {
                if (this._distance(entry, tile) <= radius) count++;
            }
            counts.set(key, count);
        }
        if (count && ignoredAgentId) {
            for (const entry of this._occupancyByAgent.get(ignoredAgentId) || EMPTY) {
                if (this._distance(entry, tile) <= radius) count--;
            }
        }
        return count;
    }

    _clusterPressureAt(tileX, tileY, ignoredAgentId) {
        if ((this._occupancyEntries?.length || 0) < 18) return 0;
        return this._bodiesAround(tileX, tileY, LOCAL_CLUSTER_RADIUS, ignoredAgentId);
    }

    _summarizeCrowdClustersFromEntries() {
        return summarizeCrowdClusterEntries(this._occupancyEntries, {
            cellSize: CROWD_CLUSTER_CELL_SIZE,
            topLimit: CROWD_CLUSTER_TOP_LIMIT,
            includeStatusCounts: true,
        }).clusters;
    }

    _crowdSnapshot() {
        const clusters = this._crowdClusters || [];
        return {
            agentCount: this._occupancyEntries?.length || 0,
            clusterCellSize: CROWD_CLUSTER_CELL_SIZE,
            clusters,
            denseClusterCount: clusters.length,
            maxClusterSize: clusters.reduce((max, cluster) => Math.max(max, cluster.count || 0), 0),
            congestedAgents: clusters.reduce((sum, cluster) => sum + (cluster.count || 0), 0),
        };
    }

    _nearestRelatedReservationDistance(agentId, buildingType, slot) {
        const self = this.agentMeta.get(agentId);
        if (!self || !(self.teamName || self.parentSessionId || this._children.has(agentId))) return Infinity;
        for (const { reservation, distance } of this.reservations.aroundSlot(buildingType, slot).byDistance) {
            if (this._isRelated(agentId, self, reservation.agentId)) return distance;
        }
        return Infinity;
    }

    // One soft preference in the ordinary scoring pass. Never transfer a
    // reservation, bid for a queue place or retarget an established visit.
    _tablePreference(building, requests, slots, now) {
        const arriving = requests.filter(({ sprite, intent }) => (!intent || intent.source === 'tool')
            && intent?.targetSlotIndex == null && intent?.payload?.targetSlotIndex == null && !intent?.targetTile
            && !intent?.preferredSlotId && !intent?.slotId && sprite?.agent
            && (sprite.agent.teamName || sprite.agent.collisions?.length)
            && this._reservationForAgent(sprite.agent.id)?.buildingType !== building && activeAt(sprite, building));
        if (!arriving.length) return null;
        const held = [];
        for (const r of this.reservations.atBuilding(building)) {
            if (!r.line && r.expiresAt > now) held.push(r);
        }
        if (arriving.length + held.length < 2) return null;
        for (const site of WORKTABLE_SITES) {
            if (site.building !== building || !levelSite(site, this.pathfinder?.surfaceRegistry)
                || standsOnFixture(site.foot.x, site.foot.y)) continue;
            const pair = [site.left, site.right].map(p => slots.find(s => samePlace(s, p)
                && s.role === 'work' && !s.overflow && !s.scenic && this._isStandable(s.tileX, s.tileY)));
            if (!pair[0] || !pair[1]) continue;
            for (let i = 0; i < 2; i++) {
                const slot = pair[i], opposite = pair[1 - i];
                if (held.some(r => samePlace(r, slot))) continue;
                const owner = held.find(r => samePlace(r, opposite));
                const peer = owner && this.agentSprites.find(s => s.agent?.id === owner.agentId);
                if (owner && !activeAt(peer, building)) continue;
                for (const { sprite } of arriving) {
                    const a = sprite.agent;
                    if (this._posePressure(slot, a.id, now) >= POSE_OCCLUSION_COST) continue;
                    if (peer) {
                        if (workTogether(a, peer.agent, now)) return new Map([[a.id, [slot]]]);
                    } else {
                        const other = arriving.find(b => workTogether(a, b.sprite.agent, now)
                            && this._posePressure(opposite, b.sprite.agent.id, now) < POSE_OCCLUSION_COST);
                        // Both permutations stay open to the flow solver.
                        if (other) return new Map([[a.id, pair], [other.sprite.agent.id, pair]]);
                    }
                }
            }
        }
        return null;
    }

    // W4.3 / W4.4 — `role` names a living-crowd routine leg ('stroll',
    // 'errand', 'winddown'); the reservation carries it so the caps count
    // live holders. `routineCap` lowers the stroll cap (DayRoutine night).
    // `dayHour` tilts the rest-seat pick toward the brazier steps at night.
    allocate({
        agent,
        sprite = null,
        building = null,
        intent = null,
        candidates = null,
        role = null,
        routineCap = null,
        dayHour = null,
        restAt = null,
    } = {}, now = Date.now(), shared = null) {
        if (this._disposed) return null;
        this.cleanup(now);

        const agentId = this._agentId(agent, sprite, intent);
        if (!agentId) {
            this.metrics.rejected++;
            return null;
        }

        // 7.1 / 7.2 — rest seats and the Command queue are places, not
        // buildings: their slot is chosen by distance or by wait rank.
        if (building?.restSeats) return this._allocateRestSeat({ agentId, agent, sprite, now, dayHour, restAt });
        if (building?.commandQueue) return this._allocateQueuePlace({ agentId, now });

        if (role === 'shelter') {
            // The nearest cover fills first. Do not substitute open work
            // slots, or book one gate point for every villager in the storm.
            const tile = building?.visitTiles?.find(place => !this.reservations.heldByOther(tileKey(place.tileX, place.tileY), agentId)
                && this._isStandable(place.tileX, place.tileY));
            if (!tile) return null;
            return this._placeAllocation(this._storePlace(agentId, {
                buildingType: 'shelter', role, tileX: tile.tileX, tileY: tile.tileY,
                slotId: `shelter:${tileKey(tile.tileX, tile.tileY)}`,
            }, now));
        }
        const routine = ROUTINE_ROLES.includes(role) ? role : null;
        if (routine && this.routineHolders(routine, now, agentId) >= this.routineCap(routine, routineCap)) {
            this.metrics.routineRefusals++;
            return null;
        }

        const resolvedBuilding = this._resolveBuilding(building, intent);
        const buildingType = this._buildingType(resolvedBuilding, intent);
        const { slots, unwalkable } = shared || this._visitSlots(resolvedBuilding, buildingType, candidates);
        if (slots.length === 0) {
            this.metrics.rejected++;
            return null;
        }

        const existingReservation = this._reservationForAgent(agentId);
        const buildingCapacity = this._buildingCapacity(resolvedBuilding, buildingType, slots.length, intent);
        const hasWalkableSlot = unwalkable < slots.length;
        // W4.2 — door discipline: past capacity a working visitor waits in
        // its landmark's approach file, then its outer ring, by arrival.
        const linePlace = this._lineSlot({
            agentId,
            working: agent?.status === AgentStatus.WORKING && !role,
            building: resolvedBuilding,
            buildingType,
            intent,
            candidates,
            buildingCapacity,
            existingReservation,
            now,
        });
        if (linePlace === null) {
            // Nowhere to wait: no slot score can change that.
            if (hasWalkableSlot) this.metrics.unwalkableSkipped += unwalkable;
            this.metrics.rejected++;
            return null;
        }

        const sourceTile = this._spriteTile(sprite) || this._agentTile(agent);
        const buildingOccupancy = this._buildingOccupancy(resolvedBuilding, buildingType, agentId);
        const walkDistances = this._slotWalkDistances(sourceTile, slots, shared?.walks);

        const preference = !routine && !candidates?.length
            ? this._tablePreference(buildingType, [{ sprite, intent }], slots, now)?.get(agentId)
            : null;
        let best = null;
        for (let slotIndex = 0; slotIndex < slots.length; slotIndex++) {
            const slot = slots[slotIndex];
            const scored = this._scoreSlot({
                slot,
                agentId,
                buildingType,
                sourceTile,
                buildingCapacity,
                buildingOccupancy,
                existingReservation,
                entrance: resolvedBuilding?.entrance,
                intent,
                now,
                walkDistance: walkDistances ? walkDistances[slotIndex] : null,
            });
            if (preference?.includes(slot)) scored.score -= WORKTABLE_BONUS;
            if (hasWalkableSlot && !scored.walkable) {
                this.metrics.unwalkableSkipped++;
                continue;
            }
            if (!best || scored.score < best.score || (scored.score === best.score && slot.slotId < best.slot.slotId)) {
                best = scored;
            }
        }

        if (!best) {
            this.metrics.rejected++;
            return null;
        }

        best = { ...best.slot, ...best };
        if (linePlace) {
            // A spilled body keeps the scored slot's facing, when it has one.
            best = { ...best, ...linePlace, facingPoint: linePlace.facingPoint || best.facingPoint || linePlace.doorPoint };
        }

        const previousReservationId = this.agentReservationIds.get(agentId);
        if (previousReservationId) this.reservations.delete(previousReservationId, best);

        const reservationId = this._nextReservationId(agentId);
        const expiresAt = now + this._reservationTtl(intent);
        const reservation = {
            id: reservationId,
            agentId,
            buildingType: best.buildingType,
            tileX: best.tileX,
            tileY: best.tileY,
            slotId: best.slotId,
            slotIndex: Number.isInteger(best.slotIndex) ? best.slotIndex : null,
            intentId: intent?.id || null,
            createdAt: now,
            expiresAt,
            score: best.score,
            walkable: best.walkable,
            scenic: best.scenic,
            overflow: best.overflow,
            queueGroup: best.queueGroup,
            queueIndex: best.queueIndex,
            queueDepth: best.queueDepth,
            queueOverflow: best.queueOverflow,
            buildingCapacity: best.buildingCapacity,
            tileCapacity: best.tileCapacity,
            buildingOccupancy: best.buildingOccupancy,
            tileOccupancy: best.tileOccupancy,
            projectedBuildingUse: best.projectedBuildingUse,
            projectedTileUse: best.projectedTileUse,
            overBuildingCapacity: best.overBuildingCapacity,
            overTileCapacity: best.overTileCapacity,
            clusterPressure: best.clusterPressure,
            relatedCluster: best.clustered,
            relatedDistance: Number.isFinite(best.relatedDistance) ? best.relatedDistance : null,
            facingPoint: best.facingPoint
                ? { x: best.facingPoint.x, y: best.facingPoint.y }
                : null,
            routine,
            line: !!best.line,
            queuedAt: best.line ? best.queuedAt : null,
            queueSeq: best.line ? best.queueSeq : null,
        };
        this.reservations.set(reservationId, reservation);
        this.agentReservationIds.set(agentId, reservationId);
        this.metrics.allocations++;
        if (reservation.scenic) this.metrics.scenicAllocations++;
        if (reservation.overflow) this.metrics.overflowAllocations++;
        if (best.clustered) this.metrics.clusteredAllocations++;
        if (reservation.queueIndex > 0) this.metrics.queuedAllocations++;
        if (reservation.queueOverflow) this.metrics.overCapacityAllocations++;
        if (reservation.clusterPressure > 0) this.metrics.clusterPressureAllocations++;

        return {
            tileX: reservation.tileX,
            tileY: reservation.tileY,
            slotId: reservation.slotId,
            slotIndex: reservation.slotIndex,
            reservationId,
            buildingType: reservation.buildingType,
            expiresAt,
            score: reservation.score,
            walkable: reservation.walkable,
            scenic: reservation.scenic,
            overflow: reservation.overflow,
            queueGroup: reservation.queueGroup,
            queueIndex: reservation.queueIndex,
            queueDepth: reservation.queueDepth,
            queueOverflow: reservation.queueOverflow,
            buildingCapacity: reservation.buildingCapacity,
            tileCapacity: reservation.tileCapacity,
            buildingOccupancy: reservation.buildingOccupancy,
            tileOccupancy: reservation.tileOccupancy,
            projectedBuildingUse: reservation.projectedBuildingUse,
            projectedTileUse: reservation.projectedTileUse,
            overBuildingCapacity: reservation.overBuildingCapacity,
            overTileCapacity: reservation.overTileCapacity,
            clusterPressure: reservation.clusterPressure,
            relatedCluster: reservation.relatedCluster,
            relatedDistance: reservation.relatedDistance,
            facingPoint: reservation.facingPoint,
            line: reservation.line,
        };
    }

    // W5-C — batch min-cost visit-slot assignment via SlotAuction.js
    // (exact Hungarian when max(m, n) <= 12, deterministic ε-auction when > 12,
    // flow-field distance weight 4.0, overflow penalty 35, 15% hysteresis discount,
    // and squad formation grouping).
    _ensureBatchScratch(numAgents, numSlots) {
        const matrixLen = Math.max(1, numAgents * numSlots);
        if (!this._batchCostMatrix || this._batchCostMatrix.length < matrixLen) {
            let cap = this._batchCostMatrix?.length || 256;
            while (cap < matrixLen) cap *= 2;
            this._batchCostMatrix = new Float64Array(cap);
        }
        if (!this._batchRawRow || this._batchRawRow.length < numSlots) {
            let cap = this._batchRawRow?.length || 64;
            while (cap < numSlots) cap *= 2;
            this._batchRawRow = new Float64Array(cap);
            this._batchTieRow = new Float64Array(cap);
            this._batchFlowRow = new Float64Array(cap);
            this._batchClusterRow = new Float64Array(cap);
            this._batchFacingRow = new Float64Array(cap);
        }
        if (!this._batchAssign || this._batchAssign.length < numAgents) {
            let cap = this._batchAssign?.length || 64;
            while (cap < numAgents) cap *= 2;
            this._batchAssign = new Int32Array(cap);
        }
    }

    _squadKeyForItem(agentId, agent, intent, batchChildParentIds) {
        const meta = this.agentMeta.get(agentId);
        const teamName = agent?.teamName || meta?.teamName || null;
        if (teamName) return `team:${teamName}`;
        const squadId = agent?.squadId || intent?.squadId || null;
        if (squadId) return `squad:${squadId}`;
        const parentId = agent?.parentSessionId || meta?.parentSessionId || null;
        if (parentId) return `fam:${parentId}`;
        if (batchChildParentIds.has(agentId)) return `fam:${agentId}`;
        const related = this._relatedAgentIds(agentId);
        if (related && related.size > 0) return `fam:${agentId}`;
        return null;
    }

    _facingMatchBonus(item, slot, sourceTile) {
        if (!slot) return 0;
        const desiredFacing = item.intent?.facing || item.sprite?.direction || item.agent?.facing || null;
        if (slot.facing && desiredFacing && String(slot.facing) === String(desiredFacing)) {
            return 2.0;
        }
        if (slot.facingPoint && sourceTile) {
            const toSlotX = slot.tileX - sourceTile.tileX;
            const toSlotY = slot.tileY - sourceTile.tileY;
            const toFaceX = slot.facingPoint.x - slot.tileX;
            const toFaceY = slot.facingPoint.y - slot.tileY;
            const lenA = Math.hypot(toSlotX, toSlotY);
            const lenB = Math.hypot(toFaceX, toFaceY);
            if (lenA > 1e-4 && lenB > 1e-4) {
                const dot = (toSlotX * toFaceX + toSlotY * toFaceY) / (lenA * lenB);
                if (dot > 0) return dot * 1.5;
            }
        }
        return 0;
    }

    allocateBuildingBatch(buildingType, requests = [], options = {}) {
        if (this._disposed || !Array.isArray(requests) || requests.length === 0) return [];
        const normalizedType = this._normalizeBuildingType(buildingType);
        const building = options.building || (normalizedType ? this.buildings.get(normalizedType) || null : null);
        const wrapped = requests.map((req) => (
            req && !req.building && building
                ? { ...req, building }
                : req
        ));
        return this.allocateBatch(wrapped, options);
    }

    allocateBatch(requests = [], options = {}) {
        if (this._disposed || !Array.isArray(requests) || requests.length === 0) return [];
        const now = Number(options.now) || Date.now();
        this.cleanup(now);

        // Statuses and the map cannot change inside one synchronous batch, so
        // the first request to read the wait order or the spill ground checks it.
        this._checked = { ranking: false, ground: false };
        try {
            return this._allocateRequests(requests, now, options);
        } finally {
            this._checked = null;
        }
    }

    // What every visitor to one door shares while it is being filled.
    _visitSlots(building, buildingType, candidates) {
        const slots = this._candidateTiles({ building, buildingType, candidates });
        let unwalkable = 0;
        for (const slot of slots) {
            slot.queueGroup = this._slotQueueGroup(slot, buildingType);
            if (!this._isStandable(slot.tileX, slot.tileY)) unwalkable++;
        }
        return { slots, unwalkable, walks: new Map() };
    }

    _allocateRequests(requests, now, options) {
        const results = new Array(requests.length).fill(null);
        const groups = new Map();
        const candidateRefs = [];

        for (let index = 0; index < requests.length; index++) {
            const req = requests[index];
            if (!req) {
                this.metrics.rejected++;
                continue;
            }
            const agentId = this._agentId(req.agent, req.sprite, req.intent);
            if (!agentId) {
                this.metrics.rejected++;
                continue;
            }
            if (req.building?.restSeats || req.building?.commandQueue || req.role === 'shelter' || ROUTINE_ROLES.includes(req.role)) {
                results[index] = this.allocate(req, now);
                continue;
            }

            const resolvedBuilding = this._resolveBuilding(req.building, req.intent);
            const buildingType = this._buildingType(resolvedBuilding, req.intent);
            let groupKey = buildingType || '__scenic__';
            const hasCandidates = Array.isArray(req.candidates) && req.candidates.length > 0;
            if (hasCandidates) {
                let refIndex = candidateRefs.indexOf(req.candidates);
                if (refIndex === -1) {
                    refIndex = candidateRefs.length;
                    candidateRefs.push(req.candidates);
                }
                groupKey = `${groupKey}#cand:${refIndex}`;
            }

            let group = groups.get(groupKey);
            if (!group) {
                group = {
                    buildingType,
                    building: resolvedBuilding,
                    candidates: hasCandidates ? req.candidates : null,
                    items: [],
                };
                groups.set(groupKey, group);
            } else if (!group.building && resolvedBuilding) {
                group.building = resolvedBuilding;
            }

            group.items.push({
                requestIndex: index,
                request: req,
                agentId,
                agent: req.agent || null,
                sprite: req.sprite || null,
                building: resolvedBuilding,
                intent: req.intent || null,
            });
        }

        for (const group of groups.values()) {
            // Reserve the vacancies in arrival order before the auction.
            // Otherwise a large burst bids for every column (including the
            // wings) even though its tail will be sent to the line. Existing
            // lines advance through _lineSlot, including on a reversed batch.
            const waiting = [];
            if (APPROACH_FILES[group.buildingType]) {
                let vacancies = this._buildingCapacity(group.building, group.buildingType,
                    group.building?.visitTiles?.length || 1, group.items[0].intent);
                for (const other of this.reservations.atBuilding(group.buildingType)) {
                    if (other.expiresAt <= now) continue;
                    if (other.line) {
                        vacancies = 0;
                        break;
                    }
                    vacancies--;
                }
                group.items = group.items.filter(item => {
                    const own = this._reservationForAgent(item.agentId);
                    if (own?.buildingType === group.buildingType && !own.line) return true;
                    if (vacancies-- > 0 || (!item.intent && item.agent?.status !== AgentStatus.WORKING)
                        || String(item.intent?.source).toLowerCase() === 'ambient') return true;
                    waiting.push(item);
                    return false;
                });
            }
            const batchResults = this._solveBuildingBatch(
                group.buildingType,
                group.building,
                group.candidates,
                group.items,
                now,
                options,
            );
            for (let i = 0; i < group.items.length; i++) {
                results[group.items[i].requestIndex] = batchResults[i] || null;
            }
            this._allocateOverflow(group, waiting, now, (item, place) => { results[item.requestIndex] = place; });
        }
        return results;
    }

    // The tail of a burst queues in arrival order against one set of slots.
    _allocateOverflow({ building, buildingType, candidates }, items, now, assign) {
        if (!items.length) return;
        const shared = this._visitSlots(building, buildingType, candidates);
        for (const item of items) {
            assign(item, this.allocate(item.request, now, item.building === building ? shared : null));
        }
    }

    _solveBuildingBatch(buildingType, building, sharedCandidates, items, now, options = {}) {
        const m = items.length;
        const out = new Array(m).fill(null);
        if (m === 0) return out;

        const slots = this._candidateTiles({
            building,
            buildingType,
            candidates: sharedCandidates,
        });
        if (slots.length === 0) {
            this.metrics.rejected += m;
            return out;
        }

        const standableFlags = new Uint8Array(slots.length);
        let hasStandable = false;
        for (let j = 0; j < slots.length; j++) {
            const ok = this._isStandable(slots[j].tileX, slots[j].tileY);
            standableFlags[j] = ok ? 1 : 0;
            if (ok) hasStandable = true;
        }

        const eligibleSlots = [];
        for (let j = 0; j < slots.length; j++) {
            if (hasStandable && !standableFlags[j]) {
                this.metrics.unwalkableSkipped++;
                continue;
            }
            eligibleSlots.push(slots[j]);
        }
        const n = eligibleSlots.length;
        if (n === 0) {
            this.metrics.rejected += m;
            return out;
        }

        const batchIds = new Set();
        const batchChildParentIds = new Set();
        for (let i = 0; i < m; i++) {
            const it = items[i];
            batchIds.add(it.agentId);
            const parentId = it.agent?.parentSessionId || this.agentMeta.get(it.agentId)?.parentSessionId;
            if (parentId) batchChildParentIds.add(String(parentId));
        }

        const heldByOutside = new Set();
        let outsideInsideCount = 0;
        for (const reservation of this.reservations.atBuilding(buildingType)) {
            if (reservation.expiresAt <= now) continue;
            if (reservation.buildingType !== buildingType) continue;
            if (batchIds.has(reservation.agentId)) continue;
            if (!reservation.line) {
                outsideInsideCount++;
                heldByOutside.add(reservation.slotId);
            }
        }

        const sourceTiles = new Array(m);
        const walkDistanceRows = new Array(m);
        const existingReservations = new Array(m);
        const currentSlotIndices = new Int32Array(m);
        const squadKeys = new Array(m);
        const squadMembers = new Map();

        for (let i = 0; i < m; i++) {
            const it = items[i];
            const src = this._spriteTile(it.sprite) || this._agentTile(it.agent);
            sourceTiles[i] = src;
            walkDistanceRows[i] = this._slotWalkDistances(src, eligibleSlots);
            const existing = this._reservationForAgent(it.agentId);
            existingReservations[i] = existing;

            let curIdx = -1;
            if (
                existing
                && existing.expiresAt > now
                && existing.buildingType === buildingType
                && !existing.line
            ) {
                for (let j = 0; j < n; j++) {
                    if (eligibleSlots[j].slotId === existing.slotId) {
                        curIdx = j;
                        break;
                    }
                }
            }
            currentSlotIndices[i] = curIdx;

            const squadKey = this._squadKeyForItem(it.agentId, it.agent, it.intent, batchChildParentIds);
            squadKeys[i] = squadKey;
            if (squadKey) {
                let list = squadMembers.get(squadKey);
                if (!list) {
                    list = [];
                    squadMembers.set(squadKey, list);
                }
                list.push(i);
            }
        }

        // Squad formation anchors: when >= 2 squadmates arrive together without an
        // existing squad reservation at this building, pick a shared free anchor
        // slot that minimizes average squad flow cost and maximizes nearby free slots.
        const squadAnchors = new Map();
        const claimedAnchors = new Set();
        for (const [squadKey, memberIndices] of squadMembers.entries()) {
            if (memberIndices.length < 2) continue;
            let existingAnchor = null;
            for (const memberIdx of memberIndices) {
                const cur = currentSlotIndices[memberIdx];
                if (cur >= 0) {
                    existingAnchor = eligibleSlots[cur];
                    break;
                }
            }
            if (!existingAnchor) {
                for (const reservation of this.reservations.atBuilding(buildingType)) {
                    if (reservation.expiresAt <= now || reservation.buildingType !== buildingType || reservation.line) continue;
                    const resSquad = this._squadKeyForItem(reservation.agentId, null, null, batchChildParentIds);
                    if (resSquad === squadKey) {
                        existingAnchor = reservation;
                        break;
                    }
                }
            }
            if (existingAnchor) {
                squadAnchors.set(squadKey, existingAnchor);
                continue;
            }

            let bestAnchorIdx = -1;
            let bestAnchorScore = Infinity;
            for (let j = 0; j < n; j++) {
                const slot = eligibleSlots[j];
                if (heldByOutside.has(slot.slotId)) continue;
                let distSum = 0;
                for (let k = 0; k < memberIndices.length; k++) {
                    const mi = memberIndices[k];
                    const wRow = walkDistanceRows[mi];
                    const d = Number.isFinite(wRow?.[j])
                        ? wRow[j]
                        : (sourceTiles[mi] ? this._distance(sourceTiles[mi], slot) : 0);
                    distSum += d;
                }
                const avgDist = distSum / memberIndices.length;
                let nearbyFree = 0;
                for (let j2 = 0; j2 < n; j2++) {
                    if (j2 === j || heldByOutside.has(eligibleSlots[j2].slotId)) continue;
                    if (this._distance(slot, eligibleSlots[j2]) <= RELATED_CLUSTER_RADIUS) nearbyFree++;
                }
                const claimedPenalty = claimedAnchors.has(j) ? 18 : 0;
                const score = avgDist * SLOT_FLOW_WEIGHT
                    - Math.min(nearbyFree, memberIndices.length - 1) * 10
                    + (slot.overflow ? SLOT_OVERFLOW_PENALTY : 0)
                    + claimedPenalty;
                if (score < bestAnchorScore) {
                    bestAnchorScore = score;
                    bestAnchorIdx = j;
                }
            }
            if (bestAnchorIdx >= 0) {
                claimedAnchors.add(bestAnchorIdx);
                squadAnchors.set(squadKey, eligibleSlots[bestAnchorIdx]);
            }
        }

        const table = !sharedCandidates?.length
            ? this._tablePreference(buildingType, items, eligibleSlots, now) : null;
        // Build row-major m x n cost matrix in reusable typed-array scratch.
        this._ensureBatchScratch(m, n);
        const costMatrix = this._batchCostMatrix;
        const rawRow = this._batchRawRow;
        const tieRow = this._batchTieRow;
        const flowRow = this._batchFlowRow;
        const clusterRow = this._batchClusterRow;
        const facingRow = this._batchFacingRow;
        const assign = this._batchAssign;

        // Rows share a fixed reservation snapshot until the solver commits.
        // Cache the two strongest distinct owners so ignoring the bidder is
        // exact even when its planted body and reservation are both present.
        // Related/project bonuses are zero outside three tiles. Keep nearby
        // terms in reservation order for bit-identical floating point sums.
        const bins = new Map();
        const columns = eligibleSlots.map(slot => {
            if (heldByOutside.has(slot.slotId)) return null;
            const column = { slot, top: this._poseLeaders(slot, now), nearby: [], door: doorCost(slot, building?.entrance) };
            const key = Math.floor(slot.tileX / RELATED_CLUSTER_RADIUS) * 65536 + Math.floor(slot.tileY / RELATED_CLUSTER_RADIUS);
            let bucket = bins.get(key);
            if (!bucket) bins.set(key, bucket = []);
            bucket.push(column);
            return column;
        });
        for (const r of this.reservations.atBuilding(buildingType)) {
            const cx = Math.floor(r.tileX / RELATED_CLUSTER_RADIUS);
            const cy = Math.floor(r.tileY / RELATED_CLUSTER_RADIUS);
            const project = this.agentMeta.get(r.agentId)?.projectKey;
            for (let x = cx - 1; x <= cx + 1; x++) {
                for (let y = cy - 1; y <= cy + 1; y++) {
                    const bucket = bins.get(x * 65536 + y);
                    if (!bucket) continue;
                    for (const column of bucket) {
                        const distance = this._distance(r, column.slot);
                        if (distance <= RELATED_CLUSTER_RADIUS) column.nearby.push({ id: r.agentId, distance, project });
                    }
                }
            }
        }

        for (let i = 0; i < m; i++) {
            const it = items[i];
            const src = sourceTiles[i];
            const wRow = walkDistanceRows[i];
            const curIdx = currentSlotIndices[i];
            const squadKey = squadKeys[i];
            const squadAnchor = squadKey ? squadAnchors.get(squadKey) || null : null;
            const related = this._relatedAgentIds(it.agentId);
            const project = this.agentMeta.get(it.agentId)?.projectKey;
            const targetSlotIndex = Number(it.intent?.targetSlotIndex ?? it.intent?.payload?.targetSlotIndex);
            let bestAltCost = Infinity;

            for (let j = 0; j < n; j++) {
                const slot = eligibleSlots[j];
                const column = columns[j];
                if (!column) {
                    rawRow[j] = Infinity;
                    continue;
                }

                const flowCost = Number.isFinite(wRow?.[j])
                    ? wRow[j]
                    : (src ? this._distance(src, slot) : 0);

                let relatedClusterBonus = 0;
                let existingRelatedDist = Infinity;
                let projectBonus = 0;
                for (const other of column.nearby) {
                    if (other.id === it.agentId) continue;
                    if (other.distance < existingRelatedDist && related?.has(other.id)) existingRelatedDist = other.distance;
                    if (project && other.project) projectBonus += (other.project === project ? 1 : -1) * (1 - other.distance / 3);
                }
                if (existingRelatedDist <= RELATED_CLUSTER_RADIUS) {
                    relatedClusterBonus = Math.max(
                        relatedClusterBonus,
                        (1 - existingRelatedDist / RELATED_CLUSTER_RADIUS) * 18 + 6,
                    );
                }
                if (squadAnchor) {
                    const anchorDist = this._distance(squadAnchor, slot);
                    if (anchorDist <= RELATED_CLUSTER_RADIUS) {
                        relatedClusterBonus = Math.max(
                            relatedClusterBonus,
                            (1 - anchorDist / RELATED_CLUSTER_RADIUS) * 18 + 6,
                        );
                    }
                }

                const facingMatchBonus = this._facingMatchBonus(it, slot, src);
                let tieOffset = this._posePressure(slot, it.agentId, now, column.top) + column.door;
                // A route already adopted by the sprite keeps its stop
                // across slow ticks. A new intent can still choose afresh.
                if (j === curIdx && it.sprite?._lastVisitSlotId === slot.slotId
                    && existingReservations[i].intentId === (it.intent?.id || null)) {
                    tieOffset -= SAME_AGENT_SLOT_BONUS;
                }
                if (table?.get(it.agentId)?.includes(slot)) tieOffset -= WORKTABLE_BONUS;
                const intentBonus = this._intentSlotBonus(it.intent, slot);
                if (intentBonus > 0) tieOffset -= intentBonus;
                if (Number.isInteger(targetSlotIndex) && targetSlotIndex === slot.slotIndex) {
                    tieOffset -= TARGET_SLOT_INDEX_BONUS;
                }
                tieOffset -= Math.max(-0.8, Math.min(0.8, projectBonus));
                if (slot.scenic) tieOffset += it.intent?.source === 'ambient' ? -14 : 10;

                flowRow[j] = flowCost;
                clusterRow[j] = relatedClusterBonus;
                facingRow[j] = facingMatchBonus;
                tieRow[j] = tieOffset;

                const rawCost = buildVisitSlotCost({
                    flowCost,
                    overflow: !!slot.overflow,
                    relatedClusterBonus,
                    facingMatchBonus,
                    isCurrentSlot: false,
                    bestAltCost: 0,
                }) + tieOffset;
                rawRow[j] = rawCost;
                if (j !== curIdx && rawCost < bestAltCost) {
                    bestAltCost = rawCost;
                }
            }

            const rowOffset = i * n;
            for (let j = 0; j < n; j++) {
                if (!Number.isFinite(rawRow[j])) {
                    costMatrix[rowOffset + j] = Infinity;
                    continue;
                }
                if (j === curIdx && curIdx >= 0) {
                    const altCost = Number.isFinite(bestAltCost)
                        ? Math.max(0, bestAltCost)
                        : Math.max(0, rawRow[j]);
                    costMatrix[rowOffset + j] = buildVisitSlotCost({
                        flowCost: flowRow[j],
                        overflow: !!eligibleSlots[j].overflow,
                        relatedClusterBonus: clusterRow[j],
                        facingMatchBonus: facingRow[j],
                        isCurrentSlot: true,
                        bestAltCost: altCost,
                    }) + tieRow[j];
                } else {
                    costMatrix[rowOffset + j] = rawRow[j];
                }
            }
        }

        const solverOptions = options.solverOptions || null;
        solveSlotAssignment(costMatrix, m, n, assign, solverOptions);
        const usedAuction = Boolean(solverOptions?.forceAuction) || Math.max(m, n) > SLOT_HUNGARIAN_MAX;
        this.metrics.batchSolves++;
        if (usedAuction) this.metrics.auctionSolves++;
        else this.metrics.hungarianSolves++;

        const buildingCapacity = this._buildingCapacity(building, buildingType, slots.length, items[0].intent);
        const buildingOccupancy = this._buildingOccupancy(building, buildingType, null);
        let committedInside = outsideInsideCount;
        const overflowIndices = [];

        // The solver sees outside reservations, but cannot express a cost
        // between two *new* assignments in one matrix cell. Give each new
        // arrival one chance to take a vacant, clearer place. Keep the
        // solver's travel, intent and squad costs, and never displace a peer.
        const claimed = new Set(assign.subarray(0, m));
        claimed.delete(-1);
        for (let i = 0; i < m; i++) {
            let slotIdx = assign[i];
            if (slotIdx < 0 || slotIdx >= n) {
                overflowIndices.push(i);
                continue;
            }
            const it = items[i];
            const existing = existingReservations[i];
            const alreadyInside = existing?.buildingType === buildingType && existing.expiresAt > now && !existing.line;

            if (!alreadyInside && claimed.size > 1 && claimed.size < n) {
                claimed.delete(slotIdx);
                let best = Infinity;
                for (let j = 0; j < n; j++) {
                    if (claimed.has(j) || heldByOutside.has(eligibleSlots[j].slotId)) continue;
                    let pressure = 0;
                    for (const other of claimed) {
                        pressure = Math.max(pressure, tilePoseCost(eligibleSlots[j], eligibleSlots[other], this.pathfinder?.surfaceRegistry));
                    }
                    const cost = costMatrix[i * n + j] + pressure;
                    if (cost < best || (cost === best && j === assign[i])) {
                        best = cost;
                        slotIdx = j;
                    }
                }
                claimed.add(slotIdx);
            }
            const slot = eligibleSlots[slotIdx];
            const score = costMatrix[i * n + slotIdx];
            const hysteresisHeld = slotIdx === currentSlotIndices[i] && currentSlotIndices[i] >= 0;
            if (hysteresisHeld) this.metrics.hysteresisHolds++;

            const tileOccupancy = this._tileOccupancy(slot.tileX, slot.tileY, it.agentId);
            const clusterPressure = this._clusterPressureAt(slot.tileX, slot.tileY, it.agentId);
            const capacityLimit = Math.max(1, Number(slot.capacity) || buildingCapacity);
            const projectedTileUse = tileOccupancy;
            const projectedBuildingUse = buildingOccupancy + committedInside;
            const overTileCapacity = Math.max(0, projectedTileUse - capacityLimit + 1);
            const overBuildingCapacity = Math.max(0, projectedBuildingUse - buildingCapacity + 1);
            const queueOverflow = !!slot.overflow || overTileCapacity > 0 || overBuildingCapacity > 0;
            const queueGroup = this._slotQueueGroup(slot, buildingType);
            const queueDepth = queueOverflow
                ? this._queueDepth(queueGroup, it.agentId, now, { overflowOnly: true })
                : 0;
            const queueIndex = queueOverflow ? queueDepth : 0;
            const squadAnchor = squadKeys[i] ? squadAnchors.get(squadKeys[i]) || null : null;
            const relatedDistance = Math.min(
                this._nearestRelatedReservationDistance(it.agentId, buildingType, slot),
                squadAnchor ? this._distance(squadAnchor, slot) : Infinity,
            );
            const clustered = relatedDistance <= RELATED_CLUSTER_RADIUS;

            const previousReservationId = this.agentReservationIds.get(it.agentId);
            if (previousReservationId) this.reservations.delete(previousReservationId, slot);

            const reservationId = this._nextReservationId(it.agentId);
            const expiresAt = now + this._reservationTtl(it.intent);
            const reservation = {
                id: reservationId,
                agentId: it.agentId,
                buildingType,
                tileX: slot.tileX,
                tileY: slot.tileY,
                slotId: slot.slotId,
                slotIndex: Number.isInteger(slot.slotIndex) ? slot.slotIndex : slotIdx,
                intentId: it.intent?.id || null,
                createdAt: now,
                expiresAt,
                score,
                walkable: this._isStandable(slot.tileX, slot.tileY),
                scenic: !!slot.scenic,
                overflow: !!slot.overflow,
                queueGroup,
                queueIndex,
                queueDepth,
                queueOverflow,
                buildingCapacity,
                tileCapacity: capacityLimit,
                buildingOccupancy,
                tileOccupancy,
                projectedBuildingUse,
                projectedTileUse,
                overBuildingCapacity,
                overTileCapacity,
                clusterPressure,
                relatedCluster: clustered,
                relatedDistance: Number.isFinite(relatedDistance) ? relatedDistance : null,
                facingPoint: slot.facingPoint
                    ? { x: slot.facingPoint.x, y: slot.facingPoint.y }
                    : null,
                routine: null,
                line: false,
                queuedAt: null,
                queueSeq: null,
                solver: usedAuction ? 'auction' : 'hungarian',
                hysteresisHeld,
                pose: slot.pose || null,
                facing: slot.facing || null,
            };
            this.reservations.set(reservationId, reservation);
            this.agentReservationIds.set(it.agentId, reservationId);
            committedInside++;
            this.metrics.allocations++;
            if (reservation.scenic) this.metrics.scenicAllocations++;
            if (reservation.overflow) this.metrics.overflowAllocations++;
            if (clustered) this.metrics.clusteredAllocations++;
            if (reservation.queueIndex > 0) this.metrics.queuedAllocations++;
            if (reservation.queueOverflow) this.metrics.overCapacityAllocations++;
            if (reservation.clusterPressure > 0) this.metrics.clusterPressureAllocations++;

            out[i] = {
                tileX: reservation.tileX,
                tileY: reservation.tileY,
                slotId: reservation.slotId,
                slotIndex: reservation.slotIndex,
                reservationId,
                buildingType: reservation.buildingType,
                expiresAt,
                score: reservation.score,
                walkable: reservation.walkable,
                scenic: reservation.scenic,
                overflow: reservation.overflow,
                queueGroup: reservation.queueGroup,
                queueIndex: reservation.queueIndex,
                queueDepth: reservation.queueDepth,
                queueOverflow: reservation.queueOverflow,
                buildingCapacity: reservation.buildingCapacity,
                tileCapacity: reservation.tileCapacity,
                buildingOccupancy: reservation.buildingOccupancy,
                tileOccupancy: reservation.tileOccupancy,
                projectedBuildingUse: reservation.projectedBuildingUse,
                projectedTileUse: reservation.projectedTileUse,
                overBuildingCapacity: reservation.overBuildingCapacity,
                overTileCapacity: reservation.overTileCapacity,
                clusterPressure: reservation.clusterPressure,
                relatedCluster: reservation.relatedCluster,
                relatedDistance: reservation.relatedDistance,
                facingPoint: reservation.facingPoint,
                line: reservation.line,
                solver: reservation.solver,
                hysteresisHeld: reservation.hysteresisHeld,
                pose: reservation.pose,
                facing: reservation.facing,
            };
        }

        // Route excess agents past slot/building capacity through single-agent
        // line/overflow allocation so door-queue and outer-ring rules hold.
        this._allocateOverflow({ building, buildingType, candidates: sharedCandidates }, overflowIndices.map(i => items[i]), now,
            (item, place) => { out[items.indexOf(item)] = place; });

        return out;
    }

    // W4.2 — door discipline (PL-P8 / P14). A working visitor that finds its
    // landmark full, or others already waiting there, joins the approach
    // file (`APPROACH_FILES`) in arrival order: rank 0 faces the entrance and
    // each later place faces the one ahead. Ranks past the file take the
    // outer ring (`VISIT_OVERFLOW_TILES`) nearest first, and ranks past the
    // ring take the court or the nearest free exterior ground. A waiting body asks again at every dwell end, so
    // it steps up when a place ahead frees, and the first `capacity - inside`
    // ranks go in. Undefined keeps the scored slot; null means no ground is left.
    _lineSlot({ agentId, working, building, buildingType, intent, candidates, buildingCapacity, existingReservation, now }) {
        const file = APPROACH_FILES[buildingType];
        if (!file || (!working && candidates?.length)) return undefined;
        if ((!intent && !working) || String(intent?.source || '').toLowerCase() === 'ambient') return undefined;
        const own = existingReservation?.buildingType === buildingType && existingReservation.expiresAt > now
            ? existingReservation
            : null;
        if (own && !own.line) return undefined;
        const line = this.reservations.lineAt(buildingType);
        const inside = (this.reservations.atBuilding(buildingType).size || 0) - line.length;
        const queuedAt = own ? own.queuedAt : now;
        const queueSeq = own ? own.queueSeq : (this._lineSequence || 0) + 1;
        const rank = lineRank(line, queuedAt, queueSeq);
        if (rank < buildingCapacity - inside) return undefined;
        if (!own) this._lineSequence = queueSeq;

        const ring = VISIT_OVERFLOW_TILES[buildingType] || [];
        const door = building?.entrance || file[0];
        const placeId = (index) => (index < file.length
            ? `${buildingType}:line:${index}`
            : `${buildingType}:ring:${index - file.length}`);
        // A body ahead that has not yet asked again still holds its old
        // place; never share it, take the next free one back.
        let index = rank;
        while (index < file.length + ring.length && this.reservations.slotHeldByOther(placeId(index), agentId)) index++;
        let place;
        let slotId;
        let facingPoint = null;
        if (index < file.length) {
            place = file[index];
            slotId = placeId(index);
            const ahead = index > 0 ? file[index - 1] : door;
            facingPoint = { x: ahead.tileX, y: ahead.tileY };
        } else if (index < file.length + ring.length) {
            place = ring[index - file.length];
            slotId = placeId(index);
            facingPoint = { x: door.tileX, y: door.tileY };
        } else if (COURTYARD_STANDS[buildingType]) {
            // Spill into the adjacent court, never back into the full building.
            // Avoid the walking fan's need to split a stack
            // so instant arrivals and walkers have the same reservation.
            let pressure = RESERVED_PENALTY;
            for (const tile of COURTYARD_STANDS[buildingType]) {
                const key = tileKey(tile.tileX, tile.tileY);
                // A body on this very tile always costs RESERVED_PENALTY.
                if (this.reservations.heldByOther(key, agentId) || !this._isStandable(tile.tileX, tile.tileY)) continue;
                const cost = this._posePressure(tile, agentId, now);
                if (cost >= RESERVED_PENALTY) continue;
                const id = `${buildingType}:court:${key}`;
                if (own?.slotId !== id && cost >= pressure) continue;
                place = tile;
                slotId = id;
                pressure = cost;
                facingPoint = { x: door.tileX, y: door.tileY };
                if (own?.slotId === id) break;
            }
        }
        if (!place) {
            // A long line can exhaust even the court. Continue outside
            // the door instead of falling through to the scored work slot.
            // The spill ground already keeps off every known building's slots.
            const extra = this.buildings.get(buildingType) === building ? EMPTY : building?.visitTiles;
            place = this._availableOverflowTiles(buildingType, file.at(-1), agentId, extra).next().value;
            if (!place) return null;
            slotId = `${buildingType}:spill:${tileKey(place.tileX, place.tileY)}`;
        }
        return {
            tileX: place.tileX,
            tileY: place.tileY,
            slotId,
            slotIndex: null,
            walkable: this._isStandable(place.tileX, place.tileY),
            scenic: false,
            overflow: true,
            line: true,
            queuedAt,
            queueSeq,
            queueGroup: `${buildingType}:line`,
            queueIndex: rank,
            queueDepth: line.length + (own ? 0 : 1),
            queueOverflow: true,
            facingPoint,
            doorPoint: { x: door.tileX, y: door.tileY },
        };
    }

    // W4.3 / W4.4 — live reservations on a routine leg, other than `exceptAgentId`'s.
    routineHolders(role, now = Date.now(), exceptAgentId = null) {
        let count = 0;
        for (const reservation of this.reservations.values()) {
            if (reservation.routine !== role || reservation.expiresAt <= now) continue;
            if (exceptAgentId && reservation.agentId === exceptAgentId) continue;
            count++;
        }
        return count;
    }

    // Strollers: STROLL_CAP, lowered by the daypart; errands: a third of the
    // live agents; a wind-down is never refused.
    routineCap(role, requested = null) {
        if (role === 'stroll') {
            const cap = requested == null ? NaN : Number(requested);
            return Number.isFinite(cap) ? Math.max(0, Math.min(STROLL_CAP, cap)) : STROLL_CAP;
        }
        if (role === 'errand') return errandCap(this.agentSprites?.length || 0);
        return Infinity;
    }

    // 7.1 — the free seat the villager reaches soonest on foot (a seat across
    // the water is far however close it looks); its own seat while it still
    // holds one. With every seat taken it stands beside the nearest seat.
    // AG-2 — `restAt` names the building a patron must rest at (a lead
    // waiting on its subagents, a Tavern wind-down): only that building's
    // seats, then its authored standing room (townPlan `REST_STANDS`, the bar
    // first), then the stand ring beside its seats, so the crowd grows in one
    // place and never borrows Command's steps or the pier. An idle villager
    // whose nearest seat is that building's stands there too.
    _allocateRestSeat({ agentId, agent, sprite, now, dayHour = null, restAt = null }) {
        const own = this._reservationForAgent(agentId);
        const taken = new Set();
        // Guard against double-booking a seat or standing tile occupied by a
        // live resting sprite even if its reservation expired (e.g. hidden tab).
        const standing = new Set();
        for (const other of this.agentSprites) {
            if (!other || other.visitRole !== 'rest') continue;
            const otherId = this._agentId(other.agent, other, null);
            if (!otherId || otherId === agentId) continue;
            if (other.leaving || other._archiveAnim || other.agent?.isDeparted === true || other.isArrivalPending?.()) continue;
            const otherSeat = other._restSeat || other._seatedSeat?.() || null;
            if (otherSeat?.id) {
                taken.add(otherSeat.id);
                standing.add(slotKey(otherSeat));
            } else {
                const tile = other._lastTargetTile || this._spriteTile(other) || this._agentTile(other.agent);
                if (tile && Number.isFinite(Number(tile.tileX)) && Number.isFinite(Number(tile.tileY))) {
                    standing.add(slotKey({ tileX: Math.round(Number(tile.tileX)), tileY: Math.round(Number(tile.tileY)) }));
                }
            }
        }
        const isTaken = seat => taken.has(seat.id) || this.reservations.slotHeldByOther(`seat:${seat.id}`, agentId);
        const isStoodOn = (tile) => {
            if (standing.has(slotKey(tile))) return true;
            for (const other of this.reservations.tiles.get(tileKey(tile.tileX, tile.tileY)) || EMPTY) {
                if (other.agentId !== agentId && other.buildingType === REST_SEAT_BUILDING_TYPE) return true;
            }
            return false;
        };
        const seats = restAt ? REST_SEATS.filter((seat) => seat.building === restAt) : REST_SEATS;
        if (own?.buildingType === REST_SEAT_BUILDING_TYPE && own.seat && own.expiresAt > now && !isTaken(own.seat)
            && (!restAt || own.seat.building === restAt)) {
            return this._placeAllocation(this._storePlace(agentId, own, now));
        }
        const heldSeat = sprite?.visitRole === 'rest' ? (sprite._restSeat || sprite._seatedSeat?.() || null) : null;
        if (heldSeat?.id && !isTaken(heldSeat)
            && (!restAt || heldSeat.building === restAt)
            && this._isWalkable(heldSeat.tileX, heldSeat.tileY)) {
            return this._placeAllocation(this._storePlace(agentId, {
                buildingType: REST_SEAT_BUILDING_TYPE,
                tileX: heldSeat.tileX,
                tileY: heldSeat.tileY,
                slotId: `seat:${heldSeat.id}`,
                seat: heldSeat,
                restBuilding: heldSeat.building || null,
                role: 'rest',
                facingPoint: seatFacingPoint(heldSeat),
            }, now));
        }
        const source = this._spriteTile(sprite) || this._agentTile(agent);
        const free = seats.filter(seat => !isTaken(seat) && this._isWalkable(seat.tileX, seat.tileY));
        if (!free.length && own?.buildingType === REST_SEAT_BUILDING_TYPE && !own.seat
            && (!restAt || own.restBuilding === restAt) && !isStoodOn(own)) {
            return this._placeAllocation(this._storePlace(agentId, own, now));
        }
        const steps = source && free.length > 1 ? this._walkSteps(source, free) : null;
        const bySource = (free.length ? free : seats)
            .map((seat) => {
                const direct = source ? this._distance(source, seat) : 0;
                const walked = steps ? steps.get(`${seat.tileX},${seat.tileY}`) ?? SEAT_UNREACHED_STEPS + direct : direct;
                // A little extra walking buys a clear sip. Never move a
                // sitter or send an idle villager past the Tavern for it.
                const spacing = seat.building === 'tavern' && (!source || direct > 0)
                    ? Math.min(8, this._posePressure(seat, agentId, now) / 6) : 0;
                return { seat, distance: walked + restSeatStepBias(dayHour, seat) + spacing };
            })
            .sort((a, b) => (a.distance - b.distance) || a.seat.id.localeCompare(b.seat.id));
        if (free.length) {
            const { seat } = bySource[0];
            return this._placeAllocation(this._storePlace(agentId, {
                buildingType: REST_SEAT_BUILDING_TYPE,
                tileX: seat.tileX,
                tileY: seat.tileY,
                slotId: `seat:${seat.id}`,
                seat,
                restBuilding: seat.building || null,
                role: 'rest',
                facingPoint: seatFacingPoint(seat),
            }, now));
        }
        // Overflow: the building's standing room, else stand at the nearest
        // seat's cluster, never on a seat; a patron of `restAt` stands from
        // its first authored seat outward.
        const standAt = restAt || bySource[0]?.seat.building || null;
        const room = REST_STANDS[standAt];
        for (const tile of room?.tiles || []) {
            const key = tileKey(tile.tileX, tile.tileY);
            if (isStoodOn(tile) || !this._isStandable(tile.tileX, tile.tileY)) continue;
            return this._placeAllocation(this._storePlace(agentId, {
                buildingType: REST_SEAT_BUILDING_TYPE,
                tileX: tile.tileX,
                tileY: tile.tileY,
                slotId: `seat-stand:${key}`,
                seat: null,
                restBuilding: standAt,
                role: 'rest',
                overflow: true,
                facingPoint: { x: room.facing.tileX, y: room.facing.tileY },
            }, now));
        }
        for (const seat of restAt ? seats : bySource.map((entry) => entry.seat)) {
            for (const [ox, oy] of SEAT_STAND_RING) {
                const tileX = seat.tileX + ox;
                const tileY = seat.tileY + oy;
                const key = tileKey(tileX, tileY);
                if (REST_SEAT_TILES.has(key) || isStoodOn({ tileX, tileY }) || !this._isStandable(tileX, tileY)) continue;
                return this._placeAllocation(this._storePlace(agentId, {
                    buildingType: REST_SEAT_BUILDING_TYPE,
                    tileX,
                    tileY,
                    slotId: `seat-stand:${key}`,
                    seat: null,
                    restBuilding: restAt || seat.building || null,
                    role: 'rest',
                    overflow: true,
                    facingPoint: { x: seat.tileX, y: seat.tileY },
                }, now));
            }
        }
        this.metrics.rejected++;
        return null;
    }

    // Walking steps (8-neighbour, no corner cutting) from `source` to each
    // target tile. A step is as walkable backwards, so each target keeps one
    // distance field and every villager reads its own tile from it. Null without
    // a pathfinder grid; unreached targets are missing from the map.
    _walkSteps(source, targets) {
        const pathfinder = this.pathfinder;
        if (!pathfinder || typeof pathfinder.isWalkable !== 'function') return null;
        let start = { tileX: Math.round(source.tileX), tileY: Math.round(source.tileY) };
        if (!this._isWalkable(start.tileX, start.tileY)) {
            start = pathfinder.nearestWalkable?.(start.tileX, start.tileY, 3) || null;
            if (!start) return null;
        }
        const version = pathfinder._topologyVersion;
        let walks = this._seatWalks;
        // A pathfinder without a version cannot say when its grid changes.
        if (!walks || version === undefined || walks.pathfinder !== pathfinder || walks.version !== version) {
            const open = new Uint8Array(OCCUPANCY_CELLS);
            for (let index = 0; index < OCCUPANCY_CELLS; index++) {
                open[index] = this._isWalkable(index % MAP_SIZE, Math.floor(index / MAP_SIZE)) ? 1 : 0;
            }
            this._seatWalks = walks = { pathfinder, version, open, fields: new Map() };
        }
        const from = start.tileY * MAP_SIZE + start.tileX;
        const found = new Map();
        for (const target of targets) {
            const tileX = Math.round(target.tileX), tileY = Math.round(target.tileY);
            const key = tileKey(tileX, tileY);
            let field = walks.fields.get(key);
            if (!field) walks.fields.set(key, field = walkField(walks.open, tileX, tileY));
            if (field[from] >= 0) found.set(key, field[from]);
        }
        return found;
    }

    // A context refresh can reuse the same building objects and edit their
    // tiles in place, so a layout is compared tile by tile.
    _overflowLayout(extra) {
        const layout = [];
        for (const building of this.buildings.values()) {
            for (const tile of building.visitTiles || EMPTY) layout.push(tile.tileX, tile.tileY);
        }
        for (const tile of extra) layout.push(tile.tileX, tile.tileY);
        return layout;
    }

    // True while `made` (a spill ground or an exhaustion memo) still
    // describes this map, these bridges and these authored tiles.
    _overflowCurrent(made, extra) {
        if (!made || made.pathfinder !== this.pathfinder || made.topology !== this.pathfinder?._topologyVersion
            || made.bridges !== this.bridgeTiles || made.bridgeCount !== this.bridgeTiles?.size) return false;
        const { layout } = made;
        let index = 0;
        for (const building of this.buildings.values()) {
            for (const tile of building.visitTiles || EMPTY) {
                if (layout[index++] !== tile.tileX || layout[index++] !== tile.tileY) return false;
            }
        }
        for (const tile of extra) {
            if (layout[index++] !== tile.tileX || layout[index++] !== tile.tileY) return false;
        }
        return index === layout.length;
    }

    _overflowMark(extra) {
        return {
            pathfinder: this.pathfinder, topology: this.pathfinder?._topologyVersion,
            bridges: this.bridgeTiles, bridgeCount: this.bridgeTiles?.size,
            layout: this._overflowLayout(extra),
        };
    }

    *_availableOverflowTiles(pool, origin, agentId, extra = EMPTY) {
        const exhausted = this.reservations.exhaustedOverflow;
        // The search ignores the requester's own reservation. It can still
        // reclaim its place when a new visitor would find nothing.
        if (exhausted.has(pool) && !this._reservationForAgent(agentId)
            && this._overflowCurrent(exhausted.get(pool), extra)) return;

        yield* this._freeOverflowTiles(origin, agentId, extra);
        // Only natural exhaustion reaches here. Command appends each yielded
        // tile to its plan, so snapshot the remaining pool after that append.
        exhausted.set(pool, this._overflowMark(extra));
    }

    // The ground a body may ever spill onto around `origin`, nearest ring
    // first. Every place before `cursor` is reserved.
    _spillPool(origin) {
        const pools = this.reservations.spillPools;
        if (!this._checked?.ground && !this._overflowCurrent(this._spillGround, EMPTY)) {
            pools.clear();
            const closed = new Set(AUTHORED_PLACES);
            for (const building of this.buildings.values()) {
                for (const tile of building.visitTiles || EMPTY) closed.add(tileKey(tile.tileX, tile.tileY));
            }
            for (const key of bridgeCrossingTiles(this.bridgeTiles).keys()) closed.add(key);
            this._spillGround = { ...this._overflowMark(EMPTY), closed };
        }
        if (this._checked) this._checked.ground = true;
        const originKey = tileKey(origin.tileX, origin.tileY);
        let pool = pools.get(originKey);
        if (!pool) {
            const { closed } = this._spillGround;
            const places = spiralFrom(origin).filter(({ key, tileX, tileY }) => !closed.has(key) && this._isStandable(tileX, tileY));
            pools.set(originKey, pool = { places, indexes: new Map(places.map(({ key }, index) => [key, index])), cursor: 0 });
        }
        return pool;
    }

    // Both long queues grow in stable rings. The caller can also reserve
    // places assigned to ranks that have not requested their tiles yet.
    *_freeOverflowTiles(origin, agentId, extra = EMPTY) {
        const pool = this._spillPool(origin);
        const { places } = pool;
        const { tiles } = this.reservations;
        const planned = new Set();
        for (const tile of extra) planned.add(tileKey(tile.tileX, tile.tileY));
        while (pool.cursor < places.length && tiles.has(places[pool.cursor].key)) pool.cursor++;
        const own = this._reservationForAgent(agentId);
        const ownIndex = own ? pool.indexes.get(tileKey(own.tileX, own.tileY)) : undefined;
        for (let index = ownIndex < pool.cursor ? ownIndex : pool.cursor; index < places.length;
            index = Math.max(index + 1, pool.cursor)) {
            const { tileX, tileY, key } = places[index];
            if (!planned.has(key) && !this.reservations.heldByOther(key, agentId)) yield { tileX, tileY };
        }
    }

    // 7.2 — the petitioner's place in the Command queue: slot = its wait rank.
    _allocateQueuePlace({ agentId, now }) {
        const rank = this.queueRank(agentId);
        if (rank < 0) {
            this.metrics.rejected++;
            return null;
        }
        const slots = COMMAND_QUEUE.slots;
        const inLine = rank < slots.length;
        const overflow = this._queueRanking.overflow ||= [...COMMAND_QUEUE.overflow];
        const extra = rank - slots.length;
        if (extra >= COMMAND_QUEUE.overflow.length) {
            const cached = overflow[extra];
            // A different queue may have taken a planned tile since ranking.
            const occupied = cached && this.reservations.heldByOther(tileKey(cached.tileX, cached.tileY), agentId);
            if (!cached || occupied) {
                const free = this._availableOverflowTiles(COMMAND_QUEUE_BUILDING_TYPE, COMMAND_QUEUE.overflow[0], agentId, overflow);
                if (occupied) {
                    const replacement = free.next().value;
                    if (!replacement) return null;
                    overflow[extra] = replacement;
                } else {
                    for (const place of free) {
                        overflow.push(place);
                        if (overflow.length >= this._queueRanking.order.length - slots.length) break;
                    }
                }
            }
        }
        const tile = inLine ? slots[rank] : overflow[extra];
        if (!tile) return null;
        const ahead = inLine && rank > 0 ? slots[rank - 1] : COMMAND_QUEUE.door;
        return this._placeAllocation(this._storePlace(agentId, {
            buildingType: COMMAND_QUEUE_BUILDING_TYPE,
            tileX: tile.tileX,
            tileY: tile.tileY,
            slotId: inLine ? `queue:${rank}` : `queue-plaza:${rank}`,
            role: 'queue',
            queueIndex: rank,
            queueDepth: this._queueRanking.order.length,
            queueOverflow: !inLine,
            overflow: !inLine,
            facingPoint: { x: ahead.tileX, y: ahead.tileY },
        }, now));
    }

    // 7.2 — wait rank among the waiting-on-user bodies: oldest
    // `SignalLedger.waitAnchor()` first (the sidebar's NEEDS YOU order), unknown
    // ages last. Re-ranked only when the waiting set changes, so a petitioner
    // never swaps places with a neighbour while both still wait. -1 when the
    // agent is not waiting on the operator.
    queueRank(agentId) {
        const ranking = this._refreshQueueRanking();
        const rank = ranking.rankById.get(String(agentId));
        return Number.isInteger(rank) ? rank : -1;
    }

    _refreshQueueRanking() {
        let ranking = this._queueRanking;
        if (this._checked?.ranking) return ranking;
        const waiting = this._waitingAgents;
        let count = 0;
        let unchanged = !!ranking;
        for (const sprite of this.agentSprites) {
            const agent = sprite?.agent;
            if (!agent || agent.status !== AgentStatus.WAITING_ON_USER || agent.isDeparted) continue;
            waiting[count++] = agent;
            if (unchanged && !ranking.rankById.has(String(agent.id))) unchanged = false;
        }
        waiting.length = count;
        if (!unchanged || count !== ranking.count) {
            // Start from the last order with newcomers behind it, so a join or
            // a leave costs one sorting pass. The comparison decides every place.
            const joined = new Map(waiting.map(agent => [String(agent.id), agent]));
            const agents = [];
            for (const id of ranking?.order || EMPTY) {
                if (joined.has(id)) agents.push(joined.get(id));
                joined.delete(id);
            }
            agents.push(...joined.values());
            agents.sort((a, b) => {
                const known = waitAnchor(a) > 0;
                if (known !== waitAnchor(b) > 0) return known ? -1 : 1;
                return known ? compareByWaitAge(a, b) : String(a.id).localeCompare(String(b.id));
            });
            const order = agents.map(agent => String(agent.id));
            this._queueRanking = ranking = { count, order, rankById: new Map(order.map((id, rank) => [id, rank])) };
        }
        waiting.length = 0;
        if (this._checked) this._checked.ranking = true;
        return ranking;
    }

    _storePlace(agentId, place, now) {
        const previousReservationId = this.agentReservationIds.get(agentId);
        if (previousReservationId) this.reservations.delete(previousReservationId, place);
        const reservation = {
            ...place,
            id: this._nextReservationId(agentId),
            agentId,
            createdAt: place.createdAt ?? now,
            expiresAt: now + PLACE_RESERVATION_TTL_MS,
            walkable: this._isWalkable(place.tileX, place.tileY),
            scenic: false,
            overflow: !!place.overflow,
        };
        this.reservations.set(reservation.id, reservation);
        this.agentReservationIds.set(agentId, reservation.id);
        this.metrics.allocations++;
        return reservation;
    }

    _placeAllocation(reservation) {
        return {
            tileX: reservation.tileX,
            tileY: reservation.tileY,
            slotId: reservation.slotId,
            slotIndex: null,
            reservationId: reservation.id,
            buildingType: reservation.buildingType,
            expiresAt: reservation.expiresAt,
            walkable: reservation.walkable,
            scenic: false,
            overflow: reservation.overflow,
            queueGroup: reservation.buildingType,
            queueIndex: Number.isInteger(reservation.queueIndex) ? reservation.queueIndex : null,
            queueDepth: Number.isInteger(reservation.queueDepth) ? reservation.queueDepth : null,
            queueOverflow: !!reservation.queueOverflow,
            role: reservation.role,
            seat: reservation.seat || null,
            restBuilding: reservation.restBuilding || null,
            facingPoint: reservation.facingPoint ? { ...reservation.facingPoint } : null,
        };
    }

    release(agentId) {
        const id = String(agentId || '');
        if (!id) return false;
        const reservationId = this.agentReservationIds.get(id);
        if (!reservationId) return false;
        this.agentReservationIds.delete(id);
        const released = this.reservations.delete(reservationId);
        if (released) this.metrics.releases++;
        return released;
    }

    releaseReservation(reservationId) {
        const id = String(reservationId || '');
        if (!id) return false;
        const reservation = this.reservations.get(id);
        if (!reservation) return false;
        this.reservations.delete(id);
        if (this.agentReservationIds.get(reservation.agentId) === id) {
            this.agentReservationIds.delete(reservation.agentId);
        }
        this.metrics.releases++;
        return true;
    }

    renew(agentId, ttlMs = null, expectedReservationId = null) {
        const id = String(agentId || '');
        if (!id) return false;
        const reservation = this._reservationForAgent(id);
        if (!reservation) return false;
        if (expectedReservationId != null && reservation.id !== String(expectedReservationId)) return false;
        const isPlace = reservation.buildingType === REST_SEAT_BUILDING_TYPE
            || reservation.buildingType === COMMAND_QUEUE_BUILDING_TYPE;
        const defaultTtl = isPlace ? PLACE_RESERVATION_TTL_MS : this.reservationTtlMs;
        const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
            ? Math.max(1000, Number(ttlMs))
            : defaultTtl;
        reservation.expiresAt = Math.max(reservation.expiresAt, Date.now() + ttl);
        this.metrics.renewals++;
        return true;
    }

    cleanup(now = Date.now()) {
        const time = Number(now) || Date.now();
        if (this.reservations.nextExpiry > time) return this;
        let nextExpiry = Infinity;
        for (const [id, reservation] of this.reservations.entries()) {
            if (reservation.expiresAt > time) {
                nextExpiry = Math.min(nextExpiry, reservation.expiresAt);
                continue;
            }
            this.reservations.delete(id);
            if (this.agentReservationIds.get(reservation.agentId) === id) {
                this.agentReservationIds.delete(reservation.agentId);
            }
            this.metrics.expired++;
        }
        this.reservations.nextExpiry = nextExpiry;
        return this;
    }

    getBuildingLoads() {
        const counts = new Map();
        for (const reservation of this.reservations.values()) {
            let entry = counts.get(reservation.buildingType);
            if (!entry) {
                entry = { reserved: 0, queued: 0, overflowReserved: 0 };
                counts.set(reservation.buildingType, entry);
            }
            entry.reserved++;
            if (reservation.queueOverflow) {
                entry.queued++;
                entry.overflowReserved++;
            }
        }

        const buildings = {};
        for (const building of this.buildings.values()) {
            const type = this._buildingType(building, null);
            if (!type) continue;
            const candidates = this._candidateTiles({ building, buildingType: type, candidates: null });
            const capacity = this._buildingCapacity(building, type, candidates.length);
            const count = counts.get(type) || { reserved: 0, queued: 0, overflowReserved: 0 };
            buildings[type] = {
                capacity,
                visitTiles: candidates.length,
                occupied: this._buildingOccupancy(building, type, null),
                reserved: count.reserved,
                queued: count.queued,
                overflowReserved: count.overflowReserved,
            };
        }
        return buildings;
    }

    snapshot(now = Date.now()) {
        const time = Number(now) || Date.now();
        const reservations = [...this.reservations.values()]
            .sort((a, b) => a.createdAt - b.createdAt)
            .map((reservation) => ({
                id: reservation.id,
                agentId: reservation.agentId,
                buildingType: reservation.buildingType,
                tileX: reservation.tileX,
                tileY: reservation.tileY,
                slotId: reservation.slotId,
                intentId: reservation.intentId,
                ttlMs: Math.max(0, reservation.expiresAt - time),
                score: reservation.score,
                walkable: reservation.walkable,
                scenic: reservation.scenic,
                overflow: reservation.overflow,
                queueGroup: reservation.queueGroup,
                queueIndex: reservation.queueIndex,
                queueDepth: reservation.queueDepth,
                queueOverflow: reservation.queueOverflow,
                buildingCapacity: reservation.buildingCapacity,
                tileCapacity: reservation.tileCapacity,
                buildingOccupancy: reservation.buildingOccupancy,
                tileOccupancy: reservation.tileOccupancy,
                projectedBuildingUse: reservation.projectedBuildingUse,
                projectedTileUse: reservation.projectedTileUse,
                overBuildingCapacity: reservation.overBuildingCapacity,
                overTileCapacity: reservation.overTileCapacity,
                clusterPressure: reservation.clusterPressure,
                relatedCluster: reservation.relatedCluster,
                relatedDistance: reservation.relatedDistance,
                facingPoint: reservation.facingPoint,
            }));

        const buildings = this.getBuildingLoads();

        return {
            reservationTtlMs: this.reservationTtlMs,
            reservationCount: reservations.length,
            reservations,
            buildings,
            crowd: this._crowdSnapshot(),
            metrics: { ...this.metrics },
            metricsScope: 'since allocator start',
        };
    }

    get occupancyBuckets() {
        return this._occupancyBuckets;
    }

    // One immutable-by-convention map per two-second window. Rounded pressure
    // and a content version keep unchanged crowds reusable across windows.
    // W0.2 — occupancy folds into two tile-indexed grids (standing bodies,
    // rounded counts) hashed with FNV-1a; nothing is sorted. When the
    // fingerprint matches the previous window, that window's maps, sets and
    // versions carry over, so routing layers keyed on them never churn.
    // `standingVersion` keeps its legacy shape (standing keys joined in tile
    // order); `congestionVersion` is the congestion grid's fingerprint.
    getCongestionSnapshot(now = Date.now()) {
        const bucket = Math.floor(now / 2000);
        const previous = this._congestionSnapshot;
        if (previous?.bucket === bucket) return previous;
        const congestionTiles = new Map();
        const standingTiles = new Set();
        const standingGrid = new Uint8Array(OCCUPANCY_CELLS);
        const congestionGrid = new Uint8Array(OCCUPANCY_CELLS);
        // Off-map buckets (none on a live map) hash order-independently.
        let offMapSum = 0;
        let offMapXor = 0;
        let offMapStanding = null;
        for (const [key, entries] of this._occupancyBuckets) {
            const count = Math.min(8, Math.round(entries.length / 2) * 2);
            const standing = entries.some((entry) => !entry.moving && !entry.pending);
            congestionTiles.set(key, count);
            if (standing) standingTiles.add(key);
            const index = tileKeyIndex(key);
            if (index >= 0) {
                congestionGrid[index] = count;
                standingGrid[index] = standing ? 1 : 0;
            } else {
                const entryHash = fnv1aString(`${key}:${count}:${standing ? 1 : 0}`);
                offMapSum = (offMapSum + entryHash) >>> 0;
                offMapXor = (offMapXor ^ Math.imul(entryHash, 0x9e3779b1)) >>> 0;
                if (standing) (offMapStanding ||= []).push(key);
            }
        }
        if (this.bridgeTiles?.size > 0) {
            const crossings = bridgeCrossingTiles(this.bridgeTiles);
            if (crossings.size > 0) {
                const spanTiles = new Map();
                const spanTotals = new Map();
                const spanTwoWay = new Map();
                for (const [key, entry] of crossings) {
                    const bridgeId = entry?.info?.bridgeId;
                    if (!bridgeId) continue;
                    let list = spanTiles.get(bridgeId);
                    if (!list) {
                        list = [];
                        spanTiles.set(bridgeId, list);
                        const info = entry.info;
                        const isTwoWay = info.circulationMode === 'two-way'
                            || (!info.circulationMode && info.kind === 'landmark' && bridgeId !== 'west-river-plank');
                        spanTwoWay.set(bridgeId, isTwoWay);
                    }
                    list.push(key);
                    const bucketEntries = this._occupancyBuckets.get(key);
                    if (bucketEntries?.length) {
                        let active = 0;
                        for (let i = 0; i < bucketEntries.length; i++) {
                            if (!bucketEntries[i]?.pending) active++;
                        }
                        if (active > 0) {
                            spanTotals.set(bridgeId, (spanTotals.get(bridgeId) || 0) + active);
                        }
                    }
                }
                for (const [bridgeId, spanTotal] of spanTotals) {
                    // Subtract comfortable span capacity (2 on two-way spans,
                    // 1 on single-file platoon spans) and quantize to even
                    // buckets matching non-bridge tiles so a lone pedestrian
                    // never triggers premature Gaussian-blur diversion or ±1
                    // congestion fingerprint churn.
                    const freeCapacity = spanTwoWay.get(bridgeId) ? 2 : 1;
                    const excess = spanTotal - freeCapacity;
                    if (excess <= 0) continue;
                    const capped = Math.min(8, Math.round(excess / 2) * 2);
                    if (capped <= 0) continue;
                    for (const key of spanTiles.get(bridgeId)) {
                        const existing = congestionTiles.get(key) || 0;
                        const raised = Math.max(existing, capped);
                        if (raised > existing) {
                            congestionTiles.set(key, raised);
                            const index = tileKeyIndex(key);
                            if (index >= 0) congestionGrid[index] = raised;
                        }
                    }
                }
            }
        }
        const congestionFingerprint = (fnv1a32(congestionGrid) ^ offMapSum) >>> 0;
        const occupancyFingerprint = (fnv1a32(standingGrid, congestionGrid) ^ offMapSum ^ offMapXor) >>> 0;
        if (previous && previous.occupancyFingerprint === occupancyFingerprint) {
            this._congestionSnapshot = { ...previous, bucket };
            return this._congestionSnapshot;
        }
        const standingKeys = [];
        for (let index = 0; index < OCCUPANCY_CELLS; index++) {
            if (!standingGrid[index]) continue;
            const tileX = index % MAP_SIZE;
            standingKeys.push(`${tileX},${(index - tileX) / MAP_SIZE}`);
        }
        if (offMapStanding) standingKeys.push(...offMapStanding);
        this._congestionSnapshot = {
            bucket,
            congestionTiles,
            congestionVersion: congestionTiles.size ? `fnv:${congestionFingerprint.toString(16).padStart(8, '0')}` : '',
            standingTiles,
            standingVersion: standingKeys.join(';'),
            occupancyFingerprint,
            standingGrid,
            congestionGrid,
        };
        return this._congestionSnapshot;
    }

    _projectSlotBonus(agentId, buildingType, slot) {
        const project = this.agentMeta.get(agentId)?.projectKey;
        if (!project) return 0;
        let bonus = 0;
        for (const { reservation, distance } of this.reservations.aroundSlot(buildingType, slot).near) {
            if (reservation.agentId === agentId) continue;
            const other = this.agentMeta.get(reservation.agentId)?.projectKey;
            if (other) bonus += (other === project ? 1 : -1) * (1 - distance / 3);
        }
        // Less than one point: capacity, safety and tool-selected slots win.
        return Math.max(-0.8, Math.min(0.8, bonus));
    }

    debug(now = Date.now()) {
        return this.snapshot(now);
    }

    getDiagnostics() {
        return {
            buildings: this.buildings.size,
            retainedAgentSprites: this.agentSprites.length,
            reservations: this.reservations.size,
            reservationAgents: this.agentReservationIds.size,
            agentMeta: this.agentMeta.size,
            relatedCache: this._relatedCache.size,
            occupancyEntries: this._occupancyEntries.length,
            occupancyBuckets: this._occupancyBuckets.size,
            auction: {
                batchSolves: this.metrics.batchSolves,
                hungarianSolves: this.metrics.hungarianSolves,
                auctionSolves: this.metrics.auctionSolves,
                hysteresisHolds: this.metrics.hysteresisHolds,
                hungarianThreshold: SLOT_HUNGARIAN_MAX,
                flowWeight: SLOT_FLOW_WEIGHT,
                overflowPenalty: SLOT_OVERFLOW_PENALTY,
                hysteresisFactor: SLOT_HYSTERESIS_FACTOR,
            },
            disposed: this._disposed,
        };
    }

    dispose() {
        if (this._disposed) return;
        this._disposed = true;
        this.buildings.clear();
        this.agentSprites = [];
        this.pathfinder = null;
        this.bridgeTiles = null;
        this.reservations.clear();
        this.agentReservationIds.clear();
        this.agentMeta.clear();
        this._children.clear();
        this._teams.clear();
        this._plantedColumns.clear();
        this._relatedCache.clear();
        this._occupancyEntries = [];
        this._occupancyBuckets.clear();
        this._occupancyByAgent.clear();
        this._occupancyCounts.clear();
        this._buildingOccupants = new WeakMap();
        this._spillGround = null;
        this._seatWalks = null;
        this._queueRanking = null;
        this._crowdClusters = [];
        this._congestionSnapshot = null;
        this._sinkSync.clear();
    }

    // A reservation counts while its owner walks in. A planted body also
    // counts at its actual foot (including fan offsets or an expired seat).
    // Take the worst overlap so a settled reservation never counts twice.
    _poseLeaders(slot, now) {
        const surfaces = this.pathfinder?.surfaceRegistry;
        const top = { first: 0, second: 0, owner: null };
        const column = poseColumn(slot);
        for (let c = column - 1; c <= column + 1; c++) {
            for (const other of this.reservations.columns.get(c) || EMPTY) {
                if (other.expiresAt <= now) continue;
                considerPose(top, slot, other, surfaces);
            }
            for (const other of this._plantedColumns.get(c) || EMPTY) {
                considerPose(top, slot, other, surfaces);
            }
        }
        return top;
    }

    // Bodies are fixed for one context, so a slot's leaders only follow the
    // reservations made and dropped around it.
    _heldPoseLeaders(slot, now) {
        const { reservations } = this;
        if (!(reservations.nextExpiry > now)) return this._poseLeaders(slot, now);
        const surfaces = this.pathfinder?.surfaceRegistry;
        if (reservations.poseSurfaces !== surfaces) {
            reservations.poses.clear();
            reservations.poseSurfaces = surfaces;
        }
        const column = poseColumn(slot);
        let watched = reservations.poses.get(column);
        if (!watched) reservations.poses.set(column, watched = new Map());
        const key = slotKey(slot);
        let watch = watched.get(key);
        if (!watch) {
            if (watched.size >= POSE_WATCH_LIMIT) watched.clear();
            watched.set(key, watch = { slot: { tileX: slot.tileX, tileY: slot.tileY }, top: this._poseLeaders(slot, now) });
        }
        return watch.top;
    }

    _posePressure(slot, agentId, now, top = this._heldPoseLeaders(slot, now)) {
        return top.owner === agentId ? top.second : top.first;
    }

    _scoreSlot({
        slot,
        agentId,
        buildingType,
        sourceTile,
        buildingCapacity,
        buildingOccupancy,
        existingReservation,
        entrance,
        intent,
        now,
        walkDistance = null,
    }) {
        const tileX = slot.tileX;
        const tileY = slot.tileY;
        const slotId = slot.slotId;
        const walkable = this._isStandable(tileX, tileY);
        const reservedByOthers = this._othersHoldingSlot(slotId, buildingType, agentId, now);
        const sameAgentSlot = existingReservation
            && existingReservation.buildingType === buildingType
            && existingReservation.slotId === slotId;
        const tileOccupancy = this._tileOccupancy(tileX, tileY, agentId);
        const clusterPressure = this._clusterPressureAt(tileX, tileY, agentId);
        const distance = Number.isFinite(walkDistance)
            ? walkDistance
            : (sourceTile ? this._distance(sourceTile, slot) : 0);
        const capacityLimit = Math.max(1, Number(slot.capacity) || buildingCapacity);
        const projectedTileUse = tileOccupancy + reservedByOthers;
        const projectedBuildingUse = buildingOccupancy + this._reservationCountForBuilding(buildingType, agentId);
        const overTileCapacity = Math.max(0, projectedTileUse - capacityLimit + 1);
        const overBuildingCapacity = Math.max(0, projectedBuildingUse - buildingCapacity + 1);
        const intentBonus = this._intentSlotBonus(intent, slot);
        const queueOverflow = !!slot.overflow || overTileCapacity > 0 || overBuildingCapacity > 0;
        const queueGroup = this._slotQueueGroup(slot, buildingType);
        const queueDepth = queueOverflow
            ? this._queueDepth(queueGroup, agentId, now, { overflowOnly: true })
            : 0;
        const queueIndex = queueOverflow
            ? (sameAgentSlot && Number.isInteger(existingReservation?.queueIndex)
                ? existingReservation.queueIndex
                : queueDepth)
            : 0;

        const relatedDistance = this._nearestRelatedReservationDistance(agentId, buildingType, slot);
        const clustered = relatedDistance <= RELATED_CLUSTER_RADIUS;

        let score = 0;
        if (!walkable) score += WALKABILITY_PENALTY;
        if (reservedByOthers) score += RESERVED_PENALTY;
        score += this._posePressure(slot, agentId, now) + doorCost(slot, entrance);
        score += tileOccupancy * TILE_CROWD_PENALTY;
        score += clusterPressure * LOCAL_CLUSTER_PENALTY;
        score += Math.max(0, buildingOccupancy - 1) * BUILDING_CROWD_PENALTY;
        score += overCapacityPenalty(overTileCapacity) + overCapacityPenalty(overBuildingCapacity);
        score += distance * DISTANCE_WEIGHT;
        if (sameAgentSlot) score -= SAME_AGENT_SLOT_BONUS;
        if (clustered) score -= RELATED_CLUSTER_BONUS;
        const targetSlotIndex = Number(intent?.targetSlotIndex ?? intent?.payload?.targetSlotIndex);
        if (Number.isInteger(targetSlotIndex) && targetSlotIndex === slot.slotIndex) {
            score -= TARGET_SLOT_INDEX_BONUS;
        }
        score -= intentBonus;
        score -= this._projectSlotBonus(agentId, buildingType, slot);
        if (slot.overflow) score += 35;
        if (slot.scenic) score += intent?.source === 'ambient' ? -14 : 10;

        return {
            slot,
            buildingType,
            score,
            walkable,
            clustered,
            relatedDistance,
            queueGroup,
            queueDepth,
            queueIndex,
            queueOverflow,
            buildingCapacity,
            tileCapacity: capacityLimit,
            buildingOccupancy,
            tileOccupancy,
            projectedBuildingUse,
            projectedTileUse,
            overBuildingCapacity,
            overTileCapacity,
            clusterPressure,
        };
    }

    // W0.2 — canal-aware slot distances. A body standing on a sink seed (a
    // landmark's place, a rest zone, the gate, the Portal) reads each slot's
    // walk cost back to that sink from the Pathfinder's flow field in O(1);
    // walk costs are symmetric but for the crowd terms. A slot the field
    // cannot reach scores on straight-line distance (it is unwalkable and
    // skipped), and a slot inside the body's own sink sends the allocation
    // back to straight-line distance: the field cannot rank its own seeds.
    // Null without a pathfinder that exposes sinks. `walks` keeps the answers of
    // one batch by tile.
    _slotWalkDistances(sourceTile, slots, walks = null) {
        const key = walks && sourceTile
            ? tileKey(Math.round(Number(sourceTile.tileX)), Math.round(Number(sourceTile.tileY))) : null;
        if (key === null) return this._sinkDistances(sourceTile, slots);
        if (!walks.has(key)) walks.set(key, this._sinkDistances(sourceTile, slots));
        return walks.get(key);
    }

    _sinkDistances(sourceTile, slots) {
        const pathfinder = this.pathfinder;
        if (!sourceTile || typeof pathfinder?.sinkCostAt !== 'function' || typeof pathfinder.sinkIdAt !== 'function') return null;
        const sink = pathfinder.sinkIdAt(Math.round(Number(sourceTile.tileX)), Math.round(Number(sourceTile.tileY)));
        if (!(sink >= 0)) return null;
        const out = new Array(slots.length);
        let ranked = 0;
        for (let index = 0; index < slots.length; index++) {
            const cost = pathfinder.sinkCostAt(sink, Math.round(slots[index].tileX), Math.round(slots[index].tileY));
            if (cost === 0) return null;
            out[index] = Number.isFinite(cost) ? cost : null;
            if (out[index] !== null) ranked++;
        }
        return ranked ? out : null;
    }

    _candidateTiles({ building, buildingType, candidates }) {
        const source = Array.isArray(candidates) && candidates.length
            ? candidates
            : this._buildingVisitTiles(building);
        const seen = new Set();
        const out = [];
        for (let index = 0; index < source.length; index++) {
            const tile = this._normalizeTile(source[index]);
            if (!tile) continue;
            const key = `${Math.round(tile.tileX * 1000) / 1000},${Math.round(tile.tileY * 1000) / 1000}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({
                ...tile,
                slotId: tile.slotId || `${buildingType || 'scenic'}:${key}`,
                slotIndex: out.length,
            });
        }
        return out;
    }

    _buildingVisitTiles(building) {
        if (!building) return [];
        let base = [];
        if (Array.isArray(building.visitTiles) && building.visitTiles.length) {
            base = building.visitTiles;
        } else if (building.entrance) {
            base = [building.entrance];
        } else if (typeof building.primaryVisitTile === 'function') {
            const tile = building.primaryVisitTile();
            base = tile ? [tile] : [];
        } else {
            const x = Number.isFinite(building.x) ? building.x : building.position?.tileX;
            const y = Number.isFinite(building.y) ? building.y : building.position?.tileY;
            if (Number.isFinite(x) && Number.isFinite(y)) {
                base = [{
                    tileX: x + Math.floor((building.width || 1) / 2),
                    tileY: y + (building.height || 1),
                }];
            }
        }
        // A file place on the building's own slot (the Harbor quay) is the
        // line's alone; the outer ring is ranked by `_lineSlot`, never scored.
        const file = APPROACH_FILES[this._normalizeBuildingType(building.type)];
        if (!file) return base;
        return base.filter((tile) => !file.some((place) => place.tileX === tile.tileX && place.tileY === tile.tileY));
    }

    _normalizeTile(tile) {
        if (!tile) return null;
        const tileX = Number(tile.tileX ?? tile.x);
        const tileY = Number(tile.tileY ?? tile.y);
        if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) return null;
        const facingPoint = tile.facingPoint
            && Number.isFinite(Number(tile.facingPoint.x))
            && Number.isFinite(Number(tile.facingPoint.y))
            ? { x: Number(tile.facingPoint.x), y: Number(tile.facingPoint.y) }
            : null;
        const anchorPoint = tile.anchorPoint
            && Number.isFinite(Number(tile.anchorPoint.x))
            && Number.isFinite(Number(tile.anchorPoint.y))
            ? { x: Number(tile.anchorPoint.x), y: Number(tile.anchorPoint.y) }
            : null;
        return {
            tileX,
            tileY,
            slotId: tile.slotId ? String(tile.slotId) : null,
            capacity: Number.isFinite(Number(tile.capacity)) ? Math.max(1, Number(tile.capacity)) : null,
            queueGroup: tile.queueGroup ? String(tile.queueGroup) : null,
            role: tile.role ? String(tile.role) : null,
            scenic: !!tile.scenic,
            overflow: !!tile.overflow,
            reason: tile.reason || null,
            intentId: tile.intentId || null,
            facingPoint,
            // W5-C smart-object metadata (optional, backward compatible).
            pose: tile.pose ? String(tile.pose) : null,
            facing: tile.facing ? String(tile.facing) : null,
            anchorPoint,
            clearanceRadius: Number.isFinite(Number(tile.clearanceRadius)) ? Math.max(0, Number(tile.clearanceRadius)) : null,
            propSocket: tile.propSocket ? String(tile.propSocket) : null,
            duration: Number.isFinite(Number(tile.duration)) ? Math.max(0, Number(tile.duration)) : null,
        };
    }

    _resolveBuilding(building, intent) {
        if (building) return building;
        const type = this._normalizeBuildingType(intent?.building || intent?.buildingType || intent?.targetBuildingType);
        return type ? this.buildings.get(type) || null : null;
    }

    _buildingType(building, intent) {
        return this._normalizeBuildingType(
            building?.type || intent?.building || intent?.buildingType || intent?.targetBuildingType,
        );
    }

    _normalizeBuildingType(type) {
        return normalizeBuildingType(type);
    }

    _buildingCapacity(building, buildingType, slotCount, intent = null) {
        const explicitCapacity = building?.visitCapacity ?? this._capacityForIntent(building?.capacity, intent);
        const explicit = Number(explicitCapacity);
        if (Number.isFinite(explicit) && explicit > 0) return Math.max(1, Math.floor(explicit));
        if (BUILDING_CAPACITY_OVERRIDES[buildingType]) return BUILDING_CAPACITY_OVERRIDES[buildingType];
        return Math.max(1, Math.min(Math.max(1, slotCount), 4));
    }

    _capacityForIntent(capacity, intent = null) {
        if (!capacity || typeof capacity !== 'object' || Array.isArray(capacity)) return capacity;
        const source = String(intent?.source || '').toLowerCase();
        if (source === 'ambient' && capacity.ambient != null) return capacity.ambient;
        if ((source === 'alert' || String(intent?.building || '') === 'watchtower') && capacity.alert != null) return capacity.alert;
        if (capacity.overflow != null && capacity.work != null) {
            return Math.max(Number(capacity.work) || 0, Number(capacity.overflow) || 0) || capacity.work;
        }
        if (capacity.work != null) return capacity.work;
        return capacity.ambient ?? capacity.overflow ?? null;
    }

    _buildingOccupancy(building, buildingType, ignoredAgentId) {
        const { bodies, total } = this._bodiesAtBuilding(building, buildingType);
        if (!total) return 0;
        let count = total - (bodies.get(ignoredAgentId) || 0);
        // A body waiting in the approach file is not inside (W4.2).
        for (const { agentId } of this.reservations.lineAt(buildingType)) {
            if (agentId !== ignoredAgentId) count -= bodies.get(agentId) || 0;
        }
        return count;
    }

    // Agent -> bodies standing at one building, kept for one context while
    // the building keeps its place and tiles.
    _bodiesAtBuilding(building, buildingType) {
        const layout = [buildingType, building?.type, building?.x, building?.y, building?.position?.tileX, building?.position?.tileY,
            building?.width, building?.height, building?.entrance?.tileX, building?.entrance?.tileY];
        for (const tile of building?.visitTiles || EMPTY) layout.push(tile.tileX ?? tile.x, tile.tileY ?? tile.y);
        const kept = building ? this._buildingOccupants.get(building) : null;
        if (kept && kept.layout.length === layout.length && kept.layout.every((value, index) => Object.is(value, layout[index]))) return kept;
        const visitTiles = this._candidateTiles({ building, buildingType, candidates: null });
        const bodies = new Map();
        let total = 0;
        for (const tile of this._occupancyEntries || EMPTY) {
            if (!(typeof building?.containsVisitPoint === 'function' && building.containsVisitPoint(tile.tileX, tile.tileY))
                && !(typeof building?.containsPoint === 'function' && building.containsPoint(tile.tileX, tile.tileY))
                && !visitTiles.some(visitTile => this._distance(tile, visitTile) <= BUILDING_OCCUPANCY_RADIUS)) continue;
            bodies.set(tile.agentId, (bodies.get(tile.agentId) || 0) + 1);
            total++;
        }
        const made = { layout, bodies, total };
        if (building) this._buildingOccupants.set(building, made);
        return made;
    }

    _tileOccupancy(tileX, tileY, ignoredAgentId) {
        return this._bodiesAround(tileX, tileY, TILE_OCCUPANCY_RADIUS, ignoredAgentId);
    }

    _spriteTile(sprite) {
        if (!sprite) return null;
        if (sprite.tile && Number.isFinite(Number(sprite.tile.tileX)) && Number.isFinite(Number(sprite.tile.tileY))) {
            return { tileX: Number(sprite.tile.tileX), tileY: Number(sprite.tile.tileY) };
        }
        if (Number.isFinite(Number(sprite.tileX)) && Number.isFinite(Number(sprite.tileY))) {
            return { tileX: Number(sprite.tileX), tileY: Number(sprite.tileY) };
        }
        if (
            typeof sprite._screenToTile === 'function' &&
            Number.isFinite(Number(sprite.x)) &&
            Number.isFinite(Number(sprite.y))
        ) {
            const tile = sprite._screenToTile(Number(sprite.x), Number(sprite.y));
            if (tile && Number.isFinite(Number(tile.tileX)) && Number.isFinite(Number(tile.tileY))) {
                return { tileX: Number(tile.tileX), tileY: Number(tile.tileY) };
            }
        }
        if (sprite.agent?.position) return this._agentTile(sprite.agent);
        return null;
    }

    _agentTile(agent) {
        const position = agent?.position;
        if (!position) return null;
        const tileX = Number(position.tileX ?? position.x);
        const tileY = Number(position.tileY ?? position.y);
        if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) return null;
        return { tileX, tileY };
    }

    _isWalkable(tileX, tileY) {
        if (!this.pathfinder || typeof this.pathfinder.isWalkable !== 'function') return true;
        return !!this.pathfinder.isWalkable(Math.round(tileX), Math.round(tileY));
    }

    // A tile a body may stand on: walkable, and off every fixture.
    _isStandable(tileX, tileY) {
        if (!this._isWalkable(tileX, tileY)) return false;
        return !standsOnFixture((tileX - tileY) * TILE_WIDTH / 2, (tileX + tileY) * TILE_HEIGHT / 2);
    }

    _reservationForAgent(agentId) {
        const reservationId = this.agentReservationIds.get(agentId);
        return reservationId ? this.reservations.get(reservationId) || null : null;
    }

    _othersHoldingSlot(slotId, buildingType, agentId, now) {
        let count = 0;
        for (const reservation of this.reservations.slots.get(slotId) || EMPTY) {
            if (reservation.agentId !== agentId && reservation.buildingType === buildingType && !(reservation.expiresAt <= now)) count++;
        }
        return count;
    }

    _reservationCountForBuilding(buildingType, ignoredAgentId) {
        const own = this._reservationForAgent(ignoredAgentId);
        return (this.reservations.atBuilding(buildingType).size || 0) - this.reservations.lineAt(buildingType).length
            - (own && own.buildingType === buildingType && !own.line ? 1 : 0);
    }

    _slotQueueGroup(slot, buildingType) {
        if (slot?.queueGroup) return String(slot.queueGroup);
        if (slot?.overflow) return `${buildingType || 'scenic'}:overflow`;
        if (slot?.scenic) return `${buildingType || 'scenic'}:scenic`;
        return `${buildingType || 'scenic'}:primary`;
    }

    _queueDepth(queueGroup, ignoredAgentId, now, { overflowOnly = false } = {}) {
        if (!queueGroup) return 0;
        // allocate and allocateBatch expire stale reservations before scoring.
        if (overflowOnly) {
            const own = this._reservationForAgent(ignoredAgentId);
            return (this.reservations.overflowCounts.get(queueGroup) || 0)
                - (own?.queueOverflow && own.queueGroup === queueGroup ? 1 : 0);
        }
        let count = 0;
        for (const reservation of this.reservations.values()) {
            if (reservation.expiresAt <= now) continue;
            if (ignoredAgentId && reservation.agentId === ignoredAgentId) continue;
            if (reservation.queueGroup === queueGroup) count++;
        }
        return count;
    }

    _reservationTtl(intent) {
        const intentTtl = Number(intent?.reservationTtlMs ?? intent?.ttlMs);
        if (Number.isFinite(intentTtl) && intentTtl > 0) return Math.max(1000, intentTtl);
        const expiresAt = Number(intent?.expiresAt);
        if (Number.isFinite(expiresAt)) {
            const remaining = expiresAt - Date.now();
            if (remaining > 0) return Math.max(1000, Math.min(remaining, this.reservationTtlMs));
        }
        return this.reservationTtlMs;
    }

    _intentSlotBonus(intent, slot) {
        if (!intent) return 0;
        if (slot.intentId && intent.id && slot.intentId === intent.id) return 45;
        if (slot.reason && intent.reason && slot.reason === intent.reason) return 25;
        const preferred = intent.preferredSlotId || intent.slotId;
        if (preferred && preferred === slot.slotId) return 55;
        return 0;
    }

    _normalizeBuildings(buildings) {
        if (buildings instanceof Map) {
            const out = new Map();
            for (const [key, building] of buildings.entries()) {
                const type = this._normalizeBuildingType(building?.type || key);
                if (type && building) out.set(type, building);
            }
            return out;
        }
        if (Array.isArray(buildings)) {
            const out = new Map();
            for (const building of buildings) {
                const type = this._normalizeBuildingType(building?.type);
                if (type) out.set(type, building);
            }
            return out;
        }
        if (buildings && typeof buildings === 'object') {
            const out = new Map();
            for (const [key, building] of Object.entries(buildings)) {
                const type = this._normalizeBuildingType(building?.type || key);
                if (type && building) out.set(type, building);
            }
            return out;
        }
        return new Map();
    }

    _normalizeAgentSprites(agentSprites) {
        if (agentSprites instanceof Map) return [...agentSprites.values()].filter(Boolean);
        if (Array.isArray(agentSprites)) return agentSprites.filter(Boolean);
        if (agentSprites && typeof agentSprites === 'object') return Object.values(agentSprites).filter(Boolean);
        return [];
    }

    _releaseStaleAgentReservations() {
        for (const agentId of this.agentReservationIds.keys()) {
            if (!this.agentMeta.has(agentId) && this.release(agentId)) this.metrics.staleReleases++;
        }
    }

    _agentId(agent, sprite, intent) {
        const id = agent?.id || agent?.agentId || sprite?.agent?.id || sprite?.id || intent?.agentId;
        return id ? String(id) : null;
    }

    _nextReservationId(agentId) {
        this._sequence = (this._sequence + 1) % Number.MAX_SAFE_INTEGER;
        return `visit:${agentId}:${Date.now().toString(36)}:${this._sequence.toString(36)}`;
    }

    _distance(a, b) {
        return tileDistance(a, b);
    }
}

// Breadth-first steps from one tile over a walk grid; -1 where unreached.
function walkField(open, tileX, tileY) {
    const field = new Int16Array(OCCUPANCY_CELLS).fill(-1);
    if (tileX < 0 || tileY < 0 || tileX >= MAP_SIZE || tileY >= MAP_SIZE || !open[tileY * MAP_SIZE + tileX]) return field;
    const queue = [tileY * MAP_SIZE + tileX];
    field[queue[0]] = 0;
    for (let head = 0; head < queue.length; head++) {
        const index = queue[head], x = index % MAP_SIZE, y = (index - x) / MAP_SIZE;
        for (const [dx, dy] of WALK_STEPS) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= MAP_SIZE || ny >= MAP_SIZE) continue;
            const next = ny * MAP_SIZE + nx;
            if (!open[next] || field[next] >= 0) continue;
            if (dx && dy && (!open[y * MAP_SIZE + nx] || !open[ny * MAP_SIZE + x])) continue;
            field[next] = field[index] + 1;
            queue.push(next);
        }
    }
    return field;
}

// The tile a seated villager looks toward: one tile along its facing.
function seatFacingPoint(seat) {
    const [dx, dy] = FACING_TILE_STEP[seat.facing] || [1, 0];
    return { x: seat.tileX + dx, y: seat.tileY + dy };
}

export default VisitTileAllocator;
