import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { AgentSprite, providerRegaliaHeadOffsetX } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { agentLayerRecords } from '../../claudeville/src/presentation/character-mode/AgentLayerRecords.js';
import { resolveHeadAccessory } from '../../claudeville/src/presentation/character-mode/Compositor.js';
import {
    PROVIDER_REGALIA_FAMILIES,
    PROVIDER_REGALIA_HEAD_Y,
    PROVIDER_REGALIA_ID_PREFIX,
    PROVIDER_REGALIA_OVERLAY_IDS,
    PROVIDER_REGALIA_TIERS,
    behindHeadEffortOrigin,
    buildProviderRegaliaFallbackGrid,
    clearProviderEffortRegaliaCache,
    effortHeadOffsetX,
    providerEffortRegaliaFamily,
    providerEffortRegaliaHeadCenterY,
    providerEffortRegaliaHoverLift,
    providerEffortRegaliaOverlayId,
    providerEffortRegaliaStamp,
} from '../../claudeville/src/presentation/character-mode/ProviderEffortRegalia.js';
import { getModelVisualIdentity } from '../../claudeville/src/presentation/shared/ModelVisualIdentity.js';
import anchors from '../../claudeville/assets/sprites/characters/anchors.json' with { type: 'json' };
import { readPng } from '../sprites/lib/png.mjs';
import { spritesRoot } from '../sprites/manifest-utils.mjs';

function stubCanvasDocument(t) {
    const hadDocument = 'document' in globalThis;
    const realDocument = globalThis.document;
    globalThis.document = {
        createElement() {
            const fills = [];
            return {
                width: 0,
                height: 0,
                fills,
                getContext() {
                    return {
                        fillStyle: '',
                        fillRect(x, y, w, h) {
                            fills.push({ x, y, w, h, fillStyle: this.fillStyle });
                        },
                    };
                },
            };
        },
    };
    clearProviderEffortRegaliaCache();
    t.after(() => {
        clearProviderEffortRegaliaCache();
        if (hadDocument) globalThis.document = realDocument;
        else delete globalThis.document;
    });
}

test('DeepSeek, Gemini (non-Neon), Grok, Codex, Z.ai, and Kimi suppress generic head effort crowns while keeping Dashboard crests', () => {
    const cases = [
        ['deepseek/deepseek-v4-pro', 'deepseek', 'deepseek'],
        ['deepseek/deepseek-flash', 'deepseek', 'deepseek'],
        ['deepseek/deepseek-reasoner', 'deepseek', 'deepseek'],
        ['gemini-4-carbon', 'antigravity', 'gemini'],
        ['gemini-4-argon', 'antigravity', 'gemini'],
        ['gemini-helium', 'antigravity', 'gemini'],
        ['gemini-4-hydrogen', 'antigravity', 'gemini'],
        ['gemini-3.5-flash', 'gemini', 'gemini'],
        ['gemini-3.1-pro', 'gemini', 'gemini'],
        ['grok-4.7', 'grok', 'grok'],
        ['grok-code-fast-1-composer', 'grok', 'grok'],
        ['gpt-6.2-astra', 'codex', 'codex'],
        ['gpt-6.2-sol', 'codex', 'codex'],
        ['gpt-5.6-terra', 'codex', 'codex'],
        ['gpt-6-luna', 'codex', 'codex'],
        ['gpt-5.5', 'codex', 'codex'],
        ['gpt-5.4', 'codex', 'codex'],
        ['gpt-5.3-codex-spark', 'codex', 'codex'],
        ['glm-5', 'zai', 'zai'],
        ['glm-5.1', 'zai', 'zai'],
        ['glm-4.7-flash', 'zai', 'zai'],
        ['kimi-k3', 'kimi', 'kimi'],
        ['kimi-k2', 'kimi', 'kimi'],
    ];
    for (const [model, provider, expectedFamily] of cases) {
        for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
            const id = getModelVisualIdentity(model, effort, provider, 'agent-regalia-1');
            assert.equal(providerEffortRegaliaFamily(id), expectedFamily, `${model} maps to ${expectedFamily}`);
            assert.equal(id.allowRuntimeEffortAccessory, false, `${model} ${effort} suppresses generic crown`);
            assert.equal(id.showDashboardEffortCrest, true, `${model} ${effort} keeps Dashboard effort crest`);
            assert.equal(
                resolveHeadAccessory({
                    effortAccessory: id.effortAccessory,
                    allowEffort: id.allowRuntimeEffortAccessory !== false,
                    agentId: 'agent-regalia-1',
                    headCovered: true,
                }),
                null,
                `${model} ${effort} receives no generic yellow head accessory`,
            );
        }
    }

    // Gemini Neon keeps NeonEffortPrism; Claude wizards keep ClaudeEffortHalo; Haiku keeps the generic crown.
    assert.equal(providerEffortRegaliaFamily(getModelVisualIdentity('gemini-4-neon', 'ultra', 'antigravity')), null);
    assert.equal(providerEffortRegaliaFamily(getModelVisualIdentity('claude-mythos-5-2', 'max', 'claude')), null);
    assert.equal(providerEffortRegaliaFamily(getModelVisualIdentity('claude-haiku-4-5', 'max', 'claude')), null);
    assert.equal(providerEffortRegaliaFamily('zai'), 'zai');
    assert.equal(providerEffortRegaliaFamily('kimi'), 'kimi');

    assert.equal(getModelVisualIdentity('claude-haiku-4-5', 'max', 'claude').allowRuntimeEffortAccessory, true);
});

