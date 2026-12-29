import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

import {
  MODEL_DEFAULTS,
  MODEL_REGISTRY,
  MODEL_REVISION,
} from '../../claudeville/src/config/models.generated.js';
import { TokenUsage } from '../../claudeville/src/domain/value-objects/TokenUsage.js';

const registryProviderForPricingTable = { openai: 'codex' };
const pricing = Object.fromEntries(
  Object.entries(MODEL_DEFAULTS).map(([provider, defaults]) => [defaults.pricingKey || provider, {
    default: defaults.pricing,
    rates: MODEL_REGISTRY
      .filter(row => row.provider === (registryProviderForPricingTable[provider] || provider))
      .flatMap(row => row.match.map(match => ({ match, ...row.pricing }))),
  }]),
);
pricing.revision = MODEL_REVISION;

const require = createRequire(import.meta.url);
const {
  decorateSessionPresentation,
  estimateCost: estimateServerCost,
  ratesForModel,
} = require('../../claudeville/adapters/sessionPresentation.js');

const ADAPTER_FIXTURE_MODELS = [
  { adapter: 'Claude', provider: 'claude', model: 'claude-sonnet-4-5' },
  { adapter: 'Codex', provider: 'codex', model: 'gpt-5' },
  { adapter: 'Gemini', provider: 'gemini', model: 'gemini-2.5-flash' },
  { adapter: 'Grok', provider: 'grok', model: 'grok-4.5' },
  { adapter: 'Kimi', provider: 'kimi', model: 'kimi-code/kimi-for-coding' },
  { adapter: 'OpenCode', provider: 'opencode', model: 'deepseek/deepseek-v4-pro' },
  { adapter: 'OMP', provider: 'omp', model: 'openai-codex/gpt-5.6-luna' },
  { adapter: 'OMP', provider: 'omp', model: 'zai/glm-5.3-flash' },
  { adapter: 'OMP', provider: 'omp', model: 'glm-5.3' },
  { adapter: 'Antigravity', provider: 'antigravity', model: 'gemini-pro-orchestrator-carbon' },
  { adapter: 'Antigravity', provider: 'antigravity', model: 'gemini-pro-orchestrator-argon' },
  { adapter: 'Antigravity', provider: 'antigravity', model: 'gemini-pro-orchestrator-neon' },
  { adapter: 'Antigravity', provider: 'antigravity', model: 'orchestrator-neon' },
  { adapter: 'Antigravity', provider: 'antigravity', model: 'gemini-flash-worker-agy' },
  { adapter: 'Antigravity', provider: 'antigravity', model: 'gemini-4-carbon' },
  { adapter: 'Antigravity', provider: 'antigravity', model: 'gemini-4-carbon-high' },
  { adapter: 'Antigravity', provider: 'antigravity', model: 'gemini-4-argon' },
  { adapter: 'Antigravity', provider: 'antigravity', model: 'gemini-4-neon' },
  { adapter: 'Antigravity', provider: 'antigravity', model: 'gemini-helium' },
  { adapter: 'Antigravity', provider: 'antigravity', model: 'gemini-helium-minimal' },
  { adapter: 'Antigravity', provider: 'antigravity', model: 'gemini-4-hydrogen' },
  { adapter: 'Antigravity', provider: 'antigravity', model: 'gemini-3.8-flash' },
];

const LIVE_MODELS = [
  { provider: 'claude', model: 'claude-fable-5-1' },
  { provider: 'claude', model: 'claude-fable-5' },
  { provider: 'claude', model: 'claude-opus-5' },
  { provider: 'claude', model: 'claude-sonnet-5' },
  { provider: 'claude', model: 'claude-haiku-4-5-20251001' },
  { provider: 'codex', model: 'gpt-5.6-sol' },
  { provider: 'codex', model: 'gpt-5.6-luna' },
];

const SAMPLE_USAGE = {
  input: 1_000_000,
  output: 100_000,
  cacheRead: 250_000,
  cacheCreate: 50_000,
};

