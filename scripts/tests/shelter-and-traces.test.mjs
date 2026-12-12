import test from 'node:test';
import assert from 'node:assert/strict';
import { MAP_SIZE } from '../../claudeville/src/config/constants.js';
import { VILLAGE_GATE, REST_STANDS } from '../../claudeville/src/config/townPlan.js';
import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { resolveGroundMarks } from '../../claudeville/src/presentation/character-mode/AgentGroundMarks.js';
import { openGroundTiles } from '../../claudeville/src/presentation/character-mode/AmbientGround.js';
import { rainReach, rainReachesGround } from '../../claudeville/src/presentation/character-mode/GroundWeatherField.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { WeatherRenderer, rainSplashMask } from '../../claudeville/src/presentation/character-mode/WeatherRenderer.js';
import { weatherSurfaceMarks } from '../../claudeville/src/presentation/character-mode/WeatherSurfaceMarks.js';
import { bootWakeFor } from '../../claudeville/src/presentation/character-mode/WetFootsteps.js';

function fieldFixture() {
    const cols = 32;
    const rows = 32;
    const data = new Uint8Array(cols * rows * 4);
    for (let i = 0; i < data.length; i += 4) data.set([0x33, 0, 128, 128], i);
    return { data, cols, rows, x0: -32, y0: 48, texelW: 2 };
}

test('only the windward edge admits slanting drops and the GPU mask follows the same shelter', () => {
    const field = fieldFixture();
    const centre = (16 * 32 + 16) * 4;
    field.data[centre + 1] = 170;
    field.data[centre + 6 * 4 + 1] = 255;
    assert.ok(rainReachesGround(field, 0, 64, rainReach({ windX: 1.3 })));
    assert.ok(!rainReachesGround(field, 0, 64, rainReach({ windX: -1.3 })));
    assert.ok(!rainReachesGround(field, 0, 64, 0));
    assert.ok(!rainReachesGround(field, 12, 64, 12), 'fully covered');
    assert.ok(!rainReachesGround(field, 32, 64, 12), 'outside land');

    const host = {
        world: { buildings: new Map() }, assets: { getMask() {} }, waterTiles: new Set(),
        walkabilityGrid: new Uint8Array(MAP_SIZE ** 2), groundField: { weather: field },
        _lastAtmosphere: { weather: { windX: 1.3 } },
    };
    host.walkabilityGrid[2 * MAP_SIZE + 2] = 1;
    const tiles = openGroundTiles(host);
    assert.equal(tiles.length, 1);
    assert.equal(rainSplashMask(tiles).data[2 * MAP_SIZE + 2], 255);
    host._lastAtmosphere.weather.windX = 1.2;
    assert.equal(openGroundTiles(host), tiles);
    host._lastAtmosphere.weather.windX = -1.3;
    assert.equal(openGroundTiles(host).length, 0);
});

test('squall refuges stay dry without the packed field and the open board admits rain', () => {
    const archive = BUILDING_DEFS.find(b => b.type === 'archive');
    const alcove = archive.visitTiles.find(t => t.queueGroup === 'archive-alcove');
    for (const shelter of [VILLAGE_GATE, REST_STANDS.tavern.tiles[0], alcove]) {
        const { x, y } = tileToWorld(shelter);
        assert.equal(rainReachesGround(null, x, y, -12), false);
        assert.equal(rainReachesGround(null, x, y, 12), false);
    }
    const { x, y } = tileToWorld(24, 34);
    assert.ok(rainReachesGround(null, x, y));
});

test('raindrop rings stop as soon as their puddle dries or falls under shelter', () => {
    const field = fieldFixture();
    const renderer = new WeatherRenderer();
    const site = { x: 0, y: 64, threshold: 0.4 };
    let level = 0.5;
    const camera = { _viewportWidth: () => 200, _viewportHeight: () => 100,
        worldToScreen: (x, y) => ({ x, y }), screenToWorld: (x, y) => ({ x, y }) };
    renderer.setSceneContext({ camera, groundWeatherField: () => field, puddleSites: () => [site], puddleLevel: () => level });
    renderer._stampPuddleRing = () => {};
    const draw = () => renderer._drawPuddleRings({}, { camera }, { particleEnabled: true, precipitation: 1, seed: 3 });
    for (const cover of [false, true]) {
        level = 0.5;
        renderer._puddleRingAccum = 1;
        draw();
        assert.equal(renderer._puddleRings.length, 1);
        if (cover) field.data[(16 * 32 + 16) * 4 + 1] = 255;
        else level = 0.1;
        draw();
        assert.equal(renderer._puddleRings.length, 0);
    }
});

function walkers(count = 1) {
    const sprites = Array.from({ length: count }, () => ({
        x: 0, y: 64, moving: true, animState: 'walk', walkFrame: 2, _stepLength: 1.5, getTileType: () => 'cobble',
    }));
    const drops = [];
    const host = {
        agentSprites: new Map(sprites.entries()), motionScale: 1, motionTimeMs: 0,
        groundField: { weather: fieldFixture() }, _groundState: { puddles: 0.7, wetness: 1 },
        _lastAtmosphere: { weather: { type: 'storm', precipitation: 0.9, frozen: false } },
        particleSystem: { particles: [], maxParticles: 240, spawn: (...args) => drops.push(args) },
    };
    const tick = (frame, dt = 16) => {
        host.motionTimeMs += dt;
        for (const sprite of sprites) sprite.walkFrame = frame;
        weatherSurfaceMarks._updateRainSplashes.call(host, dt);
    };
    tick(2);
    host._rainSplashAccumulator = 3;
    return { host, sprites, drops, tick };
}

