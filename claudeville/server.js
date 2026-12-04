const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { monitorEventLoopDelay, performance } = require('perf_hooks');

// ─── Load adapters ─────────────────────────────────────
const {
  getAllSessions,
  getCachedSessionsWithOverlays,
  getSessionDetailByProvider,
  getSessionDetailsBatch,
  getAllWatchPaths,
  getActiveProviders,
  getProviderHealth,
  isKnownSessionDetailProvider,
  invalidateSessionCaches,
  getAdapterPerfStats,
  getGitEnrichmentPerfStats,
  getJsonlDiagnostics,
  setAdapterDataReadyCallback,
  adapters,
} = require('./adapters');
const { clearTailCache, getTailCacheDiagnostics, pruneTailStates } = require('./adapters/shared');
const {
  compactGitEventsForWire,
  configureGitEnrichmentWorker,
  projectGitStateSignature,
  shutdownGitEnrichmentWorker,
} = require('./adapters/gitEvents');

// ─── Usage quota service ──────────────────────────────
const usageQuota = require('./services/usageQuota');
const villageWeather = require('./services/villageWeather');
const portraitRenderer = require('./services/portraitRenderer');
const { normalizePortraitMood } = require('./src/config/portraitMood.cjs');
const { SessionResidency } = require('./services/sessionResidency');
const { detectCollisions } = require('./services/workingSet');
const { hookOverlay } = require('./adapters/hooks');
const {
  hobotnicaPush,
  isSyntheticPushProvider,
  resolveSyntheticModel,
} = require('./adapters/hobotnicaPush');

// Claude adapter (teams/tasks are Claude-only)
const claudeAdapter = adapters.find(a => a.provider === 'claude');
// Codex adapter: its rollouts carry the account's rate limits (SV-6).
const codexAdapter = adapters.find(a => a.provider === 'codex');

// ─── Settings ───────────────────────────────────────────────
const PORT = 4000;
const LOOPBACK_HOST = '127.0.0.1';
const WEBSOCKET_PATH = '/ws';
const STATIC_DIR = __dirname;
const STATIC_ROOT = path.resolve(STATIC_DIR);
const CHANGELOG_PATH = path.join(__dirname, '..', 'CHANGELOG.md');
const realpathSync = fs.realpathSync.native || fs.realpathSync;
const STATIC_REAL_ROOT = realpathSync(STATIC_ROOT);
const ACTIVE_THRESHOLD_MS = 2 * 60 * 1000; // 2 minutes
// Sessions with unresolved tool calls are held past the active window so slow
// work and prompts stay visible. Finished turns use the browser departure grace.
const sessionResidency = new SessionResidency({ registrySettled: session => claudeAdapter.registrySettled(session) });
// EN-4 — the server's identity on every full frame (`init`, `update`), so a
// long-lived tab notices a restarted or upgraded server and can offer a reload.
const SERVER_IDENTITY = Object.freeze({
  version: readAppVersion(),
  bootId: crypto.randomBytes(8).toString('hex'),
});
const STARTUP_BOOTSTRAP_DELAY_MS = 25;
const STARTUP_STATS_WARNING_MS = 1500;
const JSON_BODY_LIMIT_BYTES = 256 * 1024;

// ─── MIME type mapping ─────────────────────────────────────
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

// ─── WebSocket client management ──────────────────────────
const wsClients = new Set();
const WS_BACKPRESSURE_BYTES = 1024 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;
const WS_STALE_AFTER_MS = 90_000;
const WS_MAX_PAYLOAD_BYTES = 256 * 1024;
const WS_MAX_BUFFER_BYTES = WS_MAX_PAYLOAD_BYTES + 32;
// SV-3 — within this window of the last fresh resync collect, the canonical
// snapshot answers further resyncs without collecting again. The client's
// watchdog re-sends an unanswered resync after 10 s, past this window.
const RESYNC_FRESH_WINDOW_MS = 5_000;
const WATCH_FALLBACK_SCAN_INTERVAL_MS = 2000;
const WATCH_FALLBACK_MAX_ENTRIES = 2000;
const WATCH_FALLBACK_MAX_DEPTH = 10;
const WATCH_FALLBACK_MAX_AGE_MS = 60_000;
const WATCH_DYNAMIC_CAP = Math.max(1, Math.min(2048, Number(process.env.CLAUDEVILLE_WATCH_DYNAMIC_CAP || 512) || 512));
const WATCH_ACTIVE_PROBE_CAP = Math.max(1, Math.min(4096, Number(process.env.CLAUDEVILLE_WATCH_PROBE_CAP || 1024) || 1024));
const WATCH_ZERO_CLIENT_GRACE_MS = Math.max(50, Number(process.env.CLAUDEVILLE_WATCH_ZERO_CLIENT_GRACE_MS || 15_000) || 15_000);
const WATCH_RECONCILIATION_INTERVAL_MS = 30_000;
// SV-2 — a tail window is stale once its transcript has been quiet for the
// active window plus this grace, so ended sessions leave the shared cache.
const TAIL_PRUNE_GRACE_MS = 10 * 60 * 1000;
const PERF_SAMPLE_INTERVAL_MS = 5000;
const PROCESS_ERROR_DETAIL_MAX_LENGTH = 256;
const LINUX_WATCH_SAMPLE_INTERVAL_MS = 15_000;
const GIT_STATE_SCAN_INTERVAL_MS = 5000;
const GIT_STATE_MAX_PROJECTS = 40;

// ─── Utility functions ──────────────────────────────────────

function readAppVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : null;
  } catch {
    return null;
  }
}

function localHostValues(req) {
  const port = Number(req?.socket?.localPort) || PORT;
  return new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
}

function normalizedHeader(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function validateLocalRequest(req, { requireOrigin = false } = {}) {
  const host = normalizedHeader(req?.headers?.host);
  if (!localHostValues(req).has(host)) {
    return { ok: false, statusCode: 421, message: 'Misdirected Request' };
  }

  const origin = normalizedHeader(req?.headers?.origin);
  if (!origin) {
    return requireOrigin
      ? { ok: false, statusCode: 403, message: 'Forbidden' }
      : { ok: true, host };
  }
  if (origin !== `http://${host}`) {
    return { ok: false, statusCode: 403, message: 'Forbidden' };
  }
  return { ok: true, host };
}

function acceptsGzip(req) {
  const header = normalizedHeader(req?.headers?.['accept-encoding']);
  if (!header) return false;
  let wildcardQuality = null;
  for (const entry of header.split(',')) {
    const [name, ...parameters] = entry.split(';').map(part => part.trim());
    let quality = 1;
    for (const parameter of parameters) {
      const match = parameter.match(/^q\s*=\s*(0(?:\.\d*)?|1(?:\.0*)?)$/);
      if (match) quality = Number(match[1]);
    }
    if (name === 'gzip') return quality > 0;
    if (name === '*') wildcardQuality = quality;
  }
  return wildcardQuality !== null && wildcardQuality > 0;
}

function gzipResponse(req, res, statusCode, body, headers = {}) {
  const source = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf-8');
  const responseHeaders = { ...headers, Vary: 'Accept-Encoding' };
  const isHead = req?.method === 'HEAD';

  if (!acceptsGzip(req)) {
    responseHeaders['Content-Length'] = source.length;
    res.writeHead(statusCode, responseHeaders);
    res.end(isHead ? undefined : source);
    return;
  }

  zlib.gzip(source, (err, compressed) => {
    if (res.destroyed || res.writableEnded) return;
    if (err) {
      responseHeaders['Content-Length'] = source.length;
      res.writeHead(statusCode, responseHeaders);
      res.end(isHead ? undefined : source);
      return;
    }
    responseHeaders['Content-Encoding'] = 'gzip';
    responseHeaders['Content-Length'] = compressed.length;
    res.writeHead(statusCode, responseHeaders);
    res.end(isHead ? undefined : compressed);
  });
}

function sendJson(res, statusCode, data) {
  gzipResponse(res.req, res, statusCode, JSON.stringify(data), {
    'Content-Type': 'application/json; charset=utf-8',
  });
}

function sendError(res, statusCode, message) {
  sendJson(res, statusCode, { error: message });
}

function sendApiPayload(res, label, buildPayload, errorMessage) {
  try {
    sendJson(res, 200, buildPayload());
  } catch (err) {
    console.error(`${label}:`, err.message);
    sendError(res, 500, errorMessage);
  }
}

function readJsonBody(req, callback) {
  let body = '';
  let byteLength = 0;
  let tooLarge = false;
  let settled = false;

  const finish = (err, data) => {
    if (settled) return;
    settled = true;
    callback(err, data);
  };

  req.on('data', (chunk) => {
    byteLength += chunk.length;
    if (byteLength > JSON_BODY_LIMIT_BYTES) {
      tooLarge = true;
      body = '';
      return;
    }
    if (tooLarge) return;
    body += chunk;
  });
  req.on('end', () => {
    if (tooLarge) {
      const err = new Error('Payload Too Large');
      err.statusCode = 413;
      return finish(err);
    }
    if (!body) return finish(null, {});
    try {
      finish(null, JSON.parse(body));
    } catch (err) {
      finish(err);
    }
  });
  req.on('error', finish);
}

function cacheControlFor(parsedUrl, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const versioned = parsedUrl?.searchParams?.has('v');
  const isFont = ['.woff', '.woff2', '.ttf'].includes(ext);
  const spriteRoot = path.join(STATIC_ROOT, 'assets', 'sprites');
  const isSprite = isContainedPath(spriteRoot, filePath);
  if (versioned && (isFont || isSprite)) return 'public, max-age=31536000, immutable';
  return 'no-cache';
}

const staticEtagCache = new Map();
const STATIC_ETAG_CACHE_MAX_ENTRIES = 512;
const STATIC_ETAG_CACHE_MAX_BYTES = 16 * 1024 * 1024;
let staticEtagCacheBytes = 0;

function strongStaticEtag(filePath, stat, data, { gzip = false } = {}) {
  const cacheKey = `${stat.mtimeMs}:${stat.size}`;
  let cached = staticEtagCache.get(filePath);
  // Metadata indexes the cache, but byte equality protects strong validators
  // from same-size edits on filesystems with coarse mtime resolution.
  const byteIdentical = cached
    && cached.key === cacheKey
    && cached.data.length === data.length
    && cached.data.equals(data);
  if (!byteIdentical) {
    if (cached) {
      staticEtagCacheBytes -= cached.data.length;
      staticEtagCache.delete(filePath);
    }
    const digest = crypto.createHash('sha256').update(data).digest('base64url');
    cached = {
      key: cacheKey,
      data,
      identity: `"sha256-${digest}"`,
      gzip: `"sha256-${digest}-gzip"`,
    };
    if (data.length <= STATIC_ETAG_CACHE_MAX_BYTES) {
      staticEtagCache.set(filePath, cached);
      staticEtagCacheBytes += data.length;
    }
    while (
      staticEtagCache.size > STATIC_ETAG_CACHE_MAX_ENTRIES
      || staticEtagCacheBytes > STATIC_ETAG_CACHE_MAX_BYTES
    ) {
      const oldestPath = staticEtagCache.keys().next().value;
      const oldest = staticEtagCache.get(oldestPath);
      staticEtagCache.delete(oldestPath);
      staticEtagCacheBytes -= oldest?.data.length || 0;
    }
  } else {
    staticEtagCache.delete(filePath);
    staticEtagCache.set(filePath, cached);
  }
  return gzip ? cached.gzip : cached.identity;
}

function ifNoneMatchMatches(value, etag) {
  if (typeof value !== 'string' || !value.trim()) return false;
  const normalizedEtag = etag.replace(/^W\//, '');
  return value.split(',').some((candidate) => {
    const token = candidate.trim();
    return token === '*' || token.replace(/^W\//, '') === normalizedEtag;
  });
}

function isContainedPath(root, candidate) {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function realpathExistingPath(filePath) {
  return realpathSync(filePath);
}

function safeCollect(label, fn, fallback = null, warnMs = STARTUP_STATS_WARNING_MS) {
  const start = Date.now();
  try {
    const value = fn();
    const elapsed = Date.now() - start;
    if (elapsed >= warnMs) {
      console.log(`[Perf] ${label} took ${elapsed}ms`);
    }
    return value;
  } catch (err) {
    console.error(`[${label}] ${err.message}`);
    return fallback;
  }
}

function estimateJsonBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return 0;
  }
}

function printStartupStats(providers) {
  // Startup must remain responsive while the browser loads its module graph.
  // Session discovery begins after an initial WebSocket snapshot has been sent.
  const sessionSnapshot = sessionCollectionSnapshot;
  const sessions = sessionSnapshot?.live || [];
  updateCanonicalActiveProjects(sessions);
  const watchPaths = safeCollect('getAllWatchPaths', () => getAllWatchPaths({
    sessions,
    activeThresholdMs: ACTIVE_THRESHOLD_MS,
  }), []);

  const providerCounts = new Map();
  for (const session of sessions) {
    providerCounts.set(session.provider, (providerCounts.get(session.provider) || 0) + 1);
  }

  const projects = new Set(sessions.map(session => session.project).filter(Boolean));

  console.log('  Startup stats:');
  if (sessionSnapshot) {
    console.log(`    - Sessions: ${sessions.length} active across ${projects.size} project${projects.size === 1 ? '' : 's'}`);
  } else {
    console.log('    - Sessions: pending background scan');
  }
  if (providers.length > 0) {
    const providerSummary = providers
      .map(provider => `${provider.name}: ${providerCounts.get(provider.provider) || 0}`)
      .join(', ');
    console.log(`    - Provider sessions: ${providerSummary}`);
  }
  console.log(`    - Watch paths configured: ${watchPaths.length}`);
  console.log('');

  return watchPaths;
}

// ─── API handlers ─────────────────────────────────────────

/**
 * GET /api/sessions
 * Collect sessions from all active adapters
 */
function handleGetSessions(req, res, parsedUrl) {
  sendApiPayload(res, 'Failed to fetch sessions', () => {
    const force = req.headers['x-claudeville-request'] === '1'
      && ['1', 'true', 'yes'].includes(parsedUrl.searchParams.get('force')?.toLowerCase());
    if (force) {
      markProviderDataDirty(
        { kind: 'reconcile', reason: 'explicit-api-force' },
        null,
        { coalesce: false },
      );
    }
    const { sessions: collectedSessions, collisions } = collectSessionsForClients({
      force,
      allowStale: !force,
      reason: 'api',
    });
    const compacted = compactGitEventsForWire(collectedSessions);
    const { sessions } = compacted;
    const scanning = sessionScanRunning
      || sessionCollectionSnapshot?.generation !== sessionDirtyGeneration;
    return {
      sessions,
      gitEventFields: compacted.gitEventFields,
      gitEventStringTables: compacted.gitEventStringTables,
      gitEventsById: compacted.gitEventsById,
      collisions,
      count: sessions.length,
      scanning,
      staleAt: scanning ? sessionSnapshotStaleAt : null,
      timestamp: Date.now(),
    };
  }, 'Unable to load session information.');
}

/**
 * GET /api/teams
 * Claude team information (Claude-only)
 */
function handleGetTeams(req, res) {
  sendApiPayload(res, 'Failed to fetch teams', () => {
    const teams = getTeamsCached();
    return { teams, count: teams.length };
  }, 'Unable to load team information.');
}

/**
 * GET /api/tasks
 * Claude task information (Claude-only)
 */
function handleGetTasks(req, res) {
  sendApiPayload(res, 'Failed to fetch tasks', () => {
    const taskGroups = claudeAdapter ? claudeAdapter.getTasks() : [];
    return { taskGroups, totalGroups: taskGroups.length };
  }, 'Unable to load task information.');
}

/**
 * GET /api/session-detail?sessionId=xxx&project=xxx&provider=claude
 * Return tool history and recent messages for one session
 */
function handleGetSessionDetail(req, res, parsedUrl) {
  try {
    const sessionId = parsedUrl.searchParams.get('sessionId');
    const project = parsedUrl.searchParams.get('project') || '';
    const provider = String(parsedUrl.searchParams.get('provider') || 'claude').toLowerCase();

    if (!sessionId) return sendError(res, 400, 'sessionId is required');
    if (!isKnownSessionDetailProvider(provider)) return sendError(res, 400, 'invalid provider');

    const result = getSessionDetailByProvider(provider, sessionId, project);
    sendJson(res, 200, result);
  } catch (err) {
    console.error('Failed to fetch session details:', err.message);
    sendError(res, 500, 'Unable to load session details.');
  }
}

/**
 * POST /api/session-details
 * Batch-fetch details for visible/selected sessions.
 */
function handlePostSessionDetails(req, res) {
  readJsonBody(req, (err, body = {}) => {
    if (err) {
      const statusCode = err.statusCode === 413 ? 413 : 400;
      const message = statusCode === 413 ? 'Payload Too Large' : 'invalid JSON body';
      return sendError(res, statusCode, message);
    }
    const items = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
    const valid = [];
    for (const item of items) {
      const provider = String(item?.provider || 'claude').toLowerCase();
      const sessionId = String(item?.sessionId || '');
      if (!sessionId || !isKnownSessionDetailProvider(provider)) continue;
      valid.push({
        key: item.key,
        provider,
        sessionId,
        project: String(item?.project || ''),
      });
    }
    try {
      const details = getSessionDetailsBatch(valid);
      sendJson(res, 200, { details, count: Object.keys(details).length, timestamp: Date.now() });
    } catch (fetchErr) {
      console.error('Failed to fetch batch session details:', fetchErr.message);
      sendError(res, 500, 'Unable to load session details.');
    }
  });
}

function ingestTokenAccepted(req) {
  const expected = process.env.CLAUDEVILLE_INGEST_TOKEN;
  if (!expected) return true;
  const supplied = req.headers['x-claudeville-ingest-token'];
  if (typeof supplied !== 'string') return false;
  const expectedBuffer = Buffer.from(expected);
  const suppliedBuffer = Buffer.from(supplied);
  return expectedBuffer.length === suppliedBuffer.length
    && crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
}

/**
 * POST /api/ingest/hook
 * Accept a normalized, transient provider lifecycle event.
 */
function handlePostIngestHook(req, res) {
  if (!ingestTokenAccepted(req)) return sendError(res, 401, 'Unauthorized');

  readJsonBody(req, (err, body) => {
    if (err) {
      const statusCode = err.statusCode === 413 ? 413 : 400;
      return sendError(res, statusCode, statusCode === 413 ? 'Payload Too Large' : 'invalid JSON body');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(res, 400, 'invalid hook event');
    }
    try {
      const overlay = hookOverlay.ingest(body);
      markProviderDataDirty({
        provider: overlay.provider,
        kind: 'overlay',
        reason: 'hook-ingest',
        sessionId: overlay.sessionId,
      }, null, { coalesce: false });
      scheduleHookOverlayExpiry();
      return sendJson(res, 202, { accepted: true });
    } catch (ingestError) {
      const message = ingestError?.code === 'UNKNOWN_PROVIDER'
        ? 'unknown provider'
        : 'invalid hook event';
      return sendError(res, 400, message);
    }
  });
}

let _bridgeTokenCache = { key: null, token: null };
const BRIDGE_TOKEN_MAX_BYTES = 4096;

function bridgeTokenFilePath() {
  const configured = typeof process.env.CLAUDEVILLE_HOBOTNICA_TOKEN_FILE === 'string'
    ? process.env.CLAUDEVILLE_HOBOTNICA_TOKEN_FILE.trim()
    : '';
  if (configured) return configured;
  const hobotnicaHome = typeof process.env.HOBOTNICA_HOME === 'string' && process.env.HOBOTNICA_HOME.trim()
    ? process.env.HOBOTNICA_HOME.trim()
    : path.join(os.homedir(), '.local', 'share', 'hobotnica');
  return path.join(hobotnicaHome, 'userdata', 'secrets', 'claudeville-bridge-token');
}

function resolveHobotnicaFocusPort() {
  const raw = Number(process.env.CLAUDEVILLE_HOBOTNICA_PORT || 3873);
  return Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : 3873;
}

// Fail-closed 0600 bridge token reader: symlinks (file or parent dir),
// non-owner UIDs, missing/empty files, and group/world-accessible modes on
// POSIX are rejected.
function readBridgeTokenFile() {
  const filePath = bridgeTokenFilePath();
  const parentDir = path.dirname(filePath);
  let parentStat;
  let lstat;
  try {
    parentStat = fs.lstatSync(parentDir);
    lstat = fs.lstatSync(filePath);
  } catch {
    _bridgeTokenCache = { key: null, token: null };
    return null;
  }
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    _bridgeTokenCache = { key: null, token: null };
    return null;
  }
  if (!lstat.isFile() || lstat.isSymbolicLink()) {
    _bridgeTokenCache = { key: null, token: null };
    return null;
  }
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (process.platform !== 'win32') {
    if ((lstat.mode & 0o077) !== 0) {
      _bridgeTokenCache = { key: null, token: null };
      return null;
    }
    if (currentUid !== null && lstat.uid !== currentUid) {
      _bridgeTokenCache = { key: null, token: null };
      return null;
    }
  }
  if (lstat.size <= 0 || lstat.size > BRIDGE_TOKEN_MAX_BYTES) {
    _bridgeTokenCache = { key: null, token: null };
    return null;
  }
  const cacheKey = `${filePath}|${parentStat.dev}:${parentStat.ino}|${lstat.dev}:${lstat.ino}:${lstat.size}:${lstat.mtimeMs}:${lstat.mode}:${lstat.uid}`;
  if (_bridgeTokenCache.key === cacheKey && _bridgeTokenCache.token) {
    return _bridgeTokenCache.token;
  }
  let fd;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(filePath, flags);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) {
      _bridgeTokenCache = { key: null, token: null };
      return null;
    }
    if (process.platform !== 'win32') {
      if ((opened.mode & 0o077) !== 0) {
        _bridgeTokenCache = { key: null, token: null };
        return null;
      }
      if (currentUid !== null && opened.uid !== currentUid) {
        _bridgeTokenCache = { key: null, token: null };
        return null;
      }
    }
    if (opened.size <= 0 || opened.size > BRIDGE_TOKEN_MAX_BYTES) {
      _bridgeTokenCache = { key: null, token: null };
      return null;
    }
    const buffer = Buffer.allocUnsafe(opened.size);
    const bytesRead = fs.readSync(fd, buffer, 0, opened.size, 0);
    const token = buffer.toString('utf8', 0, bytesRead).trim();
    if (!token) {
      _bridgeTokenCache = { key: null, token: null };
      return null;
    }
    _bridgeTokenCache = { key: cacheKey, token };
    return token;
  } catch {
    _bridgeTokenCache = { key: null, token: null };
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function extractBridgeToken(req) {
  const authHeader = req?.headers?.authorization;
  if (typeof authHeader === 'string') {
    const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(authHeader);
    if (match?.[1]) return match[1];
  }
  const bridgeHeader = req?.headers?.['x-hobotnica-bridge-token'];
  if (typeof bridgeHeader === 'string' && bridgeHeader.trim()) {
    return bridgeHeader.trim();
  }
  return null;
}

function bridgeTokenAccepted(req) {
  const expected = readBridgeTokenFile();
  if (!expected) return false;
  const supplied = extractBridgeToken(req);
  if (!supplied) return false;
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const suppliedBuffer = Buffer.from(supplied, 'utf8');
  return expectedBuffer.length === suppliedBuffer.length
    && crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
}

/**
 * POST /api/ingest/hobotnica
 * Accept instance-scoped `hobotnica-telemetry.v1` snapshot/delta/heartbeat frames.
 */
function handlePostIngestHobotnica(req, res) {
  if (!bridgeTokenAccepted(req)) return sendError(res, 401, 'Unauthorized');

  readJsonBody(req, (err, body) => {
    if (err) {
      const statusCode = err.statusCode === 413 ? 413 : 400;
      return sendError(res, statusCode, statusCode === 413 ? 'Payload Too Large' : 'invalid JSON body');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(res, 400, 'invalid hobotnica telemetry envelope');
    }
    try {
      const result = hobotnicaPush.ingest(body);
      if (result.changed) {
        markProviderDataDirty({
          provider: null,
          kind: 'overlay',
          reason: 'hobotnica-push',
        }, null, { coalesce: false });
      }
      scheduleHobotnicaPushExpiry();
      let portraitAck = { portraitApi: true, assetVersion: null };
      try {
        const portraitStatus = portraitRenderer.getPortraitStatus();
        portraitAck = {
          portraitApi: portraitStatus?.portraitApi !== false,
          assetVersion: sanitizeAssetVersionHeader(portraitStatus?.assetVersion),
        };
      } catch {
        portraitAck = { portraitApi: true, assetVersion: null };
      }
      return sendJson(res, 200, {
        ok: true,
        claudevilleBootId: SERVER_IDENTITY.bootId,
        wsClients: wsClients.size,
        portraitApi: portraitAck.portraitApi,
        assetVersion: portraitAck.assetVersion,
      });
    } catch (ingestError) {
      const message = typeof ingestError?.code === 'string' && ingestError.code.startsWith('INVALID_')
        ? String(ingestError.message || 'invalid hobotnica telemetry envelope')
        : 'invalid hobotnica telemetry envelope';
      return sendError(res, 400, message);
    }
  });
}

function boundedFocusId(value, maxLen = 256) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return false;
  return trimmed;
}

