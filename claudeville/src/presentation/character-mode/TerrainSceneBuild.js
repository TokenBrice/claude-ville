import { TILE_WIDTH, TILE_HEIGHT, MAP_SIZE } from '../../config/constants.js';
import { TOWN_ROAD_ROUTES, VILLAGE_GATE, VILLAGE_GATE_BOUNDS, VILLAGE_GATE_GEOMETRY, VILLAGE_WALL_ROUTES, YARD_MATERIALS } from '../../config/townPlan.js';
import {
    AMBIENT_GROUND_PROPS,
    DISTRICT_PROPS,
    SCENIC_POINT_PROPS,
    WATCHTOWER_BEACON_BUOY_TILES,
} from '../../config/scenery.js';
import { ART_RAMPS } from '../../config/artPalette.js';
import { VillageCalendar } from './VillageCalendar.js';
import { IsleLandmarks } from './IsleLandmarks.js';
import { buildReedSprites } from './ReedBeds.js';
import { SpriteRenderer } from './SpriteRenderer.js';
import { WALL_BRAZIER, WALL_IVY_SPRITE, WALL_SPEC, WALL_STAIR, drawWallLantern, paintWallRun, wallRunLayout } from './VillageWall.js';
import { phenologyForAtmosphere } from './SeasonalAmbience.js';
import { TERRAIN_HAZE_COURSES, drawRaisedCoast, groundWeatherWanted } from './GroundBake.js';
import { multiplyCoastRibbon, releaseReplacedCoastLayers, terrainSubstrateRevision } from './CoastBake.js';
import { frostQuarterOf, frostRisingOf, snowBucketOf } from './GroundState.js';
import {
    TerrainArtifactStore, terrainArtifactConfiguration, terrainArtifactInputsSettled, terrainArtifactKey, terrainContentHash, winterPreviewMatches,
    captureTerrainArtifactFields, captureTerrainArtifact, restoreTerrainArtifact, terrainArtifactManifest,
} from './TerrainArtifactStore.js';
import { spillContact, supportHeight, tileCoords, planeHeight } from './SurfaceProjection.js';
import { TERRACE_ANCHORS } from './TerraceWallPattern.js';
import { tileToWorld, worldToTile, tileToWorldElevated } from './Projection.js';
import { StaticPropSprite, buildStaticPropDrawables, lineOcclusionColumns } from './StaticPropDrawables.js';
import { buildRestSeatPropSprites } from './RestSeats.js';
import { buildOpenFrontSprites } from './OpenFront.js';
import { ashSkerry, PINE_BOUNDS, STONE_PINES, stonePine } from './CoastalGardens.js';
import { buildGuildFrontSprites } from './GuildFronts.js';
import { highlandSteps, isHighland } from './HighlandMasonry.js';
import { CIVIC_FURNITURE, civicGardenImages, civicSpanImage, civicMasonrySteps, drawCivicFurniture, hasCivicMasonry } from './CivicMasonry.js';
import { buildTidalRails, tidalQuarterSteps } from './TidalQuarter.js';
import { buildQuarryCoastSprites, drawQuarryRoad, quarryCoastSteps } from './QuarryCoast.js';
import { buildCentralBridgeParapetSprite } from './BridgeParapet.js';
import { createDepthDrawable, propPartSortY } from './DrawablePass.js';
import { groundStateForAtmosphere } from './WorldFrameRenderer.js';
import { CANVAS_BUDGET, canvasPixelCount, releaseCanvasBackingStore } from './CanvasBudget.js';

// A terrain bake whose sprite layers did not land is shown but never stored,
// and the terrain rebakes after this delay (`_terrainSpritesLanded`).
const TERRAIN_BAKE_RETRY_MS = 30000;

// The opaque texel nearest a sprite's centre and its colour, once per image:
// the probe `_terrainSpritesLanded` reads back from the terrain bake.
const CENTRE_TEXELS = new WeakMap();

function opaqueCentreTexel(img) {
    if (CENTRE_TEXELS.has(img)) return CENTRE_TEXELS.get(img);
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    let texel = null;
    if (w && h && typeof document !== 'undefined') {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        const data = ctx.getImageData(0, 0, w, h).data;
        let best = Infinity;
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const o = (y * w + x) * 4;
                const d = (x - w / 2) ** 2 + (y - h / 2) ** 2;
                if (data[o + 3] !== 255 || d >= best) continue;
                best = d;
                texel = { x, y, rgb: [data[o], data[o + 1], data[o + 2]] };
            }
        }
        releaseCanvasBackingStore(canvas);
    }
    CENTRE_TEXELS.set(img, texel);
    return texel;
}

// Work kept off the frame (a WebGPU failure's WebGL2 build and terrain
// re-bake): an idle task, or the next task where idle callbacks are missing.
// EY-5 — the renderer fields the terrain bake passes write (GroundBake's
// ground field and puddle mask, CoastBake's field, bake and its water fields):
// a restage keeps them private until its canvas publishes.
const TERRAIN_STAGED_FIELDS = Object.freeze(['groundField', 'groundPuddleMask', 'groundBakeMs', 'groundWinterBakeMs',
    '_coastField', 'coastField', '_coastBake', '_coastMoodLayer', '_mirrorAccentLayers', '_tideOverlay']);
const TERRAIN_SETTLE_MS = 64;

// A cold bake holds presentation, so how much of each frame it takes depends
// on what else that frame owes: before the first World frame nothing is on
// screen to animate, afterwards the page is in use. The later slice leaves
// 5 ms for a last full band inside its 9 ms target.
const COLD_SLICE_FIRST_FRAME_MS = 30;
const COLD_SLICE_MS = 3.5;
const COLD_SLICE_BANDS = 12;

function whenIdle(callback) {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => callback(), { timeout: 100 });
    else setTimeout(callback, 0);
}

// Use spare time between first-reveal frames only for private preparation.
// Never publish an image off-frame. A cache hit, teardown or new season can
// supersede this job at any point, and a busy browser can skip idle entirely.
function prepareBetweenFrames(renderer, job) {
    if (typeof requestIdleCallback !== 'function' || job.idlePending || job.preparationError || job.steps?.length === 0) return;
    job.idlePending = true;
    requestIdleCallback(deadline => {
        job.idlePending = false;
        if (renderer._terrainRestage !== job || renderer._disposed || renderer._terrainArtifactRead?.ready) return;
        try {
            const stop = performance.now() + 7;
            for (let i = 0; i < COLD_SLICE_BANDS; i++) {
                if (deadline.timeRemaining() < 5 && !(i === 0 && deadline.didTimeout)) break;
                job.freshSlice = false;
                terrainSceneBuild._stepTerrainRestage.call(renderer, job, true);
                if (renderer._terrainRestage !== job || renderer._disposed || job.steps?.length === 0) return;
                if (job.freshSlice || performance.now() >= stop) break;
            }
        } catch (error) {
            // Hand failures to the renderer's normal frame-recovery path.
            job.preparationError = error;
        }
    }, { timeout: 50 });
}

const FAST_PROP_CSS_PIXELS = 800_000;

const FAST_PROP_MIN_ZOOM = 1.5;

const FAST_PROP_SCREEN_MARGIN = 96;

const TERRAIN_CACHE_MARGIN = 360;

const TERRAIN_CACHE_CHUNK_SIZE = 16;

const TERRAIN_CACHE_MAX_SINGLE_SURFACE_PIXELS = CANVAS_BUDGET.maxWorldCachePixels;

const WORLD_EDGE_PAD_X = TILE_WIDTH / 2;

const WORLD_EDGE_PAD_Y = TILE_HEIGHT / 2;

// A bridge profile ([along, px] pairs, scenery.js BRIDGE_HINTS `deckProfile`
// and `nearRail.lift`) at `along` tiles from the span's centre: linear between
// points, 0 outside them.
function bridgeProfileAt(points, along) {
    if (!(along > points[0][0] && along < points[points.length - 1][0])) return 0;
    let i = 1;
    while (points[i][0] < along) i++;
    const [a0, l0] = points[i - 1];
    const [a1, l1] = points[i];
    return l0 + (l1 - l0) * (along - a0) / (a1 - a0);
}

const AVENUE_TREE_CLEARANCE = 0.5;

// drawSprite options for a prop drawn as authored (no winter state).
const NO_PROP_OPTS = Object.freeze({});

// The gatehouse's door leaves (frame 0 shut, 1 open) and how far each curtain
// stub runs into its tower (tiles).
const VILLAGE_GATE_DOORS_SPRITE_ID = 'prop.villageGateDoors';

const VILLAGE_GATE_STUB_INSET = 0.3;

// The gatehouse sorts as world-Y slices of its wall line (see
// _buildDistrictPropSprites). 16 px keeps each slice's depth error to 4 px.
const VILLAGE_GATE_OCCLUSION_COLUMN_PX = 16;

const VILLAGE_WALL_SEA_TOWER_SPRITE_ID = 'prop.villageWallSeaTower';
// Phase 2-B — the curtain's dressed-ashlar face grain (VillageWall.paintWallRun).
const ASHLAR_GRAIN_SPRITE_ID = 'terrain.grain.ashlar';

// The curtain runs' layout seeds (VillageWall.wallRunLayout): the same run
// always lays the same piers, lanterns, loops and ivy.
const VILLAGE_WALL_SEEDS = Object.freeze({ west: 101, east: 211 });

class FountainWaterSprite extends StaticPropSprite {
    constructor(renderer, fountain) {
        const id = 'prop.plazaFountainWater';
        const [ax, ay] = renderer.assets.getAnchor(id);
        super({
            id, tileX: fountain.tileX, tileY: fountain.tileY,
            sortY: tileToWorld(fountain.tileX, fountain.tileY).y + 0.5,
            bounds: { left: -ax, right: 80 - ax, top: -ay, bottom: 88 - ay },
            materialClass: 'water',
            drawFn: (ctx, x, y) => ctx.drawImage(renderer.assets.get(id), this._paintFrame * 80, 0, 80, 88,
                Math.round(x - ax), Math.round(y - ay), 80, 88),
        });
        this.renderer = renderer;
        this._frames = [];
        this.poolMaskStaticBaseId = 'prop.plazaFountain';
    }

    poolMaskFrameGroup(cached) {
        return this._frames.length === 4 && this._frames.includes(cached) ? this._frames : null;
    }

    _getCachedCanvas(zoom) {
        if (snowBucketOf(this.renderer._groundState?.snowCover) >= 3) {
            this._cacheCanvas = null;
            return null;
        }
        if (!this._frames.length) {
            if (!this.renderer.assets.get(this.id) || typeof document === 'undefined') return null;
            const frames = [];
            for (let frame = 0; frame < 4; frame++) {
                this._paintFrame = frame;
                this._cacheCanvas = null;
                const cached = super._getCachedCanvas(zoom);
                if (!cached) {
                    this._frames = frames;
                    this.releaseCache();
                    return null;
                }
                cached.textureKey = `${this.id}:frame${frame}`;
                frames.push(cached);
            }
            this._frames = frames;
        }
        const frame = this.renderer.motionScale > 0 ? Math.floor((this.renderer.motionTimeMs || 0) / 250) % 4 : 0;
        this._cacheCanvas = this._frames[frame];
        return this._cacheCanvas;
    }

    draw(ctx, zoom) {
        const cached = this._getCachedCanvas(zoom);
        if (cached) ctx.drawImage(cached.canvas, cached.x, cached.y);
    }

    releaseCache() {
        for (const cached of this._frames) releaseCanvasBackingStore(cached.canvas);
        this._frames = [];
        this._cacheCanvas = null;
        this._alphaMask = null;
    }
}

// Both Canvas paths and both GPU backends use the same source rectangle.
class TerraceProp extends StaticPropSprite {
    constructor(renderer, id, tileX, tileY, image, width, height, anchorY, materialClass) {
        super({ id, tileX, tileY, drawFn: ctx => this.draw(ctx), materialClass,
            bounds: { left: -width / 2, right: width / 2, top: -anchorY, bottom: height - anchorY } });
        this.renderer = renderer;
        this.image = image;
        this.frameWidth = width;
        this.frameHeight = height;
    }

    terraceFrame() {
        const source = this.renderer.assets?.get?.(this.id) || this.image;
        if (!source?.width || source.complete === false || source.naturalWidth === 0) return null;
        const w = this.frameWidth, h = this.frameHeight;
        const frames = Math.floor(source.width / w);
        if (!frames || source.height < h) return null;
        const frame = this.renderer.motionScale > 0 ? Math.floor(this.renderer.motionTimeMs * 6 / 1000) % frames : 0;
        return { source, sx: frame * w, sy: 0, sw: w, sh: h,
            x: Math.round(this.x + this.bounds.left), y: Math.round(this.y + this.bounds.top), width: w, height: h };
    }

    draw(ctx) {
        const f = this.terraceFrame();
        if (f) ctx.drawImage(f.source, f.sx, f.sy, f.sw, f.sh, f.x, f.y, f.width, f.height);
    }

    drawCached(ctx) { this.draw(ctx); }
}

// Surface-v1 — the terrain-baked sprites whose relief pages the resident
// WebGPU pass redraws over the terrain (`_terrainSurfaceOverlays`): the v0.75
// Phase 3 market stalls, well, lake shrine and the pond plank. Each needs its
// manifest `surfaceSidecar` flag for its page to load.
export const TERRAIN_SURFACE_PROP_IDS = Object.freeze(new Set([
    'prop.well',
    'prop.marketStall',
    'prop.marketStall.ochre',
    'prop.marketStall.canvas',
    'prop.marketStall.bread',
    'prop.lakeShrine',
    'bridge.ew',
]));

