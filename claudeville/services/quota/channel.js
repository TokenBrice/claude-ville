const fs = require('fs');
const https = require('https');
const crypto = require('crypto');

const CREDENTIALS_TTL = 30_000;   // 30 seconds
const QUOTA_API_TTL = 5 * 60_000; // 5 minutes
const QUOTA_MAX_STALE_MS = 30 * 60_000; // stop trusting a frozen snapshot after 30 minutes of failures
const QUOTA_RESPONSE_MAX_BYTES = 256 * 1024;
const QUOTA_REQUEST_TIMEOUT_MS = 5000;

// SV-7 — surface auth failures and throttling. Other failures retry while the
// last snapshot ages out after QUOTA_MAX_STALE_MS.
const QUOTA_ERROR_STATUSES = new Set([401, 403, 429, 'invalid-credential']);

function credentialFileSignature(filePath) {
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    if (stat?.isFile()) return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch { /* ignore inaccessible credential files */ }
  return null;
}

function credentialCacheFresh({ readAt }, now) {
  return now - readAt < CREDENTIALS_TTL;
}

function createCredentialCache(load, isFresh) {
  let entry = null;
  return {
    read(now, key, source) {
      if (entry && entry.key === key && isFresh(entry, now, source)) return entry.value;
      const value = load(now, key, source);
      entry = { key, value, readAt: now };
      return value;
    },
    get current() { return entry?.value ?? null; },
    reset() { entry = null; },
  };
}

function secretFingerprint(secret) {
  if (typeof secret !== 'string' || !secret) return null;
  return crypto.createHash('sha256').update(secret).digest('hex');
}

function isValidHeaderCredential(value) {
  return typeof value === 'string'
    && value.length > 0
    && !/[\r\n\0]/.test(value)
    && /^[\x21-\x7e]+(?:[ \x21-\x7e]*[\x21-\x7e])?$/.test(value);
}

// Endpoints can choose an allowlisted HTTPS host, but never the request path.
function resolveQuotaUrl(candidate, hosts, pathname) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  let parsed;
  try {
    parsed = new URL(candidate.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || !hosts.has(parsed.hostname)) {
    return null;
  }
  return new URL(pathname, parsed.origin);
}

// A window's `resets_at` as epoch ms. The API writes an ISO 8601 string; a bare
// number is read as epoch seconds, or as ms when it is already that large.
function resetsAtMs(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  if (value === '') return null;
  const number = Number(value);
  const ms = Number.isFinite(number)
    ? (number > 1e12 ? number : number * 1000)
    : Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
}

function finiteNumericInput(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function clampPercent(value) {
  const numeric = finiteNumericInput(value);
  if (numeric === null) return null;
  return Math.min(100, Math.max(0, numeric));
}

function nonNegativeFinite(value) {
  const numeric = finiteNumericInput(value);
  return numeric !== null && numeric >= 0 ? numeric : null;
}

function parseIsoOrEpochMs(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    // Clamp sub-millisecond fractional digits (e.g. Go RFC3339Nano) for strict parsers.
    const normalized = trimmed.replace(/(\.\d{3})\d+/, '$1');
    return resetsAtMs(normalized);
  }
  return resetsAtMs(value);
}

function dropExpiredIsoWindow(window, now) {
  if (!window) return null;
  if (window.resetsAt !== null && window.resetsAt !== undefined) {
    const ms = parseIsoOrEpochMs(window.resetsAt);
    if (ms !== null && ms <= now) return null;
  }
  return window;
}

// A throttled check waits two refresh periods, or the server's Retry-After
// (seconds or an HTTP date) when that is longer, but never past the age at
// which the snapshot stops being trusted anyway.
function quotaRetryDelayMs(retryAfter, now = Date.now()) {
  const seconds = Number(retryAfter);
  const requested = Number.isFinite(seconds) && retryAfter !== ''
    ? seconds * 1000
    : Date.parse(String(retryAfter ?? '')) - now;
  const delay = Number.isFinite(requested) ? requested : 0;
  return Math.min(QUOTA_MAX_STALE_MS, Math.max(2 * QUOTA_API_TTL, delay));
}

