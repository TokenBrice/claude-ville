import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { SpendLedger } from '../../claudeville/src/application/SpendLedger.js';
import { makeTempDir } from './support/tmp.mjs';

const require = createRequire(import.meta.url);
const { createSpendJournal } = require('../../claudeville/services/spendJournal.js');

const NOON = new Date(2026, 11, 24, 12).getTime();
const MODEL = 'claude-opus-5-6';

function session(sessionId, output, cost, extra = {}) {
  return {
    sessionId, provider: 'claude', project: '/work/town', model: MODEL, name: sessionId,
    tokenUsage: { input: 0, output, cacheRead: 0, cacheCreate: 0, turnCount: 40 },
    cost: { usd: cost, source: 'estimate' }, ...extra,
  };
}

async function journalFixture(t, start = NOON) {
  const dir = makeTempDir('claudeville-spend-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { now: start };
  t.mock.method(Date, 'now', () => clock.now);
  const boot = async (options) => {
    const journal = createSpendJournal({ dir, ...options });
    await journal.start();
    return journal;
  };
  const observe = async (journal, sessions, ms = 30_000) => {
    clock.now += ms;
    journal.observe(sessions);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { boot, clock, dir, file: path.join(dir, 'spend.json'), observe };
}

test('the server banks growth by provider, project and job, and never a first sight', async (t) => {
  const { boot, clock, observe } = await journalFixture(t);
  const journal = await boot();
  await observe(journal, [session('lead', 1000, 40), session('kid', 500, 2, { parentSessionId: 'lead', name: null })]);
  assert.equal(journal.read().day.tokens, 0);
  await observe(journal, [session('lead', 1100, 41), session('kid', 700, 2.5, { parentSessionId: 'lead', name: null })]);
  const { date, day, dates } = journal.read();
  assert.equal(date, '2026-12-24');
  assert.deepEqual(dates, ['2026-12-24']);
  assert.deepEqual([day.tokens, day.cost], [300, 1.5]);
  assert.equal(day.coverageSince, NOON);
  assert.deepEqual(day.projects.map(row => [row.key, row.cost]), [['/work/town', 1.5]]);
  assert.deepEqual(day.providers.map(row => [row.key, row.cost]), [['claude', 1.5]]);
  assert.deepEqual(day.jobs.map(row => [row.key, row.name, row.crew, row.cost]), [['lead', 'lead', 1, 1.5]]);

  // A helper that was not there 30 s ago is new: its first requests count.
  const fresh = { parentSessionId: 'lead', tokenUsage: { input: 0, output: 90, cacheRead: 0, cacheCreate: 0, turnCount: 2 } };
  await observe(journal, [session('lead', 1100, 41), session('new', 90, 0.25, fresh)]);
  assert.deepEqual([journal.read().day.tokens, journal.read().day.cost], [390, 1.75]);
  // After a long silence nobody can tell, so it is a baseline again.
  await observe(journal, [session('late', 90, 0.25, fresh)], 3_600_000);
  assert.equal(journal.read().day.tokens, 390);
  assert.equal(journal.read('2026-12-01').day, null);
  assert.equal(clock.now > NOON, true);
});

test('a helper that began since the last collection counts in full, one from before is a baseline', async (t) => {
  const { boot, clock, dir, observe } = await journalFixture(t);
  const row = (at, extra) => `${JSON.stringify({ ...extra, timestamp: new Date(at).toISOString() })}\n`;
  // Claude dates a helper's prompt when it is queued, long before its first request.
  const prompt = row(NOON - 3_600_000, { type: 'user', message: { role: 'user', content: 'go' } });
  const request = at => row(at, { type: 'assistant', message: { usage: { output_tokens: 1 } } });
  const adapter = {
    provider: 'claude',
    getWatchPaths: ({ sessions: [{ sessionId }] }) => [
      { type: 'directory', kind: 'transcript', path: dir, sessionId },
      { type: 'file', kind: 'transcript', path: path.join(dir, `${sessionId}.jsonl`), sessionId },
    ],
  };
  const transcript = (id, ...rows) => fs.writeFileSync(path.join(dir, `${id}.jsonl`), rows.join(''));
  const journal = await boot({ adapters: [adapter] });
  const kid = (id, output, turnCount) => session(id, output, output / 1000, {
    parentSessionId: 'lead', tokenUsage: output ? { input: 0, output, cacheRead: 0, cacheCreate: 0, turnCount } : null,
  });
  await observe(journal, [kid('running', 1000, 40)]);

  transcript('fast', prompt, request(clock.now + 5000));
  transcript('woken', prompt, request(NOON - 3_500_000), request(clock.now + 5000));
  transcript('queued', prompt);
  await observe(journal, [kid('running', 1000, 40), kid('fast', 600, 6), kid('woken', 50_000, 3), kid('queued', 0), kid('gone', 700, 6)]);
  assert.deepEqual([journal.read().day.tokens, journal.read().day.cost], [600, 0.6]);
  await observe(journal, [kid('running', 1000, 40), kid('fast', 700, 7), kid('woken', 50_100, 4), kid('queued', 800, 8)]);
  assert.equal(journal.read().day.tokens, 600 + 100 + 100 + 800);
});

test('an old GLM thread that goes on is a baseline: its count is of runs, not requests', async (t) => {
  const { boot, clock, dir, observe } = await journalFixture(t);
  // The thread's own file records no usage.
  const file = path.join(dir, 'thread.json');
  fs.writeFileSync(file, '{"messages":[{"role":"user","content":"go"}]}');
  const journal = await boot({ adapters: [{
    provider: 'zai', getWatchPaths: ({ sessions: [{ sessionId }] }) => [{ type: 'file', kind: 'transcript', path: file, sessionId }],
  }] });
  const thread = (sessionId, output, turnCount, extra = {}) => session(sessionId, output, output / 1e6, {
    provider: 'zai', turnState: 'awaiting_input', turnStartedAt: clock.now + 1000,
    tokenUsage: output ? { input: 0, output, cacheRead: 0, cacheCreate: 0, turnCount } : null, ...extra,
  });
  await observe(journal, []);
  await observe(journal, []);
  await observe(journal, [
    thread('old', 3_000_000, 2), thread('second-run', 2_000_000, 1, { turnState: 'working' }),
    thread('idle', 1_000_000, 1, { turnStartedAt: NOON - 3_600_000 }),
  ]);
  assert.deepEqual([journal.read().day?.tokens, journal.read().day?.cost], [0, 0]);
  // One finished run since the last collection is all there is, and so is a first run in progress.
  await observe(journal, [thread('new', 500, 1), thread('running', 0, 0, { turnState: 'working' })]);
  await observe(journal, [thread('new', 500, 1), thread('running', 90, 1)]);
  assert.equal(journal.read().day.tokens, 590);
});

test('crew growth while the server restarts counts once beside the lead\'s next total', async (t) => {
  const { boot, observe } = await journalFixture(t);
  const DOLLAR = 50_000; // of output, at this model's rate
  const pair = (own, crew) => [
    session('lead', own * DOLLAR, 0, { cost: { usd: own + crew, source: 'provider', includesSubagents: true } }),
    session('kid', crew * DOLLAR, crew, { parentSessionId: 'lead', rootSessionId: 'lead' }),
  ];
  const first = await boot();
  await observe(first, pair(10, 5));
  await observe(first, pair(11, 5));
  await observe(first, pair(12, 9));
  assert.equal(first.read().day.cost, 6);
  await first.stop();
  const second = await boot();
  await observe(second, pair(13, 49));
  assert.equal(second.read().day.cost, 47);
});

test('a restart goes on from the saved day without counting anything twice', async (t) => {
  const { boot, clock, file, observe } = await journalFixture(t);
  const first = await boot();
  await observe(first, [session('lead', 1000, 10)]);
  await observe(first, [session('lead', 2000, 12)]);
  await first.stop();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['spend.json'], 'no temporary file is left');

  clock.now += 600_000;
  const second = await boot();
  assert.deepEqual([second.read().day.tokens, second.read().day.cost], [1000, 2]);
  await observe(second, [session('lead', 2000, 12)]);
  assert.equal(second.read().day.tokens, 1000, 'the same counters add nothing');
  await observe(second, [session('lead', 2500, 13)]);
  assert.deepEqual([second.read().day.tokens, second.read().day.cost], [1500, 3]);
  assert.equal(second.read().day.coverageSince, NOON);

  // A crash keeps the last write: totals and counters are from one moment.
  await observe(second, [session('lead', 2600, 14)], 60_000);
  await observe(second, [session('lead', 2700, 15)], 60_000);
  const third = await boot();
  await observe(third, [session('lead', 2700, 15)]);
  assert.deepEqual([third.read().day.tokens, third.read().day.cost], [1700, 5]);
});

test('the crew figure on a lead banks nothing: each helper was counted as it spent', async (t) => {
  const { boot, observe } = await journalFixture(t);
  const journal = await boot();
  const crewCost = usd => ({ crewCost: { usd, agents: 2, availability: 'observed' } });
  const kid = (output, cost) => session('kid', output, cost, { parentSessionId: 'lead' });
  await observe(journal, [session('lead', 1000, 40, crewCost(10)), kid(500, 2)]);
  await observe(journal, [session('lead', 1100, 41, crewCost(13)), kid(700, 5)]);
  await observe(journal, [session('lead', 1200, 42, crewCost(13))]);
  assert.equal(journal.read().day.cost, 5);
});

test('a live session keeps its counters when many others pass through', async (t) => {
  const { boot, observe } = await journalFixture(t);
  const journal = await boot();
  const usage = { tokenUsage: { input: 0, output: 1000, cacheRead: 0, cacheCreate: 0, turnCount: 1 } };
  await observe(journal, [session('waiting', 1000, 5, usage)]);
  for (let round = 0; round < 6; round++) {
    const helpers = Array.from({ length: 200 }, (_, index) => session(`h${round}-${index}`, 10, 0.01, { tokenUsage: { ...usage.tokenUsage, output: 10 } }));
    await observe(journal, [session('waiting', 1000, 5, usage), ...helpers], 60_000);
  }
  await observe(journal, [session('waiting', 1000, 5, usage)]);
  assert.equal(journal.read().day.tokens, 1200 * 10);
});

test('days roll over, stay readable, and are bounded', async (t) => {
  const { boot, clock, dir, observe } = await journalFixture(t, new Date(2026, 11, 1, 23, 50).getTime());
  let journal = await boot();
  let output = 1000;
  await observe(journal, [session('lead', output, 0)]);
  for (let day = 0; day < 20; day++) {
    await observe(journal, [session('lead', output += 100, 0)]);
    await observe(journal, [session('lead', output += 10, 0)], 86_400_000 - 30_000);
  }
  const { dates } = journal.read();
  assert.ok(dates.length <= 15, `${dates.length} days held`);
  await journal.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'spend.json'), 'utf8'));
  assert.equal(Object.keys(saved.days).length, 14);
  assert.equal(saved.days['2026-12-15'].jobs[0].name, 'lead');
  assert.equal(saved.days['2026-12-15'].sessions, undefined);
  assert.equal(saved.days['2026-12-15'].tokens, 110);

  // Down across midnight: growth in between is nobody's.
  clock.now += 86_400_000;
  journal = await boot();
  await observe(journal, [session('lead', output + 5000, 0)]);
  assert.equal(journal.read().day.tokens, 0);
  assert.equal(journal.read('2026-12-15').day.tokens, 110);
});

