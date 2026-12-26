import test from 'node:test';
import assert from 'node:assert/strict';

import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { resolveHeadAccessory } from '../../claudeville/src/presentation/character-mode/Compositor.js';
import {
    CLAUDE_HALO_HEAD_Y,
    CLAUDE_HALO_ID_PREFIX,
    CLAUDE_HALO_PALETTES,
    CLAUDE_HALO_TIERS,
    buildClaudeHaloGrid,
    claudeEffortHaloStamp,
    claudeHaloHeadCenterY,
    claudeHaloHoverLift,
    claudeHaloPaletteKey,
    clearClaudeHaloStampCache,
    isClaudeWizardIdentity,
} from '../../claudeville/src/presentation/character-mode/ClaudeEffortHalo.js';
import { getModelVisualIdentity } from '../../claudeville/src/presentation/shared/ModelVisualIdentity.js';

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
    clearClaudeHaloStampCache();
    t.after(() => {
        clearClaudeHaloStampCache();
        if (hadDocument) globalThis.document = realDocument;
        else delete globalThis.document;
    });
}

test('Claude wizard models suppress the generic head effort crown while keeping effortTier and Dashboard crest', () => {
    const wizardModels = [
        'claude-mythos-5-2',
        'claude-fable-5-2',
        'claude-opus-5-5',
        'claude-sonnet-4-6',
    ];
    for (const model of wizardModels) {
        for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
            const id = getModelVisualIdentity(model, effort, 'claude', 'agent-claude-1');
            assert.equal(isClaudeWizardIdentity(id), true, `${model} is a Claude wizard`);
            assert.equal(id.effortTier, effort);
            assert.equal(id.allowRuntimeEffortAccessory, false, `${model} ${effort} suppresses generic head crown`);
            assert.equal(id.showDashboardEffortCrest, true, `${model} ${effort} keeps Dashboard effort crest`);
            assert.equal(
                resolveHeadAccessory({
                    effortAccessory: id.effortAccessory,
                    allowEffort: id.allowRuntimeEffortAccessory !== false,
                    agentId: 'agent-claude-1',
                    headCovered: true,
                }),
                null,
                `${model} ${effort} receives no generic head overlay`,
            );
        }
    }

    // Haiku is explicitly excluded from the Claude wizard halo policy.
    for (const haikuModel of ['claude-haiku-4-5', 'claude-haiku-5-5']) {
        const haikuMax = getModelVisualIdentity(haikuModel, 'max', 'claude', 'agent-haiku-1');
        assert.equal(haikuMax.modelClass, 'haiku');
        assert.equal(isClaudeWizardIdentity(haikuMax), false, `${haikuModel} stays excluded from Claude wizard halo`);
        assert.equal(haikuMax.allowRuntimeEffortAccessory, true);
    }

    // Haiku (no bespoke effort visual) keeps the generic runtime effort accessory;
    // Z.ai GLM now wears ProviderEffortRegalia instead.
    const glmMax = getModelVisualIdentity('glm-5', 'max', 'zai', 'agent-glm-1');
    assert.equal(isClaudeWizardIdentity(glmMax), false);
    assert.equal(glmMax.allowRuntimeEffortAccessory, false);
    const haikuGenericMax = getModelVisualIdentity('claude-haiku-4-5', 'max', 'claude', 'agent-haiku-2');
    assert.equal(
        resolveHeadAccessory({
            effortAccessory: haikuGenericMax.effortAccessory,
            allowEffort: haikuGenericMax.allowRuntimeEffortAccessory !== false,
            agentId: 'agent-haiku-2',
            headCovered: true,
        }),
        'effortMax',
    );
});

test('Claude halo grids escalate cleanly in size and pixel complexity across xhigh, max, and ultra', () => {
    const xhigh = buildClaudeHaloGrid('xhigh');
    const max = buildClaudeHaloGrid('max');
    const ultra = buildClaudeHaloGrid('ultra');
    assert.equal(buildClaudeHaloGrid('high'), null);
    assert.equal(buildClaudeHaloGrid('low'), null);
    assert.ok(xhigh.size < max.size && max.size < ultra.size);
    assert.ok(xhigh.grid.size < max.grid.size && max.grid.size < ultra.grid.size);
    for (const [name, built] of [['xhigh', xhigh], ['max', max], ['ultra', ultra]]) {
        assert.equal(built.size % 2, 1, `${name} grid has an exact integer center`);
        // Left-right mirror symmetry of pixel occupancy.
        for (const packed of built.grid.keys()) {
            const x = packed % built.size;
            const y = (packed / built.size) | 0;
            const mirrorX = built.size - 1 - x;
            assert.ok(built.grid.has(y * built.size + mirrorX), `${name} (${x},${y}) mirrors to (${mirrorX},${y})`);
        }
    }
});

test('Claude arcane halo stamps exist only for xhigh/max/ultra with non-emissive dark outer keylines', (t) => {
    stubCanvasDocument(t);
    for (const tier of [null, 'none', 'low', 'medium', 'high']) {
        assert.equal(claudeEffortHaloStamp(tier, 'mythos'), null, `${tier} has no halo`);
    }
    for (const modelClass of Object.keys(CLAUDE_HALO_PALETTES)) {
        assert.equal(claudeHaloPaletteKey(modelClass), modelClass);
        for (const tier of Object.keys(CLAUDE_HALO_TIERS)) {
            const stamp = claudeEffortHaloStamp(tier, modelClass);
            assert.ok(stamp, `${modelClass} ${tier} produces a halo stamp`);
            assert.equal(stamp.width, CLAUDE_HALO_TIERS[tier].size);
            assert.equal(stamp.height, CLAUDE_HALO_TIERS[tier].size);
            assert.ok(stamp.__cvHaloKey.startsWith(`${CLAUDE_HALO_ID_PREFIX}${modelClass}:${tier}:`));
            assert.ok(stamp.__cvEmissive, `${modelClass} ${tier} carries an emissive companion`);
            assert.ok(stamp.fills.length > stamp.__cvEmissive.fills.length, 'dark outer keyline stays non-emissive');
            assert.equal(claudeEffortHaloStamp(tier, modelClass), stamp, 'stamp is cached per palette and tier');
        }
    }
});

