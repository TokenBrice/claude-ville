import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
    DEFAULT_PHOTOMETRIC_DIR,
    PHOTOMETRIC_STANDING_TARGETS,
    validateSurfaceV1Buffer,
} from '../sprites/bake-depth-channels.mjs';
import { bakeStandingSurfaceV1 } from '../sprites/bake-photometric-surface.mjs';
import { readPng, samePixels } from '../sprites/lib/png.mjs';
import {
    collectSpriteEntries,
    loadSpriteManifest,
    spritesRoot,
    surfaceSidecarPathForEntry,
} from '../sprites/manifest-utils.mjs';
import {
    GpuWorldRendererWebGPU,
    MAX_SURFACE_PAGES,
} from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';
import { buildGpuWorldRecords } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';
import { SCENE_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/scene.js';
import { TREE_SPRITES } from '../../claudeville/src/presentation/character-mode/FoliageRenderer.js';
import { VILLAGE_GATE_BOUNDS } from '../../claudeville/src/config/townPlan.js';
import { buildGpuWorldRecords as buildRecords, terrainSurfaceRecords } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';
import { ChronicleMonuments } from '../../claudeville/src/presentation/character-mode/ChronicleMonuments.js';
import { createDepthDrawable } from '../../claudeville/src/presentation/character-mode/DrawablePass.js';
import { IsleLandmarks } from '../../claudeville/src/presentation/character-mode/IsleLandmarks.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { SceneryEngine } from '../../claudeville/src/presentation/character-mode/SceneryEngine.js';
import { tileToWorldElevated } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { TERRAIN_SURFACE_PROP_IDS } from '../../claudeville/src/presentation/character-mode/TerrainSceneBuild.js';
import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../claudeville/src/config/constants.js';
import { AMBIENT_GROUND_PROPS, DISTRICT_PROPS, SCENIC_POINT_PROPS } from '../../claudeville/src/config/scenery.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { pathForEntry } from '../sprites/manifest-utils.mjs';

const HERO_TREE_IDS = Object.freeze([
    'veg.tree.oak.large',
    'veg.tree.oak.tall',
    'veg.tree.oak.large.b',
    'veg.tree.maple.large',
    'veg.tree.maple.tall',
    'veg.tree.birch.large',
    'veg.tree.birch.tall',
    'veg.tree.willow.large',
    'veg.tree.willow.tall',
    'veg.tree.pine.large',
    'veg.tree.pine.tall',
    'veg.tree.pine.tall.b',
    'veg.tree.poplar.tall',
    'veg.tree.poplar.tall.b',
]);

const HERO_LANDMARK_IDS = Object.freeze([
    'prop.plazaFountain',
    'prop.villageGate',
    'prop.villageWallSeaTower',
]);

const NEW_SURFACE_TARGETS = Object.freeze([
    ...HERO_TREE_IDS.map((id) => ({ id, relPath: `vegetation/${id}.png` })),
    ...HERO_LANDMARK_IDS.map((id) => ({ id, relPath: `props/${id}.png` })),
]);

// Wave B2: the 18 winter tree sheets FoliageRenderer swaps in (treeStateKey):
// 14 deciduous `.bare` sheets and the 4 snow-laden conifer / world-ash sheets.
const WINTER_BARE_TREE_IDS = Object.freeze([
    'veg.tree.oak.large.bare',
    'veg.tree.oak.tall.bare',
    'veg.tree.oak.large.b.bare',
    'veg.tree.oak.small.bare',
    'veg.tree.maple.large.bare',
    'veg.tree.maple.tall.bare',
    'veg.tree.birch.large.bare',
    'veg.tree.birch.tall.bare',
    'veg.tree.birch.small.bare',
    'veg.tree.willow.large.bare',
    'veg.tree.willow.tall.bare',
    'veg.tree.willow.small.bare',
    'veg.tree.poplar.tall.bare',
    'veg.tree.poplar.tall.b.bare',
]);

const WINTER_SNOW_TREE_IDS = Object.freeze([
    'veg.tree.ash.world.snow',
    'veg.tree.pine.large.snow',
    'veg.tree.pine.tall.snow',
    'veg.tree.pine.tall.b.snow',
]);

const WINTER_SURFACE_TARGETS = Object.freeze(
    [...WINTER_BARE_TREE_IDS, ...WINTER_SNOW_TREE_IDS].map((id) => ({ id, relPath: `vegetation/${id}.png` })),
);

// Surface-v1 pages on disk once the winter trees ship (63 before Wave B2).
const WINTER_WAVE_SURFACE_PAGES = 81;

// The standing-target footY rule from bake-depth-channels.mjs: the lowest
// opaque row, clamped to the manifest anchor row (no occluder companion).
function standingFootY(entry, albedo, occluder) {
    const anchorY = Array.isArray(entry?.anchor) && Number.isFinite(entry.anchor[1]) ? entry.anchor[1] : null;
    if (occluder || anchorY === null) return null;
    let botY = albedo.height - 1;
    for (let y = albedo.height - 1; y >= 0; y--) {
        let hit = false;
        for (let x = 0; x < albedo.width; x++) {
            if (albedo.data[(y * albedo.width + x) * 4 + 3] >= 128) { hit = true; break; }
        }
        if (hit) { botY = y; break; }
    }
    return Math.min(botY, anchorY);
}

function walkSurfacePngs(dir, out = []) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walkSurfacePngs(full, out);
        else if (entry.name.endsWith('.surface.png')) out.push(full);
    }
    return out;
}

