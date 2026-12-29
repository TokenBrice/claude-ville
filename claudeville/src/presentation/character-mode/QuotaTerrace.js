// Runic Tide-Terrace — pure 4-provider weekly quota model for `/api/usage`
// (replaces the 2-account Hourglass Belfry on the NW lagoon headland).
//
// Each provider in QUOTA_TERRACE_PROVIDERS owns one modular carved stone gauge
// pillar (`prop.quotaPillar`) stamped from `prop.quotaPillarStrip`:
//   - claude:      weekly quota left (100 - usage.quota.sevenDay * 100), with
//                  fiveHour + fiveHourResetsAt + highestActiveLimit + error metadata
//   - codex:       weekly/binding quota left (100 - usage.codex.usedPercent),
//                  `limitReached` -> lavender wax-seal ribbon, credits/age metadata
//   - glm:         weekly quota left (100 - usage.glm.weekly.usedPercent),
//                  fiveHour + plan + error metadata
//   - antigravity: Gemini Weekly quota left (100 - usage.antigravity.geminiWeekly.usedPercent),
//                  sharedWeekly + geminiFiveHour + sharedFiveHour + source metadata
//
// Motion budget (MB-5):
//   - `static`: whole-cell swaps on quota changes (l0..l5, limit, unknown)
//   - `slow`:   2 fps (500 ms) 3-phase active-spend shimmer/trickle for 10 min
//               (`QUOTA_PILLAR_DRAIN_MS`) after that provider's `used` rose
//   - `medium`: 150 ms/step C4 cream reset refill (`peak` -> stepped climb)
//   - Reduced motion (`motionScale <= 0`): instant swaps, static cells only.

import { QUOTA_TERRACE_PROVIDERS } from '../../config/scenery.js';
import {
    formatCreditChange,
    formatQuotaErrorStatus,
    formatNumber,
    formatWaitAge,
} from '../shared/Formatters.js';
import {
    QUOTA_PILLAR_LEVELS,
    QUOTA_PROVIDER_META,
    formatQuotaCountdown,
    quotaPillarLevel,
    quotaPillarReading,
    quotaProviderWeeklyTitle,
} from '../shared/QuotaModel.js';

export { QUOTA_TERRACE_PROVIDERS, QUOTA_PILLAR_LEVELS, QUOTA_PROVIDER_META, quotaPillarLevel, quotaPillarReading };

export const QUOTA_PILLAR_STATES = Object.freeze([
    'l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'limit', 'unknown', 'peak',
]);
export const QUOTA_PILLAR_STREAM_PHASES = 3;
export const QUOTA_PILLAR_DRAIN_MS = 10 * 60_000;
export const QUOTA_PILLAR_STRIP_FRAME = Object.freeze([16, 48]);
export const QUOTA_PILLAR_STRIP_ORIGIN = Object.freeze([8, 12]);

function errorReasonText(status, { provider = '' } = {}) {
    if (status === 'invalid-credential') return formatQuotaErrorStatus(status);
    const code = Number(status);
    if (code === 401) return provider === 'claude' ? 'Sign-in expired (401)' : 'Auth expired (401)';
    if (code === 403) return 'Auth rejected (403)';
    if (code === 429) return 'Quota check throttled (429)';
    return '';
}

/** Strip cell index for one provider's static state (`l0`..`l5`, `limit`, `unknown`, `peak`). */
export function quotaPillarStateCell(provider, state, providers = QUOTA_TERRACE_PROVIDERS) {
    const index = providers.indexOf(provider);
    if (index < 0) return 0;
    const stateIndex = QUOTA_PILLAR_STATES.indexOf(state);
    return index * QUOTA_PILLAR_STATES.length + (stateIndex >= 0 ? stateIndex : QUOTA_PILLAR_STATES.indexOf('unknown'));
}

/** MB-5 — strip cell index for one provider's running spend shimmer/trickle (`l1`..`l5`, phase `0..2`). */
export function quotaPillarStreamCell(provider, level, phase, providers = QUOTA_TERRACE_PROVIDERS) {
    const index = providers.indexOf(provider);
    if (index < 0) return 0;
    return providers.length * QUOTA_PILLAR_STATES.length
        + (index * QUOTA_PILLAR_LEVELS + (level - 1)) * QUOTA_PILLAR_STREAM_PHASES + phase;
}

/** Total strip cells for a provider roster (`N * (9 states + 15 stream phases)`). */
export function quotaPillarStripCellCount(providers = QUOTA_TERRACE_PROVIDERS) {
    return providers.length * (QUOTA_PILLAR_STATES.length + QUOTA_PILLAR_LEVELS * QUOTA_PILLAR_STREAM_PHASES);
}

/** Readings for every configured provider pillar. */
export function quotaPillarReadings(usage, now = Date.now(), providers = QUOTA_TERRACE_PROVIDERS) {
    const out = {};
    for (const provider of providers) out[provider] = quotaPillarReading(provider, usage, now);
    return out;
}

