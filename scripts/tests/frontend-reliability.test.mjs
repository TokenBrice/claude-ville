import test from 'node:test';
import assert from 'node:assert/strict';

import { AgentManager, digestAgentPayload } from '../../claudeville/src/application/AgentManager.js';
import { AttentionService } from '../../claudeville/src/application/AttentionService.js';
import { summarizeDay } from '../../claudeville/src/application/ChronicleLog.js';
import { SessionWatcher } from '../../claudeville/src/application/SessionWatcher.js';
import { isStale, VillagePhase } from '../../claudeville/src/application/VillageState.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { AssetManager } from '../../claudeville/src/presentation/character-mode/AssetManager.js';
import { VillageDirector } from '../../claudeville/src/presentation/character-mode/VillageDirector.js';
import { VisitIntentManager } from '../../claudeville/src/presentation/character-mode/VisitIntentManager.js';
import { ActivityPanel } from '../../claudeville/src/presentation/shared/ActivityPanel.js';
import { DisposerRegistry } from '../../claudeville/src/presentation/shared/DisposerRegistry.js';
import { buildBuildingInstrumentModel } from '../../claudeville/src/presentation/shared/BuildingInstrumentModel.js';
import { Modal } from '../../claudeville/src/presentation/shared/Modal.js';
import { ChroniclePanel } from '../../claudeville/src/presentation/shared/ChroniclePanel.js';
import { connectionChip, TopBar } from '../../claudeville/src/presentation/shared/TopBar.js';

test('disposers run once in order and isolate throwing and rejecting cleanup', async (t) => {
    const warning = t.mock.method(console, 'warn', () => {});
    const teardown = new DisposerRegistry('Test');
    const order = [];
    let reentrant;
    let finish;
    teardown.add(
        () => {
            order.push('reenter');
            reentrant = teardown.dispose();
            return reentrant;
        },
        () => {
            order.push('throw');
            throw new Error('sync cleanup failed');
        },
        () => {
            order.push('drain');
            return new Promise((_resolve, reject) => { finish = reject; });
        },
        () => order.push('release'),
    );

    const drained = teardown.dispose();
    assert.equal(reentrant, drained);
    assert.equal(teardown.dispose(), drained);
    assert.deepEqual(order, ['reenter', 'throw', 'drain', 'release']);
    assert.equal(warning.mock.callCount(), 1);
    let settled = false;
    reentrant.then(() => { settled = true; });
    await Promise.resolve();
    assert.equal(settled, false);
    finish(new Error('async cleanup failed'));
    await drained;
    assert.equal(settled, true);
    assert.equal(warning.mock.callCount(), 2);
});

test('synchronous disposal runs inline and safely handles registrations during and after disposal', async (t) => {
    const warning = t.mock.method(console, 'warn', () => {});
    const target = new EventTarget();
    const listen = t.mock.method(target, 'addEventListener');
    const teardown = new DisposerRegistry('Test');
    const order = [];
    const onPing = () => order.push('ping');
    teardown.listen(target, 'ping', onPing);
    teardown.add(
        () => {
            order.push('first');
            teardown.listen(target, 'late', onPing);
            teardown.add(() => order.push('during'));
        },
        () => order.push('second'),
    );

    assert.equal(teardown.dispose(), undefined);
    assert.deepEqual(order, ['first', 'during', 'second']);
    teardown.listen(target, 'later', onPing);
    teardown.add(
        () => { throw new Error('late synchronous cleanup'); },
        async () => { throw new Error('late asynchronous cleanup'); },
        () => order.push('after'),
    );
    target.dispatchEvent(new Event('ping'));
    assert.equal(listen.mock.callCount(), 1);
    assert.deepEqual(order, ['first', 'during', 'second', 'after']);
    await Promise.resolve();
    assert.equal(warning.mock.callCount(), 2);
});

async function shell(t) {
    const browser = new EventTarget();
    browser.location = { origin: 'http://localhost:4000', protocol: 'http:', host: 'localhost:4000' };
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, 'window', previous);
        else delete globalThis.window;
    });
    const { App } = await import('../../claudeville/src/presentation/App.js');
    const app = new App();
    app.world = new World();
    app._renderVillageSurfaces = () => {};
    t.after(() => {
        for (const off of app._eventUnsubscribers) off();
    });
    return app;
}

test('one high quota observation keeps visit and incident pressure for over a minute', async (t) => {
    const app = await shell(t);
    let now = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const director = new VillageDirector(app.world);
    const visits = new VisitIntentManager({ now: () => now });
    t.after(() => director.dispose());
    t.after(() => visits.dispose());
    app.renderer = { setQuotaState: usage => director.setQuotaState(usage?.quota || usage) };
    app._bindChronicleSignals();
    const events = [];
    t.after(eventBus.on('quota:throttled', event => events.push(event)));

    const agent = { id: 'agent', status: 'working', behavior: {} };
    const visit = () => visits.update([agent]).intents.find(intent => intent.reason === 'quota-throttle');
    const scene = () => director.update(null, 16, now).incidents.find(incident => incident.kind === 'quota');
    const high = { quota: { fiveHour: 0.90 } };
    app._publishUsage(high);
    assert.ok(visit());
    assert.equal(agent.behavior.quotaThrottle, true);
    const originalScene = scene();
    assert.equal(originalScene.label, 'Quota watch');

    now += 65_000;
    assert.ok(visit());
    assert.equal(agent.behavior.quotaThrottle, true);
    assert.equal(scene()?.id, originalScene.id);
    assert.equal(events.length, 1);

    for (const fiveHour of [0.85, 0.84, null]) {
        app._publishUsage({ quota: { fiveHour } });
        assert.equal(visit(), undefined);
        assert.equal(agent.behavior.quotaThrottle, false);
        assert.equal(scene(), undefined);
        app._publishUsage(high);
        assert.ok(visit());
    }
    app._publishUsage(null);
    assert.equal(visit(), undefined);
    assert.equal(scene(), undefined);

    for (const resetIn of [null, 120_000, 60_000]) {
        const resetsAt = resetIn === null ? null : now + resetIn;
        app._publishUsage({ quota: { fiveHour: 0.95, fiveHourResetsAt: resetsAt } });
        assert.ok(visit());
        assert.equal(scene()?.label, 'Quota storm');
        now += resetIn === 60_000 ? 59_999 : 65_000;
        assert.ok(visit());
        assert.equal(agent.behavior.quotaThrottle, true);
        assert.equal(scene()?.label, 'Quota storm');
        if (resetIn === 60_000) {
            now = resetsAt;
            assert.equal(visit(), undefined);
            assert.equal(agent.behavior.quotaThrottle, false);
            assert.equal(scene(), undefined);
        }
    }
});

test('REST and WebSocket snapshots drive the same scan freshness state', async (t) => {
    const app = await shell(t);
    const { ClaudeDataSource } = await import('../../claudeville/src/infrastructure/ClaudeDataSource.js?scan-metadata');
    const { WebSocketClient } = await import('../../claudeville/src/infrastructure/WebSocketClient.js');
    const ws = new WebSocketClient();
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    let scanning = true;
    let readError = null;
    const reads = [];
    t.mock.method(globalThis, 'fetch', async (input, { signal }) => {
        if (readError) throw readError;
        signal?.throwIfAborted();
        const path = new URL(input).pathname;
        reads.push(path);
        const result = path === '/api/sessions'
            ? { sessions: [], scanning, staleAt: scanning ? now - 5_000 : null }
            : { teams: [] };
        return { ok: true, json: async () => result };
    });
    app.dataSource = Object.freeze(new ClaudeDataSource());
    app.agentManager = new AgentManager(app.world, app.dataSource);
    t.after(() => app.agentManager.stop());
    app._bindVillageObservations();
    app._dispatchVillage({ type: 'providers', providers: [] });

    const scan = () => [app.villageState.source, app.villageState.scanning, app.villageState.staleAt, isStale(app.villageState)];
    assert.deepEqual(await app._readInitialSessions(), { ok: true, failed: false });
    assert.deepEqual(reads, ['/api/sessions', '/api/teams']);
    assert.deepEqual(scan(), ['rest', true, now - 5_000, false]);
    assert.equal(isStale(app.villageState, now + 25_000), false);
    assert.equal(isStale(app.villageState, now + 25_001), true, 'REST keeps the server scan start time');

    const watcher = new SessionWatcher(app.agentManager, ws, app.dataSource);
    watcher.running = true;
    t.after(() => watcher.stop());
    scanning = false;
    await watcher._poll();
    assert.deepEqual(scan(), ['polling', false, null, false]);

    ws._handleMessage({ type: 'init', seq: 1, sessions: [], scanning: true, staleAt: now });
    assert.deepEqual(scan(), ['websocket', true, now, false]);
    assert.equal(connectionChip(app.villageState, now).label, 'LIVE');
    ws._publishState({ stale: true });
    assert.equal(isStale(app.villageState, now), true);
    ws._handleMessage({ type: 'update-delta', deltaVersion: 2, baseSeq: 1, seq: 2, patch: [] });
    ws._handleMessage({ type: 'pong' });
    assert.deepEqual(scan(), ['websocket', true, now, false]);
    for (const delay of [2_001, 10_000, 15_000, 18_000, 30_000]) {
        assert.equal(connectionChip(app.villageState, now + delay).label, 'LIVE');
    }
    assert.equal(connectionChip(app.villageState, now + 30_001).state, 'stale');
    ws._handleMessage({ type: 'update', seq: 3, sessions: [], scanning: false, staleAt: null });
    assert.deepEqual(scan(), ['websocket', false, null, false]);
    assert.equal(isStale(app.villageState, now + 30_001), false);

    const controller = new AbortController();
    controller.abort();
    assert.deepEqual(await app._readInitialSessions({ signal: controller.signal }), { ok: false, failed: false });
    assert.deepEqual(scan(), ['websocket', false, null, false]);
    readError = new Error('HTTP 503');
    assert.deepEqual(await app._readInitialSessions(), { ok: false, failed: true });
    assert.equal(app.villageState.phase, VillagePhase.DEGRADED);
    assert.equal(app.villageState.link.lastErrorCode, 'server-error');
});

