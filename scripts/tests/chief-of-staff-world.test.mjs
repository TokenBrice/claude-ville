import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { withPixelDocument } from './support/canvas-pixel-fixture.mjs';
import anchors from '../../claudeville/assets/sprites/characters/anchors.json' with { type: 'json' };
import { World } from '../../claudeville/src/domain/entities/World.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import {
    COS_CROWN_GAP, COS_CROWN_ID_PREFIX, COS_WINGS_ID_PREFIX, COS_WINGS_OVERLAY_IDS,
    clearChiefOfStaffRegaliaCache, cosCrownStamp, cosEmissiveGateFloor, cosRegaliaHoverLift,
    cosWingsOrigin, cosWingsOverlayId, cosWingsStamp, normalizeChiefOfStaffScope,
} from '../../claudeville/src/presentation/character-mode/ChiefOfStaffRegalia.js';
import {
    COS_DAIS_PAD, contactShadowWidth, cosDaisStamp, groundMarkDepth, groundRingPlan,
    releaseGroundMarkCaches, resolveGroundMarks, selectedRingStamp,
} from '../../claudeville/src/presentation/character-mode/AgentGroundMarks.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { clearLayerCaches, nightBodyCell } from '../../claudeville/src/presentation/character-mode/AgentLayerRecords.js';
import { canvasBodyNight } from '../../claudeville/src/presentation/character-mode/CanvasGrade.js';
import { evaluateGrade } from '../../claudeville/src/presentation/character-mode/GradeEvaluator.js';
import { clearNeonPrismStampCache } from '../../claudeville/src/presentation/character-mode/NeonEffortPrism.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { DIRECTIONS } from '../../claudeville/src/presentation/character-mode/SpriteSheet.js';
import { worldLightSources } from '../../claudeville/src/presentation/character-mode/WorldLightSources.js';
import { SOURCE_ENERGY_BUCKETS } from '../../claudeville/src/presentation/character-mode/AtmosphereState.js';
import { materialClassId } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import AgentSimulator from '../../claudeville/src/presentation/character-mode/__simfixture__/AgentSimulator.js';
import { getWorldScenario, listWorldScenarios } from '../../claudeville/src/presentation/character-mode/__simfixture__/WorldScenarios.js';
import { getModelVisualIdentity } from '../../claudeville/src/presentation/shared/ModelVisualIdentity.js';

const NEON = 'agent.gemini.neon';
const SCOPES = ['project', 'global'];
const pixels = canvas => canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
const rgb = (data, i) => data[i] << 16 | data[i + 1] << 8 | data[i + 2];

function rasterTest(name, run) {
    test(name, t => {
        t.after(() => {
            clearChiefOfStaffRegaliaCache();
            clearNeonPrismStampCache();
            clearLayerCaches();
            releaseGroundMarkCaches();
        });
        withPixelDocument(doc => run(doc, t), { exactFill: true });
    });
}

test('scope normalization rejects unknown roles and resolves only the two authored overlays', () => {
    assert.ok(Object.isFrozen(COS_WINGS_OVERLAY_IDS));
    assert.equal(COS_WINGS_ID_PREFIX, 'cos-wings:');
    assert.equal(COS_CROWN_ID_PREFIX, 'cos-crown:');
    assert.equal(COS_CROWN_GAP, 2);
    for (const value of [undefined, null, '', 'team', 'constructor', {}, ['project']]) {
        assert.equal(normalizeChiefOfStaffScope(value), null);
        assert.equal(cosWingsOverlayId(value), null);
        assert.equal(cosWingsStamp(value), null);
        assert.equal(cosCrownStamp(value), null);
        assert.equal(cosDaisStamp(value, 28), null);
        assert.equal(cosEmissiveGateFloor(value), 0);
    }
    for (const tier of SCOPES) {
        const raw = ` ${tier.toUpperCase()}  `;
        assert.equal(normalizeChiefOfStaffScope(raw), tier);
        assert.equal(cosWingsOverlayId(raw), `overlay.cos.neon.wings.${tier}`);
        assert.equal(cosEmissiveGateFloor(raw), tier === 'global' ? 1 : 0.86);
    }
});

