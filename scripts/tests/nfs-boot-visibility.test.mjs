import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { NotificationService } from '../../claudeville/src/application/NotificationService.js';
import { VillagePhase } from '../../claudeville/src/application/VillageState.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';

function install(t, key, value) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
        if (original) Object.defineProperty(globalThis, key, original);
        else delete globalThis[key];
    });
}

async function shell(t) {
    let app;
    t.after(() => {
        app?.dashboardRenderer?.destroy();
        for (const off of app?._eventUnsubscribers || []) off();
    });
    const location = new URL('http://localhost:4000/');
    install(t, 'window', Object.assign(new EventTarget(), { location }));
    install(t, 'location', location);
    install(t, 'document', Object.assign(new EventTarget(), { getElementById: () => null }));
    const { App } = await import('../../claudeville/src/presentation/App.js');
    app = new App();
    app._renderVillageSurfaces = () => {};
    return app;
}

test('roster bursts fold at the outer batch boundary and small changes keep names and order', t => {
    const notices = [];
    const service = new NotificationService({ show: (...args) => notices.push(args) });
    t.after(() => service.destroy());
    const burst = () => {
        for (let i = 0; i < 100; i++) eventBus.emit('agent:added', { name: String(i) });
    };
    eventBus.runBatch(burst);
    assert.equal(notices.length, 0, 'initial roster stays silent');
    eventBus.emit('village:state', { link: { lastSnapshotAt: 1 } });
    eventBus.runBatch(burst);
    t.diagnostic(`100 joins produced ${notices.length} toast(s)`);
    assert.deepEqual(notices.splice(0), [['100 agents joined the village', 'info']]);
    eventBus.runBatch(() => {
        eventBus.runBatch(() => {
            for (const name of ['Ada', 'Ben', 'Cam']) eventBus.emit('agent:removed', { name });
        });
        assert.equal(notices.length, 0);
        eventBus.emit('agent:added', { name: 'Dee' });
    });
    assert.deepEqual(notices.splice(0), [['1 agent joined, 3 left the village', 'info']]);
    eventBus.runBatch(() => {
        eventBus.emit('agent:removed', { name: 'Ada' });
        eventBus.emit('agent:added', { name: 'Ben' });
    });
    assert.deepEqual(notices.splice(0), [['Ada left the village', 'info'], ['Ben joined the village', 'info']]);
    eventBus.emit('agent:added', { name: 'Cam' });
    assert.deepEqual(notices, [['Cam joined the village', 'info']]);
});

test('urgent arrivals and connection errors stay immediate, and teardown discards queued news', () => {
    const notices = [];
    const service = new NotificationService({ show: (...args) => notices.push(args) });
    eventBus.emit('village:state', { link: { lastSnapshotAt: 1 } });
    eventBus.emit('ws:connected');
    eventBus.runBatch(() => {
        for (const name of ['Ada', 'Ben', 'Cam']) eventBus.emit('agent:removed', { name });
        eventBus.emit('agent:added', { name: 'Dee', status: 'waiting_on_user', waitReason: 'approval' });
        eventBus.emit('agent:added', { name: 'Eve', status: 'errored' });
        eventBus.emit('ws:disconnected');
        service.destroy();
        assert.deepEqual(notices, [
            ['Dee joined the village', 'info'], ['Eve joined the village', 'info'],
            ['Server disconnected, retrying...', 'error'],
        ]);
    });
    assert.equal(notices.length, 3);
});

test('REST deadlines cover session and fallback reads without losing caller cancellation', async t => {
    await shell(t);
    const { ClaudeDataSource } = await import('../../claudeville/src/infrastructure/ClaudeDataSource.js');
    const data = new ClaudeDataSource();
    const deadline = new AbortController();
    const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const caller = new AbortController();
    const sessions = data.getSessions({ signal: caller.signal });
    const teams = data.getTeams();
    assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [8000, 8000]);
    deadline.abort(new DOMException('Timed out', 'TimeoutError'));
    await assert.rejects(sessions, { name: 'TimeoutError' });
    assert.deepEqual(await teams, []);
    assert.equal(caller.signal.aborted, false);

    timeout.mock.mockImplementation(() => new AbortController().signal);
    const providers = data.getProviders({ signal: caller.signal, rejectOnError: true });
    caller.abort();
    await assert.rejects(providers, { name: 'AbortError' });
});

