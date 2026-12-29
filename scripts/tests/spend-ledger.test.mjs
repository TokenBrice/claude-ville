// Spend ledger: today's observed tokens, banked from deltas.
//
// The failure this guards against is a scary wrong number in the most
// prominent slot in the UI — a session's lifetime total dumped into "today",
// or a ten-second burst extrapolated into an alarming hourly rate.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SpendLedger } from '../../claudeville/src/application/SpendLedger.js';
import { Agent } from '../../claudeville/src/domain/entities/Agent.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';

const T = 1_700_000_000_000;

function worldOf(agents) {
    return { agents: new Map(agents.map((a) => [a.id, a])) };
}

// `cost` is a getter on the real Agent; a plain field is equivalent here.
function agent(id, { input = 0, output = 0, cacheRead = 0, cacheCreate = 0, cost = 0 } = {}) {
    return { id, tokens: { input, output, cacheRead, cacheCreate }, cost };
}

function countingStore() {
    const records = [];
    return {
        records,
        async get(_name, key) { return records.findLast(record => record.key === key) || null; },
        async put(_name, record) {
            records.push(structuredClone(record));
            return record;
        },
    };
}

function liveAgent(id, { input = 0, output = 0, cacheRead = 0, cacheCreate = 0, cost = 0 } = {}) {
    return new Agent({
        id,
        projectPath: '/work/shared',
        provider: 'claude',
        tokens: { input, output, cacheRead, cacheCreate },
        cost: { usd: cost, source: 'provider' },
    });
}

async function startedLedger(t, world, store = countingStore()) {
    const ledger = new SpendLedger(world, { store });
    t.after(() => ledger.stop());
    await ledger.start();
    return { ledger, store };
}

// Let the event cohort and its store promises settle without forcing flush().
function settleEvents() {
    return new Promise(resolve => setImmediate(resolve));
}

test('a session first seen mid-flight contributes nothing retroactively', () => {
    const world = worldOf([agent('a', { input: 5_000_000, output: 200_000, cost: 40 })]);
    const ledger = new SpendLedger(world);
    ledger.sample(T);
    assert.equal(ledger.today.tokens, 0);
    assert.equal(ledger.today.cost, 0);
});

test('only growth after the baseline is banked', () => {
    const one = agent('a', { input: 1000, output: 500, cost: 1 });
    const world = worldOf([one]);
    const ledger = new SpendLedger(world);
    ledger.sample(T);

    one.tokens = { input: 1400, output: 700, cacheRead: 0, cacheCreate: 0 };
    one.cost = 1.5;
    ledger.sample(T + 1000);

    assert.equal(ledger.today.tokens, 600);
    assert.equal(ledger.today.cost, 0.5);
});

test('cache reads are tracked apart from new tokens', () => {
    // Cache reads re-read the same prompt every turn; counting them as new
    // tokens made the headline an accounting artifact rather than a measure of
    // work done.
    const one = agent('a', { input: 100, cacheRead: 1_000_000 });
    const world = worldOf([one]);
    const ledger = new SpendLedger(world);
    ledger.sample(T);

    one.tokens = { input: 200, output: 0, cacheRead: 3_000_000, cacheCreate: 0 };
    ledger.sample(T + 1000);

    assert.equal(ledger.today.tokens, 100);
    assert.equal(ledger.today.cacheRead, 2_000_000);
});

test('a counter that goes backwards re-baselines instead of banking a negative', () => {
    const one = agent('a', { input: 5000, cost: 3 });
    const world = worldOf([one]);
    const ledger = new SpendLedger(world);
    ledger.sample(T);

    one.tokens = { input: 100, output: 0, cacheRead: 0, cacheCreate: 0 };
    one.cost = 0.1;
    ledger.sample(T + 1000);
    assert.equal(ledger.today.tokens, 0);
    assert.equal(ledger.today.cost, 0);

    one.tokens = { input: 400, output: 0, cacheRead: 0, cacheCreate: 0 };
    ledger.sample(T + 2000);
    assert.equal(ledger.today.tokens, 300);
});

test('a new session\'s first request is priced from zero, not left unpriced', () => {
    const fresh = { id: 'a', tokens: null, cost: { usd: null } };
    const ledger = new SpendLedger(worldOf([fresh]));
    ledger.sample(T);
    fresh.tokens = { input: 1200, output: 300, turnCount: 1 };
    fresh.cost = { usd: 0.4 };
    ledger.sample(T + 1000);
    assert.deepEqual({ ...ledger.today }, { tokens: 1500, cacheRead: 0, cost: 0.4 });
});

test('usage that goes missing and comes back banks only its growth', () => {
    const one = agent('a', { input: 5_000_000, cost: 40 });
    // First seen while its long transcript was still being read.
    const late = { id: 'late', tokens: null, cost: null };
    const ledger = new SpendLedger(worldOf([one, late]));
    ledger.sample(T);
    one.tokens = null;
    one.cost = null;
    late.tokens = { input: 9_000_000, turnCount: 400 };
    late.cost = 70;
    ledger.sample(T + 1000);
    assert.equal(ledger.today.tokens, 0);
    one.tokens = { input: 5_000_100 };
    one.cost = 40.5;
    late.tokens = { input: 9_000_050, turnCount: 401 };
    late.cost = 70.25;
    ledger.sample(T + 2000);
    assert.deepEqual({ ...ledger.today }, { tokens: 150, cacheRead: 0, cost: 0.75 });
});

test('a job holds its lead and whole crew, and a lead total that repeats the crew counts once', async () => {
    const lead = { ...agent('lead', { input: 10 }), name: 'Astra', projectPath: '/work/town', provider: 'claude' };
    const child = { ...agent('child', { input: 10 }), parentSessionId: 'lead', provider: 'claude', projectPath: '/work/town' };
    const nested = { ...agent('nested', { input: 10 }), parentSessionId: 'child', rootSessionId: 'lead', provider: 'claude', projectPath: '/work/town' };
    const job = { ...agent('job', { input: 10 }), parentSessionId: 'nested', subagentKind: 'mcp', provider: 'codex', projectPath: '/work/town' };
    const all = [lead, child, nested, job];
    const store = countingStore();
    const world = worldOf(all);
    const ledger = new SpendLedger(world, { store });
    await ledger._load(T);
    ledger.sample(T);
    for (const one of all) { one.tokens.input += 100; one.cost = 1; }
    ledger.sample(T + 1000);
    const [row] = ledger.rollups(T + 1000).jobs;
    assert.deepEqual([row.key, row.name, row.cost, row.tokens, row.crew, row.crewCost, row.live], ['lead', 'Astra', 4, 400, 3, 3, true]);

    // Claude Code reports the session: its own $1.50 plus its two subagents' $2.
    lead.model = 'claude-opus-5-6';
    lead.tokens.input += 125_000;
    lead.cost = { usd: 3.5, includesSubagents: true };
    ledger.sample(T + 2000);
    assert.equal(ledger.today.cost, 4.5);
    assert.equal(ledger.rollups(T + 2000).jobs[0].cost, 4.5);

    // The crew outlives the lead's row; the job keeps its name.
    world.agents.delete('lead');
    child.tokens.input += 5;
    child.cost = 1.25;
    ledger.sample(T + 3000);
    await ledger.flush();
    const restored = new SpendLedger(worldOf([]), { store: { async get() { return { value: store.records.at(-1).value }; }, async put() {} } });
    restored.date = ledger.date;
    await restored._load(T);
    assert.deepEqual([...restored._todayByJob], [...ledger._todayByJob]);
    assert.equal(restored._todayByJob.get('lead').name, 'Astra');
    assert.equal(restored._todayByJob.get('lead').cost, 4.75);
});