function checkArt(canvas, maxAlpha, wings) {
    const { width, height } = canvas;
    const art = pixels(canvas);
    const glow = pixels(canvas.__cvEmissive);
    let ink = 0;
    let luminous = 0;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = 4 * (y * width + x);
            const j = 4 * (y * width + width - 1 - x);
            assert.equal(rgb(art, i), rgb(art, j));
            assert.equal(art[i + 3], art[j + 3]);
            assert.ok(art[i + 3] === 0 || art[i + 3] === 255);
            if (wings && Math.abs(x + 0.5 - width / 2) < 3) assert.equal(art[i + 3], 0, 'hollow spine');
            if (rgb(art, i) === 0x060402) ink++;
            if (glow[i + 3]) {
                luminous++;
                assert.equal(art[i + 3], 255);
                assert.equal(rgb(glow, i), rgb(art, i));
                assert.notEqual(rgb(art, i), 0x060402);
                assert.ok(glow[i + 3] >= 51 && glow[i + 3] <= Math.round(255 * maxAlpha));
            }
        }
    }
    assert.ok(ink > 0 && luminous > 0);
}

rasterTest('fallback wings and sovereign crest are symmetric, keyed, cached and emit only on facets', () => {
    for (const scope of SCOPES) {
        const wings = cosWingsStamp(scope);
        assert.deepEqual([wings.width, wings.height], scope === 'project' ? [60, 44] : [68, 50]);
        assert.equal(wings.fromAsset, false);
        assert.equal(wings.source.__cvEmissive, wings.emissive);
        assert.equal(wings.materialName, 'glass-rune');
        assert.equal(cosWingsStamp(scope).source, wings.source);
        checkArt(wings.source, scope === 'project' ? 0.44 : 0.52, true);
    }
    assert.equal(cosCrownStamp('project'), null);
    const crest = cosCrownStamp('global');
    assert.deepEqual([crest.width, crest.height], [17, 11]);
    checkArt(crest, 0.52, false);
    assert.equal(cosCrownStamp('GLOBAL'), crest);
    clearChiefOfStaffRegaliaCache();
    assert.notEqual(cosCrownStamp('global'), crest);
});

rasterTest('decoded wing assets supersede cached fallbacks and pick up either emissive sidecar API', doc => {
    const source = doc.makeSprite(60, 44, () => {});
    const emissive = doc.makeSprite(60, 44, () => {});
    const id = cosWingsOverlayId('project');
    const assets = { assetVersion: 8, get: () => ({ width: 0 }) };
    const fallback = cosWingsStamp('project', assets);
    assert.equal(fallback.fromAsset, false);
    assets.get = key => key === id && source;
    const companion = (key, channel) => key === id && channel === 'emissive' && emissive;
    for (const method of ['getSidecar', 'getMaterialSidecar']) {
        const stamp = cosWingsStamp('project', { ...assets, [method]: companion });
        assert.equal(stamp.source, source);
        assert.equal(stamp.emissive, emissive);
        assert.equal(stamp.fromAsset, true);
        assert.equal(stamp.materialName, 'glass-rune');
        assert.notEqual(stamp.key, fallback.key);
        assert.match(stamp.key, /asset:8$/);
    }
});

test('wing sockets follow both axes of every Neon head strip and facing at authored and half scale', () => {
    const apex = anchors.models[NEON].headApex;
    assert.equal(DIRECTIONS.length, 8);
    for (const dir of DIRECTIONS) {
        const idle = apex.idle[dir][0];
        for (const [group, facings] of Object.entries(apex)) {
            for (const [frame, anchor] of facings[dir].entries()) {
                const [x, y] = anchor || idle;
                for (const scale of [1, 0.5]) {
                    for (const scope of SCOPES) {
                        const [w, h, shoulder] = scope === 'global' ? [68, 50, 31] : [60, 44, 33];
                        const mark = cosWingsOrigin(10, 20, 92 * scale, NEON, w, h, scope, group, dir, frame);
                        assert.equal(mark.x + w / 2, 10 + 46 * scale + Math.round((x - idle[0]) * scale));
                        assert.equal(mark.baseY + h / 2, 20 + Math.round((shoulder + y - idle[1]) * scale));
                    }
                }
            }
        }
    }
});

