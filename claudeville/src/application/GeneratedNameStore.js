import { AgentBiography } from '../domain/value-objects/AgentBiography.js';

const LEGACY_GENERATED_NAMES_STORAGE_KEY = 'claudeville.generatedAgentNames.v1';
const GENERATED_NAME_STORAGE_PREFIX = 'claudeville.generatedAgentName.v2:';
// EN-2 (r2) — the stored rows are bounded and evicted by use, not write
// order: each row is `{"n": name, "t": lastUsedMs}`, a read or a remember
// refreshes `t` at most once a day, and a prune past the cap drops the
// oldest-unused rows no live roster is reading. The retired round-1
// write-order index is only cleared away.
const GENERATED_NAME_ORDER_STORAGE_KEY = 'claudeville.generatedAgentName.order.v2';
// EN-2 — the generated-name cache is bounded: at the cap, the identity least
// recently touched (a read or a write refreshes recency) leaves the Map, and
// the stored set keeps the same cap.
const GENERATED_NAME_CACHE_LIMIT = 512;
// A read or a remember refreshes a row's `t` at most this often, so roster
// updates do not rewrite storage constantly.
const GENERATED_NAME_REFRESH_MS = 24 * 60 * 60 * 1000;

// A stored row is `{"n": name, "t": lastUsedMs}`; a plain string row
// predates the timestamp and reads as never used.
function parseStoredNameRow(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            if (typeof parsed.n !== 'string') return null;
            return { name: parsed.n, lastUsedMs: Number.isFinite(parsed.t) ? parsed.t : 0 };
        }
    } catch {
        // A plain name that is not valid JSON is a legacy row.
    }
    return { name: raw, lastUsedMs: 0 };
}

// Stores in the same document share writes immediately. Other documents
// notify us through one per-window ref-counted listener that detaches on app
// teardown and never retains a manager or its world.
const storageIndexes = new WeakMap();
const activeStorageStoresByWindow = new WeakMap();

function attachStorageListener(store) {
    if (store._disposed) return;
    const win = globalThis.window;
    if (!win || typeof win.addEventListener !== 'function') return;
    if (store._storageWindow === win) return;
    if (store._storageWindow) detachStorageListener(store);
    let set = activeStorageStoresByWindow.get(win);
    if (!set) {
        set = new Set();
        activeStorageStoresByWindow.set(win, set);
    }
    const wasEmpty = set.size === 0;
    set.add(store);
    store._storageWindow = win;
    if (wasEmpty) win.addEventListener('storage', syncStoredName);
}

function detachStorageListener(store) {
    const win = store._storageWindow;
    if (!win) return;
    store._storageWindow = null;
    const set = activeStorageStoresByWindow.get(win);
    if (!set || !set.delete(store)) return;
    if (set.size === 0) {
        activeStorageStoresByWindow.delete(win);
        win.removeEventListener?.('storage', syncStoredName);
        try {
            if (typeof localStorage !== 'undefined') storageIndexes.delete(localStorage);
        } catch {
            // Storage can be unavailable in restricted contexts.
        }
    }
}

function syncStoredName({ storageArea, key, newValue }) {
    const rows = storageIndexes.get(storageArea);
    if (!rows) return;
    if (key === null) {
        rows.clear();
    } else if (key.startsWith(GENERATED_NAME_STORAGE_PREFIX)) {
        const identity = key.slice(GENERATED_NAME_STORAGE_PREFIX.length);
        if (newValue === null) rows.delete(identity);
        else rows.set(identity, parseStoredNameRow(newValue));
    }
}

export class GeneratedNameStore {
    constructor(world, now) {
        this.world = world;
        this._now = now;
        this.names = new Map();
        this._disposed = false;
        this._generatedNamesMigrationDone = false;
        this._legacyNames = null;
        // EN-2 (r3) — the identity keys of the roster batch being ingested,
        // protected from stored-name prunes until the batch completes.
        this._rosterBatchIdentities = null;
        this._initStoredGeneratedNames();
    }

    get rosterBatchIdentities() {
        return this._rosterBatchIdentities;
    }

    set rosterBatchIdentities(identities) {
        // AgentManager closes the batch synchronously. Keep its identities
        // guarded until the single eviction pass has finished.
        if (this._rosterBatchIdentities) this._pruneStoredGeneratedNames();
        this._rosterBatchIdentities = identities;
        // On a cold roster every new resident goes through assign(). Later
        // snapshots can also rename existing agents outside this store.
        this._arrivalNames = identities && this.world.agents.size === 0 ? new Set() : null;
    }

    assign(agent) {
        // Fallback (non-provider) names come from a shared pool; probe past
        // names already held by live agents so busy villages stay distinct.
        // Persist the result under the pre-probe identity as well as the
        // resulting identity, so roster order cannot rename the villager
        // after a restart.
        if (!agent._customName) {
            const initialIdentityKey = AgentBiography.identityKeyFor(agent);
            agent.name = this.lookup(initialIdentityKey)
                || agent.generateName(this._arrivalNames ?? this._usedAgentNames());
            const identityKey = AgentBiography.identityKeyFor(agent);
            this.remember(initialIdentityKey, agent.name);
            if (identityKey !== initialIdentityKey) this.remember(identityKey, agent.name);
        }
        if (this._arrivalNames) {
            const name = String(agent.name || '').trim();
            if (name) this._arrivalNames.add(name);
        }
    }

