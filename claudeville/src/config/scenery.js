// Authored scenery data for the ClaudeVille world.
// All tile coordinates are 0..MAP_SIZE-1 (40-tile grid).
// Polylines are arrays of [tileX, tileY] control points; rasterization is
// performed by SceneryEngine (Bresenham-thickened or quadratic-eased).

// Water polylines. `width` is the half-width in tiles around the centerline.
// `kind` controls visual depth: 'river' is shallow, 'moat' is deeper.
export const WATER_POLYLINES = [
    // Northwest jungle stream: breaks up the old conifer wall with bright
    // lagoon water and gives the upper-left forest a tropical focal point.
    {
        kind: 'river',
        region: 'lagoon',
        surface: 'current',
        weatherProfile: 'lagoon',
        width: 1.35,
        points: [[2, 7], [6, 8], [10, 8], [14, 9], [17, 10]],
    },
    // Forest spring: a bright tropical cascade feeding the northern lagoon.
    {
        kind: 'river',
        region: 'lagoon',
        surface: 'current',
        weatherProfile: 'lagoon',
        width: 1.05,
        points: [[18, 4], [18, 6], [17, 8], [17, 10]],
    },
    // Top-right sea inlet: a broad deep-water body that reads as open water
    // feeding the harbor instead of a defensive moat around the map edge.
    {
        kind: 'sea',
        region: 'sea',
        surface: 'surf',
        weatherProfile: 'openSea',
        width: 6.1,
        points: [[23, 0], [29, 1], [35, 3], [39, 6]],
    },
    {
        kind: 'sea',
        region: 'sea',
        surface: 'surf',
        weatherProfile: 'openSea',
        width: 6.3,
        points: [[39, 3], [36, 9], [35, 15], [35, 22], [37, 29], [39, 34]],
    },
    {
        kind: 'harbor',
        region: 'harbor',
        surface: 'harbor',
        weatherProfile: 'harbor',
        width: 2.6,
        points: [[31, 22], [34, 22], [37, 22], [39, 23]],
    },
    // Main river through City Center. The local narrows shortens the
    // footbridge span before the river drains into the harbor sea.
    {
        kind: 'river',
        region: 'river',
        surface: 'current',
        weatherProfile: 'river',
        width: 2.15,
        points: [[0, 25], [9, 25], [13, 25]],
    },
    {
        kind: 'river',
        region: 'river',
        surface: 'current',
        weatherProfile: 'river',
        width: 1.4,
        points: [[13, 25], [15, 24.5], [21, 24.5], [23, 25]],
    },
    {
        kind: 'river',
        region: 'river',
        surface: 'current',
        weatherProfile: 'river',
        width: 2.15,
        points: [[23, 25], [30, 24], [35, 23], [39, 22]],
    },
];

// Broad authored water masses. These supplement polylines for sea/bay shapes
// where a line stroke would look too rectangular.
export const WATER_BASINS = [
    {
        kind: 'river',
        region: 'lagoon',
        surface: 'current',
        weatherProfile: 'lagoon',
        centerX: 7.6,
        centerY: 8.3,
        radiusX: 5.1,
        radiusY: 3.4,
        edgeNoise: 0.22,
    },
    {
        kind: 'river',
        region: 'lagoon',
        surface: 'current',
        weatherProfile: 'lagoon',
        centerX: 12.4,
        centerY: 5.2,
        radiusX: 3.6,
        radiusY: 2.4,
        edgeNoise: 0.18,
    },
    {
        kind: 'river',
        region: 'lagoon',
        surface: 'current',
        weatherProfile: 'lagoon',
        centerX: 17.4,
        centerY: 10.5,
        radiusX: 4.8,
        radiusY: 3.2,
        edgeNoise: 0.18,
    },
    {
        kind: 'river',
        region: 'lagoon',
        surface: 'current',
        weatherProfile: 'lagoon',
        centerX: 24.8,
        centerY: 7.6,
        radiusX: 3.6,
        radiusY: 2.4,
        edgeNoise: 0.16,
    },
    {
        kind: 'river',
        region: 'river',
        surface: 'current',
        weatherProfile: 'river',
        centerX: 0.8,
        centerY: 25,
        radiusX: 4.2,
        radiusY: 3.3,
        edgeNoise: 0.06,
    },
    {
        kind: 'sea',
        region: 'sea',
        surface: 'surf',
        weatherProfile: 'openSea',
        centerX: 43,
        centerY: 19,
        radiusX: 13.6,
        radiusY: 25,
        edgeNoise: 0.11,
    },
    {
        kind: 'sea',
        region: 'sea',
        surface: 'surf',
        weatherProfile: 'openSea',
        centerX: 38,
        centerY: 3.5,
        radiusX: 13.5,
        radiusY: 9.5,
        edgeNoise: 0.14,
    },
    {
        kind: 'harbor',
        region: 'harbor',
        surface: 'harbor',
        weatherProfile: 'harbor',
        centerX: 37.3,
        centerY: 21.7,
        radiusX: 6.8,
        radiusY: 7.4,
        edgeNoise: 0.16,
    },
    {
        kind: 'harbor',
        region: 'harbor',
        surface: 'harbor',
        weatherProfile: 'harbor',
        centerX: 39.2,
        centerY: 16.2,
        radiusX: 4.8,
        radiusY: 6.4,
        edgeNoise: 0.12,
    },
    {
        kind: 'river',
        region: 'lagoon',
        surface: 'current',
        weatherProfile: 'lagoon',
        centerX: 17,
        centerY: 22,
        radiusX: 1.2,
        radiusY: 1.2,
        edgeNoise: 0.14,
    },
];

// Bridge hints: explicit tile positions where a deck must exist.
// SceneryEngine may auto-place extra crossings when no hints are present, but
// these authored hints intentionally define the visible river crossings: the
// central landmark bridge and the Miner's trestle, each one span sprite
// (`bridge.landmark.${style}.${orientation}`, the deck midpoint as anchor).
// `orientation` is optional; when omitted the engine derives it from neighbor
// water tiles.
//
// Optional per-hint span fields, carried onto every bridge tile and the span
// (SceneryEngine `_addBridgeTile`, IsometricRenderer `_bridgeSpanFromTiles`),
// so a new landmark bridge installs by data: a hint plus its manifest sprite.
// - `deckProfile`: the body lift measured on the sprite, [along, px] pairs
//   (`along` in tiles from the span's centre along its axis, + toward the
//   larger tile coordinate), linear between points and 0 past the ends, so
//   the first and last points are the feet of the stairs and the second and
//   second-to-last the stair tops. Without it the lift is a sine x `deckRise`
//   over the span (`deckRise` also arches the under-deck water shadow and
//   the near-rail slices' sort anchors).
// - `nearRail`: the band of the sprite the near-rail slices repaint in front
//   of bodies on the deck: `inner`/`outer` px across the span (along its cross
//   unit), `top` px above and `bottom` px below its base line, which rides
//   `lift` ([along, px], the rail beam's own height over the water) when
//   given, else `deckProfile`, else the sine. Cut it to the camera-side rail
//   only: a plank or post inside it would cover the feet of a body behind it.
// - `laneOffsetPx`: the two files' offset either side of the walk line
//   (LANE_STEERING.bridgeOffsetPx, 10, without it).
// - `landingLaneOffsetPx`: the two files' offset on the landing tiles at each
//   end of the span (0 without it, tapering to the centerline).
// - `circulationMode`: traffic discipline for the crossing — `'two-way'` for
//   simultaneous opposing files on wide decks, or `'platoon'` for alternating
//   one-way platoons on narrow spans and planks.
// - `treeExclusion` (default true): keep trees off the span and its ramps.
// - `underDeckShadow` (default true): bake the multiply shadow under the deck.
export const BRIDGE_HINTS = [
    // The deck is 3 tiles wide (17..19) x 3 long (23..25); only the center
    // column is walkable. Measured on bridge.landmark.civic.ns (BR-2): the
    // planks stand ~25 px over the water (23 at the north end), ramp smoothly
    // down onto (18,22) in the north and down to ~26.7 in the south; the near
    // rail beam arches ~13 px from mid-span to its south end; the 38–42 px
    // clear oak deck runs under `'two-way'` circulation with opposing files
    // 8 px either side of the walk line (16 world px apart, behind
    // BridgeParapet), narrowing to `landingLaneOffsetPx: 4` (8 world px apart)
    // on the (18,22)/(18,26) landings so files stay separated entering/exiting
    // the stairs while staying inside the narrow stone lantern pillars.
    {
        id: 'central-river-bridge',
        tileX: 18,
        tileY: 24,
        orientation: 'NS',
        style: 'civic',
        widthRadius: 1,
        walkableRadius: 0,
        deckRise: 10,
        deckProfile: [[-2.25, 0], [-1.4, 23], [-1, 25], [1.9, 25], [2.7, 0]],
        nearRail: {
            inner: 21.5,
            outer: 21.5,
            top: 1,
            bottom: 6,
            lift: [[-1.5, 42.3], [-1, 44.5], [-0.5, 46.1], [-0.1, 46.4], [0.3, 44], [0.65, 40.5], [1, 37.4], [1.5, 32.7]],
        },
        laneOffsetPx: 8,
        landingLaneOffsetPx: 4,
        circulationMode: 'two-way',
    },
    // The Miner's trestle (BR-7), the west crossing beside the Mine: deck
    // tiles (7, 23..26), one walkable column. It meets the north bank
    // promenade's river anchor (7, 23), so the archive side reaches the
    // portal grove and the Mine without the central bridge. The id keeps
    // "river": route personalities key on it. Measured on
    // bridge.landmark.rustic.ns: the planks stand 16 px over the water from
    // the north end bent to the south one (rows 22.5..26.5), with half-tile
    // ramps onto the banks (7,22) and (7,27); the near handrail and mid-rail
    // (31 and 23 px over the water on the near posts, 16.8 px across from the
    // walk line) are the rail band; the clear deck (~29.6 px between the
    // posts' inner faces) keeps `laneOffsetPx: 6` with `landingLaneOffsetPx: 0`
    // and runs under `'platoon'` circulation so opposing traffic alternates
    // cleanly across the narrow span.
    // The maples south-east of the Mine keep their places, and the piles stand
    // in open water, so no tree exclusion and no under-deck shadow.
    {
        id: 'west-river-plank',
        tileX: 7,
        tileY: 25,
        orientation: 'NS',
        style: 'rustic',
        widthRadius: 0,
        walkableRadius: 0,
        deckProfile: [[-2.55, 0], [-2, 16], [2, 16], [2.55, 0]],
        nearRail: { inner: 16.8, outer: 16.8, top: 2, bottom: 10, lift: [[-2.05, 31], [2.05, 31]] },
        laneOffsetPx: 6,
        landingLaneOffsetPx: 0,
        circulationMode: 'platoon',
        treeExclusion: false,
        underDeckShadow: false,
    },
];

