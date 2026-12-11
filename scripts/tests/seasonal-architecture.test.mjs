import test from 'node:test';
import assert from 'node:assert/strict';

import { BuildingSprite } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import { AssetManager } from '../../claudeville/src/presentation/character-mode/AssetManager.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { AUTUMN_PROPS, PropWinter, autumnPropPixels, SCULPTED_PROP_OVERLAYS, WINTER_PROPS } from '../../claudeville/src/presentation/character-mode/PropWinter.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { collectSpriteEntries, loadSpriteManifest, manifestPath, spritesRoot } from '../sprites/manifest-utils.mjs';
import { readPng } from '../sprites/lib/png.mjs';
import { buildCentralBridgeParapetSprite } from '../../claudeville/src/presentation/character-mode/BridgeParapet.js';
import { buildGpuWorldRecords } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';
import { materialClassId } from '../../claudeville/src/presentation/character-mode/MaterialRegistry.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';

function makeImage(width, height, tag = 'img', extra = {}) {
    return { width, height, naturalWidth: width, naturalHeight: height, complete: true, tag, ...extra };
}

function makeFakeCanvasEnv(t) {
    const prevDocument = globalThis.document;
    const prevImageData = globalThis.ImageData;
    const created = [];
    class FakeImageData {
        constructor(width, height) {
            this.width = width;
            this.height = height;
            this.data = new Uint8ClampedArray(width * height * 4);
        }
    }
    globalThis.ImageData = FakeImageData;
    globalThis.document = {
        createElement(tag) {
            if (tag !== 'canvas') return {};
            const draws = [];
            let pixels = null;
            const canvas = {
                width: 0,
                height: 0,
                draws,
                getContext() {
                    return {
                        imageSmoothingEnabled: true,
                        save() {},
                        restore() {},
                        translate() {},
                        clearRect() {},
                        drawImage(img, ...args) {
                            draws.push({ img, args });
                            if (!pixels && canvas.width > 0 && canvas.height > 0) {
                                pixels = new FakeImageData(canvas.width, canvas.height);
                            }
                            if (img?.fillRgba && pixels) {
                                const [r, g, b, a] = img.fillRgba;
                                for (let i = 0; i < pixels.data.length; i += 4) {
                                    if (a === 255) {
                                        pixels.data[i] = r;
                                        pixels.data[i + 1] = g;
                                        pixels.data[i + 2] = b;
                                        pixels.data[i + 3] = 255;
                                    }
                                }
                            }
                        },
                        getImageData(_x, _y, w, h) {
                            const out = new FakeImageData(w, h);
                            if (pixels && pixels.data.length === out.data.length) out.data.set(pixels.data);
                            return out;
                        },
                        putImageData(imgData) {
                            pixels = imgData;
                        },
                    };
                },
            };
            created.push(canvas);
            return canvas;
        },
    };
    t.after(() => {
        if (prevDocument === undefined) delete globalThis.document;
        else globalThis.document = prevDocument;
        if (prevImageData === undefined) delete globalThis.ImageData;
        else globalThis.ImageData = prevImageData;
    });
    return created;
}

function makeBuildingFixture({ withWinter = true, withAutumn = true, minSnowBucket = undefined, materialClass = undefined } = {}) {
    const baseImg = makeImage(256, 256, 'forge-base');
    const winterImg = makeImage(256, 256, 'forge-winter');
    const autumnImg = makeImage(256, 256, 'forge-autumn');
    const fixtureImg = makeImage(32, 32, 'forge-lamp');

    const layers = {
        base: { file: 'base.png' },
        lamp: { anchor: [128, 128], fixture: true },
    };
    if (withWinter) {
        layers.winter = {
            seasonal: 'winter',
            ...(minSnowBucket !== undefined ? { minSnowBucket } : {}),
            ...(materialClass?.winter ? { materialClass: materialClass.winter } : {}),
            anchor: [128, 256], // Even with an anchor, seasonal layers must never draw in partDrawsFor.
        };
    }
    if (withAutumn) {
        layers.autumn = {
            seasonal: 'autumn',
            ...(materialClass?.autumn ? { materialClass: materialClass.autumn } : {}),
            anchor: [128, 256],
        };
    }

    const entry = {
        id: 'building.forge',
        width: 256,
        height: 256,
        anchor: [128, 200],
        materialClass: 'stone',
        surfaceCode: true,
        layers,
    };

    const images = new Map([
        ['building.forge', baseImg],
        ['building.forge.lamp', fixtureImg],
    ]);
    if (withWinter) images.set('building.forge.winter', winterImg);
    if (withAutumn) images.set('building.forge.autumn', autumnImg);

    const assets = {
        assetVersion: 'v1',
        getEntry: (id) => (id === 'building.forge' ? entry : null),
        get: (id) => images.get(id) || null,
        has: (id) => images.has(id),
        getDims: (id) => {
            const img = images.get(id);
            return img ? { w: img.width, h: img.height } : null;
        },
        getAnchor: (id) => (id === 'building.forge' ? entry.anchor : [0, 0]),
        getAtlasFrame: () => null,
        getSurface: () => null,
    };

    const building = {
        type: 'forge',
        width: 3,
        height: 3,
        position: { tileX: 10, tileY: 10 },
    };

    const sprite = new BuildingSprite(assets, { drawSprite: () => null }, null);
    sprite.setBuildings([building]);
    return { sprite, assets, entry, building, images, baseImg, winterImg, autumnImg, fixtureImg };
}