test('all 17 new hero standing tree & landmark surface-v1 sidecars exist, validate cleanly, and keep rich normal/AO relief', () => {
    const manifest = loadSpriteManifest();
    const byId = new Map(collectSpriteEntries(manifest).map((e) => [e.id, e]));
    const registeredIds = new Set(PHOTOMETRIC_STANDING_TARGETS.map((t) => t.id));

    for (const { id, relPath } of NEW_SURFACE_TARGETS) {
        assert.equal(registeredIds.has(id), true, `${id} registered in PHOTOMETRIC_STANDING_TARGETS`);

        const entry = byId.get(id);
        assert.ok(entry, `${id} exists in manifest.yaml`);
        assert.equal(entry.surfaceSidecar, true, `${id} declares surfaceSidecar: true in manifest.yaml`);
        assert.equal(
            surfaceSidecarPathForEntry(entry),
            relPath.replace(/\.png$/, '.surface.png'),
            `${id} surfaceSidecarPathForEntry matches .surface.png path`,
        );

        const albedoPath = join(spritesRoot, relPath);
        const surfacePath = albedoPath.replace(/\.png$/, '.surface.png');
        const reliefPath = join(DEFAULT_PHOTOMETRIC_DIR, `${id}.relief.png`);

        assert.equal(existsSync(albedoPath), true, `${id} albedo PNG exists`);
        assert.equal(existsSync(surfacePath), true, `${id} .surface.png exists`);
        assert.equal(existsSync(reliefPath), true, `${id} .relief.png exists`);

        const albedo = readPng(albedoPath);
        const surface = readPng(surfacePath);
        const relief = readPng(reliefPath);

        assert.equal(surface.width, albedo.width, `${id} surface width matches albedo`);
        assert.equal(surface.height, albedo.height, `${id} surface height matches albedo`);
        assert.equal(relief.width, albedo.width, `${id} relief width matches albedo`);
        assert.equal(relief.height, albedo.height, `${id} relief height matches albedo`);

        const report = validateSurfaceV1Buffer(surface.data, albedo.data, surface.width, surface.height);
        assert.equal(report.ok, true, `${id} surface-v1 contract valid: ${report.errors.join('; ')}`);
        assert.ok(report.stats.opaquePixels > 0, `${id} has opaque surface coverage`);

        // Confirm real 3D normal diversity, AO dynamic range, and outline-only ink protection.
        const normalIds = new Set();
        for (let i = 0; i < surface.data.length; i += 4) {
            if (surface.data[i + 3] & 128) normalIds.add(surface.data[i + 2] & 63);
        }
        const minNormals = id.startsWith('veg.tree.') ? 10 : 6;
        assert.ok(normalIds.size >= minNormals, `${id} uses >= ${minNormals} distinct oct64 normals (got ${normalIds.size})`);
        assert.ok(report.stats.maxAo - report.stats.minAo >= 12, `${id} spans >= 12 AO levels`);

        const inkShare = report.stats.inkProtectedPixels / report.stats.opaquePixels;
        assert.ok(
            inkShare < 0.30,
            `${id} protectInk stays confined to dark outlines (${(inkShare * 100).toFixed(1)}% of opaque pixels)`,
        );

        // Deterministic in-memory rebake matches on-disk .surface.png bit-for-bit.
        const occPath = albedoPath.replace(/\.png$/, '.occluder.png');
        const occluder = entry.surfaceCode && existsSync(occPath) ? readPng(occPath) : null;
        const anchorY = Array.isArray(entry.anchor) && Number.isFinite(entry.anchor[1]) ? entry.anchor[1] : null;
        let footY = null;
        if (!occluder && anchorY !== null) {
            let botY = albedo.height - 1;
            for (let y = albedo.height - 1; y >= 0; y--) {
                let hit = false;
                for (let x = 0; x < albedo.width; x++) {
                    if (albedo.data[(y * albedo.width + x) * 4 + 3] >= 128) { hit = true; break; }
                }
                if (hit) { botY = y; break; }
            }
            footY = Math.min(botY, anchorY);
        }
        const rebaked = bakeStandingSurfaceV1({ albedo, relief, occluder, footY });
        assert.equal(rebaked.validation.ok, true, `${id} deterministic rebake valid`);
        assert.equal(
            samePixels(surface, { width: rebaked.width, height: rebaked.height, data: rebaked.surfaceData }),
            true,
            `${id} on-disk .surface.png matches deterministic bakeStandingSurfaceV1`,
        );
    }

    // Runic Tide-Terrace depth regression guard: prop.quotaTerraceApron's
    // surface-v1 height MUST match its authored occluder (58px on the terrace
    // deck), and prop.quotaPillar's surface-v1 height MUST stay >= 1px so
    // supportH (58) + pillarH strictly beats the apron depth at every socket.
    const apronSurf = readPng(join(spritesRoot, 'props/prop.quotaTerraceApron.surface.png'));
    const apronOcc = readPng(join(spritesRoot, 'props/prop.quotaTerraceApron.occluder.png'));
    for (const [sx, sy] of [[138, 46], [94, 48], [122, 34], [154, 34], [182, 48]]) {
        const o = (sy * apronSurf.width + sx) * 4;
        const h16 = apronSurf.data[o] | (apronSurf.data[o + 1] << 8);
        assert.equal(h16 / 16, apronOcc.data[o], `quotaTerraceApron surface height matches occluder at (${sx},${sy})`);
        assert.equal(h16 / 16, 58, `quotaTerraceApron deck stays at 58px at (${sx},${sy})`);
    }
    const pillarSurf = readPng(join(spritesRoot, 'props/prop.quotaPillar.surface.png'));
    for (let i = 0; i < pillarSurf.data.length; i += 4) {
        if ((pillarSurf.data[i + 3] & 128) === 0) continue;
        const h = (pillarSurf.data[i] | (pillarSurf.data[i + 1] << 8)) / 16;
        assert.ok(h >= 1, `quotaPillar surface height >= 1px so supportH+h > 58 (got ${h})`);
    }
});

