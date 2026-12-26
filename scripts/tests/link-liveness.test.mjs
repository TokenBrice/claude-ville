// The WebSocket client's own link truth: the resync watchdog (VB-8), the
// server identity handshake (EN-4) and link liveness (EN-2). Fake timers and a
// fake socket drive it; nothing here opens a network connection.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createUsagePublisher, eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { NotificationService } from '../../claudeville/src/application/NotificationService.js';
import { SessionWatcher } from '../../claudeville/src/application/SessionWatcher.js';

class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    static instances = [];

    constructor(url) {
        this.url = url;
        this.readyState = FakeWebSocket.CONNECTING;
        this.sent = [];
        this.closed = false;
        FakeWebSocket.instances.push(this);
    }

    open() {
        this.readyState = FakeWebSocket.OPEN;
        this.onopen?.();
    }

    message(data) {
        this.onmessage?.({ data: JSON.stringify(data) });
    }

    send(data) {
        this.sent.push(JSON.parse(data));
    }

    closeFromServer() {
        this.close();
        this.onclose?.();
    }

    close() {
        this.closed = true;
        this.readyState = FakeWebSocket.CLOSED;
    }
}

async function harness(t, options) {
    const saved = {
        window: globalThis.window,
        WebSocket: globalThis.WebSocket,
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
        setInterval: globalThis.setInterval,
        clearInterval: globalThis.clearInterval,
        dateNow: Date.now,
        random: Math.random,
        warn: console.warn,
        log: console.log,
    };
    let now = 1_800_000_000_000;
    const timers = [];
    const schedule = (callback, delay, repeat) => {
        const timer = { callback, delay, repeat, at: now + delay, cleared: false };
        timers.push(timer);
        return timer;
    };
    globalThis.window = { location: { protocol: 'http:', host: 'localhost:4000' } };
    globalThis.WebSocket = FakeWebSocket;
    globalThis.setTimeout = (callback, delay) => schedule(callback, delay, false);
    globalThis.setInterval = (callback, delay) => schedule(callback, delay, true);
    globalThis.clearTimeout = timer => { if (timer) timer.cleared = true; };
    globalThis.clearInterval = timer => { if (timer) timer.cleared = true; };
    Date.now = () => now;
    Math.random = () => 0;
    console.warn = () => {};
    console.log = () => {};
    FakeWebSocket.instances = [];

    const events = { state: [], serverChanged: [] };
    const unsubscribe = [
        eventBus.on('ws:state', payload => events.state.push(payload)),
        eventBus.on('ws:server-changed', payload => events.serverChanged.push(payload)),
    ];
    const { WebSocketClient } = await import(
        `../../claudeville/src/infrastructure/WebSocketClient.js?liveness=${Math.random()}-${timers.length}-${Date.now()}`
    );
    const client = new WebSocketClient(options);
    t.after(() => {
        client.disconnect();
        for (const off of unsubscribe) off();
        globalThis.window = saved.window;
        globalThis.WebSocket = saved.WebSocket;
        globalThis.setTimeout = saved.setTimeout;
        globalThis.clearTimeout = saved.clearTimeout;
        globalThis.setInterval = saved.setInterval;
        globalThis.clearInterval = saved.clearInterval;
        Date.now = saved.dateNow;
        Math.random = saved.random;
        console.warn = saved.warn;
        console.log = saved.log;
    });

    // Advance the fake clock, firing due timers in order (intervals re-arm).
    const advance = (ms) => {
        const until = now + ms;
        for (;;) {
            const due = timers
                .filter(timer => !timer.cleared && timer.at <= until)
                .sort((left, right) => left.at - right.at)[0];
            if (!due) break;
            now = due.at;
            if (due.repeat) due.at += due.delay;
            else due.cleared = true;
            due.callback();
        }
        now = until;
    };
    const connect = () => {
        client.connect();
        const socket = FakeWebSocket.instances.at(-1);
        socket.open();
        return socket;
    };
    const pending = (delay) => timers.filter(timer => !timer.cleared && timer.delay === delay);
    return { client, events, advance, connect, pending, timers, get now() { return now; } };
}

const identity = (version, bootId) => ({ version, bootId });

