import { TabWriteLease } from './TabWriteLease.js';
import { eventBus } from '../domain/events/DomainEvent.js';
import { EVENTS } from '../domain/events/eventNames.js';
import { localDayKey, startOfLocalDay } from '../domain/services/localDate.js';
import { normalizeCostSource, TokenUsage } from '../domain/value-objects/TokenUsage.js';

// What the topbar used to show was the sum of every resident session's
// lifetime cost. It lurched whenever a session appeared or aged out, it was
// not "today", and for a subscription account the dollar figure is a fiction:
// the currency that actually runs out is quota, not money.
//
// SpendLedger answers the question the product claims to answer — "am I
// burning tokens?" — with three honest numbers: what today has cost so far,
// how fast it is going right now, and how much quota is left.
//
// It works from deltas. Session token counts only ever grow, so the increase
// between two observations is spend that happened while we were watching. That
// makes "today" mean "today, as observed" — stated plainly in the UI rather
// than dressed up as a complete account. The server runs one too
// (`services/spendJournal.js`), over the sessions it collects with or without a
// page; a page takes over the server's day and keeps its own as the fallback.

const RATE_WINDOW_MS = 5 * 60 * 1000;
// Extrapolating a ten-second burst to an hour produces nonsense. Say nothing
// until the window is wide enough for the number to mean something.
const RATE_MIN_WINDOW_MS = 2 * 60 * 1000;
const LEDGER_KEY_PREFIX = 'usageLedger:';
// UI-12: the stored day keeps its costliest sessions; the rest stay in the
// day's totals.
const SESSION_PERSIST_LIMIT = 50;
const SERVER_READ_INTERVAL_MS = 30_000;
const COUNTERS = ['tokens', 'cacheRead', 'cost'];
// Usage that first appears with more turns than this is an old session whose
// transcript was still being read, not a new session's first requests.
const FIRST_USAGE_TURNS = 3;
const GROWTH_KEYS = Object.freeze(['input', 'output', 'cacheRead', 'cacheCreate', 'cacheCreate1h', 'reasoningTokens']);

function projectKey(agent) {
    const path = String(agent?.repoRoot || agent?.projectPath || '').trim();
    return path || 'unattributed';
}

/** Runs inside a Claude lead's own session, which reports the cost of both. */
export function isClaudeSubagent(agent) {
    return agent.parentSessionId && providerKey(agent) === 'claude'
        && agent.subagentKind !== 'mcp' && agent.subagentKind !== 'delegate';
}

// Claude Code's own total of a session: it also holds what its subagents cost.
function isCrewTotal(agent) {
    return providerKey(agent) === 'claude' && !isClaudeSubagent(agent) && (agent.cost?.includesSubagents === true
        || (agent.cost?.availability === 'partial' && agent.cost.source !== 'estimate'));
}

function providerKey(agent) {
    const provider = String(agent?.provider || '').trim().toLowerCase();
    return provider || 'unknown';
}

// An agent's cost is known only when it reports a finite number (a bare
// number, or the Agent entity's `{ usd }` cost object, whose `usd` is null
// when unavailable). Token growth observed while the current or baseline
// cost was unknown is kept as `unpricedTokens` (new + cache-read) with no
// cost, so a zero dollar figure never claims that unpriced burn was free.
function costUsd(agent) {
    const cost = agent?.cost;
    if (cost?.availability === 'unavailable') return null;
    const value = cost && typeof cost === 'object' ? cost.usd : cost;
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function sameIdentity(a, b) {
    return a.project === b.project && a.provider === b.provider;
}

// The HTTP day and session stream can lead one another on different
// counters. Keep only the floors the stream has yet to reach. Pricing and
// settlement metadata belong to the observation that supplied the cost.
function reconcileCounters(seen, baseline, keys) {
    const ahead = keys.filter(key => baseline[key] > seen[key]);
    if (!ahead.length) return seen;
    const result = { ...(ahead.includes('cost') ? baseline : seen), ahead };
    for (const key of COUNTERS) result[key] = ahead.includes(key) ? baseline[key] : seen[key];
    return result;
}

/**
 * `known | partial | unavailable` for a total `{ tokens, cacheRead, cost,
 * unpricedTokens? }`: known when every observed token was priced (including
 * an empty total), unavailable when none was, partial otherwise.
 */
export function spendCostState(total) {
    const volume = (Number(total?.tokens) || 0) + (Number(total?.cacheRead) || 0);
    const unpriced = Math.max(0, Number(total?.unpricedTokens) || 0);
    if (volume <= 0 && unpriced <= 0) return 'known';
    if (unpriced <= 0) return 'known';
    if (volume > unpriced || (Number(total?.cost) || 0) > 0) return 'partial';
    return 'unavailable';
}

// `costState` rides along as a non-enumerable property so the persisted
// record and every existing `{ tokens, cacheRead, cost }` shape are unchanged.
function withCostState(target, state) {
    // Keep arithmetic and persisted totals numeric, but expose an absent
    // price to views which receive just the amount.
    if (state === 'unavailable') {
        if ('cost' in target) target.cost = null;
        if ('crewCost' in target) target.crewCost = null;
    }
    Object.defineProperty(target, 'costState', { value: state, enumerable: false, configurable: true, writable: true });
    return target;
}

function emptyTotal() {
    return { tokens: 0, cacheRead: 0, cost: 0 };
}

// The live `today` object: `costState` is a non-enumerable getter over it.
function todayTotal(source = null) {
    const total = source ? restoreTotal(source) : emptyTotal();
    Object.defineProperty(total, 'costState', {
        get() { return spendCostState(this); },
        enumerable: false,
        configurable: true,
    });
    return total;
}

// `unpricedTokens` is sparse: present only once some unpriced growth landed,
// so all-priced totals keep their historical shape.
function addUnpriced(total, unpricedTokens) {
    if (unpricedTokens > 0) total.unpricedTokens = (total.unpricedTokens || 0) + unpricedTokens;
}

function addTo(map, key, { tokens = 0, cacheRead = 0, cost = 0, unpricedTokens = 0 }) {
    const total = map.get(key) || emptyTotal();
    total.tokens += tokens;
    total.cacheRead += cacheRead;
    total.cost += cost;
    addUnpriced(total, unpricedTokens);
    map.set(key, total);
}

function normalizeByModel(rawUsage) {
    const raw = rawUsage?.byModel;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out = {};
    let count = 0;
    for (const [name, part] of Object.entries(raw)) {
        const model = String(name || '').trim();
        if (!model || !part || typeof part !== 'object') continue;
        const normalized = TokenUsage.normalize({
            ...part,
            reasoningInOutput: part.reasoningInOutput ?? rawUsage.reasoningInOutput,
        });
        out[model] = {
            input: Math.max(0, normalized.input),
            output: Math.max(0, normalized.output),
            cacheRead: Math.max(0, normalized.cacheRead),
            cacheCreate: Math.max(0, normalized.cacheCreate),
            cacheCreate1h: Math.max(0, normalized.cacheCreate1h),
            reasoningTokens: Math.max(0, normalized.reasoningTokens),
            reasoningInOutput: normalized.reasoningInOutput === true,
        };
        count++;
    }
    return count > 0 ? out : null;
}

// What a session's token growth since `before` costs. When per-model usage is
// present, price each model's positive delta at its own registry rate and fall
// back to the session's current model only for unattributed remainder or when
// `byModel` attribution is absent.
function growthCost(agent, usage, before, byModel = null, beforeByModel = null, beforeModel = null) {
    const totalGrown = { reasoningInOutput: usage.reasoningInOutput };
    for (const key of GROWTH_KEYS) {
        totalGrown[key] = Math.max(0, usage[key] - (before?.[key] || 0));
    }
    if (!byModel) {
        return TokenUsage.estimateCost(totalGrown, agent.model, agent.provider).usd;
    }
    let prevModels = beforeByModel;
    const hadPriorTokens = Boolean(before && (TokenUsage.newTokens(before) > 0 || before.cacheRead > 0));
    if (!prevModels && hadPriorTokens) {
        const priorBucket = beforeModel ? byModel[beforeModel] : null;
        if (!priorBucket || GROWTH_KEYS.some(key => priorBucket[key] < (before[key] || 0))) {
            return TokenUsage.estimateCost(totalGrown, agent.model, agent.provider).usd;
        }
        prevModels = { [beforeModel]: before };
    }
    let usd = 0;
    const attributed = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoningTokens: 0 };
    for (const [modelName, part] of Object.entries(byModel)) {
        const prevPart = prevModels?.[modelName];
        const grown = { reasoningInOutput: part.reasoningInOutput ?? usage.reasoningInOutput };
        let any = false;
        for (const key of GROWTH_KEYS) {
            const delta = Math.max(0, part[key] - (prevPart?.[key] || 0));
            grown[key] = delta;
            attributed[key] += delta;
            if (delta > 0) any = true;
        }
        if (!any) continue;
        const estimate = TokenUsage.estimateCost(grown, modelName, agent.provider);
        if (estimate.usd === null) return null;
        usd += estimate.usd;
    }
    const remainder = { reasoningInOutput: usage.reasoningInOutput };
    let hasRemainder = false;
    for (const key of GROWTH_KEYS) {
        const extra = Math.max(0, totalGrown[key] - attributed[key]);
        remainder[key] = extra;
        if (extra > 0) hasRemainder = true;
    }
    if (hasRemainder) {
        const estimate = TokenUsage.estimateCost(remainder, agent.model, agent.provider);
        if (estimate.usd === null) return null;
        usd += estimate.usd;
    }
    return usd;
}

