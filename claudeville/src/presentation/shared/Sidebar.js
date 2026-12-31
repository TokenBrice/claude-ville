import { isMobileProfile } from './ProfileMode.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { EVENTS } from '../../domain/events/eventNames.js';
import { i18n } from '../../config/i18n.js';
import { agentTrimAccent, getTeamColor, harnessAccent, isImplicitSessionTeam, shortTeamName } from './TeamColor.js';
import { HARBOR_FOCUS_FLEET_EVENT, harborLedger, ledgerFailureText, ledgerLaneLabel, middleTruncate } from './HarborLedger.js';
import { AgentSearchIndex } from './SearchIndex.js';
import { sessionDetailsService } from './SessionDetailsService.js';
import { el, replaceChildren } from './DomSafe.js';
import { publishReservedRect } from './ReservedRects.js';
import { bucketAgents, bucketForAgent, isActionableStatus, waitAnchor } from '../../domain/services/SignalLedger.js';
import { linkDown, VillagePhase } from '../../application/VillageState.js';
import {
    formatElapsed,
    formatRelative,
    formatStatusElapsed,
    hashRows,
    safePromptDetail,
    shortProjectName,
    statusClass,
    subscribeElapsedText,
} from './Formatters.js';
import {
    AgentSelectionMirror,
    emitAgentSelected,
    toggleAgentSelection,
} from './AgentSelection.js';
import { shortToolName } from '../../domain/services/ToolCatalog.js';
import {
    agentPortraitSignature,
    agentStatusWord,
    attentionReason,
    bucketWord,
    chiefOfStaffPresentation,
    crewProgressText,
    currentToolPresentation,
    DEPARTED_WORD,
    projectKeyForAgent,
    worktreeLabel,
    mcpJobLabel,
    modelPresentation,
    projectProfile,
    providerPresentation,
    silentSignal,
    waitReasonLabel,
} from './AgentPresentation.js';
import { AvatarCanvas, portraitExpressionForAgent } from './AvatarCanvas.js';

// EN-1: a degraded village whose link is down is the server, not a source.
const SERVER_UNREACHABLE = 'server-unreachable';

const SIDEBAR_EMPTY_COPY = Object.freeze({
    [SERVER_UNREACHABLE]: Object.freeze({ title: 'SERVER UNREACHABLE', cta: 'The local ClaudeVille server is not answering. Agents reappear here once it does.' }),
    [VillagePhase.STARTING]: Object.freeze({ title: 'LISTENING…', cta: 'Reading local sessions. Agents appear here as each one is read.' }),
    [VillagePhase.SYNCING]: Object.freeze({ title: 'LISTENING…', cta: 'Reading local sessions. Agents appear here as each one is read.' }),
    [VillagePhase.DEGRADED]: Object.freeze({ title: 'SOURCES UNREADABLE', cta: 'A local session source could not be read, so this list may be incomplete.' }),
    [VillagePhase.FAILED]: Object.freeze({ title: 'NOT OPENED', cta: 'The village did not finish opening; no sessions have been read.' }),
    [VillagePhase.NO_RECORDED_SAMPLES]: Object.freeze({ title: 'NOTHING TO RETELL', cta: 'This window replays a recorded day; no trail samples were kept for this one.' }),
    [VillagePhase.READY_NO_PROVIDERS]: Object.freeze({ title: 'NO PROVIDERS FOUND', cta: 'No supported coding CLI is installed on this machine.' }),
    [VillagePhase.READY_EMPTY]: Object.freeze({ title: 'THE VILLAGE AWAITS', cta: 'Start a coding session to populate the village.' }),
    [VillagePhase.READY_LIVE]: Object.freeze({ title: 'THE VILLAGE AWAITS', cta: 'Start a coding session to populate the village.' }),
});

// 9.5 — the frame kit's attn slice per shelf lead bucket (frame-kit.css).
const SHELF_FRAME = Object.freeze({
    needsYou: 'cv-frame--attn',
    errors: 'cv-frame--attn-error',
    quota: 'cv-frame--attn-limit',
});

// Preserve a workflow's expanded/collapsed choice through brief ingestion gaps,
// while bounding remembered state to live workflows plus a small recent tail.
const WORKFLOW_STATE_GRACE_MS = 60 * 1000;
const WORKFLOW_STATE_GRACE_LIMIT = 32;
// FK-4 — a crew past this many rows folds behind its 'N crew' toggle.
const CREW_FOLD_ROWS = 8;
const REACTIVE_RENDER_INTERVAL_MS = 220;
const SIDEBAR_COLLAPSED_STORAGE_KEY = 'claudeville.sidebarCollapsed';

// One agent's part of the list render signature: every field that moves a
// row between groups, crews or folds, or changes its text. `rootSessionId`
// is here because a child that learns its root changes crew.
export function sidebarListRowKey(agent, extras = {}) {
    return [
        agent.id,
        agent.name,
        agent.status,
        bucketForAgent(agent),
        agent.waitReason,
        agent.pendingTool,
        agent.currentTool,
        agent.model,
        agent.effort,
        agent.provider,
        agent.isRemote ? 1 : 0,
        agent.host?.id,
        agent.host?.label,
        chiefOfStaffPresentation(agent)?.scope,
        agent.projectPath,
        agent.repoRoot,
        worktreeLabel(agent),
        agent.teamName,
        agent.agentColor,
        agent.workflowName,
        crewProgressText(agent.crewProgress),
        agent.crewProgress?.phase,
        agent.agentType,
        mcpJobLabel(agent),
        agent.workflowId,
        agent.parentSessionId,
        agent.rootSessionId,
        agent.departedAt,
        agent.statusSince,
        portraitExpressionForAgent(agent),
        extras.parentLabel,
    ].join('|');
}

function hasDeparted(agent) {
    return Boolean(agent?.isDeparted) || Number.isFinite(agent?.departedAt);
}

function remoteHostLabelFor(agent) {
    if (!agent?.isRemote) return '';
    return String(agent.host?.label || agent.host?.id || 'Remote').trim();
}

// FK-4 — each child's lead, by id: its recorded root (PV-15 `rootSessionId`)
// while that root is live, as the Dashboard groups it, else its topmost live
// ancestor. A departed parent leads no one: its child stands on its own with
// the ended-parent link.
export function crewLeadsById(agents) {
    const byId = agents instanceof Map ? agents : new Map(agents.map(agent => [agent.id, agent]));
    const leads = new Map();
    for (const agent of byId.values()) {
        if (!agent?.parentSessionId) continue;
        const root = agent.rootSessionId && agent.rootSessionId !== agent.id ? byId.get(agent.rootSessionId) : null;
        if (root && !hasDeparted(root)) {
            leads.set(agent.id, root);
            continue;
        }
        let lead = null;
        let cursor = agent;
        for (let depth = 0; depth < 8 && cursor?.parentSessionId; depth++) {
            const parent = byId.get(cursor.parentSessionId);
            if (!parent || parent === agent || hasDeparted(parent)) break;
            lead = parent;
            cursor = parent;
        }
        if (lead) leads.set(agent.id, lead);
    }
    return leads;
}

// A crew member the fold must never hide: it needs the operator.
function needsAttention(agent) {
    return !hasDeparted(agent) && isActionableStatus(agent?.status);
}

// Agent objects mutate in place. Compare with the last painted request so
// a new approval in the same bucket interrupts batching, but a repeat does not.
function incidentDetailKey(agent, detail = safePromptDetail(agent)) {
    return [agent.name, waitAnchor(agent), agent.waitReason, agent.pendingTool, detail].join('\u0001');
}

// FK-4 — how a lead's crew reads: rows as the operator sees them (each direct
// child one row, each workflow one row), folded past CREW_FOLD_ROWS unless a
// search runs or the operator unfolded it. A folded crew keeps its members
// that need attention outside the fold. The toggle names the whole crew.
export function crewFoldPlan(crew, { filter = '', expanded = false, collapsedWorkflows = new Set() } = {}) {
    const workflowIds = new Set();
    let directRows = 0;
    for (const member of crew) {
        if (member.agentType === 'workflow-subagent' && member.workflowId) workflowIds.add(member.workflowId);
        else directRows++;
    }
    const rows = directRows + workflowIds.size;
    const foldable = rows > CREW_FOLD_ROWS;
    const collapsed = foldable && !filter && !expanded;
    return {
        rows,
        foldable,
        collapsed,
        // Pinned whenever either fold would hide it: the crew's, or its
        // own workflow's (a search opens both).
        pinnedIds: new Set(crew.filter(member => needsAttention(member) && (collapsed
            || (!filter && member.agentType === 'workflow-subagent' && member.workflowId
                && collapsedWorkflows.has(member.workflowId)))).map(member => member.id)),
        label: `${crew.length} crew`,
    };
}

// One project group's rows: lead rows first, each followed by its crew (the
// visible members whose lead is visible here); workflow subagents without a
// visible lead keep their own collapsible group.
export function nestCrewRows(visible, crewLeadOf) {
    const visibleIds = new Set(visible.map(agent => agent.id));
    const topLevel = [];
    const workflows = new Map();
    const crews = new Map();
    for (const agent of visible) {
        const lead = crewLeadOf.get(agent.id);
        if (lead && visibleIds.has(lead.id)) {
            if (!crews.has(lead.id)) crews.set(lead.id, []);
            crews.get(lead.id).push(agent);
        } else if (agent.agentType === 'workflow-subagent' && agent.workflowId) {
            if (!workflows.has(agent.workflowId)) workflows.set(agent.workflowId, []);
            workflows.get(agent.workflowId).push(agent);
        } else {
            topLevel.push(agent);
        }
    }
    return { topLevel, workflows, crews };
}

function safeStorageGet(key) {
    try {
        return window.localStorage?.getItem(key) ?? null;
    } catch {
        return null;
    }
}

function safeStorageSet(key, value) {
    try {
        window.localStorage?.setItem(key, value);
    } catch {
        // Storage can be disabled by browser privacy settings. UI state remains
        // usable for the current page even when it cannot be persisted.
    }
}

// Right-aligned age column: time in the current status, short form ("13s").
function shortStatusAge(agent, now = Date.now()) {
    const since = Number(agent?.statusSince);
    if (!Number.isFinite(since) || since <= 0) return '';
    return formatElapsed(Math.max(0, now - since));
}

function lowerFirst(text) {
    const value = String(text || '');
    return value ? value.charAt(0).toLowerCase() + value.slice(1) : '';
}

// 9.3 — what a row's bust depends on. The avatar repaints only when this
// changes (AvatarCanvas.draw also skips an unchanged render key).
function bustIdentityKey(agent) {
    return agentPortraitSignature(agent, {
        trimAccent: agentTrimAccent(agent),
        expression: portraitExpressionForAgent(agent),
    });
}

// Busts are created when a row comes within four rows of the list's view.
const BUST_ROOT_MARGIN = '176px 0px';