test('a newer WebSocket roster supersedes both a late REST snapshot and a late REST failure', async (t) => {
    const app = await shell(t);
    const { WebSocketClient } = await import('../../claudeville/src/infrastructure/WebSocketClient.js');
    const ws = new WebSocketClient();
    let read = Promise.withResolvers();
    app.dataSource = { getSessions: () => read.promise, getTeams: async () => [] };
    app.agentManager = new AgentManager(app.world, app.dataSource);
    t.after(() => app.agentManager.stop());
    app._bindVillageObservations();
    const assertLive = () => {
        assert.equal(app.villageState.source, 'websocket');
        assert.equal(app.villageState.scanning, false);
        assert.equal(isStale(app.villageState), false);
        assert.equal(app.world.agents.get('live')?.isDeparted, false);
    };
    const snapshot = {
        sessions: [{ sessionId: 'live', name: 'Ada', status: 'active' }],
        scanning: false,
    };

    const bootRead = app._readInitialSessions();
    ws._handleMessage({ type: 'init', seq: 1, ...snapshot });
    assertLive();
    read.resolve(Object.assign([], { scanning: true, staleAt: Date.now() }));
    assert.deepEqual(await bootRead, { ok: true, failed: false, source: 'websocket' });
    assertLive();

    const watcher = new SessionWatcher(app.agentManager, ws, app.dataSource);
    t.mock.method(ws, 'connect', () => { ws.connected = true; });
    app.sessionWatcher = watcher;
    watcher.start();
    t.after(() => watcher.stop());

    for (const seq of [2, 3]) {
        read = Promise.withResolvers();
        const retry = app._readInitialSessions();
        ws._handleMessage({ type: 'update', seq, ...snapshot });
        const liveState = app.villageState;
        if (seq === 2) read.resolve(Object.assign([], { scanning: true, staleAt: Date.now() }));
        else read.reject(new Error('HTTP 503'));
        assert.deepEqual(await retry, { ok: true, failed: false, source: 'websocket' });
        assert.equal(app.villageState, liveState);
        assertLive();
    }
});

test('changelog builds DOM-safe nodes with nested lists and never caches fetch errors', async (t) => {
    const { MiniElement, installFolioGlobals } = await import('./support/dashboard-folio-dom.mjs');
    const doc = {
        createElement: tag => new MiniElement(tag),
        createTextNode: textContent => Object.assign(new MiniElement('#text'), { nodeType: 3, textContent }),
    };
    installFolioGlobals(t, { Node: MiniElement, document: doc });

    const nodes = TopBar.prototype._buildChangelogContent([
        '## v0.70.1 — *<img src=x> & Forge* · <svg> & Today',
        '- **Fixed** <b> & improved',
        '  - Nested `code *item*` detail',
        '## v0.70.1.1 · <script> & Tomorrow — Hotfix',
    ].join('\n'));
    assert.equal(nodes[0].querySelector('.cl-name').textContent, '<img src=x> & Forge');
    assert.equal(nodes[0].querySelector('.cl-date').textContent, '<svg> & Today');
    assert.equal(nodes[2].querySelector('.cl-date').textContent, '<script> & Tomorrow');
    assert.equal(nodes[1].tagName, 'UL');
    const topLi = nodes[1].children[0];
    assert.equal(topLi.querySelector('strong').textContent, 'Fixed');
    assert.equal(topLi.querySelector('b'), null, 'raw HTML tags stay text nodes');
    const nestedUl = topLi.querySelector('.cl-list--nested');
    assert.ok(nestedUl, 'indented bullets render inside a nested <ul>');
    assert.equal(nestedUl.tagName, 'UL');
    assert.equal(nestedUl.querySelector('code').textContent, 'code *item*');
    assert.equal(nestedUl.querySelector('em'), null, 'inline code shields asterisks');

    // Failed fetch displays error fallback without caching it, so a retry succeeds.
    const opened = [];
    let attempt = 0;
    t.mock.method(globalThis, 'fetch', async () => {
        attempt++;
        if (attempt === 1) return { ok: false, statusText: 'Service Unavailable' };
        return { ok: true, text: async () => '## v0.83.0 — *Retry* · Dec 29, 2026\n- Works' };
    });
    const bar = Object.assign(Object.create(TopBar.prototype), {
        _destroyed: false,
        _changelogMarkdown: null,
        _changelogController: null,
        _closeAllPopovers() {},
        modal: {
            version: 0,
            beginRequest() { return ++this.version; },
            isRequestCurrent(req) { return req === this.version; },
            openContent(title, content, opts) { opened.push({ title, content, opts }); return true; },
        },
    });
    await bar._openChangelog();
    assert.equal(bar._changelogMarkdown, null, 'failed changelog fetch is not cached');
    assert.equal(opened[0].content.textContent, 'Failed to load changelog.');
    await bar._openChangelog();
    assert.equal(attempt, 2, 'subsequent open retries /api/changelog');
    assert.ok(Array.isArray(opened[1].content));
    assert.equal(opened[1].content[0].querySelector('.cl-name').textContent, 'Retry');
});

class FakeNotification {
    static permission = 'granted';
    static instances = [];

    static async requestPermission() {
        return this.permission;
    }

    constructor(title, options) {
        this.title = title;
        this.options = options;
        this.closeCalls = 0;
        FakeNotification.instances.push(this);
    }

    close() {
        this.closeCalls++;
        this.onclose?.();
    }

    nativeClose() {
        this.onclose?.();
    }
}

function hiddenDocument() {
    return {
        title: '',
        visibilityState: 'hidden',
        querySelector() { return null; },
    };
}

test('AttentionService owns and closes desktop notifications', async () => {
    FakeNotification.instances = [];
    FakeNotification.permission = 'granted';
    const waiting = {
        id: 'agent-1',
        name: 'Ada',
        status: 'waiting_on_user',
        projectPath: '/work/demo',
    };
    const world = { agents: new Map([[waiting.id, waiting]]) };
    const service = new AttentionService(world, {
        document: hiddenDocument(),
        NotificationClass: FakeNotification,
    });
    service.desktopAlerts = true;

    service.refresh();
    assert.equal(service._notifications.size, 1);
    const first = FakeNotification.instances.at(-1);

    waiting.status = 'working';
    service.refresh();
    assert.equal(first.closeCalls, 1, 'attention clear closes its notification');
    assert.equal(service._notifications.size, 0);

    waiting.status = 'waiting_on_user';
    service.refresh();
    const raisedAgain = FakeNotification.instances.at(-1);
    service._notify(waiting, 'is waiting for you');
    assert.equal(raisedAgain.closeCalls, 1, 'replacement closes the previous handle');
    const replacement = FakeNotification.instances.at(-1);
    replacement.nativeClose();
    assert.equal(service._notifications.size, 0, 'native close releases ownership');

    service._notify(waiting, 'is waiting for you');
    const clickable = FakeNotification.instances.at(-1);
    const current = { ...waiting, name: 'Ada Current' };
    world.agents.set(waiting.id, current);
    let selected = null;
    const onSelected = agent => { selected = agent; };
    eventBus.on('agent:selected', onSelected);
    clickable.onclick();
    eventBus.off('agent:selected', onSelected);
    assert.strictEqual(selected, current, 'click resolves the current agent by id');
    assert.equal(clickable.closeCalls, 1);

    service._notify(current, 'is waiting for you');
    const disabled = FakeNotification.instances.at(-1);
    assert.equal(await service.setDesktopAlerts(false), false);
    assert.equal(disabled.closeCalls, 1);
    assert.equal(service._notifications.size, 0);

    service.desktopAlerts = true;
    service._notify(current, 'is waiting for you');
    const destroyed = FakeNotification.instances.at(-1);
    service.destroy();
    assert.equal(destroyed.closeCalls, 1);
    assert.equal(service._notifications.size, 0);
});

