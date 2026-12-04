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
        this._pollController = null;
        this._pollPromise = null;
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
        this._pollController?.abort?.('poll-stopped');
        this._pollController = null;
        this._pollPromise = null;
    }

    _poll() {
        if (!this.running || this._pollPromise) return this._pollPromise;
        const generation = this._pollGeneration;
        const controller = new AbortController();
        this._pollController = controller;
        const { signal } = controller;
        const aborted = new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        const timeout = setTimeout(() => {
            controller.abort('poll-timeout');
            eventBus.emit(EVENTS.WATCHER_STATE, { ok: false, code: 'poll-timeout' });
        }, POLL_TIMEOUT_MS);
        const pollPromise = Promise.race([this._runPoll(generation, signal), aborted])
            .finally(() => {
                clearTimeout(timeout);
                if (this._pollController === controller) this._pollController = null;
                if (this._pollPromise === pollPromise) this._pollPromise = null;
            });
        this._pollPromise = pollPromise;
        return pollPromise;
    }

    async _runPoll(generation, signal) {
        try {
            const [sessionsResult, usageResult] = await Promise.allSettled([
                Promise.resolve().then(() => this.dataSource.getSessions({ signal })),
                Promise.resolve().then(() => this.dataSource.getUsage({ signal })),
            ]);
            if (!this.running || generation !== this._pollGeneration || signal.aborted) return;
            if (sessionsResult.status === 'fulfilled') {
                const sessions = sessionsResult.value;
                if (sessions) {
                    this.agentManager.handleWebSocketMessage({ sessions });
                }
                eventBus.emit(EVENTS.WATCHER_STATE, {
                    ok: true,
                    at: Date.now(),
                    ...(sessions?.scanning !== undefined && { scanning: sessions.scanning, staleAt: sessions.staleAt }),
                });
            } else if (sessionsResult.reason?.name !== 'AbortError') {
                console.error('[SessionWatcher] Polling sessions failed:', sessionsResult.reason?.message || sessionsResult.reason);
                eventBus.emit(EVENTS.WATCHER_STATE, { ok: false, code: 'session-poll-failed' });
            }

            if (usageResult.status === 'fulfilled') {
                const usage = usageResult.value;
                if (usage) this._publishUsage(usage);
            } else if (usageResult.reason?.name !== 'AbortError') {
                console.error('[SessionWatcher] Polling usage failed:', usageResult.reason?.message || usageResult.reason);
            }
        } catch (err) {
            if (signal.aborted || generation !== this._pollGeneration || !this.running) return;
            console.error('[SessionWatcher] Polling failed:', err.message);
            eventBus.emit(EVENTS.WATCHER_STATE, { ok: false, code: 'poll-failed' });
        }
    }
}
