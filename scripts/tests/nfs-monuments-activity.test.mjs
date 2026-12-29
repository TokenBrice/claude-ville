import assert from 'node:assert/strict';
import test from 'node:test';

import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { AgentEventStream } from '../../claudeville/src/presentation/character-mode/AgentEventStream.js';
import { ChronicleMonuments } from '../../claudeville/src/presentation/character-mode/ChronicleMonuments.js';
import { LandmarkActivity } from '../../claudeville/src/presentation/character-mode/LandmarkActivity.js';

function commit(i, timestamp = i + 1) {
    return { type: 'commit', project: '/repo', sha: `sha-${i}`, timestamp };
}

test('6,000 commits stay counted once across reordered, overlapping and growing replays', async t => {
    const submissions = [];
    const monuments = new ChronicleMonuments({
        eventTarget: null,
        chronicleStore: {
            async recordCommitEvents(batch) {
                submissions.push(batch.length);
                return batch.map(() => ({ recorded: true, count: 2 }));
            },
        },
    });
    t.after(() => monuments.dispose());
    const events = Array.from({ length: 6000 }, (_, i) => commit(i, 1 + Math.floor(i / 3)));
    const poll = () => monuments._processCommitMilestones(events, 100_000);
    await Promise.all([poll(), poll()]);
    events.reverse();
    for (let i = 0; i < 8; i++) await poll();
    assert.deepEqual(submissions, [6000]);
    events.push(commit(6000), { ...commit(6001, 1), project: '/another' });
    await poll();
    await poll();
    assert.deepEqual(submissions, [6000, 2]);
    assert.equal(monuments.getDiagnostics().seenCommitIds, 4096);
});

test('boundary eviction still accepts a later lexically-smaller SHA and preserves now for timestampless commits', async t => {
    const recorded = [];
    const monuments = new ChronicleMonuments({
        eventTarget: null,
        chronicleStore: {
            async recordCommitEvents(batch) {
                for (const entry of batch) recorded.push(entry);
                return batch.map(() => ({ recorded: true, count: 1 }));
            },
        },
    });
    t.after(() => monuments.dispose());
    // Fill past MAX_COMMIT_SEEN (4096) at the same boundary timestamp 500 with high SHAs.
    const initial = Array.from({ length: 4097 }, (_, i) => ({
        type: 'commit', project: '/same-ms', sha: `z-${String(i).padStart(4, '0')}`, timestamp: 500,
    }));
    await monuments._processCommitMilestones(initial, 9000);
    assert.equal(recorded.length, 4097);

    // A later-arriving commit at timestamp 500 with a lexically smaller SHA must still record.
    await monuments._processCommitMilestones([
        initial[0], // evicted boundary commit: must stay skipped
        { type: 'commit', project: '/same-ms', sha: 'a-late-smaller-sha', timestamp: 500 },
        { type: 'commit', project: '/no-ts', sha: 'no-ts-sha' },
    ], 12345);
    assert.equal(recorded.length, 4099);
    assert.equal(recorded[4097].commitId, 'a-late-smaller-sha');
    assert.equal(recorded[4098].commitId, 'no-ts-sha');
    assert.equal(recorded[4098].observedAt, 12345, 'timestampless commits forward now instead of 0');
});

test('unchanged Git arrays skip normalization, including push candidates, while new arrays are processed', async t => {
    const reads = new Uint32Array(500);
    const batches = [];
    const monuments = new ChronicleMonuments({
        eventTarget: null,
        chronicleStore: {
            async recordCommitEvents(batch) {
                batches.push(batch.length);
                return [];
            },
        },
    });
    t.after(() => monuments.dispose());
    const fleet = Array.from({ length: 500 }, (_, i) => ({
        id: String(i),
        gitEvents: [
            ...Array.from({ length: 12 }, (_, j) => ({
                ...commit(12 * i + j),
                get message() { reads[i]++; return 'feat: first sight'; },
            })),
            { get type() { reads[i]++; return 'push'; } },
        ],
    }));
    await monuments.update(fleet);
    assert.ok(reads.every(n => n > 0));
    reads.fill(0);
    for (let i = 0; i < 5; i++) await monuments.update(fleet.values());
    assert.ok(reads.every(n => n === 0));
    fleet[0].gitEvents = [...fleet[0].gitEvents, commit(6000)];
    await monuments.update(fleet);
    assert.ok(reads[0] > 0);
    assert.ok(reads.slice(1).every(n => n === 0));
    for (const agent of fleet) agent.gitEvents = agent.gitEvents.slice();
    await monuments.update(fleet);
    assert.deepEqual(batches, [6000, 1], 'replacement arrays cannot replay evicted history');
});