export class Sidebar {
    constructor(world) {
        this.world = world;
        this.sidebarEl = document.getElementById('sidebar');
        this.sidebarEl?.setAttribute('aria-label', 'Agents and Harbor');
        // V8 — the sidebar is chrome over (or beside) the World: moments,
        // plates and framing read its box as occluded screen.
        this._unpublishReservedRect = publishReservedRect('sidebar', this.sidebarEl, {
            frame: document.getElementById('characterMode'),
        });
        this.listEl = document.getElementById('agentList');
        this.countEl = document.getElementById('agentCount');
        this.shelfEl = document.getElementById('attentionShelf');
        this._shelfRows = new Map();
        this._shelfExpanded = false;
        const yourMoveEl = document.getElementById('yourMoveShelf');
        this._yourMoveShelf = yourMoveEl && {
            el: yourMoveEl,
            rows: new Map(),
            expanded: false,
            visible: 4,
            fewerLabel: 'Show first four',
            lineOf: agent => shortProjectName(projectKeyForAgent(agent)),
            tipOf: () => bucketWord('yourMove'),
        };
        this.harborListEl = document.getElementById('harborList');
        this.harborCountEl = document.getElementById('harborCount');
        this.toggleEl = document.getElementById('sidebarToggle');
        this.incidentEl = document.getElementById('sidebarIncident');
        this._incidentBucketById = new Map();
        this._incidentCounts = { needsYou: 0, errors: 0, quota: 0 };
        this._railIncidentSignature = '';
        // Null until the World has published its first Harbor state.
        this.harborRepos = null;
        this._harborRows = new Map();
        this._harborSignature = '';
        this._renderSignature = '';
        this._filter = '';
        this._sharedFilterSignature = '';
        this._highlightedAgentId = null;
        this.searchIndex = new AgentSearchIndex();
        this._collapsedWorkflows = new Set();
        this._expandedCrews = new Set();
        this._seenWorkflows = new Set();
        this._workflowLastSeenAt = new Map();
        this._workflowPruneTimer = null;
        this._workflowPruneAt = 0;
        this._detailIndexTimer = null;
        this._reactiveFrame = null;
        this._reactiveFrameGeneration = 0;
        this._reactiveTimer = null;
        this._lastReactiveRender = null;
        this._pendingAgentChanges = new Map();
        this._reactiveRenderPending = false;
        this._destroyed = false;
        this._agentRows = new Map();
        this._bustObserver = null;
        this._projectGroups = new Map();
        this._workflowGroups = new Map();
        this._crewGroups = new Map();
        this._emptyLegendEl = null;
        this._emptyNoMatchEl = null;
        this._renderWhileHidden = false;
        this._dashboardActive = false;
        // The /m/ profile turns the sidebar into an overlay drawer: it boots
        // closed whatever the desktop fold says, and never writes that fold back.
        this._mobileDrawer = isMobileProfile();
        this.isCollapsed = this._mobileDrawer || safeStorageGet(SIDEBAR_COLLAPSED_STORAGE_KEY) === 'true';
        this._indexDirty = true;
        this.selection = new AgentSelectionMirror({
            onChange: (nextId, previousId) => {
                if (this.isCollapsed) {
                    this._indexDirty = true;
                    return;
                }
                if (this._flushPendingReactiveChanges()) this.render();
                this._syncSelection(previousId, nextId);
                this._scheduleSelectedDetailIndex(nextId);
                // A pick hands the screen back to the world and the agent's sheet.
                if (nextId) this._closeMobileDrawer();
            },
        });

        this._onAgentUpdate = agent => this._handleAgentUpdate(agent);
        this._onAgentRemoved = agent => this._handleAgentRemoved(agent);
        this._onHarborUpdate = (repos = []) => {
            if (this._destroyed) return;
            const nextRepos = Array.isArray(repos) ? repos : [];
            if (this.isCollapsed) {
                this.harborRepos = nextRepos;
                this._harborSignature = '';
                return;
            }
            const signature = hashRows(nextRepos, [
                repo => repo.project || '',
                repo => repo.branch || '',
                repo => Number(repo.pendingCommits ?? repo.count) || 0,
                repo => Number(repo.failedPushes) || 0,
                'latestEventTime', 'oldestCommitTime', 'latestFailureAt', 'failureStatus', 'failureReason',
                repo => repo.worktree?.name,
                repo => repo.worktree?.isMain,
                repo => repo.profile?.accent || '',
            ]);
            if (signature === this._harborSignature) return;
            this._harborSignature = signature;
            this.harborRepos = nextRepos;
            this.renderHarbor();
        };
        this._onVisibilityChange = () => {
            if (!document.hidden && !this.isCollapsed && this._renderWhileHidden) {
                this.render();
                this.renderHarbor();
            }
        };
        this._onSharedFilterRequest = request => {
            if (request?.clear && this.clearFilter()) return;
            this._publishSharedFilter(null, true);
        };
        this._onModeChanged = mode => {
            this._dashboardActive = mode === 'dashboard';
            if (this.isCollapsed && this._dashboardActive && this._filter) this.render();
        };
        this._villagePhase = null;
        this._countsPending = !world.agents.size;
        this._onVillageState = (state) => {
            const phase = state?.phase === VillagePhase.DEGRADED && linkDown(state)
                ? SERVER_UNREACHABLE
                : (state?.phase || null);
            const pending = phase === VillagePhase.STARTING || phase === VillagePhase.SYNCING
                || (state?.phase === VillagePhase.DEGRADED && !state.agentCount)
                || (phase === VillagePhase.FAILED && !state.link?.lastSnapshotAt);
            if (pending !== this._countsPending) {
                this._countsPending = pending;
                this._setText(this.countEl, pending ? '–' : this.world.agents.size);
            }
            if (phase === this._villagePhase) return;
            this._villagePhase = phase;
            if (this._emptyLegendEl) this._paintEmptyLegend(this._emptyLegendEl);
        };
        eventBus.on(EVENTS.VILLAGE_STATE, this._onVillageState);
        eventBus.on(EVENTS.AGENT_ADDED, this._onAgentUpdate);
        eventBus.on(EVENTS.AGENT_UPDATED, this._onAgentUpdate);
        eventBus.on(EVENTS.AGENT_REMOVED, this._onAgentRemoved);
        eventBus.on(EVENTS.HARBOR_UPDATED, this._onHarborUpdate);
        eventBus.on(EVENTS.DASHBOARD_FILTER_REQUESTED, this._onSharedFilterRequest);
        eventBus.on(EVENTS.MODE_CHANGED, this._onModeChanged);
        document.addEventListener('visibilitychange', this._onVisibilityChange);

        this._bindToggle();
        this._bindFilter();
        this._bindListClick();
        this._bindListKeyboard();
        this._applyCollapsedState();
        this.render();
        this.renderHarbor();
    }

    _handleAgentUpdate(agent) {
        if (this._destroyed) return;
        this._queueAgentChange(agent, 'upsert');
    }

    _handleAgentRemoved(agent) {
        if (this._destroyed) return;
        this._queueAgentChange(agent, 'remove');
    }

    _trackIncident(agent, type) {
        const id = agent?.id;
        if (id == null) return false;
        const key = String(id);
        const map = this._incidentBucketById || (this._incidentBucketById = new Map());
        const counts = this._incidentCounts || (this._incidentCounts = { needsYou: 0, errors: 0, quota: 0 });
        const prev = map.get(key) || null;
        const raw = type === 'remove' ? null : bucketForAgent(agent);
        const next = (raw === 'needsYou' || raw === 'errors' || raw === 'quota') ? raw : null;
        if (prev === next) {
            return Boolean(next && !this.isCollapsed && this.shelfEl
                && this._shelfRows.get(id)?.incidentKey !== incidentDetailKey(agent));
        }
        if (prev) counts[prev] = Math.max(0, counts[prev] - 1);
        if (next) {
            map.set(key, next);
            counts[next] += 1;
        } else {
            map.delete(key);
        }
        return true;
    }

    _syncIncidentsFromAgents(agents) {
        const map = this._incidentBucketById || (this._incidentBucketById = new Map());
        map.clear();
        const counts = { needsYou: 0, errors: 0, quota: 0 };
        // Keep the shelf's age sort limited to the four buckets it displays.
        const shelfAgents = [];
        for (const agent of agents || []) {
            if (!agent || agent.id == null) continue;
            const raw = bucketForAgent(agent);
            if (raw === 'needsYou' || raw === 'errors' || raw === 'quota') {
                map.set(String(agent.id), raw);
                counts[raw] += 1;
            } else if (raw !== 'yourMove') continue;
            shelfAgents.push(agent);
        }
        this._incidentCounts = counts;
        return shelfAgents;
    }

    _queueAgentChange(agent, type) {
        const urgent = this._trackIncident(agent, type);
        if (this.isCollapsed) {
            const count = this.world.agents.size;
            if (count !== this._collapsedCount) {
                this._collapsedCount = count;
                this._setText(this.countEl, this._countsPending ? '–' : count);
            }
            this._renderRailIncident();
            // Only a visible Dashboard with a live search needs index deltas.
            if (!this._dashboardActive || !this._filter) {
                this._indexDirty = true;
                return;
            }
        }
        const id = agent?.id;
        if (id) {
            // Keep only the final operation for each agent in this batch. This
            // preserves the final world state while avoiding repeated index work.
            this._pendingAgentChanges.set(id, { agent, type });
        } else {
            // A malformed event can still mean the resident list changed.
            this._reactiveRenderPending = true;
        }
        this._scheduleReactiveRender(urgent);
    }

    _scheduleReactiveRender(urgent = false) {
        if (this._destroyed || this._reactiveFrame !== null) return;
        if (this._reactiveTimer != null) {
            if (!urgent) return;
            this._cancelReactiveFrame();
        }

        const generation = ++this._reactiveFrameGeneration;
        // Lead with a frame, then use one fixed deadline for the entire
        // trailing batch. An incident can promote that batch to the next frame.
        if (!urgent && this._lastReactiveRender != null) {
            const elapsed = Date.now() - this._lastReactiveRender;
            if (elapsed >= 0 && elapsed < REACTIVE_RENDER_INTERVAL_MS) {
                this._reactiveTimer = setTimeout(() => {
                    if (generation !== this._reactiveFrameGeneration) return;
                    this._reactiveTimer = null;
                    this._scheduleReactiveRender(true);
                }, REACTIVE_RENDER_INTERVAL_MS - elapsed);
                return;
            }
        }
        const callback = () => {
            if (generation !== this._reactiveFrameGeneration) return;
            this._reactiveFrame = null;
            if (this._destroyed) return;
            if (!this._reindexPendingAgentChanges()) return;
            this._lastReactiveRender = Date.now();
            // Read selection only after all queued events have been applied so
            // the frame cannot paint an intermediate cross-mode selection.
            if (!this._destroyed) this.render();
        };
        const frame = this._requestAnimationFrame(callback);
        if (frame === null || frame === undefined) {
            // Browsers targeted by ClaudeVille provide rAF. Keep the sidebar
            // usable in a non-browser harness without introducing a timer.
            callback();
            return;
        }
        this._reactiveFrame = frame;
    }

    _requestAnimationFrame(callback) {
        if (typeof requestAnimationFrame !== 'function') return null;
        return requestAnimationFrame(callback);
    }

