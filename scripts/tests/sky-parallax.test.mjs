import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';

import {
    HORIZON_CLOUD_IDS,
    HORIZON_RIDGE_LAYERS,
    SkyRenderer,
    authoredDeckLayerAlpha,
} from '../../claudeville/src/presentation/character-mode/SkyRenderer.js';
import {
    HORIZON_FAUNA_SPRITES,
    drawHorizonLife,
    horizonLifeSpriteDraws,
    horizonLifeStats,
} from '../../claudeville/src/presentation/character-mode/HorizonLife.js';
import { AUTHORED_DAY_SITE, createAtmosphereSnapshot } from '../../claudeville/src/presentation/character-mode/AtmosphereState.js';
import { applyGradeToRgb } from '../../claudeville/src/presentation/character-mode/GradeEvaluator.js';
import { HARBOR_OFFSHORE_SPRITE_BANDS } from '../../claudeville/src/presentation/character-mode/HarborLayout.js';

const SPRITES_ROOT = new URL('../../claudeville/assets/sprites/', import.meta.url);

function readSpritePng(relPath) {
    return PNG.sync.read(readFileSync(new URL(relPath, SPRITES_ROOT)));
}

// Minimal pixel-backed offscreen canvas mock supporting drawImage + getImageData/putImageData
// so SkyRenderer's 3-course recoloring and HorizonLife's overlay grading execute faithfully in Node.
function installPixelDocument() {
    const prev = globalThis.document;
    const prevMatrix = globalThis.DOMMatrix;
    globalThis.DOMMatrix = class DOMMatrix {
        constructor(init) { this.init = init; }
    };
    globalThis.document = {
        createElement(tag) {
            assert.equal(tag, 'canvas');
            const canvas = {
                width: 0,
                height: 0,
                _data: null,
                getContext() {
                    return {
                        imageSmoothingEnabled: true,
                        globalAlpha: 1,
                        globalCompositeOperation: 'source-over',
                        fillStyle: '#000000',
                        save() {},
                        restore() {},
                        beginPath() {},
                        rect() {},
                        clip() {},
                        clearRect() {},
                        setTransform() {},
                        fillRect() {},
                        createPattern() { return { setTransform() {} }; },
                        createImageData(w, h) {
                            return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
                        },
                        drawImage(src, dx = 0, dy = 0, dw = src.width, dh = src.height) {
                            if (!canvas.width || !canvas.height) return;
                            const srcData = src._data || src.data;
                            if (!srcData) return;
                            const out = canvas._data && canvas._data.length === canvas.width * canvas.height * 4
                                ? canvas._data
                                : (canvas._data = new Uint8ClampedArray(canvas.width * canvas.height * 4));
                            const w = Math.max(1, dw | 0);
                            const h = Math.max(1, dh | 0);
                            for (let y = 0; y < h; y++) {
                                const sy = Math.min(src.height - 1, Math.floor((y * src.height) / h));
                                const ty = dy + y;
                                if (ty < 0 || ty >= canvas.height) continue;
                                for (let x = 0; x < w; x++) {
                                    const sx = Math.min(src.width - 1, Math.floor((x * src.width) / w));
                                    const tx = dx + x;
                                    if (tx < 0 || tx >= canvas.width) continue;
                                    const si = (sy * src.width + sx) * 4;
                                    const di = (ty * canvas.width + tx) * 4;
                                    out[di] = srcData[si];
                                    out[di + 1] = srcData[si + 1];
                                    out[di + 2] = srcData[si + 2];
                                    out[di + 3] = srcData[si + 3];
                                }
                            }
                        },
                        getImageData(x, y, w, h) {
                            const data = canvas._data && canvas._data.length === w * h * 4
                                ? new Uint8ClampedArray(canvas._data)
                                : new Uint8ClampedArray(w * h * 4);
                            return { width: w, height: h, data };
                        },
                        putImageData(img) {
                            canvas._data = new Uint8ClampedArray(img.data);
                        },
                    };
                },
            };
            return canvas;
        },
    };
    return () => {
        if (prev === undefined) delete globalThis.document;
        else globalThis.document = prev;
        if (prevMatrix === undefined) delete globalThis.DOMMatrix;
        else globalThis.DOMMatrix = prevMatrix;
    };
}

