import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { drawGroundMarks, releaseGroundMarkCaches, resolveGroundMarks } from '../../claudeville/src/presentation/character-mode/AgentGroundMarks.js';
import { Compositor } from '../../claudeville/src/presentation/character-mode/Compositor.js';
import { CouncilRibbon, drawCouncilScrim } from '../../claudeville/src/presentation/character-mode/CouncilRibbon.js';
import { setFrameCastLighting, setFramePointCastLights } from '../../claudeville/src/presentation/character-mode/RakingLight.js';

const CELL = 92;
const SHEET = { w: CELL * 8, h: CELL * 10 };
const originalDocument = globalThis.document;
let created = [];

// Counts every backing-store assignment; getImageData serves the last drawn
// image's `pixels`, putImageData keeps a copy.
function fakeCanvas() {
    let width = 300;
    let height = 150;
    const canvas = { resizes: 0, puts: 0, pixels: null };
    Object.defineProperty(canvas, 'width', { get: () => width, set: value => { width = value; canvas.resizes++; } });
    Object.defineProperty(canvas, 'height', { get: () => height, set: value => { height = value; canvas.resizes++; } });
    const ctx = {
        save() {}, restore() {}, setTransform() {}, clearRect() {}, fillRect() {},
        drawImage(image) { canvas.pixels = image.pixels || canvas.pixels; },
        createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        getImageData: (x, y, w, h) => ({ data: canvas.pixels || new Uint8ClampedArray(w * h * 4) }),
        putImageData(image) { canvas.puts++; canvas.pixels = image.data.slice(); },
    };
    canvas.getContext = () => ctx;
    created.push(canvas);
    return canvas;
}

before(() => { globalThis.document = { createElement: fakeCanvas }; });
after(() => {
    if (originalDocument) globalThis.document = originalDocument;
    else delete globalThis.document;
});
afterEach(() => {
    created = [];
    setFrameCastLighting(null);
    setFramePointCastLights([], 0);
    releaseGroundMarkCaches();
});

// Soft-edged heads at a different height and column per facing.
function sheetPixels() {
    const pixels = new Uint8ClampedArray(SHEET.w * SHEET.h * 4).fill(200);
    for (let i = 3; i < pixels.length; i += 4) pixels[i] = 0;
    for (let row = 0; row < 10; row++) {
        for (let col = 0; col < 8; col++) {
            for (let y = 12 + col; y < 80; y++) {
                for (let x = 30 + col; x < 58 - row; x++) {
                    pixels[((row * CELL + y) * SHEET.w + col * CELL + x) * 4 + 3] = (x * 37 + y * 11) % 256;
                }
            }
        }
    }
    return pixels;
}

function compositor() {
    const pixels = sheetPixels();
    const images = new Map();
    return new Compositor({
        palettes: { claude: { trim: ['#aa8844'] } },
        get(id) {
            if (!images.has(id)) images.set(id, { id, pixels: id.startsWith('overlay.') ? null : pixels });
            return images.get(id);
        },
        getDims: id => (id.startsWith('overlay.') ? { w: 32, h: 24 } : SHEET),
        getAnchor: () => [16, 18],
    });
}

test('the base alpha mask takes a quarter of the bytes and matches heads exactly like RGBA', () => {
    const comp = compositor();
    const pixels = sheetPixels();
    const sheet = comp._baseSheetAlpha('agent.claude.mythos');
    assert.ok(sheet.data instanceof Uint8Array);
    assert.equal(sheet.data.byteLength * 4, pixels.byteLength);
    assert.ok(sheet.data.every((alpha, i) => alpha === pixels[i * 4 + 3]));
    assert.equal(comp._baseSheetAlpha('agent.claude.mythos'), sheet, 'read once per sprite');
    assert.deepEqual(created.map(c => [c.width, c.height]), [[0, 0]], 'the readback canvas is released');

    const rgba = { data: pixels, width: SHEET.w };
    for (const columns of [null, [37, 54]]) {
        const templates = comp._headTemplates(sheet, CELL, columns);
        assert.ok(templates.every(t => t?.mask.some(Boolean)));
        assert.deepEqual(templates, comp._headTemplates(rgba, CELL, columns));
    }
    comp.dispose();
});

test('releaseCache and dispose empty the hat and alpha caches and free the hat canvases', () => {
    const comp = compositor();
    for (const release of ['releaseCache', 'dispose']) {
        created = [];
        const stamps = [false, true].map(back => comp.accessoryImage('effortMax', 'claude', back));
        assert.equal(created.filter(c => c.width > 0).length, 2, 'only the requested facing of each bake stays');
        assert.ok(stamps.every(s => s.image.width === 32));
        comp._baseSheetAlpha('agent.claude.mythos');
        assert.equal(comp._hatImages.size, 2);
        assert.equal(comp._baseAlphaCache.size, 1);
        const sheet = fakeCanvas();
        sheet.width = 8;
        comp.cache.set('shared', sheet);

        comp[release]();
        assert.equal(comp._hatImages.size, 0);
        assert.equal(comp._baseAlphaCache.size, 0);
        assert.ok(stamps.every(s => s.image.width === 0 && s.image.height === 0));
        assert.equal(sheet.width, 8, 'composed sheets are shared, so their pixels survive');
    }
});

