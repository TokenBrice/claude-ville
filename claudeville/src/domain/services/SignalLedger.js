import { AgentStatus, normalizeAgentStatus } from '../value-objects/AgentStatus.js';
import { TurnState } from './StatusResolver.js';

/**
 * C2 — the single attention/status vocabulary for ClaudeVille.
 *
 * Before this module, five surfaces disagreed about what a status means:
 * `World.getStats()` counted `errored` but excluded it from `attention`, the
 * Dashboard project header counted `rate_limited` and `waiting_on_user` as
 * errors, and the World live summary merged errors with quota. Every consumer
 * (TopBar, Sidebar, Dashboard, World summary, World marks, audio priority)
 * now reads its counts and ordered agent lists from here.
 *
 * This module owns *classification*, not urgency policy. Two orderings exist
 * and both are deliberate:
 *
 *   - `actionableAgents()` returns the union of the actionable buckets sorted
 *     longest-waiting first. That is the identical ordering already shipped in
 *     `AttentionService.list()`, which drives the `A` key, the title, and the
 *     favicon. `compareByWaitAge` is exported so there is exactly one
 *     definition of it in the codebase.
 *   - Each bucket array is sorted by the same comparator, so a rendered list
 *     is deterministic across polls.
 *
 * Bucket declaration order (`SIGNAL_BUCKETS`) sets display precedence for
 * segments and labels. The `A` traversal follows wait age.
 *
 * Pure: no DOM, no timers, no event bus, no mutation of inputs.
 */

/** Every bucket, in canonical display precedence. */
export const SIGNAL_BUCKETS = Object.freeze([
    'needsYou',
    'errors',
    'quota',
    'yourMove',
    'watchlist',
    'working',
    'quiet',
]);

/**
 * Buckets a person has to act on. `watchlist` is deliberately absent: a quiet
 * generic wait is not an emergency and never enters `A` traversal. `yourMove`
 * is absent too: a finished lead rings nothing and marks no title or favicon,
 * it only follows the urgent agents in `attentionQueue()`.
 */
export const ACTIONABLE_BUCKETS = Object.freeze(['needsYou', 'errors', 'quota']);

const BUCKET_BY_STATUS = Object.freeze({
    [AgentStatus.WAITING_ON_USER]: 'needsYou',
    [AgentStatus.ERRORED]: 'errors',
    [AgentStatus.RATE_LIMITED]: 'quota',
    [AgentStatus.WAITING]: 'watchlist',
    [AgentStatus.WORKING]: 'working',
});

/**
 * The bucket a bare status belongs to. `idle`, `completed`, and anything
 * unrecognized fall to `quiet`. A status alone cannot say whose turn it is:
 * with an agent in hand, use `bucketForAgent`.
 */
export function bucketForStatus(status) {
    return BUCKET_BY_STATUS[normalizeAgentStatus(status)] || 'quiet';
}

/**
 * Your move: a lead closed its turn and the next prompt is yours. Subagents
 * answer to their lead, a headless run has nobody attached, and a thread you
 * settled in Hobotnica is finished business.
 */
export function isYourMove(agent) {
    return normalizeAgentStatus(agent?.status) === AgentStatus.COMPLETED
        && agent.turnState === TurnState.AWAITING_INPUT
        && !agent.isSubagent
        && !agent.isDeparted
        && !agent.headless
        && !agent.settledAt
        && !agent.sessionEndedAt;
}

/** The bucket an agent belongs to. */
export function bucketForAgent(agent) {
    return isYourMove(agent) ? 'yourMove' : bucketForStatus(agent?.status);
}

/** True when a bucket name requires operator action. */
export function isActionableBucket(name) {
    return ACTIONABLE_BUCKETS.includes(name);
}

/**
 * True when a status requires operator action. This is the same population as
 * `StatusResolver.isAttentionStatus()`; the parity is asserted by test.
 */
export function isActionableStatus(status) {
    return isActionableBucket(bucketForStatus(status));
}

/** When an agent started waiting, for urgency ordering. */
export function waitAnchor(agent) {
    return Number(agent?.awaitingSince || agent?.lastSessionActivity || 0) || 0;
}

/**
 * The one wait-age ladder (Living Isle W5.4): the minute marks where a wait
 * escalates — 1, 5 and 15 minutes. Every surface that grows with wait age
 * (the T1 beacon and plate notches, the Command gate banner, the petitioners'
 * candles) steps at exactly these thresholds, as size or structure, never as
 * a blink. The Dashboard bell lane's rim (>= 1 min) and filled plate
 * (>= 5 min) sit on the same marks.
 */
export const WAIT_AGE_STEPS_MS = Object.freeze([60_000, 300_000, 900_000]);