test('an unreadable file is set aside, and the day starts over', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const day = { '2026-12-20': { tokens: 7, cost: 1 } };
  for (const [content, mode] of [
    ['{"version":1,"days"', 0o600],
    [JSON.stringify({ version: 2, days: day }), 0o600],
    ...(process.getuid?.() === 0 ? [] : [[JSON.stringify({ version: 1, days: day }), 0o000]]),
  ]) {
    const { boot, file, observe } = await journalFixture(t);
    fs.writeFileSync(file, content);
    fs.chmodSync(file, mode);
    const journal = await boot();
    assert.equal(journal.read().day.tokens, 0);
    assert.doesNotThrow(() => journal.observe([null, {}]));
    await observe(journal, [session('lead', 1000, 1)]);
    await observe(journal, [session('lead', 1100, 2)]);
    await journal.stop();
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).days['2026-12-24'].tokens, 100);
    const [aside, ...others] = fs.readdirSync(path.dirname(file)).filter(name => name !== 'spend.json');
    assert.deepEqual(others, []);
    fs.chmodSync(path.join(path.dirname(file), aside), 0o600);
    assert.equal(fs.readFileSync(path.join(path.dirname(file), aside), 'utf8'), content);
    t.mock.restoreAll();
    t.mock.method(console, 'warn', () => {});
  }
});