test('all 18 winter tree surface-v1 pages (14 .bare + 4 .snow) exist, validate cleanly, keep rich relief and rebake bit-exact', () => {
    const manifest = loadSpriteManifest();
    const byId = new Map(collectSpriteEntries(manifest).map((e) => [e.id, e]));
    const registeredIds = new Set(PHOTOMETRIC_STANDING_TARGETS.map((t) => t.id));
    assert.equal(WINTER_SURFACE_TARGETS.length, 18);

    for (const { id, relPath } of WINTER_SURFACE_TARGETS) {
        const key = id.replace(/^veg\.tree\./, '');
        assert.ok(TREE_SPRITES[key], `FoliageRenderer TREE_SPRITES draws ${key}`);
        assert.equal(TREE_SPRITES[key].id, id, `${key} sprite id`);
        assert.equal(registeredIds.has(id), true, `${id} registered in PHOTOMETRIC_STANDING_TARGETS`);
        assert.equal(
            PHOTOMETRIC_STANDING_TARGETS.find((t) => t.id === id).relPath,
            relPath,
            `${id} standing target relPath`,
        );

        const entry = byId.get(id);
        assert.ok(entry, `${id} exists in manifest.yaml`);
        // The `surfaceSidecar: true` flag lands with the coordinator's
        // manifest integration; until then the entry carries no flag at all.
        assert.ok(entry.surfaceSidecar === true || entry.surfaceSidecar === undefined, `${id} surfaceSidecar is true or pending`);
        assert.equal(
            surfaceSidecarPathForEntry({ ...entry, surfaceSidecar: true }),
            relPath.replace(/\.png$/, '.surface.png'),
            `${id} surfaceSidecarPathForEntry matches .surface.png path`,
        );

        const albedoPath = join(spritesRoot, relPath);
        const surfacePath = albedoPath.replace(/\.png$/, '.surface.png');
        const reliefPath = join(DEFAULT_PHOTOMETRIC_DIR, `${id}.relief.png`);
        assert.equal(existsSync(surfacePath), true, `${id} .surface.png exists`);
        assert.equal(existsSync(reliefPath), true, `${id} .relief.png exists`);

        const albedo = readPng(albedoPath);
        const surface = readPng(surfacePath);
        const relief = readPng(reliefPath);
        for (const png of [surface, relief]) {
            assert.equal(png.width, albedo.width, `${id} page width matches albedo`);
            assert.equal(png.height, albedo.height, `${id} page height matches albedo`);
        }

        // The relief master covers exactly the albedo silhouette, so every
        // open gap between winter twigs stays transparent.
        for (let i = 0; i < albedo.data.length; i += 4) {
            const opaque = albedo.data[i + 3] >= 128;
            if (opaque !== (relief.data[i + 3] === 255)) {
                assert.fail(`${id} relief alpha diverges from albedo silhouette at texel ${i / 4}`);
            }
        }

        const report = validateSurfaceV1Buffer(surface.data, albedo.data, surface.width, surface.height);
        assert.equal(report.ok, true, `${id} surface-v1 contract valid: ${report.errors.join('; ')}`);
        assert.ok(report.stats.opaquePixels > 0, `${id} has opaque surface coverage`);

        const normalIds = new Set();
        for (let i = 0; i < surface.data.length; i += 4) {
            if (surface.data[i + 3] & 128) normalIds.add(surface.data[i + 2] & 63);
        }
        // 32 px sheets carry too few relief texels for the full fan (their
        // leafy twins sit at 7-9 normals too).
        const minNormals = albedo.width <= 32 ? 5 : 9;
        assert.ok(normalIds.size >= minNormals, `${id} uses >= ${minNormals} distinct oct64 normals (got ${normalIds.size})`);
        assert.ok(report.stats.maxAo - report.stats.minAo >= 8, `${id} spans >= 8 AO levels`);

        // Directional relief: west-facing texels (left third of the silhouette)
        // lean west and east-facing texels lean east; crowns face up, roots down.
        let x0 = relief.width, x1 = -1, y0 = relief.height, y1 = -1;
        for (let y = 0; y < relief.height; y++) {
            for (let x = 0; x < relief.width; x++) {
                if (!relief.data[(y * relief.width + x) * 4 + 3]) continue;
                x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
            }
        }
        const acc = { L: [0, 0], R: [0, 0], T: [0, 0], B: [0, 0] };
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const o = (y * relief.width + x) * 4;
                if (!relief.data[o + 3]) continue;
                const gx = relief.data[o] / 127.5 - 1;
                const gy = relief.data[o + 1] / 127.5 - 1;
                const fx = (x - x0) / (x1 - x0 + 1);
                const fy = (y - y0) / (y1 - y0 + 1);
                if (fx < 1 / 3) { acc.L[0] += gx; acc.L[1]++; }
                if (fx > 2 / 3) { acc.R[0] += gx; acc.R[1]++; }
                if (fy < 1 / 3) { acc.T[0] += gy; acc.T[1]++; }
                if (fy > 2 / 3) { acc.B[0] += gy; acc.B[1]++; }
            }
        }
        const mean = (k) => acc[k][0] / Math.max(1, acc[k][1]);
        assert.ok(mean('R') - mean('L') > 0.04, `${id} east/west relief gradient (gxR ${mean('R').toFixed(3)} > gxL ${mean('L').toFixed(3)})`);
        assert.ok(mean('B') - mean('T') > 0.04, `${id} up/down relief gradient (gyB ${mean('B').toFixed(3)} > gyT ${mean('T').toFixed(3)})`);

        // protectInk follows the albedo's near-black ink; bare sheets draw most
        // fine twigs in that ink, so only the snow sheets keep the tight bound.
        const inkShare = report.stats.inkProtectedPixels / report.stats.opaquePixels;
        const maxInk = id.endsWith('.snow') ? 0.30 : 0.75;
        assert.ok(inkShare < maxInk, `${id} protectInk stays confined to dark ink (${(inkShare * 100).toFixed(1)}% < ${maxInk * 100}%)`);

        const occPath = albedoPath.replace(/\.png$/, '.occluder.png');
        const occluder = entry.surfaceCode && existsSync(occPath) ? readPng(occPath) : null;
        const rebaked = bakeStandingSurfaceV1({ albedo, relief, occluder, footY: standingFootY(entry, albedo, occluder) });
        assert.equal(rebaked.validation.ok, true, `${id} deterministic rebake valid`);
        assert.equal(
            samePixels(surface, { width: rebaked.width, height: rebaked.height, data: rebaked.surfaceData }),
            true,
            `${id} on-disk .surface.png matches deterministic bakeStandingSurfaceV1`,
        );
    }
});

test('MAX_SURFACE_PAGES = 96 fits all world surface-v1 pages well inside the 160 MiB WebGPU VRAM budget', () => {
    assert.equal(MAX_SURFACE_PAGES, 96);

    const allSurfaceFiles = walkSurfacePngs(spritesRoot);
    assert.ok(
        allSurfaceFiles.length >= WINTER_WAVE_SURFACE_PAGES,
        `expected >= ${WINTER_WAVE_SURFACE_PAGES} surface-v1 pages on disk, got ${allSurfaceFiles.length}`,
    );
    for (const { relPath } of WINTER_SURFACE_TARGETS) {
        const page = join(spritesRoot, relPath).replace(/\.png$/, '.surface.png');
        assert.ok(allSurfaceFiles.includes(page), `${relPath} winter surface page counted`);
    }
    assert.ok(
        allSurfaceFiles.length <= MAX_SURFACE_PAGES,
        `on-disk surface pages (${allSurfaceFiles.length}) fit within MAX_SURFACE_PAGES (${MAX_SURFACE_PAGES})`,
    );

    let totalVramBytes = 0;
    for (const filePath of allSurfaceFiles) {
        const png = readPng(filePath);
        assert.ok(png.width <= 512 && png.height <= 512, `${filePath} within 512x512 GPU surface page guard`);
        totalVramBytes += png.width * png.height * 4;
    }

    // All 81+ surface pages combined stay well under 8 MiB (< 5% of the 160 MiB WebGPU cap).
    const maxAllowedBytes = 8 * 1024 * 1024;
    assert.ok(
        totalVramBytes < maxAllowedBytes,
        `total surface-v1 RGBA8 VRAM (${(totalVramBytes / (1024 * 1024)).toFixed(2)} MiB) < 8 MiB`,
    );

    // Worst-case 96x (512x512 RGBA8) cap stays bounded at 96 MiB (< 160 MiB cap),
    // and renderer enforces the 96-page limit cleanly.
    const world = new GpuWorldRendererWebGPU(null, { enabled: false });
    const emptyView = { id: 'empty' };
    world.emptyMaterialView = emptyView;
    world._frameBindGroup = { id: 'frame' };
    world._surfaceViewGroup = (view) => ({ view });
    world._textureFor = (key) => ({ id: key });

    for (const { id, relPath } of [...NEW_SURFACE_TARGETS, ...WINTER_SURFACE_TARGETS]) {
        const png = readPng(join(spritesRoot, relPath).replace(/\.png$/, '.surface.png'));
        const res = world._surfaceGroup({
            flags: 262144,
            surfaceKey: id,
            surfaceSource: { width: png.width, height: png.height },
        });
        assert.equal(res.view.id, `frontier:surface:${id}`);
    }
    assert.equal(world._surfacePages.size, NEW_SURFACE_TARGETS.length + WINTER_SURFACE_TARGETS.length);
});

// One winter tree drawable per sway frame, laid out like FoliageRenderer's
// lean frames (LEAN_PAD = 2 on both sides, trunk base on the anchor row).
const WINTER_SWAY_FRAMES = Object.freeze([0, 1, -1, 2, -2]);

function winterTreeDrawables(key, frames = WINTER_SWAY_FRAMES) {
    const spec = TREE_SPRITES[key];
    return frames.map((sway, n) => ({
        kind: 'prop',
        sortY: 300 + n,
        stableKey: `winter-${key}-${sway}`,
        payload: {
            part: 'whole',
            sprite: {
                id: 'fantasy.tree',
                tileX: 14,
                tileY: 10,
                x: 360,
                y: 220,
                tree: { species: key.split('.')[0], size: key.includes('.tall') ? 'tall' : key.includes('.small') ? 'small' : 'large', tileX: 14, tileY: 10 },
                bounds: { left: -spec.width / 2, right: spec.width / 2, top: -spec.height, bottom: 0 },
                _getCachedCanvas: () => ({
                    canvas: { width: spec.width + 4, height: spec.height },
                    x: 360 - (spec.width / 2 + 2),
                    y: 220 - (spec.height - 1),
                    textureKey: `tree:${key}|0|winter||${sway}`,
                }),
            },
        },
    }));
}

