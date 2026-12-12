import test from 'node:test';
import assert from 'node:assert/strict';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { STONE_PINES, ashSkerry, stonePine } from '../../claudeville/src/presentation/character-mode/CoastalGardens.js';
import { SceneryEngine } from '../../claudeville/src/presentation/character-mode/SceneryEngine.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { VILLAGE_SURFACES, supportHeight } from '../../claudeville/src/presentation/character-mode/SurfaceProjection.js';
import {
    CIVIC_LAMPS, CIVIC_FURNITURE, civicMasonrySteps, civicSpanImage,
} from '../../claudeville/src/presentation/character-mode/CivicMasonry.js';

function bake(season, bucket) {
    const layers = [];
    const steps = civicMasonrySteps(VILLAGE_SURFACES, layer => layers.push(layer), season, bucket);
    for (const step of steps.slice(0, -1)) step();
    assert.deepEqual(layers, [], 'no partial layer reaches the surface');
    steps.at(-1)();
    assert.equal(layers.length, 1);
    return layers[0];
}

test('the unoccupied court is stable, binary, palette-locked and confined to the civic bank', () => {
    assert.deepEqual(civicMasonrySteps(null, assert.fail), []);
    assert.deepEqual(civicMasonrySteps({ revision: 'pilot' }, assert.fail), []);
    const a = bake(), b = bake();
    assert.deepEqual(a.pixels, b.pixels);
    const colors = new Set(Object.values(ART_RAMPS).flat().map(hex => {
        const rgb = parseInt(hex.slice(1), 16);
        return new Uint32Array(Uint8Array.of(rgb >> 16, rgb >> 8, rgb, 255).buffer)[0];
    }));
    colors.add(0);
    for (const color of new Set(a.pixels)) assert.ok(colors.has(color));
    const texel = (x, y) => a.pixels[(y - a.top) * a.width + x - a.left];
    assert.ok(texel(-488, 322), 'lamp');
    assert.ok(texel(-430, 365), 'arcade');
    assert.ok(texel(-307, 530), 'promenade');
    assert.ok(texel(-130, 548), 'Command steps');
    assert.equal(texel(-280, 628), 0, 'open water');
    assert.equal(texel(-192, 576), 0, 'fountain compass remains exposed');
});

test('the two occupations keep their furniture on solid, level landings', () => {
    for (const [kind, x, y] of CIVIC_FURNITURE) {
        const h = supportHeight(x, y);
        for (const [dx, dy] of [[0.1, 0], [-0.1, 0], [0, 0.1], [0, -0.1]]) {
            assert.equal(supportHeight(x + dx, y + dy), h, kind);
        }
        if (kind === 'dispatch') assert.equal(h, 24);
        if (kind === 'lectern') assert.equal(h, x > 9 ? 48 : 0);
    }
});

test('each vault or quay lamp shares its projected origin, foot and dusk schedule with the light pass', () => {
    const host = Object.assign(Object.create(IsometricRenderer.prototype), {
        surfaceRegistry: VILLAGE_SURFACES, motionScale: 0,
        _lastAtmosphere: { clock: { minuteOfDay: 720 } },
    });
    assert.deepEqual(host._lanternGroundLightSources(), []);
    host._lastAtmosphere = { clock: { minuteOfDay: 1380 } };
    const lights = host._lanternGroundLightSources().filter(light => light.id.startsWith('village.sconce.'));
    assert.equal(lights.length, CIVIC_LAMPS.length);
    for (const lamp of CIVIC_LAMPS) {
        const light = lights.find(item => item.x === lamp.x);
        assert.equal(light.y, lamp.y + 3);
        assert.equal(light.ground.y, light.y + light.height);
        assert.equal(light.role, 'fixture');
        assert.equal(light.fire, false);
    }
});

test('bridge and parapet share a single stone image and keep all four authored flame tips', t => {
    const layers = [];
    const ctx = {
        createImageData(w, h) { return { data: new Uint8ClampedArray(w * h * 4) }; },
        putImageData(image) { layers.push(image.data); },
        drawImage() {},
    };
    const previous = globalThis.document;
    globalThis.document = { createElement: () => ({ getContext: () => ctx }) };
    t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
    const source = { width: 256, height: 208 };
    const summer = civicSpanImage(source);
    assert.equal(civicSpanImage(source), summer);
    assert.notEqual(civicSpanImage(source, true), summer);
    assert.equal(layers.length, 2);
    assert.notDeepEqual(layers[0], layers[1]);
    for (const data of layers) {
        const alpha = (x, y) => data[(y * source.width + x) * 4 + 3];
        for (const [x, y] of [[53, 92], [94, 116], [171, 25], [211, 49]]) assert.equal(alpha(x, y), 0);
        assert.equal(alpha(132, 100), 255);
        assert.equal(alpha(152, 133), 0);
    }
});

test('the pines stand outside paths and their cached crowns fit the same box in snow', () => {
    const scenery = new SceneryEngine({ world: null, terrainSeed: [], tileNoise: () => 0.5 });
    const grid = scenery.getWalkabilityGrid();
    for (const { tileX, tileY, mirror } of STONE_PINES) {
        assert.equal(grid[Math.round(tileY) * 40 + Math.round(tileX)], 0);
        const clear = stonePine(mirror, 0), capped = stonePine(mirror, 4);
        assert.notDeepEqual(clear.pixels, capped.pixels);
        assert.deepEqual(capped.pixels, stonePine(mirror, 4).pixels);
        for (const p of [clear, capped]) {
            let count = 0;
            for (let i = 0; i < p.pixels.length; i++) {
                if (!p.pixels[i]) continue;
                count++;
                const x = i % p.width, y = Math.floor(i / p.width);
                assert.ok(x > 0 && x < p.width - 1 && y > 0 && y < p.height - 1);
            }
            assert.ok(count > 3500);
        }
    }
});

test('snow reaches the root shelves and coping while a path stays open to the stairs', () => {
    const dry = bake('summer', 0), drift = bake('winter', 4);
    const index = (u, v) => ((u + v) / 2 - dry.top) * dry.width + u - v - dry.left;
    assert.notEqual(dry.pixels[index(368, 690)], drift.pixels[index(368, 690)]);
    assert.equal(dry.pixels[index(316, 646)], drift.pixels[index(316, 646)]);
    const { layer } = ashSkerry('summer', 0);
    assert.deepEqual(layer.pixels, ashSkerry('summer', 0).layer.pixels);
    assert.notDeepEqual(layer.pixels, ashSkerry('winter', 4).layer.pixels);
    assert.ok(layer.pixels.some(Boolean));
});
