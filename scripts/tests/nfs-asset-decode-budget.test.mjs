import assert from 'node:assert/strict';
import test from 'node:test';

import { AssetManager } from '../../claudeville/src/presentation/character-mode/AssetManager.js';

const MiB = 1024 * 1024;
const STRIP_BUDGET = 160 * MiB;
const STRIP = { width: 736, height: 5060 };
const STRIP_BYTES = STRIP.width * STRIP.height * 4;
const settle = () => new Promise(resolve => setImmediate(resolve));

function managerFor(t, options) {
    const manager = new AssetManager(options);
    manager.manifest = {};
    manager._decodedLoaded = true;
    t.after(() => manager.dispose());
    return manager;
}

// Images that load at once and decode only when the test says so. As in a
// browser, clearing `src` rejects a running decode.
function heldImages(t) {
    const previous = globalThis.Image;
    const open = new Set();
    const fetched = [];
    const started = [];
    const stats = { peak: 0 };
    globalThis.Image = class {
        width = STRIP.width;
        height = STRIP.height;
        set src(path) {
            if (!path) {
                this.settleDecode?.(false);
                return;
            }
            this.path = path;
            fetched.push(path);
            queueMicrotask(() => (path.includes('missing') ? this.onerror?.() : this.onload?.()));
        }
        decode() {
            open.add(this);
            started.push(this.path);
            stats.peak = Math.max(stats.peak, open.size);
            return new Promise((resolve, reject) => {
                this.settleDecode = ok => {
                    open.delete(this);
                    if (ok) resolve();
                    else reject(new DOMException('decode failed', 'EncodingError'));
                };
            });
        }
        async finish(ok = true) {
            this.settleDecode(ok);
            await settle();
        }
    };
    t.after(() => { globalThis.Image = previous; });
    return { open, fetched, started, stats, next: () => open.values().next().value };
}

function addModel(manager, id, extra = {}) {
    manager._entryById.set(id, {
        id, actionStrip: { path: `${id}.png`, cell: 92, groups: { run: { rows: [0, 54] } } }, ...extra,
    });
    manager.bitmaps.set(id, { width: 736, height: 920 });
}

function clock(t) {
    const time = { now: 10_000 };
    t.mock.method(performance, 'now', () => time.now);
    return time;
}

test('at most four images decode at once and queued work follows priority', async t => {
    const images = heldImages(t);
    const manager = managerFor(t);
    const loads = [];
    for (let i = 0; i < 4; i++) loads.push(manager._loadOptionalImage(`first-${i}`));
    await settle();
    manager.retainProfileAssets('late', ['agent.late']);
    loads.push(
        manager._loadOptionalImage('strip', { priority: 3 }),
        manager._loadOptionalImage('sidecar'),
        manager._loadImage('base'),
        manager._loadOptionalImage('late', { priority: manager._decodePriority(1, 'agent.late') }),
    );
    await settle();
    assert.equal(images.fetched.length, 8, 'fetches do not wait for a decode slot');
    assert.equal(images.open.size, 4);
    assert.equal(manager.cacheStats().decodesQueued, 4);
    // Selection made while waiting overtakes the base sheet queued before it.
    manager.retainProfileAssets('late', ['agent.late'], { selected: true });
    while (images.open.size) {
        assert.ok(manager.cacheStats().decodesInFlight <= 4);
        await images.next().finish();
    }
    assert.ok((await Promise.all(loads)).every(result => result.ok));
    assert.deepEqual(images.started.slice(4), ['late', 'base', 'sidecar', 'strip']);
    assert.equal(images.stats.peak, 4);
    assert.equal(manager.cacheStats().decodesInFlight, 0);
});

test('a decode slot returns after a decode error, a missing file and an abort', async t => {
    const images = heldImages(t);
    const manager = managerFor(t);
    const running = new AbortController();
    const waiting = new AbortController();
    const loads = [
        manager._loadOptionalImage('undecodable'),
        manager._loadOptionalImage('aborted', { signal: running.signal }),
        manager._loadOptionalImage('missing-optional'),
        manager._loadImage('missing-required'),
    ];
    for (let i = 0; i < 4; i++) loads.push(manager._loadOptionalImage(`queued-${i}`));
    const withdrawn = manager._loadImage('withdrawn', { signal: waiting.signal });
    await settle();
    assert.equal(images.open.size, 4, 'missing files take no slot');
    waiting.abort();
    await assert.rejects(withdrawn, { name: 'AbortError' });
    running.abort();
    await images.next().finish(false);
    while (images.open.size) await images.next().finish();
    const results = await Promise.all(loads);
    assert.deepEqual(results.map(result => result.ok), [true, false, false, false, true, true, true, true]);
    assert.equal(images.started.includes('withdrawn'), false);
    assert.equal(images.stats.peak, 4);
    assert.equal(manager._decodeGate.active + manager._decodeGate.queued, 0);
});

