import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import yaml from 'js-yaml';
import { PNG } from 'pngjs';
import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { MAP_SIZE } from '../../claudeville/src/config/constants.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { coastDistanceProbe } from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import { FoliageRenderer } from '../../claudeville/src/presentation/character-mode/FoliageRenderer.js';
import { horizonLifeSpriteDraws, horizonLifeStamps } from '../../claudeville/src/presentation/character-mode/HorizonLife.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { buildingCenterToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { SceneryEngine } from '../../claudeville/src/presentation/character-mode/SceneryEngine.js';
import { canopyPose, canopyRoutes } from '../../claudeville/src/presentation/character-mode/SongbirdRoutes.js';
import { WildlifeRenderer } from '../../claudeville/src/presentation/character-mode/WildlifeRenderer.js';

// Grow the island's real crowns with the path, bridge and coast exclusions.
function island() {
    const host = Object.create(IsometricRenderer.prototype);
    host.world = { buildings: new Map(BUILDING_DEFS.map(def => [def.type, new Building(def)])) };
    host.terrainSeed = [];
    for (let y = 0; y < MAP_SIZE; y++) for (let x = 0; x < MAP_SIZE; x++) host.terrainSeed.push(host._tileNoise(x, y));
    for (const key of ['pathTiles', 'townSquareTiles', 'mainAvenueTiles', 'avenueTiles', 'dirtPathTiles', 'busyWalkTiles', 'commandCenterRoadTiles']) host[key] = new Set();
    host._generatePaths();
    const scenery = new SceneryEngine({
        world: host.world, terrainSeed: host.terrainSeed,
        tileNoise: (x, y) => host._tileNoise(x, y), smoothNoise: (x, y, s) => host._smoothNoise(x, y, s),
    });
    scenery.generateBridges();
    host.bridgeTiles = scenery.getBridgeTiles();
    host.waterTiles = scenery.getWaterTiles();
    host.shoreTiles = scenery.getShoreTiles();
    host.deepWaterTiles = scenery.getDeepWaterTiles();
    host.lagoonWaterTiles = scenery.getLagoonWaterTiles();
    host.waterMeta = scenery.getWaterMeta();
    host.harborWaterApronTiles = host._buildHarborWaterApronTiles();
    for (const key of host.bridgeTiles.keys()) host.pathTiles.add(key);
    host._generateFrontageSpurs();
    const clear = new Set([...host.pathTiles, ...host.yardClearTiles]);
    const coast = coastDistanceProbe(host);
    scenery.generateFlatVegetation(clear, host.bridgeTiles);
    scenery.generateTrees(clear, host.bridgeTiles, (x, y) => host._isInBridgeTreeExclusion(x, y), coast, (x, y) => host._nearMainAvenue(x, y));
    host.treePropSprites = new FoliageRenderer(host).createTreeProps(scenery.getTreeProps());
    host._coastField = { signedDistance: coast };
    host.motionScale = 1;
    host.camera = { zoom: 1 };
    host._screenViewport = () => null;
    host._getVisibleTileBounds = () => ({ startX: 0, startY: 0, endX: MAP_SIZE, endY: MAP_SIZE });
    return host;
}

const terrain = island();

test('every flight rests on two real boughs and clears the nine landmark silhouettes', () => {
    const sprites = new URL('../../claudeville/assets/sprites/', import.meta.url);
    const manifest = yaml.load(readFileSync(new URL('manifest.yaml', sprites), 'utf8'));
    const masks = BUILDING_DEFS.map(def => {
        const id = 'building.' + def.type;
        const [ax, ay] = manifest.buildings.find(entry => entry.id === id).anchor;
        const w = buildingCenterToWorld(def);
        const art = PNG.sync.read(readFileSync(new URL(`buildings/${id}/base.png`, sprites)));
        return { id, art, left: Math.round(w.x - ax), top: Math.round(w.y - ay) };
    });
    const routes = canopyRoutes(terrain);
    assert.equal(routes.length, 5);
    for (const route of routes) {
        const perches = new Set();
        for (let t = 0; t < route.periodMs; t += 50) {
            const p = canopyPose(route, t, false, false);
            if (p.perched) perches.add([p.x, p.y].join());
            for (const { id, art, left, top } of masks) {
                const x = p.x - left;
                const y = p.y - top;
                for (let j = Math.max(0, y - 11); j <= Math.min(art.height - 1, y + 11); j++) {
                    for (let i = Math.max(0, x - 15); i <= Math.min(art.width - 1, x + 15); i++) {
                        assert.equal(art.data[(j * art.width + i) * 4 + 3], 0, `${id} at ${p.x},${p.y}`);
                    }
                }
            }
        }
        assert.equal(perches.size, 2);
        for (const b of [route.a, route.b]) {
            assert.ok(terrain.treePropSprites.some(tree => tree.tileX === b.tileX && tree.tileY === b.tileY));
            assert.ok(perches.has([Math.round(b.x), Math.round(b.y)].join()));
        }
    }
});

