import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { gustStepAt, gustinessFor, windAt } from '../../claudeville/src/presentation/character-mode/Wind.js';
import { FoliageRenderer, TREE_SPRITES, isCanopyPixel } from '../../claudeville/src/presentation/character-mode/FoliageRenderer.js';
import { buildGpuWorldRecords } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';
import { drawBranchPennon, hangingSignSwing, localPennantFrame, pennantFrame, setPennantWeather } from '../../claudeville/src/presentation/character-mode/PixelPennant.js';
import { carvedBracketBounds, drawCarvedMotifBracket } from '../../claudeville/src/presentation/character-mode/BuildingPlaques.js';
import { ChimneySmoke } from '../../claudeville/src/presentation/character-mode/ChimneySmoke.js';
import { ParticleSystem } from '../../claudeville/src/presentation/character-mode/ParticleSystem.js';

const oak = { species: 'oak', size: 'tall', tileX: 10, tileY: 10, variant: 1 };

test('a front reaches cloth, hanging boards and trees downwind in either direction, independent of draw order', t => {
    t.after(() => setPennantWeather(null, 0));
    for (const sign of [-1, 1]) {
        const weather = { windX: sign * 0.35, seed: 7 };
        const host = { motionScale: 1, _lastAtmosphere: { weather } };
        const foliage = new FoliageRenderer(host);
        const sample = (x, ms) => {
            setPennantWeather(weather, ms);
            const prop = { x, y: 320, tree: oak, swaySeed: 0.5 };
            const pose = {};
            const lean = foliage.swayFrame(prop, ms, pose);
            const frame = pennantFrame(ms, weather.windX);
            return [lean, pose.turned, hangingSignSwing(x, 320, true), localPennantFrame(x, 320, frame, weather.windX)];
        };
        const seen = [new Set(), new Set(), new Set(), new Set()];
        let quiet = 0;
        let held = 0;
        let apart = 0;
        for (let ms = 0; ms < 80000; ms += 125) {
            const pose = sample(0, ms);
            // A 37.5 px/s breeze carries the patch 300 px in eight seconds.
            const downstream = sample(sign * 300, ms + 8000);
            assert.deepEqual(downstream, pose);
            if (sample(sign * 300, ms)[0] !== pose[0]) apart++;
            pose.forEach((v, i) => seen[i].add(v));
            quiet = !pose[0] && !pose[2] && pose[3] === 1 ? quiet + 125 : 0;
            held = Math.max(held, quiet);
            const gust = gustStepAt(0, 320, ms, weather);
            assert.equal(windAt(0, 320, ms, weather).gust, gust / 3 * gustinessFor(weather.windX));
        }
        assert.deepEqual(seen, [new Set([0, sign, sign * 2]), new Set([true, false]), new Set([0, sign]), new Set([0, 1, 2, 3])]);
        assert.ok(apart > 80 && held >= 2000);
        host.motionScale = 0;
        for (const ms of [55000, 1200, 0]) {
            setPennantWeather(weather, ms);
            assert.equal(sample(0, ms)[0], 0);
            assert.equal(hangingSignSwing(0, 320, false), 0);
            assert.equal(localPennantFrame(0, 320, pennantFrame(ms, weather.windX, { motion: false }), weather.windX), 1);
        }
    }
});

function sheet(key) {
    const { width, height, id } = TREE_SPRITES[key];
    const { data } = PNG.sync.read(readFileSync(new URL(`../../claudeville/assets/sprites/vegetation/${id}.png`, import.meta.url)));
    return { width, height, data: new Uint8ClampedArray(data.subarray(0, width * height * 4)) };
}

test('a crest turns lit leaves above deep shadow pockets while preserving the oak ink, timber, alpha and ramp', () => {
    const foliage = new FoliageRenderer({});
    foliage._sheetPixels = sheet;
    const key = 'oak.tall';
    const source = sheet(key);
    const crown = foliage._canopy(key, 1, 'deep-oak');
    const values = new Set(ART_RAMPS.foliageDeep.map(hex => parseInt(hex.slice(1), 16)));
    let shadow = 0;
    let lifted = 0;
    for (let i = 0; i < source.data.length; i += 4) {
        const y = Math.floor(i / (4 * source.width));
        const leaf = isCanopyPixel(source.data, i, y, source.height);
        for (const pixels of [crown.data, crown.turned]) {
            assert.equal(pixels[i + 3], source.data[i + 3]);
            if (leaf) assert.ok(values.has(pixels[i] * 65536 + pixels[i + 1] * 256 + pixels[i + 2]));
            else assert.deepEqual(pixels.subarray(i, i + 4), source.data.subarray(i, i + 4));
        }
        if (leaf && crown.data[i + 1] <= 41) shadow++;
        if (crown.turned[i + 1] > crown.data[i + 1]) lifted++;
    }
    assert.ok(shadow > 200 && lifted > 100, `${shadow} deep leaves, ${lifted} lifted`);
});

