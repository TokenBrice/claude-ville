import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { getCoastField, registerCoastBake, tideOverlayLayers } from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { selectLanternCarriers } from '../../claudeville/src/presentation/character-mode/CarriedLantern.js';
import { lampSilhouetteRecords, releaseLampSilhouettes } from '../../claudeville/src/presentation/character-mode/LampSilhouette.js';

const bounds = { x: -1600, y: -200, w: 3200, h: 1700 };

// Copy on read and write, including the smaller tide read and the one-pixel
// read after painting. Sharing the input buffer would hide strip offsets.
function surface() {
    const pixels = new Uint8ClampedArray(bounds.w * bounds.h * 4);
    const ctx = {
        setTransform() {},
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: -bounds.x, f: -bounds.y }),
        createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
        getImageData(x, y, w, h) {
            const image = this.createImageData(w, h);
            for (let row = 0; row < h; row++) {
                const at = ((y + row) * bounds.w + x) * 4;
                image.data.set(pixels.subarray(at, at + w * 4), row * w * 4);
            }
            return image;
        },
        putImageData({ width, height, data }, x, y) {
            for (let row = 0; row < height; row++) {
                pixels.set(data.subarray(row * width * 4, (row + 1) * width * 4), ((y + row) * bounds.w + x) * 4);
            }
        },
    };
    return { getContext: () => ctx, pixels };
}

function river() {
    const tree = { width: 48, height: 64, getContext: () => ({
        getImageData: () => ({ data: new Uint8ClampedArray(48 * 64 * 4).fill(255) }),
    }) };
    const r = Object.assign(Object.create(IsometricRenderer.prototype), {
        waterTiles: new Set(), waterMeta: new Map(), pathTiles: new Set(), bridgeTiles: new Set(),
        _terrainBakePasses: [], treePropSprites: [{ x: -320, y: 672 }],
        foliageRenderer: { setSeason() {}, _frame: () => ({ canvas: tree, anchorX: 24, anchorY: 64 }) },
        _terrainCacheBounds: () => bounds, _getTerrainCacheMeta: () => ({ singleSurfaceWithinBudget: true }),
        _currentSeasonToken: () => 'summer', _bakeAtmosphericPerspective() {}, _drawTerrainOverlayTiles() {},
        _drawLandmarkBridgeSpans() {}, _drawAmbientGroundProps() {}, _landTerrainBake() {}, _invalidateIdleFrame() {},
    });
    for (let u = 3; u <= 33; u++) for (let v = 25; v <= 28; v++) {
        const key = u + ',' + v;
        r.waterTiles.add(key);
        r.waterMeta.set(key, { region: 'river' });
    }
    registerCoastBake(r);
    return r;
}

function digest(renderer, canvas) {
    const { waterFields, tideCourse, coast } = renderer._coastBake;
    const hash = createHash('sha256');
    for (const data of [canvas.pixels, coast.classes, coast.depth, renderer.coastField.signed,
        waterFields.cycleOffset, waterFields.coastField, waterFields.mirrorStops, tideCourse]) hash.update(data);
    return hash.digest('hex');
}

test('coast strips reproduce the synchronous pixels and water fields within the 9 ms slice cap', t => {
    const sync = river();
    const canvas = surface();
    for (const pass of sync._terrainBakePasses) pass.draw(canvas.getContext(), sync);
    const expected = digest(sync, canvas);
    // Like the ground timing gate, retry a phase to tolerate a scheduler pause.
    const best = new Map();
    for (let attempt = 0; attempt < 5; attempt++) {
        const r = river();
        const staged = surface();
        const measure = (name, advance) => {
            let done, worst = 0, count = 0;
            do {
                const start = performance.now();
                done = advance(staged.getContext());
                worst = Math.max(worst, performance.now() - start);
                assert.ok(++count < 1500);
            } while (!done);
            if (name !== 'inputs') assert.ok(count > 10, name);
            best.set(name, Math.min(best.get(name) ?? Infinity, worst));
        };
        measure('inputs', r._terrainBakePasses[0].prepareInputs(r));
        for (const pass of r._terrainBakePasses) measure(pass.id, pass.prepare(r));
        assert.equal(digest(r, staged), expected);
        if (!(process.env.CI || process.env.CLAUDEVILLE_STRICT_TIMING) || Math.max(...best.values()) <= 9) break;
    }
    for (const [name, worst] of best) {
        t.diagnostic(`${name} longest slice ${worst.toFixed(2)} ms`);
        if (process.env.CI || process.env.CLAUDEVILLE_STRICT_TIMING) assert.ok(worst <= 9, name + ' exceeded 9 ms');
    }
});

