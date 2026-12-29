// Pure `/api/usage` provider metadata, countdown formatting, and normalized
// weekly quota readings shared by QuotaLedgerCard and Runic Tide-Terrace.

import {
    codexWindows,
    leftPercentFromUsed,
    parseResetTimestamp,
    quotaAuthFailed,
    quotaErrorStatus,
    quotaLimitFacts,
} from './Formatters.js';

export const QUOTA_PILLAR_LEVELS = 5;

export const QUOTA_PROVIDER_META = Object.freeze({
    claude: Object.freeze({
        id: 'claude',
        label: 'Claude',
        weeklyTitle: 'Claude Weekly',
        accent: '#977bb5',
    }),
    codex: Object.freeze({
        id: 'codex',
        label: 'Codex',
        weeklyTitle: 'Codex Weekly',
        accent: '#5ba49c',
    }),
    glm: Object.freeze({
        id: 'glm',
        label: 'GLM',
        weeklyTitle: 'GLM Weekly',
        accent: '#b36b51',
    }),
    antigravity: Object.freeze({
        id: 'antigravity',
        label: 'Antigravity',
        weeklyTitle: 'Antigravity Weekly',
        accent: '#6c96c2',
    }),
});

export function quotaProviderLabel(provider) {
    return QUOTA_PROVIDER_META[provider]?.label || String(provider || 'Provider');
}

export function quotaProviderWeeklyTitle(provider) {
    return QUOTA_PROVIDER_META[provider]?.weeklyTitle || `${quotaProviderLabel(provider)} Weekly`;
}

function clamp01(value) {
    if (value === null || value === undefined || value === '') return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? Math.min(1, Math.max(0, numeric)) : null;
}

function clampPercent(value) {
    if (value === null || value === undefined || value === '') return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? Math.min(100, Math.max(0, numeric)) : null;
}

function windowPercent(window) {
    return window?.limitReached === true ? 100 : clampPercent(window?.usedPercent);
}

function finiteOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
}

/** Format a positive countdown duration as crisp readable text: `3d 4h`, `2d`, `4h 12m`, `18m`, `<1m`. */
export function formatQuotaCountdown(resetsAt, now = Date.now()) {
    const ms = parseResetTimestamp(resetsAt);
    if (ms === null) return '';
    const remaining = Math.max(0, ms - now);
    const totalMinutes = Math.floor(remaining / 60_000);
    if (totalMinutes < 1) return '<1m';
    if (totalMinutes < 60) return `${totalMinutes}m`;
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours < 24) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return remHours ? `${days}d ${remHours}h` : `${days}d`;
}

function isExpired(resetsAt, now) {
    return resetsAt !== null && resetsAt <= now;
}

/** Quota left (0–1) -> discrete rune course level: 5 at >= 80% left, 4 at >= 60%, 3 at >= 40%, 2 at >= 20%, 1 above 0%, 0 when spent. */
export function quotaPillarLevel(remaining) {
    const left = clamp01(remaining);
    if (left === null || left <= 0) return 0;
    return Math.min(QUOTA_PILLAR_LEVELS, Math.floor((left + Number.EPSILON) * QUOTA_PILLAR_LEVELS) + 1);
}

