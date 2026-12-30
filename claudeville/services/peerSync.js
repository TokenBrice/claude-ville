/**
 * Remote peer synchronization service.
 *
 * Connects to opt-in loopback peer ClaudeVille servers (typically reached via
 * an external SSH local port forward such as `127.0.0.1:4001 -> Mac 127.0.0.1:4000`)
 * and merges their sessions, collisions, and teams into this server's snapshot
 * without touching local adapters, local disk watchers, or local residency.
 *
 * Active mode (at least one local browser WebSocket client) prefers a peer `/ws`
 * connection so the remote server keeps its own watchers live even when no
 * browser is open on the remote machine, falling back to 2 s HTTP polling if
 * `/ws` is unavailable. Idle mode (zero local browser clients) closes peer `/ws`
 * sockets and polls `GET /api/sessions` every 30 s so daily spend stays current.
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { normalizeDetail } = require('../adapters');
const { gitEventWireFrom, rehydrateGitEvents } = require('../src/application/GitWireCodec.js');

const WS_MAGIC_STRING = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const PEER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const DISABLED_ENV_VALUES = new Set(['', '0', 'off', 'none', 'false']);

const PEER_SYNC_DEFAULTS = Object.freeze({
  maxPeers: 8,
  maxSessionsPerPeer: 512,
  maxResponseBytes: 4 * 1024 * 1024,
  maxHandshakeBytes: 16 * 1024,
  requestTimeoutMs: 2_000,
  activePollIntervalMs: 2_000,
  idlePollIntervalMs: 30_000,
  teamsPollIntervalMs: 10_000,
  backoffStepsMs: Object.freeze([2_000, 5_000, 10_000, 15_000]),
  staleAfterMs: 15_000,
  clearAfterMs: 45_000,
  wsFallbackRetryMs: 60_000,
  wsPingIntervalMs: 15_000,
  wsPongTimeoutMs: 5_000,
  detailCacheTtlMs: 5_000,
  detailStaleMaxAgeMs: 60_000,
  detailCacheMaxEntries: 128,
  routingCacheMaxEntries: 2048,
});

function sanitizeErrorCode(value) {
  if (typeof value !== 'string' || !value) return null;
  const normalized = value
    .toUpperCase()
    .replace(/[^A-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized ? normalized.slice(0, 48) : null;
}

function parsePort(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  return num;
}

/**
 * Validate and normalize one peer entry. Rejects any non-loopback URL,
 * non-HTTP scheme, credentials, path/query, or malformed id.
 */
function normalizePeerEntry(raw, { warn = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warn?.('Peer entry must be an object');
    return null;
  }
  const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
  if (!id || id === 'local' || !PEER_ID_PATTERN.test(id)) {
    warn?.(`Rejected peer with invalid id "${String(raw.id || '')}"`);
    return null;
  }
  const rawLabel = typeof raw.label === 'string' ? raw.label.trim() : '';
  const label = (rawLabel || id).slice(0, 48);
  const rawUrl = typeof raw.url === 'string' ? raw.url.trim() : '';
  if (!rawUrl) {
    warn?.(`Rejected peer "${id}": missing url`);
    return null;
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    warn?.(`Rejected peer "${id}": invalid url`);
    return null;
  }
  if (parsed.protocol !== 'http:') {
    warn?.(`Rejected peer "${id}": only http:// loopback URLs are allowed`);
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) {
    warn?.(`Rejected peer "${id}": hostname must be 127.0.0.1 or localhost`);
    return null;
  }
  if (parsed.username || parsed.password) {
    warn?.(`Rejected peer "${id}": URL credentials are not allowed`);
    return null;
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    warn?.(`Rejected peer "${id}": URL must not include a path, query, or fragment`);
    return null;
  }
  const port = parsePort(parsed.port);
  if (!port) {
    warn?.(`Rejected peer "${id}": explicit loopback port is required`);
    return null;
  }
  const remotePort = raw.remotePort === undefined || raw.remotePort === null
    ? port
    : parsePort(raw.remotePort);
  if (!remotePort) {
    warn?.(`Rejected peer "${id}": invalid remotePort`);
    return null;
  }
  const hostHeader = `${hostname}:${remotePort}`;
  return Object.freeze({
    id,
    label,
    hostname,
    port,
    remotePort,
    hostHeader,
    originHeader: `http://${hostHeader}`,
    url: `http://${hostname}:${port}`,
  });
}

function parseShorthandPeers(text, warn) {
  const entries = [];
  for (const token of text.split(',')) {
    const part = token.trim();
    if (!part) continue;
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      warn?.(`Ignored malformed CLAUDEVILLE_PEERS entry "${part}"`);
      continue;
    }
    const left = part.slice(0, eqIndex).trim();
    const right = part.slice(eqIndex + 1).trim();
    const colonIndex = left.indexOf(':');
    const id = colonIndex >= 0 ? left.slice(0, colonIndex).trim() : left;
    const label = colonIndex >= 0 ? left.slice(colonIndex + 1).trim() : '';
    const pipeIndex = right.indexOf('|');
    const url = pipeIndex >= 0 ? right.slice(0, pipeIndex).trim() : right;
    const remotePort = pipeIndex >= 0 ? right.slice(pipeIndex + 1).trim() : undefined;
    entries.push({ id, label: label || id, url, ...(remotePort !== undefined && { remotePort }) });
  }
  return entries;
}

