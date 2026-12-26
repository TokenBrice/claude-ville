import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
    SHADE_CEILING_STEP,
    SHADE_CELL_H,
    SHADE_CELL_W,
    SHADE_TIP_MIN_PX,
    SHADE_TIP_SHARE,
    buildShadeField,
    convexHull,
    createShadeFieldBuild,
    facet,
    latheProfile,
    latheStamp,
    masonryFacets,
    massingFacets,
    paintShadeCells,
    releaseShadeField,
    shadeBayer,
    shadeCeilingAt,
    shadeCoverageAt,
    shadeFieldRect,
    shadeFieldFor,
    shadeFieldPending,
    shadeFieldTexture,
    shadeGroundAt,
    shadeLitShareAt,
    shadePointAt,
    solidFacets,
} from '../../claudeville/src/presentation/character-mode/ShadeField.js';
import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { LANDMARK_MASSING, PROP_MASSING } from '../../claudeville/src/config/landmarkMassing.js';
import { VILLAGE_WALL_ROUTES } from '../../claudeville/src/config/townPlan.js';
import { footprintFieldRect } from '../../claudeville/src/presentation/character-mode/FootprintField.js';
import { buildingCenterToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { frameShadeLayer, frameSunShade, setFrameCastLighting } from '../../claudeville/src/presentation/character-mode/RakingLight.js';

// A small field in plain world px: 2x1 cells from (0, 0).
const RECT = Object.freeze({ originX: 0, originY: 0, cellW: SHADE_CELL_W, cellH: SHADE_CELL_H, cols: 200, rows: 200 });
const plain = (tx, ty) => [tx, ty];
const box = (x0, y0, x1, y1, top) => solidFacets({ kind: 'box', at: [x0, y0, x1, y1], top }, plain);

test('the field covers the footprint rect in 2x1 world-px cells', () => {
    const rect = shadeFieldRect();
    const footprint = footprintFieldRect();
    assert.equal(rect.originX, footprint.originX);
    assert.equal(rect.originY, footprint.originY);
    assert.equal(rect.cols * rect.cellW, footprint.width * footprint.cell);
    assert.equal(rect.rows * rect.cellH, footprint.height * footprint.cell);
    assert.deepEqual([rect.cellW, rect.cellH], [2, 1]);
});

test('a box holds its own top under itself and a ceiling falling one px per px of sweep', () => {
    // 40 px tall, shadow 2 world px per px of height, straight along +x.
    const field = buildShadeField({ rect: RECT, sweep: { sx: 2, sy: 0 }, facets: box(20, 40, 60, 80, 40) });
    assert.equal(shadeCeilingAt(field, 40, 60), 40, 'under the box');
    // 21 px past the far wall (x = 60): the ray climbs 21 / 2 px before it meets the box.
    assert.equal(shadeCeilingAt(field, 81, 60), Math.round(40 - 21 / 2));
    assert.equal(shadeCeilingAt(field, 60 + 40 * 2 + 3, 60), 0, 'past the tip');
    assert.equal(shadeCeilingAt(field, 15, 60), 0, 'up-sun of the box');
    assert.equal(shadeCeilingAt(field, 81, 30), 0, 'beside the shadow');
    // The receiver test: a point 10 px up is shaded while the ceiling clears it.
    assert.equal(shadePointAt(field, 81, 60, 10), true);
    assert.equal(shadePointAt(field, 81, 60, 35), false);
    assert.equal(shadeLitShareAt(field, 40, 60, 80), 0.5, 'half of an 80-px air column stands in the sun');
    assert.equal(shadeLitShareAt(field, 15, 60, 80), 1);
});

test('the ceiling byte counts 2 px, so a mass up to 510 px keeps its top', () => {
    const field = buildShadeField({ rect: RECT, sweep: { sx: 0.1, sy: 0 }, facets: box(20, 40, 60, 80, 320) });
    assert.equal(shadeCeilingAt(field, 40, 60), 320);
    assert.equal(field.data[(60 * RECT.cols + 20) * 2], 320 / SHADE_CEILING_STEP);
    assert.equal(shadeFieldTexture(field).ceilingStep, SHADE_CEILING_STEP);
    assert.equal(shadeCoverageAt(field, 60 + 20, 60), 1, 'the ground rule never saturates with height');
});

test('the sweep takes the shadow with it in both axes', () => {
    const field = buildShadeField({ rect: RECT, sweep: { sx: 1, sy: 0.5 }, facets: box(40, 40, 60, 60, 30) });
    // The far corner (60, 60) throws its top 30 px along the sweep.
    assert.ok(shadeCeilingAt(field, 60 + 20, 60 + 10) >= 9);
    assert.equal(shadeCeilingAt(field, 60 + 33, 60 + 16), 0);
    assert.equal(shadeCeilingAt(field, 60 + 20, 40 - 4), 0, 'no shadow up-sweep in y');
});

test('a gable is exact: the ridge height under the ridge, the eave at the eave', () => {
    const facets = solidFacets({ kind: 'gable', at: [20, 20, 80, 60], eave: 20, ridge: 40, axis: 'x' }, plain);
    assert.equal(facets.length, 2);
    const field = buildShadeField({ rect: RECT, sweep: { sx: 0, sy: 0 }, facets });
    assert.equal(shadeCeilingAt(field, 50, 40.5), 40, 'ridge');
    assert.ok(Math.abs(shadeCeilingAt(field, 50, 30.5) - 30) <= 1, 'half way up the pitch');
    assert.ok(shadeCeilingAt(field, 50, 20.5) <= 21, 'eave');
    // Swept across the ridge, the ceiling behind it is the ridge's, falling with distance.
    const swept = buildShadeField({ rect: RECT, sweep: { sx: 0, sy: 1 }, facets });
    assert.ok(Math.abs(shadeCeilingAt(swept, 50, 50.5) - 30) <= 1, 'the lee pitch lies in the ridge shadow');
    assert.ok(Math.abs(shadeCeilingAt(swept, 50, 70.5) - 10) <= 1, 'past the lee eave the ridge still shades');
});

test('overlapping shadows take the maximum, never a sum', () => {
    const tall = box(20, 40, 40, 80, 60);
    const low = box(60, 40, 80, 80, 20);
    const both = buildShadeField({ rect: RECT, sweep: { sx: 2, sy: 0 }, facets: [...tall, ...low] });
    const tallOnly = buildShadeField({ rect: RECT, sweep: { sx: 2, sy: 0 }, facets: tall });
    const lowOnly = buildShadeField({ rect: RECT, sweep: { sx: 2, sy: 0 }, facets: low });
    for (const x of [45, 70, 90, 110, 150]) {
        const expected = Math.max(shadeCeilingAt(tallOnly, x, 60), shadeCeilingAt(lowOnly, x, 60));
        assert.equal(shadeCeilingAt(both, x, 60), expected, `ceiling at x ${x}`);
        assert.equal(shadeCoverageAt(both, x, 60), Math.max(shadeCoverageAt(tallOnly, x, 60), shadeCoverageAt(lowOnly, x, 60)));
    }
    assert.equal(shadeCoverageAt(both, 70, 60), 1, 'solid where either is solid');
});

test('ground coverage is solid in the shadow and dissolves over its tip', () => {
    const top = 80;
    const field = buildShadeField({ rect: RECT, sweep: { sx: 1, sy: 0 }, facets: box(20, 40, 40, 80, top) });
    const tip = Math.max(SHADE_TIP_MIN_PX, SHADE_TIP_SHARE * top);
    assert.equal(shadeCoverageAt(field, 41 + 10, 60), 1);
    // Ceiling `tip / 2` px: half coverage, drawn as an ordered dither.
    const half = shadeCoverageAt(field, 40 + top - tip / 2 + 1, 60);
    assert.ok(half > 0.35 && half < 0.65, `half coverage in the tip, got ${half}`);
    assert.equal(shadeCoverageAt(field, 40 + top + 4, 60), 0);
    let shaded = 0;
    let cells = 0;
    for (let x = 40 + top - tip; x < 40 + top; x += SHADE_CELL_W) {
        for (let y = 44; y < 76; y++) {
            cells++;
            if (shadeGroundAt(field, x, y)) shaded++;
        }
    }
    assert.ok(shaded > cells * 0.3 && shaded < cells * 0.7, 'the tip is a broken course, neither solid nor empty');
    // The rule itself: coverage against the cell's Bayer threshold.
    const col = Math.floor(100 / SHADE_CELL_W);
    assert.equal(shadeGroundAt(field, 100, 60), field.data[(60 * RECT.cols + col) * 2 + 1] > shadeBayer(col, 60) * 255);
    assert.ok(shadeBayer(0, 0) > 0 && shadeBayer(3, 3) < 1);
});

test('a build spread over slices is the build run at once', () => {
    const facets = [
        ...box(20, 40, 60, 80, 50),
        ...solidFacets({ kind: 'cone', centre: [120, 100], radius: 20, eave: 30, apex: 70 }, plain),
        ...solidFacets({ kind: 'dome', centre: [60, 150], radius: 24, eave: 20, apex: 44 }, plain),
    ];
    const profile = latheProfile(new Uint8Array(16 * 40).fill(255), 16, 40, 39);
    const lathes = [{ x: 150, y: 60, profile, key: 'post' }, { x: 100, y: 30, profile, key: 'post' }];
    const options = { rect: RECT, sweep: { sx: 1.5, sy: 0.4 }, facets, lathes };
    const whole = buildShadeField(options);
    const job = createShadeFieldBuild(options);
    let steps = 0;
    while (!job.step(0)) steps++;
    assert.ok(steps > 3, 'a zero budget yields between rows');
    assert.equal(job.done, true);
    assert.deepEqual(job.field.data, whole.data);
    assert.deepEqual(job.field.bounds, whole.bounds);
    // A reused buffer is cleared first.
    const reused = buildShadeField({ ...options, facets: [], lathes: [], data: whole.data });
    assert.equal(reused.bounds, null);
    assert.ok(reused.data.every(value => value === 0));
});

test('round solids keep the circle\'s width on both screen axes', () => {
    const [disc] = solidFacets({ kind: 'cylinder', centre: [0, 0], radius: 10, top: 30 }, plain);
    const reach = (ax, ay) => Math.max(...Array.from(disc.x, (x, i) => x * ax + disc.y[i] * ay));
    // The screen axes are the tile diagonals.
    for (const [ax, ay] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        assert.ok(Math.abs(reach(ax, ay) / Math.SQRT2 - 10) < 1e-9);
    }
    const dome = solidFacets({ kind: 'dome', centre: [0, 0], radius: 10, eave: 20, apex: 40 }, plain);
    assert.ok(dome.every(f => f.height === 40 && f.top <= 40));
    assert.equal(Math.max(...dome.map(f => f.top)), 40);
    assert.throws(() => solidFacets({ kind: 'spire' }, plain), RangeError);
});

test('a lathe profile reads a silhouette as stacked discs; a thin crown is porous', () => {
    const width = 20;
    const height = 12;
    const alpha = new Uint8Array(width * height);
    // Rows 0-5: a full crown 12 wide. Rows 6-11: a 2-px trunk.
    for (let row = 0; row < 6; row++) for (let col = 4; col < 16; col++) alpha[row * width + col] = 255;
    for (let row = 6; row < 12; row++) for (let col = 9; col < 11; col++) alpha[row * width + col] = 255;
    const profile = latheProfile(alpha, width, height, 11, { axis: 10, footCol: 10 });
    assert.equal(profile.height, 12);
    assert.equal(profile.slabs.length, 6);
    const trunk = profile.slabs[0];
    const crown = profile.slabs[profile.slabs.length - 1];
    assert.deepEqual([trunk.z0, trunk.z1], [0, 2]);
    assert.ok(trunk.r < 2 && crown.r === 6);
    assert.equal(crown.cov, 1);
    assert.equal(crown.cx, 0, 'slabs sit on the given axis');
    // The same crown with three texels in four gone: bare twigs.
    for (let row = 0; row < 6; row++) for (let col = 4; col < 16; col++) if ((row + col) % 4) alpha[row * width + col] = 0;
    const bare = latheProfile(alpha, width, height, 11, { axis: 10, footCol: 10 });
    const twigs = bare.slabs[bare.slabs.length - 1];
    assert.ok(twigs.cov > 0.2 && twigs.cov < 0.5, `a bare crown thins, got ${twigs.cov}`);
    // A leafy crown with chinks (two texels in three) shades solid: a coverage
    // just under 1 left a lattice of lit dots in the middle of its shadow.
    for (let row = 0; row < 6; row++) for (let col = 4; col < 16; col++) alpha[row * width + col] = (row + col) % 3 ? 255 : 0;
    const leafy = latheProfile(alpha, width, height, 11, { axis: 10, footCol: 10 });
    assert.ok(leafy.slabs.slice(-3).every(slab => slab.cov === 1), 'a crown at least half filled is solid');
});

test('the quarry aqueduct shades its piers and its arch, and the sun passes under the arch', () => {
    const at = (tx, ty) => [200 + tx * 32, 100 + ty * 16];
    const rect = { originX: 0, originY: 0, cellW: SHADE_CELL_W, cellH: SHADE_CELL_H, cols: 400, rows: 220 };
    const facets = PROP_MASSING['quarry.aqueduct'].solids.flatMap(solid => solidFacets(solid, at));
    const field = buildShadeField({ rect, sweep: { sx: 1, sy: 0 }, facets });
    const cover = (tx, ty) => shadeCoverageAt(field, ...at(tx, ty));
    for (const tx of [0.5, 1, 2]) {
        assert.equal(cover(tx, -0.8), 1, 'the far pier shades the ground beside it');
        assert.equal(cover(tx, 2.4), 1, 'so does the near pier');
        assert.equal(cover(tx, 0.8), 0, 'light comes through the opening');
        assert.equal(cover(tx, -2.8), 0, 'and through the gap to the lone pier');
    }
    // One px of shadow per px of height: the crown's underside is 104 px up.
    assert.ok(cover(3.6, 0.8) > 0, 'the crown\'s own shadow lies farther out');
});

test('a raised deck takes only the shade that falls on it, at its own height', () => {
    // A 24-px deck, drawn 24 px up the screen from its plan (y 100-140).
    const deck = (x0, x1, top) => facet([[x0, 100, top], [x1, 100, top], [x1, 140, top], [x0, 140, top]], { deck: true });
    const sweep = { sx: 1, sy: 0 };
    const drawn = (field, x, y, top) => shadeCoverageAt(field, x, y - top);
    const bare = buildShadeField({ rect: RECT, sweep, facets: [deck(40, 160, 24)] });
    for (const x of [42, 100, 158]) for (const y of [102, 120, 138]) assert.equal(drawn(bare, x, y, 24), 0, `a bare deck is lit at ${x}, ${y}`);
    assert.equal(shadeCoverageAt(bare, 100, 139), 0, 'and so is its cliff');
    assert.equal(shadeCoverageAt(bare, 165, 130), 1, 'the ground in its lee is shaded');
    assert.equal(shadeCoverageAt(bare, 160 + 26, 130), 0, 'as far as its top throws');
    const away = buildShadeField({ rect: RECT, sweep: { sx: 0, sy: 1 }, facets: [deck(40, 160, 24)] });
    assert.equal(drawn(away, 100, 120, 24), 0, 'lit from behind the deck is lit');
    assert.equal(shadeCoverageAt(away, 100, 130), 1, 'and the cliff turned from the sun is not');

    // Two tiles of one deck, in either order: the cliff is one face across
    // their seam, from its rim to its foot.
    const tile = (x, y) => facet([[x, y - 16, 24], [x + 32, y, 24], [x, y + 16, 24], [x - 32, y, 24]], { deck: true });
    const pair = [tile(100, 100), tile(132, 84)];
    const cliff = buildShadeField({ rect: RECT, sweep: { sx: 1, sy: 0.3 }, facets: pair });
    assert.deepEqual(buildShadeField({ rect: RECT, sweep: { sx: 1, sy: 0.3 }, facets: pair.slice().reverse() }).data, cliff.data);
    for (let x = 101; x < 163; x += SHADE_CELL_W) {
        const foot = 116 - (x - 100) / 2;
        for (let y = Math.ceil(foot - 23); y < Math.floor(foot); y++) assert.equal(shadeCoverageAt(cliff, x, y), 1, `turned from the sun at ${x}, ${y}`);
    }
    for (let x = 71; x < 100; x += SHADE_CELL_W) {
        const foot = 116 - (100 - x) / 2;
        for (let y = Math.ceil(foot - 23); y < Math.floor(foot); y++) assert.equal(shadeCoverageAt(cliff, x, y), 0, `sunlit at ${x}, ${y}`);
    }

    // A 40-px mass standing on it shades the deck from its foot, over its own
    // reach, and the ground past the rim from the full height.
    const keep = solidFacets({ kind: 'box', at: [60, 110, 80, 130], top: 40 }, plain, 24);
    const built = buildShadeField({ rect: RECT, sweep, facets: [deck(40, 160, 24), ...keep] });
    assert.equal(drawn(built, 82, 120, 24), 1, 'joined to the foot');
    assert.equal(drawn(built, 57, 120, 24), 0, 'up-sun of the foot');
    assert.equal(drawn(built, 82, 105, 24), 0, 'beside the mass');
    const tip = drawn(built, 80 + 36, 120, 24);
    assert.ok(tip > 0 && tip < 1, `the tip dissolves on the deck too, got ${tip}`);
    assert.equal(drawn(built, 80 + 43, 120, 24), 0, 'past the tip');

    // A mass on the ground reaches the deck only with what stands above it.
    const beside = top => buildShadeField({ rect: RECT, sweep, facets: [deck(40, 160, 24), ...box(20, 110, 38, 130, top)] });
    assert.equal(drawn(beside(60), 50, 120, 24), 1, 'taller than the deck');
    assert.equal(drawn(beside(20), 42, 120, 24), 0, 'lower than the deck');
    const past = buildShadeField({ rect: RECT, sweep, facets: [deck(40, 160, 24), ...box(164, 110, 180, 130, 20)] });
    assert.equal(drawn(past, 150, 120, 24), 0, 'down-sun of the deck');

    // A tree on the deck, and one on the ground just down-sun of it.
    const slabs = Array.from({ length: 20 }, (_, i) => ({ z0: i * 2, z1: i * 2 + 2, r: 4, cx: 0, cov: 1 }));
    const tree = (x, supportH) => ({ x, y: 120, supportH, key: 't', canopy: true, profile: { height: 40, slabs } });
    const planted = buildShadeField({ rect: RECT, sweep, facets: [deck(40, 160, 24)], lathes: [tree(80, 24), tree(168, 0)] });
    assert.equal(drawn(planted, 82, 120, 24), 1, 'a tree on the deck shades it from its foot');
    assert.equal(drawn(planted, 70, 120, 24), 0);
    assert.equal(drawn(planted, 150, 120, 24), 0, 'a tree beyond the rim leaves it lit');

    // A higher deck shades the lower one beside it, and neither shades itself.
    const steps = buildShadeField({ rect: RECT, sweep, facets: [deck(40, 80, 48), deck(80, 160, 24)] });
    assert.equal(drawn(steps, 60, 120, 48), 0);
    assert.equal(drawn(steps, 90, 120, 24), 1, 'in the higher deck\'s lee');
    assert.equal(drawn(steps, 80 + 26, 120, 24), 0, 'as far as the step between them throws');

    const facets = [deck(40, 80, 48), deck(80, 160, 24), ...keep];
    const lathes = [tree(120, 24)];
    const whole = buildShadeField({ rect: RECT, sweep, facets, lathes });
    const job = createShadeFieldBuild({ rect: RECT, sweep, facets, lathes });
    while (!job.step(0)) { /* the smallest slices */ }
    assert.deepEqual(job.field.data, whole.data, 'sliced as at once');
});

test('lathes write coverage only, along the sweep, and share one stamp per shape', () => {
    const profile = latheProfile(new Uint8Array(10 * 60).fill(255), 10, 60, 59);
    const stamp = latheStamp(profile, { sx: 2, sy: 0 });
    assert.ok(stamp.cols >= (60 * 2) / SHADE_CELL_W, 'the stamp spans the swept length');
    assert.equal(latheStamp({ slabs: [], height: 0 }, { sx: 1, sy: 0 }), null);
    const field = buildShadeField({ rect: RECT, sweep: { sx: 2, sy: 0 }, lathes: [{ x: 30, y: 100, profile, key: 'pole' }] });
    assert.equal(shadeCoverageAt(field, 30 + 40, 100), 1);
    assert.equal(shadeCeilingAt(field, 30 + 40, 100), 0, 'a prop never raises the receiver ceiling');
    assert.equal(shadeCoverageAt(field, 30 + 40, 100 + 12), 0);
    assert.ok(shadeCoverageAt(field, 30 + 118, 100) < 1, 'the tip thins');
    assert.equal(shadeCoverageAt(field, 30 + 130, 100), 0);
});

test('every landmark massing compiles, and the village masonry stands where the plan puts it', () => {
    for (const def of BUILDING_DEFS) {
        const massing = LANDMARK_MASSING[def.type];
        assert.ok(massing, `no massing entry for ${def.type}`);
        const facets = massingFacets(massing, def, buildingCenterToWorld(def));
        assert.equal(facets.length > 0, massing.solids.length > 0);
        // How many solids a fit takes is the validator's business (massing.mjs).
        if (massing.fitted) assert.ok(massing.solids.length >= 1, `${def.type} is marked fitted`);
        for (const f of facets) assert.ok(f.n >= 3 && f.top > 0 && Number.isFinite(f.gx + f.gy));
    }
    assert.equal(LANDMARK_MASSING.command.fitted && LANDMARK_MASSING.tavern.fitted, true);
    const runs = VILLAGE_WALL_ROUTES.flatMap(route => route.points.slice(0, -1).map((from, i) => ({ from, to: route.points[i + 1] })));
    const masonry = masonryFacets({ runs, gate: true });
    assert.ok(masonry.length > runs.length + 4);
    const field = buildShadeField({ sweep: { sx: 0, sy: 0 }, facets: masonry });
    const run = runs[0];
    const mid = { tileX: (run.from.tileX + run.to.tileX) / 2, tileY: run.from.tileY };
    const world = { x: (mid.tileX - mid.tileY) * 32, y: (mid.tileX + mid.tileY) * 16 };
    assert.ok(shadeCeilingAt(field, world.x, world.y) >= 50, 'the curtain wall stands on its own line');
    assert.equal(shadeCeilingAt(field, world.x, world.y - 40), 0);
});

test('the texture view and the painted ground rule', () => {
    const field = buildShadeField({ rect: RECT, sweep: { sx: 1, sy: 0 }, facets: box(20, 40, 40, 80, 40) });
    field.revision = 7;
    const texture = shadeFieldTexture(field);
    assert.deepEqual(
        { width: texture.width, height: texture.height, format: texture.format, revision: texture.revision, origin: texture.origin, cell: texture.cell },
        { width: 200, height: 200, format: 'rg8', revision: 7, origin: [0, 0], cell: [2, 1] },
    );
    assert.equal(texture.data, field.data);
    assert.equal(shadeFieldTexture(null), null);
    const rgba = new Uint8Array(RECT.cols * 20 * 4).fill(9);
    paintShadeCells(field, rgba, [10, 20, 30], 50, 70);
    const at = (x, row) => Array.from(rgba.subarray(((row - 50) * RECT.cols + Math.floor(x / 2)) * 4, ((row - 50) * RECT.cols + Math.floor(x / 2)) * 4 + 4));
    assert.deepEqual(at(30, 60), [10, 20, 30, 255], 'shaded cells take the cast colour, opaque');
    assert.equal(at(150, 60)[3], 0, 'open ground is clear');
    // Canvas: over painted open water a shaded cell keeps its share and loses every third row.
    const lattice = { x: 0, y: 0, cols: 200, rows: 100, coastField: new Uint8Array(200 * 100 * 2) };
    for (let i = 1; i < lattice.coastField.length; i += 2) lattice.coastField[i] = 4;
    paintShadeCells(field, rgba, [10, 20, 30], 50, 70, { fields: lattice, waterBit: 4, coveredBit: 8, share: 0.35 });
    assert.equal(at(30, 60)[3], Math.round(255 * 0.35));
    assert.equal(at(30, 62)[3], 0, 'row 62 is a dropped ripple row');
    for (let i = 1; i < lattice.coastField.length; i += 2) lattice.coastField[i] = 4 | 8;
    paintShadeCells(field, rgba, [10, 20, 30], 50, 70, { fields: lattice, waterBit: 4, coveredBit: 8, share: 0.35 });
    assert.equal(at(30, 62)[3], 255, 'a deck over the water keeps the land shade');
});

test('convexHull drops interior points', () => {
    const hull = convexHull([[0, 0], [4, 0], [4, 4], [0, 4], [2, 2], [1, 3]]);
    assert.equal(hull.length, 4);
    assert.deepEqual(new Set(hull.map(p => p.join())), new Set(['0,0', '4,0', '4,4', '0,4']));
    assert.equal(facet([[0, 0, 5], [4, 0, 5], [4, 4, 5]]).top, 5);
});

for (const [label, atomic, repaint] of [['resident', false, false], ['resident repaint', false, true], ['Canvas', true, false]]) {
    test(`withdrawing a partial shade build keeps both the ready key and its pixels (${label})`, t => {
        const queue = [];
        let now = 0;
        const digest = data => data && createHash('sha256').update(data).digest('hex');
        t.mock.method(performance, 'now', () => now += 0.3);
        globalThis.requestIdleCallback = callback => queue.push(callback);
        globalThis.document = {
            createElement: () => {
                const canvas = { data: null };
                canvas.getContext = () => ({
                    createImageData: (w, h) => ({ height: h, data: new Uint8ClampedArray(w * h * 4) }),
                    putImageData(image, x, y, dirtyX, dirtyY, width = canvas.width, height = image.height) {
                        canvas.data ||= new Uint8ClampedArray(canvas.width * canvas.height * 4);
                        const span = width * height * 4;
                        const target = canvas.data.subarray(y * canvas.width * 4, y * canvas.width * 4 + span);
                        target.set(image.data.subarray(0, span));
                        // The canvas's premultiplied backing drops RGB for transparent texels.
                        for (let i = 0; i < target.length; i += 4) if (!target[i + 3]) target.fill(0, i, i + 3);
                    },
                });
                return canvas;
            },
        };
        const building = BUILDING_DEFS.find(item => item.type === 'command');
        assert.ok(building);
        const renderer = { buildingRenderer: { buildings: [building] } };
        t.after(() => {
            releaseShadeField(renderer);
            delete globalThis.document;
            delete globalThis.requestIdleCallback;
        });
        const step = () => {
            assert.ok(queue.length, 'idle work is queued');
            queue.shift()({ didTimeout: false, timeRemaining: () => 2 });
        };
        const drain = () => {
            for (let n = 0; queue.length; n++) {
                assert.ok(n < 2000, 'idle work eventually completes');
                step();
            }
        };
        const options = { atomic, receivers: !atomic };
        const a = { key: 'A', sx: 1, sy: 0, color: [20, 30, 40] };
        const b = { ...(repaint ? a : { key: 'B', sx: 0, sy: 1 }), color: [40, 30, 20] };
        shadeFieldFor(renderer, a, options);
        drain();
        const state = renderer._shadeFieldState;
        const first = state.ready;
        const ground = digest(first.canvas.data);
        const texels = digest(first.field.texels);
        shadeFieldFor(renderer, b, options);
        for (let n = 0; !(state.job?.paintRow > 0); n++) {
            assert.ok(n < 2000, 'B reaches a partial paint');
            step();
        }
        if (!atomic) {
            for (let n = 0; digest(first.canvas.data) === ground; n++) {
                assert.ok(n < 2000 && state.job, 'B overwrites part of the canvas before publishing');
                step();
            }
            if (!repaint) assert.notEqual(digest(first.field.texels), texels, 'B overwrites the receiver texture');
        }
        assert.equal(state.ready, first, 'A is still published');
        shadeFieldFor(renderer, a, options);
        drain();
        assert.equal(state.ready.key, first.key);
        if (atomic) assert.equal(state.ready, first, 'the atomic painter had no visible pixels to restore');
        if (repaint) assert.equal(state.ready.field, first.field, 'repainting reuses the clean receiver texture');
        assert.equal(digest(state.ready.canvas.data), ground);
        assert.equal(digest(state.ready.field.texels), texels);
    });
}

test('shadeFieldPending reads a queued or running build, never a no-op poll', t => {
    const queue = [];
    let now = 0;
    t.mock.method(performance, 'now', () => now += 0.3);
    globalThis.requestIdleCallback = callback => queue.push(callback);
    globalThis.document = {
        createElement: () => {
            const canvas = {};
            canvas.getContext = () => ({
                createImageData: (w, h) => ({ height: h, data: new Uint8ClampedArray(w * h * 4) }),
                putImageData() {},
            });
            return canvas;
        },
    };
    const building = BUILDING_DEFS.find(item => item.type === 'command');
    const renderer = { buildingRenderer: { buildings: [building] } };
    t.after(() => {
        releaseShadeField(renderer);
        delete globalThis.document;
        delete globalThis.requestIdleCallback;
    });
    const step = () => queue.shift()({ didTimeout: false, timeRemaining: () => 2 });
    const drain = () => {
        for (let n = 0; queue.length; n++) {
            assert.ok(n < 2000, 'idle work eventually completes');
            step();
        }
    };
    const options = { atomic: false, receivers: true };
    const a = { key: 'A', sx: 1, sy: 0, color: [20, 30, 40] };
    assert.equal(shadeFieldPending(renderer), false, 'no field was ever asked for');
    shadeFieldFor(renderer, a, options);
    assert.equal(shadeFieldPending(renderer), true, 'wanted, nothing up and not yet planned');
    step();
    assert.ok(renderer._shadeFieldState.job, 'the build is in flight');
    assert.equal(shadeFieldPending(renderer), true);
    drain();
    assert.equal(shadeFieldPending(renderer), false, 'A is up');
    const casters = renderer._shadeFieldState.casters;
    assert.ok(casters.facets.length > 0);
    now += 600; // past the scene check: the next frame queues a poll with nothing to do
    shadeFieldFor(renderer, a, options);
    assert.ok(queue.length, 'a poll is queued');
    assert.equal(shadeFieldPending(renderer), false, 'a queued no-op poll is not a bake');
    drain();
    assert.equal(renderer._shadeFieldState.casters, casters, 'unchanged polls reuse the entire caster set');
    assert.equal(shadeFieldPending(renderer), false);
    shadeFieldFor(renderer, { key: 'B', sx: 0, sy: 1, color: [20, 30, 40] }, options);
    assert.equal(renderer._shadeFieldState.job, null);
    assert.equal(shadeFieldPending(renderer), true, 'a rebuild queued over the old field');
    step();
    assert.ok(renderer._shadeFieldState.job, 'B is in flight');
    shadeFieldFor(renderer, null);
    assert.equal(shadeFieldPending(renderer), false, 'an abandoned build nobody wants');
});

test('leaves a gust has turned are the same caster: a build in flight carries on', t => {
    const queue = [];
    let now = 0;
    t.mock.method(performance, 'now', () => now += 0.3);
    globalThis.requestIdleCallback = callback => queue.push(callback);
    globalThis.document = {
        createElement: () => {
            const canvas = {};
            canvas.getContext = () => ({
                createImageData: (w, h) => ({ height: h, data: new Uint8ClampedArray(w * h * 4) }),
                getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }),
                putImageData() {},
                drawImage() {},
            });
            return canvas;
        },
    };
    const image = globalThis.document.createElement();
    Object.assign(image, { width: 24, height: 48 });
    let tail = '|0';
    const tree = {
        id: 'fantasy.tree', x: 0, y: 900, bounds: { top: -48 },
        _getCachedCanvas: () => ({ canvas: image, textureKey: `veg.tree.oak:gust-test${tail}`, x: -12, y: 853 }),
    };
    const renderer = { _staticPropSprites: [tree] };
    t.after(() => {
        releaseShadeField(renderer);
        delete globalThis.document;
        delete globalThis.requestIdleCallback;
    });
    const step = () => queue.shift()({ didTimeout: false, timeRemaining: () => 2 });
    const shade = { key: 'A', sx: 1, sy: 0, color: [20, 30, 40] };
    const options = { atomic: false, receivers: true };
    shadeFieldFor(renderer, shade, options);
    step();
    const { job } = renderer._shadeFieldState;
    assert.ok(job, 'the build is in flight');
    // Every scene check finds the tree on another lean frame, its leaves turned
    // to the light and back.
    for (let n = 0; queue.length || !renderer._shadeFieldState.ready; n++) {
        assert.ok(n < 2000, 'the build completes');
        tail = n % 2 ? '|3' : '|lit|2';
        if (n % 4 === 0) now += 600;
        shadeFieldFor(renderer, shade, options);
        if (queue.length) step();
        if (renderer._shadeFieldState.job) assert.equal(renderer._shadeFieldState.job, job, 'a gust never restarts it');
        else if (renderer._shadeFieldState.ready) break;
    }
    assert.ok(renderer._shadeFieldState.ready);
    // Snow or a season on the tree is a new caster.
    const { key } = renderer._shadeFieldState.ready;
    tail = ':snow|0';
    now += 600;
    shadeFieldFor(renderer, shade, options);
    for (let n = 0; queue.length; n++) {
        assert.ok(n < 2000);
        step();
    }
    assert.notEqual(renderer._shadeFieldState.ready.key, key);
});

