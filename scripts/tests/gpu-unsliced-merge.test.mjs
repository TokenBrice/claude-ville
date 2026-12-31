import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { promisify } from 'node:util';
import { PNG } from 'pngjs';

import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { BuildingSprite } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import { buildGpuWorldRecords } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';
import {
    GPU_RECORD_FLAGS, batchSplitSnapshot, buildStableGpuBatches, createBatchSplitStats, normalizeGpuRecord,
} from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { createRecordStaging, stageGpuRecords } from '../../claudeville/src/presentation/character-mode/gpu/GpuRecordLayout.js';
import { captureRecordWords } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererShared.js';
import { GpuWorldRenderer } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';
import { GpuWorldRendererWebGPU } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';
import { renderWorldFrame } from '../../claudeville/src/presentation/character-mode/WorldFrameRenderer.js';
import { frameFixture, installFrameCanvas } from './support/world-frame.mjs';

const run = promisify(execFile);
const sprites = new URL('../../claudeville/assets/sprites/buildings/', import.meta.url);
const anchors = { 'building.forge': [128, 169], 'building.watchtower': [144, 240], 'building.tavern': [158, 218] };

// The shipped base and height page of a landmark, sliced by the real renderer.
function village(...types) {
    const art = new Map(types.map(type => {
        const id = `building.${type}`;
        const read = name => PNG.sync.read(readFileSync(new URL(`${id}/${name}`, sprites)));
        return [id, { base: read('base.png'), page: read('base.surface.png') }];
    }));
    const assets = {
        get: id => art.get(id)?.base || null,
        getEntry: id => (art.has(id) ? { id } : null),
        getDims: id => (art.has(id) ? { w: art.get(id).base.width, h: art.get(id).base.height } : null),
        getAnchor: id => anchors[id] || null,
        getSurface: id => art.get(id)?.page || null,
        getMask: id => {
            const base = art.get(id)?.base;
            return base ? Uint8Array.from({ length: base.width * base.height }, (_, i) => +(base.data[i * 4 + 3] > 0)) : null;
        },
    };
    const buildings = Object.create(BuildingSprite.prototype);
    buildings.buildings = types.map(type => new Building(BUILDING_DEFS.find(def => def.type === type)));
    buildings.assets = assets;
    buildings._drawablesCache = null;
    return { assets, drawables: buildings.enumerateDrawables().filter(d => d.kind === 'building-column') };
}

const solid = (width, height) => ({ width, height, data: new Uint8Array(width * height * 4).fill(255) });

function agentAt(id, x, y, sortY = y) {
    return { kind: 'agent', sortY, payload: { agent: { id }, x, y, getGpuWorldRecords: () => [{
        id: `agent:${id}`, textureKey: `agent:${id}`, source: solid(24, 40), textureRevision: 1,
        x: x - 12, y: y - 40, width: 24, height: 40, sx: 0, sy: 0, sw: 24, sh: 40, depthSortY: sortY, writesDepth: true,
    }] } };
}

function propAt(id, x, y) {
    const cached = { canvas: solid(20, 30), x: x - 10, y: y - 30 };
    return { kind: 'prop', sortY: y, sprite: { id, x, y, _getCachedCanvas: () => cached } };
}

const buildingRecords = records => records.filter(record => /^building\./.test(record.id));

test('F-P2: a latched frame draws one record per building layer; every other frame keeps the 16 px columns', () => {
    const { assets, drawables } = village('forge');
    const patch = tag => ({ canvas: solid(64, 40), channels: null, left: 40, top: 60, x: 40, y: 60, w: 64, h: 40, key: tag });
    const buildingRenderer = { glassPatchFor: () => patch('glass') };
    const build = (frontierEnabled, surfaceDepthReady, extra = {}) => {
        const renderer = { assets: { ...assets, ...extra }, buildingRenderer, gpuWorld: { frontierEnabled } };
        return { renderer, records: buildingRecords(buildGpuWorldRecords(renderer, { drawables, surfaceDepthReady })) };
    };
    const whole = build(true, true);
    assert.deepEqual(whole.records.map(r => r.id), ['building.forge:building', 'building.forge:building:glass']);
    assert.equal(whole.renderer._gpuUnslicedBuildings, true);
    const [base] = whole.records;
    assert.deepEqual([base.sx, base.sw, base.width, base.height], [0, 256, 256, 232]);
    assert.equal(base.depthSortY, Math.min(...drawables.map(d => d.sortY)), 'the first sorted column places it');
    assert.deepEqual(base.surfaceOffset, [0, 0]);

    const modes = {
        'WebGL2 and Canvas (no Frontier)': build(false, true),
        'WebGPU without surfaceDepth': build(true, false),
        'a building without a height page': build(true, true, { getSurface: () => null }),
    };
    for (const [name, { renderer, records }] of Object.entries(modes)) {
        const columns = records.filter(r => /:column:\d+$/.test(r.id));
        assert.equal(columns.length, drawables.length, name);
        assert.ok(columns.every(r => r.sw <= 16), name);
        assert.equal(renderer._gpuUnslicedBuildings, false, name);
    }
    // The latch is per frame: the same renderer goes back to columns.
    assert.equal(buildingRecords(buildGpuWorldRecords(whole.renderer, { drawables })).some(r => r.id === 'building.forge:building'), false);
    assert.equal(whole.renderer._gpuUnslicedBuildings, false);
    assert.ok(drawables.every(d => d.column.sw <= 16), 'the drawables themselves stay sliced');
});

