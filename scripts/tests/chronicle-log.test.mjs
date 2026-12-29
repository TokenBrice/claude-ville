// Chronicle day-book helpers: commit-subject extraction and the day rollup.
// Both are pure, so neither needs IndexedDB.

import test from 'node:test';
import assert from 'node:assert/strict';

import { ChronicleLog, pushOutcome, commitSubject, summarizeDay, ChronicleEventKind } from '../../claudeville/src/application/ChronicleLog.js';
import { AgentManager } from '../../claudeville/src/application/AgentManager.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';

test('a plain subject line passes through', () => {
    assert.equal(commitSubject({ label: 'feat: harbor lights' }), 'feat: harbor lights');
});

test('a -m flag yields the subject, not the shell text', () => {
    assert.equal(commitSubject({ command: `git commit -m 'docs: tidy the map'` }), 'docs: tidy the map');
});

test('a heredoc yields its first body line', () => {
    const label = `git commit -q -m "$(cat <<'EOF'\nfix: chain flag logos load\nEOF`;
    assert.equal(commitSubject({ label }), 'fix: chain flag logos load');
});

test('an unreadable command yields null rather than shell noise', () => {
    assert.equal(commitSubject({ label: 'git push origin main' }), null);
    assert.equal(commitSubject({}), null);
});

test('the day rollup counts each kind and the longest wait', () => {
    const events = [
        { ts: 10, kind: ChronicleEventKind.ARRIVED, agentName: 'Wren', project: 'claude-ville' },
        { ts: 20, kind: ChronicleEventKind.COMMIT, agentName: 'Wren', project: 'claude-ville' },
        { ts: 30, kind: ChronicleEventKind.PUSH, agentName: 'Wren', project: 'claude-ville' },
        { ts: 40, kind: ChronicleEventKind.WAITING, agentName: 'Silas', project: 'pharosville' },
        { ts: 50, kind: ChronicleEventKind.RESOLVED, agentName: 'Silas', waitedMs: 90_000 },
        { ts: 60, kind: ChronicleEventKind.RESOLVED, agentName: 'Silas', waitedMs: 30_000 },
        { ts: 70, kind: ChronicleEventKind.ERRORED, agentName: 'Silas', project: 'pharosville' },
        { ts: 80, kind: ChronicleEventKind.COMPLETED, agentName: 'Wren' },
    ];
    const summary = summarizeDay(events);
    assert.equal(summary.commits, 1);
    assert.equal(summary.pushes, 1);
    assert.equal(summary.waits, 1);
    assert.equal(summary.errors, 1);
    assert.equal(summary.completed, 1);
    assert.equal(summary.rateLimits, 0);
    assert.equal(summary.totalWaitMs, 120_000);
    assert.equal(summary.longestWaitMs, 90_000);
    assert.deepEqual(summary.agents.sort(), ['Silas', 'Wren']);
    assert.deepEqual(summary.projects.sort(), ['claude-ville', 'pharosville']);
    assert.equal(summary.firstTs, 10);
    assert.equal(summary.lastTs, 80);
});

test('an empty day rolls up to zeroes, not NaN', () => {
    const summary = summarizeDay([]);
    assert.equal(summary.commits, 0);
    assert.equal(summary.longestWaitMs, 0);
    assert.equal(summary.firstTs, null);
    assert.deepEqual(summary.agents, []);
});

test('a large day is folded exactly while the newest timeline stays bounded', async () => {
    const rows = Array.from({ length: 10_000 }, (_, index) => ({
        id: `event-${index}`,
        ts: index + 1,
        kind: ChronicleEventKind.COMPLETED,
        agentName: `agent-${index % 25}`,
    }));
    const store = {
        async reduceRange(_name, options, reducer, initialValue) {
            let result = initialValue;
            const ordered = options.direction === 'prev' ? [...rows].reverse() : rows;
            for (const row of ordered) result = reducer(result, row);
            return result;
        },
    };
    const page = await new ChronicleLog({ store }).readDayPage(new Date(), { limit: 100 });
    assert.equal(page.summary.completed, 10_000);
    assert.equal(page.summary.totalEvents, 10_000);
    assert.equal(page.totalCount, 10_000);
    assert.equal(page.events.length, 100);
    assert.equal(page.events[0].id, 'event-9999');
    assert.equal(page.events.at(-1).id, 'event-9900');
});

