import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../config/constants.js';
import {
    WATER_POLYLINES,
    WATER_BASINS,
    BRIDGE_HINTS,
    PLANK_BRIDGES,
    HARBOR_DOCK_TILES,
    TREE_CLUSTERS,
    TREE_CLUMPS,
    BOULDERS,
    VEGETATION_DISTRICTS,
    SHORELINE_VEGETATION,
    SCENERY_CLEARINGS,
    BUSH_DENSITY,
    GRASS_TUFT_DENSITY,
    FLOWER_DENSITY,
    FOREST_FLOOR_REGIONS,
    TALL_TREE_RULES,
    TREE_AVENUES,
    WORLD_TREE,
    inWorldTreeIslet,
    DISTRICT_PROPS,
} from '../../config/scenery.js';
import { TREE_SPRITES, treeSpriteKey } from './FoliageRenderer.js';
import { inVillageMasonry, VILLAGE_WALL_ROUTES } from '../../config/townPlan.js';

const CARDINAL_DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
// Tree clumps: spiral probe count, ring step (tiles) and minimum trunk
// spacing². At 1× a large canopy is ~0.8 tile wide, so trunks 0.9 tile apart
// touch crowns into one mass without one canopy painting over the next.
const TREE_CLUMP_PROBES = 20;
const TREE_CLUMP_STEP = 0.72;
const TREE_TRUNK_SPACING_SQ = 0.81;
// A trunk stands this far inland of the drawn shoreline (tiles of the coast
// field's signed distance; the coast is drawn sub-tile, so a land tile can
// still read as water at the trunk). Willows are waterside trees and may root
// closer, never in the water.
const TREE_COAST_INLAND = 0.35;
const WILLOW_COAST_INLAND = 0.15;
// The world ash's islet tiles: every tile whose centre the islet's oval covers
// (scenery.js `inWorldTreeIslet`, the same test CoastBake seeds its shore from).
const WORLD_TREE_ISLET = new Set();
for (let ty = 0; ty < MAP_SIZE; ty++) {
    for (let tx = 0; tx < MAP_SIZE; tx++) {
        if (inWorldTreeIslet((tx - ty) * TILE_WIDTH / 2, (tx + ty + 1) * TILE_HEIGHT / 2)) WORLD_TREE_ISLET.add(`${tx},${ty}`);
    }
}
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
// 5.5 — where a villager may stand on a walk tile when a tall crown is tested
// for hiding it (tile-space offsets from the tile centre).
const TALL_TREE_BODY_SAMPLES = Object.freeze([[0, 0], [0.35, 0], [-0.35, 0], [0, 0.35], [0, -0.35]]);
// 5.5 — a woodland `stand`: candidate trunk points at the quarter points of
// each tile, each jittered by up to ± half TALL_STAND_JITTER tile (hashed).
const TALL_STAND_LATTICE = Object.freeze([[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]);
const TALL_STAND_JITTER = 0.3;
// Trees stand inside the village wall: a trunk keeps this many tiles from the
// wall line and never stands on its seaward side (its roots would show on the
// footing below the palisade).
const WALL_TREE_CLEARANCE = 0.3;
// A body's foot keeps this many tiles from the village's masonry: the
// curtain's half-thickness (0.1875) plus a body's half-width, so the lattice
// nodes 0.1 tile inside the wall line are closed and the row inside stays open.
const WALL_MASS_REACH = 0.3;
// 5.5 — a tall crown stays over the island: every point of its outline (an
// ellipse filling the crown box, sampled at CROWN_OUTLINE_SAMPLES points)
// stands over ground inside the map and off the sea and the harbour, so no
// crown overhangs the coast past the palisade's ends or the island's rim. A
// crown only ever reaches inland of its trunk, so behind the wall line it
// stays behind the palisade.
const CROWN_OUTLINE_SAMPLES = 16;
// 5.3 — canopy variants: 0 authored, 1 deep/cool, 2 sunlit/yellow. Deep woods
// turn up to this share of their sunlit trees deep, meadow edges the same
// share of their deep trees sunlit; flowers within MEADOW_REACH tiles mark a
// meadow (MEADOW_FLOWERS of them is a full meadow).
const CANOPY_VARIANTS = 3;
const CANOPY_BIAS_SHARE = 0.7;
const MEADOW_REACH = 3;
const MEADOW_FLOWERS = 4;

const fract = (value) => value - Math.floor(value);

// The plan's per-tree hash (TF-3). Every tree record carries the biased
// result as `variant`; the canopy caches and the ground bake's litter both
// read it, so a tree and the leaves under it agree.
function canopyVariantHash(tileX, tileY) {
    return fract(Math.sin(tileX * 91.7 + tileY * 17.3) * 43758.55);
}

export class SceneryEngine {
    constructor({ world, terrainSeed, tileNoise, smoothNoise = null }) {
        this.world = world;
        this.terrainSeed = terrainSeed;
        this.tileNoise = tileNoise; // (x, y) -> [0, 1]
        // Low-frequency value noise (x, y, scale) -> [0, 1] for coherent
        // masses; falls back to the per-tile hash when not provided.
        this.smoothNoise = smoothNoise || ((x, y) => this.tileNoise(Math.round(x), Math.round(y)));

        this.waterTiles = new Set();
        this.deepWaterTiles = new Set();
        this.lagoonWaterTiles = new Set(); // river-kind basin/polyline water tiles
        this.waterMeta = new Map(); // key -> { source, kind, region, depth, surface, weatherProfile }
        this.shoreTiles = new Set();
        this.wetShoreTiles = new Set(); // deterministic shore subset that glistens after rain (#7)
        this.bridgeTiles = new Map(); // key -> { orientation: 'NS' | 'EW' }
        this.bushTiles = new Map();    // key -> { variant: 0..2 }
        this.grassTuftTiles = new Map(); // key -> { variant: 0..1 }
        this.flowerTiles = new Map();  // key -> { variant: 0..2 }
        this.smallRockTiles = new Set();
        this.treeProps = [];           // { tileX, tileY, species, size, variant }
        this.boulderProps = [];        // { tileX, tileY, variant, scale }

        this._buildingFootprints = this._collectBuildingFootprints();
        this._walkBlocks = this._collectWalkBlocks();
        this._buildingSceneryZones = this._collectBuildingSceneryZones();

        this._generateWater();
        this._finalizeWaterMetadata();
        this._generateShorelines();
        // Bridges, vegetation, rocks come in later tasks; left empty for now.
    }

    // --- Public accessors -------------------------------------------------

    getWaterTiles() { return this.waterTiles; }
    getDeepWaterTiles() { return this.deepWaterTiles; }
    getLagoonWaterTiles() { return this.lagoonWaterTiles; }
    getWaterMeta() { return this.waterMeta; }
    getShoreTiles() { return this.shoreTiles; }
    // Low-lying shore tiles where rain pools into a wet sheen (#7). A stable
    // ~40% subset keyed off terrainSeed so puddles land on the same tiles every
    // frame and never strobe.
    getWetShoreTiles() { return this.wetShoreTiles; }
    getBridgeTiles() { return this.bridgeTiles; }
    getBushTiles() { return this.bushTiles; }
    getGrassTuftTiles() { return this.grassTuftTiles; }
    getFlowerTiles() { return this.flowerTiles; }
    getTreeProps() { return this.treeProps; }
    getBoulderProps() { return this.boulderProps; }

    // --- Generation -------------------------------------------------------

    _collectBuildingFootprints() {
        const set = new Set();
        if (!this.world?.buildings) return set;
        for (const b of this.world.buildings.values()) {
            const x0 = Math.floor(b.position.tileX);
            const y0 = Math.floor(b.position.tileY);
            for (let dx = 0; dx < b.width; dx++) {
                for (let dy = 0; dy < b.height; dy++) {
                    set.add(`${x0 + dx},${y0 + dy}`);
                }
            }
        }
        return set;
    }

    // Tiles no body may stand on or cross: building footprints, their walk
    // exclusion rects, the lattice nodes round the foot of a baked fixture
    // marked `walkBlock` (DISTRICT_PROPS), every node under the village's
    // stone (`_wallMassNodes`) and the world ash's islet (WORLD_TREE.islet:
    // its roots cover it, so nothing is generated there either). A baked
    // fixture is drawn under every body, so a body behind or beside it would
    // stand on it; with the nodes round its foot blocked no path stops there
    // or steps across it (a diagonal step needs both corner nodes).
    _collectWalkBlocks() {
        const set = new Set(this._buildingFootprints);
        for (const key of this._wallMassNodes()) set.add(key);
        for (const key of WORLD_TREE_ISLET) set.add(key);
        for (const prop of DISTRICT_PROPS) {
            if (!prop.walkBlock) continue;
            for (const x of new Set([Math.floor(prop.tileX), Math.ceil(prop.tileX)])) {
                for (const y of new Set([Math.floor(prop.tileY), Math.ceil(prop.tileY)])) set.add(`${x},${y}`);
            }
        }
        if (!this.world?.buildings) return set;
        for (const b of this.world.buildings.values()) {
            const rects = typeof b.walkExclusionRects === 'function'
                ? b.walkExclusionRects()
                : [];
            for (const rect of rects) {
                for (let x = rect.x0; x <= rect.x1; x++) {
                    for (let y = rect.y0; y <= rect.y1; y++) {
                        set.add(`${x},${y}`);
                    }
                }
            }
        }
        // A landmark's open floor (the Tavern's veranda) is walked on.
        for (const b of this.world.buildings.values()) {
            for (const rect of b.openFloorRects?.() || []) {
                for (let x = rect.x0; x <= rect.x1; x++) {
                    for (let y = rect.y0; y <= rect.y1; y++) set.delete(`${x},${y}`);
                }
            }
        }
        return set;
    }

    // The lattice nodes whose foot lies within WALL_MASS_REACH of the
    // village's stone (townPlan `inVillageMasonry`: the curtain, the
    // gatehouse and its drums, the sea tower). The arch passage stays open:
    // the gate's one way in.
    _wallMassNodes() {
        const out = [];
        for (let y = 0; y < MAP_SIZE; y++) {
            for (let x = 0; x < MAP_SIZE; x++) {
                if (inVillageMasonry(x, y, WALL_MASS_REACH)) out.push(`${x},${y}`);
            }
        }
        return out;
    }

    _collectBuildingSceneryZones() {
        const zones = [];
        if (!this.world?.buildings) return zones;
        for (const b of this.world.buildings.values()) {
            const x0 = b.position.tileX;
            const y0 = b.position.tileY;
            const padding = b.scenery?.excludePadding || {};
            const clearance = b.scenery?.tallPropClearance ?? 0;
            const padX = Math.max(padding.x ?? 0, clearance);
            const padY = Math.max(padding.y ?? 0, clearance);
            zones.push({
                type: b.type,
                footprint: {
                    x0,
                    y0,
                    x1: x0 + b.width,
                    y1: y0 + b.height,
                },
                padded: {
                    x0: x0 - padX,
                    y0: y0 - padY,
                    x1: x0 + b.width + padX,
                    y1: y0 + b.height + padY,
                },
                sightline: b.scenery?.sightline || null,
            });
        }
        return zones;
    }

    // Polylines, then basins; the world ash's islet is land whatever the
    // basins cover (its keys never enter the water mask, so depth, shore and
    // coast all read it as land).
    _generateWater() {
        for (const poly of WATER_POLYLINES) {
            this._rasterizePolyline(poly);
        }
        for (const basin of WATER_BASINS) {
            this._rasterizeBasin(basin);
        }
        for (const key of WORLD_TREE_ISLET) {
            this.waterTiles.delete(key);
            this.waterMeta.delete(key);
        }
    }

    // True on the world ash's islet (WORLD_TREE.islet).
    isWorldTreeIslet(key) {
        return WORLD_TREE_ISLET.has(key);
    }

    _rasterizePolyline({ kind, width, points, region = null, surface = null, weatherProfile = null, flowX = null, flowY = null }) {
        if (!points || points.length < 2) return;

        // Bounding box (inclusive), padded by width.
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const [px, py] of points) {
            if (px < minX) minX = px;
            if (px > maxX) maxX = px;
            if (py < minY) minY = py;
            if (py > maxY) maxY = py;
        }
        const pad = Math.ceil(width) + 1;
        const x0 = Math.max(0, Math.floor(minX - pad));
        const x1 = Math.min(MAP_SIZE - 1, Math.ceil(maxX + pad));
        const y0 = Math.max(0, Math.floor(minY - pad));
        const y1 = Math.min(MAP_SIZE - 1, Math.ceil(maxY + pad));

        for (let ty = y0; ty <= y1; ty++) {
            for (let tx = x0; tx <= x1; tx++) {
                const key = `${tx},${ty}`;
                if (this._buildingFootprints.has(key)) continue;
                const d = this._distanceToPolyline(tx + 0.5, ty + 0.5, points);
                // Soften edges with per-tile noise so the bank isn't too clean.
                const noise = this.tileNoise(tx + 53, ty + 19);
                const localWidth = width + (noise - 0.5) * 0.45;
                if (d <= localWidth) {
                    // B1 — per-tile downstream unit vector from the nearest
                    // segment (point order is upstream→downstream). Feeds the
                    // river-flow streak pass in IsometricRenderer.
                    const dir = this._nearestSegmentDir(tx + 0.5, ty + 0.5, points);
                    this._markWaterTile(key, {
                        source: 'polyline',
                        kind,
                        region: region || this._defaultWaterRegion(kind),
                        depth: 'shallow',
                        surface: surface || this._defaultWaterSurface(kind),
                        weatherProfile: weatherProfile || this._defaultWaterWeatherProfile(kind),
                        flowX,
                        flowY,
                        flowDirX: dir.x,
                        flowDirY: dir.y,
                    });
                    if (kind === 'lagoon' || region === 'lagoon' || weatherProfile === 'lagoon') this.lagoonWaterTiles.add(key);
                }
            }
        }
    }

    _distanceToPolyline(x, y, points) {
        let best = Infinity;
        for (let i = 0; i < points.length - 1; i++) {
            const d = this._distanceToSegment(x, y, points[i], points[i + 1]);
            if (d < best) best = d;
        }
        return best;
    }

    _distanceToSegment(x, y, [ax, ay], [bx, by]) {
        const dx = bx - ax;
        const dy = by - ay;
        const len2 = dx * dx + dy * dy;
        if (len2 === 0) return Math.hypot(x - ax, y - ay);
        let t = ((x - ax) * dx + (y - ay) * dy) / len2;
        t = Math.max(0, Math.min(1, t));
        const cx = ax + t * dx;
        const cy = ay + t * dy;
        return Math.hypot(x - cx, y - cy);
    }

    // Downstream unit direction of the polyline segment nearest (x, y).
    // Points are authored upstream→downstream, so the segment vector already
    // points the way the water flows. Returns { x: 0, y: 0 } if degenerate.
    _nearestSegmentDir(x, y, points) {
        let best = Infinity;
        let dirX = 0;
        let dirY = 0;
        for (let i = 0; i < points.length - 1; i++) {
            const d = this._distanceToSegment(x, y, points[i], points[i + 1]);
            if (d < best) {
                best = d;
                const sx = points[i + 1][0] - points[i][0];
                const sy = points[i + 1][1] - points[i][1];
                const len = Math.hypot(sx, sy);
                if (len > 0) { dirX = sx / len; dirY = sy / len; }
            }
        }
        return { x: dirX, y: dirY };
    }

    _deepDistanceForRegion(region) {
        // BFS shore distance (tiles) at which water reads as deep. Sea/harbor
        // keep a two-tile shallow shelf; lagoon/river deepen one step in so
        // their center channel still reads.
        if (region === 'sea' || region === 'openSea') return 2;
        if (region === 'harbor') return 2;
        return 1;
    }

    _rasterizeBasin({ kind, centerX, centerY, radiusX, radiusY, edgeNoise = 0.15, region = null, surface = null, weatherProfile = null, flowX = null, flowY = null }) {
        const x0 = Math.max(0, Math.floor(centerX - radiusX - 1));
        const x1 = Math.min(MAP_SIZE - 1, Math.ceil(centerX + radiusX + 1));
        const y0 = Math.max(0, Math.floor(centerY - radiusY - 1));
        const y1 = Math.min(MAP_SIZE - 1, Math.ceil(centerY + radiusY + 1));

        for (let ty = y0; ty <= y1; ty++) {
            for (let tx = x0; tx <= x1; tx++) {
                const key = `${tx},${ty}`;
                if (this._buildingFootprints.has(key)) continue;
                const nx = (tx + 0.5 - centerX) / radiusX;
                const ny = (ty + 0.5 - centerY) / radiusY;
                const d = nx * nx + ny * ny;
                const noise = (this.tileNoise(tx + 313, ty + 197) - 0.5) * edgeNoise;
                if (d <= 1 + noise) {
                    this._markWaterTile(key, {
                        source: 'basin',
                        kind,
                        region: region || this._defaultWaterRegion(kind),
                        depth: 'shallow',
                        surface: surface || this._defaultWaterSurface(kind),
                        weatherProfile: weatherProfile || this._defaultWaterWeatherProfile(kind),
                        flowX,
                        flowY,
                    });
                    if (kind === 'lagoon' || region === 'lagoon' || weatherProfile === 'lagoon') this.lagoonWaterTiles.add(key);
                }
            }
        }
    }

    _markWaterTile(key, meta = {}) {
        this.waterTiles.add(key);
        const current = this.waterMeta.get(key) || {};
        this.waterMeta.set(key, {
            ...current,
            ...meta,
        });
    }

    _finalizeWaterMetadata() {
        // Depth comes from a BFS distance-to-land field over the finished water
        // mask, not from per-shape ratios: the distance field is noise-free, so
        // deep water forms one coherent interior mass with a shallow rim instead
        // of per-tile deep/shallow peppering (the "checkerboard lagoon").
        const shoreDistances = this._computeWaterShoreDistances();
        const finalEntries = [];
        for (const key of this.waterTiles) {
            const [x, y] = key.split(',').map(Number);
            const current = this.waterMeta.get(key) || {};
            const openness = this._waterOpenness(x, y);
            const region = current.region || this._defaultWaterRegion(current.kind);
            const surface = current.surface || this._defaultWaterSurface(current.kind);
            const weatherProfile = current.weatherProfile || this._defaultWaterWeatherProfile(current.kind);
            const semanticKind = region === 'harbor'
                ? 'harbor'
                : region === 'sea' || region === 'openSea'
                    ? 'sea'
                    : region === 'lagoon'
                        ? 'lagoon'
                        : current.kind || 'water';
            const flowX = Number.isFinite(Number(current.flowX)) ? Number(current.flowX) : this._defaultFlowX(surface, region);
            const flowY = Number.isFinite(Number(current.flowY)) ? Number(current.flowY) : this._defaultFlowY(surface, region);
            // B1 — keep the polyline-derived downstream unit vector when present;
            // otherwise fall back to the normalized default flow so basin/generated
            // current tiles still carry a coherent direction.
            let flowDirX = Number(current.flowDirX);
            let flowDirY = Number(current.flowDirY);
            if (!Number.isFinite(flowDirX) || !Number.isFinite(flowDirY) || (flowDirX === 0 && flowDirY === 0)) {
                const len = Math.hypot(flowX, flowY);
                flowDirX = len > 0 ? flowX / len : 0;
                flowDirY = len > 0 ? flowY / len : 0;
            }
            const shoreDistance = shoreDistances.get(key) ?? 0;
            const finalMeta = {
                source: current.source || 'generated',
                kind: semanticKind,
                region,
                depth: shoreDistance >= this._deepDistanceForRegion(region) ? 'deep' : 'shallow',
                openness,
                shoreDistance,
                surface,
                weatherProfile,
                flowX,
                flowY,
                flowDirX,
                flowDirY,
            };
            this.waterMeta.set(key, finalMeta);
            finalEntries.push([key, finalMeta]);
        }

        this.deepWaterTiles.clear();
        this.lagoonWaterTiles.clear();
        for (const [key, meta] of finalEntries) {
            if (meta.depth === 'deep') this.deepWaterTiles.add(key);
            if (meta.kind === 'lagoon' || meta.region === 'lagoon' || meta.weatherProfile === 'lagoon') {
                this.lagoonWaterTiles.add(key);
            }
        }
    }

    // Multi-source BFS over the water mask. Distance 0 = water tile touching
    // land; each step inward increments. Drives depth classification and
    // shoreline tints. 3.4 — the map edge is open ocean for sea/openSea/harbor
    // tiles (the island sits IN the sea), so the east sea no longer grows a
    // shallow rim along the map edge; lagoon and river keep the edge as bank.
    _computeWaterShoreDistances() {
        const distances = new Map();
        const queue = [];
        for (const key of this.waterTiles) {
            const comma = key.indexOf(',');
            const x = Number(key.slice(0, comma));
            const y = Number(key.slice(comma + 1));
            const region = this.waterMeta.get(key)?.region;
            const edgeIsSea = region === 'sea' || region === 'openSea' || region === 'harbor';
            let touchesLand = false;
            for (const [dx, dy] of CARDINAL_DIRS) {
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx >= MAP_SIZE || ny < 0 || ny >= MAP_SIZE) {
                    if (edgeIsSea) continue;
                    touchesLand = true;
                    break;
                }
                if (!this.waterTiles.has(`${nx},${ny}`)) {
                    touchesLand = true;
                    break;
                }
            }
            if (touchesLand) {
                distances.set(key, 0);
                queue.push(key);
            }
        }
        let head = 0;
        while (head < queue.length) {
            const key = queue[head++];
            const comma = key.indexOf(',');
            const x = Number(key.slice(0, comma));
            const y = Number(key.slice(comma + 1));
            const distance = distances.get(key);
            for (const [dx, dy] of CARDINAL_DIRS) {
                const nextKey = `${x + dx},${y + dy}`;
                if (!this.waterTiles.has(nextKey) || distances.has(nextKey)) continue;
                distances.set(nextKey, distance + 1);
                queue.push(nextKey);
            }
        }
        return distances;
    }

    _waterOpenness(tileX, tileY) {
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

    _defaultFlowX(surface, region) {
        if (surface === 'current' || region === 'river' || region === 'lagoon') return 0.62;
        if (surface === 'harbor' || region === 'harbor') return 0.18;
        if (surface === 'surf' || region === 'sea' || region === 'openSea') return -0.22;
        return 0;
    }

    _defaultFlowY(surface, region) {
        if (surface === 'current' || region === 'river' || region === 'lagoon') return 0.34;
        if (surface === 'harbor' || region === 'harbor') return -0.10;
        if (surface === 'surf' || region === 'sea' || region === 'openSea') return 0.14;
        return 0;
    }

    _defaultWaterRegion(kind) {
        if (kind === 'river' || kind === 'lagoon') return 'lagoon';
        if (kind === 'sea') return 'sea';
        if (kind === 'harbor') return 'harbor';
        if (kind === 'moat') return 'moat';
        return kind || 'water';
    }

    _defaultWaterSurface(kind) {
        if (kind === 'river' || kind === 'lagoon') return 'current';
        if (kind === 'harbor') return 'harbor';
        if (kind === 'sea') return 'surf';
        if (kind === 'moat') return 'surf';
        return 'calm';
    }

    _defaultWaterWeatherProfile(kind) {
        if (kind === 'river' || kind === 'lagoon') return 'lagoon';
        if (kind === 'harbor') return 'harbor';
        if (kind === 'sea') return 'openSea';
        if (kind === 'moat') return 'openSea';
        return 'water';
    }

    _generateShorelines() {
        for (const key of this.waterTiles) {
            const comma = key.indexOf(',');
            const x = Number(key.slice(0, comma));
            const y = Number(key.slice(comma + 1));
            for (const [dx, dy] of CARDINAL_DIRS) {
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx >= MAP_SIZE || ny < 0 || ny >= MAP_SIZE) continue;
                const nKey = `${nx},${ny}`;
                if (!this.waterTiles.has(nKey) && !this._buildingFootprints.has(nKey)) {
                    this.shoreTiles.add(nKey);
                    // Deterministic wet subset: the lower, smoother shore tiles
                    // (high terrainSeed) hold rain longest. Stable across frames.
                    const seed = this.terrainSeed[ny * MAP_SIZE + nx] || 0;
                    if (seed > 0.6) this.wetShoreTiles.add(nKey);
                }
            }
        }
    }

    _keyFor(tileX, tileY) {
        return `${Math.floor(tileX)},${Math.floor(tileY)}`;
    }

    isBlockedForFlatScenery(tileX, tileY, pathTiles, bridgeTiles) {
        const key = this._keyFor(tileX, tileY);
        return this.waterTiles.has(key)
            || pathTiles.has(key)
            || bridgeTiles.has(key)
            || this._walkBlocks.has(key);
    }

    isBlockedForTallScenery(tileX, tileY, pathTiles, bridgeTiles) {
        if (tileX < 0 || tileX >= MAP_SIZE || tileY < 0 || tileY >= MAP_SIZE) return true;
        if (this.isBlockedForFlatScenery(tileX, tileY, pathTiles, bridgeTiles)) return true;
        return !this.clearsBuildingSightlines(tileX, tileY);
    }

    clearsBuildingSightlines(tileX, tileY) {
        const x = Number.isInteger(tileX) ? tileX + 0.5 : tileX;
        const y = Number.isInteger(tileY) ? tileY + 0.5 : tileY;
        for (const zone of this._buildingSceneryZones) {
            if (this._pointInRect(x, y, zone.padded)) return false;
            if (zone.sightline && this._pointInRect(x, y, zone.sightline)) return false;
        }
        return true;
    }

    getBuildingSceneryZones() {
        return this._buildingSceneryZones;
    }

    _pointInRect(x, y, rect) {
        return x >= rect.x0 && x <= rect.x1 && y >= rect.y0 && y <= rect.y1;
    }

    _isBlockedForScenery(key, pathTiles, bridgeTiles) {
        const comma = key.indexOf(',');
        const x = Number(key.slice(0, comma));
        const y = Number(key.slice(comma + 1));
        return this.isBlockedForFlatScenery(x, y, pathTiles, bridgeTiles);
    }

    _distanceToWater(tileX, tileY) {
        const maxDistance = SHORELINE_VEGETATION.maxWaterDistance ?? 1;
        for (let distance = 1; distance <= maxDistance; distance++) {
            for (let dy = -distance; dy <= distance; dy++) {
                for (let dx = -distance; dx <= distance; dx++) {
                    if (Math.abs(dx) + Math.abs(dy) !== distance) continue;
                    if (this.waterTiles.has(`${tileX + dx},${tileY + dy}`)) {
                        return distance;
                    }
                }
            }
        }
        return Infinity;
    }

    _districtBias(tileX, tileY, field) {
        let bias = 0;
        for (const district of VEGETATION_DISTRICTS) {
            const dx = tileX + 0.5 - district.centerX;
            const dy = tileY + 0.5 - district.centerY;
            const distance = Math.hypot(dx, dy);
            if (distance > district.radius) continue;
            const falloff = 1 - distance / district.radius;
            bias += (district[field] ?? 0) * falloff;
        }
        return bias;
    }

    _shorelineBias(tileX, tileY, field) {
        if (this._distanceToWater(tileX, tileY) === Infinity) return 0;
        return SHORELINE_VEGETATION[field] ?? 0;
    }

    _clearingBias(tileX, tileY) {
        let bias = 0;
        for (const clearing of SCENERY_CLEARINGS) {
            const dx = tileX + 0.5 - clearing.centerX;
            const dy = tileY + 0.5 - clearing.centerY;
            const distance = Math.hypot(dx, dy);
            if (distance > clearing.radius) continue;
            const falloff = 1 - distance / clearing.radius;
            bias += (clearing.strength ?? 0) * falloff;
        }
        return bias;
    }

    _nearPathNegativeSpace(tileX, tileY, pathTiles, bridgeTiles) {
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (dx === 0 && dy === 0) continue;
                const key = `${tileX + dx},${tileY + dy}`;
                if (bridgeTiles.has(key)) return 0.24;
                if (pathTiles.has(key)) return 0.08;
            }
        }
        return 0;
    }

    _passesFlatPropSpacing(tileX, tileY, kind) {
        const stride = kind === 'bush' ? 3 : 2;
        const cellX = Math.floor(tileX / stride);
        const cellY = Math.floor(tileY / stride);
        return this.tileNoise(cellX + (kind === 'bush' ? 401 : 503), cellY + 607) > 0.24;
    }

    _passesTreeSpacing(x, y, yields = null) {
        for (const tree of this.treeProps) {
            if (yields?.(tree)) continue;
            const dx = tree.tileX - x;
            const dy = tree.tileY - y;
            if ((dx * dx + dy * dy) < TREE_TRUNK_SPACING_SQ) return false;
        }
        return true;
    }

    generateBridges() {
        // Authored crossings only. Other water/path overlaps stay non-walkable.
        for (const hint of BRIDGE_HINTS) {
            const key = `${hint.tileX},${hint.tileY}`;
            if (!this.waterTiles.has(key)) continue;
            this._addBridgeSpan(hint.tileX, hint.tileY, hint.orientation, hint);
        }
        // Plank crossings: single-file, walkable, drawn per-tile from the
        // bridge.ew plank asset (mirrored horizontally for NS spans) rather
        // than as a landmark span.
        for (const hint of PLANK_BRIDGES) {
            const key = `${hint.tileX},${hint.tileY}`;
            if (!this.waterTiles.has(key)) continue;
            const meta = { ...hint, kind: 'plank', widthRadius: 0, walkableRadius: 0 };
            this._addBridgeSpan(hint.tileX, hint.tileY, hint.orientation, meta);
            // A plank lands on dry ground: carry its deck over the wet shore
            // tile at each end, which the coast bake paints as shallow water,
            // so the planks meet the bank instead of stopping short of it.
            if (hint.landings) this._addPlankLandings(hint, meta);
        }
        this._addHarborDocks();
    }

    _addPlankLandings(hint, meta) {
        const axis = (hint.orientation || this._inferOrientation(hint.tileX, hint.tileY)) === 'EW' ? [1, 0] : [0, 1];
        for (const direction of [-1, 1]) {
            let x = hint.tileX;
            let y = hint.tileY;
            while (this.bridgeTiles.get(`${x + axis[0] * direction},${y + axis[1] * direction}`)?.bridgeId === hint.id) {
                x += axis[0] * direction;
                y += axis[1] * direction;
            }
            const lx = x + axis[0] * direction;
            const ly = y + axis[1] * direction;
            const key = `${lx},${ly}`;
            if (lx < 0 || lx >= MAP_SIZE || ly < 0 || ly >= MAP_SIZE) continue;
            if (!this.shoreTiles.has(key) || this.waterTiles.has(key) || this._buildingFootprints.has(key)) continue;
            this._addBridgeTile(lx, ly, hint.orientation, meta);
        }
    }

    _addBridgeSpan(tileX, tileY, forcedOrientation, meta = {}) {
        const orientation = forcedOrientation || this._inferOrientation(tileX, tileY);
        const spanAxis = orientation === 'EW' ? [1, 0] : [0, 1];
        const bridgeLine = [[tileX, tileY]];
        this._addBridgeTile(tileX, tileY, orientation, meta);

        for (const direction of [-1, 1]) {
            for (let step = 1; step <= 4; step++) {
                const nx = tileX + spanAxis[0] * step * direction;
                const ny = tileY + spanAxis[1] * step * direction;
                if (nx < 0 || nx >= MAP_SIZE || ny < 0 || ny >= MAP_SIZE) break;
                const key = `${nx},${ny}`;
                if (this._buildingFootprints.has(key)) break;
                if (!this.waterTiles.has(key)) break;
                this._addBridgeTile(nx, ny, orientation, meta);
                bridgeLine.push([nx, ny]);
            }
        }

        // Make authored city crossings read as landmark bridges rather than
        // single-file planks. Only widen over existing water so land, building
        // footprints, and authored shore shapes keep control.
        const crossAxis = orientation === 'EW' ? [0, 1] : [1, 0];
        const widthRadius = Math.max(0, Math.floor(meta.widthRadius ?? 1));
        const walkableRadius = Math.max(0, Math.min(widthRadius, Math.floor(meta.walkableRadius ?? widthRadius)));
        for (const [bx, by] of bridgeLine) {
            for (let offset = -widthRadius; offset <= widthRadius; offset++) {
                if (offset === 0) continue;
                const nx = bx + crossAxis[0] * offset;
                const ny = by + crossAxis[1] * offset;
                if (nx < 0 || nx >= MAP_SIZE || ny < 0 || ny >= MAP_SIZE) continue;
                const key = `${nx},${ny}`;
                if (this._buildingFootprints.has(key)) continue;
                if (!this.waterTiles.has(key)) continue;
                this._addBridgeTile(nx, ny, orientation, {
                    ...meta,
                    walkable: Math.abs(offset) <= walkableRadius,
                });
            }
        }
    }

    _addBridgeTile(tileX, tileY, orientation, meta = {}) {
        const key = `${tileX},${tileY}`;
        this.bridgeTiles.set(key, {
            orientation,
            kind: meta.kind || 'landmark',
            bridgeId: meta.id || null,
            style: meta.style || 'civic',
            deckRise: Number(meta.deckRise) || 0,
            deckProfile: meta.deckProfile || null,
            nearRail: meta.nearRail || null,
            laneOffsetPx: Number.isFinite(meta.laneOffsetPx) ? meta.laneOffsetPx : null,
            landingLaneOffsetPx: Number.isFinite(meta.landingLaneOffsetPx) ? meta.landingLaneOffsetPx : null,
            circulationMode: meta.circulationMode || (meta.kind === 'plank' ? 'platoon' : 'two-way'),
            treeExclusion: meta.treeExclusion !== false,
            underDeckShadow: meta.underDeckShadow !== false,
            walkable: meta.walkable !== false,
        });
    }

    _addHarborDocks() {
        for (const dock of HARBOR_DOCK_TILES) {
            const { tileX, tileY, orientation = 'EW', style = 'causeway' } = dock;
            if (tileX < 0 || tileX >= MAP_SIZE || tileY < 0 || tileY >= MAP_SIZE) continue;
            const key = `${tileX},${tileY}`;
            if (this._buildingFootprints.has(key)) continue;
            if (!this.waterTiles.has(key)) continue;
            this.bridgeTiles.set(key, { orientation, kind: 'dock', style });
        }
    }

    _inferOrientation(tileX, tileY) {
        // EW bridge if water extends left/right; NS if it extends up/down.
        const eastWater = this.waterTiles.has(`${tileX + 1},${tileY}`);
        const westWater = this.waterTiles.has(`${tileX - 1},${tileY}`);
        const northWater = this.waterTiles.has(`${tileX},${tileY - 1}`);
        const southWater = this.waterTiles.has(`${tileX},${tileY + 1}`);
        const ew = (eastWater ? 1 : 0) + (westWater ? 1 : 0);
        const ns = (northWater ? 1 : 0) + (southWater ? 1 : 0);
        return ew >= ns ? 'EW' : 'NS';
    }

    generateFlatVegetation(pathTiles, bridgeTiles) {
        for (let y = 0; y < MAP_SIZE; y++) {
            for (let x = 0; x < MAP_SIZE; x++) {
                const key = `${x},${y}`;
                if (this._isBlockedForScenery(key, pathTiles, bridgeTiles)) continue;

                // Low-frequency field for density bands: bushes/tufts/flowers
                // clump into coherent drifts instead of per-tile confetti.
                const noise = this.smoothNoise(x + 109, y + 67, 4);
                const clearing = this._clearingBias(x, y) + this._nearPathNegativeSpace(x, y, pathTiles, bridgeTiles);
                const bushMax = Math.min(0.42, BUSH_DENSITY.max
                    + this._districtBias(x, y, 'bushBoost')
                    + this._shorelineBias(x, y, 'bushBoost')
                    - clearing);
                const grassMax = Math.min(0.58, GRASS_TUFT_DENSITY.max
                    + this._districtBias(x, y, 'grassBoost')
                    + this._shorelineBias(x, y, 'grassBoost')
                    - clearing * 0.7);
                if (noise >= BUSH_DENSITY.min && noise < bushMax && this._passesFlatPropSpacing(x, y, 'bush')) {
                    const variant = Math.floor(this.tileNoise(x + 7, y + 13) * 3);
                    this.bushTiles.set(key, { variant });
                } else if (noise >= GRASS_TUFT_DENSITY.min && noise < grassMax && this._passesFlatPropSpacing(x, y, 'grass')) {
                    this.grassTuftTiles.set(key, { variant: Math.floor(this.tileNoise(x + 21, y + 5) * 2) });
                }

                // Flower clumps: independent of bushes/tufts, denser in the
                // lived-in districts (flowerBoost). Flat, so sightline-safe.
                if (!this.bushTiles.has(key) && !this.grassTuftTiles.has(key)) {
                    const fNoise = this.smoothNoise(x + 131, y + 89, 3.5);
                    const flowerMax = Math.min(0.30, FLOWER_DENSITY.max
                        + this._districtBias(x, y, 'flowerBoost')
                        + this._shorelineBias(x, y, 'flowerBoost')
                        - clearing * 0.4);
                    if (fNoise >= FLOWER_DENSITY.min && fNoise < flowerMax && this._passesFlatPropSpacing(x, y, 'grass')) {
                        this.flowerTiles.set(key, { variant: Math.floor(this.tileNoise(x + 53, y + 29) * 3) });
                    }
                }
            }
        }
    }

    // Trees grow in clumps of 3–7 (varied species and size) instead of an even
    // per-tile sprinkle, so woods read as masses and the ground between them
    // breathes. Authored TREE_CLUMPS compose the settlement (framing districts
    // and water edges); TREE_CLUSTERS seed the outer woodlands procedurally.
    // Species follow the biome: willow only within one tile of water, oak for
    // the civic and scholars' ground, pine for the windbreaks. The world ash
    // (WORLD_TREE) is authored: added last, variant 0 (its canopy follows the
    // season, not a variant).
    // `nearBusyWalk` keeps clumps and woodland off the busiest walk's verge;
    // the authored avenue rows line a walk on purpose and skip it.
    generateTrees(pathTiles, bridgeTiles, isExcluded = null, coastDistance = null, nearBusyWalk = null) {
        this.treeProps = [];
        this._coastDistance = coastDistance;
        const clumpCentres = [];
        const ctx = {
            pathTiles,
            bridgeTiles,
            isExcluded: nearBusyWalk ? (x, y) => Boolean(isExcluded?.(x, y)) || nearBusyWalk(x, y) : isExcluded,
        };
        for (const anchor of TREE_CLUMPS) {
            const placed = this._growTreeClump(anchor.tileX, anchor.tileY, anchor.trees, anchor.species, anchor.mix ?? null, ctx, null, anchor.tall ?? 0);
            if (placed) clumpCentres.push({ x: anchor.tileX, y: anchor.tileY, spacing: 2.2 });
        }
        for (const [clusterIndex, cluster] of TREE_CLUSTERS.entries()) {
            const rx = cluster.radiusX ?? cluster.radius;
            const ry = cluster.radiusY ?? cluster.radius;
            const candidates = [];
            for (let dy = -Math.ceil(ry); dy <= Math.ceil(ry); dy++) {
                for (let dx = -Math.ceil(rx); dx <= Math.ceil(rx); dx++) {
                    const tx = Math.floor(cluster.centerX + dx);
                    const ty = Math.floor(cluster.centerY + dy);
                    if (tx < 0 || tx >= MAP_SIZE || ty < 0 || ty >= MAP_SIZE) continue;
                    const nx = (tx + 0.5 - cluster.centerX) / rx;
                    const ny = (ty + 0.5 - cluster.centerY) / ry;
                    if (nx * nx + ny * ny > 1) continue;
                    candidates.push({ tx, ty, order: this.tileNoise(tx + 251 + clusterIndex * 13, ty + 137) });
                }
            }
            // Deterministic shuffled visit order so clump centres do not march
            // across the region in scanline order.
            candidates.sort((a, b) => a.order - b.order);
            const [minTrees, maxTrees] = cluster.clump ?? [3, 5];
            const spacing = cluster.spacing ?? 3;
            for (const { tx, ty } of candidates) {
                const cx = tx + 0.5;
                const cy = ty + 0.5;
                if (clumpCentres.some((c) => Math.hypot(c.x - cx, c.y - cy) < Math.max(spacing, c.spacing))) continue;
                if (this.isBlockedForTallScenery(tx, ty, pathTiles, bridgeTiles)) continue;
                const clearing = this._clearingBias(tx, ty) + this._nearPathNegativeSpace(tx, ty, pathTiles, bridgeTiles);
                const chance = cluster.density + this._districtBias(tx, ty, 'treeBoost') - clearing;
                if (this.tileNoise(tx + 31, ty + 97) > chance) continue;
                const count = minTrees + Math.floor(this.tileNoise(tx + 67, ty + 43) * (maxTrees - minTrees + 1));
                const dominant = this._pickWeighted(cluster.species, this.tileNoise(tx + 89, ty + 17));
                if (this._growTreeClump(cx, cy, count, dominant, cluster.species, ctx, cluster.name)) {
                    clumpCentres.push({ x: cx, y: cy, spacing });
                }
            }
        }
        this._promoteWoodlandTrees(ctx);
        for (const tree of this.treeProps) tree.variant = this._canopyVariant(tree);
        this._plantTreeAvenues({ pathTiles, bridgeTiles, isExcluded });
        this.treeProps.push({ tileX: WORLD_TREE.tileX, tileY: WORLD_TREE.tileY, species: 'ash', size: 'world', variant: 0 });
    }

    // W8.3d — avenue rows (TREE_AVENUES): authored tall trunks beside a walk,
    // one canopy variant per row so the row turns as one. A trunk stands only
    // where a new tree may grow and its crown hides no villager on any walk
    // tile (the tall-tree body test); the row's own `verge` replaces the
    // woodland path clearance and the district clearance is waived (an avenue
    // lines the walk on purpose).
    _plantTreeAvenues({ pathTiles, bridgeTiles, isExcluded }) {
        for (const avenue of TREE_AVENUES) {
            for (const [tileX, tileY] of avenue.points) {
                const tree = { tileX, tileY, species: avenue.species, size: 'tall', variant: avenue.variant ?? 0, avenue: avenue.name };
                if (!this._clearForNewTree(tileX, tileY, pathTiles, bridgeTiles, isExcluded)) continue;
                if (!this._clearForTallTree(tree, pathTiles, bridgeTiles, { pathClearance: avenue.verge, districtClearance: 0 })) continue;
                this.treeProps.push(tree);
            }
        }
    }

    // 5.5 — woodland scale: a hashed share (`TREE_CLUSTERS[].tall`) of the large
    // trees a woodland region grew become the tall sheets, only where
    // TALL_TREE_RULES keep them off paths, out of the districts and never in
    // front of a walkable tile, so no villager is hidden behind a crown. A
    // region with a `stand` instead grows its whole tall layer as one stand.
    _promoteWoodlandTrees(ctx) {
        const { pathTiles, bridgeTiles } = ctx;
        const shares = new Map(TREE_CLUSTERS.map((cluster) => [cluster.name, cluster.tall ?? 0]));
        const widest = Math.max(...Object.values(TREE_SPRITES).filter((sprite) => sprite.crown).map((sprite) => sprite.width));
        // Two tall trunks stand `spacing` tiles apart when both are the widest
        // crown, proportionally closer for narrower crowns (two tall pines).
        const reach = (tree) => TALL_TREE_RULES.spacing * TREE_SPRITES[`${tree.species}.tall`].width / widest / 2;
        const talls = [];
        const spaced = (tree) => !talls.some((t) => Math.hypot(t.tileX - tree.tileX, t.tileY - tree.tileY) < reach(t) + reach(tree));
        const stands = new Set(TREE_CLUSTERS.filter((cluster) => cluster.stand).map((cluster) => cluster.name));
        for (const tree of this.treeProps) {
            if (tree.size !== 'large' || stands.has(tree.woodland)) continue;
            const share = tree.woodland ? (shares.get(tree.woodland) ?? 0) : (tree.tallShare ?? 0);
            if (share <= 0) continue;
            const pick = this.tileNoise(Math.floor(tree.tileX * 4) + 311, Math.floor(tree.tileY * 4) + 173);
            if (pick >= share) continue;
            if (!spaced(tree)) continue;
            if (!this._clearForTallTree(tree, pathTiles, bridgeTiles)) continue;
            tree.size = 'tall';
            talls.push(tree);
        }
        for (const [clusterIndex, cluster] of TREE_CLUSTERS.entries()) {
            if (cluster.stand) this._growTallStand(cluster, clusterIndex, spaced, talls, ctx);
        }
    }

    // The clumps a region grows are seeded around its open ground, so where a
    // woodland is a narrow belt between paths and the sea wall few of them land
    // on a site clear for a tall crown, and a hashed share of them leaves the
    // belt a hedge with a few tall pines. A `stand` region instead visits every
    // tree it grew (willows keep their waterside size) plus a hashed, jittered
    // lattice of new trunk points (four per tile) inside its ellipse, in one
    // hashed order, and makes each a tall tree where TALL_TREE_RULES hold (new
    // points also pass the usual tree placement checks), one `stand` species
    // after the other: the broad crowns pack the clear ground first, the
    // narrower ones fill the gaps, so it closes into one contiguous tall mass.
    _growTallStand(cluster, clusterIndex, spaced, talls, { pathTiles, bridgeTiles, isExcluded }) {
        const rx = cluster.radiusX ?? cluster.radius;
        const ry = cluster.radiusY ?? cluster.radius;
        const hash = (hx, hy) => this.tileNoise(hx + 97, hy + 331 + clusterIndex * 7);
        const sites = [];
        for (const tree of this.treeProps) {
            if (tree.woodland !== cluster.name || tree.species === 'willow') continue;
            sites.push({ tree, x: tree.tileX, y: tree.tileY, order: hash(Math.floor(tree.tileX * 4) + 5, Math.floor(tree.tileY * 4) + 3) });
        }
        for (let ty = Math.floor(cluster.centerY - ry); ty <= Math.ceil(cluster.centerY + ry); ty++) {
            for (let tx = Math.floor(cluster.centerX - rx); tx <= Math.ceil(cluster.centerX + rx); tx++) {
                if (tx < 0 || tx >= MAP_SIZE || ty < 0 || ty >= MAP_SIZE) continue;
                for (const [sx, sy] of TALL_STAND_LATTICE) {
                    const hx = tx * 2 + sx * 2 - 0.5;
                    const hy = ty * 2 + sy * 2 - 0.5;
                    const x = tx + sx + (this.tileNoise(hx + 401 + clusterIndex * 7, hy + 59) - 0.5) * TALL_STAND_JITTER;
                    const y = ty + sy + (this.tileNoise(hx + 83, hy + 467 + clusterIndex * 7) - 0.5) * TALL_STAND_JITTER;
                    const nx = (x - cluster.centerX) / rx;
                    const ny = (y - cluster.centerY) / ry;
                    if (nx * nx + ny * ny > 1) continue;
                    sites.push({ tree: null, x, y, order: hash(hx, hy) });
                }
            }
        }
        sites.sort((a, b) => a.order - b.order);
        // A new tall trunk may take the place of the region's villager-scale
        // trees (those within trunk spacing make way), never of a tall tree
        // or another region's tree.
        const understorey = (t) => t.woodland === cluster.name && t.size !== 'tall';
        const nearSq = (t, x, y) => (t.tileX - x) ** 2 + (t.tileY - y) ** 2 < TREE_TRUNK_SPACING_SQ;
        for (const species of cluster.stand) {
            for (const { tree, x, y } of sites) {
                if (tree?.size === 'tall' || tree?.cleared) continue;
                if (!tree && !this._clearForNewTree(x, y, pathTiles, bridgeTiles, isExcluded, understorey)) continue;
                const tall = { tileX: x, tileY: y, species, size: 'tall', woodland: cluster.name };
                if (!spaced(tall) || !this._clearForTallTree(tall, pathTiles, bridgeTiles)) continue;
                if (tree) {
                    Object.assign(tree, tall);
                } else {
                    for (const t of this.treeProps) if (understorey(t) && nearSq(t, x, y)) t.cleared = true;
                    this.treeProps.push(tall);
                }
                talls.push(tree ?? tall);
            }
        }
        this.treeProps = this.treeProps.filter((t) => !t.cleared);
    }

    // Where a new tree may stand (a clump probe or a stand's lattice point);
    // trees `yields` accepts make way instead of spacing it out.
    _clearForNewTree(x, y, pathTiles, bridgeTiles, isExcluded, yields = null, inland = TREE_COAST_INLAND) {
        const tx = Math.floor(x);
        const ty = Math.floor(y);
        return !this.isBlockedForTallScenery(x, y, pathTiles, bridgeTiles)
            && !isExcluded?.(x, y)
            && this._inlandOfCoast(x, y, inland)
            && !this.bushTiles.has(`${tx},${ty}`)
            && this._clearingBias(tx, ty) < 0.45
            && this._insideVillageWall(x, y)
            && this._passesTreeSpacing(x, y, yields);
    }

    // True when (x, y) stands `inland` tiles inside the drawn shoreline, or
    // when no coast field was supplied (headless callers keep tile rules).
    _inlandOfCoast(x, y, inland) {
        return !this._coastDistance || this._coastDistance(x, y) <= -inland;
    }

    // Both wall routes run east along the south shore, so the sea lies on the
    // positive side of a run's cross product. A run's line counts past its
    // ends too: the gate gap between the runs stands on the same line.
    _insideVillageWall(x, y) {
        for (const { points } of VILLAGE_WALL_ROUTES) {
            for (let i = 1; i < points.length; i++) {
                const ax = points[i - 1].tileX;
                const ay = points[i - 1].tileY;
                const dx = points[i].tileX - ax;
                const dy = points[i].tileY - ay;
                const length = Math.hypot(dx, dy);
                if ((dx * (y - ay) - dy * (x - ax)) / length > -WALL_TREE_CLEARANCE) return false;
            }
        }
        return true;
    }

    // 5.5 — true when a tall crown stands over the island (see
    // CROWN_OUTLINE_SAMPLES): each outline point's ground point, the tile point
    // under a crown point (sx, sy) world px from the trunk, is in the map and
    // off the sea and the harbour.
    _crownOverIsland(tree, sprite) {
        const { halfWidth, bottom } = sprite.crown;
        const centreY = -(sprite.height + bottom) / 2;
        const radiusY = (sprite.height - bottom) / 2;
        for (let i = 0; i < CROWN_OUTLINE_SAMPLES; i++) {
            const angle = (i / CROWN_OUTLINE_SAMPLES) * Math.PI * 2;
            const sx = Math.cos(angle) * halfWidth;
            const sy = centreY + Math.sin(angle) * radiusY;
            const x = tree.tileX + (sx / (TILE_WIDTH / 2) + sy / (TILE_HEIGHT / 2)) / 2;
            const y = tree.tileY + (sy / (TILE_HEIGHT / 2) - sx / (TILE_WIDTH / 2)) / 2;
            if (x < 0 || y < 0 || x >= MAP_SIZE || y >= MAP_SIZE) return false;
            const kind = this.waterMeta.get(`${Math.floor(x)},${Math.floor(y)}`)?.kind;
            if (kind === 'sea' || kind === 'harbor') return false;
        }
        return true;
    }

    _clearForTallTree(tree, pathTiles, bridgeTiles, {
        pathClearance = TALL_TREE_RULES.pathClearance,
        districtClearance = TALL_TREE_RULES.districtClearance,
    } = {}) {
        const { villager: [bodyW, bodyH], hiddenShare } = TALL_TREE_RULES;
        const sprite = TREE_SPRITES[treeSpriteKey({ ...tree, size: 'tall' })] || TREE_SPRITES[`${tree.species}.tall`];
        if (!sprite?.crown || !this._crownOverIsland(tree, sprite)) return false;
        const { halfWidth, bottom } = sprite.crown;
        // Share of a body box (feet at sx, sy relative to the trunk, world px)
        // inside the crown box [-halfWidth, halfWidth] × [-height, -bottom].
        const hidden = (sx, sy) => {
            if (sy >= 0) return 0; // in front of the tree: drawn over it
            const ox = Math.min(sx + bodyW / 2, halfWidth) - Math.max(sx - bodyW / 2, -halfWidth);
            const oy = Math.min(sy, -bottom) - Math.max(sy - bodyH, -sprite.height);
            return ox > 0 && oy > 0 ? (ox * oy) / (bodyW * bodyH) : 0;
        };
        const reach = Math.ceil(sprite.height / TILE_HEIGHT) + 2;
        const x0 = Math.floor(tree.tileX);
        const y0 = Math.floor(tree.tileY);
        for (let ty = y0 - reach; ty <= y0 + 2; ty++) {
            for (let tx = x0 - reach; tx <= x0 + 2; tx++) {
                const key = `${tx},${ty}`;
                if (!pathTiles.has(key) && !bridgeTiles.has(key)) continue;
                // Distance from the trunk to the walk tile's square.
                const ex = Math.max(tx - tree.tileX, 0, tree.tileX - (tx + 1));
                const ey = Math.max(ty - tree.tileY, 0, tree.tileY - (ty + 1));
                if (Math.hypot(ex, ey) < pathClearance) return false;
                // A villager anywhere on the tile: its centre and four points
                // 0.35 tile toward each edge.
                for (const [ox, oy] of TALL_TREE_BODY_SAMPLES) {
                    const dx = tx + 0.5 + ox - tree.tileX;
                    const dy = ty + 0.5 + oy - tree.tileY;
                    if (hidden((dx - dy) * TILE_WIDTH / 2, (dx + dy) * TILE_HEIGHT / 2) > hiddenShare) return false;
                }
            }
        }
        for (const zone of this._buildingSceneryZones) {
            const r = zone.padded;
            const ex = Math.max(r.x0 - tree.tileX, 0, tree.tileX - r.x1);
            const ey = Math.max(r.y0 - tree.tileY, 0, tree.tileY - r.y1);
            if (Math.hypot(ex, ey) < districtClearance) return false;
        }
        return true;
    }

    // 5.3 — the tree's canopy variant (0 authored, 1 deep/cool, 2 sunlit):
    // the plan's hash, then biased deep inside the forest-floor woods and
    // sunlit at meadow edges by flipping a hashed share of the other extreme.
    _canopyVariant(tree) {
        let variant = Math.min(CANOPY_VARIANTS - 1, Math.floor(canopyVariantHash(tree.tileX, tree.tileY) * CANOPY_VARIANTS));
        const flip = fract(Math.sin(tree.tileX * 12.9898 + tree.tileY * 78.233) * 43758.5453);
        if (variant === 2 && flip < this._forestFloorWeight(tree.tileX, tree.tileY) * CANOPY_BIAS_SHARE) variant = 1;
        else if (variant === 1 && flip < this._meadowWeight(tree.tileX, tree.tileY) * CANOPY_BIAS_SHARE) variant = 2;
        return variant;
    }

    // 0 outside the authored forest floors, 1 in their cores.
    _forestFloorWeight(tileX, tileY) {
        let weight = 0;
        for (const region of FOREST_FLOOR_REGIONS) {
            const dx = (tileX + 0.5 - region.centerX) / region.radiusX;
            const dy = (tileY + 0.5 - region.centerY) / region.radiusY;
            const d = dx * dx + dy * dy;
            if (d >= 1) continue;
            weight = Math.max(weight, Math.min(1, (1 - d) * 2) * (region.strength ?? 1));
        }
        return weight;
    }

    // Flower tiles are the meadow dressing (generateFlatVegetation runs before
    // the trees), so their count nearby measures how much meadow a tree faces.
    _meadowWeight(tileX, tileY) {
        const cx = Math.floor(tileX);
        const cy = Math.floor(tileY);
        let flowers = 0;
        for (let dy = -MEADOW_REACH; dy <= MEADOW_REACH; dy++) {
            for (let dx = -MEADOW_REACH; dx <= MEADOW_REACH; dx++) {
                if (dx * dx + dy * dy <= MEADOW_REACH * MEADOW_REACH && this.flowerTiles.has(`${cx + dx},${cy + dy}`)) flowers++;
            }
        }
        return Math.min(1, flowers / MEADOW_FLOWERS);
    }

    // Grow one clump around (cx, cy) along a golden-angle spiral. Returns true
    // when at least three trees stood; smaller remnants are removed so no lone
    // tree or pair is left standing on open ground. Trees a TREE_CLUSTERS
    // region grows carry its name (`woodland`) for the tall promotion.
    _growTreeClump(cx, cy, count, dominant, mix, { pathTiles, bridgeTiles, isExcluded }, woodland = null, tallShare = 0) {
        const start = this.treeProps.length;
        const turn = this.tileNoise(Math.floor(cx) + 7, Math.floor(cy) + 211) * Math.PI * 2;
        for (let k = 0; k < TREE_CLUMP_PROBES && this.treeProps.length - start < count; k++) {
            const radius = k === 0 ? 0 : TREE_CLUMP_STEP * Math.sqrt(k);
            const angle = turn + k * GOLDEN_ANGLE;
            const x = cx + Math.cos(angle) * radius;
            const y = cy + Math.sin(angle) * radius;
            const tx = Math.floor(x);
            const ty = Math.floor(y);
            if (!this._clearForNewTree(x, y, pathTiles, bridgeTiles, isExcluded, null, WILLOW_COAST_INLAND)) continue;
            const nearWater = this._distanceToWater(tx, ty) <= 1;
            const pick = this.tileNoise(tx * 3 + k, ty * 5 + 29);
            let species = pick < 0.72 || !mix ? dominant : this._pickWeighted(mix, this.tileNoise(tx + 131, ty + k));
            // Willows are waterside trees: fresh-water banks turn half the
            // clump to willow, and a willow never stands away from water.
            if (nearWater && this._nearFreshWater(tx, ty) && this.tileNoise(tx + 61, ty + 157) < 0.5) species = 'willow';
            if (species === 'willow' && !nearWater) species = 'oak';
            if (species !== 'willow' && !this._inlandOfCoast(x, y, TREE_COAST_INLAND)) continue;
            const size = k >= 2 && species !== 'pine' && this.tileNoise(tx + 17, ty + 71 + k) < 0.4 ? 'small' : 'large';
            const entry = woodland
                ? { tileX: x, tileY: y, species, size, woodland }
                : tallShare > 0
                    ? { tileX: x, tileY: y, species, size, tallShare }
                    : { tileX: x, tileY: y, species, size };
            this.treeProps.push(entry);
        }
        // A clump needs three trees to read as one, unless it was authored
        // smaller (a waterside pair).
        if (this.treeProps.length - start >= Math.min(3, count)) return true;
        this.treeProps.length = start;
        return false;
    }

    _pickWeighted(weights, noise) {
        const entries = Object.entries(weights || { oak: 1 });
        const total = entries.reduce((sum, [, w]) => sum + w, 0) || 1;
        let acc = 0;
        for (const [species, w] of entries) {
            acc += w / total;
            if (noise < acc) return species;
        }
        return entries[entries.length - 1][0];
    }

    _nearFreshWater(tileX, tileY) {
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (this.lagoonWaterTiles.has(`${tileX + dx},${tileY + dy}`)) return true;
            }
        }
        return false;
    }

    generateBoulders(pathTiles, bridgeTiles) {
        for (const b of BOULDERS) {
            const large = (b.scale ?? 1) >= 1;
            const blocked = large
                ? this.isBlockedForTallScenery(b.tileX, b.tileY, pathTiles, bridgeTiles)
                : this.isBlockedForFlatScenery(b.tileX, b.tileY, pathTiles, bridgeTiles);
            if (blocked) continue;
            this.boulderProps.push({ ...b });
        }
    }

    getWalkabilityGrid() {
        const grid = new Uint8Array(MAP_SIZE * MAP_SIZE);
        for (let y = 0; y < MAP_SIZE; y++) {
            for (let x = 0; x < MAP_SIZE; x++) {
                const key = `${x},${y}`;
                const idx = y * MAP_SIZE + x;
                if (this._walkBlocks.has(key)) continue; // 0
                const bridge = this.bridgeTiles.get(key);
                if (this.waterTiles.has(key) && (!bridge || bridge.walkable === false)) continue; // 0
                grid[idx] = 1;
            }
        }
        return grid;
    }
}