function mergeTotalCounters(target, source) {
    target.tokens = Math.max(Number(target.tokens) || 0, Number(source?.tokens) || 0);
    target.cacheRead = Math.max(Number(target.cacheRead) || 0, Number(source?.cacheRead) || 0);
    target.cost = Math.max(Number(target.cost) || 0, Number(source?.cost) || 0);
    const unpriced = Math.max(Number(target.unpricedTokens) || 0, Number(source?.unpricedTokens) || 0);
    if (unpriced > 0) target.unpricedTokens = unpriced;
    return target;
}

function mergeRowMaps(existingRows, incomingRows, { session = false, job = false, limit = Infinity } = {}) {
    const merged = restoreTotals(existingRows, { session, job });
    for (const [key, row] of restoreTotals(incomingRows, { session, job })) {
        const prior = merged.get(key);
        if (!prior) {
            merged.set(key, row);
            continue;
        }
        mergeTotalCounters(prior, row);
        if (session) {
            prior.name = row.name || prior.name || null;
            if (row.project && row.project !== 'unattributed') prior.project = row.project;
            if (row.provider && row.provider !== 'unknown') prior.provider = row.provider;
        }
        if (job) {
            for (const field of JOB_FIELDS) {
                prior[field] = Math.max(Number(prior[field]) || 0, Number(row[field]) || 0);
            }
            if (row.fullName) prior.fullName = row.fullName;
        }
    }
    let list = [...merged].map(([key, value]) => ({ key, ...value }));
    if (Number.isFinite(limit)) list = list.sort(bySpend).slice(0, limit);
    return list;
}

function sumCounter(rows, field) {
    let sum = 0;
    for (const row of rows) sum += Number(row?.[field]) || 0;
    return sum;
}

function mergeDayRecords(existing, incoming) {
    if (!existing || typeof existing !== 'object') return incoming;
    const projects = mergeRowMaps(existing.projects, incoming.projects);
    const providers = mergeRowMaps(existing.providers, incoming.providers);
    const sessions = mergeRowMaps(existing.sessions, incoming.sessions, { session: true, limit: SESSION_PERSIST_LIMIT });
    const jobs = mergeRowMaps(existing.jobs, incoming.jobs, { session: true, job: true, limit: SESSION_PERSIST_LIMIT });
    const pickTotal = (field) => {
        const base = Math.max(Number(existing[field]) || 0, Number(incoming[field]) || 0);
        const summed = Math.max(sumCounter(projects, field), sumCounter(providers, field));
        return summed > base + 1e-12 ? summed : base;
    };
    const merged = {
        tokens: pickTotal('tokens'),
        cacheRead: pickTotal('cacheRead'),
        cost: pickTotal('cost'),
    };
    const unpriced = pickTotal('unpricedTokens');
    if (unpriced > 0) merged.unpricedTokens = unpriced;
    const aSince = coverageStart(existing.coverageSince);
    const bSince = coverageStart(incoming.coverageSince);
    merged.coverageSince = aSince && bSince ? Math.min(aSince, bSince) : (aSince ?? bSince ?? null);
    if (existing.fromServer === true || incoming.fromServer === true) merged.fromServer = true;
    merged.projects = projects;
    merged.providers = providers;
    merged.sessions = sessions;
    merged.jobs = jobs;
    const balances = new Map();
    for (const list of [existing.crewBalances, incoming.crewBalances]) {
        if (!Array.isArray(list)) continue;
        for (const pair of list) {
            if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !Number.isFinite(pair[1]) || pair[1] <= 0) continue;
            balances.set(pair[0], Math.max(balances.get(pair[0]) || 0, pair[1]));
        }
    }
    if (balances.size) merged.crewBalances = [...balances];
    const helpers = new Set([
        ...(Array.isArray(existing.helpers) ? existing.helpers : []),
        ...(Array.isArray(incoming.helpers) ? incoming.helpers : []),
    ]);
    if (helpers.size) merged.helpers = [...helpers];
    return merged;
}