// $1 of output at this model's rate.
const DOLLAR = 50_000;

function crewLead(cost, includesSubagents = false) {
    return {
        ...agent('lead', { input: 10 }), model: 'claude-opus-5-6', provider: 'claude', projectPath: '/work/town',
        cost: { usd: cost, source: includesSubagents ? 'mixed' : 'estimate', includesSubagents },
    };
}

function crewChild() {
    return { ...agent('child', { input: 10 }), parentSessionId: 'lead', provider: 'claude', projectPath: '/work/town' };
}

for (const reportedBefore of [false, true]) {
    test(`a crew that ran before the page opened stays out of today (${reportedBefore ? 'later' : 'first'} total)`, () => {
        const lead = crewLead(10, reportedBefore);
        const ledger = new SpendLedger(worldOf([lead]));
        ledger.sample(T);
        // The lead's own $1, and a total that also holds $100 of earlier crew.
        lead.tokens.output += DOLLAR;
        lead.cost = { usd: 111, source: 'mixed', includesSubagents: true };
        ledger.sample(T + 1000);
        assert.equal(ledger.today.cost, 1);
        // Growth between totals, then a second total, count as they come.
        lead.tokens.output += DOLLAR;
        lead.cost = { usd: 112, source: 'mixed', includesSubagents: true };
        ledger.sample(T + 2000);
        assert.equal(ledger.today.cost, 2);
    });
}

test('a lead total that crosses midnight leaves yesterday\'s crew in yesterday', () => {
    const lead = crewLead(10, true);
    const child = crewChild();
    const ledger = new SpendLedger(worldOf([lead, child]));
    const evening = new Date(2026, 11, 23, 23, 50).getTime();
    ledger.sample(evening);
    lead.tokens.output += DOLLAR;
    lead.cost = { usd: 11, source: 'provider', includesSubagents: true };
    ledger.sample(evening + 1000);
    child.tokens.input += 100;
    child.cost = 100;
    ledger.sample(evening + 2000);
    assert.equal(ledger.today.cost, 101);

    const morning = new Date(2026, 11, 24, 0, 10).getTime();
    child.tokens.input += 100;
    child.cost = 103;
    ledger.sample(morning);
    assert.equal(ledger.today.cost, 3);
    lead.tokens.output += DOLLAR;
    lead.cost = { usd: 115, source: 'mixed', includesSubagents: true };
    ledger.sample(morning + 1000);
    assert.equal(ledger.today.cost, 4, 'the lead\'s $1 beside today\'s $3 of crew');

    // From here on the crew's part of each total is deducted exactly.
    child.cost = 105;
    child.tokens.input += 100;
    ledger.sample(morning + 2000);
    lead.tokens.output += DOLLAR;
    lead.cost = { usd: 118, source: 'mixed', includesSubagents: true };
    ledger.sample(morning + 3000);
    assert.equal(ledger.today.cost, 7);
    assert.equal(ledger.rollups(morning + 3000).jobs[0].crewCostDue, 0);
});

test('a lead total that missed part of its crew repeats the rest only once', () => {
    const lead = crewLead(10);
    const child = crewChild();
    const ledger = new SpendLedger(worldOf([lead, child]));
    let now = T;
    const step = ({ own = 0, crew = 0, total, availability = 'partial' }) => {
        lead.tokens.output += own * DOLLAR;
        lead.cost = availability === 'partial'
            ? { usd: total, source: 'mixed', availability }
            : { usd: total, source: 'mixed', includesSubagents: true };
        child.tokens.input += crew;
        child.cost += crew;
        // What the lead sends about its crew is never spend of its own.
        lead.crewCost = { usd: child.cost, agents: 1, availability: 'observed' };
        ledger.sample(now += 1000);
        return Math.round(ledger.today.cost * 1e6) / 1e6;
    };
    ledger.sample(now);
    // The first total is a baseline, also when it is partial.
    assert.equal(step({ own: 1, total: 60 }), 1);
    assert.equal(step({ crew: 20, total: 60 }), 21);
    // $1 of its own, and $15 of the crew's $20: five are still due.
    assert.equal(step({ own: 1, total: 76 }), 22);
    // What is due must not swallow the lead's own next requests.
    assert.equal(step({ own: 2, total: 78 }), 24);
    // The next total, whole again, brings the missing $5 and the lead's $1.
    assert.equal(step({ own: 1, total: 84, availability: 'whole' }), 25);
    assert.equal(step({ own: 1, total: 85, availability: 'whole' }), 26);
});

test('a delegate\'s first total leaves what its lead\'s own total will repeat', () => {
    const lead = crewLead(10, true);
    const child = crewChild();
    const delegate = { ...crewLead(5), id: 'delegate', parentSessionId: 'lead', subagentKind: 'delegate' };
    const helper = { ...crewChild(), id: 'helper', parentSessionId: 'delegate' };
    const ledger = new SpendLedger(worldOf([lead, child, delegate, helper]));
    ledger.sample(T);
    lead.tokens.output += DOLLAR;
    lead.cost = { usd: 11, source: 'provider', includesSubagents: true };
    ledger.sample(T + 1000);
    for (const [one, usd] of [[child, 20], [helper, 5]]) { one.tokens.input += 1; one.cost = usd; }
    ledger.sample(T + 2000);
    assert.equal(ledger.today.cost, 26);
    delegate.tokens.output += DOLLAR;
    delegate.cost = { usd: 11, source: 'provider', includesSubagents: true };
    ledger.sample(T + 3000);
    assert.equal(ledger.today.cost, 27);
    lead.tokens.output += DOLLAR;
    lead.cost = { usd: 32, source: 'provider', includesSubagents: true };
    ledger.sample(T + 4000);
    assert.equal(ledger.today.cost, 28);
});

test('crew growth that arrives with the lead\'s next total counts once, whoever is listed first', async (t) => {
    const lead = crewLead(10, true);
    const child = crewChild();
    const world = worldOf([lead, child]);
    const spend = (own, crew) => {
        lead.tokens.output += own * DOLLAR;
        lead.cost = { usd: lead.cost.usd + own + crew, source: 'provider', includesSubagents: true };
        child.tokens.input += crew;
        child.cost += crew;
    };
    const polled = new SpendLedger(world);
    const live = await new SpendLedger(world).start();
    t.after(() => live.stop());
    const update = () => {
        polled.sample();
        // The page hears of each session in turn, inside one batch.
        eventBus.runBatch(() => { for (const one of [lead, child]) eventBus.emit('agent:updated', one); });
    };
    update();
    for (const [own, crew, total] of [[1, 0, 1], [1, 40, 42], [2, 5, 49], [1, 0, 50]]) {
        spend(own, crew);
        update();
        assert.deepEqual([polled.today.cost, live.today.cost], [total, total]);
    }
});

