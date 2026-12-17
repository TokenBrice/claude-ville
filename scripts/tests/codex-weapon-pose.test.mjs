import test from 'node:test';
import assert from 'node:assert/strict';
import { CODEX_GRIP_PROFILES, codexWeaponPose } from '../../claudeville/src/presentation/character-mode/CodexWeaponPose.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { Compositor } from '../../claudeville/src/presentation/character-mode/Compositor.js';
import { DIRECTIONS, SpriteSheet } from '../../claudeville/src/presentation/character-mode/SpriteSheet.js';
import { getModelVisualIdentity } from '../../claudeville/src/presentation/shared/ModelVisualIdentity.js';

test('every Codex body has a valid authored grip for every animation cell and effort', () => {
    const sheet = new SpriteSheet(null);
    for (const model of ['codex', 'gpt-5.3-codex', 'gpt-5-3-codex-spark', 'gpt-5.4', 'gpt-5.5',
        'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-6-astra']) {
        for (const effort of ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
            const identity = getModelVisualIdentity(model, effort, 'codex');
            for (let dir = 0; dir < 8; dir++) for (let row = 0; row < 10; row++) {
                const cell = sheet.cell(row < 6 ? 'walk' : 'idle', dir, row < 6 ? row : row - 6);
                const pose = codexWeaponPose(identity.spriteId, { cell, dx: 0, dy: 0 }, DIRECTIONS[dir], identity.equipment);
                assert.ok(pose, `${model}/${effort}/${dir}/${row}`);
                assert.ok(Number.isInteger(pose.x) && pose.x > 0 && pose.x < 92);
                assert.ok(Number.isInteger(pose.y) && pose.y > 0 && pose.y < 92);
                assert.ok(Number.isFinite(pose.angle) && pose.scale > 0 && pose.scale <= 1);
                assert.ok(!pose.behindBody || pose.backLayer, 'hidden hands must carry the weapon behind the body');
                assert.equal(pose.palette.length, 4);
                assert.ok(pose.palette.every(color => /^#[\da-f]{6}$/i.test(color)));
                const scaled = codexWeaponPose(identity.spriteId, { cell, dx: 100, dy: -50, drawScale: 2,
                    bounds: { minX: 0, minY: 0, maxX: 92, maxY: 92 } }, DIRECTIONS[dir], identity.equipment);
                assert.equal(scaled.x, 100 + pose.x * 2);
                assert.equal(scaled.y, -50 + pose.y * 2);
            }
        }
    }
    for (const profile of Object.values(CODEX_GRIP_PROFILES)) {
        for (const direction of DIRECTIONS) assert.equal(profile.wrists[direction].length, 10);
    }
    assert.equal(codexWeaponPose('agent.claude.fable', {}, 's', 'runeblade'), null);
});

test('empty-handed Codex sheets preserve armor even when legacy policy requests color scrubbing', () => {
    for (const spriteId of ['agent.codex.default', 'agent.codex.default.b']) {
        assert.equal(AgentSprite.prototype._shouldScrubBakedCodexWeapon({ spriteId, suppressBakedWeapon: true }), false);
    }
});

test('authored Guild Vanguard carry uses runtime runeblade without drawing legacy back-wrench', () => {
    const sprite = Object.create(AgentSprite.prototype);
    sprite.assets = { has: () => true };
    sprite._drawWeaponAt = () => assert.fail('legacy back-wrench must not be drawn');
    sprite._drawCodexAssetEquipment = () => {};
    const identity = getModelVisualIdentity('gpt-5.4', 'none', 'codex');
    sprite._drawCodexEquipment(null, identity, { cell: { sy: 552 }, dx: 0, dy: 0, drawScale: 1,
        bounds: { minX: 20, minY: 20, maxX: 70, maxY: 80 } }, 'back', 'ne');
});
