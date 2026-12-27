import test from 'node:test';
import assert from 'node:assert/strict';

import {
    ATTENTION_LIGHT_CAP,
    ATTENTION_TILE_SLOTS,
    LIGHT_ROLE_CODES,
    LIGHT_TILE_PX,
    LIGHT_TILE_STRIDE,
    attentionLightCap,
    binGpuLights,
    clampGpuLights,
    createLightBinScratch,
    setAttentionLightFocus,
} from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { POST_FX_LEVELS } from '../../claudeville/src/presentation/character-mode/postfx/PostFxLadder.js';
import { createLightFrameState, resolveLights } from '../../claudeville/src/presentation/character-mode/gpu/GpuFrameState.js';
import { createPostFxFeed } from '../../claudeville/src/presentation/character-mode/postfx/PostFxFeed.js';
import { buildGpuWorldRecords, packGpuAgentFrameAtlas } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';
import {
    LAMP_SHADOW_CASTER_CAP,
    lampSilhouetteRecords,
    releaseLampSilhouettes,
    selectLampCasters,
} from '../../claudeville/src/presentation/character-mode/LampSilhouette.js';
import {
    lampSilhouetteFor,
    pointCastFor,
    setFramePointCastLights,
    setLampSilhouetteMode,
} from '../../claudeville/src/presentation/character-mode/RakingLight.js';

function withDocument(t, createElement) {
    const saved = globalThis.document;
    globalThis.document = { createElement };
    t.after(() => {
        if (saved === undefined) delete globalThis.document;
        else globalThis.document = saved;
    });
}

// ─── lamp shadows ───────────────────────────────────────────────────────────

const pixels = (width, height) => ({ data: new Uint8ClampedArray(width * height * 4).fill(255) });

function lampDocument(t, reads) {
    withDocument(t, () => ({
        getContext: () => ({
            drawImage() {},
            clearRect() {},
            getImageData: (x, y, w, h) => { reads.count++; return pixels(w, h); },
            createImageData: pixels,
            putImageData() {},
        }),
    }));
    t.after(() => {
        releaseLampSilhouettes();
        setLampSilhouetteMode(false);
        setFramePointCastLights([], 0);
    });
}

test('500 bodies stepping into lamplight in one frame cast at most 24 shadows, nearest the view centre', t => {
    const reads = { count: 0 };
    lampDocument(t, reads);
    const lights = [];
    const drawables = [];
    const agentSprites = new Map();
    for (let n = 0; n < 500; n++) {
        const x = (n % 25) * 120;
        const y = Math.floor(n / 25) * 120;
        const id = `a${n}`;
        const source = { width: 10, height: 32, getContext: () => ({
            getImageData: (sx, sy, w, h) => { reads.count++; return pixels(w, h); },
        }) };
        const sprite = { x, y, agent: { id }, gpuWorldEnabled: true, _gpuWorldRecords: [{
            id: `agent:${id}`, textureKey: `sheet:${id}`, sharedLayer: true, source,
            sx: 0, sy: 0, sw: 10, sh: 32, width: 10, height: 32, x: x - 5, y: y - 32,
        }] };
        agentSprites.set(id, sprite);
        drawables.push({ kind: 'agent', payload: sprite, sortY: y });
        const foot = { x: x - 20, y };
        lights.push({ id: `lamp${n}`, role: 'fixture', ...foot, ground: foot, radius: 70, intensity: 0.8, height: 24 });
    }
    const centre = { x: 12 * 120, y: 10 * 120 };
    const renderer = {
        agentSprites,
        camera: { zoom: 2, worldToScreen: (x, y) => ({ x: (x - centre.x) * 2 + 960, y: (y - centre.y) * 2 + 540 }) },
        _screenWidth: () => 1920,
        _screenHeight: () => 1080,
    };
    setLampSilhouetteMode(true);
    setFramePointCastLights([], 0);
    setFramePointCastLights(lights, 1, centre);
    for (const sprite of agentSprites.values()) pointCastFor(sprite, sprite.x, sprite.y, 20, { rake: 0 });
    const offered = [...agentSprites.values()].filter(sprite => lampSilhouetteFor(sprite));
    assert.equal(offered.length, 500, 'the lagged crowd cap lets the first frame through');

    const shades = buildGpuWorldRecords(renderer, { drawables }).filter(r => r.id.startsWith('ground:lampshade:'));
    assert.equal(LAMP_SHADOW_CASTER_CAP, 24);
    assert.equal(shades.reduce((sum, shade) => sum + shade.castCount, 0), 24);
    assert.equal(new Set(shades.map(shade => shade.id)).size, shades.length);
    assert.equal(reads.count, 24, 'a body past the cap is never read back');
    for (const shade of shades) {
        assert.ok(Math.hypot(shade.x - centre.x, shade.y - centre.y) < 420, `${shade.id} is near the view centre`);
    }
});

