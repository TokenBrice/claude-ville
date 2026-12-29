import assert from 'node:assert/strict';
import test from 'node:test';

import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { VillagePhase, initialVillageState } from '../../claudeville/src/application/VillageState.js';
import { HARBOR_FOCUS_FLEET_EVENT } from '../../claudeville/src/presentation/shared/HarborLedger.js';
import { buildTapestryCast, resolveTapestryCastBusts } from '../../claudeville/src/presentation/TapestryExport.js';
import { bootFailureCode, createVillageBootSurfaces } from '../../claudeville/src/presentation/VillageBootSurfaces.js';
import {
    bindGlobalKeyboardNavigation,
    initReadControl,
    openWorld,
} from '../../claudeville/src/presentation/WorldShellControls.js';
import {
    bindWorldCanvasHost,
    initWorldFrameRecovery,
    initWorldReveal,
    installPerfDebugHelpers,
} from '../../claudeville/src/presentation/WorldCanvasHost.js';

function install(t, key, value) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
        if (original) Object.defineProperty(globalThis, key, original);
        else delete globalThis[key];
    });
}

class MiniNode extends EventTarget {
    constructor(tag = 'div') {
        super();
        this.tagName = tag.toUpperCase();
        this.id = '';
        this.className = '';
        this.textContent = '';
        this.hidden = false;
        this.disabled = false;
        this.style = {};
        this.dataset = {};
        this.attrs = new Map();
        this.children = [];
        this.parentElement = null;
        this.classList = {
            _set: new Set(),
            add: (name) => this.classList._set.add(name),
            remove: (name) => this.classList._set.delete(name),
            contains: (name) => this.classList._set.has(name),
        };
    }

    get isConnected() {
        return Boolean(this.parentElement);
    }

    get lastElementChild() {
        return this.children.at(-1) || null;
    }

    append(...nodes) {
        for (const node of nodes) {
            if (!node) continue;
            if (node.parentElement) node.remove();
            node.parentElement = this;
            this.children.push(node);
        }
    }

    appendChild(node) {
        this.append(node);
        return node;
    }

    replaceChildren(...nodes) {
        for (const child of this.children.splice(0)) child.parentElement = null;
        this.append(...nodes);
    }

    remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
    }

    setAttribute(name, value) {
        this.attrs.set(name, String(value));
    }

    getAttribute(name) {
        return this.attrs.has(name) ? this.attrs.get(name) : null;
    }

    removeAttribute(name) {
        this.attrs.delete(name);
    }

    querySelector(selector) {
        const match = (node) => {
            if (selector.startsWith('#')) return node.id === selector.slice(1);
            if (selector.startsWith('.')) return node.className.split(/\s+/).includes(selector.slice(1));
            return false;
        };
        for (const child of this.children) {
            if (match(child)) return child;
            const nested = child.querySelector(selector);
            if (nested) return nested;
        }
        return null;
    }
}

test('bootFailureCode maps known errors and falls back cleanly', () => {
    assert.equal(bootFailureCode(null, 'custom'), 'custom');
    assert.equal(bootFailureCode({ code: 'assets-failed' }), 'assets-failed');
    assert.equal(bootFailureCode({ name: 'AbortError' }), 'aborted');
    assert.equal(bootFailureCode(new Error('Failed to fetch')), 'network-failed');
    assert.equal(bootFailureCode(new Error('HTTP 503 unavailable')), 'server-error');
    assert.equal(bootFailureCode(new Error('HTTP 404 missing')), 'request-failed');
    assert.equal(bootFailureCode(new Error('sprite manifest invalid')), 'assets-failed');
    assert.equal(bootFailureCode(new Error('renderer init error')), 'renderer-failed');
    assert.equal(bootFailureCode(new Error('something else'), 'providers-failed'), 'providers-failed');
});

