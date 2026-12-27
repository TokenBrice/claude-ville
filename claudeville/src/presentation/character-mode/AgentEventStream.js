import { isAttentionStatus } from '../../domain/services/StatusResolver.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { classifyTool } from './VisitIntentManager.js';
import { placedToolBuilding } from './MovementRouting.js';
import { homeDistrictFor } from './HomeDistrict.js';
import { MendLedger } from './OutcomeMends.js';
import { createVerifiedOutcome, VERIFIED_OUTCOME_EVENT } from '../../domain/services/VerifiedOutcome.js';

function nowMs() {
    if (typeof performance !== 'undefined' && performance.now) return performance.now();
    return Date.now();
}

function toolKey(agent) {
    return [
        agent?.currentTool || '',
        agent?.currentToolInput || '',
        agent?.lastSessionActivity || '',
    ].join('\u001f');
}

function snapshotAgent(agent) {
    return {
        id: agent.id,
        active: !agent.isDeparted && agent.status === 'working',
        urgent: isAttentionStatus(agent.status) || agent.status === 'error',
        tool: agent.currentTool || null,
        input: agent.currentToolInput || null,
        toolKey: toolKey(agent),
        parentId: agent.parentSessionId || null,
        teamName: agent.teamName || null,
        agentType: agent.agentType || null,
        agentName: agent.agentName || null,
        subagentType: agent.subagent_type || agent.subagentType || null,
        lastTile: agent.position
            ? { tileX: agent.position.x, tileY: agent.position.y }
            : null,
    };
}

const COMMAND_LIFECYCLE_TOOLS = new Map([
    ['functions.spawn_agent', 'spawn'],
    ['spawn_agent', 'spawn'],
    ['functions.send_input', 'send_input'],
    ['send_input', 'send_input'],
    ['functions.wait_agent', 'wait'],
    ['wait_agent', 'wait'],
    ['functions.resume_agent', 'resume'],
    ['resume_agent', 'resume'],
    ['functions.close_agent', 'close'],
    ['close_agent', 'close'],
    ['invoke_subagent', 'spawn'],
    ['send_message', 'send_input'],
    ['swarm_wait', 'wait'],
]);

const TARGET_REF_KEYS = [
    'targetAgentId',
    'target_agent_id',
    'sessionId',
    'session_id',
    'agentId',
    'agent_id',
    'threadId',
    'thread_id',
    'target',
    'Recipient',
    'recipient',
    'id',
];

function commandLifecycleKind(toolName) {
    const tool = String(toolName || '');
    if (COMMAND_LIFECYCLE_TOOLS.has(tool)) return COMMAND_LIFECYCLE_TOOLS.get(tool);
    const lower = tool.toLowerCase();
    for (const [name, kind] of COMMAND_LIFECYCLE_TOOLS.entries()) {
        if (lower.includes(name.toLowerCase())) return kind;
    }
    return null;
}

