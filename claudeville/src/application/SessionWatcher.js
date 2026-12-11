import { createUsagePublisher, eventBus } from '../domain/events/DomainEvent.js';
import { EVENTS } from '../domain/events/eventNames.js';
import { REFRESH_INTERVAL } from '../config/constants.js';

const POLL_TIMEOUT_MS = Math.max(5000, REFRESH_INTERVAL * 2);

export class SessionWatcher {
    constructor(agentManager, wsClient, dataSource, { publishUsage = createUsagePublisher() } = {}) {
        this.agentManager = agentManager;
        this.wsClient = wsClient;
        this.dataSource = dataSource;
        this._publishUsage = publishUsage;
        this.pollTimer = null;
        this.running = false;
        this._pendingPolls = new Map();
        this._pollGeneration = 0;

        this._onWsInit = (data) => this.agentManager.handleWebSocketMessage(data);
        this._onWsUpdate = (data) => this.agentManager.handleWebSocketMessage(data);
        this._onWsDisconnected = () => this._startPolling('socket-disconnected');
        this._onWsConnected = () => this._stopPolling('websocket-active');
    }

    start() {
        if (this.running) return;
        this.running = true;

        // Subscribe to WebSocket events
        eventBus.on(EVENTS.WS_INIT, this._onWsInit);
        eventBus.on(EVENTS.WS_UPDATE, this._onWsUpdate);
        eventBus.on(EVENTS.WS_DISCONNECTED, this._onWsDisconnected);
        eventBus.on(EVENTS.WS_CONNECTED, this._onWsConnected);

        // Connect WebSocket
        this.wsClient.connect();

        // Start fallback polling too (until the WebSocket connects)
        if (!this.wsClient.isConnected) {
            this._startPolling('websocket-unavailable');
        }
    }

    stop() {
        this.running = false;
        this._stopPolling('watcher-stopped');

        eventBus.off(EVENTS.WS_INIT, this._onWsInit);
        eventBus.off(EVENTS.WS_UPDATE, this._onWsUpdate);
        eventBus.off(EVENTS.WS_DISCONNECTED, this._onWsDisconnected);
        eventBus.off(EVENTS.WS_CONNECTED, this._onWsConnected);

        this.wsClient.disconnect();
    }

    _startPolling(reason = 'websocket-unavailable') {
        if (this.pollTimer || !this.running) return;
        this._pollGeneration++;
        console.log('[SessionWatcher] Started fallback polling');
        eventBus.emit(EVENTS.WATCHER_STATE, { state: 'polling', reason });
        void this._poll();
        this.pollTimer = setInterval(() => void this._poll(), REFRESH_INTERVAL);
    }

    _stopPolling(reason = 'websocket-active') {
        this._pollGeneration++;
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
            console.log('[SessionWatcher] Stopped polling (WebSocket active)');
            eventBus.emit(EVENTS.WATCHER_STATE, { state: 'idle', reason });
        }
        for (const { controller } of this._pendingPolls.values()) controller.abort('poll-stopped');
        this._pendingPolls.clear();
    }

    get _pollPromise() { return this._pendingPolls.get('sessions')?.promise ?? null; }
    get _pollController() { return this._pendingPolls.get('sessions')?.controller ?? null; }

    _poll() {
        if (!this.running) return;
        // Each endpoint has its own deadline and can retry on the next free tick.
        const sessions = this._pollEndpoint('sessions');
        void this._pollEndpoint('usage');
        return sessions;
    }

    _pollEndpoint(kind) {
        const pending = this._pendingPolls.get(kind);
        if (pending) return pending.promise;
        const generation = this._pollGeneration;
        const controller = new AbortController();
        const { signal } = controller;
        const aborted = new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        const timeout = setTimeout(() => {
            if (signal.aborted || generation !== this._pollGeneration || !this.running) return;
            controller.abort('poll-timeout');
            if (kind === 'sessions') eventBus.emit(EVENTS.WATCHER_STATE, { ok: false, code: 'poll-timeout' });
        }, POLL_TIMEOUT_MS);
        const promise = Promise.race([this._runPoll(generation, signal, kind), aborted])
            .finally(() => {
                clearTimeout(timeout);
                if (this._pendingPolls.get(kind)?.controller === controller) this._pendingPolls.delete(kind);
            });
        this._pendingPolls.set(kind, { controller, promise });
        return promise;
    }

    async _runPoll(generation, signal, kind = 'sessions') {
        const current = () => this.running && generation === this._pollGeneration && !signal.aborted;
        let code = 'session-poll-failed';
        try {
            await Promise.resolve();
            if (!current()) return;
            const result = await (kind === 'sessions'
                ? this.dataSource.getSessions({ signal })
                : this.dataSource.getUsage({ signal }));
            if (!current()) return;
            if (kind === 'usage') {
                if (result) this._publishUsage(result);
                return;
            }
            code = 'poll-failed';
            if (result) this.agentManager.handleWebSocketMessage({ sessions: result });
            if (!current()) return;
            eventBus.emit(EVENTS.WATCHER_STATE, {
                ok: true,
                at: Date.now(),
                ...(result?.scanning !== undefined && { scanning: result.scanning, staleAt: result.staleAt }),
            });
        } catch (err) {
            if (!current() || err?.name === 'AbortError') return;
            console.error(`[SessionWatcher] Polling ${kind} failed:`, err?.message || err);
            if (kind === 'sessions') eventBus.emit(EVENTS.WATCHER_STATE, { ok: false, code });
        }
    }
}