test('visibility pauses shade builds and expiry releases the field and frame references', t => {
    const idle = new Map();
    const timers = new Map();
    const queue = (jobs, callback) => {
        const id = Symbol();
        jobs.set(id, callback);
        return id;
    };
    globalThis.document = {};
    globalThis.requestIdleCallback = callback => queue(idle, callback);
    globalThis.cancelIdleCallback = id => idle.delete(id);
    t.mock.method(globalThis, 'setTimeout', callback => queue(timers, callback));
    t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));
    t.after(() => {
        delete globalThis.document;
        delete globalThis.requestIdleCallback;
        delete globalThis.cancelIdleCallback;
        setFrameCastLighting(null);
    });

    const canvas = { width: 10, height: 10 };
    const field = { cols: 10, rows: 10, data: new Uint8Array(200), texels: new Uint8Array(400), sweep: { sx: 1, sy: 0 } };
    const textureEntry = { source: field.texels };
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        gpuWorld: { _textureEntries: new Map([['field:shade', textureEntry]]) },
        _stopLoop() {},
        _releaseTerrainArtifactWork() {},
        _screenDpr: () => 1,
        getTerrainCacheDiagnostics: () => null,
        getWorldPerformanceDiagnostics: () => null,
    });
    const cast = { shade: { key: 'noon', color: [1, 2, 3], receivers: { cast: 0.7 } } };
    setFrameCastLighting(cast, renderer);
    const state = renderer._shadeFieldState;
    state.ready = { field, canvas, revision: 1 };
    state.canvas = canvas;
    state.texels = field.texels;
    state.view = { facet: new Uint16Array(100) };
    setFrameCastLighting(cast, renderer);
    const receiverFeed = frameSunShade();
    assert.equal(receiverFeed.texture.data, field.texels);
    renderer.gpuWorld._sunShade = { texture: receiverFeed.texture };
    const budget = renderer.getCanvasBudget();
    assert.equal(budget.volatile.shadeField, 100);
    assert.equal(budget.shadeFieldBufferBytes, 800, 'shared receiver texels count once');

    renderer.pauseForVisibility();
    assert.equal(frameShadeLayer().field, field, 'a short visibility flip can reuse the shade');
    const [queued] = idle.values();
    queued({ didTimeout: true });
    assert.equal(state.want, null, 'idle work could not publish while paused');
    assert.equal(state.ready.revision, 1);
    const [expire] = timers.values();
    expire();

    assert.equal(renderer._shadeFieldState, null);
    assert.equal(canvas.width * canvas.height, 0);
    assert.equal(frameShadeLayer(), null);
    assert.equal(frameSunShade(), null);
    assert.equal(receiverFeed.texture, null);
    assert.equal(textureEntry.source, null);
    assert.equal(renderer.gpuWorld._sunShade.texture, null);
    assert.equal(renderer.getCanvasBudget().shadeFieldBufferBytes, 0);
    queued({ didTimeout: true });
    assert.equal(renderer._shadeFieldState, null, 'an old callback cannot revive a released field');
});
