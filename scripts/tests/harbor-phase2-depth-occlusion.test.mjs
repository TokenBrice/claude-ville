import test from 'node:test';
import { frameFixture } from './support/world-frame.mjs';
import { renderWorldFrame } from '../../claudeville/src/presentation/character-mode/WorldFrameRenderer.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { OFFSHORE_SCENERY } from '../../claudeville/src/config/scenery.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import {
    DEPTH_SORTED_OFFSHORE_KEYS,
    OFFSHORE_STANDING_KIND,
    drawOffshoreScenery,
    isOffshoreRecordId,
    isOffshoreStandingRecordId,
    offshorePlacements,
    offshoreSceneryRecords,
    offshoreSceneryReflectionSources,
    offshoreStandingProps,
} from '../../claudeville/src/presentation/character-mode/OffshoreScenery.js';
import {
    appendDepthSortedDrawables,
    drawDepthSortedDrawables,
    resolveSceneCategoryOcclusion,
} from '../../claudeville/src/presentation/character-mode/DrawablePass.js';
import { HarborTraffic } from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import { FoliageRenderer } from '../../claudeville/src/presentation/character-mode/FoliageRenderer.js';
import { shipLampsHidden } from '../../claudeville/src/presentation/character-mode/EmitterCuts.js';

// Phase 2 Track 2B — the east-channel offshore rocks are depth-sorted
// standing drawables (still mirrored by CoastBake), a hull behind an
// occluding standing prop records it, and the harbor-lamp bloom reads the
// Harbor's one `marksHidden` verdict.

const EAST_KEYS = ['prop.seaStack.a', 'prop.seaStack.b', 'prop.seaStack.c', 'prop.reefWreck', 'prop.beaconRock'];

// A minimal asset store holding every offshore PNG as a dims-only image.
function offshoreAssets() {
    const dims = {
        'prop.seaStack.a': [64, 125, 32, 124],
        'prop.seaStack.b': [56, 101, 28, 100],
        'prop.seaStack.c': [50, 62, 25, 61],
        'prop.reefWreck': [108, 89, 54, 88],
        'prop.beaconRock': [88, 114, 44, 113],
        'prop.farShore.a': [248, 44, 124, 43],
        'prop.farShore.b': [126, 31, 63, 30],
    };
    const images = new Map(Object.entries(dims).map(([id, [w, h]]) => [id, { id, width: w, height: h }]));
    return {
        has: id => images.has(id),
        get: id => images.get(id) || null,
        getDims: id => (dims[id] ? { w: dims[id][0], h: dims[id][1] } : null),
        getAnchor: id => (dims[id] ? [dims[id][2], dims[id][3]] : null),
        getEntry: id => (dims[id] ? { id, materialClass: 'stone' } : null),
    };
}

function recordingCtx() {
    const calls = [];
    return {
        calls,
        canvas: { width: 0, height: 0 },
        getTransform: () => null,
        drawImage: (image, x, y) => calls.push({ id: image.id, x, y }),
    };
}

test('the east-channel rocks are flagged depth-sorted; far shores and western stacks stay ground', () => {
    assert.deepEqual([...DEPTH_SORTED_OFFSHORE_KEYS].sort(), [...EAST_KEYS].sort());
    const placements = offshorePlacements();
    assert.equal(placements.length, OFFSHORE_SCENERY.length);
    for (const placement of placements) {
        const expected = EAST_KEYS.includes(placement.key);
        assert.equal(placement.depthSorted, expected, `${placement.key} depthSorted`);
        if (expected) assert.ok(isOffshoreStandingRecordId(placement.recordId), placement.recordId);
        else assert.ok(isOffshoreRecordId(placement.recordId), placement.recordId);
    }
    for (const key of ['prop.farShore.a', 'prop.farShore.b', 'west.seaStack.a', 'west.seaStack.c']) {
        assert.equal(placements.find(p => p.key === key)?.depthSorted, false, `${key} stays in the ground layer`);
    }
});

