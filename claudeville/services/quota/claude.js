const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createQuotaChannel, createCredentialCache, credentialFileSignature, credentialCacheFresh,
  secretFingerprint, isValidHeaderCredential, parseIsoOrEpochMs, resetsAtMs,
} = require('./channel');
const { createHistory } = require('./history');

const EMPTY_CLAUDE_CREDENTIALS = Object.freeze({
  subscriptionType: null, rateLimitTier: null, accessToken: null, fingerprint: null,
});

const EMPTY_QUOTA = Object.freeze({
  fiveHour: null,
  sevenDay: null,
  fiveHourResetsAt: null,
  sevenDayResetsAt: null,
});

/**
 * Convert one quota window from the OAuth usage response into a 0-1 ratio.
 * The API reports `utilization` as a 0-100 percentage; all frontend
 * consumers expect a 0-1 ratio.
 */
function quotaRatio(window) {
  if (window?.utilization == null) return null;
  const utilization = Number(window?.utilization);
  if (!Number.isFinite(utilization)) return null;
  return Math.min(1, Math.max(0, utilization / 100));
}

function isQuotaLabel(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_.:/-]{0,127}$/i.test(value);
}

function activeQuotaLimit(limit) {
  if (limit?.is_active !== true) return null;
  const { kind, percent, severity, scope = null } = limit;
  if (!Number.isFinite(percent) || percent < 0) return null;
  if (!isQuotaLabel(kind) || !isQuotaLabel(severity)) return null;
  if (scope !== null && !isQuotaLabel(scope?.model)) return null;
  return {
    kind,
    usedPercent: percent,
    severity,
    scope: scope === null ? null : { model: scope.model },
    resetsAt: resetsAtMs(limit.resets_at),
  };
}

function parseClaudeQuota(data, now) {
  const limits = Array.isArray(data?.limits) ? data.limits : [];
  const active = limits.map(activeQuotaLimit).filter(Boolean);
  const highestActiveLimit = active.reduce((best, limit) => (
    !best || limit.usedPercent > best.usedPercent ? limit : best
  ), null);
  const sessionLimits = limits.filter(limit => limit?.kind === 'session' && limit.scope == null);
  const sessionLimit = sessionLimits.length === 1 ? sessionLimits[0] : null;
  const legacyFiveHour = quotaRatio(data?.five_hour);
  const useSessionLimit = legacyFiveHour === null && Number.isFinite(sessionLimit?.percent) && sessionLimit.percent >= 0;
  const fiveHour = useSessionLimit ? Math.min(1, sessionLimit.percent / 100) : legacyFiveHour;
  const legacySevenDay = quotaRatio(data?.seven_day);
  const weekly = legacySevenDay === null && active.find(limit => limit.kind === 'weekly_all' && !limit.scope);
  const sevenDay = weekly ? Math.min(1, weekly.usedPercent / 100) : legacySevenDay;
  if (fiveHour === null && sevenDay === null && highestActiveLimit === null) return null;
  return {
    provider: 'claude',
    observedAt: now,
    fiveHour,
    sevenDay,
    fiveHourResetsAt: resetsAtMs(useSessionLimit ? sessionLimit.resets_at : data.five_hour?.resets_at),
    sevenDayResetsAt: weekly ? weekly.resetsAt : resetsAtMs(data.seven_day?.resets_at),
    ...(useSessionLimit && { fiveHourSource: 'limits' }),
    ...(highestActiveLimit && { highestActiveLimit }),
  };
}

const claudeQuotaUrl = new URL('https://api.anthropic.com/api/oauth/usage');