    _usedAgentNames() {
        const used = new Set();
        for (const agent of this.world.agents.values()) {
            const name = String(agent?.name || '').trim();
            if (name) used.add(name);
        }
        return used;
    }

    _migrateGeneratedNames() {
        if (this._generatedNamesMigrationDone) return;
        try {
            if (typeof localStorage === 'undefined') return;
            const legacy = localStorage.getItem(LEGACY_GENERATED_NAMES_STORAGE_KEY);
            this._generatedNamesMigrationDone = true;
            if (legacy === null) return;
            const parsed = JSON.parse(legacy);
            const entries = new Map(Array.isArray(parsed) ? parsed.filter(entry => (
                Array.isArray(entry)
                && typeof entry[0] === 'string'
                && typeof entry[1] === 'string'
            )) : []);
            this._legacyNames = entries;
            for (const [identityKey, name] of entries) {
                const key = `${GENERATED_NAME_STORAGE_PREFIX}${identityKey}`;
                if (localStorage.getItem(key) === null && !this._storeGeneratedName(identityKey, name)) return;
            }
            // Keep the legacy record if any write failed, so quota-limited
            // profiles never lose names that have not yet been migrated.
            localStorage.removeItem(LEGACY_GENERATED_NAMES_STORAGE_KEY);
            this._legacyNames = null;
        } catch {
            // Storage can be unavailable in private or restricted contexts.
        }
    }

    lookup(identityKey) {
        if (!identityKey) return null;
        const cached = this.names.get(identityKey);
        if (cached != null) {
            // EN-2 (VT-fix-3) — a cache hit refreshes the LRU recency; EN-2
            // (r2) — a read also refreshes the stored row's `t`, throttled.
            this._touchGeneratedName(identityKey, cached);
            this._refreshStoredGeneratedName(identityKey, cached);
            return cached;
        }
        this._migrateGeneratedNames();
        const stored = this._storedName(identityKey);
        // Only a partial migration retains the v1 fallback.
        const name = stored?.name ?? this._legacyNames?.get(identityKey) ?? null;
        const lastUsedMs = stored?.lastUsedMs ?? 0;
        // EN-2 (VT-fix-3) — a stored row joins the cache through the same
        // capped path as a write, so loading persisted identities cannot
        // outgrow the cache.
        this._touchGeneratedName(identityKey, name);
        // EN-2 (r2) — a read is a use: refresh the row's `t` at most once a
        // day, so a recently used resident survives prunes by recency.
        if (name !== null && this._now() - lastUsedMs >= GENERATED_NAME_REFRESH_MS) {
            this._storeGeneratedName(identityKey, name);
        }
        return name;
    }

    remember(identityKey, name) {
        if (!identityKey || !name) return;
        const known = this.names.get(identityKey);
        // EN-2 (VT-fix-3) — re-inserting refreshes recency even when the name
        // is unchanged, so a same-value remember no longer skips the cap.
        this._touchGeneratedName(identityKey, name);
        if (known === name) {
            // EN-2 (r2) — an unchanged remember is still a use of the row.
            this._refreshStoredGeneratedName(identityKey, name);
            return;
        }
        this._storeGeneratedName(identityKey, name);
    }

    // EN-2 — the one insert path for the cache: re-inserting refreshes
    // recency, and every read and write passes through the cap. Eviction
    // leaves the stored row alone: the stored set is bounded and evicted by
    // its own last-used order below, so a row a live roster still reads
    // survives its cache eviction and the name stays stable.
    _touchGeneratedName(identityKey, name) {
        this.names.delete(identityKey);
        this.names.set(identityKey, name);
        while (this.names.size > GENERATED_NAME_CACHE_LIMIT) {
            const [evictedKey] = this.names.keys();
            this.names.delete(evictedKey);
        }
    }