// `crew` counts the sessions that worked for the lead, `crewCost` is their part
// of the job's cost, and `crewCostDue` the part a Claude lead's own reported
// total will repeat (see `_countCrewOnce`).
const JOB_FIELDS = Object.freeze(['crew', 'crewCost', 'crewCostDue']);

function emptyJob() {
    return { ...emptyTotal(), name: null, project: 'unattributed', provider: 'unknown', crew: 0, crewCost: 0, crewCostDue: 0 };
}

function restoreTotal(row) {
    const total = {
        tokens: Number(row.tokens) || 0,
        cacheRead: Number(row.cacheRead) || 0,
        cost: Number(row.cost) || 0,
    };
    addUnpriced(total, Math.max(0, Number(row.unpricedTokens) || 0));
    return total;
}

function restoreTotals(value, { session = false, job = false } = {}) {
    const totals = new Map();
    if (!Array.isArray(value)) return totals;
    for (const row of value) {
        const key = String(row?.key || '').trim();
        if (!key) continue;
        const total = restoreTotal(row);
        if (session) {
            total.name = typeof row.name === 'string' && row.name ? row.name : null;
            total.project = String(row.project || '').trim() || 'unattributed';
            total.provider = String(row.provider || '').trim() || 'unknown';
        }
        if (job) for (const field of JOB_FIELDS) total[field] = Math.max(0, Number(row[field]) || 0);
        if (job && typeof row.fullName === 'string' && row.fullName) total.fullName = row.fullName;
        totals.set(key, total);
    }
    return totals;
}

function bySpend(a, b) {
    return b.cost - a.cost || b.tokens - a.tokens || a.key.localeCompare(b.key);
}

function coverageStart(value) {
    const timestamp = Number(value);
    return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
}

function largestObserved(totals, kind, unattributedKey) {
    const byTokens = (a, b) => b.tokens - a.tokens || b.cacheRead - a.cacheRead || bySpend(a, b);
    const rows = [...totals].filter(([key, row]) => key !== unattributedKey && (row.tokens || row.cacheRead || row.cost));
    const largest = rows.map(([key, row]) => ({ key, ...row })).sort(byTokens)[0];
    return largest ? { kind, key: largest.key } : null;
}

export class SpendLedger {
    constructor(world, { store = null, readServerDay = null, onServerDay = null } = {}) {
        this.world = world;
        this.store = store;
        // GET /api/spend for a date (today without one), or null.
        this._readServerDay = readServerDay;
        this._onServerDay = onServerDay;
        this._serverTimer = null;
        this.fromServer = false;
        this.running = false;
        this.date = localDayKey();
        this.today = todayTotal();
        // UI-15: when today's observation began (this profile's first look
        // today, restored across reloads). Null when a stored day predates
        // the field: its start is unknown, never guessed.
        this.coverageSince = null;
        this._todayByProject = new Map();
        this._todayByProvider = new Map();
        // UI-12: session id → today's totals and the label it last wore, so
        // a session that left, or a reload, still reads by name.
        this._todayBySession = new Map();
        this._todayByJob = new Map();
        // Outstanding helper spend outside today's visible jobs.
        this._crewCarry = new Map();
        // Every session counted in some job's crew today, the cheap ones that
        // the stored day drops included.
        this._helpers = new Set();
        this._lastSeen = new Map();   // agentId → counters + attribution keys
        this._heldTotals = new Set(); // crew totals waiting for the batch to end
        this._samples = [];           // timestamp-exact attributed rate buckets
        this._sampleHead = 0;
        this._rates = new Map();
        this._cohortSamples = new Map();
        this._activeAgents = new Map();
        this._activeProjects = new Map();
        this._activeProviders = new Map();
        this._persistPending = false;
        this._cohortScheduled = false;
        this._cohortGeneration = 0;
        this._loaded = false;
        this._loadSucceeded = false;
        this._knownStored = new Map();
        this._writeLease = new TabWriteLease({
            key: 'claudeville.spend.writeLease' + (store?.storageNamespace || ''),
            ttlMs: 7000,
            getStorage: () => globalThis.localStorage,
            // The server's in-memory journal has no browser storage.
            failOpen: typeof window === 'undefined',
        });
        this._writeTail = Promise.resolve();
        this._persistTimer = null;
        this._onPageExit = () => { void this.flush(); };
        this._stopPromise = null;
    }

    async start() {
        if (this.running) return this;
        this._stopPromise = null;
        this.running = true;
        const startedAt = Date.now();
        await this._load(startedAt);
        // Stopped while loading: stop() found nothing to unsubscribe yet.
        if (!this.running) return this;
        // As in sample(): a crew total comes after the crew it repeats.
        this._onChange = (agent) => {
            if (eventBus.isBatching && isCrewTotal(agent)) this._heldTotals.add(agent);
            else this.observe(agent);
        };
        eventBus.on(EVENTS.AGENT_ADDED, this._onChange);
        eventBus.on(EVENTS.AGENT_UPDATED, this._onChange);
        this._offBatchEnd = eventBus.onBatchEnd(() => {
            for (const agent of this._heldTotals) this.observe(agent);
            this._heldTotals.clear();
        });
        // A removed agent's last observation stays banked; only the baseline goes.
        this._onRemoved = (agent) => {
            if (this._heldTotals.delete(agent)) this.observe(agent);
            this._lastSeen.delete(agent.id);
            this._updateActive(agent.id, null);
        };
        eventBus.on(EVENTS.AGENT_REMOVED, this._onRemoved);
        globalThis.addEventListener?.('pagehide', this._onPageExit);
        globalThis.addEventListener?.('beforeunload', this._onPageExit);
        this.sample();
        if (this._readServerDay) {
            this._serverTimer = setInterval(() => void this._adoptServerDay(), SERVER_READ_INTERVAL_MS);
            this._serverTimer.unref?.();
            await this._adoptServerDay();
        }
        return this;
    }

