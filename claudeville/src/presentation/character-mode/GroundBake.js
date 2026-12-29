// GroundBake — the land surface as one art-directed bake (plan items 3.2,
// 3.3, 4.7 and the ground half of 4.2 in
// the Opus 5.5 aesthetic plan; W1.1 / W1.2 of the visual-ultimate plan).
//
// Replaces per-tile land stamping (square Wang cells stretched into the iso
// diamond, per-tile tone diamonds, 1×1 flecks, cube-shaped vegetation
// sprites) with a pixel bake at full world density (W1.1, X-5): every colour
// decision is made per world px (COLOR_TEXEL_W = 1) on the 2560 × 1280 ground
// canvas, while the published semantic fields (class field, puddle mask,
// ground weather field) keep their 2 × 1 grid (FIELD_TEXEL_W = 2), each
// coarse cell taking its right-hand fine sample (2c + 1, r) — the old texel
// centre's east side — with a material guard so a mixed land / water pair
// never wets the water. Per texel:
//   1. class field   grass / sand / dirt / yard / road / plaza from the tile
//                    sets, bilinear between tile centres, thresholded with an
//                    organic noise offset only where the ground is soft:
//                    earth shoulders and unpaved yards take 0.12–0.15 tiles
//                    of edge noise, laid stone (avenues 0.03, flag yards
//                    0.03, the plaza 0.02) runs true. Avenues carry no earth
//                    shoulder: they end at a kerb. Sand and the waterline
//                    come from Water's coast field (CoastField.js); a coast
//                    `bankZone` (E0) suppresses sand wherever the nearest
//                    shore is a bank face (read at the shore contact, so no
//                    strand sits on top of a quay, bank or headland).
//   2. paving units  laid stone is individual stones on one 2:1 lattice
//                    (TerrainTileset `stoneAt`): each stone has its body stop,
//                    a lit NW lip, a shaded SE lip, 1 px mortar joints, its
//                    own macro drift, 6 % hairline cracks and moss in the
//                    4-way joints near turf. The Command Plaza is a running
//                    bond with a cool-limestone share, forecourt flags and the
//                    octagonal fountain compass medallion; avenues are setts
//                    laid along each route (segmental fan courses on the civic
//                    arms, a worn centre line) behind 3 px jointed kerbs; the
//                    flag yards are dressed flags, the Forge yard basalt
//                    cobbles, the Mine / Harbor / Watchtower yards faceted
//                    scree and the Task board yard rutted earth. No Bayer
//                    static on stone (dither only at the AO collar's outer
//                    seam, the grass tuck and the sand / marsh seams).
//   3. soft grounds  dirt, earth and sand read the land Wang sheets as
//                    luminance sources in true 2:1 iso orientation, switched
//                    between variants along noise contours.
//   4. meadow        calm 3–5 tile macro sweeps (one ramp step either side of
//                    the mean, dithered only at their seams) with district
//                    warmth drift (drier by the workshops, lusher under the
//                    canopy) and the forest floor half a step darker; then
//                    authored inline stamps: Poisson-disc tufts by mowing
//                    zone, bramble / fern / clover shrubs and the OA-T3 edge
//                    vocabulary (blades over the path above, a crease and
//                    pebbles over the path below, dune tufts and a wrack line
//                    on the beach).
//   5. contact AO    ramp-step darkening outside building footprints (including
//                    authored plinth front edges for Command, Tavern, Forge,
//                    Archive and Portal, moved down to the foot of an E1
//                    footing), under tree crowns/World Ash root buttresses
//                    and props; on paving up to PAVING_AO_CAP (0.68, ~2.15
//                    ramp steps close to masonry).
//   6. thresholds    authored worn-earth corridors from each door along its
//                    frontage spur, lighter along the trodden centre line.
//   7. living ground (plan 5.1 and 5.4 of the Waking Isle plan) a chamfer
//                    distance from grass to the paths (5-10-11 weights on the
//                    1×1 lattice) and a crown field pushed downwind under
//                    every tree place clustered micro-detail: an unmown verge
//                    along every path, twigs, moss and needle duff under
//                    crowns, weeds at wall bases, rare meadow pockets; by
//                    season, autumn litter, dry-grass patches, spring petals,
//                    winter leaf mould.
//   8. decals        sparse clusters: meadow flower pockets, tufts, shrubs,
//                    bank reeds, pebbles.
//      W2.4 (four seasons): the turf ramp follows the season
//                    (`groundTurfFor`: dormant straw in winter, spring green
//                    once the blossom is out, half the meadow before it),
//                    autumn dry patches cover a third of the open meadow,
//                    autumn reeds go willow gold, spring brambles flower
//                    ivory, and the sunlit tuft tips publish the dawn dew's
//                    sites (`groundField.dewSites`).
//   9. footings (E1) each landmark's `footing` profile (buildingGrounding.js)
//                    paints its dais, terrace riser or rock headland under the
//                    sprite's front edges (or the drawn foot it authors), at
//                    most 10 rows tall; a dais stair may hang from the art's
//                    own gate steps.
//
// Registered as terrain bake pass 'ground-splat' (stage 'ground'). The result
// is cached here per season/ground stage/scenery/coast revision, so a terrain-cache rebake
// for any other reason reuses it. Zero per-frame cost; reduced-motion neutral
// (static); reads no phase, weather or camera — the grade owns time of day.
// The one exception is the winter ground (plan 5.2): the C-W2 ground
// history's snow bucket and frost re-tone a copy of the base bake (≤ 4 bakes
// a day), never the live weather.
//
// The bake runs in slices of at most GROUND_BAND_ROWS rows and
// GROUND_SLICE_MS of work, with quantized transient planes (Int16 coast
// distance, Uint8 chamfer and crown distance).
//
// Publishes `renderer.groundField` (class per 2×1 texel) for Water's coast
// pass and any later ground consumer, with `renderer.groundField.weather`
// (item 5: the RGBA8 ground weather field, layout in GroundWeatherField.js),
// and `renderer.groundPuddleMask` (5.2: the R8 puddle-site mask, one byte
// per 2×1 texel) for the puddle courses.

import { MAP_SIZE, TILE_WIDTH, TILE_HEIGHT } from '../../config/constants.js';
import { BUILDING_GROUNDING_PROFILES, FOOTING_MAX_ROWS } from '../../config/buildingGrounding.js';
import {
    AXIS_FRAME, MEDALLION_RAMP, STONE_LATTICES, STONE_ROLE, latticeHash, lipOffset, medallionAt, specularCorner,
    stoneAt, stoneRole,
} from './TerrainTileset.js';
import { buildingCenterToWorld, tileToWorld } from './Projection.js';
import { ashlarGrainStop, wallCourseStop } from './TerraceWallPattern.js';
import { ramp as packedRamp, stamp } from './WorldPixelStamp.js';
import { planeHeight, tileCoords } from './SurfaceProjection.js';
import { getCoastField } from './CoastField.js';
import { frostQuarterOf, frostRisingOf, snowBucketOf } from './GroundState.js';
import { TREE_SPRITES } from './FoliageRenderer.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import { lookStrength } from './LookStrengths.js';
import {
    BARE_CROWN_COVER, GROUND_WEATHER_COOL_SURFACE, GROUND_WEATHER_MIXED_SURFACE, GROUND_WEATHER_TEXEL_W,
    GROUND_WEATHER_X0, GROUND_WEATHER_Y0, groundWetRamp, packGroundWeather, validGroundWeather,
} from './GroundWeatherField.js';
import {
    GROUND_CLASS, COLOR_TEXEL_W, FIELD_TEXEL_W, HALF_W, HALF_H, GROUND_BAND_ROWS, GROUND_SLICE_MS, SD_SCALE,
    SD_UNVISITED, STOP_MASK, KERB_SHIFT, FOOTING_FLAG, WORN_FLAG, COOL_FLAG, S_GRASS, S_SAND, S_DIRT, S_ROAD,
    S_PLAZA, S_FLAG, S_GRAVEL, S_CINDER, S_EARTH, ramp, groundTurfFor, turfAt, rampTableFor, SURFACES,
    isPavingSurface, WORN_HALF_ROWS, TEXTURE_SOURCES, MACRO_GRAIN_SOURCES, M_YARD, M_ROAD, M_PLAZA, TILE_MASK,
    LAYERS, ROAD_THR, BAYER, hash2, vnoise, fbm, subSample, sweepGrid, sandWidthGrid, kerbBlocks, buildTileGrid,
    buildDriftGrid, bilin, readTextures, ROAD_FRAME_REACH, getRoadFrames, segDistance, wornCentreAt,
    buildOccluders, buildSunOccluders, sunShadeAt, plinthWorld, occlusionAt, buildWearSegments, segmentDistance,
    FORECOURT_REACH, buildYardPlan, chebyshevOut, roadMembership, CROWN_DIST_SCALE, crownFieldSlices,
} from './GroundInputs.js';
import {
    drawPavingDetails, chamferToPaths, drawLivingGround, DEW_SITE_SHARE, DEW_SITE_CAP, drawDecals, drawTufts,
    drawTransitions,
} from './GroundDecals.js';
import { bakeWinterGround, winterGroundBands, winterKeyOf, frostPatchStrength } from './GroundWinter.js';

export {
    GROUND_CLASS, GROUND_COLOR_TEXEL_W, GROUND_FIELD_TEXEL_W, GROUND_BAKE_BUDGET, GROUND_STOP_FLAGS, GROUND_TURF,
    groundTurfFor, TERRAIN_HAZE_COURSES, GRASS_GUST_RAMPS, GRASS_GUST_STOPS,
} from './GroundInputs.js';
export { GROUND_CHAMFER, AUTUMN_DRY_PATCH_ON, TUFTS, SHRUBS, EDGE_BLADES, DEW_SITE_CAP } from './GroundDecals.js';
export { snowRankLumas, bakeWinterGround } from './GroundWinter.js';

const ASHLAR = ramp('ashlar');
const CLIFF = ramp('cliff');
const TIDELINE = ramp('tideline');

// Every colour a texel can take is a stop of one of these ramps.
const R_GRASS = 0;
const R_GRASS_DRY = 1;
const R_GRASS_LUSH = 2;
const R_SAND = 3;
const R_DIRT = 4;
const R_ROAD = 5;
const R_PLAZA = 6;
const R_COOL = 7;
const R_CINDER = 8;
// W2.4 — the second turf set's grass ramps (a spring before the blossom).
const R_ALT_TURF = 9;

// C-02 (2026-11-21) — varied paving: civic stone takes moderate macro value
// drift (now per stone, sampled at its centre) so laid paving holds natural
// weathering within one stone family, and a tighter plinth contact-AO collar
// up to PAVING_AO_CAP (× 3.2 ≈ 2.15 ramp steps within 6–10 world px of masonry).
const PAVING_DRIFT_SHARE = 0.32;
const PAVING_AO_CAP = 0.68;

// W1.1 — body-stop weights per stone family (b ∈ {1, 2, 3}), measured on
// the real village so each family's mean luma (lips, mortar, kerbs, the
// medallion and AO included) stays within ~4 of v0.67.2's surface and the
// land mean within ~1 (the golden-hours noon gate allows 2.5): the plaza and
// its forecourt one notch under the spec's {5, 45, 50} %, the flag yards
// (once −0.55 steps) and the avenue setts (once −0.45) lower still.
const BODY_WEIGHTS = Object.freeze({
    plaza: Object.freeze([0.1, 0.5, 0.4]),
    forecourt: Object.freeze([0.05, 0.45, 0.5]),
    flag: Object.freeze([0.35, 0.45, 0.2]),
    sett: Object.freeze([0.35, 0.55, 0.1]),
});
const PLAZA_COOL_SHARE = 0.3;
const STONE_CRACK_SHARE = 0.06;
const STONE_SPECULAR_SHARE = 0.25;
// Moss in the 4-way mortar joints: near turf, elsewhere, and the flag
// yards' doubled share (a quieter, older pavement).
const MOSS_NEAR = 0.22;
const MOSS_FAR = 0.05;
const MOSS_NEAR_ROWS = 6;

const MEADOW_GRAIN_AMP = 0.26;
const STONE_GRAIN_AMP = 0.22;
// Marsh reed takes over sand where the bilinear freshwater share of the
// tile's depth caps (river 2, lagoon 3) does, its silt half a ramp step
// darker.
const FRESHWATER_CAP = 3;
const MARSH_OFFSET = -0.5;
const SURFACE_VARIANT_SCALE = 2.2;

