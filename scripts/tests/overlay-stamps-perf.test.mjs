import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentGpuOverlayRenderer } from '../../claudeville/src/presentation/character-mode/AgentGpuOverlayRenderer.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { LandmarkActivity } from '../../claudeville/src/presentation/character-mode/LandmarkActivity.js';
import { withPixelDocument } from './support/canvas-pixel-fixture.mjs';
import { BuildingSprite } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import { fillDitheredCircle } from '../../claudeville/src/presentation/character-mode/buildings/WatchtowerPainters.js';
import { gpuRecordPageable, normalizeGpuRecord } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { HarborTraffic } from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import { hullRecords, wakeStamp } from '../../claudeville/src/presentation/character-mode/HarborHulls.js';
import { fitLabelText, measureLabelText } from '../../claudeville/src/presentation/character-mode/WorldLabelKit.js';

test('width and fit LRUs touch hits, evict one of 2048 and skip width lookup on every fit hit', () => {
    let reads = 0;
    let measurements = 0;
    const ctx = {
        get font() { reads++; return 'overlay-test'; },
        measureText(text) { measurements++; return { width: text.length }; },
    };
    for (let i = 0; i < 2048; i++) measureLabelText(ctx, String(i));
    measureLabelText(ctx, '0');
    measureLabelText(ctx, 'overflow');
    measureLabelText(ctx, '0');
    measureLabelText(ctx, '2');
    assert.equal(measurements, 2049);
    measureLabelText(ctx, '1');
    assert.equal(measurements, 2050);

    for (let i = 0; i < 2048; i++) fitLabelText(ctx, String(i), 10);
    fitLabelText(ctx, '0', 10);
    fitLabelText(ctx, 'overflow', 10);
    reads = 0;
    fitLabelText(ctx, '0', 10);
    fitLabelText(ctx, '2', 10);
    assert.equal(reads, 2);
    fitLabelText(ctx, '1', 10);
    assert.equal(reads, 4);
    for (const [width, expected] of [[2, 'a…'], [0, ''], [10, 'abc'], [Infinity, 'abc'], [-Infinity, ''], [NaN, '…']]) {
        assert.equal(fitLabelText(ctx, 'abc', width), expected);
        reads = 0;
        assert.equal(fitLabelText(ctx, 'abc', width), expected);
        assert.equal(reads, 1);
    }
});

test('font load invalidates both widths and fitted strings', async () => {
    const old = globalThis.document;
    let loaded;
    globalThis.document = { fonts: {
        ready: Promise.resolve(),
        addEventListener(name, listener) { if (name === 'loadingdone') loaded = listener; },
    } };
    try {
        const labels = await import('../../claudeville/src/presentation/character-mode/WorldLabelKit.js?font-test');
        let advance = 1;
        const ctx = { font: 'test', measureText: text => ({ width: text.length * advance }) };
        assert.equal(labels.fitLabelText(ctx, 'abcd', 4), 'abcd');
        advance = 2;
        const revision = labels.labelFontRevision;
        loaded();
        assert.equal(labels.labelFontRevision, revision + 1);
        assert.equal(labels.fitLabelText(ctx, 'abcd', 4), 'a…');
    } finally {
        if (old === undefined) delete globalThis.document;
        else globalThis.document = old;
    }
});

// Record source-over operations in world coordinates, expanding each
// blit back into its original texels and checking for clipped stamp edges.
function painter() {
    const ops = [];
    const images = [];
    const stack = [];
    let tx = 0;
    let ty = 0;
    return {
        ops, images, globalAlpha: 1, imageSmoothingEnabled: true,
        save() { stack.push([tx, ty, this.globalAlpha, this.fillStyle, this.font]); },
        restore() { [tx, ty, this.globalAlpha, this.fillStyle, this.font] = stack.pop(); },
        translate(x, y) { tx += x; ty += y; },
        scale() {},
        getTransform: () => ({ a: 1, d: 1, e: 0, f: 0 }),
        measureText: text => ({ width: text.length * 7 }),
        fillRect(x, y, w, h) { ops.push([tx + x, ty + y, w, h, this.globalAlpha, this.fillStyle]); },
        fillText(text, x, y) { ops.push([tx + x, ty + y, 1, 1, this.globalAlpha, this.fillStyle, text, this.font]); },
        drawImage(canvas, dx, dy) {
            assert.equal(this.imageSmoothingEnabled, false);
            images.push(canvas);
            for (const [x, y, w, h, alpha, ...ink] of canvas.ctx.ops) {
                assert.ok(x >= 0 && y >= 0 && x + w <= canvas.width && y + h <= canvas.height);
                ops.push([tx + x + dx, ty + y + dy, w, h, alpha * this.globalAlpha, ...ink]);
            }
        },
    };
}