function createClaudeQuota(context) {
  const { quotaHooks } = context;
  const history = createHistory(claudeHomeDir);

  function claudeHomeDir() {
    return path.join(quotaHooks.homeDir || os.homedir(), '.claude');
  }

  const claudeCredentials = createCredentialCache(
    (_now, filePath, readSignature) => {
      const signature = readSignature();
      if (signature) {
        try {
          const oauth = JSON.parse(fs.readFileSync(filePath, 'utf8')).claudeAiOauth;
          if (!oauth) return { signature, data: EMPTY_CLAUDE_CREDENTIALS };
          const expiresAt = parseIsoOrEpochMs(oauth.expiresAt);
          // The CLI rotates access tokens independently of the signed-in account.
          const account = oauth.accountUuid || oauth.accountId || oauth.email || null;
          return {
            signature,
            data: {
              subscriptionType: oauth.subscriptionType || null,
              rateLimitTier: oauth.rateLimitTier || null,
              accessToken: oauth.accessToken,
              expiresAt,
              invalid: !isValidHeaderCredential(oauth.accessToken) || (oauth.expiresAt != null && expiresAt === null),
              fingerprint: secretFingerprint(JSON.stringify([filePath, account, oauth.organizationUuid, oauth.subscriptionType, oauth.rateLimitTier])),
            },
          };
        } catch {
          return { signature: null, data: { ...EMPTY_CLAUDE_CREDENTIALS, invalid: true, fingerprint: 'malformed' } };
        }
      }
      return { signature: null, data: EMPTY_CLAUDE_CREDENTIALS };
    },
    (entry, now, readSignature) => entry.value.signature
      ? readSignature() === entry.value.signature
      : credentialCacheFresh(entry, now),
  );

  function readClaudeOauthCredentials(now = Date.now()) {
    const filePath = path.join(claudeHomeDir(), '.credentials.json');
    let signature;
    const readSignature = () => {
      if (signature === undefined) signature = credentialFileSignature(filePath);
      return signature;
    };
    return claudeCredentials.read(now, filePath, readSignature).data;
  }

  const claudeQuota = createQuotaChannel(context, {
    name: 'Quota API',
    url: () => claudeQuotaUrl,
    headers: token => ({
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    }),
    readCredential: readClaudeOauthCredentials,
    requestHook: 'claudeRequest',
    parse: (payload, now) => ({ snapshot: parseClaudeQuota(payload, now) }),
    secret: credential => credential.subscriptionType ? credential.accessToken : null,
    fingerprint: credential => credential.fingerprint,
    credentialError: (credential, now) => {
      if (credential.invalid) return 'invalid-credential';
      return credential.expiresAt && credential.expiresAt <= now ? 401 : null;
    },
    authBackoff: true,
    responseCredentialTime: () => Date.now(),
    rejectedMessage: 'Quota API rejected the stored token',
  });

  function readClaudeQuota(now) {
    const credentials = readClaudeOauthCredentials(now);
    const stats = history.readStats(now);

    // Try the quota API asynchronously (store results in the cache)
    claudeQuota.poll(now, credentials);

    // A snapshot that has not refreshed in QUOTA_MAX_STALE_MS is treated as
    // unavailable so consumers fall back cleanly instead of trusting frozen numbers.
    const quotaFresh = claudeQuota.isFresh(now);

    return {
      provider: 'claude',
      account: {
        subscriptionType: credentials.subscriptionType,
        rateLimitTier: credentials.rateLimitTier,
      },
      quota: quotaFresh ? claudeQuota.data : EMPTY_QUOTA,
      // `{ status: 401 | 403 | 429 | 'invalid-credential', at }` while the last quota check failed that way
      // (`at` is when the failure began); null otherwise.
      quotaError: claudeQuota.error,
      activity: {
        today: stats.today,
        thisWeek: stats.thisWeek,
      },
      quotaAvailable: quotaFresh,
    };
  }

  return {
    readClaudeQuota,
    channel: claudeQuota,
    reset(nextAttemptAt) {
      history.reset();
      claudeCredentials.reset();
      claudeQuota.reset(nextAttemptAt);
    },
  };
}

module.exports = { createClaudeQuota };
