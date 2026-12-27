// Outcomes the operator can hear (plan 3.4; C4, SIG-6, SIG-14): what the
// World model's own transitions say finished — a long turn ending, a
// sub-agent returning to its parent, a fan of sub-agents dispatched — plus
// the one routing policy both audio directors share: which facts are gated
// per agent, which a release absorbs, and which aggregate over a short
// window into one fact with an exact count.
//
// Everything here reads the World model (`agent:added/updated/removed`
// payloads), so it works in Dashboard, where the renderer's event stream
// (`subagent:*`, `tool:result`) never runs. It knows nothing of audio; the
// directors turn its facts into cues. Time and timers are injected.

import { AgentStatus } from '../domain/value-objects/AgentStatus.js';

// Short turns are chatter (SIG-6): only a turn this long is an outcome.
const TURN_OUTCOME_MIN_MS = 20_000;
// A turn this long ran while the operator looked away (the ladder's first
// reminder waits as long): its end is a "your move" the directors sound out
// loud (SND-1). Any provider that reports `lastTurnDurationMs` qualifies.
export const LONG_TURN_MS = 120_000;
// Minor facts that land together are one fact with a count ("4 turns finished").
export const OUTCOME_AGGREGATE_MS = 1_500;
// A failing command loop is one fact per agent per this span, not a clank per exit.
const TOOL_FAILED_AGENT_GAP_MS = 30_000;
// A release absorbs its own push (S6, C-SCN-7) arriving this close after it.
const RELEASE_ABSORBS_PUSH_MS = 10_000;
// A child first seen longer idle than this was dispatched before we looked.
const DISPATCH_FRESH_MS = 30_000;

// Held for the window and emitted once with a count; everything else is
// emitted at once (a release is its own ceremony; a failed push is news now).
const AGGREGATED_KINDS = new Set(['turnDone', 'subagentReturn', 'toolFailed', 'commit', 'push', 'dispatch', 'mended']);
// 8.3 — a dispatch or a return carries a comet whose impact waits for its
// note, so its batch closes this long after its LAST fact (a fan lands inside
// it), never later than `OUTCOME_AGGREGATE_MS` after its first. With CueKit's
// ≥ 40 ms lead the note sounds ≥ 600 ms after the last fact: inside the last
// comet's 80 ms pull window before its 650 ms impact, or just after it.
export const MOMENT_AGGREGATE_MS = 560;
const MOMENT_KINDS = new Set(['dispatch', 'subagentReturn']);

/** Whether a fact of this kind waits in the aggregation window before it is emitted. */
export function isAggregatedOutcome(kind) {
    return AGGREGATED_KINDS.has(kind);
}

const TURN_END_STATUSES = new Set([
    AgentStatus.IDLE,
    AgentStatus.WAITING,
    AgentStatus.WAITING_ON_USER,
    AgentStatus.COMPLETED,
]);
// EF-5 — a mend (the same failing command passing again, D2) is heard in
// the Town band as the commit's bar reached by one resolving step, and is a
// caption in Signals.
const VERIFIED_KINDS = new Set(['commit', 'push', 'release', 'mended']);
// Per-agent memory follows the roster: `removed` drops a departed agent. The
// ceiling only bounds what no departure clears (dispatch and return history,
// repos, a missed removal). It must stay well above any live roster: an LRU
// smaller than the roster evicts every agent just before its next update, so
// no transition is seen at all.
const MEMORY_LIMIT = 2_048;

function finite(value) {
    const number = Number(value);
    return value != null && Number.isFinite(number) ? number : null;
}

function idOf(value) {
    return value == null || value === '' ? null : String(value);
}

function remember(map, key, value) {
    map.delete(key);
    map.set(key, value);
    while (map.size > MEMORY_LIMIT) map.delete(map.keys().next().value);
}

function turnSnapshot(agent) {
    return {
        status: String(agent?.status || '').toLowerCase(),
        turnStartedAt: finite(agent?.turnStartedAt),
        lastTurnDurationMs: finite(agent?.lastTurnDurationMs),
        parentId: idOf(agent?.parentSessionId),
    };
}

