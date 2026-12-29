import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import * as browserRegistry from '../../claudeville/src/config/models.generated.js';
import {
    agentBodySpriteId,
    defaultSpriteIdForProvider,
    formatModelLabel as browserFormatModelLabel,
    getModelVisualIdentity,
    POLICY_SPRITE_IDS,
} from '../../claudeville/src/presentation/shared/ModelVisualIdentity.js';

const require = createRequire(import.meta.url);
const serverRegistry = require('../../claudeville/src/config/models.generated.js');
const {
    formatModelLabel: serverFormatModelLabel,
    modelIdentity,
} = require('../../claudeville/adapters/sessionPresentation.js');

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
let manifestTools = null;
let manifestImportError = null;
try {
    manifestTools = await import('../sprites/manifest-utils.mjs');
} catch (error) {
    manifestImportError = error;
}

test('Claude 5.5 and 5.6 rates and context resolve for bare and qualified IDs', () => {
    const models = [
        ['opus-5-6', 4, 20, 0.20, 5],
        ['sonnet-5-6', 2, 10, 0.10, 2.50],
        ['opus-5-5', 4, 20, 0.20, 5],
        ['sonnet-5-5', 2, 10, 0.10, 2.50],
        ['haiku-5-5', 0.10, 0.50, 0.01, 0.125],
    ];
    for (const [match, input, output, cacheRead, cacheCreate] of models) {
        for (const raw of [`claude-${match}`, `anthropic/claude-${match}`]) {
            for (const registry of [browserRegistry, serverRegistry]) {
                assert.equal(registry.findModelRow(raw, 'claude').row.id, `claude.${match}`);
                assert.equal(registry.contextWindowForModel(raw, 'claude'), 1_000_000);
                assert.deepEqual(registry.ratesForModel(raw, 'claude'), {
                    rate: { match, input, output, cacheRead, cacheCreate }, match, isDefault: false,
                });
            }
        }
    }
});

test('Claude Opus 4.5 rates and Sonnet 4.6 context match the audited pricing table', () => {
    for (const registry of [browserRegistry, serverRegistry]) {
        assert.deepEqual(registry.ratesForModel('claude-opus-4-5-20251101', 'claude').rate,
            { match: 'opus-4-5', input: 5, output: 25, cacheRead: 0.50, cacheCreate: 6.25 });
        assert.deepEqual(registry.ratesForModel('claude-opus-4-1-20250805', 'claude').rate,
            { match: 'opus', input: 15, output: 75, cacheRead: 1.50, cacheCreate: 18.75 });
        assert.equal(registry.contextWindowForModel('claude-sonnet-4-6', 'claude'), 1_000_000);
    }
});

test('aggregators keep matched Claude rates and leave unknown models unpriced', () => {
    for (const registry of [browserRegistry, serverRegistry]) {
        for (const provider of ['omp', 'opencode']) {
            assert.deepEqual(registry.ratesForModel('opus-4-1', provider), {
                rate: { match: 'opus', input: 15, output: 75, cacheRead: 1.5, cacheCreate: 18.75 },
                match: 'opus', isDefault: false,
            });
            assert.deepEqual(registry.ratesForModel('sonnet-4-5', provider), {
                rate: { match: 'sonnet', input: 3, output: 15, cacheRead: 0.3, cacheCreate: 3.75 },
                match: 'sonnet', isDefault: false,
            });
            assert.deepEqual(registry.ratesForModel('qwen3-coder', provider), {
                rate: null, match: 'default:claude', isDefault: true,
            });
        }
        assert.ok(registry.ratesForModel('unregistered-claude-model', 'claude').rate);
    }
});

test('server labels strip a date suffix before the effort and preserve embedded dates', () => {
    assert.equal(serverFormatModelLabel('custom-20251231'), 'custom');
    assert.equal(serverFormatModelLabel('custom-20251231', 'high'), 'custom high');
    assert.equal(serverFormatModelLabel('custom-20250929-preview', 'high'), 'custom-20250929-preview high');
    assert.equal(serverFormatModelLabel('custom-20251001build'), 'custom-20251001build');
});

