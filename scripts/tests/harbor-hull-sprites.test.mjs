import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PNG } from 'pngjs';

import { HarborTraffic } from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import { hullSprites } from './support/harbor-sim.mjs';
import { FULL_SAIL, hullCollarSpans, reefHullSails } from '../../claudeville/src/presentation/character-mode/HarborHulls.js';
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
const STACK_KEYS = HULL_KEYS.filter(key => key.startsWith('stack'));
const WEBGL2_MAX_TEXTURE_SIZE = 2048;
// The one keel lip every baked hull carries, SW and NW alike; the live
// `shallowWater[2]` stop must never reach a strip.
const KEEL_LIP = '#91b2a8';
const RETIRED_LIP = '#96c7be';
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

test('the mooring line meets timber through both views and every roll', t => {
    const harbor = new HarborTraffic({ sprites: hullSprites() });
    t.after(() => harbor.dispose());
    harbor.setMotionScale(0);
    for (const key of HULL_KEYS) {
        const entry = entries.get(key);
        const albedo = png(key);
        const width = entry.width / entry.frames;
        const [x, y] = entry.anchor;
        for (const [view, heading] of entry.directions.entries()) {
            let first;
            const ctx = { save() {}, restore() {}, fillRect(px, py) { first ||= [px, py]; } };
            harbor._drawMooringTick(ctx, { x, y, heading, status: 'docked' }, 1, { accent: '#ffffff' }, { key, spriteId: entry.id });
            const [px, py] = first;
            for (let roll = 0; roll < ROLL_DEGREES.length; roll++) {
                const frame = view * ROLL_DEGREES.length + roll;
                const offset = (py * entry.width + frame * width + px) * 4;
                assert.equal(albedo.data[offset + 3], 255, `${key} ${heading} roll ${roll} touches the hull`);
            }
        }
    }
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

// One frame's RGBA (frame-local), `height` rows from the top.
function frameData(image, frameWidth, frame, height = image.height) {
    const out = new Uint8Array(frameWidth * height * 4);
    for (let y = 0; y < height; y++) {
        const from = (y * image.width + frame * frameWidth) * 4;
        out.set(image.data.subarray(from, from + frameWidth * 4), y * frameWidth * 4);
    }
    return out;
}

function hexAt(data, i) {
    return `#${[0, 1, 2].map(c => data[i + c].toString(16).padStart(2, '0')).join('')}`;
}

for (const key of HULL_KEYS) {
    test(`${key}: the reefed cloth opens without cutting a lantern or the keel on any roll`, () => {
        const entry = entries.get(key);
        const albedo = png(key);
        const lights = png(key, 'emissive');
        const width = entry.width / entry.frames;
        for (let frame = 0; frame < entry.frames; frame++) {
            const source = frameData(albedo, width, frame);
            const lamps = frameData(lights, width, frame);
            let last = Infinity;
            for (let step = 0; step <= FULL_SAIL; step++) {
                const pixels = source.slice();
                reefHullSails(pixels, width, entry.height, step, width, false);
                let missing = 0;
                for (let i = 3; i < pixels.length; i += 4) {
                    if (pixels[i] < lamps[i]) assert.fail(`lamp exposed on frame ${frame}, step ${step}`);
                    if (pixels[i] < source[i]) missing++;
                }
                assert.ok(missing <= last, 'no backwards furl');
                if (step === 0) assert.ok(missing > 0, `cloth gathered on frame ${frame}`);
                last = missing;
                const keel = (entry.anchor[1] - 1) * width * 4;
                assert.deepEqual(pixels.subarray(keel), source.subarray(keel));
                if (step === FULL_SAIL) assert.deepEqual(pixels, source);
            }
        }
    });

    test(`${key}: the moored collar never paints foam over open water`, () => {
        const entry = entries.get(key);
        const albedo = png(key);
        const frameWidth = entry.width / entry.frames;
        // collarCanvas probes each frame down to its waterline (anchor) row.
        const height = entry.anchor[1] + 1;
        for (let frame = 0; frame < entry.frames; frame++) {
            const data = frameData(albedo, frameWidth, frame, height);
            const hull = new Uint8Array(frameWidth);
            for (let y = Math.max(0, height - 2); y < height; y++) {
                for (let x = 0; x < frameWidth; x++) if (data[(y * frameWidth + x) * 4 + 3] >= 128) hull[x] = 1;
            }
            const spans = hullCollarSpans(data, frameWidth, height);
            const foam = new Uint8Array(frameWidth);
            for (const [start, end] of spans) {
                assert.ok(start >= 0 && end < frameWidth && start <= end, `${key} frame ${frame}: span ${start}-${end} inside the frame`);
                for (let x = start; x <= end; x++) {
                    foam[x] = 1;
                    assert.ok(hull[x] || hull[x - 1] || hull[x + 1], `${key} frame ${frame}: collar texel ${x} floats more than 1 px from the hull's bottom two rows (spans ${JSON.stringify(spans)})`);
                }
            }
            for (let x = 0; x < frameWidth; x++) {
                if (hull[x]) assert.ok(foam[x], `${key} frame ${frame}: keel column ${x} has no collar`);
            }
        }
    });

    test(`${key}: every keel lip is ${KEEL_LIP}, never the retired ${RETIRED_LIP}`, () => {
        const albedo = png(key);
        let lip = 0;
        for (let i = 0; i < albedo.data.length; i += 4) {
            if (!albedo.data[i + 3]) continue;
            const hex = hexAt(albedo.data, i);
            assert.notEqual(hex, RETIRED_LIP, `${key} texel ${(i >> 2) % albedo.width},${Math.floor((i >> 2) / albedo.width)} carries the retired keel colour`);
            if (hex === KEEL_LIP) lip++;
        }
        assert.ok(lip > 0, `${key} carries a ${KEEL_LIP} keel lip`);
    });

    test(`${key}: both authored views centre on the shared anchor`, () => {
        const entry = entries.get(key);
        const albedo = png(key);
        const frameWidth = entry.width / entry.frames;
        entry.directions.forEach((view, v) => {
            const frame = v * ROLL_DEGREES.length + ROLL_CENTRE;
            let minX = Infinity; let maxX = -1;
            for (let y = 0; y < albedo.height; y++) for (let x = 0; x < frameWidth; x++) {
                if (albedo.data[((y * albedo.width + frame * frameWidth + x) << 2) + 3] < 128) continue;
                minX = Math.min(minX, x); maxX = Math.max(maxX, x);
            }
            const mid = (minX + maxX) / 2;
            assert.ok(Math.abs(mid - entry.anchor[0]) <= 1, `${key} ${view}: upright art centred at ${mid}, anchor x ${entry.anchor[0]}`);
        });
    });
}

for (const key of STACK_KEYS) {
    test(`${key}: the NW view carries no isolated 1-px specks`, () => {
        const entry = entries.get(key);
        const albedo = png(key);
        const frameWidth = entry.width / entry.frames;
        for (let frame = ROLL_DEGREES.length; frame < entry.frames; frame++) {
            const opaque = (x, y) => x >= 0 && y >= 0 && x < frameWidth && y < albedo.height
                && albedo.data[((y * albedo.width + frame * frameWidth + x) << 2) + 3] >= 128;
            for (let y = 0; y < albedo.height; y++) for (let x = 0; x < frameWidth; x++) {
                if (!opaque(x, y)) continue;
                assert.ok(opaque(x + 1, y) || opaque(x - 1, y) || opaque(x, y + 1) || opaque(x, y - 1), `${key} NW frame ${frame}: isolated texel ${x},${y}`);
            }
        }
    });
}

test('a mixed convoy reuses livery and unfurl strips across frames', async t => {
    const { liveryStrip, riggedHullStrip } = await import('../../claudeville/src/presentation/character-mode/HarborHulls.js');
    let reads = 0;
    const previous = globalThis.document;
    t.after(() => {
        if (previous === undefined) delete globalThis.document;
        else globalThis.document = previous;
    });
    globalThis.document = { createElement: () => ({
        getContext: () => ({
            drawImage() {}, putImageData() {},
            getImageData(x, y, w, h) { reads++; return { data: new Uint8ClampedArray(w * h * 4) }; },
        }),
    }) };
    const fleet = Array.from({ length: 60 }, (_, i) => ({
        key: 'convoy-' + i, image: { width: 50, height: 10 }, frameWidth: 10, anchorY: 8,
    }));
    const draw = () => fleet.forEach((strip, i) => {
        const painted = liveryStrip(strip, '#123456', 2);
        if (i < 24) riggedHullStrip(painted, 1 + i % 4);
    });
    draw();
    assert.equal(reads, 84);
    draw();
    assert.equal(reads, 84);
});
