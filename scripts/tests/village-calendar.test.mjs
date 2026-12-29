import test from 'node:test';
import assert from 'node:assert/strict';

import {
    calendarDayKey,
    calendarDressingAt,
    calendarOccasionsAt,
    nextLocalMidnight,
    VillageCalendar,
} from '../../claudeville/src/presentation/character-mode/VillageCalendar.js';
import {
    CHRONICLE_DRESSING_ANCHORS,
    eclipseSkyKeyAt,
    PARTIAL_SOLAR_CAP,
    VILLAGE_CALENDAR_DRESSINGS,
} from '../../claudeville/src/config/villageCalendar.js';
import { VILLAGE_GATE, VILLAGE_GATE_GEOMETRY } from '../../claudeville/src/config/townPlan.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';

const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h, 0, 0);
const ids = (date) => calendarDressingAt(date).map((row) => row.id).sort();

test('the original lunar and solar keys and all 2028–2035 solar peaks resolve in UTC', () => {
    // New solar rows include NASA GSFC's coordinates of greatest eclipse.
    const peaks = [
        ['2026-03-03T11:33:37Z', 'moon', 'total', 1],
        ['2026-08-12T17:45:53Z', 'sun', 'total', 1],
        ['2026-08-28T04:12:52Z', 'moon', 'partial', 0.75],
        ['2027-02-06T15:59:35Z', 'sun', 'annular', 0.75],
        ['2027-08-02T10:06:29Z', 'sun', 'total', 1],
        ['2028-01-26T15:07:46Z', 'sun', 'annular', 0.75, 3, -52],
        ['2028-07-22T02:55:26Z', 'sun', 'total', 1, -16, 127],
        ['2029-01-14T17:12:34Z', 'sun', 'partial', 0.75, 64, -114],
        ['2029-06-12T04:05:00Z', 'sun', 'partial', 0.25, 67, -66],
        ['2029-07-11T15:36:05Z', 'sun', 'partial', 0.25, -64, -86],
        ['2029-12-05T15:02:44Z', 'sun', 'partial', 0.75, -68, 136],
        ['2030-06-01T06:27:59Z', 'sun', 'annular', 0.75, 57, 80],
        ['2030-11-25T06:50:23Z', 'sun', 'total', 1, -44, 71],
        ['2031-05-21T07:14:50Z', 'sun', 'annular', 0.75, 9, 72],
        ['2031-11-14T21:06:16Z', 'sun', 'hybrid', 1, -1, -138],
        ['2032-05-09T13:25:28Z', 'sun', 'annular', 0.75, -51, -7],
        ['2032-11-03T05:32:58Z', 'sun', 'partial', 0.75, 70, 133],
        ['2033-03-30T18:01:20Z', 'sun', 'total', 1, 71, -156],
        ['2033-09-23T13:53:16Z', 'sun', 'partial', 0.5, -72, -121],
        ['2034-03-20T10:17:30Z', 'sun', 'total', 1, 16, 22],
        ['2034-09-12T16:18:12Z', 'sun', 'annular', 0.75, -18, -73],
        ['2035-03-09T23:04:37Z', 'sun', 'annular', 0.75, -29, -155],
        ['2035-09-02T01:55:30Z', 'sun', 'total', 1, 29, 158],
    ];
    for (const [instant, body, type, strength, lat, lon] of peaks) {
        const id = `${body === 'sun' ? 'solar' : 'lunar'}-${instant.slice(0, 10)}`;
        assert.deepEqual(eclipseSkyKeyAt(Date.parse(instant)), { id, body, type, strength }, instant);
        if (lat != null) {
            const expected = type === 'partial' ? Math.min(strength, PARTIAL_SOLAR_CAP) : strength;
            assert.equal(eclipseSkyKeyAt(Date.parse(instant), { lat, lon })?.strength, expected, id);
        }
    }
});

