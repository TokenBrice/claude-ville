import { eventBus } from '../domain/events/DomainEvent.js';
import { EVENTS } from '../domain/events/eventNames.js';
import { createLeaseToken, TabWriteLease } from '../application/TabWriteLease.js';

const DB_NAME = 'claudeville-chronicle';
const DB_VERSION = 7;
const LEASE_KEY = 'claudeville.chronicle.captureLease';
const META_LEASE_KEY = 'metaWriterLease';
const DEFAULT_LEASE_TTL_MS = 7000;
const LIFETIME_COUNTS_META_KEY = 'lifetimeCounts';
const LIFETIME_COMMIT_ID_LIMIT = 4096;
const LATEST_COMMIT_IDS_PER_PROJECT_LIMIT = 64;
const FOUNDING_META_KEY = 'founding';
const EVENT_RETENTION_DAYS = 14;
const EVENT_RETENTION_MAX_ROWS = 20_000;
const BIOGRAPHY_RETENTION_MAX_ROWS = 5_000;
// Rows one prune transaction may delete before it lets other writers in.
const PRUNE_CHUNK_KEYS = 500;
// How long ChronicleLog and SpendLedger may gather changes for one write.
const WRITE_BATCH_MS = 1500;
const DURABLE_BIOGRAPHY_KEY_RE = /^(named|project):[a-z0-9-]+:.+$/;

export function isDurableBiographyKey(identityKey) {
    return DURABLE_BIOGRAPHY_KEY_RE.test(String(identityKey || ''));
}
export const RECORDED_TRAIL_INTERVAL_MS = 5 * 60_000;
// Spec 04 §5.4 — Loom of Days meta keys (stored in existing `meta` store; DB_VERSION stays 7).
export const COVERAGE_QUARTERS = 96;
export const EMPTY_COVERAGE_MASK = '0'.repeat(24);
export const COVERAGE_WRITE_INTERVAL_MS = 5 * 60_000;
export const SKY_HOURS = 24;
const COVERAGE_MASK_HEX_RE = /^[0-9a-f]{24}$/i;
const CHRONICLE_OPEN_TIMEOUT_MS = 5000;

export function coverageMetaKey(dateKey) {
    return `coverage:${String(dateKey || '')}`;
}

export function skyMetaKey(dateKey) {
    return `sky:${String(dateKey || '')}`;
}

export function quarterIndexForTime(ts = Date.now()) {
    const date = new Date(ts);
    const quarter = date.getHours() * 4 + Math.floor(date.getMinutes() / 15);
    return Math.max(0, Math.min(COVERAGE_QUARTERS - 1, quarter));
}

export function normalizeCoverageMask(mask) {
    if (typeof mask === 'string' && COVERAGE_MASK_HEX_RE.test(mask)) {
        return mask.toLowerCase();
    }
    return EMPTY_COVERAGE_MASK;
}

/**
 * Pure helper: set one quarter-hour bit (0..95) in a 96-bit (24-hex) presence mask.
 */
export function setCoverageQuarter(mask, quarterIndex) {
    const normalized = normalizeCoverageMask(mask);
    const q = Math.trunc(Number(quarterIndex));
    if (!Number.isInteger(q) || q < 0 || q >= COVERAGE_QUARTERS) return normalized;
    const value = BigInt(`0x${normalized}`) | (1n << BigInt(q));
    return value.toString(16).padStart(24, '0');
}

export function hasCoverageQuarter(mask, quarterIndex) {
    const normalized = normalizeCoverageMask(mask);
    const q = Math.trunc(Number(quarterIndex));
    if (!Number.isInteger(q) || q < 0 || q >= COVERAGE_QUARTERS) return false;
    return ((BigInt(`0x${normalized}`) >> BigInt(q)) & 1n) === 1n;
}

export function mergeCoverageMasks(left, right) {
    const a = BigInt(`0x${normalizeCoverageMask(left)}`);
    const b = BigInt(`0x${normalizeCoverageMask(right)}`);
    return (a | b).toString(16).padStart(24, '0');
}

function finiteSkyField(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

export function normalizeSkyCode(code) {
    if (!code || typeof code !== 'object') return null;
    return {
        cloud: finiteSkyField(code.cloud),
        rain: finiteSkyField(code.rain),
        snow: finiteSkyField(code.snow),
        moon: finiteSkyField(code.moon),
    };
}

export function normalizeDaySky(value) {
    const slots = Array(SKY_HOURS).fill(null);
    if (!Array.isArray(value)) return slots;
    for (let hour = 0; hour < SKY_HOURS; hour++) {
        slots[hour] = normalizeSkyCode(value[hour]);
    }
    return slots;
}

const RETENTION_MS = {
    monuments: 30 * 24 * 60 * 60 * 1000,
    affinities: 30 * 24 * 60 * 60 * 1000,
    // EN-2 — a villager nobody has seen for half a year leaves the book of
    // lives; a returning identity is re-founded on sight.
    biographies: 180 * 24 * 60 * 60 * 1000,
};

export function eventRetentionCutoff(now = nowMs(), retentionDays = EVENT_RETENTION_DAYS) {
    const cutoff = new Date(now);
    cutoff.setHours(0, 0, 0, 0);
    cutoff.setDate(cutoff.getDate() - Math.max(0, retentionDays - 1));
    return cutoff.getTime();
}

function requestToPromise(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function txDone(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = event => reject(event?.target?.error || tx.error);
        tx.onabort = () => reject(tx.error);
    });
}

// Walks a cursor inside the caller's transaction, deleting rows `shouldDelete`
// accepts until `limit` deletions. `onDone(deleted)` runs from the final
// success event, so follow-up requests stay inside the still-active
// transaction. A failed request aborts the transaction, which rejects the
// caller's `txDone`.
function deleteByCursor(source, range, { shouldDelete = null, limit = Infinity } = {}, onDone = () => {}) {
    let deleted = 0;
    if (limit <= 0) {
        onDone(deleted);
        return;
    }
    const request = source.openCursor(range);
    request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor || deleted >= limit) {
            onDone(deleted);
            return;
        }
        if (!shouldDelete || shouldDelete(cursor.value)) {
            cursor.delete();
            deleted++;
        }
        cursor.continue();
    };
}

