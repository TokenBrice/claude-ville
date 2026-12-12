import test from 'node:test';
import assert from 'node:assert/strict';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { BUILDING_DEFS, VISIT_OVERFLOW_TILES } from '../../claudeville/src/config/buildings.js';
import { APPROACH_FILES, COMMAND_QUEUE, REST_SEATS, REST_STANDS } from '../../claudeville/src/config/townPlan.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { buildGuildFrontSprites } from '../../claudeville/src/presentation/character-mode/GuildFronts.js';
import { buildGpuWorldRecords } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';
import { buildingCenterToWorld, tileToWorld, tileToWorldElevated } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { supportHeight } from '../../claudeville/src/presentation/character-mode/SurfaceProjection.js';
import { terrainSceneBuild } from '../../claudeville/src/presentation/character-mode/TerrainSceneBuild.js';

const buildings = new Map(BUILDING_DEFS.map(def => [def.type, new Building(def)]));
const sprites = buildGuildFrontSprites(buildings);
const palette = new Set(Object.values(ART_RAMPS).flat());

// Native texels before the shared static prop cache is sliced for depth.
function raster(sprite) {
    const pixels = new Map();
    const { left, top, right, bottom } = sprite.bounds;
    sprite.drawFn({
        fillRect(x, y, w, h) {
            assert.ok([x, y, w, h].every(Number.isInteger));
            assert.ok(x >= left && x + w <= right && y >= top && y + h <= bottom, sprite.id);
            assert.ok(palette.has(this.fillStyle), this.fillStyle);
            for (let i = x; i < x + w; i++) {
                for (let j = y; j < y + h; j++) pixels.set(i + ',' + j, this.fillStyle);
            }
        },
    }, 0, 0);
    return pixels;
}

test('each unoccupied guild has distinct, palette-locked furniture confined to its cache', () => {
    assert.deepEqual(buildGuildFrontSprites(new Map()), []);
    assert.deepEqual(new Set(sprites.map(s => s.id.split('.')[1])), new Set(buildings.keys()));
    assert.equal(new Set(sprites.map(s => s.id)).size, sprites.length);
    for (const sprite of sprites) {
        const pixels = raster(sprite);
        assert.ok(pixels.size > 150, sprite.id);
        assert.deepEqual(raster(sprite), pixels);
    }
});

test('all depth slices and zoom levels share a single raster per furnishing', t => {
    const previous = globalThis.document;
    t.after(() => {
        if (previous) globalThis.document = previous;
        else delete globalThis.document;
    });
    let allocations = 0;
    globalThis.document = {
        createElement() {
            allocations++;
            return { getContext: () => ({ translate() {}, fillRect() {} }) };
        },
    };
    for (const sprite of buildGuildFrontSprites(buildings)) {
        const canvas = sprite._getCachedCanvas(1).canvas;
        for (const zoom of [1, 1.5, 2]) {
            let edge = 0;
            for (const column of sprite.occlusionColumns) {
                sprite.drawPart({
                    drawImage(source, x, y, w, h) {
                        assert.equal(source, canvas);
                        assert.equal(x, edge);
                        assert.equal(y, 0);
                        assert.equal(h, canvas.height);
                        edge += w;
                    },
                }, 'column', zoom, column);
            }
            assert.equal(edge, canvas.width);
        }
        sprite.releaseCache();
        assert.equal(canvas.width, 0);
    }
    assert.equal(allocations, sprites.length);
});

test('the foot stays on the ground plane for sorting and the elevated surface for paint', () => {
    for (const sprite of sprites) {
        const { tileX, tileY, sortY, id, occlusionColumns } = sprite;
        const h = supportHeight(tileX, tileY);
        assert.equal(sortY, tileToWorld(tileX, tileY).y, id);
        assert.equal(sprite.y - h, tileToWorldElevated(tileX, tileY).y, id);
        for (const dx of [-0.125, 0.125]) for (const dy of [-0.125, 0.125]) {
            assert.equal(supportHeight(tileX + dx, tileY + dy), h, id);
        }
        assert.ok(occlusionColumns.some(col => col.sortY > sortY), id);
        assert.ok(occlusionColumns.some(col => col.sortY < sortY), id);
    }
});