test('GpuSceneBuilder attaches surface-v1 pages to all 14 standing trees, all 18 winter .bare/.snow sheets, and all 3 hero landmarks with exact pixel offsets', () => {
    const surfaces = new Map();
    const anchors = new Map([
        ['prop.plazaFountain', [40, 68]],
        ['prop.villageGate', [110, 226]],
        ['prop.villageWallSeaTower', [47, 201]],
    ]);

    for (const { id, relPath } of [...NEW_SURFACE_TARGETS, ...WINTER_SURFACE_TARGETS]) {
        const surfPng = readPng(join(spritesRoot, relPath).replace(/\.png$/, '.surface.png'));
        surfaces.set(id, { width: surfPng.width, height: surfPng.height, complete: true, id: `${id}:surf` });
    }

    const assets = {
        assetVersion: 'v075',
        get: (id) => surfaces.get(id) || null,
        getAnchor: (id) => anchors.get(id) || null,
        getEntry: (id) => ({ id, surfaceSidecar: surfaces.has(id), materialClass: id.startsWith('prop.') ? 'stone' : 'foliage' }),
        getSurface: (id) => surfaces.get(id) || null,
    };

    const drawables = [];

    // 1. All 14 standing hero trees on steady (|0) frames with LEAN_PAD = 2.
    for (const id of HERO_TREE_IDS) {
        const key = id.replace(/^veg\.tree\./, '');
        const spec = TREE_SPRITES[key];
        assert.ok(spec, `TREE_SPRITES defines ${key}`);
        drawables.push({
            kind: 'prop',
            sortY: 200,
            payload: {
                part: 'whole',
                sprite: {
                    id: 'fantasy.tree',
                    tileX: 10,
                    tileY: 10,
                    x: 200,
                    y: 220,
                    tree: { species: key.split('.')[0], size: key.includes('.tall') ? 'tall' : 'large', tileX: 10, tileY: 10 },
                    bounds: { left: -spec.width / 2, right: spec.width / 2, top: -spec.height, bottom: 0 },
                    _getCachedCanvas: () => ({
                        canvas: { width: spec.width + 4, height: spec.height },
                        x: 200 - (spec.width / 2 + 2),
                        y: 220 - (spec.height - 1),
                        textureKey: `tree:${key}|0|summer||0`,
                    }),
                },
            },
        });
    }

    // 2. Wind-leaning tree frames (|+1, |-1) MUST agree with steady |0 on surfacePage
    // attachment so wind gusts never flicker sun/AO relief across the forest.
    for (const sway of [1, -1]) {
        drawables.push({
            kind: 'prop',
            sortY: 201,
            stableKey: `leaning-oak-${sway}`,
            payload: {
                part: 'whole',
                sprite: {
                    id: 'fantasy.tree',
                    tileX: 11,
                    tileY: 10,
                    x: 240,
                    y: 220,
                    tree: { species: 'oak', size: 'tall', tileX: 11, tileY: 10 },
                    bounds: { left: -56, right: 56, top: -112, bottom: 0 },
                    _getCachedCanvas: () => ({
                        canvas: { width: 116, height: 112 },
                        x: 182,
                        y: 109,
                        textureKey: `tree:oak.tall|0|summer||${sway}`,
                    }),
                },
            },
        });
    }

    // 3. All 18 winter sheets (.bare deciduous and .snow conifer / world ash)
    // on steady (|0) and wind-sway (|±1, |±2) frames resolve their own page.
    for (const { id } of WINTER_SURFACE_TARGETS) {
        drawables.push(...winterTreeDrawables(id.replace(/^veg\.tree\./, '')));
    }

    // 5. Baker-locked prop.plazaFountain with CACHE_PAD = 8 padded StaticPropSprite canvas.
    drawables.push({
        kind: 'prop',
        sortY: 576,
        stableKey: 'landmark-fountain',
        payload: {
            part: 'whole',
            sprite: {
                id: 'prop.plazaFountain',
                tileX: 15,
                tileY: 21,
                x: -192,
                y: 576,
                bounds: { left: -40, right: 40, top: -68, bottom: 20 },
                _getCachedCanvas: () => ({
                    canvas: { width: 96, height: 104 },
                    x: -240,
                    y: 500,
                }),
            },
        },
    });

    // 6. Baker-locked prop.villageGate with occlusionColumns AND fractional world origin (-643.2, 929.6).
    const gateSprite = {
        id: 'prop.villageGate',
        tileX: 19,
        tileY: 39.1,
        x: -643.2,
        y: 929.6,
        bounds: VILLAGE_GATE_BOUNDS,
        columnSourceSpan: (column, cached) => {
            const w = cached.canvas.width;
            const start = Math.max(0, Math.min(w, Math.round(gateSprite.x + column.left) - cached.x));
            const end = Math.max(start, Math.min(w, Math.round(gateSprite.x + column.right) - cached.x));
            return { sx: start, sw: end - start };
        },
        _getCachedCanvas: () => ({
            canvas: { width: 488, height: 348 },
            x: Math.floor(-643.2 + VILLAGE_GATE_BOUNDS.left - 8), // -888
            y: Math.floor(929.6 + VILLAGE_GATE_BOUNDS.top - 8),   // 685
        }),
    };
    drawables.push({
        kind: 'prop',
        sortY: 930,
        stableKey: 'landmark-gate-col',
        payload: {
            part: 'column',
            column: { index: 12, left: -44, right: -28 },
            sprite: gateSprite,
        },
    });

    // 7. Baker-locked prop.villageWallSeaTower with CACHE_PAD = 8 padded StaticPropSprite canvas.
    drawables.push({
        kind: 'prop',
        sortY: 700,
        stableKey: 'landmark-sea-tower',
        payload: {
            part: 'whole',
            sprite: {
                id: 'prop.villageWallSeaTower',
                tileX: 30,
                tileY: 36,
                x: 160,
                y: 700,
                bounds: { left: -47, right: 47, top: -201, bottom: 25 },
                _getCachedCanvas: () => ({
                    canvas: { width: 110, height: 242 },
                    x: 105,
                    y: 491,
                }),
            },
        },
    });

    const renderer = {
        assets,
        gpuWorld: { frontierEnabled: true },
        camera: { zoom: 1 },
    };

    const records = buildGpuWorldRecords(renderer, { drawables });

    // Verify all 14 steady standing trees attached with LEAN_PAD=-2 offset AND stay pageable on albedoPage.
    for (const id of HERO_TREE_IDS) {
        const key = id.replace(/^veg\.tree\./, '');
        const rec = records.find((r) => r.textureKey === `tree:${key}|0|summer||0`);
        assert.ok(rec, `record emitted for ${id}`);
        assert.equal(rec.surfacePage, true, `${id} attaches surfacePage`);
        assert.equal(rec.surfaceKey, id, `${id} surfaceKey`);
        assert.equal(rec.surfaceSource, surfaces.get(id), `${id} surfaceSource`);
        assert.deepEqual(rec.surfaceOffset, [-2, 0], `${id} exact LEAN_PAD=-2 offset`);
        assert.equal(rec.pageable, true, `${id} remains pageable on albedoPage`);
        assert.equal(rec.pageableNormalized, true, `${id} marked pageableNormalized`);
    }

    // Verify wind-leaning tree frames (|1, |-1) agree with steady |0 on surfacePage attachment.
    const steadyOak = records.find((r) => r.textureKey === 'tree:oak.tall|0|summer||0');
    for (const sway of [1, -1]) {
        const leaningRec = records.find((r) => r.stableKey === `leaning-oak-${sway}` && r.id.startsWith('prop:'));
        assert.ok(leaningRec, `leaning oak (${sway}) record emitted`);
        assert.equal(leaningRec.surfacePage, steadyOak.surfacePage, `frame ${sway} agrees on surfacePage`);
        assert.equal(leaningRec.surfaceKey, steadyOak.surfaceKey, `frame ${sway} agrees on surfaceKey`);
        assert.equal(leaningRec.surfaceSource, steadyOak.surfaceSource, `frame ${sway} agrees on surfaceSource`);
        assert.deepEqual(leaningRec.surfaceOffset, steadyOak.surfaceOffset, `frame ${sway} agrees on surfaceOffset`);
        assert.equal(leaningRec.pageable, true, `frame ${sway} remains pageable`);
    }

    // Verify every winter sheet attached its dedicated page, identically on
    // every sway frame, so gusts never flicker winter relief on and off.
    for (const { id } of WINTER_SURFACE_TARGETS) {
        const key = id.replace(/^veg\.tree\./, '');
        const frames = WINTER_SWAY_FRAMES.map((sway) => records.find((r) => r.stableKey === `winter-${key}-${sway}` && r.id.startsWith('prop:')));
        for (const [n, rec] of frames.entries()) {
            const sway = WINTER_SWAY_FRAMES[n];
            assert.ok(rec, `record emitted for ${key} frame ${sway}`);
            assert.equal(rec.surfacePage, true, `${key} frame ${sway} attaches its winter surface page`);
            assert.equal(rec.surfaceKey, id, `${key} frame ${sway} resolves ${id}`);
            assert.equal(rec.surfaceSource, surfaces.get(id), `${key} frame ${sway} samples ${id}.surface.png`);
            assert.deepEqual(rec.surfaceOffset, [-2, 0], `${key} frame ${sway} exact LEAN_PAD=-2 offset`);
            assert.equal(rec.pageable, true, `${key} frame ${sway} remains pageable on albedoPage`);
        }
    }

    // Verify all 3 baker-locked landmarks attach with exact pixel offsets.
    const fountainRec = records.find((r) => r.stableKey === 'landmark-fountain');
    assert.ok(fountainRec, 'plazaFountain record emitted');
    assert.equal(fountainRec.surfacePage, true);
    assert.equal(fountainRec.surfaceKey, 'prop.plazaFountain');
    assert.equal(fountainRec.surfaceSource, surfaces.get('prop.plazaFountain'));
    assert.deepEqual(fountainRec.surfaceOffset, [-8, -8], 'plazaFountain compensates for CACHE_PAD=8');
    assert.equal(fountainRec.pageable, false, 'standing civic landmark stays unpaged');

    const gateRec = records.find((r) => r.stableKey === 'landmark-gate-col');
    assert.ok(gateRec, 'villageGate column record emitted');
    assert.equal(gateRec.surfacePage, true);
    assert.equal(gateRec.surfaceKey, 'prop.villageGate');
    assert.equal(gateRec.surfaceSource, surfaces.get('prop.villageGate'));
    assert.deepEqual(gateRec.surfaceOffset, [-134, -18], 'villageGate fractional world origin stays pixel-exact');
    assert.equal(gateRec.pageable, false, 'column-sliced landmark stays unpaged');

    const towerRec = records.find((r) => r.stableKey === 'landmark-sea-tower');
    assert.ok(towerRec, 'villageWallSeaTower record emitted');
    assert.equal(towerRec.surfacePage, true);
    assert.equal(towerRec.surfaceKey, 'prop.villageWallSeaTower');
    assert.equal(towerRec.surfaceSource, surfaces.get('prop.villageWallSeaTower'));
    assert.deepEqual(towerRec.surfaceOffset, [-8, -8], 'villageWallSeaTower compensates for CACHE_PAD=8');
    assert.equal(towerRec.pageable, false, 'standing tower landmark stays unpaged');

    // Verify WGSL sampleSurfaceV1 subtracts v_texelRect.xy when batch.albedoPaged != 0u so
    // paged tree records read their local surface-v1 texel instead of page coordinates.
    assert.match(
        SCENE_WGSL,
        /fn sampleSurfaceV1[\s\S]*?select\(vec2i\(0\),\s*v_texelRect\.xy,\s*batch\.albedoPaged\s*!=\s*0u\)[\s\S]*?vec2i\(uv \* batch\.albedoSize\) - origin \+ batch\.surfaceOffset/,
        'sampleSurfaceV1 must subtract v_texelRect.xy when batch.albedoPaged != 0u',
    );
});

