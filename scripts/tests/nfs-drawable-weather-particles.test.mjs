import test from 'node:test';
import assert from 'node:assert/strict';
import { appendDepthSortedDrawables, updateAgentWorldOcclusion } from '../../claudeville/src/presentation/character-mode/DrawablePass.js';
import { ParticleSystem } from '../../claudeville/src/presentation/character-mode/ParticleSystem.js';
import { MarkGovernor, getActiveMarkGovernor, setActiveMarkGovernor } from '../../claudeville/src/presentation/character-mode/MarkGovernor.js';
import { RAIN_LAYERS, WeatherRenderer } from '../../claudeville/src/presentation/character-mode/WeatherRenderer.js';

const dims = { w: 165, h: 133 };
const mask = Uint8Array.from({ length: dims.w * dims.h }, (_, i) => Number(i % 7 > 1));
const assets = { getAnchor: () => [0, 0], getDims: () => dims, getMask: () => mask };
function building(wx, wy, sortY) {
    return { kind: 'building', building: {}, entry: { id: 'building.test' }, wx, wy, sortY };
}

function bruteForce(sprite, drawables) {
    const hits = [];
    const covered = new Set();
    for (const d of drawables) {
        if (d.sortY <= sprite.y) continue;
        const opaque = (u, v) => {
            const x = Math.floor(sprite.x - 10 + 20 * u - d.wx);
            const y = Math.floor(sprite.y - 44 + 42 * v - d.wy);
            return x >= 0 && x < dims.w && y >= (d.horizonY || 0) && y < dims.h && mask[y * dims.w + x];
        };
        let hit = false;
        let bit = 0;
        for (const v of [0.2, 0.5, 0.8]) {
            for (const u of [0.25, 0.5, 0.75]) {
                if (opaque(u, v)) {
                    hit = true;
                    covered.add(bit);
                }
                bit++;
            }
        }
        if (hit || (sprite.selected && (opaque(0.5, 0.08) || opaque(0.5, 0.92) || opaque(0.12, 0.5) || opaque(0.88, 0.5)))) {
            hits.push(d);
        }
    }
    return { hits, occluded: covered.size >= 4 || (covered.has(1) && covered.has(4)) };
}

test('multi-cell world masks match exhaustive probes in source order across moves and removals', () => {
    const buildings = Array.from({ length: 76 }, (_, i) => {
        const d = building(i * 137 % 907 - 500, i * 67 % 587 - 300, i * 97 % 618 - 240);
        return i % 3 ? d : { ...d, kind: 'building-front', horizonY: 51 };
    });
    const gate = { ...building(-82, -116, 90), payload: { sprite: {
        id: 'prop.villageGate', getAlphaMask: () => ({ ...dims, x: -82, y: -116, mask }),
    } } };
    const agents = Array.from({ length: 500 }, (_, i) => ({
        x: i * 89 % 991 - 495, y: i * 107 % 611 - 305, selected: i % 2 === 0,
    }));
    for (const batch of [buildings, buildings.slice(12, 54).reverse(), []]) {
        const all = [...batch, gate];
        updateAgentWorldOcclusion({ agentSprites: agents, buildingDrawables: batch, propDrawables: [gate], assets });
        for (const sprite of agents) {
            const { hits, occluded } = bruteForce(sprite, all);
            assert.deepEqual(sprite._worldOccluders.map(hit => hit.drawable), hits);
            assert.equal(sprite._behindBuildingDrawable, hits.find(d => d !== gate) ?? null);
            assert.equal(sprite._occludedByWorld, occluded);
        }
        for (const d of buildings) d.wx += 129;
    }
});

test('500 agents only compare depth with local masks', t => {
    // Count numeric comparisons without introducing renderer instrumentation.
    let checks = 0;
    const depth = { valueOf() { checks++; return -1000; } };
    const buildings = Array.from({ length: 100 }, (_, i) => building(i % 10 * 256, Math.floor(i / 10) * 192, depth));
    const agents = Array.from({ length: 500 }, (_, i) => ({ x: i * 71 % 2560, y: i * 109 % 1920 }));
    const run = agentSprites => updateAgentWorldOcclusion({ buildingDrawables: buildings, agentSprites, assets });
    run([]);
    const collection = checks;
    checks = 0;
    run(agents);
    const comparisons = checks - collection;
    t.diagnostic(`Depth comparisons for 500 agents and 100 masks: ${comparisons}`);
    assert.ok(comparisons > 0 && comparisons < 5000);
});

