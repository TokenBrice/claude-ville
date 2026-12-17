import test from 'node:test';
import assert from 'node:assert/strict';

import {
    AMBIENT_EVENT_KINDS,
    AMBIENT_TIERS,
    buildAmbientSchedule,
    createAmbientScheduler,
} from '../../claudeville/src/presentation/character-mode/AmbientEvents.js';
import {
    OCEAN_HORIZON_WORLD_Y,
    distantShowerFront,
    mirrorAccentGate,
    mirrorAccentRainCut,
    mirrorRainDrop,
    squallApproach,
} from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import {
    FAR_SEA_STATIONS,
    FAR_SEA_TRAVEL_PX,
    HORIZON_BAND_ROWS,
    HORIZON_LIFE_KINDS,
    drawHorizonLife,
    farSeaTravelPx,
    horizonLifeStamps,
} from '../../claudeville/src/presentation/character-mode/HorizonLife.js';
import { MAP_SIZE } from '../../claudeville/src/config/constants.js';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { PNG } from 'pngjs';
import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { coastDistanceProbe } from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import { buildingCenterToWorld, tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import {
    BERTHS,
    COAST_ANCHORAGE_SLOTS,
    COMMIT_LAGOON_SQUAD_ANCHORAGES,
    HARBOR_INBOUND_ENTRIES,
    HARBOR_LANE_NODES,
    HARBOR_SEA_EXITS,
    HARBOR_SQUAD_ANCHORAGES,
    composeWaterPath,
    harborInboundEntry,
    harborSeaExit,
    harborWaterField,
} from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import {
    WildlifeRenderer,
    dabbleAt,
    duckAshoreShare,
    duckPoint,
    fishSchoolPoint,
    heronPose,
    heronRelocation,
    upwindFacing,
} from '../../claudeville/src/presentation/character-mode/WildlifeRenderer.js';
import { WIND_SPEED_BY_TYPE } from '../../claudeville/src/presentation/character-mode/Wind.js';
import { AUTHORED_DAY_SITE, createAtmosphereSnapshot } from '../../claudeville/src/presentation/character-mode/AtmosphereState.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { SceneryEngine } from '../../claudeville/src/presentation/character-mode/SceneryEngine.js';
import { CALM_WATER_FAUNA, DISTRICT_PROPS, HERON_SHALLOWS, MARINE_FISH_SCHOOLS, OFFSHORE_SCENERY, SHORE_FAUNA } from '../../claudeville/src/config/scenery.js';

const FAIR = Object.freeze({ type: 'clear', nextType: 'clear', cloudCover: 0.1, transitionProgress: 0.4, precipitation: 0 });
const FRONT = Object.freeze({ type: 'partly-cloudy', nextType: 'overcast', cloudCover: 0.5, transitionProgress: 0.3, precipitation: 0 });
const DAY = Object.freeze({ weather: FAIR, phase: 'day', season: 'summer', motionScale: 1, level: 0, calm: false });
const NEW_KINDS = ['heron-relocation', 'far-gull-wisp', 'distant-shower', 'whale-spout', 'dolphin-pod'];

function daySweep(scheduler, date, ctx) {
    const schedule = buildAmbientSchedule(date);
    const seen = [];
    for (let t = schedule.dayStartMs; t < schedule.dayEndMs; t += 10000) {
        const r = scheduler.at(t, ctx);
        for (const tier of AMBIENT_TIERS) if (r[tier]) seen.push(`${tier}:${r[tier].kind}:${r[tier].startMs}`);
    }
    return seen;
}

test('the new kinds are live, scheduled deterministically and only when their gates allow', () => {
    const ids = AMBIENT_EVENT_KINDS.filter(kind => kind.live).map(kind => kind.id);
    for (const id of NEW_KINDS) assert.ok(ids.includes(id), id);
    const date = new Date(2026, 6, 14);
    const fair = daySweep(createAmbientScheduler(), date, DAY);
    assert.deepEqual(fair, daySweep(createAmbientScheduler(), date, DAY), 'same date, same events');
    const kindsSeen = new Set(fair.map(entry => entry.split(':')[1]));
    for (const id of ['far-gull-wisp', 'heron-relocation']) assert.ok(kindsSeen.has(id), `fair day runs ${id}`);
    assert.ok(!kindsSeen.has('distant-shower'), 'no shower without a front');

    const front = new Set(daySweep(createAmbientScheduler(), date, { ...DAY, weather: FRONT }).map(entry => entry.split(':')[1]));
    assert.ok(front.has('distant-shower'), 'a front brings the distant shower');
    assert.ok(!front.has('whale-spout') && !front.has('dolphin-pod'), 'whales and dolphins keep to calm seas');

    const scheduler = createAmbientScheduler();
    const start = new Date(2026, 6, 14, 9).getTime();
    for (let t = start; t < start + 6 * 3600000; t += 10000) {
        const night = scheduler.at(t, { ...DAY, phase: 'night' });
        for (const tier of AMBIENT_TIERS) {
            assert.ok(!['far-gull-wisp', 'whale-spout', 'dolphin-pod', 'heron-relocation'].includes(night[tier]?.kind));
        }
        const reduced = scheduler.at(t, { ...DAY, motionScale: 0 });
        for (const tier of AMBIENT_TIERS) assert.equal(reduced[tier], null);
        const storm = scheduler.at(t, { ...DAY, weather: { ...FAIR, type: 'storm', cloudCover: 0.95 } });
        assert.equal(storm.frequent, null);
        assert.notEqual(storm.occasional?.kind, 'heron-relocation');
    }
});

test('whale-spout and dolphin-pod run on the frequent cadence while rare stays within 3/day', () => {
    for (let day = 0; day < 30; day++) {
        const schedule = buildAmbientSchedule(new Date(2026, 0, 1 + day));
        assert.ok(schedule.rare.length <= 3);
        const whales = schedule.frequent.filter(slot => slot.order.some(kind => kind.id === 'whale-spout')).length;
        const pods = schedule.frequent.filter(slot => slot.order.some(kind => kind.id === 'dolphin-pod')).length;
        assert.ok(whales > 0 && pods > 0, `day ${day}: ${whales} whales, ${pods} pods on frequent cadence`);
    }
});

test('the distant shower window contains the squall window and adds approaching overcast', () => {
    let squall = 0;
    let shower = 0;
    // The squall's own window (a rain or storm knot ahead) is wholly inside
    // the shower's; an overcast knot ahead qualifies the shower alone.
    for (const [type, nextType, rate] of [['partly-cloudy', 'rain', 0.3], ['clear', 'storm', 0.1], ['overcast', 'rain', 0.05], ['clear', 'overcast', 0], ['partly-cloudy', 'overcast', 0]]) {
        for (let p = 0; p < 1; p += 0.002) {
            const weather = { type, nextType, transitionProgress: p, precipitation: rate * p };
            if (squallApproach(weather)) {
                squall++;
                assert.ok(distantShowerFront(weather), `${type}→${nextType} at ${p}`);
            }
            if (distantShowerFront(weather)) shower++;
        }
    }
    assert.ok(squall > 0 && shower >= 3 * squall, `${shower} vs ${squall}`);
    assert.ok(distantShowerFront({ type: 'clear', nextType: 'overcast', transitionProgress: 0.7 }));
    assert.ok(!distantShowerFront({ type: 'rain', nextType: 'storm', transitionProgress: 0.1, precipitation: 0.5 }));
    assert.ok(!distantShowerFront({ type: 'overcast', nextType: 'overcast', transitionProgress: 0.5 }));
    assert.ok(!distantShowerFront({ type: 'fog', nextType: 'rain', transitionProgress: 0.1, precipitation: 0.01 }));
});

// The live island: the renderer's own terrain noise, so every station is
// checked against the water the village actually draws.
const noise = Object.create(IsometricRenderer.prototype);
const terrainSeed = [];
for (let y = 0; y < MAP_SIZE; y++) for (let x = 0; x < MAP_SIZE; x++) terrainSeed.push(noise._tileNoise(x, y));
const scenery = new SceneryEngine({
    world: null,
    terrainSeed,
    tileNoise: (x, y) => noise._tileNoise(x, y),
    smoothNoise: (x, y, scale) => noise._smoothNoise(x, y, scale),
});
scenery.generateBridges();
const water = scenery.getWaterTiles();
const deep = scenery.getDeepWaterTiles();
const lagoon = scenery.getLagoonWaterTiles();
const shore = scenery.getShoreTiles();
const bridges = scenery.getBridgeTiles();
const keyOf = point => `${Math.floor(point.tileX)},${Math.floor(point.tileY)}`;
const isWater = key => water.has(key) && !bridges.has(key);

test('every duck step is on open water or its own bank', () => {
    const point = { tileX: 0, tileY: 0 };
    CALM_WATER_FAUNA.forEach((duck, index) => {
        const bankKey = keyOf(duck.bank);
        assert.ok(shore.has(bankKey) && !water.has(bankKey), `duck ${index} bank ${bankKey} is a shore tile`);
        const [bx, by] = bankKey.split(',').map(Number);
        assert.ok([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => isWater(`${bx + dx},${by + dy}`)), `duck ${index} bank touches water`);
        for (let lap = 0; lap < 1; lap += 0.01) {
            const motionMs = lap * duck.lapS * 1000;
            for (let cover = 0; cover <= 1.0001; cover += 0.1) {
                const key = keyOf(duckPoint(duck, index, { motionMs, cover }, point));
                assert.ok(isWater(key), `duck ${index} lap ${lap.toFixed(2)} cover ${cover.toFixed(1)} on ${key}`);
            }
            for (let ashore = 0; ashore <= 1.0001; ashore += 0.025) {
                const key = keyOf(duckPoint(duck, index, { motionMs, ashore }, point));
                assert.ok(isWater(key) || key === bankKey, `duck ${index} ashore ${ashore.toFixed(3)} on ${key}`);
            }
        }
        assert.equal(keyOf(duckPoint(duck, index, { ashore: 1 }, point)), bankKey);
    });
    let beats = 0;
    for (let t = 0; t < 24 * 3600000; t += 100) {
        const dabble = dabbleAt(t);
        if (!dabble) continue;
        beats++;
        assert.ok(dabble.dip.every(dip => dip >= 0 && dip <= 2));
    }
    assert.ok(beats > 0, 'ducks dabble now and then');
});

test('every duck step and lilypad stays clear of landmark bridges, buildings and trees', () => {
    const sprites = new URL('../../claudeville/assets/sprites/', import.meta.url);
    const manifest = yaml.load(readFileSync(new URL('manifest.yaml', sprites), 'utf8'));
    const entries = new Map();
    for (const section of Object.values(manifest)) {
        if (Array.isArray(section)) for (const entry of section) if (entry?.id) entries.set(entry.id, entry);
    }
    const pngCache = new Map();
    const loadPng = (rel) => {
        if (!pngCache.has(rel)) pngCache.set(rel, PNG.sync.read(readFileSync(new URL(rel, sprites))));
        return pngCache.get(rel);
    };

    const host = Object.create(IsometricRenderer.prototype);
    host.world = { buildings: new Map(BUILDING_DEFS.map(def => [def.type, new Building(def)])) };
    host.terrainSeed = terrainSeed;
    for (const key of ['pathTiles', 'townSquareTiles', 'mainAvenueTiles', 'avenueTiles', 'dirtPathTiles', 'busyWalkTiles', 'commandCenterRoadTiles']) host[key] = new Set();
    host._generatePaths();
    const fullScenery = new SceneryEngine({
        world: host.world, terrainSeed,
        tileNoise: (x, y) => host._tileNoise(x, y), smoothNoise: (x, y, s) => host._smoothNoise(x, y, s),
    });
    fullScenery.generateBridges();
    host.bridgeTiles = fullScenery.getBridgeTiles();
    host.waterTiles = fullScenery.getWaterTiles();
    host.shoreTiles = fullScenery.getShoreTiles();
    host.deepWaterTiles = fullScenery.getDeepWaterTiles();
    host.lagoonWaterTiles = fullScenery.getLagoonWaterTiles();
    host.waterMeta = fullScenery.getWaterMeta();
    host.harborWaterApronTiles = host._buildHarborWaterApronTiles();
    for (const key of host.bridgeTiles.keys()) host.pathTiles.add(key);
    host._generateFrontageSpurs();
    const clear = new Set([...host.pathTiles, ...host.yardClearTiles]);
    const coast = coastDistanceProbe(host);
    fullScenery.generateFlatVegetation(clear, host.bridgeTiles);
    fullScenery.generateTrees(clear, host.bridgeTiles, (x, y) => host._isInBridgeTreeExclusion(x, y), coast, (x, y) => host._nearMainAvenue(x, y));
    host.bridgeSpans = host._buildBridgeSpans();

    const bridgeOccluders = [];
    for (const span of host.bridgeSpans) {
        const spriteId = host._bridgeSpriteId(span);
        const entry = entries.get(spriteId);
        if (!entry) continue;
        const [ax, ay] = entry.anchor;
        const midX = (span.start.x + span.end.x) / 2;
        const midY = (span.start.y + span.end.y) / 2;
        bridgeOccluders.push({ id: `bridge:${span.id || spriteId}`, art: loadPng(`bridges/${spriteId}.png`), left: Math.round(midX - ax), top: Math.round(midY - ay) });
    }
    assert.ok(bridgeOccluders.some(o => o.id === 'bridge:central-river-bridge'), 'central-river-bridge mask loaded');

    const allOccluders = [...bridgeOccluders];
    for (const def of BUILDING_DEFS) {
        const id = `building.${def.type}`;
        const [ax, ay] = entries.get(id).anchor;
        const centre = buildingCenterToWorld(def);
        allOccluders.push({ id, art: loadPng(`buildings/${id}/base.png`), left: Math.round(centre.x - ax), top: Math.round(centre.y - ay) });
    }
    for (const tree of fullScenery.getTreeProps()) {
        const id = tree.spriteId || `veg.tree.${tree.species}.${tree.size}`;
        const entry = entries.get(id);
        if (!entry) continue;
        let art;
        try { art = loadPng(`vegetation/${id}.png`); } catch { continue; }
        const [ax, ay] = entry.anchor;
        const pos = tileToWorld(tree.tileX, tree.tileY);
        allOccluders.push({ id: `${id}@${tree.tileX.toFixed(1)},${tree.tileY.toFixed(1)}`, art, left: Math.round(pos.x - ax), top: Math.round(pos.y - ay) });
    }

    const overlaps = (sprite, anchor, tx, ty, occluders) => {
        const pos = tileToWorld(tx, ty);
        const wx = Math.round(pos.x);
        const wy = Math.round(pos.y);
        for (const occ of occluders) {
            if (wx - anchor[0] + sprite.width <= occ.left || wx - anchor[0] >= occ.left + occ.art.width) continue;
            if (wy - anchor[1] + sprite.height <= occ.top || wy - anchor[1] >= occ.top + occ.art.height) continue;
            for (let v = 0; v < sprite.height; v++) {
                for (let u = 0; u < sprite.width; u++) {
                    if (sprite.data[(v * sprite.width + u) * 4 + 3] === 0) continue;
                    const ox = wx - anchor[0] + u - occ.left;
                    const oy = wy - anchor[1] + v - occ.top;
                    if (ox >= 0 && oy >= 0 && ox < occ.art.width && oy < occ.art.height && occ.art.data[(oy * occ.art.width + ox) * 4 + 3] > 0) {
                        return occ.id;
                    }
                }
            }
        }
        return null;
    };

    const duckEntry = entries.get('prop.duck');
    const duckSheet = loadPng('props/prop.duck.png');
    const duckArt = duckEntry.frameW && duckEntry.frameH ? (() => {
        const fw = duckEntry.frameW, fh = duckEntry.frameH;
        const data = Buffer.alloc(fw * fh * 4);
        for (let y = 0; y < fh; y++) {
            duckSheet.data.copy(data, y * fw * 4, y * duckSheet.width * 4, y * duckSheet.width * 4 + fw * 4);
        }
        return { width: fw, height: fh, data };
    })() : duckSheet;
    const duckAnchor = duckEntry.anchor;
    const point = { tileX: 0, tileY: 0 };
    CALM_WATER_FAUNA.forEach((duck, index) => {
        for (let lap = 0; lap < 1; lap += 0.02) {
            const motionMs = lap * duck.lapS * 1000;
            for (let cover = 0; cover <= 1.0001; cover += 0.2) {
                duckPoint(duck, index, { motionMs, cover }, point);
                const hit = overlaps(duckArt, duckAnchor, point.tileX, point.tileY, allOccluders);
                assert.equal(hit, null, `duck ${index} lap ${lap.toFixed(2)} cover ${cover.toFixed(1)} (${point.tileX.toFixed(2)},${point.tileY.toFixed(2)}) overlaps ${hit}`);
            }
            for (let ashore = 0.1; ashore <= 1.0001; ashore += 0.1) {
                duckPoint(duck, index, { motionMs, ashore }, point);
                const hit = overlaps(duckArt, duckAnchor, point.tileX, point.tileY, allOccluders);
                assert.equal(hit, null, `duck ${index} lap ${lap.toFixed(2)} ashore ${ashore.toFixed(1)} (${point.tileX.toFixed(2)},${point.tileY.toFixed(2)}) overlaps ${hit}`);
            }
        }
    });

    const lilyArt = loadPng('vegetation/veg.lilypad.png');
    const lilyAnchor = entries.get('veg.lilypad')?.anchor || [16, 22];
    for (const prop of DISTRICT_PROPS) {
        if (prop.id !== 'veg.lilypad') continue;
        assert.ok(isWater(keyOf(prop)), `lilypad at ${prop.tileX},${prop.tileY} is on open water`);
        const hit = overlaps(lilyArt, lilyAnchor, prop.tileX, prop.tileY, bridgeOccluders);
        assert.equal(hit, null, `lilypad at ${prop.tileX},${prop.tileY} overlaps ${hit}`);
    }
});

// A WildlifeRenderer over the live water, recording what each duck draws:
// 'swim' (the whole frame), 'bank' (reflection cropped) or 'sleep' (head
// tucked onto the back), at its world point.
function duckPoses(renderer, atmosphere, frameNow) {
    renderer.host._lastAtmosphere = atmosphere;
    renderer._sceneFrameNow = frameNow;
    const poses = [];
    const ctx = {
        globalAlpha: 1,
        fillStyle: '',
        save() {},
        restore() {},
        fillRect() {},
        drawImage(img, sx, sy, sw, sh, dx, dy) {
            if (img.id !== 'prop.duck') return;
            if (sx === 10) poses.at(-1).pose = 'sleep';
            else poses.push({ pose: sy > 0 ? 'body' : 'bank', x: dx + 16, y: dy + 24 - sy });
        },
    };
    renderer.host.sprites.drawSprite = (_ctx, id, x, y) => {
        if (id === 'prop.duck') poses.push({ pose: 'swim', x, y });
    };
    renderer.drawWaterfowl(ctx);
    return poses;
}

test('pinned dusk and night hours bring every duck to its bank and to sleep', () => {
    const art = { 'prop.duck': { id: 'prop.duck', width: 32, height: 32 }, 'prop.heron': { id: 'prop.heron', width: 32, height: 48 } };
    const renderer = new WildlifeRenderer({
        sprites: { drawSprite() {} },
        assets: { get: id => art[id], getAnchor: id => (id === 'prop.duck' ? [16, 24] : [16, 42]) },
        _getVisibleTileBounds: () => ({ startX: 0, startY: 0, endX: MAP_SIZE, endY: MAP_SIZE }),
        waterTiles: water,
        deepWaterTiles: deep,
        shoreTiles: shore,
        bridgeTiles: bridges,
        motionScale: 1,
        motionTimeMs: 4321000,
        waterFrame: 0,
        ambientEvents: null,
    });
    // QA's path: a noon frame, then the hour pinned forward 16 ms later. The
    // authored day (LA-2 would shift dusk by the host's real sun), so 19.9 is
    // late dusk on every host timezone.
    const at = hour => createAtmosphereSnapshot({ now: new Date(2026, 9, 9, 12, 0), hourOverride: hour, weatherOverride: 'clear', timelineMode: 'fixed', solarSite: AUTHORED_DAY_SITE });
    const bankOf = duck => ({ x: (duck.bank.tileX - duck.bank.tileY) * 32, y: (duck.bank.tileX + duck.bank.tileY) * 16 });
    const noon = duckPoses(renderer, at(12), 1000);
    assert.equal(noon.length, CALM_WATER_FAUNA.length);
    assert.ok(noon.every(duck => duck.pose === 'swim'), 'ducks paddle at noon');
    for (const [hour, pose] of [[19.9, 'bank'], [23.5, 'sleep'], [2, 'sleep']]) {
        const atmosphere = at(hour);
        assert.equal(duckAshoreShare(atmosphere.phase, atmosphere.phaseProgress), 1, `ashore at ${hour}`);
        const drawn = duckPoses(renderer, atmosphere, hour === 19.9 ? 1016 : 1032);
        assert.equal(drawn.length, CALM_WATER_FAUNA.length, `every duck drawn at ${hour}`);
        drawn.forEach((duck, index) => {
            const bank = bankOf(CALM_WATER_FAUNA[index]);
            assert.equal(duck.pose, pose, `duck ${index} at ${hour}`);
            // Whole-texel placement, the sleeping body settled one texel.
            assert.ok(Math.abs(duck.x - bank.x) <= 1 && Math.abs(duck.y - bank.y) <= 2, `duck ${index} on its bank at ${hour}`);
        });
    }
    // Reduced motion snaps to the same end state.
    renderer.host.motionScale = 0;
    assert.ok(duckPoses(renderer, at(23.5), 1048).every(duck => duck.pose === 'sleep'));
    renderer.host.motionScale = 1;
    // Dawn takes them back out; the share is the clock's, not the frame's.
    assert.equal(duckAshoreShare('day', 0.5), 0);
    assert.equal(duckAshoreShare('dusk', 0.1), 0);
    assert.ok(duckAshoreShare('dusk', 0.5) > 0 && duckAshoreShare('dusk', 0.5) < 1);
    assert.equal(duckAshoreShare('dawn', 0.9), 0);
    assert.ok(duckPoses(renderer, at(10), 1064).every(duck => duck.pose === 'swim'));
});

test('every fish step stays in its body of water', () => {
    const point = { tileX: 0, tileY: 0 };
    MARINE_FISH_SCHOOLS.forEach((fish, index) => {
        assert.ok(fish.path?.length >= 2, `school ${index} has a path`);
        for (let t = 0; t < fish.driftS * 2000; t += 250) {
            const key = keyOf(fishSchoolPoint(fish, t, point));
            assert.ok(isWater(key) && (!deep.has(key) || lagoon.has(key)), `school ${index} at ${t} ms on ${key}`);
        }
    });
});

test('herons stand only on the five shallows and hop between them', () => {
    assert.equal(HERON_SHALLOWS.length, 5);
    for (const shallow of HERON_SHALLOWS) {
        const key = keyOf(shallow);
        assert.ok(!bridges.has(key) && ((water.has(key) && !deep.has(key)) || shore.has(key)), `shallow ${key}`);
    }
    const homes = SHORE_FAUNA.map(heron => heron.shallow);
    const pose = {};
    for (let i = 0; i < 200; i++) {
        const event = { kind: 'heron-relocation', tier: 'occasional', startMs: 1000000, endMs: 1000000 + 24000 + (i % 17) * 1000, seed: i / 200 };
        const plan = heronRelocation(event);
        assert.ok(!homes.includes(plan.to) && homes.includes(plan.from));
        const span = event.endMs - event.startMs;
        let stabMs = 0;
        let beats = 0;
        let lastFrame = -1;
        for (let t = -500; t <= span + 500; t += 20) {
            heronPose(plan.heron, event, event.startMs + t, pose);
            if (pose.flying) {
                assert.ok(pose.altitude > 0 && pose.frame >= 0 && pose.frame <= 2);
                if (pose.frame === 0 && lastFrame !== 0) beats++;
                lastFrame = pose.frame;
                continue;
            }
            lastFrame = -1;
            const key = keyOf(pose);
            assert.ok(HERON_SHALLOWS.some(shallow => keyOf(shallow) === key), `standing on ${key}`);
            if (pose.stab >= 0) stabMs += 20;
        }
        assert.ok(beats <= 4, 'two wingbeats a hop');
        const from = HERON_SHALLOWS[plan.from];
        const to = HERON_SHALLOWS[plan.to];
        assert.ok(Math.hypot(to.tileX - from.tileX, to.tileY - from.tileY) <= 5, `hop ${plan.from}→${plan.to} is short`);
        assert.ok(stabMs <= 400, `stab ${stabMs} ms`);
        heronPose(plan.heron, event, event.startMs + span / 2, pose);
        assert.equal(keyOf(pose), keyOf(HERON_SHALLOWS[plan.to]));
        heronPose(plan.heron, event, event.endMs, pose);
        assert.equal(keyOf(pose), keyOf(HERON_SHALLOWS[plan.from]));
    }
    heronPose(0, { kind: 'gull-fishing-run', startMs: 0, endMs: 1e9, seed: 0.5 }, 5000, pose);
    assert.equal(pose.flying, false);
});

test('roosting gulls and standing herons face into a real wind (QW-2)', () => {
    // Facing 1 is screen right, -1 screen left; the knot wind blows toward +x.
    const still = WIND_SPEED_BY_TYPE.fog;
    for (const authored of [-1, 1]) {
        assert.equal(upwindFacing(authored, still), authored, 'still air keeps the authored facing');
        assert.equal(upwindFacing(authored, -still), authored);
        assert.equal(upwindFacing(authored, 0), authored);
        for (const type of ['clear', 'partly-cloudy', 'overcast', 'rain', 'storm']) {
            const speed = WIND_SPEED_BY_TYPE[type];
            assert.equal(upwindFacing(authored, speed), -1, `${type}: a wind toward the right is met facing left`);
            assert.equal(upwindFacing(authored, -speed), 1, `${type}: a wind toward the left is met facing right`);
        }
    }
    // In a storm all four roosts face the gale, whatever their authored side.
    for (const authored of [-1, 1, -1, 1]) assert.equal(upwindFacing(authored, -WIND_SPEED_BY_TYPE.storm), 1);
    // A standing heron faces west in still air and upwind in a wind; in
    // flight it keeps its heading.
    const pose = {};
    for (let index = 0; index < SHORE_FAUNA.length; index++) {
        assert.equal(heronPose(index, null, 0, pose, still).facing, -1);
        assert.equal(heronPose(index, null, 0, pose).facing, -1);
        assert.equal(heronPose(index, null, 0, pose, 0.9).facing, -1);
        assert.equal(heronPose(index, null, 0, pose, -0.9).facing, 1);
    }
    const event = { kind: 'heron-relocation', tier: 'occasional', startMs: 1000000, endMs: 1030000, seed: 0.37 };
    const plan = heronRelocation(event);
    for (let t = 0; t < 30000; t += 50) {
        const calm = heronPose(plan.heron, event, event.startMs + t, {}, still);
        const windy = heronPose(plan.heron, event, event.startMs + t, {}, -1.3);
        if (calm.flying) assert.equal(windy.facing, calm.facing, 'a flying heron keeps its heading');
        else assert.equal(windy.facing, 1, 'a standing heron faces into the gale');
    }
});

// World px → tile coords (Projection's inverse: 64 × 32 tiles).
const worldTile = (x, y) => ({ tileX: (y / 16 + x / 32) / 2, tileY: (y / 16 - x / 32) / 2 });
// Tiles a point lies outside the map off any outer shore (NE, SE, NW or SW);
// every ship lane, anchorage and the release slip lie inside the map.
const tilesOffShore = (x, y) => {
    const t = worldTile(x, y);
    return Math.max(-t.tileY, t.tileX - (MAP_SIZE - 1), -t.tileX, t.tileY - (MAP_SIZE - 1));
};
const FAR_SEA_KINDS = ['whale-spout', 'dolphin-pod', 'far-gull-wisp'];

test('far-sea life surfaces in open sea with 4 stations inside 1920x1080 view, the shower in the horizon band, never a vessel', () => {
    const top = OCEAN_HORIZON_WORLD_Y + 1;
    const bottom = OCEAN_HORIZON_WORLD_Y + HORIZON_BAND_ROWS;
    for (const station of FAR_SEA_STATIONS) {
        assert.ok(
            station.tileY <= -3 || station.tileX >= MAP_SIZE + 2 || station.tileX <= -3 || station.tileY >= MAP_SIZE + 2,
            `station ${station.tileX},${station.tileY} is off the island shores`,
        );
    }
    const out = [];
    for (const kind of HORIZON_LIFE_KINDS) {
        let drawn = 0;
        for (let i = 0; i < 40; i++) {
            // Forced events may run longer than the scheduled range.
            const event = { kind, startMs: 0, endMs: 60000 + i * 2997, seed: i / 40 };
            for (let t = 0; t < event.endMs; t += 50) {
                horizonLifeStamps(event, t, { windX: i % 2 ? -0.5 : 0.5 }, out);
                drawn += out.length;
                for (const s of out) {
                    assert.ok(Number.isInteger(s.x) && Number.isInteger(s.y) && Number.isInteger(s.w) && Number.isInteger(s.h));
                    assert.ok(['back', 'mid', 'light', 'crest'].includes(s.tone));
                    if (FAR_SEA_KINDS.includes(kind)) {
                        // Clear of the map (and its sea lanes) by at least 2.5 tiles,
                        // within the open sea surrounding the island.
                        for (const [x, y] of [[s.x, s.y], [s.x + s.w, s.y], [s.x, s.y + s.h], [s.x + s.w, s.y + s.h]]) {
                            assert.ok(tilesOffShore(x, y) >= 3, `${kind} stamp at ${x},${y} is near the island`);
                            assert.ok(x >= -880 && x <= 1250, `${kind} stamp x ${x} outside the open sea`);
                        }
                        assert.equal(s.alpha, 1, 'opaque');
                    } else {
                        assert.ok(s.y >= top && s.y + s.h <= bottom, `${kind} stamp rows ${s.y}..${s.y + s.h}`);
                    }
                }
            }
            horizonLifeStamps(event, event.endMs, {}, out);
            assert.equal(out.length, 0, 'nothing after the event');
        }
        assert.ok(drawn > 0, `${kind} draws`);
    }
    for (const kind of ['gull-fishing-run', 'lone-cloud', 'heron-relocation', 'tall-ship', 'horizon-sail']) {
        assert.equal(horizonLifeStamps({ kind, startMs: 0, endMs: 60000, seed: 0.3 }, 1000, {}, out).length, 0, kind);
    }

    // The draw clips only the shower, to the band; the whale fills the far sea.
    const calls = [];
    let clipped = 0;
    const ctx = {
        save() {}, restore() { clipped = Math.max(0, clipped - 1); }, beginPath() {}, clip() { clipped++; },
        rect(x, y, w, h) { calls.push(['clip', y, h]); },
        fillRect(x, y, w, h) { calls.push(['fill', y, h, x, clipped]); },
        set fillStyle(v) {}, set globalAlpha(v) {},
    };
    const renderer = {
        motionScale: 1,
        overlayCtx: null,
        _lastAtmosphere: { effectiveDate: new Date(9200), weather: FAIR },
        ambientEvents: { frequent: { kind: 'distant-shower', startMs: 0, endMs: 120000, seed: 0.4 }, rare: { kind: 'whale-spout', startMs: 0, endMs: 60000, seed: 0.2 } },
    };
    drawHorizonLife(ctx, renderer);
    const fills = calls.filter(call => call[0] === 'fill');
    const banded = fills.filter(call => call[4] > 0);
    const far = fills.filter(call => call[4] === 0);
    assert.ok(banded.length > 0 && far.length > 0, 'both the shower and the whale draw');
    assert.deepEqual(calls.find(call => call[0] === 'clip'), ['clip', top, bottom - top]);
    for (const [, y, h] of banded) assert.ok(y >= top && y + h <= bottom);
    for (const [, y, , x] of far) assert.ok(tilesOffShore(x, y) >= 3);
    calls.length = 0;
    drawHorizonLife(ctx, { ...renderer, motionScale: 0 });
    assert.equal(calls.length, 0, 'reduced motion draws nothing');
});

// --- Far-sea station sweeps -------------------------------------------------
// The stamp envelope around an event's far-sea point (world px, inclusive of
// each stamp's far edge): the whale and its plume, the three-dolphin pod
// (±16 px) and the gull V (up to two ranks either side, flying 8-17 rows up).
const FAR_SEA_ENVELOPE = Object.freeze({ x0: -24, x1: 25, y0: -18, y1: 3 });
// The Runic Tide-Terrace's conservative world-space oval (all opaque apron
// texels lie inside it).
const TIDE_TERRACE_OVAL = Object.freeze({ x: 784, y: 252, rx: 162, ry: 99 });
// The open-sea corridors departing hulls take past the roadsteads (tile
// coords): east via `roadstead.east-far`, north-east past the sea stacks,
// south-east past the beacon rock and the lagoon's north-east run.
const OPEN_SEA_CORRIDORS = Object.freeze({
    east: [[39.0, 14.5], [46.0, 15.0], [52.0, 9.0], [58.0, 3.0]],
    ne: [[39.6, 8.4], [44.5, 2.0], [47.25, -4.0], [50.0, -10.0]],
    se: [[37.8, 24.0], [46.0, 24.5], [51.0, 20.25], [56.0, 16.0]],
    'lagoon-ne': [[25.2, 3.2], [29.5, 3.0], [30.5, -6.5], [38.75, -8.75], [44.0, -12.0]],
});
const FAR_SEA_PROP_GAP_PX = 32;
const FAR_SEA_LANE_GAP_PX = 64;
// The 1920×1080 AUTO frame in world px, and the typical sweep (a seeded
// start within ±30 px plus a minute of travel) that must stay inside it.
const FRAME_1080P = Object.freeze({ x0: -840, x1: 840, y0: 83, y1: 1115 });
const FAR_SEA_TYPICAL_SWEEP_PX = 60;
const FAR_SEA_IN_FRAME_STATIONS = 4;
const FAR_SEA_STATION_SPACING_PX = 150;
const FAR_SEA_COAST_AXIS = Object.freeze({
    ne: [2 / Math.sqrt(5), 1 / Math.sqrt(5)],
    sw: [2 / Math.sqrt(5), 1 / Math.sqrt(5)],
    nw: [-2 / Math.sqrt(5), 1 / Math.sqrt(5)],
    se: [-2 / Math.sqrt(5), 1 / Math.sqrt(5)],
});
const tileWorld = (tileX, tileY) => ({ x: (tileX - tileY) * 32, y: (tileX + tileY) * 16 });

// The offshore props' drawn sprite rects (manifest width, height and anchor,
// placed as OffshoreScenery places them).
function offshorePropRects() {
    const manifest = readFileSync(new URL('../../claudeville/assets/sprites/manifest.yaml', import.meta.url), 'utf8');
    return OFFSHORE_SCENERY.map(prop => {
        const block = manifest.split(`\n  - id: ${prop.id}\n`)[1]?.split('\n  - id: ')[0] || '';
        const width = Number(block.match(/\n {4}width: (\d+)/)?.[1]);
        const height = Number(block.match(/\n {4}height: (\d+)/)?.[1]);
        const anchor = block.match(/\n {4}anchor: \[(\d+), (\d+)\]/);
        assert.ok(width > 0 && height > 0 && anchor, `${prop.id} manifest dims`);
        const world = tileWorld(prop.tileX, prop.tileY);
        const x0 = Math.round(world.x) - Number(anchor[1]);
        const y0 = Math.round(world.y) - Number(anchor[2]);
        return { key: prop.key || prop.id, x0, y0, x1: x0 + width, y1: y0 + height };
    });
}

// Every lane leg a hull could sail: each open-sea corridor leg, plus every
// pair of Harbor lane nodes / inbound entries within the lane graph's
// longest leg (a superset of the graph's edges).
function harborLaneSegments() {
    const segments = [];
    for (const [id, points] of Object.entries(OPEN_SEA_CORRIDORS)) {
        for (let i = 1; i < points.length; i++) segments.push({ id: `corridor.${id}`, a: tileWorld(...points[i - 1]), b: tileWorld(...points[i]) });
    }
    const nodes = [
        ...HARBOR_LANE_NODES,
        ...HARBOR_INBOUND_ENTRIES.map((entry, i) => ({ id: `inbound.${i}`, ...entry })),
    ];
    for (let i = 0; i < nodes.length; i++) {
        segments.push({ id: nodes[i].id, a: tileWorld(nodes[i].tileX, nodes[i].tileY), b: tileWorld(nodes[i].tileX, nodes[i].tileY) });
        for (let j = i + 1; j < nodes.length; j++) {
            if (Math.hypot(nodes[i].tileX - nodes[j].tileX, nodes[i].tileY - nodes[j].tileY) > 11) continue;
            segments.push({ id: `${nodes[i].id}~${nodes[j].id}`, a: tileWorld(nodes[i].tileX, nodes[i].tileY), b: tileWorld(nodes[j].tileX, nodes[j].tileY) });
        }
    }
    return segments;
}

// Every smoothed polyline the production route composer sails: departures
// from every mooring to every horizon exit, arrivals from every inbound
// entry, and transfers between the lagoon and coast moorings.
function productionRouteSegments() {
    const field = harborWaterField();
    const moorings = [
        ...COAST_ANCHORAGE_SLOTS.map(slot => ({ name: slot.name, tileX: slot.tileX + (slot.leadDx || 0), tileY: slot.tileY + (slot.leadDy || 0) })),
        ...COMMIT_LAGOON_SQUAD_ANCHORAGES,
        ...HARBOR_SQUAD_ANCHORAGES,
        ...BERTHS.map((berth, i) => ({ ...berth, name: `berth ${i}` })),
    ].map(mooring => ({ name: mooring.name, ...field.nearestClear(mooring, 0.6) }));
    const routes = [];
    for (const mooring of moorings) {
        for (let i = 0; i < HARBOR_SEA_EXITS.length; i++) {
            routes.push({ id: `depart ${mooring.name}→${HARBOR_SEA_EXITS[i]}`, path: composeWaterPath(mooring, harborSeaExit(i)) });
        }
        for (let i = 0; i < HARBOR_INBOUND_ENTRIES.length; i++) {
            routes.push({ id: `inbound ${i}→${mooring.name}`, path: composeWaterPath(harborInboundEntry(i), mooring) });
        }
        for (const other of moorings) {
            if (other !== mooring) routes.push({ id: `transfer ${mooring.name}→${other.name}`, path: composeWaterPath(mooring, other) });
        }
    }
    const segments = [];
    for (const { id, path } of routes) {
        assert.ok(path.length >= 2, `${id} composes a path`);
        for (let i = 1; i < path.length; i++) {
            segments.push({ id, a: tileWorld(path[i - 1].tileX, path[i - 1].tileY), b: tileWorld(path[i].tileX, path[i].tileY) });
        }
    }
    return segments;
}

const pointRectDistance = (x, y, r) => Math.hypot(Math.max(r.x0 - x, 0, x - r.x1), Math.max(r.y0 - y, 0, y - r.y1));
function pointSegmentDistance(x, y, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = dx * dx + dy * dy;
    const t = len > 0 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / len)) : 0;
    return Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy));
}
// Liang-Barsky: does segment a-b cross the rect?
function segmentHitsRect(a, b, r) {
    let t0 = 0;
    let t1 = 1;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    for (const [p, q] of [[-dx, a.x - r.x0], [dx, r.x1 - a.x], [-dy, a.y - r.y0], [dy, r.y1 - a.y]]) {
        if (p === 0) {
            if (q < 0) return false;
        } else {
            const t = q / p;
            if (p < 0) t0 = Math.max(t0, t);
            else t1 = Math.min(t1, t);
            if (t0 > t1) return false;
        }
    }
    return true;
}
function segmentRectDistance(a, b, r) {
    if (segmentHitsRect(a, b, r)) return 0;
    return Math.min(
        pointRectDistance(a.x, a.y, r),
        pointRectDistance(b.x, b.y, r),
        ...[[r.x0, r.y0], [r.x1, r.y0], [r.x0, r.y1], [r.x1, r.y1]].map(([x, y]) => pointSegmentDistance(x, y, a, b)),
    );
}
const rectGap = (a, b) => Math.hypot(Math.max(a.x0 - b.x1, 0, b.x0 - a.x1), Math.max(a.y0 - b.y1, 0, b.y0 - a.y1));
// Normalised distance of the rect's nearest point from the oval's centre
// (> 1: outside the oval).
function ovalReach(r, oval) {
    const x = Math.max(r.x0, Math.min(oval.x, r.x1));
    const y = Math.max(r.y0, Math.min(oval.y, r.y1));
    return Math.hypot((x - oval.x) / oval.rx, (y - oval.y) / oval.ry);
}

