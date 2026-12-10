import test from 'node:test';
import assert from 'node:assert/strict';
import { blankPng, setPx } from '../sprites/lib/png.mjs';
import {
    alphaBounds,
    applySelectiveInk,
    cleanIsolatedIslands,
    detectPixelGrid,
    extractActionStripFrames,
    extractSurgicalOverlay,
    finishCutaway,
    finishFaunaSheet,
    finishHorizonBand,
    finishMedallion,
    finishNineSlice,
    finishPortrait,
    finishVegetation,
    inspectArtGateMetrics,
    paletteFromHexList,
    prepareCanvas,
    prepareCutawayCanvas,
    quantizePng,
    resolveCutawaySpec,
    resolvePalette,
    unzoomPng,
} from '../sprites/finish-nb3.mjs';

function paintRect(png, x0, y0, w, h, rgb, a = 255) {
    for (let y = y0; y < y0 + h; y++) {
        for (let x = x0; x < x0 + w; x++) setPx(png, x, y, rgb, a);
    }
}

function upscaleInteger(src, scale, ox = 0, oy = 0, outW = src.width * scale + ox, outH = src.height * scale + oy) {
    const out = blankPng(outW, outH);
    for (let y = 0; y < src.height; y++) {
        for (let x = 0; x < src.width; x++) {
            const si = (y * src.width + x) * 4;
            if (src.data[si + 3] === 0) continue;
            const rgb = [src.data[si], src.data[si + 1], src.data[si + 2]];
            paintRect(out, ox + x * scale, oy + y * scale, scale, scale, rgb, src.data[si + 3]);
        }
    }
    return out;
}

test('detectPixelGrid recovers integer macro-pixel scale and sub-pixel phase', () => {
    const small = blankPng(24, 24);
    const c1 = [83, 111, 147];
    const c2 = [138, 99, 55];
    const c3 = [6, 4, 2];
    for (let y = 2; y < 22; y++) {
        for (let x = 2; x < 22; x++) {
            const isEdge = x === 2 || y === 2 || x === 21 || y === 21;
            const rgb = isEdge ? c3 : ((x + y) % 2 === 0 ? c1 : c2);
            setPx(small, x, y, rgb, 255);
        }
    }
    const big = upscaleInteger(small, 4, 2, 1, 100, 100);
    const grid = detectPixelGrid(big, { minScale: 2, maxScale: 10 });
    assert.equal(grid.scale, 4);
    assert.equal(grid.ox, 2);
    assert.equal(grid.oy, 1);
    assert.equal(grid.avgDev, 0);

    const recovered = unzoomPng(big, { scale: grid.scale, ox: grid.ox, oy: grid.oy });
    assert.equal(recovered.width, 24);
    assert.equal(recovered.height, 24);
    for (let y = 2; y < 22; y++) {
        for (let x = 2; x < 22; x++) {
            const si = (y * 24 + x) * 4;
            const ri = (y * 24 + x) * 4;
            assert.deepEqual(
                [recovered.data[ri], recovered.data[ri + 1], recovered.data[ri + 2], recovered.data[ri + 3]],
                [small.data[si], small.data[si + 1], small.data[si + 2], 255],
            );
        }
    }
});

test('quantizePng snaps to palette and enforces optional maxTierAShare cap', () => {
    const pal = paletteFromHexList(['#060402', '#42567f', '#686a72', '#ffe9b8']);
    const img = blankPng(10, 10);
    // 50 bright Tier-A pixels + 50 mid slate pixels
    paintRect(img, 0, 0, 10, 5, [255, 232, 180]);
    paintRect(img, 0, 5, 10, 5, [68, 88, 130]);

    const uncapped = quantizePng(img, pal);
    const mUncapped = inspectArtGateMetrics(uncapped.png);
    assert.equal(mUncapped.semiAlphaPct, 0);
    assert.equal(mUncapped.tierAPct, 50);

    const capped = quantizePng(img, pal, { maxTierAShare: 0.05 });
    const mCapped = inspectArtGateMetrics(capped.png);
    assert.ok(mCapped.tierAPct <= 5.0, `expected Tier-A <= 5%, got ${mCapped.tierAPct}%`);
    assert.ok(mCapped.uniqueColors <= 4);
});