function turnKey(snapshot) {
    return `${snapshot.turnStartedAt ?? ''}:${snapshot.lastTurnDurationMs ?? ''}`;
}

/**
 * A long turn ended: the agent was working and now rests, and the provider
 * reports a finished turn of at least `TURN_OUTCOME_MIN_MS` that was not
 * already reported. A sub-agent's end is its return, not a turn.
 */
function turnEndOutcome(previous, agent, { reportedKey = null } = {}) {
    if (previous?.status !== AgentStatus.WORKING) return null;
    const next = turnSnapshot(agent);
    if (next.parentId || !TURN_END_STATUSES.has(next.status)) return null;
    if (next.lastTurnDurationMs == null || next.lastTurnDurationMs < TURN_OUTCOME_MIN_MS) return null;
    if (reportedKey != null && reportedKey === turnKey(next)) return null;
    return {
        kind: 'turnDone',
        agentId: idOf(agent?.id),
        durationMs: next.lastTurnDurationMs,
        long: next.lastTurnDurationMs >= LONG_TURN_MS,
    };
}

/** `outcome:verified` → its outcome fact; gold is never inferred elsewhere. */
export function verifiedOutcomeFact(outcome) {
    const kind = outcome?.kind;
    if (!VERIFIED_KINDS.has(kind)) return null;
    return {
        kind,
        agentId: idOf(outcome.agentId),
        repo: outcome.project && outcome.project !== 'unknown' ? String(outcome.project) : null,
        version: outcome.version ?? outcome.tag ?? null,
    };
}

// RG-11 — the providers whose error flag (`exitCodeSource: 'flag'`) is a
// failed command. OMP records no exit codes, so its `isError` flag is its
// only outcome; a Kimi Code flag is a result that carried no exit code.
// Claude's flags are harness refusals, permission denials and Edit misses,
// and Codex and OpenCode report real exits only.
const FLAG_FAILURE_PROVIDERS = new Set(['omp', 'kimi']);

/** Whether a `'flag'` failure from this provider is a failed command. */
export function flagIsFailure(provider) {
    return FLAG_FAILURE_PROVIDERS.has(String(provider || '').toLowerCase());
}

// Programs whose exit status 1 means "selected no lines" (grep and its
// variants, ripgrep, `git grep`, ag, ack): they keep exit 2 for errors.
const SEARCH_PROGRAMS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'zgrep', 'ag', 'ack']);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

// True when the exit status of a command summary is a search program's: the
// last pipeline stage of its first command (no pipefail; a later `&&` step
// never runs once a search fails). Quotes hide separators in patterns.
function searchSetsExit(detail) {
    const text = typeof detail === 'string' ? detail : '';
    let stage = '';
    let quote = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === quote) quote = '';
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === ';' || ch === '\n' || (ch === '&' && text[i + 1] === '&') || (ch === '|' && text[i + 1] === '|')) {
            break;
        } else if (ch === '|') {
            stage = '';
            continue;
        }
        stage += ch;
    }
    const words = stage.trim().split(/\s+/);
    while (words.length && ENV_ASSIGNMENT.test(words[0])) words.shift();
    const program = String(words[0] || '').split('/').pop();
    return SEARCH_PROGRAMS.has(program) || (program === 'git' && words[1] === 'grep');
}

/**
 * How a `tool:result` ended (RG-2), one reading for the outcome chits and the
 * sound: `'pass'` (exit 0); `'refused'` (a code the adapter only derived from
 * an error flag, `exitCodeSource: 'flag'`: a harness or hook refusal, a
 * permission denial, an Edit miss; not for providers whose flag is their
 * only outcome, `flagIsFailure`); `'nomatch'` (a search that exited 1 and
 * printed nothing: rg and grep report "no match" that way); `'fail'` (any
 * other non-zero exit); null when the exit is unknown.
 */