function indexOrStore(store, index) {
    return index && store.indexNames.contains(index) ? store.index(index) : store;
}

// Deletes the first `limit` rows of `range` in index order. The keys arrive in
// one request, where a cursor costs a round trip and a cloned value per row.
// IDBIndex has no delete(), so each row goes by its primary key.
function deleteOldest(store, index, range, limit, onDone) {
    const source = indexOrStore(store, index);
    if (typeof source.getAllKeys !== 'function') {
        deleteByCursor(source, range, { limit }, onDone);
        return;
    }
    const request = source.getAllKeys(range, limit);
    request.onsuccess = () => {
        for (const key of request.result) store.delete(key);
        onDone(request.result.length);
    };
}

// Calls `trim` with how many rows are over `maxRows`, at most one chunk.
function overflowOf(store, maxRows, onDone, trim) {
    const request = store.count();
    request.onsuccess = () => {
        const overflow = Math.min(PRUNE_CHUNK_KEYS, request.result - maxRows);
        if (overflow > 0) trim(overflow);
        else onDone(0);
    };
}

// Evicts ephemeral anonymous:* rows first, then the least recently seen.
function deleteOldestBiographies(store, count, onDone) {
    const isAnonymous = key => String(key || '').startsWith('anonymous:');
    const source = indexOrStore(store, 'lastSeenAt');
    if (typeof source.getAllKeys !== 'function') {
        deleteByCursor(source, null, {
            shouldDelete: record => isAnonymous(record?.identityKey),
            limit: count,
        }, anonymous => deleteByCursor(source, null, { limit: count - anonymous }, rest => onDone(anonymous + rest)));
        return;
    }
    const request = source.getAllKeys();
    request.onsuccess = () => {
        const keys = request.result;
        const evicted = [...keys.filter(isAnonymous), ...keys.filter(key => !isAnonymous(key))].slice(0, count);
        for (const key of evicted) store.delete(key);
        onDone(evicted.length);
    };
}

// Enrich a recorded commit in place without resurrecting a cleared row.
function enrichCommit(events, id, { gitRepo, sha, gitToolKey }) {
    const row = events.get(id);
    row.onsuccess = () => {
        if (row.result?.kind !== 'commit') return;
        events.put({ ...row.result, gitRepo, sha, gitToolKey });
    };
}

function nowMs() {
    return Date.now();
}

function normalizedStatusReason(value) {
    if (value == null) return null;
    const reason = String(value)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64);
    return reason || 'unavailable';
}

function storeConfig(name) {
    return {
        manifests: { keyPath: 'id', indexes: ['project', 'ts', 'pinned'] },
        monuments: { keyPath: 'id', indexes: ['district', 'plantedAt', 'ts', 'dedupKey'] },
        trailSamples: { keyPath: 'id', indexes: ['agentId', 'ts'] },
        auroraLog: { keyPath: 'localDate', indexes: ['ts'] },
        biographies: { keyPath: 'identityKey', indexes: ['firstSeenAt', 'lastSeenAt'] },
        events: { keyPath: 'id', indexes: ['ts', 'kind', 'localDate', 'identityKey'] },
        affinities: { keyPath: 'pairKey', indexes: ['lastInteractionAt'] },
        meta: { keyPath: 'key', indexes: [] },
    }[name];
}

export function trailSampleId(agentId, ts) {
    return `${agentId}:${Math.floor(ts / 1000)}`;
}

// Seek on the writer's primary key. Even a full day at 1 Hz needs only one
// value per agent per interval. Seek directly to the next distinct agentId
// since a cursor walking repeated index entries can scan the whole day.
function readTrailIntervals(store, lower, upper) {
    const rows = [];
    const agents = store.index('agentId');
    function seekAfter(previous) {
        const next = agents.openKeyCursor(previous ? IDBKeyRange.lowerBound(previous, true) : null);
        next.onsuccess = () => {
            const id = next.result?.key;
            if (!id) return;
            readAgent(id);
            seekAfter(id);
        };
    }
    function readAgent(id) {
        for (let start = lower; start <= upper; start += RECORDED_TRAIL_INTERVAL_MS) {
            const end = Math.min(upper, start + RECORDED_TRAIL_INTERVAL_MS - 1);
            const range = IDBKeyRange.bound(trailSampleId(id, start), trailSampleId(id, end));
            const first = store.get(range);
            first.onsuccess = () => {
                if (first.result?.agentId === id) rows.push(first.result);
            };
        }
    }
    const any = store.index('ts').getKey(IDBKeyRange.bound(lower, upper));
    any.onsuccess = () => {
        if (any.result !== undefined) seekAfter(null);
    };
    return rows;
}

// A replay has no live writer, lease, broadcast channel or schema upgrade.
// Opening a missing database raises upgradeneeded; aborting leaves it absent.
export async function readRecordedDay({ lower, upper, openTimeoutMs = CHRONICLE_OPEN_TIMEOUT_MS }) {
    const open = indexedDB.open(DB_NAME);
    let absent = false;
    open.onupgradeneeded = () => {
        absent = true;
        open.transaction.abort();
    };
    let db;
    try {
        db = await new Promise((resolve, reject) => {
            let expired = false;
            const fail = message => {
                expired = true;
                clearTimeout(timer);
                reject(new Error(message));
            };
            const timer = setTimeout(() => fail('Recorded day open timed out'), openTimeoutMs);
            open.onblocked = () => fail('Recorded day open blocked');
            open.onerror = () => {
                clearTimeout(timer);
                reject(open.error);
            };
            open.onsuccess = () => {
                clearTimeout(timer);
                if (expired) open.result.close();
                else resolve(open.result);
            };
        });
    } catch (error) {
        if (absent) return { events: [], samples: [] };
        throw error;
    }
    try {
        const names = ['events', 'trailSamples'].filter(name => db.objectStoreNames.contains(name));
        if (!names.length) return { events: [], samples: [] };
        const tx = db.transaction(names, 'readonly');
        const done = txDone(tx);
        const samples = names.includes('trailSamples')
            ? readTrailIntervals(tx.objectStore('trailSamples'), lower, upper) : [];
        const events = names.includes('events')
            ? requestToPromise(tx.objectStore('events').index('ts').getAll(IDBKeyRange.bound(lower, upper), EVENT_RETENTION_MAX_ROWS)) : [];
        const [rows] = await Promise.all([events, done]);
        return { events: rows, samples };
    } finally {
        db.close();
    }
}