test('all 18 NB3-authored provider regalia PNGs and emissive sidecars exist with valid dimensions, binary alpha, and bounded emission', () => {
    for (const family of PROVIDER_REGALIA_FAMILIES) {
        for (const [tier, spec] of Object.entries(PROVIDER_REGALIA_TIERS)) {
            const overlayId = PROVIDER_REGALIA_OVERLAY_IDS[family][tier];
            assert.equal(providerEffortRegaliaOverlayId(family, tier), overlayId);
            const albedoPath = join(spritesRoot, 'overlays', `${overlayId}.png`);
            const emissivePath = join(spritesRoot, 'overlays', `${overlayId}.emissive.png`);
            assert.ok(existsSync(albedoPath), `missing albedo ${albedoPath}`);
            assert.ok(existsSync(emissivePath), `missing emissive ${emissivePath}`);

            const albedo = readPng(albedoPath);
            const emissive = readPng(emissivePath);
            assert.equal(albedo.width, spec.size, `${overlayId} width`);
            assert.equal(albedo.height, spec.size, `${overlayId} height`);
            assert.equal(emissive.width, spec.size, `${overlayId} emissive width`);
            assert.equal(emissive.height, spec.size, `${overlayId} emissive height`);

            let opaqueCount = 0;
            let emissiveCount = 0;
            let maxEmissiveAlpha = 0;
            for (let i = 0; i < albedo.data.length; i += 4) {
                const a = albedo.data[i + 3];
                const ea = emissive.data[i + 3];
                assert.ok(a === 0 || a === 255, `${overlayId} has binary alpha`);
                assert.ok(ea <= a, `${overlayId} emissive stays strictly inside albedo alpha`);
                if (a === 255) {
                    opaqueCount++;
                    const isInk = albedo.data[i] === 6 && albedo.data[i + 1] === 4 && albedo.data[i + 2] === 2;
                    if (isInk) {
                        assert.equal(ea, 0, `${overlayId} #060402 outer keyline never emits`);
                    }
                }
                if (ea > 0) {
                    emissiveCount++;
                    if (ea > maxEmissiveAlpha) maxEmissiveAlpha = ea;
                }
            }
            assert.ok(opaqueCount > 100, `${overlayId} has crisp pixel content`);
            assert.ok(emissiveCount > 50, `${overlayId} has emissive pixels`);
            assert.ok(emissiveCount < opaqueCount, `${overlayId} keeps non-emissive keyline/frame contrast`);
            assert.ok(maxEmissiveAlpha <= 144, `${overlayId} emission stays strictly below action-needed Tier-A ceiling`);
        }
    }
});

test('fallback regalia grids escalate cleanly and maintain left-right symmetry across xhigh, max, and ultra', () => {
    for (const family of PROVIDER_REGALIA_FAMILIES) {
        const xhigh = buildProviderRegaliaFallbackGrid(family, 'xhigh');
        const max = buildProviderRegaliaFallbackGrid(family, 'max');
        const ultra = buildProviderRegaliaFallbackGrid(family, 'ultra');
        assert.equal(buildProviderRegaliaFallbackGrid(family, 'high'), null);
        assert.ok(xhigh.size < max.size && max.size < ultra.size);
        assert.ok(xhigh.grid.size < max.grid.size && max.grid.size < ultra.grid.size);
        for (const built of [xhigh, max, ultra]) {
            assert.equal(built.size % 2, 1, 'exact integer center');
            for (const packed of built.grid.keys()) {
                const x = packed % built.size;
                const y = (packed / built.size) | 0;
                const mirrorX = built.size - 1 - x;
                assert.ok(built.grid.has(y * built.size + mirrorX), `${family} (${x},${y}) mirrors to (${mirrorX},${y})`);
            }
        }
    }
});

