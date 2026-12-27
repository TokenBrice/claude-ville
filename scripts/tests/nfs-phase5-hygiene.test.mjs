import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';

import { makeTempDir } from './support/tmp.mjs';
import { AgentManager } from '../../claudeville/src/application/AgentManager.js';
import { GeneratedNameStore } from '../../claudeville/src/application/GeneratedNameStore.js';
import { MoodService } from '../../claudeville/src/application/MoodService.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { EVENTS } from '../../claudeville/src/domain/events/eventNames.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { MOOD_TUNING } from '../../claudeville/src/domain/value-objects/AgentMood.js';
import { AgentGpuOverlayRenderer } from '../../claudeville/src/presentation/character-mode/AgentGpuOverlayRenderer.js';
import { releaseGroundMarkCaches, resolveGroundMarks } from '../../claudeville/src/presentation/character-mode/AgentGroundMarks.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { CouncilRibbon, drawCouncilScrim } from '../../claudeville/src/presentation/character-mode/CouncilRibbon.js';
import { setFrameCastLighting, setFramePointCastLights } from '../../claudeville/src/presentation/character-mode/RakingLight.js';
import { AudioEngine } from '../../claudeville/src/presentation/shared/audio/AudioEngine.js';
import { SpeakerLease } from '../../claudeville/src/presentation/shared/audio/SpeakerLease.js';
import { Toast } from '../../claudeville/src/presentation/shared/Toast.js';
import { WorldHoverPlate } from '../../claudeville/src/presentation/shared/WorldHoverPlate.js';
import { evaluateCaptureFenceState } from '../visual/capture.mjs';

const require = createRequire(import.meta.url);
const { gzipResponse } = require('../../claudeville/server/httpStatic.js');
const { createIlluminatorService } = require('../../claudeville/services/illuminatorService.js');

const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
);

function setGlobal(t, name, value) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
    });
}

function makeFakeCanvas() {
    let width = 300;
    let height = 150;
    const canvas = {};
    Object.defineProperty(canvas, 'width', { get: () => width, set: v => { width = v; } });
    Object.defineProperty(canvas, 'height', { get: () => height, set: v => { height = v; } });
    const ctx = {
        save() {}, restore() {}, setTransform() {}, clearRect() {}, fillRect() {},
        drawImage() {},
        createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        putImageData() {},
    };
    canvas.getContext = () => ctx;
    return canvas;
}

test('SpeakerLease.poll caches between heartbeats, fails over in 6 s on crash, resets on clock-back, and honors claim', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const values = new Map();
    let reads = 0;
    const storage = {
        getItem(key) { reads++; return values.get(key) ?? null; },
        setItem(key, value) { values.set(key, String(value)); },
    };

    const primary = new SpeakerLease(storage);
    const backup = new SpeakerLease(storage);

    assert.equal(primary.sync({ focused: true }), true);
    assert.equal(backup.poll({ focused: false }), false);

    // Cached poll hits memory without reading storage for < 3 s.
    const readsAfterSync = reads;
    t.mock.timers.tick(2_000);
    assert.equal(primary.poll({ focused: true }), true);
    assert.equal(backup.poll({ focused: false }), false);
    assert.equal(reads, readsAfterSync, 'poll skips storage reads before heartbeat');

    // Explicit claim bypasses cached owned:false even within the heartbeat window.
    assert.equal(backup.poll({ focused: true, claim: true }), true);
    assert.equal(primary.owns(), false);

    // Simulate backup crashing without pagehide; primary (blurred) takes over at 6 s.
    assert.equal(primary.sync({ focused: false }), false);
    t.mock.timers.tick(5_500);
    assert.equal(primary.poll({ focused: false }), false);
    t.mock.timers.tick(600);
    assert.equal(primary.poll({ focused: false }), true, 'crashed speaker fails over within 6 s');

    // Clock set-back invalidates cached poll and forces live sync.
    const readsBeforeBack = reads;
    t.mock.timers.setTime(900_000);
    assert.equal(primary.poll({ focused: false }), true);
    assert.ok(reads > readsBeforeBack, 'clock set-back forces storage re-read');
});