test('malformed counters in the file do not stop the count', async (t) => {
  const { boot, file, observe } = await journalFixture(t);
  fs.writeFileSync(file, JSON.stringify({
    version: 1, date: '2026-12-24', days: { '2026-12-24': { tokens: 7, cost: 1 } },
    baselines: [null, 'x', ['kid'], ['kid', null], ['lead', { tokens: 1000, cacheRead: 0, cost: 1, priced: true, project: '/work/town', provider: 'claude' }]],
  }));
  const journal = await boot();
  await observe(journal, [session('lead', 1100, 2)]);
  assert.deepEqual([journal.read().day.tokens, journal.read().day.cost], [107, 2]);
});

test('a page takes over the server\'s day once it holds as much, and falls back without it', async (t) => {
  t.mock.method(Date, 'now', () => NOON);
  const agent = { id: 'lead', name: null, displayName: 'Wren', provider: 'claude', projectPath: '/work/town', tokens: { output: 10 }, cost: 1 };
  const answer = {
    date: '2026-12-24',
    day: {
      tokens: 5000, cacheRead: 10, cost: 9, coverageSince: NOON - 3_600_000,
      projects: [{ key: '/work/town', tokens: 5000, cost: 9 }], providers: [{ key: 'claude', tokens: 5000, cost: 9 }],
      sessions: [], jobs: [{ key: 'lead', tokens: 5000, cost: 9, name: null, project: '/work/town', provider: 'claude', crew: 3 }],
    },
  };
  let served = null;
  const asked = [];
  const records = new Map();
  const store = {
    async get(_table, key) { return records.has(key) ? { value: records.get(key) } : null; },
    async put(_table, { key, value }) { records.set(key, structuredClone(value)); },
  };
  let refreshed = 0;
  const ledger = new SpendLedger({ agents: new Map([['lead', agent]]) }, {
    store, onServerDay: () => refreshed++,
    readServerDay: async (date) => { asked.push(date); if (served === null) throw new Error('404'); return date ? { date, day: null } : served; },
  });
  t.after(() => ledger.stop());
  await ledger.start();
  assert.equal(ledger.fromServer, false);
  agent.tokens = { output: 110 };
  agent.cost = 1.5;
  ledger.observe(agent);
  assert.deepEqual([ledger.today.tokens, ledger.today.cost], [100, 0.5], 'without the route the page counts alone');

  served = { ...answer, day: { ...answer.day, tokens: 50 } };
  await ledger._adoptServerDay();
  assert.equal(ledger.today.tokens, 100, 'a server that began later does not hide what this page saw');
  served = answer;
  await ledger._adoptServerDay();
  assert.deepEqual([ledger.today.tokens, ledger.today.cost, refreshed], [5000, 9, 1]);
  assert.deepEqual(ledger.coverage(), { since: NOON - 3_600_000, dayStart: new Date(2026, 11, 24).getTime(), fromServer: true });
  assert.deepEqual(ledger.rollups().jobs.map(row => [row.name, row.crew, row.cost]), [['Wren', 3, 9]]);

  // Live growth survives a lagging server read and is counted once on catch-up.
  agent.tokens = { output: 210 };
  ledger.observe(agent);
  assert.equal(ledger.today.tokens, 5100);
  await ledger._adoptServerDay();
  assert.equal(ledger.today.tokens, 5100);
  for (const update of [{ tokens: 5200, cost: 8 }, { tokens: 5200, cacheRead: 9 }]) {
    served = { ...answer, day: { ...answer.day, ...update } };
    await ledger._adoptServerDay();
    assert.equal(ledger.today.tokens, 5100);
  }
  served = { ...answer, day: { ...answer.day, tokens: 5100, cacheRead: 11 } };
  await ledger._adoptServerDay();
  assert.deepEqual([ledger.today.tokens, ledger.today.cacheRead], [5100, 11]);

  await ledger.flush();
  const reloaded = new SpendLedger({ agents: new Map() }, { store });
  await reloaded._load(NOON);
  assert.deepEqual([reloaded.today.tokens, reloaded.fromServer], [5100, true]);

  records.set('usageLedger:2026-12-23', { tokens: 7, cost: 1, jobs: [{ key: 'x', tokens: 7, cost: 1, name: 'A long name…', fullName: 'A long name indeed', crew: 2 }] });
  const yesterday = await ledger.readDay('2026-12-23');
  assert.equal(asked.at(-1), '2026-12-23');
  assert.deepEqual([yesterday.fromServer, yesterday.jobs[0].fullName, yesterday.jobs[0].crew], [false, 'A long name indeed', 2]);

  // The larger account of a past day wins, under the names this browser knew.
  ledger._readServerDay = async date => ({ date, day: { tokens: 9, cost: 2, jobs: [{ key: 'x', tokens: 9, cost: 2, name: null, crew: 4 }] } });
  const servedDay = await ledger.readDay('2026-12-23');
  assert.deepEqual([servedDay.fromServer, servedDay.tokens, servedDay.jobs[0].name, servedDay.jobs[0].crew], [true, 9, 'A long name…', 4]);
});

