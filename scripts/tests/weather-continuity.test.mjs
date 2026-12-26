import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { DISTRICT_PROPS } from '../../claudeville/src/config/scenery.js';
import { PropWinter, WINTER_PROPS, winterPropPixels } from '../../claudeville/src/presentation/character-mode/PropWinter.js';
import { extractPuddleSites } from '../../claudeville/src/presentation/character-mode/GroundWeatherField.js';
import { WeatherRenderer } from '../../claudeville/src/presentation/character-mode/WeatherRenderer.js';
import { weatherSurfaceMarks } from '../../claudeville/src/presentation/character-mode/WeatherSurfaceMarks.js';
import { forecastKnotsByDate } from '../../claudeville/src/presentation/character-mode/VillageWeather.js';
import { dawnDewActive, dawnDewGlints, SeasonalAmbience, RIVER_PETAL_COLORS } from '../../claudeville/src/presentation/character-mode/SeasonalAmbience.js';
import { SNOW_WIND_SLOPE } from '../../claudeville/src/presentation/character-mode/Wind.js';
import { FoliageRenderer } from '../../claudeville/src/presentation/character-mode/FoliageRenderer.js';

test('season changes hold a tree until its idle rebuild and cancel abandoned work', t => {
    let idle, invalidated = 0, builds = 0;
    const original = [globalThis.requestIdleCallback, globalThis.cancelIdleCallback];
    globalThis.requestIdleCallback = callback => { idle = callback; return 1; };
    globalThis.cancelIdleCallback = () => { idle = null; };
    t.after(() => { [globalThis.requestIdleCallback, globalThis.cancelIdleCallback] = original; });
    const foliage = new FoliageRenderer({ _invalidateIdleFrame() { invalidated++; } });
    const tree = { species: 'oak', size: 'large' };
    const prior = { family: 'oak.large', canvas: { width: 80, height: 100 } };
    foliage.cache.set('summer', prior);
    foliage._frameOf = () => { builds++; return {}; };
    foliage.setSeason('autumn');
    assert.equal(foliage._frame(tree, 1, false), prior);
    assert.equal(foliage._frame(tree, 0, true), prior);
    assert.equal(builds, 0);
    idle();
    assert.equal(builds, 1);
    assert.equal(invalidated, 1);
    assert.equal(prior.canvas.width, 0);
    foliage.cache.set('autumn', { ...prior, canvas: { width: 80, height: 100 } });
    foliage.setSeason('winter');
    foliage._frame(tree, 1, false);
    foliage.clear();
    assert.equal(idle, null);
    assert.equal(foliage.getRetainedPixels(), 0);
});

test('all bare district silhouettes take a snow cap without changing alpha or compositing autumn leaves', () => {
    const ids = new Set(DISTRICT_PROPS.map(p => p.id));
    let count = 0;
    for (const id of ids) {
        const spec = WINTER_PROPS[id];
        assert.ok(spec, id);
        if (!spec.capOnly) continue;
        count++;
        const folder = id.startsWith('veg.') ? 'vegetation' : 'props';
        const { data, width, height } = PNG.sync.read(readFileSync(new URL(
            `../../claudeville/assets/sprites/${folder}/${id}.png`, import.meta.url)));
        const alpha = () => data.filter((_, i) => i % 4 === 3);
        const original = alpha();
        assert.equal(winterPropPixels(data, width, height, { ...spec, bucket: 0 }), 0);
        assert.ok(winterPropPixels(data, width, height, { ...spec, bucket: 4 }) > 0, id);
        assert.deepEqual(alpha(), original, id);
    }
    assert.equal(count, 29);
    const props = new PropWinter({ assets: { get: id => ({ id, width: 3, height: 3 }) } });
    props.sync('autumn', 0);
    assert.equal(props._seasonalOverlay('prop.windmill').id, 'prop.windmill.autumn');
    props.sync('autumn', 0.1);
    assert.equal(props._seasonalOverlay('prop.windmill'), null);
    assert.equal(props._seasonalOverlay('bridge.landmark.civic.ns'), null);
});

