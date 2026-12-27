import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { layoutAttentionPlates } from '../../claudeville/src/presentation/character-mode/AttentionPlates.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { OVERLAY_LAYER_ATTENTION, OverlayOccupancyGrid } from '../../claudeville/src/presentation/character-mode/SlotAuction.js';
import { publishReservedBox } from '../../claudeville/src/presentation/shared/ReservedRects.js';

const ctx = { font: '', measureText: text => ({ width: String(text).length * 7 }) };
const camera = { worldToScreen: (x, y) => ({ x, y }) };
const viewport = { width: 1600, height: 900 };
const NOW = 1_800_000_000_000;
const STATUSES = ['waiting_on_user', 'errored', 'rate_limited'];

function random(seed) {
    let state = seed >>> 0;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 0x100000000;
    };
}

function alerting(id, x, y, status = 'waiting_on_user', order = 0) {
    return { x, y, agent: { id, name: `Agent ${id}`, status, statusSince: NOW - 1000 * (order + 1) } };
}

// Every agent stands in full view, so every one must keep its beacon.
const SCENES = {
    mixed: (rand, i) => [40 + rand() * 1520, 130 + rand() * 740, STATUSES[i % 3]],
    outage: (rand, i) => [40 + rand() * 1520, 130 + rand() * 740, i < 20 ? 'waiting_on_user' : 'rate_limited'],
    knot: (rand, i) => [700 + rand() * 90, 400 + rand() * 90, STATUSES[i % 3]],
};

function storm(scene, count) {
    const rand = random(0x2a06);
    const sprites = Array.from({ length: count }, (_, i) => {
        const [x, y, status] = SCENES[scene](rand, i);
        return alerting(`agent-${i}`, x, y, status, i);
    });
    const state = {};
    const grid = new OverlayOccupancyGrid();
    let clock = NOW;
    return {
        sprites,
        state,
        frame() {
            clock += 33;
            for (const sprite of sprites) {
                sprite.x += (rand() - 0.5) * 2;
                sprite.y += (rand() - 0.5) * 2;
            }
            // The live planner reserves every alerting body before the plates.
            grid.beginFrame();
            for (const { x, y } of sprites) grid.reserve(x - 17, y - 62, x + 17, y, OVERLAY_LAYER_ATTENTION);
            const start = performance.now();
            const layout = layoutAttentionPlates(ctx, {
                sprites, camera, viewport, state, dwellNow: clock, now: clock, occupancyGrid: grid,
            });
            return { layout, ms: performance.now() - start };
        },
    };
}

function medianFrame(scene, count) {
    const run = storm(scene, count);
    for (let i = 0; i < 30; i++) run.frame();
    const times = Array.from({ length: 61 }, () => run.frame().ms).sort((a, b) => a - b);
    return times[30];
}

for (const count of [300, 500]) {
    for (const scene of Object.keys(SCENES)) {
        test(`${scene} storm: ${count} alerting agents lay out with state in under 5 ms`, () => {
            // A busy host only ever adds time, so the best of three medians counts.
            let best = Infinity;
            for (let attempt = 0; attempt < 3 && best >= 5; attempt++) best = Math.min(best, medianFrame(scene, count));
            assert.ok(best < 5, `median ${best.toFixed(2)} ms`);
        });

        test(`${scene} storm: ${count} agents each keep a beacon and one place on a plate`, () => {
            const run = storm(scene, count);
            for (let i = 0; i < 40; i++) {
                const { layout } = run.frame();
                assert.equal(layout.count, count);
                const beacons = new Set(layout.beacons.map(beacon => beacon.id));
                const seats = layout.plates.flatMap(plate => plate.ids);
                assert.equal(beacons.size, count);
                assert.equal(seats.length, count, 'no agent is on two plates');
                assert.equal(new Set(seats).size, count);
                const words = new Map(layout.plates.flatMap(plate => plate.ids.map(id => [id, plate.word])));
                for (const { agent } of run.sprites) {
                    if (agent.status !== 'waiting_on_user') continue;
                    assert.ok(beacons.has(agent.id));
                    assert.equal(words.get(agent.id), 'NEEDS YOU');
                }
                assert.ok(run.state.pairNear.size <= count * 2, `${run.state.pairNear.size} stored links`);
            }
        });
    }
}

test('a storm gives waits on the operator their slots before the larger outage group', () => {
    const outage = Array.from({ length: 60 }, (_, i) => alerting(`limit-${i}`, 780 + (i % 10) * 4, 420 + Math.floor(i / 10) * 4, 'rate_limited', i));
    // Just above the crowd, so only the group's plate contends for its slot.
    const wait = alerting('wait', 798, 414);
    const at = sprites => layoutAttentionPlates(ctx, { sprites, camera, viewport, state: {}, dwellNow: NOW, now: NOW });
    const alone = at([wait]).plates[0].rect;
    const crowded = at([...outage, wait]).plates.find(plate => plate.ids[0] === 'wait');
    assert.equal(crowded.word, 'NEEDS YOU');
    assert.equal(crowded.rect.top, alone.top, 'the wait keeps the slot over its own head');
});

test('a knot outlives the member that linked it, and a stranger still waits out the dwell', () => {
    const state = {};
    const at = (sprites, clock) => layoutAttentionPlates(ctx, { sprites, camera, viewport, state, dwellNow: clock, now: NOW })
        .plates.map(plate => [...plate.ids].sort().join()).sort();
    const knot = ['a', 'b', 'c', 'd'].map((id, i) => alerting(id, 400 + i * 20, 400, 'waiting_on_user', i));
    assert.deepEqual(at(knot, 1000), ['a,b,c,d']);
    for (const gone of ['a', 'b', 'c']) {
        const rest = knot.filter(sprite => sprite.agent.id !== gone);
        assert.equal(at(rest, 1100).length, 1, `${gone} leaves the others in one knot`);
        assert.deepEqual(at(knot, 1200), ['a,b,c,d']);
    }

    const stranger = alerting('e', 1200, 400);
    assert.equal(at([...knot, stranger], 1300).length, 2);
    stranger.x = 520;
    assert.equal(at([...knot, stranger], 1400).length, 2, 'a passer-by does not join at once');
    assert.equal(at([...knot, stranger], 1800).length, 2);
    assert.deepEqual(at([...knot, stranger], 1950), ['a,b,c,d,e']);
});

