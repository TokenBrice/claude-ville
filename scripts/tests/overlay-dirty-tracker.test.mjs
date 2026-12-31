import assert from 'node:assert/strict';
import test from 'node:test';
import { armPeakMarks, peakMarkSink, takePeakMarks } from '../../claudeville/src/presentation/character-mode/EffectStamps.js';
import { OverlayDirtyTracker } from '../../claudeville/src/presentation/character-mode/OverlayDirtyTracker.js';
import { releaseWorldFrameCaches, renderWorldFrame } from '../../claudeville/src/presentation/character-mode/WorldFrameRenderer.js';
import { RecordingContext, frameFixture, installFrameCanvas } from './support/world-frame.mjs';

class PixelContext extends RecordingContext {
    pixels = new Uint32Array(this.canvas.width * this.canvas.height);
    paint(color, x, y, w, h) {
        for (let row = y; row < y + h; row++) this.pixels.fill(color, row * this.canvas.width + x, row * this.canvas.width + x + w);
    }
    fillRect(...args) { this.paint(this.fillStyle, ...args); }
    clearRect(...args) { this.calls.push(args); this.paint(0, ...args); }
    fillText(text, x, y) { this.fillRect(x, y - 8, text.length * 6, 10); }
}

test('moving ink, speech, selection, peak holes, wash, and disappearance match full clears pixel for pixel', () => {
    const dirty = new OverlayDirtyTracker();
    const full = new OverlayDirtyTracker(false);
    const live = new PixelContext(), reference = new PixelContext();
    function frame(draw) {
        for (const [tracker, ctx] of [[dirty, live], [full, reference]]) {
            ctx.calls.length = 0;
            tracker.begin(ctx, 320, 200);
            draw?.(tracker.ctx, tracker);
            tracker.finish();
        }
        assert.deepEqual(reference.calls[0], [0, 0, 320, 200]);
        assert.deepEqual(live.pixels, reference.pixels);
    }
    frame(ctx => {
        ctx.fillStyle = 1;
        ctx.fillRect(5, 8, 10, 8);
        ctx.fillRect(200, 140, 10, 5);
    });
    frame(ctx => {
        ctx.fillStyle = 2;
        ctx.fillRect(20, 9, 14, 10);
        ctx.fillText('hover', 22, 31);
        ctx.fillStyle = 3;
        ctx.fillRect(170, 110, 28, 14);
        armPeakMarks(ctx);
        peakMarkSink(ctx)(176, 113, 2, 2);
        assert.equal(takePeakMarks().length, 1);
        armPeakMarks(null);
    });
    assert.deepEqual(live.calls.slice(0, 2), [[2, 5, 16, 14], [197, 137, 16, 11]]);
    frame();
    assert.ok(live.calls.length);
    frame();
    assert.deepEqual(live.calls, [], 'transparent to transparent issues no clear or paint');
    frame((ctx, tracker) => {
        tracker.markFull();
        ctx.fillStyle = 4;
        ctx.fillRect(0, 0, 320, 200);
    });
    frame();
    assert.deepEqual(live.calls, [[0, 0, 320, 200]]);
    frame(ctx => ctx.fillRect(0, 0, 320, 200));
    frame();
    assert.deepEqual(live.calls, [[0, 0, 320, 200]], 'viewport washes are recognized automatically');
});

test('DPR, backing size, replacement, abandoned frames and explicit resets require full clears', () => {
    const tracker = new OverlayDirtyTracker();
    let ctx = new RecordingContext();
    for (const change of [
        () => { ctx.canvas._claudeVilleDpr = 2; },
        () => { ctx.canvas.width++; },
        () => { ctx = new RecordingContext({ ...ctx.canvas }); },
        () => { tracker.begin(ctx, 320, 200); tracker.ctx.fillRect(13, 19, 2, 2); },
        () => tracker.reset(),
    ]) {
        tracker.begin(ctx, 320, 200);
        tracker.ctx.fillRect(4, 4, 20, 10);
        tracker.finish();
        change();
        ctx.calls.length = 0;
        tracker.begin(ctx, 320, 200);
        assert.deepEqual(ctx.calls[0], ['clearRect', 0, 0, ctx.canvas.width, ctx.canvas.height]);
        tracker.finish();
    }
});