for (const operation of ['writeFileSync', 'renameSync']) {
  test(`a failed ${operation} retries without any further growth`, async t => {
    const { boot, file, observe } = await journalFixture(t);
    const journal = await boot();
    t.after(() => journal.stop());
    await observe(journal, [session('a', 100, 1)]);
    const same = [session('a', 200, 2)];
    await observe(journal, same);
    t.mock.method(console, 'warn', () => {});
    t.mock.method(fs, operation, () => { throw new Error('temporary failure'); }, { times: 1 });
    await observe(journal, same, 60_000);
    assert.equal(fs.existsSync(file), false);
    await observe(journal, same, 1000);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.days[saved.date].tokens, 100);
  });
}

test('forked histories and pre-midnight requests cannot seed a new day from zero', async t => {
  const midnight = new Date(2026, 11, 25).getTime();
  const { boot, dir, observe } = await journalFixture(t, midnight - 40_000);
  const journal = await boot({ adapters: [{
    provider: 'codex',
    getWatchPaths: ({ sessions: [{ sessionId }] }) => [
      { type: 'file', kind: 'transcript', path: path.join(dir, sessionId), sessionId },
    ],
  }] });
  t.after(() => journal.stop());
  await observe(journal, []);
  const request = ts => JSON.stringify({ timestamp: new Date(ts).toISOString(), type: 'token_count' });
  fs.writeFileSync(path.join(dir, 'fork'), '{"forked_from_id": "lead"}\n' + request(midnight + 1000));
  fs.writeFileSync(path.join(dir, 'old'), request(midnight - 1000));
  fs.writeFileSync(path.join(dir, 'fresh'), request(midnight + 1000));
  const rows = ['fork', 'old', 'fresh', 'undated'].map(id => session(id, 100, 1, {
    provider: 'codex', tokenUsage: { output: 100, turnCount: 1 },
  }));
  await observe(journal, rows);
  assert.deepEqual(journal.read().day.sessions.map(row => row.key), ['fresh']);
  for (const row of rows) row.tokenUsage.output += 10;
  await observe(journal, rows);
  assert.equal(journal.read().day.tokens, 140);
});

