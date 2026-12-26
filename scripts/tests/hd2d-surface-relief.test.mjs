import assert from 'node:assert/strict';
import test from 'node:test';
import { scalarShaderFunction } from './support/shader-probe.mjs';

import { EVENTS } from '../../claudeville/src/domain/events/eventNames.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import {
    SURFACE_RELIEF_DEFAULT,
    SURFACE_RELIEF_EVENT,
    SURFACE_RELIEF_LABELS,
    SURFACE_RELIEF_MODES,
    SURFACE_RELIEF_STORAGE_KEY,
    SURFACE_RELIEF_STRENGTH,
    normalizeSurfaceRelief,
    publishDisplayStatus,
    readSurfaceRelief,
    surfaceReliefStrengthFor,
    writeSurfaceRelief,
} from '../../claudeville/src/presentation/shared/DisplaySettings.js';
import { SettingsPanel } from '../../claudeville/src/presentation/shared/SettingsPanel.js';
import {
    FRAME_UNIFORM_BYTES,
    FRAME_UNIFORM_LAYOUT,
    createUniformViews,
    writeFrameUniforms,
} from '../../claudeville/src/presentation/character-mode/gpu/wgsl/common.js';
import { assembleScene } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/index.js';
import { SCENE_WGSL, SURFACE_DEPTH_WGSL, sceneWgsl } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/scene.js';
import {
    GpuWorldRendererWebGPU,
    MAX_SURFACE_PAGES,
} from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';
import { GPU_RECORD_FLAGS } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { buildGpuWorldRecords } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';
import { offshoreStandingRecord } from '../../claudeville/src/presentation/character-mode/OffshoreScenery.js';
import { worldBackendController } from '../../claudeville/src/presentation/character-mode/WorldBackendController.js';

function makeMemoryStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        getItem: (key) => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => { map.set(key, String(value)); },
        removeItem: (key) => { map.delete(key); },
    };
}

class FakeNode {
    constructor(tagName) {
        this.tagName = String(tagName || 'div').toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.attributes = new Map();
        this.listeners = new Map();
        this.dataset = {};
        this.style = { setProperty() {} };
        this.className = '';
        this.id = '';
        this.value = '';
        this.checked = false;
        this.disabled = false;
        this.hidden = false;
        this.isConnected = true;
        this._text = '';
    }

    get textContent() {
        if (this.children.length === 0) return this._text;
        return this._text + this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
    }

    set textContent(value) {
        this._text = String(value ?? '');
        this.children = [];
    }

    get classList() {
        const node = this;
        const set = () => new Set(String(node.className || '').split(/\s+/).filter(Boolean));
        return {
            add: (...names) => {
                const s = set();
                for (const n of names) s.add(n);
                node.className = [...s].join(' ');
            },
            remove: (...names) => {
                const s = set();
                for (const n of names) s.delete(n);
                node.className = [...s].join(' ');
            },
            toggle: (name, force) => {
                const s = set();
                const on = force === undefined ? !s.has(name) : Boolean(force);
                if (on) s.add(name);
                else s.delete(name);
                node.className = [...s].join(' ');
                return on;
            },
            contains: (name) => set().has(name),
        };
    }

    appendChild(child) {
        if (child == null) return child;
        if (typeof child === 'string') {
            this.children.push(child);
            return child;
        }
        child.parentNode = this;
        this.children.push(child);
        if (this.tagName === 'SELECT' && child.tagName === 'OPTION' && child.selected) {
            this.value = child.value;
        }
        return child;
    }

    append(...nodes) {
        for (const node of nodes) {
            if (node != null) this.appendChild(node);
        }
    }