test('casters rank on screen, then nearest, then deepest in the pool, whatever order they arrive in', () => {
    const body = (agentId, distance, ratio = 0.5, onScreen = true) => ({ agentId, cast: { ratio }, distance, onScreen });
    const bodies = [body('off', 1, 0, false), body('far', 90), body('dim', 10, 0.9), body('bright', 10, 0.1), body('near', 5)];
    for (const list of [bodies, [...bodies].reverse()]) {
        assert.deepEqual(selectLampCasters([...list], b => b, 4).map(b => b.agentId), ['near', 'bright', 'dim', 'far']);
    }
    assert.equal(selectLampCasters(bodies, () => assert.fail('nothing to rank'), 5), bodies);
});

test('one shadow leaving repaints none of the others and its texture revision never returns', t => {
    lampDocument(t, { count: 0 });
    const source = { getContext: () => ({ getImageData: (x, y, w, h) => pixels(w, h) }) };
    const body = n => ({
        agentId: n, sprite: { x: n * 300, y: 60 }, contentKey: `body${n}`,
        cast: { dx: 30, dy: 0, distance: 30, height: 24, room: 26 },
        record: { source, sx: 0, sy: 0, sw: 10, sh: 40, x: n * 300 - 5, y: 20, width: 10, height: 40 },
    });
    const [a, b, c] = lampSilhouetteRecords([body(0), body(1), body(2)], { strength: 1 });
    const left = lampSilhouetteRecords([body(1), body(2)], { strength: 1 });
    assert.deepEqual(left.map(r => [r.id, r.textureRevision]), [b, c].map(r => [r.id, r.textureRevision]));
    assert.equal(a.source.width, 0, 'the free canvas gives its pixels back');
    const [, , d] = lampSilhouetteRecords([body(1), body(2), body(3)], { strength: 1 });
    assert.equal(d.id, a.id);
    assert.notEqual(d.textureRevision, a.textureRevision);
});

// ─── attention lights ───────────────────────────────────────────────────────

const VIEW = { cameraX: 0, cameraY: 0, scale: 1, width: 1920, height: 1080 };

// A slot as PostFxFeed fills it: the bucket travels only in the id.
function light(id, footX, footY, role = 'attention', radius = 40) {
    return {
        id, x: footX, y: footY, footX, footY, radiusWorld: radius, height: 4,
        role: LIGHT_ROLE_CODES[role], priority: role === 'attention' ? 1_000_000 : 0, intensity: 0.6,
    };
}

const spread = n => [60 + (n % 20) * 95, 40 + Math.floor(n / 20) * 95];
const idsOf = (bins, prefix) => bins.admitted.map(l => l.id).filter(id => id.startsWith(prefix));

function storm() {
    const lights = [];
    for (let n = 0; n < 200; n++) {
        const bucket = n % 20 === 7 ? 'needsYou' : n % 2 ? 'errors' : 'quota';
        lights.push(light(`attention:${bucket}:agent-${n}`, ...spread(n)));
    }
    for (let n = 0; n < 40; n++) lights.push(light(`lamp${n}`, ...spread(n * 5), 'fixture'));
    return lights;
}