test('six failed reconnect attempts leave one disconnect toast until the next connection', async (t) => {
    const { client, connect } = await harness(t);
    const toasts = [];
    const notifications = new NotificationService({ show: (...args) => toasts.push(args) });
    t.after(() => notifications.destroy());

    client.connect();
    FakeWebSocket.instances.at(-1).closeFromServer();
    assert.deepEqual(toasts, [], 'an initial failure is not a disconnect');
    const first = connect();
    first.closeFromServer();
    for (let attempt = 0; attempt < 6; attempt++) {
        client.reconnectTimer.callback();
        FakeWebSocket.instances.at(-1).closeFromServer();
    }
    assert.deepEqual(toasts, [['Server disconnected, retrying...', 'error']]);

    const second = connect();
    second.closeFromServer();
    assert.equal(toasts.filter(([, kind]) => kind === 'success').length, 1);
    assert.deepEqual(toasts.filter(([, kind]) => kind === 'error'), [
        ['Server disconnected, retrying...', 'error'],
        ['Server disconnected, retrying...', 'error'],
    ]);
});

test('boot, WS init and updates, and fallback polls share one usage signature', async (t) => {
    const publishUsage = createUsagePublisher();
    const { client, connect } = await harness(t, { publishUsage });
    const usageUpdates = [];
    t.after(eventBus.on('usage:updated', usage => usageUpdates.push(usage)));
    const high = { quota: { fiveHour: 0.90, sevenDay: 0.30 }, quotaAvailable: true };
    const reordered = { quotaAvailable: true, quota: { sevenDay: 0.30, fiveHour: 0.90 } };
    let polledUsage = reordered;
    const watcher = new SessionWatcher({ handleWebSocketMessage() {} }, client, {
        getSessions: async () => [],
        getUsage: async () => polledUsage,
    }, { publishUsage });
    watcher.running = true;
    t.after(() => watcher.stop());

    publishUsage(high);
    const socket = connect();
    socket.message({ type: 'init', seq: 1, sessions: [], usage: reordered });
    socket.message({ type: 'update', seq: 2, sessions: [], usage: high });
    socket.message({ type: 'update-delta', deltaVersion: 2, baseSeq: 2, seq: 3, patch: [] });
    await watcher._poll();
    assert.deepEqual(usageUpdates, [high]);

    polledUsage = { quota: { fiveHour: 0.84, sevenDay: 0.30 }, quotaAvailable: true };
    socket.message({
        type: 'update-delta', deltaVersion: 2, baseSeq: 3, seq: 4,
        patch: [{ op: 'replace', path: '/usage/quota/fiveHour', value: 0.84 }],
    });
    await watcher._poll();
    assert.deepEqual(usageUpdates, [high, polledUsage]);

    socket.message({ type: 'update', seq: 5, sessions: [], usage: null });
    socket.message({ type: 'update', seq: 6, sessions: [], usage: null });
    assert.deepEqual(usageUpdates, [high, polledUsage, null]);
});

test('each accepted snapshot publishes one link update and a pong still clears silence', async (t) => {
    const { client, events, advance, connect } = await harness(t);
    const socket = connect();
    events.state.length = 0;
    socket.message({ type: 'init', seq: 1, sessions: [] });
    assert.equal(events.state.length, 1);
    assert.equal(client.state.lastMessageAt, client.state.lastSnapshotAt);

    advance(1);
    socket.message({ type: 'update', seq: 2, sessions: [] });
    assert.equal(events.state.length, 2);
    advance(1);
    socket.message({ type: 'update-delta', deltaVersion: 2, baseSeq: 2, seq: 3, patch: [] });
    assert.equal(events.state.length, 3);

    advance(30_000);
    assert.equal(client.state.stale, true);
    assert.equal(client.state.lastErrorCode, 'link-silent');
    events.state.length = 0;
    socket.message({ type: 'pong' });
    socket.message({ type: 'pong' });
    assert.equal(events.state.length, 1, 'same-time heartbeats have identical link state');
    assert.equal(client.state.stale, false);
    assert.equal(client.state.lastErrorCode, null);
    assert.equal(client.state.lastMessageAt, Date.now());
});

