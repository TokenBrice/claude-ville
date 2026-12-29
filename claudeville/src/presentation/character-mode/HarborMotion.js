import { branchPennonKind, repoDisplayName, repoProfile } from '../shared/RepoColor.js';
import { assignMonograms } from '../shared/HarborLedger.js';
import { currentPennantWind } from './PixelPennant.js';
import {
    FULL_SAIL,
    riggedHullStrip,
    anchorLampStrip,
    bayerDissolveStrip,
    prebuildBayerDissolveLevel,
    hullHeadingDirection,
    hullLampStrip,
    hullStrip,
    liveryStrip,
    rollFrameIndex,
} from './HarborHulls.js';
import {
    BERTHS,
    HARBOR_PIER_DECKS,
    HARBOR_ROADSTEAD_FALLBACK_TILE,
    HARBOR_SHIP_TIERS,
    HARBOR_STACK_TIERS,
    composeInboundRouteTiles,
    HARBOR_GROUND_PX_PER_TILE,
    MAX_HARBOR_SHIP_PACK_SIZE,
    clamp,
    composeStorageTransferTiles,
    composeWaterPath,
    composeWaterRouteTiles,
    harborHullClearance,
    harborSailDistance,
    harborShipTier,
    isCommitLagoonZone,
    harborWaterField,
    routeGraphMetadata,
    routeSeaLength,
    stableHash,
    toTile,
    toWorld,
} from './HarborLayout.js';
import {
    ARRIVAL_REVEAL_TILES,
    BOOMERANG_IN_MS,
    BOOMERANG_OUT_MS,
    CANCEL_RETURN_MS,
    CAST_OFF_MS,
    INBOUND_DURATION_MS,
    RELEASE_CONVOY_MIN_SHIPS,
    SCUTTLE_MS,
    buildProjectedDockTargets,
    departureRouteTiles,
    departureStartTile,
    departureTimeline,
    dissolveKeepLevel,
    easedSailProgress,
    harborBerthReleaseAt,
    inboundExitRouteTiles,
    inboundExitTimeline,
    sampleDepartureFraction,
    shipReturnReachTiles,
} from './HarborState.js';
import { trafficProfile } from './HarborEventIngest.js';

// The arrival: 1/4, 2/4, 3/4 and all of the hull's texels, each held this
// long.
export const RELEASE_SAIL_ARRIVE_STEP_MS = 150;

// Bunting runs only between neighbours of one branch squad moored in the
// same channel, never more than about two tiles apart and never over a pier
// deck (at the pier berths a line between channels read as a scribble).
function buntingSpan(meta, next) {
    if (!meta || !next) return false;
    if (meta.squadKey !== next.squadKey || meta.anchorageName !== next.anchorageName) return false;
    const ax = Number(meta.tileX);
    const ay = Number(meta.tileY);
    const bx = Number(next.tileX);
    const by = Number(next.tileY);
    if (![ax, ay, bx, by].every(Number.isFinite)) return false;
    if (Math.hypot(bx - ax, by - ay) > 2.2) return false;
    for (let step = 0; step <= 8; step++) {
        const x = ax + (bx - ax) * step / 8;
        const y = ay + (by - ay) * step / 8;
        if (HARBOR_PIER_DECKS.some(deck => x >= deck.x0 - 0.1 && x <= deck.x1 + 0.1 && y >= deck.y0 - 0.1 && y <= deck.y1 + 0.1)) return false;
    }
    return true;
}

const STORAGE_TRANSFER_MS = 9000;
const STORAGE_TRANSFER_MAX_MS = 40000;
const STORAGE_TRANSFER_STAGGER_MS = 220;

// Phase 1.3 — a leaving hull pre-builds its three dissolve masks over its
// last tiles (one mask per frame across the whole harbor).
const DISSOLVE_PREBUILD_TILES = 8;
export const REPO_DOCK_SHIP_SORT_OFFSET = 8;

// 3.8 — hulls draw at scale 1 from their roll strips (HarborHulls.js). The
// label lift is the hull's height above its waterline (world px; the strip
// anchor overrides it once loaded) and the flag offsets sit the repo flag at
// the mast head of the scale-1 hull.
// Phase 4.2 — the art half of each hull class only: which tier a ship
// sails as (and its `minCommits` / footprint-as-`wakeScale`) is HarborLayout's
// one tier lookup (`harborShipTier`), so formations, speeds and hulls always
// agree. Every tier key resolves to exactly one class record below.
const HARBOR_SHIP_ART = Object.freeze({
    flagship: { spriteId: 'prop.harborShip.flagship', cargoRows: 7, mastCount: 5, labelLift: 84, flagOffsetX: 8, flagOffsetY: 50, badge: '10+' },
    dreadnought: { spriteId: 'prop.harborShip.dreadnought', cargoRows: 7, mastCount: 5, labelLift: 74, flagOffsetX: 8, flagOffsetY: 42, badge: '8+' },
    galleon: { spriteId: 'prop.harborShip.galleon', cargoRows: 6, mastCount: 4, labelLift: 62, flagOffsetX: 6, flagOffsetY: 30, badge: '6+' },
    brigantine: { spriteId: 'prop.harborShip.brigantine', cargoRows: 5, mastCount: 3, labelLift: 63, flagOffsetX: 6, flagOffsetY: 30, badge: '4+' },
    sloop: { spriteId: 'prop.harborShip.sloop', cargoRows: 3, mastCount: 2, labelLift: 59, flagOffsetX: 4, flagOffsetY: 26, badge: '3+' },
    cutter: { spriteId: 'prop.harborShip.cutter', cargoRows: 1, mastCount: 1, labelLift: 45, flagOffsetX: 2, flagOffsetY: 12, badge: '2+' },
    skiff: { spriteId: 'prop.harborShip.skiff', cargoRows: 0, mastCount: 1, labelLift: 38, flagOffsetX: 0, flagOffsetY: 6, badge: '' },
    // Stack hulls (titan packs): the badge carries the exact count instead.
    stack50: { spriteId: 'prop.harborShip.stack50', cargoRows: 10, mastCount: 7, labelLift: 154, flagOffsetX: 40, flagOffsetY: 118 },
    stack40: { spriteId: 'prop.harborShip.stack40', cargoRows: 9, mastCount: 6, labelLift: 145, flagOffsetX: 30, flagOffsetY: 110 },
    stack30: { spriteId: 'prop.harborShip.stack30', cargoRows: 8, mastCount: 6, labelLift: 119, flagOffsetX: 28, flagOffsetY: 86 },
    stack20: { spriteId: 'prop.harborShip.stack20', cargoRows: 7, mastCount: 5, labelLift: 106, flagOffsetX: 24, flagOffsetY: 74 },
    stack10: { spriteId: 'prop.harborShip.stack10', cargoRows: 5, mastCount: 4, labelLift: 80, flagOffsetX: 18, flagOffsetY: 48 },
    stack5: { spriteId: 'prop.harborShip.stack5', cargoRows: 3, mastCount: 3, labelLift: 65, flagOffsetX: 14, flagOffsetY: 34 },
});
const HARBOR_SHIP_CLASS_BY_KEY = new Map([...HARBOR_SHIP_TIERS, ...HARBOR_STACK_TIERS].map((tier) => {
    const art = HARBOR_SHIP_ART[tier.key];
    if (!art) throw new Error(`HarborTraffic: hull tier ${tier.key} has no class art`);
    return [tier.key, Object.freeze({
        key: tier.key,
        minCommits: tier.minCommits,
        wakeScale: tier.footprint,
        ...art,
    })];
}));
export const FALLBACK_SHIP_CLASS = HARBOR_SHIP_CLASS_BY_KEY.get(HARBOR_SHIP_TIERS[HARBOR_SHIP_TIERS.length - 1].key);

export const RELEASE_SAIL_CLASS = Object.freeze({
    ...HARBOR_SHIP_CLASS_BY_KEY.get('sloop'),
    packSize: 1,
    trim: 0,
});

// ─── Sailing paths (Phase 3) ─────────────────────────────────────────────────
//
// A lane-graph tile path (HarborLayout.composeWaterPath: cached and frozen,
// so its identity keys these caches) as a world polyline with cumulative
// ground length in tiles, so speeds read true on the ground whatever the
// leg's screen slope.
const SAIL_TAIL_TILES = 0.4;
// The first stretch of an arrival (tiles) over which an inbound hull
// reveals on the 4-step Bayer order (a departure dissolves over its own,
// longer stretch: HarborState.departureDissolveTiles).
const HORIZON_DISSOLVE_TILES = ARRIVAL_REVEAL_TILES;
export const CONVOY_ECHELON_TILES = 0.32;
// Phase 3.2 — the convoy weave's worst-case ground reach: its ±3 world px
// of sway, at most 3 px straight down the screen, is 3 / (16 √2) ≈ 0.133 t
// on the ground. The echelon keeps that much clearance in hand on top of
// the hull's own, so the weave never carries an echeloned hull ashore.
export const CONVOY_SWAY_BUDGET_TILES = 3 / (16 * Math.SQRT2);

// Phase 3.2 — a convoy member's isotropic echelon offset: `side` (±1)
// times up to `maxTiles` (scaled by `ramp`) of ground, perpendicular to its
// heading `(-dy, dx)` in normalized tile space (the heading from `tail` to
// `pos`, world px), each step down (full, two thirds, one third) checked
// with `field.clearance()` at the displaced hull and half-way to it against
// the hull's clearance plus CONVOY_SWAY_BUDGET_TILES; then projected to
// world px (`dx`, `dy`), applied to hull and tail alike. Null when no
// offset fits (the member keeps the lead's track).
export function convoyEchelonOffset(pos, tail, side, {
    ramp = 1,
    hullClearance = 0,
    field = harborWaterField(),
    maxTiles = CONVOY_ECHELON_TILES,
} = {}) {
    const sign = Math.sign(Number(side) || 0);
    if (!sign || !pos || !tail) return null;
    const at = toTile(pos.x, pos.y);
    const astern = toTile(tail.x, tail.y);
    let hx = at.tileX - astern.tileX;
    let hy = at.tileY - astern.tileY;
    const len = Math.hypot(hx, hy);
    if (!(len > 1e-6)) return null;
    hx /= len;
    hy /= len;
    const px = -hy * sign;
    const py = hx * sign;
    const need = Math.max(0, Number(hullClearance) || 0) + CONVOY_SWAY_BUDGET_TILES;
    const want = Math.max(0, Number(maxTiles) || 0) * clamp(Number(ramp) || 0, 0, 1);
    for (const share of [1, 2 / 3, 1 / 3]) {
        const tiles = want * share;
        if (tiles <= 1e-4) break;
        const tileX = at.tileX + px * tiles;
        const tileY = at.tileY + py * tiles;
        if (field.clearance(tileX, tileY) < need) continue;
        if (field.clearance(at.tileX + px * tiles / 2, at.tileY + py * tiles / 2) < need) continue;
        const from = toWorld(at.tileX, at.tileY);
        const to = toWorld(tileX, tileY);
        return { tiles, tileDX: px * tiles, tileDY: py * tiles, dx: to.x - from.x, dy: to.y - from.y };
    }
    return null;
}
// Phase 3.2 — a convoy member's whole lateral displacement: its echelon
// (`convoyEchelonOffset`, when `side` is ±1) plus its serpentine weave
// (`sway` world px across the heading), validated as one: the final hull
// position keeps `field.clearance() >= hullClearance`. When the weave alone
// would carry the hull below that (a narrow channel, or an echelon that
// stepped down to nothing), the weave scales down — to zero if it must.
// Returns `{ dx, dy, echelon, swayScale }` in world px.
const CONVOY_SWAY_SCALES = Object.freeze([1, 0.5, 0.25, 0]);
export function convoyLateralOffset(pos, tail, {
    sway = 0,
    side = 0,
    ramp = 1,
    hullClearance = 0,
    field = harborWaterField(),
} = {}) {
    if (!pos || !tail) return { dx: 0, dy: 0, echelon: null, swayScale: 0 };
    const hdx = pos.x - tail.x;
    const hdy = pos.y - tail.y;
    const len = Math.hypot(hdx, hdy) || 1;
    const nx = -hdy / len;
    const ny = hdx / len;
    const need = Math.max(0, Number(hullClearance) || 0);
    let echelon = side ? convoyEchelonOffset(pos, tail, side, { ramp, hullClearance: need, field }) : null;
    const clearAt = (dx, dy) => {
        const at = toTile(pos.x + dx, pos.y + dy);
        return field.clearance(at.tileX, at.tileY) >= need;
    };
    const weave = Number(sway) || 0;
    for (let pass = 0; pass < 2; pass++) {
        const ex = echelon?.dx || 0;
        const ey = echelon?.dy || 0;
        for (const scale of CONVOY_SWAY_SCALES) {
            const dx = ex + nx * weave * scale;
            const dy = ey + ny * weave * scale;
            if (scale === 0 || !weave) {
                // With no weave left: the echelon alone must still clear,
                // else the member keeps the lead's track.
                if (!echelon || clearAt(dx, dy)) return { dx, dy, echelon, swayScale: scale && weave ? scale : 0 };
                break;
            }
            if (clearAt(dx, dy)) return { dx, dy, echelon, swayScale: scale };
        }
        echelon = null;
    }
    return { dx: 0, dy: 0, echelon: null, swayScale: 0 };
}