test('suspension empties the gate and the resumed World can decode again', async t => {
    const images = heldImages(t);
    const manager = managerFor(t);
    for (let i = 0; i < 12; i++) addModel(manager, `agent.${i}`);
    for (let i = 0; i < 12; i++) manager.getActionStrip(`agent.${i}`);
    await settle();
    // Seasonal overlays load without a signal; only their generation is stale.
    const seasonal = manager._loadOptionalImage('seasonal');
    await settle();
    assert.equal(images.open.size, 4);
    manager.suspend();
    assert.equal(manager.cacheStats().actionStripReservedBytes, 0);
    await seasonal;
    await settle();
    assert.equal(images.started.length, 4, 'stale work leaves the queue without decoding');
    assert.equal(manager._decodeGate.active + manager._decodeGate.queued, 0);
    await manager.resume();
    manager.getActionStrip('agent.0');
    await settle();
    await images.next().finish();
    assert.ok(manager.actionStrips.has('agent.0'));
});

test('46 concurrent strip requests never pass the byte budget', async t => {
    const images = heldImages(t);
    const manager = managerFor(t);
    clock(t);
    let peak = 0;
    const sample = () => {
        const { actionStripAlbedoEstimateBytes, actionStripReservedBytes } = manager.cacheStats();
        peak = Math.max(peak, actionStripAlbedoEstimateBytes + actionStripReservedBytes);
    };
    for (let i = 0; i < 46; i++) {
        addModel(manager, `agent.${i}`);
        manager.retainProfileAssets(`profile-${i}`, [`agent.${i}`]);
    }
    for (let i = 0; i < 46; i++) manager.getActionStrip(`agent.${i}`);
    await settle();
    sample();
    assert.equal(manager._stripReservations.size, 11);
    while (images.open.size) {
        await images.next().finish();
        sample();
        // Draw what arrived, as a World frame would.
        for (const id of [...manager.actionStrips.keys()]) manager.getActionStrip(id);
    }
    t.diagnostic(`peak ${(peak / MiB).toFixed(1)} MiB of ${(46 * STRIP_BYTES / MiB).toFixed(1)} MiB requested`);
    assert.ok(peak <= STRIP_BUDGET);
    assert.equal(images.fetched.length, 11, 'refused strips are never fetched');
    assert.equal(images.stats.peak, 4);
    assert.equal(manager.actionStrips.size, 11);
    assert.equal(manager.cacheStats().actionStripReservedBytes, 0);
    assert.equal(manager._stripAlbedoBytes, 11 * STRIP_BYTES);
});

test('a failed or aborted strip decode returns its reserved bytes', async t => {
    const images = heldImages(t);
    const manager = managerFor(t);
    for (const id of ['agent.missing', 'agent.aborted', 'agent.orphan']) addModel(manager, id);
    manager.getActionStrip('agent.missing');
    manager.getActionStrip('agent.aborted');
    await settle();
    assert.ok(manager._stripFailures.has('agent.missing'));
    assert.equal(manager.cacheStats().actionStripReservedBytes, STRIP_BYTES, 'the missing file released its share');
    manager._actionStripLoadControllers.get('agent.aborted').abort();
    await settle();
    assert.equal(manager.cacheStats().actionStripReservedBytes, 0);
    // The strip decodes, but its character sheet never arrives.
    manager.bitmaps.delete('agent.orphan');
    t.mock.method(console, 'warn', () => {});
    let failSheet;
    const load = manager._loadOptionalImage;
    t.mock.method(manager, '_loadOptionalImage', function (path, options) {
        if (path.endsWith('sheet.png')) return new Promise(resolve => { failSheet = resolve; });
        return load.call(this, path, options);
    });
    const orphan = manager.requestCharacterAssets('agent.orphan');
    await settle();
    await images.next().finish();
    assert.equal(manager.cacheStats().actionStripReservedBytes, STRIP_BYTES, 'held until the sheet settles');
    failSheet({ img: null, ok: false, reason: 'missing' });
    assert.equal(await orphan, false);
    await settle();
    assert.equal(manager.cacheStats().actionStripReservedBytes, 0);
    assert.equal(manager.actionStrips.size, 0);
});

test('a selected model takes the place of an ordinary strip that is still loading', async t => {
    const images = heldImages(t);
    const manager = managerFor(t);
    for (let i = 0; i < 12; i++) addModel(manager, `agent.${i}`);
    for (let i = 0; i < 12; i++) manager.getActionStrip(`agent.${i}`);
    await settle();
    assert.equal(manager._stripReservations.has('agent.11'), false);
    manager.retainProfileAssets('selected', ['agent.11'], { selected: true });
    manager.getActionStrip('agent.11');
    await settle();
    assert.equal(manager._stripReservations.has('agent.11'), true);
    assert.equal(manager._stripReservations.has('agent.10'), false, 'the last strip in the queue gives way');
    assert.equal(manager._stripReservedBytes, 11 * STRIP_BYTES);
    while (images.open.size) await images.next().finish();
    assert.equal(images.started[4], 'assets/sprites/agent.11.png', 'selection also moves ahead in the decode queue');
    assert.ok(manager.actionStrips.has('agent.11'));
    assert.equal(manager._stripFailures.size, 0, 'a cancelled strip is not a failure');
});

