import assert from 'node:assert/strict';
import test from 'node:test';

import { worldBackendController } from '../../claudeville/src/presentation/character-mode/WorldBackendController.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { VillagePhase, initialVillageState } from '../../claudeville/src/application/VillageState.js';
import { HARBOR_FOCUS_FLEET_EVENT } from '../../claudeville/src/presentation/shared/HarborLedger.js';
import { buildTapestryCast, exportTapestry, resolveTapestryCastBusts } from '../../claudeville/src/presentation/TapestryExport.js';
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
    Object.assign(surfaces[1].style, { left: '-1px', top: '-0.5px' });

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

    assert.deepEqual([surfaces[1].style.left, surfaces[1].style.top], ['', '']);

    // A ResizeObserver delivery for an unchanged stack must not reset the
    // padded surface, the dwell timer or either native canvas.
    renderer.fxCanvas = surfaces[1];
    renderer._resetFxView = worldBackendController._resetFxView;
    renderer._fxPose = { since: 5 };
    renderer.gpuWorld.fxView = { width: 641, height: 360 };
    Object.assign(surfaces[1], renderer.gpuWorld.fxView);
    Object.assign(surfaces[1].style, { left: '-1px', width: '1282px' });
    host.resize();
    host.resize();
    assert.deepEqual(surfaces.map(s => s.width), [1280, 641, 1280]);
    assert.equal(surfaces[1].style.left, '-1px');
    assert.equal(renderer._fxPose.since, 5);
    assert.equal(gpuResize.mock.callCount(), 1);

    eventBus.emit('mode:changed', 'dashboard');
    container.clientWidth = 1320;
    host.resize();
    assert.deepEqual(surfaces.map(s => s.width), [1320, 1320, 1320]);
    assert.equal(renderer.gpuWorld.fxView, null);
    assert.equal(renderer._fxPose, null);
    assert.equal(surfaces[1].style.left, '');
    assert.equal(surfaces[1].style.width, '1320px');
    assert.equal(gpuResize.mock.callCount(), 2);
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

