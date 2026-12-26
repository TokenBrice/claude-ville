import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSpriteManifest, pathForEntry } from '../sprites/manifest-utils.mjs';
import {
    validateActionStripDirectionCells,
    validateManifest,
    validatePortraitImageData,
    warnOnBlockCubes,
} from '../sprites/manifest-validator.mjs';
import { MATERIAL_CHANNELS } from '../../claudeville/src/presentation/character-mode/MaterialRegistry.js';
import {
    channelsForManifest,
    companionChannels,
} from '../sprites/channel-registry.mjs';
import { createAtlasPlan, resolveAtlasDefinition } from '../sprites/atlas-layout.mjs';
import { packFrames } from '../sprites/atlas-packing.mjs';

test('manifest validation warns only on unexpected cube sprites and fails on an unreferenced ID', (t) => {
    const manifest = loadSpriteManifest();
    const warn = t.mock.method(console, 'warn', () => {});
    const error = t.mock.method(console, 'error', () => {});
    const summary = t.mock.method(console, 'log', () => {});
    assert.equal(validateManifest(manifest), 0);
    assert.equal(warn.mock.calls.length, 0);
    assert.match(summary.mock.calls[0].arguments[0], /unreferenced IDs: 0\s+warnings: 0/);

    const effort = manifest.statusOverlays.find(({ id }) => id === 'overlay.status.effortLow');
    assert.ok(effort);
    // One character keeps this second pass short; the dropped ones' files read as orphans.
    manifest.characters = manifest.characters.slice(0, 1);
    manifest.statusOverlays.push({ ...effort, id: 'overlay.unusedTest', assetPath: pathForEntry(effort) });
    // Reuse the tightly cropped carving atlas under a new, isolated prop ID.
    const carving = manifest.props.find(entry => entry.id === 'prop.carvedMotifs');
    manifest.props.push({ ...carving, id: 'prop.unexpectedCube', assetPath: pathForEntry(carving) });
    assert.equal(validateManifest(manifest), 1);
    assert.ok(warn.mock.calls.some(({ arguments: [message] }) => message.startsWith('WARN CUBE?: prop.unexpectedCube')));
    const errors = error.mock.calls.map(({ arguments: args }) => args);
    assert.deepEqual(errors.filter(([message]) => !message.startsWith('ORPHAN: characters/')), [
        ['UNREFERENCED: prop.unexpectedCube has no code reference'],
        ['UNREFERENCED: overlay.unusedTest has no code reference'],
    ]);
    assert.match(summary.mock.calls[1].arguments[0], /unreferenced IDs: 2\s/);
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
    // The first test validates the whole roster; one character is enough here.
    manifest.characters = [fable];
    fable.portrait = 'characters/other/portrait.png';
    assert.equal(validateManifest(manifest), 1);
    assert.ok(
        error.mock.calls.some(({ arguments: [msg] }) => /INVALID MANIFEST: agent\.claude\.fable portrait must sit under/.test(msg)),
    );
});

test('manifest validation validates optional portraitAlert and portraitCelebrate paths and dimensions', (t) => {
    const manifest = loadSpriteManifest();
    t.mock.method(console, 'warn', () => {});
    const error = t.mock.method(console, 'error', () => {});
    t.mock.method(console, 'log', () => {});
    const fable = manifest.characters.find(({ id }) => id === 'agent.claude.fable');
    assert.ok(fable);
    // All 46 roster characters now ship reactive alert and celebrate portraits.
    assert.equal(fable.portraitAlert, 'characters/agent.claude.fable/portrait.alert.png');
    assert.equal(fable.portraitCelebrate, 'characters/agent.claude.fable/portrait.celebrate.png');
    assert.equal(
        manifest.characters.filter((entry) => entry.portraitAlert && entry.portraitCelebrate).length,
        manifest.characters.length,
    );

    manifest.characters = [fable];
    fable.portraitAlert = 'characters/other/portrait.alert.png';
    fable.portraitCelebrate = 'characters/agent.claude.fable/sheet.png';
    assert.equal(validateManifest(manifest), 1);
    const messages = error.mock.calls.map(({ arguments: [msg] }) => msg);
    assert.ok(
        messages.some((msg) => /INVALID MANIFEST: agent\.claude\.fable portraitAlert must sit under/.test(msg)),
    );
    assert.ok(
        messages.some((msg) => /INVALID PORTRAIT: characters\/agent\.claude\.fable\/sheet\.png is 736x920, expected 64x64/.test(msg)),
    );
});