test('Codex decimal aliases match alternate spellings without claiming longer versions', () => {
    for (const raw of ['gpt-5.4', 'gpt-5-4', 'gpt_5_4', 'openai/gpt-5.4-preview']) {
        const { row, match } = browserRegistry.findModelRow(raw, 'codex');
        assert.equal(row.id, 'codex.gpt-5-4', raw);
        assert.equal(match, 'gpt-5-4');
    }
    for (const raw of ['gpt-5.45', 'gpt-5-45', 'openai/gpt_5_45-preview']) {
        assert.equal(browserRegistry.findModelRow(raw, 'codex').row.id, 'codex.gpt-5', raw);
    }
    // Version boundaries apply across all versioned aliases (e.g. glm-5.10 != glm-5.1).
    assert.equal(browserRegistry.findModelRow('glm-5.10', 'zai').isDefault, true);
    assert.equal(browserRegistry.contextWindowForModel('glm-5.10', 'zai'), 1_000_000);
    assert.deepEqual(
        [browserRegistry.ratesForModel('glm-5.10', 'zai').match, browserRegistry.ratesForModel('glm-5.10', 'zai').isGuess],
        ['glm-5-4', true],
    );
    // Bare omp/opencode aliases resolve provider-agnostically while unknown IDs stay unpriced.
    for (const provider of ['omp', 'opencode']) {
        assert.equal(browserRegistry.ratesForModel('v4-pro', provider).match, 'v4-pro');
        assert.equal(browserRegistry.ratesForModel('reasoner', provider).match, 'reasoner');
        assert.equal(browserRegistry.ratesForModel('4-carbon', provider).match, '4-carbon');
        assert.equal(browserRegistry.ratesForModel('codex-mini', provider).match, 'default:openai');
        assert.equal(browserRegistry.ratesForModel('openrouter/qwen/qwen3-coder', provider).rate, null);
    }
});

test('Astra identity resolves canonical and provider-qualified IDs without claiming other models', () => {
    for (const [raws, expectedRowId] of [
        [['gpt-6.3-astra', 'GPT-6.3-Astra', 'gpt_6_3_astra', 'openai/gpt-6.3-astra', 'openai-codex/gpt-6.3-astra'], 'codex.gpt-6-3-astra'],
        [['gpt-6-astra', 'GPT-6-Astra', 'gpt_6_astra', 'openai/gpt-6-astra'], 'codex.gpt-6-astra'],
    ]) {
        for (const raw of raws) {
            for (const registry of [browserRegistry, serverRegistry]) {
                assert.equal(registry.findModelRow(raw, 'codex').row.id, expectedRowId);
                assert.equal(registry.contextWindowForModel(raw, 'codex'), 1050000);
            }
        }
    }
    for (const raw of ['gpt-6', 'astra', 'gpt-6-terra', 'gpt-5.6-sol', 'gpt-5.6-luna']) {
        assert.notEqual(getModelVisualIdentity(raw, 'high', 'codex').modelClass, 'gpt6astra');
    }
});

test('Astra keeps her signature halberd while effort rings and crests stay distinct', () => {
    const tiers = [
        [null, 'worldsplitter', null, null],
        ['low', 'worldsplitter', 'overlay.status.effortLow', null],
        ['medium', 'worldsplitter', 'overlay.status.effortMedium', null],
        ['high', 'worldsplitter', 'overlay.status.effortHigh', null],
        ['xhigh', 'worldsplitter', null, 'effortXhigh'],
        ['max', 'worldsplitter', null, 'effortMax'],
        ['ultra', 'worldsplitter', null, 'effortUltra'],
    ];
    for (const [effort, weapon, ring, crest] of tiers) {
        const identity = getModelVisualIdentity('gpt-6-astra', effort, 'codex');
        assert.equal(identity.effortTier, effort);
        assert.equal(identity.equipment, weapon);
        assert.equal(identity.effortFloorRing, ring);
        assert.equal(identity.effortAccessory, crest);
        assert.equal(identity.suppressBakedWeapon, false);
        assert.equal(identity.codexHeavyGearBaked, true);
        assert.equal(identity.spriteId, 'agent.codex.gpt6astra');
        assert.equal(modelIdentity('gpt-6-astra', effort, 'codex').effortTier, effort);
        assert.equal(browserFormatModelLabel('gpt-6-astra', effort, 'codex'), serverFormatModelLabel('gpt-6-astra', effort, 'codex'));
    }
});

