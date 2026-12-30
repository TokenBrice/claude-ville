const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
  getSessionDetailByProvider, getSessionDetailsBatch, getActiveProviders, isKnownSessionDetailProvider,
  setAdapterDataReadyCallback, adapters,
} = require('./adapters');
const { clearTailCache } = require('./adapters/shared');
const {
  compactGitEventsForWire, configureGitEnrichmentWorker, shutdownGitEnrichmentWorker,
} = require('./adapters/gitEvents');
const usageQuota = require('./services/usageQuota');
const villageWeather = require('./services/villageWeather');
const { createSpendJournal, DATE_KEY } = require('./services/spendJournal');
const { createPeerSync } = require('./services/peerSync');
const {
  createHttpStatic, isClientStaticPath, normalizedHeader, readJsonBody, sendApiPayload, sendError, sendJson,
} = require('./server/httpStatic');
const { createJsonPatch, DELTA_SNAPSHOT_INTERVAL_MS, keyedBroadcastState } = require('./server/broadcastState');
const { createPerfRoutes, LINUX_WATCH_SAMPLE_INTERVAL_MS, PROCESS_ERROR_DETAIL_MAX_LENGTH } = require('./server/perfRoutes');
const { createPortraitRoutes } = require('./server/portraitRoutes');
const { createIlluminatorRoutes } = require('./server/illuminatorRoutes');
const { createHobotnicaBridge } = require('./server/hobotnicaBridge');
const { createWsTransport, RESYNC_FRESH_WINDOW_MS, WS_BACKPRESSURE_BYTES } = require('./server/wsTransport');
const {
  buildProvidersPayload, createWatchManager, handleGetProviders, sanitizeErrorCode, serializeProviderHealth,
  WATCH_ACTIVE_PROBE_CAP, WATCH_DYNAMIC_CAP, WATCH_FALLBACK_MAX_AGE_MS, WATCH_FALLBACK_MAX_ENTRIES,
} = require('./server/watchManager');

// Claude adapter (teams/tasks are Claude-only)
const claudeAdapter = adapters.find(a => a.provider === 'claude');
// Codex adapter: its rollouts carry the account's rate limits (SV-6).
const codexAdapter = adapters.find(a => a.provider === 'codex');

// ─── Settings ───────────────────────────────────────────────
const PORT = 4000;
const LOOPBACK_HOST = '127.0.0.1';
// EN-4 — the server's identity on every full frame (`init`, `update`), so a
// long-lived tab notices a restarted or upgraded server and can offer a reload.
const SERVER_IDENTITY = Object.freeze({
  version: readAppVersion(),
  bootId: crypto.randomBytes(8).toString('hex'),
});
const STARTUP_BOOTSTRAP_DELAY_MS = 25;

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

let startupTimer = null;
let shutdownStarted = false;
const isShuttingDown = () => shutdownStarted;
const getClientCount = () => ws.wsClients.size;

