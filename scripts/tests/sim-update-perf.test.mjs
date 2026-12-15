import assert from 'node:assert/strict';
import test from 'node:test';

import { Agent } from '../../claudeville/src/domain/entities/Agent.js';
import { AgentEventStream } from '../../claudeville/src/presentation/character-mode/AgentEventStream.js';
import { AgentMotionController } from '../../claudeville/src/presentation/character-mode/AgentMotionController.js';
import { crowdStepper } from '../../claudeville/src/presentation/character-mode/CrowdStepper.js';
import { overlaySlotPlanner } from '../../claudeville/src/presentation/character-mode/OverlaySlotPlanner.js';
import { TaskboardBoardModel } from '../../claudeville/src/presentation/character-mode/TaskboardBoardModel.js';
import { VisitIntentManager } from '../../claudeville/src/presentation/character-mode/VisitIntentManager.js';
import { VisitTileAllocator } from '../../claudeville/src/presentation/character-mode/VisitTileAllocator.js';

test('tool routing follows fallback, nested inputs and the live Poll kind', () => {
    const agent = new Agent({ id: 'a', currentTool: 'Bash', currentToolInput: { command: 'git push' } });
    assert.equal(agent.targetBuildingType, 'harbor');
    agent.currentToolInput.command = 'npm test';
    assert.equal(agent.targetBuildingType, 'taskboard');
    agent.update({ lastTool: 'Read', currentTool: null });
    assert.equal(agent.lastKnownBuildingType, 'archive');
    agent.lastTool = 'Write';
    agent.lastToolInput = 'index.js';
    assert.equal(agent.lastKnownBuildingType, 'forge');
    agent.update({ currentTool: 'Poll', pendingTool: 'Poll', turnState: 'tool_pending', backgroundPending: { kinds: ['bash'] } });
    assert.equal(agent.targetBuildingType, 'watchtower');
    agent.backgroundPending.kinds[0] = 'agent';
    assert.equal(agent.targetBuildingType, null);
    agent.currentTool = 'Read';
    assert.equal(agent.targetBuildingType, 'archive');
});

test('unchanged plan rows reuse the fleet while in-place edits and departures invalidate it', () => {
    const sprites = Array.from({ length: 103 }, (_, i) => ({
        agent: { id: String(i), todos: [{ subject: 'Build', phase: 'One', status: 'pending' }] },
    }));
    const model = new TaskboardBoardModel();
    const board = now => {
        model.updateAgentSprites(sprites, now);
        return model.board({ agentSprites: sprites }).fleet;
    };
    const first = board(10);
    assert.equal(board(20), first);
    sprites[35].agent.todos[0].status = 'completed';
    const second = board(30);
    assert.equal(second[0].agentId, '35');
    assert.equal(second[0].done, 1);
    sprites[35].agent.name = 'Renamed';
    assert.equal(board(40)[0].text, 'Renamed · One');
    assert.equal(model.todosUpdatedAt.get('35'), 30);
    sprites[35].agent.isDeparted = true;
    assert.equal(board(50).length, 102);
    sprites.pop();
    assert.equal(board(60).length, 101);
    assert.equal(model.todosUpdatedAt.has('102'), false);
});

test('only gated tools are retried, in roster order, until admitted or removed', t => {
    const agents = new Map(Array.from({ length: 103 }, (_, i) => [String(i), {
        id: String(i), currentTool: 'Read', status: 'working',
    }]));
    const stream = new AgentEventStream({ agents });
    t.after(() => stream.dispose());
    assert.equal(stream.emitInitialToolEvents({ shouldEmit: e => e.agentId !== '5' }), 102);
    stream.setToolEventGate(() => false);
    const changed = agents.get('2');
    changed.currentTool = 'Write';
    stream._onUpdated(changed);
    const retried = [];
    assert.equal(stream.emitInitialToolEvents({ shouldEmit: e => retried.push(e.agentId) }), 2);
    assert.deepEqual(retried, ['2', '5']);
    let reads = 0;
    const get = agents.get.bind(agents);
    agents.get = id => { reads++; return get(id); };
    assert.equal(stream.emitInitialToolEvents(), 0);
    assert.equal(reads, 0);
    changed.currentTool = 'Bash';
    stream._onUpdated(changed);
    agents.delete('2');
    stream._onRemoved(changed);
    assert.equal(stream.emitInitialToolEvents({ shouldEmit: () => true }), 0);
    assert.equal(stream.emitInitialToolEvents({ force: true, shouldEmit: () => true }), 102);
});

test('intent winners preserve insertion ties and change exactly at sticky and expiry boundaries', t => {
    const manager = new VisitIntentManager();
    t.after(() => manager.dispose());
    const a = { priority: 1, confidence: 0.5, createdAt: 1, stickyUntil: 20, expiresAt: 30 };
    const b = { ...a, stickyUntil: 10, confidence: 1 };
    manager.intentsByAgent.set('a', new Map([[1, a], [2, { ...a }], [3, b]]));
    assert.equal(manager.getIntentForAgent('a', 10), a);
    assert.equal(manager.getIntentForAgent('a', 20), b);
    assert.equal(manager.getIntentForAgent('a', 30), null);
});

