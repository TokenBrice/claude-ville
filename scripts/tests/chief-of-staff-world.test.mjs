import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { withPixelDocument } from './support/canvas-pixel-fixture.mjs';
import anchors from '../../claudeville/assets/sprites/characters/anchors.json' with { type: 'json' };
import { World } from '../../claudeville/src/domain/entities/World.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import {
    COS_UPDRAFT_ID_PREFIX, COS_WINGS_ID_PREFIX, COS_WINGS_OVERLAY_IDS,
    GLOBAL_COS_LEVITATION_BASE_PX, clearChiefOfStaffRegaliaCache, cosEmissiveGateFloor,
    cosGlobalLevitationLift, cosRegaliaHoverLift, cosUpdraftFrame, cosUpdraftStamp, cosWingsOrigin,
    cosWingsOverlayId, cosWingsStamp, normalizeChiefOfStaffScope,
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
import { identityLabelWidth } from '../../claudeville/src/presentation/character-mode/WorldLabelKit.js';
import { DIRECTIONS } from '../../claudeville/src/presentation/character-mode/SpriteSheet.js';
import { worldLightSources } from '../../claudeville/src/presentation/character-mode/WorldLightSources.js';
import { SOURCE_ENERGY_BUCKETS } from '../../claudeville/src/presentation/character-mode/AtmosphereState.js';
import { materialClassId } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import AgentSimulator from '../../claudeville/src/presentation/character-mode/__simfixture__/AgentSimulator.js';
import { characterBodies, getWorldScenario, listWorldScenarios } from '../../claudeville/src/presentation/character-mode/__simfixture__/WorldScenarios.js';
import { getModelVisualIdentity } from '../../claudeville/src/presentation/shared/ModelVisualIdentity.js';

const NEON = 'agent.gemini.neon';
const SOVEREIGN = 'agent.gemini.neon.sovereign';
const SCOPES = ['project', 'global'];
const PROJECTS = [
    { repo: 'pharos-watch', style: 'pharos', width: 60, pool: '#ffb347', colors: [0x1a3456, 0xffb347] },
    { repo: 'hobotnica', style: 'hobotnica', width: 64, pool: '#a078ff', colors: [0xa078ff, 0x54deff] },
    { repo: 'claude-ville', style: 'claudeville', width: 64, pool: '#f2c66d', colors: [0xf2c66d, 0xffb347] },
];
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