// Plank crossings: single-file walkable spans drawn per-tile from the
// bridge.ew plank asset (kind 'plank' — no landmark span treatment; NS planks
// mirror bridge.ew horizontally onto integer texels). The pond plank stays EW:
// BridgeLanterns hangs the pending-branch lanterns on its EW deck. Walkability
// only ever *adds* connectivity here, so routing risk is limited to new scenery.
export const PLANK_BRIDGES = [
    {
        id: 'command-pond-plank',
        tileX: 17,
        tileY: 22,
        orientation: 'EW',
    },
    // North farm plank footbridge: spans the west lagoon neck (3,6..9) to
    // connect the Farm, Windmill and north ridge into the village walking loop
    // while staying west of every Harbor lagoon channel and anchorage (x >= 6.8).
    {
        id: 'north-farm-bridge',
        tileX: 3,
        tileY: 7,
        orientation: 'NS',
        // The planks carry over the wet shore tile at each end (3,5 and 3,10).
        landings: true,
    },
];

// Small authored Harbor Master causeway. This is intentionally separate from
// the two landmark river bridges so agents can reach the harbor without
// creating extra town-wide crossings.
export const HARBOR_DOCK_TILES = [
    { tileX: 28, tileY: 19, orientation: 'EW', style: 'causeway' },
    { tileX: 28, tileY: 20, orientation: 'EW', style: 'causeway' },
    { tileX: 29, tileY: 20, orientation: 'EW', style: 'causeway' },
    { tileX: 30, tileY: 20, orientation: 'EW', style: 'causeway' },
    { tileX: 29, tileY: 19, orientation: 'EW', style: 'causeway' },
    { tileX: 30, tileY: 19, orientation: 'EW', style: 'causeway' },
    { tileX: 31, tileY: 19, orientation: 'EW', style: 'causeway' },
    { tileX: 31, tileY: 20, orientation: 'NS', style: 'causeway' },
];

// Large authored forest-floor masses. These sit under the sprite trees and
// make the north map read as one old fantasy woodland instead of isolated
// random props.
export const FOREST_FLOOR_REGIONS = [
    { name: 'northwest-elderwood', centerX: 7.5, centerY: 7.5, radiusX: 9.8, radiusY: 7.2, base: '#2d5a2b', accent: '#5c8b3f', strength: 0.90 },
    { name: 'northern-canopy', centerX: 17.5, centerY: 6.2, radiusX: 13.2, radiusY: 6.4, base: '#28562e', accent: '#659644', strength: 1.00 },
    { name: 'clock-greenwood', centerX: 27.8, centerY: 8.2, radiusX: 9.8, radiusY: 6.6, base: '#2e5835', accent: '#6c9648', strength: 0.80 },
    { name: 'archive-grove', centerX: 8.2, centerY: 14.8, radiusX: 6.2, radiusY: 4.8, base: '#315f32', accent: '#729948', strength: 0.68 },
    { name: 'lighthouse-windbreak', centerX: 30.2, centerY: 10.8, radiusX: 5.8, radiusY: 6.2, base: '#315a36', accent: '#73924c', strength: 0.58 },
    { name: 'central-isle', centerX: 17, centerY: 22, radiusX: 7, radiusY: 6, base: '#2c5a32', accent: '#54753f', strength: 0.55 },
    // The south wildwood's tall stand between the Portal and Mine yards and
    // the sea wall (stops short of both yards and the gate avenue).
    { name: 'south-wildwood', centerX: 7, centerY: 38.6, radiusX: 9, radiusY: 3.2, base: '#2d5a2b', accent: '#5c8b3f', strength: 0.85 },
];

// Tree clusters: procedural woodland regions around the settlement. Each
// region seeds clumps rather than single trees (SceneryEngine.generateTrees):
// `density` (0..1) is the chance a candidate tile becomes a clump centre,
// `clump` is the [min, max] tree count per clump (at least 3 must stand or the
// clump is dropped), `spacing` the minimum tiles between clump centres, and
// `species` the dominant-species weights. Willow is never listed: any tree
// within one tile of fresh water may turn willow, and a willow never stands
// away from water. Poplar is never listed either: it has only a tall sheet,
// so it grows only in TREE_AVENUES rows, where the tall-tree rules are
// checked. SceneryEngine clamps iteration to [0, MAP_SIZE-1], so
// regions may overhang the map edge.
//
// Species by region (W8.3d, AD-P8): birch on the north ridge and the west
// cliff (pale trunks, straw-gold in autumn), maple in the inhabited belt and
// the south woods (scarlet in autumn), so the October woods turn in three
// hue families instead of one russet mass.
//
// `tall` (plan 5.5) is the share of the region's large trees that grow into
// the tall woodland sheets (oak/pine/willow/birch/maple `.tall`, 1.4–2.2× a villager), so
// the outer woods read as forest while the 51-px trees keep the district
// scale. A tree only grows tall where TALL_TREE_RULES allow it. `stand`
// (species in planting order) makes the region a tall stand instead: every
// tree it grew and every clear point inside its ellipse grows tall where the
// rules allow, broad crowns first (SceneryEngine `_growTallStand`), for belts
// too narrow for clumps to land on the few clear sites.
export const TREE_CLUSTERS = [
    // North-west elderwood above the lagoon: the densest mass on the island.
    { name: 'elderwood', centerX: 8, centerY: 2.2, radiusX: 10.5, radiusY: 4.4, density: 0.75, clump: [4, 6], spacing: 2.9, species: { oak: 0.3, birch: 0.35, pine: 0.35 }, tall: 0.75 },
    { name: 'west-cliff', centerX: 1.2, centerY: 9, radiusX: 2.4, radiusY: 4.2, density: 0.7, clump: [3, 5], spacing: 2.6, species: { pine: 0.5, birch: 0.3, oak: 0.2 }, tall: 0.5 },
    // South wildwood along the island's lower rim, clear of the gate avenue:
    // a belt between the Portal and Mine yards and the sea wall, grown as a
    // tall stand so it reads as forest, not a hedge.
    { name: 'south-wildwood', centerX: 9.5, centerY: 38, radiusX: 9.5, radiusY: 3.4, density: 0.8, clump: [4, 7], spacing: 2.9, species: { oak: 0.4, maple: 0.25, pine: 0.35 }, stand: ['oak', 'maple', 'pine'] },
    { name: 'south-rim', centerX: 27, centerY: 38.4, radiusX: 4.6, radiusY: 1.8, density: 0.4, clump: [3, 5], spacing: 3.0, species: { oak: 0.35, maple: 0.25, pine: 0.4 }, tall: 0.45 },
    // Sea-facing pine windbreak on the south-east coast.
    { name: 'coast-windbreak', centerX: 32, centerY: 35, radiusX: 3.4, radiusY: 4.8, density: 0.6, clump: [3, 6], spacing: 2.8, species: { pine: 0.75, oak: 0.25 }, tall: 0.45 },
];

// Where a woodland tree may grow tall (plan 5.5): never within `pathClearance`
// tiles of a path, lane, yard or bridge tile; never within `districtClearance`
// tiles of a landmark's scenery zone (51-px trees keep the district scale);
// two tall oaks at least `spacing` tiles apart (narrower crowns closer, in
// proportion to their width); and never where its crown would hide a
// villager: a body (`villager` = [width, height] world px above the feet)
// standing on any walkable tile behind the trunk may have at most
// `hiddenShare` of its box inside the crown box (FoliageRenderer
// `TREE_SPRITES[…].crown`).
// Clearances relaxed (2026-11-23, operator decision): pathClearance 1.5 -> 1.0,
// districtClearance 2.5 -> 1.2, keeping the hiddenShare 0.25 body-occlusion guard.
export const TALL_TREE_RULES = Object.freeze({
    pathClearance: 1.0,
    districtClearance: 1.2,
    spacing: 1.3,
    villager: Object.freeze([20, 56]),
    hiddenShare: 0.25,
});

// Authored clumps that compose the settlement: they frame districts and water
// edges and leave the ground around every landmark open. `trees` is the clump
// size (2–7); `species` the dominant species (willow only stands within one
// tile of water; elsewhere it falls back to oak); `mix` optional secondary
// weights; `tall` optional opt-in share promoted under TALL_TREE_RULES.
export const TREE_CLUMPS = [
    // Lagoon islet: waterside willows.
    { tileX: 15.5, tileY: 5.6, trees: 2, species: 'willow', tall: 0.7 },
    // West terrace between the lagoon and the Archive (clear of the Archive's
    // sightline): the ridge's birches and evergreen pines running down toward the scholars.
    { tileX: 2.6, tileY: 11.4, trees: 4, species: 'birch', mix: { pine: 0.6, birch: 0.25, oak: 0.15 }, tall: 0.8 },
    { tileX: 10.8, tileY: 12.2, trees: 3, species: 'pine', mix: { maple: 0.55, oak: 0.45 }, tall: 0.75 },
    // River frame: willows and pines on the Archive bank. The Tavern's beer garden
    // keeps its own bank open.
    { tileX: 3.2, tileY: 21.5, trees: 3, species: 'willow', mix: { pine: 0.65, oak: 0.35 }, tall: 0.75 },
    // South meadow copse between the river and the Mine, and the maple/pine clump
    // that frames the gate avenue's approach to the Forge (the inhabited
    // belt's scarlet and evergreen in October).
    { tileX: 9.2, tileY: 27.8, trees: 3, species: 'maple', mix: { pine: 0.7, oak: 0.3 }, tall: 0.8 },
    { tileX: 22.6, tileY: 28.3, trees: 3, species: 'pine', mix: { maple: 0.7, oak: 0.3 }, tall: 0.8 },
    // A pine pair screening the Task board's sea side, set back from the
    // shore so neither crown stacks on the forge-shore bench or the water.
    { tileX: 29.8, tileY: 31.0, trees: 2, species: 'pine', tall: 0.8 },
];