test('providerEffortRegaliaStamp prefers loaded NB3 asset + sidecar and falls back cleanly when unloaded', (t) => {
    stubCanvasDocument(t);
    for (const tier of [null, 'none', 'low', 'medium', 'high']) {
        assert.equal(providerEffortRegaliaStamp('deepseek', tier), null, `${tier} has no behind-head regalia`);
    }

    const fakeImg = { width: 41, height: 41, tag: 'nb3-albedo' };
    const fakeEmissive = { width: 41, height: 41, tag: 'nb3-emissive' };
    const assets = {
        assetVersion: 'v73',
        get: (id) => (id === 'overlay.effort.codex.max' ? fakeImg : null),
        getSidecar: (id, ch) => (id === 'overlay.effort.codex.max' && ch === 'emissive' ? fakeEmissive : null),
    };

    const fromAsset = providerEffortRegaliaStamp('codex', 'max', assets);
    assert.ok(fromAsset);
    assert.equal(fromAsset.fromAsset, true);
    assert.equal(fromAsset.source, fakeImg);
    assert.equal(fromAsset.emissive, fakeEmissive);
    assert.equal(fromAsset.materialName, 'metal');

    const fallback = providerEffortRegaliaStamp('deepseek', 'ultra', assets);
    assert.ok(fallback);
    assert.equal(fallback.fromAsset, false);
    assert.equal(fallback.width, PROVIDER_REGALIA_TIERS.ultra.size);
    assert.equal(fallback.height, PROVIDER_REGALIA_TIERS.ultra.size);
    assert.ok(fallback.emissive);
    assert.ok(fallback.source.fills.length > fallback.emissive.fills.length, 'non-emissive keyline preserved');
});

test('providerEffortRegaliaHoverLift is static under reduced motion and bounded in [-1, 0]', () => {
    assert.equal(providerEffortRegaliaHoverLift('agent-ds-1', 700, false), 0);
    const seen = new Set();
    for (let ms = 0; ms < 3000; ms += 100) {
        const lift = providerEffortRegaliaHoverLift('agent-ds-1', ms, true);
        assert.ok(lift === 0 || lift === -1);
        seen.add(lift);
    }
    assert.deepEqual([...seen].sort((a, b) => a - b), [-1, 0]);
});

