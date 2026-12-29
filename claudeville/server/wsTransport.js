const crypto = require('crypto');
const { normalizedHeader } = require('./httpStatic');

const WEBSOCKET_PATH = '/ws';
// Above this much unsent data a socket only coalesces until it drains.
const WS_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
// A socket is dropped for backpressure only past this hard ceiling, or when one
// write has not drained within the stall timeout (checked by the heartbeat).
const WS_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const WS_DRAIN_STALL_MS = 30_000;
const WS_CLOSE_GRACE_MS = 1_000;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;
const WS_STALE_AFTER_MS = 90_000;
const WS_MAX_PAYLOAD_BYTES = 256 * 1024;
const WS_MAX_BUFFER_BYTES = WS_MAX_PAYLOAD_BYTES + 32;
// SV-3 — within this window of the last resync that published a new baseline,
// the canonical snapshot answers further resyncs at its current sequence. The client's
// watchdog re-sends an unanswered resync after 10 s, past this window.
const RESYNC_FRESH_WINDOW_MS = 5_000;

function createWsTransport({
  validateLocalRequest, onFirstWebSocketClient, onLastWebSocketClient, sendUpgradeSnapshot, sendInitialData,
  handleWsFocusExternal, buildRecoveryFrame, onRecoveryPublished, recordSkippedWrite,
}) {
  const wsClients = new Set();
  let heartbeatTimer = null;
  let lastHeartbeatAt = 0;
  // SV-3 — when a resync last published a new baseline (see RESYNC_FRESH_WINDOW_MS).
  let lastResyncFreshAt = 0;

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
    // The peer can reset while even a rejected upgrade is being written.
    socket.on('error', () => {
      closeWebSocket(socket, null, { sendFrame: false });
      socket.destroy();
    });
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

    socket._cvLastSeen = Date.now();
    socket._cvDraining = false;
    socket._cvDrainingSince = 0;
    socket._cvNeedsFullUpdate = false;
    socket._cvPendingControls = null;
    socket._cvDeltaVersion = null;
    socket._cvFrameBuffer = Buffer.alloc(0);
    socket.on('close', () => {
      closeWebSocket(socket, null, { sendFrame: false });
    });

    function receive(buffer) {
      try {
        processWebSocketData(socket, buffer);
      } catch {
        closeWebSocket(socket, 1002);
      }
    }

    socket.write(responseStr, (err) => {
      if (socket._cvClosed || socket.destroyed || !socket.writable) return;
      if (err) {
        socket.destroy();
        return;
      }
      const wasEmpty = wsClients.size === 0;
      wsClients.add(socket);
      sendUpgradeSnapshot(socket, wasEmpty);
      if (wasEmpty && wsClients.has(socket)) onFirstWebSocketClient();
    });

    // The upgrade head precedes any data events, including a split hello.
    if (head.length > 0) receive(head);
    socket.on('data', receive);
  }

  function processWebSocketData(socket, buffer) {
    if (socket._cvClosed || !Buffer.isBuffer(buffer) || buffer.length === 0) return;
    socket._cvFrameBuffer = socket._cvFrameBuffer && socket._cvFrameBuffer.length > 0
      ? Buffer.concat([socket._cvFrameBuffer, buffer])
      : buffer;

    if (socket._cvFrameBuffer.length > WS_MAX_BUFFER_BYTES) {
      closeWebSocket(socket, 1009);
      return;
    }

    while (!socket.destroyed && socket._cvFrameBuffer.length > 0) {
      const consumed = handleWebSocketFrame(socket, socket._cvFrameBuffer);
      if (socket._cvClosed || consumed === 0) break;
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
    if (!socket || socket._cvClosed) return;
    socket._cvClosed = true;
    socket._cvFrameBuffer = null;
    const removed = wsClients.delete(socket);
    socket._cvPendingControls = null;
    socket._cvNeedsFullUpdate = false;
    socket._cvDraining = false;
    if (removed && wsClients.size === 0) onLastWebSocketClient();
    if (socket.destroyed) return;
    if (!sendFrame || !socket.writable) {
      socket.destroy();
      return;
    }
    // A half-closed peer can keep writing after our close frame.
    const grace = setTimeout(() => socket.destroy(), WS_CLOSE_GRACE_MS);
    grace.unref?.();
    socket.once('close', () => clearTimeout(grace));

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
        // The upgrade init answers all requests received before registration.
        // Advancing the shared sequence here would skip an unregistered peer.
        if (!wsClients.has(socket)) return;
        // A delta client lost its patch baseline (missed frame or seq mismatch)
        // and needs a full snapshot to resume patching. SV-3: a resync burst
        // must not advance the sequence and re-frame every peer per request, so
        // within the fresh window the canonical snapshot answers instead — still
        // a full init, so the client rebuilds its baseline and its watchdog
        // clears; a watchdog retry (10 s) lands past the window and republishes.
        const fresh = Date.now() - lastResyncFreshAt >= RESYNC_FRESH_WINDOW_MS;
        const published = sendInitialData(socket, fresh ? { forceFresh: true } : {});
        if (fresh && published) lastResyncFreshAt = Date.now();
      } else if (data.type === 'focus-external') {
        handleWsFocusExternal(socket, data);
      }
    } catch { /* ignore */ }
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
      return writeWebSocketFrame(socket, createWebSocketFrame(JSON.stringify(data)), control);
    } catch {
      closeWebSocket(socket, null, { sendFrame: false });
      return false;
    }
  }

  function wsBroadcast(fullMessage, serializedDelta = null, except = null) {
    // Frames are built lazily: a fleet of delta-capable clients never pays for
    // serializing the full payload, and vice versa.
    let fullFrame = null;
    let deltaFrame = null;
    let published = false;
    for (const socket of wsClients) {
      if (socket === except) continue;
      if (socket._cvDraining) {
        writeWebSocketFrame(socket, null, 'update');
        continue;
      }
      if (serializedDelta && socket._cvDeltaVersion === 2) {
        if (!deltaFrame) deltaFrame = createWebSocketFrame(serializedDelta);
        if (writeWebSocketFrame(socket, deltaFrame, 'update')) published = true;
      } else {
        if (!fullFrame) fullFrame = createWebSocketFrame(JSON.stringify(fullMessage));
        if (writeWebSocketFrame(socket, fullFrame, 'update')) published = true;
      }
    }
    return published;
  }

  function writeWebSocketFrame(socket, frame, kind = null) {
    if (!socket || socket._cvClosed || socket.destroyed || !socket.writable) {
      closeWebSocket(socket, null, { sendFrame: false });
      return false;
    }
    const bufferedBytes = socket.writableLength || 0;
    if (bufferedBytes > WS_MAX_BUFFERED_BYTES) {
      recordSkippedWrite();
      dropStalledSocket(socket);
      return false;
    }
    // One accepted snapshot can exceed any soft threshold by itself. Closing on
    // it would make the client reconnect, receive the same snapshot and be
    // closed again, so a draining socket coalesces and recovers on drain.
    if (!socket._cvDraining && bufferedBytes > WS_BACKPRESSURE_BYTES) beginDraining(socket);
    if (socket._cvDraining) {
      recordSkippedWrite();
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
      // A false write result still accepts this frame. Only later writes wait.
      if (!socket.write(frame)) beginDraining(socket);
      return true;
    } catch {
      closeWebSocket(socket, null, { sendFrame: false });
      return false;
    }
  }

  function beginDraining(socket) {
    socket._cvDraining = true;
    socket._cvDrainingSince = Date.now();
    socket.once('drain', () => flushWebSocket(socket));
  }

  // The peer is not reading, so a close frame would only queue behind the
  // stuck data and keep all of it in memory. Release the socket outright.
  function dropStalledSocket(socket) {
    closeWebSocket(socket, null, { sendFrame: false });
    socket.destroy();
  }

  function flushWebSocket(socket) {
    socket._cvDraining = false;
    // Recovery already includes the latest complete baseline and scan status.
    if (socket._cvNeedsFullUpdate) socket._cvPendingControls?.delete('init');
    for (const [kind, frame] of socket._cvPendingControls || []) {
      socket._cvPendingControls.delete(kind);
      if (!writeWebSocketFrame(socket, frame, kind)) return;
      if (kind === 'init') onRecoveryPublished();
      if (socket._cvDraining) return;
    }
    if (socket._cvNeedsFullUpdate) {
      socket._cvNeedsFullUpdate = false;
      if (wsSend(socket, buildRecoveryFrame())) onRecoveryPublished();
    }
  }

  // EN-9 — a tick this late means the server process itself was paused (laptop
  // sleep, SIGSTOP), not that every client went silent: on wake the timer runs
  // before the sockets' queued frames are read. Such a tick refreshes every
  // socket's last-seen and drain-start times and only pings, so a wake never
  // closes every tab.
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
        if (socket._cvDraining) socket._cvDrainingSince = now;
      } else if (socket._cvDraining && now - socket._cvDrainingSince >= WS_DRAIN_STALL_MS) {
        dropStalledSocket(socket);
        continue;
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

  function sendFocus(payload) {
    for (const socket of Array.from(wsClients)) {
      wsSend(socket, payload);
    }
  }

  function stopWebSocketHeartbeat() {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  function closeWebSocketClients() {
    for (const socket of Array.from(wsClients)) {
      closeWebSocket(socket, null);
      try { socket.destroy(); } catch { /* ignore */ }
    }
  }

  return {
    closeWebSocketClients, handleTextMessage, handleWebSocketUpgrade, heartbeatTick,
    sendFocus, startWebSocketHeartbeat, stopWebSocketHeartbeat, wsBroadcast, wsClients, wsSend,
  };
}

module.exports = {
  createWsTransport, RESYNC_FRESH_WINDOW_MS, WS_BACKPRESSURE_BYTES, WS_DRAIN_STALL_MS, WS_MAX_BUFFERED_BYTES,
};
