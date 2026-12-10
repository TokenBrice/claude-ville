import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readPng } from '../sprites/lib/png.mjs';
import { loadSpriteManifest, spritesRoot } from '../sprites/manifest-utils.mjs';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { TILE_WIDTH, TILE_HEIGHT } from '../../claudeville/src/config/constants.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import {
    hasTerrainMacroLuma,
    readTerrainMacroLuma,
} from '../../claudeville/src/presentation/character-mode/TerrainTileset.js';
import {
    GROUND_BAKE_BUDGET,
    GROUND_STOP_FLAGS,
    bakeGround,
    groundBakeSlices,
} from '../../claudeville/src/presentation/character-mode/GroundBake.js';
import {
    TERRAIN_BAKE_ALGORITHM_VERSION,
} from '../../claudeville/src/presentation/character-mode/TerrainArtifactStore.js';

const GRAIN_IDS = [
    'terrain.grain.meadow',
    'terrain.grain.dirt',
    'terrain.grain.sand',
    'terrain.grain.marsh',
    'terrain.grain.cobble',
    'terrain.grain.plaza',
];

const luma255 = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const rec601 = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

function makeCanvasFixture(t, pngById = new Map()) {
    let lastImageData = null;
    globalThis.ImageData = class {
        constructor(width, height) {
            this.width = width;
            this.height = height;
            this.data = new Uint8ClampedArray(width * height * 4);
        }
    };
    globalThis.document = {
        createElement: () => {
            let own = null;
            const canvas = {
                width: 0,
                height: 0,
                getContext: () => ({
                    drawImage(source, sx, sy, sw, sh, dx, dy, dw, dh) {
                        const out = new globalThis.ImageData(canvas.width || dw, canvas.height || dh);
                        if (source?._png) {
                            const { width: srcW, height: srcH, data } = source._png;
                            for (let y = 0; y < dh; y++) {
                                const srcY = Math.min(srcH - 1, Math.floor(sy + (y + 0.5) * sh / dh));
                                for (let x = 0; x < dw; x++) {
                                    const srcX = Math.min(srcW - 1, Math.floor(sx + (x + 0.5) * sw / dw));
                                    const so = (srcY * srcW + srcX) * 4;
                                    const doff = ((dy + y) * out.width + (dx + x)) * 4;
                                    out.data[doff] = data[so];
                                    out.data[doff + 1] = data[so + 1];
                                    out.data[doff + 2] = data[so + 2];
                                    out.data[doff + 3] = data[so + 3];
                                }
                            }
                        }
                        own = out;
                    },
                    putImageData(img) { own = img; lastImageData = img; },
                    getImageData() {
                        const copy = new globalThis.ImageData(own.width, own.height);
                        copy.data.set(own.data);
                        return copy;
                    },
                }),
            };
            return canvas;
        },
    };
    t.after(() => {
        delete globalThis.ImageData;
        delete globalThis.document;
    });
    const imgCache = new Map();
    for (const [id, png] of pngById) {
        imgCache.set(id, { width: png.width, height: png.height, naturalWidth: png.width, naturalHeight: png.height, complete: true, _png: png });
    }
    const assets = {
        get: (id) => imgCache.get(id) ?? null,
    };
    return { assets, getImage: () => lastImageData };
}

function loadRealGrainPngs() {
    const map = new Map();
    for (const id of GRAIN_IDS) {
        map.set(id, readPng(join(spritesRoot, 'terrain', id, 'sheet.png')));
    }
    return map;
}

function tileSet(x0, x1, y0, y1) {
    const out = new Set();
    for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) out.add(`${x},${y}`);
    }
    return out;
}