const staticFiles = createHttpStatic(path.resolve(__dirname), path.join(__dirname, '..', 'CHANGELOG.md'));
const peerSync = createPeerSync({
  localBootId: SERVER_IDENTITY.bootId,
  onChange: ({ peerId, reason }) => {
    if (shutdownStarted) return;
    watch.markProviderDataDirty({ kind: 'peer', reason: reason || `peer:${peerId}` }, null, { coalesce: false });
  },
});
const perf = createPerfRoutes({
  getClientCount,
  getWatchPerf: () => watch.getWatchPerf(),
  getPeerPerf: () => peerSync.getDiagnostics(),
  WATCH_DYNAMIC_CAP,
  WATCH_ACTIVE_PROBE_CAP,
});
const spend = createSpendJournal({ adapters });
const watch = createWatchManager({
  SERVER_IDENTITY,
  claudeAdapter,
  getClientCount,
  isShuttingDown,
  wsBroadcast: (message, delta, except) => ws.wsBroadcast(message, delta, except),
  wsSend: (socket, message) => ws.wsSend(socket, message),
  serverPerf: perf.serverPerf,
  recordBroadcast: perf.recordBroadcast,
  recordWatchFailureDetail: perf.recordWatchFailureDetail,
  sampleLinuxWatcherCount: perf.sampleLinuxWatcherCount,
  onSessionsCollected: sessions => spend.observe(sessions),
  peerSync,
});
const portraits = createPortraitRoutes({
  bootId: SERVER_IDENTITY.bootId,
  getLiveSessionsForPortrait: watch.getLiveSessionsForPortrait,
  getCachedTeams: watch.getCachedTeams,
});
const illuminator = createIlluminatorRoutes();
const bridge = createHobotnicaBridge({
  bootId: SERVER_IDENTITY.bootId,
  loopbackHost: LOOPBACK_HOST,
  getClientCount,
  sendFocus: payload => ws.sendFocus(payload),
  wsSend: (socket, message) => ws.wsSend(socket, message),
  markProviderDataDirty: watch.markProviderDataDirty,
  isShuttingDown,
  sanitizeErrorCode,
});
const ws = createWsTransport({
  validateLocalRequest,
  onFirstWebSocketClient: watch.onFirstWebSocketClient,
  onLastWebSocketClient: watch.onLastWebSocketClient,
  sendUpgradeSnapshot: watch.sendUpgradeSnapshot,
  sendInitialData: watch.sendInitialData,
  handleWsFocusExternal: bridge.handleWsFocusExternal,
  buildRecoveryFrame: watch.buildRecoveryFrame,
  onRecoveryPublished: watch.onRecoveryPublished,
  recordSkippedWrite: perf.recordSkippedWrite,
});

