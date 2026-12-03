import test from 'node:test';
import assert from 'node:assert/strict';

import {
    MATERIALS,
    awakenBell,
    RECIPES,
    material,
    strikePlan,
} from '../../claudeville/src/presentation/shared/audio/cues/Materials.js';

const cents = (a, b) => 1200 * Math.log2(a / b);
const ratiosOf = recipe => recipe.partials.map(([ratio]) => ratio);

test('every struck partial sits within ±5 cents of its recipe row; a crack splits by Hz', () => {
    const f0 = 330;
    const recipes = [...MATERIALS.map(material), awakenBell('day'), awakenBell('night')];
    for (const recipe of recipes) {
        const plan = strikePlan(recipe, f0);
        assert.equal(plan.partials.length, recipe.partials.length);
        plan.partials.forEach(({ ratio, freqs }, i) => {
            const splitHz = recipe.doubletHz?.[i];
            if (splitHz) {
                assert.equal(freqs.length, 2);
                assert.ok(Math.abs(freqs[1] - freqs[0] - 2 * splitHz) < 1e-9);
                return;
            }
            for (const hz of freqs) {
                assert.ok(Math.abs(cents(hz, f0 * ratio)) <= 5, `row ${i}: ${hz} Hz vs ${f0 * ratio} Hz`);
            }
        });
    }
});

test('the cracked bell beats at 7 Hz on its prime', () => {
    const cracked = strikePlan(RECIPES.cracked, 220);
    const prime = cracked.partials.find(p => p.ratio === 1);
    assert.equal(Math.round(prime.freqs[1] - prime.freqs[0]), 7);
});

test('the awakening keeps its major-third bell by day and minor-third bell at night', () => {
    assert.deepEqual(ratiosOf(awakenBell('day')), [0.5, 1, 1.25, 2, 3]);
    assert.deepEqual(ratiosOf(awakenBell('night')), [0.5, 1, 1.2, 2, 3]);
});

test('a strike ends only after its longest partial is 66 dB down, and never above the band edge', () => {
    const plan = strikePlan(RECIPES.handbell, 659.26, { Dmul: 1.4 });
    const longest = Math.max(...plan.partials.map(p => p.t60));
    assert.ok(plan.endSec >= plan.attack + 1.1 * longest - 1e-12);
    const high = strikePlan(RECIPES.handbell, 4000, { sampleRate: 48000 });
    for (const partial of high.partials) {
        for (const hz of partial.freqs) assert.ok(hz < 48000 / 2.2);
    }
    assert.ok(high.partials.length < RECIPES.handbell.partials.length);
});