export function toolResultOutcome(event) {
    const exitCode = finite(event?.exitCode);
    if (exitCode == null) return null;
    if (exitCode === 0) return 'pass';
    if (event.exitCodeSource === 'flag' && !flagIsFailure(event.provider)) return 'refused';
    if (exitCode === 1 && event.noOutput === true && searchSetsExit(event.detail)) return 'nomatch';
    return 'fail';
}

/**
 * `tool:result`: a non-zero exit is a failure; exit 0 (or none) is silent.
 * A code the adapter only inferred from an error flag (`exitCodeSource:
 * 'flag'`: an Edit that found no match, a refused permission, a harness
 * guard) is not a failed command, so it raises no "Command failed", except
 * where the flag is the provider's only outcome (`flagIsFailure`); nor does
 * a search that found nothing (`toolResultOutcome` 'nomatch').
 */
export function toolFailedFact(event) {
    const exitCode = finite(event?.exitCode);
    if (exitCode == null || exitCode === 0) return null;
    if (event.exitCodeSource === 'flag' && !flagIsFailure(event.provider)) return null;
    if (toolResultOutcome(event) === 'nomatch') return null;
    return {
        kind: 'toolFailed',
        agentId: idOf(event.agentId),
        tool: event.tool ?? null,
        building: event.building ?? null,
    };
}

function repoKey(repo) {
    return String(repo?.project ?? repo?.repoName ?? repo?.shortName ?? '') + '\u0000' + String(repo?.branch ?? '');
}

/**
 * `harbor:updated` repo summaries → failed pushes: a repo whose
 * `failedPushes` grew since the last summary. The first summary is a
 * baseline (a failure already docked when we looked is not news) unless its
 * latest failure (`latestFailureAt`) is younger than `freshMs`: a push that
 * fails in the first harbor summary this page has seen is still news.
 */
const FAILED_PUSH_FRESH_MS = 15_000;

export function failedPushFacts(previous, repos, { now = Date.now(), freshMs = FAILED_PUSH_FRESH_MS } = {}) {
    const next = new Map();
    const facts = [];
    for (const repo of Array.isArray(repos) ? repos : []) {
        const key = repoKey(repo);
        const failed = Math.max(0, finite(repo?.failedPushes) ?? 0);
        next.set(key, failed);
        const failedAt = finite(repo?.latestFailureAt) ?? 0;
        const news = previous
            ? failed > (previous.get(key) ?? 0)
            : failed > 0 && failedAt > 0 && now - failedAt >= 0 && now - failedAt < freshMs;
        if (news) {
            facts.push({
                kind: 'pushFailed',
                agentId: idOf(repo?.agentId),
                repo: repo?.shortName || repo?.repoName || repo?.project || null,
                building: 'harbor',
            });
        }
    }
    return { facts, state: next };
}

function childIsFresh(agent, now) {
    const age = finite(agent?.activityAgeMs);
    if (age != null) return age <= DISPATCH_FRESH_MS;
    const last = finite(agent?.lastSessionActivity);
    if (last != null && last > 1e11) return now - last <= DISPATCH_FRESH_MS;
    return true;
}

/**
 * Derives turn ends, dispatches and returns from World-model transitions.
 * `isAudible(agent)` keeps stale observations silent; `hasAgent(id)` asks
 * the World whether a parent is present. A child is dispatched or returns
 * once, whichever source (World model or the renderer's `subagent:*`)
 * reports it first.
 */
export class OutcomeTracker {
    constructor({ hasAgent = () => false, isAudible = () => true, now = () => Date.now() } = {}) {
        this._hasAgent = hasAgent;
        this._isAudible = isAudible;
        this._now = now;
        this._agents = new Map();
        this._reportedTurn = new Map();
        this._dispatched = new Set();
        this._returned = new Set();
    }

    /** Record agents already present without reporting anything about them. */
    prime(agents) {
        for (const agent of agents || []) {
            const id = this._record(agent);
            if (id != null && agent?.parentSessionId) this._mark(this._dispatched, id);
        }
    }

