// The villagers' night colour (owner decision, 2026-12): a costume names the
// agent, so at night a body keeps most of its own hue at the value the grade
// gives it. Ground, buildings and the light pools keep the indigo night.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { withPixelDocument } from './support/canvas-pixel-fixture.mjs';
import { nightBodyCell } from '../../claudeville/src/presentation/character-mode/AgentLayerRecords.js';
import { bodyNightPreimage, canvasBodyNight, canvasFrameGradeRgb } from '../../claudeville/src/presentation/character-mode/CanvasGrade.js';
import { evaluateGrade } from '../../claudeville/src/presentation/character-mode/GradeEvaluator.js';
import { GRADE_CONSTANTS, GRADE_GLSL } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { GRADE_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/grade.js';

const squash = text => text.replace(/\s+/g, ' ');
const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
// Chroma direction and size around grey, scale-free.
const tint = rgb => rgb.map(c => c / luma(rgb) - 1);
const dot = (a, b) => a.reduce((sum, c, i) => sum + c * b[i], 0);
// The share of the costume's own tint a colour still shows.
const kept = (rgb, own) => dot(tint(rgb), tint(own)) / dot(tint(own), tint(own));

const night = evaluateGrade({ minuteOfDay: 22 * 60, weather: { type: 'clear', intensity: 0, cloudCover: 0.08 } });
const COSTUMES = { rust: [0.62, 0.30, 0.20], moss: [0.30, 0.42, 0.24], teal: [0.20, 0.45, 0.46], ochre: [0.66, 0.52, 0.26] };

test('GLSL and WGSL hold the same share of the costume hue at the graded luma', () => {
    const { value } = GRADE_CONSTANTS.BODY_NIGHT_HUE;
    assert.equal(value, 0.75, 'the owner\'s choice');
    const share = `${value.toFixed(2)} * night`;
    assert.ok(squash(GRADE_GLSL).includes(`vec3 own = albedo * (dot(graded, GRADE_LUMA) / max(dot(albedo, GRADE_LUMA), 0.02)); return mix(graded, clamp(own, vec3(0.0), vec3(1.0)), ${share});`));
    assert.ok(squash(GRADE_WGSL).includes(`let own = albedo * (dot(graded, GRADE_LUMA) / max(dot(albedo, GRADE_LUMA), 0.02)); return mix(graded, clamp(own, vec3f(0.0), vec3f(1.0)), ${share});`));
});

test('a Canvas body lands on its own hue at the graded value, on the hybrid grade and the Canvas fills', () => {
    for (const postFx of [true, false]) {
        const bodyNight = canvasBodyNight(night, 1, { postFx });
        for (const [name, own] of Object.entries(COSTUMES)) {
            const plain = canvasFrameGradeRgb(own, night, { postFx });
            const held = canvasFrameGradeRgb(bodyNightPreimage(own, bodyNight), night, { postFx });
            assert.ok(kept(held, own) > 0.65, `${name} postFx ${postFx}: ${kept(held, own).toFixed(2)} of its hue`);
            // The blue night leaves a teal its hue anyway; it takes the warm ones.
            if (name !== 'teal') assert.ok(kept(held, own) > kept(plain, own) + 0.2, `${name}: more than the plain grade leaves`);
            assert.ok(Math.abs(luma(held) - luma(plain)) < 0.02, `${name}: colour, not light`);
        }
    }
});

test('no body is repainted by day, and a repainted cell is cached until the grade moves', () => {
    assert.equal(canvasBodyNight(night, 0), null);
    assert.equal(canvasBodyNight(null, 1), null);
    withPixelDocument(doc => {
        const sheet = doc.makeSprite(8, 4, data => {
            for (let i = 0; i < data.length; i += 4) data.set([158, 76, 51, i % 32 < 16 ? 255 : 0], i);
        });
        const bodyNight = canvasBodyNight(night, 1, { postFx: true });
        const cell = { sx: 0, sy: 0, sw: 8, sh: 4 };
        const painted = nightBodyCell(sheet, bodyNight, cell);
        assert.equal(nightBodyCell(sheet, { ...bodyNight }, cell), painted, 'one repaint per cell and grade key');
        assert.notEqual(nightBodyCell(sheet, canvasBodyNight(night, 0.5, { postFx: true }), cell), painted);
        const expected = bodyNightPreimage([158 / 255, 76 / 255, 51 / 255], bodyNight).map(c => Math.round(c * 255));
        const { data } = painted.getContext('2d').getImageData(0, 0, 8, 4);
        assert.deepEqual([...data.slice(0, 4)], [...expected, 255]);
        assert.equal(data[4 * 4 + 3], 0, 'clear texels stay clear');
    });
});

test('the frame hands the repaint to Canvas bodies only', () => {
    const frame = readFileSync(new URL('../../claudeville/src/presentation/character-mode/WorldFrameRenderer.js', import.meta.url), 'utf8');
    assert.match(frame, /const bodyNight = gpuWorldActive \? null : canvasBodyNight\(overlayLightGrade, waterMoodFor\(atmosphere\)\.night, \{ postFx: postFxActive \}\);/);
    assert.match(frame, /sprite\.canvasBodyNight = bodyNight;/);
});