// The envelope rect at each 1 px step of a station's sweep: its full
// ±travel by default, or only |d| <= `reach`.
function stationSweep(station, reach = farSeaTravelPx(station)) {
    const origin = tileWorld(station.tileX, station.tileY);
    const axis = FAR_SEA_COAST_AXIS[station.coast];
    const travel = Math.min(reach, farSeaTravelPx(station));
    const rects = [];
    for (let d = -travel; d <= travel; d++) {
        const x = Math.round(origin.x + axis[0] * d);
        const y = Math.round(origin.y + axis[1] * d);
        rects.push({ d, x0: x + FAR_SEA_ENVELOPE.x0, x1: x + FAR_SEA_ENVELOPE.x1, y0: y + FAR_SEA_ENVELOPE.y0, y1: y + FAR_SEA_ENVELOPE.y1 });
    }
    return rects;
}

test('every far-sea station sweep clears the Tide-Terrace, the offshore props, the shores and every Harbor lane', () => {
    const props = offshorePropRects();
    assert.equal(props.length, OFFSHORE_SCENERY.length);
    for (const key of ['prop.seaStack.a', 'prop.seaStack.b', 'prop.seaStack.c', 'west.seaStack.a', 'west.seaStack.c',
        'prop.reefWreck', 'prop.beaconRock', 'prop.farShore.a', 'prop.farShore.b', 'west.farShore.a', 'west.farShore.b']) {
        assert.ok(props.some(prop => prop.key === key), `${key} is checked`);
    }
    const lanes = harborLaneSegments();
    for (const station of FAR_SEA_STATIONS) {
        const label = `station ${station.tileX},${station.tileY} (${station.coast})`;
        assert.ok(FAR_SEA_COAST_AXIS[station.coast], `${label} runs along a known coast`);
        assert.ok(farSeaTravelPx(station) >= FAR_SEA_TYPICAL_SWEEP_PX && farSeaTravelPx(station) <= FAR_SEA_TRAVEL_PX, `${label} travel cap`);
        for (const rect of stationSweep(station)) {
            const at = `${label} at ${rect.d} px`;
            assert.ok(ovalReach(rect, TIDE_TERRACE_OVAL) > 1, `${at} reaches the Tide-Terrace`);
            for (const prop of props) assert.ok(rectGap(rect, prop) >= FAR_SEA_PROP_GAP_PX, `${at} is within ${FAR_SEA_PROP_GAP_PX} px of ${prop.key}`);
            for (const lane of lanes) assert.ok(segmentRectDistance(lane.a, lane.b, rect) >= FAR_SEA_LANE_GAP_PX, `${at} is within ${FAR_SEA_LANE_GAP_PX} px of ${lane.id}`);
            for (const [x, y] of [[rect.x0, rect.y0], [rect.x1, rect.y0], [rect.x0, rect.y1], [rect.x1, rect.y1]]) {
                assert.ok(tilesOffShore(x, y) >= 3, `${at} comes within 3 tiles of the island`);
            }
        }
    }
    // No two stations share a spot.
    const spots = new Set(FAR_SEA_STATIONS.map(station => `${station.tileX},${station.tileY}`));
    assert.equal(spots.size, FAR_SEA_STATIONS.length);
});