test('VillageBootSurfaces renders boot/empty states and disposes all DOM nodes and listeners', t => {
    const body = new MiniNode('body');
    const worldEmpty = new MiniNode('div');
    worldEmpty.id = 'worldEmpty';
    const worldTitle = new MiniNode('h2');
    worldTitle.className = 'world-empty__title';
    const worldCopy = new MiniNode('p');
    worldCopy.className = 'world-empty__copy';
    worldEmpty.append(worldTitle, worldCopy);
    body.append(worldEmpty);

    const byId = new Map([['worldEmpty', worldEmpty]]);
    const doc = Object.assign(new EventTarget(), {
        body,
        createElement: (tag) => new MiniNode(tag),
        getElementById: (id) => byId.get(id) || body.querySelector(`#${id}`),
        querySelector: () => null,
        documentElement: { dataset: {} },
    });
    const location = new URL('http://localhost/');
    install(t, 'document', doc);
    install(t, 'location', location);
    install(t, 'window', Object.assign(new EventTarget(), { location }));

    let state = { ...initialVillageState(), phase: VillagePhase.FAILED, failureCode: 'server-error' };
    let retries = 0;
    let switchedTo = null;
    const beforeListeners = new Map([...eventBus.listeners.entries()].map(([k, v]) => [k, v.size]));

    const surfaces = createVillageBootSurfaces({
        getState: () => state,
        getWorld: () => ({ agents: new Map() }),
        getMode: () => 'character',
        switchMode: (mode) => { switchedTo = mode; },
        getSimulator: () => null,
        isStripProfile: () => false,
        isDestroyed: () => false,
        isRetrying: () => false,
        onRetry: () => { retries++; },
        onDispatchSnapshot: () => {},
        onScheduleRender: () => {},
        onRenderRequested: () => surfaces.render(),
    });
    t.after(() => surfaces.dispose());

    surfaces.ensureBootStatus();
    surfaces.bindWorldEmptyState();
    assert.equal(worldEmpty.hidden, false);
    assert.equal(worldTitle.textContent, 'THE VILLAGE DID NOT OPEN');
    const action = doc.getElementById('bootAction');
    assert.ok(action);
    assert.equal(action.style.display, '');
    action.dispatchEvent(new Event('click'));
    assert.equal(retries, 1);

    surfaces.setRetryDisabled(true);
    assert.equal(action.disabled, true);
    surfaces.setRetryDisabled(false);
    assert.equal(action.disabled, false);

    eventBus.emit(HARBOR_FOCUS_FLEET_EVENT, {});
    assert.equal(switchedTo, 'character');

    state = { ...initialVillageState(), phase: VillagePhase.READY_LIVE, agentCount: 2 };
    surfaces.render();
    assert.equal(worldEmpty.hidden, true);
    assert.equal(doc.getElementById('bootStatusWrap').hidden, true);

    surfaces.dispose();
    assert.equal(doc.getElementById('bootStatusWrap'), null);
    assert.equal(doc.getElementById('bootStatusAnnouncement'), null);
    for (const [name, set] of eventBus.listeners.entries()) {
        assert.equal(set.size, beforeListeners.get(name) || 0, `leaked listener on ${name}`);
    }
});

test('WorldShellControls read control, global keydown, and openWorld honor lifecycle disposers', t => {
    const readButton = new MiniNode('button');
    readButton.id = 'worldRead';
    const doc = Object.assign(new EventTarget(), {
        getElementById: (id) => (id === 'worldRead' ? readButton : null),
    });
    const win = new EventTarget();
    install(t, 'document', doc);
    install(t, 'window', win);

    const readModes = [];
    const renderer = {
        setReadMode: (on) => readModes.push(on),
        stripProfile: false,
        cameraDirector: { setAmbient: t.mock.fn() },
        camera: { capturePose: () => ({ x: 1 }), centerOnMap: t.mock.fn() },
        playOpeningShot: t.mock.fn(),
        frameContent: t.mock.fn(),
    };

    const disposeRead = initReadControl({ getRenderer: () => renderer });
    readButton.dispatchEvent(Object.assign(new Event('pointerdown', { cancelable: true }), { button: 0 }));
    assert.deepEqual(readModes, [true]);
    assert.equal(readButton.getAttribute('aria-pressed'), 'true');
    eventBus.emit('mode:changed', 'dashboard');
    assert.deepEqual(readModes, [true, false]);
    disposeRead();
    readButton.dispatchEvent(Object.assign(new Event('pointerdown', { cancelable: true }), { button: 0 }));
    assert.deepEqual(readModes, [true, false], 'disposed read control ignores further events');

    let focused = 0;
    const nav = bindGlobalKeyboardNavigation({
        getModal: () => null,
        getTopBar: () => null,
        getSidebar: () => ({ focusSearch: () => { focused++; }, clearFilter: () => false }),
        getRenderer: () => null,
        isStripProfile: () => false,
    });
    win.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: '/' }));
    assert.equal(focused, 1);
    nav.dispose();
    win.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: '/' }));
    assert.equal(focused, 1, 'disposed keyboard navigation ignores further keydowns');

    openWorld(renderer, null);
    assert.equal(renderer.frameContent.mock.callCount(), 1);
    openWorld(renderer, { camera: { opening: true } });
    assert.equal(renderer.playOpeningShot.mock.callCount(), 1);
    openWorld(renderer, { camera: { opening: false } });
    assert.equal(renderer.playOpeningShot.mock.callCount(), 1);
    openWorld({ ...renderer, stripProfile: true }, null);
    assert.equal(renderer.cameraDirector.setAmbient.mock.callCount(), 1);
});

