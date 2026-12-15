import test from 'node:test';
import assert from 'node:assert/strict';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { AgentMotionController } from '../../claudeville/src/presentation/character-mode/AgentMotionController.js';
import { BuildingSprite } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import { SpriteRenderer } from '../../claudeville/src/presentation/character-mode/SpriteRenderer.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import {
    appendDepthSortedDrawables, cullDepthSortedDrawables, drawDepthSortedDrawables, updateAgentWorldOcclusion,
} from '../../claudeville/src/presentation/character-mode/DrawablePass.js';

function village(buildings, agentSprites) {
    return Object.assign(Object.create(BuildingSprite.prototype), {
        buildings, agentSprites, _visitorCountByType: new Map(), _visitorStatusByType: new Map(),
        _visitorRepoByType: new Map(), _roomSlotsByType: new Map(), roomGlass: { roomCount: () => 2 },
        _repoProfileFor: project => project,
    });
}

test('tile candidates agree with exhaustive visits, including overlaps, edges and in-place changes', () => {
    const forge = new Building({ type: 'forge', x: -4, y: 2, visitTiles: [{ tileX: 0.5, tileY: 4.1 }] });
    const mine = new Building({ type: 'mine', x: 0, y: 4, visitTiles: [{ tileX: -1.1, tileY: 4 }] });
    const custom = { type: 'archive', isAgentVisiting: a => a.id === '2' && a.position.tileY >= 4 };
    const sprites = Array.from({ length: 103 }, (_, i) => ({
        agent: { id: String(i), status: i % 5 ? 'working' : 'waiting_on_user', project: 'project' + i % 3 },
        ...tileToWorld(i % 12 - 5.5, 3 + Math.floor(i / 12) * 0.4),
    }));
    Object.assign(sprites[2], tileToWorld(0.5, 4.1));
    Object.assign(sprites[3], tileToWorld(1.22, 4.1));
    Object.assign(sprites[4], tileToWorld(1.22001, 4.1));
    sprites[5].visitRole = 'queue';
    sprites[6].visitRole = 'rest';
    const buildings = [forge, custom, mine];
    const reference = village(buildings.map(b => ({ type: b.type, isAgentVisiting: a => b.isAgentVisiting(a) })),
        sprites.map(s => ({ ...s })));
    const actual = village(buildings, sprites);
    function compare() {
        reference._updateVisitorCounts();
        actual._updateVisitorCounts();
        for (const key of ['_visitorCountByType', '_visitorStatusByType', '_workingIdsByType',
            '_routingIdsByType', '_visitorRepoByType', '_roomSlotsByType']) {
            assert.deepEqual(actual[key], reference[key], key);
        }
        assert.deepEqual(sprites.map(s => s._foldBuildingType), reference.agentSprites.map(s => s._foldBuildingType));
    }
    compare();
    assert.equal(sprites[2]._foldBuildingType, 'mine');
    const slots = actual._roomSlotsByType.get('forge');
    compare();
    assert.equal(actual._roomSlotsByType.get('forge'), slots);
    forge.visitTiles[0].tileX = 4.5;
    mine.position.tileY = 6;
    sprites[2].agent.targetBuildingType = 'forge';
    sprites[7].agent.status = 'errored';
    compare();
    assert.notEqual(actual._roomSlotsByType.get('forge'), slots);
    buildings.reverse();
    reference.buildings.reverse();
    compare();
});

test('ordinary building visits never copy session payloads, even on the first tick', () => {
    const agent = { id: 'worker', status: 'working', get dialogue() { assert.fail('copied an unrelated field'); } };
    const forge = new Building({ type: 'forge', x: 0, y: 0 });
    const host = village([forge], [{ agent, ...tileToWorld(2, 2) }]);
    host._updateVisitorCounts();
    assert.equal(host._visitorStatusByType.get('forge').working, 1);
});

