// Steady-state scaling of three domain services at high agent counts: lease
// reads per roster batch, message-tool lookup, and departed biographies.

import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentBiographyService, BIOGRAPHY_CACHE_LIMIT } from '../../claudeville/src/application/AgentBiographyService.js';
import { TabWriteLease } from '../../claudeville/src/application/TabWriteLease.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { classifyTool, isAgentMessageTool } from '../../claudeville/src/domain/services/ToolIdentity.js';

function leaseFixture(ttlMs = 1000) {
    const clock = { now: 100 };
    const state = { raw: null, reads: 0, writes: 0 };
    const storage = {
        getItem() { state.reads++; return state.raw; },
        setItem(_key, value) { state.writes++; state.raw = value; },
        removeItem() { state.raw = null; },
    };
    const lease = () => new TabWriteLease({ key: 'writer', ttlMs, getStorage: () => storage, now: () => clock.now });
    const foreign = (expiresAt) => { state.raw = JSON.stringify({ token: 'other-tab', expiresAt }); };
    return { clock, state, lease, foreign };
}

test('a batch of 2,000 acquires reads storage three times, for the owner', () => {
    const { state, lease } = leaseFixture();
    const owner = lease();
    eventBus.runBatch(() => {
        const first = owner.acquire();
        for (let i = 1; i < 2000; i++) assert.deepEqual(owner.acquire(), first);
    });
    // Claim, its read-back, and the second look on first reuse.
    assert.equal(state.reads, 3);
    assert.equal(state.writes, 1);
});

test('a follower tab reads once per batch and never writes', () => {
    const { state, lease, foreign } = leaseFixture();
    const follower = lease();
    foreign(500);
    eventBus.runBatch(() => {
        for (let i = 0; i < 2000; i++) {
            assert.deepEqual(follower.acquire(), { token: 'other-tab', expiresAt: 500, acquired: false });
        }
    });
    assert.equal(state.reads, 1);
    assert.equal(state.writes, 0);
});

test('unbatched calls and every new batch read the current owner', () => {
    const { state, lease, foreign } = leaseFixture();
    const owner = lease();
    for (let i = 1; i <= 5; i++) {
        owner.acquire();
        assert.equal(state.reads, i * 2, 'unbatched: owner check plus read-back');
    }
    eventBus.runBatch(() => { owner.acquire(); owner.acquire(); owner.acquire(); });
    foreign(500);
    assert.equal(owner.acquire().acquired, false, 'no answer outlives its batch');
    eventBus.runBatch(() => assert.equal(owner.acquire().acquired, false));
    state.raw = null;
    eventBus.runBatch(() => assert.equal(owner.acquire().acquired, true, 'a denial does not outlive its batch either'));
});

test('two tabs claiming together settle on the last writer at the first reuse', () => {
    const { lease, foreign } = leaseFixture();
    const loser = lease();
    eventBus.runBatch(() => {
        assert.equal(loser.acquire().acquired, true);
        foreign(500);
        assert.equal(loser.acquire().acquired, false);
    });
});

test('a long batch still notices a takeover, an expiry, a clock step and a release', () => {
    const { clock, state, lease, foreign } = leaseFixture(40);
    const owner = lease();
    eventBus.runBatch(() => {
        owner.acquire();
        owner.acquire();
        foreign(1000);
        clock.now += 16;
        assert.equal(owner.acquire().acquired, false, 'takeover seen within 16 ms');
        state.raw = null;
        clock.now -= 5;
        assert.equal(owner.acquire().acquired, true, 'a clock that steps back forces a read');
        owner.acquire();
        const { writes } = state;
        clock.now += 40;
        assert.equal(owner.acquire().acquired, true);
        assert.equal(state.writes, writes + 1, 'an expired claim is written again');
        owner.acquire();
        assert.equal(owner.release(), true);
        foreign(1000);
        assert.equal(owner.acquire().acquired, false, 'release drops the answer');
        // Takeover observed by holds() drops the cached batch claim without waiting 16 ms.
        clock.now += 16;
        state.raw = null;
        assert.equal(owner.acquire().acquired, true);
        assert.equal(owner.acquire().acquired, true);
        foreign(1000);
        assert.equal(owner.holds(), false);
        assert.equal(owner.acquire().acquired, false, 'holds() invalidates a taken-over batch claim');
    });
});

