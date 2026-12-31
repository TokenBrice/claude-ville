import { AgentStatus, normalizeAgentStatus } from '../value-objects/AgentStatus.js';
import { Position } from '../value-objects/Position.js';
import { Appearance } from '../value-objects/Appearance.js';
import { AgentBiography } from '../value-objects/AgentBiography.js';
import { i18n } from '../../config/i18n.js';
import { normalizeCostSource, TokenUsage } from '../value-objects/TokenUsage.js';
import { normalizeMood } from '../value-objects/AgentMood.js';
import { isWatchingOnPoll, normalizeSignalSource } from '../services/StatusResolver.js';
import { placedBuildingForTool } from '../services/ToolIdentity.js';
import { DIALOGUE_STALE_MS, dialogueShape, dialogueWindowMs } from '../../config/dialogue.js';

const AGENT_NAMES_EN = [
    'Ada', 'Alden', 'Ansel', 'Bess', 'Bram', 'Cedric', 'Cora', 'Cyril',
    'Della', 'Dorian', 'Dove', 'Edith', 'Edric', 'Elowen', 'Ember', 'Faye',
    'Fenn', 'Finn', 'Freya', 'Godric', 'Greta', 'Hazel', 'Hollis', 'Hugh',
    'Isolde', 'Ivo', 'Ivy', 'Juno', 'Kael', 'Kira', 'Lena', 'Lorne',
    'Maren', 'Maud', 'Merric', 'Nell', 'Nolan', 'Onyx', 'Opal', 'Orin',
    'Percy', 'Prue', 'Quill', 'Quince', 'Rosa', 'Rune', 'Sable', 'Sage',
    'Signe', 'Silas', 'Tamsin', 'Tess', 'Thane', 'Ulric', 'Ursa', 'Vera',
    'Verity', 'Wren', 'Wystan', 'Yara', 'Yorick', 'Zara', 'Alba', 'Corin',
];

function optionalNumber(value, { nonnegative = false } = {}) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    if (!Number.isFinite(number) || (nonnegative && number < 0)) return null;
    return number;
}

const TODO_LIMIT = 64;

export function normalizeTodoList(value) {
    return Array.isArray(value)
        ? value.slice(0, TODO_LIMIT).flatMap((todo) => {
            const subject = typeof todo?.subject === 'string' ? todo.subject.trim().slice(0, 200) : '';
            const rawStatus = typeof todo?.status === 'string' ? todo.status.trim().toLowerCase() : '';
            const status = rawStatus === 'completed' || rawStatus === 'in_progress' ? rawStatus : 'pending';
            const phase = typeof todo?.phase === 'string' && todo.phase.trim()
                ? todo.phase.trim().slice(0, 80)
                : null;
            return subject ? [{ subject, status, phase }] : [];
        })
        : [];
}

// Current and fallback calls have different session semantics. Poll depends
// on the live background kinds too, which may change in place.
const toolBuildings = new WeakMap();

function toolBuilding(agent, key, tool, input) {
    if (!tool) return null;
    const session = key === 'current' ? agent : null;
    const watching = isWatchingOnPoll(session);
    // Adapter inputs are normally strings. Snapshot structured payloads so
    // an edit to a nested command cannot reuse a stale building.
    let value = input;
    if (typeof input === 'object' && input !== null) {
        try {
            value = JSON.stringify(input);
        } catch {
            return placedBuildingForTool(tool, input, session);
        }
    }
    let cache = toolBuildings.get(agent);
    if (!cache) toolBuildings.set(agent, cache = {});
    const prev = cache[key];
    if (prev && prev.tool === tool && prev.input === input && prev.value === value
        && prev.status === agent.status && prev.watching === watching) return prev.building;
    const building = placedBuildingForTool(tool, input, session);
    cache[key] = { tool, input, value, status: agent.status, watching, building };
    return building;
}