// ─── Day-book noise control ──────────────────────────────────────────────
//
// The first cut of the Chronicle filled with "arrived" every time the tab was
// reloaded and logged each commit twice. Both made the recap unreadable, which
// is the only thing it has to be.

// Minimal stand-in for ChronicleStore's `events` table.
function fakeStore(seed = []) {
    const rows = [...seed];
    return {
        rows,
        async put(_store, record) { rows.push(record); return record; },
        async queryRange() { return [...rows].sort((a, b) => a.ts - b.ts); },
    };
}

const agent = (id, extra = {}) => ({
    id, name: id, provider: 'claude', projectPath: '/home/u/git/demo', gitEvents: [], ...extra,
});

test('a reload does not re-announce agents already in town', async () => {
    const store = fakeStore();
    const first = new ChronicleLog({ store }).start();
    first._onAdded(agent('a'));
    await first.flush();
    first._onAdded(agent('a'));      // same page, duplicate add
    await first.flush();
    first.stop();

    // A fresh page over the same store: the agent is still here, not arriving.
    const second = new ChronicleLog({ store }).start();
    second._onAdded(agent('a'));
    await second.flush();

    const arrivals = store.rows.filter((r) => r.kind === 'arrived');
    assert.equal(arrivals.length, 1);
});

test('two open tabs write one day book, and the other takes over when the writer closes', async (t) => {
    const rows = new Map();
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
        getItem: key => rows.get(key) ?? null,
        setItem: (key, value) => rows.set(key, value),
        removeItem: key => rows.delete(key),
    } });
    t.after(() => {
        if (original) Object.defineProperty(globalThis, 'localStorage', original);
        else delete globalThis.localStorage;
    });
    const store = fakeStore();
    const tabs = [new ChronicleLog({ store }).start(), new ChronicleLog({ store }).start()];
    t.after(() => Promise.all(tabs.map(tab => tab.stop())));
    await Promise.all(tabs.map(tab => tab.flush()));
    const kinds = () => store.rows.map(row => row.kind);

    const announced = [];
    t.after(eventBus.on('chronicle:recorded', record => announced.push(record.kind)));
    // The other tab can hear of an event first; it still leaves the writing.
    for (const tab of [...tabs].reverse()) tab._onAdded(agent('a'));
    await Promise.all(tabs.map(tab => tab.flush()));
    assert.deepEqual(kinds(), ['arrived']);
    assert.deepEqual(announced, ['arrived', 'arrived'], 'each page still hears its own events');

    // Only a tab in World mode sees a mend, so it stores it without the lease.
    const mend = { resultId: 'result-1', agent: agent('a'), signature: 'npm test', failedExit: 1, at: Date.now() };
    tabs[1]._onMended(mend);
    await tabs[1].flush();
    assert.deepEqual(kinds(), ['arrived', 'mended']);
    tabs[0]._onMended(mend);
    await tabs[0].flush();
    assert.equal(new Set(store.rows.filter(row => row.kind === 'mended').map(row => row.id)).size, 1, 'a second tab overwrites it');
    store.rows.length = 1;

    void tabs[0].stop();
    tabs[1]._onRemoved(agent('a'));
    await tabs[1].flush();
    assert.deepEqual(kinds(), ['arrived', 'departed']);
});

test('arrivals landing before the replay resolves are still recorded once', async () => {
    const store = fakeStore();
    const log = new ChronicleLog({ store }).start();
    // Fire immediately — the replay read has not resolved yet.
    log._onAdded(agent('a'));
    log._onAdded(agent('a'));
    await log.flush();
    assert.equal(store.rows.filter((r) => r.kind === 'arrived').length, 1);
});

test('repository watchers never arrive or depart', async () => {
    const store = fakeStore();
    const log = new ChronicleLog({ store }).start();
    const repo = agent('git-repo-1', { provider: 'git', agentType: 'repository' });
    log._onAdded(repo);
    log._onRemoved(repo);
    await log.flush();
    assert.deepEqual(store.rows.filter((r) => ['arrived', 'departed'].includes(r.kind)), []);
});