/**
 * POST /api/focus
 * Broadcast an outbound WebSocket `focus` command to open ClaudeVille tabs.
 */
function handlePostFocus(req, res) {
  if (!bridgeTokenAccepted(req)) return sendError(res, 401, 'Unauthorized');

  readJsonBody(req, (err, body) => {
    if (err) {
      const statusCode = err.statusCode === 413 ? 413 : 400;
      return sendError(res, statusCode, statusCode === 413 ? 'Payload Too Large' : 'invalid JSON body');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(res, 400, 'invalid focus request');
    }

    const sessionId = boundedFocusId(body.sessionId);
    const nativeSessionId = boundedFocusId(body.nativeSessionId);
    const threadId = boundedFocusId(body.threadId);
    const subagentId = boundedFocusId(body.subagentId);
    const provider = boundedFocusId(body.provider, 64);
    if (
      sessionId === false
      || nativeSessionId === false
      || threadId === false
      || subagentId === false
      || provider === false
    ) {
      return sendError(res, 400, 'invalid focus request');
    }
    if (!sessionId && !nativeSessionId && !threadId && !subagentId) {
      return sendError(res, 400, 'invalid focus request');
    }

    const resolvedId = hobotnicaPush.resolveCanonicalId({
      sessionId,
      nativeSessionId,
      threadId,
      subagentId,
      provider,
    }) || sessionId || nativeSessionId || threadId || subagentId;

    const payload = {
      type: 'focus',
      sessionId: resolvedId,
      timestamp: Date.now(),
      ...(body.mode === 'follow' ? { mode: 'follow' } : {}),
    };
    for (const socket of Array.from(wsClients)) {
      wsSend(socket, payload);
    }

    return sendJson(res, 200, {
      ok: true,
      focused: wsClients.size > 0,
      sessionId: resolvedId,
      clients: wsClients.size,
    });
  });
}

const PROVIDER_HEALTH_STATES = new Set(['unavailable', 'empty', 'healthy', 'degraded']);
const PROVIDER_WATCH_STATES = new Set(['unavailable', 'pending', 'idle', 'watching', 'failed']);