test('every far-sea station sweep clears the production route composer\'s smoothed polylines', () => {
    const segments = productionRouteSegments();
    assert.ok(segments.length > 1000, `${segments.length} route legs composed`);
    for (const station of FAR_SEA_STATIONS) {
        const label = `station ${station.tileX},${station.tileY} (${station.coast})`;
        const sweep = stationSweep(station);
        const box = {
            x0: Math.min(...sweep.map(r => r.x0)), x1: Math.max(...sweep.map(r => r.x1)),
            y0: Math.min(...sweep.map(r => r.y0)), y1: Math.max(...sweep.map(r => r.y1)),
        };
        // Only legs near the whole sweep's box can come within the gap.
        const near = segments.filter(leg => segmentRectDistance(leg.a, leg.b, box) < FAR_SEA_LANE_GAP_PX);
        for (const rect of sweep) {
            for (const leg of near) {
                assert.ok(segmentRectDistance(leg.a, leg.b, rect) >= FAR_SEA_LANE_GAP_PX, `${label} at ${rect.d} px is within ${FAR_SEA_LANE_GAP_PX} px of ${leg.id}`);
            }
        }
    }
});

test('four far-sea stations keep their typical sweep inside the 1920x1080 frame, all spaced apart', () => {
    assert.ok(FAR_SEA_STATIONS.length > FAR_SEA_IN_FRAME_STATIONS);
    for (const station of FAR_SEA_STATIONS.slice(0, FAR_SEA_IN_FRAME_STATIONS)) {
        const label = `station ${station.tileX},${station.tileY} (${station.coast})`;
        const sweep = stationSweep(station, FAR_SEA_TYPICAL_SWEEP_PX);
        assert.equal(sweep.length, 2 * FAR_SEA_TYPICAL_SWEEP_PX + 1, `${label} sweeps the whole typical |d| <= ${FAR_SEA_TYPICAL_SWEEP_PX}`);
        for (const rect of sweep) {
            assert.ok(
                rect.x0 >= FRAME_1080P.x0 && rect.x1 <= FRAME_1080P.x1 && rect.y0 >= FRAME_1080P.y0 && rect.y1 <= FRAME_1080P.y1,
                `${label} at ${rect.d} px (${rect.x0}..${rect.x1}, ${rect.y0}..${rect.y1}) leaves the 1920x1080 frame`,
            );
        }
    }
    for (let i = 0; i < FAR_SEA_STATIONS.length; i++) {
        for (let j = i + 1; j < FAR_SEA_STATIONS.length; j++) {
            const a = tileWorld(FAR_SEA_STATIONS[i].tileX, FAR_SEA_STATIONS[i].tileY);
            const b = tileWorld(FAR_SEA_STATIONS[j].tileX, FAR_SEA_STATIONS[j].tileY);
            const gap = Math.hypot(a.x - b.x, a.y - b.y);
            assert.ok(gap >= FAR_SEA_STATION_SPACING_PX, `stations ${i} and ${j} are only ${gap.toFixed(1)} px apart`);
        }
    }
});

