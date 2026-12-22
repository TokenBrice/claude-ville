// claude.sonnet wears one of six authored cloak hues, the same on the CPU bake,
// the GPU palette row and the portrait, and none of them near a status hue.
import assert from 'node:assert/strict';
import test from 'node:test';

import palettes from '../../claudeville/assets/sprites/characters/roster-palettes.json' with { type: 'json' };
import { STATUS_VISUALS } from '../../claudeville/src/config/theme.js';
import {
    applyPaletteSwap, ROBE_VARIANT_COUNT, shiftRobeColor, srgbToOklab,
} from '../../claudeville/src/domain/utils/PaletteSwap.js';
import { PALETTE_LUT_WIDTH, writePaletteRow } from '../../claudeville/src/presentation/character-mode/AgentLayerRecords.js';

const sonnet = palettes.models['agent.claude.sonnet'];
const hex = value => [1, 3, 5].map(i => parseInt(value.slice(i, i + 2), 16));
const mantle = [98, 48, 130];
const worn = variant => shiftRobeColor(mantle, variant, mantle, sonnet.robeTurns);
const distance = (a, b) => Math.hypot(...srgbToOklab(...a).map((v, i) => v - srgbToOklab(...b)[i]));

test('twelve crowd variants wear six distinct mantles', () => {
    const mantles = Array.from({ length: ROBE_VARIANT_COUNT }, (_, v) => worn(v));
    for (let a = 0; a < 6; a++) {
        for (let b = a + 1; b < 6; b++) assert.ok(distance(mantles[a], mantles[b]) >= 0.1, `${a} vs ${b}`);
    }
});

// The owner ruled out green cloaks: they read as a status. OKLab hue 100-190
// degrees is olive through emerald to blue-green; near-neutrals have no hue.
test('no turned mantle or crescent is green', () => {
    for (let v = 0; v < ROBE_VARIANT_COUNT; v++) {
        for (const source of [mantle, hex('#d59cfb')]) {
            const [, a, b] = srgbToOklab(...shiftRobeColor(source, v, source, sonnet.robeTurns));
            const hue = (Math.atan2(b, a) * 180 / Math.PI + 360) % 360;
            assert.ok(Math.hypot(a, b) < 0.025 || hue < 100 || hue > 190, `variant ${v} hue ${hue.toFixed(0)}`);
        }
    }
});

test('every turned shade keeps dE 0.08 from every status hue', () => {
    const status = Object.entries(STATUS_VISUALS).filter(([key]) => key !== 'completed');
    // Variants 0 and 6 are the authored violet, which already sat 0.069 from
    // the rate-limit orchid before this change.
    for (let v = 0; v < ROBE_VARIANT_COUNT; v++) {
        if (v % sonnet.robeTurns.length === 0) continue;
        for (const [r, g, b] of sonnet.robeColors) {
            const out = shiftRobeColor([r, g, b], v, [r, g, b], sonnet.robeTurns);
            for (const [key, { color }] of status) {
                assert.ok(distance(out, hex(color)) >= 0.08, `variant ${v} ${[r, g, b]} is near ${key}`);
            }
        }
    }
});

test('the GPU row matches the CPU bake and marks turned slots for the shader', () => {
    for (let v = 0; v < ROBE_VARIANT_COUNT; v++) {
        const row = new Uint8Array(PALETTE_LUT_WIDTH * 4);
        writePaletteRow(row, { model: 'agent.claude.sonnet', variant: v, trim: null });
        const rgba = new Uint8ClampedArray(sonnet.robeColors.flatMap(([r, g, b]) => [r, g, b, 255]));
        applyPaletteSwap(rgba, v, {
            robe: sonnet.robeAnchors, turns: sonnet.robeTurns, trim: [], targetTrim: null,
        });
        sonnet.robeColors.forEach(([r, g, b, anchor], i) => {
            const cpu = shiftRobeColor([r, g, b], v, sonnet.robeAnchors[anchor], sonnet.robeTurns);
            assert.deepEqual([...row.slice(4 * (i + 1), 4 * (i + 1) + 3)], cpu);
            assert.deepEqual([...rgba.slice(4 * i, 4 * i + 3)], cpu);
            assert.equal(row[4 * (i + 1) + 3], v % 6 === 0 ? 255 : 254);
        });
    }
});