test('solar windows include first contact and exclude last contact, even across UTC midnight', () => {
    for (const [start, end] of [
        ['2028-07-22T01:30:39Z', '2028-07-22T04:20:03Z'],
        ['2029-01-14T15:01:56Z', '2029-01-14T19:23:04Z'],
        ['2035-03-09T21:25:03Z', '2035-03-10T00:44:19Z'],
    ]) {
        const id = `solar-${start.slice(0, 10)}`;
        assert.equal(eclipseSkyKeyAt(Date.parse(start) - 1), null);
        assert.equal(eclipseSkyKeyAt(Date.parse(start)).id, id);
        assert.equal(eclipseSkyKeyAt(Date.parse(end) - 1).id, id);
        assert.equal(eclipseSkyKeyAt(Date.parse(end)), null);
    }
});

test('solar visibility distinguishes central, partial and distant sites through 2035', () => {
    const sydney = Date.parse('2028-07-22T02:55:26Z');
    assert.equal(eclipseSkyKeyAt(sydney, { lat: -33.87, lon: 151.21 }).strength, 1);
    assert.equal(eclipseSkyKeyAt(sydney, { lat: -37.81, lon: 144.96 }).strength, PARTIAL_SOLAR_CAP);
    assert.equal(eclipseSkyKeyAt(sydney, { lat: 51.48, lon: 0 }), null);
    const partial = Date.parse('2029-01-14T17:12:34Z');
    assert.equal(eclipseSkyKeyAt(partial, { lat: 40.71, lon: -74 }).strength, PARTIAL_SOLAR_CAP);
    assert.equal(eclipseSkyKeyAt(partial, { lat: -33.87, lon: 151.21 }), null);
    const pacific = Date.parse('2035-03-09T23:04:37Z');
    assert.equal(eclipseSkyKeyAt(pacific, { lat: -29, lon: 205 }).strength, 0.75);
    assert.equal(eclipseSkyKeyAt(pacific, { lat: -29, lon: 0 }), null);
});

test('winter solstice week: lantern garland, decorated pine, door wreaths', () => {
    const date = at(2026, 12, 21);
    assert.deepEqual(calendarOccasionsAt(date), ['winter-solstice', 'late-december']);
    assert.deepEqual(ids(date), ['archive-wreath', 'command-wreath', 'gate-garland-lights', 'plaza-pine']);
    // The week's edges are inclusive, the day either side is not.
    assert.ok(calendarOccasionsAt(at(2026, 12, 18)).includes('winter-solstice'));
    assert.ok(calendarOccasionsAt(at(2026, 12, 24)).includes('winter-solstice'));
    assert.ok(!calendarOccasionsAt(at(2026, 12, 25)).includes('winter-solstice'));
    assert.deepEqual(ids(at(2026, 12, 28)), ['archive-wreath', 'command-wreath']);
    assert.deepEqual(ids(at(2026, 12, 10)), []);
});

test('spring equinox week carries the blossom swag on the same anchor', () => {
    assert.deepEqual(ids(at(2026, 3, 20)), ['gate-garland-blossom']);
    assert.deepEqual(ids(at(2026, 3, 16)), []);
});

test('midsummer lays the bonfire; Jun 21 2026 is also a Sunday', () => {
    assert.deepEqual(calendarOccasionsAt(at(2026, 6, 21)), ['midsummer', 'weekend']);
    assert.deepEqual(ids(at(2026, 6, 21)), ['midsummer-bonfire', 'weekend-awning']);
    assert.deepEqual(ids(at(2026, 6, 25)), []); // a Thursday after the week
});

test('harvest dresses October; the weekend runs the side awning out', () => {
    assert.deepEqual(ids(at(2026, 10, 15)), ['harvest-pumpkins-avenue', 'harvest-pumpkins-civic', 'harvest-stook']);
    assert.deepEqual(ids(at(2026, 10, 10)), ['harvest-pumpkins-avenue', 'harvest-pumpkins-civic', 'harvest-stook', 'weekend-awning']);
    assert.deepEqual(ids(at(2026, 11, 7)), ['weekend-awning']);
    assert.deepEqual(ids(at(2026, 11, 9)), []);
});