test('BuildingSprite.buildingSeasonalLayerFor enforces season, minSnowBucket, missing assets, cutaway suppression, and zero allocations', (t) => {
    const { sprite, building, images, winterImg, autumnImg } = makeBuildingFixture();
    t.after(() => sprite.dispose());

    // Summer and spring return null even when both seasonal assets are present.
    sprite.roofWeather.season = 'summer';
    sprite.roofWeather.bucket = 4;
    assert.equal(sprite.buildingSeasonalLayerFor(building), null);

    sprite.roofWeather.season = 'spring';
    sprite.roofWeather.bucket = 4;
    assert.equal(sprite.buildingSeasonalLayerFor(building), null);

    // Autumn returns cached descriptor with default foliage materialClass.
    sprite.roofWeather.season = 'autumn';
    sprite.roofWeather.bucket = 0;
    const autumnDesc = sprite.buildingSeasonalLayerFor(building);
    assert.ok(autumnDesc);
    assert.equal(autumnDesc.canvas, autumnImg);
    assert.equal(autumnDesc.left, 0);
    assert.equal(autumnDesc.top, 0);
    assert.equal(autumnDesc.w, 256);
    assert.equal(autumnDesc.h, 256);
    assert.equal(autumnDesc.sx, 0);
    assert.equal(autumnDesc.revision, 'seasonal:autumn');
    assert.equal(autumnDesc.materialClass, 'foliage');

    // Zero per-frame allocation: repeated calls return the exact same object reference.
    assert.equal(sprite.buildingSeasonalLayerFor(building), autumnDesc);

    // Winter below default minSnowBucket (2) returns null.
    sprite.roofWeather.season = 'winter';
    sprite.roofWeather.bucket = 0;
    assert.equal(sprite.buildingSeasonalLayerFor(building), null);
    sprite.roofWeather.bucket = 1;
    assert.equal(sprite.buildingSeasonalLayerFor(building), null);

    // Winter at bucket >= 2 returns cached descriptor with default stone materialClass.
    sprite.roofWeather.bucket = 2;
    const winterDesc = sprite.buildingSeasonalLayerFor(building);
    assert.ok(winterDesc);
    assert.equal(winterDesc.canvas, winterImg);
    assert.equal(winterDesc.revision, 'seasonal:winter');
    assert.equal(winterDesc.materialClass, 'stone');
    assert.equal(sprite.buildingSeasonalLayerFor(building), winterDesc);

    // Switching back to autumn reuses the previously cached autumn descriptor (zero reallocation).
    sprite.roofWeather.season = 'autumn';
    assert.equal(sprite.buildingSeasonalLayerFor(building), autumnDesc);

    // Inspection cutaway open on this building suppresses the seasonal overlay.
    sprite._apertureModel = { buildingType: 'forge' };
    sprite._apertureProfile = { layers: { aperture: 'aperture' } };
    assert.equal(sprite.buildingSeasonalLayerFor(building), null);

    // Cutaway open on a DIFFERENT building does NOT suppress forge's overlay.
    sprite._apertureModel = { buildingType: 'archive' };
    assert.equal(sprite.buildingSeasonalLayerFor(building), autumnDesc);
    sprite._apertureModel = null;
    sprite._apertureProfile = null;

    // Missing or unloaded seasonal PNG degrades gracefully to null.
    images.set('building.forge.autumn', makeImage(256, 256, 'unloaded', { complete: false }));
    assert.equal(sprite.buildingSeasonalLayerFor(building), null);
    images.delete('building.forge.autumn');
    assert.equal(sprite.buildingSeasonalLayerFor(building), null);

    // syncRoofWeather derives season from atmosphere localDate.
    sprite.syncRoofWeather({ clock: { localDate: '2026-01-15' } }, { snowCover: 0.7 });
    assert.equal(sprite.roofWeather.season, 'winter');
    assert.ok(sprite.roofWeather.bucket >= 2);
    assert.equal(sprite.buildingSeasonalLayerFor(building), winterDesc);

    sprite.syncRoofWeather({ clock: { localDate: '2026-10-15' } }, { snowCover: 0 });
    assert.equal(sprite.roofWeather.season, 'autumn');
});

test('BuildingSprite.buildingSeasonalLayerFor respects custom minSnowBucket and materialClass', (t) => {
    const { sprite, building } = makeBuildingFixture({
        minSnowBucket: 3,
        materialClass: { winter: 'slate', autumn: 'wood' },
    });
    t.after(() => sprite.dispose());

    sprite.roofWeather.season = 'winter';
    sprite.roofWeather.bucket = 2;
    assert.equal(sprite.buildingSeasonalLayerFor(building), null);
    sprite.roofWeather.bucket = 3;
    const winterDesc = sprite.buildingSeasonalLayerFor(building);
    assert.equal(winterDesc?.materialClass, 'slate');

    sprite.roofWeather.season = 'autumn';
    const autumnDesc = sprite.buildingSeasonalLayerFor(building);
    assert.equal(autumnDesc?.materialClass, 'wood');
});

test('BuildingSprite.partDrawsFor never double-draws seasonal layers and invalidates column cache on season/bucket change', (t) => {
    const { sprite, entry, building } = makeBuildingFixture();
    t.after(() => sprite.dispose());

    sprite._partPassSerial = 1;
    sprite.roofWeather.season = 'winter';
    sprite.roofWeather.bucket = 3;

    const wholeDraws = sprite.partDrawsFor(entry, building, 300, 400, 'whole', null, [], null);
    assert.ok(wholeDraws.some((d) => d.name === 'lamp'), 'non-seasonal fixture layer still draws');
    assert.ok(!wholeDraws.some((d) => d.name === 'winter' || d.name === 'autumn'), 'seasonal layers are skipped by partDrawsFor');

    const col = { index: 0, sx: 112, sw: 32 };
    const colDraws1 = sprite.partDrawsFor(entry, building, 300, 400, 'column', null, [], col);
    assert.ok(!colDraws1.some((d) => d.name === 'winter' || d.name === 'autumn'));
    const cacheEntry1 = sprite._frameColumnPartCache.get(building);
    assert.equal(cacheEntry1.season, 'winter');
    assert.equal(cacheEntry1.bucket, 3);

    // Changing bucket or season invalidates the cached entry even within the same _partPassSerial.
    sprite.roofWeather.bucket = 4;
    sprite.partDrawsFor(entry, building, 300, 400, 'column', null, [], col);
    const cacheEntry2 = sprite._frameColumnPartCache.get(building);
    assert.notEqual(cacheEntry2, cacheEntry1);
    assert.equal(cacheEntry2.bucket, 4);

    sprite.roofWeather.season = 'autumn';
    sprite.partDrawsFor(entry, building, 300, 400, 'column', null, [], col);
    const cacheEntry3 = sprite._frameColumnPartCache.get(building);
    assert.notEqual(cacheEntry3, cacheEntry2);
    assert.equal(cacheEntry3.season, 'autumn');
});

test('BuildingSprite._drawRoofWeather draws roofPatch -> seasonal -> roofDrip and slices columns and horizons identically', (t) => {
    const { sprite, building, winterImg } = makeBuildingFixture();
    t.after(() => sprite.dispose());

    const roofCanvas = makeImage(200, 120, 'roof-patch');
    const dripCanvas = makeImage(200, 40, 'roof-drip');
    sprite.roofWeather.season = 'winter';
    sprite.roofWeather.bucket = 3;
    sprite.roofPatchFor = () => ({ canvas: roofCanvas, left: 20, top: 10, w: 200, h: 120, sx: 0, revision: 1 });
    sprite.roofDripFor = () => ({ canvas: dripCanvas, left: 20, top: 100, w: 200, h: 40, sx: 0 });

    const calls = [];
    const ctx = {
        drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) {
            calls.push({ img, sx, sy, sw, sh, dx, dy, dw, dh });
        },
    };

    // Whole pass: exact draw order roof -> seasonal -> drip.
    sprite._drawRoofWeather(ctx, { kind: 'building', building }, 100, 200);
    assert.deepEqual(calls.map((c) => c.img), [roofCanvas, winterImg, dripCanvas]);
    assert.deepEqual(calls[1], {
        img: winterImg, sx: 0, sy: 0, sw: 256, sh: 256, dx: 100, dy: 200, dw: 256, dh: 256,
    });

    // Column slice pass.
    calls.length = 0;
    sprite._drawRoofWeather(ctx, { kind: 'building-column', building, column: { sx: 64, sw: 16 } }, 100, 200);
    assert.deepEqual(calls.map((c) => c.img), [roofCanvas, winterImg, dripCanvas]);
    assert.deepEqual(calls[1], {
        img: winterImg, sx: 64, sy: 0, sw: 16, sh: 256, dx: 164, dy: 200, dw: 16, dh: 256,
    });

    // Split back & front passes.
    calls.length = 0;
    sprite._drawRoofWeather(ctx, { kind: 'building-back', building, horizonY: 112 }, 100, 200);
    const backSeasonal = calls.find((c) => c.img === winterImg);
    assert.deepEqual(backSeasonal, {
        img: winterImg, sx: 0, sy: 0, sw: 256, sh: 112, dx: 100, dy: 200, dw: 256, dh: 112,
    });

    calls.length = 0;
    sprite._drawRoofWeather(ctx, { kind: 'building-front', building, horizonY: 112 }, 100, 200);
    const frontSeasonal = calls.find((c) => c.img === winterImg);
    assert.deepEqual(frontSeasonal, {
        img: winterImg, sx: 0, sy: 112, sw: 256, sh: 144, dx: 100, dy: 312, dw: 256, dh: 144,
    });
});