setAdapterDataReadyCallback((dirty) => {
  if (shutdownStarted) return;
  watch.markProviderDataDirty(dirty);
  watch.debouncedBroadcast();
});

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
      watch.markProviderDataDirty(
        { kind: 'reconcile', reason: 'explicit-api-force' },
        null,
        { coalesce: false },
      );
    }
    const { sessions: collectedSessions, collisions } = watch.collectSessionsForClients({
      force,
      allowStale: !force,
      reason: 'api',
    });
    const compacted = compactGitEventsForWire(collectedSessions);
    const { sessions } = compacted;
    const scan = watch.getSessionScanStatus();
    return {
      sessions,
      gitEventFields: compacted.gitEventFields,
      gitEventStringTables: compacted.gitEventStringTables,
      gitEventsById: compacted.gitEventsById,
      collisions,
      count: sessions.length,
      ...scan,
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
    const teams = watch.getTeamsCached();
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
async function handleGetSessionDetail(req, res, parsedUrl) {
  try {
    const sessionId = parsedUrl.searchParams.get('sessionId');
    const project = parsedUrl.searchParams.get('project') || '';
    const provider = String(parsedUrl.searchParams.get('provider') || 'claude').toLowerCase();

    if (!sessionId) return sendError(res, 400, 'sessionId is required');
    if (!isKnownSessionDetailProvider(provider)) return sendError(res, 400, 'invalid provider');

    const result = peerSync.routeForSession(sessionId)
      ? await peerSync.fetchRemoteDetail(provider, sessionId, project)
      : getSessionDetailByProvider(provider, sessionId, project);
    if (res.destroyed) return;
    sendJson(res, 200, result);
  } catch (err) {
    console.error('Failed to fetch session details:', err.message);
    if (!res.destroyed) sendError(res, 500, 'Unable to load session details.');
  }
}

/**
 * POST /api/session-details
 * Batch-fetch details for visible/selected sessions.
 */
function handlePostSessionDetails(req, res) {
  return readJsonBody(req, res, async (body = {}) => {
    if (body === null) return sendError(res, 400, 'invalid JSON body');
    const items = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
    const localItems = [];
    const remoteItems = [];
    for (const item of items) {
      const provider = String(item?.provider || 'claude').toLowerCase();
      const sessionId = String(item?.sessionId || '');
      if (!sessionId || !isKnownSessionDetailProvider(provider)) continue;
      const entry = {
        key: item.key,
        provider,
        sessionId,
        project: String(item?.project || ''),
      };
      if (peerSync.routeForSession(sessionId)) remoteItems.push(entry);
      else localItems.push(entry);
    }
    try {
      const localDetails = localItems.length ? getSessionDetailsBatch(localItems) : {};
      const remoteDetails = remoteItems.length ? await peerSync.fetchRemoteDetailsBatch(remoteItems) : {};
      if (res.destroyed) return;
      const details = { ...localDetails, ...remoteDetails };
      sendJson(res, 200, { details, count: Object.keys(details).length, timestamp: Date.now() });
    } catch (fetchErr) {
      console.error('Failed to fetch batch session details:', fetchErr.message);
      if (!res.destroyed) sendError(res, 500, 'Unable to load session details.');
    }
  });
}

/**
 * GET /api/usage
 * Claude usage/subscription information
 */
function handleGetUsage(req, res) {
  sendApiPayload(res, 'Failed to fetch usage', () => usageQuota.fetchUsage(), 'Unable to load usage information.');
}

/**
 * GET /api/spend?date=YYYY-MM-DD
 * One day's spend by provider, project and job; today without a date
 */
function handleGetSpend(req, res, parsedUrl) {
  const date = parsedUrl.searchParams.get('date');
  if (date !== null && !DATE_KEY.test(date)) return sendError(res, 400, 'date must be YYYY-MM-DD');
  sendApiPayload(res, 'Failed to read spend', () => spend.read(date), 'Unable to load spend information.');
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

// ─── HTTP server ──────────────────────────────────────────

const API_ROUTES = {
  GET: new Map([
    ['/api/sessions', handleGetSessions],
    ['/api/teams', handleGetTeams],
    ['/api/tasks', handleGetTasks],
    ['/api/session-detail', handleGetSessionDetail],
    ['/api/providers', handleGetProviders],
    ['/api/usage', handleGetUsage],
    ['/api/spend', handleGetSpend],
    ['/api/weather', handleGetWeather],
    ['/api/perf', perf.handleGetPerf],
    ['/api/changelog', staticFiles.handleGetChangelog],
    ['/api/portrait', portraits.handleGetPortrait],
    ['/api/portrait/status', portraits.handleGetPortraitStatus],
    ['/api/illuminator/status', illuminator.handleGetStatus],
    ['/api/illuminator/plates', illuminator.handleGetPlates],
    ['/api/illuminator/plate', illuminator.handleGetPlate],
  ]),
  HEAD: new Map([
    ['/api/portrait', portraits.handleGetPortrait],
    ['/api/portrait/status', portraits.handleGetPortraitStatus],
    ['/api/illuminator/plate', illuminator.handleGetPlate],
  ]),
  POST: new Map([
    ['/api/session-details', handlePostSessionDetails],
    ['/api/ingest/hook', bridge.handlePostIngestHook],
    ['/api/ingest/hobotnica', bridge.handlePostIngestHobotnica],
    ['/api/focus', bridge.handlePostFocus],
    ['/api/illuminator/config', illuminator.handlePostConfig],
    ['/api/illuminator/generate', illuminator.handlePostGenerate],
    ['/api/illuminator/delete', illuminator.handlePostDelete],
  ]),
};

const ALL_API_PATHS = new Set(Object.values(API_ROUTES).flatMap(routes => [...routes.keys()]));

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
  if (!apiHandler && ALL_API_PATHS.has(pathname)) {
    return sendError(res, 405, 'Method Not Allowed');
  }

  const routeHandler = apiHandler || staticFiles.handleStaticFile;
  return Promise.resolve()
    .then(() => routeHandler(req, res, parsedUrl))
    .catch((err) => {
      console.error(`[HTTP] ${req.method} ${pathname} failed:`, err);
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else sendError(res, 500, 'Internal Server Error');
    });
});

server.on('upgrade', ws.handleWebSocketUpgrade);