    _cancelAnimationFrame(frame) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    }

    _cancelReactiveFrame() {
        if (this._reactiveFrame === null && this._reactiveTimer == null) return;
        this._reactiveFrameGeneration++;
        if (this._reactiveTimer != null) clearTimeout(this._reactiveTimer);
        this._reactiveTimer = null;
        if (this._reactiveFrame !== null) this._cancelAnimationFrame(this._reactiveFrame);
        this._reactiveFrame = null;
    }

    _reindexPendingAgentChanges() {
        if (this._destroyed || (this.isCollapsed && !(this._dashboardActive && this._filter))) {
            if (this.isCollapsed) this._indexDirty = true;
            this._pendingAgentChanges.clear();
            this._reactiveRenderPending = false;
            return false;
        }

        const changes = this._pendingAgentChanges;
        const shouldRender = this._reactiveRenderPending || changes.size > 0;
        this._pendingAgentChanges = new Map();
        this._reactiveRenderPending = false;

        if (!this._filter || this._indexDirty) {
            this._indexDirty = true;
            return shouldRender;
        }
        for (const [id, change] of changes) {
            if (change.type === 'remove') this.searchIndex.remove(id);
            else this._indexAgent(change.agent);
        }
        return shouldRender;
    }

    _flushPendingReactiveChanges() {
        if (this._destroyed) return false;
        this._cancelReactiveFrame();
        return this._reindexPendingAgentChanges();
    }

    _refreshDirtyIndex() {
        if (!this._indexDirty) return;
        this.searchIndex.clear();
        for (const agent of this.world.agents.values()) this._indexAgent(agent);
        this._indexDirty = false;
    }

    _bindFilter() {
        if (!this.listEl) return;
        const wrap = el('div', { className: 'sidebar__filter' }, [
            el('input', {
                className: 'sidebar__filter-input',
                ariaLabel: 'Search agents',
            }),
        ]);
        this._filterWrapEl = wrap;
        this.filterEl = wrap.firstChild;
        this.filterEl.type = 'text';
        this.filterEl.placeholder = this._mobileDrawer ? 'Search agents, tools, files…' : 'Find agents, tools, files';
        this.filterEl.setAttribute('aria-controls', 'agentList');
        this.filterEl.setAttribute('aria-keyshortcuts', '/ Control+k Meta+k');
        this.listEl.parentNode?.insertBefore(wrap, this.listEl);
        this._onFilterInput = event => this._handleFilterInput(event);
        this.filterEl.addEventListener('input', this._onFilterInput);
        this._onFilterKeydown = (event) => {
            const hadPendingChanges = this._flushPendingReactiveChanges();
            if (hadPendingChanges) {
                this._renderSignature = '';
                this.render();
            }
            if (this._handleAgentNavigationKey(event, { fromSearch: true })) return;
            if (event.key === 'Escape' && this.clearFilter()) {
                event.preventDefault();
                event.stopPropagation();
            }
        };
        this.filterEl.addEventListener('keydown', this._onFilterKeydown);
    }

    focusSearch() {
        if (this._destroyed || !this.filterEl) return false;
        if (this.isCollapsed) {
            this.isCollapsed = false;
            this._persistCollapsed();
            this._applyCollapsedState();
            this._renderExpanded();
        }
        this.filterEl.focus({ preventScroll: true });
        this.filterEl.select();
        return document.activeElement === this.filterEl;
    }

    clearFilter() {
        if (this._destroyed || !this._filter) return false;
        this._filter = '';
        if (this.filterEl) this.filterEl.value = '';
        this._renderFilterChange();
        return true;
    }

    _handleFilterInput(event) {
        if (this._destroyed) return;
        const wasFiltered = Boolean(this._filter);
        this._filter = String(event.target.value || '').trim().toLowerCase();
        this._renderFilterChange();
        if (!wasFiltered && this._filter) this._scheduleSelectedDetailIndex(this.selection.selectedId);
    }

    _renderFilterChange() {
        this._renderSignature = '';
        if (!this._filter) {
            this.searchIndex.clear();
            this._indexDirty = true;
        }
        // Filter changes are operator input: apply queued index deltas and
        // render now instead of making the keystroke wait for the next frame.
        this._flushPendingReactiveChanges();
        if (this.isCollapsed) this._publishSharedFilter();
        else this.render();
    }

    _indexAgent(agent) {
        if (!agent?.id) return;
        const cachedDetail = sessionDetailsService.detailCacheState(agent)?.value || null;
        this.searchIndex.upsert(agent, {
            modelLabel: modelPresentation(agent)?.label || '',
            detail: cachedDetail,
        });
    }

    _scheduleSelectedDetailIndex(agentId, attempt = 0) {
        if (this._detailIndexTimer) clearTimeout(this._detailIndexTimer);
        this._detailIndexTimer = null;
        if (!agentId || this._destroyed || this.isCollapsed || !this._filter) return;

        const agent = this.world.agents.get(agentId);
        const cachedDetail = agent && sessionDetailsService.detailCacheState(agent)?.value;
        if (cachedDetail) {
            const changed = this.searchIndex.upsert(agent, {
                modelLabel: modelPresentation(agent)?.label || '',
                detail: cachedDetail,
            });
            if (changed) {
                this._flushPendingReactiveChanges();
                this._renderSignature = '';
                this.render();
            }
            return;
        }

        // The selected-agent panel may currently be filling the shared cache.
        // Probe only that one cache key; these checks never initiate a fetch.
        const delays = [500, 1000, 3000];
        if (attempt >= delays.length) return;
        this._detailIndexTimer = setTimeout(() => {
            this._detailIndexTimer = null;
            if (this.selection.selectedId === agentId) {
                this._scheduleSelectedDetailIndex(agentId, attempt + 1);
            }
        }, delays[attempt]);
    }

    _bindToggle() {
        if (!this.toggleEl) return;
        const body = this.listEl?.parentElement;
        if (body) {
            body.id = 'sidebarBody';
            this.toggleEl.setAttribute('aria-controls', 'attentionShelf yourMoveShelf sidebarBody');
        }
        this._onToggleClick = () => {
            this.isCollapsed = !this.isCollapsed;
            this._persistCollapsed();
            this._applyCollapsedState();
            if (!this.isCollapsed) this._renderExpanded();
        };
        this.toggleEl.addEventListener('click', this._onToggleClick);
        // The collapsed rail's incident pip opens the roster onto its shelf.
        this._onIncidentClick = () => {
            if (!this.isCollapsed) return;
            const active = typeof document !== 'undefined' ? document.activeElement : null;
            const hadFocus = Boolean(active && (active === this.incidentEl || this.incidentEl?.contains?.(active)));
            this._onToggleClick();
            if (hadFocus && !this.isCollapsed) {
                const target = (!this._dashboardActive && !this.shelfEl?.hidden
                    && this.shelfEl?.querySelector?.('.attention-shelf__agent'))
                    || this.toggleEl;
                target?.focus?.({ preventScroll: true });
            }
        };
        this.incidentEl?.addEventListener('click', this._onIncidentClick);
        if (this._mobileDrawer && this.sidebarEl) {
            // The drawer's scrim is the aside's own ::after (mobile.css), so a
            // press on it targets the aside itself, never one of its children.
            this._onDrawerScrimClick = (event) => {
                if (event.target === this.sidebarEl) this._closeMobileDrawer();
            };
            this.sidebarEl.addEventListener('click', this._onDrawerScrimClick);
        }
    }

    _persistCollapsed() {
        if (!this._mobileDrawer) safeStorageSet(SIDEBAR_COLLAPSED_STORAGE_KEY, String(this.isCollapsed));
    }

    _closeMobileDrawer() {
        if (!this._mobileDrawer || this.isCollapsed) return;
        this.isCollapsed = true;
        this._applyCollapsedState();
    }

    _bindListClick() {
        if (!this.listEl) return;
        this._onListClick = (event) => {
            const toggle = event.target.closest('.sidebar__workflow-toggle[data-workflow-id]');
            if (toggle && this.listEl.contains(toggle)) {
                this._flushPendingReactiveChanges();
                const wfId = toggle.dataset.workflowId;
                if (this._collapsedWorkflows.has(wfId)) this._collapsedWorkflows.delete(wfId);
                else this._collapsedWorkflows.add(wfId);
                this._renderSignature = '';
                this.render();
                return;
            }
            const crewToggle = event.target.closest('.sidebar__crew-toggle[data-crew-lead]');
            if (crewToggle && this.listEl.contains(crewToggle)) {
                this._flushPendingReactiveChanges();
                const leadId = crewToggle.dataset.crewLead;
                if (this._expandedCrews.has(leadId)) this._expandedCrews.delete(leadId);
                else this._expandedCrews.add(leadId);
                this._renderSignature = '';
                this.render();
                return;
            }
            // 4.12 — subagent parent link: select the parent instead of
            // toggling the row's own selection.
            const parentLink = event.target.closest('.sidebar__agent-parent[data-parent-id]');
            if (parentLink && this.listEl.contains(parentLink)) {
                const parent = this.world.agents.get(parentLink.dataset.parentId);
                if (parent) emitAgentSelected(parent);
                return;
            }
            const select = event.target.closest('.sidebar__agent-select[data-agent-id]');
            if (!select || !this.listEl.contains(select)) return;
            const id = select.dataset.agentId;
            this._highlightedAgentId = id;
            this._syncRovingTabindex(id);
            toggleAgentSelection(this.world, id, this.selection.selectedId);
        };
        this.listEl.addEventListener('click', this._onListClick);
    }

    _bindListKeyboard() {
        if (!this.listEl) return;
        this._onListKeydown = (event) => {
            if (event.key === 'Escape' && this.clearFilter()) {
                event.preventDefault();
                event.stopPropagation();
                this.filterEl?.focus({ preventScroll: true });
                return;
            }
            if (!event.target.closest('.sidebar__agent-select[data-agent-id]')) return;
            this._handleAgentNavigationKey(event);
        };
        this.listEl.addEventListener('keydown', this._onListKeydown);
    }

    _visibleAgentSelects() {
        return [...(this.listEl?.querySelectorAll('.sidebar__agent-select[data-agent-id]') || [])]
            .filter(select => !select.closest('.sidebar__workflow-group--collapsed')
                && !select.closest('.sidebar__crew-members:not(.sidebar__crew-pinned)')?.closest('.sidebar__crew--collapsed'));
    }

    _syncRovingTabindex(preferredId = this._highlightedAgentId) {
        const selects = this._visibleAgentSelects();
        if (!selects.length) {
            this._highlightedAgentId = null;
            return;
        }
        const preferred = selects.find(select => select.dataset.agentId === preferredId);
        const selected = selects.find(select => select.dataset.agentId === this.selection.selectedId);
        const highlighted = preferred || selected || selects[0];
        this._highlightedAgentId = highlighted.dataset.agentId;
        for (const select of selects) {
            const tabIndex = select === highlighted ? 0 : -1;
            if (select.tabIndex !== tabIndex) select.tabIndex = tabIndex;
        }
    }

    _focusAgentSelect(select) {
        if (!select) return;
        this._highlightedAgentId = select.dataset.agentId;
        this._syncRovingTabindex(this._highlightedAgentId);
        select.focus({ preventScroll: true });
        select.scrollIntoView?.({ block: 'nearest' });
    }

    _handleAgentNavigationKey(event, { fromSearch = false } = {}) {
        const keys = new Set(['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter']);
        if (!keys.has(event.key)) return false;
        const selects = this._visibleAgentSelects();
        if (!selects.length) return false;

        event.preventDefault();
        event.stopPropagation();
        const activeIndex = fromSearch
            ? -1
            : selects.findIndex(select => select === event.target.closest('.sidebar__agent-select'));
        let nextIndex = activeIndex;
        if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = selects.length - 1;
        else if (event.key === 'ArrowDown') nextIndex = activeIndex < 0
            ? 0
            : (activeIndex + 1) % selects.length;
        else if (event.key === 'ArrowUp') nextIndex = activeIndex < 0
            ? selects.length - 1
            : (activeIndex - 1 + selects.length) % selects.length;
        else if (event.key === 'Enter') {
            const highlighted = fromSearch
                ? selects.find(select => select.dataset.agentId === this._highlightedAgentId) || selects[0]
                : selects[activeIndex];
            const agent = this.world.agents.get(highlighted?.dataset.agentId);
            if (agent) emitAgentSelected(agent);
            return true;
        }
        this._focusAgentSelect(selects[nextIndex]);
        return true;
    }

    _applyCollapsedState() {
        if (this.isCollapsed) {
            if (this._flushPendingReactiveChanges()) this._publishSharedFilter();
            this._renderWhileHidden = true;
            this._collapsedCount = this.world.agents.size;
            this._setText(this.countEl, this._countsPending ? '–' : this._collapsedCount);
            for (const row of [...this._shelfRows.values(), ...(this._yourMoveShelf?.rows.values() || [])]) {
                row.unsubscribe?.();
                row.unsubscribe = null;
            }
            this._clearHarborRows();
            for (const row of this._agentRows.values()) {
                this._stopRowClock(row);
                row._sidebarSignature = '';
            }
        }
        if (!this.sidebarEl) return;
        this.sidebarEl.classList.toggle('sidebar--collapsed', this.isCollapsed);
        // mobile.css keys the drawer on this, not on the class: until Sidebar
        // sets it, the drawer stays shut, so boot never flashes it open.
        if (this._mobileDrawer) this.sidebarEl.dataset.cvDrawer = this.isCollapsed ? 'closed' : 'open';

        if (this.toggleEl) {
            const label = this.isCollapsed ? 'Expand agent sidebar' : 'Collapse agent sidebar';
            this.toggleEl.textContent = this.isCollapsed ? '>' : '<';
            this.toggleEl.setAttribute('aria-label', label);
            this.toggleEl.setAttribute('aria-expanded', String(!this.isCollapsed));
            this.toggleEl.dataset.tip = this.isCollapsed ? 'Expand sidebar' : 'Collapse sidebar';
        }
        this._renderRailIncident();
    }

    // The 40px rail keeps one honest signal: a pip and the count of agents
    // needing you, erroring or quota-limited, in the lead bucket's hue.
    // Reads incrementally maintained bucket counts so collapsed updates stay
    // O(1) without enumerating or sorting the roster.
    _renderRailIncident() {
        const button = this.incidentEl;
        if (!button) return;
        const counts = this.isCollapsed && !this._mobileDrawer && this._incidentCounts
            ? this._incidentCounts
            : null;
        const parts = counts
            ? ['needsYou', 'errors', 'quota'].map(bucket => [bucket, counts[bucket] || 0]).filter(([, count]) => count > 0)
            : [];
        const total = parts.reduce((sum, [, count]) => sum + count, 0);
        const signature = parts.map(([bucket, count]) => `${bucket}:${count}`).join(',');
        if (button.hidden === (total === 0) && this._railIncidentSignature === signature) return;
        this._railIncidentSignature = signature;
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        const hadFocus = Boolean(total === 0 && active && (active === button || button.contains?.(active)));
        button.hidden = total === 0;
        if (!total) {
            if (hadFocus && this.isCollapsed) this.toggleEl?.focus?.({ preventScroll: true });
            return;
        }
        const summary = parts.map(([bucket, count]) => `${count} ${bucketWord(bucket)}`).join(' · ');
        button.dataset.lead = parts[0][0];
        button.dataset.tip = `${summary} · expand sidebar`;
        button.setAttribute('aria-label', `${summary}. Expand agent sidebar`);
        this._setText(button.querySelector?.('.sidebar__incident-count'), total);
    }

    _renderExpanded() {
        this._flushPendingReactiveChanges();
        this._renderSignature = '';
        this.render();
        this.renderHarbor();
    }

    _renderAttentionShelf(agents) {
        if (!this.shelfEl) return;
        const buckets = bucketAgents(agents);
        this._renderYourMoveShelf(buckets.yourMove);
        const exceptions = [...buckets.needsYou, ...buckets.errors, ...buckets.quota];
        const previousFocus = document.activeElement;
        if (this.shelfEl.hidden !== !exceptions.length) this.shelfEl.hidden = !exceptions.length;
        if (!this._shelfList) {
            this._shelfHeading = el('div', { className: 'attention-shelf__heading' });
            this._shelfList = el('div', { className: 'attention-shelf__list' });
            this._shelfExpand = el('button', { className: 'attention-shelf__expand' });
            this._shelfExpand.type = 'button';
            this._shelfList.id = 'attentionShelfList';
            this._shelfExpand.setAttribute('aria-controls', this._shelfList.id);
            this._shelfExpand.onclick = () => {
                this._shelfExpanded = !this._shelfExpanded;
                this._renderAttentionShelf(Array.from(this.world.agents.values()));
            };
            this.shelfEl.append(this._shelfHeading, this._shelfList, this._shelfExpand);
        }
        // Only non-zero buckets speak (0.6: zeros dim or go), with the same
        // words as the World plates and the top bar's lit slot.
        // Each phrase is one nowrap span in its bucket's hue, so a narrow
        // shelf wraps between phrases, never inside `2 NEEDS YOU`.
        const phrases = ['needsYou', 'errors', 'quota']
            .map(bucket => [bucket, buckets[bucket].length, bucketWord(bucket, 'upper')])
            .filter(([, count]) => count > 0);
        const heading = phrases.map(([, count, word]) => `${count} ${word}`).join(' · ');
        if (this._shelfHeadingText !== heading) {
            this._shelfHeadingText = heading;
            replaceChildren(this._shelfHeading, phrases.flatMap(([bucket, count, word], index) => [
                index ? el('span', { className: 'attention-shelf__sep', text: ' · ' }) : null,
                el('span', { className: 'attention-shelf__phrase', dataset: { bucket }, text: `${count} ${word}` }),
            ]));
        }
        const lead = buckets.needsYou.length ? 'needsYou' : buckets.errors.length ? 'errors' : 'quota';
        if (this.shelfEl.dataset && this.shelfEl.dataset.lead !== lead) this.shelfEl.dataset.lead = lead;
        // 9.5 / one ask, one frame: the shelf wears the attn slice of its lead.
        const shelfClass = `attention-shelf cv-frame ${SHELF_FRAME[lead]}`;
        if (this.shelfEl.className !== shelfClass) this.shelfEl.className = shelfClass;
        this._syncShelfRows({
            el: this.shelfEl,
            list: this._shelfList,
            expand: this._shelfExpand,
            rows: this._shelfRows,
            expanded: this._shelfExpanded,
            visible: 2,
            fewerLabel: 'Show first two',
            // Why it needs you; the tip adds the request itself.
            lineOf: attentionReason,
            tipOf: safePromptDetail,
        }, exceptions, previousFocus);
    }

    // The leads whose next prompt is yours, right under the exceptions: a
    // quiet frame in the completed stone hue, never the attention one.
    _renderYourMoveShelf(leads) {
        const shelf = this._yourMoveShelf;
        if (!shelf) return;
        if (shelf.el.hidden !== !leads.length) shelf.el.hidden = !leads.length;
        if (!shelf.list) {
            shelf.heading = el('div', { className: 'attention-shelf__heading' });
            shelf.list = el('div', { className: 'attention-shelf__list' });
            shelf.list.id = 'yourMoveShelfList';
            shelf.expand = el('button', { className: 'attention-shelf__expand' });
            shelf.expand.type = 'button';
            shelf.expand.setAttribute('aria-controls', shelf.list.id);
            shelf.expand.onclick = () => {
                shelf.expanded = !shelf.expanded;
                this._renderYourMoveShelf(bucketAgents(this.world.agents).yourMove);
            };
            shelf.el.append(shelf.heading, shelf.list, shelf.expand);
        }
        this._setText(shelf.heading, `${leads.length} ${bucketWord('yourMove', 'upper')}`);
        this._syncShelfRows(shelf, leads, document.activeElement);
    }

    _syncShelfRows(shelf, agents, previousFocus) {
        const hadFocus = shelf.el.contains(previousFocus);
        const liveIds = new Set(agents.map(agent => agent.id));
        for (const [id, row] of shelf.rows) {
            if (liveIds.has(id)) continue;
            row.unsubscribe?.();
            row.button.remove();
            shelf.rows.delete(id);
        }
        // A focused row keeps its place across polls; other updates use the same
        // oldest-first ordering as the Dashboard's shared SignalLedger buckets.
        const focused = shelf.list.contains(previousFocus);
        const buttons = agents.map(agent => {
            let row = shelf.rows.get(agent.id);
            if (!row) {
                const name = el('span', { className: 'attention-shelf__name' });
                const age = el('span', { className: 'attention-shelf__age' });
                const signal = el('span', { className: 'attention-shelf__signal' });
                const button = el('button', { className: 'attention-shelf__agent' }, [name, signal, age]);
                button.type = 'button';
                row = { button, name, signal, age, agent };
                button.onclick = () => {
                    const scroller = this.listEl?.parentElement;
                    const top = scroller?.scrollTop;
                    emitAgentSelected(row.agent);
                    if (scroller) scroller.scrollTop = top;
                };
                shelf.rows.set(agent.id, row);
                if (focused) shelf.list.append(button);
            }
            row.agent = agent;
            row.unsubscribe ??= subscribeElapsedText(row.age, now => waitAnchor(row.agent) ? formatElapsed(now - waitAnchor(row.agent)) : '');
            this._setText(row.name, agent.name || agent.id);
            this._setText(row.age, waitAnchor(agent) ? formatElapsed(Date.now() - waitAnchor(agent)) : '');
            const bucket = bucketForAgent(agent);
            const signal = shelf.lineOf(agent);
            const detail = shelf.tipOf(agent);
            if (shelf.el === this.shelfEl) row.incidentKey = incidentDetailKey(agent, detail);
            this._setText(row.signal, signal);
            if (row.button.dataset.bucket !== bucket) row.button.dataset.bucket = bucket;
            const tip = [agent.name || agent.id, signal, detail].filter(Boolean).join(' · ');
            if (row.button.dataset.tip !== tip) row.button.dataset.tip = tip;
            return row.button;
        });
        if (!focused && !this._childrenInOrder(shelf.list, buttons)) shelf.list.append(...buttons);
        // While a row has focus, preserve its position and cap new arrivals
        // too. An overflowing shelf must never push the filter off screen.
        const ordered = shelf.list.children;
        for (let i = 0; i < ordered.length; i++) {
            const hidden = !shelf.expanded && i >= shelf.visible;
            if (ordered[i].hidden !== hidden) ordered[i].hidden = hidden;
        }
        const hideExpand = agents.length <= shelf.visible;
        if (shelf.expand.hidden !== hideExpand) shelf.expand.hidden = hideExpand;
        this._setText(shelf.expand, shelf.expanded ? shelf.fewerLabel : `Show all · +${Math.max(0, agents.length - shelf.visible)}`);
        this._setAttribute(shelf.expand, 'aria-expanded', Boolean(shelf.expanded));
        if (hadFocus && (!shelf.el.contains(previousFocus) || previousFocus.hidden || shelf.el.hidden)) {
            (ordered[0] || this.toggleEl)?.focus();
        }
    }

    render() {
        if (this._destroyed) return;
        this._setText(this.countEl, this._countsPending ? '–' : this.world.agents.size);
        if (this.isCollapsed) {
            this._renderWhileHidden = true;
            this._collapsedCount = this.world.agents.size;
            this._renderRailIncident?.();
            if (this._dashboardActive && this._filter) this._publishSharedFilter();
            return;
        }
        if (this._filter && this._indexDirty) this._refreshDirtyIndex();
        const agents = Array.from(this.world.agents.values());
        const shelfAgents = this._syncIncidentsFromAgents?.(agents);
        // The shelf runs before the suspended-render bail-out so the exception
        // list stays honest while row rendering is paused.
        this._renderAttentionShelf?.(shelfAgents);
        const searchResults = this._filter ? this.searchIndex.search(this._filter, this.world.agents.keys()) : [];
        this._publishSharedFilter(searchResults);
        if (this._isRenderHidden()) {
            this._renderWhileHidden = true;
            return;
        }
        this._renderWhileHidden = false;
        const matchesById = new Map(searchResults.map(match => [match.agentId, match]));
        this._reconcileWorkflowState(agents);
        // The shared clock owns elapsed text. Only changes to the start
        // time itself belong in the list and row signatures.
        const rowExtras = new Map();
        for (const agent of agents) {
            let parentLabel = '';
            if (agent.parentSessionId) {
                const parent = this.world.agents.get(agent.parentSessionId);
                parentLabel = parent && !hasDeparted(parent) ? parent.name : 'ended';
            }
            rowExtras.set(agent.id, {
                parentLabel,
                searchContext: this._filter ? matchesById.get(agent.id)?.context || null : null,
            });
        }
        const signature = [
            this._filter,
            this.searchIndex.revision,
            [...this._collapsedWorkflows].sort().join(','),
            [...this._expandedCrews].sort().join(','),
            agents
                .map(agent => sidebarListRowKey(agent, rowExtras.get(agent.id)))
                .join('\n'),
        ].join('');
        // Selection and keyboard navigation patch their own rows synchronously.
        if (signature === this._renderSignature) return;
        this._renderSignature = signature;
        // UI-3 — scroll, focus and selection are captured only before a
        // placement that moves a node: reading scrollTop after the other
        // components' writes forces a layout, and a render that only patches
        // text (ages, status words) leaves all three intact.
        let transientState = null;
        const place = (parent, desired) => {
            if (this._childrenInOrder(parent, desired)) return;
            transientState ||= this._captureTransientState();
            this._placeChildren(parent, desired);
        };

        // FK-4 — a crew nests under its lead (its topmost live ancestor), in
        // the lead's project group even when a child works in another
        // directory, as the Dashboard folds it.
        const crewLeadOf = crewLeadsById(this.world.agents);
        const teams = new Map();
        const groupMap = new Map();
        for (const agent of agents) {
            // Implicit squads depend on the entire team, including filtered
            // members and members displayed under another project.
            const team = agent.teamName;
            if (team) {
                if (!teams.has(team)) teams.set(team, []);
                teams.get(team).push(agent);
            }
            const key = projectKeyForAgent(crewLeadOf.get(agent.id) || agent);
            if (!groupMap.has(key)) groupMap.set(key, { visible: [], bestScore: -1 });
            const group = groupMap.get(key);
            const match = matchesById.get(agent.id);
            if (this._filter && !match) continue;
            group.visible.push(agent);
            if (match) group.bestScore = Math.max(group.bestScore, match.score);
        }
        for (const [team, members] of teams) {
            if (isImplicitSessionTeam(team, members)) teams.delete(team);
        }
        const groups = [...groupMap];
        if (this._filter) groups.sort((a, b) => b[1].bestScore - a[1].bestScore);

        const nodes = [];
        const visibleProjectPaths = new Set();
        const visibleWorkflowKeys = new Set();
        const visibleCrewLeads = new Set();
        for (const [projectPath, { visible }] of groups) {
            if (visible.length === 0) continue;
            if (this._filter) visible.sort((a, b) => matchesById.get(b.id).score - matchesById.get(a.id).score);
            visibleProjectPaths.add(projectPath);

            const { topLevel, workflows, crews } = nestCrewRows(visible, crewLeadOf);

            const projectName = shortProjectName(projectPath, i18n.t('unknownProject'));
            const profile = projectProfile(projectPath, { surface: 'sidebar' });
            let groupEl = this._projectGroups.get(projectPath);
            if (!groupEl) {
                groupEl = this._createProjectGroup();
                this._projectGroups.set(projectPath, groupEl);
            }
            // FK-3 — an implicit `session-` team is its parent's squad: no swatch.
            const teamNames = [...new Set(visible.map(agent => agent.teamName).filter(team => teams.has(team)))];
            const remoteHosts = new Set(visible.map(agent => remoteHostLabelFor(agent)));
            const remoteHostLabel = remoteHosts.size === 1 && !remoteHosts.has('')
                ? [...remoteHosts][0]
                : null;
            this._patchProjectGroup(groupEl, projectName, visible.length, profile, teamNames, remoteHostLabel);
            const groupNodes = [groupEl._sidebarRefs.header];

            const workflowNode = (workflowId, members, nested) => {
                const workflowName = members[0]?.workflowName || workflowId;
                // A search reveals matching workflow members without mutating
                // the operator's persisted collapsed/expanded preference.
                const collapsed = !this._filter && this._collapsedWorkflows.has(workflowId);
                const workflowKey = `${projectPath}\u0001${workflowId}`;
                visibleWorkflowKeys.add(workflowKey);
                let wfEl = this._workflowGroups.get(workflowKey);
                if (!wfEl) {
                    wfEl = this._createWorkflowGroup(workflowId);
                    this._workflowGroups.set(workflowKey, wfEl);
                }
                this._patchWorkflowGroup(wfEl, workflowName, members.length, collapsed);
                const memberNodes = [];
                for (const agent of members) {
                    memberNodes.push(this._getAgentRow(agent, profile, { ...rowExtras.get(agent.id), nested }));
                }
                place(wfEl._sidebarRefs.members, memberNodes);
                return wfEl;
            };

            for (const agent of topLevel) {
                groupNodes.push(this._getAgentRow(agent, profile, rowExtras.get(agent.id)));
                const crew = crews.get(agent.id) || [];
                // The count outlives its rows: finished helpers leave the list.
                const progressText = crewProgressText(agent.crewProgress);
                if (!crew.length && !progressText) continue;
                visibleCrewLeads.add(agent.id);
                const plan = crewFoldPlan(crew, {
                    filter: this._filter,
                    expanded: this._expandedCrews.has(agent.id),
                    collapsedWorkflows: this._collapsedWorkflows,
                });
                const pinned = [];
                const rows = [];
                const crewWorkflows = new Map();
                for (const member of crew) {
                    const row = () => this._getAgentRow(member, profile, { ...rowExtras.get(member.id), nested: true });
                    if (plan.pinnedIds.has(member.id)) {
                        pinned.push(row());
                    } else if (member.agentType === 'workflow-subagent' && member.workflowId) {
                        if (!crewWorkflows.has(member.workflowId)) crewWorkflows.set(member.workflowId, []);
                        crewWorkflows.get(member.workflowId).push(member);
                    } else {
                        rows.push(row());
                    }
                }
                for (const [workflowId, members] of crewWorkflows) rows.push(workflowNode(workflowId, members, true));
                let crewEl = this._crewGroups.get(agent.id);
                if (!crewEl) {
                    crewEl = this._createCrewGroup(agent.id);
                    this._crewGroups.set(agent.id, crewEl);
                }
                this._patchCrewGroup(crewEl, plan, profile, [progressText, progressText && agent.crewProgress.phase].filter(Boolean).join('\n'));
                place(crewEl._sidebarRefs.pinned, pinned);
                place(crewEl._sidebarRefs.members, rows);
                groupNodes.push(crewEl);
            }

            for (const [workflowId, members] of workflows) groupNodes.push(workflowNode(workflowId, members, false));

            place(groupEl, groupNodes);
            nodes.push(groupEl);
        }

        this._prunePersistentElements(agents, visibleProjectPaths, visibleWorkflowKeys, visibleCrewLeads);
        if (agents.length === 0) {
            this._emptyLegendEl ||= this._emptyLegendNodes()[0];
            place(this.listEl, [this._emptyLegendEl]);
        } else if (nodes.length === 0) {
            this._emptyNoMatchEl ||= el('div', {
                className: 'sidebar__empty-nomatch',
                text: 'No agents match your filter',
            });
            place(this.listEl, [this._emptyNoMatchEl]);
        } else {
            place(this.listEl, nodes);
        }
        // The elapsed ticker prunes detached nodes. Mark hidden rows stopped
        // now so _getAgentRow re-subscribes even after a long search.
        if (this._filter) {
            for (const [id, row] of this._agentRows) {
                if (!matchesById.has(id)) this._stopRowClock(row);
            }
        }
        this._applyWorkflowToggleState();
        this._syncSelection(null, this.selection.selectedId);
        this._syncRovingTabindex();
        this._restoreTransientState(transientState);
    }

    _publishSharedFilter(results = null, force = false) {
        if (this._destroyed) return;
        if (this._filter && this._indexDirty) this._refreshDirtyIndex();
        const matches = results || (this._filter ? this.searchIndex.search(this._filter, this.world.agents.keys()) : []);
        const signature = `${this._filter}\u0001${this.searchIndex.revision}\u0001${matches
            .map(match => `${match.agentId}:${match.score}:${match.context || ''}`)
            .join('\u0002')}`;
        if (!force && signature === this._sharedFilterSignature) return;
        this._sharedFilterSignature = signature;
        eventBus.emit(EVENTS.DASHBOARD_FILTER_CHANGED, {
            query: this._filter,
            matches: matches.map(match => ({
                agentId: match.agentId,
                score: match.score,
                context: match.context || null,
            })),
            revision: this.searchIndex.revision,
        });
    }

    _reconcileWorkflowState(agents, now = Date.now()) {
        const liveIds = new Set();
        for (const agent of agents) {
            if (agent.agentType !== 'workflow-subagent' || !agent.workflowId) continue;
            const workflowId = String(agent.workflowId);
            liveIds.add(workflowId);
            if (!this._seenWorkflows.has(workflowId)) {
                this._seenWorkflows.add(workflowId);
                this._collapsedWorkflows.add(workflowId);
            }
            this._workflowLastSeenAt.set(workflowId, now);
        }

        const grace = [];
        for (const workflowId of this._seenWorkflows) {
            if (liveIds.has(workflowId)) continue;
            const lastSeenAt = this._workflowLastSeenAt.get(workflowId) || 0;
            if (now - lastSeenAt >= WORKFLOW_STATE_GRACE_MS) {
                this._forgetWorkflow(workflowId);
            } else {
                grace.push([workflowId, lastSeenAt]);
            }
        }
        grace.sort((a, b) => b[1] - a[1]);
        for (const [workflowId] of grace.slice(WORKFLOW_STATE_GRACE_LIMIT)) {
            this._forgetWorkflow(workflowId);
        }
        this._scheduleWorkflowPrune(liveIds, now);
    }

    _forgetWorkflow(workflowId) {
        this._seenWorkflows.delete(workflowId);
        this._collapsedWorkflows.delete(workflowId);
        this._workflowLastSeenAt.delete(workflowId);
    }

    _scheduleWorkflowPrune(liveIds, now) {
        let nextAt = Infinity;
        for (const [workflowId, lastSeenAt] of this._workflowLastSeenAt) {
            if (!liveIds.has(workflowId)) {
                nextAt = Math.min(nextAt, lastSeenAt + WORKFLOW_STATE_GRACE_MS);
            }
        }
        if (!Number.isFinite(nextAt)) {
            if (this._workflowPruneTimer) clearTimeout(this._workflowPruneTimer);
            this._workflowPruneTimer = null;
            this._workflowPruneAt = 0;
            return;
        }
        if (this._workflowPruneTimer && this._workflowPruneAt <= nextAt) return;
        if (this._workflowPruneTimer) clearTimeout(this._workflowPruneTimer);
        this._workflowPruneAt = nextAt;
        this._workflowPruneTimer = setTimeout(() => {
            this._workflowPruneTimer = null;
            this._workflowPruneAt = 0;
            if (!this._destroyed) this.render();
        }, Math.max(0, nextAt - now));
    }

    // Empty-list copy follows the village phase: an empty list while syncing
    // or while a source is unreadable is not an empty village.
    _emptyLegendNodes() {
        const root = el('div', { className: 'sidebar__empty' }, [
            el('div', { className: 'sidebar__empty-title' }),
            el('div', { className: 'sidebar__empty-cta' }),
        ]);
        this._paintEmptyLegend(root);
        return [root];
    }

    _paintEmptyLegend(root) {
        const [title, cta] = root.children;
        const copy = SIDEBAR_EMPTY_COPY[this._villagePhase] || SIDEBAR_EMPTY_COPY[VillagePhase.SYNCING];
        this._setText(title, copy.title);
        this._setText(cta, copy.cta);
    }

    _isRenderHidden() {
        if (this.isCollapsed || document.hidden) return true;
        if (!this.sidebarEl || !this.listEl) return true;
        return this.sidebarEl.hidden || this.sidebarEl.style?.display === 'none';
    }

    _setText(node, value) {
        const text = String(value ?? '');
        if (node && node.textContent !== text) node.textContent = text;
    }

    _setNodeText(node, value) {
        const text = String(value ?? '');
        if (node.nodeValue !== text) node.nodeValue = text;
    }

    _setAttribute(node, name, value) {
        const text = String(value);
        if (node.getAttribute?.(name) !== text) node.setAttribute(name, text);
    }

    _setStyle(node, property, value) {
        const text = value || '';
        node._sidebarStyleValues ||= new Map();
        if (node._sidebarStyleValues.get(property) === text) return;
        node.style[property] = text;
        node._sidebarStyleValues.set(property, text);
    }

    _toggleOptional(parent, node, present, before = null) {
        if (!present) {
            if (node.parentNode === parent) node.remove();
            return;
        }
        if (node.parentNode !== parent || (before && node.nextSibling !== before)) {
            parent.insertBefore(node, before);
        }
    }

    // Whether `parent` already holds exactly `desired`, in order (no layout read).
    _childrenInOrder(parent, desired) {
        const children = parent.children;
        if (children.length !== desired.length) return false;
        for (let index = 0; index < desired.length; index++) {
            if (children[index] !== desired[index]) return false;
        }
        return true;
    }

    _placeChildren(parent, desired) {
        const desiredSet = new Set(desired);
        for (const child of [...parent.children]) {
            if (!desiredSet.has(child)) child.remove();
        }
        for (let index = 0; index < desired.length; index++) {
            const node = desired[index];
            const current = parent.children[index] || null;
            if (current !== node) parent.insertBefore(node, current);
        }
    }

    _captureTransientState() {
        const scrollEl = this.listEl.parentElement;
        const activeElement = this.listEl.contains(document.activeElement)
            ? document.activeElement
            : null;
        const selection = document.getSelection?.();
        const selectionState = selection?.rangeCount
            && this.listEl.contains(selection.getRangeAt(0).commonAncestorContainer)
            ? {
                anchorNode: selection.anchorNode,
                anchorOffset: selection.anchorOffset,
                focusNode: selection.focusNode,
                focusOffset: selection.focusOffset,
                ranges: Array.from(
                    { length: selection.rangeCount },
                    (_, index) => selection.getRangeAt(index).cloneRange(),
                ),
            }
            : null;
        return {
            scrollEl,
            scrollTop: scrollEl?.scrollTop || 0,
            scrollLeft: scrollEl?.scrollLeft || 0,
            activeElement,
            selectionState,
        };
    }

    _restoreTransientState(state) {
        if (!state) return;
        if (state.activeElement && this.listEl.contains(state.activeElement)
            && document.activeElement !== state.activeElement) {
            state.activeElement.focus({ preventScroll: true });
        }
        const selection = document.getSelection?.();
        const saved = state.selectionState;
        if (selection && saved && this.listEl.contains(saved.anchorNode)
            && this.listEl.contains(saved.focusNode)) {
            if (typeof selection.setBaseAndExtent === 'function') {
                selection.setBaseAndExtent(
                    saved.anchorNode,
                    saved.anchorOffset,
                    saved.focusNode,
                    saved.focusOffset,
                );
            } else {
                selection.removeAllRanges();
                for (const range of saved.ranges) selection.addRange(range);
            }
        }
        if (state.scrollEl) {
            state.scrollEl.scrollTop = state.scrollTop;
            state.scrollEl.scrollLeft = state.scrollLeft;
        }
    }

    _createProjectGroup() {
        const dot = el('span', {
            className: ['sidebar__project-dot', 'sidebar__project-dot--repo'],
        });
        dot.setAttribute('aria-hidden', 'true');
        const name = el('span', { className: 'sidebar__project-name' });
        const host = el('span', { className: 'sidebar__host-pill' });
        host.hidden = true;
        const teams = el('span', { className: 'sidebar__project-teams' });
        const count = el('span', { className: 'sidebar__project-count' });
        const header = el('div', { className: 'sidebar__project-header' }, [
            dot,
            name,
            host,
            teams,
            count,
        ]);
        const group = el('div', { className: 'sidebar__project-group' }, [header]);
        group._sidebarRefs = { header, dot, name, host, teams, count };
        return group;
    }

    // 7.5 — the header is a quiet eyebrow: an 8x8 repo swatch, the name, one
    // 8x8 swatch per team present in the group (team identity left the rows),
    // and the count. Repo colour never lands on text.
    _patchProjectGroup(group, projectName, count, profile, teamNames = [], remoteHostLabel = null) {
        const refs = group._sidebarRefs;
        this._setStyle(refs.dot, 'background', profile.accent);
        this._setText(refs.name, projectName);
        this._setAttribute(refs.name, 'data-tip', projectName);
        const hasRemoteHost = Boolean(remoteHostLabel);
        if (refs.host.hidden !== !hasRemoteHost) refs.host.hidden = !hasRemoteHost;
        if (hasRemoteHost) {
            this._setText(refs.host, remoteHostLabel.toUpperCase().slice(0, 8));
            this._setAttribute(refs.host, 'data-tip', `Remote host: ${remoteHostLabel}`);
        }
        this._setText(refs.count, count);
        const teamKey = teamNames.join('\u0001');
        if (refs.teams._sidebarTeamKey !== teamKey) {
            refs.teams._sidebarTeamKey = teamKey;
            replaceChildren(refs.teams, teamNames.map((teamName) => {
                const label = `Team ${shortTeamName(teamName)}`;
                const swatch = el('span', {
                    className: 'sidebar__team-swatch',
                    dataset: { tip: label },
                    ariaLabel: label,
                    style: { background: getTeamColor(teamName).accent },
                });
                swatch.setAttribute('role', 'img');
                return swatch;
            }));
        }
    }

    _createWorkflowGroup(workflowId) {
        const name = el('span', { className: 'sidebar__workflow-name' });
        const count = el('span', { className: 'sidebar__workflow-count' });
        const toggle = el('button', {
            className: 'sidebar__workflow-toggle',
            dataset: { workflowId },
        }, [
            el('span', { className: 'sidebar__workflow-caret', text: '▸' }),
            el('span', { className: 'sidebar__workflow-icon', text: 'W' }),
            name,
            count,
        ]);
        const members = el('div', { className: 'sidebar__workflow-members' });
        const group = el('div', { className: 'sidebar__workflow-group' }, [toggle, members]);
        group._sidebarRefs = { toggle, name, count, members };
        return group;
    }

    _patchWorkflowGroup(group, workflowName, count, collapsed) {
        const refs = group._sidebarRefs;
        const className = collapsed
            ? 'sidebar__workflow-group sidebar__workflow-group--collapsed'
            : 'sidebar__workflow-group';
        if (group.className !== className) group.className = className;
        this._setText(refs.name, workflowName);
        this._setText(refs.count, count);
        this._setAttribute(refs.toggle, 'aria-expanded', String(!collapsed));
    }

    // FK-4 — a lead's crew: its rows on an indented rail in the squad accent
    // (the lead's repo colour), behind an 'N crew' toggle once it folds.
    _createCrewGroup(leadId) {
        const count = el('span', { className: 'sidebar__workflow-name' });
        const toggle = el('button', {
            className: ['sidebar__workflow-toggle', 'sidebar__crew-toggle'],
            dataset: { crewLead: leadId },
        }, [
            el('span', { className: 'sidebar__workflow-caret', text: '▸' }),
            count,
        ]);
        toggle.type = 'button';
        const progress = el('div', { className: 'sidebar__crew-progress' });
        // Members that need attention stay outside a folded crew.
        const pinned = el('div', { className: 'sidebar__crew-members sidebar__crew-pinned' });
        const members = el('div', { className: 'sidebar__crew-members' });
        const group = el('div', { className: 'sidebar__crew' }, [progress, pinned, toggle, members]);
        group._sidebarRefs = { toggle, count, progress, pinned, members };
        return group;
    }

    _patchCrewGroup(group, { foldable, collapsed, label }, profile, progressText = '') {
        const refs = group._sidebarRefs;
        const className = collapsed ? 'sidebar__crew sidebar__crew--collapsed' : 'sidebar__crew';
        if (group.className !== className) group.className = className;
        if (profile.accent && group._sidebarRepoColor !== profile.accent) {
            group.style.setProperty('--cv-repo-color', profile.accent);
            group._sidebarRepoColor = profile.accent;
        }
        if (refs.toggle.hidden !== !foldable) refs.toggle.hidden = !foldable;
        this._setText(refs.count, label);
        this._setText(refs.progress, progressText);
        this._setAttribute(refs.progress, 'data-tip', progressText.replace('\n', ' · '));
        this._setAttribute(refs.toggle, 'aria-expanded', String(!collapsed));
    }

    _getAgentRow(agent, profile, extras = {}) {
        let row = this._agentRows.get(agent.id);
        if (!row) {
            row = this._createAgentRow(agent.id);
            this._agentRows.set(agent.id, row);
        } else if (row._elapsedUnsubscribe === null) {
            this._startRowClock(row, agent.id);
        }
        const liveParent = agent.parentSessionId
            ? this.world.agents.get(agent.parentSessionId)
            : null;
        // A departed parent is an ended one: the link shows, disabled.
        const parent = hasDeparted(liveParent) ? null : liveParent;
        const signature = [
            agent.name,
            agent.status,
            bucketForAgent(agent),
            mcpJobLabel(agent),
            agent.waitReason,
            agent.pendingTool,
            agent.currentTool,
            agent.model,
            agent.effort,
            agent.provider,
            agent.isRemote ? 1 : 0,
            agent.host?.id,
            agent.host?.label,
            chiefOfStaffPresentation(agent)?.scope,
            agent.repoRoot,
            agent.projectPath,
            agent.teamName,
            agent.agentColor,
            agent.workflowName,
            agent.parentSessionId,
            agent.departedAt,
            worktreeLabel(agent),
            agent.statusSince,
            extras.parentLabel,
            extras.searchContext,
            Boolean(extras.nested),
            Boolean(parent),
            profile.accent,
        ].join('\u0001');
        if (row._sidebarSignature !== signature) {
            row._sidebarSignature = signature;
            this._patchAgentRow(row, agent, profile, extras, parent);
        }
        return row;
    }

    // 7.5, 9.3 — one 44px row: `32px bust | name / state · Model | age`, the
    // status as an 8px pip on the bust's corner. Provider and team left the
    // row; both stay in the row title. A subagent's parent link sits on the
    // second line under the age, so every age keeps the same right edge. A
    // Chief of Staff row adds a third line for its rank badge: a 216px column
    // has no room for it beside the name.
    _createAgentRow(agentId) {
        const nameText = document.createTextNode('');
        const workflow = el('span', { className: 'sidebar__workflow-icon', text: 'W' });
        const host = el('span', { className: ['sidebar__host-pill', 'sidebar__host-pill--row'] });
        const name = el('span', { className: 'sidebar__agent-name' }, [nameText]);
        const modelText = document.createTextNode('');
        const state = el('span', { className: 'sidebar__agent-state' });
        // State leads the sub-line so a narrow column clips the model, never
        // the one word that matters.
        // UI-5 — `working · silent 18m · Model`: the silent mark follows the
        // state on the shared 1 Hz tick, so it climbs even without a render.
        const silent = el('span', { className: 'sidebar__agent-silent' });
        const model = el('span', { className: 'sidebar__agent-model' }, [state, silent, modelText]);
        const match = el('span', {
            className: ['sidebar__agent-model', 'sidebar__agent-match'],
        });
        const chief = el('span', { className: ['cv-cos-badge', 'sidebar__agent-cos'] });
        const info = el('span', { className: 'sidebar__agent-info' }, [name, model]);
        const dot = el('span', { className: 'sidebar__agent-dot' });
        const bust = el('span', { className: 'sidebar__bust' }, [dot]);
        bust.setAttribute('aria-hidden', 'true');
        const age = el('span', { className: 'sidebar__agent-age' });
        const select = el('button', {
            className: 'sidebar__agent-select',
            dataset: { agentId },
        }, [bust, info, age]);
        select.type = 'button';
        select.tabIndex = -1;
        const parent = el('button', { className: 'sidebar__agent-parent' });
        parent.type = 'button';
        const row = el('div', {
            className: 'sidebar__agent',
            dataset: { agentId },
        }, [select]);
        row._sidebarRefs = {
            nameText, workflow, host, name, modelText, state, silent, age, model,
            match, chief, info, dot, bust, select, parent,
            avatar: null, bustAgent: null, bustKey: '', bustObserved: false,
        };
        const refreshTip = () => this._patchAgeTip(row, this.world.agents.get(agentId), Date.now());
        select.addEventListener('pointerenter', refreshTip);
        select.addEventListener('focus', refreshTip);
        this._startRowClock(row, agentId);
        return row;
    }

    _stopRowClock(row) {
        row._elapsedUnsubscribe?.();
        row._elapsedUnsubscribe = null;
        row._silentUnsubscribe?.();
        row._silentUnsubscribe = null;
    }

    _startRowClock(row, agentId) {
        const { age, silent } = row._sidebarRefs;
        row._elapsedUnsubscribe = subscribeElapsedText(age, now => {
            const current = this.world.agents.get(agentId);
            if (row._sidebarRefs.select.matches?.(':hover, :focus')) this._patchAgeTip(row, current, now);
            return current ? shortStatusAge(current, now) : '';
        });
        row._silentUnsubscribe = subscribeElapsedText(silent, (now) => {
            const signal = silentSignal(this.world.agents.get(agentId), now);
            if (signal) silent.dataset.tier = String(signal.tier);
            else delete silent.dataset.tier;
            return signal ? ` · ${signal.text}` : '';
        });
    }

    _patchAgeTip(row, agent, now) {
        const refs = row._sidebarRefs;
        const text = formatStatusElapsed(agent, now);
        this._setAttribute(refs.age, 'data-tip', text);
        this._setAttribute(refs.select, 'data-tip', [refs.tip, text].filter(Boolean).join(' · '));
    }

    _patchAgentRow(row, agent, profile, extras, parentAgent) {
        const model = modelPresentation(agent);
        const provider = providerPresentation(agent.provider, model.identity);
        const teamLabel = agent.teamName ? `Team ${shortTeamName(agent.teamName)}` : '';
        const status = statusClass(agent.status);
        const agentClasses = ['sidebar__agent', `sidebar__agent--${status}`];
        if (this.selection.isSelected(agent.id)) agentClasses.push('sidebar__agent--selected');
        // A nested crew row sits under its lead, so it needs no parent link.
        if (agent.parentSessionId && !extras.nested) agentClasses.push('sidebar__agent--child');
        if (extras.nested) agentClasses.push('sidebar__agent--nested');
        // FK-7 — a teammate's crew rail segment wears its harness colour.
        const harness = extras.nested ? harnessAccent(agent.agentColor) : null;
        if (harness) agentClasses.push('sidebar__agent--harness');
        if (agent.isDeparted) agentClasses.push('sidebar__agent--departed');
        const refs = row._sidebarRefs;
        const className = agentClasses.join(' ');
        if (row.className !== className) row.className = className;
        if (profile.accent && row._sidebarRepoColor !== profile.accent) {
            row.style.setProperty('--cv-repo-color', profile.accent);
            row._sidebarRepoColor = profile.accent;
        }
        if (harness && row._sidebarHarnessColor !== harness) {
            row.style.setProperty('--cv-harness-color', harness);
            row._sidebarHarnessColor = harness;
        }
        this._setNodeText(refs.nameText, agent.name || '');

        this._toggleOptional(refs.name, refs.workflow, Boolean(agent.workflowName), refs.nameText);
        const workflowLabel = agent.workflowName ? `Workflow ${agent.workflowName}` : '';
        if (workflowLabel) {
            this._setAttribute(refs.workflow, 'data-tip', workflowLabel);
            this._setAttribute(refs.workflow, 'aria-label', workflowLabel);
        }
        const hostLabel = remoteHostLabelFor(agent);
        this._toggleOptional(refs.name, refs.host, Boolean(hostLabel), refs.nameText);
        if (hostLabel) {
            this._setText(refs.host, hostLabel.toUpperCase().slice(0, 8));
            this._setAttribute(refs.host, 'data-tip', `Remote host: ${hostLabel}`);
        }

        // Sub-line: `state · Model` (`· wt <name>` for an agent in a linked
        // worktree, D1: it sits in its repo's group). The adapter's wait
        // reason, when known, is the state ("waiting for approval — Bash");
        // working rows show the active tool name when `currentTool` is set.
        const reason = waitReasonLabel(agent);
        const activeTool = !agent.isDeparted && !reason && status === 'working' && agent.currentTool
            ? shortToolName(currentToolPresentation(agent).name)
            : '';
        const stateText = agent.isDeparted ? DEPARTED_WORD.toLowerCase()
            : reason ? lowerFirst(reason)
            : activeTool || agentStatusWord(agent, 'lower');
        const statusLabel = agent.isDeparted ? stateText : agentStatusWord(agent, 'lower');
        const worktree = worktreeLabel(agent);
        const jobLabel = mcpJobLabel(agent);
        this._setNodeText(refs.modelText, [jobLabel, model.label, worktree].filter(Boolean).map(label => ` · ${label}`).join(''));
        this._setText(refs.state, stateText);
        this._setText(refs.age, shortStatusAge(agent));
        const chief = chiefOfStaffPresentation(agent);
        if (chief) row.dataset.cosScope = chief.scope;
        else if (row.dataset?.cosScope) delete row.dataset.cosScope;
        this._toggleOptional(refs.info, refs.chief, Boolean(chief));
        if (chief) {
            this._setText(refs.chief, chief.badge);
            this._setAttribute(refs.chief, 'data-tip', chief.title);
        }
        this._toggleOptional(refs.info, refs.match, Boolean(extras.searchContext));
        if (extras.searchContext) {
            this._setText(refs.match, extras.searchContext);
            this._setAttribute(refs.match, 'data-tip', extras.searchContext);
        }

        const hasParent = Boolean(agent.parentSessionId) && !extras.nested;
        this._toggleOptional(row, refs.parent, hasParent);
        if (hasParent) {
            const parentLabel = parentAgent
                ? `Select parent ${extras.parentLabel}`
                : 'Parent session ended';
            // `↰` is a Departure Mono glyph (7px advance), so the right-anchored
            // link starts on a whole pixel; `↩` fell back to a fractional font.
            this._setText(refs.parent, `↰ ${extras.parentLabel}`);
            this._setAttribute(refs.parent, 'data-tip', parentLabel);
            this._setAttribute(refs.parent, 'aria-label', parentLabel);
            if (parentAgent) refs.parent.dataset.parentId = agent.parentSessionId;
            else delete refs.parent.dataset.parentId;
            if (refs.parent.disabled !== !parentAgent) refs.parent.disabled = !parentAgent;
        }

        const dotClass = `sidebar__agent-dot sidebar__agent-dot--${status}`;
        if (refs.dot.className !== dotClass) refs.dot.className = dotClass;
        this._syncBust(row, agent);
        refs.tip = [
            agent.name || agent.id,
            chief?.title,
            hostLabel ? `Host ${hostLabel}` : '',
            [provider.badge.label, model.label].filter(Boolean).join(' '),
            stateText !== statusLabel || !formatStatusElapsed(agent) ? stateText : '',
            worktree, extras.searchContext, teamLabel, workflowLabel, jobLabel,
        ].filter(Boolean).join(' · ');
        this._patchAgeTip(row, agent, Date.now());
        this._setAttribute(
            refs.select,
            'aria-label',
            [
                `Select ${agent.name || agent.id}`,
                chief?.title,
                hostLabel ? `on ${hostLabel}` : '',
                statusLabel, stateText !== statusLabel ? stateText : '',
                jobLabel, model.label, worktree, extras.searchContext,
            ].filter(Boolean).join(', '),
        );
        this._setAttribute(
            refs.select,
            'aria-pressed',
            String(this.selection.isSelected(agent.id)),
        );
    }

    // 9.3 — the row's bust ('roster') is the Activity Panel's portrait (the
    // authored 32px window drawn 2x on a 64px canvas) shown at 32 CSS px:
    // the authored 1x at DPR 1, native at DPR 2, nearest-neighbour either
    // way. The canvas is created when the row first comes near the list's
    // view and repaints only when the villager's identity changes.
    _syncBust(row, agent) {
        const refs = row._sidebarRefs;
        refs.bustAgent = agent;
        if (!refs.avatar) {
            this._observeBust(row);
            return;
        }
        refs.avatar.agent = agent;
        const key = bustIdentityKey(agent);
        if (key === refs.bustKey) return;
        refs.bustKey = key;
        refs.avatar.draw();
    }

    _observeBust(row) {
        const refs = row._sidebarRefs;
        if (refs.bustObserved) return;
        refs.bustObserved = true;
        if (typeof IntersectionObserver !== 'function') {
            this._mountBust(row);
            return;
        }
        this._bustObserver ||= new IntersectionObserver((entries) => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                this._bustObserver.unobserve(entry.target);
                this._mountBust(entry.target);
            }
        }, { root: this.listEl?.parentElement || null, rootMargin: BUST_ROOT_MARGIN });
        this._bustObserver.observe(row);
    }

    _mountBust(row) {
        const refs = row._sidebarRefs;
        if (this._destroyed || refs.avatar || !refs.bustAgent) return;
        const avatar = new AvatarCanvas(refs.bustAgent, 'roster');
        // The stylesheet sizes it: 32 CSS px, pixelated.
        avatar.canvas.removeAttribute('style');
        refs.avatar = avatar;
        refs.bustKey = bustIdentityKey(refs.bustAgent);
        refs.bust.prepend(avatar.canvas);
    }

    _releaseBust(row) {
        const refs = row._sidebarRefs;
        this._bustObserver?.unobserve(row);
        refs.avatar?.destroy();
        refs.avatar = null;
        refs.bustAgent = null;
    }

    _prunePersistentElements(agents, visibleProjectPaths, visibleWorkflowKeys, visibleCrewLeads = new Set()) {
        const liveIds = new Set(agents.map(agent => agent.id));
        const liveProjects = new Set(agents.map(agent => projectKeyForAgent(agent)));
        const liveWorkflows = new Set(agents
            .filter(agent => agent.agentType === 'workflow-subagent' && agent.workflowId)
            .map(agent => `${projectKeyForAgent(agent)}\u0001${agent.workflowId}`));
        for (const [id, row] of this._agentRows) {
            if (liveIds.has(id)) continue;
            this._stopRowClock(row);
            this._releaseBust(row);
            row.remove();
            this._agentRows.delete(id);
        }
        for (const [path, group] of this._projectGroups) {
            if (liveProjects.has(path) || visibleProjectPaths.has(path)) continue;
            group.remove();
            this._projectGroups.delete(path);
        }
        for (const [key, group] of this._workflowGroups) {
            if (liveWorkflows.has(key) || visibleWorkflowKeys.has(key)) continue;
            group.remove();
            this._workflowGroups.delete(key);
        }
        for (const [leadId, group] of this._crewGroups) {
            if (visibleCrewLeads.has(leadId)) continue;
            group.remove();
            this._crewGroups.delete(leadId);
        }
        for (const leadId of this._expandedCrews) {
            if (!liveIds.has(leadId)) this._expandedCrews.delete(leadId);
        }
    }

    _applyWorkflowToggleState() {
        this.listEl?.querySelectorAll('.sidebar__workflow-toggle[data-workflow-id]')
            .forEach(toggle => {
                const collapsed = !this._filter && this._collapsedWorkflows.has(toggle.dataset.workflowId);
                this._setAttribute(toggle, 'aria-expanded', String(!collapsed));
            });
    }

    _syncSelection(previousId, nextId) {
        const ids = new Set([previousId, nextId].filter(Boolean));
        if (ids.size === 0 && nextId === null) {
            this.listEl?.querySelectorAll('.sidebar__agent--selected')
                .forEach(row => row.classList.remove('sidebar__agent--selected'));
            return;
        }
        for (const id of ids) {
            const selector = `.sidebar__agent[data-agent-id="${CSS.escape(id)}"]`;
            const row = this.listEl?.querySelector(selector);
            const selected = id === nextId;
            if (row?.classList.contains('sidebar__agent--selected') !== selected) {
                row?.classList.toggle('sidebar__agent--selected', selected);
            }
            const select = row?.querySelector('.sidebar__agent-select');
            if (select) this._setAttribute(select, 'aria-pressed', String(selected));
        }
        if (nextId) this._syncRovingTabindex(nextId);
    }

    renderHarbor() {
        if (this._destroyed) return;
        if (!this.harborListEl || !this.harborCountEl) return;
        if (this._isRenderHidden()) {
            this._renderWhileHidden = true;
            return;
        }

        const now = Date.now();
        const ledger = harborLedger(this.harborRepos || [], { now });
        this.harborCountEl.textContent = this.harborRepos ? ledger.total : '–';

        if (ledger.groups.length === 0) {
            this._clearHarborRows();
            replaceChildren(this.harborListEl, [
                el('div', { className: 'sidebar__harbor-empty', text: this.harborRepos ? 'No pending commits' : 'Checking for commits…' }),
            ]);
            return;
        }

        // U-P4 — one row per repo (swatch | name / lane or failure | count);
        // a repo with several branches lists them as indented lane rows.
        // Every row is a button: it focuses the camera on that fleet and
        // opens its fleet card (U-P3). A standing push failure takes the
        // sub-line until the lane's next successful push (U-P5).
        const disclosure = 'best-effort scan - newest 120 commits per branch - repo-watch window 7 days';
        const nodes = [];
        for (const group of ledger.groups) {
            const single = group.lanes.length === 1 && group.hiddenLanes === 0 ? group.lanes[0] : null;
            const laneCount = group.lanes.length + group.hiddenLanes;
            nodes.push(this._harborRow({
                name: middleTruncate(group.name, 26),
                summary: single ? ledgerLaneLabel(single) : `${laneCount} branches`,
                entry: group,
                accent: group.profile?.accent,
                project: group.project,
                branch: single ? single.branch : null,
                tip: `${group.project}${single ? ` (${single.branch || 'detached'})` : ''} - ${group.count} pending ${group.count === 1 ? 'commit' : 'commits'}${group.failure?.reason ? ` - ${group.failure.reason}` : ''} - ${disclosure}`,
            }));
            if (single) continue;
            for (const lane of group.lanes) {
                nodes.push(this._harborRow({
                    lane: true,
                    name: ledgerLaneLabel(lane, { branchChars: 24 }),
                    entry: lane,
                    accent: group.profile?.accent,
                    project: lane.project,
                    branch: lane.branch,
                    kind: lane.kind,
                    tip: `${group.name} · ${lane.branch || 'detached'}${lane.worktreeName ? ` (worktree ${lane.worktreeName})` : ''} - ${lane.count} pending${lane.failure?.reason ? ` - ${lane.failure.reason}` : ''}`,
                }));
            }
            if (group.hiddenLanes > 0) {
                nodes.push(el('div', { className: 'sidebar__harbor-more', text: `+${group.hiddenLanes} more branches` }));
            }
        }
        const live = new Set(nodes);
        for (const [key, row] of this._harborRows) {
            if (live.has(row)) continue;
            row.unsubscribe?.();
            this._harborRows.delete(key);
        }
        const focused = document.activeElement;
        this._placeChildren(this.harborListEl, nodes);
        if (focused && focused !== document.activeElement && this.harborListEl.contains(focused)) {
            focused.focus({ preventScroll: true });
        }
    }

    _clearHarborRows() {
        for (const row of this._harborRows?.values() || []) row.unsubscribe?.();
        this._harborRows?.clear();
    }

    _harborRow({ lane = false, name, summary = '', entry, accent, project, branch, kind = '', tip }) {
        const key = JSON.stringify([project, lane ? branch : null]);
        let row = this._harborRows.get(key);
        if (!row) {
            const dot = el('span');
            const label = el('span', { className: 'sidebar__agent-name' });
            const sub = el('span');
            const count = el('span', { className: ['sidebar__agent-age', 'sidebar__harbor-count'] });
            const button = el('button', { className: 'sidebar__agent-select' }, [
                dot, el('span', { className: 'sidebar__agent-info' }, [label, sub]), count,
            ]);
            button.type = 'button';
            row = el('div', {}, [button]);
            row.refs = { dot, label, sub, count, button };
            button.addEventListener('click', () => {
                eventBus.emit(HARBOR_FOCUS_FLEET_EVENT, { project, branch: row.branch });
                this._closeMobileDrawer();
            });
            this._harborRows.set(key, row);
        }
        const { dot, label, sub, count, button } = row.refs;
        row.branch = branch;
        row.dataset.tip = tip;
        row.className = 'sidebar__agent sidebar__harbor-row' + (lane ? ' sidebar__harbor-row--lane' : '')
            + (entry.failure ? ' sidebar__harbor-row--failed' : '');
        dot.className = 'sidebar__agent-dot sidebar__harbor-dot' + (kind ? ` sidebar__harbor-dot--${kind}` : '');
        sub.className = 'sidebar__agent-model' + (entry.failure ? ' sidebar__harbor-failure' : '');
        if (accent) row.style.setProperty('--cv-repo-color', accent);
        else row.style.removeProperty('--cv-repo-color');
        this._setText(label, name);
        this._setText(count, entry.count);
        row.describe = now => {
            const age = entry.oldestCommitTime > 0 ? `oldest ${formatRelative(entry.oldestCommitTime, now)}` : '';
            const detail = entry.failure ? ledgerFailureText(entry.failure, now) : [summary, age].filter(Boolean).join(' · ');
            this._setAttribute(button, 'aria-label', `${name}, ${entry.count} pending${entry.failure ? `, ${detail}` : ''}. Show fleet`);
            return detail;
        };
        row.unsubscribe ??= subscribeElapsedText(sub, now => row.describe(now));
        this._setText(sub, row.describe(Date.now()));
        sub.hidden = !sub.textContent;
        return row;
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        for (const row of [...(this._shelfRows?.values() || []), ...(this._yourMoveShelf?.rows.values() || [])]) row.unsubscribe?.();
        this._shelfRows?.clear();
        this._yourMoveShelf?.el.replaceChildren();
        if (this._yourMoveShelf) this._yourMoveShelf.el.hidden = true;
        this._yourMoveShelf = null;
        this._unpublishReservedRect?.();
        this.shelfEl?.replaceChildren();
        if (this.shelfEl) this.shelfEl.hidden = true;
        this._cancelReactiveFrame();
        this._pendingAgentChanges.clear();
        this._reactiveRenderPending = false;
        eventBus.off(EVENTS.AGENT_ADDED, this._onAgentUpdate);
        eventBus.off(EVENTS.AGENT_UPDATED, this._onAgentUpdate);
        eventBus.off(EVENTS.AGENT_REMOVED, this._onAgentRemoved);
        eventBus.off(EVENTS.HARBOR_UPDATED, this._onHarborUpdate);
        eventBus.off(EVENTS.DASHBOARD_FILTER_REQUESTED, this._onSharedFilterRequest);
        eventBus.off(EVENTS.MODE_CHANGED, this._onModeChanged);
        eventBus.off(EVENTS.VILLAGE_STATE, this._onVillageState);
        if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', this._onVisibilityChange);
        }
        this.selection?.destroy?.();
        if (this._onToggleClick) this.toggleEl?.removeEventListener('click', this._onToggleClick);
        if (this._onIncidentClick) this.incidentEl?.removeEventListener('click', this._onIncidentClick);
        if (this.incidentEl) {
            this.incidentEl.hidden = true;
            delete this.incidentEl.dataset?.lead;
            delete this.incidentEl.dataset?.tip;
            this.incidentEl.removeAttribute?.('aria-label');
            this._setText(this.incidentEl.querySelector?.('.sidebar__incident-count'), '0');
        }
        this._incidentBucketById?.clear?.();
        this._incidentCounts = { needsYou: 0, errors: 0, quota: 0 };
        this._railIncidentSignature = '';
        if (this._onDrawerScrimClick) this.sidebarEl?.removeEventListener('click', this._onDrawerScrimClick);
        if (this._onListClick) this.listEl?.removeEventListener('click', this._onListClick);
        if (this._onListKeydown) this.listEl?.removeEventListener('keydown', this._onListKeydown);
        if (this._onFilterInput) this.filterEl?.removeEventListener('input', this._onFilterInput);
        if (this._onFilterKeydown) this.filterEl?.removeEventListener('keydown', this._onFilterKeydown);
        if (this._workflowPruneTimer) clearTimeout(this._workflowPruneTimer);
        if (this._detailIndexTimer) clearTimeout(this._detailIndexTimer);
        this._workflowPruneTimer = null;
        this._workflowPruneAt = 0;
        this._detailIndexTimer = null;
        this._filterWrapEl?.remove?.();
        this._filterWrapEl = null;
        this.filterEl = null;
        this.listEl?.replaceChildren();
        this._clearHarborRows();
        this.harborListEl?.replaceChildren();
        if (this.countEl) this.countEl.textContent = '0';
        if (this.harborCountEl) this.harborCountEl.textContent = '0';
        this.harborRepos = [];
        for (const row of this._agentRows?.values?.() || []) {
            this._stopRowClock(row);
            this._releaseBust(row);
        }
        this._bustObserver?.disconnect();
        this._bustObserver = null;
        this._agentRows?.clear?.();
        this._harborSignature = '';
        this._renderSignature = '';
        this._filter = '';
        this._sharedFilterSignature = '';
        this._highlightedAgentId = null;
        this._projectGroups?.clear?.();
        this._workflowGroups?.clear?.();
        this._crewGroups?.clear?.();
        this._emptyLegendEl = null;
        this._emptyNoMatchEl = null;
        this._renderWhileHidden = false;
        this.searchIndex.clear();
        this._seenWorkflows.clear();
        this._collapsedWorkflows.clear();
        this._expandedCrews?.clear?.();
        this._workflowLastSeenAt.clear();
    }
}