test('every far-sea stamp lies inside its station sweep envelope', () => {
    const sweeps = FAR_SEA_STATIONS.map(station => ({
        origin: tileWorld(station.tileX, station.tileY),
        axis: FAR_SEA_COAST_AXIS[station.coast],
        travel: farSeaTravelPx(station),
    }));
    // Some travel d within the station's ±travel cap puts the stamp inside
    // the envelope (1 px slack for the rounding of the far-sea point).
    const inside = (s, { origin, axis, travel }) => {
        let lo = -travel;
        let hi = travel;
        for (const [k, from, to, env0, env1] of [[0, s.x, s.x + s.w, FAR_SEA_ENVELOPE.x0, FAR_SEA_ENVELOPE.x1], [1, s.y, s.y + s.h, FAR_SEA_ENVELOPE.y0, FAR_SEA_ENVELOPE.y1]]) {
            const base = k === 0 ? origin.x : origin.y;
            const a = axis[k];
            // base + a*d + env0 - 1 <= from and to <= base + a*d + env1 + 1
            const bounds = [(from - base - env0 + 1) / a, (to - base - env1 - 1) / a];
            const [min, max] = a > 0 ? [bounds[1], bounds[0]] : [bounds[0], bounds[1]];
            lo = Math.max(lo, min);
            hi = Math.min(hi, max);
        }
        return lo <= hi;
    };
    const out = [];
    let checked = 0;
    for (const kind of FAR_SEA_KINDS) {
        for (let i = 0; i < 40; i++) {
            const event = { kind, startMs: 0, endMs: 60000 + i * 2997, seed: i / 40 };
            for (let t = 0; t < event.endMs; t += 250) {
                horizonLifeStamps(event, t, {}, out);
                for (const s of out) {
                    checked++;
                    assert.ok(sweeps.some(sweep => inside(s, sweep)), `${kind} seed ${i} stamp ${s.x},${s.y} ${s.w}x${s.h} lies outside every station sweep`);
                }
            }
        }
    }
    assert.ok(checked > 0);
});

