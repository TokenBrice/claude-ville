import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { withPixelDocument } from './support/canvas-pixel-fixture.mjs';
import { DISTRICT_PROPS, SCENIC_POINT_PROPS } from '../../claudeville/src/config/scenery.js';
import { getCoastField, COAST_FIELD_FLAGS, COAST_WATER_STOPS, registerCoastBake, mirrorAccentGate } from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import { drawRaisedCoast } from '../../claudeville/src/presentation/character-mode/GroundBake.js';
import { terrainSceneBuild } from '../../claudeville/src/presentation/character-mode/TerrainSceneBuild.js';
import { tidalQuarterSteps } from '../../claudeville/src/presentation/character-mode/TidalQuarter.js';
import { quarryCoastSteps } from '../../claudeville/src/presentation/character-mode/QuarryCoast.js';
import { paintTideSteps } from '../../claudeville/src/presentation/character-mode/LimestoneShore.js';
import { ramp } from '../../claudeville/src/presentation/character-mode/WorldPixelStamp.js';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { STONE_PINES, ashSkerry, stonePine } from '../../claudeville/src/presentation/character-mode/CoastalGardens.js';
import { SceneryEngine } from '../../claudeville/src/presentation/character-mode/SceneryEngine.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { buildCentralBridgeParapetSprite } from '../../claudeville/src/presentation/character-mode/BridgeParapet.js';
import { maskedCanvas } from '../../claudeville/src/presentation/character-mode/OpenFront.js';
import { VILLAGE_SURFACES, supportHeight } from '../../claudeville/src/presentation/character-mode/SurfaceProjection.js';
import {
    CIVIC_LAMPS, CIVIC_FURNITURE, civicMasonrySteps, civicSpanImage, civicVaultMask,
} from '../../claudeville/src/presentation/character-mode/CivicMasonry.js';

function bake(season, bucket) {
    const layers = [];
    const steps = civicMasonrySteps(VILLAGE_SURFACES, layer => layers.push(layer), season, bucket);
    for (const step of steps.slice(0, -1)) step();
    assert.deepEqual(layers, [], 'no partial layer reaches the surface');
    steps.at(-1)();
    assert.equal(layers.length, 1);
    return layers[0];
}

test('the unoccupied court is stable, binary, palette-locked and confined to the civic bank', () => {
    assert.deepEqual(civicMasonrySteps(null, assert.fail), []);
    assert.deepEqual(civicMasonrySteps({ revision: 'pilot' }, assert.fail), []);
    const a = bake(), b = bake();
    assert.deepEqual(a.pixels, b.pixels);
    const colors = new Set(Object.values(ART_RAMPS).flat().map(hex => {
        const rgb = parseInt(hex.slice(1), 16);
        return new Uint32Array(Uint8Array.of(rgb >> 16, rgb >> 8, rgb, 255).buffer)[0];
    }));
    colors.add(0);
    for (const color of new Set(a.pixels)) assert.ok(colors.has(color));
    const texel = (x, y) => a.pixels[(y - a.top) * a.width + x - a.left];
    assert.ok(texel(-488, 322), 'lamp');
    assert.ok(texel(-430, 365), 'arcade');
    assert.ok(texel(-307, 530), 'promenade');
    assert.ok(texel(-130, 548), 'Command steps');
    assert.equal(texel(-280, 628), 0, 'open water');
    assert.equal(texel(-192, 576), 0, 'fountain compass remains exposed');
});

test('the two occupations keep their furniture on solid, level landings', () => {
    for (const [kind, x, y] of CIVIC_FURNITURE) {
        const h = supportHeight(x, y);
        for (const [dx, dy] of [[0.1, 0], [-0.1, 0], [0, 0.1], [0, -0.1]]) {
            assert.equal(supportHeight(x + dx, y + dy), h, kind);
        }
        if (kind === 'dispatch') assert.equal(h, 24);
        if (kind === 'lectern') assert.equal(h, x > 9 ? 48 : 0);
    }
});