test('DeepSeek Flash upgrades its body along the effort ladder while the tier stays literal', () => {
    const ladder = [
        [null, 'agent.deepseek.flash', null],
        ['low', 'agent.deepseek.flash', 'low'],
        ['medium', 'agent.deepseek.flash', 'medium'],
        ['high', 'agent.deepseek.flash.high', 'high'],
        ['xhigh', 'agent.deepseek.flash.xhigh', 'xhigh'],
        ['max', 'agent.deepseek.flash.xhigh', 'max'],
    ];
    for (const [effort, spriteId, effortTier] of ladder) {
        const browserIdentity = getModelVisualIdentity('deepseek/deepseek-flash', effort, 'omp');
        assert.equal(browserIdentity.spriteId, spriteId, `browser ${effort} body`);
        assert.equal(browserIdentity.effortTier, effortTier, `browser ${effort} tier`);
        assert.equal(modelIdentity('deepseek/deepseek-flash', effort, 'omp').spriteId, spriteId, `server ${effort} body`);
    }

    // The ladder follows the flash sprite rather than the provider: the V4
    // Flash row and the DeepSeek provider default ride it, while Reasoner and
    // V4 Pro keep their own bodies at every effort.
    assert.equal(getModelVisualIdentity('deepseek/deepseek-v4-flash', 'max', 'deepseek').spriteId, 'agent.deepseek.flash.xhigh');
    assert.equal(getModelVisualIdentity('deepseek-unknown-model', 'xhigh', 'deepseek').spriteId, 'agent.deepseek.flash.xhigh');
    assert.equal(getModelVisualIdentity('deepseek/deepseek-v4-pro', 'high', 'deepseek').spriteId, 'agent.deepseek.pro');
    assert.equal(modelIdentity('deepseek/deepseek-v4-pro', 'high', 'deepseek').spriteId, 'agent.deepseek.pro');
});

describe('generated model registry parity', () => {
    for (const row of browserRegistry.MODEL_REGISTRY) {
        test(row.id, () => {
            const browserMatch = browserRegistry.findModelRow(row.sample, row.provider);
            const serverMatch = serverRegistry.findModelRow(row.sample, row.provider);

            assert.equal(browserMatch.row?.id, row.id, `${row.id}: browser sample resolved to ${browserMatch.row?.id || 'no row'}`);
            assert.equal(serverMatch.row?.id, row.id, `${row.id}: server sample resolved to ${serverMatch.row?.id || 'no row'}`);
            assert.equal(browserMatch.isDefault, false, `${row.id}: browser unexpectedly used a default`);
            assert.equal(serverMatch.isDefault, false, `${row.id}: server unexpectedly used a default`);
            assert.deepEqual(
                browserRegistry.ratesForModel(row.sample, row.provider),
                serverRegistry.ratesForModel(row.sample, row.provider),
                `${row.id}: pricing differs between browser and server registries`,
            );
            assert.equal(
                browserRegistry.contextWindowForModel(row.sample, row.provider),
                serverRegistry.contextWindowForModel(row.sample, row.provider),
                `${row.id}: context window differs between browser and server registries`,
            );
            assert.equal(browserMatch.row.id, serverMatch.row.id, `${row.id}: matched row differs between registries`);

            const sheetPath = join(repoRoot, 'claudeville', 'assets', 'sprites', 'characters', row.spriteId, 'sheet.png');
            assert.ok(existsSync(sheetPath), `${row.id}: missing sprite sheet for ${row.spriteId}`);
        });
    }
});

describe('presentation model identity parity', () => {
    for (const row of browserRegistry.MODEL_REGISTRY) {
        test(row.id, () => {
            const browserIdentity = getModelVisualIdentity(row.sample, null, row.provider);
            const serverIdentity = modelIdentity(row.sample, null, row.provider);
            assert.equal(
                browserIdentity.spriteId,
                serverIdentity.spriteId,
                `${row.id}: browser/server spriteId mismatch`,
            );
            assert.equal(
                browserFormatModelLabel(row.sample, null, row.provider),
                serverFormatModelLabel(row.sample, null, row.provider),
                `${row.id}: browser/server formatted label mismatch`,
            );
        });
    }
});

