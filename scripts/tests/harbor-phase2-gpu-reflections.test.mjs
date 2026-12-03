// Phase 2 Track 2A — open-sea hull reflections (WebGL2 / WebGPU / Canvas
// parity), the WebGPU planar mirror's waterline foot and the 2:1 iso bow and
// stern ripple impulses.
//
// 2.1 — a reflect record may draw over painted water (coast field flag 4) or
// over the open sea past the outer shelf: off the coast lattice, or on a
// lattice cell without the water flag whose centre lies outside the outer
// shelf's tile diamond (u or v outside [-4.5, 43.5]); never above the
// horizon. Over the open sea it tints toward the open sea's own stop.
// 2.2 — `planarMirrorFoot` honours heave at every tide level (L = 0 too) and
// the bow / stern ripple impulses sit on the hull's 2:1 iso axis.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { SCENE_FRAGMENT } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';
import { assembleScene } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/index.js';
import { sceneWgsl } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/scene.js';
import { planarMirrorFoot } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';
import {
    COAST_FIELD_FLAGS,
    OCEAN_HORIZON_WORLD_Y,
    OPEN_SEA_STOPS,
    OUTER_SHELF_TILES,
    openSeaDepthAt,
    openSeaStopAt,
} from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import {
    HULL_REFLECTION_NONE,
    HULL_REFLECTION_OPEN_SEA,
    HULL_REFLECTION_WATER,
    drawHullFallback,
    hullBowOffset,
    hullGeometry,
    hullRecords,
    hullReflectionCoverage,
    hullReflectionGate,
    hullReflectionOpenSeaRgb,
    hullStrip,
} from '../../claudeville/src/presentation/character-mode/HarborHulls.js';
import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../claudeville/src/config/constants.js';

const WEBGPU_SOURCE = new URL('../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js', import.meta.url);

// The coast field's real rect (CoastBake bakeWaterFields): x in [-1536,
// 1536), y in [-144, 1392), one cell per 2x2 world px.
const RECT = Object.freeze({ x: -1536, y: -144, cols: 1536, rows: 768 });
const SHELF_LO = -0.5 - OUTER_SHELF_TILES;
const SHELF_HI = MAP_SIZE - 0.5 + OUTER_SHELF_TILES;

function tileUv(x, y) {
    return { u: y / TILE_HEIGHT + x / TILE_WIDTH, v: y / TILE_HEIGHT - x / TILE_WIDTH };
}

// A water-field stub with the bake's shape: the map diamond is land (no
// flag), the 4-tile outer shelf ring around it painted water, and every cell
// of the rect past the shelf carries no water flag (the bake's NONE class).
function makeFields({ landEverywhere = false, waterEverywhere = false } = {}) {
    const coastField = new Uint8Array(RECT.cols * RECT.rows * 2);
    for (let row = 0; row < RECT.rows; row++) {
        for (let col = 0; col < RECT.cols; col++) {
            const { u, v } = tileUv(RECT.x + col * 2 + 1, RECT.y + row * 2 + 1);
            const inMap = u >= -0.5 && v >= -0.5 && u <= MAP_SIZE - 0.5 && v <= MAP_SIZE - 0.5;
            const inShelf = u >= SHELF_LO && v >= SHELF_LO && u <= SHELF_HI && v <= SHELF_HI;
            let flags = 0;
            if (waterEverywhere || (!landEverywhere && inShelf && !inMap)) flags |= COAST_FIELD_FLAGS.water;
            coastField[(row * RECT.cols + col) * 2 + 1] = flags;
        }
    }
    return { ...RECT, coastField, revision: landEverywhere ? 'land' : waterEverywhere ? 'water' : 'shelf' };
}
const FIELDS = makeFields();

