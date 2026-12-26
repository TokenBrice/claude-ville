import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { CODEX_GRIP_PROFILES, codexWeaponPose } from '../../claudeville/src/presentation/character-mode/CodexWeaponPose.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { Compositor } from '../../claudeville/src/presentation/character-mode/Compositor.js';
import { DIRECTIONS, SpriteSheet } from '../../claudeville/src/presentation/character-mode/SpriteSheet.js';
import { getModelVisualIdentity } from '../../claudeville/src/presentation/shared/ModelVisualIdentity.js';

function decodeRgbaPng(bytes) {
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    const idat = [];
    for (let offset = 8; offset < bytes.length;) {
        const length = bytes.readUInt32BE(offset);
        const type = bytes.toString('ascii', offset + 4, offset + 8);
        if (type === 'IDAT') idat.push(bytes.subarray(offset + 8, offset + 8 + length));
        offset += 12 + length;
    }
    const raw = inflateSync(Buffer.concat(idat));
    const stride = width * 4;
    const data = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) {
        const filter = raw[y * (stride + 1)];
        const src = y * (stride + 1) + 1;
        const dst = y * stride;
        for (let i = 0; i < stride; i++) {
            const left = i >= 4 ? data[dst + i - 4] : 0;
            const up = y > 0 ? data[dst - stride + i] : 0;
            const upLeft = (y > 0 && i >= 4) ? data[dst - stride + i - 4] : 0;
            let pred = 0;
            if (filter === 1) pred = left;
            else if (filter === 2) pred = up;
            else if (filter === 3) pred = (left + up) >> 1;
            else if (filter === 4) {
                const p = left + up - upLeft;
                const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
                pred = (pa <= pb && pa <= pc) ? left : (pb <= pc ? up : upLeft);
            }
            data[dst + i] = (raw[src + i] + pred) & 0xff;
        }
    }
    return { width, height, data };
}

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

test('Terra run poseWrists stay aligned with shifted s/n/nw rows 21-26 in actions.png', () => {
    const CELL = 92;
    const expected = {
        s:  { coords: [[59,51], [59,51], [61,41], [62,48], [60,50], [61,41]], feetOffset: [19, 19, 31, 22, 20, 31] },
        n:  { coords: [[32,55], [30,53], [31,51], [32,46], [31,43], [31,52]], feetOffset: [18, 21, 21, 28, 29, 22] },
        nw: { coords: [[38,58], [31,51], [30,46], [29,41], [40,54], [45,55]], feetOffset: [15, 22, 29, 32, 19, 18] },
    };
    const identity = getModelVisualIdentity('gpt-5.6-terra', 'high', 'codex');
    const strip = decodeRgbaPng(readFileSync(new URL(
        '../../claudeville/assets/sprites/characters/agent.codex.gpt56terra/actions.png',
        import.meta.url,
    )));
    const alphaAt = (col, row, x, y) => strip.data[((row * CELL + y) * strip.width + col * CELL + x) * 4 + 3];
    for (const [direction, { coords, feetOffset }] of Object.entries(expected)) {
        const col = DIRECTIONS.indexOf(direction);
        for (let frame = 0; frame < 6; frame++) {
            const pose = codexWeaponPose(
                'agent.codex.gpt56terra',
                { cell: null, dx: 0, dy: 0, poseGroup: 'run', poseFrame: frame },
                direction,
                identity.equipment,
            );
            assert.deepEqual([pose.x, pose.y], coords[frame], `terra run ${direction}#${frame} wrist coordinates`);
            const row = 21 + frame;
            let feetY = -1;
            for (let y = CELL - 1; y >= 0 && feetY < 0; y--) {
                for (let x = 0; x < CELL; x++) {
                    if (alphaAt(col, row, x, y) > 0) { feetY = y; break; }
                }
            }
            assert.equal(
                feetY - pose.y,
                feetOffset[frame],
                `terra run ${direction}#${frame} wrist-to-foot offset drifted from actions.png row ${row}`,
            );
            const onFistOrCuff = alphaAt(col, row, pose.x, pose.y) > 0 || alphaAt(col, row, pose.x, pose.y - 2) > 0;
            assert.ok(onFistOrCuff, `terra run ${direction}#${frame} wrist (${pose.x},${pose.y}) off sprite`);
        }
    }
});
