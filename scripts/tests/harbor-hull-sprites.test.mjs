import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PNG } from 'pngjs';

import { HARBOR_SHIP_TIERS, HARBOR_STACK_TIERS } from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import { loadSpriteManifest } from '../sprites/manifest-utils.mjs';

// Phase 4 (4.1) — every harbor hull ships two authored views (SW, NW) as a
// 10-frame roll strip with a lamp sidecar on the same layout: the GPU path
// uploads the strip as one texture (WebGL2's MAX_TEXTURE_SIZE floor is 2048),
// the anchor light is each frame's topmost lamp, and it hangs at the
// manifest masthead rolled with the frame.

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PROPS = join(ROOT, 'claudeville/assets/sprites/props');
const HULL_KEYS = ['skiff', 'cutter', 'sloop', 'brigantine', 'galleon', 'dreadnought', 'flagship', 'stack5', 'stack10', 'stack20', 'stack30', 'stack40', 'stack50'];
const ROLL_DEGREES = [-3, -1.5, 0, 1.5, 3];
const ROLL_CENTRE = 2;
const WEBGL2_MAX_TEXTURE_SIZE = 2048;
// The lantern hangs a row or two under the masthead texel; a rolled frame
// adds a texel of rounding either way.
const MASTHEAD_LAMP_REACH = 3;

const manifest = loadSpriteManifest();
const entries = new Map((manifest.props || []).filter(e => e.id?.startsWith('prop.harborShip.')).map(e => [e.id.slice('prop.harborShip.'.length), e]));
const pngs = new Map();
function png(key, channel = '') {
    const file = `prop.harborShip.${key}${channel ? `.${channel}` : ''}.png`;
    if (!pngs.has(file)) pngs.set(file, PNG.sync.read(readFileSync(join(PROPS, file))));
    return pngs.get(file);
}

// HarborHulls' rollPoint.
function rollPoint([x, y], anchorX, anchorY, deg) {
    const a = deg * Math.PI / 180;
    const dx = x - anchorX; const dy = y - anchorY;
    return [Math.round(anchorX + dx * Math.cos(a) - dy * Math.sin(a)), Math.round(anchorY + dx * Math.sin(a) + dy * Math.cos(a))];
}

function topLamp(image, frameWidth, frame) {
    for (let y = 0; y < image.height; y++) for (let x = 0; x < frameWidth; x++) {
        if (image.data[((image.width * y + frame * frameWidth + x) << 2) + 3]) return [x, y];
    }
    return null;
}

test('the manifest lists every hull class and stack', () => {
    assert.deepEqual([...entries.keys()].sort(), [...HULL_KEYS].sort());
});

for (const key of HULL_KEYS) {
    test(`${key}: two authored views on one 10-frame strip under the WebGL2 texture floor`, () => {
        const entry = entries.get(key);
        assert.deepEqual(entry.directions, ['sw', 'nw']);
        assert.equal(entry.frames, 10);
        assert.equal(entry.width % entry.frames, 0, 'whole frames');
        assert.ok(entry.width <= WEBGL2_MAX_TEXTURE_SIZE, `${entry.width} px > ${WEBGL2_MAX_TEXTURE_SIZE}`);
        assert.ok(entry.mastheads?.sw && entry.mastheads?.nw, 'mastheads per authored view');
        assert.equal(entry.emissiveSidecar, true);
        const albedo = png(key);
        assert.equal(albedo.width, entry.width);
        assert.equal(albedo.height, entry.height);
        const frameWidth = entry.width / entry.frames;
        const [ax, ay] = entry.anchor;
        assert.ok(ax >= 0 && ax < frameWidth && ay >= 0 && ay < entry.height, 'anchor inside the frame');
    });

    test(`${key}: the lamp sidecar shares the albedo layout and lights both views`, () => {
        const entry = entries.get(key);
        const albedo = png(key);
        const lamps = png(key, 'emissive');
        assert.equal(lamps.width, albedo.width, 'sidecar width');
        assert.equal(lamps.height, albedo.height, 'sidecar height');
        for (let i = 3; i < lamps.data.length; i += 4) {
            if (lamps.data[i] > albedo.data[i]) assert.fail(`lamp texel ${((i >> 2) % lamps.width)},${Math.floor((i >> 2) / lamps.width)} lies outside the hull`);
        }
        const frameWidth = entry.width / entry.frames;
        for (let frame = 0; frame < entry.frames; frame++) {
            assert.ok(topLamp(lamps, frameWidth, frame), `${key} frame ${frame} (${frame < 5 ? 'sw' : 'nw'}) has no lamp`);
        }
    });

    test(`${key}: each frame's anchor light hangs at its view's masthead, rolled with the frame`, () => {
        const entry = entries.get(key);
        const lamps = png(key, 'emissive');
        const frameWidth = entry.width / entry.frames;
        const [ax, ay] = entry.anchor;
        entry.directions.forEach((view, v) => {
            ROLL_DEGREES.forEach((deg, roll) => {
                const frame = v * ROLL_DEGREES.length + roll;
                const lamp = topLamp(lamps, frameWidth, frame);
                const mast = rollPoint(entry.mastheads[view], ax, ay, deg);
                const reach = Math.max(Math.abs(lamp[0] - mast[0]), Math.abs(lamp[1] - mast[1]));
                assert.ok(reach <= MASTHEAD_LAMP_REACH, `${key} ${view} roll ${roll}: top lamp ${lamp} is ${reach} px from masthead ${mast}`);
                if (roll === ROLL_CENTRE) assert.ok(lamp[1] >= entry.mastheads[view][1], 'the lamp hangs at or under the masthead');
            });
        });
    });
}

test('each tier draws one frame of its strip at its manifest frame width', () => {
    for (const tier of [...HARBOR_SHIP_TIERS, ...HARBOR_STACK_TIERS]) {
        const entry = entries.get(tier.key);
        assert.equal(tier.screenWidth, entry.width / entry.frames, `${tier.key} screenWidth`);
    }
});
