// Pure /api/usage facts for the Dashboard rail, ledger and World pillars.
// Parse windows once here. Each surface selects its own primary reading.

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

// The top bar's oldest-wait readout (W5.5b): minute grain, so the always-on
// HUD changes at most once a minute — `<1m`, `12m`, `2h5m`, `1d3h`.
export function formatWaitAge(ms) {
    const minutes = Math.floor(Math.max(0, Number(ms) || 0) / 60_000);
    if (minutes < 1) return '<1m';
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    const remainingMinutes = minutes % 60;
    if (hours < 24) return remainingMinutes ? `${hours}h${remainingMinutes}m` : `${hours}h`;
    const days = Math.floor(hours / 24);
    const remainingHours = hours % 24;
    return remainingHours ? `${days}d${remainingHours}h` : `${days}d`;
}

// SG-3 — the net change between the two newest Codex balance readings of one
// account. Zero means the two readings agreed, which is not evidence that
// nothing was spent between them.
// `short` is the Dashboard card's form, beside a balance already worded.
export function formatCreditChange(change, { short = false } = {}) {
    const delta = Number(change?.delta);
    const interval = Number(change?.intervalMs);
    if (!change || !Number.isFinite(delta) || !Number.isFinite(interval) || interval < 0) return '';
    const apart = formatWaitAge(interval);
    if (delta === 0) return short ? `2 readings ${apart} apart agreed` : `two balance readings ${apart} apart agreed`;
    const amount = Math.abs(delta);
    const text = amount < 0.01 ? 'under 0.01' : amount.toLocaleString('en-US', { maximumFractionDigits: 2 });
    const verb = delta < 0 ? 'fell' : 'rose';
    return short ? `${verb} ${text} in ${apart}` : `balance ${verb} ${text} credits between readings ${apart} apart`;
}

const QUOTA_LIMIT_KINDS = Object.freeze({
    session: '5-hour session',
    weekly_all: 'weekly',
    weekly_scoped: 'weekly',
});

// The registry's highest active Claude limit as words: kind, scope, the
// reported percentage and severity. `warn` is any severity other than normal.
export function quotaLimitFacts(limit) {
    const used = Number(limit?.usedPercent);
    if (!limit || typeof limit.kind !== 'string' || !Number.isFinite(used)) return null;
    const kind = QUOTA_LIMIT_KINDS[limit.kind] || limit.kind.replace(/[_-]+/g, ' ');
    const model = typeof limit.scope?.model === 'string' ? limit.scope.model : '';
    const severity = typeof limit.severity === 'string' ? limit.severity : '';
    const resetsAt = Number(limit.resetsAt);
    return {
        label: model ? `${kind} (${model})` : kind,
        used,
        usedText: `${Math.round(used)}%`,
        severity,
        warn: Boolean(severity) && severity !== 'normal',
        resetsAt: Number.isFinite(resetsAt) && resetsAt > 0 ? resetsAt : null,
    };
}

export const QUOTA_GAUGE_SEGMENTS = 12;

export function parseResetTimestamp(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number') {
        if (!Number.isFinite(value) || value <= 0) return null;
        return Math.round(value >= 1e9 && value < 1e12 ? value * 1000 : value);
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) return null;
        const asNumber = Number(trimmed);
        if (Number.isFinite(asNumber)) {
            return asNumber > 0 ? Math.round(asNumber >= 1e9 && asNumber < 1e12 ? asNumber * 1000 : asNumber) : null;
        }
        const parsed = Date.parse(trimmed.replace(/(\.\d{3})\d+/, '$1'));
        return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
    }
    return null;
}

export function formatResetCountdown(resetsAt, now = Date.now()) {
    const duration = formatQuotaCountdown(resetsAt, now);
    return duration ? `Resets ${duration}` : '';
}

export function quotaErrorStatus(status) {
    return status === 'invalid-credential' ? status : Number(status) || null;
}

export function quotaAuthFailed(status) {
    return status === 401 || status === 403 || status === 'invalid-credential';
}