    stop() {
        if (this._stopPromise) return this._stopPromise;
        if (this.running) {
            this.running = false;
            clearInterval(this._serverTimer);
            eventBus.off(EVENTS.AGENT_ADDED, this._onChange);
            eventBus.off(EVENTS.AGENT_UPDATED, this._onChange);
            eventBus.off(EVENTS.AGENT_REMOVED, this._onRemoved);
            this._offBatchEnd?.();
            globalThis.removeEventListener?.('pagehide', this._onPageExit);
            globalThis.removeEventListener?.('beforeunload', this._onPageExit);
        }
        this._stopPromise = this.flush().finally(() => this._writeLease.release());
        return this._stopPromise;
    }

    /**
     * Fold the world's current token counts into today's total.
     *
     * A session first seen mid-flight contributes nothing retroactively — its
     * running total becomes the baseline, and only growth from there counts.
     * Anything else would let a long-running session dump hours of history into
     * "today" the moment the page opened.
     */
    sample(now = Date.now()) {
        const date = localDayKey(now);
        if (date !== this.date) this._rollOver(date);

        const delta = emptyTotal();
        const projectDeltas = new Map();
        const providerDeltas = new Map();
        const activeIds = new Set();
        const agents = [...(this.world?.agents?.values?.() || [])];
        // A total repeats what the crew cost, so the crew is counted before it.
        for (const agent of [...agents.filter(one => !isCrewTotal(one)), ...agents.filter(isCrewTotal)]) {
            activeIds.add(agent.id);
            const observed = this._observe(agent);
            if (!observed) continue;
            this._bankSession(agent, observed);
            addTo(projectDeltas, projectKey(agent), observed);
            addTo(providerDeltas, providerKey(agent), observed);
            delta.tokens += observed.tokens;
            delta.cacheRead += observed.cacheRead;
            delta.cost += observed.cost;
            addUnpriced(delta, observed.unpricedTokens);
        }
        for (const id of this._activeAgents.keys()) {
            if (!activeIds.has(id)) this._updateActive(id, null);
        }
        this._bank(delta, projectDeltas, providerDeltas, now);
        this._pruneSamples(now);
        return this.today;
    }

    // Event ingestion is incremental; sample() remains an explicit snapshot
    // reconciliation for callers without an event-producing World.
    observe(agent, now = Date.now()) {
        this.current(now);
        if (!agent?.id) return this.today;
        const observed = this._observe(agent);
        if (observed) {
            this._bankSession(agent, observed);
            addTo(this._todayByProject, observed.project, observed);
            addTo(this._todayByProvider, observed.provider, observed);
            this._recordRate('project', observed.project, observed, now);
            this._recordRate('provider', observed.provider, observed, now);
            this._bankTotal(observed, now);
        }
        return this.today;
    }

    current(now = Date.now()) {
        const date = localDayKey(now);
        if (date !== this.date) this._rollOver(date);
        this._pruneSamples(now);
        return this.today;
    }

    knows(id) { return this._lastSeen.has(id); }

    /**
     * A session that was not there a moment ago starts from nothing, not from here.
     * `certain` when its transcript shows that, so its first usage may be of any size.
     */
    expectFromZero(agent, certain = false) {
        this._lastSeen.set(agent.id, {
            tokens: 0, cacheRead: 0, cost: 0, priced: true, project: projectKey(agent), provider: providerKey(agent), certain,
        });
    }

    // A fork can appear before its copied counters are available.
    expectBaseline(agent) {
        this._lastSeen.set(agent.id, { awaitingUsage: true });
    }

    /** Each session's last counters, for a restart to go on from. */
    get baselines() { return [...this._lastSeen]; }

    set baselines(rows) { this._lastSeen = new Map(rows); }

    _observe(agent) {
        // Cache reads are accounted for separately from genuinely new work.
        const usage = new TokenUsage(agent.tokens);
        const byModel = normalizeByModel(agent.tokens);
        const tokens = TokenUsage.newTokens(usage);
        const cacheRead = usage.cacheRead;
        const usd = costUsd(agent);
        const priced = usd !== null;
        const cost = priced ? usd : 0;
        const project = projectKey(agent);
        const provider = providerKey(agent);
        const previous = this._lastSeen.get(agent.id);
        // Usage that goes missing (a transcript being re-read) is no
        // observation. Keep the baseline, or its return would bank a lifetime.
        if (!tokens && !cacheRead && (previous?.tokens || previous?.cacheRead)) {
            if (previous.ahead) this._updateActive(agent.id, { project, provider });
            return null;
        }
        let seen = {
            tokens, cacheRead, cost, priced, project, provider, usage,
            ...(byModel ? { byModel } : {}),
            costSource: normalizeCostSource(agent.cost?.source),
            model: agent.model || null, rateRevision: agent.cost?.rateRevision || TokenUsage.rateRevision,
        };
        if (previous?.awaitingUsage && !tokens && !cacheRead) seen.awaitingUsage = true;
        if (provider === 'claude' && !isClaudeSubagent(agent)) {
            seen.crewTotal = isCrewTotal(agent);
            seen.crewSettled = previous?.crewSettled === true;
        }
        if (previous?.certain && !tokens && !cacheRead) seen.certain = true;
        if (previous?.ahead && sameIdentity(previous, seen)) seen = reconcileCounters(seen, previous, previous.ahead);
        this._lastSeen.set(agent.id, seen);
        this._updateActive(agent.id, { project, provider });
        // First sight and identity changes are baselines, never backfill.
        if (!previous || previous.awaitingUsage || !sameIdentity(previous, seen)) return null;
        const firstUsage = !previous.tokens && !previous.cacheRead;
        if (firstUsage && !previous.certain && usage.turnCount > FIRST_USAGE_TURNS) return null;
        // A recount re-baselines each counter independently, as before.
        const observed = {
            tokens: tokens > previous.tokens ? tokens - previous.tokens : 0,
            cacheRead: cacheRead > previous.cacheRead ? cacheRead - previous.cacheRead : 0,
            cost: 0,
            unpricedTokens: 0,
            project,
            provider,
        };
        if (priced && (previous.priced || firstUsage)) {
            // A new model or tariff can reprice every token since the session
            // began. Only price the individual counters that grew this time.
            const repriced = !firstUsage && previous.usage
                && seen.costSource === 'estimate' && previous.costSource === 'estimate'
                && (previous.model !== seen.model || previous.rateRevision !== seen.rateRevision);
            const useByModel = Boolean(
                seen.byModel
                && seen.costSource === 'estimate'
                && (!previous.costSource || previous.costSource === 'estimate')
                && !seen.crewTotal
                && agent.cost?.estimateSource !== 'adapter'
                && (firstUsage || previous.byModel),
            );
            if (repriced || useByModel) {
                const delta = growthCost(agent, usage, previous.usage, seen.byModel, previous.byModel, previous.model);
                if (delta === null) observed.unpricedTokens = observed.tokens + observed.cacheRead;
                else observed.cost = delta;
            } else {
                observed.cost = this._countCrewOnce(agent, Math.max(0, cost - previous.cost), previous, seen);
            }
        } else if (observed.tokens > 0 || observed.cacheRead > 0) {
            // Growth across an unknown cost (now or at the baseline) is
            // unpriced: no cost delta, never a lifetime cost jump.
            observed.unpricedTokens = observed.tokens + observed.cacheRead;
        }
        return observed.tokens > 0 || observed.cacheRead > 0 || observed.cost > 0 ? observed : null;
    }