test('Claude halo hover lift is static under reduced motion and bounded in [-1, 0]', () => {
    assert.equal(claudeHaloHoverLift('claude-a', 500, false), 0);
    const seen = new Set();
    for (let t = 0; t < 2800; t += 100) {
        const lift = claudeHaloHoverLift('claude-a', t, true);
        assert.ok(lift === 0 || lift === -1);
        seen.add(lift);
    }
    assert.deepEqual([...seen].sort((a, b) => a - b), [-1, 0]);
});

test('AgentSprite places Claude wizard halo behind the head on layer 1 without atlas slot churn', (t) => {
    stubCanvasDocument(t);
    const sprite = new AgentSprite({
        id: 'polaris-62',
        status: AgentStatus.WORKING,
        provider: 'claude',
        model: 'claude-mythos-5-2',
        effort: 'max',
    }, { deferInitialTarget: true });
    sprite.motionScale = 0;

    const maxId = getModelVisualIdentity('claude-mythos-5-2', 'max', 'claude', sprite.agent.id);
    const bounds = { minX: 23, maxX: 61, minY: 19, maxY: 72 };
    sprite._layoutClaudeHaloMark(maxId, maxId.spriteId, 100, 200, bounds, 92);

    assert.ok(sprite._claudeHaloMark, 'max Mythos gets a behind-head arcane halo mark');
    assert.equal(sprite._claudeHaloMark.stamp.width, CLAUDE_HALO_TIERS.max.size);
    assert.equal(sprite._claudeHaloMark.stamp.height, CLAUDE_HALO_TIERS.max.size);
    assert.equal(sprite._claudeHaloMark.x, 100 + 46 - (CLAUDE_HALO_TIERS.max.size >> 1), 'centered horizontally on head axis');
    assert.equal(
        sprite._claudeHaloMark.baseY,
        200 + CLAUDE_HALO_HEAD_Y['agent.claude.mythos'] - (CLAUDE_HALO_TIERS.max.size >> 1),
        'centered vertically on Mythos hood head center',
    );
    assert.equal(sprite._claudeHaloMark.y, sprite._claudeHaloMark.baseY, 'static under reduced motion');
    assert.equal(claudeHaloHeadCenterY('agent.claude.mythos', bounds, 92), CLAUDE_HALO_HEAD_Y['agent.claude.mythos']);

    // Verify GPU record rides layer 1 (behind body at layer 2) as a shared individual texture with emissive companion.
    sprite._gpuFrameRecord = {
        id: `agent:${sprite.agent.id}`,
        stableKey: sprite.agent.id,
        alpha: 0.85,
        shadeExempt: false,
        frameGeometry: { dx: 100, dy: 200 },
    };
    const records = sprite.getGpuWorldRecords();
    const haloIndex = records.findIndex((r) => r.id === `${CLAUDE_HALO_ID_PREFIX}${sprite.agent.id}`);
    const bodyIndex = records.findIndex((r) => r.id === `agent:${sprite.agent.id}`);
    assert.ok(haloIndex >= 0, 'GPU world records include the Claude arcane halo');
    assert.ok(haloIndex < bodyIndex, 'halo emits before body so wizard head/hood/hat stays in front');
    const halo = records[haloIndex];
    assert.equal(halo.layer, 1, 'rides layer 1 (behind body slot)');
    assert.equal(halo.sourceKind, 'individual', 'uses shared individual texture outside agent frame atlas');
    assert.equal(halo.writesDepth, false, 'halo never writes solid sprite depth');
    assert.equal(halo.occluder, 0, 'halo casts no shadow occluder');
    assert.ok(halo.emissiveSource, 'carries emissive companion');
    assert.equal(halo.alpha, 0.85, 'tracks body fade alpha');

    // Lower effort tier clears the halo mark.
    const highId = getModelVisualIdentity('claude-mythos-5-2', 'high', 'claude', sprite.agent.id);
    sprite._layoutClaudeHaloMark(highId, highId.spriteId, 100, 200, bounds, 92);
    assert.equal(sprite._claudeHaloMark, null);
    assert.equal(sprite._claudeHaloRecord(), null);

    // Haiku gets no halo even at max effort.
    const haikuMax = getModelVisualIdentity('claude-haiku-4-5', 'max', 'claude', sprite.agent.id);
    sprite._layoutClaudeHaloMark(haikuMax, haikuMax.spriteId, 100, 200, bounds, 92);
    assert.equal(sprite._claudeHaloMark, null);

    // Departed Mythos clears the halo mark even at max effort.
    sprite.agent.isDeparted = true;
    sprite._layoutClaudeHaloMark(maxId, maxId.spriteId, 100, 200, bounds, 92);
    assert.equal(sprite._claudeHaloMark, null);
});

test('seated Claude halos use the current drink frame and its facing', () => {
    const id = 'agent.claude.opus.b';
    const center = index => claudeHaloHeadCenterY(id, null, 92, 'drink', 'south-east', index);
    assert.equal(center(0), CLAUDE_HALO_HEAD_Y[id] + 3);
    assert.equal(center(2), CLAUDE_HALO_HEAD_Y[id] + 2);
});
