import { releaseOcclusionFrame, resolveSceneCategoryOcclusion } from '../../claudeville/src/presentation/character-mode/DrawablePass.js';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    CANVAS_BUDGET,
    effectiveCanvasDpr,
    resolveFxView,
    gpuResourceAccounting,
    unifiedRendererResourceAccounting,
} from '../../claudeville/src/presentation/character-mode/CanvasBudget.js';
import { displayPixelZoomSteps } from '../../claudeville/src/presentation/character-mode/Camera.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { SkyRenderer } from '../../claudeville/src/presentation/character-mode/SkyRenderer.js';

test('idle water canvases count toward the volatile budget and release on suspension', () => {
    const recycled = { width: 384, height: 192 };
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        _canvasWater: { canvasPool: [recycled] },
        _screenDpr: () => 1,
        _releaseTerrainArtifactWork() {},
        getTerrainCacheDiagnostics: () => null,
        getWorldPerformanceDiagnostics: () => null,
    });
    assert.equal(renderer.getCanvasBudget().volatile.idleWaterChunks, 384 * 192);
    renderer.releaseVolatileCaches();
    assert.equal(recycled.width * recycled.height, 0);
    assert.equal(renderer.getCanvasBudget().volatile.idleWaterChunks, 0);
});

test('water release counts and releases active chunks, layers, and pooled canvases once', () => {
    const makeCanvas = () => ({
        _width: 4, height: 8, releases: 0,
        get width() { return this._width; },
        set width(value) { this._width = value; if (value === 0) this.releases++; },
    });
    const [deep, body, lift, shade, pendingCap, overlay, path, sun, glow, columns, idle, ocean] =
        Array.from({ length: 12 }, makeCanvas);
    const cap = { bodyCanvas: body, liftCanvas: lift, shadeCanvas: shade, bodyKey: 'baked' };
    const state = {
        chunks: new Map([['deep', { canvas: deep }]]),
        caps: new Map([['cap', cap]]),
        nextCaps: new Map([['next', { bodyCanvas: pendingCap }]]),
        seaCanvasChunks: new Set([cap]),
        canvasPool: [idle, body, idle],
        overlay: { canvas: overlay }, path: { canvas: path }, sun: { canvas: sun },
        glow: { canvas: glow }, columns: { canvas: columns },
        overlayValid: true, glowDraw: true, columnsLive: true, pathPostGrade: true,
        sunKey: 'baked', pathKey: 'baked', columnKey: 'baked',
    };
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        _canvasWater: state,
        _outerOcean: { strip: ocean, key: 'ocean', spec: { palette: {} } },
        _screenDpr: () => 1,
        _releaseTerrainArtifactWork() {},
        getTerrainCacheDiagnostics: () => null,
        getWorldPerformanceDiagnostics: () => null,
    });
    const before = renderer.getCanvasBudget();
    assert.equal(before.volatile.activeWaterLayers, 10 * 32);
    assert.equal(before.volatile.idleWaterChunks, 32);
    assert.equal(before.volatile.outerOcean, 32);
    assert.equal(before.resources.canvasBytes, 12 * 32 * 4);
    renderer.releaseVolatileCaches();
    for (const canvas of [deep, body, lift, shade, pendingCap, overlay, path, sun, glow, columns, idle, ocean]) {
        assert.equal(canvas.width * canvas.height, 0);
        assert.equal(canvas.releases, 1);
    }
    assert.equal(cap.bodyCanvas, null);
    assert.equal(cap.bodyKey, '');
    assert.equal(state.seaCanvasChunks.size, 0);
    assert.equal(state.overlayValid, false);
    assert.equal(state.pathPostGrade, false);
    assert.equal(state.glowDraw, false);
    assert.equal(state.sunKey, '');
    assert.equal(state.columnForceFull, true);
    assert.deepEqual(renderer._outerOcean, { strip: null, key: '', spec: null });
    assert.equal(renderer.getCanvasBudget().volatilePixels, 0);
});