function parseToolInputObject(input) {
    if (!input) return null;
    if (typeof input === 'object') return input;
    if (typeof input !== 'string') return null;
    const text = input.trim();
    if (!text) return null;
    if (/^[\[{]/.test(text)) {
        try {
            return JSON.parse(text);
        } catch {
            return null;
        }
    }
    return null;
}

function firstScalar(value) {
    if (value == null) return null;
    if (Array.isArray(value)) {
        for (const item of value) {
            const scalar = firstScalar(item);
            if (scalar) return scalar;
        }
        return null;
    }
    if (typeof value === 'object') {
        for (const key of TARGET_REF_KEYS) {
            const scalar = firstScalar(value[key]);
            if (scalar) return scalar;
        }
        return null;
    }
    const text = String(value).trim();
    return text || null;
}

function extractTargetRef(input) {
    const parsed = parseToolInputObject(input);
    if (parsed && typeof parsed === 'object') {
        for (const key of TARGET_REF_KEYS) {
            const value = firstScalar(parsed[key]);
            if (value) return value;
        }
        const targetFromList = firstScalar(parsed.targets);
        if (targetFromList) return targetFromList;
    }
    const text = String(input || '').trim();
    if (!text) return null;
    const fieldMatch = text.match(/(?:targetAgentId|target_agent_id|sessionId|session_id|agentId|agent_id|threadId|thread_id|target|recipient|id)["']?\s*[:=]\s*["']?([A-Za-z0-9_.:-]+)/i);
    if (fieldMatch?.[1]) return fieldMatch[1];
    if (/^[A-Za-z0-9_.:-]+$/.test(text)) return text;
    const bareId = text.split(/[,\s]+/).find(part => /^[A-Za-z0-9_.:-]{6,}$/.test(part));
    return bareId || null;
}

function agentDisplayName(agent) {
    return agent?.agentName || agent?.name || agent?.displayName || null;
}

function resolveVisibleAgent(world, targetRef, provider) {
    const ref = String(targetRef || '').trim();
    if (!ref || !world?.agents?.values) {
        return { targetAgentId: null, targetProviderId: null, targetName: null, confidence: 0, source: 'none' };
    }
    if (world.agents.has(ref)) {
        const agent = world.agents.get(ref);
        return { targetAgentId: ref, targetProviderId: agent?.agentId || null, targetName: agentDisplayName(agent), confidence: 1, source: 'input' };
    }
    for (const prefix of ['codex-', 'subagent-', 'kimi-', 'opencode-', 'omp-', 'antigravity-']) {
        const id = `${prefix}${ref}`;
        if (world.agents.has(id)) {
            const agent = world.agents.get(id);
            return { targetAgentId: id, targetProviderId: agent?.agentId || null, targetName: agentDisplayName(agent), confidence: 0.92, source: 'input' };
        }
    }
    for (const agent of world.agents.values()) {
        if (String(agent?.agentId || '') === ref) {
            return { targetAgentId: agent.id, targetProviderId: agent.agentId || null, targetName: agentDisplayName(agent), confidence: 0.9, source: 'provider-id' };
        }
    }
    const providerPrefix = String(provider || '').toLowerCase();
    if (providerPrefix) {
        const id = `${providerPrefix}-${ref}`;
        if (world.agents.has(id)) {
            const agent = world.agents.get(id);
            return { targetAgentId: id, targetProviderId: agent?.agentId || null, targetName: agentDisplayName(agent), confidence: 0.86, source: 'input' };
        }
    }
    const lowerRef = ref.toLowerCase();
    for (const agent of world.agents.values()) {
        const names = [agent?.agentName, agent?.name, agent?.displayName].filter(Boolean).map(name => String(name).toLowerCase());
        if (names.includes(lowerRef)) {
            return { targetAgentId: agent.id, targetProviderId: agent.agentId || null, targetName: agentDisplayName(agent), confidence: 0.45, source: 'name' };
        }
    }
    return { targetAgentId: null, targetProviderId: null, targetName: null, confidence: 0, source: 'none' };
}

function commandLifecycleFor(agent, tool, input, world) {
    const kind = commandLifecycleKind(tool);
    if (!kind) return null;
    if (kind === 'spawn' || kind === 'wait' || kind === 'close') {
        return {
            kind,
            targetRef: null,
            targetAgentId: null,
            targetProviderId: null,
            targetName: null,
            confidence: 0,
            source: 'none',
        };
    }
    const targetRef = extractTargetRef(input);
    const resolved = resolveVisibleAgent(world, targetRef, agent?.provider);
    return {
        kind,
        targetRef,
        ...resolved,
    };
}

function pairKey(aId, bId) {
    return aId < bId ? `${aId}|${bId}` : `${bId}|${aId}`;
}

// Count admission attempts, including blocked walk-ins. The renderer
// retries pending rituals every frame, even while a building is full.
const DENSE_ACTIVE_AGENTS = 160;
const RITUAL_WINDOW_MS = 250;
const BACKGROUND_ATTEMPTS = 48;
const MAX_EMITTED_TOOL_KEYS_PER_AGENT = 32;
const MAX_EMITTED_TOOL_KEYS_TOTAL = 2048;
const MAX_OBSERVED_RESULT_IDS_PER_AGENT = 16;

export class AgentEventStream {
    constructor(world, { shouldEmitToolEvent = null, shouldEmitEvent = null } = {}) {
        this.world = world;
        this.snapshots = new Map();
        this._pendingRituals = new Set();
        this._pendingAttention = new Set();
        this._ritualOrder = 0;
        this._pendingOrder = null;
        this._activeAgents = 0;
        this._selectedAgentId = null;
        this._ritualWindowEnd = -Infinity;
        this._backgroundAttempts = 0;
        this._retryOffset = 0;
        this.chatPairs = new Set();
        this._nextChatPairs = new Set();
        this.emittedToolKeys = new Set();
        this._emittedToolKeysByAgent = new Map();
        this._emittedToolKeyOwners = new Map();
        this._observedResultIdsByAgent = new Map();
        // D2 — open real-exit failures awaiting the same command's pass.
        this._mends = new MendLedger();
        // D8 — each session's own explicit plan, as last observed.
        this._plans = new Map();
        // Results that finished before the village started watching this agent
        // are recorded, never stamped: a shelf tile means "this completed while
        // you were here", not "this exists in the transcript tail".
        this._startedAt = Date.now();
        this.shouldEmitToolEvent = typeof shouldEmitToolEvent === 'function' ? shouldEmitToolEvent : null;
        this.shouldEmitEvent = typeof shouldEmitEvent === 'function' ? shouldEmitEvent : null;
        this.unsubscribers = [];

        for (const agent of this.world?.agents?.values?.() || []) {
            this._trackTool(agent);
            this._observeResults(agent, { emit: false });
            this._observePlan(agent, { emit: false });
        }

        this.unsubscribers.push(
            eventBus.on('agent:selected', agent => { this._selectedAgentId = agent?.id ?? null; }),
            eventBus.on('agent:deselected', () => { this._selectedAgentId = null; }),
            eventBus.on('agent:added', (agent) => this._onAdded(agent)),
            eventBus.on('agent:updated', (agent) => this._onUpdated(agent)),
            eventBus.on('agent:removed', (agent) => this._onRemoved(agent)),
        );
    }

    dispose() {
        for (const unsubscribe of this.unsubscribers) unsubscribe();
        this.unsubscribers = [];
        this.snapshots.clear();
        this._pendingRituals.clear();
        this._pendingAttention.clear();
        this._pendingOrder = null;
        this.chatPairs.clear();
        this._nextChatPairs.clear();
        this._activeAgents = 0;
        this._selectedAgentId = null;
        this.emittedToolKeys.clear();
        this._emittedToolKeysByAgent.clear();
        this._emittedToolKeyOwners.clear();
        this._observedResultIdsByAgent.clear();
        this._mends.clear();
        this._plans.clear();
        this.shouldEmitToolEvent = null;
        this.shouldEmitEvent = null;
    }

    setToolEventGate(shouldEmitToolEvent = null) {
        this.shouldEmitToolEvent = typeof shouldEmitToolEvent === 'function' ? shouldEmitToolEvent : null;
    }

    _canEmit(eventName, payload, agent) {
        return typeof this.shouldEmitEvent !== 'function' || this.shouldEmitEvent(eventName, payload, agent) !== false;
    }

    // Added/updated events supply the current tool. Only retry a replay
    // while a gate (e.g. a walk-in) has kept that key from being emitted.
    _trackTool(agent) {
        const snap = snapshotAgent(agent);
        const previous = this.snapshots.get(agent.id);
        this._activeAgents += Number(snap.active) - Number(previous?.active ?? false);
        snap.order = previous?.order ?? this._ritualOrder++;
        this.snapshots.set(agent.id, snap);
        const pending = Boolean(snap.tool) && !this.emittedToolKeys.has(this._emittedToolKey(agent.id, snap.toolKey));
        if (pending && snap.urgent) this._pendingAttention.add(agent.id);
        else this._pendingAttention.delete(agent.id);
        if (pending !== this._pendingRituals.has(agent.id)) {
            if (pending) this._pendingRituals.add(agent.id);
            else this._pendingRituals.delete(agent.id);
            this._pendingOrder = null;
        }
        return snap;
    }

    _admitRitual(snap, now) {
        if (this._activeAgents < DENSE_ACTIVE_AGENTS || snap.urgent || snap.id === this._selectedAgentId) return true;
        if (now >= this._ritualWindowEnd) {
            this._ritualWindowEnd = now + RITUAL_WINDOW_MS;
            this._backgroundAttempts = 0;
        }
        if (this._backgroundAttempts >= BACKGROUND_ATTEMPTS) return false;
        this._backgroundAttempts++;
        return true;
    }

    emitInitialToolEvents({ force = false, shouldEmit = null } = {}) {
        let emitted = 0;
        const gate = typeof shouldEmit === 'function' ? shouldEmit : this.shouldEmitToolEvent;
        const agents = this.world?.agents;
        if (!agents) return 0;
        const refresh = force || agents.size !== this.snapshots.size;
        if (!refresh && this._pendingRituals.size === 0) return 0;
        if (refresh) {
            for (const agent of agents.values()) this._trackTool(agent);
        }
        const dense = this._activeAgents >= DENSE_ACTIVE_AGENTS;
        const now = nowMs();
        // A full window with no priority work needs no roster walk at all.
        if (!force && dense && now < this._ritualWindowEnd && this._backgroundAttempts >= BACKGROUND_ATTEMPTS
            && !this._pendingAttention.size && !this._pendingRituals.has(this._selectedAgentId)) return 0;
        // Keep roster order for ordinary crowds. In dense crowds rotate
        // retries so blocked walk-ins at the front cannot starve later ones.
        const ids = force ? [...agents.keys()] : (this._pendingOrder ||= [...this._pendingRituals]
            .sort((a, b) => this.snapshots.get(a).order - this.snapshots.get(b).order));
        const start = dense && !force ? this._retryOffset : 0;
        for (let i = 0; i < ids.length; i++) {
            const index = (start + i) % ids.length;
            const id = ids[index];
            const snap = this.snapshots.get(id);
            if (!snap?.tool || !this._admitRitual(snap, now)) continue;
            if (dense && !snap.urgent && id !== this._selectedAgentId) this._retryOffset = index + 1;
            const agent = agents.get(id);
            if (!agent) continue;

            const emittedKey = this._emittedToolKey(agent.id, snap.toolKey);
            if (!force && this.emittedToolKeys.has(emittedKey)) continue;

            const event = this._toolEvent(agent, snap, { replay: true });
            if (typeof gate === 'function' && !gate(event, agent)) continue;

            if (!this._canEmit('tool:invoked', event, agent)) continue;
            eventBus.emit('tool:invoked', event);
            this._rememberEmittedToolKey(agent.id, emittedKey);
            emitted += 1;
        }
        return emitted;
    }

    _onAdded(agent) {
        const snap = this._trackTool(agent);
        if (snap.parentId && this.world?.agents?.has?.(snap.parentId)) {
            const event = {
                parentId: snap.parentId,
                childId: agent.id,
                childAgentType: snap.agentType,
                childAgentName: snap.agentName,
                childSubagentType: snap.subagentType,
                ts: Date.now(),
            };
            if (this._canEmit('subagent:dispatched', event, agent)) eventBus.emit('subagent:dispatched', event);
        }
        if (snap.teamName) {
            const event = {
                agentId: agent.id,
                teamName: snap.teamName,
                ts: Date.now(),
            };
            if (this._canEmit('team:joined', event, agent)) eventBus.emit('team:joined', event);
        }
        this._emitToolIfChanged(agent, null, snap);
        this._observeResults(agent);
        this._observePlan(agent, { emit: false });
    }

    _onUpdated(agent) {
        const previous = this.snapshots.get(agent.id) || null;
        const next = this._trackTool(agent);
        this._emitToolIfChanged(agent, previous, next);
        this._observeResults(agent);
        this._observePlan(agent);
        if (next.teamName && next.teamName !== previous?.teamName) {
            const event = {
                agentId: agent.id,
                teamName: next.teamName,
                ts: Date.now(),
            };
            if (this._canEmit('team:joined', event, agent)) eventBus.emit('team:joined', event);
        }
    }

    _onRemoved(agent) {
        const previous = this.snapshots.get(agent.id) || snapshotAgent(agent);
        if (this.snapshots.delete(agent.id) && previous.active) this._activeAgents--;
        if (agent.id === this._selectedAgentId) this._selectedAgentId = null;
        this._pendingAttention.delete(agent.id);
        if (this._pendingRituals.delete(agent.id)) this._pendingOrder = null;
        if (previous.parentId && this.world?.agents?.has?.(previous.parentId)) {
            const event = {
                parentId: previous.parentId,
                childId: agent.id,
                lastTile: previous.lastTile,
                ts: Date.now(),
            };
            if (this._canEmit('subagent:completed', event, agent)) eventBus.emit('subagent:completed', event);
        }
        this._clearChatPairsFor(agent.id);
        this._retireEmittedToolKeys(agent.id);
        this._observedResultIdsByAgent.delete(String(agent.id || ''));
        this._mends.forgetAgent(String(agent.id || ''));
        this._plans.delete(String(agent.id || ''));
    }

    _emitToolIfChanged(agent, previous, next) {
        if (!next.tool) return;
        if (String(agent.status || '').toLowerCase() !== 'working') return;
        if (previous && previous.toolKey === next.toolKey) return;
        if (!this._admitRitual(next, nowMs())) return;
        const event = this._toolEvent(agent, next);
        if (!this._canEmit('tool:invoked', event, agent)) return;
        if (typeof this.shouldEmitToolEvent === 'function' && !this.shouldEmitToolEvent(event, agent)) return;
        eventBus.emit('tool:invoked', event);
        this._rememberEmittedToolKey(agent.id, this._emittedToolKey(agent.id, next.toolKey));
    }

    /**
     * Emit `tool:result` once per newly observed provider result record.
     *
     * Results arrive as a bounded newest-first summary on the session payload
     * (`adapters/toolResults.js`); the same finished call keeps one id across
     * polls, so an id the stream has not seen before is a genuinely new
     * outcome. Nothing here fires on invocation, and a result leaving the
     * bounded summary is not an event: only a record that says how a call ended
     * produces one.
     */
    _observeResults(agent, { emit = true } = {}) {
        const results = Array.isArray(agent?.lastResults) ? agent.lastResults : [];
        if (!results.length) return;
        const owner = String(agent.id || '');
        let observed = this._observedResultIdsByAgent.get(owner);
        if (!observed) {
            observed = new Set();
            this._observedResultIdsByAgent.set(owner, observed);
        }

        // Oldest first, so a poll that reveals several completions stamps them
        // in the order the provider finished them.
        for (let index = results.length - 1; index >= 0; index--) {
            const result = results[index];
            const id = typeof result?.id === 'string' ? result.id : '';
            if (!id || observed.has(id)) continue;
            observed.add(id);
            while (observed.size > MAX_OBSERVED_RESULT_IDS_PER_AGENT) {
                observed.delete(observed.values().next().value);
            }
            const completedAt = Number(result.completedAt);
            if (!emit || !Number.isFinite(completedAt) || completedAt < this._startedAt) continue;
            const event = {
                agentId: agent.id,
                // RG-11 — whose flags are failures is a per-provider fact.
                provider: agent.provider || null,
                id,
                tool: result.tool || null,
                exitCode: Number.isFinite(Number(result.exitCode)) && result.exitCode !== null
                    ? Number(result.exitCode)
                    : null,
                durationMs: Number.isFinite(Number(result.durationMs)) && result.durationMs !== null
                    ? Number(result.durationMs)
                    : null,
                completedAt,
                building: resultBuilding(agent, result),
                // The call's command summary and whether its exit code is a
                // real process exit (`exit`) or a provider error flag (`flag`):
                // the Mended Mark opens only on a real exit (D2).
                detail: typeof result.detail === 'string' ? result.detail : null,
                exitCodeSource: result.exitCodeSource === 'exit' || result.exitCodeSource === 'flag'
                    ? result.exitCodeSource
                    : null,
                // Where the call ran (a mend needs the same place, RG-10) and
                // whether it printed nothing (a silent search miss, RG-2).
                location: typeof result.location === 'string' ? result.location : null,
                noOutput: typeof result.noOutput === 'boolean' ? result.noOutput : null,
            };
            if (!this._canEmit('tool:result', event, agent)) continue;
            eventBus.emit('tool:result', event);
            this._observeMend(agent, event);
        }
    }

    // D2 — the same command that failed with a real exit code has passed:
    // `outcome:mended` turns its chit to stone and writes the Chronicle line,
    // and the verified `mended` outcome gives the body its celebrate pose.
    _observeMend(agent, event) {
        const mend = this._mends.observe(event);
        if (!mend) return;
        const payload = { ...mend, agent, ts: Date.now() };
        if (!this._canEmit('outcome:mended', payload, agent)) return;
        eventBus.emit('outcome:mended', payload);
        const outcome = createVerifiedOutcome('mended', agent.projectPath || agent.project, agent.id, payload.ts);
        if (outcome) eventBus.emit(VERIFIED_OUTCOME_EVENT, outcome);
    }

    // D8 — `plan:closed` once, when a session's own explicit plan (its todo
    // list, or exact task records) goes from unfinished to every item done
    // while the village watched. First sight is a baseline, never a beat.
    _observePlan(agent, { emit = true } = {}) {
        const owner = String(agent?.id || '');
        if (!owner) return;
        const progress = explicitPlanProgress(agent);
        const previous = this._plans.get(owner) || null;
        const closed = previous?.closed || new Set();
        this._plans.set(owner, { progress, closed });
        if (!emit || !progress || !previous?.progress) return;
        if (!planClosedBetween(previous.progress, progress) || closed.has(progress.key)) return;
        closed.add(progress.key);
        while (closed.size > PLAN_CLOSED_KEYS_PER_AGENT) closed.delete(closed.values().next().value);
        const event = { agentId: agent.id, total: progress.total, source: progress.source, ts: Date.now() };
        if (this._canEmit('plan:closed', event, agent)) eventBus.emit('plan:closed', event);
    }

    _toolEvent(agent, snap, extra = {}) {
        const classified = classifyTool(snap.tool, snap.input);
        const commandLifecycle = commandLifecycleFor(agent, snap.tool, snap.input, this.world);
        return {
            agentId: agent.id,
            provider: agent.provider || null,
            tool: snap.tool,
            input: snap.input,
            ts: Date.now(),
            building: classified?.building || agent.targetBuildingType || agent.lastKnownBuildingType || null,
            reason: classified?.reason || null,
            confidence: classified?.confidence ?? null,
            label: classified?.label || null,
            commandLifecycle,
            ...extra,
        };
    }

    _emittedToolKey(agentId, key) {
        return `${agentId || ''}\u001f${key || ''}`;
    }

    _rememberEmittedToolKey(agentId, key) {
        const owner = String(agentId || '');
        let keys = this._emittedToolKeysByAgent.get(owner);
        if (!keys) {
            keys = new Set();
            this._emittedToolKeysByAgent.set(owner, keys);
        }
        if (keys.has(key)) keys.delete(key);
        keys.add(key);
        if (this.emittedToolKeys.has(key)) this.emittedToolKeys.delete(key);
        this.emittedToolKeys.add(key);
        this._emittedToolKeyOwners.set(key, owner);
        if (this._isCurrentToolKey(key) && this._pendingRituals.delete(agentId)) {
            this._pendingAttention.delete(agentId);
            this._pendingOrder = null;
        }

        while (keys.size > MAX_EMITTED_TOOL_KEYS_PER_AGENT) {
            const oldestRetired = this._oldestRetiredToolKey(keys);
            if (oldestRetired == null) break;
            this._deleteEmittedToolKey(oldestRetired);
        }
        while (this.emittedToolKeys.size > MAX_EMITTED_TOOL_KEYS_TOTAL) {
            const oldestRetired = this._oldestRetiredToolKey(this.emittedToolKeys);
            if (oldestRetired == null) break;
            this._deleteEmittedToolKey(oldestRetired);
        }
    }

    _oldestRetiredToolKey(keys) {
        for (const key of keys) {
            if (!this._isCurrentToolKey(key)) return key;
        }
        return null;
    }

    _isCurrentToolKey(key) {
        const owner = this._emittedToolKeyOwners.get(key);
        const snapshot = this.snapshots.get(owner);
        return Boolean(snapshot?.tool)
            && key === this._emittedToolKey(owner, snapshot.toolKey);
    }

    _deleteEmittedToolKey(key) {
        if (key == null) return;
        this.emittedToolKeys.delete(key);
        const owner = this._emittedToolKeyOwners.get(key);
        this._emittedToolKeyOwners.delete(key);
        const keys = this._emittedToolKeysByAgent.get(owner);
        keys?.delete(key);
        if (keys?.size === 0) this._emittedToolKeysByAgent.delete(owner);
    }

    _retireEmittedToolKeys(agentId) {
        const owner = String(agentId || '');
        const keys = this._emittedToolKeysByAgent.get(owner);
        if (!keys) return;
        for (const key of [...keys]) this._deleteEmittedToolKey(key);
    }

    getDiagnostics() {
        return {
            snapshots: this.snapshots.size,
            chatPairs: this.chatPairs.size,
            emittedToolKeys: this.emittedToolKeys.size,
            emittedToolAgents: this._emittedToolKeysByAgent.size,
            maxEmittedToolKeysPerAgent: MAX_EMITTED_TOOL_KEYS_PER_AGENT,
            maxEmittedToolKeysTotal: MAX_EMITTED_TOOL_KEYS_TOTAL,
            observedResultAgents: this._observedResultIdsByAgent.size,
            openMends: this._mends.openCount,
            maxObservedResultIdsPerAgent: MAX_OBSERVED_RESULT_IDS_PER_AGENT,
        };
    }

    reconcileChatPairs(agentSprites) {
        const nextPairs = this._nextChatPairs;
        nextPairs.clear();
        for (const sprite of agentSprites?.values?.() || []) {
            const aId = sprite.agent?.id;
            const bId = sprite.chatPartner?.agent?.id;
            if (!aId || !bId || aId === bId) continue;
            nextPairs.add(pairKey(aId, bId));
        }

        for (const key of nextPairs) {
            if (this.chatPairs.has(key)) continue;
            const [aId, bId] = key.split('|');
            const event = { aId, bId, ts: Date.now() };
            if (this._canEmit('chat:started', event, null)) eventBus.emit('chat:started', event);
        }

        this._nextChatPairs = this.chatPairs;
        this.chatPairs = nextPairs;
    }

    _clearChatPairsFor(agentId) {
        const prefix = `${agentId}|`;
        const suffix = `|${agentId}`;
        for (const key of this.chatPairs) {
            if (!key.startsWith(prefix) && !key.endsWith(suffix)) continue;
            this.chatPairs.delete(key);
        }
    }
}

// D8 — a plan needs this many items before closing it is a beat.
const PLAN_CLOSE_MIN_ITEMS = 3;
const PLAN_CLOSED_KEYS_PER_AGENT = 16;

/**
 * A session's own declared plan: its todo list (TodoWrite, `update_plan`,
 * OMP `todo`) or exact task records. Inferred progress (from children) is
 * not a plan the model wrote, so it is never one.
 */
export function explicitPlanProgress(agent) {
    const todos = Array.isArray(agent?.todos) ? agent.todos : [];
    if (todos.length) {
        let done = 0;
        for (const todo of todos) if (todo?.status === 'completed') done += 1;
        const key = `todos:${todos.map(todo => String(todo?.subject || '')).join('\u001f')}`;
        return { done, total: todos.length, source: 'todos', key };
    }
    const progress = agent?.taskProgress;
    if (progress?.source !== 'exact') return null;
    const total = Math.trunc(Number(progress.total));
    const done = Math.trunc(Number(progress.done));
    if (!Number.isFinite(total) || !Number.isFinite(done) || total <= 0) return null;
    // A task plan is its subjects as well as its size (RG-14): a second plan
    // with the same item count is a new plan, and it closes too.
    const tasks = Array.isArray(agent?.tasks) ? agent.tasks : [];
    const key = `tasks:${total}:${tasks.map(task => String(task?.subject || '')).join('\u001f')}`;
    return { done: Math.min(done, total), total, source: 'exact', key };
}

/** Unfinished before, every item done now, and big enough to be a plan. */
export function planClosedBetween(previous, next) {
    return Boolean(previous && next)
        && previous.total > 0 && previous.done < previous.total
        && next.total >= PLAN_CLOSE_MIN_ITEMS && next.done === next.total;
}

// The building a finished call's outcome lands at: where the body worked it.
// A classified building is the call's own place; Command's unknown-shell
// fallback names none (AG-3), and the tool intent sends that body to its
// stable home district, so the outcome lands there too.
export function resultBuilding(agent, result) {
    const classified = classifyTool(result?.tool, result?.detail || null);
    if (!classified?.building) return null;
    return placedToolBuilding(classified) || homeDistrictFor(agent) || null;
}