// Kerb depth (rows inward from the road layer's edge).
const KERB_ROWS = 3;
// 5.4 — grass inside the forest floors sits half a ramp step darker.
const FOREST_FLOOR_STEP = 0.5;

// ---- W1.1 unit painters (scratch objects, no per-texel allocation) --------

const UNIT = { id: 0, lu: 0, lv: 0, col: 0, course: 0 };
// `lip`: 0 body, 1 lit lip, 2 shaded lip, 3 mortar (the debug stone map).
const PAVE = { ramp: 0, stop: 0, cross: false, lip: 0 };

function bodyStop(h, w) {
    return h < w[0] ? 1 : h < w[0] + w[1] ? 2 : 3;
}

// One stone texel on lattice L at row-unit point (s, t) in `frame`, written
// into PAVE: the stone's family ramp, its stop and whether the texel is a
// 4-way mortar cross. `drift` is the macro value at the stone's centre.
// Independent per-stone draws: h0 the body stop, h1 the worn lift and the
// crack's place, h2 crack / specular corner / crown speck, g the cool
// family and the glancing lips.
function stoneTexel(s, t, L, frame, salt, weights, ramp, coolShare, mortarRamp, drift, worn, grainZ = 0) {
    stoneAt(s, t, L, salt, UNIT);
    const role = stoneRole(UNIT.lu, UNIT.lv, L);
    PAVE.cross = role === STONE_ROLE.CROSS;
    if (role <= STONE_ROLE.CROSS) {
        PAVE.ramp = mortarRamp;
        PAVE.stop = worn ? 1 : 0;
        PAVE.lip = 3;
        return PAVE;
    }
    const id = UNIT.id;
    const h0 = (id & 0xffff) / 65536;
    const h1 = ((id >>> 16) & 0xff) / 256;
    const h2 = (id >>> 24) / 256;
    const g = latticeHash(UNIT.col, UNIT.course, salt + 7);
    const gBits = (g * 65536) | 0;
    const bodyBase = bodyStop(h0, weights) + drift * PAVING_DRIFT_SHARE + (worn && h1 < 0.6 ? 1 : 0);
    let b = Math.round(bodyBase);
    b = b < 1 ? 1 : b > 3 ? 3 : b;
    PAVE.ramp = coolShare > 0 && g < coolShare ? R_COOL : ramp;
    PAVE.lip = 0;
    // Hairline crack: a 3-texel mortar notch from the low-s corner along +s.
    if (h2 < STONE_CRACK_SHARE) {
        const cv = 2 + Math.floor(h1 * Math.max(1, L.sv - 4));
        if (UNIT.lv >= cv && UNIT.lv < cv + 1 && UNIT.lu < 4) {
            PAVE.ramp = mortarRamp;
            PAVE.stop = 0;
            PAVE.lip = 3;
            return PAVE;
        }
    }
    if (role === STONE_ROLE.BODY) {
        // A worn sett's crown speck: one lit texel at its centre.
        if (worn && h2 > 0.8 && UNIT.lu >= L.su / 2 && UNIT.lu < L.su / 2 + 1 && UNIT.lv >= L.sv / 2 && UNIT.lv < L.sv / 2 + 1) {
            PAVE.stop = 4;
            return PAVE;
        }
        if (grainZ !== 0) {
            let bg = Math.round(bodyBase + grainZ * STONE_GRAIN_AMP);
            PAVE.stop = bg < 1 ? 1 : bg > 3 ? 3 : bg;
            return PAVE;
        }
        PAVE.stop = b;
        return PAVE;
    }
    if (h2 >= 0.75 - STONE_SPECULAR_SHARE && h2 < 0.75 && specularCorner(UNIT.lu, UNIT.lv, L, frame)) {
        PAVE.stop = Math.min(4, b + 2);
        PAVE.lip = 1;
        return PAVE;
    }
    const offset = lipOffset(role, frame, (gBits & 1) !== 0, (gBits & 2) !== 0);
    PAVE.stop = b + offset;
    PAVE.lip = offset > 0 ? 1 : offset < 0 ? 2 : 0;
    return PAVE;
}

// The macro drift at the centre of the stone UNIT holds, for a lattice laid
// along the axes (frame null) or along route segment `seg`.
function stoneDrift(drift, L, seg) {
    const sc = (UNIT.col + 0.5) * L.su - (UNIT.course & 1) * L.bondU;
    const tc = (UNIT.course + 0.5) * L.sv;
    if (!seg) return bilin(drift, sc / 32, tc / 32);
    const along = sc / 32 - seg.s0;
    const across = tc / 32;
    return bilin(drift, seg.ax + along * seg.du - across * seg.dv, seg.ay + along * seg.dv + across * seg.du);
}

// Faceted scree (gravel yards): one chip per 8 × 3 px cell (two, all 3 × 2,
// by the Mine), its top row road[3], body road[2], the row under it road[0];
// the bed between chips road[1].
function screeStop(col, row, dense) {
    const cx = col >> 3;
    const cy = Math.floor(row / 3);
    let under = false;
    for (let dy = 0; dy >= -1; dy--) {
        const yy = cy + dy;
        const chips = dense ? 2 : 1;
        for (let j = 0; j < chips; j++) {
            const big = dense || hash2(cx, yy, 1801 + j * 7) < 0.4;
            const w = big ? 3 : 2;
            const h = big ? 2 : 1;
            const px = cx * 8 + Math.floor(hash2(cx, yy, 1803 + j * 7) * (9 - w));
            const py = yy * 3 + Math.floor(hash2(cx, yy, 1805 + j * 7) * (4 - h));
            if (col < px || col >= px + w) continue;
            if (row >= py && row < py + h) return row === py ? 3 : 2;
            if (row === py + h) under = true;
        }
    }
    return under ? 0 : 1;
}

// Basalt cobbles (the Forge yard): Voronoi cells on a jittered 7 × 5-row
// grid; a 1-row edge is mortar, the edge toward the key one stop lit, the
// far edge one stop shaded; 8 % soot pockets; rust dust by the Forge door.
const COBBLE = { id: 0, edge: 0, face: 0 };
function cobbleAt(U, V) {
    const cx = Math.floor(U / 7);
    const cy = Math.floor(V / 5);
    let d1 = Infinity;
    let d2 = Infinity;
    let p1x = 0, p1y = 0, p2x = 0, p2y = 0, g1x = 0, g1y = 0;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            const gx = cx + dx;
            const gy = cy + dy;
            const sx = gx * 7 + 3.5 + (hash2(gx, gy, 1901) - 0.5) * 5;
            const sy = gy * 5 + 2.5 + (hash2(gx, gy, 1903) - 0.5) * 5;
            const d = (U - sx) * (U - sx) + (V - sy) * (V - sy);
            if (d < d1) {
                d2 = d1; p2x = p1x; p2y = p1y;
                d1 = d; p1x = sx; p1y = sy; g1x = gx; g1y = gy;
            } else if (d < d2) {
                d2 = d; p2x = sx; p2y = sy;
            }
        }
    }
    const nx = p2x - p1x;
    const ny = p2y - p1y;
    const len = Math.hypot(nx, ny) || 1;
    COBBLE.edge = (d2 - d1) / (2 * len);
    COBBLE.id = Math.floor(hash2(g1x, g1y, 1907) * 4294967296) >>> 0;
    // The edge's outward normal (toward the neighbour) against the key.
    const f = (nx * -3 + ny * -1) / (len * Math.sqrt(10));
    COBBLE.face = f > 0.3 ? 1 : f < -0.3 ? -1 : 0;
    return COBBLE;
}

// Contact AO in whole ramp steps. Bayer only at the collar's outer seam
// (half a step either side of the first step), never across the collar.
const AO_SEAM_LO = 0.3;
const AO_SEAM_HI = 0.7;
function aoStepRound(aoSteps, dither) {
    return Math.round(aoSteps > AO_SEAM_LO && aoSteps < AO_SEAM_HI ? aoSteps + dither * 0.8 : aoSteps);
}

// ---- bake -----------------------------------------------------------------

// E0 — whether the shore nearest a strand texel (tile coords, `sd` its coast
// distance, ≤ 0 on land) is a bank: walks down the coast field's gradient to
// the contour and reads the bank zone of the tiles there (the contour's own
// tile, and the one a third of a tile seaward, which the classifier marks).
const SHORE_PROBE = 0.04;
function shoreBanked(coast, bankZone, tx, ty, sd) {
    const N = MAP_SIZE;
    const gx = coast.signedDistance(tx + SHORE_PROBE, ty) - coast.signedDistance(tx - SHORE_PROBE, ty);
    const gy = coast.signedDistance(tx, ty + SHORE_PROBE) - coast.signedDistance(tx, ty - SHORE_PROBE);
    const g = Math.hypot(gx, gy);
    if (!(g > 1e-6)) return false;
    const ux = gx / g;
    const uy = gy / g;
    const reach = sd < 0 ? -sd : 0;
    for (let k = 0; k < 2; k++) {
        const d = reach + k * 0.34;
        const x = Math.round(tx + ux * d);
        const y = Math.round(ty + uy * d);
        if (x >= 0 && y >= 0 && x < N && y < N && bankZone[y * N + x] !== 0) return true;
    }
    return false;
}

function groundFieldFrom({ bounds, cols, rows, texelW, classes, weather, dewSites }) {
    return {
        bounds,
        cols,
        rows,
        texelW,
        classes,
        // GroundWeatherField.js: the RGBA8 weather field on this grid.
        weather,
        // W2.4 — the dawn dew's sites (`dewSitesFrom`; SeasonalAmbience
        // `drawDawnDew`), or undefined on a bake from before them.
        dewSites,
        CLASS: GROUND_CLASS,
        classAt(worldX, worldY) {
            const col = Math.floor((worldX - bounds.x) / texelW);
            const row = Math.floor(worldY - bounds.y);
            if (col < 0 || row < 0 || col >= cols || row >= rows) return GROUND_CLASS.NONE;
            return classes[row * cols + col];
        },
    };
}

/**
 * W2.4 — the dawn dew's sites from the tuft pass's candidate texel indices
 * (`cols` wide, the lattice at world (x0, y0)): deduplicated, kept by a fixed
 * hash at DEW_SITE_SHARE, evenly thinned to DEW_SITE_CAP, as
 * `{ points: Int16Array [x, y, …] world px, share }` where `share` is the
 * kept share of every candidate (SeasonalAmbience scales its odds by it).
 * Null when there are none.
 */
function dewSitesFrom(candidates, cols, x0, y0) {
    if (!candidates?.length) return null;
    const kept = [];
    for (const i of candidates) {
        const col = i % cols;
        const row = (i - col) / cols;
        if (hash2(col, row, 2401) < DEW_SITE_SHARE) kept.push(i);
    }
    if (!kept.length) return null;
    const unique = Int32Array.from(kept).sort();
    let n = 0;
    for (let k = 0; k < unique.length; k++) if (k === 0 || unique[k] !== unique[k - 1]) unique[n++] = unique[k];
    const count = Math.min(n, DEW_SITE_CAP);
    const points = new Int16Array(count * 2);
    for (let k = 0; k < count; k++) {
        const i = unique[count < n ? Math.floor(k * n / count) : k];
        const col = i % cols;
        points[k * 2] = x0 + col;
        points[k * 2 + 1] = y0 + (i - col) / cols;
    }
    return { points, share: DEW_SITE_SHARE * count / n };
}

function validDewSites(sites) {
    return sites?.points instanceof Int16Array && sites.points.length % 2 === 0 && sites.points.length <= DEW_SITE_CAP * 2
        && Number.isFinite(sites.share) && sites.share > 0 && sites.share <= 1;
}

// `withWeather`: build the ground weather field (GroundWeatherField.js) in
// the same pass. Only on first need (groundWeatherWanted): at looks 0 nothing
// of it is allocated, baked or saved. `options.debug` also returns the
// per-texel stone map (tests and tools only).
export function bakeGround(r, withWeather = false, options = {}) {
    const bands = groundBands(r, withWeather, options);
    let step = bands.next();
    while (!step.done) step = bands.next();
    return step.value;
}