test('GeneratedNameStore.dispose ref-counts storage listeners and ignores late loads after AgentManager.stop', async (t) => {
    const values = new Map();
    const area = {
        get length() { return values.size; },
        key(i) { return [...values.keys()][i] ?? null; },
        getItem(k) { return values.get(k) ?? null; },
        setItem(k, v) { values.set(k, String(v)); },
        removeItem(k) { values.delete(k); },
    };
    setGlobal(t, 'localStorage', area);

    const listeners = new Set();
    const win = {
        addEventListener(type, fn) { if (type === 'storage') listeners.add(fn); },
        removeEventListener(type, fn) { if (type === 'storage') listeners.delete(fn); },
    };
    setGlobal(t, 'window', win);

    const storeA = new GeneratedNameStore({ agents: new Map() }, () => 1_800_000_000_000);
    const storeB = new GeneratedNameStore({ agents: new Map() }, () => 1_800_000_000_000);
    assert.equal(listeners.size, 1, 'shared single storage listener for multiple stores');

    storeA.dispose();
    assert.equal(listeners.size, 1, 'listener stays while storeB is active');

    storeB.dispose();
    assert.equal(listeners.size, 0, 'listener removed after last store disposes');

    // Late remember on a disposed store must never re-attach.
    storeA.remember('late-id', 'Late Name');
    assert.equal(listeners.size, 0);

    // Late loadInitialData resolving after AgentManager.stop() must not re-attach.
    let resolveSessions;
    const dataSource = {
        getSessions: () => new Promise(resolve => { resolveSessions = resolve; }),
        getTeams: async () => [],
    };
    const world = new World();
    const manager = new AgentManager(world, dataSource);
    assert.equal(listeners.size, 1);
    const loadPromise = manager.loadInitialData();
    manager.stop();
    assert.equal(listeners.size, 0);
    resolveSessions([{ sessionId: 'late-1', provider: 'claude', status: 'active' }]);
    await loadPromise;
    assert.equal(world.agents.size, 0);
    assert.equal(listeners.size, 0);
});

test('httpStatic.gzipResponse enforces 1024-byte floor for identity-accepting GET/HEAD and compresses when identity is q=0', async () => {
    const run = (method, body, acceptEncoding) => new Promise((resolve) => {
        const req = { method, headers: acceptEncoding ? { 'accept-encoding': acceptEncoding } : {} };
        const res = {
            destroyed: false,
            writableEnded: false,
            statusCode: 0,
            headers: null,
            writeHead(code, headers) { this.statusCode = code; this.headers = headers; },
            end(chunk) {
                this.writableEnded = true;
                resolve({ statusCode: this.statusCode, headers: this.headers, body: chunk });
            },
        };
        gzipResponse(req, res, 200, body, { 'Content-Type': 'application/json; charset=utf-8' });
    });

    const under = 'a'.repeat(1023);
    const atFloor = 'b'.repeat(1024);

    for (const method of ['GET', 'HEAD']) {
        const smallIdentity = await run(method, under, 'gzip');
        assert.equal(smallIdentity.headers['Content-Encoding'], undefined);
        assert.equal(smallIdentity.headers['Content-Length'], 1023);
        assert.equal(smallIdentity.headers.Vary, 'Accept-Encoding');
        assert.deepEqual(smallIdentity.body, method === 'HEAD' ? undefined : Buffer.from(under));

        const smallForceGzip = await run(method, under, 'gzip, identity;q=0');
        assert.equal(smallForceGzip.headers['Content-Encoding'], 'gzip');
        assert.equal(smallForceGzip.headers.Vary, 'Accept-Encoding');
        if (method === 'GET') assert.equal(gunzipSync(smallForceGzip.body).toString(), under);
        else assert.equal(smallForceGzip.body, undefined);

        const smallStarZero = await run(method, under, 'gzip, *;q=0');
        assert.equal(smallStarZero.headers['Content-Encoding'], 'gzip');

        const largeGzip = await run(method, atFloor, 'gzip');
        assert.equal(largeGzip.headers['Content-Encoding'], 'gzip');
        assert.equal(largeGzip.headers.Vary, 'Accept-Encoding');
        if (method === 'GET') assert.equal(gunzipSync(largeGzip.body).toString(), atFloor);
        else assert.equal(largeGzip.body, undefined);
    }
});