export class ChronicleStore {
    constructor({
        dbName = DB_NAME,
        openTimeoutMs = CHRONICLE_OPEN_TIMEOUT_MS,
        onStatusChange = null,
    } = {}) {
        this.dbName = dbName;
        this.storageNamespace = dbName === DB_NAME ? '' : `:${dbName}`;
        this.captureLeaseKey = LEASE_KEY + this.storageNamespace;
        this.eventRetentionDays = EVENT_RETENTION_DAYS;
        this.writeBatchMs = WRITE_BATCH_MS;
        this.openTimeoutMs = Number.isFinite(Number(openTimeoutMs))
            ? Math.max(1, Number(openTimeoutMs))
            : CHRONICLE_OPEN_TIMEOUT_MS;
        this.db = null;
        this.status = 'idle';
        this.isDegraded = false;
        this.degradedReason = null;
        this.degradedError = null;
        this._retryOpenAt = Infinity;
        this._statusListener = typeof onStatusChange === 'function' ? onStatusChange : null;
        this.channel = typeof BroadcastChannel !== 'undefined'
            ? new BroadcastChannel(DB_NAME + this.storageNamespace)
            : null;
        this._metaLeaseToken = createLeaseToken();
        this._lifetimeCounts = null;
        this._recentCommitIds = null;
        this._lifetimeCountsLoad = null;
        this._lifetimeWriteTail = Promise.resolve();
        this._openPromise = null;
        this._closed = false;
        this._onChannelMessage = (event) => {
            if (event.data?.type === 'lifetime-counts-updated') {
                this._lifetimeCounts = null;
                this._recentCommitIds = null;
                this._lifetimeCountsLoad = null;
            }
        };
        this.channel?.addEventListener?.('message', this._onChannelMessage);
    }

    open() {
        if (this._closed) return Promise.reject(new Error('ChronicleStore is closed'));
        if (this.db) return Promise.resolve(this);
        if (this._openPromise) return this._openPromise;
        if (this.degradedError && nowMs() < this._retryOpenAt) return Promise.reject(this.degradedError);
        this._retryOpenAt = Infinity;
        if (typeof indexedDB === 'undefined') {
            const error = new Error('IndexedDB is not available in this browser context');
            this._setStatus('degraded', { reason: 'indexeddb-unavailable', error });
            return Promise.reject(error);
        }
        this._setStatus('opening');

        let request;
        try {
            request = indexedDB.open(this.dbName, DB_VERSION);
        } catch (error) {
            const normalized = error instanceof Error ? error : new Error(String(error));
            this._setStatus('degraded', { reason: 'open-failed', error: normalized });
            return Promise.reject(normalized);
        }

        const openPromise = new Promise((resolve, reject) => {
            let settled = false;
            let timeoutId = null;
            let cancelOpen = null;

            const cleanup = () => {
                if (timeoutId !== null) clearTimeout(timeoutId);
                timeoutId = null;
                if (this._openCancel === cancelOpen) this._openCancel = null;
            };

            const fail = (error, reason) => {
                if (settled) return;
                settled = true;
                cleanup();
                const normalized = error instanceof Error
                    ? error
                    : new Error(String(error || 'ChronicleStore failed to open'));
                this._setStatus('degraded', { reason, error: normalized });
                reject(normalized);
            };

            const succeed = (db) => {
                if (settled) {
                    db?.close?.();
                    return;
                }
                settled = true;
                cleanup();
                if (this._closed) {
                    db?.close?.();
                    reject(new Error('ChronicleStore closed while opening'));
                    return;
                }
                db.onversionchange = () => {
                    // Let a newer schema version proceed in another tab. An
                    // old open connection otherwise holds the upgrade hostage.
                    try { db.close?.(); } catch { /* best effort */ }
                    if (this.db !== db || this._closed) return;
                    this.db = null;
                    this._setStatus('idle');
                };
                this.db = db;
                this._openFailures = 0;
                this._setStatus('ready');
                resolve(this);
            };

            cancelOpen = () => fail(new Error('ChronicleStore closed while opening'), 'closed');
            this._openCancel = cancelOpen;

            request.onupgradeneeded = () => {
                try {
                    const db = request.result;
                    const tx = request.transaction;
                    for (const name of ['manifests', 'monuments', 'trailSamples', 'auroraLog', 'biographies', 'affinities', 'events', 'meta']) {
                        const config = storeConfig(name);
                        this._ensureStore(db, tx, name, config.keyPath, config.indexes);
                    }
                } catch (error) {
                    try { request.transaction?.abort?.(); } catch { /* best effort */ }
                    fail(error, 'upgrade-failed');
                }
            };
            request.onblocked = () => {
                if (!settled) {
                    // Keep trying briefly so an older tab can receive
                    // versionchange and close, but expose the degraded state
                    // immediately instead of leaving startup looking frozen.
                    this._setStatus('degraded', { reason: 'upgrade-blocked', terminal: false });
                }
            };
            request.onerror = () => fail(request.error, 'open-failed');
            request.onsuccess = () => succeed(request.result);

            timeoutId = setTimeout(() => {
                const blocked = this.degradedReason === 'upgrade-blocked';
                const reason = blocked ? 'upgrade-blocked-timeout' : 'open-timeout';
                const error = new Error(
                    `ChronicleStore open timed out after ${this.openTimeoutMs}ms`,
                );
                error.code = 'CHRONICLE_STORE_OPEN_TIMEOUT';
                this._retryOpenAt = nowMs() + Math.min(60_000, this.openTimeoutMs * 2 ** (this._openFailures || 0));
                this._openFailures = (this._openFailures || 0) + 1;
                fail(error, reason);
            }, this.openTimeoutMs);
            timeoutId?.unref?.();
        });
        this._openPromise = openPromise;
        openPromise.then(
            () => { if (this._openPromise === openPromise) this._openPromise = null; },
            () => { if (this._openPromise === openPromise) this._openPromise = null; },
        );
        return openPromise;
    }