function loadRawPeerEntries({ peers = null, env = process.env, filePath = null, warn = null } = {}) {
  if (Array.isArray(peers)) return peers;

  if (env && Object.prototype.hasOwnProperty.call(env, 'CLAUDEVILLE_PEERS') && env.CLAUDEVILLE_PEERS !== undefined) {
    const rawEnv = String(env.CLAUDEVILLE_PEERS).trim();
    if (DISABLED_ENV_VALUES.has(rawEnv.toLowerCase())) return [];
    if (rawEnv.startsWith('[') || rawEnv.startsWith('{')) {
      try {
        const parsed = JSON.parse(rawEnv);
        return Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.peers) ? parsed.peers : []);
      } catch (err) {
        warn?.(`Failed to parse CLAUDEVILLE_PEERS JSON: ${err.message}`);
        return [];
      }
    }
    return parseShorthandPeers(rawEnv, warn);
  }

  const resolvedPath = filePath
    || env?.CLAUDEVILLE_PEERS_FILE
    || path.join(env?.HOME || os.homedir(), '.claudeville', 'peers.json');
  try {
    const raw = fs.readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.peers) ? parsed.peers : []);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      warn?.(`Failed to load peers config from ${resolvedPath}: ${err.message}`);
    }
    return [];
  }
}

/**
 * Load and validate configured peers from explicit options, `CLAUDEVILLE_PEERS`,
 * or `~/.claudeville/peers.json` (`CLAUDEVILLE_PEERS_FILE` overrides).
 */
function loadPeerConfig(options = {}) {
  const maxPeers = Number.isInteger(options.maxPeers) && options.maxPeers > 0
    ? options.maxPeers
    : PEER_SYNC_DEFAULTS.maxPeers;
  const warn = typeof options.warn === 'function'
    ? options.warn
    : (msg) => console.warn(`[Peer] ${msg}`);
  const rawEntries = loadRawPeerEntries({ ...options, warn });
  const normalized = [];
  const seenIds = new Set();
  for (const entry of rawEntries) {
    if (normalized.length >= maxPeers) {
      warn(`Peer count capped at ${maxPeers}; ignoring remaining entries`);
      break;
    }
    const peer = normalizePeerEntry(entry, { warn });
    if (!peer) continue;
    if (seenIds.has(peer.id)) {
      warn(`Duplicate peer id "${peer.id}" ignored`);
      continue;
    }
    seenIds.add(peer.id);
    normalized.push(peer);
  }
  return normalized;
}

function createMaskedClientFrame(payload, opcode = 0x1) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(body.length);
  for (let i = 0; i < body.length; i++) masked[i] = body[i] ^ mask[i % 4];

  let header;
  if (body.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | body.length]);
  } else if (body.length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  return Buffer.concat([header, mask, masked]);
}

function parseHttpHeaders(rawHeaderText) {
  const lines = rawHeaderText.split('\r\n');
  const statusMatch = (lines[0] || '').match(/^HTTP\/1\.[01][ \t]+(\d{3})(?:[ \t]|$)/i);
  const statusCode = Number(statusMatch?.[1] || 0);
  const headers = Object.create(null);
  for (let i = 1; i < lines.length; i++) {
    const colon = lines[i].indexOf(':');
    if (colon <= 0) continue;
    const key = lines[i].slice(0, colon).trim().toLowerCase();
    const val = lines[i].slice(colon + 1).trim();
    if (!key) continue;
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val;
  }
  return { statusCode, headers };
}

function cloneCollision(collision, idMap) {
  if (!collision || typeof collision !== 'object') return null;
  const remap = (id) => (idMap && idMap.has(String(id)) ? idMap.get(String(id)) : id);
  const agents = Array.isArray(collision.agents) ? collision.agents.map(remap) : [];
  const next = { ...collision, agents };
  if (Array.isArray(collision.observations)) {
    next.observations = collision.observations.map((obs) => (
      obs && typeof obs === 'object' ? { ...obs, agentId: remap(obs.agentId) } : obs
    ));
  }
  return next;
}

function digestSnapshot(sessions, collisions, teams, isStale) {
  return crypto.createHash('sha1')
    .update(JSON.stringify({ sessions, collisions, teams, isStale }))
    .digest('hex');
}

