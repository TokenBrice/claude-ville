import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { AgentEventStream } from '../../claudeville/src/presentation/character-mode/AgentEventStream.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { drawCouncilRings } from '../../claudeville/src/presentation/character-mode/CouncilRing.js';
import { ArrivalDepartureController } from '../../claudeville/src/presentation/character-mode/ArrivalDeparture.js';
import { PixelStampCache, releaseEffectStamps } from '../../claudeville/src/presentation/character-mode/EffectStamps.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { MarkGovernor, resetFramePressureState, sampleFramePressure, setActiveMarkGovernor } from '../../claudeville/src/presentation/character-mode/MarkGovernor.js';
import { VillageDirector } from '../../claudeville/src/presentation/character-mode/VillageDirector.js';
import { VisitIntentManager } from '../../claudeville/src/presentation/character-mode/VisitIntentManager.js';
import { drawCanvasAerialHaze } from '../../claudeville/src/presentation/character-mode/BackdropGrade.js';
import { evaluateGrade } from '../../claudeville/src/presentation/character-mode/GradeEvaluator.js';
import { lampSilhouetteRecords } from '../../claudeville/src/presentation/character-mode/LampSilhouette.js';
import { drawVillageDirectorGround, drawVillageDirectorOverlays } from '../../claudeville/src/presentation/character-mode/VillageDirectorOverlay.js';
import { frameFixture, installFrameCanvas, RecordingContext } from './support/world-frame.mjs';
import { releaseWorldFrameCaches, renderWorldFrame } from '../../claudeville/src/presentation/character-mode/WorldFrameRenderer.js';

function suspendedWorld(t, resume) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const renderer = new IsometricRenderer({ agents: new Map(), buildings: new Map() });
    t.after(() => renderer.hide());
    renderer.running = true;
    renderer._worldResourcesSuspended = true;
    renderer.assets = { resume: t.mock.fn(resume) };
    renderer._prepareTerrainArtifactRead = () => {};
    return renderer;
}

test('World retries rejected and unready assets with backoff, then schedules one frame', async t => {
    t.mock.method(console, 'error', () => {});
    let attempts = 0;
    const renderer = suspendedWorld(t, async () => {
        if (++attempts === 1) throw new Error('temporary asset failure');
        return attempts === 3;
    });
    globalThis.requestAnimationFrame = t.mock.fn(() => 42);
    globalThis.cancelAnimationFrame = () => {};
    t.after(() => {
        delete globalThis.requestAnimationFrame;
        delete globalThis.cancelAnimationFrame;
    });

    assert.equal(await renderer._beginWorldModeResume(), false);
    for (const delay of [1000, 2000]) {
        t.mock.timers.tick(delay - 1);
        assert.equal(renderer._worldResumePromise, null);
        assert.equal(renderer.frameId, null);
        t.mock.timers.tick(1);
        assert.ok(renderer._worldResumePromise);
        await renderer._worldResumePromise;
    }
    t.mock.timers.tick(60_000);
    assert.equal(attempts, 3);
    assert.equal(renderer._worldResourcesSuspended, false);
    assert.equal(renderer.frameId, 42);
    assert.equal(requestAnimationFrame.mock.callCount(), 1);
});

test('World stops retrying persistently unavailable assets after three retries', async t => {
    const renderer = suspendedWorld(t, async () => false);
    await renderer._beginWorldModeResume();
    for (const delay of [1000, 2000, 4000, 60_000]) {
        t.mock.timers.tick(delay);
        await renderer._worldResumePromise;
    }
    assert.equal(renderer.assets.resume.mock.callCount(), 4);
    assert.equal(renderer.frameId, null);
    assert.equal(renderer._worldResumeRetryTimer, null);
});

for (const stop of ['_suspendWorldModeResources', 'pauseForVisibility', 'hide']) {
    test(`World cancels a pending asset retry on ${stop}`, async t => {
        const renderer = suspendedWorld(t, async () => false);
        await renderer._beginWorldModeResume();
        assert.ok(renderer._worldResumeRetryTimer != null);
        renderer[stop]();
        assert.equal(renderer._worldResumeRetryTimer, null);
        t.mock.timers.tick(60_000);
        await renderer._worldResumePromise;
        assert.equal(renderer.assets.resume.mock.callCount(), 1);
    });
}

test('automatic mark shedding samples pressure and explicit zero still disables it', t => {
    resetFramePressureState({ overBudgetFrames: 1 });
    t.after(() => resetFramePressureState());
    const pressure = sampleFramePressure(10_000, { appRenderP95: 90 });
    assert.ok(pressure.level > 0);
    const governor = new MarkGovernor();
    governor.beginFrame();
    assert.equal(governor.pressureLevel, pressure.level);
    governor.beginFrame({ pressureLevel: 0 });
    assert.equal(governor.pressureLevel, 0);
});

