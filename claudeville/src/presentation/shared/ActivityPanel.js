import { overlayOpen } from './ShortcutGuard.js';
import { resolveObservation } from '../../domain/services/ObservationCertainty.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { EVENTS } from '../../domain/events/eventNames.js';
import { normalizeCostSource, sessionCost, TokenUsage } from '../../domain/value-objects/TokenUsage.js';
import { isDetailStale, sessionDetailsService } from './SessionDetailsService.js';
import { isMobileProfile } from './ProfileMode.js';
import { SESSION_DETAIL_PANEL_REFRESH_INTERVAL } from '../../config/constants.js';
import { el, replaceChildren } from './DomSafe.js';
import { DisposerRegistry } from './DisposerRegistry.js';
import { publishReservedRect } from './ReservedRects.js';
import {
    formatCdCommand,
    formatCompactionLabel,
    formatCost,
    costSourceTitle,
    formatElapsed,
    formatRelative,
    formatTokens,
    safePromptDetail,
    shortenHomePath,
    subscribeElapsedText,
} from './Formatters.js';
import { emitAgentDeselected } from './AgentSelection.js';
import { bucketForAgent, isActionableStatus, waitAnchor } from '../../domain/services/SignalLedger.js';
import { TurnState } from '../../domain/services/StatusResolver.js';
import { ATTENTION_PARTS } from './TopBar.js';
import { Toast } from './Toast.js';
import {
    agentStatusWord,
    chiefOfStaffPresentation,
    DEPARTED_WORD,
    inspectableText,
    replaceDetailRows,
    detailFreshnessLabel,
    signalProvenance,
    mcpJobLabel,
    modelPresentation,
    statusPresentation,
    waitReasonLabel,
} from './AgentPresentation.js';
import { normalizeRepoBranch } from './GitEventIdentity.js';
import { middleTruncate } from './HarborLedger.js';
import { repoDisplayName, repoProfile } from './RepoColor.js';
import { contextWindowLimitForModel } from './ModelVisualIdentity.js';
import { AvatarCanvas } from './AvatarCanvas.js';
import { departed, chromeIcon, titleize, emptyState } from './ActivityPanelShared.js';
import { ensureJourneySection, updateJourney } from './ActivityJourneySection.js';
import {
    initializePins,
    bindPinActions,
    publishPinnedAgents,
    replacePinnedAgent,
    ensurePinCompare,
    togglePinnedAgent,
    updatePinToggle,
    schedulePinCompareRefresh,
    cancelPinCompareRefresh,
    refreshPinCompare,
    fetchPinnedDetails,
    renderPinCompare,
    tokenUsageForPin,
    pinCell,
} from './ActivityPinsController.js';
import {
    initializeBuildingHost,
    bindBuildingEvents,
    bindHarborEvents,
    selectBuilding,
    ensureBuildingContentEl,
    renderBuildingView,
    startBuildingPolling,
    stopBuildingPolling,
    teardownBuildingView,
    renderBuildingSignal,
    selectedBuildingType,
    scheduleBuildingRefresh,
    cancelBuildingRefresh,
    buildingPanelInput,
    ensureHarborLogSection,
    updateHarborLog,
} from './ActivityBuildingHost.js';
import {
    initializeLife,
    bindLifeEvents,
    mountLifeChronicle,
    ensureNarrationSection,
    resetNarration,
    ingestNarration,
    renderNarration,
    fetchAndRenderChronicle,
    setChronicleState,
    accumulateDirectorFeed,
    renderDirectorFeed,
    renderRelationships,
    biographyIdentityKey,
} from './ActivityLifeChronicleSection.js';
import {
    initializeExecution,
    mountExecutionSections,
    updateCurrentTool,
    executionTreeNode,
    updateExecutionViews,
    updateExecutionTree,
    clearCausalWaterfallSubscriptions,
    updateCausalWaterfall,
    updatePromptPlan,
    updateWorkingSet,
    renderToolHistory,
    renderMessages,
    syncMessagesSectionVisibility,
    ensureMessageEdgesSection,
    updateMessageEdges,
    messageEdgeRow,
} from './ActivityExecutionTree.js';

export {
    PANEL_DIRECTOR_FEED_VISIBLE,
    PANEL_NARRATION_VISIBLE,
    relationshipLoreLine,
} from './ActivityLifeChronicleSection.js';
export { PANEL_TOOL_VISIBLE, PANEL_MESSAGE_VISIBLE } from './ActivityExecutionTree.js';

const AGENT_REFRESH_INTERVAL = 200;

export const ACTIVITY_TAB_STORAGE_KEY = 'claudeville.activityPanel.tab';
export const ACTIVITY_PANEL_TABS = Object.freeze(['live', 'work', 'life']);
const ACTIVITY_TAB_LABELS = Object.freeze({
    live: 'LIVE',
    work: 'WORK',
    life: 'LIFE',
});

const COPY_ICON_PATH = 'M0 0h5v1H0zM0 1h1v4H0zM4 1h1v1H4zM1 4h1v1H1zM2 2h6v1H2zM2 3h1v5H2zM7 3h1v5H7zM3 7h4v1H3z';

function closedTurnStamp(agent) {
    if (agent?.turnState !== TurnState.AWAITING_INPUT) return null;
    return JSON.stringify([agent.id, agent.turnStartedAt, agent.awaitingSince,
        agent.turnEndedAt, agent.turnCount, agent.lastSessionActivity]);
}

export const SECTION_ORDER = Object.freeze([
    'final-message',
    'current-tool',
    'tool-history',
    'messages',
    'cost-tokens',
    'prompt-plan',
    'execution-tree',
    'causal-waterfall',
    'working-set',
    'journey',
    'village',
    'scene-log',
    'chronicle',
    'harbor-log',
    'narration',
    'village-bonds',
]);

// W4.4 (R10, §4.8) — exact 16-section mapping across the 3-tab Keep Folio:
// LIVE (5), WORK (5), LIFE (6). `village` dissolves into the LIFE tab body.
export const TAB_OF_SECTION = Object.freeze({
    'final-message': 'live',
    'current-tool': 'live',
    'tool-history': 'live',
    'messages': 'live',
    'cost-tokens': 'live',
    'prompt-plan': 'work',
    'execution-tree': 'work',
    'causal-waterfall': 'work',
    'working-set': 'work',
    'journey': 'life',
    'village': 'life',
    'scene-log': 'life',
    'chronicle': 'life',
    'harbor-log': 'work',
    'narration': 'life',
    'village-bonds': 'life',
});

// 9.2 — the call card leads the panel for an agent in the needs-you bucket,
// the one state that carries an ask the operator answers. Its word is the lit
// slot's and the plates' (`ATTENTION_PARTS`, V8); the reason word names the
// adapter's `waitReason` (AgentPresentation's WAIT_REASON_LABELS keys), while
// the header status keeps the full `waitReasonLabel`.
const CALL_PART = ATTENTION_PARTS.find(part => part.key === 'needsYou');
const CALL_REASON_WORDS = Object.freeze({
    question: 'QUESTION',
    approval: 'APPROVAL',
    plan_review: 'PLAN REVIEW',
});