    replaceChildren(...nodes) {
        this.children = [];
        this._text = '';
        this.append(...nodes);
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    getAttribute(name) {
        return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    removeAttribute(name) {
        this.attributes.delete(name);
    }

    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
    }

    dispatch(type, event = {}) {
        const list = this.listeners.get(type) || [];
        const e = {
            type,
            defaultPrevented: false,
            preventDefault() { this.defaultPrevented = true; },
            ...event,
        };
        for (const fn of list) fn(e);
        return e;
    }

    matchesSelector(selector) {
        if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
        if (selector.startsWith('#')) return this.id === selector.slice(1);
        return this.tagName === selector.toUpperCase();
    }

    querySelector(selector) {
        for (const child of this.children) {
            if (typeof child === 'string') continue;
            if (child.matchesSelector(selector)) return child;
            const nested = child.querySelector(selector);
            if (nested) return nested;
        }
        return null;
    }

    closest(selector) {
        let cur = this;
        while (cur) {
            if (cur.matchesSelector?.(selector)) return cur;
            cur = cur.parentNode;
        }
        return null;
    }

    findAll(pred, out = []) {
        if (pred(this)) out.push(this);
        for (const child of this.children) {
            if (typeof child !== 'string') child.findAll(pred, out);
        }
        return out;
    }
}

async function withFakeDom(fn) {
    const prevDoc = globalThis.document;
    const prevNode = globalThis.Node;
    const prevSetInterval = globalThis.setInterval;
    const prevClearInterval = globalThis.clearInterval;
    globalThis.Node = FakeNode;
    globalThis.document = {
        createElement: (tag) => new FakeNode(tag),
        createTextNode: (text) => String(text ?? ''),
    };
    globalThis.setInterval = () => 1;
    globalThis.clearInterval = () => {};
    try {
        return await fn();
    } finally {
        globalThis.document = prevDoc;
        globalThis.Node = prevNode;
        globalThis.setInterval = prevSetInterval;
        globalThis.clearInterval = prevClearInterval;
        publishDisplayStatus(null);
    }
}

test('MAX_SURFACE_PAGES is 96 and _surfaceGroup enforces both the 96-page cap and 512px safety bound', () => {
    assert.equal(MAX_SURFACE_PAGES, 96);

    const world = new GpuWorldRendererWebGPU(null, { enabled: false });
    const emptyView = { id: 'empty' };
    world.emptyMaterialView = emptyView;
    world._frameBindGroup = { id: 'frame' };
    world._surfaceViewGroup = (view) => ({ view });
    world._textureFor = (key) => ({ id: key });

    // Oversized pages (> 512 in either dimension) are rejected without consuming a slot.
    const wide = world._surfaceGroup({
        flags: GPU_RECORD_FLAGS.surfacePage,
        surfaceKey: 'oversized.wide',
        surfaceSource: { width: 513, height: 256 },
    });
    assert.equal(wide.view, emptyView);
    const tall = world._surfaceGroup({
        flags: GPU_RECORD_FLAGS.surfacePage,
        surfaceKey: 'oversized.tall',
        surfaceSource: { width: 256, height: 513 },
    });
    assert.equal(tall.view, emptyView);
    assert.equal(world._surfacePages.size, 0);

    // 96 distinct <= 512px surface pages bind cleanly.
    for (let i = 0; i < MAX_SURFACE_PAGES; i++) {
        const res = world._surfaceGroup({
            flags: GPU_RECORD_FLAGS.surfacePage,
            surfaceKey: `landmark.${i}`,
            surfaceSource: { width: 256, height: 256 },
        });
        assert.equal(res.view.id, `frontier:surface:landmark.${i}`);
    }
    assert.equal(world._surfacePages.size, 96);

    // Re-binding an already-registered page still succeeds at the cap.
    const cached = world._surfaceGroup({
        flags: GPU_RECORD_FLAGS.surfacePage,
        surfaceKey: 'landmark.0',
        surfaceSource: { width: 256, height: 256 },
    });
    assert.equal(cached.view.id, 'frontier:surface:landmark.0');

    // A 97th unique page falls back to the empty surface view.
    const overflow = world._surfaceGroup({
        flags: GPU_RECORD_FLAGS.surfacePage,
        surfaceKey: `landmark.${MAX_SURFACE_PAGES}`,
        surfaceSource: { width: 256, height: 256 },
    });
    assert.equal(overflow.view, emptyView);
    assert.equal(world._surfacePages.size, 96);
});

test('FrameUniforms packs surfaceReliefStrength into existing pad without shifting ABI size or offsets', () => {
    assert.equal(FRAME_UNIFORM_BYTES, 928);
    const field = FRAME_UNIFORM_LAYOUT.byName.surfaceReliefStrength;
    assert.ok(field, 'surfaceReliefStrength present in FrameUniforms');
    assert.equal(field.type, 'f32');
    assert.equal(field.offset, 568);
    assert.equal(FRAME_UNIFORM_LAYOUT.byName.cloudLone.offset, 576);
    assert.equal(FRAME_UNIFORM_LAYOUT.byName.planarRect.offset, 864);
    assert.equal(FRAME_UNIFORM_LAYOUT.byName.frontier.offset, 912);

    const views = createUniformViews(FRAME_UNIFORM_BYTES);
    for (const [mode, expected] of [['off', 0], ['subtle', 1], ['rich', 1.65]]) {
        writeFrameUniforms(views, { surfaceReliefStrength: surfaceReliefStrengthFor(mode) });
        assert.ok(Math.abs(views.f32[field.offset / 4] - expected) < 1e-6, `${mode} round-trip`);
    }

    const world = new GpuWorldRendererWebGPU({ width: 1280, height: 720 }, { enabled: false });
    assert.equal(world.surfaceReliefMode, 'subtle');
    assert.equal(world.surfaceReliefStrength, 1.0);
    world.uploadTypedTexture = () => ({});
    world._uploadLightRecords = () => {};
    world._bindFrameGroup = () => {};

    world.setSurfaceRelief('rich');
    world._resolveFrame({ timeMs: 0 }, { x: 0, y: 0, zoom: 1 }, 0);
    assert.equal(world._frameState.surfaceReliefStrength, 1.65);

    world.setSurfaceRelief('off');
    world._resolveFrame({ timeMs: 0 }, { x: 0, y: 0, zoom: 1 }, 0);
    assert.equal(world._frameState.surfaceReliefStrength, 0);

    world.setSurfaceRelief('bogus');
    assert.equal(world.surfaceReliefMode, 'subtle');
    assert.equal(world.surfaceReliefStrength, 1.0);
});

test('WGSL defines oct64Normal once in SCENE_WGSL, guards sampleSurfaceV1, protects ink, and couples local + sun relief', () => {
    const sceneCode = assembleScene();
    const surfaceCode = assembleScene().replace(SCENE_WGSL, () => sceneWgsl(false, true)) + SURFACE_DEPTH_WGSL;

    // Exactly one oct64Normal definition in both scene.wgsl and surface-v1.wgsl.
    assert.equal([...sceneCode.matchAll(/fn oct64Normal\s*\(/g)].length, 1);
    assert.equal([...surfaceCode.matchAll(/fn oct64Normal\s*\(/g)].length, 1);
    assert.equal([...SURFACE_DEPTH_WGSL.matchAll(/fn oct64Normal\s*\(/g)].length, 0);

    // sampleSurfaceV1 guard, bounds check, and unpack.
    assert.match(sceneCode, /fn sampleSurfaceV1\(uv: vec2f\) -> SurfaceV1Sample/);
    assert.match(sceneCode, /\(v_flags & RECORD_FLAG_SURFACE_DEPTH\) == 0u \|\| \(frame\.frontier\.x & 4u\) == 0u/);
    assert.match(sceneCode, /any\(coord < vec2i\(0\)\) \|\| any\(coord >= dims\)/);
    assert.match(sceneCode, /\(raw\.a & 64u\) != 0u/);

    // Dynamic local light normal coupling inside sceneLight with ink protection & discrete steps.
    assert.match(sceneCode, /let surfV1 = sampleSurfaceV1\(uv\);/);
    assert.match(sceneCode, /let reliefStrength = clamp\(frame\.surfaceReliefStrength, 0\.0, 2\.0\);/);
    assert.match(sceneCode, /let surfReliefActive = diffuse && surfV1\.valid && !surfV1\.protectInk && reliefStrength > 0\.0;/);
    assert.match(sceneCode, /if \(nxyLen > 0\.05\)/);
    assert.match(sceneCode, /let ndotlStep = floor\(clamp\(ndotl \* 0\.5 \+ 0\.5, 0\.0, 1\.0\) \* 4\.0 \+ 0\.5\) \* 0\.25;/);
    assert.match(sceneCode, /surfV1\.curvature == 1u/);
    assert.match(sceneCode, /surfV1\.curvature == 3u/);

    // Depth stays independent of directional shading and the relief setting.
    assert.match(SURFACE_DEPTH_WGSL, /let surfV1 = sampleSurfaceV1\(surfUv\);/);
    assert.match(SURFACE_DEPTH_WGSL, /h = batch\.supportH \+ surfV1\.heightPx;/);
    assert.doesNotMatch(SURFACE_DEPTH_WGSL, /reliefStrength|rawCourse|warmLift/);
    const light = sceneCode.slice(sceneCode.indexOf('fn sceneLight('));
    assert.match(light, /if \(surfReliefActive\) \{\s*let course = surfaceReliefCourse\(surfV1, reliefStrength, sunlit, \(\*surf\)\.nightCarry\);/);
    assert.match(light, /let diffuse = !fatOn .*emitterWeight == 0\.0/);
    assert.match(sceneCode, /round\(rawCourse \* 16\.0\) \/ 16\.0/);
    const hold = light.indexOf('sunLiftGraded(relieved, color)');
    for (const after of ['footprintBlocked(', 'applyMist(', 'color += emission', 'applySeaCourses(', 'sunLiftFinal(sceneLight(']) {
        assert.ok(hold >= 0 && hold < light.indexOf(after), after);
    }

    // Numeric calibration check for subtle (1.0) and rich (1.65) sun & AO gains.
    const sunGainSubtle = 0.16 * SURFACE_RELIEF_STRENGTH.subtle;
    const aoGainSubtle = Math.min(0.21, 0.14 * SURFACE_RELIEF_STRENGTH.subtle);
    const sunGainRich = 0.16 * SURFACE_RELIEF_STRENGTH.rich;
    const aoGainRich = Math.min(0.21, 0.14 * SURFACE_RELIEF_STRENGTH.rich);
    assert.ok(Math.abs(sunGainSubtle - 0.16) < 1e-6);
    assert.ok(Math.abs(aoGainSubtle - 0.14) < 1e-6);
    assert.ok(Math.abs(sunGainRich - 0.264) < 1e-6);
    assert.ok(Math.abs(aoGainRich - 0.21) < 1e-6);
});

test('baked relief survives shade and overcast without adding highlights or darkening night', () => {
    const frame = { sun: { z: 0.5, w: 1 } };
    const course = scalarShaderFunction(assembleScene(), 'surfaceReliefCourse',
        ['surfV1', 'reliefStrength', 'sunlit', 'nightCarry'], {
            frame, round: Math.round, vec3f: () => [0, 0, 1], normalize: v => v, dot: normal => normal[2],
        });
    const wall = { ao: 1, curvature: 0, normal: [0, 0, 1] };
    const edge = { ...wall, ao: 0, curvature: 1 };
    assert.equal(course(wall, 1, false, 0), -2 / 16, 'shaded wall');
    assert.equal(course(edge, 1, false, 0), 0, 'no convex glint in shade');
    assert.ok(course(edge, 1.65, true, 0) > course({ ...edge, curvature: 0 }, 1.65, true, 0));
    frame.sun.w = 0;
    assert.equal(course(wall, 1, false, 0), -2 / 16, 'overcast');
    assert.equal(course({ ...edge, curvature: 3 }, 1, false, 0), -1 / 16, 'concavity alone');
    assert.equal(Math.abs(course({ ...wall, curvature: 3 }, 1.65, false, 1)), 0, 'full night');
});

test('GpuSceneBuilder attaches surface-v1 pages via assets.getSurface for buildings, offshore standing rocks, and world-tree foliage', () => {
    const buildingSurface = { width: 336, height: 240, complete: true, id: 'archive-surf' };
    const beaconSurface = { width: 112, height: 128, complete: true, id: 'beacon-surf' };
    const worldTreeSurface = { width: 240, height: 271, complete: true, id: 'ash-surf' };
    const windmillSurface = { width: 128, height: 192, complete: true, id: 'windmill-surf' };

    const surfaces = new Map([
        ['building.archive', buildingSurface],
        ['prop.beaconRock', beaconSurface],
        ['veg.tree.ash.world', worldTreeSurface],
        ['prop.windmill', windmillSurface],
    ]);

    const assets = {
        assetVersion: 'v074',
        get: (id) => ({ width: 336, height: 240, id }),
        getDims: (id) => (id === 'building.archive' ? { w: 336, h: 240 } : null),
        getAnchor: () => [167, 182],
        getEntry: (id) => ({ id, surfaceSidecar: surfaces.has(id), materialClass: 'stone' }),
        getSurface: (id) => surfaces.get(id) || null,
    };

    const offshorePayload = {
        id: 'offshore:standing:beaconRock',
        key: 'prop.beaconRock',
        propId: 'prop.beaconRock',
        kind: 'offshore-prop',
        x: 500,
        y: 300,
        sortY: 300,
        materialClass: 'stone',
        image: { width: 112, height: 128 },
        spriteX: 444,
        spriteY: 172,
        width: 112,
        height: 128,
        record: null,
    };

    const treeSprite = {
        id: 'fantasy.tree',
        tileX: 10,
        tileY: 10,
        x: 200,
        y: 220,
        tree: { species: 'ash', tileX: 10, tileY: 10 },
        bounds: { left: -120, right: 120, top: -271, bottom: 0 },
        _getCachedCanvas: () => ({
            canvas: { width: 244, height: 271 }, // LEAN_PAD = 2 on each side
            x: 78,
            y: -51,
            textureKey: 'tree:ash.world|0|summer||0',
        }),
    };

    const windmillSprite = {
        id: 'prop.windmill',
        tileX: 14,
        tileY: 12,
        x: 320,
        y: 240,
        bounds: { left: -64, right: 64, top: -192, bottom: 0 },
        _getCachedCanvas: () => ({
            canvas: { width: 128, height: 192 },
            x: 256,
            y: 48,
            textureKey: 'prop.windmill',
        }),
    };

    const drawables = [
        {
            kind: 'building',
            sortY: 200,
            payload: {
                kind: 'building',
                building: { type: 'archive', position: { tileX: 12, tileY: 8 }, width: 4, height: 4 },
                entry: { id: 'building.archive', surfaceSidecar: true },
                wx: 200,
                wy: 200,
            },
        },
        {
            kind: 'offshore-prop',
            sortY: 300,
            payload: offshorePayload,
            buildGpuRecord: ({ sequence }) => offshoreStandingRecord(offshorePayload, sequence),
        },
        {
            kind: 'prop',
            sortY: 220,
            payload: { sprite: treeSprite, part: 'whole' },
        },
        {
            kind: 'prop',
            sortY: 240,
            payload: { sprite: windmillSprite, part: 'whole' },
        },
    ];

    const renderer = {
        assets,
        gpuWorld: { frontierEnabled: true },
        camera: { zoom: 1 },
    };

    const records = buildGpuWorldRecords(renderer, { drawables });

    const archiveRec = records.find((r) => r.id === 'building.archive:building');
    assert.ok(archiveRec, 'building.archive record emitted');
    assert.equal(archiveRec.surfacePage, true);
    assert.equal(archiveRec.surfaceKey, 'building.archive');
    assert.equal(archiveRec.surfaceSource, buildingSurface);
    assert.equal(archiveRec.pageable, false);

    const beaconRec = records.find((r) => r.id === 'offshore:standing:beaconRock');
    assert.ok(beaconRec, 'offshore standing record emitted');
    assert.equal(beaconRec.surfacePage, true);
    assert.equal(beaconRec.surfaceKey, 'prop.beaconRock');
    assert.equal(beaconRec.surfaceSource, beaconSurface);
    assert.deepEqual(beaconRec.surfaceOffset, [0, 0]);
    assert.equal(beaconRec.sublayerRank, 0);
    assert.equal(beaconRec.supportH, 0);

    const ashRec = records.find((r) => r.id === 'prop:fantasy.tree:whole');
    assert.ok(ashRec, 'world ash foliage record emitted');
    assert.equal(ashRec.surfacePage, true);
    assert.equal(ashRec.surfaceKey, 'veg.tree.ash.world');
    assert.equal(ashRec.surfaceSource, worldTreeSurface);
    assert.deepEqual(ashRec.surfaceOffset, [-2, 0], 'compensates for FoliageRenderer LEAN_PAD=2');
    assert.equal(ashRec.sublayerRank, 0);

    const windmillRec = records.find((r) => r.id === 'prop:prop.windmill:whole');
    assert.ok(windmillRec, 'standing windmill prop emitted');
    assert.equal(windmillRec.surfacePage, true);
    assert.equal(windmillRec.surfaceKey, 'prop.windmill');
    assert.equal(windmillRec.surfaceSource, windmillSurface);
    assert.deepEqual(windmillRec.surfaceOffset, [0, 0]);

    // When frontier is off, pooled offshoreStandingRecord clears stale surfacePage.
    renderer.gpuWorld.frontierEnabled = false;
    const flatRecords = buildGpuWorldRecords(renderer, { drawables: [drawables[1]] });
    assert.equal(flatRecords[0].surfacePage, false);
    assert.equal(flatRecords[0].surfaceSource, null);
});

test('DisplaySettings Surface Relief constants, storage round-trip, SettingsPanel UI, and live swap propagation', async () => {
    assert.equal(SURFACE_RELIEF_STORAGE_KEY, 'claudeville.display.surfaceRelief');
    assert.deepEqual(SURFACE_RELIEF_MODES, ['off', 'subtle', 'rich']);
    assert.equal(SURFACE_RELIEF_DEFAULT, 'subtle');
    assert.deepEqual(SURFACE_RELIEF_LABELS, { off: 'Off', subtle: 'Subtle', rich: 'Rich' });
    assert.equal(SURFACE_RELIEF_EVENT, EVENTS.DISPLAY_SURFACE_RELIEF);
    assert.equal(EVENTS.DISPLAY_SURFACE_RELIEF, 'display:surface-relief');

    const storage = makeMemoryStorage();
    assert.equal(readSurfaceRelief(storage), 'subtle');
    assert.equal(normalizeSurfaceRelief('unknown'), 'subtle');
    for (const mode of SURFACE_RELIEF_MODES) {
        assert.equal(writeSurfaceRelief(mode, storage), mode);
        assert.equal(readSurfaceRelief(storage), mode);
    }
    assert.equal(writeSurfaceRelief('invalid', storage), 'subtle');
    assert.equal(readSurfaceRelief(storage), 'subtle');

    await withFakeDom(async () => {
        const emitted = [];
        const off = eventBus.on(SURFACE_RELIEF_EVENT, (payload) => emitted.push(payload));
        try {
            publishDisplayStatus({ backend: 'webgl', hdrMode: 'subtle', surfaceDepthSupported: false });
            const panel = new SettingsPanel({
                storage,
                readSettings: () => ({ hdrHighlights: 'subtle', surfaceRelief: readSurfaceRelief(storage) }),
                fetchImpl: async () => ({ ok: true, json: async () => ({ providers: [] }) }),
            });
            const root = panel.build();

            const labels = root.findAll((n) => n.classList.contains('settings-control__label')).map((n) => n.textContent);
            const hdrIdx = labels.indexOf('HDR highlights');
            const reliefIdx = labels.indexOf('Surface Relief');
            assert.ok(hdrIdx >= 0 && reliefIdx === hdrIdx + 1, 'Surface Relief sits right after HDR highlights');

            const select = panel.controls.get('surfaceRelief');
            assert.ok(select);
            assert.deepEqual(select.children.map((o) => [o.value, o.textContent]), [
                ['off', 'Off'],
                ['subtle', 'Subtle'],
                ['rich', 'Rich'],
            ]);
            const detail = select.closest('.settings-control').querySelector('.settings-control__detail');
            assert.equal(select.getAttribute('aria-disabled'), null);
            assert.match(detail.textContent, /WebGL2.*ground only/i);
            select.value = 'off';
            select.dispatch('change');
            assert.equal(readSurfaceRelief(storage), 'off');
            assert.deepEqual(emitted, [{ mode: 'off' }]);

            publishDisplayStatus({ backend: 'canvas', hdrMode: 'subtle', surfaceDepthSupported: false });
            assert.equal(select.getAttribute('aria-disabled'), 'true');
            assert.match(detail.textContent, /off on Canvas/i);
            select.value = 'rich';
            select.dispatch('change');
            assert.equal(readSurfaceRelief(storage), 'off');
            assert.deepEqual(emitted, [{ mode: 'off' }]);

            // WebGPU with surfaceDepth disabled (e.g., mobile, ?frontier=0, reduced quality): disabled cleanly.
            publishDisplayStatus({ backend: 'webgpu', hdrMode: 'subtle', surfaceDepthSupported: false });
            assert.equal(select.getAttribute('aria-disabled'), 'true');
            assert.match(detail.textContent, /surface depth/i);

            // Switch live to WebGPU with surfaceDepth enabled: control enables and emits event on change.
            publishDisplayStatus({ backend: 'webgpu', hdrMode: 'subtle', surfaceDepthSupported: true });
            assert.equal(select.getAttribute('aria-disabled'), null);
            select.value = 'rich';
            select.dispatch('change');
            assert.equal(readSurfaceRelief(storage), 'rich');
            assert.deepEqual(emitted, [{ mode: 'off' }, { mode: 'rich' }]);

            panel.destroy();
        } finally {
            off();
        }
    });

    // WorldBackendController._beginWorldSwap carries surfaceReliefMode across renderer swaps.
    let appliedOnSwap = null;
    const nextWorld = {
        backend: 'webgpu',
        resize() {},
        setSurfaceRelief(mode) { appliedOnSwap = mode; },
    };
    const host = {
        gpuWorld: { backend: 'webgl', isActive: () => true, width: 1280, height: 720, surfaceReliefMode: 'rich' },
        _worldSwap: { gpuWorld: nextWorld, canvas: {}, previous: null },
        _firstFrameReason: null,
        _applyDisplayColor() {},
    };
    worldBackendController._beginWorldSwap.call(host);
    assert.equal(appliedOnSwap, 'rich');

    // TopBar persisted defaults & reader include Surface Relief.
    const { PERSISTED_SETTING_DEFAULTS, readPersistedSettings } = await import('../../claudeville/src/presentation/shared/TopBar.js');
    assert.equal(PERSISTED_SETTING_DEFAULTS[SURFACE_RELIEF_STORAGE_KEY], SURFACE_RELIEF_DEFAULT);
    assert.equal(readPersistedSettings(storage).surfaceRelief, 'rich');
});
