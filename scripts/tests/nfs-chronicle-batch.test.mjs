import test from 'node:test';
import assert from 'node:assert/strict';

import { ChronicleLog } from '../../claudeville/src/application/ChronicleLog.js';
import { AuroraGate } from '../../claudeville/src/application/AuroraGate.js';
import { ChronicleDressingLedger } from '../../claudeville/src/application/MonumentRules.js';
import { AgentBiographyService } from '../../claudeville/src/application/AgentBiographyService.js';
import { RelationshipAffinityService } from '../../claudeville/src/application/RelationshipAffinityService.js';
import { SpendLedger } from '../../claudeville/src/application/SpendLedger.js';
import {
    BIOGRAPHY_RETENTION_MAX_ROWS,
    ChronicleStore,
    EVENT_RETENTION_MAX_ROWS,
    LIFETIME_COMMIT_ID_LIMIT,
    PRUNE_CHUNK_KEYS,
    RECORDED_TRAIL_INTERVAL_MS,
    eventRetentionCutoff,
} from '../../claudeville/src/infrastructure/ChronicleStore.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import {
    TrailRenderer,
    trailPersistIntervalMs,
} from '../../claudeville/src/presentation/character-mode/TrailRenderer.js';

const DAY = 24 * 60 * 60 * 1000;
const KEY_PATHS = {
    auroraLog: 'localDate', manifests: 'id', monuments: 'id', trailSamples: 'id', affinities: 'pairKey',
    biographies: 'identityKey', events: 'id', meta: 'key',
};

// An IndexedDB with only the members the specification defines (an index has
// no delete()), auto-committing transactions that reject late requests, and a
// log of every transaction with the rows it touched.
function specDb(seed = {}) {
    const tables = Object.fromEntries(Object.entries(KEY_PATHS)
        .map(([name, key]) => [name, new Map((seed[name] || []).map(row => [row[key], row]))]));
    const log = [];
    const compare = (a, b) => (a === b ? 0 : a < b ? -1 : 1);
    const inRange = (key, range) => !range
        || ((range.lower === undefined || key >= range.lower) && (range.upper === undefined || key <= range.upper));
    return {
        tables,
        log,
        writes: name => log.filter(tx => tx.mode === 'readwrite' && (!name || tx.names.includes(name))),
        transaction(scope, mode = 'readonly') {
            const names = [scope].flat();
            const entry = { names, mode, puts: 0, deletes: 0 };
            log.push(entry);
            const tx = {};
            let pending = 0;
            let finished = false;
            const settleSoon = () => setImmediate(() => {
                if (pending || finished) return;
                finished = true;
                tx.oncomplete?.();
            });
            const request = (produce, req = {}) => {
                if (finished) throw new Error('TransactionInactiveError');
                pending++;
                setImmediate(() => {
                    req.result = produce();
                    req.onsuccess?.();
                    pending--;
                    settleSoon();
                });
                return req;
            };
            tx.objectStore = name => {
                assert.ok(names.includes(name), `${name} is outside the transaction scope`);
                const table = tables[name];
                const writable = () => assert.equal(mode, 'readwrite');
                const remove = key => {
                    writable();
                    entry.deletes++;
                    table.delete(key);
                };
                const source = field => {
                    const matching = range => [...table]
                        .filter(([, row]) => row[field] !== undefined && inRange(row[field], range))
                        .sort(([ka, a], [kb, b]) => compare(a[field], b[field]) || compare(ka, kb));
                    return {
                        getAllKeys: (range = null, count = 0) => request(() => {
                            const keys = matching(range).map(([key]) => key);
                            return count ? keys.slice(0, count) : keys;
                        }),
                        openCursor(range = null, direction = 'next') {
                            const rows = matching(range);
                            if (direction === 'prev') rows.reverse();
                            const req = {};
                            const step = () => {
                                const [primaryKey, value] = rows.shift() || [];
                                return value ? {
                                    key: value[field], primaryKey, value,
                                    delete: () => remove(primaryKey),
                                    continue: () => request(step, req),
                                } : null;
                            };
                            return request(step, req);
                        },
                    };
                };
                return {
                    ...source(KEY_PATHS[name]),
                    indexNames: { contains: () => true },
                    index: source,
                    get: key => request(() => table.get(key)),
                    count: () => request(() => table.size),
                    delete: key => request(() => remove(key)),
                    put(row) {
                        writable();
                        const copy = structuredClone(row);
                        return request(() => { entry.puts++; table.set(copy[KEY_PATHS[name]], copy); });
                    },
                };
            };
            settleSoon();
            return tx;
        },
    };
}

