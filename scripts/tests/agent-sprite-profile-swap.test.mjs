import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { layoutAttentionPlates } from '../../claudeville/src/presentation/character-mode/AttentionPlates.js';
import { Compositor } from '../../claudeville/src/presentation/character-mode/Compositor.js';
import { SpriteSheet } from '../../claudeville/src/presentation/character-mode/SpriteSheet.js';
import { getModelVisualIdentity } from '../../claudeville/src/presentation/shared/ModelVisualIdentity.js';
import { AssetManager } from '../../claudeville/src/presentation/character-mode/AssetManager.js';

// CPU raster stand-in: copies real source texels for alpha/geometry scans and
// rejects the browser's invalid-source case. Decorative painting is irrelevant.
function canvas(width = 0, height = 0) {
    const result = { width, height, pixels: null, sample: null };
    const ctx = {
        canvas: result, globalAlpha: 1,
        drawImage(source, ...args) {
            assert.ok(source?.width > 0 && source?.height > 0, 'drawImage needs a live source');
            const [sx, sy, sw, sh, dx, dy, dw, dh] = args.length === 8
                ? args : [0, 0, source.width, source.height, args[0] || 0, args[1] || 0, source.width, source.height];
            result.sample = (x, y) => {
                if (x < dx || y < dy || x >= dx + dw || y >= dy + dh) return [0, 0, 0, 0];
                const px = sx + Math.floor((x - dx) * sw / dw);
                const py = sy + Math.floor((y - dy) * sh / dh);
                if (source.pixels) return source.pixels.subarray((py * source.width + px) * 4, (py * source.width + px) * 4 + 4);
                return source.sample?.(px, py) || [0, 0, 0, 0];
            };
            result.pixels = null;
        },
        getImageData(x, y, w, h) {
            const data = new Uint8ClampedArray(w * h * 4);
            for (let iy = 0; iy < h; iy++) for (let ix = 0; ix < w; ix++) {
                const px = x + ix, py = y + iy;
                const pixel = result.pixels
                    ? result.pixels.subarray((py * result.width + px) * 4, (py * result.width + px) * 4 + 4)
                    : result.sample?.(px, py) || [0, 0, 0, 0];
                data.set(pixel, (iy * w + ix) * 4);
            }
            return { data, width: w, height: h };
        },
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
        putImageData(image) { result.pixels = image.data.slice(); result.sample = null; },
        measureText(text) { return { width: String(text).length * 6 }; },
        save() {}, restore() {}, fillRect() {}, clearRect() {}, translate() {}, scale() {},
        beginPath() {}, rect() {}, clip() {}, fillText() {}, strokeRect() {},
    };
    result.getContext = () => ctx;
    return result;
}

function installRaster(t) {
    const previousDocument = globalThis.document;
    const previousImageData = globalThis.ImageData;
    globalThis.document = { createElement: () => canvas() };
    globalThis.ImageData = class {
        constructor(data, width, height) { Object.assign(this, { data, width, height }); }
    };
    t.after(() => { globalThis.document = previousDocument; globalThis.ImageData = previousImageData; });
}

function bodySource({ minX, minY, maxX, maxY }) {
    const source = canvas(736, 920);
    source.sample = (x, y) => {
        x %= 92; y %= 92;
        return x >= minX && x <= maxX && y >= minY && y <= maxY
            ? [80, 100, 120, 255] : [0, 0, 0, 0];
    };
    return source;
}

function sprite(compositor, id = 'profile-swap') {
    const agent = { id, name: 'Swap', status: 'idle', provider: 'claude', model: 'claude-sonnet-4-6', position: { tileX: 10, tileY: 10 } };
    const result = new AgentSprite(agent, { compositor });
    result.gpuWorldEnabled = true;
    result.motionScale = 0;
    return result;
}