// A pixel canvas just large enough for the accent cut (alpha only matters).
function pixelCanvas(width, height, alpha = null) {
    const canvas = { width, height, data: new Uint8ClampedArray(width * height * 4) };
    if (alpha) for (let k = 0; k < width * height; k++) canvas.data[k * 4 + 3] = alpha(k % width, Math.floor(k / width));
    canvas.getContext = () => ({
        drawImage: source => { canvas.data = new Uint8ClampedArray(source.data); },
        getImageData: () => ({ data: new Uint8ClampedArray(canvas.data) }),
        putImageData: image => { canvas.data = new Uint8ClampedArray(image.data); },
    });
    return canvas;
}

test('EN-7: reflected window light breaks with its mirror, texel by texel on the mirror\'s Bayer rank', () => {
    const original = globalThis.document;
    globalThis.document = { createElement: () => pixelCanvas(0, 0) };
    try {
        const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
        // A Pharos-like lamp patch at an odd world origin, a few holes in it.
        const x = 1301;
        const y = 418;
        const lit = (i, j) => ((i * 7 + j * 3) % 11 === 0 ? 0 : 255);
        const layer = { key: 'mirror-accent:pharos:-2', x, y, w: 13, h: 9, group: -2, type: 'pharos',
            canvas: pixelCanvas(13, 9, lit), emissive: pixelCanvas(13, 9, (i, j) => (lit(i, j) ? 128 : 0)) };
        // The room / beacon gate no longer goes dark in rain: the cut does.
        const buildingRenderer = { lighthouseColumnSource: () => true };
        assert.equal(mirrorAccentGate({ buildingRenderer }, layer, { weather: { type: 'rain', precipitation: 0.33 } }), 1);
        assert.equal(mirrorAccentRainCut(layer, 0), layer);
        let previous = Infinity;
        for (let p = 0.30; p <= 0.701; p += 0.01) {
            const drop = mirrorRainDrop(p);
            const cut = mirrorAccentRainCut(layer, drop);
            if (drop >= 1) {
                assert.equal(cut, null, p.toFixed(2));
                continue;
            }
            const source = cut ? cut.canvas.data : null;
            let kept = 0;
            for (let j = 0; j < layer.h; j++) {
                for (let i = 0; i < layer.w; i++) {
                    const rank = BAYER4[(((y + j) & 3) << 2) | ((x + i) & 3)] / 16;
                    const want = lit(i, j) > 0 && rank >= drop;
                    const got = source ? source[(j * layer.w + i) * 4 + 3] > 0 : false;
                    assert.equal(got, want, `${p.toFixed(2)} ${i},${j}`);
                    if (cut) assert.equal(cut.emissive.data[(j * layer.w + i) * 4 + 3] > 0, want);
                    kept += want;
                }
            }
            // At 0.33 the mirror has lost one course of eight: most of the
            // lamp still shines; the survivors only shrink as the rain grows.
            if (Math.abs(p - 0.33) < 1e-6) assert.ok(kept > 0.8 * 13 * 9 * 0.85, String(kept));
            assert.ok(kept <= previous);
            previous = kept;
            if (cut && drop > 0) assert.equal(mirrorAccentRainCut(layer, drop), cut, 'one cut per step');
        }
    } finally {
        globalThis.document = original;
    }
});

