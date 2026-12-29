const fs = require('fs');
const path = require('path');
const {
  createQuotaChannel, createCredentialCache, credentialFileSignature, credentialCacheFresh,
  resolveQuotaUrl, parseIsoOrEpochMs, nonNegativeFinite, clampPercent, dropExpiredIsoWindow,
} = require('./channel');

// Antigravity quota constants
const ANTIGRAVITY_CACHE_POLL_MS = 30_000;
const ANTIGRAVITY_CACHE_MAX_STALE_MS = 6 * 60 * 60_000; // 6 hours
const ANTIGRAVITY_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const ANTIGRAVITY_OAUTH_MIN_REMAINING_MS = 60_000;
const DEFAULT_ANTIGRAVITY_OAUTH_URL = 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';
const ANTIGRAVITY_ALLOWED_HOSTS = Object.freeze(new Set([
  'daily-cloudcode-pa.googleapis.com',
  'cloudcode-pa.googleapis.com',
]));

const ANTIGRAVITY_WINDOW_SPECS = Object.freeze({
  'gemini-weekly': { field: 'geminiWeekly', windowMinutes: 10080, label: 'Gemini · Weekly' },
  'gemini-5h': { field: 'geminiFiveHour', windowMinutes: 300, label: 'Gemini · 5-hour' },
  '3p-weekly': { field: 'sharedWeekly', windowMinutes: 10080, label: 'Claude & GPT (shared) · Weekly' },
  '3p-5h': { field: 'sharedFiveHour', windowMinutes: 300, label: 'Claude & GPT (shared) · 5-hour' },
});

function normalizeAntigravityWindow(raw, defaults, now = null) {
  if (!raw || typeof raw !== 'object') return null;
  let usedPercent = clampPercent(raw.usedPercent);
  if (usedPercent === null) {
    const usedFraction = nonNegativeFinite(raw.usedFraction);
    if (usedFraction !== null) usedPercent = clampPercent(usedFraction * 100);
  }
  if (usedPercent === null) {
    const remainingFraction = nonNegativeFinite(raw.remainingFraction);
    if (remainingFraction !== null) usedPercent = clampPercent((1 - remainingFraction) * 100);
  }
  if (usedPercent === null) return null;

  const rawReset = raw.resetsAt ?? raw.resetTime ?? raw.resetAt ?? null;
  const resetMs = parseIsoOrEpochMs(rawReset);
  if (now !== null && resetMs !== null && resetMs <= now) return null;

  const duration = nonNegativeFinite(raw.windowDurationMins ?? raw.windowMinutes);
  const windowMinutes = duration !== null && duration > 0 ? Math.round(duration) : defaults.windowMinutes;
  const label = typeof raw.label === 'string' && raw.label.trim()
    ? raw.label.trim().slice(0, 128)
    : defaults.label;

  return {
    usedPercent,
    limitReached: raw.limitReached === true || usedPercent >= 100,
    resetsAt: resetMs !== null ? new Date(resetMs).toISOString() : null,
    windowMinutes,
    label,
  };
}

function parseAntigravityT3CacheRaw(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const limits = json.usageLimits;
  if (!limits || typeof limits !== 'object' || !Array.isArray(limits.windows)) return null;

  const observedMs = parseIsoOrEpochMs(limits.checkedAt) ?? parseIsoOrEpochMs(json.checkedAt);
  const observedAt = observedMs !== null ? new Date(observedMs).toISOString() : null;

  const result = {
    geminiWeekly: null,
    geminiFiveHour: null,
    sharedWeekly: null,
    sharedFiveHour: null,
    observedAt,
  };
  let matchedAny = false;
  for (const win of limits.windows) {
    if (!win || typeof win !== 'object') continue;
    const spec = ANTIGRAVITY_WINDOW_SPECS[win.id];
    if (!spec) continue;
    matchedAny = true;
    const normalized = normalizeAntigravityWindow(win, spec, null);
    if (normalized) result[spec.field] = normalized;
  }
  if (!matchedAny) return null;
  return result;
}

function projectAntigravityT3Cache(raw, now = Date.now()) {
  if (!raw) return null;
  const observedMs = parseIsoOrEpochMs(raw.observedAt);
  const isStaleAge = observedMs !== null && (now - observedMs) > ANTIGRAVITY_CACHE_MAX_STALE_MS;

  const geminiWeekly = dropExpiredIsoWindow(raw.geminiWeekly, now);
  const geminiFiveHour = dropExpiredIsoWindow(raw.geminiFiveHour, now);
  const sharedWeekly = dropExpiredIsoWindow(raw.sharedWeekly, now);
  const sharedFiveHour = dropExpiredIsoWindow(raw.sharedFiveHour, now);

  const liveWindows = [geminiWeekly, geminiFiveHour, sharedWeekly, sharedFiveHour].filter(Boolean);
  const hasFutureReset = liveWindows.some(w => w.resetsAt !== null && parseIsoOrEpochMs(w.resetsAt) > now);
  const allExpiredWhileStale = isStaleAge && !hasFutureReset;

  return {
    stale: isStaleAge,
    snapshot: {
      source: 't3-cache',
      geminiWeekly: allExpiredWhileStale ? null : geminiWeekly,
      geminiFiveHour: allExpiredWhileStale ? null : geminiFiveHour,
      sharedWeekly: allExpiredWhileStale ? null : sharedWeekly,
      sharedFiveHour: allExpiredWhileStale ? null : sharedFiveHour,
      observedAt: raw.observedAt,
      error: null,
    },
  };
}

