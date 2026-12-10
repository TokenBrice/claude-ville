import test from 'node:test';
import assert from 'node:assert/strict';
import {
    alignRelightToBase,
    bakeStandingSurfaceV1,
    extractForegroundMask,
    isMagentaBackdropPixel,
    renderSurfacePreviewPng,
    solvePhotometricRelief,
} from '../sprites/bake-photometric-surface.mjs';
import {
    bakeBuildingSurfaceV1,
    decodeOctNormal,
    unpackSurfaceV1Texel,
    validateSurfaceV1Buffer,
} from '../sprites/bake-depth-channels.mjs';

function makePng(width, height, fillFn) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const [r, g, b, a] = fillFn(x, y);
            const o = (y * width + x) * 4;
            data[o] = r;
            data[o + 1] = g;
            data[o + 2] = b;
            data[o + 3] = a;
        }
    }
    return { width, height, data };
}

test('isMagentaBackdropPixel distinguishes magenta chroma-key from clay greys', () => {
    assert.equal(isMagentaBackdropPixel(255, 0, 255, 255), true);
    assert.equal(isMagentaBackdropPixel(220, 40, 215, 255), true);
    assert.equal(isMagentaBackdropPixel(180, 180, 180, 255), false);
    assert.equal(isMagentaBackdropPixel(30, 30, 34, 255), false);
    assert.equal(isMagentaBackdropPixel(200, 195, 202, 255), false);
});

test('solvePhotometricRelief recovers exact cardinal normal gradients and crevice AO from synthetic hemisphere', () => {
    const W = 48;
    const H = 48;
    const cx = 24;
    const cy = 24;
    const R = 16;

    const basePng = makePng(W, H, (x, y) => {
        const dx = (x - cx) / R;
        const dy = (y - cy) / R;
        if (dx * dx + dy * dy > 1) return [0, 0, 0, 0];
        // Give varied albedo to prove albedo invariance.
        return x < cx ? [190, 150, 110, 255] : [90, 110, 130, 255];
    });

    const makeRelight = (lx, ly, lz, shiftX = 0, shiftY = 0) => makePng(W * 2, H * 2, (px, py) => {
        const x = px / 2 - shiftX;
        const y = py / 2 - shiftY;
        const dx = (x - cx) / R;
        const dy = (y - cy) / R;
        const r2 = dx * dx + dy * dy;
        if (r2 > 1) return [255, 0, 255, 255];
        const nx = dx;
        const ny = dy;
        const nz = Math.sqrt(Math.max(0, 1 - r2));
        // Synthetic deep crevice patch around center (dx, dy near 0).
        const crevice = (Math.abs(x - cx) < 2.2 && Math.abs(y - cy) < 2.2) ? 0.2 : 1.0;
        const lambert = Math.max(0.05, nx * lx + ny * ly + nz * lz) * crevice;
        const v = Math.round(Math.min(255, lambert * 245));
        return [v, v, v, 255];
    });

    // Include a 1px shift on the right relight to exercise alignment search.
    const solved = solvePhotometricRelief({
        basePng,
        leftPng: makeRelight(-0.85, 0, 0.52),
        rightPng: makeRelight(0.85, 0, 0.52, 1, 0),
        topPng: makeRelight(0, -0.85, 0.52),
        bottomPng: makeRelight(0, 0.85, 0.52),
    });

    assert.ok(solved.metrics.iou.left > 0.9, `left IoU ${solved.metrics.iou.left}`);
    assert.ok(solved.metrics.iou.right > 0.9, `right IoU ${solved.metrics.iou.right}`);

    const readRel = (x, y) => {
        const o = (y * W + x) * 4;
        return {
            gx: (solved.relief.data[o] / 255) * 2 - 1,
            gy: (solved.relief.data[o + 1] / 255) * 2 - 1,
            ao: solved.relief.data[o + 2] / 255,
            a: solved.relief.data[o + 3],
        };
    };

    // Transparent outside silhouette.
    assert.equal(readRel(0, 0).a, 0);
    // Left rim faces -X, right rim faces +X.
    assert.ok(readRel(cx - 10, cy).gx < -0.35, `expected negative gx on west limb, got ${readRel(cx - 10, cy).gx}`);
    assert.ok(readRel(cx + 10, cy).gx > 0.35, `expected positive gx on east limb, got ${readRel(cx + 10, cy).gx}`);
    // Top rim faces -Y, bottom rim faces +Y.
    assert.ok(readRel(cx, cy - 10).gy < -0.35, `expected negative gy on north limb, got ${readRel(cx, cy - 10).gy}`);
    assert.ok(readRel(cx, cy + 10).gy > 0.35, `expected positive gy on south limb, got ${readRel(cx, cy + 10).gy}`);
    // Crevice center has much higher AO than exposed mid-slope.
    assert.ok(readRel(cx, cy).ao > readRel(cx + 8, cy).ao + 0.35, 'crevice AO should exceed exposed slope AO');

    // Standing surface-v1 bake validates cleanly and renders preview.
    const standing = bakeStandingSurfaceV1({ albedo: basePng, relief: solved.relief });
    assert.equal(standing.validation.ok, true, standing.validation.errors.join('; '));
    const westN = decodeOctNormal(unpackSurfaceV1Texel(
        standing.surfaceData[(cy * W + cx - 10) * 4],
        standing.surfaceData[(cy * W + cx - 10) * 4 + 1],
        standing.surfaceData[(cy * W + cx - 10) * 4 + 2],
        standing.surfaceData[(cy * W + cx - 10) * 4 + 3],
    ).normalId);
    const eastN = decodeOctNormal(unpackSurfaceV1Texel(
        standing.surfaceData[(cy * W + cx + 10) * 4],
        standing.surfaceData[(cy * W + cx + 10) * 4 + 1],
        standing.surfaceData[(cy * W + cx + 10) * 4 + 2],
        standing.surfaceData[(cy * W + cx + 10) * 4 + 3],
    ).normalId);
    assert.ok(westN[0] < -0.25 && eastN[0] > 0.25, `expected west/east X normals, got ${westN} / ${eastN}`);

    const preview = renderSurfacePreviewPng(standing.surfaceData, W, H);
    assert.equal(preview.width, W * 2);
    assert.equal(preview.height, H);
});