test('levitation is seeded, one texel high, periodic and still under reduced motion', () => {
    const cycle = id => Array.from({ length: 52 }, (_, i) => cosRegaliaHoverLift(id, 50 * i));
    const samples = cycle('project-1');
    assert.deepEqual(new Set(samples), new Set([0, -1]));
    assert.notDeepEqual(samples, cycle('global-2'));
    samples.forEach((lift, i) => {
        assert.equal(cosRegaliaHoverLift('project-1', 50 * i + 2600), lift);
        assert.equal(cosRegaliaHoverLift('project-1', 50 * i, false), 0);
        assert.equal(cosRegaliaHoverLift('project-1', 50 * i, -1), 0);
    });
});

test('the dais replaces repo ink and yields to portal, routine, attention, hover and selection', () => {
    const kinds = options => groundRingPlan({ repo: '#126432', cosScope: 'project', ...options }).map(r => r.kind);
    assert.deepEqual(kinds({}), ['cosDais']);
    assert.deepEqual(kinds({ cosScope: 'team' }), ['repo']);
    assert.deepEqual(kinds({ status: AgentStatus.WORKING, routineStatus: false }), ['cosDais']);
    for (const status of [AgentStatus.WORKING, AgentStatus.WAITING]) {
        assert.deepEqual(kinds({ status, hovered: true }), ['cosDais', status, 'hover']);
    }
    for (const status of [AgentStatus.WAITING_ON_USER, AgentStatus.RATE_LIMITED, AgentStatus.ERRORED]) {
        assert.deepEqual(kinds({ status, portalNight: true, selected: true, hovered: true }),
            ['cosDais', 'portal', 'status', 'selected']);
    }
});

rasterTest('each dais includes the inked tips inside selection and label clearance across all shadow widths', () => {
    assert.deepEqual(COS_DAIS_PAD, { project: 4, global: 6 });
    for (const cosScope of SCOPES) {
        for (let contentWidth = 16; contentWidth <= 50; contentWidth++) {
            const shadow = contactShadowWidth(contentWidth);
            const width = shadow + COS_DAIS_PAD[cosScope];
            const stamp = cosDaisStamp(cosScope, width);
            assert.equal(cosDaisStamp(cosScope, width), stamp);
            assert.equal(stamp.width, width + 2);
            assert.equal(stamp.__anchorX, stamp.width / 2);
            assert.equal(stamp.__anchorY, stamp.height >> 1);
            const selected = selectedRingStamp(shadow + 12);
            assert.ok(stamp.width < selected.width && stamp.height < selected.height);
            const art = pixels(stamp);
            const colors = new Set();
            for (let i = 0; i < art.length; i += 4) {
                if (!art[i + 3]) continue;
                assert.equal(art[i + 3], 255);
                colors.add(rgb(art, i));
            }
            for (const color of [0x140e0a, 0x54deff, cosScope === 'global' ? 0xfae174 : 0xd0e8f8]) {
                assert.ok(colors.has(color));
            }
            const options = { x: 100, y: 80, contentWidth, cosScope, status: AgentStatus.IDLE };
            const marks = resolveGroundMarks(options);
            assert.deepEqual(marks.map(mark => mark.kind), ['shadow', 'cosDais']);
            const dais = marks[1];
            assert.equal(dais.stamp, stamp);
            assert.equal(dais.y + stamp.height, options.y + groundMarkDepth(options));
        }
    }
});

function neonSprite(doc, t, scope) {
    const png = PNG.sync.read(readFileSync(new URL(
        '../../claudeville/assets/sprites/characters/agent.gemini.neon/sheet.png', import.meta.url)));
    const sheet = doc.makeSprite(png.width, png.height, data => data.set(png.data));
    const sprite = new AgentSprite({
        id: 'cos-regular', model: 'gemini-4-neon', provider: 'antigravity',
        effort: 'xhigh', status: AgentStatus.IDLE, chiefOfStaffScope: scope,
    }, { deferInitialTarget: true, compositor: { spriteFor: () => sheet } });
    t.after(() => sprite.releaseRenderResources());
    Object.assign(sprite, { x: 80, y: 100, direction: 1, frame: 0, motionScale: 0, _onOpenFloor: true });
    return sprite;
}