test('GpuSceneBuilder emits seasonal building records with exact order, material, zero emissive, surface-v1 binding, and clean season switching', (t) => {
    const { sprite, assets, entry, building, winterImg, autumnImg } = makeBuildingFixture();
    t.after(() => sprite.dispose());

    const surfacePage = makeImage(256, 256, 'forge-surface-v1');
    assets.getSurface = (id) => (id === 'building.forge' ? { source: surfacePage, offsetX: 0, offsetY: 0 } : null);

    const roofCanvas = makeImage(200, 120, 'roof-patch');
    const dripCanvas = makeImage(200, 40, 'roof-drip');
    let activeRoof = null;
    let activeDrip = null;
    sprite.roofPatchFor = () => activeRoof;
    sprite.roofDripFor = () => activeDrip;

    const renderer = {
        assets,
        buildingRenderer: sprite,
        gpuWorld: { frontierEnabled: true },
        camera: { zoom: 2 },
        _gpuAtlasDecision: { building: false, prop: false },
    };

    const makeDrawable = (kind = 'building', extra = {}) => ({
        kind,
        sortY: 500,
        wx: 300,
        wy: 400,
        entry,
        building,
        ...extra,
    });

    // Summer: zero seasonal records.
    sprite.roofWeather.season = 'summer';
    sprite.roofWeather.bucket = 0;
    const summerRecords = buildGpuWorldRecords(renderer, { drawables: [makeDrawable()] });
    assert.equal(summerRecords.filter((r) => r.id.endsWith(':seasonal')).length, 0);

    // Dry Autumn (roofPatch == null, roofDrip == null): seasonal overlay STILL triggers emitRoofWeatherRecords!
    sprite.roofWeather.season = 'autumn';
    const autumnRecords = buildGpuWorldRecords(renderer, { drawables: [makeDrawable()] });
    const autumnSeasonal = autumnRecords.find((r) => r.id.endsWith(':seasonal'));
    assert.ok(autumnSeasonal, 'dry autumn emits seasonal overlay without roofPatch');
    assert.equal(autumnSeasonal.source, autumnImg);
    assert.equal(autumnSeasonal.emissive, 0);
    assert.equal(autumnSeasonal.emissiveSource, null);
    assert.equal(autumnSeasonal.material, materialClassId('foliage'));
    assert.equal(autumnSeasonal.textureKey, 'building.forge:seasonal:autumn');
    assert.equal(autumnSeasonal.textureRevision, 'v1:seasonal:autumn');
    assert.equal(autumnSeasonal.surfacePage, true, 'registered onto building surface-v1 page');
    assert.equal(autumnSeasonal.surfaceKey, 'building.forge');
    assert.equal(autumnSeasonal.surfaceSource, surfacePage);
    assert.deepEqual(autumnSeasonal.surfaceOffset, [0, 0]);

    // Winter bucket 3 WITH roofPatch and roofDrip: exact ordering roof (1) -> seasonal (1.25) -> drip (1.5) -> parts.
    sprite.roofWeather.season = 'winter';
    sprite.roofWeather.bucket = 3;
    activeRoof = { canvas: roofCanvas, left: 20, top: 10, w: 200, h: 120, sx: 0, revision: 7, channels: null };
    activeDrip = { canvas: dripCanvas, left: 20, top: 100, w: 200, h: 40, sx: 0 };
    const winterRecords = buildGpuWorldRecords(renderer, { drawables: [makeDrawable()] });
    const roofIdx = winterRecords.findIndex((r) => r.id.endsWith(':roof'));
    const seasonalIdx = winterRecords.findIndex((r) => r.id.endsWith(':seasonal'));
    const dripIdx = winterRecords.findIndex((r) => r.id.endsWith(':roof-drip'));
    const partIdx = winterRecords.findIndex((r) => r.id.includes(':part:'));
    assert.ok(roofIdx >= 0 && seasonalIdx === roofIdx + 1 && dripIdx === seasonalIdx + 1, 'order is roof -> seasonal -> drip');
    assert.ok(partIdx > dripIdx, 'parts stay above seasonal overlay and drips');

    const winterSeasonal = winterRecords[seasonalIdx];
    assert.equal(winterSeasonal.source, winterImg);
    assert.equal(winterSeasonal.emissive, 0);
    assert.equal(winterSeasonal.material, materialClassId('stone'));
    assert.equal(winterSeasonal.textureKey, 'building.forge:seasonal:winter');
    assert.equal(winterSeasonal.textureRevision, 'v1:seasonal:winter');
    assert.notEqual(winterSeasonal.textureKey, autumnSeasonal.textureKey);
    assert.notEqual(winterSeasonal.textureRevision, autumnSeasonal.textureRevision);
    assert.ok(winterRecords[roofIdx].sequence < winterSeasonal.sequence);
    assert.ok(winterSeasonal.sequence < winterRecords[dripIdx].sequence);
    assert.equal(winterSeasonal.surfacePage, true);
    assert.deepEqual(winterSeasonal.surfaceOffset, [0, 0]);

    // Column slicing and front/back horizon slicing preserve pixel-exact rects and surfaceOffset.
    const colRecords = buildGpuWorldRecords(renderer, { drawables: [makeDrawable('building-column', { column: { index: 2, sx: 64, sw: 16 } })] });
    const colSeasonal = colRecords.find((r) => r.id.endsWith(':seasonal'));
    assert.ok(colSeasonal);
    assert.equal(colSeasonal.sx, 64);
    assert.equal(colSeasonal.sw, 16);
    assert.equal(colSeasonal.x, Math.round(300 - 128) + 64);
    assert.deepEqual(colSeasonal.surfaceOffset, [0, 0]);

    const frontRecords = buildGpuWorldRecords(renderer, { drawables: [makeDrawable('building-front', { horizonY: 112 })] });
    const frontSeasonal = frontRecords.find((r) => r.id.endsWith(':seasonal'));
    assert.ok(frontSeasonal);
    assert.equal(frontSeasonal.sy, 112);
    assert.equal(frontSeasonal.sh, 144);
    assert.equal(frontSeasonal.y, Math.round(400 - 200 + 112));
    assert.deepEqual(frontSeasonal.surfaceOffset, [0, 0]);
});