test('F-P2: parts keep each column\'s foot, grouped part by part', () => {
    const { assets, drawables } = village('forge');
    const names = ['bellows', 'sheave'];
    const image = solid(48, 32);
    const buildingRenderer = {
        partDrawsFor(entry, building, wx, wy, pass, horizon, out, column) {
            out.length = 0;
            names.forEach((name, i) => {
                const left = 40 + i * 60;
                const start = column ? Math.max(0, column.sx - left) : 0;
                const end = column ? Math.min(48, column.sx + column.sw - left) : 48;
                if (end > start) out.push({ name, image, textureKey: `part:${name}`, localLeft: left, frameW: 48,
                    sx: start, sy: 0, sw: end - start, sh: 32, x: Math.round(wx - 128) + left + start, y: 300 });
            });
            return out;
        },
    };
    const layered = drawables.map(d => ({ ...d, entry: { ...d.entry, layers: {} } }));
    const parts = surfaceDepthReady => buildingRecords(buildGpuWorldRecords(
        { assets, buildingRenderer, gpuWorld: { frontierEnabled: true } }, { drawables: layered, surfaceDepthReady },
    )).filter(r => r.id.includes(':part:'));
    const pick = r => [r.id, r.sx, r.sw, r.x, r.y, r.footY];
    const whole = parts(true);
    const sliced = parts(false);
    assert.ok(whole.length > names.length * 2);
    const byId = (a, b) => a.id.localeCompare(b.id);
    assert.deepEqual([...whole].sort(byId).map(pick), [...sliced].sort(byId)
        .map(r => pick({ ...r, footY: r.footY ?? r.depthSortY })), 'the same slices on the same feet');
    const order = whole.map(r => r.id.split(':').at(-1));
    assert.deepEqual(order, [...order].sort(), 'each part is one run');
});

// Reference for `surfaceFragment` (wgsl/scene.js): D = 2(y + h) + h/2 + (rank + 1)/128.
// `draws` pairs each batch with its depth state, null for painter order alone.
// A pixel holds every layer still showing: a depth writer replaces the stack,
// any other record lands on top. Registered records test `less`, the rest
// `less-equal`; both keep the larger D.
function rasterize(draws) {
    const depth = new Map();
    const layers = new Map();
    for (const { batch, test: state } of draws) for (const record of batch.records) {
        const { data, width: stride } = record.source;
        const registered = Boolean(record.flags & GPU_RECORD_FLAGS.surfacePage);
        for (let row = 0; row < record.height; row++) {
            for (let col = 0; col < record.width; col++) {
                const tx = record.sx + col;
                const ty = record.sy + row;
                if (data[(ty * stride + tx) * 4 + 3] < 128) continue;
                const y = record.y + row + 0.5;
                let h = record.supportH + (record.footY > -0.5 ? Math.max(0, record.footY - y) : 0);
                if (registered) {
                    const { data: page, width } = record.surfaceSource;
                    const at = ((ty + record.surfaceOffset[1]) * width + tx + record.surfaceOffset[0]) * 4;
                    if (page[at + 3] & 128) h = record.supportH + (page[at] | (page[at + 1] << 8)) / 16;
                }
                const D = 2 * (y + h) + h / 2 + (Math.min(record.sublayerRank || 0, 7) + 1) / 128;
                const key = `${record.x + col},${record.y + row}`;
                const last = depth.get(key) ?? -Infinity;
                if (state && state.depthCompare !== 'always' && (state.depthCompare === 'less' ? D <= last : D < last)) continue;
                if (state?.depthWriteEnabled) depth.set(key, D);
                const layer = { record, D, texel: registered ? `@${tx},${ty}` : '' };
                if (record.writesDepth === false) layers.set(key, [...(layers.get(key) || []), layer]);
                else layers.set(key, [layer]);
            }
        }
    }
    return layers;
}

// The scene pass's depth state for each batch.
const sceneDraws = batches => batches.map(batch => ({ batch, test: {
    depthCompare: batch.writesDepth && batch.records[0].flags & GPU_RECORD_FLAGS.surfacePage ? 'less' : 'less-equal',
    depthWriteEnabled: batch.writesDepth === true,
} }));
const layerName = ({ record, texel }) => record.id.replace(/:column:\d+|:building/, '') + texel;
const sceneOwners = batches => new Map([...rasterize(sceneDraws(batches))].map(([key, stack]) => [key, stack.map(layerName).join('|')]));