test('overlay context loss drops old damage and the listener follows a replacement surface', () => {
    const tracker = new OverlayDirtyTracker();
    const ctx = new RecordingContext(Object.assign(new EventTarget(), { width: 320, height: 200 }));
    tracker.begin(ctx, 320, 200);
    tracker.finish();
    ctx.canvas.dispatchEvent(new Event('contextlost'));
    assert.equal(tracker.ctx, null);
    tracker.begin(ctx, 320, 200);
    assert.equal(ctx.calls.length, 2);
    const next = new RecordingContext();
    tracker.begin(next, 320, 200);
    ctx.canvas.dispatchEvent(new Event('contextlost'));
    assert.equal(tracker.ctx.canvas, next.canvas);
});

test('hybrid water drawn before PostFx clears alongside the later label pass', () => {
    const { renderer, overlay } = frameFixture();
    const stamp = { width: 8, height: 4 };
    renderer.postFx = { isActive: () => true, render: () => true };
    renderer.postFxFeed = { build() {
        renderer._canvasWater = { columnsLive: true, columns: { canvas: stamp, x: 16, y: 15, w: 8, h: 4 } };
        return null;
    } };
    renderer.buildingRenderer.drawLabels = ctx => ctx.fillRect(180, 30, 20, 10);
    renderWorldFrame(renderer);
    assert.ok(overlay.calls.some(row => row[0] === 'drawImage' && row.includes(stamp)));
    overlay.calls.length = 0;
    renderWorldFrame(renderer);
    assert.deepEqual(overlay.calls.filter(row => row[0] === 'clearRect'), [
        ['clearRect', 13, 12, 14, 10], ['clearRect', 177, 27, 26, 16],
    ]);
});

test('the frame keeps peak identity, repaints failed late marks and resets on throw, rescue and teardown', t => {
    installFrameCanvas(t);
    const { renderer, overlay } = frameFixture({ backend: 'webgpu' });
    renderer.gpuWorld.drawLateMarks = t.mock.fn(() => false);
    renderer.buildingRenderer.drawLabels = ctx => {
        assert.equal(ctx, renderer.overlayCtx);
        assert.notEqual(ctx, overlay);
        peakMarkSink(ctx)(110, 70, 3, 2);
    };
    assert.equal(renderWorldFrame(renderer), true);
    assert.equal(renderer.gpuWorld.drawLateMarks.mock.callCount(), 1);
    assert.ok(overlay.calls.some(([op, , , x]) => op === 'fillRect' && x === 110));
    renderer.buildingRenderer.drawLabels = ctx => {
        ctx.fillRect(12, 10, 2, 2);
        throw new Error('label failed');
    };
    assert.throws(() => renderWorldFrame(renderer), /label failed/);
    assert.equal(renderer.overlayCtx, overlay);
    assert.equal(peakMarkSink(overlay), null);
    renderer.buildingRenderer.drawLabels = ctx => ctx.fillRect(160, 100, 1, 1);
    const fullClear = ['clearRect', 0, 0, 320, 200];
    overlay.calls.length = 0;
    renderWorldFrame(renderer);
    assert.deepEqual(overlay.calls[0], fullClear);
    renderer.gpuWorld.render = () => false;
    overlay.calls.length = 0;
    renderWorldFrame(renderer);
    assert.ok(overlay.calls.slice(1).some(row => row[0] === 'clearRect' && row[3] === 320));
    releaseWorldFrameCaches(renderer);
    assert.equal(renderer._overlayDirtyTracker.ctx, null);
});

// A context whose style and transform behave, unlike RecordingContext's.
class StyledContext extends RecordingContext {
    canvas = { width: 320, height: 200, _claudeVilleDpr: 1 };
    globalCompositeOperation = 'source-over';
    shadowColor = 'rgba(0, 0, 0, 0)';
    shadowBlur = 0;
    shadowOffsetX = 0;
    shadowOffsetY = 0;
    lineWidth = 1;
    lineJoin = 'round';
    miterLimit = 10;
    font = '10px sans-serif';
    m = [1, 0, 0, 1, 0, 0];
    stack = [];
    get filter() { return 'none'; }
    set filter(value) {}
    save() { this.stack.push([this.m, this.shadowColor, this.shadowBlur, this.shadowOffsetX, this.shadowOffsetY, this.globalCompositeOperation]); }
    restore() {
        if (this.stack.length) [this.m, this.shadowColor, this.shadowBlur, this.shadowOffsetX, this.shadowOffsetY, this.globalCompositeOperation] = this.stack.pop();
    }
    setTransform(...m) { this.m = m.length === 6 ? m : [1, 0, 0, 1, 0, 0]; }
    getTransform() { this.reads = (this.reads || 0) + 1; const [a, b, c, d, e, f] = this.m; return { a, b, c, d, e, f }; }
    transform(a, b, c, d, e, f) {
        const [A, B, C, D, E, F] = this.m;
        this.m = [A * a + C * b, B * a + D * b, A * c + C * d, B * c + D * d, A * e + C * f + E, B * e + D * f + F];
    }
    translate(x, y) { this.transform(1, 0, 0, 1, x, y); }
    scale(x, y) { this.transform(x, 0, 0, y, 0, 0); }
    rotate(r) { this.transform(Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0); }
}