function safeProviderErrorCode(value) {
  if (typeof value !== 'string' || !value) return null;
  const normalized = value
    .toUpperCase()
    .replace(/[^A-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized ? normalized.slice(0, 48) : null;
}

function serializeProviderHealth(records = []) {
  return records.map((record) => ({
    id: String(record?.id || 'unknown'),
    name: String(record?.name || record?.id || 'Unknown'),
    health: PROVIDER_HEALTH_STATES.has(record?.health) ? record.health : 'unavailable',
    sessions: Math.max(0, Number(record?.sessions) || 0),
    lastScanStartedAt: Number(record?.lastScanStartedAt) || null,
    lastSuccessAt: Number(record?.lastSuccessAt) || null,
    errorCode: safeProviderErrorCode(record?.errorCode),
    watchState: PROVIDER_WATCH_STATES.has(record?.watchState) ? record.watchState : 'unavailable',
    skippedLines: Math.max(0, Number(record?.skippedLines) || 0),
  }));
}

function buildProvidersPayload() {
  const providers = getActiveProviders();
  return {
    providers,
    count: providers.length,
    health: serializeProviderHealth(getProviderHealth()),
  };
}

/**
 * GET /api/providers
 * Active provider list and safe health summaries
 */
function handleGetProviders(req, res) {
  sendApiPayload(res, 'Failed to fetch providers', buildProvidersPayload, 'Unable to load provider information.');
}

/**
 * GET /api/usage
 * Claude usage/subscription information
 */
function handleGetUsage(req, res) {
  sendApiPayload(res, 'Failed to fetch usage', () => usageQuota.fetchUsage(), 'Unable to load usage information.');
}

async function handleGetWeather(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  // A custom header keeps a cross-site navigation or embed from opting in.
  if (req.headers['x-claudeville-weather'] !== 'real-sky') {
    return sendJson(res, 200, { fetchedAt: null, hourly: null, refreshAt: null });
  }
  try {
    const forecast = await villageWeather.getForecast();
    if (!res.destroyed) sendJson(res, 200, forecast);
  } catch {
    if (!res.destroyed) sendJson(res, 200, { fetchedAt: null, hourly: null, refreshAt: null });
  }
}

/**
 * GET /api/perf
 * Lightweight runtime counters for manual performance checks.
 */
function handleGetPerf(req, res) {
  const gitEnrichment = getGitEnrichmentPerfStats();
  sendApiPayload(res, 'Failed to fetch perf counters', () => ({
    websocketClients: wsClients.size,
    activeWatchPaths: serverPerf.activeWatchPaths,
    sessionResidency: sessionResidency.getDiagnostics(),
    recursiveWatchFallbacks: serverPerf.recursiveWatchFallbacks,
    recursiveWatchFallbackDetails: Array.from(recursiveWatchFallbacks.values()).map((fallback) => ({
      path: fallback.wp.path,
      provider: fallback.wp.provider || null,
      filters: fallback.wp.filters || (fallback.wp.filter ? [fallback.wp.filter] : []),
      baselinePending: Boolean(fallback.baselinePending),
      lastScanAt: fallback.lastScanAt || null,
      lastSignatureAt: fallback.lastSignatureAt || null,
      lastForcedAt: fallback.lastForcedAt || null,
      entriesScanned: fallback.entriesScanned || 0,
      lastError: fallback.lastError || null,
    })),
    providers: getAdapterPerfStats(),
    gitEnrichment,
    gitRate: perfDiagnostics.gitRate,
    tailRate: perfDiagnostics.tailRate,
    jsonlDiagnostics: getJsonlDiagnostics(),
    tailCache: getTailCacheDiagnostics(),
    watchFailures: serverPerf.watchFailures,
    recentWatchFailures: serverPerf.watchFailureDetails,
    fallbackScans: serverPerf.fallbackScans,
    fallbackChanges: serverPerf.fallbackChanges,
    fallbackEntriesScanned: serverPerf.fallbackEntriesScanned,
    skippedWrites: serverPerf.skippedWrites,
    lastBroadcast: serverPerf.lastBroadcast,
    recentBroadcasts: serverPerf.broadcasts,
    cacheStampCounter,
    lastBroadcastStamp,
    runtime: {
      pid: process.pid,
      uptimeSeconds: Math.round(process.uptime()),
      memory: perfDiagnostics.memory,
      eventLoop: perfDiagnostics.eventLoop,
      processErrors: getProcessErrorTelemetry(),
    },
    watchers: {
      configured: serverPerf.configuredWatchPaths,
      canonical: serverPerf.canonicalWatchPaths,
      installed: serverPerf.activeWatchPaths,
      stableInstalled: serverPerf.stableWatchPaths,
      dynamicRequested: serverPerf.dynamicWatchPathsRequested,
      dynamicInstalled: serverPerf.dynamicWatchPaths,
      dynamicDropped: serverPerf.dynamicWatchPathsDropped,
      dynamicCap: WATCH_DYNAMIC_CAP,
      dynamicEnabled: dynamicWatchersEnabled,
      probePaths: serverPerf.probeWatchPaths,
      probeCap: WATCH_ACTIVE_PROBE_CAP,
      probeScans: serverPerf.probeScans,
      probeChanges: serverPerf.probeChanges,
      reconciliations: serverPerf.reconciliations,
      gitStateScans: serverPerf.gitStateScans,
      gitStateChanges: serverPerf.gitStateChanges,
      gitStateProjects: serverPerf.gitStateProjects,
      lastReconciliationAt,
      linux: perfDiagnostics.linuxWatchers,
    },
    caches: {
      teams: {
        entries: teamsCache.teams.length,
        estimatedBytes: estimateJsonBytes(teamsCache.teams),
      },
      broadcastState: {
        entries: Array.isArray(lastBroadcastState?.sessions) ? lastBroadcastState.sessions.length : 0,
        estimatedBytes: serverPerf.lastBroadcastStateBytes,
      },
      activeProjectGitState: { entries: activeProjectGitState.size },
      watchFallbacks: { entries: recursiveWatchFallbacks.size },
      watchProbeSignatures: { entries: watchProbeSignatures.size },
      activeProbeDescriptors: { entries: activeProbeDescriptors.size },
      watchRetries: { entries: watchRetryTimers.size },
      gitStatus: {
        entries: Number(gitEnrichment.statusCacheSize || 0) + Number(gitEnrichment.currentBranchCacheSize || 0),
      },
    },
    dirty: {
      providerDataDirty,
      teamsDirty,
      generation: sessionDirtyGeneration,
      snapshotGeneration: sessionCollectionSnapshot?.generation || null,
      scanRunning: sessionScanRunning,
      scanScheduled: Boolean(sessionScanTimer),
      lastScanDurationMs: lastSessionScanDurationMs,
      nextScanAt: nextSessionScanAt || null,
      staleAt: sessionSnapshotStaleAt,
      marks: serverPerf.dirtyMarks,
      coalesced: serverPerf.dirtyMarksCoalesced,
      last: serverPerf.lastDirty,
    },
    timestamp: Date.now(),
  }), 'Unable to load performance information.');
}

let changelogCache = null;

/**
 * GET /api/changelog
 * Returns CHANGELOG.md as plain text for the in-app changelog viewer.
 */
function handleGetChangelog(req, res) {
  try {
    const { mtimeMs, size } = fs.statSync(CHANGELOG_PATH);
    if (!changelogCache || mtimeMs !== changelogCache.mtimeMs || size !== changelogCache.size) {
      changelogCache = { mtimeMs, size, content: fs.readFileSync(CHANGELOG_PATH) };
    }
  } catch {
    changelogCache = null;
    return sendError(res, 404, 'Changelog not found');
  }

  const headers = { 'Content-Type': 'text/plain; charset=utf-8', Vary: 'Accept-Encoding' };
  let body = changelogCache.content;
  if (acceptsGzip(req)) {
    changelogCache.gzip ??= zlib.gzipSync(body);
    body = changelogCache.gzip;
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(body);
}

function boundedQueryParam(searchParams, name, maxLen) {
  const raw = searchParams.get(name);
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen);
}

const SAFE_ASSET_VERSION_RE = /^[A-Za-z0-9._-]{1,64}$/;

function sanitizeAssetVersionHeader(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SAFE_ASSET_VERSION_RE.test(trimmed) ? trimmed : null;
}

function normalizePortraitProviderKey(value) {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes('claude')) return 'claude';
  if (lower.includes('codex') || lower.includes('openai')) return 'codex';
  if (lower.includes('antigravity') || lower === 'agy') return 'antigravity';
  if (lower.includes('zai') || lower.includes('zhipu') || lower === 'glm') return 'zai';
  if (lower.includes('gemini')) return 'gemini';
  if (lower.includes('deepseek') || lower === 'dsh') return 'deepseek';
  if (lower.includes('kimi')) return 'kimi';
  if (lower.includes('grok')) return 'grok';
  if (lower.includes('opencode')) return 'opencode';
  if (lower === 'omp') return 'omp';
  return lower;
}

function getLiveSessionsForPortrait() {
  const snapshot = collectSessionSnapshot({ reason: 'portrait' });
  if (snapshot && Array.isArray(snapshot.sessions)) return snapshot.sessions;
  if (sessionCollectionSnapshot) {
    const overlaid = getCachedSessionsWithOverlays(ACTIVE_THRESHOLD_MS);
    if (Array.isArray(overlaid)) return sessionResidency.merge(overlaid);
    if (Array.isArray(sessionCollectionSnapshot.sessions)) return sessionCollectionSnapshot.sessions;
  }
  if (Array.isArray(lastBroadcastState?.sessions)) return lastBroadcastState.sessions;
  return [];
}

function findTeamMemberInfoForPortrait(agentId) {
  if (!agentId) return null;
  const teams = Array.isArray(teamsCache?.teams) ? teamsCache.teams : [];
  for (const team of teams) {
    if (!Array.isArray(team?.members)) continue;
    for (const member of team.members) {
      if (member && member.agentId === agentId) {
        return {
          teamName: typeof team.name === 'string' && team.name.trim() ? team.name.trim() : null,
          model: typeof member.model === 'string' && member.model.trim() ? member.model.trim() : null,
        };
      }
    }
  }
  return null;
}

function findMatchedHobotnicaPushEntry({
  agentId,
  sessionId,
  nativeSessionId,
  threadId,
  subagentId,
  provider,
}) {
  hobotnicaPush.prune(Date.now());
  const normProvider = normalizePortraitProviderKey(provider);
  const lookup = hobotnicaPush._canonicalByLookup;
  const byNative = hobotnicaPush._canonicalByNative;
  const entryRefs = hobotnicaPush._canonicalToEntryRef;
  const instances = hobotnicaPush._instances;

  const lookupEntryByCanonical = (canonicalId) => {
    if (!canonicalId) return null;
    const ref = entryRefs?.get(canonicalId);
    const entry = ref ? instances?.get(ref.instanceId)?.entries?.get(ref.entryKey) || null : null;
    return { canonicalId, entry };
  };

  if (lookup) {
    if (threadId && subagentId) {
      const both = lookup.get(`thread+subagent::${threadId}::${subagentId}`);
      if (both) return lookupEntryByCanonical(both);
    }
    if (subagentId) {
      const bySub = lookup.get(`subagent::${subagentId}`);
      if (bySub) return lookupEntryByCanonical(bySub);
    }
    if (threadId) {
      const byThread = lookup.get(`thread::${threadId}`) || lookup.get(`key::${threadId}`);
      if (byThread) return lookupEntryByCanonical(byThread);
    }
    if (nativeSessionId) {
      if (normProvider && byNative) {
        const byProvNative = byNative.get(`${normProvider}::${nativeSessionId}`)
          || byNative.get(`${normProvider}::${nativeSessionId.toLowerCase()}`);
        if (byProvNative) return lookupEntryByCanonical(byProvNative);
      }
      const matchedNative = lookup.get(`native::${nativeSessionId}`);
      if (matchedNative) return lookupEntryByCanonical(matchedNative);
    }
    for (const directId of [sessionId, agentId]) {
      if (!directId) continue;
      const byDirect = lookup.get(`session::${directId}`)
        || lookup.get(`thread::${directId}`)
        || lookup.get(`native::${directId}`);
      if (byDirect) return lookupEntryByCanonical(byDirect);
    }
  }

  if (instances) {
    for (const instance of instances.values()) {
      for (const entry of instance.entries.values()) {
        const expectedDisk = hobotnicaPush._expectedDiskCanonicalId(entry);
        const syntheticId = hobotnicaPush._syntheticCanonicalId(entry);
        const matchesPair = Boolean(
          threadId
          && subagentId
          && (entry.owningThreadId === threadId || entry.childThreadId === threadId || entry.agentThreadId === threadId)
          && entry.subagentId === subagentId,
        );
        const matchesSub = Boolean(subagentId && !threadId && entry.subagentId === subagentId);
        const matchesThread = Boolean(
          threadId
          && !subagentId
          && (entry.agentThreadId === threadId || entry.key === threadId || (entry.origin === 'root' && entry.owningThreadId === threadId)),
        );
        const matchesNative = Boolean(
          nativeSessionId
          && entry.nativeSessionId
          && entry.nativeSessionId.toLowerCase() === nativeSessionId.toLowerCase()
          && (!normProvider || entry.provider === normProvider),
        );
        const matchesDirect = [sessionId, agentId].some((id) => Boolean(
          id
          && (
            entry.key === id
            || entry.agentThreadId === id
            || (expectedDisk && expectedDisk === id)
            || (syntheticId && syntheticId === id)
            || (entry.nativeSessionId && entry.nativeSessionId.toLowerCase() === id.toLowerCase() && (!normProvider || entry.provider === normProvider))
          ),
        ));
        if (matchesPair || matchesSub || matchesThread || matchesNative || matchesDirect) {
          const directSynthetic = Boolean(syntheticId && (sessionId === syntheticId || agentId === syntheticId));
          return {
            canonicalId: (directSynthetic ? syntheticId : (expectedDisk || syntheticId)) || null,
            entry,
          };
        }
      }
    }
  }
  return null;
}

function findLiveSessionForPortrait(sessions, {
  canonicalId,
  agentId,
  sessionId,
  nativeSessionId,
  threadId,
  subagentId,
  provider,
}) {
  if (!Array.isArray(sessions) || sessions.length === 0) return null;
  if (canonicalId) {
    const exact = sessions.find((s) => s?.sessionId === canonicalId);
    if (exact) return exact;
  }

  const normProvider = normalizePortraitProviderKey(provider);
  const directCandidates = new Set();
  const directLower = new Set();
  const addCandidate = (value) => {
    if (!value) return;
    directCandidates.add(value);
    directLower.add(value.toLowerCase());
  };
  addCandidate(sessionId);
  addCandidate(agentId);
  addCandidate(nativeSessionId);
  if (nativeSessionId && normProvider && normProvider !== 'claude') {
    const prefix = `${normProvider}-`;
    if (!nativeSessionId.startsWith(prefix)) {
      addCandidate(`${prefix}${nativeSessionId}`);
    }
  }

  let fallbackMatch = null;
  for (const session of sessions) {
    if (!session || typeof session !== 'object') continue;
    const sProvider = normalizePortraitProviderKey(session.provider);
    const providerMatches = !normProvider || !sProvider || sProvider === normProvider;

    const hbt = session.hobotnica;
    if (hbt && typeof hbt === 'object') {
      const pairMatch = Boolean(
        threadId
        && subagentId
        && (hbt.threadId === threadId || hbt.childThreadId === threadId)
        && hbt.subagentId === subagentId,
      );
      const subMatch = Boolean(subagentId && !threadId && hbt.subagentId === subagentId);
      const threadMatch = Boolean(
        threadId
        && !subagentId
        && (hbt.childThreadId === threadId || (!hbt.childThreadId && hbt.threadId === threadId)),
      );
      if (pairMatch || subMatch || threadMatch) return session;
    }

    if (directCandidates.size > 0) {
      const sId = typeof session.sessionId === 'string' ? session.sessionId : null;
      const prefix = sProvider ? `${sProvider}-` : '';
      const unprefixed = sId && prefix && sId.startsWith(prefix) ? sId.slice(prefix.length) : sId;
      const aliases = [sId, session.sourceSessionId, session.agentId, unprefixed].filter(
        (v) => typeof v === 'string' && v.length > 0,
      );
      const exactHit = aliases.some((alias) => directCandidates.has(alias));
      const lowerHit = !exactHit && Boolean(nativeSessionId) && aliases.some((alias) => directLower.has(alias.toLowerCase()));
      if (exactHit || lowerHit) {
        if (providerMatches) return session;
        if (!fallbackMatch && sId && directCandidates.has(sId)) fallbackMatch = session;
      }
    }
  }

  return fallbackMatch;
}

/**
 * GET /api/portrait/status
 * Report portrait renderer availability and sprite manifest assetVersion.
 */
function handleGetPortraitStatus(req, res) {
  try {
    const status = portraitRenderer.getPortraitStatus();
    gzipResponse(req, res, 200, JSON.stringify({
      ok: true,
      portraitApi: true,
      assetVersion: sanitizeAssetVersionHeader(status.assetVersion),
      spriteCount: status.spriteCount,
      claudevilleBootId: SERVER_IDENTITY.bootId,
    }), {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
  } catch (err) {
    console.error('Failed to build portrait status:', err.message);
    sendError(res, 500, 'Unable to load portrait status.');
  }
}

/**
 * GET /api/portrait
 * Render a 32x32 or 64x64 RGBA PNG portrait matching ClaudeVille's live UI.
 */
function handleGetPortrait(req, res, parsedUrl) {
  try {
    const params = parsedUrl.searchParams;
    const queryModel = boundedQueryParam(params, 'model', 128);
    const queryProvider = boundedQueryParam(params, 'provider', 64);
    const queryEffort = boundedQueryParam(params, 'effort', 32);
    const queryTeamName = boundedQueryParam(params, 'teamName', 128);
    const queryAgentColor = boundedQueryParam(params, 'agentColor', 32);
    const mood = normalizePortraitMood(params.get('mood'));
    const agentId = boundedQueryParam(params, 'agentId', 256);
    const sessionId = boundedQueryParam(params, 'sessionId', 256);
    const nativeSessionId = boundedQueryParam(params, 'nativeSessionId', 256);
    const threadId = boundedQueryParam(params, 'threadId', 256);
    const subagentId = boundedQueryParam(params, 'subagentId', 256);
    const rawSize = boundedQueryParam(params, 'size', 16);
    const size = portraitRenderer.normalizePortraitSize(rawSize);

    const hasIdentityHint = Boolean(agentId || sessionId || nativeSessionId || threadId || subagentId);
    const liveSessions = hasIdentityHint ? getLiveSessionsForPortrait() : [];
    const pushMatch = hasIdentityHint
      ? findMatchedHobotnicaPushEntry({
        agentId,
        sessionId,
        nativeSessionId,
        threadId,
        subagentId,
        provider: queryProvider,
      })
      : null;
    const liveSession = hasIdentityHint
      ? findLiveSessionForPortrait(liveSessions, {
        canonicalId: pushMatch?.canonicalId || null,
        agentId,
        sessionId,
        nativeSessionId,
        threadId,
        subagentId,
        provider: queryProvider,
      })
      : null;

    const matched = Boolean(liveSession || pushMatch);
    const identityHeader = matched ? 'matched' : 'fallback';
    const canonicalId = liveSession?.sessionId
      || pushMatch?.canonicalId
      || hobotnicaPush.resolveCanonicalId({
        sessionId,
        nativeSessionId,
        threadId,
        subagentId,
        provider: queryProvider,
      })
      || agentId
      || nativeSessionId
      || sessionId
      || threadId
      || subagentId
      || null;

    const teamInfo = liveSession?.agentId ? findTeamMemberInfoForPortrait(liveSession.agentId) : null;
    const pushModel = pushMatch?.entry
      ? (isSyntheticPushProvider(pushMatch.entry.provider)
        ? resolveSyntheticModel(pushMatch.entry.provider, pushMatch.entry.model)
        : pushMatch.entry.model)
      : null;
    const liveModel = (teamInfo?.model && teamInfo.model !== 'unknown')
      ? teamInfo.model
      : ((liveSession?.model && liveSession.model !== 'unknown') ? liveSession.model : (pushModel || null));
    const model = liveModel || queryModel;
    const provider = liveSession?.provider || pushMatch?.entry?.provider || queryProvider;
    const effort = liveSession?.reasoningEffort || liveSession?.effort || queryEffort;
    const teamName = teamInfo?.teamName || liveSession?.teamName || pushMatch?.entry?.teamName || queryTeamName;
    const agentColor = liveSession?.agentColor || queryAgentColor;

    const result = portraitRenderer.renderAgentPortrait({
      model,
      provider,
      effort,
      agentId: canonicalId,
      teamName,
      agentColor,
      mood,
      size,
    });
    if (!result) {
      return sendError(res, 404, 'portrait_not_found');
    }

    const safeAssetVersion = sanitizeAssetVersionHeader(result.assetVersion);
    const headers = {
      'Content-Type': 'image/png',
      ETag: result.etag,
      'Cache-Control': matched ? 'private, max-age=60' : 'private, no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-ClaudeVille-Identity': identityHeader,
      ...(safeAssetVersion ? { 'X-ClaudeVille-Asset-Version': safeAssetVersion } : {}),
      'X-ClaudeVille-Sprite-Id': result.spriteId,
      'X-ClaudeVille-Variant': String(result.variant),
    };
    if (ifNoneMatchMatches(req.headers['if-none-match'], result.etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }

    headers['Content-Length'] = result.png.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : result.png);
  } catch (err) {
    console.error('Failed to render portrait:', err.message);
    sendError(res, 500, 'Unable to render portrait.');
  }
}

// ─── Static file serving ─────────────────────────────────────

// SV-11 — the static route serves the client only: the page shell, its
// manifests and icons, and the client roots. Server source (`server.js`,
// `adapters/`, `services/`) and agent docs (`CLAUDE.md`) live in the same
// directory and are never served, nor is anything dropped there later.
const CLIENT_STATIC_DIRECTORIES = new Set(['src', 'css', 'assets', 'vendor']);
const CLIENT_STATIC_FILES = new Set([
  'index.html',
  'favicon.svg',
  'favicon-alert.svg',
  'icon-192.png',
  'icon-512.png',
  'manifest.webmanifest',
  'm.webmanifest',
  'strip.webmanifest',
]);

function isClientStaticPath(relativePath) {
  const parts = String(relativePath || '').split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0 || parts[0] === '..') return false;
  return parts.length === 1
    ? CLIENT_STATIC_FILES.has(parts[0])
    : CLIENT_STATIC_DIRECTORIES.has(parts[0]);
}

function serveContainedFile(req, res, parsedUrl, { root, realRoot, label = 'Static', allow = null }) {
  if (process.env.DEBUG_STATIC) {
    console.log(`[${label}] request`, req.url);
  }
  try {
    let requestedPath;
    try {
      requestedPath = decodeURIComponent(parsedUrl.pathname || '/');
    } catch {
      return sendError(res, 400, 'Bad Request');
    }

    // `/m`, `/m/`, `/strip`, and `/strip/` are alternate profiles of the same
    // shell: index.html's head script reads the path, and its `<base href="/">`
    // keeps every relative URL rooted.
    const relativePath = (
      requestedPath === '/'
      || requestedPath === '/m'
      || requestedPath === '/m/'
      || requestedPath === '/strip'
      || requestedPath === '/strip/'
    )
      ? 'index.html'
      : requestedPath.replace(/^\/+/, '');
    let filePath = path.resolve(root, relativePath);
    if (!isContainedPath(root, filePath)) {
      return sendError(res, 403, 'Forbidden');
    }
    if (allow && !allow(path.relative(root, filePath))) {
      return sendError(res, 404, 'Not Found');
    }

    if (!fs.existsSync(filePath)) {
      return sendError(res, 404, 'Not Found');
    }

    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      filePath = path.resolve(filePath, 'index.html');
      if (!isContainedPath(root, filePath)) {
        return sendError(res, 403, 'Forbidden');
      }
      if (!fs.existsSync(filePath)) {
        return sendError(res, 404, 'Not Found');
      }
    }

    const realFilePath = realpathExistingPath(filePath);
    if (!isContainedPath(realRoot, realFilePath)) {
      return sendError(res, 403, 'Forbidden');
    }
    // A link inside a client root must also land inside one.
    if (allow && !allow(path.relative(realRoot, realFilePath))) {
      return sendError(res, 404, 'Not Found');
    }
    filePath = realFilePath;
    const fileStat = fs.statSync(filePath);

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    if (process.env.DEBUG_STATIC) {
      console.log(`[${label}] resolved`, filePath, 'type', contentType);
    }

    fs.readFile(filePath, (err, data) => {
      if (process.env.DEBUG_STATIC) {
        console.log(`[${label}] read callback for`, filePath, 'err?', Boolean(err));
      }
      if (err) {
        console.error('File read error:', err.message);
        return sendError(res, 500, 'Internal Server Error');
      }

      if (process.env.DEBUG_STATIC) {
        const byteLength = data.length;
        console.log(`[${label}] serving`, filePath, 'bytes', byteLength, 'type', contentType);
      }

      const canGzip = ['.css', '.js', '.mjs', '.json', '.html', '.yaml', '.yml', '.svg', '.webmanifest'].includes(ext);
      const useGzip = canGzip && acceptsGzip(req);
      const etag = strongStaticEtag(filePath, fileStat, data, { gzip: useGzip });
      const headers = {
        'Content-Type': contentType,
        'Cache-Control': cacheControlFor(parsedUrl, filePath),
        ETag: etag,
      };
      if (canGzip) headers.Vary = 'Accept-Encoding';

      if (
        (req.method === 'GET' || req.method === 'HEAD')
        && ifNoneMatchMatches(req.headers['if-none-match'], etag)
      ) {
        if (useGzip) headers['Content-Encoding'] = 'gzip';
        res.writeHead(304, headers);
        res.end();
        return;
      }

      if (canGzip) {
        gzipResponse(req, res, 200, data, headers);
        return;
      }
      headers['Content-Length'] = data.length;
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  } catch (err) {
    console.error('Static file serving failed:', err.message);
    if (!res.headersSent) {
      sendError(res, 500, 'Internal Server Error');
    }
  }
}

function handleStaticFile(req, res, parsedUrl) {
  return serveContainedFile(req, res, parsedUrl, {
    root: STATIC_ROOT,
    realRoot: STATIC_REAL_ROOT,
    label: 'Static',
    allow: isClientStaticPath,
  });
}

// ─── WebSocket implementation (RFC 6455) ──────────────────────────

const WS_MAGIC_STRING = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function rejectWebSocketUpgrade(socket, statusCode, statusText) {
  if (!socket || socket.destroyed || !socket.writable) return;
  try {
    socket.end(
      `HTTP/1.1 ${statusCode} ${statusText}\r\n`
      + 'Connection: close\r\n'
      + 'Content-Length: 0\r\n'
      + '\r\n',
    );
  } catch {
    socket.destroy();
  }
}

function isValidWebSocketKey(key) {
  if (typeof key !== 'string') return false;
  try {
    const decoded = Buffer.from(key, 'base64');
    return decoded.length === 16 && decoded.toString('base64') === key;
  } catch {
    return false;
  }
}

function handleWebSocketUpgrade(req, socket, head = Buffer.alloc(0)) {
  if (socket.destroyed) return;
  const localRequest = validateLocalRequest(req, { requireOrigin: true });
  if (!localRequest.ok) {
    rejectWebSocketUpgrade(socket, localRequest.statusCode, localRequest.message);
    return;
  }
  if (req.method !== 'GET' || req.url !== WEBSOCKET_PATH) {
    rejectWebSocketUpgrade(socket, 404, 'Not Found');
    return;
  }
  if (
    normalizedHeader(req.headers.upgrade) !== 'websocket'
    || !normalizedHeader(req.headers.connection).split(',').map(value => value.trim()).includes('upgrade')
    || req.headers['sec-websocket-version'] !== '13'
  ) {
    rejectWebSocketUpgrade(socket, 400, 'Bad Request');
    return;
  }

  const key = req.headers['sec-websocket-key'];
  if (!isValidWebSocketKey(key)) {
    rejectWebSocketUpgrade(socket, 400, 'Bad Request');
    return;
  }

  const acceptKey = crypto
    .createHash('sha1')
    .update(key + WS_MAGIC_STRING)
    .digest('base64');

  const responseStr =
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + acceptKey + '\r\n' +
    '\r\n';

  socket.write(responseStr, (err) => {
    if (socket.destroyed) return;
    if (err) {
      socket.destroy();
      return;
    }
    socket._cvLastSeen = Date.now();
    socket._cvDraining = false;
    socket._cvDeltaVersion = null;
    socket._cvFrameBuffer = Buffer.alloc(0);
    const wasEmpty = wsClients.size === 0;
    wsClients.add(socket);
    sendInitialData(socket, {
      scanning: wasEmpty || providerDataDirty || !lastBroadcastState,
      staleAt: wasEmpty ? Date.now() : null,
    });
    if (wasEmpty) onFirstWebSocketClient();
    if (head.length > 0) {
      processWebSocketData(socket, head);
    }
  });

  socket.on('data', (buffer) => {
    try {
      processWebSocketData(socket, buffer);
    } catch (err) {
      closeWebSocket(socket, 1002);
    }
  });

  socket.on('close', () => {
    closeWebSocket(socket, null, { sendFrame: false });
  });

  socket.on('error', () => {
    closeWebSocket(socket, null, { sendFrame: false });
  });
}

function processWebSocketData(socket, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return;
  socket._cvFrameBuffer = socket._cvFrameBuffer && socket._cvFrameBuffer.length > 0
    ? Buffer.concat([socket._cvFrameBuffer, buffer])
    : buffer;

  if (socket._cvFrameBuffer.length > WS_MAX_BUFFER_BYTES) {
    closeWebSocket(socket, 1009);
    return;
  }

  while (!socket.destroyed && socket._cvFrameBuffer.length > 0) {
    const consumed = handleWebSocketFrame(socket, socket._cvFrameBuffer);
    if (consumed === 0) break;
    if (consumed < 0) {
      closeWebSocket(socket, Math.abs(consumed));
      return;
    }
    socket._cvFrameBuffer = socket._cvFrameBuffer.slice(consumed);
  }
}

function handleWebSocketFrame(socket, buffer) {
  if (buffer.length < 2) return 0;

  const firstByte = buffer[0];
  const secondByte = buffer[1];

  const isFinal = (firstByte & 0x80) !== 0;
  const reservedBits = firstByte & 0x70;
  const opcode = firstByte & 0x0f;
  const isMasked = (secondByte & 0x80) !== 0;
  const isControlFrame = opcode >= 0x8;
  if (reservedBits !== 0 || !isFinal || !isMasked) return -1002;
  if (![0x1, 0x8, 0x9, 0xa].includes(opcode)) {
    return opcode === 0x2 ? -1003 : -1002;
  }

  let payloadLength = secondByte & 0x7f;
  let offset = 2;

  if (payloadLength === 126) {
    if (isControlFrame) return -1002;
    if (buffer.length < 4) return 0;
    payloadLength = buffer.readUInt16BE(2);
    if (payloadLength < 126) return -1002;
    offset = 4;
  } else if (payloadLength === 127) {
    if (isControlFrame) return -1002;
    if (buffer.length < 10) return 0;
    const extendedLength = buffer.readBigUInt64BE(2);
    if ((extendedLength & (1n << 63n)) !== 0n || extendedLength < 65_536n) return -1002;
    if (extendedLength > BigInt(WS_MAX_PAYLOAD_BYTES)) return -1009;
    payloadLength = Number(extendedLength);
    offset = 10;
  }

  if (isControlFrame && payloadLength > 125) return -1002;
  if (payloadLength > WS_MAX_PAYLOAD_BYTES) return -1009;

  if (buffer.length < offset + 4) return 0;
  const maskKey = buffer.slice(offset, offset + 4);
  offset += 4;

  if (buffer.length < offset + payloadLength) return 0;

  const payload = buffer.slice(offset, offset + payloadLength);
  for (let i = 0; i < payload.length; i++) {
    payload[i] ^= maskKey[i % 4];
  }
  socket._cvLastSeen = Date.now();

  switch (opcode) {
    case 0x1:
      handleTextMessage(socket, payload.toString('utf-8'));
      break;
    case 0x8:
      if (payloadLength === 1) return -1002;
      closeWebSocket(socket, 1000);
      break;
    case 0x9:
      writeWebSocketFrame(socket, createWebSocketFrame(payload, 0xa), 'protocol-pong');
      break;
    case 0xa:
      socket._cvLastSeen = Date.now();
      break;
  }
  return offset + payloadLength;
}

function closeWebSocket(socket, code = 1000, { sendFrame = true } = {}) {
  if (!socket) return;
  const removed = wsClients.delete(socket);
  if (socket._cvInitialTimer) {
    clearTimeout(socket._cvInitialTimer);
    socket._cvInitialTimer = null;
  }
  socket._cvPendingControls = null;
  socket._cvNeedsFullUpdate = false;
  socket._cvDraining = false;
  if (removed && wsClients.size === 0) onLastWebSocketClient();
  if (!sendFrame || socket.destroyed || !socket.writable) return;

  const frame = code == null
    ? createWebSocketFrame('', 0x8)
    : (() => {
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(code, 0);
        return createWebSocketFrame(payload, 0x8);
      })();
  try {
    socket.end(frame);
  } catch {
    socket.destroy();
  }
}

function handleTextMessage(socket, message) {
  try {
    const data = JSON.parse(message);
    if (data.type === 'ping') {
      wsSend(socket, { type: 'pong', timestamp: Date.now() });
    } else if (data.type === 'hello') {
      // Only v2 clients share the keyed baseline; cached v1 tabs stay on full updates.
      socket._cvDeltaVersion = data.deltas === true && data.deltaVersion === 2 ? 2 : null;
    } else if (data.type === 'resync') {
      // A delta client lost its patch baseline (missed frame or seq mismatch)
      // and needs a full snapshot to resume patching. SV-3: a resync burst
      // must not re-collect providers and re-frame every peer per request, so
      // within the fresh window the canonical snapshot answers instead — still
      // a full init, so the client rebuilds its baseline and its watchdog
      // clears; a watchdog retry (10 s) lands past the window and collects.
      const fresh = Date.now() - lastResyncFreshAt >= RESYNC_FRESH_WINDOW_MS;
      if (fresh) lastResyncFreshAt = Date.now();
      sendInitialData(socket, fresh ? { forceFresh: true } : {});
    } else if (data.type === 'focus-external') {
      handleWsFocusExternal(socket, data);
    }
  } catch { /* ignore */ }
}

const FOCUS_EXTERNAL_MIN_INTERVAL_MS = 500;
const FOCUS_EXTERNAL_MAX_RESPONSE_BYTES = 4096;

function handleWsFocusExternal(socket, data) {
  if (socket._cvFocusExternalInFlight) {
    wsSend(socket, { type: 'focus-external-result', ok: false, reason: 'busy' });
    return;
  }
  const now = Date.now();
  if (socket._cvLastFocusExternalAt && (now - socket._cvLastFocusExternalAt) < FOCUS_EXTERNAL_MIN_INTERVAL_MS) {
    wsSend(socket, { type: 'focus-external-result', ok: false, reason: 'rate_limited' });
    return;
  }
  const threadId = boundedFocusId(data?.threadId);
  const subagentId = boundedFocusId(data?.subagentId);
  const childThreadId = boundedFocusId(data?.childThreadId);
  if (!threadId || subagentId === false || childThreadId === false) {
    wsSend(socket, { type: 'focus-external-result', ok: false, reason: 'invalid_request' });
    return;
  }
  const token = readBridgeTokenFile();
  if (!token) {
    wsSend(socket, { type: 'focus-external-result', ok: false, reason: 'unconfigured' });
    return;
  }
  const bodyObj = { threadId };
  if (subagentId) bodyObj.subagentId = subagentId;
  if (childThreadId) bodyObj.childThreadId = childThreadId;
  const bodyStr = JSON.stringify(bodyObj);
  const port = resolveHobotnicaFocusPort();

  socket._cvFocusExternalInFlight = true;
  socket._cvLastFocusExternalAt = now;

  let replied = false;
  const reply = (payload) => {
    if (replied) return;
    replied = true;
    socket._cvFocusExternalInFlight = false;
    if (!socket.destroyed && socket.writable) {
      wsSend(socket, { type: 'focus-external-result', ...payload });
    }
  };

  // Fixed loopback target only: never trust or forward any URL from client or push payloads.
  const req = http.request({
    hostname: LOOPBACK_HOST,
    port,
    method: 'POST',
    path: '/api/cockpit/focus',
    headers: {
      Host: `${LOOPBACK_HOST}:${port}`,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(bodyStr),
      Authorization: `Bearer ${token}`,
    },
  }, (res) => {
    const statusCode = Number(res.statusCode) || 0;
    const chunks = [];
    let totalBytes = 0;
    let truncated = false;
    res.on('data', (chunk) => {
      if (truncated) return;
      totalBytes += chunk.length;
      if (totalBytes > FOCUS_EXTERNAL_MAX_RESPONSE_BYTES) {
        const remaining = FOCUS_EXTERNAL_MAX_RESPONSE_BYTES - (totalBytes - chunk.length);
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        truncated = true;
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => {
      let parsed = null;
      if (chunks.length > 0 && !truncated) {
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          parsed = null;
        }
      }
      if (statusCode === 202 || parsed?.delivered === false) {
        reply({ ok: false, delivered: false, statusCode, reason: 'no_cockpit' });
        return;
      }
      if (statusCode === 200) {
        reply({ ok: true, delivered: true, statusCode });
        return;
      }
      reply({ ok: false, statusCode });
    });
    res.on('error', () => {
      reply({ ok: false, reason: 'unreachable' });
    });
  });
  req.setTimeout(2000, () => {
    req.destroy(new Error('timeout'));
  });
  req.on('error', (err) => {
    reply({
      ok: false,
      reason: err?.message === 'timeout' ? 'timeout' : 'unreachable',
    });
  });
  req.on('close', () => {
    socket._cvFocusExternalInFlight = false;
  });
  req.end(bodyStr);
}

function createWebSocketFrame(data, opcode = 0x1) {
  const isBuffer = Buffer.isBuffer(data);
  const payload = isBuffer ? data : Buffer.from(String(data), 'utf-8');
  const length = payload.length;

  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }

  return Buffer.concat([header, payload]);
}

function wsSend(socket, data) {
  try {
    // A later init supersedes a snapshot error, and vice versa.
    const control = data.type === 'snapshot-error' ? 'init' : data.type;
    writeWebSocketFrame(socket, createWebSocketFrame(JSON.stringify(data)), control);
  } catch {
    closeWebSocket(socket, null, { sendFrame: false });
  }
}

function wsBroadcast(fullMessage, serializedDelta = null, except = null) {
  // Frames are built lazily: a fleet of delta-capable clients never pays for
  // serializing the full payload, and vice versa.
  let fullFrame = null;
  let deltaFrame = null;
  for (const socket of wsClients) {
    if (socket === except) continue;
    if (socket._cvDraining) {
      writeWebSocketFrame(socket, null, 'update');
      continue;
    }
    if (serializedDelta && socket._cvDeltaVersion === 2) {
      if (!deltaFrame) deltaFrame = createWebSocketFrame(serializedDelta);
      writeWebSocketFrame(socket, deltaFrame, 'update');
    } else {
      if (!fullFrame) fullFrame = createWebSocketFrame(JSON.stringify(fullMessage));
      writeWebSocketFrame(socket, fullFrame, 'update');
    }
  }
}

function writeWebSocketFrame(socket, frame, kind = null) {
  if (!socket || socket.destroyed || !socket.writable) {
    closeWebSocket(socket, null, { sendFrame: false });
    return false;
  }
  if ((socket.writableLength || 0) > WS_BACKPRESSURE_BYTES) {
    serverPerf.skippedWrites++;
    closeWebSocket(socket, null);
    return false;
  }
  if (socket._cvDraining) {
    serverPerf.skippedWrites++;
    if (kind === 'update') {
      // The next delta would be based on a frame this socket never received.
      socket._cvNeedsFullUpdate = true;
    } else if (kind) {
      socket._cvPendingControls ??= new Map();
      socket._cvPendingControls.set(kind, frame);
    }
    return false;
  }
  try {
    const ok = socket.write(frame);
    if (!ok) {
      socket._cvDraining = true;
      socket.once('drain', () => flushWebSocket(socket));
    }
    return ok;
  } catch {
    closeWebSocket(socket, null, { sendFrame: false });
    return false;
  }
}

function flushWebSocket(socket) {
  socket._cvDraining = false;
  for (const [kind, frame] of socket._cvPendingControls || []) {
    socket._cvPendingControls.delete(kind);
    if (!writeWebSocketFrame(socket, frame)) return;
  }
  if (socket._cvNeedsFullUpdate) {
    socket._cvNeedsFullUpdate = false;
    // A queued init can report a pending scan before the next broadcast does.
    const staleAt = lastBroadcastScan.staleAt ?? provisionalInitStaleAt;
    wsSend(socket, {
      type: 'update',
      ...lastBroadcastState,
      scanning: lastBroadcastScan.scanning || provisionalInitStaleAt !== null,
      staleAt,
      server: SERVER_IDENTITY,
      seq: broadcastSeq,
      timestamp: Date.now(),
    });
  }
}

// EN-9 — a tick this late means the server process itself was paused (laptop
// sleep, SIGSTOP), not that every client went silent: on wake the timer runs
// before the sockets' queued frames are read. Such a tick refreshes every
// socket's last-seen time and only pings, so a wake never closes every tab.
function heartbeatTick(now = Date.now()) {
  const paused = lastHeartbeatAt > 0 && now - lastHeartbeatAt > 2 * WS_HEARTBEAT_INTERVAL_MS;
  lastHeartbeatAt = now;
  const pingFrame = createWebSocketFrame(String(now), 0x9);
  for (const socket of wsClients) {
    if (!socket || socket.destroyed) {
      closeWebSocket(socket, null, { sendFrame: false });
      continue;
    }
    if (paused) {
      socket._cvLastSeen = now;
    } else if (now - (socket._cvLastSeen || now) > WS_STALE_AFTER_MS) {
      closeWebSocket(socket, null);
      continue;
    }
    writeWebSocketFrame(socket, pingFrame);
  }
}

function startWebSocketHeartbeat() {
  if (heartbeatTimer) return;
  lastHeartbeatAt = Date.now();
  heartbeatTimer = setInterval(() => heartbeatTick(), WS_HEARTBEAT_INTERVAL_MS);
}

// ─── Data broadcast ────────────────────────────────

function sendInitialData(socket, { scanning = null, staleAt = null, forceFresh = false } = {}) {
  try {
    // Serve the canonical delta baseline immediately whenever one exists, so a
    // connecting client never waits on a scan and every delta client shares the
    // same patch baseline. Two cases must instead collect inline and advance the
    // sequence:
    //   - a cold server with no snapshot, because the init frame is the client's
    //     first full state and must carry real sessions/teams/usage; and
    //   - an explicit `resync`, where the client has lost its patch baseline and
    //     needs one that strictly supersedes the delta it failed on. Re-sending
    //     the current sequence would leave it unable to resume patching.
    // Both passes are bounded (active transcripts only) and no longer the
    // multi-second scan that originally justified deferring them.
    let state = lastBroadcastState;
    let seq = broadcastSeq;
    let replacesBaseline = !state || forceFresh;
    let rejectedFreshSnapshot = false;
    if (replacesBaseline) {
      const previousSnapshot = sessionCollectionSnapshot;
      const clientSnapshot = collectSessionsForClients({
        force: true,
        reason: forceFresh ? 'ws-resync' : 'ws-init',
      });
      if (clientSnapshot.sessions.length === 0
        && (state?.sessions.length > 0 || previousSnapshot?.sessions.length > 0)) {
        // A failed/reentrant forced collect must not erase a known roster or
        // advance peers to an empty delta baseline.
        if (state?.sessions.length > 0) replacesBaseline = false;
        else {
          clientSnapshot.sessions = previousSnapshot.sessions;
          clientSnapshot.collisions = previousSnapshot.collisions;
        }
        rejectedFreshSnapshot = true;
        sessionCollectionSnapshot = previousSnapshot;
        providerSessionsDirty = true;
        providerDataDirty = true;
        lastBroadcastStamp = -1;
        sessionSnapshotStaleAt ??= Date.now();
      }
      if (replacesBaseline) {
        const compacted = compactGitEventsForWire(clientSnapshot.sessions);
        state = {
          sessions: compacted.sessions,
          gitEventFields: compacted.gitEventFields,
          gitEventStringTables: compacted.gitEventStringTables,
          gitEventsById: compacted.gitEventsById,
          collisions: clientSnapshot.collisions,
          teams: getTeamsCached({ force: true }),
          usage: usageQuota.fetchUsage(),
        };
        broadcastSeq++;
        seq = broadcastSeq;
        lastBroadcastState = state;
        lastBroadcastKeyedState = keyedBroadcastState(state);
        const serializedState = JSON.stringify(state);
        lastBroadcastSignature = crypto.createHash('sha1').update(serializedState).digest('hex');
        lastBroadcastStamp = rejectedFreshSnapshot ? -1 : cacheStampCounter;
        serverPerf.lastBroadcastStateBytes = Buffer.byteLength(serializedState);
      }
    }
    const isScanning = rejectedFreshSnapshot || (scanning === null
      ? sessionScanRunning || (replacesBaseline
        ? sessionCollectionSnapshot?.generation !== sessionDirtyGeneration
        : providerDataDirty)
      : scanning);
    const snapshotStaleAt = isScanning
      ? staleAt || sessionSnapshotStaleAt || serverPerf.lastDirty?.at || Date.now()
      : null;
    if (isScanning) {
      provisionalInitStaleAt = snapshotStaleAt;
    } else if (replacesBaseline) {
      provisionalInitStaleAt = null;
      lastDeltaSnapshotAt = Date.now();
      providerDataDirty = false;
    }
    const initialMessage = {
      type: 'init',
      sessions: state.sessions,
      gitEventFields: state.gitEventFields,
      gitEventStringTables: state.gitEventStringTables,
      gitEventsById: state.gitEventsById,
      collisions: state.collisions,
      teams: state.teams,
      usage: state.usage,
      server: SERVER_IDENTITY,
      seq,
      scanning: isScanning,
      staleAt: snapshotStaleAt,
      timestamp: Date.now(),
    };
    wsSend(socket, initialMessage);
    if (replacesBaseline) {
      // Every delta client shares this sequence. Peers need the new full state,
      // but not the requesting client's init/boot semantics.
      lastBroadcastScan = { scanning: isScanning, staleAt: snapshotStaleAt };
      wsBroadcast({ ...initialMessage, type: 'update' }, null, socket);
    }
  } catch (err) {
    replySnapshotUnavailable(socket, err);
  }
}

// VB-8 — the reply to an init or resync whose fresh collection failed, so the
// client never waits on a swallowed failure: the retained canonical baseline,
// marked scanning so the client knows it may be stale (the next broadcast then
// sends a full update), or an explicit `snapshot-error` when no baseline
// exists yet.
function replySnapshotUnavailable(socket, err) {
  console.warn('[WS] Snapshot for a client failed:', err?.message || err);
  const state = lastBroadcastState;
  if (!state) {
    wsSend(socket, { type: 'snapshot-error', code: 'snapshot-unavailable', server: SERVER_IDENTITY, timestamp: Date.now() });
    return;
  }
  provisionalInitStaleAt = sessionSnapshotStaleAt || serverPerf.lastDirty?.at || Date.now();
  wsSend(socket, {
    type: 'init',
    sessions: state.sessions,
    gitEventFields: state.gitEventFields,
    gitEventStringTables: state.gitEventStringTables,
    gitEventsById: state.gitEventsById,
    collisions: state.collisions,
    teams: state.teams,
    usage: state.usage,
    server: SERVER_IDENTITY,
    seq: broadcastSeq,
    scanning: true,
    staleAt: provisionalInitStaleAt,
    timestamp: Date.now(),
  });
}

let watchDebounce = null;
let watchRefreshDebounce = null;
let hookOverlayExpiryTimer = null;
let hobotnicaPushExpiryTimer = null;
let hookOverlayBroadcastTimer = null;
let dynamicWatchRetireTimer = null;
let heartbeatTimer = null;
let lastHeartbeatAt = 0;
let watcherSchedulerTimer = null;
let perfSampleTimer = null;
let startupTimer = null;
const watchRetryTimers = new Map();
let lastBroadcastSignature = null;
// Coarse counter bumped on any cache invalidation; used to skip the broadcast
// SHA when nothing relevant has changed since the last broadcast.
let cacheStampCounter = 0;
let lastBroadcastStamp = -1;
let providerDataDirty = true;
let providerSessionsDirty = true;
let teamsDirty = true;
let lastReconciliationAt = 0;
// Delta broadcasting: canonical {sessions, teams, usage} state matching the
// last frame sent to clients, plus a monotonic sequence number so delta
// clients can detect a broken patch chain and ask for a resync.
let broadcastSeq = 0;
let lastBroadcastState = null;
let lastBroadcastScan = { scanning: false, staleAt: null };
let lastBroadcastKeyedState = null;
let lastDeltaSnapshotAt = 0;
// SV-3 — when a resync last took the fresh-collect path (see RESYNC_FRESH_WINDOW_MS).
let lastResyncFreshAt = 0;
let provisionalInitStaleAt = null;
let sessionDirtyGeneration = 1;
let sessionCollectionSnapshot = null;
let sessionScanRunning = false;
let sessionScanSchedulerRunning = false;
let sessionScanTimer = null;
let sessionSnapshotStaleAt = Date.now();
let lastSessionScanDurationMs = 0;
let nextSessionScanAt = 0;
let pendingWatchPathRefresh = false;
let pendingBroadcastReason = null;
const activeProjectGitState = new Map();
const lastCanonicalActiveProjects = new Set();
const recentDirtyMarks = new Map();
const activeWatchers = new Map();
const recursiveWatchFallbacks = new Map();
const watchProbeSignatures = new Map();
let latestWatchDescriptors = [];
let selectedWatchDescriptors = new Map();
let activeProbeDescriptors = new Map();
let dynamicWatchersEnabled = false;
const eventLoopDelayMonitor = monitorEventLoopDelay({ resolution: 20 });
let lastEventLoopUtilization = performance.eventLoopUtilization();
let lastProcessCpuUsage = process.cpuUsage();
let lastCpuUsageSampleAt = 0;
let lastGitPerfSample = null;
let lastTailPerfSample = null;
let lastLinuxWatchSampleAt = 0;
let lastGitStateScanAt = 0;
const perfDiagnostics = {
  memory: null,
  eventLoop: null,
  processErrors: {
    unhandledRejections: {
      count: 0,
      lastOccurredAt: null,
      lastReason: null,
    },
    uncaughtExceptions: {
      count: 0,
      lastOccurredAt: null,
      lastMessage: null,
    },
  },
  gitRate: null,
  tailRate: null,
  linuxWatchers: {
    supported: process.platform === 'linux',
    sampledAt: null,
    inotifyFds: null,
    watchEntries: null,
    error: null,
  },
};
const serverPerf = {
  broadcasts: [],
  skippedWrites: 0,
  lastBroadcast: null,
  activeWatchPaths: 0,
  recursiveWatchFallbacks: 0,
  watchFailures: 0,
  watchFailureDetails: [],
  fallbackScans: 0,
  fallbackChanges: 0,
  fallbackEntriesScanned: 0,
  configuredWatchPaths: 0,
  canonicalWatchPaths: 0,
  stableWatchPaths: 0,
  dynamicWatchPathsRequested: 0,
  dynamicWatchPaths: 0,
  dynamicWatchPathsDropped: 0,
  probeWatchPaths: 0,
  probeScans: 0,
  probeChanges: 0,
  reconciliations: 0,
  dirtyMarks: 0,
  dirtyMarksCoalesced: 0,
  gitStateScans: 0,
  gitStateChanges: 0,
  gitStateProjects: 0,
  lastDirty: null,
  lastBroadcastStateBytes: 0,
};
const teamsCache = {
  at: 0,
  teams: [],
};

const BROADCAST_POLL_INTERVAL = 2000;
const BROADCAST_DEBOUNCE_MS = 100;
const SESSION_SCAN_BACKOFF_MIN_MS = 250;
const SESSION_SCAN_BACKOFF_MAX_MS = 15_000;
// SV-8 — the next transcript scan waits three times the last one, so
// scanning never holds the main thread more than about 25 % of the time.
// Hook overlays bypass it, as before.
const SESSION_SCAN_BACKOFF_FACTOR = 3;
const TEAMS_CACHE_TTL_MS = 5000;
// Delta clients still get a periodic full snapshot as a self-healing floor.
// SV-5: deltas reconstruct the full state exactly (the live v2-versus-legacy
// oracle matched every frame), and the floor carried half of all bytes at
// 20 s, so it is 2 minutes. Sequence gaps and failed patches still resync
// at once. The override exists for smokes that wait on a real floor.
const DELTA_SNAPSHOT_INTERVAL_MS = Math.min(600_000, Math.max(
  1_000,
  Number(process.env.CLAUDEVILLE_DELTA_SNAPSHOT_INTERVAL_MS || 120_000) || 120_000,
));
const DELTA_MAX_PATCH_OPS = 500;

function normalizeServerDirtyDescriptor(value = 'watch', provider = null) {
  const input = value && typeof value === 'object'
    ? value
    : { reason: value, provider, kind: 'reconcile' };
  return {
    provider: input.provider ? String(input.provider).toLowerCase() : null,
    path: input.path ? path.resolve(String(input.path)) : null,
    kind: input.kind || 'reconcile',
    reason: String(input.reason || 'watch'),
    sessionId: input.sessionId ? String(input.sessionId) : null,
    project: input.project ? path.resolve(String(input.project)) : null,
  };
}

function dirtyDescriptorKey(dirty) {
  return [
    dirty.provider || '',
    dirty.kind || '',
    dirty.path || '',
    dirty.sessionId || '',
    dirty.project || '',
  ].join('|');
}

function markProviderDataDirty(value = 'watch', provider = null, { coalesce = true } = {}) {
  const dirty = normalizeServerDirtyDescriptor(value, provider);
  const now = Date.now();
  const dirtyKey = dirtyDescriptorKey(dirty);
  const previousMark = recentDirtyMarks.get(dirtyKey);
  if (
    coalesce
    && previousMark
    && now - previousMark.at < BROADCAST_DEBOUNCE_MS
    && lastBroadcastStamp < previousMark.stamp
  ) {
    serverPerf.dirtyMarksCoalesced++;
    return false;
  }

  if (sessionSnapshotStaleAt === null) sessionSnapshotStaleAt = now;
  sessionDirtyGeneration++;
  providerDataDirty = true;
  if (dirty.kind !== 'overlay') providerSessionsDirty = true;
  if (dirty.kind === 'teams'
    || (dirty.provider === 'claude' && ['discovery', 'metadata', 'reconcile'].includes(dirty.kind))
    || (!dirty.provider && dirty.kind === 'reconcile')) {
    teamsDirty = true;
  }
  cacheStampCounter++;
  recentDirtyMarks.delete(dirtyKey);
  recentDirtyMarks.set(dirtyKey, { at: now, stamp: cacheStampCounter });
  while (recentDirtyMarks.size > 512) {
    const oldest = recentDirtyMarks.keys().next().value;
    if (oldest === undefined) break;
    recentDirtyMarks.delete(oldest);
  }
  serverPerf.dirtyMarks++;
  serverPerf.lastDirty = { ...dirty, at: now };
  if (dirty.kind !== 'overlay') invalidateSessionCaches({ provider: dirty.provider, dirty });
  else scheduleHookOverlayBroadcast(dirty.reason);
  if (process.env.DEBUG_WATCH) {
    const scope = dirty.provider ? ` provider=${dirty.provider}` : ' provider=all';
    console.log(`[Watch] dirty: ${dirty.reason} kind=${dirty.kind}${scope}`);
  }
  return true;
}

function updateCanonicalActiveProjects(sessions = []) {
  const projects = [];
  const seen = new Set();
  for (const session of sessions) {
    const project = session?.project;
    if (!project || seen.has(project)) continue;
    seen.add(project);
    projects.push(project);
    if (projects.length >= GIT_STATE_MAX_PROJECTS) break;
  }
  lastCanonicalActiveProjects.clear();
  projects.forEach((project) => lastCanonicalActiveProjects.add(project));
}

function sessionScanBackoffMs() {
  return Math.max(
    SESSION_SCAN_BACKOFF_MIN_MS,
    Math.min(SESSION_SCAN_BACKOFF_MAX_MS, Math.round(SESSION_SCAN_BACKOFF_FACTOR * lastSessionScanDurationMs)),
  );
}

function scheduleHookOverlayBroadcast(reason) {
  if (shutdownStarted || hookOverlayBroadcastTimer) return;
  hookOverlayBroadcastTimer = setTimeout(() => {
    hookOverlayBroadcastTimer = null;
    if (shutdownStarted) return;
    broadcastUpdate({ overlayOnly: true, reason });
    // Hook delivery never consumes or postpones the pending transcript pass.
    if (providerSessionsDirty && wsClients.size > 0) {
      scheduleCoordinatedSessionWork({ broadcastReason: 'hook-transcript-follow-up' });
    }
  }, 0);
}

function scheduleCoordinatedSessionWork({ refreshWatchPaths: refresh = false, broadcastReason = null } = {}) {
  if (shutdownStarted) return;
  if (refresh) pendingWatchPathRefresh = true;
  if (broadcastReason) pendingBroadcastReason = broadcastReason;
  if (sessionScanTimer || sessionScanSchedulerRunning) return;
  const delay = providerSessionsDirty ? Math.max(0, nextSessionScanAt - Date.now()) : 0;
  sessionScanTimer = setTimeout(runCoordinatedSessionWork, delay);
}

function runCoordinatedSessionWork() {
  sessionScanTimer = null;
  if (shutdownStarted) return;
  sessionScanSchedulerRunning = true;
  const refresh = pendingWatchPathRefresh;
  const reason = pendingBroadcastReason;
  pendingWatchPathRefresh = false;
  pendingBroadcastReason = null;

  try {
    const snapshot = collectSessionSnapshot({ reason: reason || 'watch-refresh' });
    if (!snapshot || snapshot.generation !== sessionDirtyGeneration) {
      if (refresh) pendingWatchPathRefresh = true;
      if (reason) pendingBroadcastReason = reason;
      return;
    }
    if (refresh) refreshWatchPaths(null, { sessions: snapshot.live });
    if (reason && wsClients.size > 0) broadcastUpdate({ reason });
  } catch (err) {
    console.error('[Watch] Failed to coordinate session refresh:', err.message);
    if (refresh) pendingWatchPathRefresh = true;
    if (reason) pendingBroadcastReason = reason;
  } finally {
    sessionScanSchedulerRunning = false;
    if (pendingWatchPathRefresh || pendingBroadcastReason) {
      scheduleCoordinatedSessionWork();
    }
  }
}

function collectSessionSnapshot({ force = false, reason = 'collection' } = {}) {
  if (!providerSessionsDirty && sessionCollectionSnapshot?.generation === sessionDirtyGeneration) {
    return sessionCollectionSnapshot;
  }
  if (sessionScanRunning) {
    scheduleCoordinatedSessionWork({ broadcastReason: wsClients.size > 0 ? reason : null });
    return null;
  }
  const overlayOnly = !force && !providerSessionsDirty;
  if (!force && !overlayOnly && Date.now() < nextSessionScanAt) return null;

  const generation = sessionDirtyGeneration;
  const startedAt = Date.now();
  sessionScanRunning = true;
  try {
    const live = getAllSessions(ACTIVE_THRESHOLD_MS, { force, overlayOnly });
    updateCanonicalActiveProjects(live);
    const sessions = sessionResidency.merge(live);
    const collisions = detectCollisions(sessions);
    const elapsed = Date.now() - startedAt;
    if (!overlayOnly) lastSessionScanDurationMs = elapsed;
    sessionCollectionSnapshot = {
      generation,
      live,
      sessions,
      collisions,
      collectedAt: Date.now(),
      elapsed,
      reason,
    };
    if (generation === sessionDirtyGeneration) {
      sessionSnapshotStaleAt = null;
      providerSessionsDirty = false;
    }
  } finally {
    sessionScanRunning = false;
    if (!overlayOnly) nextSessionScanAt = Date.now() + sessionScanBackoffMs();
  }

  if (generation !== sessionDirtyGeneration) {
    scheduleCoordinatedSessionWork({ broadcastReason: wsClients.size > 0 ? 'scan-follow-up' : null });
    return null;
  }
  return sessionCollectionSnapshot;
}

// Client-facing session collection. Discovery, canonical project tracking, and
// watch topology all stay on the raw active window; only what reaches a browser
// gets residents folded in, so holding an unresolved tool visible never widens
// the watcher footprint.
function collectSessionsForClients({ force = false, allowStale = false, reason = 'client' } = {}) {
  const snapshot = collectSessionSnapshot({ force, reason });
  if (snapshot) return { sessions: snapshot.sessions, collisions: snapshot.collisions };
  if (allowStale && sessionCollectionSnapshot) {
    const live = getCachedSessionsWithOverlays(ACTIVE_THRESHOLD_MS);
    if (live) {
      const sessions = sessionResidency.merge(live);
      // Keep the old generation and scan timing: the pending transcript pass
      // still owns those, even though hooks are visible immediately.
      sessionCollectionSnapshot = {
        ...sessionCollectionSnapshot,
        live,
        sessions,
        collisions: detectCollisions(sessions),
      };
    }
    return {
      sessions: sessionCollectionSnapshot.sessions,
      collisions: sessionCollectionSnapshot.collisions,
    };
  }
  return { sessions: [], collisions: [] };
}

function getTeamsCached({ force = false } = {}) {
  if (!claudeAdapter) return [];
  const now = Date.now();
  if (!force && !teamsDirty && now - teamsCache.at < TEAMS_CACHE_TTL_MS) {
    return teamsCache.teams;
  }
  const teams = claudeAdapter.getTeams();
  teamsCache.at = now;
  teamsCache.teams = teams;
  if (teamsDirty) cacheStampCounter++;
  teamsDirty = false;
  return teams;
}

function escapeJsonPointerToken(token) {
  return String(token).replace(/~/g, '~0').replace(/\//g, '~1');
}

function keyedBroadcastState(state) {
  const sessionsById = Object.create(null);
  const sessionOrder = [];
  for (const session of state.sessions) {
    if (session?.sessionId === null || session?.sessionId === undefined) return null;
    const id = String(session.sessionId);
    if (!id.trim() || Object.hasOwn(sessionsById, id)) return null;
    sessionsById[id] = session;
    sessionOrder.push(id);
  }
  return {
    sessionsById,
    sessionOrder,
    gitEventFields: state.gitEventFields,
    gitEventStringTables: state.gitEventStringTables,
    gitEventsById: state.gitEventsById,
    collisions: state.collisions,
    teams: state.teams,
    usage: state.usage,
  };
}

// SV-5 — an array whose items carry unique keys (the session ids of
// `sessionOrder`, the ids of `lastResults` rows) is diffed by key, so a new
// result or a session moving to the front is one insert (and one removal)
// rather than a shift that rewrites every later index. Items that keep their
// relative order (a longest increasing run) stay and are diffed in place;
// the rest are removed and re-added. Applied in order, the ops rebuild
// `next` exactly, with RFC 6902 array add (insert) and remove semantics.
function arrayItemKey(item) {
  if (typeof item === 'string') return item ? `s:${item}` : null;
  if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.id === 'string' && item.id) return `o:${item.id}`;
  return null;
}

function uniqueArrayKeys(list) {
  const keys = [];
  const seen = new Set();
  for (const item of list) {
    const key = arrayItemKey(item);
    if (key === null || seen.has(key)) return null;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

// Mask of one longest strictly increasing subsequence of `values`.
function increasingRunMask(values) {
  const tails = [];
  const tailIndex = [];
  const previous = new Array(values.length).fill(-1);
  for (let index = 0; index < values.length; index++) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (tails[middle] < values[index]) low = middle + 1;
      else high = middle;
    }
    if (low > 0) previous[index] = tailIndex[low - 1];
    tails[low] = values[index];
    tailIndex[low] = index;
  }
  const mask = new Array(values.length).fill(false);
  for (let index = tailIndex[tails.length - 1] ?? -1; index >= 0; index = previous[index]) mask[index] = true;
  return mask;
}

function appendKeyedArrayOps(prev, next, basePath, ops) {
  const prevKeys = uniqueArrayKeys(prev);
  const nextKeys = prevKeys && uniqueArrayKeys(next);
  if (!nextKeys) return false;
  // Same keys at the same positions: the index-wise diff is already minimal.
  if (prevKeys.length === nextKeys.length && prevKeys.every((key, index) => key === nextKeys[index])) return false;
  const nextIndex = new Map(nextKeys.map((key, index) => [key, index]));
  const keys = [];
  const items = [];
  for (let index = prev.length - 1; index >= 0; index--) {
    if (!nextIndex.has(prevKeys[index])) ops.push({ op: 'remove', path: `${basePath}/${index}` });
  }
  prevKeys.forEach((key, index) => {
    if (!nextIndex.has(key)) return;
    keys.push(key);
    items.push(prev[index]);
  });
  const stays = increasingRunMask(keys.map(key => nextIndex.get(key)));
  for (let index = keys.length - 1; index >= 0; index--) {
    if (stays[index]) continue;
    ops.push({ op: 'remove', path: `${basePath}/${index}` });
    keys.splice(index, 1);
    items.splice(index, 1);
  }
  let kept = 0;
  for (let index = 0; index < next.length && ops.length <= DELTA_MAX_PATCH_OPS; index++) {
    if (kept < keys.length && keys[kept] === nextKeys[index]) {
      appendJsonPatchOps(items[kept], next[index], `${basePath}/${index}`, ops);
      kept++;
    } else {
      ops.push({ op: 'add', path: `${basePath}/${index}`, value: next[index] });
    }
  }
  return true;
}

// Minimal JSON-Patch (RFC 6902 subset: add/replace/remove) diff. Session
// identities are object keys; sessionOrder and other arrays are diffed by
// item key when every item has a unique one, else index-wise.
function appendJsonPatchOps(prev, next, basePath, ops) {
  if (prev === next || ops.length > DELTA_MAX_PATCH_OPS) return;
  const prevIsArray = Array.isArray(prev);
  const nextIsArray = Array.isArray(next);
  if (prevIsArray && nextIsArray) {
    if (appendKeyedArrayOps(prev, next, basePath, ops)) return;
    const shared = Math.min(prev.length, next.length);
    for (let i = 0; i < shared; i++) {
      appendJsonPatchOps(prev[i], next[i], `${basePath}/${i}`, ops);
    }
    for (let i = prev.length - 1; i >= next.length; i--) {
      ops.push({ op: 'remove', path: `${basePath}/${i}` });
    }
    for (let i = prev.length; i < next.length; i++) {
      ops.push({ op: 'add', path: `${basePath}/${i}`, value: next[i] });
    }
    return;
  }
  const prevIsObject = !prevIsArray && prev !== null && typeof prev === 'object';
  const nextIsObject = !nextIsArray && next !== null && typeof next === 'object';
  if (prevIsObject && nextIsObject) {
    for (const key of Object.keys(prev)) {
      if (!Object.hasOwn(next, key)) ops.push({ op: 'remove', path: `${basePath}/${escapeJsonPointerToken(key)}` });
    }
    for (const key of Object.keys(next)) {
      const childPath = `${basePath}/${escapeJsonPointerToken(key)}`;
      if (Object.hasOwn(prev, key)) appendJsonPatchOps(prev[key], next[key], childPath, ops);
      else ops.push({ op: 'add', path: childPath, value: next[key] });
    }
    return;
  }
  ops.push({ op: 'replace', path: basePath, value: next });
}

function createJsonPatch(prevState, nextState) {
  try {
    const ops = [];
    appendJsonPatchOps(prevState, nextState, '', ops);
    return ops;
  } catch {
    return null;
  }
}

function collectBroadcastPayload({ force = false, overlayOnly = false } = {}) {
  const stages = {};
  const stage = (label, fn) => {
    const start = Date.now();
    const value = fn();
    stages[label] = Date.now() - start;
    return value;
  };
  const pendingTranscript = overlayOnly && !force && providerSessionsDirty;
  const sessionSnapshot = stage('sessions', () => {
    if (!pendingTranscript) return collectSessionSnapshot({ force, reason: 'broadcast' });
    const live = getCachedSessionsWithOverlays(ACTIVE_THRESHOLD_MS);
    if (!live) return null;
    const sessions = sessionResidency.merge(live);
    return { sessions, collisions: detectCollisions(sessions), generation: sessionDirtyGeneration };
  });
  if (!sessionSnapshot || sessionSnapshot.generation !== sessionDirtyGeneration) {
    return { payload: null, stages, generation: null };
  }
  const compacted = stage('git-events-wire', () => compactGitEventsForWire(sessionSnapshot.sessions));
  const payload = {
    type: 'update',
    sessions: compacted.sessions,
    gitEventFields: compacted.gitEventFields,
    gitEventStringTables: compacted.gitEventStringTables,
    gitEventsById: compacted.gitEventsById,
    collisions: sessionSnapshot.collisions,
    teams: stage('teams', () => getTeamsCached({ force })),
    usage: stage('usage', () => usageQuota.fetchUsage()),
    server: SERVER_IDENTITY,
    scanning: pendingTranscript,
    staleAt: pendingTranscript ? sessionSnapshotStaleAt : null,
    timestamp: Date.now(),
  };
  return { payload, stages, generation: sessionSnapshot.generation };
}

function broadcastUpdate({ force = false, overlayOnly = false, reason = 'poll' } = {}) {
  if (wsClients.size === 0) return;
  const now = Date.now();
  if (!force && !providerDataDirty && provisionalInitStaleAt === null && !lastBroadcastScan.scanning) return;

  try {
    const collectStart = Date.now();
    const stampAtCollect = cacheStampCounter;
    const { payload, stages, generation } = collectBroadcastPayload({ force, overlayOnly });
    if (!payload || generation !== sessionDirtyGeneration) {
      scheduleCoordinatedSessionWork({ broadcastReason: reason });
      return;
    }

    const sigStart = Date.now();
    let signature = lastBroadcastSignature;
    let signatureSkipped = false;
    let serializedState = null;
    if (force || stampAtCollect !== lastBroadcastStamp || lastBroadcastSignature === null) {
      serializedState = JSON.stringify({
        sessions: payload.sessions,
        gitEventFields: payload.gitEventFields,
        gitEventStringTables: payload.gitEventStringTables,
        gitEventsById: payload.gitEventsById,
        collisions: payload.collisions,
        teams: payload.teams,
        usage: payload.usage,
      });
      signature = crypto
        .createHash('sha1')
        .update(serializedState)
        .digest('hex');
      serverPerf.lastBroadcastStateBytes = Buffer.byteLength(serializedState);
    } else {
      signatureSkipped = true;
    }
    stages.signature = Date.now() - sigStart;

    const scanChanged = lastBroadcastScan.scanning !== payload.scanning
      || (provisionalInitStaleAt !== null && !payload.scanning);
    if ((signatureSkipped || signature === lastBroadcastSignature) && !scanChanged) {
      // Stamp or payload matched; nothing changed since the last broadcast.
      if (generation === sessionDirtyGeneration && !providerSessionsDirty) providerDataDirty = false;
      lastBroadcastStamp = payload.scanning ? -1 : stampAtCollect;
      return;
    }

    const deltaStart = Date.now();
    const nextState = {
      sessions: payload.sessions,
      gitEventFields: payload.gitEventFields,
      gitEventStringTables: payload.gitEventStringTables,
      gitEventsById: payload.gitEventsById,
      collisions: payload.collisions,
      teams: payload.teams,
      usage: payload.usage,
    };
    const nextKeyedState = keyedBroadcastState(nextState);
    const snapshotDue = now - lastDeltaSnapshotAt >= DELTA_SNAPSHOT_INTERVAL_MS;
    const patch = lastBroadcastKeyedState && nextKeyedState && !snapshotDue && !scanChanged
      ? createJsonPatch(lastBroadcastKeyedState, nextKeyedState)
      : null;
    stages.delta = Date.now() - deltaStart;

    if (patch && patch.length === 0) {
      // Structurally identical to the last broadcast (e.g. key-order churn
      // changed the signature); refresh bookkeeping without waking clients.
      lastBroadcastSignature = signature;
      lastBroadcastStamp = payload.scanning ? -1 : stampAtCollect;
      lastBroadcastState = nextState;
      lastBroadcastKeyedState = nextKeyedState;
      if (generation === sessionDirtyGeneration && !providerSessionsDirty) providerDataDirty = false;
      return;
    }

    let serializedDelta = null;
    if (patch && patch.length <= DELTA_MAX_PATCH_OPS) {
      const serializedPatch = JSON.stringify(patch);
      if (serializedState !== null && serializedPatch.length < serializedState.length) {
        const nextSeq = broadcastSeq + 1;
        serializedDelta = `{"type":"update-delta","deltaVersion":2,"baseSeq":${broadcastSeq},"seq":${nextSeq},"patch":${serializedPatch},"timestamp":${payload.timestamp}}`;
      }
    }

    broadcastSeq++;
    payload.seq = broadcastSeq;
    lastBroadcastSignature = signature;
    lastBroadcastStamp = payload.scanning ? -1 : stampAtCollect;
    lastBroadcastState = nextState;
    lastBroadcastScan = { scanning: payload.scanning, staleAt: payload.staleAt };
    lastBroadcastKeyedState = nextKeyedState;
    if (!serializedDelta) lastDeltaSnapshotAt = now;
    wsBroadcast(payload, serializedDelta);
    if (!payload.scanning) provisionalInitStaleAt = null;
    if (generation === sessionDirtyGeneration && !providerSessionsDirty) providerDataDirty = false;
    const elapsed = Date.now() - collectStart;
    serverPerf.lastBroadcast = { elapsed, stages, reason, sessions: payload.sessions.length, clients: wsClients.size, mode: serializedDelta ? 'delta' : 'full', deltaOps: patch ? patch.length : null, ts: now };
    serverPerf.broadcasts.push(serverPerf.lastBroadcast);
    while (serverPerf.broadcasts.length > 25) serverPerf.broadcasts.shift();
    for (const [stage, ms] of Object.entries(stages)) {
      if (ms >= 500) console.log(`[Perf] broadcast ${stage} took ${ms}ms`);
    }
  } catch (err) {
    console.error('[Watch] Failed to process data:', err.message);
  }
}

function debouncedBroadcast() {
  if (watchDebounce) clearTimeout(watchDebounce);
  watchDebounce = setTimeout(() => broadcastUpdate({ reason: 'watch' }), BROADCAST_DEBOUNCE_MS);
}

function scheduleHookOverlayExpiry() {
  if (hookOverlayExpiryTimer) clearTimeout(hookOverlayExpiryTimer);
  const now = Date.now();
  hookOverlay.prune(now);
  const expiries = [
    hookOverlay.nextMergeExpiryAt(now),
    hookOverlay.nextExpiryAt(now),
  ].filter(value => value !== null);
  const expiresAt = expiries.length ? Math.min(...expiries) : null;
  if (expiresAt === null) {
    hookOverlayExpiryTimer = null;
    return;
  }
  hookOverlayExpiryTimer = setTimeout(() => {
    hookOverlayExpiryTimer = null;
    if (shutdownStarted) return;
    markProviderDataDirty(
      { kind: 'overlay', reason: 'hook-overlay-inactive' },
      null,
      { coalesce: false },
    );
    scheduleHookOverlayExpiry();
  }, Math.max(1, expiresAt - now + 5));
  hookOverlayExpiryTimer.unref?.();
}

function scheduleHobotnicaPushExpiry() {
  if (hobotnicaPushExpiryTimer) clearTimeout(hobotnicaPushExpiryTimer);
  const now = Date.now();
  hobotnicaPush.prune(now);
  const expiresAt = hobotnicaPush.nextExpiryAt(now);
  if (expiresAt === null) {
    hobotnicaPushExpiryTimer = null;
    return;
  }
  hobotnicaPushExpiryTimer = setTimeout(() => {
    hobotnicaPushExpiryTimer = null;
    if (shutdownStarted) return;
    markProviderDataDirty(
      { kind: 'overlay', reason: 'hobotnica-push-expiry' },
      null,
      { coalesce: false },
    );
    scheduleHobotnicaPushExpiry();
  }, Math.max(1, expiresAt - now + 5));
  hobotnicaPushExpiryTimer.unref?.();
}

function debouncedWatchRefresh() {
  if (watchRefreshDebounce) clearTimeout(watchRefreshDebounce);
  watchRefreshDebounce = setTimeout(() => {
    watchRefreshDebounce = null;
    refreshWatchPaths();
  }, BROADCAST_DEBOUNCE_MS);
}

setAdapterDataReadyCallback((dirty) => {
  if (shutdownStarted) return;
  markProviderDataDirty(dirty);
  debouncedBroadcast();
});

function scheduleWatchRetry(wp, key, attempt = 0) {
  if (activeWatchers.has(key)) return;
  if (watchRetryTimers.has(key)) return;
  if (!selectedWatchDescriptors.has(key)) return;

  const delay = Math.min(5000, 200 * Math.pow(2, attempt));
  const timer = setTimeout(() => {
    watchRetryTimers.delete(key);
    if (activeWatchers.has(key)) return;
    if (!selectedWatchDescriptors.has(key)) return;
    if (fs.existsSync(wp.path)) {
      refreshWatchPaths();
      if (activeWatchers.has(key)) return;
    }
    if (attempt < 7) scheduleWatchRetry(wp, key, attempt + 1);
  }, delay);
  watchRetryTimers.set(key, timer);
}

function recordWatchFailure(wp, key, err, phase = 'setup') {
  serverPerf.watchFailures++;
  const detail = {
    phase,
    type: wp.type,
    path: wp.path,
    provider: wp.provider || wp.providers?.[0] || null,
    recursive: Boolean(wp.recursive),
    message: err?.message || 'watch failed',
    ts: Date.now(),
  };
  serverPerf.watchFailureDetails.push(detail);
  while (serverPerf.watchFailureDetails.length > 20) serverPerf.watchFailureDetails.shift();
  if (process.env.DEBUG_WATCH) {
    console.log(`[Watch] ${phase} failed for ${key}: ${detail.message}`);
  }
}

function descriptorProviders(wp) {
  if (Array.isArray(wp.providers) && wp.providers.length > 0) return wp.providers;
  return wp.provider ? [wp.provider] : [];
}

function descriptorEventPath(wp, filename = null) {
  if (wp.type !== 'directory' || !filename) return wp.path;
  const candidate = path.resolve(wp.path, String(filename));
  return isContainedPath(wp.path, candidate) ? candidate : wp.path;
}

function descriptorDirtyKind(wp, eventPath) {
  const normalizedPath = String(eventPath || wp.path).toLowerCase();
  const kinds = Array.isArray(wp.kinds) ? wp.kinds : (wp.kind ? [wp.kind] : []);
  if (normalizedPath.includes(`${path.sep}teams${path.sep}`) || normalizedPath.endsWith(`${path.sep}teams`)) return 'teams';
  if (kinds.length === 1) return kinds[0];
  if (normalizedPath.endsWith('.jsonl') && (wp.scopes?.includes('active') || wp.scopes?.includes('recent'))) {
    return 'transcript';
  }
  if (kinds.includes('transcript') && wp.scopes?.includes('active')) return 'transcript';
  if (kinds.includes('metadata')) return 'metadata';
  return kinds[0] || 'discovery';
}

function dirtyDescriptorForWatch(wp, reason, filename = null) {
  const providers = descriptorProviders(wp);
  const sessionIds = Array.isArray(wp.sessionIds) ? wp.sessionIds : (wp.sessionId ? [wp.sessionId] : []);
  const projects = Array.isArray(wp.projects) ? wp.projects : (wp.project ? [wp.project] : []);
  const eventPath = descriptorEventPath(wp, filename);
  return {
    provider: providers.length === 1 ? providers[0] : null,
    path: eventPath,
    kind: descriptorDirtyKind(wp, eventPath),
    reason,
    sessionId: sessionIds.length === 1 ? sessionIds[0] : null,
    project: projects.length === 1 ? projects[0] : null,
  };
}

function markWatchDescriptorDirty(wp, reason, filename = null) {
  markProviderDataDirty(dirtyDescriptorForWatch(wp, reason, filename));
}

function addWatchFallback(wp, key, err) {
  const now = Date.now();
  if (!recursiveWatchFallbacks.has(key)) {
    const fallback = {
      wp,
      key,
      signature: null,
      lastScanAt: 0,
      lastSignatureAt: null,
      lastForcedAt: now,
      entriesScanned: 0,
      baselinePending: true,
      lastError: err?.message || null,
    };
    try {
      if (fs.existsSync(wp.path)) {
        const sample = getWatchFallbackSignature(wp, WATCH_FALLBACK_MAX_ENTRIES);
        fallback.signature = sample.signature;
        fallback.entriesScanned = sample.entriesScanned;
        fallback.lastSignatureAt = now;
        fallback.baselinePending = false;
        fallback.lastError = err?.message || null;
      }
    } catch (baselineErr) {
      fallback.lastError = baselineErr.message;
    }
    recursiveWatchFallbacks.set(key, fallback);
  } else {
    const fallback = recursiveWatchFallbacks.get(key);
    fallback.wp = wp;
    fallback.lastError = err?.message || fallback.lastError;
  }
  serverPerf.recursiveWatchFallbacks = recursiveWatchFallbacks.size;
}

function descriptorMatchesFilename(wp, filename) {
  const filters = Array.isArray(wp.filters) ? wp.filters : (wp.filter ? [wp.filter] : []);
  if (filters.length === 0 || !filename) return true;
  const name = String(filename);
  return filters.some((filter) => name.endsWith(filter));
}

function _walkDirForSignature(root, wp, budget) {
  const stack = [{ dir: root, depth: 0 }];
  const hash = crypto.createHash('sha1');
  let entriesScanned = 0;
  let files = 0;
  let totalSize = 0;
  let truncated = false;
  let errors = 0;

  while (stack.length > 0 && entriesScanned < budget) {
    const current = stack.pop();
    let dirents;
    try {
      dirents = fs.readdirSync(current.dir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      errors++;
      continue;
    }

    for (const dirent of dirents) {
      if (entriesScanned >= budget) {
        truncated = true;
        break;
      }
      entriesScanned++;

      const entryPath = path.join(current.dir, dirent.name);
      let stat = null;
      try {
        stat = fs.statSync(entryPath);
      } catch {
        errors++;
      }

      if (dirent.isDirectory()) {
        hash.update(`d:${path.relative(root, entryPath)}:${Math.round(stat?.mtimeMs || 0)}\n`);
        if (wp.recursive && current.depth < WATCH_FALLBACK_MAX_DEPTH) {
          stack.push({ dir: entryPath, depth: current.depth + 1 });
        }
        continue;
      }

      if (!dirent.isFile()) continue;
      if (!descriptorMatchesFilename(wp, dirent.name)) continue;
      files++;
      totalSize += stat?.size || 0;
      hash.update(`f:${path.relative(root, entryPath)}:${Math.round(stat?.mtimeMs || 0)}:${stat?.size || 0}\n`);
    }
  }

  if (stack.length > 0) truncated = true;
  return {
    signature: hash.digest('hex'),
    entriesScanned,
    files,
    totalSize,
    truncated,
    errors,
  };
}

function getWatchFallbackSignature(wp, budget = WATCH_FALLBACK_MAX_ENTRIES) {
  if (wp.type === 'file') {
    let signature = 'missing';
    let errors = 0;
    let entriesScanned = 0;
    try {
      const stat = fs.statSync(wp.path);
      entriesScanned = 1;
      signature = `${stat.dev}:${stat.ino}:${Math.round(stat.mtimeMs)}:${stat.size}`;
    } catch {
      errors = 1;
    }
    return { signature, entriesScanned, files: signature === 'missing' ? 0 : 1, totalSize: 0, truncated: false, errors };
  }

  try {
    const rootStat = fs.statSync(wp.path);
    const walk = _walkDirForSignature(wp.path, wp, budget);
    return {
      ...walk,
      signature: `${Math.round(rootStat.mtimeMs)}:${walk.signature}:${walk.files}:${walk.totalSize}:${walk.truncated ? 1 : 0}:${walk.errors}`,
    };
  } catch {
    return { signature: 'missing', entriesScanned: 0, files: 0, totalSize: 0, truncated: false, errors: 1 };
  }
}

function runRecursiveWatchFallbackChecks() {
  const now = Date.now();
  let budgetLeft = WATCH_FALLBACK_MAX_ENTRIES;
  for (const fallback of recursiveWatchFallbacks.values()) {
    if (activeWatchers.has(fallback.key)) {
      recursiveWatchFallbacks.delete(fallback.key);
      continue;
    }
    if (!selectedWatchDescriptors.has(fallback.key)) {
      recursiveWatchFallbacks.delete(fallback.key);
      continue;
    }
    if (now - fallback.lastScanAt < WATCH_FALLBACK_SCAN_INTERVAL_MS) continue;
    if (budgetLeft <= 0) break;
    fallback.lastScanAt = now;

    try {
      const sample = getWatchFallbackSignature(fallback.wp, budgetLeft);
      budgetLeft -= sample.entriesScanned;
      serverPerf.fallbackScans++;
      serverPerf.fallbackEntriesScanned += sample.entriesScanned;
      const maxAgeDue = now - fallback.lastForcedAt >= WATCH_FALLBACK_MAX_AGE_MS;
      const shouldMarkDirty = fallback.baselinePending
        || (fallback.signature && sample.signature !== fallback.signature)
        || maxAgeDue;
      if (shouldMarkDirty) {
        serverPerf.fallbackChanges++;
        markWatchDescriptorDirty(fallback.wp, maxAgeDue
          ? `stat-fallback-max-age:${path.basename(fallback.wp.path)}`
          : `stat-fallback:${path.basename(fallback.wp.path)}`);
        debouncedBroadcast();
      }
      if (maxAgeDue) fallback.lastForcedAt = now;
      fallback.signature = sample.signature;
      fallback.entriesScanned = sample.entriesScanned;
      fallback.lastSignatureAt = now;
      fallback.baselinePending = false;
      fallback.lastError = null;
    } catch (err) {
      fallback.lastError = err.message;
      if (process.env.DEBUG_WATCH) {
        console.log(`[Watch] fallback scan failed for ${fallback.key}: ${err.message}`);
      }
    }
  }
  serverPerf.recursiveWatchFallbacks = recursiveWatchFallbacks.size;
}

// ─── File watching (multi-provider) ────────────────────────

function watchKey(wp) {
  return `${wp.type}:${wp.path}`;
}

function canonicalWatchPath(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function canonicalizeWatchDescriptors(watchPaths = []) {
  const merged = new Map();
  for (const raw of watchPaths) {
    if (!raw || !['file', 'directory'].includes(raw.type) || !raw.path) continue;
    const canonicalPath = canonicalWatchPath(raw.path);
    const key = `${raw.type}:${canonicalPath}`;
    const rawFilters = [raw.filter, ...(Array.isArray(raw.filters) ? raw.filters : [])]
      .map((filter) => String(filter || ''))
      .filter(Boolean);
    const rawScopes = Array.isArray(raw.scopes) && raw.scopes.length > 0 ? raw.scopes : [raw.scope];
    const scopes = rawScopes.filter((scope) => ['active', 'recent', 'discovery', 'static'].includes(scope));
    if (scopes.length === 0) scopes.push('discovery');
    const scope = scopes.includes('active') ? 'active' : (scopes.includes('recent') ? 'recent' : scopes[0]);
    const dynamic = typeof raw.dynamic === 'boolean'
      ? raw.dynamic
      : scope === 'active' || scope === 'recent';
    const defaultPriority = scope === 'active'
      ? (raw.type === 'file' ? 0 : 1)
      : (scope === 'recent' ? (raw.type === 'file' ? 2 : 3) : 4);
    const priority = Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : defaultPriority;
    const providers = Array.isArray(raw.providers) ? raw.providers : [raw.provider];
    const rawKinds = Array.isArray(raw.kinds) ? raw.kinds : [raw.kind];
    const rawSessionIds = Array.isArray(raw.sessionIds) ? raw.sessionIds : [raw.sessionId];
    const rawProjects = Array.isArray(raw.projects) ? raw.projects : [raw.project];
    let descriptor = merged.get(key);
    if (!descriptor) {
      descriptor = {
        type: raw.type,
        path: canonicalPath,
        filters: new Set(),
        matchAll: rawFilters.length === 0,
        providers: new Set(),
        scopes: new Set(),
        kinds: new Set(),
        sessionIds: new Set(),
        projects: new Set(),
        dynamic,
        probe: Boolean(raw.probe),
        priority,
        activity: Number(raw.activity) || 0,
        recursive: false,
      };
      merged.set(key, descriptor);
    } else {
      descriptor.dynamic = descriptor.dynamic && dynamic;
      descriptor.probe = descriptor.probe || Boolean(raw.probe);
      descriptor.priority = Math.min(descriptor.priority, priority);
      descriptor.activity = Math.max(descriptor.activity, Number(raw.activity) || 0);
      if (rawFilters.length === 0) descriptor.matchAll = true;
    }
    if (!descriptor.matchAll) rawFilters.forEach((filter) => descriptor.filters.add(filter));
    providers.filter(Boolean).forEach((provider) => descriptor.providers.add(String(provider)));
    scopes.forEach((value) => descriptor.scopes.add(value));
    rawKinds.filter(Boolean).forEach((kind) => descriptor.kinds.add(String(kind)));
    rawSessionIds.filter(Boolean).forEach((sessionId) => descriptor.sessionIds.add(String(sessionId)));
    rawProjects.filter(Boolean).forEach((project) => descriptor.projects.add(String(project)));
  }

  return Array.from(merged.values()).map((descriptor) => {
    const providers = Array.from(descriptor.providers).sort();
    const scopes = Array.from(descriptor.scopes).sort();
    const kinds = Array.from(descriptor.kinds).sort();
    const sessionIds = Array.from(descriptor.sessionIds).sort();
    const projects = Array.from(descriptor.projects).sort();
    return {
      type: descriptor.type,
      path: descriptor.path,
      filters: descriptor.matchAll ? [] : Array.from(descriptor.filters).sort(),
      providers,
      provider: providers[0] || null,
      scopes,
      scope: scopes.includes('active') ? 'active' : (scopes.includes('recent') ? 'recent' : 'discovery'),
      kinds,
      kind: kinds.length === 1 ? kinds[0] : null,
      sessionIds,
      sessionId: sessionIds.length === 1 ? sessionIds[0] : null,
      projects,
      project: projects.length === 1 ? projects[0] : null,
      dynamic: descriptor.dynamic,
      probe: descriptor.probe,
      priority: descriptor.priority,
      activity: descriptor.activity,
      recursive: false,
    };
  });
}

function selectWatchDescriptors(descriptors, { includeDynamic = dynamicWatchersEnabled } = {}) {
  const stable = descriptors.filter((descriptor) => !descriptor.dynamic);
  const requestedDynamic = descriptors.filter((descriptor) => descriptor.dynamic)
    .sort((a, b) => a.priority - b.priority || b.activity - a.activity || a.path.localeCompare(b.path));
  const dynamic = includeDynamic ? requestedDynamic.slice(0, WATCH_DYNAMIC_CAP) : [];
  return {
    selected: [...stable, ...dynamic],
    stable,
    requestedDynamic,
    dynamic,
  };
}

function selectProbeDescriptors(descriptors, { includeDynamic = dynamicWatchersEnabled } = {}) {
  return descriptors
    .filter((descriptor) => descriptor.probe && (!descriptor.dynamic || includeDynamic))
    .sort((a, b) => a.priority - b.priority || b.activity - a.activity || a.path.localeCompare(b.path))
    .slice(0, WATCH_ACTIVE_PROBE_CAP);
}

function closeWatcherEntry(key) {
  const entry = activeWatchers.get(key);
  if (!entry) return;
  try { entry.watcher.close(); } catch { /* ignore */ }
  activeWatchers.delete(key);
}

function handleWatchEvent(key, eventType, filename) {
  const wp = activeWatchers.get(key)?.descriptor || selectedWatchDescriptors.get(key);
  if (!wp) return;
  const isRelevant = wp.type === 'directory' || eventType === 'change' || eventType === 'rename';
  if (!isRelevant) return;
  if (wp.type === 'directory' && !descriptorMatchesFilename(wp, filename)) return;

  if (wp.type === 'file' && eventType === 'rename') {
    closeWatcherEntry(key);
    debouncedWatchRefresh();
    scheduleWatchRetry(wp, key);
  }

  if (wp.type === 'directory' || eventType === 'rename') debouncedWatchRefresh();
  markWatchDescriptorDirty(wp, `${wp.type}:${path.basename(wp.path)}`, filename);
  debouncedBroadcast();
}

function refreshWatchPaths(initialWatchPaths = null, { sessions = null } = {}) {
  let watchPaths = initialWatchPaths;
  if (!Array.isArray(watchPaths)) {
    let sessionSnapshot = Array.isArray(sessions) ? sessions : [];
    if (!Array.isArray(sessions) && dynamicWatchersEnabled) {
      const collection = safeCollect(
        'getAllSessions for watch paths',
        () => collectSessionSnapshot({ reason: 'watch-path-refresh' }),
        null,
      );
      if (!collection || collection.generation !== sessionDirtyGeneration) {
        scheduleCoordinatedSessionWork({ refreshWatchPaths: true });
        return false;
      }
      sessionSnapshot = collection.live;
    }
    watchPaths = safeCollect('getAllWatchPaths', () => getAllWatchPaths({
      sessions: sessionSnapshot,
      activeThresholdMs: ACTIVE_THRESHOLD_MS,
    }), []);
  }
  const canonical = canonicalizeWatchDescriptors(watchPaths);
  const selection = selectWatchDescriptors(canonical);
  latestWatchDescriptors = canonical;
  selectedWatchDescriptors = new Map(selection.selected.map((descriptor) => [watchKey(descriptor), descriptor]));
  const probes = selectProbeDescriptors(canonical);
  activeProbeDescriptors = new Map(probes.map((descriptor) => [watchKey(descriptor), descriptor]));
  const nextKeys = new Set(selectedWatchDescriptors.keys());
  let added = 0;

  for (const wp of selection.selected) {
    const key = watchKey(wp);
    const existing = activeWatchers.get(key);
    if (existing) {
      existing.descriptor = wp;
      continue;
    }
    if (!fs.existsSync(wp.path)) {
      scheduleWatchRetry(wp, key);
      continue;
    }
    try {
      const watcher = fs.watch(wp.path, (eventType, filename) => handleWatchEvent(key, eventType, filename));
      watcher.on?.('error', (watchError) => {
        closeWatcherEntry(key);
        const err = watchError instanceof Error ? watchError : new Error('watcher emitted error');
        recordWatchFailure(wp, key, err, 'runtime');
        addWatchFallback(wp, key, err);
        scheduleWatchRetry(wp, key);
      });
      activeWatchers.set(key, { watcher, descriptor: wp });
      recursiveWatchFallbacks.delete(key);
      const retryTimer = watchRetryTimers.get(key);
      if (retryTimer) {
        clearTimeout(retryTimer);
        watchRetryTimers.delete(key);
      }
      added++;
    } catch (err) {
      recordWatchFailure(wp, key, err, 'setup');
      addWatchFallback(wp, key, err);
      scheduleWatchRetry(wp, key);
    }
  }

  let removed = 0;
  for (const key of activeWatchers.keys()) {
    if (nextKeys.has(key)) continue;
    closeWatcherEntry(key);
    removed++;
  }

  for (const key of recursiveWatchFallbacks.keys()) {
    if (nextKeys.has(key)) continue;
    recursiveWatchFallbacks.delete(key);
  }
  for (const [key, timer] of watchRetryTimers) {
    if (nextKeys.has(key)) continue;
    clearTimeout(timer);
    watchRetryTimers.delete(key);
  }
  for (const key of watchProbeSignatures.keys()) {
    if (!activeProbeDescriptors.has(key)) watchProbeSignatures.delete(key);
  }

  if (added > 0 || serverPerf.activeWatchPaths !== activeWatchers.size) {
    console.log(`[Watch] ${activeWatchers.size} paths are now being watched`);
  }
  serverPerf.configuredWatchPaths = watchPaths.length;
  serverPerf.canonicalWatchPaths = canonical.length;
  serverPerf.activeWatchPaths = activeWatchers.size;
  serverPerf.stableWatchPaths = selection.stable.filter((descriptor) => activeWatchers.has(watchKey(descriptor))).length;
  serverPerf.dynamicWatchPathsRequested = selection.requestedDynamic.length;
  serverPerf.dynamicWatchPaths = selection.dynamic.filter((descriptor) => activeWatchers.has(watchKey(descriptor))).length;
  serverPerf.dynamicWatchPathsDropped = Math.max(0, selection.requestedDynamic.length - selection.dynamic.length);
  serverPerf.probeWatchPaths = probes.length;
  serverPerf.recursiveWatchFallbacks = recursiveWatchFallbacks.size;
  // Use the diagnostic TTL when the watcher set did not change.
  sampleLinuxWatcherCount(Date.now(), { force: added > 0 || removed > 0 });
  return true;
}

function watchProbeSignature(wp) {
  try {
    const stat = fs.statSync(wp.path);
    return `${stat.dev}:${stat.ino}:${Math.round(stat.mtimeMs)}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

function runActiveWatchProbes() {
  if (wsClients.size === 0) return false;
  const probes = Array.from(activeProbeDescriptors.entries())
    .sort(([, a], [, b]) => a.priority - b.priority || b.activity - a.activity)
    .slice(0, WATCH_ACTIVE_PROBE_CAP);
  let changed = false;
  for (const [key, wp] of probes) {
    const signature = watchProbeSignature(wp);
    const previous = watchProbeSignatures.get(key);
    watchProbeSignatures.set(key, signature);
    serverPerf.probeScans++;
    if (previous === undefined || previous === signature) continue;
    serverPerf.probeChanges++;
    changed = true;
    markWatchDescriptorDirty(wp, `active-probe:${path.basename(wp.path)}`);
    if (wp.type === 'directory' || signature === 'missing' || previous === 'missing') debouncedWatchRefresh();
  }
  serverPerf.probeWatchPaths = probes.length;
  return changed;
}

function onFirstWebSocketClient() {
  if (dynamicWatchRetireTimer) {
    clearTimeout(dynamicWatchRetireTimer);
    dynamicWatchRetireTimer = null;
  }
  if (dynamicWatchersEnabled) return;
  dynamicWatchersEnabled = true;
  if (sessionCollectionSnapshot) {
    refreshWatchPaths(null, { sessions: sessionCollectionSnapshot.live });
  } else {
    refreshWatchPaths(latestWatchDescriptors);
  }
  markProviderDataDirty({ kind: 'reconcile', reason: 'first-websocket-client' });
  debouncedWatchRefresh();
  debouncedBroadcast();
}

function onLastWebSocketClient() {
  if (shutdownStarted) return;
  if (dynamicWatchRetireTimer || !dynamicWatchersEnabled) return;
  dynamicWatchRetireTimer = setTimeout(() => {
    dynamicWatchRetireTimer = null;
    if (wsClients.size > 0) return;
    dynamicWatchersEnabled = false;
    refreshWatchPaths(latestWatchDescriptors);
  }, WATCH_ZERO_CLIENT_GRACE_MS);
}

function watcherTopologySnapshot() {
  return {
    installed: activeWatchers.size,
    stableInstalled: serverPerf.stableWatchPaths,
    dynamicInstalled: serverPerf.dynamicWatchPaths,
    dynamicEnabled: dynamicWatchersEnabled,
    probes: activeProbeDescriptors.size,
    fallbacks: recursiveWatchFallbacks.size,
    recentFailures: serverPerf.watchFailureDetails.slice(),
  };
}

function millisecondsFromNanoseconds(value) {
  return Number.isFinite(value) ? Math.round((value / 1e6) * 1000) / 1000 : null;
}

function truncateProcessErrorDetail(value) {
  let detail;
  try {
    if (value instanceof Error) {
      detail = value.message || value.name;
    } else if (typeof value === 'string') {
      detail = value;
    } else if (value === null || value === undefined) {
      detail = String(value);
    } else if (['bigint', 'boolean', 'number', 'symbol'].includes(typeof value)) {
      detail = String(value);
    } else {
      const message = value.message;
      detail = typeof message === 'string' && message
        ? message
        : Object.prototype.toString.call(value);
    }
  } catch {
    detail = 'Unable to describe error';
  }

  if (typeof detail !== 'string' || !detail) detail = 'Unknown error';
  if (detail.length <= PROCESS_ERROR_DETAIL_MAX_LENGTH) return detail;
  return `${detail.slice(0, PROCESS_ERROR_DETAIL_MAX_LENGTH - 1)}…`;
}

function recordProcessError(entry, detailKey, value, occurredAt = Date.now()) {
  entry.count++;
  entry.lastOccurredAt = occurredAt;
  entry[detailKey] = truncateProcessErrorDetail(value);
}

function recordUnhandledRejection(reason, occurredAt = Date.now()) {
  recordProcessError(
    perfDiagnostics.processErrors.unhandledRejections,
    'lastReason',
    reason,
    occurredAt,
  );
}

function recordUncaughtException(error, occurredAt = Date.now()) {
  recordProcessError(
    perfDiagnostics.processErrors.uncaughtExceptions,
    'lastMessage',
    error,
    occurredAt,
  );
}

function getProcessErrorTelemetry() {
  return {
    unhandledRejections: { ...perfDiagnostics.processErrors.unhandledRejections },
    uncaughtExceptions: { ...perfDiagnostics.processErrors.uncaughtExceptions },
  };
}

function resetProcessErrorTelemetry() {
  const { unhandledRejections, uncaughtExceptions } = perfDiagnostics.processErrors;
  unhandledRejections.count = 0;
  unhandledRejections.lastOccurredAt = null;
  unhandledRejections.lastReason = null;
  uncaughtExceptions.count = 0;
  uncaughtExceptions.lastOccurredAt = null;
  uncaughtExceptions.lastMessage = null;
}

function sampleLinuxWatcherCount(now = Date.now(), { force = false } = {}) {
  if (process.platform !== 'linux') return;
  if (!force && now - lastLinuxWatchSampleAt < LINUX_WATCH_SAMPLE_INTERVAL_MS) return;
  lastLinuxWatchSampleAt = now;

  let inotifyFds = 0;
  let watchEntries = 0;
  let error = null;
  try {
    const fdInfoDir = '/proc/self/fdinfo';
    for (const fd of fs.readdirSync(fdInfoDir)) {
      let content = '';
      try {
        content = fs.readFileSync(path.join(fdInfoDir, fd), 'utf8');
      } catch {
        continue;
      }
      const entries = content.match(/^inotify wd:/gm)?.length || 0;
      if (entries > 0) inotifyFds++;
      watchEntries += entries;
    }
  } catch (err) {
    error = err?.message || 'Unable to inspect /proc watcher state';
  }
  perfDiagnostics.linuxWatchers = {
    supported: true,
    sampledAt: now,
    inotifyFds,
    watchEntries,
    error,
  };
}

function sampleRuntimePerf() {
  const now = Date.now();
  const memory = process.memoryUsage();
  perfDiagnostics.memory = {
    sampledAt: now,
    rss: memory.rss,
    heapTotal: memory.heapTotal,
    heapUsed: memory.heapUsed,
    external: memory.external,
    arrayBuffers: memory.arrayBuffers,
  };

  const currentUtilization = performance.eventLoopUtilization();
  const utilizationDelta = performance.eventLoopUtilization(currentUtilization, lastEventLoopUtilization);
  lastEventLoopUtilization = currentUtilization;
  // SV-4 — eventLoopUtilization over-reports while a sampling profiler is
  // attached (an idle server reads 0.66–0.92 under --cpu-prof), so the
  // process-wide cpuUsage delta sits beside it as the honest companion. It
  // covers every thread of this process, so it can read above the loop value.
  const currentCpuUsage = process.cpuUsage();
  const previousCpuSampleAt = lastCpuUsageSampleAt || now - PERF_SAMPLE_INTERVAL_MS;
  const cpuUsageDelta = process.cpuUsage(lastProcessCpuUsage);
  lastProcessCpuUsage = currentCpuUsage;
  lastCpuUsageSampleAt = now;
  const cpuUtilization = (cpuUsageDelta.user + cpuUsageDelta.system) / 1000
    / Math.max(1, now - previousCpuSampleAt);
  perfDiagnostics.eventLoop = {
    sampledAt: now,
    windowMs: PERF_SAMPLE_INTERVAL_MS,
    utilization: Math.round((utilizationDelta.utilization || 0) * 10_000) / 10_000,
    processUtilization: Math.round(cpuUtilization * 10_000) / 10_000,
    delayMs: {
      min: millisecondsFromNanoseconds(eventLoopDelayMonitor.min),
      max: millisecondsFromNanoseconds(eventLoopDelayMonitor.max),
      mean: millisecondsFromNanoseconds(eventLoopDelayMonitor.mean),
      p50: millisecondsFromNanoseconds(eventLoopDelayMonitor.percentile(50)),
      p95: millisecondsFromNanoseconds(eventLoopDelayMonitor.percentile(95)),
      p99: millisecondsFromNanoseconds(eventLoopDelayMonitor.percentile(99)),
    },
  };
  eventLoopDelayMonitor.reset();

  const git = getGitEnrichmentPerfStats();
  if (lastGitPerfSample) {
    const elapsedSeconds = Math.max(0.001, (now - lastGitPerfSample.at) / 1000);
    perfDiagnostics.gitRate = {
      sampledAt: now,
      windowMs: now - lastGitPerfSample.at,
      commandsPerSecond: Math.round(((git.gitCommandCount - lastGitPerfSample.gitCommandCount) / elapsedSeconds) * 1000) / 1000,
      commandTimeMsPerSecond: Math.round(((git.gitCommandTimeMs - lastGitPerfSample.gitCommandTimeMs) / elapsedSeconds) * 1000) / 1000,
      cacheHitsPerSecond: Math.round(((git.cacheHits - lastGitPerfSample.cacheHits) / elapsedSeconds) * 1000) / 1000,
    };
  }
  lastGitPerfSample = {
    at: now,
    gitCommandCount: Number(git.gitCommandCount) || 0,
    gitCommandTimeMs: Number(git.gitCommandTimeMs) || 0,
    cacheHits: Number(git.cacheHits) || 0,
  };

  const tail = getTailCacheDiagnostics().parsed || {};
  if (lastTailPerfSample) {
    const elapsedSeconds = Math.max(0.001, (now - lastTailPerfSample.at) / 1000);
    const rate = (field) => Math.round(
      (((Number(tail[field]) || 0) - (Number(lastTailPerfSample[field]) || 0)) / elapsedSeconds) * 1000,
    ) / 1000;
    perfDiagnostics.tailRate = {
      sampledAt: now,
      windowMs: now - lastTailPerfSample.at,
      parsePassesPerSecond: rate('parsePasses'),
      parsedLinesPerSecond: rate('parsedLines'),
      projectedLinesPerSecond: rate('projectedLines'),
      reusedLinesPerSecond: rate('reusedLines'),
      rejectedEntriesPerSecond: rate('rejectedEntries'),
      bytesReadPerSecond: rate('bytesRead'),
    };
  }
  lastTailPerfSample = {
    at: now,
    parsePasses: Number(tail.parsePasses) || 0,
    parsedLines: Number(tail.parsedLines) || 0,
    projectedLines: Number(tail.projectedLines) || 0,
    reusedLines: Number(tail.reusedLines) || 0,
    rejectedEntries: Number(tail.rejectedEntries) || 0,
    bytesRead: Number(tail.bytesRead) || 0,
  };
  sampleLinuxWatcherCount(now);
}

function startRuntimePerfSampling() {
  if (perfSampleTimer) return;
  eventLoopDelayMonitor.enable();
  sampleRuntimePerf();
  perfSampleTimer = setInterval(sampleRuntimePerf, PERF_SAMPLE_INTERVAL_MS);
}

function activeGitProjects() {
  return Array.from(lastCanonicalActiveProjects).slice(0, GIT_STATE_MAX_PROJECTS);
}

// Share bounded ref metadata with enrichment without adding watchers.
function scanActiveProjectGitState() {
  if (wsClients.size === 0) return;
  const now = Date.now();
  if (now - lastGitStateScanAt < GIT_STATE_SCAN_INTERVAL_MS) return;
  lastGitStateScanAt = now;

  const projects = activeGitProjects();
  serverPerf.gitStateScans++;
  serverPerf.gitStateProjects += projects.length;
  const activeProjects = new Set(projects);
  for (const project of activeProjectGitState.keys()) {
    if (!activeProjects.has(project)) activeProjectGitState.delete(project);
  }

  const changedProjects = [];
  for (const project of projects) {
    const signature = projectGitStateSignature(project);
    if (!signature) continue;
    const previous = activeProjectGitState.get(project);
    activeProjectGitState.set(project, signature);
    if (previous && previous !== signature) changedProjects.push(project);
  }

  for (const project of changedProjects) {
    markProviderDataDirty({
      provider: null,
      path: project,
      kind: 'git',
      reason: 'git-state',
      project,
    });
  }
  serverPerf.gitStateChanges += changedProjects.length;
}

function reconcileWatchTopology() {
  const now = Date.now();
  if (wsClients.size > 0) {
    markProviderDataDirty({ kind: 'reconcile', reason: 'max-age-reconciliation' });
  }
  // Runs with or without clients: the tail cache fills from transcript scans
  // either way, and the LRU cap stays as the backstop (SV-2).
  pruneTailStates(ACTIVE_THRESHOLD_MS + TAIL_PRUNE_GRACE_MS);
  refreshWatchPaths();
  lastReconciliationAt = now;
  serverPerf.reconciliations++;
}

function startFileWatcher(initialWatchPaths = null) {
  refreshWatchPaths(initialWatchPaths);
  lastReconciliationAt = Date.now();
  if (watcherSchedulerTimer) return;
  watcherSchedulerTimer = setInterval(() => {
    const probeChanged = runActiveWatchProbes();
    if (!providerSessionsDirty && claudeAdapter.registryProcessChanged()) {
      markProviderDataDirty({ provider: 'claude', kind: 'metadata', reason: 'registry-process-exit' });
    }
    runRecursiveWatchFallbackChecks();
    scanActiveProjectGitState();
    const reconciliationDue = Date.now() - lastReconciliationAt >= WATCH_RECONCILIATION_INTERVAL_MS;
    if (reconciliationDue) reconcileWatchTopology();
    if (wsClients.size > 0) {
      broadcastUpdate({ reason: reconciliationDue ? 'reconciliation' : (probeChanged ? 'active-probe' : 'interval') });
    }
  }, BROADCAST_POLL_INTERVAL);
  console.log('[Watch] Started bounded 2-second active probe');
}

// ─── HTTP server ──────────────────────────────────────────

const API_ROUTES = {
  GET: new Map([
    ['/api/sessions', handleGetSessions],
    ['/api/teams', handleGetTeams],
    ['/api/tasks', handleGetTasks],
    ['/api/session-detail', handleGetSessionDetail],
    ['/api/providers', handleGetProviders],
    ['/api/usage', handleGetUsage],
    ['/api/weather', handleGetWeather],
    ['/api/perf', handleGetPerf],
    ['/api/changelog', handleGetChangelog],
    ['/api/portrait', handleGetPortrait],
    ['/api/portrait/status', handleGetPortraitStatus],
  ]),
  HEAD: new Map([
    ['/api/portrait', handleGetPortrait],
    ['/api/portrait/status', handleGetPortraitStatus],
  ]),
  POST: new Map([
    ['/api/session-details', handlePostSessionDetails],
    ['/api/ingest/hook', handlePostIngestHook],
    ['/api/ingest/hobotnica', handlePostIngestHobotnica],
    ['/api/focus', handlePostFocus],
  ]),
};

const POST_ONLY_API_ROUTES = new Set([
  '/api/ingest/hook',
  '/api/ingest/hobotnica',
  '/api/focus',
]);

const GET_ONLY_API_ROUTES = new Set([
  '/api/portrait',
  '/api/portrait/status',
]);

const server = http.createServer((req, res) => {
  const localRequest = validateLocalRequest(req);
  if (!localRequest.ok) {
    return sendError(res, localRequest.statusCode, localRequest.message);
  }

  if (req.method === 'OPTIONS') {
    return sendError(res, 405, 'Method Not Allowed');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendError(res, 400, 'Bad Request');
  }
  const pathname = parsedUrl.pathname;

  const apiHandler = API_ROUTES[req.method]?.get(pathname);
  if (!apiHandler && (POST_ONLY_API_ROUTES.has(pathname) || GET_ONLY_API_ROUTES.has(pathname))) {
    return sendError(res, 405, 'Method Not Allowed');
  }

  const routeHandler = apiHandler || handleStaticFile;
  return Promise.resolve()
    .then(() => routeHandler(req, res, parsedUrl))
    .catch((err) => {
      console.error(`[HTTP] ${req.method} ${pathname} failed:`, err);
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else sendError(res, 500, 'Internal Server Error');
    });
});

server.on('upgrade', (req, socket, head) => {
  if (req.headers.upgrade && req.headers.upgrade.toLowerCase() === 'websocket') {
    handleWebSocketUpgrade(req, socket, head);
  } else {
    socket.destroy();
  }
});

// ─── Start server ──────────────────────────────────────────

const ASCII_LOGO = `
╔══════════════════════════════════════════════════════╗
║                                                      ║
║    ██████╗██╗      █████╗ ██╗   ██╗██████╗ ███████╗  ║
║   ██╔════╝██║     ██╔══██╗██║   ██║██╔══██╗██╔════╝  ║
║   ██║     ██║     ███████║██║   ██║██║  ██║█████╗    ║
║   ██║     ██║     ██╔══██║██║   ██║██║  ██║██╔══╝    ║
║   ╚██████╗███████╗██║  ██║╚██████╔╝██████╔╝███████╗  ║
║    ╚═════╝╚══════╝╚═╝  ╚═╝ ╚═════╝ ╚═════╝ ╚══════╝  ║
║          ██╗   ██╗██╗██╗     ██╗     ███████╗        ║
║          ██║   ██║██║██║     ██║     ██╔════╝        ║
║          ╚██╗ ██╔╝██║██║     ██║     █████╗          ║
║           ╚████╔╝ ██║██║     ██║     ██╔══╝          ║
║            ╚██╔╝  ██║███████╗███████╗███████╗        ║
║             ╚═╝   ╚═╝╚══════╝╚══════╝╚══════╝        ║
║                                                      ║
║     AI Coding Agent Visualization Dashboard          ║
║                    by honorstudio                    ║
╚══════════════════════════════════════════════════════╝
`;

function startServer() {
  if (server.listening) return server;
  configureGitEnrichmentWorker({
    enabled: true,
    onDataReady: ({ project = null, reason = 'git-enrichment-refresh' } = {}) => {
      if (shutdownStarted) return;
      markProviderDataDirty({
        kind: 'git',
        reason,
        project,
        path: project,
      });
      debouncedBroadcast();
    },
  });
  server.listen(PORT, LOOPBACK_HOST, () => {
    console.log(ASCII_LOGO);
    console.log(`  Server running: http://localhost:${PORT}`);
    console.log('');

    const providers = getActiveProviders();
    if (providers.length === 0) {
      console.log('  [!] No active providers');
      console.log('      One of ~/.claude/, ~/.codex/, ~/.gemini/, ~/.gemini/antigravity-cli/, ~/.grok/, ~/.kimi-code/, ~/.local/share/opencode/, ~/.omp/, ~/.local/state/deepseek-cc-mcp/, or ~/.local/state/glm-cc-mcp/ is required');
    } else {
      console.log('  Active providers:');
      for (const p of providers) {
        console.log(`    - ${p.name} (${p.homeDir})`);
      }
    }
    console.log('');

    startRuntimePerfSampling();
    startupTimer = setTimeout(() => {
      startupTimer = null;
      const watchPaths = printStartupStats(providers);
      usageQuota.init({
        // A new quota snapshot or failure (SV-7) reaches open tabs at once
        // through the overlay broadcast, without a transcript scan.
        onChange: () => markProviderDataDirty({ kind: 'overlay', reason: 'usage-quota' }, null, { coalesce: false }),
        codexRateLimits: () => codexAdapter?.getRateLimitObservation?.() || null,
      });
      startFileWatcher(watchPaths);
      startWebSocketHeartbeat();
    }, STARTUP_BOOTSTRAP_DELAY_MS);
  });
  return server;
}

// ─── Error handling ────────────────────────────────────────

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use.`);
  } else {
    console.error('Server error:', err.message);
  }
});

let shutdownStarted = false;

function clearRuntimeTimer(timer) {
  if (timer) clearTimeout(timer);
}

function shutdownRuntime({ reason = 'shutdown', exitCode = 0, exitProcess = true } = {}) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  console.log(`\nShutting down server (${reason})...`);

  clearRuntimeTimer(startupTimer);
  clearRuntimeTimer(watchDebounce);
  clearRuntimeTimer(watchRefreshDebounce);
  clearRuntimeTimer(hookOverlayExpiryTimer);
  clearRuntimeTimer(hobotnicaPushExpiryTimer);
  clearRuntimeTimer(hookOverlayBroadcastTimer);
  clearRuntimeTimer(sessionScanTimer);
  clearRuntimeTimer(dynamicWatchRetireTimer);
  // Match interval handles to their own cancellation API.
  clearInterval(heartbeatTimer);
  clearInterval(watcherSchedulerTimer);
  clearInterval(perfSampleTimer);
  startupTimer = null;
  watchDebounce = null;
  watchRefreshDebounce = null;
  hookOverlayExpiryTimer = null;
  hobotnicaPushExpiryTimer = null;
  hookOverlayBroadcastTimer = null;
  sessionScanTimer = null;
  dynamicWatchRetireTimer = null;
  heartbeatTimer = null;
  watcherSchedulerTimer = null;
  perfSampleTimer = null;
  shutdownGitEnrichmentWorker();
  usageQuota.shutdown?.();

  for (const timer of watchRetryTimers.values()) clearTimeout(timer);
  watchRetryTimers.clear();
  for (const key of Array.from(activeWatchers.keys())) closeWatcherEntry(key);
  recursiveWatchFallbacks.clear();
  watchProbeSignatures.clear();
  recentDirtyMarks.clear();
  staticEtagCache.clear();
  staticEtagCacheBytes = 0;
  portraitRenderer.clearPortraitCache?.();
  selectedWatchDescriptors.clear();
  activeProbeDescriptors.clear();
  setAdapterDataReadyCallback(null);
  for (const adapter of adapters) {
    try {
      if (typeof adapter.shutdown === 'function') adapter.shutdown();
      else if (typeof adapter.dispose === 'function') adapter.dispose();
    } catch (err) {
      console.warn(`[Shutdown] ${adapter.provider || adapter.name || 'adapter'} cleanup failed:`, err?.message || err);
    }
  }
  clearTailCache();
  eventLoopDelayMonitor.disable();

  for (const socket of Array.from(wsClients)) {
    closeWebSocket(socket, null);
    try { socket.destroy(); } catch { /* ignore */ }
  }

  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    console.log('Server shutdown complete');
    if (exitProcess) process.exit(exitCode);
  };
  const forceTimer = setTimeout(finish, 2000);
  forceTimer.unref?.();
  if (server.listening) {
    server.close(() => {
      clearTimeout(forceTimer);
      finish();
    });
  } else {
    clearTimeout(forceTimer);
    finish();
  }
}

function installProcessHandlers() {
  process.once('uncaughtException', (err) => {
    recordUncaughtException(err);
    console.error('Unhandled exception:', err?.stack || err?.message || err);
    shutdownRuntime({ reason: 'uncaughtException', exitCode: 1 });
  });
  process.on('unhandledRejection', (reason) => {
    recordUnhandledRejection(reason);
    console.error('Unhandled promise rejection:', reason);
  });
  process.once('SIGINT', () => shutdownRuntime({ reason: 'SIGINT' }));
  process.once('SIGTERM', () => shutdownRuntime({ reason: 'SIGTERM' }));
}

if (require.main === module) {
  installProcessHandlers();
  startServer();
}

module.exports = {
  startServer,
  shutdownRuntime,
  _wireTest: {
    keyedBroadcastState,
    createJsonPatch,
    handleWebSocketUpgrade,
    handleTextMessage,
    heartbeatTick,
    sendInitialData,
    wsSend,
    broadcastUpdate,
    markProviderDataDirty,
    wsClients,
    serverPerf,
    SERVER_IDENTITY,
    DELTA_SNAPSHOT_INTERVAL_MS,
    RESYNC_FRESH_WINDOW_MS,
    WS_BACKPRESSURE_BYTES,
  },
  _staticTest: {
    handleStaticFile,
    isClientStaticPath,
    serveContainedFile,
  },
  _providerHealthTest: {
    buildProvidersPayload,
    serializeProviderHealth,
  },
  _watcherTest: {
    cacheControlFor,
    canonicalizeWatchDescriptors,
    dirtyDescriptorForWatch,
    getWatchFallbackSignature,
    installProcessHandlers,
    onFirstWebSocketClient,
    onLastWebSocketClient,
    refreshWatchPaths,
    sampleLinuxWatcherCount,
    getLinuxWatchers: () => ({ ...perfDiagnostics.linuxWatchers }),
    resetLinuxWatchSampleAt: (value = 0) => { lastLinuxWatchSampleAt = value; },
    selectProbeDescriptors,
    selectWatchDescriptors,
    watcherTopologySnapshot,
    constants: {
      LINUX_WATCH_SAMPLE_INTERVAL_MS,
      WATCH_DYNAMIC_CAP,
      WATCH_ACTIVE_PROBE_CAP,
      WATCH_FALLBACK_MAX_ENTRIES,
      WATCH_FALLBACK_MAX_AGE_MS,
    },
  },
  _perfTest: {
    getProcessErrorTelemetry,
    recordUnhandledRejection,
    recordUncaughtException,
    resetProcessErrorTelemetry,
    processErrorDetailMaxLength: PROCESS_ERROR_DETAIL_MAX_LENGTH,
  },
};