test('stationary alpha hits reuse exact clips and invalidate mutable geometry, pose, selection and lift', () => {
    let probes = 0, lift = 0;
    const image = {}, dims = { w: 100, h: 100 };
    const mask = new Proxy(new Uint8Array(10000).fill(1), {
        get(target, key) { probes++; return target[key]; },
    });
    const assets = { get: () => image, getAnchor: () => [0, 0], getDims: () => dims, getMask: () => mask };
    const sprite = { x: 50, y: 60, _placeY: 60, _currentBridgeLift: () => lift,
        _bodyBox: { left: -10, right: 10, top: -44, bottom: -2 }, _poseCell: { sx: 0, sy: 0 } };
    const front = { kind: 'building-column', building: {}, entry: { id: 'building.forge' }, wx: 0, wy: 0,
        column: { worldLeft: 20, worldRight: 80 }, sortY: 100 };
    const far = { ...front, building: {}, wx: 900 };
    const frame = { agentSprites: [sprite], buildingDrawables: [front, far], assets, sprites: new SpriteRenderer(assets) };
    const run = () => { probes = 0; updateAgentWorldOcclusion(frame); return probes; };
    assert.equal(run(), 9);
    const first = sprite._worldOccluders[0];
    assert.deepEqual(first.clipRanges, [[20, 80]]);
    far.wx++;
    sprite._behindBuildingDrawable = null;
    assert.equal(run(), 0);
    assert.equal(sprite._behindBuildingDrawable, front);
    assert.equal(sprite._worldOccluders[0], first);
    for (const mutate of [
        () => sprite.x++, () => sprite._poseCell.sy++, () => sprite._bodyBox.top++,
        () => lift++, () => sprite.selected = true, () => front.cutaway = true,
        () => front.column.worldLeft++, () => front.sortY++, () => dims.w--,
    ]) {
        mutate();
        assert.ok(run() > 0);
        assert.equal(run(), 0);
    }
    assert.deepEqual(first.clipRanges, [[21, 80]]);
    front.kind = 'building-front';
    front.horizonY = 35;
    assert.ok(run() > 0);
    assert.equal(first.rowStart, 35);
    assert.equal(first.clipRanges, null);
    frame.buildingDrawables = [far];
    run();
    assert.equal(sprite._worldOccluders.length, 0);
    assert.equal(sprite._occludedByWorld, false);
    frame.buildingDrawables = [front];
    assert.ok(run() > 0);
    assets.getMask = () => new Uint8Array(10000);
    run();
    assert.equal(sprite._worldOccluders.length, 0);
    let opaque = true;
    frame.sprites.hitTest = () => opaque;
    run();
    assert.equal(sprite._worldOccluders.length, 1);
    opaque = false;
    run();
    assert.equal(sprite._worldOccluders.length, 0);
});

test('depth order replay matches cold sorting across ties, roster changes and in-place culls', () => {
    const target = [];
    const sprites = Array.from({ length: 103 }, (_, i) => ({
        agent: { id: String(i) }, x: i * 10, y: i % 5, draw() { this.calls = (this.calls || 0) + 1; },
    }));
    const frame = { agentSprites: sprites, buildingDrawables: [{ kind: 'building', building: {}, sortY: 2 }] };
    const camera = { screenToWorld: (x, y) => ({ x, y }) };
    const key = d => [d.sortY, d.kind, d.stableKey, d.sequence];
    let first;
    for (let i = 0; i < 12; i++) {
        if (i > 1) sprites[i].y = 3 - i;
        if (i === 4) sprites.reverse();
        if (i === 6) sprites.pop();
        target.length = 0;
        const fresh = [];
        appendDepthSortedDrawables(target, frame);
        appendDepthSortedDrawables(fresh, frame);
        assert.deepEqual(target.map(key), fresh.map(key));
        const wrapper = target.find(d => d.stableKey === '1');
        first ||= wrapper;
        assert.equal(wrapper, first);
        cullDepthSortedDrawables(target, camera, { width: 400, height: 200 }, 0, false);
        drawDepthSortedDrawables(null, target, { gpuWorldActive: true });
    }
    assert.equal(first.payload.calls, 12);
});

test('work pose and wait gates follow the controller through live role and tool changes', () => {
    const sprite = new AgentSprite({ id: 'test', status: 'working', currentTool: 'Read', turnState: 'working' },
        { deferInitialTarget: true });
    for (const change of [{}, { currentTool: 'Write' }, { turnState: 'tool_pending', pendingTool: 'Poll',
        backgroundPending: { kinds: ['agent'] } }, { turnState: 'working' }, { status: 'idle' }]) {
        Object.assign(sprite.agent, change);
        for (const role of [null, 'queue', null]) {
            sprite.visitRole = role;
            for (const building of ['archive', 'forge', 'forge']) {
                assert.equal(sprite._sustainedWorkStripGroup(building),
                    AgentMotionController._sustainedWorkStripGroup.call(sprite, building));
            }
            const ref = { agent: sprite.agent, _subagentWait: sprite._subagentWait };
            assert.equal(sprite._waitsForPint(2000), AgentMotionController._waitsForPint.call(ref, 2000));
            assert.deepEqual(sprite._subagentWait, ref._subagentWait);
        }
    }
});

