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
import { releaseWorldFrameCaches } from '../../claudeville/src/presentation/character-mode/WorldFrameRenderer.js';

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

test('only leafy crowns supply drifting petals, preserving the tree species', () => {
    const renderer = {
        camera: { zoom: 1, worldToScreen: () => ({ x: 30, y: 40 }) },
        _screenViewport: () => ({ width: 100, height: 100 }),
        treePropSprites: ['pine', 'oak', 'poplar', 'birch'].map(species => ({ tree: { species }, tileX: 0, tileY: 0 })),
        foliageRenderer: { _shedOf: key => key.startsWith('poplar.') ? 1 : 0 },
    };
    const anchors = IsometricRenderer.prototype._collectCanopyAnchors.call(renderer);
    assert.deepEqual(anchors.map(anchor => anchor.species), ['oak', 'birch']);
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