function damage(tracker, ctx, draw) {
    tracker.begin(ctx, 320, 200);
    draw(tracker.ctx);
    tracker.finish();
    return tracker.previous?.map(({ x0, y0, x1, y1 }) => [x0, y0, x1, y1]) ?? null;
}

test('finite text shadows grow the ink by their offset and blur, and stop with the style that cast them', () => {
    const ctx = new StyledContext();
    const tracker = new OverlayDirtyTracker();
    const speech = ({ blur = 0, x = 0, y = 0, color = 'rgba(8, 5, 4, 0.86)' }) => g => {
        g.shadowColor = color;
        g.shadowBlur = blur;
        g.shadowOffsetX = x;
        g.shadowOffsetY = y;
        g.fillText('hi', 100, 100);
    };
    const plain = damage(tracker, ctx, g => g.fillText('hi', 100, 100));
    assert.deepEqual(plain, [[96, 88, 116, 106]]);
    assert.deepEqual(damage(tracker, ctx, speech({ x: 1, y: 1 })), [[96, 88, 117, 107]], 'the 1 px speech shadow');
    assert.deepEqual(damage(tracker, ctx, speech({ x: -6, y: 3 })), [[90, 88, 116, 109]]);
    assert.deepEqual(damage(tracker, ctx, speech({ blur: 4, x: 1 })), [[91, 82, 123, 112]], 'three deviations of blur');
    assert.deepEqual(damage(tracker, ctx, speech({ blur: 4, color: 'rgba(0, 0, 0, 0)' })), plain, 'no ink, no reach');
    assert.equal(damage(tracker, ctx, speech({ x: Infinity })), null, 'an unbounded shadow is a full frame');
    ctx.shadowOffsetX = ctx.shadowOffsetY = 0;
    ctx.shadowColor = 'rgba(0, 0, 0, 0)';
    // `restore` takes the shadow back; the text after it is plain again.
    assert.deepEqual(damage(tracker, ctx, g => {
        g.save();
        speech({ x: 9, y: 9 })(g);
        g.restore();
        g.fillText('hi', 200, 100);
    }), [[96, 88, 125, 115], [196, 88, 216, 106]]);
    // A speech layer of many shadowed lines still clears by rectangle.
    const lines = damage(tracker, ctx, g => { for (let i = 0; i < 12; i++) speech({ x: 1, y: 1 })({ __proto__: g, fillText: (_, x) => g.fillText('line', 10 + (i % 4) * 75, 20 + (i % 3) * 60) }); });
    assert.equal(lines.length, 12);
});

test('the wrapper follows the transform itself, through every call that changes it', () => {
    const ctx = new StyledContext();
    const tracker = new OverlayDirtyTracker();
    const steps = [
        g => g.translate(40, 30),
        g => g.scale(2, 0.5),
        g => g.scale(-1, 1),
        g => g.rotate(0.4),
        g => g.transform(1, 0.2, 0.1, 1, 3, 4),
        g => g.save(),
        g => g.setTransform(1, 0, 0, 1, 90, 60),
        g => g.setTransform(),
        g => g.restore(),
        g => g.restore(), // one more than was saved
        g => g.translate(5, 5),
    ];
    for (let count = 1; count <= steps.length; count++) {
        ctx.m = [1, 0, 0, 1, 0, 0];
        const [got] = damage(tracker, ctx, g => {
            for (const step of steps.slice(0, count)) step(g);
            g.fillRect(10, 12, 20, 16);
        });
        const [a, b, c, d, e, f] = ctx.m;
        const corners = [[10, 12], [30, 12], [10, 28], [30, 28]].map(([x, y]) => [a * x + c * y + e, b * x + d * y + f]);
        const xs = corners.map(p => p[0]), ys = corners.map(p => p[1]);
        const near = (value, edge) => Math.abs(value - edge) <= 1;
        assert.ok(near(got[0], Math.max(0, Math.min(...xs) - 3)) && near(got[1], Math.max(0, Math.min(...ys) - 3))
            && near(got[2], Math.max(...xs) + 3) && near(got[3], Math.max(...ys) + 3), `step ${count}: ${got} for ${corners}`);
    }
    ctx.m = [1, 0, 0, 1, 0, 0];
    ctx.reads = 0;
    damage(tracker, ctx, g => { for (let i = 0; i < 50; i++) { g.save(); g.translate(i, 0); g.fillRect(5, 5, 4, 4); g.restore(); } });
    assert.equal(ctx.reads, 1, 'one matrix read per frame, none per paint');
});