test('F-P2 depth oracle: whole and sliced buildings hide the same pixels of agents and props', () => {
    for (const type of ['forge', 'watchtower', 'tavern']) {
        const { assets, drawables } = village(type);
        const mid = drawables[Math.floor(drawables.length / 2)];
        const left = Math.round(mid.wx - anchors[`building.${type}`][0]);
        const width = assets.getDims(`building.${type}`).w;
        const feet = drawables.map(d => d.sortY);
        const back = Math.min(...feet);
        const front = Math.max(...feet);
        const extras = [];
        // A ring of bodies and props from behind the walls to the yard in front.
        [back - 70, back - 30, back - 4, (back + front) / 2, front + 6, front + 40].forEach((y, row) => {
            for (let i = 0; i < 4; i++) {
                const x = left + Math.round(width * (i + 0.5) / 4) + row * 5;
                extras.push(i % 2 ? propAt(`prop.crate${row}-${i}`, x, Math.round(y)) : agentAt(`a${row}-${i}`, x, Math.round(y)));
            }
        });
        const all = [...drawables, ...extras].sort((a, b) => a.sortY - b.sortY);
        const frame = (surfaceDepthReady, merge) => {
            const records = buildGpuWorldRecords({ assets, gpuWorld: { frontierEnabled: true } }, { drawables: all, surfaceDepthReady })
                .filter(r => /^(building|agent|prop)/.test(r.id) && r.writesDepth !== false);
            return { records, owner: sceneOwners(buildStableGpuBatches(records, [], [], null, false, null, merge)) };
        };
        const sliced = frame(false, false);
        const visible = id => [...sliced.owner.values()].filter(value => value.startsWith(id)).length;
        assert.ok(extras.some(d => d.kind === 'agent' && visible(`agent:${d.payload.agent.id}`) < 24 * 40), `${type} hides someone`);
        assert.ok(extras.some(d => d.kind === 'agent' && visible(`agent:${d.payload.agent.id}`) === 24 * 40), `${type} shows someone`);
        for (const merge of [false, true]) {
            const whole = frame(true, merge);
            assert.equal(buildingRecords(whole.records).length, 1);
            const wrong = [...new Set([...sliced.owner.keys(), ...whole.owner.keys()])]
                .filter(key => sliced.owner.get(key) !== whole.owner.get(key));
            assert.deepEqual(wrong.slice(0, 5).map(key => [key, sliced.owner.get(key), whole.owner.get(key)]), [], `${type} merge=${merge}`);
        }
    }
});

// A crowd that stands among a building's columns: behind some, before others.
function amongColumns(type) {
    const { assets, drawables } = village(type);
    const left = Math.round(drawables[0].wx - anchors[`building.${type}`][0]);
    const width = assets.getDims(`building.${type}`).w;
    const feet = drawables.map(d => d.sortY);
    const back = Math.min(...feet);
    const front = Math.max(...feet);
    const at = share => Math.round(back + (front - back) * share);
    return { assets, drawables, at, x: share => left + Math.round(width * share) };
}

test('F-P2 depth oracle: overlay layers stay on their building, and a translucent record between its columns shows only in front', () => {
    for (const type of ['forge', 'watchtower', 'tavern']) {
        const { assets, drawables, at, x } = amongColumns(type);
        // Glass and roof patches cover only the landmark's own texels.
        const base = assets.get(`building.${type}`);
        const patch = (key, left, top) => {
            const canvas = solid(48, 24);
            for (let i = 0; i < 48 * 24; i++) canvas.data[i * 4 + 3] = base.data[((top + (i / 48 | 0)) * base.width + left + i % 48) * 4 + 3];
            return { canvas, channels: null, left, top, x: left, y: top, w: 48, h: 24, key };
        };
        const middle = base.width / 2 - 24;
        const buildingRenderer = { glassPatchFor: () => patch('glass', middle, 110), roofPatchFor: () => patch('snow', middle + 10, 80) };
        const veil = { kind: 'veil', sortY: at(0.5), buildGpuRecord: () => ({
            id: 'veil', textureKey: 'veil', source: solid(200, 60), textureRevision: 1, alpha: 0.4, writesDepth: false,
            x: x(0.1), y: at(0.5) - 60, width: 200, height: 60, sx: 0, sy: 0, sw: 200, sh: 60, footY: at(0.5), depthSortY: at(0.5),
        }) };
        const body = agentAt('mid', x(0.4), at(0.4));
        const all = [...drawables, veil, body].sort((a, b) => a.sortY - b.sortY);
        const place = all.indexOf(veil);
        assert.ok(all.slice(0, place).some(d => drawables.includes(d)) && all.slice(place).some(d => drawables.includes(d)), 'between columns');
        const frame = (surfaceDepthReady, merge) => {
            const records = buildGpuWorldRecords({ assets, buildingRenderer, gpuWorld: { frontierEnabled: true } }, { drawables: all, surfaceDepthReady })
                .filter(r => /^(building|agent|veil)/.test(r.id));
            return rasterize(sceneDraws(buildStableGpuBatches(records, [], [], null, false, null, merge)));
        };
        const solidNames = layers => new Map([...layers].flatMap(([key, stack]) => {
            const kept = stack.filter(layer => layer.record.id !== 'veil').map(layerName).join('|');
            return kept ? [[key, kept]] : [];
        }));
        const sliced = solidNames(frame(false, false));
        assert.ok([...sliced.values()].some(name => name.includes('glass')), 'the overlay layer is drawn');
        for (const merge of [false, true]) {
            const whole = frame(true, merge);
            assert.deepEqual(solidNames(whole), sliced, `${type} merge=${merge}: every solid and overlay texel`);
            let shown = 0;
            let hidden = 0;
            for (const [key, stack] of whole) {
                const [col, row] = key.split(',').map(Number);
                const record = { x: x(0.1), y: at(0.5) - 60 };
                if (col < record.x || col >= record.x + 200 || row < record.y || row >= record.y + 60) continue;
                const y = row + 0.5;
                const D = 2 * at(0.5) + (at(0.5) - y) / 2 + 1 / 128;
                const nearest = Math.max(-Infinity, ...stack.filter(layer => layer.record.writesDepth !== false).map(layer => layer.D));
                const visible = stack.some(layer => layer.record.id === 'veil');
                assert.equal(visible, D >= nearest, `${type} ${key}`);
                if (visible) shown++;
                else hidden++;
            }
            assert.ok(shown > 100 && hidden > 100, `${type}: ${shown} shown, ${hidden} hidden`);
        }
    }
});