function makeRecordingCtx() {
    const ops = [];
    const ctx = {
        ops,
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        imageSmoothingEnabled: true,
        fillStyle: '',
        save() { ops.push({ op: 'save' }); },
        restore() { ops.push({ op: 'restore' }); },
        beginPath() {},
        rect(x, y, w, h) { ops.push({ op: 'rect', x, y, w, h }); },
        clip() { ops.push({ op: 'clip' }); },
        translate(x, y) { ops.push({ op: 'translate', x, y }); },
        scale(x, y) { ops.push({ op: 'scale', x, y }); },
        createPattern() { return { setTransform() {} }; },
        fillRect(x, y, w, h) { ops.push({ op: 'fillRect', x, y, w, h, alpha: this.globalAlpha }); },
        drawImage(...args) {
            ops.push({
                op: 'drawImage',
                img: args[0],
                args,
                alpha: this.globalAlpha,
                comp: this.globalCompositeOperation,
                smooth: this.imageSmoothingEnabled,
            });
        },
    };
    return ctx;
}

function makeThreeCourseFixture(width, height) {
    const data = new Uint8ClampedArray(width * height * 4);
    const levels = [64, 154, 255];
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * 4;
            if (y < 2) continue;
            const v = levels[Math.min(2, Math.floor((y / height) * 3))];
            data[idx] = v;
            data[idx + 1] = v;
            data[idx + 2] = v;
            data[idx + 3] = 255;
        }
    }
    return { width, height, _data: data };
}

test('horizon ridge and cloud PNGs are seamless 3-course binary-alpha luminance strips', () => {
    const expected = [
        ['atmosphere/atmosphere.horizon.ridge.far.png', 512, 64],
        ['atmosphere/atmosphere.horizon.ridge.near.png', 512, 48],
        ['atmosphere/atmosphere.horizon.clouds.far.png', 512, 48],
        ['atmosphere/atmosphere.horizon.clouds.mid.png', 512, 64],
        ['atmosphere/atmosphere.horizon.clouds.near.png', 512, 72],
    ];
    for (const [rel, w, h] of expected) {
        const png = readSpritePng(rel);
        assert.equal(png.width, w, `${rel} width`);
        assert.equal(png.height, h, `${rel} height`);
        const lumas = new Set();
        let opaque = 0;
        for (let i = 0; i < png.data.length; i += 4) {
            const a = png.data[i + 3];
            assert.ok(a === 0 || a === 255, `${rel} binary alpha`);
            if (a === 0) continue;
            opaque++;
            assert.equal(png.data[i], png.data[i + 1], `${rel} neutral grey R=G`);
            assert.equal(png.data[i], png.data[i + 2], `${rel} neutral grey R=B`);
            lumas.add(png.data[i]);
        }
        assert.ok(opaque > 1000, `${rel} has foreground silhouette`);
        assert.deepEqual([...lumas].sort((a, b) => a - b), [64, 154, 255], `${rel} exact 3 courses`);
        let seamDiff = 0;
        for (let y = 0; y < h; y++) {
            const lo = (y * w) * 4;
            const ro = (y * w + w - 1) * 4;
            if (png.data[lo + 3] !== png.data[ro + 3] || png.data[lo] !== png.data[ro]) seamDiff++;
        }
        assert.equal(seamDiff, 0, `${rel} seamless seamDiffPx === 0`);
    }
});

