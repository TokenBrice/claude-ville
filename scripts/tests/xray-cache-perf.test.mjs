import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { unifiedRendererResourceAccounting } from '../../claudeville/src/presentation/character-mode/CanvasBudget.js';
import { withPixelDocument } from './support/canvas-pixel-fixture.mjs';

function sprite(sheet) {
    return Object.assign(Object.create(AgentSprite.prototype), {
        spriteCanvas: sheet,
        _zoom: 1,
        _poseCell: { canvas: sheet, sx: 0, sy: 0, sw: 8, sh: 8, dx: 10, dy: 20 },
        _cellBoundsCache: new Map(),
        _frozenTintCellCache: new Map(),
    });
}

function scene(run) {
    return withPixelDocument(doc => {
        const solid = (size = 32) => doc.makeSprite(size, size, data => data.fill(255));
        const sheet = solid();
        const roof = { image: solid(), dx: 8.4, dy: 18.4, rowStart: 4, clipRanges: [[5, 12.3], [15.9, 24]] };
        const counts = { contexts: 0, reads: 0, clips: 0, buildings: 0, composites: 0 };
        const canvases = [];
        const create = doc.createElement;
        doc.createElement = tag => {
            const canvas = create(tag);
            canvases.push(canvas);
            const ctx = canvas.getContext('2d');
            canvas.getContext = () => { counts.contexts++; return ctx; };
            const { drawImage, getImageData, clip } = ctx;
            ctx.getImageData = (...args) => { counts.reads++; return getImageData.call(ctx, ...args); };
            ctx.clip = () => { counts.clips++; clip.call(ctx); };
            ctx.drawImage = (source, ...args) => {
                assert.equal(ctx.imageSmoothingEnabled, false);
                if (ctx.globalCompositeOperation !== 'source-in') {
                    if (args.length === 2) counts.buildings++;
                    return drawImage.call(ctx, source, ...args);
                }
                // The fixture lacks source-in. Here it is always a full-size,
                // unscaled silhouette over the already clipped building alpha.
                counts.composites++;
                assert.deepEqual(args, [0, 0]);
                const dst = canvas._data;
                for (let i = 0; i < dst.length; i += 4) {
                    const alpha = Math.round(source._data[i + 3] * dst[i + 3] / 255);
                    dst.set(alpha ? source._data.subarray(i, i + 3) : [0, 0, 0], i);
                    dst[i + 3] = alpha;
                }
            };
            return canvas;
        };
        const blits = [];
        const out = {
            save() { this.saved = [this.globalAlpha, this.imageSmoothingEnabled]; },
            restore() { [this.globalAlpha, this.imageSmoothingEnabled] = this.saved; },
            globalAlpha: 0.3, imageSmoothingEnabled: true,
            drawImage(...args) {
                assert.equal(this.globalAlpha, 1);
                assert.equal(this.imageSmoothingEnabled, false);
                blits.push(args);
            },
        };
        try {
            run({ sheet, roof, counts, canvases, out, blits, solid });
        } finally {
            AgentSprite.releaseSharedCaches();
        }
    });
}

for (const mode of ['working', 'selected']) {
    test(`${mode} X-ray shares the pose and replays one masked blit with identical pixels`, () => scene(({
        sheet, roof, counts, canvases, out, blits,
    }) => {
        const first = sprite(sheet);
        const second = sprite(sheet);
        first.drawXraySilhouette(out, mode, [roof]);
        const [pose, mask] = canvases;
        assert.deepEqual(counts, { contexts: 2, reads: 1, clips: 2, buildings: 2, composites: 1 });
        assert.deepEqual(blits[0], [mask, 10, 20]);
        const expected = pose._data.slice();
        for (let y = 0; y < 8; y++) {
            for (let x = 0; x < 8; x++) {
                const pixel = (y * 8 + x) * 4;
                if (y < 2 || (x >= 3 && x < 5) || !expected[pixel + 3]) expected.fill(0, pixel, pixel + 4);
            }
        }
        assert.deepEqual(mask._data, expected);
        assert.ok(expected.some(Boolean));
        const cold = { ...counts };
        second._poseCell.dx += 20;
        second._poseCell.dy += 30;
        roof.dx += 20;
        roof.dy += 30;
        roof.clipRanges = [[0, 32.9], [35.1, 100]];
        for (let i = 0; i < 103; i++) second.drawXraySilhouette(out, mode, [null, roof]);
        assert.deepEqual(counts, cold);
        assert.equal(blits.length, 104);
        assert.deepEqual(blits.at(-1), [mask, 30, 50]);
        assert.equal(out.globalAlpha, 0.3);
        assert.equal(out.imageSmoothingEnabled, true);
        first.releaseRenderResources();
        assert.equal(pose.width, 8);
        second.releaseRenderResources();
        assert.ok(canvases.every(c => !c.width && !c.height));
    }));
}