    // A job is a lead and everyone who works for it, helpers of helpers
    // included, under the lead's id.
    _jobKey(agent) {
        let one = agent;
        for (let depth = 0; depth < 8; depth++) {
            const above = this.world?.agents?.get?.(one.rootSessionId || one.parentSessionId);
            if (!above || above === one) break;
            one = above;
        }
        return one.rootSessionId || one.parentSessionId || one.id;
    }

    // Claude Code's reported session total (`includesSubagents`, or `partial` when
    // it missed some) repeats what the lead's own subagents cost, and their rows
    // banked that as it happened. The first total to land, on this page or in this
    // day, can also hold crew spend from before: it is a baseline, and only the
    // lead's own growth counts.
    _countCrewOnce(agent, cost, previous, seen) {
        if (!seen.crewTotal || !cost) return cost;
        const key = this._jobKey(agent);
        const job = this._todayByJob.get(key);
        const own = growthCost(agent, seen.usage, previous.usage, seen.byModel, previous.byModel, previous.model) ?? 0;
        const excess = Math.max(0, cost - own);
        // Lead-only growth is no evidence that a delayed total has arrived.
        // Even a small excess can repeat helper work, including across midnight.
        if (excess <= 1e-9) return cost;
        seen.crewSettled = true;
        const carried = this._crewCarry.get(key) || 0;
        const prior = Math.min(carried, excess);
        if (prior < carried) this._crewCarry.set(key, carried - prior);
        else this._crewCarry.delete(key);
        const repeated = Math.min(job?.crewCostDue || 0, excess - prior);
        if (job) job.crewCostDue -= repeated;
        if (prior || repeated) {
            // A pure settlement changes no totals but must survive a restart.
            this._persistPending = true;
            this._scheduleCohort();
        }
        return previous.crewSettled ? cost - prior - repeated : own;
    }

    _updateActive(id, identity) {
        const previous = this._activeAgents.get(id);
        if (previous?.project === identity?.project && previous?.provider === identity?.provider) return;
        const adjust = (map, key, delta) => {
            const count = (map.get(key) || 0) + delta;
            if (count > 0) map.set(key, count);
            else map.delete(key);
        };
        if (previous) {
            adjust(this._activeProjects, previous.project, -1);
            adjust(this._activeProviders, previous.provider, -1);
        }
        if (identity) {
            adjust(this._activeProjects, identity.project, 1);
            adjust(this._activeProviders, identity.provider, 1);
            this._activeAgents.set(id, identity);
        } else {
            this._activeAgents.delete(id);
        }
    }

    _bankSession(agent, observed) {
        this._bankJob(agent, observed);
        const row = this._todayBySession.get(agent.id) || { ...emptyTotal(), name: null };
        row.tokens += observed.tokens;
        row.cacheRead += observed.cacheRead;
        row.cost += observed.cost;
        addUnpriced(row, observed.unpricedTokens);
        row.name = String(agent.displayName || agent.name || '').trim() || row.name;
        row.project = observed.project;
        row.provider = observed.provider;
        this._todayBySession.set(agent.id, row);
    }

    _bankJob(agent, observed) {
        const key = this._jobKey(agent);
        const job = this._todayByJob.get(key) || emptyJob();
        const lead = key === agent.id ? agent : this.world?.agents?.get?.(key);
        job.tokens += observed.tokens;
        job.cacheRead += observed.cacheRead;
        job.cost += observed.cost;
        addUnpriced(job, observed.unpricedTokens);
        if (key !== agent.id) {
            if (!this._helpers.has(agent.id)) job.crew++;
            this._helpers.add(agent.id);
            job.crewCost += observed.cost;
            if (isClaudeSubagent(agent)) job.crewCostDue += observed.cost;
        }
        if (lead || !this._todayByJob.has(key)) {
            job.name = String(lead?.displayName || lead?.name || '').trim() || job.name;
            const fullName = String(lead?.name || '').trim();
            // `displayName` is cut to fit the village; the Chronicle shows it whole.
            if (fullName && fullName !== job.name) job.fullName = fullName;
            else if (fullName) delete job.fullName;
            job.project = projectKey(lead || agent);
            job.provider = providerKey(lead || agent);
        }
        this._todayByJob.set(key, job);
    }

    _bank(delta, projects, providers, now) {
        if (delta.tokens <= 0 && delta.cacheRead <= 0 && delta.cost <= 0) return;
        for (const [key, observed] of projects) {
            addTo(this._todayByProject, key, observed);
            this._recordRate('project', key, observed, now);
        }
        for (const [key, observed] of providers) {
            addTo(this._todayByProvider, key, observed);
            this._recordRate('provider', key, observed, now);
        }
        this._bankTotal(delta, now);
    }