// The real `_captureAttribution` on a device that records what it draws.
function attributionDraws(records, { surfaceDepth, marks = [] }) {
    const gpu = new GpuWorldRendererWebGPU(null, { enabled: false });
    const pipelines = [];
    const passes = [];
    let words;
    gpu.pipelines = { layouts: {} };
    gpu.width = gpu.height = 8;
    gpu._frontierMask = surfaceDepth ? 4 : 0;
    gpu._lastRenderInput = { records, marks };
    gpu._batchBuffer = {};
    gpu.device = {
        queue: { writeBuffer() {} }, createShaderModule: ({ code }) => ({ code }), createPipelineLayout: () => ({}),
        createBuffer({ size }) {
            const data = new ArrayBuffer(size);
            words = new Uint32Array(data);
            return { getMappedRange: () => data, unmap() {}, destroy() {} };
        },
        createRenderPipeline(descriptor) { pipelines.push(descriptor); return descriptor; },
    };
    for (const name of ['_uploadBatchTextures', '_ensureBatchSlots', '_writeBatchSlot', '_trimBatchGroups', '_surfaceGroup', '_batchBindGroup']) gpu[name] = () => ({});
    gpu._createTarget = (width, height, format) => ({ texture: { format }, view: { format } });
    gpu._markNormalized = [];
    const markBatches = marks.length ? buildStableGpuBatches(marks, [], gpu._markNormalized) : [];
    gpu._stageMarks = () => markBatches;
    const batches = gpu._buildSceneBatches(records);
    stageGpuRecords(batches, createRecordStaging(), { fullTail: true });
    if (markBatches.length) stageGpuRecords(markBatches, createRecordStaging(), { fullTail: true });
    for (const batch of [...batches, ...markBatches]) batch.albedoTexture = {};
    const previousUsage = globalThis.GPUBufferUsage;
    globalThis.GPUBufferUsage = { VERTEX: 32 };
    const draws = [];
    try {
        gpu._captureAttribution({ beginRenderPass(descriptor) {
            passes.push(descriptor);
            let pipeline;
            let base = 0;
            return { setBindGroup() {}, end() {}, setPipeline(next) { pipeline = next; }, setVertexBuffer(slot, buffer, offset) { base = offset / 4; },
                draw(vertices, count, first, instance) {
                    const batch = [...batches, ...markBatches][draws.length];
                    assert.equal(batch.records.length, count);
                    draws.push({ batch, pipeline, test: pipeline.depthStencil || null, words: words.slice(base + instance, base + instance + count) });
                } };
        } }, []);
    } finally {
        if (previousUsage) globalThis.GPUBufferUsage = previousUsage;
        else delete globalThis.GPUBufferUsage;
    }
    // Each pixel's record, by the word the pass writes for it.
    const owner = new Map();
    const wordOf = new Map(draws.flatMap(({ batch, words: run }) => batch.records.map((record, index) => [record, run[index]])));
    for (const [key, stack] of rasterize(draws)) owner.set(key, records[(wordOf.get(stack.at(-1).record) & 0xffff) - 1]?.id);
    return { owner, draws, passes, pipelines };
}

