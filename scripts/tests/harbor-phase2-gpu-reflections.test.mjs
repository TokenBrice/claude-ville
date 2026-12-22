// Phase 2 Track 2A — open-sea hull reflections (WebGL2 / WebGPU / Canvas
// parity), the WebGPU planar mirror's waterline foot and the 2:1 iso bow and
// stern ripple impulses.
//
// 2.1 — a reflect record may draw over painted water (coast field flag 4) or
// over the open sea outside the map diamond: off the coast lattice, or on a
// lattice cell with neither the water nor the wet-sand flag whose centre lies
// past CoastBake's outer split (u or v < -0.5, or > MAP_SIZE - 0.44); never
// above the horizon. Over the open sea it tints toward the open sea's own
// stop. The gate is checked against the REAL coast bake (registerCoastBake
// over the live village), whose outer shelf clears every cell as deep as the
// open sea to CLASS_NONE (TEXEL_OPEN) right from the diamond's edge, out
// through Euclidean corner arcs — the shelf-ring rule this replaces dropped
// those cells, and with them the anchored roadstead hulls' reflections.
// 2.2 — `planarMirrorFoot` honours heave at every tide level (L = 0 too) and
// the bow / stern ripple impulses sit on the hull's 2:1 iso axis, on the
// side of the view the strip actually paints.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { SCENE_FRAGMENT } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';
import { assembleScene } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/index.js';
import { sceneWgsl } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/scene.js';
import { planarMirrorFoot } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';
import {
    COAST_FIELD_FLAGS,
    OCEAN_HORIZON_WORLD_Y,
    OPEN_SEA_STOPS,
    harborMirrorProfile,
    openSeaDepthAt,
    openSeaStopAt,
    registerCoastBake,
} from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import {
    HULL_REFLECTION_NONE,
    HULL_REFLECTION_OPEN_SEA,
    HULL_REFLECTION_WATER,
    drawHullFallback,
    gatedReflectionCacheSize,
    hullBowOffset,
    hullGeometry,
    hullRecords,
    hullReflectionCoverage,
    hullReflectionCoverageScans,
    hullReflectionGate,
    hullReflectionOpenSeaRgb,
    hullStrip,
} from '../../claudeville/src/presentation/character-mode/HarborHulls.js';
import {
    COAST_ANCHORAGE_SLOTS,
    COMMIT_LAGOON_SQUAD_ANCHORAGES,
    HARBOR_OPEN_SEA_CORRIDORS,
    HARBOR_SQUAD_ANCHORAGES,
    composeCorridorPath,
} from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { SceneryEngine } from '../../claudeville/src/presentation/character-mode/SceneryEngine.js';
import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../claudeville/src/config/constants.js';

const WEBGPU_SOURCE = new URL('../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js', import.meta.url);

// CoastBake's texel roles (module-private): a texel the outer shelf left
// clear for the open sea, and a dry texel (spit sand, cliff face, ice).
const TEXEL_OPEN = 249;
const TEXEL_LAND = 250;
// The outer split the gate reads (CoastBake classifyCoast's `lower` and its
// in-map test).
const SPLIT_LO = -0.5;
const SPLIT_HI = MAP_SIZE - 0.44;
// The shelf-ring bounds of the rule this replaces.
const OLD_LO = -4.5;
const OLD_HI = 43.5;

function tileUv(x, y) {
    return { u: y / TILE_HEIGHT + x / TILE_WIDTH, v: y / TILE_HEIGHT - x / TILE_WIDTH };
}
function toWorld(tileX, tileY) {
    return [(tileX - tileY) * TILE_WIDTH / 2, (tileX + tileY) * TILE_HEIGHT / 2];
}

// The real coast bake over the live village (the bridge-circulation world
// plus registerCoastBake's two passes on a recording context): its resident
// water fields and the coast pass's per-texel roles.
function bakeRealCoast() {
    const noise = Object.create(IsometricRenderer.prototype);
    const terrainSeed = [];
    for (let y = 0; y < MAP_SIZE; y++) for (let x = 0; x < MAP_SIZE; x++) terrainSeed.push(noise._tileNoise(x, y));
    const buildings = new Map(BUILDING_DEFS.map(def => [def.type, new Building(def)]));
    const scenery = new SceneryEngine({
        world: { buildings },
        terrainSeed,
        tileNoise: (x, y) => noise._tileNoise(x, y),
        smoothNoise: (x, y, scale) => noise._smoothNoise(x, y, scale),
    });
    scenery.generateBridges();
    const renderer = {
        world: { buildings },
        waterTiles: scenery.getWaterTiles(),
        shoreTiles: scenery.getShoreTiles(),
        bridgeTiles: scenery.getBridgeTiles(),
        waterMeta: scenery.getWaterMeta(),
        pathTiles: new Set(),
        scenery,
        terrainSeed,
        _tileNoise: (x, y) => noise._tileNoise(x, y),
        _smoothNoise: (x, y, scale) => noise._smoothNoise(x, y, scale),
    };
    const passes = [];
    renderer.registerTerrainBakePass = pass => { passes.push(pass); return () => {}; };
    registerCoastBake(renderer);
    let image = null;
    const ctx = {
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        getImageData(x, y, w, h) {
            if (w === 1) return { data: new Uint8ClampedArray(4) };
            return image || { data: new Uint8ClampedArray(w * h * 4) };
        },
        putImageData(value) { image = value; },
    };
    passes[0].draw(ctx, renderer);
    const coast = renderer._coastBake.coast;
    const role = coast.baked.role.slice();
    const buffer = { x: coast.x, y: coast.y, w: coast.baked.w, h: coast.baked.h, role };
    passes[1].draw(ctx, renderer);
    return { fields: renderer._coastBake.waterFields, buffer };
}

const REAL = bakeRealCoast();
const FIELDS = REAL.fields;
const BUFFER = REAL.buffer;

function roleAt(x, y) {
    const i = x - BUFFER.x;
    const j = y - BUFFER.y;
    return i < 0 || j < 0 || i >= BUFFER.w || j >= BUFFER.h ? -1 : BUFFER.role[j * BUFFER.w + i];
}