test('the shared Canvas frame feeds both GPU record paths, including planted roots and seasonal swaps', t => {
    const previous = globalThis.document;
    t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
    globalThis.document = { createElement() {
        return { getContext() { return {
            createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
            putImageData: image => { this.pixels = image.data; },
        }; } };
    } };
    const surface = { width: 112, height: 112 };
    const host = { camera: { zoom: 1 }, assets: { getSurface: () => surface },
        motionScale: 1, _lastAtmosphere: { weather: { windX: 0.35, seed: 7 } } };
    const foliage = new FoliageRenderer(host);
    foliage._sheetPixels = sheet;
    const [sprite] = foliage.createTreeProps([oak]);
    const drawables = [{ kind: 'prop', sortY: sprite.y, payload: { part: 'whole', sprite } }];
    const frames = new Set();
    let roots;
    for (const ms of [9000, 14300, 55000, 9000]) {
        host.motionTimeMs = ms;
        let draw;
        sprite.draw({ save() {}, restore() {}, drawImage(...args) { draw = args; } });
        const [canvas] = draw;
        frames.add(canvas);
        roots ??= canvas.pixels.slice(-canvas.width * 4 * 20);
        assert.deepEqual(canvas.pixels.slice(-roots.length), roots);
        for (const frontierEnabled of [false, true]) {
            host.gpuWorld = { frontierEnabled };
            const rec = buildGpuWorldRecords(host, { drawables }).find(r => r.id === 'prop:fantasy.tree:whole');
            assert.equal(rec.source, canvas);
            assert.deepEqual([rec.x, rec.y], draw.slice(1));
            if (frontierEnabled) assert.equal(rec.surfaceSource, surface);
        }
    }
    assert.equal(frames.size, 3);
    assert.equal(foliage.cacheSize, 3);
    // Willow sprays hang past the planted shear band. Only the tips move
    // at this height, including on a change of direction.
    const willow = { ...oak, species: 'willow' };
    const still = foliage._frame(willow, 0).canvas;
    for (const direction of [-1, 1]) {
        const bent = foliage._frame(willow, direction * 2, true).canvas;
        const alpha = (canvas, x) => canvas.pixels[(99 * canvas.width + 2 + x) * 4 + 3];
        assert.equal(alpha(still, 20), 255);
        assert.equal(alpha(bent, 20), 0);
        assert.equal(alpha(bent, 20 + direction), 255);
        assert.deepEqual(bent.pixels.slice(-7 * bent.width * 4), still.pixels.slice(-7 * still.width * 4));
    }
    let warm;
    t.mock.method(globalThis, 'setTimeout', callback => { warm = callback; });
    foliage.setSeason('winter');
    assert.equal(foliage.cacheSize, 0);
    host.motionTimeMs = 55000;
    const fallback = sprite._getCachedCanvas();
    assert.ok(fallback.canvas.width && fallback.textureKey.includes('summer'));
    assert.equal(foliage.cacheSize, 0, 'no canopy derivation in the transition frame');
    warm();
    assert.equal(fallback.canvas.width, 0, 'the idle swap releases the previous canopy');
    assert.match(sprite._getCachedCanvas().textureKey, /^tree:oak\.tall\.bare\|0\|winter\|\|1$/);
    host.motionScale = 0;
    host._lastAtmosphere.weather.windX = -1.3;
    assert.equal(foliage.swayFrame(sprite, 1000), -1);
    assert.equal(foliage.swayFrame(sprite, 80000), -1);
});