function withCanvas(draw) {
    const old = globalThis.document;
    globalThis.document = {
        createElement: () => ({ ctx: painter(), getContext() { return this.ctx; } }),
    };
    try {
        return draw();
    } finally {
        if (old === undefined) delete globalThis.document;
        else globalThis.document = old;
    }
}

test('Pharos and ship halos keep the direct Bayer pixels at all 16 phases and reuse across camera moves', () => {
    const harbor = new HarborTraffic();
    for (const draw of [
        (ctx, x, y, alpha) => fillDitheredCircle(ctx, x, y, 18, 11.25, alpha, '#ffea88'),
        (ctx, x, y, alpha) => harbor._drawLampHalo(ctx, x, y, alpha),
    ]) {
        const stamps = new Set();
        for (let x = -3; x <= 0; x++) {
            for (let y = 1; y <= 4; y++) {
                const direct = painter();
                const cached = painter();
                draw(direct, x, y, 0.25);
                withCanvas(() => draw(cached, x, y, 0.25));
                assert.deepEqual(cached.ops, direct.ops);
                assert.equal(cached.imageSmoothingEnabled, true);
                assert.equal(cached.images.length, 1);
                stamps.add(cached.images[0]);
                withCanvas(() => draw(cached, x + 4, y - 8, 0.75));
                assert.equal(cached.images[1], cached.images[0]);
            }
        }
        assert.equal(stamps.size, 16);
    }
});

test('Pharos stamp LRU retains the recently used color and evicts the oldest', () => withCanvas(() => {
    function stamp(i) {
        const ctx = painter();
        fillDitheredCircle(ctx, 1, 2, 3, 8, 0.5, `rgb(${i},0,0)`);
        return ctx.images[0];
    }
    const first = stamp(0);
    const second = stamp(1);
    for (let i = 2; i < 128; i++) stamp(i);
    assert.equal(stamp(0), first);
    stamp(128);
    assert.equal(stamp(0), first);
    assert.notEqual(stamp(1), second);
}));

test('steady harbor plates reuse authored inks and geometry, with live stems and direct fades', () => {
    const harbor = new HarborTraffic();
    harbor._plateOverScenery = () => false;
    harbor._claimPlate = () => ({ lift: 18, dx: -7 });
    harbor._plateBase = () => -40;
    const ship = { x: 80, y: 70, monogram: 'CV', visualPackSize: 3, status: 'docked', laneLead: true, branch: 'main' };
    const profile = { accent: '#ea8011', panel: '#111222', labelText: '#eeffcc' };
    const tier = { badge: '3x' };
    for (const draw of [
        (ctx, alpha) => harbor._drawShipTierBadge(ctx, ship, alpha, profile, tier, 2),
        (ctx, alpha) => harbor._drawRepoShield(ctx, ship, 2, alpha, profile, tier),
        (ctx, alpha) => harbor._drawCommitPennant(ctx, ship, 2, alpha, profile, tier),
    ]) {
        const direct = painter();
        draw(direct, 1);
        const cached = painter();
        withCanvas(() => draw(cached, 1));
        assert.deepEqual(cached.ops, direct.ops);
        const n = cached.images.length;
        assert.ok(n > 0);
        withCanvas(() => draw(cached, 1));
        for (let i = 0; i < n; i++) assert.equal(cached.images[n + i], cached.images[i]);
        profile.accent = profile.accent === '#ea8011' ? '#ffeabb' : '#ea8011';
        withCanvas(() => draw(cached, 1));
        assert.notEqual(cached.images[n * 2], cached.images[0]);
        withCanvas(() => draw(cached, 0.5));
        assert.equal(cached.images.length, n * 3);
    }
});