test('body variants: base body without an agent id, one stable body per agent, every variant reachable', () => {
    assert.equal(getModelVisualIdentity('gpt-6-luna', 'high', 'codex').spriteId, 'agent.codex.gpt56luna');
    const bodies = new Set();
    for (let i = 0; i < 64; i++) {
        const id = `agent-${i}`;
        const body = getModelVisualIdentity('gpt-6-luna', 'high', 'codex', id).spriteId;
        assert.equal(getModelVisualIdentity('gpt-6-luna', 'xhigh', 'codex', id).spriteId, body, 'effort never changes the body');
        bodies.add(body);
    }
    assert.deepEqual([...bodies].sort(), ['agent.codex.gpt56luna', 'agent.codex.gpt56luna.b']);
    assert.equal(agentBodySpriteId('agent.x', ['agent.x'], 'a'), 'agent.x');
    assert.equal(agentBodySpriteId('agent.x', null, 'a'), 'agent.x');
    // Rows without variants keep their single body for every agent.
    assert.equal(getModelVisualIdentity('claude-mythos-5-2', 'high', 'claude', 'agent-1').spriteId, 'agent.claude.mythos');
    // Opus keeps only its two hatted/hooded female bodies.
    const opusBodies = new Set(Array.from({ length: 64 }, (_, i) => (
        getModelVisualIdentity('claude-opus-5-5', 'high', 'claude', `opus-${i}`).spriteId
    )));
    assert.deepEqual([...opusBodies].sort(), ['agent.claude.opus', 'agent.claude.opus.b']);
});

test('Fable and Astra bodies: three per model, stable per agent, base body without an id (FK-6)', () => {
    for (const [model, provider, base] of [
        ['claude-fable-5-2', 'claude', 'agent.claude.fable'], ['claude-fable-5', 'claude', 'agent.claude.fable'],
        ['gpt-6.3-astra', 'codex', 'agent.codex.gpt6astra'], ['gpt-6.2-astra', 'codex', 'agent.codex.gpt6astra'], ['gpt-6-astra', 'codex', 'agent.codex.gpt6astra'],
    ]) {
        assert.equal(getModelVisualIdentity(model, 'high', provider).spriteId, base);
        const bodies = new Set();
        for (let i = 0; i < 64; i++) {
            const id = `agent-${i}`;
            const body = getModelVisualIdentity(model, 'high', provider, id).spriteId;
            assert.equal(getModelVisualIdentity(model, 'max', provider, id).spriteId, body, 'effort never changes the body');
            bodies.add(body);
        }
        assert.deepEqual([...bodies].sort(), [base, `${base}.b`, `${base}.c`], model);
    }
});

test('GLM bodies: the grandmaster and the abbot, for omp-hosted and unknown z.AI models alike', () => {
    for (const [model, provider] of [['glm-5.3', 'omp'], ['zai/glm-5.3', 'zai'], ['glm-9-preview', 'zai']]) {
        const bodies = new Set();
        for (let i = 0; i < 64; i++) bodies.add(getModelVisualIdentity(model, null, provider, `agent-${i}`).spriteId);
        assert.deepEqual([...bodies].sort(), ['agent.zai.glm', 'agent.zai.glm.b'], `${provider}/${model}`);
    }
    // GLM Flash keeps its single body, and the DeepSeek effort ladder resolves
    // the paired xhigh/.b rung for max.
    assert.equal(getModelVisualIdentity('glm-5.3-flash', null, 'zai', 'agent-1').spriteId, 'agent.zai.flash');
    assert.ok(['agent.deepseek.flash.xhigh', 'agent.deepseek.flash.xhigh.b'].includes(
        getModelVisualIdentity('deepseek-flash', 'max', 'omp', 'agent-1').spriteId,
    ));
});