function parseAntigravityT3Cache(json, now = Date.now()) {
  const raw = parseAntigravityT3CacheRaw(json);
  const projected = projectAntigravityT3Cache(raw, now);
  return projected ? projected.snapshot : null;
}

function classifyAntigravityBucket(entry) {
  const id = String(entry?.id || entry?.bucketId || entry?.modelId || entry?.model || entry?.label || '').toLowerCase();
  if (ANTIGRAVITY_WINDOW_SPECS[id]) return ANTIGRAVITY_WINDOW_SPECS[id];

  const is3p = /\b3p\b|claude|gpt|shared|third[_ -]?party/.test(id);
  const isGemini = !is3p && /gemini/.test(id);
  if (!is3p && !isGemini) return null;

  const duration = nonNegativeFinite(entry?.windowDurationMins ?? entry?.windowMinutes);
  const kind = String(entry?.kind || entry?.windowType || '').toLowerCase();
  const isWeekly = (duration !== null && duration >= 10080)
    || /weekly|week|7d|168h/.test(`${id} ${kind}`);
  const isFiveHour = (duration !== null && duration > 0 && duration <= 360)
    || /5h|5-hour|session|300m/.test(`${id} ${kind}`);

  if (isGemini && isWeekly) return ANTIGRAVITY_WINDOW_SPECS['gemini-weekly'];
  if (isGemini && isFiveHour) return ANTIGRAVITY_WINDOW_SPECS['gemini-5h'];
  if (is3p && isWeekly) return ANTIGRAVITY_WINDOW_SPECS['3p-weekly'];
  if (is3p && isFiveHour) return ANTIGRAVITY_WINDOW_SPECS['3p-5h'];
  return null;
}

function parseAntigravityOauthPayload(payload, now = Date.now()) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const result = {
    geminiWeekly: null,
    geminiFiveHour: null,
    sharedWeekly: null,
    sharedFiveHour: null,
    observedAt: new Date(now).toISOString(),
  };
  let matchedAny = false;

  const rows = [
    ...(Array.isArray(payload.windows) ? payload.windows : []),
    ...(Array.isArray(payload.buckets) ? payload.buckets : []),
    ...(Array.isArray(payload.quotaBuckets) ? payload.quotaBuckets : []),
    ...(Array.isArray(payload.userQuotaBuckets) ? payload.userQuotaBuckets : []),
    ...(Array.isArray(payload.groups)
      ? payload.groups.flatMap(group => Array.isArray(group?.buckets) ? group.buckets : [])
      : []),
  ];
  for (const row of rows) {
    const spec = classifyAntigravityBucket(row);
    if (!spec) continue;
    matchedAny = true;
    const normalized = normalizeAntigravityWindow(row, spec, now);
    if (normalized) {
      const existing = result[spec.field];
      if (!existing || normalized.usedPercent > existing.usedPercent) {
        result[spec.field] = normalized;
      }
    }
  }

  for (const [id, spec] of Object.entries(ANTIGRAVITY_WINDOW_SPECS)) {
    const direct = payload[spec.field] ?? payload[id];
    if (direct && typeof direct === 'object') {
      matchedAny = true;
      const normalized = normalizeAntigravityWindow(direct, spec, now);
      if (normalized) result[spec.field] = normalized;
    }
  }

  if (!matchedAny) return null;
  return result;
}

function sameCredentialFile(entry) {
  return entry && credentialFileSignature(entry.filePath) === entry.signature;
}

function emptyCacheFile() {
  return {
    lastPollAt: 0,
    mtimeMs: -1,
    size: -1,
    exists: false,
    data: null,
    signature: '',
  };
}

