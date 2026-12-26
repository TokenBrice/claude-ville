import test from 'node:test';
import assert from 'node:assert/strict';

import {
    getBuildingRoomProfile,
} from '../../claudeville/src/presentation/character-mode/BuildingVisualRegistry.js';
import {
    APERTURE_RADIUS_CAP,
    apertureIntensity,
    apertureRadius,
} from '../../claudeville/src/presentation/character-mode/ApertureLights.js';
import { assignRoomSlots } from '../../claudeville/src/presentation/character-mode/RoomGlass.js';
import { BuildingPartGates } from '../../claudeville/src/presentation/character-mode/BuildingPartGates.js';
import { BuildingSprite } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import { chronicleDressingFrame } from '../../claudeville/src/application/MonumentRules.js';

const lantern = (room) => ({ frames: 4, staticFrame: 0, loopFrom: 1, fps: 6, gate: `room.taskboard.${room}` });

function gatesFor(workingIds, { motion = true, timeMs = 0 } = {}) {
    const slots = assignRoomSlots({ workingIds, rooms: 2 });
    const gates = new BuildingPartGates();
    gates.update({
        workingIdsByType: new Map([['taskboard', new Set(workingIds)]]),
        roomSlotsByType: new Map([['taskboard', slots]]),
        timeMs,
        motion,
    });
    return gates;
}

test('a room-gated part burns only for the worker holding that room: N workers light min(N, rooms)', () => {
    for (const [ids, lit] of [[[], 0], [['a'], 1], [['a', 'b'], 2], [['a', 'b', 'c'], 2]]) {
        const gates = gatesFor(ids);
        const burning = [0, 1].filter((k) => gates.frameFor('taskboard', `lantern${k}`, lantern(k)) > 0);
        assert.equal(burning.length, lit, `${ids.length} worker(s)`);
    }
});

test('a single worker lights room 0, not the building-wide work gate', () => {
    const gates = gatesFor(['a']);
    assert.equal(gates.isOpen('room.taskboard.0'), true);
    assert.equal(gates.isOpen('room.taskboard.1'), false);
    assert.equal(gates.isOpen('work.taskboard'), true);
});

test('watchtower cottage door opens one-shot on door.watchtower and closes when empty', () => {
    const door = { frames: 3, staticFrame: 0, fps: 8, gate: 'door.watchtower', oneShot: true, restIsBase: true };
    const gates = new BuildingPartGates();
    gates.update({ workingIdsByType: new Map(), timeMs: 0, motion: true });
    assert.equal(gates.frameFor('watchtower', 'door', door), 0);

    gates.update({ workingIdsByType: new Map([['watchtower', new Set(['w1'])]]), timeMs: 100, motion: true });
    assert.equal(gates.frameFor('watchtower', 'door', door), 0, 'arrival starts cleanly at frame 0');
    gates.update({ workingIdsByType: new Map([['watchtower', new Set(['w1'])]]), timeMs: 220, motion: true });
    assert.equal(gates.frameFor('watchtower', 'door', door), 1, 'steps to ajar');
    gates.update({ workingIdsByType: new Map([['watchtower', new Set(['w1'])]]), timeMs: 340, motion: true });
    assert.equal(gates.frameFor('watchtower', 'door', door), 2, 'holds open while working');

    gates.update({ workingIdsByType: new Map(), timeMs: 460, motion: true });
    assert.equal(gates.frameFor('watchtower', 'door', door), 1, 'steps back to ajar');
    gates.update({ workingIdsByType: new Map(), timeMs: 580, motion: true });
    assert.equal(gates.frameFor('watchtower', 'door', door), 0, 'returns to closed base frame');
});

test('archive rooftop astrolabe loops only while work.archive is open and motion is enabled', () => {
    const astrolabe = { frames: 4, staticFrame: 0, fps: 5, gate: 'work.archive', restIsBase: true };
    const gates = new BuildingPartGates();
    gates.update({ workingIdsByType: new Map(), timeMs: 600, motion: true });
    assert.equal(gates.frameFor('archive', 'astrolabe', astrolabe), 0);

    const seen = new Set();
    for (const timeMs of [0, 200, 400, 600]) {
        gates.update({ workingIdsByType: new Map([['archive', new Set(['a1'])]]), timeMs, motion: true });
        seen.add(gates.frameFor('archive', 'astrolabe', astrolabe));
    }
    assert.deepEqual([...seen], [0, 1, 2, 3]);

    gates.update({ workingIdsByType: new Map([['archive', new Set(['a1'])]]), timeMs: 400, motion: false });
    assert.equal(gates.frameFor('archive', 'astrolabe', astrolabe), 0, 'reduced motion holds staticFrame');
});

