import test from 'node:test';
import assert from 'node:assert/strict';
import { poolReceiverMask, releasePoolReceiverMask } from '../../claudeville/src/presentation/character-mode/CanvasPoolMask.js';
import {
    drawCarvedBuildingLayer, drawCarvedTerrainLayer, emitterCutsDiagnostics, releaseEmitterCutsBacking,
} from '../../claudeville/src/presentation/character-mode/EmitterCuts.js';

// Time the mask bookkeeping without rasterization. For emitter parity, record
// every destination-out operation, including source crops and painter order.
function recordCuts(t) {
    const prior = globalThis.document;
    const ops = [];
    globalThis.document = {
        createElement() {
            const ctx = {
                setTransform() {}, clearRect() {},
                drawImage(image, ...args) {
                    if (this.globalCompositeOperation === 'destination-out') ops.push([image.id, ...args]);
                },
                fillRect(...args) { ops.push(['fill', ...args]); },
            };
            return { width: 0, height: 0, getContext: () => ctx };
        },
    };
    t.after(() => {
        if (prior === undefined) delete globalThis.document;
        else globalThis.document = prior;
    });
    return ops;
}

function body(i, x, y) {
    const canvas = { id: 'body' + i, width: 64, height: 32 };
    return {
        x, y, _placeX: x, _placeY: y, _depthSortY: i % 11,
        _bodyBox: { left: 0, top: 0, right: 20, bottom: 24 },
        currentPoseCell() {
            return { canvas, dx: this.x - 6, dy: this.y - 4, sw: 32, sh: 32, sx: 32, sy: 0 };
        },
    };
}

function intersectionArea(a, b) {
    const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    return Math.max(0, w) * Math.max(0, h);
}

function checkCoverage(mask, bodies) {
    assert.equal(mask.fullRefresh, false);
    const bounds = { x: 0, y: 0, w: mask.w, h: mask.h };
    const rects = mask.dirtyRects;
    for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        assert.equal(intersectionArea(bounds, r), r.w * r.h);
        for (let j = 0; j < i; j++) assert.equal(intersectionArea(rects[j], r), 0);
    }
    for (const sprite of bodies) {
        const cell = sprite.currentPoseCell();
        const box = { x: cell.dx - mask.x - 1, y: cell.dy - mask.y - 1, w: cell.sw + 2, h: cell.sh + 2 };
        const covered = rects.reduce((total, r) => total + intersectionArea(box, r), 0);
        assert.equal(covered, intersectionArea(bounds, box), 'padded footprint fully covered, including tile seams');
    }
}

test('500 scattered and overlapping pool footprints have complete, disjoint coverage in under 3 ms', t => {
    recordCuts(t);
    const renderer = { _coastBake: { waterFields: { coastField: [] } }, _staticPropSprites: [], agentSprites: [] };
    t.after(() => releasePoolReceiverMask(renderer));
    const view = { x0: -256, y0: -256, x1: 3072, y1: 1280 };
    // Disjoint prefix followed by overlapping triples exercises late merges.
    const crowd = Array.from({ length: 500 }, (_, i) => {
        const n = i < 250 ? i : 125 + i % 125;
        const x = n === 249 ? view.x1 - 2 : view.x0 + n % 25 * 128 + (i >= 250 ? 12 : 0);
        const y = n === 249 ? view.y1 - 2 : view.y0 + Math.floor(n / 25) * 128 + (i >= 375 ? 8 : 0);
        return body(i, x, y);
    });
    poolReceiverMask(renderer, view);
    const samples = [];
    for (let i = 0; i < 25; i++) {
        renderer.agentSprites = crowd;
        const added = poolReceiverMask(renderer, view);
        renderer.agentSprites = [];
        const start = performance.now();
        const removed = poolReceiverMask(renderer, view);
        if (i >= 5) samples.push(performance.now() - start);
        if (!i) {
            checkCoverage(added, crowd);
            checkCoverage(removed, crowd);
            assert.ok(removed.dirtyRects.length < crowd.length);
            assert.ok(removed.dirtyRects.reduce((sum, r) => sum + r.w * r.h, 0) < removed.w * removed.h / 2);
        }
    }
    const median = samples.sort((a, b) => a - b)[samples.length / 2];
    t.diagnostic(`500 removed footprints, warmed median ${median.toFixed(3)} ms`);
    assert.ok(median < 3);
    renderer.agentSprites = crowd;
    poolReceiverMask(renderer, view);
    crowd.reverse();
    checkCoverage(poolReceiverMask(renderer, view), crowd);
    const previous = { ...crowd[0] };
    crowd[0].x = crowd[0]._placeX = 160;
    const moved = poolReceiverMask(renderer, view);
    checkCoverage(moved, [crowd[0], previous]);
    assert.ok(moved.dirtyRects.length <= 2, 'no stale tiles from the previous frame');
});