test('desktop permission failure leaves no notification handles', async () => {
    FakeNotification.permission = 'denied';
    const service = new AttentionService({ agents: new Map() }, {
        document: hiddenDocument(),
        NotificationClass: FakeNotification,
    });
    assert.equal(await service.setDesktopAlerts(true), false);
    assert.equal(service._notifications.size, 0);
    service.destroy();
    FakeNotification.permission = 'granted';
});

test('AgentManager retains fixed-size signatures and observes nested changes once', () => {
    const updates = [];
    const world = {
        agents: new Map(),
        addAgent(agent) { this.agents.set(agent.id, agent); },
        updateAgent(id, data) {
            updates.push(data);
            this.agents.get(id).update(data);
        },
        removeAgent(id) { this.agents.delete(id); },
    };
    const manager = new AgentManager(world, null);
    const session = {
        sessionId: 'session-1',
        name: 'Ada',
        status: 'active',
        gitEvents: [{ id: 'git-1', type: 'commit', label: 'first' }],
        sendMessages: [{ recipient: 'Bess', summary: 'hello' }],
        lastMessage: 'x'.repeat(100_000),
    };

    manager._upsertAgent(structuredClone(session), new Map());
    manager._upsertAgent(structuredClone(session), new Map());
    assert.equal(updates.length, 0);
    assert.equal(manager._agentSignatures.get(session.sessionId).length, 16);

    const gitChanged = structuredClone(session);
    gitChanged.gitEvents[0].label = 'second';
    manager._upsertAgent(gitChanged, new Map());
    manager._upsertAgent(structuredClone(gitChanged), new Map());
    assert.equal(updates.length, 1);

    const messageChanged = structuredClone(gitChanged);
    messageChanged.sendMessages[0].summary = 'changed';
    manager._upsertAgent(messageChanged, new Map());
    assert.equal(updates.length, 2);

    const digest = digestAgentPayload({
        nested: { rows: Array.from({ length: 100 }, (_, index) => ({ index, text: 'y'.repeat(1000) })) },
    });
    assert.equal(digest.length, 16);

    const digestWork = {};
    digestAgentPayload({
        _lastMessage: 'z'.repeat(10_000_000),
        gitEvents: Array.from({ length: 10_000 }, (_, index) => ({
            id: index,
            label: `event-${index}`,
        })),
    }, digestWork);
    assert.ok(digestWork.characters <= 64 * 1024);
    assert.ok(digestWork.values <= 6_144);

    const collectionHeavy = {
        gitEvents: Array.from({ length: 64 }, (_, index) => ({
            id: `git-${index}`,
            type: 'commit',
            label: `event-${index}`,
            status: 'ok',
            branch: 'main',
            project: '/work/demo',
            provider: 'claude',
            timestamp: index,
        })),
        permissionMode: 'ask',
        turnState: 'working',
        _lastMessage: 'still working',
        projectPath: '/work/demo',
    };
    const collectionDigest = digestAgentPayload(collectionHeavy);
    for (const [field, value] of [
        ['permissionMode', 'allow'],
        ['turnState', 'waiting'],
        ['_lastMessage', 'changed'],
        ['projectPath', '/work/other'],
    ]) {
        assert.notEqual(
            digestAgentPayload({ ...collectionHeavy, [field]: value }),
            collectionDigest,
            `${field} changes must remain visible after a full Git event sample`,
        );
    }
    const changedTail = structuredClone(collectionHeavy);
    changedTail.gitEvents.at(-1).label = 'changed-tail';
    assert.notEqual(digestAgentPayload(changedTail), collectionDigest);
});

test('WebSocket protocol snapshots are released on terminal disconnect', async () => {
    const previousWindow = globalThis.window;
    globalThis.window = { location: { protocol: 'http:', host: 'localhost:4000' } };
    try {
        const { WebSocketClient } = await import(
            `../../claudeville/src/infrastructure/WebSocketClient.js?test=${Date.now()}`
        );
        const client = new WebSocketClient();
        client._rememberSnapshot({
            seq: 7,
            sessions: [{ sessionId: 'one', payload: 'x'.repeat(10_000) }],
            teams: [{ teamName: 'demo' }],
            usage: { total: 1 },
        });
        assert.equal(client.getDebugSnapshot().retainedSessions, 1);
        assert.ok(client.getDebugSnapshot().retainedBytes > 10_000);
        client.disconnect();
        assert.deepEqual(client.getDebugSnapshot(), {
            connected: false,
            retainedSessions: 0,
            retainedTeams: 0,
            retainedBytes: 0,
            sequence: null,
        });
    } finally {
        globalThis.window = previousWindow;
    }
});

test('bridge follow selects a late-arriving agent without framing it or relaying focus', async t => {
    const browser = new EventTarget();
    const location = { pathname: '/', search: '', hash: '', protocol: 'http:', host: 'localhost:4000' };
    browser.location = location;
    for (const [key, value] of Object.entries({
        window: browser,
        location,
        history: { replaceState: t.mock.fn() },
    })) {
        const original = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { value, configurable: true });
        t.after(() => {
            if (original) Object.defineProperty(globalThis, key, original);
            else delete globalThis[key];
        });
    }
    const { App } = await import('../../claudeville/src/presentation/App.js');
    const { WebSocketClient } = await import('../../claudeville/src/infrastructure/WebSocketClient.js');
    const agent = { id: 'zai-hbt-follow-thread', hobotnica: { threadId: 'follow-thread' } };
    const app = Object.assign(Object.create(App.prototype), {
        world: { agents: new Map() },
        renderer: { _worldModeActive: true, selectAgentById: t.mock.fn(), frameWorldAgent: t.mock.fn() },
        wsClient: { send: t.mock.fn() },
        _eventUnsubscribers: [],
    });
    const external = t.mock.method(app, '_focusExternalAgent');
    app._bindAgentFollow();
    app._bindDeepLink();
    t.after(() => {
        browser.removeEventListener('hashchange', app._onHashChange);
        for (const unsubscribe of app._eventUnsubscribers) unsubscribe();
    });
    const client = new WebSocketClient();
    const receive = data => client._handleMessage({ type: 'focus', sessionId: agent.id, ...data });
    receive({ mode: 'follow' });
    assert.equal(app._selectedAgentId, null);
    app.world.agents.set(agent.id, agent);
    eventBus.emit('agent:added', agent);

    assert.equal(app._selectedAgentId, agent.id);
    assert.deepEqual(app.renderer.selectAgentById.mock.calls.map(call => call.arguments), [[agent.id]]);
    assert.equal(app.renderer.frameWorldAgent.mock.callCount(), 0);
    assert.equal(external.mock.callCount(), 0);
    assert.equal(app.wsClient.send.mock.callCount(), 0);

    receive({});
    assert.deepEqual(app.renderer.frameWorldAgent.mock.calls.map(call => call.arguments), [[agent.id]]);
});

test('modal request generations reject stale owners', () => {
    const modal = Object.assign(Object.create(Modal.prototype), {
        _destroyed: false,
        _requestVersion: 0,
    });
    const first = modal.beginRequest();
    assert.equal(modal.isRequestCurrent(first), true);
    const second = modal.beginRequest();
    assert.equal(modal.isRequestCurrent(first), false);
    assert.equal(modal.isRequestCurrent(second), true);
    modal.invalidateRequest(second);
    assert.equal(modal.isRequestCurrent(second), false);
});

test('ChroniclePanel ignores out-of-order and superseded reads', async () => {
    const previousNode = globalThis.Node;
    const previousDocument = globalThis.document;
    globalThis.Node = class {};
    globalThis.document = { createTextNode: value => value };
    const contentEl = {
        children: [],
        replaceChildren() { this.children = []; },
        append(child) { this.children.push(child); },
    };
    const modal = {
        version: 0,
        title: '',
        contentEl,
        beginRequest() { return ++this.version; },
        isRequestCurrent(request) { return request === this.version; },
        invalidateRequest(request = null) {
            if (request === null || request === this.version) this.version++;
        },
        openContent(title, _content, { request } = {}) {
            if (!this.isRequestCurrent(request)) return false;
            this.title = title;
            return true;
        },
    };
    const pending = [];
    const log = {
        readDayPage() {
            return new Promise(resolve => pending.push(resolve));
        },
    };
    const panel = new ChroniclePanel({ modal, chronicleLog: log });
    panel._render = events => [events[0]?.id || 'empty'];
    panel._tabs = () => 'tabs';
    const page = id => ({
        events: [{ id }],
        summary: summarizeDay([]),
        totalCount: 1,
    });

    try {
        const first = panel.open();
        const second = panel.open();
        pending[1](page('newest'));
        await second;
        pending[0](page('stale'));
        await first;
        assert.deepEqual(contentEl.children, ['tabs', 'newest']);

        const chronicle = panel.open();
        const changelogRequest = modal.beginRequest();
        modal.openContent('Changelog', null, { request: changelogRequest });
        pending[2](page('late-chronicle'));
        await chronicle;
        assert.equal(modal.title, 'Changelog');
        assert.deepEqual(contentEl.children, ['tabs', 'newest']);

        const destroyed = panel.open();
        panel.destroy();
        pending[3](page('after-destroy'));
        await destroyed;
        assert.equal(modal.title, 'Changelog');
    } finally {
        globalThis.Node = previousNode;
        globalThis.document = previousDocument;
    }
});