test('the first-rain scan yields within a connected component and publishes only complete sites', () => {
    const field = { cols: 512, rows: 512, data: new Uint8Array(512 * 512).fill(1) };
    field.data[0] = 254;
    for (let i = 0; i < 5; i++) assert.deepEqual(extractPuddleSites(field, true), []);
    let sites;
    for (let i = 0; i < 100 && !sites?.length; i++) sites = extractPuddleSites(field, true);
    assert.equal(sites[0].area, field.data.length);
    assert.equal(sites[0].maxByte, 254);
    assert.equal(extractPuddleSites(field), sites);
});

test('Canvas rain drift crosses the vertical period without changing horizontal phase', () => {
    const weather = new WeatherRenderer();
    weather._allowEmbellishment = false;
    const ctx = { save() {}, restore() {}, beginPath() {}, fill() {}, rect(x) { this.x ??= x; } };
    const draw = ms => {
        ctx.x = null;
        weather._drawRain(ctx, { width: 1440, height: 900 }, { type: 'rain', windX: 1, intensity: 1 }, ms, 9, true);
        return ctx.x;
    };
    const wrap = (900 + 96) / (0.76 * 0.72);
    assert.ok(Math.abs(draw(wrap - 1) - draw(wrap + 1)) <= 2);
});

test('precipitation continues through one minute and reduced motion holds the clock', () => {
    const renderer = new WeatherRenderer();
    const ctx = { canvas: { width: 1280, height: 900 }, save() {}, restore() {} };
    const atmosphere = { weather: { type: 'storm', frozen: true, precipitation: 1, intensity: 1 }, motion: {} };
    renderer._drawWeatherWash = () => {};
    renderer.elapsedMs = 59990;
    let phase;
    renderer._drawSnow = (_ctx, _canvas, _weather, ms) => { phase = ms; };
    renderer.drawForeground(ctx, { atmosphere, dt: 20 });
    assert.equal(phase, 60010);
    atmosphere.motion.particleEnabled = false;
    renderer.drawForeground(ctx, { atmosphere, dt: 20 });
    assert.equal(renderer.elapsedMs, 60010);
});

test('storm curtains reuse their stepped paths across travel and native splash blits need no transforms', t => {
    let rects = 0;
    const old = globalThis.Path2D;
    globalThis.Path2D = class { rect() { rects++; } };
    t.after(() => { if (old) globalThis.Path2D = old; else delete globalThis.Path2D; });
    const ctx = { save() {}, restore() {}, fill() {}, translate(x) { assert.ok(Number.isInteger(x)); } };
    const renderer = new WeatherRenderer();
    const step = phaseMs => renderer._drawRainCurtains(ctx, { width: 1440, height: 900 },
        { intensity: 1, windX: 1, phaseMs, seed: 11 });
    step(59900);
    const built = rects;
    assert.ok(built > 0);
    step(60100);
    assert.equal(rects, built);
    const sprite = { img: {}, dims: { w: 7, h: 4 } };
    const calls = [];
    weatherSurfaceMarks._drawAtmosphereEffectSprite.call({ _getAtmosphereEffectSprite: () => sprite },
        { ...ctx, translate: undefined, drawImage: (...args) => calls.push(args) }, 'rain', { x: 10.4, y: 9.5 });
    assert.deepEqual(calls, [[sprite.img, 7, 8]]);
});

