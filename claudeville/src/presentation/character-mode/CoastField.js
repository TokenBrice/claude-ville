// Shared signed distance, bank zones and the classified water lattice for the coast bake.

import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../config/constants.js';
import {
    DISTRICT_PROPS, AMBIENT_GROUND_PROPS, SCENIC_POINT_PROPS, BOULDERS, SCENERY_CLEARINGS, WORLD_TREE,
    inWorldTreeIslet, BATHYMETRY_FEATURES,
} from '../../config/scenery.js';
import { YARD_MATERIALS } from '../../config/townPlan.js';
import { clamp01 } from '../../domain/utils/ColorMath.js';
import { boxBlur } from './HarborPlanarMask.js';
import { capeReach } from './LimestoneShore.js';
import {
    DEPTH_BOUNDS, HALF_H, smooth01, hash2, HALF_W, bayer, CLASS_NONE, CLASS_WET, CLASS_FOAM, CLASS_WATER,
    openSeaStopAt, openSeaDepthAt,
} from './SeaContract.js';

// Field resolution and the out-of-map margin it models (tiles).
export const SUB = 8;
export const PAD = 6;
export const GRID = (MAP_SIZE + PAD * 2) * SUB;
// Invalidate stored coast fields as well as the in-memory terrain pass.
export const SHORE_REVISION = 2;
const BLUR_RADIUS = 4;
const NOISE_PERIOD = 3;
const NOISE_AMPLITUDE = 0.10;

// Water classification bands, in tiles of signed distance.
const WET_SAND_BAND = -0.18;
const WET_SAND_DITHER = -0.27;
export const FOAM_BAND = 0.09;
export const FOAM_SPARSE_BAND = 0.16;
// Half-width (tiles of signed distance) of the ordered seam where one depth
// stop hands to the next: ~one world texel either side, so every stop is a
// solid band and only its edge dithers (a wider band read as a full-field
// checker once every texel took its own Bayer decision).
const DEPTH_DITHER_HALF = 0.03;
const RIPPLE_SEED_DENSITY = 0.011;
// How far (tiles) the shelf may continue past the map edges into the ocean;
// its deepening (see `outerShelfSd`) reaches the deepest stop before this.
// The open sea (GpuWorldRenderer) bends its stop seams only past it.
const OUTER_SHELF_TILES = 4;
// Far-edge land (NW/NE, whose cliff faces away from the camera) scallops
// organically on a two-octave cove/spit contour (`BACK_SHORE_COVE` inward,
// `BACK_SHORE_SPIT` seaward), clamped away from buildings, clearings & props.
const BACK_SHORE_SD = 0.3;
const BACK_SHORE_BASE = -0.36;
const BACK_SHORE_COVE = 0.56;
const BACK_SHORE_SPIT = 0.44;
const BACK_SHORE_CAPE_RADIUS = 0.90;
// Value-noise wobble (tiles of signed distance) on the outer shelf contours.
const SHELF_WOBBLE = 0.4;
// 3.5 — under the SW/SE cliffs the shelf starts at the cliff's foot on stop
// 2, a shallow apron the boulders stand in.
const SHELF_CLIFF_SD = 1.0;
// Shelf deepening per tile past the edge: gentle across the first 1.5
// tiles (the shallow stops keep their width), steeper beyond.
const SHELF_NEAR_TILES = 1.5;
const SHELF_NEAR_RATE = 0.8;
const SHELF_FAR_RATE = 2.0;
// A second, low-frequency wobble (period ~8.6 tiles) past the first tile and
// a half, so the stop 3-4-5 contours meander instead of running as straight
// 2:1 lines parallel to the map edge.
const SHELF_FAR_WOBBLE = 0.7;
// The halo's width: a low-frequency value noise along the map edge (period
// ~14 tiles, sampled at the nearest in-map point) scales how fast the water
// past the surf deepens, 0.3x (a wide bank) to 1.55x (a drop-off), so the
// island's outline stops echoing the map diamond. The scale hands back to 1
// between SHELF_NEAR_TILES and SHELF_WIDTH_FADE_TILES, so at the shelf's
// limit (OUTER_SHELF_TILES) every contour has reached the open sea's body
// exactly as before. 1.55x is the most that keeps the depth monotonic across
// the hand-back (1 - 4 x 0.55 / 2.5 > 0); a slower rate always is.
const SHELF_WIDTH_WIDEN = 0.7;
const SHELF_WIDTH_NARROW = 0.55;
const SHELF_WIDTH_CONTRAST = 1.8;
const SHELF_WIDTH_FREQ = 0.21;
const SHELF_WIDTH_FADE_TILES = OUTER_SHELF_TILES;
// 3.3 — the outer shelf continues the in-map sea's own field (stops 2-4)
// into the open sea's body (stop 5). Where the sea already reaches stop 5 at
// the edge, the field is held deep enough that no wobble can lift a texel
// back to stop 4 (a dotted line along the map edge otherwise).
const SHELF_SEA_EDGE_SD = DEPTH_BOUNDS[4] + DEPTH_DITHER_HALF + SHELF_WOBBLE + SHELF_FAR_WOBBLE;
// Stop cap of outer-shelf cells: the deepest open-sea stop.
const OUTER_CAP = DEPTH_BOUNDS.length;

// Cliff (3.5) face height in world px (varied +-CLIFF_FACE_WOBBLE).
export const CLIFF_FACE = 34;