test('applySelectiveInk inks only un-inked exterior pixels and cleanIsolatedIslands drops specks', () => {
    const img = blankPng(12, 12);
    paintRect(img, 2, 2, 6, 6, [140, 139, 138]);
    setPx(img, 10, 10, [140, 139, 138]); // 1px isolated speck

    const cleaned = cleanIsolatedIslands(img, { minSize: 3 });
    assert.equal(cleaned.data[(10 * 12 + 10) * 4 + 3], 0);
    assert.equal(cleaned.data[(4 * 12 + 4) * 4 + 3], 255);

    const inked = applySelectiveInk(cleaned);
    // Exterior pixel becomes #060402; interior stays unchanged.
    assert.deepEqual([...inked.data.subarray((2 * 12 + 2) * 4, (2 * 12 + 2) * 4 + 4)], [6, 4, 2, 255]);
    assert.deepEqual([...inked.data.subarray((4 * 12 + 4) * 4, (4 * 12 + 4) * 4 + 4)], [140, 139, 138, 255]);
});

test('extractSurgicalOverlay verifies zero shift and isolates only multi-pixel additions', () => {
    const base = blankPng(40, 40);
    paintRect(base, 4, 4, 32, 32, [77, 79, 90]);
    const edited = blankPng(40, 40);
    base.data.copy(edited.data);
    // Add a 6x6 crimson banner (36px >= 25px) + 2 isolated 1px outline noise pixels.
    paintRect(edited, 16, 12, 6, 6, [164, 70, 63]);
    setPx(edited, 4, 4, [200, 200, 200]);
    setPx(edited, 35, 35, [200, 200, 200]);

    const res = extractSurgicalOverlay(edited, base, { deltaEThreshold: 0.05, minComponentPx: 25 });
    assert.deepEqual(res.shift, { dx: 0, dy: 0 });
    assert.equal(res.alphaMismatchCount, 0);
    assert.deepEqual(res.componentSizes, [36]);
    // Noise pixels must be excluded from the extracted overlay; banner pixels included.
    assert.equal(res.overlayPng.data[(4 * 40 + 4) * 4 + 3], 0);
    assert.equal(res.overlayPng.data[(14 * 40 + 18) * 4 + 3], 255);
    // Composite keeps untouched base pixel byte-exact.
    assert.deepEqual([...res.compositePng.data.subarray((4 * 40 + 4) * 4, (4 * 40 + 4) * 4 + 4)], [77, 79, 90, 255]);
    assert.deepEqual([...res.compositePng.data.subarray((14 * 40 + 18) * 4, (14 * 40 + 18) * 4 + 4)], [164, 70, 63, 255]);
});

test('prepareCanvas pads onto a 1024x1024 integer-locked canvas for edit and quad-sheet modes', () => {
    const building = blankPng(256, 232);
    paintRect(building, 10, 10, 40, 40, [83, 111, 147]);
    const prepEdit = prepareCanvas(building, { mode: 'edit' });
    assert.equal(prepEdit.png.width, 1024);
    assert.equal(prepEdit.png.height, 1024);
    assert.equal(prepEdit.scale, 4);
    assert.equal(prepEdit.padX, 0);
    assert.equal(prepEdit.padY, 12);

    const cell = blankPng(92, 92);
    paintRect(cell, 30, 20, 32, 54, [138, 29, 52]);
    const prepQuad = prepareCanvas(cell, { mode: 'quad-sheet', cellPad: 128 });
    assert.equal(prepQuad.png.width, 1024);
    assert.equal(prepQuad.png.height, 1024);
    assert.equal(prepQuad.scale, 4);
    assert.equal(prepQuad.padX, 18);
    assert.equal(prepQuad.padY, 18);
});

test('finishPortrait unzooms to 64x64 with binary alpha and bottom-aligned bust framing', () => {
    const raw64 = blankPng(64, 64);
    paintRect(raw64, 14, 6, 36, 52, [138, 29, 52]);
    paintRect(raw64, 24, 16, 16, 16, [223, 193, 138]);
    const raw1024 = upscaleInteger(raw64, 16, 0, 0, 1024, 1024);
    const pal = paletteFromHexList(['#060402', '#8a1d34', '#dfc18a']);

    const res = finishPortrait(raw1024, { targetSize: 64, scale: 16, palette: pal, bottomAlign: true });
    assert.equal(res.png.width, 64);
    assert.equal(res.png.height, 64);
    assert.equal(res.stats.semiAlphaPct, 0);
    assert.ok(res.stats.uniqueColors <= 3);
    const bb = alphaBounds(res.png);
    assert.equal(bb.maxY, 63, 'bottomAlign seats bust flush on bottom row y=63');
});