test('an outage storm keeps every waiting agent and the nearest errors, and leaves the lamps their slots', t => {
    t.after(() => setAttentionLightFocus(null));
    setAttentionLightFocus(null);
    const lights = storm();
    const ranked = clampGpuLights(lights, 256, 256);
    assert.match(ranked[0].id, /^attention:needsYou:/);
    for (const [cap, attention, lamps] of [[128, 48, 40], [64, 32, 32], [24, 16, 12]]) {
        const bins = binGpuLights(ranked, { ...VIEW, cap });
        assert.equal(attentionLightCap(cap), attention);
        const burning = idsOf(bins, 'attention:');
        assert.equal(burning.length, attention, `attention lights at ${cap}`);
        assert.equal(burning.filter(id => id.includes(':needsYou:')).length, 10, 'no waiting agent loses its light');
        assert.equal(burning.filter(id => id.includes(':quota:')).length, 0, 'errors outrank quota');
        assert.equal(idsOf(bins, 'lamp').length, lamps, `lamps at ${cap}`);
        const distance = l => Math.hypot(l.footX - 960, l.footY - 540);
        const errors = ranked.filter(l => l.id.includes(':errors:'));
        const lit = errors.filter(l => bins.admitted.includes(l)).map(distance);
        const dark = errors.filter(l => !bins.admitted.includes(l)).map(distance);
        assert.ok(Math.max(...lit) <= Math.min(...dark) + LIGHT_TILE_PX, 'the nearest errors burn');
    }
    assert.equal(ATTENTION_LIGHT_CAP, 48);
});

test('the selected agent keeps its light ahead of the storm, and a cached ranking follows the selection', t => {
    t.after(() => setAttentionLightFocus(null));
    const cache = { ranked: [], admitted: [], snapshots: [] };
    const lights = storm();
    const corner = 'attention:quota:agent-0';
    const scratch = createLightBinScratch();
    const burns = () => binGpuLights(clampGpuLights(lights, 256, 256, cache), { ...VIEW, cap: 24 }, scratch)
        .admitted.some(l => l.id === corner);
    setAttentionLightFocus(null);
    assert.equal(burns(), false);
    setAttentionLightFocus('agent-0');
    assert.equal(burns(), true);
    assert.equal(cache.admitted[0].id, corner);
    setAttentionLightFocus(null);
    assert.equal(burns(), false);
});

test('a knot of alerting agents leaves half of every tile to the lamps and windows', () => {
    const crowd = Array.from({ length: 40 }, (_, n) => light(`attention:errors:${String(n).padStart(2, '0')}`, 500 + n % 5, 500));
    const lamps = Array.from({ length: 12 }, (_, n) => light(`lamp${n}`, 500, 500 + n % 3, 'fixture'));
    const bins = binGpuLights(clampGpuLights([...crowd, ...lamps], 256, 256), { ...VIEW, cap: 128 });
    assert.equal(idsOf(bins, 'attention:').length, ATTENTION_TILE_SLOTS);
    assert.equal(idsOf(bins, 'lamp').length, 12);
    assert.equal(bins.tileFull, 40 - ATTENTION_TILE_SLOTS);
});

// Each tile's lights; the texels past a tile's count are never read.
const tileWalks = bins => Array.from({ length: bins.tilesX * bins.tilesY }, (_, tile) => {
    const base = tile * LIGHT_TILE_STRIDE;
    return Array.from(bins.index.subarray(base + 1, base + 1 + bins.index[base]));
});

test('a walking light rebuilds the tile index only when it reaches other tiles, and the kept index is exact', () => {
    const lights = storm().slice(0, 30);
    const scratch = createLightBinScratch();
    const cache = { ranked: [], admitted: [], snapshots: [] };
    const walker = lights[3];
    const steps = 64;
    for (let step = 0; step < steps; step++) {
        walker.x = ++walker.footX;
        binGpuLights(clampGpuLights(lights, 256, 256, cache), { ...VIEW, cap: 128 }, scratch);
        const fresh = binGpuLights(clampGpuLights(lights, 256, 256), { ...VIEW, cap: 128 });
        assert.deepEqual(scratch.admitted, fresh.admitted);
        assert.deepEqual(tileWalks(scratch), tileWalks(fresh));
        for (const key of ['visible', 'culled', 'overCap', 'tileFull', 'maxPerTile']) assert.equal(scratch[key], fresh[key], key);
    }
    assert.ok(scratch.builds <= 5, `${scratch.builds} builds in ${steps} steps`);
});

