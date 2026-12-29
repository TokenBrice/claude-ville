// Harbor water geometry and dock layout: anchorages, berths, route bands,
// titan packing and squad formations. Pure: no canvas, no sprites, no colour
// registry, so the state model and node tests can lay out a harbor without
// the art graph. HarborState.js owns the semantic state; HarborTraffic.js
// draws what this module places.
import { clampBetween as clamp, hash31 } from '../../domain/utils/ColorMath.js';
import { MAP_SIZE } from '../../config/constants.js';
import { BUILDING_DEFS } from '../../config/buildings.js';
import { DISTRICT_PROPS, OFFSHORE_SCENERY, QUOTA_TERRACE_CENTER, WATCHTOWER_BEACON_BUOY_TILES, WORLD_TREE } from '../../config/scenery.js';
import { projectNameFromPath } from '../shared/GitEventIdentity.js';
import { TILE_HALF_HEIGHT, TILE_HALF_WIDTH, tileToWorld, tileWorldX, tileWorldY, worldToTile } from './Projection.js';

// Hull tiers as layout data. Each tier's footprint (in wake-scale units)
// fixes its formation spacing and collision radius, so re-authoring hull
// art (HarborTraffic's HARBOR_SHIP_CLASSES) cannot reshuffle formations.
// `screenWidth` is the hull strip's frame width (world px), which keeps a
// moored hull's body off the Harbor's piers on screen; update it with the
// art.
// Commit tiers are chosen by fleet or pack size, stack tiers by the exact
// count of a titan pack.
export const HARBOR_SHIP_TIERS = Object.freeze([
    Object.freeze({ key: 'flagship', minCommits: 10, footprint: 2.38, screenWidth: 97 }),
    Object.freeze({ key: 'dreadnought', minCommits: 8, footprint: 2.12, screenWidth: 82 }),
    Object.freeze({ key: 'galleon', minCommits: 6, footprint: 1.86, screenWidth: 76 }),
    Object.freeze({ key: 'brigantine', minCommits: 4, footprint: 1.56, screenWidth: 66 }),
    Object.freeze({ key: 'sloop', minCommits: 3, footprint: 1.32, screenWidth: 46 }),
    Object.freeze({ key: 'cutter', minCommits: 2, footprint: 1.15, screenWidth: 42 }),
    Object.freeze({ key: 'skiff', minCommits: 1, footprint: 0.88, screenWidth: 29 }),
]);
export const HARBOR_STACK_TIERS = Object.freeze([
    Object.freeze({ key: 'stack50', minCommits: 50, footprint: 2.80, screenWidth: 197 }),
    Object.freeze({ key: 'stack40', minCommits: 40, footprint: 2.60, screenWidth: 157 }),
    Object.freeze({ key: 'stack30', minCommits: 30, footprint: 2.38, screenWidth: 151 }),
    Object.freeze({ key: 'stack20', minCommits: 20, footprint: 2.12, screenWidth: 122 }),
    Object.freeze({ key: 'stack10', minCommits: 10, footprint: 1.72, screenWidth: 108 }),
    Object.freeze({ key: 'stack5', minCommits: 1, footprint: 1.30, screenWidth: 75 }),
]);
// The release sloop and inbound cutters always wear one fixed tier.
const RELEASE_SAIL_TIER = HARBOR_SHIP_TIERS.find(tier => tier.key === 'sloop');
const INBOUND_TIER = HARBOR_SHIP_TIERS.find(tier => tier.key === 'cutter');

// Phase 3.1 — a hull under way for a push (departing, or out and home on a
// rejected or cancelled one) sails as the tier it wore at the dock
// (`departTierKey`, frozen by the reducer at cast-off), whatever its place
// in the whole push; its badge carries its exact departing count.
const FROZEN_TIER_STATUSES = new Set(['departing', 'rejecting', 'cancelling']);
export function harborTierByKey(key) {
    return HARBOR_SHIP_TIERS.find(tier => tier.key === key) || HARBOR_STACK_TIERS.find(tier => tier.key === key) || null;
}

// The tier a ship sails as: a true visual pack (one drawable standing in for
// hidden ships) takes the stack tier for its exact count; anything else the
// commit tier for its fleet or pack size.
export function harborShipTier(ship = {}) {
    if (ship.releaseSail) return { ...RELEASE_SAIL_TIER, packSize: 1, stack: false };
    if (ship.isInbound) return { ...INBOUND_TIER, packSize: 1, stack: false };
    if (ship.departTierKey && FROZEN_TIER_STATUSES.has(ship.status)) {
        const frozen = harborTierByKey(ship.departTierKey);
        if (frozen) {
            const count = Math.max(1, Math.min(MAX_HARBOR_SHIP_PACK_SIZE, Math.round(Number(ship.departCargoCount ?? ship.visualPackSize) || 1)));
            return { ...frozen, packSize: count, stack: HARBOR_STACK_TIERS.includes(frozen) };
        }
    }
    const packSize = harborShipPackSize(ship);
    if (Number(ship.visualPackSize) > 1) {
        const count = Math.max(1, Math.min(MAX_HARBOR_SHIP_PACK_SIZE, Math.round(Number(packSize) || 1)));
        const stack = HARBOR_STACK_TIERS.find(tier => count >= tier.minCommits);
        return { ...stack, packSize: count, stack: true };
    }
    const tier = HARBOR_SHIP_TIERS.find(item => packSize >= item.minCommits)
        || HARBOR_SHIP_TIERS[HARBOR_SHIP_TIERS.length - 1];
    return { ...tier, packSize, stack: false };
}

export function harborShipFootprint(ship = {}) {
    return harborShipTier(ship).footprint;
}

export const MAX_SHIPS_PER_SQUAD_ANCHORAGE = 3;
export const MAX_HARBOR_SHIP_PACK_SIZE = 50;

// Titan tiers — a repo/branch fleet of HARBOR_TITAN_MIN_COMMITS or more docked
// commits stops sailing as one ship per commit and consolidates into
// ceil(n / 50) balanced stack ships (5/10/20/30/40/50-class hulls, exact count
// on the badge). Smaller fleets keep the lead-hull + skiffs look.
export const HARBOR_TITAN_MIN_COMMITS = 5;

export const HARBOR_SQUAD_REUSE_OFFSETS = Object.freeze([
    { tileX: 0.70, tileY: 0.48 },
    { tileX: -0.56, tileY: 0.56 },
    { tileX: 0.82, tileY: -0.34 },
    { tileX: -0.64, tileY: -0.42 },
]);

export const HARBOR_SQUAD_ANCHORAGES = Object.freeze([
    { name: 'Inner West Basin', zone: 'inner-harbor', tileX: 32.60, tileY: 22.75, columns: 2, columnDx: 1.16, columnDy: 0.08, rowDx: -0.54, rowDy: 1.02 },
    { name: 'Inner Quay Basin', zone: 'inner-harbor', tileX: 35.15, tileY: 22.55, columns: 2, columnDx: 1.12, columnDy: -0.12, rowDx: -0.40, rowDy: 1.04 },
    { name: 'Harbor Mouth', zone: 'inner-harbor', tileX: 37.15, tileY: 20.50, columns: 2, columnDx: 0.52, columnDy: -1.08, rowDx: 0.88, rowDy: 0.26 },
    { name: 'Beacon Reach', zone: 'inner-harbor', tileX: 37.55, tileY: 17.25, columns: 2, columnDx: -0.32, columnDy: -1.18, rowDx: 0.84, rowDy: 0.18 },
    // Phase 3.2 — each roadstead row steps a full cutter frame (42 x 49 px,
    // HARBOR_CUTTER_FRAME_PX) clear of the last on screen, and the four
    // lattices interleave without one frame touching another: the North
    // rows run out east, the East rows north-east up the open fairway, the
    // South rows level east, past the beacon buoy, and the Outer Fairway
    // rows south-west down the shore. Phase 3 fix (Astra #9) — every row
    // step also clears the anchor swing and pixel rounding of both cutters
    // (HARBOR_MOORING_PAD_PX each side), so neighbouring rows never touch
    // under opposing maximum swing.
    { name: 'North Roadstead', zone: 'outer-roadstead', tileX: 38.05, tileY: 13.15, columns: 2, columnDx: -0.34, columnDy: -1.26, rowDx: 1.65, rowDy: 0.10 },
    { name: 'East Roadstead', zone: 'outer-roadstead', tileX: 38.75, tileY: 16.15, columns: 2, columnDx: 0.86, columnDy: -0.70, rowDx: 1.15, rowDy: -0.40 },
    { name: 'South Roadstead', zone: 'outer-roadstead', tileX: 38.90, tileY: 21.20, columns: 2, columnDx: 1.04, columnDy: 0.08, rowDx: 0.85, rowDy: -0.70 },
    { name: 'Outer Fairway', zone: 'outer-roadstead', tileX: 38.25, tileY: 24.05, columns: 2, columnDx: 1.06, columnDy: 0.20, rowDx: -0.42, rowDy: 1.12 },
]);
export const INNER_QUAY_BASIN_TILE = Object.freeze({
    tileX: HARBOR_SQUAD_ANCHORAGES[1].tileX,
    tileY: HARBOR_SQUAD_ANCHORAGES[1].tileY,
});

export const COMMIT_LAGOON_SQUAD_ANCHORAGES = Object.freeze([
    { name: 'Commit Lagoon West', zone: 'commit-lagoon', tileX: 7.75, tileY: 8.55, columns: 2, columnDx: 0.96, columnDy: -0.22, rowDx: 0.36, rowDy: 0.82 },
    { name: 'Commit Lagoon Spring', zone: 'commit-lagoon', tileX: 12.30, tileY: 5.75, columns: 2, columnDx: 0.82, columnDy: 0.18, rowDx: 0.54, rowDy: 0.72 },
    { name: 'Commit Lagoon Center', zone: 'commit-lagoon', tileX: 14.20, tileY: 9.30, columns: 2, columnDx: 1.04, columnDy: -0.18, rowDx: 0.42, rowDy: 0.82 },
    { name: 'Commit Lagoon East', zone: 'commit-lagoon', tileX: 25.60, tileY: 3.90, columns: 2, columnDx: 0.82, columnDy: -0.24, rowDx: 0.46, rowDy: 0.78 },
]);

// Quay berths (pull-request cutters, legacy fallbacks): the pier channels.
export const BERTHS = [
    { tileX: 32.6, tileY: 19.85 },
    { tileX: 33.5, tileY: 19.85 },
    { tileX: 34.4, tileY: 19.85 },
    { tileX: 32.6, tileY: 17.6 },
    { tileX: 33.5, tileY: 17.6 },
    { tileX: 34.4, tileY: 17.6 },
    { tileX: 35.3, tileY: 19.85 },
    { tileX: 35.3, tileY: 17.6 },
    { tileX: 32.6, tileY: 21.95 },
    { tileX: 33.5, tileY: 21.95 },
    { tileX: 34.4, tileY: 21.95 },
    { tileX: 35.3, tileY: 21.95 },
];

export const QUAY_GROUPS = [
    { name: 'West Quay', berthIndexes: [0, 1, 2] },
    { name: 'Market Quay', berthIndexes: [3, 4, 5] },
    { name: 'Beacon Quay', berthIndexes: [6, 7, 8] },
    { name: 'Outer Quay', berthIndexes: [9, 10, 11] },
];

// Home Waters — persistent per-repo anchorages. Each active repo (a
// repo with a live agent, or with docked commit ships) claims a stable buoy +
// crest + tinted-water slot in the lagoon or along the east coast. The repo's
// docked commit ships form up beside their own buoy, so the water reads as a
// map of which projects are alive and how much each is holding. Slots are
// listed in fill order: two northern lagoon slots, then the coast.
// `leadDx/leadDy` offset the formation origin from the buoy; rows march along the
// shore so the buoy label stays in front of its fleet. Repos beyond the pool
// share an overflow chip and dock in the Commit Lagoon (no silent drop).
export const COAST_ANCHORAGE_SLOTS = Object.freeze([
    { ...COMMIT_LAGOON_SQUAD_ANCHORAGES[0], tileY: 9.65, leadDy: -1.1 },
    { ...COMMIT_LAGOON_SQUAD_ANCHORAGES[1], tileY: 6.85, leadDy: -1.1 },
    { name: 'Pharos Reach', tileX: 33.0, tileY: 10.2, columns: 2, columnDx: 1.15, columnDy: 0, rowDx: 0, rowDy: -1.05, leadDx: 0, leadDy: -1.15 },
    { name: 'Southern Strand', tileX: 35.8, tileY: 28.6, columns: 2, columnDx: 1.15, columnDy: 0, rowDx: 0, rowDy: -1.05, leadDx: 0, leadDy: -1.15 },
    { name: 'North Shoal', tileX: 35.4, tileY: 7.4, columns: 2, columnDx: 0, columnDy: 1.15, rowDx: -1.05, rowDy: 0, leadDx: -1.15, leadDy: 0 },
    { name: 'Reed Point', tileX: 33.6, tileY: 31.4, columns: 2, columnDx: 1.15, columnDy: 0, rowDx: 0, rowDy: -1.05, leadDx: 0, leadDy: -1.15 },
    { name: 'Far North Sea', tileX: 32.8, tileY: 4.6, columns: 2, columnDx: 0, columnDy: 1.15, rowDx: -1.05, rowDy: 0, leadDx: -1.15, leadDy: 0 },
    { name: 'Wall Tower Bank', tileX: 35.8, tileY: 34.2, columns: 2, columnDx: 1.15, columnDy: 0, rowDx: 0, rowDy: -1.05, leadDx: 0, leadDy: -1.15 },
    { name: 'Pharos Bank', tileX: 32.0, tileY: 13.4, columns: 2, columnDx: 1.15, columnDy: 0, rowDx: 0, rowDy: -1.05, leadDx: 0, leadDy: -1.15 },
    { name: 'Strand Shallows', tileX: 32.2, tileY: 28.2, columns: 2, columnDx: 1.15, columnDy: 0, rowDx: 0, rowDy: -1.05, leadDx: 0, leadDy: -1.15 },
    // D2 — the Harbor's pier berths (Track C's quay, 5.A): the water
    // channels between and beside its three piers. A fleet moors in line
    // astern, lead at the inner end clear of the quay, bow in (NW), squad
    // toward the pier heads and, past them, on out along the same line;
    // branch squads queue down it too. Its marker (`markerTile`) is a post on
    // the pier deck beside the channel, not a buoy on open water.
    { name: 'North Pier Berth', zone: 'coast', pier: true, tileX: 36.2, tileY: 17.6, columns: 1, columnDx: 0, columnDy: 0, rowDx: 1.0, rowDy: 0, leadDx: -3.0, leadDy: 0, moorHeading: 'nw', markerTileX: 35.4, markerTileY: 18.5 },
    { name: 'Middle Pier Berth', zone: 'coast', pier: true, tileX: 36.2, tileY: 19.85, columns: 1, columnDx: 0, columnDy: 0, rowDx: 1.0, rowDy: 0, leadDx: -3.0, leadDy: 0, moorHeading: 'nw', markerTileX: 34.9, markerTileY: 20.6 },
    { name: 'Pharos Pier Berth', zone: 'coast', pier: true, tileX: 36.2, tileY: 15.2, columns: 1, columnDx: 0, columnDy: 0, rowDx: 1.0, rowDy: 0, leadDx: -3.0, leadDy: 0, moorHeading: 'nw', markerTileX: 35.4, markerTileY: 16.1 },
    { name: 'Quay Pier Berth', zone: 'coast', pier: true, tileX: 36.2, tileY: 22.1, columns: 1, columnDx: 0, columnDy: 0, rowDx: 1.0, rowDy: 0, leadDx: -3.0, leadDy: 0, moorHeading: 'nw', markerTileX: 33.2, markerTileY: 21.2 },
]);

// Bumped when the claim order changes; HarborState re-claims a state laid
// out under an older order (2 = D2, the pier berths first).
export const HARBOR_ANCHORAGE_VERSION = 2;

