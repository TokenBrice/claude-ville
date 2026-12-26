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

function prune(timestamps, cutoff) {
    while (timestamps.length && timestamps[0] < cutoff) timestamps.shift();
}

function pruneEventKeys(keys, cutoff) {
    for (const [key, timestamp] of keys) {
        if (timestamp < cutoff) keys.delete(key);
    }
    while (keys.size > AGENT_STREAK_KEY_LIMIT) keys.delete(keys.keys().next().value);
}

function capTimestamps(timestamps, limit) {
    timestamps.sort((a, b) => a - b);
    if (timestamps.length > limit) timestamps.splice(0, timestamps.length - limit);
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
                wasErrored: false,
                lastErrorAt: 0,
                countedStreakKeys: new Map(),
                pushTimestamps: [],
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
        const streakCutoff = now - MOOD_TUNING.streakWindowMs;
        pruneEventKeys(record.countedStreakKeys, streakCutoff);
        for (const event of agent.gitEvents || []) {
            if (!isCountableStreakEvent(event)) continue;
            const at = eventTimestamp(event);
            // Repository enrichment can surface old history in one batch. It
            // is useful context, but not a current mood or weather signal.
            if (!at || at < streakCutoff || at > now) continue;
            const key = streakEventKey(event);
            if (record.countedStreakKeys.has(key)) continue;
            record.countedStreakKeys.set(key, at);
            record.pushTimestamps.push(at);
        }
        pruneEventKeys(record.countedStreakKeys, streakCutoff);
        capTimestamps(record.pushTimestamps, AGENT_STREAK_KEY_LIMIT);
        this._updateMood(record, now);
    }

    _updateMood(record, now) {
        const { agent, tokenSamples } = record;
        prune(record.pushTimestamps, now - MOOD_TUNING.streakWindowMs);
        while (tokenSamples.length > 1 && tokenSamples[0].at < now - TOKEN_RATE_WINDOW_MS) {
            tokenSamples.shift();
        }
        const oldest = tokenSamples[0];
        const latest = tokenSamples[tokenSamples.length - 1];
        // Require a real observation interval. A timer alone cannot turn a
        // short initial burst into evidence of sustained token spend.
        const tokensPerMinute = latest.at - oldest.at >= MIN_RATE_WINDOW_MS
            ? Math.max(0, latest.total - oldest.total) * 60_000 / (now - oldest.at)
            : 0;
        const mood = deriveAgentMood({
            isErrored: record.wasErrored,
            lastErrorAt: record.lastErrorAt,
            pushStreak: record.pushTimestamps.length,
            lastPushAt: record.pushTimestamps[record.pushTimestamps.length - 1] || 0,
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
