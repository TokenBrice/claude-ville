const { MODEL_REVISION, ratesForModel } = require('../src/config/models.generated.js');
const { formatModelLabel, getModelVisualIdentity } = require('../src/presentation/shared/ModelVisualIdentity.js');

const DEFAULT_TOKEN_USAGE = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreate: 0,
  cacheWrite: 0,
  totalInput: 0,
  totalOutput: 0,
  reasoningTokens: 0,
  reasoningInOutput: false,
});

const FIELD_ALIASES = Object.freeze({
  input: ['input', 'totalInput', 'input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens', 'total_input_tokens', 'total_input'],
  output: ['output', 'totalOutput', 'output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens', 'total_output_tokens', 'total_output'],
  cacheRead: ['cacheRead', 'cached_input_tokens', 'cache_read_input_tokens', 'cacheReadInputTokens', 'cache_read'],
  cacheCreate: ['cacheCreate', 'cacheWrite', 'cache_write', 'cacheCreationInputTokens', 'cache_creation_input_tokens', 'cache_create_tokens'],
  totalInput: ['totalInput', 'total_input', 'total_input_tokens', 'input'],
  totalOutput: ['totalOutput', 'total_output', 'total_output_tokens', 'output'],
  cacheWrite: ['cacheWrite', 'cache_write'],
  reasoningTokens: ['reasoningTokens', 'reasoning', 'reasoning_tokens', 'reasoning_output_tokens', 'reasoningOutputTokens', 'tokens_reasoning'],
});

function normalizeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function coerceTokenField(raw, candidates) {
  for (const candidate of candidates) {
    if (raw[candidate] !== undefined && raw[candidate] !== null) {
      return normalizeNumber(raw[candidate]);
    }
  }
  return 0;
}

function isLikelyNormalized(raw) {
  if (!raw || typeof raw !== 'object') return false;
  return ['input', 'output', 'cacheRead', 'cacheCreate'].every((key) => Number.isFinite(Number(raw[key])));
}

function normalizeTokenUsage(raw = null) {
  const has = keys => keys.some(key => raw?.[key] != null && raw[key] !== ''
    && typeof raw[key] !== 'boolean' && Number.isFinite(Number(raw[key])) && Number(raw[key]) >= 0);
  const availability = ['observed', 'partial', 'unavailable'].includes(raw?.availability) ? raw.availability
    : has(FIELD_ALIASES.input) && has(FIELD_ALIASES.output) ? 'observed'
      : ['input', 'output', 'cacheRead', 'cacheCreate'].some(field => has(FIELD_ALIASES[field])) ? 'partial' : 'unavailable';
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_TOKEN_USAGE, availability };
  if (isLikelyNormalized(raw)) {
    return {
      availability,
      input: normalizeNumber(raw.input),
      output: normalizeNumber(raw.output),
      cacheRead: normalizeNumber(raw.cacheRead),
      cacheCreate: normalizeNumber(raw.cacheCreate ?? raw.cacheWrite),
      cacheWrite: normalizeNumber(raw.cacheWrite ?? raw.cache_create ?? raw.cacheCreate),
      totalInput: normalizeNumber(raw.totalInput ?? raw.input),
      totalOutput: normalizeNumber(raw.totalOutput ?? raw.output),
      reasoningTokens: normalizeNumber(raw.reasoningTokens ?? raw.reasoning),
      reasoningInOutput: raw.reasoningInOutput === true,
    };
  }

  const input = coerceTokenField(raw, FIELD_ALIASES.input);
  const output = coerceTokenField(raw, FIELD_ALIASES.output);
  const cacheRead = coerceTokenField(raw, FIELD_ALIASES.cacheRead);
  const cacheCreate = coerceTokenField(raw, FIELD_ALIASES.cacheCreate);
  return {
    availability,
    input,
    output,
    cacheRead,
    cacheCreate,
    cacheWrite: coerceTokenField(raw, FIELD_ALIASES.cacheWrite) || cacheCreate,
    totalInput: coerceTokenField(raw, FIELD_ALIASES.totalInput) || input,
    totalOutput: coerceTokenField(raw, FIELD_ALIASES.totalOutput) || output,
    reasoningTokens: coerceTokenField(raw, FIELD_ALIASES.reasoningTokens),
    reasoningInOutput: raw.reasoningInOutput === true,
  };
}

function estimateCost(rawUsage, model, provider) {
  const usage = normalizeTokenUsage(rawUsage);
  const { rate, match, isDefault, isGuess } = ratesForModel(model, provider);
  // Reasoning tokens are billed at the output rate. Skip them when the
  // provider already counts them inside output (e.g. Codex) to avoid
  // double pricing.
  const longWrites = provider === 'claude'
    ? normalizeNumber(rawUsage?.cacheCreate1h ?? rawUsage?.cache_creation?.ephemeral_1h_input_tokens) : 0;
  const billableReasoning = usage.reasoningInOutput ? 0 : usage.reasoningTokens;
  return {
    availability: usage.availability,
    usd: !rate || usage.availability === 'unavailable' ? null : (
      usage.input * rate.input +
      (usage.output + billableReasoning) * rate.output +
      usage.cacheRead * rate.cacheRead +
      (usage.cacheCreate - longWrites) * rate.cacheCreate + longWrites * 2 * rate.input
    ) / 1000000,
    rateMatch: match || null,
    unknownModel: !rate || isDefault || isGuess === true,
  };
}