test('a squall ends each flight at a branch, even across a skipped frame', () => {
    for (const route of canopyRoutes(terrain)) {
        const t = route.periodMs * (1 - route.phase) + 900;
        const clear = canopyPose(route, t, false, false);
        assert.equal(clear.perched, false);
        assert.deepEqual(canopyPose(route, t, true, false), clear);
        const landing = canopyPose(route, route.shelterAt + 350, true, false);
        assert.equal(landing.perched, true);
        assert.equal(landing.alpha, 0.5);
        assert.equal(landing.x, Math.round(route.b.x));
        assert.equal(canopyPose(route, t + 8000, true, false), null);
        const resumed = canopyPose(route, t + route.periodMs, false, false);
        assert.deepEqual([resumed.x, resumed.y], [clear.x, clear.y]);
    }
});

test('the live canopy draw keeps its zoom cap, stillness and weather gates', () => {
    const host = Object.create(terrain);
    host._motionClock = { elapsedMs: 1200 };
    host.sprites = { drawSprite() {} };
    host.assets = { get: () => ({}) };
    host._lastAtmosphere = { phase: 'day', weather: { type: 'clear' } };
    const wildlife = new WildlifeRenderer(host);
    const marks = [];
    const ctx = { save() {}, restore() {}, translate() {}, scale() {}, globalAlpha: 1, fillRect(...args) { marks.push(args); } };
    const draw = () => {
        marks.length = 0;
        wildlife.drawLandBirds(ctx);
        return wildlife._drawn.songbirds;
    };
    assert.equal(draw(), 3);
    host.camera = { zoom: 2 };
    assert.equal(draw(), 5);
    host.motionScale = 0;
    assert.equal(draw(), 1);
    const perched = marks.slice();
    assert.ok(perched.length && perched.flat().every(Number.isInteger));
    host._motionClock.elapsedMs = 9000;
    assert.equal(draw(), 1);
    assert.deepEqual(marks, perched);
    host._lastAtmosphere.phase = 'night';
    assert.equal(draw(), 0);
    host.motionScale = 1;
    host._lastAtmosphere = { phase: 'day', weather: { type: 'storm' } };
    assert.equal(draw(), 0);
});

test('one fishing gull brakes, floats, skims, climbs and rejoins its own lane without a wrap jump', () => {
    for (const start of [0, 11000, 37000]) {
        const host = Object.create(terrain);
        const wildlife = new WildlifeRenderer(host);
        const event = { kind: 'gull-fishing-run', startMs: 0, endMs: 60000, seed: start ? 0.7 : 0.2 };
        host.ambientEvents = { frequent: event };
        let last;
        let floated = 0;
        let skimmed = 0;
        for (let t = 0; t <= 60000; t += 100) {
            host.waterFrame = (start + t) * 0.0018;
            host._lastAtmosphere = { phase: 'day', weather: { type: 'clear' }, effectiveDate: new Date(t) };
            const birds = wildlife._openSeaGullPositions();
            assert.ok(birds.length <= 10);
            assert.equal(birds.filter(g => g.fishing).length, t < 60000 ? 1 : 0);
            const bird = birds.find(g => last ? g.id === last.id : g.fishing);
            assert.ok(bird);
            if (last) assert.ok(Math.hypot(last.x - bird.x, last.y - bird.y) < 12, `jump at ${start}+${t}`);
            if (bird.ripple) {
                assert.ok(host._coastField.signedDistance(bird.tileX, bird.tileY) > 0.95);
                assert.ok(wildlife._skimWater(Math.floor(bird.tileX), Math.floor(bird.tileY)));
                if (bird.frameId === 'prop.gullPerch') {
                    if (last.frameId === bird.frameId && Math.abs(last.x - bird.x) < 0.01) floated++;
                } else if (Math.abs(last.x - bird.x) > 0.1) skimmed++;
            }
            last = bird;
        }
        assert.ok(floated > 10 && skimmed > 10);
        assert.ok(last.altitude > 20);
    }
});