test('a failed oversized batch remains retryable without re-normalization or phantom watermarks', async t => {
    let reads = 0;
    const batches = [];
    const monuments = new ChronicleMonuments({
        eventTarget: null,
        chronicleStore: {
            async recordCommitEvents(batch) {
                batches.push(batch.length);
                if (batches.length === 1) throw new Error('write failed');
                return [];
            },
        },
    });
    t.after(() => monuments.dispose());
    const gitEvents = Array.from({ length: 5100 }, (_, i) => ({
        ...commit(i, 10), get message() { reads++; return 'fix: retry'; },
    }));
    const poll = () => monuments.update([{ gitEvents }]);
    await assert.rejects(poll(), /write failed/);
    const first = reads;
    await poll();
    await poll();
    assert.equal(reads, first);
    await monuments.update([{ gitEvents: gitEvents.slice() }]);
    await monuments.update([{ gitEvents: [...gitEvents, commit(5100, 10)] }]);
    assert.deepEqual(batches, [5100, 5100, 1]);
});

test('500 simultaneous edits share one handoff, held snapshots never restamp and the ledger sees all agents', t => {
    const activity = new LandmarkActivity();
    t.after(() => activity.dispose());
    const fleet = Array.from({ length: 500 }, (_, i) => ({
        id: String(i), currentTool: 'Edit', targetBuildingType: 'forge', tokens: { input: 0 },
    }));
    const items = type => [...activity.items.values()].filter(item => item.type === type);
    activity.reconcile(fleet, [], 1000);
    for (const agent of fleet) {
        agent.currentTool = 'Bash';
        agent.targetBuildingType = 'taskboard';
        agent.tokens.input += 300;
    }
    activity.reconcile(fleet, [], 1250);
    assert.equal(items('handoff').length, 1);
    assert.equal(items('task').length, 10);
    assert.equal(items('token').length, 10);
    assert.equal(activity.getMineAssay(1250).tokens.input, 150000);
    const snapshot = [...activity.items.values()];
    activity.reconcile(fleet, [], 1500);
    assert.deepEqual([...activity.items.values()], snapshot);
    for (const agent of fleet) agent.lastSessionActivity = 1600;
    activity.reconcile(fleet, [], 1750);
    assert.equal(items('handoff').length, 1, 'another task cannot reuse the same edit');
    for (let i = 0; i < 15; i++) {
        const agent = fleet[0];
        Object.assign(agent, { currentTool: 'Edit', targetBuildingType: 'forge', lastSessionActivity: 2000 + 500 * i });
        activity.reconcile([agent], [], agent.lastSessionActivity);
        Object.assign(agent, { currentTool: 'Bash', targetBuildingType: 'taskboard', lastSessionActivity: 2250 + 500 * i });
        activity.reconcile([agent], [], agent.lastSessionActivity);
    }
    assert.equal(items('handoff').length, 10);
    activity.reconcile([], [], 60000);
    assert.equal(activity.items.size, 0);
    assert.equal(activity.getDiagnostics().assaySessions, 0);
});

test('dense ritual retries rotate and preserve selected, attention and live result events', t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const agents = new Map(Array.from({ length: 500 }, (_, i) => [
        String(i), { id: String(i), currentTool: 'Read', status: 'working' },
    ]));
    agents.get('498').status = 'waiting_on_user';
    agents.get('499').status = 'errored';
    const stream = new AgentEventStream({ agents });
    t.after(() => stream.dispose());
    eventBus.emit('agent:selected', agents.get('497'));
    const attempts = [];
    const block = event => { attempts.push(event.agentId); return false; };
    stream.emitInitialToolEvents({ shouldEmit: block });
    assert.equal(attempts.length, 48 + 3);
    assert.deepEqual(attempts.slice(-3), ['497', '498', '499']);
    attempts.length = 0;
    stream.emitInitialToolEvents({ shouldEmit: block });
    assert.deepEqual(attempts, ['497', '498', '499']);
    const results = [];
    const tools = [];
    t.after(eventBus.on('tool:result', event => results.push(event.id)));
    t.after(eventBus.on('tool:invoked', event => tools.push(event.agentId)));
    const background = agents.get('200');
    background.currentTool = 'Edit';
    background.lastResults = [{ id: 'failure', tool: 'Bash', exitCode: 1, completedAt: Date.now() }];
    stream._onUpdated(background);
    agents.get('497').currentTool = 'Edit';
    stream._onUpdated(agents.get('497'));
    assert.deepEqual(tools, ['497']);
    assert.deepEqual(results, ['failure']);
    now += 250;
    stream.emitInitialToolEvents();
    assert.ok(tools.includes('48'), 'the next window reaches beyond the first blocked walk-ins');
    assert.ok(tools.includes('498') && tools.includes('499'));
});