test('sky stamp canvases are counted and released through the same inventory', () => {
    const stamp = () => ({ width: 4, height: 8 });
    const [plate, frame, sun, godray, moon, umbra, bloodMoon, glow, deck, rainbow, bow, aurora, sheen] =
        Array.from({ length: 13 }, stamp);
    const sky = Object.assign(Object.create(SkyRenderer.prototype), {
        cache: plate, _frameCache: frame, _sunStamp: { canvas: sun }, _godrayStamp: { canvas: godray },
        _codeMoonStamp: { canvas: moon }, _umbraStamp: { canvas: umbra }, _bloodMoon: { canvas: bloodMoon },
        _glowStamps: new Map([['glow', glow], ['alias', glow]]), _deck: [deck],
        _rainbowStamp: { canvas: rainbow }, _seaBow: { canvas: bow },
        _nightSky: { *canvases() { yield aurora; } }, _sheen: { ribbons: [{ stamps: [sheen] }] },
    });
    assert.equal(sky.getCanvasBudget().volatilePixels, 13 * 32);
    sky.releaseCache();
    for (const canvas of [plate, frame, sun, godray, moon, umbra, bloodMoon, glow, deck, rainbow, bow, aurora, sheen]) {
        assert.equal(canvas.width * canvas.height, 0);
    }
    assert.equal(sky.getCanvasBudget().volatilePixels, 0);
});

test('GPU accounting names and sums textures, attachments, and buffers once', () => {
    const resources = gpuResourceAccounting({
        textures: { source: 400, waterMask: 100 },
        attachments: { sceneColor: 400, bloom: 50 },
        buffers: { vertices: 32 },
    });
    assert.deepEqual(resources.groupTotals, {
        textures: 500,
        attachments: 450,
        buffers: 32,
    });
    assert.equal(resources.totalBytes, 982);
});

test('unified accounting combines RGBA canvas pixels with GPU byte ownership', () => {
    const gpu = gpuResourceAccounting({ textures: { source: 1024 } });
    const resources = unifiedRendererResourceAccounting({
        visibleCanvasPixels: 100,
        volatileCanvasPixels: 50,
        retainedCanvasPixels: 25,
        gpu,
    });
    assert.equal(resources.canvasBytes, 175 * 4);
    assert.equal(resources.gpuBytes, 1024);
    assert.equal(resources.totalBytes, 1724);
    assert.equal(resources.budgetBytes, CANVAS_BUDGET.maxUnifiedRendererBytes);
});

// Viewports a desktop operator actually produces, paired with the device pixel
// ratios macOS/Windows report (browser zoom makes the ratio fractional).
const VIEWPORTS = [
    [1040, 746], [1488, 946], [1690, 1075], [1808, 1098],
    [2320, 1386], [2768, 1638], [3800, 2100],
];
const DEVICE_RATIOS = [0.5, 0.8, 1, 1.1, 1.25, 1.5, 2, 2.5, 3];

test('backing DPR always divides the device ratio by a whole number', () => {
    for (const ratio of DEVICE_RATIOS) {
        for (const [width, height] of VIEWPORTS) {
            const dpr = effectiveCanvasDpr(width, height, ratio);
            const upscale = ratio / dpr;
            assert.ok(dpr > 0, `non-positive dpr ${dpr} at ${width}x${height}@${ratio}`);
            assert.ok(
                Math.abs(upscale - Math.round(upscale)) < 1e-9,
                `device upscale ${upscale} is fractional at ${width}x${height}@${ratio}`,
            );
            assert.ok(Math.round(upscale) >= 1, `backing exceeds device grid at ${width}x${height}@${ratio}`);
        }
    }
});

test('backing DPR is device-native until the per-surface budget runs out', () => {
    // 1690x1075 CSS (a Retina laptop viewport) fits 4x its pixels; 2320x1386
    // (a 5K desktop viewport) does not, so it drops exactly one rung.
    assert.equal(effectiveCanvasDpr(1690, 1075, 2), 2);
    assert.equal(effectiveCanvasDpr(2320, 1386, 2), 1);
    assert.equal(effectiveCanvasDpr(1488, 946, 1), 1);
});

