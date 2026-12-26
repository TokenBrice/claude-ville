import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { loadSpriteManifest, spritesRoot } from '../sprites/manifest-utils.mjs';
import { DISTRICT_PROPS } from '../../claudeville/src/config/scenery.js';
import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { BuildingSprite, SOURCE_HALO_RADIUS_CAP } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import { APERTURE_RADIUS_CAP, apertureRadius, extractApertureTemplates } from '../../claudeville/src/presentation/character-mode/ApertureLights.js';
import { buildGlassMap, glassRects } from '../../claudeville/src/presentation/character-mode/RoomGlass.js';
import { sourceEnergyEnvelope } from '../../claudeville/src/presentation/character-mode/AtmosphereState.js';
import { getBuildingVisual } from '../../claudeville/src/presentation/character-mode/BuildingVisualRegistry.js';
import { buildingCenterToWorld, tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { VILLAGE_SURFACES, supportHeight } from '../../claudeville/src/presentation/character-mode/SurfaceProjection.js';
import { frontEdgeFoot, landmarkFootprint } from '../../claudeville/src/presentation/character-mode/FootprintField.js';
import { castLightingFor, stampCastFor, structureCast } from '../../claudeville/src/presentation/character-mode/RakingLight.js';
import { worldLightSources } from '../../claudeville/src/presentation/character-mode/WorldLightSources.js';

const entries = new Map(loadSpriteManifest().buildings.map(entry => [entry.id, entry]));
const sprites = new Map();
for (const { type } of BUILDING_DEFS) {
    const id = 'building.' + type;
    const read = name => PNG.sync.read(readFileSync(`${spritesRoot}/buildings/${id}/base.${name}.png`));
    const { width, height, data: emissive } = read('emissive');
    const rooms = entries.get(id).roomsSidecar ? read('rooms').data : null;
    const glass = buildGlassMap({ width, height, emissive, rooms, rects: glassRects(type) });
    const templates = extractApertureTemplates({ width, height, emissive, glass });
    sprites.set(type, { width, templates, code: read('occluder').data });
}

function village(occupied, minuteOfDay = 20 * 60) {
    const buildings = BUILDING_DEFS.map(def => new Building(def));
    return Object.assign(Object.create(BuildingSprite.prototype), {
        buildings, motionScale: 0,
        assets: { getEntry: id => entries.get(id), getAnchor: id => entries.get(id).anchor },
        atmosphereState: { clock: { minuteOfDay }, reactions: { windowWarmth: 1, nightReflection: 1 } },
        lightingState: { sourceEnergy: sourceEnergyEnvelope(minuteOfDay) },
        apertureLights: { revision: 1, templates: type => sprites.get(type).templates },
        _surfaceCodeAt(type, [x, y]) {
            const { code, width } = sprites.get(type);
            const i = (Math.round(y) * width + Math.round(x)) * 4;
            return code[i + 3] ? { height: code[i], face: code[i + 2] >> 6 } : null;
        },
        _litGateByType: new Map(buildings.map(b => [b.type, { value: Number(occupied) }])),
        _roomLitByType: new Map(buildings.map(b => [b.type, [occupied ? 1 : 0.4]])),
        _workingVisitorCountFor: () => Number(occupied),
        _workTierFor: () => occupied ? 'busy' : 'dormant',
        _forgeGlowIntensity: () => 1, _restMaskShowing: () => false, _ritualLightSources: () => [],
    });
}

function local(light, point) {
    const { x, y } = buildingCenterToWorld(light.building);
    const [ax, ay] = entries.get('building.' + light.buildingType).anchor;
    return [point.x - x + ax, point.y - y + ay];
}

test('occupied thresholds face the steps, arcade, rails and quay at the drawn elevation', () => {
    const renderer = village(true);
    renderer._roomLitByType.set('taskboard', [1, 1]);
    const lights = renderer.getLightSources();
    const forType = type => lights.filter(l => l.buildingType === type && l.id.startsWith('building.'));
    assert.equal(new Set(lights.map(l => l.id)).size, lights.length);
    assert.ok(lights.every(l => l.radius <= (l.id.startsWith('aperture:') ? APERTURE_RADIUS_CAP : SOURCE_HALO_RADIUS_CAP)));
    const doors = {
        command: [122, 210, -1], archive: [247, 219, 1], harbor: [137, 162, 1],
        forge: [79, 196, -1], mine: [77, 194, -1], tavern: [180, 211, -1], portal: [150, 186, -1],
    };
    for (const [type, [x, y, sign]] of Object.entries(doors)) {
        const door = forType(type).find(l => l.role === 'aperture' && local(l, l.ground)[0] === x);
        assert.ok(door, type);
        assert.deepEqual(local(door, door.ground), [x, y]);
        assert.equal(door.height, door.ground.y - door.y);
        assert.ok(door.normal[1] > 0 && Math.sign(door.normal[0]) === sign);
        if (type !== 'portal') assert.match(door.color, /^#ff[9ab]/);
        else assert.equal(door.color, entries.get('building.portal').lightColor);
    }
    assert.deepEqual(forType('command').filter(l => l.fire).map(l => local(l, l.ground)), [[94, 193], [148, 217]]);
    assert.deepEqual(forType('taskboard').map(l => local(l, l)), [[46, 55], [203, 125]]);
    assert.equal(forType('mine').length, 1);
    assert.deepEqual(local(forType('watchtower')[0], forType('watchtower')[0].ground), [90, 334]);
    assert.equal(forType('harbor').filter(l => l.role === 'fixture').length, 1);
});

test('only occupied glass casts onto the street and rain widens its rim without changing the gate', () => {
    const empty = village(false).getLightSources();
    assert.deepEqual(empty.map(l => l.buildingType).sort(), ['command', 'command', 'harbor', 'watchtower']);
    const r = village(true);
    const pools = () => r.getLightSources().filter(l => l.id.startsWith('aperture:'));
    const dry = pools();
    const room = dry.find(l => l.id.startsWith('aperture:watchtower:'));
    const pane = sprites.get('watchtower').templates.find(t => t.group === 1);
    assert.ok(room.id.endsWith(pane.key));
    assert.notEqual(room.color, pane.color);
    assert.ok(room.radius > apertureRadius(pane.area));
    assert.equal(dry.filter(l => l.buildingType === 'watchtower').length, 1);
    const drum = dry.find(l => l.buildingType === 'command');
    const flat = frontEdgeFoot(landmarkFootprint(drum.building), drum.x);
    const rise = buildingCenterToWorld(drum.building, null).y - buildingCenterToWorld(drum.building).y;
    assert.ok(rise > 0);
    assert.equal(drum.ground.y, flat.y - rise);
    r.atmosphereState = { ...r.atmosphereState, weather: { precipitation: 1, frozen: false } };
    const wet = pools().find(l => l.id === room.id);
    assert.equal(wet.radius, room.radius + 4);
    assert.equal(wet.intensity, room.intensity);
    r.atmosphereState = { ...r.atmosphereState, weather: { precipitation: 1, frozen: true } };
    assert.deepEqual(pools(), dry);
    r._roomLitByType.set('watchtower', [0.6]);
    assert.equal(pools().find(l => l.id === room.id).intensity, room.intensity * 0.6);
    r._roomLitByType.set('watchtower', [0.4]);
    assert.ok(!pools().some(l => l.id === room.id));
    assert.ok(!village(true, 720).getLightSources().some(l => l.id.startsWith('aperture:')));
    assert.equal(apertureRadius(1000, 100, 4), APERTURE_RADIUS_CAP);
});

test('a mill doorway overhanging a slope keeps the tower support height', () => {
    const mill = DISTRICT_PROPS.find(prop => prop.id === 'prop.windmill');
    const fixture = { id: 'landmark.prop.windmill', tileX: mill.tileX - 0.25, tileY: mill.tileY + 0.5, height: 16 };
    const renderer = Object.assign(Object.create(worldLightSources), {
        _lastAtmosphere: { clock: { minuteOfDay: 1320 } },
        isleLandmarks: { lightFixtures: () => [fixture] },
        _bridgeLightFixtures: () => [],
        lampRoundLit: () => () => true,
        surfaceRegistry: { aggregateHeightAt: (x, y, a, b) => Math.round(10 * (x + y + a + b)) },
    });
    const light = renderer._hearthLightSources().find(l => l.id === fixture.id);
    const projected = tileToWorld(fixture);
    const rise = supportHeight(mill.tileX, mill.tileY, renderer.surfaceRegistry);
    assert.equal(light.ground.y, projected.y - rise);
    assert.equal(light.origin.y, light.ground.y - fixture.height);
    assert.equal(light.y, light.origin.y);
});

test('wet reflections land at the projected foot, stay on paving and keep four fixed slots', () => {
    const renderer = Object.assign(Object.create(worldLightSources), {
        surfaceRegistry: VILLAGE_SURFACES, pathTiles: new Set(['7,16']), _atmosphereReactions: { surfaceWetness: 1 },
    });
    const ground = tileToWorld(7, 16);
    ground.y -= supportHeight(7, 16);
    const lamp = { id: 'pane', x: ground.x, y: ground.y - 120, ground, radius: 54, role: 'aperture' };
    renderer._wetReflectionPlan = renderer._planWetSourceReflections([
        { ...lamp, role: 'attention' }, { ...lamp, waterOnly: true }, { ...lamp, id: 'carried-lantern:worker' },
        ...Array.from({ length: 6 }, (_, i) => ({ ...lamp, id: 'window-' + i })),
    ]);
    const { entries } = renderer._wetReflectionPlan;
    assert.equal(entries.length, 4);
    for (const entry of entries) {
        assert.match(entry.light.id, /^window-/);
        assert.deepEqual(entry.tiles, [{ tileX: 7, tileY: 16, ...ground }]);
    }
    assert.ok(renderer._wetReflectionCovers(ground.x, ground.y));
    assert.ok(!renderer._wetReflectionCovers(lamp.x, lamp.y));
    renderer._atmosphereReactions.surfaceWetness = 0;
    assert.equal(renderer._planWetSourceReflections([lamp]), null);
});

test('contact raster grounds both posts and leaves air under the suspended board', t => {
    const original = globalThis.document;
    t.after(() => { globalThis.document = original; });
    globalThis.document = { createElement: () => {
        const canvas = {};
        canvas.getContext = () => ({
            createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
            putImageData: image => { canvas.image = image; },
        });
        return canvas;
    } };
    const grounding = getBuildingVisual('taskboard').grounding;
    const { contact } = grounding;
    const cast = stampCastFor(castLightingFor({ lightGrade: { night: 1, sunBand: 0 } }));
    const raster = structureCast('taskboard', grounding, contact, cast);
    const day = stampCastFor(castLightingFor({ lightGrade: { sunBand: 1 }, lighting: { shadowAngleRad: -0.7 } }));
    assert.equal(raster, structureCast('taskboard', grounding, contact, day));
    const { canvas } = raster;
    const alpha = (x, y) => {
        const col = x - contact.offsetX - raster.offsetX;
        const row = y - contact.offsetY - raster.offsetY;
        return canvas.image.data[(row * canvas.width + col) * 4 + 3];
    };
    assert.equal(alpha(-62, -25), 255);
    assert.equal(alpha(50, 21), 255);
    assert.equal(alpha(0, 0), 0);
    assert.ok(canvas.image.data.some((a, i) => i % 4 === 3 && a === 102));
});

test('forge, mine and portal ritual pools ramp with the ritual fade', async () => {
    const { ritualLightSources } = await import('../../claudeville/src/presentation/character-mode/BuildingLightSources.js');
    for (const fade of [0.1, 0.5, 1]) {
        const lights = ritualLightSources.call({
            buildings: ['forge', 'mine', 'portal'].map(type => ({ type })),
            _ritualsFor: id => [{ id }], _ritualFade: () => fade, _ritualProgress: () => 0.3,
            _buildingScreenCenter: () => ({ x: 0, y: 0 }), _mineSeamColor: () => '#abcdff',
            assets: { getEntry: () => null, getAnchor: () => [0, 0] },
        }, 0.8);
        assert.deepEqual(lights.map(l => l.intensity), [0.5, 0.3, 0.26].map(k => fade * k * 0.8));
    }
});