test('each vault or quay lamp shares its projected origin, foot and dusk schedule with the light pass', () => {
    const host = Object.assign(Object.create(IsometricRenderer.prototype), {
        surfaceRegistry: VILLAGE_SURFACES, motionScale: 0,
        _lastAtmosphere: { clock: { minuteOfDay: 720 } },
    });
    assert.deepEqual(host._lanternGroundLightSources(), []);
    host._lastAtmosphere = { clock: { minuteOfDay: 1380 } };
    const lights = host._lanternGroundLightSources().filter(light => light.id.startsWith('village.sconce.'));
    assert.equal(lights.length, CIVIC_LAMPS.length);
    for (const lamp of CIVIC_LAMPS) {
        const light = lights.find(item => item.x === lamp.x);
        assert.equal(light.y, lamp.y + 3);
        assert.equal(light.ground.y, light.y + light.height);
        assert.equal(light.role, 'fixture');
        assert.equal(light.fire, false);
    }
});

test('bridge and parapet share a single stone image and keep all four authored flame tips', t => {
    const layers = [];
    const ctx = {
        createImageData(w, h) { return { data: new Uint8ClampedArray(w * h * 4) }; },
        putImageData(image) { layers.push(image.data); },
        drawImage() {},
    };
    const previous = globalThis.document;
    globalThis.document = { createElement: () => ({ getContext: () => ctx }) };
    t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
    const source = { width: 256, height: 208 };
    const summer = civicSpanImage(source);
    assert.equal(civicSpanImage(source), summer);
    assert.notEqual(civicSpanImage(source, 'winter'), summer);
    const spring = civicSpanImage(source, 'spring', 0);
    assert.equal(civicSpanImage(source, 'spring', 0), spring);
    civicSpanImage(source, 'autumn', 0);
    assert.equal(layers.length, 4);
    assert.notDeepEqual(layers[0], layers[2]);
    assert.notDeepEqual(layers[2], layers[3]);
    assert.notDeepEqual(layers[0], layers[1]);
    for (const data of layers) {
        const alpha = (x, y) => data[(y * source.width + x) * 4 + 3];
        for (const [x, y] of [[53, 92], [94, 116], [171, 25], [211, 49]]) assert.equal(alpha(x, y), 0);
        assert.equal(alpha(132, 100), 255);
        assert.equal(alpha(152, 133), 0);
    }
});

function bridgeSheet(doc) {
    const sheet = PNG.sync.read(readFileSync(new URL('../../claudeville/assets/sprites/bridges/bridge.landmark.civic.ns.png', import.meta.url)));
    const source = doc.makeSprite(sheet.width, sheet.height, data => data.set(sheet.data));
    return { sheet, source };
}

test('only the connected arch opens to water, leaving the masonry ink intact', () => withPixelDocument(doc => {
    const img = civicSpanImage(bridgeSheet(doc).source);
    const mask = civicVaultMask(img);
    const pixels = img.getContext('2d').getImageData(0, 0, img.width, img.height).data;
    assert.equal(mask[133 * img.width + 152], 1);
    assert.equal(mask.reduce((sum, bit) => sum + bit, 0), 1369);
    let ink = 0;
    for (let y = 110; y < 164; y++) for (let x = 114; x < 199; x++) {
        const at = y * img.width + x, o = at * 4;
        if (mask[at]) assert.equal(pixels[o + 3], 0);
        if (pixels[o] === 25 && pixels[o + 1] === 23 && pixels[o + 2] === 34 && pixels[o + 3]) ink++;
    }
    assert.equal(ink, 55, 'isolated stone outlines stay opaque');
}));

test('a restored terrain can draw its seasonal parapet before drawing the full span', () => withPixelDocument(doc => {
    const { source } = bridgeSheet(doc);
    const span = { id: 'central-river-bridge', start: { x: -146, y: 649 }, end: { x: -238, y: 695 } };
    const pixels = canvas => canvas.getContext('2d').getImageData(0, 0, source.width, source.height).data;
    for (const season of ['spring', 'autumn']) {
        const rail = buildCentralBridgeParapetSprite({ span, assets: { get: () => source }, propWinter: { season, bucket: 0 } });
        let actual;
        rail.drawFn({ drawImage: canvas => { actual = pixels(canvas); } }, 0, 0);
        const expected = maskedCanvas(civicSpanImage(source, season, 0), rail.parapetRuns);
        assert.deepEqual(actual, pixels(expected), season);
    }
}));

