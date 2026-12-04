import test from 'node:test';
import { frameFixture, frameFogLayer, installFrameCanvas } from './support/world-frame.mjs';
import { renderWorldFrame } from '../../claudeville/src/presentation/character-mode/WorldFrameRenderer.js';
import assert from 'node:assert/strict';
import { assertShaderUses, scalarShaderFunction } from './support/shader-probe.mjs';
import { SCENE_FRAGMENT } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';
import { SCENE_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/scene.js';
import { MAP_SIZE } from '../../claudeville/src/config/constants.js';
import { COAST_FIELD_FLAGS } from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import { resetLookStrengths, setLookStrength } from '../../claudeville/src/presentation/character-mode/LookStrengths.js';
import { SEA_FRET_LAND_SHARE, SEA_FRET_THIN_FOG, seaFretLandShare, seaFretMistShare } from '../../claudeville/src/presentation/character-mode/WeatherRenderer.js';
import { GPU_RECORD_FLAGS, assignGpuRecordV9Fields } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';

// LA-7 — sea fret: the fog banks lie full on the water and thin over land.
// At look strength 0 the banks are today's (share 1, no flag); at 1 the land
// keeps SEA_FRET_LAND_SHARE of them.
test('the sea fret thins the banks over land by the la7 strength, and only then', () => {
    try {
        setLookStrength('la7', 0);
        assert.equal(seaFretLandShare(), 1);
        setLookStrength('la7', 0.5);
        assert.ok(Math.abs(seaFretLandShare() - (1 + SEA_FRET_LAND_SHARE) / 2) < 1e-9);
        setLookStrength('la7', 1);
        assert.equal(seaFretLandShare(), SEA_FRET_LAND_SHARE);
        assert.ok(SEA_FRET_LAND_SHARE > 0 && SEA_FRET_LAND_SHARE < 1, 'the land keeps some fog: thinned, never cleared');
    } finally {
        resetLookStrengths();
    }
});

// Every overcast knot carries fog 0.06–0.10 (preset 0.08 × 0.78–1.22), which
// laid the lowest bucket of banks over the open sea as camouflage blotches.
// With the sea fret on, that thin mist fades out; real fog keeps its banks.
test('the thin overcast mist fades out under la7 while real fog keeps its banks', () => {
    const overcast = { type: 'overcast', fog: 0.08 };
    try {
        setLookStrength('la7', 0);
        for (const weather of [overcast, { type: 'overcast', fog: 0.02 }, { type: 'rain', fog: 0.14 }, { type: 'fog', fog: 0.78 }]) {
            assert.equal(seaFretMistShare(weather), 1, `${weather.type} ${weather.fog}: today's banks at strength 0`);
        }
        setLookStrength('la7', 1);
        assert.equal(seaFretMistShare(overcast), 0);
        assert.equal(seaFretMistShare({ type: 'overcast', fog: 0.0976 }), 0, 'the thickest overcast knot is still mist');
        assert.equal(seaFretMistShare({ type: 'overcast', fog: 0 }), 0, 'a dry overcast mist too');
        assert.equal(seaFretMistShare({ type: 'rain', fog: 0.109 }), 1, 'the thinnest rain knot keeps its banks');
        assert.equal(seaFretMistShare({ type: 'storm', fog: 0.18 }), 1);
        assert.equal(seaFretMistShare({ type: 'fog', fog: 0.05 }), 1, 'fog weather always lays banks');
        assert.ok(SEA_FRET_THIN_FOG < 0.14 * 0.78 && SEA_FRET_THIN_FOG >= 0.08 * 1.22, 'the line falls between the overcast and rain presets');
        setLookStrength('la7', 0.5);
        assert.equal(seaFretMistShare(overcast), 0.5);
    } finally {
        resetLookStrengths();
    }
});

test('a sea-fret fog record packs its own flag bit, and an even bank packs none', () => {
    assert.equal(GPU_RECORD_FLAGS.seaFret, 1024);
    assert.equal(new Set(Object.values(GPU_RECORD_FLAGS)).size, Object.keys(GPU_RECORD_FLAGS).length, 'one bit per meaning');
    const fret = assignGpuRecordV9Fields({}, { id: 'ground:fog', seaFret: true }, 0.4, 'normal');
    assert.equal(fret.flags, GPU_RECORD_FLAGS.seaFret);
    const even = assignGpuRecordV9Fields({}, { id: 'ground:fog', seaFret: false }, 1, 'normal');
    assert.equal(even.flags, 0);
});

// All three paths cut the same land: a cell is water when it carries the
// coast flag `water` or lies off the map grid (the open sea past the shelf
// is left unclassified for the outer pass, its signed distance clamped, so
// neither the flag nor the distance alone finds it), and no dock or bridge
// covers it; outside the lattice is the sea.
test('Canvas thins land and covered cells while resident fog carries the land-share branch', t => {
    installFrameCanvas(t);
    const landShare = 0.625;
    const layer = frameFogLayer({ landShare });
    // Four adjacent coast texels: off-map, bare land, water, covered water.
    const waterFields = {
        x: -36, y: 0, cols: 4, rows: 1,
        coastField: Uint8Array.from([0, 0, 0, 0, 0, COAST_FIELD_FLAGS.water, 0, COAST_FIELD_FLAGS.water | COAST_FIELD_FLAGS.covered]),
    };
    const weatherRenderer = { groundFogLayer: () => layer, drawForeground() {} };
    const { renderer: canvas } = frameFixture();
    canvas.weatherRenderer = weatherRenderer;
    canvas._coastBake = { waterFields };
    assert.equal(renderWorldFrame(canvas), true);
    const cut = canvas._seaFretBanks.ctx.calls.find(call => call[0] === 'drawImage');
    assert.equal(cut[1], 'destination-out');
    assert.equal(cut[2], 1 - landShare);
    const mask = cut[3].getContext().image.data;
    assert.deepEqual([mask[3], mask[7], mask[11], mask[15]], [0, 255, 0, 255]);

    for (const backend of ['webgl', 'webgpu']) {
        const { renderer, scene } = frameFixture({ backend });
        renderer.weatherRenderer = weatherRenderer;
        renderer._coastBake = { waterFields };
        assert.equal(renderWorldFrame(renderer), true);
        const fog = scene[0].records.filter(record => record.textureKey === 'ground-fog-tile');
        assert.ok(fog.length > 0);
        assert.ok(fog.every(record => record.alpha === landShare && record.seaFret));
        layer.landShare = 1;
        assert.equal(renderWorldFrame(renderer), true);
        assert.ok(scene[1].records.filter(record => record.textureKey === 'ground-fog-tile')
            .every(record => record.alpha === 1 && !record.seaFret));
        layer.landShare = landShare;
    }
});

test('both resident fragment paths choose terrain, covered, water, and off-map alpha', () => {
    const vec2 = (x, y = x) => [x, y];
    const lessThan = (a, b) => a.some((value, i) => value < b[i]);
    const greaterThan = (a, b) => a.some((value, i) => value > b[i]);
    for (const source of [SCENE_FRAGMENT, SCENE_WGSL]) {
        const alpha = scalarShaderFunction(source, 'seaFretAlpha', ['world', 'landShare', 'inField', 'flags'],
            { vec2, vec2f: vec2, lessThan, greaterThan, any: Boolean }, body => body
                .replace(/(?:float sd|uint flags|let sd = 0\.0|let flags = 0) ;/g, '')
                .replace(/coastFieldAt \( world , &? ?sd , &? ?flags \)/g, 'inField')
                .replace(/vec2 tile =/g, 'let tile =')
                .replace(/any \( tile < vec2f \( ([^)]+)\) \)/g, 'lessThan(tile, vec2f($1))')
                .replace(/any \( tile > vec2f \( ([^)]+)\) \)/g, 'greaterThan(tile, vec2f($1))'));
        const covered = COAST_FIELD_FLAGS.covered;
        const water = COAST_FIELD_FLAGS.water;
        const share = 0.625;
        assert.equal(alpha({ x: 0, y: 0 }, share, false, 0), 1);
        assert.equal(alpha({ x: 0, y: 0 }, share, true, 0), share);
        assert.equal(alpha({ x: 0, y: 0 }, share, true, water), 1);
        assert.equal(alpha({ x: 0, y: 0 }, share, true, covered | water), share);
        assert.equal(alpha({ x: -100, y: 0 }, share, true, 0), 1);
        assert.equal(alpha({ x: 0, y: MAP_SIZE * 32 }, share, true, 0), 1);
        assert.equal(alpha({ x: -100, y: 0 }, share, true, covered), share);
        assertShaderUses(source, source === SCENE_FRAGMENT
            ? `(v_flags & ${GPU_RECORD_FLAGS.seaFret}u) != 0u ? seaFretAlpha(v_world, v_alpha) : v_alpha`
            : 'if ((v_flags & RECORD_FLAG_SEA_FRET) != 0u) recordAlpha = seaFretAlpha(v_world, v_alpha)');
    }
});