test('repository-only snapshots record a commit once without inventing a visitor', async (t) => {
    const store = fakeStore();
    const log = new ChronicleLog({ store }).start();
    const world = new World();
    const manager = new AgentManager(world, null);
    t.after(async () => { manager.stop(); await log.stop(); });
    await log.flush();
    const repo = {
        sessionId: 'git-repo-1', provider: 'git', agentType: 'repository', name: 'Repo Watch',
        project: '/home/u/git/demo', status: 'active',
        gitEvents: [{ id: 'scan', type: 'commit', sha: 'abc123', label: 'harbor lights', ts: Date.now(), observed: true }],
    };
    manager.handleWebSocketMessage({ sessions: [repo] });
    manager.handleWebSocketMessage({ sessions: [repo] });
    manager.handleWebSocketMessage({ sessions: [] });
    await log.flush();
    assert.equal(world.agents.size, 0);
    assert.equal(world.repositoryGitSources.size, 0);
    assert.deepEqual(store.rows.map(r => r.kind), ['commit']);
    assert.equal(store.rows[0].project, 'demo');
    assert.equal(store.rows[0].agentId, null);
    assert.equal(store.rows[0].agentName, null);
});

test('one commit reported in two shapes is logged once', async () => {
    const store = fakeStore();
    const log = new ChronicleLog({ store }).start();
    await log.flush();
    const ts = Date.now() - 60_000;
    log._onUpdated(agent('a', {
        gitEvents: [
            // Parsed from the repository scan: has a sha and a subject.
            { id: 'e1', type: 'commit', sha: 'abc123', label: 'feat: harbor lights', ts, observed: true },
            // Parsed from the tool command: no sha, raw shell text, other hash.
            { id: 'e2', type: 'commit', commandHash: 'zzz', ts,
              label: `git commit -m 'feat: harbor lights'` },
        ],
    }));
    await log.flush();
    assert.equal(store.rows.filter((r) => r.kind === 'commit').length, 1);
    assert.equal(store.rows.find((r) => r.kind === 'commit').label, 'feat: harbor lights');
});

test('commits older than the watching window are not backfilled', async () => {
    const store = fakeStore();
    const log = new ChronicleLog({ store }).start();
    await log.flush();
    log._onUpdated(agent('a', {
        gitEvents: [{ id: 'old', type: 'commit', sha: 'old1', label: 'chore: last week',
                      ts: Date.now() - 7 * 24 * 3600_000 }],
    }));
    await log.flush();
    assert.equal(store.rows.filter((r) => r.kind === 'commit').length, 0);
});

test('pull and fetch events are never mislabeled as commits', async () => {
    const store = fakeStore();
    const log = new ChronicleLog({ store }).start();
    await log.flush();
    const ts = Date.now() - 1000;
    log._onUpdated(agent('a', {
        gitEvents: [
            { id: 'pull-1', type: 'pull', sha: 'pullsha', label: 'git pull', ts },
            { id: 'fetch-1', type: 'fetch', sha: 'fetchsha', label: 'git fetch', ts },
        ],
    }));
    await log.flush();
    assert.equal(store.rows.filter((row) => row.kind === ChronicleEventKind.COMMIT).length, 0);
});

test('stop drains delayed day-book writes', async () => {
    let releaseWrite;
    const store = fakeStore();
    store.put = async (_name, record) => {
        await new Promise(resolve => { releaseWrite = resolve; });
        store.rows.push(record);
        return record;
    };
    const log = new ChronicleLog({ store }).start();
    await log.flush();
    log.record(ChronicleEventKind.COMMIT, agent('a'), { label: 'fix: keep the last line' });
    const stopped = log.stop();
    assert.strictEqual(log.stop(), stopped);
    let drained = false;
    stopped.then(() => { drained = true; });
    await Promise.resolve();
    assert.equal(drained, false);
    releaseWrite();
    await stopped;
    assert.equal(store.rows.some((row) => row.label === 'fix: keep the last line'), true);
});

