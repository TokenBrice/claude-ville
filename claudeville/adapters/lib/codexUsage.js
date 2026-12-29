/**
 * Pure token usage folding, model cost calculation, and rate-limit / credit
 * balance helpers for the OpenAI Codex CLI adapter.
 */
const fs = require('fs');
const { normalizeCacheTokens, safeJsonParse } = require('../shared');
const { estimateCost } = require('../sessionPresentation');
const { parseTimestampMs } = require('./codexRollout');

const CODEX_TURN_CACHE_FIELD_MAP = Object.freeze({
  cacheRead: ['cached_input_tokens', 'cache_read_input_tokens', 'cacheReadInputTokens'],
  cacheCreate: ['cache_creation_input_tokens', 'cacheCreationInputTokens'],
});
const CODEX_TOTAL_CACHE_FIELD_MAP = Object.freeze({
  cacheRead: ['cached_input_tokens', 'cache_read_input_tokens', 'cacheReadInputTokens'],
  // Cumulative Codex token_count payloads have no cache-create field.
  cacheCreate: [],
});
const USAGE_FIELDS = ['totalInput', 'totalOutput', 'cacheRead', 'cacheCreate', 'reasoningTokens'];
const MAX_RATE_LIMIT_ACCOUNTS = 16;
const MAX_RATE_LIMITS_PER_ACCOUNT = 16;

// ─── Token usage & cost math ──────────────────────────────

function readUsageNumber(usage, keys, fallback = 0) {
  for (const key of keys) {
    const value = usage?.[key];
    if ((typeof value === 'number' || (typeof value === 'string' && value.trim()))
      && Number.isFinite(Number(value)) && Number(value) >= 0) return Number(value);
  }
  return fallback;
}

