// Session residency: which sessions survive leaving the active window.
//
// The bug this prevents is subtle and total — if residency retains too much,
// the village fills with ghosts; if it retains too little, the sessions that
// most need a person vanish while they wait.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SessionResidency } = require('../../claudeville/services/sessionResidency.js');

const T = 1_700_000_000_000;
const session = (sessionId, turnState, extra = {}) => ({ sessionId, turnState, ...extra });
const ids = (list) => list.map((s) => s.sessionId).sort().join(',');

test('only sessions quiet for a reason survive the active window', () => {
    const residency = new SessionResidency({ ttlMs: 60_000 });
    residency.merge([
        session('done-lead', 'awaiting_input', { agentType: 'main', awaitingSince: T - 1 }),
        session('done-child', 'awaiting_input', { agentType: 'sub-agent', parentSessionId: 'done-lead' }),
        session('done-headless', 'awaiting_input', { headless: true }),
        session('blocked', 'tool_pending', { pendingTool: 'Edit', pendingSince: T - 60_000 }),
        session('asking', 'working', { openQuestion: { since: T, count: 1 } }),
        session('thinking', 'working', { turnStartedAt: T - 1 }),
        session('busy', 'working'),
    ], T);

    const after = residency.merge([], T + 1000);
    assert.equal(ids(after), 'asking,blocked,done-lead,thinking');
    const uncertain = after.filter((s) => s.sessionId !== 'done-lead');
    assert.ok(uncertain.every((s) => s.resident === true && s.signalStale === true));
    const lead = after.find((s) => s.sessionId === 'done-lead');
    assert.equal(lead.awaitingSince, T - 1);
    assert.equal(lead.signalStale, undefined, 'silence does not make a closed turn uncertain');
});

test('a silent open turn is held for a long think, not for the full residency', () => {
    const residency = new SessionResidency();
    residency.merge([session('thinking', 'working', { turnStartedAt: T - 1 })], T);
    assert.equal(residency.merge([], T + 5 * 60_000).length, 1);
    assert.equal(residency.merge([], T + 5 * 60_000 + 1).length, 0);
});

test('a finished lead waits while its thread is open and leaves when it is settled', () => {
    let thread = { isSubagent: false, settledAt: null };
    const residency = new SessionResidency({ threadState: () => thread });
    const lead = session('lead', 'awaiting_input', { turnStartedAt: T - 60_000, awaitingSince: T });
    residency.merge([lead], T);
    assert.equal(residency.merge([], T + 3 * 60 * 60_000).length, 1, 'an open thread outlasts the default TTL');

    thread = { isSubagent: false, settledAt: T - 120_000 };
    assert.equal(residency.merge([], T + 3 * 60 * 60_000).length, 1, 'a settle from before this turn is history');
    thread = { isSubagent: false, settledAt: T + 5_000 };
    assert.equal(residency.merge([], T + 3 * 60 * 60_000).length, 0);

    // Still inside the active window: listed, but no longer the operator's move.
    const [live] = residency.merge([lead], T + 6_000);
    assert.equal(live.settledAt, T + 5_000);
    assert.equal(residency.size, 0);
});

test('a finished delegate thread without a parent link has nobody attached', () => {
    const residency = new SessionResidency({ threadState: () => ({ isSubagent: true, settledAt: null }) });
    const [live] = residency.merge([session('delegate', 'awaiting_input')], T);
    assert.equal(live.headless, true);
    assert.deepEqual(residency.merge([], T + 1000), []);
});

test('without orchestrator evidence a finished lead waits for the default TTL', () => {
    const residency = new SessionResidency({ ttlMs: 60_000 });
    residency.merge([session('lead', 'awaiting_input', { awaitingSince: T })], T);
    assert.equal(residency.merge([], T + 60_000).length, 1);
    assert.equal(residency.merge([], T + 60_001).length, 0);
});

test('providers with no turn state are not retained', () => {
    // Silence from a provider we cannot read says nothing, so inventing a
    // reason to keep it on screen would be a guess dressed as information.
    const residency = new SessionResidency({ ttlMs: 60_000 });
    residency.merge([session('mystery', 'unknown')], T);
    assert.deepEqual(residency.merge([], T + 1000), []);
});

test('a slow resident never acquires an invented approval', () => {
    const residency = new SessionResidency({ ttlMs: 10 * 60_000 });
    residency.merge([
        session('blocked', 'tool_pending', { pendingTool: 'Edit', pendingSince: T }),
    ], T);

    const [early] = residency.merge([], T + 1000);
    assert.equal(early.waitReason, null);

    const [late] = residency.merge([], T + 30_000);
    assert.equal(late.waitReason, null);
    assert.equal(late.awaitingSince, null);
    assert.equal(late.freshness.state, 'stale');
});

test('residents expire at the TTL', () => {
    const residency = new SessionResidency({ ttlMs: 5_000 });
    residency.merge([session('blocked', 'tool_pending', { pendingTool: 'Bash', pendingSince: T })], T);
    assert.equal(residency.merge([], T + 4_000).length, 1);
    assert.equal(residency.merge([], T + 6_000).length, 0);
    assert.equal(residency.getDiagnostics().expired, 1);
});

test('a live session shadows its resident copy rather than duplicating it', () => {
    const residency = new SessionResidency({ ttlMs: 60_000 });
    residency.merge([session('blocked', 'tool_pending', { pendingTool: 'Bash', pendingSince: T })], T);
    residency.merge([], T + 1000);
    const resumed = residency.merge([session('blocked', 'working')], T + 2000);
    assert.equal(resumed.length, 1);
    assert.equal(resumed[0].resident, undefined);
    assert.equal(residency.getDiagnostics().resumed, 1);
    // Resuming into `working` also drops it from residency.
    assert.equal(residency.size, 0);
});