export function formatQuotaErrorStatus(status) {
    if (status === 'invalid-credential') return 'Malformed credential';
    const code = Number(status);
    if (code === 401) return 'Auth expired (401)';
    if (code === 403) return 'Auth rejected (403)';
    if (code === 429) return 'Throttled (429)';
    return '';
}

function finiteNumberOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
}

function clampQuotaPercent(value) {
    const numeric = finiteNumberOrNull(value);
    if (numeric === null) return null;
    return Math.min(100, Math.max(0, numeric));
}

export function leftPercentFromUsed(usedPercent) {
    if (usedPercent === null || usedPercent === undefined || !Number.isFinite(usedPercent)) return null;
    const clamped = Math.min(100, Math.max(0, usedPercent));
    if (clamped >= 100) return 0;
    if (clamped <= 0) return 100;
    return Math.max(1, Math.min(99, Math.round(100 - clamped)));
}

/**
 * Segments lit for a remaining `% left` gauge (12 segments):
 * 0 when spent or unknown, full at 100%, and at least 1 segment whenever
 * 0 < leftPercent < 100 so `3% left` never renders as zero empty ticks.
 */
export function quotaGaugeLitLeft(leftPercent, segments = QUOTA_GAUGE_SEGMENTS) {
    if (leftPercent === null || leftPercent === undefined || !Number.isFinite(leftPercent)) return 0;
    const left = Math.min(100, Math.max(0, leftPercent));
    if (left <= 0) return 0;
    if (left >= 100) return segments;
    return Math.min(segments, Math.max(1, Math.round((left / 100) * segments)));
}

function liveWindowFacts(window, now) {
    if (!window || typeof window !== 'object') return null;
    const usedPercent = window.limitReached === true ? 100 : clampQuotaPercent(window.usedPercent);
    if (usedPercent === null) return null;
    const resetsAt = parseResetTimestamp(window.resetsAt);
    if (resetsAt !== null && resetsAt <= now) return null;
    return {
        usedPercent,
        leftRaw: Math.max(0, 100 - usedPercent),
        leftPercent: leftPercentFromUsed(usedPercent),
        resetsAt,
        used: finiteNumberOrNull(window.used),
        limit: finiteNumberOrNull(window.limit),
        remaining: finiteNumberOrNull(window.remaining),
        label: typeof window.label === 'string' ? window.label : '',
    };
}

function claudeWindows(usage, now) {
    const quota = usage?.quota && typeof usage.quota === 'object' ? usage.quota : null;
    const errorStatus = quotaErrorStatus(usage?.quotaError?.status);
    const available = usage?.quotaAvailable !== false;
    const fiveHourResetsAt = parseResetTimestamp(quota?.fiveHourResetsAt);
    const sevenDayResetsAt = parseResetTimestamp(quota?.sevenDayResetsAt);
    const fiveHour = available && !isExpired(fiveHourResetsAt, now) ? clamp01(quota?.fiveHour) : null;
    const sevenDay = available && !isExpired(sevenDayResetsAt, now) ? clamp01(quota?.sevenDay) : null;
    const activeRaw = available ? quotaLimitFacts(quota?.highestActiveLimit) : null;
    const active = activeRaw && !isExpired(activeRaw.resetsAt, now) ? activeRaw : null;
    return { quota, errorStatus, available, fiveHourResetsAt, sevenDayResetsAt, fiveHour, sevenDay, active };
}