test('gulls keep off the deck, the lighthouse and traffic, with no false splash', () => {
    const host = Object.create(terrain);
    const wildlife = new WildlifeRenderer(host);
    assert.equal(wildlife._fishingCircuitClear(28.5, 10.5), false);
    assert.equal(wildlife._fishingCircuitClear(18.5, 24.5), false);
    host._lastAtmosphere = { phase: 'day', weather: { type: 'clear' }, effectiveDate: new Date(27000) };
    host.waterFrame = 45;
    host.ambientEvents = { frequent: { kind: 'gull-fishing-run', startMs: 0, endMs: 60000, seed: 0.7 } };
    const fishing = () => wildlife._openSeaGullPositions().find(g => g.fishing);
    const low = fishing();
    assert.ok(low.ripple > 0);
    host.harborTraffic = { state: { ships: new Map([[1, { x: low.x, y: low.waterY }]]) } };
    const high = fishing();
    assert.ok(high.altitude > 20);
    assert.equal(high.ripple, 0);
    assert.equal(wildlife._fishing.diving, false);
    host._lastAtmosphere.weather = { type: 'clear', nextType: 'storm', transitionProgress: 0.42 };
    assert.equal(fishing(), undefined);
});

test('a pod surfaces in pairs of waves, moving along the coast even late in the slot', () => {
    const event = { kind: 'dolphin-pod', startMs: 0, endMs: 75000, seed: 0.4 };
    const early = { ...horizonLifeSpriteDraws(event, 57600)[0] };
    const late = horizonLifeSpriteDraws(event, 72000)[0];
    assert.ok((late.x - early.x) * early.facing > 20);
    for (const t of [4900, 12100, 19300]) {
        assert.deepEqual(horizonLifeSpriteDraws(event, t), []);
        assert.deepEqual(horizonLifeStamps(event, t), []);
    }
});

test('the dog and cat walk back along their own safe routes before the rain', () => {
    const host = Object.create(terrain);
    host.sprites = {};
    host.assets = {};
    const wildlife = new WildlifeRenderer(host);
    const ctx = { save() {}, restore() {} };
    const draw = (t, weather) => {
        host._lastAtmosphere = { phase: 'day', weather, effectiveDate: new Date(0) };
        wildlife._sceneFrameNow = t;
        wildlife.drawLivestock(ctx);
        return wildlife._livestockOrder.filter(p => p.route.kind === 'roamer').map(p => ({
            id: p.route.id, alpha: p.alpha, walking: p.walking,
            distance: Math.hypot(p.tileX - p.route.points[0].tileX, p.tileY - p.route.points[0].tileY),
        }));
    };
    const clear = { type: 'clear' };
    const front = { type: 'clear', nextType: 'rain', transitionProgress: 0.42 };
    const before = draw(0, clear);
    assert.equal(before.length, 2);
    const halfway = draw(3000, front);
    assert.ok(halfway.some(p => p.walking));
    for (const p of halfway) {
        assert.ok(Math.abs(p.distance * 2 - before.find(b => b.id === p.id).distance) < 0.001);
        assert.equal(p.alpha, 1);
    }
    assert.deepEqual(draw(3000, front), halfway, 'a second pass holds the same walk step');
    assert.ok(draw(7000, front).every(p => p.distance === 0 && p.alpha === 0.5));
    assert.deepEqual(draw(8000, { type: 'rain' }), []);
    assert.equal(draw(16000, clear).length, 2);
});

test('the scene pass draws the fishing bird inside the active zoom cap and holds on a frozen motion clock', () => {
    const host = Object.create(terrain);
    host._lastAtmosphere = { phase: 'day', weather: { type: 'clear' }, effectiveDate: new Date(27000) };
    host.ambientEvents = { frequent: { kind: 'gull-fishing-run', startMs: 0, endMs: 60000, seed: 0.7 } };
    host.waterFrame = 45;
    host._motionClock = { elapsedMs: 25000 };
    host.camera = { zoom: 3 };
    const marks = [];
    const ctx = {
        save() {}, restore() {}, scale() {}, translate() {}, globalAlpha: 1,
        drawImage(image) { marks.push(image.id); },
        fillRect(...rect) { marks.push(rect); },
    };
    host.sprites = { drawSprite() {} };
    host.assets = {
        has: id => id.startsWith('prop.gull'),
        get: id => id.startsWith('prop.gull') ? { id } : null,
        getAnchor: () => [12, 12],
    };
    const wildlife = new WildlifeRenderer(host);
    wildlife.drawSceneLayer(ctx);
    assert.equal(wildlife.lastGullStats.fishing, 1);
    assert.ok(wildlife.lastGullStats.visible <= 3);
    assert.equal(marks.filter(m => m === 'prop.gullPerch').length, 1);
    const first = marks.slice();
    marks.length = 0;
    wildlife.drawSceneLayer(ctx);
    assert.deepEqual(marks, first);
});