// D2 — the order fleets claim anchorages (indexes into
// COAST_ANCHORAGE_SLOTS, which keep their order for the repo stones):
// the four pier berths, then the lagoon and the coast take the overflow.
export const HARBOR_SLOT_FILL_ORDER = Object.freeze([10, 11, 12, 13, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

// The Harbor's pier decks (Track C, 5.A): water obstacles in the field,
// tile rectangles (centreline ± 0.35 over each pier's span).
export const HARBOR_PIER_DECKS = Object.freeze([
    // The quay platform's water front (the house footprint is land already).
    Object.freeze({ name: 'Quay', x0: 28.0, x1: 32.0, y0: 16.6, y1: 21.3 }),
    Object.freeze({ name: 'North', x0: 31.5, x1: 35.8, y0: 16.05, y1: 16.75 }),
    Object.freeze({ name: 'Middle', x0: 32.0, x1: 35.8, y0: 18.45, y1: 19.15 }),
    Object.freeze({ name: 'South', x0: 32.0, x1: 35.3, y0: 20.55, y1: 21.25 }),
]);

// Phase 1.1 — the offshore obstacle field. Every solid thing standing in
// open sea that the water mask reads as water: a hull never sails through it.
// Each prop is the union of two envelopes, and the lane graph, berth
// searches and taut shortcuts all keep their clearance from it exactly as
// they do from land:
//   - its foot on the water: a tile rectangle in the HN-2 pattern (the
//     prop's centre ± its half-extent in tiles) for the rocks — the sea
//     stacks ±1.0 t, the reef wreck ±1.4 t, the beacon rock ±1.2 t — and a
//     world-space oval round the drawn sprite for the wide, flat far shores;
//   - Phase 1 fix — its drawn sprite: the opaque texels of its PNG, which
//     rise up the screen far past its foot. Hulls draw over the offshore
//     scenery, so a centreline crossing those texels would sail a hull
//     across the rock. HARBOR_OFFSHORE_SPRITE_BANDS is each sprite's opaque
//     profile in 16-row bands (world px from its anchor, a texel of margin,
//     placed as OffshoreScenery places it); the PNG alpha masks are checked
//     against it in harbor-water-bounds.test.mjs.
const OFFSHORE_RECT_HALF_TILES = Object.freeze({
    'prop.seaStack.a': 1.0,
    'prop.seaStack.b': 1.0,
    'prop.seaStack.c': 1.0,
    'prop.reefWreck': 1.4,
    'prop.beaconRock': 1.2,
});
// The far shores' sprite sizes (manifest.yaml: width × height, anchored on
// the bottom centre).
const FAR_SHORE_SPRITE_PX = Object.freeze({
    'prop.farShore.a': Object.freeze({ width: 248, height: 44 }),
    'prop.farShore.b': Object.freeze({ width: 126, height: 31 }),
});
// [x0, x1, y0, y1] world px relative to the sprite's anchor (opaque texel
// bounds of each 16-row band of the checked-in PNG).
export const HARBOR_OFFSHORE_SPRITE_BANDS = Object.freeze({
    'prop.seaStack.a': [[-23, 19, -124, -108], [-23, 22, -108, -92], [-23, 22, -92, -76], [-24, 26, -76, -60], [-25, 26, -60, -44], [-26, 26, -44, -28], [-29, 30, -28, -12], [-32, 33, -12, 2]],
    'prop.seaStack.b': [[-28, 7, -100, -84], [-28, 18, -84, -68], [-27, 21, -68, -52], [-26, 20, -52, -36], [-24, 19, -36, -20], [-23, 23, -20, -4], [-26, 28, -4, 2]],
    'prop.seaStack.c': [[-7, 16, -61, -45], [-10, 17, -45, -29], [-20, 22, -29, -13], [-25, 26, -13, 2]],
    'prop.reefWreck': [[37, 45, -88, -72], [5, 45, -72, -56], [-38, 45, -56, -40], [-40, 44, -40, -24], [-53, 39, -24, -8], [-54, 55, -8, 2]],
    'prop.beaconRock': [[-11, 14, -113, -97], [-21, 26, -97, -81], [-23, 33, -81, -65], [-26, 35, -65, -49], [-35, 39, -49, -33], [-44, 44, -33, -17], [-44, 44, -17, -1], [-7, 22, -1, 2]],
    'prop.farShore.a': [[-77, -30, -43, -27], [-80, 60, -27, -11], [-124, 124, -11, 1]],
    'prop.farShore.b': [[-25, 3, -30, -14], [-63, 63, -14, 1]],
    'prop.quotaTerraceApron': [[-48, 29, -38, -30], [-76, 61, -30, -14], [-82, 76, -14, 2], [-100, 96, 2, 18], [-120, 114, 18, 34], [-121, 112, 34, 50], [-116, 135, 50, 66], [-106, 136, 66, 82], [-102, 113, 82, 98], [-40, 114, 98, 113]],
});
const OFFSHORE_SPRITE_MARGIN_PX = 1;
// The world-space rects of a prop's drawn sprite (OffshoreScenery places the
// anchor on the rounded world point of its tile).
export function offshoreSpriteRects(prop) {
    const bands = HARBOR_OFFSHORE_SPRITE_BANDS[prop?.id];
    if (!bands) return [];
    const base = tileToWorld(prop.tileX, prop.tileY);
    const ax = Math.round(base.x);
    const ay = Math.round(base.y);
    const m = OFFSHORE_SPRITE_MARGIN_PX;
    return bands.map(([x0, x1, y0, y1]) => Object.freeze({ x0: ax + x0 - m, x1: ax + x1 + m, y0: ay + y0 - m, y1: ay + y1 + m }));
}
export const HARBOR_OFFSHORE_OBSTACLES = Object.freeze(
    OFFSHORE_SCENERY
        .map((prop) => {
            const key = prop.key || prop.id;
            const spriteRects = Object.freeze(offshoreSpriteRects(prop));
            const half = OFFSHORE_RECT_HALF_TILES[prop.id];
            if (half) {
                return Object.freeze({
                    id: prop.id,
                    key,
                    shape: 'rect',
                    x0: prop.tileX - half,
                    x1: prop.tileX + half,
                    y0: prop.tileY - half,
                    y1: prop.tileY + half,
                    spriteRects,
                });
            }
            const sprite = FAR_SHORE_SPRITE_PX[prop.id];
            if (!sprite) return null;
            const base = tileToWorld(prop.tileX, prop.tileY);
            return Object.freeze({
                id: prop.id,
                key,
                shape: 'oval',
                centerX: base.x,
                centerY: base.y - sprite.height / 2,
                radiusX: sprite.width / 2 + 1,
                radiusY: sprite.height / 2 + 1,
                spriteRects,
            });
        })
        .filter(Boolean),
);
// The sea stacks alone (kept for callers of the HN-2 name).
export const HARBOR_SEA_STACK_OBSTACLES = Object.freeze(
    HARBOR_OFFSHORE_OBSTACLES.filter(obstacle => obstacle.id.startsWith('prop.seaStack.')),
);

// The Runic Tide-Terrace's tide-island, standing in open sea north of the
// lagoon (QUOTA_TERRACE_CENTER): its conservative world-space oval (centre
// 36 px below the terrace centre, every opaque apron texel inside it). The
// water field reads it as land, so no lane, shortcut or mooring reaches it.
const TERRACE_CENTER_WORLD = tileToWorld(QUOTA_TERRACE_CENTER.tileX, QUOTA_TERRACE_CENTER.tileY);
export const RUNIC_TIDE_TERRACE_OVAL = Object.freeze({
    centerX: TERRACE_CENTER_WORLD.x,
    centerY: TERRACE_CENTER_WORLD.y + 36,
    radiusX: 162,
    radiusY: 99,
});
// Phase 1 fix — the apron's drawn texels, a few of which (its south-east
// rocks) stand just past that oval: the field reads both as land.
export const RUNIC_TIDE_TERRACE_SPRITE_RECTS = Object.freeze(offshoreSpriteRects({
    id: 'prop.quotaTerraceApron',
    tileX: QUOTA_TERRACE_CENTER.tileX,
    tileY: QUOTA_TERRACE_CENTER.tileY,
}));

// Every beacon buoy afloat in the hulls' water: the four `prop.harborBeaconBuoy`
// placements (Phase 0.6 positions), the watchtower's pair and the lagoon
// channel buoy HarborTraffic draws at the Commit Lagoon → Harbor seam. One
// shared table, so the renderer draws the channel buoy where the field
// keeps hulls off it.
export const HARBOR_LAGOON_CHANNEL_BUOY_TILE = Object.freeze({ tileX: 26.0, tileY: 6.0 });
export const HARBOR_BUOY_RADIUS_TILES = 0.55;
export const HARBOR_BEACON_BUOY_TILES = Object.freeze([
    ...DISTRICT_PROPS
        .filter(prop => prop.id === 'prop.harborBeaconBuoy')
        .map(prop => Object.freeze({ id: prop.id, tileX: prop.tileX, tileY: prop.tileY })),
    ...WATCHTOWER_BEACON_BUOY_TILES.map(tile => Object.freeze({ id: 'watchtower.beaconBuoy', tileX: tile.tileX, tileY: tile.tileY })),
    Object.freeze({ id: 'lagoon.channelBuoy', ...HARBOR_LAGOON_CHANNEL_BUOY_TILE }),
]);
// Circular water obstacles, a buoy's real size.
export const HARBOR_BUOY_OBSTACLES = Object.freeze(HARBOR_BEACON_BUOY_TILES.map(buoy => Object.freeze({
    id: buoy.id,
    shape: 'circle',
    tileX: buoy.tileX,
    tileY: buoy.tileY,
    radius: HARBOR_BUOY_RADIUS_TILES,
})));

// The solid offshore prop a roadstead mooring must keep clear of beyond the
// water field's lane clearance: the tall beacon rock east of the fairway,
// which the overflow rows reach. Rects a tile past each prop's centre;
// the roadstead allocator checks every slot. (Phase 1.1 — the buoys left
// this list: their oversized 4.4 × 4.4 t blocks gave way to the field's
// 0.55 t circles, which the allocator checks separately.)
const ROADSTEAD_PROP_OBSTACLE_IDS = new Set(['prop.beaconRock']);
export const HARBOR_ROADSTEAD_PROP_OBSTACLES = Object.freeze(
    OFFSHORE_SCENERY
        .filter(prop => ROADSTEAD_PROP_OBSTACLE_IDS.has(prop.id))
        .map(prop => Object.freeze({
            id: prop.id,
            x0: prop.tileX - 1,
            x1: prop.tileX + 1,
            y0: prop.tileY - 1,
            y1: prop.tileY + 1,
        })),
);
// Ground distance (tiles) a moored hull keeps from those rects: the inbound
// cutter's half strip in the worst screen direction plus the tall rock's art
// past the one-tile rect, so no drawn hull touches the drawn prop.
export const HARBOR_ROADSTEAD_PROP_CLEARANCE = 1.2;

// The roadstead mooring a fetch or open-PR cutter planned before it bound
// its own `inboundRoadsteadTile` falls back to (reducer and renderer alike).
export const HARBOR_ROADSTEAD_FALLBACK_TILE = Object.freeze({ tileX: 38.05, tileY: 13.15 });

export const COAST_ANCHORAGE_ZONE = 'coast';

// ─── Lane graph (Phase 3.3) ──────────────────────────────────────────────────
//
// Channel-centre waypoints; the field links every pair it can sail between
// (HARBOR_LANE_CLEARANCE, or a pinch node's own clearance at its end). Routes
// run Dijkstra from any slot to any slot or horizon exit, are pulled taut
// where the water is open, and are smoothed with a centripetal Catmull-Rom
// spline checked against the field.
export const HARBOR_LANE_NODES = Object.freeze([
    { id: 'lagoon.west', tileX: 6.8, tileY: 7.9 },
    { id: 'lagoon.basin', tileX: 10.4, tileY: 8.6 },
    { id: 'lagoon.spring', tileX: 11.6, tileY: 5.4 },
    { id: 'lagoon.spit', tileX: 14.6, tileY: 9.4 },
    { id: 'lagoon.center', tileX: 17.6, tileY: 10.6 },
    { id: 'lagoon.channel-west', tileX: 20.4, tileY: 10.4 },
    // The south channel's pinch between the islet and the Tavern shore
    // (about 0.95 tile wide): nodes ride its clearance ridge.
    { id: 'lagoon.pinch-west', tileX: 21.2, tileY: 10.1 },
    { id: 'lagoon.pinch', tileX: 21.85, tileY: 9.55 },
    { id: 'lagoon.pinch-east', tileX: 22.6, tileY: 9.3 },
    { id: 'lagoon.channel-east', tileX: 23.4, tileY: 9.0 },
    { id: 'lagoon.islet-east', tileX: 24.9, tileY: 6.6 },
    { id: 'lagoon.east', tileX: 25.2, tileY: 3.2 },
    { id: 'sea.north', tileX: 29.5, tileY: 3.0 },
    { id: 'sea.north-east', tileX: 35.5, tileY: 5.0 },
    // HN-2 — open water east of the sea stacks: the waypoint that bends the
    // east channel round the rocks to the east horizon exit.
    { id: 'sea.stack-east', tileX: 44.5, tileY: 2.0 },
    { id: 'roadstead.far-north', tileX: 38.2, tileY: 8.5 },
    { id: 'roadstead.north', tileX: 37.6, tileY: 12.4 },
    { id: 'coast.pharos', tileX: 32.8, tileY: 11.0 },
    { id: 'coast.pharos-bank', tileX: 31.6, tileY: 14.6 },
    { id: 'roadstead.east', tileX: 38.4, tileY: 16.2 },
    { id: 'harbor.mouth', tileX: 37.6, tileY: 19.4 },
    { id: 'harbor.pier-north', tileX: 36.6, tileY: 17.6 },
    { id: 'harbor.pier-middle', tileX: 36.4, tileY: 19.85 },
    { id: 'harbor.pier-pharos', tileX: 36.6, tileY: 15.2 },
    { id: 'harbor.inner', tileX: 36.3, tileY: 21.9 },
    { id: 'harbor.west', tileX: 31.4, tileY: 22.6 },
    { id: 'strait.mouth', tileX: 30.0, tileY: 24.2 },
    { id: 'coast.south', tileX: 37.8, tileY: 24.0 },
    { id: 'coast.strand', tileX: 34.6, tileY: 26.8 },
    { id: 'coast.south-sea', tileX: 38.0, tileY: 29.5 },
    { id: 'coast.reed', tileX: 34.8, tileY: 30.8 },
    { id: 'coast.wall', tileX: 36.4, tileY: 35.0 },
    // Phase 1.2 — the open-sea corridors (HARBOR_OPEN_SEA_CORRIDORS): every
    // node past the roadsteads, each consecutive pair one graph leg under
    // LANE_MAX_LEG, bending round the reef wreck and the beacon rock and
    // standing far off the Runic Tide-Terrace. The last node of each is its
    // exit, out in open sea past the map's edge.
    { id: 'corridor.east-roadstead', tileX: 39.0, tileY: 14.5 },
    { id: 'roadstead.east-far', tileX: 46.0, tileY: 15.0 },
    { id: 'sea.east-far', tileX: 52.0, tileY: 9.0 },
    { id: 'open-sea.east', tileX: 58.0, tileY: 3.0 },
    { id: 'roadstead.north-east', tileX: 39.6, tileY: 8.4 },
    { id: 'sea.north-east-far', tileX: 47.25, tileY: -4.0 },
    { id: 'open-sea.ne', tileX: 50.0, tileY: -10.0 },
    { id: 'sea.south-far', tileX: 48.0, tileY: 24.5 },
    { id: 'sea.south-east-far', tileX: 51.0, tileY: 20.25 },
    { id: 'open-sea.se', tileX: 56.0, tileY: 16.0 },
    { id: 'sea.north-clear', tileX: 30.5, tileY: -6.5 },
    { id: 'sea.north-far', tileX: 38.75, tileY: -8.75 },
    { id: 'open-sea.lagoon-ne', tileX: 44.0, tileY: -12.0 },
]);

// Departure route families. A push picks one by hash (the reducer's
// `departRouteIndex`); each family stands out to sea through its own horizon
// exit (HARBOR_SEA_EXITS), and the lane graph finds the water between. The
// names stay the route-graph ids the panels show.
export const LOCAL_WATER_ROUTE_BANDS = Object.freeze([
    Object.freeze({ name: 'inner-channel', exitIndex: 0 }),
    Object.freeze({ name: 'outer-channel', exitIndex: 1 }),
    Object.freeze({ name: 'beacon-channel', exitIndex: 2 }),
]);

export const COMMIT_LAGOON_ROUTE_BANDS = Object.freeze([
    Object.freeze({ name: 'lagoon-east-channel', exitIndex: 1 }),
    Object.freeze({ name: 'lagoon-spring-channel', exitIndex: 0 }),
    Object.freeze({ name: 'tavern-backwater', exitIndex: 2 }),
]);

export const DEPARTURE_EDGE_Y = 2.8;
export const HARBOR_ROUTE_GRAPH_VERSION = 1;

// Phase 4.2 — the route graph's waypoints are semantic descriptors; each
// one that names a place on the water takes its tile from that place's one
// source (`at`): a lane node (HARBOR_LANE_NODES), a roadstead anchorage
// (HARBOR_SQUAD_ANCHORAGES) or the lagoon channel buoy. The berths and the
// departure edge stay semantic endpoints (`sea.exit` keeps only its edge
// row). Panels and snapshots read these tiles, so they can never drift from
// the water the hulls actually sail.
const ROUTE_WAYPOINT_SOURCES = Object.freeze([
    { id: 'berth.quay', name: 'Repo Berth', zone: 'berth' },
    { id: 'berth.pull', name: 'Pull Berth', zone: 'berth' },
    { id: 'harbor.inner-basin', name: 'Inner Basin', zone: 'harbor', at: { laneNode: 'harbor.inner' } },
    { id: 'harbor.mouth', name: 'Harbor Mouth', zone: 'harbor', at: { laneNode: 'harbor.mouth' } },
    { id: 'roadstead.north', name: 'North Roadstead', zone: 'roadstead', at: { laneNode: 'roadstead.north' } },
    { id: 'roadstead.east', name: 'East Roadstead', zone: 'roadstead', at: { laneNode: 'roadstead.east' } },
    { id: 'roadstead.south', name: 'South Roadstead', zone: 'roadstead', at: { anchorage: 'South Roadstead' } },
    { id: 'roadstead.outer', name: 'Outer Fairway', zone: 'roadstead', at: { anchorage: 'Outer Fairway' } },
    { id: 'sea.exit', name: 'Departure Edge', zone: 'sea', tileY: DEPARTURE_EDGE_Y },
    { id: 'lagoon.west', name: 'Commit Lagoon West', zone: 'commit-lagoon', at: { laneNode: 'lagoon.west' } },
    { id: 'lagoon.spring', name: 'Commit Lagoon Spring', zone: 'commit-lagoon', at: { laneNode: 'lagoon.spring' } },
    { id: 'lagoon.center', name: 'Commit Lagoon Center', zone: 'commit-lagoon', at: { laneNode: 'lagoon.center' } },
    { id: 'lagoon.south-channel', name: 'Islet South Channel', zone: 'commit-lagoon', at: { laneNode: 'lagoon.pinch' } },
    { id: 'lagoon.east', name: 'Commit Lagoon East', zone: 'commit-lagoon', at: { laneNode: 'lagoon.east' } },
    { id: 'lagoon.channel-buoy', name: 'Lagoon Channel Buoy', zone: 'commit-lagoon', at: { buoy: 'lagoon.channelBuoy' } },
]);

function routeWaypointTile(at) {
    if (!at) return null;
    const source = at.laneNode
        ? HARBOR_LANE_NODES.find(node => node.id === at.laneNode)
        : at.anchorage
            ? HARBOR_SQUAD_ANCHORAGES.find(anchorage => anchorage.name === at.anchorage)
            : HARBOR_BEACON_BUOY_TILES.find(buoy => buoy.id === at.buoy);
    if (!source) throw new Error(`HarborLayout: route waypoint source ${JSON.stringify(at)} is missing`);
    return { tileX: source.tileX, tileY: source.tileY };
}

export const HARBOR_ROUTE_WAYPOINTS = Object.freeze(Object.fromEntries(ROUTE_WAYPOINT_SOURCES.map(({ at, ...waypoint }) => [
    waypoint.id,
    Object.freeze({ ...waypoint, ...(at ? { source: Object.freeze({ ...at }) } : null), ...routeWaypointTile(at) }),
])));

export const HARBOR_ROUTE_GRAPH = Object.freeze({
    version: HARBOR_ROUTE_GRAPH_VERSION,
    routes: Object.freeze({
        'outbound.inner-channel': {
            id: 'outbound.inner-channel',
            name: 'Inner Channel',
            kind: 'outbound',
            zone: 'harbor',
            bandName: 'inner-channel',
            waypoints: ['berth.quay', 'harbor.inner-basin', 'harbor.mouth', 'roadstead.north', 'sea.exit'],
        },
        'outbound.outer-channel': {
            id: 'outbound.outer-channel',
            name: 'Outer Channel',
            kind: 'outbound',
            zone: 'harbor',
            bandName: 'outer-channel',
            waypoints: ['berth.quay', 'harbor.mouth', 'roadstead.east', 'roadstead.north', 'sea.exit'],
        },
        'outbound.beacon-channel': {
            id: 'outbound.beacon-channel',
            name: 'Beacon Channel',
            kind: 'outbound',
            zone: 'harbor',
            bandName: 'beacon-channel',
            waypoints: ['berth.quay', 'harbor.mouth', 'roadstead.south', 'roadstead.outer', 'sea.exit'],
        },
        'lagoon.lagoon-east-channel': {
            id: 'lagoon.lagoon-east-channel',
            name: 'Lagoon East Channel',
            kind: 'lagoon',
            zone: 'commit-lagoon',
            bandName: 'lagoon-east-channel',
            waypoints: ['lagoon.center', 'lagoon.south-channel', 'lagoon.channel-buoy', 'lagoon.east', 'roadstead.north', 'sea.exit'],
        },
        'lagoon.lagoon-spring-channel': {
            id: 'lagoon.lagoon-spring-channel',
            name: 'Lagoon Spring Channel',
            kind: 'lagoon',
            zone: 'commit-lagoon',
            bandName: 'lagoon-spring-channel',
            waypoints: ['lagoon.spring', 'lagoon.south-channel', 'lagoon.channel-buoy', 'roadstead.north', 'sea.exit'],
        },
        'lagoon.tavern-backwater': {
            id: 'lagoon.tavern-backwater',
            name: 'Tavern Backwater',
            kind: 'lagoon',
            zone: 'commit-lagoon',
            bandName: 'tavern-backwater',
            waypoints: ['lagoon.center', 'lagoon.south-channel', 'lagoon.channel-buoy', 'roadstead.outer', 'sea.exit'],
        },
        'inbound.pull': {
            id: 'inbound.pull',
            name: 'Inbound Pull Approach',
            kind: 'inbound',
            zone: 'berth',
            waypoints: ['sea.exit', 'roadstead.north', 'harbor.mouth', 'berth.pull'],
        },
        'inbound.fetch-roadstead': {
            id: 'inbound.fetch-roadstead',
            name: 'Inbound Fetch Roadstead',
            kind: 'roadstead',
            zone: 'roadstead',
            waypoints: ['sea.exit', 'roadstead.north', 'roadstead.outer'],
        },
        'berth.assignment': {
            id: 'berth.assignment',
            name: 'Berth Assignment',
            kind: 'berth',
            zone: 'berth',
            waypoints: ['berth.quay'],
        },
        'storage.lagoon-transfer': {
            id: 'storage.lagoon-transfer',
            name: 'Lagoon Storage Transfer',
            kind: 'lagoon-transfer',
            zone: 'commit-lagoon',
            waypoints: ['harbor.inner-basin', 'lagoon.channel-buoy', 'lagoon.south-channel', 'lagoon.center'],
        },
    }),
});

export function toWorld(tileX, tileY) {
    return tileToWorld(tileX, tileY);
}

export function toTile(x, y) {
    return worldToTile(x, y);
}

export { clamp, hash31 as stableHash };

export function repoAnchorageKey(project) {
    return String(project || 'unknown');
}

export function repoAnchorageSlot(state, project) {
    const slot = state?.repoAnchorages?.get?.(repoAnchorageKey(project));
    return Number.isInteger(slot) ? slot : null;
}

// Dock order: failed first, then oldest first, so a new commit joins the
// tail of its fleet and never reshuffles the ships already moored (P-D2).
export function compareDockedShips(a, b) {
    const aFailed = a?.pushStatus === 'failed' ? 1 : 0;
    const bFailed = b?.pushStatus === 'failed' ? 1 : 0;
    return (bFailed - aFailed)
        || ((a?.eventTime || 0) - (b?.eventTime || 0))
        || String(a?.id || '').localeCompare(String(b?.id || ''));
}

export function dockSquadDensity(totalDocked, squadCount, shipCount) {
    return Math.max(
        Math.min(1, totalDocked / 14),
        Math.min(1, squadCount / 6),
        Math.min(1, shipCount / 4)
    );
}

export function harborShipClassFormationSpacing(ship = {}) {
    const footprint = Math.max(0.85, harborShipFootprint(ship));
    return Math.max(1.05, Math.min(2.28, 0.82 + footprint * 0.56));
}

export function anchoragesForWaitingZone(waitingZone) {
    return isCommitLagoonZone(waitingZone)
        ? COMMIT_LAGOON_SQUAD_ANCHORAGES
        : HARBOR_SQUAD_ANCHORAGES;
}

export function harborShipCollisionRadius(ship = {}) {
    const footprint = Math.max(0.85, harborShipFootprint(ship));
    return Math.max(34, Math.min(66, 22 + footprint * 16));
}

export function isCommitLagoonZone(zone) {
    return zone === 'commit-lagoon';
}

// World px a lagoon ship keeps from the world ash's islet (WORLD_TREE.islet):
// about a hull's half-length, so no keel ever rides its sand.
export const WORLD_TREE_ISLET_CLEARANCE_PX = 24;

// A tile pushed radially off the world ash's islet until it stands
// WORLD_TREE_ISLET_CLEARANCE_PX clear of its oval; any other tile unchanged.
export function clearOfWorldTreeIslet(tile) {
    const { centerX, centerY, radiusX, radiusY } = WORLD_TREE.islet;
    const world = tileToWorld(tile.tileX, tile.tileY);
    const dx = world.x - centerX;
    const dy = world.y - centerY;
    const outerX = radiusX + WORLD_TREE_ISLET_CLEARANCE_PX;
    const outerY = radiusY + WORLD_TREE_ISLET_CLEARANCE_PX;
    const reach = Math.hypot(dx / outerX, dy / outerY);
    if (reach >= 1) return tile;
    const angle = reach > 0 ? Math.atan2(dy / outerY, dx / outerX) : Math.PI / 2;
    const pushed = worldToTile(centerX + Math.cos(angle) * outerX, centerY + Math.sin(angle) * outerY);
    return { tileX: pushed.tileX, tileY: pushed.tileY };
}

export function dockSquadCycleOffset(squadCycle = 0, anchorIndex = 0) {
    const cycle = Math.max(0, Math.floor(Number(squadCycle) || 0));
    if (cycle <= 0) return { tileX: 0, tileY: 0 };

    const patternIndex = (cycle - 1 + Math.max(0, Number(anchorIndex) || 0)) % HARBOR_SQUAD_REUSE_OFFSETS.length;
    const ring = Math.floor((cycle - 1) / HARBOR_SQUAD_REUSE_OFFSETS.length);
    const offset = HARBOR_SQUAD_REUSE_OFFSETS[patternIndex];
    const ringSpread = 1 + Math.min(2, ring) * 0.34;
    return {
        tileX: offset.tileX * ringSpread,
        tileY: offset.tileY * ringSpread,
    };
}

const DOCK_FORMATION_LOOSENESS = 0.18;

export function dockSquadFormationTile(anchor, shipIndex, shipCount, squadCycle = 0, key = '', spacing = 1, anchorIndex = 0) {
    const columns = Math.max(1, Math.min(Number(anchor.columns) || 1, shipCount));
    const column = shipIndex % columns;
    const row = Math.floor(shipIndex / columns);
    const columnCenter = (columns - 1) / 2;
    const spacingScale = Math.max(0.9, Number(spacing) || 1);
    // A loose anchorage, not a lattice: odd rows stand half a column over,
    // and each ship swings up to DOCK_FORMATION_LOOSENESS tiles off its
    // place by its own hash (placement still keeps every berth clear).
    const stagger = columns > 1 && row % 2 === 1 ? 0.5 : 0;
    // (A pier berth keeps its channel line; it loosens past the heads.)
    const hash = hash31(`${key}:${shipIndex}:anchor`);
    const loose = shipCount > 1 && !anchor.pier ? DOCK_FORMATION_LOOSENESS : 0;
    const looseX = ((hash % 1000) / 1000 - 0.5) * 2 * loose;
    const looseY = ((Math.floor(hash / 1000) % 1000) / 1000 - 0.5) * 2 * loose;
    const cycleOffset = dockSquadCycleOffset(squadCycle, anchorIndex);
    return {
        tileX: anchor.tileX
            + (column - columnCenter + stagger) * (anchor.columnDx || 0) * spacingScale
            + row * (anchor.rowDx || 0) * spacingScale
            + cycleOffset.tileX
            + looseX,
        tileY: anchor.tileY
            + (column - columnCenter + stagger) * (anchor.columnDy || 0) * spacingScale
            + row * (anchor.rowDy || 0) * spacingScale
            + cycleOffset.tileY
            + looseY,
        column,
        row,
        columns,
    };
}

// P-D4 — moorings by placement, in layout order: each hull takes its
// formation tile if that water keeps its clearance from land and its berth
// room from every hull already placed, else the nearest such point on rings
// round it (DOCK_PLACE_STEP apart, out to DOCK_PLACE_REACH tiles). Earlier
// fleets never move for later ones, so a new commit only ever places itself.
// Berth room is an ellipse on screen: a hull's collision radius across, 80 %
// of it up and down the screen (iso rows stack a little closer).
const DOCK_ROOM_FORE_AFT = 0.8;
const DOCK_PLACE_STEP = 0.2;
// The pier heads' tileX (Track C's decks end by 35.8).
export const HARBOR_PIER_HEAD_TILE_X = 36.0;
// Phase 3.2 — how far (tiles) a pier fleet's line runs on out past its pier
// heads, measured from the heads themselves (never from each hull's own
// formation tile): no pier berth lies east of HARBOR_PIER_LINE_MAX_TILE_X.
export const HARBOR_PIER_LINE_REACH = 4.5;
export const HARBOR_PIER_LINE_MAX_TILE_X = HARBOR_PIER_HEAD_TILE_X + HARBOR_PIER_LINE_REACH;
const DOCK_PLACE_REACH = 5;
// Phase 3.2 — the designated overflow water for pier fleets whose line is
// full to its cap: open sea north and south of the roadsteads, clear of the
// pier lines, the roadstead lattice and the coastal anchorages. A pier fleet
// that cannot berth on its line moors there (ring search round the anchor,
// every hull checked against land, the piers and every hull placed), never
// on a ring round its own unreachable formation tile.
export const HARBOR_PIER_OVERFLOW_WATER = Object.freeze([
    Object.freeze({ name: 'Pier Overflow North', zone: 'coast', tileX: 38.6, tileY: 10.6, piers: Object.freeze(['Pharos Pier Berth', 'North Pier Berth']) }),
    Object.freeze({ name: 'Pier Overflow South', zone: 'coast', tileX: 40.8, tileY: 23.8, piers: Object.freeze(['Middle Pier Berth', 'Quay Pier Berth']) }),
]);

export function pierOverflowWaterFor(anchorageName = '') {
    return HARBOR_PIER_OVERFLOW_WATER.find(water => water.piers.includes(anchorageName)) || HARBOR_PIER_OVERFLOW_WATER[0];
}

// Whether two hulls (world x/y, hullHalfPx, hullBodyPx, collisionRadius)
// keep their berth room and bodies apart. A held inbound cutter mooring
// (`inboundMooring`) swings at anchor beside the fleet: across the two
// populations the bodies are padded by swing and rounding.
function hullsKeepRoomScalar(ax, ay, aColR, aHalf, aBody, aInbound, bx, by, bColR, bHalf, bBody, bInbound) {
    const r = aColR > bColR ? aColR : bColR;
    const dx = (ax - bx) / r;
    const dy = (ay - by) / (r * DOCK_ROOM_FORE_AFT);
    if (dx * dx + dy * dy < 1) return false;
    const padX = (aInbound || bInbound) ? HARBOR_MOORING_PAD_PX.x : 0;
    const padY = (aInbound || bInbound) ? HARBOR_MOORING_PAD_PX.y : 0;
    const reachX = aHalf + bHalf + 2 * padX;
    if (ax - bx < reachX && bx - ax < reachX
        && ay - aBody - padY < by + 1 + padY
        && by - bBody - padY < ay + 1 + padY) {
        return false;
    }
    return true;
}

function hullsKeepRoom(a, b) {
    return hullsKeepRoomScalar(
        a.x, a.y, a.collisionRadius || 42, Number(a.hullHalfPx) || 12, Number(a.hullBodyPx) || 14, Boolean(a.inboundMooring),
        b.x, b.y, b.collisionRadius || 42, Number(b.hullHalfPx) || 12, Number(b.hullBodyPx) || 14, Boolean(b.inboundMooring),
    );
}

// The berths already placed, bucketed by world position using packed integer
// keys, so a candidate is tested against its neighbours only (never the whole
// harbor) without per-lookup string or box allocations.
const BERTH_BUCKET_PX = 96;
const BERTH_BUCKET_BIAS = 16384;
const BERTH_BUCKET_STRIDE = 32768;
const berthBucket = value => Math.floor(value / BERTH_BUCKET_PX);
const berthBucketKey = (bx, by) => (by + BERTH_BUCKET_BIAS) * BERTH_BUCKET_STRIDE + (bx + BERTH_BUCKET_BIAS);
class BerthIndex {
    constructor(berths = []) {
        this.berths = [];
        this.buckets = new Map();
        this.maxRadius = 0;
        this.maxHalf = 0;
        this.maxBody = 0;
        for (const berth of berths) this.add(berth);
    }

    add(berth) {
        const colR = berth.collisionRadius || 42;
        const half = Number(berth.hullHalfPx) || 12;
        const body = Number(berth.hullBodyPx) || 14;
        const rec = {
            x: berth.x,
            y: berth.y,
            colR,
            half,
            body,
            inbound: Boolean(berth.inboundMooring),
        };
        this.berths.push(rec);
        this.maxRadius = Math.max(this.maxRadius, colR);
        this.maxHalf = Math.max(this.maxHalf, half);
        this.maxBody = Math.max(this.maxBody, body);
        const key = berthBucketKey(berthBucket(rec.x), berthBucket(rec.y));
        const bucket = this.buckets.get(key);
        if (bucket) bucket.push(rec);
        else this.buckets.set(key, [rec]);
    }

    // Whether `entry` moored at world (x, y) keeps its berth room from every
    // berth placed. The window covers the furthest two hulls can conflict:
    // their room ellipse, or their padded bodies.
    roomFree(entry, x, y) {
        const colR = entry.collisionRadius || 42;
        const half = Number(entry.hullHalfPx) || 12;
        const body = Number(entry.hullBodyPx) || 14;
        const inbound = Boolean(entry.inboundMooring);
        const radius = colR > this.maxRadius ? colR : this.maxRadius;
        const reachX = Math.max(radius, half + this.maxHalf + 2 * HARBOR_MOORING_PAD_PX.x);
        const reachY = Math.max(radius * DOCK_ROOM_FORE_AFT, Math.max(body, this.maxBody) + 1 + 2 * HARBOR_MOORING_PAD_PX.y);
        const bx0 = berthBucket(x - reachX);
        const bx1 = berthBucket(x + reachX);
        const by0 = berthBucket(y - reachY);
        const by1 = berthBucket(y + reachY);
        for (let by = by0; by <= by1; by++) {
            const rowKey = (by + BERTH_BUCKET_BIAS) * BERTH_BUCKET_STRIDE + BERTH_BUCKET_BIAS;
            for (let bx = bx0; bx <= bx1; bx++) {
                const bucket = this.buckets.get(rowKey + bx);
                if (!bucket) continue;
                for (let i = 0; i < bucket.length; i++) {
                    const other = bucket[i];
                    if (!hullsKeepRoomScalar(x, y, colR, half, body, inbound, other.x, other.y, other.colR, other.half, other.body, other.inbound)) {
                        return false;
                    }
                }
            }
        }
        return true;
    }
}

// The points of a ring search round (0, 0), nearest ring first, as flat
// (dx, dy) pairs. Each ring starts on the formation's own row line (stable).
function ringOffsets(radii, step) {
    const out = [];
    for (const radius of radii) {
        const count = radius === 0 ? 1 : Math.ceil(Math.PI * 2 * radius / step);
        for (let i = 0; i < count; i++) {
            const angle = (i / count) * Math.PI * 2;
            out.push(Math.cos(angle) * radius, Math.sin(angle) * radius);
        }
    }
    return Float64Array.from(out);
}
const NEAR_RING_OFFSETS = (() => {
    const radii = [];
    for (let ring = 0; ring * DOCK_PLACE_STEP <= DOCK_PLACE_REACH; ring++) radii.push(ring * DOCK_PLACE_STEP);
    return ringOffsets(radii, DOCK_PLACE_STEP);
})();

// Phase 3 fix (Astra #7) — past the ring's reach (DOCK_PLACE_REACH) a
// saturated anchorage keeps searching outward over open water, ring by
// ring out to DOCK_PLACE_MAX_REACH, for the first point that keeps the
// hull's clearance, its body off the piers, its berth room from every hull
// (and held cutter mooring) placed, and that the lanes reach
// (harborMooringConnects): two visible hull bodies never share a pixel.
const DOCK_PLACE_MAX_REACH = 18;
const DOCK_PLACE_FAR_STEP = 0.4;
const FAR_RING_OFFSETS = (() => {
    const radii = [];
    for (let radius = DOCK_PLACE_REACH + DOCK_PLACE_FAR_STEP; radius <= DOCK_PLACE_MAX_REACH + 1e-9; radius += DOCK_PLACE_FAR_STEP) radii.push(radius);
    return ringOffsets(radii, DOCK_PLACE_FAR_STEP);
})();

// A ring search round `center`: the near rings (out to DOCK_PLACE_REACH),
// then the far ones: the first point that keeps the hull's clearance, its
// body off the piers and its berth room from every hull placed; null when
// every ring is full. Berths are only ever added while a layout is placed,
// so a point refused to one hull stays refused to the next of its size round
// the same centre: `cursors` resumes each such search where the last ended,
// and a crowded overflow anchorage is swept once, not once per hull.
function ringPlace(entry, center, clearance, placed, field, cursors) {
    const key = `${center.tileX},${center.tileY}|${clearance}|${entry.hullHalfPx}|${entry.hullBodyPx}|${entry.collisionRadius}`;
    let cursor = cursors.get(key);
    if (!cursor) cursors.set(key, cursor = { near: 0, far: 0 });
    const cx = center.tileX;
    const cy = center.tileY;
    const half = Number(entry.hullHalfPx) || 12;
    const body = Number(entry.hullBodyPx) || 14;
    const farClearance = Math.min(clearance, HARBOR_MOORING_CLEARANCE);
    const search = (offsets, rings) => {
        for (let k = cursor[rings]; k < offsets.length; k += 2) {
            cursor[rings] = k;
            const tx = cx + offsets[k];
            const ty = cy + offsets[k + 1];
            if (field.clearance(tx, ty) < clearance) continue;
            const wx = tileWorldX(tx, ty);
            const wy = tileWorldY(tx, ty);
            if (!hullClearsPiersAt(wx, wy, tx, ty, half, body)) continue;
            if (!placed.roomFree(entry, wx, wy)) continue;
            const tile = { tileX: tx, tileY: ty };
            if (rings === 'far' && !harborMooringConnects(tile, farClearance)) continue;
            return tile;
        }
        cursor[rings] = offsets.length;
        return null;
    };
    return search(NEAR_RING_OFFSETS, 'near') || search(FAR_RING_OFFSETS, 'far');
}

// The roomiest clear point of the near rings, for a hull every ring refused.
function roomiestRingPoint(entry, center, clearance, placed, field) {
    let roomiest = null;
    let roomiestRoom = -Infinity;
    for (let k = 0; k < NEAR_RING_OFFSETS.length; k += 2) {
        const tile = { tileX: center.tileX + NEAR_RING_OFFSETS[k], tileY: center.tileY + NEAR_RING_OFFSETS[k + 1] };
        if (field.clearance(tile.tileX, tile.tileY) < clearance) continue;
        const world = toWorld(tile.tileX, tile.tileY);
        if (!hullClearsPiers(world, entry)) continue;
        let room = Infinity;
        for (const other of placed.berths) {
            room = Math.min(room, Math.hypot(world.x - other.x, (world.y - other.y) / DOCK_ROOM_FORE_AFT));
            if (room <= roomiestRoom) break;
        }
        if (room > roomiestRoom) {
            roomiest = tile;
            roomiestRoom = room;
        }
    }
    return roomiest;
}

// The held inbound cutter moorings (a fetch or an open PR sailing to or
// lying at its roadstead mooring) a docked fleet keeps clear of.
export function inboundHeldMoorings(state) {
    const out = [];
    for (const ship of state?.ships?.values?.() || []) {
        if (!ship?.isInbound || (ship.status !== 'arriving' && ship.status !== 'anchored')) continue;
        if (ship.arrivingKind !== 'fetch' && ship.arrivingKind !== 'pr') continue;
        const tile = finiteTileOf(ship.inboundRoadsteadTile);
        if (tile) out.push(inboundMooringObstacle(tile));
    }
    return out;
}

// A berth on a pier fleet's channel line, from `from` out to the line's
// cap (HARBOR_PIER_LINE_MAX_TILE_X): past the pier heads the line loosens
// like an open anchorage, each hull standing off it by its own hash. The
// largest hulls (`berthOutside`) only take the line past the heads.
function pierLinePlace(entry, from, clearance, placed, field) {
    const along = entry.placeAlong;
    const sway = ((hash31(`${entry.id}:pier-line`) % 1000) / 1000 - 0.5) * 2 * DOCK_FORMATION_LOOSENESS;
    const alongX = Number(along.tileX) || 0;
    if (!(alongX > 0)) return null;
    for (let step = 0; ; step++) {
        const point = {
            tileX: from.tileX + along.tileX * step * DOCK_PLACE_STEP,
            tileY: from.tileY + along.tileY * step * DOCK_PLACE_STEP,
        };
        if (point.tileX > HARBOR_PIER_LINE_MAX_TILE_X + 1e-9) return null;
        if (entry.berthOutside && point.tileX < HARBOR_PIER_HEAD_TILE_X + 0.4) continue;
        const open = point.tileX > HARBOR_PIER_HEAD_TILE_X ? sway : 0;
        const tile = {
            tileX: point.tileX - along.tileY * open,
            tileY: point.tileY + along.tileX * open,
        };
        if (tile.tileX > HARBOR_PIER_LINE_MAX_TILE_X) return null;
        if (field.clearance(tile.tileX, tile.tileY) < clearance) continue;
        const world = toWorld(tile.tileX, tile.tileY);
        if (!hullClearsPiers(world, entry)) continue;
        if (placed.roomFree(entry, world.x, world.y)) return tile;
    }
}

// The berths of the last few placements. A placement is a pure function of
// the water mask, the held moorings and each hull's intended slot and size,
// in order; that whole input is the key, so a cloned state, a rescan or a
// maintenance pass that moves no hull reuses every berth, and no edit to a
// state can ever read a stale one. Hulls place in order, so a new fleet that
// starts like a cached one keeps the berths they share and places the rest.
const PLACEMENT_CACHE_LIMIT = 16;
const _placements = [];
let _berthSearches = 0;

// How many hulls have searched for a berth (cached berths never do).
export function harborBerthSearchCount() {
    return _berthSearches;
}

function placementKey(entry) {
    const along = entry.placeAlong;
    const start = entry.placeLineStart;
    return [
        entry.id, entry.x, entry.y, Number(entry.clearance) || harborHullClearance(entry), entry.collisionRadius, entry.hullHalfPx, entry.hullBodyPx,
        along ? `${along.tileX},${along.tileY},${entry.berthOutside ? 1 : 0},${entry.anchorageName}` : '',
        along && start ? `${start.tileX},${start.tileY}` : '',
    ].join('|');
}

function applyBerth(entry, berth) {
    entry.x = berth.x;
    entry.y = berth.y;
    entry.tileX = berth.tileX;
    entry.tileY = berth.tileY;
    if (!berth.overflow) return;
    entry.pierOverflow = true;
    entry.pierAnchorageName = entry.anchorageName;
    entry.anchorageName = berth.overflow;
    entry.moorHeading = '';
}

export function relaxDockShipLayout(entries = [], obstacles = []) {
    if (!Array.isArray(entries) || !entries.length) return;
    const field = harborWaterField();
    // Phase 3 fix (Astra #6) — held inbound cutter moorings stand first.
    const held = Array.isArray(obstacles) ? obstacles.filter(Boolean) : [];
    const context = `${field.version}|${held.map(berth => [berth.x, berth.y, berth.hullHalfPx, berth.hullBodyPx, berth.collisionRadius, berth.inboundMooring ? 1 : 0].join(',')).sort().join(';')}`;
    const keys = entries.map(placementKey);
    let cached = null;
    let shared = 0;
    for (const placement of _placements) {
        if (placement.context !== context) continue;
        let k = 0;
        while (k < keys.length && placement.keys[k] === keys[k]) k++;
        if (k > shared) {
            cached = placement;
            shared = k;
        }
    }
    const berths = cached ? cached.berths.slice(0, shared) : [];
    for (let i = 0; i < shared; i++) applyBerth(entries[i], berths[i]);
    if (shared < entries.length) {
        const placed = new BerthIndex(held);
        for (let i = 0; i < shared; i++) placed.add(entries[i]);
        const cursors = new Map();
        for (let i = shared; i < entries.length; i++) {
            const berth = findBerth(entries[i], placed, field, cursors);
            berths.push(berth);
            applyBerth(entries[i], berth);
            placed.add(entries[i]);
        }
    }
    // Newest first; a placement is dropped once a longer one covers it.
    const covered = Boolean(cached) && (shared === cached.keys.length || shared === keys.length);
    if (covered) _placements.splice(_placements.indexOf(cached), 1);
    _placements.unshift(covered && shared === keys.length ? cached : { context, keys, berths });
    if (_placements.length > PLACEMENT_CACHE_LIMIT) _placements.length = PLACEMENT_CACHE_LIMIT;
}

function findBerth(entry, placed, field, cursors) {
    _berthSearches++;
    const clearance = Number(entry.clearance) || harborHullClearance(entry);
    const intended = toTile(entry.x, entry.y);
    let tile = null;
    let overflow = '';
    if (entry.placeAlong) {
        // Phase 3.2 — a pier fleet berths on its channel line only, out
        // to the cap past the pier heads: first from its own formation
        // tile, then any gap from the line's inner end; past that it
        // moors in its pier's designated overflow water.
        tile = pierLinePlace(entry, intended, clearance, placed, field);
        if (!tile && entry.placeLineStart) tile = pierLinePlace(entry, entry.placeLineStart, clearance, placed, field);
        if (!tile) {
            const water = pierOverflowWaterFor(entry.anchorageName);
            overflow = water.name;
            tile = ringPlace(entry, water, clearance, placed, field, cursors)
                || roomiestRingPoint(entry, water, clearance, placed, field)
                || field.nearestClear(water, clearance);
        }
    } else {
        tile = ringPlace(entry, intended, clearance, placed, field, cursors);
        if (!tile) {
            const water = pierOverflowWaterFor(entry.anchorageName);
            overflow = water.name;
            tile = ringPlace(entry, water, clearance, placed, field, cursors)
                || roomiestRingPoint(entry, intended, clearance, placed, field)
                || field.nearestClear(intended, clearance);
        }
    }
    const world = toWorld(tile.tileX, tile.tileY);
    return { x: world.x, y: world.y, tileX: tile.tileX, tileY: tile.tileY, overflow };
}

// S-M1 — a dock layout is a pure function of one state. Kept as an alias of
// `buildDockLayoutFresh` for external perf harness/test imports.
export const buildDockSquadLayout = buildDockLayoutFresh;

// Titan packing. `ships` is one repo/branch fleet in dock order. Fleets under
// HARBOR_TITAN_MIN_COMMITS keep one ship per commit; larger fleets collapse
// into ceil(n / MAX_HARBOR_SHIP_PACK_SIZE) balanced packs, each drawn as a
// single stack hull whose badge carries the exact count. Ships behind a failed,
// rejected or cancelled push pack the same way among themselves (row 20: a
// failed 60-commit fleet is two red-flagged stacks, not 60 hulls), and so do
// untethered and detached-HEAD ships. Every pack's lead is its first ship;
// the rest are hidden behind that lead and inherit its position.
function dockedPackGroup(ship = {}) {
    const status = ship.pushStatus === 'canceled' ? 'cancelled' : ship.pushStatus;
    if (status === 'failed' || status === 'rejected' || status === 'cancelled') return status;
    // Untethered and detached-HEAD ships pack among themselves too (a
    // detached worktree's 24 commits are one stack with its detached
    // marker, not a 24-skiff line); detached work also follows the budget.
    if (ship.untetheredFlag) return 'untethered';
    if (ship.detachedHead) return 'detached';
    return 'regular';
}
const BUDGETED_PACK_GROUPS = new Set(['regular', 'detached']);

export function planDockedVisualPacks(ships = [], regularThreshold = HARBOR_TITAN_MIN_COMMITS) {
    const groups = new Map();
    ships.forEach((ship, index) => {
        const group = dockedPackGroup(ship);
        const list = groups.get(group) || [];
        list.push({ ship, index });
        groups.set(group, list);
    });
    const toPack = (chunk) => ({
        ships: chunk.map(entry => entry.ship),
        lead: chunk[0].ship,
        size: chunk.length,
        startIndex: chunk[0].index,
        endIndex: chunk[chunk.length - 1].index,
    });
    const packs = [];
    for (const [group, entries] of groups) {
        const threshold = BUDGETED_PACK_GROUPS.has(group) ? regularThreshold : HARBOR_TITAN_MIN_COMMITS;
        if (entries.length < threshold) {
            for (const entry of entries) packs.push(toPack([entry]));
            continue;
        }
        const packCount = Math.ceil(entries.length / MAX_HARBOR_SHIP_PACK_SIZE);
        const base = Math.floor(entries.length / packCount);
        const extra = entries.length % packCount;
        let cursor = 0;
        for (let packIndex = 0; packIndex < packCount; packIndex++) {
            const size = base + (packIndex < extra ? 1 : 0);
            packs.push(toPack(entries.slice(cursor, cursor + size)));
            cursor += size;
        }
    }
    packs.sort((a, b) => a.startIndex - b.startIndex);
    return packs;
}

// Adaptive hull budget. A busy harbor packs its largest regular fleets
// sooner: their pack threshold steps 5 → 3 → 2 (largest fleet first) while
// more than HARBOR_HULL_BUDGET_HIGH hulls would show, and steps back up
// (smallest first) only while the harbor would stay under
// HARBOR_HULL_BUDGET_LOW, so a fleet never flips as single commits arrive.
// Failed, rejected and cancelled squads and loose ships keep their own rules.
// The thresholds live in the state (`packThresholds`, keyed like dock
// groups); the reducer carries them from one state to the next.
export const HARBOR_HULL_BUDGET_HIGH = 36;
export const HARBOR_HULL_BUDGET_LOW = 28;
// Village-wide visible hull cap across all repos. Individual repos fold
// one-commit branches above HARBOR_HULL_BUDGET_HIGH (36); when many repos
// together exceed HARBOR_VILLAGE_HULL_BUDGET, excess regular branches fold
// per repo into branch convoys (never merging across repos, never folding
// failed, rejected, cancelled, untethered, detached or inbound hulls) so a
// 150+ multi-repo harbor stays legible, fast (<100 ms cold), and overlap-free.
export const HARBOR_VILLAGE_HULL_BUDGET = 72;
const PACK_THRESHOLD_STEPS = Object.freeze([HARBOR_TITAN_MIN_COMMITS, 3, 2]);

// Branch convoys. A repo with hundreds of one-commit branches would fly one
// hull each; past HARBOR_HULL_BUDGET_HIGH hulls its newest one-commit branches
// share one convoy hull whose badge carries the exact count, so the repo shows
// exactly that many. Oldest branches keep their own hulls: a new branch joins
// the convoy's tail and moves nobody. Failed, rejected, cancelled, untethered,
// detached and inbound hulls never fold.
function isFoldableSingleton(ships) {
    return ships.length === 1 && !ships[0].isInbound && dockedPackGroup(ships[0]) === 'regular';
}

function isFoldableRegularBranch(fleet) {
    const ships = fleet?.group?.ships;
    return Array.isArray(ships) && ships.length > 0
        && ships.every(ship => !ship.isInbound && dockedPackGroup(ship) === 'regular');
}

// How many of a repo's `singles` fold when it would show `hulls` hulls.
function convoyFoldCount(hulls, singles) {
    if (hulls <= HARBOR_HULL_BUDGET_HIGH || singles < 2) return 0;
    return Math.min(singles, hulls - HARBOR_HULL_BUDGET_HIGH + 1);
}

function convoyHullCount({ hulls, singles }) {
    return hulls - Math.max(0, convoyFoldCount(hulls, singles) - 1);
}

function buildBranchConvoyFleet(project, folded) {
    const ordered = [...folded].sort((a, b) => compareDockedShips(a.group.ships[0], b.group.ships[0]));
    const ships = ordered.flatMap(fleet => fleet.group.ships).sort(compareDockedShips);
    const branchCount = ordered.reduce((sum, fleet) => sum + (fleet.group.branchConvoy || 1), 0);
    return {
        anchorFleet: ordered[0],
        convoy: {
            group: {
                ...ordered[0].group,
                key: `${project}\x1f\x00convoy`,
                branch: '',
                worktree: null,
                ships,
                count: ships.length,
                latestEventTime: Math.max(...ships.map(ship => ship.eventTime || 0)),
                branchConvoy: branchCount,
            },
            packs: [{ ships, lead: ships[0], size: ships.length, startIndex: 0, endIndex: ships.length - 1 }],
        },
    };
}

// `fleets`: { group, packs } per repo/branch, in squad order. The convoy takes
// the place of its oldest branch. Stage 1 enforces the per-repo singleton cap
// (HARBOR_HULL_BUDGET_HIGH = 36). Stage 2 enforces the village-wide cap
// (HARBOR_VILLAGE_HULL_BUDGET = 72) across multi-repo harbors by folding
// excess regular branches per repo (singletons first, then multi-commit
// regular branches only if still above budget), largest repo first.
function foldBranchConvoys(fleets) {
    const repos = new Map();
    for (const fleet of fleets) {
        const project = String(fleet.group.project || 'unknown');
        const repo = repos.get(project) || { hulls: 0, singles: [] };
        repo.hulls += fleet.packs.length;
        if (isFoldableSingleton(fleet.group.ships)) repo.singles.push(fleet);
        repos.set(project, repo);
    }
    const convoyOf = new Map();
    for (const [project, { hulls, singles }] of repos) {
        const count = convoyFoldCount(hulls, singles.length);
        if (!count) continue;
        const folded = [...singles].sort((a, b) => compareDockedShips(a.group.ships[0], b.group.ships[0])).slice(-count);
        const { anchorFleet, convoy } = buildBranchConvoyFleet(project, folded);
        for (const fleet of folded) convoyOf.set(fleet, fleet === anchorFleet ? convoy : null);
    }
    let current = convoyOf.size
        ? fleets.map(fleet => (convoyOf.has(fleet) ? convoyOf.get(fleet) : fleet)).filter(Boolean)
        : fleets;

    let totalHulls = current.reduce((sum, fleet) => sum + fleet.packs.length, 0);
    if (totalHulls <= HARBOR_VILLAGE_HULL_BUDGET) return current;

    // Stage 2: village-wide cap-folding per repo (singletons first, then
    // regular multi-commit branches if still over HARBOR_VILLAGE_HULL_BUDGET).
    const foldStage = (predicate) => {
        if (totalHulls <= HARBOR_VILLAGE_HULL_BUDGET) return;
        const byRepo = new Map();
        current.forEach((fleet, order) => {
            const project = String(fleet.group.project || 'unknown');
            let repo = byRepo.get(project);
            if (!repo) {
                repo = { project, order, hulls: 0, convoy: null, candidates: [], folded: [] };
                byRepo.set(project, repo);
            }
            repo.hulls += fleet.packs.length;
            if (fleet.group.branchConvoy) {
                repo.convoy = fleet;
            } else if (predicate(fleet)) {
                repo.candidates.push(fleet);
            }
        });
        for (const repo of byRepo.values()) {
            repo.candidates.sort((a, b) => compareDockedShips(a.group.ships[0], b.group.ships[0]));
        }
        const canFold = (repo) => (repo.convoy || repo.folded.length ? repo.candidates.length >= 1 : repo.candidates.length >= 2);
        const repoList = [...byRepo.values()];
        while (totalHulls > HARBOR_VILLAGE_HULL_BUDGET) {
            let best = null;
            for (const repo of repoList) {
                if (!canFold(repo)) continue;
                if (!best || repo.hulls > best.hulls || (repo.hulls === best.hulls && repo.order > best.order)) {
                    best = repo;
                }
            }
            if (!best) break;
            if (!best.convoy && !best.folded.length) {
                const newest = best.candidates.pop();
                const second = best.candidates.pop();
                best.folded.push(second, newest);
                const saved = newest.packs.length + second.packs.length - 1;
                best.hulls -= saved;
                totalHulls -= saved;
            } else {
                const next = best.candidates.pop();
                best.folded.push(next);
                const saved = next.packs.length;
                best.hulls -= saved;
                totalHulls -= saved;
            }
        }
        const replace = new Map();
        for (const repo of repoList) {
            if (!repo.folded.length) continue;
            const members = repo.convoy ? [repo.convoy, ...repo.folded] : repo.folded;
            const { anchorFleet, convoy } = buildBranchConvoyFleet(repo.project, members);
            for (const fleet of members) replace.set(fleet, fleet === anchorFleet ? convoy : null);
        }
        if (replace.size) {
            current = current.map(fleet => (replace.has(fleet) ? replace.get(fleet) : fleet)).filter(Boolean);
        }
    };

    foldStage(fleet => isFoldableSingleton(fleet.group.ships));
    foldStage(isFoldableRegularBranch);
    return current;
}

// Stage 3: when distinct repositories alone still exceed
// HARBOR_VILLAGE_HULL_BUDGET after Stage 1/2 branch folding (e.g. 150
// distinct 1-branch repos), fold excess regular single-branch repos
// deterministically into summary/overflow tracking so visible hulls stay
// within budget. Non-foldable fleets (failed, rejected, cancelled, untethered,
// detached, inbound) never fold; among foldable single-branch repos, anchored
// (active pier/coast) repos stay visible first, then newest latestEventTime,
// then higher commit count, then canonical project/key order.
function foldExcessSingleBranchRepos(fleets, state) {
    let totalHulls = fleets.reduce((sum, fleet) => sum + fleet.packs.length, 0);
    if (totalHulls <= HARBOR_VILLAGE_HULL_BUDGET) {
        return { visible: fleets, overflow: [] };
    }
    const repoFleetCounts = new Map();
    for (const fleet of fleets) {
        const project = String(fleet.group.project || 'unknown');
        repoFleetCounts.set(project, (repoFleetCounts.get(project) || 0) + 1);
    }
    const foldable = [];
    for (const fleet of fleets) {
        const project = String(fleet.group.project || 'unknown');
        if (repoFleetCounts.get(project) !== 1) continue;
        if (!isFoldableRegularBranch(fleet)) continue;
        foldable.push({
            fleet,
            project,
            anchored: repoAnchorageSlot(state, fleet.group.project) != null ? 1 : 0,
            latestEventTime: Number(fleet.group.latestEventTime) || 0,
            shipCount: fleet.group.ships.length,
        });
    }
    if (!foldable.length) return { visible: fleets, overflow: [] };
    foldable.sort((a, b) => (a.anchored - b.anchored)
        || (a.latestEventTime - b.latestEventTime)
        || (a.shipCount - b.shipCount)
        || b.project.localeCompare(a.project)
        || b.fleet.group.key.localeCompare(a.fleet.group.key));
    const foldedSet = new Set();
    const overflow = [];
    for (const candidate of foldable) {
        if (totalHulls <= HARBOR_VILLAGE_HULL_BUDGET) break;
        foldedSet.add(candidate.fleet);
        totalHulls -= candidate.fleet.packs.length;
        overflow.push(candidate.fleet);
    }
    if (!foldedSet.size) return { visible: fleets, overflow: [] };
    overflow.sort((a, b) => ((Number(b.group.latestEventTime) || 0) - (Number(a.group.latestEventTime) || 0))
        || String(a.group.project || 'unknown').localeCompare(String(b.group.project || 'unknown'))
        || a.group.key.localeCompare(b.group.key));
    return {
        visible: fleets.filter(fleet => !foldedSet.has(fleet)),
        overflow,
    };
}

function dockGroupsForBudget(state) {
    const groups = new Map();
    for (const ship of state?.ships?.values?.() || []) {
        if (ship.status !== 'docked') continue;
        const key = `${String(ship.project || 'unknown')}\x1f${ship.branch || ''}`;
        const list = groups.get(key) || [];
        list.push(ship);
        groups.set(key, list);
    }
    return [...groups.entries()].map(([key, ships]) => ({
        key,
        ships,
        project: String(ships[0].project || 'unknown'),
        regular: ships.filter(ship => BUDGETED_PACK_GROUPS.has(dockedPackGroup(ship))).length,
    }));
}

export function planPackThresholds(state, previous = null) {
    const groups = dockGroupsForBudget(state);
    const thresholds = new Map();
    for (const group of groups) {
        const held = Number(previous?.get?.(group.key));
        thresholds.set(group.key, PACK_THRESHOLD_STEPS.includes(held) ? held : HARBOR_TITAN_MIN_COMMITS);
    }
    const hullsOf = (group, threshold) => planDockedVisualPacks(group.ships, threshold).length;
    const counts = new Map(groups.map(group => [group.key, hullsOf(group, thresholds.get(group.key))]));
    // Each repo's hulls as they show, its branch convoy folded.
    const repos = new Map();
    for (const group of groups) {
        const repo = repos.get(group.project) || { hulls: 0, singles: 0 };
        repo.hulls += counts.get(group.key);
        if (isFoldableSingleton(group.ships)) repo.singles += 1;
        repos.set(group.project, repo);
    }
    let total = [...repos.values()].reduce((sum, repo) => sum + convoyHullCount(repo), 0);
    // What showing `group` as `next` hulls would do to the total.
    const totalChange = (group, next) => {
        const repo = repos.get(group.project);
        return convoyHullCount({ ...repo, hulls: repo.hulls + next - counts.get(group.key) }) - convoyHullCount(repo);
    };
    const setCount = (group, next) => {
        total += totalChange(group, next);
        repos.get(group.project).hulls += next - counts.get(group.key);
        counts.set(group.key, next);
    };
    const bySize = [...groups].sort((a, b) => (b.regular - a.regular) || a.key.localeCompare(b.key));
    if (total > HARBOR_HULL_BUDGET_HIGH) {
        for (const step of PACK_THRESHOLD_STEPS.slice(1)) {
            for (const group of bySize) {
                if (total <= HARBOR_HULL_BUDGET_HIGH) break;
                if (thresholds.get(group.key) <= step || group.regular < step) continue;
                const next = hullsOf(group, step);
                // Packing a fleet whose repo's convoy would only unfold into
                // the room it frees helps nothing.
                if (totalChange(group, next) >= 0) continue;
                setCount(group, next);
                thresholds.set(group.key, step);
            }
        }
    } else if (total < HARBOR_HULL_BUDGET_LOW) {
        for (const group of [...bySize].reverse()) {
            let threshold = thresholds.get(group.key);
            while (threshold < HARBOR_TITAN_MIN_COMMITS) {
                const up = PACK_THRESHOLD_STEPS[PACK_THRESHOLD_STEPS.indexOf(threshold) - 1];
                const next = hullsOf(group, up);
                if (total + totalChange(group, next) > HARBOR_HULL_BUDGET_LOW) break;
                setCount(group, next);
                threshold = up;
            }
            thresholds.set(group.key, threshold);
        }
    }
    for (const [key, threshold] of thresholds) if (threshold === HARBOR_TITAN_MIN_COMMITS) thresholds.delete(key);
    return thresholds;
}

export function coastFormationAnchor(slot = COAST_ANCHORAGE_SLOTS[0]) {
    return {
        ...slot,
        tileX: slot.tileX + (Number(slot.leadDx) || 0),
        tileY: slot.tileY + (Number(slot.leadDy) || 0),
    };
}

export function dockSquadPackSpacing(squad) {
    return squad.packs.reduce((spacing, pack) => (
        Math.max(spacing, harborShipClassFormationSpacing({
            ...pack.lead,
            repoDockIndex: pack.startIndex,
            repoDockCount: squad.repoDockCount,
            repoDockVisibleCount: squad.packs.length,
            visualPackSize: pack.size,
        }))
    ), 1);
}

export function buildDockLayoutFresh(state) {
    const groups = new Map();
    let totalDocked = 0;
    for (const ship of state?.ships?.values?.() || []) {
        if (ship.status !== 'docked') continue;
        const project = String(ship.project || 'unknown');
        const branch = ship.branch || '';
        const key = `${project}\x1f${branch}`;
        const knownQuay = state.repoQuays?.get?.(project);
        const group = groups.get(key) || {
            key,
            project: ship.project,
            branch,
            name: projectNameFromPath(project),
            // D1 — a linked worktree's branch moors as a sub-squad inside its
            // repo's anchorage; this names its worktree pennant.
            worktree: null,
            quayIndex: Number.isFinite(Number(ship.quayIndex)) ? Number(ship.quayIndex) : (Number.isFinite(knownQuay) ? knownQuay : 0),
            ships: [],
            failedCount: 0,
            latestEventTime: 0,
            earliestEventTime: Infinity,
        };
        group.ships.push(ship);
        if (!group.worktree && ship.worktree && ship.worktree.isMain === false) group.worktree = ship.worktree.name || '';
        group.failedCount += ship.pushStatus === 'failed' ? 1 : 0;
        group.latestEventTime = Math.max(group.latestEventTime, ship.eventTime || 0);
        group.earliestEventTime = Math.min(group.earliestEventTime, ship.eventTime || 0);
        groups.set(key, group);
        totalDocked += 1;
    }
    const repoGroups = [...groups.values()]
        .map((group) => ({
            ...group,
            ships: [...group.ships].sort(compareDockedShips),
            count: group.ships.length,
        }))
        // Sticky squad order: a branch keeps its place in its fleet while
        // its oldest commit waits, however the counts change.
        .sort((a, b) => (a.quayIndex - b.quayIndex)
            || (a.earliestEventTime - b.earliestEventTime)
            || a.name.localeCompare(b.name)
            || a.key.localeCompare(b.key));

    // Each repo/branch fleet is packed first, then routed either to its
    // project's coastal anchorage (every branch of a project shares one buoy and
    // one formation) or, when the coast is full, to the Commit Lagoon in squads
    // of up to MAX_SHIPS_PER_SQUAD_ANCHORAGE visible packs.
    const squads = [];
    const fleets = new Map();
    const makeSquad = (group, packs, extra) => {
        const ships = packs.flatMap(pack => pack.ships);
        const dockIndexById = new Map();
        group.ships.forEach((ship, index) => dockIndexById.set(ship.id, index));
        return {
            ...group,
            ships,
            packs,
            dockIndexById,
            count: ships.length,
            repoDockCount: group.ships.length,
            repoTotalDockCount: group.ships.length,
            repoDockOffset: packs[0]?.startIndex || 0,
            failedCount: ships.filter(ship => ship.pushStatus === 'failed').length,
            latestEventTime: ships.reduce((max, ship) => Math.max(max, ship.eventTime || 0), 0),
            ...extra,
        };
    };
    const foldedConvoys = foldBranchConvoys(repoGroups.map(group => ({
        group,
        packs: planDockedVisualPacks(group.ships, state?.packThresholds?.get?.(group.key) ?? HARBOR_TITAN_MIN_COMMITS),
    })));
    const { visible: fleetsInOrder, overflow: overflowFleets } = foldExcessSingleBranchRepos(foldedConvoys, state);
    fleetsInOrder.forEach(({ group, packs }, repoGroupIndex) => {
        if (!packs.length) return;
        const slot = repoAnchorageSlot(state, group.project);
        if (slot != null) {
            const fleetKey = repoAnchorageKey(group.project);
            const fleet = fleets.get(fleetKey) || { key: fleetKey, slot, squads: [] };
            const squad = makeSquad(group, packs, {
                waitingZone: COAST_ANCHORAGE_SLOTS[slot].zone || COAST_ANCHORAGE_ZONE,
                repoGroupIndex,
                repoSegmentIndex: 0,
                repoSegmentCount: 1,
                segmentKey: `${group.key}:${COAST_ANCHORAGE_ZONE}:segment:0`,
            });
            fleet.squads.push(squad);
            fleets.set(fleetKey, fleet);
            squads.push(squad);
            return;
        }
        const repoSegmentCount = Math.max(1, Math.ceil(packs.length / MAX_SHIPS_PER_SQUAD_ANCHORAGE));
        for (let repoSegmentIndex = 0; repoSegmentIndex < repoSegmentCount; repoSegmentIndex++) {
            const start = repoSegmentIndex * MAX_SHIPS_PER_SQUAD_ANCHORAGE;
            const segmentPacks = packs.slice(start, start + MAX_SHIPS_PER_SQUAD_ANCHORAGE);
            if (!segmentPacks.length) continue;
            squads.push(makeSquad(group, segmentPacks, {
                waitingZone: 'commit-lagoon',
                repoGroupIndex,
                repoSegmentIndex,
                repoSegmentCount,
                segmentKey: `${group.key}:commit-lagoon:segment:${repoSegmentIndex}`,
            }));
        }
    });

    const byShipId = new Map();
    const visualPackByShipId = new Map();
    const squadCount = squads.length;
    const totalVisible = squads.reduce((sum, squad) => sum + squad.packs.length, 0);
    for (const fleet of fleets.values()) {
        const slot = COAST_ANCHORAGE_SLOTS[fleet.slot];
        const packs = fleet.squads.flatMap(squad => squad.packs);
        // Coastal slots sit ~3 tiles apart, so keep each fleet short along the
        // shore: skiff-only fleets take a third column, and one oversized lead
        // hull does not stretch the whole grid (collision relax clears it).
        const spacings = fleet.squads.flatMap(squad => squad.packs.map(pack => (
            harborShipClassFormationSpacing({
                ...pack.lead,
                repoDockIndex: pack.startIndex,
                repoDockCount: squad.repoDockCount,
                repoDockVisibleCount: squad.packs.length,
                visualPackSize: pack.size,
            })
        ))).sort((a, b) => b - a);
        const hasPack = packs.some(pack => pack.size > 1);
        fleet.anchor = { ...coastFormationAnchor(slot), columns: hasPack || slot.pier ? slot.columns : slot.columns + 1 };
        fleet.visibleCount = packs.length;
        fleet.spacing = Math.max(1.05, (spacings.length >= 3 ? spacings[1] : spacings[0]) || 1);
        fleet.cursor = 0;
        // Phase 3.2 — a pier fleet's rows already placed on its channel line.
        fleet.rowCursor = 0;
    }
    const zoneSquadCounts = new Map();
    const anchorageCycles = new Map();
    const representatives = [];
    squads.forEach((squad, squadIndex) => {
        const waitingZone = squad.waitingZone;
        const zoneSquadIndex = zoneSquadCounts.get(waitingZone) || 0;
        zoneSquadCounts.set(waitingZone, zoneSquadIndex + 1);
        let anchor;
        let anchorIndex;
        let squadCycle = 0;
        let spacing;
        const fleet = fleets.get(repoAnchorageKey(squad.project));
        if (fleet) {
            // P-D2 — each branch squad keeps its own block of formation
            // columns beside the buoy, so a commit on one branch never
            // shifts another branch's ships.
            const block = fleet.cursor++;
            const width = Math.max(1, Number(fleet.anchor.columns) || 1) * fleet.spacing;
            if (fleet.anchor.pier) {
                // Phase 3.2 — a pier berth is one line (its column vector is
                // zero): each branch squad queues on down the line's row
                // vector after the squads before it, never onto their
                // initial anchor.
                const rows = fleet.rowCursor;
                fleet.rowCursor += Math.ceil(squad.packs.length / Math.max(1, Number(fleet.anchor.columns) || 1));
                anchor = {
                    ...fleet.anchor,
                    tileX: fleet.anchor.tileX + rows * fleet.spacing * (Number(fleet.anchor.rowDx) || 0),
                    tileY: fleet.anchor.tileY + rows * fleet.spacing * (Number(fleet.anchor.rowDy) || 0),
                    lineStart: { tileX: fleet.anchor.tileX, tileY: fleet.anchor.tileY },
                };
            } else {
                anchor = {
                    ...fleet.anchor,
                    tileX: fleet.anchor.tileX + block * width * (Number(fleet.anchor.columnDx) || 0),
                    tileY: fleet.anchor.tileY + block * width * (Number(fleet.anchor.columnDy) || 0),
                };
            }
            anchorIndex = fleet.slot;
            spacing = fleet.spacing;
        } else {
            // Overflow squads keep an anchorage by their own key (P-D2), so
            // one squad coming or going never moves the others; squads that
            // share an anchorage take its reuse rings in order.
            const anchorages = anchoragesForWaitingZone(waitingZone);
            anchorIndex = hash31(squad.segmentKey || squad.key) % anchorages.length;
            const cycleKey = `${waitingZone}\x1f${anchorIndex}`;
            squadCycle = anchorageCycles.get(cycleKey) || 0;
            anchorageCycles.set(cycleKey, squadCycle + 1);
            anchor = anchorages[anchorIndex] || anchorages[0] || HARBOR_SQUAD_ANCHORAGES[0];
            spacing = dockSquadPackSpacing(squad);
        }
        const repoDockCount = squad.repoDockCount;
        const visibleCount = squad.packs.length;
        const density = dockSquadDensity(totalVisible, squadCount, visibleCount);
        const compactCommitLabel = density >= 0.52 || totalVisible >= 9 || visibleCount >= 3;
        squad.anchor = anchor;
        squad.anchorIndex = anchorIndex;
        squad.squadIndex = squadIndex;
        squad.zoneSquadIndex = zoneSquadIndex;
        squad.squadCount = squadCount;
        squad.totalDocked = totalDocked;
        squad.density = density;
        squad.compactCommitLabel = compactCommitLabel;
        squad.formationSpacing = spacing;
        squad.packs.forEach((pack, packIndex) => {
            const tile = dockSquadFormationTile(anchor, packIndex, squad.packs.length, squadCycle, squad.segmentKey || squad.key, spacing, anchorIndex);
            const world = toWorld(tile.tileX, tile.tileY);
            const lead = pack.lead;
            const repoDockIndex = pack.startIndex;
            const layoutShip = {
                ...lead,
                repoDockIndex,
                repoDockCount,
                repoDockVisibleCount: visibleCount,
                waitingZone,
                visualPackSize: pack.size,
            };
            const showCommitLabel = lead.pushStatus === 'failed'
                || (!compactCommitLabel && totalVisible <= 18)
                || (packIndex === 0 && totalVisible <= 18 && repoDockCount <= 5)
                || (packIndex === 0 && totalVisible <= 36 && (squad.repoSegmentIndex % 3) === 0);
            const meta = {
                ...tile,
                id: lead.id,
                x: world.x,
                y: world.y,
                collisionRadius: harborShipCollisionRadius(layoutShip),
                clearance: harborHullClearance(layoutShip),
                hullHalfPx: harborHullHalfWidthPx(layoutShip),
                hullBodyPx: harborHullBodyPx(layoutShip),
                squadKey: squad.key,
                // How many one-commit branches this hull stands for (0: its
                // own branch only).
                branchConvoy: squad.branchConvoy || 0,
                worktree: squad.worktree || '',
                waitingZone,
                anchorageName: anchor.name,
                anchorageIndex: anchorIndex,
                moorHeading: anchor.moorHeading || '',
                // A pier fleet that overflows its channel moors on along
                // the channel line, past the pier heads (see placement).
                placeAlong: anchor.pier ? { tileX: Number(anchor.rowDx) || 0, tileY: Number(anchor.rowDy) || 0 } : null,
                placeLineStart: anchor.pier ? (anchor.lineStart || { tileX: anchor.tileX, tileY: anchor.tileY }) : null,
                berthOutside: anchor.pier ? harborBerthsOutsidePiers(layoutShip) : false,
                // Phase 3.2 — flagship identity (the squad's lead hull) is
                // its own fact: where it berths on the line (inside or past
                // the pier heads) and the order the squad casts off in
                // (nearest open water first, HarborState) never derive from
                // it.
                squadFlagship: packIndex === 0,
                pierOverflow: false,
                repoDockIndex,
                repoDockCount,
                repoTotalDockCount: squad.repoTotalDockCount,
                repoDockVisibleCount: visibleCount,
                repoSegmentIndex: squad.repoSegmentIndex,
                repoSegmentCount: squad.repoSegmentCount,
                squadIndex,
                zoneSquadIndex,
                squadCount,
                squadShipIndex: packIndex,
                squadShipCount: visibleCount,
                squadDensity: density,
                compactCommitLabel,
                showCommitLabel,
                visualLeadId: lead.id,
                placeOrder: Number(lead.eventTime) || 0,
            };
            byShipId.set(lead.id, meta);
            representatives.push(meta);
            visualPackByShipId.set(lead.id, {
                visualPackSize: pack.size,
                visualPackStartIndex: pack.startIndex,
                visualPackEndIndex: pack.endIndex,
                visualPackHiddenCount: Math.max(0, pack.size - 1),
                visualIndex: packIndex,
                visibleCount,
            });
            for (const ship of pack.ships) {
                if (ship === lead) continue;
                byShipId.set(ship.id, {
                    ...meta,
                    id: ship.id,
                    repoDockIndex: squad.dockIndexById.get(ship.id) ?? repoDockIndex,
                    showCommitLabel: false,
                });
            }
        });
    });

    // Oldest hulls place first, so a fleet's moorings hold as it grows.
    relaxDockShipLayout(
        [...representatives].sort((a, b) => (a.placeOrder - b.placeOrder) || String(a.id).localeCompare(String(b.id))),
        inboundHeldMoorings(state),
    );
    for (const meta of byShipId.values()) {
        if (meta.visualLeadId === meta.id) continue;
        const lead = byShipId.get(meta.visualLeadId);
        if (!lead) continue;
        meta.x = lead.x;
        meta.y = lead.y;
        meta.tileX = lead.tileX;
        meta.tileY = lead.tileY;
        meta.anchorageName = lead.anchorageName;
        meta.moorHeading = lead.moorHeading;
        meta.pierOverflow = lead.pierOverflow;
        if (lead.pierAnchorageName) meta.pierAnchorageName = lead.pierAnchorageName;
    }

    // Retry assigning valid roadstead moorings to any cutters previously left
    // stranded at `null` during extreme roadstead saturation once space opens.
    retryNullRoadsteadMoorings(state, representatives);

    const overflowByShipId = new Map();
    const overflowRepos = overflowFleets.map(({ group }) => {
        const entry = Object.freeze({
            project: group.project,
            name: group.name,
            key: group.key,
            branch: group.branch,
            count: group.ships.length,
            shipIds: Object.freeze(group.ships.map(ship => ship.id)),
            latestEventTime: group.latestEventTime,
            earliestEventTime: group.earliestEventTime,
            waitingZone: 'commit-lagoon',
        });
        for (const ship of group.ships) overflowByShipId.set(ship.id, entry);
        return entry;
    });
    const overflowShipCount = overflowByShipId.size;

    return {
        squads,
        byShipId,
        visualPackByShipId,
        overflowRepos,
        overflowByShipId,
        overflowRepoCount: overflowRepos.length,
        overflowShipCount,
        totalDocked,
        totalVisible,
        squadCount,
    };
}

export function harborRouteGraphRoute(routeId) {
    return HARBOR_ROUTE_GRAPH.routes[routeId] || null;
}

export function routeGraphWaypointSnapshot(waypointId) {
    const waypoint = HARBOR_ROUTE_WAYPOINTS[waypointId] || { id: waypointId, name: waypointId, zone: 'unknown' };
    return {
        id: waypoint.id,
        name: waypoint.name,
        zone: waypoint.zone,
        tileX: Number.isFinite(Number(waypoint.tileX)) ? Number(waypoint.tileX) : null,
        tileY: Number.isFinite(Number(waypoint.tileY)) ? Number(waypoint.tileY) : null,
    };
}

export function routeGraphMetadata(routeId, overrides = {}) {
    const route = harborRouteGraphRoute(routeId);
    if (!route) return null;
    const waypointIds = Array.isArray(route.waypoints) ? [...route.waypoints] : [];
    return {
        graphVersion: HARBOR_ROUTE_GRAPH.version,
        id: route.id,
        name: route.name,
        kind: overrides.kind || route.kind,
        zone: overrides.zone || route.zone,
        bandName: overrides.bandName || route.bandName || '',
        waypointIds,
        waypoints: waypointIds.map(routeGraphWaypointSnapshot),
        fromWaypoint: overrides.fromWaypoint || waypointIds[0] || '',
        toWaypoint: overrides.toWaypoint || waypointIds[waypointIds.length - 1] || '',
    };
}

export function outboundRouteIdForBand(band, zone = 'harbor') {
    const bandName = String(band?.name || '');
    if (isCommitLagoonZone(zone)) return `lagoon.${bandName}`;
    return `outbound.${bandName}`;
}

export function waterRouteMetadataForBand(band, ship = {}, kind = 'outbound') {
    if (kind === 'inbound') {
        const moorsOut = ship?.arrivingKind === 'fetch' || ship?.arrivingKind === 'pr';
        return routeGraphMetadata(moorsOut ? 'inbound.fetch-roadstead' : 'inbound.pull');
    }
    const zone = ship?.departWaterZone || ship?.waitingZone || 'harbor';
    return routeGraphMetadata(outboundRouteIdForBand(band, zone), {
        kind: isCommitLagoonZone(zone) ? 'lagoon' : 'outbound',
        zone: isCommitLagoonZone(zone) ? 'commit-lagoon' : 'harbor',
        bandName: band?.name || '',
    });
}

export function compactRouteMetadata(route = null) {
    if (!route) return null;
    return {
        graphVersion: route.graphVersion,
        id: route.id,
        name: route.name,
        kind: route.kind,
        zone: route.zone,
        bandName: route.bandName || '',
        waypointIds: Array.isArray(route.waypointIds) ? [...route.waypointIds] : [],
        fromWaypoint: route.fromWaypoint || '',
        toWaypoint: route.toWaypoint || '',
    };
}

export function routeBandsFromData(routeData, ship = null) {
    if (Array.isArray(routeData?.bands) && routeData.bands.length) return routeData.bands;
    return isCommitLagoonZone(ship?.departWaterZone || ship?.waitingZone)
        ? COMMIT_LAGOON_ROUTE_BANDS
        : LOCAL_WATER_ROUTE_BANDS;
}

// ─── Water field (Phase 3.2) ─────────────────────────────────────────────────
//
// Navigable water: the runtime scenery mask minus bridge spans, building
// footprints and the world ash's islet oval; everything off the map is open
// sea. HARBOR_WATER_MASK is that mask as it stood when the lane graph was
// laid (rows = tileY, columns = tileX, '~' = water), so the reducer and node
// tests lay out on the same water the app draws; the renderer registers the
// live mask through setHarborWaterMask. Distances are ground tiles (tile
// space is isotropic on the ground: one tile = 32√2 world px).
export const HARBOR_WATER_MASK = Object.freeze([
    '.................~~~~~~~~~~~~~~~~~~~~~~~',
    '.................~~~~~~~~~~~~~~~~~~~~~~~',
    '.................~~~~~~~~~~~~~~~~~~~~~~~',
    '..........~~~~~..~~~~~~~~~~~~~~~~~~~~~~~',
    '.........~~~~~~~.~...~~~~~~~~~~~~~~~~~~~',
    '....~~~~~~~~~~~~.~....~~~~~~~~~~~~~~~~~~',
    '.~~.~~~~~~~~~~~..~.....~~~~~~~~~~~~~~~~~',
    '.~~.~~~~~~~~~~..~~.....~~~~~~~~~~~~~~~~~',
    '..~.~~~~~~~~~~~~~~~...~~~~~...~~~~~~~~~~',
    '....~~~~~~~~~~~~~~~~~~~~~~~...~~~~~~~~~~',
    '....~~~~~~~~~~~~~~~~~~........~~~~~~~~~~',
    '......~~~....~~~~~~~~~........~~~~~~~~~~',
    '..............~~~~~~~.........~~~~~~~~~~',
    '................~~...........~~~~~~~~~~~',
    '.............................~~~~~~~~~~~',
    '............................~~~~~~~~~~~~',
    '.............................~~~~~~~~~~~',
    '................................~~~~~~~~',
    '................................~~~~~~~~',
    '................................~~~~~~~~',
    '................................~~~~~~~~',
    '................~~..........~~~~~~~~~~~~',
    '~~~.....................~.~~~~~~~~~~~~~~',
    '~~~~~~~.~~~~~~~~~...~~~~~~~~~~~~~~~~~~~~',
    '~~~~~~~.~~~~~~~~~...~~~~~~~~~~~~~~~~~~~~',
    '~~~~~~~.~~~~~~~~~...~~~~~~~~~~~~~~~~~~~~',
    '~~~~~~~.~~~~~~~......~~~~~....~~~~~~~~~~',
    '~~~...........................~~~~~~~~~~',
    '..............................~~~~~~~~~~',
    '...............................~~~~~~~~~',
    '...............................~~~~~~~~~',
    '...............................~~~~~~~~~',
    '................................~~~~~~~~',
    '................................~~~~~~~~',
    '................................~~~~~~~~',
    '.................................~~~~~~~',
    '.................................~~~~~~~',
    '..................................~~~~~~',
    '..................................~~~~~~',
    '...................................~~~~~',
]);

export const HARBOR_GROUND_PX_PER_TILE = 32 * Math.SQRT2;
// How far (tiles) a clearance query looks for land; open sea reads as this.
export const HARBOR_WATER_REACH = 3;
// Lane clearance (tiles) between lane-graph nodes and in open water.
export const HARBOR_LANE_CLEARANCE = 0.5;
// Clearance a taut (shortcut) leg keeps where the water allows it.
const HARBOR_LANE_COMFORT = 0.8;

function maskLand(isWater) {
    const land = new Uint8Array(MAP_SIZE * MAP_SIZE);
    for (let y = 0; y < MAP_SIZE; y++) {
        for (let x = 0; x < MAP_SIZE; x++) land[y * MAP_SIZE + x] = isWater(x, y) ? 0 : 1;
    }
    for (const building of BUILDING_DEFS) {
        const bx = building.position?.x ?? building.x;
        const by = building.position?.y ?? building.y;
        for (let y = by; y < by + building.height; y++) {
            for (let x = bx; x < bx + building.width; x++) {
                if (x >= 0 && y >= 0 && x < MAP_SIZE && y < MAP_SIZE) land[y * MAP_SIZE + x] = 1;
            }
        }
    }
    return land;
}

let _defaultLand = null;
let _registeredLand = null;
let _waterField = null;
let _waterFieldVersion = 0;
const _pathCache = new Map();
const PATH_CACHE_LIMIT = 512;

function defaultLand() {
    _defaultLand ||= maskLand((x, y) => HARBOR_WATER_MASK[y]?.[x] === '~');
    return _defaultLand;
}

// Registers the live water mask (a Set of "x,y" keys, plus the bridge spans
// ships never pass under); null restores HARBOR_WATER_MASK. Returns true when
// the navigable water changed (layouts and routes are then rebuilt).
export function setHarborWaterMask(waterTiles = null, bridgeTiles = null) {
    const next = waterTiles?.size
        ? maskLand((x, y) => {
            const key = `${x},${y}`;
            return waterTiles.has(key) && !bridgeTiles?.has?.(key);
        })
        : null;
    const current = _registeredLand || defaultLand();
    const candidate = next || defaultLand();
    let same = current.length === candidate.length;
    for (let i = 0; same && i < current.length; i++) same = current[i] === candidate[i];
    _registeredLand = next;
    if (same) return false;
    _waterField = null;
    _waterFieldVersion++;
    _pathCache.clear();
    _mooringConnectCache.clear();
    _placements.length = 0;
    return true;
}

export function harborWaterField() {
    _waterField ||= buildHarborWaterField(_registeredLand || defaultLand());
    return _waterField;
}

// Ground distance (tiles) from a tile to a world-space oval's rim, measured
// along the oval's radius (negative inside it; Infinity far off).
function ovalClearanceTiles(oval, tileX, tileY) {
    const { centerX, centerY, radiusX, radiusY } = oval;
    const world = tileToWorld(tileX, tileY);
    const ux = (world.x - centerX) / radiusX;
    const uy = (world.y - centerY) / radiusY;
    const r = Math.hypot(ux, uy);
    if (r > 6) return Infinity;
    const angle = Math.atan2(uy, ux);
    const rim = Math.hypot(Math.cos(angle) * radiusX, 2 * Math.sin(angle) * radiusY) / HARBOR_GROUND_PX_PER_TILE;
    return (r - 1) * rim;
}

// Ground distance (tiles) from a world point to one of a sprite's world-space
// rects (0 inside it). A world offset (dx, dy) spans
// hypot(dx, 2·dy) / HARBOR_GROUND_PX_PER_TILE ground tiles.
function spriteRectClearanceTiles(rect, x, y) {
    const dx = Math.max(rect.x0 - x, 0, x - rect.x1);
    const dy = Math.max(rect.y0 - y, 0, y - rect.y1);
    return Math.hypot(dx, 2 * dy) / HARBOR_GROUND_PX_PER_TILE;
}

function tileRectClearance(rect, tileX, tileY) {
    const dx = Math.max(rect.x0 - tileX, 0, tileX - rect.x1);
    const dy = Math.max(rect.y0 - tileY, 0, tileY - rect.y1);
    return Math.hypot(dx, dy);
}

function buoyClearance(buoy, tileX, tileY) {
    return Math.hypot(tileX - buoy.tileX, tileY - buoy.tileY) - buoy.radius;
}

// Every obstacle the water field reads as land besides the mask's own tiles:
// the pier decks, the offshore scenery (its foot and its drawn texels), the
// buoys, the world ash's islet and the Runic Tide-Terrace.
const FIELD_RECTS = [...HARBOR_PIER_DECKS, ...HARBOR_OFFSHORE_OBSTACLES.filter(obstacle => obstacle.shape !== 'oval')];
const FIELD_OVALS = [...HARBOR_OFFSHORE_OBSTACLES.filter(obstacle => obstacle.shape === 'oval'), WORLD_TREE.islet, RUNIC_TIDE_TERRACE_OVAL];
const FIELD_SPRITE_RECTS = [...HARBOR_OFFSHORE_OBSTACLES.flatMap(obstacle => obstacle.spriteRects || []), ...RUNIC_TIDE_TERRACE_SPRITE_RECTS];

// The water-clearance table. A cell (one tile) lists the only obstacles that
// can be nearest to a point inside it, so a clearance query measures those few
// (most of the sea has none) and still answers exactly. Every distance but an
// oval's changes by at most the distance moved, so from the cell's centre none
// is off by more than its half diagonal. One table per field, so per water
// mask; each cell is worked out on its first query.
const CLEARANCE_CELL_REACH = Math.SQRT1_2 + 1e-6;
const CLEARANCE_TABLE_MIN = -32;
const CLEARANCE_TABLE_SIZE = 128;
const OPEN_CELL = Object.freeze({ solid: false, open: true });
const SOLID_CELL = Object.freeze({ solid: true, open: false });

function buildClearanceCell(isLand, fx, fy) {
    if (isLand(fx, fy)) return SOLID_CELL;
    const reach = HARBOR_WATER_REACH;
    const cx = fx + 0.5;
    const cy = fy + 0.5;
    const wx = tileWorldX(cx, cy);
    const wy = tileWorldY(cx, cy);
    const near = [];
    // No point of the cell is further than this from its nearest obstacle.
    let furthest = reach;
    const consider = (kind, item, distance) => {
        if (distance - CLEARANCE_CELL_REACH >= reach) return;
        furthest = Math.min(furthest, distance + CLEARANCE_CELL_REACH);
        near.push({ kind, item, nearest: distance - CLEARANCE_CELL_REACH });
    };
    for (let iy = fy - reach; iy <= fy + reach; iy++) {
        for (let ix = fx - reach; ix <= fx + reach; ix++) {
            if (!isLand(ix, iy)) continue;
            const tile = { ix, iy };
            consider('land', tile, landTileClearance(tile, cx, cy));
        }
    }
    for (const rect of FIELD_RECTS) consider('rects', rect, tileRectClearance(rect, cx, cy));
    for (const rect of FIELD_SPRITE_RECTS) consider('sprites', rect, spriteRectClearanceTiles(rect, wx, wy));
    for (const buoy of HARBOR_BUOY_OBSTACLES) consider('buoys', buoy, buoyClearance(buoy, cx, cy));
    const cell = { solid: false, open: false, land: [], rects: [], sprites: [], buoys: [], ovals: [] };
    for (const { kind, item, nearest } of near) if (nearest <= furthest) cell[kind].push(item);
    for (const oval of FIELD_OVALS) {
        // The least normalized radius in the cell, times the least rim.
        const r = Math.hypot((wx - oval.centerX) / oval.radiusX, (wy - oval.centerY) / oval.radiusY)
            - Math.max(TILE_HALF_WIDTH / oval.radiusX, TILE_HALF_HEIGHT / oval.radiusY);
        const rim = Math.min(oval.radiusX, 2 * oval.radiusY) / HARBOR_GROUND_PX_PER_TILE;
        if ((r - 1) * rim <= furthest + 1e-6) cell.ovals.push(oval);
    }
    return near.length || cell.ovals.length ? cell : OPEN_CELL;
}

function landTileClearance(tile, tileX, tileY) {
    const dx = Math.max(tile.ix - tileX, 0, tileX - tile.ix - 1);
    const dy = Math.max(tile.iy - tileY, 0, tileY - tile.iy - 1);
    return Math.hypot(dx, dy);
}

function buildHarborWaterField(land) {
    const reach = HARBOR_WATER_REACH;
    const isLand = (ix, iy) => ix >= 0 && iy >= 0 && ix < MAP_SIZE && iy < MAP_SIZE && land[iy * MAP_SIZE + ix] === 1;
    const cells = new Array(CLEARANCE_TABLE_SIZE * CLEARANCE_TABLE_SIZE);
    const cellAt = (fx, fy) => {
        const col = fx - CLEARANCE_TABLE_MIN;
        const row = fy - CLEARANCE_TABLE_MIN;
        if (!(col >= 0 && row >= 0 && col < CLEARANCE_TABLE_SIZE && row < CLEARANCE_TABLE_SIZE)) return buildClearanceCell(isLand, fx, fy);
        return (cells[row * CLEARANCE_TABLE_SIZE + col] ||= buildClearanceCell(isLand, fx, fy));
    };
    // Ground tiles from (tileX, tileY) to the nearest land, capped at `reach`
    // (0 on land).
    const clearance = (tileX, tileY) => {
        if (Number.isNaN(tileX + tileY)) return NaN;
        const cell = cellAt(Math.floor(tileX), Math.floor(tileY));
        if (cell.open) return reach;
        if (cell.solid) return 0;
        let best = reach;
        for (const tile of cell.land) best = Math.min(best, landTileClearance(tile, tileX, tileY));
        for (const rect of cell.rects) best = Math.min(best, tileRectClearance(rect, tileX, tileY));
        for (const buoy of cell.buoys) best = Math.min(best, buoyClearance(buoy, tileX, tileY));
        for (const oval of cell.ovals) best = Math.min(best, ovalClearanceTiles(oval, tileX, tileY));
        if (cell.sprites.length) {
            const x = tileWorldX(tileX, tileY);
            const y = tileWorldY(tileX, tileY);
            for (const rect of cell.sprites) best = Math.min(best, spriteRectClearanceTiles(rect, x, y));
        }
        return Math.max(0, best);
    };
    const field = {
        version: _waterFieldVersion,
        isLand,
        clearance,
        // Required clearance at distance `u` along a leg of length `len`: the
        // ends may sit as tight as their own clearance allows (`aOpen`,
        // `bOpen`), and the requirement rises at half a tile per tile to the
        // lane clearance between them.
        legOpen(a, b, aOpen = HARBOR_LANE_CLEARANCE, bOpen = HARBOR_LANE_CLEARANCE, lane = HARBOR_LANE_CLEARANCE) {
            const len = Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY);
            const steps = Math.max(1, Math.ceil(len / 0.1));
            for (let i = 0; i <= steps; i++) {
                const t = i / steps;
                const u = t * len;
                const need = Math.min(lane, aOpen + u * 0.5, bOpen + (len - u) * 0.5);
                if (clearance(a.tileX + (b.tileX - a.tileX) * t, a.tileY + (b.tileY - a.tileY) * t) < need - 1e-6) return false;
            }
            return true;
        },
        segmentClearance(a, b) {
            const len = Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY);
            const steps = Math.max(1, Math.ceil(len / 0.1));
            let min = Infinity;
            for (let i = 0; i <= steps; i++) {
                const t = i / steps;
                min = Math.min(min, clearance(a.tileX + (b.tileX - a.tileX) * t, a.tileY + (b.tileY - a.tileY) * t));
            }
            return min;
        },
        // The nearest point (rings of 0.1 tile) with at least `radius`
        // clearance; within a ring the most open one. Falls back to the most
        // open point seen.
        nearestClear(tile, radius) {
            const tx = Number(tile.tileX);
            const ty = Number(tile.tileY);
            if (clearance(tx, ty) >= radius) return { tileX: tx, tileY: ty };
            let fallback = { tileX: tx, tileY: ty };
            let fallbackClear = clearance(tx, ty);
            for (let ring = 1; ring <= 50; ring++) {
                const r = ring * 0.1;
                const count = Math.max(8, Math.ceil(Math.PI * 2 * r / 0.1));
                let found = null;
                let foundClear = -1;
                for (let i = 0; i < count; i++) {
                    const a = (i / count) * Math.PI * 2;
                    const px = tx + Math.cos(a) * r;
                    const py = ty + Math.sin(a) * r;
                    const c = clearance(px, py);
                    if (c >= radius && c > foundClear) {
                        found = { tileX: px, tileY: py };
                        foundClear = c;
                    }
                    if (c > fallbackClear) {
                        fallback = { tileX: px, tileY: py };
                        fallbackClear = c;
                    }
                }
                if (found) return found;
            }
            return fallback;
        },
    };
    field.lanes = buildLaneGraph(field);
    return field;
}

