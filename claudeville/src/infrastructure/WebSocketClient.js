import { createUsagePublisher, eventBus } from '../domain/events/DomainEvent.js';
import { WS_RECONNECT_INTERVAL } from '../config/constants.js';
import { LinkState } from '../application/VillageState.js';

function unescapeJsonPointerToken(token) {
    return token.replace(/~1/g, '/').replace(/~0/g, '~');
}

function cloneContainer(value) {
    return Array.isArray(value) ? value.slice() : { ...value };
}

function resolveArrayIndex(array, token, allowAppend) {
    if (token === '-' && allowAppend) return array.length;
    if (!/^\d+$/.test(token)) throw new Error(`Invalid array index: ${token}`);
    const index = Number(token);
    if (index > (allowAppend ? array.length : array.length - 1)) {
        throw new Error(`Array index out of bounds: ${token}`);
    }
    return index;
}

// Copy each changed ancestor once per message. Untouched branches remain shared
// with the baseline, and no operation can mutate an earlier emitted snapshot.
function applyJsonPatch(state, patch) {
    if (!Array.isArray(patch)) throw new Error('Patch must be an array');
    const copied = new WeakSet();
    const mutable = (value) => {
        if (!value || typeof value !== 'object') throw new Error('Missing patch target');
        if (copied.has(value)) return value;
        const clone = cloneContainer(value);
        copied.add(clone);
        return clone;
    };
    let root = state;
    const sessionIds = new Set();
    let shared = false;
    let order = false;
    let usageChanged = false;
    for (const op of patch) {
        if (
            !op || typeof op.path !== 'string'
            || (op.path !== '' && op.path[0] !== '/')
            || !['add', 'replace', 'remove'].includes(op.op)
        ) throw new Error('Invalid patch op');
        if (op.path === '') {
            shared = true;
            root = op.op === 'remove' ? null : op.value;
            continue;
        }
        const tokens = op.path.split('/').slice(1).map(unescapeJsonPointerToken);
        if (tokens[0] === 'sessionsById' && tokens.length > 1) {
            sessionIds.add(tokens[1]);
        } else if (tokens[0] === 'sessionOrder' && tokens.length > 1) {
            order = true;
        } else if (tokens[0] === 'usage') {
            usageChanged = true;
        } else {
            shared = true;
        }
        root = mutable(root);
        let parent = root;
        for (let index = 0; index < tokens.length - 1; index++) {
            const token = tokens[index];
            const key = Array.isArray(parent)
                ? resolveArrayIndex(parent, token, false)
                : token;
            if (!Object.prototype.hasOwnProperty.call(parent, key)) {
                throw new Error(`Missing patch target: ${op.path}`);
            }
            const child = mutable(parent[key]);
            Object.defineProperty(parent, key, {
                value: child, enumerable: true, writable: true, configurable: true,
            });
            parent = child;
        }
        const token = tokens[tokens.length - 1];
        if (Array.isArray(parent)) {
            if (op.op === 'add') parent.splice(resolveArrayIndex(parent, token, true), 0, op.value);
            else if (op.op === 'replace') parent[resolveArrayIndex(parent, token, false)] = op.value;
            else parent.splice(resolveArrayIndex(parent, token, false), 1);
        } else {
            if (op.op !== 'add' && !Object.prototype.hasOwnProperty.call(parent, token)) {
                throw new Error(`Missing patch target: ${op.path}`);
            }
            if (op.op === 'remove') delete parent[token];
            else Object.defineProperty(parent, token, {
                value: op.value, enumerable: true, writable: true, configurable: true,
            });
        }
    }
    return { state: root, changes: { sessionIds: [...sessionIds], shared, order }, usageChanged };
}

// VB-8 — a resync whose reply never comes (a lost frame, a wedged server)
// would otherwise freeze the world: every later delta fails its baseline
// check. The request is re-sent once after this long; a second miss closes
// the socket so the reconnect path rebuilds state.
const RESYNC_REPLY_TIMEOUT_MS = 10_000;
const RESYNC_MAX_MISSES = 2;
// EN-2 — link liveness. A quiet, healthy village gets no broadcasts (the
// server skips unchanged payloads), so silence alone proves nothing: the client
// asks. It sends `ping` every 20 s. No message of any kind within 10 s of one
// marks the link `stale`; a second unanswered ping drops the socket for a
// reconnect.
const LINK_PING_INTERVAL_MS = 20_000;
const LINK_PONG_TIMEOUT_MS = 10_000;
const LINK_MAX_MISSED_PINGS = 2;
const RECONNECT_STABILITY_MS = 5_000;