function smallFauna() {
    const visible = { startX: 0, startY: 0, endX: 40, endY: 40 };
    const host = {
        sprites: {}, motionScale: 1, motionTimeMs: 0, _getVisibleTileBounds: () => visible,
        _lastAtmosphere: { phase: 'day', effectiveDate: new Date(2027, 5, 19), weather: { type: 'clear' } },
        waterTiles: { has: () => true }, deepWaterTiles: new Set(),
        world: { buildings: new Map(BUILDING_DEFS.map(def => [def.type, new Building(def)])) },
        assets: {
            has: () => true, get: () => ({ width: 252, height: 24 }),
            getEntry: () => ({ frameW: 42, frameH: 24 }), getAnchor: () => [21, 14],
        },
    };
    const renderer = new WildlifeRenderer(host);
    const draw = (ms, weather, phase = 'day') => {
        host.motionTimeMs = ms;
        Object.assign(host._lastAtmosphere, { weather, phase });
        const marks = [];
        const images = [];
        const stack = [];
        const ctx = {
            globalAlpha: 1, save() { stack.push(this.globalAlpha); }, restore() { this.globalAlpha = stack.pop(); },
            translate() {}, scale() {},
            fillRect(x, y) { marks.push({ x, y, alpha: this.globalAlpha }); },
            drawImage(_src, _sx, _sy, _sw, h) { images.push({ h, alpha: this.globalAlpha }); },
        };
        renderer.drawFarmLife(ctx);
        renderer._drawOtter(ctx, visible, ms);
        renderer._drawOwl(ctx);
        return { images, birds: marks.filter(m => m.x > 0), bees: marks.filter(m => m.x < 0) };
    };
    return draw;
}

test('doves land, bees retire and an otter submerges without reappearing between anticipation and rain', () => {
    const draw = smallFauna();
    const clear = { type: 'clear' };
    const front = { type: 'clear', nextType: 'storm', transitionProgress: 0.43 };
    const fair = draw(0, clear);
    assert.ok(fair.bees.length && fair.birds.length && fair.images[0].h === 24);
    const mid = draw(600, front);
    assert.ok(mid.images[0].h < 24 && mid.images[0].alpha > 0);
    assert.ok(mid.bees[0].alpha > 0 && mid.bees[0].alpha < 1);
    const settled = draw(2000, front);
    assert.ok(settled.birds.length && !settled.bees.length && !settled.images.length);
    assert.deepEqual(draw(3100, front), settled);
    const firstDrops = draw(3600, { ...front, precipitation: 0.03 });
    assert.ok(!firstDrops.images.length && !firstDrops.bees.length);
    assert.ok(firstDrops.birds[0].alpha < 1 && firstDrops.birds[0].alpha > 0);
    assert.deepEqual(draw(6500, { type: 'rain' }), { images: [], birds: [], bees: [] });

    const owl = smallFauna();
    assert.equal(owl(0, clear, 'night').images[0].alpha, 1);
    assert.equal(owl(900, front, 'night').images[0].alpha, 0.5);
    assert.equal(owl(2000, { type: 'rain' }, 'night').images.length, 0);
});

test('the fauna cadence also settles the farm and lagoon in fair weather', async t => {
    const { resetFramePressureState, sampleFramePressure } = await import('../../claudeville/src/presentation/character-mode/MarkGovernor.js');
    t.after(() => resetFramePressureState());
    resetFramePressureState({ overBudgetFrames: 1, dwellMs: 0 });
    const draw = smallFauna();
    const clear = { type: 'clear' };
    assert.ok(draw(0, clear).bees.length);
    sampleFramePressure(performance.now(), { appRenderP95: 100 });
    const still = draw(3000, clear);
    assert.ok(still.birds.length && !still.bees.length && !still.images.length);
    assert.deepEqual(draw(5000, clear), still);
});

