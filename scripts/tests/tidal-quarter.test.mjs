import test from 'node:test';
import assert from 'node:assert/strict';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { BUILDING_DEFS, VISIT_OVERFLOW_TILES } from '../../claudeville/src/config/buildings.js';
import { HARBOR_DOCK_TILES } from '../../claudeville/src/config/scenery.js';
import { APPROACH_FILES } from '../../claudeville/src/config/townPlan.js';
import {
    BERTHS, COAST_ANCHORAGE_SLOTS, HARBOR_LANE_CLEARANCE, HARBOR_LANE_NODES, HARBOR_MOORING_CLEARANCE,
    HARBOR_PIER_DECKS, HARBOR_SQUAD_ANCHORAGES, coastFormationAnchor, composeWaterPath,
} from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import { tileToWorld, worldToTile } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { VILLAGE_SURFACES, supportHeight } from '../../claudeville/src/presentation/character-mode/SurfaceProjection.js';
import { buildTidalRails, tidalQuarterSteps } from '../../claudeville/src/presentation/character-mode/TidalQuarter.js';
import { worldLightSources } from '../../claudeville/src/presentation/character-mode/WorldLightSources.js';

function bake() {
    const layers = [];
    for (const step of tidalQuarterSteps(VILLAGE_SURFACES, p => layers.push(p))) step();
    return layers;
}

function rgba(hex) {
    const n = parseInt(hex.slice(1), 16);
    return new Uint32Array(Uint8Array.of(n >> 16, n >> 8, n, 255).buffer)[0];
}

function texel(layers, x, y) {
    for (const p of layers) {
        const i = x - p.left, j = y - p.top;
        if (i < 0 || j < 0 || i >= p.width || j >= p.height) continue;
        const color = p.pixels[j * p.width + i];
        if (color) return color;
    }
    return 0;
}

test('the low quarter bakes deterministic, bounded, palette-only masonry on the village surface', () => {
    assert.deepEqual(tidalQuarterSteps(null, assert.fail), []);
    assert.deepEqual(buildTidalRails({ revision: 'pilot' }, assert.fail), []);
    const layers = bake();
    const colors = new Set([0, ...Object.values(ART_RAMPS).flat().map(rgba)]);
    assert.deepEqual(layers.map(p => p.pixels), bake().map(p => p.pixels));
    for (const p of layers) {
        for (const value of new Set(p.pixels)) assert.ok(colors.has(value));
        // Leave padding on all sides so neither cropped ends nor row wraps
        // can masquerade as intact courses in the integer stamp.
        for (let i = 0; i < p.pixels.length; i++) {
            if (i < p.width || i >= p.pixels.length - p.width || i % p.width === 0 || i % p.width === p.width - 1) {
                assert.equal(p.pixels[i], 0);
            }
        }
    }
    assert.equal(texel(layers, -1, 738), rgba(ART_RAMPS.slate[0]), 'open Harbor vault');
    assert.equal(texel(layers, 95, 939), rgba(ART_RAMPS.slate[0]), 'open Forge vault');
    assert.equal(texel(layers, -384, 992), rgba(ART_RAMPS.trimGold[1]), 'weigh court compass');
    assert.equal(texel(layers, -76, 1120), 0, 'moving water under the timber deck');
});