test('winter tree pages fall back only while unloaded: .snow borrows its leafy page, .bare never takes a leafy crown page', () => {
    const leafy = new Map();
    for (const { id, relPath } of [...NEW_SURFACE_TARGETS, { id: 'veg.tree.ash.world', relPath: 'vegetation/veg.tree.ash.world.png' }]) {
        const png = readPng(join(spritesRoot, relPath).replace(/\.png$/, '.surface.png'));
        leafy.set(id, { width: png.width, height: png.height, complete: true, id: `${id}:surf` });
    }
    // Winter pages still decoding (complete === false) count as not loaded.
    const loading = new Map();
    for (const { id, relPath } of WINTER_SURFACE_TARGETS) {
        const png = readPng(join(spritesRoot, relPath).replace(/\.png$/, '.surface.png'));
        loading.set(id, { width: png.width, height: png.height, complete: false, id: `${id}:surf` });
    }
    const assets = {
        assetVersion: 'v076',
        get: () => null,
        getAnchor: () => null,
        getEntry: (id) => ({ id, surfaceSidecar: leafy.has(id) || loading.has(id), materialClass: 'foliage' }),
        getSurface: (id) => leafy.get(id) || loading.get(id) || null,
    };
    const drawables = WINTER_SURFACE_TARGETS.flatMap(({ id }) => winterTreeDrawables(id.replace(/^veg\.tree\./, '')));
    const records = buildGpuWorldRecords({ assets, gpuWorld: { frontierEnabled: true }, camera: { zoom: 1 } }, { drawables });

    for (const { id } of WINTER_SURFACE_TARGETS) {
        const key = id.replace(/^veg\.tree\./, '');
        for (const sway of WINTER_SWAY_FRAMES) {
            const rec = records.find((r) => r.stableKey === `winter-${key}-${sway}` && r.id.startsWith('prop:'));
            assert.ok(rec, `record emitted for ${key} frame ${sway}`);
            if (id.endsWith('.snow')) {
                const leafyId = id.slice(0, -5);
                assert.equal(rec.surfacePage, true, `${key} frame ${sway} borrows the leafy page while its own loads`);
                assert.equal(rec.surfaceKey, leafyId, `${key} frame ${sway} falls back to ${leafyId}`);
                assert.equal(rec.surfaceSource, leafy.get(leafyId));
                assert.deepEqual(rec.surfaceOffset, [-2, 0]);
            } else {
                assert.notEqual(rec.surfacePage, true, `${key} frame ${sway} never attaches a leafy crown page`);
            }
        }
    }
});

