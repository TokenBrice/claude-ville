import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSpriteManifest, pathForEntry } from '../sprites/manifest-utils.mjs';
import { validateManifest } from '../sprites/manifest-validator.mjs';

test('manifest validation allows cube warnings and fails on an unreferenced ID', (t) => {
    const manifest = loadSpriteManifest();
    const warn = t.mock.method(console, 'warn', () => {});
    const error = t.mock.method(console, 'error', () => {});
    const summary = t.mock.method(console, 'log', () => {});
    assert.equal(validateManifest(manifest), 0);
    assert.ok(warn.mock.calls.some(({ arguments: [message] }) => message.startsWith('WARN CUBE?:')));
    assert.match(summary.mock.calls[0].arguments[0], /unreferenced IDs: 0\s+warnings: [1-9]/);

    const effort = manifest.statusOverlays.find(({ id }) => id === 'overlay.status.effortLow');
    assert.ok(effort);
    manifest.statusOverlays.push({ ...effort, id: 'overlay.unusedTest', assetPath: pathForEntry(effort) });
    assert.equal(validateManifest(manifest), 1);
    assert.deepEqual(error.mock.calls.map(({ arguments: args }) => args), [
        ['UNREFERENCED: overlay.unusedTest has no code reference'],
    ]);
    assert.match(summary.mock.calls[1].arguments[0], /unreferenced IDs: 1\s+warnings: [1-9]/);
});