test('moving bodies, hit boxes and pre-draw beacons share the FX grid across scale changes', t => {
    installRaster(t);
    const source = bodySource({ minX: 22, minY: 10, maxX: 65, maxY: 80 });
    const s = sprite({ spriteFor: () => source });
    t.after(() => s.releaseRenderResources());
    const ctx = canvas(1200, 900).getContext('2d');
    s.agent.status = AgentStatus.WAITING_ON_USER;
    s.getBridgeLift = () => 4;
    s.moving = true;
    s.x = 180.42;
    s.y = 190.59;
    s.draw(ctx, 2);
    const box = { ...s._bodyBox };
    assert.ok(box.left < 0 && box.top < 0 && box.right > 0);
    for (const dpr of [1, 2]) for (const zoom of [2, 3]) for (const divisor of [1, zoom, 1]) {
        ctx.canvas._claudeVilleDpr = dpr;
        s.setGpuWorldEnabled(true, divisor === 1 ? undefined : divisor);
        s.x += 0.13;
        s.y -= 0.17;
        const camera = { zoom, worldToScreen: (x, y) => ({ x: x * zoom, y: y * zoom }) };
        const layout = layoutAttentionPlates(ctx, { sprites: [s], camera, viewport: ctx.canvas, now: 1000 });
        s.draw(ctx, zoom);
        const k = zoom * dpr / divisor;
        const x = Math.round(s.x * k) / k;
        const y = Math.round((s.y - 4) * k) / k;
        assert.deepEqual([s._bodyFxDivisor, s._placeDpr, s._placeX, s._placeY], [divisor, dpr / divisor, x, y]);
        for (const side of ['top', 'left', 'bottom', 'right']) assert.ok(Math.abs(s._bodyBox[side] - box[side]) < 1e-6);
        const beacon = layout.beacons[0];
        assert.equal((beacon.left + beacon.right) / 2, Math.round(x * zoom));
        assert.equal(beacon.bottom, Math.round((y + box.top) * zoom) - 2);
        assert.equal(s.hitTest(x + box.left - 2.99, y), true);
        assert.equal(s.hitTest(x + box.left - 3.01, y), false);
        assert.equal(s.hitTest(x, y + box.top - 2.99), true);
        assert.equal(s.hitTest(x, y + box.top - 3.01), false);
    }
});

test('a delayed profile sheet preserves body and label geometry until the ready generation commits', t => {
    installRaster(t);
    const oldBounds = { minX: 22, minY: 10, maxX: 65, maxY: 80 };
    const newBounds = { minX: 16, minY: 5, maxX: 73, maxY: 85 };
    const oldSource = bodySource(oldBounds), nextSource = bodySource(newBounds);
    const oldId = getModelVisualIdentity('claude-sonnet-4-6', undefined, 'claude').spriteId;
    const sheets = new Map([[oldId, oldSource]]);
    const s = sprite({ spriteFor: id => sheets.get(id) || null });
    t.after(() => s.releaseRenderResources());
    const ctx = canvas(100, 100).getContext('2d');
    s.draw(ctx);
    const oldSheet = s.spriteSheet, oldKey = s._spriteProfileKey;
    const oldBox = { ...s._bodyBox }, oldLabelTop = s.identityLabelTopPx();
    assert.deepEqual(s._getCellContentBounds(oldSheet.cell('idle', s.direction, 0)), oldBounds);
    s.agent.model = 'claude-opus-4-6';
    for (let frame = 0; frame < 4; frame++) {
        s.draw(ctx);
        assert.equal(s.spriteCanvas, oldSource);
        assert.equal(s.spriteSheet, oldSheet);
        assert.equal(s._spriteProfileKey, oldKey);
        assert.deepEqual(s._bodyBox, oldBox);
        assert.equal(s._stableContentWidth(), 44);
        assert.equal(s.identityLabelTopPx(), oldLabelTop);
        assert.equal(s._gpuFrameRecord.source, oldSource);
        assert.equal(s._gpuFrameRecord.textureKey, `agent-sheet:${oldKey}`);
    }
    const nextId = getModelVisualIdentity(s.agent.model, undefined, 'claude', s.agent.id).spriteId;
    sheets.set(nextId, nextSource);
    s.draw(ctx);
    assert.equal(s.spriteCanvas, nextSource);
    assert.equal(s.spriteSheet.image, nextSource);
    assert.notEqual(s._spriteProfileKey, oldKey);
    assert.deepEqual(s._getCellContentBounds(s.spriteSheet.cell('idle', s.direction, 0)), newBounds);
    assert.equal(s._stableContentWidth(), 58);
    assert.deepEqual(s._stableFootAnchor(s.direction), { cx2: 89, maxY: 85 });
    assert.notDeepEqual(s._bodyBox, oldBox);
    assert.equal(s._gpuFrameRecord.source, nextSource);
});

