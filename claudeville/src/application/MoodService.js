import { eventBus } from '../domain/events/DomainEvent.js';
import { EVENTS } from '../domain/events/eventNames.js';
import { AgentStatus } from '../domain/value-objects/AgentStatus.js';
import {
    MOOD_TUNING,
    deriveAgentMood,
    normalizeMood,
} from '../domain/value-objects/AgentMood.js';

// Token spend rate is measured over this rolling sample window.
const TOKEN_RATE_WINDOW_MS = 2 * 60_000;
const MIN_RATE_WINDOW_MS = 30_000;
const DECAY_INTERVAL_MS = 15_000;
// Mood updates are re-emitted only when the intensity moves at least this much.
const INTENSITY_EMIT_STEP = 0.15;
const STREAK_EVENT_TYPES = new Set(['commit', 'push']);
const AGENT_STREAK_KEY_LIMIT = 256;
// A sliding window drops its expired front once this many have piled up there.
const WINDOW_COMPACT_MIN = 32;

function tokenTotal(agent) {
    const tokens = agent?.tokens || {};
    return (Number(tokens.input) || 0) + (Number(tokens.output) || 0);
}

function contextRatio(agent) {
    const tokens = agent?.tokens || {};
    const current = Number(tokens.contextWindow ?? 0) || 0;
    const max = Number(tokens.contextWindowMax ?? 0) || 0;
    if (current <= 0 || max <= 0) return 0;
    return Math.max(0, Math.min(1, current / max));
}

function isCountableStreakEvent(event) {
    if (!event || typeof event !== 'object') return false;
    if (!STREAK_EVENT_TYPES.has(String(event.type || '').toLowerCase())) return false;
    if (event.dryRun === true) return false;
    if (event.success === false) return false;
    const status = String(event.status || '').toLowerCase();
    if (status === 'failed' || status === 'rejected') return false;
    return true;
}

function streakEventKey(event) {
    const value = String(event.id || `${event.type}:${event.ts || 0}:${event.commandHash || event.command || ''}`);
    if (value.length <= 180) return value;
    let hash = 2166136261;
    for (let index = 0; index < value.length; index++) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return `${value.slice(0, 120)}:${(hash >>> 0).toString(36)}`;
}

function eventTimestamp(event) {
    const raw = event?.completedAt ?? event?.ts ?? event?.timestamp;
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
    const parsed = Date.parse(String(raw || ''));
    return Number.isFinite(parsed) ? parsed : 0;
}

// The sliding windows are plain arrays with a head index: expiry moves the
// head, and the dead front is cut off only once it is half the array. Returns
// the head to keep.
function compactWindow(items, head) {
    if (head < WINDOW_COMPACT_MIN || head * 2 < items.length) return head;
    items.splice(0, head);
    return 0;
}

/**
 * Count the new commits and pushes of `record.agent`. `AgentManager` hands
 * over the same array until a session's events change, so an array already
 * read is skipped, unless an event stamped ahead of this clock has come due.
 */
function countStreakEvents(record, now) {
    const events = record.agent.gitEvents;
    if (events === record.gitEvents && events?.length === record.gitEventCount && now < record.nextEventAt) return;
    record.gitEvents = events;
    record.gitEventCount = events?.length;
    record.nextEventAt = Infinity;

    const cutoff = now - MOOD_TUNING.streakWindowMs;
    const { countedStreakKeys: keys, pushTimestamps } = record;
    for (const [key, timestamp] of keys) if (timestamp < cutoff) keys.delete(key);
    let sorted = true;
    for (const event of events || []) {
        if (!isCountableStreakEvent(event)) continue;
        const at = eventTimestamp(event);
        // Repository enrichment can surface old history in one batch. It
        // is useful context, but not a current mood or weather signal.
        if (!at || at < cutoff) continue;
        if (at > now) {
            record.nextEventAt = Math.min(record.nextEventAt, at);
            continue;
        }
        const key = streakEventKey(event);
        if (keys.has(key)) {
            const recordedAt = keys.get(key);
            if (at > recordedAt) {
                record.nextEventAt = Math.min(record.nextEventAt, recordedAt + MOOD_TUNING.streakWindowMs + 1);
            }
            continue;
        }
        keys.set(key, at);
        if (at < pushTimestamps[pushTimestamps.length - 1]) sorted = false;
        pushTimestamps.push(at);
    }
    while (keys.size > AGENT_STREAK_KEY_LIMIT) keys.delete(keys.keys().next().value);

    if (!sorted) pushTimestamps.sort((a, b) => a - b);
    // An expired front sorts first, so the cap takes it before anything live.
    const excess = pushTimestamps.length - AGENT_STREAK_KEY_LIMIT;
    if (excess > 0) pushTimestamps.splice(0, excess);
    if (excess > 0 || !sorted) record.pushHead = 0;
}

