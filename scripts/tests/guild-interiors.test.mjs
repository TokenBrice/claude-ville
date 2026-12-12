import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { BuildingSprite } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import {
    BUILDING_CUTAWAY_PROFILES, buildArchiveCutawayState, drawArchiveCutaway, drawHarborCutaway,
    drawMineCutaway, drawWatchtowerCutaway,
} from '../../claudeville/src/presentation/character-mode/BuildingCutaways.js';
import { getBuildingApertureProfile } from '../../claudeville/src/presentation/character-mode/BuildingVisualRegistry.js';
import { guildInteriorPixels } from '../../claudeville/src/presentation/character-mode/GuildInteriors.js';
import { getOpenFrontProfile, parseArchRows } from '../../claudeville/src/presentation/character-mode/OpenFront.js';

const rooms = Object.keys(BUILDING_CUTAWAY_PROFILES);
const galleries = ['forge', 'tavern', 'portal', 'taskboard'];
const palette = new Set(Object.values(ART_RAMPS).flat().map(c => parseInt(c.slice(1), 16)));

function art(type, layer) {
    const url = new URL(`../../claudeville/assets/sprites/buildings/building.${type}/${layer}.png`, import.meta.url);
    return PNG.sync.read(readFileSync(url));
}

function visit(plate, check) {
    const { pixels, left, top, width } = plate;
    let count = 0;
    for (let i = 0; i < pixels.length; i += 4) {
        if (!pixels[i + 3]) continue;
        count++;
        assert.equal(pixels[i + 3], 255);
        assert.ok(palette.has(pixels[i] << 16 | pixels[i + 1] << 8 | pixels[i + 2]));
        check(left + (i / 4) % width, top + Math.floor(i / (4 * width)));
    }
    assert.ok(count > width);
}

test('both plates fit each actual aperture silhouette, including the Archive buttresses', () => {
    for (const type of rooms) {
        const cut = getBuildingApertureProfile(type).cut;
        const mask = art(type, 'aperture');
        for (const front of [false, true]) {
            const plate = guildInteriorPixels(type, cut, front);
            assert.deepEqual(plate.pixels, guildInteriorPixels(type, cut, front).pixels);
            visit(plate, (x, y) => {
                assert.ok(mask.data[(y * mask.width + x) * 4 + 3], `${type} at ${x},${y}`);
            });
        }
    }
});

test('gallery furnishings clear the original lanterns, hearths, arch runs, plan slate and vortex', () => {
    for (const type of galleries) {
        const base = art(type, 'base');
        const emission = art(type, 'base.emissive');
        const arcade = getOpenFrontProfile(type);
        const posts = new Set();
        for (const [y, x, w] of parseArchRows(arcade?.frontArchRows)) {
            for (let i = 0; i < w; i++) posts.add(y * base.width + x + i);
        }
        visit(guildInteriorPixels(type), (x, y) => {
            const index = y * base.width + x;
            assert.equal(emission.data[index * 4 + 3], 0, `${type} emitter at ${x},${y}`);
            if (arcade) {
                assert.ok(base.data[index * 4 + 3], `${type} floor at ${x},${y}`);
                assert.ok(!posts.has(index), `${type} post at ${x},${y}`);
            }
            if (type === 'taskboard') assert.ok(y >= 116 + Math.floor((x - 82) / 2));
            if (type === 'portal') assert.ok(x < 110 || x > 203);
        });
    }
});

test('the busiest wall instruments and overflow fit above the occupied work positions', () => {
    for (const [type, paint, state] of [
        ['harbor', drawHarborCutaway, { signalRack: { lanterns: Array(4).fill({}), overflow: 99 } }],
        ['mine', drawMineCutaway, { crystalSeam: { clusters: Array(6).fill({}), overflow: 99 } }],
        ['watchtower', drawWatchtowerCutaway, { signalBoard: { lamps: Array(4).fill({}), overflow: 99 } }],
        ['archive', drawArchiveCutaway, buildArchiveCutawayState({
            compactions: Array.from({ length: 111 }, (_, i) => ({ id: String(i), timestamp: Date.UTC(2026, 5, 8, 12) + i })),
            now: new Date(Date.UTC(2026, 5, 8, 12)),
        })],
    ]) {
        const { cut, slots, occupant } = getBuildingApertureProfile(type);
        const lip = guildInteriorPixels(type, cut, true);
        const result = paint({
            fillRect(x, y, w, h) {
                for (let i = x; i < x + w; i++) for (let j = y; j < y + h; j++) {
                    assert.equal(lip.pixels[((j - lip.top) * lip.width + i - lip.left) * 4 + 3], 0);
                    for (const { at } of slots) {
                        if (Math.abs(Math.round(at[0]) - i) <= 2) {
                            assert.ok(j < Math.round(at[1]) - occupant.h, `${type} head at ${i},${j}`);
                        }
                    }
                }
            },
        }, state, { layer: 'wall' });
        assert.equal(result.overflowStamped, true);
        if (type === 'archive') continue;
        paint({
            fillRect(x, y, w, h) {
                for (let i = x; i < x + w; i++) for (let j = y; j < y + h; j++) {
                    assert.equal(lip.pixels[((j - lip.top) * lip.width + i - lip.left) * 4 + 3], 0,
                        `${type} work surface at ${i},${j}`);
                }
            },
        }, state, { layer: 'props' });
    }
});