// ─── Lane graph (Phase 3.3) ──────────────────────────────────────────────────
//
// The channel-centre nodes (HARBOR_LANE_NODES) sit near the top of this
// module, beside the route graph whose waypoints read their tiles.

// Phase 1.2 — the open-sea sail-away corridors. A departure is bound to one
// (its `departExitId`) and sails through every waypoint after its gate, in
// order: the composer keeps them across string-pulling, so no shortcut ever
// cuts back toward the Terrace, the sea stacks, the reef wreck or the beacon
// rock. `gate` is the lane node the corridor opens from (a hull already past
// it joins at the next waypoint).
//   - east (primary pier and release-sloop lane): out of the harbor mouth,
//     round the reef wreck's south, then north-east to world (1760, 976).
//   - ne: north of the reef wreck, east of the sea stacks, to (1920, 640).
//   - se: the south coast lane, south of the beacon rock, to (1280, 1152).
//   - lagoon-ne: out of the lagoon, west of the sea stacks and well clear of
//     the Terrace, to (1792, 512).
export const HARBOR_OPEN_SEA_CORRIDORS = Object.freeze({
    'open-sea.east': Object.freeze({
        id: 'open-sea.east',
        name: 'East Open Sea',
        gate: 'harbor.mouth',
        waypoints: Object.freeze(['harbor.mouth', 'corridor.east-roadstead', 'roadstead.east-far', 'sea.east-far', 'open-sea.east']),
    }),
    'open-sea.ne': Object.freeze({
        id: 'open-sea.ne',
        name: 'North-East Open Sea',
        gate: 'roadstead.east',
        waypoints: Object.freeze(['roadstead.east', 'roadstead.north-east', 'sea.stack-east', 'sea.north-east-far', 'open-sea.ne']),
    }),
    'open-sea.se': Object.freeze({
        id: 'open-sea.se',
        name: 'South-East Open Sea',
        gate: 'coast.south',
        waypoints: Object.freeze(['coast.south', 'sea.south-far', 'sea.south-east-far', 'open-sea.se']),
    }),
    'open-sea.lagoon-ne': Object.freeze({
        id: 'open-sea.lagoon-ne',
        name: 'Lagoon North-East Open Sea',
        gate: 'lagoon.east',
        waypoints: Object.freeze(['lagoon.east', 'sea.north', 'sea.north-clear', 'sea.north-far', 'open-sea.lagoon-ne']),
    }),
});

