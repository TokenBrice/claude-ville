import { Agent, normalizeChiefOfStaffScope, normalizeTodoList } from '../domain/entities/Agent.js';
import { AgentStatus } from '../domain/value-objects/AgentStatus.js';
import { isWaitingOnCrew, isWatchingOnPoll, normalizeSignalSource, resolveAgentStatus, TurnState } from '../domain/services/StatusResolver.js';
import { isScriptWrapperTool } from '../domain/services/ToolIdentity.js';
import { eventBus } from '../domain/events/DomainEvent.js';
import { EVENTS } from '../domain/events/eventNames.js';
import { dialogueIsHeldable } from '../config/dialogue.js';
import {
    createVerifiedOutcome,
    verifiedOutcomeFromGitEvent,
    verifiedOutcomeIsLive,
    verifiedOutcomeKey,
    VERIFIED_OUTCOME_EVENT,
} from '../domain/services/VerifiedOutcome.js';

import { GeneratedNameStore } from './GeneratedNameStore.js';
import { gitEventDictionariesFrom, gitEventWireFrom, rehydrateGitEvents } from './GitWireCodec.js';

// gitWorker sends these through the session wire only when no real
// session covers the repository. Display names are user-controlled.
function isRepositorySession(session) {
    return session?.provider === 'git' && session.agentType === 'repository';
}

export function countAgentSessions(sessions) {
    let count = 0;
    for (const session of sessions) {
        if (!session || isRepositorySession(session)) continue;
        const endedAt = Number(session.sessionEndedAt);
        if (Number.isFinite(endedAt) && endedAt > 0) continue;
        count++;
    }
    return count;
}

// Sessions leave the server's live roster after two quiet minutes. Keep their
// villagers present just long enough for a short parallel fan-out to still be
// readable once it finishes, then send them out through the village gate.
export const DEPARTED_AGENT_GRACE_MS = 90 * 1000;
// The grace above expires on wall-clock time, but WebSocket updates stop the
// moment the server has nothing left to report — which is exactly when the last
// villager departs. Sweep on our own cadence so departures never wait on
// unrelated traffic.
const DEPARTED_SWEEP_INTERVAL_MS = 15 * 1000;
// Bound world presence independently of Chronicle history. A 20-agent fan-out
// fits comfortably while pathological churn evicts the oldest departures.
export const MAX_DEPARTED_AGENTS = 100;

// activityAgeMs has its own minute bucket. _lastMessage carries lastMessage.
const SIGNATURE_EXCLUDED = new Set(['activityAgeMs', 'lastMessage']);
const SIGNATURE_STRING_SAMPLE = 512;
const SIGNATURE_ARRAY_ITEMS = 64;
const SIGNATURE_OBJECT_FIELDS = 32;
const SIGNATURE_FIELD_VALUE_BUDGET = 128;
const SIGNATURE_COLLECTION_VALUE_BUDGET = 1024;
const SIGNATURE_FIELD_CHARACTER_BUDGET = 1024;
const SIGNATURE_COLLECTION_CHARACTER_BUDGET = 15 * 1024;
const SIGNATURE_CHARACTER_BUDGET = 64 * 1024;
const SIGNATURE_COLLECTION_FIELDS = new Set(['sendMessages', 'workingSet', 'collisions', 'tasks', 'todos']);
// VB-7 — git events and tool results change in place anywhere in the list (an
// outcome settles, a PR URL attaches, a rescan or a landed-sha patch restamps
// a row). Every row mixes a compact key of its identity and those fields
// instead of a sampled head and tail, bounded per row and per list.
const RESULT_FIELDS = ['id', 'status', 'success', 'exitCode', 'ts', 'completedAt', 'label',
    'noOutput', 'detail', 'exitCodeSource', 'tool', 'durationMs', 'source'];
const GIT_FIELDS = ['id', 'status', 'success', 'exitCode', 'exit_code', 'sha', 'url', 'number', 'prNumber', 'pr',
    'title', 'type', 'ts', 'completedAt', 'sessionId', 'label', 'scanSeq', 'upToDate', 'deleted', 'dryRun', 'inferred',
    'unresolved', 'repoRoot', 'repository', 'branch', 'targetRef', 'upstream', 'attribution'];
const LANDED_SHA_LIMIT = 200; // adapters/lib/gitWireCodec.js GIT_LANDED_SHAS_MAX
const GIT_BRANCH_LIMIT = 64;
const SIGNATURE_KEYED_ROW_LIMIT = 2048;
const SIGNATURE_KEY_PART_CHARACTERS = 160;
// Outcomes stay live for 10 s. Remembering a key well past that means it can
// only be forgotten once a re-scan could no longer emit it again. A count cap
// would forget live keys during a burst and replay them.
const VERIFIED_OUTCOME_KEY_TTL_MS = 30_000;
const EXECUTION_TASK_LIMIT = 12;
// Mirrors the adapter contract's bounded last-result summary (adapters/toolResults.js).
const LAST_RESULT_LIMIT = 5;

// PV-2 — `{ count, kinds, since }` of the background work a closed turn
// still waits on (adapters/README.md), else null.
function normalizeBackgroundPending(value) {
    const count = Math.trunc(Number(value?.count));
    if (!Number.isFinite(count) || count <= 0) return null;
    const since = Number(value.since);
    return {
        count,
        kinds: Array.isArray(value.kinds)
            ? value.kinds.filter(kind => typeof kind === 'string' && kind).slice(0, 4).map(kind => kind.slice(0, 32))
            : [],
        since: value.since != null && Number.isFinite(since) ? since : null,
    };
}