test('Gemini 4 periodic-element models resolve for Gemini and Antigravity, with two Carbon bodies', () => {
    const expected = [
        ['gemini-pro-orchestrator-carbon', 'gemini.orchestrator-carbon', 'agent.gemini.carbon', 4, 20, 0.2],
        ['gemini-pro-orchestrator-argon', 'gemini.orchestrator-argon', 'agent.gemini.argon', 4, 20, 0.2],
        ['gemini-pro-orchestrator-neon', 'gemini.orchestrator-neon', 'agent.gemini.neon', 3, 15, 0.15],
        ['orchestrator-neon', 'gemini.orchestrator-neon', 'agent.gemini.neon', 3, 15, 0.15],
        ['gemini-flash-worker-agy', 'gemini.flash-worker', 'agent.gemini.flash', 1.5, 7.5, 0.15],
        ['gemini-4-carbon', 'gemini.4-carbon', 'agent.gemini.carbon', 4, 20, 0.2],
        ['gemini-4-carbon-high', 'gemini.4-carbon', 'agent.gemini.carbon', 4, 20, 0.2],
        ['gemini-4-argon', 'gemini.4-argon', 'agent.gemini.argon', 4, 20, 0.2],
        ['gemini-4-neon', 'gemini.4-neon', 'agent.gemini.neon', 3, 15, 0.15],
        ['gemini-helium', 'gemini.helium', 'agent.gemini.helium', 1.5, 7.5, 0.075],
        ['gemini-4-helium', 'gemini.helium', 'agent.gemini.helium', 1.5, 7.5, 0.075],
        ['gemini-4-hydrogen', 'gemini.4-hydrogen', 'agent.gemini.hydrogen', 1.5, 7.5, 0.075],
        ['gemini-3.8-flash', 'gemini.3-8-flash', 'agent.gemini.flash', 1.5, 7.5, 0.15],
        ['gemini-3.6-flash', 'gemini.3-8-flash', 'agent.gemini.flash', 1.5, 7.5, 0.15],
    ];
    for (const [raw, rowId, spriteId, input, output, cacheRead] of expected) {
        assert.equal(browserRegistry.findModelRow(raw, 'gemini').row.id, rowId);
        assert.equal(serverRegistry.findModelRow(raw, 'gemini').row.id, rowId);
        for (const provider of ['gemini', 'antigravity']) {
            assert.equal(browserRegistry.contextWindowForModel(raw, provider), 1_000_000);
            assert.equal(serverRegistry.contextWindowForModel(raw, provider), 1_000_000);
            const rate = browserRegistry.ratesForModel(raw, provider);
            assert.equal(rate.isDefault, false);
            assert.equal(rate.rate.input, input);
            assert.equal(rate.rate.output, output);
            assert.equal(rate.rate.cacheRead, cacheRead);
            assert.equal(getModelVisualIdentity(raw, 'high', provider).spriteId, spriteId);
            assert.equal(modelIdentity(raw, 'high', provider).spriteId, spriteId);
        }
    }

    const carbonBodies = new Set();
    const neonBodies = new Set();
    for (let i = 0; i < 64; i++) {
        carbonBodies.add(getModelVisualIdentity('gemini-4-carbon', 'high', 'antigravity', `agent-${i}`).spriteId);
        neonBodies.add(getModelVisualIdentity('gemini-4-neon', 'xhigh', 'antigravity', `agent-${i}`).spriteId);
    }
    assert.deepEqual([...carbonBodies].sort(), ['agent.gemini.carbon', 'agent.gemini.carbon.b']);
    assert.deepEqual([...neonBodies].sort(), ['agent.gemini.neon', 'agent.gemini.neon.b', 'agent.gemini.neon.c']);
});

