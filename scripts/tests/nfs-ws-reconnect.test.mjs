import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionWatcher } from '../../claudeville/src/application/SessionWatcher.js';
import { WS_RECONNECT_INTERVAL } from '../../claudeville/src/config/constants.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { WebSocketClient } from '../../claudeville/src/infrastructure/WebSocketClient.js';

function clock(t) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 10_000 });
    t.mock.method(performance, 'now', () => Date.now());
    return ms => t.mock.timers.tick(ms);
}

function socketHarness(t) {
    const tick = clock(t);
    t.mock.method(Math, 'random', () => 0);
    const { window, WebSocket } = globalThis;
    globalThis.window = { location: { protocol: 'http:', host: 'localhost:4000' } };
    globalThis.WebSocket = class {
        static CONNECTING = 0;
        static OPEN = 1;
        readyState = 0;
        open() { this.readyState = 1; this.onopen(); }
        send() {}
        message(data) { this.onmessage({ data: JSON.stringify(data) }); }
        close() { this.readyState = 3; this.onclose?.(); }
    };
    const client = new WebSocketClient();
    t.after(() => {
        client.disconnect();
        if (window === undefined) delete globalThis.window;
        else globalThis.window = window;
        globalThis.WebSocket = WebSocket;
    });
    client.connect();
    return { client, tick };
}

const init = { type: 'init', sessions: [], seq: 1 };

test('open and init loops retain capped backoff until a quiet socket stays healthy for five seconds', t => {
    const { client, tick } = socketHarness(t);
    for (let attempt = 1; attempt <= 5; attempt++) {
        client.ws.open();
        if (attempt > 1) client.ws.message(init);
        tick(100);
        client.ws.close();
        const delay = Math.min(WS_RECONNECT_INTERVAL * 2 ** (attempt - 1), 15_000);
        assert.equal(client.state.attempts, attempt);
        assert.equal(client.state.nextRetryAt - Date.now(), delay);
        tick(delay - 1);
        assert.equal(client.ws, null);
        tick(1);
    }
    client.ws.open();
    client.ws.message(init);
    client.ws.message({ type: 'pong' });
    assert.equal(client.state.state, 'live');
    assert.equal(client.state.attempts, 0);
    tick(4_999);
    assert.equal(client.reconnectAttempts, 5);
    tick(1);
    client.ws.close();
    assert.equal(client.state.attempts, 1);
});

test('a healthy full update or accepted delta after init clears backoff early', t => {
    const { client, tick } = socketHarness(t);
    client.ws.close();
    for (const update of [
        { type: 'update', sessions: [], seq: 2 },
        { type: 'update-delta', deltaVersion: 2, baseSeq: 1, seq: 2, patch: [] },
    ]) {
        tick(WS_RECONNECT_INTERVAL);
        client.ws.open();
        client.ws.message(init);
        client.ws.message(init);
        assert.equal(client.reconnectAttempts, 1);
        client.ws.message(update);
        client.ws.close();
        assert.equal(client.state.attempts, 1);
    }
});

test('a failed delta cannot prove stability, but a later resync can recover', t => {
    const { client, tick } = socketHarness(t);
    client.ws.close();
    tick(WS_RECONNECT_INTERVAL);
    client.ws.open();
    client.ws.message(init);
    client.ws.message({ type: 'update-delta', deltaVersion: 2, baseSeq: 0, seq: 2, patch: [] });
    tick(5_000);
    assert.equal(client.reconnectAttempts, 1);
    client.ws.message({ type: 'update', sessions: [], seq: 3 });
    assert.equal(client.reconnectAttempts, 0);
});

test('an approval delta applies the whole queued roster without changing synchronous bus delivery', t => {
    const { client, tick } = socketHarness(t);
    client.ws.open();
    const applied = [];
    const received = [];
    const watcher = new SessionWatcher({ handleWebSocketMessage: data => applied.push(data) }, client, {});
    watcher.start();
    t.after(() => watcher.stop());
    t.after(eventBus.on('ws:update', data => received.push(data.seq)));
    client.ws.message({ ...init, sessions: [{ sessionId: 'a' }, { sessionId: 'b' }] });
    const delta = (seq, path, value) => client.ws.message({
        type: 'update-delta', deltaVersion: 2, baseSeq: seq - 1, seq,
        patch: [{ op: 'add', path: '/sessionsById/' + path, value }],
    });
    delta(2, 'a/lastActivity', 1);
    delta(3, 'a/lastActivity', 2);
    delta(4, 'b/waitReason', 'approval');
    assert.deepEqual(received, [2, 3, 4]);
    assert.deepEqual(applied.map(data => data.seq), [1, 2, 4]);
    assert.equal(applied.at(-1).sessions[0].lastActivity, 2);
    assert.deepEqual(applied.at(-1).changes.sessionIds, ['a', 'b']);
    tick(20);
    assert.equal(applied.length, 3);
});