test('live server counters prevent session updates replaying adopted growth across worktrees', async t => {
  const { boot, observe } = await journalFixture(t);
  const journal = await boot();
  const rows = ['one', 'two'].map(id => session(id, 100, 1, { repoRoot: '/repo', project: '/trees/' + id }));
  await observe(journal, rows);
  const local = rows.map(row => ({
    id: row.sessionId, projectPath: row.project, repoRoot: row.repoRoot, provider: 'claude',
    tokens: { ...row.tokenUsage }, model: row.model, cost: { ...row.cost },
  }));
  const page = new SpendLedger({ agents: new Map(local.map(a => [a.id, a])) }, { readServerDay: () => journal.read() });
  await page.start();
  t.after(async () => { await page.stop(); await journal.stop(); });
  for (const row of rows) { row.tokenUsage.output += 100; row.cost.usd += 1; }
  await observe(journal, rows);
  assert.deepEqual(journal.read().day.projects.map(row => [row.key, row.tokens]), [['/repo', 200]]);
  await page._adoptServerDay();
  page.sample();
  for (const agent of local) { agent.tokens.output += 110; agent.cost.usd += 1.5; }
  page.sample();
  assert.deepEqual([page.today.tokens, page.today.cost], [220, 3]);
  assert.deepEqual(page.rollups().projects.map(row => [row.key, row.activeSessions]), [['/repo', 2]]);
});