test('pose pressure excludes both records of the strongest owner and rebuilds once per auction column', () => {
    const allocator = new VisitTileAllocator();
    const now = Date.now();
    const slots = Array.from({ length: 18 }, (_, i) => ({ tileX: 6 + i, tileY: 10 }));
    const sprites = slots.map((tile, i) => ({ ...tile, agent: { id: String(i), teamName: 'crew' } }));
    allocator.updateContext({ agentSprites: sprites });
    const slot = slots[0];
    allocator.reservations.set('a', { ...slot, agentId: '0', expiresAt: now + 100 });
    allocator.reservations.set('b', { ...slot, tileX: 6.5, agentId: '1', expiresAt: now + 100 });
    const top = allocator._poseLeaders(slot, now);
    assert.equal(allocator._posePressure(slot, '0', now, top), 74);
    assert.equal(allocator._posePressure(slot, '1', now, top), 180);
    assert.equal(allocator._posePressure(slot, '0', now + 100), 24);
    allocator.cleanup(now + 100);
    const building = { type: 'mine', visitTiles: slots };
    let scans = 0;
    const scan = allocator._poseLeaders.bind(allocator);
    allocator._poseLeaders = (...args) => { scans++; return scan(...args); };
    const requests = sprites.slice(0, 8).map(sprite => ({ sprite, agent: sprite.agent, building, candidates: slots }));
    allocator.allocateBatch(requests, { now: now + 100 });
    assert.ok(scans > 0 && scans <= slots.length);
    assert.ok(allocator._relatedAgentIds('0').has('1'));
    sprites[1].agent.teamName = null;
    allocator.updateContext({ agentSprites: sprites });
    assert.equal(allocator._relatedAgentIds('0').has('1'), false);
});

test('road queries preserve Set order across bins and apply live walkability only nearby', () => {
    const roads = new Set(['4,4', '2,4', ...Array.from({ length: 100 }, (_, i) => (i + 30) + ',4')]);
    const origin = { tileX: 3, tileY: 4 };
    let checks = 0;
    const host = { getRoadTiles: () => roads, pathfinder: { isWalkable(x) { checks++; return x !== 4; } } };
    assert.deepEqual(AgentMotionController._nearestTileInSet(roads, origin), { tileX: 4, tileY: 4 });
    assert.deepEqual(AgentMotionController._findNearestRoadTile.call(host, origin, null), { tileX: 2, tileY: 4 });
    assert.ok(checks <= 2);
    assert.equal(AgentMotionController._findNearestRoadTile.call(host, origin, { tileX: 5, tileY: 4 }), null);
});

test('103-agent stride probes match full scans including ties and crossings between integration callbacks', () => {
    const sprites = Array.from({ length: 103 }, (_, i) => ({
        agent: { id: String(i) }, x: (i % 12) * 26 - 120, y: Math.floor(i / 12) * 24 + 450,
        targetX: 10, targetY: 600, moving: i % 7 !== 0, radius: 8 + i % 11,
        gaitSpeed: 42, steeredPosition: (x, y) => ({ x, y }),
    }));
    const host = {
        ...crowdStepper, agentSprites: new Map(sprites.map(s => [s.agent.id, s])),
        _markSpritesDirty() {}, _isSpritePositionWalkable: () => true, _fanArrivals() {}, _ensureBridgeTraffic: () => null,
        _findNarrowCorridorBlocker(desc, agents, count, out) {
            const expected = crowdStepper._findNarrowCorridorBlocker.call(this, desc, agents.slice(), count, {});
            const actual = crowdStepper._findNarrowCorridorBlocker.call(this, desc, agents, count, out);
            assert.equal(actual?.other, expected?.other);
            assert.equal(actual?.sameDirection, expected?.sameDirection);
            return actual;
        },
    };
    const moving = sprites.filter(s => s.moving);
    for (let frame = 0; frame < 16; frame++) {
        for (const s of moving) {
            s._stepStartX = s.x;
            s._stepStartY = s.y;
            s._stepLength = 1;
            s.x++;
        }
        host._applyLocalAvoidance(moving, 16);
    }
    assert.equal(host._orcaPools.stepOptions.queryCells, 1);
    assert.equal(host._orcaPools.stepOptions.contextSteering, true);
});

test('dense identity layout reuses geometry, caps region zero, and refreshes READ and operator labels', () => {
    const sprites = Array.from({ length: 103 }, (_, i) => ({
        agent: { id: String(i).padStart(3, '0'), name: 'A', status: 'working' },
        x: 10 + i % 10 * 9, y: 5 + Math.floor(i / 10) * 8,
    }));
    const host = {
        ...overlaySlotPlanner, agentSprites: new Map(sprites.map(s => [s.agent.id, s])),
        camera: { zoom: 2, worldToScreen: (x, y) => ({ x: 2 * x, y: 2 * y }), screenToWorld: (x, y) => ({ x: x / 2, y: y / 2 }) },
        _screenViewport: () => ({ width: 2520, height: 1396 }), _agentVisibleOnScreen: () => true,
        _reconcileChronicleBanners: () => null, getReadMode: () => false, getSpeechDisplay: () => 'auto',
        _overlayNameRects: [], _overlayRegionCounts: new Map(), _overlayNameGrid: overlaySlotPlanner._createRectGrid(),
        _overlayPrioritizedSprites: [], _overlayBubbleSprites: [], _attentionWorldRects: [],
    };
    const assign = () => host._assignAgentOverlaySlots(sprites, 2, { agentRenderMode: 'minimal' });
    const visible = () => sprites.filter(s => s.overlaySlot !== null);
    assign();
    assert.deepEqual(visible(), [sprites[0]]);
    const winner = sprites[0];
    const rect = winner._slotRect;
    sprites.reverse();
    assign();
    assert.equal(winner._slotRect, rect);
    assert.deepEqual(visible(), [winner]);
    sprites[0].agent.userNamed = true;
    assign();
    assert.equal(visible().length, 2);
    host.getReadMode = () => true;
    assign();
    const labels = visible().map(s => host._agentIdentityRect(s, s.overlaySlot));
    assert.ok(labels.length > 2);
    for (let i = 0; i < labels.length; i++) {
        for (let j = 0; j < i; j++) assert.equal(host._rectsOverlap(labels[i], labels[j]), false);
    }
});
