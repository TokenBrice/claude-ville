import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadSpriteManifest, spritesRoot } from '../sprites/manifest-utils.mjs';
import { AssetManager, createDerivedArtQueue } from '../../claudeville/src/presentation/character-mode/AssetManager.js';

function managerFor(t) {
    const manager = new AssetManager();
    manager._derivedArtQueue = createDerivedArtQueue({ scheduleIdle: () => 0, now: () => 0 });
    t.after(() => manager.dispose());
    return manager;
}

function captureCrops(t) {
    const { document, HTMLCanvasElement } = globalThis;
    globalThis.HTMLCanvasElement = class {
        getContext() {
            return { drawImage: (source, ...rect) => Object.assign(this, { source, rect }) };
        }
    };
    globalThis.document = { createElement: () => new globalThis.HTMLCanvasElement() };
    t.after(() => Object.assign(globalThis, { document, HTMLCanvasElement }));
}

test('bridge lantern borrows local emission and crops only the two atlas companions', t => {
    captureCrops(t);
    const manager = managerFor(t);
    const id = 'prop.bridgeLanternPost';
    const entry = loadSpriteManifest().props.find(prop => prop.id === id);
    const { atlas } = entry.atlasFrame;
    const metadata = JSON.parse(readFileSync(join(spritesRoot, 'atlases', atlas + '.json'), 'utf8'));
    const { x, y, w, h } = metadata.frames[id].rect;
    const albedo = { width: w, height: h, close: t.mock.fn() };
    const emission = { width: w, height: h, close: t.mock.fn() };
    manager._entryById.set(id, entry);
    manager.bitmaps.set(id, albedo);
    manager.companions.get('emissive').set(id, emission);
    manager.atlasMetadata.set(atlas, metadata);
    for (const channel of ['albedo', 'material', 'emissive', 'occluder']) {
        manager.atlasImages.set(atlas + ':' + channel, { width: metadata.width, height: metadata.height });
    }
    const pending = manager.resolveMaterialChannels(id, null, { crop: true });
    assert.equal(pending.ready, false);
    assert.equal(pending.emissive, emission);
    assert.equal(pending.material, null);
    assert.equal(pending.occluder, null);
    manager._derivedArtQueue.tick();
    const local = manager.resolveMaterialChannels(id, null, { crop: true });
    assert.equal(local.ready, true);
    assert.equal(local.layout, 'frame-local');
    assert.equal(local.albedo, albedo);
    assert.equal(local.emissive, emission);
    for (const channel of ['material', 'occluder']) {
        const crop = local[channel];
        assert.equal(crop.width, 32);
        assert.equal(crop.height, 32);
        assert.equal(crop.source, manager.getAtlas(atlas, channel));
        assert.deepEqual(crop.rect, [x, y, w, h, 0, 0, w, h]);
        assert.equal(manager.getMaterialChannels(id)[channel], crop);
    }
    assert.equal(manager.cacheStats().materialCropEstimateBytes, 2 * w * h * 4);
    assert.equal(manager.cacheStats().derivedCanvasEstimateBytes, 2 * w * h * 4);
    // Even callers without an explicit crop hint must receive one UV space.
    assert.equal(manager.resolveMaterialChannels(id).material, null);
    manager._derivedArtQueue.tick();
    assert.equal(manager.resolveMaterialChannels(id).material.width, 32);
    manager.suspend();
    assert.equal(local.material.width, 0);
    assert.equal(local.occluder.width, 0);
    assert.equal(albedo.close.mock.callCount(), 0);
    assert.equal(emission.close.mock.callCount(), 0);
    assert.equal(manager.cacheStats().materialCropEstimateBytes, 0);
});