test('illuminatorService aborts if key is cleared mid-read and immediately observes external disk deletes', async (t) => {
    const baseDir = makeTempDir('claudeville-illum-p5-');
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

    let fetchCount = 0;
    const fetchImpl = async () => {
        fetchCount++;
        return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            async arrayBuffer() {
                return Buffer.from(JSON.stringify({
                    candidates: [{
                        content: {
                            parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG.toString('base64') } }],
                        },
                    }],
                }));
            },
        };
    };

    const serviceA = createIlluminatorService({ baseDir, env: {}, fetchImpl });
    const serviceB = createIlluminatorService({ baseDir, env: {}, fetchImpl });
    serviceA.saveApiKey('AIzaSyValidKey_0123456789');

    const scene = {
        dateKey: '2026-11-19',
        style: 'woodcut',
        season: 'autumn',
        sky: 'clear',
        arc: 'release_day',
        counts: { commits: 1, pushes: 0, releases: 0, mends: 0, errors: 0, compactions: 0, councils: 0, hoursActive: 1 },
        cast: ['agent.claude.opus'],
    };

    // 1. Clear key while async reference image reads are in flight -> zero Gemini calls.
    const origReadFile = fs.promises.readFile;
    let clearedDuringRead = false;
    t.mock.method(fs.promises, 'readFile', async (...args) => {
        const result = await origReadFile.apply(fs.promises, args);
        if (!clearedDuringRead) {
            clearedDuringRead = true;
            serviceA.clearApiKey();
        }
        return result;
    });
    await assert.rejects(
        () => serviceA.generatePlate(scene),
        err => err.statusCode === 400 && /not configured/i.test(err.message),
    );
    assert.equal(fetchCount, 0, 'clearing key during reference reads must prevent Gemini fetch');

    // 2. Generate a plate, prime serviceA caches, then let serviceB delete plate & clear key.
    t.mock.restoreAll();
    serviceA.saveApiKey('AIzaSyValidKey_0123456789');
    const plate = await serviceA.generatePlate(scene);
    assert.equal(fetchCount, 1);
    assert.equal(serviceA.getStatus().configured, true);
    assert.equal(serviceA.getStatus().plateCount, 1);
    assert.equal(serviceA.listPlates().length, 1);
    assert.ok(serviceA.getPlateFile(plate.id));

    // External mutations via serviceB on the same storage directory.
    serviceB.deletePlate(plate.id);
    serviceB.clearApiKey();

    assert.equal(serviceA.getStatus().configured, false, 'external key clear observed immediately');
    assert.equal(serviceA.getStatus().plateCount, 0, 'external plate delete observed immediately');
    assert.equal(serviceA.listPlates().length, 0);
    assert.equal(serviceA.getPlateFile(plate.id), null, 'deleted plate image is not served from cache');
});

test('MoodService schedules nextEventAt for future timestamps and updated completedAt under the same event ID', (t) => {
    const base = 1_800_000_000_000;
    t.mock.timers.enable({ apis: ['Date'], now: base });
    const moodService = new MoodService().start();
    t.after(() => moodService.stop());

    const push = { id: 'push-1', type: 'push', ts: base };
    const futureCommit = { id: 'commit-future', type: 'commit', ts: base + 10_000 };
    const sharedEvents = [push, futureCommit];
    const agent = { id: 'agent-mood', status: 'working', tokens: {}, gitEvents: sharedEvents };

    eventBus.emit(EVENTS.AGENT_UPDATED, agent);
    // Only 1 streak event counted so far (futureCommit is ahead of clock).
    assert.equal(moodService.getMood(agent.id).type, 'neutral');

    // Advance past futureCommit's timestamp with the SAME gitEvents array reference.
    t.mock.timers.tick(10_000);
    eventBus.emit(EVENTS.AGENT_UPDATED, agent);
    assert.equal(moodService.getMood(agent.id).type, 'proud', 'future event counted once due on unchanged array');

    // Push gains a later completedAt under the same ID while still inside the first dedupe window.
    // 25 min after base so at base + 30 min + 1 s it is still within prideDecayMs (10 min).
    const laterAt = base + 25 * 60_000;
    const updatedPush = { id: 'push-1', type: 'push', completedAt: laterAt };
    const freshCommit = { id: 'commit-2', type: 'commit', ts: laterAt };
    agent.gitEvents = [updatedPush, freshCommit];
    t.mock.timers.setTime(laterAt);
    eventBus.emit(EVENTS.AGENT_UPDATED, agent);
    assert.equal(moodService.getMood(agent.id).type, 'proud');

    // Advance past base + streakWindowMs (when old dedupe key 'push-1' -> base expires)
    // while keeping the SAME agent.gitEvents array reference.
    t.mock.timers.setTime(base + MOOD_TUNING.streakWindowMs + 1_000);
    eventBus.emit(EVENTS.AGENT_UPDATED, agent);
    assert.equal(moodService.getMood(agent.id).type, 'proud', 'updated completedAt re-qualifies when old dedupe key expires');
});