test('a first pending sheet retains default body/identity geometry and retries once ready', t => {
    installRaster(t);
    let ready = null;
    const s = sprite({ spriteFor: () => ready }, 'first-pending');
    t.after(() => s.releaseRenderResources());
    const before = s.identityLabelTopPx();
    const width = s._stableContentWidth();
    const ctx = canvas(100, 100).getContext('2d');
    s.draw(ctx);
    assert.equal(s.spriteCanvas, null);
    assert.equal(s.spriteSheet, null);
    assert.equal(s._stableContentWidth(), width);
    assert.equal(s.identityLabelTopPx(), before);
    ready = bodySource({ minX: 20, minY: 8, maxX: 60, maxY: 82 });
    s.draw(ctx);
    assert.equal(s.spriteCanvas, ready);
    assert.equal(s._stableContentWidth(), 41);
});

test('draw profiles are reused only for the same agent and asset inputs', t => {
    installRaster(t);
    const before = bodySource({ minX: 24, minY: 11, maxX: 65, maxY: 80 });
    const after = bodySource({ minX: 16, minY: 9, maxX: 73, maxY: 82 });
    const s = sprite({ spriteFor: () => before }, 'cache-first');
    t.after(() => s.releaseRenderResources());
    const ctx = canvas(100, 100).getContext('2d');
    s.draw(ctx);
    assert.equal(s.spriteCanvas, before);
    const first = s._resolveDrawProfile();
    s.draw(ctx);
    assert.equal(s._resolveDrawProfile(), first);
    for (const [key, value] of [
        ['id', 'cache-second'], ['teamName', 'Other team'], ['agentColor', 'blue'],
        ['effort', 'high'], ['model', 'claude-opus-4-6'], ['provider', 'codex'],
    ]) {
        const previous = s._resolveDrawProfile();
        s.agent[key] = value;
        const changed = s._resolveDrawProfile();
        assert.notEqual(changed, previous, key);
        assert.deepEqual(changed.identity, getModelVisualIdentity(s.agent.model, s.agent.effort, s.agent.provider, s.agent.id));
    }
    s.agent.provider = 'claude';
    s.draw(ctx);
    const oldProfileKey = s._spriteProfileKey;
    const previous = s._resolveDrawProfile();
    s.compositor = { spriteFor: () => after };
    assert.notEqual(s._resolveDrawProfile(), previous);
    s.draw(ctx);
    assert.equal(s._spriteProfileKey, oldProfileKey);
    assert.equal(s.spriteCanvas, after);
    const withCompositor = s._resolveDrawProfile();
    s.assets = {};
    assert.notEqual(s._resolveDrawProfile(), withCompositor);
    s.compositor.assets = { getEntry: () => ({ headCovered: true }) };
    assert.equal(s._resolveDrawProfile().headCovered, true);
});

test('handoff acknowledgement follows the pinned motion clock even when it starts at zero', t => {
    installRaster(t);
    const source = bodySource({ minX: 22, minY: 10, maxX: 65, maxY: 80 });
    const s = sprite({ spriteFor: () => source }, 'handoff-clock');
    t.after(() => s.releaseRenderResources());
    const ctx = canvas(100, 100).getContext('2d');
    s.setMotionScale(1);
    s._motionTimeMs = 0;
    s.setHandoffAck(true);
    assert.equal(s._handoffAckStart, 0);
    s.draw(ctx);
    const restY = s._gpuFrameRecord.y;
    s._motionTimeMs = 90;
    s.draw(ctx);
    assert.equal(s._gpuFrameRecord.y, restY - 2);
    s.draw(ctx);
    assert.equal(s._gpuFrameRecord.y, restY - 2);
    s._motionTimeMs = 180;
    s.draw(ctx);
    assert.equal(s._gpuFrameRecord.y, restY);
    assert.equal(s._handoffAckStart, null);
    s.setHandoffAck(true);
    s.setMotionScale(0);
    s.setHandoffAck(true);
    assert.equal(s._handoffAckStart, null);
});