// A column through an isometric tile spans two straight edges. Copy the
// original ground and its semantic fields upwards together, back to front.
// Positive rises let each column read ahead of its writes, without a second bake.
function* terraceBands(registry, pixels, pass) {
    const { cols, rows, x0, y0, surfaces, stepBuf, aoBuf, sdBuf, due, ashlarGrain = null } = pass;
    const tops = registry.surfaces.filter(s => s.kind !== 'water' && s.id !== 0)
        .map(surface => ({ surface, ...tileCoords(surface.tile) }))
        .sort((a, b) => a.tx + a.ty - b.tx - b.ty);
    const rgba = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length / 4);
    for (const { surface, tx, ty } of tops) {
        const { x, y } = tileToWorld(tx, ty);
        for (let dx = -HALF_W; dx < HALF_W; dx++) {
            const col = x + dx - x0;
            const q = (dx + 0.5) / HALF_W;
            const span = HALF_H * (1 - Math.abs(q));
            const start = y - y0 - span, end = y - y0 + span;
            const backH = planeHeight(surface.plane16, Math.max(0, q), Math.max(0, -q));
            const a = 1 + Math.min(0, q), b = 1 - Math.max(0, q);
            const frontH = planeHeight(surface.plane16, a, b);
            const lip = Math.ceil(end - frontH - 0.5);
            const edgeRow = Math.ceil(end - 0.5) - 1;
            if (edgeRow < 0 || edgeRow >= rows) continue;
            let previous = -1;
            for (let srcRow = Math.max(0, Math.ceil(start - 0.5)); srcRow <= edgeRow; srcRow++) {
                const fraction = (srcRow + 0.5 - start) / (end - start);
                const lift = Math.round(backH + fraction * (frontH - backH));
                const row = srcRow - lift;
                const src = srcRow * cols + col, dest = row * cols + col;
                if (row < 0 || surfaces[src] === 255) continue;
                rgba[dest] = rgba[src];
                surfaces[dest] = surfaces[src]; stepBuf[dest] = stepBuf[src];
                aoBuf[dest] = aoBuf[src]; sdBuf[dest] = sdBuf[src];
                if (previous >= 0 && row > previous + 1) {
                    const riser = 4 * (dest - cols);
                    pixels.set(ASHLAR[2], riser);
                    pixels[riser + 3] = 255;
                    surfaces[dest - cols] = S_FLAG;
                }
                previous = row;
            }
            const east = q > 0;
            const nx = tx + Number(east), ny = ty + Number(!east);
            const adjacent = nx < MAP_SIZE && ny < MAP_SIZE
                ? registry.aggregateHeightAt(nx, ny, a - Number(east), b - Number(!east)) : 0;
            if (adjacent >= frontH || surfaces[edgeRow * cols + col] === 255) continue;
            const last = Math.min(rows, Math.ceil(end - adjacent - 0.5));
            for (let row = Math.max(0, lip); row < last; row++) {
                const course = row - lip;
                // Dressed courses take the NB3 ashlar face grain (world px, so
                // neighbouring tiles' faces carry on); joints and lips never move.
                const stop = ashlarGrainStop(wallCourseStop(x + dx, course, last - lip, east), ashlarGrain, x + dx, row + y0);
                const i = row * cols + col, color = ASHLAR[stop];
                pixels[4*i] = color[0]; pixels[4*i+1] = color[1]; pixels[4*i+2] = color[2]; pixels[4*i+3] = 255;
                surfaces[i] = S_FLAG; stepBuf[i] = FOOTING_FLAG; sdBuf[i] = -1; aoBuf[i] = 255;
            }
        }
        if (due()) yield;
    }
}

// Reassert the raised pools after CoastBake. HighlandMasonry paints the
// sea cliffs with the same sloped faces as their walkable approaches.
export function drawRaisedCoast(ctx, registry) {
    if (!registry) return;
    const neighborHeight = (x, y) => x < 0 || y < 0 || x >= MAP_SIZE || y >= MAP_SIZE ? 0 : registry.aggregateHeightAt(x, y);
    const raised = registry.surfaces.filter(s => s.kind === 'water' && s.plane16[0] > 0)
        .map(s => ({ s, ...tileCoords(s.tile) })).sort((a, b) => a.tx + a.ty - b.tx - b.ty);
    const stone = packedRamp('ashlar'), pool = packedRamp('shallowWater');
    for (const { s, tx, ty } of raised) {
        const h = planeHeight(s.plane16);
        const center = tileToWorld(tx, ty);
        const layer = stamp(center.x - HALF_W, center.y - HALF_H - h, TILE_WIDTH, TILE_HEIGHT + h + 1);
        for (let dx = -HALF_W; dx < HALF_W; dx++) {
            const x = center.x + dx, east = dx >= 0;
            const span = HALF_H * (1 - Math.abs((dx + 0.5) / HALF_W));
            const top = Math.ceil(center.y - span - h - 0.5);
            const front = Math.ceil(center.y + span - h - 0.5);
            const lower = neighborHeight(tx + Number(east), ty + Number(!east));
            const end = Math.ceil(center.y + span - lower - 0.5);
            const backExposed = neighborHeight(tx - Number(!east), ty - Number(east)) < h;
            for (let y = top; y < Math.max(front, end); y++) {
                const row = y - front;
                let color;
                if (row < 0) {
                    const rim = (y === top && backExposed) || (y === front - 1 && lower < h);
                    color = rim ? stone[5] : pool[Number(((x >> 2) + 3 * y) % 11 === 0)];
                } else color = stone[wallCourseStop(x, row, end - front, east)];
                layer.dot(x, y, color);
            }
        }
        layer.draw(ctx);
    }
}

// The same bake as a generator of labelled slices (each `next()` one slice;
// the value names the pass it paused in) — the off-frame path and its tests.
export function groundBakeSlices(r, withWeather = false, options = {}) {
    return groundBands(r, withWeather, options);
}