test('two full frames in a row back off, each recheck samples once, and sparse ink returns to sparse clears', () => {
    const sparse = g => g.fillRect(10, 10, 8, 8);
    for (const [name, wash] of Object.entries({
        'three quarters of the area': g => g.fillRect(10, 10, 300, 170),
        'a viewport wash': g => g.fillRect(0, 0, 320, 200),
        'a Path2D fill': g => g.fill({}),
        'seventeen scattered marks': g => { for (let i = 0; i < 17; i++) g.fillRect((i % 6) * 50 + 10, Math.floor(i / 6) * 60 + 10, 4, 4); },
    })) {
        const ctx = new StyledContext();
        const tracker = new OverlayDirtyTracker();
        const tracked = [];
        const run = (frames, draw) => {
            for (let i = 0; i < frames; i++) {
                ctx.calls.length = 0;
                tracker.begin(ctx, 320, 200);
                tracked.push(tracker.ctx !== ctx);
                draw(tracker.ctx);
                tracker.finish();
            }
        };
        // One flash never stops the tracking.
        run(1, sparse);
        run(1, wash);
        run(2, sparse);
        run(1, wash);
        run(1, sparse);
        assert.ok(tracked.every(Boolean), `${name}: a flash`);
        assert.deepEqual(tracker.previous?.length, 1, name);
        tracked.length = 0;
        run(182, wash);
        const samples = tracked.flatMap((on, frame) => (on ? [frame] : []));
        assert.deepEqual(samples, [0, 1, 61, 121, 181], name);
        // The scene calms down: the next sample restores sparse clears.
        tracked.length = 0;
        run(62, sparse);
        assert.deepEqual(tracked.flatMap((on, frame) => (on ? [frame] : [])), [59, 60, 61], name);
        assert.deepEqual(ctx.calls[0], ['clearRect', 7, 7, 14, 14], `${name}: a sparse clear`);
    }
});

test('path calls on a frame already known to be full add no bounds', () => {
    const ctx = new StyledContext();
    const tracker = new OverlayDirtyTracker();
    tracker.begin(ctx, 320, 200);
    tracker.markFull();
    const touched = { valueOf() { throw new Error('bounds were computed'); } };
    tracker.ctx.beginPath();
    tracker.ctx.moveTo(touched, touched);
    tracker.ctx.lineTo(touched, touched);
    tracker.ctx.rect(touched, touched, 1, 1);
    tracker.finish();
    assert.equal(tracker.previous, null);
});

test('a context lost while the labels draw leaves the raw overlay on the renderer', () => {
    const { renderer, overlay } = frameFixture();
    overlay.canvas = Object.assign(new EventTarget(), { width: 320, height: 200 });
    const seen = [];
    let lose = false;
    renderer.buildingRenderer.drawLabels = ctx => {
        seen.push(ctx);
        if (lose) overlay.canvas.dispatchEvent(new Event('contextlost'));
        ctx.fillRect(20, 20, 4, 4);
    };
    renderWorldFrame(renderer);
    assert.equal(renderer.overlayCtx, overlay);
    lose = true;
    renderWorldFrame(renderer);
    assert.equal(renderer._overlayDirtyTracker.ctx, null, 'the tracker let go mid-frame');
    assert.equal(renderer.overlayCtx, overlay, 'no stale wrapper stays installed');
    lose = false;
    overlay.calls.length = 0;
    renderWorldFrame(renderer);
    assert.deepEqual(overlay.calls[0], ['clearRect', 0, 0, 320, 200]);
    assert.equal(renderer._overlayDirtyTracker.raw, overlay, 'the next frame wraps the context, not a wrapper');
    assert.equal(renderer.overlayCtx, overlay);
    assert.equal(new Set(seen).size, 2, 'one wrapper per tracking life');
    // A surface replaced mid-frame is the owner's to keep.
    const next = new RecordingContext();
    renderer.buildingRenderer.drawLabels = () => { renderer.overlayCtx = next; };
    renderWorldFrame(renderer);
    assert.equal(renderer.overlayCtx, next);
});