function normalizeExecutionTaskSubject(value) {
    if (typeof value !== 'string') return '';
    const subject = value
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/(^|[\s"'([{=])((?:\/|[A-Za-z]:[\\/])(?:[^\s"'`<>()[\]{};,]+))/g, '$1[path]');
    if (!subject) return '';
    return subject.length <= 120 ? subject : `${subject.slice(0, 119).trimEnd()}…`;
}

function normalizeExecutionTaskStatus(value) {
    return String(value || 'unknown')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64) || 'unknown';
}

function normalizeExecutionTaskProgress(value) {
    if (!value || typeof value !== 'object') return null;
    const total = Number(value.total);
    const done = Number(value.done);
    if (!Number.isFinite(total) || !Number.isFinite(done)) return null;
    const normalizedTotal = Math.max(0, Math.trunc(total));
    const source = value.source === 'exact' || value.source === 'inferred'
        ? value.source
        : null;
    if (!source) return null;
    return {
        done: Math.min(normalizedTotal, Math.max(0, Math.trunc(done))),
        total: normalizedTotal,
        source,
    };
}

function shortText(value, max) {
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

function normalizeCrewProgress(value) {
    const { started, done, failed, source } = value || {};
    if (![started, done, failed].every(count => Number.isInteger(count) && count >= 0) || done + failed > started) return null;
    if (source !== 'workflow' && source !== 'hobotnica') return null;
    return { started, done, failed, phase: shortText(value.phase, 80), source };
}

function normalizeCrewCost(value) {
    const { usd, agents } = value || {};
    if (!Number.isFinite(usd) || usd < 0 || !Number.isInteger(agents) || agents < 1) return null;
    return { usd, agents, availability: value.availability === 'observed' ? 'observed' : 'partial' };
}

function normalizeHost(value) {
    if (!value || typeof value !== 'object') return null;
    const id = typeof value.id === 'string' ? value.id.trim().slice(0, 32) : '';
    if (!id) return null;
    const label = typeof value.label === 'string' && value.label.trim()
        ? value.label.trim().slice(0, 48)
        : id;
    return {
        id,
        label,
        remote: value.remote === true,
    };
}

function mixDigestCode(state, code) {
    state.a = Math.imul(state.a ^ code, 16777619);
    state.b = Math.imul(state.b ^ code, 2246822519);
}

function mixDigestString(state, value, budget = null) {
    const text = String(value);
    mixDigestCode(state, text.length & 0xffff);
    mixDigestCode(state, text.length >>> 16);
    const globalRemaining = Math.max(0, SIGNATURE_CHARACTER_BUDGET - state.characters);
    const fieldRemaining = budget
        ? Math.max(0, budget.characterLimit - budget.characters)
        : globalRemaining;
    const remaining = Math.min(globalRemaining, fieldRemaining);
    const sampleSize = Math.min(SIGNATURE_STRING_SAMPLE, remaining);
    if (sampleSize <= 0) return;
    if (text.length <= sampleSize) {
        for (let index = 0; index < text.length; index++) mixDigestCode(state, text.charCodeAt(index));
        state.characters += text.length;
        if (budget) budget.characters += text.length;
        return;
    }

    const head = Math.floor(sampleSize * 0.4);
    const tail = Math.floor(sampleSize * 0.4);
    const middle = sampleSize - head - tail;
    for (let index = 0; index < head; index++) mixDigestCode(state, text.charCodeAt(index));
    for (let index = 1; index <= middle; index++) {
        const sourceIndex = Math.floor(index * (text.length - 1) / (middle + 1));
        mixDigestCode(state, text.charCodeAt(sourceIndex));
    }
    for (let index = text.length - tail; index < text.length; index++) {
        mixDigestCode(state, text.charCodeAt(index));
    }
    state.characters += sampleSize;
    if (budget) budget.characters += sampleSize;
}

function mixDigestValue(state, value, depth = 0, budget = null) {
    if (!budget || budget.values >= budget.valueLimit || depth > 4) return;
    budget.values++;
    state.values++;
    if (value === null || value === undefined) {
        mixDigestString(state, value === null ? 'null' : 'undefined', budget);
        return;
    }
    const type = typeof value;
    mixDigestString(state, type, budget);
    if (type === 'string') {
        mixDigestString(state, value, budget);
        return;
    }
    if (type === 'number' || type === 'boolean' || type === 'bigint') {
        mixDigestString(state, value, budget);
        return;
    }
    if (Array.isArray(value)) {
        mixDigestString(state, value.length, budget);
        const headCount = value.length > SIGNATURE_ARRAY_ITEMS ? 8 : value.length;
        const tailStart = value.length > SIGNATURE_ARRAY_ITEMS
            ? Math.max(headCount, value.length - (SIGNATURE_ARRAY_ITEMS - headCount))
            : value.length;
        for (let index = 0; index < headCount; index++) {
            mixDigestValue(state, value[index], depth + 1, budget);
        }
        for (let index = tailStart; index < value.length; index++) {
            mixDigestValue(state, value[index], depth + 1, budget);
        }
        return;
    }
    if (type !== 'object') return;

    let fieldCount = 0;
    for (const key in value) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        if (fieldCount >= SIGNATURE_OBJECT_FIELDS || budget.values >= budget.valueLimit) {
            mixDigestString(state, '[more-fields]', budget);
            break;
        }
        fieldCount++;
        mixDigestString(state, key, budget);
        mixDigestValue(state, value[key], depth + 1, budget);
    }
}

function mixDigestKeyPart(state, value) {
    const text = value === undefined ? '\u0000' : String(value);
    const length = Math.min(text.length, SIGNATURE_KEY_PART_CHARACTERS);
    mixDigestCode(state, length);
    for (let index = 0; index < length; index++) mixDigestCode(state, text.charCodeAt(index));
}

// VB-16 — the server re-stamps `freshness.observedAt` and `ageMs` on every
// collect. Only the state and the observation minute count as a change, as
// the activity age counts by minute, so a re-stamp alone never re-upserts.
function freshnessDigestValue(freshness) {
    if (!freshness || typeof freshness !== 'object') return freshness ?? null;
    const observedAt = freshness.observedAt == null ? NaN : Number(freshness.observedAt);
    return [freshness.state ?? null, Number.isFinite(observedAt) ? Math.floor(observedAt / 60_000) : null];
}

// One `id:status:sha:url` key per row (outcome, label, scan and landed set
// included), so an edit at any index changes the digest.
function mixDigestKeyedRows(state, rows, fields) {
    if (!Array.isArray(rows)) {
        mixDigestKeyPart(state, rows === null ? 'null' : typeof rows);
        return 0;
    }
    mixDigestKeyPart(state, rows.length);
    const count = Math.min(rows.length, SIGNATURE_KEYED_ROW_LIMIT);
    for (let index = 0; index < count; index++) {
        const row = rows[index];
        if (!row || typeof row !== 'object') {
            mixDigestKeyPart(state, row);
            continue;
        }
        for (const field of fields) mixDigestKeyPart(state, row[field]);
        if (fields === GIT_FIELDS) {
            const branches = Array.isArray(row.branches) ? row.branches : null;
            mixDigestKeyPart(state, branches?.length);
            const branchCount = Math.min(branches?.length || 0, GIT_BRANCH_LIMIT);
            for (let i = 0; i < branchCount; i++) mixDigestKeyPart(state, branches[i]);
            const landed = Array.isArray(row.landedShas) ? row.landedShas : null;
            mixDigestKeyPart(state, landed?.length);
            const size = Math.min(landed?.length || 0, LANDED_SHA_LIMIT);
            for (let i = 0; i < size; i++) mixDigestKeyPart(state, landed[i]);
        }
    }
    return count;
}

function activityAgeMinute(ageMs) {
    return Number.isFinite(ageMs) ? Math.floor(ageMs / 60_000) : null;
}

/**
 * Fixed-size signature for the fields retained by an Agent. Work is bounded by
 * sampled strings, recent array rows, recursion depth, and per-field work
 * budgets, so one large collection cannot starve later fields or force a
 * second full-payload serialization. Git events and tool results mix one
 * bounded key per row instead (VB-7), outside those budgets.
 */
export function digestAgentPayload(payload, diagnostics = null) {
    const state = {
        a: 2166136261,
        b: 2654435761,
        characters: 0,
        values: 0,
    };
    let keyedRows = 0;
    for (const field of Object.keys(payload || {})) {
        if (SIGNATURE_EXCLUDED.has(field)) continue;
        mixDigestString(state, field);
        if (field === 'gitEvents' || field === 'lastResults') {
            keyedRows += mixDigestKeyedRows(state, payload[field], field === 'gitEvents' ? GIT_FIELDS : RESULT_FIELDS);
            continue;
        }
        const collection = SIGNATURE_COLLECTION_FIELDS.has(field);
        const budget = {
            values: 0,
            valueLimit: collection
                ? SIGNATURE_COLLECTION_VALUE_BUDGET
                : SIGNATURE_FIELD_VALUE_BUDGET,
            characters: 0,
            characterLimit: collection
                ? SIGNATURE_COLLECTION_CHARACTER_BUDGET
                : SIGNATURE_FIELD_CHARACTER_BUDGET,
        };
        mixDigestValue(state, field === 'freshness' ? freshnessDigestValue(payload?.freshness) : payload?.[field], 0, budget);
    }
    mixDigestString(state, 'activityAgeMinute');
    mixDigestValue(state, activityAgeMinute(payload?.activityAgeMs), 0, {
        values: 0,
        valueLimit: SIGNATURE_FIELD_VALUE_BUDGET,
        characters: 0,
        characterLimit: SIGNATURE_FIELD_CHARACTER_BUDGET,
    });
    if (diagnostics && typeof diagnostics === 'object') {
        diagnostics.characters = state.characters;
        diagnostics.values = state.values;
        diagnostics.keyedRows = keyedRows;
    }
    return `${(state.a >>> 0).toString(16).padStart(8, '0')}${(state.b >>> 0).toString(16).padStart(8, '0')}`;
}

export class AgentManager {
    constructor(world, dataSource, { clock = Date.now } = {}) {
        this.world = world;
        this.dataSource = dataSource;
        this._clock = typeof clock === 'function' ? clock : Date.now;
        this._teamMembers = new Map();
        this._agentSignatures = new Map();
        this._generatedNameStore = new GeneratedNameStore(world, () => this._now());
        // Emitted outcome key -> emission time, oldest first.
        this._verifiedOutcomeKeys = new Map();
        this._verifiedGitScans = new WeakMap();
        this._sessionGitEvents = new Map();
        this._departureSweepTimer = null;
        this._statusTickTimer = null;
        this._stopped = false;
        this._unsubscribeVerifiedMilestones = [
            eventBus.on(EVENTS.CHRONICLE_MILESTONE, (record) => this._noteVerifiedMilestone(record)),
            eventBus.on(EVENTS.CHRONICLE_MILESTONE_BANNER, (record) => this._noteVerifiedMilestone(record)),
        ];
    }

    _buildTeamMembers(teams) {
        const teamMembers = new Map();
        for (const team of teams) {
            if (team.members) {
                for (const member of team.members) {
                    teamMembers.set(member.agentId, {
                        name: member.name,
                        teamName: team.teamName || team.name,
                        agentType: member.agentType,
                        model: member.model,
                    });
                }
            }
        }
        return teamMembers;
    }

    async loadInitialData({ signal = null } = {}) {
        const [sessions, teams] = await Promise.all([
            this.dataSource.getSessions({ signal }),
            this.dataSource.getTeams({ signal }),
        ]);
        if (signal?.aborted || this._stopped) return;
        this.handleWebSocketMessage({ sessions, teams });
        return sessions;
    }

    handleWebSocketMessage(data) {
        const { sessions } = data;
        if (!Array.isArray(sessions)) return;
        eventBus.runBatch(() => this._applyRoster(data, sessions));
    }

    _applyRoster(data, sessions) {
        const changedIds = data.changes && !data.changes.shared
            ? new Set(data.changes.sessionIds)
            : null;

        if (data.teams && !changedIds) {
            this._teamMembers = this._buildTeamMembers(data.teams);
        }

        const currentIds = new Set();
        const repositorySources = new Map();
        const supersessions = [];
        const ended = [];
        const gitEventWire = this._gitEventWireFrom(data, sessions);
        const collisionsByAgent = this._collisionsByAgent(data.collisions || sessions.collisions);
        let failures = 0;
        let firstError = null;
        const generatedNames = this._generatedNameStore;
        let invalidIdentities;
        try {
            generatedNames.rosterBatchIdentities = generatedNames.rosterIdentityKeys(sessions, this._teamMembers);
        } catch {
            // Keep the rest of the roster protected if a malformed identity fails the batch.
            invalidIdentities = new Map();
            const keys = new Set();
            for (const session of sessions) {
                try {
                    for (const key of generatedNames.rosterIdentityKeys([session], this._teamMembers)) keys.add(key);
                } catch (error) {
                    invalidIdentities.set(session, error);
                }
            }
            generatedNames.rosterBatchIdentities = keys;
        }
        for (const session of sessions) {
            // A malformed session skips only itself, including during the identity and handoff reads.
            try {
                const id = session.sessionId;
                if (isRepositorySession(session)) {
                    // Even delta messages carry the reconstructed roster. Drop
                    // missing sources immediately, without a villager's grace period.
                    let source = this.world.repositoryGitSources?.get(id);
                    if (!source || !changedIds || changedIds.has(String(id))) {
                        source = {
                            sessionId: id,
                            provider: 'git',
                            projectPath: session.project,
                            repoRoot: session.repoRoot,
                            worktree: session.worktree,
                            gitEvents: this._gitEventsForSession(session, gitEventWire),
                        };
                        eventBus.emit(EVENTS.REPOSITORY_GIT_UPDATED, source);
                    }
                    repositorySources.set(id, source);
                    this._noteVerifiedGitOutcomes(session, source.gitEvents);
                    continue;
                }
                currentIds.add(id);
                const fromId = typeof session.supersedes === 'string' ? session.supersedes.trim() : '';
                const toId = typeof id === 'string' ? id.trim() : '';
                if (fromId && toId && fromId !== toId) supersessions.push([fromId, toId]);
                if (invalidIdentities?.has(session)) throw invalidIdentities.get(session);
                const wireId = String(id);
                if (changedIds && !changedIds.has(wireId) && this._refreshUnchangedSession(session)) continue;
                const closed = this._upsertAgent(
                    session,
                    this._teamMembers,
                    gitEventWire,
                    collisionsByAgent.get(wireId) || [],
                );
                if (closed) ended.push(closed);
            } catch (err) {
                failures++;
                firstError ??= err;
            }
        }
        generatedNames.rosterBatchIdentities = null;
        this.world.repositoryGitSources = repositorySources;
        for (const id of this._sessionGitEvents.keys()) {
            if (!currentIds.has(id) && !repositorySources.has(id)) this._sessionGitEvents.delete(id);
        }
        if (failures) this._noteIngestFailures(failures, firstError);

        this._emittedSupersedes ??= new Set();
        for (const [fromId, toId] of supersessions) {
            const pairKey = `${fromId}::${toId}`;
            if (this._emittedSupersedes.has(pairKey)) continue;
            const successor = this.world.agents.get(toId);
            if (!successor || successor.isDeparted) continue;
            this._emittedSupersedes.add(pairKey);
            if (this._emittedSupersedes.size > 512) {
                const oldest = this._emittedSupersedes.values().next().value;
                if (oldest !== undefined) this._emittedSupersedes.delete(oldest);
            }
            eventBus.emit(EVENTS.AGENT_SUPERSEDED, { fromId, toId, agent: successor });
        }

        this._rememberChildren();
        // A parent can arrive later in the same roster than its final child.
        for (const child of ended) {
            if (child.parentSessionId) {
                this.world.agents.get(child.parentSessionId)?.seenChildren?.set(child.id, child.status === AgentStatus.COMPLETED);
            }
            if (this.world.agents.has(child.id)) this.world.removeAgent(child.id);
        }
        this._sweepDepartedAgents(currentIds);
    }

    _rememberChildren() {
        for (const child of this.world.agents.values()) {
            if (child.isDeparted || !child.parentSessionId) continue;
            this.world.agents.get(child.parentSessionId)?.seenChildren?.set(child.id, child.status === AgentStatus.COMPLETED);
        }
    }

    // Counted for diagnostics; warned at most once a minute so a session that
    // stays malformed cannot flood the console at the update rate.
    _noteIngestFailures(count, error) {
        this.ingestErrors = (this.ingestErrors || 0) + count;
        const now = this._now();
        if (this._lastIngestWarnAt && now - this._lastIngestWarnAt < 60_000) return;
        this._lastIngestWarnAt = now;
        console.warn(`[AgentManager] ${count} session(s) failed to ingest; the rest of the update applied:`, error?.message || error);
    }

    /**
     * Advance the departed-villager lifecycle: mark newly missing sessions as
     * departed, then remove the ones whose grace has run out so the renderer
     * can walk them out through the village gate.
     *
     * @param {Set<string>|null} liveIds Sessions present in the update that
     *   triggered this sweep, or null for a timer sweep, where every villager
     *   already in the World keeps whatever presence it currently has.
     */
    _sweepDepartedAgents(liveIds = null) {
        // Missing sessions linger as departed villagers. COMPLETED is an
        // existing compatibility projection for UI counters; the
        // departedAt marker, not status, owns this presence lifecycle.
        const now = this._now();
        const toRemove = [];
        for (const [id, agent] of this.world.agents) {
            if (liveIds?.has(id)) continue;
            if (agent.isDeparted) {
                this._agentSignatures.delete(id);
                if (now - agent.departedAt >= DEPARTED_AGENT_GRACE_MS) {
                    toRemove.push(id);
                }
            } else if (liveIds) {
                // Only a roster update can tell us a live villager has gone
                // missing; a timer sweep never demotes one on its own.
                this._agentSignatures.delete(id);
                this.world.updateAgent(id, {
                    status: AgentStatus.COMPLETED,
                    departedAt: now,
                    currentTool: null,
                    currentToolInput: null,
                    pendingTool: null,
                    script: null,
                    waitReason: null,
                    awaitingSince: null,
                    resident: false,
                    dialogue: null,
                });
            }
        }
        for (const id of toRemove) {
            this.world.removeAgent(id);
        }
        this._evictDepartedOverflow();
    }

    /**
     * Start the wall-clock sweep. Without it a departed villager only leaves
     * when some unrelated session change wakes a broadcast, so the last agents
     * of a run stand frozen in the village until the page is reloaded.
     */
    startDepartureSweep({ intervalMs = DEPARTED_SWEEP_INTERVAL_MS } = {}) {
        if (this._departureSweepTimer || typeof setInterval !== 'function') return;
        this._departureSweepTimer = setInterval(() => {
            // One batch per sweep: a wave of departures costs batch-aware
            // listeners a single refresh.
            eventBus.runBatch(() => {
                this._pruneVerifiedOutcomeKeys(this._now());
                this._sweepDepartedAgents();
            });
        }, intervalMs);
        this._departureSweepTimer.unref?.();
    }

    stopDepartureSweep() {
        if (!this._departureSweepTimer) return;
        clearInterval(this._departureSweepTimer);
        this._departureSweepTimer = null;
    }

    startStatusTick({ intervalMs = 15_000 } = {}) {
        if (this._statusTickTimer || typeof setInterval !== 'function') return;
        this._statusTickTimer = setInterval(() => this._tickStatuses(), intervalMs);
        this._statusTickTimer.unref?.();
    }

    stopStatusTick() {
        if (!this._statusTickTimer) return;
        clearInterval(this._statusTickTimer);
        this._statusTickTimer = null;
    }

    _tickStatuses() {
        eventBus.runBatch(() => this._refreshStatuses());
    }

    _refreshStatuses() {
        const now = this._now();
        for (const agent of this.world.agents.values()) {
            if (!agent.statusInputs || agent.isDeparted) continue;
            const status = resolveAgentStatus({
                ...agent.statusInputs,
                lastActivity: agent.lastSessionActivity,
                turnState: agent.turnState,
                waitReason: agent.waitReason,
                pendingTool: agent.pendingTool,
                backgroundPending: agent.backgroundPending,
                lastTool: agent.lastTool,
                lastMessage: agent.lastMessage,
                gitEvents: agent.gitEvents,
            }, { now });
            if (status === agent.status) continue;
            // A status aging out is not new session activity.
            Object.assign(agent, this._currentToolFields(agent, status, agent.script), {
                status,
                activityAgeMs: agent.lastSessionActivity ? Math.max(0, now - agent.lastSessionActivity) : null,
            });
            this._agentSignatures.delete(agent.id);
            eventBus.emit(EVENTS.AGENT_UPDATED, agent);
        }
    }

    stop() {
        this._stopped = true;
        this.stopDepartureSweep();
        this.stopStatusTick();
        for (const unsubscribe of this._unsubscribeVerifiedMilestones) unsubscribe?.();
        this._unsubscribeVerifiedMilestones = [];
        this._generatedNameStore?.dispose?.();
    }

    _evictDepartedOverflow() {
        const departed = [...this.world.agents.values()]
            .filter(agent => agent.isDeparted)
            .sort((a, b) => a.departedAt - b.departedAt || String(a.id).localeCompare(String(b.id)));
        const overflow = departed.length - MAX_DEPARTED_AGENTS;
        for (let index = 0; index < overflow; index++) {
            const id = departed[index].id;
            this._agentSignatures.delete(id);
            this.world.removeAgent(id);
        }
    }

    _now() {
        const now = Number(this._clock());
        return Number.isFinite(now) ? now : Date.now();
    }

    _refreshUnchangedSession(session) {
        const existing = this.world.agents.get(session.sessionId);
        if (!existing || existing.isDeparted) return false;
        // Even an untouched row can cross a status threshold or an age bucket.
        const { status, activityAgeMs } = this._sessionTiming(session, existing.gitEvents);
        if (status !== existing.status || activityAgeMinute(activityAgeMs) !== activityAgeMinute(existing.activityAgeMs)) return false;
        this._refreshUnchangedAgent(existing, activityAgeMs);
        this._noteVerifiedGitOutcomes(session, existing.gitEvents);
        return true;
    }

    _upsertAgent(session, teamMembers, gitEventWire = null, collisions = []) {
        const id = session.sessionId;
        const existing = this.world.agents.get(id);
        const payload = this._sessionToAgentPayload(session, teamMembers, gitEventWire, collisions);
        this._noteVerifiedGitOutcomes(session, payload.gitEvents);
        // An explicit provider end removes presence now. Removal owns the
        // existing gate staging; a repeated closed transcript never re-adds a
        // body, while a resumed session (end cleared) takes the normal arrival.
        if (payload.sessionEndedAt) {
            this._agentSignatures.delete(id);
            if (existing) {
                this.world.updateAgent(id, {
                    sessionEndedAt: payload.sessionEndedAt,
                    gitEvents: payload.gitEvents,
                    lastResults: payload.lastResults,
                    tokens: payload.tokens ?? existing.tokens,
                    estimatedCost: payload.estimatedCost ?? existing.estimatedCost,
                    cost: payload.cost ?? existing.cost,
                    crewCost: payload.crewCost ?? existing.crewCost,
                    compactions: payload.compactions ?? existing.compactions,
                    compactionCount: payload.compactionCount ?? existing.compactionCount,
                });
            }
            return { id, parentSessionId: payload.parentSessionId || existing?.parentSessionId, status: payload.status };
        }
        const signature = this._agentSignature(payload);

        if (existing) {
            if (!existing.isDeparted && this._agentSignatures.get(id) === signature) {
                this._refreshUnchangedAgent(existing, payload.activityAgeMs);
                return;
            }
            this._agentSignatures.set(id, signature);
            const { id: _id, provider: _provider, lastMessage: _lastMessage, ...agentData } = payload;
            agentData.projectPath ||= existing.projectPath;
            agentData.departedAt = null;
            this.world.updateAgent(id, agentData);
        } else {
            this._agentSignatures.set(id, signature);
            const agent = new Agent(payload);
            this._generatedNameStore.assign(agent);
            this.world.addAgent(agent);
        }
    }

    _refreshUnchangedAgent(agent, activityAgeMs) {
        agent.activityAgeMs = activityAgeMs;
        agent.lastActive = this._now();
    }

    _agentSignature(payload) {
        return digestAgentPayload(payload);
    }

    _sessionTiming(session, gitEvents) {
        const now = this._now();
        const needsGitEvents = gitEvents !== session.gitEvents
            && (gitEvents.length > 0 || Array.isArray(session.gitEvents));
        const status = resolveAgentStatus(needsGitEvents ? { ...session, gitEvents } : session, { now });
        const lastSessionActivity = Number(session.lastActivity || 0) || null;
        const activityAgeMs = lastSessionActivity ? Math.max(0, now - lastSessionActivity) : null;
        return { status, lastSessionActivity, activityAgeMs };
    }

    _currentToolFields(session, status, script) {
        const watch = status === AgentStatus.WORKING && isWatchingOnPoll(session);
        // The last real tool remains placement evidence during a script or crew wait.
        const hasFreshTool = status === AgentStatus.WORKING && !!session.lastTool && !script && !watch
            && session.turnState !== TurnState.AWAITING_INPUT && !isWaitingOnCrew(session);
        return {
            currentTool: watch ? session.pendingTool : hasFreshTool ? session.lastTool : null,
            currentToolInput: hasFreshTool ? session.lastToolInput || null : null,
        };
    }

    _noteVerifiedGitOutcomes(session, gitEvents = session?.gitEvents) {
        if (!gitEvents?.length) return;
        const agentId = session?.sessionId || session?.agentId || null;
        const project = session?.project;
        const now = this._now();
        const cached = this._verifiedGitScans.get(gitEvents);
        if (cached && cached.agentId === agentId && cached.project === project
            && cached.length === gitEvents.length
            && now >= cached.checkedAt && now < cached.recheckAt) return;

        let recheckAt = Infinity;
        for (const event of gitEvents) {
            // A repository scan can be attached to every session in a checkout.
            // Only a witnessed command attributes success to a particular body.
            const scanned = event?.attribution === 'scanned' || isRepositorySession(session)
                || event?.sourceId === 'git-upstream-status' || event?.sourceId === 'git-upstream-transition';
            const outcome = verifiedOutcomeFromGitEvent(event, { project, agentId, at: now });
            if (scanned && outcome) outcome.agentId = null;
            if (!outcome) continue;
            // Future timestamps become live without a wire edit. An untimed
            // success uses the observation clock, so it needs each new tick.
            if (outcome.at > now) recheckAt = Math.min(recheckAt, outcome.at);
            if (outcome.at === now && verifiedOutcomeFromGitEvent(event, { at: now - 1 }).at !== now) {
                recheckAt = now;
            }
            this._emitVerifiedOutcome(outcome, event?.id || event?.commandHash || event?.sha || 'git');
        }
        this._verifiedGitScans.set(gitEvents, {
            agentId, project, length: gitEvents.length, checkedAt: now, recheckAt,
        });
    }

    _noteVerifiedMilestone(record) {
        const kind = record?.kind === 'release' ? 'release' : 'milestone';
        const outcome = createVerifiedOutcome(
            kind,
            record?.project,
            record?.agentId ?? null,
            record?.startedAt ?? record?.plantedAt ?? record?.ts
        );
        this._emitVerifiedOutcome(outcome, record?.id || record?.dedupKey || record?.tier || 'milestone');
    }

    _emitVerifiedOutcome(outcome, sourceId) {
        const now = this._now();
        if (!outcome || !verifiedOutcomeIsLive(outcome, now)) return;
        const key = verifiedOutcomeKey(outcome, sourceId);
        if (!key || this._verifiedOutcomeKeys.has(key)) return;
        this._pruneVerifiedOutcomeKeys(now);
        this._verifiedOutcomeKeys.set(key, now);
        eventBus.emit(VERIFIED_OUTCOME_EVENT, outcome);
    }

    _pruneVerifiedOutcomeKeys(now) {
        for (const [key, emittedAt] of this._verifiedOutcomeKeys) {
            // The absolute age also drops keys stranded by a clock set back.
            if (Math.abs(now - emittedAt) < VERIFIED_OUTCOME_KEY_TTL_MS) break;
            this._verifiedOutcomeKeys.delete(key);
        }
    }

    get _generatedNames() {
        return this._generatedNameStore.names;
    }

    _generatedNameFor(identityKey) {
        return this._generatedNameStore.lookup(identityKey);
    }

    _rememberGeneratedName(identityKey, name) {
        this._generatedNameStore.remember(identityKey, name);
    }

    _sessionToAgentPayload(session, teamMembers, gitEventWire = null, collisions = []) {
        const id = session.sessionId;
        const teamInfo = teamMembers ? teamMembers.get(session.agentId) : null;
        const agentName = teamInfo?.name || session.name || session.agentName || null;
        const gitEvents = this._gitEventsForSession(session, gitEventWire);
        const { status, lastSessionActivity, activityAgeMs } = this._sessionTiming(session, gitEvents);
        const wireScript = session.script;
        const script = isScriptWrapperTool(wireScript?.tool) && Number.isFinite(wireScript.since)
            ? {
                tool: wireScript.tool,
                description: typeof wireScript.description === 'string' ? wireScript.description : null,
                since: wireScript.since,
            }
            : null;
        const signalSource = normalizeSignalSource(session.signalSource);
        // normalizeSession validates the question tool before sending transcript text.
        const transcriptQuestion = signalSource === 'transcript'
            && session.turnState === TurnState.TOOL_PENDING
            && session.waitReason === 'question';
        const canShowPrompt = signalSource === 'hook' || signalSource === 'registry' || signalSource === 'push' || transcriptQuestion;

        // Team name is an explicit provider field. Do not infer it from project
        // paths; Codex/Gemini intentionally degrade to null.
        const teamName = teamInfo?.teamName
            || session.teamName
            || null;

        return {
            id,
            agentId: session.agentId || null,
            subagentKind: typeof session.subagentKind === 'string' && session.subagentKind.trim()
                ? session.subagentKind.trim().slice(0, 128)
                : null,
            agentName,
            agentType: session.agentType || null,
            agentPath: typeof session.agentPath === 'string' && session.agentPath ? session.agentPath.slice(0, 512) : null,
            parentSessionId: session.parentSessionId || null,
            // PV-15 — the main session a nested crew belongs to.
            rootSessionId: session.rootSessionId || null,
            workflowId: session.workflowId || null,
            workflowName: session.workflowName || null,
            workflowPhase: shortText(session.workflowPhase, 80),
            crewProgress: normalizeCrewProgress(session.crewProgress),
            crewCost: normalizeCrewCost(session.crewCost),
            waveId: typeof session.waveId === 'string' && session.waveId.trim()
                ? session.waveId.trim().slice(0, 128)
                : null,
            supersedes: typeof session.supersedes === 'string' && session.supersedes.trim()
                ? session.supersedes.trim().slice(0, 256)
                : null,
            hobotnica: session.hobotnica && typeof session.hobotnica === 'object'
                && typeof session.hobotnica.threadId === 'string' && session.hobotnica.threadId.trim()
                ? { ...session.hobotnica }
                : null,
            chiefOfStaffScope: normalizeChiefOfStaffScope(
                session.chiefOfStaffScope ?? session.hobotnica?.chiefOfStaffScope
            ),
            compactions: Array.isArray(session.compactions) ? session.compactions.slice(-4) : null,
            compactionCount: Array.isArray(session.compactions)
                ? (Number.isInteger(session.compactionCount) && session.compactionCount >= session.compactions.length
                    ? session.compactionCount
                    : session.compactions.length)
                : null,
            model: teamInfo?.model || session.model || 'unknown',
            effort: session.reasoningEffort || session.effort || null,
            status,
            statusInputs: {
                status: session.status,
                apiError: Number.isInteger(session.apiError?.status) || session.apiError?.kind
                    ? { status: session.apiError.status, kind: session.apiError.kind }
                    : Boolean(session.apiError),
                openQuestion: Boolean(session.openQuestion),
                rateLimit: session.rateLimit?.enforced === true ? { enforced: true } : null,
            },
            role: teamInfo?.agentType || session.agentType || 'general',
            teamName,
            // FK-7 — the colour name Claude Code gave a teammate ('blue').
            agentColor: typeof session.agentColor === 'string' && session.agentColor.trim()
                ? session.agentColor.trim().toLowerCase().slice(0, 32)
                : null,
            tokens: session.tokenUsage || null,
            estimatedCost: session.estimatedCost !== null
                && session.estimatedCost !== undefined
                && Number.isFinite(Number(session.estimatedCost))
                ? Number(session.estimatedCost)
                : null,
            cost: session.cost && typeof session.cost === 'object' ? { ...session.cost } : null,
            taskProgress: normalizeExecutionTaskProgress(session.taskProgress),
            tasks: Array.isArray(session.tasks)
                ? session.tasks.slice(0, EXECUTION_TASK_LIMIT).flatMap((task) => {
                    const subject = normalizeExecutionTaskSubject(task?.subject);
                    return subject
                        ? [{ subject, status: normalizeExecutionTaskStatus(task?.status) }]
                        : [];
                })
                : [],
            todos: normalizeTodoList(session.todos),
            ...this._currentToolFields(session, status, script),
            lastTool: session.lastTool || null,
            lastToolInput: session.lastToolInput || null,
            lastPrompt: typeof session.lastPrompt === 'string' && session.lastPrompt.trim()
                ? session.lastPrompt.trim().slice(0, 200)
                : null,
            gitBranch: typeof session.gitBranch === 'string' && session.gitBranch.trim()
                ? session.gitBranch.trim().slice(0, 256)
                : null,
            // Harbor wire contract v1: the session's repo (main worktree) and
            // checkout, so harbor and colour group a worktree with its repo.
            repoRoot: typeof session.repoRoot === 'string' && session.repoRoot ? session.repoRoot : null,
            worktree: session.worktree && typeof session.worktree === 'object'
                ? { name: String(session.worktree.name || ''), path: String(session.worktree.path || ''), isMain: session.worktree.isMain === true }
                : null,
            gitEvents,
            permissionMode: session.permissionMode ?? null,
            turnState: session.turnState ?? 'unknown',
            backgroundPending: normalizeBackgroundPending(session.backgroundPending),
            pendingTool: session.pendingTool ?? null,
            script,
            pendingSince: session.pendingSince !== null
                && session.pendingSince !== undefined
                && Number.isFinite(Number(session.pendingSince))
                ? Number(session.pendingSince)
                : null,
            waitReason: session.waitReason ?? null,
            awaitingSince: session.awaitingSince !== null
                && session.awaitingSince !== undefined
                && Number.isFinite(Number(session.awaitingSince))
                ? Number(session.awaitingSince)
                : null,
            turnStartedAt: session.turnStartedAt !== null
                && session.turnStartedAt !== undefined
                && Number.isFinite(Number(session.turnStartedAt))
                ? Number(session.turnStartedAt)
                : null,
            sessionEndedAt: session.sessionEndedAt != null
                && Number.isFinite(Number(session.sessionEndedAt))
                && Number(session.sessionEndedAt) > 0
                ? Number(session.sessionEndedAt)
                : null,
            headless: session.headless === true,
            settledAt: Number(session.settledAt) > 0 ? Number(session.settledAt) : null,
            lastTurnDurationMs: session.lastTurnDurationMs !== null
                && session.lastTurnDurationMs !== undefined
                && Number.isFinite(Number(session.lastTurnDurationMs))
                ? Math.max(0, Number(session.lastTurnDurationMs))
                : null,
            signalSource,
            promptDetail: canShowPrompt && typeof session.promptDetail === 'string'
                ? session.promptDetail.slice(0, 200).trim() || null
                : null,
            signalCertainty: session.signalCertainty || 'unavailable',
            signalObservedAt: session.signalObservedAt ?? null,
            signalStale: session.signalStale === true,
            freshness: session.freshness || null,
            workingSet: Array.isArray(session.workingSet) ? session.workingSet.slice(0, 16) : [],
            lastResults: Array.isArray(session.lastResults)
                ? session.lastResults.slice(0, LAST_RESULT_LIMIT)
                : [],
            collisions: Array.isArray(collisions) ? collisions : [],
            resident: session.resident === true,
            sendMessages: Array.isArray(session.sendMessages) ? session.sendMessages : [],
            lastSessionActivity,
            activityAgeMs,
            _lastMessage: session.lastMessage || null,
            lastMessage: session.lastMessage,
            dialogue: this._retainedDialogue(session, status, id),
            name: agentName || null,
            _customName: !!agentName,
            userNamed: session.userNamed === true,
            projectPath: session.project || null,
            provider: session.provider || 'claude',
            host: normalizeHost(session.host),
        };
    }

    _collisionsByAgent(collisions) {
        if (this._collisionIndex && this._collisionIndex.source === collisions) return this._collisionIndex.byAgent;
        const byAgent = new Map();
        for (const collision of Array.isArray(collisions) ? collisions : []) {
            if (!collision || !Array.isArray(collision.agents)) continue;
            const obsById = Array.isArray(collision.observations) && collision.kind !== 'write-write-worktree'
                ? new Map(collision.observations.map((obs) => [String(obs?.agentId || ''), obs]))
                : null;
            for (const id of collision.agents) {
                const key = String(id || '');
                if (!key) continue;
                if (!byAgent.has(key)) byAgent.set(key, []);
                const obs = obsById?.get(key);
                const projected = obs && (obs.path || obs.project)
                    ? { ...collision, path: obs.path ?? collision.path, project: obs.project ?? collision.project }
                    : collision;
                byAgent.get(key).push(projected);
            }
        }
        this._collisionIndex = { source: collisions, byAgent };
        return byAgent;
    }

    _gitEventWireFrom(primary, fallback = null) {
        const wire = this._gitEventWire;
        if (wire && wire.eventsById === (primary?.gitEventsById || fallback?.gitEventsById || null)
            && wire.fields === (primary?.gitEventFields || fallback?.gitEventFields || null)
            && wire.stringTables === (primary?.gitEventStringTables || fallback?.gitEventStringTables || null)) return wire;
        this._gitEventWire = gitEventWireFrom(primary, fallback, this._gitEventDictionariesFrom);
        return this._gitEventWire;
    }

    _gitEventDictionariesFrom(stringTables) {
        return gitEventDictionariesFrom(stringTables);
    }

    _rehydrateGitEvents(gitEvents, wire) {
        return rehydrateGitEvents(gitEvents, wire, this._gitEventDictionariesFrom);
    }

    _gitEventsForSession(session, wire) {
        const { sessionId, gitEvents } = session;
        const cached = this._sessionGitEvents.get(sessionId);
        if (cached && cached.source === gitEvents && cached.length === gitEvents?.length && cached.wire === wire) {
            return cached.events;
        }
        const events = this._rehydrateGitEvents(gitEvents, wire);
        this._sessionGitEvents.set(sessionId, { source: gitEvents, length: gitEvents?.length, wire, events });
        return events;
    }

    /**
     * Dialogue for this poll, holding a blocked agent's question in place.
     *
     * The server drops every line older than its own max age, which is right
     * for narration: a working agent's stale line describes work it has already
     * moved on from. A question is different. It stays true until it is
     * answered, and an agent blocked on the operator emits no newer text by
     * definition, so the wire simply goes quiet with the question still
     * outstanding. Keep the assistant prose it was last seen asking; every
     * other kind, and every other status, still falls silent on schedule.
     *
     * `Agent.speech()` marks the retained line as held so the tooltip discloses
     * it instead of passing an old question off as something just said.
     */
    _retainedDialogue(session, status, id) {
        const incoming = session.dialogue ?? null;
        if (incoming) return incoming;
        const previous = this.world?.agents?.get(id)?.dialogue ?? null;
        if (!previous) return null;
        return dialogueIsHeldable(status, previous.kind) ? previous : null;
    }
}