test('mooring rope stamps follow heave, heading and the resolved C2 inks', () => {
    const harbor = new HarborTraffic();
    const ship = { x: -80, y: 130, status: 'docked' };
    const draw = ctx => harbor._drawMooringTick(ctx, ship, 1, { accent: '#eeffaa' }, { key: 'brigantine' });
    const night = {
        gain: [0.32, 0.36, 0.55], purkinje: [1, 1, 1], saturation: 0.8, exposure: 1,
        lift: [0, 0, 0], gamma: [1, 1, 1], shadowTint: [1, 1, 1], highlightTint: [1, 1, 1], faceMix: 0,
    };
    const stamps = new Set();
    for (const grade of [null, night]) {
        harbor._markGrade = grade;
        for (const bowX of [-1, 1]) {
            harbor._hullStripFor = () => ({ bowX, frameWidth: 64 });
            for (const heave of [-1, 0, 1]) {
                harbor._shipHeave = () => heave;
                const direct = painter();
                const cached = painter();
                draw(direct);
                withCanvas(() => draw(cached));
                assert.deepEqual(cached.ops, direct.ops);
                stamps.add(cached.images[0]);
            }
        }
    }
    assert.equal(stamps.size, 12);
});

test('building head bands reuse measurements and stamps, but count changes and live rows invalidate', () => {
    const renderer = Object.create(BuildingSprite.prototype);
    renderer._labelMetricsCache = new Map();
    const ctx = painter();
    const attempt = { text: 'FORGE', compact: true, maxTextWidth: 96 };
    const measure = count => renderer._measurePlaque(ctx, { type: 'forge' }, attempt, { count, zoom: 1 });
    const plaque = measure(3);
    assert.equal(measure(3), plaque);
    assert.notEqual(measure(4), plaque);
    withCanvas(() => {
        for (const x of [20, 27]) renderer._paintPlaque(ctx, plaque, { x, y: 30, labelScale: 1, poleBottom: 48 });
    });
    assert.equal(ctx.images.length, 2);
    assert.equal(ctx.images[0], ctx.images[1]);
    attempt.rows = [{ label: 'New task' }];
    assert.equal(measure(3).rows[0].label, 'New task');
});

test('animated wake records stay off albedo pages and reuse only matching quantized stamps', () => withCanvas(() => {
    const pose = {
        id: 'hull', x: 24, y: 48, alpha: 1, frame: 0,
        strip: { image: { width: 64, height: 64 }, frameWidth: 64, anchorX: 32, anchorY: 48 },
        wake: { dirX: 1, dirY: 0, length: 100, hold: 24, taperStep: 3, sternPhase: 1 },
    };
    const [wake, hull] = hullRecords(pose);
    assert.equal(wake.pageable, false);
    assert.equal(gpuRecordPageable(normalizeGpuRecord(wake), 1022), false);
    assert.equal(gpuRecordPageable(normalizeGpuRecord({ ...wake, pageable: true }), 1022), true);
    assert.equal(hull.pageable, undefined);
    assert.equal(wake.sourceWidth, 204);
    assert.equal(wakeStamp(1, 0, 101, 25, 3, 1).canvas, wake.source);
    assert.notEqual(wakeStamp(1, 0, 101, 25, 3, 2).canvas, wake.source);
    for (let i = 0; i < 96; i++) wakeStamp(1, 0, 20, i * 4);
    assert.notEqual(hullRecords(pose)[0].source, wake.source);
}));