// Run explicitly on a browser host. CI's unit lane has no Chromium install.
test('native Canvas2D matches full clears across animated attention, speech and transformed ink', {
    skip: process.env.CLAUDEVILLE_OVERLAY_PIXELS !== '1',
}, async t => {
    const { startIsolatedServer } = await import('../smoke/support/isolated-server.mjs');
    const { launchChromium } = await import('../smoke/support/chromium.mjs');
    const server = await startIsolatedServer();
    t.after(() => server.stop());
    const browser = await launchChromium();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(server.baseUrl + '/src/presentation/character-mode/OverlayDirtyTracker.js');
    const mismatch = await page.evaluate(async () => {
        const { OverlayDirtyTracker } = await import('./OverlayDirtyTracker.js');
        const { layoutAttentionPlates, drawAttentionPlates } = await import('./AttentionPlates.js');
        const { armPeakMarks, peakMarkSink } = await import('./EffectStamps.js');
        const contexts = [true, false].map(enabled => ({
            tracker: new OverlayDirtyTracker(enabled),
            raw: document.createElement('canvas').getContext('2d', { willReadFrequently: true }),
        }));
        const camera = { zoom: 1, worldToScreen: (x, y) => ({ x, y }) };
        for (let i = 0; i < 16; i++) {
            const width = i < 8 ? 600 : 640;
            const dpr = i < 9 ? 1 : 2;
            const viewport = { width, height: 300 };
            const pixels = contexts.map(({ tracker, raw }) => {
                if (raw.canvas.width !== width * dpr) {
                    raw.canvas.width = width * dpr;
                    raw.canvas.height = 300 * dpr;
                }
                raw.setTransform(dpr, 0, 0, dpr, 0, 0);
                if (i === 11) tracker.reset(); // Canvas rescue
                tracker.begin(raw, width, 300);
                const ctx = tracker.ctx;
                if (i === 6) {
                    ctx.fillStyle = 'rgba(20,45,70,.45)';
                    ctx.fillRect(0, 0, width, 300);
                }
                if (i < 14) {
                    const sp = { x: 200 + i * 12, y: 196, hovered: i === 2, selected: i === 3,
                        agent: { id: 'smith', name: 'Smith', status: 'waiting_on_user' } };
                    const layout = layoutAttentionPlates(ctx, { sprites: [sp], viewport, camera, now: 10000 + 100 * i });
                    if (!layout.beacons.length) throw new Error('missing beacon');
                    drawAttentionPlates(ctx, layout);
                    ctx.save();
                    ctx.globalAlpha = 1 - i / 16;
                    ctx.translate(sp.x, sp.y);
                    ctx.rotate(i * 0.03);
                    ctx.fillStyle = 'navy';
                    ctx.fillRect(-6, -10, 12, 30);
                    ctx.font = '16px sans-serif';
                    ctx.fillText('Reading ' + i, 15, 12);
                    ctx.shadowColor = 'black';
                    ctx.shadowBlur = 2 + i % 5;
                    ctx.shadowOffsetX = i % 3;
                    ctx.shadowOffsetY = 4;
                    ctx.fillText('Shadow ' + i, 40, -30);
                    ctx.shadowColor = 'transparent';
                    ctx.beginPath();
                    ctx.arc(0, 0, 24 + i % 4, 0, 2 * Math.PI);
                    ctx.stroke();
                    ctx.restore();
                    armPeakMarks(ctx);
                    peakMarkSink(ctx)(sp.x, sp.y, 2, 1);
                    armPeakMarks(null);
                }
                if (i === 12) tracker.reset(); // aborted draw
                else tracker.finish();
                return raw.getImageData(0, 0, raw.canvas.width, raw.canvas.height).data;
            });
            const byte = pixels[0].findIndex((v, j) => v !== pixels[1][j]);
            if (byte !== -1) return { frame: i, byte };
        }
        return null;
    });
    assert.equal(mismatch, null);
});