function openStore(t, seed) {
    const previous = globalThis.IDBKeyRange;
    globalThis.IDBKeyRange = {
        bound: (lower, upper) => ({ lower, upper }),
        lowerBound: lower => ({ lower }),
        upperBound: upper => ({ upper }),
    };
    const store = new ChronicleStore({ dbName: 'nfs-batch-test' });
    const db = specDb(seed);
    store.db = db;
    t.after(() => {
        store.db = null;
        store.close();
        globalThis.IDBKeyRange = previous;
    });
    return { store, db };
}

// Real macrotasks, usable while setTimeout is mocked.
async function settle(rounds = 12) {
    for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
}

function pageEvents(t) {
    const previous = [globalThis.addEventListener, globalThis.removeEventListener];
    const target = new EventTarget();
    globalThis.addEventListener = target.addEventListener.bind(target);
    globalThis.removeEventListener = target.removeEventListener.bind(target);
    t.after(() => { [globalThis.addEventListener, globalThis.removeEventListener] = previous; });
    return target;
}

const resident = { id: 'a', name: 'Ada', provider: 'claude', projectPath: '/work/town' };

async function openLog(t, store) {
    const log = new ChronicleLog({ store }).start();
    t.after(() => log.stop());
    await log.flush();
    return log;
}

test('fifty Chronicle events inside the window share one transaction', async t => {
    const { store, db } = openStore(t);
    const log = await openLog(t, store);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    assert.ok(store.writeBatchMs >= 1000 && store.writeBatchMs <= 2000);

    for (let i = 0; i < 50; i++) {
        log.record('arrived', { ...resident, id: `a${i}` });
        if (i % 10 === 9) await settle(1);
    }
    assert.equal(db.writes('events').length, 0);
    t.mock.timers.tick(store.writeBatchMs);
    await settle();
    assert.deepEqual(db.writes('events').map(tx => tx.puts), [50]);
    assert.equal(db.tables.events.size, 50);
});

test('an agent that needs the operator is stored at once with everything buffered', async t => {
    const { store, db } = openStore(t);
    const log = await openLog(t, store);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    log.record('arrived', resident);
    log.record('waiting', resident);
    log.record('errored', resident);
    await settle();
    assert.deepEqual(db.writes('events').map(tx => tx.puts), [3]);
});

test('a page exit, a day read and flush() all store the buffer without the timer', async t => {
    const page = pageEvents(t);
    const { store, db } = openStore(t);
    const log = await openLog(t, store);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const type of ['pagehide', 'beforeunload']) {
        log.record('arrived', resident);
        page.dispatchEvent(new Event(type));
        await settle();
    }
    assert.equal(db.tables.events.size, 2);
    log.record('departed', resident);
    assert.equal((await log.readDayPage(new Date())).totalCount, 3);
    log.record('arrived', resident);
    assert.equal((await log.readDay(new Date())).length, 4);
    log.record('departed', resident);
    await log.flush();
    assert.equal(db.tables.events.size, 5);
    await log.stop();
    page.dispatchEvent(new Event('pagehide'));
    assert.equal(db.writes('events').length, 5);
});

test('a commit identity merges into its buffered row, or updates the stored one', async t => {
    const { store, db } = openStore(t);
    const log = await openLog(t, store);
    const id = log.record('commit', resident, { label: 'Fix the gate' });
    log._persistCommitMatch({ id, repo: 'r', sha: 'abc1234', toolKey: 'k' });
    await log.flush();
    assert.deepEqual(db.writes('events').map(tx => tx.puts), [1]);
    assert.equal(db.tables.events.get(id).sha, 'abc1234');
    log._persistCommitMatch({ id, repo: 'r', sha: 'abc1234def', toolKey: 'k' });
    await log.flush();
    assert.equal(db.tables.events.get(id).sha, 'abc1234def');
    assert.equal(db.tables.events.get(id).label, 'Fix the gate');
});