for (const [when, start] of [['at noon', NOON], ['just after midnight', new Date(2026, 11, 25).getTime() - 40_000]]) {
  test(`a queued helper with all-zero adapter counters counts its full first burst ${when}`, async t => {
    const { boot, dir, observe } = await journalFixture(t, start);
    const file = path.join(dir, 'queued.jsonl');
    fs.writeFileSync(file, '{"type":"user","message":"queued"}\n');
    const journal = await boot({ adapters: [{
      provider: 'claude', getWatchPaths: ({ sessions: [{ sessionId }] }) => [
        { type: 'file', kind: 'transcript', path: file, sessionId },
      ],
    }] });
    t.after(() => journal.stop());
    await observe(journal, []);
    const helper = session('queued', 0, 0, { parentSessionId: 'lead' });
    helper.tokenUsage.turnCount = 0;
    const cacheOnly = session('cached', 0, 1, { tokenUsage: { cacheRead: 100, turnCount: 5 } });
    await observe(journal, [helper, cacheOnly]);
    assert.equal(journal.read().day.cacheRead, 0);
    helper.tokenUsage = { output: 800, turnCount: 8, cacheRead: 300 };
    helper.cost.usd = 2;
    await observe(journal, [helper, cacheOnly]);
    const { day } = journal.read();
    assert.deepEqual([day.tokens, day.cacheRead, day.cost], [800, 300, 2]);
  });
}

test('upgrading the journal keeps today and re-baselines legacy separate reasoning counters', async t => {
  const { boot, file, observe } = await journalFixture(t);
  const date = '2026-12-24';
  const providers = ['gemini', 'opencode', 'omp'];
  fs.writeFileSync(file, JSON.stringify({
    version: 1, date, days: { [date]: { tokens: 75, cost: 2, cacheRead: 10 } },
    baselines: providers.map(provider => [provider, {
      tokens: 100, cost: 5, cacheRead: 10, priced: true, provider, project: '/work/town',
    }]),
  }));
  const journal = await boot();
  const rows = providers.map(provider => session(provider, 100, 5, {
    provider, tokenUsage: { output: 100, cacheRead: 10, reasoningTokens: 9000, turnCount: 1 },
  }));
  await observe(journal, [rows[0]]);
  await observe(journal, rows);
  assert.equal(journal.read().day.tokens, 75);
  for (const row of rows) row.tokenUsage.reasoningTokens += 10;
  await observe(journal, rows);
  await journal.stop();
  const saved = JSON.parse(fs.readFileSync(file));
  assert.equal(saved.baselineVersion, 2);
  assert.deepEqual([saved.days[date].tokens, saved.days[date].cost, saved.days[date].cacheRead], [105, 2, 10]);
});