test('a heredoc tool command and its clean scanned subject still collapse', async () => {
    const store = fakeStore();
    const log = new ChronicleLog({ store }).start();
    await log.flush();
    const ts = Date.now() - 60_000;
    log._onUpdated(agent('a', {
        gitEvents: [
            { id: 'e1', type: 'commit', sha: 'aa11', ts,
              label: 'feat(world): break the onion, and stop the fleet rafting' },
            { id: 'e2', type: 'commit', commandHash: 'bb22', ts,
              label: `git commit -F - <<'EOF'\nfeat(world): break the onion, and stop the fleet rafting\nR6\nEOF` },
        ],
    }));
    await log.flush();
    assert.equal(store.rows.filter((r) => r.kind === 'commit').length, 1);
});

test('a commit with neither a name nor a sha is not logged', async () => {
    const store = fakeStore();
    const log = new ChronicleLog({ store }).start();
    await log.flush();
    log._onUpdated(agent('a', {
        gitEvents: [{ id: 'e1', type: 'commit', commandHash: 'cc33', ts: Date.now() - 1000,
                      label: `git commit -q -F - <<'EOF'` }],
    }));
    await log.flush();
    assert.equal(store.rows.filter((r) => r.kind === 'commit').length, 0);
});

test('a squashed commit body is cut to one readable subject', () => {
    const body = 'feat(three): make the world breathe — ' + 'and a great deal more prose '.repeat(20);
    const subject = commitSubject({ label: body });
    assert.ok(subject.length <= 101, `got ${subject.length}`);
    assert.ok(subject.startsWith('feat(three): make the world breathe'));
    assert.ok(subject.endsWith('…'));
});

test('a short subject is left exactly as written', () => {
    assert.equal(commitSubject({ label: 'fix: one line' }), 'fix: one line');
});

test('the first reload after midnight carries residents forward but honours departures', async () => {
    const midnight = new Date().setHours(0, 0, 0, 0);
    const store = fakeStore([
        { kind: 'arrived', agentId: 'here', ts: midnight - 2000 },
        { kind: 'completed', agentId: 'here', ts: midnight - 1000 },
        { kind: 'arrived', agentId: 'returning', ts: midnight - 900 },
        { kind: 'departed', agentId: 'returning', ts: midnight - 800 },
        { kind: 'completed', agentId: 'multi-day', ts: midnight - 700 },
    ]);
    store.queryRange = async (_, { lower, upper }) => store.rows.filter(row => row.ts >= lower && row.ts <= upper);
    const log = new ChronicleLog({ store }).start();
    log._onAdded(agent('here', { status: 'completed' }));
    log._onAdded(agent('multi-day', { status: 'completed' }));
    log._onAdded(agent('returning'));
    await log.flush();
    log._onAdded(agent('old', { status: 'completed', lastSessionActivity: midnight - 100 }));
    const ended = agent('ended', { status: 'completed', sessionEndedAt: midnight - 100 });
    log._onAdded(ended);
    log._onRemoved(ended);
    log._onAdded(agent('fresh', { status: 'completed', lastSessionActivity: Date.now() }));
    await log.stop();
    assert.deepEqual(store.rows.slice(5).map(row => [row.agentId, row.kind]), [
        ['returning', 'arrived'], ['fresh', 'arrived'], ['fresh', 'completed'],
    ]);
});

test('SHA identity survives subject-prefix collisions, repository changes, and replay', async () => {
    const store = fakeStore();
    const ts = Date.now();
    const label = 'A commit subject long enough to share the exact same prefix';
    const commit = (id, repoRoot, sha) => ({ id, repoRoot, type: 'commit', label, sha, ts });
    const source = agent('a', { gitEvents: [
        commit('first', '/first/app', 'aaaa'),
        commit('second', '/first/app', 'bbbb'),
        commit('third', '/other/app', 'aaaa'),
        commit('fourth', '/other/app', 'cccc'),
        commit('tool', '/first/app', null),
    ] });
    for (let i = 0; i < 2; i++) {
        const log = new ChronicleLog({ store }).start();
        log._onAdded(source);
        await log.flush();
        await log.stop();
    }
    assert.deepEqual(store.rows.filter(row => row.kind === 'commit').map(row => row.sha), ['aaaa', 'bbbb', 'aaaa', 'cccc']);
});