test('extractActionStripFrames recovers 4 foot-locked 92x92 cells from a pre-padded 2x2 sheet', () => {
    const refCell = blankPng(92, 92);
    paintRect(refCell, 32, 16, 28, 58, [70, 80, 110]);
    const prep = prepareCanvas(refCell, { mode: 'quad-sheet', cellPad: 128 });
    // Copy Q1 into Q2, Q3, Q4 so all 4 quadrants hold an exact foot-locked character.
    const sheet = blankPng(1024, 1024);
    for (const [qx, qy] of [[0, 0], [512, 0], [0, 512], [512, 512]]) {
        for (let y = 0; y < 512; y++) {
            for (let x = 0; x < 512; x++) {
                const si = (y * 1024 + x) * 4;
                if (prep.png.data[si + 3] === 0) continue;
                const di = ((qy + y) * 1024 + (qx + x)) * 4;
                sheet.data.set(prep.png.data.subarray(si, si + 4), di);
            }
        }
    }
    const res = extractActionStripFrames(sheet, refCell, { prePaddedCell: 128 });
    assert.equal(res.frames.length, 4);
    assert.equal(res.pitch, 4);
    for (const m of res.metrics) {
        assert.equal(m.dy, 0);
        assert.equal(m.dx, 0);
        assert.equal(m.lowerSilhouetteIoU, 1);
    }
});

test('prepareCutawayCanvas and finishCutaway clip strictly to parallelogram mask and ART_RAMPS', () => {
    const base = blankPng(256, 232);
    // Paint opaque wall region covering the Mine cutaway bounds (x 126..184, top 126..170, slope -0.5).
    paintRect(base, 110, 80, 90, 110, [104, 106, 114]);
    const spec = resolveCutawaySpec('mine');
    assert.equal(spec.x0, 126);

    const prep = prepareCutawayCanvas(base, 'mine', { clearInterior: true });
    assert.equal(prep.png.width, 1024);
    assert.equal(prep.scale, 4);
    assert.ok(prep.maskCount > 500);

    // Paint bright off-ramp color inside the prepared canvas (both inside & outside cut)
    const edited = blankPng(1024, 1024);
    prep.png.data.copy(edited.data);
    paintRect(edited, (120 + prep.padX) * 4, (90 + prep.padY) * 4, 70 * 4, 90 * 4, [110, 74, 44]);

    const res = finishCutaway(edited, base, 'mine');
    assert.equal(res.png.width, 256);
    assert.equal(res.png.height, 232);
    assert.equal(res.stats.semiAlphaPct, 0);
    assert.equal(res.coveragePct, 100);
    assert.equal(res.stats.visiblePx, res.maskCount);
    // Pixels outside the cut parallelogram must remain transparent.
    assert.equal(res.png.data[(90 * 256 + 120) * 4 + 3], 0);
});

test('finishVegetation seats roots flush on bottom row, enforces canopy/bark ART_RAMPS, and pairs trunks', () => {
    const small = blankPng(48, 64);
    // Leafy crown (green) + trunk (brown)
    paintRect(small, 10, 6, 28, 30, [92, 130, 68]);
    paintRect(small, 21, 36, 6, 24, [102, 70, 40]);
    const raw = upscaleInteger(small, 4, 0, 0, 192, 256);

    const leafy = finishVegetation(raw, {
        targetWidth: 64,
        targetHeight: 64,
        scale: 4,
        palette: resolvePalette('vegetation-leafy'),
        outline: true,
    });
    assert.equal(leafy.png.width, 64);
    assert.equal(leafy.png.height, 64);
    assert.equal(leafy.stats.semiAlphaPct, 0);
    assert.ok(leafy.stats.tierAPct <= 5.0);
    assert.ok(leafy.canopyPx > 100, 'leafy crown classified as canopy');
    assert.ok(leafy.barkPx > 20, 'trunk classified as bark');
    assert.equal(alphaBounds(leafy.png).maxY, 63, 'roots seated flush on bottom row');

    // Bare winter twin paired to leafy trunk — intentionally wider trunk must clear cleanly
    const bareSmall = blankPng(48, 64);
    paintRect(bareSmall, 16, 12, 16, 24, [72, 50, 32]);
    paintRect(bareSmall, 14, 36, 20, 24, [72, 50, 32]);
    const bareRaw = upscaleInteger(bareSmall, 4, 0, 0, 192, 256);
    const bare = finishVegetation(bareRaw, {
        targetWidth: 64,
        targetHeight: 64,
        scale: 4,
        palette: resolvePalette('vegetation-bare'),
        outline: true,
        pairTrunkPng: leafy.png,
    });
    assert.equal(bare.canopyPx, 0);
    assert.equal(alphaBounds(bare.png).maxY, 63);
    const trunkTop = Math.floor(64 * 0.76);
    for (let y = trunkTop; y < 64; y++) {
        for (let x = 0; x < 64; x++) {
            const i = (y * 64 + x) * 4;
            if (leafy.png.data[i + 3] === 0) {
                assert.equal(bare.png.data[i + 3], 0, `bare trunk overhang must clear at (${x},${y})`);
            }
        }
    }
});