/**
 * MB-5 — active-spend drain tracker across every configured provider:
 * per provider `{ used, roseAt }`. A rising `used` sets `roseAt = now`;
 * an equal reading keeps it; a falling reading (window reset) or unknown clears it.
 */
export function quotaDrainStep(previous, readings, now, providers = QUOTA_TERRACE_PROVIDERS) {
    const next = {};
    for (const provider of providers) {
        const prior = previous?.[provider];
        const reading = readings?.[provider];
        const used = reading?.state === 'level' && Number.isFinite(reading.used) ? reading.used : null;
        const before = Number.isFinite(prior?.used) ? prior.used : null;
        let roseAt = Number.isFinite(prior?.roseAt) ? prior.roseAt : null;
        if (used === null || (before !== null && used < before)) roseAt = null;
        else if (before !== null && used > before) roseAt = now;
        next[provider] = { used, roseAt };
    }
    return next;
}

/** Whether a provider's pillar runs its 2 fps spend trickle at `now`. */
export function quotaDraining(drain, provider, now) {
    const roseAt = drain?.[provider]?.roseAt;
    return Number.isFinite(roseAt) && now >= roseAt && now - roseAt < QUOTA_PILLAR_DRAIN_MS;
}

/** Drawn strip state key for one reading: `l0`–`l5`, `limit`, or `unknown`. */
export function quotaPillarKey(reading) {
    if (reading?.state === 'limit') return 'limit';
    if (reading?.state !== 'level' || !Number.isFinite(reading.level)) return 'unknown';
    return `l${reading.level}`;
}

/**
 * Crisp 2-line WorldHoverPlate text for a single pillar (`line1\nline2`).
 * Never exceeds two lines so `hoverPlateLines()` never folds or truncates awkwardly.
 */
export function quotaPillarTooltip(provider, usage, now = Date.now()) {
    const r = quotaPillarReading(provider, usage, now);
    const title = quotaProviderWeeklyTitle(provider);

    if (r.state === 'unknown') {
        const reason = errorReasonText(r.errorStatus, { provider });
        if (reason) return `${title} · Unavailable\n${reason}`;
        if (provider === 'codex' && r.fiveHourLeftPercent !== null) {
            return `${title} · Unavailable\n5h: ${r.fiveHourLeftPercent}% left · no weekly reading yet`;
        }
        if (provider === 'codex' && r.windowReset) {
            return `${title} · Unavailable\nWindow reset · no new reading yet`;
        }
        if (provider === 'claude' && r.fiveHourLeftPercent !== null) {
            return `${title} · Unavailable\n5h: ${r.fiveHourLeftPercent}% left · no weekly reading yet`;
        }
        return `${title} · Unavailable\nNo local quota observed yet`;
    }

    const line1 = r.state === 'limit'
        ? `${title} · Limit reached`
        : `${title} · ${r.leftPercent}% left`;

    const parts = [];
    const reset = formatQuotaCountdown(r.resetsAt, now);

    if (provider === 'claude') {
        if (r.errorStatus === 429) parts.push('Throttled (429)');
        if (reset) parts.push(`Resets in ${reset}`);
        if (r.fiveHourLeftPercent !== null) parts.push(`5h: ${r.fiveHourLeftPercent}% left`);
        if (!parts.length) parts.push(`${r.leftPercent}% left`);
    } else if (provider === 'codex') {
        if (reset) parts.push(`Resets in ${reset}`);
        if (r.fiveHourLeftPercent !== null) parts.push(`5h: ${r.fiveHourLeftPercent}% left`);
        else if (r.credits?.unlimited) parts.push('Unlimited credits');
        else if (Number.isFinite(r.credits?.balance)) parts.push(`Credits ${formatNumber(Math.round(r.credits.balance))}`);
        else {
            const change = formatCreditChange(r.creditChange, { short: true });
            if (change) parts.push(change);
            else if (r.observedAt) parts.push(`Seen ${formatWaitAge(now - r.observedAt)} ago`);
            else if (!parts.length) parts.push(`${r.leftPercent}% left`);
        }
    } else if (provider === 'glm') {
        if (r.errorStatus === 429) parts.push('Throttled (429)');
        if (reset) parts.push(`Resets in ${reset}`);
        if (r.fiveHourLeftPercent !== null) parts.push(`5h: ${r.fiveHourLeftPercent}% left`);
        else if (r.plan) parts.push(r.plan);
        if (!parts.length) parts.push(`${r.leftPercent}% left`);
    } else if (provider === 'antigravity') {
        if (r.errorStatus === 429) parts.push('Throttled (429)');
        parts.push('Gemini models');
        if (r.sharedWeeklyLeftPercent !== null) parts.push(`3P shared ${r.sharedWeeklyLeftPercent}% left`);
        if (reset) parts.push(`Resets in ${reset}`);
        else if (r.geminiFiveHourLeftPercent !== null) parts.push(`5h: ${r.geminiFiveHourLeftPercent}% left`);
    } else {
        if (reset) parts.push(`Resets in ${reset}`);
        if (!parts.length) parts.push(`${r.leftPercent}% left`);
    }

    return `${line1}\n${parts.join(' · ')}`;
}