test('attribution of a whole building takes the scene\'s depth: no hidden body claims a wall pixel, live or frozen', () => {
    for (const type of ['forge', 'watchtower', 'tavern']) {
        const { assets, drawables, at, x } = amongColumns(type);
        const crowd = [0.02, 0.3, 0.5, 0.7].flatMap(row => Array.from({ length: 6 }, (_, i) => agentAt(`b${row}-${i}`, x((i + 0.5) / 6), at(row))));
        const all = [...drawables, ...crowd].sort((a, b) => a.sortY - b.sortY);
        const renderer = { assets, gpuWorld: { frontierEnabled: true } };
        const live = buildGpuWorldRecords(renderer, { drawables: all, surfaceDepthReady: true }).filter(r => /^(building|agent)/.test(r.id));
        assert.equal(renderer._gpuUnslicedBuildings, true);
        const truth = new Map([...rasterize(sceneDraws(buildStableGpuBatches(live)))].map(([key, stack]) => [key, stack.at(-1).record.id]));
        const wrong = owner => [...truth].filter(([key, id]) => owner.get(key) !== id).length;
        // `capture.mjs` replays shallow copies of the live records.
        for (const [name, records] of [['live', live], ['frozen', live.map(record => ({ ...record }))]]) {
            const { owner, draws, passes } = attributionDraws(records, { surfaceDepth: true });
            assert.equal(owner.size, truth.size);
            assert.equal(wrong(owner), 0, `${type} ${name}`);
            assert.equal(passes[0].depthStencilAttachment.view.format, 'depth32float');
            assert.equal(passes[0].depthStencilAttachment.depthClearValue, 1);
            for (const { pipeline, batch } of draws) {
                assert.equal(pipeline.fragment.entryPoint, 'captureSurfaceFs');
                assert.equal(pipeline.depthStencil.depthCompare, batch.records[0].flags & GPU_RECORD_FLAGS.surfacePage ? 'less' : 'less-equal');
                assert.equal(pipeline.depthStencil.depthWriteEnabled, true);
            }
        }
        assert.ok(wrong(attributionDraws(live, { surfaceDepth: false }).owner) > 500, `${type}: painter order alone gives walls to hidden bodies`);
    }
});

test('attribution keeps painter order without surface depth, and marks over everything with it', () => {
    const image = solid(8, 8);
    const at = (id, x, extra = {}) => ({ id, textureKey: id, source: image, textureRevision: 1, x, y: 0, width: 8, height: 8,
        sx: 0, sy: 0, sw: 8, sh: 8, writesDepth: true, ...extra });
    const records = [at('prop:front', 0, { depthSortY: 40 }), at('prop:back', 4, { depthSortY: 8 })];
    const marks = [at('mark:bell', 6, { writesDepth: false, screenSpace: true, footY: 0 })];
    const flat = attributionDraws(records, { surfaceDepth: false, marks });
    assert.equal(flat.passes[0].depthStencilAttachment, undefined);
    assert.deepEqual(flat.pipelines.map(p => [p.fragment.entryPoint, p.depthStencil]), [['captureFs', undefined], ['captureMarkFs', undefined]]);
    assert.deepEqual([flat.owner.get('5,3'), flat.owner.get('7,3')], ['prop:back', undefined], 'the later record, then the mark');
    const deep = attributionDraws(records, { surfaceDepth: true, marks });
    assert.deepEqual(deep.draws.at(-1).test, { format: 'depth32float', depthCompare: 'always', depthWriteEnabled: false });
    assert.deepEqual([deep.owner.get('5,3'), deep.owner.get('7,3')], ['prop:front', undefined], 'the nearer record, then the mark');
    assert.match(deep.pipelines[0].vertex.module.code, /fn captureSurfaceFs/);
});

test('the capture replay carries the whole-building guard', () => {
    const capture = readFileSync(new URL('../visual/capture.mjs', import.meta.url), 'utf8');
    const frozen = capture.slice(capture.indexOf('frozenFrame = {'), capture.indexOf('sceneCommands: ctx.sceneCommands'));
    assert.match(frozen, /unslicedBuildings: ctx\.unslicedBuildings === true,/);
});

test('building columns are grouped once per frame, whatever the number of whole buildings', () => {
    const { assets, drawables } = village('forge', 'watchtower', 'tavern');
    const layered = drawables.map(d => ({ ...d, entry: { ...d.entry, layers: {} } }));
    let reads = 0;
    const props = Array.from({ length: 200 }, (_, i) => {
        const prop = propAt(`prop.${i}`, i, 4000);
        return Object.defineProperty({ sortY: 4000, sprite: prop.sprite }, 'kind', { enumerable: true, get() { reads++; return 'prop'; } });
    });
    const image = solid(48, 32);
    const buildingRenderer = { partDrawsFor(entry, building, wx, wy, pass, horizon, out) {
        out.length = 0;
        out.push({ name: 'bellows', image, textureKey: `part:${building.type}`, localLeft: 40, frameW: 48, sx: 0, sy: 0, sw: 48, sh: 32, x: Math.round(wx), y: 300 });
        return out;
    } };
    const renderer = { assets, buildingRenderer, gpuWorld: { frontierEnabled: true } };
    const count = list => {
        reads = 0;
        const parts = buildGpuWorldRecords(renderer, { drawables: list, surfaceDepthReady: true }).filter(r => r.id.includes(':part:'));
        return { reads, parts: parts.map(r => r.id) };
    };
    const one = count([...layered.filter(d => d.building.type === 'forge'), ...props]);
    const three = count([...layered, ...props]);
    assert.equal(three.reads, one.reads, 'two more buildings read no prop again');
    assert.equal(new Set(three.parts.map(id => id.split(':')[0])).size, 3);
    const lists = new Map(renderer._gpuBuildingColumns);
    assert.deepEqual(count([...layered, ...props]).parts, three.parts);
    for (const [building, list] of renderer._gpuBuildingColumns) assert.equal(list, lists.get(building), 'the lists are reused');
    // A building that leaves the scene is forgotten a frame later.
    count(layered.filter(d => d.building.type === 'forge'));
    count(layered.filter(d => d.building.type === 'forge'));
    assert.deepEqual([...renderer._gpuBuildingColumns.keys()].map(b => b.type), ['forge']);
});