function cellOf(world, fields) {
    const cell = [Math.floor((world[0] - fields.x) * 0.5), Math.floor((world[1] - fields.y) * 0.5)];
    const inField = cell[0] >= 0 && cell[1] >= 0 && cell[0] < fields.cols && cell[1] < fields.rows;
    const flags = inField ? fields.coastField[(cell[1] * fields.cols + cell[0]) * 2 + 1] : 0;
    const c = [cell[0] * 2 + fields.x + 1, cell[1] * 2 + fields.y + 1];
    return { inField, flags, u: c[1] / 32 + c[0] / 64, v: c[1] / 32 - c[0] / 64 };
}

// A uniform water-field stub (every cell painted water, or none) on the real
// rect, for the cached-reflection paths.
function makeFields({ landEverywhere = false, waterEverywhere = false } = {}) {
    const coastField = new Uint8Array(FIELDS.cols * FIELDS.rows * 2);
    if (waterEverywhere && !landEverywhere) for (let k = 1; k < coastField.length; k += 2) coastField[k] = COAST_FIELD_FLAGS.water;
    return { x: FIELDS.x, y: FIELDS.y, cols: FIELDS.cols, rows: FIELDS.rows, coastField, revision: waterEverywhere ? 'water' : 'land' };
}

// An independent JS transliteration of the shaders' gate (GLSL
// `reflectOverOpenSea` plus the flag-4 test), over a world pixel centre.
function shaderGate(world, fields) {
    const { inField, flags, u, v } = cellOf(world, fields);
    let open = false;
    if (world[1] >= OCEAN_HORIZON_WORLD_Y) {
        if (!inField) open = true;
        else if ((flags & 12) === 0) open = Math.min(u, v) < -0.5 || Math.max(u, v) > 39.56;
    }
    if (open) return HULL_REFLECTION_OPEN_SEA;
    if (!inField || (flags & 4) === 0) return HULL_REFLECTION_NONE;
    return HULL_REFLECTION_WATER;
}

// The Phase 2 shelf-ring rule this replaces (u or v past [-4.5, 43.5]).
function shelfRingGate(world, fields) {
    const { inField, flags, u, v } = cellOf(world, fields);
    if (world[1] < OCEAN_HORIZON_WORLD_Y) return HULL_REFLECTION_NONE;
    if (!inField) return HULL_REFLECTION_OPEN_SEA;
    if (flags & 4) return HULL_REFLECTION_WATER;
    return Math.min(u, v) < OLD_LO || Math.max(u, v) > OLD_HI ? HULL_REFLECTION_OPEN_SEA : HULL_REFLECTION_NONE;
}

// The pre-Phase-2 rule: painted water only.
function legacyGate(world, fields) {
    const cell = [Math.floor((world[0] - fields.x) * 0.5), Math.floor((world[1] - fields.y) * 0.5)];
    const inField = cell[0] >= 0 && cell[1] >= 0 && cell[0] < fields.cols && cell[1] < fields.rows;
    return inField && (fields.coastField[(cell[1] * fields.cols + cell[0]) * 2 + 1] & 4) !== 0;
}

function bodyOf(source, name, open = '{') {
    const at = source.indexOf(name);
    assert.ok(at >= 0, `${name} present`);
    let i = source.indexOf(open, at);
    let depth = 0;
    for (let j = i; j < source.length; j++) {
        if (source[j] === '{') depth++;
        else if (source[j] === '}' && --depth === 0) return source.slice(at, j + 1);
    }
    throw new Error(`unbalanced ${name}`);
}

// GLSL / WGSL normalised to one token stream, so the two gates compare
// expression for expression.
function normalise(src) {
    return src
        .replace(/fn reflectOverOpenSea\(world: vec2f, inField: bool, flags: u32\) -> bool/, 'REFLECT_SIG')
        .replace(/bool reflectOverOpenSea\(vec2 world, bool inField, uint flags\)/, 'REFLECT_SIG')
        .replace(/frame\.coastRect/g, 'u_coastRect')
        .replace(/\b(let|float|vec2)\s+(?=[a-z])/g, '')
        .replace(/[{}]/g, '')
        .replace(/\s+/g, ' ')
        .replace(/if \((.*?)\) return/g, 'if ($1) return')
        .trim();
}