rasterTest('both resident backends get full-size wings, body and a single crest in depth order', (doc, t) => {
    const sprite = neonSprite(doc, t, 'project');
    const ctx = doc.makeSprite(160, 160, () => {}).getContext('2d');
    sprite.setGpuWorldEnabled(true);
    let profile = null;
    for (const scope of SCOPES) {
        sprite.agent.chiefOfStaffScope = scope;
        sprite.draw(ctx, 1, 'budget');
        assert.notEqual(sprite._drawProfile, profile);
        profile = sprite._drawProfile;
        assert.equal(sprite._resolveDrawProfile(), profile);
        const [back, body, head] = sprite.getGpuWorldRecords();
        assert.equal(sprite.getGpuWorldRecords().length, 3);
        assert.deepEqual([back.layer, body.layer, head.layer], [1, 2, 3]);
        assert.equal(body.frameGeometry.lod, false);
        assert.equal(body.width, 92);
        assert.equal(back.id, 'cos-wings:cos-regular');
        assert.equal(back.elevation, 0.50);
        assert.equal(back.writesDepth, false);
        assert.equal(head.id, scope === 'global' ? 'cos-crown:cos-regular' : 'neon-prism:cos-regular');
        assert.equal(head.elevation, 0.56);
        assert.equal(head.writesDepth, undefined);
        for (const mark of [back, head]) {
            assert.equal(mark.material, materialClassId('glass-rune'));
            assert.equal(mark.emissiveSource, mark.source.__cvEmissive);
            assert.equal(mark.alpha, body.alpha);
            assert.equal(mark.sourceKind, 'individual');
        }
        assert.equal(!!sprite._neonPrismMark, scope === 'project');
        assert.equal(!!sprite._cosCrownMark, scope === 'global');
        const [ax, ay] = anchors.models[NEON].headApex.idle.se[0];
        assert.equal(head.x + (head.width >> 1), body.x + ax);
        assert.equal(head.y + head.height + 2, body.y + ay);
        assert.equal(body.contentTopY, Math.min(back.y, head.y));
        assert.equal(sprite._headTopY(), body.contentTopY);
        const ground = sprite.getGpuGroundRecords();
        assert.equal(ground[1].source, cosDaisStamp(scope, contactShadowWidth(sprite._stableContentWidth()) + COS_DAIS_PAD[scope]));
        assert.ok(sprite.identityLabelTopPx(2) >= (ground[1].y + ground[1].height - sprite.y) * 2 + 2);
    }
    sprite.agent.chiefOfStaffScope = null;
    sprite.draw(ctx, 2);
    assert.equal(sprite._cosWingsMark, null);
    assert.equal(sprite._cosCrownMark, null);
    assert.ok(sprite._neonPrismMark);
    assert.deepEqual(sprite._groundMarks.map(m => m.kind), ['shadow']);
});

rasterTest('Canvas blits the same ground, back, body and head stamps with day and night compensation', (doc, t) => {
    const sprite = neonSprite(doc, t, 'global');
    const ctx = doc.makeSprite(160, 160, () => {}).getContext('2d');
    const calls = [];
    const blit = ctx.drawImage.bind(ctx);
    ctx.drawImage = (source, ...args) => { calls.push({ source, args }); blit(source, ...args); };
    const night = canvasBodyNight(evaluateGrade({ minuteOfDay: 1320, weather: { type: 'clear' } }), 1);
    for (const scope of SCOPES) {
        sprite.agent.chiefOfStaffScope = scope;
        for (const grade of [null, night]) {
            calls.length = 0;
            sprite.canvasBodyNight = grade;
            sprite.draw(ctx, 2, 'budget');
            const back = sprite._cosWingsMark;
            const head = sprite._cosCrownMark || sprite._neonPrismMark;
            assert.equal(sprite._lowZoomImpostor, false);
            assert.equal(calls.length, 5);
            assert.equal(calls[1].source, sprite._groundMarks[1].stamp);
            const paint = source => grade ? nightBodyCell(source, grade) : source;
            assert.equal(calls[2].source, paint(back.source));
            assert.deepEqual(calls[2].args, [back.x, back.y]);
            assert.equal(calls[3].source, grade ? nightBodyCell(sprite.spriteCanvas, grade, sprite.currentPoseCell()) : sprite.spriteCanvas);
            assert.equal(calls[4].source, paint(head.stamp));
            assert.deepEqual(calls[4].args, [head.x, head.y]);
            assert.equal(sprite._headTopY(), Math.min(back.baseY, head.baseY));
        }
    }
});