test('only unselected agents reuse subpixel motion within a world pixel', () => {
    let probes = 0;
    const counted = new Proxy(mask, { get(target, key) { probes++; return target[key]; } });
    const sprite = { x: 50, y: 60 };
    const frame = { agentSprites: [sprite], buildingDrawables: [building(0, 0, 100)], assets: { ...assets, getMask: () => counted } };
    const run = () => { probes = 0; updateAgentWorldOcclusion(frame); return probes; };
    assert.ok(run() > 0);
    sprite.x += 0.1;
    sprite.y += 0.1;
    assert.equal(run(), 0);
    sprite.x++;
    assert.ok(run() > 0);
    sprite.selected = true;
    assert.ok(run() > 0);
    sprite.x += 0.1;
    assert.ok(run() > 0);
});

test('a column crossing within a single rounded pixel invalidates the memo', () => {
    const sprite = { x: 50, y: 60, _depthSortY: 59.9 };
    const front = { ...building(0, 0, 60), kind: 'building-column', column: { worldLeft: 0, worldRight: 100 } };
    const other = { ...front, column: { worldLeft: 100, worldRight: 165 }, sortY: 100 };
    const run = () => updateAgentWorldOcclusion({ agentSprites: [sprite], buildingDrawables: [front, other], assets });
    run();
    assert.equal(sprite._occludedByWorld, true);
    sprite._depthSortY = 60.1;
    run();
    assert.equal(sprite._occludedByWorld, false);
    assert.equal(sprite._worldOccluders.length, 0);
});

test('depth ties use ordinal keys then original sequence', () => {
    const target = [];
    appendDepthSortedDrawables(target, { agentSprites: ['a', 'Z', 'a', 'A'].map(id => ({ id, x: 0, y: 0 })) });
    assert.deepEqual(target.map(d => d.sequence), [3, 1, 0, 2]);
});

const spawnOptions = { calm: false, pressureLevel: 0, seed: 9 };
test('ambient spam leaves room for distress and recovery and loses slots first at capacity', t => {
    const pool = new ParticleSystem();
    const spawn = (type, count) => pool.spawn(type, 0, 0, count, { ...spawnOptions, tag: type });
    spawn('fretMote', 10);
    for (const type of ['sparkle', 'grassMote', 'archiveMote', 'beaconMote', 'shallowSplash', 'cobbleScuff', 'footstep']) spawn(type, 100);
    t.diagnostic(`Live after ambient spam: ${pool.particles.length}, distress retained: ${pool.countTagged('fretMote')}/10`);
    assert.equal(pool.particles.length, 180);
    assert.equal(pool.countTagged('fretMote'), 10);
    spawn('distressRelief', 60);
    const slots = new Set(pool.particles);
    spawn('distressRelief', 20);
    spawn('footstep', 240);
    assert.equal(pool.particles.length, 240);
    assert.equal(pool.countTagged('fretMote'), 10);
    assert.equal(pool.countTagged('distressRelief'), 80);
    assert.equal(pool.countTagged('sparkle'), 80);
    assert.equal(new Set(pool.particles).size, 240);
    assert.ok(pool.particles.every(p => slots.has(p)));
    assert.equal(pool.particles.at(-1).tag, 'distressRelief');
});

test('regional footfall pressure cannot suppress a distress or recovery burst', t => {
    const previous = getActiveMarkGovernor();
    t.after(() => setActiveMarkGovernor(previous));
    const governor = new MarkGovernor();
    governor.beginFrame({ motionScale: 1, pressureLevel: 0 });
    setActiveMarkGovernor(governor);
    const ps = new ParticleSystem();
    for (let i = 0; i < 20; i++) ps.spawn('footstep', 0, 0, 1, spawnOptions);
    ps.spawn('fretMote', 0, 0, 1, { ...spawnOptions, tag: 'distress' });
    ps.spawn('distressRelief', 0, 0, 7, { ...spawnOptions, tag: 'recovery' });
    assert.equal(ps.countTagged('distress'), 1);
    assert.equal(ps.countTagged('recovery'), 7);
});