test('spend cohorts inside the window share one rewrite of the day', async t => {
    const page = pageEvents(t);
    const { store, db } = openStore(t);
    const agent = { id: 'a', provider: 'claude', projectPath: '/work/town', tokens: { input: 100 }, cost: 1 };
    const ledger = new SpendLedger({ agents: new Map([['a', agent]]) }, { store });
    await ledger.start();
    t.after(() => ledger.stop());
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const grow = async () => {
        agent.tokens = { input: agent.tokens.input + 10 };
        ledger.observe(agent);
        await settle(1);
    };
    for (let i = 0; i < 20; i++) await grow();
    assert.equal(db.writes('meta').length, 0);
    t.mock.timers.tick(store.writeBatchMs);
    await settle();
    assert.equal(db.writes('meta').length, 1);
    const stored = () => db.tables.meta.get(`usageLedger:${ledger.date}`).value.tokens;
    assert.equal(stored(), 200);

    await grow();
    page.dispatchEvent(new Event('pagehide'));
    await settle();
    assert.equal(stored(), 210);
    await grow();
    await ledger.flush();
    assert.equal(stored(), 220);
    assert.equal(db.writes('meta').length, 3);
});

test('prune takes one store at a time and at most one chunk of keys per transaction', async t => {
    const now = new Date(2026, 7, 25, 18).getTime();
    const cutoff = eventRetentionCutoff(now, 2);
    const eventCutoff = eventRetentionCutoff(now);
    const rows = (count, make) => Array.from({ length: count }, (_, i) => make(i));
    const { store, db } = openStore(t, {
        manifests: rows(3, i => ({ id: `m${i}`, ts: now - 2 * DAY, pinned: i === 0 })),
        monuments: [{ id: 'old', plantedAt: now - 31 * DAY }, { id: 'new', plantedAt: now }],
        trailSamples: [
            ...rows(1234, i => ({ id: `old${i}`, ts: cutoff - 1 - i })),
            { id: 'kept', ts: cutoff },
        ],
        affinities: rows(PRUNE_CHUNK_KEYS, i => ({ pairKey: `p${i}`, lastInteractionAt: now - 31 * DAY })),
        biographies: [
            { identityKey: 'named:claude:gone', lastSeenAt: now - 181 * DAY },
            ...rows(BIOGRAPHY_RETENTION_MAX_ROWS + 2, i => ({ identityKey: `project:claude:${i}`, lastSeenAt: now - 10_000 + i })),
            ...rows(600, i => ({ identityKey: `anonymous:claude:${i}`, lastSeenAt: now })),
        ],
        events: [
            { id: 'expired', ts: eventCutoff - 1 },
            ...rows(EVENT_RETENTION_MAX_ROWS + 700, i => ({ id: `e${i}`, ts: eventCutoff + i })),
        ],
    });
    const pruning = store.prune(now);
    // A write that arrives mid-prune does not wait for the rest of it.
    await settle(4);
    await store.put('events', { id: 'live', ts: now });
    const beforeFinish = db.tables.trailSamples.size;
    const deleted = await pruning;

    assert.ok(beforeFinish > 1, 'the live write lands before the prune ends');
    assert.deepEqual(deleted, {
        meta: 0, monuments: 1, trailSamples: 1234, affinities: PRUNE_CHUNK_KEYS, biographies: 603, events: 702,
    });
    for (const tx of db.writes()) {
        assert.equal(tx.names.length, 1);
        assert.ok(tx.deletes <= PRUNE_CHUNK_KEYS, `${tx.names[0]} deleted ${tx.deletes} rows in one transaction`);
    }
    assert.deepEqual(db.writes('trailSamples').map(tx => tx.deletes), [500, 500, 234]);
    assert.deepEqual([...db.tables.trailSamples.keys()], ['kept']);
    assert.equal(db.tables.events.size, EVENT_RETENTION_MAX_ROWS);
    assert.ok(db.tables.events.has('live') && !db.tables.events.has('e700') && db.tables.events.has('e701'));
    const lives = [...db.tables.biographies.keys()];
    assert.equal(lives.length, BIOGRAPHY_RETENTION_MAX_ROWS);
    assert.ok(!lives.some(key => key.startsWith('anonymous:')) && !lives.includes('project:claude:1'));
    assert.ok(lives.includes('project:claude:2'));
    assert.equal(db.tables.meta.get('lastPruneAt').value, now);
    assert.equal(LIFETIME_COMMIT_ID_LIMIT, 4096);
});

