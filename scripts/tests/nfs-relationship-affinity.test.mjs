import test from 'node:test';
import assert from 'node:assert/strict';

import {
    RelationshipAffinityService,
    AFFINITY_CACHE_LIMIT,
} from '../../claudeville/src/application/RelationshipAffinityService.js';
import { AgentBiography } from '../../claudeville/src/domain/value-objects/AgentBiography.js';
import { affinityPairKey } from '../../claudeville/src/domain/value-objects/PairAffinity.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';

const RESIDENTS = 500;
const EVERY_PAIR = RESIDENTS * (RESIDENTS - 1) / 2;
const BOOT_BUDGET_MS = 60;
const UPDATE_BUDGET_MS = 20;

function memoryStore() {
    const rows = new Map();
    return {
        rows,
        channel: null,
        async getAllAffinities({ limit = Infinity } = {}) { return [...rows.values()].slice(0, limit); },
        async getAffinity(key) { return rows.get(key) || null; },
        async putAffinities(records) { for (const record of records) rows.set(record.pairKey, record); },
    };
}

function resident(index, overrides = {}) {
    return {
        id: `session-${index}`,
        name: `Villager${index}`,
        agentName: `Villager${index}`,
        agentId: `agent-${index}`,
        provider: 'claude',
        userNamed: true,
        projectPath: '/repos/monorepo',
        gitEvents: [],
        sendMessages: [],
        ...overrides,
    };
}

function swarm(overrides = () => ({})) {
    const ts = Date.now() - 60_000;
    return Array.from({ length: RESIDENTS }, (_, index) => resident(index, {
        gitEvents: [{ id: `commit-${index % 5}`, type: 'commit', ts }],
        sendMessages: [{ recipient: `Villager${(index + 1) % RESIDENTS}`, ts, summary: 'hello' }],
        ...overrides(index),
    }));
}

const identity = agent => AgentBiography.identityKeyFor(agent);
const emitAll = (event, agents) => eventBus.runBatch(() => agents.forEach(agent => eventBus.emit(event, agent)));

/** A service whose flushes run only when the test asks. */
async function startService(store = memoryStore()) {
    const service = new RelationshipAffinityService({ store });
    service._scheduleFlush = () => {};
    service.start();
    await service._ready;
    return service;
}

// CPU time next to wall time, whichever is lower: a loaded runner preempts the
// process, which says nothing about the work done.
function elapsed(work) {
    const cpu = process.cpuUsage();
    const wall = performance.now();
    work();
    const wallMs = performance.now() - wall;
    const used = process.cpuUsage(cpu);
    return Math.min(wallMs, (used.user + used.system) / 1000);
}

test('a 500-resident monorepo boots and updates inside the frame budget', async (t) => {
    const boots = [];
    const updates = [];
    const passes = [];
    for (let round = 0; round < 12; round++) {
        const store = memoryStore();
        let release;
        store.getAllAffinities = () => new Promise(resolve => { release = resolve; });
        const service = new RelationshipAffinityService({ store });
        service._scheduleFlush = () => {};
        const replay = service._replayRoster.bind(service);
        service._replayRoster = () => { boots.push(elapsed(replay)); };
        service.start();
        const crowd = swarm();
        emitAll('agent:added', crowd);
        release([]);
        await service._ready;
        assert.equal(service._roster.size, RESIDENTS);
        assert.ok(service._affinities.size >= RESIDENTS, 'the boot must have paired the crowd');

        const committer = { ...crowd[250] };
        const at = service._roster.get(committer.id).observedAt + 1;
        committer.gitEvents = [...committer.gitEvents, { id: 'fresh', type: 'commit', ts: at }];
        updates.push(elapsed(() => eventBus.emit('agent:updated', committer)));
        assert.ok(
            [...service._affinities.values()].some(pair => pair.sharedCommits === 1),
            'the update must have credited its neighbours',
        );
        passes.push(elapsed(() => emitAll('agent:updated', crowd)));
        await service.stop();
    }
    const [boot, update, pass] = [boots, updates, passes].map(samples => Math.min(...samples));
    t.diagnostic(`boot ${boot.toFixed(2)} ms, update ${update.toFixed(2)} ms, roster pass ${pass.toFixed(2)} ms`);
    assert.ok(boot < BOOT_BUDGET_MS, `boot took ${boot.toFixed(2)} ms`);
    assert.ok(update < UPDATE_BUDGET_MS, `one update took ${update.toFixed(2)} ms`);
    assert.ok(pass < UPDATE_BUDGET_MS, `an unchanged roster pass took ${pass.toFixed(2)} ms`);
});