/** Normalized state + metadata for one provider pillar from `/api/usage`. */
export function quotaPillarReading(provider, usage, now = Date.now()) {
    if (provider === 'claude') {
        const errorStatus = quotaErrorStatus(usage?.quotaError?.status);
        const available = usage?.quotaAvailable !== false;
        const quota = usage?.quota && typeof usage.quota === 'object' ? usage.quota : null;
        const fiveHourResetsAt = parseResetTimestamp(quota?.fiveHourResetsAt);
        const fiveHour = available && !isExpired(fiveHourResetsAt, now) ? clamp01(quota?.fiveHour) : null;
        const weekly = quota?.highestActiveLimit?.kind === 'weekly_all' && !quota.highestActiveLimit.scope
            ? quota.highestActiveLimit : null;
        const sevenDayResetsAt = parseResetTimestamp(quota?.sevenDay == null ? weekly?.resetsAt : quota.sevenDayResetsAt);
        const sevenDay = available && !isExpired(sevenDayResetsAt, now)
            ? clamp01(quota?.sevenDay ?? weekly?.usedPercent / 100) : null;
        const activeLimit = available ? quotaLimitFacts(quota?.highestActiveLimit) : null;
        const highestActiveLimit = activeLimit && !isExpired(activeLimit.resetsAt, now) ? activeLimit : null;

        const fiveHourLeftPercent = leftPercentFromUsed(fiveHour === null ? null : fiveHour * 100);
        const fiveHourPercent = fiveHourLeftPercent === null ? null : 100 - fiveHourLeftPercent;

        if (quotaAuthFailed(errorStatus) || !available || sevenDay === null) {
            return {
                provider: 'claude',
                state: 'unknown',
                level: null,
                used: null,
                usedPercent: null,
                leftPercent: null,
                resetsAt: null,
                fiveHourPercent,
                fiveHourLeftPercent,
                fiveHourResetsAt: fiveHour !== null ? fiveHourResetsAt : null,
                highestActiveLimit,
                errorStatus,
                observedAt: parseResetTimestamp(quota?.observedAt),
            };
        }
        const leftPercent = leftPercentFromUsed(sevenDay * 100);
        const usedPercent = 100 - leftPercent;
        return {
            provider: 'claude',
            state: sevenDay === 1 ? 'limit' : 'level',
            level: quotaPillarLevel(1 - sevenDay),
            used: sevenDay,
            usedPercent,
            leftPercent,
            resetsAt: sevenDayResetsAt,
            fiveHourPercent,
            fiveHourLeftPercent,
            fiveHourResetsAt: fiveHour !== null ? fiveHourResetsAt : null,
            highestActiveLimit,
            errorStatus,
            observedAt: parseResetTimestamp(quota?.observedAt),
        };
    }

    if (provider === 'codex') {
        const codex = usage?.codex && typeof usage.codex === 'object' ? usage.codex : null;
        const { weekly, fiveHour, windowMinutes } = codexWindows(codex, now);
        const observedAt = parseResetTimestamp(codex?.observedAt);
        const credits = codex?.credits && typeof codex.credits === 'object'
            ? {
                unlimited: codex.credits.unlimited === true,
                hasCredits: codex.credits.hasCredits === true,
                balance: finiteOrNull(codex.credits.balance),
            }
            : null;
        const used = weekly ? weekly.usedPercent / 100 : null;
        const limitReached = used === 1;
        return {
            provider: 'codex',
            state: !weekly ? 'unknown' : limitReached ? 'limit' : 'level',
            level: weekly ? quotaPillarLevel(1 - used) : null,
            used,
            usedPercent: weekly ? 100 - weekly.leftPercent : null,
            leftPercent: weekly?.leftPercent ?? null,
            resetsAt: weekly?.resetsAt ?? null,
            windowMinutes,
            fiveHourPercent: fiveHour ? 100 - fiveHour.leftPercent : null,
            fiveHourLeftPercent: fiveHour?.leftPercent ?? null,
            fiveHourResetsAt: fiveHour?.resetsAt ?? null,
            credits,
            creditChange: codex?.creditChange || null,
            observedAt,
            limitReached,
            windowReset: Boolean(codex && !weekly),
            errorStatus: null,
        };
    }

    if (provider === 'glm') {
        const glm = usage?.glm && typeof usage.glm === 'object' ? usage.glm : null;
        const errorStatus = quotaErrorStatus(glm?.error?.status);
        const observedAt = parseResetTimestamp(glm?.observedAt);
        const plan = typeof glm?.plan === 'string' && glm.plan.trim() ? glm.plan.trim() : '';

        const weeklyResetsAt = parseResetTimestamp(glm?.weekly?.resetsAt);
        const weeklyPct = !isExpired(weeklyResetsAt, now) ? windowPercent(glm?.weekly) : null;
        const fiveHourResetsAt = parseResetTimestamp(glm?.fiveHour?.resetsAt);
        const fiveHourPct = !isExpired(fiveHourResetsAt, now) ? windowPercent(glm?.fiveHour) : null;
        const fiveHourLeftPercent = leftPercentFromUsed(fiveHourPct);
        const fiveHourPercent = fiveHourLeftPercent === null ? null : 100 - fiveHourLeftPercent;

        if (quotaAuthFailed(errorStatus) || weeklyPct === null) {
            return {
                provider: 'glm',
                state: 'unknown',
                level: null,
                used: null,
                usedPercent: null,
                leftPercent: null,
                resetsAt: null,
                fiveHourPercent,
                fiveHourLeftPercent,
                fiveHourResetsAt: fiveHourPercent !== null ? fiveHourResetsAt : null,
                plan,
                usedCredits: finiteOrNull(glm?.weekly?.used),
                limitCredits: finiteOrNull(glm?.weekly?.limit),
                remainingCredits: finiteOrNull(glm?.weekly?.remaining),
                observedAt,
                errorStatus,
            };
        }
        const used = weeklyPct / 100;
        const leftPercent = leftPercentFromUsed(weeklyPct);
        const usedPercent = 100 - leftPercent;
        const limited = weeklyPct >= 100;
        return {
            provider: 'glm',
            state: limited ? 'limit' : 'level',
            level: limited ? 0 : quotaPillarLevel(1 - used),
            used,
            usedPercent,
            leftPercent,
            resetsAt: weeklyResetsAt,
            fiveHourPercent,
            fiveHourLeftPercent,
            fiveHourResetsAt: fiveHourPercent !== null ? fiveHourResetsAt : null,
            plan,
            usedCredits: finiteOrNull(glm?.weekly?.used),
            limitCredits: finiteOrNull(glm?.weekly?.limit),
            remainingCredits: finiteOrNull(glm?.weekly?.remaining),
            observedAt,
            errorStatus,
        };
    }

    if (provider === 'antigravity') {
        const ag = usage?.antigravity && typeof usage.antigravity === 'object' ? usage.antigravity : null;
        const errorStatus = quotaErrorStatus(ag?.error?.status);
        const observedAt = parseResetTimestamp(ag?.observedAt);
        const source = typeof ag?.source === 'string' ? ag.source : '';

        const gemWeeklyResetsAt = parseResetTimestamp(ag?.geminiWeekly?.resetsAt);
        const gemWeeklyPct = !isExpired(gemWeeklyResetsAt, now) ? windowPercent(ag?.geminiWeekly) : null;
        const sharedWeeklyResetsAt = parseResetTimestamp(ag?.sharedWeekly?.resetsAt);
        const sharedWeeklyPct = !isExpired(sharedWeeklyResetsAt, now) ? windowPercent(ag?.sharedWeekly) : null;
        const gem5hResetsAt = parseResetTimestamp(ag?.geminiFiveHour?.resetsAt);
        const gem5hPct = !isExpired(gem5hResetsAt, now) ? windowPercent(ag?.geminiFiveHour) : null;
        const shared5hResetsAt = parseResetTimestamp(ag?.sharedFiveHour?.resetsAt);
        const shared5hPct = !isExpired(shared5hResetsAt, now) ? windowPercent(ag?.sharedFiveHour) : null;

        const sharedWeeklyLeftPercent = leftPercentFromUsed(sharedWeeklyPct);
        const sharedWeeklyUsedPercent = sharedWeeklyLeftPercent === null ? null : 100 - sharedWeeklyLeftPercent;
        const geminiFiveHourLeftPercent = leftPercentFromUsed(gem5hPct);
        const geminiFiveHourPercent = geminiFiveHourLeftPercent === null ? null : 100 - geminiFiveHourLeftPercent;
        const sharedFiveHourLeftPercent = leftPercentFromUsed(shared5hPct);
        const sharedFiveHourPercent = sharedFiveHourLeftPercent === null ? null : 100 - sharedFiveHourLeftPercent;

        if (quotaAuthFailed(errorStatus) || gemWeeklyPct === null) {
            return {
                provider: 'antigravity',
                state: 'unknown',
                level: null,
                used: null,
                usedPercent: null,
                leftPercent: null,
                resetsAt: null,
                sharedWeeklyUsedPercent,
                sharedWeeklyLeftPercent,
                sharedWeeklyResetsAt: sharedWeeklyUsedPercent !== null ? sharedWeeklyResetsAt : null,
                geminiFiveHourPercent,
                geminiFiveHourLeftPercent,
                geminiFiveHourResetsAt: geminiFiveHourPercent !== null ? gem5hResetsAt : null,
                sharedFiveHourPercent,
                sharedFiveHourLeftPercent,
                sharedFiveHourResetsAt: sharedFiveHourPercent !== null ? shared5hResetsAt : null,
                source,
                observedAt,
                errorStatus,
            };
        }
        const used = gemWeeklyPct / 100;
        const leftPercent = leftPercentFromUsed(gemWeeklyPct);
        const usedPercent = 100 - leftPercent;
        const limited = gemWeeklyPct >= 100;
        return {
            provider: 'antigravity',
            state: limited ? 'limit' : 'level',
            level: limited ? 0 : quotaPillarLevel(1 - used),
            used,
            usedPercent,
            leftPercent,
            resetsAt: gemWeeklyResetsAt,
            windowMinutes: finiteOrNull(ag?.geminiWeekly?.windowMinutes),
            sharedWeeklyUsedPercent,
            sharedWeeklyLeftPercent,
            sharedWeeklyResetsAt: sharedWeeklyUsedPercent !== null ? sharedWeeklyResetsAt : null,
            geminiFiveHourPercent,
            geminiFiveHourLeftPercent,
            geminiFiveHourResetsAt: geminiFiveHourPercent !== null ? gem5hResetsAt : null,
            sharedFiveHourPercent,
            sharedFiveHourLeftPercent,
            sharedFiveHourResetsAt: sharedFiveHourPercent !== null ? shared5hResetsAt : null,
            source,
            observedAt,
            errorStatus,
        };
    }

    // Extensible fallback for any future Nth provider registered in QUOTA_TERRACE_PROVIDERS.
    const raw = usage?.[provider];
    const weekly = raw?.weekly || raw;
    const resetsAt = parseResetTimestamp(weekly?.resetsAt);
    const pct = !isExpired(resetsAt, now) ? clampPercent(weekly?.usedPercent) : null;
    if (pct === null) {
        return {
            provider,
            state: 'unknown',
            level: null,
            used: null,
            usedPercent: null,
            leftPercent: null,
            resetsAt: null,
            observedAt: parseResetTimestamp(raw?.observedAt),
            errorStatus: quotaErrorStatus(raw?.error?.status),
        };
    }
    const used = pct / 100;
    const usedPercent = 100 - leftPercentFromUsed(pct);
    const limited = weekly?.limitReached === true || pct >= 100;
    return {
        provider,
        state: limited ? 'limit' : 'level',
        level: limited ? 0 : quotaPillarLevel(1 - used),
        used,
        usedPercent,
        leftPercent: Math.max(0, 100 - usedPercent),
        resetsAt,
        observedAt: parseResetTimestamp(raw?.observedAt),
        errorStatus: quotaErrorStatus(raw?.error?.status),
    };
}
