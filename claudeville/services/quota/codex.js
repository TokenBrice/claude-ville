const { QUOTA_MAX_STALE_MS } = require('./channel');

/**
 * `/api/usage.codex` from the newest observation (see `noteCodexRateLimits`
 * in `adapters/codex.js`), or null when no rollout carried `rate_limits`.
 *
 * The reported window is the binding one: the highest `used_percent` among
 * the windows that have not reset since they were observed. A window past its
 * `resetsAt` no longer describes the account, so its use is unknown (null),
 * never 0 %. Per user decision Q3, `limitReached` is true at 100 % (Codex keeps
 * working on paid credits there) or whenever `rate_limit_reached_type` is set.
 * It is for account surfaces only and never changes a session's status.
 */
function codexQuotaFromObservation(observation, now = Date.now()) {
  if (!observation || !Number.isFinite(observation.observedAt)) return null;
  const windows = [observation.primary, observation.secondary].filter(Boolean);
  const current = windows.filter(window => !(window.resetsAt !== null && window.resetsAt <= now));
  const highest = list => list.reduce((best, window) => (!best || window.usedPercent > best.usedPercent ? window : best), null);
  const binding = highest(current);
  // A reached type belongs to the original binding window. Once it
  // resets, the flag cannot transfer to the next most-used window.
  const original = highest(windows);
  const reached = observation.reached === true && (!original || current.includes(original));
  const shape = binding || original;
  const allReset = windows.length > 0 && current.length === 0;
  const toCodexWindow = (window) => (window ? {
    usedPercent: window.usedPercent,
    limitReached: window.usedPercent >= 100 || (reached && window === original),
    windowMinutes: window.windowMinutes,
    resetsAt: window.resetsAt,
  } : null);
  const isCurrent = (window) => Boolean(window) && current.includes(window);
  const weeklyCandidates = current.filter(window => Number.isFinite(window.windowMinutes) && window.windowMinutes >= 1440);
  const fiveHourCandidates = current.filter(window => Number.isFinite(window.windowMinutes) && window.windowMinutes > 0 && window.windowMinutes < 1440);
  const weeklySource = highest(weeklyCandidates)
    || (isCurrent(observation.secondary) && !Number.isFinite(observation.secondary.windowMinutes) ? observation.secondary : null);
  const fiveHourSource = highest(fiveHourCandidates)
    || (isCurrent(observation.primary) && !Number.isFinite(observation.primary.windowMinutes) ? observation.primary : null);
  const credits = observation.credits || {};
  const change = observation.creditChange;
  const ageMs = now - observation.observedAt;
  const comparable = Number.isFinite(change?.delta) && Number.isFinite(change.intervalMs)
    && change.intervalMs > 0 && ageMs >= 0 && ageMs + change.intervalMs <= QUOTA_MAX_STALE_MS;
  return {
    usedPercent: binding ? binding.usedPercent : null,
    windowMinutes: shape ? shape.windowMinutes : null,
    resetsAt: binding ? binding.resetsAt : null,
    weekly: toCodexWindow(weeklySource),
    fiveHour: toCodexWindow(fiveHourSource),
    credits: {
      balance: Number.isFinite(credits.balance) ? credits.balance : null,
      hasCredits: typeof credits.hasCredits === 'boolean' ? credits.hasCredits : null,
      unlimited: typeof credits.unlimited === 'boolean' ? credits.unlimited : null,
    },
    limitReached: !allReset && ((binding?.usedPercent ?? 0) >= 100 || reached),
    observedAt: observation.observedAt,
    // Minute-grain age keeps transcript-only updates from rewriting usage on every scan.
    ...(comparable ? { creditChange: { delta: change.delta, intervalMs: change.intervalMs, ageMs: Math.floor(ageMs / 60_000) * 60_000 } } : {}),
  };
}

function readCodexQuota(quotaHooks, now) {
  try {
    return codexQuotaFromObservation(quotaHooks.codexRateLimits?.() || null, now);
  } catch {
    return null;
  }
}

module.exports = { codexQuotaFromObservation, readCodexQuota };