test('windows are deterministic and never claim a Chronicle anchor', () => {
    const owned = new Set(CHRONICLE_DRESSING_ANCHORS);
    for (const row of VILLAGE_CALENDAR_DRESSINGS) assert.ok(!owned.has(row.anchor), row.id);
    for (let day = 0; day < 366; day++) {
        const date = new Date(2026, 0, 1 + day, 9);
        assert.deepEqual(ids(date), ids(new Date(date.getTime())));
        const anchors = calendarDressingAt(date).map((row) => row.anchor);
        assert.equal(new Set(anchors).size, anchors.length);
    }
});

test('the calendar rebakes at most once a local midnight and holds through a reveal', () => {
    const calendar = new VillageCalendar();
    const eve = at(2026, 12, 17, 23).getTime() + 50 * 60000; // 23:50
    assert.equal(calendar.update(eve), true); // first resolve: the late-December wreaths are up
    assert.equal(calendar.dayKey, '2026-12-17');
    assert.equal(calendar.update(eve + 60000), false);
    const midnight = nextLocalMidnight(eve);
    assert.equal(calendarDayKey(midnight), '2026-12-18');
    // A live release reveal holds the turn; it lands once the crown ends.
    assert.equal(calendar.update(midnight + 1000, { revealLive: true }), false);
    assert.equal(calendar.isActive('plaza-pine'), false);
    assert.equal(calendar.update(midnight + 2000), true);
    assert.equal(calendar.isActive('plaza-pine'), true);
    assert.equal(calendar.revision, 2);
    assert.equal(calendar.update(midnight + 3 * 3600000), false);
    assert.deepEqual(calendar.partStampsFor('command').map((row) => row.id), ['command-wreath']);
});

test('only the midsummer bonfire lights, and only on the lamps gate', () => {
    const calendar = new VillageCalendar();
    const noon = at(2026, 6, 21).getTime();
    calendar.update(noon, { lampsLit: false });
    assert.deepEqual(calendar.lightFixtures(), []);
    calendar.update(noon + 10 * 3600000, { lampsLit: true });
    const fires = calendar.lightFixtures();
    assert.equal(fires.length, 1);
    assert.equal(fires[0].id, 'calendar.midsummer-bonfire');
    const winter = new VillageCalendar();
    winter.update(at(2026, 12, 21, 22).getTime(), { lampsLit: true });
    assert.deepEqual(winter.lightFixtures(), []);
});

function recordingCtx() {
    const rects = [];
    return {
        rects,
        fillStyle: '',
        globalAlpha: 1,
        fillRect(x, y, w, h) { rects.push({ x, y, w, h, color: this.fillStyle, alpha: this.globalAlpha }); },
    };
}

test('prop dressings sit on whole world px, so their baked texels stay opaque', () => {
    // StaticPropSprite bakes with the origin's fraction in the translation: a
    // fractional origin smeared every fillRect texel to a faint ghost.
    const sprites = new VillageCalendar().buildPropSprites();
    assert.ok(sprites.length > 0);
    for (const sprite of sprites) {
        assert.ok(Math.abs(sprite.x - Math.round(sprite.x)) < 1e-6, `${sprite.id} x ${sprite.x}`);
        assert.ok(Math.abs(sprite.y - Math.round(sprite.y)) < 1e-6, `${sprite.id} y ${sprite.y}`);
    }
});