export const terrainSceneBuild = {
    _generatePaths() {
        const buildingDefs = Array.from(this.world.buildings.values());
        const command = this._getCommandBuilding();
        const plazaHub = this._commandPlazaHub(command);
        // 3.3 — a building no longer paves its footprint plus a one-tile ring
        // (that made 41% of the land "yard"). The ring stays clear of scenery
        // (`yardClearTiles`), but only the authored frontage — the ring side
        // the entrance faces, plus the entrance and visit tiles — is road.
        // `yardTiles` maps those frontage tiles to their building so the
        // ground bake can lay each district's yard material (4.7).
        this.yardTiles = new Map();
        this.yardClearTiles = new Set();
        this.roadMaterialTiles = new Map();
        for (const b of buildingDefs) {
            const x0 = b.position.tileX;
            const y0 = b.position.tileY;
            const x1 = x0 + b.width - 1;
            const y1 = y0 + b.height - 1;
            for (let x = x0 - 1; x <= x1 + 1; x++) {
                for (let y = y0 - 1; y <= y1 + 1; y++) {
                    if (this._inMapBounds(x, y)) this.yardClearTiles.add(`${x},${y}`);
                }
            }
            if (b === command) continue;
            for (const key of this._buildingFrontageKeys(b)) {
                this.pathTiles.add(key);
                this.yardTiles.set(key, b.type);
            }
            for (const tile of this._buildingApproachTiles(b)) {
                if (!this._inMapBounds(tile.tileX, tile.tileY)) continue;
                const tx = Math.round(tile.tileX);
                const ty = Math.round(tile.tileY);
                const key = `${tx},${ty}`;
                this.pathTiles.add(key);
                const reach = Math.max(x0 - tx, tx - x1, y0 - ty, ty - y1);
                if (reach <= 2 && !this.yardTiles.has(key)) this.yardTiles.set(key, b.type);
            }
        }
        // 4.2 — the Command plaza wraps the keep on all four sides: dressed
        // limestone right up to the walls, meeting the town square in front.
        if (command) {
            for (let x = command.position.tileX - 1; x <= command.position.tileX + command.width; x++) {
                for (let y = command.position.tileY - 1; y <= command.position.tileY + command.height; y++) {
                    if (!this._inMapBounds(x, y)) continue;
                    this.townSquareTiles.add(`${x},${y}`);
                    this.pathTiles.add(`${x},${y}`);
                }
            }
            for (const tile of this._buildingApproachTiles(command)) {
                if (this._inMapBounds(tile.tileX, tile.tileY)) {
                    this.pathTiles.add(`${Math.round(tile.tileX)},${Math.round(tile.tileY)}`);
                }
            }
        }
        // CM-1 — the square is centred one row out from the door, so it runs
        // from the gate steps to the river bank at the bridge's north landing.
        this._generateTownSquare(plazaHub.x, plazaHub.y + 1);
        this._generatePlannedRoads();
        this._generateGateApproach();
        // Fallback connection for future buildings that are not covered by
        // the authored road plan.
        for (const bDef of buildingDefs) {
            const destination = this._buildingRoadDestination(bDef);
            const key = `${destination.x},${destination.y}`;
            if (!this.pathTiles.has(key)) {
                this._addTownRoad(plazaHub.x, plazaHub.y, destination.x, destination.y);
            }
        }
        this._classifyRoadMaterials(plazaHub.x, plazaHub.y);
    },

    // The ring tiles on the side(s) of the footprint the entrance faces: one
    // tile deep along that face, plus the corner when the door sits diagonal.
    _buildingFrontageKeys(building) {
        const entrance = building?.entrance;
        if (!entrance) return [];
        const x0 = building.position.tileX;
        const y0 = building.position.tileY;
        const x1 = x0 + building.width - 1;
        const y1 = y0 + building.height - 1;
        const dx = entrance.tileX < x0 ? -1 : entrance.tileX > x1 ? 1 : 0;
        const dy = entrance.tileY < y0 ? -1 : entrance.tileY > y1 ? 1 : 0;
        const keys = [];
        const push = (x, y) => {
            if (!this._inMapBounds(x, y)) return;
            const key = `${x},${y}`;
            if (this.waterTiles?.has(key) && !this.bridgeTiles?.has(key)) return;
            keys.push(key);
        };
        if (dy) for (let x = x0; x <= x1; x++) push(x, dy > 0 ? y1 + 1 : y0 - 1);
        if (dx) for (let y = y0; y <= y1; y++) push(dx > 0 ? x1 + 1 : x0 - 1, y);
        if (dx && dy) push(dx > 0 ? x1 + 1 : x0 - 1, dy > 0 ? y1 + 1 : y0 - 1);
        return keys;
    },

    // 3.3 — every door connects to the road network by a short spur, a paved
    // `lane` since v0.61.2 (the yard ring used to do this implicitly). Runs
    // once water is known: a breadth-first walk from the entrance over dry,
    // unbuilt tiles to the nearest authored road, plaza or bridge tile. Spur
    // tiles are real path tiles, so routing and the painted ground agree.
    _generateFrontageSpurs() {
        this.frontageSpurs = [];
        const footprints = new Set();
        for (const b of this.world.buildings.values()) {
            for (let x = b.position.tileX; x < b.position.tileX + b.width; x++) {
                for (let y = b.position.tileY; y < b.position.tileY + b.height; y++) footprints.add(`${x},${y}`);
            }
        }
        // Continue the entrance paving down each flight to the public road.
        for (const link of this.surfaceRegistry?.links || []) {
            for (const [tile] of [link.from, link.to]) {
                const key = (tile % MAP_SIZE) + ',' + Math.floor(tile / MAP_SIZE);
                this.pathTiles.add(key);
                if (!this.roadMaterialTiles.has(key)) this.roadMaterialTiles.set(key, 'lane');
            }
        }
        const isNetwork = (key) => this.roadMaterialTiles.has(key)
            || this.townSquareTiles.has(key)
            || this.bridgeTiles?.has(key);
        for (const b of this.world.buildings.values()) {
            const entrance = b.entrance;
            if (!entrance || !this._inMapBounds(entrance.tileX, entrance.tileY)) continue;
            const start = `${Math.round(entrance.tileX)},${Math.round(entrance.tileY)}`;
            if (isNetwork(start)) {
                this.frontageSpurs.push({ type: b.type, tiles: [this._parseTileKey(start)] });
                continue;
            }
            const previous = new Map([[start, null]]);
            const queue = [start];
            let found = null;
            for (let head = 0; head < queue.length && !found; head++) {
                const key = queue[head];
                const tile = this._parseTileKey(key);
                for (const [ox, oy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                    const nx = tile.tileX + ox;
                    const ny = tile.tileY + oy;
                    const next = `${nx},${ny}`;
                    if (previous.has(next) || !this._inMapBounds(nx, ny)) continue;
                    if (footprints.has(next)) continue;
                    if (this.waterTiles.has(next) && !this.bridgeTiles?.has(next)) continue;
                    previous.set(next, key);
                    if (isNetwork(next)) { found = next; break; }
                    if (Math.abs(nx - entrance.tileX) + Math.abs(ny - entrance.tileY) < 10) queue.push(next);
                }
            }
            if (!found) continue;
            const tiles = [];
            for (let key = found; key; key = previous.get(key)) {
                tiles.unshift(this._parseTileKey(key));
                if (key === found) continue;
                this.pathTiles.add(key);
                if (!this.roadMaterialTiles.has(key)) this.roadMaterialTiles.set(key, 'lane');
            }
            this.frontageSpurs.push({ type: b.type, tiles });
        }
    },

    _buildingApproachTiles(building) {
        const out = [];
        if (building?.entrance) out.push(building.entrance);
        if (Array.isArray(building?.visitTiles)) out.push(...building.visitTiles);
        return out;
    },

    _buildHarborWaterApronTiles() {
        const set = new Set();
        const harbor = this.world.buildings.get('harbor');
        if (!harbor) return set;
        const x0 = Math.floor(harbor.position.tileX);
        const y0 = Math.floor(harbor.position.tileY);
        for (let x = x0; x < x0 + harbor.width; x++) {
            for (let y = y0; y < y0 + harbor.height; y++) {
                set.add(`${x},${y}`);
            }
        }
        return set;
    },

    _generatePlannedRoads() {
        for (const route of TOWN_ROAD_ROUTES) {
            this._addRoadPolyline(route.points, route.width || 1, route.material || 'lane');
        }
    },

    _addRoadPolyline(points = [], width = 1, material = 'lane') {
        if (points.length < 2) return;
        for (let i = 0; i < points.length - 1; i++) {
            this._addRoadSegment(points[i], points[i + 1], width, material);
        }
    },

    _addRoadSegment(from, to, width = 1, material = 'lane') {
        const [fromX, fromY] = from;
        const [toX, toY] = to;
        const steps = Math.max(Math.abs(toX - fromX), Math.abs(toY - fromY), 1) * 2;
        // Brush spans [lo, hi] tiles: width 1 → the tile, width 2 → a 2×2
        // brush (the radiating civic arms), width 3 → centred 3×3.
        const lo = -Math.floor((Math.max(1, width) - 1) / 2);
        const hi = Math.floor(Math.max(1, width) / 2);
        for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            const x = Math.round(fromX + (toX - fromX) * t);
            const y = Math.round(fromY + (toY - fromY) * t);
            for (let ox = lo; ox <= hi; ox++) {
                for (let oy = lo; oy <= hi; oy++) {
                    const tx = x + ox;
                    const ty = y + oy;
                    if (!this._inMapBounds(tx, ty)) continue;
                    const key = `${tx},${ty}`;
                    this.pathTiles.add(key);
                    this._markRoadMaterial(key, material);
                }
            }
        }
    },

    _generateGateApproach() {
        this._addRoadPolyline([[18, 38], [20, 38], [21, 38], [20, 39], [18, 39]], 1, 'lane');
        for (let x = 18; x <= 21; x++) {
            for (let y = 38; y <= 39; y++) {
                if (!this._inMapBounds(x, y)) continue;
                const key = `${x},${y}`;
                this.pathTiles.add(key);
                this._markRoadMaterial(key, 'lane');
            }
        }
    },

    // Records the authored material of a route tile. Where routes cross the
    // busier one wins (avenue > dock > lane), so material changes only at
    // junctions; `_classifyRoadMaterials` turns this into the tile sets.
    _markRoadMaterial(key, material) {
        const current = this.roadMaterialTiles.get(key);
        const rank = (m) => (m === 'avenue' ? 3 : m === 'dock' ? 2 : m ? 1 : 0);
        if (rank(material) > rank(current)) this.roadMaterialTiles.set(key, material);
        if (material === 'avenue') {
            this.commandCenterRoadTiles.add(key);
            this.avenueTiles?.add(key);
        }
    },

    _buildingRoadDestination(building) {
        const visit = typeof building.primaryVisitTile === 'function'
            ? building.primaryVisitTile()
            : building.entrance;
        if (visit && Number.isFinite(visit.tileX) && Number.isFinite(visit.tileY)) {
            return {
                x: Math.round(visit.tileX),
                y: Math.round(visit.tileY),
            };
        }
        return {
            x: Math.floor(building.position.tileX + building.width / 2),
            y: Math.floor(building.position.tileY + building.height / 2),
        };
    },

    _commandPlazaHub(command) {
        const visit = typeof command?.primaryVisitTile === 'function'
            ? command.primaryVisitTile()
            : command?.entrance;
        if (visit && Number.isFinite(visit.tileX) && Number.isFinite(visit.tileY)) {
            return { x: Math.round(visit.tileX), y: Math.round(visit.tileY) };
        }
        if (command) {
            return {
                x: Math.floor(command.position.tileX + command.width / 2),
                y: Math.floor(command.position.tileY + command.height),
            };
        }
        return { x: 20, y: 22 };
    },

    _generateTownSquare(centerX, centerY) {
        for (let x = centerX - 3; x <= centerX + 4; x++) {
            for (let y = centerY - 2; y <= centerY + 2; y++) {
                const dx = (x - centerX) / 3.2;
                const dy = (y - centerY) / 2.2;
                if ((dx * dx + dy * dy) <= 1.0 && this._inMapBounds(x, y)) {
                    const key = `${x},${y}`;
                    this.townSquareTiles.add(key);
                    this.pathTiles.add(key);
                }
            }
        }
    },

    _addTownRoad(fromX, fromY, toX, toY) {
        const midX = toX;
        const startX = Math.min(fromX, midX);
        const endX = Math.max(fromX, midX);
        for (let x = startX; x <= endX; x++) {
            this.pathTiles.add(`${x},${fromY}`);
            this.pathTiles.add(`${x},${fromY + 1}`);
        }
        const startY = Math.min(fromY, toY);
        const endY = Math.max(fromY, toY);
        for (let y = startY; y <= endY; y++) {
            this.pathTiles.add(`${midX},${y}`);
            this.pathTiles.add(`${midX + 1},${y}`);
        }
    },

    // v0.61.2 — every lane is laid in the street stone: a path tile is paved
    // (`mainAvenueTiles`) unless it is an unpaved yard's own apron (the Task
    // board's earth, the Forge's cinder, the gravel yards) that no avenue or
    // dock crosses; the ground bake lays those in their yard material. The
    // busy walk (`busyWalkTiles`: avenue and dock routes, the plaza hub,
    // bridges and paved yards) is the authored avenue network, as 3.3 classed
    // it, and alone keeps the trees' clear verge (`_nearMainAvenue`).
    _classifyRoadMaterials(plazaHubX, plazaHubY) {
        for (const key of this.pathTiles) {
            if (this.townSquareTiles.has(key)) continue;
            const comma = key.indexOf(',');
            const x = Number(key.slice(0, comma));
            const y = Number(key.slice(comma + 1));
            const dx = (x - plazaHubX) / 4.2;
            const dy = (y - plazaHubY) / 3.0;
            const nearPlaza = (dx * dx + dy * dy) <= 1.0;
            const material = this.roadMaterialTiles.get(key);
            const yard = this.yardTiles?.get(key);
            const busy = material === 'avenue' || material === 'dock' || nearPlaza
                || this.bridgeTiles?.has(key)
                || Boolean(!material && yard && YARD_MATERIALS[yard]?.paved);
            const unpavedYard = Boolean(yard && YARD_MATERIALS[yard] && !YARD_MATERIALS[yard].paved);
            if (busy) this.busyWalkTiles.add(key);
            if (busy || !unpavedYard) this.mainAvenueTiles.add(key);
            else this.dirtPathTiles.add(key);
        }
    },

    _generateTerrainFeatures() {
        for (let y = 0; y < MAP_SIZE; y++) {
            for (let x = 0; x < MAP_SIZE; x++) {
                const key = `${x},${y}`;
                // The world ash's roots cover its islet: no reeds, stones or
                // flowers there.
                if (this.waterTiles.has(key) || this.sceneryClearTiles.has(key) || this.scenery.isWorldTreeIslet(key)) continue;
                // Low-frequency feature field (2.1): reeds form shoreline beds
                // and stones/mushrooms clump instead of peppering single tiles.
                const noise = this._smoothNoise(x + 41, y + 17, 3.5);
                if (this.shoreTiles.has(key) && noise > 0.46) {
                    this.featureTiles.set(key, 'reeds');
                } else if (noise < 0.045) {
                    this.featureTiles.set(key, 'flowers');
                } else if (noise > 0.948) {
                    this.featureTiles.set(key, 'stones');
                } else if (noise > 0.918 && this._smoothNoise(x - 9, y + 23, 3.5) > 0.62) {
                    this.featureTiles.set(key, 'mushrooms');
                }
            }
        }
    },

    _generateCommandCenterAmbience() {
        const command = this._getCommandBuilding();
        if (!command) return;

        const cx = command.position.tileX;
        const cy = command.position.tileY;
        const w = command.width;
        const h = command.height;

        const southY = cy + h + 0;
        const northY = cy - 1;
        const eastX = cx + w;
        const southGateX = cx + Math.floor(w / 2);

        // Processional approach lanes.
        this._addCommandRoadLine(cx - 7, southY, cx - 1, southY);
        this._addCommandRoadLine(cx - 2, southY, southGateX - 1, southY);
        this._addCommandRoadLine(cx + w - 1, southY + 1, eastX + 6, southY + 1);

        // North-side command lane.
        this._addCommandRoadLine(cx + 1, northY, cx + w + 3, northY);
        this._addCommandRoadLine(cx + w + 3, northY, cx + w + 3, cy + 1);

        // Hard guardrails at the approach mouths and northern shoulder.
        this.commandCenterRoadTiles.add(`${southGateX},${southY + 1}`);
        this.commandCenterRoadTiles.add(`${southGateX},${southY - 1}`);
        this.commandCenterRoadTiles.add(`${southGateX + 1},${southY + 1}`);
        this.commandCenterRoadTiles.add(`${southGateX + 1},${southY - 1}`);
        this.commandCenterRoadTiles.add(`${cx + w + 2},${northY}`);
        this.commandCenterRoadTiles.add(`${cx + w + 2},${northY + 1}`);
        this.commandCenterRoadTiles.add(`${cx - 2},${southY + 1}`);
        this.commandCenterRoadTiles.add(`${cx - 2},${southY - 1}`);
    },

    _addCommandRoadLine(startX, startY, endX, endY) {
        const x1 = Math.max(0, Math.min(MAP_SIZE - 1, Math.floor(startX)));
        const y1 = Math.max(0, Math.min(MAP_SIZE - 1, Math.floor(startY)));
        const x2 = Math.max(0, Math.min(MAP_SIZE - 1, Math.floor(endX)));
        const y2 = Math.max(0, Math.min(MAP_SIZE - 1, Math.floor(endY)));

        if (x1 === x2) {
            const fromY = Math.min(y1, y2);
            const toY = Math.max(y1, y2);
            for (let y = fromY; y <= toY; y++) {
                this._markCommandRoadTile(x2, y);
                const key = `${x2},${y}`;
                this.pathTiles.add(key);
                this.mainAvenueTiles.add(key);
            }
            return;
        }

        if (y1 === y2) {
            const fromX = Math.min(x1, x2);
            const toX = Math.max(x1, x2);
            for (let x = fromX; x <= toX; x++) {
                this._markCommandRoadTile(x, y1);
                const key = `${x},${y1}`;
                this.pathTiles.add(key);
                this.mainAvenueTiles.add(key);
            }
            return;
        }

        // Diagonal fallback for robustness; keeps intent even if future paths shift.
        const steps = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1));
        for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            const x = Math.round(x1 + (x2 - x1) * t);
            const y = Math.round(y1 + (y2 - y1) * t);
            this._markCommandRoadTile(x, y);
            const key = `${x},${y}`;
            this.pathTiles.add(key);
            this.mainAvenueTiles.add(key);
        }
    },

    _markCommandRoadTile(tileX, tileY) {
        if (tileX < 0 || tileX >= MAP_SIZE || tileY < 0 || tileY >= MAP_SIZE) return;
        const key = `${tileX},${tileY}`;
        this.commandCenterRoadTiles.add(key);
    },

    _tileNoise(tileX, tileY) {
        const n = Math.sin(tileX * 12.9898 + tileY * 78.233) * 43758.5453;
        return n - Math.floor(n);
    },

    // Low-frequency value noise in [0, 1]: the per-tile hash sampled on a
    // `scale`-tile lattice, bilinearly interpolated with smoothstep easing.
    // Variation comes out as coherent multi-tile masses instead of per-tile
    // confetti; deterministic and allocation-free, bake/init-side only.
    _smoothNoise(x, y, scale = 6) {
        const gx = x / scale;
        const gy = y / scale;
        const x0 = Math.floor(gx);
        const y0 = Math.floor(gy);
        const fx = gx - x0;
        const fy = gy - y0;
        const sx = fx * fx * (3 - 2 * fx);
        const sy = fy * fy * (3 - 2 * fy);
        const n00 = this._tileNoise(x0, y0);
        const n10 = this._tileNoise(x0 + 1, y0);
        const n01 = this._tileNoise(x0, y0 + 1);
        const n11 = this._tileNoise(x0 + 1, y0 + 1);
        const top = n00 + (n10 - n00) * sx;
        const bottom = n01 + (n11 - n01) * sx;
        return top + (bottom - top) * sy;
    },

    _enumeratePropDrawables() {
        if (this._shouldUseFastStaticProps()) {
            return this._enumerateFastPropDrawables();
        }
        return this._enumerateVisibleStaticPropDrawables();
    },

    _buildStaticPropDrawables() {
        return buildStaticPropDrawables(
            this.treePropSprites,
            this.boulderPropSprites,
            this.districtPropSprites
        );
    },

    _buildStaticPropFastDrawables() {
        return (this._staticPropSprites || []).map((sprite) => ({
            sprite,
            // A column-sliced prop has no single depth; its slices always draw.
            columns: sprite.occlusionColumns?.map((column) => this._cachedPropDepthDrawable(sprite, 'column', column)) || null,
            whole: sprite.occlusionColumns ? null : this._cachedPropDepthDrawable(sprite),
            back: sprite.splitForOcclusion ? this._cachedPropDepthDrawable(sprite, 'back') : null,
            front: sprite.splitForOcclusion ? this._cachedPropDepthDrawable(sprite, 'front') : null,
        }));
    },

    _enumerateVisibleStaticPropDrawables() {
        const viewport = this._screenViewport();
        if (!viewport || !this.camera) return this._staticPropDrawables;
        const out = this._staticPropVisibleFrameDrawables;
        out.length = 0;
        for (const drawable of this._staticPropDrawables || []) {
            const sprite = drawable?.payload?.sprite;
            if (!sprite || this._propVisibleOnScreen(sprite, viewport)) out.push(drawable);
        }
        return out;
    },

    _cachedPropDepthDrawable(sprite, part = 'whole', column = null) {
        const kind = part === 'whole' ? 'prop' : `prop-${part}`;
        return createDepthDrawable(kind, propPartSortY(sprite, part, column), { sprite, part, column }, (ctx, zoom, _context, payload) => {
            payload?.sprite?.drawCachedPart?.(ctx, payload.part || 'whole', zoom, payload.column);
        });
    },

    _shouldUseFastStaticProps() {
        if ((this.camera?.zoom || 1) < FAST_PROP_MIN_ZOOM) return false;
        return this._screenWidth() * this._screenHeight() >= FAST_PROP_CSS_PIXELS;
    },

    _enumerateFastPropDrawables() {
        const out = this._staticPropFastFrameDrawables;
        out.length = 0;
        const viewport = this._screenViewport();
        for (const record of this._staticPropFastDrawables || []) {
            if (!this._propVisibleOnScreen(record.sprite, viewport)) continue;
            if (record.columns) {
                for (const column of record.columns) out.push(column);
            } else if (record.sprite?.splitForOcclusion) {
                if (record.back) out.push(record.back);
                if (record.front) out.push(record.front);
            } else if (record.whole) {
                out.push(record.whole);
            }
        }
        return out;
    },

    _propVisibleOnScreen(prop, viewport) {
        if (!prop || !viewport || !this.camera) return true;
        const bounds = prop.bounds || { left: -48, right: 48, top: -96, bottom: 24 };
        const topLeft = this.camera.worldToScreen(prop.x + bounds.left, prop.y + bounds.top);
        const bottomRight = this.camera.worldToScreen(prop.x + bounds.right, prop.y + bounds.bottom);
        const left = Math.min(topLeft.x, bottomRight.x);
        const right = Math.max(topLeft.x, bottomRight.x);
        const top = Math.min(topLeft.y, bottomRight.y);
        const bottom = Math.max(topLeft.y, bottomRight.y);
        return right >= -FAST_PROP_SCREEN_MARGIN
            && left <= viewport.width + FAST_PROP_SCREEN_MARGIN
            && bottom >= -FAST_PROP_SCREEN_MARGIN
            && top <= viewport.height + FAST_PROP_SCREEN_MARGIN;
    },

    _winterPropOpts(id) {
        const image = this.propWinter.image(id);
        return image ? { image } : NO_PROP_OPTS;
    },

    // B.2 — `allowResident` (the resident GPU path): once the GPU holds this
    // bake's texture the CPU canvas is released (`releaseTerrainCanvas`) and a
    // same-size GPU-resident stand-in answers instead. The Canvas path, a lost
    // context or an evicted texture re-bakes the canvas synchronously (the
    // coast passes dominate; ~285 ms was measured on a loaded host), so the
    // canvas stays while a WebGPU switch is pending (`releaseTerrainCanvas`).
    _getTerrainCache({ allowResident = false, prepareCold = false, held = false, idleAssist = true } = {}) {
        const bounds = this._terrainCacheBounds();
        const meta = this._getTerrainCacheMeta(bounds);
        if (!meta.singleSurfaceWithinBudget) {
            this._releaseTerrainArtifactWork();
            releaseCanvasBackingStore(this.terrainCache);
            this.terrainCache = null;
            this.terrainCacheKey = '';
            this._cancelTerrainRestage();
            this._emitTerrainCacheLimitWarning(meta);
            return null;
        }
        const dpr = 1;
        // C1 — a season token keyed into the cache so the ground decals rebake
        // only when the season actually changes (four discrete values), never
        // per frame. Stored for the GroundBake decals to branch on; the tree
        // canopies (5.1) drop their images once when it changes.
        const season = this._currentSeasonToken();
        this._terrainSeason = season;
        // BI-2 — the weekly stage keys the bake (the water reflections mirror
        // the canopies, GroundBake's litter reads it), and the canopies
        // rebuild once when it changes.
        this._terrainPhenology = this._currentPhenology();
        this.foliageRenderer.setSeason(season, this._terrainPhenology);
        const key = this._terrainBakeKey(bounds, dpr, season);
        // EY-5 — a restage for another key (the clock scrubbed back to the
        // shown stage) never outlives the return to it.
        if (this._terrainRestage && this._terrainRestage.key !== key) this._cancelTerrainRestage();
        if (this.terrainCache && this.terrainCacheKey === key) {
            if (this._terrainArtifactRead || this._terrainArtifactPrefetch) this._discardTerrainArtifactRead();
            return { canvas: this.terrainCache, bounds };
        }
        if (allowResident && this._terrainResident?.key === key) {
            if (this._terrainArtifactRead || this._terrainArtifactPrefetch) this._discardTerrainArtifactRead();
            return { canvas: this._terrainResident, bounds, resident: true };
        }
        // A forced frame (a resize) keeps showing the old terrain while its
        // restage runs; finishing it here would hold the page for seconds.
        const staged = !prepareCold && (!this._forceFreshGpuOutput || this._terrainRestage)
            && this._stageTerrainOffFrame(key, bounds, dpr, season, allowResident);
        if (staged) return staged;
        this._terrainResident = null;
        const ready = this._terrainArtifactRead?.ready;
        if (ready?.key && ready.key === this._persistedTerrainKey(bounds, dpr, season)) {
            this._cancelTerrainRestage();
            this._discardTerrainArtifactWrite();
            releaseCanvasBackingStore(this.terrainCache);
            Object.assign(this, ready.host);
            this.terrainCache = ready.canvas;
            this.terrainCacheBounds = bounds;
            this.terrainCacheKey = ready.preview ? key + '|winter-preview' : key;
            this.terrainCacheBaseKey = this._terrainBakeKey(bounds, dpr, season, false);
            this._terrainArtifactRead = ready.preview ? { key: ready.key, settled: true, waitEligible: false } : null;
            this._terrainArtifactPrefetch = null;
            this._bakedSceneryRevision = this._terrainSceneryRevision || 0;
            this._terrainArtifactStats.hits++;
            this._terrainArtifactStats.state = ready.preview ? 'winter-preview' : 'hit';
            if (ready.preview) this._stageTerrainOffFrame(key, bounds, dpr, season, allowResident);
            return { canvas: this.terrainCache, bounds };
        }
        if (prepareCold) {
            const job = this._terrainRestage ||= { key, bounds, dpr, season, fields: {}, cold: true };
            // A generator can yield in a few microseconds at a material or
            // layer boundary. Coalesce those bands only during first reveal.
            // Recheck ownership after each step (including cancellation).
            if (job.preparationError) {
                this._cancelTerrainRestage();
                throw job.preparationError;
            }
            // A held frame (`_stepHeldTerrainBake`) owes the task nothing else:
            // the short budget alone bounds it, not the band count.
            const presented = held || this._worldFramePresented;
            const deadline = performance.now() + (presented ? COLD_SLICE_MS : COLD_SLICE_FIRST_FRAME_MS);
            for (let band = 0; held || !presented || band < COLD_SLICE_BANDS; band++) {
                job.freshSlice = false;
                this._stepTerrainRestage(job);
                if (this._terrainRestage !== job || this._disposed || job.freshSlice || performance.now() >= deadline) break;
            }
            if (idleAssist && this._terrainRestage === job) prepareBetweenFrames(this, job);
            return this.terrainCache && this.terrainCacheKey === key ? { canvas: this.terrainCache, bounds } : null;
        }
        // Capture and recovery callers need a complete canvas before returning.
        this._discardTerrainArtifactRead();
        this._discardTerrainArtifactWrite();
        this._cancelTerrainRestage();

        releaseCanvasBackingStore(this.terrainCache);

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bounds.w * dpr));
        canvas.height = Math.max(1, Math.round(bounds.h * dpr));
        const cacheCtx = canvas.getContext('2d');
        SpriteRenderer.disableSmoothing(cacheCtx);
        cacheCtx.setTransform(dpr, 0, 0, dpr, -bounds.x * dpr, -bounds.y * dpr);

        this._drawStaticTerrainSurface(cacheCtx);

        this.terrainCache = canvas;
        this.terrainCacheBounds = bounds;
        this.terrainCacheKey = key;
        this.terrainCacheBaseKey = this._terrainBakeKey(bounds, dpr, season, false);
        this._landTerrainBake(cacheCtx, canvas, bounds, dpr, season);
        return { canvas, bounds };
    },

    // One short slice (COLD_SLICE_MS plus at most one band) of the terrain a
    // held frame's next GPU world will upload. `substrateRevision`: the
    // substrate that world reads when it is not the current world's (WebGL2
    // taking over from WebGPU), so the swap frame finds its own key instead of
    // baking the whole surface again in one task. `progressed` is false while
    // the wanted key keeps changing and restarts the bake.
    _stepHeldTerrainBake({ substrateRevision = null } = {}) {
        const job = this._terrainRestage;
        if (job && !job.cold) {
            // This caller steps the restage now; its own idle chain ends.
            clearTimeout(job.settleTimer);
            job.cold = true;
        }
        const override = substrateRevision !== null && this.substrateRevision === undefined;
        if (override) this.substrateRevision = substrateRevision;
        try {
            // An idle slice would run without the override and drop the job.
            const cached = this._getTerrainCache({ prepareCold: true, held: true, idleAssist: !override });
            // A surface over the budget is never cached: nothing to wait for.
            const ready = Boolean(cached)
                || (!this._terrainRestage && !this._getTerrainCacheMeta().singleSurfaceWithinBudget);
            return { ready, progressed: ready || (job ? this._terrainRestage === job : Boolean(this._terrainRestage)) };
        } finally {
            if (override) delete this.substrateRevision;
        }
    },

    _landTerrainBake(cacheCtx, canvas, bounds, dpr, season) {
        this._bakedSceneryRevision = this._terrainSceneryRevision || 0;
        this._terrainArtifactStats.bakes++;
        this._terrainArtifactStats.misses++;
        this._terrainArtifactStats.state = 'baked';
        if (this._terrainSpritesLanded(cacheCtx, bounds)) {
            this._queueTerrainArtifactWrite(canvas, bounds, dpr, season);
        } else {
            this._terrainArtifactStats.state = 'unlanded';
            this._retryTerrainBake();
        }
    },

    // A presented surface can bridge late sheet/reflection arrivals as
    // well as winter changes. A rebuilt scenery layout has different static
    // geometry and must replace the old surface with its first frame.
    _stageTerrainOffFrame(key, bounds, dpr, season, allowResident) {
        const presented = this.terrainCache ? { canvas: this.terrainCache, bounds: this.terrainCacheBounds || bounds }
            : allowResident && this._terrainResident ? { canvas: this._terrainResident, bounds, resident: true } : null;
        if (!presented || (!this._worldFramePresented && !this.terrainCacheKey?.endsWith('|winter-preview'))
            || this._terrainArtifactRead?.ready
            || (this._bakedSceneryRevision != null && this._bakedSceneryRevision !== (this._terrainSceneryRevision || 0))) {
            this._cancelTerrainRestage();
            return null;
        }
        if (this._terrainRestageRetries?.get(key) != null) return presented;
        if (this._terrainRestage?.key !== key) {
            this._cancelTerrainRestage();
            const job = { key, bounds: { ...bounds }, dpr, season, prepare: null, steps: null, canvas: null, ctx: null, fields: {} };
            this._terrainRestage = job;
            const schedule = () => whenIdle(() => this._stepTerrainRestage(job));
            // Debounce only base changes. A new key cancels the timer before
            // any buffers are allocated, while winter steps start immediately.
            if (this.terrainCacheBaseKey !== this._terrainBakeKey(bounds, dpr, season, false)) {
                job.settleTimer = setTimeout(schedule, TERRAIN_SETTLE_MS);
            } else schedule();
        } else if (this._terrainRestage.cold) {
            // A held-frame cold bake was handed back to normal presentation:
            // re-arm its idle chain so it finishes instead of stalling.
            const job = this._terrainRestage;
            job.cold = false;
            whenIdle(() => this._stepTerrainRestage(job));
        }
        return presented;
    },

    _cancelTerrainRestage() {
        const job = this._terrainRestage;
        if (!job) return;
        this._terrainRestage = null;
        clearTimeout(job.settleTimer);
        releaseCanvasBackingStore(job.canvas);
    },

    // One idle slice of a restage: one prepare band or one surface step. The
    // passes' renderer fields (TERRAIN_STAGED_FIELDS) stay the job's own
    // between slices and publish with its canvas, so frames in between draw
    // the shown terrain with its own water and ground fields. A slice first
    // checks the job still matches the wanted terrain.
    _stepTerrainRestage(job, privateOnly = false) {
        if (this._terrainRestage !== job || this._disposed) return;
        if ((!job.cold && this._terrainArtifactRead?.ready)
            || this._terrainBakeKey(job.bounds, job.dpr, this._currentSeasonToken()) !== job.key) {
            this._cancelTerrainRestage();
            this._invalidateIdleFrame?.();
            return;
        }
        const previousMotionScale = this.motionScale;
        const live = {};
        for (const field of TERRAIN_STAGED_FIELDS) {
            live[field] = this[field];
            if (!(field in job.fields)) job.fields[field] = live[field];
            this[field] = job.fields[field];
        }
        try {
            this.motionScale = 0;
            if (!job.prepare) {
                // GroundBake reads the distance field even while resolving
                // its prepare key. Finish shared inputs before those calls.
                const passes = this._terrainBakePasses || [];
                job.inputs ||= passes.map(pass => pass.prepareInputs?.(this)).filter(Boolean);
                if (job.inputs.length) {
                    if (job.inputs[0]()) job.inputs.shift();
                } else {
                    job.prepare = passes.filter(pass => !pass.onSurface).map(pass => pass.prepare?.(this)).filter(Boolean);
                }
            } else if (job.prepare.length) {
                if (job.prepare[0]()) job.prepare.shift();
            } else if (!job.steps) {
                const { bounds, dpr } = job;
                job.canvas = document.createElement('canvas');
                job.canvas.width = Math.max(1, Math.round(bounds.w * dpr));
                job.canvas.height = Math.max(1, Math.round(bounds.h * dpr));
                job.ctx = job.canvas.getContext('2d', { willReadFrequently: true });
                SpriteRenderer.disableSmoothing(job.ctx);
                job.ctx.setTransform(dpr, 0, 0, dpr, -bounds.x * dpr, -bounds.y * dpr);
                job.steps = this._terrainSurfaceSteps(job.ctx);
            } else if (job.steps.length) {
                const step = job.steps[0];
                if (typeof step === 'function') {
                    step();
                    job.steps.shift();
                } else if (step.advance(job.ctx)) job.steps.shift();
                else if (step.advance?.freshSlice) job.freshSlice = true;
            }
        } catch (error) {
            if (privateOnly) throw error;
            this._cancelTerrainRestage();
            this._invalidateIdleFrame?.();
            if (job.cold) throw error;
            const retries = this._terrainRestageRetries ||= new Map();
            if (!retries.has(job.key)) console.warn('[IsometricRenderer] terrain restage failed', job.key, error);
            // Keep the warning suppressed until this key succeeds, and wake
            // the frame loop even if there was no activity during backoff.
            const key = job.key;
            retries.set(key, setTimeout(() => {
                retries.set(key, null);
                if (!this._disposed) this._invalidateIdleFrame?.();
            }, TERRAIN_BAKE_RETRY_MS));
            return;
        } finally {
            this.motionScale = previousMotionScale;
            for (const field of TERRAIN_STAGED_FIELDS) {
                job.fields[field] = this[field];
                this[field] = live[field];
            }
        }
        if (privateOnly) return;
        if (!job.steps || job.steps.length) {
            if (!job.cold) whenIdle(() => this._stepTerrainRestage(job));
            return;
        }
        this._terrainRestage = null;
        if ((!job.cold && this._terrainArtifactRead?.ready)
            || this._terrainBakeKey(job.bounds, job.dpr, this._currentSeasonToken()) !== job.key) {
            releaseCanvasBackingStore(job.canvas);
            this._invalidateIdleFrame?.();
            return;
        }
        clearTimeout(this._terrainRestageRetries?.get(job.key));
        this._terrainRestageRetries?.delete(job.key);
        releaseReplacedCoastLayers(this, job.fields);
        Object.assign(this, job.fields);
        this._discardTerrainArtifactRead();
        this._discardTerrainArtifactWrite();
        releaseCanvasBackingStore(this.terrainCache);
        this._terrainResident = null;
        this.terrainCache = job.canvas;
        this.terrainCacheBounds = job.bounds;
        this.terrainCacheKey = job.key;
        this.terrainCacheBaseKey = this._terrainBakeKey(job.bounds, job.dpr, job.season, false);
        if (!job.cold) this._terrainRestages = (this._terrainRestages || 0) + 1;
        this._landTerrainBake(job.ctx, job.canvas, job.bounds, job.dpr, job.season);
        this._invalidateIdleFrame?.();
    },

    // Did the bake's sprite layers land? Each landmark bridge and baked
    // district prop (the farm among them) must read back its opaque centre
    // texel as drawn. A failed bake lost all of them at once (CoastBake
    // `paintCoast`), so half the probes passing is enough: a later sprite or
    // contact shadow may cover an earlier one's texel. Nothing to probe
    // passes. The bake is one texel per world pixel.
    _terrainSpritesLanded(ctx, bounds) {
        const sprites = [];
        for (const span of this.bridgeSpans || []) {
            const placement = this._bridgeSpritePlacement(span);
            if (placement) sprites.push(placement);
        }
        for (const prop of DISTRICT_PROPS) {
            if (prop.layer !== 'cache') continue;
            const img = this.propWinter?.image(prop.id) || this.assets?.get?.(prop.id);
            if (!img) continue;
            const [anchorX, anchorY] = this.assets.getAnchor(prop.id);
            const { x, y } = tileToWorldElevated(prop.tileX, prop.tileY);
            sprites.push({
                img, x: Math.round(x - anchorX), y: Math.round(y - anchorY),
            });
        }
        let probed = 0;
        let landed = 0;
        for (const { img, x, y } of sprites) {
            const texel = opaqueCentreTexel(img);
            if (!texel) continue;
            probed++;
            const [r, g, b] = ctx.getImageData(x + texel.x - bounds.x, y + texel.y - bounds.y, 1, 1).data;
            if (Math.abs(r - texel.rgb[0]) + Math.abs(g - texel.rgb[1]) + Math.abs(b - texel.rgb[2]) <= 12) landed++;
        }
        return landed * 2 >= probed;
    },

    // Rebake once TERRAIN_BAKE_RETRY_MS has passed: the retry count keys the
    // bake (`_terrainBakeKey`), so the next frame bakes and re-uploads it.
    _retryTerrainBake() {
        console.warn(`[IsometricRenderer] terrain bake lost its sprite layers; not stored, rebaking in ${TERRAIN_BAKE_RETRY_MS / 1000} s`);
        clearTimeout(this._terrainBakeRetryTimer);
        this._terrainBakeRetryTimer = setTimeout(() => {
            if (this._disposed) return;
            this._terrainBakeRetry = (this._terrainBakeRetry || 0) + 1;
            this._invalidateIdleFrame();
        }, TERRAIN_BAKE_RETRY_MS);
    },

    // B.2 — drop the terrain bake's CPU canvas once the GPU holds its upload.
    // Not while a WebGPU switch is compiling or armed: the new world starts
    // without the texture and would re-bake in the swap frame (a visible
    // freeze and a camera step mid-glide); it uploads the kept canvas instead,
    // and the first frame after the swap releases it.
    releaseTerrainCanvas() {
        const canvas = this.terrainCache;
        if (!canvas || this._pendingWebGpu || this._worldSwap) return;
        this._terrainResident = { width: canvas.width, height: canvas.height, gpuResident: true, key: this.terrainCacheKey };
        if (this._terrainArtifactWrite?.canvas === canvas) this._terrainArtifactWrite.ownsCanvas = true;
        else releaseCanvasBackingStore(canvas);
        this.terrainCache = null;
    },

    _persistedTerrainInputs(bounds, dpr, season) {
        const atmosphere = this._lastAtmosphere ?? this.atmosphereState?.snapshot?.();
        const ground = this._groundState ?? groundStateForAtmosphere(atmosphere);
        return { assetVersion: this.assets?.assetVersion, bounds, dpr, season,
            elevationRevision: this.surfaceRegistry?.revision,
            sceneryRevision: this._terrainSceneryRevision || 0,
            substrateRevision: terrainSubstrateRevision(this),
            snowBucket: snowBucketOf(ground?.snowCover), frost: frostQuarterOf(ground),
            frostRising: frostRisingOf(ground),
            phenology: phenologyForAtmosphere(atmosphere).id,
            // GW — 'weather' in the key exactly when this backend's bake holds the field.
            groundWeather: groundWeatherWanted(this, frostQuarterOf(ground)) };
    },

    _persistedTerrainKey(bounds, dpr, season) {
        if (!this._terrainArtifactConfigHash || !terrainArtifactInputsSettled(this)) return null;
        return terrainArtifactKey({ ...this._persistedTerrainInputs(bounds, dpr, season), configHash: this._terrainArtifactConfigHash });
    },

    _prepareTerrainArtifactRead() {
        this._terrainArtifactStats ||= { reads: 0, hits: 0, misses: 0, bakes: 0, writes: 0, state: 'unavailable' };
        if (this._disposed || !globalThis.indexedDB || !globalThis.crypto?.subtle) return;
        this._terrainArtifactNeedsRead = false;
        const generation = this._terrainArtifactGeneration || 0;
        this._terrainArtifactConfigPromise ||= Promise.resolve()
            .then(() => terrainContentHash(terrainArtifactConfiguration(this), true)).catch(() => null);
        const boot = this._terrainArtifactBoot;
        this._terrainArtifactBoot = null;
        this._terrainArtifactPrefetch = undefined;
        this._terrainArtifactPreparationPending = true;
        this._terrainArtifactStats.state = 'prefetching';
        const candidate = Promise.resolve(boot).then(early => {
            this._terrainArtifactStore ||= early?.store || new TerrainArtifactStore();
            return early ? early.prefetched : this._terrainArtifactStore.prefetchLatest();
        }).catch(() => null);
        this._terrainArtifactPreparation = Promise.all([this._terrainArtifactConfigPromise, candidate]).then(([configHash, prefetched]) => {
            if (generation !== (this._terrainArtifactGeneration || 0) || this._disposed) return;
            this._terrainArtifactConfigHash = configHash;
            this._terrainArtifactPrefetch = prefetched;
            this._terrainArtifactPreparationPending = false;
            // Later releases already have settled configuration and atmosphere
            // inputs. Verify their candidate while decoded sources reload;
            // publication still requires the frame's settled-source/key gate.
            // Boot has no frame atmosphere yet and never keys on defaults.
            if (this._lastAtmosphere && !this.terrainCache && !this._terrainResident) {
                const bounds = this._terrainCacheBounds();
                const key = terrainArtifactKey({ ...this._persistedTerrainInputs(bounds, 1, this._currentSeasonToken()), configHash });
                if (key && this._getTerrainCacheMeta(bounds).singleSurfaceWithinBudget) this._readTerrainArtifact(key, bounds);
            }
        });
    },

    _readTerrainArtifact(key, bounds) {
        if (!this._terrainArtifactStore || this._terrainArtifactRead?.key === key) return;
        const prefetched = this._terrainArtifactPrefetch;
        const hadRead = Boolean(this._terrainArtifactRead);
        this._discardTerrainArtifactRead();
        const waitEligible = !hadRead && prefetched !== null
            && (prefetched === undefined || prefetched.key === key || winterPreviewMatches(key, prefetched.key));
        const read = this._terrainArtifactRead = { key, ready: null, settled: false, waitEligible };
        this._terrainArtifactStats.reads++;
        this._terrainArtifactStats.state = 'reading';
        this._terrainArtifactReadPromise = this._terrainArtifactStore.get(key, prefetched).then(async artifact => {
            let preview = false;
            if (!artifact && !this._worldFramePresented && !this.terrainCache && !this._terrainResident
                && this._terrainArtifactRead === read && !this._disposed && this._currentSeasonToken() === 'winter') {
                // The newest entry might belong to a different viewport or backend.
                const candidate = winterPreviewMatches(key, prefetched?.key) ? prefetched
                    : await this._terrainArtifactStore.prefetchLatest?.(key);
                if (this._terrainArtifactRead !== read || this._disposed) return;
                if (winterPreviewMatches(key, candidate?.key)) {
                    artifact = await this._terrainArtifactStore.get(candidate.key, candidate);
                    preview = true;
                }
            }
            if (this._terrainArtifactRead !== read || this._disposed) return;
            read.settled = true;
            if (!artifact) { this._terrainArtifactStats.state = 'miss'; return; }
            const current = terrainArtifactKey({ ...this._persistedTerrainInputs(bounds, 1, this._currentSeasonToken()),
                configHash: this._terrainArtifactConfigHash });
            if (current !== key) { this._terrainArtifactStats.state = 'miss'; return; }
            if (artifact.dpr !== 1 || ['x', 'y', 'w', 'h'].some(k => artifact.bounds[k] !== bounds[k])) {
                this._terrainArtifactStats.state = 'miss';
                return;
            }
            const host = { world: this.world };
            try {
                read.ready = { key, preview, host, canvas: restoreTerrainArtifact(host, artifact) };
                this._terrainArtifactStats.state = 'ready';
            } catch {
                this._terrainArtifactStats.state = 'miss';
            }
        }).catch(() => {
            if (this._terrainArtifactRead !== read) return;
            read.settled = true;
            this._terrainArtifactStats.state = 'miss';
        });
    },

    _prepareTerrainArtifactFrame(allowWait = false) {
        if (!this._terrainArtifactReadAllowsBake(allowWait)) return false;
        // Hold presentation while the live loop advances a time-bounded group of cold-bake bands.
        // Explicit renderNow captures can still finish the surface in their own task.
        if (!this.terrainCache && !this._terrainResident && !this._forceFreshGpuOutput
            && typeof requestAnimationFrame === 'function') {
            if (!this._getTerrainCacheMeta().singleSurfaceWithinBudget) return true;
            return Boolean(this._getTerrainCache({ prepareCold: true }));
        }
        return true;
    },

    _terrainArtifactReadAllowsBake(allowWait) {
        if (this._disposed || !globalThis.indexedDB || !globalThis.crypto?.subtle) return true;
        const bounds = this._terrainCacheBounds();
        if (!this._getTerrainCacheMeta(bounds).singleSurfaceWithinBudget) return true;
        const season = this._currentSeasonToken();
        const bakeKey = this._terrainBakeKey(bounds, 1, season);
        // The terrain on hand answers almost every frame: test it before the
        // walk over every manifest entry.
        if ((this.terrainCache && this.terrainCacheKey === bakeKey) || this._terrainResident?.key === bakeKey) {
            if (this._terrainArtifactRead || this._terrainArtifactPrefetch) this._discardTerrainArtifactRead();
            return true;
        }
        if (!terrainArtifactInputsSettled(this)) return true;
        if (this._terrainArtifactNeedsRead) this._prepareTerrainArtifactRead();
        const key = this._persistedTerrainKey(bounds, 1, season);
        const existingRead = this._terrainArtifactRead;
        const candidate = this._terrainArtifactPrefetch;
        const lookupEligible = existingRead
            ? (existingRead.key === key && existingRead.waitEligible !== false)
            : (candidate !== null && (!key || candidate === undefined || candidate.key === key || winterPreviewMatches(key, candidate.key)));
        // A known empty/mismatching early lookup never postpones a frame.
        const canWait = allowWait && !this._worldFramePresented && lookupEligible;
        if (key && !this._terrainArtifactPreparationPending) this._readTerrainArtifact(key, bounds);
        const read = this._terrainArtifactRead;
        if (read?.ready || read?.settled || (!read && !this._terrainArtifactPreparationPending)
            || (!key && !this._terrainArtifactPreparationPending) || !canWait || read?.waitEligible === false) return true;
        const now = performance.now();
        // Lifetime deadline: changing inputs or restarting a lookup cannot
        // extend the first-frame hold. A timeout bakes in this same frame.
        this._terrainArtifactWaitDeadline ??= now + 250;
        return now >= this._terrainArtifactWaitDeadline;
    },

    _queueTerrainArtifactWrite(canvas, bounds, dpr, season) {
        if (!this._terrainArtifactStore || !terrainArtifactInputsSettled(this)) return;
        // A bake made while a seasonal overlay sheet still decodes is not the
        // season's terrain: the late sheet restages it, and that bake persists.
        if (this.propWinter?.overlaysSettled === false) return;
        // The arrays are immutable once this bake completes. Keep references to
        // this bake, so a later season/revision cannot change the idle snapshot.
        const host = { world: this.world, groundField: this.groundField, groundPuddleMask: this.groundPuddleMask,
            groundBakeMs: this.groundBakeMs, groundWinterBakeMs: this.groundWinterBakeMs,
            _coastField: this._coastField, _coastBake: this._coastBake };
        this._terrainArtifactWrite = { canvas, host, bounds: { ...bounds }, dpr,
            inputs: this._persistedTerrainInputs(bounds, dpr, season), config: this._terrainArtifactConfigPromise,
            ownsCanvas: false, cancelled: false, scheduled: false, artifact: null };
        this._scheduleTerrainArtifactWrite();
    },

    _canPersistTerrainArtifact(write) {
        return this._terrainArtifactWrite === write && !write.cancelled && !this._disposed
            && this._worldModeActive && !this._worldResourcesSuspended
            && !this._firstFrameReason && !this._revealSnapshotPending;
    },

    _scheduleTerrainArtifactWrite() {
        const write = this._terrainArtifactWrite;
        if (!write || write.scheduled || !this._canPersistTerrainArtifact(write)) return;
        write.scheduled = true;
        whenIdle(async () => {
            try {
                if (this._canPersistTerrainArtifact(write)) {
                    this._terrainArtifactWritePromise = this._persistTerrainArtifact(write);
                    await this._terrainArtifactWritePromise;
                }
            } finally {
                write.scheduled = false;
                this._scheduleTerrainArtifactWrite();
            }
        });
    },

    async _persistTerrainArtifact(write) {
        try {
            if (!this._canPersistTerrainArtifact(write)) return false;
            if (!write.artifact) {
                try {
                    // The reveal has published before this idle readback. Keep
                    // extraction separate from hashing/IDB in the next slice.
                    write.artifact = captureTerrainArtifact(write.canvas, write.bounds, write.dpr, captureTerrainArtifactFields(write.host), terrainArtifactManifest(write.inputs));
                } finally {
                    if (write.ownsCanvas) releaseCanvasBackingStore(write.canvas);
                    write.canvas = null;
                    write.host = null;
                }
                if (!write.artifact) this._discardTerrainArtifactWrite();
                return false;
            }
            const configHash = await write.config;
            if (!this._canPersistTerrainArtifact(write)) return false;
            const key = terrainArtifactKey({ ...write.inputs, configHash });
            const saved = key && await this._terrainArtifactStore.put(key, write.artifact,
                () => this._canPersistTerrainArtifact(write));
            if (!this._canPersistTerrainArtifact(write)) return false;
            if (saved) {
                this._terrainArtifactStats.writes++;
                this._terrainArtifactStats.lastWriteRefusal = null;
            } else {
                this._terrainArtifactStats.lastWriteRefusal = key
                    ? (this._terrainArtifactStore.lastWriteRefusal || 'refused')
                    : 'missing-key';
            }
            this._discardTerrainArtifactWrite();
            return Boolean(saved);
        } catch {
            if (this._terrainArtifactWrite === write) this._discardTerrainArtifactWrite();
            return false;
        }
    },

    _discardTerrainArtifactRead() {
        releaseCanvasBackingStore(this._terrainArtifactRead?.ready?.canvas);
        this._terrainArtifactRead = null;
        this._terrainArtifactReadPromise = null;
        this._terrainArtifactPrefetch = null;
    },

    _discardTerrainArtifactWrite() {
        const write = this._terrainArtifactWrite;
        if (!write) return;
        write.cancelled = true;
        if (write.ownsCanvas) releaseCanvasBackingStore(write.canvas);
        write.canvas = null;
        write.host = null;
        write.artifact = null;
        this._terrainArtifactWrite = null;
    },

    _releaseTerrainArtifactWork() {
        this._terrainArtifactGeneration = (this._terrainArtifactGeneration || 0) + 1;
        clearTimeout(this._terrainBakeRetryTimer);
        this._terrainBakeRetryTimer = null;
        for (const timer of this._terrainRestageRetries?.values() || []) clearTimeout(timer);
        this._terrainRestageRetries?.clear();
        releaseCanvasBackingStore(this._perspectiveTile);
        this._perspectiveTile = null;
        for (const sprite of this._staticPropSprites || []) sprite?.releaseCache?.();
        this._discardTerrainArtifactRead();
        this._discardTerrainArtifactWrite();
        this._terrainArtifactPrefetch = undefined;
        this._terrainArtifactPreparationPending = false;
        this._terrainArtifactNeedsRead = true;
    },

    // B.2 — the resident stand-in no longer has a texture behind it (context
    // loss, eviction): the next terrain request re-bakes the canvas.
    dropTerrainResident() {
        this._terrainResident = null;
        this._discardTerrainArtifactRead();
        this._prepareTerrainArtifactRead();
    },

    // 0.3 — the bake is keyed only on what changes its pixels: the cache
    // bounds, asset availability, the season and its BI-2 stage (the water
    // reflections mirror the canopies; GroundBake's base re-keys only on the
    // litter's `ground` part), the scenery revision and each registered bake
    // pass's own revision. Time of day is owned by the grade
    // (C2) on both backends and nothing in the bake reads the camera, so a
    // phase boundary or a zoom step reuses the 26 MB surface instead of
    // rebaking and re-uploading it.
    // `staged` false: each pass's `baseRevision` where it has one (EY-5,
    // the key without the winter ground's stage).
    _terrainBakeKey(bounds, dpr, season, staged = true) {
        let passes = '';
        for (const pass of this._terrainBakePasses || []) {
            const revision = !staged && pass.baseRevision ? pass.baseRevision(this) : pass.revision?.(this) ?? 0;
            passes += `${pass.id}:${revision},`;
        }
        // The cache-layer props and the landmark bridges bake their seasonal
        // sheets (PropWinter): its key steps when a season's sculpted
        // overlays decode, even after this season's first bake, and that
        // late arrival restages the terrain like a snow-bucket step.
        const props = staged ? `|props:${this.propWinter?.key ?? ''}` : '';
        return `${bounds.x},${bounds.y},${bounds.w},${bounds.h}@${dpr}|${this.assets ? 'assets' : 'fallback'}|season:${season}|stage:${this._currentPhenology().id}|scenery:${this._terrainSceneryRevision || 0}|passes:${passes}|retry:${this._terrainBakeRetry || 0}${props}`;
    },

    // The plug-in point for later terrain bakes (splat ground, coast field).
    // A pass is `{ id, stage, draw(ctx, renderer), revision?(renderer),
    // prepareInputs?(renderer), prepare?(renderer), release?() }`:
    // `stage` is 'ground' (after the tile stamps), 'coast' (right after the
    // ground: water, shore and the land-only island cliff, before bridges,
    // foundations and props draw over them) or 'finish' (last). Its revision
    // joins the cache key, so a pass rebakes only when its own inputs change.
    // Optional `prepareInputs`/`prepare` return step functions for incremental
    // off-frame staging; optional `release()` drops cached canvases on suspend
    // or teardown while leaving the pass able to rebuild cleanly on demand.
    // Passes paint at 1 texel per world pixel and must not read phase, weather
    // or the camera: the grade owns time of day.
    registerTerrainBakePass(pass) {
        if (!pass?.id || typeof pass.draw !== 'function') return () => {};
        const passes = this._terrainBakePasses || (this._terrainBakePasses = []);
        const index = passes.findIndex(entry => entry.id === pass.id);
        if (index >= 0) passes[index] = pass;
        else passes.push(pass);
        return () => {
            const at = passes.indexOf(pass);
            if (at >= 0) passes.splice(at, 1);
        };
    },

    _runTerrainBakePasses(ctx, stage) {
        for (const pass of this._terrainBakePasses || []) {
            if (pass.stage === stage) pass.draw(ctx, this);
        }
    },

    _drawStaticTerrainSurface(ctx) {
        const previousMotionScale = this.motionScale;
        try {
            this.motionScale = 0;
            for (const step of this._terrainSurfaceSteps(ctx)) step();
        } finally {
            this.motionScale = previousMotionScale;
        }
    },

    // The static terrain surface in order, one step each (EY-5: a restage
    // runs one per idle slice).
    _terrainSurfaceSteps(ctx) {
        const staged = this._terrainRestage?.ctx === ctx;
        // Surface-dependent passes must see all earlier draws in order
        // (in particular the bridges and foundations before reflections).
        const passSteps = stage => {
            if (!staged) return [() => this._runTerrainBakePasses(ctx, stage)];
            return (this._terrainBakePasses || []).filter(pass => pass.stage === stage)
                .map(pass => pass.onSurface ? { advance: pass.prepare(this) } : () => pass.draw(ctx, this));
        };
        return [
            // 3.2 — GroundBake paints every land texel (class field, C1 ramps,
            // AO, thresholds, yards, decals) in one cached image.
            ...passSteps('ground'),
            // The far-row haze multiplies the ground only: water, foam and wet
            // sand stay exact CoastBake colours, which the resident water
            // cycles match by ungraded albedo (3.1, 3.6); baked props, bridges
            // and foundations take 1.6's aerial haze like every sprite.
            () => this._bakeAtmosphericPerspective(ctx),
            // 3.4/3.5 — CoastBake: one continuous coast field paints wet sand,
            // foam and every water pixel, then the stratified cliff under land
            // edge tiles only (the sea meets the cached outer ocean).
            ...passSteps('coast'),
            // The Archive spring crosses in front of the lower western ledges.
            ...highlandSteps(this.surfaceRegistry, layer => layer.draw(ctx), this.propWinter?.bucket ?? 0),
            () => drawRaisedCoast(ctx, this.surfaceRegistry),
            () => this._drawTerrainOverlayTiles(ctx),
            ...civicMasonrySteps(this.surfaceRegistry, layer => layer.draw(ctx), this.propWinter?.season, this.propWinter?.bucket),
            () => {
                if (!hasCivicMasonry(this.surfaceRegistry)) return;
                const { layer, x, y } = ashSkerry(this.propWinter?.season, this.propWinter?.bucket ?? 0);
                layer.draw(ctx, x, y);
            },
            ...tidalQuarterSteps(this.surfaceRegistry, layer => layer.draw(ctx), this.propWinter?.bucket),
            ...quarryCoastSteps(this.surfaceRegistry, layer => drawQuarryRoad(ctx, layer), this.propWinter?.bucket),
            () => this._drawLandmarkBridgeSpans(ctx),
            () => this.buildingRenderer?.drawGroundFoundations?.(ctx),
            () => this._drawAmbientGroundProps(ctx),
            ...passSteps('finish'),
        ];
    },

    // Atmospheric perspective: a faint top-to-bottom cool-lighter wash baked into
    // the terrain cache so far rows (low tileY, high on screen) read hazier than
    // near rows (high tileY, low on screen) — the painterly "distant things recede"
    // trick at zero per-frame cost. Clipped to the world diamond, multiply-blended,
    // ~8% at the far apex fading to 0 across the near half. No motion (baked).
    // 0.10 — on the pixel grammar: six flat horizontal courses on a 2 world-px
    // cell, each the old profile's colour at its centre, with a 4x4 ordered
    // dither only in a two-cell band at each seam. No gradient.
    _bakeAtmosphericPerspective(ctx) {
        const points = this._worldDiamondPoints();
        const topY = points[0].y;       // far apex (tileY≈0)
        const bottomY = points[2].y;    // near apex (tileY≈MAP_SIZE)
        if (!(bottomY > topY) || typeof document === 'undefined') return;
        const CELL = 2;
        const COURSES = TERRAIN_HAZE_COURSES.length;
        const SEAM_CELLS = 2;
        const rows = Math.ceil((bottomY - topY) / CELL);
        if (this._perspectiveTile?.height !== rows) {
            // Cool, high-value haze tint at half strength: multiply leaves the
            // near rows nearly untouched and cools the far rows. The course
            // colours live in GroundBake (TERRAIN_HAZE_COURSES), where W6.11's
            // grass gust stops are hazed to match this cache.
            const colours = TERRAIN_HAZE_COURSES;
            const seam = SEAM_CELLS / Math.max(1, rows / COURSES);
            const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
            const tile = this._perspectiveTile || document.createElement('canvas');
            tile.width = 4;
            tile.height = rows;
            const tctx = tile.getContext('2d');
            const image = tctx.createImageData(4, rows);
            for (let y = 0; y < rows; y++) {
                for (let x = 0; x < 4; x++) {
                    const order = bayer[(y % 4) * 4 + x] / 16 - 0.5;
                    const q = ((y + 0.5) / rows) * COURSES + order * seam;
                    const rgb = colours[Math.max(0, Math.min(COURSES - 1, Math.floor(q)))];
                    const offset = (y * 4 + x) * 4;
                    image.data[offset] = rgb[0];
                    image.data[offset + 1] = rgb[1];
                    image.data[offset + 2] = rgb[2];
                    image.data[offset + 3] = 255;
                }
            }
            tctx.putImageData(image, 0, 0);
            this._perspectiveTile = tile;
        }
        const pattern = ctx.createPattern(this._perspectiveTile, 'repeat-x');
        if (!pattern) return;
        pattern.setTransform?.(new DOMMatrix([CELL, 0, 0, CELL, 0, topY]));
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(points[0].x, points[0].y);
        for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
        ctx.closePath();
        ctx.clip();
        ctx.globalCompositeOperation = 'multiply';
        ctx.imageSmoothingEnabled = false;
        ctx.fillStyle = pattern;
        ctx.fillRect(points[3].x, topY, points[1].x - points[3].x, bottomY - topY);
        ctx.restore();
    },

    _buildTerraceProps() {
        const sprites = [], images = new Map();
        const occupied = new Set([...DISTRICT_PROPS, ...AMBIENT_GROUND_PROPS, ...SCENIC_POINT_PROPS,
            ...(this.treePropSprites || []), ...(this.boulderPropSprites || [])]
            .map(p => Math.round(p.tileX) + ',' + Math.round(p.tileY)));
        const stairIds = {
            ne: 'prop.terraceStair.ne',
            nw: 'prop.terraceStair.nw',
            se: 'prop.terraceStair.se',
            sw: 'prop.terraceStair.sw',
        };
        const cornerIds = {
            inner: 'prop.terraceCorner.inner',
            outer: 'prop.terraceCorner.outer',
        };
        const add = (id, x, y, w, h, anchor, supportH, materialClass = 'stone') => {
            if (!images.has(id)) {
                let image = this.assets?.get?.(id);
                if (!image && !this.assets?.getEntry?.(id) && typeof Image !== 'undefined') {
                    image = new Image();
                    image.onload = () => { if (!this._disposed) this._invalidateIdleFrame(); };
                    image.src = new URL(`../../../assets/sprites/props/${id}.png`, import.meta.url).href;
                }
                images.set(id, image);
            }
            const [ax, ay] = this.assets?.getEntry?.(id)?.anchor || anchor;
            const sprite = new TerraceProp(this, id, x, y, images.get(id), w, h, ay, materialClass);
            sprite.bounds.left = -ax;
            sprite.bounds.right = w - ax;
            sprite.supportH = supportH;
            sprite.y -= supportH;
            sprites.push(sprite);
            return sprite;
        };
        for (const surface of this.surfaceRegistry.surfaces) {
            const { tx, ty } = tileCoords(surface.tile);
            // The raised districts bake their own stairs and coping.
            if (isHighland(surface.route)) continue;
            if (surface.route === 'archiveTerrace' || surface.route === 'commandKeepRise') continue;
            if (surface.kind === 'stair') {
                const [, a, b] = surface.plane16;
                if (Math.max(Math.abs(a), Math.abs(b)) > 128) continue;
                const dir = a > 0 ? 'se' : a < 0 ? 'nw' : b > 0 ? 'sw' : 'ne';
                const h = planeHeight(surface.plane16);
                const stair = add(stairIds[dir], tx, ty, 64, 48, TERRACE_ANCHORS.stair, h);
                stair.surfaceBaseH = h - 4;
            } else if (surface.route && surface.walk && surface.id === 2 && !occupied.has(tx + ',' + ty)) {
                const h = planeHeight(surface.plane16);
                const east = supportHeight(tx + 1, ty, this.surfaceRegistry) >= h, south = supportHeight(tx, ty + 1, this.surfaceRegistry) >= h;
                const outer = !east && !south;
                const inner = east && south && supportHeight(tx + 1, ty + 1, this.surfaceRegistry) < h;
                if (outer || inner) {
                    const corner = add(outer ? cornerIds.outer : cornerIds.inner, tx + 0.5, ty + 0.5, 32, 32, TERRACE_ANCHORS.corner, h);
                    corner.surfaceBaseH = h - 8;
                }
            }
        }
        for (const spill of this.surfaceRegistry.spills) {
            const { u, v, lowerH } = spillContact(spill, this.surfaceRegistry);
            add('prop.lagoonSpillway', u, v, 64, 96, TERRACE_ANCHORS.spill, lowerH, 'water');
        }
        return sprites;
    },

    _buildDistrictPropSprites() {
        if (!this.sprites) return [];
        const sprites = this._buildVillageWallSprites();
        sprites.push(...this._buildBridgeNearRailSprites());
        const tidalRails = buildTidalRails(this.surfaceRegistry, sprite => sprite.lanternLit === true);
        (this._wallLanternSprites ||= []).push(...tidalRails);
        sprites.push(...tidalRails);
        sprites.push(...buildQuarryCoastSprites(this.surfaceRegistry, () => this.propWinter?.bucket ?? 0));
        if (hasCivicMasonry(this.surfaceRegistry)) {
            for (const { tileX, tileY, mirror } of STONE_PINES) {
                sprites.push(new StaticPropSprite({
                    tileX, tileY, id: 'civic.pine.' + tileX, bounds: PINE_BOUNDS, materialClass: 'foliage',
                    drawFn: (ctx, x, y) => stonePine(mirror, this.propWinter?.bucket ?? 0).draw(ctx, x, y),
                }));
            }
            for (const [kind, tileX, tileY] of CIVIC_FURNITURE) {
                sprites.push(new StaticPropSprite({
                    tileX, tileY, id: 'civic.' + kind + '.' + tileX,
                    bounds: { left: -18, top: kind === 'cypress' ? -56 : -32, right: 19, bottom: 4 },
                    materialClass: kind === 'cypress' ? 'foliage' : 'timber',
                    drawFn: (ctx, x, y) => drawCivicFurniture(ctx, x, y, kind),
                }));
            }
        }
        const gateOrigin = this._tileToWorld(VILLAGE_GATE.tileX, VILLAGE_GATE.tileY);
        const gateSprite = new StaticPropSprite({
            tileX: VILLAGE_GATE.tileX,
            tileY: VILLAGE_GATE.tileY,
            id: VILLAGE_GATE.id,
            bounds: VILLAGE_GATE_BOUNDS,
            // The gatehouse runs 9 tiles along +tileX, so its ends sit ~140 px
            // of world Y apart: one sortY put trees behind its east half in
            // front of it. Slices sort against the wall line itself (slope
            // TILE_HEIGHT / TILE_WIDTH along +tileX): whatever stands north of
            // it paints first, whatever stands south of it paints after.
            occlusionColumns: lineOcclusionColumns({
                left: VILLAGE_GATE_BOUNDS.left,
                right: VILLAGE_GATE_BOUNDS.right,
                width: VILLAGE_GATE_OCCLUSION_COLUMN_PX,
                originY: gateOrigin.y,
                slope: TILE_HEIGHT / TILE_WIDTH,
            }),
            materialClass: 'stone',
            drawFn: (ctx, x, y) => this._drawVillageGatehouse(ctx, x, y),
            channels: {
                occluder: (ctx, x, y) => this._drawVillageGatehouse(ctx, x, y, 'surface'),
                emissive: (ctx, x, y) => this._drawVillageGatehouse(ctx, x, y, 'emissive'),
            },
        });
        gateSprite.emitterGate = () => (this._wallLanternsLit === true ? 1 : 0);
        this._gateDoorStateSprites = [gateSprite];
        this._lampGlassSprites = [gateSprite];
        sprites.push(gateSprite);
        // The two wall lanterns flanking the arch (VillageWall's bracket
        // lantern), lit with the rest of the village's lamps.
        const gateLanterns = this._villageGateLanternSprites();
        (this._wallLanternSprites ||= []).push(...gateLanterns);
        sprites.push(...gateLanterns);
        sprites.push(...this._buildVillageWallTerminalSprites());
        sprites.push(...this._buildWatchtowerBeaconBuoySprites());
        sprites.push(...DISTRICT_PROPS
            .filter((prop) => prop.layer === 'sorted' && !prop.landmark && !prop.terraceBase)
            .filter((prop) => prop.walkBlock === true || !this.scenery.isBlockedForTallScenery(prop.tileX, prop.tileY, this.sceneryClearTiles, this.bridgeTiles))
            .map((prop) => {
                const entry = this.assets?.getEntry?.(prop.id);
                // 2.9 — precomputed so the per-frame drawFn does no lookup work:
                // land props get a contact shadow, water-surface props none.
                const contactShadow = !this.waterTiles.has(`${Math.floor(prop.tileX)},${Math.floor(prop.tileY)}`);
                const channels = {};
                for (const channel of ['material', 'occluder']) {
                    if (entry?.[channel + 'Sidecar'] === true) {
                        channels[channel] = (ctx, x, y) => this.sprites.drawCompanion(ctx, prop.id, channel, x, y);
                    }
                }
                return new StaticPropSprite({
                    tileX: prop.tileX,
                    tileY: prop.tileY,
                    id: prop.id,
                    bounds: this._assetPropBounds(prop.id),
                    splitForOcclusion: false,
                    materialClass: entry?.materialClass || null,
                    channels,
                    drawFn: (ctx, x, y) => {
                        if (contactShadow) this._drawPropContactShadow(ctx, x, y, prop.id, prop.tileX, prop.tileY);
                        this.sprites.drawSprite(ctx, prop.id, x, y, this._winterPropOpts(prop.id));
                    },
                });
            }));
        // BI-6 — the live reed and cattail clumps (DISTRICT_PROPS layer 'live'):
        // their cache-era placements, kept whole (no tall-scenery filter).
        sprites.push(...buildReedSprites(this));
        // W8.5b / v0.69 E2 — the isle landmarks (the windmill and the Runic Tide-Terrace pillars):
        // walkBlock placements, so they skip the tall-scenery tile filter
        // above, which their own block would trip.
        sprites.push(...(this.isleLandmarks ||= new IsleLandmarks(this)).buildSprites());
        // W6.10 / W8.4b — the calendar's prop dressing: fixed sprites that
        // paint only inside their date window (VillageCalendar), the authored
        // `prop.festival.*` art blitted like any sorted district prop.
        sprites.push(...(this.villageCalendar ||= new VillageCalendar()).buildPropSprites({
            sprites: {
                draw: (ctx, id, x, y, tile) => {
                    this._drawPropContactShadow(ctx, x, y, id, tile.tileX, tile.tileY);
                    this.sprites?.drawSprite(ctx, id, x, y, this._winterPropOpts(id));
                },
                bounds: (id) => this._assetPropBounds(id),
                materialClass: (id) => this.assets?.getEntry?.(id)?.materialClass || null,
            },
        }));
        // 7.1 / W1-D 1.6 / W3-D — rest-seat furniture: authored oak trestle sheets
        // (with night-only candle emissives on the lamp clock), pier kerbs, and earned bench patina.
        this._restSeatBackProps = new Map();
        const restSeatSprites = buildRestSeatPropSprites({
            assets: this.assets,
            lampsLit: () => this.villageLampsLit(),
            patinaForSeat: (seatId) => this._benchPatinaBySeat?.get(seatId) || null,
        });
        for (const propSprite of restSeatSprites) {
            const match = /^rest-seat\.[^.]+\.(.+)\.back$/.exec(propSprite.id || '');
            if (match) this._restSeatBackProps.set(match[1], propSprite);
        }
        sprites.push(...restSeatSprites);
        const fountain = DISTRICT_PROPS.find(prop => prop.id === 'prop.plazaFountain' && prop.district === 'civic');
        if (fountain && this.assets?.has?.('prop.plazaFountainWater')) {
            sprites.push(new FountainWaterSprite(this, fountain));
        }
        // The Tavern's arches and beam, over the drinkers on its floor.
        sprites.push(...buildOpenFrontSprites({ buildingId: 'tavern', building: this.world?.buildings?.get?.('tavern'), assets: this.assets }));
        sprites.push(...buildGuildFrontSprites(this.world?.buildings, () => this.propWinter?.bucket ?? 0));
        return sprites;
    },

    _buildBridgeNearRailSprites() {
        if (!this.bridgeSpans?.length || !this.assets) return [];
        const sprites = [];
        for (const span of this.bridgeSpans) {
            const rail = span.nearRail;
            if (!rail) continue;
            const walk = this._bridgeWalk(span);
            if (span.id === 'central-river-bridge') {
                const parapet = buildCentralBridgeParapetSprite({
                    span,
                    assets: this.assets,
                    propWinter: this.propWinter,
                    bridgeWalk: walk,
                    bridgeLightsLit: (s) => this.bridgeLightsLit?.(s) === true,
                });
                if (parapet) sprites.push(parapet);
                continue;
            }
            const segmentCount = Math.max(1, span.lengthTiles * 2);
            for (let i = 0; i < segmentCount; i++) {
                const t0 = i / segmentCount;
                const t1 = (i + 1) / segmentCount;
                const midT = (t0 + t1) / 2;
                const quad = this._bridgeNearRailQuad(span, t0, t1);
                const propWorld = this._bridgePoint(span, midT, span.halfWidth, 0);
                const propTile = worldToTile(propWorld.x, propWorld.y);
                const localQuad = quad.map((point) => ({
                    x: point.x - propWorld.x,
                    y: point.y - propWorld.y,
                }));
                const xs = localQuad.map((point) => point.x);
                const ys = localQuad.map((point) => point.y);
                const slice = new StaticPropSprite({
                    tileX: propTile.tileX,
                    tileY: propTile.tileY,
                    id: `bridge.rail.${span.id}.${i}`,
                    bounds: {
                        left: Math.floor(Math.min(...xs)),
                        right: Math.ceil(Math.max(...xs)),
                        top: Math.floor(Math.min(...ys)),
                        bottom: Math.ceil(Math.max(...ys)),
                        splitY: 0,
                    },
                    splitForOcclusion: false,
                    sortY: propWorld.y,
                    drawFn: (ctx) => {
                        const clipQuad = this._bridgeNearRailQuad(span, t0, t1);
                        const placement = this._bridgeSpritePlacement(span);
                        if (!placement) return;
                        ctx.save();
                        ctx.beginPath();
                        ctx.moveTo(clipQuad[0].x, clipQuad[0].y);
                        for (let q = 1; q < clipQuad.length; q++) {
                            ctx.lineTo(clipQuad[q].x, clipQuad[q].y);
                        }
                        ctx.closePath();
                        ctx.clip();
                        ctx.drawImage(
                            placement.img,
                            placement.x,
                            placement.y,
                            placement.dims.w,
                            placement.dims.h
                        );
                        ctx.restore();
                    },
                });
                // Past the deck's camera-side end a body stands in front of
                // what the band repaints: DrawablePass (`bridgeDeckSortY`)
                // sorts a body on that walk after the last slice.
                slice.bridgeWalk = walk;
                sprites.push(slice);
            }
        }
        return sprites;
    },

    // Where a body on the bridge stands in front of the near-rail slices, in
    // tile space: the deck's walk column (the walkable centre line, lanes
    // included) from the landing tile before the deck to the landing tile
    // after it. Without a measured deck the band repaints planks and end
    // posts, so that is the whole walk. With one (`deckProfile`) the band
    // holds only the rail, which stands in front of every body on the deck:
    // only a body as near as the deck's camera-side end (`minY`, the ground Y
    // of the walk line at the profile's last stair top; `end` is the span's
    // larger tile coordinate) stands in front of the rail's end, on the
    // stairs and the landing, and the column runs on past them (`to`
    // unbounded), so every body on it keeps its ground order: a depth
    // threshold, not a tile one, never lets a file just past it paint over a
    // nearer file just short of it.
    _bridgeWalk(span) {
        const start = worldToTile(span.start.x, span.start.y);
        const end = worldToTile(span.end.x, span.end.y);
        const eastWest = span.orientation === 'EW';
        const a = eastWest ? start.tileX : start.tileY;
        const b = eastWest ? end.tileX : end.tileY;
        const line = eastWest ? start.tileY : start.tileX;
        const profile = span.deckProfile;
        const stairTop = profile
            ? (eastWest ? span.centerTile.x : span.centerTile.y) + profile[profile.length - 2][0]
            : null;
        // The span overhangs its first and last deck tile by 0.45, so 1.05
        // more reaches the far edge of each landing tile.
        return {
            axis: eastWest ? 'x' : 'y',
            line,
            from: Math.min(a, b) - 1.05,
            to: stairTop == null ? Math.max(a, b) + 1.05 : Infinity,
            halfWidth: 0.5,
            minY: stairTop == null
                ? -Infinity
                : (eastWest ? tileToWorld(stairTop, line) : tileToWorld(line, stairTop)).y,
        };
    },

    _bridgeNearRailQuad(span, t0, t1) {
        const rail = span.nearRail;
        return [
            this._bridgeRailPoint(span, t0, rail.inner, rail.top),
            this._bridgeRailPoint(span, t1, rail.inner, rail.top),
            this._bridgeRailPoint(span, t1, rail.outer, -rail.bottom),
            this._bridgeRailPoint(span, t0, rail.outer, -rail.bottom),
        ];
    },

    // A corner of the near-rail band, `height` px over its base line: the
    // sine arch (`_bridgePoint`), or on a measured span the rail's own lift
    // profile (`nearRail.lift`, [along, px] pairs like `deckProfile`: the
    // rail curves more than the deck it stands on), else the deck profile.
    _bridgeRailPoint(span, t, crossOffset, height) {
        const profile = span.nearRail.lift || span.deckProfile;
        if (!profile) return this._bridgePoint(span, t, crossOffset, height);
        const x = span.start.x + (span.end.x - span.start.x) * t;
        const y = span.start.y + (span.end.y - span.start.y) * t;
        const tile = worldToTile(x, y);
        const along = span.orientation === 'EW' ? tile.tileX - span.centerTile.x : tile.tileY - span.centerTile.y;
        return {
            x: x + span.crossUnit.x * crossOffset,
            y: y + span.crossUnit.y * crossOffset - bridgeProfileAt(profile, along) - height,
        };
    },

    // The two curtain runs (VillageWall), each one cached image with its 2.3
    // surface channel, and the fixtures its layout places as their own small
    // props: the bracket lanterns on some piers and the sentry brazier on one
    // pier's lookout (lit with the village's lamplight, so the runs' caches
    // never repaint for it), and the barrel store at the wall stair's foot.
    _buildVillageWallSprites() {
        const out = [];
        const lanterns = [];
        const braziers = [];
        for (const route of VILLAGE_WALL_ROUTES) {
            for (let i = 0; i < route.points.length - 1; i++) {
                const startTile = route.points[i];
                const endTile = route.points[i + 1];
                const visualEndTile = this._villageWallVisualEndTile(route, startTile, endTile);
                const midTile = {
                    tileX: (startTile.tileX + visualEndTile.tileX) / 2,
                    tileY: (startTile.tileY + visualEndTile.tileY) / 2,
                };
                const start = this._tileToWorld(startTile.tileX, startTile.tileY);
                const end = this._tileToWorld(visualEndTile.tileX, visualEndTile.tileY);
                const mid = this._tileToWorld(midTile.tileX, midTile.tileY);
                const localStart = { x: start.x - mid.x, y: start.y - mid.y };
                const localEnd = { x: end.x - mid.x, y: end.y - mid.y };
                const wallBounds = this._villageWallBounds(localStart, localEnd);
                // The west run meets the gatehouse's west stub at its end, the
                // east run the east stub at its start: open there (no end
                // face, no ink), so the curtain reads as one wall.
                const options = {
                    piers: true,
                    ivy: true,
                    seed: VILLAGE_WALL_SEEDS[route.id] ?? 331 + i,
                    openStart: route.id === 'east' && i === 0,
                    openEnd: route.id === 'west' && i === route.points.length - 2,
                    // The west run rises from the island's west tip at a
                    // corner turret.
                    startTurret: route.id === 'west' && i === 0,
                };
                const sortY = Math.max(start.y, end.y) - 14;
                out.push(new StaticPropSprite({
                    tileX: midTile.tileX,
                    tileY: midTile.tileY,
                    id: `village.wall.${route.id}.${i}`,
                    bounds: wallBounds,
                    splitForOcclusion: false,
                    sortY,
                    materialClass: 'stone',
                    drawFn: (ctx, x, y) => this._drawVillageWallSegment(ctx, x, y, localStart, localEnd, i, options),
                    channels: {
                        occluder: (ctx, x, y) => this._drawVillageWallSegment(ctx, x, y, localStart, localEnd, i, { ...options, channel: 'surface' }),
                    },
                }));
                const fixtures = this._villageWallFixtureSprites(route.id, i, start, end, options, sortY);
                lanterns.push(...fixtures.lanterns);
                braziers.push(...fixtures.braziers);
                out.push(...fixtures.stores);
            }
        }
        this._wallLanternSprites = lanterns;
        this._wallBrazierSprites = braziers;
        out.push(...lanterns, ...braziers);
        return out;
    },

    // The fixtures of one run, from the painter's own layout, each sorted
    // just after its run (they stand in front of or on its stone):
    // - a bracket lantern on each lantern pier, a prop standing on the ground
    //   under its glass;
    // - the sentry brazier (`pier.brazier`) on its pier's lookout crown,
    //   cold by day and burning on the lamps clock (`_wallLanternsLit`),
    //   its flame a `lamps` fixture light (`_villageWallLanternLightSources`);
    // - the barrel store (`prop.barrelStack`) on the verge at the wall foot
    //   beside the stair: outside the curtain, where no walk node reaches
    //   (`_wallMassNodes` closes the row under the wall and the verge holds
    //   none), clear of the lantern feet and the ivy curtains.
    _villageWallFixtureSprites(routeId, index, start, end, { seed, startTurret = false }, wallSortY) {
        const S = WALL_SPEC;
        const x1 = Math.round(start.x);
        const y1 = Math.round(start.y);
        const x2 = Math.round(end.x);
        const y2 = Math.round(end.y);
        const slope = (y2 - y1) / Math.max(1, x2 - x1);
        // The painter's lattice: a point d px before (negative) the base line
        // at height h, in screen column c, lands on row yb(c) - d - h.
        const yb = (c) => y1 + Math.floor((c - x1) * slope + 0.5);
        const layout = wallRunLayout({ x1, x2, seed, piers: true, ivy: true, startTurret });
        const arm = S.lanternArmH;
        const lanterns = [];
        const braziers = [];
        for (const pier of layout.piers) {
            const cu = pier.u0 + Math.floor(S.pier.width / 2);
            if (pier.brazier) braziers.push(this._villageWallBrazierSprite(routeId, index, pier, cu, yb, wallSortY));
            if (!pier.lantern) continue;
            // The arm tip stands `pier.project + lanternReach` in front of
            // the base line under the pier's centre; its foot is the ground
            // there (the lattice row yb(c) - d).
            const d = -(S.pier.project + S.lanternReach);
            const c = cu + d;
            const fx = c;
            const fy = yb(c) - d;
            const tile = worldToTile(fx, fy);
            const sprite = new StaticPropSprite({
                tileX: tile.tileX,
                tileY: tile.tileY,
                id: `village.wallLantern.${routeId}.${index}.${pier.n}`,
                bounds: { left: -5, right: 8, top: -arm - 3, bottom: 2, splitY: 0 },
                sortY: wallSortY + 0.5,
                materialClass: 'metal',
                drawFn: (ctx) => drawWallLantern(ctx, fx, fy - arm, { lit: sprite.lanternLit === true }),
                channels: {
                    emissive: (ctx) => drawWallLantern(ctx, fx, fy - arm, { lit: sprite.lanternLit === true, emissive: true }),
                },
            });
            sprite.lanternFoot = { x: fx, y: fy, height: arm - 7 };
            lanterns.push(sprite);
        }
        const store = this._villageWallStoreSprite(routeId, index, layout, x1, x2, yb, wallSortY);
        return { lanterns, braziers, stores: store ? [store] : [] };
    },

    // The sentry brazier: the tripod's front foot one row behind the front
    // lip of the lookout crown's top face (h walk + merlonH + 3; the splayed
    // back feet then land on its 4 rows), the cold sheet by day and the lit
    // one while the lamps burn; its emissive channel is the lit sheet's
    // flame sidecar. The light's ground foot is the verge in front of the
    // pier, straight under the flame, so its pool and the courses it warms
    // fall on the face the camera sees.
    _villageWallBrazierSprite(routeId, index, pier, cu, yb, wallSortY) {
        const S = WALL_SPEC;
        const crownTop = S.walk + S.merlonH + 3;
        const depth = 1;
        const fx = cu + depth;
        const standY = yb(fx) - depth - crownTop;
        const fy = yb(fx) + S.pier.project + 1;
        const tile = worldToTile(fx, fy);
        let sprite = null;
        const flame = (ctx) => {
            if (sprite.lanternLit !== true) return;
            const glow = this.assets?.getCompanion?.(WALL_BRAZIER.litId, 'emissive') || null;
            // Repaint once more when the sidecar lands after a lit bake.
            sprite.flamePending = !glow;
            if (!glow) return;
            const [ax, ay] = this.assets.getAnchor(WALL_BRAZIER.litId);
            ctx.drawImage(glow, fx - ax, standY - ay);
        };
        sprite = new StaticPropSprite({
            tileX: tile.tileX,
            tileY: tile.tileY,
            id: `village.wallBrazier.${routeId}.${index}.${pier.n}`,
            bounds: { left: -17, right: 17, top: standY - fy - 30, bottom: 2, splitY: 0 },
            sortY: wallSortY + 0.5,
            materialClass: 'metal',
            drawFn: (ctx) => this.sprites?.drawSprite(ctx, sprite.lanternLit === true ? WALL_BRAZIER.litId : WALL_BRAZIER.id, fx, standY),
            channels: { emissive: flame },
        });
        sprite.lanternFoot = { x: fx, y: fy, height: fy - (standY - WALL_BRAZIER.flame) };
        sprite.flamePending = false;
        return sprite;
    },

    // The barrel store at the wall foot: a `prop.barrelStack` on the verge
    // just left of the stair's foot (else right of its pier), its back
    // clear of the plinth, its top clear of the ivy curtains and 32 px from
    // any lantern's foot. A run with no stair, or no clear place, has none.
    _villageWallStoreSprite(routeId, index, layout, x1, x2, yb, wallSortY) {
        const S = WALL_SPEC;
        const id = 'prop.barrelStack';
        const stair = layout.piers.find((pier) => pier.stair);
        if (!stair || !this.assets?.getDims?.(id)) return null;
        const half = 16;
        const s0 = stair.u0 - WALL_STAIR.steps * WALL_STAIR.run;
        const clear = (u) => u - half > x1 + 30 && u + half < x2 - 30
            && layout.piers.every((pier) => !pier.lantern || Math.abs(pier.u0 + S.pier.width / 2 - u) > 32 + half)
            && layout.piers.every((pier) => pier.u1 + 2 < u - half || pier.u0 - 2 > u + half)
            && layout.ivySprites.every((slot) => slot.u1 + 2 < u - half || slot.u0 - 2 > u + half);
        const u = [s0 - half - 4, s0 - half - 20, stair.u1 + half + 6, stair.u1 + half + 22].find(clear);
        if (u === undefined) return null;
        // Foot 9 rows before the base line: the group's back (4 rows behind
        // its anchor) stands in front of the plinth's 2-px batter.
        const d = -9;
        const fx = u + d;
        const fy = yb(fx) - d;
        const tile = worldToTile(fx, fy);
        return new StaticPropSprite({
            tileX: tile.tileX,
            tileY: tile.tileY,
            id: `village.wallStore.${routeId}.${index}`,
            bounds: this._assetPropBounds(id),
            splitForOcclusion: false,
            sortY: wallSortY + 0.5,
            materialClass: 'timber',
            drawFn: (ctx) => {
                this._drawPropContactShadow(ctx, fx, fy, id, tile.tileX, tile.tileY);
                this.sprites?.drawSprite(ctx, id, fx, fy, this._winterPropOpts(id));
            },
        });
    },

    _villageWallVisualEndTile(route, startTile, endTile) {
        if (route?.id !== 'east') return endTile;
        const towerTile = this._villageWallSeaTowerTile(endTile, startTile);
        const dx = Number(endTile.tileX) - Number(startTile.tileX);
        const dy = Number(endTile.tileY) - Number(startTile.tileY);
        const length = Math.max(0.1, Math.hypot(dx, dy));
        const ux = dx / length;
        const uy = dy / length;
        return {
            tileX: towerTile.tileX - ux * 0.42,
            tileY: towerTile.tileY - uy * 0.42,
        };
    },

    // Decorative beacon buoys flanking the Pharos Lighthouse on the sea-line.
    // Authored tile positions live in WATCHTOWER_BEACON_BUOY_TILES
    // (config-near-call-site by design); they're picked to land on open water
    // away from the harbor anchorages declared in HarborTraffic.js.
    _buildWatchtowerBeaconBuoySprites() {
        const id = 'prop.harborBeaconBuoy';
        if (!this.assets?.has?.(id) || !this.sprites) return [];
        const out = [];
        for (const buoy of WATCHTOWER_BEACON_BUOY_TILES) {
            out.push(new StaticPropSprite({
                tileX: buoy.tileX,
                tileY: buoy.tileY,
                id,
                bounds: this._assetPropBounds(id, 0.58),
                splitForOcclusion: false,
                drawFn: (ctx, x, y) => this.sprites.drawSprite(ctx, id, x, y),
            }));
        }
        return out;
    },

    _buildVillageWallTerminalSprites() {
        if (!this.assets?.has?.(VILLAGE_WALL_SEA_TOWER_SPRITE_ID)) return [];
        const route = VILLAGE_WALL_ROUTES.find((candidate) => candidate.id === 'east');
        if (!route || route.points.length < 2) return [];
        const endTile = route.points[route.points.length - 1];
        const prevTile = route.points[route.points.length - 2];
        const towerTile = this._villageWallSeaTowerTile(endTile, prevTile);
        const world = this._tileToWorld(towerTile.tileX, towerTile.tileY);
        const id = VILLAGE_WALL_SEA_TOWER_SPRITE_ID;
        // One whole sprite at every zoom, sorted after the east run: the run
        // ends inside its drum (_villageWallVisualEndTile) and sorts at that
        // end's world Y - 14, about the tower's foot - 21. A split back half
        // would sort at the foot - 60, before the run, and the curtain's
        // parapet would paint over the upper drum (the slow prop path below
        // FAST_PROP_MIN_ZOOM, and any zoom with a villager near). No villager
        // stands between the two: the drum and the wall are masonry
        // (inVillageMasonry) and the sea lies beyond. The bounds' 0.66 split
        // only places the name-tag clamp's front band.
        const tower = new StaticPropSprite({
            tileX: towerTile.tileX,
            tileY: towerTile.tileY,
            id,
            bounds: this._assetPropBounds(id, 0.66),
            splitForOcclusion: false,
            sortY: world.y - 8,
            materialClass: 'stone',
            drawFn: (ctx, x, y) => this.sprites.drawSprite(ctx, id, x, y, this._winterPropOpts(id)),
            // The baked 2.3 surface channel, and the lamp room's glass while
            // the village's lamps are lit (a fixture: never a work light).
            channels: {
                occluder: (ctx, x, y) => this.sprites.drawCompanion(ctx, id, 'occluder', x, y),
                emissive: (ctx, x, y) => { if (tower.lanternLit === true) this.sprites.drawCompanion(ctx, id, 'emissive', x, y); },
            },
        });
        tower.emitterGate = () => (tower.lanternLit === true ? 1 : 0);
        (this._lampGlassSprites ||= []).push(tower);
        return [tower];
    },

    _villageWallSeaTowerTile(endTile, prevTile) {
        const dx = Number(endTile.tileX) - Number(prevTile.tileX);
        const dy = Number(endTile.tileY) - Number(prevTile.tileY);
        const length = Math.max(0.1, Math.hypot(dx, dy));
        const ux = dx / length;
        const uy = dy / length;
        for (const offset of [0.25, 0.55, 0.85, 1.15, 1.45]) {
            const candidate = {
                tileX: endTile.tileX - ux * offset,
                tileY: endTile.tileY - uy * offset,
            };
            const key = `${Math.round(candidate.tileX)},${Math.round(candidate.tileY)}`;
            if (!this.waterTiles?.has?.(key)) return candidate;
        }
        return {
            tileX: endTile.tileX - ux * 1.45,
            tileY: endTile.tileY - uy * 1.45,
        };
    },

    _villageWallBounds(start, end) {
        return {
            left: Math.min(start.x, end.x) - 72,
            right: Math.max(start.x, end.x) + 72,
            top: Math.min(start.y, end.y) - 126,
            bottom: Math.max(start.y, end.y) + 42,
            splitY: Math.min(start.y, end.y) - 42,
        };
    },

    _assetPropBounds(id, splitRatio = 0.58) {
        const dims = this.assets?.getDims?.(id);
        if (!dims) return { left: -32, right: 32, top: -64, bottom: 12, splitY: -18 };
        const [ax, ay] = this.assets?.getAnchor?.(id) || [Math.round(dims.w / 2), dims.h];
        return {
            left: -ax,
            right: dims.w - ax,
            top: -ay,
            bottom: dims.h - ay,
            splitY: -ay + Math.round(dims.h * splitRatio),
        };
    },

    // The gatehouse (prop.villageGate, baked at scale 1 from
    // VILLAGE_GATE_GEOMETRY by scripts/sprites/bake-village-gate.mjs): the
    // curtain's two stubs, the door leaves, then the towers and the arch
    // block over them. `channel` paints the same composite's 2.3 surface
    // channel ('surface') or its glass ('emissive': the towers' guard lamps,
    // only while the village's lamps are lit; a fixture, never a work light).
    _drawVillageGatehouse(ctx, originX, originY, channel = null) {
        const id = VILLAGE_GATE.id;
        if (channel === 'emissive') {
            if (this._wallLanternsLit === true) this.sprites?.drawCompanion(ctx, id, 'emissive', originX, originY);
            return;
        }
        const [west, east] = VILLAGE_GATE_GEOMETRY.towerX;
        const halfWidth = VILLAGE_GATE.widthTiles / 2;
        const center = this._tileToWorld(VILLAGE_GATE.tileX, VILLAGE_GATE.tileY);
        const localPoint = (dx) => {
            const p = this._tileToWorld(VILLAGE_GATE.tileX + dx, VILLAGE_GATE.tileY);
            return { x: p.x - center.x, y: p.y - center.y };
        };
        const surface = channel === 'surface';
        const pass = surface ? { channel: 'surface' } : {};
        // Each stub leaves open the end where it meets its curtain run (the
        // run's own gate-side end is open too), so the courses run on.
        this._drawVillageWallSegment(ctx, originX, originY, localPoint(-halfWidth), localPoint(west - VILLAGE_GATE_STUB_INSET), 0, { ...pass, openStart: true });
        this._drawVillageWallSegment(ctx, originX, originY, localPoint(east + VILLAGE_GATE_STUB_INSET), localPoint(halfWidth), 1, { ...pass, openEnd: true });
        this._drawVillageGateDoors(ctx, originX, originY, surface);
        if (surface) this.sprites?.drawCompanion(ctx, id, 'occluder', originX, originY);
        else this.sprites?.drawSprite(ctx, id, originX, originY, this._winterPropOpts(id));
    },

    // The door leaves under the arch (prop.villageGateDoors): frame 1 while
    // the doors stand open for a villager passing (_updateGateDoorState),
    // frame 0 shut. `surface` paints their 2.3 surface channel.
    _drawVillageGateDoors(ctx, originX, originY, surface = false) {
        const id = VILLAGE_GATE_DOORS_SPRITE_ID;
        const image = surface ? this.assets?.getCompanion?.(id, 'occluder') : this.assets?.get?.(id);
        if (!image) return;
        const frameW = Math.floor(image.width / 2);
        const [ax, ay] = this.assets.getAnchor(id);
        ctx.drawImage(image, this.gateDoorsOpen ? frameW : 0, 0, frameW, image.height,
            Math.round(originX - ax), Math.round(originY - ay), frameW, image.height);
    },

    // The gate's two bracket lanterns on the arch block's face, either side
    // of the arch (VILLAGE_GATE_GEOMETRY.lanternX): VillageWall's lantern,
    // each a prop standing on the ground under its arm tip, the arm reaching
    // back up-right into the face.
    _villageGateLanternSprites() {
        const G = VILLAGE_GATE_GEOMETRY;
        const arm = WALL_SPEC.lanternArmH;
        const reach = WALL_SPEC.lanternReach;
        return G.lanternX.map((dx, k) => {
            const base = this._tileToWorld(VILLAGE_GATE.tileX + dx, VILLAGE_GATE.tileY + G.blockHalfDepth);
            const fx = Math.round(base.x) - reach;
            const fy = Math.round(base.y) + Math.floor(reach / 2);
            const tile = worldToTile(fx, fy);
            const sprite = new StaticPropSprite({
                tileX: tile.tileX,
                tileY: tile.tileY,
                id: `village.gateLantern.${k}`,
                bounds: { left: -5, right: 8, top: -arm - 3, bottom: 2, splitY: 0 },
                materialClass: 'metal',
                drawFn: (ctx) => drawWallLantern(ctx, fx, fy - arm, { lit: sprite.lanternLit === true }),
                channels: {
                    emissive: (ctx) => drawWallLantern(ctx, fx, fy - arm, { lit: sprite.lanternLit === true, emissive: true }),
                },
            });
            sprite.lanternFoot = { x: fx, y: fy, height: arm - 7 };
            return sprite;
        });
    },

    // One run of the stone curtain (VillageWall.paintWallRun) between two
    // local points of a prop drawn at (originX, originY). The gatehouse
    // stubs call it bare; the full runs pass `{ piers, ivy, seed }`, and an
    // ivy run hangs the `prop.wallIvyCurtain` sheet at its layout's slots.
    // The paint is memoized per run, snow bucket and ivy sheet, so the
    // albedo cache and the surface channel (`channel: 'surface'`) share one
    // rasterization.
    _drawVillageWallSegment(ctx, originX, originY, start, end, phase = 0, options = {}) {
        const out = this._villageWallPaint(originX + start.x, originY + start.y, originX + end.x, originY + end.y, phase, options);
        if (!out) return null;
        ctx.drawImage(options.channel === 'surface' ? out.surface : out.albedo, out.left, out.top);
        return out;
    },

    _villageWallPaint(ax, ay, bx, by, phase = 0, { piers = false, ivy = false, seed = null, endFace = true, openStart = false, openEnd = false, startTurret = false } = {}) {
        const snowBucket = this.propWinter?.bucket || 0;
        const x1 = Math.round(ax);
        const y1 = Math.round(ay);
        const x2 = Math.round(bx);
        const y2 = Math.round(by);
        const runSeed = seed ?? (phase + 1) * 977;
        const baseIvy = ivy ? this.assets?.get?.(WALL_IVY_SPRITE.id) || null : null;
        // The ivy's seasonal turn (PropWinter AUTUMN_PROPS: crimson in autumn).
        const seasonalIvy = baseIvy ? this.propWinter?.image?.(WALL_IVY_SPRITE.id) || null : null;
        const ivyImage = seasonalIvy || baseIvy;
        // Phase 2-B — the NB3 ashlar face grain; until it loads the run
        // paints procedural faces and re-keys once it arrives.
        const ashlarGrainImage = this.assets?.get?.(ASHLAR_GRAIN_SPRITE_ID) || null;
        const key = `${x1},${y1},${x2},${y2}|${runSeed}|${piers ? 1 : 0}${ivy ? 1 : 0}${endFace ? 1 : 0}${openStart ? 1 : 0}${openEnd ? 1 : 0}${startTurret ? 1 : 0}|${snowBucket}|${ivyImage ? 1 : 0}${seasonalIvy ? `:${this.propWinter?.key ?? ''}` : ''}${ashlarGrainImage ? 1 : 0}`;
        const cache = this._wallPaintCache || (this._wallPaintCache = new Map());
        if (cache.has(key)) return cache.get(key);
        if (cache.size > 24) {
            for (const entry of cache.values()) {
                releaseCanvasBackingStore(entry?.albedo);
                releaseCanvasBackingStore(entry?.surface);
            }
            cache.clear();
        }
        const out = paintWallRun({ x1, y1, x2, y2, seed: runSeed, piers, ivy, endFace, snowBucket, openStart, openEnd, startTurret, ivyImage, ashlarGrainImage });
        cache.set(key, out);
        return out;
    },

    _terrainCacheBounds() {
        if (this.terrainCacheBounds) return this.terrainCacheBounds;
        const points = this._worldDiamondPoints();
        const minX = Math.floor(Math.min(...points.map(p => p.x)) - TERRAIN_CACHE_MARGIN);
        const maxX = Math.ceil(Math.max(...points.map(p => p.x)) + TERRAIN_CACHE_MARGIN);
        const minY = Math.floor(Math.min(...points.map(p => p.y)) - TERRAIN_CACHE_MARGIN);
        const maxY = Math.ceil(Math.max(...points.map(p => p.y)) + TERRAIN_CACHE_MARGIN);
        this.terrainCacheBounds = {
            x: minX,
            y: minY,
            w: maxX - minX,
            h: maxY - minY,
        };
        return this.terrainCacheBounds;
    },

    _getTerrainCacheMeta(bounds = this._terrainCacheBounds()) {
        if (this.terrainCacheMeta?.bounds === bounds) return this.terrainCacheMeta;
        const chunksX = Math.ceil(MAP_SIZE / TERRAIN_CACHE_CHUNK_SIZE);
        const chunksY = Math.ceil(MAP_SIZE / TERRAIN_CACHE_CHUNK_SIZE);
        const chunks = [];
        for (let chunkY = 0; chunkY < chunksY; chunkY++) {
            for (let chunkX = 0; chunkX < chunksX; chunkX++) {
                const tileX = chunkX * TERRAIN_CACHE_CHUNK_SIZE;
                const tileY = chunkY * TERRAIN_CACHE_CHUNK_SIZE;
                chunks.push({
                    key: `${chunkX},${chunkY}`,
                    chunkX,
                    chunkY,
                    tileX,
                    tileY,
                    tileWidth: Math.min(TERRAIN_CACHE_CHUNK_SIZE, MAP_SIZE - tileX),
                    tileHeight: Math.min(TERRAIN_CACHE_CHUNK_SIZE, MAP_SIZE - tileY),
                });
            }
        }
        const singleSurfacePixels = Math.max(1, Math.round(bounds.w)) * Math.max(1, Math.round(bounds.h));
        this.terrainCacheMeta = {
            bounds,
            mapSize: MAP_SIZE,
            strategy: singleSurfacePixels <= TERRAIN_CACHE_MAX_SINGLE_SURFACE_PIXELS
                ? 'single-surface'
                : 'uncached-over-budget',
            chunkSize: TERRAIN_CACHE_CHUNK_SIZE,
            chunksX,
            chunksY,
            chunkCount: chunks.length,
            chunks,
            singleSurfacePixels,
            maxSingleSurfacePixels: TERRAIN_CACHE_MAX_SINGLE_SURFACE_PIXELS,
            singleSurfaceWithinBudget: singleSurfacePixels <= TERRAIN_CACHE_MAX_SINGLE_SURFACE_PIXELS,
        };
        return this.terrainCacheMeta;
    },

    _emitTerrainCacheLimitWarning(meta) {
        const key = `${meta.mapSize}:${meta.singleSurfacePixels}`;
        if (this._terrainCacheLimitWarningKey === key) return;
        this._terrainCacheLimitWarningKey = key;
        console.warn(
            `[IsometricRenderer] terrain cache ${meta.singleSurfacePixels}px exceeds ${meta.maxSingleSurfacePixels}px; ` +
            `using uncached static terrain until chunked caches are implemented.`
        );
    },

    getTerrainCacheDiagnostics() {
        const meta = this._getTerrainCacheMeta();
        return {
            strategy: meta.strategy,
            mapSize: meta.mapSize,
            chunkSize: meta.chunkSize,
            chunksX: meta.chunksX,
            chunksY: meta.chunksY,
            chunkCount: meta.chunkCount,
            singleSurfacePixels: meta.singleSurfacePixels,
            maxSingleSurfacePixels: meta.maxSingleSurfacePixels,
            singleSurfaceWithinBudget: meta.singleSurfaceWithinBudget,
            retainedPixels: canvasPixelCount(this.terrainCache),
            artifact: { ...this._terrainArtifactStats, pendingWritePixels: canvasPixelCount(this._terrainArtifactWrite?.canvas),
                readyPixels: canvasPixelCount(this._terrainArtifactRead?.ready?.canvas) },
        };
    },

    // Structures that sit on the baked ground and water: dock/causeway decks
    // and plank crossings. Land and water surfaces themselves come from the
    // GroundBake and CoastBake passes.
    _drawTerrainOverlayTiles(ctx) {
        const tiles = [];
        for (const [key, bInfo] of this.bridgeTiles || []) {
            const tile = this._parseTileKey(key);
            if (tile) tiles.push({ ...tile, bInfo });
        }
        // Row-major, as the per-tile loop drew them, so decks overlap alike.
        tiles.sort((a, b) => a.tileY - b.tileY || a.tileX - b.tileX);
        let farmBridgeDrawn = false;
        for (const { tileX, tileY, bInfo } of tiles) {
            const screenX = (tileX - tileY) * TILE_WIDTH / 2;
            const screenY = (tileX + tileY) * TILE_HEIGHT / 2;
            if (bInfo?.kind === 'dock') {
                if (bInfo.style === 'causeway') {
                    const seed = this.terrainSeed[tileY * MAP_SIZE + tileX] || 0;
                    this._drawHarborCausewayTile(ctx, screenX, screenY, bInfo.orientation || 'EW', seed);
                } else {
                    const orientation = (bInfo.orientation || 'EW').toLowerCase();
                    if (this.sprites) this.sprites.drawSprite(ctx, `dock.${orientation}`, screenX, screenY);
                }
            } else if (bInfo?.kind === 'plank') {
                // W1-C 1.5 — north-farm-bridge renders once as the cohesive
                // inked farm footbridge (`bridge.landmark.farm.ew`, mirrored
                // horizontally onto integer texels for its NS span) when the
                // asset is present; falls back to per-tile mirrored `bridge.ew`.
                if (bInfo.bridgeId === 'north-farm-bridge' && this.assets?.has?.('bridge.landmark.farm.ew')) {
                    if (!farmBridgeDrawn) {
                        farmBridgeDrawn = true;
                        const spanCenter = tileToWorld(3, 7.5);
                        this._drawMirroredPlankSprite(ctx, 'bridge.landmark.farm.ew', spanCenter.x, spanCenter.y, true);
                    }
                    continue;
                }
                // 2.8 — single-file plank crossings use the per-tile
                // bridge.${orientation} asset (the pond plank's bridge.ew),
                // mirroring the dock tile path. An NS plank mirrors bridge.ew
                // horizontally onto integer texels when no bridge.ns exists.
                const orientation = (bInfo.orientation || 'EW').toLowerCase();
                if (this.sprites) {
                    const spriteId = `bridge.${orientation}`;
                    if (this.assets?.has?.(spriteId)) {
                        this.sprites.drawSprite(ctx, spriteId, screenX, screenY);
                    } else if (orientation === 'ns' && this.assets?.has?.('bridge.ew')) {
                        this._drawMirroredPlankSprite(ctx, 'bridge.ew', screenX, screenY);
                    }
                }
            }
        }
    },

    _mirroredPlankPlacement(id, wx, wy, useWinter) {
        const img = (useWinter ? this.propWinter?.image?.(id) : null) || this.assets?.get?.(id);
        if (!img) return null;
        const dims = this.assets.getDims(id) || { w: img.width, h: img.height };
        const [ax, ay] = this.assets.getAnchor(id);
        return { id, img, dims, x: Math.round(wx) - Math.round(ax), y: Math.round(wy - ay) };
    },

    _drawMirroredPlankSprite(ctx, id, wx, wy, useWinter = false) {
        const placement = this._mirroredPlankPlacement(id, wx, wy, useWinter);
        if (!placement) return;
        const tx = Math.round(wx);
        ctx.save();
        SpriteRenderer.disableSmoothing(ctx);
        ctx.translate(tx, 0);
        ctx.scale(-1, 1);
        ctx.drawImage(placement.img, tx - placement.x - placement.dims.w, placement.y);
        ctx.restore();
    },

    _litFarmBridgePlacement() {
        const id = 'bridge.landmark.farm.ew';
        if (this.bridgeTiles?.get?.('3,7')?.bridgeId !== 'north-farm-bridge' || !this.assets?.has?.(id)
            || !this.bridgeLightsLit({ start: tileToWorld(3, 5), end: tileToWorld(3, 10) })) return null;
        const mid = tileToWorld(3, 7.5);
        return this._mirroredPlankPlacement(id, mid.x, mid.y, true);
    },

    _drawHarborCausewayTile(ctx, screenX, screenY, orientation = 'EW', seed = 0) {
        const { timber, ashlar, tideline } = ART_RAMPS;
        const x = Math.round(screenX), y = Math.round(screenY) - 2;
        const half = TILE_WIDTH / 2;
        ctx.save();
        // A wet lower course and a one-pixel ink edge below the planks.
        for (let j = -TILE_HEIGHT / 2; j < TILE_HEIGHT / 2; j++) {
            const reach = half - Math.abs(2 * j + 1);
            ctx.fillStyle = tideline[0];
            ctx.fillRect(x - reach, y + j + 3, 2 * reach, 1);
            ctx.fillStyle = ashlar[1];
            ctx.fillRect(x - reach, y + j, 2 * reach, 1);
            for (let i = 2 - reach; i < reach - 2; i++) {
                const along = (orientation === 'NS' ? -i : i) + 2 * j;
                const board = (along + 32) >> 3;
                const shade = (board + Math.floor(seed * 7)) % 3 === 0 ? 1 : 2;
                ctx.fillStyle = timber[(along & 7) < 2 ? 0 : (along & 7) === 2 ? 3 : shade];
                ctx.fillRect(x + i, y + j, 1, 1);
            }
        }
        for (const side of [-1, 1]) {
            const post = x + side * (half - 5);
            ctx.fillStyle = ashlar[1];
            ctx.fillRect(post - 2, y - 14, 5, 16);
            ctx.fillStyle = timber[2];
            ctx.fillRect(post - 1, y - 13, 3, 13);
            ctx.fillStyle = timber[3];
            ctx.fillRect(post - 1, y - 13, 3, 2);
        }
        ctx.restore();
    },

    _buildBridgeSpans() {
        if (!this.bridgeTiles?.size) return [];

        const spans = [];
        const visited = new Set();
        const directions = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        const isBridgeDeck = (key, bridgeInfo) => {
            const info = this.bridgeTiles.get(key);
            return info?.kind === 'landmark'
                && info.orientation === bridgeInfo.orientation
                && (info.bridgeId || null) === (bridgeInfo.bridgeId || null);
        };

        for (const [key, info] of this.bridgeTiles.entries()) {
            if (visited.has(key) || info?.kind !== 'landmark') continue;

            const orientation = info?.orientation || 'EW';
            const queue = [key];
            const tiles = [];
            visited.add(key);

            while (queue.length) {
                const current = queue.shift();
                const comma = current.indexOf(',');
                const x = Number(current.slice(0, comma));
                const y = Number(current.slice(comma + 1));
                tiles.push({ x, y });

                for (const [dx, dy] of directions) {
                    const next = `${x + dx},${y + dy}`;
                    if (visited.has(next) || !isBridgeDeck(next, info)) continue;
                    visited.add(next);
                    queue.push(next);
                }
            }

            if (tiles.length) {
                spans.push(this._bridgeSpanFromTiles(tiles, orientation, info));
            }
        }

        return spans.sort((a, b) => a.depth - b.depth);
    },

    _bridgeSpanFromTiles(tiles, orientation, info = {}) {
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;

        for (const tile of tiles) {
            minX = Math.min(minX, tile.x);
            maxX = Math.max(maxX, tile.x);
            minY = Math.min(minY, tile.y);
            maxY = Math.max(maxY, tile.y);
        }

        const isEastWest = orientation === 'EW';
        const centerX = (minX + maxX) / 2;
        const centerY = (minY + maxY) / 2;
        const startTile = isEastWest
            ? { x: minX - 0.45, y: centerY }
            : { x: centerX, y: minY - 0.45 };
        const endTile = isEastWest
            ? { x: maxX + 0.45, y: centerY }
            : { x: centerX, y: maxY + 0.45 };
        const axisVector = isEastWest
            ? { x: TILE_WIDTH / 2, y: TILE_HEIGHT / 2 }
            : { x: -TILE_WIDTH / 2, y: TILE_HEIGHT / 2 };
        const crossVector = isEastWest
            ? { x: -TILE_WIDTH / 2, y: TILE_HEIGHT / 2 }
            : { x: TILE_WIDTH / 2, y: TILE_HEIGHT / 2 };
        const crossLength = Math.hypot(crossVector.x, crossVector.y) || 1;
        const axisLength = Math.hypot(axisVector.x, axisVector.y) || 1;
        const lengthTiles = isEastWest ? maxX - minX + 1 : maxY - minY + 1;
        const crossTiles = isEastWest ? maxY - minY + 1 : maxX - minX + 1;

        return {
            id: info.bridgeId || null,
            style: info.style || 'civic',
            orientation,
            start: this._tileToScreen(startTile.x, startTile.y),
            end: this._tileToScreen(endTile.x, endTile.y),
            axisUnit: { x: axisVector.x / axisLength, y: axisVector.y / axisLength },
            crossUnit: { x: crossVector.x / crossLength, y: crossVector.y / crossLength },
            halfWidth: Math.max(34, Math.min(54, 24 + crossTiles * 8)),
            deckRise: info.deckRise || 0,
            deckProfile: info.deckProfile || null,
            nearRail: info.nearRail || null,
            laneOffsetPx: info.laneOffsetPx ?? null,
            treeExclusion: info.treeExclusion !== false,
            underDeckShadow: info.underDeckShadow !== false,
            centerTile: { x: centerX, y: centerY },
            lengthTiles,
            depth: (centerX + centerY) * TILE_HEIGHT / 2,
        };
    },

    _tileToScreen(tileX, tileY) {
        return tileToWorld(tileX, tileY);
    },

    _drawLandmarkBridgeSpans(ctx) {
        if (!this.bridgeSpans?.length) return;

        ctx.save();
        SpriteRenderer.disableSmoothing(ctx);
        for (const span of this.bridgeSpans) {
            this._drawLandmarkBridgeSpan(ctx, span);
        }
        ctx.restore();
    },

    _bridgePoint(span, t, crossOffset = 0, verticalLift = 0, drop = 0) {
        const arch = Math.sin(Math.PI * t);
        const x = span.start.x + (span.end.x - span.start.x) * t + span.crossUnit.x * crossOffset;
        const y = span.start.y + (span.end.y - span.start.y) * t + span.crossUnit.y * crossOffset - arch * span.deckRise - verticalLift + drop;
        return { x, y };
    },

    getBridgeLift(tileX, tileY) {
        if (!this.bridgeSpans?.length) return 0;
        const x = (tileX - tileY) * TILE_WIDTH / 2, y = (tileX + tileY) * TILE_HEIGHT / 2;
        for (const span of this.bridgeSpans) {
            if (span.deckProfile) {
                const lift = this._bridgeProfileLift(span, tileX, tileY);
                if (lift > 0) return lift;
                continue;
            }
            const dx = x - span.start.x;
            const dy = y - span.start.y;
            const axisLength = Math.hypot(span.end.x - span.start.x, span.end.y - span.start.y) || 1;
            const along = dx * span.axisUnit.x + dy * span.axisUnit.y;
            const cross = dx * span.crossUnit.x + dy * span.crossUnit.y;
            if (along < 0 || along > axisLength || Math.abs(cross) > span.halfWidth) continue;
            return Math.sin(Math.PI * along / axisLength) * span.deckRise;
        }
        return 0;
    },

    // A span's art-measured deck (`deckProfile`, scenery.js BRIDGE_HINTS):
    // [along, lift] pairs, `along` in tiles from the span's centre along its
    // axis (+ toward the larger tile coordinate), `lift` in px, linear between
    // points and 0 past the first and last, so the stairs ramp the feet
    // onto the planks. The lift holds across the walk column (half a tile
    // either side of the centre line) and fades to 0 a tile out, so a body
    // turning off the stairs onto the bank steps down rather than drops.
    _bridgeProfileLift(span, tileX, tileY) {
        const eastWest = span.orientation === 'EW';
        const across = Math.abs(eastWest ? tileY - span.centerTile.y : tileX - span.centerTile.x);
        if (across >= 1) return 0;
        const lift = bridgeProfileAt(span.deckProfile, eastWest ? tileX - span.centerTile.x : tileY - span.centerTile.y);
        return across <= 0.5 ? lift : lift * (1 - across) * 2;
    },

    // The busiest walk keeps a clear verge: no trunk within
    // AVENUE_TREE_CLEARANCE tiles of a busy-walk tile (the authored avenue
    // network; a paved lane keeps its trees).
    _nearMainAvenue(tileX, tileY) {
        const reach = AVENUE_TREE_CLEARANCE;
        for (let y = Math.floor(tileY - reach); y <= Math.floor(tileY + reach); y++) {
            for (let x = Math.floor(tileX - reach); x <= Math.floor(tileX + reach); x++) {
                if (!this.busyWalkTiles?.has(`${x},${y}`)) continue;
                const dx = tileX - Math.max(x, Math.min(tileX, x + 1));
                const dy = tileY - Math.max(y, Math.min(tileY, y + 1));
                if (dx * dx + dy * dy < reach * reach) return true;
            }
        }
        return false;
    },

    _isInBridgeTreeExclusion(tileX, tileY) {
        if (!this.bridgeSpans?.length) return false;
        const p = this._tileToScreen(tileX, tileY);
        for (const span of this.bridgeSpans) {
            if (span.treeExclusion === false) continue;
            const dx = p.x - span.start.x;
            const dy = p.y - span.start.y;
            const axisLength = Math.hypot(span.end.x - span.start.x, span.end.y - span.start.y) || 1;
            const along = dx * span.axisUnit.x + dy * span.axisUnit.y;
            const cross = Math.abs(dx * span.crossUnit.x + dy * span.crossUnit.y);
            const rampPad = 40;
            const crossPad = span.halfWidth + 8;
            if (along >= -rampPad && along <= axisLength + rampPad && cross <= crossPad) {
                return true;
            }
        }
        return false;
    },

    _bridgeSidePoints(span, crossOffset, verticalLift = 0, drop = 0, steps = 14) {
        const points = [];
        for (let i = 0; i <= steps; i++) {
            points.push(this._bridgePoint(span, i / steps, crossOffset, verticalLift, drop));
        }
        return points;
    },

    _traceBridgeRibbon(ctx, leftPoints, rightPoints) {
        ctx.beginPath();
        ctx.moveTo(leftPoints[0].x, leftPoints[0].y);
        for (let i = 1; i < leftPoints.length; i++) ctx.lineTo(leftPoints[i].x, leftPoints[i].y);
        for (let i = rightPoints.length - 1; i >= 0; i--) ctx.lineTo(rightPoints[i].x, rightPoints[i].y);
        ctx.closePath();
    },

    // Bridge/water contact: a tight multiply shadow pooling under the deck.
    // Baked with the span; no motion.
    _drawBridgeUnderDeckWaterShadow(ctx, span) {
        if (span.underDeckShadow === false) return;
        const left = this._bridgeSidePoints(span, -span.halfWidth - 2, 0, 20, 10);
        const right = this._bridgeSidePoints(span, span.halfWidth + 2, 0, 20, 10);
        const rgb = [52, 74, 86], alpha = 0.42;
        const coast = this._coastBake?.coast;
        if (coast?.baked?.overlay) {
            multiplyCoastRibbon(coast, left.concat(right.reverse()), rgb, alpha);
            return;
        }
        ctx.save();
        ctx.globalCompositeOperation = 'multiply';
        this._traceBridgeRibbon(ctx, left, right);
        ctx.fillStyle = `rgba(${rgb.join(', ')}, ${alpha})`;
        ctx.fill();
        ctx.restore();
    },

    _bridgeSpriteId(span) {
        const orientation = (span.orientation || 'EW').toLowerCase();
        const style = span.style || 'civic';
        return `bridge.landmark.${style}.${orientation}`;
    },

    _bridgeSpritePlacement(span) {
        if (!this.assets) return null;
        const spriteId = this._bridgeSpriteId(span);
        if (this.assets.has && !this.assets.has(spriteId)) return null;
        const img = this.propWinter.image(spriteId) || this.assets.get(spriteId);
        const dims = this.assets.getDims(spriteId);
        if (!img || !dims) return null;
        const [anchorX, anchorY] = this.assets.getAnchor(spriteId);
        const midX = (span.start.x + span.end.x) / 2;
        const midY = (span.start.y + span.end.y) / 2;
        return {
            img: span.id === 'central-river-bridge' ? civicSpanImage(img, this.propWinter.season, this.propWinter.bucket) : img,
            dims,
            x: Math.round(midX - anchorX),
            y: Math.round(midY - anchorY),
        };
    },

    _drawLandmarkBridgeSpan(ctx, span) {
        this._drawBridgeUnderDeckWaterShadow(ctx, span);
        const placement = this._bridgeSpritePlacement(span);
        if (!placement) return;
        ctx.drawImage(
            placement.img,
            placement.x,
            placement.y,
            placement.dims.w,
            placement.dims.h
        );
    },

    _worldDiamondPoints() {
        const last = MAP_SIZE - 1;
        return [
            { x: 0, y: -WORLD_EDGE_PAD_Y },
            { x: last * TILE_WIDTH / 2 + WORLD_EDGE_PAD_X, y: last * TILE_HEIGHT / 2 },
            { x: 0, y: last * TILE_HEIGHT + WORLD_EDGE_PAD_Y },
            { x: -last * TILE_WIDTH / 2 - WORLD_EDGE_PAD_X, y: last * TILE_HEIGHT / 2 },
        ];
    },

    _drawAmbientGroundProps(ctx) {
        ctx.save();
        if (this.sprites) {
            for (const prop of AMBIENT_GROUND_PROPS) {
                const { x, y } = tileToWorldElevated(prop.tileX, prop.tileY);
                const id = `prop.${prop.type}`;
                this._drawPropContactShadow(ctx, x, y, id, prop.tileX, prop.tileY);
                this.sprites.drawSprite(ctx, id, x, y, this._winterPropOpts(id));
            }
            for (const prop of DISTRICT_PROPS) {
                if (prop.layer !== 'cache') continue;
                const { x, y } = tileToWorldElevated(prop.tileX, prop.tileY);
                this._drawPropContactShadow(ctx, x, y, prop.id, prop.tileX, prop.tileY);
                this.sprites.drawSprite(ctx, prop.id, x, y, this._winterPropOpts(prop.id));
            }
            // #41 — scenic-point storytelling props baked alongside the other
            // cache props so each loiter spot reads as an inhabited place.
            for (const prop of SCENIC_POINT_PROPS) {
                if (prop.layer !== 'cache') continue;
                const { x, y } = tileToWorldElevated(prop.tileX, prop.tileY);
                this._drawPropContactShadow(ctx, x, y, prop.id, prop.tileX, prop.tileY);
                this.sprites.drawSprite(ctx, prop.id, x, y, this._winterPropOpts(prop.id));
            }
        }
        ctx.restore();
    },

    // Surface-v1 — the terrain-baked sprites whose `.surface.png` relief page
    // the resident WebGPU pass can read. The terrain bake holds them as flat
    // texels, so GpuSceneBuilder redraws each in the ground band right after
    // the terrain (`ground:terrain-surface:*`): the same image the bake drew
    // (its seasonal sheet), at the same rounded placement, with its page.
    // Listed in bake order (plank tiles, landmark spans, then the cache-layer
    // props); a later-baked sprite overlapping a listed one is listed too,
    // without a page, so their overlap keeps the bake's painter order.
    // While the village's lamps burn, every baked prop that stands up from the
    // ground (and the civic gardens' blooms) is listed as well (`standing`), on
    // both GPU backends and for Canvas's pool mask: as terrain texels they took
    // a lamp's pool like paving and bleached to its cream. Flat crop rows and
    // props on the water stay ground. Pure over the scene config, the loaded
    // assets and the lamp clock; memoized per terrain key.
    _terrainSurfaceOverlays() {
        const assets = this.assets;
        if (!assets?.get) return [];
        const lampsLit = this.villageLampsLit?.() === true;
        const memoKey = `${this.terrainCacheKey || ''}|${this.propWinter?.key ?? ''}|${assets.assetVersion || 0}|${lampsLit}`;
        // A released seasonal canvas (PropWinter `release`, which can run
        // without a key step) invalidates the memo.
        const memo = this._terrainSurfaceOverlayMemo;
        if (memo?.key === memoKey && memo.list.every(o => (o.image?.naturalWidth || o.image?.width || 0) === o.w)) return memo.list;
        const surfaced = (id) => TERRAIN_SURFACE_PROP_IDS.has(id) && Boolean(assets.getEntry?.(id)?.surfaceSidecar);
        const baked = [];
        const push = (key, id, image, x, y, footY, surface, standing = false) => {
            const w = image?.naturalWidth || image?.width || 0;
            const h = image?.naturalHeight || image?.height || 0;
            if (!(w > 0) || !(h > 0)) return;
            baked.push({ key, id, image, x, y, w, h, footY: Math.round(footY), surface, standing });
        };
        if (lampsLit) {
            for (const garden of civicGardenImages(this.surfaceRegistry, this.propWinter?.season, this.propWinter?.bucket)) {
                push(`garden:${garden.x},${garden.y}`, 'civic.garden', garden.image, garden.x, garden.y, garden.footY, false, true);
            }
        }
        // 1. Plank tiles, row-major as `_drawTerrainOverlayTiles` draws them
        // (unmirrored sprites only: a mirrored plank's page would need its
        // normals mirrored too).
        const tiles = [];
        for (const [key, bInfo] of this.bridgeTiles || []) {
            if (bInfo?.kind !== 'plank' || bInfo.bridgeId === 'north-farm-bridge') continue;
            const tile = this._parseTileKey(key);
            if (tile) tiles.push({ ...tile, bInfo });
        }
        tiles.sort((a, b) => a.tileY - b.tileY || a.tileX - b.tileX);
        for (const { tileX, tileY, bInfo } of tiles) {
            const id = `bridge.${(bInfo.orientation || 'EW').toLowerCase()}`;
            if (!assets.has?.(id) && !assets.get(id)) continue;
            const image = assets.get(id);
            const anchor = assets.getAnchor?.(id);
            if (!image || !anchor) continue;
            const screenX = (tileX - tileY) * TILE_WIDTH / 2;
            const screenY = (tileX + tileY) * TILE_HEIGHT / 2;
            push(`plank:${tileX},${tileY}`, id, image, Math.round(screenX - anchor[0]), Math.round(screenY - anchor[1]), screenY, surfaced(id));
        }
        // 2. Landmark bridge spans (never paged here; listed for overlap).
        for (const span of this.bridgeSpans || []) {
            const placement = this._bridgeSpritePlacement?.(span);
            if (!placement) continue;
            push(`span:${span.id ?? `${span.start?.x},${span.start?.y}`}`, this._bridgeSpriteId(span), placement.img,
                placement.x, placement.y, (span.start.y + span.end.y) / 2, false);
        }
        // 3. The cache-layer props, in `_drawAmbientGroundProps` order.
        const props = [];
        for (const prop of AMBIENT_GROUND_PROPS) props.push({ id: `prop.${prop.type}`, tileX: prop.tileX, tileY: prop.tileY });
        for (const prop of DISTRICT_PROPS) if (prop.layer === 'cache') props.push(prop);
        for (const prop of SCENIC_POINT_PROPS) if (prop.layer === 'cache') props.push(prop);
        for (const prop of props) {
            const image = this.propWinter?.image?.(prop.id) || assets.get(prop.id);
            const anchor = assets.getAnchor?.(prop.id);
            if (!image || !anchor) continue;
            const { x, y } = tileToWorldElevated(prop.tileX, prop.tileY);
            const standing = lampsLit && !/^prop\.farm\.cropRows\./.test(prop.id)
                && !this.waterTiles?.has(`${Math.floor(prop.tileX)},${Math.floor(prop.tileY)}`);
            push(`prop:${prop.id}:${prop.tileX},${prop.tileY}`, prop.id, image,
                Math.round(x - anchor[0]), Math.round(y - anchor[1]), y, surfaced(prop.id), standing);
        }
        const list = [];
        for (const item of baked) {
            const overlaps = !item.surface && list.some(o => item.x < o.x + o.w && o.x < item.x + item.w
                && item.y < o.y + o.h && o.y < item.y + item.h);
            if (item.surface || item.standing || overlaps) list.push(item);
        }
        this._terrainSurfaceOverlayMemo = { key: memoKey, list };
        return list;
    },

    // 2.9 — prop contact shadow: a stepped pool of shade at the prop's anchor so
    // props ground like buildings do. Land tiles only — water-surface props
    // (buoys, lilypads) take no shadow.
    _drawPropContactShadow(ctx, x, y, id, tileX, tileY) {
        if (this.waterTiles?.has(`${Math.floor(tileX)},${Math.floor(tileY)}`)) return;
        const dims = this.assets?.getDims?.(id);
        const radius = Math.round(Math.min(16, Math.max(6, (dims?.w || 24) * 0.22)));
        const height = Math.round(radius * 0.42);
        const cx = Math.round(x), cy = Math.round(y) + 1;
        ctx.save();
        ctx.fillStyle = ART_RAMPS.ashlar[1];
        ctx.globalAlpha *= 0.24;
        for (let j = 1 - height; j < height; j++) {
            const run = Math.round(radius * Math.sqrt(1 - (j / height) ** 2));
            ctx.fillRect(cx - run, cy + j, 2 * run, 1);
        }
        ctx.fillRect(cx - (radius >> 1), cy, radius, 1);
        ctx.restore();
    },
};