test('AgentSprite places provider effort regalia behind head on Layer 1 alongside Codex back-carried weapons', (t) => {
    stubCanvasDocument(t);
    const sprite = new AgentSprite({
        id: 'sol-paladin-1',
        status: AgentStatus.WORKING,
        provider: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'ultra',
    }, { deferInitialTarget: true });
    sprite.motionScale = 0;

    const ultraId = getModelVisualIdentity('gpt-6.2-sol', 'ultra', 'codex', sprite.agent.id);
    const bounds = { minX: 24, maxX: 64, minY: 18, maxY: 74 };
    sprite._layoutProviderRegaliaMark(ultraId, ultraId.spriteId, 100, 200, bounds, 92);

    assert.ok(sprite._providerRegaliaMark, 'ultra Sol gets behind-head Codex paladin aureole');
    assert.equal(sprite._providerRegaliaMark.width, PROVIDER_REGALIA_TIERS.ultra.size);
    assert.equal(sprite._providerRegaliaMark.height, PROVIDER_REGALIA_TIERS.ultra.size);
    assert.equal(sprite._providerRegaliaMark.x, 100 + 46 - (PROVIDER_REGALIA_TIERS.ultra.size >> 1));
    assert.equal(
        sprite._providerRegaliaMark.baseY,
        200 + providerEffortRegaliaHeadCenterY(ultraId.spriteId, bounds, 92) - (PROVIDER_REGALIA_TIERS.ultra.size >> 1),
    );
    assert.equal(sprite._providerRegaliaMark.y, sprite._providerRegaliaMark.baseY, 'static under reduced motion');

    // Emit GPU world records and verify Layer 1 ordering before body (Layer 2).
    sprite._gpuFrameRecord = {
        id: `agent:${sprite.agent.id}`,
        stableKey: sprite.agent.id,
        alpha: 0.9,
        shadeExempt: false,
        frameGeometry: { dx: 100, dy: 200 },
    };
    const records = sprite.getGpuWorldRecords();
    const regaliaIdx = records.findIndex((r) => r.id === `${PROVIDER_REGALIA_ID_PREFIX}${sprite.agent.id}`);
    const bodyIdx = records.findIndex((r) => r.id === `agent:${sprite.agent.id}`);
    assert.ok(regaliaIdx >= 0, 'GPU world records include provider effort regalia');
    assert.ok(regaliaIdx < bodyIdx, 'regalia emits before body so helm/head renders in front');
    const rec = records[regaliaIdx];
    assert.equal(rec.layer, 1);
    assert.equal(rec.sourceKind, 'individual');
    assert.equal(rec.writesDepth, false);
    assert.equal(rec.occluder, 0);
    assert.ok(rec.emissiveSource);
    assert.equal(rec.alpha, 0.9);

    // Verify agentLayerRecords supports simultaneous back weapon + behind-head regalia at Layer 1.
    const combined = agentLayerRecords({
        weaponBack: [{ id: 'weapon-back' }, rec],
        body: { id: 'body' },
    });
    assert.deepEqual(
        combined.map((r) => [r.id, r.layer]),
        [['weapon-back', 1], [rec.id, 1], ['body', 2]],
    );

    // Lower effort clears the regalia mark.
    const highId = getModelVisualIdentity('gpt-6.2-sol', 'high', 'codex', sprite.agent.id);
    sprite._layoutProviderRegaliaMark(highId, highId.spriteId, 100, 200, bounds, 92);
    assert.equal(sprite._providerRegaliaMark, null);
    assert.equal(sprite._providerRegaliaRecord(), null);

    // Departed agent clears regalia even at ultra effort.
    sprite.agent.isDeparted = true;
    sprite._layoutProviderRegaliaMark(ultraId, ultraId.spriteId, 100, 200, bounds, 92);
    assert.equal(sprite._providerRegaliaMark, null);
});

test('every Z.ai and Kimi body has a calibrated regalia head center inside its crown', () => {
    for (const spriteId of ['agent.zai.glm', 'agent.zai.glm.b', 'agent.zai.flash', 'agent.kimi.base']) {
        assert.ok(Object.prototype.hasOwnProperty.call(PROVIDER_REGALIA_HEAD_Y, spriteId), `${spriteId} calibrated`);
        const apexY = anchors.models[spriteId].headApex.idle.s[0][1];
        const headY = PROVIDER_REGALIA_HEAD_Y[spriteId];
        assert.ok(headY >= apexY + 6 && headY <= apexY + 12, `${spriteId} halo center ${headY} frames head apex ${apexY}`);
    }
    for (const [model, provider, family] of [['glm-5', 'zai', 'zai'], ['kimi-k3', 'kimi', 'kimi']]) {
        const id = getModelVisualIdentity(model, 'ultra', provider, 'agent-zk-1');
        assert.equal(providerEffortRegaliaOverlayId(id, id.effortTier), `overlay.effort.${family}.ultra`);
        assert.equal(providerEffortRegaliaOverlayId(id, 'high'), null);
    }
});

test('all 4 new .b swarm bodies are reachable via model variants and calibrated for provider effort regalia', () => {
    const variantChecks = [
        ['deepseek/deepseek-v4-pro', 'deepseek', 'agent.deepseek.pro.b'],
        ['gemini-4-argon', 'antigravity', 'agent.gemini.argon.b'],
        ['gemini-4-hydrogen', 'antigravity', 'agent.gemini.hydrogen.b'],
        ['grok-4.7', 'grok', 'agent.grok.base.b'],
    ];
    for (const [model, provider, variantId] of variantChecks) {
        assert.ok(
            Object.prototype.hasOwnProperty.call(PROVIDER_REGALIA_HEAD_Y, variantId),
            `${variantId} has calibrated head center Y`,
        );
        let found = false;
        for (let i = 0; i < 64; i++) {
            const id = getModelVisualIdentity(model, 'max', provider, `swarm-probe-${i}`);
            if (id.spriteId === variantId) {
                found = true;
                break;
            }
        }
        assert.equal(found, true, `${model} resolves ${variantId} for swarm diversity`);
    }
});