// W8.3d (AD-P8) — avenue rows: Lombardy poplars, the island's one vertical
// rhythm, in a file beside a walk. `points` are authored trunk tiles on the
// walk's far verge (screen-up of the walk, so the walk is always drawn in
// front of the crowns); SceneryEngine `_plantTreeAvenues` keeps a point only
// where a new tree may grow and the tall-tree body test passes (no crown
// hides a villager on any walk tile), with the row's own `verge` (tiles from
// a walk tile) in place of the woodland path clearance. One canopy `variant`
// per row so the file turns as one (0 gold, 2 a stop lighter in autumn).
// The civic core's walks and yards leave no verge whose crown column is clear
// (a poplar hides any walk tile up its screen column), so the row stands on
// the river bank where the gate approach crosses the water. (The Archive
// walk's row stood on the drawn waterline, the one place its crowns cleared
// the walk, so it was withdrawn with the other waterside trees.)
export const TREE_AVENUES = [
    // The Command approach from the gate: a file on the south bank behind the
    // walk's bend to the bridge, one screen row of columns over the river.
    { name: 'command-approach', species: 'poplar', variant: 2, verge: 0.3, points: [[17.6, 27.4], [16.7, 28.0], [15.95, 28.7]] },
];

// The world ash (user item 5): one colossal evergreen (FoliageRenderer
// `ash.world`, 240×271 px) planted on the northern lagoon islet between the
// Tavern and the Lighthouse. `tileX`/`tileY` is the sheet's anchor, its
// front root tip; the trunk meets the ground about 30 px up the sheet.
// `islet` is the islet's land, an authored oval in world px (centre, radii,
// `edgeNoise` the share its radius wanders round the rim) sized so every root
// stands on sand or grass with a sand rim past the outermost tips.
// `inWorldTreeIslet` is the one test: SceneryEngine takes the tiles whose
// centre it covers back from the lagoon and sea basins (and blocks them for
// walking and generated scenery), and CoastBake seeds its sub-tile coast
// field from the oval itself, so the shore, sand ring and foam follow a
// rounded, gently irregular rim like every basin coast, never whole tiles.
// SceneryEngine adds the tree after the generated trees, outside every clump
// and woodland rule.
export const WORLD_TREE = Object.freeze({
    tileX: 21.16,
    tileY: 7.69,
    islet: Object.freeze({ centerX: 428, centerY: 431, radiusX: 105, radiusY: 63, edgeNoise: 0.05 }),
});

// True when world point (x, y) lies on the world ash's islet: inside its oval,
// whose radius wanders by `edgeNoise` on a smooth five-lobed angular wave.
export const inWorldTreeIslet = (x, y) => {
    const { centerX, centerY, radiusX, radiusY, edgeNoise } = WORLD_TREE.islet;
    const dx = (x - centerX) / radiusX;
    const dy = (y - centerY) / radiusY;
    const angle = Math.atan2(dy, dx);
    const wave = 0.6 * Math.sin(angle * 3 + 0.9) + 0.4 * Math.sin(angle * 5 + 2.3);
    return Math.hypot(dx, dy) <= 1 + edgeNoise * wave;
};

// Static large boulders. Drawn Y-sorted (occlude behind agents).
export const BOULDERS = [
    { tileX: 9.1, tileY: 11.5, scale: 0.85, variant: 'a' },
    { tileX: 30.3, tileY: 36.2, scale: 1.0, variant: 'b' },
    { tileX: 29.2, tileY: 33.6, scale: 1.05, variant: 'b' },
    // Shore boulders anchoring the lagoon, west river and Lighthouse coasts.
    { tileX: 5.5, tileY: 11.2, scale: 0.9, variant: 'a' },
    { tileX: 15.2, tileY: 12.6, scale: 0.85, variant: 'b' },
    { tileX: 22.6, tileY: 10.2, scale: 0.92, variant: 'b' },
    { tileX: 1.5, tileY: 22.2, scale: 0.95, variant: 'a' },
    { tileX: 4.5, tileY: 27.4, scale: 0.9, variant: 'a' },
    { tileX: 12.2, tileY: 38.2, scale: 0.95, variant: 'b' },
];

// District biases make the authored map read in larger masses instead of
// uniformly sprinkling props. Radius is radial falloff in tiles; the engine
// clamps blocked/path/water/building tiles after applying these weights.
export const VEGETATION_DISTRICTS = [
    { name: 'northern-elderwood', centerX: 17, centerY: 8, radius: 15.0, bushBoost: 0.044, grassBoost: 0.060, treeBoost: 0.120, flowerBoost: 0.050 },
    { name: 'scholars-ridge', centerX: 17, centerY: 18, radius: 10.0, bushBoost: 0.022, grassBoost: 0.048, treeBoost: 0.040, flowerBoost: 0.110 },
    { name: 'west-river-frame', centerX: 7, centerY: 22, radius: 7.0, bushBoost: 0.04, grassBoost: 0.045, treeBoost: 0.065, flowerBoost: 0.085 },
    { name: 'portal-grove', centerX: 7.5, centerY: 28.5, radius: 5.0, bushBoost: 0.032, grassBoost: 0.023, treeBoost: 0.018, flowerBoost: 0.045 },
    { name: 'south-wildwood', centerX: 22, centerY: 35, radius: 12, bushBoost: 0.04, grassBoost: 0.05, treeBoost: 0.08, flowerBoost: 0.080 },
    { name: 'harbor-windbreak', centerX: 35, centerY: 22, radius: 5.2, bushBoost: 0.020, grassBoost: 0.014, treeBoost: 0.008, flowerBoost: 0.040 },
    // Keep the inhabited belt readable without starving meadow flora (softened 2026-11-23).
    { name: 'civic-meadow', centerX: 17, centerY: 22, radius: 9.0, bushBoost: -0.012, grassBoost: -0.012, treeBoost: 0.0, flowerBoost: -0.008 },
];

// Shoreline accents are deterministic bands near water. They add readable
// riverbanks without turning the whole shore into dense trees.
export const SHORELINE_VEGETATION = {
    bushBoost: 0.04,
    grassBoost: 0.09,
    treeBoost: 0.015,
    flowerBoost: 0.060,
    maxWaterDistance: 1,
};

// Negative-space pockets keep key silhouettes and crossings readable after
// district density boosts. Strength is subtracted from generated scenery
// density with radial falloff.
export const SCENERY_CLEARINGS = [
    { name: 'elderwood-glade', centerX: 16.8, centerY: 10.5, radius: 3.6, strength: 0.18 },
    { name: 'clock-skybreak', centerX: 27.2, centerY: 14.0, radius: 5.8, strength: 0.95 },
    { name: 'archive-approach', centerX: 9.0, centerY: 17.0, radius: 4.2, strength: 0.36 },
    { name: 'command-skyline', centerX: 20.4, centerY: 16.0, radius: 2.8, strength: 0.15 },
    { name: 'lighthouse-beacon-skybreak', centerX: 31.0, centerY: 12.6, radius: 3.8, strength: 0.24 },
    { name: 'archive-terrace', centerX: 8, centerY: 19, radius: 4.8, strength: 0.26 },
    { name: 'clock-terrace', centerX: 27, centerY: 18, radius: 5.2, strength: 0.32 },
    { name: 'production-row', centerX: 22, centerY: 29.5, radius: 12.0, strength: 0.21 },
    { name: 'harbor-stage', centerX: 37, centerY: 20.5, radius: 7.5, strength: 0.28 },
    { name: 'central-river-bridge', centerX: 18, centerY: 23, radius: 5.4, strength: 0.30 },
    { name: 'harbor-mouth', centerX: 32, centerY: 21, radius: 4.0, strength: 0.24 },
    { name: 'isle-promenade-bend', centerX: 14, centerY: 21, radius: 1.6, strength: 0.5 },
    { name: 'isle-bridge-bend', centerX: 19.5, centerY: 22.0, radius: 1.6, strength: 0.5 },
    // Keep trees off the crop beds and grazing routes. The eastern clearing
    // extends past the paddock to keep the windmill steps open.
    { name: 'farm-crofts', centerX: 2.4, centerY: 1.6, radius: 3.4, strength: 1.4 },
    { name: 'farm-paddock', centerX: 7.2, centerY: 3.0, radius: 2.6, strength: 1.4 },
];

// v0.69 E2 — Modular N-provider Runic Tide-Terrace on its own offshore tide
// island northeast of the village (replacing the distant `prop.farHamlet`
// islet so the Archive headland stays open). Adding a 5th provider only
// requires appending to QUOTA_TERRACE_PROVIDERS and QUOTA_TERRACE_SLOTS (plus
// a hue ramp in scripts/sprites/bake-quota-terrace.mjs).
export const QUOTA_TERRACE_PROVIDERS = Object.freeze([
    'claude',
    'codex',
    'glm',
    'antigravity',
]);

// Center of the carved stone sundial apron crowning the Runic Tide-Island
// offshore in the NE sea channel (worldX = 784, worldY = 216 — clear of the
// island shore, harbor departure lanes, and the distant farShore silhouettes).
export const QUOTA_TERRACE_CENTER = Object.freeze({ tileX: 19.0, tileY: -5.5 });

// Four modular pillar sockets arranged in a gentle SE-facing crescent along
// the terrace apron. Tile coordinates are exact 1/8-tile fractions relative to
// QUOTA_TERRACE_CENTER so tileToWorld() lands on exact integer offsets matching
// the baked plinth sockets in prop.quotaTerraceApron.png:
//   claude      -> dx = -44, dy =  +2  (world 740, 218)
//   codex       -> dx = -16, dy = -12  (world 768, 204)
//   glm         -> dx = +16, dy = -12  (world 800, 204)
//   antigravity -> dx = +44, dy =  +2  (world 828, 218)
export const QUOTA_TERRACE_SLOTS = Object.freeze([
    Object.freeze({ provider: 'claude', tileX: QUOTA_TERRACE_CENTER.tileX - 0.625, tileY: QUOTA_TERRACE_CENTER.tileY + 0.75, apronOffset: Object.freeze([-44, 2]) }),
    Object.freeze({ provider: 'codex', tileX: QUOTA_TERRACE_CENTER.tileX - 0.625, tileY: QUOTA_TERRACE_CENTER.tileY - 0.125, apronOffset: Object.freeze([-16, -12]) }),
    Object.freeze({ provider: 'glm', tileX: QUOTA_TERRACE_CENTER.tileX - 0.125, tileY: QUOTA_TERRACE_CENTER.tileY - 0.625, apronOffset: Object.freeze([16, -12]) }),
    Object.freeze({ provider: 'antigravity', tileX: QUOTA_TERRACE_CENTER.tileX + 0.75, tileY: QUOTA_TERRACE_CENTER.tileY - 0.625, apronOffset: Object.freeze([44, 2]) }),
]);