test('repeated compaction polls during startup wait for the durable dedupe keys', async () => {
    const at = Date.now() - 100;
    const store = fakeStore([{ kind: 'compacted', ts: at, agentId: 'ada', compactionKey: 'ada:' + at }]);
    const log = new ChronicleLog({ store }).start();
    log._onAdded(agent('ada', { compactions: [{ at }] }));
    log._onUpdated(agent('ada', { compactions: [{ at }, { at: at + 1 }] }));
    await log.flush();
    await log.stop();
    assert.deepEqual(store.rows.filter(row => row.kind === 'compacted').map(row => row.ts), [at, at + 1]);
});

test('recovered failures close digest alerts without counting answered waits', async () => {
    const store = fakeStore();
    const log = new ChronicleLog({ store }).start();
    await log.flush();
    for (const status of ['errored', 'rate_limited', 'waiting_on_user']) {
        log._onAdded(agent(status, { status, awaitingSince: Date.now() - 1000 }));
        log._onUpdated(agent(status, { status: 'working' }));
    }
    const digest = await log.readDigest(0);
    await log.stop();
    assert.deepEqual(digest.unresolved, { waitingAgents: 0, errorAgentCount: 0, rateLimitAgentCount: 0 });
    assert.equal(digest.resolved, 1);
    assert.deepEqual(store.rows.filter(row => row.kind === 'resolved').map(row => row.resolvedFrom),
        ['errored', 'rate_limited', 'waiting']);
});

test('Chronicle bounds model and effort and attributes verified releases to the live lineage', async () => {
    const store = fakeStore();
    const log = new ChronicleLog({ store }).start();
    const ada = agent('Ada', { agentName: 'Ada', model: 'x'.repeat(201), effort: 'y'.repeat(201) });
    log._onAdded(ada);
    await log.flush();
    log._noteVerifiedOutcome({ kind: 'release', project: ada.projectPath, agentId: ada.id, at: Date.now() });
    await log.stop();
    assert.deepEqual(store.rows.map(row => row.kind), ['arrived', 'release']);
    for (const row of store.rows) {
        assert.equal(row.model.length, 120);
        assert.equal(row.effort.length, 32);
        assert.equal(row.identityKey, 'named:claude:ada');
    }
});

test('an old completed session can resume in place and depart once, including during startup', async () => {
    const midnight = new Date().setHours(0, 0, 0, 0);
    for (const duringReplay of [false, true]) {
        const store = fakeStore();
        const log = new ChronicleLog({ store }).start();
        const old = agent('ada', { status: 'completed', lastSessionActivity: midnight - 1 });
        log._onAdded(old);
        if (!duringReplay) await log.flush();
        log._onUpdated(old);
        const resumed = { ...old, status: 'working' };
        log._onUpdated(resumed);
        await log.flush();
        log._onUpdated(resumed);
        log._onRemoved(resumed);
        log._onAdded(old);
        const activeToday = { ...old, lastSessionActivity: Date.now() };
        log._onUpdated(activeToday);
        log._onRemoved(activeToday);
        await log.stop();
        assert.deepEqual(store.rows.map(row => row.kind), ['arrived', 'departed', 'arrived', 'departed']);
    }
});

test('an abbreviated SHA can grow across polls and reloads without swallowing another full SHA', async () => {
    const ts = Date.now() - 1000;
    const short = 'abcdef0';
    const full = short.padEnd(40, '1');
    const scan = (sha, repoRoot = '/first/app') => agent('repo', {
        gitEvents: [{ id: sha, sha, type: 'commit', repoRoot, ts }],
    });
    const store = fakeStore();
    const log = new ChronicleLog({ store }).start();
    log._onRepositoryGit(scan(short.toUpperCase()));
    await log.flush();
    log._onRepositoryGit(scan(full));
    await log.stop();
    assert.equal(store.rows.length, 1);
    const first = store.rows[0];
    for (const row of [first, { ...first, sha: undefined, gitRepo: undefined }, { kind: 'commit', ts, sha: short, project: 'app' }]) {
        const book = fakeStore([row]);
        const replay = new ChronicleLog({ store: book }).start();
        replay._onRepositoryGit(scan(full));
        await replay.flush();
        replay._onRepositoryGit(scan(short.padEnd(40, '2')));
        replay._onRepositoryGit(scan(full, '/second/app'));
        replay._onRepositoryGit(scan(short.slice(0, 6)));
        await replay.stop();
        assert.deepEqual(book.rows.slice(1).map(event => event.sha), [short.padEnd(40, '2'), full, short.slice(0, 6)]);
    }
});