test('PropWinter distinguishes autumn in key, composites landmark bridge seasonal overlays, and degrades gracefully when absent', (t) => {
    makeFakeCanvasEnv(t);

    const bridgeBase = makeImage(32, 24, 'bridge-base', { fillRgba: [120, 100, 80, 255] });
    const bridgeAutumn = makeImage(32, 24, 'bridge-autumn', { fillRgba: [180, 70, 40, 255] });
    const bridgeWinter = makeImage(32, 24, 'bridge-winter', { fillRgba: [220, 230, 235, 255] });
    const wellBase = makeImage(32, 24, 'well-base', { fillRgba: [100, 100, 110, 255] });
    const wellWinter = makeImage(32, 24, 'well-winter');

    const images = new Map([
        ['bridge.landmark.civic.ns', bridgeBase],
        ['veg.hedge', wellBase],
        ['veg.hedge.winter', wellWinter], // Props outside SCULPTED_PROP_OVERLAYS never pick up a .winter overlay.
    ]);
    const host = { assets: { get: (id) => images.get(id) || null } };
    const pw = new PropWinter(host);

    // Initial summer key is '0' and returns null for bridges.
    assert.equal(pw.key, '0');
    assert.equal(pw.image('bridge.landmark.civic.ns'), null);

    // Transition Summer -> Autumn updates key to 'a0' and returns true.
    assert.equal(pw.sync('autumn', 0), true);
    assert.equal(pw.key, 'a0');
    assert.equal(pw.sync('autumn', 0), false);

    // Graceful no-op when bridge.landmark.civic.ns.autumn is absent.
    assert.equal(pw.image('bridge.landmark.civic.ns'), null);
    assert.equal(pw.image('veg.hedge'), null);

    // Once autumn overlay is loaded, landmark bridge composites it and caches the canvas.
    images.set('bridge.landmark.civic.ns.autumn', bridgeAutumn);
    const autumnCanvas = pw.image('bridge.landmark.civic.ns');
    assert.ok(autumnCanvas);
    assert.equal(autumnCanvas.draws.length, 2);
    assert.equal(autumnCanvas.draws[0].img, bridgeBase);
    assert.equal(autumnCanvas.draws[1].img, bridgeAutumn);
    assert.equal(pw.image('bridge.landmark.civic.ns'), autumnCanvas, 'cached autumn bridge canvas reused');
    // Non-bridge props remain untouched in autumn.
    assert.equal(pw.image('veg.hedge'), null);

    // Transition Autumn -> Winter bucket 1: key 'w1', NO .winter overlay composited below bucket 2.
    images.set('bridge.landmark.civic.ns.winter', bridgeWinter);
    assert.equal(pw.sync('winter', 0.25), true);
    assert.equal(pw.key, 'w1');
    const winterB1 = pw.image('bridge.landmark.civic.ns');
    assert.ok(winterB1);
    assert.equal(winterB1.draws.length, 1, 'bucket 1 does not composite .winter overlay');
    assert.equal(winterB1.draws[0].img, bridgeBase);

    // Transition Winter bucket 1 -> bucket 2 with .winter absent first (graceful fallback), then arriving later.
    images.delete('bridge.landmark.civic.ns.winter');
    assert.equal(pw.sync('winter', 0.45), true);
    assert.equal(pw.key, 'w2');
    const winterB2NoOverlay = pw.image('bridge.landmark.civic.ns');
    assert.ok(winterB2NoOverlay);
    assert.equal(winterB2NoOverlay.draws.length, 1);

    // When .winter arrives later, cache seamlessly upgrades to composite it on top.
    images.set('bridge.landmark.civic.ns.winter', bridgeWinter);
    const winterB2WithOverlay = pw.image('bridge.landmark.civic.ns');
    assert.ok(winterB2WithOverlay);
    assert.notEqual(winterB2WithOverlay, winterB2NoOverlay);
    assert.equal(winterB2WithOverlay.draws.length, 2);
    assert.equal(winterB2WithOverlay.draws[0].img, bridgeBase);
    assert.equal(winterB2WithOverlay.draws[1].img, bridgeWinter);
    assert.equal(pw.image('bridge.landmark.civic.ns'), winterB2WithOverlay);

    // Non-sculpted prop in winter bucket 2 does NOT composite .winter overlay.
    const wellWinterCanvas = pw.image('veg.hedge');
    assert.ok(wellWinterCanvas);
    assert.equal(wellWinterCanvas.draws.length, 1);
    assert.equal(wellWinterCanvas.draws[0].img, wellBase);

    // Transition back to summer resets key to '0' and clears cache.
    assert.equal(pw.sync('summer', 0), true);
    assert.equal(pw.key, '0');
    assert.equal(pw.image('bridge.landmark.civic.ns'), null);
});