// Retired (2026-11-23): replaced by authored veg.standingStone.mossy and
// veg.boulder.mossy.large in DISTRICT_PROPS west of the Archive.
export const ANCIENT_RUINS = [];

// Night's low street-lantern chain, linking the existing scenic lamps at
// both landmark bridges to the road verges and Harbor quay: one post per
// stretch, never a pair, each with a wide pool (IsometricRenderer
// STREET_LAMP_POOL_RADIUS) so the chain stays continuous. Whole-tile
// feet close one unused walk node apiece, never a path, approach-file,
// queue, seat or visit node; the lantern/body fixture box clears those
// standing places as well. All sites are dry land, not the harbor's
// water-only loiter points. Cache-baked like the scenic bridge lamps:
// no new tall prop can occlude a landmark, and EmitterCuts restores only
// the clock-gated glass. The posts stay dark by day, with no occupancy gate.
export const VILLAGE_NIGHT_LAMPS = Object.freeze([
    { tileX: 6, tileY: 22, district: 'civic' },
    { tileX: 14, tileY: 30, district: 'civic' },
    { tileX: 19, tileY: 29, district: 'gate' },
    { tileX: 20, tileY: 32, district: 'gate' },
    { tileX: 18, tileY: 35, district: 'gate' },
    { tileX: 18, tileY: 37, district: 'gate' },
    { tileX: 6, tileY: 35, district: 'arcane' },
    { tileX: 9, tileY: 36, district: 'resource' },
    { tileX: 25, tileY: 21, district: 'harbor' },
    // NE P3.2 — six posts extending the chain across the dark north, east
    // and south districts (each on an integer, walk-clear dry tile nearest
    // its target: north bridge 10,12; windmill path 15,5→15,7; Great Tree
    // 25,10→23,13; east quay 30,24→27,17; Harbor pier 34,23→30,30; south
    // road 21,36→21,35).
    { tileX: 10, tileY: 12, district: 'knowledge' },
    { tileX: 15, tileY: 7, district: 'north' },
    { tileX: 23, tileY: 13, district: 'harbor' },
    { tileX: 27, tileY: 17, district: 'harbor' },
    { tileX: 30, tileY: 30, district: 'workshop' },
    { tileX: 21, tileY: 35, district: 'gate' },
].map(row => Object.freeze({ ...row, id: 'prop.lantern', layer: 'cache', walkBlock: true })));

