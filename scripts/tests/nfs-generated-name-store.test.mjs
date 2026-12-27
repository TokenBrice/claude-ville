import test from 'node:test';
import assert from 'node:assert/strict';

import { GeneratedNameStore } from '../../claudeville/src/application/GeneratedNameStore.js';

const PREFIX = 'claudeville.generatedAgentName.v2:';
const NOW = 1_800_000_000_000;
const row = (name, t = NOW) => JSON.stringify({ n: name, t });

const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
test.afterEach(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
});

function storage(count = 512) {
    const values = new Map(Array.from({ length: count }, (_, i) => [
        PREFIX + 'old-' + i, row('Resident ' + i, NOW - count + i),
    ]));
    let keys;
    const area = {
        reads: 0,
        scans: 0,
        get length() { return values.size; },
        key(i) {
            this.scans++;
            keys ??= [...values.keys()];
            return keys[i] ?? null;
        },
        getItem(key) {
            this.reads++;
            return values.get(key) ?? null;
        },
        setItem(key, value) {
            keys = null;
            values.set(key, value);
        },
        removeItem(key) {
            keys = null;
            values.delete(key);
        },
    };
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: area });
    return { area, values };
}

test('500 unnamed arrivals at the storage cap use one scan and one roster prune', t => {
    const sessions = Array.from({ length: 500 }, (_, i) => ({ sessionId: 'new-' + i }));
    // Retry on a busy test worker so a scheduler pause alone cannot break the timing budget.
    const trials = 8;
    for (let trial = 0; trial < trials; trial++) {
        const { area, values } = storage();
        const world = { agents: new Map() };
        const agents = sessions.map(({ sessionId }) => ({
            id: sessionId, provider: 'claude', generateName() { return 'Villager ' + this.id; },
        }));
        const start = performance.now();
        const store = new GeneratedNameStore(world, () => NOW);
        store.rosterBatchIdentities = store.rosterIdentityKeys(sessions);
        for (const agent of agents) {
            store.assign(agent);
            world.agents.set(agent.id, agent);
        }
        const beforePrune = values.size;
        store.rosterBatchIdentities = null;
        const elapsed = performance.now() - start;

        t.diagnostic(`${area.reads} getItem calls, ${area.scans} key calls, ${elapsed.toFixed(2)} ms`);
        assert.ok(area.reads < 1500, `too many storage reads: ${area.reads}`);
        assert.equal(area.scans, 512);
        assert.equal(beforePrune, 1012);
        assert.equal(values.size, 512);
        assert.equal(values.has(PREFIX + 'old-499'), false);
        assert.equal(values.has(PREFIX + 'old-500'), true);
        for (const agent of agents) {
            assert.equal(values.get(PREFIX + 'anonymous:claude:' + agent.id), row(agent.name));
        }
        if (elapsed < 20) return;
        if (trial === trials - 1) assert.fail('500 arrivals exceeded 20 ms on every run');
    }
});

test('storage events update the index without re-enumerating storage', t => {
    const { area, values } = storage();
    const window = new EventTarget();
    const previousWindow = globalThis.window;
    globalThis.window = window;
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    const change = (key, newValue) => {
        if (key === null) values.clear();
        else if (newValue === null) area.removeItem(key);
        else area.setItem(key, newValue);
        window.dispatchEvent(Object.assign(new Event('storage'), { storageArea: area, key, newValue }));
    };
    const store = new GeneratedNameStore({ agents: new Map() }, () => NOW);
    assert.equal(store.lookup('other'), null);
    change(PREFIX + 'old-0', row('Refreshed'));
    change(PREFIX + 'old-2', null);
    change(PREFIX + 'other', row('Other tab'));
    assert.equal(store.lookup('other'), 'Other tab');
    store.remember('new', 'New');
    assert.equal(values.has(PREFIX + 'old-0'), true);
    assert.equal(values.has(PREFIX + 'old-1'), false);
    assert.equal(store.lookup('old-2'), null);
    assert.equal(values.size, 512);
    change(null, null);
    assert.equal(store.lookup('old-3'), null);
    assert.equal(area.scans, 512);
});

test('a full quota during a batch releases excess rows before retrying, without losing live names', () => {
    const { area, values } = storage();
    const write = area.setItem.bind(area);
    area.setItem = (key, value) => {
        if (values.size >= 513) throw new Error('QuotaExceededError');
        write(key, value);
    };
    const store = new GeneratedNameStore({ agents: new Map() }, () => NOW);
    store.rosterBatchIdentities = new Set(['old-0', 'one', 'two']);
    store.remember('one', 'First');
    store.remember('two', 'Second');
    store.rosterBatchIdentities = null;
    assert.equal(values.get(PREFIX + 'one'), row('First'));
    assert.equal(values.get(PREFIX + 'two'), row('Second'));
    assert.equal(values.has(PREFIX + 'old-0'), true);
    assert.equal(values.size, 512);
});

test('a cold roster probes past provider names and prior generated names', () => {
    storage(0);
    const world = { agents: new Map() };
    const store = new GeneratedNameStore(world, () => NOW);
    store.rosterBatchIdentities = new Set();
    for (const agent of [
        { id: 'a', name: 'Ada', _customName: true },
        { id: 'b', generateName: used => used.has('Ada') ? 'Fern' : 'Ada' },
        { id: 'c', generateName: used => used.has('Fern') ? 'Wren' : 'Fern' },
    ]) {
        store.assign(agent);
        world.agents.set(agent.id, agent);
    }
    store.rosterBatchIdentities = null;
    assert.deepEqual([...world.agents.values()].map(agent => agent.name), ['Ada', 'Fern', 'Wren']);
});

test('a transient read restriction preserves stored names and the cap on recovery', () => {
    const { area, values } = storage();
    const read = area.getItem;
    area.getItem = () => { throw new Error('SecurityError'); };
    const store = new GeneratedNameStore({ agents: new Map() }, () => NOW);
    store.remember('old-3', 'Memory only');
    assert.equal(store.lookup('old-3'), 'Memory only');
    assert.equal(values.get(PREFIX + 'old-3'), row('Resident 3', NOW - 509));
    area.getItem = read;
    store.remember('recovered', 'Recovered');
    assert.equal(values.size, 512);
    assert.equal(values.get(PREFIX + 'recovered'), row('Recovered'));
    assert.equal(store.lookup('old-4'), 'Resident 4');
});