function crowd(size, status = 'working') {
    const agents = new Map(Array.from({ length: size }, (_, i) => [`a${i}`, { id: `a${i}`, status }]));
    const sprites = new Map([...agents.keys()].map((id, i) => [id, { x: i * 8, y: 0 }]));
    return { agents, sprites };
}

function trailFor(t, { agents, sprites }) {
    const batches = [];
    const lease = { acquired: true, renew: () => true, release() {} };
    const store = {
        queryRange: async () => [],
        acquireCaptureLease: () => lease,
        bulkPut: async (_name, rows) => { batches.push(rows.map(row => ({ ...row }))); return rows.length; },
    };
    const trail = new TrailRenderer({ store, sprites, world: { agents } });
    t.after(() => trail.dispose());
    return { trail, batches };
}

test('trail rows are stored every 30 s, or 60 s in a crowd, without drops', async t => {
    assert.deepEqual([1, 99, 100, 500].map(trailPersistIntervalMs), [30_000, 30_000, 60_000, 60_000]);
    assert.equal(RECORDED_TRAIL_INTERVAL_MS % trailPersistIntervalMs(500), 0);
    const START = 1_000_000;
    for (const [size, expected] of [[20, 5], [500, 3]]) {
        const village = crowd(size);
        const { trail, batches } = trailFor(t, village);
        const roster = [...village.agents.values()];
        for (let second = 0; second <= 120; second++) {
            for (const sprite of village.sprites.values()) sprite.x += 64;
            await trail.update(roster, START + second * 1000);
        }
        assert.deepEqual(batches.map(rows => rows.length), Array(expected).fill(size));
        const stats = trail.getDiagnostics();
        assert.equal(stats.pendingDrops, 0);
        assert.ok(stats.capturedSamples > size * 100, 'the live route still samples every second');
        assert.equal(batches.at(-1)[0].ts, START + 120_000);

        // The writer leaves the last known place behind, once.
        for (const sprite of village.sprites.values()) sprite.x += 64;
        await trail.update(roster, START + 121_000);
        trail.pause();
        await trail.dispose();
        assert.equal(batches.length, expected + 1);
        assert.equal(batches.at(-1).length, size);
    }
});

test('rows stored on the slow cadence still name the floor the agent stood on', async t => {
    const agent = { id: 'walker', position: { tileX: 9, tileY: 11 } };
    let floor = 0;
    const sprite = { ...tileToWorld(9, 11), _surfaceIdAt: () => floor };
    const rows = [];
    const host = Object.assign(Object.create(IsometricRenderer.prototype), {
        world: { agents: new Map([[agent.id, agent]]) }, agentSprites: new Map([[agent.id, sprite]]),
        chronicleStore: {
            queryRange: async () => [],
            acquireCaptureLease: () => ({ acquired: true, renew: () => true, release() {} }),
            bulkPut: async (_name, batch) => { rows.push(...batch); return batch.length; },
        },
    });
    host._ensureTrailRenderer();
    t.after(() => host.trailRenderer.dispose());
    await host.trailRenderer.update([agent], 1_000_000);
    floor = 2;
    await host.trailRenderer.update([agent], 1_001_000);
    await host.trailRenderer.update([agent], 1_030_000);
    assert.deepEqual(rows.map(row => row.surfaceId), [0, 2]);
});

test('a print is erased from the store only when it has a row there', async t => {
    const village = crowd(1);
    const { trail, batches } = trailFor(t, village);
    const sprite = village.sprites.get('a0');
    Object.assign(sprite, { moving: true, _stepLength: 1 });
    const snow = { snowBucket: 2, surfaceWetness: 0 };
    for (let second = 0; second < 5; second++) {
        sprite.x += 64;
        await trail.update([...village.agents.values()], 1_000_000 + second * 1000, snow);
    }
    assert.equal(trail.footprints.length, 5);
    await trail.update([...village.agents.values()], 1_005_000, { snowBucket: 0, surfaceWetness: 0 });
    assert.equal(trail.footprints.length, 0);
    assert.deepEqual(trail.pending.map(row => row.ts), [1_000_000]);
    assert.equal(batches.length, 1);
});

