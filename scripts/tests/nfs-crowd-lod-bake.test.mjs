import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import palettes from '../../claudeville/assets/sprites/characters/roster-palettes.json' with { type: 'json' };
import {
    clearLayerCaches, finishAgentLayerFrame, layerCacheStats, modelLayerSheet, preferAgentModelCells,
} from '../../claudeville/src/presentation/character-mode/AgentLayerRecords.js';
import { resampleCleanEdge } from '../../claudeville/src/presentation/character-mode/CleanEdge.js';
import { bakeWeaponFrame } from '../../claudeville/src/presentation/character-mode/WeaponFrames.js';
import { packGeometryPixels } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';

const roster = Object.keys(palettes.models);
const pose = { sx: 184, sy: 552, sw: 92, sh: 92 };

function installCanvas(t) {
    const { document, ImageData } = globalThis;
    clearLayerCaches();
    t.after(() => {
        clearLayerCaches();
        Object.assign(globalThis, { document, ImageData });
    });
    globalThis.ImageData = class {
        constructor(data, width, height) { Object.assign(this, { data, width, height }); }
    };
    const blank = (w, h) => new globalThis.ImageData(new Uint8ClampedArray(w * h * 4), w, h);
    globalThis.document = { createElement() {
        const canvas = {};
        const ctx = {
            canvas, createImageData: blank,
            drawImage(_source, x, y, w, h) {
                const image = blank(w, h);
                // One solid block in the requested pose, also when slicing a single tile.
                const start = w === 92 ? (20 * w + 10) * 4 : ((pose.sy - y + 20) * w + pose.sx - x + 10) * 4;
                for (const i of [start, start + 4, start + 4 * w, start + 4 * w + 4]) {
                    image.data.set([175, 90, 25, 255], i);
                }
                canvas.image = image;
            },
            getImageData() { return canvas.image; },
            putImageData(image) { canvas.image = image; },
        };
        canvas.getContext = () => ctx;
        return canvas;
    } };
}

function scene(t) {
    installCanvas(t);
    const sources = new Map(roster.map(id => [id, { width: 736, height: 920 }]));
    const assets = { get: id => sources.get(id) };
    const counts = { sheets: 0, tiles: 0 };
    function pack(material, occluder, pixels, indexed) {
        if (pixels === 736 * 920) counts.sheets++;
        else counts.tiles++;
        return packGeometryPixels(material, occluder, pixels, indexed);
    }
    const draw = (model, lod = true, cell = pose) => modelLayerSheet(assets, model, null, null, null, pack, cell, lod);
    return { counts, draw };
}

test('cold crowd bakes one LOD sheet per frame and keeps the whole roster hot', t => {
    const { draw, counts } = scene(t);
    assert.ok(roster.length >= 30);
    const agents = Array.from({ length: 96 }, (_, i) => roster[i % roster.length]);
    const times = [];
    const resident = new Map();
    for (let frame = 0; frame <= roster.length; frame++) {
        const start = performance.now();
        const layers = agents.map(id => draw(id));
        times.push(performance.now() - start);
        if (!frame) t.diagnostic(`cold frame: sheets ${counts.sheets}, tiles ${counts.tiles}, ${times[0].toFixed(2)} ms`);
        assert.equal(counts.sheets, Math.min(frame + 1, roster.length));
        for (const [i, layer] of layers.entries()) {
            const id = agents[i];
            if (resident.has(id)) assert.ok(layer === resident.get(id));
            if (layer.source.width === 368) resident.set(id, layer);
            else {
                assert.equal(layer.source.width, 46);
                assert.deepEqual([layer.x, layer.y], [pose.sx, pose.sy]);
            }
        }
        assert.equal(resident.size, counts.sheets);
        assert.ok(layerCacheStats().layerCacheBytes <= 80 * 1024 * 1024);
        finishAgentLayerFrame();
    }
    assert.equal(counts.tiles, roster.length - 1);
    t.diagnostic(`${resident.size} sheets, slowest frame ${Math.max(...times).toFixed(2)} ms, warm frame ${times.at(-1).toFixed(2)} ms`);
});