test('dew needs a dry bright dawn, river petals inherit the tree, and both snow layers lean together', () => {
    const dawn = { effectiveDate: new Date(2027, 3, 20, 6), solar: { elevationDeg: 5 } };
    assert.ok(dawnDewActive(dawn));
    for (const weather of [{ type: 'rain' }, { type: 'storm' }, { type: 'overcast' }, { cloudCover: 0.9 },
        { frozen: true, precipitation: 0.4 }]) assert.equal(dawnDewActive({ ...dawn, weather }), false);
    let species = 'birch';
    let options;
    const ambience = new SeasonalAmbience({
        cameraGetter: () => ({ zoom: 1, screenToWorld: (x, y) => ({ x, y }) }),
        atmosphereStateGetter: () => ({ weather: { windX: -1.2 } }),
        anchorsProvider: () => [{ x: 4, y: 9, lift: 32, species }],
        riverCurrentAt: () => ({ x: 1, y: 0 }),
        particleSystem: { spawn(_type, _x, _y, _n, opts) { options = opts; } },
    });
    for (species of ['oak', 'birch']) {
        ambience._spawnDriftParticle({ type: 'petal' });
        assert.ok(options.afloat);
        assert.deepEqual(options.colors, [RIVER_PETAL_COLORS[Number(species === 'birch')]]);
    }
    ambience._spawnDriftParticle({ type: 'snow' });
    assert.equal(options.lateral, 0);
    assert.ok(Math.abs(options.windX / options.driftY + 1.2 * SNOW_WIND_SLOPE) < 1e-8);
});

test('active splash and ring frames survive the minute boundary and expire independently', () => {
    const renderer = new WeatherRenderer();
    const site = { x: 0, y: 0, threshold: 0 };
    const camera = { worldToScreen: (x, y) => ({ x, y }), screenToWorld: (x, y) => ({ x, y }) };
    renderer.setSceneContext({ openGroundTiles: () => [site], puddleSites: () => [site], puddleLevel: () => 1 });
    renderer._splashes.push({ ...site, born: 59900 });
    renderer._puddleRings.push({ site, ...site, born: 59900 });
    const frames = [];
    renderer._stampSplash = (_ctx, _grid, _x, _y, frame) => frames.push(['splash', frame]);
    renderer._stampPuddleRing = (_ctx, _grid, _x, _y, frame) => frames.push(['ring', frame]);
    const draw = ms => {
        renderer.elapsedMs = renderer._lastSplashStamp = ms;
        renderer._drawRainSplashes({}, { camera }, { intensity: 1, precipitation: 1, particleEnabled: true, alphaScale: 1, frameDt: 0 });
    };
    draw(60010);
    draw(60150);
    draw(60200);
    assert.deepEqual(frames, [['ring', 0], ['splash', 1], ['splash', 2]]);
});

test('reflection requests bypass the previous canopy without advancing the idle queue', () => {
    const foliage = new FoliageRenderer({});
    const tree = { species: 'oak', size: 'large' };
    const prior = { family: 'oak.large', canvas: { width: 80, height: 100 } };
    const current = { family: prior.family };
    foliage.cache.set('summer', prior);
    foliage.setSeason('autumn');
    foliage._frameOf = () => current;
    assert.equal(foliage._frame(tree, 0, false, true), current);
    foliage._frameOf = () => null;
    assert.equal(foliage._frame(tree, 0, false, true), null);
    assert.equal(foliage._warming.size, 0);
    assert.equal(foliage._ready.size, 0);
    assert.equal(foliage._frame(tree, 0, false), prior);
    foliage.clear();
});

test('clear spring dawn with lying forecast snow suppresses both dew glints and drawing', () => {
    const effectiveDate = new Date(2028, 3, 5, 6);
    const time = Array.from({ length: 72 }, (_, i) => new Date(2028, 3, 4, i).getTime() / 1000);
    const days = forecastKnotsByDate({
        time, weather_code: time.map((_, i) => i < 12 ? 75 : 0),
        precipitation: time.map(() => 3), temperature_2m: time.map(() => -5),
    });
    const dawn = { effectiveDate, solar: { elevationDeg: 5 }, weather: { type: 'clear' },
        timeline: { forecast: { days, fetchedAt: effectiveDate.getTime() } } };
    const sites = { points: [10, 15], share: 0.001 };
    const ambience = new SeasonalAmbience();
    assert.deepEqual(dawnDewGlints({ ...dawn, timeline: null }, sites), sites.points);
    assert.deepEqual(dawnDewGlints(dawn, sites), []);
    assert.equal(ambience.drawDawnDew({ fillRect: assert.fail }, dawn, sites), 0);
});
