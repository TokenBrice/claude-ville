import { eventBus } from '../domain/events/DomainEvent.js';

// One claim answers a whole synchronous commit. A roster batch can ask for the
// same lease thousands of times, so an answer read from storage stands in for
// further reads, within strict limits:
// - only while eventBus is batching, and never into the next batch;
// - a fresh claim is read back once more on its first reuse, because two tabs
//   that claim together both see their own write;
// - storage is read again every BATCH_REVALIDATE_MS, so a long batch still
//   notices another tab;
// - expiry is checked on every call, and renew() or release() drops the answer.
// lease -> { raw, token, expiresAt, acquired, checkedAt }; a null checkedAt
// marks a claim that still needs its second read.
const BATCH_REVALIDATE_MS = 16;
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

function batchResult({ token, expiresAt, acquired }) {
    return { token, expiresAt, acquired };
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
            const raw = this.getStorage()?.getItem(this.key);
            const cached = batchClaims.get(this);
            if (cached && cached.raw !== raw) batchClaims.delete(this);
            const current = parseRecord(raw);
            return current?.token === this.token && current.expiresAt > this.now();
        } catch {
            batchClaims.delete(this);
            return false;
        }
    }

    acquire() {
        const now = this.now();
        const cached = eventBus.isBatching ? batchClaims.get(this) : null;
        const reusable = cached && cached.expiresAt > now ? cached : null;
        if (reusable && reusable.checkedAt !== null) {
            const age = now - reusable.checkedAt;
            if (age >= 0 && age < BATCH_REVALIDATE_MS) return batchResult(reusable);
        }
        const record = { token: this.token, expiresAt: now + this.ttlMs };
        try {
            const storage = this.getStorage();
            const raw = storage?.getItem(this.key);
            if (reusable && reusable.raw === raw) {
                reusable.checkedAt = now;
                return batchResult(reusable);
            }
            batchClaims.delete(this);
            if (!storage) return { ...record, acquired: this.failOpen };
            const current = parseRecord(raw);
            if (current && current.token !== this.token && current.expiresAt > now) {
                const denied = { token: current.token, expiresAt: current.expiresAt, acquired: false };
                if (eventBus.isBatching) batchClaims.set(this, { ...denied, raw, checkedAt: now });
                return denied;
            }
            const claim = JSON.stringify(record);
            storage.setItem(this.key, claim);
            const acquired = parseRecord(storage.getItem(this.key))?.token === this.token;
            if (acquired && eventBus.isBatching) batchClaims.set(this, { ...record, acquired, raw: claim, checkedAt: null });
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
