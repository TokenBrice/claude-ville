import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readPng } from '../sprites/lib/png.mjs';

const sprites = new URL('../../claudeville/assets/sprites/', import.meta.url);
const { frames } = JSON.parse(readFileSync(new URL('atlases/world-pilot.json', sprites)));
const atlas = readPng(new URL('atlases/world-pilot.albedo.png', sprites));
const pixel = (image, x, y) => image.data.readUInt32BE(4 * (image.width * y + x));

for (const [type, part] of [['archive', 'door'], ['command', 'gate']]) {
    test(`${type} reveals a stationary room only inside the moving doorway`, () => {
        const frame = frames[`building.${type}.${part}`];
        const src = readPng(new URL(`../sprites/sources/${type}-${part}.png`, import.meta.url));
        const strip = readPng(new URL(frame.sourcePath, sprites));
        const width = strip.width / 3;
        const reveals = [0, 0, 0];
        let shared = 0;
        for (let y = 0; y < strip.height; y++) {
            for (let x = 0; x < strip.width; x++) {
                const rgba = pixel(strip, x, y);
                const before = pixel(src, x, y);
                assert.equal(pixel(atlas, frame.rect.x + x, frame.rect.y + y), rgba);
                if (rgba === before) continue;
                assert.equal(before, 0x1a1310ff);
                assert.equal(rgba & 255, 255);
                reveals[Math.floor(x / width)]++;
                if (x >= 2 * width && pixel(src, x - width, y) === before) {
                    assert.equal(pixel(strip, x - width, y), rgba);
                    shared++;
                }
            }
        }
        assert.equal(reveals[0], 0);
        assert.ok(shared > 100 && reveals[2] > reveals[1]);
    });
}
