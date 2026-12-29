import test from 'node:test';
import assert from 'node:assert/strict';

import { Camera, islandAreaInWorldRect } from '../../claudeville/src/presentation/character-mode/Camera.js';
import { CameraDirector, scoreAgentCandidates } from '../../claudeville/src/presentation/character-mode/CameraDirector.js';

function makeCamera() {
    const camera = new Camera({
        clientWidth: 1680, clientHeight: 1032,
        style: {}, addEventListener() {}, removeEventListener() {},
    });
    camera.setSpriteMetrics(() => ({ dims: { w: 160, h: 180 }, anchor: [80, 160], mask: [1] }));
    return camera;
}

function roster() {
    return Array.from({ length: 500 }, (_, i) => ({
        id: String(i), status: 'working',
        x: (i * 641 % 1601) - 800,
        y: 300 + (i * 151 % 650),
    }));
}

test('500 agents: scoring and a landmark-constrained world box fit in 5 ms', t => {
    const camera = makeCamera();
    const bodies = roster();
    const box = { minX: -250, maxX: 250, minY: 500, maxY: 800 };
    const options = { owner: 'ambient:wide', maxZoom: 1, keepLandmarks: true, bodies };
    const plain = camera._poseForWorldBox(box, { ...options, keepLandmarks: false });
    const kept = camera._poseForWorldBox(box, options);
    assert.notDeepEqual(kept, plain, 'the fixture must require landmark clearance');

    // Warm up the grid and search. Use the median to exclude GC and scheduler stalls.
    const scores = [];
    const poses = [];
    const totals = [];
    for (let i = 0; i < 32; i++) {
        const start = performance.now();
        const candidates = scoreAgentCandidates(bodies);
        const split = performance.now();
        const pose = camera._poseForWorldBox(box, options);
        const end = performance.now();
        assert.equal(candidates.length, bodies.length);
        assert.deepEqual(pose, kept);
        if (i < 11) continue;
        scores.push(split - start);
        poses.push(end - split);
        totals.push(end - start);
    }
    const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
    const pose = median(poses);
    const total = median(totals);
    t.diagnostic(`median ms: score ${median(scores).toFixed(3)}, pose ${pose.toFixed(3)}, combined ${total.toFixed(3)}`);
    assert.ok(pose < 2, `pose median ${pose} ms`);
    assert.ok(total < 5, `combined median ${total} ms`);
});

test('grid scores match all pairs across negative cells, coincident agents and both radii', () => {
    const agents = [
        ...roster().slice(0, 40),
        ...[-721, -720, -361, -360, -260, 0, 0, 260, 261, 359, 360, 361].map((x, i) => ({
            id: `edge-${i}`, x, y: 360, status: 'working', moving: true, currentTool: 'Read',
        })),
    ];
    const scores = new Map(scoreAgentCandidates(agents).map(candidate => [candidate.agentId, candidate]));
    assert.equal(scores.size, agents.length);
    for (const agent of agents) {
        let count = 0;
        let centrality = 0;
        for (const other of agents) {
            if (agent.id === other.id) continue;
            const distance = Math.hypot(agent.x - other.x, agent.y - other.y);
            if (distance <= 260) {
                count++;
                centrality += 1 + (260 - distance) / 260 * 0.6;
            } else if (distance <= 360) centrality += (360 - distance) / 100 * 0.5;
        }
        const candidate = scores.get(agent.id);
        assert.equal(candidate.nearbyCount, count);
        assert.ok(Math.abs(candidate.centrality - centrality) < 1e-10);
        const expected = centrality * 10 + count * 4 + (agent.moving ? 16 : 8) + 1;
        assert.ok(Math.abs(candidate.score - expected) < 1e-9);
    }
});