test('registry and defaults cover every manifest agent sprite in both directions', (t) => {
    if (!manifestTools) {
        if (manifestImportError?.code === 'ERR_MODULE_NOT_FOUND' && String(manifestImportError.message).includes('js-yaml')) {
            t.skip('manifest assertions require js-yaml; run npm ci');
            return;
        }
        throw manifestImportError;
    }

    const manifest = manifestTools.loadSpriteManifest();
    const characterIds = new Set(
        (manifest?.characters || [])
            .map((entry) => entry?.id)
            .filter((id) => typeof id === 'string' && id.startsWith('agent.')),
    );

    for (const row of browserRegistry.MODEL_REGISTRY) {
        assert.ok(characterIds.has(row.spriteId), `${row.id}: manifest is missing ${row.spriteId}`);
        for (const variant of row.spriteVariants || []) {
            assert.ok(characterIds.has(variant), `${row.id}: manifest is missing body variant ${variant}`);
        }
        if (row.spriteVariants) assert.equal(row.spriteVariants[0], row.spriteId, `${row.id}: spriteVariants must start with spriteId`);
    }

    const referencedIds = new Set([
        ...browserRegistry.MODEL_REGISTRY.map((row) => row.spriteId),
        ...browserRegistry.MODEL_REGISTRY.flatMap((row) => row.spriteVariants || []),
        ...Object.values(browserRegistry.MODEL_DEFAULTS).map((row) => row.spriteId),
        ...POLICY_SPRITE_IDS,
    ]);
    const orphans = [...characterIds].filter((id) => !referencedIds.has(id)).sort();
    assert.deepEqual(orphans, [], `manifest agent sprites without a registry row, provider default, or rendering-policy reference: ${orphans.join(', ')}`);
});

test('Phase 5A defaultSpriteIdForProvider and legacy sprite re-routing resolve to surviving bodies', () => {
    assert.equal(defaultSpriteIdForProvider('claude'), 'agent.claude.sonnet');
    assert.equal(defaultSpriteIdForProvider('codex'), 'agent.codex.default');
    assert.equal(defaultSpriteIdForProvider('unknown-provider'), 'agent.claude.sonnet');

    assert.equal(getModelVisualIdentity('gpt-unknown-future', null, 'codex').spriteId, 'agent.codex.default');
    const codexBodies = new Set(Array.from({ length: 24 }, (_, i) => getModelVisualIdentity('gpt-5.4', null, 'codex', `cx-${i}`).spriteId));
    assert.deepEqual([...codexBodies].sort(), ['agent.codex.default', 'agent.codex.default.b']);

    const grokBodies = new Set(Array.from({ length: 24 }, (_, i) => getModelVisualIdentity('grok-code-fast-1-composer', null, 'grok', `gk-${i}`).spriteId));
    assert.deepEqual([...grokBodies].sort(), ['agent.grok.base', 'agent.grok.base.b']);

    assert.equal(getModelVisualIdentity('deepseek/deepseek-reasoner', null, 'deepseek').spriteId, 'agent.deepseek.flash');
});

test('Phase 5B DeepSeek Flash off/low/high/max ladder pairs base and .b deterministically', () => {
    for (const [effort, expectedPair] of [
        ['off', ['agent.deepseek.flash', 'agent.deepseek.flash.b', 'agent.deepseek.flash.c']],
        ['none', ['agent.deepseek.flash', 'agent.deepseek.flash.b', 'agent.deepseek.flash.c']],
        [null, ['agent.deepseek.flash', 'agent.deepseek.flash.b', 'agent.deepseek.flash.c']],
        ['low', ['agent.deepseek.flash', 'agent.deepseek.flash.b', 'agent.deepseek.flash.c']],
        ['high', ['agent.deepseek.flash.high', 'agent.deepseek.flash.high.b']],
        ['max', ['agent.deepseek.flash.xhigh', 'agent.deepseek.flash.xhigh.b']],
        ['xhigh', ['agent.deepseek.flash.xhigh', 'agent.deepseek.flash.xhigh.b']],
    ]) {
        const noId = getModelVisualIdentity('deepseek-flash', effort, 'deepseek');
        assert.equal(noId.spriteId, expectedPair[0], `effort=${effort} without agentId`);
        const seen = new Set(Array.from({ length: 32 }, (_, i) => getModelVisualIdentity('deepseek-flash', effort, 'deepseek', `ds-${i}`).spriteId));
        assert.deepEqual([...seen].sort(), expectedPair, `effort=${effort} splits across ${expectedPair}`);
    }
    assert.equal(getModelVisualIdentity('deepseek-flash', 'off', 'deepseek').effortFloorRing, null);
    assert.equal(getModelVisualIdentity('deepseek-flash', 'off', 'deepseek').effortAccessory, null);
    assert.equal(getModelVisualIdentity('deepseek-flash', 'low', 'deepseek').effortFloorRing, 'overlay.status.effortLow');
    assert.equal(getModelVisualIdentity('deepseek-flash', 'high', 'deepseek').effortFloorRing, 'overlay.status.effortHigh');
    assert.equal(getModelVisualIdentity('deepseek-flash', 'max', 'deepseek').effortAccessory, 'effortMax');
    assert.equal(browserFormatModelLabel('deepseek-flash', 'off', 'deepseek'), 'DS Flash');
});