    added(agent) {
        const id = this._record(agent);
        if (id == null) return [];
        const parentId = idOf(agent?.parentSessionId);
        if (!parentId || !this._isAudible(agent) || !childIsFresh(agent, this._now())) return [];
        return this.dispatched({ parentId, childId: id });
    }

    // A turn the provider already reported when we first saw the agent is
    // history, not an outcome: only a later, different turn is.
    _record(agent) {
        const id = idOf(agent?.id);
        if (id == null) return null;
        const snapshot = turnSnapshot(agent);
        remember(this._agents, id, snapshot);
        if (snapshot.lastTurnDurationMs != null) remember(this._reportedTurn, id, turnKey(snapshot));
        return id;
    }

    updated(agent) {
        const id = idOf(agent?.id);
        if (id == null) return [];
        const previous = this._agents.get(id) ?? null;
        if (!previous) {
            this._record(agent);
            return [];
        }
        const next = turnSnapshot(agent);
        remember(this._agents, id, next);
        if (!this._isAudible(agent)) return [];
        const outcome = turnEndOutcome(previous, agent, { reportedKey: this._reportedTurn.get(id) ?? null });
        if (!outcome) return [];
        remember(this._reportedTurn, id, turnKey(next));
        return [outcome];
    }

    removed(agent) {
        const id = idOf(agent?.id);
        if (id == null) return [];
        const previous = this._agents.get(id);
        this._agents.delete(id);
        this._reportedTurn.delete(id);
        const parentId = idOf(agent?.parentSessionId) ?? previous?.parentId ?? null;
        if (!parentId || !this._isAudible(agent)) return [];
        return this.completed({ parentId, childId: id });
    }

    /** `subagent:dispatched` or a fresh child in the World model. */
    dispatched({ parentId = null, childId = null } = {}) {
        const parent = idOf(parentId);
        const child = idOf(childId);
        if (!parent || !child || this._dispatched.has(child) || !this._hasAgent(parent)) return [];
        this._mark(this._dispatched, child);
        return [{ kind: 'dispatch', agentId: parent, childId: child }];
    }

    /** `subagent:completed` or a child leaving the World model. */
    completed({ parentId = null, childId = null } = {}) {
        const parent = idOf(parentId);
        const child = idOf(childId);
        if (!parent || !child || this._returned.has(child) || !this._hasAgent(parent)) return [];
        this._mark(this._returned, child);
        return [{ kind: 'subagentReturn', agentId: parent, childId: child }];
    }

    clear() {
        this._agents.clear();
        this._reportedTurn.clear();
        this._dispatched.clear();
        this._returned.clear();
    }

    _mark(set, id) {
        set.delete(id);
        set.add(id);
        while (set.size > MEMORY_LIMIT) set.delete(set.values().next().value);
    }
}

function aggregateKey(fact) {
    if (fact.kind === 'dispatch') return `dispatch:${fact.agentId ?? ''}`;
    if (fact.kind === 'push') return `push:${fact.repo ?? ''}`;
    return fact.kind;
}

function single(values) {
    const unique = [...new Set(values.filter(value => value != null))];
    return unique.length === 1 ? unique[0] : null;
}

/** One emitted outcome for a batch of same-key facts, with its exact count. */
function summarizeOutcomes(facts) {
    const first = facts[0];
    const agentIds = [...new Set(facts.map(fact => fact.agentId).filter(id => id != null))];
    return {
        kind: first.kind,
        count: facts.length,
        agentId: single(facts.map(fact => fact.agentId)),
        agentIds,
        repo: single(facts.map(fact => fact.repo)),
        version: single(facts.map(fact => fact.version)),
        building: single(facts.map(fact => fact.building)),
        childIds: facts.map(fact => fact.childId).filter(id => id != null),
        // A batch holding one long turn is a long-turn outcome (SND-1).
        long: facts.some(fact => fact.long === true),
    };
}