    _bankTotal(delta, now) {
        this.today.tokens += delta.tokens;
        this.today.cacheRead += delta.cacheRead;
        this.today.cost += delta.cost;
        addUnpriced(this.today, delta.unpricedTokens);
        this._recordRate('total', 'total', delta, now);
        this._persistPending = true;
        this._scheduleCohort();
    }

    _recordRate(dimension, key, observed, now) {
        let groups = this._rates.get(dimension);
        if (!groups) this._rates.set(dimension, groups = new Map());
        let rate = groups.get(key);
        if (!rate) {
            rate = { samples: [], head: 0, tokens: 0, cacheRead: 0, unpricedTokens: 0, cost: 0, count: 0 };
            groups.set(key, rate);
        }
        // Merge coincident observations, not differing timestamps: a bucket
        // must expire at exactly the same five-minute boundary as its inputs.
        // Keep the observation count for the existing two-sample rate gate.
        let cohort = this._cohortSamples.get(rate);
        if (!cohort) this._cohortSamples.set(rate, cohort = new Map());
        let sample = cohort.get(now);
        if (!sample) {
            sample = { ts: now, dimension, key, tokens: 0, cacheRead: 0, unpricedTokens: 0, cost: 0, count: 0 };
            cohort.set(now, sample);
            rate.samples.push(sample);
            this._samples.push(sample);
        }
        const cacheRead = observed.cacheRead || 0;
        const unpricedTokens = observed.unpricedTokens || 0;
        sample.tokens += observed.tokens;
        sample.cacheRead += cacheRead;
        sample.unpricedTokens += unpricedTokens;
        sample.cost += observed.cost;
        sample.count++;
        rate.tokens += observed.tokens;
        rate.cacheRead += cacheRead;
        rate.unpricedTokens += unpricedTokens;
        rate.cost += observed.cost;
        rate.count++;
    }

    _pruneSamples(now) {
        const cutoff = now - RATE_WINDOW_MS;
        while (this._sampleHead < this._samples.length && this._samples[this._sampleHead].ts < cutoff) {
            const sample = this._samples[this._sampleHead++];
            const groups = this._rates.get(sample.dimension);
            const rate = groups.get(sample.key);
            this._cohortSamples.get(rate)?.delete(sample.ts);
            rate.tokens -= sample.tokens;
            rate.cacheRead -= sample.cacheRead;
            rate.unpricedTokens -= sample.unpricedTokens;
            rate.cost -= sample.cost;
            rate.count -= sample.count;
            rate.head++;
            if (!rate.count) {
                groups.delete(sample.key);
                this._cohortSamples.delete(rate);
            } else if (rate.head >= 256 && rate.head * 2 >= rate.samples.length) {
                rate.samples = rate.samples.slice(rate.head);
                rate.head = 0;
            }
        }
        if (this._sampleHead && this._sampleHead * 2 >= this._samples.length) {
            this._samples = this._samples.slice(this._sampleHead);
            this._sampleHead = 0;
        }
    }

    _scheduleCohort() {
        if (this._cohortScheduled) return;
        this._cohortScheduled = true;
        const generation = ++this._cohortGeneration;
        queueMicrotask(() => {
            if (generation === this._cohortGeneration) this._finishCohort();
        });
    }

    _finishCohort() {
        this._cohortGeneration++;
        this._cohortScheduled = false;
        this._cohortSamples.clear();
        if (!this._persistPending) return;
        // The record holds the whole day, so on a store that asks for batching
        // every cohort in its window shares one rewrite. The server's in-memory
        // store has no window: its totals must stay level with its baselines.
        const delay = Number(this.store?.writeBatchMs) || 0;
        if (!delay) {
            this._persistNow();
        } else if (this._persistTimer === null) {
            this._persistTimer = setTimeout(() => this._persistNow(), delay);
            this._persistTimer.unref?.();
        }
    }

    _persistNow() {
        clearTimeout(this._persistTimer);
        this._persistTimer = null;
        if (!this._persistPending) return;
        this._persistPending = false;
        this._persist();
    }

    /**
     * Spend rate over the trailing window, extrapolated to an hour. Null until
     * there is enough of a window to say anything honest.
     */
    burnRate(now = Date.now()) {
        this.current(now);
        return this._rateFor('total', 'total', now);
    }

    /**
     * Today's observed spend grouped by repository (or project path) and
     * provider identities. Rows include active zero-spend groups so a newly
     * discovered project reads as "watching", not as missing telemetry.
     */
    rollups(now = Date.now()) {
        this.current(now);
        return {
            projects: this._rollupRows('project', this._todayByProject, this._activeProjects, now),
            providers: this._rollupRows('provider', this._todayByProvider, this._activeProviders, now),
            // UI-12: sessions with spend today, costliest first, then by new
            // tokens; `live` while the session is in the village.
            sessions: [...this._todayBySession]
                .map(([key, row]) => withCostState({ key, ...row, live: this._activeAgents.has(key) }, spendCostState(row)))
                .sort(bySpend),
            // The same spend per job: each lead with its whole crew.
            jobs: [...this._todayByJob]
                .map(([key, row]) => withCostState({ key, ...row, live: this._activeAgents.has(key) }, spendCostState(row)))
                .sort(bySpend),
        };
    }

    _rateFor(dimension, key, now) {
        const rate = this._rates.get(dimension)?.get(key);
        if (!rate || rate.count < 2) return null;
        const span = now - rate.samples[rate.head].ts;
        if (span < RATE_MIN_WINDOW_MS) return null;
        const hours = span / 3_600_000;
        // Float subtraction on expiry can leave a hair above zero.
        const unpricedTokens = rate.unpricedTokens > 0.5 ? rate.unpricedTokens : 0;
        return withCostState(
            { tokensPerHour: rate.tokens / hours, costPerHour: rate.cost / hours },
            spendCostState({ tokens: rate.tokens, cacheRead: rate.cacheRead, cost: rate.cost, unpricedTokens }),
        );
    }