test('tavern hearth cycle runs for patrons/workers and stays off while banked rest mask is active', () => {
    const cycle = { gate: 'work.tavern', mode: 'tongues', lanePx: 2, keepPx: 2, hz: 8 };
    const renderer = Object.assign(Object.create(BuildingSprite.prototype), {
        motionScale: 1,
        partGates: new BuildingPartGates(),
        _visitorStatusByType: new Map(),
        _patronIdsByType: new Map(),
    });
    assert.equal(renderer._restMaskShowing({ type: 'tavern' }), true);
    assert.equal(renderer._emitterCycleActive('tavern', cycle), false, 'never animates when banked');

    renderer._patronIdsByType.set('tavern', new Set(['patron-1']));
    assert.equal(renderer._restMaskShowing({ type: 'tavern' }), false);
    assert.equal(renderer._emitterCycleActive('tavern', cycle), true, 'animates while patrons keep hearth unbanked');

    renderer.motionScale = 0;
    assert.equal(renderer._emitterCycleActive('tavern', cycle), false, 'respects reduced motion');
});

test('chronicle dressing night accents illuminate only when earned and village lamps burn', () => {
    const portalEntry = {
        id: 'building.portal',
        layers: {
            obeliskBraziers: { frames: 2, frameW: 216, frameH: 75, anchor: [156, 192], dressing: true, materialClass: 'stone' },
            obeliskBraziersGlow: {
                frames: 2, frameW: 216, frameH: 75, anchor: [156, 192], dressing: true, dressingOf: 'obeliskBraziers',
                gate: 'lamps', fixture: true, materialClass: 'glass-rune',
                emissive: { strength: 0.72, sources: [{ id: 'emissive.portal.obeliskBraziersGlow', kind: 'rune', geometry: 'authored-albedo', strength: 0.72 }] },
            },
        },
    };
    const mineEntry = {
        id: 'building.mine',
        layers: {
            crystalPlinth: { frames: 2, frameW: 28, frameH: 34, anchor: [116, 207], dressing: true, materialClass: 'stone' },
            crystalPlinthGlow: {
                frames: 2, frameW: 28, frameH: 34, anchor: [116, 207], dressing: true, dressingOf: 'crystalPlinth',
                gate: 'lamps', fixture: true, materialClass: 'glass-rune',
                emissive: { strength: 0.65, sources: [{ id: 'emissive.mine.crystalPlinthGlow', kind: 'rune', geometry: 'authored-albedo', strength: 0.65 }] },
            },
        },
    };

    const makeRenderer = ({ records, hour }) => Object.assign(Object.create(BuildingSprite.prototype), {
        motionScale: 1,
        atmosphereState: { clock: { minuteOfDay: hour * 60 } },
        assets: {
            getAnchor: (id) => (id === 'building.portal' ? [156, 202] : [128, 203]),
            get: (id) => (id.includes('obelisk') ? { width: 432, height: 75 } : { width: 56, height: 34 }),
            assetVersion: 'test',
        },
        chronicleDressing: { frameFor: (type, name, frames) => chronicleDressingFrame({ records }, type, name, frames) },
        partGates: new BuildingPartGates(),
    });

    // Unearned at night -> neither base dressing nor glow draws.
    assert.deepEqual(makeRenderer({ records: 10, hour: 22 }).partDrawsFor(portalEntry, { type: 'portal' }, 0, 0).map(d => d.name), []);
    assert.deepEqual(makeRenderer({ records: 10, hour: 22 }).partDrawsFor(mineEntry, { type: 'mine' }, 0, 0).map(d => d.name), []);

    // Earned at noon -> base dressing draws, lamps-gated glow stays hidden.
    assert.deepEqual(makeRenderer({ records: 100, hour: 12 }).partDrawsFor(portalEntry, { type: 'portal' }, 0, 0).map(d => d.name), ['obeliskBraziers']);
    assert.deepEqual(makeRenderer({ records: 100, hour: 12 }).partDrawsFor(mineEntry, { type: 'mine' }, 0, 0).map(d => d.name), ['crystalPlinth']);

    // Earned flagship (100) at night -> both draw frame 0 with fixture flag on glow.
    const portalNight = makeRenderer({ records: 100, hour: 22 }).partDrawsFor(portalEntry, { type: 'portal' }, 0, 0);
    assert.deepEqual(portalNight.map(d => [d.name, d.frame, d.fixture]), [['obeliskBraziers', 0, false], ['obeliskBraziersGlow', 0, true]]);

    // Earned aurora (1000) at night -> both draw frame 1 with fixture flag on glow.
    const mineNight = makeRenderer({ records: 1000, hour: 22 }).partDrawsFor(mineEntry, { type: 'mine' }, 0, 0);
    assert.deepEqual(mineNight.map(d => [d.name, d.frame, d.fixture]), [['crystalPlinth', 1, false], ['crystalPlinthGlow', 1, true]]);
});