export const DISTRICT_PROPS = [
    // Command's plaza brazier stands at the forecourt's north-west corner, by
    // the west end of the gate steps (cold ash/charcoal by day, lit on the
    // village lamp clock at night; CM-1 moved it with the front from 11,19).
    { tileX: 12, tileY: 18, id: 'prop.plazaBrazier', layer: 'cache', district: 'command' },
    { tileX: 6.9, tileY: 27.3, id: 'prop.lakeShrine', layer: 'cache', district: 'elderwood' },
    { tileX: 32.3, tileY: 19.6, id: 'prop.netRack', layer: 'cache', district: 'harbor' },
    // Beacon buoys stand clear of the hulls' water: the quay-side buoy sits
    // south of the Quay Pier lead, the South/Quay berths and the release
    // slipway; the channel buoy east of the `harbor.inner` lane edges and the
    // Quay slot (36.2, 22.1); the lagoon channel buoy south-west of the
    // `lagoon.channel-west` lane edges.
    { tileX: 33.3, tileY: 23.4, id: 'prop.harborBeaconBuoy', layer: 'cache', district: 'harbor' },
    { tileX: 37.6, tileY: 22.0, id: 'prop.harborBeaconBuoy', layer: 'cache', district: 'harbor' },
    { tileX: 14.0, tileY: 5.5, id: 'prop.harborBeaconBuoy', layer: 'cache', district: 'lagoon' },
    { tileX: 19.7, tileY: 11.5, id: 'prop.harborBeaconBuoy', layer: 'cache', district: 'lagoon' },
    // Lagoon lilypad drifts: tight 2-3 pad clusters on calm interior water
    // instead of isolated singles.
    { tileX: 12.6, tileY: 8.2, id: 'veg.lilypad', layer: 'cache', district: 'lagoon' },
    { tileX: 13.2, tileY: 8.7, id: 'veg.lilypad', layer: 'cache', district: 'lagoon' },
    { tileX: 14.0, tileY: 9.2, id: 'veg.lilypad', layer: 'cache', district: 'lagoon' },
    { tileX: 15.6, tileY: 9.3, id: 'veg.lilypad', layer: 'cache', district: 'lagoon' },
    // Lily pair on the east lagoon basin.
    { tileX: 24.2, tileY: 7.4, id: 'veg.lilypad', layer: 'cache', district: 'lagoon' },
    { tileX: 25.0, tileY: 7.9, id: 'veg.lilypad', layer: 'cache', district: 'lagoon' },
    // A driftwood log in the west shore shallows.
    { tileX: 7.2, tileY: 10.4, id: 'prop.driftwood.log', layer: 'cache', district: 'lagoon' },
    // Central island lily pond and Town Square centrepiece: the pond's open
    // water spans tileX ~15.9-17.1 north of the command-pond plank row, so the
    // pads keep to tileX 16.1-17.0, tileY <= 21.05. The empty-plaza fixture
    // rule was relaxed (2026-11-23, operator decision) to place one walk-blocked
    // focal fountain with flanking garden props, keeping COMMAND_QUEUE (west
    // forecourt) and the central bridge north landing (18, 22) clear.
    // W1 council fix: the 80x88 fountain is a sorted prop (walkers and the
    // Command's gate steps and braziers sort against it; GroundBake centres
    // the octagonal medallion on it) on the one whole plaza tile that clears
    // everything around it: the column (screen x ±13 px) stands 60 px west
    // of Command's west gate brazier, the basin (±28 px, ground radius ~0.6
    // tile) keeps 0.6+ tile off the lily pond's west shore (coast sd -0.68),
    // its single blocked node (15, 21) is no visit, queue or scenic place,
    // and the gate stair, both braziers and the lily pads stay uncovered.
    { tileX: 15.0, tileY: 21.0, id: 'prop.plazaFountain', layer: 'sorted', district: 'civic', walkBlock: true },
    { tileX: 17.5, tileY: 20.1, id: 'veg.planter', layer: 'cache', district: 'civic' },
    { tileX: 16.1, tileY: 20.35, id: 'veg.flower.a', layer: 'cache', district: 'civic' },
    { tileX: 19.0, tileY: 20.0, id: 'veg.planter', layer: 'cache', district: 'civic' },
    // Civic river lilypad pair on the calm west river margin (moved off the
    // eclipsed Command pond behind central-river-bridge so pads stay on open water).
    { tileX: 10.2, tileY: 25.4, id: 'veg.lilypad', layer: 'cache', district: 'civic' },
    { tileX: 10.9, tileY: 25.6, id: 'veg.lilypad', layer: 'cache', district: 'civic' },
    { tileX: 20.4, tileY: 22.7, id: 'prop.mangroveRoot.twisted', layer: 'sorted', district: 'civic' },
    { tileX: 19.8, tileY: 22.5, id: 'veg.flower.b', layer: 'cache', district: 'civic' },
    // The central bridge's south foot keeps one banner rune; the bridge
    // sprite's own post lanterns light its corners.
    { tileX: 19.7, tileY: 26.1, id: 'prop.bridgeBannerRune', layer: 'sorted', district: 'civic' },
    // Workshop district: the Forge → Task Board handoff brazier stands on the
    // yard's verge, off the handoff path, and lights the yard at night (the
    // handoff crates are at the scenic point below).
    { tileX: 26, tileY: 32, id: 'prop.plazaBrazier', layer: 'cache', district: 'workshop' },
    // Living Isle W8.3a (AD-P5): working yards. Each prop stands on one
    // whole tile so `walkBlock` closes exactly its own lattice node, never a
    // lane, visit slot, seat or queue place; listed back to front per yard
    // because the cache bake draws in list order. No hull anywhere (git
    // channel). The door queues (townPlan APPROACH_FILES, the outer rings)
    // claim the ground between the Tavern and the harbour office, so
    // the harbour quay spreads to its shores: a fishing nook on the lagoon
    // shore north of the Tavern (a fish rack), an
    // anchor washed up on the Pharos point's beach, north-west of the keeper's
    // cottage (clear of its roof: a cache prop draws under the landmark), the
    // bollard pair on the riverbank west of the pier (freeing 27,20 for the
    // Harbor quay approach), and the salt store at the causeway's far end,
    // past its dispatch places: the pier pocket's land side stays open, and no
    // pier standing place or seat falls inside the crates' fixture box (VB-5).
    { tileX: 21, tileY: 12, id: 'prop.fishRack', layer: 'cache', district: 'harbor', walkBlock: true },
    { tileX: 25, tileY: 9, id: 'prop.anchorChain', layer: 'cache', district: 'harbor', walkBlock: true },
    { tileX: 23, tileY: 22, id: 'prop.bollardPair', layer: 'cache', district: 'harbor', walkBlock: true },
    { tileX: 31, tileY: 20, id: 'prop.saltCrates', layer: 'cache', district: 'harbor', walkBlock: true },
    // Forge smithy yard: the roofed log store on the dry shore east of the
    // hearth, the bellows bench on the shore past the hearth's east corner,
    // slag heap and barrels at the Forge → Task Board handoff.
    { tileX: 31, tileY: 32, id: 'prop.bellowsBench', layer: 'cache', district: 'workshop', walkBlock: true },
    { tileX: 31, tileY: 33, id: 'prop.firewoodStack', layer: 'cache', district: 'workshop', walkBlock: true },
    { tileX: 27, tileY: 33, id: 'prop.barrelStack', layer: 'cache', district: 'workshop', walkBlock: true },
    { tileX: 24, tileY: 31, id: 'prop.slagHeap', layer: 'cache', district: 'workshop', walkBlock: true },
    // Token Mine: a roofed tool rack west of the rock, beside the Portal's
    // door file, and ore sacks at the rock's north-east foot by the mine
    // road. The rock hides anything closer to its west face.
    { tileX: 8, tileY: 31, id: 'prop.toolRack', layer: 'cache', district: 'resource', walkBlock: true },
    { tileX: 15, tileY: 29, id: 'prop.oreSacks', layer: 'cache', district: 'resource', walkBlock: true },
    // South-bank green between the Token Mine's rock and the central bridge:
    // the village well on the river bank, the flower cart parked on the green,
    // and authored timber fences framing the green (replacing retired baked wattle).
    { tileX: 12.5, tileY: 27.5, id: 'prop.well', layer: 'cache', district: 'civic', walkBlock: true },
    { tileX: 11.8, tileY: 28.8, id: 'prop.flowerCart', layer: 'cache', district: 'civic', walkBlock: true },
    { tileX: 9, tileY: 27, id: 'prop.fence.nwSe', layer: 'cache', district: 'civic', walkBlock: true },
    { tileX: 10, tileY: 27, id: 'prop.fence.nwSe', layer: 'cache', district: 'civic', walkBlock: true },
    { tileX: 8, tileY: 28, id: 'prop.fence.neSw', layer: 'cache', district: 'civic', walkBlock: true },
    { tileX: 10.6, tileY: 28.6, id: 'veg.flower.c', layer: 'cache', district: 'civic' },
    // Archive west lawn: standing stone, mossy boulder, and quiet abbey
    // rainwater cistern (W1-C; sparse cool rune rim gated strictly to night).
    { tileX: 1.0, tileY: 15.0, id: 'veg.boulder.mossy.large', layer: 'cache', district: 'knowledge', walkBlock: true },
    { tileX: 2.0, tileY: 17.0, id: 'veg.standingStone.mossy', layer: 'cache', district: 'knowledge', walkBlock: true },
    { tileX: 1.0, tileY: 18.0, id: 'prop.archiveCistern', layer: 'cache', district: 'knowledge', walkBlock: true },
    // Previously unused authored props populating foreground dead zones
    // (Tavern–Lighthouse headland, Mine–Gate–Tasks lawn, Archive & Tavern
    // greens), all clear of standing places.
    { tileX: 17, tileY: 30, id: 'prop.marketStall', layer: 'cache', district: 'gate', walkBlock: true },
    { tileX: 16, tileY: 37, id: 'prop.marketStall.ochre', layer: 'cache', district: 'gate', walkBlock: true },
    { tileX: 21, tileY: 38, id: 'prop.marketStall.canvas', layer: 'cache', district: 'gate', walkBlock: true },
    { tileX: 17, tileY: 38, id: 'prop.milestone', layer: 'cache', district: 'gate', walkBlock: true },
    { tileX: 17, tileY: 28, id: 'prop.noticePillar', layer: 'cache', district: 'civic', walkBlock: true },
    { tileX: 26, tileY: 10, id: 'prop.crabPots', layer: 'cache', district: 'harbor', walkBlock: true },
    { tileX: 11, tileY: 14, id: 'prop.cairn', layer: 'cache', district: 'knowledge', walkBlock: true },
    { tileX: 12, tileY: 2, id: 'prop.cairn', layer: 'cache', district: 'north', walkBlock: true },
    { tileX: 22, tileY: 10, id: 'veg.boulder.mossy.large', layer: 'cache', district: 'harbor', walkBlock: true },
    { tileX: 22.2, tileY: 11.4, id: 'veg.boulder.granite.small', layer: 'cache', district: 'harbor' },
    { tileX: 10.2, tileY: 31.0, id: 'veg.boulder.granite.small', layer: 'cache', district: 'resource' },
    { tileX: 5, tileY: 20, id: 'veg.hedge', layer: 'cache', district: 'knowledge' },
    { tileX: 22, tileY: 13, id: 'veg.hedge', layer: 'cache', district: 'civic' },
    { tileX: 6.2, tileY: 20.6, id: 'veg.flower.a', layer: 'cache', district: 'knowledge' },
    { tileX: 24.4, tileY: 14.2, id: 'veg.flower.a', layer: 'cache', district: 'civic' },
    { tileX: 26.2, tileY: 16.5, id: 'veg.flower.c', layer: 'cache', district: 'civic' },
    { tileX: 4.5, tileY: 12.6, id: 'veg.flower.c', layer: 'cache', district: 'knowledge' },
    // Mine ↔ Portal corridor along west-production-road: one lit waymark.
    // Its tile lies on the road, so the sorted post is culled and only its
    // pool remains, read as the Mine door's lanterns (_lanternGlowSources).
    { tileX: 10.0, tileY: 32.0, id: 'prop.lantern', layer: 'sorted', district: 'arcane' },
    // W8.4b (AW-P15) — the north road: a parked handcart of firewood on the
    // watchtower green's verge beside the dirt road up to the lighthouse.
    // Cache-baked: every verge tile of the tavern promenade lies in the
    // Tavern or Watchtower tall-scenery zone (padded footprint or
    // sightline), so a `sorted` cart there was culled and never drew. The
    // whole-tile row keeps its walkBlock to two lattice nodes, neither a path
    // nor an approach-file place. Static everyday dressing, never an actor.
    { tileX: 27.5, tileY: 12.0, id: 'prop.handcart', layer: 'cache', district: 'knowledge', walkBlock: true },
    // Living Isle W8.5b (AD-P10) + v0.69 E2: the isle landmarks, no occupancy,
    // label or gate; `landmark` props are built by IsleLandmarks.js (the
    // windmill's sails step on wind gusts; the Runic Tide-Terrace's four
    // modular pillars read the 4-provider weekly account quotas), sorted with
    // the trees, and `walkBlock` keeps every body off the standing pillars.
    // The tide-island terrace base (`terraceBase: true`) renders through
    // IsleLandmarks.js as a sorted sprite over the open sea strictly behind
    // its four quota pillars, so waves never overpaint the rocky island and
    // the pillars cast real shadows across its flagstones and bronze sundial.
    { tileX: 9.6, tileY: 0.9, id: 'prop.windmill', layer: 'sorted', district: 'north', walkBlock: true, landmark: true },
    {
        tileX: QUOTA_TERRACE_CENTER.tileX,
        tileY: QUOTA_TERRACE_CENTER.tileY,
        id: 'prop.quotaTerraceApron',
        layer: 'sorted',
        terraceBase: true,
        offshore: true,
        district: 'quota-terrace',
        walkBlock: false,
    },
    ...QUOTA_TERRACE_SLOTS.map((slot) => ({
        tileX: slot.tileX,
        tileY: slot.tileY,
        id: 'prop.quotaPillar',
        provider: slot.provider,
        layer: 'sorted',
        offshore: true,
        district: 'quota-terrace',
        walkBlock: true,
        landmark: true,
    })),
    // Living Isle W8.3c (AD-P5 group D): civic/garden and wetland/forest
    // dressing, all baked into the terrain (`cache`). Garden furniture stands
    // on lawns no lane, visit slot, queue place or scenic point reaches;
    // standing places keep off it through VisitTileAllocator FIXTURE_PARTS,
    // and `walkBlock` takes the solid pieces out of the walk grid. The
    // Archive's north-west lawn takes a hedgerow by the cliff, clear of
    // its door file, the west lawn a rose arbor beside the fountain (the
    // tower hides its east side); the well green a trough. (The laundry line
    // that stood on its lake lawn went north with the farm.)
    { tileX: 0.9, tileY: 16.9, id: 'prop.trellisArch', layer: 'cache', district: 'knowledge', walkBlock: true },
    { tileX: 2.15, tileY: 14.25, id: 'veg.hedgerow', layer: 'cache', district: 'knowledge' },
    { tileX: 11.3, tileY: 27.8, id: 'prop.wellTrough', layer: 'cache', district: 'civic', walkBlock: true },
    // Reeds and cattails on dry bank tiles of the lagoon's south shore and
    // the west river's south bank: never on water, a heron shallow or a duck
    // bank (CALM_WATER_FAUNA, HERON_SHALLOWS), never at a bridge foot. Live
    // (BI-6, ReedBeds.js): sorted sprites that bow a texel downwind as a
    // gust crosses them, instead of terrain-baked art.
    { tileX: 9.2, tileY: 11.4, id: 'veg.cattailClump', layer: 'live', district: 'lagoon' },
    { tileX: 12.3, tileY: 12.6, id: 'veg.reedClump', layer: 'live', district: 'lagoon' },
    { tileX: 15.6, tileY: 13.6, id: 'veg.cattailClump', layer: 'live', district: 'lagoon' },
    { tileX: 3.4, tileY: 27.6, id: 'veg.cattailClump', layer: 'live', district: 'civic' },
    { tileX: 14.5, tileY: 27.1, id: 'veg.cattailClump', layer: 'live', district: 'civic' },
    // Fern and bramble where the woods meet the lagoon's west and north
    // shores (the world ash's islet and crown cover its north-east bank;
    // the farm's paddock fronts the north shore's middle, so its fern stands
    // at the west wood's foot, clear of the grazers).
    { tileX: 0.5, tileY: 5.8, id: 'veg.fernCluster', layer: 'cache', district: 'elderwood' },
    { tileX: 0.7, tileY: 6.6, id: 'veg.bramblePatch', layer: 'cache', district: 'elderwood' },
    { tileX: 2.1, tileY: 4.7, id: 'veg.fernCluster', layer: 'cache', district: 'elderwood' },
    { tileX: 1.3, tileY: 3.4, id: 'veg.bramblePatch', layer: 'cache', district: 'elderwood' },
    // W8.3b (AD-P5) — the gate avenue market: the bread stall on the
    // avenue's west verge, between the gate-green
    // bench and the gatehouse (the east verge sits under the Task Board's
    // sprite, the verge at the gate under its tower). Clear of the Task
    // Board's approach file, the queue, the rest seats and the calendar
    // anchors. Cache-baked like the south-bank well (`sorted` props on the
    // avenue strip are culled by the landmark sightline rule); `walkBlock`
    // keeps every body off the baked feet.
    { tileX: 17, tileY: 33, id: 'prop.marketStall.bread', layer: 'cache', district: 'gate', walkBlock: true },
    // The avenue itself carries no stall, pillar or milestone: it is the
    // village's busiest walk, so its line stays open from bridge to gate.
    // W8.3b (AD-P5) — the farm, out of the town on the north shore: the
    // clearing at the north wood's edge between the west cliff and the
    // windmill, facing the lagoon (it stood on the lagoon lawn behind the
    // Archive, which hid it; the quota terrace now stands on that NW headland). Dovecote, scarecrow and two crop beds fenced on their
    // back (wood-side) edges, the skeps and the laundry line beside them,
    // and a small paddock east of the beds (gate, back rail, trough) with the
    // hay cart at its foot. Fences only run along back edges, so anything
    // inside draws in front of them. Cache-baked in back-to-front order
    // (tileX + tileY): the bake draws them in list order. The farm clearings
    // (SCENERY_CLEARINGS) keep the wood's trunks off it.
    { tileX: 1.2, tileY: 0.4, id: 'prop.farm.dovecote', layer: 'cache', district: 'farm', walkBlock: true },
    { tileX: 1.9, tileY: 0.75, id: 'prop.fence.nwSe', layer: 'cache', district: 'farm', walkBlock: true },
    { tileX: 1.5, tileY: 1.2, id: 'prop.farm.scarecrow', layer: 'cache', district: 'farm', walkBlock: true },
    { tileX: 1.0, tileY: 1.9, id: 'prop.fence.neSw', layer: 'cache', district: 'farm', walkBlock: true },
    { tileX: 2.3, tileY: 1.5, id: 'prop.farm.cropRows.long', layer: 'cache', district: 'farm', walkBlock: true },
    { tileX: 1.6, tileY: 2.5, id: 'prop.farm.beehives', layer: 'cache', district: 'farm', walkBlock: true },
    { tileX: 3.75, tileY: 0.8, id: 'prop.laundryLine', layer: 'cache', district: 'farm', walkBlock: true },
    { tileX: 3.4, tileY: 2.2, id: 'prop.farm.cropRows.short', layer: 'cache', district: 'farm', walkBlock: true },
    { tileX: 3.8, tileY: 2.6, id: 'prop.farm.hayWagon', layer: 'cache', district: 'farm', walkBlock: true },
    { tileX: 5.2, tileY: 1.6, id: 'prop.fence.nwSe', layer: 'cache', district: 'farm', walkBlock: true },
    { tileX: 4.8, tileY: 2.4, id: 'prop.fence.gate', layer: 'cache', district: 'farm', walkBlock: true },
    { tileX: 5.2, tileY: 2.4, id: 'prop.farm.trough', layer: 'cache', district: 'farm', walkBlock: true },
    ...VILLAGE_NIGHT_LAMPS,
];

