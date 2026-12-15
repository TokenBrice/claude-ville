import { EVENTS } from './eventNames.js';

export const BUILDING_EVENTS = Object.freeze({
    SELECTED: EVENTS.BUILDING_SELECTED,
    DESELECTED: EVENTS.BUILDING_DESELECTED,
    ACTIVE_AGENTS: EVENTS.BUILDING_ACTIVE_AGENTS,
});

const BATCH_END = 'batch:end';

// Singleton event bus (observer pattern).
class DomainEvent {
    constructor() {
        this.listeners = new Map();
        this._batchDepth = 0;
    }

    // Events still fire inline. Only subscribers that opt in defer their work.
    get isBatching() {
        return this._batchDepth > 0;
    }

    beginBatch() {
        this._batchDepth++;
    }

    endBatch() {
        if (!this.isBatching) return;
        if (--this._batchDepth === 0) this.emit(BATCH_END);
    }

    runBatch(fn) {
        this.beginBatch();
        try {
            return fn();
        } finally {
            this.endBatch();
        }
    }

    onBatchEnd(callback) {
        return this.on(BATCH_END, callback);
    }

    on(event, callback) {
        if (!this.listeners.has(event)) {
            this.listeners.set(event, new Set());
        }
        this.listeners.get(event).add(callback);
        return () => this.off(event, callback);
    }

    off(event, callback) {
        const callbacks = this.listeners.get(event);
        if (callbacks) {
            callbacks.delete(callback);
            if (callbacks.size === 0) {
                this.listeners.delete(event);
            }
        }
    }

    emit(event, data) {
        const callbacks = this.listeners.get(event);
        if (callbacks) {
            for (const callback of callbacks) {
                try {
                    callback(data);
                } catch (error) {
                    const message = error?.message || String(error);
                    console.error(`[DomainEvent] listener failed for "${event}": ${message}`);
                }
            }
        }
    }
}

export const eventBus = new DomainEvent();

export function createUsagePublisher() {
    let previousSignature;
    let previousUsageRef;
    return (usage) => {
        if (usage === undefined || usage === previousUsageRef) return;
        const signature = JSON.stringify(usage, (_key, value) => {
            if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
            return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
        });
        previousUsageRef = usage;
        if (signature === previousSignature) return;
        previousSignature = signature;
        eventBus.emit(EVENTS.USAGE_UPDATED, usage);
    };
}