export function valueNoise(u, v) {
    const x = u / NOISE_PERIOD;
    const y = v / NOISE_PERIOD;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = smooth01(x - x0);
    const fy = smooth01(y - y0);
    const a = hash2(x0, y0, 7);
    const b = hash2(x0 + 1, y0, 7);
    const c = hash2(x0, y0 + 1, 7);
    const d = hash2(x0 + 1, y0 + 1, 7);
    return (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
}

const SEA_REGIONS = new Set(['sea', 'openSea', 'harbor']);

export function isVisualWater(renderer, key) {
    return renderer.waterTiles?.has(key) || renderer.harborWaterApronTiles?.has(key);
}

export function regionAt(renderer, key) {
    if (renderer.harborWaterApronTiles?.has(key) && !renderer.waterTiles?.has(key)) return 'harbor';
    const meta = renderer.waterMeta?.get?.(key);
    if (meta?.region) return meta.region;
    if (renderer.lagoonWaterTiles?.has(key)) return 'lagoon';
    return 'sea';
}

// Deepest stop a water body may reach: rivers stay light, lagoons stop two
// short of the open sea, the sea and the Harbor reach the open sea's body.
const RIVER_CAP = 2;
const RIVER_STOP_LIMIT = 3;
const RIVER_DEPTH_BOUNDS = Object.freeze([0.30, 0.62, 0.98]);

function depthCapFor(region) {
    if (region === 'river') return RIVER_CAP;
    if (region === 'lagoon') return 3;
    return DEPTH_BOUNDS.length;
}

export function buildingFootprintKeys(renderer) {
    const keys = new Set();
    for (const building of renderer.world?.buildings?.values?.() || []) {
        const x0 = building.position?.tileX;
        const y0 = building.position?.tileY;
        if (!Number.isFinite(x0) || !Number.isFinite(y0)) continue;
        for (let y = y0; y < y0 + (building.height || 1); y++) {
            for (let x = x0; x < x0 + (building.width || 1); x++) keys.add(`${x},${y}`);
        }
    }
    return keys;
}

// Water may grow only into shore tiles that carry nothing: no road, plaza,
// building footprint or bridge. It may always shrink (convex corners become
// sand), which never hides anything semantic.
function growableLand(renderer, key, footprints) {
    if (!renderer.shoreTiles?.has(key)) return false;
    if (footprints.has(key)) return false;
    return !(renderer.pathTiles?.has(key)
        || renderer.townSquareTiles?.has(key)
        || renderer.mainAvenueTiles?.has(key)
        || renderer.commandCenterRoadTiles?.has(key)
        || renderer.dirtPathTiles?.has(key)
        || renderer.bridgeTiles?.has(key));
}

export function completeCoastWork(work) {
    let step;
    do step = work.next(); while (!step.done);
    return step.value;
}

export const coastNow = () => performance.now();

export function coastFieldKey(renderer) {
    return [
        renderer._terrainSceneryRevision || 0,
        renderer.waterTiles?.size || 0,
        renderer.harborWaterApronTiles?.size || 0,
        renderer.shoreTiles?.size || 0,
        renderer.bridgeTiles?.size || 0,
        renderer.pathTiles?.size || 0,
    ].join(':');
}

export function backShoreGuard(renderer, footprints) {
    const blocked = [];
    const seen = new Set();
    const addSet = (set) => {
        for (const key of set || []) {
            if (seen.has(key)) continue;
            const comma = key.indexOf(',');
            if (comma < 0) continue;
            const tx = Number(key.slice(0, comma));
            const ty = Number(key.slice(comma + 1));
            if (!Number.isFinite(tx) || !Number.isFinite(ty) || (tx > 4 && ty > 4)) continue;
            seen.add(key);
            blocked.push([tx, ty]);
        }
    };
    addSet(footprints);
    addSet(renderer.pathTiles);
    addSet(renderer.townSquareTiles);
    addSet(renderer.mainAvenueTiles);
    addSet(renderer.commandCenterRoadTiles);
    addSet(renderer.dirtPathTiles);
    addSet(renderer.bridgeTiles);
    addSet(renderer.harborWaterApronTiles);
    const props = [];
    for (const list of [DISTRICT_PROPS, AMBIENT_GROUND_PROPS, SCENIC_POINT_PROPS, BOULDERS]) {
        for (const p of list || []) {
            if (Number.isFinite(p?.tileX) && Number.isFinite(p?.tileY) && (p.tileX <= 4 || p.tileY <= 4)) {
                props.push([p.tileX, p.tileY]);
            }
        }
    }
    const clearings = (SCENERY_CLEARINGS || []).filter(c => c.centerX - c.radius < 2.5 || c.centerY - c.radius < 2.5);
    return { blocked, props, clearings };
}

function backShoreCoveAllow(tx, ty, guard) {
    let allow = 1;
    for (let i = 0; i < guard.blocked.length; i++) {
        const [bx, by] = guard.blocked[i];
        const d = Math.hypot(tx - bx, ty - by);
        if (d < 2.2) allow = Math.min(allow, Math.max(0, (d - 1.25) / 0.95));
        if (allow <= 0) return 0;
    }
    for (let i = 0; i < guard.props.length; i++) {
        const [px, py] = guard.props[i];
        const d = Math.hypot(tx - px, ty - py);
        if (d < 1.35) allow = Math.min(allow, Math.max(0, (d - 0.85) / 0.50));
        if (allow <= 0) return 0;
    }
    for (let i = 0; i < guard.clearings.length; i++) {
        const c = guard.clearings[i];
        const d = Math.hypot(tx - c.centerX, ty - c.centerY);
        const core = c.radius * 0.32;
        if (d < core + 0.45) allow = Math.min(allow, Math.max(0, (d - core) / 0.45));
        if (allow <= 0) return 0;
    }
    return allow;
}

function backShoreWave(along, saltA, saltB) {
    const n1 = valueNoise(along * 0.34 + saltA, saltB);
    const n2 = valueNoise(along * 0.86 + saltA * 2.1, saltB + 6.7);
    return Math.max(-1, Math.min(1, (0.68 * (n1 - 0.5) + 0.32 * (n2 - 0.5)) * 3.1));
}

function backShoreEndTaper(along) {
    // Smoothly tuck seaward spits and coves back inside the map edge across the
    // last ~4 tiles before the SW curtain-wall bastion (v -> MAP_SIZE) and SE
    // Lighthouse cliff (u -> MAP_SIZE) so zero outer land crosses the lower handover.
    const t = Math.max(0, Math.min(1, (MAP_SIZE - 1.4 - along) / 3.8));
    return t * t * (3 - 2 * t);
}

function backShoreIsSea(u, v, guard) {
    const endNW = backShoreEndTaper(v);
    const endNE = backShoreEndTaper(u);
    const wNW = backShoreWave(v, 7.3, 3.1);
    const wNE = backShoreWave(u, 41.9, 14.7);
    const offNW = wNW > 0 ? wNW * BACK_SHORE_COVE * backShoreCoveAllow(0, v, guard) : wNW * BACK_SHORE_SPIT;
    const offNE = wNE > 0 ? wNE * BACK_SHORE_COVE * backShoreCoveAllow(u, 0, guard) : wNE * BACK_SHORE_SPIT;
    const shoreU = -0.10 + (BACK_SHORE_BASE + 0.10 + offNW) * endNW - capeReach(v, true);
    const shoreV = -0.10 + (BACK_SHORE_BASE + 0.10 + offNE) * endNE - capeReach(u, false);
    const R = BACK_SHORE_CAPE_RADIUS;
    const du = u - (shoreU + R);
    const dv = v - (shoreV + R);
    if (du < 0 && dv < 0) return Math.hypot(du, dv) > R;
    return u < shoreU || v < shoreV;
}

export function backShoreRock(u, v, guard) {
    return Math.min(u, v) < 0.9 && Math.max(u, v) < MAP_SIZE - 1
        && (Math.max(u, v) < BACK_SHORE_CAPE_RADIUS || backShoreCoveAllow(Math.max(0, u), Math.max(0, v), guard) === 0);
}

// Bank zones per shore tile: 1 earth bank (fresh water), 2 dressed ashlar
// (paved shore, the river's town reach), 3 timber piles (harbour water),
// 4 the Forge's mossy quay, 5 back-shore rock (no face), 6 the Watchtower's
// rock headland (W1 council fix: the point the lighthouse stands on meets
// the sea in cliff strata over a tideline foot, never a beach).
function* classifyBankTiles(renderer, signed, caps, guard) {
    const zones = new Uint8Array(MAP_SIZE * MAP_SIZE);
    const harbor = [...(renderer.world?.buildings?.values?.() || [])].find(b => b.type === 'harbor');
    const tower = [...(renderer.world?.buildings?.values?.() || [])].find(b => b.type === 'watchtower');
    for (let v = 0; v < MAP_SIZE; v++) for (let u = 0; u < MAP_SIZE; u++) {
        if (u === 0) yield;
        const tile = v * MAP_SIZE + u;
        const gx = (u + PAD) * SUB, gy = (v + PAD) * SUB;
        let shore = false, rock = false;
        for (let j = 0; j < SUB; j++) for (let i = 0; i < SUB; i++) {
            if (Math.abs(signed[(gy + j) * GRID + gx + i]) > 1 / SUB) continue;
            shore = true;
            rock ||= backShoreRock(u - 0.5 + (i + 0.5) / SUB, v - 0.5 + (j + 0.5) / SUB, guard);
        }
        const islet = WORLD_TREE.islet;
        const wx = (u - v) * HALF_W, wy = (u + v) * HALF_H;
        if (!shore || Math.hypot((wx - islet.centerX) / islet.radiusX, (wy - islet.centerY) / islet.radiusY) < 1.35) continue;
        let paved = false, harborWater = false;
        for (let y = v - 1; y <= v + 1; y++) for (let x = u - 1; x <= u + 1; x++) {
            const key = `${x},${y}`;
            paved ||= renderer.pathTiles?.has(key) || renderer.townSquareTiles?.has(key) || YARD_MATERIALS[renderer.yardTiles?.get(key)]?.paved;
            harborWater ||= regionAt(renderer, key) === 'harbor';
        }
        const inHarbor = harbor?.position && u >= harbor.position.tileX && u < harbor.position.tileX + harbor.width
            && v >= harbor.position.tileY && v < harbor.position.tileY + harbor.height;
        const headland = tower?.position && u >= tower.position.tileX - 1 && u <= tower.position.tileX + tower.width + 1
            && v >= tower.position.tileY && v <= tower.position.tileY + tower.height + 2;
        if (u >= 26 && u <= 30 && v >= 25 && v <= 29) zones[tile] = 4;
        else if (headland) zones[tile] = 6;
        else if (harborWater && !inHarbor) zones[tile] = 3;
        else if (paved || (caps[tile] === RIVER_CAP && u < 23)) zones[tile] = 2;
        else if (caps[tile] <= 3) zones[tile] = 1;
        else if (rock) zones[tile] = 5;
    }
    return zones;
}

function* buildCoastField(renderer, now = coastNow) {
    const started = now();
    const n = GRID;
    const seed = new Float32Array(n * n);
    const footprints = buildingFootprintKeys(renderer);
    const backGuard = backShoreGuard(renderer, footprints);
    // Per tile (padded grid): 1 water, 0 land; `growMask` marks land that may
    // take water, `tileCap` the deepest stop allowed near that tile.
    const tiles = MAP_SIZE + PAD * 2;
    const tileWater = new Uint8Array(tiles * tiles);
    const tileGrow = new Uint8Array(tiles * tiles);
    for (let ty = -PAD; ty < MAP_SIZE + PAD; ty++) {
        yield;
        for (let tx = -PAD; tx < MAP_SIZE + PAD; tx++) {
            const inside = tx >= 0 && ty >= 0 && tx < MAP_SIZE && ty < MAP_SIZE;
            const cx = Math.min(MAP_SIZE - 1, Math.max(0, tx));
            const cy = Math.min(MAP_SIZE - 1, Math.max(0, ty));
            const key = `${cx},${cy}`;
            let water = isVisualWater(renderer, key);
            if (water && !inside) water = SEA_REGIONS.has(regionAt(renderer, key));
            const index = (ty + PAD) * tiles + (tx + PAD);
            tileWater[index] = water ? 1 : 0;
            tileGrow[index] = !water && inside && growableLand(renderer, key, footprints) ? 1 : 0;
        }
    }
    // The world ash's islet (scenery.js WORLD_TREE.islet) is seeded per
    // sub-sample from its oval, not from whole tiles, so its shore rounds and
    // wanders like a basin coast; those samples skip the land clamp below.
    // Likewise, the NW/NE back-shores seed from `backShoreIsSea` so their
    // beaches curve into scalloped coves and shingle spits.
    const islet = WORLD_TREE.islet;
    const isletReach = Math.max(islet.radiusX, islet.radiusY) * 1.3;
    const isletSample = new Uint8Array(n * n);
    const backSeaSample = new Uint8Array(n * n);
    for (let gy = 0; gy < n; gy++) {
        yield;
        const ty = Math.floor(gy / SUB);
        const y = (gy + 0.5) / SUB - PAD;
        const v = y - 0.5;
        for (let gx = 0; gx < n; gx++) {
            const index = gy * n + gx;
            const tIdx = ty * tiles + Math.floor(gx / SUB);
            seed[index] = tileWater[tIdx];
            const x = (gx + 0.5) / SUB - PAD;
            const u = x - 0.5;
            const wx = (x - y) * TILE_WIDTH / 2;
            const wy = (x + y) * TILE_HEIGHT / 2;
            if (Math.abs(wx - islet.centerX) <= isletReach && Math.abs(wy - islet.centerY) <= isletReach
                && (seed[index] || renderer.scenery?.isWorldTreeIslet?.(`${Math.floor(x)},${Math.floor(y)}`))) {
                isletSample[index] = 1;
                seed[index] = inWorldTreeIslet(wx, wy) ? 0 : 1;
                continue;
            }
            // Seed NW/NE outer-ocean samples across the full padded band (including
            // v >= MAP_SIZE and u >= MAP_SIZE) so the signed-distance field never
            // sees a fake land edge extending past the SW bastion or SE cliff.
            if (!tileWater[tIdx] && (u < 0.85 || v < 0.85)) {
                if (backShoreIsSea(u, v, backGuard)) {
                    backSeaSample[index] = 1;
                    seed[index] = 1;
                } else if (u < MAP_SIZE + 0.5 && v < MAP_SIZE + 0.5
                    && ((u < 0.72 && backShoreEndTaper(v) > 0.05 && backShoreCoveAllow(0, v, backGuard) > 0.05)
                        || (v < 0.72 && backShoreEndTaper(u) > 0.05 && backShoreCoveAllow(u, 0, backGuard) > 0.05))) {
                    backSeaSample[index] = 1;
                }
            }
        }
    }
    const blurred = new Float32Array(n * n);
    const tmp = new Float32Array(n * n);
    yield* boxBlur(seed, blurred, tmp, BLUR_RADIUS, GRID, GRID);
    yield* boxBlur(blurred, seed, tmp, BLUR_RADIUS, GRID, GRID);
    const value = seed;
    for (let gy = 0; gy < n; gy++) {
        if ((gy & 3) === 0) yield;
        const v = (gy + 0.5) / SUB - PAD - 0.5;
        const ty = Math.floor(gy / SUB);
        for (let gx = 0; gx < n; gx++) {
            const u = (gx + 0.5) / SUB - PAD - 0.5;
            const index = gy * n + gx;
            let f = value[index] + (valueNoise(u, v) - 0.5) * 2 * NOISE_AMPLITUDE;
            const tIndex = ty * tiles + Math.floor(gx / SUB);
            if (!tileWater[tIndex] && !tileGrow[tIndex] && !isletSample[index] && !backSeaSample[index]) f = Math.min(f, 0.48);
            value[index] = f;
        }
    }
    // Signed distance: seed each sample next to the 0.5 contour with its
    // sub-sample distance to the crossing, then carry the nearest seed out in
    // two passes. The distance to it is Euclidean in tile space, so the depth
    // contours round every corner (a chamfer's octagons read as chevrons).
    const dist = blurred;
    dist.fill(1e6);
    const near = new Int32Array(n * n).fill(-1);
    for (let gy = 0; gy < n; gy++) {
        if ((gy & 3) === 0) yield;
        for (let gx = 0; gx < n; gx++) {
            const index = gy * n + gx;
            const f = value[index] - 0.5;
            let best = 1e6;
            if (gx + 1 < n) {
                const g = value[index + 1] - 0.5;
                if ((f > 0) !== (g > 0)) best = Math.min(best, f / (f - g));
            }
            if (gx > 0) {
                const g = value[index - 1] - 0.5;
                if ((f > 0) !== (g > 0)) best = Math.min(best, f / (f - g));
            }
            if (gy + 1 < n) {
                const g = value[index + n] - 0.5;
                if ((f > 0) !== (g > 0)) best = Math.min(best, f / (f - g));
            }
            if (gy > 0) {
                const g = value[index - n] - 0.5;
                if ((f > 0) !== (g > 0)) best = Math.min(best, f / (f - g));
            }
            dist[index] = best;
            if (best < 1e6) near[index] = index;
        }
    }
    const crossing = tmp;
    crossing.set(dist);
    const carry = (index, gx, gy, from) => {
        const seedAt = near[from];
        if (seedAt < 0 || seedAt === near[index]) return;
        const dx = gx - seedAt % n;
        const dy = gy - Math.floor(seedAt / n);
        const d = Math.sqrt(dx * dx + dy * dy) + crossing[seedAt];
        if (d >= dist[index]) return;
        dist[index] = d;
        near[index] = seedAt;
    };
    for (let gy = 0; gy < n; gy++) {
        if ((gy & 3) === 0) yield;
        for (let gx = 0; gx < n; gx++) {
            const index = gy * n + gx;
            if (gx > 0) carry(index, gx, gy, index - 1);
            if (gy > 0) {
                carry(index, gx, gy, index - n);
                if (gx > 0) carry(index, gx, gy, index - n - 1);
                if (gx + 1 < n) carry(index, gx, gy, index - n + 1);
            }
        }
    }
    for (let gy = n - 1; gy >= 0; gy--) {
        if ((gy & 3) === 0) yield;
        for (let gx = n - 1; gx >= 0; gx--) {
            const index = gy * n + gx;
            if (gx + 1 < n) carry(index, gx, gy, index + 1);
            if (gy + 1 < n) {
                carry(index, gx, gy, index + n);
                if (gx + 1 < n) carry(index, gx, gy, index + n + 1);
                if (gx > 0) carry(index, gx, gy, index + n - 1);
            }
        }
    }
    const signed = new Float32Array(n * n);
    for (let index = 0; index < signed.length; index++) {
        if ((index & 4095) === 0) yield;
        const d = Math.min(dist[index], 64 * SUB) / SUB;
        signed[index] = value[index] > 0.5 ? d : -d;
    }

    // The deepest stop allowed per in-map tile: the cap of the nearest water
    // body within one tile (land tiles inherit it for their wet margin).
    const caps = new Uint8Array(MAP_SIZE * MAP_SIZE);
    for (let ty = 0; ty < MAP_SIZE; ty++) {
        yield;
        for (let tx = 0; tx < MAP_SIZE; tx++) {
            let cap = 0;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const x = tx + dx;
                    const y = ty + dy;
                    if (x < 0 || y < 0 || x >= MAP_SIZE || y >= MAP_SIZE) continue;
                    const key = `${x},${y}`;
                    if (!isVisualWater(renderer, key)) continue;
                    cap = Math.max(cap, depthCapFor(regionAt(renderer, key)));
                }
            }
            caps[ty * MAP_SIZE + tx] = cap || depthCapFor('sea');
        }
    }

    const bankZone = yield* classifyBankTiles(renderer, signed, caps, backGuard);
    return coastFieldFrom({
        bankZone,
        shoreRevision: SHORE_REVISION,
        key: coastFieldKey(renderer),
        sub: SUB,
        pad: PAD,
        grid: n,
        signed,
        caps,
        buildMs: now() - started,
    });
}