test('P1-A manifest & assets: all 6 terrain.grain.* plates are 128x128, binary-opaque, <=24 colors, seamless, and outside world-pilot atlas', () => {
    const manifest = loadSpriteManifest();
    const terrainIds = new Set((manifest.terrain || []).map(e => e.id));
    const atlasIds = new Set((manifest.atlases || []).flatMap(a => a.ids || []));

    for (const id of GRAIN_IDS) {
        assert.ok(terrainIds.has(id), `${id} must be registered under terrain: in manifest.yaml`);
        assert.ok(!atlasIds.has(id), `${id} must NOT be packed into world-pilot atlas`);

        const png = readPng(join(spritesRoot, 'terrain', id, 'sheet.png'));
        assert.equal(png.width, 128, `${id} width must be 128`);
        assert.equal(png.height, 128, `${id} height must be 128`);

        const colors = new Set();
        const lum = new Float64Array(128 * 128);
        let sum = 0;
        for (let i = 0; i < 128 * 128; i++) {
            const o = i * 4;
            assert.equal(png.data[o + 3], 255, `${id} pixel ${i} must have opaque binary alpha === 255`);
            colors.add((png.data[o] << 16) | (png.data[o + 1] << 8) | png.data[o + 2]);
            const l = rec601(png.data[o], png.data[o + 1], png.data[o + 2]);
            lum[i] = l;
            sum += l;
        }
        assert.ok(colors.size <= 24, `${id} color count ${colors.size} must be <= 24`);
        assert.ok(colors.size >= 5, `${id} color count ${colors.size} must carry rich grain stops`);

        // Toroidal seamlessness: wrap edge gradient <= 1.25x interior p95
        const interior = [];
        for (let y = 0; y < 128; y++) {
            for (let x = 0; x < 127; x++) interior.push(Math.abs(lum[y * 128 + x] - lum[y * 128 + x + 1]));
        }
        for (let y = 0; y < 127; y++) {
            for (let x = 0; x < 128; x++) interior.push(Math.abs(lum[y * 128 + x] - lum[(y + 1) * 128 + x]));
        }
        interior.sort((a, b) => a - b);
        const p95 = interior[Math.floor(interior.length * 0.95)] || 1;
        let wrapSum = 0;
        for (let y = 0; y < 128; y++) wrapSum += Math.abs(lum[y * 128 + 127] - lum[y * 128]);
        for (let x = 0; x < 128; x++) wrapSum += Math.abs(lum[127 * 128 + x] - lum[x]);
        const wrapMean = wrapSum / 256;
        assert.ok(wrapMean <= p95 * 1.25, `${id} wrap edge gradient ${wrapMean.toFixed(2)} exceeds 1.25x interior p95 (${p95.toFixed(2)})`);

        // Anti-tile-grid invariants: no duplicated 32-px internal cell borders and low lag-32/64 autocorrelation.
        let intPairs = 0, intEq = 0, bndPairs = 0, bndEq = 0, bndGradSum = 0, intGradSum = 0;
        for (let y = 0; y < 128; y++) {
            for (let x = 0; x < 128; x++) {
                const nx = (x + 1) & 127;
                const d = Math.abs(lum[y * 128 + x] - lum[y * 128 + nx]);
                const eq = d === 0 ? 1 : 0;
                if ((x & 31) === 31) { bndPairs++; bndEq += eq; bndGradSum += d; }
                else { intPairs++; intEq += eq; intGradSum += d; }
            }
        }
        for (let x = 0; x < 128; x++) {
            for (let y = 0; y < 128; y++) {
                const ny = (y + 1) & 127;
                const d = Math.abs(lum[y * 128 + x] - lum[ny * 128 + x]);
                const eq = d === 0 ? 1 : 0;
                if ((y & 31) === 31) { bndPairs++; bndEq += eq; bndGradSum += d; }
                else { intPairs++; intEq += eq; intGradSum += d; }
            }
        }
        const intEqRate = intEq / intPairs;
        const bndEqRate = bndEq / bndPairs;
        const intGradMean = intGradSum / intPairs;
        const bndGradMean = bndGradSum / bndPairs;
        assert.ok(
            bndEqRate <= Math.max(0.45, intEqRate + 0.18),
            `${id} 32px boundary equality ${(bndEqRate * 100).toFixed(1)}% far exceeds interior ${(intEqRate * 100).toFixed(1)}% (stitched grid artifact)`,
        );
        assert.ok(
            bndGradMean >= intGradMean * 0.55,
            `${id} 32px boundary gradient ${bndGradMean.toFixed(2)} collapsed below 0.55x interior (${intGradMean.toFixed(2)})`,
        );

        // Zero row/col striping: row/col mean deviation bounded well below luminance sd
        const mean = sum / (128 * 128);
        let varSum = 0;
        for (let i = 0; i < lum.length; i++) varSum += (lum[i] - mean) ** 2;
        const sd = Math.sqrt(varSum / lum.length);
        assert.ok(sd > 12, `${id} luminance sd ${sd.toFixed(2)} must be > 12`);

        // Lag-32 and lag-64 toroidal autocorrelation must remain low (no 32px or 64px tile repeat).
        for (const lag of [32, 64]) {
            let covH = 0, covV = 0;
            for (let y = 0; y < 128; y++) {
                for (let x = 0; x < 128; x++) {
                    const c = lum[y * 128 + x] - mean;
                    covH += c * (lum[y * 128 + ((x + lag) & 127)] - mean);
                    covV += c * (lum[((y + lag) & 127) * 128 + x] - mean);
                }
            }
            const corrH = covH / varSum;
            const corrV = covV / varSum;
            assert.ok(Math.abs(corrH) < 0.12, `${id} horizontal lag-${lag} autocorrelation ${corrH.toFixed(3)} too periodic`);
            assert.ok(Math.abs(corrV) < 0.12, `${id} vertical lag-${lag} autocorrelation ${corrV.toFixed(3)} too periodic`);
        }
        for (let k = 0; k < 128; k++) {
            let rSum = 0, cSum = 0;
            for (let j = 0; j < 128; j++) {
                rSum += lum[k * 128 + j];
                cSum += lum[j * 128 + k];
            }
            assert.ok(Math.abs(rSum / 128 - mean) < sd * 0.45, `${id} row ${k} striping deviation too high`);
            assert.ok(Math.abs(cSum / 128 - mean) < sd * 0.45, `${id} col ${k} striping deviation too high`);
        }
    }
});

