import { eventBus } from '../domain/events/DomainEvent.js';
import { EVENTS } from '../domain/events/eventNames.js';
import { TokenUsage } from '../domain/value-objects/TokenUsage.js';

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
// makes "today" mean "today, as observed by this page" — stated plainly in the
// UI rather than dressed up as a complete account.

const RATE_WINDOW_MS = 5 * 60 * 1000;
// Extrapolating a ten-second burst to an hour produces nonsense. Say nothing
// until the window is wide enough for the number to mean something.
const RATE_MIN_WINDOW_MS = 2 * 60 * 1000;
const LEDGER_KEY_PREFIX = 'usageLedger:';
// UI-12: the stored day keeps its costliest sessions; the rest stay in the
// day's totals.
const SESSION_PERSIST_LIMIT = 50;
// Usage that first appears with more turns than this is an old session whose
// transcript was still being read, not a new session's first requests.
const FIRST_USAGE_TURNS = 3;

// Cache reads are the same prompt being re-read every turn, so they dominate
// any raw token count — a busy hour can "spend" hundreds of millions of them
// without new work happening. The headline counts tokens that are genuinely
// new; cache reads are tracked separately and priced into cost, where they
// belong.
function newTokens(usage) {
    return TokenUsage.newTokens(usage);
}

function cacheReadTokens(usage) {
    return TokenUsage.normalize(usage).cacheRead;
}

function startOfLocalDay(ts) {
    const date = new Date(ts);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
}