/**
 * The ladder rung for a wait age in ms: 0 (< 1 min), 1 (1–5 min), 2 (5–15
 * min) or 3 (>= 15 min). An unknown age (not a finite, non-negative number)
 * is null: absence of an age is never read as a fresh wait.
 */
export function waitAgeTier(ageMs) {
    if (typeof ageMs !== 'number' || !Number.isFinite(ageMs) || ageMs < 0) return null;
    let tier = 0;
    while (tier < WAIT_AGE_STEPS_MS.length && ageMs >= WAIT_AGE_STEPS_MS[tier]) tier++;
    return tier;
}

/**
 * Longest-waiting first — the ordering `AttentionService.list()` has always
 * used. Ties break on id so a rendered list never reshuffles between polls.
 */
export function compareByWaitAge(a, b) {
    const delta = waitAnchor(a) - waitAnchor(b);
    if (delta !== 0) return delta;
    return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
}

function emptyBuckets() {
    const out = {};
    for (const name of SIGNAL_BUCKETS) out[name] = [];
    return out;
}

function agentValues(source) {
    if (!source) return [];
    if (Array.isArray(source)) return source;
    if (source.agents) return agentValues(source.agents);
    if (typeof source.values === 'function') return source.values();
    if (typeof source[Symbol.iterator] === 'function') return source;
    return [];
}

function isBucketed(value) {
    return Boolean(value) && SIGNAL_BUCKETS.every(name => Array.isArray(value[name]));
}

/**
 * Sort every agent into its bucket, each bucket ordered longest-waiting first.
 *
 * @param {Iterable|Array|Map|{agents:Map}} source agents, a Map, or a World
 * @returns {{needsYou:Array,errors:Array,quota:Array,yourMove:Array,watchlist:Array,working:Array,quiet:Array}}
 */
export function bucketAgents(source) {
    const out = emptyBuckets();
    for (const agent of agentValues(source)) {
        if (agent) out[bucketForAgent(agent)].push(agent);
    }
    for (const name of SIGNAL_BUCKETS) out[name].sort(compareByWaitAge);
    return out;
}

/** C2 entry point: `SignalLedger.buckets(world)`. */
export function buckets(world) {
    return bucketAgents(world);
}

/** Integer counts per bucket, plus `total` and `actionable`. */
export function bucketCounts(source) {
    const counts = {};
    const bucketed = isBucketed(source);
    for (const name of SIGNAL_BUCKETS) counts[name] = bucketed ? source[name].length : 0;
    if (!bucketed) {
        for (const agent of agentValues(source)) {
            if (agent) counts[bucketForAgent(agent)]++;
        }
    }
    counts.total = SIGNAL_BUCKETS.reduce((sum, name) => sum + counts[name], 0);
    counts.actionable = ACTIONABLE_BUCKETS.reduce((sum, name) => sum + counts[name], 0);
    return counts;
}

/**
 * Every agent needing action, longest-waiting first across all three
 * actionable buckets.
 *
 * This reproduces `AttentionService.list()` exactly — same membership, same
 * order — so routing the `A` key, the title count, or the favicon through
 * either one yields identical behaviour. It is deliberately *not* grouped by
 * bucket: urgency is wait age, and bucket precedence is a display concern.
 */
export function actionableAgents(source) {
    const out = [];
    if (isBucketed(source)) {
        for (const name of ACTIONABLE_BUCKETS) out.push(...source[name]);
    } else {
        for (const agent of agentValues(source)) {
            if (agent && isActionableStatus(agent.status)) out.push(agent);
        }
    }
    return out.length > 1 ? out.sort(compareByWaitAge) : out;
}

/**
 * The `A` key's order: every actionable agent, then the leads whose next move
 * is yours, each group longest-waiting first.
 */
export function attentionQueue(source) {
    const yourMove = isBucketed(source)
        ? source.yourMove.slice()
        : [...agentValues(source)].filter(agent => agent && isYourMove(agent));
    return [...actionableAgents(source), ...yourMove.sort(compareByWaitAge)];
}

/**
 * The longest-waiting actionable agent with a known `waitAnchor`, or null when
 * nobody needs action or no actionable agent has a known anchor. Unknown
 * anchors never stand in for "oldest": `compareByWaitAge` sorts them first, so
 * this takes the smallest positive anchor instead of the list's head.
 */
export function oldestActionable(source) {
    let oldest = null;
    let oldestAnchor = 0;
    for (const agent of actionableAgents(source)) {
        const anchor = waitAnchor(agent);
        if (anchor > 0 && (oldestAnchor === 0 || anchor < oldestAnchor)) {
            oldest = agent;
            oldestAnchor = anchor;
        }
    }
    return oldest;
}