test('TerrainTileset: readTerrainMacroLuma caches z-scored Float32Array(128*128) and falls back gracefully if unloaded', t => {
    const pngs = loadRealGrainPngs();
    const { assets } = makeCanvasFixture(t, pngs);

    assert.equal(readTerrainMacroLuma(null), null);
    assert.equal(readTerrainMacroLuma(undefined), null);
    assert.equal(hasTerrainMacroLuma(null), false);

    const unloaded = { width: 0, height: 0, naturalWidth: 0, naturalHeight: 0, complete: false };
    assert.equal(readTerrainMacroLuma(unloaded), null);
    assert.equal(hasTerrainMacroLuma(unloaded), false);

    const img = assets.get('terrain.grain.meadow');
    assert.equal(hasTerrainMacroLuma(img), false);
    const first = readTerrainMacroLuma(img);
    assert.ok(first instanceof Float32Array);
    assert.equal(first.length, 128 * 128);
    assert.equal(hasTerrainMacroLuma(img), true);

    const second = readTerrainMacroLuma(img);
    assert.strictEqual(second, first, 'second read returns the exact cached Float32Array');

    let sum = 0;
    for (let i = 0; i < first.length; i++) sum += first[i];
    const mean = sum / first.length;
    let variance = 0;
    for (let i = 0; i < first.length; i++) variance += (first[i] - mean) ** 2;
    const sd = Math.sqrt(variance / first.length);
    assert.ok(Math.abs(mean) < 1e-4, `macro luma mean ${mean} must be ~0`);
    assert.ok(Math.abs(sd - 1) < 1e-3, `macro luma sd ${sd} must be ~1`);
});

