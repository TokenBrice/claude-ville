const fs = require('fs');
const path = require('path');
const {
  createQuotaChannel, createCredentialCache, credentialCacheFresh, resolveQuotaUrl,
  parseIsoOrEpochMs, nonNegativeFinite, clampPercent, dropExpiredIsoWindow,
} = require('./channel');

// GLM / z.AI quota constants
const DEFAULT_GLM_QUOTA_URL = 'https://api.z.ai/api/monitor/usage/quota/limit';
const GLM_ALLOWED_HOSTS = Object.freeze(new Set([
  'api.z.ai',
  'open.bigmodel.cn',
  'dev.bigmodel.cn',
]));
const GLM_MAX_LIMIT_ROWS = 64;

function normalizeGlmWindow(row, now = Date.now()) {
  if (!row || typeof row !== 'object') return null;
  const resetMs = parseIsoOrEpochMs(row.nextResetTime);
  if (resetMs !== null && resetMs <= now) return null;
  const used = nonNegativeFinite(row.currentValue);
  const limit = nonNegativeFinite(row.usage);
  const remaining = nonNegativeFinite(row.remaining)
    ?? (used !== null && limit !== null ? Math.max(0, limit - used) : null);
  const explicitPct = nonNegativeFinite(row.percentage);
  const computedPct = used !== null && limit !== null && limit > 0
    ? (used / limit) * 100
    : null;
  const rawPct = explicitPct !== null ? explicitPct : computedPct;
  const usedPercent = rawPct !== null ? clampPercent(rawPct) : null;
  if (usedPercent === null) return null;
  return {
    usedPercent,
    limitReached: usedPercent >= 100,
    used,
    limit,
    remaining,
    resetsAt: resetMs !== null ? new Date(resetMs).toISOString() : null,
  };
}

function selectGlmWindow(limits, matcher, now) {
  let matched = false;
  let creditWindow = null;
  let tokenWindow = null;
  for (const row of limits) {
    if (!row || typeof row !== 'object') continue;
    const unit = Number(row.unit);
    const number = Number(row.number);
    if (!Number.isFinite(unit) || !Number.isFinite(number)) continue;
    if (!matcher(unit, number)) continue;
    if (row.type !== 'CREDIT_LIMIT' && row.type !== 'TOKENS_LIMIT') continue;
    matched = true;
    const normalized = normalizeGlmWindow(row, now);
    if (!normalized) continue;
    if (row.type === 'CREDIT_LIMIT' && !creditWindow) creditWindow = normalized;
    else if (row.type === 'TOKENS_LIMIT' && !tokenWindow) tokenWindow = normalized;
  }
  return { matched, window: creditWindow || tokenWindow };
}

function parseGlmQuotaPayload(payload, now = Date.now()) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { status: 'invalid' };
  const code = payload.code;
  if (code === 401 || code === '401') return { status: 'error', statusCode: 401 };
  if (code === 403 || code === '403') return { status: 'error', statusCode: 403 };
  if (payload.success === false || (code !== undefined && ![0, 200, '0', '200'].includes(code))) {
    return { status: 'invalid' };
  }
  const data = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
    ? payload.data
    : null;
  const limits = Array.isArray(data?.limits) ? data.limits : null;
  if (!limits || limits.length === 0 || limits.length > GLM_MAX_LIMIT_ROWS) {
    return { status: 'invalid' };
  }

  const weekly = selectGlmWindow(
    limits,
    (unit, number) => (unit === 6 && number === 1) || (unit === 4 && number === 7),
    now,
  );
  const fiveHour = selectGlmWindow(
    limits,
    (unit, number) => unit === 3 && number === 5,
    now,
  );
  if (!weekly.matched && !fiveHour.matched) return { status: 'invalid' };

  const plan = typeof data.level === 'string' && data.level.trim() ? data.level.trim() : null;
  return {
    status: 'ok',
    snapshot: {
      plan,
      weekly: weekly.window,
      fiveHour: fiveHour.window,
      observedAt: new Date(now).toISOString(),
    },
  };
}