test('fixture and maintained live model ids select concrete pricing rates', () => {
  for (const entry of [...ADAPTER_FIXTURE_MODELS, ...LIVE_MODELS]) {
    const server = estimateServerCost(SAMPLE_USAGE, entry.model, entry.provider);
    const browser = TokenUsage.estimateCost(SAMPLE_USAGE, entry.model, entry.provider);
    assert.equal(server.unknownModel, false, `${entry.adapter || 'live'} model "${entry.model}" used a default rate`);
    assert.equal(browser.unknownModel, false, `${entry.adapter || 'live'} browser model "${entry.model}" used a default rate`);
  }
});

test('the Claude server estimate prices five-minute and one-hour cache writes separately', () => {
  const raw = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000 };
  const model = 'claude-fable-5-1';
  const { rate } = ratesForModel(model, 'claude');
  assert.equal(estimateServerCost(raw, model, 'claude').usd, rate.cacheCreate);
  assert.equal(TokenUsage.estimateCost(raw, model, 'claude').usd, rate.cacheCreate);
  raw.cache_creation = { ephemeral_5m_input_tokens: 750_000, ephemeral_1h_input_tokens: 250_000 };
  const expected = 0.75 * rate.cacheCreate + 0.25 * 2 * rate.input;
  assert.equal(estimateServerCost(raw, model, 'claude').usd, expected);
  assert.equal(TokenUsage.estimateCost(raw, model, 'claude').usd, expected);
  // Reasoning-only usage is partial in both browser and server normalization.
  const reasoningOnly = { reasoning_tokens: 42 };
  assert.equal(estimateServerCost(reasoningOnly, model, 'claude').availability, 'partial');
  assert.equal(TokenUsage.estimateCost(reasoningOnly, model, 'claude').availability, 'partial');
});

test('unknown Claude ids disclose use of the default rate', () => {
  const server = estimateServerCost(SAMPLE_USAGE, 'claude-zeta-9', 'claude');
  const browser = TokenUsage.estimateCost(SAMPLE_USAGE, 'claude-zeta-9', 'claude');
  assert.equal(server.unknownModel, true);
  assert.equal(browser.unknownModel, true);
  assert.equal(server.rateMatch, 'default:claude');
  assert.equal(browser.rateMatch, 'default:claude');
});

test('a version newer than its matched row discloses that the rate is a guess', () => {
  const unknown = (model, provider) => {
    const server = estimateServerCost(SAMPLE_USAGE, model, provider).unknownModel;
    assert.equal(TokenUsage.estimateCost(SAMPLE_USAGE, model, provider).unknownModel, server, model);
    return server;
  };
  for (const [model, provider] of [
    ['claude-opus-5-9', 'claude'], ['anthropic/claude-sonnet-5.9-20270101', 'claude'], ['claude-opus-7', 'claude'],
    ['gpt-5.9', 'codex'], ['kimi-k3.2', 'kimi'],
  ]) assert.equal(unknown(model, provider), true, model);
  for (const [model, provider] of [
    ['claude-opus-5-20260401', 'claude'], ['claude-opus-5-6[1m]', 'claude'], ['claude-opus-4-1-20250805', 'claude'],
    ['claude-opus-4-20250514', 'claude'], ['claude-3-5-haiku-20241022', 'claude'], ['gpt-5.1', 'codex'],
    ['grok-4.20-0309-reasoning', 'grok'], ['grok-4', 'grok'], ['glm-5.4[1m]', 'zai'],
  ]) assert.equal(unknown(model, provider), false, model);
});

test('unregistered OMP and OpenCode models have usage without a cost estimate', () => {
  for (const session of [
    { provider: 'omp', model: 'openrouter/qwen/qwen3-coder', tokenUsage: { input: 1200, output: 300 } },
    { provider: 'opencode', model: 'mistral/devstral-2', tokenUsage: { input: 500, output: 100 } },
  ]) {
    const { cost, estimatedCost } = decorateSessionPresentation(session);
    assert.equal(estimatedCost, null);
    assert.deepEqual(cost, {
      usd: null,
      availability: 'unavailable',
      source: 'estimate',
      rateMatch: ratesForModel(session.model, session.provider).match || null,
      rateRevision: MODEL_REVISION,
      unknownModel: true,
    });
    const browser = TokenUsage.estimateCost(session.tokenUsage, session.model, session.provider);
    assert.deepEqual(
      { usd: browser.usd, availability: browser.availability, rateMatch: browser.rateMatch, unknownModel: browser.unknownModel },
      { usd: null, availability: 'observed', rateMatch: cost.rateMatch, unknownModel: true },
    );
  }
});