export function coastFieldFrom(snapshot) {
    const { signed, caps, sub, pad, grid: n } = snapshot;
    const signedDistance = (u, v) => {
        let gx = (u + 0.5 + pad) * sub - 0.5;
        let gy = (v + 0.5 + pad) * sub - 0.5;
        if (gx < 0) gx = 0; else if (gx > n - 1.001) gx = n - 1.001;
        if (gy < 0) gy = 0; else if (gy > n - 1.001) gy = n - 1.001;
        const x0 = gx | 0;
        const y0 = gy | 0;
        const fx = gx - x0;
        const fy = gy - y0;
        const i = y0 * n + x0;
        const top = signed[i] + (signed[i + 1] - signed[i]) * fx;
        const bottom = signed[i + n] + (signed[i + n + 1] - signed[i + n]) * fx;
        return top + (bottom - top) * fy;
    };

    return {
        ...snapshot,
        signedDistance,
        isWater: (u, v) => signedDistance(u, v) > 0,
        // Iso inverse of the tile projection: world px -> fractional tile.
        signedDistanceAtWorld: (wx, wy) => signedDistance(wy / TILE_HEIGHT + wx / TILE_WIDTH, wy / TILE_HEIGHT - wx / TILE_WIDTH),
        depthCapAt(tx, ty) {
            const x = Math.min(MAP_SIZE - 1, Math.max(0, Math.round(tx)));
            const y = Math.min(MAP_SIZE - 1, Math.max(0, Math.round(ty)));
            return caps[y * MAP_SIZE + x];
        },
    };
}