test('X-ray keys follow pooled ranges, rows, offsets, image identity, generation, pose and scale', () => scene(({
    sheet, roof, counts, out, solid,
}) => {
    const agent = sprite(sheet);
    const hits = [roof];
    const draw = (mode = 'working') => agent.drawXraySilhouette(out, mode, hits);
    draw();
    for (const change of [
        () => roof.clipRanges[0][1]++,
        () => roof.rowStart++,
        () => roof.dx++,
        () => { roof.dy++; roof.rowStart--; },
        () => { roof.image = solid(); },
        () => { roof.image.__cvGeneration = 1; },
        () => roof.image.width++,
        () => roof.image.height++,
        () => { roof.clipRanges = null; },
        () => { roof.rowStart = 0; },
        () => hits.push({ image: solid(), dx: 8, dy: 18 }),
        () => hits.reverse(),
    ]) {
        const previous = counts.composites;
        change();
        draw();
        draw();
        assert.equal(counts.composites, previous + 1);
        assert.equal(counts.reads, 1);
    }
    sheet.__cvSourceGeneration = '4|7';
    draw();
    sheet.__cvGeneration = 2;
    draw();
    agent._poseCell.sx++;
    draw();
    agent._poseCell.drawScale = 0.5;
    draw();
    agent._poseCell.canvas = solid();
    draw();
    draw('selected');
    assert.equal(counts.reads, 7);
}));

test('fully clipped hits skip all canvas work, missing images and contexts keep direct fallbacks', () => scene(({
    sheet, roof, counts, canvases, out, blits,
}) => {
    const agent = sprite(sheet);
    agent.drawXraySilhouette(out, 'working', [
        null, {}, { ...roof, rowStart: 10 }, { ...roof, clipRanges: [] },
        { ...roof, clipRanges: [[0, 10], [18, 26]] },
    ]);
    assert.equal(counts.contexts, 0);
    assert.equal(blits.length, 0);
    agent.drawXraySilhouette(out, 'working', [null, {}]);
    document.createElement = () => ({ getContext: () => null });
    agent.drawXraySilhouette(out, 'working', [roof]);
    agent.drawXraySilhouette(out, 'selected', [roof]);
    delete globalThis.document;
    agent.drawXraySilhouette(out, 'working', [roof]);
    assert.deepEqual(blits, [[canvases[0], 10, 20], [canvases[0], 10, 20]]);
}));