test('re-authored auroras, moons, far shores, and far-sea wildlife match exact contracts', () => {
    const auroraExpected = new Map([
        ['134,216,162', 217],
        ['79,176,138', 178],
        ['47,130,128', 140],
        ['69,92,150', 115],
        ['76,61,124', 89],
    ]);
    for (const phase of ['a', 'b', 'c']) {
        const png = readSpritePng(`atmosphere/atmosphere.aurora.${phase}.png`);
        assert.equal(png.width, 320);
        assert.equal(png.height, 96);
        const seen = new Set();
        for (let i = 0; i < png.data.length; i += 4) {
            const a = png.data[i + 3];
            if (a === 0) continue;
            const key = `${png.data[i]},${png.data[i + 1]},${png.data[i + 2]}`;
            assert.equal(auroraExpected.get(key), a, `aurora.${phase} exact course rgb+alpha ${key}`);
            seen.add(key);
        }
        assert.equal(seen.size, 5, `aurora.${phase} uses all 5 courses`);
    }

    for (const phase of ['crescent', 'half', 'gibbous']) {
        const png = readSpritePng(`atmosphere/atmosphere.moon.${phase}.cool.png`);
        assert.equal(png.width, 64);
        assert.equal(png.height, 64);
        const colors = new Set();
        for (let i = 0; i < png.data.length; i += 4) {
            const a = png.data[i + 3];
            assert.ok(a === 0 || a === 255, `moon.${phase} binary alpha`);
            if (a === 255) colors.add((png.data[i] << 16) | (png.data[i + 1] << 8) | png.data[i + 2]);
        }
        assert.ok(colors.size >= 6 && colors.size <= 48, `moon.${phase} palette count ${colors.size}`);
    }

    for (const [id, w, h, ax, ay] of [['prop.farShore.a', 248, 44, 124, 43], ['prop.farShore.b', 126, 31, 63, 30]]) {
        const png = readSpritePng(`props/${id}.png`);
        assert.equal(png.width, w);
        assert.equal(png.height, h);
        const bands = HARBOR_OFFSHORE_SPRITE_BANDS[id];
        for (let py = 0; py < h; py++) {
            for (let px = 0; px < w; px++) {
                const a = png.data[(py * w + px) * 4 + 3];
                assert.ok(a === 0 || a === 255, `${id} binary alpha`);
                if (a === 0) continue;
                const wx = px - ax + 0.5;
                const wy = py - ay + 0.5;
                assert.ok(
                    bands.some(([x0, x1, y0, y1]) => wx >= x0 && wx <= x1 && wy >= y0 && wy <= y1),
                    `${id} opaque pixel (${px},${py}) inside HARBOR_OFFSHORE_SPRITE_BANDS`,
                );
            }
        }
    }

    for (const spec of Object.values(HORIZON_FAUNA_SPRITES)) {
        const png = readSpritePng(`props/${spec.id}.png`);
        assert.equal(png.width, spec.frameW * spec.frames, `${spec.id} strip width`);
        assert.equal(png.height, spec.frameH, `${spec.id} strip height`);
        for (let i = 0; i < png.data.length; i += 4) {
            const a = png.data[i + 3];
            assert.ok(a === 0 || a === 255, `${spec.id} binary alpha`);
            if (a === 0) continue;
            const lin = c => {
                const s = c / 255;
                return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
            };
            const lum = 0.2126 * lin(png.data[i]) + 0.7152 * lin(png.data[i + 1]) + 0.0722 * lin(png.data[i + 2]);
            assert.ok(lum <= 0.70, `${spec.id} stays below Tier A luminance`);
        }
    }
});