test('the cap evicts the stalest residents first', () => {
    const residency = new SessionResidency({ ttlMs: 10 * 60_000, maxResidents: 2 });
    residency.merge([session('a', 'tool_pending', { pendingTool: 'Bash' })], T);
    residency.merge([session('b', 'tool_pending', { pendingTool: 'Bash' })], T + 1000);
    residency.merge([session('c', 'tool_pending', { pendingTool: 'Bash' })], T + 2000);
    const held = residency.merge([], T + 3000);
    assert.equal(ids(held), 'b,c');
    assert.equal(residency.getDiagnostics().capEvictions, 1);
});

test('merge never drops or reorders the live list', () => {
    const residency = new SessionResidency({ ttlMs: 60_000 });
    residency.merge([session('blocked', 'tool_pending', { pendingTool: 'Bash' })], T);
    const live = [session('one', 'working'), session('two', 'working')];
    const merged = residency.merge(live, T + 1000);
    assert.deepEqual(merged.slice(0, 2).map((s) => s.sessionId), ['one', 'two']);
    assert.equal(merged[2].sessionId, 'blocked');
});

test('residency cannot extend a failed provider observation or an expired hook approval', () => {
    const residency = new SessionResidency();
    residency.merge([session('failed', 'tool_pending', { freshness: { state: 'stale', observedAt: T } })], T);
    assert.equal(residency.merge([], T + 1000).length, 0);
    residency.merge([session('hook', 'tool_pending', { signalSource: 'hook', signalObservedAt: T, waitReason: 'approval' })], T);
    assert.equal(residency.merge([], T + 30 * 60_000).length, 0);
});

test('residency excludes push-only synthetic zai-hbt-* and deepseek-hbt-* while retaining disk deepseek-dsth_*', () => {
    const residency = new SessionResidency({ ttlMs: 60_000 });
    residency.merge([
        session('zai-hbt-th-1', 'tool_pending', { pendingTool: 'Bash', pendingSince: T }),
        session('deepseek-hbt-th-1', 'tool_pending', { pendingTool: 'Bash', pendingSince: T }),
        session('deepseek-dsth_mvt0aaaa_0000000a', 'tool_pending', { pendingTool: 'Bash', pendingSince: T }),
    ], T);
    assert.equal(residency.size, 1);
    const retained = residency.merge([], T + 1000);
    assert.equal(ids(retained), 'deepseek-dsth_mvt0aaaa_0000000a');
});

test('a handoff retires the old backup even when it was absent or listed after its successor', () => {
    for (const stillLive of [false, true]) {
        const residency = new SessionResidency();
        const old = session('old', 'tool_pending', { waitReason: 'approval' });
        residency.merge([old], T);
        const next = session('new', 'awaiting_input', { supersedes: 'old' });
        const live = residency.merge(stillLive ? [next, old] : [next], T + 1);
        if (!stillLive) assert.equal(ids(live), 'new');
        assert.equal(ids(residency.merge([], T + 2)), 'new');
    }
});

test('retained subagent questions and plans remain parent-facing unless explicitly escalated', () => {
    const residency = new SessionResidency();
    residency.merge([
        session('child', 'tool_pending', { parentSessionId: 'lead', pendingTool: 'AskUserQuestion' }),
        session('plan', 'tool_pending', { headless: true, pendingTool: 'ExitPlanMode' }),
        session('escalated', 'tool_pending', { parentSessionId: 'lead', pendingTool: 'AskUserQuestion', waitAudience: 'operator' }),
    ], T);
    assert.deepEqual(residency.merge([], T + 1).map(s => s.waitReason), [null, null, 'question']);
});

test('an old explicit question outlives newer finished leads at the resident cap', () => {
    const residency = new SessionResidency();
    residency.merge([session('ask', 'tool_pending', { pendingTool: 'request_user_input', pendingSince: T })], T);
    residency.merge(Array.from({ length: 24 }, (_, i) => session('done-' + i, 'awaiting_input')), T + 1);
    const held = residency.merge([], T + 2);
    assert.equal(held.length, 24);
    assert.equal(held.find(s => s.sessionId === 'ask')?.waitReason, 'question');
});

test('hook approvals and resolutions fold over absent rows without resurrecting old waits', t => {
    const { hookOverlay, HOOK_EXPIRY_MS } = require('../../claudeville/adapters/hooks.js');
    const { foldSessionOverlays } = require('../../claudeville/adapters/index.js');
    let now = T;
    t.mock.method(Date, 'now', () => now);
    const residency = new SessionResidency();
    const lead = session('claude-retained', 'tool_pending', {
        provider: 'claude', pendingTool: 'Bash', pendingSince: T, turnStartedAt: T - 10,
    });
    residency.merge([lead], now);
    const read = () => foldSessionOverlays(residency.merge([], now), now)[0];
    const send = kind => {
        now += 10;
        hookOverlay.ingest({ provider: 'claude', sessionId: 'retained', tool: 'Bash', kind });
        return read();
    };
    assert.equal(send('PermissionRequest').waitReason, 'approval');
    assert.equal(send('PostToolUse').turnState, 'working');
    now += HOOK_EXPIRY_MS;
    assert.equal(read().waitReason, null);
    assert.equal(send('Stop').turnState, 'awaiting_input');
    now += HOOK_EXPIRY_MS;
    assert.equal(read().turnState, 'awaiting_input');
    assert.equal(send('SessionEnd').sessionEndedAt, now);
    assert.equal(read(), undefined);
    assert.equal(residency.size, 0);
});