// The rail leads with the binding limit, even if scoped to a session or model.
export function claudeQuotaFacts(usage, now = Date.now()) {
    if (!usage || typeof usage !== 'object') return null;
    const windows = claudeWindows(usage, now);
    const { quota, errorStatus, fiveHourResetsAt, sevenDayResetsAt } = windows;
    const available = windows.available && !quotaAuthFailed(errorStatus);
    const active = available ? windows.active : null;
    const fiveHourPct = available && windows.fiveHour !== null ? windows.fiveHour * 100 : null;
    const fiveHourLeft = leftPercentFromUsed(fiveHourPct);
    const sevenDayPct = available && windows.sevenDay !== null ? windows.sevenDay * 100 : null;

    const used = active?.used ?? sevenDayPct ?? fiveHourPct;
    if (used !== null) {
        const weekly = sevenDayPct !== null;
        const secondary = active ? quota.highestActiveLimit.kind !== 'session' : weekly;
        const left = Math.max(0, 100 - used);
        const leftPercent = leftPercentFromUsed(used);
        const limit = used >= 100;
        const resetsAt = active ? active.resetsAt : (weekly ? sevenDayResetsAt : fiveHourResetsAt);
        return {
            source: active ? 'active-limit' : weekly ? 'seven-day' : 'five-hour',
            windowLabel: active?.label ?? (weekly ? 'weekly' : '5h'),
            used,
            usedText: active?.usedText ?? `${100 - leftPercent}%`,
            left,
            leftPercent,
            leftText: `${leftPercent}% left`,
            lit: limit ? 0 : quotaGaugeLitLeft(left),
            limit,
            resetsAt: resetsAt && resetsAt > now ? resetsAt : null,
            warn: active?.warn || limit,
            badgeWord: active?.warn ? active.severity.toUpperCase() : (limit ? 'LIMIT' : ''),
            fiveHourText: secondary && fiveHourLeft !== null ? `5h ${fiveHourLeft}% left` : '',
            fiveHourResetsAt: secondary && fiveHourLeft !== null && fiveHourResetsAt > now ? fiveHourResetsAt : null,
            errorStatus,
            muted: false,
        };
    }

    const hasExpiredWindow = available && Boolean(
        (sevenDayResetsAt !== null && sevenDayResetsAt <= now)
        || (fiveHourResetsAt !== null && fiveHourResetsAt <= now),
    );
    if (errorStatus || hasExpiredWindow) {
        return {
            source: errorStatus ? 'error' : 'expired',
            windowLabel: 'weekly',
            used: null,
            usedText: '—',
            left: null,
            leftPercent: null,
            leftText: '—',
            lit: 0,
            limit: false,
            resetsAt: null,
            warn: false,
            badgeWord: '',
            fiveHourText: '',
            fiveHourResetsAt: null,
            errorStatus,
            muted: true,
        };
    }

    return null;
}

// A split payload's top level describes the binding window, which can
// differ from the weekly reading. Only legacy payloads need that fallback.
export function codexWindows(codex, now) {
    const minutes = finiteNumberOrNull(codex?.windowMinutes);
    const legacy = codex && codex.weekly === undefined && codex.fiveHour === undefined;
    const weekly = codex?.weekly ?? (legacy && (minutes === null || minutes >= 1440) ? codex : null);
    const fiveHour = codex?.fiveHour ?? (legacy && minutes > 0 && minutes < 1440 ? codex : null);
    return {
        weekly: liveWindowFacts(weekly, now),
        fiveHour: liveWindowFacts(fiveHour, now),
        windowMinutes: finiteNumberOrNull(weekly?.windowMinutes),
    };
}

function codexAccount(codex, now) {
    const credits = codex?.credits && typeof codex.credits === 'object'
        ? {
            unlimited: codex.credits.unlimited === true,
            hasCredits: codex.credits.hasCredits === true,
            balance: finiteNumberOrNull(codex.credits.balance),
        }
        : null;
    return {
        ...codexWindows(codex, now),
        credits,
        creditChange: codex?.creditChange || null,
        observedAt: parseResetTimestamp(codex?.observedAt),
    };
}