test('unseen live baselines protect each streamed counter until it catches up', async t => {
  const agent = { id: 'late', provider: 'claude', projectPath: '/repo' };
  const baseline = { project: '/repo', provider: 'claude', tokens: 100, cacheRead: 50, cost: 10, priced: true };
  const page = new SpendLedger({ agents: new Map() }, { readServerDay: () => ({
    date: page.date, day: { tokens: 90, cacheRead: 40, cost: 9 }, baselines: [['late', baseline]],
  }) });
  t.after(() => page.stop());
  await page.start();
  const stream = (output, cacheRead, cost) => {
    agent.tokens = { output, cacheRead };
    agent.cost = cost;
    page.observe(agent);
    return [page.today.tokens, page.today.cacheRead, page.today.cost];
  };
  assert.deepEqual(stream(80, 30, 7), [90, 40, 9]);
  assert.deepEqual(stream(110, 40, 8), [100, 40, 9]);
  assert.deepEqual(stream(120, 60, 9), [110, 50, 9]);
  assert.deepEqual(stream(120, 60, 10), [110, 50, 9]);
  assert.deepEqual(stream(125, 65, 11), [115, 55, 10]);
});

test('server counters reconcile separately and a caught-up server can correct a page overcount', async t => {
  const agent = { id: 'one', projectPath: '/repo', provider: 'claude', tokens: { input: 100, cacheRead: 50 }, cost: 5 };
  const baseline = { project: '/repo', provider: 'claude', tokens: 110, cacheRead: 45, cost: 6, priced: true };
  const day = { tokens: 90, cacheRead: 40, cost: 5 };
  const page = new SpendLedger({ agents: new Map([[agent.id, agent]]) }, { readServerDay: () => ({
    date: page.date, day, baselines: [[agent.id, baseline]],
  }) });
  t.after(() => page.stop());
  await page.start();
  agent.tokens = { input: 120, cacheRead: 60 };
  agent.cost = 7;
  page.sample();
  assert.deepEqual({ ...page.today }, { tokens: 100, cacheRead: 50, cost: 6 });
  Object.assign(day, { tokens: 95, cacheRead: 49, cost: 4 });
  await page._adoptServerDay();
  assert.equal(page.today.tokens, 100, 'stale server cannot erase local growth');
  Object.assign(baseline, { tokens: 120, cacheRead: 65, cost: 7 });
  await page._adoptServerDay();
  assert.deepEqual({ ...page.today }, day);
  agent.tokens.cacheRead = 65;
  page.sample();
  assert.deepEqual({ ...page.today }, day);
  baseline.tokens = 140;
  await page._adoptServerDay();
  agent.tokens.input = 145;
  page.sample();
  assert.equal(page.today.tokens, 100, 'even an unchanged day can advance a baseline');
});

test('saving keeps all 1,001 live counters and bounds only historical counters', async t => {
  const { boot, observe, file } = await journalFixture(t);
  const journal = await boot();
  const rows = Array.from({ length: 1001 }, (_, i) => session(`active-${i}`, 20, 1, {
    tokenUsage: { output: 20, turnCount: 1 },
  }));
  await observe(journal, rows);
  rows.at(-1).tokenUsage.output++;
  await observe(journal, rows, 60_000);
  await observe(journal, rows, 60_000);
  assert.equal(journal.read().day.tokens, 1);
  assert.equal(journal.read().baselines.length, rows.length);
  assert.equal(JSON.parse(fs.readFileSync(file)).baselines.length, rows.length);
  await observe(journal, [session('new', 5, 1)]);
  await journal.stop();
  const saved = JSON.parse(fs.readFileSync(file));
  assert.equal(saved.baselines.filter(([id]) => id.startsWith('active-')).length, 1000);
});

test('removing a corrupt file before the first save allows recovery', async t => {
  const { boot, file, observe } = await journalFixture(t);
  t.mock.method(console, 'warn', () => {});
  fs.writeFileSync(file, '{');
  const journal = await boot();
  fs.unlinkSync(file);
  await observe(journal, [session('lead', 10, 1)]);
  await observe(journal, [session('lead', 15, 2)]);
  await journal.stop();
  assert.equal(JSON.parse(fs.readFileSync(file)).days['2026-12-24'].tokens, 5);
});