/**
 * The shared coast field (also consumed by GroundBake for its sand edge).
 * Cached on the renderer; rebuilt only when the water/shore/scenery inputs
 * change. `signedDistance(tx, ty)` is in tiles: > 0 water, < 0 land.
 */
export function getCoastField(renderer) {
    if (renderer._coastField?.key === coastFieldKey(renderer)) return renderer._coastField;
    return completeCoastWork(prepareCoastField(renderer));
}

export function* prepareCoastField(renderer, now) {
    if (renderer._coastField?.key === coastFieldKey(renderer)) return renderer._coastField;
    renderer._coastField = yield* buildCoastField(renderer, now);
    renderer.coastField = renderer._coastField;
    return renderer._coastField;
}

/**
 * The coast field's `signedDistance` built once without caching it on the
 * renderer, for tree placement: trees are planted before the Command roads
 * join the path set, so a cached build here would carry a key that is
 * about to change.
 */
export function coastDistanceProbe(renderer) {
    return completeCoastWork(buildCoastField(renderer)).signedDistance;
}

// ---------------------------------------------------------------------------
// Water classification (3.4)

// Cell classes kept per lattice cell for reflections and the Canvas mood
// layer: 0 untouched, 1 wet sand, 2 foam, 3.. water stop k = class - 3.

