// Settled snow reaches the planting and ledges that stayed green, builds by
// bucket, and takes its own split tone on the GPU grade without catching any
// authored sprite.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ART_RAMPS, SNOW_ALBEDOS } from '../../claudeville/src/config/artPalette.js';
import { OFFSHORE_SCENERY } from '../../claudeville/src/config/scenery.js';
import { GRADE_GLSL } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { GRADE_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/grade.js';
import { resolveDiurnalFrame } from '../../claudeville/src/presentation/character-mode/gpu/GpuFrameState.js';
import { highlandSteps } from '../../claudeville/src/presentation/character-mode/HighlandMasonry.js';
import { paintCapeRocks, paintSeaArch } from '../../claudeville/src/presentation/character-mode/LimestoneShore.js';
import { VILLAGE_SURFACES } from '../../claudeville/src/presentation/character-mode/SurfaceProjection.js';
import { buildGuildFrontSprites } from '../../claudeville/src/presentation/character-mode/GuildFronts.js';
import { buildQuarryCoastSprites } from '../../claudeville/src/presentation/character-mode/QuarryCoast.js';
import { WINTER_PROPS } from '../../claudeville/src/presentation/character-mode/PropWinter.js';
import { snowCovers } from '../../claudeville/src/presentation/character-mode/WorldPixelStamp.js';

const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const SNOW = new Set(ART_RAMPS.snow.map(hex => rgb(hex).join()));

test('snow patches nest bucket by bucket and cover everything at four', () => {
    const count = [0, 0, 0, 0, 0];
    for (let y = 0; y < 200; y++) {
        for (let x = 0; x < 200; x++) {
            for (let bucket = 1; bucket < 5; bucket++) {
                if (snowCovers(bucket - 1, x, y)) assert.ok(snowCovers(bucket, x, y));
                count[bucket] += snowCovers(bucket, x, y);
            }
        }
    }
    assert.ok(count[1] > 0 && count[1] < count[2] && count[2] < count[3]);
    assert.equal(count[4], 40000);
    assert.equal(snowCovers(0, 3, 3), false);
});

test('the highland promontories gain snow with the bucket and none without it', () => {
    const snowTexels = (bucket) => {
        const layers = [];
        for (const step of highlandSteps(VILLAGE_SURFACES, layer => layers.push(layer), bucket)) step();
        let n = 0;
        for (const layer of layers) {
            const bytes = new Uint8Array(layer.pixels.buffer);
            for (let i = 0; i < bytes.length; i += 4) if (bytes[i + 3] && SNOW.has(`${bytes[i]},${bytes[i + 1]},${bytes[i + 2]}`)) n++;
        }
        return n;
    };
    const [bare, dusting, deep] = [0, 1, 4].map(snowTexels);
    assert.equal(bare, 0);
    assert.ok(dusting > 0 && deep > dusting * 2, `${dusting} then ${deep}`);
});

test('the western outcrops read the live snow bucket', (t) => {
    const original = globalThis.document;
    globalThis.document = { createElement: () => ({
        getContext() {
            return {
                createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
                putImageData: image => { this.bytes = image.data; },
            };
        },
    }) };
    t.after(() => { globalThis.document = original; });
    const snowTexels = (bucket) => buildQuarryCoastSprites(VILLAGE_SURFACES, () => bucket).map((sprite) => {
        const bytes = sprite._getCachedCanvas().canvas.bytes;
        let n = 0;
        for (let i = 0; i < bytes.length; i += 4) if (bytes[i + 3] && SNOW.has(`${bytes[i]},${bytes[i + 1]},${bytes[i + 2]}`)) n++;
        return n;
    });
    assert.deepEqual(snowTexels(0), [0, 0, 0]);
    for (const n of snowTexels(4)) assert.ok(n > 100, `${n}`);
});

test('a raised promontory ends its side corner on a dark arris, not a bare colour seam', () => {
    const layers = [];
    for (const step of highlandSteps(VILLAGE_SURFACES, layer => layers.push(layer))) step();
    const [r, g, b] = rgb(ART_RAMPS.cliff[0]);
    const dark = new Uint32Array(Uint8Array.of(r, g, b, 255).buffer)[0];
    // The windmill knoll's west corner, against the farm meadow (world x 160).
    const knoll = layers[0], column = 160 - knoll.left;
    let run = 0, longest = 0;
    for (let y = 0; y < knoll.height; y++) {
        run = knoll.pixels[y * knoll.width + column] === dark ? run + 1 : 0;
        longest = Math.max(longest, run);
    }
    assert.ok(longest >= 10, `arris run ${longest}`);
});

test('snow caps the Tavern arbor vine with the live bucket', () => {
    const buildings = new Map([['tavern', { position: { tileX: 0, tileY: 0 } }]]);
    const snowTexels = (bucket) => {
        const arbor = buildGuildFrontSprites(buildings, () => bucket).find(sprite => sprite.id === 'guild.tavern.arbor');
        let n = 0;
        const ctx = { fillRect() { n += ART_RAMPS.snow.includes(this.fillStyle) ? 1 : 0; } };
        arbor.drawFn(ctx, 0, 0);
        return n;
    };
    assert.equal(snowTexels(0), 0);
    assert.ok(snowTexels(4) > snowTexels(1) && snowTexels(1) > 0);
});

test('the cape rocks and the sea arch are capped only when snow lies', () => {
    for (const paint of [paintCapeRocks, paintSeaArch]) {
        const snowTexels = (bucket) => {
            let n = 0;
            paint((x, y, color) => { if (SNOW.has(color.join())) n++; }, bucket);
            return n;
        };
        assert.equal(snowTexels(0), 0, paint.name);
        assert.ok(snowTexels(4) > 100, paint.name);
    }
});

test('the hanging ivy and offshore stacks take the winter prop snow', () => {
    for (const id of ['prop.wallIvyCurtain', 'prop.seaStack.a', 'prop.seaStack.b', 'prop.seaStack.c']) {
        assert.equal(WINTER_PROPS[id]?.dormancy, 'evergreen', id);
    }
});

test('no far-shore silhouette stands in the western sea', () => {
    assert.equal(OFFSHORE_SCENERY.filter(prop => prop.key?.startsWith('west.farShore')).length, 0);
});

test('both GPU dialects match the same snow colours, only while snow lies', () => {
    assert.equal(SNOW_ALBEDOS.length, new Set(SNOW_ALBEDOS.map(String)).size);
    for (const source of [GRADE_GLSL, GRADE_WGSL]) {
        for (const color of SNOW_ALBEDOS) assert.ok(source.includes(`(${color.map(v => `${v}.0`).join(', ')})`), color.join());
    }
    assert.equal(resolveDiurnalFrame({ snowCover: 0 }).snowLit, 0);
    assert.equal(resolveDiurnalFrame({ snowCover: 1 }).snowLit, 1);
});