test('BridgeParapet follows PropWinter across Summer/Autumn/Winter and attaches pixel-exact surface-v1 relief when present', (t) => {
    makeFakeCanvasEnv(t);

    const bridgeBase = makeImage(256, 208, 'civic-base');
    const bridgeAutumn = makeImage(256, 208, 'civic-autumn');
    const bridgeWinter = makeImage(256, 208, 'civic-winter');
    const images = new Map([
        ['bridge.landmark.civic.ns', bridgeBase],
        ['bridge.landmark.civic.ns.autumn', bridgeAutumn],
        ['bridge.landmark.civic.ns.winter', bridgeWinter],
    ]);
    let bridgeSurface = null;
    const assets = {
        assetVersion: 'v1',
        get: (id) => images.get(id) || null,
        getAnchor: () => [132, 124],
        getEntry: () => ({ materialClass: 'timber' }),
        getCompanion: () => null,
        getSidecar: () => null,
        getSurface: (id) => (id === 'bridge.landmark.civic.ns' ? bridgeSurface : null),
    };
    const pw = new PropWinter({ assets });
    const span = {
        id: 'central-river-bridge',
        centerTile: { x: 18, y: 24 },
        start: tileToWorld(18, 22),
        end: tileToWorld(18, 26),
    };

    const parapet = buildCentralBridgeParapetSprite({ span, assets, propWinter: pw });
    assert.ok(parapet);
    assert.equal(parapet.parapetSpriteId, 'bridge.landmark.civic.ns');

    // Summer draw uses base image; autumn + invalidateCache bumps revision and picks autumn canvas.
    const summerCached = parapet._getCachedCanvas(1);
    assert.ok(summerCached);
    const rev0 = parapet._gpuCacheRevision;

    assert.equal(pw.sync('autumn', 0), true);
    parapet.invalidateCache();
    assert.equal(parapet._gpuCacheRevision, rev0 + 1);
    const autumnCached = parapet._getCachedCanvas(1);
    assert.ok(autumnCached);
    assert.notEqual(autumnCached.canvas, summerCached.canvas);

    assert.equal(pw.sync('winter', 0.6), true);
    parapet.invalidateCache();
    assert.equal(parapet._gpuCacheRevision, rev0 + 2);
    const winterCached = parapet._getCachedCanvas(1);
    assert.ok(winterCached);
    assert.notEqual(winterCached.canvas, autumnCached.canvas);

    // GpuSceneBuilder: when bridge surface-v1 is absent, emits cleanly without surfacePage.
    const renderer = {
        assets,
        gpuWorld: { frontierEnabled: true },
        camera: { zoom: 1 },
        _gpuAtlasDecision: { prop: false },
    };
    const col = parapet.occlusionColumns[0];
    const drawable = { kind: 'prop-column', sortY: col.sortY, payload: { sprite: parapet, part: 'column', column: col } };
    const noSurfaceRecords = buildGpuWorldRecords(renderer, { drawables: [drawable] });
    assert.equal(noSurfaceRecords.length, 1);
    assert.notEqual(noSurfaceRecords[0].surfacePage, true);

    // When bridge surface-v1 IS present, attaches it with pixel-exact offset [dx + 58, dy + 34].
    const surfPage = makeImage(256, 208, 'civic-surface-v1');
    bridgeSurface = { source: surfPage, offsetX: 4, offsetY: 6 };
    const surfaceRecords = buildGpuWorldRecords(renderer, { drawables: [drawable] });
    assert.equal(surfaceRecords.length, 1);
    assert.equal(surfaceRecords[0].surfacePage, true);
    assert.equal(surfaceRecords[0].surfaceKey, 'bridge.landmark.civic.ns');
    assert.equal(surfaceRecords[0].surfaceSource, surfPage);
    assert.deepEqual(surfaceRecords[0].surfaceOffset, [4 + 58, 6 + 34]);
});

test('BuildingSprite masks only the cutaway polygon when a canvas DOM is present and caches the cut copy', (t) => {
    const prevDocument = globalThis.document;
    const ops = [];
    globalThis.document = {
        createElement(tag) {
            if (tag !== 'canvas') return {};
            const canvas = {
                width: 0,
                height: 0,
                getContext() {
                    return {
                        imageSmoothingEnabled: true,
                        globalCompositeOperation: 'source-over',
                        save() {},
                        restore() {},
                        drawImage(img, x, y) { ops.push({ op: 'drawImage', img, x, y }); },
                        beginPath() { ops.push({ op: 'beginPath' }); },
                        moveTo(x, y) { ops.push({ op: 'moveTo', x, y }); },
                        lineTo(x, y) { ops.push({ op: 'lineTo', x, y }); },
                        closePath() { ops.push({ op: 'closePath' }); },
                        fill() { ops.push({ op: 'fill', gco: this.globalCompositeOperation }); },
                    };
                },
            };
            return canvas;
        },
    };
    t.after(() => {
        if (prevDocument === undefined) delete globalThis.document;
        else globalThis.document = prevDocument;
    });

    const { sprite, building, winterImg } = makeBuildingFixture();
    sprite.roofWeather.season = 'winter';
    sprite.roofWeather.bucket = 3;
    sprite._apertureModel = { buildingType: 'forge', state: 'open' };
    sprite._apertureProfile = { cut: { x0: 100, x1: 180, top: 80, bottom: 160, slope: -0.5 } };

    const cut1 = sprite.buildingSeasonalLayerFor(building);
    assert.ok(cut1, 'returns cutaway-masked overlay instead of dropping entire building snow');
    assert.equal(cut1.revision, 'seasonal:winter:cut');
    assert.notEqual(cut1.canvas, winterImg);
    assert.ok(ops.some((o) => o.op === 'fill' && o.gco === 'destination-out'), 'cuts parallelogram with destination-out');
    const opsAfterFirst = ops.length;

    const cut2 = sprite.buildingSeasonalLayerFor(building);
    assert.strictEqual(cut2, cut1, 'second call returns cached cutaway-masked descriptor with zero redraw');
    assert.equal(ops.length, opsAfterFirst);
});

test('AssetManager excludes seasonal overlays from critical boot and atlasFrame, and lazy-loads them per season', async () => {
    const am = new AssetManager();
    const manifest = {
        buildings: [{
            id: 'building.command',
            width: 360,
            height: 240,
            atlasFrame: { atlas: 'world-pilot', key: 'building.command' },
            layers: {
                gate: { width: 120, height: 80, frames: 3, frameW: 40, frameH: 80 },
                winter: { width: 360, height: 240, seasonal: 'winter', minSnowBucket: 2 },
                autumn: { width: 360, height: 240, seasonal: 'autumn' },
            },
        }],
        bridges: [
            { id: 'bridge.landmark.civic.ns', width: 256, height: 208 },
            { id: 'bridge.landmark.civic.ns.winter', width: 256, height: 208, seasonalOverlay: true },
            { id: 'bridge.landmark.civic.ns.autumn', width: 256, height: 208, seasonalOverlay: true },
        ],
    };
    const flat = am._flattenManifest(manifest);
    const indexed = am._indexManifestEntries(flat);
    assert.ok(indexed.get('building.command.gate')?.atlasFrame, 'non-seasonal layer retains atlasFrame');
    assert.equal(indexed.get('building.command.winter')?.atlasFrame, null, 'seasonal winter layer excluded from atlasFrame');
    assert.equal(indexed.get('building.command.autumn')?.atlasFrame, null, 'seasonal autumn layer excluded from atlasFrame');

    const loadedLayers = [];
    const loadedEntries = [];
    am._entriesCache = flat;
    am._entryById = indexed;
    am._loadLayer = async (id) => { loadedLayers.push(id); };
    am._loadEntry = async (entry) => { loadedEntries.push(entry.id); };

    // Request autumn only -> loads autumn building layer + autumn bridge overlay, never winter.
    await am.requestSeasonalAssets('autumn');
    assert.deepEqual(loadedLayers, ['building.command.autumn']);
    assert.deepEqual(loadedEntries, ['bridge.landmark.civic.ns.autumn']);

    // Idempotent second call for autumn triggers no extra loads.
    await am.requestSeasonalAssets('autumn');
    assert.deepEqual(loadedLayers, ['building.command.autumn']);
    assert.deepEqual(loadedEntries, ['bridge.landmark.civic.ns.autumn']);

    // Request winter -> loads winter building layer + winter bridge overlay.
    await am.requestSeasonalAssets('winter');
    assert.deepEqual(loadedLayers, ['building.command.autumn', 'building.command.winter']);
    assert.deepEqual(loadedEntries, ['bridge.landmark.civic.ns.autumn', 'bridge.landmark.civic.ns.winter']);
});

