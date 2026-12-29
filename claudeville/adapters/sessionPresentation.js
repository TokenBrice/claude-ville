const { MODEL_REVISION, ratesForModel } = require('../src/config/models.generated.js');
const { TokenUsage } = require('../src/domain/value-objects/TokenUsage.js');
const { formatModelLabel, getModelVisualIdentity } = require('../src/presentation/shared/ModelVisualIdentity.js');

function estimateCost(rawUsage, model, provider) {
  const { availability, usd, rateMatch, unknownModel } = TokenUsage.estimateCost(rawUsage, model, provider);
  return { availability, usd, rateMatch, unknownModel };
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

  const remaining = TokenUsage.normalize(usage);
  const fields = ['input', 'output', 'cacheRead', 'cacheCreate', 'reasoningTokens'];
  let inconsistent = false;
  const estimates = parts.map(([name, part]) => {
    const normalized = TokenUsage.normalize(part);
    for (const field of fields) {
      remaining[field] -= normalized[field];
      if (normalized[field] < 0 || remaining[field] < 0) inconsistent = true;
    }
    if (normalized.cacheCreate1h > 0) {
      remaining.cacheCreate1h = Math.max(0, remaining.cacheCreate1h - normalized.cacheCreate1h);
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
