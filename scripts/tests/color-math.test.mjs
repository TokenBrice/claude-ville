import assert from 'node:assert/strict';
import test from 'node:test';
import {
    BAYER4, clamp, clamp01, clampBetween, finite, finiteClamp01, fnv1aHash, fnv1aMixedHash, hash31,
    hexToRgbObj, hexToRgbTuple, hexToRgb01, paddedHexToRgb01, rgbLuma, sampleSkyLadder,
} from '../../claudeville/src/domain/utils/ColorMath.js';
import { stableHash as monumentHash } from '../../claudeville/src/application/MonumentRules.js';
import { stableHash as harborHash } from '../../claudeville/src/presentation/character-mode/HarborLayout.js';

test('world hashes keep their original UTF-16, overflow and falsy-input results', () => {
    const inputs = ['', 'tavern', 'Forge 🔥', null, 42, 0];
    assert.deepEqual(inputs.map(fnv1aHash), [2166136261, 894472651, 4071629206, 2166136261, 2279835011, 2166136261]);
    assert.deepEqual(inputs.map(fnv1aMixedHash), [2872998923, 4118013422, 4126872916, 2872998923, 686566589, 2872998923]);
    assert.deepEqual(inputs.map(hash31), [0, 880788200, 534990849, 0, 1662, 0]);
    assert.deepEqual(inputs.map(harborHash), [0, 880788200, 534990849, 0, 1662, 0]);
    assert.deepEqual(inputs.map(monumentHash), ['ztntfp', 'esjnij', '1vc557a', 'ztntfp', '11pcryb', 'ztntfp']);
});

test('color decoders preserve byte order, output shape and invalid-input behavior', () => {
    assert.deepEqual(hexToRgbObj('#abcdef'), { r: 171, g: 205, b: 239 });
    assert.deepEqual(hexToRgbObj('abc'), { r: 0, g: 10, b: 188 });
    assert.deepEqual(hexToRgbObj('#z10234', 0x8b8b9e), { r: 139, g: 139, b: 158 });
    assert.deepEqual(hexToRgbObj(false, 0x8b8b9e), { r: 139, g: 139, b: 158 });
    assert.deepEqual(hexToRgbTuple('#abcdef'), [171, 205, 239]);
    assert.deepEqual(hexToRgbTuple('abc'), [0, 10, 188]);
    assert.deepEqual(hexToRgbTuple('#z10234'), [0, 0, 0]);
    assert.deepEqual(hexToRgb01('#abcdef'), [171 / 255, 205 / 255, 239 / 255]);
    assert.deepEqual(hexToRgb01('abc'), [0, 10 / 255, 188 / 255]);
    assert.deepEqual(hexToRgb01(undefined), [0, 0, 0]);
    assert.deepEqual(paddedHexToRgb01('abc'), [171 / 255, 192 / 255, 0]);
    assert.deepEqual(paddedHexToRgb01('#z10234'), [NaN, 2 / 255, 52 / 255]);
    assert.deepEqual(paddedHexToRgb01(undefined), [0, 0, 0]);
});

test('luma, dither order and numeric coercion retain their exact results', () => {
    assert.equal(rgbLuma([171, 205, 239]), 200.22639999999998);
    assert.deepEqual(BAYER4, [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]);
    assert.equal(clamp('2'), 1);
    assert.equal(clamp(NaN), NaN);
    assert.equal(clampBetween(0.5, 0, undefined), NaN);
    assert.equal(clamp01(Infinity), 1);
    assert.equal(finiteClamp01(Infinity), 0);
    assert.equal(finiteClamp01('0.5'), 0.5);
    assert.equal(finite('2'), 2);
    assert.equal(finite(Infinity, -1), -1);
});

test('the dusk ladder crosses zero hue continuously and lands on violet', () => {
    const stops = ['#d5a17c', '#937795', '#73638d'].map(hexToRgb01);
    const bytes = t => sampleSkyLadder(stops, t).map(c => Math.round(c * 255));
    assert.deepEqual(bytes(0.5 - 1e-8), [147, 119, 149]);
    assert.deepEqual(bytes(0.5), bytes(0.5 - 1e-8));
});