test('80 full-size walkers keep their stride cached before 96 agents switch to LOD', t => {
    const { draw, counts } = scene(t);
    const agents = Array.from({ length: 96 }, (_, i) => roster[i % roster.length]);
    for (let step = 0; step < 12; step++) {
        const cell = { ...pose, sy: (step % 6) * 92 };
        const before = counts.tiles;
        for (let i = 0; i < 80; i++) draw(agents[i], false, cell);
        if (step >= 6) assert.equal(counts.tiles, before);
        assert.ok(layerCacheStats().modelBaseBytes <= 72 * 1024 * 1024);
        finishAgentLayerFrame();
    }
    const baseSheets = counts.sheets;
    for (let frame = 1; frame <= roster.length; frame++) {
        const layers = agents.map(id => draw(id));
        assert.equal(counts.sheets, baseSheets + frame);
        if (frame === roster.length) assert.ok(layers.every(layer => layer.source.width === 368));
        assert.ok(layerCacheStats().layerCacheBytes <= 80 * 1024 * 1024);
        finishAgentLayerFrame();
    }
});

test('a deferred tile matches the promoted sheet, and standalone requests can bake synchronously', t => {
    const { draw } = scene(t);
    draw(roster[0]);
    const tile = draw(roster[1]);
    assert.equal(tile.source.width, 46);
    const sheet = draw(roster[1], true, null);
    assert.equal(sheet.source.width, 368);
    assert.ok(draw(roster[1]) === sheet);
    for (const channel of ['source', 'geometry']) {
        const actual = tile[channel].image.data;
        const expected = sheet[channel].image.data;
        for (let y = 0; y < 46; y++) {
            const from = ((pose.sy / 2 + y) * 368 + pose.sx / 2) * 4;
            assert.deepEqual(actual.subarray(y * 184, (y + 1) * 184), expected.subarray(from, from + 184));
        }
        assert.ok(actual.some(Boolean));
    }
});

test('global sheet pressure only diverts cold or explicitly evicted models to tiles', t => {
    const { draw } = scene(t);
    const base = draw(roster[0], false);
    const lod = draw(roster[1]);
    finishAgentLayerFrame();
    preferAgentModelCells('agent-model:agent.other|base', { pressure: true });
    assert.ok(layerCacheStats().sheetPressureActive);
    assert.ok(draw(roster[0], false) === base);
    assert.ok(draw(roster[1]) === lod);
    assert.equal(draw(roster[2]).source.width, 46);
    assert.equal(draw(roster[2], false).source.width, 92);
    preferAgentModelCells('material:agent-model:' + base.key, { pressure: true });
    assert.equal(draw(roster[0], false).source.width, 92);
});

test('cleanEdge and weapon poses retain the original RGBA bytes', t => {
    installCanvas(t);
    const width = 23, height = 31;
    const data = new Uint8ClampedArray(width * height * 4);
    const colors = [[0, 0, 0, 0], [123, 97, 0, 0], [244, 111, 82, 255], [8, 20, 30, 255],
        [0, 0, 0, 255], [65, 100, 130, 127], [222, 216, 110, 128]];
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const index = (Math.floor(x / 3) + Math.floor(y / 2) + (x * y % 5 === 0 ? 2 : 0)) % colors.length;
        data.set(colors[index], (y * width + x) * 4);
    }
    const src = { data, width, height, originX: 9, originY: 19 };
    const digest = createHash('sha256');
    const out = new Uint8ClampedArray(64 * 80 * 4).fill(13);
    digest.update(resampleCleanEdge(src, 64, 80, (x, y) => [x * 0.5 - 5, y * 0.5 - 4], out));
    const start = performance.now();
    for (const angle of [0, -0.18, 0.77, 2.5]) for (const flipX of [true, false]) {
        const { canvas } = bakeWeaponFrame(src, { angle, scale: 1.25, flipX });
        digest.update(canvas.image.data);
    }
    t.diagnostic(`eight weapon frames: ${(performance.now() - start).toFixed(2)} ms`);
    // Frozen from the pre-optimization cleanEdge sampler.
    assert.equal(digest.digest('hex'), '0394da112dbc6c49fab2f1143acd69d9708f635231bbac2a2bac260388604ead');
});