test('bounds and facing anchors share immutable sheet metadata without sharing placement', t => {
    installRaster(t);
    const bounds = { minX: 19, minY: 7, maxX: 69, maxY: 84 };
    const source = bodySource(bounds);
    const a = sprite(null, 'bounds-a'), b = sprite(null, 'bounds-b');
    for (const s of [a, b]) { s.spriteCanvas = source; s.spriteSheet = new SpriteSheet(source); }
    t.after(() => { a.releaseRenderResources(); b.releaseRenderResources(); });
    for (let direction = 0; direction < 8; direction++) {
        const cell = a.spriteSheet.cell('idle', direction, 0);
        assert.deepEqual(a._getCellContentBounds(cell), bounds);
        assert.equal(a._getCellContentBounds(cell), b._getCellContentBounds(cell));
        assert.deepEqual(a._stableFootAnchor(direction), { cx2: 88, maxY: 84 });
        assert.equal(a._stableFootAnchor(direction), b._stableFootAnchor(direction));
    }
    a._setBodyBox(10, 20, -15, -60, 36, 25);
    b._setBodyBox(30, 40, 12, -20, 63, 45);
    assert.notDeepEqual(a._bodyBox, b._bodyBox);
    a.releaseRenderResources();
    assert.deepEqual(b._getCellContentBounds(b.spriteSheet.cell('idle', 0, 0)), bounds);
});

test('packed geometry reuses sidecar sources across frame keys and replaces regenerated sources', t => {
    installRaster(t);
    AgentSprite.releaseSharedCaches();
    t.after(() => AgentSprite.releaseSharedCaches());
    const material = canvas(2, 1), occluder = canvas(2, 1);
    material.pixels = new Uint8ClampedArray([3, 0, 0, 255, 7, 0, 0, 0]);
    occluder.pixels = new Uint8ClampedArray([40, 90, 0, 255, 80, 0, 0, 255]);
    const assets = new AssetManager({ materialAssets: true });
    assets.assetVersion = 'one';
    t.after(() => assets.dispose());
    const id = 'agent.claude.opus';
    assets.companions.get('material').set(id, material);
    assets.companions.get('occluder').set(id, occluder);
    const host = { assets };
    const pack = (m, o) => AgentSprite.prototype._packedGeometrySource.call(host, m, o);
    const mOnly = pack(material, null), both = pack(material, occluder), oOnly = pack(null, occluder);
    assert.deepEqual([...mOnly.pixels], [3, 0, 0, 255, 0, 0, 0, 0]);
    assert.deepEqual([...both.pixels], [3, 40, 90, 255, 255, 80, 1, 255]);
    assert.deepEqual([...oOnly.pixels], [255, 40, 90, 255, 255, 80, 1, 255]);
    for (let frame = 0; frame < 8; frame++) {
        const resolved = assets.resolveMaterialChannels(id, `walk/s/${frame}`);
        assert.equal(pack(resolved.material, resolved.occluder), both);
        assert.equal(pack(material, null), mOnly);
        assert.equal(pack(material, occluder), both);
        assert.equal(pack(null, occluder), oOnly);
    }
    assert.equal(pack(null, null), null);
    assets.assetVersion = 'two';
    assert.equal(pack(material, occluder), both);
    const regeneratedMaterial = canvas(2, 1), regeneratedOccluder = canvas(2, 1);
    regeneratedMaterial.pixels = material.pixels.slice();
    regeneratedOccluder.pixels = occluder.pixels.slice();
    assert.notEqual(pack(regeneratedMaterial, occluder), both);
    assert.notEqual(pack(material, regeneratedOccluder), both);
    const regenerated = pack(regeneratedMaterial, regeneratedOccluder);
    assert.notEqual(regenerated, both);
    assert.deepEqual(regenerated.pixels, both.pixels);
    assert.equal(pack(regeneratedMaterial, regeneratedOccluder), regenerated);
});

