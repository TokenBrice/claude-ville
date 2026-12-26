import { eventBus } from '../domain/events/DomainEvent.js';

// A successful claim only needs one write per synchronous commit. Still read
// the owner on every acquire so an overwrite or expiry takes effect immediately.
const batchClaims = new Map();
eventBus.onBatchEnd(() => batchClaims.clear());

export function createLeaseToken() {
    return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function parseRecord(raw) {
    try {
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

// shortcut: localStorage claims are best effort across tabs, use a transactional store if writes need strict exclusion.
export class TabWriteLease {
    constructor({ key, ttlMs, getStorage, channel = null, failOpen = false, now = () => Date.now() }) {
        this.key = key;
        this.ttlMs = ttlMs;
        this.getStorage = getStorage;
        this.channel = channel;
        this.failOpen = failOpen;
        this.now = now;
        this.token = createLeaseToken();
    }

    // BroadcastChannel invalidations must never claim or renew a lease.
    // An expired owner also needs to refresh its cache before writing again.
    holds() {
        try {
            const current = parseRecord(this.getStorage()?.getItem(this.key));
            return current?.token === this.token && current.expiresAt > this.now();
        } catch {
            return false;
        }
    }

    acquire() {
        const now = this.now();
        const record = { token: this.token, expiresAt: now + this.ttlMs };
        try {
            const storage = this.getStorage();
            const raw = storage?.getItem(this.key);
            const cached = batchClaims.get(this);
            if (cached && cached.raw === raw && cached.expiresAt > now && eventBus.isBatching) {
                return { token: this.token, expiresAt: cached.expiresAt, acquired: true };
            }
            if (cached) batchClaims.delete(this);
            if (!storage) return { ...record, acquired: this.failOpen };
            const current = parseRecord(raw);
            if (current && current.token !== this.token && current.expiresAt > now) {
                return { token: current.token, expiresAt: current.expiresAt, acquired: false };
            }
            const claim = JSON.stringify(record);
            storage.setItem(this.key, claim);
            const acquired = parseRecord(storage.getItem(this.key))?.token === this.token;
            if (acquired && eventBus.isBatching) batchClaims.set(this, { raw: claim, expiresAt: record.expiresAt });
            if (acquired) this._notify('lease-acquired', record);
            return { ...record, acquired };
        } catch {
            batchClaims.delete(this);
            return { ...record, acquired: this.failOpen };
        }
    }

    renew() {
        batchClaims.delete(this);
        const record = { token: this.token, expiresAt: this.now() + this.ttlMs };
        try {
            const storage = this.getStorage();
            if (!storage || parseRecord(storage.getItem(this.key))?.token !== this.token) return false;
            storage.setItem(this.key, JSON.stringify(record));
        } catch {
            return false;
        }
        this._notify('lease-renewed', record);
        return true;
    }

    release() {
        batchClaims.delete(this);
        try {
            const storage = this.getStorage();
            if (!storage || parseRecord(storage.getItem(this.key))?.token !== this.token) return false;
            storage.removeItem(this.key);
        } catch {
            return false;
        }
        this._notify('lease-released', { token: this.token });
        return true;
    }

    _notify(type, record) {
        try { this.channel?.postMessage?.({ type, ...record }); } catch { /* Storage owns the lease. */ }
    }
}