test('a job\'s helper count survives reloads that drop its cheaper helpers', async () => {
    const records = new Map();
    const store = {
        async get(_table, key) { return records.has(key) ? { value: records.get(key) } : null; },
        async put(_table, { key, value }) { records.set(key, structuredClone(value)); },
    };
    const lead = crewLead(1);
    const crew = Array.from({ length: 71 }, (_, index) => ({ ...crewChild(), id: `helper-${index}` }));
    const now = Date.now();
    const work = () => crew.forEach((one, index) => { one.tokens.input += 100; one.cost += index + 1; });
    for (let load = 0; load < 3; load++) {
        const ledger = new SpendLedger(worldOf([lead, ...crew]), { store });
        await ledger._load(now);
        ledger.sample(now);
        work();
        ledger.sample(now + 1000);
        assert.equal(ledger.rollups(now + 1000).jobs[0].crew, 71, `load ${load}`);
        await ledger.flush();
    }
});

test('the burn rate says nothing until the window is wide enough', () => {
    const one = agent('a', { input: 1000 });
    const world = worldOf([one]);
    const ledger = new SpendLedger(world);
    ledger.sample(T);

    one.tokens = { input: 2000, output: 0, cacheRead: 0, cacheCreate: 0 };
    ledger.sample(T + 10_000);
    assert.equal(ledger.burnRate(T + 10_000), null, 'a ten-second burst is not an hourly rate');

    one.tokens = { input: 3000, output: 0, cacheRead: 0, cacheCreate: 0 };
    ledger.sample(T + 180_000);
    const rate = ledger.burnRate(T + 180_000);
    assert.ok(rate, 'a three-minute window is enough');
    // 2000 new tokens over the 170s between the first and last sample.
    assert.ok(rate.tokensPerHour > 40_000 && rate.tokensPerHour < 45_000, `got ${rate.tokensPerHour}`);
});

test('a new local day starts the ledger over', () => {
    const one = agent('a', { input: 1000 });
    const world = worldOf([one]);
    const ledger = new SpendLedger(world);
    ledger.sample(T);
    one.tokens = { input: 2000, output: 0, cacheRead: 0, cacheCreate: 0 };
    ledger.sample(T + 1000);
    assert.equal(ledger.today.tokens, 1000);

    const tomorrow = new Date(T);
    tomorrow.setDate(tomorrow.getDate() + 1);
    one.tokens = { input: 2500, output: 0, cacheRead: 0, cacheCreate: 0 };
    ledger.sample(tomorrow.getTime());
    // The rollover clears the day but keeps the baseline, so only the 500
    // tokens spent after midnight land on the new day.
    assert.equal(ledger.today.tokens, 500);
});

test('a departed agent keeps its banked spend but loses its baseline', () => {
    const one = agent('a', { input: 1000 });
    const world = worldOf([one]);
    const ledger = new SpendLedger(world);
    ledger.sample(T);
    one.tokens = { input: 3000, output: 0, cacheRead: 0, cacheCreate: 0 };
    ledger.sample(T + 1000);
    assert.equal(ledger.today.tokens, 2000);

    world.agents.delete('a');
    ledger.sample(T + 2000);
    assert.equal(ledger.today.tokens, 2000, 'spend already observed is not unwound');
});

test('synchronous World updates persist once per microtask cohort', async (t) => {
    t.mock.method(Date, 'now', () => T);
    const world = new World();
    const agents = Array.from({ length: 8 }, (_, index) => liveAgent(`a${index}`, {
        input: 100, output: 20, cacheCreate: 10, cacheRead: 200, cost: 1,
    }));
    for (const one of agents) world.addAgent(one);
    const { ledger, store } = await startedLedger(t, world);

    const fanOut = (cohort) => {
        for (const [index, one] of agents.entries()) {
            const growth = (index + 1) * cohort;
            world.updateAgent(one.id, {
                tokens: {
                    input: 100 + growth,
                    output: 20 + 2 * growth,
                    cacheCreate: 10 + growth,
                    cacheRead: 200 + 5 * growth,
                },
                cost: { usd: 1 + growth / 8, source: 'provider' },
            });
        }
    };
    // UI-12: agent i grows by (i + 1) per cohort, so the last is costliest.
    const sessionsAfter = (cohorts) => agents.map((one, index) => ({
        key: one.id,
        tokens: 4 * (index + 1) * cohorts,
        cacheRead: 5 * (index + 1) * cohorts,
        cost: ((index + 1) * cohorts) / 8,
        name: one.displayName,
        project: '/work/shared',
        provider: 'claude',
    })).reverse();
    const jobsAfter = cohorts => sessionsAfter(cohorts).map(row => ({ ...row, crew: 0, crewCost: 0, crewCostDue: 0 }));
    fanOut(1);
    assert.deepEqual(ledger.today, { tokens: 144, cacheRead: 180, cost: 4.5 });
    assert.equal(store.records.length, 0, 'writes wait until the fan-out has finished');
    await settleEvents();
    assert.equal(store.records.length, 1);
    assert.deepEqual(store.records[0].value, {
        tokens: 144, cacheRead: 180, cost: 4.5,
        coverageSince: T,
        projects: [{ key: '/work/shared', tokens: 144, cacheRead: 180, cost: 4.5 }],
        providers: [{ key: 'claude', tokens: 144, cacheRead: 180, cost: 4.5 }],
        sessions: sessionsAfter(1),
        jobs: jobsAfter(1),
    });

    fanOut(2);
    assert.equal(store.records.length, 1);
    await settleEvents();
    assert.equal(store.records.length, 2, 'the next cohort gets its own snapshot');
    assert.deepEqual(store.records[1].value, {
        tokens: 288, cacheRead: 360, cost: 9,
        coverageSince: T,
        projects: [{ key: '/work/shared', tokens: 288, cacheRead: 360, cost: 9 }],
        providers: [{ key: 'claude', tokens: 288, cacheRead: 360, cost: 9 }],
        sessions: sessionsAfter(2),
        jobs: jobsAfter(2),
    });
});