rasterTest('overview keeps a two-pixel role pip without reusing a full-body stamp', (doc, t) => {
    const sprite = neonSprite(doc, t, 'project');
    const ctx = doc.makeSprite(160, 160, () => {}).getContext('2d');
    const fills = [];
    const fill = ctx.fillRect.bind(ctx);
    ctx.fillRect = (...args) => { fills.push([ctx.fillStyle, ...args]); fill(...args); };
    for (const scope of SCOPES) {
        sprite.agent.chiefOfStaffScope = scope;
        sprite.draw(ctx, 2);
        assert.ok(sprite._cosWingsMark);
        fills.length = 0;
        sprite.draw(ctx, 0.5);
        assert.equal(sprite._lowZoomImpostor, true);
        assert.equal(sprite._cosWingsMark, null);
        assert.equal(sprite._cosCrownMark, null);
        assert.deepEqual(fills.at(-1), [scope === 'project' ? '#54deff' : '#fae174', -1, -22, 2, 1]);
    }
});

rasterTest('reduced-motion crest clears an equipped hat and the wings replace provider and Claude halos', (doc, t) => {
    const sprite = neonSprite(doc, t, 'global');
    const bounds = { minY: 16 };
    const hat = { key: 'cap', source: { width: 14, height: 8 }, x: 39, y: 6, opaqueTop: 8 };
    sprite._layerFrame = { hat };
    sprite._gpuFrameRecord = { id: 'agent:cos-regular', alpha: 1, frameGeometry: { dx: 10, dy: 20 } };
    sprite._layoutCosRegaliaMarks(10, 20, 92, NEON, bounds, hat, 'idle', 1, 0);
    const heads = sprite.getGpuWorldRecords().filter(record => record.layer === 3);
    assert.deepEqual(heads.map(r => r.id), ['agent:cos-regular-head', 'cos-crown:cos-regular']);
    assert.equal(heads[1].y + heads[1].height + COS_CROWN_GAP, 20 + hat.opaqueTop);
    for (const scope of SCOPES) {
        sprite.agent.chiefOfStaffScope = scope;
        for (const [model, provider] of [['claude-sonnet-4-6', 'claude'], ['gemini-4-carbon', 'antigravity']]) {
            const identity = getModelVisualIdentity(model, 'xhigh', provider);
            sprite._layoutClaudeHaloMark(identity, identity.spriteId, 0, 0, bounds, 92, 'idle', 1, 0);
            sprite._layoutProviderRegaliaMark(identity, identity.spriteId, 0, 0, bounds, 92, 'idle', 1, 0);
            sprite._layoutCosRegaliaMarks(0, 0, 92, identity.spriteId, bounds, null, 'idle', 1, 0);
            assert.equal(sprite._claudeHaloMark, null);
            assert.equal(sprite._providerRegaliaMark, null);
            assert.ok(sprite._cosWingsMark);
        }
    }
});

rasterTest('low-effort Neon gains the scope floor and drops all regalia on departure or pending arrival', (doc, t) => {
    const sprite = neonSprite(doc, t, null);
    const ctx = doc.makeSprite(160, 160, () => {}).getContext('2d');
    sprite.setGpuWorldEnabled(true);
    sprite.agent.effort = 'low';
    for (const [scope, gate] of [[null, 0.42], ['project', 0.86], ['global', 1]]) {
        sprite.agent.chiefOfStaffScope = scope;
        sprite.draw(ctx, 2);
        assert.equal(sprite._gpuFrameRecord.emissiveGate, gate);
        assert.equal(sprite._neonPrismMark, null);
        assert.equal(!!sprite._cosCrownMark, scope === 'global');
        if (scope) assert.equal(sprite._gpuFrameRecord.contentTopY, Math.min(sprite._cosWingsMark.baseY,
            sprite._cosCrownMark?.baseY ?? Infinity));
    }
    sprite.setArrivalState('pending');
    sprite.draw(ctx, 2);
    assert.equal(sprite._cosWingsMark, null);
    assert.equal(sprite._cosCrownMark, null);
    assert.deepEqual(sprite.getGpuWorldRecords(), []);
    assert.deepEqual(sprite.getGpuGroundRecords(), []);
    sprite.setArrivalState('visible');
    sprite.agent.isDeparted = true;
    sprite.draw(ctx, 2);
    assert.equal(sprite._gpuFrameRecord.emissiveGate, 0);
    assert.equal(sprite._cosWingsMark, null);
    assert.equal(sprite._cosCrownMark, null);
    assert.deepEqual(sprite._groundMarks.map(m => m.kind), ['shadow']);
});