test('server and browser estimates agree on cost provenance', () => {
  const providerForTable = {
    claude: 'claude',
    openai: 'codex',
    kimi: 'kimi',
    deepseek: 'deepseek',
    zai: 'zai',
    grok: 'grok',
    gemini: 'gemini',
  };

  for (const [tableName, table] of Object.entries(pricing)) {
    if (tableName === 'revision') continue;
    const provider = providerForTable[tableName];
    assert.ok(provider, `missing provider mapping for ${tableName}`);
    for (const model of [...table.rates.map((rate) => rate.match), `__r2_02_unknown_${tableName}__`]) {
      const server = estimateServerCost(SAMPLE_USAGE, model, provider);
      const browser = TokenUsage.estimateCost(SAMPLE_USAGE, model, provider);
      assert.deepEqual(
        { availability: browser.availability, usd: browser.usd, rateMatch: browser.rateMatch, unknownModel: browser.unknownModel },
        server,
        `${tableName} estimate differs between server and browser`,
      );
    }
  }
});

test('rate selection shape and session payload expose F1 provenance', () => {
  const selected = ratesForModel('claude-fable-5-1', 'claude');
  assert.equal(selected.match, 'fable-5-1');
  assert.equal(selected.isDefault, false);
  assert.equal(selected.rate.input, 10);
  assert.equal(selected.rate.cacheRead, 0.25);
  assert.equal(ratesForModel('claude-fable-5', 'claude').rate.cacheRead, 1);
  // OMP presents either the prefixed model_change string or the bare id from
  // later assistant messages; both must pin the flash row, not glm-5-3 or claude.
  for (const raw of ['zai/glm-5.3-flash', 'glm-5.3-flash']) {
    const glmFlash = ratesForModel(raw, 'omp');
    assert.equal(glmFlash.match, 'glm-5-3-flash', raw);
    assert.equal(glmFlash.isDefault, false, raw);
    assert.equal(glmFlash.rate.input, 0.15, raw);
    assert.equal(glmFlash.rate.output, 0.5, raw);
  }
  assert.equal(ratesForModel('glm-5.3', 'omp').match, 'glm-5-3');

  const session = decorateSessionPresentation({
    provider: 'claude',
    model: 'claude-fable-5-1',
    tokenUsage: SAMPLE_USAGE,
  });
  assert.equal(session.estimatedCost, session.cost.usd);
  assert.deepEqual(session.cost, {
    usd: 15.6875,
    availability: 'observed',
    source: 'estimate',
    rateMatch: 'fable-5-1',
    rateRevision: pricing.revision,
    unknownModel: false,
  });

  const providerCost = {
    usd: 12.34,
    source: 'provider',
    rateMatch: null,
    rateRevision: pricing.revision,
    unknownModel: false,
  };
  assert.equal(decorateSessionPresentation({
    provider: 'claude',
    model: 'claude-fable-5-1',
    estimatedCost: providerCost.usd,
    cost: providerCost,
  }).cost, providerCost);
});

test('redecorating a session reprices estimates but keeps a reported multi-model total intact', () => {
  const original = decorateSessionPresentation({ provider: 'claude', model: 'claude-fable-5-1', tokenUsage: SAMPLE_USAGE });
  const model = 'claude-haiku-4-5';
  const switched = decorateSessionPresentation({ ...original, model });
  assert.notEqual(switched.estimatedCost, original.estimatedCost);
  assert.equal(switched.estimatedCost, estimateServerCost(SAMPLE_USAGE, model, 'claude').usd);
  assert.equal(switched.cost.usd, switched.estimatedCost);
  const cost = { source: 'mixed', usd: 42, rateMatch: null, includesSubagents: true };
  const reported = decorateSessionPresentation({ ...switched, cost });
  assert.equal(reported.cost, cost);
  assert.equal(reported.estimatedCost, cost.usd);
});

