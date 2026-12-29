import { eventBus } from '../domain/events/DomainEvent.js';
import { EVENTS } from '../domain/events/eventNames.js';
import { AgentBiography } from '../domain/value-objects/AgentBiography.js';
import {
    AFFINITY_HALF_LIFE_MS,
    PairAffinity,
    affinityPairKey,
} from '../domain/value-objects/PairAffinity.js';
import { agentPathAlias, extractRecipientName } from '../domain/services/RecipientResolver.js';
import { isAgentMessageTool } from '../domain/services/ToolIdentity.js';
import { TabWriteLease } from './TabWriteLease.js';

const FLUSH_DEBOUNCE_MS = 3000;
const WRITE_LEASE_KEY = 'claudeville.affinity.writeLease';
const WRITE_LEASE_TTL_MS = 15000;
const AFFINITY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** Pair cache bound for an ordinary village; a swarm raises it once. */
export const AFFINITY_CACHE_LIMIT = 1024;
const AFFINITY_SWARM_CACHE_LIMIT = 4096;
const SWARM_ROSTER_SIZE = 100;
const PENDING_INTERACTIONS_PER_PAIR = 192;
const ROSTER_LIMIT = 1024;
const EVICTION_BATCH = 256;
// A context bucket (project, team, family) links every member to every other
// up to the mesh size. Past it, a resident links to its nearest neighbours in
// arrival order on each side, so pairs grow with N * reach, not N squared.
const MESH_MEMBERS = 50;
const NEIGHBOUR_REACH = 4;
const SWARM_MESH_MEMBERS = NEIGHBOUR_REACH * 2 + 1;
const WARMTH_KINDLED_MS = AFFINITY_HALF_LIFE_MS / 4;

/**
 * A lore-facing decay phase. These labels describe time since the warmth
 * score was last settled, not the score itself: after one 48-hour half-life
 * a bond is cooling, and after two it is a faint trail.
 */
export function affinityWarmthPhase(affinity, now = Date.now()) {
    const updatedAt = Number(affinity?.scoreUpdatedAt || affinity?.lastInteractionAt || 0);
    if (!updatedAt) return 'faint';
    const elapsed = Math.max(0, Number(now) - updatedAt);
    if (elapsed < WARMTH_KINDLED_MS) return 'hearth-warm';
    if (elapsed < AFFINITY_HALF_LIFE_MS) return 'warm';
    if (elapsed < AFFINITY_HALF_LIFE_MS * 2) return 'cooling';
    return 'faint';
}

function interactionTotal(affinity) {
    return (
        Number(affinity?.meetings || 0)
        + Number(affinity?.chats || 0)
        + Number(affinity?.sharedCommits || 0)
    );
}

function isCountableGitEvent(event) {
    if (!event || typeof event !== 'object') return false;
    const type = String(event.type || '').toLowerCase();
    if (!type.includes('commit') && !type.includes('push')) return false;
    if (event.dryRun === true) return false;
    if (event.success === false) return false;
    const status = String(event.status || '').toLowerCase();
    if (status === 'failed' || status === 'rejected') return false;
    return true;
}