test('bake-depth-channels.mjs --check confirms bit-exact determinism across all buildings and standing targets', () => {
    const out = execFileSync('node', ['scripts/sprites/bake-depth-channels.mjs', '--check'], {
        encoding: 'utf8',
    });
    for (const { id } of [...NEW_SURFACE_TARGETS, ...WINTER_SURFACE_TARGETS]) {
        assert.match(out, new RegExp(`\\[depth\\] OK ${id.replace(/\./g, '\\.')}: matches on-disk \\.surface\\.png`), `${id} --check OK`);
    }
});

// --- Surface-v1 wiring for sprites outside the prop/building emitters ------

// A software 2D canvas over real RGBA pixels: drawImage (whole or a source
// rect, unscaled, under translate), getImageData / putImageData and
// destination-out, enough for the repo-stone bake and the windmill's masked
// page. Sources are readPng results or other soft canvases.
function installSoftCanvas(t) {
    const prev = globalThis.document;
    const pixelsOf = (src) => src?._pixels?.() || src?.data || null;
    globalThis.document = {
        createElement(tag) {
            if (tag !== 'canvas') return {};
            let data = null;
            const canvas = {
                width: 0,
                height: 0,
                _pixels() {
                    if (!data || data.length !== canvas.width * canvas.height * 4) data = new Uint8ClampedArray(canvas.width * canvas.height * 4);
                    return data;
                },
                getContext() {
                    let tx = 0;
                    let ty = 0;
                    const stack = [];
                    return {
                        imageSmoothingEnabled: true,
                        fillStyle: '',
                        globalAlpha: 1,
                        globalCompositeOperation: 'source-over',
                        save() { stack.push([tx, ty, this.globalCompositeOperation]); },
                        restore() { const top = stack.pop(); if (top) [tx, ty, this.globalCompositeOperation] = top; },
                        translate(x, y) { tx += x; ty += y; },
                        setTransform() {},
                        scale() {},
                        beginPath() {},
                        rect() {},
                        clip() {},
                        fill() {},
                        ellipse() {},
                        fillRect() {},
                        drawImage(src, ...args) {
                            const from = pixelsOf(src);
                            const sw0 = src?.width || 0;
                            if (!from || !sw0) return;
                            const [sx, sy, sw, sh, dx, dy] = args.length >= 8 ? args
                                : [0, 0, sw0, src.height, args[0], args[1]];
                            const to = canvas._pixels();
                            const erase = this.globalCompositeOperation === 'destination-out';
                            for (let v = 0; v < sh; v++) for (let u = 0; u < sw; u++) {
                                const x = Math.round(dx + tx) + u;
                                const y = Math.round(dy + ty) + v;
                                if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) continue;
                                const i = ((sy + v) * sw0 + (sx + u)) * 4;
                                if (!from[i + 3]) continue;
                                const o = (y * canvas.width + x) * 4;
                                if (erase) to.fill(0, o, o + 4);
                                else to.set(from.subarray(i, i + 4), o);
                            }
                        },
                        getImageData(x, y, w, h) {
                            const src = canvas._pixels();
                            const out = new Uint8ClampedArray(w * h * 4);
                            for (let v = 0; v < h; v++) out.set(src.subarray(((y + v) * canvas.width + x) * 4, ((y + v) * canvas.width + x + w) * 4), v * w * 4);
                            return { width: w, height: h, data: out };
                        },
                        putImageData(image, x = 0, y = 0) {
                            const to = canvas._pixels();
                            for (let v = 0; v < image.height; v++) to.set(image.data.subarray(v * image.width * 4, (v + 1) * image.width * 4), ((y + v) * canvas.width + x) * 4);
                        },
                    };
                },
            };
            return canvas;
        },
    };
    t.after(() => {
        if (prev === undefined) delete globalThis.document;
        else globalThis.document = prev;
    });
}

// Manifest-backed assets over the real PNGs (albedo + surface page),
// loaded lazily. `extraSurfaces` stands in for manifest flags a coordinator
// integration adds (the page ships; the flag lands with the manifest).
function manifestPngAssets({ extraSurfaces = [] } = {}) {
    const manifest = loadSpriteManifest();
    const entries = new Map(collectSpriteEntries(manifest).map((entry) => [entry.id, entry]));
    for (const id of extraSurfaces) entries.set(id, { ...entries.get(id), surfaceSidecar: true });
    const albedo = new Map();
    const surfaces = new Map();
    const image = (id) => {
        if (albedo.has(id)) return albedo.get(id);
        const entry = entries.get(id);
        const rel = entry ? pathForEntry(entry) : null;
        const file = rel ? join(spritesRoot, rel) : null;
        const png = file && existsSync(file) ? readPng(file) : null;
        const img = png ? { ...png, naturalWidth: png.width, naturalHeight: png.height, complete: true, id } : null;
        albedo.set(id, img);
        return img;
    };
    const surface = (id) => {
        if (surfaces.has(id)) return surfaces.get(id);
        const entry = entries.get(id);
        const rel = entry?.surfaceSidecar === true ? surfaceSidecarPathForEntry(entry) : null;
        const file = rel ? join(spritesRoot, rel) : null;
        const png = file && existsSync(file) ? readPng(file) : null;
        const page = png ? { ...png, complete: true, id: `${id}:surf` } : null;
        surfaces.set(id, page);
        return page;
    };
    return {
        entries,
        assetVersion: 'v076',
        has: (id) => entries.has(id) && Boolean(image(id)),
        get: (id) => image(id),
        getEntry: (id) => entries.get(id),
        getAnchor: (id) => entries.get(id)?.anchor || null,
        getDims: (id) => { const img = image(id); return img ? { w: img.width, h: img.height } : null; },
        getSurface: (id) => surface(id),
    };
}