test('World events across midnight persist the old day before banking the new day', async (t) => {
    let now = new Date(2025, 0, 2, 23, 59, 59, 998).getTime();
    t.mock.method(Date, 'now', () => now);
    const world = new World();
    const one = liveAgent('a', { input: 100, cacheRead: 1000, cost: 10 });
    world.addAgent(one);
    const { ledger, store } = await startedLedger(t, world);

    now = new Date(2025, 0, 2, 23, 59, 59, 999).getTime();
    world.updateAgent(one.id, {
        tokens: { input: 130, cacheRead: 1200 },
        cost: { usd: 10.5, source: 'provider' },
    });
    // No microtask boundary: rollover itself must drain the old day's cohort.
    now = new Date(2025, 0, 3, 0, 0, 0, 1).getTime();
    world.updateAgent(one.id, {
        tokens: { input: 140, cacheRead: 1250 },
        cost: { usd: 10.75, source: 'provider' },
    });
    assert.deepEqual(ledger.today, { tokens: 10, cacheRead: 50, cost: 0.25 });
    const yesterday = ledger.readDay('2025-01-02');
    await settleEvents();
    assert.deepEqual(store.records, [{
        key: 'usageLedger:2025-01-02',
        value: {
            tokens: 30, cacheRead: 200, cost: 0.5,
            // UI-15: the day's coverage began when the ledger started.
            coverageSince: new Date(2025, 0, 2, 23, 59, 59, 998).getTime(),
            projects: [{ key: '/work/shared', tokens: 30, cacheRead: 200, cost: 0.5 }],
            providers: [{ key: 'claude', tokens: 30, cacheRead: 200, cost: 0.5 }],
            sessions: [{
                key: 'a', tokens: 30, cacheRead: 200, cost: 0.5,
                name: one.displayName, project: '/work/shared', provider: 'claude',
            }],
            jobs: [{
                key: 'a', tokens: 30, cacheRead: 200, cost: 0.5,
                name: one.displayName, project: '/work/shared', provider: 'claude',
                crew: 0, crewCost: 0, crewCostDue: 0,
            }],
        },
    }, {
        key: 'usageLedger:2025-01-03',
        value: {
            tokens: 10, cacheRead: 50, cost: 0.25,
            // Watching across midnight covers the new day from its start.
            coverageSince: new Date(2025, 0, 3).getTime(),
            projects: [{ key: '/work/shared', tokens: 10, cacheRead: 50, cost: 0.25 }],
            providers: [{ key: 'claude', tokens: 10, cacheRead: 50, cost: 0.25 }],
            sessions: [{
                key: 'a', tokens: 10, cacheRead: 50, cost: 0.25,
                name: one.displayName, project: '/work/shared', provider: 'claude',
            }],
            jobs: [{
                key: 'a', tokens: 10, cacheRead: 50, cost: 0.25,
                name: one.displayName, project: '/work/shared', provider: 'claude',
                crew: 0, crewCost: 0, crewCostDue: 0,
            }],
        },
    }]);
    assert.deepEqual(await yesterday, {
        tokens: 30, cacheRead: 200, cost: 0.5,
        coverageSince: new Date(2025, 0, 2, 23, 59, 59, 998).getTime(),
        fromServer: false,
        jobs: [{
            key: 'a', tokens: 30, cacheRead: 200, cost: 0.5,
            name: one.displayName, project: '/work/shared', provider: 'claude',
            crew: 0, crewCost: 0, crewCostDue: 0,
        }],
        largest: { kind: 'project', key: '/work/shared' },
    });
    assert.equal((await ledger.readDay('2025-01-03')).tokens, 10);
});

test('SG-4: reads use the exact local date key and distinguish an older zero from a missing day', async () => {
    const store = countingStore();
    await store.put('meta', { key: 'usageLedger:2026-03-29', value: { tokens: 0, cost: 0 } });
    await store.put('meta', { key: 'usageLedger:2026-03-28', value: {
        tokens: 40, cacheRead: 10, cost: 0.2,
        projects: [
            { key: '/repo/one/shared', tokens: 10, cost: 0.15 },
            { key: '/repo/two/shared', tokens: 30, cost: 0.05 },
        ],
    } });
    const ledger = new SpendLedger(null, { store });
    assert.deepEqual(await ledger.readDay('2026-03-29'), {
        tokens: 0, cacheRead: 0, cost: 0, coverageSince: null, fromServer: false, jobs: [], largest: null,
    });
    assert.equal(await ledger.readDay('2026-03-30'), null);
    assert.deepEqual((await ledger.readDay('2026-03-28')).largest, { kind: 'project', key: '/repo/two/shared' });
});

test('World events baseline identities and recounts while splitting tokens, cache reads and cost', async (t) => {
    t.mock.method(Date, 'now', () => T);
    const world = new World();
    const { ledger, store } = await startedLedger(t, world);
    const one = liveAgent('a', { input: 1000, output: 200, cacheCreate: 100, cacheRead: 10_000, cost: 10 });
    world.addAgent(one);
    assert.deepEqual(ledger.today, { tokens: 0, cacheRead: 0, cost: 0 }, 'first sight is not backfill');

    world.updateAgent(one.id, {
        tokens: { input: 1100, output: 225, cacheCreate: 125, cacheRead: 10_500 },
        cost: { usd: 10.5, source: 'provider' },
    });
    assert.deepEqual(ledger.today, { tokens: 150, cacheRead: 500, cost: 0.5 });
    world.updateAgent(one.id, {
        projectPath: '/work/new',
        tokens: { input: 5000, output: 1000, cacheCreate: 500, cacheRead: 20_000 },
        cost: { usd: 20, source: 'provider' },
    });
    assert.deepEqual(ledger.today, { tokens: 150, cacheRead: 500, cost: 0.5 }, 'project changes re-baseline');
    world.updateAgent(one.id, {
        tokens: { input: 5020, output: 1010, cacheCreate: 510, cacheRead: 20_100 },
        cost: { usd: 20.25, source: 'provider' },
    });
    assert.deepEqual(ledger.today, { tokens: 190, cacheRead: 600, cost: 0.75 });
    world.updateAgent(one.id, {
        provider: 'codex',
        tokens: { input: 9000, output: 2000, cacheCreate: 1000, cacheRead: 30_000 },
        cost: { usd: 30, source: 'provider' },
    });
    assert.deepEqual(ledger.today, { tokens: 190, cacheRead: 600, cost: 0.75 }, 'provider changes re-baseline');
    world.updateAgent(one.id, {
        tokens: { input: 9020, output: 2010, cacheCreate: 1010, cacheRead: 30_100 },
        cost: { usd: 30.5, source: 'provider' },
    });
    assert.deepEqual(ledger.today, { tokens: 230, cacheRead: 700, cost: 1.25 });
    world.updateAgent(one.id, {
        tokens: { input: 10, cacheRead: 20 },
        cost: { usd: 1, source: 'provider' },
    });
    assert.deepEqual(ledger.today, { tokens: 230, cacheRead: 700, cost: 1.25 }, 'a recount never unwinds spend');
    world.updateAgent(one.id, {
        tokens: { input: 30, output: 5, cacheCreate: 5, cacheRead: 70 },
        cost: { usd: 1.25, source: 'provider' },
    });
    assert.deepEqual(ledger.today, { tokens: 260, cacheRead: 750, cost: 1.5 }, 'growth uses the recounted baseline');
    world.updateAgent(one.id, {
        tokens: { input: 10, cacheRead: 90 },
        cost: { usd: 1.5, source: 'provider' },
    });
    assert.deepEqual(ledger.today, { tokens: 260, cacheRead: 770, cost: 1.75 }, 'only the token counter recounted');
    world.updateAgent(one.id, {
        tokens: { input: 20, cacheRead: 10 },
        cost: { usd: 0.5, source: 'provider' },
    });
    assert.deepEqual(ledger.today, { tokens: 270, cacheRead: 770, cost: 1.75 }, 'cache and cost recount independently');
    world.updateAgent(one.id, {
        tokens: { input: 25, cacheRead: 15 },
        cost: { usd: 0.75, source: 'provider' },
    });
    assert.deepEqual(ledger.today, { tokens: 275, cacheRead: 775, cost: 2 });
    assert.deepEqual(ledger.rollups(), {
        projects: [
            { key: '/work/new', tokens: 125, cacheRead: 275, cost: 1.5, activeSessions: 1, burnRate: null },
            { key: '/work/shared', tokens: 150, cacheRead: 500, cost: 0.5, activeSessions: 0, burnRate: null },
        ],
        providers: [
            { key: 'codex', tokens: 85, cacheRead: 175, cost: 1.25, activeSessions: 1, burnRate: null },
            { key: 'claude', tokens: 190, cacheRead: 600, cost: 0.75, activeSessions: 0, burnRate: null },
        ],
        sessions: [{
            key: 'a', tokens: 275, cacheRead: 775, cost: 2,
            name: one.displayName, project: '/work/new', provider: 'codex', live: true,
        }],
        jobs: [{
            key: 'a', tokens: 275, cacheRead: 775, cost: 2,
            name: one.displayName, project: '/work/new', provider: 'codex', live: true,
            crew: 0, crewCost: 0, crewCostDue: 0,
        }],
    });
    await settleEvents();
    assert.deepEqual(store.records[0].value, {
        tokens: 275, cacheRead: 775, cost: 2,
        coverageSince: T,
        projects: [
            { key: '/work/shared', tokens: 150, cacheRead: 500, cost: 0.5 },
            { key: '/work/new', tokens: 125, cacheRead: 275, cost: 1.5 },
        ],
        providers: [
            { key: 'claude', tokens: 190, cacheRead: 600, cost: 0.75 },
            { key: 'codex', tokens: 85, cacheRead: 175, cost: 1.25 },
        ],
        sessions: [{
            key: 'a', tokens: 275, cacheRead: 775, cost: 2,
            name: one.displayName, project: '/work/new', provider: 'codex',
        }],
        jobs: [{
            key: 'a', tokens: 275, cacheRead: 775, cost: 2,
            name: one.displayName, project: '/work/new', provider: 'codex',
            crew: 0, crewCost: 0, crewCostDue: 0,
        }],
    });
});