test('pair generation stays linear in one crowded repo, whether it arrives live or replays', async () => {
    for (const mode of ['live', 'replay']) {
        const store = memoryStore();
        const service = new RelationshipAffinityService({ store });
        service._scheduleFlush = () => {};
        const mutatePair = service._mutatePair.bind(service);
        let work = 0;
        service._mutatePair = (...args) => { work++; return mutatePair(...args); };
        service.start();
        if (mode === 'live') await service._ready;
        const crowd = swarm();
        emitAll('agent:added', crowd);
        await service._ready;

        assert.ok(work < EVERY_PAIR / 4, `${mode}: ${work} pair mutations`);
        assert.equal(service._saturated, false, `${mode}: the crowd must fit the cache`);
        assert.equal(service._pendingGit.size, 0, `${mode}: nothing is left to retry`);
        for (const agent of crowd) {
            assert.ok(service.collaboratorsFor(identity(agent)).length > 0, `${mode}: ${agent.id} met nobody`);
        }
        work = 0;
        emitAll('agent:updated', crowd);
        assert.equal(work, 0, `${mode}: unchanged residents do no pair work`);
        eventBus.emit('agent:updated', { ...crowd[7], projectPath: '/repos/elsewhere' });
        assert.equal(work, 0, `${mode}: moving to an empty repo pairs nobody`);
        await service.stop();
    }
});

test('a crowd still pairs every parent with its children', async () => {
    const service = await startService();
    const crowd = swarm(index => (index > 0 && index <= 120 ? { parentSessionId: 'session-0' } : {}));
    emitAll('agent:added', crowd);
    for (let index = 1; index <= 120; index++) {
        assert.ok(service.getAffinity(identity(crowd[0]), identity(crowd[index])), `child ${index}`);
    }
    await service.stop();
});

test('small contexts pair everyone sharing a project, team or family and nobody else', async () => {
    const service = await startService();
    const agents = [
        resident(0, { projectPath: '/a' }),
        resident(1, { projectPath: '/a' }),
        resident(2, { projectPath: '/b', teamName: 'blue' }),
        resident(3, { projectPath: '/c', teamName: 'blue' }),
        resident(4, { projectPath: '/d', parentSessionId: 'session-0' }),
        resident(5, { projectPath: '/e', parentSessionId: 'session-0' }),
        resident(6, { projectPath: '/f' }),
    ];
    emitAll('agent:added', agents);
    const met = [...service.getSnapshot().keys()].sort();
    const expected = [[0, 1], [2, 3], [0, 4], [0, 5], [4, 5]]
        .map(([a, b]) => affinityPairKey(identity(agents[a]), identity(agents[b]))).sort();
    assert.deepEqual(met, expected);
    await service.stop();
});

test('a swarm raises the cache bound, and residents refused before it still meet', async () => {
    const service = await startService();
    const crowd = swarm(() => ({ gitEvents: [], sendMessages: [] }));
    emitAll('agent:added', crowd.slice(0, 100));
    assert.equal(service._affinities.size, AFFINITY_CACHE_LIMIT);
    assert.equal(service._saturated, true);
    const refused = [...service._refusedMeetings].map(entry => entry.agent);
    assert.ok(refused.length > 0);

    emitAll('agent:added', crowd.slice(100));
    assert.equal(service._saturated, false);
    assert.ok(service._affinities.size > AFFINITY_CACHE_LIMIT);
    assert.ok(service._affinities.size < service._cacheLimit);
    for (const agent of refused) assert.ok(service.collaboratorsFor(identity(agent)).length > 0, agent.id);
    await service.stop();
});