test('bakeBuildingSurfaceV1 fuses photometric relief into macro wall faces while preserving protectInk and valid contract', () => {
    const W = 24;
    const H = 24;
    const albedo = makePng(W, H, (x, y) => {
        if (x < 2 || x > 21 || y < 2 || y > 21) return [0, 0, 0, 0];
        if (x === 2 || x === 21 || y === 2 || y === 21) return [6, 4, 2, 255]; // Ink border
        return [165, 145, 120, 255];
    });
    const occluder = makePng(W, H, (x, y) => {
        if (x < 2 || x > 21 || y < 2 || y > 21) return [0, 0, 0, 0];
        const face = x < 12 ? 1 : 2; // SW wall left, SE wall right
        const heightPx = Math.max(0, 21 - y);
        return [heightPx, 0, face << 6, 255];
    });
    const relief = makePng(W, H, (x, y) => {
        if (x < 2 || x > 21 || y < 2 || y > 21) return [0, 0, 0, 0];
        // Bevel ripples across bricks + crevice strip at y === 12.
        const gx = (x % 4 < 2) ? 0.6 : -0.6;
        const gy = (y % 4 < 2) ? -0.5 : 0.5;
        const ao = y === 12 ? 0.9 : 0.1;
        return [
            Math.round((gx * 0.5 + 0.5) * 255),
            Math.round((gy * 0.5 + 0.5) * 255),
            Math.round(ao * 255),
            255,
        ];
    });

    const plain = bakeBuildingSurfaceV1({ albedo, occluder });
    const fused = bakeBuildingSurfaceV1({ albedo, occluder, relief });

    assert.equal(fused.validation.ok, true, fused.validation.errors.join('; '));
    const check = validateSurfaceV1Buffer(fused.surfaceData, albedo.data, W, H);
    assert.equal(check.ok, true);

    // Ink border retains protectInk = true.
    const inkIdx = (2 * W + 10) * 4;
    const inkTex = unpackSurfaceV1Texel(
        fused.surfaceData[inkIdx],
        fused.surfaceData[inkIdx + 1],
        fused.surfaceData[inkIdx + 2],
        fused.surfaceData[inkIdx + 3],
    );
    assert.equal(inkTex.protectInk, true);

    // Photometric fusion introduces varied oct64 normal IDs on walls where plain bake was flat.
    const plainIds = new Set();
    const fusedIds = new Set();
    for (let y = 5; y <= 18; y++) {
        for (let x = 4; x <= 10; x++) {
            const o = (y * W + x) * 4;
            plainIds.add(plain.surfaceData[o + 2] & 63);
            fusedIds.add(fused.surfaceData[o + 2] & 63);
            // SW wall macro normal still faces west (nx < 0) — never flips!
            const [nx] = decodeOctNormal(fused.surfaceData[o + 2] & 63);
            assert.ok(nx < 0.05, `SW wall normal flipped east at (${x},${y}): nx=${nx}`);
        }
    }
    assert.equal(plainIds.size, 1, 'plain wall bake has 1 constant normal ID');
    assert.ok(fusedIds.size >= 3, `expected photometric relief normal variety (>=3), got ${fusedIds.size}`);

    // Crevice row y=12 has higher AO than exposed row y=8.
    const aoCrevice = fused.surfaceData[(12 * W + 7) * 4 + 3] & 15;
    const aoOpen = fused.surfaceData[(8 * W + 7) * 4 + 3] & 15;
    assert.ok(aoCrevice > aoOpen, `expected crevice AO (${aoCrevice}) > open AO (${aoOpen})`);
});

test('extractForegroundMask ignores enclosed transparent/magenta borders and alignRelightToBase reports valid IoU', () => {
    const png = makePng(20, 20, (x, y) => (x >= 5 && x <= 14 && y >= 5 && y <= 14 ? [150, 150, 150, 255] : [255, 0, 255, 255]));
    const mask = extractForegroundMask(png);
    assert.equal(mask[0], 0);
    assert.equal(mask[10 * 20 + 10], 1);
    const aligned = alignRelightToBase(png, { width: 20, height: 20, data: mask }, { minX: 5, minY: 5, maxX: 14, maxY: 14, width: 10, height: 10 });
    assert.ok(aligned.iou > 0.99);
});
