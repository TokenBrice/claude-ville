import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { readPng } from '../sprites/lib/png.mjs';

const repoRoot = resolve(import.meta.dirname, '../..');
const charsRoot = join(repoRoot, 'claudeville/assets/sprites/characters');
const CELL = 92;
const IDS = ['agent.deepseek.flash.high', 'agent.deepseek.flash'];

function cellMask(png, col, row, yMin = 0, yMax = CELL - 1) {
    const mask = new Uint8Array(CELL * CELL);
    for (let y = yMin; y <= yMax; y++) {
        for (let x = 0; x < CELL; x++) {
            const a = png.data[((row * CELL + y) * png.width + col * CELL + x) * 4 + 3];
            if (a >= 16) mask[y * CELL + x] = 1;
        }
    }
    return mask;
}

function maskIoU(a, b) {
    let inter = 0;
    let union = 0;
    for (let i = 0; i < a.length; i++) {
        if (a[i] || b[i]) union++;
        if (a[i] && b[i]) inter++;
    }
    return inter / Math.max(1, union);
}

test('deepseek flash and flash.high strips have zero non-empty 8-direction feet-audit failures', () => {
    let stdout = '';
    try {
        stdout = execFileSync(
            process.execPath,
            [
                join(repoRoot, 'scripts/sprites/feet-audit.mjs'),
                '--directions=s,se,e,ne,n,nw,w,sw',
                `--ids=${IDS.join(',')}`,
                '--json',
            ],
            { encoding: 'utf8', cwd: repoRoot },
        );
    } catch (error) {
        stdout = error.stdout || '';
    }
    assert.ok(stdout.length > 0, 'feet-audit must emit JSON');
    const report = JSON.parse(stdout);
    const nonEmptyFailures = [];
    for (const character of report.characters) {
        for (const strip of character.strips) {
            for (const group of strip.groups) {
                for (const [dir, entry] of Object.entries(group.directions)) {
                    for (const frame of entry.frames) {
                        if (!frame.pass && !frame.empty) {
                            nonEmptyFailures.push(`${character.id} ${group.name} ${dir}#${frame.frame}: ${frame.why.join('; ')}`);
                        }
                    }
                }
            }
        }
    }
    assert.deepEqual(nonEmptyFailures, [], `unexpected failing strip frames:\n${nonEmptyFailures.join('\n')}`);
});

test('deepseek flash and flash.high actions.png keep strict binary alpha and aligned sidecars', () => {
    for (const id of IDS) {
        const dir = join(charsRoot, id);
        const actions = readPng(join(dir, 'actions.png'));
        let semi = 0;
        for (let i = 3; i < actions.data.length; i += 4) {
            const a = actions.data[i];
            if (a !== 0 && a !== 255) semi++;
        }
        assert.equal(semi, 0, `${id}/actions.png must have zero semi-transparent pixels`);

        for (const suffix of ['material', 'occluder', 'emissive']) {
            const sidecar = readPng(join(dir, `actions.${suffix}.png`));
            assert.equal(sidecar.width, actions.width, `${id} ${suffix} width must match actions.png`);
            assert.equal(sidecar.height, actions.height, `${id} ${suffix} height must match actions.png`);
            if (suffix !== 'emissive') {
                for (let i = 3; i < actions.data.length; i += 4) {
                    assert.equal(
                        sidecar.data[i] > 0,
                        actions.data[i] > 0,
                        `${id} ${suffix} alpha mask diverged from actions.png at byte ${i}`,
                    );
                }
            }
        }
    }
});

test('agent.deepseek.flash.high preserves its back cloak in N/NE read and N errored poses', () => {
    const dir = join(charsRoot, 'agent.deepseek.flash.high');
    const sheet = readPng(join(dir, 'sheet.png'));
    const actions = readPng(join(dir, 'actions.png'));

    const idleNeCloak = cellMask(sheet, 3, 6, 54, 71);
    for (let row = 0; row < 4; row++) {
        const iou = maskIoU(idleNeCloak, cellMask(actions, 3, row, 54, 71));
        assert.ok(iou >= 0.85, `ne read frame ${row} lower cloak IoU ${iou.toFixed(2)} < 0.85`);
    }

    const idleNCloak = cellMask(sheet, 4, 6, 54, 71);
    for (const row of [0, 1, 2, 3, 46, 47, 48]) {
        const iou = maskIoU(idleNCloak, cellMask(actions, 4, row, 54, 71));
        assert.ok(iou >= 0.90, `n row ${row} lower cloak IoU ${iou.toFixed(2)} < 0.90`);
    }
});

test('agent.deepseek.flash.high N/NE read frames have no torso hole or stray left cloak-edge pixels', () => {
    const actions = readPng(join(charsRoot, 'agent.deepseek.flash.high/actions.png'));
    const pixelAt = (col, row, x, y) => {
        const i = ((row * CELL + y) * actions.width + col * CELL + x) * 4;
        return [actions.data[i], actions.data[i + 1], actions.data[i + 2], actions.data[i + 3]];
    };

    for (let row = 0; row < 4; row++) {
        for (const x of [38, 39]) {
            assert.deepEqual(
                pixelAt(4, row, x, 41),
                [0x1f, 0x3f, 0x30, 255],
                `n read row ${row} (${x},41) must be filled with cloak #1f3f30`,
            );
        }
        for (const x of [29, 30]) {
            assert.equal(
                pixelAt(3, row, x, 54)[3],
                0,
                `ne read row ${row} (${x},54) must be transparent (no stray cloak-edge pixel)`,
            );
        }
    }
});