test('EN-4: the first server identity is remembered silently; a new one is announced once', async (t) => {
    const { events, connect } = await harness(t);
    const socket = connect();
    socket.message({ type: 'init', seq: 1, sessions: [], teams: [], server: identity('0.58.0', 'aaaa') });
    socket.message({ type: 'update', seq: 2, sessions: [], teams: [], server: identity('0.58.0', 'aaaa') });
    assert.deepEqual(events.serverChanged, []);

    // A restart with the same version (a dev restart): announced, versionChanged false.
    socket.message({ type: 'init', seq: 1, sessions: [], teams: [], server: identity('0.58.0', 'bbbb') });
    socket.message({ type: 'update', seq: 2, sessions: [], teams: [], server: identity('0.58.0', 'bbbb') });
    assert.equal(events.serverChanged.length, 1);
    assert.deepEqual(events.serverChanged[0], {
        from: identity('0.58.0', 'aaaa'),
        to: identity('0.58.0', 'bbbb'),
        versionChanged: false,
    });

    // An upgrade: compared with the code this page runs, not the last restart.
    socket.message({ type: 'init', seq: 1, sessions: [], teams: [], server: identity('0.60.0', 'cccc') });
    assert.equal(events.serverChanged.length, 2);
    assert.deepEqual(events.serverChanged[1].from, identity('0.58.0', 'aaaa'));
    assert.equal(events.serverChanged[1].versionChanged, true);

    // Frames from an older server carry no identity and are never a mismatch.
    socket.message({ type: 'update', seq: 3, sessions: [], teams: [] });
    socket.message({ type: 'update', seq: 4, sessions: [], teams: [], server: {} });
    assert.equal(events.serverChanged.length, 2);
});

test('VB-8: an unanswered resync is re-sent once, then the socket is dropped for a reconnect', async (t) => {
    const { client, advance, connect, pending } = await harness(t);
    const socket = connect();
    socket.message({ type: 'init', seq: 7, sessions: [], teams: [] });
    socket.message({ type: 'update-delta', deltaVersion: 2, baseSeq: 6, seq: 8, patch: [] });
    const resyncs = () => socket.sent.filter(message => message.type === 'resync').length;
    assert.equal(resyncs(), 1);
    assert.equal(pending(10_000).length, 1, 'a resync arms its reply watchdog');

    // Deltas keep failing while the request is outstanding; they never pile up requests.
    socket.message({ type: 'update-delta', deltaVersion: 2, baseSeq: 6, seq: 9, patch: [] });
    assert.equal(resyncs(), 1);

    advance(10_000);
    assert.equal(resyncs(), 2, 'the first miss re-sends the request');
    assert.equal(socket.closed, false);

    advance(10_000);
    assert.equal(socket.closed, true, 'the second miss drops the socket');
    assert.equal(client.ws, null);
    assert.equal(client.state.state, 'reconnecting');
    assert.equal(client.state.lastErrorCode, 'resync-timeout');
    assert.equal(pending(10_000).length, 0);
});

test('VB-8: a full snapshot answers the resync and disarms its watchdog', async (t) => {
    const { advance, connect, pending } = await harness(t);
    const socket = connect();
    socket.message({ type: 'init', seq: 7, sessions: [], teams: [] });
    socket.message({ type: 'update-delta', deltaVersion: 2, baseSeq: 6, seq: 8, patch: [] });
    assert.equal(pending(10_000).length, 1);
    socket.message({ type: 'init', seq: 9, sessions: [], teams: [], scanning: true });
    assert.equal(pending(10_000).length, 0);
    // Past both watchdog deadlines (and before any liveness ping is due).
    advance(19_000);
    assert.equal(socket.sent.filter(message => message.type === 'resync').length, 1);
    assert.equal(socket.closed, false);
});

test('VB-8: a server snapshot-error reconnects instead of waiting', async (t) => {
    const { client, connect } = await harness(t);
    const socket = connect();
    socket.message({ type: 'snapshot-error', code: 'snapshot-unavailable' });
    assert.equal(socket.closed, true);
    assert.equal(client.state.state, 'reconnecting');
    assert.equal(client.state.lastErrorCode, 'snapshot-unavailable');
});

test('visibility return retries immediately and disconnect removes the retry listener', async t => {
    const previousDocument = globalThis.document;
    const page = new EventTarget();
    globalThis.document = page;
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });
    const { client, connect, advance } = await harness(t);
    const socket = connect();
    client.reconnectAttempts = 5;
    socket.closeFromServer();
    page.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    assert.equal(client.ws, null);
    page.visibilityState = 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
    assert.equal(client.state.attempts, 0);
    assert.equal(client.state.nextRetryAt, null);
    assert.equal(FakeWebSocket.instances.length, 2);
    client.ws.closeFromServer();
    client.disconnect();
    page.dispatchEvent(new Event('visibilitychange'));
    advance(20_000);
    assert.equal(FakeWebSocket.instances.length, 2);
});

test('an overdue pong deadline after sleep gives the link another chance', async t => {
    const clock = await harness(t);
    const socket = clock.connect();
    socket.message({ type: 'init', seq: 1, sessions: [] });
    clock.advance(40_000);
    assert.equal(clock.client.state.stale, true);
    const beforeSleep = Date.now;
    try {
        Date.now = () => clock.now + 3_600_000;
        clock.advance(10_000);
        assert.equal(socket.closed, false);
        clock.advance(10_000);
        socket.message({ type: 'pong' });
        assert.equal(clock.client.state.stale, false);
    } finally {
        Date.now = beforeSleep;
    }
});