test('a burst of reflection sources starts one idle bake and publishes the coast with the surface', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const idle = [];
    globalThis.requestIdleCallback = fn => idle.push(fn);
    globalThis.document = { createElement: surface };
    t.after(() => { delete globalThis.requestIdleCallback; delete globalThis.document; });
    const r = river();
    const buildings = Array.from({ length: 5 }, (_, i) => ({
        type: 'late' + i, position: { tileX: 14 + i, tileY: 25 },
    }));
    const sheets = new Map();
    r.world = { buildings };
    r.assets = { get: id => sheets.get(id), getAnchor: () => [24, 64] };
    r.buildingRenderer = { _buildingScreenCenter: b => ({ x: (b.position.tileX - 25) * 32, y: (b.position.tileX + 25) * 16 }) };
    const previous = r.terrainCache = { width: bounds.w, height: bounds.h };
    const shown = r._coastBake = { waterFields: {} };
    const field = r._coastField = r.coastField = { key: 'old' };
    const mood = r._coastMoodLayer = {};
    r.terrainCacheKey = r._terrainBakeKey(bounds, 1, 'summer');
    r.terrainCacheBaseKey = r._terrainBakeKey(bounds, 1, 'summer', false);
    r._worldFramePresented = true;
    r._drawStaticTerrainSurface = () => assert.fail('baked in the frame');
    for (const building of buildings) {
        sheets.set('building.' + building.type, r.foliageRenderer._frame().canvas);
        assert.equal(r._getTerrainCache().canvas, previous);
        t.mock.timers.tick(37);
        assert.equal(idle.length, 0);
    }
    t.mock.timers.tick(100);
    let turns = 0;
    while (r._terrainRestage) {
        assert.equal(idle.length, 1);
        assert.equal(r._getTerrainCache().canvas, previous);
        assert.equal(r._coastBake, shown);
        assert.equal(r._coastField, field);
        assert.equal(r._coastMoodLayer, mood);
        idle.shift()();
        assert.ok(++turns < 1500);
    }
    assert.ok(turns > 30);
    assert.equal(r._terrainRestages, 1);
    assert.notEqual(r.terrainCache, previous);
    assert.notEqual(r._coastField, field);
    assert.equal(r.coastField, r._coastField);
    assert.equal(r._coastMoodLayer, null);
    assert.ok(r._coastBake.waterFields.cycleOffset.length);
    assert.equal(r.terrainCacheKey, r._terrainBakeKey(bounds, 1, 'summer'));
});

test('low-tide canvases survive every coast slice and cancellation, then retire on publish', t => {
    const idle = [];
    globalThis.requestIdleCallback = fn => idle.push(fn);
    globalThis.document = { createElement: surface };
    t.after(() => { delete globalThis.requestIdleCallback; delete globalThis.document; });
    const r = river();
    // Include the World Ash channel at the authored sandbar.
    for (let x = 20; x <= 24; x++) for (let y = 7; y <= 11; y++) {
        r.waterTiles.add(`${x},${y}`);
        r.waterMeta.set(`${x},${y}`, { region: 'openSea' });
    }
    const shown = r._getTerrainCache().canvas;
    r._worldFramePresented = true;
    const tide = { level: -2, sandbarExposed: true };
    const layers = tideOverlayLayers(r, tide);
    assert.ok(layers.length > 0);
    const canvas = () => ({ width: 12, height: 6 });
    const mood = r._coastMoodLayer = { canvas: canvas(), back: { canvas: canvas() } };
    const accent = { canvas: canvas(), emissive: canvas() };
    r._mirrorAccentLayers = { variants: new Map([['day', [accent]]]) };
    const canvases = [mood.canvas, mood.back.canvas, accent.canvas, accent.emissive, ...layers.map(l => l.canvas)];
    const sizes = () => canvases.map(c => [c.width, c.height]);
    const live = sizes();
    assert.ok(live.every(([w, h]) => w > 0 && h > 0));
    const checkLive = () => {
        assert.equal(r._getTerrainCache().canvas, shown);
        assert.equal(tideOverlayLayers(r, tide), layers);
        assert.deepEqual(sizes(), live);
    };
    // A props-only change starts immediately. Cancel after the staged coast
    // has dropped its borrowed references, before the finish pass publishes.
    for (const cancel of [true, false]) {
        r.propWinter = { key: 'late' };
        checkLive();
        let turns = 0;
        while (r._terrainRestage) {
            checkLive();
            idle.shift()();
            assert.ok(++turns < 1500);
            if (cancel && r._terrainRestage?.fields._tideOverlay === null) {
                r.propWinter = null;
                checkLive();
                assert.equal(r._terrainRestage, null);
                idle.shift()();
                checkLive();
                break;
            }
        }
        if (cancel) assert.equal(r.terrainCache, shown);
    }
    assert.equal(r._terrainRestages, 1);
    assert.notEqual(r.terrainCache, shown);
    assert.deepEqual(sizes(), canvases.map(() => [0, 0]));
});