test('blocked storage keeps each lease on its fail-open policy inside a batch', () => {
    const getStorage = () => { throw new Error('Storage blocked'); };
    eventBus.runBatch(() => {
        for (const failOpen of [true, false]) {
            const lease = new TabWriteLease({ key: 'writer', ttlMs: 10, getStorage, failOpen });
            for (let i = 0; i < 3; i++) assert.equal(lease.acquire().acquired, failOpen);
        }
    });
});

test('isAgentMessageTool matches the full classifier for every tool and input', () => {
    const viaClassifier = (tool, input) => Boolean(tool)
        && ['message-agent', 'send-agent-input'].includes(classifyTool(tool, input)?.reason);
    const tools = [
        'SendMessage', 'send_message', 'post_message', 'send_input', 'functions.send_input',
        'functions.send_message', 'sendmessage', 'SEND_INPUT', ' SendMessage', 'mcp__team__send_message',
        'mcp__x__send_input', 'spawn_agent', 'wait_agent', 'wait', 'close_agent', 'resume_agent', 'list_agents',
        'swarm', 'read_board', 'Task', 'task', 'Agent', 'TeamCreate', 'Bash', 'bash', 'exec_command', 'Read', 'read',
        'Edit', 'WebFetch', 'REPL', 'Poll', 'Monitor', 'ask', 'AskUserQuestion', 'mcp__playwright__click',
        'mcp__docs__read', 'unknown_tool', 'multi_tool_use', 'multi_tool_use.parallel', ['SendMessage'], 0, '', null, undefined,
    ];
    const call = (name, parameters = {}) => ({ recipient_name: name, parameters });
    const inputs = [
        undefined, null, '', 'x', 'send_message', 'git push && send_input', '{"to":"lead"}', { to: 'lead' },
        { tool_uses: [call('send_message')] },
        { tool_uses: [call('functions.send_input'), call('Read', { path: 'a.js' })] },
        { tool_uses: [call('spawn_agent'), call('send_message')] },
        { tool_uses: [call('Bash', { command: 'git push' }), call('SendMessage')] },
        JSON.stringify({ tool_uses: [call('SendMessage')] }),
        'recipient_name: "send_message"',
    ];
    let wrapped = 0;
    for (const tool of tools) {
        for (const input of inputs) {
            const expected = viaClassifier(tool, input);
            assert.equal(isAgentMessageTool(tool, input), expected, `${String(tool)} ${JSON.stringify(input)}`);
            if (expected && String(tool).startsWith('multi_tool_use')) wrapped++;
        }
    }
    assert.ok(wrapped > 0, 'a wrapped message counts too');
});

function biographyStore() {
    const rows = new Map();
    return {
        rows,
        async getBiography(key) { return rows.get(key) || null; },
        async putBiographies(records) {
            for (const record of records) rows.set(record.identityKey, structuredClone(record));
        },
        async getFounding() { return { identityKey: 'founder', name: 'Founder', foundedAt: 1 }; },
    };
}

const resident = (id, extra = {}) => ({
    id, name: id, agentName: id, provider: 'claude', agentType: 'main', projectPath: '/work/demo',
    status: 'working', tokens: { input: 0, output: 0 }, gitEvents: [], ...extra,
});

function startService(t, store = biographyStore()) {
    const service = new AgentBiographyService({ store }).start();
    t.after(() => service.stop());
    const settle = async () => {
        await service._drainMutations();
        await service.flush();
    };
    return { service, store, settle };
}