test('providerEffortRegaliaHeadCenterY tracks per-pose headApex delta for sit and drink poses', () => {
    const idleArgon = providerEffortRegaliaHeadCenterY('agent.gemini.argon', null, 92, 'idle', 'south-east', 0);
    const sitArgon = providerEffortRegaliaHeadCenterY('agent.gemini.argon', null, 92, 'sit', 'south-east', 0);
    const drinkArgon = providerEffortRegaliaHeadCenterY('agent.gemini.argon', null, 92, 'drink', 'south-east', 0);
    assert.ok(sitArgon >= idleArgon + 4, `seated Argon halo shifts down (${idleArgon} -> ${sitArgon})`);
    assert.ok(drinkArgon >= idleArgon + 4, `drinking Argon halo shifts down (${idleArgon} -> ${drinkArgon})`);

    const idleDeepseekB = providerEffortRegaliaHeadCenterY('agent.deepseek.pro.b', null, 92, 'idle', 'se', 0);
    const sitDeepseekB = providerEffortRegaliaHeadCenterY('agent.deepseek.pro.b', null, 92, 'sit', 'se', 0);
    assert.ok(sitDeepseekB > idleDeepseekB, `seated DeepSeek-B halo shifts down (${idleDeepseekB} -> ${sitDeepseekB})`);
});

test('non-celestial Codex models keep raw max/ultra effortTier for regalia and use Guild Vanguard pair', () => {
    const gpt55Max = getModelVisualIdentity('gpt-5.5', 'max', 'codex', 'codex-max');
    assert.ok(['agent.codex.default', 'agent.codex.default.b'].includes(gpt55Max.spriteId));
    assert.equal(gpt55Max.effortTier, 'max');
    assert.equal(providerEffortRegaliaOverlayId(gpt55Max, gpt55Max.effortTier), 'overlay.effort.codex.max');

    const gpt55Ultra = getModelVisualIdentity('gpt-5.5', 'ultra', 'codex', 'codex-ultra');
    assert.equal(gpt55Ultra.effortTier, 'ultra');
    assert.equal(providerEffortRegaliaOverlayId(gpt55Ultra, gpt55Ultra.effortTier), 'overlay.effort.codex.ultra');

    const gpt54Max = getModelVisualIdentity('gpt-5.4', 'max', 'codex', 'codex-54');
    assert.equal(gpt54Max.effortTier, 'max');
    assert.equal(providerEffortRegaliaOverlayId(gpt54Max, gpt54Max.effortTier), 'overlay.effort.codex.max');
});

test('Z.ai behind-head halos track the head apex horizontally on run frames (westbound and eastbound)', (t) => {
    stubCanvasDocument(t);
    const sprite = new AgentSprite({
        id: 'zai-halo-run',
        status: AgentStatus.WORKING,
        provider: 'opencode',
        model: 'zai/glm-5.4',
        effort: 'max',
    }, { deferInitialTarget: true });
    sprite.motionScale = 0;
    const identity = getModelVisualIdentity('zai/glm-5.4', 'max', 'opencode', sprite.agent.id);
    const bounds = { minX: 24, maxX: 64, minY: 18, maxY: 74 };
    const apexX = (spriteId, group, dir, frame) => anchors.models[spriteId].headApex[group][dir][frame][0];
    for (const spriteId of ['agent.zai.glm', 'agent.zai.flash']) {
        for (const [direction, dir] of [[6, 'w'], [2, 'e']]) {
            const idleApex = apexX(spriteId, 'idle', dir, 0);
            sprite._layoutProviderRegaliaMark(identity, spriteId, 100, 200, bounds, 92, 'idle', direction, 0);
            const idleMark = sprite._providerRegaliaMark;
            assert.ok(idleMark, `${spriteId} max halo laid out`);
            const idleCenter = idleMark.x + (idleMark.width >> 1);
            assert.equal(idleCenter, 100 + 46, `${spriteId} ${dir}: idle halo stays on the cell axis`);
            // The halo's offset from the head apex at idle is the reference.
            const idleOffset = idleCenter - (100 + idleApex);
            const frames = anchors.models[spriteId].headApex.run[dir];
            for (let frame = 0; frame < frames.length; frame++) {
                sprite._layoutProviderRegaliaMark(identity, spriteId, 100, 200, bounds, 92, 'run', direction, frame);
                const mark = sprite._providerRegaliaMark;
                const center = mark.x + (mark.width >> 1);
                const runApex = apexX(spriteId, 'run', dir, frame);
                assert.equal(center - (100 + runApex), idleOffset,
                    `${spriteId} run ${dir} frame ${frame}: halo stays centered on the leaning head (apex x ${runApex})`);
                assert.equal(providerRegaliaHeadOffsetX(spriteId, 'run', direction, frame, 92), runApex - idleApex);
            }
        }
        // Westbound runs lean the head well off the cell axis: the regression.
        assert.ok(providerRegaliaHeadOffsetX(spriteId, 'run', 6, 0, 92) <= -6, `${spriteId} westbound run shifts the halo west`);
        // Scaled cells scale the lean; idle never shifts.
        assert.equal(providerRegaliaHeadOffsetX(spriteId, 'idle', 6, 0, 92), 0);
        assert.equal(providerRegaliaHeadOffsetX(spriteId, 'run', 6, 0, 184), 2 * providerRegaliaHeadOffsetX(spriteId, 'run', 6, 0, 92));
    }
});

