import test from 'node:test';
import assert from 'node:assert/strict';
import { GRADE_CONSTANTS, GRADE_GLSL } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { GRADE_WGSL } from '../../claudeville/src/presentation/character-mode/gpu/wgsl/grade.js';
import { buildPoolDodgeStamp } from '../../claudeville/src/presentation/character-mode/CanvasGrade.js';
import { VILLAGE_NIGHT_LAMPS, AMBIENT_SCENIC_POINTS } from '../../claudeville/src/config/scenery.js';
import { APPROACH_FILES, COURTYARD_STANDS, REST_SEATS, REST_STANDS, COMMAND_QUEUE } from '../../claudeville/src/config/townPlan.js';
import { BUILDING_DEFS, VISIT_OVERFLOW_TILES } from '../../claudeville/src/config/buildings.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { BuildingSprite } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import { getBuildingEffectAnchor } from '../../claudeville/src/presentation/character-mode/BuildingVisualRegistry.js';
import { buildingCenterToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { loadSpriteManifest } from '../sprites/manifest-utils.mjs';
import { SOURCE_ENERGY_BUCKETS } from '../../claudeville/src/presentation/character-mode/AtmosphereState.js';
import { DEEP_NIGHT_FIXTURE_REACH } from '../../claudeville/src/presentation/character-mode/LightSourceRegistry.js';

test('fifteen low lamp feet keep every standing place and approach file clear', () => {
    // NE P3.2 — 9 original posts + 6 dark-district posts (north, east, south).
    assert.equal(VILLAGE_NIGHT_LAMPS.length, 15);
    const places = [...REST_SEATS, ...Object.values(REST_STANDS).flatMap(room => room.tiles), ...COMMAND_QUEUE.slots, ...COMMAND_QUEUE.overflow,
        ...AMBIENT_SCENIC_POINTS, ...Object.values(APPROACH_FILES).flat(), ...Object.values(COURTYARD_STANDS).flat(),
        ...Object.values(VISIT_OVERFLOW_TILES).flat(),
        ...BUILDING_DEFS.flatMap(def => [def.entrance, ...def.visitTiles])];
    for (const lamp of VILLAGE_NIGHT_LAMPS) {
        assert.equal(lamp.id, 'prop.lantern');
        assert.equal(lamp.layer, 'cache');
        assert.equal(lamp.walkBlock, true);
        assert.ok(Number.isInteger(lamp.tileX) && Number.isInteger(lamp.tileY));
        for (const place of places) {
            const dx = ((place.tileX - place.tileY) - (lamp.tileX - lamp.tileY)) * 32;
            const dy = ((place.tileX + place.tileY) - (lamp.tileX + lamp.tileY)) * 16;
            assert.ok(!(Math.abs(dx) < 21 && dy > -8 && dy < 44),
                `${lamp.tileX},${lamp.tileY} covers place ${place.tileX},${place.tileY}`);
        }
    }
});

test('street fixture pools use only the lamps clock gate, not weather or occupants', () => {
    const renderer = Object.create(IsometricRenderer.prototype);
    renderer._lanternGlowSources = () => [{ x: 100, y: 90, tileX: 6, tileY: 22, fixture: 'lantern' }];
    renderer._hearthLightSources = () => [];
    renderer._lastAtmosphere = { clock: { minuteOfDay: 12 * 60 } };
    assert.equal(renderer.villageLampsLit(), false);
    assert.deepEqual(renderer._lanternGroundLightSources({ beaconIntensity: 1 }), []);
    renderer._lastAtmosphere = { clock: { minuteOfDay: 23 * 60 } };
    assert.equal(renderer.villageLampsLit(), true);
    const [light] = renderer._lanternGroundLightSources({ beaconIntensity: 0 });
    assert.equal(light.role, 'fixture');
    assert.equal(light.fire, false);
    assert.deepEqual(light.ground, { x: 100, y: 100 });
    assert.equal(light.height, 24);
    assert.equal(light.ownerId, null);
});

test('Archive spill faces out from the raised step while the gate and hearth leave cool pavement', () => {
    const entries = new Map(loadSpriteManifest().buildings.map(entry => [entry.id, entry]));
    const buildings = BUILDING_DEFS.filter(b => ['archive', 'command', 'tavern'].includes(b.type)).map(def => new Building(def));
    const renderer = Object.assign(Object.create(BuildingSprite.prototype), {
        buildings, motionScale: 0,
        assets: { getEntry: id => entries.get(id), getAnchor: id => entries.get(id).anchor },
        atmosphereState: { clock: { minuteOfDay: 23 * 60 } },
        lightingState: { sourceEnergy: SOURCE_ENERGY_BUCKETS['deep-night'] },
        _archiveReadIntensity: 1, _litGateByType: new Map(),
        _buildingScreenCenter: b => buildingCenterToWorld(b),
        _workTierFor: () => 'occupied', _workingVisitorCountFor: () => 1,
        _surfaceCodeAt: () => null, _restMaskShowing: () => false,
        _apertureSources: () => [], _ritualLightSources: () => [], _forgeSpillLightSources: () => [],
    });
    const fires = renderer.getLightSources();
    assert.equal(fires.length, 2, 'reads elsewhere cannot light an empty Archive');
    for (const b of buildings) renderer._litGateByType.set(b.type, { value: 1 });
    const lights = renderer.getLightSources();
    assert.deepEqual(lights.filter(light => light.fire), fires, 'watchfires stay on their own clock');
    const archive = buildings.find(b => b.type === 'archive');
    const { x, y } = buildingCenterToWorld(archive);
    const [ax, ay] = entries.get('building.archive').anchor;
    const [sx, sy] = getBuildingEffectAnchor('archive', 'step');
    const door = lights.find(light => light.building === archive && light.kind === 'point');
    const read = lights.find(light => light.building === archive && light.kind === 'spark');
    for (const light of [door, read]) {
        assert.deepEqual(light.ground, { x: x + sx - ax, y: y + sy - ay });
        assert.equal(light.role, 'aperture');
        assert.ok(light.normal[0] > 0 && light.normal[0] === light.normal[1]);
        assert.ok(light.landmarkId > 0 && !light.fire && !light.ownerId);
    }
    assert.ok(read.radius < door.radius && read.intensity < door.intensity);
    for (const type of ['command', 'tavern']) {
        const primary = lights.find(light => !light.fire && light.buildingType === type);
        assert.ok(primary.radius > 0 && primary.radius < door.radius * 0.8);
    }
    renderer._archiveReadIntensity = 0;
    assert.deepEqual(renderer.getLightSources().filter(light => light.building === archive), [door]);
});

test('L1-5: deep night alone lets the lamp and brazier pools reach 15 % further', () => {
    const renderer = Object.create(IsometricRenderer.prototype);
    renderer._lanternGlowSources = () => [
        { x: 100, y: 90, tileX: 6, tileY: 22, fixture: 'lantern' },
        { x: 300, y: 90, tileX: 9, tileY: 22, fixture: 'brazier' },
    ];
    renderer._hearthLightSources = () => [];
    renderer._lastAtmosphere = { clock: { minuteOfDay: 23 * 60 } };
    const radii = bucket => renderer._lanternGroundLightSources({ sourceEnergy: { ...SOURCE_ENERGY_BUCKETS[bucket] } }).map(light => light.radius);
    const lamplight = radii('lamplight');
    const deep = radii('deep-night');
    assert.deepEqual(lamplight, [66, 70]);
    assert.deepEqual(deep, [Math.round(66 * DEEP_NIGHT_FIXTURE_REACH), Math.round(70 * DEEP_NIGHT_FIXTURE_REACH)]);
    for (let i = 0; i < 2; i++) {
        const gain = deep[i] / lamplight[i];
        assert.ok(gain > 1.13 && gain < 1.17, `reach gain ${gain}`);
    }
    // Intensity is not touched: the reach changes, the energy per light does not.
    const intensity = bucket => renderer._lanternGroundLightSources({ sourceEnergy: { ...SOURCE_ENERGY_BUCKETS[bucket], core: 1 } }).map(light => light.intensity);
    assert.deepEqual(intensity('deep-night'), intensity('lamplight'));
});

const stops = GRADE_CONSTANTS.AMBIENT_POOL_STOPS.value;
const weights = GRADE_CONSTANTS.AMBIENT_POOL_WEIGHTS.value;
const chroma = GRADE_CONSTANTS.AMBIENT_POOL_CHROMA.value;
const share = GRADE_CONSTANTS.AMBIENT_POOL_SHARE.value;
const weightAt = (q, thresholds, values) => {
    const course = thresholds.filter(stop => q >= stop).length;
    return course ? values[course - 1] : 0;
};

test('NE v0.67.1 A: ambient pools keep six rising courses with warm amber outer rings and unchanged weights', () => {
    assert.equal(stops.length, 6);
    for (let i = 1; i < 6; i++) {
        assert.ok(stops[i] > stops[i - 1]);
        assert.ok(weights[i] > weights[i - 1]);
        assert.ok(chroma[i] > chroma[i - 1]);
        assert.ok(share[i] > share[i - 1]);
    }
    // Weights stay unchanged (faint outer luminance, capped top course).
    assert.ok(weights[0] < 0.05);
    assert.equal(weights[5], 0.76);
    // Warm outer rings: chroma lifted from 0.18 -> 0.40, share from 0.18 -> 0.30.
    assert.deepEqual([...chroma], [0.40, 0.55, 0.68, 0.80, 0.90, 1.00]);
    assert.deepEqual([...share], [0.30, 0.45, 0.58, 0.72, 0.84, 0.92]);
});

test('ordered-dither six-course pools spend less integrated energy than old discs', () => {
    let oldEnergy = 0;
    let newEnergy = 0;
    for (let radius = 0; radius < 1000; radius++) {
        const r = (radius + 0.5) / 1000;
        const falloff = 1 - r * r * (3 - 2 * r);
        for (let order = 0; order < 16; order++) {
            const q = falloff + (order / 16 - 0.5) * 0.08;
            oldEnergy += r * weightAt(q, [0.12, 0.40, 0.75], [0.30, 0.54, 0.76]);
            newEnergy += r * weightAt(q, stops, weights);
        }
    }
    assert.ok(newEnergy < oldEnergy * 0.8, `${newEnergy} vs ${oldEnergy}`);
});

test('GLSL and WGSL use identical shared ambient tables and retain attention helpers', () => {
    for (const source of [GRADE_GLSL, GRADE_WGSL]) {
        for (const name of ['AMBIENT_POOL_STOPS', 'AMBIENT_POOL_WEIGHTS', 'AMBIENT_POOL_CHROMA', 'AMBIENT_POOL_SHARE']) {
            const { value, digits } = GRADE_CONSTANTS[name];
            assert.ok(source.includes(value.map(v => v.toFixed(digits)).join(', ')), name);
        }
        assert.match(source, /ambientPoolTint\(ambient, ambientSteps/);
        assert.match(source, /poolTint\(attention, attentionSteps/);
        assert.match(source, /step\(0\.12, q\) \+ step\(0\.40, q\) \+ step\(0\.75, q\)/);
    }
});

test('Canvas stamps resolve six ambient courses, preserve attention and receiver ceiling', () => {
    const original = globalThis.document;
    globalThis.document = { createElement: () => {
        const canvas = { width: 0, height: 0 };
        canvas.getContext = () => ({
            createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
            putImageData: image => { canvas.image = image; },
        });
        return canvas;
    } };
    try {
        const options = { radius: 96, energy: 0.8, ambientTint: [0.3, 0.3, 0.3], poolGain: 1, receiver: [0.4, 0.4, 0.4] };
        const ambient = buildPoolDodgeStamp(options);
        const attention = buildPoolDodgeStamp({ ...options, attention: true });
        const colours = stamp => {
            const set = new Set();
            const data = stamp.image.data;
            for (let y = 0; y < stamp._poolRows; y++) {
                for (let x = 0; x < stamp._poolCells; x++) {
                    const offset = (y * stamp.width + x) * 4;
                    if (!data[offset + 3]) continue;
                    set.add(Array.from(data.slice(offset, offset + 3)).join(','));
                    let luma = 0;
                    for (let c = 0; c < 3; c++) {
                        const multiply = data[offset + stamp._poolCells * 4 + c] / 255;
                        const dodge = data[offset + c] / 255;
                        luma += [0.2126, 0.7152, 0.0722][c] * 0.4 * multiply / (1 - dodge);
                    }
                    assert.ok(luma <= GRADE_CONSTANTS.RECEIVER_LUMA_CEILING.value + 0.008, luma);
                }
            }
            return set;
        };
        assert.equal(colours(ambient).size, 6);
        assert.equal(colours(attention).size, 3);
    } finally {
        globalThis.document = original;
    }
});