test('the pines stand outside paths and their cached crowns fit the same box in snow', () => {
    const scenery = new SceneryEngine({ world: null, terrainSeed: [], tileNoise: () => 0.5 });
    const grid = scenery.getWalkabilityGrid();
    for (const { tileX, tileY, mirror } of STONE_PINES) {
        assert.equal(grid[Math.round(tileY) * 40 + Math.round(tileX)], 0);
        const clear = stonePine(mirror, 0), capped = stonePine(mirror, 4);
        assert.notDeepEqual(clear.pixels, capped.pixels);
        assert.deepEqual(capped.pixels, stonePine(mirror, 4).pixels);
        for (const p of [clear, capped]) {
            let count = 0;
            for (let i = 0; i < p.pixels.length; i++) {
                if (!p.pixels[i]) continue;
                count++;
                const x = i % p.width, y = Math.floor(i / p.width);
                assert.ok(x > 0 && x < p.width - 1 && y > 0 && y < p.height - 1);
            }
            assert.ok(count > 3500);
        }
    }
});

test('snow reaches the root shelves and coping while a path stays open to the stairs', () => {
    const dry = bake('summer', 0), drift = bake('winter', 4);
    const index = (u, v) => ((u + v) / 2 - dry.top) * dry.width + u - v - dry.left;
    assert.notEqual(dry.pixels[index(368, 690)], drift.pixels[index(368, 690)]);
    assert.equal(dry.pixels[index(316, 646)], drift.pixels[index(316, 646)]);
    const { layer } = ashSkerry('summer', 0);
    assert.deepEqual(layer.pixels, ashSkerry('summer', 0).layer.pixels);
    assert.notDeepEqual(layer.pixels, ashSkerry('winter', 4).layer.pixels);
    assert.ok(layer.pixels.some(Boolean));
});

test('the coast keeps one CPU bed, exposes the spring and masks individual deck and foam pixels', () => withPixelDocument(doc => {
    const r = new SceneryEngine({ world: { buildings: new Map() }, terrainSeed: [], tileNoise: () => 0.5 });
    const passes = [];
    r.surfaceRegistry = VILLAGE_SURFACES;
    r.substrateRevision = 1;
    r.registerTerrainBakePass = pass => { passes.push(pass); return () => {}; };
    for (let tx = 15; tx <= 22; tx++) for (let ty = 18; ty <= 27; ty++) {
        const key = tx + ',' + ty;
        r.waterTiles.add(key);
        r.waterMeta.set(key, { region: 'river' });
    }
    const canvas = doc.createElement('canvas');
    canvas.width = 3200;
    canvas.height = 1700;
    const ctx = canvas.getContext('2d');
    ctx.translate(1600, 200);
    let writes = 0;
    const put = ctx.putImageData.bind(ctx);
    ctx.putImageData = (...args) => { writes++; put(...args); };
    registerCoastBake(r);
    passes[0].draw(ctx, r);
    const coast = r._coastBake.coast;
    const bed = coast.baked.image.data;
    assert.equal(writes, 0);
    drawRaisedCoast(ctx, r.surfaceRegistry);
    const masonry = bake('summer', 0);
    masonry.draw(ctx);
    assert.ok(masonry.pixels[(336 - masonry.top) * masonry.width - 670 - masonry.left], 'west rim');
    coast.contactFoot.set(0, new Set([640]));
    coast.contactFoot.set(1, new Set([640]));
    ctx.fillStyle = ART_RAMPS.timber[1];
    ctx.fillRect(0, 640, 1, 1);
    const { sheet, source } = bridgeSheet(doc);
    const img = civicSpanImage(source, 'summer', 0);
    const placement = { img, dims: { w: sheet.width, h: sheet.height }, x: -320, y: 550 };
    r.bridgeSpans = [{ id: 'central-river-bridge', style: 'civic' }];
    r._bridgeSpritePlacement = () => placement;
    r.world.buildings.set('command', { type: 'command' });
    ctx.drawImage(img, placement.x, placement.y);
    const tree = {}, frames = [];
    r.treePropSprites = [{ tree, x: 0, y: 640 }];
    r.foliageRenderer = { _frame(...args) { frames.push(args); return args[3] ? null : { canvas: source }; } };
    const pending = passes[1].revision(r);
    passes[1].draw(ctx, r);
    assert.deepEqual(frames, [[tree, 0, false, true], [tree, 0, false, true]], 'both revision and reflection reject a stale canopy');
    r.foliageRenderer = { _frame: () => ({ canvas: source }) };
    assert.notEqual(passes[1].revision(r), pending, 'rebake when the current canopy lands');
    assert.equal(writes, 1);
    const { waterFields, exposure } = r._coastBake;
    const cell = (x, y) => ((y - coast.y) >> 1) * coast.cols + ((x - coast.x) >> 1);
    const flags = (x, y) => waterFields.coastField[2 * cell(x, y) + 1];
    for (const [x, y] of [[-576, 270], [-608, 303], [-640, 336]]) {
        assert.ok(flags(x, y) & COAST_FIELD_FLAGS.water);
        assert.ok(exposure[cell(x, y)] & (1 << (2 * (y & 1))));
    }
    assert.equal(exposure[cell(0, 640)], 14);
    assert.equal(flags(0, 640) & COAST_FIELD_FLAGS.covered, 0);
    const code = waterFields.cycleOffset[cell(0, 640)] - 32;
    assert.equal(code % 3, 0, 'dry timber');
    assert.equal(Math.floor(code / 3) % 3, 1, 'foam on the adjacent pixel');
    const o = 4 * ((640 - coast.y) * 2 * coast.cols - coast.x);
    assert.equal(bed[o], parseInt(ART_RAMPS.timber[1].slice(1, 3), 16), 'retained buffer receives the deck');
    const glints = coast.mirrorAccents.flatMap(a => a.texels).filter(t => t.bridge);
    assert.ok(glints.length > 0 && glints.length < 150);
    const parapet = civicSpanImage(source, 'summer', 0);
    const pixels = parapet.getContext('2d').getImageData(0, 0, sheet.width, sheet.height).data;
    for (const { x, y } of glints) {
        const index = ((y - placement.y) * sheet.width + x - placement.x) * 4;
        assert.equal(sheet.data[index + 3], 255);
        assert.equal(pixels[index + 3], 0, 'the foreground parapet leaves the vault mirror exposed');
    }
    assert.equal(mirrorAccentGate(r, { group: -3 }), 0);
    r.bridgeLightsLit = () => true;
    assert.equal(mirrorAccentGate(r, { group: -3 }), 1);
}, { exactFill: true }));