test('the chosen rung is the largest one that fits the per-surface budget', () => {
    for (const ratio of DEVICE_RATIOS) {
        for (const [width, height] of VIEWPORTS) {
            const dpr = effectiveCanvasDpr(width, height, ratio);
            const divisor = Math.round(ratio / dpr);
            const backingPixels = width * dpr * height * dpr;
            if (divisor === 1) {
                // Native: nothing coarser was needed.
                assert.ok(
                    backingPixels <= CANVAS_BUDGET.maxMainCanvasPixels + 1,
                    `native rung is over budget at ${width}x${height}@${ratio}`,
                );
                continue;
            }
            assert.ok(
                backingPixels <= CANVAS_BUDGET.maxMainCanvasPixels + 1,
                `${Math.round(backingPixels)} px over budget at ${width}x${height}@${ratio}`,
            );
            // The rung above must genuinely not fit, or we gave up sharpness
            // that was affordable.
            const finer = ratio / (divisor - 1);
            assert.ok(
                width * finer * height * finer > CANVAS_BUDGET.maxMainCanvasPixels,
                `rung ${finer} would have fit at ${width}x${height}@${ratio}`,
            );
        }
    }
});

// App sizes the backing store as round(css x dpr); the browser then maps it
// onto css x deviceDpr physical pixels, and THAT ratio is what the
// nearest-neighbour upscale uses. At a whole device ratio it is exactly the
// divisor. At a fractional one, rounding the backing dimension by up to half a
// backing pixel skews it by at most `divisor / 2` device pixels across the
// whole axis — one seam at worst, never the per-pixel shredding that a
// fractional backing DPR produced.
test('rounded backing dimensions still map onto a whole device-pixel block', () => {
    for (const ratio of DEVICE_RATIOS) {
        for (const [width, height] of VIEWPORTS) {
            const dpr = effectiveCanvasDpr(width, height, ratio);
            const divisor = Math.round(ratio / dpr);
            for (const cssSize of [width, height]) {
                const backing = Math.round(cssSize * dpr);
                const scale = (cssSize * ratio) / backing;
                const drift = Math.abs(scale - Math.round(scale)) * backing;
                const allowed = Number.isInteger(cssSize * ratio) && Number.isInteger(cssSize * dpr)
                    ? 1e-9
                    : divisor / 2 + 1e-9;
                assert.ok(
                    drift <= allowed,
                    `${cssSize}px @${ratio} drifts ${drift.toFixed(3)} device px (allowed ${allowed})`,
                );
            }
        }
    }
});

test('a nonsense device ratio falls back to 1 instead of hanging', () => {
    for (const bogus of [Infinity, -Infinity, NaN, 0, -2, undefined, null, 'x']) {
        const dpr = effectiveCanvasDpr(1488, 946, bogus);
        assert.ok(Number.isFinite(dpr) && dpr > 0, `bad ratio ${bogus} produced ${dpr}`);
        assert.equal(dpr, 1);
    }
});

test('every resting zoom tier lands on a whole backing pixel', () => {
    for (const ratio of DEVICE_RATIOS) {
        for (const [width, height] of VIEWPORTS) {
            const dpr = effectiveCanvasDpr(width, height, ratio);
            const steps = displayPixelZoomSteps(dpr);
            assert.equal(steps.length, 3);
            let previous = 0;
            for (const step of steps) {
                const backingScale = step * dpr;
                assert.ok(
                    Math.abs(backingScale - Math.round(backingScale)) < 1e-9,
                    `zoom ${step} at dpr ${dpr} covers ${backingScale} backing px`,
                );
                assert.ok(step > previous, `zoom tiers not increasing at dpr ${dpr}`);
                previous = step;
            }
        }
    }
});

