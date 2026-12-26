import assert from 'node:assert/strict';
import test from 'node:test';
import { TILE_WIDTH } from '../../claudeville/src/config/constants.js';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { BUILDING_DEFS, VISIT_OVERFLOW_TILES } from '../../claudeville/src/config/buildings.js';
import { DISTRICT_PROPS } from '../../claudeville/src/config/scenery.js';
import { highlandSteps, isHighland } from '../../claudeville/src/presentation/character-mode/HighlandMasonry.js';
import { IsleLandmarks } from '../../claudeville/src/presentation/character-mode/IsleLandmarks.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { buildingCenterToWorld, pickSurfaceAtWorld, tileToWorldElevated } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { planeHeight, projectSurface, supportHeight, tileCoords, VILLAGE_SURFACES as village } from '../../claudeville/src/presentation/character-mode/SurfaceProjection.js';

function bake() {
    const layers = [];
    for (const step of highlandSteps(village, layer => layers.push(layer))) step();
    assert.equal(layers.length, 3);
    return layers;
}

function sample(layers, x, y) {
    for (const p of layers) {
        const u = Math.floor(x) - p.left, v = Math.floor(y) - p.top;
        if (u >= 0 && v >= 0 && u < p.width && v < p.height) return p.pixels[v * p.width + u];
    }
    return 0;
}

test('the three cached promontories stay deterministic, binary and on the master palette', () => {
    assert.deepEqual(highlandSteps({ revision: 'pilot' }, assert.fail), []);
    const layers = bake();
    assert.deepEqual(layers.map(p => p.pixels), bake().map(p => p.pixels));
    const palette = new Set(Object.values(ART_RAMPS).flat().map(hex => {
        const rgb = parseInt(hex.slice(1), 16);
        return new Uint32Array(Uint8Array.of(rgb >> 16, rgb >> 8, rgb, 255).buffer)[0];
    }));
    for (const layer of layers) {
        for (const color of new Set(layer.pixels)) assert.ok(!color || palette.has(color));
        assert.ok(layer.pixels.byteLength < 640 * 1024);
    }
    assert.ok(sample(layers, -384, 160), 'inlaid compass');
    assert.ok(sample(layers, -411, 109), 'arched coping');
    assert.ok(sample(layers, -510, 155), 'pine crown');
    assert.equal(sample(layers, -384, 80), 0, 'open sky');
    assert.equal(sample(layers, 384, 688), 0, 'quay below the stairs');
});

test('every new stair follows its projected walk plane and every exposed face reaches its footing', () => {
    const layers = bake();
    for (const surface of village.surfaces.filter(s => isHighland(s.route))) {
        const { tx, ty } = tileCoords(surface.tile);
        const plane = surface.plane16;
        if (surface.kind === 'stair') {
            assert.equal(Math.abs(plane[1] + plane[2]), 24 * 16);
            for (const t of [0.125, 0.5, 0.875]) {
                const u = tx + (plane[1] ? t - 0.5 : 0), v = ty + (plane[2] ? t - 0.5 : 0);
                const { x, y } = tileToWorldElevated(u, v);
                const hit = pickSurfaceAtWorld(x, y);
                assert.equal(hit.surface.tile, surface.tile);
                assert.equal(hit.h, supportHeight(u, v));
                assert.ok(sample(layers, x, y), 'missing tread at ' + [u, v]);
            }
        }
        for (const [dx, dy] of [[1, 0], [0, 1]]) {
            const a = (dx + 1) / 2, b = (dy + 1) / 2;
            const lower = village.aggregateHeightAt(tx + dx, ty + dy, a - dx, b - dy);
            const { x, y } = projectSurface(tx + dx / 2, ty + dy / 2);
            for (let h = lower + 1; h < planeHeight(plane, a, b); h++) {
                assert.ok(sample(layers, x, y - h), 'unsupported edge at ' + [tx, ty, h]);
            }
        }
    }
});

test('the mill, its night pool and the lighthouse stand on their summits while low destinations stay at grade', () => {
    const host = Object.assign(Object.create(IsometricRenderer.prototype), {
        surfaceRegistry: village, motionScale: 0, _lastAtmosphere: { clock: { minuteOfDay: 1380 } },
    });
    host.isleLandmarks = new IsleLandmarks(host);
    const mill = DISTRICT_PROPS.find(p => p.id === 'prop.windmill');
    const fixture = host.isleLandmarks.lightFixtures().find(p => p.id === 'landmark.prop.windmill');
    const lamp = host._hearthLightSources().find(p => p.id === fixture.id);
    assert.equal(supportHeight(mill.tileX, mill.tileY), 48);
    assert.equal(supportHeight(fixture.tileX, fixture.tileY), 48);
    assert.deepEqual(lamp.ground, tileToWorldElevated(fixture.tileX, fixture.tileY));
    assert.equal(lamp.y, lamp.ground.y - fixture.height);
    for (const def of BUILDING_DEFS) {
        const rise = { archive: 48, command: 24, watchtower: 48 }[def.type] ?? 0;
        assert.equal(buildingCenterToWorld(def, null).y - buildingCenterToWorld(def).y, rise, def.type);
        if (!['watchtower', 'harbor', 'portal', 'forge', 'mine', 'taskboard'].includes(def.type)) continue;
        for (const { tileX, tileY } of [def.entrance, ...def.visitTiles, ...VISIT_OVERFLOW_TILES[def.type]]) {
            assert.equal(supportHeight(tileX, tileY), rise, def.type + ' ' + [tileX, tileY]);
        }
    }
});

test('the production terrain bake keeps the spring in front of the western ledges', t => {
    const previous = globalThis.document;
    const target = {
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        putImageData(image) { this.image = image; },
    };
    globalThis.document = { createElement: () => ({ getContext: () => target }) };
    t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        surfaceRegistry: village, _runTerrainBakePasses() {}, _bakeAtmosphericPerspective() {},
        _drawTerrainOverlayTiles() {}, _drawLandmarkBridgeSpans() {}, _drawAmbientGroundProps() {},
    });
    const west = bake()[2];
    let painted = false, overlap = 0;
    renderer._drawStaticTerrainSurface({
        drawImage(canvas, x, y) {
            if (x === west.left && y === west.top) {
                assert.equal(canvas.width, west.width);
                assert.deepEqual(new Uint32Array(target.image.data.buffer), west.pixels);
                painted = true;
            } else if (canvas.width === TILE_WIDTH) {
                const pixels = new Uint32Array(target.image.data.buffer);
                for (let i = 0; i < pixels.length; i++) {
                    if (!pixels[i] || !sample([west], x + i % TILE_WIDTH, y + Math.floor(i / TILE_WIDTH))) continue;
                    assert.ok(painted);
                    overlap++;
                }
            }
        },
    });
    assert.ok(overlap > 0);
});
