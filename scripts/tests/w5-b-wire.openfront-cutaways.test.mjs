import { readPng } from '../sprites/lib/png.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadArtBudget, runArtAnalysis } from '../sprites/art-analyze.mjs';

import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { BuildingSprite, resolveOpenFrontProfile } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import {
    BUILDING_VISUAL_REGISTRY,
    getBuildingOpenFront,
    getBuildingSurfaceAoPairs,
    hasBuildingSurfaceSidecar,
} from '../../claudeville/src/presentation/character-mode/BuildingVisualRegistry.js';
import { appendDepthSortedDrawables } from '../../claudeville/src/presentation/character-mode/DrawablePass.js';
import { FORGE_ARCH_ROWS, FORGE_OPEN_FRONT_PROFILE, OPEN_FRONT_PROFILES, parseArchRows } from '../../claudeville/src/presentation/character-mode/OpenFront.js';
import { buildingCenterToWorld, tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import {
    FORGE_ARCADE,
    LINTEL_TOP,
    SMITH_HEIGHT_PX,
    bakeForgeOpenFront,
    readForgeFiles,
    verifyForgeBake,
} from '../sprites/bake-forge-openfront.mjs';
import {
    openFrontReport,
    OPEN_FRONT_BUILDINGS,
    surfaceSidecarReport,
} from '../world/validate-buildings.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SPRITES = path.join(ROOT, 'claudeville/assets/sprites/buildings');

function spritePng(type, name) {
    return readPng(path.join(SPRITES, `building.${type}`, name));
}

function bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

function recCtx() {
    const fills = [];
    const draws = [];
    const texts = [];
    return {
        fills,
        draws,
        texts,
        globalAlpha: 1,
        fillStyle: '',
        font: '',
        imageSmoothingEnabled: true,
        save() {},
        restore() {},
        translate() {},
        scale() {},
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        setTransform() {},
        measureText: (text) => ({ width: String(text).length * 7 }),
        fillRect(x, y, w, h) { fills.push({ x, y, w, h, fill: this.fillStyle }); },
        drawImage(...args) { draws.push(args); },
        fillText(text, x, y) { texts.push({ text, x, y }); },
        strokeText(text, x, y) { texts.push({ text, x, y, stroke: true }); },
    };
}

function mockAssets({ missing = new Set() } = {}) {
    const dims = {
        'building.command': { w: 360, h: 240 },
        'building.archive': { w: 336, h: 240 },
        'building.harbor': { w: 384, h: 284 },
        'building.watchtower': { w: 288, h: 384 },
        'building.mine': { w: 256, h: 232 },
        'building.forge': { w: 256, h: 232 },
    };
    const anchors = {
        'building.command': [199, 164],
        'building.archive': [167, 182],
        'building.harbor': [131, 154],
        'building.watchtower': [144, 320],
        'building.mine': [128, 203],
        'building.forge': [128, 169],
    };
    return {
        get: (id) => (missing.has(id) ? null : { width: 1, height: 1, id }),
        getEntry: (id) => (dims[id] ? { id, layers: {}, materialClass: 'stone' } : null),
        getDims: (id) => dims[id] || null,
        getAnchor: (id) => anchors[id.split('.').slice(0, 2).join('.')] || [0, 0],
        getMask: () => null,
        getCompanion: () => null,
    };
}

function rendererWith(fields = {}) {
    const drawn = [];
    return Object.assign(Object.create(BuildingSprite.prototype), {
        assets: mockAssets(),
        sprites: { drawSprite: (ctx, id) => { drawn.push(id); return { dx: 0, dy: 0 }; } },
        drawn,
        agentSprites: [],
        buildings: [],
        _zoom: 2,
        _restZoom: 2,
        _selectedBuildingType: null,
        _roomSlotsByType: new Map(),
        _openFrontSprites: new Map(),
        _openFrontActive: new Set(),
        _partPassSerial: 1,
        motionScale: 1,
        ...fields,
    });
}

function agentSprite(id, { building = null, status = 'working', parentSessionId = null, x = 0, y = 0, extra = {} } = {}) {
    return {
        x,
        y,
        _foldBuildingType: building,
        agent: { id, name: id, status, parentSessionId, targetBuildingType: building, isDeparted: false, ...extra },
    };
}

test('Forge and Tavern retain their open fronts and every landmark declares a surface', () => {
    assert.deepEqual([...OPEN_FRONT_BUILDINGS], ['tavern', 'forge']);
    for (const [type, visual] of Object.entries(BUILDING_VISUAL_REGISTRY)) {
        assert.equal(visual.aperture, undefined);
        if (visual.openFront) assert.ok(OPEN_FRONT_BUILDINGS.includes(type));
    }
    assert.equal(getBuildingOpenFront('tavern').drawables, 'OpenFront');
    assert.equal(getBuildingOpenFront('forge').drawables, 'BuildingSprite');
    assert.equal(getBuildingOpenFront('portal'), null);
    assert.equal(getBuildingOpenFront('taskboard'), null);
    for (const type of ['forge', 'command', 'archive', 'harbor', 'mine', 'portal', 'taskboard', 'tavern', 'watchtower']) {
        assert.equal(hasBuildingSurfaceSidecar(type), true, `${type} declares surfaceSidecar`);
    }
    assert.equal(hasBuildingSurfaceSidecar('nonexistent'), false);
});

test('retired interiors leave no checked bakers, source images or art allowances', () => {
    const dir = path.join(ROOT, 'scripts/sprites');
    const checks = readFileSync(path.join(dir, 'check-bakers.mjs'), 'utf8');
    assert.match(checks, /bake-forge-openfront\.mjs/);
    assert.doesNotMatch(checks, /bake-cutaway-/);
    assert.deepEqual(readdirSync(path.join(dir, 'sources')).filter(name => name.startsWith('cutaway-')), []);
    assert.deepEqual(Object.keys(loadArtBudget().legacyAllowlist).filter(id => id.startsWith('prop.interior.')), []);
});

test('Command stays within the original Tier A cap on its surviving layers', () => {
    const { results: [command] } = runArtAnalysis({ ids: ['building.command'] });
    assert.ok(command.tierA <= 0.05, `Command Tier A share ${command.tierA}`);
});

test('the Forge open front is a two-arch arcade: the bake reproduces every file, and OpenFront holds its one profile', () => {
    const current = readForgeFiles();
    const bake = bakeForgeOpenFront(current);
    assert.deepEqual(verifyForgeBake(bake, { original: current.base }), []);
    for (const [key, raster] of Object.entries(bake.files)) {
        assert.ok(bytesEqual(current[key].data, raster.data), `building.forge ${key} matches the deterministic bake`);
    }
    // One authoritative profile: OpenFront's, named (never overridden) by the registry.
    assert.equal(OPEN_FRONT_PROFILES.forge, FORGE_OPEN_FRONT_PROFILE);
    assert.equal(FORGE_OPEN_FRONT_PROFILE.frontArchRows, bake.calibration.rows.join(''), 'OpenFront block is current');
    assert.equal(FORGE_ARCH_ROWS, FORGE_OPEN_FRONT_PROFILE.frontArchRows);
    assert.deepEqual(Object.keys(getBuildingOpenFront('forge')).sort(), ['drawables', 'profile']);
    assert.equal(resolveOpenFrontProfile(getBuildingOpenFront('forge')), FORGE_OPEN_FRONT_PROFILE);
    assert.equal(resolveOpenFrontProfile(getBuildingOpenFront('tavern')), OPEN_FRONT_PROFILES.tavern);
    assert.deepEqual(FORGE_OPEN_FRONT_PROFILE.anchor, [128, 169]);
    assert.deepEqual(FORGE_OPEN_FRONT_PROFILE.nativeSize, { width: 256, height: 232 });
    assert.deepEqual(FORGE_OPEN_FRONT_PROFILE.bays.map((bay) => bay.id), ['forge-hearth', 'forge-anvil']);

    const width = 256;
    const front = new Uint8Array(width * 232);
    for (const [y, x, length] of parseArchRows(FORGE_OPEN_FRONT_PROFILE.frontArchRows, width, 232)) {
        for (let i = x; i < x + length; i++) front[y * width + i] = 1;
    }
    // Fire, rest mask and bellows stay on the interior: the arch never covers them.
    const hearth = spritePng('forge', 'hearth.png');
    const banked = spritePng('forge', 'banked.png');
    for (let i = 0; i < front.length; i++) {
        if (hearth.data[i * 4 + 3] > 0) assert.equal(front[i], 0, 'no fire texel is front arch');
        if (banked.data[i * 4 + 3] > 0) assert.equal(front[i], 0, 'no rest texel is front arch');
    }
    // The centre pier and the lintel are front arch; both arch interiors are not.
    assert.equal(front[150 * width + 64], 1);
    assert.equal(front[120 * width + 80], 1);
    assert.equal(front[150 * width + 48], 0);
    assert.equal(front[150 * width + 80], 0);

    // Each bay: a buildings.js work slot on the open floor, inside an arch,
    // its smith's crown clear of the lintel.
    const forgeDef = BUILDING_DEFS.find((def) => def.type === 'forge');
    const forge = new Building(forgeDef);
    for (const bay of FORGE_OPEN_FRONT_PROFILE.bays) {
        const slot = forgeDef.visitTiles.find((tile) => tile.tileX === bay.tile.tileX && tile.tileY === bay.tile.tileY);
        assert.equal(slot?.role, 'work', `${bay.id} is a work slot`);
        assert.equal(forge.isOpenFloor(bay.tile.tileX, bay.tile.tileY), true, `${bay.id} is open floor`);
        assert.equal(forge.blocksWalkTile(bay.tile.tileX, bay.tile.tileY), false, `${bay.id} is walkable`);
        assert.ok(FORGE_ARCADE.openings.some((opening) => bay.at[0] >= opening.x0 && bay.at[0] <= opening.x1), `${bay.id} inside an arch`);
        assert.ok(bay.at[1] - SMITH_HEIGHT_PX >= LINTEL_TOP[bay.at[0]], `${bay.id} crown clears the lintel`);
        assert.equal(front[bay.at[1] * width + bay.at[0]], 0, `${bay.id} feet off the front arch`);
    }
    // The trough's corner and the yard anvil keep row 29 closed either side.
    assert.equal(forge.blocksWalkTile(26, 29), true);
    assert.equal(forge.blocksWalkTile(29, 29), true);

    assert.deepEqual(openFrontReport('forge', getBuildingOpenFront('forge'), undefined, BUILDING_DEFS).errors, []);
    assert.equal(openFrontReport('tavern', getBuildingOpenFront('tavern')), null, "the Tavern's drawables come from OpenFront");
    const onPier = { ...forgeDef, visitTiles: forgeDef.visitTiles.filter((tile) => tile.tileY !== 29), openFloor: [] };
    const broken = openFrontReport('forge', getBuildingOpenFront('forge'), undefined, [onPier]).errors;
    assert.ok(broken.some((error) => /not a work visit tile/.test(error)));
    assert.ok(broken.some((error) => /not on the building's openFloor/.test(error)));
});

test('surface-v1 pages: H16 = 0 outside alpha, B <= 63, valid bit, AO monotonic pairs (all 9 buildings)', () => {
    for (const type of ['forge', 'command', 'archive', 'harbor', 'mine', 'portal', 'taskboard', 'tavern', 'watchtower']) {
        const report = surfaceSidecarReport(type, BUILDING_VISUAL_REGISTRY[type]);
        assert.deepEqual(report.errors, [], `${type} surface page`);
        assert.ok(report.stats.opaquePixels > 20000, `${type} opaque count ${report.stats.opaquePixels}`);
        assert.ok(getBuildingSurfaceAoPairs(type).length >= 2, `${type} AO pairs`);
        const surface = spritePng(type, 'base.surface.png');
        for (let i = 0; i < surface.data.length; i += 4) assert.ok(surface.data[i + 2] <= 63);
    }
    assert.equal(
        surfaceSidecarReport('archive', { ...BUILDING_VISUAL_REGISTRY.archive, surfaceSidecar: false }, () => null),
        null,
        'absent and undeclared: nothing to check',
    );
    const corrupt = (name) => {
        const png = spritePng('forge', name);
        if (name === 'base.surface.png') png.data[0] = 7; // H16 on a transparent corner texel
        return png;
    };
    assert.ok(surfaceSidecarReport('forge', BUILDING_VISUAL_REGISTRY.forge, corrupt).errors.length > 0);
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/sprites/bake-depth-channels.mjs'), '--check', '--id=building.command'], { encoding: 'utf8' });
    assert.match(out, /OK building\.command: matches on-disk base\.surface\.png/);
});

// ─── 4. BuildingSprite runtime wiring ────────────────────────────────────────

test('BuildingSprite: Forge arch split drawables exist only while a smith stands in the bay, and sandwich them on Canvas and GPU paths', () => {
    const forgeDef = BUILDING_DEFS.find((def) => def.type === 'forge');
    const forge = new Building(forgeDef);
    const r = rendererWith({ buildings: [forge] });
    const center = buildingCenterToWorld(forge);

    // Empty bay: the shipped drawable list, no arch slices.
    r._updateOpenFrontOccupancy();
    assert.equal(r._openFrontActive.size, 0);
    const empty = r.enumerateDrawables();
    assert.ok(empty.length > 4);
    assert.equal(empty.filter((d) => d.kind === 'prop-column').length, 0);

    // A smith at the hearth bay (its work tile on the open floor).
    const bay = FORGE_OPEN_FRONT_PROFILE.bays[0];
    const bayWorld = { x: bay.at[0] - 128 + center.x, y: bay.at[1] - 169 + center.y };
    assert.deepEqual(bayWorld, tileToWorld(bay.tile.tileX, bay.tile.tileY), 'the bay is its tile');
    const smith = agentSprite('smith', { building: 'forge', x: bayWorld.x, y: bayWorld.y });
    r.agentSprites = [smith];
    r._updateOpenFrontOccupancy();
    assert.equal(r._openFrontActive.size, 1);
    assert.equal(r._openFrontActive.has('forge'), true);
    const drawables = r.enumerateDrawables();
    assert.notEqual(drawables, empty, 'the cache was rebuilt');
    const arch = drawables.filter((d) => d.kind === 'prop-column');
    assert.ok(arch.length > 4);
    for (const d of arch) {
        assert.equal(d.openFront, 'forge');
        assert.equal(d.part, 'column');
        assert.equal(d.building, undefined, 'no building/entry: occluder, emitter and hit consumers pass it by');
        assert.equal(typeof d.sprite.columnSourceSpan, 'function', 'GpuSceneBuilder.recordForProp contract');
        // W5 Fix-B — the surface-v1 binding GpuSceneBuilder reads.
        assert.equal(d.buildingType, 'forge');
        assert.equal(d.buildingId, 'building.forge');
        assert.deepEqual(d.surfaceCrop, { sx: d.column.sx, sy: 0, sw: d.column.sw, sh: 232 });
        assert.ok(d.column.sw > 0 && d.column.sx >= 0 && d.column.sx + d.column.sw <= 256);
    }
    // The crops tile the arch's span exactly once.
    const spans = arch.map((d) => [d.column.sx, d.column.sx + d.column.sw]).sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < spans.length; i++) assert.equal(spans[i][0], spans[i - 1][1]);
    // Sandwich: the Forge's own columns < smith < the arch column over the smith.
    const relX = bayWorld.x - arch[0].sprite.x;
    const archColumn = arch.find((d) => relX >= d.column.left && relX < d.column.right);
    assert.ok(archColumn.sortY > bayWorld.y, 'the arch lintel and piers draw over the smith');
    const own = drawables.filter((d) => d.kind === 'building-column' && d.building === forge
        && bayWorld.x >= d.column.worldLeft && bayWorld.x < d.column.worldRight);
    assert.ok(own.length === 1 && own[0].sortY < bayWorld.y, 'the smith draws over the hearth and rear interior');
    // A yard visitor right in front of the arcade (28, 30) stands in front of it.
    const yard = tileToWorld(28, 30);
    const yardColumn = arch.find((d) => yard.x - d.sprite.x >= d.column.left && yard.x - d.sprite.x < d.column.right);
    assert.ok(yardColumn.sortY < yard.y);

    // Canvas: drawDrawable draws the slice; hitTest and the GPU overlay pass skip it.
    const parts = [];
    const slice = { ...arch[0], sprite: { drawPart: (...args) => parts.push(args) } };
    r.drawDrawable(recCtx(), slice);
    assert.equal(parts.length, 1);
    assert.equal(parts[0][1], 'column');
    r._drawFunctionalOverlay = () => {};
    r._drawOccupancyPennant = () => {};
    r._drawAttentionBannerBoard = () => {};
    r._drawCarvedMotif = () => {};
    assert.doesNotThrow(() => r.drawGpuFunctionalOverlays(recCtx()));
    r.sprites.hitTest = () => false;
    assert.doesNotThrow(() => r.hitTest(bayWorld.x, bayWorld.y));

    // The depth pass takes the slice as a `prop-column` payload, like the Tavern arcade's.
    const target = [];
    appendDepthSortedDrawables(target, { buildingDrawables: drawables });
    const pooled = target.filter((d) => d.kind === 'prop-column');
    assert.equal(pooled.length, arch.length);
    assert.ok(pooled.every((d) => d.payload.sprite && d.payload.part === 'column' && d.payload.column));

    // The smith leaves: the shipped list returns.
    r.agentSprites = [];
    r._updateOpenFrontOccupancy();
    assert.equal(r.enumerateDrawables().filter((d) => d.kind === 'prop-column').length, 0);
});

test('postcard safety: open fronts paint no text', () => {
    const world = path.join(ROOT, 'claudeville/src/presentation/character-mode');
    const sprite = readFileSync(path.join(world, 'BuildingSprite.js'), 'utf8');
    const methods = [...sprite.matchAll(/^    (\w+)\(/gm)];
    const textPaint = /\.(?:fillText|strokeText)\s*(?:\?\.\s*)?\(/;
    const bodyOf = name => {
        const index = methods.findIndex(([, method]) => method === name);
        assert.ok(index >= 0, `BuildingSprite defines ${name}`);
        return sprite.slice(methods[index].index, methods[index + 1]?.index);
    };
    assert.doesNotMatch(bodyOf('_appendOpenFrontDrawables'), textPaint);
});