test('a working occupant keeps its room while it keeps working', () => {
    const first = assignRoomSlots({ previous: null, workingIds: ['a', 'b'], rooms: 3 });
    assert.deepEqual([...first.assignment.entries()], [['a', 0], ['b', 1]]);
    // 'a' stops working: only its room goes dark, 'b' does not move.
    const second = assignRoomSlots({ previous: first.assignment, workingIds: ['b'], rooms: 3 });
    assert.deepEqual([...second.assignment.entries()], [['b', 1]]);
    // A new worker takes the freed room, not 'b' s.
    const third = assignRoomSlots({ previous: second.assignment, workingIds: ['b', 'c'], rooms: 3 });
    assert.equal(third.assignment.get('b'), 1);
    assert.equal(third.assignment.get('c'), 0);
});

test('never more lit rooms than the art has; the surplus is an exact count', () => {
    const { assignment, overflow } = assignRoomSlots({
        previous: null,
        workingIds: ['a', 'b', 'c', 'd'],
        rooms: 2,
    });
    assert.equal(assignment.size, 2);
    assert.equal(overflow, 2);
});

test('rooms with no workers light nothing', () => {
    const { assignment, overflow } = assignRoomSlots({ previous: null, workingIds: [], rooms: 3 });
    assert.equal(assignment.size, 0);
    assert.equal(overflow, 0);
});

test('every painted pane is a room: Archive 10, Command 11 (B3-01)', () => {
    assert.equal(getBuildingRoomProfile('archive').slots.length, 10);
    assert.equal(getBuildingRoomProfile('command').slots.length, 11);
});

test('NE v0.67.1 P12: aperture radius (35 + 2.4 sqrt A) and intensity floor (0.61) boost worked rooms at night and leave day unchanged', () => {
    assert.equal(apertureRadius(0), 35);
    assert.ok(Math.abs(apertureRadius(100) - (35 + 2.4 * 10)) < 1e-9);
    assert.equal(apertureRadius(10000), APERTURE_RADIUS_CAP);
    assert.ok(Math.abs(apertureIntensity(0, 1, 1) - 0.61) < 1e-9);
    assert.ok(Math.abs(apertureIntensity(80, 0.95, 1) - (0.61 + 80 / 400) * 0.95) < 1e-9);
    assert.equal(apertureIntensity(1000, 1, 1), 1.2);
    assert.equal(apertureIntensity(80, 1, 0), 0);

    const archive = { type: 'archive' };
    const aperture = {
        building: archive,
        template: { group: 1, area: 64, key: '80.110', cx: 80, cy: 110, color: '#fcb447' },
        source: { id: 'aperture:archive:80.110', kind: 'point', role: 'aperture', x: 80, y: 110, color: '#fcb447', buildingType: 'archive', building: archive },
    };
    const makeRenderer = (minuteOfDay, roomLit) => Object.assign(Object.create(BuildingSprite.prototype), {
        atmosphereState: { clock: { minuteOfDay }, reactions: { windowWarmth: 0 } },
        lightingState: { sourceEnergy: { core: 0.95, halo: 1, spill: 1, bloom: 0.5, reach: 1, gain: 1 } },
        motionScale: 1,
        _roomLitByType: new Map([['archive', [roomLit]]]),
        _staticLightSources: () => [],
        _ritualLightSources: () => [],
        _forgeSpillLightSources: () => [],
        _archiveSpillLightSources: () => [],
        _apertureSources: () => [aperture],
    });

    // Night with worked room (1.0): emits boosted radius and intensity.
    const [lit] = makeRenderer(22 * 60, 1).getLightSources();
    assert.equal(lit.id, 'aperture:archive:80.110');
    assert.ok(Math.abs(lit.radius - (35 + 2.4 * 8)) < 1e-9);
    assert.ok(Math.abs(lit.intensity - (0.61 + 64 / 400) * 0.95) < 1e-9);

    // Day (noon): room aperture gate is zero even if roomLit is set -> day unchanged.
    assert.deepEqual(makeRenderer(12 * 60, 1).getLightSources(), []);
});
