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

test('MAX_SURFACE_PAGES = 96 fits all world surface-v1 pages well inside the 160 MiB WebGPU VRAM budget', () => {
    assert.equal(MAX_SURFACE_PAGES, 96);

    const allSurfaceFiles = walkSurfacePngs(spritesRoot);
    assert.ok(allSurfaceFiles.length >= 33, `expected >= 33 surface-v1 pages on disk, got ${allSurfaceFiles.length}`);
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

    // All 33+ surface pages combined stay well under 8 MiB (< 5% of the 160 MiB WebGPU cap).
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

    for (const { id, relPath } of NEW_SURFACE_TARGETS) {
        const png = readPng(join(spritesRoot, relPath).replace(/\.png$/, '.surface.png'));
        const res = world._surfaceGroup({
            flags: 262144,
            surfaceKey: id,
            surfaceSource: { width: png.width, height: png.height },
        });
        assert.equal(res.view.id, `frontier:surface:${id}`);
    }
    assert.equal(world._surfacePages.size, NEW_SURFACE_TARGETS.length);
});

test('GpuSceneBuilder attaches surface-v1 pages to all 14 standing trees, pine .snow fallbacks, and all 3 hero landmarks with exact pixel offsets', () => {
    const surfaces = new Map();
    const anchors = new Map([
        ['prop.plazaFountain', [40, 68]],
        ['prop.villageGate', [110, 226]],
        ['prop.villageWallSeaTower', [47, 201]],
    ]);

    for (const { id, relPath } of NEW_SURFACE_TARGETS) {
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

    // 3. Winter .snow pine variants MUST fall back to their leafy base .surface.png.
    for (const snowKey of ['pine.large.snow', 'pine.tall.snow', 'pine.tall.b.snow']) {
        const spec = TREE_SPRITES[snowKey];
        drawables.push({
            kind: 'prop',
            sortY: 202,
            stableKey: `winter-${snowKey}`,
            payload: {
                part: 'whole',
                sprite: {
                    id: 'fantasy.tree',
                    tileX: 12,
                    tileY: 10,
                    x: 280,
                    y: 220,
                    tree: { species: 'pine', size: snowKey.includes('.tall') ? 'tall' : 'large', tileX: 12, tileY: 10 },
                    bounds: { left: -spec.width / 2, right: spec.width / 2, top: -spec.height, bottom: 0 },
                    _getCachedCanvas: () => ({
                        canvas: { width: spec.width + 4, height: spec.height },
                        x: 280 - (spec.width / 2 + 2),
                        y: 220 - (spec.height - 1),
                        textureKey: `tree:${snowKey}|0|winter||0`,
                    }),
                },
            },
        });
    }

    // 4. Winter .bare deciduous tree MUST NOT attach leafy crown surface page.
    drawables.push({
        kind: 'prop',
        sortY: 203,
        stableKey: 'winter-oak-bare',
        payload: {
            part: 'whole',
            sprite: {
                id: 'fantasy.tree',
                tileX: 13,
                tileY: 10,
                x: 320,
                y: 220,
                tree: { species: 'oak', size: 'tall', tileX: 13, tileY: 10 },
                bounds: { left: -56, right: 56, top: -112, bottom: 0 },
                _getCachedCanvas: () => ({
                    canvas: { width: 116, height: 112 },
                    x: 262,
                    y: 109,
                    textureKey: 'tree:oak.tall.bare|0|winter||0',
                }),
            },
        },
    });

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

    // Verify winter .snow pine variants fell back cleanly to leafy base surface pages.
    for (const snowKey of ['pine.large.snow', 'pine.tall.snow', 'pine.tall.b.snow']) {
        const baseId = `veg.tree.${snowKey.slice(0, -5)}`;
        const rec = records.find((r) => r.stableKey === `winter-${snowKey}` && r.id.startsWith('prop:'));
        assert.ok(rec, `record emitted for ${snowKey}`);
        assert.equal(rec.surfacePage, true, `${snowKey} attaches base surface page`);
        assert.equal(rec.surfaceKey, baseId, `${snowKey} falls back to ${baseId}`);
        assert.equal(rec.surfaceSource, surfaces.get(baseId));
        assert.deepEqual(rec.surfaceOffset, [-2, 0]);
    }

    // Verify bare deciduous winter tree stays unattached.
    const bareRec = records.find((r) => r.stableKey === 'winter-oak-bare' && r.id.startsWith('prop:'));
    assert.ok(bareRec, 'bare oak record emitted');
    assert.notEqual(bareRec.surfacePage, true, 'bare winter tree does not attach leafy surface page');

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

test('bake-depth-channels.mjs --check confirms bit-exact determinism across all buildings and standing targets', () => {
    const out = execFileSync('node', ['scripts/sprites/bake-depth-channels.mjs', '--check'], {
        encoding: 'utf8',
    });
    for (const { id } of NEW_SURFACE_TARGETS) {
        assert.match(out, new RegExp(`\\[depth\\] OK ${id.replace(/\./g, '\\.')}: matches on-disk \\.surface\\.png`), `${id} --check OK`);
    }
});
