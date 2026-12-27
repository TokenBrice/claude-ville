import test from 'node:test';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import vm from 'node:vm';

import { MAP_SIZE } from '../../claudeville/src/config/constants.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { DENSE_CROWD_AGENTS } from '../../claudeville/src/presentation/character-mode/CrowdOrca.js';
import { createTrackedRosterMap } from '../../claudeville/src/presentation/character-mode/CrowdStepper.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import {
    FLOW_REBUILD_WINDOW_MS,
    Pathfinder,
    SINK_COUNT,
} from '../../claudeville/src/presentation/character-mode/Pathfinder.js';
import { tileToWorld, worldToTile } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { poseOverlapCost, POSE_CLEARANCE_PX, POSE_OCCLUSION_COST } from '../../claudeville/src/presentation/character-mode/VisitTileAllocator.js';

// Phase 3A — what a 300-body village costs: the crowd step, its arrivals fan
// and the two-second flow-field rebuilds stay bounded, and hold no sprite.

const FRAME_MS = 1000 / 60;
const SINKS_PER_FRAME = 4;

function rng(seed) {
    let state = seed >>> 0;
    return () => ((state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 4294967296);
}

function createHost(sprites = []) {
    const renderer = Object.create(IsometricRenderer.prototype);
    renderer.agentSprites = createTrackedRosterMap(sprites.map((sprite) => [sprite.agent.id, sprite]));
    renderer.gateTransits = new Map();
    renderer._laneTiles = new Map();
    renderer._localAvoidanceMetrics = {};
    renderer._markSpritesDirty = () => {};
    renderer._isSpritePositionWalkable = () => true;
    renderer._isSpriteStandable = () => true;
    renderer._ensureBridgeTraffic = () => null;
    return renderer;
}

// A walker that strides on its own first, as AgentSprite.update does, and
// turns to a new random stop when it lands.
function makeWalker(id, random, area) {
    const pick = () => ({ x: (random() - 0.5) * area, y: 400 + random() * area * 0.5 });
    const start = pick();
    const goal = pick();
    return {
        agent: { id }, ...start, targetX: goal.x, targetY: goal.y, waypoints: [goal],
        moving: true, chatting: false, selected: false, motionScale: 1, frame: 0, walkFrame: 0,
        _strideDistance: 0, _stridePhase: 0, _gaitSpeed: 0.75, _stepStartX: NaN, _stepStartY: NaN, _stepLength: 0,
        _followGap: false, _followYield: false, _followYieldMs: 0, _followKnotMs: 0,
        steeredPosition: AgentSprite.prototype.steeredPosition,
        _yieldToLeader: AgentSprite.prototype._yieldToLeader,
        stride(dt) {
            if (this._yieldToLeader(dt)) return;
            this._stepStartX = this.x;
            this._stepStartY = this.y;
            this._stepLength = 0.75 * dt / FRAME_MS;
            const dx = this.targetX - this.x;
            const dy = this.targetY - this.y;
            const distance = Math.hypot(dx, dy);
            if (distance <= this._stepLength) {
                const next = pick();
                this.waypoints = [next];
                this.targetX = next.x;
                this.targetY = next.y;
            }
            this.x += dx / distance * this._stepLength;
            this.y += dy / distance * this._stepLength;
        },
    };
}

function walkFrame(renderer, walkers, dt = FRAME_MS) {
    for (const walker of walkers) walker.stride(dt);
    renderer._applyLocalAvoidance(walkers, dt);
}

// ---- Arrivals fan ---------------------------------------------------------

// The all-pairs fan `_fanArrivals` replaced, for walkers on a flat village.
function referenceFan(renderer, movingSprites) {
    const standing = [...renderer.agentSprites.values()].filter((sprite) => renderer._isPlanted(sprite));
    const landing = [];
    const poseCost = (a, b) => (Math.abs(a.x - b.x) >= POSE_CLEARANCE_PX ? 0 : poseOverlapCost(a.x - b.x, a.y - b.y));
    const inBox = (a, b) => Math.abs(a.x - b.x) < 14 && Math.abs(a.y - b.y) < 8;
    const reach = (sprite) => Math.hypot(sprite.targetX - sprite.x, sprite.targetY - sprite.y);
    const arrivals = [...movingSprites].sort((a, b) => reach(a) - reach(b) || a.agent.id.localeCompare(b.agent.id));
    for (const sprite of arrivals) {
        const stop = { x: sprite.targetX, y: sprite.targetY };
        const stacked = standing.find((other) => inBox(other, stop)) || landing.find((other) => inBox(other, stop));
        const overlaps = (other) => poseCost(stop, other) >= POSE_OCCLUSION_COST;
        if (!stacked && !standing.some(overlaps) && !landing.some(overlaps)) {
            landing.push(stop);
            continue;
        }
        const anchor = stacked || stop;
        const taken = [...standing, ...landing];
        let best = null;
        let bestCost = Infinity;
        for (let scale = 1; scale <= 2 && bestCost > 0; scale++) {
            for (let index = 1; index <= 8 && bestCost > 0; index++) {
                const place = renderer._fanRingPlace(anchor, index, `${sprite._lastBuildingType}|${anchor.x | 0},${anchor.y | 0}`, scale);
                let cost = 0;
                for (const other of taken) {
                    if (inBox(other, place)) cost = Math.max(cost, Math.hypot(other.x - place.x, other.y - place.y) < 3 ? Infinity : 1000);
                    cost = Math.max(cost, poseCost(place, other));
                    if (cost >= bestCost) break;
                }
                if (cost < bestCost) {
                    best = place;
                    bestCost = cost;
                }
            }
        }
        if (!best || (!stacked && taken.some((other) => poseCost(best, other) >= POSE_OCCLUSION_COST))) {
            landing.push(stop);
            continue;
        }
        sprite.targetX = best.x;
        sprite.targetY = best.y;
        landing.push(best);
    }
}

function arrivalScene() {
    const random = rng(5);
    const stops = Array.from({ length: 150 }, () => ({ x: Math.round((random() - 0.5) * 1000), y: Math.round(400 + random() * 500) }));
    const standing = Array.from({ length: 300 }, (_, i) => ({
        agent: { id: `standing-${i}` }, moving: false,
        x: stops[i % 150].x + (i % 3) * 16, y: stops[i % 150].y + (i % 5) * 9,
    }));
    const arrivals = Array.from({ length: 300 }, (_, i) => {
        const stop = stops[(i * 7) % 150];
        return {
            agent: { id: `arrival-${i}` }, moving: true, _stepStartX: 1, _lastBuildingType: 'forge',
            x: stop.x - 6 - random() * 3, y: stop.y, targetX: stop.x, targetY: stop.y, waypoints: [{ ...stop }],
        };
    });
    return { renderer: createHost([...standing, ...arrivals]), arrivals };
}

test('300 simultaneous arrivals fan onto the same places as the all-pairs scan, at a fraction of its cost', (t) => {
    const run = (fan) => {
        let ms = Infinity;
        let places = null;
        for (let round = 0; round < 12; round++) {
            const { renderer, arrivals } = arrivalScene();
            const start = performance.now();
            fan(renderer, arrivals);
            ms = Math.min(ms, performance.now() - start);
            places = arrivals.map((sprite) => [sprite.targetX, sprite.targetY]);
        }
        return { ms, places };
    };
    const reference = run(referenceFan);
    const live = run((renderer, arrivals) => renderer._fanArrivals(arrivals));
    t.diagnostic(`300 arrivals over 300 standing: ${live.ms.toFixed(2)} ms, all-pairs ${reference.ms.toFixed(2)} ms`);
    assert.deepEqual(live.places, reference.places);
    assert.ok(live.ms * 1.5 < reference.ms, `binned fan ${live.ms.toFixed(2)} ms vs all-pairs ${reference.ms.toFixed(2)} ms`);
});

// ---- Retention ------------------------------------------------------------

test('a departed sprite is unreachable from every crowd pool once its last step returns', async () => {
    v8.setFlagsFromString('--expose-gc');
    const collect = vm.runInNewContext('gc');
    const random = rng(11);
    const renderer = createHost();
    const refs = [];
    (() => {
        const walkers = Array.from({ length: 140 }, (_, i) => makeWalker(`w-${i}`, random, 700));
        for (const walker of walkers) renderer.agentSprites.set(walker.agent.id, walker);
        for (let frame = 0; frame < 4; frame++) walkFrame(renderer, walkers);
        // One arrival inside another body, so the fan holds them too.
        Object.assign(walkers[0], { targetX: walkers[1].x, targetY: walkers[1].y, x: walkers[1].x - 5, y: walkers[1].y, waypoints: [] });
        renderer._applyLocalAvoidance(walkers, FRAME_MS);
        for (const walker of walkers) refs.push(new WeakRef(walker));
    })();
    const pools = renderer._orcaPools;
    assert.ok(pools.pool.length >= 140);
    assert.ok(pools.pool.every((desc) => desc.sprite === null), 'recycled descriptors drop their sprite');
    assert.equal(pools.seenSet.size, 0);
    assert.equal(pools.scratchBlocker.other, null);

    // The village empties without another crowd step.
    renderer.agentSprites.clear();
    await new Promise((resolve) => setTimeout(resolve, 0));
    collect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    collect();
    assert.equal(refs.filter((ref) => ref.deref()).length, 0, 'no departed sprite survives collection');
});

// ---- Gate doors -----------------------------------------------------------

test('the gate-door probe reads the step bins, agrees with a full scan and never trusts bins of another roster', () => {
    const inZone = ({ x, y }) => {
        const { tileX, tileY } = worldToTile(x, y);
        return tileX >= 17 && tileX <= 21 && tileY >= 38 && tileY <= 39.5;
    };
    const crowd = Array.from({ length: 40 }, (_, i) => ({ agent: { id: `far-${i}` }, moving: false, ...tileToWorld(5 + i % 8, 5 + (i >> 3)) }));
    let hits = 0;
    for (let tileX = 16; tileX <= 22; tileX += 0.5) {
        for (let tileY = 37; tileY <= 40; tileY += 0.25) {
            const probe = { agent: { id: 'probe' }, moving: false, ...tileToWorld(tileX, tileY) };
            const renderer = createHost([...crowd, probe]);
            renderer._applyLocalAvoidance([], FRAME_MS);
            const scan = renderer.agentSprites.values;
            renderer.agentSprites.values = () => assert.fail('a covered roster must not be walked');
            assert.equal(renderer._hasAgentNearGate(), inZone(probe), `${tileX},${tileY}`);
            renderer.agentSprites.values = scan;
            if (inZone(probe)) hits++;
        }
    }
    assert.ok(hits > 20);

    const renderer = createHost(crowd);
    renderer._applyLocalAvoidance([], FRAME_MS);
    assert.equal(renderer._hasAgentNearGate(), false);
    // Same-size replacement (delete + set) must invalidate the cached bins.
    renderer.agentSprites.delete('far-0');
    renderer.agentSprites.set('late', { agent: { id: 'late' }, ...tileToWorld(19, 39) });
    assert.equal(renderer.agentSprites.size, crowd.length);
    assert.equal(renderer._hasAgentNearGate(), true, 'a same-size roster swap near the gate opens the doors');

    // A plain untrackable Map falls back safely without trusting stale bins.
    const plainHost = createHost(crowd);
    plainHost.agentSprites = new Map(crowd.map((sprite) => [sprite.agent.id, sprite]));
    plainHost._applyLocalAvoidance([], FRAME_MS);
    plainHost.agentSprites.delete('far-0');
    plainHost.agentSprites.set('late', { agent: { id: 'late' }, ...tileToWorld(19, 39) });
    assert.equal(plainHost._hasAgentNearGate(), true, 'plain Map swaps also open the doors');
});

// ---- Alternate-frame solves -----------------------------------------------

test('a dense crowd holds clear walkers for one frame at most, never the selected one, and never stacks', () => {
    const random = rng(21);
    // Spaced starts: only the crowd step itself may bring two bodies together.
    const walkers = Array.from({ length: 200 }, (_, i) => Object.assign(makeWalker(`w-${i}`, random, 1000), {
        x: (i % 20) * 50 - 475, y: 420 + Math.floor(i / 20) * 48,
    }));
    walkers[3].selected = true;
    const renderer = createHost(walkers);
    const solvedAt = new Map();
    let held = 0;
    for (let frame = 0; frame < 400; frame++) {
        const starts = walkers.map(({ x, y }) => ({ x, y }));
        walkFrame(renderer, walkers);
        held += renderer.getCrowdOrcaDiagnostics().heldSolves;
        for (let i = 0; i < walkers.length; i++) {
            const walker = walkers[i];
            const last = walker._orcaSolve?.frame ?? -1;
            if (solvedAt.get(walker) === last && !walker._followYield && walker._stepLength > 0) {
                assert.ok(frame - last <= 1, 'a walker never holds two frames running');
                assert.notEqual(walker, walkers[3], 'the selected walker solves every frame');
                const moved = Math.hypot(walker.x - starts[i].x, walker.y - starts[i].y);
                assert.ok(moved > 0.5, `a held walker keeps its stride, moved ${moved.toFixed(3)} px`);
            }
            solvedAt.set(walker, last);
            for (let j = i + 1; j < walkers.length; j++) {
                assert.ok(Math.hypot(walker.x - walkers[j].x, walker.y - walkers[j].y) >= 3, 'no pair stacks under 3 px');
            }
        }
    }
    assert.ok(held / 400 > 40, `${(held / 400).toFixed(1)} of 200 walkers held per frame`);

    // Long frames and small crowds solve everyone, every frame.
    walkFrame(renderer, walkers, 33);
    assert.equal(renderer.getCrowdOrcaDiagnostics().heldSolves, 0);
    const few = walkers.slice(0, DENSE_CROWD_AGENTS - 1);
    const small = createHost(few);
    for (let frame = 0; frame < 4; frame++) walkFrame(small, few);
    assert.equal(small.getCrowdOrcaDiagnostics().heldSolves, 0);
});

// ---- Flow-field rebuild budget --------------------------------------------

test('a new crowd window rebuilds a few sinks per frame, and the waiting ones answer from their last field', () => {
    let now = 0;
    const grid = new Uint8Array(MAP_SIZE * MAP_SIZE).fill(1);
    const seeds = Array.from({ length: SINK_COUNT }, (_, sink) => ({ tileX: 2 + (sink % 4) * 11, tileY: 2 + (sink >> 2) * 11 }));
    const build = () => {
        const pathfinder = new Pathfinder(grid.slice(), { clock: () => now });
        for (let sink = 0; sink < SINK_COUNT; sink++) pathfinder.setSinkTiles(sink, []);
        seeds.forEach((seed, sink) => pathfinder.setSinkTiles(sink, [seed]));
        return pathfinder;
    };
    const from = { tileX: 20, tileY: 20 };
    const crowd = (count) => new Map([['18,18', count], ['22,19', count]]);
    const routeAll = (pathfinder, congestionTiles) => {
        for (const seed of seeds) {
            const route = pathfinder.findPath(from, seed, null, { congestionTiles });
            assert.deepEqual([route.at(-1).tileX, route.at(-1).tileY], [seed.tileX, seed.tileY]);
        }
        return pathfinder.getDiagnostics().flow;
    };

    const pathfinder = build();
    const cold = routeAll(pathfinder, crowd(1));
    assert.equal(cold.rebuilds, SINK_COUNT, 'a first use never waits');
    assert.equal(cold.budgetDeferrals, 0);

    now = FLOW_REBUILD_WINDOW_MS + 5;
    let flow = cold;
    const frames = Math.ceil(SINK_COUNT / SINKS_PER_FRAME);
    for (let frame = 1; frame <= frames; frame++) {
        // Two passes in one frame share its budget.
        routeAll(pathfinder, crowd(6));
        flow = routeAll(pathfinder, crowd(6));
        assert.equal(flow.rebuilds, SINK_COUNT + Math.min(SINK_COUNT, frame * SINKS_PER_FRAME), `frame ${frame}`);
        now += FRAME_MS;
    }
    assert.ok(flow.budgetDeferrals > 0);
    assert.equal(flow.adhocSearches, cold.adhocSearches, 'a waiting sink costs a trace, not an A* search');
    const settled = routeAll(pathfinder, crowd(6));
    assert.equal(settled.rebuilds, flow.rebuilds, 'the settled window rebuilds nothing more');
    assert.equal(settled.budgetDeferrals, flow.budgetDeferrals);

    // Every deferred sink ends on the field an unbudgeted pathfinder builds.
    const fresh = build();
    routeAll(fresh, crowd(6));
    for (let sink = 0; sink < SINK_COUNT; sink++) {
        assert.deepEqual(pathfinder._sinkViews[sink], fresh._sinkViews[sink], `sink ${sink}`);
    }

    // A walk-grid change is structural: every sink rebuilds on use.
    pathfinder.grid[19 * MAP_SIZE + 19] = 0;
    assert.equal(routeAll(pathfinder, crowd(6)).rebuilds, settled.rebuilds + SINK_COUNT);
});