test('scope normalization rejects unknown roles and keeps the two default overlays', () => {
    assert.ok(Object.isFrozen(COS_WINGS_OVERLAY_IDS));
    assert.equal(COS_WINGS_ID_PREFIX, 'cos-wings:');
    for (const value of [undefined, null, '', 'team', 'constructor', {}, ['project']]) {
        assert.equal(normalizeChiefOfStaffScope(value), null);
        assert.equal(cosWingsOverlayId(value), null);
        assert.equal(cosWingsStamp(value), null);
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

function checkArt(canvas, maxAlpha, { hollowSpine = false, hollowLowerSpineY = null, forbidCyan = false, allowCrystalRowRange = null, forbidPurple = false } = {}) {
    const { width, height } = canvas;
    const art = pixels(canvas);
    const glow = pixels(canvas.__cvEmissive);
    let ink = 0;
    let luminous = 0;
    let opaque = 0;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = 4 * (y * width + x);
            const j = 4 * (y * width + width - 1 - x);
            assert.equal(rgb(art, i), rgb(art, j));
            assert.equal(art[i + 3], art[j + 3]);
            assert.ok(art[i + 3] === 0 || art[i + 3] === 255);
            if (art[i + 3] === 255) {
                opaque++;
                const r = art[i], g = art[i + 1], b = art[i + 2];
                const inCrystals = allowCrystalRowRange && y >= allowCrystalRowRange[0] && y <= allowCrystalRowRange[1];
                if (forbidCyan && !inCrystals) assert.ok(!(b > r + 15 && g >= r), `unexpected cyan pixel #${rgb(art, i).toString(16)} at ${x},${y}`);
                if (forbidPurple && !inCrystals) assert.ok(!(b > g + 15 && r > g + 15), `unexpected purple pixel #${rgb(art, i).toString(16)} at ${x},${y}`);
            }
            if (hollowSpine && Math.abs(x + 0.5 - width / 2) < 3) assert.equal(art[i + 3], 0, 'hollow spine');
            if (hollowLowerSpineY != null && y >= hollowLowerSpineY && Math.abs(x + 0.5 - width / 2) < 3) {
                assert.equal(art[i + 3], 0, 'hollow lower torso spine');
            }
            if (rgb(art, i) === 0x060402) ink++;
            if (glow[i + 3]) {
                luminous++;
                assert.equal(art[i + 3], 255);
                assert.equal(rgb(glow, i), rgb(art, i));
                assert.notEqual(rgb(art, i), 0x060402);
                assert.ok(glow[i + 3] >= 35 && glow[i + 3] <= Math.round(255 * maxAlpha));
            }
        }
    }
    assert.ok(opaque > 0 && luminous > 0);
    return { ink, luminous, opaque };
}

rasterTest('fallback wings and updraft stamps are symmetric, keyed, cached and emit cleanly', () => {
    let globalFallbackSource = null;
    for (const scope of SCOPES) {
        const wings = cosWingsStamp(scope);
        assert.deepEqual([wings.width, wings.height], scope === 'project' ? [60, 44] : [84, 64]);
        assert.equal(wings.fromAsset, false);
        assert.equal(wings.source.__cvEmissive, wings.emissive);
        assert.equal(wings.materialName, 'glass-rune');
        assert.equal(cosWingsStamp(scope).source, wings.source);
        if (scope === 'global') globalFallbackSource = wings.source;
        const stats = checkArt(wings.source, scope === 'project' ? 0.44 : 0.52, {
            hollowSpine: scope === 'project',
            hollowLowerSpineY: scope === 'global' ? 26 : null,
            forbidCyan: scope === 'global',
            allowCrystalRowRange: scope === 'global' ? [33, 36] : null,
        });
        assert.ok(stats.ink > 0);
    }

    assert.equal(COS_UPDRAFT_ID_PREFIX, 'cos-updraft:');
    assert.equal(GLOBAL_COS_LEVITATION_BASE_PX, 7);
    const updraftFrames = [0, 1, 2].map(frame => cosUpdraftStamp(frame));
    assert.equal(new Set(updraftFrames).size, 3);
    for (const stamp of updraftFrames) {
        assert.equal(cosUpdraftStamp(updraftFrames.indexOf(stamp)), stamp);
        assert.ok(stamp.__anchorX === (stamp.width >> 1) && stamp.__anchorY === stamp.height - 1);
        checkArt(stamp, 0.52, { forbidCyan: true, forbidPurple: true });
    }
    clearChiefOfStaffRegaliaCache();
    assert.notEqual(cosWingsStamp('global').source, globalFallbackSource);
    assert.notEqual(cosUpdraftStamp(0), updraftFrames[0]);
});

test('authored Global CoS Celestial Scales + sunburst arch PNG and emissive sidecar are 84x64, symmetric and crystal-balanced', () => {
    const art = PNG.sync.read(readFileSync(new URL(
        '../../claudeville/assets/sprites/overlays/overlay.cos.neon.wings.global.png', import.meta.url)));
    const glow = PNG.sync.read(readFileSync(new URL(
        '../../claudeville/assets/sprites/overlays/overlay.cos.neon.wings.global.emissive.png', import.meta.url)));
    assert.deepEqual([art.width, art.height], [84, 64]);
    assert.deepEqual([glow.width, glow.height], [84, 64]);
    let luminous = 0;
    let panCrystals = 0;
    for (let y = 0; y < art.height; y++) {
        for (let x = 0; x < art.width; x++) {
            const i = 4 * (y * art.width + x);
            const j = 4 * (y * art.width + (art.width - 1 - x));
            assert.equal(rgb(art.data, i), rgb(art.data, j));
            assert.equal(art.data[i + 3], art.data[j + 3]);
            assert.ok(art.data[i + 3] === 0 || art.data[i + 3] === 255);
            if (art.data[i + 3] === 255) {
                const inPanCrystals = y >= 33 && y <= 36;
                if (inPanCrystals && (art.data[i + 2] > art.data[i] + 15 || art.data[i + 1] > art.data[i] + 15)) {
                    panCrystals++;
                } else if (!inPanCrystals) {
                    assert.ok(art.data[i + 2] <= art.data[i] + 10, `no cool bleed outside scale pans at ${x},${y}`);
                }
            }
            if (y >= 26 && Math.abs(x + 0.5 - art.width / 2) < 3) {
                assert.equal(art.data[i + 3], 0, 'hollow lower torso spine');
            }
            if (glow.data[i + 3] > 0) {
                luminous++;
                assert.equal(art.data[i + 3], 255);
                assert.notEqual(rgb(art.data, i), 0x060402);
                assert.ok(glow.data[i + 3] <= Math.round(255 * 0.52));
            }
        }
    }
    assert.ok(luminous > 0);
    assert.ok(panCrystals >= 8, 'balanced multi-faction crystals sit inside both Libra pans');
});

test('authored repo Project CoS overlay PNGs and emissive sidecars are compact, symmetric, binary-alpha and unlit on #060402 ink', () => {
    for (const { style, width } of PROJECTS) {
        const art = PNG.sync.read(readFileSync(new URL(
            `../../claudeville/assets/sprites/overlays/overlay.cos.neon.wings.${style}.png`, import.meta.url)));
        const glow = PNG.sync.read(readFileSync(new URL(
            `../../claudeville/assets/sprites/overlays/overlay.cos.neon.wings.${style}.emissive.png`, import.meta.url)));
        assert.deepEqual([art.width, art.height], [width, 48], style);
        assert.deepEqual([glow.width, glow.height], [width, 48], style);
        assert.ok(art.width < 84 && art.height < 64, `${style} stays strictly smaller than Global CoS`);
        let ink = 0;
        let luminous = 0;
        for (let y = 0; y < art.height; y++) {
            for (let x = 0; x < art.width; x++) {
                const i = 4 * (y * art.width + x);
                const j = 4 * (y * art.width + (art.width - 1 - x));
                assert.equal(rgb(art.data, i), rgb(art.data, j), `${style} symmetric rgb at ${x},${y}`);
                assert.equal(art.data[i + 3], art.data[j + 3], `${style} symmetric alpha at ${x},${y}`);
                assert.ok(art.data[i + 3] === 0 || art.data[i + 3] === 255, `${style} binary alpha`);
                if (art.data[i + 3] === 255 && rgb(art.data, i) === 0x060402) ink++;
                if (glow.data[i + 3] > 0) {
                    luminous++;
                    assert.equal(art.data[i + 3], 255, `${style} emissive only on opaque pixels`);
                    assert.notEqual(rgb(art.data, i), 0x060402, `${style} ink stays non-emissive`);
                    assert.ok(glow.data[i + 3] <= Math.round(255 * 0.52), `${style} emissive alpha <= 0.52`);
                }
            }
        }
        assert.ok(ink > 100 && luminous > 100, `${style} has crisp keylines and glow`);
    }
});

rasterTest('repo wings have distinct compact fallbacks, unlit ink and separate authored sidecars', doc => {
    const keys = new Set();
    for (const { repo, style, width } of PROJECTS) {
        const id = `overlay.cos.neon.wings.${style}`;
        assert.equal(cosWingsOverlayId(' Project ', repo), id);
        assert.equal(cosWingsOverlayId('global', repo), COS_WINGS_OVERLAY_IDS.global);
        assert.equal(cosWingsStamp('global', null, repo), cosWingsStamp('global'));
        const wing = cosWingsStamp('project', null, repo);
        assert.equal(wing, cosWingsStamp('project', null, repo));
        assert.equal(wing.overlayId, id);
        assert.deepEqual([wing.width, wing.height], [width, 48]);
        const { ink, luminous } = checkArt(wing.source, 0.52, { hollowLowerSpineY: 24 });
        assert.ok(ink > 100 && luminous > 100);
        const source = doc.makeSprite(width, 48, () => {});
        const emission = doc.makeSprite(width, 48, () => {});
        const authored = cosWingsStamp('project', {
            get: key => key === id && source,
            getSidecar: (key, type) => key === id && type === 'emissive' && emission,
        }, repo);
        assert.equal(authored.source, source);
        assert.equal(authored.emissive, emission);
        keys.add(authored.key);
        keys.add(wing.key);
    }
    assert.equal(keys.size, 6);
    assert.equal(cosWingsStamp('project', null, 'unknown'), cosWingsStamp('project'));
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

test('wing sockets follow both axes of every Neon and Sovereign head strip and facing at authored and half scale', () => {
    assert.equal(DIRECTIONS.length, 8);
    for (const [scope, spriteId, w, h, shoulder] of [
        ['project', NEON, 60, 44, 33],
        ['global', SOVEREIGN, 84, 64, 31],
    ]) {
        const apex = anchors.models[spriteId].headApex;
        for (const dir of DIRECTIONS) {
            const idle = apex.idle[dir][0];
            for (const [group, facings] of Object.entries(apex)) {
                for (const [frame, anchor] of facings[dir].entries()) {
                    const [x, y] = anchor || idle;
                    for (const scale of [1, 0.5]) {
                        const mark = cosWingsOrigin(10, 20, 92 * scale, spriteId, w, h, scope, group, dir, frame);
                        assert.equal(mark.x + w / 2, 10 + 46 * scale + Math.round((x - idle[0]) * scale));
                        assert.equal(mark.baseY + h / 2, 20 + Math.round((shoulder + y - idle[1]) * scale));
                    }
                }
            }
        }
    }
});

test('levitation and updraft cycle are seeded, periodic and hold static rest height under reduced motion', () => {
    const cycle = id => Array.from({ length: 52 }, (_, i) => cosRegaliaHoverLift(id, 50 * i));
    const samples = cycle('project-1');
    assert.deepEqual(new Set(samples), new Set([0, -1]));
    assert.notDeepEqual(samples, cycle('global-2'));
    samples.forEach((lift, i) => {
        assert.equal(cosRegaliaHoverLift('project-1', 50 * i + 2600), lift);
        assert.equal(cosRegaliaHoverLift('project-1', 50 * i, false), 0);
        assert.equal(cosRegaliaHoverLift('project-1', 50 * i, -1), 0);
        assert.equal(cosGlobalLevitationLift('project-1', 50 * i), 7 - lift);
        assert.equal(cosGlobalLevitationLift('project-1', 50 * i, false), 7);
        assert.equal(cosGlobalLevitationLift('project-1', 50 * i, 0), 7);
    });
    const updraftCycle = Array.from({ length: 6 }, (_, i) => cosUpdraftFrame('global-2', i * 520));
    assert.deepEqual(new Set(updraftCycle), new Set([0, 1, 2]));
    assert.equal(cosUpdraftFrame('global-2', 1040, false), 0);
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
            const expectedColors = cosScope === 'global'
                ? [0x140e0a, 0x732a31, 0xa4463f, 0x8a5a28, 0xd4984e, 0xebb754, 0xfae174, 0xfff8e6]
                : [0x140e0a, 0x54deff, 0xd0e8f8];
            for (const color of expectedColors) {
                assert.ok(colors.has(color), `missing #${color.toString(16)} on ${cosScope} dais at width ${contentWidth}`);
            }
            if (cosScope === 'global') {
                assert.equal(colors.has(0x54deff), false, 'zero cyan on Global CoS starburst dais');
                assert.equal(colors.has(0xa6f4ff), false, 'zero ice-cyan on Global CoS starburst dais');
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

rasterTest('repo daises refresh a stationary memo and clear both selection courses at every width', () => {
    const owner = {};
    const memo = {};
    for (let shadow = 14; shadow <= 40; shadow += 2) {
        const selected = selectedRingStamp(shadow + 12);
        const ring = pixels(selected);
        const stamps = new Set();
        for (const { repo, colors } of PROJECTS) {
            const stamp = cosDaisStamp('project', shadow + 4, repo);
            assert.equal(cosDaisStamp('global', shadow + 6, repo), cosDaisStamp('global', shadow + 6));
            const opts = { x: 50, y: 50, contentWidth: shadow / 0.84, cosScope: 'project', cosRepo: repo, memo, owner };
            owner._groundMarks = resolveGroundMarks(opts);
            assert.equal(owner._groundMarks[1].stamp, stamp);
            assert.equal(resolveGroundMarks(opts), owner._groundMarks);
            assert.equal(memo.cosRepo, repo);
            const art = pixels(stamp);
            const palette = new Set();
            for (let y = 0; y < stamp.height; y++) {
                for (let x = 0; x < stamp.width; x++) {
                    const i = (y * stamp.width + x) * 4;
                    if (!art[i + 3]) continue;
                    assert.equal(art[i + 3], 255);
                    palette.add(rgb(art, i));
                    const sx = x + selected.__anchorX - stamp.__anchorX;
                    const sy = y + selected.__anchorY - stamp.__anchorY;
                    assert.equal(ring[(sy * selected.width + sx) * 4 + 3], 0, `${repo} width ${shadow} at ${x},${y}`);
                }
            }
            for (const color of [0x140e0a, ...colors]) assert.ok(palette.has(color), repo);
            stamps.add(stamp);
        }
        assert.equal(stamps.size, 3);
    }
});

function neonSprite(doc, t, scope) {
    const loadSheet = id => {
        const png = PNG.sync.read(readFileSync(new URL(
            `../../claudeville/assets/sprites/characters/${id}/sheet.png`, import.meta.url)));
        return doc.makeSprite(png.width, png.height, data => data.set(png.data));
    };
    const sheets = { [NEON]: loadSheet(NEON), [SOVEREIGN]: loadSheet(SOVEREIGN) };
    const sprite = new AgentSprite({
        id: 'cos-regular', model: 'gemini-4-neon', provider: 'antigravity',
        effort: 'xhigh', status: AgentStatus.IDLE, chiefOfStaffScope: scope,
    }, { deferInitialTarget: true, compositor: { spriteFor: id => sheets[id] || sheets[NEON] } });
    t.after(() => sprite.releaseRenderResources());
    Object.assign(sprite, { x: 80, y: 100, direction: 1, frame: 0, motionScale: 0, _onOpenFloor: true });
    return sprite;
}

rasterTest('both resident backends get full-size wings, body, updraft (global) and prism (project only) in depth order', (doc, t) => {
    const sprite = neonSprite(doc, t, 'project');
    const ctx = doc.makeSprite(160, 160, () => {}).getContext('2d');
    sprite.setGpuWorldEnabled(true);
    let profile = null;
    let projectFootY = null;
    for (const scope of SCOPES) {
        sprite.agent.chiefOfStaffScope = scope;
        sprite.draw(ctx, 1, 'budget');
        assert.notEqual(sprite._drawProfile, profile);
        profile = sprite._drawProfile;
        assert.equal(sprite._resolveDrawProfile(), profile);
        assert.equal(sprite._spriteIdentity.spriteId, scope === 'global' ? SOVEREIGN : NEON);
        const records = sprite.getGpuWorldRecords();
        const isGlobal = scope === 'global';
        assert.equal(records.length, 3);
        const [updraft, back, body, head] = isGlobal ? [...records, null] : [null, ...records];
        assert.deepEqual(records.map(r => r.layer), isGlobal ? [0, 1, 2] : [1, 2, 3]);
        assert.equal(body.frameGeometry.lod, false);
        assert.equal(body.width, 92);
        const footY = body.y + body.frameGeometry.bounds.maxY;
        if (isGlobal) {
            assert.equal(footY, projectFootY - GLOBAL_COS_LEVITATION_BASE_PX, 'Global CoS feet levitate statically -7px under reduced motion');
            assert.equal(sprite._placeY, 100, 'ground placement stays anchored on flagstones');
            assert.equal(updraft.id, 'cos-updraft:cos-regular');
            assert.equal(updraft.elevation, 0.38);
            assert.equal(updraft.writesDepth, false);
            assert.equal(updraft.emissiveSource, updraft.source.__cvEmissive);
            assert.equal(sprite._poseCell.dy, body.y, 'x-ray pose cell lifts with levitating body');
            assert.equal(sprite._neonPrismMark, null, 'Global CoS suppresses separate floating head prism');
        } else {
            projectFootY = footY;
            assert.equal(sprite._cosUpdraftMark, null);
            assert.equal(head.id, 'neon-prism:cos-regular');
            assert.equal(head.elevation, 0.56);
            assert.equal(head.writesDepth, undefined);
            assert.equal(!!sprite._neonPrismMark, true);
            const [ax, ay] = anchors.models[NEON].headApex.idle.se[0];
            assert.equal(head.x + (head.width >> 1), body.x + ax);
            assert.equal(head.y + head.height + 2, body.y + ay);
        }
        assert.equal(back.id, 'cos-wings:cos-regular');
        assert.equal(back.elevation, 0.50);
        assert.equal(back.writesDepth, false);
        for (const mark of head ? [back, head] : [back]) {
            assert.equal(mark.material, materialClassId('glass-rune'));
            assert.equal(mark.emissiveSource, mark.source.__cvEmissive);
            assert.equal(mark.alpha, body.alpha);
            assert.equal(mark.sourceKind, 'individual');
        }
        assert.equal(body.contentTopY, head ? Math.min(back.y, head.y) : back.y);
        assert.equal(sprite._headTopY(), body.contentTopY);
        const ground = sprite.getGpuGroundRecords();
        assert.equal(ground[1].source, cosDaisStamp(scope, contactShadowWidth(sprite._stableContentWidth()) + COS_DAIS_PAD[scope]));
        assert.ok(sprite.identityLabelTopPx(2) >= (ground[1].y + ground[1].height - sprite.y) * 2 + 2);
    }
    // Seated and ground-sit distress drop levitation and updraft cleanly to 0.
    sprite.agent.chiefOfStaffScope = 'global';
    sprite._seatedSeat = () => ({ id: 'bench-1', occluder: 'bench' });
    sprite.draw(ctx, 2);
    assert.equal(sprite._cosUpdraftMark, null, 'seated Global CoS drops updraft');
    assert.equal(sprite.getGpuWorldRecords().some(r => r.id === 'cos-updraft:cos-regular'), false);
    sprite._seatedSeat = () => null;
    sprite._distressPose = () => 'limited';
    sprite.draw(ctx, 2);
    assert.equal(sprite._cosUpdraftMark, null, 'ground-sit distress drops updraft');
    sprite._distressPose = () => null;

    sprite.agent.chiefOfStaffScope = 'global';
    assert.equal(sprite.signatureAccent(), '#ebb754', 'solo Global CoS signature clasp uses Imperial Gold, not cyan');
    sprite.agent.chiefOfStaffScope = null;
    sprite.draw(ctx, 2);
    assert.equal(sprite._cosUpdraftMark, null);
    assert.equal(sprite._cosWingsMark, null);
    assert.ok(sprite._neonPrismMark);
    assert.deepEqual(sprite._groundMarks.map(m => m.kind), ['shadow']);
});

rasterTest('all repo Chiefs stand on the same flagstone through repository changes with no updraft', (doc, t) => {
    const sprite = neonSprite(doc, t, 'project');
    const ctx = doc.makeSprite(160, 160, () => {}).getContext('2d');
    sprite.setGpuWorldEnabled(true);
    sprite.draw(ctx, 2);
    const foot = () => sprite._gpuFrameRecord.y + sprite._gpuFrameRecord.frameGeometry.bounds.maxY;
    const ground = foot();
    for (const { repo, style } of PROJECTS) {
        const previous = sprite._drawProfile;
        sprite.agent.repoRoot = `/sim/${repo}`;
        sprite.agent.projectPath = '/worktrees/opaque-slug';
        sprite.draw(ctx, 2);
        assert.notEqual(sprite._drawProfile, previous);
        assert.equal(sprite._resolveDrawProfile(), sprite._drawProfile);
        assert.equal(sprite._spriteIdentity.spriteId, `${NEON}.${style}`);
        assert.equal(sprite._cosWingsMark.overlayId, cosWingsOverlayId('project', repo));
        assert.equal(sprite._cosUpdraftMark, null);
        assert.equal(sprite._neonPrismMark, null, `${repo} bespoke Project CoS suppresses cyan head prism over its custom halo`);
        assert.equal(foot(), ground);
        assert.deepEqual(sprite.getGpuWorldRecords().map(r => r.layer), [1, 2]);
        assert.equal(sprite.getGpuGroundRecords()[1].source,
            cosDaisStamp('project', contactShadowWidth(sprite._stableContentWidth()) + 4, repo));
    }
});

rasterTest('Canvas blits the same ground, updraft (global), back, body and prism (project) stamps with day and night compensation', (doc, t) => {
    const sprite = neonSprite(doc, t, 'global');
    const ctx = doc.makeSprite(160, 160, () => {}).getContext('2d');
    const calls = [];
    const blit = ctx.drawImage.bind(ctx);
    ctx.drawImage = (source, ...args) => { calls.push({ source, args }); blit(source, ...args); };
    const night = canvasBodyNight(evaluateGrade({ minuteOfDay: 1320, weather: { type: 'clear' } }), 1);
    for (const scope of SCOPES) {
        sprite.agent.chiefOfStaffScope = scope;
        const isGlobal = scope === 'global';
        for (const grade of [null, night]) {
            calls.length = 0;
            sprite.canvasBodyNight = grade;
            sprite.draw(ctx, 2, 'budget');
            const updraft = sprite._cosUpdraftMark;
            const back = sprite._cosWingsMark;
            const head = sprite._neonPrismMark;
            assert.equal(sprite._lowZoomImpostor, false);
            assert.equal(calls.length, 5);
            assert.equal(calls[1].source, sprite._groundMarks[1].stamp);
            const paint = source => grade ? nightBodyCell(source, grade) : source;
            let idx = 2;
            if (isGlobal) {
                assert.equal(calls[idx].source, paint(updraft.stamp));
                assert.deepEqual(calls[idx].args, [updraft.x, updraft.y]);
                idx++;
            }
            assert.equal(calls[idx].source, paint(back.source));
            assert.deepEqual(calls[idx].args, [back.x, back.y]);
            idx++;
            assert.equal(calls[idx].source, grade ? nightBodyCell(sprite.spriteCanvas, grade, sprite.currentPoseCell()) : sprite.spriteCanvas);
            idx++;
            if (!isGlobal) {
                assert.equal(calls[idx].source, paint(head.stamp));
                assert.deepEqual(calls[idx].args, [head.x, head.y]);
                assert.equal(sprite._headTopY(), Math.min(back.baseY, head.baseY));
            } else {
                assert.equal(head, null);
                assert.equal(sprite._headTopY(), back.baseY);
            }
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
        assert.deepEqual(fills.at(-1), [scope === 'project' ? '#54deff' : '#fae174', -1, -22, 2, 1]);
    }
});

rasterTest('Global CoS emits no separate floating crown on Layer 3 and wings replace provider and Claude halos', (doc, t) => {
    const sprite = neonSprite(doc, t, 'global');
    const bounds = { minY: 16 };
    const hat = { key: 'cap', source: { width: 14, height: 8 }, x: 39, y: 6, opaqueTop: 8 };
    sprite._layerFrame = { hat };
    sprite._gpuFrameRecord = { id: 'agent:cos-regular', alpha: 1, frameGeometry: { dx: 10, dy: 20 } };
    sprite._layoutCosRegaliaMarks(10, 20, 92, SOVEREIGN, bounds, hat, 'idle', 1, 0);
    const heads = sprite.getGpuWorldRecords().filter(record => record.layer === 3);
    assert.deepEqual(heads.map(r => r.id), ['agent:cos-regular-head']);
    assert.ok(sprite._cosWingsMark);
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
        if (scope) assert.equal(sprite._gpuFrameRecord.contentTopY, sprite._cosWingsMark.baseY);
    }
    sprite.setArrivalState('pending');
    sprite.draw(ctx, 2);
    assert.equal(sprite._cosWingsMark, null);
    assert.deepEqual(sprite.getGpuWorldRecords(), []);
    assert.deepEqual(sprite.getGpuGroundRecords(), []);
    sprite.setArrivalState('visible');
    sprite.agent.isDeparted = true;
    sprite.draw(ctx, 2);
    assert.equal(sprite._gpuFrameRecord.emissiveGate, 0);
    assert.equal(sprite._cosWingsMark, null);
    assert.deepEqual(sprite._groundMarks.map(m => m.kind), ['shadow']);
});

test('V5 command light pools are steady, capped and limited to active chiefs at dusk and night', () => {
    const sprite = (id, chiefOfStaffScope, extra = {}) => ({
        agent: { id, chiefOfStaffScope }, x: 1, y: 2, _placeX: 3, _placeY: 4, ...extra,
    });
    const agents = [
        sprite('a', 'project'), sprite('b', 'global'), sprite('c', null), sprite('d', 'unknown'),
        ...PROJECTS.map(({ repo }) => sprite(repo, 'project', {
            agent: { id: repo, projectPath: `/sim/${repo}`, chiefOfStaffScope: 'project' },
        })),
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
    assert.deepEqual(dusk.map(l => [l.ownerId, l.color, l.radius, l.intensity]), [
        ['a', '#54deff', 24, 0.22],
        ['b', '#ffcf7a', 32, 0.32],
        ...PROJECTS.map(({ repo, pool }) => [repo, pool, 24, 0.22]),
    ]);
    for (const light of dusk) {
        assert.deepEqual(light.ground, { x: 3, y: 4 });
        assert.equal(light.height, 0);
        assert.equal(light.fire, false);
        assert.equal(light.role, 'point');
    }
});

test('all-models performance scenarios populate each repo body from the live identity policy', t => {
    const scenario = getWorldScenario('perf-100-agents-46models');
    const world = new World();
    const simulator = new AgentSimulator({ world, scenario, timelapse: true });
    t.after(() => simulator.stop());
    simulator.start();
    const ids = new Set([...world.agents.values()].map(agent =>
        getModelVisualIdentity(agent.model, agent.effort, agent.provider, agent.id, agent).spriteId));
    assert.deepEqual(ids, new Set(characterBodies().map(body => body.spriteId)));
    for (const { style } of PROJECTS) assert.ok(ids.has(`${NEON}.${style}`));
});

test('the Pantheon keeps the six Neon examples and their labels separated through gate entry', t => {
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
    const bodies = new Map();
    let previousX = -Infinity;
    let previousRight = -Infinity;
    for (const spec of scenario.agents) {
        const agent = world.agents.get(spec.id);
        assert.equal(agent.chiefOfStaffScope, spec.chiefOfStaffScope);
        assert.equal(agent.effort, 'xhigh');
        const identity = getModelVisualIdentity(agent.model, agent.effort, agent.provider, agent.id, agent);
        if (agent.chiefOfStaffScope === 'project') assert.equal(agent.repoRoot, agent.projectPath);
        bodies.set(agent.chiefOfStaffScope === 'project' ? agent.projectPath : agent.chiefOfStaffScope, identity.spriteId);
        cases.add(`${agent.chiefOfStaffScope}:${agent.status}`);
        const sprite = new AgentSprite(agent, { deferInitialTarget: true });
        t.after(() => sprite.releaseRenderResources());
        sprite.setTilePosition(20, 39);
        sprite.setArrivalState('pending');
        for (let i = 0; i < 3; i++) sprite.update(null, 16);
        assert.deepEqual({ x: sprite.x, y: sprite.y }, tileToWorld(spec.position));
        assert.ok(sprite.x - previousX >= 72);
        const center = sprite.x * scenario.metadata.camera.zoom;
        const halfWidth = identityLabelWidth(agent.name, { plate: sprite.selected }) / 2;
        assert.ok(center - halfWidth > previousRight);
        previousRight = center + halfWidth;
        previousX = sprite.x;
        assert.equal(sprite.isArrivalPending(), false);
        assert.equal(sprite.moving, false);
        assert.equal(sprite.selected, spec.id === scenario.metadata.selectedAgentId);
        sprite.selected = false;
        sprite.update(null, 16);
        assert.equal(sprite.selected, spec.id === scenario.metadata.selectedAgentId, 'camera setup preserves the review ring');
    }
    assert.deepEqual(cases, new Set([
        'null:idle', 'project:idle', 'project:working', 'global:waiting_on_user',
    ]));
    assert.deepEqual(bodies, new Map([
        [null, NEON], ['global', SOVEREIGN], ['/sim/other-repo', NEON],
        ...PROJECTS.map(({ repo, style }) => [`/sim/${repo}`, `${NEON}.${style}`]),
    ]));
    const selected = world.agents.get(scenario.metadata.selectedAgentId);
    assert.equal(selected.chiefOfStaffScope, 'global');
    assert.equal(selected.status, AgentStatus.WAITING_ON_USER);
});