test('mixed sheets use the source rectangle for loose channels and tolerate missing frames and pages', t => {
    captureCrops(t);
    const manager = managerFor(t);
    const id = 'terrain.test';
    manager._entryById.set(id, { id, atlasFrame: { atlas: 'tiles', keyPrefix: id } });
    manager.atlasMetadata.set('tiles', { frames: {
        [id + '/1']: { rect: { x: 8, y: 4, w: 2, h: 2 }, sourceRect: { x: 2, y: 0, w: 2, h: 2 } },
    } });
    const sheet = { width: 4, height: 2 };
    const material = { width: 4, height: 2 };
    manager.bitmaps.set(id, sheet);
    manager.companions.get('material').set(id, material);
    manager.atlasImages.set('tiles:occluder', { width: 12, height: 8 });
    const noFrame = manager.resolveMaterialChannels(id, 'absent');
    assert.equal(noFrame.material, material);
    assert.equal(noFrame.occluder, null);
    assert.equal(noFrame.emissive, null);
    assert.equal(manager._derivedArtQueue.size, 0);
    assert.equal(manager.resolveMaterialChannels(id, '1').ready, false);
    manager._derivedArtQueue.tick();
    const local = manager.resolveMaterialChannels(id, '1');
    assert.deepEqual(local.material.rect, [2, 0, 2, 2, 0, 0, 2, 2]);
    assert.deepEqual(local.albedo.rect, local.material.rect);
    assert.deepEqual(local.occluder.rect, [8, 4, 2, 2, 0, 0, 2, 2]);
    assert.equal(local.emissive, null);
});

