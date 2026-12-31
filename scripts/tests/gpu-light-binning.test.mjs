import test from 'node:test';
import assert from 'node:assert/strict';
import { packReceiverTiles } from '../../claudeville/src/presentation/character-mode/gpu/GpuFrameState.js';

import {
    FIXTURE_LIGHT_RESERVE,
    LIGHT_ROLE_CODES,
    LIGHT_TILE_PX,
    LIGHT_TILE_SLOTS,
    LIGHT_TILE_STRIDE,
    WATER_COLUMN_REACH,
    binGpuLights,
    clampGpuLights,
} from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';

// A feed slot as PostFxFeed builds it: world foot, ground radius, emitter
// height and the V5 role code.
function light(id, footX, footY, { role = 'point', radius = 40, height = 16, priority = 0, intensity = 1 } = {}) {
    return {
        id,
        x: footX,
        y: footY,
        footX,
        footY,
        radiusWorld: radius,
        height,
        role: LIGHT_ROLE_CODES[role],
        attention: role === 'attention',
        priority,
        intensity,
    };
}

// Backing store 1024x640 at scale 1, camera at the world origin, so a world
// point (x, y) is backing px (x, y).
const VIEW = { cameraX: 0, cameraY: 0, scale: 1, width: 1024, height: 640 };

// The light indices the clustered walk visits for the fragment at backing px
// (x, y): the tile's count, then that many slots.
function tileWalk(bins, x, y) {
    const tile = Math.floor(y / LIGHT_TILE_PX) * bins.tilesX + Math.floor(x / LIGHT_TILE_PX);
    const base = tile * LIGHT_TILE_STRIDE;
    const count = bins.index[base];
    return Array.from(bins.index.subarray(base + 1, base + 1 + count));
}

test('admission ranks attention > aperture > fixture > point before priority', () => {
    const lights = [
        light('point', 100, 300, { priority: 99, intensity: 9 }),
        light('fixture', 300, 300, { role: 'fixture', priority: 5 }),
        light('aperture', 500, 300, { role: 'aperture', priority: 0 }),
        light('attention', 700, 300, { role: 'attention', priority: -5 }),
    ];
    const ranked = clampGpuLights(lights, 64, 64);
    assert.deepEqual(ranked.map(l => l.id), ['attention', 'aperture', 'fixture', 'point']);

    // A count of four admits in that order (one slot, half of four's two, is
    // held for the visible fixture and the fixture takes it).
    const bins = binGpuLights(ranked, { ...VIEW, cap: 4 });
    assert.deepEqual(bins.admitted.map(l => l.id), ['attention', 'aperture', 'fixture', 'point']);
    // A count of two holds its one fixture slot: the aperture waits (T4).
    const tight = binGpuLights(ranked, { ...VIEW, cap: 2 });
    assert.deepEqual(tight.admitted.map(l => l.id), ['attention', 'fixture']);
    assert.equal(tight.overCap, 2);

    // An attention light is admitted past a zero count; the others are not.
    const none = binGpuLights(ranked, { ...VIEW, cap: 0 });
    assert.deepEqual(none.admitted.map(l => l.id), ['attention']);
});

