import test from 'node:test';
import assert from 'node:assert/strict';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { BUILDING_DEFS, VISIT_OVERFLOW_TILES } from '../../claudeville/src/config/buildings.js';
import { APPROACH_FILES, PORTAL_SPAWN_TILE } from '../../claudeville/src/config/townPlan.js';
import { tileToWorld, worldToTile } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { VILLAGE_SURFACES } from '../../claudeville/src/presentation/character-mode/SurfaceProjection.js';
import { buildQuarryCoastSprites, quarryCoastSteps } from '../../claudeville/src/presentation/character-mode/QuarryCoast.js';
import { buildGpuWorldRecords } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';

function bake() {
    const layers = [];
    const steps = quarryCoastSteps(VILLAGE_SURFACES, layer => layers.push(layer));
    for (const step of steps.slice(0, -1)) step();
    assert.equal(layers.length, 0);
    steps.at(-1)();
    assert.equal(layers.length, 1);
    return layers[0];
}

const palette = new Set(Object.values(ART_RAMPS).flat().map(hex => {
    const n = parseInt(hex.slice(1), 16);
    return new Uint32Array(Uint8Array.of(n >> 16, n >> 8, n, 255).buffer)[0];
}));

test('the coastal walk publishes once, along the Portal fan and the existing Mine track', () => {
    assert.deepEqual(quarryCoastSteps(null, assert.fail), []);
    assert.deepEqual(buildQuarryCoastSprites({ revision: 'pilot' }), []);
    const { left, top, width, pixels } = bake();
    assert.deepEqual(pixels, bake().pixels);
    const at = (x, y) => pixels[(y - top) * width + x - left];
    for (const [x, y] of [[2, 34], [5, 34], [7, 34.5], [8, 35], [11, 35], [13, 35]]) {
        const point = tileToWorld(x, y);
        assert.ok(at(point.x, point.y), 'paving at ' + x + ',' + y);
    }
    assert.ok(at(-708, 732) && at(-688, 742), 'both rail tips');
    for (let k = 0; k < pixels.length; k++) {
        if (!pixels[k]) continue;
        assert.ok(palette.has(pixels[k]));
        const { tileX, tileY } = worldToTile(left + k % width, top + Math.floor(k / width));
        assert.ok(tileX > 0 && tileX < 16 && tileY > 32 && tileY < 37);
    }
});

function canvasDocument(t) {
    const original = globalThis.document;
    globalThis.document = { createElement: () => ({
        getContext() {
            return {
                createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
                putImageData: image => { this.bytes = image.data; },
            };
        },
    }) };
    t.after(() => {
        if (original) globalThis.document = original;
        else delete globalThis.document;
    });
}

test('the broken span is open and all relief reprojects to the sea side of the routes', t => {
    canvasDocument(t);
    const sprites = buildQuarryCoastSprites(VILLAGE_SURFACES);
    const places = [PORTAL_SPAWN_TILE];
    for (const type of ['portal', 'mine']) {
        places.push(...BUILDING_DEFS.find(b => b.type === type).visitTiles, ...APPROACH_FILES[type], ...VISIT_OVERFLOW_TILES[type]);
    }
    assert.equal(sprites.length, 3);
    for (const sprite of sprites) {
        const cached = sprite._getCachedCanvas();
        const { x, y, canvas, occluder } = cached;
        const { width, height } = canvas;
        const pixels = new Uint32Array(canvas.bytes.buffer);
        const at = (wx, wy) => wx < x || wy < y || wx >= x + width || wy >= y + height
            ? 0 : pixels[(wy - y) * width + wx - x];
        let visible = 0;
        for (let k = 0; k < pixels.length; k++) {
            const offset = k * 4;
            assert.equal(canvas.bytes[offset + 3], occluder.bytes[offset + 3]);
            if (!pixels[k]) continue;
            visible++;
            assert.ok(palette.has(pixels[k]));
            const i = k % width, j = Math.floor(k / width);
            assert.ok(i > 0 && i < width - 1 && j > 0 && j < height - 1, 'unclipped silhouette');
            const z = occluder.bytes[offset];
            assert.equal(occluder.bytes[offset + 2] & 63, Math.round(z / 4));
            const { tileX, tileY } = worldToTile(x + i, y + j + z);
            assert.ok(tileX < 20 && tileY >= 25 && (tileX < 0 || tileY >= 39));
        }
        assert.ok(visible > 10000);
        for (const place of places) {
            const foot = tileToWorld(place);
            for (let h = 0; h <= 64; h++) assert.equal(at(foot.x, foot.y - h), 0, sprite.id);
        }
        if (sprite.id === 'quarry.aqueduct') {
            assert.ok(at(-1184, 405), 'surviving keystone');
            assert.equal(at(-1184, 453), 0, 'open arch');
            assert.equal(at(-1080, 351), 0, 'collapsed span');
        }
        sprite.draw({ drawImage(image, dx, dy) {
            assert.equal(image, canvas);
            assert.deepEqual([dx, dy], [x, y]);
        } });
        const [record] = buildGpuWorldRecords({}, { drawables: [{ kind: 'prop', sprite }] });
        assert.equal(record.source, canvas);
        assert.equal(record.occluderSource, occluder);
        assert.equal(record.surfaceCode, true);
        sprite.releaseCache();
        assert.equal(canvas.width, 0);
        assert.equal(occluder.width, 0);
    }
});