test('session estimates use Codex per-model totals and include reasoning exactly once', () => {
  const byModel = {
    'gpt-5.4': { totalInput: 60, cacheRead: 40, totalOutput: 8, reasoningTokens: 2 },
    'gpt-6.3-astra': { totalInput: 120, cacheRead: 80, totalOutput: 16, reasoningTokens: 6 },
  };
  const tokenUsage = {
    totalInput: 180, cacheRead: 120, totalOutput: 24, reasoningTokens: 8,
    reasoningInOutput: true, byModel,
  };
  const session = { provider: 'codex', model: 'gpt-6.3-astra', tokenUsage, estimatedCost: 0 };
  const decorated = decorateSessionPresentation(session);
  const usd = Object.entries(byModel).reduce((sum, [model, usage]) =>
    sum + estimateServerCost({ ...usage, reasoningInOutput: true }, model, 'codex').usd, 0);
  assert.deepEqual(decorated.cost, {
    usd, availability: 'observed', source: 'estimate', rateMatch: null,
    rateRevision: MODEL_REVISION, unknownModel: false,
  });
  assert.equal(decorated.estimatedCost, usd);
  assert.deepEqual(decorateSessionPresentation({ ...decorated, model: 'gpt-5.4' }).cost, decorated.cost);
  assert.deepEqual(decorateSessionPresentation({
    ...decorated, model: 'unknown', tokenUsage: { ...tokenUsage, reasoningTokens: 10 },
  }).cost, decorated.cost);
  const partial = decorateSessionPresentation({
    ...decorated, tokenUsage: { ...tokenUsage, totalInput: 200, availability: 'partial' },
  });
  assert.equal(partial.cost.availability, 'partial');
  assert.equal(partial.estimatedCost, usd + estimateServerCost({ input: 20, output: 0 }, session.model, 'codex').usd);
  const fallback = decorateSessionPresentation({ ...decorated, tokenUsage: { ...tokenUsage, byModel: {} } });
  assert.equal(fallback.estimatedCost, estimateServerCost(tokenUsage, session.model, 'codex').usd);
});

test('unpriced model usage and missing usage cannot become observed zero-dollar estimates', () => {
  const zero = { input: 0, output: 0 };
  const session = { provider: 'codex', model: 'gpt-5.4', estimatedCost: 0 };
  for (const row of [
    { ...session, model: 'unknown', tokenUsage: zero },
    { ...session, tokenUsage: { byModel: { 'gpt-5.4': SAMPLE_USAGE, unknown: SAMPLE_USAGE } } },
    { ...session, tokenUsage: { ...zero, availability: 'unavailable' } },
    session,
  ]) {
    const { cost, estimatedCost } = decorateSessionPresentation(row);
    assert.equal(estimatedCost, null);
    assert.equal(cost.usd, null);
    assert.equal(cost.availability, 'unavailable');
    assert.equal(cost.rateRevision, MODEL_REVISION);
  }
  const observed = decorateSessionPresentation({ ...session, tokenUsage: zero });
  assert.equal(observed.cost.usd, 0);
  assert.equal(observed.cost.availability, 'observed');
});

test('adapter per-request pricing survives repeated decoration and serialization', () => {
  const model = 'claude-haiku-5-5';
  const tokenUsage = { input: 110_000, output: 1000, cacheRead: 0, cacheCreate: 0 };
  const estimatedCost = estimateServerCost(tokenUsage, model, 'claude').usd * 5;
  const first = decorateSessionPresentation({ provider: 'claude', model, tokenUsage, estimatedCost });
  assert.equal(first.cost.source, 'estimate');
  assert.equal(first.cost.estimateSource, 'adapter');
  assert.equal(first.cost.usd, estimatedCost);
  const next = decorateSessionPresentation(JSON.parse(JSON.stringify(first)));
  assert.deepEqual(next.cost, first.cost);
  assert.equal(next.estimatedCost, estimatedCost);
});

test('per-model totals that overrun any aggregate field cannot be billed', () => {
  const usage = { input: 40, output: 20, cacheRead: 10, cacheCreate: 4, reasoningTokens: 2 };
  for (const field of Object.keys(usage)) {
    const tokenUsage = { ...usage, reasoningInOutput: true, byModel: {
      'gpt-5.4': usage, 'gpt-6.3-astra': { input: 0, output: 0, [field]: 1 },
    } };
    const row = decorateSessionPresentation({ provider: 'codex', model: 'gpt-5.4', tokenUsage });
    assert.equal(row.estimatedCost, null, field);
    assert.equal(row.cost.availability, 'unavailable');
    assert.equal(decorateSessionPresentation(row).cost.usd, null);
  }
});