function depthStop(sd, cap, i, j) {
    const bounds = cap === RIVER_CAP ? RIVER_DEPTH_BOUNDS : DEPTH_BOUNDS;
    const limit = cap === RIVER_CAP ? RIVER_STOP_LIMIT : cap;
    let stop = 0;
    const threshold = bayer(i, j);
    for (let k = 0; k < bounds.length && k < limit; k++) {
        const bound = bounds[k];
        if (sd >= bound + DEPTH_DITHER_HALF) {
            stop = k + 1;
            continue;
        }
        if (sd > bound - DEPTH_DITHER_HALF) {
            const p = (sd - (bound - DEPTH_DITHER_HALF)) / (DEPTH_DITHER_HALF * 2);
            if (p > threshold) stop = k + 1;
        }
        break;
    }
    return stop;
}

// Class of a lattice cell from its signed distance (tiles): dithered wet sand
// on the land side, the foam lace at the waterline, then the depth stops.
export function waterClass(sd, cap, i, j, offset = 0) {
    if (sd <= 0) {
        if (sd < WET_SAND_DITHER) return CLASS_NONE;
        if (sd < WET_SAND_BAND && bayer(i, j) > 0.5) return CLASS_NONE;
        return CLASS_WET;
    }
    if (sd < FOAM_BAND && bayer(i, j) < 0.5) return CLASS_FOAM;
    if (sd < FOAM_SPARSE_BAND && bayer(i + 1, j + 2) < 0.1875) return CLASS_FOAM;
    return CLASS_WATER + depthStop(sd + offset, cap, i, j);
}