test('a full cache evicts its oldest clean pairs without rescanning for each admission', () => {
    const service = new RelationshipAffinityService();
    service._accepting = true;
    service._scheduleFlush = () => {};
    const hub = { identityKey: 'hub' };
    const meet = index => service._mutatePair(hub, { identityKey: `peer-${index}` }, 'meeting', `meeting:${index}`);
    for (let index = 0; index < AFFINITY_CACHE_LIMIT; index++) meet(index);
    // Pairs 0-99 stay dirty; everything newer is persisted.
    for (let index = 100; index < AFFINITY_CACHE_LIMIT; index++) {
        service._dirty.delete(affinityPairKey('hub', `peer-${index}`));
    }
    let scans = 0;
    const keys = service._affinities.keys.bind(service._affinities);
    service._affinities.keys = () => { scans++; return keys(); };
    meet(5000);
    assert.equal(service.getAffinity('hub', 'peer-100'), null, 'the oldest clean pair goes first');
    assert.ok(service.getAffinity('hub', 'peer-101'), 'a read makes a queued pair recent again');
    for (let index = 5001; index < 5200; index++) assert.equal(meet(index), true);
    assert.equal(scans, 1, 'one scan serves a batch of evictions');
    assert.ok(service.getAffinity('hub', 'peer-101'), 'the recently read pair survives');
    assert.ok(service.getAffinity('hub', 'peer-0'), 'an unpersisted pair is never evicted');
    assert.equal(service._affinities.size, AFFINITY_CACHE_LIMIT);
});

test('isAllies agrees with the allies tier of collaboratorsFor for every pair', async () => {
    const service = await startService();
    const crowd = swarm();
    emitAll('agent:added', crowd);
    const now = Date.now();
    // Spread the warmth across all three tiers, including both sides of a bound.
    const scores = [0, 1.4, 1.5, 5.9, 6, 20];
    [...service.getSnapshot().values()].forEach((pair, index) => {
        pair.score = scores[index % scores.length];
        pair.scoreUpdatedAt = now - (index % 4) * 24 * 60 * 60 * 1000;
    });
    const order = [...service.getSnapshot().keys()];
    let allies = 0;
    for (const agent of crowd) {
        const warmth = new Map(service.collaboratorsFor(identity(agent), now).map(row => [row.identityKey, row]));
        for (const other of crowd) {
            const row = warmth.get(identity(other));
            const expected = row?.tier === 'allies';
            allies += expected;
            if (service.isAllies(agent.id, other.id, now) !== expected) {
                assert.fail(`${agent.id} and ${other.id} should ${expected ? '' : 'not '}be allies`);
            }
            if (row && service.affinityBetween(agent.id, other.id, now) !== row.score) {
                assert.fail(`${agent.id} and ${other.id} disagree on warmth`);
            }
        }
    }
    assert.ok(allies > 0);
    assert.deepEqual([...service.getSnapshot().keys()], order, 'lookups leave the eviction order alone');

    // Ids, identity keys and agents name the same villager, in either order.
    const pair = [...service.getSnapshot().values()].find(candidate => candidate.tier(now) === 'allies');
    const [a, b] = [pair.identityA, pair.identityB].map(key => crowd.find(agent => identity(agent) === key));
    for (const [left, right] of [[a.id, b.id], [b.id, a.id], [identity(a), identity(b)], [a, b]]) {
        assert.equal(service.isAllies(left, right, now), true);
    }
    assert.equal(service.isAllies(a.id, a.id, now), false);
    assert.equal(service.isAllies(a.id, 'unknown', now), false);
    assert.equal(service.isAllies(null, b.id, now), false);
    await service.stop();
});