// The corridor ids, which are also their exit nodes' ids.
export const HARBOR_SEA_EXITS = Object.freeze(Object.keys(HARBOR_OPEN_SEA_CORRIDORS));

// Which corridors a departure may take, by where it moors (first = the
// primary lane): the pier berths and the harbor anchorages, the south coast,
// the northern coastal slots and the lagoon. A departure's route family
// (`departRouteIndex`) picks one, once, in the reducer.
export const HARBOR_CORRIDOR_FAMILIES = Object.freeze({
    pier: Object.freeze(['open-sea.east', 'open-sea.ne', 'open-sea.se']),
    south: Object.freeze(['open-sea.se', 'open-sea.east', 'open-sea.ne']),
    north: Object.freeze(['open-sea.ne', 'open-sea.east']),
    lagoon: Object.freeze(['open-sea.lagoon-ne', 'open-sea.ne']),
});
// Phase 4.2 — the hash range a constructor seeds a ship's fallback
// `laneIndex` from (`hash31(...) % HARBOR_LANE_BAND_COUNT`): the least
// common multiple of every route-band and corridor-family size, so whichever
// list the index later picks from (`routeIndexOf`: index % list.length) each
// entry is equally likely. (The retired four-lane `SEA_LANES` count put half
// of every three-way pick on its first band.)
const gcd = (a, b) => (b ? gcd(b, a % b) : a);
export const HARBOR_LANE_BAND_COUNT = [
    LOCAL_WATER_ROUTE_BANDS.length,
    COMMIT_LAGOON_ROUTE_BANDS.length,
    ...Object.values(HARBOR_CORRIDOR_FAMILIES).map(list => list.length),
].reduce((lcm, size) => (lcm * size) / gcd(lcm, size), 1);
const NORTH_COAST_ANCHORAGES = new Set(['Pharos Reach', 'North Shoal', 'Far North Sea', 'Pharos Bank']);
const SOUTH_COAST_ANCHORAGES = new Set(['Southern Strand', 'Reed Point', 'Wall Tower Bank', 'Strand Shallows', 'Outer Fairway']);