test('stop drains a pending World event cohort and waits for delayed storage', async (t) => {
    t.mock.method(Date, 'now', () => T);
    let releaseWrite;
    const records = [];
    const store = {
        async get() { return null; },
        async put(_name, record) {
            await new Promise(resolve => { releaseWrite = resolve; });
            records.push(record);
            return record;
        },
    };
    const world = new World();
    const one = liveAgent('a', { input: 1000 });
    world.addAgent(one);
    const ledger = new SpendLedger(world, { store });
    t.after(() => {
        releaseWrite?.();
        return ledger.stop();
    });
    await ledger.start();
    world.updateAgent(one.id, { tokens: { input: 2000 } });
    const stopped = ledger.stop();
    assert.strictEqual(ledger.stop(), stopped);
    let drained = false;
    stopped.then(() => { drained = true; });
    await Promise.resolve();
    assert.equal(drained, false);
    releaseWrite();
    await stopped;
    world.updateAgent(one.id, { tokens: { input: 3000 } });
    await settleEvents();
    assert.equal(records.length, 1);
    assert.equal(records[0].value.tokens, 1000);
    assert.equal(ledger.today.tokens, 1000, 'stopped ledgers no longer observe World events');
});

test('a ledger stopped while it loads never subscribes', async () => {
    const { eventBus } = await import('../../claudeville/src/domain/events/DomainEvent.js');
    let releaseLoad;
    const store = {
        get() { return new Promise(resolve => { releaseLoad = () => resolve(null); }); },
        async put(_name, record) { return record; },
    };
    const counts = () => ['agent:added', 'agent:updated', 'agent:removed']
        .map(name => eventBus.listeners.get(name)?.size || 0);
    const before = counts();
    const ledger = new SpendLedger(worldOf([]), { store });
    const started = ledger.start();
    const stopped = ledger.stop();
    releaseLoad();
    await started;
    await stopped;
    assert.equal(ledger.running, false);
    assert.deepEqual(counts(), before, 'an app destroyed during boot leaves no ledger listener');
});

test('unchanged World telemetry banks no spend and writes no ledger record', async (t) => {
    t.mock.method(Date, 'now', () => T);
    const world = new World();
    const one = liveAgent('a', { input: 1000, output: 200, cacheRead: 5000, cacheCreate: 100, cost: 1 });
    world.addAgent(one);
    const { ledger, store } = await startedLedger(t, world);
    for (let index = 0; index < 8; index++) {
        world.updateAgent(one.id, {
            tokens: { ...one.tokens },
            cost: { usd: 1, source: 'provider' },
            currentTool: index % 2 ? 'Read' : 'Edit',
        });
    }
    await settleEvents();
    assert.deepEqual(ledger.today, { tokens: 0, cacheRead: 0, cost: 0 });
    assert.deepEqual(store.records, []);
    await ledger.stop();
    assert.deepEqual(store.records, [], 'stop does not manufacture an unchanged snapshot');
});

test('coverage says when today\'s observation began, restored across reloads (UI-15)', async (t) => {
    t.mock.method(Date, 'now', () => T);
    const storeWith = (value) => ({ ...countingStore(), async get() { return value ? { value } : null; } });
    const fresh = (await startedLedger(t, new World())).ledger;
    assert.equal(fresh.coverage(T).since, T, 'a day with no record starts now');

    const restored = (await startedLedger(t, new World(), storeWith({ tokens: 5, coverageSince: T - 3_600_000 }))).ledger;
    assert.equal(restored.coverage(T).since, T - 3_600_000, 'a reload keeps the first look');
    assert.equal(restored.today.tokens, 5);

    const legacy = (await startedLedger(t, new World(), storeWith({ tokens: 5 }))).ledger;
    assert.equal(legacy.coverage(T).since, null, 'a stored day without the field is unknown, never guessed');
});