test('an artifact arriving mid-restage supersedes the job without dropping the resident surface', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const idle = [];
    globalThis.requestIdleCallback = fn => idle.push(fn);
    t.after(() => { delete globalThis.requestIdleCallback; });
    const r = river();
    r._worldFramePresented = true;
    r.terrainCacheKey = r._terrainBakeKey(bounds, 1, 'summer');
    r.terrainCacheBaseKey = r._terrainBakeKey(bounds, 1, 'summer', false);
    const shown = r._terrainResident = { key: r.terrainCacheKey, gpuResident: true };
    r.shoreTiles = new Set(['4,24']);
    assert.equal(r._getTerrainCache({ allowResident: true }).canvas, shown);
    t.mock.timers.tick(100);
    idle.shift()();
    assert.ok(r._terrainRestage);
    r._terrainArtifactRead = { ready: {} };
    idle.shift()();
    assert.equal(r._terrainRestage, null);
    assert.equal(r._terrainResident, shown);
    assert.equal(r._coastField, undefined);
    assert.equal(idle.length, 0);
});

test('lantern buckets match all pairs across negative coordinates, ties and strict radius boundaries', () => {
    const cases = [
        [[-136, 0], [0, 0], [136, 0], [0, -68], [0, 68]],
        [[-136.1, -68], [-0.11, -68], [136, 67.99], [136, 68]],
        Array.from({ length: 103 }, (_, i) => [(i * 937) % 2153 - 1050, (i * 71) % 787 - 390]),
        Array.from({ length: 103 }, () => [0, 0]),
        [[0, 0]],
    ];
    for (const positions of cases) {
        const candidates = positions.map(([x, y], index) => ({ id: String(200 - index), x, y }));
        const expected = candidates.map(c => ({
            ...c, d: Math.hypot(c.x, c.y),
            crowded: candidates.some(o => o !== c && Math.hypot(c.x - o.x, 2 * (c.y - o.y)) < 136),
        })).sort((a, b) => a.d - b.d || a.id.localeCompare(b.id));
        assert.deepEqual(selectLanternCarriers(candidates, { strength: 1, lampsLit: true }), expected);
    }
});

test('rotating casts and nearby bodies read a source cell once until its atlas content changes', t => {
    globalThis.document = { createElement: () => ({ getContext: () => ({
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData() {},
    }) }) };
    t.after(() => { releaseLampSilhouettes(); delete globalThis.document; });
    let reads = 0;
    const source = { getContext: () => ({ getImageData() {
        reads++;
        return { data: new Uint8ClampedArray(10 * 40 * 4).fill(255) };
    } }) };
    const cast = (dx, dy, x, contentKey) => ({
        sprite: { x, y: 50 }, contentKey, cast: { dx, dy, distance: 24, height: 22, room: 28 },
        record: { source, sx: 4, sy: 8, sw: 10, sh: 40, x: x - 5, y: 10, width: 10, height: 40 },
    });
    const render = (...bodies) => assert.ok(lampSilhouetteRecords(bodies, { strength: 1 }).length);
    render(cast(1, 0, 50, 'a'), cast(0, 1, 52, 'a'));
    render(cast(-1, 0, 50, 'a'));
    assert.equal(reads, 1);
    render(cast(-1, 0, 50, 'b'));
    assert.equal(reads, 2);
    source.__cvImmutable = true;
    render(cast(0, -1, 60, 'different-agent'));
    assert.equal(reads, 2);
});

test('depth contours round a land corner instead of cutting straight chevrons', () => {
    const r = river();
    r.waterTiles.clear();
    r.waterMeta.clear();
    for (let x = 0; x < 40; x++) for (let y = 0; y < 40; y++) {
        if (x < 16 && y < 16) continue;
        r.waterTiles.add(`${x},${y}`);
        r.waterMeta.set(`${x},${y}`, { region: 'openSea' });
    }
    const field = getCoastField(r);
    // Where each ray out of the corner crosses the 6-tile contour.
    const reach = [];
    for (let degrees = 10; degrees <= 80; degrees += 5) {
        const a = degrees * Math.PI / 180;
        let d = 3;
        while (field.signedDistance(16 + Math.cos(a) * d, 16 + Math.sin(a) * d) < 6) d += 0.02;
        reach.push(d);
    }
    const spread = (Math.max(...reach) - Math.min(...reach)) / Math.min(...reach);
    assert.ok(spread < 0.05, `contour radius varies ${(spread * 100).toFixed(1)}%`);
});