// Props group by purpose (plan item 4.1): a work yard reads as cart + lantern,
// never as lone steles on open dirt. Upright stones and crates are rationed
// island-wide — one runestone (portal ruins), two
// crates (archive alcove, forge handoff). Nothing stands on a busy lane.
export const AMBIENT_GROUND_PROPS = [
    // The mine work yard: an ore cart with its lantern.
    { tileX: 13.3, tileY: 34.7, type: 'oreCart' },
    { tileX: 12.5, tileY: 35.4, type: 'lantern' },

    // Civic core: utility props around the square, not scattered through the
    // woods. The Command gate steps own the head of the forecourt (row 18;
    // CM-1 moved the signpost with the gate's east corner from 17.8,19.4);
    // the village well stands on the south-bank green (DISTRICT_PROPS).
    { tileX: 17.8, tileY: 17.4, type: 'signpost' },

    // A reading lamp beside the Archive alcove's scroll crates, and the
    // Tavern's garden lamp at the west end of the wall table. (W1 council
    // fix: at 24.75,19.5 the 32x44 lantern stood on the table's east end, and
    // no nudge there clears it: the fixture boxes of the harbor-ledger and
    // harbor-rail loiter points and the pier slot 26,21 pin that corner. Here
    // it stands 2+ px clear of both tables and of every standing place, and
    // the harbour night lamp at 25,21 lights the garden's east end.)
    { tileX: 11.2, tileY: 17.3, type: 'lantern' },
    { tileX: 22.5, tileY: 19.75, type: 'lantern' },
];

export const AMBIENT_SCENIC_POINTS = Object.freeze([
    { id: 'bridge-west', tileX: 17, tileY: 26, district: 'civic', reason: 'bridge-pause', tags: ['bridge'] },
    { id: 'bridge-east', tileX: 19, tileY: 22, district: 'civic', reason: 'bridge-pause', tags: ['bridge'] },
    // AP-3 — the two harbor loiter points stood in open water after the quay
    // settled; they stand on the quay tiles VB-6 picked for the same spots.
    { id: 'harbor-rail', tileX: 26, tileY: 20, district: 'harbor', reason: 'harbor-watch', tags: ['water'] },
    { id: 'harbor-ledger', tileX: 25, tileY: 19, district: 'harbor', reason: 'dock-ledger', tags: ['harbor'] },
    { id: 'portal-ruins', tileX: 4, tileY: 36, district: 'arcane', reason: 'portal-observe', tags: ['portal'] },
    { id: 'mine-cart', tileX: 15, tileY: 37, district: 'resource', reason: 'cart-path', tags: ['mine'] },
    { id: 'forest-edge', tileX: 25, tileY: 11, district: 'knowledge', reason: 'forest-edge', tags: ['quiet'] },
    { id: 'archive-alcove', tileX: 10, tileY: 18, district: 'knowledge', reason: 'reading-alcove', tags: ['archive'] },
    // AP-3 / L01 F5 — stands on the open lawn north-west of the Harbor gable
    // so the clock tower never hides the shore-watcher.
    { id: 'lighthouse-shore', tileX: 26, tileY: 14, district: 'harbor', reason: 'shore-watch', tags: ['watchtower'] },
    { id: 'plaza-corner', tileX: 20, tileY: 22, district: 'civic', reason: 'plaza-pause', tags: ['command'] },
    { id: 'forge-handoff', tileX: 27, tileY: 31, district: 'workshop', reason: 'handoff-path', tags: ['forge', 'taskboard'] },
    // North island loop across the west lagoon bridge: farm, windmill and lagoon overlook.
    { id: 'north-farm', tileX: 4, tileY: 4, district: 'farm', reason: 'farm-watch', tags: ['farm', 'quiet'] },
    { id: 'north-windmill', tileX: 11, tileY: 2, district: 'north', reason: 'windmill-view', tags: ['north', 'quiet'] },
    { id: 'north-shore', tileX: 15, tileY: 6, district: 'north', reason: 'lagoon-overlook', tags: ['water', 'quiet'] },
]);

// #41 — Scenic-point storytelling props. Authored detail baked at the
// AMBIENT_SCENIC_POINTS so each loiter spot reads as an inhabited place: a
// coiled net at the harbor rail, scroll-bundles in the reading alcove, a mossy
// resting stone at the forest edge. All `layer: 'cache'` so they fold into the
// terrain bake with zero per-frame cost. `scenicPoint` links each prop to its
// point id; `tileX/tileY` are offset slightly off the loiter tile so the
// standing villager and the prop compose rather than overlap. Existing,
// manifest-validated sprite ids only — no new PNGs, so no assetVersion bump.
export const SCENIC_POINT_PROPS = [
    { scenicPoint: 'bridge-west', tileX: 16.5, tileY: 26.4, id: 'prop.lantern', layer: 'cache' },
    { scenicPoint: 'bridge-east', tileX: 19.6, tileY: 21.6, id: 'prop.lantern', layer: 'cache' },
    // The harbor loiter tiles stand on the quay (AP-3); their props stay by
    // the causeway's end at the water's edge, composing with the loiterer.
    { scenicPoint: 'harbor-rail', tileX: 28.0, tileY: 20.8, id: 'prop.netRack', layer: 'cache' },
    { scenicPoint: 'portal-ruins', tileX: 4.5, tileY: 35.5, id: 'prop.runestone', layer: 'cache' },
    { scenicPoint: 'mine-cart', tileX: 15.4, tileY: 36.5, id: 'prop.wheelbarrow', layer: 'cache' },
    { scenicPoint: 'forest-edge', tileX: 25.5, tileY: 11.4, id: 'veg.standingStone.mossy', layer: 'cache' },
    { scenicPoint: 'archive-alcove', tileX: 10.4, tileY: 17.6, id: 'prop.scrollCrates', layer: 'cache' },
    { scenicPoint: 'lighthouse-shore', tileX: 26.5, tileY: 14.6, id: 'prop.driftwood.log', layer: 'cache' },
    // W8.2b: planter replaces the duplicate east flowerCart at plaza-corner.
    { scenicPoint: 'plaza-corner', tileX: 20.7, tileY: 21.3, id: 'veg.planter', layer: 'cache' },
    { scenicPoint: 'forge-handoff', tileX: 27.4, tileY: 32.4, id: 'prop.grindstone', layer: 'cache' },
];

// W8.5a (AD-P2) — the offshore backdrop: static sea scenery framing the east
// and west open sea past the island inside 1920x1080 and 2560x1440 frames.
// Listed in explicit painter order, back to front (ascending world y); the
// water pass draws them over the sea and under every island drawable. Every
// placement clears ship departure lanes, pier berths and anchorages.
export const OFFSHORE_SCENERY = Object.freeze([
    Object.freeze({ id: 'prop.farShore.b', tileX: 16.5, tileY: -7.5 }),
    Object.freeze({ key: 'west.farShore.b', id: 'prop.farShore.b', tileX: -9.5, tileY: 19.5 }),
    Object.freeze({ id: 'prop.farShore.a', tileX: 21.5, tileY: -9.5 }),
    Object.freeze({ key: 'west.seaStack.a', id: 'prop.seaStack.a', tileX: -3.5, tileY: 20.5 }),
    Object.freeze({ id: 'prop.seaStack.a', tileX: 35.0, tileY: 0.5 }),
    Object.freeze({ id: 'prop.seaStack.c', tileX: 37.5, tileY: 1.0 }),
    Object.freeze({ id: 'prop.seaStack.b', tileX: 37.5, tileY: 4.5 }),
    Object.freeze({ id: 'prop.reefWreck', tileX: 43.2, tileY: 11.5 }),
    Object.freeze({ key: 'west.farShore.a', id: 'prop.farShore.a', tileX: 12.5, tileY: 44.5 }),
    Object.freeze({ key: 'west.seaStack.c', id: 'prop.seaStack.c', tileX: 16.5, tileY: 42.5 }),
    Object.freeze({ id: 'prop.beaconRock', tileX: 44.5, tileY: 20.0 }),
]);

