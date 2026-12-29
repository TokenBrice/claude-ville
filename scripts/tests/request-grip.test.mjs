// The NEEDS YOU slip is held on the raised fist of the wait pose, never at the
// top of the head art, and keeps its parchment through the night grade.
import assert from 'node:assert/strict';
import test from 'node:test';

import anchors from '../../claudeville/assets/sprites/characters/anchors.json' with { type: 'json' };
import { drawRequest, waitHand } from '../../claudeville/src/presentation/character-mode/GuildGestures.js';
import { gradeTone } from '../../claudeville/src/presentation/character-mode/EffectStamps.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { validateHandAuthoredWristR, waitGripAt } from '../sprites/author-roster-channels.mjs';

const CELL = 92;

function image(width, height, boxes) {
    const data = new Uint8Array(width * height * 4);
    for (const [x0, y0, w, h] of boxes) {
        for (let y = y0; y < y0 + h; y++) {
            for (let x = x0; x < x0 + w; x++) data[(y * width + x) * 4 + 3] = 255;
        }
    }
    return { width, height, data };
}

function slip({ spriteId, direction, frameIndex, grade = null }) {
    const fills = [];
    const ctx = { save() {}, restore() {}, set fillStyle(value) { this.tone = value; }, fillRect(x, y, w, h) { fills.push({ x, y, w, h, tone: this.tone }); } };
    drawRequest(ctx, {
        agent: { status: AgentStatus.WAITING_ON_USER, signalCertainty: 'observed', waitReason: 'approval' },
        observation: { state: 'fresh' },
        direction,
        _spriteIdentity: { spriteId },
        _lightGrade: grade,
    }, { dx: 0, dy: 0, bounds: { minX: 30, maxX: 62, minY: 14, maxY: 80 }, markPose: { group: 'wait', frameIndex } }, false);
    return fills;
}

test('the grip is the raised arm, not the bobbing head beside it', () => {
    const idleRow = 6; // the standing idle cell of a base sheet
    const base = image(CELL, CELL * 10, [[30, idleRow * CELL + 20, 30, 60]]);
    // The head shifts one texel sideways and up; the arm rises on the right.
    const wait = image(CELL, CELL, [[30, 20, 30, 60], [29, 19, 30, 4], [66, 26, 4, 14]]);
    assert.deepEqual(waitGripAt(base, wait, CELL, 0, 0), [68, 26]);
});

test('every held wait frame has a generated fist, below the hat and wings', () => {
    for (const [id, model] of Object.entries(anchors.models)) {
        for (const [direction, frames] of Object.entries(model.waitGrip || {})) {
            assert.ok(frames.at(-1), `${id} ${direction} has no held grip`);
        }
    }
    // The staff finial (y 3) is what the silhouette finds on this pose; the fist is on the shaft.
    assert.deepEqual(waitHand('agent.claude.opus', 'se', 2), [63, 26]);
});

test('the slip stands on the fist and is not graded into the night', () => {
    const fills = slip({ spriteId: 'agent.claude.opus', direction: 1, frameIndex: 2 });
    const top = Math.min(...fills.map(f => f.y));
    const bottom = Math.max(...fills.map(f => f.y + f.h));
    assert.equal(bottom, 26 + 3, 'foot of the slip overlaps the top of the fist');
    assert.equal(top, bottom - 7);

    const grade = {
        purkinje: [0.4, 0.5, 0.8], saturation: 0.5, gain: [0.5, 0.6, 0.9], exposure: 0.5,
        lift: [0, 0, 0.05], gamma: [1, 1, 1], shadowTint: [1, 1, 1.2], highlightTint: [1, 1, 1.1], faceMix: 0,
    };
    assert.notEqual(gradeTone(fills.at(-1).tone, grade), fills.at(-1).tone, 'this grade does recolour');
    const night = slip({ spriteId: 'agent.claude.opus', direction: 1, frameIndex: 2, grade });
    assert.deepEqual(night.map(f => f.tone), fills.map(f => f.tone));
});

test('author-roster-channels validates hand-authored wristR in anchors.json rather than regenerating it', () => {
    const base = { height: CELL * 10 };
    const entry = { id: 'agent.codex.gpt6astra', actionStrip: { groups: { run: { rows: [21, 26] } } } };
    const shipped = anchors.models[entry.id].wristR;
    assert.deepEqual(validateHandAuthoredWristR(entry, base, CELL, shipped), []);

    // Hand-editing a valid coordinate in anchors.json stays valid without JS sync.
    const edited = structuredClone(shipped);
    edited.walk.s[0] = [62, 55];
    assert.deepEqual(validateHandAuthoredWristR(entry, base, CELL, edited), []);

    // Missing or malformed wristR for a gripped model fails validation.
    assert.ok(validateHandAuthoredWristR(entry, base, CELL, null).some(err => err.includes('missing hand-authored wristR')));
    const bad = structuredClone(shipped);
    bad.run.e[0] = [999, 10];
    assert.ok(validateHandAuthoredWristR(entry, base, CELL, bad).some(err => err.includes('wristR.run.e[0]')));
});