test('foreground slices leave working, waiting and resting heads clear', () => {
    const positions = [
        ...BUILDING_DEFS.flatMap(b => b.visitTiles), ...Object.values(APPROACH_FILES).flat(),
        ...Object.values(VISIT_OVERFLOW_TILES).flat(), ...COMMAND_QUEUE.slots, ...COMMAND_QUEUE.overflow,
        ...REST_SEATS, ...REST_STANDS.tavern.tiles,
    ];
    for (const sprite of sprites) {
        const pixels = raster(sprite);
        const foot = tileToWorldElevated(sprite.tileX, sprite.tileY);
        for (const tile of positions) {
            const agent = tileToWorldElevated(tile.tileX, tile.tileY);
            const x = agent.x - foot.x, y = agent.y - foot.y;
            const { left, right, top, bottom } = sprite.bounds;
            if (x + 10 < left || x - 10 > right || y - 52 > bottom || y - 23 < top) continue;
            const depth = tileToWorld(tile).y;
            for (let i = x - 10; i <= x + 10; i++) {
                const column = sprite.occlusionColumns.find(c => c.left <= i && c.right > i);
                if (column.sortY <= depth) continue;
                for (let j = y - 52; j <= y - 23; j++) {
                    assert.ok(!pixels.has(i + ',' + j), sprite.id + ' over ' + tile.tileX + ',' + tile.tileY);
                }
            }
        }
    }
});

test('selection and the inspection glass lift only the furnishings covering an open room', () => {
    let aperture = null;
    const host = {
        ...terrainSceneBuild,
        buildingRenderer: { getApertureModel: () => aperture },
        camera: { worldToScreen: (x, y) => ({ x: x + 1024, y }) },
        _screenViewport: () => ({ width: 2048, height: 1536 }),
        _staticPropSprites: sprites, districtPropSprites: sprites,
        _staticPropFastFrameDrawables: [], _staticPropVisibleFrameDrawables: [],
    };
    host._staticPropDrawables = host._buildStaticPropDrawables();
    host._staticPropFastDrawables = host._buildStaticPropFastDrawables();
    for (const fast of [true, false]) {
        host._shouldUseFastStaticProps = () => fast;
        for (const type of ['command', 'archive', 'mine', null]) {
            aperture = type ? { buildingType: type } : null;
            const shown = new Set(host._enumeratePropDrawables().map(d => d.payload.sprite.id));
            const expected = sprites.filter(s => !['guild.command.portico', 'guild.archive.stacks'].includes(s.id)
                || type !== s.id.split('.')[1]);
            assert.deepEqual(shown, new Set(expected.map(s => s.id)));
        }
    }
});

test('each wall-mounted furnishing samples its host surface at every column, even on raised terraces', t => {
    const previous = globalThis.document;
    t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
    globalThis.document = { createElement: () => ({ getContext: () => ({ translate() {}, fillRect() {} }) }) };
    const page = { width: 1024, height: 1024 };
    const assets = { getSurface: () => ({ source: page, offsetX: 8, offsetY: 32 }), getAnchor: () => [176, 210] };
    const renderer = { assets, gpuWorld: { frontierEnabled: true }, buildingRenderer: { buildings: [...buildings.values()] } };
    const mounted = buildGuildFrontSprites(buildings).filter(s => s.wallSurfaceId);
    assert.equal(mounted.length, 4);
    for (const sprite of mounted) {
        const building = buildings.get(sprite.wallSurfaceId.split('.')[1]);
        const center = buildingCenterToWorld(building);
        sprite.supportH = supportHeight(sprite.tileX, sprite.tileY);
        sprite.y -= sprite.supportH;
        const drawables = sprite.occlusionColumns.map(column => ({
            kind: 'prop-column', sortY: column.sortY, payload: { sprite, part: 'column', column },
        }));
        const records = buildGpuWorldRecords(renderer, { drawables }).filter(rec => rec.id.startsWith('prop:guild.'));
        assert.equal(records.length, drawables.length, sprite.id);
        for (const rec of records) {
            assert.equal(rec.surfaceSource, page);
            assert.equal(rec.surfaceKey, sprite.wallSurfaceId);
            assert.equal(rec.sublayerRank, 7);
            assert.equal(rec.supportH, sprite.supportH);
            assert.equal(rec.surfaceOffset[0] + rec.sx, 8 + rec.x - Math.round(center.x - 176));
            assert.equal(rec.surfaceOffset[1] + rec.sy, 32 + rec.y - Math.round(center.y - 210));
        }
    }
});