export function isRippleSeed(i, j) {
    return hash2(i, j, 131) < RIPPLE_SEED_DENSITY;
}

function* coastTileList(renderer) {
    const out = [];
    for (let ty = 0; ty < MAP_SIZE; ty++) {
        yield;
        for (let tx = 0; tx < MAP_SIZE; tx++) {
            let near = (tx <= 1 && ty < MAP_SIZE - 1) || (ty <= 1 && tx < MAP_SIZE - 1);
            for (let dy = -1; dy <= 1 && !near; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const x = tx + dx;
                    const y = ty + dy;
                    if (x < 0 || y < 0 || x >= MAP_SIZE || y >= MAP_SIZE) continue;
                    if (isVisualWater(renderer, `${x},${y}`)) { near = true; break; }
                }
            }
            if (near) out.push(tx, ty);
        }
    }
    return out;
}

// W1 council fix — a wet-sand cell whose nearest shore is a bank face (bank
// zones 1–4 and 6) keeps no strand: the face meets the land directly, never
// a sand strip on top of it. Walks down the coast field's gradient to the
// contour and reads the zone of the tiles there (the contour's own tile and
// the one a third of a tile seaward, which the classifier marks).
function faceBanked(field, u, v, sd) {
    const zones = field.bankZone;
    if (!zones) return false;
    const e = 0.04;
    const gx = field.signedDistance(u + e, v) - field.signedDistance(u - e, v);
    const gy = field.signedDistance(u, v + e) - field.signedDistance(u, v - e);
    const g = Math.hypot(gx, gy);
    if (!(g > 1e-6)) return false;
    const reach = sd < 0 ? -sd : 0;
    for (let k = 0; k < 2; k++) {
        const d = reach + k * 0.34;
        const x = Math.round(u + gx / g * d);
        const y = Math.round(v + gy / g * d);
        if (x < 0 || y < 0 || x >= MAP_SIZE || y >= MAP_SIZE) continue;
        const zone = zones[y * MAP_SIZE + x];
        if (zone !== 0 && zone !== 5) return true;
    }
    return false;
}

export function landPaved(renderer, wx, wy, tx, ty) {
    const ground = renderer.groundField;
    const CLASS = ground?.CLASS;
    if (ground?.classAt && CLASS) {
        const cls = ground.classAt(wx, wy);
        return cls === CLASS.ROAD || cls === CLASS.PLAZA;
    }
    const key = `${tx},${ty}`;
    return Boolean(renderer.pathTiles?.has(key) || renderer.townSquareTiles?.has(key)
        || renderer.mainAvenueTiles?.has(key) || renderer.commandCenterRoadTiles?.has(key));
}

/**
 * Classify every 2x2 lattice cell of the coast tiles. Returns a compact
 * record: the world-px rect it covers and a per-cell class/colour buffer.
 */