    close() {
        if (this._closed) return;
        this._closed = true;
        this._openCancel?.();
        this.db?.close?.();
        this.db = null;
        this.channel?.removeEventListener?.('message', this._onChannelMessage);
        this.channel?.close?.();
        this.channel = null;
        this._setStatus('closed');
    }

    _setStatus(status, { reason = null, error = null, terminal = true } = {}) {
        this.status = status;
        this.isDegraded = status === 'degraded';
        if (status === 'degraded') {
            this.degradedReason = normalizedStatusReason(reason);
            if (terminal && error) this.degradedError = error;
            const detail = error?.message ? `: ${error.message}` : '';
            console.warn(`[ChronicleStore] degraded (${reason || 'unavailable'})${detail}`);
        } else {
            this.degradedReason = null;
            this.degradedError = null;
        }
        try {
            this._statusListener?.({
                status: this.status,
                isDegraded: this.isDegraded,
                reason: this.degradedReason,
                error: error ?? this.degradedError,
            });
        } catch { /* status reporting must never break storage */ }
        eventBus.emit(EVENTS.CHRONICLE_STATUS, {
            status: this.status,
            reason: this.degradedReason,
        });
    }

    // Issue all requests synchronously, including follow-ups in IDB success
    // handlers. A clone/key error must abort the entire batch.
    async _write(storeName, issue) {
        await this.open();
        let tx;
        let done;
        try {
            tx = this.db.transaction(storeName, 'readwrite');
            done = txDone(tx);
            issue(tx.objectStore(storeName));
            await done;
            if (this.isDegraded && !this._pruningForQuota) {
                this._setStatus('ready');
                this._quotaPruned = false;
            }
        } catch (error) {
            try { tx?.abort(); } catch { /* already aborted */ }
            await done?.catch(() => {});
            const quota = error?.name === 'QuotaExceededError';
            const reason = quota ? 'quota-exceeded' : 'transaction-failed';
            if (this.degradedReason !== reason) this._setStatus('degraded', { reason, error, terminal: false });
            if (quota && !this._quotaPruned) {
                this._quotaPruned = true;
                this._pruningForQuota = true;
                try { await this.prune(); } catch { /* preserve the original error */ }
                finally { this._pruningForQuota = false; }
            }
            throw error;
        }
    }

    _broadcast(message) {
        try { this.channel?.postMessage?.(message); } catch { /* committed before channel closure */ }
    }

    async put(storeName, record) {
        await this._write(storeName, store => store.put(record));
        return record;
    }

    async updateCommitIdentity(id, identity) {
        await this._write('events', store => enrichCommit(store, id, identity));
    }

    /** New events and [id, identity] commit enrichments, in one transaction. */
    async writeEvents(records = [], identities = []) {
        if (!records.length && !identities.length) return;
        await this._write('events', events => {
            for (const record of records) events.put(record);
            for (const [id, identity] of identities) enrichCommit(events, id, identity);
        });
    }

    async bulkPut(storeName, records = []) {
        if (!records.length) return 0;
        await this._write(storeName, store => {
            for (const record of records) store.put(record);
        });
        return records.length;
    }

    // Returning the current row leaves it untouched. The callback must be
    // synchronous so another tab cannot interleave its own read and write.
    async _updateRow(storeName, key, update) {
        let result;
        await this._write(storeName, store => {
            const request = store.get(key);
            request.onsuccess = () => {
                result = update(request.result);
                if (result !== request.result) store.put(result);
            };
        });
        return result;
    }

    async updateMeta(key, update) {
        const row = await this._updateRow('meta', key, current => {
            const value = update(current?.value);
            return current && value === current.value ? current : { key, value, ts: nowMs() };
        });
        return row.value;
    }

    async claimAurora(record) {
        const row = await this._updateRow('auroraLog', record.localDate, current =>
            record.signals?.force ? record : current || record);
        return row === record;
    }

    async get(storeName, key) {
        await this.open();
        const tx = this.db.transaction(storeName, 'readonly');
        return requestToPromise(tx.objectStore(storeName).get(key));
    }