test('visibility return reuses all three backings unless the viewport changed, context restore still forces resize', async t => {
    const app = await shell(t);
    install(t, 'ResizeObserver', class { observe() {} });
    const surfaces = ['worldCanvas', 'worldFxCanvas', 'worldOverlayCanvas'].map(id =>
        Object.assign(new EventTarget(), { id, style: {}, getContext: () => ({}) }));
    const container = { clientWidth: 1280, clientHeight: 720, querySelector: sel => surfaces.find(s => sel === '#' + s.id) };
    surfaces[0].parentElement = container;
    document.getElementById = id => surfaces.find(s => s.id === id);
    const resize = t.mock.fn();
    app.renderer = { gpuWorld: { resize }, resumeFromVisibility: t.mock.fn() };
    app._bindResize();
    let writes = 0;
    for (const surface of surfaces) {
        let width = surface.width;
        Object.defineProperty(surface, 'width', { get: () => width, set: value => { writes++; width = value; } });
    }
    document.visibilityState = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    document.visibilityState = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    t.diagnostic(`Same-size return rewrote ${writes} canvases and resized GPU ${resize.mock.callCount() - 1} time(s)`);
    assert.equal(writes, 0);
    assert.equal(resize.mock.callCount(), 1);
    assert.deepEqual(app.renderer.resumeFromVisibility.mock.calls[0].arguments, [{ active: true }]);
    container.clientWidth += 40;
    document.dispatchEvent(new Event('visibilitychange'));
    assert.equal(writes, 3);
    assert.equal(resize.mock.callCount(), 2);
    surfaces[0].dispatchEvent(new Event('contextrestored'));
    assert.equal(writes, 6);
    assert.equal(resize.mock.callCount(), 3);
});

test('World boots with providers pending and Dashboard construction waits for the first visit', async t => {
    const app = await shell(t);
    install(t, 'requestAnimationFrame', fn => queueMicrotask(fn));
    const providers = Promise.withResolvers();
    app.dataSource = { getProviders: () => providers.promise };
    app.world = { agents: new Map() };
    app.assets = { prepareMetadata: async () => {}, load: async () => {} };
    app.sessionWatcher = {};
    app._terrainArtifactBoot = {};
    app._getRendererModule = async () => ({});
    app._loadRenderer = t.mock.fn();
    app._ensureStylesheet = async () => {};
    app._loadYamlParser = async () => {};
    for (const key of ['_stampStatusCssVars', '_ensureBootStatus', '_bootFoundation', '_bindResize',
        '_bindAgentFollow', '_bindDeepLink', '_applyDeepLink', '_applyI18n']) app[key] = () => {};
    app._readInitialSnapshot = async () => {
        app._dispatchVillage({ type: 'snapshot', agentCount: 1, source: 'websocket' });
        return { ok: true, source: 'websocket' };
    };
    const boot = app._bootOnce();
    const { DashboardRenderer } = await import('../../claudeville/src/presentation/dashboard-mode/DashboardRenderer.js');
    await nextTurn();
    const mounts = app._loadRenderer.mock.callCount();
    const dashboards = Number(Boolean(app.dashboardRenderer));
    t.diagnostic(`While providers pending, World mounts = ${mounts}, Dashboard instances = ${dashboards}`);
    providers.resolve([{ id: 'cli', health: 'healthy' }]);
    assert.equal(await boot, app);
    await nextTurn();
    assert.equal(mounts, 1);
    assert.equal(dashboards, 0);
    assert.equal(app.villageState.phase, VillagePhase.READY_LIVE);
    assert.equal(app.dashboardRenderer, null);
    app._selectedAgentId = 'Ada';
    const render = t.mock.method(DashboardRenderer.prototype, 'render', () => {});
    app.modeManager = { getCurrentMode: () => 'dashboard' };
    app._bindDeferredDashboard();
    eventBus.emit('mode:changed', 'dashboard');
    assert.ok(app._dashboardLoadPromise);
    await app._loadDashboard();
    const dashboard = app.dashboardRenderer;
    assert.equal(render.mock.callCount(), 1);
    assert.equal(dashboard.active, true);
    assert.equal(dashboard.selection.selectedId, 'Ada');
    assert.equal(await app._loadDashboard(), true);
    assert.equal(app.dashboardRenderer, dashboard);
});

test('a late provider response cannot overwrite a successful retry', async t => {
    const app = await shell(t);
    const first = Promise.withResolvers();
    app.dataSource = { getProviders: () => first.promise };
    app._readInitialSnapshot = async () => {
        app._dispatchVillage({ type: 'snapshot', agentCount: 1 });
        return { ok: true };
    };
    await app._syncVillageSources();
    app.dataSource.getProviders = async () => [{ id: 'cli', health: 'healthy' }];
    await app._syncVillageSources();
    first.resolve([{ id: 'cli', health: 'degraded' }]);
    await nextTurn();
    assert.equal(app.villageState.phase, VillagePhase.READY_LIVE);
    assert.equal(app.villageState.providers[0].health, 'healthy');
});

test('an early module import boots once at DOM readiness without waiting for window load', async t => {
    await shell(t);
    document.readyState = 'loading';
    const { App } = await import('../../claudeville/src/presentation/App.js?early-import');
    const boot = t.mock.method(App.prototype, 'boot', () => {});
    assert.equal(window.__claudeVilleApp, undefined);
    document.readyState = 'interactive';
    document.dispatchEvent(new Event('DOMContentLoaded'));
    assert.ok(window.__claudeVilleApp instanceof App);
    assert.equal(boot.mock.callCount(), 1);
    window.dispatchEvent(new Event('load'));
    assert.equal(boot.mock.callCount(), 1);
});