test('chat reconciliation emits once per pair until separation or removal', t => {
    const stream = new AgentEventStream({ agents: new Map() });
    t.after(() => stream.dispose());
    const starts = [];
    t.after(eventBus.on('chat:started', ({ aId, bId }) => starts.push([aId, bId])));
    const a = { agent: { id: 'a' } };
    const b = { agent: { id: 'b' }, chatPartner: a };
    a.chatPartner = b;
    stream.reconcileChatPairs([b, a]);
    stream.reconcileChatPairs([a, b]);
    stream.reconcileChatPairs([]);
    stream.reconcileChatPairs([b]);
    stream._onRemoved(a.agent);
    assert.equal(stream.chatPairs.size, 0);
    assert.deepEqual(starts, [['a', 'b'], ['a', 'b']]);
});

test('a saturated window skips the roster until an agent needs attention or becomes selected', t => {
    t.mock.method(performance, 'now', () => 0);
    const fleet = Array.from({ length: 200 }, (_, i) => ({ id: String(i), status: 'working', currentTool: 'Read' }));
    const agents = new Map(fleet.map(agent => [agent.id, agent]));
    const stream = new AgentEventStream({ agents });
    t.after(() => stream.dispose());
    assert.equal(stream.emitInitialToolEvents(), 48);
    const lookup = t.mock.method(stream.snapshots, 'get');
    assert.equal(stream.emitInitialToolEvents(), 0);
    assert.equal(lookup.mock.callCount(), 0);
    eventBus.emit('agent:selected', fleet[199]);
    assert.equal(stream.emitInitialToolEvents(), 1);
    fleet[198].status = 'waiting_on_user';
    stream._onUpdated(fleet[198]);
    assert.equal(stream.emitInitialToolEvents(), 1);
    for (const agent of fleet.slice(0, 60)) {
        agent.status = 'idle';
        stream._onUpdated(agent);
    }
    assert.equal(stream.emitInitialToolEvents(), 150, 'below the active threshold the remaining tools resume immediately');
});

test('09-02: commit milestones skip failed, dry-run, pending and unresolved commits and qualify identity by canonical repoRoot', async t => {
    const recorded = [];
    const monuments = new ChronicleMonuments({
        eventTarget: null,
        chronicleStore: {
            async recordCommitEvents(batch) {
                recorded.push(...batch);
                return batch.map(() => ({ recorded: true, count: 1 }));
            },
        },
    });
    t.after(() => monuments.dispose());
    await monuments._processCommitMilestones([
        { type: 'commit', project: '/repo-a', sha: 'deadbeef', success: false, timestamp: 10 },
        { type: 'commit', project: '/repo-a', sha: 'deadbeef2', dryRun: true, success: true, timestamp: 11 },
        { type: 'commit', project: '/repo-a', sha: 'deadbeef3', unresolved: true, success: true, timestamp: 12 },
        { type: 'commit', project: '/repo-a', id: 'pending-1', sha: '', success: null, exitCode: null, timestamp: 13 },
        { type: 'commit', project: '/repo-a', id: 'pending-2', status: 'pending', timestamp: 14 },
        { type: 'commit', project: '/repo-a/worktrees/wt1', repoRoot: '/repo-a', sha: 'shared-sha', success: true, timestamp: 15 },
        { type: 'commit', project: '/repo-b', repoRoot: '/repo-b', sha: 'shared-sha', success: true, timestamp: 16 },
    ], 1000);
    assert.deepEqual(
        recorded.map(({ projectId, commitId }) => ({ projectId, commitId })),
        [
            { projectId: '/repo-a', commitId: 'shared-sha' },
            { projectId: '/repo-b', commitId: 'shared-sha' },
        ],
    );
});