test('zoom tiers stay the canonical [1, 2, 3] at whole device ratios', () => {
    assert.deepEqual([...displayPixelZoomSteps(1)], [1, 2, 3]);
    assert.deepEqual([...displayPixelZoomSteps(2)], [1, 2, 3]);
    // Below 1 the historical 1/dpr widening still applies.
    assert.deepEqual([...displayPixelZoomSteps(0.5)], [2, 4, 6]);
});

test('frame, lighting, wall and material canvases count and shrink on volatile release', () => {
    const surfaces = Array.from({ length: 10 }, () => ({ width: 8, height: 4 }));
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        _screenDpr: () => 1,
        _releaseTerrainArtifactWork() {},
        getTerrainCacheDiagnostics: () => null,
        getWorldPerformanceDiagnostics: () => null,
        _hazeField: { canvas: surfaces[0] }, _canvasPuddleLayer: { canvas: surfaces[1] },
        _seaFretBanks: { canvas: surfaces[2] }, _fastVignetteStamp: surfaces[3],
        _poolLayer: surfaces[4], _poolShadeLayer: surfaces[5],
        _wallPaintCache: new Map([['wall', { albedo: surfaces[6], surface: surfaces[7] }]]),
        _gpuPackedMaterialSidecars: new Map([['packed', { canvas: surfaces[8] }]]),
        _gpuTerrainMaterialSidecar: { canvas: surfaces[9] },
        _thoughtCrowns: new Map([['mask', {}]]), _attentionState: {}, _attentionLayout: {},
    });
    assert.equal(renderer.getCanvasBudget().volatilePixels, 320);
    renderer.releaseVolatileCaches();
    assert.equal(renderer.getCanvasBudget().volatilePixels, 0);
    assert.ok(surfaces.every(canvas => !canvas.width && !canvas.height));
    assert.equal(renderer._thoughtCrowns.size, 0);
    assert.equal(renderer._attentionState, null);
    assert.equal(renderer._attentionLayout, null);
});

test('occlusion scratch is released only by its current renderer', () => {
    const sprites = {};
    const frame = resolveSceneCategoryOcclusion({ sprites, propDrawables: [{ drawFn() {} }] });
    releaseOcclusionFrame({});
    assert.equal(frame.sprites, sprites);
    assert.equal(frame.consumed, false);
    releaseOcclusionFrame(sprites);
    assert.equal(frame.sprites, null);
    assert.equal(frame.propDrawables, null);
    assert.equal(frame.consumed, true);
});

test('FX coverage stays constant and phase aligned for signed offsets and odd sizes', () => {
    const input = { width: 2466, height: 1352, dpr: 1, zoom: 2, eligible: true };
    assert.deepEqual(resolveFxView(input), {
        nativeWidth: 2466, nativeHeight: 1352, width: 1234, height: 677, divisor: 2, scale: 0.5, padX: 0, padY: 0,
    });
    for (const zoom of [2, 3, 4]) for (const dpr of [1, 2, 3]) for (let o = -17; o <= 17; o++) {
        const view = resolveFxView({ ...input, height: 1351, zoom, dpr, offsetX: o / dpr, offsetY: -o / dpr });
        for (const [pad, size, native, offset] of [[view.padX, view.width, 2466, o], [view.padY, view.height, 1351, -o]]) {
            assert.ok(pad >= 0 && pad < zoom);
            assert.ok(Number.isInteger((offset + pad) / zoom));
            assert.equal(size, Math.ceil((native + zoom - 1) / zoom));
            assert.ok(size * zoom - pad >= native);
        }
    }
});

test('FX stays native on fractional DPR or zoom and outside eligible resident frames', () => {
    const input = { width: 1217, height: 811, zoom: 2, dpr: 1, offsetX: -3, offsetY: 5, eligible: true };
    for (const options of [{ dpr: 1.25 }, { dpr: 0.5 }, { dpr: 0 }, { zoom: 1 }, { zoom: 2.5 }, { eligible: false }]) {
        assert.deepEqual(resolveFxView({ ...input, ...options }), {
            nativeWidth: 1217, nativeHeight: 811, width: 1217, height: 811, divisor: 1, scale: 1, padX: 0, padY: 0,
        });
    }
});
