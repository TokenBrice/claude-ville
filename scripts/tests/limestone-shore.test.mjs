import assert from 'node:assert/strict';
import test from 'node:test';
import { withPixelDocument } from './support/canvas-pixel-fixture.mjs';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import {
    captureCoastArtifact, COAST_FIELD_FLAGS, COAST_WATER_STOPS, registerCoastBake, validCoastArtifact,
} from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import { paintSeaArch } from '../../claudeville/src/presentation/character-mode/LimestoneShore.js';
import { drawOffshoreScenery, offshoreSceneryReflectionSources, SEA_ARCH_ID } from '../../claudeville/src/presentation/character-mode/OffshoreScenery.js';
import { buildGpuWorldRecords } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';
import { validTerrainSubstrate } from '../../claudeville/src/presentation/character-mode/TerrainArtifactStore.js';

test('the sea arch is a single shared world cutout, with real open water through the vault', () => withPixelDocument(doc => {
    const renderer = { assets: {}, camera: { zoom: 1 }, _getTerrainCache: () => null };
    const records = () => buildGpuWorldRecords(renderer, { drawables: [] }).filter(r => r.id === 'ground:offshore:' + SEA_ARCH_ID);
    const [arch] = records();
    assert.equal(records().length, 1);
    assert.equal(records()[0].source, arch.source);
    assert.equal(arch.writesDepth, false);
    assert.ok(arch.width * arch.height * 4 < 108000);
    assert.ok(arch.x + arch.width < -500 && arch.y + arch.height < 150, 'northwest, beyond the shipping lanes');
    assert.equal(offshoreSceneryReflectionSources(renderer)[0].source, arch.source);

    const canvas = doc.createElement('canvas');
    canvas.width = arch.width;
    canvas.height = arch.height;
    const ctx = canvas.getContext('2d');
    ctx.translate(-arch.x, -arch.y);
    assert.equal(drawOffshoreScenery(ctx, renderer), 1);
    const pixels = ctx.getImageData(0, 0, arch.width, arch.height).data;
    const palette = new Set(Object.values(ART_RAMPS).flat().map(hex => parseInt(hex.slice(1), 16)));
    const repeat = new Uint8ClampedArray(pixels.length);
    paintSeaArch((x, y, color) => {
        assert.ok(x >= 0 && x < arch.width && y >= 0 && y < arch.height);
        repeat.set([...color, 255], 4 * (y * arch.width + x));
    });
    assert.deepEqual(pixels, repeat);
    let solid = 0;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i + 3]) {
        assert.equal(pixels[i + 3], 255);
        assert.ok(palette.has(pixels[i] << 16 | pixels[i + 1] << 8 | pixels[i + 2]));
        solid++;
    }
    assert.ok(solid > 8000 && solid < 15000);
    const opaque = (x, y) => pixels[4 * (y * arch.width + x) + 3] === 255;
    assert.ok(opaque(85, 12) && opaque(126, 62), 'pine crown and the stone span');
    for (let y = 85; y < arch.height; y++) for (let x = 118; x < 138; x++) assert.ok(!opaque(x, y));
    ctx.translate(2000, 0);
    assert.equal(drawOffshoreScenery(ctx, renderer), 0, 'culled off camera');
}));

test('the coast bake carries beach contours, inset pools, surf and offshore contacts into the water fields', () => withPixelDocument(() => {
    const passes = [];
    const renderer = {
        assets: {}, world: { buildings: new Map() }, substrateRevision: 1, waterTiles: new Set(), waterMeta: new Map(),
        registerTerrainBakePass(pass) { passes.push(pass); return () => {}; },
    };
    registerCoastBake(renderer);
    let image;
    const ctx = {
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        getImageData: (x, y, w, h) => image || { data: new Uint8ClampedArray(w * h * 4) },
        putImageData(value) { image = value; },
    };
    passes[0].draw(ctx, renderer);
    const sd = renderer.coastField.signedDistance;
    assert.ok(sd(-1, 3) < -0.6 && sd(-1.5, 6) > 0 && sd(-1, 10) < -0.6);
    assert.ok(sd(4, -1) < -0.6 && sd(9, -1) > 0 && sd(14, -1) < -0.6);
    assert.ok(sd(-5.75, 14.25) > 4, 'deep water at the arch');
    const bake = renderer._coastBake;
    const coast = bake.coast;
    const at = (x, y) => (y - coast.y) * coast.cols * 2 + x - coast.x;
    const cell = (x, y) => ((y - coast.y) >> 1) * coast.cols + ((x - coast.x) >> 1);
    passes[1].draw(ctx, renderer);
    assert.ok(validTerrainSubstrate({ substrateRevision: 1 }, { bake }));
    const snapshot = captureCoastArtifact(renderer);
    assert.ok(validCoastArtifact(snapshot));
    delete snapshot.field.shoreRevision;
    assert.equal(validCoastArtifact(snapshot), false, 'old cached beaches must rebake');
    const flags = (x, y) => bake.waterFields.coastField[2 * cell(x, y) + 1];
    for (const [x, y] of [[-593, 1013], [-544, 1045], [-319, 1153]]) {
        const offset = at(x, y) * 4;
        assert.deepEqual([...image.data.subarray(offset, offset + 3)], COAST_WATER_STOPS[2]);
        assert.ok(flags(x, y) & COAST_FIELD_FLAGS.water);
        assert.ok(flags(x, y) & COAST_FIELD_FLAGS.sea);
        assert.equal(flags(x, y) & COAST_FIELD_FLAGS.cliffSurf, 0);
        assert.equal(flags(x, y + 13) & COAST_FIELD_FLAGS.water, 0, 'solid limestone rim');
        const foot = coast.cliffFoot.get(x);
        assert.ok(foot > y + 13 && (flags(x, foot) & COAST_FIELD_FLAGS.cliffSurf));
    }
    const contacts = new DataView(bake.contacts.buffer, bake.contacts.byteOffset, bake.contacts.length);
    let count = 0;
    for (let i = 0; i < contacts.byteLength; i += 8) {
        const index = contacts.getUint32(i, true);
        const x = coast.x + index % (2 * coast.cols);
        const y = coast.y + Math.floor(index / (2 * coast.cols));
        if (x < -756 || x >= -524 || y > 164) continue;
        assert.ok(y >= 120 && (x < -638 || x >= -618), 'no contact floating in the vault');
        count++;
    }
    assert.ok(count > 1000 && count <= 232 * 28, 'short grounded reflection');
}));