test('sessions rank by today\'s spend, keep a departed row, and survive a reload (UI-12)', async (t) => {
    t.mock.method(Date, 'now', () => T);
    const world = new World();
    const cheap = liveAgent('cheap', { input: 100, cost: 1 });
    const dear = liveAgent('dear', { input: 100, cost: 1 });
    const wordy = liveAgent('wordy', { input: 100, cost: 1 });
    for (const one of [cheap, dear, wordy]) world.addAgent(one);
    const { ledger, store } = await startedLedger(t, world);
    world.updateAgent(cheap.id, { tokens: { input: 150 }, cost: { usd: 1.25, source: 'provider' } });
    world.updateAgent(dear.id, { tokens: { input: 120 }, cost: { usd: 3, source: 'provider' } });
    // Same cost as `cheap`, more new tokens: tokens break the tie.
    world.updateAgent(wordy.id, { tokens: { input: 900 }, cost: { usd: 1.25, source: 'provider' } });
    world.removeAgent(dear.id);

    const sessions = ledger.rollups().sessions;
    assert.deepEqual(sessions.map(row => [row.key, row.tokens, row.cost, row.live]), [
        ['dear', 20, 2, false],
        ['wordy', 800, 0.25, true],
        ['cheap', 50, 0.25, true],
    ], 'a session that left keeps its banked spend, no longer live');
    assert.equal(sessions[0].name, dear.displayName, 'it keeps the name it wore');

    await settleEvents();
    const stored = store.records.at(-1).value;
    const reloaded = (await startedLedger(t, new World(), { ...countingStore(), async get() { return { value: stored }; } })).ledger;
    assert.deepEqual(
        reloaded.rollups().sessions.map(row => [row.key, row.name, row.cost, row.live]),
        [['dear', dear.displayName, 2, false], ['wordy', wordy.displayName, 0.25, false], ['cheap', cheap.displayName, 0.25, false]],
        'a reload restores the day\'s sessions by name',
    );
});

test('the stored day keeps its 50 costliest sessions (UI-12)', async (t) => {
    t.mock.method(Date, 'now', () => T);
    const world = new World();
    const agents = Array.from({ length: 60 }, (_, index) => liveAgent(`s${index}`, { input: 10, cost: 1 }));
    for (const one of agents) world.addAgent(one);
    const { ledger, store } = await startedLedger(t, world);
    agents.forEach((one, index) => world.updateAgent(one.id, { tokens: { input: 20 }, cost: { usd: 1 + (index + 1) / 64, source: 'provider' } }));
    assert.equal(ledger.rollups().sessions.length, 60, 'the page keeps every session');
    await settleEvents();
    const stored = store.records.at(-1).value.sessions;
    assert.equal(stored.length, 50);
    assert.deepEqual([stored[0].key, stored.at(-1).key], ['s59', 's10'], 'the quietest ten stay only in the totals');
});

test('growth without a known cost stays unpriced, never free, and never backfills a lifetime cost', async () => {
    const priced = agent('p', { input: 100, cost: 1 });
    const unpriced = agent('u', { input: 100, cost: null });
    const cacheOnly = { id: 'c', tokens: { input: 0, output: 0, cacheRead: 500, cacheCreate: 0 }, cost: { usd: null } };
    const store = countingStore();
    const ledger = new SpendLedger(worldOf([priced, unpriced, cacheOnly]), { store });
    await ledger._load(T);
    ledger.sample(T);
    assert.equal(ledger.today.costState, 'known', 'an empty day is known');

    unpriced.tokens.input += 300;
    cacheOnly.tokens.cacheRead += 700;
    ledger.sample(T + 1_000);
    assert.deepEqual({ ...ledger.today }, { tokens: 300, cacheRead: 700, cost: 0, unpricedTokens: 1_000 });
    assert.equal(ledger.today.costState, 'unavailable');

    priced.tokens.input += 50;
    priced.cost += 0.5;
    ledger.sample(T + 2_000);
    assert.equal(ledger.today.costState, 'partial');
    assert.equal(ledger.today.cost, 0.5);

    // A cost that appears later is a new baseline, not a lifetime jump.
    unpriced.cost = 42;
    unpriced.tokens.input += 10;
    ledger.sample(T + 3_000);
    assert.equal(ledger.today.cost, 0.5);
    assert.equal(ledger.today.unpricedTokens, 1_010);
    unpriced.cost = 42.25;
    unpriced.tokens.input += 10;
    ledger.sample(T + 4_000);
    assert.equal(ledger.today.cost, 0.75);

    const rollups = ledger.rollups(T + 4_000);
    const session = key => rollups.sessions.find(row => row.key === key);
    assert.equal(session('c').costState, 'unavailable');
    assert.equal(session('c').unpricedTokens, 700);
    assert.equal(session('p').costState, 'known');
    assert.equal('unpricedTokens' in session('p'), false, 'all-priced rows keep their shape');
    assert.equal(rollups.providers[0].costState, 'partial');
    assert.equal(ledger.burnRate(T + 180_000)?.costState, 'partial');

    ledger.flush();
    await new Promise(resolve => setTimeout(resolve, 0));
    const stored = store.records.at(-1).value;
    assert.equal(stored.unpricedTokens, 1_010);
    const reloaded = new SpendLedger(null, { store });
    reloaded.date = ledger.date;
    await reloaded._load(T);
    assert.equal(reloaded.today.unpricedTokens, 1_010);
    assert.equal(reloaded.today.costState, 'partial');
    const legacy = new SpendLedger(null);
    assert.equal(legacy.today.costState, 'known', 'rows without unpricedTokens restore as known');
});

test('separately priced reasoning counts once in totals, including a reasoning-only receipt', async () => {
    const { TokenUsage } = await import('../../claudeville/src/domain/value-objects/TokenUsage.js');
    const usage = { input: 1, output: 3, cacheCreate: 4, cacheRead: 10, reasoning_tokens: 2 };
    assert.equal(TokenUsage.newTokens(usage), 10);
    assert.equal(TokenUsage.totalTokens(usage), 20);
    usage.reasoningInOutput = true;
    assert.equal(TokenUsage.newTokens(usage), 8);
    assert.equal(TokenUsage.totalTokens(usage), 18);
    assert.equal(TokenUsage.estimateCost({ reasoningTokens: DOLLAR }, 'claude-opus-5-6', 'claude').usd, 1);
});

test('switching models or rate revisions prices only individual counter growth, including across a reload', () => {
    const one = {
        ...agent('a', { input: 1_000_000, output: 1_000_000, cacheRead: 10_000_000 }),
        provider: 'gemini', model: 'gemini-2.5-flash', cost: { usd: 3.1, rateRevision: 'old' },
    };
    const world = worldOf([one]);
    const ledger = new SpendLedger(world);
    ledger.sample(T);
    one.model = 'gemini-3.8-flash';
    one.cost.usd = 50;
    ledger.sample(T + 1);
    assert.equal(ledger.today.cost, 0);
    const resumed = new SpendLedger(world);
    resumed.baselines = structuredClone(ledger.baselines);
    one.cost = { usd: 80, rateRevision: 'new' };
    one.tokens.input += 1_000_000;
    resumed.sample(T + 2);
    assert.deepEqual([resumed.today.cost, resumed.today.tokens], [1.5, 1_000_000]);
    one.model = 'gemini-2.5-flash';
    one.cost.usd = 5;
    one.tokens.output += 1_000_000;
    resumed.sample(T + 3);
    assert.equal(resumed.today.cost, 4);
    one.cost.usd = 6;
    resumed.sample(T + 4);
    assert.equal(resumed.today.cost, 5);
});