test('buildBuildingInstrumentModel ignores unknown fields and missing collections', () => {
    const cached = { count: 3, load: { capacity: 9 }, occupancy: 7, queue: ['ghost'] };
    assert.deepEqual(
        buildBuildingInstrumentModel({
            building: { capacity: { work: 2 } },
            occupants: null,
            assignedAgents: undefined,
            routeAgents: null,
            reservations: null,
            external: cached,
        }),
        {
            presence: { count: 0, capacity: 2 },
            signal: { count: 0, capacity: 2 },
            queue: [],
            purpose: 'Purpose unavailable',
        },
    );
});

test('ActivityPanel stops periodic work while hidden and resumes once visible', () => {
    const previousDocument = globalThis.document;
    const previousSetInterval = globalThis.setInterval;
    const previousClearInterval = globalThis.clearInterval;
    let hidden = true;
    let nextTimer = 1;
    const activeTimers = new Set();
    const timerCallbacks = new Map();
    const calls = {
        detail: 0,
        pinned: 0,
        signal: 0,
    };
    globalThis.document = { get hidden() { return hidden; } };
    globalThis.setInterval = (callback) => {
        const id = nextTimer++;
        activeTimers.add(id);
        timerCallbacks.set(id, callback);
        return id;
    };
    globalThis.clearInterval = (id) => {
        timerCallbacks.delete(id);
        return activeTimers.delete(id);
    };
    const panel = Object.assign(Object.create(ActivityPanel.prototype), {
        _mode: 'agent',
        _pollTimer: null,
        _buildingPollTimer: null,
        _fetchDetail() { calls.detail++; },
        _fetchPinnedDetails() { calls.pinned++; },
        _renderBuildingSignal() { calls.signal++; },
    });

    try {
        panel._startPolling();
        assert.equal(activeTimers.size, 0);
        hidden = false;
        panel._syncPollingForVisibility();
        assert.equal(activeTimers.size, 1);
        assert.equal(calls.detail, 1);
        assert.equal(calls.pinned, 1);

        hidden = true;
        panel._syncPollingForVisibility();
        assert.equal(activeTimers.size, 0);
        assert.equal(panel._pollTimer, null);

        panel._mode = 'building';
        hidden = false;
        panel._syncPollingForVisibility();
        assert.equal(activeTimers.size, 1);
        assert.deepEqual({ signal: calls.signal, pinned: calls.pinned }, { signal: 1, pinned: 2 });
        for (const callback of timerCallbacks.values()) callback();
        assert.deepEqual({ signal: calls.signal, pinned: calls.pinned }, { signal: 2, pinned: 3 });

        hidden = true;
        panel._syncPollingForVisibility();
        assert.equal(activeTimers.size, 0);
        assert.equal(panel._buildingPollTimer, null);
    } finally {
        globalThis.document = previousDocument;
        globalThis.setInterval = previousSetInterval;
        globalThis.clearInterval = previousClearInterval;
    }
});

test('AssetManager settles image callbacks after success, fallback, failure and abort', async () => {
    const previousImage = globalThis.Image;
    const images = [];
    globalThis.Image = class {
        constructor() { images.push(this); }
        set src(value) { this.path = value; }
    };
    try {
        const manager = new AssetManager();
        for (const method of ['_loadImage', '_loadOptionalImage']) {
            const success = manager[method]('success.png');
            const image = images.at(-1);
            await image.onload();
            assert.equal((await success).ok, true);
            assert.equal(image.onload, null);
            assert.equal(image.onerror, null);
        }
        const optionalFailure = manager._loadOptionalImage('missing.png');
        images.at(-1).onerror();
        assert.equal((await optionalFailure).ok, false);
        for (const fallbackSucceeds of [true, false]) {
            const requiredFailure = manager._loadImage('missing.png');
            images.at(-1).onerror();
            const placeholder = images.at(-1);
            placeholder[fallbackSucceeds ? 'onload' : 'onerror']();
            assert.equal((await requiredFailure).ok, false);
        }
        for (const method of ['_loadImage', '_loadOptionalImage']) {
            const controller = new AbortController();
            const pending = manager[method]('pending.png', { signal: controller.signal });
            controller.abort();
            if (method === '_loadImage') await assert.rejects(pending, { name: 'AbortError' });
            else assert.equal((await pending).reason, 'aborted');
        }
        for (const image of images) {
            assert.equal(image.onload, null, image.path);
            assert.equal(image.onerror, null, image.path);
        }
    } finally {
        globalThis.Image = previousImage;
    }
});

test('AssetManager retains exact sources and resumes warm Worlds with sprite routes held', async () => {
    const previousImage = globalThis.Image;
    const previousDocument = globalThis.document;
    const previousCanvas = globalThis.HTMLCanvasElement;
    const previousFetch = globalThis.fetch;
    const requests = [];
    const pendingImages = [];
    let holdRoutes = false;
    globalThis.Image = class {
        width = 8;
        height = 8;
        pixels = new Uint8ClampedArray(8 * 8 * 4).fill(255);
        set src(path) {
            if (!path) return;
            requests.push(path);
            if (holdRoutes) pendingImages.push(this);
            else queueMicrotask(() => this.onload?.());
        }
    };
    globalThis.HTMLCanvasElement = class {
        width = 0;
        height = 0;
        getContext() {
            return {
                drawImage: (source) => { this.pixels = source.pixels; },
                getImageData: () => ({ data: this.pixels }),
                fillRect() {},
            };
        }
    };
    globalThis.document = { createElement: () => new globalThis.HTMLCanvasElement() };
    globalThis.fetch = async (path) => {
        requests.push(path);
        return {
            ok: true,
            text: async () => JSON.stringify({
                width: 8, height: 8,
                frames: { 'prop.test': { rect: { x: 0, y: 0, w: 8, h: 8 } } },
            }),
        };
    };
    const manager = new AssetManager({ materialAssets: true });
    const baseId = 'agent.test.base';
    const newId = 'agent.test.new';
    const entries = [
        {
            id: baseId,
            materialSidecar: true,
            actionStrip: { path: 'characters/test/read.png', cell: 1, groups: { read: { rows: [0, 1] } } },
        },
        { id: newId },
        { id: 'building.test' },
        { id: 'prop.test', atlasFrame: { atlas: 'test', key: 'prop.test' } },
    ];
    manager.manifest = {
        style: { assetVersion: 'test' },
        atlases: [{
            id: 'test', metadata: 'assets/sprites/atlases/test.json',
            channels: {
                albedo: 'assets/sprites/atlases/test.png',
                material: 'assets/sprites/atlases/test.material.png',
            },
        }],
    };
    manager.palettes = {};
    manager.assetVersion = 'test';
    manager._entriesCache = entries;
    manager._entryById = new Map(entries.map(entry => [entry.id, entry]));
    try {
        assert.equal(await manager.load({ characterIds: [baseId] }), true);
        const base = manager.get(baseId);
        const building = manager.get('building.test');
        const prop = manager.get('prop.test');
        const material = manager.getCompanion(baseId, 'material');
        const strip = manager.getActionStrip(baseId);
        assert.ok(strip, 'optional action strip stays ready for first-action parity');
        await manager._actionStripLoads.get(baseId);
        const stripMaterial = strip.channels.material;
        assert.ok(stripMaterial, 'first demand loads the cold strip companion');
        const atlas = manager.getAtlas('test');
        const atlasMaterial = manager.getAtlas('test', 'material');
        const atlasMetadata = manager.getAtlasMetadata('test');
        manager.resolveMaterialChannels('prop.test', null, { crop: true });
        manager._derivedArtQueue.tick();
        const crop = manager.resolveMaterialChannels('prop.test', null, { crop: true });
        assert.equal(crop.ready, true);
        assert.equal(manager.cacheStats().outlines, 0, 'hover outlines stay lazy at boot');
        const mask = manager.getMask('building.test').slice();
        const outline = manager.getOutline('building.test');
        assert.equal(manager.cacheStats().outlines, 1, 'first hover lazily bakes and caches outline');
        assert.equal(manager.getOutline('building.test'), outline, 'subsequent hover reuses cached outline');
        const sourceBytes = manager.cacheStats().retainedSourceEstimateBytes;
        requests.length = 0;
        holdRoutes = true;
        manager.suspend();
        assert.equal(outline.width, 0);
        assert.equal(outline.height, 0);
        assert.equal(crop.material.width, 0);
        assert.equal(crop.albedo.width, 0);
        assert.equal(manager.cacheStats().masks, 0);
        assert.equal(manager.cacheStats().outlines, 0);
        assert.equal(manager.cacheStats().retainedSourceEstimateBytes, sourceBytes);
        manager.evictUnpinnedOptionalSidecars({ highWaterEstimateBytes: 0 });
        assert.equal(manager.cacheStats().retainedSourceEstimateBytes, sourceBytes);

        assert.equal(await manager.resume(), true);
        assert.deepEqual(requests, [], 'a warm return must not refetch immutable sprite sources');
        assert.equal(manager.get(baseId), base);
        assert.equal(manager.get('building.test'), building);
        assert.equal(manager.get('prop.test'), prop);
        assert.equal(manager.getCompanion(baseId, 'material'), material);
        assert.equal(manager.getActionStrip(baseId), strip);
        assert.equal(strip.channels.material, stripMaterial);
        assert.equal(manager.getAtlas('test'), atlas);
        assert.equal(manager.getAtlas('test', 'material'), atlasMaterial);
        assert.equal(manager.getAtlasMetadata('test'), atlasMetadata);
        assert.deepEqual(manager.getMask('building.test'), mask);
        assert.notEqual(manager.getOutline('building.test'), outline);

        manager.suspend();
        const ready = await Promise.race([
            manager.resume({ characterIds: [newId] }),
            new Promise(resolve => setImmediate(() => resolve('network-blocked'))),
        ]);
        assert.equal(ready, true, 'new identities must not gate retained World art');
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(manager.get(baseId), base);
        assert.equal(manager.has(newId, { request: false }), false);
        assert.deepEqual(requests, ['assets/sprites/characters/agent.test.new/sheet.png?v=test']);
        const staleImage = pendingImages.shift();
        const staleCompletion = staleImage.onload;
        manager.suspend();
        assert.equal(await manager.resume(), true);
        await new Promise(resolve => setImmediate(resolve));
        await staleCompletion();
        assert.equal(manager.has(newId, { request: false }), false);
        assert.equal(manager.get(baseId), base);
        const replacement = pendingImages.shift();
        const loaded = manager.requestCharacterAssets(newId);
        await replacement.onload();
        assert.equal(await loaded, true);
        assert.equal(manager.get(newId), replacement);
        assert.equal(manager.get(baseId), base);
    } finally {
        manager.dispose();
        globalThis.Image = previousImage;
        globalThis.document = previousDocument;
        globalThis.HTMLCanvasElement = previousCanvas;
        globalThis.fetch = previousFetch;
    }
});