export const GULL_FLIGHT_FRAMES = [
    'prop.gullFlight.up',
    'prop.gullFlight.level',
    'prop.gullFlight.down',
    'prop.gullFlight.level',
];
export const GULL_BANK_FRAME = 'prop.gullFlight.bank';
export const GULL_ROUTE_SPEED_SCALE = 0.52;
export const GULL_LIGHTHOUSE_HOTSPOT = { tileX: 31.4, tileY: 12.2 };
// Watchtower gull orbit: single-bird 30s loop pegged just north of the
// Pharos Lighthouse lantern (watchtower footprint sits at tile (27,8) sized
// 3x5), with the orbit centre on the sea side so the bird reads as guarding
// the beacon. Buoys flank the beacon on adjacent open-water tiles.
export const WATCHTOWER_GULL_ORBIT = Object.freeze({
    centerTileX: 28,
    centerTileY: 12,
    radiusTileX: 2.2,
    radiusTileY: 1.6,
    periodMs: 30000,
    altitudePx: 38,
});
export const WATCHTOWER_BEACON_BUOY_TILES = Object.freeze([
    { tileX: 29, tileY: 9 },
    { tileX: 30, tileY: 11 },
]);
export const GULL_OFFMAP_GATEWAYS = [
    { tileX: -4.8, tileY: 24.8 },
    { tileX: 7.2, tileY: -4.6 },
    { tileX: 22.8, tileY: -5.2 },
    { tileX: 43.8, tileY: 4.8 },
    { tileX: 45.2, tileY: 17.6 },
    { tileX: 43.6, tileY: 34.4 },
    { tileX: 28.2, tileY: 44.6 },
    { tileX: 3.8, tileY: 43.8 },
];
export const GULL_STAGING_WAYPOINTS = [
    { tileX: 10.8, tileY: 7.8 },
    { tileX: 19.8, tileY: 9.8 },
    { tileX: 27.4, tileY: 8.2 },
    { tileX: 36.0, tileY: 10.4 },
    { tileX: 35.8, tileY: 23.8 },
    { tileX: 23.4, tileY: 24.8 },
    { tileX: 9.8, tileY: 24.8 },
    { tileX: 34.0, tileY: 29.4 },
    { tileX: 7.4, tileY: 8.6 },
    { tileX: 14.0, tileY: 9.6 },
];
export const OPEN_SEA_FLOCK_FORMATION = [
    { side: 0.00, trail: 0.00 },
    { side: -0.42, trail: 0.36 },
    { side: 0.42, trail: 0.36 },
    { side: -0.82, trail: 0.78 },
    { side: 0.82, trail: 0.78 },
    { side: -1.18, trail: 1.22 },
    { side: 1.18, trail: 1.22 },
    { side: -0.30, trail: 1.58 },
    { side: 0.30, trail: 1.58 },
    { side: 0.00, trail: 1.92 },
];
export const OPEN_SEA_FLOCK_ROUTES = [
    {
        size: 8,
        altitude: 38,
        phase: 0.02,
        speed: 0.032,
        wingRate: 3.6,
        route: [
            { tileX: 37.2, tileY: 5.4 },
            { tileX: 33.2, tileY: 2.8 },
            { tileX: 28.7, tileY: 4.8 },
            { tileX: 31.8, tileY: 8.8 },
            { tileX: 37.6, tileY: 9.4 },
        ],
    },
    {
        size: 9,
        altitude: 31,
        phase: 0.24,
        speed: 0.026,
        wingRate: 3.1,
        route: [
            { tileX: 38.4, tileY: 6.2 },
            { tileX: 35.6, tileY: 12.6 },
            { tileX: 37.6, tileY: 17.4 },
            { tileX: 35.2, tileY: 24.8 },
            { tileX: 37.5, tileY: 31.4 },
            { tileX: 39.1, tileY: 20.8 },
        ],
    },
    {
        size: 7,
        altitude: 27,
        phase: 0.47,
        speed: 0.038,
        wingRate: 4.0,
        route: [
            { tileX: 31.6, tileY: 24.7 },
            { tileX: 35.6, tileY: 25.6 },
            { tileX: 38.2, tileY: 28.6 },
            { tileX: 36.0, tileY: 32.6 },
            { tileX: 33.0, tileY: 27.4 },
        ],
    },
    {
        size: 8,
        altitude: 24,
        phase: 0.69,
        speed: 0.021,
        wingRate: 2.9,
        route: [
            { tileX: 2.4, tileY: 25.0 },
            { tileX: 9.0, tileY: 24.8 },
            { tileX: 17.2, tileY: 25.2 },
            { tileX: 25.8, tileY: 24.4 },
            { tileX: 32.8, tileY: 24.4 },
            { tileX: 37.8, tileY: 25.8 },
        ],
    },
    {
        size: 6,
        altitude: 34,
        phase: 0.86,
        speed: 0.024,
        wingRate: 3.4,
        route: [
            { tileX: 7.6, tileY: 8.4 },
            { tileX: 12.3, tileY: 5.4 },
            { tileX: 17.4, tileY: 9.8 },
            { tileX: 24.8, tileY: 7.5 },
            { tileX: 31.0, tileY: 5.0 },
            { tileX: 36.8, tileY: 8.2 },
        ],
    },
    {
        size: 5,
        altitude: 22,
        phase: 0.13,
        speed: 0.024,
        wingRate: 3.4,
        route: [
            { tileX: 6.4, tileY: 9.6 },
            { tileX: 11.2, tileY: 7.2 },
            { tileX: 16.4, tileY: 9.0 },
            { tileX: 13.0, tileY: 11.4 },
            { tileX: 8.0, tileY: 11.2 },
        ],
    },
];

// W6.5 (AW-P4) — each school drifts along its short `path` (tile points, a
// ping-pong over `driftS` seconds of the motion clock) inside one body of
// water, every point on a lagoon or shallow water tile that is not bridge
// deck (WildlifeRenderer draws a school on nothing else), and scatters for
// ~3 s when a gull's fishing dive or a git ship's wake crosses it.
export const MARINE_FISH_SCHOOLS = [
    { tileX: 29.5, tileY: 15.5, id: 'prop.fishSchoolTeal', radius: 0.12, phase: 0.1, driftS: 150,
        path: [{ tileX: 29.5, tileY: 12.2 }, { tileX: 29.6, tileY: 15.5 }, { tileX: 29.4, tileY: 17.8 }] },
    { tileX: 24.5, tileY: 26.5, id: 'prop.fishSchoolTeal', radius: 0.12, phase: 2.1, driftS: 130,
        path: [{ tileX: 23.3, tileY: 26.4 }, { tileX: 24.5, tileY: 26.5 }, { tileX: 25.7, tileY: 26.4 }] },
    { tileX: 18.2, tileY: 10.4, id: 'prop.fishSchoolTeal', radius: 0.12, phase: 3.6, driftS: 110,
        path: [{ tileX: 16.6, tileY: 10.5 }, { tileX: 18.4, tileY: 10.4 }, { tileX: 19.8, tileY: 11.3 }] },
    { tileX: 8.5, tileY: 6.4, id: 'prop.fishSchoolTeal', radius: 0.12, phase: 5.2, driftS: 140,
        path: [{ tileX: 5.5, tileY: 6.6 }, { tileX: 8.5, tileY: 6.4 }, { tileX: 11.0, tileY: 7.0 }] },
    { tileX: 17.0, tileY: 21.5, id: 'prop.fishSchoolKoi', radius: 0.08, phase: 1.4, driftS: 70,
        path: [{ tileX: 16.25, tileY: 21.5 }, { tileX: 17.7, tileY: 21.55 }] },
];

// Birdsong & Bloom (v0.16): land + water fauna.
// Songbirds flit on small looping flight paths between the trees of the
// inhabited belt. `points` are tile waypoints; the loop closes automatically.
// First three routes cover Command/Tavern, World Ash, and Archive/west at z1
// (relaxed 2026-11-23, operator decision); all five fly from z2.
export const LAND_BIRD_ROUTES = [
    { speed: 0.019, altitude: 28, phase: 0.22, wingRate: 6, points: [
        { tileX: 16.5, tileY: 16.5 }, { tileX: 20.5, tileY: 15.5 }, { tileX: 23, tileY: 19 }, { tileX: 18.5, tileY: 20.5 } ] },
    { speed: 0.017, altitude: 32, phase: 0.58, wingRate: 5, points: [
        { tileX: 19.5, tileY: 6.5 }, { tileX: 23, tileY: 6.5 }, { tileX: 23, tileY: 9.5 }, { tileX: 19.5, tileY: 9.2 } ] },
    { speed: 0.016, altitude: 24, phase: 0.40, wingRate: 5, points: [
        { tileX: 8, tileY: 20 }, { tileX: 10.5, tileY: 22 }, { tileX: 7, tileY: 24 }, { tileX: 5.5, tileY: 21 } ] },
    { speed: 0.020, altitude: 28, phase: 0.00, wingRate: 6, points: [
        { tileX: 14, tileY: 19 }, { tileX: 17, tileY: 17.5 }, { tileX: 19.5, tileY: 19.5 }, { tileX: 16, tileY: 22 } ] },
    // VQ-8 — two tiles south-east of the Forge yard (was 25,30 / 28.5,28.5 /
    // 27,32 / 24,31): the old loop crossed the hearth arch, a red V that read
    // as flame in an idle Forge. It now passes below the mouth.
    { speed: 0.023, altitude: 30, phase: 0.72, wingRate: 7, points: [
        { tileX: 27, tileY: 32 }, { tileX: 30.5, tileY: 30.5 }, { tileX: 29, tileY: 34 }, { tileX: 26, tileY: 33 } ] },
];