test('a frame latches whole buildings from its own surface depth, and hands the renderer the same answer', t => {
    installFrameCanvas(t);
    const { renderer, scene } = frameFixture({ backend: 'webgpu' });
    const { assets, drawables } = village('forge');
    renderer.assets = assets;
    renderer.buildingRenderer.enumerateDrawables = () => drawables;
    // The forge at the middle of the screen.
    renderer.camera.screenToWorld = (x, y) => ({ x: x + drawables[0].wx - 160, y: y + drawables[0].wy - 100 });
    renderer.gpuWorld.frontierEnabled = true;
    const shape = [];
    for (const ready of [true, false, true, true, false]) {
        renderer.gpuWorld.surfaceDepthReady = false;
        // The display formats settle in `prepareFrame`, so readiness is read after it.
        renderer.gpuWorld.prepareFrame = () => { renderer.gpuWorld.surfaceDepthReady = ready; };
        renderWorldFrame(renderer);
        const frame = scene.at(-1);
        const ids = buildingRecords(frame.records).map(r => r.id);
        shape.push([frame.unslicedBuildings, ids.includes('building.forge:building'), ids.some(id => id.includes(':column:'))]);
    }
    const whole = [true, true, false];
    const cut = [false, false, true];
    assert.deepEqual(shape, [whole, cut, whole, whole, cut]);
});

const source = { width: 8, height: 8 };
const rec = (id, textureKey, x, extra = {}) => ({ id, textureKey, source, textureRevision: 1, x, y: 0, width: 8, height: 8,
    sx: 0, sy: 0, sw: 8, sh: 8, ...extra });
const batchIds = (records, merge = true, stats = null) => buildStableGpuBatches(records, [], [], null, false, stats, merge)
    .map(batch => batch.records.map(r => r.id).join(''));

test('F-P4: disjoint compatible records join their earlier batch; touching ones keep their order', () => {
    const stats = {};
    assert.deepEqual(batchIds([rec('a', 't', 0), rec('b', 'u', 20), rec('c', 't', 40), rec('d', 'u', 60)], true, stats), ['ac', 'bd']);
    assert.equal(stats.merged, 1, '`d` just joins the open batch');
    assert.equal(stats.splits, 1, 'splits stays the batch count less one');
    assert.deepEqual(batchIds([rec('a', 't', 0), rec('b', 'u', 20), rec('c', 't', 24)]), ['a', 'b', 'c'], 'overlap');
    assert.deepEqual(batchIds([rec('a', 't', 0), rec('b', 'u', 20), rec('c', 't', 30)]), ['a', 'b', 'c'], '2 px apart');
    assert.deepEqual(batchIds([rec('a', 't', 0), rec('b', 'u', 20), rec('c', 't', 30.5)]), ['ac', 'b'], 'past the margin');
    // Overlapping the batch it joins is fine: it lands after it, as painted.
    assert.deepEqual(batchIds([rec('a', 't', 0), rec('b', 'u', 40), rec('c', 't', 4)]), ['ac', 'b']);
    // The joined batch grows: `d` may not slip under `c`.
    assert.deepEqual(batchIds([rec('z', 'v', 200), rec('a', 't', 0), rec('b', 'u', 20), rec('c', 't', 40), rec('d', 'v', 42)]), ['z', 'ac', 'b', 'd']);
    // Per-batch state outside the key.
    assert.deepEqual(batchIds([rec('a', 't', 0), rec('b', 'u', 20), rec('c', 't', 40, { fatOptOut: true })]), ['a', 'b', 'c']);
    assert.deepEqual(batchIds([rec('a', 't', 0), rec('b', 'u', 20), rec('c', 't', 40, { ownerSlot: 3 })]), ['a', 'b', 'c']);
});