test('WorldCanvasHost manages reveal, frame recovery, canvas resize/recovery, and perf helpers cleanly', t => {
    const root = new MiniNode('div');
    root.id = 'characterMode';
    const surfaces = ['worldCanvas', 'worldFxCanvas', 'worldOverlayCanvas'].map(id =>
        Object.assign(new MiniNode('canvas'), { id, getContext: () => ({}) }));
    const container = {
        clientWidth: 1280,
        clientHeight: 720,
        querySelector: (sel) => surfaces.find(s => sel === `#${s.id}`) || null,
    };
    surfaces[0].parentElement = container;

    const doc = Object.assign(new EventTarget(), {
        visibilityState: 'visible',
        getElementById: (id) => (id === 'characterMode' ? root : surfaces.find(s => s.id === id) || null),
    });
    const win = Object.assign(new EventTarget(), {
        devicePixelRatio: 1,
        __claudeVillePerf: { keepMe: 42 },
    });
    let observerDisconnected = false;
    install(t, 'document', doc);
    install(t, 'window', win);
    install(t, 'ResizeObserver', class {
        observe() {}
        disconnect() { observerDisconnected = true; }
    });

    const gpuResize = t.mock.fn();
    const resumeVis = t.mock.fn();
    const resumedPoses = [];
    const renderer = {
        gpuWorld: { resize: gpuResize },
        resumeFromVisibility: resumeVis,
        pauseForVisibility: t.mock.fn(),
        captureFrameBands: () => null,
        armFirstFrameSignal: t.mock.fn(),
        camera: {
            capturePose: () => ({ zoom: 2 }),
            setPresented: t.mock.fn(),
            currentCenterWorld: () => ({ x: 0, y: 0 }),
            onViewportResize: t.mock.fn(),
            holdCenter: t.mock.fn(),
            resumeViewPose: (pose) => resumedPoses.push(pose),
        },
        getCanvasBudget: () => ({ total: 3 }),
        setCameraPose: () => true,
    };

    const reveal = initWorldReveal({
        getRenderer: () => renderer,
        getTopBar: () => null,
        getWorldCanvas: () => surfaces[0],
        paintBands: () => false,
    });
    const host = bindWorldCanvasHost({
        getRenderer: () => renderer,
        getModeManager: () => ({ getCurrentMode: () => 'character' }),
        isDestroyed: () => false,
        consumeReturnPose: () => reveal.consumeReturnPose(),
    });
    assert.equal(gpuResize.mock.callCount(), 1);

    eventBus.emit('mode:changed', 'dashboard');
    container.clientWidth = 1320;
    host.resize();
    assert.deepEqual(resumedPoses, [{ zoom: 2 }]);
    assert.equal(reveal.consumeReturnPose(), null, 'return pose is consumed once');

    const shown = [];
    const removed = [];
    const disposeRecovery = initWorldFrameRecovery({
        getToast: () => ({
            show: (msg) => { shown.push(msg); return msg; },
            _remove: (notice) => removed.push(notice),
        }),
    });
    eventBus.emit('world:frame-error', { stage: 'render', message: 'boom', paused: true, retrying: true });
    eventBus.emit('world:frame-recovered', {});
    assert.equal(shown.length, 1);
    assert.equal(removed.length, 1);

    const disposePerf = installPerfDebugHelpers({
        getRenderer: () => renderer,
        getClientPerfMetrics: () => ({ getDebugHelpers: () => ({ clientStat: () => 7 }) }),
    });
    assert.equal(win.__claudeVillePerf.keepMe, 42);
    assert.equal(win.__claudeVillePerf.clientStat(), 7);
    assert.deepEqual(win.__claudeVillePerf.canvasBudget(), { total: 3 });
    assert.equal(win.cameraSet({}), true);

    disposePerf();
    assert.equal(win.__claudeVillePerf.keepMe, 42);
    assert.equal(win.__claudeVillePerf.clientStat, undefined);
    assert.equal(win.__claudeVillePerf.canvasBudget, undefined);
    assert.equal(win.cameraSet, undefined);

    disposeRecovery();
    reveal.dispose();
    host.dispose();
    assert.equal(observerDisconnected, true);

    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(resumeVis.mock.callCount(), 0, 'disposed host ignores visibility changes');
});

test('TapestryExport isolates historical cast and tolerates explicit null bust resolver', async () => {
    const liveSprites = new Map([
        ['live-1', { agent: { id: 'live-1', name: 'Live', provider: 'claude' }, _poseCell: { canvas: { width: 64 } } }],
    ]);
    const cast = buildTapestryCast({
        dateKey: '2026-11-18',
        todayKey: '2026-11-19',
        events: [{ kind: 'commit', agentId: 'past-1', agentName: 'Ada', provider: 'claude', model: 'claude-opus-4-1' }],
        agentSprites: liveSprites,
    });
    assert.equal(cast.length, 1);
    assert.equal(cast[0].canvas, undefined);
    const unchanged = await resolveTapestryCastBusts(cast, { resolveBust: null });
    assert.equal(unchanged, cast);
});

test('App._cleanupOwnedOnce cancels pending locate frame and clears extracted subsystem state', async t => {
    const cancelled = [];
    const location = new URL('http://localhost/');
    install(t, 'window', Object.assign(new EventTarget(), { location, clearInterval() {} }));
    install(t, 'location', location);
    install(t, 'document', Object.assign(new EventTarget(), { getElementById: () => null }));
    install(t, 'cancelAnimationFrame', (id) => cancelled.push(id));

    const { App } = await import('../../claudeville/src/presentation/App.js');
    const app = new App();
    app._locateFrame = 99;
    app._stripAttentionId = 'agent-7';
    await app._cleanupOwned();
    assert.deepEqual(cancelled, [99]);
    assert.equal(app._locateFrame, null);
    assert.equal(app._stripAttentionId, null);
});