test('AssetManager ignores an aborted cold decode and commits only the resumed sources', async () => {
    const previousImage = globalThis.Image;
    const pendingImages = [];
    globalThis.Image = class {
        width = 8;
        height = 8;
        set src(path) { if (path) pendingImages.push(this); }
    };
    const manager = new AssetManager();
    manager.manifest = {};
    manager.palettes = {};
    manager._entriesCache = [{ id: 'prop.test' }];
    manager._entryById.set('prop.test', manager._entriesCache[0]);
    try {
        const interrupted = manager.resume();
        const stale = pendingImages.shift();
        const staleCompletion = stale.onload;
        manager.suspend();
        const resumed = manager.resume();
        assert.equal(await interrupted, false);
        await new Promise(resolve => setImmediate(resolve));
        const replacement = pendingImages.shift();
        assert.ok(replacement, 'the interrupted generation must allow a fresh decode');
        await staleCompletion();
        assert.equal(manager.get('prop.test'), undefined);
        await replacement.onload();
        assert.equal(await resumed, true);
        assert.equal(manager.get('prop.test'), replacement);
    } finally {
        manager.dispose();
        globalThis.Image = previousImage;
    }
});

test('unfinished material decoding cannot gate a retained World generation', async () => {
    const previousImage = globalThis.Image;
    const pendingImages = [];
    let holdRoutes = false;
    globalThis.Image = class {
        width = 8;
        height = 8;
        set src(path) {
            if (!path) return;
            if (holdRoutes) pendingImages.push(this);
            else queueMicrotask(() => this.onload?.());
        }
    };
    const id = 'agent.test.base';
    const manager = new AssetManager();
    manager.manifest = {};
    manager.palettes = {};
    manager._entriesCache = [{ id, materialSidecar: true }];
    manager._entryById.set(id, manager._entriesCache[0]);
    try {
        assert.equal(await manager.load({ characterIds: [id] }), true);
        const base = manager.get(id);
        holdRoutes = true;
        const interrupted = manager.loadMaterialAssets();
        await new Promise(resolve => setImmediate(resolve));
        const stale = pendingImages.shift();
        const staleCompletion = stale.onload;
        manager.suspend();
        assert.equal(await Promise.race([
            manager.resume(),
            new Promise(resolve => setImmediate(() => resolve('network-blocked'))),
        ]), true);
        assert.equal(manager.get(id), base);
        assert.equal(await interrupted, false);
        await new Promise(resolve => setImmediate(resolve));
        const replacement = pendingImages.shift();
        assert.ok(replacement, 'unfinished material work must restart independently');
        const fallback = manager.resolveMaterialChannels(id, 'walk/s/0');
        assert.equal(fallback.material, null);
        await staleCompletion();
        assert.equal(manager.getCompanion(id, 'material'), null);
        const loaded = manager.loadMaterialAssets();
        await replacement.onload();
        assert.equal(await loaded, true);
        assert.equal(manager.resolveMaterialChannels(id, 'walk/s/0').material, replacement);
        assert.equal(manager.get(id), base);
    } finally {
        manager.dispose();
        globalThis.Image = previousImage;
    }
});

test('World resume waits for decoded assets and ignores stale completion', async () => {
    const { IsometricRenderer } = await import(
        '../../claudeville/src/presentation/character-mode/IsometricRenderer.js'
    );
    const assetResolvers = [];
    const assets = {
        resumeCalls: 0,
        suspendCalls: 0,
        resume() {
            this.resumeCalls++;
            return new Promise(resolve => assetResolvers.push(resolve));
        },
        suspend() {
            this.suspendCalls++;
        },
    };
    const canvas = {
        width: 0,
        height: 0,
        _claudeVilleCssWidth: 1280,
        _claudeVilleCssHeight: 720,
        _claudeVilleDpr: 0.5,
        getContext() { return {}; },
    };
    let starts = 0;
    let compositorReleaseCalls = 0;
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        assets,
        compositor: {
            releaseCache() {
                compositorReleaseCalls++;
            },
        },
        canvas,
        ctx: null,
        camera: { resizeCalls: 0, onViewportResize() { this.resizeCalls++; } },
        trailRenderer: { resumeCalls: 0, resume() { this.resumeCalls++; } },
        agentSprites: new Map(),
        fantasyForestTreeCache: new Map(),
        _atmosphereEffectSpriteCache: new Map(),
        _staticPropDrawables: [],
        _disposed: false,
        running: true,
        frameId: null,
        _worldModeActive: false,
        _worldResourcesSuspended: true,
        _worldResourceGeneration: 0,
        _worldResumePromise: null,
        _worldResumeFailures: 0,
        _worldSpritesDirty: false,
        _frameFailureStats: { paused: false },
        _stopLoop() { this.frameId = null; },
        _startLoop() { starts++; this.frameId = starts; },
        _resumeFrameFailures() {},
        invalidateViewportCaches() {},
        releaseVolatileCaches() {},
    });

    renderer.setWorldModeActive(true);
    await Promise.resolve();
    assert.equal(assets.resumeCalls, 1);
    assert.equal(starts, 0, 'frame loop started before decoded assets');
    const firstResume = renderer._worldResumePromise;
    assetResolvers.shift()(true);
    assert.equal(await firstResume, true);
    assert.equal(starts, 1);
    assert.equal(canvas.width, 640);
    assert.equal(canvas.height, 360);

    renderer.setWorldModeActive(false);
    assert.equal(renderer._worldResourcesSuspended, true);
    assert.equal(canvas.width, 0);
    assert.equal(canvas.height, 0);
    assert.equal(compositorReleaseCalls, 1);

    renderer.setWorldModeActive(true);
    await Promise.resolve();
    const staleResume = renderer._worldResumePromise;
    renderer.setWorldModeActive(false);
    assetResolvers.shift()(true);
    assert.equal(await staleResume, false);
    assert.equal(starts, 1, 'stale asset completion restarted the frame loop');
    assert.equal(renderer._worldResourcesSuspended, true);
    assert.equal(compositorReleaseCalls, 1);
    assert.ok(assets.suspendCalls >= 2);
});

