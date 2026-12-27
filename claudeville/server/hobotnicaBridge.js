const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { hookOverlay } = require('../adapters/hooks');
const { hobotnicaPush } = require('../adapters/hobotnicaPush');
const { readJsonBody, sendError, sendJson } = require('./httpStatic');
const { getPortraitAck } = require('./portraitRoutes');

function createHobotnicaBridge({
  bootId, loopbackHost, getClientCount, sendFocus, wsSend, markProviderDataDirty, isShuttingDown, sanitizeErrorCode,
}) {
  let hookOverlayExpiryTimer = null;
  let hobotnicaPushExpiryTimer = null;
  let hookOverlayExpiresAt = null;
  let hobotnicaPushExpiresAt = null;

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

    return readJsonBody(req, res, body => {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendError(res, 400, 'invalid hook event');
      }
      try {
        const previous = hookOverlay.overlayFor(
          String(body.sessionId || '').trim(), Date.now(), String(body.provider || '').trim().toLowerCase(),
        );
        const overlay = hookOverlay.ingest(body);
        markProviderDataDirty({
          provider: overlay.provider,
          kind: 'overlay',
          reason: 'hook-ingest',
          sessionId: overlay.sessionId,
          urgent: overlay.waitReason === 'approval' || previous?.waitReason === 'approval',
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

    return readJsonBody(req, res, body => {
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
            urgent: result.urgent === true,
          }, null, { coalesce: false });
        }
        scheduleHobotnicaPushExpiry();
        const portraitAck = getPortraitAck();
        return sendJson(res, 200, {
          ok: true,
          claudevilleBootId: bootId,
          wsClients: getClientCount(),
          portraitApi: portraitAck.portraitApi,
          assetVersion: portraitAck.assetVersion,
        });
      } catch (ingestError) {
        const code = sanitizeErrorCode(ingestError?.code);
        const message = code?.startsWith('INVALID_') && code === ingestError.code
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

    return readJsonBody(req, res, body => {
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
      sendFocus(payload);

      return sendJson(res, 200, {
        ok: true,
        focused: getClientCount() > 0,
        sessionId: resolvedId,
        clients: getClientCount(),
      });
    });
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
      hostname: loopbackHost,
      port,
      method: 'POST',
      path: '/api/cockpit/focus',
      headers: {
        Host: `${loopbackHost}:${port}`,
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

  function scheduleHookOverlayExpiry() {
    const now = Date.now();
    const { nextMergeAt, nextExpiryAt } = hookOverlay.maintain(now);
    const expiresAt = nextMergeAt === null ? nextExpiryAt : Math.min(nextMergeAt, nextExpiryAt);
    if (hookOverlayExpiryTimer && expiresAt === hookOverlayExpiresAt) return;
    if (hookOverlayExpiryTimer) clearTimeout(hookOverlayExpiryTimer);
    hookOverlayExpiresAt = expiresAt;
    if (expiresAt === null) {
      hookOverlayExpiryTimer = null;
      return;
    }
    hookOverlayExpiryTimer = setTimeout(() => {
      hookOverlayExpiryTimer = null;
      if (isShuttingDown()) return;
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
    const now = Date.now();
    hobotnicaPush.prune(now);
    const expiresAt = hobotnicaPush.nextExpiryAt(now);
    if (hobotnicaPushExpiryTimer && expiresAt === hobotnicaPushExpiresAt) return;
    if (hobotnicaPushExpiryTimer) clearTimeout(hobotnicaPushExpiryTimer);
    hobotnicaPushExpiresAt = expiresAt;
    if (expiresAt === null) {
      hobotnicaPushExpiryTimer = null;
      return;
    }
    hobotnicaPushExpiryTimer = setTimeout(() => {
      hobotnicaPushExpiryTimer = null;
      if (isShuttingDown()) return;
      markProviderDataDirty(
        { kind: 'overlay', reason: 'hobotnica-push-expiry' },
        null,
        { coalesce: false },
      );
      scheduleHobotnicaPushExpiry();
    }, Math.max(1, expiresAt - now + 5));
    hobotnicaPushExpiryTimer.unref?.();
  }

  function stopBridgeTimers() {
    if (hookOverlayExpiryTimer) clearTimeout(hookOverlayExpiryTimer);
    if (hobotnicaPushExpiryTimer) clearTimeout(hobotnicaPushExpiryTimer);
    hookOverlayExpiryTimer = null;
    hobotnicaPushExpiryTimer = null;
  }

  return { handlePostIngestHook, handlePostIngestHobotnica, handlePostFocus, handleWsFocusExternal, stopBridgeTimers };
}

module.exports = { createHobotnicaBridge };