test('VillageBootSurfaces removes reparented failure and retry nodes on failed-state teardown', t => {
    for (const [mode, cardId] of [['character', 'worldEmpty'], ['dashboard', 'dashboardEmpty']]) {
        const body = new MiniNode('body');
        const worldEmpty = new MiniNode('div');
        worldEmpty.id = 'worldEmpty';
        worldEmpty.append(
            Object.assign(new MiniNode('h2'), { className: 'world-empty__title' }),
            Object.assign(new MiniNode('p'), { className: 'world-empty__copy' }),
        );
        const dashboardEmpty = new MiniNode('div');
        dashboardEmpty.id = 'dashboardEmpty';
        dashboardEmpty.append(
            Object.assign(new MiniNode('div'), { className: 'dashboard__empty-text' }),
            Object.assign(new MiniNode('div'), { className: 'dashboard__empty-sub' }),
        );
        body.append(worldEmpty, dashboardEmpty);

        const doc = Object.assign(new EventTarget(), {
            body,
            createElement: (tag) => new MiniNode(tag),
            getElementById: (id) => body.querySelector(`#${id}`),
            querySelector: () => null,
            documentElement: { dataset: {} },
        });
        const location = new URL('http://localhost/');
        install(t, 'document', doc);
        install(t, 'location', location);
        install(t, 'window', Object.assign(new EventTarget(), { location }));

        const state = { ...initialVillageState(), phase: VillagePhase.FAILED, failureCode: 'server-error' };
        let retries = 0;
        const surfaces = createVillageBootSurfaces({
            getState: () => state,
            getWorld: () => ({ agents: new Map() }),
            getMode: () => mode,
            switchMode: () => {},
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
        surfaces.render();

        const hostCard = doc.getElementById(cardId);
        const failureEl = doc.getElementById('bootFailureCopy');
        const actionEl = doc.getElementById('bootAction');
        assert.ok(failureEl, `${mode}: bootFailureCopy exists`);
        assert.ok(actionEl, `${mode}: bootAction exists`);
        assert.equal(failureEl.parentElement, hostCard, `${mode}: bootFailureCopy reparented into #${cardId}`);
        assert.equal(actionEl.parentElement, hostCard, `${mode}: bootAction reparented into #${cardId}`);

        surfaces.dispose();

        assert.equal(failureEl.parentElement, null, `${mode}: bootFailureCopy detached on failed-state dispose`);
        assert.equal(actionEl.parentElement, null, `${mode}: bootAction detached on failed-state dispose`);
        assert.equal(hostCard.querySelector('#bootFailureCopy'), null, `${mode}: #${cardId} has no orphan #bootFailureCopy`);
        assert.equal(hostCard.querySelector('#bootAction'), null, `${mode}: #${cardId} has no orphan #bootAction`);
        assert.equal(doc.getElementById('bootFailureCopy'), null);
        assert.equal(doc.getElementById('bootAction'), null);
        actionEl.dispatchEvent(new Event('click'));
        assert.equal(retries, 0, `${mode}: detached retry button does not fire after dispose`);
    }
});

test('WorldCanvasHost cleans up observers and listeners if init throws, then retries and disposes cleanly', t => {
    const trackListeners = (target) => {
        let active = 0;
        const origAdd = target.addEventListener.bind(target);
        const origRemove = target.removeEventListener.bind(target);
        target.addEventListener = (...args) => {
            active++;
            return origAdd(...args);
        };
        target.removeEventListener = (...args) => {
            active--;
            return origRemove(...args);
        };
        return () => active;
    };

    const canvas = Object.assign(new MiniNode('canvas'), { id: 'worldCanvas' });
    let shouldFail = true;
    canvas.getContext = () => {
        if (shouldFail) throw new Error('canvas init boom');
        return {};
    };
    const container = {
        clientWidth: 1280,
        clientHeight: 720,
        querySelector: () => null,
    };
    canvas.parentElement = container;

    const doc = Object.assign(new EventTarget(), {
        visibilityState: 'visible',
        getElementById: (id) => (id === 'worldCanvas' ? canvas : null),
    });
    const dprQueries = [];
    const win = Object.assign(new EventTarget(), {
        devicePixelRatio: 1,
        matchMedia: () => {
            const mq = new EventTarget();
            mq._active = trackListeners(mq);
            dprQueries.push(mq);
            return mq;
        },
    });
    const winListeners = trackListeners(win);
    const docListeners = trackListeners(doc);
    const canvasListeners = trackListeners(canvas);

    let activeObservers = 0;
    install(t, 'document', doc);
    install(t, 'window', win);
    install(t, 'ResizeObserver', class {
        constructor() {
            this._connected = false;
        }
        observe() {
            if (!this._connected) {
                this._connected = true;
                activeObservers++;
            }
        }
        disconnect() {
            if (this._connected) {
                this._connected = false;
                activeObservers--;
            }
        }
    });

    const totalDprListeners = () => dprQueries.reduce((sum, mq) => sum + mq._active(), 0);
    const opts = {
        getRenderer: () => null,
        getModeManager: () => ({ getCurrentMode: () => 'character' }),
        isDestroyed: () => false,
        consumeReturnPose: () => null,
    };

    assert.throws(() => bindWorldCanvasHost(opts), /canvas init boom/);
    assert.equal(activeObservers, 0, 'failed bind disconnects ResizeObserver');
    assert.equal(winListeners(), 0, 'failed bind removes window resize listener');
    assert.equal(docListeners(), 0, 'failed bind removes visibilitychange listener');
    assert.equal(canvasListeners(), 0, 'failed bind removes canvas context listeners');
    assert.equal(totalDprListeners(), 0, 'failed bind removes DPR matchMedia listener');

    shouldFail = false;
    const host = bindWorldCanvasHost(opts);
    assert.equal(activeObservers, 1);
    assert.equal(winListeners(), 1);
    assert.equal(docListeners(), 1);
    assert.equal(canvasListeners(), 2);
    assert.equal(totalDprListeners(), 1);

    host.dispose();
    assert.equal(activeObservers, 0, 'dispose disconnects ResizeObserver');
    assert.equal(winListeners(), 0, 'dispose removes window resize listener');
    assert.equal(docListeners(), 0, 'dispose removes visibilitychange listener');
    assert.equal(canvasListeners(), 0, 'dispose removes canvas context listeners');
    assert.equal(totalDprListeners(), 0, 'dispose removes DPR matchMedia listener');
});

test('TapestryExport cancels obsolete exports cleanly across resume, strikePostcard, and pre-download disposal races', async t => {
    const downloads = [];
    const revoked = [];
    const stubCtx = () => new Proxy({}, {
        get(_target, prop) {
            if (prop === 'measureText') return () => ({ width: 20 });
            if (prop === 'createLinearGradient' || prop === 'createRadialGradient') {
                return () => ({ addColorStop() {} });
            }
            return () => {};
        },
    });
    let onToBlob = null;
    const doc = {
        createElement(tag) {
            if (tag === 'canvas') {
                return {
                    width: 0,
                    height: 0,
                    getContext: () => stubCtx(),
                    toBlob(cb) {
                        if (onToBlob) onToBlob(cb);
                        else cb(new Blob(['png'], { type: 'image/png' }));
                    },
                };
            }
            return {
                download: '',
                href: '',
                click() {
                    downloads.push({ download: this.download, href: this.href });
                },
            };
        },
    };
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:tapestry-test';
    URL.revokeObjectURL = (url) => revoked.push(url);
    t.after(() => {
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
    });
    install(t, 'document', doc);
    install(t, 'window', new EventTarget());
    install(t, 'Image', class {
        set src(_value) {
            queueMicrotask(() => this.onerror?.(new Error('offline')));
        }
    });

    // 1. Disposed/swapped renderer while awaiting Dashboard resume: skips resize and strikePostcard cleanly.
    let releaseResume;
    let resolveEnteredCharacter;
    const enteredCharacter = new Promise(resolve => { resolveEnteredCharacter = resolve; });
    const modeSwitches = [];
    let currentRenderer = {
        _disposed: false,
        _worldResumePromise: new Promise(resolve => { releaseResume = resolve; }),
        strikePostcard: t.mock.fn(async () => ({ ok: true, canvas: { width: 160, height: 90 } })),
        agentSprites: new Map(),
    };
    const resizeWorldCanvas = t.mock.fn();
    const modeManager = {
        getCurrentMode: () => 'dashboard',
        switchMode: (mode) => {
            modeSwitches.push(mode);
            if (mode === 'character') resolveEnteredCharacter();
        },
    };
    const task1 = exportTapestry({ events: [] }, {
        isDestroyed: () => false,
        getModeManager: () => modeManager,
        getRenderer: () => currentRenderer,
        resizeWorldCanvas,
        getLiveMiniatureResolver: () => null,
        getLoomMiniatureResolver: () => () => null,
    });
    await enteredCharacter;
    currentRenderer._disposed = true;
    const disposedRenderer = currentRenderer;
    currentRenderer = { _disposed: false, agentSprites: new Map() };
    releaseResume(false);
    await assert.doesNotReject(task1);
    assert.equal(resizeWorldCanvas.mock.callCount(), 0, 'skips resize on disposed renderer');
    assert.equal(disposedRenderer.strikePostcard.mock.callCount(), 0, 'skips strikePostcard on disposed renderer');
    assert.deepEqual(modeSwitches, ['character', 'dashboard'], 'restores dashboard mode cleanly');
    assert.equal(downloads.length, 0);

    // 2. Renderer disposed during strikePostcard (even returning ok:false): cancels cleanly without throwing.
    let releasePostcard;
    let resolveStrikeStarted;
    const strikeStarted = new Promise(resolve => { resolveStrikeStarted = resolve; });
    const renderer2 = {
        _disposed: false,
        strikePostcard: t.mock.fn(() => {
            resolveStrikeStarted();
            return new Promise(resolve => { releasePostcard = resolve; });
        }),
        agentSprites: new Map(),
    };
    currentRenderer = renderer2;
    const task2 = exportTapestry({ events: [] }, {
        isDestroyed: () => false,
        getModeManager: () => ({ getCurrentMode: () => 'character', switchMode: () => {} }),
        getRenderer: () => currentRenderer,
        resizeWorldCanvas: () => {},
        getLiveMiniatureResolver: () => null,
        getLoomMiniatureResolver: () => () => null,
    });
    await strikeStarted;
    renderer2._disposed = true;
    currentRenderer = null;
    releasePostcard({ ok: false, reason: 'not-drawn' });
    await assert.doesNotReject(task2);
    assert.equal(downloads.length, 0);

    // 3. Renderer swapped / app destroyed while encoding PNG right before download: cancels without downloading.
    let destroyed = false;
    const renderer3 = {
        _disposed: false,
        strikePostcard: async () => ({ ok: true, canvas: { width: 160, height: 90 } }),
        agentSprites: new Map(),
    };
    currentRenderer = renderer3;
    onToBlob = (cb) => {
        queueMicrotask(() => {
            destroyed = true;
            cb(new Blob(['png'], { type: 'image/png' }));
        });
    };
    const task3 = exportTapestry({ events: [] }, {
        isDestroyed: () => destroyed,
        getModeManager: () => ({ getCurrentMode: () => 'character', switchMode: () => {} }),
        getRenderer: () => currentRenderer,
        resizeWorldCanvas: () => {},
        getLiveMiniatureResolver: () => null,
        getLoomMiniatureResolver: () => () => null,
    });
    await assert.doesNotReject(task3);
    assert.equal(downloads.length, 0, 'obsolete export before download triggers no download');
    assert.equal(revoked.length, 0);
});

test('App._cleanupOwnedOnce cancels pending locate frame and clears extracted subsystem state', async t => {
    const cancelled = [];
    const location = new URL('http://localhost/');
    install(t, 'window', Object.assign(new EventTarget(), { location, clearInterval() {} }));
    install(t, 'location', location);
    install(t, 'document', Object.assign(new EventTarget(), { getElementById: () => null }));
    install(t, 'cancelAnimationFrame', (id) => cancelled.push(id));

    const appMod = await import('../../claudeville/src/presentation/App.js');
    assert.equal('buildTapestryCast' in appMod, false, 'App.js does not eagerly re-export TapestryExport helpers');
    assert.equal('resolveTapestryCastBusts' in appMod, false, 'App.js does not eagerly re-export TapestryExport helpers');
    const app = new appMod.App();
    app._locateFrame = 99;
    app._stripAttentionId = 'agent-7';
    await app._cleanupOwned();
    assert.deepEqual(cancelled, [99]);
    assert.equal(app._locateFrame, null);
    assert.equal(app._stripAttentionId, null);
});