// ─── Start server ──────────────────────────────────────────

const BANNER_INNER_WIDTH = 64;

const BANNER_SKYLINE = Object.freeze([
  '    ·       *          .         .        *          .    ▄▀    ',
  '                   (            /\\              .         ▀▄    ',
  '        |>          )          /  \\                         ·   ',
  '       _|_         (          / __ \\                   |>       ',
  '      |_|_|   /\\   _|_       / |(o)|\\       /\\        /|\\       ',
  '   /\\ | # |  /  \\ |   |  ___/__|___|__\\___ /  \\      / | \\      ',
  '  /  \\|   | /____\\| # | /  _    ___    _  \\____\\    /__|__\\     ',
  ' /____\\___|_|_[#]_||_o_|| [#]  |   |  [#] || [] |  \\_______/~~~ ',
  ' ───────────────────────┴─────────────────┴┴────┴~~~~~~~~~~~~~~~',
]);

const BANNER_WORDMARK = Object.freeze([
  '▄███ █    ▄██▄ █  █ ███▄ ████   █   █ ███ █    █    ████',
  '█    █    █▄▄█ █  █ █  █ █▄▄    █   █  █  █    █    █▄▄ ',
  '█    █    █  █ █  █ █  █ █      ▀▄ ▄▀  █  █    █    █   ',
  '▀███ ████ █  █ ▀██▀ ███▀ ████     ▀   ███ ████ ████ ████',
]);

function paintBannerLine(line, spans, enabled) {
  if (!enabled) return line;
  const reset = '\x1b[0m';
  const styled = Array.from(line);
  let out = '';
  let active = '';
  for (let i = 0; i < styled.length; i++) {
    let code = '';
    for (const [from, to, ansi] of spans) {
      if (i >= from && i < to) code = ansi;
    }
    if (code !== active) {
      if (active) out += reset;
      if (code) out += code;
      active = code;
    }
    out += styled[i];
  }
  if (active) out += reset;
  return out;
}

function buildStartupBanner({ version = SERVER_IDENTITY.version, color = Boolean(process.stdout.isTTY && !process.env.NO_COLOR) } = {}) {
  const c = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const frame = (text) => c('38;5;179', text);
  const star = '\x1b[38;5;153m';
  const moon = '\x1b[38;5;222m';
  const smoke = '\x1b[38;5;244m';
  const banner = '\x1b[38;5;167m';
  const pine = '\x1b[38;5;71m';
  const stone = '\x1b[38;5;250m';
  const warm = '\x1b[38;5;214m';
  const sail = '\x1b[38;5;255m';
  const hull = '\x1b[38;5;137m';
  const water = '\x1b[38;5;67m';
  const ground = '\x1b[38;5;243m';
  const wordmarkColors = ['1;38;5;229', '1;38;5;221', '1;38;5;214', '1;38;5;178'];

  const skylineSpans = [
    [[0, 56, star], [56, 62, moon]],
    [[18, 22, smoke], [31, 35, stone], [46, 52, star], [56, 62, moon]],
    [[7, 11, banner], [19, 22, smoke], [30, 36, stone], [58, 62, star]],
    [[6, 11, stone], [18, 21, smoke], [29, 37, stone], [54, 58, banner]],
    [[5, 12, stone], [13, 17, stone], [18, 23, stone], [28, 38, stone], [31, 36, warm], [43, 47, stone], [53, 58, sail]],
    [[2, 6, pine], [6, 11, stone], [8, 9, warm], [12, 18, stone], [18, 23, stone], [25, 42, stone], [42, 48, stone], [52, 59, sail]],
    [[1, 6, pine], [6, 11, stone], [11, 18, stone], [18, 23, stone], [20, 21, warm], [24, 42, stone], [42, 48, stone], [51, 60, sail]],
    [[1, 6, pine], [6, 11, stone], [11, 18, stone], [13, 16, warm], [18, 23, stone], [20, 21, warm], [24, 42, stone], [26, 29, warm], [38, 41, warm], [42, 49, stone], [45, 47, warm], [51, 60, hull], [60, 64, water]],
    [[0, 49, ground], [49, 64, water]],
  ];

  const center = (plain, styled = plain) => {
    const left = Math.floor((BANNER_INNER_WIDTH - plain.length) / 2);
    const right = BANNER_INNER_WIDTH - plain.length - left;
    return `${frame('║')}${' '.repeat(left)}${styled}${' '.repeat(right)}${frame('║')}`;
  };

  const tagline = 'Isometric Pixel Village for AI Coding Agents';
  const credit = version ? `v${version}  ·  by TokenBrice` : 'by TokenBrice';
  const styledCredit = version
    ? `${c('38;5;180', `v${version}`)}${c('38;5;244', '  ·  by ')}${c('1;38;5;222', 'TokenBrice')}`
    : `${c('38;5;244', 'by ')}${c('1;38;5;222', 'TokenBrice')}`;

  return [
    '',
    frame(`╔${'═'.repeat(BANNER_INNER_WIDTH)}╗`),
    ...BANNER_SKYLINE.map((line, i) => `${frame('║')}${paintBannerLine(line, skylineSpans[i], color)}${frame('║')}`),
    frame(`╠${'═'.repeat(BANNER_INNER_WIDTH)}╣`),
    center(''),
    ...BANNER_WORDMARK.map((line, i) => center(line, c(wordmarkColors[i], line))),
    center(''),
    center(tagline, c('38;5;252', tagline)),
    center(credit, styledCredit),
    center(''),
    frame(`╚${'═'.repeat(BANNER_INNER_WIDTH)}╝`),
    '',
  ].join('\n');
}