test('V5 command light pools are steady, capped and limited to active chiefs at dusk and night', () => {
    const sprite = (id, chiefOfStaffScope, extra = {}) => ({
        agent: { id, chiefOfStaffScope }, x: 1, y: 2, _placeX: 3, _placeY: 4, ...extra,
    });
    const agents = [
        sprite('a', 'project'), sprite('b', 'global'), sprite('c', null), sprite('d', 'unknown'),
        sprite('e', 'global', { isArrivalPending: () => true }),
        sprite('f', 'project', { _archiveAnim: {} }),
        { agent: { id: 'g', chiefOfStaffScope: 'global', isDeparted: true }, x: 1, y: 2 },
    ];
    const empty = () => [];
    const renderer = {
        ...worldLightSources,
        agentSprites: new Map(agents.map(s => [s.agent.id, s])),
        _attentionLightSources: empty, _familiarMoteLightSources: empty, _lanternGroundLightSources: empty,
        _villageWallLanternLightSources: empty, _carriedLanternLightSources: empty,
    };
    const pools = ambientLight => renderer._computeFrameLightSources({
        lighting: { ambientLight, sourceEnergy: SOURCE_ENERGY_BUCKETS['deep-night'] },
    }).ambient;
    for (const light of [undefined, 0.551, 1]) assert.deepEqual(pools(light), []);
    renderer.motionTimeMs = 0;
    renderer.motionScale = 0;
    const dusk = pools(0.55);
    renderer.motionTimeMs = 8000;
    renderer.motionScale = 1;
    assert.deepEqual(pools(0), dusk);
    assert.deepEqual(dusk.map(l => [l.ownerId, l.radius, l.intensity]), [['a', 24, 0.22], ['b', 30, 0.30]]);
    for (const light of dusk) {
        assert.deepEqual(light.ground, { x: 3, y: 4 });
        assert.equal(light.height, 0);
        assert.equal(light.fire, false);
        assert.equal(light.role, 'point');
    }
});

test('the simulator places six distinct Neon examples and holds the lineup through gate entry', t => {
    const scenario = getWorldScenario('chief-of-staff');
    assert.ok(listWorldScenarios().some(s => s.id === scenario.id && s.id === 'chief-of-staff'));
    assert.equal(scenario.agents.length, 6);
    const world = new World();
    const simulator = new AgentSimulator({ world, scenario, timelapse: true });
    t.after(() => simulator.stop());
    simulator.start();
    simulator.advanceReplay(0, false);
    assert.equal(simulator.stepFailureCount, 0);
    const cases = new Set();
    let previousX = -Infinity;
    for (const spec of scenario.agents) {
        const agent = world.agents.get(spec.id);
        assert.equal(agent.chiefOfStaffScope, spec.chiefOfStaffScope);
        assert.equal(agent.effort, 'xhigh');
        assert.equal(getModelVisualIdentity(agent.model, agent.effort, agent.provider, agent.id).spriteId, NEON);
        cases.add(`${agent.chiefOfStaffScope}:${agent.status}`);
        const sprite = new AgentSprite(agent, { deferInitialTarget: true });
        t.after(() => sprite.releaseRenderResources());
        sprite.setTilePosition(20, 39);
        sprite.setArrivalState('pending');
        for (let i = 0; i < 3; i++) sprite.update(null, 16);
        assert.deepEqual({ x: sprite.x, y: sprite.y }, tileToWorld(spec.position));
        assert.ok(sprite.x - previousX >= 64);
        previousX = sprite.x;
        assert.equal(sprite.isArrivalPending(), false);
        assert.equal(sprite.moving, false);
        assert.equal(sprite.selected, spec.id === scenario.metadata.selectedAgentId);
        sprite.selected = false;
        sprite.update(null, 16);
        assert.equal(sprite.selected, spec.id === scenario.metadata.selectedAgentId, 'camera setup preserves the review ring');
    }
    assert.deepEqual(cases, new Set([
        'null:idle', 'project:idle', 'project:working', 'global:idle', 'global:working', 'global:waiting_on_user',
    ]));
    const selected = world.agents.get(scenario.metadata.selectedAgentId);
    assert.equal(selected.chiefOfStaffScope, 'global');
    assert.equal(selected.status, AgentStatus.WAITING_ON_USER);
});
