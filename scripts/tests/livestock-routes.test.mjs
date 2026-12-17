import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { PNG } from 'pngjs';

import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { DISTRICT_PROPS, LIVESTOCK_ROUTES, SCENIC_POINT_PROPS } from '../../claudeville/src/config/scenery.js';
import { frontEdgeFoot, landmarkFootprint } from '../../claudeville/src/presentation/character-mode/FootprintField.js';
import { buildingCenterToWorld, tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { WildlifeRenderer, faunaSheetFrame, livestockPose } from '../../claudeville/src/presentation/character-mode/WildlifeRenderer.js';

// Livestock draws in the wildlife layer, which the GPU paths replay on the
// overlay above every building (WILDLIFE_SCENE_CATEGORY), so a building never
// hides an animal standing behind it. Every pose a route can take (each held
// point and each walk step, moving or held still, in the facing and frame
// livestockPose gives it) must keep its drawn texels off the opaque base art
// of every building it stands behind: above the footprint's front edges at
// its screen column (frontEdgeFoot). World texels, so it holds at every zoom.
// CM-1 moved Command two rows north under the cow's and a hen's old points;
// the farm has since moved to the north shore, clear of every building.

const SPRITES = new URL('../../claudeville/assets/sprites/', import.meta.url);
const manifest = yaml.load(readFileSync(new URL('manifest.yaml', SPRITES), 'utf8'));
const entries = new Map([...manifest.buildings, ...manifest.props].map((entry) => [entry.id, entry]));
const decoded = new Map();
const png = (path) => {
    if (!decoded.has(path)) decoded.set(path, PNG.sync.read(readFileSync(new URL(path, SPRITES))));
    return decoded.get(path);
};

const buildings = BUILDING_DEFS.map((def) => {
    const [anchorX, anchorY] = entries.get(`building.${def.type}`).anchor;
    const centre = buildingCenterToWorld(def);
    return {
        type: def.type,
        art: png(`buildings/building.${def.type}/base.png`),
        left: Math.round(centre.x - anchorX),
        top: Math.round(centre.y - anchorY),
        footprint: landmarkFootprint(def),
    };
});

// Every distinct drawn pose over an hour of the route's walk clock (each
// loop is a few minutes), as WildlifeRenderer places it: walking, held, and
// held in the wet tail to a wind from either side (QW-3).
function routePoses(route) {
    const poses = new Map();
    const pose = {};
    for (const [still, tailWind, sleep, eightWay, authoredStates] of [
        [false, 0, 0, false, false],
        [true, 0, 0, false, false],
        [true, 0.9, 0, false, false],
        [true, -0.9, 0, false, false],
        [false, 0, 0, true, true],
        [true, 0, 1, true, true],
    ]) {
        for (let clockMs = 0; clockMs < 3600000; clockMs += 100) {
            livestockPose(route, clockMs, { still, tailWind, sleep, eightWay, authoredStates }, pose);
            const world = tileToWorld(pose.tileX, pose.tileY);
            const x = Math.round(world.x);
            const y = Math.round(world.y);
            const key = `${x},${y},${pose.dir},${pose.frame}`;
            if (!poses.has(key)) poses.set(key, { x, y, dir: pose.dir, frame: pose.frame, tileX: pose.tileX, tileY: pose.tileY });
        }
    }
    return [...poses.values()];
}

// Texels of the animal's cell (WildlifeRenderer._drawFaunaCell placement)
// that land on the building's opaque art.
function texelsOver(route, pose, building) {
    const entry = entries.get(route.sprite);
    const sheet = png(`props/${route.sprite}.png`);
    const cell = faunaSheetFrame(entry, pose.dir, pose.frame, sheet, {});
    const [anchorX, anchorY] = entry.anchor;
    const { art, left, top } = building;
    let count = 0;
    for (let v = 0; v < cell.sh; v++) {
        for (let u = 0; u < cell.sw; u++) {
            if (sheet.data[((cell.sy + v) * sheet.width + cell.sx + u) * 4 + 3] === 0) continue;
            const x = (cell.mirror ? pose.x + anchorX - u - 1 : pose.x - anchorX + u) - left;
            const y = pose.y - anchorY + v - top;
            if (x >= 0 && y >= 0 && x < art.width && y < art.height && art.data[(y * art.width + x) * 4 + 3] > 0) count++;
        }
    }
    return count;
}

test('no livestock pose draws over a building it stands behind', () => {
    let behind = 0;
    for (const route of LIVESTOCK_ROUTES) {
        for (const pose of routePoses(route)) {
            for (const building of buildings) {
                if (pose.y >= frontEdgeFoot(building.footprint, pose.x).y) continue;
                behind++;
                const texels = texelsOver(route, pose, building);
                assert.equal(texels, 0,
                    `${route.id} at ${pose.tileX.toFixed(2)},${pose.tileY.toFixed(2)} (${pose.dir}) draws ${texels} texels over ${building.type}, which stands in front of it`);
            }
        }
    }
    assert.ok(behind > 0, 'some pose stands above a building\'s front edge line, so the texel check runs');
});

test('held in the wet, livestock stand tail to the rain (QW-3)', () => {
    // Every actor turns both ways (the cow kept east of Command's west tower
    // only while the paddock stood behind Command).
    assert.deepEqual(LIVESTOCK_ROUTES.filter((route) => route.tailFaces).map((route) => route.id), []);
    const pose = {};
    for (const route of LIVESTOCK_ROUTES) {
        for (let clockMs = 0; clockMs < 600000; clockMs += 7919) {
            // Walking, or dry (no tail wind), the route's own facing holds.
            const free = livestockPose(route, clockMs, { still: true }, {}).dir;
            for (const [tailWind, lee] of [[0.9, 'east'], [-1.3, 'west']]) {
                livestockPose(route, clockMs, { still: true, tailWind }, pose);
                const turns = !route.tailFaces || route.tailFaces.includes(lee);
                assert.equal(pose.dir, turns ? lee : free, `${route.id} held tail to a wind blowing ${lee}`);
                assert.equal(pose.walking, false);
            }
            assert.equal(livestockPose(route, clockMs, { still: true, tailWind: 0 }, pose).dir, free);
            const walking = livestockPose(route, clockMs, { still: false }, {}).dir;
            assert.equal(livestockPose(route, clockMs, { still: false, tailWind: 0.9 }, pose).dir, walking);
        }
    }
});

test('the dog and cat clear nearby building fronts (including the Forge quenching trough) and plaza props', () => {
    const forge = buildings.find((b) => b.type === 'forge');
    const archive = buildings.find((b) => b.type === 'archive');
    const propMasks = [...DISTRICT_PROPS, ...SCENIC_POINT_PROPS]
        .filter((p) => ['prop.plazaBrazier', 'prop.grindstone', 'prop.barrelStack', 'prop.slagHeap', 'veg.flower.a', 'veg.hedge', 'prop.lantern'].includes(p.id))
        .map((p) => {
            const entry = entries.get(p.id);
            if (!entry?.anchor) return null;
            const path = p.id.startsWith('veg.') ? `vegetation/${p.id}.png` : `props/${p.id}.png`;
            const pos = tileToWorld(p.tileX, p.tileY);
            return { type: `${p.id}@${p.tileX},${p.tileY}`, art: png(path), left: Math.round(pos.x - entry.anchor[0]), top: Math.round(pos.y - entry.anchor[1]) };
        })
        .filter(Boolean);

    for (const [id, hostBuilding] of [['dog', forge], ['cat', archive]]) {
        const route = LIVESTOCK_ROUTES.find((r) => r.id === id);
        assert.ok(route, `route ${id} exists`);
        for (const pose of routePoses(route)) {
            assert.equal(texelsOver(route, pose, hostBuilding), 0,
                `${id} at ${pose.tileX.toFixed(2)},${pose.tileY.toFixed(2)} (${pose.dir}) overlaps ${hostBuilding.type}`);
            for (const prop of propMasks) {
                assert.equal(texelsOver(route, pose, prop), 0,
                    `${id} at ${pose.tileX.toFixed(2)},${pose.tileY.toFixed(2)} (${pose.dir}) overlaps ${prop.type}`);
            }
        }
    }
});

test('every livestock actor walks and shows lively idle beats when active, and freezes when still', () => {
    const pose = {};
    for (const route of LIVESTOCK_ROUTES) {
        let walked = 0;
        let idleBeats = 0;
        let samples = 0;
        for (let clockMs = 0; clockMs < 60000; clockMs += 150) {
            samples++;
            livestockPose(route, clockMs, { still: false }, pose);
            if (pose.walking) walked++;
            else if (pose.frame !== 0 || pose.tailDx || pose.tailDy || pose.headDx || pose.headDy) idleBeats++;

            livestockPose(route, clockMs, { still: true }, pose);
            assert.equal(pose.walking, false);
            assert.equal(pose.frame, 0);
            assert.equal(pose.tailDx, 0);
            assert.equal(pose.tailDy, 0);
            assert.equal(pose.headDx, 0);
            assert.equal(pose.headDy, 0);
        }
        assert.ok(walked / samples >= 0.15, `${route.id} walks regularly (got ${(walked / samples * 100).toFixed(1)}%)`);
        assert.ok(idleBeats > 0, `${route.id} animates while paused`);
    }
});

test('farm doves animate year-round by day, perch under reduced motion, and shelter at night or in rain', () => {
    const marks = [];
    const ctx = { save() {}, restore() {}, fillStyle: '', fillRect(...args) { marks.push(args); } };
    const host = {
        sprites: {},
        motionScale: 1,
        motionTimeMs: 4200,
        _getVisibleTileBounds: () => ({ startX: 0, endX: 12, startY: 0, endY: 10 }),
        _lastAtmosphere: { phase: 'day', weather: { type: 'clear' }, effectiveDate: new Date(2026, 11, 12, 12) },
    };
    const wildlife = new WildlifeRenderer(host);
    wildlife.drawFarmLife(ctx);
    assert.ok(marks.length > 0, 'winter day draws farm doves');
    const t1 = marks.slice();
    marks.length = 0;
    host.motionTimeMs = 9800;
    wildlife.drawFarmLife(ctx);
    assert.notDeepEqual(marks, t1, 'farm doves move across frames');

    marks.length = 0;
    host.motionScale = 0;
    wildlife.drawFarmLife(ctx);
    assert.ok(marks.length > 0, 'reduced motion keeps perched doves');
    const reduced = marks.slice();
    marks.length = 0;
    host.motionTimeMs = 20000;
    wildlife.drawFarmLife(ctx);
    assert.deepEqual(marks, reduced, 'reduced motion holds doves still');

    host.motionScale = 1;
    for (const [phase, type] of [['night', 'clear'], ['day', 'rain'], ['day', 'storm']]) {
        marks.length = 0;
        host._lastAtmosphere = { phase, weather: { type }, effectiveDate: new Date(2026, 11, 12, 12) };
        wildlife.drawFarmLife(ctx);
        assert.equal(marks.length, 0, `farm life shelters during ${phase}/${type}`);
    }
});

test('8-direction fauna sheets index all 8 compass rows, authored idle/sleep cycles, and hold stand under still', () => {
    const sheep = entries.get('prop.fauna.sheep');
    const sheet = png('props/prop.fauna.sheep.png');
    const dirs = ['south', 'south-east', 'east', 'north-east', 'north', 'north-west', 'west', 'south-west'];
    dirs.forEach((dir, row) => {
        const cell = faunaSheetFrame(sheep, dir, 5, sheet, {});
        assert.equal(cell.sy, row * sheep.frameH, `sheep ${dir} row`);
        assert.equal(cell.sx, 5 * sheep.frameW, `sheep ${dir} idle col`);
        assert.equal(cell.mirror, false);
    });
    const route = LIVESTOCK_ROUTES.find((r) => r.id === 'sheep');
    const idleFrames = new Set();
    const walkDirs = new Set();
    const pose = {};
    for (let t = 0; t < 120000; t += 200) {
        livestockPose(route, t, { still: false, eightWay: true, authoredStates: true }, pose);
        if (pose.walking) walkDirs.add(pose.dir);
        else if (pose.frame >= 5 && pose.frame <= 7) idleFrames.add(pose.frame);
    }
    assert.ok(idleFrames.size >= 2, 'authored idle frames 5..7 play while standing');
    assert.ok(walkDirs.size >= 2, '8-way walk uses multiple headings');
    // Still alone always holds frame 0; explicit sleep flag selects cols 8/9.
    assert.equal(livestockPose(route, 5000, { still: true, eightWay: true, authoredStates: true }, pose).frame, 0);
    assert.equal(livestockPose(route, 5000, { still: true, sleep: 1, eightWay: true, authoredStates: true }, pose).frame, 8);
    assert.equal(livestockPose(route, 5000, { still: true, sleep: 2, eightWay: true, authoredStates: true }, pose).frame, 9);
    // Rooster route uses its own 6-frame sheet.
    const rooster = LIVESTOCK_ROUTES.find((r) => r.id === 'hen-b');
    assert.equal(rooster.sprite, 'prop.fauna.rooster');
});