test('the gate garland swags lantern to lantern in front of the gatehouse columns', () => {
    const calendar = new VillageCalendar();
    calendar.update(at(2026, 12, 21, 13).getTime(), { lampsLit: false });
    const garland = calendar.buildPropSprites().find((s) => s.id === 'calendar.gate-garland-lights');
    const ctx = recordingCtx();
    garland.drawFn(ctx, garland.x, garland.y);
    const cord = ctx.rects.filter((r) => r.color === '#3a2a1e');
    assert.ok(cord.length > 60, 'the cord paints');
    const { left, right, top, bottom } = garland.bounds;
    const xs = new Set();
    for (const r of ctx.rects) {
        assert.ok(Number.isInteger(r.x) && Number.isInteger(r.y), 'whole texels');
        assert.ok(r.x >= garland.x + left && r.x + r.w <= garland.x + right, 'inside the bounds (x)');
        assert.ok(r.y >= garland.y + top && r.y + r.h <= garland.y + bottom, 'inside the bounds (y)');
    }
    for (const r of cord) xs.add(r.x);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    assert.equal(xs.size, maxX - minX + 1, 'one unbroken cord');
    // Each end rests on a gate lantern's bracket arm (tip 5 px out of the
    // face at lanternX, 34 px up).
    const gate = tileToWorld(VILLAGE_GATE.tileX, VILLAGE_GATE.tileY);
    const arm = (dx) => tileToWorld(VILLAGE_GATE.tileX + dx, VILLAGE_GATE.tileY + VILLAGE_GATE_GEOMETRY.blockHalfDepth);
    const [west, east] = VILLAGE_GATE_GEOMETRY.lanternX.map(arm);
    assert.ok(Math.abs(minX - (Math.round(west.x) - 3)) <= 1, `west end ${minX}`);
    assert.ok(Math.abs(maxX - (Math.round(east.x) - 3)) <= 1, `east end ${maxX}`);
    // Every slice sorts after the gatehouse slice on its centre line (slope
    // 1/2 from the gate origin) wherever the two overlap on screen.
    assert.ok(garland.occlusionColumns?.length > 1);
    for (const column of garland.occlusionColumns) {
        const x0 = garland.x + Math.max(column.left, left);
        const x1 = garland.x + Math.min(column.right, right);
        for (const x of [x0, x1]) {
            assert.ok(column.sortY > gate.y + (x - gate.x) / 2, `slice ${column.index} in front of the gate at x ${x}`);
        }
    }
});

test('the solstice garland bulbs burn on the lamps gate without a fixture light', () => {
    const calendar = new VillageCalendar();
    const garland = calendar.buildPropSprites().find((s) => s.id === 'calendar.gate-garland-lights');
    const day = at(2026, 12, 21, 13).getTime();
    calendar.update(day, { lampsLit: false });
    const dark = recordingCtx();
    garland.channels.emissive(dark, garland.x, garland.y);
    assert.equal(dark.rects.length, 0);
    const revision = garland._gpuCacheRevision;
    calendar.update(day + 9 * 3600000, { lampsLit: true });
    assert.ok(garland._gpuCacheRevision > revision, 'lighting the lamps rebakes the bulbs');
    const lit = recordingCtx();
    garland.channels.emissive(lit, garland.x, garland.y);
    assert.ok(lit.rects.length > 10);
    assert.ok(lit.rects.every((r) => r.color !== '#3a2a1e' && r.alpha < 1), 'glass only, at the lantern emissive share');
    assert.deepEqual(calendar.lightFixtures(), []);
});

test('midsummer bonfire flame paints stepped tongues on the lamps gate within its sprite footprint', () => {
    const calendar = new VillageCalendar();
    const bonfire = calendar.buildPropSprites().find((s) => s.id === 'calendar.midsummer-bonfire');
    const midsummer = at(2026, 6, 21, 22).getTime();
    calendar.update(midsummer, { lampsLit: false });
    const dark = recordingCtx();
    bonfire.channels.emissive(dark, bonfire.x, bonfire.y);
    assert.equal(dark.rects.length, 0);

    calendar.update(midsummer, { lampsLit: true });
    const lit = recordingCtx();
    bonfire.channels.emissive(lit, bonfire.x, bonfire.y);
    assert.ok(lit.rects.length >= 16, 'stepped bonfire flame paints rim, mid, and core tongues');
    for (const r of lit.rects) {
        assert.ok(r.x >= bonfire.x - 16 && r.x + r.w <= bonfire.x + 16, 'flame x stays inside 32px footprint');
        assert.ok(r.y >= bonfire.y - 26 && r.y + r.h <= bonfire.y, 'flame y stays above ground anchor');
    }
});