// The corridor family of a mooring: by its anchorage's name when known,
// else by its zone and where it lies.
export function harborCorridorFamily({ anchorageName = '', zone = '', tile = null } = {}) {
    if (NORTH_COAST_ANCHORAGES.has(anchorageName)) return 'north';
    if (SOUTH_COAST_ANCHORAGES.has(anchorageName)) return 'south';
    if (isCommitLagoonZone(zone) || /^Commit Lagoon/.test(anchorageName)) return 'lagoon';
    if (/Pier Berth$/.test(anchorageName)) return 'pier';
    const tileX = Number(tile?.tileX);
    const tileY = Number(tile?.tileY);
    if (Number.isFinite(tileX) && Number.isFinite(tileY)) {
        if (tileX < 27) return 'lagoon';
        if (tileY >= 23.5) return 'south';
        if (tileY < 14 && tileX < 37) return 'north';
    }
    return 'pier';
}

// The Middle Pier's lead-out, just past its head on the channel line: a hull
// still inside the Middle Pier channel sails out through it before any
// corridor turn, so no taut leg clips the South pier's head. A hull already
// outside never sails back toward it.
export const HARBOR_MIDDLE_PIER_LEAD_OUT = Object.freeze({ tileX: 37.2, tileY: 19.85 });
function insideMiddlePierChannel(tile) {
    return tile.tileX > 32.0 && tile.tileX < HARBOR_MIDDLE_PIER_LEAD_OUT.tileX - 0.3
        && tile.tileY > 19.15 && tile.tileY < 20.55;
}