/**
 * Tracks per-agent telemetry over time (token spend rate, error episodes,
 * commit/push streaks) and keeps each `Agent.mood` current.
 *
 * Emits `mood:changed` with `{ agent, mood, previous }` when an agent's
 * mood type changes or its intensity shifts noticeably.
 *
 * Mood is an agent's own presentation (V3): it never reaches the shared
 * weather, sky, fog, wind, sea or grade, which follow the village's own
 * timeline alone (AtmosphereState).
 */
export class MoodService {
    constructor() {
        this._records = new Map(); // agent.id -> tracking record
        this._unsubscribers = [];
        this._decayTimer = null;
    }

    start() {
        if (this._unsubscribers.length) return this;
        const seen = (agent) => this._handleAgentSeen(agent);
        this._unsubscribers.push(eventBus.on(EVENTS.AGENT_ADDED, seen));
        this._unsubscribers.push(eventBus.on(EVENTS.AGENT_UPDATED, seen));
        this._unsubscribers.push(eventBus.on(EVENTS.AGENT_REMOVED, (agent) => {
            if (agent?.id) this._records.delete(agent.id);
        }));
        // Quiet agents receive no updates. Age their samples and time-based
        // moods without counting their git events or recording another turn.
        this._decayTimer = setInterval(() => {
            const now = Date.now();
            for (const record of this._records.values()) this._updateMood(record, now);
        }, DECAY_INTERVAL_MS);
        this._decayTimer.unref?.();
        return this;
    }

    stop() {
        clearInterval(this._decayTimer);
        this._decayTimer = null;
        for (const unsubscribe of this._unsubscribers) unsubscribe();
        this._unsubscribers = [];
        this._records.clear();
    }

    getMood(agentId) {
        return this._records.get(agentId)?.mood || normalizeMood(null);
    }

    _handleAgentSeen(agent) {
        if (!agent?.id) return;
        const now = Date.now();
        let record = this._records.get(agent.id);
        if (!record) {
            record = {
                tokenSamples: [],
                tokenHead: 0,
                wasErrored: false,
                lastErrorAt: 0,
                countedStreakKeys: new Map(),
                pushTimestamps: [],
                pushHead: 0,
                // The last event array read, and when to read it again anyway.
                gitEvents: null,
                gitEventCount: 0,
                nextEventAt: Infinity,
                mood: normalizeMood(null),
            };
            this._records.set(agent.id, record);
        }

        record.agent = agent;
        record.tokenSamples.push({ at: now, total: tokenTotal(agent) });

        // Error episodes: count the transition into ERRORED, not every poll.
        const isErrored = agent.status === AgentStatus.ERRORED;
        if (isErrored && !record.wasErrored) record.lastErrorAt = now;
        record.wasErrored = isErrored;

        // Commit/push streak from git events (deduped by event identity).
        countStreakEvents(record, now);
        this._updateMood(record, now);
    }

    _updateMood(record, now) {
        const { agent, tokenSamples, pushTimestamps } = record;
        const pushCutoff = now - MOOD_TUNING.streakWindowMs;
        let pushHead = record.pushHead;
        while (pushHead < pushTimestamps.length && pushTimestamps[pushHead] < pushCutoff) pushHead++;
        record.pushHead = pushHead = compactWindow(pushTimestamps, pushHead);
        const pushStreak = pushTimestamps.length - pushHead;
        const tokenCutoff = now - TOKEN_RATE_WINDOW_MS;
        let tokenHead = record.tokenHead;
        while (tokenHead < tokenSamples.length - 1 && tokenSamples[tokenHead].at < tokenCutoff) tokenHead++;
        record.tokenHead = tokenHead = compactWindow(tokenSamples, tokenHead);
        const oldest = tokenSamples[tokenHead];
        const latest = tokenSamples[tokenSamples.length - 1];
        // Require a real observation interval. A timer alone cannot turn a
        // short initial burst into evidence of sustained token spend.
        const tokensPerMinute = latest.at - oldest.at >= MIN_RATE_WINDOW_MS
            ? Math.max(0, latest.total - oldest.total) * 60_000 / (now - oldest.at)
            : 0;
        const mood = deriveAgentMood({
            isErrored: record.wasErrored,
            lastErrorAt: record.lastErrorAt,
            pushStreak,
            lastPushAt: pushStreak > 0 ? pushTimestamps[pushTimestamps.length - 1] : 0,
            tokensPerMinute,
            sessionTokens: latest.total,
            contextRatio: contextRatio(agent),
            isWaitingOnUser: agent.status === AgentStatus.WAITING_ON_USER,
            awaitingSince: agent.awaitingSince,
        }, now);

        // Several small decay ticks can add up to a visible change.
        const previous = record.lastEmitted ?? record.mood;
        record.mood = mood;
        agent.mood = mood;
        if (mood.type !== previous.type
            || Math.abs(mood.intensity - previous.intensity) >= INTENSITY_EMIT_STEP) {
            record.lastEmitted = mood;
            eventBus.emit(EVENTS.MOOD_CHANGED, { agent, mood, previous });
        }
    }
}