test('T4: at MINIMAL the lamps and braziers keep their slots ahead of windows and attention', () => {
    // Spread over the backing store so no tile fills: 3 attention lights,
    // 30 lit windows, 15 lamps, 5 hearths.
    const at = (i) => [40 + (i % 16) * 60, 40 + Math.floor(i / 16) * 120];
    let i = 0;
    const lights = [
        ...Array.from({ length: 3 }, (_, n) => light(`attention:${n}`, ...at(i++), { role: 'attention' })),
        ...Array.from({ length: 30 }, (_, n) => light(`window${n}`, ...at(i++), { role: 'aperture', priority: 5 })),
        ...Array.from({ length: 15 }, (_, n) => light(`lamp${n}`, ...at(i++), { role: 'fixture' })),
        ...Array.from({ length: 5 }, (_, n) => light(`hearth${n}`, ...at(i++))),
    ];
    const ranked = clampGpuLights(lights, 256, 256);
    const count = (bins, prefix) => bins.admitted.filter(l => l.id.startsWith(prefix)).length;
    const minimal = binGpuLights(ranked, { ...VIEW, cap: 24 });
    assert.equal(minimal.tileFull, 0);
    assert.equal(count(minimal, 'attention:'), 3, 'attention stays past the count');
    assert.equal(count(minimal, 'lamp'), 12, 'twelve lamps keep their pools');
    assert.equal(count(minimal, 'window'), 9);
    assert.equal(minimal.admitted.length, 24);
    // Fewer fixtures than the reserve: the unused slots go back to windows.
    const fewLamps = clampGpuLights(lights.filter(l => !/^lamp([3-9]|1\d)$/.test(l.id)), 256, 256);
    const few = binGpuLights(fewLamps, { ...VIEW, cap: 24 });
    assert.equal(count(few, 'lamp'), 3);
    assert.equal(count(few, 'window'), 18);
    // FULL has room for everything.
    const full = binGpuLights(ranked, { ...VIEW, cap: 128 });
    assert.equal(full.admitted.length, lights.length);
    // NE P2.6 — FIXTURE_LIGHT_RESERVE 24 holds up to 24 fixtures at REDUCED (64)
    // while keeping half-cap (12) at MINIMAL (24).
    assert.equal(FIXTURE_LIGHT_RESERVE, 24);
    assert.equal(LIGHT_TILE_SLOTS, 24);
    const wideAt = (k) => [30 + (k % 16) * 62, 30 + Math.floor(k / 16) * 90];
    let w = 0;
    const denseFixtures = clampGpuLights([
        ...Array.from({ length: 50 }, (_, n) => light(`win${n}`, ...wideAt(w++), { role: 'aperture', priority: 5, radius: 18 })),
        ...Array.from({ length: 28 }, (_, n) => light(`fix${n}`, ...wideAt(w++), { role: 'fixture', radius: 18 })),
    ], 256, 256);
    const reduced = binGpuLights(denseFixtures, { ...VIEW, cap: 64 });
    assert.equal(count(reduced, 'fix'), FIXTURE_LIGHT_RESERVE, 'REDUCED reserves all 24 fixture slots');
    assert.equal(count(reduced, 'win'), 64 - FIXTURE_LIGHT_RESERVE);
});

test('a full tile rejects later lights there but not elsewhere on screen', () => {
    const crowd = Array.from({ length: LIGHT_TILE_SLOTS + 4 }, (_, i) => light(`p${String(i).padStart(2, '0')}`, 200, 320));
    const far = light('far', 900, 330);
    const ranked = clampGpuLights([...crowd, far], 256, 256);
    const bins = binGpuLights(ranked, { ...VIEW, cap: 128 });
    assert.equal(bins.tileFull, 4);
    assert.equal(bins.maxPerTile, LIGHT_TILE_SLOTS);
    assert.ok(bins.admitted.some(l => l.id === 'far'), 'a light in free tiles is still admitted');
    // The first LIGHT_TILE_SLOTS (24) in rank order win the crowded tiles.
    const admittedCrowd = bins.admitted.filter(l => l.id !== 'far').map(l => l.id);
    assert.deepEqual(admittedCrowd, crowd.slice(0, LIGHT_TILE_SLOTS).map(l => l.id));

    // An attention light standing in the crowd ranks first, so it keeps a
    // slot and one crowd light more is turned away.
    const withAttention = clampGpuLights([...crowd, light('attention:a', 200, 320, { role: 'attention' })], 256, 256);
    const bins2 = binGpuLights(withAttention, { ...VIEW, cap: 128 });
    assert.equal(bins2.admitted[0].id, 'attention:a');
    assert.equal(bins2.admitted.length, LIGHT_TILE_SLOTS);
    assert.equal(bins2.tileFull, 5);
});

test('lights off the backing store are culled, not admitted', () => {
    const ranked = clampGpuLights([light('on', 400, 300), light('off', 4000, 300)], 64, 64);
    const bins = binGpuLights(ranked, { ...VIEW, cap: 64 });
    assert.deepEqual(bins.admitted.map(l => l.id), ['on']);
    assert.equal(bins.culled, 1);
});

