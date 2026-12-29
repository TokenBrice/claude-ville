import test from 'node:test';
import assert from 'node:assert/strict';
import { AssetManager } from '../../claudeville/src/presentation/character-mode/AssetManager.js';

function seasonalLoad(t) {
    const manager = new AssetManager();
    t.after(() => manager.dispose());
    manager._entriesCache = [{ id: 'prop.tree.winter', seasonalOverlay: true }];
    const loads = [];
    manager._loadEntry = (_, { signal }) => new Promise(resolve => loads.push({ signal, resolve }));
    const first = new AbortController();
    const second = new AbortController();
    const request = signal => manager.requestSeasonalAssets('winter', { signal });
    const a = request(first.signal);
    const b = request(second.signal);
    assert.equal(loads.length, 1);
    return { manager, first, second, a, b, loads, request };
}

test('aborting the first seasonal caller preserves the shared load for a second caller', async t => {
    const { manager, first, a, b, loads, request } = seasonalLoad(t);
    first.abort();
    assert.equal(await a, false);
    assert.equal(loads[0].signal.aborted, false);
    assert.equal(manager._seasonalLoads.get('winter').callers, 1);
    loads[0].resolve();
    assert.equal(await b, true);
    assert.equal(manager._seasonalLoads.get('winter').callers, 0);
    assert.equal(await request(), true);
    assert.equal(loads.length, 1);
});

test('the last seasonal cancellation aborts the load and a new caller can retry immediately', async t => {
    const { first, second, a, b, loads, request } = seasonalLoad(t);
    second.abort();
    assert.equal(loads[0].signal.aborted, false);
    first.abort();
    assert.equal(loads[0].signal.aborted, true);
    const retry = request();
    assert.equal(loads.length, 2);
    loads[0].resolve();
    loads[1].resolve();
    assert.deepEqual(await Promise.all([a, b, retry]), [false, false, true]);
});

test('suspending the manager cancels shared seasonal work for both callers', async t => {
    const { manager, a, b, loads } = seasonalLoad(t);
    manager.suspend();
    assert.equal(loads[0].signal.aborted, true);
    loads[0].resolve();
    assert.deepEqual(await Promise.all([a, b]), [false, false]);
    assert.equal(manager._seasonalLoads.size, 0);
});