test('GroundBake: meadow grain enriches sweeps gently without disturbing quiet adjacency, stop range, or mean luma', t => {
    const pngs = loadRealGrainPngs();
    const { assets, getImage } = makeCanvasFixture(t, pngs);
    const makeRenderer = (withAssets) => ({
        _coastField: { key: 'land', signedDistance: () => -9 },
        townSquareTiles: new Set(),
        roadTiles: new Set(),
        world: { buildings: new Map() },
        scenery: { getTreeProps: () => [] },
        assets: withAssets ? assets : null,
    });

    const baseOff = bakeGround(makeRenderer(false));
    const imgOff = new Uint8ClampedArray(getImage().data);
    const baseOn = bakeGround(makeRenderer(true));
    const imgOn = getImage().data;

    const w = baseOn.color.cols;
    const { surfaces, aoBuf, stepBuf } = baseOn.color;
    const center = tileToWorld(20, 20);
    const c0 = Math.floor(center.x - 160 - baseOn.x0);
    const r0 = Math.floor(center.y - 80 - baseOn.y0);

    let pairs = 0, sumDiff = 0, flat = 0, changed = 0;
    for (let row = r0; row < r0 + 140; row++) {
        for (let col = c0; col < c0 + 280; col++) {
            const idx = row * w + col;
            const o1 = idx * 4;
            const o2 = o1 + 4;
            const l1 = luma255(imgOn[o1], imgOn[o1 + 1], imgOn[o1 + 2]);
            const l2 = luma255(imgOn[o2], imgOn[o2 + 1], imgOn[o2 + 2]);
            const d = Math.abs(l1 - l2);
            sumDiff += d;
            if (d <= 1.5) flat++;
            pairs++;
            if (surfaces[idx] === 0 && aoBuf[idx] === 0) {
                const stop = stepBuf[idx] & GROUND_STOP_FLAGS.STOP_MASK;
                assert.ok(stop >= 0 && stop <= 3, `open meadow stop ${stop} stays within 0..3`);
                if (imgOn[o1] !== imgOff[o1] || imgOn[o1 + 1] !== imgOff[o1 + 1] || imgOn[o1 + 2] !== imgOff[o1 + 2]) changed++;
            }
        }
    }
    let sumLOff = 0, sumLOn = 0, countGrass = 0;
    for (let idx = 0; idx < surfaces.length; idx++) {
        if (surfaces[idx] !== 0 || aoBuf[idx] !== 0) continue;
        const o = idx * 4;
        sumLOff += luma255(imgOff[o], imgOff[o + 1], imgOff[o + 2]);
        sumLOn += luma255(imgOn[o], imgOn[o + 1], imgOn[o + 2]);
        countGrass++;
    }
    const meanAdj = sumDiff / pairs;
    const flatShare = flat / pairs;
    const lumaShift = Math.abs(sumLOn / countGrass - sumLOff / countGrass);
    assert.ok(changed > 200, `meadow macro-grain should visibly modulate meadow sweeps (${changed} texels changed)`);
    assert.ok(meanAdj < 9.5, `meadow mean adjacent luma step ${meanAdj.toFixed(2)} must stay < 9.5`);
    assert.ok(flatShare > 0.60, `meadow flat adjacent share ${(flatShare * 100).toFixed(1)}% must exceed 60%`);
    assert.ok(lumaShift < 1.5, `island-wide meadow mean luma shift ${lumaShift.toFixed(2)} must stay within golden-hours budget`);
});