test('SkyRenderer draws parallax horizon ridges before cloud deck, caches per (cell, palette), and honours C2 preimage', () => {
    const restoreDoc = installPixelDocument();
    try {
        const assetsMap = new Map([
            ['atmosphere.horizon.ridge.far', makeThreeCourseFixture(64, 16)],
            ['atmosphere.horizon.ridge.near', makeThreeCourseFixture(64, 12)],
            ['atmosphere.horizon.clouds.far', makeThreeCourseFixture(64, 12)],
            ['atmosphere.horizon.clouds.mid', makeThreeCourseFixture(64, 16)],
            ['atmosphere.horizon.clouds.near', makeThreeCourseFixture(64, 18)],
        ]);
        const assets = { has: id => assetsMap.has(id), get: id => assetsMap.get(id) };
        const sky = new SkyRenderer({ assets });
        const canvas = { width: 1280, height: 720 };
        const atmo = createAtmosphereSnapshot({
            now: new Date(2026, 9, 9, 18, 0),
            hourOverride: 18,
            weatherOverride: 'partly-cloudy',
            timelineMode: 'fixed',
            solarSite: AUTHORED_DAY_SITE,
        });

        // Verify draw order in full SkyRenderer.draw(): ridges draw BEFORE horizon deck.
        const order = [];
        const origRidges = sky._drawHorizonRidges.bind(sky);
        const origDeck = sky._drawHorizonDeck.bind(sky);
        sky._drawHorizonRidges = (...args) => { order.push('ridges'); return origRidges(...args); };
        sky._drawHorizonDeck = (...args) => { order.push('deck'); return origDeck(...args); };

        const ctx = makeRecordingCtx();
        const camera = { x: 0, y: 0, zoom: 1, worldToScreen: () => ({ x: 0, y: 240 }) };
        sky.draw(ctx, { canvas, camera, atmosphere: atmo, motionScale: 1, backdropGraded: true, timeMs: 0 });
        assert.deepEqual(order, ['ridges', 'deck']);
        assert.equal(sky.ridgeBakes, 2, 'far + near ridge baked once');
        assert.equal(sky.deckBakes, 1, 'authored cloud deck baked once');
        assert.equal(sky._deckAuthored, true, 'used NB3 cloud deck strips');

        // Pan camera horizontally -> zero rebakes (zero per-frame allocations) and parallax shifts differ!
        const ctxPan = makeRecordingCtx();
        sky._horizonY = 240;
        sky._drawHorizonRidges(ctxPan, { ...camera, x: 400 }, canvas, atmo);
        assert.equal(sky.ridgeBakes, 2, 'camera pan reuses cached ridge strips');
        const ridgeClip = ctxPan.ops.find(o => o.op === 'rect');
        assert.deepEqual(ridgeClip, { op: 'rect', x: 0, y: 0, w: 1280, h: 240 });
        const ridgeDraws = ctxPan.ops.filter(o => o.op === 'drawImage');
        const farDraws = ridgeDraws.filter(d => d.img.height === 16);
        const nearDraws = ridgeDraws.filter(d => d.img.height === 12);
        assert.ok(farDraws.length > 0 && nearDraws.length > 0);
        // Both sit flush on horizonY = 240: y + height === 240.
        assert.equal(farDraws[0].args[2] + farDraws[0].img.height, 240);
        assert.equal(nearDraws[0].args[2] + nearDraws[0].img.height, 240);
        // Parallax 0.015 vs 0.035 produces distinct horizontal scroll offsets at camX=400.
        assert.notEqual(farDraws[0].args[1], nearDraws[0].args[1]);
        assert.equal(HORIZON_RIDGE_LAYERS[0].parallax, 0.015);
        assert.equal(HORIZON_RIDGE_LAYERS[1].parallax, 0.035);

        // C2 preimage parity: ungraded canvas path (`_backdropGraded = false`) produces colors
        // whose graded output matches `_backdropGraded = true`!
        sky._backdropGraded = true;
        const gradedFinal = sky._ridgeColors(atmo, 'far');
        sky._backdropGraded = false;
        const preimage = sky._ridgeColors(atmo, 'far');
        for (let i = 0; i < 3; i++) {
            const roundTrip = applyGradeToRgb(preimage[i], atmo.lightGrade);
            for (let c = 0; c < 3; c++) {
                assert.ok(
                    Math.abs(roundTrip[c] - gradedFinal[i][c]) <= 0.03,
                    `ridge course ${i} channel ${c} C2 round-trip`,
                );
            }
        }

        // Budget accounting + releaseCache cleanly drops ridge canvases.
        assert.ok(sky.getCanvasBudget().volatilePixels > 0);
        sky.releaseCache();
        assert.equal(sky.getCanvasBudget().volatilePixels, 0);
    } finally {
        restoreDoc();
    }
});