test('reads use the local date during startup and stop waits for the ledger', async t => {
  const { dir, file } = await journalFixture(t, new Date(2026, 11, 24, 0, 5).getTime());
  const journal = createSpendJournal({ dir });
  assert.equal(journal.read().date, '2026-12-24');
  const starting = journal.start();
  assert.deepEqual(journal.read(), { date: '2026-12-24', day: null, dates: [] });
  assert.equal(journal.read('2026-12-22').date, '2026-12-22');
  await journal.stop();
  await starting;
  assert.equal(JSON.parse(fs.readFileSync(file)).date, '2026-12-24');
  assert.equal(journal.read().day, null);
});

test('mixed-model GLM Flash + GLM Pro session prices exact $0.0164 delta through spendJournal and across restart', async t => {
  const { decorateSessionPresentation } = require('../../claudeville/adapters/sessionPresentation.js');
  const { localDateParts, localDayKey, startOfLocalDay } = require('../../claudeville/src/domain/services/localDate.js');
  const { boot, observe } = await journalFixture(t);
  assert.deepEqual(localDateParts(NOON), { year: 2026, month: 12, day: 24 });
  assert.equal(localDayKey(NOON), '2026-12-24');
  assert.equal(startOfLocalDay(NOON), new Date(2026, 11, 24).getTime());

  const journal = await boot();
  const baseSession = decorateSessionPresentation({
    sessionId: 'glm-mix',
    provider: 'zai',
    project: '/work/glm',
    model: 'glm-5-3-flash',
    name: 'glm-mix',
    tokenUsage: {
      input: 1_000,
      output: 0,
      cacheRead: 0,
      cacheCreate: 0,
      turnCount: 10,
      byModel: {
        'glm-5-3-flash': { input: 1_000, output: 0, cacheRead: 0, cacheCreate: 0 },
      },
    },
  });
  await observe(journal, [baseSession]);
  assert.equal(journal.read().day.cost, 0);

  // 100,000 GLM Flash input ($0.015) + 1,000 GLM Pro input ($0.0014) = $0.0164 (not $0.1414).
  const switchedSession = decorateSessionPresentation({
    sessionId: 'glm-mix',
    provider: 'zai',
    project: '/work/glm',
    model: 'glm-5-3',
    name: 'glm-mix',
    tokenUsage: {
      input: 102_000,
      output: 0,
      cacheRead: 0,
      cacheCreate: 0,
      turnCount: 12,
      byModel: {
        'glm-5-3-flash': { input: 101_000, output: 0, cacheRead: 0, cacheCreate: 0 },
        'glm-5-3': { input: 1_000, output: 0, cacheRead: 0, cacheCreate: 0 },
      },
    },
  });
  await observe(journal, [switchedSession]);
  assert.equal(journal.read().day.tokens, 101_000);
  assert.ok(Math.abs(journal.read().day.cost - 0.0164) < 1e-12, `expected $0.0164, got ${journal.read().day.cost}`);

  // Restart preserves per-model baselines so further model switches stay exact.
  await journal.stop();
  const restarted = await boot();
  t.after(() => restarted.stop());
  const nextSession = decorateSessionPresentation({
    sessionId: 'glm-mix',
    provider: 'zai',
    project: '/work/glm',
    model: 'glm-5-3-flash',
    name: 'glm-mix',
    tokenUsage: {
      input: 112_000,
      output: 0,
      cacheRead: 0,
      cacheCreate: 0,
      turnCount: 13,
      byModel: {
        'glm-5-3-flash': { input: 111_000, output: 0, cacheRead: 0, cacheCreate: 0 },
        'glm-5-3': { input: 1_000, output: 0, cacheRead: 0, cacheCreate: 0 },
      },
    },
  });
  await observe(restarted, [nextSession]);
  assert.equal(restarted.read().day.tokens, 111_000);
  assert.ok(Math.abs(restarted.read().day.cost - 0.0179) < 1e-12, `expected $0.0179, got ${restarted.read().day.cost}`);
});