// Ducks drifting on calm river and lagoon water (west river, east river
// downstream of central-river-bridge, and the NW lagoon). Every home is an
// unobstructed water tile clear of bridges, buildings, and foreground trees
// (WildlifeRenderer draws in the wildlife overlay band above them).
// W6.5 (AW-P4): by day each paddles its `paddle` loop (tile points, one lap
// per `lapS` seconds of the motion clock; the loop is star-shaped about the
// home so every chord to it stays on water); at dusk it swims home and on
// to its `bank` (a shore tile beside its own water) and sleeps there through
// the night, back out at dawn.
export const CALM_WATER_FAUNA = [
    { tileX: 11.4, tileY: 25.2, id: 'prop.duck', radius: 0.16, phase: 0.3, lapS: 240,
        paddle: [{ tileX: 9.2, tileY: 23.6 }, { tileX: 11.4, tileY: 23.5 }, { tileX: 11.4, tileY: 25.2 }, { tileX: 9.4, tileY: 25.2 }],
        bank: { tileX: 13.15, tileY: 27.15 } },
    { tileX: 22.9, tileY: 25.7, id: 'prop.duck', radius: 0.14, phase: 2.1, lapS: 180,
        paddle: [{ tileX: 21.6, tileY: 24.25 }, { tileX: 22.5, tileY: 24.35 }, { tileX: 22.9, tileY: 25.4 }, { tileX: 22.1, tileY: 24.9 }],
        bank: { tileX: 23.55, tileY: 27.08 } },
    { tileX: 13.2, tileY: 8.2, id: 'prop.duck', radius: 0.18, phase: 4.0, lapS: 260,
        paddle: [{ tileX: 11.6, tileY: 8.3 }, { tileX: 13.5, tileY: 7.6 }, { tileX: 14.8, tileY: 8.6 }, { tileX: 13.4, tileY: 9.5 }, { tileX: 11.6, tileY: 9.4 }],
        bank: { tileX: 14.5, tileY: 7.4 } },
    { tileX: 15.8, tileY: 8.4, id: 'prop.duck', radius: 0.13, phase: 1.2, lapS: 220,
        paddle: [{ tileX: 14.6, tileY: 8.6 }, { tileX: 16.8, tileY: 8.1 }, { tileX: 17.5, tileY: 8.9 }, { tileX: 15.2, tileY: 9.3 }],
        bank: { tileX: 15.4, tileY: 7.6 } },
];

// W6.5 (AW-P4) — the herons' five shallows: a shore tile beside the NW
// lagoon or a lagoon tile that is shallow, never deep or bridge deck. Each
// heron stands on its `shallow`; an occasional `heron-relocation` event
// flies one to a free shallow and back.
export const HERON_SHALLOWS = [
    { tileX: 11.4, tileY: 10.6 },
    { tileX: 4.6, tileY: 10.4 },
    { tileX: 7.5, tileY: 11.5 },
    { tileX: 14.6, tileY: 12.5 },
    { tileX: 17.5, tileY: 13.4 },
];

// Herons wading at the shoreline (mostly still, gentle bob).
export const SHORE_FAUNA = [
    { tileX: 11.4, tileY: 10.6, id: 'prop.heron', shallow: 0 },
    { tileX: 4.6, tileY: 10.4, id: 'prop.heron', shallow: 1 },
];

// W8.4a (AD-P11) — land fauna, drawn by WildlifeRenderer's livestock region
// (no walk blocks, no fixtures). Each actor pauses briefly at each waypoint
// (grazing, pecking, tail-wagging/swaying, or looking around), then walks to
// the next at `speed` tiles/s, on its loop forever. Every point is open
// ground clear of buildings, props, trees, and the windmill stairs: the farm's
// north-shore meadow (cow east of the trough, sheep across the central pasture,
// goat by the hay wagon, two hens scratching by the skeps and crops), the dog
// patrolling the open paved Forge forecourt clear of the quenching trough and
// yard props, and the cat prowling the sunny Archive promenade in side profile.
// The livestock region draws above every building and tree, so no pose may
// overlap the art of a building it stands behind (livestock-routes.test.mjs),
// and the farm clearings keep the wood's trunks off the farm. `face` is the
// facing held at a point when it differs from the arriving walk. `tailFaces`
// lists the downwind facings an actor may hold tail to the rain (QW-3; both
// when omitted). Listed in draw priority: the zoom cap keeps the first N
// (livestockBudget).
export const LIVESTOCK_ROUTES = [
    { id: 'cow', sprite: 'prop.fauna.cow', speed: 0.24, holdS: [3.2, 6.8], phase: 0.12, kind: 'grazer',
        points: [
            { tileX: 6.25, tileY: 2.65, face: 'west' },
            { tileX: 6.65, tileY: 2.95, face: 'west' },
            { tileX: 6.5, tileY: 3.6, face: 'west' },
            { tileX: 5.95, tileY: 3.3, face: 'east' },
        ] },
    { id: 'sheep', sprite: 'prop.fauna.sheep', speed: 0.28, holdS: [2.8, 6.0], phase: 0.57, kind: 'grazer',
        points: [
            { tileX: 5.45, tileY: 3.25, face: 'east' },
            { tileX: 5.75, tileY: 3.65, face: 'west' },
            { tileX: 4.95, tileY: 3.65, face: 'east' },
            { tileX: 4.8, tileY: 3.28, face: 'east' },
        ] },
    { id: 'goat', sprite: 'prop.fauna.goat', speed: 0.34, holdS: [2.4, 5.2], phase: 0.31, kind: 'grazer',
        points: [
            { tileX: 3.95, tileY: 3.25, face: 'east' },
            { tileX: 4.05, tileY: 3.65, face: 'west' },
            { tileX: 3.3, tileY: 3.6, face: 'east' },
            { tileX: 3.25, tileY: 3.25, face: 'east' },
        ] },
    { id: 'dog', sprite: 'prop.fauna.dog', speed: 0.68, holdS: [2.8, 6.0], phase: 0.44, kind: 'roamer', night: 'away', wet: 'away',
        points: [
            { tileX: 25.1, tileY: 30.35, face: 'east' },
            { tileX: 26.4, tileY: 30.25, face: 'west' },
            { tileX: 26.85, tileY: 30.82, face: 'west' },
            { tileX: 25.95, tileY: 30.72, face: 'east' },
        ] },
    { id: 'cat', sprite: 'prop.fauna.cat', speed: 0.48, holdS: [3.2, 7.0], phase: 0.73, kind: 'roamer', night: 'roam', wet: 'away',
        points: [
            { tileX: 7.25, tileY: 20.3, face: 'east' },
            { tileX: 9.05, tileY: 20.15, face: 'east' },
            { tileX: 10.15, tileY: 21.0, face: 'west' },
            { tileX: 7.85, tileY: 21.3, face: 'west' },
        ] },
    { id: 'hen-b', sprite: 'prop.fauna.chicken', speed: 0.44, holdS: [1.6, 3.8], phase: 0.66, kind: 'hen', night: 'away', wet: 'away',
        points: [
            { tileX: 1.95, tileY: 3.25 },
            { tileX: 2.65, tileY: 3.15 },
            { tileX: 2.55, tileY: 3.65 },
            { tileX: 1.85, tileY: 3.55 },
        ] },
    { id: 'hen-a', sprite: 'prop.fauna.chicken', speed: 0.42, holdS: [1.8, 4.0], phase: 0.21, kind: 'hen', night: 'away', wet: 'away',
        points: [
            { tileX: 2.85, tileY: 3.05 },
            { tileX: 3.3, tileY: 3.2 },
            { tileX: 3.15, tileY: 3.65 },
            { tileX: 2.7, tileY: 3.5 },
        ] },
];

// W8.4a (AW-P15) — the `deer-at-dawn` ambient event (AmbientEvents,
// occasional tier, dawn only): a stag steps out of the treeline at `from`,
// walks to `graze`, grazes there and walks back, fading in and out over
// the first and last steps of the treeline so it never pops.
export const DEER_DAWN_ROUTE = Object.freeze({
    sprite: 'prop.fauna.deer',
    from: Object.freeze({ tileX: 9.4, tileY: 2.5 }),
    graze: Object.freeze({ tileX: 11.2, tileY: 2.85 }),
});

// Density thresholds for noise-driven flat features (widened ~2.5×, 2026-11-23).
// `BUSH_DENSITY` and `GRASS_TUFT_DENSITY` are noise thresholds in [0, 1] —
// a tile becomes a bush/tuft when its noise value falls in the band.
export const BUSH_DENSITY = { min: 0.04, max: 0.24 };
export const GRASS_TUFT_DENSITY = { min: 0.24, max: 0.50 };
// Flower-clump scatter. Wider meadow bands everywhere plus district `flowerBoost`.
// Flowers are flat and never block building sightlines.
export const FLOWER_DENSITY = { min: 0.02, max: 0.16 };

// W1.3 (OA-W1) — authored bathymetry features (tile coords; offset in tiles of
// signed distance; > 0 deepens, < 0 shoals; falloff (1 - (d / r)^2)^2 inside r).
export const BATHYMETRY_FEATURES = Object.freeze([
    // Dredged Harbor channel: open sea -> pier berths, deep stop up to the quay.
    Object.freeze({ kind: 'channel', points: [[40.5, 21.0], [37.5, 22.0], [33.5, 22.0]], r: 0.9, offset: +1.20 }),
    // Portal sandbar: a shoal off the SW beach under the Portal (2..5 x 29..32).
    Object.freeze({ kind: 'bar', center: [-1.4, 31.0], rx: 2.4, ry: 0.75, angle: 0.0, offset: -0.90 }),
    // Reef shelves under the sea stacks (OFFSHORE_SCENERY).
    Object.freeze({ kind: 'reef', center: [35.0, 0.5], r: 1.6, offset: -1.00 }),
    Object.freeze({ kind: 'reef', center: [37.5, 1.0], r: 1.4, offset: -0.90 }),
    Object.freeze({ kind: 'reef', center: [37.5, 4.5], r: 1.4, offset: -0.90 }),
    Object.freeze({ kind: 'reef', center: [-3.5, 20.5], r: 1.6, offset: -1.00 }),
    Object.freeze({ kind: 'reef', center: [16.5, 42.5], r: 1.4, offset: -0.90 }),
]);