function localDateKey(ts = Date.now()) {
    const date = new Date(ts);
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}-${month}-${day}`;
}

function projectKey(agent) {
    const path = String(agent?.projectPath || '').trim();
    return path || 'unattributed';
}

function isClaudeSubagent(agent) {
    return agent.parentSessionId && providerKey(agent) === 'claude'
        && agent.subagentKind !== 'mcp' && agent.subagentKind !== 'delegate';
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
    const value = cost && typeof cost === 'object' ? cost.usd : cost;
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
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
    constructor(world, { store = null } = {}) {
        this.world = world;
        this.store = store;
        this.running = false;
        this.date = localDateKey();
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
        this._lastSeen = new Map();   // agentId → counters + attribution keys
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
        this._writeTail = Promise.resolve();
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
        this._onChange = (agent) => this.observe(agent);
        eventBus.on(EVENTS.AGENT_ADDED, this._onChange);
        eventBus.on(EVENTS.AGENT_UPDATED, this._onChange);
        // A removed agent's last observation stays banked; only the baseline goes.
        this._onRemoved = (agent) => {
            this._lastSeen.delete(agent.id);
            this._updateActive(agent.id, null);
        };
        eventBus.on(EVENTS.AGENT_REMOVED, this._onRemoved);
        this.sample();
        return this;
    }

    stop() {
        if (this._stopPromise) return this._stopPromise;
        if (this.running) {
            this.running = false;
            eventBus.off(EVENTS.AGENT_ADDED, this._onChange);
            eventBus.off(EVENTS.AGENT_UPDATED, this._onChange);
            eventBus.off(EVENTS.AGENT_REMOVED, this._onRemoved);
        }
        this._stopPromise = this.flush();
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
        const date = localDateKey(now);
        if (date !== this.date) this._rollOver(date);

        const delta = emptyTotal();
        const projectDeltas = new Map();
        const providerDeltas = new Map();
        const activeIds = new Set();
        for (const agent of this.world?.agents?.values?.() || []) {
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
        const date = localDateKey(now);
        if (date !== this.date) this._rollOver(date);
        this._pruneSamples(now);
        return this.today;
    }

    _observe(agent) {
        const tokens = newTokens(agent.tokens);
        const cacheRead = cacheReadTokens(agent.tokens);
        const usd = costUsd(agent);
        const priced = usd !== null;
        const cost = priced ? usd : 0;
        const project = projectKey(agent);
        const provider = providerKey(agent);
        const previous = this._lastSeen.get(agent.id);
        // Usage that goes missing (a transcript being re-read) is no
        // observation. Keep the baseline, or its return would bank a lifetime.
        if (!tokens && !cacheRead && (previous?.tokens || previous?.cacheRead)) return null;
        this._lastSeen.set(agent.id, { tokens, cacheRead, cost, priced, project, provider });
        this._updateActive(agent.id, { project, provider });
        // First sight and identity changes are baselines, never backfill.
        if (!previous || previous.project !== project || previous.provider !== provider) return null;
        const firstUsage = !previous.tokens && !previous.cacheRead;
        if (firstUsage && TokenUsage.normalize(agent.tokens).turnCount > FIRST_USAGE_TURNS) return null;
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
            // Before its first request a session had cost nothing.
            observed.cost = this._countCrewOnce(agent, Math.max(0, cost - previous.cost));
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

    // Claude Code's reported session total (`includesSubagents`) repeats what the
    // lead's own subagents cost, and their rows banked that as it happened.
    _countCrewOnce(agent, cost) {
        const job = this._todayByJob.get(this._jobKey(agent));
        if (!agent.cost?.includesSubagents || !job?.crewCostDue) return cost;
        const repeated = Math.min(job.crewCostDue, cost);
        job.crewCostDue -= repeated;
        return cost - repeated;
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
            if (!this._todayBySession.has(agent.id)) job.crew++;
            job.crewCost += observed.cost;
            if (isClaudeSubagent(agent)) job.crewCostDue += observed.cost;
        }
        if (lead || !this._todayByJob.has(key)) {
            job.name = String(lead?.displayName || lead?.name || '').trim() || job.name;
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
     * Today's observed spend grouped by the domain's existing projectPath and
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
            return withCostState({
                key,
                ...total,
                activeSessions: active.get(key) || 0,
                burnRate: this._rateFor(dimension, key, now),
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
        return { since: this.coverageSince, dayStart: startOfLocalDay(now) };
    }

    /** Dated totals for the Chronicle, with null for an absent historical record. */
    async readDay(dateKey) {
        this.current();
        let total = this.today;
        let since = this.coverageSince;
        let projects = this._todayByProject;
        let providers = this._todayByProvider;
        if (dateKey !== this.date) {
            await this._writeTail;
            total = await this._readStoredDay(dateKey);
            if (!total) return null;
            since = coverageStart(total.coverageSince);
            projects = restoreTotals(total.projects);
            providers = restoreTotals(total.providers);
        }
        return {
            ...restoreTotal(total),
            coverageSince: since,
            largest: largestObserved(projects, 'project', 'unattributed') || largestObserved(providers, 'provider', 'unknown'),
        };
    }

    _rollOver(date) {
        // Snapshot the old day before clearing it, even within one cohort.
        this._finishCohort();
        this.date = date;
        const [year, month, day] = date.split('-').map(Number);
        this.coverageSince = new Date(year, month - 1, day).getTime();
        this.today = todayTotal();
        this._todayByProject.clear();
        this._todayByProvider.clear();
        this._todayBySession.clear();
        this._todayByJob.clear();
        this._samples = [];
        this._sampleHead = 0;
        this._rates.clear();
        // Baselines survive the rollover: a session running across midnight
        // should contribute its post-midnight growth to the new day, not all of
        // its lifetime.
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
                this.today = todayTotal(value);
                this._todayByProject = restoreTotals(value.projects);
                this._todayByProvider = restoreTotals(value.providers);
                this._todayBySession = restoreTotals(value.sessions, { session: true });
                this._todayByJob = restoreTotals(value.jobs, { session: true, job: true });
                since = coverageStart(value.coverageSince);
            }
        } catch { /* a missing ledger just starts the day at zero */ }
        this.coverageSince = since;
    }

    _persist() {
        if (!this.store) return;
        const key = `${LEDGER_KEY_PREFIX}${this.date}`;
        const serialize = (totals) => [...totals].map(([key, value]) => ({ key, ...value }));
        const value = {
            ...this.today,
            coverageSince: this.coverageSince,
            projects: serialize(this._todayByProject),
            providers: serialize(this._todayByProvider),
            sessions: serialize(this._todayBySession)
                .sort(bySpend)
                .slice(0, SESSION_PERSIST_LIMIT),
            jobs: serialize(this._todayByJob)
                .sort(bySpend)
                .slice(0, SESSION_PERSIST_LIMIT),
        };
        this._writeTail = this._writeTail
            .then(() => this.store.put('meta', { key, value }))
            .catch(() => { /* the ledger is best effort */ });
    }

    flush() {
        this._finishCohort();
        return this._writeTail;
    }
}