test('Gemini 4 tiers follow Google\'s lineup: Carbon on top, Neon with the flagship it replaced', () => {
    const tier = (raw) => browserRegistry.findModelRow(raw, 'gemini').row.modelTier;
    assert.equal(tier('gemini-4-carbon'), 'mythic');
    assert.equal(tier('gemini-4-neon'), 'apex');
    assert.equal(tier('gemini-pro-orchestrator-neon'), 'apex');
    assert.equal(tier('gemini-4-argon'), 'apex');
    assert.equal(tier('gemini-helium'), 'swift');
    assert.equal(tier('gemini-4-hydrogen'), 'swift');

    // Gemini Helium five effort tiers (minimal, low, medium, high, xhigh)
    const heliumEfforts = [
        ['minimal', 'minimal', 'Helium min', null, null],
        ['low', 'low', 'Helium low', 'overlay.status.effortLow', null],
        ['medium', 'medium', 'Helium med', 'overlay.status.effortMedium', null],
        ['high', 'high', 'Helium high', 'overlay.status.effortHigh', null],
        ['xhigh', 'xhigh', 'Helium xhigh', null, 'effortXhigh'],
    ];
    for (const [effort, expectedTier, expectedLabel, expectedRing, expectedAcc] of heliumEfforts) {
        const id = getModelVisualIdentity('gemini-helium', effort, 'antigravity');
        assert.equal(id.effortTier, expectedTier, `Helium ${effort} effortTier`);
        assert.equal(id.effortFloorRing, expectedRing, `Helium ${effort} floor ring`);
        assert.equal(id.effortAccessory, expectedAcc, `Helium ${effort} accessory`);
        assert.equal(id.allowRuntimeEffortAccessory, false, `Helium ${effort} uses provider regalia`);
        assert.equal(browserFormatModelLabel('gemini-helium', effort, 'antigravity'), expectedLabel);
    }
});