// Arrival entries, out in open sea past the 1920×1080 (z1) frame's eastern
// edge (world x 1440–1600), clear of the reef wreck, the beacon rock and the
// far-sea stations: an arriving fetch, pull or PR cutter reveals out there
// and sails in through the north-east corridor water.
export const HARBOR_INBOUND_ENTRIES = Object.freeze([
    Object.freeze({ tileX: 46.0, tileY: 1.0 }),
    Object.freeze({ tileX: 48.0, tileY: 0.0 }),
    Object.freeze({ tileX: 50.0, tileY: 0.0 }),
]);
const LANE_MAX_LEG = 11;

function buildLaneGraph(field) {
    const nodes = HARBOR_LANE_NODES
        .map(node => ({ ...node, open: Math.min(HARBOR_LANE_CLEARANCE, field.clearance(node.tileX, node.tileY) * 0.9) }))
        .filter(node => node.open > 0.2);
    const edges = nodes.map(() => []);
    for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
            const a = nodes[i];
            const b = nodes[j];
            const length = Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY);
            if (length > LANE_MAX_LEG) continue;
            // A short hop between ridge nodes in a pinch only has to stay as
            // open as its tighter end.
            const open = field.legOpen(a, b, a.open, b.open)
                || (length <= 1.5 && field.segmentClearance(a, b) >= Math.min(a.open, b.open));
            if (!open) continue;
            edges[i].push({ to: j, length });
            edges[j].push({ to: i, length });
        }
    }
    const byId = new Map(nodes.map((node, index) => [node.id, index]));
    return { nodes, edges, byId };
}

function laneEndOpen(field, tile) {
    return Math.min(HARBOR_LANE_CLEARANCE, field.clearance(tile.tileX, tile.tileY) * 0.9);
}

// Dijkstra over the lane graph with the two ends linked in as free points.
// `strict`: null when no lane links the two (no nearest-node joins, no
// unchecked chord), so a corridor composer can recover on its own terms.
function lanePath(field, from, to, strict = false) {
    const { nodes, edges } = field.lanes;
    const fromOpen = laneEndOpen(field, from);
    const toOpen = laneEndOpen(field, to);
    if (fromOpen <= 0 || toOpen <= 0) return null;
    const direct = Math.hypot(to.tileX - from.tileX, to.tileY - from.tileY);
    if (direct <= LANE_MAX_LEG && field.legOpen(from, to, fromOpen, toOpen)) return [from, to];
    const n = nodes.length;
    const START = n;
    const GOAL = n + 1;
    const links = (point, open) => {
        const out = [];
        let nearest = -1;
        let nearestLength = Infinity;
        for (let i = 0; i < n; i++) {
            const length = Math.hypot(nodes[i].tileX - point.tileX, nodes[i].tileY - point.tileY);
            if (length < nearestLength) {
                nearest = i;
                nearestLength = length;
            }
            if (length <= LANE_MAX_LEG && field.legOpen(point, nodes[i], open, nodes[i].open)) out.push({ to: i, length });
        }
        // A point no lane reaches (it should not happen on clamped water)
        // still joins the graph at its nearest node (never when strict).
        if (!out.length && nearest >= 0 && !strict) out.push({ to: nearest, length: nearestLength });
        return out;
    };
    const startLinks = links(from, fromOpen);
    const goalLinks = new Map(links(to, toOpen).map(link => [link.to, link.length]));
    const dist = new Float64Array(n + 2).fill(Infinity);
    const prev = new Int32Array(n + 2).fill(-1);
    const done = new Uint8Array(n + 2);
    dist[START] = 0;
    for (;;) {
        let u = -1;
        for (let i = 0; i < n + 2; i++) if (!done[i] && dist[i] < Infinity && (u < 0 || dist[i] < dist[u])) u = i;
        if (u < 0 || u === GOAL) break;
        done[u] = 1;
        const out = u === START ? startLinks : edges[u];
        for (const { to: v, length } of out) {
            if (dist[u] + length < dist[v]) {
                dist[v] = dist[u] + length;
                prev[v] = u;
            }
        }
        if (u !== START && goalLinks.has(u) && dist[u] + goalLinks.get(u) < dist[GOAL]) {
            dist[GOAL] = dist[u] + goalLinks.get(u);
            prev[GOAL] = u;
        }
    }
    if (prev[GOAL] < 0) return null;
    const path = [];
    for (let v = prev[GOAL]; v !== START && v >= 0; v = prev[v]) path.push(nodes[v]);
    path.reverse();
    return [from, ...path.map(node => ({ tileX: node.tileX, tileY: node.tileY, open: node.open })), to];
}

// Phase 1 fix — the water path between two tiles with every leg verified:
// the lane graph (strict), else each end stepped out to its nearest
// lane-clear water (a step whose segment is checked clear) and the lane graph
// between, else a clearance-weighted grid search over the water field. Returns
// null when no navigable water connects `from` to `to` — no unchecked
// nearest-node join or chord across land is ever emitted.
const GRID_STEP = 0.5;
const GRID_MARGIN = 8;
const GRID_BOUND = Object.freeze({ min: -30, max: MAP_SIZE + 35 });
const STEP_CLEAR = 0.05;

function stepClear(field, a, b) {
    if (Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY) < 1e-9) return field.clearance(a.tileX, a.tileY) > STEP_CLEAR;
    return field.segmentClearance(a, b) > STEP_CLEAR;
}

function verifiedLanePath(field, from, to) {
    if (!Number.isFinite(from?.tileX) || !Number.isFinite(from?.tileY)
        || !Number.isFinite(to?.tileX) || !Number.isFinite(to?.tileY)) return null;
    const direct = lanePath(field, from, to, true);
    if (direct) return direct;
    const fromClear = field.nearestClear(from, HARBOR_LANE_CLEARANCE);
    const toClear = field.nearestClear(to, HARBOR_LANE_CLEARANCE);
    if (stepClear(field, from, fromClear) && stepClear(field, toClear, to)) {
        const mid = lanePath(field, fromClear, toClear, true);
        if (mid) {
            const out = [from];
            for (const point of mid) {
                const last = out[out.length - 1];
                if (Math.hypot(point.tileX - last.tileX, point.tileY - last.tileY) > 1e-6) out.push(point);
            }
            const last = out[out.length - 1];
            if (Math.hypot(to.tileX - last.tileX, to.tileY - last.tileY) > 1e-6) out.push(to);
            return out;
        }
    }
    return gridWaterPath(field, from, to);
}

// A* over a GRID_STEP lattice of the water field, cells kept off land (and a
// tile of comfort preferred), its end links checked clear. Null when no
// water joins the two (an end enclosed by land).
function gridWaterPath(field, from, to, bounds = null) {
    const lo = bounds?.min ?? Math.max(GRID_BOUND.min, Math.floor(Math.min(from.tileX, to.tileX, from.tileY, to.tileY) - GRID_MARGIN));
    const hi = bounds?.max ?? Math.min(GRID_BOUND.max, Math.ceil(Math.max(from.tileX, to.tileX, from.tileY, to.tileY) + GRID_MARGIN));
    const size = Math.floor((hi - lo) / GRID_STEP) + 1;
    const at = (i) => lo + i * GRID_STEP;
    const clearCache = new Float32Array(size * size).fill(-1);
    const clearOf = (ix, iy) => {
        const k = iy * size + ix;
        if (clearCache[k] < 0) clearCache[k] = field.clearance(at(ix), at(iy));
        return clearCache[k];
    };
    const passable = (ix, iy) => ix >= 0 && iy >= 0 && ix < size && iy < size && clearOf(ix, iy) > STEP_CLEAR * 2;
    const nearestCells = (tile) => {
        const cx = Math.round((tile.tileX - lo) / GRID_STEP);
        const cy = Math.round((tile.tileY - lo) / GRID_STEP);
        const out = [];
        for (let r = 0; r <= 4 && !out.length; r++) {
            for (let iy = cy - r; iy <= cy + r; iy++) {
                for (let ix = cx - r; ix <= cx + r; ix++) {
                    if (Math.max(Math.abs(ix - cx), Math.abs(iy - cy)) !== r || !passable(ix, iy)) continue;
                    const cell = { tileX: at(ix), tileY: at(iy) };
                    if (stepClear(field, tile, cell)) out.push(iy * size + ix);
                }
            }
        }
        return out;
    };
    const starts = nearestCells(from);
    const goals = new Set(nearestCells(to));
    if (!starts.length || !goals.size) {
        if (!bounds && (lo > GRID_BOUND.min || hi < GRID_BOUND.max)) return gridWaterPath(field, from, to, GRID_BOUND);
        return null;
    }
    const cost = (ix, iy) => 1 + 2 * Math.max(0, 1 - clearOf(ix, iy));
    const g = new Float64Array(size * size).fill(Infinity);
    const prev = new Int32Array(size * size).fill(-1);
    const closed = new Uint8Array(size * size);
    const heap = [];
    const push = (k, f) => {
        heap.push([f, k]);
        let i = heap.length - 1;
        while (i > 0) {
            const p = (i - 1) >> 1;
            if (heap[p][0] <= heap[i][0]) break;
            [heap[p], heap[i]] = [heap[i], heap[p]];
            i = p;
        }
    };
    const pop = () => {
        const top = heap[0];
        const last = heap.pop();
        if (heap.length) {
            heap[0] = last;
            let i = 0;
            for (;;) {
                const l = 2 * i + 1;
                const r = l + 1;
                let m = i;
                if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
                if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
                if (m === i) break;
                [heap[m], heap[i]] = [heap[i], heap[m]];
                i = m;
            }
        }
        return top;
    };
    const h = (k) => Math.hypot(at(k % size) - to.tileX, at(Math.floor(k / size)) - to.tileY);
    for (const k of starts) {
        g[k] = 0;
        push(k, h(k));
    }
    let found = -1;
    while (heap.length) {
        const [, k] = pop();
        if (closed[k]) continue;
        closed[k] = 1;
        if (goals.has(k)) {
            found = k;
            break;
        }
        const ix = k % size;
        const iy = Math.floor(k / size);
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = ix + dx;
                const ny = iy + dy;
                if (!passable(nx, ny)) continue;
                // A diagonal step never cuts a land corner.
                if (dx && dy && (!passable(ix + dx, iy) || !passable(ix, iy + dy))) continue;
                const nk = ny * size + nx;
                if (closed[nk]) continue;
                const step = Math.hypot(dx, dy) * GRID_STEP * cost(nx, ny);
                if (g[k] + step < g[nk]) {
                    g[nk] = g[k] + step;
                    prev[nk] = k;
                    push(nk, g[nk] + h(nk));
                }
            }
        }
    }
    if (found < 0) {
        if (!bounds && (lo > GRID_BOUND.min || hi < GRID_BOUND.max)) return gridWaterPath(field, from, to, GRID_BOUND);
        return null;
    }
    const cells = [];
    for (let k = found; k >= 0; k = prev[k]) {
        const tileX = at(k % size);
        const tileY = at(Math.floor(k / size));
        cells.push({ tileX, tileY, open: Math.min(HARBOR_LANE_CLEARANCE, field.clearance(tileX, tileY) * 0.9) });
    }
    cells.reverse();
    return [from, ...cells, to];
}

// The longest leg string-pulling may lay (ground tiles): a taut shortcut
// across open sea stays a lane-sized step, never a cross-map chord.
export const HARBOR_TAUT_MAX_LEG = 16;

// Greedy string-pulling: from each point, jump to the farthest later point
// whose leg keeps HARBOR_LANE_COMFORT clearance (or each end's own) and
// stays within HARBOR_TAUT_MAX_LEG. A `mandatory` point (a corridor
// waypoint) is never skipped: no jump reaches past the next one.
function pullTaut(field, points) {
    if (points.length <= 2) return points;
    const openOf = (index) => (index === 0 || index === points.length - 1
        ? laneEndOpen(field, points[index])
        : Math.min(HARBOR_LANE_COMFORT, points[index].open ?? HARBOR_LANE_CLEARANCE));
    const legLength = (a, b) => Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY);
    const out = [points[0]];
    let i = 0;
    while (i < points.length - 1) {
        let limit = points.length - 1;
        for (let k = i + 1; k < points.length - 1; k++) {
            if (points[k].mandatory) {
                limit = k;
                break;
            }
        }
        let j = limit;
        while (j > i + 1 && (legLength(points[i], points[j]) > HARBOR_TAUT_MAX_LEG
            || !field.legOpen(points[i], points[j], openOf(i), openOf(j), HARBOR_LANE_COMFORT))) j--;
        out.push(points[j]);
        i = j;
    }
    return out;
}

// Centripetal Catmull-Rom through `points`, sampled about every 0.3 tile; a
// span whose curve strays nearer land than its chord does keeps the chord.
function smoothPath(field, points) {
    if (points.length <= 2) return points.map(p => ({ tileX: p.tileX, tileY: p.tileY }));
    const out = [{ tileX: points[0].tileX, tileY: points[0].tileY }];
    const knot = (a, b) => Math.sqrt(Math.max(1e-6, Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY)));
    for (let i = 0; i < points.length - 1; i++) {
        const p0 = points[Math.max(0, i - 1)];
        const p1 = points[i];
        const p2 = points[i + 1];
        const p3 = points[Math.min(points.length - 1, i + 2)];
        const len = Math.hypot(p2.tileX - p1.tileX, p2.tileY - p1.tileY);
        const steps = Math.max(1, Math.ceil(len / 0.3));
        const t1 = knot(p0, p1);
        const t2 = t1 + knot(p1, p2);
        const t3 = t2 + knot(p2, p3);
        const at = (t) => {
            const lerp = (a, b, ta, tb) => {
                const w = tb - ta <= 1e-9 ? 0 : (t - ta) / (tb - ta);
                return { tileX: a.tileX + (b.tileX - a.tileX) * w, tileY: a.tileY + (b.tileY - a.tileY) * w };
            };
            const a1 = lerp(p0, p1, 0, t1);
            const a2 = lerp(p1, p2, t1, t2);
            const a3 = lerp(p2, p3, t2, t3);
            const b1 = lerp(a1, a2, 0, t2);
            const b2 = lerp(a2, a3, t1, t3);
            return lerp(b1, b2, t1, t2);
        };
        const chord = Math.min(HARBOR_LANE_CLEARANCE, field.segmentClearance(p1, p2));
        const span = [];
        let ok = true;
        for (let s = 1; s <= steps; s++) {
            const point = s === steps ? { tileX: p2.tileX, tileY: p2.tileY } : at(t1 + (t2 - t1) * (s / steps));
            if (s < steps && field.clearance(point.tileX, point.tileY) < chord - 0.02) ok = false;
            span.push(point);
        }
        if (ok) out.push(...span);
        else {
            for (let s = 1; s <= steps; s++) {
                const t = s / steps;
                out.push({ tileX: p1.tileX + (p2.tileX - p1.tileX) * t, tileY: p1.tileY + (p2.tileY - p1.tileY) * t });
            }
        }
    }
    return out;
}

// The water path between two tiles (start and end exact): lane graph,
// pulled taut, smoothed; null when no navigable water connects them (never
// a land-crossing chord). Cached per field version; callers must not mutate.
export function composeWaterPath(fromTile, toTile) {
    const from = finiteTileOf(fromTile);
    const to = finiteTileOf(toTile);
    if (!from || !to) return null;
    // A path to an open-sea exit always sails its corridor.
    const exitId = corridorExitAt(to);
    if (exitId) return composeCorridorPath(from, exitId);
    const key = `${_waterFieldVersion}|${from.tileX.toFixed(2)},${from.tileY.toFixed(2)}|${to.tileX.toFixed(2)},${to.tileY.toFixed(2)}`;
    if (_pathCache.has(key)) {
        const hit = _pathCache.get(key);
        _pathCache.delete(key);
        _pathCache.set(key, hit);
        return hit;
    }
    const field = harborWaterField();
    const raw = verifiedLanePath(field, from, to);
    const path = raw ? Object.freeze(smoothPath(field, pullTaut(field, raw))) : null;
    _pathCache.set(key, path);
    while (_pathCache.size > PATH_CACHE_LIMIT) _pathCache.delete(_pathCache.keys().next().value);
    return path;
}

// Phase 1 fix — whether a mooring at `tile` (a cutter's hull `clearance`)
// is reachable by water: it lies on water with that clearance, a lane leg
// links it straight into the lane graph (checked clear of land and every
// obstacle at the lane clearance), and every arrival from each open-sea
// entry and every exit along its corridor family keeps clear of land. An
// overflow roadstead berth is only handed out when this holds. Cached per
// field version.
const _mooringConnectCache = new Map();
// A saturated harbor's far rings ask about more moorings than there are paths.
const MOORING_CONNECT_CACHE_LIMIT = 4096;
const MOORING_ROUTE_MIN_CLEARANCE = 0.25;
export function harborMooringConnects(tile, clearance = HARBOR_MOORING_CLEARANCE) {
    const tileX = Number(tile?.tileX);
    const tileY = Number(tile?.tileY);
    if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) return false;
    const key = `${_waterFieldVersion}|${tileX.toFixed(3)},${tileY.toFixed(3)}|${Number(clearance).toFixed(3)}`;
    if (_mooringConnectCache.has(key)) return _mooringConnectCache.get(key);
    const field = harborWaterField();
    const moor = field.nearestClear({ tileX, tileY }, clearance);
    let ok = field.clearance(moor.tileX, moor.tileY) >= clearance - 1e-6;
    if (ok) {
        const open = Math.min(laneEndOpen(field, moor), clearance);
        ok = field.lanes.nodes.some(node => (
            Math.hypot(node.tileX - moor.tileX, node.tileY - moor.tileY) <= LANE_MAX_LEG
            && field.legOpen(moor, node, open, node.open)
        ));
    }
    const routeClear = (path) => {
        if (!Array.isArray(path) || path.length < 2) return false;
        for (let i = 1; i < path.length; i++) {
            if (field.segmentClearance(path[i - 1], path[i]) < MOORING_ROUTE_MIN_CLEARANCE) return false;
        }
        return true;
    };
    if (ok) {
        for (let i = 0; ok && i < HARBOR_INBOUND_ENTRIES.length; i++) ok = routeClear(composeWaterPath(harborInboundEntry(i), moor));
    }
    if (ok) {
        const family = harborCorridorFamily({ tile: moor });
        for (const corridorId of HARBOR_CORRIDOR_FAMILIES[family] || HARBOR_CORRIDOR_FAMILIES.pier) {
            if (!(ok = routeClear(composeCorridorPath(moor, corridorId)))) break;
        }
    }
    _mooringConnectCache.set(key, ok);
    while (_mooringConnectCache.size > MOORING_CONNECT_CACHE_LIMIT) _mooringConnectCache.delete(_mooringConnectCache.keys().next().value);
    return ok;
}

export function harborSeaExit(index = 0) {
    const id = HARBOR_SEA_EXITS[Math.abs(Math.floor(Number(index) || 0)) % HARBOR_SEA_EXITS.length];
    const node = HARBOR_LANE_NODES.find(item => item.id === id);
    return { tileX: node.tileX, tileY: node.tileY };
}

export function harborInboundEntry(index = 0) {
    const entry = HARBOR_INBOUND_ENTRIES[Math.abs(Math.floor(Number(index) || 0)) % HARBOR_INBOUND_ENTRIES.length];
    return { tileX: entry.tileX, tileY: entry.tileY };
}

// The corridor whose exit node lies at `tile`, or null.
function corridorExitAt(tile) {
    for (const id of HARBOR_SEA_EXITS) {
        const node = HARBOR_LANE_NODES.find(item => item.id === id);
        if (Math.abs(node.tileX - tile.tileX) < 1e-9 && Math.abs(node.tileY - tile.tileY) < 1e-9) return id;
    }
    return null;
}

function routeIndexOf(ship) {
    return Number.isFinite(Number(ship?.departRouteIndex))
        ? Number(ship.departRouteIndex)
        : Number(ship?.laneIndex || 0);
}

function finiteTileOf(tile) {
    const tileX = Number(tile?.tileX);
    const tileY = Number(tile?.tileY);
    return Number.isFinite(tileX) && Number.isFinite(tileY) ? { tileX, tileY } : null;
}

// The open-sea corridor a departure sails: the one the reducer bound
// (`departExitId`), else its mooring's family (HARBOR_CORRIDOR_FAMILIES)
// picked by its route family index.
export function departureCorridorId(ship = {}, startTile = null) {
    // Phase 3 fix (Astra #1) — a hull out and home on a rejected or
    // cancelled push sails the corridor its verified return was bound to.
    if ((ship?.status === 'rejecting' || ship?.status === 'cancelling') && HARBOR_OPEN_SEA_CORRIDORS[ship?.boomerangExitId]) {
        return ship.boomerangExitId;
    }
    if (HARBOR_OPEN_SEA_CORRIDORS[ship?.departExitId]) return ship.departExitId;
    // The release sloop always stands out along the primary east lane.
    if (ship?.releaseSail || String(ship?.id || '').startsWith('release-sail:')) return HARBOR_CORRIDOR_FAMILIES.pier[0];
    const tile = finiteTileOf(startTile) || finiteTileOf(ship?.sortieFrom) || finiteTileOf(ship?.departFromTile);
    const family = harborCorridorFamily({
        anchorageName: ship?.anchorageName || '',
        zone: ship?.departWaterZone || ship?.waitingZone || '',
        tile,
    });
    const list = HARBOR_CORRIDOR_FAMILIES[family] || HARBOR_CORRIDOR_FAMILIES.pier;
    return list[Math.abs(Math.floor(routeIndexOf(ship) || 0)) % list.length];
}

// The mandatory waypoints a hull at `from` sails through on `corridor`:
// the Middle Pier lead-out while it is still inside that channel, then every
// corridor waypoint from the gate on. A leading waypoint the hull is already
// past (the next one lies nearer the hull than to it, or nearer the hull
// than it does) is dropped, so no hull sails back toward the harbor to
// rejoin its corridor.
function corridorMandatoryPoints(field, from, corridor) {
    const nodeOf = (id) => {
        const index = field.lanes.byId.get(id);
        const node = index === undefined ? HARBOR_LANE_NODES.find(item => item.id === id) : field.lanes.nodes[index];
        return { tileX: node.tileX, tileY: node.tileY, open: node.open ?? HARBOR_LANE_CLEARANCE, mandatory: true, id };
    };
    const points = corridor.waypoints.map(nodeOf);
    const distance = (a, b) => Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY);
    while (points.length > 1 && (
        distance(from, points[1]) < distance(points[0], points[1])
        || distance(from, points[0]) > distance(from, points[1])
    )) points.shift();
    if (insideMiddlePierChannel(from)) {
        points.unshift({ ...HARBOR_MIDDLE_PIER_LEAD_OUT, open: laneEndOpen(field, HARBOR_MIDDLE_PIER_LEAD_OUT), mandatory: true, id: 'harbor.middle-pier-lead-out' });
    }
    return points;
}