export function codexQuotaFacts(codex, now = Date.now()) {
    if (!codex || typeof codex !== 'object') return null;
    const { weekly, fiveHour, windowMinutes, credits, creditChange, observedAt } = codexAccount(codex, now);
    const used = weekly?.usedPercent ?? null;
    const limit = used === 100;
    const leftRaw = weekly?.leftRaw ?? null;
    const leftPct = weekly?.leftPercent ?? null;
    const resetsAt = weekly?.resetsAt ?? null;

    const balance = credits?.balance ?? null;
    const minutes = windowMinutes || 0;

    return {
        windowLabel: minutes === 0 || minutes >= 1440 ? 'weekly' : (minutes >= 60 ? `${Math.round(minutes / 60)}h` : 'window'),
        used,
        usedText: used === null ? '—' : `${100 - leftPct}%`,
        left: leftRaw,
        leftPercent: leftPct,
        leftText: leftPct === null ? '—' : `${leftPct}% left`,
        lit: limit ? 0 : quotaGaugeLitLeft(leftRaw),
        limit,
        resetsAt,
        fiveHourText: fiveHour ? `5h ${fiveHour.leftPercent}% left` : '',
        fiveHourResetsAt: fiveHour?.resetsAt && fiveHour.resetsAt > now ? fiveHour.resetsAt : null,
        credits: credits?.unlimited ? 'unlimited credits'
            : balance !== null ? `${balance.toLocaleString('en-US', { maximumFractionDigits: 2 })} credits` : '',
        observedAt,
        creditChange: formatCreditChange(creditChange, { short: true }),
        muted: !limit && leftRaw === null,
    };
}

function glmWindows(glm, now) {
    const weekly = liveWindowFacts(glm?.weekly, now);
    const fiveHour = liveWindowFacts(glm?.fiveHour, now);
    const errorStatus = quotaErrorStatus(glm?.error?.status);
    const plan = typeof glm?.plan === 'string' ? glm.plan.trim() : '';
    const observedAt = parseResetTimestamp(glm?.observedAt);
    return { weekly, fiveHour, errorStatus, plan, observedAt };
}

/**
 * Normalize `/api/usage.glm` for the Dashboard Quota Rail.
 */
export function glmQuotaFacts(glm, now = Date.now()) {
    if (!glm || typeof glm !== 'object') return null;
    const { weekly, fiveHour, errorStatus, plan, observedAt } = glmWindows(glm, now);
    const hasConfiguredShape = Boolean(glm.weekly || glm.fiveHour || errorStatus || observedAt || plan);

    if (!weekly && !fiveHour && !hasConfiguredShape) return null;

    const primary = weekly || fiveHour;
    const used = primary ? primary.usedPercent : null;
    const leftRaw = primary ? primary.leftRaw : null;
    const leftPct = primary ? primary.leftPercent : null;
    const limit = used !== null && used >= 100;
    const authCleared = quotaAuthFailed(errorStatus);
    return {
        windowLabel: weekly ? 'weekly' : (fiveHour ? '5h' : 'weekly'),
        used: authCleared ? null : used,
        usedText: authCleared || used === null ? '—' : `${100 - leftPct}%`,
        left: authCleared ? null : leftRaw,
        leftPercent: authCleared ? null : leftPct,
        leftText: authCleared || leftPct === null ? '—' : `${leftPct}% left`,
        lit: authCleared || limit ? 0 : quotaGaugeLitLeft(leftRaw),
        limit: !authCleared && limit,
        resetsAt: !authCleared && primary?.resetsAt && primary.resetsAt > now ? primary.resetsAt : null,
        fiveHourText: !authCleared && weekly && fiveHour ? `5h ${fiveHour.leftPercent}% left` : '',
        fiveHourResetsAt: !authCleared && fiveHour?.resetsAt && fiveHour.resetsAt > now ? fiveHour.resetsAt : null,
        usedCredits: primary?.used ?? null,
        limitCredits: primary?.limit ?? null,
        remainingCredits: primary?.remaining ?? null,
        plan,
        observedAt,
        errorStatus,
        muted: authCleared || leftRaw === null,
    };
}