test('AssetManager lazy outline ImageData and fillRect builders match 4-neighbour pixels and discard strips on sheet failure', async () => {
    const previousDocument = globalThis.document;
    const previousImage = globalThis.Image;
    const w = 6;
    const h = 6;
    const mask = new Uint8Array(w * h);
    // Solid 2x2 center block at (2..3, 2..3) plus edge pixel at (0, 0)
    mask[0] = 1;
    mask[2 * w + 2] = 1;
    mask[2 * w + 3] = 1;
    mask[3 * w + 2] = 1;
    mask[3 * w + 3] = 1;

    const expectedPixels = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            if (mask[y * w + x]) continue;
            const n = (y > 0 && mask[(y - 1) * w + x])
                || (y < h - 1 && mask[(y + 1) * w + x])
                || (x > 0 && mask[y * w + (x - 1)])
                || (x < w - 1 && mask[y * w + (x + 1)]);
            if (n) {
                const o = (y * w + x) * 4;
                expectedPixels[o] = 0xf2;
                expectedPixels[o + 1] = 0xd3;
                expectedPixels[o + 2] = 0x6b;
                expectedPixels[o + 3] = 0xff;
            }
        }
    }

    const manager = new AssetManager();
    try {
        // 1. ImageData path produces exact RGBA bytes
        let capturedImageData = null;
        globalThis.document = {
            createElement() {
                return {
                    width: 0,
                    height: 0,
                    getContext() {
                        return {
                            createImageData: (cw, ch) => ({ data: new Uint8ClampedArray(cw * ch * 4), width: cw, height: ch }),
                            putImageData: (imgData) => { capturedImageData = imgData.data; },
                        };
                    },
                };
            },
        };
        manager._bakeOutline(w, h, mask);
        assert.deepEqual(capturedImageData, expectedPixels, 'ImageData outline must match exact 4-neighbour gold pixels');

        // 2. Fallback fillRect path produces identical pixel coverage
        const filled = new Uint8ClampedArray(w * h * 4);
        globalThis.document = {
            createElement() {
                return {
                    width: 0,
                    height: 0,
                    getContext() {
                        return {
                            fillStyle: '',
                            fillRect(rx, ry, rw, rh) {
                                for (let y = ry; y < ry + rh; y++) {
                                    for (let x = rx; x < rx + rw; x++) {
                                        const o = (y * w + x) * 4;
                                        filled[o] = 0xf2;
                                        filled[o + 1] = 0xd3;
                                        filled[o + 2] = 0x6b;
                                        filled[o + 3] = 0xff;
                                    }
                                }
                            },
                        };
                    },
                };
            },
        };
        manager._bakeOutline(w, h, mask);
        assert.deepEqual(filled, expectedPixels, 'fallback fillRect outline must match exact 4-neighbour gold pixels');

        // 3. Concurrent action-strip fetch is discarded cleanly when base character sheet fails
        let stripClosed = 0;
        globalThis.Image = class {
            width = 8;
            height = 2;
            close() { stripClosed++; }
            set src(path) {
                if (!path) return;
                queueMicrotask(() => {
                    if (path.includes('actions.png')) this.onload?.();
                    else this.onerror?.();
                });
            }
        };
        const id = 'agent.test.broken';
        const entry = {
            id,
            actionStrip: { path: 'characters/test/actions.png', cell: 1, groups: { read: { rows: [0, 1] } } },
        };
        manager.manifest = {};
        manager.palettes = {};
        manager._entriesCache = [entry];
        manager._entryById.set(id, entry);
        const origWarn = console.warn;
        console.warn = () => {};
        try {
            assert.equal(await manager.requestCharacterAssets(id), false);
            await new Promise(resolve => setImmediate(resolve));
        } finally {
            console.warn = origWarn;
        }
        assert.equal(manager.getActionStrip(id, { request: false }), null, 'failed base sheet must not retain an orphaned strip');
        assert.equal(stripClosed, 1, 'discarded concurrent action strip must be released');
    } finally {
        manager.dispose();
        globalThis.document = previousDocument;
        globalThis.Image = previousImage;
    }
});

test('AssetManager observes optional strip rejections from launch on both load paths while retaining normal-path errors and cleanup', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const origWarn = console.warn;
    console.warn = () => {};
    const entry = {
        id: 'agent.test.reject',
        materialSidecar: true,
        actionStrip: { path: 'characters/test/actions.png', cell: 1, groups: { read: { rows: [0, 1] } } },
    };

    try {
        // 1. _loadCharacterEntry: base fails AND strip rejects before base settles -> zero unhandledRejection
        {
            const mgr = new AssetManager();
            mgr._loadOptionalImage = async () => {
                await new Promise(resolve => setImmediate(resolve));
                return { img: null, ok: false, reason: 'base failed' };
            };
            mgr._fetchActionStrip = async () => { throw new Error('synthetic strip boom (char failed base)'); };
            try {
                assert.equal(await mgr._loadCharacterEntry(entry, { signal: null, generation: mgr._loadGeneration }), false);
                await new Promise(resolve => setImmediate(resolve));
            } finally {
                mgr.dispose();
            }
        }

        // 2. _loadEntry: base fails (!ok) AND strip rejects -> zero unhandledRejection, base fallback preserved
        {
            const mgr = new AssetManager();
            mgr._loadImage = async () => {
                await new Promise(resolve => setImmediate(resolve));
                return { img: { width: 8, height: 8 }, ok: false };
            };
            mgr._fetchActionStrip = async () => { throw new Error('synthetic strip boom (entry failed base)'); };
            try {
                await mgr._loadEntry(entry, { signal: null, generation: mgr._loadGeneration });
                assert.equal(mgr.missing.has(entry.id), true);
                assert.equal(mgr.getActionStrip(entry.id, { request: false }), null);
                await new Promise(resolve => setImmediate(resolve));
            } finally {
                mgr.dispose();
            }
        }

        // 3. _loadEntry: base rejects (abort) AND strip rejects -> base error rethrows, zero unhandledRejection
        {
            const mgr = new AssetManager();
            mgr._loadImage = async () => {
                await new Promise(resolve => setImmediate(resolve));
                throw new DOMException('Asset load aborted', 'AbortError');
            };
            mgr._fetchActionStrip = async () => { throw new Error('synthetic strip boom (entry aborted)'); };
            try {
                await assert.rejects(
                    mgr._loadEntry(entry, { signal: null, generation: mgr._loadGeneration }),
                    { name: 'AbortError' },
                );
                await new Promise(resolve => setImmediate(resolve));
            } finally {
                mgr.dispose();
            }
        }

        // 4. Normal successful base path retains strip rejection on BOTH _loadCharacterEntry and _loadEntry
        for (const mode of ['character', 'entry']) {
            const mgr = new AssetManager();
            mgr._loadOptionalImage = async () => ({ img: { width: 8, height: 8 }, ok: true, reason: null });
            mgr._loadImage = async () => ({ img: { width: 8, height: 8 }, ok: true });
            mgr._fetchActionStrip = async () => { throw new Error(`strip error retained (${mode})`); };
            try {
                const call = mode === 'character'
                    ? mgr._loadCharacterEntry(entry, { signal: null, generation: mgr._loadGeneration })
                    : mgr._loadEntry(entry, { signal: null, generation: mgr._loadGeneration });
                await assert.rejects(call, new RegExp(`strip error retained \\(${mode}\\)`));
            } finally {
                mgr.dispose();
            }
        }

        // 5. Companion rejection inside _fetchActionStrip releases already-loaded strip albedo
        {
            const mgr = new AssetManager();
            mgr._materialDecodedLoaded = true;
            let closedAlbedo = 0;
            let closedEmissive = 0;
            mgr._loadOptionalImage = async (path) => {
                if (path.endsWith('actions.png')) {
                    return { img: { width: 8, height: 2, close() { closedAlbedo++; } }, ok: true, reason: null };
                }
                if (path.endsWith('.emissive.png')) {
                    await new Promise(resolve => setImmediate(resolve));
                    return { img: { width: 8, height: 2, close() { closedEmissive++; } }, ok: true };
                }
                throw new Error('synthetic companion failure');
            };
            try {
                await assert.rejects(
                    mgr._fetchActionStrip({ ...entry, emissiveSidecar: true }, { signal: null, generation: mgr._loadGeneration }),
                    /synthetic companion failure/,
                );
                assert.equal(closedEmissive, 1, 'release a companion that arrived after its sibling failed');
                assert.equal(closedAlbedo, 1, 'strip albedo must be released when companion load throws');
            } finally {
                mgr.dispose();
            }
        }

        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(unhandled, [], 'no unhandledRejection may escape optional strip background paths');
    } finally {
        process.off('unhandledRejection', onUnhandled);
        console.warn = origWarn;
    }
});