test('an evicted hat stamp frees its canvas', () => {
    const comp = compositor();
    const first = comp.accessoryImage('hat0', 'claude', false);
    for (let i = 1; i <= 128; i++) comp.accessoryImage(`hat${i}`, 'claude', false);
    assert.equal(comp._hatImages.size, 128);
    assert.equal(first.image.width, 0);
    comp.dispose();
});

test('dismissing the council ribbon drops the scrim backing store and the next focus rebuilds it', () => {
    const viewport = { width: 1920, height: 1080 };
    const draw = () => {
        created = [];
        const ctx = fakeCanvas().getContext();
        assert.equal(drawCouncilScrim(ctx, viewport, [], false, { dpr: 2 }).drawn, true);
        return created[1];
    };
    const ribbon = new CouncilRibbon({ publishBox() {} });
    for (const dismiss of [() => ribbon.clear(), () => ribbon.dispose(), () => ribbon.setSquad({ lead: null })]) {
        const scrim = draw();
        assert.equal(scrim.width * scrim.height * 4, 33_177_600);
        assert.equal(draw(), undefined, 'reused while the ribbon stays up');
        dismiss();
        assert.equal(scrim.width, 0);
        assert.equal(scrim.height, 0);
    }
});

const night = { key: 'night', rake: 0 };
function castFrame(frame, owner = {}, memo = null) {
    const angle = frame / 7;
    const d = 20 + (frame * 13) % 150;
    setFrameCastLighting(night);
    setFramePointCastLights([{
        id: 'lamp', x: -d * Math.cos(angle), y: -d * Math.sin(angle) / 2, radius: 200, intensity: 1, role: 'fixture',
    }], 1);
    return resolveGroundMarks({ x: 0, y: -1, contentWidth: 18 + (frame * 5) % 30, owner, memo });
}

test('pooled lamp casts never resize their canvas and leave no stale texels', () => {
    const casts = new Set();
    const contents = new Set();
    for (let frame = 0; frame < 400; frame++) {
        const cast = castFrame(frame).find(m => m.kind === 'cast')?.stamp;
        if (!cast) continue;
        casts.add(cast);
        const { __cvContentWidth: w, __cvContentHeight: h, width, pixels } = cast;
        contents.add(`${w}x${h}`);
        assert.ok(w <= width && h <= cast.height);
        for (let i = 3; i < pixels.length; i += 4) {
            const texel = i >> 2;
            if (texel % width >= w || Math.floor(texel / width) >= h) assert.equal(pixels[i], 0);
        }
    }
    assert.equal(casts.size, 32);
    assert.ok(contents.size > 100, `${contents.size} cast sizes`);
    for (const cast of casts) {
        assert.ok(cast.puts > 1, 'the slot was rewritten');
        assert.equal(cast.resizes, 2, 'width and height are set once, at creation');
    }
});

test('Canvas draws only the filled part of a pooled cast', () => {
    const marks = castFrame(3);
    const calls = [];
    drawGroundMarks({ drawImage: (...args) => calls.push(args) }, marks);
    const cast = marks.find(m => m.kind === 'cast');
    const { __cvContentWidth: w, __cvContentHeight: h } = cast.stamp;
    assert.deepEqual(calls[0].slice(1), [marks[0].x, marks[0].y]);
    assert.deepEqual(calls[1].slice(1), [0, 0, w, h, cast.x, cast.y, w, h]);
});

test('the ground memo is updated in place, and a cache release rebuilds the pool', () => {
    const owner = {};
    const memo = {};
    owner._groundMarks = castFrame(1, owner, memo);
    const keys = Object.keys(memo);
    assert.equal(castFrame(1, owner, memo), owner._groundMarks, 'an unchanged frame reuses its marks');
    const moved = castFrame(2, owner, memo);
    assert.notEqual(moved, owner._groundMarks);
    assert.equal(memo.trail, moved[1].stamp);
    assert.deepEqual(Object.keys(memo), keys);

    owner._groundMarks = moved;
    releaseGroundMarkCaches();
    const rebuilt = castFrame(2, owner, memo);
    assert.notEqual(rebuilt[0].stamp, moved[0].stamp);
    assert.notEqual(rebuilt[1].stamp, moved[1].stamp);
    assert.ok(moved.every(m => m.stamp.width > 0), 'marks held by an overlapping renderer stay drawable');
});