test('pool recycles expired and cleared slots without carrying simulation state', () => {
    const ps = new ParticleSystem({ maxParticles: 4 });
    ps.spawn('leaf', 2, 3, 1, { ...spawnOptions, life: 1, tag: 'old', landY: 0, afloat: { x: 1 } });
    const leaf = ps.particles[0];
    ps.update();
    ps.spawn('distressRelief', 0, 0, 1, spawnOptions);
    assert.equal(ps.particles[0], leaf);
    assert.equal(leaf.floating, false);
    assert.equal(leaf.tag, null);
    assert.equal(leaf.landY, null);
    ps.clear();
    ps.spawn('questPing', 0, 0, 8, spawnOptions);
    assert.equal(ps.particles.length, 4);
    assert.ok(ps.particles.includes(leaf));
    ps.spawn('fretMote', 0, 0, 2, { ...spawnOptions, tag: 'urgent' });
    ps.spawn('questPing', 0, 0, 4, { ...spawnOptions, tag: 'regular' });
    assert.deepEqual(ps.particles.map(p => p.tag), ['urgent', 'urgent', 'regular', 'regular']);
});

const ctx = { save() {}, restore() {}, translate() {}, beginPath() {}, fill() {} };
test('storm streak geometry stays bounded and vertical runs preserve dashed gaps', t => {
    const renderer = new WeatherRenderer();
    renderer._drawRainCurtains = () => {};
    let rects = 0;
    const context = { ...ctx, rect() { rects++; } };
    renderer._drawRain(context, { width: 5120, height: 1440 }, { type: 'storm', intensity: 1, windX: 1.4 }, 16, 42, true);
    t.diagnostic(`5120×1440 storm streak rectangles: ${rects}`);
    assert.ok(rects > 0 && rects <= 8000);
    for (const layer of RAIN_LAYERS) {
        const runs = [];
        renderer._drawRainStreakLayer({ ...ctx, rect: (...args) => runs.push(args) }, { width: 640 }, renderer._artGrid(), {
            count: 1, seed: 1, sideways: 0, lean: 0, pad: 0, travel: 480, fall: 0, layer, alpha: 1,
        });
        if (layer.dashed) {
            assert.ok(runs.length >= 4);
            assert.ok(runs.every(([, y, , h], i) => h === 1 && y === runs[0][1] + i * 2));
        } else {
            assert.equal(runs.length, 1);
            assert.ok(runs[0][3] >= layer.cells[0] && runs[0][3] <= layer.cells[1]);
        }
    }
});

test('curtain gusts rebuild at most one path per frame and reuse queued paths', t => {
    const previous = globalThis.Path2D;
    t.after(() => { if (previous) globalThis.Path2D = previous; else delete globalThis.Path2D; });
    let built = 0, rects = 0, fills = 0, phaseMs = 0;
    globalThis.Path2D = class { constructor() { built++; } rect() { rects++; } };
    const renderer = new WeatherRenderer();
    const context = { ...ctx, fill() { fills++; } };
    const step = lean => {
        built = rects = fills = 0;
        renderer._drawRainCurtains(context, { width: 1920, height: 1080 }, {
            intensity: 1, windX: 1, phaseMs: phaseMs += 16, seed: 11, lean,
        });
        return built;
    };
    for (let i = 0; i < 12; i++) assert.ok(step(0) <= 1);
    assert.equal(fills, 6);
    const gust = step(1);
    t.diagnostic(`First gust frame: ${gust} path(s), ${rects} rectangles`);
    assert.equal(gust, 1);
    for (let i = 1; i < 6; i++) {
        assert.equal(step(1), 1);
        assert.equal(fills, 6);
    }
    assert.equal(step(1), 0);
    assert.equal(step(0.95), 0);
    const settled = renderer._curtainPaths.slice();
    for (let i = 0; i < 6; i++) assert.equal(step(i % 2 ? -0.8 : 0.4), 1);
    assert.ok(settled.every((entry, i) => entry !== renderer._curtainPaths[i]));
    renderer.dispose();
    assert.equal(renderer._curtainPaths.length, 0);
});