function carveScene(run) {
    return withPixelDocument(doc => {
        const create = doc.createElement;
        doc.createElement = tag => {
            const canvas = create(tag);
            const ctx = canvas.getContext('2d');
            ctx.measureText = text => ({ width: text.length * 6 });
            ctx.fillText = (text, x, y) => ctx.fillRect(x, y - 8, text.length * 6, 8);
            return canvas;
        };
        const activity = new LandmarkActivity();
        const plates = Object.assign(Object.create(BuildingSprite.prototype), {
            _zoom: 2, _chitsVisible: () => true,
        });
        const cell = {
            canvas: doc.makeSprite(16, 32, data => {
                for (let i = 3; i < data.length; i += 4) data[i] = i % 7 < 3 ? 128 : 255;
            }),
            dx: 100, dy: 72, sx: 0, sy: 0, sw: 8, sh: 32,
        };
        const sprite = {
            x: 104, y: 103, _placeX: 104, _placeY: 103,
            _bodyBox: { left: -3, right: 3, top: -30, bottom: 0 },
            currentPoseCell: () => cell,
        };
        const far = { ...sprite, currentPoseCell: () => assert.fail('coarse rejection must precede pose lookup') };
        activity.agentSprites = [sprite, { ...far, x: 300 }, { ...far, y: 300 }, { ...far, _depthSortY: 100 }];
        const item = { type: 'forge', building: 'forge', x: 100, y: 100, alpha: 1, label: 'edit', detail: 'fourteen_chars!' };
        const out = doc.createElement('canvas');
        out.width = 480;
        out.height = 260;
        const ctx = out.getContext('2d');
        const blit = ctx.drawImage.bind(ctx);
        let stamp;
        ctx.drawImage = (source, ...args) => { stamp = source; blit(source, ...args); };
        function draw(grade = null, pan = 0.25) {
            out._data.fill(0);
            activity._chitRects.length = 0;
            ctx.setTransform(plates._zoom, 0, 0, plates._zoom, pan, 0.75);
            stamp = null;
            activity.draw(ctx, item, plates._zoom, plates, grade, { ungradedOverlay: true });
            return stamp;
        }
        try {
            run({ activity, plates, sprite, cell, item, out, draw });
        } finally {
            activity.dispose();
        }
    }, { exactFill: true });
}

test('tight Forge stamps match the original 200×96 carve including labels, stepped mends and fades', () => carveScene(({
    activity, plates, cell, item, out, draw,
}) => {
    const large = document.createElement('canvas');
    const reference = document.createElement('canvas');
    reference.width = out.width;
    reference.height = out.height;
    for (const zoom of [1, 1.5, 2]) {
        plates._zoom = zoom;
        large.width = Math.ceil(200 * zoom) + 2;
        large.height = Math.ceil(96 * zoom) + 2;
        const ctx = large.getContext('2d');
        const top = Math.floor(16 * zoom + 0.75);
        for (const labelled of [false, true]) {
            plates._chitsVisible = () => labelled;
            for (const variant of [
                { type: 'forge' }, { type: 'forge', alpha: 2 / 3 }, {}, { neutral: true }, { failed: true },
                ...[0, 160, 270, 330, 500, 740, 900].map(mendAge => ({ mendAge })),
            ]) {
                Object.assign(item, { type: 'outcome', alpha: 1, neutral: false, failed: false, mendAge: null }, variant);
                large._data.fill(0);
                reference._data.fill(0);
                activity._chitRects.length = 0;
                ctx.setTransform(zoom, 0, 0, zoom, 0.25, 0.75 - top);
                ctx.globalCompositeOperation = 'source-over';
                activity.draw(ctx, item, zoom, plates);
                ctx.globalCompositeOperation = 'destination-out';
                ctx.drawImage(cell.canvas, 0, 0, 8, 32, cell.dx, cell.dy, 8, 32);
                reference.getContext('2d').drawImage(large, 0, top);
                assert.ok(reference._data.some(Boolean));
                const stamp = draw();
                assert.ok(stamp);
                assert.ok(Buffer.from(reference._data.buffer).equals(Buffer.from(out._data.buffer)), JSON.stringify({ zoom, labelled, variant }));
                if (item.alpha === 1 && item.mendAge == null) {
                    assert.ok(stamp.width < large.width && stamp.height < large.height);
                    assert.equal(draw(), stamp);
                    assert.equal(activity._chitRects.length, Number(labelled));
                    assert.ok(Buffer.from(reference._data.buffer).equals(Buffer.from(out._data.buffer)));
                }
            }
        }
    }
}));