test('the retained bed keeps the bridge shadow and the first exposed water below each Harbor deck foams', () => withPixelDocument(doc => {
    const r = new SceneryEngine({ world: { buildings: new Map() }, terrainSeed: [], tileNoise: () => 0.5 });
    r.generateBridges();
    Object.assign(r, terrainSceneBuild, { _parseTileKey: IsometricRenderer.prototype._parseTileKey, surfaceRegistry: VILLAGE_SURFACES });
    r.bridgeSpans = r._buildBridgeSpans().filter(span => span.id === 'central-river-bridge');
    const { source } = bridgeSheet(doc);
    r._bridgeSpritePlacement = () => ({ img: civicSpanImage(source), dims: { w: 256, h: 208 }, x: -324, y: 548 });
    const canvas = doc.createElement('canvas');
    canvas.width = 3200;
    canvas.height = 1700;
    const ctx = canvas.getContext('2d');
    ctx.translate(1600, 200);
    ctx.fillStyle = '#448844';
    ctx.fillRect(-350, 560, 340, 260);
    registerCoastBake(r);
    r._runTerrainBakePasses(ctx, 'coast');
    const { coast } = r._coastBake;
    const { w, role, image } = coast.baked;
    const at = (x, y) => (y - coast.y) * w + x - coast.x;
    const pixel = (x, y) => Array.from(image.data.subarray(at(x, y) * 4, at(x, y) * 4 + 4));
    assert.deepEqual(pixel(-160, 700), [...COAST_WATER_STOPS[3], 255]);
    assert.deepEqual(pixel(-190, 730), [68, 136, 68, 255]);

    r._drawTerrainOverlayTiles(ctx);
    tidalQuarterSteps(VILLAGE_SURFACES, layer => layer.draw(ctx))[0]();
    // Read the actual bottom of each deck column before the overlay merges.
    const decks = ctx.getImageData(1600, 900, 430, 170);
    r._drawLandmarkBridgeSpans(ctx);
    r._runTerrainBakePasses(ctx, 'finish');
    assert.deepEqual(pixel(-160, 700), [25, 67, 87, 255], '0.42 multiply on river water');
    assert.deepEqual(pixel(-190, 730), [45, 95, 49, 255], '0.42 multiply on bank grass');
    const { coastField, cycleOffset } = r._coastBake.waterFields;
    const wet = i => role[i] >= 2 && role[i] < 3 + COAST_WATER_STOPS.length;
    for (const [name, left, right] of [['gallery', 48, 167], ['causeway', 220, 425]]) {
        let contacts = 0;
        for (let x = left; x < right; x++) {
            let y = decks.height - 1;
            while (y >= 0 && !decks.data[(y * decks.width + x) * 4 + 3]) y--;
            if (y < 0) continue;
            const foot = 700 + y + 1;
            if (!wet(at(x, foot - 1)) || !wet(at(x, foot))) continue;
            const dx = x - coast.x, dy = foot - coast.y;
            const cell = (dy >> 1) * coast.cols + (dx >> 1);
            const lane = (dx & 1) + 2 * (dy & 1);
            assert.ok(coastField[cell * 2 + 1] & COAST_FIELD_FLAGS.cliffSurf, name);
            assert.equal(Math.floor((cycleOffset[cell] - 32) / 3 ** lane) % 3, 1, name + ' at ' + x);
            contacts++;
        }
        assert.ok(contacts > 100, name);
    }
}, { exactFill: true }));