test('App._retryVillage accepts a roster-bearing ws:update during the retry wait without falling back to REST 503', async (t) => {
    const { App } = await import('../../claudeville/src/presentation/App.js');
    const { initialVillageState, VillagePhase } = await import('../../claudeville/src/application/VillageState.js');
    const previousWindow = globalThis.window;
    const timers = new Map();
    let nextTimer = 1;
    globalThis.window = {
        setTimeout: (fn) => {
            const id = nextTimer++;
            timers.set(id, fn);
            return id;
        },
        clearTimeout: (id) => { timers.delete(id); },
    };
    t.after(() => { globalThis.window = previousWindow; });

    const { reduceVillageState } = await import('../../claudeville/src/application/VillageState.js');
    let restCalled = 0;
    const app = Object.assign(Object.create(App.prototype), {
        _destroyed: false,
        _bootController: null,
        _bootState: 'ready',
        villageState: initialVillageState(),
        _wsSnapshotGeneration: 0,
        world: { agents: new Map() },
        dataSource: {
            getProviders: async () => [{ id: 'claude', health: 'healthy', sessions: 1 }],
            getSessions: async () => {
                restCalled += 1;
                const err = new Error('HTTP 503');
                err.status = 503;
                throw err;
            },
        },
        wsClient: {
            connect() {
                queueMicrotask(() => {
                    app._wsSnapshotGeneration += 1;
                    app._dispatchVillage({
                        type: 'snapshot',
                        source: 'websocket',
                        agentCount: 1,
                        at: Date.now(),
                        scanning: false,
                        staleAt: null,
                    });
                    eventBus.emit('ws:update', { sessions: [{ sessionId: 'live-1' }], teams: [] });
                });
            },
            disconnect() {},
        },
        sessionWatcher: null,
        agentManager: { handleWebSocketMessage() {} },
        topBar: null,
        sidebar: null,
        renderer: {},
        dashboardRenderer: null,
        activityPanel: null,
        _renderVillageSurfaces() {},
    });
    app._dispatchVillage = function (action) {
        this.villageState = reduceVillageState(this.villageState, action);
    };

    await app._retryVillage();
    assert.equal(restCalled, 0, 'roster-bearing ws:update must satisfy retry wait without triggering REST fallback');
    assert.equal(app.villageState.phase, VillagePhase.READY_LIVE);
    assert.equal(timers.size, 0, 'retry wait timer must be cleared');
});

test('TopBar schedules a refresh at the scan grace deadline and cancels it when scanning completes', async (t) => {
    const { TopBar } = await import('../../claudeville/src/presentation/shared/TopBar.js');
    const {
        initialVillageState,
        reduceVillageState,
        LinkState,
        SCAN_STALE_GRACE_MS,
    } = await import('../../claudeville/src/application/VillageState.js');

    let now = 10_000;
    t.mock.method(Date, 'now', () => now);
    const scheduled = [];
    const cleared = [];
    let nextId = 1;
    t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
        const id = nextId++;
        scheduled.push({ id, fn, delay });
        return id;
    });
    t.mock.method(globalThis, 'clearTimeout', (id) => {
        cleared.push(id);
    });

    const classes = new Set();
    const chip = {
        textContent: '',
        classList: {
            toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
        },
    };
    const liveEl = { textContent: '' };
    let state = reduceVillageState(initialVillageState(), {
        type: 'providers',
        providers: [{ id: 'claude', health: 'healthy', sessions: 1 }],
    });
    state = reduceVillageState(state, { type: 'link', state: LinkState.LIVE, lastMessageAt: now, stale: false });
    state = reduceVillageState(state, {
        type: 'snapshot',
        source: 'websocket',
        agentCount: 1,
        at: now,
        scanning: true,
        staleAt: now,
    });

    const bar = Object.assign(Object.create(TopBar.prototype), {
        _destroyed: false,
        _villageState: state,
        _staleTimer: null,
        _staleTimerDueAt: 0,
        _connectionAnnouncementKey: null,
        _connectionLiveEl: liveEl,
        stripProfile: false,
        els: { connection: chip },
        _renderConnectionDetails() {},
    });

    bar._renderConnection(now);
    assert.equal(chip.textContent, 'LIVE');
    assert.equal(classes.has('topbar__conn--stale'), false);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, SCAN_STALE_GRACE_MS + 1);

    // A heartbeat during a slow scan neither flashes the warning nor pushes
    // the original deadline into the future.
    now += 18_000;
    bar._villageState = reduceVillageState(bar._villageState, { type: 'link', lastMessageAt: now });
    bar._renderConnection(now);
    assert.equal(chip.textContent, 'LIVE');
    assert.equal(liveEl.textContent, 'Connection LIVE');
    assert.equal(scheduled.length, 1);
    now += SCAN_STALE_GRACE_MS - 18_000 + 50;
    scheduled[0].fn();
    assert.equal(chip.textContent, 'STALE / last seen 30s ago');
    assert.equal(classes.has('topbar__conn--stale'), true);
    assert.equal(scheduled.length, 2);
    assert.equal(scheduled[1].delay, 1000);

    // When the scan completes, the chip returns to LIVE and cancels the timer.
    bar._villageState = reduceVillageState(bar._villageState, {
        type: 'snapshot',
        source: 'websocket',
        agentCount: 1,
        at: now,
        scanning: false,
        staleAt: null,
    });
    bar._renderConnection(now);
    assert.equal(chip.textContent, 'LIVE');
    assert.equal(classes.has('topbar__conn--stale'), false);
    assert.equal(cleared.includes(scheduled[1].id), true);
    assert.equal(bar._staleTimer, null);

    // A delayed ping can resolve without any new session snapshot.
    bar._villageState = reduceVillageState(bar._villageState, {
        type: 'link', stale: true, lastErrorCode: 'link-silent', lastMessageAt: now,
    });
    now += 18_000;
    bar._renderConnection(now);
    assert.equal(chip.textContent, 'LIVE');
    assert.equal(scheduled[2].delay, 12_001);
    bar._villageState = reduceVillageState(bar._villageState, {
        type: 'link', stale: false, lastErrorCode: null, lastMessageAt: now,
    });
    bar._renderConnection(now);
    assert.equal(cleared.includes(scheduled[2].id), true);
    assert.equal(bar._staleTimer, null);
    assert.equal(liveEl.textContent, 'Connection LIVE');
});

test('WebSocket init seeds the village silently and only later arrivals announce joins', async t => {
    const app = await shell(t);
    const { NotificationService } = await import('../../claudeville/src/application/NotificationService.js');
    const show = t.mock.fn();
    const notifications = new NotificationService({ show });
    t.after(() => notifications.destroy());
    app.agentManager = new AgentManager(app.world, null);
    t.after(() => app.agentManager.stop());
    app._bindVillageObservations();
    const sessions = [{ sessionId: 'first', name: 'Ada', status: 'active' }];
    eventBus.emit('ws:init', { sessions });
    assert.equal(app.world.agents.size, 1);
    assert.equal(show.mock.callCount(), 0);
    eventBus.emit('ws:update', { sessions: [...sessions, { sessionId: 'next', name: 'Ben', status: 'active' }] });
    assert.equal(show.mock.callCount(), 1);
});