test('EN-7: a fading room thins the accents the rain left and goes dark only at its gate\'s 0', () => {
    const original = globalThis.document;
    globalThis.document = { createElement: () => pixelCanvas(0, 0) };
    try {
        const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
        const x = 40;
        const y = 17;
        const layer = { key: 'mirror-accent:forge:1', x, y, w: 4, h: 4, group: 1, type: 'forge',
            canvas: pixelCanvas(4, 4, () => 255), emissive: pixelCanvas(4, 4, () => 128) };
        const drop = mirrorRainDrop(0.55);
        assert.equal(drop, 0.625);
        const ranks = [];
        for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) ranks.push({ i, j, rank: BAYER4[(((y + j) & 3) << 2) | ((x + i) & 3)] });
        const surviving = ranks.filter(t => t.rank >= drop * 16);
        assert.equal(surviving.length, 6);
        let previous = Infinity;
        for (let gate = 1; gate >= -0.001; gate -= 0.05) {
            const cut = mirrorAccentRainCut(layer, drop, gate);
            const drawn = cut ? ranks.filter(t => cut.canvas.data[(t.j * 4 + t.i) * 4 + 3] > 0) : [];
            // Only rain survivors, a share of them in rank order, never more than before.
            assert.ok(drawn.every(t => t.rank >= drop * 16), gate.toFixed(2));
            assert.equal(drawn.length, gate > 0 ? Math.max(1, Math.round(gate * surviving.length)) : 0, gate.toFixed(2));
            assert.ok(drawn.length <= previous);
            previous = drawn.length;
        }
        // A faint gate on two survivors keeps one lit until the source is off.
        const faint = mirrorAccentRainCut(layer, mirrorRainDrop(0.65), 0.2);
        assert.equal(mirrorRainDrop(0.65), 0.875);
        assert.ok(faint, 'a 20 % gate at 0.65 still draws');
        assert.equal(ranks.filter(t => faint.canvas.data[(t.j * 4 + t.i) * 4 + 3] > 0).length, 1);
        assert.equal(mirrorAccentRainCut(layer, mirrorRainDrop(0.65), 0), null);
        // A half-lit room shows half the survivors; source off shows none.
        assert.equal(mirrorAccentRainCut(layer, drop, 0.5) && 3, 3);
        assert.equal(mirrorAccentRainCut(layer, drop, 0), null);
        // Dry: the gate alone keeps its lowest ranks, as before EN-7.
        const dry = mirrorAccentRainCut(layer, 0, 0.5);
        assert.equal(ranks.filter(t => dry.canvas.data[(t.j * 4 + t.i) * 4 + 3] > 0).every(t => t.rank < 8), true);
    } finally {
        globalThis.document = original;
    }
});