test('AudioEngine prewarm -> enable -> stop/suspend before suspend settles leaves pending context suspended', async (t) => {
    let releaseWorklet;
    let releasePrewarmSuspend;
    class DelayedContext extends EventTarget {
        #state = 'running';
        currentTime = 0;
        sampleRate = 48000;
        audioWorklet = {
            addModule: () => new Promise(resolve => { releaseWorklet = resolve; }),
        };
        get state() { return this.#state; }
        suspend() {
            return new Promise(resolve => {
                const finish = () => { this.#state = 'suspended'; resolve(); };
                if (!releasePrewarmSuspend) releasePrewarmSuspend = finish;
                else queueMicrotask(finish);
            });
        }
        resume() {
            this.#state = 'running';
            return Promise.resolve();
        }
        close() { this.#state = 'closed'; return Promise.resolve(); }
    }
    setGlobal(t, 'window', Object.assign(new EventTarget(), { AudioContext: DelayedContext }));
    setGlobal(t, 'AudioWorkletNode', class {});

    const engine = new AudioEngine();
    t.mock.method(engine, '_buildGraph', () => {
        engine.fadeGain = { gain: { value: 0, setValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} } };
    });

    const prewarmPromise = engine.prewarm();
    const ctx = engine._pendingContext;
    assert.ok(ctx);

    // Enable while prewarm's initial suspend is still pending, then immediately turn Off.
    const ensurePromise = engine.ensureContext();
    engine.stop();
    const suspendPromise = engine.suspend();

    // Settle initial suspend, then worklet attachment.
    releasePrewarmSuspend();
    await suspendPromise;
    assert.equal(await ensurePromise, false);
    releaseWorklet();
    await prewarmPromise;

    assert.equal(ctx.state, 'suspended', 'context stays suspended after enable -> off race');
    await engine.dispose();
});

test('AgentGpuOverlayRenderer crops pooled lamp casts to content dimensions and AgentSprite clears _groundMarkMemo', (t) => {
    setGlobal(t, 'document', { createElement: makeFakeCanvas });
    t.after(() => {
        setFrameCastLighting(null);
        setFramePointCastLights([], 0);
        releaseGroundMarkCaches();
    });

    setFrameCastLighting({ key: 'night', rake: 0 });
    setFramePointCastLights([{ id: 'lamp', x: -40, y: -15, radius: 200, intensity: 1, role: 'fixture' }], 1);
    const memo = {};
    const marks = resolveGroundMarks({ x: 0, y: -1, contentWidth: 20, owner: {}, memo });
    const cast = marks.find(m => m.kind === 'cast');
    assert.ok(cast);
    assert.ok(cast.stamp.__cvContentWidth < cast.stamp.width);

    const host = {
        agent: { id: 'a1' },
        gpuWorldEnabled: true,
        _gpuFrameRecord: {},
        _groundMarks: marks,
    };
    const overlay = new AgentGpuOverlayRenderer(host);
    const gpuCast = overlay.getGroundRecords(1).find(r => r.id === 'ground:a1:cast');
    assert.equal(gpuCast.sourceWidth, cast.stamp.width);
    assert.equal(gpuCast.sourceHeight, cast.stamp.height);
    assert.equal(gpuCast.sw, cast.stamp.__cvContentWidth);
    assert.equal(gpuCast.sh, cast.stamp.__cvContentHeight);
    assert.equal(gpuCast.width, cast.stamp.__cvContentWidth);
    assert.equal(gpuCast.height, cast.stamp.__cvContentHeight);

    const spriteStub = {
        _dropFrostRefs() {},
        _dropSnowRefs() {},
        _releaseProfileOwnership() {},
        _cellBoundsCache: new Map(),
        _groundMarks: marks,
        _groundMarkMemo: memo,
        _resourceOwnerKey: 'stub',
    };
    AgentSprite.prototype.releaseRenderResources.call(spriteStub);
    assert.equal(spriteStub._groundMarks, null);
    assert.equal(spriteStub._groundMarkMemo, null);
});

test('CouncilRibbon.releaseCache frees the scrim backing store without dismissing focus', (t) => {
    const created = [];
    setGlobal(t, 'document', {
        createElement: () => {
            const c = makeFakeCanvas();
            created.push(c);
            return c;
        },
    });
    const ribbon = new CouncilRibbon({ publishBox() {} });
    ribbon.setSquad({ lead: { id: 'lead-1' }, children: [] });
    const ctx = makeFakeCanvas().getContext();
    drawCouncilScrim(ctx, { width: 1280, height: 720 }, [], false, { dpr: 2 });
    const scrim = created.at(-1);
    assert.ok(scrim.width > 0 && scrim.height > 0);

    ribbon.releaseCache();
    assert.equal(scrim.width, 0);
    assert.equal(scrim.height, 0);
    assert.equal(ribbon.isActive(), true, 'focus state survives cache release');
    ribbon.dispose();
});

test('WorldHoverPlate measures fresh dimensions on host resize when ResizeObserver is unavailable', (t) => {
    setGlobal(t, 'ResizeObserver', undefined);
    const makeEl = () => ({
        className: '',
        hidden: true,
        style: {},
        offsetWidth: 120,
        offsetHeight: 32,
        children: [],
        setAttribute() {},
        replaceChildren(...nodes) { this.children = nodes; },
        remove() {},
    });
    setGlobal(t, 'document', {
        documentElement: { dataset: {} },
        createElement: makeEl,
    });
    const host = {
        clientWidth: 1000,
        clientHeight: 600,
        append(child) { this.child = child; },
    };
    const plate = new WorldHoverPlate({ host });
    plate.showNow('Forge', { x: 450, y: 100 });
    const beforeLeft = parseInt(plate.el.style.left, 10);

    // Shrink host below previous placement; without ResizeObserver, _place must re-measure.
    host.clientWidth = 500;
    plate._place();
    const afterLeft = parseInt(plate.el.style.left, 10);
    assert.ok(afterLeft < beforeLeft, `expected plate to shift inward (${afterLeft} < ${beforeLeft})`);
    assert.ok(afterLeft + plate.el.offsetWidth <= host.clientWidth);
    plate.dispose();
});

test('Toast refreshes sampled burst names when an agent is renamed mid-burst', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
    const container = { appendChild() {} };
    const makeEl = () => ({
        className: '',
        textContent: '',
        dataset: {},
        style: {},
        classList: { add() {}, remove() {}, toggle() {} },
        setAttribute() {},
        appendChild() {},
        remove() {},
        addEventListener() {},
    });
    setGlobal(t, 'document', {
        getElementById: () => container,
        createElement: makeEl,
    });
    const toast = new Toast();
    t.after(() => toast.destroy());

    eventBus.emit(EVENTS.AGENT_UPDATED, { id: 'a1', name: 'OldName' });
    eventBus.emit(EVENTS.AGENT_UPDATED, { id: 'a2', name: 'Beta' });
    eventBus.emit(EVENTS.AGENT_UPDATED, { id: 'a3', name: 'Gamma' });
    eventBus.emit(EVENTS.AGENT_UPDATED, { id: 'a4', name: 'Delta' });

    const longDetail = 'wants approval for a very long command string to trigger count-and-names summary';
    for (const id of ['a1', 'a2', 'a3']) {
        toast.showAttention({ agentId: id, status: 'waiting_on_user', label: `${id} ${longDetail}`, oldestWaitMs: 60_000 });
    }
    // Rename a1 mid-burst before a4 arrives and updates the summary text.
    eventBus.emit(EVENTS.AGENT_UPDATED, { id: 'a1', name: 'RenamedHero' });
    toast.showAttention({ agentId: 'a4', status: 'waiting_on_user', label: `a4 ${longDetail}`, oldestWaitMs: 60_000 });

    const summary = toast._attentionBurst?.summary;
    assert.ok(summary);
    assert.match(summary.textEl.textContent, /4 agents need you: RenamedHero, Beta, Gamma \+1/);
    assert.doesNotMatch(summary.textEl.textContent, /OldName/);
});

test('evaluateCaptureFenceState blocks capture while roofWeatherPending is true', () => {
    const baseState = {
        worldReadyAttr: true,
        worldStackOpacity: 1,
        firstFrameReason: null,
        revealSnapshotPending: false,
        assetsLoading: false,
        terrainRestaging: false,
        foliageWarming: false,
        roofWeatherPending: true,
        activeBackend: 'webgpu',
        season: 'winter',
        terrainKey: 'terrain-v1',
        presentGeneration: 5,
        snowBucket: 2,
    };
    const pending = evaluateCaptureFenceState(baseState, {
        expectedSeason: 'winter',
        expectedBackend: 'webgpu',
        minPresentGeneration: 1,
        minSnowBucket: 1,
    });
    assert.equal(pending.ready, false);
    assert.ok(pending.pendingReasons.some(r => /roof weather/i.test(r)));

    const ready = evaluateCaptureFenceState({ ...baseState, roofWeatherPending: false }, {
        expectedSeason: 'winter',
        expectedBackend: 'webgpu',
        minPresentGeneration: 1,
        minSnowBucket: 1,
    });
    assert.equal(ready.ready, true);
    assert.deepEqual(ready.pendingReasons, []);
});
