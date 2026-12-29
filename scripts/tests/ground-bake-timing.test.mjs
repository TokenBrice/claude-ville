import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { checkGroundBakeTiming } from './support/ground-bake-timing.mjs';
import { groundBakeSlices } from '../../claudeville/src/presentation/character-mode/GroundBake.js';

const tiles = (x0, x1, y0, y1) => {
    const out = new Set();
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) out.add(`${x},${y}`);
    return out;
};

export function measureGround(t, overrides, season) {
    globalThis.ImageData = class {
        constructor(width, height) {
            this.width = width;
            this.height = height;
            this.data = new Uint8ClampedArray(width * height * 4);
        }
    };
    globalThis.document = { createElement: () => ({
        getContext: () => ({ putImageData() {}, drawImage() {}, createImageData: (w, h) => new ImageData(w, h) }),
    }) };
    t.after(() => { delete globalThis.ImageData; delete globalThis.document; });
    const trees = [{ species: 'ash', size: 'world', variant: 0, tileX: 8, tileY: 30 }];
    for (let k = 0; k < 120; k++) trees.push({ species: k % 3 ? 'oak' : 'pine', size: k % 4 ? 'large' : 'tall', variant: 0, tileX: 4 + (k * 7) % 32, tileY: 3 + (k * 11) % 33 });
    const renderer = {
        _coastField: { key: 'land', signedDistance: () => -9 },
        world: { buildings: new Map([['archive', { type: 'archive', position: { tileX: 3, tileY: 15 }, width: 5, height: 3 }]]) },
        scenery: { getTreeProps: () => trees },
        ...overrides,
    };
    if (process.env.CI || process.env.CLAUDEVILLE_STRICT_TIMING) return checkGroundBakeTiming(renderer, season);
    const bake = groundBakeSlices(renderer, true);
    let worst = 0;
    let step;
    do {
        const start = performance.now();
        step = bake.next();
        worst = Math.max(worst, performance.now() - start);
    } while (!step.done);
    assert.ok(worst > 0 && step.value.stats.maxSliceMs <= worst);
    return worst;
}

// The seasonal suite reuses the same heavy island without registering the summer case.
if (process.argv[1] === fileURLToPath(import.meta.url)) test('heavy island ground bake slice timing', t => {
    const longest = measureGround(t, {
        townSquareTiles: tiles(18, 20, 19, 21),
        mainAvenueTiles: tiles(21, 26, 19, 20),
    });
    t.diagnostic(`longest slice: ${longest.toFixed(2)} ms`);
});