// v0.76 B4: sculpted winter-only roof sheets (`autumn: null`).
const WINTER_ONLY_SCULPTED = ['prop.farm.dovecote', 'prop.firewoodStack', 'prop.toolRack'];

function canvasPixels(canvas) {
    return canvas.getContext().getImageData(0, 0, canvas.width, canvas.height).data;
}

test('v0.76 P3-B: every sculpted hero prop overlay is a pixel-exact seasonalOverlay manifest entry', () => {
    const entries = new Map(collectSpriteEntries(loadSpriteManifest(manifestPath)).map((entry) => [entry.id, entry]));
    const ids = Object.keys(SCULPTED_PROP_OVERLAYS);
    assert.equal(ids.length, 15);
    for (const id of ids) {
        const baseEntry = entries.get(id);
        assert.ok(baseEntry, `${id} base entry`);
        const base = readPng(join(spritesRoot, 'props', `${id}.png`));
        for (const season of ['winter', 'autumn']) {
            const overlayId = SCULPTED_PROP_OVERLAYS[id][season];
            // v0.76 B4 winter-only sheets carry no autumn overlay.
            if (overlayId === null && season === 'autumn' && WINTER_ONLY_SCULPTED.includes(id)) continue;
            assert.equal(overlayId, `${id}.${season}`);
            const entry = entries.get(overlayId);
            // B4's winter-only sheets land in manifest.yaml at wave integration
            // (manifest-validator fails any PNG without an entry); their pixels
            // are checked by the B4 test below either way.
            if (!entry && WINTER_ONLY_SCULPTED.includes(id)) continue;
            assert.ok(entry, `${overlayId} manifest entry`);
            assert.equal(entry.seasonalOverlay, true, `${overlayId} seasonalOverlay`);
            assert.deepEqual([entry.width, entry.height], [base.width, base.height], `${overlayId} manifest dims`);
            assert.deepEqual(entry.anchor, baseEntry.anchor, `${overlayId} anchor matches base`);
            const file = join(spritesRoot, 'props', `${overlayId}.png`);
            assert.ok(existsSync(file), `${overlayId} PNG`);
            const png = readPng(file);
            assert.deepEqual([png.width, png.height], [base.width, base.height], `${overlayId} PNG dims`);
            let semi = 0;
            for (let i = 3; i < png.data.length; i += 4) if (png.data[i] > 0 && png.data[i] < 255) semi++;
            assert.equal(semi, 0, `${overlayId} binary alpha`);
        }
    }
    // The quota pillar's five-course strip recess stays 100% clear in both seasons.
    for (const season of ['winter', 'autumn']) {
        const png = readPng(join(spritesRoot, 'props', `prop.quotaPillar.${season}.png`));
        for (let y = 12; y < 60; y++) for (let x = 8; x < 24; x++) {
            assert.equal(png.data[(y * png.width + x) * 4 + 3], 0, `quotaPillar.${season} recess (${x},${y}) clear`);
        }
    }
});