// The base bake in slices: yields between row bands and inside its later
// passes, returns the bake. `ms` counts only the time spent baking.
function* groundBands(r, withWeather = false, options = {}) {
    let busy = 0;
    let started = performance.now();
    const clock = { start: started, slices: 1, maxMs: 0 };
    const pause = () => {
        const now = performance.now();
        busy += now - started;
        if (now - clock.start > clock.maxMs) clock.maxMs = now - clock.start;
    };
    const resume = () => { started = clock.start = performance.now(); clock.slices++; };
    const due = () => performance.now() - clock.start >= GROUND_SLICE_MS;
    // Drives an inner pass generator, pausing the busy clock at its yields.
    const run = function* (gen, label) {
        let step = gen.next();
        while (!step.done) { pause(); yield typeof step.value === 'string' ? `${label}:${step.value}` : label; resume(); step = gen.next(); }
        return step.value;
    };
    // The bake's large typed planes, accounted as they are held and let go.
    const mem = { live: 0, peak: 0 };
    const hold = (buf) => {
        mem.live += buf.byteLength;
        if (mem.live > mem.peak) mem.peak = mem.live;
        return buf;
    };
    const drop = (buf) => { if (buf) mem.live -= buf.byteLength; return null; };

    const N = MAP_SIZE;
    const x0 = -N * HALF_W;
    const y0 = -HALF_H;
    const w = N * TILE_WIDTH;
    const h = N * TILE_HEIGHT;
    const cols = w / COLOR_TEXEL_W;
    const rows = h;
    const fcols = w / FIELD_TEXEL_W;
    // Setup: each one-off input step ends its own slice (a cold module or a
    // cold coast field makes them the bake's longest single steps).
    const setupDone = function* (label) { pause(); yield `setup:${label}`; resume(); };
    const coast = getCoastField(r);
    yield* setupDone('coast');
    // E0 — the coast's bank zones (CoastBake, once it publishes them).
    const bankZone = coast.bankZone instanceof Uint8Array && coast.bankZone.length === N * N ? coast.bankZone : null;
    const { code, yardSurface, yardCool } = buildTileGrid(r);
    const mask = new Uint8Array(N * N);
    for (let i = 0; i < mask.length; i++) mask[i] = TILE_MASK[code[i]];
    yield* setupDone('tiles');
    const drift = buildDriftGrid(r);
    yield* setupDone('drift');
    const textures = yield* run(readTextures(r, due), 'setup:textures');
    const macroPlates = textures.macro || {};
    // v0.76 B4 — the coast pass (stage 'coast', after this one) grains its
    // dressed quay faces with the same ashlar plate.
    r._terrainMacroPlates = macroPlates;
    yield* setupDone('textures');
    const occluders = buildOccluders(r);
    yield* setupDone('occluders');
    const wear = buildWearSegments(r);
    const yardPlan = buildYardPlan(r);
    const frames = getRoadFrames();
    yield* setupDone('routes');
    const sweep = sweepGrid();
    const sandGrid = sandWidthGrid();
    const kerbRuns = kerbBlocks();
    yield* setupDone('noise');
    const season = r._terrainSeason || 'summer';
    const winter = season === 'winter';
    // W2.4 — the season's turf and the colours it gives the grass ramps.
    const turf = groundTurfFor(season, r._terrainPhenology || null);
    const rampTable = rampTableFor(turf);
    // 1 where the tile's depth cap is a river's or lagoon's (land inherits
    // the cap of water within a tile), sampled bilinearly for the marsh bank.
    const freshwater = new Float32Array(N * N);
    for (let i = 0; i < freshwater.length; i++) freshwater[i] = coast.caps?.[i] <= FRESHWATER_CAP ? 1 : 0;
    // The Task board's ruts run along its frontage spur.
    const rutSegs = [];
    for (const list of wear) for (const s of list || []) if (s.type === 'taskboard' && !rutSegs.includes(s)) rutSegs.push(s);

    let image = new ImageData(w, h);
    hold(image.data);
    const D = image.data;
    const surfaces = hold(new Uint8Array(cols * rows).fill(255));
    let sdBuf = hold(new Int16Array(cols * rows).fill(SD_UNVISITED));
    const aoBuf = hold(new Uint8Array(cols * rows));
    // Ramp stop index per texel (and the kerb / footing flags), so the
    // living-ground pass can re-tone grass on the same value ladder.
    const stepBuf = hold(new Uint8Array(cols * rows));
    const unitMap = options.debug ? new Uint32Array(cols * rows) : null;
    const moss = [];
    const mossScale = winter ? 0.5 : 1;
    yield* setupDone('planes');

    for (let row = 0; row < rows; row++) {
        if (row > 0 && (row % GROUND_BAND_ROWS === 0 || due())) { pause(); yield 'base'; resume(); }
        const sy = y0 + row + 0.5;
        const sxLo = Math.max(-HALF_W - 2 * sy, 2 * sy - TILE_WIDTH * (N - 0.5));
        const sxHi = Math.min(HALF_W + 2 * sy, TILE_WIDTH * (N - 0.5) - 2 * sy);
        if (sxHi < sxLo) continue;
        const cLo = Math.max(0, Math.floor(sxLo - x0 - 0.5) - 1);
        const cHi = Math.min(cols - 1, Math.ceil(sxHi - x0 - 0.5) + 1);
        const rowBase = row * cols;
        for (let col = cLo; col <= cHi; col++) {
            const sx = x0 + col + 0.5;
            const tx = sx / TILE_WIDTH + sy / TILE_HEIGHT;
            const ty = sy / TILE_HEIGHT - sx / TILE_WIDTH;
            if (tx < -0.5 || ty < -0.5 || tx >= N - 0.5 || ty >= N - 0.5) continue;
            const ti = rowBase + col;

            // Waterline from Water's coast field. Water pixels belong to the
            // coast pass; the dry sand runs 0.3 tile under its waterline so
            // the two never gap.
            const sd = coast.signedDistance(tx, ty);
            const sq = Math.round(sd * SD_SCALE);
            sdBuf[ti] = sd > 0 ? (sq < 1 ? 1 : sq > 32767 ? 32767 : sq) : (sq < -32767 ? -32767 : sq > 0 ? 0 : sq);
            if (sd > 0.3) continue;

            const ix = Math.floor(tx);
            const iy = Math.floor(ty);
            const fx = tx - ix;
            const fy = ty - iy;
            const x0i = ix < 0 ? 0 : ix;
            const x1i = ix + 1 > N - 1 ? N - 1 : ix + 1;
            const y0i = iy < 0 ? 0 : iy;
            const y1i = iy + 1 > N - 1 ? N - 1 : iy + 1;
            const i00 = y0i * N + x0i;
            const i10 = y0i * N + x1i;
            const i01 = y1i * N + x0i;
            const i11 = y1i * N + x1i;
            const m00 = mask[i00];
            const m10 = mask[i10];
            const m01 = mask[i01];
            const m11 = mask[i11];
            const any = m00 | m10 | m01 | m11;
            const all = m00 & m10 & m01 & m11;
            const w00 = (1 - fx) * (1 - fy);
            const w10 = fx * (1 - fy);
            const w01 = (1 - fx) * fy;
            const w11 = fx * fy;
            let edgeNoise = -1;

            let surface = S_GRASS;
            let lip = 0;
            let tuck = 0;
            // E0 — no beach where a bank face stands: the texel's own tile
            // or the bank zone of its nearest shore contact (W1 council fix:
            // a strand texel half a tile inland rounds to a tile the contour
            // never touches, and laid a sand strip on top of the face).
            // Inside the diamond Math.round(tx | ty) is always a tile index.
            const tileI = Math.round(ty) * N + Math.round(tx);
            const banked = bankZone !== null && sd > -1
                && (bankZone[tileI] !== 0 || (sd > -0.85 && shoreBanked(coast, bankZone, tx, ty, sd)));
            if (!banked && sd > -0.85) {
                const sandWidth = 0.18 + 0.5 * subSample(sandGrid, tx, ty);
                const jitter = (hash2(col, row, 5) - 0.5) * 0.05;
                if (sd > 0 || sd > -sandWidth + jitter) surface = S_SAND;
                else if (sd > -sandWidth - 0.08) tuck = 1;
            }

            let vRoad = 2;
            let gRoadX = 0;
            let gRoadY = 0;
            let plazaShare = 0;
            let yardBest = -1;
            for (let li = 0; li < LAYERS.length; li++) {
                const L = LAYERS[li];
                if (!(any & L.bit)) continue;
                let amp = L.amp;
                let jit = L.jitter;
                if (L.surface < 0) {
                    // Yard: the material of the strongest yard corner.
                    let bestW = -1;
                    if ((m00 & M_YARD) && w00 > bestW) { yardBest = i00; bestW = w00; }
                    if ((m10 & M_YARD) && w10 > bestW) { yardBest = i10; bestW = w10; }
                    if ((m01 & M_YARD) && w01 > bestW) { yardBest = i01; bestW = w01; }
                    if ((m11 & M_YARD) && w11 > bestW) { yardBest = i11; bestW = w11; }
                    if (yardSurface[yardBest] === S_FLAG) { amp = L.pavedAmp; jit = 0; }
                }
                let v;
                if (all & L.bit) {
                    v = 1;
                } else {
                    const b00 = m00 & L.bit ? 1 : 0;
                    const b10 = m10 & L.bit ? 1 : 0;
                    const b01 = m01 & L.bit ? 1 : 0;
                    const b11 = m11 & L.bit ? 1 : 0;
                    v = b00 * w00 + b10 * w10 + b01 * w01 + b11 * w11;
                    if (L.bit === M_PLAZA) plazaShare = v;
                    if (edgeNoise < 0) edgeNoise = fbm(tx * 1.7, ty * 1.7, 11);
                    const n = li & 1 ? 1 - edgeNoise : edgeNoise;
                    v += (n - 0.5) * 2 * amp + (jit ? (hash2(col, row, 6) - 0.5) * 2 * jit : 0);
                    if (L.bit === M_ROAD) {
                        vRoad = v;
                        gRoadX = (b10 - b00) * (1 - fy) + (b11 - b01) * fy;
                        gRoadY = (b01 - b00) * (1 - fx) + (b11 - b10) * fx;
                    }
                }
                if (L.bit === M_PLAZA && all & L.bit) plazaShare = 1;
                if (v > L.thr) {
                    surface = L.surface < 0 ? yardSurface[yardBest] : L.surface;
                    lip = v - L.thr < 0.06 ? 1 : 0;
                    tuck = 0;
                } else if (L.thr - v < 0.07 && (surface === S_GRASS || surface === S_SAND)) {
                    tuck = 1;
                }
            }

            // Worn-to-the-door thresholds.
            let wearStep = 0;
            const wb = wear[tileI];
            if (wb) {
                let dmin = 9;
                let paved = false;
                for (let k = 0; k < wb.length; k++) {
                    const d = segmentDistance(wb[k], tx, ty);
                    if (d < dmin) { dmin = d; paved = wb[k].paved; }
                }
                const half = 0.28 + (vnoise(tx * 2.3, ty * 2.3, 31) - 0.5) * 0.14;
                if (dmin < half) {
                    if (!paved && (surface === S_GRASS || surface === S_SAND)) surface = S_DIRT;
                    wearStep = dmin < 0.1 ? 0.9 : 0.35;
                    tuck = 0;
                } else if (dmin < half + 0.07 && surface === S_GRASS) {
                    tuck = 1;
                }
            }

            // Contact AO.
            const ob = occluders[tileI];
            const ao = ob ? occlusionAt(ob, tx, ty) : 0;
            aoBuf[ti] = Math.round(ao * 255);

            const macro = drift.value[i00] * w00 + drift.value[i10] * w10 + drift.value[i01] * w01 + drift.value[i11] * w11;
            // Leave the entire shore band, including dressed banks, alone.
            const quiet = sd < -1 ? drift.frontage[i00] * w00 + drift.frontage[i10] * w10
                + drift.frontage[i01] * w01 + drift.frontage[i11] * w11 : 0;
            const dither = BAYER[(row & 1) * 2 + (col & 1)];
            let rampId;
            let k;
            let flags = 0;
            let wornBand = false;

            if (surface === S_GRASS) {
                // 2.6 — calm macro sweeps: one step either side of the mean,
                // dithered only within 0.06 of a sweep seam; P1-A subtly
                // modulates the sweep with the 4x4-tile seamless meadow grain.
                const forestW = drift.forest[i00] * w00 + drift.forest[i10] * w10 + drift.forest[i01] * w01 + drift.forest[i11] * w11;
                const meadowPlate = macroPlates.meadow;
                const meadowGrain = meadowPlate
                    ? meadowPlate[((Math.floor(ty * 32) & 127) << 7) | (Math.floor(tx * 32) & 127)] * MEADOW_GRAIN_AMP
                    : 0;
                // The forest floor shifts the sweeps half a step darker.
                const detail = 1 - 0.7 * quiet;
                let q = subSample(sweep, tx, ty) + macro * 0.5 - FOREST_FLOOR_STEP * forestW + meadowGrain * detail;
                q = q < -1 ? -1 : q > 1 ? 1 : q;
                const aq = q < 0 ? -q : q;
                const qStep = Math.round(aq - 0.5 < 0.06 && aq - 0.5 > -0.06 ? q + dither * 0.16 * detail : q);
                const aoSteps = ao * 3.2;
                const kRaw = 2 + qStep + wearStep - tuck * 0.8;
                k = Math.round(kRaw + (tuck ? dither : 0)) - aoStepRound(aoSteps, dither);
                k = k < 0 ? 0 : k > 4 ? 4 : k;
                const wRaw = drift.warm[i00] * w00 + drift.warm[i10] * w10 + drift.warm[i01] * w01 + drift.warm[i11] * w11;
                const warmth = wRaw + (Math.abs(Math.abs(wRaw) - 0.42) < 0.05 ? dither * 0.14 : 0);
                rampId = warmth > 0.42 ? R_GRASS_DRY : warmth < -0.42 ? R_GRASS_LUSH : R_GRASS;
                if (turf.alt && turfAt(turf, tx, ty, col, row) === turf.alt) rampId += R_ALT_TURF;
            } else if (surface === S_ROAD || surface === S_PLAZA || surface === S_FLAG) {
                const U = sx / 2 + sy;
                const V = sy - sx / 2;
                let worn = false;
                let mossShare = 1;
                let medallion = -1;
                const stonePlate = surface === S_PLAZA ? macroPlates.plaza : macroPlates.cobble;
                const stoneGrainZ = stonePlate
                    ? stonePlate[((Math.floor(ty * 32) & 127) << 7) | (Math.floor(tx * 32) & 127)] * (1 - 0.6 * quiet)
                    : 0;
                if (surface === S_PLAZA) {
                    // W2.4 — an avenue's worn centre band crossing the plaza
                    // (for the winter re-tone only; the stones stay laid).
                    wornBand = wornCentreAt(frames, tileI, tx, ty);
                    if (yardPlan.medallion) medallion = medallionAt(tx - yardPlan.medallion.x, ty - yardPlan.medallion.y);
                    if (medallion >= 0) {
                        PAVE.ramp = (medallion >> 4) === MEDALLION_RAMP.COOL ? R_COOL : R_PLAZA;
                        PAVE.stop = medallion & 15;
                        PAVE.cross = false;
                    } else if (yardPlan.forecourt && chebyshevOut(yardPlan.forecourt, tx, ty) <= FORECOURT_REACH) {
                        const L = STONE_LATTICES.forecourt;
                        stoneAt(U, V, L, 2301, UNIT);
                        stoneTexel(U, V, L, AXIS_FRAME, 2301, BODY_WEIGHTS.forecourt, R_PLAZA, 0, R_PLAZA, stoneDrift(drift.value, L, null), false, stoneGrainZ);
                    } else {
                        const L = STONE_LATTICES.plaza;
                        stoneAt(U, V, L, 2311, UNIT);
                        stoneTexel(U, V, L, AXIS_FRAME, 2311, BODY_WEIGHTS.plaza, R_PLAZA, PLAZA_COOL_SHARE, R_PLAZA, stoneDrift(drift.value, L, null), false, stoneGrainZ);
                    }
                } else if (surface === S_FLAG) {
                    const L = STONE_LATTICES.flag;
                    const cool = yardBest >= 0 && yardCool[yardBest] ? R_COOL : R_PLAZA;
                    stoneAt(U, V, L, 2321, UNIT);
                    stoneTexel(U, V, L, AXIS_FRAME, 2321, BODY_WEIGHTS.flag, cool, 0, cool, stoneDrift(drift.value, L, null), false, stoneGrainZ);
                    mossShare = 2;
                } else {
                    // Setts in the nearest route's own frame.
                    const L = STONE_LATTICES.sett;
                    const cb = tileI * 3;
                    let seg = null;
                    let best = ROAD_FRAME_REACH;
                    for (let c = 0; c < 3; c++) {
                        const si = frames.cand[cb + c];
                        if (si < 0) break;
                        const d = segDistance(frames.segs[si], tx, ty);
                        if (d < best) { best = d; seg = frames.segs[si]; }
                    }
                    if (seg) {
                        const px = tx - seg.ax;
                        const py = ty - seg.ay;
                        const s = (seg.s0 + px * seg.du + py * seg.dv) * 32;
                        let t = (py * seg.du - px * seg.dv) * 32;
                        worn = seg.avenue && (t < 0 ? -t : t) <= WORN_HALF_ROWS;
                        wornBand = worn;
                        if (seg.fan) {
                            const m = ((s % 48) + 48) % 48 - 24;
                            t -= 0.08 * m * m / 24;
                        }
                        stoneAt(s, t, L, 2331, UNIT);
                        stoneTexel(s, t, L, seg.frame, 2331, BODY_WEIGHTS.sett, R_ROAD, 0, R_ROAD, stoneDrift(drift.value, L, seg), worn, stoneGrainZ);
                    } else {
                        stoneAt(U, V, L, 2331, UNIT);
                        stoneTexel(U, V, L, AXIS_FRAME, 2331, BODY_WEIGHTS.sett, R_ROAD, 0, R_ROAD, stoneDrift(drift.value, L, null), false, stoneGrainZ);
                    }
                }
                rampId = PAVE.ramp;
                k = PAVE.stop;
                // The body draw selects the palest stones first. Pull their
                // black joints and hottest glints in one stop before wear
                // and contact shade. The kerb and compass own their edges.
                if (medallion < 0 && (UNIT.id & 0xffff) / 65536 + quiet > 1.15) {
                    if (k === 0 && PAVE.lip === 3) k = 1;
                    else if (k === 4) k = 3;
                }
                const cross = PAVE.cross;
                if (unitMap && medallion < 0) unitMap[ti] = (((UNIT.id >>> 8) || 1) << 8 | PAVE.lip) >>> 0;

                // 2.4 — the 3 px jointed kerb inside the road layer's edge:
                // the texel's screen-px distance to the edge, walked along
                // the gradient's dominant screen axis on the true (noisy)
                // membership, so every kerb is exactly KERB_ROWS px deep.
                let nearEdge = false;
                if (vRoad < 2) {
                    const g = Math.hypot(gRoadX, gRoadY);
                    const kd = g > 0.05 ? 32 * (vRoad - ROAD_THR) / g : Infinity;
                    nearEdge = kd < MOSS_NEAR_ROWS;
                    let kerbRow = -1;
                    if (kd < KERB_ROWS + 1.5) {
                        const down = gRoadX + gRoadY;
                        const right = (gRoadX - gRoadY) / 2;
                        const vertical = Math.abs(down) >= Math.abs(right);
                        // One px toward the edge (where the membership falls).
                        const sxStep = vertical ? 0 : right > 0 ? -1 : 1;
                        const syStep = vertical ? (down > 0 ? -1 : 1) : 0;
                        for (let d = 1; d <= KERB_ROWS; d++) {
                            const px = sx + sxStep * d;
                            const py = sy + syStep * d;
                            if (roadMembership(mask, px / TILE_WIDTH + py / TILE_HEIGHT, py / TILE_HEIGHT - px / TILE_WIDTH) <= ROAD_THR) {
                                kerbRow = KERB_ROWS - d;
                                break;
                            }
                        }
                    }
                    if (kerbRow >= 0) {
                        // Facing from the outward normal n = −∇v/|∇v|:
                        // n·(−1,−1)/√2 lit, n·(1,1)/√2 shaded, else mid.
                        const nw = (gRoadX + gRoadY) * Math.SQRT1_2 / (g || 1);
                        const face = nw > 0.3 ? 1 : nw < -0.3 ? 2 : 0;
                        rampId = surface === S_PLAZA || (surface === S_ROAD && plazaShare > 0.35) ? R_PLAZA
                            : surface === S_FLAG ? rampId : R_ROAD;
                        if (kerbRow === 0) {
                            // The inner chamfer.
                            k = face === 1 ? 4 : face === 2 ? 2 : 3;
                        } else {
                            // Two body rows of 6 / 8 px blocks, jointed in R[0].
                            const block = kerbRuns[col];
                            const alt = (block >> 1) & 1;
                            k = block & 1 ? 0 : face === 2 ? (alt ? 1 : 2) : (alt ? 2 : 3);
                        }
                        flags = (kerbRow + 1) << KERB_SHIFT;
                        if (unitMap) unitMap[ti] = 0;
                    }
                }
                if (cross && !flags && hash2(col, row, 1701) < (nearEdge ? MOSS_NEAR : MOSS_FAR) * mossShare * mossScale) {
                    moss.push(ti, hash2(col, row, 1702) < 1 / 3 ? 1 : 0);
                }
                const aoSteps = Math.min(ao, PAVING_AO_CAP) * 3.2;
                k -= aoStepRound(aoSteps, dither);
                if (wearStep > 0.5) k += 1;
                k = k < 0 ? 0 : k > 4 ? 4 : k;
            } else if (surface === S_GRAVEL) {
                const dense = yardPlan.mine && chebyshevOut(yardPlan.mine, tx, ty) <= 1;
                k = screeStop(col, row, dense);
                const aoSteps = Math.min(ao, PAVING_AO_CAP) * 3.2;
                k -= aoStepRound(aoSteps, dither);
                k = k < 0 ? 0 : k > 4 ? 4 : k;
                rampId = R_ROAD;
            } else if (surface === S_CINDER) {
                const c = cobbleAt(sx / 2 + sy, sy - sx / 2);
                if (c.edge < 0.5) {
                    k = 0;
                } else {
                    const h0 = (c.id & 0xffff) / 65536;
                    if (h0 < 0.08) {
                        k = 0;
                    } else {
                        k = h0 < 0.33 ? 1 : h0 < 0.78 ? 2 : 3;
                        const door = yardPlan.forgeDoor;
                        if (door && Math.hypot(tx - door.x, ty - door.y) < 1.5 && ((c.id >>> 16) & 0xff) < 128) k += 1;
                        if (c.edge < 1.5) k += c.face;
                    }
                }
                const aoSteps = ao * 3.2;
                k -= aoStepRound(aoSteps, dither);
                k = k < 0 ? 0 : k > 4 ? 4 : k;
                rampId = R_CINDER;
            } else {
                // The soft grounds: dirt, yard earth, sand and marsh prefer the
                // 128×128 (4×4 tile period) NB3 macro-grain plates when loaded,
                // falling back gracefully to legacy 32×32 Wang cell 15 drawings.
                const S = SURFACES[surface];
                let texName = S.tex;
                let contextStep = 0;
                if (surface === S_SAND) {
                    const fresh = freshwater[i00] * w00 + freshwater[i10] * w10 + freshwater[i01] * w01 + freshwater[i11] * w11;
                    if (fresh > 0.5 + (vnoise(tx / 1.4, ty / 1.4, 53) - 0.5) * 0.4 + dither * 0.1) {
                        texName = 'marsh';
                        contextStep = MARSH_OFFSET;
                    }
                }
                const macroPlate = texName === 'earth' ? macroPlates.dirt : macroPlates[texName];
                let z;
                if (macroPlate) {
                    const variantField = vnoise(tx / SURFACE_VARIANT_SCALE, ty / SURFACE_VARIANT_SCALE, 41 + surface);
                    const vi = Math.min(3, Math.floor(variantField * 4));
                    const shift = (vi & 2) ? 64 : 0;
                    let u = (Math.floor((tx + 0.5) * 32) + shift) & 127;
                    let v = (Math.floor((ty + 0.5) * 32) + shift) & 127;
                    if (vi & 1) u = 127 - u;
                    if (texName === 'earth') {
                        u = (191 - u) & 127;
                        v = (v + 64) & 127;
                    }
                    z = macroPlate[(v << 7) | u];
                } else {
                    const texList = textures[texName];
                    const variantField = vnoise(tx / SURFACE_VARIANT_SCALE, ty / SURFACE_VARIANT_SCALE, 41 + surface);
                    const vi = Math.min(texList.length * 4 - 1, Math.floor(variantField * texList.length * 4));
                    const tex = texList[vi >> 2];
                    const shift = vi & 2 ? 16 : 0;
                    let u = (Math.floor((tx + 0.5) * 32) + shift) & 31;
                    const v = (Math.floor((ty + 0.5) * 32) + shift) & 31;
                    if (vi & 1) u = 31 - u;
                    z = tex[v * 32 + u];
                }
                let rut = 0;
                if (surface === S_EARTH && rutSegs.length) {
                    let dmin = 9;
                    for (let n = 0; n < rutSegs.length; n++) dmin = Math.min(dmin, segmentDistance(rutSegs[n], tx, ty));
                    const t = dmin * 32;
                    if (t >= 5 && t < 7) rut = -1;
                }
                const kRaw = 2 + S.offset + contextStep + z * S.contrast + macro + lip * 0.8 - tuck * 1.0 - ao * 3.2 + wearStep + rut;
                const kDither = Math.abs(kRaw - Math.round(kRaw)) > 0.43 ? dither * 0.19 : 0;
                k = Math.round(kRaw + kDither);
                k = k < 0 ? 0 : k > 4 ? 4 : k;
                rampId = surface === S_SAND ? R_SAND : R_DIRT;
            }

            const c = rampTable[rampId][k];
            const o = ti * 4;
            D[o] = c[0]; D[o + 1] = c[1]; D[o + 2] = c[2]; D[o + 3] = 255;
            surfaces[ti] = surface;
            stepBuf[ti] = k | flags | (rampId === R_COOL ? COOL_FLAG : 0) | (wornBand && !flags ? WORN_FLAG : 0);
        }
    }

    // Marks land only: the coast pass owns water and off-map texels.
    const put = (col, row, c) => {
        if (col < 0 || row < 0 || col >= cols || row >= rows || surfaces[row * cols + col] === 255) return;
        const o = (row * cols + col) * 4;
        D[o] = c[0]; D[o + 1] = c[1]; D[o + 2] = c[2]; D[o + 3] = 255;
    };

    pause(); yield 'base'; resume();
    const pass = { cols, rows, x0, y0, surfaces, sdBuf, aoBuf, stepBuf, put, season, due, drift, bankZone, moss, turf, phenology: r._terrainPhenology || null, ashlarGrain: macroPlates.ashlar || null };
    yield* run(drawPavingDetails(pass), 'details');
    pause(); yield 'details'; resume();
    const crowns = yield* run(crownFieldSlices(r, { cols, rows, x0, y0, due }), 'crowns');
    hold(crowns.dist); hold(crowns.owner);
    pause(); yield 'crowns'; resume();
    let edge = hold(yield* run(chamferToPaths(cols, rows, surfaces, due), 'chamfer'));
    pass.edge = edge;
    pass.crowns = crowns;
    pause(); yield 'chamfer'; resume();
    yield* run(drawLivingGround(r, pass), 'living');
    pause(); yield 'living'; resume();
    yield* run(drawDecals(r, pass), 'decals');
    pause(); yield 'decals'; resume();
    pass.dewSites = [];
    yield* run(drawTufts(r, pass), 'tufts');
    const dewSites = dewSitesFrom(pass.dewSites, cols, x0, y0);
    pass.dewSites = null;
    pause(); yield 'tufts'; resume();
    yield* run(drawTransitions(r, pass), 'transitions');
    pause(); yield 'transitions'; resume();
    const footings = drawFootings(r, pass);
    edge = drop(edge);
    pass.edge = null;

    pause(); yield 'footings'; resume();
    if (r.surfaceRegistry) {
        yield* run(terraceBands(r.surfaceRegistry, D, pass), 'terraces');
        pause(); yield 'terraces'; resume();
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').putImageData(image, 0, 0);
    drop(image.data);
    image = null;
    pause(); yield 'upload'; resume();

    // The published 2×1 fields: each coarse cell takes its right-hand fine
    // sample (2c + 1), the old texel centre's east side.
    const n = fcols * rows;
    const classes = hold(new Uint8Array(n));
    const fieldSurfaces = hold(new Uint8Array(n).fill(255));
    const fieldAo = hold(new Uint8Array(n));
    pause(); yield 'fields'; resume();
    for (let row = 0; row < rows; row += 16) {
        if (row > 0 && due()) { pause(); yield 'fields'; resume(); }
        downsampleFields(row, Math.min(rows, row + 16), cols, surfaces, sdBuf, aoBuf, classes, fieldSurfaces, fieldAo);
    }
    sdBuf = drop(sdBuf);
    pass.sdBuf = null;
    pause(); yield 'fields'; resume();
    const puddleMask = hold(yield* run(puddleSiteSlices({ cols: fcols, rows, surfaces: fieldSurfaces, aoBuf: fieldAo, due }), 'puddles'));
    pause(); yield 'puddles'; resume();
    for (let row = 0; row < rows; row += 64) {
        if (row > 0 && due()) { pause(); yield 'puddles'; resume(); }
        guardPuddles(puddleMask, surfaces, aoBuf, row * fcols, Math.min(rows, row + 64) * fcols);
    }
    pause(); yield 'puddles'; resume();
    let weather;
    if (withWeather) {
        const stops = hold(new Uint8Array(n));
        for (let row = 0; row < rows; row += 64) {
            if (row > 0 && due()) { pause(); yield 'weather'; resume(); }
            fieldStops(stops, stepBuf, row * fcols, Math.min(rows, row + 64) * fcols);
        }
        pause(); yield 'weather'; resume();
        weather = yield* run(bakeGroundWeather(r, { cols: fcols, rows, x0, y0, fineCols: cols, fineSurfaces: surfaces, fineSteps: stepBuf, surfaces: fieldSurfaces, stops, crowns, puddleMask, season, phenology: r._terrainPhenology || null, hold, due }), 'weather');
        drop(stops);
    }
    const field = groundFieldFrom({ bounds: { x: x0, y: y0, w, h }, cols: fcols, rows, texelW: FIELD_TEXEL_W, classes, weather, dewSites });
    const ms = busy + performance.now() - started;
    const tail = performance.now() - clock.start;
    if (tail > clock.maxMs) clock.maxMs = tail;
    return {
        canvas, field, ms, x0, y0, cols: fcols, rows, texelW: FIELD_TEXEL_W,
        surfaces: fieldSurfaces, aoBuf: fieldAo, puddleMask, weather,
        // The 1×1 colour lattice's planes, for the winter re-tone.
        color: { cols, rows, texelW: COLOR_TEXEL_W, surfaces, aoBuf, stepBuf, turf },
        stats: { slices: clock.slices, maxSliceMs: clock.maxMs, peakBytes: mem.peak, footings, unitMap },
    };
}

// The published 2×1 fields of rows [r0, r1): each cell takes its right-hand
// fine sample (2c + 1). Plain functions, so the hot loops optimize outside
// the bake's generator.
function downsampleFields(r0, r1, cols, surfaces, sdBuf, aoBuf, classes, fieldSurfaces, fieldAo) {
    const fcols = cols / 2;
    for (let row = r0; row < r1; row++) {
        const fBase = row * cols;
        const cBase = row * fcols;
        for (let c = 0; c < fcols; c++) {
            const fi = fBase + 2 * c + 1;
            const s = surfaces[fi];
            const sq = sdBuf[fi];
            classes[cBase + c] = sq === SD_UNVISITED ? GROUND_CLASS.NONE
                : s === 255 || sq > 0 ? GROUND_CLASS.WATER : SURFACES[s].cls;
            fieldSurfaces[cBase + c] = s;
            fieldAo[cBase + c] = aoBuf[fi];
        }
    }
}

// Material guard: a pair whose other (left) fine texel cannot hold a puddle
// holds none, so a puddle never spills onto a water, sand or turf pixel.
function guardPuddles(mask, surfaces, aoBuf, i0 = 0, i1 = mask.length) {
    for (let i = i0, f = 2 * i0; i < i1; i++, f += 2) {
        if (mask[i] === 0) continue;
        const left = surfaces[f];
        if (!PUDDLE_SURFACES.has(left) || aoBuf[f] >= PUDDLE_WALL_AO) mask[i] = 0;
    }
}

function fieldStops(stops, stepBuf, i0 = 0, i1 = stops.length) {
    for (let i = i0, f = 2 * i0 + 1; i < i1; i++, f += 2) stops[i] = stepBuf[f] & STOP_MASK;
}

// ---- item 5: the ground weather field --------------------------------------

// Shelter = max(eave cover, crown cover); drying order = sun shade (walls and
// crowns), joints and hollows, puddle sites, and world-locked noise. Layout
// and scales: GroundWeatherField.js. Built on the 2×1 field grid at the old
// texel centre (x = x0 + 2c + 1), crown cover read at the right-hand fine
// texel.
const DRY_SHADE = 0.6;
const DRY_HOLLOW = 0.2;
const DRY_PUDDLE = 0.2;
const DRY_NOISE = 0.12;
const HOLLOW_BY_STOP_PAVED = Object.freeze([1, 0.55, 0, 0, 0]);
const HOLLOW_BY_STOP_SOFT = Object.freeze([0.8, 0.4, 0.1, 0, 0]);

// A crown's leaf share is the tree sprite's own leaf state
// (FoliageRenderer.treeStateKey): the BI-2 stage's shed share of its species,
// all shed by default in winter; evergreens keep theirs. A bare crown spares
// at most BARE_CROWN_COVER of the rain.
function crownCover(crowns, i, season, phenology) {
    const cd = crowns.dist[i] / CROWN_DIST_SCALE;
    if (!(cd < 1.15)) return 0;
    const tree = crowns.trees[crowns.owner[i]];
    const evergreen = tree?.species === 'pine' || tree?.species === 'ash';
    const shedShare = phenology?.shed?.[tree?.species];
    const shed = evergreen ? 0 : Number.isFinite(shedShare) ? shedShare : season === 'winter' ? 1 : 0;
    const leafy = Math.max(BARE_CROWN_COVER, 1 - shed);
    const c = cd < 0.7 ? 1 : (1.15 - cd) / 0.45;
    return c * leafy;
}

function* bakeGroundWeather(r, { cols, rows, x0, y0, fineCols, fineSurfaces, fineSteps = null, surfaces, stops, crowns, puddleMask, season, phenology, hold = (b) => b, due = () => false }) {
    const N = MAP_SIZE;
    const sunOccluders = buildSunOccluders(r);
    // The two planes: eave cover becomes shelter, sun shade the drying order.
    const shelter = hold(new Float32Array(cols * rows));
    yield 'shelter';
    const order = hold(new Float32Array(cols * rows));
    yield 'order';
    const sunOut = [0, 0];
    const clampI = (v) => (v < 0 ? 0 : v >= N ? N - 1 : v);
    for (let row = 0; row < rows; row++) {
        if (due()) yield 'rows';
        const sy = y0 + row + 0.5;
        for (let col = 0; col < cols; col++) {
            const i = row * cols + col;
            const s = surfaces[i];
            if (s === 255) continue;
            const sx = x0 + col * FIELD_TEXEL_W + 1;
            const tx = sx / TILE_WIDTH + sy / TILE_HEIGHT;
            const ty = sy / TILE_HEIGHT - sx / TILE_WIDTH;
            let eave = 0;
            let sun = 0;
            const sb = sunOccluders[clampI(Math.round(ty)) * N + clampI(Math.round(tx))];
            if (sb) {
                sunShadeAt(sb, tx, ty, sunOut);
                eave = sunOut[0];
                sun = sunOut[1];
            }
            const crown = crownCover(crowns, row * fineCols + col * 2 + 1, season, phenology);
            shelter[i] = Math.max(eave, crown);
            const hollow = (isPavingSurface(s) ? HOLLOW_BY_STOP_PAVED : HOLLOW_BY_STOP_SOFT)[stops[i]] || 0;
            const shade = Math.max(sun, crown * 0.8);
            const noise = fbm(col / 9, row / 4.5, 1501) - 0.5;
            order[i] = 0.12 + DRY_SHADE * shade + DRY_HOLLOW * hollow + DRY_PUDDLE * (puddleMask[i] / 255) + DRY_NOISE * noise;
        }
    }
    // Packed in row bands (GroundWeatherField's own packer, per band), with
    // the material guards: a fine land / water pair reads as no land, so a
    // consumer never wets the water texel of a shore pair; a cool limestone
    // texel reads surface 9 (its own ramp); a pair on two different wet
    // ramps reads the mixed surface 15, so neither texel takes the other's
    // ramp step (the consumer falls back to the uniform darkening).
    const data = hold(new Uint8Array(cols * rows * 4));
    yield 'pack';
    const PACK_ROWS = GROUND_BAND_ROWS / 4;
    const wetBand = new Uint8Array(PACK_ROWS * cols);
    for (let r0 = 0; r0 < rows; r0 += PACK_ROWS) {
        if (due()) yield 'pack';
        const a = r0 * cols;
        const b = Math.min(rows, r0 + PACK_ROWS) * cols;
        const wet = fineSurfaces ? weatherSurfaces(wetBand, surfaces, fineSurfaces, fineSteps, a, b) : surfaces.subarray(a, b);
        const band = packGroundWeather({ cols, rows: (b - a) / cols, surfaces: wet, stops: stops.subarray(a, b),
            shelter: shelter.subarray(a, b), order: order.subarray(a, b), puddleMask: puddleMask.subarray(a, b) });
        data.set(band.data, a * 4);
        if (!fineSurfaces) continue;
        for (let i = a; i < b; i++) {
            const f = 2 * i + 1;
            if ((fineSurfaces[f - 1] === 255) === (fineSurfaces[f] === 255)) continue;
            const o = i * 4;
            data[o] = 255; data[o + 1] = 0; data[o + 2] = 128; data[o + 3] = 0;
        }
    }
    return { data, cols, rows, x0: GROUND_WEATHER_X0, y0: GROUND_WEATHER_Y0, texelW: GROUND_WEATHER_TEXEL_W };
}

// The weather field's surface ids of cells [a, b) into `out` (GW-1): the
// right-hand fine texel's surface, 9 where it was laid on the cool limestone
// ramp, 15 where the left-hand fine texel is land on a different wet ramp.
const WET_RAMP_OF = (s, step) => ((s === S_PLAZA || s === S_FLAG) && step & COOL_FLAG ? GROUND_WEATHER_COOL_SURFACE : s);
function weatherSurfaces(out, surfaces, fine, steps, a, b) {
    const band = out.subarray(0, b - a);
    for (let i = a; i < b; i++) {
        const s = surfaces[i];
        if (s === 255) { band[i - a] = 255; continue; }
        const f = 2 * i + 1;
        const right = steps ? WET_RAMP_OF(fine[f], steps[f]) : s;
        const leftSurface = fine[f - 1];
        let code = right;
        if (leftSurface !== 255) {
            const left = steps ? WET_RAMP_OF(leftSurface, steps[f - 1]) : leftSurface;
            if (left !== right && groundWetRamp(left) !== groundWetRamp(right)) code = GROUND_WEATHER_MIXED_SURFACE;
        }
        band[i - a] = code;
    }
    return band;
}

// ---- E1 bake-owned footings -------------------------------------------------

// Paints every landmark's `footing` profile (buildingGrounding.js) under its
// front edges: each column from the first texel whose centre lies on or
// below the edge down, at most FOOTING_MAX_ROWS rows, onto land only; marks
// the texels as footing faces. Returns per-landmark stats.
function drawFootings(r, ctx) {
    const { cols, rows, x0, y0, surfaces, stepBuf, sdBuf, put, bankZone } = ctx;
    const stats = {};
    for (const b of r.world?.buildings?.values?.() || []) {
        const profile = BUILDING_GROUNDING_PROFILES[b.type];
        const footing = profile?.footing;
        if (!footing) continue;
        let points;
        const anchor = r.assets?.getAnchor?.(`building.${b.type}`);
        // Rock columns probe the sea-level distance field. A renderer
        // without a registry must not inherit the live headland's 48 px
        // of lift here. Its waterline stays on the ground lattice.
        const centre = buildingCenterToWorld(b, r.surfaceRegistry || footing.kind === 'rock' ? null : undefined);
        const spritePx = ([px, py]) => ({ x: centre.x + px - anchor[0], y: centre.y + py - anchor[1] });
        let polyline = null;
        if (footing.kind === 'rock') {
            if (footing.foot && anchor) {
                // The drawn foot's lower envelope (base.png px).
                polyline = footing.foot.map(spritePx);
                points = {};
            } else {
                const p = b.position;
                const left = tileToWorld(p.tileX, p.tileY + b.height);
                const bottom = tileToWorld(p.tileX + b.width, p.tileY + b.height);
                const right = tileToWorld(p.tileX + b.width, p.tileY);
                points = { left, bottom, right };
            }
        } else {
            points = plinthWorld(r, b, profile);
        }
        if (!points) continue;
        const st = { kind: footing.kind, texels: 0, maxRows: 0, minDy: Infinity, columns: 0 };
        stats[b.type] = st;
        const mark = (col, row, c, edgeY) => {
            if (col < 0 || row < 0 || col >= cols || row >= rows) return false;
            const i = row * cols + col;
            if (surfaces[i] === 255) return false;
            put(col, row, c);
            stepBuf[i] |= FOOTING_FLAG;
            st.texels++;
            const dy = y0 + row + 0.5 - edgeY;
            if (dy < st.minDy) st.minDy = dy;
            return true;
        };
        const segs = [];
        if (polyline) {
            // SW face up to the foot's lowest point, SE after it.
            let low = 0;
            polyline.forEach((p, k) => { if (p.y >= polyline[low].y) low = k; });
            for (let k = 0; k < polyline.length - 1; k++) segs.push({ a: polyline[k], e: polyline[k + 1], face: k < low ? 'sw' : 'se' });
        } else {
            for (let k = 0; k < footing.edges.length - 1; k++) {
                segs.push({ a: points[footing.edges[k]], e: points[footing.edges[k + 1]], face: footing.edges[k] === 'left' ? 'sw' : 'se' });
            }
        }
        const edgeAt = (x) => {
            for (const s of segs) {
                const lo = Math.min(s.a.x, s.e.x);
                const hi = Math.max(s.a.x, s.e.x);
                if (x >= lo && x <= hi) return { y: s.a.y + (s.e.y - s.a.y) * ((x - s.a.x) / ((s.e.x - s.a.x) || 1)), face: s.face, start: s.a.x };
            }
            // Past the corners (rock spread): the end segment's line, or
            // for a drawn-foot polyline the iso 2:1 face lines.
            const first = x < segs[0].a.x;
            const s = first ? segs[0] : segs[segs.length - 1];
            if (polyline) {
                const p = first ? s.a : s.e;
                return { y: p.y + (first ? 0.5 : -0.5) * (x - p.x), face: s.face, start: s.a.x };
            }
            return { y: s.a.y + (s.e.y - s.a.y) * ((x - s.a.x) / ((s.e.x - s.a.x) || 1)), face: s.face, start: s.a.x };
        };
        const spreadOf = footing.kind === 'rock' ? footing.spread || 0 : 0;
        const [spreadL, spreadR] = Array.isArray(spreadOf) ? spreadOf : [spreadOf, spreadOf];
        const xLo = Math.ceil(segs[0].a.x - spreadL);
        const xHi = Math.floor(segs[segs.length - 1].e.x + spreadR);
        for (let x = xLo; x <= xHi; x++) {
            const col = Math.floor(x - x0);
            if (col < 0 || col >= cols) continue;
            const edge = edgeAt(x + 0.5);
            const row0 = Math.ceil(edge.y - y0 - 0.5);
            const sw = edge.face === 'sw';
            const local = x - Math.round(edge.start);
            let painted = 0;
            if (footing.kind === 'rock') {
                // Run from the base edge down to the first water texel.
                let run = -1;
                for (let k = 0; k <= footing.maxRun; k++) {
                    const rr = row0 + k;
                    if (rr >= rows) break;
                    if (sdBuf[rr * cols + col] > 0) { run = k; break; }
                }
                if (run < 1) continue;
                const H = Math.min(run, FOOTING_MAX_ROWS);
                const faceTop = run - H;
                // Where the coast paints its own face below this waterline
                // (a bank zone), the tideline is that face's foot, not this.
                const wy = y0 + row0 + run + 0.5;
                const wx = x + 0.5;
                const shoreX = Math.round(wx / TILE_WIDTH + wy / TILE_HEIGHT);
                const shoreY = Math.round(wy / TILE_HEIGHT - wx / TILE_WIDTH);
                const banked = bankZone && shoreX >= 0 && shoreY >= 0 && shoreX < MAP_SIZE && shoreY < MAP_SIZE
                    && bankZone[shoreY * MAP_SIZE + shoreX] !== 0;
                const tide = banked ? 0 : footing.tide ?? 3;
                const cell = footing.fracture?.[sw ? 0 : 1] || 13;
                const fk = Math.floor(x / cell);
                const fracAt = hash2(fk, b.position.tileX, 409) < 0.45 ? fk * cell + Math.floor(hash2(fk, 0, 401) * (cell - 1)) : null;
                // Stepped strata: a row up or down every 8 px.
                const shift = Math.floor(hash2(x >> 3, b.position.tileY, 437) * 3) - 1;
                for (let k = faceTop; k < run; k++) {
                    const rel = k - faceTop;
                    const fromBottom = run - 1 - k;
                    let c;
                    if (fromBottom < tide) c = TIDELINE[sw ? 1 : 0];
                    else if (fracAt !== null && rel >= 1 && (x === fracAt || x === fracAt + 1)) c = x === fracAt ? CLIFF[0] : CLIFF[3];
                    else {
                        const role = footing.rows[Math.max(0, Math.min(rel + (rel > 0 ? shift : 0), footing.rows.length - 1))];
                        c = CLIFF[sw ? role.sw : role.se];
                    }
                    if (mark(col, row0 + k, c, edge.y)) painted = Math.max(painted, rel + 1);
                }
                // The headland's top: the soft ground (beach and turf)
                // between the tower and the face is rock, stepped once where
                // it is deep enough (a lit ledge lip over a shaded riser),
                // its edge lit above the face.
                const ledge = faceTop >= 6 ? (faceTop >> 1) + shift : -1;
                for (let k = 0; k < faceTop; k++) {
                    const i = (row0 + k) * cols + col;
                    if (surfaces[i] !== S_SAND && surfaces[i] !== S_GRASS) continue;
                    const m = vnoise(x / 4, (row0 + k) / 2, 433);
                    const c = k === faceTop - 1 || k === ledge - 1 ? CLIFF[5] : k === ledge ? CLIFF[2]
                        : m < 0.34 ? CLIFF[3] : m > 0.72 ? CLIFF[5] : CLIFF[4];
                    // Level ground, not a face: no footing flag (it takes snow).
                    put(col, row0 + k, c);
                }
            } else {
                footing.rows.forEach((def, k) => {
                    let stop = sw ? def.sw : def.se;
                    if (def.joint) {
                        const m = ((local + (k > 4 ? 6 : 0)) % def.joint + def.joint) % def.joint;
                        if (m === 0) stop -= 1;
                        else if (m === 1 && sw) stop += 1;
                    }
                    if (def.relief && ((local % def.relief) + def.relief) % def.relief === 0) stop = 3;
                    if (mark(col, row0 + k, ASHLAR[Math.max(0, Math.min(ASHLAR.length - 1, stop))], edge.y)) painted = k + 1;
                });
            }
            if (painted) {
                st.columns++;
                if (painted > st.maxRows) st.maxRows = painted;
            }
        }
        // The dais stair: centred on the projection of tile `at` onto the
        // SW face, each step a tread row over a riser row, widening down.
        const stair = footing.stair;
        if (stair && segs[0]) {
            const s = segs[0];
            let xc;
            let lineAt;
            if (stair.foot && anchor) {
                // Hung from the art's own lowest step: centred on its front
                // edge, each tread and riser row parallel to it, the first
                // tread on the row just below it.
                const fa = spritePx(stair.foot[0]);
                const fb = spritePx(stair.foot[1]);
                const slope = (fb.y - fa.y) / ((fb.x - fa.x) || 1);
                xc = (fa.x + fb.x) / 2;
                lineAt = (x) => fa.y + 1 + slope * (x - fa.x);
            } else {
                const p = tileToWorld(stair.at[0], stair.at[1]);
                const ex = s.e.x - s.a.x;
                const ey = s.e.y - s.a.y;
                const t = Math.max(0.1, Math.min(0.9, ((p.x - s.a.x) * ex + (p.y - s.a.y) * ey) / (ex * ex + ey * ey || 1)));
                xc = s.a.x + ex * t;
                lineAt = (x) => edgeAt(x).y;
            }
            st.stair = { x: xc, steps: stair.steps };
            const treadRows = stair.treadRows || 1;
            const pitch = treadRows + 1;
            for (let i = 0; i < stair.steps; i++) {
                const half = (stair.width + stair.grow * i) / 2;
                for (let x = Math.ceil(xc - half); x < xc + half; x++) {
                    const col = Math.floor(x - x0);
                    const top = lineAt(x + 0.5);
                    const row0 = Math.ceil(top - y0 - 0.5) + pitch * i;
                    for (let t = 0; t < treadRows; t++) mark(col, row0 + t, ASHLAR[Math.max(0, stair.tread - t)], top);
                    mark(col, row0 + treadRows, ASHLAR[stair.riser], top);
                    st.maxRows = Math.max(st.maxRows, pitch * (i + 1));
                }
            }
        }
        if (!Number.isFinite(st.minDy)) st.minDy = 0;
    }
    return stats;
}

// ---- 5.2 puddle sites ------------------------------------------------------

// Puddles gather only on trodden and paved ground (never grass or sand, never
// hard against a wall): organic 2:1 blobs, one candidate per PUDDLE_CELL.
// The R8 mask stores, per texel, 255·(1 − threshold): the texel holds water
// while the ground state's `puddles` ≥ threshold, with threshold = the site's
// dryness rank (0.6 of it) plus a quarter of the texel's squared distance
// from the site centre, so the last tenth of the puddle level still holds
// the cores of the deepest sites. As
// the ground dries, whole shallow sites vanish and deep ones shrink from the
// rim. 0 = never a puddle. Uploaded on scene unit 11 (V9) by the resident
// renderer; the Canvas path draws the same mask. Built on the 2×1 field grid.
const PUDDLE_SURFACES = new Set([S_DIRT, S_ROAD, S_PLAZA, S_FLAG, S_GRAVEL, S_CINDER, S_EARTH]);
const PUDDLE_CELL_COLS = 30;
const PUDDLE_CELL_ROWS = 22;
const PUDDLE_SITE_CHANCE = 0.34;
const PUDDLE_WALL_AO = 70;

function* puddleSiteSlices({ cols, rows, surfaces, aoBuf, due = () => false }) {
    const mask = new Uint8Array(cols * rows);
    const eligible = (i) => PUDDLE_SURFACES.has(surfaces[i]) && aoBuf[i] < PUDDLE_WALL_AO;
    for (let cy = 0; cy * PUDDLE_CELL_ROWS < rows; cy++) {
        if (due()) yield;
        for (let cx = 0; cx * PUDDLE_CELL_COLS < cols; cx++) {
            if (hash2(cx, cy, 901) > PUDDLE_SITE_CHANCE) continue;
            const cc = cx * PUDDLE_CELL_COLS + 4 + Math.floor(hash2(cx, cy, 902) * (PUDDLE_CELL_COLS - 8));
            const rc = cy * PUDDLE_CELL_ROWS + 3 + Math.floor(hash2(cx, cy, 903) * (PUDDLE_CELL_ROWS - 6));
            if (cc >= cols || rc >= rows || !eligible(rc * cols + cc)) continue;
            // Half-width in 2-px texels equals half-height in rows: a 2:1
            // ellipse on the ground plane (6–14 world px across).
            const rx = 3 + hash2(cx, cy, 904) * 4;
            const ry = rx * (0.72 + hash2(cx, cy, 905) * 0.2);
            const dryness = hash2(cx, cy, 907);
            const salt = 911 + cx * 131 + cy * 17;
            for (let row = Math.max(0, Math.floor(rc - ry - 2)); row <= Math.min(rows - 1, Math.ceil(rc + ry + 2)); row++) {
                for (let col = Math.max(0, Math.floor(cc - rx - 2)); col <= Math.min(cols - 1, Math.ceil(cc + rx + 2)); col++) {
                    const i = row * cols + col;
                    if (!eligible(i)) continue;
                    const dx = (col + 0.5 - cc) / rx;
                    const dy = (row + 0.5 - rc) / ry;
                    const radius = Math.hypot(dx, dy) + (vnoise(col / 2.5, row / 2, salt) - 0.5) * 0.55;
                    if (radius >= 1) continue;
                    const r = Math.max(0, radius);
                    const threshold = Math.max(0.02, dryness * 0.6 + r * r * 0.25);
                    const value = Math.max(1, Math.round(255 * (1 - threshold)));
                    if (value > mask[i]) mask[i] = value;
                }
            }
        }
    }
    return mask;
}

// ---- install --------------------------------------------------------------

// Registers the bake on the renderer. The pass revision (read every frame
// as part of the terrain-cache key) tracks the land sheets loading (settling
// to a constant once they have) and the winter ground: the C-W2 snow bucket
// and frost quarter from `renderer._groundState`, so the terrain rebakes only
// when a quarter of snow cover or of the rime changes (at most eight frost
// bakes a frosty day: the rising quarters 1, 2, 3 and the whole rime, EY-5,
// then quarters 3, 2, 1 and none).
// Season, scenery and the coast field already key the terrain cache through
// their own entries. The cached
// image is re-keyed on all of them at bake time only. Weather and time of day
// never reach the base bake; the grade owns them.
const SHEET_IDS = [...new Set([
    ...Object.values(TEXTURE_SOURCES).flat().map(([id]) => id),
    ...Object.values(MACRO_GRAIN_SOURCES),
])];

// The looks that read the ground weather field: GW-3's frost patches (baked
// into the terrain, so every backend, and only while a frost lies) and
// GW-1 / GW-2 (the GPU scene only).
export function groundWeatherLooksOn(frost = 0) {
    return (frost > 0 && lookStrength('gw3') > 0) || lookStrength('gw1') > 0 || lookStrength('gw2') > 0;
}

// Whether this renderer's bake needs the field: never at looks 0, for GW-3
// only while a frost lies, and for GW-1 / GW-2 never on Canvas, which does
// not read it.
// `frost` defaults to the renderer's own ground state (the saved-bake key
// passes the quarter it keys on). The saved-bake key carries 'weather' on
// exactly this answer, so it says what the bake holds on every backend.
export function groundWeatherWanted(renderer, frost = frostQuarterOf(renderer?._groundState)) {
    return (lookStrength('gw3') > 0 && frost > 0)
        || ((lookStrength('gw1') > 0 || lookStrength('gw2') > 0) && renderer?.worldRendererMode !== 'canvas');
}

export function installGroundBake(renderer) {
    let cached = null;
    let winter = null;
    let generation = 0;
    const releaseWinter = () => {
        releaseCanvasBackingStore(winter?.canvas);
        winter = null;
    };
    let sheetsReady = false;
    const sheetsKey = () => {
        const revision = renderer.surfaceRegistry?.revision || 'flat';
        if (sheetsReady) return `sheets|${revision}`;
        const assets = renderer.assets;
        let loaded = 0;
        for (const id of SHEET_IDS) if (assets?.get?.(id, { request: false })) loaded++;
        // The World Ash's root AO reads its sprite (getWorldAshRootField), so
        // the bake waits on it like a sheet: a bake made before it loads keys
        // apart and rebakes once it arrives, never keeping the fallback blob.
        const ashLoaded = Boolean(assets?.get?.(TREE_SPRITES['ash.world'].id, { request: false }));
        sheetsReady = loaded === SHEET_IDS.length && ashLoaded;
        return `${sheetsReady ? 'sheets' : `sheets:${loaded}${ashLoaded ? '+ash' : ''}`}|${revision}`;
    };
    // The base bake's key: what `bakeGround` reads.
    const baseKeyOf = (withWeather) => `${getCoastField(renderer).key}|${sheetsKey()}|${renderer._terrainSeason || 'summer'}|${renderer._terrainPhenology?.ground ?? ''}|${renderer._terrainSceneryRevision || 0}${withWeather ? '|weather' : ''}`;
    const adopt = (key, baked) => {
        const mask = {
            data: baked.puddleMask,
            cols: baked.cols,
            rows: baked.rows,
            x0: baked.x0,
            y0: baked.y0,
            texelW: FIELD_TEXEL_W,
            revision: key,
        };
        withWeatherField(mask, baked.weather);
        releaseCanvasBackingStore(cached?.canvas);
        cached = { key, ...baked, mask };
    };
    // The renderer's ground fields follow the base the terrain was drawn
    // from (a restage publishes them with its canvas; a dropped one leaves
    // the next draw to publish them).
    const publish = () => {
        if (renderer.groundField === cached.field && renderer.groundPuddleMask === cached.mask) return;
        renderer.groundField = cached.field;
        renderer.groundBakeMs = Math.round(cached.ms);
        renderer.groundPuddleMask = cached.mask;
    };
    // One generator to completion, a step per call: true once done.
    const stepper = (bands, done) => {
        let ms = 0;
        return () => {
            const started = performance.now();
            const step = bands.next();
            ms += performance.now() - started;
            if (!step.done) return false;
            done(step.value, ms);
            return true;
        };
    };
    return renderer.registerTerrainBakePass({
        id: 'ground-splat',
        stage: 'ground',
        // The composited terrain owns the pixels. Leave the published class,
        // weather, dew and puddle fields in place for the live scene.
        release() {
            generation++;
            sheetsReady = false;
            releaseWinter();
            releaseCanvasBackingStore(cached?.canvas);
            cached = null;
        },
        // GW: 'w' while the ground weather field is wanted ('' at looks 0).
        revision: () => `${sheetsKey()}${winterKeyOf(renderer)}${groundWeatherWanted(renderer) ? 'w' : ''}`,
        // EY-5 — the revision without the winter stage: a change of snow
        // bucket or frost quarter alone (and the ground weather field GW-3's
        // frost brings with it) is re-staged off the frame (IsometricRenderer
        // `_stageTerrainOffFrame`), the current terrain presenting until the
        // new one is complete.
        baseRevision: () => `${sheetsKey()}${groundWeatherWanted(renderer, 0) ? 'w' : ''}`,
        // EY-5 — the next winter stage in bands, one per idle slice: a
        // stepper that returns true once the stage is ready (null when there
        // is nothing to prepare): first the base with the weather field when
        // the stage brings it, then the winter canvas. `draw` then only
        // blits it.
        prepare() {
            const preparedGeneration = generation;
            const withWeather = groundWeatherWanted(renderer);
            const key = baseKeyOf(withWeather);
            const initialWinterKey = winterKeyOf(renderer);
            if (cached?.key === key && (!initialWinterKey || winter?.key === `${key}|${initialWinterKey}`)) return null;
            const steps = [];
            if (!cached || cached.key !== key) {
                steps.push(stepper(groundBands(renderer, withWeather), (baked) => {
                    if (preparedGeneration !== generation) {
                        releaseCanvasBackingStore(baked?.canvas);
                        return;
                    }
                    adopt(key, baked);
                }));
            }
            steps.push(() => {
                if (preparedGeneration !== generation) return true;
                const winterKey = winterKeyOf(renderer);
                if (!winterKey || winter?.key === `${key}|${winterKey}`) return true;
                const ground = renderer._groundState;
                const frost = frostQuarterOf(ground);
                steps.push(stepper(winterGroundBands(renderer, cached, snowBucketOf(ground?.snowCover), frost,
                    frost ? frostPatchStrength() : 0, frostRisingOf(ground)), (canvas, ms) => {
                    if (preparedGeneration !== generation) {
                        releaseCanvasBackingStore(canvas);
                        return;
                    }
                    releaseWinter();
                    winter = { key: `${key}|${winterKey}`, canvas };
                    renderer.groundWinterBakeMs = Math.round(ms);
                }));
                return true;
            });
            return () => {
                if (preparedGeneration !== generation) return true;
                if (steps[0]()) steps.shift();
                return steps.length === 0;
            };
        },
        draw(ctx) {
            const withWeather = groundWeatherWanted(renderer);
            const key = baseKeyOf(withWeather);
            if (!cached || cached.key !== key) adopt(key, bakeGround(renderer, withWeather));
            publish();
            const winterKey = winterKeyOf(renderer);
            if (!winterKey) {
                releaseWinter();
                ctx.drawImage(cached.canvas, cached.x0, cached.y0);
                return;
            }
            if (!winter || winter.key !== `${key}|${winterKey}`) {
                releaseWinter();
                const ground = renderer._groundState;
                const started = performance.now();
                winter = {
                    key: `${key}|${winterKey}`,
                    canvas: bakeWinterGround(renderer, cached, snowBucketOf(ground?.snowCover), frostQuarterOf(ground),
                        frostQuarterOf(ground) ? frostPatchStrength() : 0, frostRisingOf(ground)),
                };
                renderer.groundWinterBakeMs = Math.round(performance.now() - started);
            }
            // Keep the source valid through this synchronous composite only.
            // A newer stage may have replaced it before the microtask runs.
            const drawn = winter;
            try {
                ctx.drawImage(drawn.canvas, cached.x0, cached.y0);
            } finally {
                queueMicrotask(() => { if (winter === drawn) releaseWinter(); });
            }
        },
    });
}

// GW-1 / GW-2 — the puddle mask carries a reference to the ground weather
// field on its grid, so the GPU feed (which already forwards the mask) can
// bind the field to the puddle unit. Non-enumerable: the persisted artifact
// keeps the field once, in `field.weather`, and the mask's spread copy and
// digest stay as they were.
function withWeatherField(mask, weather) {
    if (mask && weather) Object.defineProperty(mask, 'weather', { value: weather, enumerable: false, configurable: true });
    return mask;
}

// Complete installed ground outputs. The base/winter canvases and their scratch
// surfaces/AO are private to the bake closure, not later-pass inputs; the final
// terrain RGBA carries their pixels. Keep the accessors on one implementation.
export function captureGroundArtifact(renderer) {
    const field = renderer.groundField;
    if (!field || !renderer.groundPuddleMask) return null;
    return {
        field: { bounds: { ...field.bounds }, cols: field.cols, rows: field.rows, texelW: field.texelW, classes: field.classes,
            // Saved only when baked (a look reads it; never at looks 0).
            ...(field.weather ? { weather: field.weather } : {}),
            // W2.4 — the dawn dew's sites (at most 32 KB).
            ...(field.dewSites ? { dewSites: field.dewSites } : {}) },
        puddleMask: { ...renderer.groundPuddleMask },
        groundBakeMs: renderer.groundBakeMs,
        groundWinterBakeMs: renderer.groundWinterBakeMs,
    };
}

// The persisted ground fields live on the 2×1 field grid (FIELD_TEXEL_W);
// the 1×1 colour lattice persists only as the terrain's RGBA pixels.
export function validGroundArtifact(ground) {
    const field = ground?.field;
    const mask = ground?.puddleMask;
    const w = MAP_SIZE * TILE_WIDTH;
    const h = MAP_SIZE * TILE_HEIGHT;
    const cols = w / FIELD_TEXEL_W;
    return field?.cols === cols && field.rows === h && field.texelW === FIELD_TEXEL_W
        && field.bounds?.x === -MAP_SIZE * HALF_W && field.bounds.y === -HALF_H
        && field.bounds.w === w && field.bounds.h === h
        && field.classes instanceof Uint8Array && field.classes.length === cols * h
        && (field.weather === undefined || validGroundWeather(field.weather))
        && (field.dewSites === undefined || field.dewSites === null || validDewSites(field.dewSites))
        && mask?.cols === cols && mask.rows === h && mask.texelW === FIELD_TEXEL_W
        && mask.x0 === field.bounds.x && mask.y0 === field.bounds.y
        && mask.data instanceof Uint8Array && mask.data.length === cols * h
        && typeof mask.revision === 'string'
        && (ground.groundBakeMs === undefined || Number.isFinite(ground.groundBakeMs))
        && (ground.groundWinterBakeMs === undefined || Number.isFinite(ground.groundWinterBakeMs));
}

export function restoreGroundArtifact(renderer, ground) {
    if (!validGroundArtifact(ground)) throw new Error('Invalid terrain ground artifact');
    renderer.groundField = groundFieldFrom(ground.field);
    renderer.groundPuddleMask = withWeatherField(ground.puddleMask, ground.field.weather);
    renderer.groundBakeMs = ground.groundBakeMs;
    renderer.groundWinterBakeMs = ground.groundWinterBakeMs;
}

// ---- GPU material sidecar -------------------------------------------------

// Repaints the land classes of the quarter-res terrain material map from the
// ground class buffer, so GPU material response (wet sheen on paving, earth
// on paths) follows the baked organic edges instead of tile diamonds. Writes
// only land texels, through a transparent layer (no read-back): pixels the
// buffer calls water keep their class for the coast pass, and timber decks
// over water keep theirs. Bake-time only.
export function paintGroundMaterial(ctx, renderer, cached, scale, idForClass) {
    const field = renderer.groundField;
    if (!field || !cached?.bounds || typeof document === 'undefined') return;
    const step = 1 / scale;
    const x0 = Math.max(0, Math.floor((field.bounds.x - cached.bounds.x) * scale));
    const y0 = Math.max(0, Math.floor((field.bounds.y - cached.bounds.y) * scale));
    const x1 = Math.min(ctx.canvas.width, Math.ceil((field.bounds.x + field.bounds.w - cached.bounds.x) * scale));
    const y1 = Math.min(ctx.canvas.height, Math.ceil((field.bounds.y + field.bounds.h - cached.bounds.y) * scale));
    if (x1 <= x0 || y1 <= y0) return;
    const w = x1 - x0;
    const h = y1 - y0;
    const image = new ImageData(w, h);
    const data = image.data;
    for (let py = 0; py < h; py++) {
        const wy = cached.bounds.y + (y0 + py + 0.5) * step;
        for (let px = 0; px < w; px++) {
            const id = idForClass[field.classAt(cached.bounds.x + (x0 + px + 0.5) * step, wy)];
            if (id === undefined) continue;
            const o = (py * w + px) * 4;
            data[o] = id;
            data[o + 3] = 255;
        }
    }
    const layer = document.createElement('canvas');
    layer.width = w;
    layer.height = h;
    try {
        layer.getContext('2d').putImageData(image, 0, 0);
        ctx.drawImage(layer, x0, y0);
    } finally {
        releaseCanvasBackingStore(layer);
    }
}