test('overlay and night tints only read the selected cell and release evicted backing stores', async t => {
    const { evaluateGrade } = await import('../../claudeville/src/presentation/character-mode/GradeEvaluator.js');
    const grade = evaluateGrade({ minuteOfDay: 120, weather: { type: 'clear' }, moonFill: 0.5 });
    const reads = [];
    const previous = globalThis.document;
    t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
    globalThis.document = { createElement: () => ({ getContext: () => ({
        drawImage: (_img, ...rect) => reads.push(rect),
        getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }),
        putImageData() {},
    }) }) };
    const wildlife = new WildlifeRenderer({});
    wildlife._prepareTint(grade);
    const img = { width: 2048, height: 1024 };
    const cell = { sx: 256, sy: 48, sw: 32, sh: 24 };
    const first = wildlife._cellSource('animal', img, cell);
    assert.deepEqual(reads[0], [256, 48, 32, 24, 0, 0, 32, 24]);
    assert.deepEqual([cell.sx, cell.sy], [0, 0]);
    for (let i = 0; i < 65; i++) wildlife._cellSource('animal', img, { ...cell, sx: i % 64 * 32, sy: i < 64 ? 0 : 24 });
    assert.equal(first.width, 0);
    assert.equal(wildlife._tintCache.size, 64);
    const current = wildlife._cellSource('animal', img, cell);
    wildlife._prepareTint(null);
    assert.equal(current.height, 0);
    const night = wildlife._prepareFaunaNight({ lightGrade: grade, lighting: { ambientLight: 0 } }, true);
    const held = wildlife._cellSource('sheep', img, cell, night);
    assert.deepEqual([held.width, held.height], [32, 24]);
    wildlife._prepareFaunaNight({}, true);
    assert.equal(held.width, 0);
});

test('the first drops keep ducks retreating, songbirds sheltered and livestock still under a clear code', () => {
    const host = Object.create(terrain);
    host._motionClock = { elapsedMs: 1000 };
    host.sprites = { drawSprite() {} };
    host.assets = {};
    const wildlife = new WildlifeRenderer(host);
    const ctx = { save() {}, restore() {}, translate() {}, scale() {}, fillRect() {}, globalAlpha: 1 };
    const draw = (ms, weather) => {
        host._motionClock.elapsedMs = wildlife._sceneFrameNow = ms;
        host._lastAtmosphere = { phase: 'day', weather, effectiveDate: new Date(0) };
        wildlife.drawLandBirds(ctx);
        wildlife.drawLivestock(ctx);
        return wildlife._duckCoverShare();
    };
    const clear = { type: 'clear' };
    const front = { ...clear, nextType: 'rain', transitionProgress: 0.42 };
    assert.equal(draw(1000, clear), 0);
    assert.ok(wildlife._drawn.songbirds > 0);
    const retreat = draw(7000, front);
    assert.ok(retreat > 0);
    const clocks = wildlife._livestockClocks.slice();
    const wet = draw(9000, { ...front, precipitation: 0.03 });
    assert.ok(wet > retreat);
    assert.equal(wildlife._drawn.songbirds, 0);
    assert.equal(wildlife._livestockAwayWet, 1);
    assert.deepEqual(wildlife._livestockClocks, clocks);
    assert.ok(draw(10000, clear) < wet);
    assert.ok(wildlife._drawn.songbirds > 0);
    assert.equal(wildlife._livestockBudget.walking, true);
});

test('a daytime storm does not retint livestock and time-only grade keys reuse night cells', async () => {
    const { evaluateGrade } = await import('../../claudeville/src/presentation/character-mode/GradeEvaluator.js');
    const wildlife = new WildlifeRenderer({});
    const grade = evaluateGrade({ minuteOfDay: 120, weather: { type: 'clear' } });
    wildlife._prepareTint(grade);
    const night = wildlife._prepareFaunaNight({ lightGrade: grade }, true);
    assert.ok(night);
    assert.equal(wildlife._prepareFaunaNight({ lightGrade: { ...grade, cacheKey: 'later' } }, true), night);
    assert.equal(wildlife._prepareFaunaNight({ lightGrade: { ...grade, night: 0 }, lighting: { beaconIntensity: 1 } }, true), null);
    const canvas = { width: 32, height: 16 };
    wildlife._tintCache.set('cell', canvas);
    assert.equal(wildlife.getCanvasBudget().volatilePixels, 512);
    wildlife.releaseCache();
    assert.equal(canvas.width, 0);
});

test('reduced motion keeps residents and drops dragonflies already fading out', async () => {
    const { ParticleSystem } = await import('../../claudeville/src/presentation/character-mode/ParticleSystem.js');
    const pool = new ParticleSystem();
    const resident = pool.spawnDragonfly(1, 1);
    const leaving = pool.spawnDragonfly(2, 2);
    pool.releaseDragonflies(1);
    assert.equal(leaving.alphaFor(false), 0);
    pool.setMotionEnabled(false);
    assert.deepEqual(pool.dragonflies, [resident]);
});