// The water path from a tile out along an open-sea corridor to its exit:
// the lane graph to the first mandatory waypoint (strict: no unchecked
// chord), then every corridor waypoint in order, pulled taut between them
// (never past one) and smoothed. Returns null when disconnected from the
// corridor (never a land-crossing chord). Cached per field version; callers
// must not mutate.
export function composeCorridorPath(fromTile, corridorId) {
    const from = finiteTileOf(fromTile);
    if (!from) return null;
    const corridor = HARBOR_OPEN_SEA_CORRIDORS[corridorId] || HARBOR_OPEN_SEA_CORRIDORS[HARBOR_SEA_EXITS[0]];
    const key = `${_waterFieldVersion}|${corridor.id}|${from.tileX.toFixed(2)},${from.tileY.toFixed(2)}`;
    if (_pathCache.has(key)) {
        const hit = _pathCache.get(key);
        _pathCache.delete(key);
        _pathCache.set(key, hit);
        return hit;
    }
    const field = harborWaterField();
    const mandatory = corridorMandatoryPoints(field, from, corridor);
    // A start no lane reaches (a mooring tighter than a lane) first steps
    // out to the nearest lane-clear water, every step verified.
    const head = verifiedLanePath(field, from, mandatory[0]);
    if (!head) {
        _pathCache.set(key, null);
        while (_pathCache.size > PATH_CACHE_LIMIT) _pathCache.delete(_pathCache.keys().next().value);
        return null;
    }
    const points = head.slice(0, -1).map((point, i) => (i ? { ...point, mandatory: false } : point));
    for (let i = 0; i < mandatory.length; i++) {
        points.push(mandatory[i]);
        const next = mandatory[i + 1];
        if (!next || field.legOpen(mandatory[i], next, mandatory[i].open, next.open)) continue;
        // Two waypoints no single lane joins (the lead-out and a gate):
        // the lane graph between them.
        const between = verifiedLanePath(field, mandatory[i], next);
        if (!between) {
            _pathCache.set(key, null);
            while (_pathCache.size > PATH_CACHE_LIMIT) _pathCache.delete(_pathCache.keys().next().value);
            return null;
        }
        for (const point of between.slice(1, -1)) points.push({ ...point, mandatory: false });
    }
    const path = Object.freeze(smoothPath(field, pullTaut(field, points)));
    _pathCache.set(key, path);
    while (_pathCache.size > PATH_CACHE_LIMIT) _pathCache.delete(_pathCache.keys().next().value);
    return path;
}

// An arrival: from the open-sea entry through the lane graph to the ship's
// mooring (departures use composeWaterRouteTiles out along a corridor).
export function composeInboundRouteTiles(dockTile, ship, routeData = null) {
    const bands = routeBandsFromData(routeData, ship);
    const routeIndex = routeIndexOf(ship);
    const band = bands[Math.abs(routeIndex) % bands.length] || bands[0];
    return composeWaterPath(harborInboundEntry(band.exitIndex ?? routeIndex), dockTile);
}

// A departure: from the ship's mooring out along its open-sea corridor
// (departureCorridorId) to that corridor's exit.
export function composeWaterRouteTiles(startTile, ship, routeData = null) {
    return composeCorridorPath(startTile, departureCorridorId(ship, startTile));
}

// The corridor (a HARBOR_SEA_EXITS id) a departure is bound to: the one
// composeWaterRouteTiles steers it to. The reducer records it on the ship
// once per sortie so the renderer never re-binds a hull under way.
export function departureExitId(ship, routeData = null) {
    return departureCorridorId(ship);
}

// Where a route leaves the map (an inset of `margin` tiles inside its edge),
// or its end when it never does: finales and summaries anchor here, and the
// horizon leg beyond it is off-screen sea.
export function routeSeaTile(route = [], margin = 1) {
    if (!Array.isArray(route) || !route.length) return null;
    const inside = (p) => p.tileX >= margin && p.tileY >= margin && p.tileX <= MAP_SIZE - 1 - margin && p.tileY <= MAP_SIZE - 1 - margin;
    return routeSeaCrossing(route, inside)?.tile || route[route.length - 1] || null;
}

// Ground distance along a route to where it leaves the map (its length when
// it never does).
export function routeSeaLength(route = []) {
    if (!Array.isArray(route) || route.length < 2) return 0;
    const inside = (p) => p.tileX >= 0 && p.tileY >= 0 && p.tileX <= MAP_SIZE - 1 && p.tileY <= MAP_SIZE - 1;
    return routeSeaCrossing(route, inside)?.distance ?? routeLengthTiles(route);
}

function routeSeaCrossing(route, inside) {
    if (!Array.isArray(route) || route.length < 2) return null;
    let travelled = 0;
    for (let i = 1; i < route.length; i++) {
        const a = route[i - 1];
        const b = route[i];
        const length = Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY);
        if (inside(a) && !inside(b)) {
            let lo = 0;
            let hi = 1;
            for (let k = 0; k < 20; k++) {
                const mid = (lo + hi) / 2;
                if (inside({ tileX: a.tileX + (b.tileX - a.tileX) * mid, tileY: a.tileY + (b.tileY - a.tileY) * mid })) lo = mid;
                else hi = mid;
            }
            return {
                tile: { tileX: a.tileX + (b.tileX - a.tileX) * lo, tileY: a.tileY + (b.tileY - a.tileY) * lo },
                distance: travelled + length * lo,
            };
        }
        travelled += length;
    }
    return null;
}

export function routeLengthTiles(route = []) {
    if (!Array.isArray(route) || route.length < 2) return 0;
    let length = 0;
    for (let i = 1; i < route.length; i++) length += Math.hypot(route[i].tileX - route[i - 1].tileX, route[i].tileY - route[i - 1].tileY);
    return length;
}

export function composeStorageTransferTiles(fromTile, toTile) {
    return composeWaterPath(fromTile, toTile);
}

// ─── Sailing (Phase 3.4) ─────────────────────────────────────────────────────
//
// Cruise speed (ground tiles/s) by tier: small hulls are quicker. A convoy
// sails at its slowest member's speed. A departure accelerates from rest over
// HARBOR_SAIL_ACCEL_MS and then holds cruise to the horizon (no ease-out:
// the ship sails off, it does not stop); its duration is the route length at
// that speed, clamped.
export const HARBOR_SAIL_ACCEL_MS = 4000;
export const HARBOR_SAIL_MIN_MS = 20000;
export const HARBOR_SAIL_MAX_MS = 75000;
const HARBOR_TIER_SPEED = Object.freeze({
    skiff: 0.86, cutter: 0.82, sloop: 0.78, brigantine: 0.74, galleon: 0.7, dreadnought: 0.66, flagship: 0.62,
    stack5: 0.7, stack10: 0.66, stack20: 0.62, stack30: 0.6, stack40: 0.58, stack50: 0.56,
});

export function harborCruiseSpeed(ship = {}) {
    return HARBOR_TIER_SPEED[harborShipTier(ship).key] || 0.7;
}

// Hull length (ground tiles) as convoy spacing sees it.
export function harborHullLengthTiles(ship = {}) {
    return harborShipFootprint(ship) * 0.62;
}

export function harborSailDurationMs(lengthTiles, speed) {
    const accel = HARBOR_SAIL_ACCEL_MS / 1000;
    const raw = (Math.max(0, lengthTiles) / Math.max(0.05, speed) + accel / 2) * 1000;
    return Math.round(clamp(raw, HARBOR_SAIL_MIN_MS, HARBOR_SAIL_MAX_MS));
}

// Distance sailed (tiles) `elapsedMs` into a `durationMs` run of
// `lengthTiles`: rest → cruise over a fixed `accelMs` window, cruise after.
// Phase 1 fix — one integral for planning and sampling: a run shorter than
// its accel window is all ramp (the hull is still gathering way when it
// ends, at the same acceleration a full window would have), never a
// shortened window that collapses its cruise.
export function harborSailDistance(elapsedMs, lengthTiles, durationMs, accelMs = HARBOR_SAIL_ACCEL_MS) {
    const total = Math.max(0.001, durationMs / 1000);
    const accel = Math.max(0.001, accelMs / 1000);
    const t = clamp(elapsedMs / 1000, 0, total);
    if (total < accel) return Math.min(lengthTiles, lengthTiles * (t / total) * (t / total));
    const speed = lengthTiles / Math.max(0.001, total - accel / 2);
    return t < accel ? speed * t * t / (2 * accel) : Math.min(lengthTiles, speed * (t - accel / 2));
}

// The cruise speed (tiles/s) a `durationMs` run of `lengthTiles` holds once
// past its accel window (harborSailDistance's profile); for an all-ramp run,
// the speed its acceleration would reach at the end of a full window.
export function harborSailCruiseSpeed(lengthTiles, durationMs, accelMs = HARBOR_SAIL_ACCEL_MS) {
    const total = Math.max(0.001, durationMs / 1000);
    const accel = Math.max(0.001, accelMs / 1000);
    if (total < accel) return 2 * lengthTiles * accel / (total * total);
    return lengthTiles / Math.max(0.001, total - accel / 2);
}

// The duration (ms, unrounded) of a run of `lengthTiles` from rest at
// `speed` cruise with harborSailDistance's fixed accel window: all ramp when
// the run ends inside it.
export function harborSailRunMs(lengthTiles, speed, accelMs = HARBOR_SAIL_ACCEL_MS) {
    const length = Math.max(0, Number(lengthTiles) || 0);
    if (!(length > 0)) return 0;
    const cruise = Math.max(1e-6, Number(speed) || 0);
    const accel = accelMs / 1000;
    const rampDistance = cruise * accel / 2;
    if (length >= rampDistance) return (length / cruise + accel / 2) * 1000;
    return Math.sqrt(2 * length * accel / cruise) * 1000;
}

// The inverse of harborSailDistance: ms into the run at which the hull has
// sailed `distanceTiles` (clamped to the run).
export function harborSailTimeAtDistance(distanceTiles, lengthTiles, durationMs, accelMs = HARBOR_SAIL_ACCEL_MS) {
    const total = Math.max(0.001, durationMs / 1000);
    if (!(lengthTiles > 0)) return 0;
    const d = clamp(distanceTiles, 0, lengthTiles);
    const accel = Math.max(0.001, accelMs / 1000);
    if (total < accel) return Math.min(total, total * Math.sqrt(d / lengthTiles)) * 1000;
    const speed = harborSailCruiseSpeed(lengthTiles, durationMs, accelMs);
    const accelDistance = speed * accel / 2;
    const t = d < accelDistance
        ? Math.sqrt(2 * accel * d / Math.max(1e-9, speed))
        : d / Math.max(1e-9, speed) + accel / 2;
    return Math.min(total, t) * 1000;
}

// A moored hull's screen size (world px, from its tier's strip width): half
// its hull's width, and its body's height above the waterline (sails and
// masts may rise over what lies behind it; the body may not).
export function harborHullHalfWidthPx(ship = {}) {
    return Math.round((Number(harborShipTier(ship).screenWidth) || 40) * 0.5);
}

export function harborHullBodyPx(ship = {}) {
    return Math.round(10 + (Number(harborShipTier(ship).screenWidth) || 40) * 0.15);
}

// World px a pier deck (and the quay) stands above the water, and how far each
// pier's south-side pilings extend below its deck edge on screen (measured from
// building.harbor: North 4 px, Middle 0 px, South 5 px). The North pier
// flagpole rises over its outer deck; plates always avoid it, while hulls north
// of the pier sit behind it in depth order.
export const HARBOR_PIER_DECK_LIFT_PX = 12;
export const HARBOR_PIER_PILING_DROP_PX = 4;
const HARBOR_PIER_PILING_DROP = Object.freeze({
    North: 4,
    Middle: 0,
    South: 5,
});
const HARBOR_PIER_FLAGPOLE = Object.freeze({
    name: 'North Flagpole',
    rect: Object.freeze({ x0: 34.85, x1: 35.5, y0: 16.15, y1: 16.75 }),
    lift: 88,
    drop: 0,
});
// The waterside buildings' lower walls (world px above their footprint) a
// hull body standing in front of them must not cover.
const HARBOR_WALL_LIFT_PX = 48;
const WATERSIDE_BUILDINGS = new Set(['harbor', 'watchtower']);

// A moored hull's body on screen (world px): its strip's width across, its
// body's height above the waterline (sails and masts may rise over what
// lies behind it; the body may not).
export function hullScreenBox(world, entry = {}) {
    const half = Number(entry.hullHalfPx) || 12;
    const body = Number(entry.hullBodyPx) || 14;
    return { x0: world.x - half, x1: world.x + half, y0: world.y - body, y1: world.y + 1 };
}