test('F-P4: ground, blended, reflected, cue and unbounded records stop the look-back and never move', () => {
    // Cue producers hand their records over normalized, flags included.
    const ready = (id, extra) => ({ ...normalizeGpuRecord(rec(id, 'u', 20)), prenormalized: true, ...extra });
    const barriers = {
        ground: rec('ground:shade', 'u', 20),
        terrain: rec('terrain:static', 'u', 20),
        additive: rec('B', 'u', 20, { blend: 'add' }),
        reflect: rec('B', 'u', 20, { reflect: true }),
        cueRun: ready('B', { flags: GPU_RECORD_FLAGS.cueRun }),
        actionMark: ready('B', { flags: GPU_RECORD_FLAGS.actionMark }),
        screenSpace: ready('B', { flags: GPU_RECORD_FLAGS.screenSpace }),
    };
    for (const [name, barrier] of Object.entries(barriers)) {
        assert.deepEqual(batchIds([rec('a', 't', 0), barrier, rec('c', 't', 40)]), ['a', barrier.id, 'c'], name);
        assert.deepEqual(batchIds([{ ...barrier, id: `${barrier.id}0` }, rec('a', 't', 100), { ...barrier, x: 200 }]),
            [`${barrier.id}0`, 'a', barrier.id], `${name} stays put`);
    }
    // Prenormalized producers skip validation, so a missing rect reaches the merge.
    const bare = ready('B', { x: undefined });
    assert.deepEqual(batchIds([rec('a', 't', 0), bare, rec('c', 't', 40)]), ['a', 'B', 'c']);
});

test('F-P4: the look-back stops after 32 batches', () => {
    const between = count => Array.from({ length: count }, (_, i) => rec(`m${i}`, `m${i}`, 20 + i * 20));
    const merged = count => batchIds([rec('a', 't', 0), ...between(count), rec('z', 't', 4000)])[0] === 'az';
    assert.equal(merged(32), true);
    assert.equal(merged(33), false);
});

// Deterministic scatter, dense enough to overlap often.
function scatter(count) {
    let seed = 7;
    const next = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
    return Array.from({ length: count }, (_, i) => rec(`r${i};`, `t${next(6)}`, next(400), {
        y: next(300), width: 8 + next(30), height: 8 + next(30), ...(next(25) ? {} : { blend: 'add' }),
    }));
}

test('F-P4: merged frames keep every overlapping pair in order, contiguous slices and whole records', () => {
    const records = scatter(400);
    const plain = buildStableGpuBatches(records);
    const pooled = [];
    const normalized = [];
    buildStableGpuBatches(scatter(500), pooled, normalized, null, false, null, true);
    const merged = buildStableGpuBatches(records, pooled, normalized, null, false, null, true);
    assert.ok(merged.length < plain.length * 0.8, `${plain.length} -> ${merged.length}`);
    const drawn = merged.flatMap(batch => batch.records);
    assert.equal(drawn.length, records.length);
    assert.equal(new Set(drawn).size, records.length, 'each record once');
    const at = new Map(drawn.map((record, index) => [record.id, index]));
    for (let i = 0; i < records.length; i++) {
        for (let j = i + 1; j < records.length; j++) {
            const [a, b] = [records[i], records[j]];
            if (a.x >= b.x + b.width || b.x >= a.x + a.width || a.y >= b.y + b.height || b.y >= a.y + a.height) continue;
            assert.ok(at.get(a.id) < at.get(b.id), `${a.id} under ${b.id}`);
        }
    }
    for (const batch of merged) assert.ok(batch.records.every(r => r.textureKey === batch.textureKey && r.blend === batch.blend));

    const staging = createRecordStaging();
    const expected = createRecordStaging();
    const bytes = stageGpuRecords(merged, staging, { fullTail: true });
    assert.equal(bytes, records.length * 72);
    let offset = 0;
    for (const batch of merged) {
        assert.deepEqual([batch.instanceOffset, batch.count], [offset * 72, batch.records.length]);
        offset += batch.count;
    }
    stageGpuRecords(buildStableGpuBatches(drawn.map(r => records.find(raw => raw.id === r.id))), expected, { fullTail: true });
    assert.deepEqual(new Uint8Array(staging.f32.buffer, 0, bytes), new Uint8Array(expected.f32.buffer, 0, bytes));
    assert.equal(captureRecordWords(records, normalized, merged).length, records.length, 'attribution follows the merged order');
});

test('F-P4: batchMerge=false keeps the painter order and today\'s batches', () => {
    const records = scatter(200);
    const gpu = new GpuWorldRendererWebGPU(null, { enabled: false });
    assert.equal(gpu.batchMerge, true, 'on by default');
    gpu.batchMerge = false;
    const batches = [...gpu._buildSceneBatches(records)];
    assert.deepEqual(batches.flatMap(b => b.records.map(r => r.id)), records.map(r => r.id));
    assert.deepEqual(batches.map(b => b.records.length), buildStableGpuBatches(records).map(b => b.records.length));
    gpu.batchMerge = true;
    assert.ok(gpu._buildSceneBatches(records).length < batches.length);
});

test('turning batchMerge off forgets the merges of the last build', () => {
    const records = [rec('a', 't', 0), rec('b', 'u', 20), rec('c', 't', 40)];
    const stats = createBatchSplitStats();
    batchIds(records, true, stats);
    assert.equal(stats.merged, 1);
    batchIds(records, false, stats);
    assert.equal(stats.merged, 0);
    assert.deepEqual(batchSplitSnapshot(stats), { splits: 2, merged: 0, byKind: { other: { textureKey: 2 } } });
});