test('EN-7: both GPU shaders break the mirrors on one unscaled value, with the mirror stops bound at every level', async () => {
    const { FRAME_UNIFORM_LAYOUT } = await import('../../claudeville/src/presentation/character-mode/gpu/wgsl/common.js');
    const fs = await import('node:fs');
    const glsl = fs.readFileSync(new URL('../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js', import.meta.url), 'utf8');
    const wgsl = fs.readFileSync(new URL('../../claudeville/src/presentation/character-mode/gpu/wgsl/water.js', import.meta.url), 'utf8');
    const webgpu = fs.readFileSync(new URL('../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js', import.meta.url), 'utf8');
    assert.ok(FRAME_UNIFORM_LAYOUT.fields.some(field => field.name === 'mirrorBreak'));
    assert.ok(FRAME_UNIFORM_LAYOUT.fields.some(field => field.name === 'mirrorRect'));
    assert.match(glsl, /float drop = u_mirrorBreak;/);
    assert.match(wgsl, /var drop = frame\.mirrorBreak;/);
    for (const [source, rect] of [[glsl, 'u_mirrorRect'], [wgsl, 'frame.mirrorRect']]) {
        const body = source.slice(source.indexOf('mirrorBaseStop('), source.indexOf('mirrorBaseStop(') + 400);
        assert.ok(body.includes(rect) && !/coastRect/i.test(body.replace(/mirrorRect/g, '')), rect);
    }
    // The shaders no longer derive the break from the ladder-scaled rain.
    assert.doesNotMatch(glsl, /u_weather\.x - [0-9.]+\) \/ /);
    assert.doesNotMatch(wgsl, /frame\.weather\.x - [0-9.]+\) \/ /);
    assert.match(webgpu, /coastField: coast,/);
});