test('subject matching uses complete normalized text, nearby timestamps and one occurrence per scan', async () => {
    const ts = Date.now() - 600_000;
    const prefix = 'feat(world): break the onion, and stop the fleet rafting ';
    const long = prefix.repeat(3);
    const commit = (id, label, sha, offset = 0) => ({ id, commandHash: 'same', label, type: 'commit', sha, ts: ts + offset });
    const store = fakeStore();
    const log = new ChronicleLog({ store }).start();
    const report = (...gitEvents) => log._onRepositoryGit(agent('repo', { gitEvents }));
    await log.flush();
    report(commit('tool1', prefix), commit('tool2', prefix), commit('tool3', long + 'one'));
    report(commit('scan1', prefix + 'R6', 'aaaaaaa'), commit('scan2', long + 'two', 'bbbbbbb'));
    report(commit('old', prefix, 'ccccccc', 300_000));
    report(commit('pair1', prefix.toUpperCase(), 'ddddddd', 1000), commit('pair2', prefix, 'eeeeeee', 2000));
    report(commit('extra', prefix, 'fffffff', 3000));
    report(commit('tool4', prefix + 'R6'), commit('tool5', prefix + 'R6'));
    report(commit('tool4', prefix + 'R6'), commit('tool5', prefix + 'R6'));
    await log.stop();
    assert.deepEqual(store.rows.map(row => row.sha), [null, null, null, 'aaaaaaa', 'bbbbbbb', 'ccccccc', 'fffffff', null]);

    const replay = new ChronicleLog({ store }).start();
    replay._onRepositoryGit(agent('repo', { gitEvents: [
        commit('scan3', long + 'ONE', '1111111'), commit('scan4', long + 'three', '2222222'),
    ] }));
    await replay.flush();
    await replay.stop();
    assert.equal(store.rows.length, 9);
    assert.equal(store.rows.at(-1).sha, '2222222');
});

test('a paired commit remains claimed after reload with only one side of the pair present', async () => {
    const { ChronicleStore } = await import('../../claudeville/src/infrastructure/ChronicleStore.js');
    const store = fakeStore();
    store._write = ChronicleStore.prototype._write;
    store.updateCommitIdentity = ChronicleStore.prototype.updateCommitIdentity;
    store.open = async () => {};
    store.db = {
        transaction() {
            const tx = { objectStore: () => ({
                get(id) {
                    const request = { result: store.rows.find(row => row.id === id) };
                    queueMicrotask(() => request.onsuccess());
                    return request;
                },
                put(row) { store.rows[store.rows.findIndex(record => record.id === row.id)] = row; },
            }) };
            setImmediate(() => tx.oncomplete());
            return tx;
        },
    };
    const ts = Date.now() - 1000;
    const tool = { type: 'commit', label: 'update docs', id: 'tool', ts };
    const scan = { ...tool, id: 'scan', sha: 'abc1234' };
    const poll = async (...gitEvents) => {
        const log = new ChronicleLog({ store }).start();
        log._onRepositoryGit(agent('repo', { gitEvents }));
        await log.flush();
        await log.stop();
    };
    await poll(tool, scan);
    await poll({ ...scan, label: null, sha: scan.sha.padEnd(40, '0') });
    assert.equal(store.rows.length, 1);
    assert.equal(store.rows[0].sha, scan.sha.padEnd(40, '0'));
    await poll({ ...scan, id: 'other', sha: 'abc1235', ts: ts + 1 });
    assert.equal(store.rows.length, 2);
});

test('unreadable days propagate and transient transaction failures retry once', async () => {
    const store = fakeStore();
    store.queryRange = async () => { throw new Error('unreadable'); };
    let attempts = 0;
    store.writeEvents = async () => { if (++attempts === 1) throw new Error('temporary'); };
    const log = new ChronicleLog({ store });
    await assert.rejects(log.readDay(), /unreadable/);
    await assert.rejects(log.readDayPage(), /unreadable/);
    await log._writeEvents([{ id: 'a' }], []);
    assert.equal(attempts, 2);
    assert.equal(pushOutcome({ exit_code: 1 }), 'failed');
    assert.equal(pushOutcome({ exit_code: '' }), null);
});