function createPeerSync({
  peers = null,
  env = process.env,
  filePath = null,
  localBootId = null,
  onChange = () => {},
  timings = {},
  log = console.log,
  warn = console.warn,
  clock = Date.now,
} = {}) {
  const cfg = { ...PEER_SYNC_DEFAULTS, ...timings };
  const configs = loadPeerConfig({
    peers,
    env,
    filePath,
    maxPeers: cfg.maxPeers,
    warn: (msg) => warn(`[Peer] ${msg}`),
  });

  let started = false;
  let stopped = false;
  let active = false;
  const peerStates = new Map();
  const inFlightRequests = new Set();
  // Bounded routing table: effectiveSessionId -> { peerId, remoteSessionId }
  const routingMap = new Map();
  // Bounded detail cache: `${peerId}::${provider}::${remoteSessionId}::${project}` -> { value, at }
  const detailCache = new Map();

  for (const config of configs) {
    peerStates.set(config.id, {
      config,
      hostStamp: Object.freeze({ id: config.id, label: config.label, remote: true }),
      state: 'idle',
      transport: 'none',
      wsSocket: null,
      wsPingTimer: null,
      wsPongTimer: null,
      wsPingSentAt: 0,
      wsFallbackUntil: 0,
      pollTimer: null,
      stalenessTimer: null,
      pollInFlight: false,
      consecutiveFailures: 0,
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastTeamsPollAt: 0,
      rttMs: null,
      errorCode: null,
      lastLoggedState: null,
      isStale: false,
      rawSessions: [],
      rawCollisions: [],
      rawTeams: [],
      digest: null,
    });
  }

  function nowMs() {
    const value = Number(clock());
    return Number.isFinite(value) ? value : Date.now();
  }

  function rememberRoute(effectiveId, peerId, remoteSessionId) {
    routingMap.delete(effectiveId);
    routingMap.set(effectiveId, { peerId, remoteSessionId });
    while (routingMap.size > cfg.routingCacheMaxEntries) {
      const oldest = routingMap.keys().next().value;
      if (oldest === undefined) break;
      routingMap.delete(oldest);
    }
  }

  function setDetailCache(key, value, at) {
    detailCache.delete(key);
    detailCache.set(key, { value, at });
    while (detailCache.size > cfg.detailCacheMaxEntries) {
      const oldest = detailCache.keys().next().value;
      if (oldest === undefined) break;
      detailCache.delete(oldest);
    }
  }

  function logTransition(peer, nextBucket, detail = '') {
    if (peer.lastLoggedState === nextBucket) return;
    peer.lastLoggedState = nextBucket;
    if (nextBucket === 'connected') {
      log(`[Peer] ${peer.config.label} (${peer.config.id}) connected via ${peer.transport}`);
    } else if (nextBucket === 'unreachable') {
      warn(`[Peer] ${peer.config.label} (${peer.config.id}) unreachable${detail ? ` (${detail})` : ''}`);
    }
  }

  function notifyChange(peerId, reason) {
    if (stopped) return;
    try {
      onChange({ peerId, reason });
    } catch (err) {
      warn(`[Peer] onChange callback failed: ${err?.message || err}`);
    }
  }

  function clearPeerTimers(peer) {
    for (const key of ['pollTimer', 'stalenessTimer', 'wsPingTimer', 'wsPongTimer']) {
      if (peer[key]) clearTimeout(peer[key]);
      peer[key] = null;
    }
  }

  function closePeerWebSocket(peer, { sendClose = true } = {}) {
    if (peer.wsPingTimer) clearTimeout(peer.wsPingTimer);
    if (peer.wsPongTimer) clearTimeout(peer.wsPongTimer);
    peer.wsPingTimer = null;
    peer.wsPongTimer = null;
    const socket = peer.wsSocket;
    peer.wsSocket = null;
    if (!socket) return;
    socket._cvDetached = true;
    socket.removeAllListeners();
    socket.on('error', () => {});
    if (sendClose && !socket.destroyed && socket.writable) {
      try {
        socket.end(createMaskedClientFrame(Buffer.from([0x03, 0xe8]), 0x8));
      } catch {
        socket.destroy();
      }
      return;
    }
    socket.destroy();
  }

  function requestPeerJson(peer, { method = 'GET', pathname, body = null } = {}) {
    return new Promise((resolve, reject) => {
      if (stopped) return reject(Object.assign(new Error('PeerSync stopped'), { code: 'STOPPED' }));
      const startedAt = nowMs();
      const bodyBuffer = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
      const headers = {
        Host: peer.config.hostHeader,
        Accept: 'application/json',
        'Accept-Encoding': 'gzip',
      };
      if (bodyBuffer) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = bodyBuffer.length;
      }

      let settled = false;
      let timer = null;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        inFlightRequests.delete(req);
        if (err) reject(err);
        else resolve(value);
      };

      const req = http.request({
        hostname: peer.config.hostname,
        port: peer.config.port,
        method,
        path: pathname,
        headers,
      }, (res) => {
        const chunks = [];
        let receivedBytes = 0;
        res.on('data', (chunk) => {
          receivedBytes += chunk.length;
          if (receivedBytes > cfg.maxResponseBytes) {
            req.destroy();
            finish(Object.assign(new Error('Peer response exceeded size limit'), { code: 'RESPONSE_TOO_LARGE' }));
            return;
          }
          chunks.push(chunk);
        });
        res.once('error', (err) => finish(err));
        res.once('aborted', () => finish(Object.assign(new Error('Peer response aborted'), { code: 'ABORTED' })));
        res.once('end', () => {
          if (settled) return;
          const rttMs = Math.max(0, nowMs() - startedAt);
          if (res.statusCode !== 200) {
            finish(Object.assign(new Error(`Peer returned HTTP ${res.statusCode}`), {
              code: `HTTP_${res.statusCode}`,
              statusCode: res.statusCode,
            }));
            return;
          }
          let buffer = Buffer.concat(chunks);
          const encoding = String(res.headers['content-encoding'] || '').toLowerCase().trim();
          if (encoding === 'gzip') {
            try {
              buffer = zlib.gunzipSync(buffer, { maxOutputLength: cfg.maxResponseBytes });
            } catch (err) {
              const code = err?.code === 'ERR_BUFFER_TOO_LARGE' ? 'RESPONSE_TOO_LARGE' : 'GZIP_INVALID';
              finish(Object.assign(new Error(`Invalid gzip response: ${err.message}`), { code }));
              return;
            }
          }
          try {
            const data = JSON.parse(buffer.toString('utf8'));
            finish(null, { data, rttMs });
          } catch (err) {
            finish(Object.assign(new Error(`Invalid peer JSON: ${err.message}`), { code: 'INVALID_JSON' }));
          }
        });
      });

      inFlightRequests.add(req);
      timer = setTimeout(() => {
        req.destroy();
        finish(Object.assign(new Error('Peer request timed out'), { code: 'TIMEOUT' }));
      }, cfg.requestTimeoutMs);
      timer.unref?.();
      req.once('error', (err) => finish(err));
      req.end(bodyBuffer);
    });
  }

  function transformPeerSnapshot(peer, payload) {
    const wire = gitEventWireFrom(payload);
    const incoming = Array.isArray(payload?.sessions) ? payload.sessions : [];
    const sessions = [];
    for (const row of incoming) {
      if (sessions.length >= cfg.maxSessionsPerPeer) break;
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const sessionId = typeof row.sessionId === 'string' ? row.sessionId.trim() : '';
      if (!sessionId) continue;
      // Drop synthetic repository placeholders so remote idle repos do not
      // populate this machine's local Harbor.
      if (row.provider === 'git' && row.agentType === 'repository') continue;
      // Never re-import sessions that are already remote on the peer (prevents
      // A <-> B feedback loops if two machines point at each other).
      if (row.host?.remote === true) continue;
      const gitEvents = Array.isArray(row.gitEvents) ? rehydrateGitEvents(row.gitEvents, wire) : [];
      sessions.push({
        ...row,
        sessionId,
        gitEvents,
        host: peer.hostStamp,
      });
    }
    const validIds = new Set(sessions.map(s => s.sessionId));
    const collisions = Array.isArray(payload?.collisions)
      ? payload.collisions
        .filter(c => c && typeof c === 'object' && Array.isArray(c.agents)
          && c.agents.some(id => validIds.has(String(id))))
        .map(c => cloneCollision(c, null))
      : [];
    return { sessions, collisions };
  }

  function applyPeerSnapshot(peer, payload, { teams = undefined, transport = peer.transport, rttMs = null } = {}) {
    if (localBootId && payload?.server?.bootId && payload.server.bootId === localBootId) {
      recordPeerFailure(peer, 'SELF_LOOP');
      closePeerWebSocket(peer, { sendClose: false });
      return { ok: false, changed: false };
    }
    const now = nowMs();
    const { sessions, collisions } = transformPeerSnapshot(peer, payload);
    const nextTeams = Array.isArray(teams)
      ? teams.filter(t => t && typeof t === 'object').map(t => ({ ...t, host: peer.hostStamp }))
      : peer.rawTeams;

    peer.transport = transport;
    peer.state = 'connected';
    peer.errorCode = null;
    peer.consecutiveFailures = 0;
    peer.lastSuccessAt = now;
    if (rttMs !== null) peer.rttMs = rttMs;
    peer.isStale = false;
    if (peer.stalenessTimer) {
      clearTimeout(peer.stalenessTimer);
      peer.stalenessTimer = null;
    }
    logTransition(peer, 'connected');

    const nextDigest = digestSnapshot(sessions, collisions, nextTeams, false);
    const changed = nextDigest !== peer.digest;
    peer.rawSessions = sessions;
    peer.rawCollisions = collisions;
    peer.rawTeams = nextTeams;
    peer.digest = nextDigest;
    for (const s of sessions) rememberRoute(s.sessionId, peer.config.id, s.sessionId);

    if (changed) notifyChange(peer.config.id, `peer-${transport}`);
    return { ok: true, changed };
  }

  function evaluateStaleness(peer) {
    if (stopped) return;
    if (peer.stalenessTimer) {
      clearTimeout(peer.stalenessTimer);
      peer.stalenessTimer = null;
    }
    if (peer.state === 'connected') return;
    if (peer.lastSuccessAt === null || (peer.rawSessions.length === 0 && peer.rawTeams.length === 0)) {
      return;
    }
    const elapsed = Math.max(0, nowMs() - peer.lastSuccessAt);
    if (elapsed >= cfg.clearAfterMs) {
      const hadData = peer.rawSessions.length > 0 || peer.rawCollisions.length > 0 || peer.rawTeams.length > 0 || peer.isStale;
      peer.rawSessions = [];
      peer.rawCollisions = [];
      peer.rawTeams = [];
      peer.isStale = false;
      peer.state = 'unreachable';
      peer.digest = digestSnapshot([], [], [], false);
      if (hadData) notifyChange(peer.config.id, 'peer-cleared');
      return;
    }
    if (elapsed >= cfg.staleAfterMs) {
      const becameStale = !peer.isStale;
      peer.isStale = true;
      peer.state = 'stale';
      if (becameStale) {
        peer.digest = digestSnapshot(peer.rawSessions, peer.rawCollisions, peer.rawTeams, true);
        notifyChange(peer.config.id, 'peer-stale');
      }
      const remaining = Math.max(10, cfg.clearAfterMs - elapsed);
      peer.stalenessTimer = setTimeout(() => evaluateStaleness(peer), remaining);
      peer.stalenessTimer.unref?.();
      return;
    }
    const untilStale = Math.max(10, cfg.staleAfterMs - elapsed);
    peer.stalenessTimer = setTimeout(() => evaluateStaleness(peer), untilStale);
    peer.stalenessTimer.unref?.();
  }

  function backoffDelayMs(peer) {
    const steps = cfg.backoffStepsMs;
    const index = Math.min(Math.max(0, peer.consecutiveFailures - 1), steps.length - 1);
    const delay = steps[index];
    return active ? delay : Math.max(delay, cfg.idlePollIntervalMs);
  }

  function recordPeerFailure(peer, rawCode) {
    const code = sanitizeErrorCode(rawCode) || 'UNREACHABLE';
    peer.consecutiveFailures++;
    peer.errorCode = code;
    peer.state = peer.isStale ? 'stale' : 'unreachable';
    logTransition(peer, 'unreachable', code);
    evaluateStaleness(peer);
  }

  function scheduleNextAttempt(peer, delayMs) {
    if (stopped || !started) return;
    if (peer.pollTimer) clearTimeout(peer.pollTimer);
    peer.pollTimer = setTimeout(() => {
      peer.pollTimer = null;
      if (stopped || !started) return;
      drivePeer(peer);
    }, Math.max(0, delayMs));
    peer.pollTimer.unref?.();
  }

  async function pollPeerHttp(peer, { includeTeams = false } = {}) {
    if (stopped || peer.pollInFlight) return false;
    peer.pollInFlight = true;
    peer.lastAttemptAt = nowMs();
    if (peer.state === 'idle') peer.state = 'connecting';
    try {
      const { data, rttMs } = await requestPeerJson(peer, { pathname: '/api/sessions' });
      if (stopped || peer.wsSocket) return false;
      if (!data || !Array.isArray(data.sessions)) {
        throw Object.assign(new Error('Missing sessions array'), { code: 'INVALID_PAYLOAD' });
      }
      let teams;
      const now = nowMs();
      if (includeTeams || now - peer.lastTeamsPollAt >= cfg.teamsPollIntervalMs) {
        try {
          const teamsRes = await requestPeerJson(peer, { pathname: '/api/teams' });
          if (Array.isArray(teamsRes?.data?.teams)) {
            teams = teamsRes.data.teams;
            peer.lastTeamsPollAt = nowMs();
          }
        } catch {
          // Teams are optional metadata; keep previously fetched teams.
        }
      }
      if (stopped || peer.wsSocket) return false;
      const applied = applyPeerSnapshot(peer, data, { teams, transport: 'http', rttMs });
      if (!peer.wsSocket) {
        const nextDelay = applied.ok
          ? (active ? cfg.activePollIntervalMs : cfg.idlePollIntervalMs)
          : backoffDelayMs(peer);
        scheduleNextAttempt(peer, nextDelay);
      }
      return applied.ok;
    } catch (err) {
      if (stopped || peer.wsSocket) return false;
      recordPeerFailure(peer, err?.code || err?.message);
      scheduleNextAttempt(peer, backoffDelayMs(peer));
      return false;
    } finally {
      peer.pollInFlight = false;
    }
  }

  function connectPeerWebSocket(peer) {
    if (stopped || !started || !active || peer.wsSocket) return;
    if (peer.pollTimer) {
      clearTimeout(peer.pollTimer);
      peer.pollTimer = null;
    }
    peer.lastAttemptAt = nowMs();
    if (peer.state === 'idle') peer.state = 'connecting';

    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto.createHash('sha1').update(key + WS_MAGIC_STRING).digest('base64');
    const connectStartedAt = nowMs();

    const socket = net.createConnection({ host: peer.config.hostname, port: peer.config.port });
    peer.wsSocket = socket;
    socket.setNoDelay(true);

    let tcpConnected = false;
    let receivedAnyBytes = false;
    let handshakeComplete = false;
    let handshakeBuffer = Buffer.alloc(0);
    let frameBuffer = Buffer.alloc(0);
    let fragmentOpcode = 0;
    let fragmentChunks = [];
    let fragmentBytes = 0;
    let closed = false;

    let handshakeTimer = setTimeout(() => {
      if (!handshakeComplete) handleDisconnect('WS_TIMEOUT');
    }, cfg.requestTimeoutMs);
    handshakeTimer.unref?.();

    function stopPingTimers() {
      if (peer.wsPingTimer) clearTimeout(peer.wsPingTimer);
      if (peer.wsPongTimer) clearTimeout(peer.wsPongTimer);
      peer.wsPingTimer = null;
      peer.wsPongTimer = null;
    }

    function resetLiveness() {
      if (peer.wsPongTimer) {
        clearTimeout(peer.wsPongTimer);
        peer.wsPongTimer = null;
      }
      peer.lastSuccessAt = nowMs();
      schedulePing();
    }

    function schedulePing() {
      if (closed || stopped || socket._cvDetached) return;
      if (peer.wsPingTimer) clearTimeout(peer.wsPingTimer);
      peer.wsPingTimer = setTimeout(() => {
        peer.wsPingTimer = null;
        if (closed || stopped || socket._cvDetached || socket.destroyed || !socket.writable) return;
        const sentAt = nowMs();
        peer.wsPingSentAt = sentAt;
        try {
          socket.write(createMaskedClientFrame('{"type":"ping"}', 0x1));
        } catch {
          handleDisconnect('WS_WRITE_FAILED');
          return;
        }
        if (peer.wsPongTimer) clearTimeout(peer.wsPongTimer);
        peer.wsPongTimer = setTimeout(() => {
          peer.wsPongTimer = null;
          if (closed || stopped || socket._cvDetached) return;
          // Ignore overdue timers after local system suspend.
          const elapsed = nowMs() - sentAt;
          if (elapsed < 0 || elapsed > Math.max(2 * cfg.wsPongTimeoutMs, cfg.wsPingIntervalMs)) {
            schedulePing();
            return;
          }
          handleDisconnect('WS_TIMEOUT');
        }, cfg.wsPongTimeoutMs);
        peer.wsPongTimer.unref?.();
      }, cfg.wsPingIntervalMs);
      peer.wsPingTimer.unref?.();
    }

    function handleDisconnect(code, { fallbackToHttp = false } = {}) {
      if (closed) return;
      closed = true;
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
      if (socket._cvDetached) return;
      if (peer.wsSocket === socket) peer.wsSocket = null;
      stopPingTimers();
      socket.removeAllListeners();
      socket.on('error', () => {});
      if (!socket.destroyed) socket.destroy();
      if (stopped || !started) return;
      if (fallbackToHttp) {
        peer.wsFallbackUntil = nowMs() + cfg.wsFallbackRetryMs;
        void pollPeerHttp(peer, { includeTeams: true });
        return;
      }
      recordPeerFailure(peer, code);
      scheduleNextAttempt(peer, backoffDelayMs(peer));
    }

    function handleTextFrame(text) {
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'pong') {
        if (peer.wsPingSentAt > 0) peer.rttMs = Math.max(0, nowMs() - peer.wsPingSentAt);
        resetLiveness();
        return;
      }
      if (msg.type === 'snapshot-error') {
        handleDisconnect('SNAPSHOT_UNAVAILABLE');
        return;
      }
      if ((msg.type === 'init' || msg.type === 'update') && Array.isArray(msg.sessions)) {
        const rttMs = msg.type === 'init' && peer.transport !== 'ws'
          ? Math.max(0, nowMs() - connectStartedAt)
          : null;
        resetLiveness();
        applyPeerSnapshot(peer, msg, {
          teams: Array.isArray(msg.teams) ? msg.teams : undefined,
          transport: 'ws',
          rttMs,
        });
      }
    }

    function consumeFrames() {
      while (!closed && frameBuffer.length >= 2) {
        const first = frameBuffer[0];
        const second = frameBuffer[1];
        const isFinal = (first & 0x80) !== 0;
        const opcode = first & 0x0f;
        const masked = (second & 0x80) !== 0;
        if (masked) {
          handleDisconnect('WS_PROTOCOL_ERROR');
          return;
        }
        let length = second & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (frameBuffer.length < 4) return;
          length = frameBuffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (frameBuffer.length < 10) return;
          const extended = frameBuffer.readBigUInt64BE(2);
          if (extended > BigInt(cfg.maxResponseBytes)) {
            handleDisconnect('RESPONSE_TOO_LARGE');
            return;
          }
          length = Number(extended);
          offset = 10;
        }
        if (length > cfg.maxResponseBytes) {
          handleDisconnect('RESPONSE_TOO_LARGE');
          return;
        }
        if (frameBuffer.length < offset + length) return;
        const payload = frameBuffer.subarray(offset, offset + length);
        frameBuffer = frameBuffer.subarray(offset + length);

        if (opcode === 0x9) {
          // Protocol ping: reply with masked pong immediately.
          resetLiveness();
          try {
            if (!socket.destroyed && socket.writable) {
              socket.write(createMaskedClientFrame(payload, 0xa));
            }
          } catch {
            handleDisconnect('WS_WRITE_FAILED');
            return;
          }
          continue;
        }
        if (opcode === 0xa) {
          resetLiveness();
          continue;
        }
        if (opcode === 0x8) {
          handleDisconnect('WS_CLOSED');
          return;
        }
        if (opcode === 0x1 || opcode === 0x0) {
          if (opcode === 0x1) {
            fragmentOpcode = 0x1;
            fragmentChunks = [Buffer.from(payload)];
            fragmentBytes = payload.length;
          } else {
            if (fragmentOpcode !== 0x1) {
              handleDisconnect('WS_PROTOCOL_ERROR');
              return;
            }
            fragmentBytes += payload.length;
            if (fragmentBytes > cfg.maxResponseBytes) {
              handleDisconnect('RESPONSE_TOO_LARGE');
              return;
            }
            fragmentChunks.push(Buffer.from(payload));
          }
          if (isFinal) {
            const full = fragmentChunks.length === 1
              ? fragmentChunks[0]
              : Buffer.concat(fragmentChunks);
            fragmentOpcode = 0;
            fragmentChunks = [];
            fragmentBytes = 0;
            handleTextFrame(full.toString('utf8'));
          }
          continue;
        }
        handleDisconnect('WS_UNSUPPORTED_OPCODE');
        return;
      }
    }

    socket.once('connect', () => {
      if (closed || socket._cvDetached) return;
      tcpConnected = true;
      const reqLines = [
        'GET /ws HTTP/1.1',
        `Host: ${peer.config.hostHeader}`,
        `Origin: ${peer.config.originHeader}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ];
      socket.write(reqLines.join('\r\n'));
    });

    socket.on('data', (chunk) => {
      if (closed || socket._cvDetached) return;
      receivedAnyBytes = true;
      if (!handshakeComplete) {
        handshakeBuffer = Buffer.concat([handshakeBuffer, chunk]);
        const boundary = handshakeBuffer.indexOf('\r\n\r\n');
        if (boundary === -1) {
          if (handshakeBuffer.length > cfg.maxHandshakeBytes) {
            handleDisconnect('WS_HANDSHAKE_TOO_LARGE');
          }
          return;
        }
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
        const headerText = handshakeBuffer.subarray(0, boundary).toString('latin1');
        const { statusCode, headers } = parseHttpHeaders(headerText);
        if (statusCode !== 101) {
          const fallbackToHttp = [400, 404, 405, 426, 501].includes(statusCode);
          handleDisconnect(`WS_HTTP_${statusCode || 'INVALID'}`, { fallbackToHttp });
          return;
        }
        if (headers['sec-websocket-accept'] !== expectedAccept) {
          handleDisconnect('WS_ACCEPT_MISMATCH');
          return;
        }
        handshakeComplete = true;
        peer.rttMs = Math.max(0, nowMs() - connectStartedAt);
        // Request full frames so peer ingestion stays self-contained without delta state.
        try {
          socket.write(createMaskedClientFrame('{"type":"hello","deltas":false}', 0x1));
        } catch {
          handleDisconnect('WS_WRITE_FAILED');
          return;
        }
        schedulePing();
        frameBuffer = handshakeBuffer.subarray(boundary + 4);
        handshakeBuffer = Buffer.alloc(0);
        consumeFrames();
        return;
      }
      frameBuffer = frameBuffer.length ? Buffer.concat([frameBuffer, chunk]) : chunk;
      consumeFrames();
    });

    socket.once('error', (err) => handleDisconnect(err?.code || 'WS_ERROR'));
    socket.once('close', () => {
      // A plain HTTP server with no upgrade listener closes the socket immediately
      // without writing an HTTP response; fall back to HTTP polling in that case.
      const fallbackToHttp = tcpConnected && !handshakeComplete && !receivedAnyBytes;
      handleDisconnect('WS_CLOSED', { fallbackToHttp });
    });
  }

  function drivePeer(peer) {
    if (stopped || !started) return;
    if (active && nowMs() >= peer.wsFallbackUntil) {
      connectPeerWebSocket(peer);
    } else {
      void pollPeerHttp(peer, { includeTeams: peer.lastTeamsPollAt === 0 });
    }
  }

  function start() {
    if (started || stopped || peerStates.size === 0) return;
    started = true;
    for (const peer of peerStates.values()) {
      if (active) {
        drivePeer(peer);
      } else {
        // Immediate initial HTTP pull so the first REST/WS snapshot already sees remote peers.
        void pollPeerHttp(peer, { includeTeams: true });
      }
    }
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    started = false;
    for (const req of inFlightRequests) {
      try { req.destroy(); } catch { /* ignore */ }
    }
    inFlightRequests.clear();
    for (const peer of peerStates.values()) {
      clearPeerTimers(peer);
      closePeerWebSocket(peer, { sendClose: false });
    }
    detailCache.clear();
  }

  function setActive(nextActive) {
    const target = Boolean(nextActive);
    if (active === target) return;
    active = target;
    if (!started || stopped || peerStates.size === 0) return;
    for (const peer of peerStates.values()) {
      if (active) {
        if (peer.pollTimer) {
          clearTimeout(peer.pollTimer);
          peer.pollTimer = null;
        }
        drivePeer(peer);
      } else {
        // Let the remote server retire its dynamic watchers while nobody watches locally.
        closePeerWebSocket(peer, { sendClose: true });
        scheduleNextAttempt(peer, cfg.idlePollIntervalMs);
      }
    }
  }

  /**
   * Merge peer sessions & collisions after local residency and local collision
   * detection. Local rows always retain their exact sessionIds; colliding
   * remote IDs are defensively namespaced as `peer:<peerId>:<sessionId>`.
   */
  function mergeWithLocal(localSessions = [], localCollisions = []) {
    if (peerStates.size === 0) {
      return { sessions: localSessions, collisions: localCollisions };
    }
    const localList = Array.isArray(localSessions) ? localSessions : [];
    const localCollisionList = Array.isArray(localCollisions) ? localCollisions : [];
    const now = nowMs();

    let hasAnyRemote = false;
    for (const peer of peerStates.values()) {
      if (peer.rawSessions.length > 0 || peer.rawCollisions.length > 0) {
        hasAnyRemote = true;
        break;
      }
    }
    if (!hasAnyRemote) {
      return { sessions: localList, collisions: localCollisionList };
    }

    const usedIds = new Set();
    for (const s of localList) {
      const id = String(s?.sessionId || '');
      if (id) {
        usedIds.add(id);
        // Local ownership always wins over a stale remote route for the same un-namespaced id.
        if (routingMap.get(id)?.remoteSessionId === id) routingMap.delete(id);
      }
    }

    const remoteSessions = [];
    const remoteCollisions = [];

    for (const peer of peerStates.values()) {
      if (peer.rawSessions.length === 0) continue;
      const idMap = new Map();
      let anyRemapped = false;

      for (const s of peer.rawSessions) {
        const remoteId = s.sessionId;
        let effectiveId = remoteId;
        if (usedIds.has(effectiveId)) {
          anyRemapped = true;
          const base = `peer:${peer.config.id}:${remoteId}`;
          effectiveId = base;
          let suffix = 2;
          while (usedIds.has(effectiveId)) effectiveId = `${base}:${suffix++}`;
        }
        usedIds.add(effectiveId);
        idMap.set(remoteId, effectiveId);
        rememberRoute(effectiveId, peer.config.id, remoteId);
      }

      const staleFreshness = peer.isStale
        ? {
            state: 'stale',
            observedAt: peer.lastSuccessAt,
            ageMs: peer.lastSuccessAt !== null ? Math.max(0, now - peer.lastSuccessAt) : null,
          }
        : null;

      for (const s of peer.rawSessions) {
        const effectiveId = idMap.get(s.sessionId);
        if (!anyRemapped && !peer.isStale) {
          remoteSessions.push(s);
          continue;
        }
        const remapped = { ...s, sessionId: effectiveId };
        if (anyRemapped) {
          if (remapped.parentSessionId && idMap.has(remapped.parentSessionId)) {
            remapped.parentSessionId = idMap.get(remapped.parentSessionId);
          }
          if (remapped.rootSessionId && idMap.has(remapped.rootSessionId)) {
            remapped.rootSessionId = idMap.get(remapped.rootSessionId);
          }
          if (remapped.supersedes && idMap.has(remapped.supersedes)) {
            remapped.supersedes = idMap.get(remapped.supersedes);
          }
        }
        if (peer.isStale) {
          remapped.signalStale = true;
          remapped.freshness = staleFreshness;
        }
        remoteSessions.push(remapped);
      }

      for (const collision of peer.rawCollisions) {
        remoteCollisions.push(anyRemapped ? cloneCollision(collision, idMap) : collision);
      }
    }

    return {
      sessions: remoteSessions.length ? localList.concat(remoteSessions) : localList,
      collisions: remoteCollisions.length ? localCollisionList.concat(remoteCollisions) : localCollisionList,
    };
  }

  function mergeTeams(localTeams = []) {
    const localList = Array.isArray(localTeams) ? localTeams : [];
    if (peerStates.size === 0) return localList;
    const remoteTeams = [];
    for (const peer of peerStates.values()) {
      for (const team of peer.rawTeams) remoteTeams.push(team);
    }
    return remoteTeams.length ? localList.concat(remoteTeams) : localList;
  }

  function routeForSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    const route = routingMap.get(sessionId);
    if (!route) return null;
    const peer = peerStates.get(route.peerId);
    if (!peer) return null;
    return { peer, peerId: route.peerId, remoteSessionId: route.remoteSessionId };
  }

  async function fetchRemoteDetail(provider, sessionId, project = '') {
    const route = routeForSession(sessionId);
    if (!route) return null;
    const { peer, remoteSessionId } = route;
    const cacheKey = `${peer.config.id}::${provider}::${remoteSessionId}::${project}`;
    const now = nowMs();
    const cached = detailCache.get(cacheKey);
    if (cached && now - cached.at < cfg.detailCacheTtlMs) {
      return {
        ...cached.value,
        freshness: { state: 'fresh', observedAt: cached.at, ageMs: Math.max(0, now - cached.at) },
      };
    }

    const query = new URLSearchParams({
      provider: String(provider || 'claude'),
      sessionId: remoteSessionId,
      project: String(project || ''),
    });
    try {
      const { data } = await requestPeerJson(peer, { pathname: `/api/session-detail?${query.toString()}` });
      if (!data || typeof data !== 'object') throw Object.assign(new Error('Invalid detail payload'), { code: 'INVALID_JSON' });
      const fetchedAt = nowMs();
      const value = { ...data, sessionId, host: peer.hostStamp };
      setDetailCache(cacheKey, value, fetchedAt);
      return value;
    } catch {
      const fallbackNow = nowMs();
      if (cached && fallbackNow - cached.at < cfg.detailStaleMaxAgeMs) {
        return {
          ...cached.value,
          freshness: { state: 'stale', observedAt: cached.at, ageMs: Math.max(0, fallbackNow - cached.at) },
        };
      }
      return {
        ...normalizeDetail(null, { provider, sessionId, project }),
        host: peer.hostStamp,
        freshness: { state: 'unavailable', observedAt: null, ageMs: null },
      };
    }
  }

  async function fetchRemoteDetailsBatch(items = []) {
    const results = {};
    const byPeer = new Map();
    const now = nowMs();

    for (const item of items) {
      const provider = String(item?.provider || 'claude').toLowerCase();
      const sessionId = String(item?.sessionId || '');
      const project = String(item?.project || '');
      const callerKey = item?.key || `${provider}::${sessionId}::${project}`;
      const route = routeForSession(sessionId);
      if (!route) continue;

      const cacheKey = `${route.peerId}::${provider}::${route.remoteSessionId}::${project}`;
      const cached = detailCache.get(cacheKey);
      if (cached && now - cached.at < cfg.detailCacheTtlMs) {
        results[callerKey] = {
          ...cached.value,
          freshness: { state: 'fresh', observedAt: cached.at, ageMs: Math.max(0, now - cached.at) },
        };
        continue;
      }
      if (!byPeer.has(route.peerId)) byPeer.set(route.peerId, { peer: route.peer, entries: [] });
      byPeer.get(route.peerId).entries.push({
        callerKey,
        cacheKey,
        provider,
        sessionId,
        remoteSessionId: route.remoteSessionId,
        project,
        cached,
      });
    }

    await Promise.allSettled([...byPeer.values()].map(async ({ peer, entries }) => {
      const wireItems = entries.map((entry, idx) => ({
        key: String(idx),
        provider: entry.provider,
        sessionId: entry.remoteSessionId,
        project: entry.project,
      }));
      try {
        const { data } = await requestPeerJson(peer, {
          method: 'POST',
          pathname: '/api/session-details',
          body: { items: wireItems },
        });
        const fetchedAt = nowMs();
        const detailsMap = data?.details && typeof data.details === 'object' ? data.details : {};
        entries.forEach((entry, idx) => {
          const detail = detailsMap[String(idx)];
          if (detail && typeof detail === 'object') {
            const value = { ...detail, sessionId: entry.sessionId, host: peer.hostStamp };
            setDetailCache(entry.cacheKey, value, fetchedAt);
            results[entry.callerKey] = value;
          } else {
            results[entry.callerKey] = {
              ...normalizeDetail(null, { provider: entry.provider, sessionId: entry.sessionId, project: entry.project }),
              host: peer.hostStamp,
              freshness: { state: 'unavailable', observedAt: null, ageMs: null },
            };
          }
        });
      } catch {
        const fallbackNow = nowMs();
        for (const entry of entries) {
          if (entry.cached && fallbackNow - entry.cached.at < cfg.detailStaleMaxAgeMs) {
            results[entry.callerKey] = {
              ...entry.cached.value,
              freshness: { state: 'stale', observedAt: entry.cached.at, ageMs: Math.max(0, fallbackNow - entry.cached.at) },
            };
          } else {
            results[entry.callerKey] = {
              ...normalizeDetail(null, { provider: entry.provider, sessionId: entry.sessionId, project: entry.project }),
              host: peer.hostStamp,
              freshness: { state: 'unavailable', observedAt: null, ageMs: null },
            };
          }
        }
      }
    }));

    return results;
  }

  function getDiagnostics() {
    return [...peerStates.values()].map((peer) => ({
      id: peer.config.id,
      label: peer.config.label,
      state: peer.state,
      transport: peer.transport,
      sessions: peer.rawSessions.length,
      lastSuccessAt: peer.lastSuccessAt,
      rttMs: peer.rttMs,
      errorCode: peer.errorCode,
    }));
  }

  function hasPeers() {
    return peerStates.size > 0;
  }

  function getConfiguredPeers() {
    return configs.map(({ id, label, url, remotePort }) => ({ id, label, url, remotePort }));
  }

  return {
    start,
    stop,
    setActive,
    hasPeers,
    getConfiguredPeers,
    mergeWithLocal,
    mergeTeams,
    routeForSession,
    fetchRemoteDetail,
    fetchRemoteDetailsBatch,
    getDiagnostics,
    _test: {
      pollNow: (peerId) => {
        const peer = peerStates.get(peerId);
        return peer ? pollPeerHttp(peer, { includeTeams: true }) : Promise.resolve(false);
      },
      evaluateStaleness: (peerId) => {
        const peer = peerStates.get(peerId);
        if (peer) evaluateStaleness(peer);
      },
      peerStates,
    },
  };
}

module.exports = {
  createPeerSync,
  loadPeerConfig,
  normalizePeerEntry,
  PEER_SYNC_DEFAULTS,
};