function boxesOverlap(a, b) {
    return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

// The screen silhouette of a tile rectangle raised `lift` px and dropped
// `drop` px below water level (pier pilings): the convex hull of its corners.
function prismPolygon(rect, lift, drop = 0) {
    const corners = [[rect.x0, rect.y0], [rect.x1, rect.y0], [rect.x1, rect.y1], [rect.x0, rect.y1]];
    const points = [];
    for (const [tx, ty] of corners) {
        const w = toWorld(tx, ty);
        points.push([w.x, w.y + drop], [w.x, w.y - lift]);
    }
    points.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lower = [];
    for (const p of points) {
        while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
        lower.push(p);
    }
    const upper = [];
    for (const p of [...points].reverse()) {
        while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
        upper.push(p);
    }
    return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

// Separating-axis test: an axis-aligned box against a convex polygon. The
// polygon's extent along each axis is worked out once (`polygonAxes`), the
// screen axes first: they part almost every hull from almost every pier.
const _polygonAxes = new WeakMap();
function polygonAxes(poly) {
    let axes = _polygonAxes.get(poly);
    if (axes) return axes;
    axes = [[1, 0], [0, 1], ...poly.map((a, i) => {
        const b = poly[(i + 1) % poly.length];
        return [b[1] - a[1], a[0] - b[0]];
    })].map(([ax, ay]) => {
        let min = Infinity;
        let max = -Infinity;
        for (const [x, y] of poly) {
            const d = x * ax + y * ay;
            min = Math.min(min, d);
            max = Math.max(max, d);
        }
        return { ax, ay, min, max };
    });
    _polygonAxes.set(poly, axes);
    return axes;
}

function boxHitsPolygon(box, poly) {
    for (const { ax, ay, min, max } of polygonAxes(poly)) {
        const boxMin = (ax >= 0 ? box.x0 : box.x1) * ax + (ay >= 0 ? box.y0 : box.y1) * ay;
        const boxMax = (ax >= 0 ? box.x1 : box.x0) * ax + (ay >= 0 ? box.y1 : box.y0) * ay;
        if (max <= boxMin || boxMax <= min) return false;
    }
    return true;
}

let _harborObstaclePolygons = null;
let _harborObstacleBounds = null;
// Screen silhouettes a moored hull body (and harbor plates) must keep clear
// of: every pier deck padded for its end-posts and pilings, the North pier
// flagpole, the quay, and the lower walls of the waterside buildings.
export function harborObstaclePolygons() {
    if (_harborObstaclePolygons) return _harborObstaclePolygons;
    const out = HARBOR_PIER_DECKS.map((deck) => {
        const isPier = deck.name !== 'Quay';
        // Pad x1 only so pier-head end-posts stay clear without closing the
        // between-pier channels. Pilings drop below the south edge (y1) only
        // and are tested only for hulls moored south of that pier.
        const padded = isPier
            ? { x0: deck.x0, x1: deck.x1 + 0.3, y0: deck.y0, y1: deck.y1 }
            : deck;
        const pilingDrop = isPier ? (HARBOR_PIER_PILING_DROP[deck.name] ?? HARBOR_PIER_PILING_DROP_PX) : 0;
        const deckPoly = prismPolygon(padded, HARBOR_PIER_DECK_LIFT_PX, 0);
        return {
            name: deck.name,
            rect: padded,
            pier: isPier,
            deckPoly,
            poly: pilingDrop > 0 ? prismPolygon(padded, HARBOR_PIER_DECK_LIFT_PX, pilingDrop) : deckPoly,
        };
    });
    out.push({
        name: HARBOR_PIER_FLAGPOLE.name,
        rect: HARBOR_PIER_FLAGPOLE.rect,
        poly: prismPolygon(HARBOR_PIER_FLAGPOLE.rect, HARBOR_PIER_FLAGPOLE.lift, HARBOR_PIER_FLAGPOLE.drop),
        flagpole: true,
    });
    for (const building of BUILDING_DEFS) {
        if (!WATERSIDE_BUILDINGS.has(building.type)) continue;
        const rect = { x0: building.x, x1: building.x + building.width, y0: building.y, y1: building.y + building.height };
        out.push({ name: building.type, rect, poly: prismPolygon(rect, HARBOR_WALL_LIFT_PX), building: true });
    }
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const obstacle of out) {
        for (const [px, py] of obstacle.poly) {
            if (px < x0) x0 = px;
            if (px > x1) x1 = px;
            if (py < y0) y0 = py;
            if (py > y1) y1 = py;
        }
    }
    _harborObstacleBounds = { x0, x1, y0, y1 };
    _harborObstaclePolygons = out;
    return out;
}

/** True when a world-px box intersects a padded Harbor pier deck or flagpole polygon. */
export function boxHitsHarborPierPolygons(box) {
    for (const obstacle of harborObstaclePolygons()) {
        if (obstacle.building) continue;
        if (boxHitsPolygon(box, obstacle.poly)) return true;
    }
    return false;
}

function hullClearsPiersAt(wx, wy, tileX, tileY, half, body) {
    const obstacles = harborObstaclePolygons();
    const bounds = _harborObstacleBounds;
    if (wx + half <= bounds.x0 || wx - half >= bounds.x1
        || wy + 1 <= bounds.y0 || wy - body >= bounds.y1) return true;
    const box = { x0: wx - half, x1: wx + half, y0: wy - body, y1: wy + 1 };
    for (const obstacle of obstacles) {
        if (obstacle.building && (tileY < obstacle.rect.y0 || tileX < obstacle.rect.x0)) continue;
        if (obstacle.flagpole && tileY < obstacle.rect.y0) continue;
        const poly = obstacle.pier && tileY <= obstacle.rect.y1 ? obstacle.deckPoly : obstacle.poly;
        if (boxHitsPolygon(box, poly)) return false;
    }
    return true;
}

// True when a hull moored at world (x, y) keeps its body clear of every
// pier, the quay and the waterside walls on screen, whether they stand in
// front of it or behind it. A hull wholly behind a building or pier flagpole
// (north or west of its footprint) is the depth sort's to hide, and pier
// pilings are tested only for hulls moored south of that pier.
export function hullClearsPiers(world, entry = {}) {
    const half = Number(entry.hullHalfPx) || 12;
    const body = Number(entry.hullBodyPx) || 14;
    const obstacles = harborObstaclePolygons();
    const bounds = _harborObstacleBounds;
    if (world.x + half <= bounds.x0 || world.x - half >= bounds.x1
        || world.y + 1 <= bounds.y0 || world.y - body >= bounds.y1) return true;
    const tile = toTile(world.x, world.y);
    return hullClearsPiersAt(world.x, world.y, tile.tileX, tile.tileY, half, body);
}

// Ground clearance (tiles) a moored hull keeps from land, by tier: never
// under HARBOR_MOORING_CLEARANCE, so no fleet moors in a channel too narrow
// for the lanes to reach it.
export const HARBOR_MOORING_CLEARANCE = 0.6;
export function harborHullClearance(ship = {}) {
    const width = Number(harborShipTier(ship).screenWidth) || 40;
    return Math.max(HARBOR_MOORING_CLEARANCE, 0.12 + 0.36 * width / HARBOR_GROUND_PX_PER_TILE);
}

// The largest hulls never berth inside a pier channel: they moor on the
// berth's line past the pier heads.
const PIER_OUTSIDE_TIERS = new Set(['flagship', 'dreadnought', 'stack10', 'stack20', 'stack30', 'stack40', 'stack50']);
export function harborBerthsOutsidePiers(ship = {}) {
    return PIER_OUTSIDE_TIERS.has(harborShipTier(ship).key);
}

// v0.23 A2 — the repo's lead ship (repoDockIndex/departSquadIndex 0) carries a
// commit-count-class hull sized by the whole fleet; every other commit sails as
// an individual skiff.
export function harborFleetCount(ship = {}) {
    return Math.max(
        1,
        Number(ship.repoTotalDockCount || 0),
        Number(ship.repoDockCount || 0),
        Number(ship.squadShipCount || 0),
        Number(ship.repoDockVisibleCount || 0)
    );
}

export function harborShipPackSize(ship = {}) {
    const visualPackSize = Number(ship.visualPackSize);
    if (Number.isFinite(visualPackSize) && visualPackSize > 1) {
        return Math.max(1, Math.min(MAX_HARBOR_SHIP_PACK_SIZE, Math.round(visualPackSize)));
    }
    if (ship.status === 'docked') {
        const repoIndex = Number.isFinite(Number(ship.repoDockIndex))
            ? Math.max(0, Number(ship.repoDockIndex))
            : 0;
        if (repoIndex !== 0) return 1;
        return Math.max(1, Math.min(MAX_HARBOR_SHIP_PACK_SIZE, harborFleetCount(ship)));
    }
    if (ship.status === 'departing') {
        // Phase 3.1 — a hull with no frozen tier sizes by its place in its
        // own lane (departLaneIndex), never the whole push.
        const lane = Number.isFinite(Number(ship.departLaneIndex));
        const indexValue = lane ? ship.departLaneIndex : ship.departSquadIndex;
        const departIndex = Number.isFinite(Number(indexValue))
            ? Math.max(0, Number(indexValue))
            : 0;
        if (departIndex !== 0) return 1;
        const squadCount = Math.max(1, Number((lane ? ship.departLaneCount : ship.departSquadCount) || 0));
        return Math.max(1, Math.min(MAX_HARBOR_SHIP_PACK_SIZE, squadCount));
    }
    const repoIndex = Number.isFinite(Number(ship.repoDockIndex))
        ? Math.max(0, Number(ship.repoDockIndex))
        : 0;
    if (repoIndex !== 0) return 1;
    return Math.max(1, Math.min(MAX_HARBOR_SHIP_PACK_SIZE, harborFleetCount(ship)));
}

// ─── Roadstead moorings (Phase 3.2) ──────────────────────────────────────────
//
// Moored PR cutters and inbound fetch hulls share the outer roadsteads. Every
// candidate mooring is checked against the real cutter art, not a nominal
// box: its upright frame (`prop.harborShip.cutter`, 42 x 49 px, waterline
// pivot at (20, 45); its mirrored view pivots at x = 21) and its hull body
// (42 x 17 px above the waterline). Two moored cutters never share a frame
// texel, and every mooring stands HARBOR_ROADSTEAD_BUOY_SEPARATION from a
// buoy's centre (its 0.55 t circle plus a 0.7 t gap).
export const HARBOR_CUTTER_FRAME_PX = Object.freeze({ width: 42, height: 49, anchorX: 20, anchorY: 45 });
// Phase 3 fix (Astra #9) — a moored hull swings at anchor (HarborTraffic:
// ±2 px across, ±1 px along) and its drawn position rounds to whole pixels:
// every mooring box is padded by both, so two moorings never touch even
// under opposing maximum swing.
export const HARBOR_ANCHOR_SWING_PX = Object.freeze({ x: 2, y: 1 });
export const HARBOR_PIXEL_ROUNDING_PX = 1;
export const HARBOR_MOORING_PAD_PX = Object.freeze({
    x: HARBOR_ANCHOR_SWING_PX.x + HARBOR_PIXEL_ROUNDING_PX,
    y: HARBOR_ANCHOR_SWING_PX.y + HARBOR_PIXEL_ROUNDING_PX,
});
export function padMooringBox(box, pad = HARBOR_MOORING_PAD_PX) {
    return { x0: box.x0 - pad.x, x1: box.x1 + pad.x, y0: box.y0 - pad.y, y1: box.y1 + pad.y };
}
export const HARBOR_CUTTER_BODY_PX = Object.freeze({ width: 42, height: 17 });
export const HARBOR_ROADSTEAD_BUOY_GAP_TILES = 0.7;
export const HARBOR_ROADSTEAD_BUOY_SEPARATION = HARBOR_BUOY_RADIUS_TILES + HARBOR_ROADSTEAD_BUOY_GAP_TILES;
// The designed lattice: each outer-roadstead anchorage holds this many rows
// (anchorages in fill order, a row further out each lap).
export const HARBOR_ROADSTEAD_DESIGNED_ROWS = 3;

// A moored cutter's whole frame on screen (world px), the union of both
// painted views' pivots, so either view fits inside it.
export function cutterFrameBox(world) {
    const { width, height, anchorX, anchorY } = HARBOR_CUTTER_FRAME_PX;
    const left = Math.max(anchorX, width - 1 - anchorX);
    const right = Math.max(width - anchorX, anchorX + 1);
    return { x0: world.x - left, x1: world.x + right, y0: world.y - anchorY, y1: world.y + (height - anchorY) };
}

// A moored cutter's hull body on screen (world px): hullScreenBox at the
// real cutter's width and body height.
export function cutterBodyBox(world) {
    return hullScreenBox(world, { hullHalfPx: HARBOR_CUTTER_BODY_PX.width / 2, hullBodyPx: HARBOR_CUTTER_BODY_PX.height });
}

// The designed roadstead lattice, in fill order.
export function roadsteadLatticeTiles(rows = HARBOR_ROADSTEAD_DESIGNED_ROWS) {
    const anchorages = HARBOR_SQUAD_ANCHORAGES.filter(anchorage => anchorage.zone === 'outer-roadstead');
    const out = [];
    for (let row = 0; row < rows; row++) {
        for (const anchorage of anchorages) {
            out.push({
                tileX: anchorage.tileX + anchorage.rowDx * row,
                tileY: anchorage.tileY + anchorage.rowDy * row,
                anchorageName: anchorage.name,
                row,
            });
        }
    }
    return out;
}

// Whether a roadstead mooring at `tile` lies on open water at a cutter's
// clearance, HARBOR_ROADSTEAD_BUOY_SEPARATION from every buoy and
// HARBOR_ROADSTEAD_PROP_CLEARANCE from the solid offshore props.
export function roadsteadMooringWaterClear(tile) {
    const field = harborWaterField();
    const clearance = harborHullClearance({ isInbound: true, prShip: true });
    if (field.clearance(tile.tileX, tile.tileY) < clearance) return false;
    for (const buoy of HARBOR_BUOY_OBSTACLES) {
        if (Math.hypot(tile.tileX - buoy.tileX, tile.tileY - buoy.tileY) < HARBOR_ROADSTEAD_BUOY_SEPARATION) return false;
    }
    for (const prop of HARBOR_ROADSTEAD_PROP_OBSTACLES) {
        const dx = Math.max(prop.x0 - tile.tileX, 0, tile.tileX - prop.x1);
        const dy = Math.max(prop.y0 - tile.tileY, 0, tile.tileY - prop.y1);
        if (Math.hypot(dx, dy) < HARBOR_ROADSTEAD_PROP_CLEARANCE) return false;
    }
    return true;
}

// The designated overflow water past the designed lattice: a fixed
// world-px grid one cutter frame (and a texel) apart, so no two overflow
// moorings ever touch, over the open sea east of the harbor mouth, nearest
// the roadsteads first. Only open, buoy- and prop-clear points are listed;
// reachability (harborMooringConnects) is checked as each is handed out.
const ROADSTEAD_OVERFLOW_STEP_PX = Object.freeze({
    x: HARBOR_CUTTER_FRAME_PX.width + 2 + 2 * HARBOR_MOORING_PAD_PX.x,
    y: HARBOR_CUTTER_FRAME_PX.height + 1 + 2 * HARBOR_MOORING_PAD_PX.y,
});
const ROADSTEAD_OVERFLOW_BOUNDS = Object.freeze({ x0: 38.0, x1: 54.0, y0: 9.0, y1: 32.0 });
const ROADSTEAD_OVERFLOW_ORIGIN = Object.freeze({ tileX: 39.2, tileY: 18.6 });
// Phase 3 fix (Astra #7) — when every designated overflow point is held the
// overflow water grows outward over the open sea (east, north and south of
// the designated block, a step at a time, out to the route grid's bound),
// so no allocation ever falls back onto an occupied mooring.
const ROADSTEAD_OVERFLOW_EXPANSION_TILES = 6;
export const HARBOR_ROADSTEAD_OVERFLOW_MAX_LEVEL = 8;
const _roadsteadOverflowLevels = new Map();
function roadsteadOverflowBounds(level = 0) {
    const b = ROADSTEAD_OVERFLOW_BOUNDS;
    const grow = Math.max(0, Math.floor(Number(level) || 0)) * ROADSTEAD_OVERFLOW_EXPANSION_TILES;
    return {
        x0: b.x0,
        x1: Math.min(GRID_BOUND.max - GRID_MARGIN, b.x1 + grow),
        y0: Math.max(GRID_BOUND.min + GRID_MARGIN, b.y0 - grow),
        y1: Math.min(GRID_BOUND.max - GRID_MARGIN, b.y1 + grow),
    };
}
export function roadsteadOverflowTiles(level = 0) {
    const key = Math.max(0, Math.floor(Number(level) || 0));
    const cached = _roadsteadOverflowLevels.get(key);
    if (cached?.version === _waterFieldVersion) return cached.tiles;
    const b = roadsteadOverflowBounds(key);
    const corners = [toWorld(b.x0, b.y0), toWorld(b.x1, b.y0), toWorld(b.x0, b.y1), toWorld(b.x1, b.y1)];
    const wx0 = Math.min(...corners.map(c => c.x));
    const wx1 = Math.max(...corners.map(c => c.x));
    const wy0 = Math.min(...corners.map(c => c.y));
    const wy1 = Math.max(...corners.map(c => c.y));
    const origin = toWorld(ROADSTEAD_OVERFLOW_ORIGIN.tileX, ROADSTEAD_OVERFLOW_ORIGIN.tileY);
    const stepX = ROADSTEAD_OVERFLOW_STEP_PX.x;
    const stepY = ROADSTEAD_OVERFLOW_STEP_PX.y;
    const tiles = [];
    const iStart = Math.floor((wx0 - origin.x) / stepX);
    const jStart = Math.floor((wy0 - origin.y) / stepY);
    for (let j = jStart; origin.y + j * stepY <= wy1; j++) {
        for (let i = iStart; origin.x + i * stepX <= wx1; i++) {
            const tile = toTile(origin.x + i * stepX, origin.y + j * stepY);
            const rounded = { tileX: Math.round(tile.tileX * 1000) / 1000, tileY: Math.round(tile.tileY * 1000) / 1000 };
            if (rounded.tileX < b.x0 || rounded.tileX > b.x1 || rounded.tileY < b.y0 || rounded.tileY > b.y1) continue;
            if (!roadsteadMooringWaterClear(rounded)) continue;
            tiles.push(rounded);
        }
    }
    const o = ROADSTEAD_OVERFLOW_ORIGIN;
    tiles.sort((a, c) => (Math.hypot(a.tileX - o.tileX, a.tileY - o.tileY) - Math.hypot(c.tileX - o.tileX, c.tileY - o.tileY))
        || (a.tileY - c.tileY) || (a.tileX - c.tileX));
    const frozen = Object.freeze(tiles.map(tile => Object.freeze(tile)));
    _roadsteadOverflowLevels.set(key, { version: _waterFieldVersion, tiles: frozen });
    return frozen;
}

// Phase 3 fix (Astra #6) — the cross-population check: a moored cutter at
// `tile` keeps its hull body (padded by swing and rounding) and its berth
// room clear of every visible docked hull in `hulls` (dock layout metas:
// world x/y, hullHalfPx, hullBodyPx, collisionRadius), the very test the
// dock allocator applies to a held cutter mooring, so neither arrival order
// ever overlaps a pier overflow hull and a fetch or PR cutter.
export const HARBOR_CUTTER_COLLISION_RADIUS = 42;
export function inboundMooringObstacle(tile) {
    const world = toWorld(tile.tileX, tile.tileY);
    return {
        x: world.x,
        y: world.y,
        tileX: tile.tileX,
        tileY: tile.tileY,
        hullHalfPx: HARBOR_CUTTER_BODY_PX.width / 2,
        hullBodyPx: HARBOR_CUTTER_BODY_PX.height,
        collisionRadius: HARBOR_CUTTER_COLLISION_RADIUS,
        inboundMooring: true,
    };
}

export function roadsteadMooringClearOfHulls(tile, hulls = []) {
    if (!hulls?.length) return true;
    const cutter = inboundMooringObstacle(tile);
    for (const hull of hulls) {
        if (!hull || !Number.isFinite(Number(hull.x)) || !Number.isFinite(Number(hull.y))) continue;
        if (!hullsKeepRoom(cutter, hull)) return false;
    }
    return true;
}

// Whether a cutter moored at `tile` keeps its whole frame clear of every
// occupied mooring's frame.
export function roadsteadMooringUnoccupied(tile, occupied = []) {
    const box = padMooringBox(cutterFrameBox(toWorld(tile.tileX, tile.tileY)));
    for (const other of occupied) {
        if (!other) continue;
        if (boxesOverlap(box, padMooringBox(cutterFrameBox(toWorld(other.tileX, other.tileY))))) return false;
    }
    return true;
}

// The first free roadstead mooring given the moorings already held: the
// designed lattice in fill order, then the designated overflow water. Every
// candidate (designed or overflow) must be open water at a cutter's
// clearance, buoy- and prop-clear, reachable by a verified lane leg, and
// clear of every occupied cutter frame and docked hull. Returns null when
// every designed and overflow mooring is saturated — never falls back onto
// an occupied or overlapping mooring.
const CUTTER_FRAME_REACH_X = HARBOR_CUTTER_FRAME_PX.width + 2 * HARBOR_MOORING_PAD_PX.x;
const CUTTER_FRAME_REACH_Y = HARBOR_CUTTER_FRAME_PX.height + 2 * HARBOR_MOORING_PAD_PX.y;
const CUTTER_PROBE = Object.freeze({
    hullHalfPx: HARBOR_CUTTER_BODY_PX.width / 2,
    hullBodyPx: HARBOR_CUTTER_BODY_PX.height,
    collisionRadius: HARBOR_CUTTER_COLLISION_RADIUS,
    inboundMooring: true,
});

function buildRoadsteadFrameIndex(held) {
    const buckets = new Map();
    const add = (other) => {
        const wx = tileWorldX(other.tileX, other.tileY);
        const wy = tileWorldY(other.tileX, other.tileY);
        const box = padMooringBox(cutterFrameBox({ x: wx, y: wy }));
        const key = berthBucketKey(berthBucket(wx), berthBucket(wy));
        const bucket = buckets.get(key);
        if (bucket) bucket.push(box);
        else buckets.set(key, [box]);
    };
    for (const other of held) add(other);
    return {
        add,
        free(wx, wy) {
            if (!buckets.size) return true;
            const box = padMooringBox(cutterFrameBox({ x: wx, y: wy }));
            const bx0 = berthBucket(wx - CUTTER_FRAME_REACH_X);
            const bx1 = berthBucket(wx + CUTTER_FRAME_REACH_X);
            const by0 = berthBucket(wy - CUTTER_FRAME_REACH_Y);
            const by1 = berthBucket(wy + CUTTER_FRAME_REACH_Y);
            for (let by = by0; by <= by1; by++) {
                const rowKey = (by + BERTH_BUCKET_BIAS) * BERTH_BUCKET_STRIDE + BERTH_BUCKET_BIAS;
                for (let bx = bx0; bx <= bx1; bx++) {
                    const bucket = buckets.get(rowKey + bx);
                    if (!bucket) continue;
                    for (let i = 0; i < bucket.length; i++) {
                        if (boxesOverlap(box, bucket[i])) return false;
                    }
                }
            }
            return true;
        },
    };
}

function findFreeRoadsteadTile(frameIndex, hullIndex, clearance) {
    for (const slot of roadsteadLatticeTiles()) {
        const tile = { tileX: slot.tileX, tileY: slot.tileY };
        if (!roadsteadMooringWaterClear(tile)) continue;
        const wx = tileWorldX(tile.tileX, tile.tileY);
        const wy = tileWorldY(tile.tileX, tile.tileY);
        if (!frameIndex.free(wx, wy)) continue;
        if (hullIndex && !hullIndex.roomFree(CUTTER_PROBE, wx, wy)) continue;
        if (!harborMooringConnects(tile, clearance)) continue;
        return tile;
    }
    const tried = new Set();
    for (let level = 0; level <= HARBOR_ROADSTEAD_OVERFLOW_MAX_LEVEL; level++) {
        for (const candidate of roadsteadOverflowTiles(level)) {
            const key = `${candidate.tileX},${candidate.tileY}`;
            if (tried.has(key)) continue;
            const wx = tileWorldX(candidate.tileX, candidate.tileY);
            const wy = tileWorldY(candidate.tileX, candidate.tileY);
            if (!frameIndex.free(wx, wy)) continue;
            if (hullIndex && !hullIndex.roomFree(CUTTER_PROBE, wx, wy)) continue;
            tried.add(key);
            const tile = { tileX: candidate.tileX, tileY: candidate.tileY };
            if (!harborMooringConnects(tile, clearance)) continue;
            return tile;
        }
    }
    // Saturated roadstead: reject explicitly rather than overlapping a moored
    // cutter or docked hull.
    return null;
}

function isRoadsteadCutter(ship) {
    if (!ship || (ship.status !== 'arriving' && ship.status !== 'anchored')) return false;
    return ship.arrivingKind === 'fetch' || ship.arrivingKind === 'pr';
}

function retryNullRoadsteadMoorings(state, hulls = []) {
    const ships = state?.ships;
    if (!ships?.values) return 0;
    let stranded = null;
    for (const ship of ships.values()) {
        if (!isRoadsteadCutter(ship) || ship.inboundRoadsteadTile !== null) continue;
        if (Object.isFrozen(ship)) continue;
        stranded ||= [];
        stranded.push(ship);
    }
    if (!stranded) return 0;
    stranded.sort((a, b) => ((Number(a.eventTime) || Number(a.createdAt) || 0) - (Number(b.eventTime) || Number(b.createdAt) || 0))
        || String(a.id || '').localeCompare(String(b.id || '')));
    const occupied = [];
    for (const ship of ships.values()) {
        if (ship.status === 'exiting') {
            const exitTile = finiteTileOf(ship.exitFromTile) || finiteTileOf(ship.inboundRoadsteadTile);
            if (exitTile) occupied.push(exitTile);
            continue;
        }
        if (ship.arrivingKind === 'pr-merge') {
            const mergeTile = finiteTileOf(ship.arrivingToTile);
            if (mergeTile) occupied.push(mergeTile);
            continue;
        }
        if (isRoadsteadCutter(ship)) {
            const tile = finiteTileOf(ship.inboundRoadsteadTile);
            if (tile) occupied.push(tile);
        }
    }
    const clearance = harborHullClearance({ isInbound: true, prShip: true });
    const frameIndex = buildRoadsteadFrameIndex(occupied);
    const validHulls = Array.isArray(hulls)
        ? hulls.filter(hull => hull && Number.isFinite(Number(hull.x)) && Number.isFinite(Number(hull.y)))
        : [];
    const hullIndex = validHulls.length ? new BerthIndex(validHulls) : null;
    let recovered = 0;
    for (const ship of stranded) {
        const tile = findFreeRoadsteadTile(frameIndex, hullIndex, clearance);
        if (!tile) break;
        ship.inboundRoadsteadTile = tile;
        frameIndex.add(tile);
        recovered += 1;
    }
    return recovered;
}

export function roadsteadMooringTile(occupied = [], hulls = []) {
    const clearance = harborHullClearance({ isInbound: true, prShip: true });
    const held = occupied.filter(tile => Number.isFinite(Number(tile?.tileX)) && Number.isFinite(Number(tile?.tileY)));
    const frameIndex = buildRoadsteadFrameIndex(held);
    const validHulls = Array.isArray(hulls)
        ? hulls.filter(hull => hull && Number.isFinite(Number(hull.x)) && Number.isFinite(Number(hull.y)))
        : [];
    const hullIndex = validHulls.length ? new BerthIndex(validHulls) : null;
    return findFreeRoadsteadTile(frameIndex, hullIndex, clearance);
}

// ─── Return reach (Phase 3.1) ────────────────────────────────────────────────
//
// How far (ground tiles along its departure route) a hull behind a rejected
// or cancelled push stands out before it turns home. Never a fraction of
// the distance to the map edge (a roadstead that close to the edge made a
// rejection a 0.29 t hop): a rejected push stands out at least
// HARBOR_BOOMERANG_MIN_REACH_TILES, a cancelled one at least
// HARBOR_CANCEL_MIN_REACH_TILES (each up to its cap where the route runs
// long), clamped to the verified outbound route when that is shorter. Both
// the outbound prefix and the return path from the apex are verified at the
// hull's clearance (capped at the lane clearance the route composer keeps:
// a hull leaving a pier channel sails narrower water than it moors in),
// stepping the apex back until both hold. The reducer persists the result
// on the hull (`boomerangReachTiles` / `cancelReachTiles`) and the renderer
// samples the same apex.
export const HARBOR_BOOMERANG_MIN_REACH_TILES = 3.5;
const HARBOR_BOOMERANG_MAX_REACH_TILES = 6;
export const HARBOR_CANCEL_MIN_REACH_TILES = 2.0;
const HARBOR_CANCEL_MAX_REACH_TILES = 2.6;
const RETURN_REACH_SAMPLE_TILES = 0.1;
const RETURN_REACH_BACKOFF_TILES = 0.25;
// The first and last stretch of a leg (tiles) its mooring may sit tighter
// than a lane: not held to the lane clearance.
const RETURN_REACH_BERTH_TILES = 0.6;

function routeClearAlong(field, route, from, to, required, skipStart = 0, skipEnd = 0) {
    const total = routeLengthTiles(route);
    const end = Math.min(to, total);
    for (let d = Math.max(0, from); d <= end + 1e-9; d += RETURN_REACH_SAMPLE_TILES) {
        if (d < skipStart || d > total - skipEnd) continue;
        const point = sampleRouteTile(route, d);
        if (!point) continue;
        if (field.clearance(point.tileX, point.tileY) < required - 1e-6) return d;
    }
    return Infinity;
}

export function sampleRouteTile(tiles = [], distance = 0) {
    if (!Array.isArray(tiles) || !tiles.length) return null;
    let left = Math.max(0, Number(distance) || 0);
    for (let i = 1; i < tiles.length; i++) {
        const a = tiles[i - 1];
        const b = tiles[i];
        const span = Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY);
        if (left <= span && span > 0) {
            const t = left / span;
            return { tileX: a.tileX + (b.tileX - a.tileX) * t, tileY: a.tileY + (b.tileY - a.tileY) * t };
        }
        left -= span;
    }
    const last = tiles[tiles.length - 1];
    return { tileX: last.tileX, tileY: last.tileY };
}

// `route`: the hull's departure route tiles (from its slip). Options:
// `rejecting` (true: a boomerang; false: a cancelled stand-off), `ship` (its
// hull clearance), `homeTile` (where the return leg ends; the route's start
// by default), `clearance` (the clearance both legs are held to; the hull's,
// capped at the lane clearance, by default). Returns { reachTiles, minTiles,
// outboundTiles, verified, clearance }.
export function harborReturnReach(route = [], { rejecting = true, ship = {}, homeTile = null, clearance = null } = {}) {
    const field = harborWaterField();
    const minTiles = rejecting ? HARBOR_BOOMERANG_MIN_REACH_TILES : HARBOR_CANCEL_MIN_REACH_TILES;
    const maxTiles = rejecting ? HARBOR_BOOMERANG_MAX_REACH_TILES : HARBOR_CANCEL_MAX_REACH_TILES;
    const length = routeLengthTiles(route);
    const required = Number(clearance) > 0 ? Number(clearance) : Math.min(harborHullClearance(ship), HARBOR_LANE_CLEARANCE);
    if (!(length > 0)) return { reachTiles: 0, minTiles, outboundTiles: 0, verified: false, clearance: required };
    // The outbound prefix the hull can sail at that clearance.
    const blockedAt = routeClearAlong(field, route, 0, Math.min(length, maxTiles), required, RETURN_REACH_BERTH_TILES);
    const outboundTiles = Math.min(length, Number.isFinite(blockedAt) ? Math.max(0, blockedAt - RETURN_REACH_SAMPLE_TILES) : length);
    const fraction = routeSeaLength(route) * (rejecting ? 0.5 : 0.3);
    const desired = Math.max(minTiles, Math.min(fraction, maxTiles));
    let reach = Math.min(desired, outboundTiles);
    const home = finiteTileOf(homeTile) || route[0];
    // The return leg from the apex home must hold the same clearance.
    let verified = false;
    for (; reach > 0; reach -= RETURN_REACH_BACKOFF_TILES) {
        const apex = sampleRouteTile(route, reach);
        const back = composeWaterPath(apex, home);
        if (!back) continue;
        const blocked = routeClearAlong(field, back, 0, routeLengthTiles(back), required, RETURN_REACH_BERTH_TILES, RETURN_REACH_BERTH_TILES);
        if (!Number.isFinite(blocked)) {
            verified = true;
            break;
        }
    }
    reach = Math.max(0, reach);
    return { reachTiles: Math.round(reach * 1000) / 1000, minTiles, outboundTiles, verified, clearance: required };
}

export function harborReturnReachTiles(route = [], options = {}) {
    return harborReturnReach(route, options).reachTiles;
}

// Phase 3 fix (Astra #1) — the whole verified return of a hull behind a
// rejected or cancelled push: which open-sea corridor it stands out along
// (`exitId`), from where (`fromTile`), to where it turns home (`homeTile`)
// and how far (`reachTiles`). Its own corridor (`preferredExitId`) comes
// first; when that one cannot give the full minimum reach
// (HARBOR_BOOMERANG_MIN_REACH_TILES / HARBOR_CANCEL_MIN_REACH_TILES) with both
// legs held to the hull's true clearance, the mooring's other corridors are
// tried (its family first, then every other exit), so a Middle Pier hull
// whose south-east lane leaves the channel past the South pier never turns
// at 1.2 t while the east or north-east lane has full clearance. Only when
// no corridor holds the hull's true clearance does the lane clearance stand
// in; when none reaches the minimum at all, the longest verified reach wins.
// The reducer persists the result on the hull and the renderer samples the
// very same corridor and apex.
export function harborReturnPlan(startTile, ship = {}, { rejecting = true, homeTile = null, preferredExitId = null } = {}) {
    const from = finiteTileOf(startTile);
    if (!from) return null;
    const home = finiteTileOf(homeTile) || from;
    const family = harborCorridorFamily({
        anchorageName: ship?.anchorageName || '',
        zone: ship?.departWaterZone || ship?.waitingZone || '',
        tile: from,
    });
    const preferred = HARBOR_OPEN_SEA_CORRIDORS[preferredExitId] ? preferredExitId : departureCorridorId({ ...ship, departExitId: null, boomerangExitId: null }, from);
    const order = [...new Set([preferred, ...(HARBOR_CORRIDOR_FAMILIES[family] || HARBOR_CORRIDOR_FAMILIES.pier), ...HARBOR_SEA_EXITS])];
    const hull = harborHullClearance(ship);
    const lane = Math.min(hull, HARBOR_LANE_CLEARANCE);
    const strictness = hull > lane + 1e-9 ? [hull, lane] : [hull];
    let best = null;
    for (const clearance of strictness) {
        for (const exitId of order) {
            const route = composeCorridorPath(from, exitId);
            if (!route) continue;
            const length = routeLengthTiles(route);
            const reach = harborReturnReach(route, { rejecting, ship, homeTile: home, clearance });
            const plan = { ...reach, exitId, fromTile: { ...from }, homeTile: { ...home }, routeLength: length };
            if (reach.verified && reach.reachTiles >= Math.min(reach.minTiles, length) - 1e-9) return plan;
            if (!best || (reach.verified && !best.verified) || (reach.verified === best.verified && reach.reachTiles > best.reachTiles)) best = plan;
        }
    }
    return best;
}