test('wait and close commands name no social target or handoff, send_input still does', t => {
    const world = { agents: new Map([['child', { id: 'child' }]]) };
    const stream = new AgentEventStream(world);
    t.after(() => stream.dispose());
    const scenes = [];
    const director = { toolEvents: [], _touchBuildingSignal() {}, _addScene: scene => scenes.push(scene) };
    for (const tool of ['wait_agent', 'close_agent', 'send_input']) {
        const event = stream._toolEvent({ id: 'lead' }, { tool, input: { target: 'child' } });
        assert.equal(event.commandLifecycle.targetAgentId, tool === 'send_input' ? 'child' : null);
        VillageDirector.prototype._onToolInvoked.call(director, event);
    }
    assert.deepEqual(scenes.map(scene => scene.label), ['send input']);
});

test('a repeated tool renews its intent without serializing the input again', () => {
    const manager = new VisitIntentManager();
    let reads = 0;
    const agent = { id: 'worker', status: AgentStatus.WORKING, currentTool: 'Edit',
        currentToolInput: { toJSON() { reads++; return { file_path: 'one.js' }; } } };
    manager._deriveToolIntent(agent, 100);
    const first = reads;
    assert.ok(first > 0);
    manager._deriveToolIntent(agent, 200);
    assert.equal(reads, first);
    agent.lastSessionActivity = 300;
    manager._deriveToolIntent(agent, 300);
    assert.ok(reads > first);
});

test('a pending parent cannot send a dispatch comet', () => {
    const arrivals = new ArrivalDepartureController();
    const parent = { agent: { id: 'parent' }, isArrivalPending: () => true };
    const child = { agent: { id: 'child' }, setArrivalState: () => assert.fail('unexpected dispatch') };
    assert.equal(arrivals.beginSubagentDispatch(parent, child), null);
    assert.equal(arrivals.dispatches.size, 0);
});

test('only flowering crowns supply petals while autumn leaves keep their species', () => {
    const renderer = {
        camera: { zoom: 1, worldToScreen: () => ({ x: 30, y: 40 }) },
        _screenViewport: () => ({ width: 100, height: 100 }),
        treePropSprites: [['pine', 2], ['oak', 0], ['birch', 1], ['maple', 2], ['poplar', 2], ['oak', 2], ['birch', 2]]
            .map(([species, variant]) => ({ tree: { species, variant }, tileX: 0, tileY: 0 })),
        foliageRenderer: { season: 'spring', _shedOf: key => key.startsWith('poplar.') ? 1 : 0 },
    };
    const species = () => IsometricRenderer.prototype._collectCanopyAnchors.call(renderer).map(anchor => anchor.species);
    assert.deepEqual(species(), ['oak', 'birch']);
    renderer.foliageRenderer.season = 'autumn';
    assert.deepEqual(species(), ['oak', 'birch', 'maple', 'oak', 'birch']);
});

test('a blocked final stride stays on legal ground even when rerouting fails', () => {
    const body = new AgentSprite({ id: 'worker', status: AgentStatus.WORKING }, { deferInitialTarget: true });
    Object.assign(body, {
        x: 10, y: 10, targetX: 11, targetY: 10, moving: true, waypoints: [{ x: 11, y: 10 }],
        pathfinder: { isWalkable: () => true }, isPointWalkable: x => x <= 10,
        _pickTarget() {}, _holdGait: () => false, _rerouteAroundBlockedStep: () => false,
    });
    body.update(null, 16);
    assert.equal(body.x, 10);
    assert.equal(body.moving, true);
});

test('world and effect cache release frees backing stores on repeated hides', t => {
    const original = globalThis.document;
    t.after(() => { globalThis.document = original; });
    globalThis.document = { createElement: () => ({ getContext: () => ({}) }) };
    const cache = new PixelStampCache(3);
    for (let i = 0; i < 2; i++) {
        cache.draw({ drawImage() {} }, 'sample', 0, 0, 8, 8, () => {});
        const stamp = cache.stamps.values().next().value;
        const layer = { width: 100, height: 50 };
        const renderer = { _hazeField: { canvas: layer } };
        releaseWorldFrameCaches(renderer);
        releaseEffectStamps();
        assert.deepEqual([stamp.width, stamp.height, layer.width, layer.height, cache.stamps.size], [0, 0, 0, 0, 0]);
    }
});

test('stationary reduced motion follow can sleep until the subject moves', () => {
    const pose = { x: 0, y: 0, zoom: 2 };
    const renderer = { camera: { ...pose, _reducedMotion: true, followTarget: { moving: false } }, _idleLastRenderCamera: pose };
    assert.equal(IsometricRenderer.prototype._cameraIdleStable.call(renderer), true);
    renderer.camera.followTarget.moving = true;
    assert.equal(IsometricRenderer.prototype._cameraIdleStable.call(renderer), false);
});

test('a routine villager name wins ties only for its initial half second', () => {
    const body = { agent: { status: AgentStatus.IDLE }, overlaySlot: 0 };
    const score = now => IsometricRenderer.prototype._agentLabelPriority(body, now);
    const initial = score(50_000);
    assert.equal(score(50_499), initial);
    assert.ok(score(50_500) < initial);
});