test('portrait image validator enforces 64x64 dimensions and binary alpha', (t) => {
    const error = t.mock.method(console, 'error', () => {});
    const validData = new Uint8Array(64 * 64 * 4);
    validData[3] = 255;
    assert.equal(validatePortraitImageData({ width: 64, height: 64, data: validData }, 'characters/test/portrait.alert.png'), 0);

    const semiData = new Uint8Array(64 * 64 * 4);
    semiData[3] = 255;
    semiData[7] = 128;
    assert.equal(validatePortraitImageData({ width: 64, height: 64, data: semiData }, 'characters/test/portrait.alert.png'), 1);
    assert.ok(
        error.mock.calls.some(({ arguments: [msg] }) => /semi-transparent pixels \(expected binary alpha\)/.test(msg)),
    );

    const wrongSize = new Uint8Array(32 * 32 * 4);
    wrongSize[3] = 255;
    assert.equal(validatePortraitImageData({ width: 32, height: 32, data: wrongSize }, 'characters/test/portrait.celebrate.png'), 1);
    assert.ok(
        error.mock.calls.some(({ arguments: [msg] }) => /is 32x32, expected 64x64/.test(msg)),
    );
});

test('action strip direction validator rejects opaque pixels in undeclared direction columns', (t) => {
    const error = t.mock.method(console, 'error', () => {});
    const cell = 8;
    const width = 8 * cell;
    const height = 2 * cell;
    const clean = new Uint8Array(width * height * 4);
    // Paint inside declared 'se' column (col 1) on row 0.
    clean[(0 * width + 1 * cell + 2) * 4 + 3] = 255;
    const strip = { cell, groups: { sit: { rows: [0, 1], directions: ['se', 'sw'] } } };
    assert.equal(validateActionStripDirectionCells({ width, height, data: clean }, strip, 'characters/test/actions.png'), 0);

    // Paint inside undeclared 'e' column (col 2) on row 0.
    const dirty = new Uint8Array(clean);
    dirty[(0 * width + 2 * cell + 2) * 4 + 3] = 255;
    assert.equal(validateActionStripDirectionCells({ width, height, data: dirty }, strip, 'characters/test/actions.png'), 1);
    assert.ok(
        error.mock.calls.some(({ arguments: [msg] }) => /paints 1 opaque px in undeclared direction e/.test(msg)),
    );
});

test('cropped layers retain separate corner and fill limits', t => {
    const warn = t.mock.method(console, 'warn', () => {});
    const manifest = { buildings: [{ id: 'building.command', layers: { banner: {} } }] };
    const png = { width: 10, height: 10, data: new Uint8Array(400) };
    const check = () => warnOnBlockCubes(manifest, () => png);
    for (const i of [0, 9]) png.data[i * 4 + 3] = 255;
    assert.equal(check(), 0);
    png.data[90 * 4 + 3] = 255;
    assert.equal(check(), 1);
    assert.match(warn.mock.calls.at(-1).arguments[0], /3 opaque corners/);
    png.data.fill(255);
    assert.equal(check(), 2);
    png.data[90 * 4 + 3] = png.data[99 * 4 + 3] = 0;
    assert.equal(check(), 1);
    assert.match(warn.mock.calls.at(-1).arguments[0], /fills 98%/);
});
