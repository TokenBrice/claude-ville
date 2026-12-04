export function createLeaseToken() {
    return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function readRecord(storage, key) {
    const raw = storage.getItem(key);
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

    acquire() {
        const now = this.now();
        const record = { token: this.token, expiresAt: now + this.ttlMs };
        try {
            const storage = this.getStorage();
            if (!storage) return { ...record, acquired: this.failOpen };
            const current = readRecord(storage, this.key);
            if (current && current.token !== this.token && current.expiresAt > now) {
                return { token: current.token, expiresAt: current.expiresAt, acquired: false };
            }
            storage.setItem(this.key, JSON.stringify(record));
            const acquired = readRecord(storage, this.key)?.token === this.token;
            if (acquired) this._notify('lease-acquired', record);
            return { ...record, acquired };
        } catch {
            return { ...record, acquired: this.failOpen };
        }
    }

    renew() {
        const record = { token: this.token, expiresAt: this.now() + this.ttlMs };
        try {
            const storage = this.getStorage();
            if (!storage || readRecord(storage, this.key)?.token !== this.token) return false;
            storage.setItem(this.key, JSON.stringify(record));
        } catch {
            return false;
        }
        this._notify('lease-renewed', record);
        return true;
    }

    release() {
        try {
            const storage = this.getStorage();
            if (!storage || readRecord(storage, this.key)?.token !== this.token) return false;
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