function renderer(extra) {
    return Object.assign(Object.create(BuildingSprite.prototype), {
        assets: { getAnchor: () => [0, 0] },
        _roomSlotsByType: new Map(), agentSprites: [], _restZoom: 2,
        _drawCommandRitual() {}, _drawArchiveEnhancement() {}, _drawHarborMasterOffice() {},
        _drawWatchtowerFire() {}, _drawMineRitual() {}, _latestRitual() {}, _mineRailSpan() {},
        _drawOccupancyPennant() {}, _drawAttentionBannerBoard() {}, _drawCarvedMotif() {},
        _clipToSplitPass() {}, motionScale: 1, ...extra,
    });
}

test('each selected or Glass-opened room paints once across split passes and resident column replay', () => {
    const ctx = { save() {}, restore() {} };
    for (const type of rooms) {
        const building = { type }, entry = { id: 'building.' + type };
        const calls = [];
        const r = renderer({
            _apertureModel: { buildingType: type },
            _apertureProfile: getBuildingApertureProfile(type),
            enumerateDrawables: () => Array(3).fill({ kind: 'building-column', building, entry, wx: 0, wy: 0 }),
            _drawInspectionAperture(_ctx, b) { calls.push([b.type, !!this._ungradedOverlay]); },
        });
        r._drawFunctionalOverlay(ctx, building, entry, 0, 0, 'back', 220);
        r._drawFunctionalOverlay(ctx, building, entry, 0, 0, 'front', 220);
        r.drawGpuFunctionalOverlays(ctx);
        assert.deepEqual(calls, [[type, false], [type, true]]);
        r._apertureModel = null;
        r.drawGpuFunctionalOverlays(ctx);
        assert.equal(calls.length, 2);
    }
});

test('open rooms are cached native parts, sliced at building depth on both backends only at inspection zoom', t => {
    const old = globalThis.document;
    t.after(() => { if (old === undefined) delete globalThis.document; else globalThis.document = old; });
    globalThis.document = { createElement: () => ({ getContext: () => ({
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData() {},
    }) }) };
    for (const type of galleries) {
        const r = renderer({ _roomGlassLitPart: () => null, _restZoom: 1 });
        const building = { type }, entry = { id: 'building.' + type, layers: {} };
        assert.equal(r.partDrawsFor(entry, building, 0, 0).length, 0);
        r._restZoom = 2;
        const [whole] = r.partDrawsFor(entry, building, 0, 0);
        const [slice] = r.partDrawsFor(entry, building, 0, 0, 'column', null, [], { sx: whole.x + 3, sw: 16 });
        assert.equal(slice.image, whole.image);
        assert.equal(slice.textureKey, whole.textureKey);
        assert.deepEqual([slice.sx, slice.sw, slice.x], [3, 16, whole.x + 3]);
    }
});

test('resident inspection punches out only the actual pose in front of its column', () => {
    const removed = [];
    const ctx = {
        clearRect() {}, translate() {}, save() {}, restore() {},
        drawImage(...args) { removed.push([this.globalCompositeOperation, ...args]); },
    };
    const visitor = {
        x: 240, y: 210, _placeX: 240, _placeY: 210, _bodyBox: { left: -4, right: 4, top: -20, bottom: 0 },
        currentPoseCell: () => ({ canvas: 'pose', sx: 32, sy: 64, dx: 224, dy: 178, sw: 32, sh: 32 }),
    };
    const r = renderer({
        _ungradedOverlay: true, particleSortY: () => 201, _inspectionScratch: { getContext: () => ctx },
        agentSprites: [visitor, { ...visitor, _depthSortY: 199 }, { ...visitor, x: 485 }],
    });
    const cut = getBuildingApertureProfile('command').cut;
    const local = (x, y) => ({ x, y });
    const carve = r._inspectionOcclusion({ type: 'command' }, local, cut);
    carve.draw({ save() {}, drawImage() {}, restore() {} });
    assert.deepEqual(removed, [['destination-out', 'pose', 32, 64, 32, 32, 224, 178, 32, 32]]);
    r._ungradedOverlay = false;
    assert.equal(r._inspectionOcclusion({ type: 'command' }, local, cut), null);
});

test('a vacated desk stays vacant and a qualifying Harbor visitor retains their own observation', () => {
    const sailor = { agentId: 'push', status: 'working', observation: { state: 'stale' } };
    const clerk = { agentId: 'clerk' };
    const r = renderer({
        _apertureSessions: [clerk, { agentId: 'reader' }, sailor],
        _deskAssignments: new Map([['command', new Map([['clerk', 2]])]]),
    });
    const hall = getBuildingApertureProfile('command');
    const [last] = r._cutawayPlacements('command', { slots: [clerk] }, hall, null);
    assert.equal(last.at, hall.slots[2].at);
    const harbor = getBuildingApertureProfile('harbor');
    const [seat] = r._cutawayPlacements('harbor', { slots: r._apertureSessions.slice(0, 2) }, harbor, {
        harbor: { slots: [{ agentId: 'push' }, { agentId: null }] },
    });
    assert.equal(seat.at, harbor.slots[0].at);
    assert.equal(seat.slot, sailor);
});