test('new compositor registration reuses live composed pixels but not changed source generations', t => {
    installRaster(t);
    const base = canvas(8, 10);
    base.sample = () => [100, 100, 100, 255];
    let current = base;
    const assets = {
        assetVersion: 'one', palettes: { claude: { trim: ['#808080'] } },
        get: () => current, getDims: () => ({ w: 8, h: 10 }),
        getEntry: () => ({ paletteSource: { robe: '#646464' } }),
    };
    const a = new Compositor(assets), first = a.spriteFor('agent.claude.sonnet', 'claude', 1, null);
    const b = new Compositor(assets), reused = b.spriteFor('agent.claude.sonnet', 'claude', 1, null);
    assert.equal(reused, first);
    assert.deepEqual([...reused.pixels.subarray(0, 4)], [110, 110, 110, 255]);
    a.dispose();
    assert.deepEqual([...b.spriteFor('agent.claude.sonnet', 'claude', 1, null).pixels.subarray(0, 4)], [110, 110, 110, 255]);
    current = canvas(8, 10); current.sample = () => [50, 50, 50, 255];
    const c = new Compositor(assets), replaced = c.spriteFor('agent.claude.sonnet', 'claude', 1, null);
    assert.notEqual(replaced, first);
    assert.deepEqual([...replaced.pixels.subarray(0, 4)], [50, 50, 50, 255]);
    t.after(() => { a.dispose(); b.dispose(); c.dispose(); });
});

test('a re-baked sheet inherits measured bounds by content generation, bounded per generation', t => {
    installRaster(t);
    // Count only the scratch canvases the cell scan allocates.
    let created = 0;
    const stubs = globalThis.document;
    globalThis.document = { createElement: tag => { created++; return canvas(); } };
    t.after(() => { globalThis.document = stubs; AgentSprite.releaseSharedCaches(); });

    const bounds = { minX: 19, minY: 7, maxX: 69, maxY: 84 };
    const s = sprite(null, 're-baked');
    s.assets = { assetVersion: 'v1' };
    const commit = (source, profileKey) => {
        s.spriteCanvas = source;
        s.spriteSheet = new SpriteSheet(source);
        s._spriteProfileKey = profileKey;
        s._cellBoundsCache.clear();
    };
    const cellsOf = source => Array.from({ length: 3 }, (_, direction) => new SpriteSheet(source).cell('idle', direction, 0));
    const measure = source => cellsOf(source).map(cell => s._getCellContentBounds(cell));

    commit(bodySource(bounds), 'profile|one');
    const firstPass = measure(s.spriteCanvas);
    const firstCanvases = created;
    assert.equal(firstCanvases, 3, 'each unmeasured cell scans once');
    firstPass.forEach(b => assert.deepEqual(b, bounds));

    // A re-baked sheet (fresh canvas object, identical pixels) keeps its
    // generation: the commit clears the instance cache, but the shared
    // metadata answers by content, so no cell re-scans.
    commit(bodySource(bounds), 'profile|one');
    const rebaked = measure(s.spriteCanvas);
    assert.equal(created, firstCanvases, 'identical generation never re-measures');
    rebaked.forEach(b => assert.deepEqual(b, bounds));

    // A new generation (profile or asset version) re-measures every cell.
    commit(bodySource(bounds), 'profile|two');
    measure(s.spriteCanvas);
    assert.equal(created, firstCanvases + 3, 'a new profile generation re-measures');
    commit(bodySource(bounds), 'profile|two');
    s.assets = { assetVersion: 'v2' };
    s._cellBoundsCache.clear();
    measure(s.spriteCanvas);
    assert.equal(created, firstCanvases + 6, 'a new asset version re-measures');

    // The shared metadata stays bounded: enough later generations push the
    // first one out, and it measures again on its next use.
    for (let generation = 0; generation < 60; generation++) {
        commit(bodySource(bounds), `profile|fill|${generation}`);
        measure(s.spriteCanvas);
    }
    commit(bodySource(bounds), 'profile|one');
    measure(s.spriteCanvas);
    assert.ok(created > firstCanvases + 6, 'an evicted generation re-measures');
});