    async queryRange(storeName, indexOrOptions = 'ts', lowerArg = null, upperArg = null, optsArg = {}) {
        const options = typeof indexOrOptions === 'object'
            ? indexOrOptions
            : { index: indexOrOptions, lower: lowerArg, upper: upperArg, ...optsArg };
        const {
            index = 'ts',
            lower = null,
            upper = null,
            limit = Infinity,
            direction = 'next',
        } = options;
        await this.open();
        const tx = this.db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const source = index && store.indexNames.contains(index) ? store.index(index) : store;
        const range = this._range(lower, upper);
        const out = [];
        await new Promise((resolve, reject) => {
            const request = source.openCursor(range, direction);
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor || out.length >= limit) {
                    resolve();
                    return;
                }
                out.push(cursor.value);
                cursor.continue();
            };
        });
        return out;
    }

    async reduceRange(storeName, options, reducer, initialValue) {
        if (typeof reducer !== 'function') throw new TypeError('reduceRange requires a reducer');
        const {
            index = 'ts',
            lower = null,
            upper = null,
            direction = 'next',
        } = options || {};
        await this.open();
        const tx = this.db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const source = index && store.indexNames.contains(index) ? store.index(index) : store;
        const range = this._range(lower, upper);
        let accumulator = initialValue;
        await new Promise((resolve, reject) => {
            const request = source.openCursor(range, direction);
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) {
                    resolve();
                    return;
                }
                try {
                    accumulator = reducer(accumulator, cursor.value);
                } catch (error) {
                    reject(error);
                    return;
                }
                cursor.continue();
            };
        });
        return accumulator;
    }

    // Runs `step` in one readwrite transaction per chunk on a single store, until
    // a chunk comes back short. Other writers get their turn between chunks.
    async _pruneStore(name, step) {
        let total = 0;
        for (;;) {
            await this.open();
            const tx = this.db.transaction(name, 'readwrite');
            const done = txDone(tx);
            let deleted = 0;
            step(tx.objectStore(name), count => { deleted = count; });
            await done;
            total += deleted;
            if (deleted < PRUNE_CHUNK_KEYS) return total;
        }
    }

    async prune(now = nowMs()) {
        const expire = (name, index, upper) => this._pruneStore(name, (store, onDone) => {
            deleteOldest(store, index, this._range(null, upper), PRUNE_CHUNK_KEYS, onDone);
        });
        // Stores are pruned one after another, never under a shared lock: one
        // transaction over all of them held up every write for its whole run.
        // Each step finishes on its own, so an interrupted prune is resumed by
        // the next one.
        // Spend history outlives the server journal. Coverage and sky follow
        // the event window. Never expire lifetime counters or writer leases.
        const dayKey = days => {
            const date = new Date(eventRetentionCutoff(now, days));
            return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
        };
        const eventDay = dayKey(this.eventRetentionDays);
        const spendDay = dayKey(180);
        const meta = await this._pruneStore('meta', (store, onDone) => {
            deleteByCursor(store, null, {
                shouldDelete: ({ key }) => {
                    const match = /^(usageLedger|coverage|sky):(\d{4}-\d{2}-\d{2})$/.exec(key);
                    return match && match[2] < (match[1] === 'usageLedger' ? spendDay : eventDay);
                },
                limit: PRUNE_CHUNK_KEYS,
            }, onDone);
        });
        const monuments = await expire('monuments', 'plantedAt', now - RETENTION_MS.monuments);
        // Retold needs all of yesterday, including across a DST change.
        const trailSamples = await expire('trailSamples', 'ts', eventRetentionCutoff(now, 2) - 1);
        const affinities = await expire('affinities', 'lastInteractionAt', now - RETENTION_MS.affinities);
        // EN-2 — biographies prune by their lastSeenAt index, so the book of
        // lives stays bounded over years of one-off identities.
        let biographies = await expire('biographies', 'lastSeenAt', now - RETENTION_MS.biographies);
        biographies += await this._pruneStore('biographies', (store, onDone) => {
            overflowOf(store, BIOGRAPHY_RETENTION_MAX_ROWS, onDone, count => deleteOldestBiographies(store, count, onDone));
        });
        // Keep complete local calendar days rather than a rolling duration:
        // yesterday should not disappear part-way through the afternoon. The
        // hard row ceiling then trims the oldest survivors.
        let events = await expire('events', 'ts', eventRetentionCutoff(now, this.eventRetentionDays) - 1);
        events += await this._pruneStore('events', (store, onDone) => {
            overflowOf(store, EVENT_RETENTION_MAX_ROWS, onDone, count => deleteOldest(store, 'ts', null, count, onDone));
        });
        await this.put('meta', { key: 'lastPruneAt', value: now });
        return { meta, monuments, trailSamples, affinities, biographies, events };
    }

    async getMeta(key, fallback = null) {
        const row = await this.get('meta', key);
        return row ? row.value : fallback;
    }

    async setMeta(key, value) {
        return this.put('meta', { key, value, ts: nowMs() });
    }

    /** Spec 04 §5.4 — 96-bit quarter-hour presence mask for `dateKey`, or null when missing. */
    async getDayCoverage(dateKey) {
        const raw = await this.getMeta(coverageMetaKey(dateKey), null);
        return typeof raw === 'string' && COVERAGE_MASK_HEX_RE.test(raw)
            ? raw.toLowerCase()
            : null;
    }

    /** Spec 04 §5.4 — mark one quarter-hour (0..95) present in `meta` key `coverage:<dateKey>`. */
    async markCoverageQuarter(dateKey, quarterIndex) {
        return this._writeMetaSample(coverageMetaKey(dateKey), mask => setCoverageQuarter(mask, quarterIndex));
    }

    /** Spec 04 §5.4 — 24-element hourly sky codes for `dateKey`, or null when missing. */
    async getDaySky(dateKey) {
        const raw = await this.getMeta(skyMetaKey(dateKey), null);
        return Array.isArray(raw) ? normalizeDaySky(raw) : null;
    }

    /** Spec 04 §5.4 — write one hour's `{ cloud, rain, snow, moon }` code in `meta` key `sky:<dateKey>`. */
    async recordSkyHour(dateKey, hour, code) {
        const h = Math.trunc(Number(hour));
        if (!Number.isInteger(h) || h < 0 || h >= SKY_HOURS) return null;
        return this._writeMetaSample(skyMetaKey(dateKey), existing => {
            const slots = normalizeDaySky(existing);
            slots[h] = normalizeSkyCode(code);
            return slots;
        });
    }

    async _loadLifetimeCounts() {
        if (this._lifetimeCounts) return this._lifetimeCounts;
        if (this._lifetimeCountsLoad) return this._lifetimeCountsLoad;
        this._lifetimeCountsLoad = (async () => {
            const raw = await this.getMeta(LIFETIME_COUNTS_META_KEY, null);
            const map = new Map();
            const projects = raw?.version === 2 ? raw.projects : raw;
            if (projects && typeof projects === 'object') {
                const entries = projects instanceof Map ? projects.entries() : Object.entries(projects);
                for (const [project, value] of entries) {
                    const key = String(project || '').trim();
                    if (!key) continue;
                    const commits = Number((value && value.commits) ?? 0);
                    if (!Number.isFinite(commits) || commits <= 0) continue;
                    const lastUpdated = Number((value && value.lastUpdated) ?? 0);
                    const latestCommitAt = Number((value && value.latestCommitAt) ?? 0);
                    const latestCommitIds = Array.isArray(value?.latestCommitIds)
                        ? value.latestCommitIds.slice(-LATEST_COMMIT_IDS_PER_PROJECT_LIMIT).map(id => String(id))
                        : [];
                    map.set(key, {
                        commits,
                        lastUpdated: Number.isFinite(lastUpdated) ? lastUpdated : 0,
                        latestCommitAt: Number.isFinite(latestCommitAt) ? latestCommitAt : 0,
                        latestCommitIds,
                        identitySeeded: raw?.version === 2 ? value?.identitySeeded !== false : false,
                    });
                }
            }
            this._lifetimeCounts = map;
            this._recentCommitIds = new Set(
                (Array.isArray(raw?.recentCommitIds) ? raw.recentCommitIds : [])
                    .slice(-LIFETIME_COMMIT_ID_LIMIT)
                    .map(id => String(id)),
            );
            return map;
        })().finally(() => { this._lifetimeCountsLoad = null; });
        return this._lifetimeCountsLoad;
    }

    async _persistLifetimeCounts() {
        if (!this._lifetimeCounts) return;
        const out = {};
        for (const [project, entry] of this._lifetimeCounts.entries()) {
            out[project] = {
                commits: entry.commits,
                lastUpdated: entry.lastUpdated,
                latestCommitAt: entry.latestCommitAt || 0,
                latestCommitIds: (entry.latestCommitIds || []).slice(-LATEST_COMMIT_IDS_PER_PROJECT_LIMIT),
                identitySeeded: entry.identitySeeded !== false,
            };
        }
        try {
            await this.setMeta(LIFETIME_COUNTS_META_KEY, {
                version: 2,
                projects: out,
                recentCommitIds: [...(this._recentCommitIds || [])],
            });
        } catch (error) {
            // Discard the uncommitted counters and let the next poll retry.
            this._lifetimeCounts = null;
            this._recentCommitIds = null;
            throw error;
        }
        this._broadcast({ type: 'lifetime-counts-updated' });
    }

    async recordCommit(projectId, now = nowMs()) {
        const [result] = await this.recordCommitEvents([{ projectId, observedAt: now }]);
        return result?.count || 0;
    }

    async recordCommitEvent(projectId, commitId, observedAt = nowMs()) {
        const [result] = await this.recordCommitEvents([{ projectId, commitId, observedAt }]);
        return result || { count: 0, recorded: false };
    }

    recordCommitEvents(events = []) {
        const run = async () => {
            const execute = () => this._recordCommitEventsLocked(events);
            if (typeof navigator !== 'undefined' && navigator.locks?.request) {
                return navigator.locks.request(`claudeville-lifetime-counts:${this.dbName}`, execute);
            }
            return execute();
        };
        const pending = this._lifetimeWriteTail.then(run, run);
        this._lifetimeWriteTail = pending.then(() => undefined, () => undefined);
        return pending;
    }

    async _recordCommitEventsLocked(events = []) {
        this._lifetimeCounts = null;
        this._recentCommitIds = null;
        this._lifetimeCountsLoad = null;
        const counts = await this._loadLifetimeCounts();
        const recentIds = this._recentCommitIds || new Set();
        this._recentCommitIds = recentIds;
        const results = [];
        let changed = false;
        const bootstrapProjects = new Set();
        for (const event of events) {
            const projectKey = String(event?.projectId || '').trim() || 'unknown';
            if (counts.get(projectKey)?.identitySeeded === false) bootstrapProjects.add(projectKey);
        }

        for (const event of events) {
            const projectKey = String(event?.projectId || '').trim() || 'unknown';
            const observedAt = Number.isFinite(Number(event?.observedAt)) ? Number(event.observedAt) : nowMs();
            const commitId = String(event?.commitId || '').trim();
            const identity = commitId ? `${projectKey}\u0000${commitId}` : '';
            const previous = counts.get(projectKey) || {
                commits: 0,
                lastUpdated: 0,
                latestCommitAt: 0,
                latestCommitIds: [],
                identitySeeded: true,
            };
            const latestCommitIds = Array.isArray(previous.latestCommitIds) ? previous.latestCommitIds : [];
            if (bootstrapProjects.has(projectKey)) {
                const nextLatestIds = observedAt > (previous.latestCommitAt || 0)
                    ? (identity ? [identity] : [])
                    : observedAt === (previous.latestCommitAt || 0)
                        ? [...latestCommitIds, ...(identity ? [identity] : [])]
                            .slice(-LATEST_COMMIT_IDS_PER_PROJECT_LIMIT)
                        : latestCommitIds;
                counts.set(projectKey, {
                    ...previous,
                    latestCommitAt: Math.max(previous.latestCommitAt || 0, observedAt),
                    latestCommitIds: nextLatestIds,
                });
                if (identity) recentIds.add(identity);
                results.push({ count: previous.commits, recorded: false, seeded: true });
                changed = true;
                continue;
            }
            if (
                identity
                && (
                    recentIds.has(identity)
                    || (previous.latestCommitAt > 0 && observedAt < previous.latestCommitAt)
                    || (observedAt === previous.latestCommitAt && latestCommitIds.includes(identity))
                )
            ) {
                results.push({ count: previous.commits, recorded: false });
                continue;
            }

            const nextLatestIds = observedAt > (previous.latestCommitAt || 0)
                ? (identity ? [identity] : [])
                : [...latestCommitIds, ...(identity ? [identity] : [])]
                    .slice(-LATEST_COMMIT_IDS_PER_PROJECT_LIMIT);
            const next = {
                commits: previous.commits + 1,
                lastUpdated: nowMs(),
                latestCommitAt: Math.max(previous.latestCommitAt || 0, observedAt),
                latestCommitIds: nextLatestIds,
                identitySeeded: true,
            };
            counts.set(projectKey, next);
            if (identity) recentIds.add(identity);
            results.push({ count: next.commits, recorded: true });
            changed = true;
        }

        for (const projectKey of bootstrapProjects) {
            const entry = counts.get(projectKey);
            if (entry) counts.set(projectKey, { ...entry, identitySeeded: true });
        }

        if (recentIds.size > LIFETIME_COMMIT_ID_LIMIT) {
            this._recentCommitIds = new Set([...recentIds].slice(-LIFETIME_COMMIT_ID_LIMIT));
        }
        if (changed) await this._persistLifetimeCounts();
        return results;
    }

    async getLifetimeCommitCount(projectId) {
        const key = String(projectId || '').trim() || 'unknown';
        const counts = await this._loadLifetimeCounts();
        return counts.get(key)?.commits || 0;
    }

    async getBiography(identityKey) {
        return this.get('biographies', identityKey);
    }

    /**
     * Cursor-paginated read over `biographies` ordered newest `lastSeenAt`
     * first (IDB `'prev'` order: `lastSeenAt DESC, identityKey DESC`).
     * Skips non-durable rows inside the cursor when `durableOnly` is true
     * and stops as soon as `limit + 1` matching rows are seen.
     */
    async readBiographiesPage({ limit = 40, cursor = null, durableOnly = true } = {}) {
        const pageLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 40)));
        const hasCursor = cursor !== null
            && cursor !== undefined
            && typeof cursor === 'object'
            && Number.isFinite(Number(cursor.lastSeenAt))
            && typeof cursor.identityKey === 'string'
            && cursor.identityKey.length > 0;
        const cursorLastSeenAt = hasCursor ? Number(cursor.lastSeenAt) : null;
        const cursorIdentityKey = hasCursor ? cursor.identityKey : null;

        await this.open();
        const collected = [];
        let lastEntryCursor = null;
        let hasMore = false;
        let scanBoundary = hasCursor
            ? { lastSeenAt: cursorLastSeenAt, identityKey: cursorIdentityKey }
            : null;

        // Batched IDB 3.0 `getAllRecords({ direction: 'prev' })` avoids
        // per-row IPC round-trips that stall behind a live WebGPU/Canvas rAF
        // loop. Falls back to `openCursor('prev')` + `continuePrimaryKey` when
        // unavailable or when a full batch sits on one identical `lastSeenAt`.
        let needCursorFallback = true;
        {
            const tx = this.db.transaction('biographies', 'readonly');
            const store = tx.objectStore('biographies');
            const hasIndex = store.indexNames.contains('lastSeenAt');
            const source = hasIndex ? store.index('lastSeenAt') : store;
            if (hasIndex && typeof source.getAllRecords === 'function') {
                needCursorFallback = false;
                await new Promise((resolve, reject) => {
                    let batchSize = Math.min(512, Math.max(pageLimit * 4, 256));
                    const nextBatch = () => {
                        const options = { count: batchSize, direction: 'prev' };
                        if (scanBoundary) {
                            options.query = IDBKeyRange.upperBound(scanBoundary.lastSeenAt, false);
                        }
                        const request = source.getAllRecords(options);
                        request.onerror = () => reject(request.error);
                        request.onsuccess = () => {
                            const batch = request.result;
                            if (!Array.isArray(batch) || batch.length === 0) {
                                resolve();
                                return;
                            }
                            for (const entry of batch) {
                                const key = entry?.key;
                                if (typeof key !== 'number' || !Number.isFinite(key)) continue;
                                const record = entry.value;
                                const primaryKey = String(entry.primaryKey ?? record?.identityKey ?? '');
                                if (scanBoundary) {
                                    if (key > scanBoundary.lastSeenAt) continue;
                                    if (key === scanBoundary.lastSeenAt && primaryKey >= scanBoundary.identityKey) continue;
                                }
                                if (durableOnly && !isDurableBiographyKey(primaryKey)) continue;
                                if (collected.length < pageLimit) {
                                    collected.push(record);
                                    lastEntryCursor = { lastSeenAt: key, identityKey: primaryKey };
                                } else {
                                    hasMore = true;
                                    resolve();
                                    return;
                                }
                            }
                            if (batch.length < batchSize) {
                                resolve();
                                return;
                            }
                            const lastBatchEntry = batch[batch.length - 1];
                            const lastKey = lastBatchEntry?.key;
                            const lastPk = String(lastBatchEntry?.primaryKey ?? lastBatchEntry?.value?.identityKey ?? '');
                            if (typeof lastKey !== 'number' || !Number.isFinite(lastKey)) {
                                needCursorFallback = true;
                                resolve();
                                return;
                            }
                            const sameTimestamp = Boolean(scanBoundary && lastKey === scanBoundary.lastSeenAt);
                            if (!sameTimestamp || lastPk < scanBoundary.identityKey) {
                                scanBoundary = { lastSeenAt: lastKey, identityKey: lastPk };
                            }
                            if (sameTimestamp) {
                                needCursorFallback = true;
                                resolve();
                                return;
                            }
                            batchSize = Math.min(2048, batchSize * 2);
                            nextBatch();
                        };
                    };
                    nextBatch();
                });
            }
        }

        if (needCursorFallback && !hasMore) {
            const tx = this.db.transaction('biographies', 'readonly');
            const store = tx.objectStore('biographies');
            const hasIndex = store.indexNames.contains('lastSeenAt');

            if (hasIndex) {
                const source = store.index('lastSeenAt');
                const range = scanBoundary
                    ? IDBKeyRange.upperBound(scanBoundary.lastSeenAt, false)
                    : null;
                let jumpedPrimary = false;

                await new Promise((resolve, reject) => {
                    const request = source.openCursor(range, 'prev');
                    request.onerror = () => reject(request.error);
                    request.onsuccess = () => {
                        const cur = request.result;
                        if (!cur) {
                            resolve();
                            return;
                        }
                        const record = cur.value;
                        const primaryKey = String(cur.primaryKey ?? record?.identityKey ?? '');

                        if (typeof cur.key !== 'number' || !Number.isFinite(cur.key)) {
                            cur.continue();
                            return;
                        }
                        if (scanBoundary) {
                            if (cur.key > scanBoundary.lastSeenAt) {
                                cur.continue();
                                return;
                            }
                            if (cur.key === scanBoundary.lastSeenAt && primaryKey >= scanBoundary.identityKey) {
                                if (
                                    !jumpedPrimary
                                    && primaryKey > scanBoundary.identityKey
                                    && typeof cur.continuePrimaryKey === 'function'
                                ) {
                                    jumpedPrimary = true;
                                    try {
                                        cur.continuePrimaryKey(scanBoundary.lastSeenAt, scanBoundary.identityKey);
                                        return;
                                    } catch {
                                        // Fall through to sequential continue on non-standard shims.
                                    }
                                }
                                cur.continue();
                                return;
                            }
                        }

                        if (durableOnly && !isDurableBiographyKey(primaryKey)) {
                            cur.continue();
                            return;
                        }

                        if (collected.length < pageLimit) {
                            collected.push(record);
                            lastEntryCursor = {
                                lastSeenAt: cur.key,
                                identityKey: primaryKey,
                            };
                            cur.continue();
                            return;
                        }

                        hasMore = true;
                        resolve();
                    };
                });
            } else {
                const allRows = typeof store.getAll === 'function'
                    ? await requestToPromise(store.getAll())
                    : await new Promise((resolve, reject) => {
                        const rows = [];
                        const request = store.openCursor(null, 'prev');
                        request.onerror = () => reject(request.error);
                        request.onsuccess = () => {
                            const cur = request.result;
                            if (!cur) {
                                resolve(rows);
                                return;
                            }
                            rows.push(cur.value);
                            cur.continue();
                        };
                    });

                const matched = [];
                for (const record of Array.isArray(allRows) ? allRows : []) {
                    const lastSeenAt = record?.lastSeenAt;
                    if (typeof lastSeenAt !== 'number' || !Number.isFinite(lastSeenAt)) continue;
                    const primaryKey = String(record?.identityKey ?? '');
                    if (durableOnly && !isDurableBiographyKey(primaryKey)) continue;
                    if (scanBoundary) {
                        if (lastSeenAt > scanBoundary.lastSeenAt) continue;
                        if (lastSeenAt === scanBoundary.lastSeenAt && primaryKey >= scanBoundary.identityKey) continue;
                    }
                    matched.push({ record, lastSeenAt, identityKey: primaryKey });
                }

                matched.sort((a, b) => {
                    if (a.lastSeenAt !== b.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
                    if (a.identityKey === b.identityKey) return 0;
                    return a.identityKey < b.identityKey ? 1 : -1;
                });

                const remaining = pageLimit - collected.length;
                const slice = matched.slice(0, remaining + 1);
                for (const entry of slice) {
                    if (collected.length < pageLimit) {
                        collected.push(entry.record);
                        lastEntryCursor = {
                            lastSeenAt: entry.lastSeenAt,
                            identityKey: entry.identityKey,
                        };
                    } else {
                        hasMore = true;
                        break;
                    }
                }
            }
        }

        return {
            records: collected,
            nextCursor: hasMore ? lastEntryCursor : null,
            hasMore,
        };
    }

    /** One atomic dirty snapshot; followers are notified only after commit. */
    async putBiographies(records = []) {
        await this.bulkPut('biographies', records);
        for (const record of records) {
            this._broadcast({
                type: 'biography-updated',
                identityKey: record.identityKey,
                schemaVersion: record.schemaVersion,
            });
        }
        return records.length;
    }

    /** Founding record: `{ identityKey, name, foundedAt }` or null. */
    async getFounding() {
        return this.getMeta(FOUNDING_META_KEY, null);
    }

    /**
     * Persist the village founding record exactly once. Later calls
     * return the original record unchanged.
     */
    async recordFounding(record) {
        return this.updateMeta(FOUNDING_META_KEY, existing => existing || record);
    }

    async getAffinity(pairKey) {
        return this.get('affinities', pairKey);
    }

    /** Read evicted pairs in one transaction before merging new interactions. */
    async getAffinities(keys) {
        await this.open();
        const tx = this.db.transaction('affinities', 'readonly');
        const store = tx.objectStore('affinities');
        return Promise.all(keys.map(key => requestToPromise(store.get(key))));
    }

    async getAllAffinities({ since = null, limit = Infinity } = {}) {
        if (Number.isFinite(since)) {
            return this.queryRange('affinities', {
                index: 'lastInteractionAt',
                lower: since,
                direction: 'prev',
                limit,
            });
        }
        if (Number.isFinite(limit)) {
            return this.queryRange('affinities', {
                index: 'lastInteractionAt',
                direction: 'prev',
                limit,
            });
        }
        await this.open();
        const tx = this.db.transaction('affinities', 'readonly');
        return requestToPromise(tx.objectStore('affinities').getAll());
    }

    /** One atomic dirty snapshot; followers are notified only after commit. */
    async putAffinities(records = []) {
        await this.bulkPut('affinities', records);
        for (const record of records) {
            this._broadcast({
                type: 'affinity-updated',
                pairKey: record.pairKey,
                schemaVersion: record.schemaVersion,
            });
        }
        return records.length;
    }

    // Claim the writer and update the sample in one transaction, even when tabs wake together.
    async _writeMetaSample(key, update) {
        let value = null;
        await this._write('meta', meta => {
            const lease = meta.get(META_LEASE_KEY);
            lease.onsuccess = () => {
                const current = lease.result;
                const ts = nowMs();
                if (current?.token !== this._metaLeaseToken && current?.expiresAt > ts) return;
                const row = meta.get(key);
                row.onsuccess = () => {
                    value = update(row.result?.value);
                    meta.put({ key, value, ts });
                    meta.put({ key: META_LEASE_KEY, token: this._metaLeaseToken, expiresAt: ts + COVERAGE_WRITE_INTERVAL_MS + DEFAULT_LEASE_TTL_MS });
                };
            };
        });
        return value;
    }

    async releaseMetaLease() {
        if (!this.db) return;
        await this._write('meta', meta => {
            const lease = meta.get(META_LEASE_KEY);
            lease.onsuccess = () => {
                if (lease.result?.token === this._metaLeaseToken) meta.delete(META_LEASE_KEY);
            };
        });
    }

    acquireCaptureLease({ ttlMs = DEFAULT_LEASE_TTL_MS } = {}) {
        const lease = new TabWriteLease({
            key: this.captureLeaseKey,
            ttlMs,
            getStorage: () => globalThis.localStorage,
            channel: this.channel,
        });
        const result = lease.acquire();
        return {
            ...result,
            renew: () => result.acquired && lease.renew(),
            release: () => result.acquired && lease.release(),
        };
    }

    _ensureStore(db, tx, name, keyPath, indexes) {
        let store;
        if (db.objectStoreNames.contains(name)) {
            store = tx.objectStore(name);
            if (store.keyPath !== keyPath) {
                throw new Error(`Chronicle store ${name} has an incompatible key path`);
            }
        } else {
            store = db.createObjectStore(name, { keyPath });
        }
        for (const indexName of indexes) {
            if (!store.indexNames.contains(indexName)) store.createIndex(indexName, indexName, { unique: false });
        }
    }

    _range(lower, upper) {
        if (lower != null && upper != null) return IDBKeyRange.bound(lower, upper);
        if (lower != null) return IDBKeyRange.lowerBound(lower);
        if (upper != null) return IDBKeyRange.upperBound(upper);
        return null;
    }
}

export {
    DB_VERSION,
    CHRONICLE_OPEN_TIMEOUT_MS,
    EVENT_RETENTION_DAYS,
    EVENT_RETENTION_MAX_ROWS,
    BIOGRAPHY_RETENTION_MAX_ROWS,
    LIFETIME_COMMIT_ID_LIMIT,
    PRUNE_CHUNK_KEYS,
};