function consumeQuotaResponse(res, onJson, { maxBytes = QUOTA_RESPONSE_MAX_BYTES, onFailure = null } = {}) {
  if (res.statusCode !== 200) {
    // Error pages are not useful quota data; drain without retaining them.
    res.resume();
    onFailure?.(res.statusCode, res.headers || {});
    return;
  }

  const chunks = [];
  let bodyBytes = 0;
  let overflowed = false;
  res.on('data', chunk => {
    if (overflowed) return;
    bodyBytes += Buffer.byteLength(chunk);
    if (bodyBytes > maxBytes) {
      overflowed = true;
      chunks.length = 0;
      res.destroy();
      return;
    }
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  res.on('end', () => {
    if (overflowed) return;
    try {
      onJson(JSON.parse(Buffer.concat(chunks, bodyBytes).toString('utf8')));
    } catch { /* parse failed; retry on the next cycle */ }
  });
}

function createQuotaChannel({ quotaHooks, notifyQuotaChange }, {
  name,
  method = 'GET',
  url,
  headers,
  body,
  readCredential,
  requestHook,
  parse,
  secret = credential => credential,
  fingerprint = credential => secretFingerprint(secret(credential)),
  authBackoff = false,
  credentialError,
  credentialUnchanged,
  responseCredentialTime,
  availableMessage = `${name} available`,
  rejectedMessage = `${name} rejected credentials`,
  malformedMessage = `${name} skipped: malformed credential`,
}) {
  function emptyState(fingerprint = null, nextAttemptAt = 0) {
    return { data: null, nextAttemptAt, lastSuccessTs: 0, error: null, fingerprint, backingOff: false };
  }
  let state = emptyState();
  let attemptId = 0;
  // Retry-After belongs to the account, even while its credentials are
  // expired, unreadable, or temporarily replaced by another account's.
  const throttles = new Map();

  function recordFailure(statusCode, headers = {}, now = Date.now()) {
    state.backingOff = true;
    if (!QUOTA_ERROR_STATUSES.has(statusCode)) return;
    const previous = state.error;
    // A repeat of the same status keeps the start time of the failure.
    state.error = previous?.status === statusCode ? previous : { status: statusCode, at: now };
    if (statusCode === 429) {
      const until = Math.max(throttles.get(state.fingerprint)?.until || 0, now + quotaRetryDelayMs(headers?.['retry-after'], now));
      throttles.set(state.fingerprint, { until, error: state.error });
      state.nextAttemptAt = Math.max(state.nextAttemptAt, until);
    } else {
      if (previous?.status !== statusCode) {
        const message = statusCode === 'invalid-credential' ? malformedMessage : `${rejectedMessage} (${statusCode})`;
        console.log(`[Usage] ${message}`);
      }
      state.data = null;
      state.lastSuccessTs = 0;
      if (authBackoff || statusCode === 'invalid-credential') state.nextAttemptAt = Math.max(state.nextAttemptAt, now + QUOTA_API_TTL);
    }
    if (state.error !== previous) notifyQuotaChange();
  }

  function recordSuccess(payload, now = Date.now()) {
    const { snapshot, statusCode } = parse(payload, now);
    if (statusCode !== undefined) {
      recordFailure(statusCode, {}, now);
      return;
    }
    if (!snapshot) return;
    if (state.data === null) console.log(`[Usage] ${availableMessage}`);
    state.data = snapshot;
    state.lastSuccessTs = now;
    state.error = null;
    notifyQuotaChange();
  }

  function poll(now = Date.now(), credential) {
    if (state.nextAttemptAt === Infinity) return;
    if (state.backingOff && now < state.nextAttemptAt && credentialUnchanged?.()) return;

    if (credential === undefined) credential = readCredential(now);
    const account = fingerprint(credential);
    if (account !== state.fingerprint) {
      const hadState = state.data !== null || state.error !== null;
      state = emptyState(account);
      if (hadState) notifyQuotaChange();
    }

    const token = secret(credential);
    // Keep a fresh snapshot through rotation, but retire in-flight requests
    // made with the previous token. Account throttles still apply.
    const failure = credentialError?.(credential, now);
    if (credentialError && state.credential !== credential) {
      const retry = !failure && (!state.data || state.backingOff);
      state = { ...state, credential, ...(retry && { nextAttemptAt: 0 }) };
    }
    if (failure && state.error?.status !== failure) state.nextAttemptAt = 0;
    for (const [key, throttle] of throttles) {
      if (now >= throttle.until) throttles.delete(key);
    }
    const throttle = throttles.get(account);
    if (!failure && throttle) {
      state.error = throttle.error;
      state.nextAttemptAt = throttle.until;
      return;
    }
    if (now < state.nextAttemptAt) return;
    if (failure || (token && !isValidHeaderCredential(token))) {
      recordFailure(failure || 'invalid-credential', {}, now);
      return;
    }
    if (!token) return;
    const endpoint = url();
    if (!endpoint) return;

    const attempt = ++attemptId;
    const requestState = state;
    requestState.nextAttemptAt = now + QUOTA_API_TTL;
    requestState.backingOff = false;
    const isCurrent = () => {
      if (attempt !== attemptId || state !== requestState) return false;
      if (!responseCredentialTime) return true;
      const checkedAt = responseCredentialTime(now);
      const current = readCredential(checkedAt);
      return fingerprint(current) === account && secret(current) === token && !credentialError?.(current, checkedAt);
    };
    const backOff = () => {
      if (!isCurrent()) return;
      attemptId++;
      requestState.backingOff = true;
    };
    const options = {
      hostname: endpoint.hostname,
      path: endpoint.pathname,
      method,
      headers: headers(token),
      timeout: QUOTA_REQUEST_TIMEOUT_MS,
    };
    const requester = quotaHooks[requestHook] || https.request;
    try {
      const req = requester(options, res => {
        res.on('error', backOff);
        consumeQuotaResponse(res, data => {
          if (isCurrent()) recordSuccess(data);
        }, {
          onFailure: (statusCode, responseHeaders) => {
            if (isCurrent()) recordFailure(statusCode, responseHeaders);
          },
        });
      });
      req.on('error', backOff);
      req.on('timeout', () => {
        backOff();
        req.destroy();
      });
      if (body === undefined) req.end();
      else req.end(body);
    } catch {
      if (isCurrent()) recordFailure('invalid-credential', {}, now);
    }
  }

  return {
    poll,
    retire() { attemptId++; },
    recordSuccess,
    recordFailure,
    get data() { return state.data; },
    get error() { return state.error; },
    isFresh(now) {
      return state.data !== null && now - state.lastSuccessTs <= QUOTA_MAX_STALE_MS;
    },
    reset(nextAttemptAt) {
      state = emptyState(null, nextAttemptAt);
      throttles.clear();
    },
  };
}

module.exports = {
  createQuotaChannel,
  createCredentialCache,
  credentialFileSignature,
  credentialCacheFresh,
  secretFingerprint,
  isValidHeaderCredential,
  resolveQuotaUrl,
  resetsAtMs,
  parseIsoOrEpochMs,
  clampPercent,
  nonNegativeFinite,
  dropExpiredIsoWindow,
  consumeQuotaResponse,
  quotaRetryDelayMs,
  CREDENTIALS_TTL,
  QUOTA_API_TTL,
  QUOTA_MAX_STALE_MS,
  QUOTA_RESPONSE_MAX_BYTES,
};