test('a fleet masthead actually draws its held cloth between gusts, leaving the staff in place', t => {
    t.after(() => setPennantWeather(null, 0));
    const draw = (ms, frame) => {
        setPennantWeather({ windX: 0.35, seed: 7 }, ms);
        const fills = [];
        drawBranchPennon({ fillRect(...args) { fills.push(args); } }, 0, 320, { accent: '#825426', frame, windX: 0.35 });
        return fills;
    };
    const quiet = draw(9000, 0);
    const gust = draw(55000, 0);
    assert.deepEqual(quiet, draw(55000, 1));
    assert.notDeepEqual(gust, quiet);
    assert.deepEqual(quiet.slice(-2), gust.slice(-2));
});

test('sign brackets stay bolted to the wall and swung tallies fit their clip bounds on both paint paths', () => {
    for (const swing of [-1, 1]) {
        const blits = [];
        const fills = [];
        const ctx = { save() {}, restore() {}, drawImage(...args) { blits.push(args); }, fillRect(...args) { fills.push(args); } };
        const options = { x: 50, y: 100, tally: 5, swing, type: 'forge' };
        drawCarvedMotifBracket(ctx, { ...options, image: { width: 144 } });
        assert.deepEqual(blits.map(b => b.slice(5)), [[42, 99, 16, 8], [42 + swing, 107, 16, 8]]);
        drawCarvedMotifBracket(ctx, options);
        const bounds = carvedBracketBounds(50, 100, 5, swing);
        for (const [x, y, w, h] of fills) {
            assert.ok(x >= bounds.left && x + w <= bounds.right && y >= bounds.top && y + h <= bounds.bottom);
        }
    }
});

test('seeded soot bows progressively and a passing gust reaches airborne puffs after the fire stops', () => {
    const run = () => {
        const smoke = new ChimneySmoke();
        smoke.sources = () => [{ key: 'forge:0', type: 'forge', x: 0, y: 320 }];
        const particleSystem = new ParticleSystem();
        const atmosphere = { weather: { windX: 1.3, seed: 7 } };
        const presence = new Map([['forge', { count: 1 }]]);
        const update = timeMs => smoke.update({ timeMs, atmosphere, particleSystem, presence });
        update(0);
        const puffs = particleSystem.particles;
        assert.equal(puffs.length, 4);
        assert.ok(puffs.at(-1).vx > 1.5 * puffs[0].vx);
        const launch = puffs.map(p => [p.x, p.y, p.vx, p.vy, p.life]);
        presence.clear();
        const last = puffs.at(-1);
        const before = last.vx;
        atmosphere.weather.windX = -1.3;
        update(0);
        assert.equal(last.vx, before, 'same quantum holds');
        update(140);
        assert.ok(last.vx < 0 && puffs.length === 4, 'the airborne trail changes course without a new spawn');
        return launch;
    };
    assert.deepEqual(run(), run());
});

test('a gust stays in place when the wind changes after an hour and reverses on subsequent steps', () => {
    const weather = { seed: 721, windX: 1 };
    const profile = (ms, dx) => Array.from({ length: 100 }, (_, i) => gustStepAt(i * 17 + dx, 300, ms, weather));
    const before = profile(3600000, 0);
    weather.windX = -1.01;
    assert.deepEqual(profile(3600010, 0.7), before);
    assert.deepEqual(profile(3601010, 0.7 - 70.5), before);
    assert.deepEqual(profile(3600000, 0), before, 'delayed cloth reads do not rewind the field');
});

test('only liquid rain shortens the chimney plume, including Real-Sky snow outside winter', () => {
    function plume(month, weather) {
        const smoke = new ChimneySmoke();
        smoke.sources = () => [{ key: 'forge:0', type: 'forge', x: 0, y: 320 }];
        const particleSystem = new ParticleSystem();
        const atmosphere = { effectiveDate: new Date(2027, month, 9), weather: { windX: 0.6, ...weather } };
        smoke.update({ timeMs: 0, atmosphere, particleSystem, presence: new Map([['forge', { count: 1 }]]) });
        return particleSystem.particles.map(p => [p.vx, p.vy, p.life]);
    }
    const dry = plume(0, { type: 'clear' });
    assert.deepEqual(plume(0, { type: 'rain' }), dry);
    assert.deepEqual(plume(3, { type: 'storm', frozen: true }), dry);
    assert.notDeepEqual(plume(0, { type: 'rain', frozen: false }), dry);
});