test('equal lights rank by id in code-unit order', () => {
    const ids = ['b', 'a10', 'B', 'a-2', 'a2'];
    const ranked = clampGpuLights(ids.map(id => light(id, 10, 10, 'point')), 16);
    assert.deepEqual(ranked.map(l => l.id), ['B', 'a-2', 'a10', 'a2', 'b']);
});

test('300 and 500 alerting agents through PostFxFeed keep the selected agent and fixtures past the 256 boundary', t => {
    t.after(() => setAttentionLightFocus(null));
    for (const totalAlerts of [300, 500]) {
        const selectedId = `agent-${totalAlerts - 1}`;
        setAttentionLightFocus(selectedId);
        const ambient = [];
        for (let n = 0; n < totalAlerts; n++) {
            const x = 40 + (n % 24) * 76;
            const y = 40 + Math.floor(n / 24) * 44;
            ambient.push({
                id: `attention:errors:agent-${n}`,
                x, y, ground: { x, y },
                radius: 36, height: 4, intensity: 0.7, color: '#ff5555',
                role: 'attention', attention: true, priority: 1_000_000,
            });
        }
        for (let n = 0; n < 30; n++) {
            const x = 60 + (n % 10) * 180;
            const y = 80 + Math.floor(n / 10) * 320;
            ambient.push({
                id: `village.lantern.${n}`,
                x, y, ground: { x, y },
                radius: 48, height: 24, intensity: 0.8, color: '#ffd56a',
                role: 'fixture', priority: 1,
            });
        }
        const renderer = {
            canvas: { width: 1920, height: 1080, _claudeVilleDpr: 1 },
            camera: { zoom: 1, renderOffsetX: 0, renderOffsetY: 0, worldToScreen: (x, y) => ({ x, y }) },
            _frameLightSources: { ambient },
            _lastAtmosphere: { phase: 'night', lighting: { ambientLight: 0.1, beaconIntensity: 1 } },
        };
        const feed = createPostFxFeed().build({ renderer, nowMs: 100, gpuWorldActive: true });
        assert.equal(feed.lights.length, totalAlerts + 30, `feed preserves all ${totalAlerts + 30} visible candidates`);

        const direct = clampGpuLights(feed.lights, 256, 256);
        assert.equal(direct.length, 256);
        assert.equal(direct[0].id, `attention:errors:${selectedId}`);
        assert.equal(direct.filter(l => l.id.startsWith('village.lantern.')).length, 30, 'clampGpuLights reserves fixture slots');

        const state = createLightFrameState();
        const resolved = resolveLights(feed, renderer.camera, POST_FX_LEVELS.FULL, {
            width: 1920, height: 1080, view: { xy: [0, 0], scale: 1 }, state,
        });
        const admitted = resolved.bins.admitted;
        assert.ok(admitted.some(l => l.id === `attention:errors:${selectedId}`), `selected ${selectedId} admitted`);
        assert.equal(admitted.filter(l => l.id.startsWith('attention:')).length, ATTENTION_LIGHT_CAP);
        assert.equal(admitted.filter(l => l.id.startsWith('village.lantern.')).length, 30, 'all fixtures admitted');

        // Focusing the alphabetically-first far-corner agent must still invalidate reuseLightBins.
        setAttentionLightFocus(null);
        const cornerId = 'attention:errors:agent-0';
        resolveLights(feed, renderer.camera, POST_FX_LEVELS.MINIMAL, {
            width: 1920, height: 1080, view: { xy: [0, 0], scale: 1 }, state,
        });
        assert.equal(state.bins.admitted.some(l => l.id === cornerId), false);
        setAttentionLightFocus('agent-0');
        resolveLights(feed, renderer.camera, POST_FX_LEVELS.MINIMAL, {
            width: 1920, height: 1080, view: { xy: [0, 0], scale: 1 }, state,
        });
        assert.equal(state.bins.admitted.some(l => l.id === cornerId), true);
    }
});

// ─── agent atlas ────────────────────────────────────────────────────────────