function sessionsFromKeyedState(state) {
    if (
        !Array.isArray(state?.sessionOrder)
        || !state.sessionsById || typeof state.sessionsById !== 'object'
        || Array.isArray(state.sessionsById)
    ) throw new Error('Invalid keyed snapshot');
    return state.sessionOrder.map((id) => {
        if (
            typeof id !== 'string' || !id
            || !Object.prototype.hasOwnProperty.call(state.sessionsById, id)
            || String(state.sessionsById[id]?.sessionId ?? '') !== id
        ) throw new Error('Missing session in keyed snapshot');
        return state.sessionsById[id];
    });
}

export class WebSocketClient {
    constructor(options = {}) {
        const { performanceMetrics = null, publishUsage = createUsagePublisher() } = options || {};
        this.ws = null;
        this.connected = false;
        this.reconnectTimer = null;
        this.reconnectAttempts = 0;
        this._receivedInit = false;
        this._stabilityTimer = null;
        this._retryWhenVisible = () => {
            if (!this.reconnectTimer || document.visibilityState !== 'visible') return;
            this._clearReconnect();
            this.reconnectAttempts = 0;
            this._publishState({ attempts: 0, nextRetryAt: null });
            this.connect();
        };
        this.performanceMetrics = performanceMetrics;
        this._publishUsage = publishUsage;
        this.state = Object.freeze({
            state: LinkState.SYNCING,
            attempts: 0,
            nextRetryAt: null,
            lastMessageAt: null,
            lastSnapshotAt: null,
            lastErrorCode: null,
            stale: false,
        });
        this._pingTimer = null;
        this._pongTimer = null;
        this._missedPings = 0;
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        this.url = `${protocol}//${window.location.host}/ws`;
        // Delta v2 baseline is keyed by stable session identity, separate from
        // the activity-ordered sessions array emitted to application consumers.
        this._state = null;
        this._seq = null;
        this._resyncRequested = false;
        this._resyncTimer = null;
        this._resyncMisses = 0;
        this._deltasDisabled = false;
        // EN-4 — the first server identity this page saw, and the last
        // different one announced.
        this._serverIdentity = null;
        this._announcedServer = null;
    }

    get isConnected() {
        return this.connected;
    }

    connect() {
        if (this.ws && (
            this.ws.readyState === WebSocket.CONNECTING
            || this.ws.readyState === WebSocket.OPEN
        )) return;

        try {
            const socket = new WebSocket(this.url);
            this.ws = socket;

            socket.onopen = () => {
                if (this.ws !== socket) return;
                this.connected = true;
                this._resyncRequested = false;
                this._deltasDisabled = false;
                console.log('[WS] Connected');
                // Announce v2 support; incompatible servers are switched to full updates.
                this.send({ type: 'hello', deltas: true, deltaVersion: 2 });
                eventBus.emit('ws:connected');
                this._clearReconnect();
                this._publishState({
                    state: this.reconnectAttempts > 0 ? LinkState.RECONNECTING : LinkState.SYNCING,
                    nextRetryAt: null,
                    stale: false,
                });
                this._startLiveness(socket);
            };

            socket.onmessage = (event) => {
                if (this.ws !== socket) return;
                const receivedAt = Date.now();
                const metrics = this.performanceMetrics;
                const messagePerf = metrics && metrics.enabled !== false
                    ? metrics.beginMessage?.() || null
                    : null;
                try {
                    const data = JSON.parse(event.data);
                    this._handleMessage(data, messagePerf, receivedAt);
                } catch (err) {
                    if (messagePerf) metrics.cancelMessage?.(messagePerf);
                    console.error('[WS] Failed to parse message:', err.message);
                    this._publishMessage(receivedAt, { lastErrorCode: 'message-invalid' });
                }
            };

            socket.onclose = () => {
                if (this.ws !== socket) return;
                this.ws = null;
                this.connected = false;
                this._stopLiveness();
                this._clearProtocolState();
                console.log('[WS] Disconnected');
                eventBus.emit('ws:disconnected');
                this._scheduleReconnect('socket-closed');
            };

            socket.onerror = () => {
                if (this.ws !== socket) return;
                console.error('[WS] Error occurred');
                this.connected = false;
                this._publishState({
                    lastErrorCode: this.state.lastSnapshotAt === null
                        ? 'initial-sync-failed'
                        : 'socket-error',
                });
            };
        } catch (err) {
            console.error('[WS] Connection failed:', err.message);
            this._scheduleReconnect('initial-sync-failed');
        }
    }

