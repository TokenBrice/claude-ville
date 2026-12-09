import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSpriteManifest, pathForEntry } from '../sprites/manifest-utils.mjs';
import { validateManifest } from '../sprites/manifest-validator.mjs';
import { MATERIAL_CHANNELS } from '../../claudeville/src/presentation/character-mode/MaterialRegistry.js';
import {
    channelsForManifest,
    companionChannels,
} from '../sprites/channel-registry.mjs';
import { createAtlasPlan, resolveAtlasDefinition } from '../sprites/atlas-layout.mjs';
import { packFrames } from '../sprites/atlas-packing.mjs';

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

test('atlas packing fails loudly when the power-of-two page exceeds max height', () => {
    assert.throws(
        () => packFrames([
            { key: 'fixture.first', w: 30, h: 30 },
            { key: 'fixture.second', w: 30, h: 30 },
        ], { maxWidth: 32, maxHeight: 32, padding: 1, powerOfTwo: true }),
        (error) => {
            assert.match(error.message, /atlas page height budget exceeded/);
            assert.match(error.message, /64px required/);
            assert.match(error.message, /maximum is 32px/);
            assert.match(error.message, /32px over/);
            assert.match(error.message, /last packed frame: fixture\.second/);
            assert.match(error.message, /reduce atlas ids\/frames or raise maxHeight/);
            return true;
        },
    );
});

test('a page at the explicit height budget remains valid', () => {
    const layout = packFrames([
        { key: 'fixture.only', w: 30, h: 30 },
    ], { maxWidth: 32, maxHeight: 32, padding: 1, powerOfTwo: true });
    assert.equal(layout.width, 32);
    assert.equal(layout.height, 32);
});

test('channel enumeration follows the manifest contract and derives companions', () => {
    const futureChannels = [...MATERIAL_CHANNELS, 'normal'];
    const manifest = { materialContract: { channels: futureChannels } };
    assert.deepEqual(channelsForManifest(manifest), futureChannels);
    assert.deepEqual(companionChannels(futureChannels), futureChannels.slice(1));
});

test('the pilot trims only the unused power-of-two margins', () => {
    const manifest = loadSpriteManifest();
    const atlas = resolveAtlasDefinition(manifest, 'world-pilot');
    const compact = createAtlasPlan(manifest, atlas);
    const padded = createAtlasPlan(manifest, { ...atlas, powerOfTwo: true });
    assert.deepEqual(compact.frames, padded.frames);
    assert.deepEqual(compact.packOrder, padded.packOrder);
    const rects = Object.values(compact.frames).map(frame => frame.paddedRect);
    assert.equal(compact.width, Math.max(...rects.map(r => r.x + r.w)));
    assert.equal(compact.height, Math.max(...rects.map(r => r.y + r.h)));
});

test('manifest validation rejects malformed character portrait paths', (t) => {
    const manifest = loadSpriteManifest();
    t.mock.method(console, 'warn', () => {});
    const error = t.mock.method(console, 'error', () => {});
    t.mock.method(console, 'log', () => {});
    const fable = manifest.characters.find(({ id }) => id === 'agent.claude.fable');
    assert.ok(fable);
    fable.portrait = 'characters/other/portrait.png';
    assert.equal(validateManifest(manifest), 1);
    assert.ok(
        error.mock.calls.some(({ arguments: [msg] }) => /INVALID MANIFEST: agent\.claude\.fable portrait must sit under/.test(msg)),
    );
});