test('WebGL2 merges under the same switch', () => {
    const gpu = new GpuWorldRenderer(null, { enabled: false });
    assert.equal(gpu.batchMerge, true, 'on by default');
    const records = scatter(200);
    const merged = gpu._buildSceneBatches(records).map(b => b.records.map(r => r.id));
    assert.deepEqual(merged, buildStableGpuBatches(records, [], [], null, false, null, true).map(b => b.records.map(r => r.id)));
    gpu.batchMerge = false;
    const plain = gpu._buildSceneBatches(records);
    assert.deepEqual(plain.flatMap(b => b.records.map(r => r.id)), records.map(r => r.id));
    assert.ok(merged.length < plain.length);
});

test('both switches turn off from __cvSceneOptions and from the page query', async () => {
    const url = new URL('../../claudeville/src/presentation/character-mode/gpu/GpuSceneOptions.js', import.meta.url).href;
    const read = async setup => JSON.parse((await run(process.execPath, ['--input-type=module', '-e',
        `${setup}; const { sceneOptions: o } = await import(${JSON.stringify(url)}); console.log(JSON.stringify([o.unslicedBuildings, o.batchMerge]));`])).stdout);
    assert.deepEqual(await Promise.all([
        read(''),
        read('globalThis.__cvSceneOptions = { unslicedBuildings: false }'),
        read('globalThis.__cvSceneOptions = { batchMerge: false }'),
        read('globalThis.location = { search: "?unslicedBuildings=0" }'),
        read('globalThis.location = { search: "?renderer=webgpu&batchMerge=0" }'),
        read('globalThis.location = { search: "?unslicedBuildings=1&batchMerge=1" }'),
    ]), [[true, true], [false, true], [true, false], [false, true], [true, false], [true, true]]);
});

test('unslicedBuildings=false keeps the columns even when surface depth is ready', async () => {
    const builder = new URL('../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js', import.meta.url).href;
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', `
        globalThis.__cvSceneOptions = { unslicedBuildings: false };
        const { buildGpuWorldRecords } = await import(${JSON.stringify(builder)});
        const image = { width: 32, height: 32 }, building = { type: 'archive' }, entry = { id: 'building.archive' };
        const assets = { get: () => image, getAnchor: () => [16, 32], getSurface: () => image };
        const drawables = [0, 16].map((sx, index) => ({ kind: 'building-column', sortY: 20 + index, entry, building, wx: 16, wy: 32, column: { sx, sw: 16, index } }));
        const records = buildGpuWorldRecords({ assets, gpuWorld: { frontierEnabled: true } }, { drawables, surfaceDepthReady: true });
        console.log(records.filter(r => r.id.startsWith('building')).map(r => r.id).join());`]);
    assert.equal(stdout.trim(), 'building.archive:column:0,building.archive:column:1');
});

test('agent copies carry the producer\'s fields, leave its record alone and keep nothing from the slot\'s last body', () => {
    const image = solid(24, 40);
    const rich = { id: 'agent:a', stableKey: 'a', textureKey: 'agent:a', source: image, materialSource: image, sidecarKey: 'agent:a:ch',
        textureRevision: 3, x: 1, y: 2, width: 24, height: 40, sx: 0, sy: 0, sw: 24, sh: 40, flipX: true, alpha: 0.5, recolorIndex: true,
        recolorRow: 9, variant: 2, shadeExempt: true, sunSelf: true, fatOptOut: true, meta: 5, writesDepth: true, depthSortY: 90,
        materialRevision: 4, emissive: 0.4, emissiveGate: 0.3, mirrorSource: true, mirrorFootY: 80, layer: 2 };
    const plain = { id: 'agent:b', textureKey: 'agent:b', source: image, textureRevision: 1, x: 5, y: 6, width: 24, height: 40, sx: 0, sy: 0, sw: 24, sh: 40 };
    const renderer = { assets: { get: () => null } };
    const body = record => buildGpuWorldRecords(renderer, { drawables: [{ kind: 'agent', sortY: 90,
        payload: { agent: { id: 'x' }, x: 12, y: 90, getGpuWorldRecords: () => record } }] }).find(r => r.id === record.id);
    const before = { ...rich };
    const first = body(rich);
    assert.notEqual(first, rich);
    assert.deepEqual(rich, before);
    for (const key of Object.keys(rich)) assert.deepEqual(first[key], rich[key], key);
    // Three generations of pool: go round it until the slot comes back.
    let reused = null;
    for (let i = 0; i < 6 && reused !== first; i++) reused = body(plain);
    assert.equal(reused, first, 'the slot is pooled');
    const fresh = buildGpuWorldRecords({ assets: renderer.assets }, { drawables: [{ kind: 'agent', sortY: 90,
        payload: { agent: { id: 'x' }, x: 12, y: 90, getGpuWorldRecords: () => plain } }] }).find(r => r.id === plain.id);
    assert.deepEqual(reused, fresh);
});