test('ChronicleMonuments repo stones attach their prop.repoStone.* surface-v1 pages in WebGPU through the bake\'s 4 px shadow inset', async (t) => {
    installSoftCanvas(t);
    const assets = manifestPngAssets();
    const monuments = new ChronicleMonuments({ assets });
    t.after(() => monuments.dispose());
    // One repo per lifetime tier, on real Harbor slots (townPlan REPO_STONE_ANCHORS).
    const counts = new Map([['repos/cairn', 1], ['repos/stone', 10], ['repos/pillar', 100], ['repos/obelisk', 1000]]);
    const harbor = { state: { repoAnchorages: new Map([['repos/cairn', 0], ['repos/stone', 2], ['repos/pillar', 3], ['repos/obelisk', 7]]) } };
    await monuments.repoStones.refresh(harbor, { getLifetimeCommitCount: async (project) => counts.get(project) }, 1e9);
    const stones = monuments.repoStones.stones;
    assert.deepEqual(stones.map((stone) => stone.spriteId).sort(),
        ['prop.repoStone.cairn', 'prop.repoStone.obelisk', 'prop.repoStone.pillar', 'prop.repoStone.stone']);
    const drawables = monuments.enumerateDrawables().map((d) => createDepthDrawable('chronicle-monument', d.sortY, d, null));
    const renderer = { assets, gpuWorld: { frontierEnabled: true }, camera: { zoom: 1 } };
    const records = buildRecords(renderer, { drawables });
    for (const stone of stones) {
        const rec = records.find((r) => r.id === `chronicle:repo:${stone.slot}`);
        assert.ok(rec, `${stone.spriteId} record emitted`);
        const sprite = assets.get(stone.spriteId);
        const anchor = assets.getAnchor(stone.spriteId);
        const page = assets.getSurface(stone.spriteId);
        assert.equal(rec.sourceWidth, sprite.width + 8, 'the baked face pads 4 px each side');
        assert.equal(rec.sourceHeight, sprite.height + 4, 'and 4 px under the foot, none above');
        // The sprite's own top-left sits 4 px into the baked face.
        assert.equal(rec.x + 4, Math.round(stone.worldX - anchor[0]), `${stone.spriteId} sprite origin x`);
        assert.equal(rec.y, Math.round(stone.worldY - anchor[1]), `${stone.spriteId} sprite origin y`);
        assert.equal(rec.surfacePage, true, `${stone.spriteId} attaches surfacePage`);
        assert.equal(rec.surfaceKey, stone.spriteId);
        assert.equal(rec.surfaceSource, page);
        assert.deepEqual(rec.surfaceOffset, [-4, 0], `${stone.spriteId} reads its page through the 4 px inset`);
        assert.equal(rec.pageable, false);
        assert.equal(rec.writesDepth, true, 'opaque stones keep painter depth');
    }
    // The flat path never carries a page.
    const flat = buildRecords({ ...renderer, gpuWorld: { frontierEnabled: false } }, { drawables });
    for (const stone of stones) {
        assert.notEqual(flat.find((r) => r.id === `chronicle:repo:${stone.slot}`).surfacePage, true);
    }
});

test('terrain-baked well, market stalls, lake shrine and the pond plank redraw over the terrain with their surface-v1 pages at their exact baked placements', (t) => {
    const assets = manifestPngAssets({ extraSurfaces: ['bridge.ew'] });
    const noise = Object.create(IsometricRenderer.prototype);
    const terrainSeed = [];
    for (let y = 0; y < MAP_SIZE; y++) for (let x = 0; x < MAP_SIZE; x++) terrainSeed.push(noise._tileNoise(x, y));
    const scenery = new SceneryEngine({
        world: { buildings: new Map(BUILDING_DEFS.map((def) => [def.type, new Building(def)])) },
        terrainSeed,
        tileNoise: (x, y) => noise._tileNoise(x, y),
        smoothNoise: (x, y, scale) => noise._smoothNoise(x, y, scale),
    });
    scenery.generateBridges();
    const renderer = Object.create(IsometricRenderer.prototype);
    renderer.bridgeTiles = scenery.bridgeTiles;
    renderer.assets = assets;
    renderer.propWinter = { image: () => null, key: '0' };
    renderer.motionScale = 1;
    renderer.bridgeSpans = renderer._buildBridgeSpans();
    renderer.terrainCacheKey = 'terrain-key';

    const overlays = renderer._terrainSurfaceOverlays();
    const records = terrainSurfaceRecords(renderer, []);
    const TARGETS = ['prop.well', 'prop.marketStall', 'prop.marketStall.ochre', 'prop.marketStall.canvas',
        'prop.marketStall.bread', 'prop.lakeShrine'];
    const cache = [
        ...AMBIENT_GROUND_PROPS.map((p) => ({ id: `prop.${p.type}`, tileX: p.tileX, tileY: p.tileY })),
        ...DISTRICT_PROPS.filter((p) => p.layer === 'cache'),
        ...SCENIC_POINT_PROPS.filter((p) => p.layer === 'cache'),
    ];
    for (const id of TARGETS) {
        const placements = cache.filter((p) => p.id === id);
        assert.ok(placements.length >= 1, `${id} is a cache-layer (terrain-baked) prop`);
        for (const prop of placements) {
            const key = `prop:${id}:${prop.tileX},${prop.tileY}`;
            const rec = records.find((r) => r.id === `ground:terrain-surface:${key}`);
            assert.ok(rec, `${id} at ${prop.tileX},${prop.tileY} redraws over the terrain`);
            const { x, y } = tileToWorldElevated(prop.tileX, prop.tileY);
            const anchor = assets.getAnchor(id);
            assert.equal(rec.x, Math.round(x - anchor[0]), `${id} x matches the bake's drawSprite`);
            assert.equal(rec.y, Math.round(y - anchor[1]), `${id} y matches the bake's drawSprite`);
            assert.equal(rec.source, assets.get(id), `${id} draws the very image the bake drew`);
            assert.equal(rec.footY, Math.round(y), `${id} lit at its ground line`);
            assert.equal(rec.surfacePage, true, `${id} attaches surfacePage`);
            assert.equal(rec.surfaceKey, id);
            assert.equal(rec.surfaceSource, assets.getSurface(id));
            assert.deepEqual(rec.surfaceOffset, [0, 0], `${id} page aligns texel for texel`);
            assert.equal(rec.writesDepth, false, 'ground band: no painter depth, the bake\'s ground contact');
            assert.equal(rec.pageable, false);
        }
    }
    // The command pond plank (EW `bridge.ew` per tile, unmirrored).
    const planks = [...scenery.bridgeTiles].filter(([, info]) => info.kind === 'plank' && info.bridgeId === 'command-pond-plank');
    assert.ok(planks.length >= 1, 'the pond plank has tiles');
    for (const [key] of planks) {
        const [tileX, tileY] = key.split(',').map(Number);
        const rec = records.find((r) => r.id === `ground:terrain-surface:plank:${tileX},${tileY}`);
        assert.ok(rec, `plank tile ${key} redraws`);
        const anchor = assets.getAnchor('bridge.ew');
        assert.equal(rec.x, Math.round((tileX - tileY) * TILE_WIDTH / 2 - anchor[0]));
        assert.equal(rec.y, Math.round((tileX + tileY) * TILE_HEIGHT / 2 - anchor[1]));
        assert.equal(rec.surfaceKey, 'bridge.ew');
        assert.deepEqual(rec.surfaceOffset, [0, 0]);
    }
    // The mirrored farm footbridge never takes an unmirrored page.
    assert.equal(records.some((r) => r.surfaceKey === 'bridge.landmark.farm.ew'), false);
    // Every unpaged redraw overlaps an earlier listed sprite (painter order).
    for (let index = 0; index < overlays.length; index++) {
        const o = overlays[index];
        if (o.surface) continue;
        assert.ok(overlays.slice(0, index).some((p) => o.x < p.x + p.w && p.x < o.x + o.w && o.y < p.y + p.h && p.y < o.y + o.h),
            `${o.key} redraws only to keep its overlap's bake order`);
    }
    assert.ok(records.every((r) => r.id.startsWith('ground:terrain-surface:')));
    assert.deepEqual([...new Set(records.filter((r) => r.surfacePage).map((r) => r.surfaceKey))].sort(),
        [...TARGETS, 'bridge.ew'].sort(), 'exactly the Phase 3 terrain-baked pages attach');
    assert.deepEqual([...TERRAIN_SURFACE_PROP_IDS].sort(), [...TARGETS, 'bridge.ew'].sort());

    // In the frame: right after the terrain, before every other ground record;
    // the flat path emits none.
    const frame = (frontierEnabled) => buildRecords({
        assets,
        camera: { zoom: 1 },
        gpuWorld: { frontierEnabled, hasResidentTexture: () => false },
        terrainCacheKey: 'terrain-key',
        _getTerrainCache: () => ({ canvas: { width: 8, height: 8 }, bounds: { x: 0, y: 0, w: 8, h: 8 } }),
        _terrainSurfaceOverlays: () => overlays,
    }, { drawables: [] });
    const ordered = frame(true);
    assert.equal(ordered[0].id, 'terrain:static');
    const ids = ordered.map((r) => r.id);
    const first = ids.findIndex((id) => id.startsWith('ground:terrain-surface:'));
    assert.equal(first, 1, 'the redraws follow the terrain directly');
    assert.equal(ids.filter((id) => id.startsWith('ground:terrain-surface:')).length, records.length);
    assert.ok(ids.slice(1, 1 + records.length).every((id) => id.startsWith('ground:terrain-surface:')));
    assert.equal(frame(false).some((r) => String(r.id).startsWith('ground:terrain-surface:')), false);
});