function startServer() {
  if (server.listening) return server;
  configureGitEnrichmentWorker({
    enabled: true,
    onDataReady: ({ project = null, reason = 'git-enrichment-refresh' } = {}) => {
      if (shutdownStarted) return;
      watch.markProviderDataDirty({
        kind: 'git',
        reason,
        project,
        path: project,
      });
      watch.debouncedBroadcast();
    },
  });
  server.listen(PORT, LOOPBACK_HOST, () => {
    console.log(buildStartupBanner());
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

    const configuredPeers = peerSync.getConfiguredPeers();
    if (configuredPeers.length > 0) {
      console.log('  Remote peers:');
      for (const peer of configuredPeers) {
        const localPort = Number(new URL(peer.url).port);
        const portNote = peer.remotePort !== localPort ? ` -> remote :${peer.remotePort}` : '';
        console.log(`    - ${peer.label} (${peer.id}: ${peer.url}${portNote})`);
      }
      console.log('');
    }

    perf.startRuntimePerfSampling();
    startupTimer = setTimeout(() => {
      startupTimer = null;
      const watchPaths = watch.printStartupStats();
      usageQuota.init({
        // A new quota snapshot or failure (SV-7) reaches open tabs at once
        // through the overlay broadcast, without a transcript scan.
        onChange: () => watch.markProviderDataDirty({ kind: 'overlay', reason: 'usage-quota' }, null, { coalesce: false }),
        codexRateLimits: () => codexAdapter?.getRateLimitObservation?.() || null,
      });
      void spend.start();
      watch.startFileWatcher(watchPaths);
      peerSync.start();
      ws.startWebSocketHeartbeat();
    }, STARTUP_BOOTSTRAP_DELAY_MS);
  });
  return server;
}

// ─── Error handling ────────────────────────────────────────