test('pre-scan provider health refreshes once when a snapshot finishes scanning', async t => {
    const app = await shell(t);
    let reads = 0;
    app.dataSource = { getProviders: async () => [{ id: 'cli', health: ++reads === 1 ? 'unavailable' : 'healthy' }] };
    app._readInitialSnapshot = async () => {
        app._dispatchVillage({ type: 'snapshot', scanning: true });
        return { ok: true };
    };
    await app._syncVillageSources();
    assert.equal(reads, 1);
    app._dispatchVillage({ type: 'snapshot', scanning: false });
    app._dispatchVillage({ type: 'snapshot', scanning: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2);
    assert.equal(app.villageState.providers[0].health, 'healthy');
});

test('a newer modal wins over deferred CSS clicks and a slow Chronicle import', async t => {
    const app = await shell(t);
    app.modal = Object.assign(Object.create(Modal.prototype), { _requestVersion: 0 });
    const css = Promise.withResolvers();
    const previous = globalThis.document;
    globalThis.document = new EventTarget();
    t.after(() => { globalThis.document = previous; });
    app._stylesheetLoaded = () => false;
    app._ensureStylesheet = () => css.promise;
    app._bindDeferredModalCss();
    const clicks = [];
    for (const id of ['version', 'settings']) {
        const target = { isConnected: true, setAttribute() {}, removeAttribute() {}, click: () => clicks.push(id) };
        app._onDeferredModalIntent({ type: 'click', target: { closest: () => target }, preventDefault() {}, stopImmediatePropagation() {} });
    }
    css.resolve();
    await css.promise;
    assert.deepEqual(clicks, ['settings']);
    const load = Promise.withResolvers();
    app._chroniclePanelLoadPromise = load.promise;
    const pending = app._openChroniclePanel();
    app.modal.beginRequest();
    load.resolve({ open: () => clicks.push('chronicle') });
    await pending;
    assert.deepEqual(clicks, ['settings']);
});

test('Escape respects the modal and strip shortcuts never uncollapse search or mount activity', async t => {
    const app = await shell(t);
    app.modal = { isOpen: () => true };
    app.sidebar = { clearFilter: t.mock.fn(), focusSearch: t.mock.fn() };
    app._bindGlobalKeyboardNavigation();
    const press = key => app._onGlobalKeydown({ key, ctrlKey: key === 'k', preventDefault: assert.fail });
    press('Escape');
    assert.equal(app.sidebar.clearFilter.mock.callCount(), 0);
    app.modal = null;
    app.stripProfile = true;
    press('/');
    press('k');
    assert.equal(app.sidebar.focusSearch.mock.callCount(), 0);
    app._loadActivityPanel = assert.fail;
    app._bindDeferredActivityPanel();
    const framed = [];
    app.renderer = { stripProfile: true, frameWorldAgent: id => framed.push(id) };
    for (const id of ['a', 'b']) app.world.agents.set(id, { id, status: 'errored', statusSince: id === 'a' ? 1 : 2 });
    eventBus.emit('agent:selected', app.world.agents.get('a'));
    for (let i = 0; i < 3; i++) app._frameAttention();
    assert.deepEqual(framed, ['a', 'b', 'a']);
});

test('a Retold rewind replaces Harbor traffic when in-place reset is unavailable', async t => {
    const app = await shell(t);
    const { HarborTraffic } = await import('../../claudeville/src/presentation/character-mode/HarborTraffic.js');
    const previous = new HarborTraffic();
    previous.reset = undefined;
    previous.setMotionScale(0);
    previous.state.commitReplayFloors.set('future', 9000);
    const renderer = { harborTraffic: previous, chronicleMonuments: { harbor: previous }, theatreMode: true };
    t.after(() => renderer.harborTraffic.dispose());
    const updates = [];
    t.after(eventBus.on('harbor:updated', repos => updates.push(repos)));
    app._resetRetoldHarbor(renderer, HarborTraffic);
    assert.equal(previous._disposed, true);
    assert.notEqual(renderer.harborTraffic, previous);
    assert.equal(renderer.chronicleMonuments.harbor, renderer.harborTraffic);
    assert.equal(renderer.harborTraffic.motionScale, 0);
    assert.equal(renderer.harborTraffic.state.commitReplayFloors.size, 0);
    assert.deepEqual(updates, [[]]);
});

test('ActivityPanel LIVE empty state checks visible token/cost rows, throttles pin compare fetches, and preserves live snapshot on stale detail fallback', async (t) => {
    const { MiniElement } = await import('./support/dashboard-folio-dom.mjs');
    const { sessionDetailsService } = await import('../../claudeville/src/presentation/shared/SessionDetailsService.js');
    sessionDetailsService.clear();
    t.after(() => sessionDetailsService.clear());

    // 1. LIVE tab empty state checks !panelTokenGrid.hidden || !panelCostRow.hidden (with non-empty cost).
    const costSec = new MiniElement('section');
    costSec.dataset.section = 'cost-tokens';
    const livePanel = new MiniElement('div');
    livePanel.append(costSec);
    const liveBtn = new MiniElement('button');
    const tokenGrid = new MiniElement('div');
    const costRow = new MiniElement('div');
    const estCost = new MiniElement('span');
    const noUsage = new MiniElement('div');
    noUsage.hidden = true;
    const panel = Object.assign(Object.create(ActivityPanel.prototype), {
        _tabPanels: { live: livePanel },
        _tabButtons: { live: liveBtn },
        _tabEmptyEls: {},
        dom: { panelTokenGrid: tokenGrid, panelCostRow: costRow, panelEstCost: estCost, panelNoUsage: noUsage },
    });
    tokenGrid.hidden = false;
    costRow.hidden = false;
    panel._syncTabEmptyStates();
    assert.equal(liveBtn.dataset.empty, 'false', 'visible token grid populates LIVE tab even with hidden panelNoUsage');

    tokenGrid.hidden = true;
    costRow.hidden = true;
    panel._syncTabEmptyStates();
    assert.equal(liveBtn.dataset.empty, 'true', 'hidden token grid and hidden cost row mark LIVE tab empty');

    costRow.hidden = false;
    estCost.classList.remove('activity-panel__stat-value--empty');
    panel._syncTabEmptyStates();
    assert.equal(liveBtn.dataset.empty, 'false', 'visible measured cost row populates LIVE tab');

    // 2. _schedulePinCompareRefresh throttles rapid bursts to 200 ms.
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
    let refreshCalls = 0;
    const throttled = Object.assign(Object.create(ActivityPanel.prototype), {
        _destroyed: false,
        _pinRefreshTimer: null,
        _pinRefreshAt: -Infinity,
        _pinRefreshFetchPending: false,
        _refreshPinCompare({ fetch }) {
            refreshCalls++;
            this._pinRefreshAt = Date.now();
            assert.equal(fetch, true);
        },
    });
    throttled._schedulePinCompareRefresh({ fetch: true });
    throttled._schedulePinCompareRefresh({ fetch: true });
    throttled._schedulePinCompareRefresh({ fetch: true });
    assert.equal(refreshCalls, 1, 'leading update refreshes immediately');
    t.mock.timers.tick(199);
    assert.equal(refreshCalls, 1, 'burst stays coalesced within 200 ms');
    t.mock.timers.tick(1);
    assert.equal(refreshCalls, 2, 'trailing update fires after 200 ms');
    throttled._cancelPinCompareRefresh();

    // 3. Failed detail refresh after snapshot move preserves live snapshot tokenUsage/lastPrompt/todos while showing STALE badge.
    let fail = false;
    t.mock.method(globalThis, 'fetch', async () => {
        if (fail) return { ok: false, status: 503 };
        return {
            ok: true,
            json: async () => ({
                toolHistory: [{ ts: 1, tool: 'Bash', detail: 'npm test' }],
                messages: [{ ts: 1, role: 'assistant', text: 'cached msg' }],
                tokenUsage: { input: 10, output: 5 },
                lastPrompt: 'stale prompt',
                todos: [{ content: 'stale todo', status: 'pending' }],
            }),
        };
    });
    const agent = {
        id: 'stale-preserve-1',
        provider: 'claude',
        projectPath: '/repo/demo',
        lastSessionActivity: 1_000,
        status: 'working',
        tokens: { input: 10, output: 5 },
        lastPrompt: 'stale prompt',
        todos: [{ content: 'stale todo', status: 'pending' }],
    };
    await sessionDetailsService.fetchSessionDetail(agent);
    agent.lastSessionActivity = 5_000;
    agent.tokens = { input: 999, output: 111 };
    agent.lastPrompt = 'live newer prompt';
    agent.todos = [{ content: 'live todo', status: 'in_progress' }];
    fail = true;

    const renderedUsage = [];
    const renderedPromptPlan = [];
    const freshnessEl = new MiniElement('div');
    const detailPanel = Object.assign(Object.create(ActivityPanel.prototype), {
        currentAgent: agent,
        _destroyed: false,
        _heldDepartedId: null,
        _detailFetchSeq: 0,
        _detailTurns: new WeakMap(),
        _detailFreshnessEl: freshnessEl,
        _causalWaterfallToolHistory: [],
        _renderNarration() {},
        _updateJourney() {},
        _updateHarborLog() {},
        _updateMessageEdges() {},
        _updateCausalWaterfall() {},
        _renderToolHistory() {},
        _renderMessages() {},
        _setClosedTurnDetail() {},
        _renderUsage(usage, opts) { renderedUsage.push({ usage, opts }); },
        _renderTokenUsage(usage) { renderedUsage.push({ usage, opts: null }); },
        _updatePromptPlan(target) { renderedPromptPlan.push({ lastPrompt: target.lastPrompt, todos: target.todos }); },
        _syncTabEmptyStates() {},
    });
    await detailPanel._fetchDetail();
    assert.equal(freshnessEl.hidden, false, 'STALE freshness badge is shown');
    assert.match(freshnessEl.textContent, /^Cached · updated /);
    assert.equal(renderedUsage.at(-1).usage.totalInput, 999, 'live snapshot tokens are preserved');
    assert.equal(renderedUsage.at(-1).opts?.fromSnapshot, true);
    assert.deepEqual(renderedPromptPlan.at(-1), {
        lastPrompt: 'live newer prompt',
        todos: [{ content: 'live todo', status: 'in_progress' }],
    });
});

test('PostcardStudio guards status and control updates when destroyed mid-await', async () => {
    const { PostcardStudio } = await import('../../claudeville/src/presentation/shared/PostcardStudio.js');
    let releaseStrike;
    let statusCalls = 0;
    let syncCalls = 0;
    const studio = Object.assign(Object.create(PostcardStudio.prototype), {
        _destroyed: false,
        _busy: false,
        _recording: false,
        _selectedPlate: null,
        crop: '16:9',
        border: 'none',
        documentRef: null,
        getRenderer: () => ({}),
        _strike: () => new Promise(resolve => { releaseStrike = resolve; }),
        _setStatus() { statusCalls++; },
        _syncControls() { syncCalls++; },
    });
    const pending = studio.savePng();
    assert.equal(statusCalls, 1);
    assert.equal(syncCalls, 1);
    studio._destroyed = true;
    releaseStrike({ ok: true, fileName: 'card.png' });
    assert.equal(await pending, null);
    assert.equal(statusCalls, 1, 'post-destroy await does not update status');
    assert.equal(syncCalls, 1, 'post-destroy finally does not touch controls');
});
