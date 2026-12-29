import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { CODEX_WRIST_SPRITE_IDS } from '../../claudeville/src/presentation/character-mode/CodexWeaponStyles.js';
import { repoRoot } from '../sprites/manifest-utils.mjs';
import { makeOwnedTempDir } from './support/tmp.mjs';

const script = 'scripts/sprites/author-roster-channels.mjs';
const sprites = 'claudeville/assets/sprites';
const codex = 'agent.codex.default';
const astra = 'agent.codex.gpt6astra.c';

function fixture(t) {
    const root = makeOwnedTempDir(t, 'claudeville-wrists-');
    symlinkSync(join(repoRoot, 'node_modules'), join(root, 'node_modules'), 'junction');
    // Copy the modules so both the JSON import and CLI resolve the isolated file.
    for (const path of [
        script, 'scripts/sprites/manifest-utils.mjs', 'scripts/sprites/lib', 'claudeville/src',
        `${sprites}/manifest.yaml`, `${sprites}/luts`, `${sprites}/characters/roster-palettes.json`,
        `${sprites}/characters/${codex}/actions.png`,
        ...Array.from(CODEX_WRIST_SPRITE_IDS, id => `${sprites}/characters/${id}/sheet.png`),
    ]) {
        cpSync(join(repoRoot, path), join(root, path), { recursive: true });
    }
    const path = `${sprites}/characters/anchors.json`;
    const data = JSON.parse(readFileSync(join(repoRoot, path), 'utf8'));
    const anchors = join(root, path);
    function rejectWrite(...args) {
        // Distinct formatting catches even a rewrite with identical values.
        const before = Buffer.from(JSON.stringify(data) + '\n');
        writeFileSync(anchors, before);
        const result = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
        assert.ifError(result.error);
        assert.equal(result.status, 1, result.stderr);
        assert.doesNotMatch(result.stderr, /TypeError|SyntaxError|\n\s+at /);
        assert.deepEqual(readFileSync(anchors), before);
        return result.stderr;
    }
    return { root, anchors, data, rejectWrite };
}

test('write mode rejects orphaned, renamed and missing wristR models without rewriting anchors', t => {
    const { data: { models }, rejectWrite } = fixture(t);
    models['agent.codex.typo'] = models[astra];
    assert.match(rejectWrite(), /agent\.codex\.typo: orphaned hand-authored wristR/);

    delete models[astra];
    const diagnostic = rejectWrite(`--id=${codex}`);
    assert.match(diagnostic, /agent\.codex\.typo: orphaned hand-authored wristR/);
    assert.match(diagnostic, /agent\.codex\.gpt6astra\.c: missing hand-authored wristR/);

    delete models['agent.codex.typo'];
    assert.match(rejectWrite(`--id=${codex}`), /agent\.codex\.gpt6astra\.c: missing hand-authored wristR/);
});

test('a valid focused write preserves hand edits and the rest of the roster', t => {
    const { root, anchors, data } = fixture(t);
    data.models[codex].wristR.walk.s[0] = [47, 51];
    writeFileSync(anchors, JSON.stringify(data));
    const result = spawnSync(process.execPath, [script, `--id=${codex}`], { cwd: root, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(anchors, 'utf8')), data);
});

test('malformed wrist tracks fail authoring cleanly and yield null poses without shifting idle frames', async t => {
    const { root, data: { models }, rejectWrite } = fixture(t);
    models[codex].wristR.walk.s = {};
    models[astra].wristR.run.e[0] = [null, 42];
    const diagnostic = rejectWrite(`--id=${codex}`);
    assert.match(diagnostic, /agent\.codex\.default: wristR\.walk\.s expected 6 frames, got object/);
    assert.match(diagnostic, /agent\.codex\.gpt6astra\.c: wristR\.run\.e\[0\]/);

    const pose = await import(pathToFileURL(join(root, 'claudeville/src/presentation/character-mode/CodexWeaponPose.js')));
    assert.equal(pose.codexWeaponPose(codex, { cell: { sy: 0 }, dx: 0, dy: 0 }, 's', 'runeblade'), null);
    assert.equal(pose.CODEX_GRIP_PROFILES[codex].wrists.s[0], null);
    assert.deepEqual(pose.CODEX_GRIP_PROFILES[codex].wrists.s[6], models[codex].wristR.idle.s[0]);
    assert.equal(pose.codexPoseGripped(astra, 'run'), false);
    assert.equal(pose.wristAnchor(astra, 'run', 'e', 0), null);
    assert.deepEqual(pose.wristAnchor(astra, 'run', 'e', 1), models[astra].wristR.run.e[1]);
});