// An independent JS transliteration of the shaders' gate (GLSL
// `reflectOverOpenSea` plus the flag-4 test), over a world pixel centre.
function shaderGate(world, fields) {
    const cell = [Math.floor((world[0] - fields.x) * 0.5), Math.floor((world[1] - fields.y) * 0.5)];
    const inField = cell[0] >= 0 && cell[1] >= 0 && cell[0] < fields.cols && cell[1] < fields.rows;
    const flags = inField ? fields.coastField[(cell[1] * fields.cols + cell[0]) * 2 + 1] : 0;
    let open = false;
    if (world[1] >= OCEAN_HORIZON_WORLD_Y) {
        if (!inField) open = true;
        else if ((flags & 4) === 0) {
            const c = [Math.floor((world[0] - fields.x) * 0.5) * 2 + fields.x + 1, Math.floor((world[1] - fields.y) * 0.5) * 2 + fields.y + 1];
            const u = c[1] / 32 + c[0] / 64;
            const v = c[1] / 32 - c[0] / 64;
            open = Math.min(u, v) < -4.5 || Math.max(u, v) > 43.5;
        }
    }
    if (open) return HULL_REFLECTION_OPEN_SEA;
    if (!inField || (flags & 4) === 0) return HULL_REFLECTION_NONE;
    return HULL_REFLECTION_WATER;
}

// The pre-Phase-2 rule: painted water only.
function legacyGate(world, fields) {
    const cell = [Math.floor((world[0] - fields.x) * 0.5), Math.floor((world[1] - fields.y) * 0.5)];
    const inField = cell[0] >= 0 && cell[1] >= 0 && cell[0] < fields.cols && cell[1] < fields.rows;
    return inField && (fields.coastField[(cell[1] * fields.cols + cell[0]) * 2 + 1] & 4) !== 0;
}

function bodyOf(source, name, open = '{') {
    const at = source.indexOf(name);
    assert.ok(at >= 0, `${name} present`);
    let i = source.indexOf(open, at);
    let depth = 0;
    for (let j = i; j < source.length; j++) {
        if (source[j] === '{') depth++;
        else if (source[j] === '}' && --depth === 0) return source.slice(at, j + 1);
    }
    throw new Error(`unbalanced ${name}`);
}

// GLSL / WGSL normalised to one token stream, so the two gates compare
// expression for expression.
function normalise(src) {
    return src
        .replace(/fn reflectOverOpenSea\(world: vec2f, inField: bool, flags: u32\) -> bool/, 'REFLECT_SIG')
        .replace(/bool reflectOverOpenSea\(vec2 world, bool inField, uint flags\)/, 'REFLECT_SIG')
        .replace(/frame\.coastRect/g, 'u_coastRect')
        .replace(/\b(let|float|vec2)\s+(?=[a-z])/g, '')
        .replace(/[{}]/g, '')
        .replace(/\s+/g, ' ')
        .replace(/if \((.*?)\) return/g, 'if ($1) return')
        .trim();
}