function createAntigravityQuota(context) {
  const { quotaHooks, activeEnv, activeHomeDir, notifyQuotaChange } = context;
  let cacheFile = emptyCacheFile();
  let antigravityPollTimer = null;

  function t3RootDir() {
    const env = activeEnv();
    const explicit = typeof env.CLAUDEVILLE_T3_DIR === 'string' ? env.CLAUDEVILLE_T3_DIR.trim() : '';
    if (explicit) {
      return path.basename(explicit) === 'userdata' ? path.dirname(explicit) : explicit;
    }
    return path.join(activeHomeDir(), '.t3');
  }

  function hobotnicaRootDir() {
    const env = activeEnv();
    const explicit = typeof env.HOBOTNICA_HOME === 'string' ? env.HOBOTNICA_HOME.trim() : '';
    if (explicit) return explicit;
    return path.join(activeHomeDir(), '.local', 'share', 'hobotnica');
  }

  function resolveAntigravityCachePath() {
    if (typeof quotaHooks.antigravityCachePath === 'string' && quotaHooks.antigravityCachePath) {
      return quotaHooks.antigravityCachePath;
    }
    return path.join(t3RootDir(), 'caches', 'antigravity.json');
  }

  function pollAntigravityCacheFile(now = Date.now(), { force = false, notifyOnInitial = false } = {}) {
    const entry = cacheFile;
    if (!force && entry.lastPollAt > 0 && (now - entry.lastPollAt) < ANTIGRAVITY_CACHE_POLL_MS) {
      return entry.data;
    }
    const hadPriorPoll = entry.lastPollAt > 0;
    entry.lastPollAt = now;

    const cachePath = resolveAntigravityCachePath();
    let stat;
    try {
      stat = fs.statSync(cachePath);
    } catch {
      if (entry.exists || entry.data !== null) {
        entry.exists = false;
        entry.mtimeMs = -1;
        entry.size = -1;
        entry.data = null;
        entry.signature = '';
        if (hadPriorPoll) notifyQuotaChange();
      }
      return null;
    }

    if (!stat.isFile() || stat.size <= 0 || stat.size > ANTIGRAVITY_CACHE_MAX_BYTES) {
      return entry.data;
    }
    if (entry.exists && entry.mtimeMs === stat.mtimeMs && entry.size === stat.size) {
      return entry.data;
    }

    let parsed = null;
    try {
      const json = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      parsed = parseAntigravityT3CacheRaw(json);
    } catch {
      // Keep prior snapshot on transient mid-write read error, retry next poll.
      return entry.data;
    }

    const nextSignature = parsed ? JSON.stringify(parsed) : '';
    const changed = nextSignature !== entry.signature;
    entry.exists = true;
    entry.mtimeMs = stat.mtimeMs;
    entry.size = stat.size;
    entry.data = parsed;
    entry.signature = nextSignature;
    if (changed && (hadPriorPoll || (notifyOnInitial && parsed !== null))) {
      notifyQuotaChange();
    }
    return entry.data;
  }

  function defaultAntigravityTokenPaths() {
    const candidates = [
      path.join(activeHomeDir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    ];
    const providerDirs = [
      path.join(hobotnicaRootDir(), 'userdata', 'providers', 'antigravity'),
      path.join(hobotnicaRootDir(), 'providers', 'antigravity'),
      path.join(t3RootDir(), 'userdata', 'providers', 'antigravity'),
    ];
    for (const providersDir of providerDirs) {
      try {
        for (const dirent of fs.readdirSync(providersDir, { withFileTypes: true })) {
          if (!dirent.isDirectory()) continue;
          candidates.push(path.join(providersDir, dirent.name, 'antigravity-acp', 'antigravity-oauth-token'));
        }
      } catch { /* directory absent */ }
    }
    return [...new Set(candidates)];
  }

  const antigravityCredentials = createCredentialCache(scanAntigravityOauthTokens, (entry, now) => {
    const best = entry.value;
    return credentialCacheFresh(entry, now)
      && (!best || (best.token.expiryMs > now + ANTIGRAVITY_OAUTH_MIN_REMAINING_MS && sameCredentialFile(best)));
  });

  function readAntigravityOauthToken(now = Date.now()) {
    return antigravityCredentials.read(now)?.token ?? null;
  }

  function scanAntigravityOauthTokens(now) {
    const paths = typeof quotaHooks.antigravityTokenPaths === 'function'
      ? quotaHooks.antigravityTokenPaths()
      : (Array.isArray(quotaHooks.antigravityTokenPaths) ? quotaHooks.antigravityTokenPaths : defaultAntigravityTokenPaths());

    let best = null;
    for (const tokenPath of paths || []) {
      if (typeof tokenPath !== 'string' || !tokenPath) continue;
      const signature = credentialFileSignature(tokenPath);
      if (!signature) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
        const tok = parsed?.token && typeof parsed.token === 'object' ? parsed.token : parsed;
        const accessToken = typeof tok?.access_token === 'string' && tok.access_token.trim()
          ? tok.access_token.trim()
          : null;
        const expiryMs = parseIsoOrEpochMs(tok?.expiry);
        if (!accessToken || expiryMs === null || expiryMs <= now + ANTIGRAVITY_OAUTH_MIN_REMAINING_MS) {
          continue;
        }
        if (!best || expiryMs > best.token.expiryMs) {
          best = { filePath: tokenPath, signature, token: { accessToken, expiryMs } };
        }
      } catch { /* ignore unreadable/malformed token file */ }
    }
    // shortcut: rediscover other candidates after the TTL or when the selected file changes.
    return best;
  }

  function resolveAntigravityOauthUrl(rawUrl) {
    const candidate = rawUrl === undefined
      ? (quotaHooks.antigravityEndpoint || DEFAULT_ANTIGRAVITY_OAUTH_URL)
      : rawUrl;
    return resolveQuotaUrl(candidate, ANTIGRAVITY_ALLOWED_HOSTS, '/v1internal:retrieveUserQuotaSummary');
  }

  const antigravityBody = '{}';
  const antigravityOauthQuota = createQuotaChannel(context, {
    name: 'Antigravity OAuth quota',
    method: 'POST',
    url: resolveAntigravityOauthUrl,
    headers: token => ({
      Authorization: `Bearer ${token}`,
      // The generic Antigravity client only receives the shared Claude/GPT pool.
      'User-Agent': 'antigravity/cli/1.5.13',
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Content-Length': Buffer.byteLength(antigravityBody),
    }),
    body: antigravityBody,
    readCredential: now => readAntigravityOauthToken(now)?.accessToken,
    requestHook: 'antigravityRequest',
    parse: (payload, now) => ({ snapshot: parseAntigravityOauthPayload(payload, now) }),
    authBackoff: true,
    // During failure backoff, detect replacement without discovering other files.
    credentialUnchanged: () => !antigravityCredentials.current || sameCredentialFile(antigravityCredentials.current),
    responseCredentialTime: requestNow => {
      const now = Date.now();
      return Math.abs(now - requestNow) < 60_000 ? now : requestNow;
    },
    availableMessage: 'Antigravity OAuth quota fallback available',
  });

  function readAntigravityQuota(now = Date.now()) {
    const rawFile = pollAntigravityCacheFile(now);
    const projected = projectAntigravityT3Cache(rawFile, now);

    // Primary: zero-network fresh T3 cache wins with zero network requests.
    if (projected && !projected.stale) {
      return projected.snapshot;
    }

    // Fallback: only when T3 cache is absent or stale, try standalone OAuth
    // with a strictly unexpired token (never attempts OAuth refresh).
    antigravityOauthQuota.poll(now);
    const data = antigravityOauthQuota.isFresh(now) ? antigravityOauthQuota.data : null;
    if (data || antigravityOauthQuota.error) {
      return {
        source: 'oauth-api',
        geminiWeekly: dropExpiredIsoWindow(data?.geminiWeekly, now),
        geminiFiveHour: dropExpiredIsoWindow(data?.geminiFiveHour, now),
        sharedWeekly: dropExpiredIsoWindow(data?.sharedWeekly, now),
        sharedFiveHour: dropExpiredIsoWindow(data?.sharedFiveHour, now),
        observedAt: data?.observedAt ?? null,
        error: antigravityOauthQuota.error,
      };
    }

    // Stale T3 cache with no active OAuth fallback still reports observedAt with
    // any expired windows nulled out (never fake 0%).
    if (projected) return projected.snapshot;
    return null;
  }

  function startAntigravityCachePoller() {
    stopAntigravityCachePoller();
    antigravityPollTimer = setInterval(() => {
      pollAntigravityCacheFile(Date.now(), { force: true, notifyOnInitial: true });
    }, ANTIGRAVITY_CACHE_POLL_MS);
    if (typeof antigravityPollTimer.unref === 'function') antigravityPollTimer.unref();
  }

  function stopAntigravityCachePoller() {
    if (antigravityPollTimer) {
      clearInterval(antigravityPollTimer);
      antigravityPollTimer = null;
    }
  }

  return {
    readAntigravityQuota,
    readAntigravityOauthToken,
    resolveAntigravityOauthUrl,
    pollAntigravityCacheFile,
    startAntigravityCachePoller,
    stopAntigravityCachePoller,
    channel: antigravityOauthQuota,
    resetCredentials: antigravityCredentials.reset,
    reset(nextAttemptAt) {
      stopAntigravityCachePoller();
      cacheFile = emptyCacheFile();
      antigravityCredentials.reset();
      antigravityOauthQuota.reset(nextAttemptAt);
    },
  };
}

module.exports = {
  createAntigravityQuota,
  parseAntigravityT3Cache,
  parseAntigravityOauthPayload,
  ANTIGRAVITY_CACHE_POLL_MS,
  ANTIGRAVITY_CACHE_MAX_STALE_MS,
  ANTIGRAVITY_ALLOWED_HOSTS,
};
