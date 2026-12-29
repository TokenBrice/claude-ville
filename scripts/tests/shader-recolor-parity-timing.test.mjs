import test from 'node:test';
import assert from 'node:assert/strict';
import { collectSpriteEntries, loadSpriteManifest } from '../sprites/manifest-utils.mjs';
import { CANVAS_CELL_CACHE, canvasPoseCell, modelLayerSheet, finishAgentLayerFrame,
    clearLayerCaches, headLayer, paletteIdentity } from '../../claudeville/src/presentation/character-mode/AgentLayerRecords.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { packGeometryPixels } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';

const roster = collectSpriteEntries(loadSpriteManifest()).filter(e => e.id.startsWith('agent.') && e.materialSidecar);
const trims = ['#e85d75', '#48b89f', '#d9a441', null];

test('hard cache ceilings hold across five hot frames at 100 agents', t => {
    clearLayerCaches();
    const prev = globalThis.document, prevImageData = globalThis.ImageData;
    t.after(() => { globalThis.document = prev; globalThis.ImageData = prevImageData; clearLayerCaches(); });
    globalThis.ImageData = class { constructor(data, width, height) { Object.assign(this, { data, width, height }); } };
    function canvas() {
        const result = { width: 0, height: 0 };
        const blank = (w,h) => new ImageData(new Uint8ClampedArray(w*h*4),w,h);
        const ctx = { canvas: result, drawImage() {}, save() {}, restore() {}, translate() {}, clearRect() {},
            getImageData: (_x,_y,w,h) => blank(w,h), putImageData(image) { result.pixels = image.data; },
            createImageData: blank,
        };
        result.getContext = () => ctx;
        return result;
    }
    globalThis.document = { createElement: canvas };
    const compositor = { accessoryImage: key => ({ key, image: { width: 48 }, height: 47, anchor: [24, 18] }) };
    const hat = key => headLayer(compositor, 'agent.gemini.neon.c', key, null, 'idle', 0, 0).source;
    const first = hat('first');
    for (let i = 1; i < 192; i++) hat('hat-' + i);
    assert.equal(hat('first'), first, 'all 192 regular hat stamps survive a crowd frame');
    clearLayerCaches();
    const sources = new Map(roster.map(({id}) => [id,{width:736,height:920}]));
    const assets = { get: id => sources.get(id) };
    const agents = Array.from({length:100}, (_, i) => paletteIdentity(roster[i%roster.length].id, i%12, trims[i%3]));
    const cell = { sx: 0, sy: 0, sw: 92, sh: 92 };
    const sample = identity => canvasPoseCell(assets, identity, assets.get(identity.model), cell);
    for (let row = 0; row < 7; row++) {
        cell.sy = row*92;
        for (const identity of agents) sample(identity);
    }
    const model = identity => modelLayerSheet(assets, identity.model, null, null, null, packGeometryPixels, cell);
    for (const identity of agents) model(identity);
    const times = [];
    for (let frame = 0; frame < 5; frame++) {
        finishAgentLayerFrame();
        const start = performance.now();
        for (const identity of agents) { sample(identity); model(identity); }
        times.push(performance.now()-start);
        const stats = AgentSprite.sharedCacheStats();
        assert.ok(stats.canvasCells <= 512 && stats.canvasCellBytes <= 16.5*1024*1024);
        assert.ok(stats.modelBaseBytes <= 72*1024*1024);
        assert.equal(stats.gpuEquippedMaxComposeMs,0);
    }
    const stats = AgentSprite.sharedCacheStats();
    assert.ok(CANVAS_CELL_CACHE.entries.size >= 500 && stats.modelBaseBytes > 50*1024*1024);
    if (process.env.CI || process.env.CLAUDEVILLE_STRICT_TIMING) assert.ok(Math.max(...times) < 16);
    t.diagnostic(`100 warm agents, max ${Math.max(...times).toFixed(3)} ms; ${stats.canvasCells} cells, ${stats.canvasCellBytes} bytes; model cache ${stats.modelBaseBytes} bytes`);

    clearLayerCaches();
    const strips = roster.map(({id}) => ({ image: assets.get(id), meta: { groups: { run: { rows: [1,6] } } } }));
    let cells = 0;
    for (let i = 0; i < agents.length; i++) {
        const modelIndex = i % roster.length;
        const strip = modelIndex < 11 ? null : strips[modelIndex];
        const pose = { ...cell, sx: (i%8)*92, sy: (1+i%6)*92 };
        const result = modelLayerSheet(assets, agents[i].model, strip, strip && 'run', null, packGeometryPixels, pose);
        if (result.source.width === 92) cells++;
        assert.ok(AgentSprite.sharedCacheStats().layerCacheBytes <= 83_886_080);
    }
    assert.ok(cells > 0, 'a mixed crowd falls back to active cells');
    t.diagnostic(`100 mixed poses, 11 base models and 29 six-row groups: ${AgentSprite.sharedCacheStats().layerCacheBytes} bytes`);
});