test('departed residents leave the biography cache after their last write', async t => {
    const { service, store, settle } = startService(t);
    const stays = resident('stays');
    eventBus.emit('agent:added', stays);
    for (let i = 0; i < 40; i++) {
        const visitor = resident(`visitor-${i}`);
        eventBus.emit('agent:added', visitor);
        eventBus.emit('agent:updated', { ...visitor, tokens: { input: 7, output: 0 } });
        eventBus.emit('agent:removed', visitor);
    }
    await settle();
    assert.deepEqual([...service._biographies.keys()], [service.identityKeyFor(stays)]);
    assert.equal(service._departed.size, 0);
    assert.equal(service._sessions.size, 1);
    for (let i = 0; i < 40; i++) {
        const row = store.rows.get(service.identityKeyFor(resident(`visitor-${i}`)));
        assert.equal(row.lifetimeTokens, 7);
        assert.equal(row.sessionsCompleted, 1);
    }

    const back = resident('visitor-3');
    eventBus.emit('agent:added', back);
    eventBus.emit('agent:updated', { ...back, tokens: { input: 5, output: 0 } });
    await settle();
    assert.equal(store.rows.get(service.identityKeyFor(back)).lifetimeTokens, 12, 'a return resumes the durable row');
    assert.equal(service._biographies.size, 2);
});

test('a biography shared with a live session, or not yet saved, is kept', async t => {
    t.mock.method(console, 'warn', () => {});
    const { service, store, settle } = startService(t);
    const one = resident('one', { agentName: null });
    const two = resident('two', { agentName: null });
    const key = service.identityKeyFor(one);
    assert.equal(service.identityKeyFor(two), key);
    eventBus.emit('agent:added', one);
    eventBus.emit('agent:added', two);
    eventBus.emit('agent:removed', one);
    await settle();
    assert.ok(service._biographies.has(key), 'the other main still lives here');

    const save = store.putBiographies;
    store.putBiographies = async () => { throw new Error('quota'); };
    eventBus.emit('agent:removed', two);
    await settle();
    assert.ok(service._biographies.has(key), 'an unsaved biography waits for a good write');
    store.putBiographies = save;
    await service.flush();
    assert.ok(!service._biographies.has(key));
    assert.equal(store.rows.get(key).sessionsCompleted, 2);
});

test('late subagent evidence is slim, bounded, and used once', async t => {
    const { service, store, settle } = startService(t);
    eventBus.emit('agent:added', resident('lead'));
    const child = (i) => resident(`child-${i}`, {
        agentType: 'sub-agent', parentSessionId: 'lead', status: 'completed',
        gitEvents: [{ id: `push-${i}`, type: 'push', ts: 1000 + i }],
    });
    const total = BIOGRAPHY_CACHE_LIMIT + 50;
    for (let i = 0; i < total; i++) {
        eventBus.emit('agent:added', child(i));
        eventBus.emit('agent:removed', child(i));
    }
    assert.equal(service._removedSessions.size, BIOGRAPHY_CACHE_LIMIT);
    assert.ok([...service._removedSessions.values()].every(entry => !('countedPushKeys' in entry)));
    await settle();
    assert.equal(service._biographies.size, 1, 'only the lead stays cached');

    const last = child(total - 1);
    for (let i = 0; i < 2; i++) eventBus.emit('subagent:completed', { parentId: 'lead', childId: last.id });
    assert.ok(!service._removedSessions.has(last.id));
    await settle();
    assert.equal(store.rows.get(service.identityKeyFor(last)).sessionsCompleted, 1);
    assert.equal(service._biographies.size, 1, 'the late return is swept again');
});

test('a departing resident earning a milestone evicts immediately after its mutation finishes', async t => {
    const { service } = startService(t);
    const visitor = resident('milestone-depart', {
        gitEvents: [{ id: 'p1', type: 'push', ts: 1000, success: true }],
    });
    eventBus.emit('agent:added', visitor);
    eventBus.emit('agent:removed', visitor);
    await service._drainMutations();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service._biographies.size, 0);
    assert.equal(service._departed.size, 0);
});