test('a refused strip cools down until time, promotion or an eviction reopens it', async t => {
    const images = heldImages(t);
    const manager = managerFor(t);
    const time = clock(t);
    for (let i = 0; i < 500; i++) manager.retainProfileAssets(`profile-${i}`, [`agent.${i % 13}`]);
    for (let i = 0; i < 13; i++) addModel(manager, `agent.${i}`);
    for (let i = 0; i < 11; i++) manager.getActionStrip(`agent.${i}`);
    await settle();
    while (images.open.size) await images.next().finish();
    const draw = () => { for (let i = 0; i < 11; i++) manager.getActionStrip(`agent.${i}`); };
    const scans = t.mock.method(manager, '_stripVictims');
    const pinReads = t.mock.method(manager._activeProfilePins, 'values');
    const probe = async () => {
        draw();
        manager.getActionStrip('agent.11');
        await settle();
        return scans.mock.callCount();
    };
    for (let frame = 0; frame < 60; frame++) assert.equal(await probe(), 1);
    assert.ok(pinReads.mock.callCount() <= 1, 'unchanged pins are not rescanned');
    time.now += 1499;
    assert.equal(await probe(), 1);
    time.now += 1;
    assert.equal(await probe(), 2);
    // Repeating the same pin is not a change.
    const revision = manager._pinRevision;
    manager.retainProfileAssets('profile-0', ['agent.0']);
    assert.equal(manager._pinRevision, revision);
    // An eviction frees bytes, so the refused model loads at once.
    manager._releaseActionStrip('agent.5');
    manager.getActionStrip('agent.11');
    await settle();
    assert.ok(manager._stripReservations.has('agent.11'));
    await images.next().finish();
    // Selection does not wait for the cooldown either.
    draw();
    manager.getActionStrip('agent.12');
    await settle();
    assert.ok(manager._stripRefused('agent.12'));
    manager.retainProfileAssets('selected', ['agent.12'], { selected: true });
    manager.getActionStrip('agent.12');
    await settle();
    assert.ok(manager._stripReservations.has('agent.12'));
    assert.ok(manager._stripAlbedoBytes + manager._stripReservedBytes <= STRIP_BUDGET);
});

test('the idle sweep releases departed characters and keeps landmarks and drawn villagers', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    clock(t);
    const manager = managerFor(t);
    const image = () => ({ width: 2048, height: 2048, close: t.mock.fn() }); // 16 MiB
    const add = (id, channel = 'material') => {
        manager._entryById.set(id, { id, materialSidecar: true });
        manager.bitmaps.set(id, image());
        const source = image();
        manager.companions.get(channel).set(id, source);
        return source;
    };
    const kept = ['building.forge', 'prop.lantern', 'agent.drawn'].map(id => add(id));
    manager.manifest = { atlases: [{ id: 'world-pilot', ids: ['prop.lantern'], channels: { material: 'm.png' } }] };
    manager.atlasMetadata.set('world-pilot', { width: 2048, height: 2048 });
    const atlas = image();
    manager.atlasImages.set('world-pilot:material', atlas);
    const departed = Array.from({ length: 12 }, (_, i) => add(`agent.gone-${i}`));
    manager._materialDecodedLoaded = true;
    manager._scheduleSidecarSweep();
    t.mock.timers.tick(30_000);
    assert.equal(manager._evictedOptionalEntries.size, 0, 'nothing is unclaimed before the first drawn villager');

    manager.retainProfileAssets('drawn', ['agent.drawn']);
    manager.retainProfileAssets('leaving', ['agent.gone-0']);
    const worldRevision = manager.derivedArtGeneration;
    manager.releaseProfileAssets('leaving');
    t.mock.timers.tick(5_000);
    // 16 images are 256 MiB; four departures bring them to the 192 MiB mark.
    assert.equal(departed.filter(source => source.close.mock.callCount()).length, 4);
    for (const source of [...kept, atlas]) assert.equal(source.close.mock.callCount(), 0);
    assert.equal(manager.derivedArtGeneration, worldRevision, 'World descriptors survive a character eviction');

    // The periodic sweep keeps running without any pressure event.
    for (let i = 0; i < 2; i++) departed.push(add(`agent.later-${i}`));
    t.mock.timers.tick(30_000);
    assert.equal(departed.filter(source => source.close.mock.callCount()).length, 6);
    assert.equal(manager.getCompanion('building.forge', 'material'), kept[0]);
    assert.equal(manager.getAtlas('world-pilot', 'material'), atlas);
    assert.equal(manager._optionalReloads.size, 0, 'no evicted source is still being drawn');
    manager.suspend();
    assert.equal(manager._sidecarSweep, null);
});