export function* classifyCoast(renderer, field) {
    const list = yield* coastTileList(renderer);
    if (!list.length) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < list.length; k += 2) {
        if ((k & 15) === 0) yield;
        const cx = (list[k] - list[k + 1]) * HALF_W;
        const cy = (list[k] + list[k + 1]) * HALF_H;
        minX = Math.min(minX, cx - HALF_W);
        maxX = Math.max(maxX, cx + HALF_W);
        minY = Math.min(minY, cy - HALF_H);
        maxY = Math.max(maxY, cy + HALF_H);
    }
    // The shelf continues past every map edge into the outer ocean: where
    // the sea reaches the edge a shallow margin deepens into it, and along
    // the far (NW/NE) edges land ends in a beach instead of a cut.
    const southY = (MAP_SIZE - 1) * TILE_HEIGHT + HALF_H;
    maxY = Math.max(maxY, southY + OUTER_SHELF_TILES * TILE_HEIGHT);
    minY = Math.min(minY, -HALF_H - OUTER_SHELF_TILES * TILE_HEIGHT);
    minX = Math.min(minX, -(MAP_SIZE * HALF_W) - OUTER_SHELF_TILES * TILE_WIDTH);
    maxX = Math.max(maxX, MAP_SIZE * HALF_W + OUTER_SHELF_TILES * TILE_WIDTH);
    minX = Math.floor(minX / 2) * 2;
    minY = Math.floor(minY / 2) * 2;
    const cols = Math.ceil((maxX - minX) / 2);
    const rows = Math.ceil((maxY - minY) / 2);
    const classes = new Uint8Array(cols * rows);
    const depth = new Float32Array(cols * rows);
    // Per cell: the stop cap its texels bake under (0 = not coast), and 1
    // for outer-shelf cells, whose texels hand over to the open sea.
    const caps = new Uint8Array(cols * rows);
    const outer = new Uint8Array(cols * rows);
    for (let k = 0; k < list.length; k += 2) {
        if ((k & 15) === 0) yield;
        const tx = list[k];
        const ty = list[k + 1];
        const cap = field.caps[ty * MAP_SIZE + tx] || depthCapFor('sea');
        const cx = (tx - ty) * HALF_W;
        const cy = (tx + ty) * HALF_H;
        const c0 = Math.floor((cx - HALF_W - minX) / 2);
        const c1 = Math.ceil((cx + HALF_W - minX) / 2);
        const r0 = Math.floor((cy - HALF_H - minY) / 2);
        const r1 = Math.ceil((cy + HALF_H - minY) / 2);
        for (let r = Math.max(0, r0); r < Math.min(rows, r1); r++) {
            const wy = minY + r * 2 + 1;
            for (let c = Math.max(0, c0); c < Math.min(cols, c1); c++) {
                const wx = minX + c * 2 + 1;
                const u = wy / TILE_HEIGHT + wx / TILE_WIDTH;
                const v = wy / TILE_HEIGHT - wx / TILE_WIDTH;
                // A cell straddling the world diamond's edge belongs to the
                // edge tile, so no transparent 1 px teeth open onto the ocean.
                const ut = Math.min(MAP_SIZE - 1, Math.max(0, Math.floor(u + 0.5)));
                const vt = Math.min(MAP_SIZE - 1, Math.max(0, Math.floor(v + 0.5)));
                if (ut !== tx || vt !== ty) continue;
                if (u < -0.56 || v < -0.56 || u > MAP_SIZE - 0.44 || v > MAP_SIZE - 0.44) continue;
                const sd = field.signedDistance(u, v);
                const cell = r * cols + c;
                depth[cell] = sd;
                const cls = waterClass(sd, cap, wx - 1, wy - 1);
                if (cls === CLASS_WET && (landPaved(renderer, wx, wy, tx, ty) || faceBanked(field, u, v, sd))) continue;
                caps[cell] = cap;
                classes[cell] = cls;
            }
        }
    }
    // Outer shelf: cells beyond the map edges take the signed distance at the
    // nearest in-map point plus how far past the edge they sit (`outerShelfSd`),
    // so the shelf deepens through stops 4-6 into the open sea. Land on the far
    // edges, whose cliff faces away, is held BACK_SHORE_SD inland so it grows
    // a wobbling wet-sand and foam beach; under the SW/SE cliffs the shelf
    // starts at stop 3. Every texel here is clamped to the open sea's stop at
    // its row, and the texels that come out as the deepest stop stay clear:
    // the open sea (COMPOSITE_FRAGMENT / `drawOuterOcean`) paints them with
    // the same per-texel rule, so the handover has no seam.
    const first = -0.44;
    const last = MAP_SIZE - 0.56;
    for (let r = 0; r < rows; r++) {
        yield;
        const wy = minY + r * 2 + 1;
        for (let c = 0; c < cols; c++) {
            const wx = minX + c * 2 + 1;
            const u = wy / TILE_HEIGHT + wx / TILE_WIDTH;
            const v = wy / TILE_HEIGHT - wx / TILE_WIDTH;
            const lower = u > MAP_SIZE - 0.44 || v > MAP_SIZE - 0.44;
            if (!lower && u >= -0.5 && v >= -0.5) continue;
            const cell = r * cols + c;
            if (caps[cell] || classes[cell] !== CLASS_NONE) continue;
            const uc = Math.min(Math.max(u, first), last);
            const vc = Math.min(Math.max(v, first), last);
            // N8 — the distance past the diamond is Euclidean in tile space,
            // so past a map corner the shelf contours round into arcs
            // instead of straight chevrons echoing the diamond.
            const excess = Math.hypot(u - uc, v - vc);
            if (excess > OUTER_SHELF_TILES) continue;
            const sd = outerShelfSd(field, u, v, uc, vc, excess, lower);
            depth[cell] = sd;
            caps[cell] = OUTER_CAP;
            outer[cell] = 1;
            const cls = outerClass(waterClass(sd, OUTER_CAP, wx - 1, wy - 1), wx - 1, wy - 1);
            if (cls !== CLASS_NONE) classes[cell] = cls;
        }
    }
    return { x: minX, y: minY, cols, rows, classes, depth, caps, outer, bankZone: field.bankZone, contactFoot: new Map() };
}

// 3.3 — the outer shelf's signed distance (tiles) past the map edge.
function outerShelfSd(field, u, v, uc, vc, excess, lower) {
    const edgeSd = field.signedDistance(uc, vc);
    const seaEdge = field.signedDistance(Math.max(uc, 0.25), Math.max(vc, 0.25)) > 0.35;
    if (edgeSd > 0 && (lower || seaEdge)) {
        const base = Math.min(edgeSd, SHELF_SEA_EDGE_SD);
        const shore = Math.max(0, Math.min(excess, (FOAM_SPARSE_BAND - base) / SHELF_NEAR_RATE));
        const reach = shore + (excess - shore) * shelfWidthScale(uc, vc, excess);
        const deepen = Math.min(reach, SHELF_NEAR_TILES) * SHELF_NEAR_RATE
            + Math.max(0, reach - SHELF_NEAR_TILES) * SHELF_FAR_RATE;
        return base + deepen + (valueNoise(u + 17, v - 11) - 0.5) * 2 * SHELF_WOBBLE * Math.min(1, reach)
            + (valueNoise(u * 0.35 + 41, v * 0.35 - 23) - 0.5) * 2 * SHELF_FAR_WOBBLE
                * Math.min(1, Math.max(0, (reach - 0.5) / 1.5));
    }
    if (!lower) {
        const rawSd = field.signedDistance(u, v);
        if (rawSd <= FOAM_SPARSE_BAND) return rawSd;
        const waterReach = (rawSd - FOAM_SPARSE_BAND) * shelfWidthScale(uc, vc, excess);
        const deepen = Math.min(waterReach, SHELF_NEAR_TILES) * SHELF_NEAR_RATE
            + Math.max(0, waterReach - SHELF_NEAR_TILES) * SHELF_FAR_RATE;
        return FOAM_SPARSE_BAND + deepen
            + (valueNoise(u + 17, v - 11) - 0.5) * 2 * SHELF_WOBBLE * Math.min(1, waterReach)
            + (valueNoise(u * 0.35 + 41, v * 0.35 - 23) - 0.5) * 2 * SHELF_FAR_WOBBLE
                * Math.min(1, Math.max(0, (waterReach - 0.5) / 1.5));
    }
    const landShare = Math.min(1, Math.max(0, -edgeSd / BACK_SHORE_SD));
    const base = SHELF_CLIFF_SD * landShare;
    const cliffReach = Math.max(0, excess - (CLIFF_FACE / TILE_HEIGHT) * landShare);
    const shore = Math.max(0, Math.min(cliffReach, (FOAM_SPARSE_BAND - base) / SHELF_NEAR_RATE));
    const reach = shore + (cliffReach - shore) * shelfWidthScale(uc, vc, excess);
    const deepen = Math.min(reach, SHELF_NEAR_TILES) * SHELF_NEAR_RATE
        + Math.max(0, reach - SHELF_NEAR_TILES) * SHELF_FAR_RATE;
    return base + deepen + (valueNoise(u + 17, v - 11) - 0.5) * 2 * SHELF_WOBBLE * Math.min(1, reach)
        + (valueNoise(u * 0.35 + 41, v * 0.35 - 23) - 0.5) * 2 * SHELF_FAR_WOBBLE
            * Math.min(1, Math.max(0, (reach - 0.5) / 1.5));
}