test('v0.76 B4: dovecote, firewood store and tool rack winter sheets are sculpted snow only, clear of openings and tools', () => {
    const allowed = new Set([...ART_RAMPS.snow, '#8797a3', '#617380', '#060402']);
    const hex = (d, i) => `#${[d[i], d[i + 1], d[i + 2]].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
    // Rows below which the base's openings, tools, logs and post stay bare.
    const clearFrom = { 'prop.farm.dovecote': 26, 'prop.firewoodStack': 28, 'prop.toolRack': 34 };
    for (const id of WINTER_ONLY_SCULPTED) {
        assert.deepEqual(SCULPTED_PROP_OVERLAYS[id], { winter: `${id}.winter`, autumn: null });
        assert.ok(WINTER_PROPS[id]?.roof, `${id} keeps its procedural roof snow as the fallback`);
        const base = readPng(join(spritesRoot, 'props', `${id}.png`));
        const png = readPng(join(spritesRoot, 'props', `${id}.winter.png`));
        assert.deepEqual([png.width, png.height], [base.width, base.height], `${id}.winter dims`);
        const colours = new Set();
        let opaque = 0;
        let overBase = 0;
        for (let y = 0; y < png.height; y++) for (let x = 0; x < png.width; x++) {
            const i = (y * png.width + x) * 4;
            const a = png.data[i + 3];
            assert.ok(a === 0 || a === 255, `${id}.winter (${x},${y}) binary alpha`);
            if (!a) continue;
            opaque++;
            const c = hex(png.data, i);
            colours.add(c);
            assert.ok(allowed.has(c), `${id}.winter (${x},${y}) ${c} on the snow ramp, slate shadows or ink`);
            assert.ok(y < clearFrom[id], `${id}.winter (${x},${y}) stays on the roof`);
            if (base.data[i + 3] >= 128) {
                overBase++;
                assert.ok(!['#2e2d34', '#25262d'].includes(hex(base.data, i)), `${id}.winter (${x},${y}) never over tool iron`);
            }
        }
        assert.ok(colours.size <= 16, `${id}.winter <= 16 colours`);
        for (const c of ['#8797a3', '#617380', '#060402']) assert.ok(colours.has(c), `${id}.winter uses ${c}`);
        assert.ok(opaque >= 300, `${id}.winter carries a real snow mass`);
        assert.ok(overBase / opaque > 0.85, `${id}.winter lies on the roof, not beside it`);
    }
});

test('v0.76 B4: winter-only sculpted sheets own the roof snow at bucket >= 2 and never ask for an autumn sheet', async (t) => {
    makeFakeCanvasEnv(t);
    const createElement = globalThis.document.createElement;
    globalThis.document.createElement = (tag) => {
        const canvas = createElement(tag);
        if (tag !== 'canvas') return canvas;
        canvas.puts = 0;
        const getContext = canvas.getContext;
        canvas.getContext = (...args) => {
            const ctx = getContext(...args);
            const put = ctx.putImageData;
            ctx.putImageData = (data, ...rest) => { canvas.puts++; return put(data, ...rest); };
            return ctx;
        };
        return canvas;
    };
    const slate = [83, 111, 147, 255];
    const images = new Map();
    const sheets = new Map();
    for (const id of WINTER_ONLY_SCULPTED) {
        images.set(id, makeImage(48, 64, `${id}-base`, { fillRgba: slate }));
        sheets.set(id, makeImage(48, 64, `${id}-winter`));
    }
    const asked = [];
    const known = new Set([...images.keys(), ...[...sheets.keys()].map((id) => `${id}.winter`)]);
    const host = {
        assets: {
            get: (id) => { asked.push(id); return images.get(id) || null; },
            getEntry: (id) => (known.has(id) ? { id } : undefined),
            requestSeasonalAssets: () => Promise.resolve(true),
        },
    };
    const pw = new PropWinter(host);

    // Autumn: the season settles with no sheet to wait for, and the props stay authored.
    pw.sync('autumn', 0);
    await Promise.resolve();
    await Promise.resolve();
    pw.sync('autumn', 0);
    assert.equal(pw.key, 'a0s');
    for (const id of WINTER_ONLY_SCULPTED) assert.equal(pw.image(id), null, `${id} autumn: authored`);
    assert.equal(pw.overlaysSettled, true, 'no autumn sheet is pending');
    assert.ok(asked.every((id) => typeof id === 'string' && !id.endsWith('.autumn') && id !== 'null'),
        `no autumn or null lookup (${asked.join(', ')})`);

    // Winter bucket 2 before the sheets decode: procedural roof snow is the fallback.
    pw.sync('winter', 0.45);
    await Promise.resolve();
    await Promise.resolve();
    pw.sync('winter', 0.45);
    for (const id of WINTER_ONLY_SCULPTED) {
        const fallback = pw.image(id);
        assert.equal(fallback.draws.length, 1, `${id} fallback draws the base only`);
        assert.equal(fallback.puts, 1, `${id} procedural roof snow while the sheet decodes`);
    }
    assert.equal(pw.overlaysSettled, false, 'the winter sheets are awaited');

    // The sheets decode: they composite over the base and own the snow.
    for (const [id, sheet] of sheets) images.set(`${id}.winter`, sheet);
    assert.equal(pw.sync('winter', 0.45), true, 'late sheets repaint');
    for (const id of WINTER_ONLY_SCULPTED) {
        const sculpted = pw.image(id);
        assert.deepEqual(sculpted.draws.map((d) => d.img), [images.get(id), sheets.get(id)]);
        assert.equal(sculpted.puts, 0, `${id}: no procedural snow pass under the sculpted sheet`);
    }
    assert.equal(pw.overlaysSettled, true);

    // Bucket 1: no sheet; the procedural light dusting returns.
    pw.sync('winter', 0.25);
    for (const id of WINTER_ONLY_SCULPTED) {
        const light = pw.image(id);
        assert.equal(light.draws.length, 1);
        assert.equal(light.puts, 1);
    }
});

test('v0.76 P3-B: sculpted hero prop overlays composite by season, own the snow, and keep dormancy remaps', async (t) => {
    makeFakeCanvasEnv(t);
    // Count procedural pixel passes per canvas (putImageData).
    const createElement = globalThis.document.createElement;
    globalThis.document.createElement = (tag) => {
        const canvas = createElement(tag);
        if (tag !== 'canvas') return canvas;
        canvas.puts = 0;
        const getContext = canvas.getContext;
        canvas.getContext = (...args) => {
            const ctx = getContext(...args);
            const put = ctx.putImageData;
            ctx.putImageData = (data, ...rest) => { canvas.puts++; return put(data, ...rest); };
            return ctx;
        };
        return canvas;
    };
    const slate = [83, 111, 147, 255];
    const wellBase = makeImage(48, 56, 'well-base', { fillRgba: slate });
    const wellWinter = makeImage(48, 56, 'well-winter');
    const wellAutumn = makeImage(48, 56, 'well-autumn');
    const apronBase = makeImage(40, 24, 'apron-base', { fillRgba: [70, 140, 60, 255] });
    const apronWinter = makeImage(40, 24, 'apron-winter');
    const fountainBase = makeImage(80, 88, 'fountain-base', { fillRgba: [120, 120, 125, 255] });
    const fountainWinter = makeImage(80, 88, 'fountain-winter');
    const fountainAutumn = makeImage(80, 88, 'fountain-autumn');
    const images = new Map([
        ['prop.well', wellBase],
        ['prop.quotaTerraceApron', apronBase],
        ['prop.plazaFountain', fountainBase],
    ]);
    let resolveSeason = null;
    const host = {
        assets: {
            get: (id) => images.get(id) || null,
            requestSeasonalAssets: () => new Promise((resolve) => { resolveSeason = resolve; }),
        },
    };
    const pw = new PropWinter(host);

    // The fountain carries no procedural state: nothing until an overlay applies.
    assert.ok(WINTER_PROPS['prop.plazaFountain']?.overlayOnly);
    assert.equal(pw.image('prop.plazaFountain'), null);

    // Winter bucket 2, overlays still loading: procedural roof snow is the fallback.
    assert.equal(pw.sync('winter', 0.45), true);
    assert.equal(pw.key, 'w2');
    assert.equal(pw.image('prop.plazaFountain'), null);
    const fallback = pw.image('prop.well');
    assert.ok(fallback);
    assert.equal(fallback.draws.length, 1);
    assert.equal(fallback.puts, 1, 'procedural roof snow runs while the sculpted sheet is absent');

    // The season's overlays arrive: the key steps (keyed caches repaint) and
    // the sculpted sheet replaces the procedural snow.
    images.set('prop.well.winter', wellWinter);
    images.set('prop.quotaTerraceApron.winter', apronWinter);
    images.set('prop.plazaFountain.winter', fountainWinter);
    resolveSeason(true);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(pw.sync('winter', 0.45), true);
    assert.equal(pw.key, 'w2s');
    const sculpted = pw.image('prop.well');
    assert.notEqual(sculpted, fallback);
    assert.deepEqual(sculpted.draws.map((d) => d.img), [wellBase, wellWinter]);
    assert.equal(sculpted.puts, 0, 'no procedural snow pass under a sculpted sheet');

    // Turf dormancy still remaps under the apron's sculpted sheet.
    const apron = pw.image('prop.quotaTerraceApron');
    assert.deepEqual(apron.draws.map((d) => d.img), [apronBase, apronWinter]);
    assert.equal(apron.puts, 1, 'apron turf dormancy pass still runs');
    assert.notDeepEqual([...canvasPixels(apron).subarray(0, 3)], [70, 140, 60], 'apron grass goes dormant');

    const fountain = pw.image('prop.plazaFountain');
    assert.deepEqual(fountain.draws.map((d) => d.img), [fountainBase, fountainWinter]);

    // Bucket 1: no sculpted winter sheet; the well falls back to procedural snow.
    assert.equal(pw.sync('winter', 0.25), true);
    assert.equal(pw.key, 'w1s');
    const bucket1 = pw.image('prop.well');
    assert.equal(bucket1.draws.length, 1);
    assert.equal(bucket1.puts, 1);
    assert.equal(pw.image('prop.plazaFountain'), null);

    // Autumn composites the autumn sheets.
    images.set('prop.well.autumn', wellAutumn);
    images.set('prop.plazaFountain.autumn', fountainAutumn);
    assert.equal(pw.sync('autumn', 0), true);
    assert.equal(pw.key, 'a0');
    assert.deepEqual(pw.image('prop.well').draws.map((d) => d.img), [wellBase, wellAutumn]);
    assert.deepEqual(pw.image('prop.plazaFountain').draws.map((d) => d.img), [fountainBase, fountainAutumn]);

    // Summer: authored sprites.
    assert.equal(pw.sync('summer', 0), true);
    assert.equal(pw.image('prop.well'), null);
    assert.equal(pw.image('prop.plazaFountain'), null);
});

test('a seasonal overlay decoding after the first seasonal terrain bake steps PropWinter.key, restages the terrain and repaints the cache props', async (t) => {
    makeFakeCanvasEnv(t);
    const stallBase = makeImage(64, 64, 'stall-base', { fillRgba: [120, 80, 60, 255] });
    const wellBase = makeImage(48, 56, 'well-base', { fillRgba: [83, 111, 147, 255] });
    // The stall's autumn sheet is still decoding when the season's load settles.
    const stallAutumn = makeImage(64, 64, 'stall-autumn', { complete: false, naturalWidth: 0, naturalHeight: 0 });
    const wellAutumn = makeImage(48, 56, 'well-autumn');
    const images = new Map([
        ['prop.marketStall', stallBase],
        ['prop.marketStall.autumn', stallAutumn],
        ['prop.well', wellBase],
        ['prop.well.autumn', wellAutumn],
    ]);
    const known = new Set([...images.keys()]);
    const assets = {
        get: (id) => images.get(id) || null,
        getEntry: (id) => (known.has(id) ? { id } : undefined),
        requestSeasonalAssets: () => Promise.resolve(true),
    };
    const renderer = Object.create(IsometricRenderer.prototype);
    renderer.assets = assets;
    renderer.propWinter = new PropWinter(renderer);
    renderer._terrainBakePasses = [];
    renderer._currentPhenology = () => ({ id: 'autumn-turn' });
    renderer._currentSeasonToken = () => 'autumn';
    renderer._groundState = { snowCover: 0 };
    let invalidated = 0;
    renderer._winterPropSprites = [{ invalidateCache: () => { invalidated++; } }];
    const pw = renderer.propWinter;
    const bounds = { x: 0, y: 0, w: 64, h: 64 };

    renderer._syncPropWinter();
    await Promise.resolve();
    await Promise.resolve();
    renderer._syncPropWinter();
    assert.equal(pw.key, 'a0s', 'the season load settled');
    const firstKey = renderer._terrainBakeKey(bounds, 1, 'autumn');
    const firstBase = renderer._terrainBakeKey(bounds, 1, 'autumn', false);
    assert.match(firstKey, /\|props:a0s$/, 'the staged terrain key carries the prop overlay state');

    // The first seasonal bake: the well composites its sheet, the stall cannot yet.
    assert.equal(pw.image('prop.marketStall'), null, 'the bake draws the authored stall');
    assert.deepEqual(pw.image('prop.well').draws.map((d) => d.img), [wellBase, wellAutumn]);
    assert.equal(pw.overlaysSettled, false, 'a wanted sheet is still decoding');
    renderer._idleFrameDirty = false;
    invalidated = 0;
    renderer._syncPropWinter();
    assert.equal(invalidated, 0, 'nothing arrived: no repaint');
    assert.equal(renderer._terrainBakeKey(bounds, 1, 'autumn'), firstKey, 'nothing arrived: no rebake');

    // The stall's sheet finishes decoding.
    Object.assign(stallAutumn, { complete: true, naturalWidth: 64, naturalHeight: 64 });
    renderer._syncPropWinter();
    assert.equal(invalidated, 1, 'the sorted winter props repaint');
    assert.equal(renderer._idleFrameDirty, true, 'the idle frame is invalidated so the restage runs');
    assert.equal(pw.key, 'a0s+1');
    const nextKey = renderer._terrainBakeKey(bounds, 1, 'autumn');
    assert.notEqual(nextKey, firstKey, 'the terrain bake key steps: the cache-layer stall rebakes');
    assert.equal(renderer._terrainBakeKey(bounds, 1, 'autumn', false), firstBase,
        'the base key holds, so the late sheet restages off frame (EY-5) instead of a synchronous bake');
    assert.deepEqual(pw.image('prop.marketStall').draws.map((d) => d.img), [stallBase, stallAutumn]);
    assert.equal(pw.overlaysSettled, true);

    // Settled: later frames neither repaint nor rebake.
    renderer._syncPropWinter();
    assert.equal(invalidated, 1);
    assert.equal(renderer._terrainBakeKey(bounds, 1, 'autumn'), nextKey);

    // A sheet the manifest never names is never waited on.
    images.delete('prop.lakeShrine.autumn');
    images.set('prop.lakeShrine', makeImage(64, 64, 'shrine'));
    pw.image('prop.lakeShrine');
    assert.equal(pw.overlaysSettled, true);
});

test('the village wall ivy turns autumn crimson (canopyScarlet) beside the gate and sea tower autumn sheets, and only in autumn', (t) => {
    makeFakeCanvasEnv(t);
    assert.ok(AUTUMN_PROPS['prop.wallIvyCurtain'], 'wall ivy has an autumn turn');
    const ivy = makeImage(32, 48, 'ivy', { fillRgba: [60, 110, 50, 255] });
    const pw = new PropWinter({ assets: { get: (id) => (id === 'prop.wallIvyCurtain' ? ivy : null) } });
    pw.sync('summer', 0);
    assert.equal(pw.image('prop.wallIvyCurtain'), null, 'summer: the authored green ivy');
    pw.sync('autumn', 0);
    const turned = pw.image('prop.wallIvyCurtain');
    assert.ok(turned, 'autumn: a derived crimson sheet');
    const px = canvasPixels(turned);
    const scarlet = ART_RAMPS.canopyScarlet.map((hex) => parseInt(hex.slice(1), 16));
    let crimson = 0;
    for (let i = 0; i < px.length; i += 4) {
        if (!px[i + 3]) continue;
        assert.ok(scarlet.includes((px[i] << 16) | (px[i + 1] << 8) | px[i + 2]), 'every leaf texel lands on a canopyScarlet stop');
        assert.ok(px[i] > px[i + 1], 'red over green');
        crimson++;
    }
    assert.equal(crimson, 32 * 48);
    // The pure pass leaves wood, stone and ink alone.
    const stone = new Uint8ClampedArray([128, 128, 128, 255, 6, 4, 2, 255]);
    assert.equal(autumnPropPixels(stone, 2, 1, AUTUMN_PROPS['prop.wallIvyCurtain']), 0);
    assert.deepEqual([...stone], [128, 128, 128, 255, 6, 4, 2, 255]);
    assert.equal(pw.image('prop.wallIvyCurtain'), turned, 'cached until the state steps');
    pw.sync('winter', 0);
    assert.equal(pw.image('prop.wallIvyCurtain'), null, 'winter: the evergreen ivy keeps its leaves');
});