test('indexed emitter cuts match brute-force silhouettes, depth, order and clipping across revisions', t => {
    const ops = recordCuts(t);
    const ctx = { drawImage() {}, getTransform: () => ({ a: 1, b: 0 }) };
    const owner = {};
    const agents = Array.from({ length: 500 }, (_, i) => body(i, i % 25 * 73 - 260.5, Math.floor(i / 25) * 57 - 210));
    const props = Array.from({ length: 80 }, (_, i) => ({
        sortY: i % 9, bounds: {},
        _cacheCanvas: { x: i % 10 * 120 - 280, y: Math.floor(i / 10) * 95 - 155, canvas: { id: 'p' + i, width: 155, height: 70 } },
    }));
    const images = new Map();
    const drawables = [];
    for (let i = 0; i < 40; i++) {
        const id = 'b' + i;
        const wx = i % 8 * 130 - 210;
        const wy = Math.floor(i / 8) * 150 - 135;
        const building = i === 9 ? owner : {};
        images.set(id, { id, width: 160, height: 170 });
        for (const sx of [0, 80]) {
            const column = { sx, sw: 80, worldLeft: wx + sx, worldRight: wx + sx + 80 };
            drawables.push({ building, entry: { id }, kind: 'building-column', wx, wy, column, sortY: (i + sx) % 11 });
        }
    }
    const pose = { x: 0, y: 20, frame: 1, strip: { image: { id: 'ship' }, anchorX: 25, anchorY: 31, frameWidth: 50 } };
    const occlusion = { token: 1 };
    const renderer = {
        _drawableAssembly: { occlusion }, _drawables: [{ payload: { pose } }],
        assets: { get: id => images.get(id), getAnchor: () => [0, 0] },
        buildingRenderer: { enumerateDrawables: () => drawables },
        agentSprites: agents, _staticPropSprites: props,
    };
    t.after(() => releaseEmitterCutsBacking(renderer));
    const depth = x => x < 0 ? 6 : 3;
    let depthSamples = 0;
    const sampleDepth = x => {
        depthSamples++;
        return depth(x);
    };
    function compare(x, y, w, h, terrain) {
        const expected = [];
        const layer = { canvas: { width: w + 60, height: h + 20 }, x: x - 10, y: y - 10,
            contentBounds: { sx: 10, sy: 10, sw: w, sh: h } };
        const hit = (a, b, width, height) => a < x + w && b < y + h && a + width > x && b + height > y;
        for (const a of agents) {
            const c = a.currentPoseCell();
            if ((terrain || a._depthSortY > depth(a.x)) && hit(c.dx, c.dy, c.sw, c.sh)) {
                expected.push([c.canvas.id, c.sx, c.sy, c.sw, c.sh, c.dx - x, c.dy - y, c.sw, c.sh]);
            }
        }
        for (const p of [...props].sort((a, b) => b.sortY - a.sortY)) {
            const c = p._cacheCanvas;
            if ((terrain || p.sortY > depth(layer.x + layer.canvas.width / 2)) && hit(c.x, c.y, c.canvas.width, c.canvas.height)) {
                expected.push([c.canvas.id, c.x - x, c.y - y]);
            }
        }
        for (const d of drawables) {
            const img = images.get(d.entry.id);
            if (!img) continue;
            const { sx, sw, worldLeft, worldRight } = d.column;
            if (terrain) {
                if (!sx && hit(d.wx, d.wy, img.width, img.height)) expected.push([img.id, d.wx - x, d.wy - y]);
            } else if (d.building !== owner && d.sortY > depth((worldLeft + worldRight) / 2)
                && hit(d.wx + sx, d.wy, sw, img.height)) {
                expected.push([img.id, sx, 0, sw, img.height, d.wx + sx - x, d.wy - y, sw, img.height]);
            }
        }
        if (terrain && hit(pose.x - 25, pose.y - 31, 50, 32)) {
            expected.push(['ship', 50, 0, 50, 32, pose.x - 25 - x, pose.y - 31 - y, 50, 32]);
        }
        ops.length = 0;
        if (terrain) drawCarvedTerrainLayer(ctx, renderer, layer);
        else {
            depthSamples = 0;
            drawCarvedBuildingLayer(ctx, renderer, layer, owner, sampleDepth);
            assert.ok(depthSamples < agents.length / 2, 'depth sampled only for nearby occluders');
        }
        assert.deepEqual(ops, expected);
    }
    const before = emitterCutsDiagnostics();
    for (const terrain of [true, false]) {
        compare(-128, -128, 256, 256, terrain);
        compare(-90, -20, 160, 80, terrain);
        compare(512, 256, 128, 128, terrain);
        compare(2048, 2048, 64, 64, terrain);
    }
    assert.equal(emitterCutsDiagnostics().staticPropSyncs, before.staticPropSyncs + 1);
    agents[0].x = agents[0]._placeX = -5.5;
    agents[0].y = agents[0]._placeY = 12;
    agents[0]._depthSortY = 20;
    props[0]._cacheCanvas.x = 0;
    props[0]._cacheCanvas.y = 0;
    props[0].sortY = 20;
    pose.x = 600;
    images.delete('b10');
    occlusion.token++;
    compare(-128, -128, 256, 256, true);
    compare(-128, -128, 256, 256, false);
    images.set('b10', { id: 'reloaded', width: 160, height: 40 });
    occlusion.token++;
    compare(-128, -128, 256, 256, true);
    compare(-128, -128, 256, 256, false);
});