    disconnect() {
        this._clearReconnect();
        this._stopLiveness();
        const socket = this.ws;
        if (socket) {
            socket.onopen = null;
            socket.onmessage = null;
            socket.onerror = null;
            socket.onclose = null;
            this.ws = null;
            if (
                socket.readyState === WebSocket.CONNECTING
                || socket.readyState === WebSocket.OPEN
            ) {
                socket.close();
            }
        }
        this.connected = false;
        this._clearProtocolState();
    }

    send(data) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(data));
        }
    }

    _handleMessage(data, messagePerf = null, receivedAt = Date.now()) {
        if (!data || ((data.type === 'init' || data.type === 'update') && !Array.isArray(data?.sessions))) {
            if (messagePerf) this.performanceMetrics.cancelMessage?.(messagePerf);
            return;
        }
        switch (data.type) {
            case 'init':
                if (messagePerf) this.performanceMetrics.cancelMessage?.(messagePerf);
                this._noteServerIdentity(data.server);
                this._rememberSnapshot(data);
                this._receivedInit = Boolean(this._state && Array.isArray(data.sessions));
                if (this._receivedInit) this._watchStability();
                this._publishSnapshot(receivedAt);
                eventBus.emit('ws:init', data);
                this._publishUsage(data.usage);
                break;
            case 'update':
                if (messagePerf) this.performanceMetrics.cancelMessage?.(messagePerf);
                this._noteServerIdentity(data.server);
                this._rememberSnapshot(data);
                if (this._state && Array.isArray(data.sessions)) this._confirmUpdate();
                this._publishSnapshot(receivedAt);
                eventBus.emit('ws:update', data);
                this._publishUsage(data.usage);
                break;
            case 'update-delta':
                this._handleDelta(data, messagePerf, receivedAt);
                break;
            case 'pong':
                this._publishMessage(receivedAt);
                if (messagePerf) this.performanceMetrics.cancelMessage?.(messagePerf);
                break;
            case 'focus':
                this._publishMessage(receivedAt);
                if (messagePerf) this.performanceMetrics.cancelMessage?.(messagePerf);
                eventBus.emit('ws:focus', data);
                break;
            case 'snapshot-error':
                if (messagePerf) this.performanceMetrics.cancelMessage?.(messagePerf);
                // VB-8 — the server could not build a snapshot for this socket:
                // reconnect with backoff instead of waiting on one.
                this._abandonSocket(this.ws, 'snapshot-unavailable', receivedAt);
                break;
            default:
                this._publishMessage(receivedAt);
                if (messagePerf) this.performanceMetrics.cancelMessage?.(messagePerf);
                eventBus.emit('ws:message', data);
        }
    }

    _rememberSnapshot(data) {
        if (!Array.isArray(data?.sessions)) return;
        const sessionsById = Object.create(null);
        const sessionOrder = [];
        let valid = true;
        for (const session of data.sessions) {
            const id = String(session?.sessionId ?? '');
            if (!id || Object.prototype.hasOwnProperty.call(sessionsById, id)) {
                valid = false;
                break;
            }
            sessionsById[id] = session;
            sessionOrder.push(id);
        }
        this._state = {
            sessionsById,
            sessionOrder,
            gitEventFields: Array.isArray(data.gitEventFields) ? data.gitEventFields : [],
            gitEventStringTables: Array.isArray(data.gitEventStringTables)
                ? data.gitEventStringTables
                : [],
            gitEventsById: data.gitEventsById && typeof data.gitEventsById === 'object'
                ? data.gitEventsById
                : {},
            collisions: Array.isArray(data.collisions) ? data.collisions : [],
            teams: Array.isArray(data.teams) ? data.teams : [],
            usage: data.usage,
        };
        if (!valid) this._state = null;
        this._seq = Number.isFinite(data.seq) ? data.seq : null;
        this._resyncRequested = false;
        this._clearResyncWatchdog();
    }

    _clearProtocolState() {
        this._receivedInit = false;
        this._clearStability();
        this._state = null;
        this._seq = null;
        this._resyncRequested = false;
        this._clearResyncWatchdog();
        this._deltasDisabled = false;
    }

    // Init makes the roster live, but even a flapping server can send it.
    // Keep the retry exponent until a follow-up update or a quiet, stable link.
    _watchStability() {
        if (!this.reconnectAttempts || this._stabilityTimer !== null) return;
        const socket = this.ws;
        this._stabilityTimer = setTimeout(() => {
            this._stabilityTimer = null;
            if (this.ws === socket && this.connected && socket?.readyState === WebSocket.OPEN
                && !this.state.lastErrorCode) {
                this._confirmUpdate();
            }
        }, RECONNECT_STABILITY_MS);
        this._stabilityTimer?.unref?.();
    }

    _confirmUpdate() {
        if (!this._receivedInit || this._resyncRequested || !this._state) return;
        this._clearStability();
        this.reconnectAttempts = 0;
    }

    _clearStability() {
        if (this._stabilityTimer !== null) clearTimeout(this._stabilityTimer);
        this._stabilityTimer = null;
    }

    // EN-4 — a full frame from a server other than the first one this page saw
    // (a restart or an upgrade) is announced once per new identity. TopBar
    // offers the reload; `versionChanged` is false for a same-version restart.
    _noteServerIdentity(server) {
        const version = typeof server?.version === 'string' ? server.version : null;
        const bootId = typeof server?.bootId === 'string' ? server.bootId : null;
        if (!version && !bootId) return;
        const seen = this._serverIdentity;
        if (!seen) {
            this._serverIdentity = Object.freeze({ version, bootId });
            return;
        }
        const same = (identity) => identity?.version === version && identity?.bootId === bootId;
        if (same(seen) || same(this._announcedServer)) return;
        this._announcedServer = Object.freeze({ version, bootId });
        eventBus.emit('ws:server-changed', {
            from: seen,
            to: this._announcedServer,
            versionChanged: version !== seen.version,
        });
    }

    // Drop a socket that has stopped answering and take the ordinary reconnect
    // path now. A browser close of a dead TCP link can wait a long time for its
    // closing handshake, so this does not wait for `onclose`.
    _abandonSocket(socket, errorCode, receivedAt) {
        if (!socket || this.ws !== socket) return;
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        this.ws = null;
        this.connected = false;
        this._stopLiveness();
        this._clearProtocolState();
        try { socket.close(); } catch { /* already closing */ }
        console.warn(`[WS] Dropped an unresponsive socket (${errorCode})`);
        eventBus.emit('ws:disconnected');
        this._scheduleReconnect(errorCode, receivedAt);
    }

    getDebugSnapshot() {
        const sessionOrder = this._state?.sessionOrder || [];
        const teams = this._state?.teams || [];
        let retainedBytes = 0;
        if (this._state) {
            try { retainedBytes = JSON.stringify(this._state).length * 2; } catch { /* diagnostic only */ }
        }
        return {
            connected: this.connected,
            retainedSessions: sessionOrder.length,
            retainedTeams: teams.length,
            retainedBytes,
            sequence: this._seq,
        };
    }

    _handleDelta(data, messagePerf, receivedAt) {
        const metrics = this.performanceMetrics;
        const deltaPerf = metrics && metrics.enabled !== false
            ? metrics.beginDelta?.(messagePerf) || null
            : null;
        if (data.deltaVersion !== 2) {
            this._publishMessage(receivedAt);
            if (deltaPerf) metrics.discardDelta?.(deltaPerf, 'unsupported-version');
            // A v1 server accepts the v2 hello as delta-capable. Resyncing would
            // force another scan without fixing the incompatible wire format.
            if (!this._deltasDisabled) {
                this._deltasDisabled = true;
                this.send({ type: 'hello', deltas: false });
            }
            return;
        }
        if (
            !this._state || this._seq === null
            || data.baseSeq !== this._seq || !Number.isFinite(data.seq)
        ) {
            if (deltaPerf) metrics.discardDelta?.(deltaPerf, 'resync');
            this._publishMessage(receivedAt, { lastErrorCode: 'delta-baseline-mismatch' });
            this._requestResync();
            return;
        }
        let next;
        let sessions;
        let changes;
        let usageChanged;
        if (deltaPerf) metrics.markPatchStart?.(deltaPerf);
        try {
            const applied = applyJsonPatch(this._state, data.patch);
            next = applied.state;
            changes = applied.changes;
            usageChanged = applied.usageChanged;
            sessions = sessionsFromKeyedState(next);
        } catch (err) {
            if (deltaPerf) metrics.discardDelta?.(deltaPerf, 'resync');
            console.warn('[WS] Failed to apply delta, requesting resync:', err.message);
            this._publishMessage(receivedAt, { lastErrorCode: 'patch-failed' });
            this._requestResync();
            return;
        }
        if (deltaPerf) metrics.markPatchApplied?.(deltaPerf, data.patch.length);
        this._state = next;
        this._seq = data.seq;
        this._confirmUpdate();
        this._publishSnapshot(receivedAt);
        const payload = {
            type: 'update',
            sessions,
            changes,
            seq: data.seq,
            // Older v2 servers only announce scan changes in full frames.
            ...(typeof data.scanning === 'boolean' && {
                scanning: data.scanning,
                staleAt: data.staleAt ?? null,
            }),
            gitEventFields: next.gitEventFields,
            gitEventStringTables: next.gitEventStringTables,
            gitEventsById: next.gitEventsById,
            collisions: next.collisions,
            teams: next.teams,
            usage: next.usage,
            timestamp: data.timestamp,
        };
        if (deltaPerf) metrics.markFanoutStart?.(deltaPerf);
        eventBus.emit('ws:update', payload);
        if (usageChanged || changes.shared) this._publishUsage(next.usage);
        if (deltaPerf) {
            metrics.markFanoutEnd?.(deltaPerf);
            metrics.finishDelta?.(deltaPerf);
        }
    }

    _requestResync() {
        // One outstanding resync at a time; the flag clears when the next
        // full snapshot (init/update) arrives or the socket reopens.
        if (this._resyncRequested) return;
        this._resyncRequested = true;
        this._resyncMisses = 0;
        this._sendResync();
    }

    _sendResync() {
        this.send({ type: 'resync' });
        this._clearResyncWatchdog();
        const socket = this.ws;
        this._resyncTimer = setTimeout(() => {
            this._resyncTimer = null;
            if (!this._resyncRequested || this.ws !== socket) return;
            this._resyncMisses++;
            if (this._resyncMisses >= RESYNC_MAX_MISSES) {
                this._abandonSocket(socket, 'resync-timeout');
                return;
            }
            this._sendResync();
        }, RESYNC_REPLY_TIMEOUT_MS);
        this._resyncTimer?.unref?.();
    }

    _clearResyncWatchdog() {
        if (!this._resyncTimer) return;
        clearTimeout(this._resyncTimer);
        this._resyncTimer = null;
    }

    _startLiveness(socket) {
        this._stopLiveness();
        this._lastPingAt = Date.now();
        this._pingTimer = setInterval(() => this._sendLivenessPing(socket), LINK_PING_INTERVAL_MS);
        this._pingTimer?.unref?.();
    }

    _sendLivenessPing(socket) {
        if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
        const sentAt = Date.now();
        const elapsed = sentAt - this._lastPingAt;
        if (elapsed < 0 || elapsed > 2 * LINK_PING_INTERVAL_MS) this._missedPings = 0;
        this._lastPingAt = sentAt;
        this.send({ type: 'ping' });
        if (this._pongTimer) clearTimeout(this._pongTimer);
        this._pongTimer = setTimeout(() => {
            this._pongTimer = null;
            if (this.ws !== socket) return;
            // A suspended tab may run overdue timers before queued messages.
            const elapsed = Date.now() - sentAt;
            if (elapsed < 0 || elapsed > 2 * LINK_PONG_TIMEOUT_MS) {
                this._missedPings = 0;
                return;
            }
            this._missedPings++;
            if (this._missedPings >= LINK_MAX_MISSED_PINGS) {
                this._abandonSocket(socket, 'link-silent');
                return;
            }
            this._publishState({ stale: true, lastErrorCode: 'link-silent' });
        }, LINK_PONG_TIMEOUT_MS);
        this._pongTimer?.unref?.();
    }

    _stopLiveness() {
        if (this._pingTimer) clearInterval(this._pingTimer);
        if (this._pongTimer) clearTimeout(this._pongTimer);
        this._pingTimer = null;
        this._pongTimer = null;
        this._missedPings = 0;
    }

    _scheduleReconnect(errorCode = 'socket-closed', lastMessageAt) {
        this._clearReconnect();
        this.reconnectAttempts++;
        const backoff = Math.min(
            WS_RECONNECT_INTERVAL * Math.pow(2, this.reconnectAttempts - 1),
            15000
        );
        // Jitter avoids lockstep reconnect storms when many tabs reopen at once.
        const delay = backoff + Math.random() * 500;
        const nextRetryAt = Date.now() + delay;
        this._publishState({
            state: LinkState.RECONNECTING,
            attempts: this.reconnectAttempts,
            nextRetryAt,
            lastMessageAt,
            lastErrorCode: errorCode,
            stale: false,
        });
        globalThis.document?.addEventListener?.('visibilitychange', this._retryWhenVisible);
        this.reconnectTimer = setTimeout(() => {
            this._clearReconnect();
            if (this.reconnectAttempts > 3) {
                console.log(`[WS] Reconnect attempt... (retrying in ${Math.round(delay / 1000)} seconds)`);
            }
            this.connect();
        }, delay);
        this.reconnectTimer.unref?.();
    }

    _clearReconnect() {
        globalThis.document?.removeEventListener?.('visibilitychange', this._retryWhenVisible);
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
    }

    _publishMessage(receivedAt, updates = {}) {
        // Any message proves the link, even across a wall-clock adjustment.
        if (this._pongTimer) clearTimeout(this._pongTimer);
        this._pongTimer = null;
        this._missedPings = 0;
        this._publishState({
            lastMessageAt: receivedAt,
            stale: false,
            lastErrorCode: this.state.lastErrorCode === 'link-silent' ? null : this.state.lastErrorCode,
            ...updates,
        });
    }

    _publishSnapshot(receivedAt) {
        this._publishMessage(receivedAt, {
            state: LinkState.LIVE,
            attempts: 0,
            nextRetryAt: null,
            lastSnapshotAt: receivedAt,
            lastErrorCode: null,
        });
    }

    _publishState(updates = {}) {
        const next = {
            state: updates.state ?? this.state.state,
            // The visible reconnect count clears as soon as a snapshot arrives.
            attempts: updates.attempts ?? this.state.attempts,
            nextRetryAt: updates.nextRetryAt !== undefined
                ? updates.nextRetryAt
                : this.state.nextRetryAt,
            lastMessageAt: updates.lastMessageAt !== undefined
                ? updates.lastMessageAt
                : this.state.lastMessageAt,
            lastSnapshotAt: updates.lastSnapshotAt !== undefined
                ? updates.lastSnapshotAt
                : this.state.lastSnapshotAt,
            lastErrorCode: updates.lastErrorCode !== undefined
                ? updates.lastErrorCode
                : this.state.lastErrorCode,
            // EN-2 — an open socket that left a ping unanswered for 10 s.
            stale: updates.stale !== undefined
                ? updates.stale === true
                : this.state.stale === true,
        };
        if (Object.keys(next).every(key => next[key] === this.state[key])) return;
        this.state = Object.freeze(next);
        eventBus.emit('ws:state', next);
    }
}