test('the causeway, pier channels, moorings and sailing routes stay outside the painted bank', () => {
    const layers = bake();
    for (const rail of buildTidalRails(VILLAGE_SURFACES, () => true)) {
        const { left, right, top, bottom } = rail.bounds;
        const width = right - left, height = bottom - top;
        const pixels = new Uint32Array(width * height);
        rail.draw({
            fillRect(x, y, w, h) {
                const i = x - rail.x - left, j = y - rail.y - top;
                assert.ok(i >= 0 && j >= 0 && i + w <= width && j + h <= height);
                for (let r = j; r < j + h; r++) pixels.fill(1, r * width + i, r * width + i + w);
            },
        });
        layers.push({ left: rail.x + left, top: rail.y + top, width, height, pixels });
    }
    function clear(point, radius) {
        const { x, y } = tileToWorld(point);
        // A tile-space disk projects to an ellipse. Check every art pixel.
        const half = Math.ceil(32 * Math.SQRT2 * radius);
        for (let i = Math.floor(x - half); i <= x + half; i++) {
            for (let j = Math.floor(y - half / 2); j <= y + half / 2; j++) {
                if (!texel(layers, i, j)) continue;
                const t = worldToTile(i, j);
                assert.ok(Math.hypot(t.tileX - point.tileX, t.tileY - point.tileY) > radius,
                    `bank at ${i},${j} reaches ${point.name || point.id || JSON.stringify(point)}`);
            }
        }
    }
    for (const dock of HARBOR_DOCK_TILES) clear(dock, Math.SQRT1_2);
    for (const berth of [...BERTHS, ...HARBOR_SQUAD_ANCHORAGES, ...COAST_ANCHORAGE_SLOTS,
        ...COAST_ANCHORAGE_SLOTS.map(coastFormationAnchor)]) clear(berth, HARBOR_MOORING_CLEARANCE);
    for (const node of HARBOR_LANE_NODES) clear(node, HARBOR_LANE_CLEARANCE);
    const node = id => HARBOR_LANE_NODES.find(n => n.id === id);
    for (const stop of ['harbor.west', 'coast.strand', 'coast.reed', 'coast.wall']) {
        for (const point of composeWaterPath(node('strait.mouth'), node(stop))) clear(point, HARBOR_LANE_CLEARANCE);
    }
    for (const { x0, x1, y0, y1 } of HARBOR_PIER_DECKS) {
        for (let u = x0; u <= x1; u += 0.5) for (let v = y0; v <= y1; v += 0.5) {
            clear({ tileX: u, tileY: v }, Math.SQRT1_2);
        }
    }
});

test('both rails sort along their bank, clear all work files and share the wall lamp clock', () => {
    const host = Object.create(worldLightSources);
    const rails = host._wallLanternSprites = buildTidalRails(VILLAGE_SURFACES, () => host._wallLanternsLit);
    assert.equal(rails.length, 2);
    const slots = BUILDING_DEFS.filter(b => ['harbor', 'forge', 'taskboard'].includes(b.type))
        .flatMap(b => [...b.visitTiles, ...APPROACH_FILES[b.type], ...VISIT_OVERFLOW_TILES[b.type]]);
    for (const slot of slots) {
        assert.equal(supportHeight(slot.tileX, slot.tileY), 0);
        const { x, y } = tileToWorld(slot);
        for (const rail of rails) {
            const { left, right, top, bottom } = rail.bounds;
            assert.ok(x + 12 < rail.x + left || x - 12 > rail.x + right ||
                y + 3 < rail.y + top || y - 48 > rail.y + bottom, JSON.stringify(slot));
        }
    }
    host._lastAtmosphere = { clock: { minuteOfDay: 720 } };
    assert.deepEqual(host._villageWallLanternLightSources({ beaconIntensity: 1 }), []);
    const glass = [];
    const ctx = { fillRect(x, y) { glass.push([x, y]); } };
    for (const r of rails) r.channels.emissive(ctx, r.x, r.y);
    assert.equal(glass.length, 0);
    host._lastAtmosphere = { clock: { minuteOfDay: 1320 } };
    const lights = host._villageWallLanternLightSources({ beaconIntensity: 0 });
    assert.equal(lights.length, rails.length);
    for (const r of rails) {
        const columns = r.occlusionColumns;
        const slope = r.id === 'tidal.harbor' ? 0.5 : -0.5;
        for (let i = 1; i < columns.length - 1; i++) {
            const { left, right, sortY } = columns[i];
            assert.equal(sortY, r.y + slope * (left + right) / 2);
        }
        const { x, y, height } = r.lanternFoot;
        r.channels.emissive(ctx, r.x, r.y);
        assert.ok(glass.some(([i, j]) => Math.abs(x - i) <= 1 && y - height === j));
        glass.length = 0;
    }
});