test('2.1: GLSL and WGSL carry the same open-sea reflection gate, constants included', () => {
    const glsl = bodyOf(SCENE_FRAGMENT, 'bool reflectOverOpenSea(');
    const wgsl = bodyOf(sceneWgsl(), 'fn reflectOverOpenSea(');
    for (const src of [glsl, wgsl]) {
        assert.match(src, /world\.y < OPEN_SEA_HORIZON_Y\) \{? ?return false;/);
        assert.match(src, /if \(!inField\) \{? ?return true;/);
        assert.match(src, /\(flags & 12u\) != 0u\) \{? ?return false;/);
        assert.match(src, /floor\(\(world - (u_coastRect|frame\.coastRect)\.xy\) \* 0\.5\) \* 2\.0 \+ (u_coastRect|frame\.coastRect)\.xy \+ 1\.0/);
        assert.match(src, /c\.y \/ 32\.0 \+ c\.x \/ 64\.0/);
        assert.match(src, /c\.y \/ 32\.0 - c\.x \/ 64\.0/);
        assert.match(src, /min\(u, v\) < -0\.5 \|\| max\(u, v\) > 39\.56;/);
        assert.doesNotMatch(src, /-4\.5|43\.5/, 'no shelf-ring bound');
        assert.match(src, /coastRect\.z <= 0\.0/);
    }
    assert.equal(normalise(glsl), normalise(wgsl), 'bit-identical gate expressions');
    assert.equal(COAST_FIELD_FLAGS.water | COAST_FIELD_FLAGS.wetSand, 12);
    assert.equal(SPLIT_HI.toFixed(2), '39.56');
    assert.match(SCENE_FRAGMENT, new RegExp(`const float OPEN_SEA_HORIZON_Y = ${OCEAN_HORIZON_WORLD_Y.toFixed(1)};`));
    assert.match(assembleScene(), new RegExp(`const OPEN_SEA_HORIZON_Y: f32 = ${OCEAN_HORIZON_WORLD_Y.toFixed(1)};`));
});

test('2.1: both reflect paths admit the open sea and tint toward openSeaStop', () => {
    assert.match(SCENE_FRAGMENT, /bool reflectInField = coastFieldAt\(v_world, reflectSd, reflectFlags\);\s+[\s\S]{0,200}reflectOpen = reflectOverOpenSea\(v_world, reflectInField, reflectFlags\);\s+if \(!reflectOpen && \(!reflectInField \|\| \(reflectFlags & 4u\) == 0u\)\) discard;/);
    assert.match(SCENE_FRAGMENT, /vec2 reflectCell = floor\(v_world\);\s+vec3 reflectStop = reflectOpen \? seaStopRgb\(openSeaStop\(openSeaDepth\(reflectCell\), waterBayer4\(reflectCell\)\)\) : WATER_STOPS\[waterStopForSd\(reflectSd\)\];\s+albedo\.rgb = mix\(albedo\.rgb, reflectStop, 0\.38\);/);
    for (const wgsl of [sceneWgsl(), sceneWgsl(false, true), sceneWgsl(true, false)]) {
        assert.match(wgsl, /let reflectInField = coastFieldAt\(v_world, &reflectSd, &reflectFlags\);\s+[\s\S]{0,120}reflectOpen = reflectOverOpenSea\(v_world, reflectInField, reflectFlags\);\s+if \(!reflectOpen && \(!reflectInField \|\| \(reflectFlags & 4u\) == 0u\)\) \{ discard; \}/);
        assert.match(wgsl, /let reflectCell = floor\(v_world\);\s+var reflectStop = waterStopRgb\(waterStopForSd\(reflectSd\)\);\s+if \(reflectOpen\) \{ reflectStop = seaStopRgb\(openSeaStop\(openSeaDepth\(reflectCell\), waterBayer4\(reflectCell\)\)\); \}\s+albedoRgba = vec4f\(mix\(albedoRgba\.rgb, reflectStop, 0\.38\), albedoRgba\.a\);/);
    }
    // The old flag-4-only discard is gone from both.
    assert.doesNotMatch(SCENE_FRAGMENT, /if \(!coastFieldAt\(v_world, reflectSd, reflectFlags\) \|\| \(reflectFlags & 4u\) == 0u\) discard;/);
    assert.doesNotMatch(sceneWgsl(), /if \(!coastFieldAt\(v_world, &reflectSd, &reflectFlags\) \|\| \(reflectFlags & 4u\) == 0u\)/);
    // Every helper the tint reads is in the assembled modules.
    for (const name of ['float openSeaStop(', 'float openSeaDepth(', 'float waterBayer4(', 'vec3 seaStopRgb(']) assert.ok(SCENE_FRAGMENT.includes(name), name);
    const assembled = assembleScene();
    for (const name of ['fn openSeaStop(', 'fn openSeaDepth(', 'fn waterBayer4(', 'fn seaStopRgb(', 'fn reflectOverOpenSea(']) assert.ok(assembled.includes(name), name);
});

test('2.1: the JS mirror of the shader gate at the named open-sea anchors, the rect edge, land and the horizon', () => {
    const cases = [
        // [label, world px, expected, legacy-admitted]
        ['open-sea.se (inside the rect, past the shelf)', [1280, 1152], HULL_REFLECTION_OPEN_SEA, false],
        ['x = 1535 (last rect column)', [1535, 600], HULL_REFLECTION_OPEN_SEA, false],
        ['x = 1536 (first column off the rect)', [1536, 600], HULL_REFLECTION_OPEN_SEA, false],
        ['open-sea.east', [1760, 976], HULL_REFLECTION_OPEN_SEA, false],
        ['open-sea.ne', [1920, 640], HULL_REFLECTION_OPEN_SEA, false],
        ['Lagoon West -> open-sea.lagoon-ne (984, 473)', [984, 473], HULL_REFLECTION_OPEN_SEA, false],
        ['Lagoon West -> open-sea.lagoon-ne (985, 472)', [985, 472], HULL_REFLECTION_OPEN_SEA, false],
        ['inside land (the village)', [0, 600], HULL_REFLECTION_NONE, false],
        ['above the horizon, off the rect', [2000, -150], HULL_REFLECTION_NONE, false],
        ['above the horizon, over the map column', [0, -150], HULL_REFLECTION_NONE, false],
        ['the horizon row itself', [2000, OCEAN_HORIZON_WORLD_Y], HULL_REFLECTION_OPEN_SEA, false],
    ];
    for (const [label, [x, y], expected, legacy] of cases) {
        const centre = [x + 0.5, y + 0.5];
        assert.equal(hullReflectionGate(x, y, FIELDS), expected, `${label}: Canvas gate`);
        assert.equal(shaderGate(centre, FIELDS), expected, `${label}: shader transliteration`);
        assert.equal(legacyGate(centre, FIELDS), legacy, `${label}: pre-Phase-2 rule`);
    }
    // The two corridor pixels the live review caught: the bake leaves them to
    // the open sea (TEXEL_OPEN, no flag) inside the old shelf ring, so the
    // shelf-ring rule dropped them.
    for (const [x, y] of [[984, 473], [985, 472]]) {
        assert.equal(roleAt(x, y), TEXEL_OPEN, `(${x}, ${y}) is open sea in the bake`);
        assert.equal(shelfRingGate([x + 0.5, y + 0.5], FIELDS), HULL_REFLECTION_NONE, `(${x}, ${y}) dropped by the shelf ring`);
    }
});

test('2.1 real bake: every texel the outer shelf leaves to the open sea admits a reflection, corner arcs included', () => {
    let open = 0;
    let ringDropped = 0;
    let corner = 0;
    let shelfCleared = 0;
    for (let j = 0; j < BUFFER.h; j++) {
        const y = BUFFER.y + j;
        if (y < OCEAN_HORIZON_WORLD_Y) continue;
        for (let i = 0; i < BUFFER.w; i++) {
            if (BUFFER.role[j * BUFFER.w + i] !== TEXEL_OPEN) continue;
            const x = BUFFER.x + i;
            open++;
            const gate = hullReflectionGate(x, y, FIELDS);
            if (gate === HULL_REFLECTION_NONE) assert.fail(`open-sea texel (${x}, ${y}) gated off`);
            assert.equal(shaderGate([x + 0.5, y + 0.5], FIELDS), gate, `(${x}, ${y}) Canvas == shader`);
            if (shelfRingGate([x + 0.5, y + 0.5], FIELDS) === HULL_REFLECTION_NONE) ringDropped++;
            const { u, v } = cellOf([x + 0.5, y + 0.5], FIELDS);
            const outU = u < SPLIT_LO || u > SPLIT_HI;
            const outV = v < SPLIT_LO || v > SPLIT_HI;
            if (outU && outV) corner++;
            if (Math.max(u, v) > SPLIT_HI && Math.max(u, v) < OLD_HI) shelfCleared++;
        }
    }
    assert.ok(open > 300000, `open-sea texels ${open}`);
    // The shelf ring dropped almost all of them: the bake clears the shelf
    // to the open sea from the diamond's edge, not 4 tiles out.
    assert.ok(ringDropped > open * 0.9, `shelf ring dropped ${ringDropped} of ${open}`);
    assert.ok(corner > 1000, `corner-arc texels ${corner}`);
    assert.ok(shelfCleared > 50000, `cleared deep-shelf texels on the lower edges ${shelfCleared}`);
});

test('2.1 real bake: no dry texel inside the map and no wet sand admits a reflection', () => {
    let land = 0;
    let wet = 0;
    for (let j = 0; j < BUFFER.h; j += 1) {
        const y = BUFFER.y + j;
        if (y < OCEAN_HORIZON_WORLD_Y) continue;
        for (let i = 0; i < BUFFER.w; i += 1) {
            const x = BUFFER.x + i;
            const { inField, flags, u, v } = cellOf([x + 0.5, y + 0.5], FIELDS);
            if (!inField) continue;
            const inside = u >= SPLIT_LO && v >= SPLIT_LO && u <= SPLIT_HI && v <= SPLIT_HI;
            if (flags & COAST_FIELD_FLAGS.wetSand && !(flags & COAST_FIELD_FLAGS.water)) {
                wet++;
                assert.equal(hullReflectionGate(x, y, FIELDS), HULL_REFLECTION_NONE, `wet sand (${x}, ${y})`);
            } else if (inside && !(flags & COAST_FIELD_FLAGS.water)) {
                land++;
                assert.equal(hullReflectionGate(x, y, FIELDS), HULL_REFLECTION_NONE, `in-map dry (${x}, ${y})`);
            }
        }
    }
    assert.ok(land > 100000 && wet > 1000, `land ${land}, wet ${wet}`);
});

// Every place a hull floats: each squad, lagoon and coast slot (rows 0..2),
// and every corridor path from every anchorage, sampled densely.
const ANCHORAGES = [...HARBOR_SQUAD_ANCHORAGES, ...COMMIT_LAGOON_SQUAD_ANCHORAGES, ...COAST_ANCHORAGE_SLOTS];
function slotTiles(anchorage) {
    const out = [];
    for (let row = 0; row < 3; row++) {
        for (let col = 0; col < (anchorage.columns || 1); col++) {
            out.push({
                tileX: anchorage.tileX + col * (anchorage.columnDx || 0) + row * (anchorage.rowDx || 0),
                tileY: anchorage.tileY + col * (anchorage.columnDy || 0) + row * (anchorage.rowDy || 0),
            });
        }
    }
    return out;
}
// A generous reflection footprint around a hull's waterline foot: 128 px
// wide and 96 px deep, past any hull frame's mirrored rows.
const FOOT_HALF_W = 64;
const FOOT_DEPTH = 96;

function footprintStats(x, y) {
    let openDropped = 0;
    let ringDropped = 0;
    let outerLand = 0;
    let cleared = 0;
    for (let ry = Math.floor(y); ry < y + FOOT_DEPTH; ry++) {
        for (let rx = Math.floor(x - FOOT_HALF_W); rx < x + FOOT_HALF_W; rx++) {
            const role = roleAt(rx, ry);
            const gate = hullReflectionGate(rx, ry, FIELDS);
            if (role === TEXEL_OPEN) {
                if (gate === HULL_REFLECTION_NONE) openDropped++;
                if (shelfRingGate([rx + 0.5, ry + 0.5], FIELDS) === HULL_REFLECTION_NONE) ringDropped++;
                const { u } = cellOf([rx + 0.5, ry + 0.5], FIELDS);
                if (u > 39.8 && u < 42.8) cleared++;
            } else if (role === TEXEL_LAND && gate === HULL_REFLECTION_OPEN_SEA) outerLand++;
        }
    }
    return { openDropped, ringDropped, outerLand, cleared };
}

test('2.1 real bake: every anchored roadstead hull keeps its full open-sea reflection', () => {
    let hulls = 0;
    let ringBroken = 0;
    let onCleared = 0;
    for (const anchorage of HARBOR_SQUAD_ANCHORAGES.filter(a => a.zone === 'outer-roadstead')) {
        for (const tile of slotTiles(anchorage)) {
            const [x, y] = toWorld(tile.tileX, tile.tileY);
            const stats = footprintStats(x, y);
            hulls++;
            assert.equal(stats.openDropped, 0, `${anchorage.name} (${tile.tileX.toFixed(2)}, ${tile.tileY.toFixed(2)}) open sea gated off`);
            assert.equal(stats.outerLand, 0, `${anchorage.name}: no outer dry texel under the hull`);
            if (stats.ringDropped) ringBroken++;
            if (stats.cleared) onCleared++;
        }
    }
    assert.equal(hulls, 24);
    // The handover cells u = 39.8..42.8 sit under the roadstead moorings,
    // and the shelf-ring rule dropped reflections there.
    assert.ok(onCleared >= 12, `${onCleared} moorings over cleared deep-shelf cells`);
    assert.ok(ringBroken >= 12, `${ringBroken} moorings the shelf ring broke`);
});

test('2.1 real bake: every mooring and corridor reflects over the open sea and never over outer dry land', () => {
    let samples = 0;
    let ringBroken = 0;
    for (const anchorage of ANCHORAGES) {
        for (const tile of slotTiles(anchorage)) {
            const [x, y] = toWorld(tile.tileX, tile.tileY);
            const stats = footprintStats(x, y);
            assert.equal(stats.outerLand, 0, `${anchorage.name}: outer dry texel admitted`);
            assert.equal(stats.openDropped, 0, `${anchorage.name}: open sea gated off`);
        }
        for (const corridorId of Object.keys(HARBOR_OPEN_SEA_CORRIDORS)) {
            const path = composeCorridorPath(anchorage, corridorId);
            for (let i = 0; i + 1 < path.length; i++) {
                const a = path[i];
                const b = path[i + 1];
                const steps = Math.max(1, Math.ceil(Math.hypot(b.tileX - a.tileX, b.tileY - a.tileY) * 2));
                for (let k = 0; k < steps; k++) {
                    const t = k / steps;
                    const [x, y] = toWorld(a.tileX + (b.tileX - a.tileX) * t, a.tileY + (b.tileY - a.tileY) * t);
                    if (y + FOOT_DEPTH < OCEAN_HORIZON_WORLD_Y) continue;
                    const stats = footprintStats(x, y);
                    samples++;
                    assert.equal(stats.outerLand, 0, `${anchorage.name} -> ${corridorId} at (${x.toFixed(0)}, ${y.toFixed(0)}): outer dry texel admitted`);
                    assert.equal(stats.openDropped, 0, `${anchorage.name} -> ${corridorId} at (${x.toFixed(0)}, ${y.toFixed(0)}): open sea gated off`);
                    if (stats.ringDropped) ringBroken++;
                }
            }
        }
    }
    assert.ok(samples > 1000, `${samples} corridor samples`);
    assert.ok(ringBroken > 100, `${ringBroken} corridor samples the shelf ring broke`);
});

test('2.1: the gate never pops along the rect edge or the map edge (Canvas == shader on a dense sweep)', () => {
    let opened = 0;
    for (let y = -160; y < 1420; y += 3) {
        for (const x of [-1600, -1537, -1536, -1535, -1400, -1280, -900, -300, 0, 300, 900, 1200, 1280, 1400, 1534, 1535, 1536, 1537, 1700]) {
            const expected = shaderGate([x + 0.5, y + 0.5], FIELDS);
            assert.equal(hullReflectionGate(x, y, FIELDS), expected, `(${x}, ${y})`);
            if (expected === HULL_REFLECTION_OPEN_SEA) opened++;
        }
        // Across x = 1535 | 1536 the open sea reads the same on both sides.
        if (y >= OCEAN_HORIZON_WORLD_Y) {
            assert.equal(hullReflectionGate(1535, y, FIELDS), hullReflectionGate(1536, y, FIELDS), `edge at row ${y}`);
            assert.equal(hullReflectionGate(-1537, y, FIELDS), hullReflectionGate(-1536, y, FIELDS), `west edge at row ${y}`);
        }
    }
    assert.ok(opened > 500);
    // Dense walks out across the SE and NE map edges by the roadsteads: every
    // painted-water cell and open-sea texel reflects, so painted water hands
    // straight over to the open sea with no gap texel.
    let walked = 0;
    for (const [x0, y0, dx, dy] of [[1000, 700, 2, 1], [1000, 700, 2, -1], [500, 940, 2, 1]]) {
        let sawWater = false;
        let sawOpen = false;
        for (let t = 0; t < 300; t++) {
            const x = x0 + t * dx;
            const y = y0 + ((t * dy) >> 1);
            if (x >= FIELDS.x + FIELDS.cols * 2 || y < OCEAN_HORIZON_WORLD_Y) break;
            // Open-sea texels and painted-water cells (a lone water texel in
            // a cell a cliff face claimed reads as that cell, on every backend).
            if (roleAt(x, y) !== TEXEL_OPEN && !(cellOf([x + 0.5, y + 0.5], FIELDS).flags & COAST_FIELD_FLAGS.water)) continue;
            const gate = hullReflectionGate(x, y, FIELDS);
            assert.notEqual(gate, HULL_REFLECTION_NONE, `gap at (${x}, ${y})`);
            if (gate === HULL_REFLECTION_WATER) sawWater = true;
            else sawOpen = true;
            walked++;
        }
        assert.ok(sawWater && sawOpen, `walk from (${x0}, ${y0}) crosses water into the open sea`);
    }
    assert.ok(walked > 300);
});

test('2.1: the open-sea tint is the open sea\'s own stop at each texel', () => {
    for (const [x, y] of [[1280, 1152], [1536, 600], [1760, 976], [1920, 640], [1535, 600]]) {
        const rgb = hullReflectionOpenSeaRgb(x, y);
        assert.ok(OPEN_SEA_STOPS.includes(rgb), `(${x}, ${y}) takes an open-sea stop`);
        // The stop follows openSeaStopAt(openSeaDepthAt) for one of the 16
        // Bayer orders, never the fixed shallow reflection stop.
        const depth = openSeaDepthAt(x, y);
        const candidates = new Set([openSeaStopAt(depth, 0), openSeaStopAt(depth, 0.999)].map(stop => OPEN_SEA_STOPS[stop]));
        assert.ok(candidates.has(rgb), `(${x}, ${y}) stop within the seam`);
    }
    // Far below the horizon the sea is at its deepest stop on every texel.
    assert.equal(hullReflectionOpenSeaRgb(1920, 1300), OPEN_SEA_STOPS[OPEN_SEA_STOPS.length - 1]);
    // At the horizon it is the lighter stop 2.
    assert.equal(hullReflectionOpenSeaRgb(2000, OCEAN_HORIZON_WORLD_Y), OPEN_SEA_STOPS[2]);
});

test('2.2: planarMirrorFoot honours heave at every tide level, L = 0 included', () => {
    const strip = { image: { width: 32, height: 24 }, frameWidth: 32, anchorX: 16, anchorY: 20 };
    for (const bob of [-1, 0, 1, 2]) {
        for (const waterZ of [-2, -1, 0, 1, 2]) {
            const hull = hullRecords({ id: 'heave', strip, x: 200, y: 830, frame: 0, bob, tide: waterZ, reflect: false })
                .find(record => record.id === 'harbor:hull:heave');
            assert.equal(planarMirrorFoot(hull, waterZ), hull.y + hull.height - 1 + waterZ, `bob ${bob}, waterZ ${waterZ}`);
        }
    }
    // The regression: a heaving hull at mean tide used to fall back to its
    // level footY, opening a gap of one row per texel of heave.
    const heaving = hullRecords({ id: 'mean', strip, x: 200, y: 830, frame: 0, bob: 1, tide: 0, reflect: false })
        .find(record => record.id === 'harbor:hull:mean');
    assert.equal(heaving.footY, 830);
    assert.equal(planarMirrorFoot(heaving, 0), 829);
    // Every other record keeps its own foot.
    assert.equal(planarMirrorFoot({ id: 'prop:x', y: 10, height: 20, footY: 40 }, 0), 40);
    assert.equal(planarMirrorFoot({ id: 'prop:x', y: 10, height: 20, mirrorFootY: 33, footY: 40 }, 2), 33);
    assert.equal(planarMirrorFoot({ id: 'prop:x', y: 10, height: 20 }, 1), 30);
    // An absent water level reads as 0, never NaN.
    assert.equal(planarMirrorFoot(heaving, undefined), 829);
});

test('2.2: bowOffsetY follows the 2:1 iso diagonal for all four views', () => {
    // Screen travel per view (HarborHulls DIRECTION_ANGLES, Projection's
    // tile diagonals): se (+x, +y), sw (-x, +y), nw (-x, -y), ne (+x, -y).
    const expected = { sw: [-1, 1], se: [1, 1], nw: [-1, -1], ne: [1, -1] };
    // A four-view strip: every heading paints its own view.
    const image = { width: 40 * 20, height: 30 };
    const assets = {
        get: () => image,
        getEntry: () => ({ frames: 20, bowFacing: 'west', directions: ['sw', 'se', 'nw', 'ne'] }),
        getAnchor: () => [20, 26],
    };
    for (const direction of ['sw', 'se', 'nw', 'ne']) {
        const strip = hullStrip(assets, 'prop.harborShip.test', direction);
        assert.equal(strip.direction, direction);
        assert.equal(strip.view, direction);
        const bow = hullBowOffset(strip);
        assert.equal(Math.sign(bow.x), expected[direction][0], `${direction} x side`);
        assert.equal(Math.sign(bow.y), expected[direction][1], `${direction} y side`);
        assert.equal(Math.abs(bow.x), Math.round(40 * 0.30));
        assert.equal(Math.abs(bow.y), Math.round(Math.abs(bow.x) / 2));
        const hull = hullRecords({ id: `bow-${direction}`, strip, x: 300, y: 700, frame: 2, reflect: false })
            .find(record => record.id === `harbor:hull:bow-${direction}`);
        assert.equal(hull.bowOffsetX, bow.x);
        assert.equal(hull.bowOffsetY, bow.y);
        assert.equal(hull.bowOffsetY, (direction.startsWith('n') ? -1 : 1) * Math.round(Math.abs(hull.bowOffsetX) / 2));
    }
    // A strip without a direction reads as the default SW view.
    assert.deepEqual(hullBowOffset({ frameWidth: 40, bowX: -1 }), { x: -12, y: 6 });
});

test('2.2: a single-view strip keeps its bow on the painted view across a SW <-> NW turn (runtime fallback)', () => {
    // The runtime's single-view fallback, on a synthetic 5-frame SW-only strip
    // at the old (pre-4.1) stack50 geometry (985 x 143, bow west). Every
    // shipped hull, stack50 included, now authors both SW and NW; this pins
    // the fallback for any strip without a `directions` list. Asked for NW it
    // paints that same SW art (the same-side fallback), asked for NE / SE its
    // mirror, the SE art.
    const image = { width: 985, height: 143 };
    const assets = {
        get: () => image,
        getEntry: () => ({ frames: 5, bowFacing: 'west' }),
        getAnchor: () => [99, 130],
    };
    const painted = { sw: 'sw', nw: 'sw', se: 'se', ne: 'se' };
    const offsets = {};
    for (const direction of ['sw', 'nw', 'se', 'ne']) {
        const strip = hullStrip(assets, 'prop.harborShip.stack50', direction);
        assert.equal(strip.direction, direction);
        assert.equal(strip.view, painted[direction], `${direction} paints ${painted[direction]}`);
        offsets[direction] = hullBowOffset(strip);
        const hull = hullRecords({ id: `s50-${direction}`, strip, x: 300, y: 700, frame: 2, reflect: false })
            .find(record => record.id === `harbor:hull:s50-${direction}`);
        assert.equal(hull.bowOffsetY, offsets[direction].y);
    }
    // SW <-> NW keeps the very same painted hull, so the same bow point (the
    // old heading-derived sign jumped it 2 x 30 world px across the waterline).
    assert.deepEqual(offsets.nw, offsets.sw);
    assert.deepEqual(offsets.ne, offsets.se);
    assert.equal(Math.abs(offsets.sw.y), 30);
    assert.ok(offsets.sw.x < 0 && offsets.sw.y > 0, 'SW art: bow down-left');
    assert.ok(offsets.se.x > 0 && offsets.se.y > 0, 'SE art: bow down-right');
});

test('2.2: WebGPU bow and stern ripple impulses use (bowOffsetX, bowOffsetY)', async () => {
    const source = await readFile(WEBGPU_SOURCE, 'utf8');
    assert.match(source, /const bowX = r\.bowOffsetX \|\| r\.width \* 0\.3;\s+const bowY = r\.bowOffsetY \|\| 0;\s+impulseAt\(r\.frontCornerX \+ bowX, r\.footY \+ bowY, 'boat', 3, 1, r\.id \+ ':bow'\);\s+impulseAt\(r\.frontCornerX - bowX, r\.footY - bowY, 'wake', 2, 0\.65, r\.id \+ ':stern'\);/);
    assert.doesNotMatch(source, /impulseAt\(r\.frontCornerX \+ bow, r\.footY,/);
    // planarMirrorFoot carries no `waterZ &&` guard.
    assert.doesNotMatch(source, /if \(waterZ && record\.id\?\.startsWith\('harbor:hull:'\)\)/);
});

// ─── Canvas parity ──────────────────────────────────────────────────────────

const RAW = 100;
function installCanvasMock() {
    const created = [];
    function makeCanvas() {
        const canvas = { width: 0, height: 0, _put: null };
        const ctx = {
            drawImage() {},
            getImageData(sx, sy, sw, sh) {
                const data = new Uint8ClampedArray(sw * sh * 4);
                for (let i = 0; i < data.length; i += 4) {
                    data[i] = RAW; data[i + 1] = RAW; data[i + 2] = RAW; data[i + 3] = 255;
                }
                return { width: sw, height: sh, data };
            },
            createImageData(w, h) {
                return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
            },
            putImageData(img) { canvas._put = img; },
        };
        canvas.getContext = () => ctx;
        created.push(canvas);
        return canvas;
    }
    const previous = globalThis.document;
    globalThis.document = { createElement: () => makeCanvas() };
    return { created, restore: () => { globalThis.document = previous; } };
}

function recordingCtx() {
    const draws = [];
    return {
        draws,
        globalAlpha: 1,
        save() {},
        restore() {},
        drawImage(image, ...args) { draws.push({ image, args }); },
    };
}

let stripSeq = 0;
function canvasStrip() {
    stripSeq++;
    const image = { width: 24 * 5, height: 20, id: `img-${stripSeq}` };
    return { spriteId: `test.hull.${stripSeq}`, key: `test.hull.${stripSeq}@sw`, image, frameWidth: 24, frameHeight: 20, frameOffset: 0, anchorX: 12, anchorY: 16, bowX: -1, direction: 'sw' };
}

function reflectionDraws(ctx, strip) {
    // Everything drawn except the hull itself (5-arg/9-arg sourced blit).
    return ctx.draws.filter(draw => draw.image !== strip.image && draw.args.length === 2);
}

test('2.1 Canvas: drawHullFallback draws the cached reflection over painted water, nothing over land', () => {
    const mock = installCanvasMock();
    try {
        const water = makeFields({ waterEverywhere: true });
        const land = makeFields({ landEverywhere: true });
        const strip = canvasStrip();
        const pose = { id: 'w', strip, frame: 2, x: 0, y: 600, bob: 0, alpha: 1, wake: null, collar: false };
        const g = hullGeometry(pose);
        const ry = g.reflectY + g.reflectHeight;
        assert.equal(hullReflectionCoverage(g.x, ry, g.width, g.reflectHeight, water), 'water');
        const ctxWater = recordingCtx();
        drawHullFallback(ctxWater, pose, { waterFields: water });
        const [reflection] = reflectionDraws(ctxWater, strip);
        assert.ok(reflection, 'reflection drawn over water');
        assert.deepEqual(reflection.args, [g.x, ry]);
        // The shallow-stop tint, unchanged: 38 % toward shallowWater[1].
        const px = reflection.image._put.data;
        assert.ok(px[3] > 0);

        assert.equal(hullReflectionCoverage(g.x, ry, g.width, g.reflectHeight, land), 'none');
        const ctxLand = recordingCtx();
        drawHullFallback(ctxLand, pose, { waterFields: land });
        assert.equal(reflectionDraws(ctxLand, strip).length, 0, 'no reflection on a land cell');
        assert.ok(ctxLand.draws.some(draw => draw.image === strip.image), 'the hull still draws');

        // No fields handed in: the old behaviour below the horizon.
        const ctxBare = recordingCtx();
        drawHullFallback(ctxBare, pose);
        assert.equal(reflectionDraws(ctxBare, strip).length, 1);
    } finally {
        mock.restore();
    }
});

test('2.1 Canvas: past the outer shelf the reflection draws, tinted toward the open sea\'s stop', () => {
    const mock = installCanvasMock();
    try {
        const strip = canvasStrip();
        // open-sea.se: inside the coast rect, past the shelf, no water flag.
        const pose = { id: 'se', strip, frame: 2, x: 1280, y: 1140, bob: 0, alpha: 1, wake: null, collar: false };
        const g = hullGeometry(pose);
        const ry = g.reflectY + g.reflectHeight;
        assert.equal(hullReflectionCoverage(g.x, ry, g.width, g.reflectHeight, FIELDS), 'mixed');
        const ctx = recordingCtx();
        drawHullFallback(ctx, pose, { waterFields: FIELDS });
        const [reflection] = reflectionDraws(ctx, strip);
        assert.ok(reflection, 'open-sea reflection drawn');
        assert.deepEqual(reflection.args, [g.x, ry]);
        const { data, width } = reflection.image._put;
        let checked = 0;
        for (let r = 0; r < g.reflectHeight; r++) {
            for (let x = 0; x < width; x++) {
                const i = (r * width + x) * 4;
                if (data[i + 3] === 0) continue;
                assert.equal(hullReflectionGate(g.x + x, ry + r, FIELDS), HULL_REFLECTION_OPEN_SEA);
                const stop = hullReflectionOpenSeaRgb(g.x + x, ry + r);
                for (let c = 0; c < 3; c++) assert.equal(data[i + c], Math.round(RAW + (stop[c] - RAW) * 0.38));
                checked++;
            }
        }
        assert.ok(checked > 100, `checked ${checked} open-sea texels`);
    } finally {
        mock.restore();
    }
});

test('2.1 Canvas: rows above the horizon and land cells stay clear in a mixed reflection', () => {
    const mock = installCanvasMock();
    try {
        const strip = canvasStrip();
        // Off the rect, the reflection straddling the horizon row.
        const pose = { id: 'hz', strip, frame: 2, x: 2000, y: OCEAN_HORIZON_WORLD_Y - 8, bob: 0, alpha: 1, wake: null, collar: false };
        const g = hullGeometry(pose);
        const ry = g.reflectY + g.reflectHeight;
        assert.ok(ry < OCEAN_HORIZON_WORLD_Y && ry + g.reflectHeight > OCEAN_HORIZON_WORLD_Y);
        const ctx = recordingCtx();
        drawHullFallback(ctx, pose, { waterFields: FIELDS });
        const [reflection] = reflectionDraws(ctx, strip);
        const { data, width } = reflection.image._put;
        let above = 0;
        let below = 0;
        for (let r = 0; r < g.reflectHeight; r++) {
            for (let x = 0; x < width; x++) {
                const alpha = data[(r * width + x) * 4 + 3];
                if (ry + r < OCEAN_HORIZON_WORLD_Y) {
                    assert.equal(alpha, 0, `row ${ry + r} above the horizon`);
                    above++;
                } else if (alpha > 0) below++;
            }
        }
        assert.ok(above > 0 && below > 0);

        // The map's land edge: a hull on the shelf whose reflection reaches
        // land keeps only its water texels.
        const shore = { id: 'shore', strip: canvasStrip(), frame: 2, x: 0, y: 1250, bob: 0, alpha: 1, wake: null, collar: false };
        const sg = hullGeometry(shore);
        const sry = sg.reflectY + sg.reflectHeight;
        const sctx = recordingCtx();
        drawHullFallback(sctx, shore, { waterFields: FIELDS });
        const [shoreReflection] = reflectionDraws(sctx, shore.strip);
        const put = shoreReflection.image._put;
        let clear = 0;
        let kept = 0;
        for (let r = 0; r < sg.reflectHeight; r++) {
            for (let x = 0; x < put.width; x++) {
                const gate = hullReflectionGate(sg.x + x, sry + r, FIELDS);
                const alpha = put.data[(r * put.width + x) * 4 + 3];
                if (gate === HULL_REFLECTION_NONE) { assert.equal(alpha, 0); clear++; } else if (alpha > 0) kept++;
            }
        }
        assert.ok(clear > 0 && kept > 0, `clear ${clear}, kept ${kept}`);
    } finally {
        mock.restore();
    }
});

test('2.1 Canvas: hullReflectionCoverage memoizes per rect and fields revision (a moored hull never rescans)', () => {
    const before = hullReflectionCoverageScans();
    // A moored hull bobbing between three rows, ten frames each.
    const verdicts = new Set();
    for (let frame = 0; frame < 30; frame++) {
        verdicts.add(hullReflectionCoverage(1180, 760 + (frame % 3), 48, 30, FIELDS));
    }
    assert.equal(hullReflectionCoverageScans() - before, 3, 'one scan per distinct rect');
    assert.equal(verdicts.size, 1);
    // A new fields revision (a rebake) rescans; the old revision's entry is
    // not reused.
    const rebaked = { ...FIELDS, revision: `${FIELDS.revision}:next` };
    hullReflectionCoverage(1180, 760, 48, 30, rebaked);
    hullReflectionCoverage(1180, 760, 48, 30, rebaked);
    assert.equal(hullReflectionCoverageScans() - before, 4);
    // Constant-time verdicts off the lattice and without fields.
    assert.equal(hullReflectionCoverage(1700, 900, 48, 30, FIELDS), 'mixed');
    assert.equal(hullReflectionCoverage(1700, 900, 48, 30, null), 'water');
    assert.equal(hullReflectionCoverage(1700, OCEAN_HORIZON_WORLD_Y - 40, 48, 30, null), 'none');
    assert.equal(hullReflectionCoverage(1700, OCEAN_HORIZON_WORLD_Y - 10, 48, 30, null), 'mixed');
});

test('2.1 Canvas: the lattice-step coverage scan matches a per-texel brute force on the real bake', () => {
    function brute(x0, y0, w, h, fields) {
        let water = 0;
        let none = 0;
        for (let r = 0; r < h; r++) {
            for (let c = 0; c < w; c++) {
                const gate = hullReflectionGate(x0 + c, y0 + r, fields);
                if (gate === HULL_REFLECTION_WATER) water++;
                else if (gate === HULL_REFLECTION_NONE) none++;
            }
        }
        return water === w * h ? 'water' : none === w * h ? 'none' : 'mixed';
    }
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
    const seen = new Set();
    // Odd and even origins and sizes, across the shore, the open sea, the
    // horizon and the rect's edges.
    const probes = [[1180, 760], [566, 962], [0, 600], [984, 460], [1530, 600], [-1540, 300], [2000, OCEAN_HORIZON_WORLD_Y - 13], [0, OCEAN_HORIZON_WORLD_Y - 7]];
    for (let k = 0; k < 400; k++) {
        const [px, py] = probes[k % probes.length];
        const x0 = px + Math.floor((rand() - 0.5) * 400);
        const y0 = py + Math.floor((rand() - 0.5) * 200);
        const w = 1 + Math.floor(rand() * 60);
        const h = 1 + Math.floor(rand() * 40);
        const fields = { ...FIELDS, revision: `brute-${k}` };
        const verdict = hullReflectionCoverage(x0, y0, w, h, fields);
        assert.equal(verdict, brute(x0, y0, w, h, fields), `(${x0}, ${y0}) ${w}x${h}`);
        seen.add(verdict);
    }
    assert.deepEqual([...seen].sort(), ['mixed', 'none', 'water']);
});

test('2.1 Canvas: a full night harbor of mixed-coverage hulls reuses its gated copies', () => {
    const mock = installCanvasMock();
    try {
        // 14 roadstead and corridor hulls over the open sea, each bobbing
        // through three rows and swinging through three roll frames.
        const poses = [];
        for (let k = 0; k < 14; k++) {
            poses.push({ id: `night-${k}`, strip: canvasStrip(), x: 1100 + (k % 7) * 40, y: 700 + Math.floor(k / 7) * 60, alpha: 1, wake: null, collar: false });
        }
        const frame = (pose, t) => ({ ...pose, frame: 1 + (t % 3), bob: (t >> 1) % 3 - 1 });
        const draw = t => {
            for (const pose of poses) drawHullFallback(recordingCtx(), frame(pose, t), { waterFields: FIELDS });
        };
        for (let t = 0; t < 6; t++) draw(t);
        const warm = mock.created.length;
        assert.ok(gatedReflectionCacheSize() > 24, `cache holds ${gatedReflectionCacheSize()} copies`);
        for (let t = 0; t < 6; t++) draw(t);
        assert.equal(mock.created.length, warm, 'a second cycle builds no new canvas');
    } finally {
        mock.restore();
    }
});

test('the harbor mirror reflects each surface of a column about its own waterline', () => {
    // One column, top down: a wall (rows 10-39, one ground line at y = 60)
    // behind a deck of height 12 (rows 40-59); another ends in a thin piling.
    const w = 24, h = 100;
    const art = new Uint8ClampedArray(w * h * 4);
    const heights = new Uint8ClampedArray(w * h * 4);
    const put = (x, y, height) => {
        art[(y * w + x) * 4 + 3] = 255;
        heights[(y * w + x) * 4] = height;
    };
    for (let y = 10; y < 40; y++) put(2, y, 60 - y);
    for (let y = 40; y < 60; y++) put(2, y, 12);
    for (let x = 12; x < 16; x++) for (let y = 20; y < 70; y++) put(x, y, 12);
    const image = data => ({ width: w, height: h, getContext: () => ({ getImageData: () => ({ data }) }) });
    const columns = harborMirrorProfile(image(art), image(heights));

    const [deck, wall] = [...columns[2]].sort((a, b) => b.start - a.start);
    assert.equal(columns[2].length, 2, 'the wall and the deck are separate runs');
    assert.deepEqual([deck.start, deck.end, deck.flat], [40, 60, true]);
    assert.equal(deck.foot, 72, 'the deck edge stands 12 rows over the water');
    assert.deepEqual([wall.start, wall.end, wall.flat], [10, 40, false]);
    // Every row of the wall shares one ground line, so its mirror is whole.
    for (let y = wall.start; y < wall.end; y++) assert.ok(Math.abs(y + 1 + heights[(y * w + 2) * 4] - wall.foot) <= 1);

    // The piling touches the water at its tip; the deck above keeps its height.
    for (let x = 12; x < 16; x++) {
        const shaft = columns[x].find(run => run.end === 70);
        assert.deepEqual([shaft.foot, shaft.flat], [70, false]);
        const above = columns[x].find(run => run.end === shaft.start);
        assert.equal(above.foot, above.end + 12);
        assert.ok(columns[x].every(run => run.start < run.end));
    }
});