test('links and knots of departed agents are pruned', () => {
    const state = {};
    const crowd = Array.from({ length: 80 }, (_, i) => alerting(`p-${i}`, 400 + i, 400, 'errored', i));
    const at = (sprites, clock) => layoutAttentionPlates(ctx, { sprites, camera, viewport, state, dwellNow: clock, now: NOW });
    at(crowd, 10_000);
    assert.equal(state.knotOf.size, 80);
    assert.equal(state.pairNear.size, 79, 'one link per joined agent, never one per pair');
    at(crowd.slice(0, 1), 16_000);
    at(crowd.slice(0, 1), 22_000);
    assert.equal(state.knotOf.size, 1);
    assert.equal(state.pairNear.size, 0);
});

function bodyRenderer(sprites, zoom = 3) {
    return {
        camera: { zoom, worldToScreen: (x, y) => ({ x, y }) },
        _snapshotAllSprites: () => sprites,
        _crowdStats: { congestedAgents: 0 }, _annotationMode: 'full',
    };
}

function bodyMode(renderer, sprites) {
    return IsometricRenderer.prototype._agentRenderMode.call(renderer, { width: 1280, height: 800 }, sprites).body;
}

test('the Canvas fallback keeps crowd impostors above 2.2x zoom, the GPU keeps full bodies', () => {
    const crowd = gpuWorldEnabled => Array.from({ length: 100 }, () => ({ x: 100, y: 100, gpuWorldEnabled }));
    for (const [gpu, mode] of [[false, 'compact'], [true, 'full']]) {
        const sprites = crowd(gpu);
        assert.equal(bodyMode(bodyRenderer(sprites), sprites), mode);
    }
    const few = crowd(false).slice(0, 40);
    assert.equal(bodyMode(bodyRenderer(few), few), 'full', 'a small village is never compacted');
});

test('a mass outage on Canvas caps full bodies: waits first, selected and hovered always', () => {
    const sprites = Array.from({ length: 500 }, (_, i) => ({
        ...alerting(`s-${i}`, 100, 100, i >= 490 ? 'waiting_on_user' : 'rate_limited', i),
        gpuWorldEnabled: false, selected: i === 0, hovered: i === 1,
        isArrivalPending: () => false, _archiveFadeProgress: () => 0,
        _setBodyBox() {}, _drawNameTag() {},
    }));
    const renderer = bodyRenderer(sprites);
    const drawImpostors = () => {
        const mode = bodyMode(renderer, sprites);
        const folded = new Set();
        for (const sprite of sprites) {
            sprite._drawBudgetImpostor = () => folded.add(sprite.agent.id);
            AgentSprite.prototype._drawAtScreenPosition.call(sprite, {}, 3, mode);
        }
        return folded;
    };
    const folded = drawImpostors();
    const full = sprites.filter(sprite => !folded.has(sprite.agent.id));
    assert.equal(full.length, 32 + 2);
    for (const sprite of sprites) {
        if (sprite.selected || sprite.hovered || sprite.agent.status === 'waiting_on_user') assert.ok(full.includes(sprite));
    }

    // The GPU owns its own body LOD and never folds an action-needed agent.
    for (const sprite of sprites) sprite.gpuWorldEnabled = true;
    assert.equal(drawImpostors().size, 0);

    // The storm clears: the same agents get their bodies back.
    for (const sprite of sprites) sprite.gpuWorldEnabled = false;
    sprites.length = 60;
    assert.equal(drawImpostors().size, 0);
});

test('an identity plate with no clear slot near its feet stays there', () => {
    const selected = {
        x: 800, y: 450, selected: true, hovered: false, gpuWorldEnabled: true,
        agent: { id: 'one', name: 'One', status: 'working' },
    };
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        camera: { zoom: 1, worldToScreen: (x, y) => ({ x, y }), screenToWorld: (x, y) => ({ x, y }) },
        overlayCtx: ctx,
        agentSprites: new Map([['one', selected]]),
        _overlayNameRects: [], _overlayReservedRects: [], _overlayRegionCounts: new Map(),
        _attentionWorldRects: [], _overlayPrioritizedSprites: [], _overlayBubbleSprites: [],
        _overlayNameGrid: IsometricRenderer.prototype._createRectGrid(),
        _overlayBubbleGrid: IsometricRenderer.prototype._createRectGrid(),
        _screenViewport: () => viewport, _agentVisibleOnScreen: () => true,
        _assignAgentBubbleSlots() {}, getReadMode: () => false,
        markGovernor: { reserve() {} },
    });
    const shiftUnder = (box) => {
        publishReservedBox('nfs-test', box);
        try {
            renderer._assignAgentOverlaySlots([selected], 1);
            return Math.abs(selected.labelShiftX) + Math.abs(selected.labelShiftY);
        } finally {
            publishReservedBox('nfs-test', null);
        }
    };
    assert.ok(shiftUnder({ left: 780, top: 440, right: 820, bottom: 480 }) > 0, 'steps clear of a small obstacle');
    assert.equal(shiftUnder({ left: 300, top: 150, right: 1300, bottom: 750 }), 0, 'never crosses the viewport');
});