/**
 * The shared outcome policy between a fact and a cue: per-agent gates, the
 * release absorbing its push, and the aggregation window. `emit(outcome)`
 * receives one summarized outcome (`summarizeOutcomes`). A timer only wakes
 * the flush; the cue is placed on the audio clock by whoever plays it.
 */
export class OutcomeRouter {
    constructor({
        emit,
        now = () => Date.now(),
        setTimer = (fn, ms) => setTimeout(fn, ms),
        clearTimer = (handle) => clearTimeout(handle),
        windowMs = OUTCOME_AGGREGATE_MS,
    } = {}) {
        this._emit = typeof emit === 'function' ? emit : () => {};
        this._now = now;
        this._setTimer = setTimer;
        this._clearTimer = clearTimer;
        this.windowMs = windowMs;
        this._batches = new Map();
        this._toolFailedAt = new Map();
        this._releasedAt = new Map();
    }

    submit(fact) {
        if (!fact?.kind) return false;
        const now = this._now();
        if (fact.kind === 'toolFailed' && !this._admitToolFailure(fact, now)) return false;
        if (fact.kind === 'release') this._absorbPushes(fact, now);
        if (fact.kind === 'push' && this._releasedRecently(fact, now)) return false;

        if (!AGGREGATED_KINDS.has(fact.kind)) {
            this._emit(summarizeOutcomes([fact]));
            return true;
        }
        const key = aggregateKey(fact);
        const batch = this._batches.get(key);
        if (batch) {
            batch.facts.push(fact);
            if (MOMENT_KINDS.has(fact.kind)) this._rearm(key, batch, now);
            return true;
        }
        const entry = { facts: [fact], timer: null, firstAt: now };
        const windowMs = MOMENT_KINDS.has(fact.kind) ? Math.min(MOMENT_AGGREGATE_MS, this.windowMs) : this.windowMs;
        entry.timer = this._setTimer(() => this._flush(key), windowMs);
        this._batches.set(key, entry);
        return true;
    }

    // A moment batch closes `MOMENT_AGGREGATE_MS` after its latest fact, capped
    // at the full window from its first.
    _rearm(key, batch, now) {
        const until = Math.min(now + Math.min(MOMENT_AGGREGATE_MS, this.windowMs), batch.firstAt + this.windowMs);
        this._clearTimer(batch.timer);
        batch.timer = this._setTimer(() => this._flush(key), Math.max(0, until - now));
    }

    /** Pending batch sizes by key (diagnostics). */
    pending() {
        const out = {};
        for (const [key, batch] of this._batches) out[key] = batch.facts.length;
        return out;
    }

    destroy() {
        for (const batch of this._batches.values()) this._clearTimer(batch.timer);
        this._batches.clear();
        this._toolFailedAt.clear();
        this._releasedAt.clear();
    }

    _flush(key) {
        const batch = this._batches.get(key);
        if (!batch) return;
        this._batches.delete(key);
        this._emit(summarizeOutcomes(batch.facts));
    }

    _admitToolFailure(fact, now) {
        const agent = fact.agentId ?? '';
        const last = this._toolFailedAt.get(agent);
        if (last != null && now - last < TOOL_FAILED_AGENT_GAP_MS) return false;
        remember(this._toolFailedAt, agent, now);
        return true;
    }

    // A release is the ceremony its push was part of: a push of the same
    // project still in its window is dropped, and so is one arriving just after.
    _absorbPushes(fact, now) {
        const repo = fact.repo ?? '';
        remember(this._releasedAt, repo, now);
        for (const [key, batch] of this._batches) {
            if (!key.startsWith('push:')) continue;
            if (repo && key !== `push:${repo}`) continue;
            this._clearTimer(batch.timer);
            this._batches.delete(key);
        }
    }

    _releasedRecently(fact, now) {
        const at = this._releasedAt.get(fact.repo ?? '') ?? this._releasedAt.get('');
        return at != null && now - at < RELEASE_ABSORBS_PUSH_MS;
    }
}