// Remembers which source each cell was last painted from.
function atlasCanvas() {
    const cells = new Map();
    return {
        width: 0,
        height: 0,
        cells,
        getContext: () => ({
            clearRect: (x, y) => cells.delete(`${x},${y}`),
            drawImage: (source, sx, sy, sw, sh, x, y) => cells.set(`${x},${y}`, source),
        }),
    };
}

const CELL = 92;
const village = count => ({ agentSprites: new Map(Array.from({ length: count }, (_, n) => [`r${n}`, {}])) });

function packBodies(renderer, ids) {
    const records = ids.map((id) => {
        const source = { width: CELL, height: CELL, id: `agent:${id}` };
        return { id: `agent:${id}`, textureKey: `sheet:${id}`, source, materialSource: source, emissiveSource: source,
            sx: 0, sy: 0, sw: CELL, sh: CELL, width: CELL, height: CELL, textureRevision: 1 };
    });
    const packed = packGpuAgentFrameAtlas(renderer, records);
    const cells = new Set();
    for (const record of packed) {
        assert.ok(record.sx + CELL <= record.source.width && record.sy + CELL <= record.source.height, `${record.id} is on the page`);
        assert.ok(record.sx % CELL === 0 && record.sy % CELL === 0, 'cells never overlap');
        const key = `${record.sx},${record.sy}`;
        assert.ok(!cells.has(key), `${record.id} has a cell of its own`);
        cells.add(key);
        for (const page of [record.source, record.materialSource, record.emissiveSource]) {
            assert.equal(page.cells.get(key)?.id, record.id, `${record.id} samples its own body`);
            assert.deepEqual([page.width, page.height], [record.sourceWidth, record.sourceHeight]);
        }
    }
    return packed;
}

const areaOf = canvas => canvas.width * canvas.height;
const range = (from, to) => Array.from({ length: to - from }, (_, n) => `r${from + n}`);

test('the atlas is sized to the bodies drawn, not to a 500-agent roster', t => {
    withDocument(t, atlasCanvas);
    const renderer = village(500);
    packBodies(renderer, ['r250']);
    const one = areaOf(renderer._gpuAgentFrameAtlas);
    assert.ok(one <= 16 * 4 * CELL * CELL * 1.5, `${one} px for one body`);
    // Panning across the crowd reuses the slots of the bodies left behind.
    let largest = 0;
    for (let from = 0; from + 40 <= 500; from += 20) {
        packBodies(renderer, range(from, from + 40));
        largest = Math.max(largest, areaOf(renderer._gpuAgentFrameAtlas));
    }
    assert.ok(renderer._gpuAgentAtlasSlots.size <= 48, `${renderer._gpuAgentAtlasSlots.size} slots for 40 bodies`);
    assert.ok(largest < 500 * CELL * CELL / 2, `${largest} px at most`);
});

test('a crowd leaving view shrinks the atlas after a while, and an empty view releases it', t => {
    withDocument(t, atlasCanvas);
    const renderer = village(500);
    packBodies(renderer, range(0, 500));
    const crowd = renderer._gpuAgentFrameAtlas;
    const crowdArea = areaOf(crowd);
    for (let n = 0; n < 100; n++) packBodies(renderer, range(0, 10));
    assert.equal(renderer._gpuAgentFrameAtlas, crowd, 'a glance away keeps the page');
    for (let n = 0; n < 200; n++) packBodies(renderer, range(0, 10));
    assert.ok(areaOf(renderer._gpuAgentFrameAtlas) < crowdArea / 4);
    assert.equal(areaOf(crowd), 0, 'the replaced page gives its pixels back');
    const kept = renderer._gpuAgentFrameAtlas;
    for (let n = 0; n < 300; n++) packGpuAgentFrameAtlas(renderer, []);
    assert.equal(renderer._gpuAgentFrameAtlas, null);
    assert.equal(areaOf(kept), 0);
    packBodies(renderer, range(0, 10));
});

test('a small village keeps a slot for every resident, on screen or not', t => {
    withDocument(t, atlasCanvas);
    const renderer = village(24);
    packBodies(renderer, ['r3']);
    const page = renderer._gpuAgentFrameAtlas;
    packBodies(renderer, range(0, 24));
    assert.equal(renderer._gpuAgentFrameAtlas, page);
});