test('GroundBake: stone macro-grain modulates ONLY STONE_ROLE.BODY texels, leaving mortar, lips, and specular corners untouched', t => {
    const pngs = loadRealGrainPngs();
    const { assets, getImage } = makeCanvasFixture(t, pngs);
    const townSquareTiles = tileSet(16, 22, 16, 22);
    const mainAvenueTiles = tileSet(23, 29, 18, 20);
    const makeRenderer = (withAssets) => ({
        _coastField: { key: 'land', signedDistance: () => -9 },
        townSquareTiles,
        mainAvenueTiles,
        world: { buildings: new Map() },
        scenery: { getTreeProps: () => [] },
        assets: withAssets ? assets : null,
    });

    const baseOff = bakeGround(makeRenderer(false), false, { debug: true });
    const imgOff = new Uint8ClampedArray(getImage().data);
    const baseOn = bakeGround(makeRenderer(true), false, { debug: true });
    const imgOn = getImage().data;

    const unit = baseOn.stats.unitMap;
    const { surfaces, stepBuf } = baseOn.color;
    let bodyChanged = 0;
    let nonBodyChanged = 0;
    let mortarChecked = 0;
    let lipChecked = 0;
    for (let i = 0; i < unit.length; i++) {
        if (!unit[i]) continue;
        if (stepBuf[i] & GROUND_STOP_FLAGS.KERB_MASK) continue;
        const s = surfaces[i];
        if (s !== 3 && s !== 4 && s !== 5) continue;
        const lip = unit[i] & 255; // 0=body, 1=lit lip/spec, 2=shade lip, 3=mortar
        const o = i * 4;
        const diff = imgOn[o] !== imgOff[o] || imgOn[o + 1] !== imgOff[o + 1] || imgOn[o + 2] !== imgOff[o + 2];
        if (lip === 0) {
            if (diff) bodyChanged++;
        } else {
            if (lip === 3) mortarChecked++;
            else lipChecked++;
            if (diff) nonBodyChanged++;
        }
    }
    assert.ok(mortarChecked > 500 && lipChecked > 500, 'checked mortar and lip texels across plaza and avenue');
    assert.equal(nonBodyChanged, 0, 'mortar, NW lit lips, SE shade lips, and specular corners must NEVER change');
    assert.ok(bodyChanged > 50, `stone body texels must receive subtle cobble/plaza macro-grain (${bodyChanged} changed)`);
});

test('GroundBake: soft grounds (dirt, sand, marsh) prefer 4-tile macro-grain plates and stay within GROUND_BAKE_BUDGET', t => {
    const pngs = loadRealGrainPngs();
    const { assets, getImage } = makeCanvasFixture(t, pngs);
    const dirtPathTiles = tileSet(14, 24, 14, 20);
    const makeRenderer = (withAssets) => ({
        _coastField: { key: 'shore', signedDistance: (x, y) => Math.max(12 - (x + y), x + y - 66) },
        dirtPathTiles,
        townSquareTiles: tileSet(18, 21, 22, 25),
        mainAvenueTiles: tileSet(10, 17, 23, 24),
        world: { buildings: new Map() },
        scenery: { getTreeProps: () => [] },
        assets: withAssets ? assets : null,
    });

    const baseOff = bakeGround(makeRenderer(false));
    const imgOff = new Uint8ClampedArray(getImage().data);

    // Run sliced bake with all 6 macro-grain plates loaded and verify budget + soft-ground change
    const slices = groundBakeSlices(makeRenderer(true));
    let step = slices.next();
    while (!step.done) step = slices.next();
    const baseOn = step.value;
    const imgOn = getImage().data;

    assert.ok(baseOn.stats.peakBytes <= GROUND_BAKE_BUDGET.peakBytes,
        `peakBytes ${(baseOn.stats.peakBytes / (1024 * 1024)).toFixed(2)} MiB exceeds ${GROUND_BAKE_BUDGET.peakBytes / (1024 * 1024)} MiB`);

    const { surfaces } = baseOn.color;
    let dirtDiff = 0;
    let sandDiff = 0;
    for (let i = 0; i < surfaces.length; i++) {
        const o = i * 4;
        const diff = imgOn[o] !== imgOff[o] || imgOn[o + 1] !== imgOff[o + 1] || imgOn[o + 2] !== imgOff[o + 2];
        if (!diff) continue;
        if (surfaces[i] === 2) dirtDiff++;
        else if (surfaces[i] === 1) sandDiff++;
    }
    assert.ok(dirtDiff > 500, `dirt soft ground should use 128x128 macro-grain plate (${dirtDiff} texels differ from fallback)`);
    assert.ok(sandDiff > 500, `sand soft ground should use 128x128 macro-grain plate (${sandDiff} texels differ from fallback)`);
});

test('TerrainArtifactStore: algorithm version bumped to visual-terrain-v3.3', () => {
    assert.equal(TERRAIN_BAKE_ALGORITHM_VERSION, 'visual-terrain-v3.3');
});