test('EN-2: the client pings every 20 s and flags a link silent for 10 s after a ping', async (t) => {
    const { client, advance, connect } = await harness(t);
    const socket = connect();
    socket.message({ type: 'init', seq: 1, sessions: [], teams: [] });
    const pings = () => socket.sent.filter(message => message.type === 'ping').length;

    advance(19_999);
    assert.equal(pings(), 0);
    advance(1);
    assert.equal(pings(), 1, 'a ping every 20 s');
    advance(5_000);
    socket.message({ type: 'pong', timestamp: 1 });
    advance(5_000);
    assert.equal(client.state.stale, false, 'an answered ping keeps the link live');

    // The server stops answering: 10 s after the next ping the link is stale.
    advance(10_000);
    assert.equal(pings(), 2);
    assert.equal(client.state.stale, false);
    advance(9_999);
    assert.equal(client.state.stale, false);
    advance(1);
    assert.equal(client.state.stale, true);
    assert.equal(client.state.lastErrorCode, 'link-silent');
    assert.equal(client.state.state, 'live', 'the socket is still open; only its silence is flagged');

    // Any message, not just a pong, clears it.
    socket.message({ type: 'update-delta', deltaVersion: 2, baseSeq: 1, seq: 2, patch: [] });
    assert.equal(client.state.stale, false);
    assert.equal(client.state.lastErrorCode, null);
});

test('EN-2: a second unanswered ping drops the socket for the reconnect path', async (t) => {
    const { client, advance, connect, pending } = await harness(t);
    const socket = connect();
    socket.message({ type: 'init', seq: 1, sessions: [], teams: [] });
    advance(30_000);
    assert.equal(client.state.stale, true);
    assert.equal(socket.closed, false);
    advance(20_000);
    assert.equal(socket.closed, true, 'two silent pings in a row');
    assert.equal(client.ws, null);
    assert.equal(client.state.state, 'reconnecting');
    assert.equal(client.state.lastErrorCode, 'link-silent');
    assert.equal(client.state.stale, false, 'a down link is reconnecting, not stale');
    assert.equal(pending(20_000).length, 0, 'the dropped socket stops pinging');
});

test('EN-2: a quiet but healthy link stays LIVE; staleness keys on the last message', async () => {
    const {
        initialVillageState, reduceVillageState, isStale, linkStatusText, LinkState,
    } = await import('../../claudeville/src/application/VillageState.js');
    let state = reduceVillageState(initialVillageState(), { type: 'providers', providers: [{ id: 'claude', health: 'healthy', sessions: 1 }] });
    state = reduceVillageState(state, { type: 'snapshot', source: 'websocket', agentCount: 1, at: 1_000 });
    // Ten quiet minutes with no broadcast, only pongs.
    for (let at = 20_000; at <= 600_000; at += 20_000) {
        state = reduceVillageState(state, { type: 'link', state: LinkState.LIVE, lastMessageAt: at, stale: false });
    }
    assert.equal(isStale(state, 610_000), false, 'a quiet village is not a stale one');
    assert.equal(linkStatusText(state, 610_000), 'LIVE');

    const silent = reduceVillageState(state, { type: 'link', stale: true, lastErrorCode: 'link-silent' });
    assert.equal(linkStatusText(silent, 618_000), 'LIVE', 'one delayed ping does not flash the badge');
    assert.equal(isStale(silent, 630_000), false);
    assert.equal(linkStatusText(silent, 630_001), 'STALE / last seen 30s ago', 'the age counts from the last message');

    // A dropped socket ages from the last message it heard.
    const down = reduceVillageState(silent, { type: 'link', state: LinkState.RECONNECTING, attempts: 1, stale: false });
    assert.equal(linkStatusText(down, 605_000), 'RECONNECTING 1');
    assert.equal(linkStatusText(down, 618_000), 'RECONNECTING 1');
    assert.equal(isStale(down, 630_001), true);

    // REST polling has no liveness: its snapshots age as before.
    const polled = reduceVillageState(initialVillageState(), { type: 'snapshot', source: 'polling', agentCount: 1, at: 1_000 });
    assert.equal(isStale(polled, 19_000), false);
    assert.equal(isStale(polled, 31_001), true);
    assert.equal(linkStatusText(polled, 36_000), 'STALE / last seen 35s ago');
});