test('winter caps the tidal decks, quarry road and limestone shelves without freezing their pools', () => {
    const snow = new Set(ramp('snow'));
    for (const steps of [tidalQuarterSteps, quarryCoastSteps]) {
        const layers = [];
        for (const step of steps(VILLAGE_SURFACES, layer => layers.push(layer), 4)) step();
        for (const layer of layers) assert.ok(layer.pixels.some(v => snow.has(v)));
    }
    const pools = [];
    let caps = 0;
    const whites = new Set(ART_RAMPS.snow.map(hex => parseInt(hex.slice(1), 16)));
    for (const bucket of [0, 4]) {
        const water = [];
        paintTideSteps(() => 900, (x, y, [r, g, b]) => {
            if (whites.has(r << 16 | g << 8 | b)) caps++;
        }, (...args) => water.push(args), bucket);
        if (!bucket) assert.equal(caps, 0);
        pools.push(water);
    }
    assert.ok(caps > 500);
    assert.deepEqual(pools[1], pools[0]);
});

test('causeway, shadows and props use integer palette runs and solid ground', () => {
    const colors = new Set(Object.values(ART_RAMPS).flat());
    let runs = 0;
    const ctx = { save() {}, restore() {}, globalAlpha: 1, fillRect(...args) {
        assert.ok(args.every(Number.isInteger));
        assert.ok(colors.has(this.fillStyle));
        runs++;
    } };
    for (const axis of ['NS', 'EW']) terrainSceneBuild._drawHarborCausewayTile(ctx, 0.4, 0.3, axis, 0.5);
    terrainSceneBuild._drawPropContactShadow(ctx, 22.5, 31.2, 'prop.test', 2, 3);
    assert.ok(runs > 100);
    assert.ok(terrainSceneBuild._propVisibleOnScreen.call({
        buildingRenderer: { getApertureModel: () => ({ buildingType: 'archive' }) },
    }, { cutawayOwner: 'archive' }, null));
    const crates = SCENIC_POINT_PROPS.find(p => p.id === 'prop.scrollCrates');
    for (const dx of [-0.25, 0.25]) for (const dy of [-0.25, 0.25]) {
        assert.equal(supportHeight(crates.tileX + dx, crates.tileY + dy), 48);
    }
    const shore = getCoastField(new SceneryEngine({ world: null, terrainSeed: [], tileNoise: () => 0.5 }));
    const reeds = DISTRICT_PROPS.find(p => p.id === 'veg.cattailClump' && p.district === 'lagoon' && p.tileX > 14);
    assert.ok(shore.signedDistance(reeds.tileX, reeds.tileY) < -0.3);
});