test('Forge hits preserve row claims, invalidate on changed pixels and bypass the LRU during movement', () => carveScene(({
    activity, plates, sprite, cell, item, draw,
}) => {
    const first = draw();
    const cy = activity._chitRects[0].cy;
    assert.equal(draw(null, 4.25), first);
    assert.notEqual(draw(null, 4.5), first);
    plates._rectHitsSignalOrBody = rect => rect.y > cy - 25;
    const raised = draw();
    assert.ok(activity._chitRects[0].cy < cy);
    assert.notEqual(raised, first);
    assert.equal(draw(), raised);
    plates._rectHitsSignalOrBody = () => false;
    assert.equal(draw(), first);
    item.detail = 'different';
    let previous = draw();
    assert.notEqual(previous, first);
    for (const change of [
        () => cell.sx++, () => cell.canvas.__cvGeneration = 1, () => cell.dx++,
        () => plates._zoom = 1, () => item.label = 'write', () => item.x++,
    ]) {
        change();
        const next = draw();
        assert.notEqual(next, previous);
        previous = next;
    }
    const grade = {
        gain: [0.3, 0.4, 0.5], purkinje: [1, 1, 1], saturation: 0.8, exposure: 1,
        lift: [0, 0, 0], gamma: [1, 1, 1], shadowTint: [1, 1, 1], highlightTint: [1, 1, 1], faceMix: 0,
    };
    const night = draw(grade);
    assert.notEqual(night, previous);
    assert.equal(draw({ ...grade }), night);
    const size = activity._forgeCarveCache.size;
    sprite.moving = true;
    const scratch = draw();
    assert.notEqual(scratch, previous);
    for (let i = 0; i < 60; i++) {
        cell.sx = i % 8;
        assert.equal(draw(), scratch);
    }
    sprite.moving = false;
    item.alpha = 1 / 3;
    assert.equal(draw(), scratch);
    item.alpha = 1;
    item.age = 120;
    assert.equal(draw(), scratch);
    item.age = 800;
    item.type = 'outcome';
    item.mendAge = 330;
    assert.equal(draw(), scratch);
    assert.equal(activity._forgeCarveCache.size, size);
    item.mendAge = null;
    const stamp = i => { cell.canvas.__cvGeneration = i; return draw(); };
    const recent = stamp(100);
    const oldest = stamp(101);
    for (let i = 102; i < 148; i++) stamp(i);
    assert.equal(stamp(100), recent);
    stamp(148);
    assert.equal(activity._forgeCarveCache.size, 48);
    assert.equal(oldest.width, 0);
    assert.ok(recent.width);
    activity.dispose();
    assert.equal(scratch.width, 0);
    assert.equal(recent.width, 0);
}));

test('compact GPU overlays skip empty slots and restore bridge height even when the painter throws', () => {
    const host = Object.assign(Object.create(AgentSprite.prototype), {
        gpuWorldEnabled: true, agent: { status: 'working' }, overlaySlot: null,
        x: 20, y: 30, _gpuFrameRecord: { contentTopY: 10 },
        _drawNameTag() { assert.fail('no name assigned'); },
        _labelTopY() { assert.fail('no badge assigned'); },
    });
    host.gpuOverlayRenderer = new AgentGpuOverlayRenderer(host);
    host.drawGpuWorldOverlay({}, 2, 'compact');
    host.getBridgeLift = () => 5;
    host.overlaySlot = 0;
    host._drawNameTag = () => {
        assert.equal(host.y, 25);
        assert.equal(host._drawBaseY, 30);
        throw new Error('paint failure');
    };
    assert.throws(() => host.drawGpuWorldOverlay({}, 2, 'compact'), /paint failure/);
    assert.equal(host.y, 30);
    assert.equal(host._drawBaseY, null);
});