test('SkyRenderer cloud deck modulates coverage, freezes drift under reduced motion, and falls back when unloaded', () => {
    const restoreDoc = installPixelDocument();
    try {
        const assetsMap = new Map(HORIZON_CLOUD_IDS.map((id, i) => [id, makeThreeCourseFixture(64, 12 + i * 2)]));
        const sky = new SkyRenderer({ assets: { has: id => assetsMap.has(id), get: id => assetsMap.get(id) } });
        const canvas = { width: 1280, height: 720 };
        const camera = { x: 0, y: 0, zoom: 1, worldToScreen: () => ({ x: 0, y: 260 }) };
        const atmoBase = createAtmosphereSnapshot({
            now: new Date(2026, 6, 14, 12, 0),
            hourOverride: 12,
            weatherOverride: 'clear',
            timelineMode: 'fixed',
            solarSite: AUTHORED_DAY_SITE,
        });

        // Low coverage activates only far cloud deck; high coverage activates all 3 decks.
        assert.ok(authoredDeckLayerAlpha(0.10, 0.04) > 0);
        assert.equal(authoredDeckLayerAlpha(0.10, 0.20), 0);
        assert.ok(authoredDeckLayerAlpha(0.85, 0.45) === 1);

        sky._horizonY = 260;
        const ctxLow = makeRecordingCtx();
        sky._drawHorizonDeck(ctxLow, camera, canvas, { ...atmoBase, weather: { ...atmoBase.weather, cloudCover: 0.12 } }, 1000);
        const lowHeights = new Set(ctxLow.ops.filter(o => o.op === 'drawImage').map(o => o.img.height));
        assert.deepEqual([...lowHeights], [12], 'low coverage draws only far deck');

        const ctxHigh = makeRecordingCtx();
        sky._drawHorizonDeck(ctxHigh, camera, canvas, { ...atmoBase, weather: { ...atmoBase.weather, cloudCover: 0.90 } }, 1000);
        const highHeights = new Set(ctxHigh.ops.filter(o => o.op === 'drawImage').map(o => o.img.height));
        assert.deepEqual([...highHeights].sort((a, b) => a - b), [12, 14, 16], 'high coverage draws all 3 decks');

        // Reduced motion (timeMs = null) holds cloud deck X constant over time.
        const ctxRmA = makeRecordingCtx();
        const ctxRmB = makeRecordingCtx();
        const over = { ...atmoBase, weather: { ...atmoBase.weather, cloudCover: 0.80, windX: 0.9 } };
        sky._drawHorizonDeck(ctxRmA, camera, canvas, over, null);
        sky._drawHorizonDeck(ctxRmB, camera, canvas, over, null);
        assert.deepEqual(
            ctxRmA.ops.filter(o => o.op === 'drawImage').map(o => o.args[1]),
            ctxRmB.ops.filter(o => o.op === 'drawImage').map(o => o.args[1]),
            'reduced motion holds deck drift',
        );

        // Unloaded fallback uses procedural bakeDeckStrip cleanly.
        const fallbackSky = new SkyRenderer({ assets: null });
        fallbackSky._horizonY = 260;
        const ctxFallback = makeRecordingCtx();
        assert.equal(fallbackSky._drawHorizonDeck(ctxFallback, camera, canvas, over, 5000), true);
        assert.equal(fallbackSky._deckAuthored, false);
        assert.ok(ctxFallback.ops.some(o => o.op === 'drawImage'));
    } finally {
        restoreDoc();
    }
});