test('metadata is fetched once and atlas loads overlap albedo without racing loose dimension checks', async t => {
    const manager = managerFor(t);
    const reads = [], images = [];
    const manifest = {
        style: { assetVersion: 'test' },
        palettes: { claude: { trim: ['#d97757'] } },
        props: [{ id: 'prop.test', materialSidecar: true }],
        characters: [{ id: 'agent.undemanded' }],
        atlases: [{ id: 'page', metadata: 'page.json', channels: { material: 'page.png' } }],
    };
    manager._fetchText = async path => {
        reads.push(path);
        if (path.endsWith('manifest.yaml')) return JSON.stringify(manifest);
        return '{"width":4,"height":4}';
    };
    const parser = Promise.resolve({ load: JSON.parse });
    assert.equal(await manager.prepareMetadata({ parser }), true);
    assert.deepEqual(manager.palettes, manifest.palettes);
    let finishAlbedo;
    manager._loadImage = () => new Promise(resolve => { finishAlbedo = resolve; });
    manager._loadOptionalImage = async path => {
        images.push(path);
        return { img: { width: 4, height: 4 }, ok: true };
    };
    t.mock.method(console, 'warn', () => {});
    const ready = manager.load({ characterIds: [], materialAssets: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(images, ['page.png']);
    finishAlbedo({ img: { width: 2, height: 2 }, ok: true });
    assert.equal(await ready, true);
    assert.deepEqual(reads, ['assets/sprites/manifest.yaml', 'page.json?v=test']);
    assert.deepEqual(images, ['page.png', 'assets/sprites/props/prop.test.material.png']);
    assert.equal(manager.getCompanion('prop.test', 'material'), null);
    assert.match(manager.materialDebugSnapshot().optionalMisses[0].reason, /dimension/);
    assert.equal(manager.cacheStats().bitmaps, 1);
});

test('metadata cancellation and manifest parse errors leave the manifest retryable', async t => {
    const manager = managerFor(t);
    const controller = new AbortController();
    manager._fetchText = async () => '{}';
    const parser = { load: JSON.parse };
    const pending = manager.prepareMetadata({ parser, signal: controller.signal });
    controller.abort();
    assert.equal(await pending, false);
    assert.equal(manager.manifest, null);
    manager._fetchText = async () => 'invalid';
    await assert.rejects(manager.prepareMetadata({ parser }), /failed to parse YAML/);
    assert.equal(manager.manifest, null);
    assert.equal(manager.palettes, null);
    manager._fetchText = async () => '{}';
    assert.equal(await manager.prepareMetadata({ parser }), true);
    assert.deepEqual(manager.palettes, {});
});

test('pressure respects pins, prices strip companions and reloads evicted channels exactly once', async t => {
    const manager = managerFor(t);
    const id = 'agent.test';
    const entry = { id, materialSidecar: true, actionStrip: { path: 'characters/test/actions.png' } };
    manager._entryById.set(id, entry);
    manager._materialDecodedLoaded = true;
    const image = () => ({ width: 8, height: 2, close: t.mock.fn() });
    const base = image(), material = image(), strip = image(), stripMaterial = image();
    manager.bitmaps.set(id, base);
    manager.companions.get('material').set(id, material);
    manager.actionStrips.set(id, {
        image: strip, path: entry.actionStrip.path,
        channels: { albedo: strip, material: stripMaterial },
    });
    const before = manager.cacheStats();
    assert.equal(before.actionStripAlbedoEstimateBytes, 64);
    assert.equal(before.actionStripCompanionEstimateBytes, 64);
    assert.equal(before.actionStripEstimateBytes, 128);
    assert.equal(before.companionEstimateBytes, 64);
    assert.equal(before.retainedSourceEstimateBytes, 256);
    assert.equal(before.decodedImageEstimateBytes, 256);
    const pressure = () => manager.evictUnpinnedOptionalSidecars({ highWaterEstimateBytes: 1 });
    manager.retainProfileAssets('active', [id], { selected: true });
    assert.deepEqual(pressure(), { evicted: [], residentEstimateBytes: 128 });
    assert.equal(manager.resolveMaterialChannels(id).material, material);
    manager.releaseProfileAssets('active');
    assert.equal(pressure().residentEstimateBytes, 0);
    assert.equal(manager.cacheStats().retainedSourceEstimateBytes, 128);
    for (const source of [material, stripMaterial]) assert.equal(source.close.mock.callCount(), 1);
    for (const source of [base, strip]) assert.equal(source.close.mock.callCount(), 0);
    const load = t.mock.method(manager, '_loadOptionalImage', async () => ({ img: image(), ok: true }));
    for (let i = 0; i < 2; i++) {
        assert.equal(manager.resolveMaterialChannels(id).material, null);
        assert.equal(manager.getActionStrip(id).channels.material, null);
    }
    await Promise.all([...manager._optionalReloads.values(), manager._actionStripLoads.get(id)]);
    assert.equal(load.mock.callCount(), 2);
    assert.ok(manager.resolveMaterialChannels(id).material);
    assert.notEqual(manager.resolveMaterialChannels(id).material, material);
    assert.notEqual(manager.getActionStrip(id).channels.material, stripMaterial);
    assert.equal(manager.cacheStats().retainedSourceEstimateBytes, 256);
});

test('eviction cancels queued atlas crops and suspension rejects a stale optional decode', async t => {
    captureCrops(t);
    const manager = managerFor(t);
    const id = 'prop.test';
    manager._entryById.set(id, { id, atlasFrame: { atlas: 'page', key: id } });
    manager.manifest = { atlases: [{ id: 'page', channels: { material: 'page.png' } }] };
    manager.atlasMetadata.set('page', { width: 4, height: 4, frames: {
        [id]: { rect: { x: 1, y: 1, w: 2, h: 2 } },
    } });
    manager.atlasImages.set('page:material', { width: 4, height: 4 });
    const resolve = () => manager.resolveMaterialChannels(id, null, { crop: true });
    assert.equal(resolve().ready, false);
    assert.equal(manager.cacheStats().atlasEstimateBytes, 64);
    manager.evictUnpinnedOptionalSidecars({ highWaterEstimateBytes: 1 });
    assert.equal(manager._derivedArtQueue.size, 0);
    let cancelSignal, finish;
    manager._loadOptionalImage = (_, { signal }) => new Promise(done => {
        cancelSignal = signal;
        finish = done;
    });
    assert.equal(resolve().material, null);
    const reload = Promise.all(manager._optionalReloads.values());
    manager.suspend();
    assert.equal(cancelSignal.aborted, true);
    const stale = { width: 4, height: 4, close: t.mock.fn() };
    finish({ img: stale, ok: true });
    await reload;
    assert.equal(stale.close.mock.callCount(), 1);
    assert.equal(manager.cacheStats().atlasEstimateBytes, 0);
});

test('an interrupted first strip demand retries only missing channels after resume', async t => {
    const manager = managerFor(t);
    const id = 'agent.test';
    const entry = { id, actionStrip: { path: 'actions.png' }, materialSidecar: true, occluderSidecar: true };
    manager._entryById.set(id, entry);
    manager._decodedLoaded = manager._materialDecodedLoaded = true;
    const image = { width: 8, height: 2 };
    manager.actionStrips.set(id, {
        image, path: 'actions.png', companionsPending: true, channels: { albedo: image },
    });
    const calls = [];
    let finish;
    manager._loadOptionalImage = async path => {
        calls.push(path);
        if (path === 'actions.occluder.png' && !finish) return new Promise(done => { finish = done; });
        return { ok: true, img: { ...image } };
    };
    const strip = manager.getActionStrip(id);
    const pending = manager._actionStripLoads.get(id);
    await new Promise(resolve => setImmediate(resolve));
    const material = strip.channels.material;
    assert.ok(material);
    manager.suspend();
    const stale = { ...image, close: t.mock.fn() };
    finish({ ok: true, img: stale });
    await pending;
    assert.equal(stale.close.mock.callCount(), 1);
    assert.equal(await manager.resume(), true);
    assert.equal(manager.getActionStrip(id), strip);
    await manager._actionStripLoads.get(id);
    assert.equal(strip.channels.material, material);
    assert.ok(strip.channels.occluder);
    assert.deepEqual(calls, ['actions.material.png', 'actions.occluder.png', 'actions.occluder.png']);
});

test('layered pose demand keeps only active lighting rows and releases them on disposal', async t => {
    captureCrops(t);
    const manager = managerFor(t);
    manager._decodedLoaded = manager._materialDecodedLoaded = true;
    const id = 'agent.test';
    const entry = { id, actionStrip: { path: 'actions.png' }, materialSidecar: true, occluderSidecar: true };
    const image = { width: 80, height: 200 };
    const strip = {
        image, path: 'actions.png', meta: { groups: { read: { rows: [4, 6] } } },
        companionsPending: true, channels: { albedo: image },
    };
    manager._entryById.set(id, entry);
    manager.actionStrips.set(id, strip);
    const images = [];
    manager._loadOptionalImage = async () => {
        const img = { ...image, close: t.mock.fn() };
        images.push(img);
        return { ok: true, img };
    };
    assert.equal(manager.getActionStrip(id, { companions: false }), strip);
    assert.equal(manager.cacheStats().pending, 0);
    assert.equal(manager.actionGroupChannels(id, strip, 'read'), null);
    assert.equal(manager.actionGroupChannels(id, strip, 'read'), null);
    assert.equal(manager.cacheStats().pending, 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(manager.cacheStats().pending, 0);
    const group = manager.actionGroupChannels(id, strip, 'read');
    assert.equal(group.y, 40);
    assert.equal(images.length, 2);
    assert.equal(manager.cacheStats().actionStripGroupBytes, 2 * 80 * 30 * 4);
    for (const source of images) assert.equal(source.close.mock.callCount(), 1);
    for (const crop of Object.values(group.channels)) {
        assert.deepEqual(crop.rect, [0, 40, 80, 30, 0, 0, 80, 30]);
    }
    assert.equal(manager.actionGroupChannels(id, strip, 'read'), group);
    manager.dispose();
    assert.equal(group.channels.material.width, 0);
    assert.equal(manager.cacheStats().actionStripGroupBytes, 0);
});

test('concurrent and successive pose groups share one decode per channel and retry partial results', async t => {
    captureCrops(t);
    const manager = new AssetManager({ useStripGroups: true });
    t.after(() => manager.dispose());
    manager._materialDecodedLoaded = true;
    const id = 'agent.groups';
    const image = { width: 80, height: 100 };
    const meta = { path: 'actions.png', cell: 10, groups: {
        wait: { rows: [0, 1] }, sit: { rows: [2, 3] }, drink: { rows: [4, 8] },
    } };
    const strip = { image, meta, path: meta.path, companionsPending: true, channels: { albedo: image } };
    manager._entryById.set(id, { id, actionStrip: meta, materialSidecar: true, occluderSidecar: true });
    manager.actionStrips.set(id, strip);
    const calls = [], close = t.mock.fn();
    manager._loadOptionalImage = async path => {
        calls.push(path);
        if (calls.length === 2) return { ok: false, reason: 'transient' };
        return { ok: true, img: { ...image, close } };
    };
    const group = name => manager.actionGroupChannels(id, strip, name);
    const settle = () => new Promise(resolve => setImmediate(resolve));
    group('wait');
    group('sit');
    await settle();
    assert.equal(group('sit'), null);
    assert.equal(manager.cacheStats().actionStripGroupBytes, 0);
    assert.equal(calls.length, 2);
    strip.retryAt = 0;
    group('wait');
    group('sit');
    await settle();
    assert.equal(group('sit').y, 20);
    assert.equal(group('wait').y, 0);
    group('drink');
    await settle();
    assert.equal(group('drink').y, 40);
    assert.deepEqual(calls, ['actions.material.png', 'actions.occluder.png', 'actions.occluder.png']);
    assert.equal(manager.cacheStats().actionStripCompanionEstimateBytes, 80 * 100 * 8);
    const crop = group('sit').channels.material;
    manager.evictUnpinnedOptionalSidecars({ highWaterEstimateBytes: 1 });
    assert.equal(close.mock.callCount(), 2);
    assert.equal(group('sit').channels.material, crop);
    assert.equal(manager.cacheStats().actionStripCompanionEstimateBytes, 0);
    manager._releaseActionStrip(id);
    assert.equal(crop.width, 0);
    assert.equal(close.mock.callCount(), 2);
    assert.equal(manager.cacheStats().actionStripGroupBytes, 0);
    assert.equal(manager.cacheStats().actionStripEstimateBytes, 0);
});

test('missing optional strips back off and eventually stop retrying', async t => {
    const manager = managerFor(t);
    const id = 'agent.missing';
    manager._entryById.set(id, { id, actionStrip: { path: 'actions.png' } });
    manager.bitmaps.set(id, {});
    const load = manager._loadOptionalImage = t.mock.fn(async () => ({ ok: false, reason: 'missing' }));
    let now = 100;
    t.mock.method(Date, 'now', () => now);
    for (let i = 0; i < 8; i++) {
        for (let frame = 0; frame < 5; frame++) {
            assert.equal(manager.getActionStrip(id), null);
            await manager._actionStripLoads.get(id);
        }
        assert.equal(load.mock.callCount(), Math.min(i + 1, 3));
        now += 120000;
    }
});

test('strip albedo stays byte bounded, favors selected and recently drawn models and releases evicted pixels', t => {
    const manager = managerFor(t);
    const close = t.mock.fn();
    const insert = index => {
        const image = { width: 736, height: 5060, close };
        manager._commitActionStrip({ id: 'agent.' + index, strip: { image, channels: { albedo: image } } },
            { generation: manager._loadGeneration });
    };
    for (let i = 0; i < 11; i++) insert(i);
    manager.retainProfileAssets('selected', ['agent.0'], { selected: true });
    manager.getActionStrip('agent.1');
    insert(11);
    assert.equal(manager.actionStrips.has('agent.2'), false);
    assert.ok(manager.actionStrips.has('agent.0') && manager.actionStrips.has('agent.1'));
    for (let i = 12; i < 46; i++) insert(i);
    assert.ok(manager.cacheStats().actionStripAlbedoEstimateBytes <= 160 * 1024 * 1024);
    assert.equal(close.mock.callCount(), 46 - manager.actionStrips.size);
    manager.dispose();
    assert.equal(close.mock.callCount(), 46);
});

test('saturated strip demand checks the real victim before decode and admits a waiting primary', async t => {
    const manager = managerFor(t);
    const image = () => ({ width: 736, height: 5060 });
    const meta = { path: 'actions.png', cell: 92, groups: { run: { rows: [49, 54] } } };
    const incoming = 'agent.waiting';
    manager._entryById.set(incoming, { id: incoming, actionStrip: meta });
    manager.bitmaps.set(incoming, {});
    const load = manager._loadOptionalImage = t.mock.fn(async () => ({ ok: true, img: image() }));
    for (let i = 0; i < 11; i++) {
        const id = 'agent.' + i;
        const albedo = image();
        manager._commitActionStrip({ id, strip: { image: albedo, channels: { albedo } } },
            { generation: manager._loadGeneration });
        manager.retainProfileAssets(id, [id], { selected: i === 0 });
    }
    // The oldest strip is a cold selected model. All ordinary models outrank
    // an unpinned speculative load, even when they too are cold.
    for (let i = 0; i < 120; i++) {
        manager.getActionStrip(incoming);
        await manager._actionStripLoads.get(incoming);
    }
    assert.equal(load.mock.callCount(), 0);
    for (let i = 1; i < 11; i++) manager.getActionStrip('agent.' + i);
    manager.retainProfileAssets(incoming, [incoming]);
    await manager._ensureActionStrip(incoming);
    assert.equal(load.mock.callCount(), 0, 'equal priority cannot displace the hot ordinary victim');
    manager.retainProfileAssets(incoming, [incoming], { primary: true });
    await manager._ensureActionStrip(incoming);
    assert.equal(load.mock.callCount(), 1);
    assert.ok(manager.actionStrips.has(incoming));
    assert.ok(manager.actionStrips.has('agent.0'));
    assert.equal(manager.actionStrips.has('agent.1'), false);
});

test('permanent strip channel failures settle independently and publish surviving lighting rows', async t => {
    captureCrops(t);
    const manager = new AssetManager({ useStripGroups: true });
    t.after(() => manager.dispose());
    manager._materialDecodedLoaded = true;
    let now = 100;
    t.mock.method(Date, 'now', () => now);
    const id = 'agent.partial';
    const meta = { path: 'actions.png', cell: 10, groups: { wait: { rows: [1, 2] }, read: { rows: [3, 4] } } };
    manager._entryById.set(id, { id, actionStrip: meta, materialSidecar: true, occluderSidecar: true, emissiveSidecar: true });
    const calls = [];
    manager._loadOptionalImage = async path => {
        calls.push(path);
        if (path.endsWith('occluder.png')) return { ok: false, reason: 'missing' };
        if (path.endsWith('emissive.png')) throw new Error('decode error');
        return { ok: true, img: { width: 80, height: 50 } };
    };
    await manager._ensureActionStrip(id);
    const strip = manager.actionStrips.get(id);
    const group = name => manager.actionGroupChannels(id, strip, name);
    for (let i = 0; i < 8; i++) {
        group('wait');
        await new Promise(resolve => setImmediate(resolve));
        if (i < 2) assert.equal(group('wait'), null);
        else assert.deepEqual(group('wait').channels.material.rect, [0, 10, 80, 20, 0, 0, 80, 20]);
        now += 120000;
    }
    manager._releaseWarmStrip();
    group('read');
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(group('read').channels.material);
    manager.getActionStrip(id);
    await manager._actionStripLoads.get(id);
    assert.equal(strip.companionsPending, false);
    assert.ok(strip.channels.material);
    for (const channel of ['occluder', 'emissive']) {
        assert.equal(calls.filter(path => path.endsWith(channel + '.png')).length, 3);
    }
    assert.equal(manager.materialDebugSnapshot().optionalMisses.length, 2);
});

test('one aborted caller cannot cancel a shared character load', async t => {
    const manager = managerFor(t);
    const id = 'agent.join';
    manager.manifest = {};
    manager._entryById.set(id, { id });
    let finish, signal;
    manager._loadCharacterEntry = (_, options) => new Promise(resolve => {
        signal = options.signal;
        finish = resolve;
    });
    const caller = new AbortController();
    const first = manager.requestCharacterAssets(id, { signal: caller.signal });
    const second = manager.requestCharacterAssets(id);
    caller.abort();
    assert.equal(await first, false);
    assert.equal(signal.aborted, false);
    finish(true);
    assert.equal(await second, true);
    assert.equal(manager._buildAlphaMask({ width: 0, height: 0 }).length, 0);
});

test('a sheet arriving after companion enumeration still receives its material', async t => {
    const manager = managerFor(t);
    const id = 'agent.late';
    manager.manifest = { atlases: [{}] };
    manager._entryById.set(id, { id, materialSidecar: true });
    let finish;
    manager._loadAtlas = () => new Promise(resolve => { finish = resolve; });
    manager._loadOptionalImage = async () => ({ ok: true, img: { width: 1, height: 1 } });
    const loading = manager._decodeMaterialAssets({ generation: manager._loadGeneration });
    manager.bitmaps.set(id, { width: 1, height: 1 });
    finish();
    assert.equal(await loading, true);
    assert.ok(manager.companions.get('material').has(id));
});

test('seasonal requests cancel on suspend and retry missing art', async t => {
    const manager = managerFor(t);
    const id = 'prop.tree.winter';
    manager._entriesCache = [{ id, seasonalOverlay: true }];
    let signal, finish;
    manager._loadEntry = (_, options) => new Promise(resolve => {
        signal = options.signal;
        finish = resolve;
    });
    const pending = manager.requestSeasonalAssets('winter');
    manager.suspend();
    assert.equal(signal.aborted, true);
    finish();
    assert.equal(await pending, false);
    manager._suspended = false;
    manager._loadEntry = async () => { manager.missing.add(id); };
    assert.equal(await manager.requestSeasonalAssets('winter'), false);
    manager._loadEntry = async () => { manager.missing.delete(id); };
    assert.equal(await manager.requestSeasonalAssets('winter'), true);
});