test('while the lamps burn every standing baked prop takes light at its own foot, on WebGL2 too; by day the terrain keeps it', () => {
    const assets = manifestPngAssets();
    const renderer = Object.create(IsometricRenderer.prototype);
    let lit = false;
    Object.assign(renderer, {
        assets, terrainCacheKey: 'terrain-key', motionScale: 1, bridgeSpans: [], bridgeTiles: new Map(),
        propWinter: { image: () => null, key: '0' }, waterTiles: new Set(), villageLampsLit: () => lit,
        _gpuAtlasResident: true,
    });
    const day = renderer._terrainSurfaceOverlays();
    assert.equal(day.some((o) => o.standing), false, 'by day no prop is listed for lamplight');
    lit = true;
    const night = renderer._terrainSurfaceOverlays();
    const listed = (id) => night.filter((o) => o.id === id && o.standing);
    for (const id of ['prop.lantern', 'prop.flowerCart', 'prop.marketStall']) assert.ok(listed(id).length > 0, `${id} stands`);
    assert.equal(night.some((o) => o.standing && o.id.startsWith('prop.farm.cropRows')), false, 'crop rows lie flat');
    assert.ok(day.every((o) => night.some((n) => n.key === o.key)), 'nothing drops out at night');

    // The flat path (WebGL2) redraws them without a relief page.
    const flat = terrainSurfaceRecords(renderer, [], false);
    for (const record of flat) assert.notEqual(record.surfacePage, true);
    for (const overlay of night.filter((o) => o.standing)) {
        const record = flat.find((r) => r.id === `ground:terrain-surface:${overlay.key}`);
        assert.equal(record?.footY, overlay.footY, `${overlay.key} is a prop, not paving`);
        assert.ok(record.supportH > 0, 'no terrace corner behind the art cuts it');
    }
    // A redraw that only keeps the bake's painter order (the river bridge) is
    // still paving off the frontier, so its deck keeps the lamps' pools.
    const span = { key: 'span:x', id: 'prop.well', image: assets.get('prop.well'), x: 0, y: 0, w: 8, h: 8, footY: 5, surface: false, standing: false };
    const feet = [false, true].map((frontier) => terrainSurfaceRecords({ assets, _terrainSurfaceOverlays: () => [span] }, [], frontier)[0].footY);
    assert.deepEqual(feet, [undefined, 5]);
    // One standing on the water is the water's.
    const [wet] = listed('prop.marketStall');
    const [, , place] = wet.key.split(':');
    renderer.waterTiles = new Set([place.split(',').map((v) => Math.floor(Number(v))).join(',')]);
    renderer.terrainCacheKey = 'terrain-key-2';
    assert.equal(renderer._terrainSurfaceOverlays().some((o) => o.key === wet.key && o.standing), false);
});

test('the windmill sails never inherit the tower masonry normals: each sail frame reads a masked tower page', (t) => {
    installSoftCanvas(t);
    const assets = manifestPngAssets();
    const host = {
        assets,
        motionScale: 1,
        propWinter: { image: () => null, key: '0' },
        sprites: {
            drawSprite(ctx, id, x, y, opts = {}) {
                const img = opts.image || assets.get(id);
                const [ax, ay] = assets.getAnchor(id);
                ctx.drawImage(img, Math.round(x - ax), Math.round(y - ay));
            },
            drawCompanion: () => false,
        },
        villageLampsLit: () => false,
    };
    const windmill = new IsleLandmarks(host).buildSprites().find((sprite) => sprite.id === 'prop.windmill');
    assert.ok(windmill, 'the windmill landmark sprite');
    const page = assets.getSurface('prop.windmill');
    const sails = assets.get('prop.windmillSails');
    const renderer = { assets, gpuWorld: { frontierEnabled: true }, camera: { zoom: 1 } };
    const drawables = [{ kind: 'prop', sortY: windmill.y, payload: { part: 'whole', sprite: windmill } }];
    const keys = new Set();
    for (const frame of [0, 3]) {
        // Hold the sails on this frame (the wind clock steps them otherwise).
        windmill.sailFrame = () => frame;
        const rec = buildRecords(renderer, { drawables }).find((r) => r.id?.startsWith?.('prop') && r.surfacePage);
        assert.ok(rec, `sail frame ${frame}: the windmill record carries a page`);
        assert.equal(rec.surfaceKey, `prop.windmill#sails${frame}`, 'a distinct page per sail frame');
        keys.add(rec.surfaceKey);
        const masked = rec.surfaceSource;
        assert.notEqual(masked, page, 'not the static tower page');
        assert.deepEqual([masked.width, masked.height], [page.width, page.height]);
        const data = masked._pixels();
        const ox = 50 - 56;
        const oy = 86 - 56;
        let cleared = 0;
        let kept = 0;
        for (let y = 0; y < page.height; y++) for (let x = 0; x < page.width; x++) {
            const i = (y * page.width + x) * 4;
            const u = x - ox;
            const v = y - oy;
            const sail = u >= 0 && v >= 0 && u < 112 && v < 112 && sails.data[(v * sails.width + frame * 112 + u) * 4 + 3] > 0;
            if (sail) {
                assert.equal(data[i + 3], 0, `sail texel (${x},${y}) carries no tower relief`);
                if (page.data[i + 3]) cleared++;
            } else {
                assert.deepEqual([...data.subarray(i, i + 4)], [...page.data.subarray(i, i + 4)], `tower texel (${x},${y}) keeps its page`);
                if (page.data[i + 3]) kept++;
            }
        }
        assert.ok(cleared > 50, `frame ${frame}: the sails clear the tower relief under them (${cleared})`);
        assert.ok(kept > 1000, `frame ${frame}: the masonry keeps its relief (${kept})`);
        // The offsets are the tower page's own: only the page and key change.
        const hook = windmill.surfacePageFor;
        windmill.surfacePageFor = undefined;
        const plain = buildRecords(renderer, { drawables }).find((r) => r.id?.startsWith?.('prop') && r.surfacePage);
        windmill.surfacePageFor = hook;
        assert.equal(plain.surfaceSource, page);
        assert.deepEqual(rec.surfaceOffset, plain.surfaceOffset);
    }
    assert.equal(keys.size, 2);
});