function antigravityWindows(antigravity, now) {
    const geminiWeekly = liveWindowFacts(antigravity?.geminiWeekly, now);
    const geminiFiveHour = liveWindowFacts(antigravity?.geminiFiveHour, now);
    const sharedWeekly = liveWindowFacts(antigravity?.sharedWeekly, now);
    const sharedFiveHour = liveWindowFacts(antigravity?.sharedFiveHour, now);
    const errorStatus = quotaErrorStatus(antigravity?.error?.status);
    const observedAt = parseResetTimestamp(antigravity?.observedAt);
    const source = typeof antigravity?.source === 'string' ? antigravity.source : '';
    return { geminiWeekly, geminiFiveHour, sharedWeekly, sharedFiveHour, errorStatus, observedAt, source };
}

/**
 * Normalize `/api/usage.antigravity` for the Dashboard Quota Rail.
 * Primary gauge tracks Antigravity Weekly (Gemini models); 3P shared Weekly
 * rides in the subline, and both 5h windows surface on hover.
 */
export function antigravityQuotaFacts(antigravity, now = Date.now()) {
    if (!antigravity || typeof antigravity !== 'object') return null;
    const { geminiWeekly, geminiFiveHour, sharedWeekly, sharedFiveHour, errorStatus, observedAt, source } = antigravityWindows(antigravity, now);
    const hasConfiguredShape = Boolean(
        antigravity.geminiWeekly || antigravity.geminiFiveHour
        || antigravity.sharedWeekly || antigravity.sharedFiveHour
        || errorStatus || observedAt || source,
    );

    if (!geminiWeekly && !geminiFiveHour && !sharedWeekly && !sharedFiveHour && !hasConfiguredShape) {
        return null;
    }

    const authCleared = quotaAuthFailed(errorStatus);
    const used = !authCleared && geminiWeekly ? geminiWeekly.usedPercent : null;
    const leftRaw = !authCleared && geminiWeekly ? geminiWeekly.leftRaw : null;
    const leftPct = !authCleared && geminiWeekly ? geminiWeekly.leftPercent : null;
    const sharedUsed = !authCleared && sharedWeekly ? sharedWeekly.usedPercent : null;
    const sharedLeftPct = !authCleared && sharedWeekly ? sharedWeekly.leftPercent : null;
    const limit = used !== null && used >= 100;
    return {
        windowLabel: 'weekly',
        used,
        usedText: used === null ? '—' : `${100 - leftPct}%`,
        left: leftRaw,
        leftPercent: leftPct,
        leftText: leftPct === null ? '—' : `${leftPct}% left`,
        lit: limit ? 0 : quotaGaugeLitLeft(leftRaw),
        limit,
        resetsAt: !authCleared && geminiWeekly?.resetsAt && geminiWeekly.resetsAt > now ? geminiWeekly.resetsAt : null,
        windowMinutes: finiteNumberOrNull(antigravity.geminiWeekly?.windowMinutes),
        sharedWeeklyUsed: sharedUsed,
        sharedWeeklyLeft: sharedLeftPct,
        sharedWeeklyText: sharedLeftPct !== null ? `3P ${sharedLeftPct}% left` : '',
        sharedWeeklyResetsAt: !authCleared && sharedWeekly?.resetsAt && sharedWeekly.resetsAt > now ? sharedWeekly.resetsAt : null,
        geminiFiveHourText: !authCleared && geminiFiveHour ? `Gemini 5h ${geminiFiveHour.leftPercent}% left` : '',
        geminiFiveHourResetsAt: !authCleared && geminiFiveHour?.resetsAt && geminiFiveHour.resetsAt > now ? geminiFiveHour.resetsAt : null,
        sharedFiveHourText: !authCleared && sharedFiveHour ? `3P 5h ${sharedFiveHour.leftPercent}% left` : '',
        sharedFiveHourResetsAt: !authCleared && sharedFiveHour?.resetsAt && sharedFiveHour.resetsAt > now ? sharedFiveHour.resetsAt : null,
        source,
        observedAt,
        errorStatus,
        muted: authCleared || leftRaw === null,
    };
}