test('a planted boot disturbs standing water at its recorded world point below the status mark', t => {
    const image = (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) });
    globalThis.document = { createElement: () => ({ getContext: () => ({
        createImageData: image, getImageData: (x, y, w, h) => image(w, h), putImageData() {},
    }) }) };
    t.after(() => delete globalThis.document);
    const { host, sprites: [owner], drops, tick } = walkers();
    const marks = () => resolveGroundMarks({ x: owner.x, y: owner.y, owner, status: 'working', contentWidth: 28 });
    assert.equal(bootWakeFor(owner), undefined);
    tick(3);
    assert.equal(drops.length, 1);
    assert.deepEqual(drops[0].slice(0, 3), ['rainSplash', 3, 65]);
    assert.deepEqual(marks().map(m => m.kind), ['shadow', 'boot', 'working']);
    owner.x = 10;
    for (let i = 0; i < 3; i++) {
        if (i) tick(3, 80);
        const mark = marks()[1];
        assert.equal(mark.stamp.__cvGroundKey, 'boot|puddle|' + i);
        assert.equal(mark.x + (mark.stamp.width >> 1), 3);
        assert.equal(mark.y + (mark.stamp.height >> 1), 65);
    }
    tick(3, 80);
    assert.equal(drops.length, 1, 'a held pose cannot spawn a second impact');
    assert.equal(bootWakeFor(owner), undefined);
    host._groundState.puddles = 0.1;
    tick(0);
    assert.equal(bootWakeFor(owner).kind, 'film');
    assert.equal(bootWakeFor(owner).x, 7);
    host.motionScale = 0;
    tick(1);
    assert.equal(bootWakeFor(owner), undefined);
});

test('a raised surface keeps its lift, the R8 fallback reads standing water, and dry or frozen contacts stay quiet', () => {
    const { host, sprites: [sprite], tick } = walkers();
    const field = host.groundField.weather;
    host.groundField = null;
    host.groundPuddleMask = { ...field, data: new Uint8Array(field.cols * field.rows).fill(128) };
    tick(3);
    assert.equal(bootWakeFor(sprite).kind, 'puddle');
    sprite._currentBridgeLift = () => 24;
    tick(0);
    assert.equal(bootWakeFor(sprite).kind, 'film');
    assert.equal(bootWakeFor(sprite).y, 41);
    for (const stop of [
        (host, sprite) => { sprite.moving = false; },
        (host, sprite) => { sprite._stepLength = 0; },
        (host, sprite) => { sprite.isArrivalPending = () => true; },
        host => { host._lastAtmosphere = { weather: { type: 'rain', precipitation: 1, frozen: true } }; },
        host => { host._lastAtmosphere = { weather: { type: 'clear', precipitation: 0 } }; host._groundState = {}; },
        host => { host.groundField.weather.data.fill(255); },
    ]) {
        const f = walkers();
        stop(f.host, f.sprites[0]);
        f.tick(3);
        assert.equal(f.drops.length, 0);
        assert.equal(bootWakeFor(f.sprites[0]), undefined);
    }
});

test('synchronised walkers share the burst cap and leave particle headroom', () => {
    const { host, drops, sprites, tick } = walkers(100);
    tick(3);
    assert.equal(drops.length, 3);
    assert.equal(sprites.filter(bootWakeFor).length, 3);
    host.particleSystem.particles.length = 180;
    host._rainSplashAccumulator = 3;
    tick(0);
    assert.equal(drops.length, 3);
});

test('Canvas leaves standing water to the ground mask and keeps a stepped shore sheen in reduced motion', () => {
    const host = {
        ...weatherSurfaceMarks,
        motionScale: 0, _atmosphereReactions: { puddleAlpha: 0.5 },
        _getVisibleTileBounds: () => ({ startX: 2, endX: 2, startY: 2, endY: 2 }),
        _isVisualWaterTile: () => false, terrainSeed: new Float32Array(MAP_SIZE ** 2).fill(0.7),
        pathTiles: new Set(['2,2']), wetShoreTiles: new Set(['2,2']),
        groundPuddleMask: { data: new Uint8Array(1) },
    };
    const marks = [];
    const ctx = { save() {}, restore() {}, fillRect: (...args) => marks.push(args) };
    host._drawWeatherPuddles(ctx);
    assert.equal(marks.length, 3);
    assert.ok(marks.every(rect => rect.every(Number.isInteger) && rect[3] === 1));
    host.wetShoreTiles.clear();
    host._drawWeatherPuddles(ctx);
    assert.equal(marks.length, 3);
    host.groundPuddleMask = null;
    host._drawWeatherPuddles(ctx);
    assert.equal(marks.length, 6);
});