// Backtick spans in the request read as the command they are: ink-1 against
// the ink-2 prose, backticks dropped. Unpaired backticks stay literal.
function callAskNodes(text) {
    return String(text).split(/`([^`]+)`/)
        .map((part, index) => (index % 2 ? el('code', { className: 'activity-panel__call-code', text: part }) : part))
        .filter(part => part !== '');
}

export function shouldFocusActivityPanel(selectionOrigin) {
    return selectionOrigin === 'keyboard';
}

export function shouldHandleActivityPanelEscape({ panelOpen = false, modalOpen = false, popoverOpen = false } = {}) {
    return panelOpen && !modalOpen && !popoverOpen;
}

export function resolveClose({ origin = 'panel' } = {}) {
    const eventDriven = origin === 'event' || origin === 'mode';
    return {
        emit: !eventDriven,
        stopPolling: true,
        moveFocus: origin === 'panel',
    };
}

export class ActivityPanel {
    constructor({ world = null, renderer = null, harborTraffic = null, spendLedger = null, villageState = null, biographyService = null, affinityService = null, toast = null, onFocusExternal = null } = {}) {
        const getterFor = (value) => (typeof value === 'function' ? value : () => value);
        this._onFocusExternal = typeof onFocusExternal === 'function' ? onFocusExternal : null;
        this.panelEl = document.getElementById('activityPanel');
        // V8 — the activity panel's box is reserved screen for moments,
        // plates and director framing.
        this._unpublishReservedRect = publishReservedRect('activity-panel', this.panelEl, {
            frame: document.getElementById('characterMode'),
        });
        this.closeBtn = document.getElementById('panelClose');
        this._dependencies = {
            world: getterFor(world),
            renderer: getterFor(renderer),
            harborTraffic: getterFor(harborTraffic),
            spendLedger: getterFor(spendLedger),
            villageState: getterFor(villageState),
            biographyService: getterFor(biographyService),
            affinityService: getterFor(affinityService),
        };
        this.currentAgent = null;
        this._mode = null;
        this._heroAvatar = null;
        this._heroPortraitEl = null;

        this.toast = toast || new Toast();
        this._ownsToast = !toast;
        this._agentRefreshTimer = null;
        this._agentRefreshAt = -Infinity;
        this._agentInfoPending = false;
        this._pollTimer = null;

        this.dom = {
            panelAgentName: document.getElementById('panelAgentName'),
            panelAgentStatus: document.getElementById('panelAgentStatus'),
            panelProvenance: document.getElementById('panelProvenance'),
            panelLevelRow: document.getElementById('panelLevelRow'),
            panelLevel: document.getElementById('panelLevel'),
            panelTeamRow: document.getElementById('panelTeamRow'),
            panelTeam: document.getElementById('panelTeam'),
            panelMoodRow: document.getElementById('panelMoodRow'),
            panelMood: document.getElementById('panelMood'),
            panelLastActiveRow: document.getElementById('panelLastActiveRow'),
            panelLastActive: document.getElementById('panelLastActive'),
            panelModeRow: document.getElementById('panelModeRow'),
            panelMode: document.getElementById('panelMode'),
            panelCurrentTool: document.getElementById('panelCurrentTool'),
            panelToolHistory: document.getElementById('panelToolHistory'),
            panelMessages: document.getElementById('panelMessages'),
            panelContextNumeral: document.getElementById('panelContextNumeral'),
            panelContextSize: document.getElementById('panelContextSize'),
            panelContextBar: document.getElementById('panelContextBar'),
            panelTokenGrid: document.getElementById('panelTokenGrid'),
            panelNoUsage: document.getElementById('panelNoUsage'),
            panelCostRow: document.getElementById('panelCostRow'),
            panelCostLabel: document.getElementById('panelCostLabel'),
            panelInputTokens: document.getElementById('panelInputTokens'),
            panelOutputTokens: document.getElementById('panelOutputTokens'),
            panelCacheRead: document.getElementById('panelCacheRead'),
            panelCacheCreate: document.getElementById('panelCacheCreate'),
            panelCacheHit: document.getElementById('panelCacheHit'),
            panelTurnCount: document.getElementById('panelTurnCount'),
            panelEstCost: document.getElementById('panelEstCost'),
        };
        this.panelEl?.setAttribute('role', 'region');
        this.panelEl?.setAttribute('aria-labelledby', 'panelAgentName');
        this.dom.panelAgentName?.setAttribute('role', 'heading');
        this.dom.panelAgentName?.setAttribute('aria-level', '2');
        if (this.dom.panelAgentName) this.dom.panelAgentName.tabIndex = -1;
        // 7.4 — the status line reads `■ Waiting for you · 13s`: the short
        // time-in-state rides after the status label on the same line.
        this._statusElapsedEl = el('span', {
            className: 'activity-panel__status-age',
        });
        this.dom.panelAgentStatus?.parentNode?.insertBefore(
            this._statusElapsedEl,
            this.dom.panelAgentStatus.nextSibling,
        );
        // 9.2 — the call card sits directly under the header. Observed facts
        // only (M25): the attention word and wait reason, the wait age on the
        // anchor the sidebar and the plates read, the redacted request, and
        // where the signal came from. Nothing on it can answer the ask.
        this._callKindEl = el('span', { className: 'activity-panel__call-kind' });
        this._callKindEl.id = 'panelCallKind';
        this._callAgeEl = el('span', { className: 'activity-panel__call-age' });
        this._callAskEl = el('p', { className: 'activity-panel__call-ask' });
        this._callFullEl = el('div', { className: 'activity-panel__call-full' });
        this._callProvenanceEl = el('div', { className: 'activity-panel__call-provenance' });
        this._callCardEl = el('section', {
            className: ['activity-panel__call', 'cv-frame', 'cv-frame--attn'],
        }, [
            el('div', { className: 'activity-panel__call-eyebrow' }, [this._callKindEl, this._callAgeEl]),
            this._callAskEl,
            this._callFullEl,
            this._callProvenanceEl,
        ]);
        this._callCardEl.setAttribute('aria-labelledby', 'panelCallKind');
        this._callCardEl.hidden = true;
        this._callAnchor = 0;
        this._callSignature = '';
        this.panelEl?.querySelector('.activity-panel__header')?.after(this._callCardEl);
        this._callAgeUnsubscribe = null;
        this._elapsedUnsubscribe = null;
        this._toolEls = {
            icon: this.dom.panelCurrentTool?.querySelector('.activity-panel__tool-icon') || null,
            name: this.dom.panelCurrentTool?.querySelector('.activity-panel__tool-name') || null,
            input: this.dom.panelCurrentTool?.querySelector('.activity-panel__tool-input') || null,
        };
        this._journeySectionEl = null;
        this._journeyBodyEl = null;
        this._journeyWhyEl = null;
        this._journeyDetailsEl = null;
        this._journeyDetailsBodyEl = null;
        this._harborLogSectionEl = null;
        this._harborLogBodyEl = null;
        initializeLife(this);
        this._detailFetchSeq = 0;
        initializeExecution(this);

        this._tabsEl = null;
        this._tabListEl = null;
        this._tabButtons = {};
        this._tabPanels = {};
        this._tabEmptyEls = {};
        this._bodyEl = null;
        this._ledgerDetailsEl = null;
        this._contextTicksEl = null;
        this._activeTab = this._loadActiveTab();

        this._openHobotnicaBtn = null;
        initializePins(this);

        this._agentSections = [];
        this._viewMode = document.getElementById('dashboardMode')?.style.display === '' ? 'dashboard' : 'character';
        this._workingDirectoryRowEl = null;
        this._workingDirectoryValueEl = null;
        this._workingDirectoryCopyBtn = null;
        this._hostRowEl = null;
        this._hostValueEl = null;
        this._resumeLabelEl = null;
        this._finalMessage = null;
        this._finalMessageStamp = null;
        this._detailTurns = new WeakMap();
        this._heldDepartedId = null;
        this._heldDepartedAt = null;
        this._resumeCommand = null;
        this._originalShellSections = [...(this.panelEl?.querySelectorAll?.('[data-section]') || [])]
            .filter(node => node?.parentNode)
            .map(node => ({ node, parent: node.parentNode }));
        ensurePinCompare(this);
        this._ensureOpenExternalAction();
        this._ensureWorkingDirectoryAction();
        this._ensureHostRow();
        this._ensureResumeAction();
        this._ensureTabFolio();
        this._ensureCostLedgerDisclosure();
        this._mountExistingSections();
        this._ensureFinalMessageSection();
        mountExecutionSections(this);
        ensureJourneySection(this);
        ensureNarrationSection(this);
        ensureHarborLogSection(this);
        mountLifeChronicle(this);
        ensureMessageEdgesSection(this);
        this._applyActiveTab();
        // Sections that belong to agent mode and must be hidden when a building is selected.
        for (const node of this.panelEl?.querySelectorAll('.activity-panel__meta, .activity-panel__section') || []) {
            this._registerAgentSection(node);
        }
        initializeBuildingHost(this);

        this._renderSignatures = this._emptyRenderSignatures();
        this._destroyed = false;
        this._selectionIntent = null;
        this._selectionTrigger = null;
        this._focusRequestVersion = 0;
        this._panelKeydownBound = false;
        // 9.6 — visual teardown deferred until the stepped exit has played.
        this._exitTasks = [];
        this._exitSeq = 0;

        // Place observation freshness inside `.activity-panel__body` below the
        // pinned tab bar so toggling "Cached · updated Ns ago" never shifts the
        // folio tabs vertically.
        this._detailFreshnessEl = el('div', { className: 'activity-panel__freshness' });
        this._detailFreshnessEl.hidden = true;
        if (this._bodyEl) {
            this._bodyEl.insertBefore(this._detailFreshnessEl, this._bodyEl.firstChild);
        } else {
            this.panelEl?.querySelector?.('.activity-panel__header')?.appendChild(this._detailFreshnessEl);
        }
        this._listeners = new DisposerRegistry('ActivityPanel');
        this._bind();
        this._refreshPinCompare();
        publishPinnedAgents(this);
    }

    _bind() {
        this._onCloseClick = () => this.hide();
        this._onOpenHobotnicaClick = () => {
            if (this._mode === 'agent' && !this.currentAgent?.isRemote && this.currentAgent?.hobotnica?.threadId) {
                this._onFocusExternal?.(this.currentAgent);
            }
        };
        this._onWorkingDirectoryCopyClick = () => this._copyWorkingDirectory();
        this._onResumeCopyClick = () => this._copyText(this._resumeCommand, 'resume command');
        this._onFinalMessageCopyClick = () => this._copyText(this._finalMessage?.text, 'final message');

        this._onInteractionClick = (event) => {
            this._recordSelectionIntent(event.detail === 0 ? 'keyboard' : 'pointer', event.target);
        };
        this._onInteractionKeydown = (event) => {
            this._recordSelectionIntent('keyboard', event.target);
        };
        this._onPanelKeydown = (event) => {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            const modalOpen = document.getElementById('modalOverlay')?.getAttribute('aria-hidden') === 'false';
            if (!shouldHandleActivityPanelEscape({
                panelOpen: this._mode !== null,
                modalOpen,
                popoverOpen: overlayOpen(document),
            })) return;
            event.preventDefault();
            event.stopPropagation();
            this.hide();
        };
        this._onAgentSelected = (agent) => {
            if (!agent) return;
            if (this._viewMode === 'dashboard') {
                if (this.currentAgent?.id !== agent.id) this._heldDepartedId = null;
                this.currentAgent = agent;
                return;
            }
            this.show(agent);
        };
        this._onAgentDeselected = () => {
            if (this._viewMode === 'dashboard') {
                this.currentAgent = null;
                return;
            }
            if (this._mode === 'agent' && this.currentAgent) this._close({ origin: 'event' });
        };
        this._onAgentUpdated = (agent) => {
            scheduleBuildingRefresh(this);
            if (agent?.id && agent.id === this.currentAgent?.id) {
                this.currentAgent = agent;
                if (departed(agent)) {
                    this._holdDepartedRecord(agent);
                    return;
                }
                if (this._heldDepartedId === agent.id) {
                    this._heldDepartedId = null;
                    this._heldDepartedAt = null;
                    if (this._mode === 'agent') {
                        this._detailFreshnessEl.hidden = true;
                        this._startPolling();
                    }
                }
            }
            if (agent?.id && this._pinned.has(agent.id)) {
                this._schedulePinCompareRefresh({ fetch: true });
            }
            if (this._mode === 'agent' && agent?.id && agent.id === this.currentAgent?.id) {
                // Keep every dialogue entry and retire a stale answer even during a burst.
                this._ingestNarration(agent);
                if (this._finalMessage) this._renderClosedTurn(agent);
            }
            this._requestAgentRefresh(agent);
        };
        this._onAgentRemoved = (agent) => {
            scheduleBuildingRefresh(this);
            // UI-13 — the open record outlives its session: the panel says the
            // villager left, stops polling and waits for the operator to close
            // it, instead of vanishing mid-read.
            const holdOpen = agent?.id && agent.id === this.currentAgent?.id;
            if (agent?.id && agent.id === this._narrationAgentId && !holdOpen) this._resetNarration();
            sessionDetailsService.deleteForAgent(agent);
            if (holdOpen) this._holdDepartedRecord(agent);
            else this._requestAgentRefresh(agent);
            this._refreshPinCompare();
        };
        this._onAgentSuperseded = ({ fromId, toId, agent } = {}) => {
            if (!fromId || !toId) return;
            replacePinnedAgent(this, fromId, toId);

            if (agent && this.currentAgent?.id === fromId) {
                if (this._mode === 'agent') {
                    this._heldDepartedId = null;
                    this.show(agent);
                } else {
                    this.currentAgent = agent;
                }
            }
        };

        this._onAgentRoster = (agent) => {
            if (agent?.id && agent.id === this._heldDepartedId && agent.id === this.currentAgent?.id) {
                this._onAgentUpdated(agent);
            } else {
                scheduleBuildingRefresh(this);
                this._requestAgentRefresh(agent);
            }
        };
        this._onVillageDirector = (payload) => {
            // #47 — fold the snapshot's narrative scenes into the bounded feed
            // regardless of mode, so the chronicle ribbon carries history once
            // an agent is opened.
            accumulateDirectorFeed(this, payload);
            if (this._mode === 'agent') {
                this._renderDirectorFeed();
            }
            scheduleBuildingRefresh(this);
        };
        this._onMoodChanged = ({ agent } = {}) => {
            if (agent?.id && this._pinned.has(agent.id)) this._refreshPinCompare();
            if (this._mode === 'agent' && !this._heldDepartedId && this.currentAgent && agent?.id === this.currentAgent.id) {
                this.currentAgent = agent;
                this._updateInfo(agent);
            }
        };

        this._onModeChanged = (mode) => {
            this._viewMode = mode;
            if (mode === 'dashboard') {
                if (this._mode !== null) this._close({ origin: 'mode' });
                return;
            }
            if (mode === 'character' && this._mode === null && this.currentAgent) {
                this.show(this.currentAgent);
            }
        };
        // Pause polling while the tab is hidden; refresh once on return.
        this._onVisibilityChange = () => this._syncPollingForVisibility();

        this._listeners.listen(this.closeBtn, 'click', this._onCloseClick);
        bindPinActions(this);
        this._listeners.listen(this._openHobotnicaBtn, 'click', this._onOpenHobotnicaClick);
        this._listeners.listen(this._workingDirectoryCopyBtn, 'click', this._onWorkingDirectoryCopyClick);
        this._listeners.listen(this._resumeCopyBtn, 'click', this._onResumeCopyClick);
        this._listeners.listen(this._finalMessageCopyBtn, 'click', this._onFinalMessageCopyClick);
        this._listeners.listen(document, 'click', this._onInteractionClick, true);
        this._listeners.listen(document, 'keydown', this._onInteractionKeydown, true);
        this._listeners.add(eventBus.on(EVENTS.AGENT_SELECTED, this._onAgentSelected));
        bindHarborEvents(this);
        eventBus.on(EVENTS.AGENT_DESELECTED, this._onAgentDeselected);
        this._listeners.add(() => {
            eventBus.off(EVENTS.AGENT_DESELECTED, this._onAgentDeselected);
        });
        this._listeners.add(eventBus.on(EVENTS.AGENT_UPDATED, this._onAgentUpdated));
        this._listeners.add(eventBus.on(EVENTS.AGENT_REMOVED, this._onAgentRemoved));
        this._listeners.add(eventBus.on(EVENTS.AGENT_SUPERSEDED, this._onAgentSuperseded));
        bindBuildingEvents(this, this._onVillageDirector);
        this._listeners.add(eventBus.on(EVENTS.AGENT_ADDED, this._onAgentRoster));
        this._listeners.add(eventBus.on(EVENTS.MOOD_CHANGED, this._onMoodChanged));
        bindLifeEvents(this);
        this._listeners.add(eventBus.on(EVENTS.MODE_CHANGED, this._onModeChanged));
        this._listeners.listen(document, 'visibilitychange', this._onVisibilityChange);
        this._listeners.add(() => this._tabListEl?.removeEventListener('keydown', this._onTabListKeydown));
    }

    // Paint the first change immediately, then sample the latest world once per
    // interval. A child-only burst should never repaint the lead's other sections.
    _requestAgentRefresh(agent) {
        if (this._mode !== 'agent' || !this.currentAgent || !agent?.id || this._heldDepartedId) return;
        const selected = agent.id === this.currentAgent.id;
        const id = String(this.currentAgent.id);
        if (!selected && String(agent.parentSessionId || '') !== id
            && String(agent.rootSessionId || '') !== id && !this._executionMemberIds.has(agent.id)) return;
        this._agentInfoPending ||= selected;
        const urgent = isActionableStatus(agent.status) || agent.waitReason || agent.openQuestion || agent.apiError;
        const remaining = this._agentRefreshAt + AGENT_REFRESH_INTERVAL - performance.now();
        if (urgent || remaining <= 0) {
            this._flushAgentRefresh();
        } else if (this._agentRefreshTimer === null) {
            this._agentRefreshTimer = setTimeout(() => this._flushAgentRefresh(), remaining);
        }
    }

    _flushAgentRefresh() {
        clearTimeout(this._agentRefreshTimer);
        this._agentRefreshTimer = null;
        const updateInfo = this._agentInfoPending;
        this._agentInfoPending = false;
        const agent = this.currentAgent;
        if (this._destroyed || this._mode !== 'agent' || !agent || this._heldDepartedId) return;
        if (updateInfo) {
            this._renderNarration(agent);
            this._updateInfo(agent);
            this._updateCurrentTool(agent);
            this._updatePromptPlan(agent);
            this._updateWorkingSet(agent);
            this._updateHarborLog(agent);
            this._updateMessageEdges(agent);
            const identityKey = this._biographyIdentityKey(agent);
            if (identityKey !== this._currentBiographyIdentityKey) {
                this._currentBiographyIdentityKey = identityKey;
                this._setChronicleState('Loading biography…');
                this._fetchAndRenderChronicle(agent);
            }
            this._renderRelationships(agent);
            this._updatePinToggle(agent);
            this._updateOpenExternalBtn(agent);
        }
        const { executionTree, causalWaterfall } = this._renderSignatures;
        updateExecutionViews(this, agent);
        if (updateInfo || executionTree !== this._renderSignatures.executionTree
            || causalWaterfall !== this._renderSignatures.causalWaterfall) {
            this._syncTabEmptyStates();
        }
        // Count the cooldown from the end, even if a large first paint was slow.
        this._agentRefreshAt = performance.now();
    }

    _cancelAgentRefresh() {
        clearTimeout(this._agentRefreshTimer);
        this._agentRefreshTimer = null;
        this._agentRefreshAt = -Infinity;
        this._agentInfoPending = false;
        this._executionMemberIds?.clear();
        this._waterfallChildren = [];
    }

    _recordSelectionIntent(origin, trigger) {
        const intent = { origin, trigger };
        this._selectionIntent = intent;
        queueMicrotask(() => {
            if (this._selectionIntent === intent) this._selectionIntent = null;
        });
    }

    _preparePanelFocus() {
        const intent = this._selectionIntent;
        const trigger = intent?.trigger || document.activeElement;
        if (trigger && trigger !== document.body && !this.panelEl?.contains(trigger)) {
            this._selectionTrigger = trigger;
        }

        const request = ++this._focusRequestVersion;
        if (!shouldFocusActivityPanel(intent?.origin)) return;
        queueMicrotask(() => {
            if (request !== this._focusRequestVersion || this._mode === null) return;
            const active = document.activeElement;
            if ((!this._selectionTrigger || this._selectionTrigger === document.body)
                && active && active !== document.body && !this.panelEl?.contains(active)) {
                this._selectionTrigger = active;
            }
            this.closeBtn?.focus({ preventScroll: true });
        });
    }

    _startPanelKeyboardHandling() {
        if (this._panelKeydownBound) return;
        this._panelKeydownBound = true;
        document.addEventListener('keydown', this._onPanelKeydown);
    }

    _stopPanelKeyboardHandling() {
        if (!this._panelKeydownBound) return;
        this._panelKeydownBound = false;
        document.removeEventListener('keydown', this._onPanelKeydown);
    }

    _restoreSelectionFocus() {
        const trigger = this._selectionTrigger;
        this._selectionTrigger = null;
        if (!trigger?.isConnected || typeof trigger.focus !== 'function') return;
        trigger.focus({ preventScroll: true });
    }

    _emptyRenderSignatures() {
        return {
            journey: '',
            toolHistory: '',
            messages: '',
            tokenUsage: '',
            harborLog: '',
            executionTree: null,
            causalWaterfall: null,
            chronicle: '',
            directorFeed: '',
            narration: '',
            relationships: '',
            messageEdges: '',
            workingSet: '',
            promptPlan: '',
            pins: '',
        };
    }

    _registerAgentSection(node) {
        if (!node || this._agentSections.includes(node)) return;
        this._agentSections.push(node);
    }

    _mountExistingSections() {
        for (const key of [...SECTION_ORDER].reverse()) {
            if (key === 'village') continue;
            const node = this.panelEl?.querySelector(`[data-section="${key}"]`);
            if (node) this._mountSection(key, node);
        }
    }

    _mountSection(key, node) {
        const index = SECTION_ORDER.indexOf(key);
        if (!node || index < 0 || !this.panelEl) return;
        node.dataset.section = key;

        const tab = TAB_OF_SECTION[key] || 'live';
        const parent = this._tabPanels?.[tab] || this._bodyEl || this.panelEl;
        if (!parent) return;

        const next = SECTION_ORDER.slice(index + 1)
            .filter(nextKey => TAB_OF_SECTION[nextKey] === tab)
            .map(nextKey => parent.querySelector(`[data-section="${nextKey}"]`))
            .find(candidate => candidate?.parentNode === parent);
        if (next) {
            parent.insertBefore(node, next);
            return;
        }
        const emptyPlaceholder = this._tabEmptyEls?.[tab];
        if (emptyPlaceholder && emptyPlaceholder.parentNode === parent) {
            parent.insertBefore(node, emptyPlaceholder);
            return;
        }
        parent.appendChild(node);
    }

    // W4.4 (§4.8) — 3-tab Keep Folio (`LIVE · WORK · LIFE`) pinned under the
    // Call card + Session header, with `.activity-panel__body` as the SOLE
    // vertical scroller in the panel.
    _ensureTabFolio() {
        if (this._tabsEl && this._bodyEl) return;
        if (!this.panelEl) return;

        const tabList = el('div', {
            className: ['topbar__well', 'cv-frame', 'cv-frame--well', 'activity-panel__tab-well'],
            ariaLabel: 'Activity folio',
        });
        tabList.setAttribute('role', 'tablist');

        const body = el('div', { className: 'activity-panel__body' });
        this._tabButtons = {};
        this._tabPanels = {};
        this._tabEmptyEls = {};

        for (const tab of ACTIVITY_PANEL_TABS) {
            const cap = tab.charAt(0).toUpperCase() + tab.slice(1);
            const tabId = `panelTab${cap}`;
            const panelId = `panelTabPanel${cap}`;
            const button = el('button', {
                className: ['topbar__mode-btn', 'activity-panel__tab'],
                text: ACTIVITY_TAB_LABELS[tab],
                dataset: { tab },
            });
            button.type = 'button';
            button.id = tabId;
            button.setAttribute('role', 'tab');
            button.setAttribute('aria-controls', panelId);
            button.setAttribute('aria-selected', 'false');
            button.tabIndex = -1;
            button.addEventListener('click', () => this.setActiveTab(tab));
            tabList.appendChild(button);
            this._tabButtons[tab] = button;

            const emptyNote = el('div', {
                className: ['activity-panel__empty', 'activity-panel__tab-empty'],
                text: 'Nothing recorded yet',
            });
            emptyNote.hidden = true;
            const panel = el('div', {
                className: 'activity-panel__tab-panel',
                dataset: { tabPanel: tab },
            }, [emptyNote]);
            panel.id = panelId;
            panel.setAttribute('role', 'tabpanel');
            panel.setAttribute('aria-labelledby', tabId);
            panel.hidden = true;
            body.appendChild(panel);
            this._tabPanels[tab] = panel;
            this._tabEmptyEls[tab] = emptyNote;
        }

        this._onTabListKeydown = (event) => {
            const key = event.key;
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
            event.preventDefault();
            const current = ACTIVITY_PANEL_TABS.indexOf(this._activeTab);
            const idx = current < 0 ? 0 : current;
            let nextIndex = idx;
            if (key === 'ArrowRight') nextIndex = (idx + 1) % ACTIVITY_PANEL_TABS.length;
            else if (key === 'ArrowLeft') nextIndex = (idx - 1 + ACTIVITY_PANEL_TABS.length) % ACTIVITY_PANEL_TABS.length;
            else if (key === 'Home') nextIndex = 0;
            else if (key === 'End') nextIndex = ACTIVITY_PANEL_TABS.length - 1;
            this.setActiveTab(ACTIVITY_PANEL_TABS[nextIndex], { focus: true });
        };
        tabList.addEventListener('keydown', this._onTabListKeydown);

        const tabsWrap = el('div', { className: 'activity-panel__tabs' }, [tabList]);
        const meta = this.panelEl.querySelector('.activity-panel__meta');
        if (meta?.after) {
            meta.after(tabsWrap, body);
            // Keep the tabs reachable in the 55dvh sheet, even when the
            // full request is expanded. Restore the shell meta on teardown.
            if (isMobileProfile()) {
                this._originalShellSections.unshift({ node: meta, parent: this.panelEl });
                body.insertBefore(meta, body.firstChild);
                body.insertBefore(this._callCardEl, meta);
            }
        } else {
            this.panelEl.appendChild(tabsWrap);
            this.panelEl.appendChild(body);
        }

        this._tabsEl = tabsWrap;
        this._tabListEl = tabList;
        this._bodyEl = body;
    }

    _ensureCostLedgerDisclosure() {
        const grid = this.dom?.panelTokenGrid;
        if (grid && !this._ledgerDetailsEl && grid.parentNode) {
            const details = el('details', {
                className: ['activity-panel__journey-details', 'activity-panel__ledger-details'],
            }, [
                el('summary', { className: 'activity-panel__journey-summary', text: 'Token ledger' }),
            ]);
            grid.parentNode.insertBefore(details, grid);
            details.appendChild(grid);
            this._ledgerDetailsEl = details;
        }
        const barWrap = this.dom?.panelContextBar?.parentElement;
        if (barWrap && !this._contextTicksEl) {
            const ticks = el('div', { className: 'activity-panel__context-ticks' });
            barWrap.appendChild(ticks);
            this._contextTicksEl = ticks;
        }
    }

    setActiveTab(tab, { focus = false, persist = true } = {}) {
        if (this._agentRefreshTimer != null) this._flushAgentRefresh();
        const next = ACTIVITY_PANEL_TABS.includes(tab) ? tab : 'live';
        this._activeTab = next;
        this._applyActiveTab();
        if (this._bodyEl) this._bodyEl.scrollTop = 0;
        if (persist) this._persistActiveTab(next);
        if (focus) this._tabButtons?.[next]?.focus?.({ preventScroll: true });
    }

    _applyActiveTab() {
        const active = ACTIVITY_PANEL_TABS.includes(this._activeTab) ? this._activeTab : 'live';
        this._activeTab = active;
        for (const tab of ACTIVITY_PANEL_TABS) {
            const isSelected = tab === active;
            const btn = this._tabButtons?.[tab];
            if (btn) {
                btn.setAttribute('aria-selected', String(isSelected));
                btn.tabIndex = isSelected ? 0 : -1;
                btn.classList?.toggle?.('topbar__mode-btn--active', isSelected);
                btn.classList?.toggle?.('activity-panel__tab--active', isSelected);
            }
            const panel = this._tabPanels?.[tab];
            if (panel) {
                panel.hidden = this._mode === 'building' || !isSelected;
            }
        }
    }

    _syncTabEmptyStates() {
        for (const tab of ACTIVITY_PANEL_TABS) {
            const panel = this._tabPanels?.[tab];
            const btn = this._tabButtons?.[tab];
            const emptyNote = this._tabEmptyEls?.[tab];
            if (!panel) continue;
            const sections = [...(panel.querySelectorAll?.('[data-section]') || [])];
            const visibleSections = sections.filter(section => section.style?.display !== 'none' && !section.hidden);
            const hasVisible = visibleSections.length > 0;
            const hasContent = visibleSections.some((section) => {
                if (section.dataset?.section === 'cost-tokens') {
                    const hasTokens = Boolean(this.dom?.panelTokenGrid && !this.dom.panelTokenGrid.hidden);
                    const hasCost = Boolean(
                        this.dom?.panelCostRow
                        && !this.dom.panelCostRow.hidden
                        && !this.dom?.panelEstCost?.classList?.contains?.('activity-panel__stat-value--empty'),
                    );
                    return hasTokens || hasCost;
                }
                if (section.dataset?.section === 'messages') {
                    return Boolean(this._hasTranscriptMessages || this._hasMessageEdges);
                }
                return !section.querySelector?.('.activity-panel__empty');
            });
            if (btn) {
                btn.classList?.toggle?.('activity-panel__tab--empty', !hasContent);
                if (btn.dataset) btn.dataset.empty = String(!hasContent);
            }
            if (emptyNote) emptyNote.hidden = hasVisible;
        }
    }

    _loadActiveTab() {
        try {
            const stored = globalThis.localStorage?.getItem(ACTIVITY_TAB_STORAGE_KEY);
            return ACTIVITY_PANEL_TABS.includes(stored) ? stored : 'live';
        } catch {
            return 'live';
        }
    }

    _persistActiveTab(tab) {
        try {
            globalThis.localStorage?.setItem(ACTIVITY_TAB_STORAGE_KEY, tab);
        } catch { /* ignore */ }
    }

    _ensureOpenExternalAction() {
        if (this._openHobotnicaBtn) return;
        const header = this.panelEl?.querySelector('.activity-panel__header');
        if (!header) return;
        const button = el('button', {
            className: 'activity-panel__external-btn',
            text: 'Open in Hobotnica ↗',
            title: 'Open in Hobotnica ↗',
            ariaLabel: 'Open in Hobotnica',
            style: { display: 'none' },
        });
        button.type = 'button';
        header.appendChild(button);
        this._openHobotnicaBtn = button;
    }

    _updateOpenExternalBtn(agent) {
        if (!this._openHobotnicaBtn) return;
        const visible = this._mode === 'agent' && !agent?.isRemote && Boolean(agent?.hobotnica?.threadId);
        this._openHobotnicaBtn.style.display = visible ? '' : 'none';
    }

    // A Chief of Staff's rank, spelled out between its name and status. No
    // other villager's header gains a node.
    _updateChiefOfStaffBadge(agent) {
        const chief = chiefOfStaffPresentation(agent);
        if (!chief) {
            this._cosBadgeEl?.remove();
            return;
        }
        const nameRow = this.dom.panelAgentName?.parentElement;
        if (!nameRow) return;
        this._cosBadgeEl ||= el('div', { className: ['cv-cos-badge', 'activity-panel__cos-badge'] });
        this._cosBadgeEl.dataset.cosScope = chief.scope;
        this._cosBadgeEl.textContent = chief.title;
        if (this._cosBadgeEl.parentElement !== nameRow.parentElement) nameRow.after(this._cosBadgeEl);
    }

    // U-P8 — the agent's repo and current branch under the provenance line:
    // `claude-ville · feat/harbor-cards · worktree agent-a1b2c3`, the swatch in the
    // repo colour every other surface uses.
    _updateRepoLine(agent) {
        const provenance = this.dom.panelProvenance;
        if (!provenance) return;
        if (!this._repoLineEl) {
            this._repoLineSwatchEl = el('span', { className: 'activity-panel__repo-swatch' });
            this._repoLineTextEl = el('span', { className: 'activity-panel__repo-text' });
            this._repoLineEl = el('div', { className: 'activity-panel__repo-line' }, [this._repoLineSwatchEl, this._repoLineTextEl]);
            provenance.after(this._repoLineEl);
        }
        const project = agent?.repoRoot || agent?.projectPath || '';
        if (!project) {
            this._repoLineEl.hidden = true;
            return;
        }
        const branch = normalizeRepoBranch(agent.gitBranch);
        const worktree = agent.worktree && agent.worktree.isMain === false ? agent.worktree.name : '';
        const text = [
            middleTruncate(repoDisplayName(project), 28),
            branch ? middleTruncate(branch, 30) : '',
        ].filter(Boolean).join(' · ') + (worktree ? ` · worktree ${middleTruncate(worktree, 18)}` : '');
        this._repoLineEl.hidden = false;
        this._repoLineTextEl.textContent = text;
        this._repoLineEl.title = [project, branch && `branch ${branch}`, worktree && `worktree ${agent.worktree.path || worktree}`].filter(Boolean).join(' - ');
        this._repoLineSwatchEl.style.background = repoProfile(project).accent || '';
    }

    _ensureWorkingDirectoryAction() {
        if (this._workingDirectoryRowEl) return;
        const meta = this.panelEl?.querySelector('.activity-panel__meta');
        if (!meta) return;

        const value = el('span', { className: 'activity-panel__value' });
        const copyButton = el('button', {
            className: ['activity-panel__icon-btn', 'activity-panel__copy-btn'],
            title: 'Copy cd command',
            style: {
                opacity: '0',
            },
        }, [chromeIcon(COPY_ICON_PATH)]);
        copyButton.type = 'button';
        copyButton.setAttribute('aria-label', 'Copy working directory cd command');

        const row = el('div', {
            className: 'activity-panel__meta-row',
            style: { display: 'none' },
        }, [
            el('span', { className: 'activity-panel__label', text: 'Workdir' }),
            value,
            copyButton,
        ]);
        const reveal = () => { copyButton.style.opacity = '1'; };
        const conceal = () => {
            if (document.activeElement !== copyButton) copyButton.style.opacity = '0';
        };
        row.addEventListener('mouseenter', reveal);
        row.addEventListener('mouseleave', conceal);
        copyButton.addEventListener('focus', reveal);
        copyButton.addEventListener('blur', conceal);

        // Workdir leads the Session block, right under its eyebrow.
        const eyebrow = meta.querySelector('.activity-panel__section-title');
        meta.insertBefore(row, eyebrow ? eyebrow.nextSibling : meta.firstChild);
        this._workingDirectoryRowEl = row;
        this._workingDirectoryValueEl = value;
        this._workingDirectoryCopyBtn = copyButton;
    }

    _updateWorkingDirectory(agent) {
        if (!this._workingDirectoryRowEl || !this._workingDirectoryValueEl) return;
        const path = String(agent?.projectPath || '').trim();
        const command = formatCdCommand(path);
        if (!command) {
            this._workingDirectoryRowEl.style.display = 'none';
            this._workingDirectoryValueEl.textContent = '';
            this._workingDirectoryValueEl.removeAttribute('title');
            return;
        }
        this._workingDirectoryRowEl.style.display = '';
        this._workingDirectoryValueEl.textContent = shortenHomePath(path);
        this._workingDirectoryValueEl.title = path;
    }

    async _copyWorkingDirectory() {
        await this._copyText(formatCdCommand(this.currentAgent?.projectPath), 'cd command');
    }

    async _copyText(text, noun) {
        if (this._destroyed || !text) return;
        try {
            await navigator.clipboard.writeText(text);
            if (this._destroyed) return;
            this.toast?.show(`${noun} copied to clipboard`, 'success');
        } catch {
            if (this._destroyed) return;
            this.toast?.show(`Could not copy ${noun}`, 'warning');
        }
    }

    _ensureHostRow() {
        if (this._hostRowEl) return;
        const meta = this.panelEl?.querySelector('.activity-panel__meta');
        if (!meta) return;
        const value = el('span', { className: 'activity-panel__value' });
        const row = el('div', {
            className: 'activity-panel__meta-row',
            style: { display: 'none' },
        }, [
            el('span', { className: 'activity-panel__label', text: 'Host' }),
            value,
        ]);
        if (this._workingDirectoryRowEl?.parentNode === meta) {
            meta.insertBefore(row, this._workingDirectoryRowEl);
        } else {
            const eyebrow = meta.querySelector('.activity-panel__section-title');
            meta.insertBefore(row, eyebrow ? eyebrow.nextSibling : meta.firstChild);
        }
        this._hostRowEl = row;
        this._hostValueEl = value;
    }

    _updateHost(agent) {
        if (!this._hostRowEl || !this._hostValueEl) return;
        if (!agent?.isRemote) {
            this._hostRowEl.style.display = 'none';
            this._hostValueEl.textContent = '';
            this._hostValueEl.removeAttribute('title');
            return;
        }
        const label = agent.host?.label || agent.host?.id || 'Remote';
        const suffix = agent.host?.id && agent.host.id !== label ? ` (${agent.host.id})` : '';
        this._hostRowEl.style.display = '';
        this._hostValueEl.textContent = label;
        this._hostValueEl.title = `Remote host: ${label}${suffix}`;
    }

    // The provider's own way back into this session, under Workdir. The detail
    // carries it; a session no CLI can resume shows no row.
    _ensureResumeAction() {
        if (this._resumeRowEl || !this._workingDirectoryRowEl) return;
        const label = el('span', { className: 'activity-panel__label', text: 'Resume' });
        const value = el('span', { className: 'activity-panel__value' });
        const button = el('button', {
            className: ['activity-panel__icon-btn', 'activity-panel__copy-btn'],
            title: 'Copy resume command',
            ariaLabel: 'Copy resume command',
        }, [chromeIcon(COPY_ICON_PATH)]);
        button.type = 'button';
        const row = el('div', {
            className: 'activity-panel__meta-row',
            style: { display: 'none' },
        }, [
            label,
            value,
            button,
        ]);
        this._workingDirectoryRowEl.after?.(row);
        this._resumeRowEl = row;
        this._resumeLabelEl = label;
        this._resumeValueEl = value;
        this._resumeCopyBtn = button;
    }

    // What the session said when it closed its turn, in full: the answer to
    // read before the next prompt. Plain text, in the panel's one scroller.
    _ensureFinalMessageSection() {
        if (this._finalMessageSectionEl) return;
        const button = el('button', {
            className: ['activity-panel__icon-btn', 'activity-panel__copy-btn'],
            title: 'Copy final message',
            ariaLabel: 'Copy final message',
        }, [chromeIcon(COPY_ICON_PATH)]);
        button.type = 'button';
        const text = el('div', { className: 'activity-panel__final-text' });
        const note = el('div', { className: 'activity-panel__final-note', text: 'Cut at the size limit; the session holds the rest.' });
        const section = el('div', {
            className: 'activity-panel__section',
            style: { display: 'none' },
        }, [
            el('div', { className: 'activity-panel__section-title activity-panel__final-title' }, [
                el('span', { text: 'Final message' }),
                button,
            ]),
            text,
            note,
        ]);
        this._mountSection('final-message', section);
        this._finalMessageSectionEl = section;
        this._finalMessageTextEl = text;
        this._finalMessageNoteEl = note;
        this._finalMessageCopyBtn = button;
        this._registerAgentSection(section);
    }

    _setClosedTurnDetail(detail, stamp = closedTurnStamp(this.currentAgent)) {
        this._finalMessageStamp = stamp;
        this._finalMessage = stamp && detail?.finalMessage?.text ? detail.finalMessage : null;
        this._resumeCommand = detail?.resumeCommand || null;
        this._renderClosedTurn(this.currentAgent);
    }

    _renderClosedTurn(agent) {
        const command = agent ? this._resumeCommand : null;
        if (this._resumeRowEl) {
            const remoteLabel = agent?.isRemote ? (agent.host?.label || agent.host?.id || 'remote') : null;
            if (this._resumeLabelEl) {
                this._resumeLabelEl.textContent = remoteLabel ? `Resume (${remoteLabel})` : 'Resume';
            }
            if (this._resumeCopyBtn) {
                const copyTitle = remoteLabel
                    ? `Copy resume command (run on ${remoteLabel})`
                    : 'Copy resume command';
                this._resumeCopyBtn.title = copyTitle;
                this._resumeCopyBtn.setAttribute('aria-label', copyTitle);
            }
            this._resumeRowEl.style.display = command ? '' : 'none';
            this._resumeValueEl.textContent = command || '';
            this._resumeValueEl.title = command
                ? (remoteLabel ? `Run on ${remoteLabel}: ${command}` : command)
                : '';
        }
        const section = this._finalMessageSectionEl;
        if (!section) return;
        // Departure can change the turn fields. Revalidate the frozen answer on resume.
        if (this._heldDepartedId !== agent?.id && this._finalMessageStamp !== closedTurnStamp(agent)) {
            this._finalMessage = null;
        }
        const message = this._finalMessage;
        section.style.display = message ? '' : 'none';
        this._finalMessageNoteEl.hidden = !message?.truncated;
        const text = message?.text || '';
        // Rewriting the same text would drop the operator's selection.
        if (this._finalMessageTextEl.textContent === text) return;
        this._finalMessageTextEl.textContent = text;
    }

    show(agent) {
        if (this._destroyed) return;
        const held = this._heldDepartedId === agent.id && this.currentAgent?.id === agent.id;
        const retained = held && this._narrationAgentId === agent.id;
        if (!held) {
            this._heldDepartedId = null;
            this._heldDepartedAt = null;
        }
        if (this._viewMode === 'dashboard') {
            this.currentAgent = agent;
            return;
        }
        this._cancelAgentRefresh();
        this._flushExitCleanup();
        this._preparePanelFocus();
        const agentId = agent?.id ?? null;
        if (agentId !== this._narrationAgentId) this._resetNarration(agentId);
        this._detailFetchSeq++;
        this._chronicleFetchSeq++;
        // Agent selection takes over the panel: tear down any building view first.
        if (this._mode === 'building') {
            stopBuildingPolling(this);
            teardownBuildingView(this);
        }
        if (this.panelEl?.dataset) delete this.panelEl.dataset.mode;
        this._mode = 'agent';
        this.currentAgent = agent;
        if (!retained) this._causalWaterfallToolHistory = [];
        this._currentBiographyIdentityKey = this._biographyIdentityKey(agent);
        this._renderSignatures = this._emptyRenderSignatures();
        this._hasMessageEdges = false;
        if (!retained) {
            if (held || departed(agent)) this._setDetailState('Activity unavailable', 'Usage unavailable');
            else this._setDetailState('Loading activity…', 'Loading usage…');
            this._setClosedTurnDetail(null);
        }
        if (this._detailFreshnessEl) this._detailFreshnessEl.hidden = true;
        this._setChronicleState('Loading biography…');
        this._showAgentSections();
        this._ingestNarration(agent);
        this._renderNarration(agent);
        this._openPanel();
        this._mountHeroPortrait(agent);
        this._updateInfo(agent);
        this._updateCurrentTool(agent);
        this._updatePromptPlan(agent);
        if (held || departed(agent)) this._holdDepartedRecord(agent);
        else updateExecutionViews(this, agent);
        this._updateWorkingSet(agent);
        this._updateJourney(agent);
        this._updateHarborLog(agent);
        this._updateMessageEdges(agent);
        this._fetchAndRenderChronicle(agent);
        this._renderDirectorFeed();
        this._renderRelationships(agent);
        this._updatePinToggle(agent);
        this._updateOpenExternalBtn(agent);
        this._applyActiveTab();
        this._syncTabEmptyStates();
        this._refreshPinCompare();
        if (!this._heldDepartedId) this._startPolling();
    }

    showBuilding(building) {
        if (this._destroyed) return;
        // A lazily loaded panel can settle after the Dashboard took over.
        if (this._viewMode === 'dashboard') return;
        this._cancelAgentRefresh();
        this._flushExitCleanup();
        this._preparePanelFocus();
        this._detailFetchSeq++;
        this._chronicleFetchSeq++;
        // Building selection overrides agent selection. Close any agent state first.
        this._resetNarration();
        if (this._repoLineEl) this._repoLineEl.hidden = true;
        if (this._detailFreshnessEl) this._detailFreshnessEl.hidden = true;
        if (this._mode === 'agent') {
            this._stopPolling();
            this.currentAgent = null;
            this._currentBiographyIdentityKey = null;
            // Notify renderer/sidebar/dashboard so highlight clears.
            emitAgentDeselected();
        }
        this._teardownHeroPortrait();
        selectBuilding(this, building);
        // Agent-mode waterfall tickers never run behind a building (its
        // signature resets, so the next agent paint rebuilds them).
        this._updateCausalWaterfall(null);
        this._elapsedUnsubscribe?.();
        this._elapsedUnsubscribe = null;
        // The agent's time-in-state never lingers beside a building tagline.
        if (this._statusElapsedEl) this._statusElapsedEl.textContent = '';
        this._updateCallCard(null);
        this._hideAgentSections();
        this._updatePinToggle(null);
        this._updateOpenExternalBtn(null);
        this._updateChiefOfStaffBadge(null);
        this._updateHost(null);
        this._updateWorkingDirectory(null);
        this._renderClosedTurn(null);
        this._refreshPinCompare({ fetch: this._pinCompareDirty });
        ensureBuildingContentEl(this);
        this._openPanel();
        // A hidden tab defers the first paint to the visibility resume
        // (`_syncPollingForVisibility`), which paints the selected building.
        if (!document.hidden) renderBuildingView(this);
        startBuildingPolling(this);
    }

    _openPanel() {
        this._revealPanel();
        this.panelEl.scrollTop = 0;
        if (this._bodyEl) this._bodyEl.scrollTop = 0;
        document.body.classList.add('cv-panel-open');
        this._startPanelKeyboardHandling();
    }

    _close({ origin = 'panel' } = {}) {
        if (this._destroyed) return;
        this._cancelAgentRefresh();
        if (origin !== 'mode') this._heldDepartedId = null;
        clearCausalWaterfallSubscriptions(this);
        this._elapsedUnsubscribe?.();
        this._elapsedUnsubscribe = null;
        const wasAgent = this._mode === 'agent';
        const wasBuilding = this._mode === 'building';
        const keepCurrentAgent = origin === 'mode' && wasAgent;
        const retainedAgent = keepCurrentAgent ? this.currentAgent : null;
        const { emit, stopPolling, moveFocus } = resolveClose({ origin });
        this._detailFetchSeq++;
        if (!keepCurrentAgent) this._resetNarration();
        this._chronicleFetchSeq++;
        this._pinFetchSeq++;
        this._pinCompareDirty = true;
        this._focusRequestVersion++;
        this._stopPanelKeyboardHandling();
        // 9.6 — the leaving frames show the panel as it was: its visual
        // teardown waits for the stepped exit, and a mode switch cuts at once
        // so the Dashboard lays out a single time.
        this._exitTasks.push(() => {
            this._teardownHeroPortrait();
            this._updateCallCard(null);
            this._updatePinToggle(retainedAgent);
            this._updateOpenExternalBtn(retainedAgent);
            this._updateChiefOfStaffBadge(retainedAgent);
            this._updateHost(retainedAgent);
            this._updateWorkingDirectory(retainedAgent);
            if (wasBuilding) teardownBuildingView(this);
            if (this._mode === null && this.panelEl?.dataset) delete this.panelEl.dataset.mode;
        });
        // The building's handles and pending frame stop with the panel, not
        // after its exit has played.
        if (wasBuilding) {
            cancelBuildingRefresh(this);
            this._buildingRenderer?.releaseElapsed();
        }
        this._concealPanel({ cut: origin === 'mode' });
        document.body.classList.remove('cv-panel-open');
        this.currentAgent = retainedAgent;
        this._currentBiographyIdentityKey = keepCurrentAgent
            ? this._biographyIdentityKey(retainedAgent)
            : null;
        this._renderSignatures = this._emptyRenderSignatures();
        if (stopPolling) {
            this._stopPolling();
            stopBuildingPolling(this);
        }
        if (wasBuilding) this._selectedBuilding = null;
        this._mode = null;
        if (wasAgent && emit) emitAgentDeselected();
        if (moveFocus) {
            this._restoreSelectionFocus();
        } else {
            this._selectionTrigger = null;
        }
    }

    hide() {
        this._close({ origin: 'panel' });
    }

    // 9.6 — the panel enters and leaves on the one stepped curve
    // (`--cv-step-in`: three 4 px steps, activity-panel.css). The inline
    // `display` toggle stays the open/closed truth; `inert` marks a leaving
    // panel, keeps it from taking input, and is the closed-state hook the
    // exit transition keys on. The canvas resizes once: when the panel takes
    // its column on entry, and when it gives it back after the exit.
    _revealPanel() {
        this.panelEl.removeAttribute('data-cut');
        this.panelEl.inert = false;
        this.panelEl.style.display = '';
    }

    _concealPanel({ cut = false } = {}) {
        this.panelEl.toggleAttribute('data-cut', cut);
        this.panelEl.inert = true;
        this.panelEl.style.display = 'none';
        const exit = cut ? [] : (this.panelEl.getAnimations?.() || []);
        if (!exit.length) {
            this._flushExitCleanup();
            return;
        }
        const seq = this._exitSeq;
        Promise.allSettled(exit.map(animation => animation.finished)).then(() => {
            if (seq === this._exitSeq && !this._destroyed) this._flushExitCleanup();
        });
    }

    _flushExitCleanup() {
        this._exitSeq++;
        for (const task of this._exitTasks.splice(0)) task();
    }

    _updateInfo(agent) {
        const statusInfo = statusPresentation(agent.status);
        this._refreshHeroPortrait(agent);
        this.dom.panelAgentName.textContent = agent.name;
        this._updateChiefOfStaffBadge(agent);
        const statusEl = this.dom.panelAgentStatus;
        // When the adapter knows why an agent is blocked, that is the headline.
        const reason = waitReasonLabel(agent);
        const observation = resolveObservation(agent, Date.now());
        // UI-13 — a departed villager says so, aged from its departure.
        statusEl.textContent = agent.isDeparted ? DEPARTED_WORD : observation.state === 'stale'
            ? observation.ageMs === null ? 'Last observed time unknown' : `Last observed ${Math.floor(observation.ageMs / 1000)}s ago`
            : (reason || agentStatusWord(agent));
        // The whole status line (square, label, time) wears the status colour.
        const statusLine = statusEl.parentElement || statusEl;
        statusLine.style.color = statusInfo.color;
        statusLine.dataset.status = statusInfo.status;
        statusEl.title = reason ? statusInfo.label : '';
        this._elapsedUnsubscribe ??= subscribeElapsedText(this._statusElapsedEl, now => this._statusAgeText(now));
        this._statusElapsedEl.textContent = this._statusAgeText();
        this._updateCallCard(agent);

        // 7.4 — provenance line `Model · provider · role` in quiet ink; the
        // model's identity accent no longer tints text (colour reads as status).
        const model = modelPresentation(agent);
        if (this.dom.panelProvenance) {
            this.dom.panelProvenance.textContent = [
                model.label || agent.model || '',
                agent.provider || 'claude',
                mcpJobLabel(agent) || agent.role || 'general',
                agent.isRemote ? (agent.host?.label || agent.host?.id || 'Remote') : '',
            ].filter(Boolean).join(' · ');
            this.dom.panelProvenance.title = model.title;
        }
        this._updateRepoLine(agent);
        // Session rows show known facts only: an empty row is hidden, never
        // printed as a dash.
        const level = this._formatAgentLevel(model.identity);
        this.dom.panelLevel.textContent = level;
        this._setMetaRowVisible(this.dom.panelLevelRow, level !== '-');
        this.dom.panelTeam.textContent = agent.teamName || '';
        this._setMetaRowVisible(this.dom.panelTeamRow, Boolean(agent.teamName));
        const moodLabel = this._formatMood(agent.mood);
        this.dom.panelMood.textContent = moodLabel;
        this._setMetaRowVisible(this.dom.panelMoodRow, moodLabel !== '-');
        const lastActive = this._formatLastActive(agent);
        this.dom.panelLastActive.textContent = lastActive;
        this._setMetaRowVisible(this.dom.panelLastActiveRow, Boolean(lastActive) && lastActive !== '-');
        this._updateHost(agent);
        this._updateWorkingDirectory(agent);
        this._renderClosedTurn(agent);
        const modeLabel = this._formatPermissionMode(agent.permissionMode);
        if (modeLabel) {
            this.dom.panelModeRow.style.display = '';
            this.dom.panelMode.textContent = modeLabel;
            this.dom.panelMode.className = [
                'activity-panel__value',
                'activity-panel__mode-chip',
                `activity-panel__mode-chip--${modeLabel.toLowerCase()}`,
            ].join(' ');
        } else {
            this.dom.panelModeRow.style.display = 'none';
            this.dom.panelMode.textContent = '';
            this.dom.panelMode.className = 'activity-panel__value';
        }
        this._renderCompactionTicks(agent);
    }

    // UI-13 — the selected villager left the World: its record stays open,
    // read-only, until the operator closes it or selects another.
    _holdDepartedRecord(agent) {
        if (this._heldDepartedId !== agent.id) {
            this._heldDepartedAt = Number(agent.departedAt || agent.sessionEndedAt) || Date.now();
        }
        this._heldDepartedId = agent.id;
        this._stopPolling();
        this._detailFetchSeq++;
        clearCausalWaterfallSubscriptions(this);
        if (this._mode !== 'agent') return;
        this._updateCallCard(null);
        this._cancelAgentRefresh();
        updateExecutionViews(this, agent);
        this.dom.panelAgentStatus.textContent = DEPARTED_WORD;
        this._statusElapsedEl.textContent = this._statusAgeText();
        if (this._detailFreshnessEl) {
            this._detailFreshnessEl.textContent = `${DEPARTED_WORD} · this record no longer updates`;
            this._detailFreshnessEl.hidden = false;
        }
    }

    // Time in state updates on open and on the shared tick while the signal is fresh.
    _statusAgeText(now = Date.now()) {
        if (this._mode !== 'agent' || !this.currentAgent) return '';
        const departed = this.currentAgent.isDeparted || Boolean(this._heldDepartedId);
        if (!departed && resolveObservation(this.currentAgent, now).state === 'stale') return '';
        const since = Number(departed
            ? this.currentAgent.departedAt || this._heldDepartedAt
            : this.currentAgent.statusSince);
        return Number.isFinite(since) && since > 0 ? `\u00a0·\u00a0${formatElapsed(Math.max(0, now - since))}` : '';
    }

    _setMetaRowVisible(row, visible) {
        if (row) row.style.display = visible ? '' : 'none';
    }

    // 9.2 — the call card, painted from observed facts and hidden unless the
    // agent is in the needs-you bucket. Text work runs only when the facts
    // change; the age rides the shared 1 Hz tick on the plates' anchor.
    _updateCallCard(agent) {
        const card = this._callCardEl;
        if (!card) return;
        if (!agent || this._heldDepartedId === agent.id || departed(agent) || bucketForAgent(agent) !== CALL_PART.key) {
            this._callAgeUnsubscribe?.();
            this._callAgeUnsubscribe = null;
            this._callAnchor = 0;
            this._callSignature = '';
            card.hidden = true;
            this._callAgeEl.textContent = '';
            return;
        }
        this._callAnchor = waitAnchor(agent) || Number(agent.statusSince) || 0;
        this._callAgeUnsubscribe ??= subscribeElapsedText(this._callAgeEl, now => (
            this._callAnchor ? formatElapsed(Math.max(0, now - this._callAnchor)) : ''
        ));
        this._callAgeEl.textContent = this._callAnchor ? formatElapsed(Math.max(0, Date.now() - this._callAnchor)) : '';
        const kind = [CALL_PART.word, CALL_REASON_WORDS[agent.waitReason]].filter(Boolean).join(' · ');
        const ask = safePromptDetail(agent);
        const tool = agent.pendingTool || agent.currentTool || agent.lastTool || '';
        const provenance = [tool, signalProvenance(agent)].filter(Boolean).join(' · ');
        const signature = `${kind}\u0001${ask}\u0001${provenance}`;
        card.hidden = false;
        if (signature === this._callSignature) return;
        this._callSignature = signature;
        this._callKindEl.textContent = kind;
        this._callProvenanceEl.textContent = provenance;
        this._callAskEl.classList.toggle('activity-panel__call-ask--unobserved', !ask);
        replaceChildren(this._callAskEl, ask ? callAskNodes(ask) : ['Request text not observed']);
        // Past four lines the complete request sits behind the shared
        // disclosure; a request that fits shows no second copy. Glyph ink may
        // overhang the last line box by a few px, so only a hidden line
        // (more than half a line of overflow) counts as clamped.
        const askEl = this._callAskEl;
        const clamped = Boolean(ask) && askEl.scrollHeight - askEl.clientHeight
            > (parseFloat(getComputedStyle(askEl).lineHeight) || 22) / 2;
        replaceDetailRows(this._callFullEl, clamped
            ? [inspectableText(ask, { summary: 'Full request', key: 'call-ask' })]
            : []);
    }

    // ─── Character-sheet portrait (#46, 2.6, 7.4) ─────────
    // A 64×64 portrait: the authored 32 px bust window at exactly 2×, nearest
    // neighbour, in the frame kit's walnut slice (9.5). Created on open,
    // destroyed once the panel has left, so only the watched villager ever
    // holds a canvas. The sheet is the one likeness in the header (7.4); the
    // full body is on screen in the World.

    _mountHeroPortrait(agent) {
        const info = this.panelEl?.querySelector('.activity-panel__agent-info');
        if (!info) return;
        this._teardownHeroPortrait();
        const frame = el('div', { className: ['activity-panel__hero-portrait', 'cv-frame', 'cv-frame--walnut'] });
        this._heroAvatar = new AvatarCanvas(agent, 'sheet');
        frame.appendChild(this._heroAvatar.canvas);
        // Sit the portrait ahead of the name/status text.
        info.insertBefore(frame, info.firstChild);
        this._heroPortraitEl = frame;
    }

    _refreshHeroPortrait(agent) {
        if (!this._heroAvatar) return;
        // AvatarCanvas tracks the same agent reference; draw() repaints only
        // when the identity signature changed.
        this._heroAvatar.agent = agent;
        this._heroAvatar.draw();
    }

    _teardownHeroPortrait() {
        if (this._heroAvatar) {
            this._heroAvatar.destroy();
            this._heroAvatar = null;
        }
        if (this._heroPortraitEl) {
            this._heroPortraitEl.remove();
            this._heroPortraitEl = null;
        }
    }

    _formatAgentLevel(identity) {
        const tier = identity?.effortTier;
        if (!tier || tier === 'none') return '-';
        return {
            minimal: 'Minimal',
            low: 'Low',
            medium: 'Medium',
            high: 'High',
            xhigh: 'Extra High',
            max: 'Max',
            ultra: 'Ultra',
        }[tier] || tier;
    }

    _formatMood(mood) {
        const type = String(mood?.type || '').trim();
        if (!type || type === 'neutral') return '-';
        return titleize(type);
    }

    _formatLastActive(agent) {
        const age = Number(agent?.activityAgeMs);
        const ts = Number.isFinite(age)
            ? Date.now() - Math.max(0, age)
            : Number(agent?.lastSessionActivity || 0);
        return formatRelative(ts) || '-';
    }

    _formatPermissionMode(mode) {
        const text = String(mode || '').trim();
        if (!text) return '';
        return text.toLowerCase().includes('plan') ? 'PLAN' : 'ACT';
    }

    // ─── Live polling ────────────────────────────────

    _startPolling() {
        this._stopPolling();
        if (document.hidden || this._mode !== 'agent' || this._heldDepartedId || departed(this.currentAgent)) return;
        this._fetchDetail();
        this._fetchPinnedDetails();
        this._pollTimer = setInterval(() => {
            this._fetchDetail();
            this._fetchPinnedDetails();
            if (this.currentAgent) this._renderRelationships(this.currentAgent);
        }, SESSION_DETAIL_PANEL_REFRESH_INTERVAL);
    }

    _stopPolling() {
        if (this._pollTimer) {
            clearInterval(this._pollTimer);
            this._pollTimer = null;
        }
    }

    _syncPollingForVisibility() {
        if (document.hidden) {
            this._pinFetchSeq++;
            this._stopPolling();
            stopBuildingPolling(this);
            cancelBuildingRefresh(this);
            return;
        }
        if (this._mode === 'agent') {
            this._startPolling();
        } else if (this._mode === 'building') {
            this._renderBuildingSignal();
            this._fetchPinnedDetails();
            startBuildingPolling(this);
        }
    }

    async _fetchDetail() {
        if (!this.currentAgent || this._destroyed || this._heldDepartedId || departed(this.currentAgent)) return;
        const agent = this.currentAgent;
        // Agent objects mutate in place, so capture the turn before awaiting.
        const turnStamp = closedTurnStamp(agent);
        const snapshot = sessionDetailsService.detailStamp(agent);
        const seq = ++this._detailFetchSeq;
        this._renderNarration(agent);
        this._updateJourney(agent);
        this._updateHarborLog(agent);
        this._updateMessageEdges(agent);
        const data = await sessionDetailsService.fetchSessionDetail(agent);
        if (
            this._destroyed
            || seq !== this._detailFetchSeq
            || !this.currentAgent
            || this.currentAgent.id !== agent.id
        ) return;
        const cache = sessionDetailsService.detailCacheState(agent);
        const freshness = detailFreshnessLabel(agent, cache);
        if (this._detailFreshnessEl) {
            this._detailFreshnessEl.textContent = freshness;
            this._detailFreshnessEl.hidden = !freshness;
        }
        if (!data) {
            this._causalWaterfallToolHistory = [];
            this._updateCausalWaterfall(this.currentAgent);
            this._setDetailState('Activity unavailable', 'Usage unavailable');
            this._setClosedTurnDetail(null);
            return;
        }
        this._causalWaterfallToolHistory = Array.isArray(data.toolHistory) ? data.toolHistory : [];
        this._updateCausalWaterfall(this.currentAgent);
        this._renderToolHistory(this._causalWaterfallToolHistory);
        this._renderMessages(data.messages || []);
        // A failed refresh or server-declared stale fallback can return older
        // cached history: show it with the freshness badge, but preserve live
        // snapshot usage, prompt, and plan rather than rolling them backward.
        const staleDetail = isDetailStale(data);
        const stamp = cache?.entry?.stamp;
        const stampMismatch = Boolean(
            staleDetail
            || cache?.serverStale
            || cache?.stampMoved
            || cache?.matchesSnapshot === false
            || (stamp != null && stamp !== snapshot),
        );
        if (!this._detailTurns.has(data)) this._detailTurns.set(data, turnStamp);
        this._setClosedTurnDetail(data, stampMismatch ? null : this._detailTurns.get(data));
        if (stampMismatch) {
            const snapshotUsage = this._snapshotTokenUsage();
            if (snapshotUsage) {
                this._renderUsage(snapshotUsage, { fromSnapshot: true });
            } else {
                this._renderTokenUsage(data.tokenUsage || data.tokens || data.usage);
            }
            this._updatePromptPlan(this.currentAgent);
        } else {
            this._renderTokenUsage(data.tokenUsage || data.tokens || data.usage);
            if (Object.prototype.hasOwnProperty.call(data, 'lastPrompt')
                || Object.prototype.hasOwnProperty.call(data, 'todos')) {
                this._updatePromptPlan({
                    ...agent,
                    lastPrompt: data.lastPrompt ?? agent.lastPrompt,
                    todos: Array.isArray(data.todos) ? data.todos : agent.todos,
                });
            }
        }
        this._syncTabEmptyStates();
    }

    _renderTokenUsage(usage) {
        if (!usage) {
            this._clearTokenUsage('No usage data');
            return;
        }

        const normalizedUsage = TokenUsage.normalize(usage);
        if (normalizedUsage.availability === 'unavailable') {
            // The detail says usage is unavailable: that is an answer, so the
            // agent's token snapshot does not stand in for it.
            this._clearTokenUsage('Usage unavailable', { snapshot: false });
            if (normalizedUsage.contextWindow > 0) {
                this._setContextStat(formatTokens(normalizedUsage.contextWindow), 'context · billing unavailable');
            }
            return;
        }
        this._renderUsage(normalizedUsage);
    }

    // CU-7 — the agent's own token counts, when session detail has no usage
    // for it. Null when the snapshot has nothing to show.
    _snapshotTokenUsage() {
        const tokens = this.currentAgent?.tokens;
        if (!tokens) return null;
        const usage = TokenUsage.normalize(tokens);
        return usage.availability !== 'unavailable' && TokenUsage.totalTokens(usage) > 0 ? usage : null;
    }

    _renderUsage(normalizedUsage, { fromSnapshot = false } = {}) {
        const cost = this._costForUsage(normalizedUsage);
        const compactionsSig = Array.isArray(this.currentAgent?.compactions)
            ? this.currentAgent.compactions.map(c => `${c?.at || 0}:${c?.preTokens || 0}:${c?.postTokens ?? ''}`).join(',')
            : '';
        const usageSignature = `${fromSnapshot ? 'snapshot' : 'detail'}|${normalizedUsage.availability}|${normalizedUsage.totalInput}|${normalizedUsage.totalOutput}|${normalizedUsage.cacheRead}|${normalizedUsage.cacheCreate}|${normalizedUsage.contextWindow}|${normalizedUsage.contextWindowMax}|${normalizedUsage.turnCount}|${cost.usd}|${cost.source}|${cost.rateMatch}|${cost.rateRevision}|${cost.unknownModel}|${cost.includesSubagents}|${compactionsSig}`;
        if (usageSignature === this._renderSignatures.tokenUsage) return;
        this._renderSignatures.tokenUsage = usageSignature;

        const maxContext = normalizedUsage.contextWindowMax || contextWindowLimitForModel(
            this.currentAgent?.model,
            this.currentAgent?.provider,
        );
        const contextPct = maxContext ? Math.min(100, (normalizedUsage.contextWindow / maxContext) * 100) : 0;
        // A snapshot without a context size has no context to show: the stat
        // and its bar hide rather than claim a zero-token context.
        const showContext = !fromSnapshot || normalizedUsage.contextWindow > 0;

        // Context size: the 22px numeral, then its ceiling as the caption.
        this._setContextStat(
            formatTokens(normalizedUsage.contextWindow),
            fromSnapshot ? 'context · from snapshot' : maxContext ? `of ${formatTokens(maxContext)} context` : 'context',
            showContext,
        );

        // Context bar
        const bar = this.dom.panelContextBar;
        bar.style.transform = `scaleX(${contextPct / 100})`;
        bar.className = 'activity-panel__context-bar';
        if (contextPct > 80) bar.classList.add('activity-panel__context-bar--danger');
        else if (contextPct > 50) bar.classList.add('activity-panel__context-bar--warning');
        if (showContext) bar.parentElement?.removeAttribute('hidden');
        else bar.parentElement?.setAttribute('hidden', '');
        this._renderCompactionTicks(this.currentAgent, maxContext);
        this.dom.panelTokenGrid.hidden = false;
        if (this._ledgerDetailsEl) this._ledgerDetailsEl.hidden = false;
        this.dom.panelCostRow.hidden = false;
        this.dom.panelNoUsage.hidden = normalizedUsage.availability !== 'partial';
        this.dom.panelNoUsage.textContent = 'Partial usage · some token counts are unavailable';

        // Token cells
        this.dom.panelInputTokens.textContent =
            formatTokens(normalizedUsage.totalInput);
        this.dom.panelOutputTokens.textContent =
            formatTokens(normalizedUsage.totalOutput);
        this.dom.panelCacheRead.textContent =
            formatTokens(normalizedUsage.cacheRead);
        this.dom.panelCacheCreate.textContent =
            formatTokens(normalizedUsage.cacheCreate);
        this.dom.panelCacheHit.textContent = formatTokens(TokenUsage.totalTokens(normalizedUsage));
        // A snapshot rarely carries a turn count; an absent count is unknown,
        // not zero turns.
        this.dom.panelTurnCount.textContent = fromSnapshot && !normalizedUsage.turnCount
            ? '-'
            : normalizedUsage.turnCount.toLocaleString();

        this._renderCost(cost);
    }

    _costForUsage(usage) {
        return sessionCost(this.currentAgent, usage);
    }

    // The cost numeral leads, with provenance and coverage in its caption.
    _renderCost(cost) {
        const numeral = this.dom.panelEstCost;
        if (!cost || cost.usd == null || !Number.isFinite(Number(cost.usd))) {
            this.dom.panelCostRow.hidden = false;
            numeral.textContent = '-';
            numeral.classList.add('activity-panel__stat-value--empty');
            numeral.title = 'No billable usage or provider-reported cost is available';
            this.dom.panelCostLabel.textContent = 'cost unavailable';
            return;
        }
        const source = normalizeCostSource(cost.source);
        this.dom.panelCostRow.hidden = false;
        numeral.classList.remove('activity-panel__stat-value--empty');
        numeral.title = costSourceTitle(cost);
        numeral.textContent = `${source === 'provider' ? '' : '~'}${formatCost(cost.usd)}`;
        replaceChildren(this.dom.panelCostLabel, [
            el('span', {
                className: 'activity-panel__cost-source',
                text: `${source}${cost.availability === 'partial' ? ' · partial' : ''}`,
            }),
            cost.unknownModel ? ' · ' : null,
            cost.unknownModel ? el('span', { className: 'activity-panel__cost-source', text: 'default rate' }) : null,
            cost.includesSubagents ? ' · includes subagents' : null,
        ]);
    }

    _setContextStat(numeralText, caption, visible = true) {
        const numeral = this.dom.panelContextNumeral;
        if (numeral) {
            numeral.textContent = numeralText;
            numeral.classList.toggle('activity-panel__stat-value--empty', numeralText === '-');
            if (numeral.parentElement) numeral.parentElement.hidden = !visible;
        }
        this.dom.panelContextSize.textContent = caption;
    }

    _setDetailState(activityText, usageText) {
        // One notice for the whole detail: Tool History carries it while the
        // transcript part of Messages folds away (keeping live Team Messages
        // visible whenever present).
        this.dom.panelToolHistory.closest('[data-section]')?.style.setProperty('display', '');
        this._hasTranscriptMessages = false;
        syncMessagesSectionVisibility(this);
        this._renderSignatures.toolHistory = `state:${activityText}`;
        this._renderSignatures.messages = `state:${activityText}`;
        replaceChildren(this.dom.panelToolHistory, [emptyState(activityText)]);
        replaceChildren(this.dom.panelMessages, []);
        this._clearTokenUsage(usageText);
        this._syncTabEmptyStates?.();
    }

    _clearTokenUsage(label = 'No usage data', { snapshot = true } = {}) {
        // CU-7 — session detail carried no usage. When the agent's own token
        // snapshot has counts, show those (captioned as a snapshot) rather than
        // a "no usage" label beside a cost estimated from the same tokens.
        const snapshotUsage = snapshot ? this._snapshotTokenUsage() : null;
        if (snapshotUsage) {
            this._renderUsage(snapshotUsage, { fromSnapshot: true });
            return;
        }
        this._renderSignatures.tokenUsage = `state:${label}`;
        this.dom.panelContextBar.style.transform = 'scaleX(0)';
        this.dom.panelContextBar.className = 'activity-panel__context-bar';
        // An empty context bar implies a measurement of zero; with no usage
        // there is nothing to fill, so the track goes.
        this.dom.panelContextBar.parentElement?.setAttribute('hidden', '');
        this._renderCompactionTicks(this.currentAgent);
        this.dom.panelTokenGrid.hidden = true;
        if (this._ledgerDetailsEl) this._ledgerDetailsEl.hidden = true;
        this.dom.panelCostRow.hidden = true;
        this.dom.panelNoUsage.hidden = true;
        this.dom.panelNoUsage.textContent = label;
        this.dom.panelInputTokens.textContent = '-';
        this.dom.panelOutputTokens.textContent = '-';
        this.dom.panelCacheRead.textContent = '-';
        this.dom.panelCacheCreate.textContent = '-';
        this.dom.panelCacheHit.textContent = '-';
        this.dom.panelTurnCount.textContent = '-';
        // Only a measured cost may show a numeral: a provider-reported figure,
        // a non-zero adapter estimate, or an estimate from tokens the agent
        // actually reported. An estimate of nothing is not "$0.00", it is
        // unknown.
        const tokens = this.currentAgent?.tokens || null;
        const supplied = this.currentAgent?.cost;
        const suppliedUsd = Number(supplied?.usd);
        const measured = (supplied && supplied.usd != null && Number.isFinite(suppliedUsd)
                && supplied.availability !== 'unavailable'
                && (normalizeCostSource(supplied.source) !== 'estimate' || suppliedUsd > 0))
            || (tokens && TokenUsage.totalTokens(TokenUsage.normalize(tokens)) > 0);
        // A "no usage" label never captions the context beside a cost
        // numeral: with a measured cost the context stat hides instead.
        this._setContextStat('-', label, !measured);
        this._renderCost(measured ? this._costForUsage(tokens) : null);
    }

    // W4.4 (§3.2 / §4.8) — render one tick per compaction on the context bar
    // whenever `agent.compactions` is a non-empty array; gracefully no-ops on
    // null/undefined/empty arrays.
    _renderCompactionTicks(agent, maxContext = 0) {
        const container = this._contextTicksEl;
        if (!container) return;
        const raw = Array.isArray(agent?.compactions) ? agent.compactions : [];
        const entries = raw
            .map(entry => ({ entry, label: formatCompactionLabel(entry) }))
            .filter(item => Boolean(item.label));
        if (!entries.length) {
            if (container.childNodes?.length) replaceChildren(container, []);
            container.hidden = true;
            return;
        }
        const ceiling = Number(maxContext)
            || Number(agent?.tokens?.contextWindowMax)
            || contextWindowLimitForModel(agent?.model, agent?.provider)
            || 0;
        const nodes = entries.map(({ entry, label }, index) => {
            const pre = Number(entry.preTokens) || 0;
            const pct = ceiling > 0
                ? Math.max(2, Math.min(98, (pre / ceiling) * 100))
                : ((index + 1) / (entries.length + 1)) * 100;
            const trigger = entry.trigger && entry.trigger !== 'unknown' ? ` · ${entry.trigger}` : '';
            const tick = el('span', {
                className: 'activity-panel__context-tick',
                title: `${label}${trigger}`,
                dataset: { compactionLabel: label },
                style: { left: `${pct.toFixed(1)}%` },
            });
            tick.setAttribute('aria-label', `Compacted ${label}`);
            return tick;
        });
        container.hidden = false;
        this.dom?.panelContextBar?.parentElement?.removeAttribute?.('hidden');
        replaceChildren(container, nodes);
    }

    // ─── Building mode ─────────────────────────────────

    _hideAgentSections() {
        if (this._tabsEl) this._tabsEl.style.display = 'none';
        for (const tab of ACTIVITY_PANEL_TABS) {
            if (this._tabPanels?.[tab]) this._tabPanels[tab].hidden = true;
        }
        for (const node of this._agentSections) {
            if (node) node.style.display = 'none';
        }
    }

    _showAgentSections() {
        if (this._tabsEl) this._tabsEl.style.display = '';
        for (const node of this._agentSections) {
            if (node) node.style.display = '';
        }
        syncMessagesSectionVisibility(this);
        this._applyActiveTab();
    }

    _getWorld() {
        return this._dependencies.world?.() || null;
    }

    _getRenderer() {
        return this._dependencies.renderer?.() || null;
    }

    // Sections share the panel's live state. Keep these entry points overridable
    // for callers that render a single section or intercept a refresh.
    _updateJourney(agent) { return updateJourney(this, agent); }

    _togglePinnedAgent(agent) { return togglePinnedAgent(this, agent); }
    _updatePinToggle(agent) { return updatePinToggle(this, agent); }
    _schedulePinCompareRefresh(options) { return schedulePinCompareRefresh(this, options); }
    _cancelPinCompareRefresh() { return cancelPinCompareRefresh(this); }
    _refreshPinCompare(options) { return refreshPinCompare(this, options); }
    _fetchPinnedDetails() { return fetchPinnedDetails(this); }
    _renderPinCompare() { return renderPinCompare(this); }
    _tokenUsageForPin(agent, detail) { return tokenUsageForPin(agent, detail); }
    _pinCell(row) { return pinCell(row); }

    _renderBuildingSignal() { return renderBuildingSignal(this); }
    _selectedBuildingType() { return selectedBuildingType(this); }
    _buildingPanelInput(building, now) { return buildingPanelInput(this, building, now); }
    _updateHarborLog(agent) { return updateHarborLog(this, agent); }

    _resetNarration(agentId) { return resetNarration(this, agentId); }
    _ingestNarration(agent, now) { return ingestNarration(this, agent, now); }
    _renderNarration(agent, now) { return renderNarration(this, agent, now); }
    _fetchAndRenderChronicle(agent) { return fetchAndRenderChronicle(this, agent); }
    _setChronicleState(text) { return setChronicleState(this, text); }
    _renderDirectorFeed() { return renderDirectorFeed(this); }
    _renderRelationships(agent) { return renderRelationships(this, agent); }
    _biographyIdentityKey(agent) { return biographyIdentityKey(this, agent); }

    _updateCurrentTool(agent) { return updateCurrentTool(this, agent); }
    _executionTreeNode(node) { return executionTreeNode(this, node); }
    _updateExecutionTree(agent, crew) { return updateExecutionTree(this, agent, crew); }
    _updateCausalWaterfall(agent, now) { return updateCausalWaterfall(this, agent, now); }
    _updatePromptPlan(agent) { return updatePromptPlan(this, agent); }
    _updateWorkingSet(agent) { return updateWorkingSet(this, agent); }
    _renderToolHistory(tools) { return renderToolHistory(this, tools); }
    _renderMessages(messages) { return renderMessages(this, messages); }
    _updateMessageEdges(agent) { return updateMessageEdges(this, agent); }
    _messageEdgeRow(message) { return messageEdgeRow(this, message); }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        this._detailFetchSeq++;
        this._chronicleFetchSeq++;
        this._pinFetchSeq++;
        new DisposerRegistry('ActivityPanel').add(
            () => this._unpublishReservedRect?.(),
            () => { this._focusRequestVersion++; },
            () => this._cancelAgentRefresh(),
            () => this._cancelPinCompareRefresh(),
            () => this._stopPolling(),
            () => stopBuildingPolling(this),
            () => cancelBuildingRefresh(this),
            () => this._stopPanelKeyboardHandling(),
            () => this._flushExitCleanup(),
            () => this._teardownHeroPortrait(),
            () => teardownBuildingView(this),
            () => this._buildingRenderer?.destroy(),
            () => { this._buildingRenderer = null; },
            () => this._elapsedUnsubscribe?.(),
            () => { this._elapsedUnsubscribe = null; },
            () => this._callAgeUnsubscribe?.(),
            () => { this._callAgeUnsubscribe = null; },
            () => clearCausalWaterfallSubscriptions(this),
        ).dispose();
        if (this.panelEl) {
            this.panelEl.setAttribute('data-cut', '');
            this.panelEl.style.display = 'none';
            if (this.panelEl.dataset) delete this.panelEl.dataset.mode;
        }
        document.body.classList.remove('cv-panel-open');
        this.currentAgent = null;
        this._narrationAgentId = null;
        this._narrationEntries = [];
        this._currentBiographyIdentityKey = null;
        this._selectedBuilding = null;
        this._mode = null;
        this._listeners.dispose();

        // Unwrap the shell's token grid from the generated disclosure and move
        // all original shell sections back to their original parent/order BEFORE
        // removing the generated tablist / scrollable body wrappers so remounting
        // a new ActivityPanel finds the intact shell DOM.
        if (this._ledgerDetailsEl) {
            const grid = this.dom?.panelTokenGrid;
            if (grid && this._ledgerDetailsEl.parentNode) {
                this._ledgerDetailsEl.parentNode.insertBefore(grid, this._ledgerDetailsEl);
                grid.hidden = false;
            }
            this._ledgerDetailsEl.remove?.();
        }
        for (const { node, parent } of this._originalShellSections || []) {
            if (!node || !parent) continue;
            if (node.style) node.style.display = '';
            if (this._tabsEl && this._tabsEl.parentNode === parent) {
                parent.insertBefore(node, this._tabsEl);
            } else if (this._bodyEl && this._bodyEl.parentNode === parent) {
                parent.insertBefore(node, this._bodyEl);
            } else {
                parent.appendChild(node);
            }
        }
        this._originalShellSections = [];

        const ownedNodes = [
            this._pinStripEl,
            this._pinToggleBtn,
            this._openHobotnicaBtn,
            this._workingDirectoryRowEl,
            this._resumeRowEl,
            this._finalMessageSectionEl,
            this._statusElapsedEl,
            this._repoLineEl,
            this._detailFreshnessEl,
            this._callCardEl,
            this._tabsEl,
            this._bodyEl,
            this._contextTicksEl,
            this._promptPlanSectionEl,
            this._executionTreeSectionEl,
            this._causalWaterfallSectionEl,
            this._workingSetSectionEl,
            this._journeySectionEl,
            this._harborLogSectionEl,
            this._chronicleSectionEl,
            this._directorFeedSectionEl,
            this._narrationSectionEl,
            this._relationshipsSectionEl,
            this._messageEdgesSectionEl,
        ];
        for (const node of ownedNodes) node?.remove?.();
        this._causalWaterfallRows = [];
        this._causalWaterfallToolHistory = [];
        this._agentSections = [];
        this._pinnedDetails.clear();
        this._pinIdentities.clear();
        eventBus.emit(EVENTS.AGENTS_PINS_CHANGED, { pinnedAgentIds: [] });
        this._pinned.clear();
        this._mineAssay = null;
        this._forgeWorkload = null;
        this._latestVillageState = null;
        this._directorFeed = [];
        this._directorFeedIds.clear();
        this._dependencies = null;
        if (this._ownsToast) new DisposerRegistry('ActivityPanel').add(() => this.toast?.destroy?.()).dispose();
        if (this.dom?.panelMessages) {
            this.dom.panelMessages.style.display = '';
            const msgSection = this.dom.panelMessages.closest?.('[data-section]');
            if (msgSection) {
                msgSection.style.display = '';
                const firstChild = msgSection.firstElementChild || msgSection.children?.[0] || null;
                if (firstChild?.classList?.contains?.('activity-panel__section-title')) {
                    firstChild.style.display = '';
                }
            }
        }
        this._hasTranscriptMessages = false;
        this._hasMessageEdges = false;
        this.toast = null;
        this.dom = null;
        this._toolEls = null;
        this.panelEl = null;
        this.closeBtn = null;
        this._pinStripEl = null;
        this._pinToggleBtn = null;
        this._openHobotnicaBtn = null;
        this._onFocusExternal = null;
        this._workingDirectoryRowEl = null;
        this._workingDirectoryValueEl = null;
        this._workingDirectoryCopyBtn = null;
        this._resumeRowEl = null;
        this._resumeValueEl = null;
        this._resumeCopyBtn = null;
        this._finalMessageSectionEl = null;
        this._finalMessageTextEl = null;
        this._finalMessageNoteEl = null;
        this._finalMessageCopyBtn = null;
        this._journeySectionEl = null;
        this._journeyBodyEl = null;
        this._journeyWhyEl = null;
        this._journeyDetailsEl = null;
        this._journeyDetailsBodyEl = null;
        this._harborLogSectionEl = null;
        this._harborLogBodyEl = null;
        this._chronicleSectionEl = null;
        this._chronicleBodyEl = null;
        this._directorFeedSectionEl = null;
        this._narrationSectionEl = null;
        this._narrationBodyEl = null;
        this._directorFeedBodyEl = null;
        this._relationshipsSectionEl = null;
        this._relationshipsBodyEl = null;
        this._messageEdgesSectionEl = null;
        this._messageEdgesBodyEl = null;
        this._executionTreeSectionEl = null;
        this._executionTreeBodyEl = null;
        this._causalWaterfallSectionEl = null;
        this._causalWaterfallSummaryEl = null;
        this._causalWaterfallBodyEl = null;
        this._promptPlanSectionEl = null;
        this._promptPlanTitleEl = null;
        this._tabsEl = null;
        this._tabListEl = null;
        this._tabButtons = {};
        this._tabPanels = {};
        this._tabEmptyEls = {};
        this._bodyEl = null;
        this._ledgerDetailsEl = null;
        this._contextTicksEl = null;
        this._detailFreshnessEl = null;
        this._repoLineEl = null;
        this._repoLineSwatchEl = null;
        this._repoLineTextEl = null;
    }
}
