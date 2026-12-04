import { EVENTS } from './eventNames.js';

export const BUILDING_EVENTS = Object.freeze({
    SELECTED: EVENTS.BUILDING_SELECTED,
    DESELECTED: EVENTS.BUILDING_DESELECTED,
    ACTIVE_AGENTS: EVENTS.BUILDING_ACTIVE_AGENTS,
});

// Singleton event bus (observer pattern).
class DomainEvent {
    constructor() {
        this.listeners = new Map();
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
    return (usage) => {
        if (usage === undefined) return;
        const signature = JSON.stringify(usage, (_key, value) => {
            if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
            return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
        });
        if (signature === previousSignature) return;
        previousSignature = signature;
        eventBus.emit(EVENTS.USAGE_UPDATED, usage);
    };
}