test('raised gear and hands do not pull effort anchors off the head', () => {
    const head = name => anchors.models['agent.' + name].headApex;
    for (const [x, y] of head('codex.gpt6astra').celebrate.sw) assert.ok(x >= 45 && y >= 13);
    for (const [x, y] of head('claude.opus').wait.se) assert.ok(x < 45 && y >= 12);
    for (const [x, y] of head('claude.mythos').run.e) assert.ok(x >= 42 && y < 25);
    for (const [x, y] of head('deepseek.flash.xhigh').run.nw) assert.ok(x > 36 && y >= 18);
    for (const [x, y] of head('claude.opus.b').drink.se) assert.ok(x < 52 && y >= 22);
    assert.ok(head('gemini.argon').run.ne[1][0] > 65, 'preserve a genuine run lean');
});

test('a run emits its wrapped frame and live head offsets on both axes', () => {
    const model = 'agent.zai.glm';
    const pose = AgentSprite.prototype._runStripPose.call({
        _runStrip: () => ({ meta: { cell: 92, groups: { run: { rows: [36, 41] } } } }),
        _actionStripSource: () => ({}), direction: 2, frame: 8,
    }, {}, model);
    assert.equal(pose.frameIndex, 2);
    const head = anchors.models[model].headApex;
    const [x, y] = head.run.e[2];
    assert.equal(providerRegaliaHeadOffsetX(model, 'run', 'east', pose.frameIndex), x - head.idle.e[0][0]);
    assert.equal(providerEffortRegaliaHeadCenterY(model, null, 92, 'run', 2, pose.frameIndex),
        PROVIDER_REGALIA_HEAD_Y[model] + y - head.idle.e[0][1]);
});

test('walk head tracks stay continuous through every stride and the wrap to frame zero', () => {
    for (const [id, { headApex }] of Object.entries(anchors.models)) {
        for (const [dir, frames] of Object.entries(headApex.walk)) {
            for (const [i, [x]] of frames.entries()) {
                const next = frames[(i + 1) % frames.length];
                assert.ok(Math.abs(x - next[0]) <= 3, `${id} walk ${dir} frame ${i} jumps sideways`);
            }
        }
    }
    for (const [x, y] of anchors.models['agent.claude.opus.b'].headApex.walk.e.slice(4)) {
        assert.ok(x <= 49 && y >= 19, 'Opus hood clears the staff tip');
    }
    for (const [x, y] of anchors.models['agent.codex.gpt56luna.b'].headApex.walk.ne) {
        assert.ok(x <= 43 && y >= 19, 'Luna follows the ears through the blinking ring');
    }
    for (const [x, y] of anchors.models['agent.gemini.neon'].headApex.run.s) {
        assert.ok(x >= 44 && x <= 48 && y >= 20, 'Neon follows the hair between the blades');
    }
});

test('behindHeadEffortOrigin unifies Layer-1 behind-head placement with effortHeadOffsetX', () => {
    assert.equal(providerRegaliaHeadOffsetX, effortHeadOffsetX);
    const origin = behindHeadEffortOrigin(100, 200, 92, 'agent.zai.glm', 28, 41, 41, 'run', 6, 0);
    const expectedX = 100 + 46 + effortHeadOffsetX('agent.zai.glm', 'run', 6, 0, 92) - (41 >> 1);
    assert.equal(origin.x, expectedX);
    assert.equal(origin.baseY, 200 + 28 - (41 >> 1));
});