test('2.1: GLSL and WGSL carry the same open-sea reflection gate, constants included', () => {
    const glsl = bodyOf(SCENE_FRAGMENT, 'bool reflectOverOpenSea(');
    const wgsl = bodyOf(sceneWgsl(), 'fn reflectOverOpenSea(');
    for (const src of [glsl, wgsl]) {
        assert.match(src, /world\.y < OPEN_SEA_HORIZON_Y\) \{? ?return false;/);
        assert.match(src, /if \(!inField\) \{? ?return true;/);
        assert.match(src, /\(flags & 4u\) != 0u\) \{? ?return false;/);
        assert.match(src, /floor\(\(world - (u_coastRect|frame\.coastRect)\.xy\) \* 0\.5\) \* 2\.0 \+ (u_coastRect|frame\.coastRect)\.xy \+ 1\.0/);
        assert.match(src, /c\.y \/ 32\.0 \+ c\.x \/ 64\.0/);
        assert.match(src, /c\.y \/ 32\.0 - c\.x \/ 64\.0/);
        assert.match(src, /min\(u, v\) < -4\.5 \|\| max\(u, v\) > 43\.5/);
        assert.match(src, /coastRect\.z <= 0\.0/);
    }
    assert.equal(normalise(glsl), normalise(wgsl), 'bit-identical gate expressions');
    assert.match(SCENE_FRAGMENT, new RegExp(`const float OPEN_SEA_HORIZON_Y = ${OCEAN_HORIZON_WORLD_Y.toFixed(1)};`));
    assert.match(assembleScene(), new RegExp(`const OPEN_SEA_HORIZON_Y: f32 = ${OCEAN_HORIZON_WORLD_Y.toFixed(1)};`));
});

test('2.1: both reflect paths admit the open sea and tint toward openSeaStop', () => {
    assert.match(SCENE_FRAGMENT, /bool reflectInField = coastFieldAt\(v_world, reflectSd, reflectFlags\);\s+[\s\S]{0,200}reflectOpen = reflectOverOpenSea\(v_world, reflectInField, reflectFlags\);\s+if \(!reflectOpen && \(!reflectInField \|\| \(reflectFlags & 4u\) == 0u\)\) discard;/);
    assert.match(SCENE_FRAGMENT, /vec2 reflectCell = floor\(v_world\);\s+vec3 reflectStop = reflectOpen \? seaStopRgb\(openSeaStop\(openSeaDepth\(reflectCell\), waterBayer4\(reflectCell\)\)\) : WATER_STOPS\[waterStopForSd\(reflectSd\)\];\s+albedo\.rgb = mix\(albedo\.rgb, reflectStop, 0\.38\);/);
    for (const wgsl of [sceneWgsl(), sceneWgsl(false, true), sceneWgsl(true, false)]) {
        assert.match(wgsl, /let reflectInField = coastFieldAt\(v_world, &reflectSd, &reflectFlags\);\s+[\s\S]{0,120}reflectOpen = reflectOverOpenSea\(v_world, reflectInField, reflectFlags\);\s+if \(!reflectOpen && \(!reflectInField \|\| \(reflectFlags & 4u\) == 0u\)\) \{ discard; \}/);
        assert.match(wgsl, /let reflectCell = floor\(v_world\);\s+var reflectStop = waterStopRgb\(waterStopForSd\(reflectSd\)\);\s+if \(reflectOpen\) \{ reflectStop = seaStopRgb\(openSeaStop\(openSeaDepth\(reflectCell\), waterBayer4\(reflectCell\)\)\); \}\s+albedoRgba = vec4f\(mix\(albedoRgba\.rgb, reflectStop, 0\.38\), albedoRgba\.a\);/);
    }
    // The old flag-4-only discard is gone from both.
    assert.doesNotMatch(SCENE_FRAGMENT, /if \(!coastFieldAt\(v_world, reflectSd, reflectFlags\) \|\| \(reflectFlags & 4u\) == 0u\) discard;/);
    assert.doesNotMatch(sceneWgsl(), /if \(!coastFieldAt\(v_world, &reflectSd, &reflectFlags\) \|\| \(reflectFlags & 4u\) == 0u\)/);
    // Every helper the tint reads is in the assembled modules.
    for (const name of ['float openSeaStop(', 'float openSeaDepth(', 'float waterBayer4(', 'vec3 seaStopRgb(']) assert.ok(SCENE_FRAGMENT.includes(name), name);
    const assembled = assembleScene();
    for (const name of ['fn openSeaStop(', 'fn openSeaDepth(', 'fn waterBayer4(', 'fn seaStopRgb(', 'fn reflectOverOpenSea(']) assert.ok(assembled.includes(name), name);
});

test('2.1: the JS mirror of the shader gate at the named open-sea anchors, the rect edge, land and the horizon', () => {
    const cases = [
        // [label, world px, expected, legacy-admitted]
        ['open-sea.se (inside the rect, past the shelf)', [1280, 1152], HULL_REFLECTION_OPEN_SEA, false],
        ['x = 1535 (last rect column)', [1535, 600], HULL_REFLECTION_OPEN_SEA, false],
        ['x = 1536 (first column off the rect)', [1536, 600], HULL_REFLECTION_OPEN_SEA, false],
        ['open-sea.east', [1760, 976], HULL_REFLECTION_OPEN_SEA, false],
        ['open-sea.ne', [1920, 640], HULL_REFLECTION_OPEN_SEA, false],
        ['inside land', [0, 600], HULL_REFLECTION_NONE, false],
        ['outer shelf water', [0, 1300], HULL_REFLECTION_WATER, true],
        ['above the horizon, off the rect', [2000, -150], HULL_REFLECTION_NONE, false],
        ['above the horizon, over the map column', [0, -150], HULL_REFLECTION_NONE, false],
        ['the horizon row itself', [2000, OCEAN_HORIZON_WORLD_Y], HULL_REFLECTION_OPEN_SEA, false],
    ];
    for (const [label, [x, y], expected, legacy] of cases) {
        const centre = [x + 0.5, y + 0.5];
        assert.equal(hullReflectionGate(x, y, FIELDS), expected, `${label}: Canvas gate`);
        assert.equal(shaderGate(centre, FIELDS), expected, `${label}: shader transliteration`);
        assert.equal(legacyGate(centre, FIELDS), legacy, `${label}: pre-Phase-2 rule`);
    }
    // The tile diamond the cells test: open-sea.se lies past the shelf on u.
    const se = tileUv(1281, 1153);
    assert.ok(se.u > SHELF_HI, 'open-sea.se is past the shelf diamond');
    assert.equal(SHELF_LO, -4.5);
    assert.equal(SHELF_HI, 43.5);
});

test('2.1: the gate never pops along the rect edge or the shelf diamond (Canvas == shader on a dense sweep)', () => {
    let opened = 0;
    for (let y = -160; y < 1420; y += 3) {
        for (const x of [-1600, -1537, -1536, -1535, -1400, -900, -300, 0, 300, 900, 1200, 1280, 1400, 1534, 1535, 1536, 1537, 1700]) {
            const expected = shaderGate([x + 0.5, y + 0.5], FIELDS);
            assert.equal(hullReflectionGate(x, y, FIELDS), expected, `(${x}, ${y})`);
            if (expected === HULL_REFLECTION_OPEN_SEA) opened++;
        }
        // Across x = 1535 | 1536 the open sea reads the same on both sides.
        if (y >= OCEAN_HORIZON_WORLD_Y) {
            assert.equal(hullReflectionGate(1535, y, FIELDS), hullReflectionGate(1536, y, FIELDS), `edge at row ${y}`);
            assert.equal(hullReflectionGate(-1537, y, FIELDS), hullReflectionGate(-1536, y, FIELDS), `west edge at row ${y}`);
        }
    }
    assert.ok(opened > 500);
    // A dense walk out along the SE diagonal: shelf water hands straight over
    // to open sea with no gap row.
    let last = null;
    for (let t = 0; t < 400; t++) {
        const x = 900 + t;
        const y = 1000 + (t >> 1);
        if (y >= RECT.y + RECT.rows * 2) break;
        const gate = hullReflectionGate(x, y, FIELDS);
        if (last === HULL_REFLECTION_WATER || last === HULL_REFLECTION_OPEN_SEA) {
            assert.notEqual(gate, HULL_REFLECTION_NONE, `gap at (${x}, ${y})`);
        }
        last = gate;
    }
});

test('2.1: the open-sea tint is the open sea\'s own stop at each texel', () => {
    for (const [x, y] of [[1280, 1152], [1536, 600], [1760, 976], [1920, 640], [1535, 600]]) {
        const rgb = hullReflectionOpenSeaRgb(x, y);
        assert.ok(OPEN_SEA_STOPS.includes(rgb), `(${x}, ${y}) takes an open-sea stop`);
        // The stop follows openSeaStopAt(openSeaDepthAt) for one of the 16
        // Bayer orders, never the fixed shallow reflection stop.
        const depth = openSeaDepthAt(x, y);
        const candidates = new Set([openSeaStopAt(depth, 0), openSeaStopAt(depth, 0.999)].map(stop => OPEN_SEA_STOPS[stop]));
        assert.ok(candidates.has(rgb), `(${x}, ${y}) stop within the seam`);
    }
    // Far below the horizon the sea is at its deepest stop on every texel.
    assert.equal(hullReflectionOpenSeaRgb(1920, 1300), OPEN_SEA_STOPS[OPEN_SEA_STOPS.length - 1]);
    // At the horizon it is the lighter stop 2.
    assert.equal(hullReflectionOpenSeaRgb(2000, OCEAN_HORIZON_WORLD_Y), OPEN_SEA_STOPS[2]);
});

test('2.2: planarMirrorFoot honours heave at every tide level, L = 0 included', () => {
    const strip = { image: { width: 32, height: 24 }, frameWidth: 32, anchorX: 16, anchorY: 20 };
    for (const bob of [-1, 0, 1, 2]) {
        for (const waterZ of [-2, -1, 0, 1, 2]) {
            const hull = hullRecords({ id: 'heave', strip, x: 200, y: 830, frame: 0, bob, tide: waterZ, reflect: false })
                .find(record => record.id === 'harbor:hull:heave');
            assert.equal(planarMirrorFoot(hull, waterZ), hull.y + hull.height - 1 + waterZ, `bob ${bob}, waterZ ${waterZ}`);
        }
    }
    // The regression: a heaving hull at mean tide used to fall back to its
    // level footY, opening a gap of one row per texel of heave.
    const heaving = hullRecords({ id: 'mean', strip, x: 200, y: 830, frame: 0, bob: 1, tide: 0, reflect: false })
        .find(record => record.id === 'harbor:hull:mean');
    assert.equal(heaving.footY, 830);
    assert.equal(planarMirrorFoot(heaving, 0), 829);
    // Every other record keeps its own foot.
    assert.equal(planarMirrorFoot({ id: 'prop:x', y: 10, height: 20, footY: 40 }, 0), 40);
    assert.equal(planarMirrorFoot({ id: 'prop:x', y: 10, height: 20, mirrorFootY: 33, footY: 40 }, 2), 33);
    assert.equal(planarMirrorFoot({ id: 'prop:x', y: 10, height: 20 }, 1), 30);
    // An absent water level reads as 0, never NaN.
    assert.equal(planarMirrorFoot(heaving, undefined), 829);
});

test('2.2: bowOffsetY follows the 2:1 iso diagonal for all four views', () => {
    // Screen travel per view (HarborHulls DIRECTION_ANGLES, Projection's
    // tile diagonals): se (+x, +y), sw (-x, +y), nw (-x, -y), ne (+x, -y).
    const expected = { sw: [-1, 1], se: [1, 1], nw: [-1, -1], ne: [1, -1] };
    const image = { width: 40 * 5, height: 30 };
    const assets = {
        get: () => image,
        getEntry: () => ({ frames: 5, bowFacing: 'west' }),
        getAnchor: () => [20, 26],
    };
    for (const direction of ['sw', 'se', 'nw', 'ne']) {
        const strip = hullStrip(assets, 'prop.harborShip.test', direction);
        assert.equal(strip.direction, direction);
        const bow = hullBowOffset(strip);
        assert.equal(Math.sign(bow.x), expected[direction][0], `${direction} x side`);
        assert.equal(Math.sign(bow.y), expected[direction][1], `${direction} y side`);
        assert.equal(Math.abs(bow.x), Math.round(40 * 0.30));
        assert.equal(Math.abs(bow.y), Math.round(Math.abs(bow.x) / 2));
        const hull = hullRecords({ id: `bow-${direction}`, strip, x: 300, y: 700, frame: 2, reflect: false })
            .find(record => record.id === `harbor:hull:bow-${direction}`);
        assert.equal(hull.bowOffsetX, bow.x);
        assert.equal(hull.bowOffsetY, bow.y);
        assert.equal(hull.bowOffsetY, (direction.startsWith('n') ? -1 : 1) * Math.round(Math.abs(hull.bowOffsetX) / 2));
    }
    // A strip without a direction reads as the default SW view.
    assert.deepEqual(hullBowOffset({ frameWidth: 40, bowX: -1 }), { x: -12, y: 6 });
});

test('2.2: WebGPU bow and stern ripple impulses use (bowOffsetX, bowOffsetY)', async () => {
    const source = await readFile(WEBGPU_SOURCE, 'utf8');
    assert.match(source, /const bowX = r\.bowOffsetX \|\| r\.width \* 0\.3;\s+const bowY = r\.bowOffsetY \|\| 0;\s+impulseAt\(r\.frontCornerX \+ bowX, r\.footY \+ bowY, 'boat', 3, 1, r\.id \+ ':bow'\);\s+impulseAt\(r\.frontCornerX - bowX, r\.footY - bowY, 'wake', 2, 0\.65, r\.id \+ ':stern'\);/);
    assert.doesNotMatch(source, /impulseAt\(r\.frontCornerX \+ bow, r\.footY,/);
    // planarMirrorFoot carries no `waterZ &&` guard.
    assert.doesNotMatch(source, /if \(waterZ && record\.id\?\.startsWith\('harbor:hull:'\)\)/);
});

// ─── Canvas parity ──────────────────────────────────────────────────────────

const RAW = 100;
function installCanvasMock() {
    const created = [];
    function makeCanvas() {
        const canvas = { width: 0, height: 0, _put: null };
        const ctx = {
            drawImage() {},
            getImageData(sx, sy, sw, sh) {
                const data = new Uint8ClampedArray(sw * sh * 4);
                for (let i = 0; i < data.length; i += 4) {
                    data[i] = RAW; data[i + 1] = RAW; data[i + 2] = RAW; data[i + 3] = 255;
                }
                return { width: sw, height: sh, data };
            },
            createImageData(w, h) {
                return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
            },
            putImageData(img) { canvas._put = img; },
        };
        canvas.getContext = () => ctx;
        created.push(canvas);
        return canvas;
    }
    const previous = globalThis.document;
    globalThis.document = { createElement: () => makeCanvas() };
    return { created, restore: () => { globalThis.document = previous; } };
}

function recordingCtx() {
    const draws = [];
    return {
        draws,
        globalAlpha: 1,
        save() {},
        restore() {},
        drawImage(image, ...args) { draws.push({ image, args }); },
    };
}

let stripSeq = 0;
function canvasStrip() {
    stripSeq++;
    const image = { width: 24 * 5, height: 20, id: `img-${stripSeq}` };
    return { spriteId: `test.hull.${stripSeq}`, key: `test.hull.${stripSeq}@sw`, image, frameWidth: 24, frameHeight: 20, frameOffset: 0, anchorX: 12, anchorY: 16, bowX: -1, direction: 'sw' };
}

function reflectionDraws(ctx, strip) {
    // Everything drawn except the hull itself (5-arg/9-arg sourced blit).
    return ctx.draws.filter(draw => draw.image !== strip.image && draw.args.length === 2);
}

test('2.1 Canvas: drawHullFallback draws the cached reflection over painted water, nothing over land', () => {
    const mock = installCanvasMock();
    try {
        const water = makeFields({ waterEverywhere: true });
        const land = makeFields({ landEverywhere: true });
        const strip = canvasStrip();
        const pose = { id: 'w', strip, frame: 2, x: 0, y: 600, bob: 0, alpha: 1, wake: null, collar: false };
        const g = hullGeometry(pose);
        const ry = g.reflectY + g.reflectHeight;
        assert.equal(hullReflectionCoverage(g.x, ry, g.width, g.reflectHeight, water), 'water');
        const ctxWater = recordingCtx();
        drawHullFallback(ctxWater, pose, { waterFields: water });
        const [reflection] = reflectionDraws(ctxWater, strip);
        assert.ok(reflection, 'reflection drawn over water');
        assert.deepEqual(reflection.args, [g.x, ry]);
        // The shallow-stop tint, unchanged: 38 % toward shallowWater[1].
        const px = reflection.image._put.data;
        assert.ok(px[3] > 0);

        assert.equal(hullReflectionCoverage(g.x, ry, g.width, g.reflectHeight, land), 'none');
        const ctxLand = recordingCtx();
        drawHullFallback(ctxLand, pose, { waterFields: land });
        assert.equal(reflectionDraws(ctxLand, strip).length, 0, 'no reflection on a land cell');
        assert.ok(ctxLand.draws.some(draw => draw.image === strip.image), 'the hull still draws');

        // No fields handed in: the old behaviour below the horizon.
        const ctxBare = recordingCtx();
        drawHullFallback(ctxBare, pose);
        assert.equal(reflectionDraws(ctxBare, strip).length, 1);
    } finally {
        mock.restore();
    }
});

test('2.1 Canvas: past the outer shelf the reflection draws, tinted toward the open sea\'s stop', () => {
    const mock = installCanvasMock();
    try {
        const strip = canvasStrip();
        // open-sea.se: inside the coast rect, past the shelf, no water flag.
        const pose = { id: 'se', strip, frame: 2, x: 1280, y: 1140, bob: 0, alpha: 1, wake: null, collar: false };
        const g = hullGeometry(pose);
        const ry = g.reflectY + g.reflectHeight;
        assert.equal(hullReflectionCoverage(g.x, ry, g.width, g.reflectHeight, FIELDS), 'mixed');
        const ctx = recordingCtx();
        drawHullFallback(ctx, pose, { waterFields: FIELDS });
        const [reflection] = reflectionDraws(ctx, strip);
        assert.ok(reflection, 'open-sea reflection drawn');
        assert.deepEqual(reflection.args, [g.x, ry]);
        const { data, width } = reflection.image._put;
        let checked = 0;
        for (let r = 0; r < g.reflectHeight; r++) {
            for (let x = 0; x < width; x++) {
                const i = (r * width + x) * 4;
                if (data[i + 3] === 0) continue;
                assert.equal(hullReflectionGate(g.x + x, ry + r, FIELDS), HULL_REFLECTION_OPEN_SEA);
                const stop = hullReflectionOpenSeaRgb(g.x + x, ry + r);
                for (let c = 0; c < 3; c++) assert.equal(data[i + c], Math.round(RAW + (stop[c] - RAW) * 0.38));
                checked++;
            }
        }
        assert.ok(checked > 100, `checked ${checked} open-sea texels`);
    } finally {
        mock.restore();
    }
});

test('2.1 Canvas: rows above the horizon and land cells stay clear in a mixed reflection', () => {
    const mock = installCanvasMock();
    try {
        const strip = canvasStrip();
        // Off the rect, the reflection straddling the horizon row.
        const pose = { id: 'hz', strip, frame: 2, x: 2000, y: OCEAN_HORIZON_WORLD_Y - 8, bob: 0, alpha: 1, wake: null, collar: false };
        const g = hullGeometry(pose);
        const ry = g.reflectY + g.reflectHeight;
        assert.ok(ry < OCEAN_HORIZON_WORLD_Y && ry + g.reflectHeight > OCEAN_HORIZON_WORLD_Y);
        const ctx = recordingCtx();
        drawHullFallback(ctx, pose, { waterFields: FIELDS });
        const [reflection] = reflectionDraws(ctx, strip);
        const { data, width } = reflection.image._put;
        let above = 0;
        let below = 0;
        for (let r = 0; r < g.reflectHeight; r++) {
            for (let x = 0; x < width; x++) {
                const alpha = data[(r * width + x) * 4 + 3];
                if (ry + r < OCEAN_HORIZON_WORLD_Y) {
                    assert.equal(alpha, 0, `row ${ry + r} above the horizon`);
                    above++;
                } else if (alpha > 0) below++;
            }
        }
        assert.ok(above > 0 && below > 0);

        // The map's land edge: a hull on the shelf whose reflection reaches
        // land keeps only its water texels.
        const shore = { id: 'shore', strip: canvasStrip(), frame: 2, x: 0, y: 1250, bob: 0, alpha: 1, wake: null, collar: false };
        const sg = hullGeometry(shore);
        const sry = sg.reflectY + sg.reflectHeight;
        const sctx = recordingCtx();
        drawHullFallback(sctx, shore, { waterFields: FIELDS });
        const [shoreReflection] = reflectionDraws(sctx, shore.strip);
        const put = shoreReflection.image._put;
        let clear = 0;
        let kept = 0;
        for (let r = 0; r < sg.reflectHeight; r++) {
            for (let x = 0; x < put.width; x++) {
                const gate = hullReflectionGate(sg.x + x, sry + r, FIELDS);
                const alpha = put.data[(r * put.width + x) * 4 + 3];
                if (gate === HULL_REFLECTION_NONE) { assert.equal(alpha, 0); clear++; } else if (alpha > 0) kept++;
            }
        }
        assert.ok(clear > 0 && kept > 0, `clear ${clear}, kept ${kept}`);
    } finally {
        mock.restore();
    }
});