test('profile pins survive selection changes, suspension and release without steady frame writes', () => {
    const calls = [];
    const assets = { _loadGeneration: 1, retainProfileAssets: (...args) => calls.push(args) };
    const sprite = new AgentSprite({ id: 'pins', status: 'working' }, { assets, deferInitialTarget: true });
    sprite._syncProfileOwnership('test-pins', ['body']);
    sprite._syncProfileOwnership('test-pins', []);
    assert.equal(calls.length, 1);
    sprite.selected = true;
    sprite._syncProfileOwnership('test-pins', []);
    assert.equal(calls[1][2].selected, true);
    assets._loadGeneration++;
    sprite._syncProfileOwnership('test-pins', []);
    assert.deepEqual(calls[2], calls[1]);
    sprite.releaseRenderResources();
    assert.equal(sprite._ownedProfileKey, '');
});

test('gate masks refresh in place, including head-only coverage and selected edge probes', () => {
    const sprite = { x: 50, y: 50, _bodyBox: { left: -20, right: 20, top: -40, bottom: 0 } };
    const alpha = { canvas: {}, mask: new Uint8Array(10000), x: 0, y: 0, w: 100, h: 100 };
    const gate = { id: 'prop.villageGate', getAlphaMask: () => alpha, _gpuCacheRevision: 0 };
    const frame = { agentSprites: [sprite], propDrawables: [{ sortY: 60, payload: { sprite: gate } }] };
    alpha.mask[18 * 100 + 50] = 1;
    alpha.mask[30 * 100 + 50] = 1;
    updateAgentWorldOcclusion(frame);
    assert.equal(sprite._occludedByWorld, true);
    updateAgentWorldOcclusion(frame);
    assert.equal(sprite._occludedByWorld, true);
    alpha.mask.fill(0);
    alpha.mask[13 * 100 + 50] = 1;
    gate._gpuCacheRevision++;
    updateAgentWorldOcclusion(frame);
    assert.equal(sprite._occludedByWorld, false);
    assert.equal(sprite._worldOccluders.length, 0);
    sprite.selected = true;
    updateAgentWorldOcclusion(frame);
    assert.equal(sprite._worldOccluders.length, 1);
    assert.equal(sprite._occludedByWorld, false);
    sprite._onOpenFloor = true;
    updateAgentWorldOcclusion(frame);
    assert.equal(sprite._worldOccluders.length, 0);
    sprite._onOpenFloor = false;
    updateAgentWorldOcclusion(frame);
    assert.equal(sprite._worldOccluders[0].image, alpha.canvas);
});

test('worker update matches the controller for dwell cadence, waits and arrival or departure holds', t => {
    let now = 100000;
    t.mock.method(Date, 'now', () => now);
    const create = () => {
        const agent = { id: 'cadence', status: 'working', turnState: 'working', currentTool: 'Write',
            targetBuildingType: 'forge', tokens: { input: 5 }, mood: { type: 'proud', intensity: 0.5 } };
        const sprite = new AgentSprite(agent, { deferInitialTarget: true });
        Object.assign(sprite, { waitTimer: 900, _lastBuildingType: 'forge', _fidgetCooldownMs: 6000 });
        return sprite;
    };
    const ref = create(), actual = create();
    for (const method of ['_restPlaceForState', '_waitsForPint', '_sustainedWorkStripGroup']) {
        ref[method] = AgentMotionController[method];
    }
    const fields = ['x', 'y', 'direction', 'frame', 'frameTimer', 'waitTimer', 'statusAnim', 'animState',
        'moving', '_stillSince', '_tokenFlowBurn', '_tokenFlowTotal', '_moodMoteBeat', '_subagentWait'];
    const expected = [], observed = [];
    for (let step = 0; step < 160; step++) {
        const dt = [16, 17, 33, 8][step % 4];
        now += dt;
        for (const sprite of [ref, actual]) {
            sprite._arrivalState = step < 5 ? 'pending' : 'visible';
            if (step === 40) sprite.agent.tokens.input += 3000;
            if (step === 80) sprite.agent.currentTool = 'Read';
            if (step === 130) sprite.agent.isDeparted = true;
        }
        AgentMotionController.update.call(ref, { spawn: (...args) => expected.push(args) }, dt);
        actual.update({ spawn: (...args) => observed.push(args) }, dt);
        for (const key of fields) assert.deepEqual(actual[key], ref[key], key + ' at ' + step);
        assert.deepEqual(observed, expected);
    }
});