test('HorizonLife draws animated fauna strips when loaded and falls back to stamps when unloaded', () => {
    const faunaAssets = new Map([
        ['fauna.horizon.whale', { width: 192, height: 24 }],
        ['fauna.horizon.dolphins', { width: 144, height: 18 }],
        ['fauna.horizon.gulls', { width: 96, height: 16 }],
    ]);
    const whaleEvent = { kind: 'whale-spout', startMs: 0, endMs: 60000, seed: 0.2 };
    const dolphinEvent = { kind: 'dolphin-pod', startMs: 0, endMs: 60000, seed: 0.45 };
    const gullEvent = { kind: 'far-gull-wisp', startMs: 0, endMs: 10000, seed: 0.7 };

    // Verify all 3 wildlife kinds emit valid sprite frames across their timelines.
    const seenFrames = { 'whale-spout': new Set(), 'dolphin-pod': new Set(), 'far-gull-wisp': new Set() };
    const draws = [];
    for (const ev of [whaleEvent, dolphinEvent, gullEvent]) {
        const spec = HORIZON_FAUNA_SPRITES[ev.kind];
        for (let t = 0; t < ev.endMs; t += 150) {
            horizonLifeSpriteDraws(ev, t, draws);
            for (const d of draws) {
                assert.equal(d.spriteId, spec.id);
                assert.ok(d.frame >= 0 && d.frame < spec.frames);
                assert.ok(d.facing === 1 || d.facing === -1);
                seenFrames[ev.kind].add(d.frame);
            }
        }
        assert.equal(seenFrames[ev.kind].size, spec.frames, `${ev.kind} visits all ${spec.frames} frames`);
    }

    // With assets loaded: drawImage is used for wildlife, zero fillRects.
    const ctxLoaded = makeRecordingCtx();
    drawHorizonLife(ctxLoaded, {
        motionScale: 1,
        overlayCtx: null,
        assets: { get: id => faunaAssets.get(id) },
        _lastAtmosphere: { effectiveDate: new Date(9200), weather: { type: 'clear', windX: 0.2 } },
        ambientEvents: { rare: whaleEvent, occasional: dolphinEvent, frequent: gullEvent },
    });
    assert.ok(ctxLoaded.ops.some(o => o.op === 'drawImage'), 'draws sprite frames when assets loaded');
    assert.equal(ctxLoaded.ops.filter(o => o.op === 'fillRect').length, 0, 'no fallback fillRects when sprite loaded');
    assert.ok(horizonLifeStats.stamps > 0);

    // Reduced motion draws nothing even with assets loaded.
    const ctxRm = makeRecordingCtx();
    drawHorizonLife(ctxRm, {
        motionScale: 0,
        overlayCtx: null,
        assets: { get: id => faunaAssets.get(id) },
        _lastAtmosphere: { effectiveDate: new Date(9200), weather: { type: 'clear', windX: 0.2 } },
        ambientEvents: { rare: whaleEvent },
    });
    assert.equal(ctxRm.ops.length, 0, 'reduced motion draws nothing');

    // Without assets loaded: falls back to fillRect pixel stamps cleanly.
    const ctxFallback = makeRecordingCtx();
    drawHorizonLife(ctxFallback, {
        motionScale: 1,
        overlayCtx: null,
        assets: null,
        _lastAtmosphere: { effectiveDate: new Date(9200), weather: { type: 'clear', windX: 0.2 } },
        ambientEvents: { rare: whaleEvent },
    });
    assert.ok(ctxFallback.ops.some(o => o.op === 'fillRect'), 'falls back to pixel stamps when assets unloaded');
    assert.equal(ctxFallback.ops.filter(o => o.op === 'drawImage').length, 0);
});