test('shared LRUs touch hits, release evictions and count each backing once through reset', () => scene(({
    sheet, roof, out, blits, canvases,
}) => {
    const ledger = () => unifiedRendererResourceAccounting().ownershipLeaves.cpuDerivedEstimateBytes;
    const before = ledger();
    const agent = sprite(sheet);
    const draw = dx => agent.drawXraySilhouette(out, 'working', [{ ...roof, dx }]);
    for (let i = 0; i < 160; i++) draw(i);
    draw(0);
    draw(160);
    assert.equal(blits[0][0].width, 8);
    assert.equal(blits[1][0].width, 0);
    assert.equal(AgentSprite.sharedCacheStats().xrayMasked, 160);
    assert.equal(ledger() - before, 161 * 8 * 8 * 4);
    AgentSprite.releaseSharedCaches();
    assert.equal(ledger(), before);
    const poses = Array.from({ length: 193 }, () => sprite(sheet));
    const pose = i => poses[i]._getXraySilhouetteCanvas({ ...poses[i]._poseCell, sx: i }, 8, 8, 'working');
    const first = pose(0);
    const second = pose(1);
    for (let i = 2; i < 192; i++) pose(i);
    assert.equal(pose(0), first);
    pose(192);
    assert.equal(first.width, 8);
    assert.equal(second.width, 0);
    const stats = AgentSprite.sharedCacheStats();
    assert.equal(stats.xraySilhouettes, 192);
    assert.equal(stats.privateDerivedEstimateBytes, 0);
    assert.equal(stats.xrayEstimateBytes, 192 * 8 * 8 * 4);
    assert.equal(ledger() - before, stats.xrayEstimateBytes);
    assert.ok(stats.cpuDerivedEstimateBytes <= 96 * 1024 * 1024);
    AgentSprite.releaseSharedCaches();
    assert.ok(canvases.every(c => !c.width && !c.height));
    assert.equal(ledger(), before);
    assert.equal(pose(0).width, 8);
}));

test('oversized cells stay within the shared byte ceiling and release only their dependent masks', () => scene(({
    sheet, roof, out, canvases, blits,
}) => {
    const first = sprite(sheet);
    const second = sprite(sheet);
    first._poseCell.drawScale = second._poseCell.drawScale = 32;
    second._poseCell.sx = 8;
    const draw = (agent, dx) => agent.drawXraySilhouette(out, 'selected', [{ image: roof.image, dx, dy: 20 }]);
    for (let i = 0; i < 48; i++) draw(first, i);
    draw(second, 11);
    const last = blits.at(-1)[0];
    const stats = AgentSprite.sharedCacheStats();
    assert.equal(stats.xrayEstimateBytes, 12 * 1024 * 1024);
    assert.equal(stats.xrayMasked, 46);
    assert.equal(blits[0][0].width, 0);
    first.releaseRenderResources();
    assert.equal(AgentSprite.sharedCacheStats().xrayMasked, 1);
    assert.equal(last.width, 256);
    draw(second, 11);
    assert.equal(blits.at(-1)[0], last);
    second.releaseRenderResources();
    assert.equal(AgentSprite.sharedCacheStats().xrayEstimateBytes, 0);
    assert.ok(canvases.every(c => !c.width && !c.height));
}));

test('walkers borrow warm masks and reuse one scratch across misses without evicting stationary masks', () => scene(({
    sheet, roof, out, blits, canvases, counts,
}) => {
    const agent = sprite(sheet);
    const draw = dx => agent.drawXraySilhouette(out, 'working', [{ ...roof, dx }]);
    for (let i = 0; i < 160; i++) draw(8 - i);
    const stationary = blits[0][0];
    agent.moving = true;
    draw(8);
    assert.deepEqual(blits.at(-1), [stationary, 10, 20]);
    const cold = { ...counts };
    for (let i = 0; i < 200; i++) draw(9 + i);
    const scratch = blits.at(-1)[0];
    assert.equal(canvases.length, 162);
    assert.equal(counts.contexts, cold.contexts + 1);
    assert.equal(counts.composites, cold.composites + 200);
    assert.equal(AgentSprite.sharedCacheStats().xrayMasked, 160);
    assert.ok(canvases.every(canvas => canvas.width === 8));
    assert.ok(!scratch._data.some(Boolean), 'previous walker pixels were cleared');
    draw(9);
    assert.deepEqual(blits.at(-1), [scratch, 0, 0, 8, 8, 10, 20, 8, 8]);
    assert.deepEqual(scratch._data, stationary._data);
    agent.moving = false;
    draw(8);
    assert.equal(blits.at(-1)[0], stationary);
    assert.equal(counts.composites, cold.composites + 201);
    AgentSprite.releaseSharedCaches();
    assert.equal(scratch.width, 0);
    assert.equal(scratch.height, 0);
}));