test('a fresh terrain route version reaches the short and long path options', () => {
    const body = new AgentSprite({ id: 'traveler', status: AgentStatus.WORKING }, {
        deferInitialTarget: true, getRoutingContext: () => ({ routeVersion: 73 }),
    });
    const from = { tileX: 1, tileY: 2 };
    for (const tileX of [2, 30]) assert.equal(body._pathOptions(from, { tileX, tileY: 2 })?.routeVersion, 73);
});

test('the first team ring member depends on the centroid, independent of the world origin', () => {
    const ids = ['a', 'b', 'c', 'd'];
    const relationship = { teamToMembers: new Map([['team', ids]]) };
    const first = [];
    setActiveMarkGovernor({ admit: (_tier, x, y) => { first.push([x, y]); return { draw: false }; } });
    try {
        for (const k of [0, 1000]) {
            const points = [[-10, -10], [10, -10], [10, 10], [-10, 10]];
            const sprites = new Map(ids.map((id, i) => [id, { x: k + points[i][0], y: k + points[i][1] }]));
            drawCouncilRings({}, { relationship, agentSprites: sprites });
        }
    } finally {
        setActiveMarkGovernor(null);
    }
    assert.deepEqual(first, [[-10, -10], [990, 990]]);
});

test('long hover, selected and handoff curves keep their spacing all the way to the target', () => {
    const from = { x: 0, y: 100 }, to = { x: 3600, y: 100 };
    const signal = { type: 'forge', routes: [{ from, to }] };
    for (const [key, step] of [['hoverBuildingSignal', 12], ['selectedBuildingSignal', 13], ['handoffs', 5]]) {
        const ctx = new RecordingContext();
        if (key === 'handoffs') drawVillageDirectorOverlays(ctx, { handoffs: [{ from, to }], motionScale: 0 });
        else drawVillageDirectorGround(ctx, { [key]: signal });
        const xs = ctx.calls.filter(call => call[0] === 'fillRect').map(call => call[3]);
        assert.equal(xs[1] - xs[0], step, key);
        assert.ok(xs.at(-1) >= to.x - step, key);
    }
});

test('a missing, departing or pending parent leaves the child in its Portal queue', () => {
    const agent = { id: 'child', parentSessionId: 'parent' };
    const sprite = { agent };
    const parent = { agent: { id: 'parent' } };
    const entry = { agent, sprite };
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        agentSprites: new Map([[agent.id, sprite]]), _portalEntryQueue: [entry],
        arrivalDeparture: {
            beginAgentArrival: () => assert.fail('unexpected Village Gate arrival'),
            beginSubagentDispatch: () => assert.fail('unexpected dispatch'),
            isArrivalPending: id => id === 'parent' && parent.pending,
        },
        _subagentLandingTile: () => assert.fail('the queued child must stay put'),
    });
    for (const unavailable of [null, { ...parent, leaving: true }, { ...parent, isArrivalPending: () => true }, parent]) {
        if (unavailable) renderer.agentSprites.set('parent', unavailable);
        parent.pending = unavailable === parent;
        assert.equal(renderer._beginRelationshipArrival(agent), false);
        assert.deepEqual(renderer._portalEntryQueue, [entry]);
    }
});

test('Canvas and hybrid frames pass the active grade to both sky and aerial haze', t => {
    installFrameCanvas(t);
    const weather = { type: 'clear', fog: 0.3 };
    const atmosphere = { weather, lightGrade: evaluateGrade({ minuteOfDay: 1080, weather }) };
    for (const postFx of [false, true]) {
        const { renderer, ctx } = frameFixture({ atmosphere });
        renderer.postFx = { isActive: () => postFx, render: () => true };
        let sky;
        renderer.skyRenderer.draw = (_, options) => { sky = options; };
        const strips = [];
        ctx.createPattern = (canvas, repeat) => {
            if (repeat === 'repeat-x') strips.push(canvas);
            return {};
        };
        renderWorldFrame(renderer);
        assert.equal(sky.postFx, postFx);
        assert.equal(strips.length, 1);
        drawCanvasAerialHaze(ctx, { viewport: renderer._screenViewport(), atmosphere, zoom: renderer.camera.zoom, postFx });
        assert.equal(strips[0], strips[1], 'the frame used the same cached haze strip as the matching grade');
    }
});

test('World teardown releases cached lamp mask canvases without a GPU frame', t => {
    installFrameCanvas(t);
    const source = { getContext: () => ({ getImageData: () => ({ data: new Uint8ClampedArray(10 * 40 * 4).fill(255) }) }) };
    const [mask] = lampSilhouetteRecords([{
        sprite: { x: 60, y: 60 }, contentKey: 'teardown',
        cast: { dx: 30, dy: 0, distance: 30, height: 24, room: 26 },
        record: { source, sx: 0, sy: 0, sw: 10, sh: 40, x: 55, y: 20, width: 10, height: 40 },
    }], { strength: 1 });
    assert.ok(mask.source.width > 0);
    releaseWorldFrameCaches({});
    assert.deepEqual([mask.source.width, mask.source.height], [0, 0]);
});
