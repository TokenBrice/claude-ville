import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readPng } from '../sprites/lib/png.mjs';

const repoRoot = resolve(import.meta.dirname, '../..');
const charactersRoot = join(repoRoot, 'claudeville/assets/sprites/characters');
const CELL = 92;
const DIRECTIONS = ['s', 'se', 'e', 'ne', 'n', 'nw', 'w', 'sw'];

const REPAIRED_IDS = [
    'agent.deepseek.flash.xhigh',
    'agent.deepseek.flash.xhigh.b',
    'agent.gemini.neon',
    'agent.gemini.neon.b',
    'agent.codex.gpt56sol',
    'agent.zai.glm',
];

function runFeetAudit(ids) {
    let stdout;
    try {
        stdout = execFileSync(
            process.execPath,
            [
                join(repoRoot, 'scripts/sprites/feet-audit.mjs'),
                '--directions=s,se,e,ne,n,nw,w,sw',
                `--ids=${ids.join(',')}`,
                '--json',
            ],
            { cwd: repoRoot, encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 },
        );
    } catch (error) {
        stdout = error.stdout;
    }
    return JSON.parse(stdout);
}

const report = runFeetAudit(REPAIRED_IDS);

test('A07c: all 6 repaired characters have zero non-empty feet-audit failures across all 8 directions', () => {
    assert.equal(report.characters.length, REPAIRED_IDS.length);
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

    assert.deepEqual(nonEmptyFailures, []);
});

test('A07c: repaired read and run cycles stay smoothly aligned with no floating fragments', () => {
    const byId = new Map(report.characters.map((ch) => [ch.id, ch]));
    const framesOf = (id, groupName, dir) => byId.get(id).strips[0].groups
        .find((group) => group.name === groupName).directions[dir].frames;

    for (const [id, dir] of [
        ['agent.deepseek.flash.xhigh', 'n'],
        ['agent.gemini.neon.b', 'n'],
        ['agent.codex.gpt56sol', 'nw'],
        ['agent.zai.glm', 'n'],
    ]) {
        for (const frame of framesOf(id, 'read', dir)) {
            assert.ok(Math.abs(frame.dx) <= 1, `${id} read ${dir}#${frame.frame} dx=${frame.dx} exceeds ±1px`);
            assert.ok(Math.abs(frame.dy) <= 1, `${id} read ${dir}#${frame.frame} dy=${frame.dy} exceeds ±1px`);
            assert.deepEqual(frame.fragments, []);
        }
    }

    const deepseekRunS = framesOf('agent.deepseek.flash.xhigh.b', 'run', 's');
    assert.deepEqual(deepseekRunS[1].fragments, [], 'detached 16px dust fragment must be cleared');

    const neonRunNe = framesOf('agent.gemini.neon', 'run', 'ne');
    for (const frame of neonRunNe) {
        assert.equal(frame.dy, 1, `agent.gemini.neon run ne#${frame.frame} should share uniform dy=+1`);
    }
});

test('A07c: repaired cells have hard binary alpha (0 or 255) and aligned companion sidecars', () => {
    const repairedCells = [
        { id: 'agent.deepseek.flash.xhigh', dir: 'n', rows: [0, 1, 2, 3] },
        { id: 'agent.deepseek.flash.xhigh.b', dir: 's', rows: [37] },
        { id: 'agent.gemini.neon', dir: 'ne', rows: [26] },
        { id: 'agent.gemini.neon.b', dir: 'n', rows: [0, 1, 2, 3] },
        { id: 'agent.codex.gpt56sol', dir: 'nw', rows: [0] },
        { id: 'agent.zai.glm', dir: 'n', rows: [0, 1, 2, 3] },
    ];

    for (const { id, dir, rows } of repairedCells) {
        const folder = join(charactersRoot, id);
        const actions = readPng(join(folder, 'actions.png'));
        const material = readPng(join(folder, 'actions.material.png'));
        const occluder = readPng(join(folder, 'actions.occluder.png'));
        assert.equal(material.width, actions.width);
        assert.equal(material.height, actions.height);
        assert.equal(occluder.width, actions.width);
        assert.equal(occluder.height, actions.height);

        const col = DIRECTIONS.indexOf(dir);
        for (const row of rows) {
            for (let y = 0; y < CELL; y++) {
                for (let x = 0; x < CELL; x++) {
                    const idx = ((row * CELL + y) * actions.width + col * CELL + x) * 4;
                    const alpha = actions.data[idx + 3];
                    assert.ok(alpha === 0 || alpha === 255, `${id} ${dir} row ${row} (${x},${y}) has semi-transparent alpha=${alpha}`);
                    assert.equal(material.data[idx + 3], alpha, `${id} material sidecar alpha mismatch at ${dir} row ${row} (${x},${y})`);
                    assert.equal(occluder.data[idx + 3], alpha, `${id} occluder sidecar alpha mismatch at ${dir} row ${row} (${x},${y})`);
                }
            }
        }

        const emissivePath = join(folder, 'actions.emissive.png');
        if (existsSync(emissivePath)) {
            const emissive = readPng(emissivePath);
            assert.equal(emissive.width, actions.width);
            assert.equal(emissive.height, actions.height);
        }
    }
});