function watch(t, dataSource = {}) {
    const tick = clock(t);
    const deliveries = [];
    const watcher = new SessionWatcher(
        { handleWebSocketMessage: data => deliveries.push(data) },
        { isConnected: true, connect() {}, disconnect() {} },
        dataSource,
    );
    watcher.start();
    t.after(() => watcher.stop());
    return { deliveries, tick, watcher };
}

const update = (sessions, ...sessionIds) => ({
    type: 'update', sessions, changes: { sessionIds, order: false, shared: false },
});

test('500-session delta bursts deliver once per tick, preserving dirty IDs and shared invalidation', t => {
    const { deliveries, tick } = watch(t);
    const rows = Array.from({ length: 500 }, (_, i) => ({ sessionId: String(i), status: 'working' }));
    rows[499].waitReason = 'approval';
    eventBus.emit('ws:init', { type: 'init', sessions: rows });
    eventBus.emit('ws:update', update(rows));
    assert.equal(deliveries.length, 2, 'init and leading update are synchronous');
    let sessions = rows;
    for (let i = 0; i < 100; i++) {
        sessions = sessions.slice();
        sessions[i] = { ...sessions[i], lastActivity: i };
        const frame = update(sessions, String(i));
        frame.changes.order = i === 2;
        eventBus.emit('ws:update', frame);
    }
    assert.equal(deliveries.length, 2);
    tick(16);
    assert.equal(deliveries.length, 3);
    assert.equal(deliveries.at(-1).sessions, sessions);
    assert.deepEqual(deliveries.at(-1).changes.sessionIds, rows.slice(0, 100).map(row => row.sessionId));
    assert.equal(deliveries.at(-1).changes.order, true);

    eventBus.emit('ws:update', { type: 'update', sessions });
    eventBus.emit('ws:update', update(sessions, '2'));
    tick(16);
    assert.equal(deliveries.length, 4);
    assert.ok(!deliveries.at(-1).changes || deliveries.at(-1).changes.shared);
});

test('prompts, errors, recoveries and membership changes overtake queued updates immediately', t => {
    const { deliveries, tick } = watch(t);
    const a = { sessionId: 'a', status: 'working' };
    const b = { sessionId: 'b', status: 'working' };
    eventBus.emit('ws:update', update([a, b]));
    for (const alert of [
        { status: 'waiting_on_user' },
        { waitReason: 'permission' },
        { waitReason: 'approval', turnState: 'tool_pending' },
        { openQuestion: { since: 10 } },
        { status: 'errored' },
        { apiError: { status: 500 }, turnState: 'awaiting_input' },
        { sessionEndedAt: 10 },
    ]) {
        const count = deliveries.length;
        const changed = { ...a, lastActivity: count };
        eventBus.emit('ws:update', update([changed, b], 'a'));
        assert.equal(deliveries.length, count);
        const urgent = update([changed, { ...b, ...alert }], 'b');
        eventBus.emit('ws:update', urgent);
        assert.equal(deliveries.length, count + 1);
        assert.equal(deliveries.at(-1).sessions, urgent.sessions);
        assert.deepEqual(deliveries.at(-1).changes.sessionIds, ['a', 'b']);
        assert.deepEqual(urgent.changes.sessionIds, ['b'], 'other listeners see the original payload');
        eventBus.emit('ws:update', update([a, b], 'a', 'b'));
        assert.equal(deliveries.length, count + 2, 'clearing an alert is synchronous too');
    }
    const c = { sessionId: 'c' };
    for (const sessions of [[a, c], [a], [a, b]]) {
        eventBus.emit('ws:update', { sessions });
        assert.equal(deliveries.at(-1).sessions, sessions);
    }
    tick(50);
    assert.equal(deliveries.at(-1).sessions[1], b);
});

test('init, disconnect, reconnect and stop invalidate queued rosters and bound fallback polls', async t => {
    const requests = [];
    const fetch = ({ signal }) => {
        requests.push(signal);
        return new Promise(() => {});
    };
    const { watcher, deliveries, tick } = watch(t, { getSessions: fetch, getUsage: fetch });
    const burst = () => {
        eventBus.emit('ws:update', { sessions: [{ sessionId: 'a' }] });
        eventBus.emit('ws:update', { sessions: [{ sessionId: 'a', lastActivity: 10 }] });
    };
    burst();
    eventBus.emit('ws:init', init);
    tick(20);
    assert.deepEqual(deliveries.map(data => data.sessions.length), [1, 0]);
    burst();
    eventBus.emit('ws:disconnected');
    eventBus.emit('ws:disconnected');
    await Promise.resolve();
    tick(2_000);
    await Promise.resolve();
    assert.equal(deliveries.length, 3);
    assert.equal(requests.length, 2, 'one outstanding request per endpoint');
    eventBus.emit('ws:connected');
    assert.ok(requests.every(signal => signal.aborted));
    assert.equal(watcher.pollTimer, null);
    burst();
    watcher.stop();
    tick(10_000);
    assert.equal(deliveries.length, 4);
});