    // Snapshot only generated rows. Even malformed values occupy a slot,
    // and Map insertion order breaks ties between equally old rows.
    _initStoredGeneratedNames() {
        if (this._disposed) return;
        try {
            if (typeof localStorage === 'undefined') return;
            localStorage.removeItem(GENERATED_NAME_ORDER_STORAGE_KEY);
            const rows = new Map();
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key?.startsWith(GENERATED_NAME_STORAGE_PREFIX)) {
                    rows.set(key.slice(GENERATED_NAME_STORAGE_PREFIX.length), parseStoredNameRow(localStorage.getItem(key)));
                }
            }
            storageIndexes.set(localStorage, rows);
            attachStorageListener(this);
            this._pruneStoredGeneratedNames();
        } catch {
            // Storage can be unavailable in private or restricted contexts.
        }
    }

    dispose() {
        this._disposed = true;
        detachStorageListener(this);
        this.names.clear();
        this._rosterBatchIdentities = null;
    }

    _storedName(identityKey) {
        try {
            if (typeof localStorage === 'undefined') return null;
            const rows = storageIndexes.get(localStorage);
            if (rows) return rows.get(identityKey);
            // Restricted storage may allow individual reads but not enumeration.
            return parseStoredNameRow(localStorage.getItem(GENERATED_NAME_STORAGE_PREFIX + identityKey));
        } catch {
            return null;
        }
    }

    // Publish only successful writes. If deferred evictions consumed the
    // remaining quota, release that excess and retry the write once.
    _storeGeneratedName(identityKey, name) {
        if (this._disposed) return false;
        try {
            if (typeof localStorage === 'undefined') return false;
            const key = GENERATED_NAME_STORAGE_PREFIX + identityKey;
            if (!storageIndexes.has(localStorage)) {
                // Do not overwrite an unreadable row. Retry indexing once
                // storage becomes accessible again.
                localStorage.getItem(key);
                this._initStoredGeneratedNames();
            }
            const rows = storageIndexes.get(localStorage);
            const lastUsedMs = this._now();
            const value = JSON.stringify({ n: name, t: lastUsedMs });
            try {
                localStorage.setItem(key, value);
            } catch {
                if (!rows || rows.size <= GENERATED_NAME_CACHE_LIMIT) return false;
                this._pruneStoredGeneratedNames(identityKey);
                localStorage.setItem(key, value);
            }
            rows?.set(identityKey, { name, lastUsedMs });
            if (!this.rosterBatchIdentities) this._pruneStoredGeneratedNames(identityKey);
            return true;
        } catch {
            // Names still persist for the lifetime of this manager in memory.
            return false;
        }
    }

    // Refresh a stale row or restore a missing row from the memory cache.
    _refreshStoredGeneratedName(identityKey, name) {
        if (name == null) return;
        const stored = this._storedName(identityKey);
        if (stored && this._now() - stored.lastUsedMs < GENERATED_NAME_REFRESH_MS) return;
        this._storeGeneratedName(identityKey, stored ? stored.name : name);
    }

    // The identities a live roster can still read: every resident's identity
    // key, the complete roster batch being ingested (EN-2 r3 — a newcomer
    // processed first cannot evict a returning resident later in the same
    // snapshot), and the row just written (a newcomer is named before it
    // joins the world). Prunes spare them while colder rows exist.
    _liveGeneratedNameIdentities(identityKey) {
        const live = new Set(identityKey ? [identityKey] : []);
        for (const identityKey of this.rosterBatchIdentities || []) live.add(identityKey);
        for (const agent of this.world.agents.values()) {
            const identity = AgentBiography.identityKeyFor(agent);
            if (identity) live.add(identity);
        }
        return live;
    }

    // The identity keys a roster batch will read names under, computed the
    // way `_upsertAgent` computes them (before any generated name is asked
    // for), so the whole batch can be protected before the first write.
    rosterIdentityKeys(sessions, teamMembers) {
        const keys = new Set();
        for (const session of Array.isArray(sessions) ? sessions : []) {
            // EN-8 — a malformed entry skips only itself, like ingestion does.
            if (!session || typeof session !== 'object') continue;
            const teamInfo = teamMembers ? teamMembers.get(session.agentId) : null;
            const identityKey = AgentBiography.identityKeyFor({
                id: session.sessionId,
                provider: session.provider || 'claude',
                agentName: teamInfo?.name || session.name || session.agentName || null,
                projectPath: session.project || null,
                agentType: session.agentType || null,
                teamName: teamInfo?.teamName || session.teamName || null,
                subagentKind: typeof session.subagentKind === 'string' ? session.subagentKind.trim().slice(0, 128) : null,
                userNamed: session.userNamed === true,
                parentSessionId: session.parentSessionId || null,
            });
            if (identityKey) keys.add(identityKey);
        }
        return keys;
    }

    // Prefer cold rows, then the oldest protected rows if the entire
    // remaining roster cannot fit. Stable sorting preserves storage order.
    _pruneStoredGeneratedNames(identityKey) {
        try {
            if (typeof localStorage === 'undefined') return;
            const rows = storageIndexes.get(localStorage);
            if (!rows || rows.size <= GENERATED_NAME_CACHE_LIMIT) return;
            const live = this._liveGeneratedNameIdentities(identityKey);
            const byOldest = (a, b) => live.has(a) - live.has(b)
                || (rows.get(a)?.lastUsedMs ?? 0) - (rows.get(b)?.lastUsedMs ?? 0);
            const candidates = [...rows.keys()];
            const excess = rows.size - GENERATED_NAME_CACHE_LIMIT;
            // A standalone write needs only the minimum, not a full sort.
            const victims = excess === 1
                ? [candidates.reduce((oldest, key) => byOldest(key, oldest) < 0 ? key : oldest)]
                : candidates.sort(byOldest).slice(0, excess);
            for (const identity of victims) {
                localStorage.removeItem(GENERATED_NAME_STORAGE_PREFIX + identity);
                rows.delete(identity);
            }
        } catch {
            // Failed removals remain indexed for the next prune.
        }
    }
}