// The halo width's scale on the reach at `excess` tiles past the map edge
// point (uc, vc): low-frequency noise (contrast stretched, so the extremes
// are common rather than rare) near the edge, handing back to 1 by
// SHELF_WIDTH_FADE_TILES (monotonic in `excess`).
function shelfWidthScale(uc, vc, excess) {
    const n = valueNoise(uc * SHELF_WIDTH_FREQ + 13, vc * SHELF_WIDTH_FREQ + 29);
    const spread = Math.min(1, Math.max(-1, (n - 0.5) * 2 * SHELF_WIDTH_CONTRAST));
    const scale = 1 + spread * (spread < 0 ? SHELF_WIDTH_WIDEN : SHELF_WIDTH_NARROW);
    const hand = Math.min(1, Math.max(0, (excess - SHELF_NEAR_TILES) / (SHELF_WIDTH_FADE_TILES - SHELF_NEAR_TILES)));
    return scale + (1 - scale) * hand;
}

// An outer-shelf texel's class at world texel (x, y): the shelf paints only
// where it is shallower than the open sea's own stop at that texel; every
// other outer texel is left clear for the open sea, which paints the same
// stop plus the horizon's haze and sky-reflection courses (so no shelf
// trapezoid sits under the horizon band north of the island).
export function outerClass(cls, x, y) {
    if (cls < CLASS_WATER) return cls;
    const stop = cls - CLASS_WATER;
    return stop >= openSeaStopAt(openSeaDepthAt(x, y), bayer(x, y)) ? CLASS_NONE : cls;
}

// The signed distance at one texel (ox, oy in {0, 1}) of cell (c, r):
// bilinear between the cell centre and its neighbours, a quarter cell away.
// Only neighbours on the same side of the map edge count: an in-map cell
// keeps the field's raw distance (often far past its stop cap near the
// edge), so blending it into an outer-shelf texel would push that texel to
// the deepest stop and leave it clear, a 1-texel seam along the whole edge.
export function texelSd(coast, c, r, ox, oy) {
    const { cols, rows, depth, caps, outer } = coast;
    const self = r * cols + c;
    const own = depth[self];
    const side = outer[self];
    const at = (cc, rr) => {
        if (cc < 0 || rr < 0 || cc >= cols || rr >= rows) return own;
        const k = rr * cols + cc;
        return caps[k] && outer[k] === side ? depth[k] : own;
    };
    const nc = ox ? c + 1 : c - 1;
    const nr = oy ? r + 1 : r - 1;
    const top = own + (at(nc, r) - own) * 0.25;
    const below = at(c, nr);
    const bottom = below + (at(nc, nr) - below) * 0.25;
    return top + (bottom - top) * 0.25;
}

// Index the few authored features by tile so most sea texels take the fast path.
const bathyTiles = new Map();
for (const f of BATHYMETRY_FEATURES) {
    const points = f.points || [f.center];
    const r = f.r || Math.max(f.rx, f.ry);
    const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
    for (let v = Math.floor(Math.min(...ys) - r); v <= Math.max(...ys) + r; v++) {
        for (let u = Math.floor(Math.min(...xs) - r); u <= Math.max(...xs) + r; u++) {
            const key = v * 128 + u;
            if (!bathyTiles.has(key)) bathyTiles.set(key, []);
            bathyTiles.get(key).push(f);
        }
    }
}

export function bathyOffset(u, v) {
    const features = bathyTiles.get(Math.floor(v) * 128 + Math.floor(u));
    if (!features) return 0;
    let offset = 0;
    for (const f of features) {
        let d2 = Infinity;
        if (f.points) {
            for (let i = 1; i < f.points.length; i++) {
                const [x, y] = f.points[i - 1];
                const dx = f.points[i][0] - x, dy = f.points[i][1] - y;
                const t = clamp01(((u - x) * dx + (v - y) * dy) / (dx * dx + dy * dy));
                d2 = Math.min(d2, ((u - x - t * dx) ** 2 + (v - y - t * dy) ** 2) / (f.r * f.r));
            }
        } else {
            const du = u - f.center[0], dv = v - f.center[1];
            const angle = f.angle || 0, cs = Math.cos(angle), sn = Math.sin(angle);
            d2 = ((du * cs + dv * sn) / (f.rx || f.r)) ** 2 + ((dv * cs - du * sn) / (f.ry || f.r)) ** 2;
        }
        if (d2 < 1) offset += f.offset * (1 - d2) ** 2;
    }
    return offset;
}