server.on('error', (err) => {
  process.exitCode = 1;
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use.`);
  } else {
    console.error('Server error:', err.message);
  }
});

async function shutdownRuntime({ reason = 'shutdown', exitCode = 0, exitProcess = true } = {}) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  console.log(`\nShutting down server (${reason})...`);

  if (startupTimer) clearTimeout(startupTimer);
  peerSync.stop();
  watch.stopWatchTimers();
  bridge.stopBridgeTimers();
  ws.stopWebSocketHeartbeat();
  perf.stopRuntimePerfSampling();
  startupTimer = null;
  shutdownGitEnrichmentWorker();
  usageQuota.shutdown?.();

  watch.clearWatchers();
  staticFiles.clearStaticEtagCache();
  portraits.clearPortraitCache();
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
  perf.disableEventLoopDelayMonitor();
  ws.closeWebSocketClients();

  // Bound waiting for open connections independently of the journal flush.
  const closed = new Promise(resolve => {
    if (!server.listening) return resolve();
    const forceTimer = setTimeout(resolve, 2000);
    forceTimer.unref?.();
    server.close(() => {
      clearTimeout(forceTimer);
      resolve();
    });
  });
  try {
    await spend.stop();
  } catch (err) {
    console.warn('[Shutdown] Spend journal flush failed:', err?.message || err);
  }
  await closed;
  console.log('Server shutdown complete');
  if (exitProcess) process.exit(exitCode);
}

function installProcessHandlers() {
  process.once('uncaughtException', (err) => {
    perf.recordUncaughtException(err);
    console.error('Unhandled exception:', err?.stack || err?.message || err);
    shutdownRuntime({ reason: 'uncaughtException', exitCode: 1 });
  });
  process.on('unhandledRejection', (reason) => {
    perf.recordUnhandledRejection(reason);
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
    handleWebSocketUpgrade: ws.handleWebSocketUpgrade,
    handleTextMessage: ws.handleTextMessage,
    heartbeatTick: ws.heartbeatTick,
    sendInitialData: watch.sendInitialData,
    wsSend: ws.wsSend,
    broadcastUpdate: watch.broadcastUpdate,
    markProviderDataDirty: watch.markProviderDataDirty,
    wsClients: ws.wsClients,
    serverPerf: perf.serverPerf,
    SERVER_IDENTITY,
    DELTA_SNAPSHOT_INTERVAL_MS,
    RESYNC_FRESH_WINDOW_MS,
    WS_BACKPRESSURE_BYTES,
  },
  _staticTest: {
    handleStaticFile: staticFiles.handleStaticFile,
    isClientStaticPath,
    serveContainedFile: staticFiles.serveContainedFile,
  },
  _providerHealthTest: {
    buildProvidersPayload,
    serializeProviderHealth,
  },
  _watcherTest: {
    cacheControlFor: staticFiles.cacheControlFor,
    canonicalizeWatchDescriptors: watch.canonicalizeWatchDescriptors,
    dirtyDescriptorForWatch: watch.dirtyDescriptorForWatch,
    getWatchFallbackSignature: watch.getWatchFallbackSignature,
    installProcessHandlers,
    onFirstWebSocketClient: watch.onFirstWebSocketClient,
    onLastWebSocketClient: watch.onLastWebSocketClient,
    refreshWatchPaths: watch.refreshWatchPaths,
    sampleLinuxWatcherCount: perf.sampleLinuxWatcherCount,
    getLinuxWatchers: perf.getLinuxWatchers,
    resetLinuxWatchSampleAt: perf.resetLinuxWatchSampleAt,
    selectProbeDescriptors: watch.selectProbeDescriptors,
    selectWatchDescriptors: watch.selectWatchDescriptors,
    watcherTopologySnapshot: watch.watcherTopologySnapshot,
    constants: {
      LINUX_WATCH_SAMPLE_INTERVAL_MS,
      WATCH_DYNAMIC_CAP,
      WATCH_ACTIVE_PROBE_CAP,
      WATCH_FALLBACK_MAX_ENTRIES,
      WATCH_FALLBACK_MAX_AGE_MS,
    },
  },
  _perfTest: {
    getProcessErrorTelemetry: perf.getProcessErrorTelemetry,
    recordUnhandledRejection: perf.recordUnhandledRejection,
    recordUncaughtException: perf.recordUncaughtException,
    resetProcessErrorTelemetry: perf.resetProcessErrorTelemetry,
    processErrorDetailMaxLength: PROCESS_ERROR_DETAIL_MAX_LENGTH,
  },
};