/** What the Quota Rail's 4 provider cards read from `/api/usage`: a change to any repaints the rail. */
export function quotaCardsSignature(usage) {
    const q = usage?.quota;
    return {
        claude: q || usage?.quotaError || usage?.quotaAvailable !== undefined ? {
            available: usage?.quotaAvailable ?? null,
            highestActiveLimit: q?.highestActiveLimit ?? null,
            sevenDay: q?.sevenDay ?? null,
            sevenDayResetsAt: q?.sevenDayResetsAt ?? null,
            fiveHour: q?.fiveHour ?? null,
            fiveHourResetsAt: q?.fiveHourResetsAt ?? null,
            error: usage?.quotaError ?? null,
        } : null,
        codex: usage?.codex ?? null,
        glm: usage?.glm ?? null,
        antigravity: usage?.antigravity ?? null,
    };
}

// Secondary windows can expire even when the payload and main gauge stay put.
export function quotaRailReadings(usage, now = Date.now()) {
    const { quota, codex, glm, antigravity } = usage || {};
    const resets = [
        quota?.highestActiveLimit?.resetsAt, quota?.sevenDayResetsAt, quota?.fiveHourResetsAt,
        codex?.resetsAt, codex?.weekly?.resetsAt, codex?.fiveHour?.resetsAt,
        glm?.weekly?.resetsAt, glm?.fiveHour?.resetsAt,
        antigravity?.geminiWeekly?.resetsAt, antigravity?.sharedWeekly?.resetsAt,
        antigravity?.geminiFiveHour?.resetsAt, antigravity?.sharedFiveHour?.resetsAt,
    ].map(parseResetTimestamp).filter(at => at > now);
    return {
        expiresAt: Math.min(...resets),
        cards: [
            ['claude', claudeQuotaFacts(usage, now)],
            ['codex', codexQuotaFacts(codex, now)],
            ['glm', glmQuotaFacts(glm, now)],
            ['antigravity', antigravityQuotaFacts(antigravity, now)],
        ].filter(([, facts]) => facts),
    };
}

// Keep the raw fraction for the level thresholds. Only the displayed
// percentages round, so a sliver of remaining quota never looks spent.
function pillarState(provider, used, leftPercent, resetsAt) {
    return {
        provider,
        state: used === null ? 'unknown' : used === 1 ? 'limit' : 'level',
        level: used === null ? null : quotaPillarLevel(1 - used),
        used,
        usedPercent: leftPercent === null ? null : 100 - leftPercent,
        leftPercent,
        resetsAt: used === null ? null : resetsAt,
    };
}

function weeklyPillar(provider, weekly) {
    return pillarState(provider, weekly ? weekly.usedPercent / 100 : null,
        weekly?.leftPercent ?? null, weekly?.resetsAt ?? null);
}