test('the clustered walk visits every admitted light wherever it can light, in admission order', () => {
    // A deterministic scatter of every role, with columns and tall facades.
    const roles = ['point', 'aperture', 'fixture', 'attention'];
    const lights = [];
    let seed = 7;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 90; i++) {
        lights.push(light(`l${i}`, Math.round(rand() * 1100 - 40), Math.round(rand() * 720 - 40), {
            role: roles[i % 4],
            radius: 24 + Math.round(rand() * 80),
            height: Math.round(rand() * 100),
            priority: Math.round(rand() * 4),
        }));
    }
    const ranked = clampGpuLights(lights, 256, 256);
    const bins = binGpuLights(ranked, { ...VIEW, cap: 48 });
    assert.ok(bins.admitted.length > 20, `${bins.admitted.length} admitted`);
    const slotOf = new Map(bins.admitted.map((l, slot) => [l, slot]));

    // Points each admitted light certainly reaches: its foot, its pool's rim
    // on the ground either side, a wall pixel at its own height above the
    // foot, and for an aperture or fixture its water column's last row.
    for (const l of bins.admitted) {
        const slot = slotOf.get(l);
        const points = [
            [l.footX, l.footY],
            [l.footX - l.radiusWorld + 1, l.footY],
            [l.footX + l.radiusWorld - 1, l.footY],
            [l.footX, l.footY - l.height],
        ];
        if (l.role === LIGHT_ROLE_CODES.aperture || l.role === LIGHT_ROLE_CODES.fixture) {
            points.push([l.footX, l.footY + WATER_COLUMN_REACH * l.radiusWorld - 1]);
        }
        for (const [x, y] of points) {
            if (x < 0 || y < 0 || x >= VIEW.width || y >= VIEW.height) continue;
            assert.ok(tileWalk(bins, x, y).includes(slot), `${l.id} missing from the tile at ${x},${y}`);
        }
    }
    // Each tile walks its lights in admission order, and only admitted ones:
    // the clustered walk is the flat walk restricted to the tile.
    for (let ty = 0; ty < bins.tilesY; ty++) {
        for (let tx = 0; tx < bins.tilesX; tx++) {
            const walk = tileWalk(bins, tx * LIGHT_TILE_PX, ty * LIGHT_TILE_PX);
            assert.ok(walk.length <= LIGHT_TILE_SLOTS);
            for (let k = 0; k < walk.length; k++) {
                assert.ok(walk[k] < bins.admitted.length);
                if (k > 0) assert.ok(walk[k] > walk[k - 1], `tile ${tx},${ty} out of order`);
            }
        }
    }
});

test('packed receiver masks keep union order, all 24 bits, and global indices through 255', () => {
    const admitted = Array.from({ length: 256 }, (_, n) => light(String(n), 30, 30, { role: n % 2 ? 'fixture' : 'point' }));
    const index = Uint16Array.from([24, ...Array.from({ length: 24 }, (_, i) => 232 + i)]);
    const before = index.slice();
    const words = packReceiverTiles({ tilesX: 1, admitted, index }, { xy: [0, 0], scale: 1 }, false, new Uint16Array(25).fill(65535));
    assert.deepEqual(index, before);
    assert.equal(words[0], 24);
    for (let i = 0; i < 24; i++) assert.equal((words[1 + (i >> 1)] >> (8 * (i & 1))) & 255, index[i + 1]);
    assert.deepEqual([...words.slice(13)], [65535, 255, 65535, 255, 0xaaaa, 0xaa, 0, 0, 0, 0, 0, 0]);
});

test('ground, upright and water masks conservatively cover each projected reach including wet and water-only columns', () => {
    const lights = [
        light('attention', 181, 115, { role: 'attention' }),
        light('lamp', 125, 124, { role: 'fixture', radius: 55, height: 77 }),
        { ...light('beacon', 166, 107, { role: 'fixture', radius: 32, height: 81 }), waterOnly: true, columnReach: 2 },
        light('point', 91, 218),
    ];
    for (const wet of [false, true]) for (const scale of [1, 1.37, 2]) {
        const view = { ...VIEW, cap: 24, scale, cameraX: -20.25, cameraY: 6.125, wet };
        const bins = binGpuLights(lights, view);
        const packed = packReceiverTiles(bins, { xy: [view.cameraX, view.cameraY], scale }, wet);
        const hit = (tx, ty, x0, y0, x1, y1) => (x0 - 1 + view.cameraX) * scale - 2 < (tx + 1) * 64
            && (x1 + 1 + view.cameraX) * scale + 2 >= tx * 64
            && (y0 - 1 + view.cameraY) * scale - 2 < (ty + 1) * 64
            && (y1 + 1 + view.cameraY) * scale + 2 >= ty * 64;
        for (let y = 0; y < bins.tilesY; y++) for (let x = 0; x < bins.tilesX; x++) {
            const base = (y * bins.tilesX + x) * 25;
            const union = tileWalk(bins, x * 64, y * 64);
            assert.equal(packed[base], union.length);
            for (const [n, slot] of union.entries()) {
                const l = bins.admitted[slot];
                const { footX: fx, footY: fy, radiusWorld: r, waterOnly } = l;
                const start = fy + (waterOnly ? l.height : 0);
                const half = 7 + Math.floor(r / 32);
                const mask = offset => Boolean(packed[base + offset + (n >> 4)] & (1 << (n & 15)));
                assert.equal(mask(13), !waterOnly && hit(x, y, fx - r, fy - r / 2, fx + r, fy + r * (wet ? 1.3 : 0.5)));
                assert.equal(mask(15), !waterOnly);
                assert.equal(mask(17), l.role === LIGHT_ROLE_CODES.fixture && hit(x, y, fx - half, start - 2,
                    fx + half, start + 1.8 * r * (l.columnReach || 1) + 2));
            }
        }
    }
});