test('ordinary Auto solves once and launches the same glide as direct world framing', t => {
    const camera = makeCamera();
    const reference = makeCamera();
    for (const view of [camera, reference]) {
        view.zoom = 2;
        view.x = 900;
        view.y = -366;
    }
    const director = new CameraDirector(camera);
    t.after(() => director.dispose());
    const solves = t.mock.method(camera, '_poseForWorldBox');
    const glides = t.mock.method(camera, '_startGlide');
    const agentSprites = ['z', 'a'].map(id => ({ x: 0, y: 624, agent: { id, status: 'working' } }));
    director.update({ now: performance.now() + 120000, agentSprites });
    assert.equal(director._focus.agentId, 'a', 'ties still use agent ID');
    assert.equal(solves.mock.callCount(), 1);
    assert.equal(glides.mock.callCount(), 1);
    const solve = solves.mock.calls[0];
    assert.equal(glides.mock.calls[0].arguments[0], solve.result);
    assert.ok(reference.glideToWorld(...solve.arguments));
    assert.deepEqual(camera._directorGlide, reference._directorGlide);
});

test('strip reads only alert coordinates and responds to pending alerts on the next tick', t => {
    const camera = makeCamera();
    camera.setReducedMotion(true);
    const director = new CameraDirector(camera, { stripProfile: true, motionScale: 0 });
    t.after(() => director.dispose());
    director.setAmbient(true);
    let reads = 0;
    const agentSprites = new Map(roster().map(agent => [agent.id, {
        agent,
        get x() { reads++; return agent.x; },
        y: agent.y,
    }]));
    director.update({ now: 10000, agentSprites });
    assert.equal(reads, 0);
    const pending = agentSprites.get('499');
    pending.agent.status = 'waiting_on_user';
    pending.isArrivalPending = () => true;
    director.update({ now: 10016, agentSprites });
    assert.equal(reads, 1);
    assert.equal(director.getPromenadeState().attentionAgentId, '499');
});

test('worldToScreenInto writes the snapped projection without aliasing worldToScreen results', () => {
    const camera = makeCamera();
    camera.zoom = 1.5;
    camera.x = 12.3;
    camera.y = -23.6;
    const out = {};
    const first = camera.worldToScreen(-5, 7);
    assert.equal(camera.worldToScreenInto(-5, 7, out), out);
    assert.deepEqual(out, first);
    camera.worldToScreenInto(0, 0, out);
    assert.deepEqual(out, { x: 18, y: -35 });
    assert.deepEqual(first, { x: 10.5, y: -24.5 });
    assert.notEqual(first, camera.worldToScreen(-5, 7));
});

test('diamond area handles clipped quadrants, coastline triangles, open sea and interior', () => {
    const area = 2 * 1248 * 624;
    assert.equal(islandAreaInWorldRect(-2000, -1, 2000, 2000), area);
    assert.equal(islandAreaInWorldRect(0, 624, 2000, 2000), area / 4);
    assert.equal(islandAreaInWorldRect(-100, 0, 100, 50), 5000);
    assert.equal(islandAreaInWorldRect(-100, 1198, 100, 1248), 5000);
    assert.equal(islandAreaInWorldRect(1000, 50, 1100, 100), 0);
    assert.equal(islandAreaInWorldRect(-10, 600, 20, 650), 1500);
});

test('16 px refinement respects the lowest fully visible body and ignores cropped bodies', () => {
    const camera = makeCamera();
    const pose = { x: 840, y: -108, zoom: 1 };
    const box = { minX: -40, maxX: 40, minY: 500, maxY: 740 };
    camera._landmarkSilhouettes = () => [{ minX: -60, maxX: 60, centerX: 0, minY: 79, maxY: 500 }];
    const clear = camera._landmarkClearPose(pose, box);
    assert.equal(clear.y, pose.y + 80, '71 px plate overshoot needs five steps');
    const low = { x: 280, y: 1086 };
    const held = camera._landmarkClearPose(pose, box, [{ x: 80, y: 600 }, low, { x: 900, y: 1134 }]);
    assert.equal(held.y, pose.y + 48, 'the lowest whole body limits the upward move');
    assert.equal(held.x, pose.x);
});

test('preferPan keeps a resting rung between the requested zoom limits', () => {
    const camera = makeCamera();
    const box = { minX: 100, minY: 200, maxX: 180, maxY: 300 };
    for (const zoom of [0.5, 1.2702, 1.99]) {
        camera.zoom = zoom;
        const pose = camera._poseForWorldBox(box, { preferPan: true, minZoom: 2, maxZoom: 3, allowZoomIn: false });
        assert.ok(camera.zoomSteps.includes(pose.zoom));
        assert.ok(pose.zoom >= camera.tierZoom(2));
    }
});