test('a westward clock correction preserves the current day and its baselines', () => {
    const one = agent('a', { input: 100 });
    const ledger = new SpendLedger(worldOf([one]));
    const morning = new Date(2026, 11, 24, 0, 1).getTime();
    ledger.sample(morning);
    one.tokens.input += 25;
    ledger.sample(morning + 1000);
    ledger.current(morning - 120_000);
    one.tokens.input += 5;
    ledger.sample(morning - 110_000);
    assert.equal(ledger.date, '2026-12-24');
    assert.equal(ledger.current(morning + 2000).tokens, 30);
});

test('small delayed crew settlements and lead-only updates straddling midnight never duplicate spend', () => {
    const lead = crewLead(10, true);
    const child = crewChild();
    const ledger = new SpendLedger(worldOf([lead, child]));
    const midnight = new Date(2026, 11, 24).getTime();
    ledger.sample(midnight - 3000);
    const report = (time, own, crew) => {
        lead.tokens.output += own * DOLLAR;
        lead.cost.usd += own + crew;
        ledger.sample(midnight + time);
    };
    child.cost += 0.25;
    report(-2000, 1, 0.25);
    assert.equal(ledger.today.cost, 1.25);
    child.cost += 0.5;
    report(-1000, 1, 0);
    lead.cost.source = 'provider';
    report(1000, 1, 0);
    report(2000, 1, 0.25);
    report(3000, 1, 0.25);
    assert.equal(ledger.today.cost, 3);
});

test('the 51st job retains its unpaid crew balance across reload and settlement', async () => {
    const lead = crewLead(10, true);
    const child = crewChild();
    const others = Array.from({ length: 50 }, (_, i) => agent('other-' + i, { input: 1 }));
    const world = worldOf([lead, child, ...others]);
    const store = countingStore();
    const ledger = new SpendLedger(world, { store });
    await ledger._load(T);
    ledger.sample(T);
    lead.cost.usd += 1;
    ledger.sample(T + 1);
    for (const other of others) other.cost = 10;
    child.cost = 0.5;
    ledger.sample(T + 2);
    await ledger.flush();
    assert.equal(store.records.at(-1).value.jobs.length, 50);
    const restored = new SpendLedger(world, { store });
    restored.date = ledger.date;
    await restored._load(T);
    restored.baselines = ledger.baselines;
    lead.cost.usd += 0.5;
    restored.sample(T + 3);
    assert.equal(restored.today.cost, 500.5);
    await restored.flush();
    assert.equal(store.records.at(-1).value.crewBalances, undefined);
});

test('unpriced spend rows and rates render an absent amount, while known zero remains free', async t => {
    const { TopBar } = await import('../../claudeville/src/presentation/shared/TopBar.js');
    const { MiniElement, installFolioGlobals } = await import('./support/dashboard-folio-dom.mjs');
    installFolioGlobals(t, { Node: MiniElement, document: { createElement: tag => new MiniElement(tag) } });
    const { formatCost } = await import('../../claudeville/src/presentation/shared/Formatters.js');
    const one = agent('a', { input: 1, cost: null });
    const ledger = new SpendLedger(worldOf([one]));
    ledger.sample(T);
    for (const time of [T + 1, T + 180_000]) {
        one.tokens.input += 5;
        ledger.sample(time);
    }
    for (const rows of Object.values(ledger.rollups(T + 180_000))) {
        assert.equal(rows[0].costState, 'unavailable');
        assert.equal(formatCost(rows[0].cost), '—');
    }
    const bar = Object.assign(Object.create(TopBar.prototype), { world: ledger.world });
    const { jobs, projects, providers } = ledger.rollups(T + 180_000);
    for (const section of [
        bar._spendJobsSection(jobs),
        bar._spendSection('PROJECTS', projects, true),
        bar._spendSection('PROVIDERS', providers, false),
    ]) {
        assert.match(section.textContent, /—/);
        assert.doesNotMatch(section.textContent, /\$0\.00/);
    }
    assert.equal(formatCost(projects[0].burnRate.costPerHour), '—');
    const rate = ledger.burnRate(T + 180_000);
    assert.deepEqual([rate.costPerHour, rate.costState], [0, 'unavailable']);
    assert.equal(formatCost(0), '$0.00');
});

test('provider invoices survive model and registry changes across a restart', () => {
    const one = { ...agent('invoice', { input: 10 }), provider: 'opencode', model: 'old',
        cost: { usd: 3, source: 'provider', rateRevision: 'a' } };
    const world = worldOf([one]);
    const ledger = new SpendLedger(world);
    ledger.sample(T);
    const resumed = new SpendLedger(world);
    resumed.baselines = JSON.parse(JSON.stringify(ledger.baselines));
    assert.equal(resumed.baselines[0][1].costSource, 'provider');
    one.model = 'new';
    one.cost.usd += 4;
    one.tokens.input += 100;
    resumed.sample(T + 1);
    one.cost.rateRevision = 'b';
    one.cost.usd += 2;
    resumed.sample(T + 2);
    assert.deepEqual({ ...resumed.today }, { tokens: 100, cacheRead: 0, cost: 6 });
});

test('a provider tariff revision still settles an inclusive crew invoice', () => {
    const lead = crewLead(10, true);
    lead.cost.source = 'provider';
    const child = crewChild();
    const ledger = new SpendLedger(worldOf([lead, child]));
    ledger.sample(T);
    child.cost += 2;
    ledger.sample(T + 1);
    lead.cost.rateRevision = 'changed';
    lead.cost.usd += 2;
    ledger.sample(T + 2);
    assert.equal(ledger.today.cost, 2);
    assert.equal(ledger.rollups(T + 2).jobs[0].crewCostDue, 0);
    lead.model = 'unknown';
    lead.cost.usd += 3;
    ledger.sample(T + 3);
    assert.equal(ledger.today.cost, 5);
});

test('clock corrections beyond the previous calendar day start a clean day', () => {
    const one = agent('a', { input: 100 });
    const ledger = new SpendLedger(worldOf([one]));
    const morning = new Date(2027, 0, 1, 0, 1).getTime();
    ledger.sample(morning);
    one.tokens.input += 25;
    ledger.sample(morning + 1000);
    ledger.current(new Date(2026, 11, 31, 1).getTime());
    assert.equal(ledger.date, '2027-01-01');
    one.tokens.input += 5;
    ledger.sample(new Date(2026, 11, 30, 23, 59).getTime());
    assert.equal(ledger.date, '2026-12-30');
    assert.equal(ledger.today.tokens, 5);
});