test('a sheet composed from replaced sources re-measures even when assetVersion holds still', t => {
    installRaster(t);
    AgentSprite.releaseSharedCaches();
    t.after(() => AgentSprite.releaseSharedCaches());
    const oldBounds = { minX: 22, minY: 10, maxX: 65, maxY: 80 };
    const newBounds = { minX: 16, minY: 5, maxX: 73, maxY: 85 };
    let current = bodySource(oldBounds);
    const assets = {
        assetVersion: 'same-version', palettes: {},
        get: id => (id.startsWith('agent.') ? current : null),
        getDims: () => ({ w: current.width, h: current.height }),
        getEntry: () => ({ headCovered: true }),
    };
    const ctx = canvas(100, 100).getContext('2d');
    const compositorA = new Compositor(assets);
    const a = sprite(compositorA, 'replaced-source');
    a.assets = assets;
    a.draw(ctx);
    const direction = a.direction;
    const profileKey = a._spriteProfileKey;
    const sheetA = a.spriteCanvas;
    const oldAnchor = { ...a._stableFootAnchor(direction) };
    assert.deepEqual(a._getCellContentBounds(a.spriteSheet.cell('idle', direction, 0)),
        { minX: 21, minY: 9, maxX: 66, maxY: 81 });
    a.releaseRenderResources();
    compositorA.dispose();

    // Replace the source image object behind an unchanged assetVersion and
    // register a fresh compositor: the bake is new pixels, not a new version.
    current = bodySource(newBounds);
    const compositorB = new Compositor(assets);
    const b = sprite(compositorB, 'replaced-source');
    b.assets = assets;
    t.after(() => { b.releaseRenderResources(); compositorB.dispose(); });
    b.draw(ctx);
    assert.equal(b.direction, direction);
    assert.equal(b._spriteProfileKey, profileKey);
    assert.notEqual(b.spriteCanvas, sheetA, 'the compositor notices the replaced input');
    // New source geometry must not inherit the previous sheet's metadata.
    assert.deepEqual(b._getCellContentBounds(b.spriteSheet.cell('idle', direction, 0)),
        { minX: 15, minY: 4, maxX: 74, maxY: 86 });
    assert.deepEqual(b._stableFootAnchor(direction), { cx2: 89, maxY: 86 });
    assert.notDeepEqual(b._stableFootAnchor(direction), oldAnchor);

    // An equivalent re-bake — the same committed sources behind a fresh
    // canvas object carrying the same source generation — still shares the
    // measured metadata instead of re-scanning (PF-3).
    const measured = b._getCellContentBounds(b.spriteSheet.cell('idle', direction, 0));
    const rebaked = bodySource(newBounds);
    rebaked.__cvSourceGeneration = b.spriteCanvas.__cvSourceGeneration;
    b.spriteCanvas = rebaked;
    b.spriteSheet = new SpriteSheet(rebaked);
    b._cellBoundsCache.clear();
    assert.equal(b._getCellContentBounds(b.spriteSheet.cell('idle', direction, 0)), measured);
});

test('a held crowd pose reuses its layout but submits ground marks and a GPU record on every draw', t => {
    installRaster(t);
    const source = bodySource({ minX: 19, minY: 7, maxX: 69, maxY: 84 });
    const s = sprite({ spriteFor: () => source }, 'crowd-layout');
    t.after(() => s.releaseRenderResources());
    const ctx = canvas(100, 100).getContext('2d');
    const draw = () => s.draw(ctx, 1, 'budget');
    const anchors = t.mock.method(s, '_stableFootAnchor');
    const marks = t.mock.method(s, '_layoutGroundMarks');
    const records = t.mock.method(s, '_setGpuFrameRecord');
    draw();
    const first = { ...s._bodyBox };
    const oldY = s._gpuFrameRecord.y;
    const cells = t.mock.method(s.spriteSheet, 'cell');
    draw();
    assert.equal(cells.mock.callCount(), 0);
    assert.equal(anchors.mock.callCount(), 1);
    assert.equal(marks.mock.callCount(), 2);
    assert.equal(records.mock.callCount(), 2);
    assert.deepEqual(s._bodyBox, first);
    s.getBridgeLift = () => 4;
    draw();
    assert.equal(s._gpuFrameRecord.y, oldY - 4);
    s.direction = (s.direction + 1) % 8;
    draw();
    s.frame = 1;
    draw();
    assert.equal(anchors.mock.callCount(), 4);
    assert.equal(marks.mock.callCount(), 5);
    assert.equal(records.mock.callCount(), 5);
});