const _sailPaths = new WeakMap();

export function sailPath(tiles) {
    if (!Array.isArray(tiles) || !tiles.length) return null;
    let path = _sailPaths.get(tiles);
    if (path) return path;
    const points = tiles.map(point => toWorld(point.tileX, point.tileY));
    const cum = [0];
    for (let i = 1; i < tiles.length; i++) {
        cum.push(cum[i - 1] + Math.hypot(tiles[i].tileX - tiles[i - 1].tileX, tiles[i].tileY - tiles[i - 1].tileY));
    }
    path = { tiles, points, cum, length: cum[cum.length - 1] || 0, seaLength: routeSeaLength(tiles) };
    if (Object.isFrozen(tiles)) _sailPaths.set(tiles, path);
    return path;
}

function sailPathSegment(path, distance) {
    const { cum } = path;
    const d = clamp(distance, 0, path.length);
    let lo = 0;
    let hi = cum.length - 1;
    while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (cum[mid] <= d) lo = mid;
        else hi = mid;
    }
    const span = cum[hi] - cum[lo];
    return { lo, hi, t: span > 0 ? (d - cum[lo]) / span : 0 };
}

// World point `distance` ground tiles along a sail path (clamped to it).
export function sampleSailPath(path, distance) {
    if (path.points.length < 2) return path.points[0] || { x: 0, y: 0 };
    const { lo, hi, t } = sailPathSegment(path, distance);
    const a = path.points[lo];
    const b = path.points[hi];
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

// Phase 0.5 — the point a hull's heading is read from, astern of `distance`:
// SAIL_TAIL_TILES back along the path, or, within the first leg's opening
// SAIL_TAIL_TILES, the hull minus that opening's constant vector, so the
// heading (and the wake) never collapses to zero as the tail leaves the start.
export function sailTail(path, distance, pos = sampleSailPath(path, distance)) {
    if (distance >= SAIL_TAIL_TILES) return sampleSailPath(path, distance - SAIL_TAIL_TILES);
    const start = sampleSailPath(path, 0);
    const ahead = sampleSailPath(path, SAIL_TAIL_TILES);
    return { x: pos.x - (ahead.x - start.x), y: pos.y - (ahead.y - start.y) };
}

function sailPathTile(path, distance) {
    if (path.tiles.length < 2) return path.tiles[0];
    const { lo, hi, t } = sailPathSegment(path, distance);
    const a = path.tiles[lo];
    const b = path.tiles[hi];
    return { tileX: a.tileX + (b.tileX - a.tileX) * t, tileY: a.tileY + (b.tileY - a.tileY) * t };
}

// Render motion (Phase 3.1). A target jump faster than MOTION_JUMP_SPEED
// (no hull sails that fast) becomes an offset that springs home, critically
// damped at MOTION_OMEGA and capped at MOTION_MAX_SPEED (about 5 px a frame
// at 30 fps); a jump past MOTION_SNAP_PX, or a gap past MOTION_RESYNC_S (a
// hidden tab), lands at once.
const MOTION_OMEGA = 2.4;
const MOTION_MAX_SPEED = 150;
const MOTION_JUMP_PX = 3;
const MOTION_JUMP_SPEED = 160;
const MOTION_SNAP_PX = 520;
const MOTION_RESYNC_S = 1.5;
const MOTION_FORGET_MS = 4000;
const HEADING_SMOOTH_S = 0.25;
// A moored hull whose slot moves farther than this (tiles) sails there by
// water (a relocation) instead of gliding straight over whatever lies
// between, at RELOCATE_TILES_PER_S; a sortie that starts this far from where
// the hull is drawn starts from where it is drawn.
const RELOCATE_TILES = 1.25;
const RELOCATE_TILES_PER_S = 1.1;
// A moored hull gliding faster than this faces its glide; one still for
// WEATHERVANE_MS (plus up to WEATHERVANE_STAGGER_MS by hash, so a fleet
// swings one hull at a time) lies bow into the wind.
const MOORED_HEADING_SPEED = 14;
const WEATHERVANE_MS = 2500;
const WEATHERVANE_STAGGER_MS = 4000;
// Phase 3.7 — a new commit slides off the nearest slipway: the last
// LAUNCH_RUN_TILES of the water path from it, fading in over LAUNCH_FADE_MS.
const LAUNCH_WINDOW_MS = 6000;
const LAUNCH_RUN_TILES = 2.4;
const LAUNCH_SPEED = 120;
const LAUNCH_FADE_MS = 700;
const PACK_GHOST_MS = 1500;

const MARKER_FADE_MS = 600;
const PACK_GHOST_REACH_PX = 110;
export const HARBOR_SLIPWAY = Object.freeze({ tileX: 33.8, tileY: 22.0 });
const LAGOON_SLIPWAY = Object.freeze({ tileX: 17.2, tileY: 10.7 });
const LAGOON_EAST_TILE_X = 23;
// Swing at anchor: ±2 px across, ±1 px along, periods by hash.
const SWING_X_PX = 2;
const SWING_Y_PX = 1;

function tileDistance(a, b) {
    return Math.hypot(a.tileX - b.tileX, a.tileY - b.tileY);
}

function springOffset(m, dt) {
    let left = dt;
    const k = MOTION_OMEGA * MOTION_OMEGA;
    const c = 2 * MOTION_OMEGA;
    while (left > 1e-6) {
        const h = Math.min(left, 1 / 60);
        left -= h;
        m.ovx += (-k * m.ox - c * m.ovx) * h;
        m.ovy += (-k * m.oy - c * m.ovy) * h;
        const speed = Math.hypot(m.ovx, m.ovy);
        if (speed > MOTION_MAX_SPEED) {
            m.ovx *= MOTION_MAX_SPEED / speed;
            m.ovy *= MOTION_MAX_SPEED / speed;
        }
        m.ox += m.ovx * h;
        m.oy += m.ovy * h;
    }
    if (Math.hypot(m.ox, m.oy) < 0.05 && Math.hypot(m.ovx, m.ovy) < 0.5) {
        m.ox = 0;
        m.oy = 0;
        m.ovx = 0;
        m.ovy = 0;
    }
}

// The hull class a ship sails as: HarborLayout picks the tier
// (`harborShipTier` — the release sloop, the inbound cutter, a frozen
// `departTierKey` under way, a true visual pack's stack tier for its exact
// count, else the commit tier for its fleet or pack size), and this adds the
// tier's art. Stack sprites are reserved for true visual packs — one drawable
// standing in for hidden overflow ships — so the harbor never double-counts
// (e.g. 12 skiffs plus a "12x" stack); a frozen stack tier (a `stack10` lead
// leaving with 1 commit) keeps its hull while the badge carries the count.
export function harborShipClass(ship = {}) {
    // 8.2 — the release sloop is always the one sloop hull.
    if (ship.releaseSail) return RELEASE_SAIL_CLASS;
    const tier = harborShipTier(ship);
    const variant = HARBOR_SHIP_CLASS_BY_KEY.get(tier.key) || FALLBACK_SHIP_CLASS;
    // 3.2 — inbound ships use a small fixed class so the inbound ramp is visually consistent.
    if (ship.isInbound) {
        return {
            ...variant,
            packSize: 1,
            trim: 0,
            scale: variant.scale,
            // W7.9 — a PR cutter carries no commit count: no `2+` badge.
            ...(ship.prShip ? { badge: '' } : null),
        };
    }
    if (tier.stack) {
        // A branch convoy may stand for more ships than the largest stack.
        const count = Math.round(Number(ship.visualPackSize) || 0);
        return {
            ...variant,
            packSize: tier.packSize,
            trim: 0,
            badge: `${count > MAX_HARBOR_SHIP_PACK_SIZE ? count : tier.packSize}x`,
        };
    }
    const trim = stableHash(`${ship.project || ''}:${ship.branch || ''}:${ship.id || ''}:harbor-ship-trim`) % 4;
    const skiffScale = [0.88, 0.94, 0.90, 0.86][trim] || variant.scale;
    return {
        ...variant,
        packSize: tier.packSize,
        trim,
        scale: variant.key === 'skiff' ? skiffScale : variant.scale,
    };
}

// Phase 4 fix — every payload field the hull class selects on
// (harborShipClass, harborShipTier, harborShipPackSize, harborFleetCount):
// a change to any of them on the same payload re-resolves its cached class.
const SHIP_CLASS_KEYS = Object.freeze([
    'id', 'status', 'project', 'branch', 'releaseSail', 'isInbound', 'prShip',
    'departTierKey', 'departCargoCount', 'visualPackSize',
    'repoDockIndex', 'repoDockCount', 'repoTotalDockCount', 'repoDockVisibleCount', 'squadShipCount',
    'departLaneIndex', 'departLaneCount', 'departSquadIndex', 'departSquadCount',
]);

// Phase 4.3 — a hull's deterministic per-id phases (the swing at anchor,
// the convoy weave, the weathervane settle and the turn side), hashed once
// per motion record instead of on every frame.
function shipHashPhases(id = '') {
    const swingHash = stableHash(`${id}:swing`);
    const idHash = stableHash(id);
    return {
        idHash,
        // The heave and roll phase (both off the bare id).
        bobPhase: (idHash % 1000) / 1000 * Math.PI * 2,
        swingHash,
        swingPhase: (swingHash % 1000) / 1000 * Math.PI * 2,
        swayPhase: (stableHash(`${id}:sway`) % 1000) / 1000 * Math.PI * 2,
        weathervaneMs: WEATHERVANE_MS + (stableHash(`${id}:weathervane`) % WEATHERVANE_STAGGER_MS),
        turnSide: stableHash(`${id}:turn`) % 2 ? -1 : 1,
    };
}

// A persisted `{ tileX, tileY }` (a reducer-bound tile), or null.
function finiteShipTile(tile) {
    const tileX = Number(tile?.tileX);
    const tileY = Number(tile?.tileY);
    return Number.isFinite(tileX) && Number.isFinite(tileY) ? { tileX, tileY } : null;
}

// The return legs' ease, shared with the reducer's deterministic sample
// (HarborState.returnVoyageTile).
const easedDeparture = easedSailProgress;

// Phase 2.4 — the 2-step held heading turn. The hull strips author four
// views on the tile diagonals (a quarter turn apart in tile space), so a
// hull that must swing more than TURN_BEAT_MIN_DEG on screen (a cast-off
// from rest onto a first leg off its moored heading, a boomerang or cancel
// turnaround at its apex; never a bend of the route under way) steps through
// TURN_BEATS held beats of TURN_BEAT_MS before it takes its new heading:
// helm over (the old heading, heeled TURN_HEEL_DEG into the turn: the
// outermost baked roll frame, two HULL_ROLL_STEP_DEG steps), then the swing (the quarter view between, for a
// reversal; the new view still heeled, for a quarter turn). Whole views and
// baked roll frames only: nothing rotates. Reduced motion takes the new
// heading at once.
export const TURN_BEAT_MS = 220;
export const TURN_BEATS = 2;
const TURN_BEAT_MIN_DEG = 60;
// Clockwise on screen (y down): screen angle of travel along each view.
const TURN_ORDER = Object.freeze(['se', 'sw', 'nw', 'ne']);
const TURN_SCREEN_ANGLE = Object.freeze({
    se: Math.atan2(16, 32),
    sw: Math.atan2(16, -32),
    nw: Math.atan2(-16, -32),
    ne: Math.atan2(-16, 32),
});
// Heel of a turn beat (degrees): two baked roll steps (HULL_ROLL_STEP_DEG
// 1.5), i.e. the outermost of the five baked roll frames (rollFrameIndex).
const TURN_HEEL_DEG = 3;

function screenTurnDegrees(from, to) {
    const a = TURN_SCREEN_ANGLE[from];
    const b = TURN_SCREEN_ANGLE[to];
    if (a === undefined || b === undefined) return 0;
    const d = Math.abs(a - b) % (Math.PI * 2);
    return (d > Math.PI ? Math.PI * 2 - d : d) * 180 / Math.PI;
}

/**
 * The held beats of a heading turn `from` → `to` ([{ heading, heel }] of
 * TURN_BEATS), or null when the swing needs none (the same view, an unknown
 * view, or a turn of at most TURN_BEAT_MIN_DEG on screen). `side` (+1 / -1)
 * picks which way a reversal swings.
 */
export function headingTurnBeats(from, to, side = 1) {
    const i = TURN_ORDER.indexOf(from);
    const j = TURN_ORDER.indexOf(to);
    if (i < 0 || j < 0 || i === j) return null;
    if (screenTurnDegrees(from, to) <= TURN_BEAT_MIN_DEG) return null;
    const steps = (j - i + 4) % 4;
    // Clockwise (+1) or anticlockwise (-1); a reversal swings to `side`.
    const dir = steps === 1 ? 1 : steps === 3 ? -1 : (side < 0 ? -1 : 1);
    const heel = dir * TURN_HEEL_DEG;
    const swing = steps === 2 ? TURN_ORDER[(i + dir + 4) % 4] : to;
    return [
        Object.freeze({ heading: from, heel }),
        Object.freeze({ heading: swing, heel }),
    ];
}

// Pose and route caches are local to one harbor. Read the live clock and
// fleet at sampling time so seeks and state replacement take effect at once.
export class HarborMotion {
    constructor({ frame, getState, getLayout, noteFarewell, storageTransfers }) {
        this.frame = frame;
        this.getState = getState;
        this.getLayout = getLayout;
        this.noteFarewell = noteFarewell;
        this.storageTransfers = storageTransfers;
        this._lastDockLayoutByShipId = new Map();
        // Phase 3 — per-ship render motion (eased offsets, heading, launch)
        // and the slot each inbound or returning ship will moor in.
        this.byShipId = new Map();
        this._dockTargets = new Map();
        this._motionPrimed = false;
        this._previousDockPositions = new Map();
        this._shipRenderPose = new Map();
        this._markerFades = new Map();
        this._nextDockTargetsAt = Infinity;
        this._dissolvePrebuildFrame = -1;
    }

    reset() {
        this.byShipId.clear();
        this._motionPrimed = false;
        this._dockTargets.clear();
        this._previousDockPositions.clear();
        this._shipRenderPose.clear();
        this._markerFades.clear();
        this.storageTransfers.clear();
        this._lastDockLayoutByShipId.clear();
        this._nextDockTargetsAt = Infinity;
        this._dissolvePrebuildFrame = -1;
    }

    finishFrame(now) {
        for (const [id, motion] of this.byShipId) {
            if (now - motion.at > MOTION_FORGET_MS) this.byShipId.delete(id);
        }
        for (const id of this._shipRenderPose.keys()) {
            if (!this.getState().ships.has(id)) this._shipRenderPose.delete(id);
        }
        if (this._markerFades.size > 64) {
            const fadeNow = typeof performance !== 'undefined' ? performance.now() : Date.now();
            for (const [key, entry] of this._markerFades) {
                if (fadeNow - entry.at > MARKER_FADE_MS * 4 && entry.value <= 0) this._markerFades.delete(key);
            }
        }
        this._motionPrimed = true;
    }

    _observeStorageTransfers(dockLayout, now = Date.now()) {
        const next = new Map();
        for (const [id, meta] of dockLayout?.byShipId?.entries?.() || []) {
            next.set(id, {
                x: meta.x,
                y: meta.y,
                tileX: meta.tileX,
                tileY: meta.tileY,
                waitingZone: meta.waitingZone || 'harbor',
            });
        }

        if (this.frame.motionScale <= 0) {
            this.storageTransfers.clear();
            this._lastDockLayoutByShipId = next;
            return;
        }

        // Where each docked ship lay in the layout before this one (a pack
        // member: its lead's mooring), for unpack glides.
        this._previousDockPositions = this._lastDockLayoutByShipId;
        if (!this._lastDockLayoutByShipId.size) {
            this._lastDockLayoutByShipId = next;
            return;
        }

        let transferIndex = 0;
        for (const [id, current] of next) {
            const previous = this._lastDockLayoutByShipId.get(id);
            if (!previous) continue;
            const ship = this.getState().ships.get(id);
            if (!ship || ship.status !== 'docked') continue;
            const enteringStorage = !isCommitLagoonZone(previous.waitingZone)
                && isCommitLagoonZone(current.waitingZone);
            if (!enteringStorage || this.storageTransfers.has(id)) continue;

            const fromTile = {
                tileX: Number(previous.tileX),
                tileY: Number(previous.tileY),
            };
            const toTile = {
                tileX: Number(current.tileX),
                tileY: Number(current.tileY),
            };
            // Lane-graph passage at about a tile a second (P-D7). Skip when
            // no water connects the berths (never sail across land).
            const routeTiles = composeStorageTransferTiles(fromTile, toTile);
            if (!routeTiles || routeTiles.length < 2) continue;
            const route = sailPath(routeTiles);
            this.storageTransfers.set(id, {
                id,
                startedAt: now + transferIndex * STORAGE_TRANSFER_STAGGER_MS,
                duration: clamp(route.length * 1000, STORAGE_TRANSFER_MS, STORAGE_TRANSFER_MAX_MS),
                routeMetadata: routeGraphMetadata('storage.lagoon-transfer'),
                route,
                fromZone: previous.waitingZone || 'harbor',
                toZone: current.waitingZone || 'commit-lagoon',
            });
            transferIndex += 1;
        }

        for (const id of this.storageTransfers.keys()) {
            const current = next.get(id);
            if (!current || !isCommitLagoonZone(current.waitingZone)) this.storageTransfers.delete(id);
        }
        this._pruneStorageTransfers(now);

        this._lastDockLayoutByShipId = next;
    }

    // A transfer whose passage (plus a short settle) is over ends; run on
    // every reconcile, a skipped reduction included.
    _pruneStorageTransfers(now = Date.now()) {
        for (const [id, transfer] of this.storageTransfers) {
            if (now - (transfer.startedAt || now) > (transfer.duration || STORAGE_TRANSFER_MS) + 250) {
                this.storageTransfers.delete(id);
            }
        }
    }

    // P-D1 — the moorings as they will be: the dock layout with every
    // inbound pull and every returning rejected or cancelled ship already
    // docked (with the push status it redocks with), and a ship that has
    // just cast off still holding its place until it has cleared the fleet.
    // Returning ships sail to their slot in it, and docked ships hold their
    // slot in it, so a sortie never shuffles the fleet twice. Rebuilt per
    // state; empty when nothing is out.
    _observeDockTargets(now = Date.now()) {
        this._dockTargets.clear();
        // A clearing departure holds its slot until its own cast-off ends
        // plus HARBOR_FLEET_HOLD_MS (harborBerthReleaseAt: no cast-off for a
        // hull turned out of a return), as buildProjectedDockTargets reads
        // it: the next such release re-runs this even between reductions.
        let nextRelease = Infinity;
        for (const ship of this.getState().ships.values()) {
            if (ship.status !== 'departing') continue;
            const releaseAt = harborBerthReleaseAt(ship);
            if (releaseAt > now && releaseAt < nextRelease) nextRelease = releaseAt;
        }
        this._nextDockTargetsAt = nextRelease;
        const targets = buildProjectedDockTargets(this.getState(), now);
        if (targets) {
            const entries = targets instanceof Map
                ? targets
                : targets.byShipId instanceof Map ? targets.byShipId : Object.entries(targets);
            for (const [id, meta] of entries) {
                const tileX = Number(meta?.tileX);
                const tileY = Number(meta?.tileY);
                if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) continue;
                const world = Number.isFinite(meta.x) && Number.isFinite(meta.y) ? meta : toWorld(tileX, tileY);
                this._dockTargets.set(id, { tileX, tileY, x: world.x, y: world.y });
            }
        }
        // An arrival whose mooring the reducer already resolved sails to
        // exactly that tile (its duration was planned on that route).
        for (const [id, ship] of this.getState().ships) {
            if (ship.status !== 'arriving') continue;
            const tileX = Number(ship.arrivingToTile?.tileX);
            const tileY = Number(ship.arrivingToTile?.tileY);
            if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) continue;
            const world = toWorld(tileX, tileY);
            this._dockTargets.set(id, { tileX, tileY, x: world.x, y: world.y });
        }
    }

    // Phase 3.1 — the render position: the drawable's target (its layout
    // slot or route sample) plus an offset that springs to zero, so any jump
    // in the target (a relayout, a redock, a sortie from a slot the layout
    // has since moved) is a glide, never a teleport. Also the hull's heading
    // (3.5: the route tangent under way, the glide while moored, bow into
    // the wind at rest), 3.7's slipway launch and swing at anchor.
    _settleShipMotion(payload, now) {
        const id = payload.id;
        if (!id || payload.releaseSail) return;
        const tx = payload.x;
        const ty = payload.y;
        const moored = (payload.status === 'docked' || payload.status === 'anchored' || payload.status === 'scuttling') && !payload.storageTransfer;
        let m = this.byShipId.get(id);
        if (!m) {
            m = { x: tx, y: ty, tx, ty, ox: 0, oy: 0, ovx: 0, ovy: 0, vx: 0, vy: 0, at: now, heading: null, stillSince: now, launchAt: 0, phases: shipHashPhases(id), shipClassCache: null };
            this.byShipId.set(id, m);
            const recent = (time) => Number.isFinite(Number(time)) && now - Number(time) < LAUNCH_WINDOW_MS;
            if (this._motionPrimed && moored && payload.status === 'docked' && this.frame.motionScale > 0
                && recent(payload.createdAt) && recent(payload.eventTime)) this._launchShip(m, payload, now);
            else if (this._motionPrimed && moored && this.frame.motionScale > 0) this._unpackShip(m, payload, now);
        } else {
            const dt = (now - m.at) / 1000;
            if (dt > MOTION_RESYNC_S || this.frame.motionScale <= 0) {
                m.ox = 0;
                m.oy = 0;
                m.ovx = 0;
                m.ovy = 0;
                m.relocation = null;
            } else if (dt > 0) {
                const goal = toTile(tx, ty);
                let disconnectedRelocation = false;
                if (moored && (m.relocation
                    ? Math.hypot(goal.tileX - m.relocation.goal.tileX, goal.tileY - m.relocation.goal.tileY) > 0.05
                    : Math.hypot(tx - m.tx, ty - m.ty) > RELOCATE_TILES * HARBOR_GROUND_PX_PER_TILE * 0.8
                        && tileDistance(toTile(m.x, m.y), goal) > RELOCATE_TILES)) {
                    // P-D2 — the slot moved across the water: sail there. If
                    // no water connects the two, reject explicitly rather than
                    // sailing or spring-gliding across land.
                    const routeTiles = composeWaterPath(toTile(m.x, m.y), goal);
                    if (routeTiles && routeTiles.length >= 2) {
                        const path = sailPath(routeTiles);
                        m.relocation = { path, goal, startedAt: now, duration: clamp(path.length / RELOCATE_TILES_PER_S * 1000, 1500, 30000) };
                    } else {
                        m.relocation = null;
                        disconnectedRelocation = true;
                    }
                    m.ox = 0;
                    m.oy = 0;
                    m.ovx = 0;
                    m.ovy = 0;
                } else if (!moored) {
                    m.relocation = null;
                }
                if (!m.relocation && !disconnectedRelocation && Math.hypot(tx - m.tx, ty - m.ty) > Math.max(MOTION_JUMP_PX, MOTION_JUMP_SPEED * dt)) {
                    m.ox = m.x - tx;
                    m.oy = m.y - ty;
                    if (Math.hypot(m.ox, m.oy) > MOTION_SNAP_PX) {
                        m.ox = 0;
                        m.oy = 0;
                        m.ovx = 0;
                        m.ovy = 0;
                    }
                }
                springOffset(m, dt);
            }
        }
        // Leaving the mooring, the swing at anchor eases out with the offset.
        if (!moored && m.swingX !== undefined) {
            m.ox += m.swingX;
            m.oy += m.swingY;
            m.swingX = undefined;
            m.swingY = undefined;
        }
        let x = tx + m.ox;
        let y = ty + m.oy;
        let relocating = false;
        if (m.relocation) {
            const r = m.relocation;
            const progress = clamp((now - r.startedAt) / r.duration, 0, 1);
            if (progress >= 1) {
                m.relocation = null;
            } else {
                const distance = easedDeparture(progress) * r.path.length;
                const pos = sampleSailPath(r.path, distance);
                const tail = sailTail(r.path, distance, pos);
                x = pos.x;
                y = pos.y;
                payload.tailX = tail.x;
                payload.tailY = tail.y;
                relocating = true;
            }
        }
        const dt = (now - m.at) / 1000;
        if (dt > 0 && dt <= MOTION_RESYNC_S) {
            const k = 1 - Math.exp(-dt / HEADING_SMOOTH_S);
            m.vx += ((x - m.x) / dt - m.vx) * k;
            m.vy += ((y - m.y) / dt - m.vy) * k;
        } else if (dt > MOTION_RESYNC_S) {
            m.vx = 0;
            m.vy = 0;
        }
        m.x = x;
        m.y = y;
        m.tx = tx;
        m.ty = ty;
        m.at = now;

        const speed = Math.hypot(m.vx, m.vy);
        m.status = payload.status;
        if (moored) {
            m.sortieFrom = undefined;
            m.turn = null;
            m.turnLeg = 'rest';
        }
        payload.turnHeel = 0;
        if (!moored || relocating) {
            const hx = (relocating ? x : tx) - (Number.isFinite(payload.tailX) ? payload.tailX : tx);
            const hy = (relocating ? y : ty) - (Number.isFinite(payload.tailY) ? payload.tailY : ty);
            if (Math.hypot(hx, hy) > 0.5) {
                const desired = hullHeadingDirection(hx, hy, m.turn?.to || m.heading);
                m.heading = this._stepTurnBeat(m, desired, payload, now);
            }
            m.stillSince = now;
        } else if (speed > MOORED_HEADING_SPEED) {
            m.heading = hullHeadingDirection(m.vx, m.vy, m.heading);
            m.stillSince = now;
        } else {
            // Bow into the wind, or bow in to the quay at a pier berth.
            const windHeading = payload.moorHeading || (currentPennantWind() >= 0 ? 'sw' : 'se');
            const settle = (m.phases || shipHashPhases(id)).weathervaneMs;
            if (!m.heading || (m.heading !== windHeading && now - m.stillSince > settle)) m.heading = windHeading;
        }

        payload.x = x;
        payload.y = y;
        if (!relocating && Number.isFinite(payload.tailX)) payload.tailX += m.ox;
        if (!relocating && Number.isFinite(payload.tailY)) payload.tailY += m.oy;
        payload.relocating = relocating;
        payload.heading = m.heading;
        m.payload = payload;
        payload.launchAlpha = m.launchAt ? clamp((now - m.launchAt) / LAUNCH_FADE_MS, 0, 1) : 1;
        if (moored && !relocating && this.frame.motionScale > 0) {
            const t = this.frame.number * 16 / 1000;
            const { swingHash: hash, swingPhase: phase } = m.phases || shipHashPhases(id);
            m.swingX = Math.sin(t * Math.PI * 2 / (9 + (hash % 5)) + phase) * SWING_X_PX;
            m.swingY = Math.sin(t * Math.PI * 2 / (12 + (hash % 7)) + phase * 1.7) * SWING_Y_PX;
            payload.x += m.swingX;
            payload.y += m.swingY;
        }
    }

    // Phase 2.4 — the heading a hull shows while it swings onto `desired`:
    // a turn starts only where a sortie changes leg (_turnLeg) — a hull
    // casting off from rest, a boomerang or cancel run leaving rest or
    // coming about at its apex — and must swing more than
    // TURN_BEAT_MIN_DEG; its TURN_BEATS held beats (headingTurnBeats) show
    // in turn for TURN_BEAT_MS each, then the new heading. A bend of the
    // route within a leg (out or home) takes its new view at once. A new
    // target mid turn starts over from the view shown. Reduced motion skips
    // the beats.
    _stepTurnBeat(m, desired, payload, now) {
        const leg = this._turnLeg(payload);
        const legChanged = leg !== null && m.turnLeg !== leg;
        m.turnLeg = leg;
        if (!(this.frame.motionScale > 0)) {
            m.turn = null;
            return desired;
        }
        const turn = m.turn;
        let retarget = false;
        if (turn) {
            if (turn.to === desired) {
                const beat = Math.floor((now - turn.startedAt) / TURN_BEAT_MS);
                if (beat >= 0 && beat < turn.beats.length) {
                    payload.turnHeel = turn.beats[beat].heel;
                    return turn.beats[beat].heading;
                }
                m.turn = null;
                return desired;
            }
            m.turn = null;
            retarget = true;
        }
        const from = m.heading;
        if (!from || from === desired || !(legChanged || retarget) || !this._turnBeatEligible(payload)) return desired;
        const side = (m.phases || shipHashPhases(payload.id || '')).turnSide;
        const beats = headingTurnBeats(from, desired, side);
        if (!beats) return desired;
        m.turn = { from, to: desired, beats, startedAt: now };
        payload.turnHeel = beats[0].heel;
        return beats[0].heading;
    }

    // The sortie leg a turn may start on: 'out' (a departure, a boomerang
    // or cancel run outbound) and 'in' (the run home after its apex: the
    // boomerang's `boomerangOutbound` flips, a cancel passes half its
    // clock); null for every other status. A change of leg (from 'rest' at
    // the mooring, or 'out' to 'in' at the apex) is the only moment a turn
    // may start.
    _turnLeg(payload = {}) {
        if (payload.status === 'departing') return 'out';
        if (payload.status === 'rejecting') return payload.boomerangOutbound === false ? 'in' : 'out';
        if (payload.status === 'cancelling') return Number(payload.cancelPhaseProgress) >= 0.5 ? 'in' : 'out';
        return null;
    }

    // Which sorties swing on held beats: a departure casting off from rest
    // (a hull turned out of its return is already under way), and the
    // boomerang and cancel runs, out from rest and about at the apex.
    _turnBeatEligible(payload = {}) {
        if (payload.status === 'departing') return payload.castingOff === true;
        return payload.status === 'rejecting' || payload.status === 'cancelling';
    }

    // P-D9 — a sortie (departure, boomerang, cancel) starts from where the
    // hull is drawn, not from the tile the reducer laid it at (its fleet may
    // since have moved, or be holding formation for a returning ship).
    _observeSortieStart(ship) {
        const m = this.byShipId.get(ship.id);
        if (!m) return;
        // #3 — a publication that supersedes a return turns the hull back
        // out to sea from where it is drawn, on a fresh course.
        if (ship.status === 'departing' && (m.status === 'rejecting' || m.status === 'cancelling')) {
            // The reducer bound the live start once (planned from it, sealed
            // from it): draw from the very same tile.
            if (ship.turnedFromReturn && Number.isFinite(Number(ship.sortieFrom?.tileX)) && Number.isFinite(Number(ship.sortieFrom?.tileY))) {
                m.sortieFrom = { tileX: Number(ship.sortieFrom.tileX), tileY: Number(ship.sortieFrom.tileY) };
                return;
            }
            const drawn = toTile(m.x, m.y);
            m.sortieFrom = harborWaterField().nearestClear({ tileX: Math.round(drawn.tileX * 100) / 100, tileY: Math.round(drawn.tileY * 100) / 100 }, 0.3);
            return;
        }
        if (m.sortieFrom !== undefined) return;
        const sortie = ship.status === 'departing' || ship.status === 'rejecting' || ship.status === 'cancelling';
        if (!sortie) return;
        if (m.status !== 'docked' && m.status !== 'anchored') {
            m.sortieFrom = null;
            return;
        }
        const drawn = toTile(m.x, m.y);
        m.sortieFrom = harborWaterField().nearestClear({ tileX: Math.round(drawn.tileX * 100) / 100, tileY: Math.round(drawn.tileY * 100) / 100 }, 0.3);
    }

    // Where a hull sailing home from a rejected or cancelled push is drawn
    // (its last settled frame), for the reducer to bind a live turn's start;
    // null when it has not been drawn lately (the reducer then samples its
    // return voyage).
    _liveReturnTile(ship, now = Date.now()) {
        const m = this.byShipId?.get(ship?.id);
        if (!m || (m.status !== 'rejecting' && m.status !== 'cancelling')) return null;
        if (!(Math.abs(now - (m.at || 0)) <= MOTION_RESYNC_S * 1000)) return null;
        return toTile(m.x, m.y);
    }

    // Phase 3.1 — pack consolidation: a moored hull folded into a titan
    // pack (still docked, no longer drawn) glides into its pack lead and
    // fades over PACK_GHOST_MS instead of vanishing.
    _observePackGhosts(visible, now) {
        const layout = this.getLayout();
        for (const [id, m] of this.byShipId) {
            if (m.at >= now) {
                m.ghost = null;
                continue;
            }
            if (!m.ghost) {
                if (!m.payload || m.status !== 'docked') continue;
                const ship = this.getState().ships.get(id);
                const leadId = layout?.byShipId?.get(id)?.visualLeadId;
                if (!ship || ship.status !== 'docked' || !leadId || leadId === id || this.frame.motionScale <= 0) continue;
                // Into a lead close by (bow toward it); one across the water
                // fades where it lay.
                const lead = this.byShipId.get(leadId) || layout.byShipId.get(leadId);
                const near = lead && Math.hypot(lead.x - m.x, lead.y - m.y) < PACK_GHOST_REACH_PX
                    && harborWaterField().segmentClearance(toTile(m.x, m.y), toTile(lead.x, lead.y)) > 0.25;
                const payload = { ...m.payload };
                if (near && Math.hypot(lead.x - m.x, lead.y - m.y) > 4) payload.heading = hullHeadingDirection(lead.x - m.x, lead.y - m.y, payload.heading);
                m.ghost = { startedAt: now, fromX: m.x, fromY: m.y, toX: near ? lead.x : m.x, toY: near ? lead.y : m.y, payload };
            }
            const t = clamp((now - m.ghost.startedAt) / PACK_GHOST_MS, 0, 1);
            if (t >= 1) continue;
            const { toX, toY } = m.ghost;
            const eased = easedDeparture(t);
            const x = m.ghost.fromX + (toX - m.ghost.fromX) * eased;
            const y = m.ghost.fromY + (toY - m.ghost.fromY) * eased;
            m.at = now - MOTION_FORGET_MS / 2;
            visible.push({
                kind: 'harbor-traffic',
                sortY: y + REPO_DOCK_SHIP_SORT_OFFSET,
                payload: { ...m.ghost.payload, x, y, ghost: true, launchAlpha: 1 - t },
            });
        }
    }

    // Phase 3.1 — a ship stepping out of a titan pack (the hull budget eased)
    // glides out of its old lead's mooring and fades in, never pops.
    _unpackShip(m, payload, now) {
        const from = this._previousDockPositions?.get?.(payload.id);
        if (!from || Math.hypot(from.x - payload.x, from.y - payload.y) < 3) return;
        if (Math.hypot(from.x - payload.x, from.y - payload.y) > PACK_GHOST_REACH_PX * 2) return;
        m.ox = from.x - payload.x;
        m.oy = from.y - payload.y;
        m.x = from.x;
        m.y = from.y;
        m.launchAt = now;
    }

    // The marker fade per repo: toward 1 while it has ships, 0 without, over
    // MARKER_FADE_MS on the render clock (immediate under reduced motion).
    _markerFade(project, present) {
        const key = repoProfile(project).key;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const entry = this._markerFades.get(key) || { value: present ? 1 : 0, at: now };
        const step = this.frame.motionScale > 0 ? (now - entry.at) / MARKER_FADE_MS : 1;
        entry.value = present ? Math.min(1, entry.value + step) : Math.max(0, entry.value - step);
        entry.at = now;
        if (!present && entry.value <= 0) {
            this._markerFades.delete(key);
            return 0;
        }
        this._markerFades.set(key, entry);
        return Math.round(entry.value * 4) / 4;
    }

    _launchShip(m, payload, now) {
        const target = toTile(payload.x, payload.y);
        const slipway = target.tileX < LAGOON_EAST_TILE_X ? LAGOON_SLIPWAY : HARBOR_SLIPWAY;
        const routeTiles = composeWaterPath(slipway, target);
        if (!routeTiles || routeTiles.length < 2) return;
        const path = sailPath(routeTiles);
        const run = Math.min(LAUNCH_RUN_TILES, path.length);
        if (run < 0.3) return;
        const from = sampleSailPath(path, path.length - run);
        m.ox = from.x - payload.x;
        m.oy = from.y - payload.y;
        m.x = from.x;
        m.y = from.y;
        const len = Math.hypot(m.ox, m.oy) || 1;
        m.ovx = -m.ox / len * LAUNCH_SPEED;
        m.ovy = -m.oy / len * LAUNCH_SPEED;
        m.vx = m.ovx;
        m.vy = m.ovy;
        m.launchAt = now;
    }

    _storageTransferPosition(shipId, fallback, now = Date.now()) {
        const transfer = this.storageTransfers.get(shipId);
        if (!transfer || this.frame.motionScale <= 0) return null;
        const duration = Math.max(1, Number(transfer.duration) || STORAGE_TRANSFER_MS);
        const rawProgress = Math.max(0, Math.min(1, (now - (transfer.startedAt || now)) / duration));
        const distance = easedDeparture(rawProgress) * transfer.route.length;
        const pos = sampleSailPath(transfer.route, distance);
        const tail = sailTail(transfer.route, distance, pos);
        if (rawProgress >= 1) {
            this.storageTransfers.delete(shipId);
            return {
                x: fallback.x,
                y: fallback.y,
                tailX: tail.x,
                tailY: tail.y,
                progress: 1,
            };
        }
        return {
            x: pos.x,
            y: pos.y,
            tailX: tail.x,
            tailY: tail.y,
            progress: rawProgress,
        };
    }

    _shipStartTile(ship) {
        // Phase 1.6 — an exiting cutter sails from the mooring it lay at.
        if (ship?.status === 'exiting' && Number.isFinite(Number(ship.exitFromTile?.tileX)) && Number.isFinite(Number(ship.exitFromTile?.tileY))) {
            return { tileX: Number(ship.exitFromTile.tileX), tileY: Number(ship.exitFromTile.tileY) };
        }
        // #3 — a hull turned out of its return sails from the live start the
        // reducer bound and planned its voyage on.
        if (ship?.status === 'departing' && ship.turnedFromReturn) return departureStartTile(ship);
        const sortieFrom = this.byShipId?.get(ship?.id)?.sortieFrom;
        if (sortieFrom && ship.status !== 'docked') return sortieFrom;
        if (Number.isFinite(Number(ship?.departFromTile?.tileX)) && Number.isFinite(Number(ship?.departFromTile?.tileY))) {
            return {
                tileX: Number(ship.departFromTile.tileX),
                tileY: Number(ship.departFromTile.tileY),
            };
        }
        const berth = BERTHS[ship.berthIndex % BERTHS.length] || BERTHS[0];
        return { tileX: berth.tileX, tileY: berth.tileY };
    }

    _shipRouteTiles(ship) {
        // A live turn sails to the exit the reducer bound once.
        if (ship?.status === 'departing' && ship.turnedFromReturn) {
            return departureRouteTiles(ship, this._shipStartTile(ship));
        }
        return composeWaterRouteTiles(this._shipStartTile(ship), ship);
    }

    // Phase 3 — every sailing position is a pure function of `now`: the
    // distance along a lane-graph path (HarborLayout.composeWaterPath) at
    // the hull's speed profile. Departures accelerate from rest and hold
    // cruise out along their open-sea corridor, level-keel, leaving on the
    // 4-step Bayer dissolve over their last tiles (never a sink); sea
    // entries reveal on the same order (never a rise) and slow into the
    // slot they will moor in; a rejected or cancelled push sails out,
    // stops, turns and comes back to its slot.
    // `_settleShipMotion` then eases any jump between these (P-D1/P-D2/P-D9).
    _shipDrawable(ship, now) {
        const startTile = this._shipStartTile(ship);
        const start = toWorld(startTile.tileX, startTile.tileY);
        let x = start.x;
        let y = start.y;
        let progress = 0;
        let castOff = 0;
        let castingOff = false;
        let inboundProgress = 0;
        let horizonProgress = 0;
        let extra = null;
        const priorPose = this._shipRenderPose.get(ship.id);
        let tailX = priorPose?.tailX ?? ship.tailX;
        let tailY = priorPose?.tailY ?? ship.tailY;
        let phase = priorPose?.phase ?? ship.phase;
        // The hull at `distance` along `path`, its tail a little astern (on
        // the first leg, the first leg's constant vector astern: sailTail).
        const place = (path, distance) => {
            const pos = sampleSailPath(path, distance);
            const tail = sailTail(path, distance, pos);
            x = pos.x;
            y = pos.y;
            tailX = tail.x;
            tailY = tail.y;
            return pos;
        };

        if (ship.status === 'departing') {
            const path = sailPath(this._shipRouteTiles(ship));
            const startedAt = ship.departStartedAt || now;
            const elapsed = Math.max(0, now - startedAt);
            // Phase 0.1 — the reducer's clock (HarborState.departureTimeline):
            // the cast-off, the piecewise voyage and the dissolve window, so
            // the last visible texel lands on the reducer's `retireAt`.
            // Phase 1.4 — a force push (`isForcePush`) sails the same full
            // open-sea corridor on that clock, its voyage planned at
            // FORCE_SPEED_SCALE: no short fixed run, no sink.
            const timeline = Number.isFinite(Number(ship.departStartedAt))
                ? departureTimeline(ship)
                : departureTimeline({ ...ship, departStartedAt: startedAt });
            // Past its last visible texel the hull is gone (the reducer
            // retires it on its next pass: no invisible tail).
            if (this.frame.motionScale > 0 && now > timeline.visualEndAt) return null;
            if (!path || path.tiles.length < 2) {
                // Disconnected departure route: never sail across land; hold at
                // mooring until the departure window ends.
                if (this.frame.motionScale === 0) return null;
            } else {
                const runLength = path.length;
                if (this.frame.motionScale > 0 && now < timeline.castOffEndAt) {
                    // Cast-off: the mooring lines come in; the hull holds on its
                    // mooring, bow already on its first leg.
                    castingOff = true;
                    phase = 'casting-off';
                    castOff = elapsed / CAST_OFF_MS;
                    place(path, 0);
                } else {
                    if (phase === 'casting-off') phase = 'departing';
                    // A hull turned from its return is already under way: no cast-off.
                    const sailElapsed = Math.max(0, now - timeline.castOffEndAt);
                    progress = this.frame.motionScale === 0 ? 1 : Math.max(0, Math.min(1, sailElapsed / Math.max(1, timeline.sailMs)));
                    // The reducer's share of its route, laid onto the path drawn
                    // here (its start may be where the hull was drawn).
                    const distance = this.frame.motionScale === 0 ? runLength : sampleDepartureFraction(timeline.voyage, sailElapsed) * runLength;
                    const pos = place(path, distance);
                    const dissolveMs = timeline.visualEndAt - timeline.dissolveStartAt;
                    horizonProgress = dissolveMs > 0
                        ? clamp((now - timeline.dissolveStartAt) / dissolveMs, 0, 1)
                        : (now >= timeline.visualEndAt ? 1 : 0);
                    extra = { remainingTiles: Math.max(0, runLength - distance), sailedTiles: distance };
                    // v0.23 A5 — a slow serpentine weave across the heading, by
                    // distance sailed, so a convoy never moves dead-straight; and
                    // P-D6 — an echelon: odd and even convoy members stand a third
                    // of a tile to either side of the lead's track where the water
                    // is wide enough.
                    if (this.frame.motionScale > 0) {
                        const { swayPhase } = this._shipPhases(ship);
                        const sway = Math.sin(distance * 1.4 + swayPhase) * 3 * Math.min(1, distance / 2);
                        const index = Math.max(0, Number(ship.convoy?.index ?? ship.departSquadIndex) || 0);
                        const side = index === 0 ? 0 : (index % 2 ? 1 : -1);
                        // Phase 3.2 — the echelon is laid in tile space (one
                        // isotropic ground offset, verified clear of land, buoys
                        // and props with the weave's own reach budgeted), then
                        // projected to world px: never a screen-space offset
                        // stretched twice down the iso slope. The combined
                        // displacement (echelon + weave) is validated once more
                        // at the final hull position; the weave scales down
                        // where it alone would carry the hull ashore.
                        const lateral = convoyLateralOffset(pos, { x: tailX, y: tailY }, {
                            sway,
                            side,
                            ramp: Math.min(1, distance / 3),
                            hullClearance: harborHullClearance(ship),
                        });
                        // The tail shifts with the hull: the weave never turns it.
                        const lateralX = lateral.dx;
                        const lateralY = lateral.dy;
                        x += lateralX;
                        y += lateralY;
                        tailX += lateralX;
                        tailY += lateralY;
                    }
                    if (progress >= 1 && this.frame.motionScale === 0) return null;
                    // Phase 1.5 — where its last texel goes, the quiet farewell.
                    if (horizonProgress > 0) this.noteFarewell(ship, x, y, timeline.visualEndAt, tailX, tailY);
                }
            }
        } else if (ship.status === 'exiting') {
            // Phase 1.6 — an inbound cutter whose dwell ran out weighs anchor
            // (INBOUND_EXIT_WEIGH_MS at its mooring), then sails out along
            // the open-sea corridor the reducer bound (`exitToId`) on the
            // departure planner's piecewise clock, and dissolves on the
            // 4-step Bayer order (with the wake taper) over its last tiles.
            const timeline = inboundExitTimeline(ship);
            const route = inboundExitRouteTiles(ship);
            if (!timeline || !route || route.length < 2) {
                if (this.frame.motionScale === 0 || (timeline && now > timeline.visualEndAt)) return null;
            } else {
                if (this.frame.motionScale === 0 || now > timeline.visualEndAt) return null;
                const path = sailPath(route);
                if (now <= timeline.weighEndAt) {
                    phase = 'weighing';
                    place(path, 0);
                } else {
                    phase = 'exiting';
                    const sailElapsed = now - timeline.weighEndAt;
                    progress = clamp(sailElapsed / Math.max(1, timeline.voyage.sailMs), 0, 1);
                    const distance = sampleDepartureFraction(timeline.voyage, sailElapsed) * path.length;
                    place(path, distance);
                    const dissolveMs = timeline.visualEndAt - timeline.dissolveStartAt;
                    horizonProgress = dissolveMs > 0
                        ? clamp((now - timeline.dissolveStartAt) / dissolveMs, 0, 1)
                        : (now >= timeline.visualEndAt ? 1 : 0);
                    extra = { remainingTiles: Math.max(0, path.length - distance) };
                }
            }
        } else if (ship.status === 'rejecting' || ship.status === 'cancelling') {
            // Boomerang (rejected): out about half the way to open water over
            // BOOMERANG_OUT_MS, then back to its slot over BOOMERANG_IN_MS.
            // 5.11 — a cancelled push only stands off a short way and turns,
            // half each of CANCEL_RETURN_MS. Both legs start and end at rest.
            const rejecting = ship.status === 'rejecting';
            // Phase 3.1 — return-path parity: the origin, home and corridor
            // the reducer bound for this return (`boomerangFromTile` /
            // `boomerangHomeTile` / `boomerangExitId`), when persisted, so
            // the drawn hull samples the very clearance-verified path
            // HarborState.returnVoyageTile does.
            const boundFrom = finiteShipTile(ship.boomerangFromTile);
            const boundHome = finiteShipTile(ship.boomerangHomeTile);
            const boundExit = ship.boomerangExitId ? String(ship.boomerangExitId) : '';
            const returnFrom = boundFrom || startTile;
            const routeShip = boundExit ? { ...ship, departExitId: boundExit } : ship;
            const path = sailPath(boundFrom || boundExit
                ? composeWaterRouteTiles(returnFrom, routeShip)
                : this._shipRouteTiles(ship));
            const startedAt = (rejecting ? ship.boomerangStartedAt : ship.cancelReturnStartedAt) || now;
            const elapsed = Math.max(0, now - startedAt);
            const outMs = rejecting ? BOOMERANG_OUT_MS : CANCEL_RETURN_MS / 2;
            const inMs = rejecting ? BOOMERANG_IN_MS : CANCEL_RETURN_MS / 2;
            let phaseProgress;
            let outbound = true;
            if (!path || path.tiles.length < 2) {
                // Disconnected water: hold at returnFrom rather than crossing land.
                const hold = toWorld(returnFrom.tileX, returnFrom.tileY);
                x = hold.x;
                y = hold.y;
                phaseProgress = Math.min(1, elapsed / Math.max(1, outMs + inMs));
                outbound = elapsed < outMs;
            } else {
                // Phase 3.1 — the clearance-verified reach the reducer bound
                // (`boomerangReachTiles` / `cancelReachTiles`, else the same
                // verified computation over this route): the drawn apex and
                // HarborState.returnVoyageTile share one value.
                const apex = shipReturnReachTiles(routeShip, {
                    rejecting,
                    startTile: returnFrom,
                    route: path.tiles,
                    ...(boundHome ? { homeTile: boundHome } : null),
                });
                if (elapsed < outMs) {
                    phaseProgress = elapsed / outMs;
                    place(path, apex * easedDeparture(phaseProgress));
                    progress = (apex * easedDeparture(phaseProgress)) / Math.max(0.001, path.length);
                } else {
                    outbound = false;
                    phaseProgress = Math.min(1, (elapsed - outMs) / inMs);
                    // Home to its slot in the fleet as it will be, unless that
                    // lies across the water: then to where it left (a relocation
                    // sails the rest once it has redocked).
                    const target = this._dockTargets.get(ship.id);
                    const home = boundHome
                        || (target && tileDistance(target, returnFrom) < RELOCATE_TILES * 1.6 ? target : returnFrom);
                    const back = sailPath(composeWaterPath(sailPathTile(path, apex), home));
                    if (back && back.tiles.length >= 2) {
                        place(back, back.length * easedDeparture(phaseProgress));
                    } else {
                        // Never cross land on the return leg: retrace the
                        // verified outbound track back to returnFrom.
                        place(path, apex * (1 - easedDeparture(phaseProgress)));
                    }
                    progress = (apex * (1 - easedDeparture(phaseProgress))) / Math.max(0.001, path.length);
                }
            }
            extra = rejecting
                ? { boomerangOutbound: outbound, boomerangPhaseProgress: phaseProgress }
                : { cancelPhaseProgress: Math.min(1, elapsed / CANCEL_RETURN_MS) };
        } else if (ship.status === 'arriving' || ship.status === 'anchored') {
            // 3.2 — inbound: a pull sails to the slot it will moor in (the
            // tentative layout, `_dockTargets`), a fetch or an opened PR to
            // its roadstead mooring, from the horizon; W7.9 — a merged PR
            // from its mooring to a quay berth.
            const moorsOut = ship.arrivingKind === 'fetch' || ship.arrivingKind === 'pr';
            // Explicit null on a roadstead cutter means the roadstead was
            // saturated: suppress drawing instead of stacking on an occupied slot.
            if (moorsOut && ship.inboundRoadsteadTile === null) return null;
            const field = harborWaterField();
            const dockTile = moorsOut
                ? field.nearestClear(ship.inboundRoadsteadTile || HARBOR_ROADSTEAD_FALLBACK_TILE, harborHullClearance(ship))
                : (this._dockTargets.get(ship.id) || field.nearestClear(startTile, harborHullClearance(ship)));
            const path = sailPath(ship.arrivingKind === 'pr-merge' && ship.prFromTile
                ? composeWaterPath(ship.prFromTile, dockTile)
                : composeInboundRouteTiles(dockTile, { ...ship, departFromTile: dockTile }));
            if (!path || path.tiles.length < 2) {
                // Disconnected arrival route: hold at dockTile instead of crossing land.
                const hold = toWorld(dockTile.tileX, dockTile.tileY);
                x = hold.x;
                y = hold.y;
                inboundProgress = 1;
            } else {
                const startedAt = ship.arrivingStartedAt || now;
                const duration = Math.max(1, Number(ship.arrivingDuration) || INBOUND_DURATION_MS);
                const elapsed = Math.max(0, now - startedAt);
                inboundProgress = this.frame.motionScale === 0 ? 1 : Math.max(0, Math.min(1, elapsed / duration));
                // Slows into its mooring: the departure profile run backwards.
                const distance = this.frame.motionScale === 0 || inboundProgress >= 1
                    ? path.length
                    : path.length - harborSailDistance(duration - elapsed, path.length, duration);
                place(path, distance);
                // Phase 1.6 — only a genuine sea entry rises out of the open sea
                // on the reveal; a moored PR's merge crossing the harbor to its
                // quay stays whole.
                if (this._shipSeaEntry(ship)) horizonProgress = clamp(1 - distance / HORIZON_DISSOLVE_TILES, 0, 1);
            }
        }

        if (ship.id) this._shipRenderPose.set(ship.id, { tailX, tailY, phase });

        return {
            kind: 'harbor-traffic',
            sortY: y,
            payload: {
                ...ship,
                type: 'ship',
                x,
                y,
                tailX,
                tailY,
                ...(phase !== undefined ? { phase } : null),
                progress,
                castingOff,
                castOffProgress: castOff,
                inboundProgress,
                horizonProgress,
                revealClockNow: now,
                elapsed: Math.max(0, now - (ship.departStartedAt || ship.exitStartedAt || ship.arrivingStartedAt || ship.boomerangStartedAt || ship.cancelReturnStartedAt || now)),
                scuttleElapsed: ship.status === 'scuttling' ? Math.max(0, now - (ship.scuttleStartedAt || now)) : 0,
                ...extra,
            },
        };
    }

    // The tide's lift for one ship: moored (docked or at anchor, not under
    // way, not mid storage transfer, not a release sloop) only. A state step,
    // never animated; it holds under reduced motion.
    _shipTideLift(ship = {}) {
        if (!this.frame.tideLift) return 0;
        if (ship.status !== 'docked' && ship.status !== 'anchored') return 0;
        if (ship.storageTransfer || ship.releaseSail || this._shipUnderWay(ship)) return 0;
        return this.frame.tideLift;
    }

    // The whole-texel rise every mark of a ship rides (positive = up): its
    // heave plus a moored hull's tide lift.
    _shipBob(ship = {}) {
        return this._shipHeave(ship) + this._shipTideLift(ship);
    }

    // Keep the waiting convoy at anchor until each pack's own turn. A
    // publication that caught a returning hull has no mooring to release.
    _sailStep(ship) {
        if (ship.releaseSail || ship.storageTransfer || ship.relocating) return FULL_SAIL;
        if (ship.status === 'anchored') return 0;
        if (ship.status === 'rejecting' && ship.boomerangOutbound !== false) return FULL_SAIL;
        if (ship.status === 'docked' || ship.status === 'scuttling'
            || ship.status === 'rejecting' || ship.status === 'cancelling') return 0;
        if (!(this.frame.motionScale > 0) || ship.status !== 'departing' || ship.pushStatus !== 'success'
            || !ship.castingOff || ship.turnedFromReturn) return FULL_SAIL;
        return clamp(Math.floor(((ship.castOffProgress || 0) - 0.1) * 7), 0, FULL_SAIL);
    }

    // v0.23 A3 / 3.8 — per-ship vertical heave in whole texels (positive = up),
    // phase-seeded off the ship id so a docked flock heaves out of sync.
    // Departing hulls heave harder. Zero under reduced motion.
    _shipHeave(ship = {}) {
        if (this.frame.motionScale <= 0) return 0;
        const { bobPhase, swayPhase } = this._shipPhases(ship);
        const swell = Math.sin(this.frame.number * 0.032 + bobPhase);
        const chop = Math.sin(this.frame.number * 0.058 + swayPhase);
        const underSail = ship.status === 'departing' && !ship.castingOff;
        return Math.round((swell * 0.88 + chop * 0.32) * (underSail ? 1.7 : 1));
    }

    // v0.23 A3 / 3.8 — hull roll in degrees (~±1.5°, ~±2.9° departing), a
    // slower off-phase sine so roll and bob never lock. It only selects one of
    // the five baked roll frames (rollFrameIndex); nothing rotates at draw
    // time. Upright under reduced motion.
    _shipRoll(ship = {}) {
        if (this.frame.motionScale <= 0) return 0;
        // Phase 2.4 — a turn beat holds its heel (one baked frame per beat).
        if (ship.turnHeel) return ship.turnHeel;
        const { bobPhase, swingPhase } = this._shipPhases(ship);
        const roll = Math.sin(this.frame.number * 0.024 + bobPhase + 0.7) * 1.15
            + Math.sin(this.frame.number * 0.041 + swingPhase) * 0.35;
        if (ship.status !== 'departing') return roll;
        if (!ship.castingOff) return roll * 1.9;
        // The canvas fills, the mast heels once, then the keel rights.
        const pull = clamp(((ship.castOffProgress || 0) - 0.34) / 0.66, 0, 1);
        const side = ship.heading === 'sw' || ship.heading === 'nw' ? -1 : 1;
        return roll * (1 + 0.9 * pull) + side * 2.4 * Math.sin(Math.PI * pull);
    }

    // A new commit fades in as it slides off its slipway. Phase 0.3 —
    // every other coming and going (departures over the horizon, arrivals,
    // scuttles, pack ghosts, the release sloop) is the level-keel 4-step
    // Bayer dissolve (_shipRevealLevel), at full strength.
    _shipAlpha(ship = {}) {
        if (ship.releaseSail) return 1;
        if (ship.status === 'scuttling' || ship.status === 'departing' || ship.ghost) return 1;
        if (ship.status === 'arriving') return 1;
        return ship.launchAlpha ?? 1;
    }

    // Phase 0.3 — Bayer texels kept (of 16: 16, 12, 8, 4 or 0) for a hull
    // coming or going: the release sloop on its own reveal, a scuttled
    // commit dissolving where it lay, a pack ghost into its lead, a
    // departure over its timeline's dissolve window, an arrival backwards.
    _shipRevealLevel(ship = {}) {
        if (ship.releaseSail) return Math.max(0, Math.min(16, Math.round((ship.releaseAlpha ?? 1) * 4) * 4));
        if (ship.status === 'scuttling') {
            if (!(this.frame.motionScale > 0)) return 16;
            return dissolveKeepLevel(Math.max(0, Number(ship.scuttleElapsed) || 0) / SCUTTLE_MS);
        }
        if (ship.ghost) return dissolveKeepLevel(1 - (Number(ship.launchAlpha ?? 1)));
        if (ship.status === 'departing' || ship.status === 'arriving' || ship.status === 'exiting') {
            if (!(this.frame.motionScale > 0)) return 16;
            // Phase 1.6 — a local roadstead → quay transfer stays whole.
            const base = ship.status === 'arriving' && !this._shipSeaEntry(ship)
                ? 16
                : dissolveKeepLevel(Number(ship.horizonProgress) || 0);
            // P1-Fix-B — a cutter turned back mid-dissolve (its exit
            // forgotten for a merge) steps back up from where its dissolve
            // stood, one Bayer step per RELEASE_SAIL_ARRIVE_STEP_MS, never a
            // snap from its last step to whole.
            return ship.status === 'arriving' ? Math.min(base, this._revealBackLevel(ship)) : base;
        }
        return 16;
    }

    // The reveal-back of an arrival that turned back mid-dissolve:
    // `revealFromKeep` (< 16) at `revealFromAt`, then +4 texels of 16 per
    // RELEASE_SAIL_ARRIVE_STEP_MS until whole (16 when none applies).
    _revealBackLevel(ship = {}) {
        const from = Number(ship.revealFromKeep);
        const at = Number(ship.revealFromAt);
        if (!Number.isFinite(from) || from >= 16 || !Number.isFinite(at)) return 16;
        const now = Number.isFinite(Number(ship.revealClockNow))
            ? Number(ship.revealClockNow)
            : (this.frame.hullTime ?? Date.now());
        const steps = Math.floor(Math.max(0, now - at) / RELEASE_SAIL_ARRIVE_STEP_MS);
        const start = Math.max(0, Math.min(16, Math.floor(from / 4) * 4));
        return Math.min(16, start + steps * 4);
    }

    // Phase 1.6 — whether an arrival rises out of the open sea (a pull, a
    // fetch, a PR create, a merge with no cutter waiting): the reducer's
    // `seaEntry` / `fromSea`, else (a hull planned before them) any arrival
    // but a moored PR's merge crossing from its roadstead.
    _shipSeaEntry(ship = {}) {
        if (ship.seaEntry === false || ship.fromSea === false) return false;
        if (ship.seaEntry === true || ship.fromSea === true) return true;
        return !(ship.arrivingKind === 'pr-merge' && ship.prFromTile);
    }

    // 3.8 — the whole-texel hull pose the harbor-hulls category draws: roll
    // frame, bob, a 4-step alpha, the V wake while under way, and the
    // repo-accent livery stripe on skiffs (baked into a cached strip copy).
    // Phase 0.3 — a hull coming or going is a bayerDissolveStrip at its
    // reveal level (`reveal` 0..1, `revealStep` 0..4), level-keel and at
    // full strength, its lamps out until it is whole again.
    _hullPose(ship) {
        const shipClass = this._shipClass(ship);
        let strip = this._hullStripFor(ship, shipClass);
        if (!strip) return null;
        const alpha = Math.round(this._shipAlpha(ship) * 4) / 4;
        if (alpha <= 0) return null;
        const keep = this._shipRevealLevel(ship);
        if (keep <= 0) return null;
        if (shipClass.key === 'skiff') {
            const accent = trafficProfile(ship.project, ship.branch).accent;
            strip = liveryStrip(strip, accent, 4 + (stableHash(`${ship.id || ''}:skiff`) % 4));
        }
        const sailStep = this._sailStep(ship);
        strip = riggedHullStrip(strip, sailStep);
        const reveal = keep / 16;
        // Phase 3.3 — the undissolved strip (livery included): the hull's
        // hit mask is its alpha, whatever dissolve step it draws.
        const baseStrip = strip;
        // Phase 1.3 — a leaving hull builds its dissolve masks ahead of its
        // last stretch, one mask per frame across the harbor.
        if (keep >= 16) this._prebuildDissolve(ship, strip);
        if (keep < 16) strip = bayerDissolveStrip(strip, reveal);
        const frame = rollFrameIndex(this._shipRoll(ship));
        // 5.3 — lamps from dusk to dawn. M05-5 riding lights: moored, one
        // anchor light (the masthead); under way, every lamp, lit in one held
        // step as the ship casts off. Keyed on the ship's own motion, never
        // on agents. Below full reveal a hull carries no lamps (no per-level
        // masked lamp canvases: clearing them puts out every glow, cut and
        // bloom in one step).
        const allLamps = this.frame.lampsLit && reveal >= 1 ? hullLampStrip(this.frame.sprites?.assets, strip) : null;
        const underWay = this._shipUnderWay(ship);
        const litForDeparture = ship.status === 'departing' && ship.pushStatus === 'success' && sailStep === FULL_SAIL;
        const lamps = allLamps && !underWay && !litForDeparture ? anchorLampStrip(allLamps, strip) : allLamps;
        const revealStep = keep >> 2;
        // Phase 1.3 — the 3-step V-wake taper rides the reveal: full while
        // whole and on the first dissolve step, then 2 and the brief
        // trailing foam (1) on the last one (keep 4); none once the hull is
        // gone (revealStep 0). Each step shortens only the open-water tail
        // astern of the hull, so all three read on every hull class.
        const taperStep = Math.max(0, Math.min(3, revealStep));
        const wake = taperStep > 0 && underWay ? this._wakeHeading(ship, shipClass) : null;
        if (wake) wake.taperStep = taperStep;
        return {
            id: ship.id || `${ship.x},${ship.y}`,
            strip,
            baseStrip,
            sailStep,
            lamps,
            direction: strip.direction,
            bowX: strip.bowX,
            frame,
            x: ship.x,
            y: ship.y,
            bob: this._shipHeave(ship),
            tide: this._shipTideLift(ship),
            alpha,
            reveal,
            revealStep,
            taperStep,
            // The waterline collar hugs a whole hull at rest, or a scuttled
            // one dissolving where it lay; never a pack ghost, a hull
            // dissolving over the horizon or the dissolving release sloop.
            collar: !ship.ghost && (keep >= 16 || ship.status === 'scuttling'),
            // On the last dissolve step the V wake is lost with the hull.
            wake,
        };
    }

    // Phase 1.3 — lazy dissolve pre-build: a departing or exiting hull,
    // still whole, within DISSOLVE_PREBUILD_TILES of its route's end builds
    // the next of its three dissolve masks; one mask per frame across the
    // harbor, so a convoy entering its last tiles together never spikes.
    _prebuildDissolve(ship, strip) {
        if (!(this.frame.motionScale > 0) || !strip) return false;
        if (ship.status !== 'departing' && ship.status !== 'exiting') return false;
        const remaining = Number(ship.remainingTiles);
        if (!Number.isFinite(remaining) || remaining > DISSOLVE_PREBUILD_TILES) return false;
        if (this._dissolvePrebuildFrame === this.frame.number) return false;
        if (!prebuildBayerDissolveLevel(strip)) return false;
        this._dissolvePrebuildFrame = this.frame.number;
        return true;
    }

    // Heading from the route sample `_shipDrawable` stored: the tail point
    // lies astern on every course.
    _wakeHeading(ship, shipClass) {
        const dirX = ship.x - ship.tailX;
        const dirY = ship.y - ship.tailY;
        // The V runs from the bow: fresh (under the hull) to the stern, then a
        // class-scaled open-water tail that ages out in its 4 steps.
        const strip = this._hullStripFor(ship, shipClass);
        const hold = strip ? Math.round(strip.frameWidth * 0.8) : 20;
        const tail = 24 + Math.round(shipClass.wakeScale * 12);
        if (ship.status === 'departing' && ship.pushStatus === 'success' && this.frame.motionScale > 0
            && Number.isFinite(ship.sailedTiles)) {
            const sailed = ship.sailedTiles * HARBOR_GROUND_PX_PER_TILE;
            // Let the split form behind the stern, then carry its combs
            // out to sea. Four holds share the existing wake stamp LRU.
            const reach = ship.turnedFromReturn ? tail : Math.min(tail, 5 + Math.floor(sailed / 8) * 8);
            return { dirX, dirY, hold, length: hold + reach, sternPhase: Math.floor(sailed / 3) % 4 };
        }
        return { dirX, dirY, hold, length: hold + tail };
    }

    // A hull is under way (throws a V wake) while it sails a route: departing
    // past cast-off, rejecting, cancelling, arriving, or mid storage transfer.
    _shipUnderWay(ship = {}) {
        if (ship.releaseSail) return ship.releaseWake === true;
        if (!Number.isFinite(ship.tailX) || !Number.isFinite(ship.tailY)) return false;
        if (Math.abs(ship.x - ship.tailX) + Math.abs(ship.y - ship.tailY) < 0.5) return false;
        if (ship.storageTransfer) return true;
        // Phase 1.3 — its wake runs to the end, tapering with the dissolve.
        if (ship.status === 'departing') return !ship.castingOff && ship.progress > 0.002 && ship.progress < 1;
        // Phase 1.6 — an exiting cutter once its anchor is up.
        if (ship.status === 'exiting') return ship.phase !== 'weighing' && ship.progress > 0.002;
        return ship.status === 'rejecting' || ship.status === 'cancelling' || ship.status === 'arriving';
    }

    // A ship's hashed phases: its motion record's, else hashed afresh (a
    // ship this renderer has not drawn yet, or a bare test instance).
    _shipPhases(ship = {}) {
        return this.byShipId?.get(ship.id)?.phases || shipHashPhases(ship.id || '');
    }

    // Phase 4.3 — the hull class, resolved once per drawable payload and
    // kept on the ship's motion record: a docked payload lives for its whole
    // state version, an under-way one for its frame. A change of payload or
    // of any field harborShipClass / harborShipTier selects on
    // (SHIP_CLASS_KEYS) resolves it again.
    _shipClass(ship = {}) {
        const m = ship?.id && !ship.releaseSail ? this.byShipId?.get(ship.id) : null;
        if (!m) return harborShipClass(ship);
        const c = m.shipClassCache;
        if (c && c.payload === ship) {
            let same = true;
            for (let i = 0; i < SHIP_CLASS_KEYS.length; i++) {
                if (c.fields[i] !== ship[SHIP_CLASS_KEYS[i]]) {
                    same = false;
                    break;
                }
            }
            if (same) return c.value;
        }
        const value = harborShipClass(ship);
        const fields = c?.fields || new Array(SHIP_CLASS_KEYS.length);
        for (let i = 0; i < SHIP_CLASS_KEYS.length; i++) fields[i] = ship[SHIP_CLASS_KEYS[i]];
        m.shipClassCache = { payload: ship, fields, value };
        return value;
    }

    // Phase 3.5 — the hull strip in the view the ship faces (`heading`, set
    // by _settleShipMotion; SW until it has one).
    _hullStripFor(ship, shipClass = this._shipClass(ship)) {
        return hullStrip(this.frame.sprites?.assets, shipClass.spriteId, ship.heading || 'sw');
    }

    // 3.8 — the hull's height above its waterline in world px (the strip's
    // waterline anchor), falling back to the class table.
    _hullLift(ship, shipClass = this._shipClass(ship)) {
        const strip = this._hullStripFor(ship, shipClass);
        return strip ? strip.anchorY : Math.max(0, Number(shipClass.labelLift || 0));
    }

    // The share of a departing hull still up (its Bayer reveal): 0 at its
    // last visible texel.
    _departureAlpha(ship) {
        return this._shipRevealLevel(ship) / 16;
    }

    buildRenderWindow(dockLayout, untetheredProjects, pending, now, { packed, active, lanes, leads }) {
        const visualPackByShipId = dockLayout.visualPackByShipId || new Map();
        packed.length = 0;
        active.length = 0;

        // Squads contain every retained docked ship, while the pack map only
        // contains representatives that can produce a drawable. Materialize
        // that sparse join once per semantic state version.
        // U-P6 — one shield per repo fleet: the first visible lane lead of
        // each repo (the default branch's when it has one), wearing a
        // collision-checked monogram. The fleet lead's position also anchors
        // the repo's buoy label (its leading edge, U-P7).
        const fleetLeads = new Map();
        const monogramRepos = new Map();
        for (const squad of dockLayout.squads || []) {
            const visibleSquad = [];
            for (const ship of squad.ships || []) {
                const pack = visualPackByShipId.get(ship.id);
                const meta = pack ? dockLayout.byShipId.get(ship.id) : null;
                if (!pack || !meta) continue;
                visibleSquad.push({ ship, pack, meta, crateKey: repoProfile(ship.project).key, nextMeta: null, drawable: null });
            }
            for (let index = 0; index < visibleSquad.length; index++) {
                const entry = visibleSquad[index];
                entry.nextMeta = visibleSquad[index + 1]?.meta || null;
                const drawable = this._shipDrawable(entry.ship, now);
                if (!drawable) continue;
                const { meta, pack } = entry;
                const payload = drawable.payload;
                payload.x = meta.x;
                payload.y = meta.y;
                payload.repoDockIndex = meta.repoDockIndex;
                payload.repoDockCount = meta.repoDockCount;
                payload.repoTotalDockCount = meta.repoTotalDockCount;
                payload.repoDockVisibleCount = pack.visibleCount || meta.repoDockVisibleCount;
                payload.squadKey = meta.squadKey;
                payload.branchConvoy = meta.branchConvoy || 0;
                payload.squadIndex = meta.squadIndex;
                payload.squadCount = meta.squadCount;
                payload.squadShipIndex = Number.isFinite(Number(pack.visualIndex))
                    ? Number(pack.visualIndex)
                    : meta.squadShipIndex;
                payload.squadShipCount = pack.visibleCount || meta.squadShipCount;
                payload.squadDensity = meta.squadDensity;
                payload.compactCommitLabel = meta.compactCommitLabel || pack.visualPackSize > 1;
                payload.showCommitLabel = pack.visualPackSize > 1 ? false : meta.showCommitLabel;
                payload.waitingZone = meta.waitingZone;
                payload.zoneSquadIndex = meta.zoneSquadIndex;
                payload.anchorageName = meta.anchorageName;
                payload.moorHeading = meta.moorHeading || '';
                payload.anchorageIndex = meta.anchorageIndex;
                payload.formationColumn = meta.column;
                payload.formationRow = meta.row;
                payload.visualPackSize = pack.visualPackSize;
                payload.visualPackStartIndex = pack.visualPackStartIndex;
                payload.visualPackEndIndex = pack.visualPackEndIndex;
                payload.visualPackHiddenCount = pack.visualPackHiddenCount;
                payload.buntingNext = buntingSpan(meta, entry.nextMeta)
                    ? { x: entry.nextMeta.x, y: entry.nextMeta.y }
                    : null;
                payload.untetheredFlag = meta.squadShipIndex === 0
                    && untetheredProjects.has(String(payload.project || 'unknown'));
                // A branch convoy flies no single branch's pennon.
                payload.pennonKind = payload.branchConvoy ? 'feature' : branchPennonKind(payload.branch, payload.worktree);
                payload.laneLead = meta.squadShipIndex === 0 && !payload.prShip && !payload.isInbound;
                payload.repoFleetLead = false;
                if (payload.laneLead) {
                    const lead = fleetLeads.get(entry.crateKey);
                    if (!lead || (lead.payload.pennonKind !== 'default' && payload.pennonKind === 'default')) {
                        fleetLeads.set(entry.crateKey, { payload, meta });
                    }
                    monogramRepos.set(entry.crateKey, { key: entry.crateKey, name: repoDisplayName(payload.project) });
                }
                drawable.sortY = payload.y + REPO_DOCK_SHIP_SORT_OFFSET;
                entry.drawable = drawable;
                packed.push(entry);
            }
        }
        const monograms = assignMonograms([...monogramRepos.values()]);
        lanes.clear();
        for (const entry of packed) {
            const { laneLead, branchConvoy } = entry.drawable.payload;
            if (laneLead) lanes.set(entry.crateKey, (lanes.get(entry.crateKey) || 0) + (branchConvoy || 1));
        }
        for (const [key, { payload }] of fleetLeads) payload.repoLaneCount = lanes.get(key) || 1;
        leads.clear();
        // z1 — the fleet lead's plate is the repo's whole cargo.
        const repoTotals = new Map();
        for (const row of pending || []) {
            const key = repoProfile(row.project).key;
            repoTotals.set(key, (repoTotals.get(key) || 0) + (Number(row.pendingCommits) || 0));
        }
        for (const [key, { payload, meta }] of fleetLeads) {
            payload.repoFleetLead = true;
            payload.monogram = monograms.get(key) || '';
            payload.repoTotal = repoTotals.get(key) || 0;
            leads.set(key, { x: meta.x, y: meta.y, id: payload.id });
        }

        for (const ship of this.getState().ships.values()) {
            if (ship.status === 'docked') continue;
            // Pack members sailing behind their titan lead never draw themselves.
            if (ship.visualPackLeadId && ship.visualPackLeadId !== ship.id) continue;
            active.push(ship);
        }
    }

    sampleFleet(now, { packed, active, departing, convoyGroups }, visible) {
        departing.length = 0;
        for (const ship of active) {
            this._observeSortieStart(ship);
            const drawable = this._shipDrawable(ship, now);
            if (!drawable) continue;
            this._settleShipMotion(drawable.payload, now);
            drawable.sortY = drawable.payload.y;
            departing.push(drawable);
        }

        visible.length = 0;
        for (const entry of packed) {
            const { drawable, meta, ship } = entry;
            const payload = drawable.payload;
            const held = this._dockTargets.get(ship.id) || meta;
            const pose = this._shipRenderPose.get(ship.id);
            payload.x = held.x;
            payload.y = held.y;
            payload.tailX = pose?.tailX ?? ship.tailX;
            payload.tailY = pose?.tailY ?? ship.tailY;
            payload.storageTransferProgress = null;
            payload.storageTransfer = false;
            const transfer = this._storageTransferPosition(ship.id, meta, now);
            if (transfer) {
                payload.x = transfer.x;
                payload.y = transfer.y;
                payload.tailX = transfer.tailX;
                payload.tailY = transfer.tailY;
                payload.storageTransferProgress = transfer.progress;
                payload.storageTransfer = transfer.progress < 1;
            }
            // A repo's git-status crate stands on the deck or quay beside its
            // fleet (_harborCrateDrawables), never stamped on a hull: on the
            // flotilla art it covered the sails and read out of scale.
            payload.harborCrate = null;
            this._settleShipMotion(payload, now);
            drawable.sortY = payload.y + REPO_DOCK_SHIP_SORT_OFFSET;
            visible.push(drawable);
        }
        this._observePackGhosts(visible, now);
        this.finishFrame(now);

        departing.sort((a, b) => ((a.payload.departStartedAt || 0) - (b.payload.departStartedAt || 0))
            || ((a.payload.departSquadIndex || 0) - (b.payload.departSquadIndex || 0))
            || ((a.payload.eventTime || 0) - (b.payload.eventTime || 0))
            || a.payload.id.localeCompare(b.payload.id));
        convoyGroups.clear();
        for (const drawable of departing) {
            const convoy = drawable.payload?.convoy;
            if (!convoy?.id || (drawable.payload?.pushStatus || '') !== 'success') continue;
            const list = convoyGroups.get(convoy.id) || [];
            list.push(drawable);
            convoyGroups.set(convoy.id, list);
        }
        for (const list of convoyGroups.values()) {
            if (list.length < RELEASE_CONVOY_MIN_SHIPS) continue;
            list.sort((a, b) => ((Number.isFinite(Number(a.payload.convoy?.index)) ? Number(a.payload.convoy.index) : 0)
                - (Number.isFinite(Number(b.payload.convoy?.index)) ? Number(b.payload.convoy.index) : 0))
                || ((a.payload.departStartedAt || 0) - (b.payload.departStartedAt || 0))
                || a.payload.id.localeCompare(b.payload.id));
            list.forEach((drawable, index) => {
                drawable.payload.convoy = {
                    ...drawable.payload.convoy,
                    visibleCount: list.length,
                    visibleIndex: index,
                };
                if (index === 0) drawable.payload.convoyLeader = true;
                const next = list[index + 1]?.payload;
                if (next) drawable.payload.convoyNext = { x: next.x, y: next.y };
            });
        }
        for (const drawable of departing) {
            visible.push(drawable);
        }
    }
}