    _rollupRows(dimension, totals, active, now) {
        const keys = new Set([...totals.keys(), ...active.keys()]);
        return [...keys].map((key) => {
            const total = totals.get(key) || emptyTotal();
            const burnRate = this._rateFor(dimension, key, now);
            // Spend Map rows format only the amount. The aggregate rate keeps
            // its numeric accumulator and costState for the Mine's coverage KPI.
            if (burnRate?.costState === 'unavailable') burnRate.costPerHour = null;
            return withCostState({
                key,
                ...total,
                activeSessions: active.get(key) || 0,
                burnRate,
            }, spendCostState(total));
        }).sort((a, b) => {
            const aRate = a.burnRate?.costPerHour || 0;
            const bRate = b.burnRate?.costPerHour || 0;
            return bRate - aRate
                || (b.burnRate?.tokensPerHour || 0) - (a.burnRate?.tokensPerHour || 0)
                || b.cost - a.cost
                || b.tokens - a.tokens
                || a.key.localeCompare(b.key);
        });
    }

    /**
     * UI-15: when today's coverage began, or null when unknown. A page that
     * watched across midnight covers the new day from its start.
     */
    coverage(now = Date.now()) {
        this.current(now);
        return { since: this.coverageSince, dayStart: startOfLocalDay(now), fromServer: this.fromServer };
    }

    /** Dated totals for the Chronicle, with null for an absent historical record. */
    async readDay(dateKey) {
        this.current();
        let total = this.today;
        let since = this.coverageSince;
        let projects = this._todayByProject;
        let providers = this._todayByProvider;
        let jobs = this._todayByJob;
        let fromServer = this.fromServer;
        if (dateKey !== this.date) {
            await this._writeTail;
            const [local, remote] = await Promise.allSettled([this._readStoredDay(dateKey), this._serverDay(dateKey)]);
            const stored = local.value;
            const served = remote.value;
            if (!served && local.status === 'rejected') throw local.reason;
            // Both only ever miss spend, so the larger account is the better one.
            total = served && !(stored?.tokens > served.tokens) ? served : stored;
            if (!total) return null;
            fromServer = total === served || total.fromServer === true;
            since = coverageStart(total.coverageSince);
            projects = restoreTotals(total.projects);
            providers = restoreTotals(total.providers);
            jobs = restoreTotals(total.jobs, { session: true, job: true });
            const named = new Map((stored?.jobs || []).map(row => [row?.key, row?.name]));
            for (const [key, row] of jobs) row.name ||= named.get(key) || null;
        }
        return withCostState({
            ...restoreTotal(total),
            coverageSince: since,
            fromServer,
            jobs: [...jobs].map(([key, row]) => withCostState({ key, ...row }, spendCostState(row))).sort(bySpend),
            largest: largestObserved(projects, 'project', 'unattributed') || largestObserved(providers, 'provider', 'unknown'),
        }, spendCostState(total));
    }

    _rollOver(date) {
        // A westward timezone change or clock correction must not discard a
        // day already in progress. An unsampled ledger can start at any date.
        const [year, month, day] = date.split('-').map(Number);
        if (date < this.date && localDayKey(new Date(year, month - 1, day + 1)) === this.date
            && (this._loaded || this._lastSeen.size || this.coverageSince !== null)) return;
        // Snapshot the old day before clearing it, even within one cohort.
        this._finishCohort();
        this._persistNow();
        this.date = date;
        this.coverageSince = new Date(year, month - 1, day).getTime();
        this.today = todayTotal();
        this.fromServer = false;
        this._todayByProject.clear();
        this._todayByProvider.clear();
        this._todayBySession.clear();
        for (const [key, job] of this._todayByJob) {
            if (job.crewCostDue > 0) this._crewCarry.set(key, (this._crewCarry.get(key) || 0) + job.crewCostDue);
        }
        this._todayByJob.clear();
        // Without a surviving baseline the next lead total is a first sight.
        for (const key of this._crewCarry.keys()) {
            if (!this._lastSeen.has(key)) this._crewCarry.delete(key);
        }
        this._helpers.clear();
        this._samples = [];
        this._sampleHead = 0;
        this._rates.clear();
        // Baselines survive the rollover: a session running across midnight
        // should contribute its post-midnight growth to the new day, not all of
        // its lifetime. The next crew total still reaches back before midnight.
        for (const seen of this._lastSeen.values()) seen.crewSettled = false;
    }

    async _readStoredDay(dateKey) {
        const record = await this.store?.get('meta', `${LEDGER_KEY_PREFIX}${dateKey}`);
        return record?.value ?? null;
    }

    async _load(startedAt = Date.now()) {
        if (this._loaded) return;
        this._loaded = true;
        // A day with no stored record starts its coverage now.
        let since = startedAt;
        try {
            const value = await this._readStoredDay(this.date);
            if (value) {
                this._restoreDay(value);
                since = this.coverageSince;
                this._knownStored.set(this.date, JSON.stringify(value));
            } else {
                this._knownStored.set(this.date, null);
            }
            this._loadSucceeded = true;
        } catch { /* Observe in memory until a server snapshot can replace the unread day. */ }
        this.coverageSince = since;
    }

    _restoreDay(value) {
        this.today = todayTotal(value);
        this._todayByProject = restoreTotals(value.projects);
        this._todayByProvider = restoreTotals(value.providers);
        this._todayBySession = restoreTotals(value.sessions, { session: true });
        this._todayByJob = restoreTotals(value.jobs, { session: true, job: true });
        this._crewCarry = new Map(Array.isArray(value.crewBalances)
            ? value.crewBalances.filter(pair => Array.isArray(pair) && typeof pair[0] === 'string' && Number.isFinite(pair[1]) && pair[1] > 0)
            : []);
        this._helpers = new Set(Array.isArray(value.helpers) ? value.helpers : this._todayBySession.keys());
        this.coverageSince = coverageStart(value.coverageSince);
        this.fromServer = value.fromServer === true;
    }

    async _serverDay(dateKey) {
        try {
            const answer = await this._readServerDay?.(dateKey);
            return answer?.day && (!dateKey || answer.date === dateKey) ? { ...answer.day, date: answer.date, baselines: answer.baselines } : null;
        } catch {
            return null;
        }
    }