test('a crowd caps failure overlays but keeps every agent waiting on the operator', t => {
    const drawn = (size, waiting) => {
        const village = crowd(size, 'errored');
        for (let i = 0; i < waiting; i++) village.agents.get(`a${size - 1 - i}`).status = 'waiting_on_user';
        const trail = new TrailRenderer(village.agents.size ? { world: { agents: village.agents } } : {});
        t.after(() => trail.dispose());
        for (const id of village.agents.keys()) {
            trail.samplesByAgent.set(id, [1, 2].map(step => ({ agentId: id, ts: step, tileX: step, tileY: 0 })));
        }
        trail._drawTrailPoints = () => {};
        trail.draw({ save() {}, restore() {} }, {}, {}, 10);
        return trail.getDiagnostics().actionOverlayDraws;
    };
    assert.equal(drawn(60, 10), 60);
    assert.equal(drawn(200, 0), 24);
    assert.equal(drawn(200, 40), 64);
});

test('founding, aurora claims and dressing each use one transaction and preserve prior claims', async t => {
    const { store, db } = openStore(t);
    const first = { identityKey: 'first' };
    await store.recordFounding(first);
    assert.deepEqual(await store.recordFounding({ identityKey: 'late' }), first);
    for (const result of ['fire', 'skip']) {
        assert.equal(await new AuroraGate({ store }).evaluate(1_800_000_000_000, { release: true }), result);
    }
    const commit = { type: 'commit', success: true };
    const a = new ChronicleDressingLedger();
    const b = new ChronicleDressingLedger();
    assert.ok(await a.note(store, { id: 'a' }, commit));
    assert.ok(await b.note(store, { id: 'b' }, commit));
    assert.equal(await a.note(store, { id: 'b' }, commit), false);
    assert.equal(a.counts.commits, 2);
    assert.deepEqual(db.log.map(tx => [tx.mode, tx.puts]), [1, 0, 1, 0, 1, 1, 0].map(n => ['readwrite', n]));
});

test('runtime quota failures degrade once, prune once and recover on a later write', async t => {
    const { store, db } = openStore(t);
    const quota = new DOMException('full', 'QuotaExceededError');
    const prune = t.mock.method(store, 'prune', async () => {});
    const transaction = t.mock.method(db, 'transaction', () => { throw quota; });
    await assert.rejects(store.writeEvents([{ id: 'a' }]), { name: quota.name });
    await assert.rejects(store.put('meta', { key: 'key' }), { name: quota.name });
    assert.equal(store.degradedReason, 'quota-exceeded');
    assert.equal(prune.mock.callCount(), 1);
    transaction.mock.restore();
    store.channel.postMessage = () => { throw new Error('closed'); };
    await store.putBiographies([{ identityKey: 'a' }]);
    await store.putAffinities([{ pairKey: 'a|b' }]);
    assert.equal(store.status, 'ready');
});

test('queued biography and affinity writes recheck their lease after loading', async t => {
    const { store, db } = openStore(t);
    const bio = new AgentBiographyService({ store });
    const affinity = new RelationshipAffinityService({ store });
    const row = { toRecord: () => ({ identityKey: 'a', pairKey: 'a|b' }) };
    bio._dirty.add('a');
    bio._biographies.set('a', Promise.resolve(row));
    affinity._dirty.add('a|b');
    affinity._affinities.set('a|b', row);
    bio._holdsWriteLease = affinity._holdsWriteLease = () => false;
    await Promise.all([bio.flush(), affinity.flush()]);
    assert.equal(db.writes().length, 0);
});

test('biography baselines ignore missing and regressive token totals', t => {
    const { store } = openStore(t);
    const bio = new AgentBiographyService({ store });
    bio._accepting = true;
    bio._holdsWriteLease = () => true;
    bio._ensureFounding = bio._mutate = () => {};
    for (const input of [100, 0, 10, 90]) bio._handleAgentSeen({ ...resident, tokens: { input } });
    assert.equal(bio._sessions.get(resident.id).tokenBaseline, 100);
});