function createGlmQuota(context) {
  const { quotaHooks, activeEnv, activeHomeDir } = context;

  function glmCredentialsFilePath() {
    if (typeof quotaHooks.glmCredentialsPath === 'string' && quotaHooks.glmCredentialsPath) {
      return quotaHooks.glmCredentialsPath;
    }
    const env = activeEnv();
    const xdg = !quotaHooks.homeDir && typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()
      ? env.XDG_CONFIG_HOME.trim()
      : path.join(activeHomeDir(), '.config');
    return path.join(xdg, 'glm-acp-agent', 'credentials.json');
  }

  function readGlmApiKey(now = Date.now()) {
    if (typeof quotaHooks.glmApiKey === 'function') {
      const injected = quotaHooks.glmApiKey();
      return typeof injected === 'string' && injected.trim() ? injected.trim() : null;
    }
    if (typeof quotaHooks.glmApiKey === 'string') {
      return quotaHooks.glmApiKey.trim() || null;
    }
    return glmCredentials.read(now);
  }

  const glmCredentials = createCredentialCache(discoverGlmApiKey, (entry, now) => (
    entry.readAt > 0 && credentialCacheFresh(entry, now)
  ));

  function discoverGlmApiKey() {
    const env = activeEnv();
    let key = null;
    for (const name of ['GLM_MCP_API_KEY', 'ZAI_API_KEY', 'Z_AI_API_KEY']) {
      const candidate = env[name];
      if (typeof candidate === 'string' && candidate.trim()) {
        key = candidate.trim();
        break;
      }
    }
    if (!key) {
      try {
        const credPath = glmCredentialsFilePath();
        if (fs.existsSync(credPath)) {
          const parsed = JSON.parse(fs.readFileSync(credPath, 'utf8'));
          for (const field of ['z_ai_api_key', 'apiKey', 'api_key', 'key']) {
            const candidate = parsed?.[field];
            if (typeof candidate === 'string' && candidate.trim()) {
              key = candidate.trim();
              break;
            }
          }
        }
      } catch { /* ignore unreadable/malformed credentials file */ }
    }
    return key;
  }

  function resolveGlmQuotaUrl(rawUrl) {
    const candidate = rawUrl === undefined
      ? (quotaHooks.glmEndpoint || activeEnv().GLM_QUOTA_URL || activeEnv().ACP_GLM_BASE_URL || DEFAULT_GLM_QUOTA_URL)
      : rawUrl;
    return resolveQuotaUrl(candidate, GLM_ALLOWED_HOSTS, '/api/monitor/usage/quota/limit');
  }

  const glmQuota = createQuotaChannel(context, {
    name: 'GLM quota API',
    url: resolveGlmQuotaUrl,
    // Z.AI expects the raw key as Authorization across all allowlisted hosts.
    headers: token => ({ Authorization: token, Accept: 'application/json' }),
    readCredential: readGlmApiKey,
    requestHook: 'glmRequest',
    parse: parseGlmQuotaPayload,
    malformedMessage: 'GLM quota skipped: malformed credential',
  });

  function readGlmQuota(now = Date.now()) {
    glmQuota.poll(now);
    const data = glmQuota.isFresh(now) ? glmQuota.data : null;
    if (!data && !glmQuota.error) return null;
    return {
      plan: data?.plan ?? null,
      weekly: dropExpiredIsoWindow(data?.weekly, now),
      fiveHour: dropExpiredIsoWindow(data?.fiveHour, now),
      observedAt: data?.observedAt ?? null,
      error: glmQuota.error,
    };
  }

  return {
    readGlmQuota,
    readGlmApiKey,
    resolveGlmQuotaUrl,
    channel: glmQuota,
    resetCredentials: glmCredentials.reset,
    reset(nextAttemptAt) {
      glmCredentials.reset();
      glmQuota.reset(nextAttemptAt);
    },
  };
}

module.exports = { createGlmQuota, parseGlmQuotaPayload, GLM_ALLOWED_HOSTS };