test('finishFaunaSheet slices uniform grid with locked feet, outline, and capped Tier-A', () => {
    const raw = blankPng(200, 160);
    // 5 cols x 4 rows of 40x40 raw cells; paint bright wool body in each cell.
    for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 5; c++) {
            paintRect(raw, c * 40 + 8, r * 40 + 10, 24, 20, [245, 240, 230]);
        }
    }
    const res = finishFaunaSheet(raw, {
        cols: 5,
        rows: 4,
        cellWidth: 50,
        cellHeight: 40,
        palette: resolvePalette('fauna'),
        outline: true,
        maxTierAShare: 0.05,
    });
    assert.equal(res.png.width, 250);
    assert.equal(res.png.height, 160);
    assert.equal(res.cellMetrics.length, 20);
    assert.equal(res.stats.semiAlphaPct, 0);
    assert.ok(res.stats.tierAPct <= 5.0, `expected Tier-A <= 5%, got ${res.stats.tierAPct}%`);
    assert.ok(res.stats.inkCoveragePct >= 95, `expected selective outline >= 95%, got ${res.stats.inkCoveragePct}%`);
    for (const m of res.cellMetrics) {
        assert.equal(m.footY, 38, 'feet locked uniformly on bottom row - margin');
    }
});

test('finishMedallion and finishNineSlice produce crisp centered emblems and 9-slice UI tiles', () => {
    const raw64 = blankPng(64, 64);
    paintRect(raw64, 14, 14, 36, 36, [83, 111, 147]);
    const med = finishMedallion(upscaleInteger(raw64, 8, 0, 0, 512, 512), { targetSize: 64, scale: 8 });
    assert.equal(med.png.width, 64);
    assert.equal(med.png.height, 64);
    assert.equal(med.stats.semiAlphaPct, 0);
    const mbb = alphaBounds(med.png);
    assert.ok(mbb.minY > 0 && mbb.maxY < 63, 'medallion stays centered rather than bottom-aligned');

    const tile15 = blankPng(15, 15);
    paintRect(tile15, 0, 0, 15, 15, [58, 41, 28]);
    paintRect(tile15, 5, 5, 5, 5, [36, 25, 17]);
    const nine = finishNineSlice(upscaleInteger(tile15, 4, 0, 0, 60, 60), { targetSize: 15, slice: 5, scale: 4 });
    assert.equal(nine.png.width, 15);
    assert.equal(nine.png.height, 15);
    assert.equal(nine.centerFillPct, 100);
    assert.equal(nine.symmetricAlpha, true);
    assert.equal(nine.stats.semiAlphaPct, 0);
});

test('finishHorizonBand produces seamless binary-alpha luminance-course horizon strips', () => {
    const raw = blankPng(256, 64);
    // Solid magenta sky backdrop with an asymmetric stepped mountain silhouette across x.
    paintRect(raw, 0, 0, 256, 64, [255, 0, 255]);
    for (let x = 0; x < 256; x++) {
        const peakY = Math.round(14 + 18 * Math.sin((x / 256) * Math.PI * 1.5) + (x < 128 ? 0 : 12));
        for (let y = peakY; y < 64; y++) {
            const shade = Math.max(40, Math.min(245, Math.round(240 - (y - peakY) * 3.5)));
            setPx(raw, x, y, [shade, shade, shade], 255);
        }
    }
    const res = finishHorizonBand(raw, { targetWidth: 128, targetHeight: 32, courses: 3, seamless: true });
    assert.equal(res.png.width, 128);
    assert.equal(res.png.height, 32);
    assert.equal(res.seamSmooth, true, `seamless wrap continuity exceeded interior p95 (${res.seamDiffPx} vs p95 ${res.interiorP95})`);
    assert.equal(res.stats.semiAlphaPct, 0);
    assert.ok(res.stats.uniqueColors <= 3, `expected <=3 luminance courses, got ${res.stats.uniqueColors}`);
    assert.ok(res.opaquePixels > 500);
});