function modelIdentity(model, effort, provider = '') {
  const identity = getModelVisualIdentity(model, effort, provider);
  return {
    shortLabel: identity.shortLabel,
    effortTier: identity.effortTier,
    // The API uses the base body for known models and leaves unknown sprites for the client to resolve.
    spriteId: identity.family ? identity.spriteId : null,
    color: identity.minimapColor ?? '#64748b',
  };
}

function estimateByModel(usage, model, provider) {
  if (!usage?.byModel || usage.availability === 'unavailable') return null;
  const parts = Object.entries(usage.byModel);
  if (!parts.length) return null;

  const remaining = normalizeTokenUsage(usage);
  const fields = ['input', 'output', 'cacheRead', 'cacheCreate', 'reasoningTokens'];
  let inconsistent = false;
  const estimates = parts.map(([name, part]) => {
    const normalized = normalizeTokenUsage(part);
    for (const field of fields) {
      remaining[field] -= normalized[field];
      if (normalized[field] < 0 || remaining[field] < 0) inconsistent = true;
    }
    return estimateCost({
      ...part,
      reasoningInOutput: part?.reasoningInOutput ?? usage.reasoningInOutput,
    }, name, provider);
  });
  if (inconsistent) {
    return { usd: null, availability: 'unavailable', rateMatch: null, unknownModel: estimates.some(row => row.unknownModel) };
  }

  // Older Codex records can contribute to the thread total without naming
  // a model. Only the unattributed remainder uses the session's rate.
  if (remaining.reasoningInOutput) remaining.reasoningTokens = 0;
  if (remaining.availability !== 'unavailable' && fields.some(field => remaining[field] > 0)) {
    estimates.push(estimateCost(remaining, model, provider));
  }

  const unknownModel = estimates.some(row => row.unknownModel);
  const unavailable = unknownModel || estimates.some(row => row.usd == null);
  const partial = usage.availability === 'partial' || estimates.some(row => row.availability === 'partial');
  return {
    usd: unavailable ? null : estimates.reduce((sum, row) => sum + row.usd, 0),
    availability: unavailable ? 'unavailable' : partial ? 'partial' : 'observed',
    rateMatch: estimates.every(row => row.rateMatch === estimates[0].rateMatch) ? estimates[0].rateMatch : null,
    unknownModel,
  };
}

function sessionCost(session) {
  // Provider and mixed totals may already span multiple models. Preserve
  // their attribution instead of attaching the final model's rate to them.
  const { cost } = session;
  if (['provider', 'mixed'].includes(cost?.source) && cost.usd != null
    && Number.isFinite(Number(cost.usd)) && Number(cost.usd) >= 0) return cost;

  // A previous decoration is not an explicit price. Recompute after a push
  // supplies missing usage or a provider switches models.
  const usage = session.tokenUsage ?? session.tokens ?? session.usage;
  const breakdown = estimateByModel(usage, session.model, session.provider);
  const estimate = breakdown ?? estimateCost(usage, session.model, session.provider);
  // The adapter can price individual requests at different context tiers.
  // Keep that provenance across repeated normalization and push folds.
  const adapterUsd = cost?.estimateSource === 'adapter' ? cost.usd
    : cost?.source === 'estimate' ? null : session.estimatedCost;
  const explicit = adapterUsd == null ? NaN : Number(adapterUsd);
  const hasExplicit = (!breakdown || breakdown.usd != null) && !estimate.unknownModel && Number.isFinite(explicit)
    && (explicit > 0 || (explicit === 0 && estimate.usd === 0));
  const usd = hasExplicit ? explicit : estimate.unknownModel ? null : estimate.usd;
  return {
    usd,
    availability: usd == null ? 'unavailable' : hasExplicit ? cost?.availability || 'observed' : estimate.availability,
    source: 'estimate',
    ...(hasExplicit ? { estimateSource: 'adapter' } : {}),
    rateMatch: estimate.rateMatch,
    rateRevision: MODEL_REVISION,
    unknownModel: estimate.unknownModel,
  };
}

function decorateSessionPresentation(session) {
  const effort = session.reasoningEffort || session.effort;
  const identity = modelIdentity(session.model, effort, session.provider);
  const cost = sessionCost(session);
  return {
    ...session,
    estimatedCost: cost.usd == null ? null : Number(cost.usd),
    cost,
    displayModel: session.displayModel || formatModelLabel(session.model, effort, session.provider),
    modelColor: session.modelColor || identity.color,
    spriteId: session.spriteId || identity.spriteId,
  };
}

module.exports = {
  decorateSessionPresentation,
  estimateCost,
  formatModelLabel,
  modelIdentity,
  ratesForModel,
};