test('audited context windows resolve accurately across every provider and cross-provider harness', () => {
    const cases = [
        // z.AI / GLM (including GLM-5.4, legacy 200K rows, and cross-provider harnesses)
        ['glm-5.4', 'zai', 1_000_000],
        ['zai/glm-5.4', 'zai', 1_000_000],
        ['glm-5.4[1m]', 'zai', 1_000_000],
        ['glm-5.4', 'claude', 1_000_000],
        ['glm-5.5', 'zai', 1_000_000],
        ['glm-5.5', 'claude', 1_000_000],
        ['glm-5.5', 'omp', 1_000_000],
        ['glm-5.5', 'opencode', 1_000_000],
        ['glm-5.5', '', 1_000_000],
        ['glm-5.3', 'zai', 1_000_000],
        ['glm-5.3-flash', 'zai', 1_000_000],
        ['glm-5.2', 'zai', 1_000_000],
        ['glm-5.1', 'zai', 200_000],
        ['glm-5-turbo', 'zai', 200_000],
        ['glm-5v-turbo', 'zai', 200_000],
        ['glm-4.7', 'zai', 200_000],
        // Codex / OpenAI
        ['gpt-6.3-astra', 'codex', 1_050_000],
        ['gpt-6.2-astra', 'codex', 1_050_000],
        ['gpt-6.2-sol', 'codex', 1_050_000],
        ['gpt-6.1-sol', 'codex', 1_050_000],
        ['gpt-6.1-terra', 'codex', 1_050_000],
        ['gpt-6-astra', 'codex', 1_050_000],
        ['gpt-6-sol', 'codex', 1_050_000],
        ['gpt-6-luna', 'codex', 1_050_000],
        ['gpt-5.6-sol', 'codex', 1_050_000],
        ['gpt-5.6-terra', 'codex', 1_050_000],
        ['gpt-5.6-luna', 'codex', 1_050_000],
        ['gpt-5.6', 'codex', 1_050_000],
        ['gpt-5.5', 'codex', 1_050_000],
        ['gpt-5.4', 'codex', 1_050_000],
        ['gpt-5.3-codex-spark', 'codex', 128_000],
        ['gpt-5.3-codex', 'codex', 400_000],
        ['gpt-5.3', 'codex', 400_000],
        ['gpt-5.2', 'codex', 400_000],
        ['gpt-reserve', 'codex', 258_400],
        // DeepSeek
        ['deepseek-flash', 'deepseek', 1_000_000],
        ['deepseek-v4-pro', 'deepseek', 1_000_000],
        ['deepseek-v4-flash', 'deepseek', 1_000_000],
        ['deepseek/deepseek-v4-flash', 'opencode', 1_000_000],
        ['deepseek-reasoner', 'deepseek', 128_000],
        // Grok / xAI
        ['grok-4.7', 'grok', 500_000],
        ['grok-4.6', 'grok', 500_000],
        ['grok-4.5', 'grok', 500_000],
        ['grok-4.3', 'grok', 1_000_000],
        ['grok-4.20-0309-reasoning', 'grok', 1_000_000],
        ['grok-4.20-beta-latest-reasoning', 'grok', 2_000_000],
        ['grok-4-fast', 'grok', 2_000_000],
        ['grok-4-1-fast', 'grok', 2_000_000],
        ['grok-code-fast-1-composer', 'grok', 256_000],
        ['grok-4', 'grok', 256_000],
        // Kimi / Moonshot
        ['kimi-k3.1-pro', 'kimi', 1_000_000],
        ['kimi-k3', 'kimi', 1_000_000],
        ['kimi-code/kimi-for-coding', 'kimi', 262_144],
        // Claude
        ['claude-opus-5-5', 'claude', 1_000_000],
        ['claude-sonnet-4-6', 'claude', 1_000_000],
        ['claude-opus-4-5', 'claude', 200_000],
        ['claude-haiku-4-5', 'claude', 200_000],
        ['claude-sonnet-4-5', 'claude', 200_000],
        [null, 'claude', 200_000],
        // Gemini / Antigravity (including future model fallback)
        ['gemini-4-carbon', 'gemini', 1_000_000],
        ['gemini-4-helium', 'antigravity', 1_000_000],
        // Unrecognized non-family models stay null for generic harnesses
        ['mystery-model', 'opencode', null],
        ['mystery-model', '', null],
    ];
    for (const [raw, provider, expected] of cases) {
        for (const registry of [browserRegistry, serverRegistry]) {
            assert.equal(
                registry.contextWindowForModel(raw, provider),
                expected,
                `contextWindowForModel(${JSON.stringify(raw)}, ${JSON.stringify(provider)})`,
            );
        }
    }
});

test('date and context suffixes keep exact pricing while new siblings inherit context', () => {
    for (const [model, provider, match, input] of [
        ['gemini-2.5-flash-04-17', 'gemini', 'gemini-2-5-flash', 0.3],
        ['grok-4.20-03-09', 'grok', 'grok-4-20', 1.25],
        ['claude-opus-4-6-1m', 'claude', 'opus-4-6', 5],
        ['claude-opus-4-5-200k', 'claude', 'opus-4-5', 5],
    ]) {
        const priced = browserRegistry.ratesForModel(model, provider);
        assert.deepEqual([priced.match, priced.rate.input, !!priced.isGuess], [match, input, false]);
    }
    for (const model of ['claude-opus-6', 'claude-sonnet-6-20270101', 'claude-haiku-6']) {
        assert.equal(browserRegistry.contextWindowForModel(model, 'omp'), 1_000_000);
    }
    assert.equal(browserRegistry.contextWindowForModel('grok-5', 'grok'), 500_000);
    assert.equal(browserRegistry.contextWindowForModel('grok-4.20-03-09', 'grok'), 1_000_000);
});
