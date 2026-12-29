/**
 * usageQuota.js - account usage and quota (Claude, Codex, GLM/z.AI, Antigravity)
 *
 * Data source:
 *   A) ~/.claude/.credentials.json → subscriptionType, rateLimitTier
 *   B) ~/.claude/history.jsonl → today/this-week activity (bounded reverse scan)
 *   C) api.anthropic.com/api/oauth/usage → Claude account quota windows and limits (refreshed every QUOTA_API_TTL)
 *   D) the Codex adapter's newest `token_count.rate_limits` → `codex` (no I/O here)
 *   E) api.z.ai/api/monitor/usage/quota/limit → GLM/z.AI account quota (optional, only when key configured)
 *   F) ~/.t3/caches/antigravity.json (zero-network primary) + optional standalone OAuth fallback → `antigravity`
 *
 * SV-10: it never spawns a CLI (a boot-time `claude auth status` fetched an
 * email no client read) and serves no frozen `stats-cache.json` totals.
 */

const os = require('os');
const {
  consumeQuotaResponse, quotaRetryDelayMs, resetsAtMs,
  CREDENTIALS_TTL, QUOTA_API_TTL, QUOTA_MAX_STALE_MS, QUOTA_RESPONSE_MAX_BYTES,
} = require('./quota/channel');
const { createClaudeQuota } = require('./quota/claude');
const { codexQuotaFromObservation, readCodexQuota } = require('./quota/codex');
const { createGlmQuota, parseGlmQuotaPayload, GLM_ALLOWED_HOSTS } = require('./quota/glm');
const {
  createAntigravityQuota, parseAntigravityT3Cache, parseAntigravityOauthPayload,
  ANTIGRAVITY_CACHE_POLL_MS, ANTIGRAVITY_CACHE_MAX_STALE_MS, ANTIGRAVITY_ALLOWED_HOSTS,
} = require('./quota/antigravity');

const DEFAULT_HOME = os.homedir();

// Set by init(). `onChange` hears when a quota snapshot or its failure state
// changes, so the server can push the new usage without waiting for a session
// scan. `codexRateLimits` returns the Codex adapter's newest rate-limit
// observation (SV-6). Optional injection overrides stay null in production.
const defaultQuotaHooks = {
  onChange: null,
  codexRateLimits: null,
  claudeRequest: null,
  glmApiKey: null,
  glmEndpoint: null,
  glmRequest: null,
  glmCredentialsPath: null,
  antigravityCachePath: null,
  antigravityTokenPaths: null,
  antigravityEndpoint: null,
  antigravityRequest: null,
  env: null,
  homeDir: null,
};
// Providers keep this reference across init() calls so pending polls see the current hooks.
const quotaHooks = { ...defaultQuotaHooks };
const functionHooks = new Set(['onChange', 'codexRateLimits', 'claudeRequest', 'glmRequest', 'antigravityRequest']);

function activeEnv() {
  return quotaHooks.env || process.env;
}

function activeHomeDir() {
  return quotaHooks.homeDir || DEFAULT_HOME;
}

function notifyQuotaChange() {
  try {
    quotaHooks.onChange?.();
  } catch { /* a listener failure never breaks the quota cache */ }
}

const context = { quotaHooks, activeEnv, activeHomeDir, notifyQuotaChange };
const claude = createClaudeQuota(context);
const glm = createGlmQuota(context);
const antigravity = createAntigravityQuota(context);

function fetchUsage() {
  const now = Date.now();
  return {
    ...claude.readClaudeQuota(now),
    codex: readCodexQuota(quotaHooks, now),
    glm: glm.readGlmQuota(now),
    antigravity: antigravity.readAntigravityQuota(now),
  };
}

function init(options = {}) {
  const hooks = { ...defaultQuotaHooks };
  for (const name of Object.keys(hooks)) {
    const value = options[name];
    if (value !== undefined && (!functionHooks.has(name) || typeof value === 'function')) hooks[name] = value;
  }
  const { pollAntigravity = true } = options;
  Object.assign(quotaHooks, hooks);
  antigravity.resetCredentials();
  glm.resetCredentials();

  claude.channel.poll();
  glm.channel.poll();
  antigravity.pollAntigravityCacheFile(Date.now(), { force: true });
  if (pollAntigravity) antigravity.startAntigravityCachePoller();
}

function shutdown() {
  antigravity.stopAntigravityCachePoller();
  claude.channel.retire();
  glm.channel.retire();
  antigravity.channel.retire();
}

module.exports = {
  fetchUsage,
  init,
  shutdown,
  _test: {
    codexQuotaFromObservation,
    consumeQuotaResponse,
    quotaRetryDelayMs,
    recordQuotaFailure: claude.channel.recordFailure,
    recordQuotaSuccess: claude.channel.recordSuccess,
    resetsAtMs,
    resolveGlmQuotaUrl: glm.resolveGlmQuotaUrl,
    parseGlmQuotaPayload,
    recordGlmQuotaSuccess: glm.channel.recordSuccess,
    recordGlmQuotaFailure: glm.channel.recordFailure,
    tryFetchGlmQuota: glm.channel.poll,
    readGlmQuota: glm.readGlmQuota,
    readGlmApiKey: glm.readGlmApiKey,
    parseAntigravityT3Cache,
    parseAntigravityOauthPayload,
    pollAntigravityCacheFile: antigravity.pollAntigravityCacheFile,
    readAntigravityOauthToken: antigravity.readAntigravityOauthToken,
    resolveAntigravityOauthUrl: antigravity.resolveAntigravityOauthUrl,
    recordAntigravityOauthSuccess: antigravity.channel.recordSuccess,
    recordAntigravityOauthFailure: antigravity.channel.recordFailure,
    tryFetchAntigravityOauth: antigravity.channel.poll,
    readAntigravityQuota: antigravity.readAntigravityQuota,
    resetQuotaCache({ nextAttemptAt = Infinity } = {}) {
      claude.reset(nextAttemptAt);
      glm.reset(nextAttemptAt);
      antigravity.reset(nextAttemptAt);
      Object.assign(quotaHooks, defaultQuotaHooks);
    },
    setCodexRateLimitsSource(source) {
      quotaHooks.codexRateLimits = source;
    },
    setQuotaChangeListener(listener) {
      quotaHooks.onChange = listener;
    },
    setHooks(overrides = {}) {
      Object.assign(quotaHooks, overrides);
      antigravity.resetCredentials();
    },
    CREDENTIALS_TTL,
    QUOTA_API_TTL,
    QUOTA_MAX_STALE_MS,
    QUOTA_RESPONSE_MAX_BYTES,
    ANTIGRAVITY_CACHE_POLL_MS,
    ANTIGRAVITY_CACHE_MAX_STALE_MS,
    GLM_ALLOWED_HOSTS,
    ANTIGRAVITY_ALLOWED_HOSTS,
  },
};