test('depth-sorted rocks leave the ground records and the Canvas water pass, but keep every static reflection', () => {
    const assets = offshoreAssets();
    const renderer = { assets };
    const ground = offshoreSceneryRecords(renderer);
    assert.equal(ground.length, OFFSHORE_SCENERY.length - EAST_KEYS.length);
    for (const record of ground) {
        assert.ok(isOffshoreRecordId(record.id), record.id);
        assert.equal(record.writesDepth, false);
        assert.ok(!EAST_KEYS.some(key => record.id === `ground:offshore:${key}`), `${record.id} drawn twice`);
    }
    const ctx = recordingCtx();
    assert.equal(drawOffshoreScenery(ctx, renderer), OFFSHORE_SCENERY.length - EAST_KEYS.length);

    // CoastBake reads every placement: the reflection source count (and so
    // the `coast-reflections` bake key) is the whole list, and every sea
    // stack, east and west, still mirrors.
    const sources = offshoreSceneryReflectionSources(renderer);
    assert.equal(sources.length, OFFSHORE_SCENERY.length);
    const stacks = sources.filter(source => source.textureKey.startsWith('offshore:prop.seaStack'));
    assert.equal(stacks.length, OFFSHORE_SCENERY.filter(entry => entry.id.startsWith('prop.seaStack')).length);
    assert.equal(stacks.filter(source => source.depthSorted).length, 3);
    for (const source of sources) {
        const entry = OFFSHORE_SCENERY.find(item => (item.key || item.id) === source.key);
        const world = tileToWorld(entry.tileX, entry.tileY);
        assert.equal(source.footY, Math.round(world.y));
        assert.equal(source.y + assets.getAnchor(source.id)[1], source.footY);
    }
    const coast = readFileSync(new URL('../../claudeville/src/presentation/character-mode/CoastBake.js', import.meta.url), 'utf8');
    const coastField = readFileSync(new URL('../../claudeville/src/presentation/character-mode/CoastField.js', import.meta.url), 'utf8');
    assert.ok(!/offshoreSceneryRecords\(/.test(coast), 'CoastBake never reads the ground-only records');
    assert.ok(!/offshoreSceneryRecords\(/.test(coastField), 'CoastField never reads the ground-only records');
    assert.equal((coast.match(/offshoreSceneryReflectionSources\(renderer\)/g) || []).length, 2, 'sources and bake key share one list');
});

test('DrawablePass emits each depth-sorted rock as a standing drawable at its waterline foot', () => {
    const assets = offshoreAssets();
    const target = [];
    appendDepthSortedDrawables(target, { assets });
    const rocks = target.filter(drawable => drawable.kind === OFFSHORE_STANDING_KIND);
    assert.equal(rocks.length, EAST_KEYS.length);
    for (const key of EAST_KEYS) {
        const entry = OFFSHORE_SCENERY.find(item => (item.key || item.id) === key);
        const foot = Math.round(tileToWorld(entry.tileX, entry.tileY).y);
        const rock = rocks.find(drawable => drawable.payload.key === key);
        assert.ok(rock, `${key} drawable`);
        assert.equal(rock.sortY, foot, `${key} sorts at its waterline`);
        assert.equal(rock.gpuReady, true);
        const record = rock.buildGpuRecord({ sequence: 7 });
        assert.equal(record.id, `offshore:standing:${key}`);
        assert.ok(!record.id.startsWith('ground:'), 'a standing record never joins the ground band');
        assert.equal(record.writesDepth, true);
        assert.equal(record.depthSortY, foot);
        assert.equal(record.footY, foot);
        assert.equal(record.textureKey, `offshore:${key}`);
        assert.equal(record.sequence, 7);
        assert.ok(Number.isInteger(record.x) && Number.isInteger(record.y), 'integer world rect');
        assert.equal(record.width, assets.getDims(key).w);
        assert.equal(record.height, assets.getDims(key).h);
    }
    // Canvas: 1x at the integer rect; the resident path never paints it on
    // the hidden canvas.
    const ctx = recordingCtx();
    drawDepthSortedDrawables(ctx, target, { zoom: 2, gpuWorldActive: false });
    assert.equal(ctx.calls.length, EAST_KEYS.length);
    for (const call of ctx.calls) assert.ok(Number.isInteger(call.x) && Number.isInteger(call.y));
    const gpuCtx = recordingCtx();
    drawDepthSortedDrawables(gpuCtx, target, { zoom: 1, gpuWorldActive: true });
    assert.equal(gpuCtx.calls.length, 0);
    // A store without the PNGs emits nothing (no checkerboard rock).
    const empty = [];
    appendDepthSortedDrawables(empty, { assets: { has: () => false } });
    assert.equal(empty.filter(drawable => drawable.kind === OFFSHORE_STANDING_KIND).length, 0);
});

const HULL_CATEGORY = Object.freeze({ id: 'harbor-hulls', sortBand: 40, behindSplitBuildings: true });

function hullItem(id, x, y) {
    return { kind: 'harbor-hulls', id, x, y, sortY: y, pose: null, records: [] };
}

test('a hull north of a sea stack sorts behind it, a hull south of it in front', () => {
    const assets = offshoreAssets();
    const entry = OFFSHORE_SCENERY.find(item => item.id === 'prop.seaStack.a' && !item.key);
    const foot = tileToWorld(entry.tileX, entry.tileY);
    const north = hullItem('north', Math.round(foot.x), Math.round(foot.y) - 20);
    const south = hullItem('south', Math.round(foot.x), Math.round(foot.y) + 20);
    const target = [];
    appendDepthSortedDrawables(target, {
        assets,
        sceneCategoryFrame: { entries: [{ category: HULL_CATEGORY, items: [north, south], native: true }] },
    });
    const at = predicate => target.findIndex(predicate);
    const rock = at(drawable => drawable.payload?.key === 'prop.seaStack.a');
    const behind = at(drawable => drawable.payload === north);
    const ahead = at(drawable => drawable.payload === south);
    assert.ok(behind < rock && rock < ahead, `order north ${behind} < rock ${rock} < south ${ahead}`);
    assert.ok(north.behindOccludingProps?.some(occ => occ.id === 'offshore:standing:prop.seaStack.a'));
    assert.ok(!(south.behindOccludingProps || []).some(occ => occ.id === 'offshore:standing:prop.seaStack.a'),
        'a hull in front of the stack never counts it as an occluder');
});

// A StaticPropSprite-shaped stand-in whose cached frame is a dims-only canvas.
function standingProp(id, x, y, sortY, width, height) {
    const canvas = { width, height };
    return {
        id,
        x,
        y,
        sortY,
        bounds: { left: -width / 2, right: width / 2, top: -height, bottom: 0 },
        _getCachedCanvas: () => ({ canvas, x: Math.floor(x - width / 2), y: Math.floor(y - height) }),
        getAlphaMask() { return { canvas, x: Math.floor(x - width / 2), y: Math.floor(y - height), w: width, h: height, mask: new Uint8Array(width * height).fill(1) }; },
    };
}

function propDrawable(sprite) {
    return { kind: 'prop', sortY: sprite.sortY, payload: { sprite, part: 'whole', column: null } };
}

test('hulls behind the Terrace apron, a pillar or the World Ash record their occluding props', () => {
    const apron = standingProp('prop.quotaTerraceApron', 1200, 400, 384, 162, 99);
    const pillar = standingProp('prop.quotaPillar', 1240, 380, 380, 16, 70);
    const foliage = new FoliageRenderer({ assets: null, sprites: null });
    const [ash] = foliage.createTreeProps([{ tileX: 21.16, tileY: 7.69, species: 'ash', size: 'world', variant: 0 }]);
    // The live lean frame: a different shared image each sway step.
    const leanCanvases = [{ width: 244, height: 271, frame: 0 }, { width: 244, height: 271, frame: 1 }];
    let lean = 0;
    foliage.leanFrameFor = (sprite, out) => {
        out.canvas = leanCanvases[lean];
        out.x = Math.round(sprite.x) - 122;
        out.y = Math.round(sprite.y) - 270;
        out.textureKey = `tree:ash.world|0|summer||${lean}`;
        return out;
    };
    const oak = standingProp('fantasy.tree', ash.x + 60, ash.y, ash.y, 64, 51);
    const propDrawables = [apron, pillar, ash, oak].map(propDrawable);

    const behindApron = hullItem('behind-apron', 1200, 360);
    const behindAsh = hullItem('behind-ash', Math.round(ash.x) + 20, Math.round(ash.y) - 40);
    const inFront = hullItem('in-front', 1200, 460);
    const clear = hullItem('clear', 2000, 360);
    const items = [behindApron, behindAsh, inFront, clear];
    const frame = { entries: [{ category: HULL_CATEGORY, items, native: true }] };

    appendDepthSortedDrawables([], { propDrawables, sceneCategoryFrame: frame });
    const ids = item => (item.behindOccludingProps || []).map(occ => occ.id).sort();
    assert.deepEqual(ids(behindApron), ['prop.quotaPillar', 'prop.quotaTerraceApron']);
    assert.deepEqual(ids(behindAsh), ['world-ash'], 'an ordinary tree never counts');
    assert.equal(inFront.behindOccludingProps, null, 'a hull in front of every prop has no occluders');
    assert.equal(clear.behindOccludingProps, null, 'a hull far from every prop has no occluders');
    for (const item of items) assert.equal(typeof item.behindBuilding, 'boolean');

    const apronOcc = behindApron.behindOccludingProps.find(occ => occ.id === 'prop.quotaTerraceApron');
    for (const field of ['id', 'sortY', 'x', 'y', 'width', 'height', 'sprite', 'image', 'sx', 'sy', 'sw', 'sh', 'anchorX', 'anchorY', 'getMask']) {
        assert.ok(field in apronOcc, `descriptor carries ${field}`);
    }
    assert.equal(apronOcc.sortY, 384);
    assert.equal(apronOcc.sprite, apron);
    assert.equal(apronOcc.getMask().mask.length, 162 * 99);

    const ashOcc = behindAsh.behindOccludingProps[0];
    assert.equal(ashOcc.image, leanCanvases[0], 'the World Ash in its live lean frame');
    assert.equal(ashOcc.anchorX, 122);
    assert.equal(ashOcc.anchorY, 270);
    lean = 1;
    appendDepthSortedDrawables([], { propDrawables, sceneCategoryFrame: frame });
    assert.equal(behindAsh.behindOccludingProps[0].image, leanCanvases[1], 'the next lean frame the next frame');
});

test('the harbor-lamp bloom reads marksHidden, with behindBuilding only as the fallback', () => {
    assert.equal(shipLampsHidden({ marksHidden: true, behindBuilding: false }), true, 'an occluding prop hides the lamps');
    assert.equal(shipLampsHidden({ marksHidden: false, behindBuilding: true }), false, 'the slim Lighthouse keeps lamps lit');
    assert.equal(shipLampsHidden({ behindBuilding: true }), true, 'no verdict yet: the depth verdict');
    assert.equal(shipLampsHidden({ behindBuilding: false }), false);
    assert.equal(shipLampsHidden({}), false);
    assert.equal(shipLampsHidden(null), false);
    const source = readFileSync(new URL('../../claudeville/src/presentation/character-mode/EmitterCuts.js', import.meta.url), 'utf8');
    assert.match(source, /if \(!pose\?\.lamps \|\| shipLampsHidden\(item, harbor\) \|\| !\(lampAlpha > 0\.02\)\) continue;/,
        'the bloom signature loop gates each hull on the Harbor\'s own verdict');
    // With the Harbor at hand its per-frame verdict wins over a stale field.
    const harbor = { _marksHidden: item => item.id === 'hidden' };
    assert.equal(shipLampsHidden({ id: 'hidden', marksHidden: false }, harbor), true);
    assert.equal(shipLampsHidden({ id: 'shown', marksHidden: true }, harbor), false);
    assert.ok(!/item\.behindBuilding \|\|/.test(source), 'no raw behindBuilding gate remains');
});

test('offshore standing payloads stay out of the walk grid, island box and camera frame', () => {
    // The payloads are pure placement data: no tile footprint, walk block or
    // camera framing fields, and the module never touches the renderer's
    // island/framing state.
    const [payload] = offshoreStandingProps(offshoreAssets());
    for (const field of ['walkBlock', 'footprint', 'tiles', 'frameContent']) assert.ok(!(field in payload), field);
    const source = readFileSync(new URL('../../claudeville/src/presentation/character-mode/OffshoreScenery.js', import.meta.url), 'utf8');
    for (const name of ['_fullIslandWorldBox', 'walkGrid', 'contentFrame']) {
        assert.ok(!source.includes(`${name}(`) && !source.includes(`.${name}`), `OffshoreScenery never reads ${name}`);
    }
});

// ─── Astra MAJOR 1 — frame-current occlusion, in-place list reuse ──────────

// A harbour hull item on a 40 x 25 frame anchored at (20, 24), masthead at
// (20, 2): the frame spans x 480..519, y 376..400 for a hull at (500, 400).
function posedHull(id, x = 500, y = 400) {
    const strip = {
        key: `strip-${id}`, frameWidth: 40, frameHeight: 25, frameOffset: 0, anchorX: 20, anchorY: 24,
        mastheads: Array.from({ length: 5 }, () => [20, 2]), image: { width: 200, height: 25 },
    };
    return {
        kind: 'harbor-hulls', id, x, y, sortY: y, fleetLead: false, records: [],
        pose: { id, strip, frame: 2, x, y, bob: 0, tide: 0, alpha: 1, lamps: { image: { id: `lamps-${id}` }, strength: 1 } },
    };
}

// One frame in WorldFrameRenderer's order: the Harbor enumerates (a new
// hull frame serial and pose), DrawablePass resolves occlusion, the Harbor
// resolves its verdicts, the lamp light reads them, the depth pass reuses
// the prepass. `earlyRead` replays the old order's stale read first.
function runFrame(harbor, item, propDrawables, { earlyRead = false } = {}) {
    harbor._hullFrameSerial += 1;
    item.pose = { ...item.pose };
    item.frameSerial = harbor._hullFrameSerial;
    const early = earlyRead ? harbor._marksHidden(item) : null;
    const frame = { entries: [{ category: HULL_CATEGORY, items: [item], native: true }] };
    const buildingDrawables = [];
    const occlusion = resolveSceneCategoryOcclusion({ buildingDrawables, propDrawables, sceneCategoryFrame: frame });
    harbor.resolveHullOcclusion();
    const lights = harbor.lampLightSources(1).map(source => source.id);
    const version = item.behindOccludingPropsVersion;
    appendDepthSortedDrawables([], { buildingDrawables, propDrawables, sceneCategoryFrame: frame, occlusion });
    assert.equal(item.behindOccludingPropsVersion, version, 'the depth pass reuses the prepass (no second resolve)');
    return { early, lights, bloomHidden: shipLampsHidden(item, harbor) };
}

test('replacing one nonempty occluder list with another in the same pooled array updates every reader that frame', () => {
    // Frame 1: the Terrace apron covers the whole hull. Frame 2: only a slim
    // pillar column past the stern sorts in front (masthead and grid clear).
    const apron = standingProp('prop.quotaTerraceApron', 500, 420, 420, 60, 80);
    const pillar = standingProp('prop.quotaPillar', 482, 420, 420, 4, 60);
    const item = posedHull('pooled');
    const harbor = new HarborTraffic({});
    harbor._lampsLit = true;
    harbor._hullItems = [item];
    harbor._hullItemPool.set(item.id, item);
    harbor._hullFrameSerial = 0;

    const one = runFrame(harbor, item, [propDrawable(apron)]);
    const list = item.behindOccludingProps;
    assert.deepEqual(list.map(occ => occ.id), ['prop.quotaTerraceApron']);
    assert.equal(item.marksHidden, true, 'frame 1: the apron hides the marks');
    assert.deepEqual(one.lights, [], 'frame 1: no lamp light');
    assert.equal(one.bloomHidden, true, 'frame 1: no lamp in the bloom signature');

    // Frame 2, with the old order's early read first (it still sees the
    // apron in the pooled list and stamps this frame's serial).
    const two = runFrame(harbor, item, [propDrawable(pillar)], { earlyRead: true });
    assert.equal(two.early, true, 'the early read saw last frame\'s list');
    assert.equal(item.behindOccludingProps, list, 'the same pooled array, refilled in place');
    assert.deepEqual(list.map(occ => occ.id), ['prop.quotaPillar']);
    assert.equal(item.marksHidden, false, 'frame 2: the version stamp invalidates the cached verdict');
    assert.deepEqual(two.lights, ['harbor-lamp:pooled'], 'frame 2: the lamp light returns that frame');
    assert.equal(two.bloomHidden, false, 'frame 2: the bloom signature carries the lamp that frame');

    // And back: frame 3 hides again on its own frame.
    const three = runFrame(harbor, item, [propDrawable(apron)]);
    assert.equal(item.marksHidden, true);
    assert.deepEqual(three.lights, []);
    assert.equal(three.bloomHidden, true);
    harbor.dispose();
});

test('the frame resolves hull occlusion before the lamp light sources and reuses it in the depth pass', () => {
    const apron = standingProp('prop.quotaTerraceApron', 500, 420, 420, 60, 80);
    const hull = posedHull('frame-hull');
    const { renderer } = frameFixture();
    const events = [];
    renderer.buildingRenderer.enumerateDrawables = () => { events.push('buildings'); return []; };
    renderer._enumeratePropDrawables = () => { events.push('props'); return [propDrawable(apron)]; };
    let version;
    const harbor = new HarborTraffic({});
    harbor._lampsLit = true;
    harbor._hullItems = [hull];
    harbor._hullFrameSerial = hull.frameSerial;
    const resolve = harbor.resolveHullOcclusion.bind(harbor);
    Object.assign(harbor, {
        enumerateHullDrawables: () => [hull],
        resolveHullOcclusion() {
            events.push('occlusion');
            assert.deepEqual(hull.behindOccludingProps.map(prop => prop.id), ['prop.quotaTerraceApron']);
            version = hull.behindOccludingPropsVersion;
            resolve();
        },
        drawLampCuts() {
            events.push('cuts');
            assert.equal(shipLampsHidden(hull, harbor), true);
        },
        enumerateDrawables: () => [],
        drawScreenSummary() {},
    });
    renderer.harborTraffic = harbor;
    renderer.assets = { get: () => null, has: () => false };
    renderer._computeFrameLightSources = () => {
        events.push('lights');
        assert.deepEqual(harbor.lampLightSources(1), []);
        return { ambient: [] };
    };
    renderer._assignAgentOverlaySlots = () => {
        events.push('depth');
        assert.equal(hull.behindOccludingPropsVersion, version);
    };
    try {
        assert.equal(renderWorldFrame(renderer), true);
        // The independent emitter-cut pass can enumerate buildings for its own mask.
        assert.deepEqual(events.slice(events.indexOf('props') - 1, events.indexOf('depth') + 1), ['buildings', 'props', 'occlusion', 'lights', 'depth']);
        assert.equal(events.filter(event => event === 'props').length, 1);
        assert.ok(events.indexOf('cuts') > events.indexOf('depth'));
    } finally {
        harbor.dispose();
    }
});

test('an occluder list in the depth pass without a prepass still resolves (and bumps its version)', () => {
    const apron = standingProp('prop.quotaTerraceApron', 500, 420, 420, 60, 80);
    const item = posedHull('inline');
    const frame = { entries: [{ category: HULL_CATEGORY, items: [item], native: true }] };
    appendDepthSortedDrawables([], { propDrawables: [propDrawable(apron)], sceneCategoryFrame: frame });
    const v1 = item.behindOccludingPropsVersion;
    assert.ok(v1 >= 1);
    // A stale prepass (made for other drawables) is not reused.
    const stale = resolveSceneCategoryOcclusion({ propDrawables: [], sceneCategoryFrame: frame });
    appendDepthSortedDrawables([], { propDrawables: [propDrawable(apron)], sceneCategoryFrame: frame, occlusion: stale });
    assert.deepEqual(item.behindOccludingProps.map(occ => occ.id), ['prop.quotaTerraceApron'], 'resolved against the depth pass\'s own props');
    assert.ok(item.behindOccludingPropsVersion > v1);
});