function usageTotals(usage, fields = CODEX_TURN_CACHE_FIELD_MAP) {
  const { cacheRead, cacheCreate } = normalizeCacheTokens(usage, fields);
  const input = readUsageNumber(usage, ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens', 'total_input_tokens'], null);
  const output = readUsageNumber(usage, ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens', 'total_output_tokens'], null);
  const reasoning = readUsageNumber(usage, ['reasoning_output_tokens', 'reasoningOutputTokens', 'reasoning_tokens'], null);
  const any = input !== null || output !== null || reasoning !== null
    || readUsageNumber(usage, fields.cacheRead, null) !== null || readUsageNumber(usage, fields.cacheCreate, null) !== null;
  return {
    totalInput: Math.max(0, input - cacheRead),
    totalOutput: output ?? 0,
    availability: input !== null && output !== null ? 'observed'
      : any ? 'partial' : 'unavailable',
    cacheRead, cacheCreate,
    reasoningTokens: reasoning ?? 0,
  };
}

function addUsage(total, usage) {
  if (total.availability === 'unavailable') total.availability = usage.availability;
  else if (usage.availability !== 'observed') total.availability = 'partial';
  for (const field of USAGE_FIELDS) total[field] += usage[field];
}

function foldUsage(state, entry) {
  const payload = entry?.payload;
  if (payload?.type === 'token_count' && payload.info?.total_token_usage) {
    const info = payload.info;
    state.count++;
    state.total = usageTotals(info.total_token_usage, CODEX_TOTAL_CACHE_FIELD_MAP);
    const last = readUsageNumber(info.last_token_usage, ['total_tokens', 'totalTokens', 'input_tokens', 'inputTokens']);
    state.max = info.model_context_window || 0;
    state.context = state.max ? Math.min(last, state.max) : last;
    return;
  }
  if ((entry?.type === 'token_usage_record' || payload?.type === 'token_usage_record') && payload?.thread_token_usage) {
    const total = usageTotals(payload.thread_token_usage, CODEX_TOTAL_CACHE_FIELD_MAP);
    const model = typeof payload.model === 'string' && payload.model.trim().slice(0, 128);
    if (model && (state.models.has(model) || state.models.size < 64)) {
      const usage = payload.usage ? usageTotals(payload.usage) : { ...total };
      if (!payload.usage && state.thread) {
        for (const field of USAGE_FIELDS) usage[field] = Math.max(0, usage[field] - state.thread[field]);
      }
      if (!state.models.has(model)) state.models.set(model, usageTotals());
      addUsage(state.models.get(model), usage);
    }
    state.thread = total;
    state.requests++;
    return;
  }
  const raw = payload?.usage || entry?.usage;
  if (!raw) return;
  const usage = usageTotals(raw);
  const missed = state.fallbackCount > 0 && state.fallback.availability === 'unavailable';
  addUsage(state.fallback, usage);
  if (missed && usage.availability !== 'unavailable') state.fallback.availability = 'partial';
  state.fallbackCount++;
  state.lastInput = usage.totalInput + usage.cacheRead + usage.cacheCreate;
}

function emptyUsageState() {
  return { fallback: usageTotals(), fallbackCount: 0, count: 0, requests: 0, models: new Map() };
}

function usageView(state, pending = false) {
  const observed = state.requests || state.count || state.fallbackCount;
  const totals = state.thread || state.total || state.fallback;
  return {
    ...totals,
    availability: pending && totals.availability === 'observed' ? 'partial' : totals.availability,
    contextWindow: state.context ?? state.lastInput ?? 0,
    contextWindowMax: state.max || 0,
    turnCount: totals.availability === 'unavailable' ? 0 : observed,
    reasoningInOutput: true,
    ...(state.models.size ? { byModel: Object.fromEntries(state.models) } : {}),
  };
}

// Long rollouts need older rows for counts and model attribution. Consume at
// most one byte window per poll, then only guarded appends. Until caught up,
// use the shared tail's cumulative reading and mark the breakdown partial.
function scanUsage(fd, start, size, state, skipping, maxTailBytes) {
  const bytes = Buffer.allocUnsafe(Math.min(maxTailBytes, size - start));
  if (fs.readSync(fd, bytes, 0, bytes.length, start) !== bytes.length) throw new Error('Short rollout read');
  const pending = start + bytes.length < size;
  const end = bytes.lastIndexOf(10) + 1;
  let offset = skipping ? bytes.indexOf(10) + 1 : 0;
  if (skipping && !offset) offset = end;
  while (offset < end) {
    const nl = bytes.indexOf(10, offset);
    const line = bytes.subarray(offset, nl < 0 ? end : nl);
    if (line.includes('"token_count"') || line.includes('"usage"') || line.includes('"token_usage_record"')) {
      foldUsage(state, safeJsonParse(line.toString('utf8')));
    }
    if (nl < 0) break;
    offset = nl + 1;
  }
  // Never commit a torn row. Include a valid unterminated final record
  // only in this view, so its newline cannot double the next poll's sum.
  const trailing = !pending && end < bytes.length && (!skipping || end)
    ? safeJsonParse(bytes.toString('utf8', end)) : null;
  return { size: start + (end || (pending ? bytes.length : 0)), skipping: !end && (pending || skipping), pending, trailing };
}

function modelCost(usage, model) {
  if (!usage.byModel || usage.availability !== 'observed') return null;
  const remaining = { ...usage };
  let usd = 0;
  for (const [name, part] of Object.entries(usage.byModel)) {
    for (const field of USAGE_FIELDS) {
      remaining[field] -= part[field];
      if (remaining[field] < 0) return null;
    }
    const estimate = estimateCost({ ...part, reasoningInOutput: true }, name, 'codex');
    if (estimate.usd == null) return null;
    usd += estimate.usd;
  }
  // Old records before a format change may carry no model.
  const rest = estimateCost(remaining, model, 'codex');
  return rest.usd == null ? null : usd + rest.usd;
}

// ─── Rate-limit & credit balance math (SV-6 / PV-7) ───────

function rateLimitWindow(window) {
  if (!window || typeof window !== 'object') return null;
  const usedPercent = Number(window.used_percent);
  if (window.used_percent === null || !Number.isFinite(usedPercent)) return null;
  const windowMinutes = Number(window.window_minutes);
  const resetsAt = Number(window.resets_at);
  return {
    usedPercent: Math.max(0, usedPercent),
    windowMinutes: Number.isFinite(windowMinutes) && windowMinutes > 0 ? windowMinutes : null,
    // Codex writes `resets_at` in epoch seconds.
    resetsAt: Number.isFinite(resetsAt) && resetsAt > 0 ? Math.round(resetsAt * 1000) : null,
  };
}

function rateLimitCredits(credits) {
  if (!credits || typeof credits !== 'object') return null;
  // `balance` is a decimal string ("2510.3272622500").
  const raw = credits.balance;
  const balance = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN;
  return {
    balance: Number.isFinite(balance) ? balance : null,
    hasCredits: typeof credits.has_credits === 'boolean' ? credits.has_credits : null,
    unlimited: typeof credits.unlimited === 'boolean' ? credits.unlimited : null,
  };
}

function creditBalanceDecimal(raw, balance) {
  if (balance === 0) return { units: 0n, exponent: 0 };
  const decimal = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;
  const [, sign, whole, fraction = '', exponent = '0'] = decimal.exec(String(raw).trim()) || decimal.exec(String(balance));
  return { units: BigInt(`${sign === '-' ? '-' : ''}${whole}${fraction}`), exponent: Number(exponent) - fraction.length };
}

function creditBalanceDifference(current, previous) {
  const exponent = Math.min(current.exponent, previous.exponent);
  const scale = reading => reading.units * 10n ** BigInt(reading.exponent - exponent);
  return { units: scale(current) - scale(previous), exponent };
}

function noteCreditReading(byLimit, limitId, { observedAt, credits, rawBalance }) {
  const balance = credits?.unlimited === true ? null : credits?.balance;
  if (balance == null && credits?.unlimited !== true) return;
  const readings = byLimit.get(limitId) || [];
  if (readings.length === 2 && observedAt < readings[1].observedAt) return;
  const decimal = balance === null ? null : creditBalanceDecimal(rawBalance, balance);
  const sameTime = readings.find(reading => reading.observedAt === observedAt);
  if (sameTime) {
    // A conflicting timestamp or unlimited reading breaks the comparison.
    if (!decimal || (sameTime.decimal && creditBalanceDifference(decimal, sameTime.decimal).units !== 0n)) {
      sameTime.decimal = null;
    }
    return;
  }
  readings.push({ observedAt, balance, decimal });
  readings.sort((a, b) => b.observedAt - a.observedAt);
  readings.length = Math.min(readings.length, 2);
  byLimit.delete(limitId);
  byLimit.set(limitId, readings);
  if (byLimit.size > MAX_RATE_LIMITS_PER_ACCOUNT) byLimit.delete(byLimit.keys().next().value);
}

function noteCodexRateLimitsInStore(rateLimitsByAccount, accountId, entries) {
  const key = typeof accountId === 'string' ? accountId.trim() : '';
  const account = rateLimitsByAccount.get(key) || { latest: null, limitId: null, byLimit: new Map() };
  const previous = account.latest;
  for (const entry of entries) {
    const payload = entry?.payload;
    if (payload?.type !== 'token_count') continue;
    const limits = payload.rate_limits;
    if (!limits || typeof limits !== 'object') continue;
    const observedAt = parseTimestampMs(entry.timestamp);
    if (!observedAt) continue;
    const limitId = typeof limits.limit_id === 'string' ? limits.limit_id.trim() : '';
    const credits = rateLimitCredits(limits.credits);
    if (key && limitId) noteCreditReading(account.byLimit, limitId, { observedAt, credits, rawBalance: limits.credits?.balance });
    if ((previous && observedAt <= previous.observedAt) || (account.latest && observedAt < account.latest.observedAt)) continue;
    const reached = limits.rate_limit_reached_type;
    account.limitId = limitId;
    account.latest = {
      observedAt,
      primary: rateLimitWindow(limits.primary),
      secondary: rateLimitWindow(limits.secondary),
      credits,
      reached: reached !== null && reached !== undefined && reached !== false && reached !== '',
    };
  }
  if (account.latest === previous) return;
  rateLimitsByAccount.delete(key);
  rateLimitsByAccount.set(key, account);
  if (rateLimitsByAccount.size > MAX_RATE_LIMIT_ACCOUNTS) {
    rateLimitsByAccount.delete(rateLimitsByAccount.keys().next().value);
  }
}

function latestCodexRateLimitsFromStore(rateLimitsByAccount) {
  let latest = null;
  for (const account of rateLimitsByAccount.values()) {
    if (!latest || account.latest.observedAt > latest.latest.observedAt) latest = account;
  }
  if (!latest) return null;
  const observation = latest.latest;
  const [current, previous] = latest.byLimit.get(latest.limitId) || [];
  if (current?.observedAt !== observation.observedAt || !current.decimal
    || current.balance !== observation.credits?.balance || !previous?.decimal) return observation;
  // Subtract at the source precision before converting the result to a wire number.
  const { units, exponent } = creditBalanceDifference(current.decimal, previous.decimal);
  return {
    ...observation,
    creditChange: { delta: Number(`${units}e${exponent}`), intervalMs: current.observedAt - previous.observedAt },
  };
}

module.exports = {
  foldUsage,
  emptyUsageState,
  usageView,
  scanUsage,
  modelCost,
  noteCodexRateLimitsInStore,
  latestCodexRateLimitsFromStore,
};