function gitEventKey(event) {
    if (event?.id) return compactIdentity(event.id);
    const source = String(event?.commandHash || event?.command || '');
    let hash = 2166136261;
    for (let index = 0; index < source.length; index++) {
        hash ^= source.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return compactIdentity(`${event?.ts || event?.timestamp || 0}:${(hash >>> 0).toString(36)}`);
}

function compactIdentity(value) {
    const text = String(value || '');
    if (text.length <= 160) return text;
    let hash = 2166136261;
    for (let index = 0; index < text.length; index++) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return `${text.slice(0, 80)}:${(hash >>> 0).toString(36)}`;
}

function eventTimestamp(event) {
    const raw = event?.completedAt ?? event?.ts ?? event?.timestamp;
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
    const parsed = Date.parse(String(raw || ''));
    return Number.isFinite(parsed) ? parsed : 0;
}

function chatEventKey(agent, message, index) {
    return compactIdentity([
        'chat',
        agent.id,
        eventTimestamp(message) || `index:${index}`,
        normalizeAlias(message?.recipient),
        String(message?.messageType || 'message'),
        String(message?.summary || ''),
    ].join(':'));
}

// Same result as sorting and joining, without the array: `<` and the default
// sort both compare UTF-16 code units.
function joinPair(a, b) {
    return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/** `affinityPairKey` for identity keys that are already normalized. */
function identityPairKey(a, b) {
    return a && b && a !== b ? joinPair(a, b) : null;
}

function meetingContextSignature(entry) {
    return compactIdentity([
        entry?.identityKey,
        entry?.agent?.parentSessionId,
        entry?.agent?.teamName,
        entry?.agent?.projectPath,
    ].join('|'));
}

function normalizeAlias(value) {
    return String(value || '').trim().toLowerCase();
}

function isDepartedAgent(agent) {
    return agent?.isDeparted === true
        || (agent?.departedAt !== null
            && agent?.departedAt !== undefined
            && Number.isFinite(Number(agent.departedAt)));
}

function isLiveAgent(agent) {
    return Boolean(agent) && !isDepartedAgent(agent);
}

function recipientAliases(agent) {
    return [agent?.name, agent?.agentName, agent?.agentId, agentPathAlias(agent)].map(normalizeAlias);
}

/** Every normalized alias this agent's retained messaging telemetry names. */
function addressedAliases(agent) {
    const aliases = new Set();
    for (const message of agent.sendMessages || []) aliases.add(normalizeAlias(message?.recipient));
    if (isAgentMessageTool(agent.currentTool, agent.currentToolInput)) {
        aliases.add(normalizeAlias(extractRecipientName(agent.currentToolInput || '')));
    }
    aliases.delete('');
    return aliases;
}

function addToBucket(index, key, entry) {
    const bucket = index.get(key);
    if (bucket) bucket.add(entry);
    else index.set(key, new Set([entry]));
}

function removeFromBucket(index, key, entry) {
    const bucket = index.get(key);
    if (bucket?.delete(entry) && !bucket.size) index.delete(key);
}

const byArrival = (a, b) => a.seq - b.seq;

/**
 * pairKey -> PairAffinity in least-recently-used order, plus the pair keys of
 * each identity, so one villager's bonds never need a scan of every pair.
 */
class AffinityCache extends Map {
    byIdentity = new Map();

    set(pairKey, affinity) {
        const previous = this.get(pairKey);
        if (previous !== affinity) {
            if (previous) this._unlink(pairKey, previous);
            addToBucket(this.byIdentity, affinity.identityA, pairKey);
            addToBucket(this.byIdentity, affinity.identityB, pairKey);
        }
        return super.set(pairKey, affinity);
    }

    delete(pairKey) {
        const affinity = this.get(pairKey);
        if (affinity) this._unlink(pairKey, affinity);
        return super.delete(pairKey);
    }

    clear() {
        this.byIdentity.clear();
        super.clear();
    }

    /** Move a pair to the most-recently-used end. */
    touch(pairKey, affinity) {
        super.delete(pairKey);
        super.set(pairKey, affinity);
    }

    _unlink(pairKey, affinity) {
        removeFromBucket(this.byIdentity, affinity.identityA, pairKey);
        removeFromBucket(this.byIdentity, affinity.identityB, pairKey);
    }
}

// Fixed-size revisions, independent of the retained provider history length.
// Length framing distinguishes fields without retaining another telemetry copy.
function revisionWriter() {
    let a = 2166136261;
    let b = 5381;
    let length = 0;
    return {
        add(value) {
            const text = String(value ?? '');
            const framed = `${text.length}:${text}`;
            length += framed.length;
            for (let index = 0; index < framed.length; index++) {
                const code = framed.charCodeAt(index);
                a = Math.imul(a ^ code, 16777619);
                b = Math.imul(b, 33) ^ code;
            }
        },
        value() { return `${length}:${a >>> 0}:${b >>> 0}`; },
    };
}

// Also returns the parsed countable commits, so arrivals and retries can credit
// this resident's history without hashing every command again.
function readTelemetry(agent) {
    const commits = [];
    const chat = revisionWriter();
    const git = revisionWriter();
    (agent.sendMessages || []).forEach((message, index) => {
        chat.add(chatEventKey(agent, message, index));
        chat.add(eventTimestamp(message));
    });
    if (isAgentMessageTool(agent.currentTool, agent.currentToolInput)) {
        chat.add(agent.currentTool);
        chat.add(agent.currentToolInput);
    }
    for (const event of agent.gitEvents || []) {
        if (!isCountableGitEvent(event)) continue;
        const key = gitEventKey(event);
        const at = eventTimestamp(event);
        git.add(key);
        git.add(at);
        commits.push({ id: `git:${key}`, at });
    }
    return { chat: chat.value(), git: git.value(), commits };
}

/**
 * Accumulates per-pair affinity (meetings, chats, shared commits, last
 * interaction, decaying warmth score) across restarts, persisted through
 * the ChronicleStore `affinities` object store. Pairs are keyed by the
 * same biography identity keys as `AgentBiographyService`, so affinity
 * survives session churn.
 *
 * Interaction signals, all derived from domain `agent:*` events:
 * - meeting: two live agents share context (same project, same team, or
 *   parent/child link), counted once per session pair.
 * - chat: a `SendMessage` tool call whose recipient alias resolves to
 *   another live agent.
 * - sharedCommit: a countable commit/push git event, credited to the
 *   other live agents in the same project.
 *
 * Residents are indexed by context (project, team, family), by alias and by
 * the aliases they address, so an observation only visits residents it can
 * affect. Small contexts pair everyone; crowded ones pair each resident with
 * its nearest neighbours in arrival order. Direct parent/child links always pair.
 *
 * Fixed-size per-resident telemetry revisions skip unrelated updates.
 * Membership/alias changes revisit affected senders so late recipients and
 * returning project peers still consume retained telemetry. Failed git pair
 * admissions remain pending until a flush frees cache capacity; each later
 * observation then retries one pending resident, so a crowded repo whose
 * pairs outnumber the cache settles over several flushes, never in one burst.
 * Dirty snapshots commit atomically before per-pair follower invalidations.
 *
 * Emits `affinity:changed` on the event bus (`{ pairKey, affinity, kind }`)
 * whenever a pair record changes; cross-tab consumers get
 * `affinity-updated` messages on the chronicle BroadcastChannel via
 * `ChronicleStore.putAffinities`. Only the tab holding the write lease
 * accumulates, so multiple open tabs do not double-count.
 */
export class RelationshipAffinityService {
    constructor({ store = null } = {}) {
        this.store = store;
        this._writeLease = new TabWriteLease({
            key: WRITE_LEASE_KEY + (store?.storageNamespace || ''),
            ttlMs: WRITE_LEASE_TTL_MS,
            getStorage: () => globalThis.localStorage,
            failOpen: true,
        });
        this._affinities = new AffinityCache(); // pairKey -> PairAffinity
        this._cacheLimit = AFFINITY_CACHE_LIMIT;
        this._evictable = new Set(); // clean pair keys queued for eviction, oldest first
        this._nextRetentionSweepAt = 0;
        this._roster = new Map(); // agent.id -> resident telemetry + observation baseline
        this._nextSeq = 0;
        this._contexts = new Map(); // context key -> Set of live roster entries
        this._aliases = new Map(); // alias -> Set of live roster entries
        this._addressers = new Map(); // alias -> Set of roster entries messaging it
        this._metSessionPairs = new Set();
        this._departedSessions = new Set(); // agent ids whose met pairs await one sweep
        this._refusedMeetings = new Set(); // entries whose meetings met a full cache
        this._pendingGit = new Set(); // roster IDs whose pair admission must retry
        this._dirty = new Set();
        this._partialCache = Boolean(store);
        this._pendingInteractions = new Map();
        this._flushing = new Set();
        this._flushTimer = null;
        this._flushTail = Promise.resolve();
        this._stopPromise = null;
        this._accepting = false;
        this._ready = Promise.resolve();
        // Store-less instances are also used by pure signal tests and helper
        // callers that exercise pair mutation directly; those have no preload
        // gate to wait for.
        this._readyState = store ? 'idle' : 'ready';
        this._unsubscribers = [];
        this._channelListener = null;
        this._capacityDrops = 0;
        // Set when a full cache holds no clean (persisted) pair to evict; only
        // a flush or prune can free one, so admissions refuse in O(1) until then.
        this._saturated = false;
    }

    start() {
        if (!this.store || this._accepting || this._stopPromise) return this;
        this._accepting = true;
        this._readyState = 'loading';
        this._ready = this._preload()
            .then(() => {
                this._readyState = 'ready';
                if (!this._accepting) return;
                this._replayRoster();
                eventBus.emit(EVENTS.AFFINITY_READY, { service: this });
            })
            .catch((err) => {
                // _preload currently degrades internally, but keep the ready
                // gate finite if a future store adapter rejects unexpectedly.
                this._readyState = 'ready';
                if (this._accepting) {
                    console.warn('[RelationshipAffinityService] preload degraded:', err?.message || err);
                    this._replayRoster();
                    eventBus.emit(EVENTS.AFFINITY_READY, { service: this });
                }
            });
        const seen = (agent) => {
            // Do not attach a continuation for every polling update. While a
            // blocked IndexedDB upgrade is pending, retain only the latest
            // bounded roster entry and replay it once when preload settles.
            this._handleAgentSeen(agent);
        };
        this._unsubscribers.push(eventBus.on(EVENTS.AGENT_ADDED, seen));
        this._unsubscribers.push(eventBus.on(EVENTS.AGENT_UPDATED, seen));
        this._unsubscribers.push(eventBus.on(EVENTS.AGENT_REMOVED, (agent) => this._handleAgentRemoved(agent)));
        if (this.store.channel?.addEventListener) {
            this._channelListener = (event) => {
                if (event.data?.type !== 'affinity-updated') return;
                // Another tab wrote this pair; refresh the cached record so
                // follower-tab reads (and renderers) stay current.
                const writer = this._writeLease?.holds ? this._writeLease.holds() : this._holdsWriteLease();
                if (!writer) this._refreshFromStore(event.data.pairKey);
            };
            this.store.channel.addEventListener('message', this._channelListener);
        }
        return this;
    }

    stop() {
        if (this._stopPromise) return this._stopPromise;
        this._accepting = false;
        for (const unsubscribe of this._unsubscribers) unsubscribe();
        this._unsubscribers = [];
        if (this._channelListener && this.store?.channel?.removeEventListener) {
            this.store.channel.removeEventListener('message', this._channelListener);
        }
        this._channelListener = null;
        if (this._flushTimer) {
            clearTimeout(this._flushTimer);
            this._flushTimer = null;
        }
        this._stopPromise = (async () => {
            try {
                await this._ready.catch(() => {});
                await this.flush();
                await this._flushTail;
            } finally {
                this._releaseWriteLease();
                this._affinities.clear();
                this._evictable.clear();
                this._roster.clear();
                this._contexts.clear();
                this._aliases.clear();
                this._addressers.clear();
                this._metSessionPairs.clear();
                this._departedSessions.clear();
                this._refusedMeetings.clear();
                this._pendingGit.clear();
                this._dirty.clear();
                this._pendingInteractions.clear();
                this._flushing.clear();
                this._saturated = false;
                this._readyState = 'stopped';
            }
        })();
        return this._stopPromise;
    }

    /**
     * Read access for renderers (proximity preference, chat frequency).
     * The Map is live; treat it as read-only.
     */
    getSnapshot() {
        return this._affinities;
    }

    getAffinity(identityKeyA, identityKeyB) {
        const pairKey = affinityPairKey(identityKeyA, identityKeyB);
        const affinity = pairKey ? this._affinities.get(pairKey) || null : null;
        if (affinity) this._touchAffinity(pairKey);
        return affinity;
    }

    /**
     * Ranked relationship summaries for one persistent biography identity.
     * Lifetime counters remain exact while tier and warmth are evaluated at
     * read time, so UI consumers never need to understand the decay formula.
     */
    collaboratorsFor(identityKey, now = Date.now()) {
        const key = String(identityKey || '').trim();
        if (!key) return [];
        const tierRank = { allies: 0, acquaintances: 1, strangers: 2 };
        const collaborators = [];
        for (const pairKey of this._affinities.byIdentity.get(key) || []) {
            const affinity = this._affinities.get(pairKey);
            if (!affinity || interactionTotal(affinity) <= 0) continue;
            const otherIdentity = affinity.otherIdentity(key);
            if (!otherIdentity) continue;
            collaborators.push({
                identityKey: otherIdentity,
                tier: affinity.tier(now),
                warmth: affinityWarmthPhase(affinity, now),
                score: affinity.decayedScore(now),
                meetings: Number(affinity.meetings) || 0,
                chats: Number(affinity.chats) || 0,
                sharedCommits: Number(affinity.sharedCommits) || 0,
                firstMetAt: Number(affinity.firstMetAt) || 0,
                lastInteractionAt: Number(affinity.lastInteractionAt) || 0,
            });
        }
        return collaborators.sort((a, b) => (
            (tierRank[a.tier] - tierRank[b.tier])
            || (b.score - a.score)
            || (b.sharedCommits - a.sharedCommits)
            || (b.lastInteractionAt - a.lastInteractionAt)
            || a.identityKey.localeCompare(b.identityKey)
        ));
    }

    /**
     * Decayed warmth between two villagers; 0 for strangers/unknown. Each side
     * is an agent, a live agent id or a biography identity key.
     */
    affinityBetween(agentA, agentB, now = Date.now()) {
        return this._peekPair(agentA, agentB)?.decayedScore(now) || 0;
    }

    /**
     * Whether two villagers are allies: the same answer as looking for an
     * 'allies' row in `collaboratorsFor`, from one keyed lookup. Accepts the
     * same arguments as `affinityBetween`.
     */
    isAllies(agentA, agentB, now = Date.now()) {
        const affinity = this._peekPair(agentA, agentB);
        return Boolean(affinity) && interactionTotal(affinity) > 0 && affinity.tier(now) === 'allies';
    }

    // Per-frame reads: no LRU touch, so callers may be iterating getSnapshot().
    _peekPair(a, b) {
        const pairKey = identityPairKey(this._identityOf(a), this._identityOf(b));
        return pairKey ? this._affinities.get(pairKey) || null : null;
    }

    _identityOf(villager) {
        if (typeof villager !== 'string') return AgentBiography.identityKeyFor(villager);
        return this._roster.get(villager)?.identityKey || villager;
    }

    flush() {
        const run = this._flushTail.then(() => this._flushDirty());
        this._flushTail = run.catch(() => {});
        return run;
    }

    async _flushDirty() {
        if (!this.store || !this._dirty.size) return;
        const keys = [...this._dirty];
        this._dirty.clear();
        for (const pairKey of keys) this._flushing.add(pairKey);
        try {
            const missing = keys.filter(key => this._pendingInteractions.has(key));
            if (missing.length) await this._mergeMissingPairs(missing);
            const records = keys.map(key => this._affinities.get(key))
                .filter(Boolean).map(affinity => affinity.toRecord());
            if (records.length && this._holdsWriteLease()) await this.store.putAffinities(records);
        } catch (err) {
            for (const pairKey of keys) this._dirty.add(pairKey);
            console.warn('[RelationshipAffinityService] flush failed:', err?.message || err);
        } finally {
            for (const pairKey of keys) this._flushing.delete(pairKey);
        }
        this._pruneAffinityCache();
    }

    // Once the preload is incomplete, a miss can be a lifelong friendship.
    // Keep live signals synchronous, then replay them against the durable
    // dedupe window before writing. A failed read leaves the batch retryable.
    async _mergeMissingPairs(keys) {
        const rows = typeof this.store.getAffinities === 'function'
            ? await this.store.getAffinities(keys)
            : await Promise.all(keys.map(key => this.store.getAffinity(key)));
        for (const [index, key] of keys.entries()) {
            const affinity = PairAffinity.fromRecord(rows[index]);
            if (affinity) {
                for (const { kind, at, id, baseline } of this._pendingInteractions.get(key)) {
                    if (baseline || affinity.schemaVersion < 2) {
                        affinity.rememberInteraction(id);
                        affinity.schemaVersion = 2;
                    } else {
                        affinity.recordInteraction(kind, at, id);
                    }
                }
                this._affinities.set(key, affinity);
            }
            this._pendingInteractions.delete(key);
        }
    }

    _handleAgentSeen(agent) {
        if (!this._accepting || !agent?.id) return;
        const observation = this._rememberAgent(agent);
        if (!observation || this._readyState !== 'ready') return;
        this._processAgentSeen(observation.entry, observation.firstObservation);
    }

    _rememberAgent(agent) {
        if (!this._accepting || !agent?.id) return null;
        let entry = this._roster.get(agent.id);
        if (!entry) {
            if (this._departedSessions.has(agent.id)) this._forgetDepartedMeetings();
            if (this._roster.size >= ROSTER_LIMIT) {
                const departedId = [...this._roster.values()]
                    .find(candidate => isDepartedAgent(candidate.agent))?.agent?.id;
                if (!departedId) return null;
                this._forgetResident(departedId);
            }
            entry = {
                agent,
                seq: this._nextSeq++, // roster order
                identityKey: null,
                contextKeys: [],
                aliasKeys: [],
                addressed: new Set(),
                addressedRevision: null,
                commits: [],
                meetingContextSignature: null,
                observedAt: Date.now(),
                countedChatKeys: new Set(),
                lastChatSignature: null,
                observed: false,
                recipientContext: null,
                chatRevision: null,
                gitRevision: null,
            };
            this._roster.set(agent.id, entry);
            if (this._roster.size > SWARM_ROSTER_SIZE) this._admitSwarm();
        }
        entry.agent = agent;
        entry.identityKey = AgentBiography.identityKeyFor(agent);
        this._indexResident(entry);
        return { entry, firstObservation: !entry.observed };
    }

    // The larger bound is kept for the session, so a roster hovering around
    // the threshold cannot evict and re-read the same pairs in a loop.
    _admitSwarm() {
        if (this._cacheLimit >= AFFINITY_SWARM_CACHE_LIMIT) return;
        this._cacheLimit = AFFINITY_SWARM_CACHE_LIMIT;
        this._saturated = false;
        if (!this._refusedMeetings.size || !this._holdsWriteLease()) return;
        const refused = [...this._refusedMeetings];
        this._refusedMeetings.clear();
        for (const entry of refused) this._recordMeetings(entry);
    }

    _forgetResident(agentId) {
        const entry = this._roster.get(agentId);
        if (!entry) return;
        this._roster.delete(agentId);
        this._pendingGit.delete(agentId);
        this._refusedMeetings.delete(entry);
        this._reindex(entry, 'contextKeys', this._contexts, []);
        this._reindex(entry, 'aliasKeys', this._aliases, []);
        for (const alias of entry.addressed) removeFromBucket(this._addressers, alias, entry);
    }

    _indexResident(entry) {
        const { agent } = entry;
        const indexed = Boolean(entry.identityKey) && isLiveAgent(agent);
        // Tightest context first: a family outranks a team, a team a project.
        const contextKeys = indexed ? [
            agent.parentSessionId && `family:${agent.parentSessionId}`,
            agent.teamName && `team:${agent.teamName}`,
            agent.projectPath && `project:${agent.projectPath}`,
        ].filter(Boolean) : [];
        this._reindex(entry, 'contextKeys', this._contexts, contextKeys);
        this._reindex(entry, 'aliasKeys', this._aliases, indexed
            ? [...new Set(recipientAliases(agent))].filter(Boolean) : []);
    }

    _reindex(entry, field, index, keys) {
        const previous = entry[field];
        if (previous.length === keys.length && previous.every((key, at) => key === keys[at])) return;
        for (const key of previous) if (!keys.includes(key)) removeFromBucket(index, key, entry);
        for (const key of keys) if (!previous.includes(key)) addToBucket(index, key, entry);
        entry[field] = keys;
    }

    _indexAddressed(entry, chatRevision) {
        if (entry.addressedRevision === chatRevision) return;
        entry.addressedRevision = chatRevision;
        const next = addressedAliases(entry.agent);
        for (const alias of entry.addressed) if (!next.has(alias)) removeFromBucket(this._addressers, alias, entry);
        for (const alias of next) if (!entry.addressed.has(alias)) addToBucket(this._addressers, alias, entry);
        entry.addressed = next;
    }

    /** The residents one context pairs `entry` with; bounded in a crowd. */
    _contextPeers(entry, contextKey) {
        const bucket = this._contexts.get(contextKey);
        if (!bucket) return [];
        const eligible = other => other !== entry
            && other.identityKey !== entry.identityKey && isLiveAgent(other.agent);
        const mesh = this._roster.size > SWARM_ROSTER_SIZE ? SWARM_MESH_MEMBERS : MESH_MEMBERS;
        if (bucket.size <= mesh) return [...bucket].filter(eligible);
        const members = [...bucket];
        const at = members.indexOf(entry);
        const peers = [];
        for (const step of [-1, 1]) {
            let found = 0;
            for (let index = at + step; found < NEIGHBOUR_REACH && members[index]; index += step) {
                if (!eligible(members[index])) continue;
                peers.push(members[index]);
                found++;
            }
        }
        return peers;
    }

    /** Everyone `entry` meets: its contexts plus its own parent and children. */
    _meetingPeers(entry) {
        const { id, parentSessionId } = entry.agent;
        const peers = new Set(this._contexts.get(`family:${id}`));
        const parent = parentSessionId && this._roster.get(parentSessionId);
        if (parent) peers.add(parent);
        for (const contextKey of entry.contextKeys) {
            for (const peer of this._contextPeers(entry, contextKey)) peers.add(peer);
        }
        peers.delete(entry);
        return peers;
    }

    _processAgentSeen(entry, firstObservation = false, primeRoster = false) {
        if (!entry) return;
        entry.observed = true;
        if (!isLiveAgent(entry.agent)) {
            // Return is a membership change even when aliases/project did not
            // change while the resident was departed.
            entry.recipientContext = null;
            entry.chatRevision = null;
            entry.gitRevision = null;
            this._pendingGit.delete(entry.agent.id);
            return;
        }
        if (!entry.identityKey) return;
        const nextMeetingContext = meetingContextSignature(entry);
        const contextChanged = firstObservation || entry.meetingContextSignature !== nextMeetingContext;
        const previous = entry.recipientContext;
        const aliases = recipientAliases(entry.agent);
        const recipientChanged = !previous
            || previous.identityKey !== entry.identityKey
            || aliases.some((alias, index) => alias !== previous.aliases[index]);
        const projectChanged = !previous
            || previous.identityKey !== entry.identityKey
            || previous.project !== entry.agent.projectPath;
        const revisions = readTelemetry(entry.agent);
        entry.commits = revisions.commits;
        this._indexAddressed(entry, revisions.chat);
        const chatChanged = firstObservation || revisions.chat !== entry.chatRevision;
        // A refused resident keeps a null git revision; asking again before a
        // flush frees capacity would only be refused again.
        const gitRefused = this._saturated && this._pendingGit.has(entry.agent.id);
        const gitChanged = !gitRefused
            && (firstObservation || projectChanged || revisions.git !== entry.gitRevision);
        // Pending git admissions retry only once capacity may have been freed.
        const retryGit = this._pendingGit.size > 0 && !this._saturated;
        if (!contextChanged && !recipientChanged && !chatChanged && !gitChanged && !retryGit && !primeRoster) return;
        if (!this._holdsWriteLease()) return;
        if (contextChanged) {
            entry.meetingContextSignature = nextMeetingContext;
            this._recordMeetings(entry);
        }
        entry.recipientContext = { identityKey: entry.identityKey, aliases, project: entry.agent.projectPath };
        entry.chatRevision = revisions.chat;
        entry.gitRevision = gitRefused ? null : revisions.git;
        if (primeRoster) {
            // Preload retains the whole roster before observing its first
            // resident. Prime it once in the original roster order: other
            // senders are not first-observation baselines in this pass.
            for (const sender of this._roster.values()) {
                if (!isLiveAgent(sender.agent)) continue;
                const revision = sender === entry ? revisions : readTelemetry(sender.agent);
                sender.commits = revision.commits;
                this._indexAddressed(sender, revision.chat);
                this._recordChats(sender, sender === entry && firstObservation);
                const admitted = this._recordSharedCommits(sender, sender === entry && firstObservation);
                sender.chatRevision = revision.chat;
                sender.gitRevision = admitted ? revision.git : null;
            }
            return;
        }
        if (!recipientChanged && !projectChanged && !retryGit) {
            if (chatChanged) this._recordChats(entry, firstObservation);
            if (gitChanged && !this._recordSharedCommits(entry, firstObservation)) entry.gitRevision = null;
            return;
        }

        // Membership/identity changes replay only senders addressing the affected
        // aliases and commits in the affected project, against the arriving peer.
        // Roster order and chat-before-git preserve admission and baseline order.
        const affectedAliases = new Set([...aliases, ...(previous?.aliases || [])].filter(Boolean));
        const affected = new Set([entry]);
        const addressers = new Set();
        if (recipientChanged) {
            for (const alias of affectedAliases) {
                for (const sender of this._addressers.get(alias) || []) {
                    addressers.add(sender);
                    affected.add(sender);
                }
            }
        }
        const projectPeers = new Set(projectChanged && entry.agent.projectPath
            ? this._contextPeers(entry, `project:${entry.agent.projectPath}`) : []);
        for (const sender of projectPeers) affected.add(sender);
        // One pending resident retries per observation, whoever it is.
        let retry = null;
        if (retryGit) {
            for (const id of this._pendingGit) {
                if (id === entry.agent.id) continue;
                retry = this._roster.get(id);
                affected.add(retry);
                break;
            }
        }
        for (const sender of [...affected].sort(byArrival)) {
            if (!isLiveAgent(sender.agent)) continue;
            if (sender === entry) {
                if (chatChanged) this._recordChats(entry, firstObservation);
                if (gitChanged && !this._recordSharedCommits(entry, firstObservation)) entry.gitRevision = null;
                continue;
            }
            if (addressers.has(sender)) this._recordChats(sender, false, affectedAliases);
            if (this._pendingGit.has(sender.agent.id)) {
                if (sender !== retry || this._saturated) continue;
                const telemetry = readTelemetry(sender.agent);
                sender.commits = telemetry.commits;
                sender.gitRevision = this._recordSharedCommits(sender) ? telemetry.git : null;
            } else if (projectPeers.has(sender)) {
                if (!this._recordSharedCommits(sender, false, entry)) sender.gitRevision = null;
            }
        }
    }

    _replayRoster() {
        // Preload may finish after a whole WebSocket roster arrived.
        eventBus.runBatch(() => {
            let primed = false;
            for (const entry of this._roster.values()) {
                if (!this._accepting || entry.observed) continue;
                if (primed) {
                    this._settlePrimed(entry);
                    continue;
                }
                const prime = entry.identityKey && isLiveAgent(entry.agent) && this._holdsWriteLease();
                this._processAgentSeen(entry, true, prime);
                if (prime) primed = true;
            }
        });
    }

    // The prime already consumed everyone's telemetry against the whole
    // roster, so the rest of the replay owes each resident only its meetings.
    _settlePrimed(entry) {
        entry.observed = true;
        if (!entry.identityKey || !isLiveAgent(entry.agent)) return;
        entry.meetingContextSignature = meetingContextSignature(entry);
        entry.recipientContext = {
            identityKey: entry.identityKey,
            aliases: recipientAliases(entry.agent),
            project: entry.agent.projectPath,
        };
        this._recordMeetings(entry);
    }

    _handleAgentRemoved(agent) {
        if (!this._accepting || !agent?.id) return;
        this._forgetResident(agent.id);
        // Session-pair meeting memory is dropped before the id can meet again,
        // so a re-arrival counts as a new meeting. One sweep covers a mass exit.
        this._departedSessions.add(agent.id);
        if (this._departedSessions.size >= ROSTER_LIMIT) this._forgetDepartedMeetings();
    }

    _forgetDepartedMeetings() {
        for (const key of this._metSessionPairs) {
            if (key.split('|').some(id => this._departedSessions.has(id))) this._metSessionPairs.delete(key);
        }
        this._departedSessions.clear();
    }

    _recordMeetings(entry) {
        if (!isLiveAgent(entry?.agent)) return;
        for (const other of this._meetingPeers(entry)) {
            if (!other.identityKey || !isLiveAgent(other.agent)) continue;
            const key = joinPair(entry.agent.id, other.agent.id);
            if (this._metSessionPairs.has(key)) continue;
            const admitted = this._mutatePair(entry, other, 'meeting', `meeting:${key}`);
            if (admitted !== null) this._rememberMetSessionPair(key);
            else if (this._saturated) {
                this._refusedMeetings.add(entry);
                break;
            }
        }
    }

    _recordChats(entry, firstObservation = false, aliases = null) {
        const agent = entry.agent;
        if (!isLiveAgent(agent)) return;
        const messages = Array.isArray(agent.sendMessages) ? agent.sendMessages : [];
        messages.forEach((message, index) => {
            const alias = normalizeAlias(message?.recipient);
            if (!alias || (aliases && !aliases.has(alias))) return;
            const other = this._findRecipient(entry, alias);
            if (!other) return;
            const key = chatEventKey(agent, message, index);
            if (entry.countedChatKeys.has(key)) return;
            entry.countedChatKeys.add(key);
            while (entry.countedChatKeys.size > 96) {
                entry.countedChatKeys.delete(entry.countedChatKeys.values().next().value);
            }
            const at = eventTimestamp(message);
            const baseline = firstObservation || (at > 0 && at <= entry.observedAt);
            this._mutatePair(entry, other, 'chat', key, { baseline });
        });

        // Keep the live-tool fallback for providers without sendMessages.
        if (!isAgentMessageTool(agent.currentTool, agent.currentToolInput)) return;
        const signature = String(agent.currentToolInput || '');
        if (!signature || entry.lastChatSignature === signature) return;
        const alias = normalizeAlias(extractRecipientName(signature));
        if (!alias || (aliases && !aliases.has(alias))) return;
        const other = this._findRecipient(entry, alias);
        if (!other) return;
        entry.lastChatSignature = signature;
        this._mutatePair(
            entry,
            other,
            'chat',
            compactIdentity(`chat-tool:${agent.id}:${signature}`),
            { baseline: firstObservation },
        );
    }

    _findRecipient(entry, alias) {
        let recipient = null;
        for (const other of this._aliases.get(alias) || []) {
            if (other === entry || !isLiveAgent(other.agent)) continue;
            if (!recipient || other.seq < recipient.seq) recipient = other;
        }
        return recipient;
    }

    _recordSharedCommits(entry, firstObservation = false, peer = null) {
        const project = entry.agent.projectPath;
        if (!project || !isLiveAgent(entry.agent)) {
            if (!peer) this._pendingGit.delete(entry.agent.id);
            return true;
        }
        const { commits, observedAt } = entry;
        const peers = !commits.length ? [] : peer ? [peer] : this._contextPeers(entry, `project:${project}`);
        let admitted = true;
        for (const other of peers) {
            const pairKey = identityPairKey(entry.identityKey, other.identityKey);
            if (!pairKey) continue;
            if (this._mutatePair(entry, other, 'sharedCommit', commits, {
                baseline: firstObservation, observedAt, pairKey,
            }) === null) {
                // Refused admission: the resident stays pending and its whole
                // history replays later, so the rest of this pass is wasted.
                admitted = false;
                break;
            }
        }
        if (!admitted) this._pendingGit.add(entry.agent.id);
        else if (!peer) this._pendingGit.delete(entry.agent.id);
        return admitted;
    }

    /**
     * Apply one interaction key, or a list of `{ id, at }` interactions, to a
     * pair. Those timestamped up to `observedAt` are baselines, as is
     * everything when `baseline` is set. Returns null when refused, false when
     * nothing was new.
     */
    _mutatePair(entryA, entryB, kind, interactions, {
        baseline = false,
        observedAt = 0,
        pairKey = identityPairKey(entryA?.identityKey, entryB?.identityKey),
    } = {}) {
        if (!this._accepting || isDepartedAgent(entryA?.agent) || isDepartedAgent(entryB?.agent)) return null;
        if (!pairKey) return null;
        const now = Date.now();
        let affinity = this._affinities.get(pairKey);
        if (!affinity) {
            if (!this._reserveAffinitySlot()) return null;
            affinity = PairAffinity.create(entryA.identityKey, entryB.identityKey, now);
            if (!affinity) return null;
            this._affinities.set(pairKey, affinity);
            if (this._partialCache) this._pendingInteractions.set(pairKey, []);
        } else {
            this._touchAffinity(pairKey, affinity);
        }
        if (!Array.isArray(interactions)) {
            return this._applyInteraction(pairKey, affinity, kind, interactions, baseline, now);
        }
        let changed = false;
        for (const { id, at } of interactions) {
            const known = baseline || (at > 0 && at <= observedAt);
            const applied = this._applyInteraction(pairKey, affinity, kind, id, known, now);
            if (applied === null) return null;
            changed ||= applied;
        }
        return changed;
    }

    _applyInteraction(pairKey, affinity, kind, id, baseline, now) {
        const pending = this._pendingInteractions.get(pairKey);
        if (pending?.length >= PENDING_INTERACTIONS_PER_PAIR) return null;
        // Legacy records had counters but no identities. Baseline their first
        // observed event rather than incrementing once during migration.
        const legacy = affinity.schemaVersion < 2;
        if (baseline || legacy) {
            const remembered = affinity.rememberInteraction(id);
            affinity.schemaVersion = 2;
            if (!remembered && !legacy) return false;
        } else if (!affinity.recordInteraction(kind, now, id)) {
            return false;
        }
        pending?.push({ kind, at: now, id, baseline });
        this._dirty.add(pairKey);
        this._scheduleFlush();
        if (!baseline && !legacy) eventBus.emit(EVENTS.AFFINITY_CHANGED, { pairKey, affinity, kind });
        return true;
    }

    async _preload() {
        if (!this.store) return;
        try {
            const limit = this._cacheLimit;
            const records = await this.store.getAllAffinities({
                since: Date.now() - AFFINITY_RETENTION_MS,
                limit,
            });
            // Store queries newest-first; insert oldest-first so Map order is
            // a useful LRU baseline.
            for (const record of [...(records || [])].reverse()) {
                const affinity = PairAffinity.fromRecord(record);
                if (affinity) this._affinities.set(affinity.pairKey, affinity);
            }
            this._partialCache = !Array.isArray(records) || records.length >= limit;
            this._pruneAffinityCache();
        } catch (err) {
            console.warn('[RelationshipAffinityService] preload failed:', err?.message || err);
        }
    }

    _refreshFromStore(pairKey) {
        if (!this._accepting || !pairKey || !this.store) return;
        this.store.getAffinity(pairKey)
            .then((record) => {
                if (!this._accepting || this._dirty.has(pairKey) || this._flushing.has(pairKey)) return;
                const affinity = PairAffinity.fromRecord(record);
                if (!affinity) return;
                this._affinities.set(pairKey, affinity);
                this._touchAffinity(pairKey);
                this._pruneAffinityCache();
                eventBus.emit(EVENTS.AFFINITY_CHANGED, { pairKey, affinity, kind: 'sync' });
            })
            .catch(() => {});
    }

    _scheduleFlush() {
        if (this._flushTimer) return;
        this._flushTimer = setTimeout(() => {
            this._flushTimer = null;
            this.flush().catch(() => {});
        }, FLUSH_DEBOUNCE_MS);
        this._flushTimer.unref?.();
    }

    _touchAffinity(pairKey, affinity = this._affinities.get(pairKey)) {
        if (!affinity) return;
        this._affinities.touch(pairKey, affinity);
        this._evictable.delete(pairKey);
    }

    _reserveAffinitySlot() {
        if (this._affinities.size < this._cacheLimit) return true;
        if (!this._saturated) {
            if (this._evictOldestClean()) return true;
            this._saturated = true;
        }
        // Affinity is ambient telemetry. When every retained pair is awaiting
        // persistence, prefer a hard memory bound over an unbounded dirty burst.
        this._capacityDrops++;
        return false;
    }

    // One scan queues a batch of victims, so a run of admissions does not walk
    // the same dirty pairs again for each one.
    _evictOldestClean() {
        for (let scanned = false; ; scanned = true) {
            for (const pairKey of this._evictable) {
                this._evictable.delete(pairKey);
                if (!this._isClean(pairKey) || !this._affinities.delete(pairKey)) continue;
                this._partialCache = Boolean(this.store);
                return true;
            }
            if (scanned) return false;
            for (const pairKey of this._affinities.keys()) {
                if (!this._isClean(pairKey)) continue;
                this._evictable.add(pairKey);
                if (this._evictable.size >= EVICTION_BATCH) break;
            }
        }
    }

    _isClean(pairKey) {
        return !this._dirty.has(pairKey) && !this._flushing.has(pairKey);
    }

    _rememberMetSessionPair(pairKey) {
        this._metSessionPairs.add(pairKey);
        while (this._metSessionPairs.size > this._cacheLimit) {
            this._metSessionPairs.delete(this._metSessionPairs.values().next().value);
        }
    }

    _pruneAffinityCache(now = Date.now()) {
        // Every caller runs after pairs were persisted or replaced.
        this._saturated = false;
        while (this._affinities.size > this._cacheLimit && this._evictOldestClean());
        // Retention is 30 days, so expiry can wait for an hourly sweep.
        if (now < this._nextRetentionSweepAt) return;
        this._nextRetentionSweepAt = now + RETENTION_SWEEP_INTERVAL_MS;
        const cutoff = now - AFFINITY_RETENTION_MS;
        for (const [pairKey, affinity] of this._affinities) {
            if (Number(affinity.lastInteractionAt || 0) < cutoff && this._isClean(pairKey)) {
                this._affinities.delete(pairKey);
            }
        }
    }

    _holdsWriteLease() {
        return this._writeLease.acquire().acquired;
    }

    _releaseWriteLease() {
        this._writeLease.release();
    }
}