    // After the first adoption, matching live counters let the server correct
    // a page overcount. A lagging response must not erase streamed growth.
    async _adoptServerDay() {
        const day = await this._serverDay();
        this.current();
        if (!this.running || day?.date !== this.date) return;
        if (COUNTERS.some(key => !Number.isFinite(day[key] ?? 0) || day[key] < 0)) return;
        const live = new Map();
        for (const pair of Array.isArray(day.baselines) ? day.baselines : []) {
            if (!Array.isArray(pair) || typeof pair[0] !== 'string') continue;
            const [id, server] = pair;
            if (COUNTERS.every(key => Number.isFinite(server?.[key]) && server[key] >= 0)) live.set(id, server);
        }
        if (COUNTERS.some(key => (day[key] ?? 0) < this.today[key])) {
            if (!this.fromServer || !this._activeAgents.size) return;
            for (const id of this._activeAgents.keys()) {
                const local = this._lastSeen.get(id);
                const server = live.get(id);
                if (!local || !server || !sameIdentity(local, server) || COUNTERS.some(key => server[key] < local[key])) return;
            }
        }
        for (const [id, server] of live) {
            const local = this._lastSeen.get(id);
            if (!local) {
                this._lastSeen.set(id, { ...server, ahead: COUNTERS });
            } else if (sameIdentity(local, server)) {
                const merged = reconcileCounters(local, server, COUNTERS);
                if (merged === local) continue;
                if (local.ahead) merged.ahead = [...new Set([...local.ahead, ...merged.ahead])];
                this._lastSeen.set(id, merged);
            }
        }
        if (this.fromServer && COUNTERS.every(key => (day[key] ?? 0) === this.today[key])
            && (day.unpricedTokens || 0) === (this.today.unpricedTokens || 0)) return;
        // Only the browser knows the names the village gave to unnamed sessions.
        const names = [this._todayBySession, this._todayByJob];
        this._restoreDay(day);
        this._loadSucceeded = true;
        for (const [index, rows] of [this._todayBySession, this._todayByJob].entries()) {
            for (const [key, row] of rows) {
                row.name ||= names[index].get(key)?.name || this.world?.agents?.get?.(key)?.displayName || null;
            }
        }
        this.fromServer = true;
        this._persistPending = true;
        this._scheduleCohort();
        this._onServerDay?.();
    }

    _mergeInMemoryDay(day) {
        const serialize = (totals) => [...totals].map(([key, value]) => ({ key, ...value }));
        const current = {
            ...this.today,
            coverageSince: this.coverageSince,
            ...(this.fromServer ? { fromServer: true } : {}),
            projects: serialize(this._todayByProject),
            providers: serialize(this._todayByProvider),
            sessions: serialize(this._todayBySession),
            jobs: serialize(this._todayByJob),
            ...(this._crewCarry.size ? { crewBalances: [...this._crewCarry] } : {}),
            ...(this._helpers.size ? { helpers: [...this._helpers] } : {}),
        };
        const merged = mergeDayRecords(day, current);
        this.today = todayTotal(merged);
        this._todayByProject = restoreTotals(merged.projects);
        this._todayByProvider = restoreTotals(merged.providers);
        this._todayBySession = restoreTotals(merged.sessions, { session: true });
        this._todayByJob = restoreTotals(merged.jobs, { session: true, job: true });
        this._crewCarry = new Map(Array.isArray(merged.crewBalances) ? merged.crewBalances : []);
        this._helpers = new Set(Array.isArray(merged.helpers) ? merged.helpers : this._helpers);
        this.coverageSince = coverageStart(merged.coverageSince);
        this.fromServer = merged.fromServer === true;
    }

    _persist() {
        if (!this.store || !this._loadSucceeded) return;
        const date = this.date;
        const key = `${LEDGER_KEY_PREFIX}${date}`;
        const serialize = (totals) => [...totals].map(([key, value]) => ({ key, ...value }));
        const jobs = serialize(this._todayByJob).sort(bySpend);
        const balances = new Map(this._crewCarry);
        for (const { key, crewCostDue } of jobs.slice(SESSION_PERSIST_LIMIT)) {
            if (crewCostDue > 0) balances.set(key, (balances.get(key) || 0) + crewCostDue);
        }
        const value = {
            ...this.today,
            coverageSince: this.coverageSince,
            ...(this.fromServer ? { fromServer: true } : {}),
            projects: serialize(this._todayByProject),
            providers: serialize(this._todayByProvider),
            sessions: serialize(this._todayBySession)
                .sort(bySpend)
                .slice(0, SESSION_PERSIST_LIMIT),
            jobs: jobs.slice(0, SESSION_PERSIST_LIMIT),
            ...(balances.size ? { crewBalances: [...balances] } : {}),
            ...(this._helpers.size ? { helpers: [...this._helpers] } : {}),
        };
        const resolveWrite = (existing) => {
            if (!existing || typeof existing !== 'object') {
                return { next: value, merged: false, skip: false };
            }
            const known = this._knownStored.get(date);
            const existingJson = JSON.stringify(existing);
            if (known !== undefined && existingJson === known) {
                return { next: value, merged: false, skip: false };
            }
            const merged = mergeDayRecords(existing, value);
            return { next: merged, merged: true, skip: JSON.stringify(merged) === existingJson };
        };
        this._writeTail = this._writeTail
            .then(async () => {
                const wasHolding = this._writeLease.holds();
                if (!this._writeLease.acquire().acquired) return;
                let outcome;
                if (typeof this.store.updateMeta === 'function') {
                    await this.store.updateMeta(key, (current) => {
                        outcome = resolveWrite(current);
                        return outcome.skip ? current : outcome.next;
                    });
                } else {
                    const needsMergeCheck = !wasHolding && this._writeLease.holds();
                    if (needsMergeCheck && typeof this.store.get === 'function') {
                        let existing = null;
                        try {
                            const row = await this.store.get('meta', key);
                            existing = row?.value ?? null;
                        } catch {
                            existing = null;
                        }
                        outcome = resolveWrite(existing);
                        if (!outcome.skip) await this.store.put('meta', { key, value: outcome.next });
                    } else {
                        outcome = { next: value, merged: false, skip: false };
                        await this.store.put('meta', { key, value });
                    }
                }
                if (!outcome) return;
                this._knownStored.set(date, JSON.stringify(outcome.next));
                if (outcome.merged && this.date === date) this._mergeInMemoryDay(outcome.next);
            })
            .catch(() => { /* the ledger is best effort */ });
    }

    flush() {
        this._finishCohort();
        this._persistNow();
        return this._writeTail;
    }
}