function normalizeAgentHost(value) {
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

/** Hobotnica's Chief of Staff tier: `'project'`, `'global'`, or null. */
export function normalizeChiefOfStaffScope(value) {
    const scope = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return scope === 'project' || scope === 'global' ? scope : null;
}

export class Agent {
    constructor({
        id,
        name,
        model,
        effort,
        status,
        statusInputs,
        role,
        tokens,
        estimatedCost,
        cost,
        messages,
        teamName,
        agentColor,
        projectPath,
        agentPath,
        taskProgress,
        tasks,
        currentTool,
        currentToolInput,
        lastTool,
        lastToolInput,
        lastMessage,
        gitEvents,
        lastPrompt,
        todos,
        gitBranch,
        repoRoot,
        worktree,
        permissionMode,
        sendMessages,
        provider,
        agentId,
        agentName,
        agentType,
        subagentKind,
        parentSessionId,
        rootSessionId,
        workflowId,
        workflowName,
        workflowPhase,
        crewProgress,
        crewCost,
        waveId,
        hobotnica,
        chiefOfStaffScope,
        supersedes,
        compactions,
        compactionCount,
        lastSessionActivity,
        activityAgeMs,
        turnState,
        backgroundPending,
        pendingTool,
        pendingSince,
        script,
        waitReason,
        awaitingSince,
        turnStartedAt,
        sessionEndedAt,
        headless,
        settledAt,
        lastTurnDurationMs,
        signalSource,
        promptDetail,
        signalCertainty,
        signalObservedAt,
        signalStale,
        freshness,
        workingSet,
        lastResults,
        collisions,
        resident,
        userNamed,
        departedAt,
        dialogue,
        host,
    }) {
        this.id = id;
        this._customName = !!name; // Whether the name was assigned by a team
        this.name = name || this.generateName();
        this.agentId = agentId || null;
        this.agentName = agentName || name || null;
        this.agentPath = agentPath || null;
        this.taskProgress = taskProgress || null;
        this.tasks = Array.isArray(tasks) ? tasks : [];
        this.agentType = agentType || null;
        this.subagentKind = subagentKind || null;
        this.parentSessionId = parentSessionId || null;
        // PV-15 — the main session at the top of a nested crew, or null.
        this.rootSessionId = rootSessionId || null;
        this.workflowId = workflowId || null;
        this.workflowName = workflowName || null;
        this.workflowPhase = workflowPhase || null;
        // A lead's helpers as its backend counted them (adapters/README.md), or null.
        this.crewProgress = crewProgress || null;
        // What a Claude lead's own subagents cost so far, those that left included, or null.
        this.crewCost = crewCost || null;
        // Every helper seen under this lead, by id, and whether it was finished
        // when last seen live: a count must not forget one that has left.
        this.seenChildren = new Map();
        this.waveId = waveId || null;
        this.hobotnica = hobotnica && typeof hobotnica === 'object' ? { ...hobotnica } : null;
        this.chiefOfStaffScope = normalizeChiefOfStaffScope(chiefOfStaffScope);
        this.supersedes = supersedes || null;
        this._setCompactions(compactions, compactionCount);
        // isAdvisor (below) keys off the raw '__advisor' agentName; the
        // display name is remapped once here so every surface (world tags,
        // sidebar, inspector, toasts) reads it as a villager, not a slug.
        if (this.isAdvisor) this.name = 'Advisor';
        this.model = model || 'unknown';
        this.effort = effort || null;
        this.status = normalizeAgentStatus(status);
        this.statusInputs = statusInputs || null;
        this.role = role || 'general';
        this.tokens = TokenUsage.normalize(tokens);
        this.estimatedCost = optionalNumber(estimatedCost, { nonnegative: true });
        this._cost = null;
        this.cost = cost;
        this.messages = messages || [];
        this.teamName = teamName;
        this.agentColor = agentColor || null;
        this.projectPath = projectPath;
        this.provider = provider || 'claude';
        this.currentTool = currentTool || null;
        this.currentToolInput = currentToolInput || null;
        this.lastTool = lastTool || currentTool || null;
        this.lastToolInput = lastToolInput || currentToolInput || null;
        this.gitEvents = Array.isArray(gitEvents) ? gitEvents : [];
        // AgentManager normalizes live updates; constructor validation also keeps
        // direct/simulated agents inside the same bounded provider-data contract.
        this.lastPrompt = typeof lastPrompt === 'string' && lastPrompt.trim()
            ? lastPrompt.trim().slice(0, 200)
            : null;
        this.todos = normalizeTodoList(todos);
        this.gitBranch = typeof gitBranch === 'string' && gitBranch.trim()
            ? gitBranch.trim().slice(0, 256)
            : null;
        this.repoRoot = repoRoot || null;
        this.worktree = worktree || null;
        this.permissionMode = permissionMode ?? null;
        // Transcript-derived turn state (see adapters/turnState.js). `waitReason`
        // says why a WAITING_ON_USER agent is blocked; `resident` marks a session
        // the server is holding past its active window.
        this.turnState = turnState || 'unknown';
        // PV-2 — background work a closed turn still waits on, or null.
        this.backgroundPending = backgroundPending || null;
        this.pendingTool = pendingTool || null;
        this.pendingSince = optionalNumber(pendingSince);
        this.script = script || null;
        this.waitReason = waitReason || null;
        this.awaitingSince = optionalNumber(awaitingSince);
        this.turnStartedAt = optionalNumber(turnStartedAt);
        this.sessionEndedAt = optionalNumber(sessionEndedAt);
        // A run nobody is attached to, and when the operator settled its thread.
        this.headless = headless === true;
        this.settledAt = optionalNumber(settledAt);
        this.lastTurnDurationMs = optionalNumber(lastTurnDurationMs, { nonnegative: true });
        this.signalSource = normalizeSignalSource(signalSource);
        this.promptDetail = promptDetail || null;
        this.signalCertainty = signalCertainty || 'unavailable';
        this.signalObservedAt = signalObservedAt ?? null;
        this.signalStale = signalStale === true;
        this.freshness = freshness || null;
        this.workingSet = Array.isArray(workingSet) ? workingSet.slice(0, 16) : [];
        // Provider-reported outcomes of calls that already finished, newest
        // first and capped by the adapter contract. Absent for providers that
        // report no result record; never inferred from a tool disappearing.
        this.lastResults = Array.isArray(lastResults) ? lastResults.slice(0, 5) : [];
        this.collisions = Array.isArray(collisions) ? collisions : [];
        this.resident = resident === true;
        // The operator named this session (Claude Code `/rename`): the World
        // always shows its name.
        this.userNamed = userNamed === true;
        // A departed agent is no longer present in the live server roster, but
        // remains in the world briefly so burst workloads stay perceptible.
        // This marker is intentionally separate from AgentStatus: departure is
        // presence lifecycle, not another execution state.
        this.departedAt = departedAt !== null
            && departedAt !== undefined
            && Number.isFinite(Number(departedAt))
            ? Number(departedAt)
            : null;
        this.sendMessages = Array.isArray(sendMessages) ? sendMessages : [];
        this.lastSessionActivity = lastSessionActivity || null;
        this.activityAgeMs = Number.isFinite(Number(activityAgeMs)) ? Number(activityAgeMs) : null;
        this._lastMessage = lastMessage || null;
        // Telemetry-derived emotion; kept current by application/MoodService.js.
        this.mood = normalizeMood(null);
        // Provenance-tagged speech from adapters/dialogue.js: the model's own
        // words, with where they came from and whether they were trimmed or
        // redacted. Null means the agent said nothing we can attribute, and the
        // villager stays silent rather than reciting filler.
        this.dialogue = dialogue || null;
        this.host = normalizeAgentHost(host);
        this.refreshIdentityAppearance();
        this.position = new Position(20 + Math.random() * 10, 20 + Math.random() * 10);
        this.targetPosition = null;
        this.walkFrame = 0;
        this.lastActive = Number(this.lastSessionActivity) || Date.now();
    }

    get isWorking() {
        return !this.isDeparted && this.status === AgentStatus.WORKING;
    }

    get isIdle() {
        return !this.isDeparted && this.status === AgentStatus.IDLE;
    }

    get isWaiting() {
        return !this.isDeparted && this.status === AgentStatus.WAITING;
    }

    get isDeparted() {
        return Number.isFinite(this.departedAt);
    }

    get isRemote() {
        return this.host?.remote === true;
    }

    get isChiefOfStaff() {
        return this.chiefOfStaffScope !== null;
    }

    get isProjectChiefOfStaff() {
        return this.chiefOfStaffScope === 'project';
    }

    get isGlobalChiefOfStaff() {
        return this.chiefOfStaffScope === 'global';
    }

    get statusSince() {
        const finite = (...values) => values
            .map(Number)
            .find(value => Number.isFinite(value) && value > 0) || null;
        if (this.status === AgentStatus.WAITING_ON_USER) {
            return finite(
                this.awaitingSince,
                this.pendingSince,
                this.turnStartedAt,
                this.lastSessionActivity,
                this.lastActive,
            );
        }
        if (this.status === AgentStatus.WORKING) {
            return finite(
                this.turnStartedAt,
                this.pendingSince,
                this.lastSessionActivity,
                this.lastActive,
            );
        }
        if (this.status === AgentStatus.WAITING) {
            return finite(
                this.pendingSince,
                this.turnStartedAt,
                this.lastSessionActivity,
                this.lastActive,
            );
        }
        // A closed turn is aged from its close, the anchor `waitAnchor` reads.
        return finite(
            this.status === AgentStatus.COMPLETED ? this.awaitingSince : null,
            this.lastSessionActivity,
            this.lastActive,
        );
    }

    get isSubagent() {
        return !!this.parentSessionId || (this.agentType && this.agentType !== 'main');
    }

    // omp advisor threads arrive as subagent sessions literally named
    // '__advisor'. The pairing with the parent session is a first-class
    // relationship in the village (tether + shadowing), so detect it here
    // once instead of re-matching the raw name in every consumer.
    get isAdvisor() {
        return this.subagentKind !== 'mcp' && !!this.parentSessionId && String(this.agentName || '') === '__advisor';
    }

    get isToolFresh() {
        return !this.isDeparted && this.status === AgentStatus.WORKING && !!this.currentTool;
    }

    get cost() {
        if (this._cost) return this._cost;
        const estimate = TokenUsage.estimateCost(this.tokens, this.model, this.provider);
        estimate.source = 'estimate';
        estimate.rateRevision = TokenUsage.rateRevision;
        return estimate;
    }

    set cost(value) {
        if (!value || typeof value !== 'object' || (value.usd !== null && !Number.isFinite(Number(value.usd)))) {
            this._cost = null;
            return;
        }
        const normalized = {
            usd: value.usd === null ? null : Math.max(0, Number(value.usd)),
            availability: value.availability || (value.usd === null ? 'unavailable' : 'observed'),
            source: normalizeCostSource(value.source),
            rateMatch: value.rateMatch == null ? null : String(value.rateMatch),
            rateRevision: String(value.rateRevision || TokenUsage.rateRevision),
            unknownModel: value.unknownModel === true,
            // The total also covers this session's subagents, which have rows of their own.
            ...(value.includesSubagents === true ? { includesSubagents: true } : {}),
        };
        Object.defineProperty(normalized, 'valueOf', {
            value: () => normalized.usd,
            enumerable: false,
        });
        this._cost = normalized;
    }

    get lastMessage() {
        return this._lastMessage || this.messages[this.messages.length - 1] || null;
    }

    get displayName() {
        const raw = String(this.name || '').trim();
        if (!raw) {
            return Agent.generateNameForLang(Appearance.hashCode(this.id), i18n.lang);
        }
        const CAP = 14;
        if (raw.length <= CAP) return raw;
        const words = raw.split(/\s+/);
        let out = '';
        for (const w of words) {
            const next = out ? `${out} ${w}` : w;
            if (next.length > CAP - 1) break;
            out = next;
        }
        if (!out) out = raw.slice(0, CAP - 1);
        return out + '…';
    }

    _setCompactions(compactions, compactionCount) {
        this.compactions = Array.isArray(compactions)
            ? compactions.slice(-4).map(item => ({
                at: Number(item?.at) || 0,
                trigger: item?.trigger === 'manual' || item?.trigger === 'auto' ? item.trigger : 'unknown',
                preTokens: Number.isInteger(item?.preTokens) ? item.preTokens : 0,
                postTokens: Number.isInteger(item?.postTokens) ? item.postTokens : null,
                durationMs: Number.isInteger(item?.durationMs) ? item.durationMs : null,
            }))
            : null;
        this.compactionCount = this.compactions !== null
            ? (Number.isInteger(compactionCount) && compactionCount >= this.compactions.length
                ? compactionCount
                : this.compactions.length)
            : null;
    }

    update(data) {
        const updates = { ...(data || {}) };
        if (Object.prototype.hasOwnProperty.call(updates, 'lastMessage')) {
            updates._lastMessage = updates.lastMessage || null;
            delete updates.lastMessage;
        }
        if (Object.hasOwn(updates, 'compactions')) {
            this._setCompactions(updates.compactions, updates.compactionCount);
            delete updates.compactions;
            delete updates.compactionCount;
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'tokens')) {
            updates.tokens = TokenUsage.normalize(updates.tokens);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'todos')) {
            updates.todos = normalizeTodoList(updates.todos);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'status')) {
            updates.status = normalizeAgentStatus(updates.status, this.status || AgentStatus.IDLE);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'host')) {
            updates.host = normalizeAgentHost(updates.host);
        }
        if (Object.hasOwn(updates, 'chiefOfStaffScope')) {
            updates.chiefOfStaffScope = normalizeChiefOfStaffScope(updates.chiefOfStaffScope);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'name') && !updates.name) {
            // Keep the name already assigned (possibly a collision-probed one)
            // rather than reverting to the base pool pick on every WS update.
            updates.name = this.name || this.generateName();
        }
        Object.assign(this, updates);
        // WS updates replay the raw '__advisor' session name; re-apply the
        // villager-facing remap (mirrors the constructor).
        if (this.isAdvisor && this.name === '__advisor') this.name = 'Advisor';
        this.refreshIdentityAppearance();
        this.lastActive = Date.now();
    }

    /**
     * The building the current tool call names. An unrecognized shell command
     * (Command's `run-shell` fallback) names none, so routing falls back to
     * last-known evidence and then the home district, as the tool intent and
     * outcome chits do (AG-3).
     */
    get targetBuildingType() {
        const toolName = this.currentTool;
        if (!toolName) return null;
        return toolBuilding(this, 'current', toolName, this.currentToolInput || this.lastToolInput);
    }

    get lastKnownBuildingType() {
        return this.targetBuildingType
            || toolBuilding(this, 'last', this.lastTool, this.lastToolInput || this.currentToolInput)
            || null;
    }

    /**
     * The line this villager is currently saying, or null for silence.
     *
     * Every field comes from the adapter-side dialogue contract: the model's
     * own words, tagged with origin and whether they were trimmed or redacted.
     * There is deliberately no fallback — no preset pool, no tool label dressed
     * as speech, no invented filler. When there is nothing attributable to say,
     * the villager says nothing and the renderer shows status glyphs only.
     *
     * How long a line survives depends on what the agent is doing, because
     * "still current" means different things per status. A working agent's line
     * decays on the normal window; a finished agent's parting summary fades
     * faster; an agent blocked on the operator holds its question until the
     * wait ends, and that held line is flagged so the tooltip can say so.
     *
     * Text is NOT truncated here. The renderer fits it to the bubble
     * (ThoughtColumn.thoughtTextKeep), so truncation happens once, where the
     * font and bubble width are known.
     */
    speech(now = Date.now()) {
        if (this.isDeparted) return null;
        const dialogue = this.dialogue;
        if (!dialogue?.text) return null;
        const observedAt = Number(dialogue.observedAt);
        if (!Number.isFinite(observedAt)) return null;
        const age = now - observedAt;
        // Stale dialogue describes work the agent has already moved on from.
        if (age > dialogueWindowMs(this.status, dialogue.kind)) return null;
        return {
            text: dialogue.text,
            full: dialogue.full || null,
            kind: dialogue.kind,
            source: dialogue.source,
            fidelity: dialogue.fidelity,
            redacted: dialogue.redacted === true,
            // Retained past the point a working agent would have fallen silent,
            // so the operator is told the line is a standing question rather
            // than something just said.
            held: age > DIALOGUE_STALE_MS,
            observedAt,
            actionId: dialogue.actionId || null,
            shape: dialogueShape(dialogue.kind),
        };
    }

    generateName(usedNames = null) {
        const hash = Appearance.hashCode(this.id);
        return Agent.generateNameForLang(hash, i18n.lang, usedNames);
    }

    refreshIdentityAppearance() {
        const identityKey = AgentBiography.identityKeyFor(this);
        this.appearance = Appearance.fromIdentityKey(identityKey || this.id);
        return this.appearance;
    }

    // Deterministic: the hash picks a starting index; when `usedNames` already
    // holds that name, probe subsequent indices (mod pool size) until a free
    // one is found, so live agents keep distinct fallback names.
    static generateNameForLang(hash, lang, usedNames = null) {
        const pool = AGENT_NAMES_EN;
        const start = Math.abs(hash) % pool.length;
        if (!usedNames || usedNames.size === 0) return pool[start];
        for (let i = 0; i < pool.length; i++) {
            const candidate = pool[(start + i) % pool.length];
            if (!usedNames.has(candidate)) return candidate;
        }
        return pool[start];
    }

}