/** Normalized state + metadata for one provider pillar from `/api/usage`. */
export function quotaPillarReading(provider, usage, now = Date.now()) {
    if (provider === 'claude') {
        const windows = claudeWindows(usage, now);
        const { quota, errorStatus, available, fiveHour, fiveHourResetsAt, active: highestActiveLimit } = windows;
        // Only an unscoped weekly limit can stand in for a missing weekly reading.
        const weekly = quota?.highestActiveLimit?.kind === 'weekly_all' && !quota.highestActiveLimit.scope
            ? quota.highestActiveLimit : null;
        const sevenDayResetsAt = quota?.sevenDay == null ? parseResetTimestamp(weekly?.resetsAt) : windows.sevenDayResetsAt;
        const sevenDay = quota?.sevenDay == null && available && !isExpired(sevenDayResetsAt, now)
            ? clamp01(weekly?.usedPercent / 100) : windows.sevenDay;

        const fiveHourLeftPercent = leftPercentFromUsed(fiveHour === null ? null : fiveHour * 100);
        const used = quotaAuthFailed(errorStatus) ? null : sevenDay;
        return {
            ...pillarState(provider, used, used === null ? null : leftPercentFromUsed(used * 100), sevenDayResetsAt),
            fiveHourPercent: fiveHourLeftPercent === null ? null : 100 - fiveHourLeftPercent,
            fiveHourLeftPercent,
            fiveHourResetsAt: fiveHour !== null ? fiveHourResetsAt : null,
            highestActiveLimit,
            errorStatus,
            observedAt: parseResetTimestamp(quota?.observedAt),
        };
    }

    if (provider === 'codex') {
        const codex = usage?.codex && typeof usage.codex === 'object' ? usage.codex : null;
        const { weekly, fiveHour, windowMinutes, credits, creditChange, observedAt } = codexAccount(codex, now);
        return {
            ...weeklyPillar(provider, weekly),
            windowMinutes,
            fiveHourPercent: fiveHour ? 100 - fiveHour.leftPercent : null,
            fiveHourLeftPercent: fiveHour?.leftPercent ?? null,
            fiveHourResetsAt: fiveHour?.resetsAt ?? null,
            credits,
            creditChange,
            observedAt,
            limitReached: weekly?.usedPercent === 100,
            windowReset: Boolean(codex && !weekly),
            errorStatus: null,
        };
    }

    if (provider === 'glm') {
        const glm = usage?.glm && typeof usage.glm === 'object' ? usage.glm : null;
        const { weekly, fiveHour, errorStatus, plan, observedAt } = glmWindows(glm, now);
        return {
            ...weeklyPillar(provider, quotaAuthFailed(errorStatus) ? null : weekly),
            fiveHourPercent: fiveHour ? 100 - fiveHour.leftPercent : null,
            fiveHourLeftPercent: fiveHour?.leftPercent ?? null,
            fiveHourResetsAt: fiveHour?.resetsAt ?? null,
            plan,
            usedCredits: finiteNumberOrNull(glm?.weekly?.used),
            limitCredits: finiteNumberOrNull(glm?.weekly?.limit),
            remainingCredits: finiteNumberOrNull(glm?.weekly?.remaining),
            observedAt,
            errorStatus,
        };
    }

    if (provider === 'antigravity') {
        const ag = usage?.antigravity && typeof usage.antigravity === 'object' ? usage.antigravity : null;
        const { geminiWeekly, geminiFiveHour, sharedWeekly, sharedFiveHour, errorStatus, observedAt, source } = antigravityWindows(ag, now);
        const weekly = quotaAuthFailed(errorStatus) ? null : geminiWeekly;
        return {
            ...weeklyPillar(provider, weekly),
            ...(weekly ? { windowMinutes: finiteNumberOrNull(ag.geminiWeekly.windowMinutes) } : {}),
            sharedWeeklyUsedPercent: sharedWeekly ? 100 - sharedWeekly.leftPercent : null,
            sharedWeeklyLeftPercent: sharedWeekly?.leftPercent ?? null,
            sharedWeeklyResetsAt: sharedWeekly?.resetsAt ?? null,
            geminiFiveHourPercent: geminiFiveHour ? 100 - geminiFiveHour.leftPercent : null,
            geminiFiveHourLeftPercent: geminiFiveHour?.leftPercent ?? null,
            geminiFiveHourResetsAt: geminiFiveHour?.resetsAt ?? null,
            sharedFiveHourPercent: sharedFiveHour ? 100 - sharedFiveHour.leftPercent : null,
            sharedFiveHourLeftPercent: sharedFiveHour?.leftPercent ?? null,
            sharedFiveHourResetsAt: sharedFiveHour?.resetsAt ?? null,
            source,
            observedAt,
            errorStatus,
        };
    }

    // Extensible fallback for any future Nth provider registered in QUOTA_TERRACE_PROVIDERS.
    const raw = usage?.[provider];
    const weekly = raw?.weekly || raw;
    const resetsAt = parseResetTimestamp(weekly?.resetsAt);
    const pct = !isExpired(resetsAt, now) ? clampQuotaPercent(weekly?.usedPercent) : null;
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