test('an unread local ledger waits for server adoption and rechecks ownership at write time', async t => {
    const store = countingStore();
    store.get = async () => { throw new Error('unreadable'); };
    const ledger = new SpendLedger(worldOf([]), { store });
    t.after(() => ledger.stop());
    ledger._writeLease.acquire = () => ({ acquired: true });
    ledger._persist();
    await ledger.start();
    ledger._persist();
    await ledger.flush();
    assert.equal(store.records.length, 0);
    ledger._readServerDay = async date => ({ date: date || ledger.date, day: { tokens: 100 } });
    assert.equal((await ledger.readDay('2020-01-01')).tokens, 100);
    await ledger._adoptServerDay();
    await ledger.flush();
    assert.equal(store.records.at(-1).value.tokens, 100);
    ledger._persist();
    ledger._writeLease.acquire = () => ({ acquired: false });
    await ledger.flush();
    assert.equal(store.records.length, 1);
});

test('mixed-model growth prices each model delta at its own rate via byModel instead of repricing all tokens at the final model', () => {
    // 100,000 GLM 5.3 Flash input tokens ($0.15/1M = $0.015) + 1,000 GLM 5.3 input tokens ($1.40/1M = $0.0014) = $0.0164.
    // Repricing all 101,000 tokens at GLM 5.3 would wrongly charge $0.1414 (8.6x overcount).
    const session = {
        id: 'glm-mixed',
        provider: 'zai',
        model: 'glm-5-3-flash',
        projectPath: '/work/glm',
        tokens: {
            input: 1_000,
            output: 0,
            cacheRead: 0,
            cacheCreate: 0,
            byModel: {
                'glm-5-3-flash': { input: 1_000, output: 0, cacheRead: 0, cacheCreate: 0 },
            },
        },
        cost: { usd: 0.00015, source: 'estimate' },
    };
    const ledger = new SpendLedger(worldOf([session]));
    ledger.sample(T);

    session.model = 'glm-5-3';
    session.tokens = {
        input: 102_000,
        output: 0,
        cacheRead: 0,
        cacheCreate: 0,
        byModel: {
            'glm-5-3-flash': { input: 101_000, output: 0, cacheRead: 0, cacheCreate: 0 },
            'glm-5-3': { input: 1_000, output: 0, cacheRead: 0, cacheCreate: 0 },
        },
    };
    session.cost = { usd: 0.01655, source: 'estimate' };
    ledger.sample(T + 1_000);

    assert.equal(ledger.today.tokens, 101_000);
    assert.ok(Math.abs(ledger.today.cost - 0.0164) < 1e-12, `expected $0.0164, got ${ledger.today.cost}`);

    // Subsequent growth after a restart keeps per-model baselines from ledger.baselines.
    const resumed = new SpendLedger(worldOf([session]));
    resumed.baselines = JSON.parse(JSON.stringify(ledger.baselines));
    session.model = 'glm-5-3-flash';
    session.tokens = {
        input: 112_000,
        output: 0,
        cacheRead: 0,
        cacheCreate: 0,
        byModel: {
            'glm-5-3-flash': { input: 111_000, output: 0, cacheRead: 0, cacheCreate: 0 },
            'glm-5-3': { input: 1_000, output: 0, cacheRead: 0, cacheCreate: 0 },
        },
    };
    session.cost = { usd: 0.01805, source: 'estimate' };
    resumed.sample(T + 2_000);
    assert.equal(resumed.today.tokens, 10_000);
    assert.ok(Math.abs(resumed.today.cost - 0.0015) < 1e-12, `expected $0.0015, got ${resumed.today.cost}`);
});

for (const withUpdateMeta of [true, false]) {
    test(`cross-tab lease acquisition merges persisted spend instead of overwriting (${withUpdateMeta ? 'updateMeta' : 'get/put'})`, async (t) => {
        t.mock.method(Date, 'now', () => T);
        const storageMap = new Map();
        const storage = {
            getItem: key => (storageMap.has(key) ? storageMap.get(key) : null),
            setItem: (key, value) => { storageMap.set(key, String(value)); },
            removeItem: key => { storageMap.delete(key); },
        };
        const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
        Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
        t.after(() => {
            if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
            else delete globalThis.localStorage;
        });

        const meta = new Map();
        const store = {
            async get(_table, key) {
                return meta.has(key) ? { key, value: structuredClone(meta.get(key)) } : null;
            },
            async put(_table, { key, value }) {
                meta.set(key, structuredClone(value));
            },
            ...(withUpdateMeta ? {
                async updateMeta(key, update) {
                    const current = meta.has(key) ? structuredClone(meta.get(key)) : undefined;
                    const next = update(current);
                    if (next !== current) meta.set(key, structuredClone(next));
                    return next;
                },
            } : {}),
        };

        const agentA = { id: 's1', projectPath: '/work/shared', provider: 'claude', tokens: { input: 10 }, cost: 0.1 };
        const agentB = { id: 's1', projectPath: '/work/shared', provider: 'claude', tokens: { input: 10 }, cost: 0.1 };
        const ledgerA = new SpendLedger(worldOf([agentA]), { store });
        const ledgerB = new SpendLedger(worldOf([agentB]), { store });
        t.after(async () => {
            await ledgerA.stop();
            await ledgerB.stop();
        });

        // Both tabs load the same empty day.
        await ledgerA._load(T);
        await ledgerB._load(T);
        ledgerA.sample(T);
        ledgerB.sample(T);

        // Tab A saves 100 tokens and stops, releasing the write lease.
        agentA.tokens.input += 100;
        agentA.cost += 1.0;
        ledgerA.sample(T + 1_000);
        await ledgerA.stop();

        const dayKey = `usageLedger:${ledgerA.date}`;
        assert.equal(meta.get(dayKey).tokens, 100);
        assert.equal(meta.get(dayKey).cost, 1.0);

        // Tab B acquires the released lease with only 10 stale tokens and persists.
        agentB.tokens.input += 10;
        agentB.cost += 0.1;
        ledgerB.sample(T + 2_000);
        await ledgerB.flush();

        assert.equal(meta.get(dayKey).tokens, 100, 'stale tab must not wipe persisted 100 tokens');
        assert.equal(meta.get(dayKey).cost, 1.0, 'stale tab must not wipe persisted cost');
        assert.equal(ledgerB.today.tokens, 100, 'stale tab adopts merged persisted totals');

        // Distinct spend observed in Tab B after takeover merges monotonically.
        const agentB2 = { id: 's2', projectPath: '/work/other', provider: 'codex', tokens: { input: 0 }, cost: 0 };
        ledgerB.world.agents.set(agentB2.id, agentB2);
        ledgerB.sample(T + 3_000);
        agentB2.tokens.input += 25;
        agentB2.cost += 0.25;
        ledgerB.sample(T + 4_000);
        await ledgerB.flush();

        assert.equal(meta.get(dayKey).tokens, 125);
        assert.equal(meta.get(dayKey).cost, 1.25);
        assert.equal(meta.get(dayKey).providers.find(row => row.key === 'claude').tokens, 100);
        assert.equal(meta.get(dayKey).providers.find(row => row.key === 'codex').tokens, 25);
    });
}
