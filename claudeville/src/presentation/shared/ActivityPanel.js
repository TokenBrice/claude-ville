import { resolveObservation } from '../character-mode/ObservationCertainty.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { EVENTS } from '../../domain/events/eventNames.js';
import { normalizeCostSource, sessionCost, TokenUsage } from '../../domain/value-objects/TokenUsage.js';
import { AgentBiography } from '../../domain/value-objects/AgentBiography.js';
import { sessionDetailsService } from './SessionDetailsService.js';
import { isMobileProfile } from './ProfileMode.js';
import { SESSION_DETAIL_PANEL_REFRESH_INTERVAL } from '../../config/constants.js';
import { BUILDING_DEFS, normalizeBuildingType } from '../../config/buildings.js';
import { dialogueShape, dialogueSourceLabel } from '../../config/dialogue.js';
import { el, replaceChildren } from './DomSafe.js';
import { DisposerRegistry } from './DisposerRegistry.js';
import { publishReservedRect } from './ReservedRects.js';
import {
    collisionsForAgent,
    formatCdCommand,
    formatCompactionLabel,
    formatCost,
    costSourceTitle,
    formatElapsed,
    formatRelative,
    formatTokens,
    formatToolDetail,
    hashRows,
    safePromptDetail,
    shortenHomePath,
    subscribeElapsedText,
    truncateText,
    workingSetForAgent,
} from './Formatters.js';
import { emitAgentDeselected, emitAgentSelected } from './AgentSelection.js';
import { toolCategory } from '../../domain/services/ToolIdentity.js';
import { bucketForAgent, isActionableStatus, waitAnchor } from '../../domain/services/SignalLedger.js';
import { TurnState } from '../../domain/services/StatusResolver.js';
import { ATTENTION_PARTS } from './TopBar.js';
import { Toast } from './Toast.js';
import {
    agentStatusWord,
    currentToolPresentation,
    DEPARTED_WORD,
    pixelIcon,
    inspectableText,
    replaceDetailRows,
    detailFreshnessLabel,
    signalProvenance,
    mcpJobLabel,
    modelPresentation,
    statusPresentation,
    waitReasonLabel,
    toolHistoryNodes,
    toolHistorySignature,
} from './AgentPresentation.js';
import { normalizeRepoBranch } from './GitEventIdentity.js';
import { harborCommitCargo, normalizeHarborPanelEvent } from './HarborPanelEvents.js';
import { middleTruncate } from './HarborLedger.js';
import { repoDisplayName, repoProfile } from './RepoColor.js';
import { contextWindowLimitForModel } from './ModelVisualIdentity.js';
import { AvatarCanvas } from './AvatarCanvas.js';
import { annotateMendBrackets, buildExecutionTree, childProgressTitle, toolExitChip } from './ToolHistoryView.js';
import { buildBookOfLivesViewModel } from './BookOfLivesModel.js';
import { eventShapeSvgPath, eventShapeSvgViewBox } from './EventShapes.js';
import { narrativeFeedEntries } from '../character-mode/VillageDirector.js';
import { groupTodosByPhase } from '../character-mode/TaskboardBoardModel.js';
import { buildBuildingPanelModel } from './BuildingPanelModel.js';
import { BuildingPanelRenderer } from './BuildingPanelRenderer.js';
import { buildCausalWaterfall, causalTimestamp } from './WorkWaterfallModel.js';

const TOOL_EXIT_STYLE = {
    color: 'var(--cv-status-errored, #e06c5b)',
    fontSize: 'var(--fs-label)',
    whiteSpace: 'nowrap',
    flexShrink: '0',
    marginLeft: 'auto',
};

const PANEL_TOOL_LIMIT = 30;
export const PANEL_TOOL_VISIBLE = 6;
const PANEL_MESSAGE_LIMIT = 12;
export const PANEL_MESSAGE_VISIBLE = 3;
const PANEL_INTER_AGENT_MESSAGE_LIMIT = 5;
const PANEL_GIT_EVENT_LIMIT = 6;
const PANEL_RELATIONSHIP_LIMIT = 4;
// 4.5 — the bench shows four tiles; the rest of the observed set stays exact
// behind one overflow row.
const WORKING_SET_TILE_LIMIT = 4;
const DIRECTOR_FEED_LIMIT = 12;
export const PANEL_DIRECTOR_FEED_VISIBLE = 5;
const BUILDING_SIGNAL_REFRESH_INTERVAL = 5000;
const AGENT_REFRESH_INTERVAL = 200;
const JOURNEY_BREADCRUMB_LIMIT = 5;
const PIN_COMPARE_LIMIT = 2;
const NARRATION_ENTRY_LIMIT = 20;
export const PANEL_NARRATION_VISIBLE = 4;
const NARRATION_RETENTION_MS = 5 * 60_000;
const PINNED_AGENTS_STORAGE_KEY = 'claudeville.pinnedAgents';
export const ACTIVITY_TAB_STORAGE_KEY = 'claudeville.activityPanel.tab';
export const ACTIVITY_PANEL_TABS = Object.freeze(['live', 'work', 'life']);
const ACTIVITY_TAB_LABELS = Object.freeze({
    live: 'LIVE',
    work: 'WORK',
    life: 'LIFE',
});
const CONFIGURED_BUILDING_TYPES = new Set(BUILDING_DEFS.map(def => normalizeBuildingType(def.type)));
const BUILDING_PAYLOAD_STRING_LIMIT = 512;
const BUILDING_PAYLOAD_ARRAY_LIMIT = 3;
// VillageDirector `recentTools` keeps BuildingPanelModel's DIRECTOR_TOOL_LIMIT.
const BUILDING_PAYLOAD_TOOL_LIMIT = 4;
// A cached `building:mine-assay` / `building:forge-workload` reading.
const BUILDING_EVENT_READING_TTL_MS = 60_000;
const BUILDING_PAYLOAD_DEPTH_LIMIT = 3;
const BUILDING_PAYLOAD_NODE_LIMIT = 64;
const BUILDING_PAYLOAD_FIELD_LIMIT = 128;
const BUILDING_PAYLOAD_CHARACTER_LIMIT = 8192;
const BUILDING_PAYLOAD_SCAN_LIMIT = 512;
const BUILDING_PAYLOAD_ENTRY_LIMIT = 64;
const PROMPT_DETAIL_MAX_LENGTH = 200;

// 7.4 — header ghost buttons carry 8x8 art-pixel glyphs drawn at 2x (16px),
// so the chrome never falls back to a third typeface for ⧉ or a pin.
const PIN_ICON_PATH = 'M2 0h4v1H2zM3 1h2v2H3zM1 3h6v1H1zM3 4h2v2H3zM3 6h1v2H3z';
const COPY_ICON_PATH = 'M0 0h5v1H0zM0 1h1v4H0zM4 1h1v1H4zM1 4h1v1H1zM2 2h6v1H2zM2 3h1v5H2zM7 3h1v5H7zM3 7h4v1H3z';
function chromeIcon(pathData) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 8 8');
    svg.setAttribute('class', 'activity-panel__icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('shape-rendering', 'crispEdges');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', pathData);
    path.setAttribute('fill', 'currentColor');
    svg.appendChild(path);
    return svg;
}

const ROMAN_NUMERALS = Object.freeze([
    [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'],
    [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'],
    [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
]);

function romanNumeral(value) {
    const numerals = ROMAN_NUMERALS;
    let remaining = Math.max(1, Math.trunc(Number(value) || 1));
    let result = '';
    for (const [amount, glyph] of numerals) {
        while (remaining >= amount) {
            result += glyph;
            remaining -= amount;
        }
    }
    return result;
}

function closedTurnStamp(agent) {
    if (agent?.turnState !== TurnState.AWAITING_INPUT) return null;
    return JSON.stringify([agent.id, agent.turnStartedAt, agent.awaitingSince,
        agent.turnEndedAt, agent.turnCount, agent.lastSessionActivity]);
}

function departed(agent) {
    return Boolean(agent?.isDeparted || agent?.departedAt || agent?.sessionEndedAt);
}

function phaseHeading(phase, index) {
    return /^[IVXLCDM]+\.\s/i.test(phase)
        ? phase
        : `${romanNumeral(index)}. ${phase}`;
}

function promptPlanTodoNode(todo) {
    const status = String(todo?.status || 'pending').replace(/[^a-z0-9_-]/g, '-');
    return el('div', {
        className: ['activity-panel__todo', `activity-panel__todo--${status}`],
    }, [
        el('span', { className: 'activity-panel__todo-status', text: String(todo.status || 'pending').replace(/_/g, ' ') }),
        el('span', { className: 'activity-panel__todo-subject', text: todo.subject }),
    ]);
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

// W4.4 (§4.8) — crisp 1 px provenance marginalia glyph in the left gutter,
// drawn from the shared EventShapes silhouettes used by the thought layer.
function marginaliaGlyph(shapeId, title = '') {
    const shape = eventShapeSvgPath(shapeId) ? shapeId : 'read-page';
    const children = [];
    if (typeof document !== 'undefined' && typeof document.createElementNS === 'function') {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', eventShapeSvgViewBox(shape));
        svg.setAttribute('class', 'activity-panel__marginalia-svg');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('focusable', 'false');
        svg.setAttribute('shape-rendering', 'crispEdges');
        const path = document.createElementNS(ns, 'path');
        path.setAttribute('fill', 'currentColor');
        path.setAttribute('fill-rule', 'evenodd');
        path.setAttribute('d', eventShapeSvgPath(shape));
        svg.appendChild(path);
        children.push(svg);
    }
    return el('span', {
        className: ['activity-panel__marginalia', `activity-panel__marginalia--${shape}`],
        title: title || undefined,
        dataset: { marginalia: shape },
    }, children);
}

function narrationMarginaliaShape(entry) {
    if (entry?.kind === 'plan') return 'task-slip';
    return dialogueShape(entry?.kind) === 'chip' ? 'read-page' : 'message-scroll';
}

function sceneMarginaliaShape(kind) {
    return ({
        handoff: 'child-return',
        parade: 'release-crown',
        incident: 'incident-bracket',
        arrival: 'check',
        departure: 'stale-seal',
    })[kind] || 'read-page';
}

function chapterMarginaliaShape(kind) {
    return ({
        commit: 'anchor',
        push: 'anchor',
        errored: 'incident-bracket',
        waiting: 'needs-you',
        rate_limited: 'limit-gate',
        resolved: 'check',
        completed: 'check',
    })[kind] || 'read-page';
}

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

function hasOpenPopover(documentRef = globalThis.document) {
    for (const id of ['soundPanel', 'spendBreakdownPanel']) {
        const panel = documentRef?.getElementById?.(id);
        if (panel && !panel.hidden && panel.style?.display !== 'none') return true;
    }

    const popovers = documentRef?.querySelectorAll?.('[popover]') || [];
    return [...popovers].some(popover => {
        if (typeof popover.matches === 'function') {
            try {
                return popover.matches(':popover-open') === true;
            } catch {
                // Older engines do not know :popover-open; use the fallback state.
            }
        }
        return popover.hasAttribute?.('open') === true || popover.open === true;
    });
}

// `recentTools`, `working`, `updatedAt`, `agentId`, `reason` and `ts` are the
// VillageDirector building-signal schema (`counts`, `recentTools[]`), read by
// BuildingPanelModel.projectBuildingDirectorSignal.
const BUILDING_PAYLOAD_FIELDS = new Set([
    'active',
    'activeAgents',
    'activity',
    'agentId',
    'alert',
    'alerts',
    'count',
    'counts',
    'data',
    'detail',
    'error',
    'errorCount',
    'errored',
    'errors',
    'headline',
    'inbound',
    'incident',
    'incidents',
    'issue',
    'issues',
    'label',
    'lastWork',
    'line',
    'message',
    'name',
    'occupied',
    'path',
    'payload',
    'phase',
    'problem',
    'problems',
    'queue',
    'queueDepth',
    'queued',
    'queues',
    'reason',
    'recent',
    'recentTools',
    'recentWork',
    'recency',
    'recencyScore',
    'route',
    'routes',
    'score',
    'signal',
    'state',
    'status',
    'summary',
    'text',
    'tier',
    'title',
    'ts',
    'updatedAt',
    'waiting',
    'warning',
    'warnings',
    'work',
    'working',
]);
// The director keeps its newest tool events last: keep that tail.
const BUILDING_PAYLOAD_TAIL_FIELDS = new Set(['recentTools']);

const BEHAVIOR_STATE_LABELS = Object.freeze({
    blocked: 'Blocked',
    cooldown: 'Cooling down',
    performing: 'On site',
    roaming: 'Roaming',
    traveling: 'Traveling',
    wandering: 'Wandering',
});

const BEHAVIOR_PHASE_LABELS = Object.freeze({
    coordinating: 'Coordinating',
    editing: 'Editing',
    git: 'Git work',
    'quota/resource': 'Quota check',
    reading: 'Reading',
    researching: 'Researching',
    testing: 'Testing',
    waiting: 'Waiting',
    watching: 'Watching',
});

const AGENT_GOAL_LABELS = Object.freeze({
    'assist-parent': 'Assist parent',
    'complete-task': 'Complete task',
    'monitor-quota': 'Monitor quota',
    'recover-error': 'Recover error',
});

const PUSH_STATUS_LABELS = Object.freeze({
    cancelled: 'Push cancelled',
    canceled: 'Push cancelled',
    failed: 'Push failed',
    rejected: 'Push rejected',
});

const REASON_LABELS = Object.freeze({
    'quota/resource': 'Quota check',
    'quota-resource': 'Quota check',
});

const RELATIONSHIP_WARMTH_LABELS = Object.freeze({
    'hearth-warm': 'Hearth-warm',
    warm: 'Warm trail',
    cooling: 'Cooling trail',
    faint: 'Faint trail',
});

export function relationshipLoreLine(bond, now = Date.now()) {
    const commits = Number(bond?.sharedCommits) || 0;
    const commitLore = commits === 1 ? '1 shared commit' : `${commits} shared commits`;
    const showsWarmth = bond?.tier !== 'strangers';
    const warmthLore = showsWarmth
        ? RELATIONSHIP_WARMTH_LABELS[bond?.warmth] || 'Faint trail'
        : '';
    const ago = formatRelative(Number(bond?.lastInteractionAt), now);
    return [warmthLore, commitLore, ago ? `crossed paths ${ago}` : 'no meeting recorded']
        .filter(Boolean)
        .join(' · ');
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
        this._narrationAgentId = null;
        this._narrationEntries = [];
        this._mode = null;
        this._heroAvatar = null;
        this._heroPortraitEl = null;
        this._selectedBuilding = null;
        // Building Sheet: the latest event-pushed readings (fallbacks for the
        // renderer snapshot and the App getters) and one pending refresh frame.
        this._mineAssay = null;
        this._forgeWorkload = null;
        this._latestVillageState = null;
        this._buildingRefreshFrame = null;
        this._buildingRefreshGeneration = 0;
        this.toast = toast || new Toast();
        this._ownsToast = !toast;
        this._buildingSignalByType = new Map();
        this._villageDirectorByType = new Map();
        this._agentRefreshTimer = null;
        this._agentRefreshAt = -Infinity;
        this._agentInfoPending = false;
        this._executionMemberIds = new Set();
        this._waterfallChildren = [];
        this._pollTimer = null;
        this._buildingPollTimer = null;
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
        this._chronicleSectionEl = null;
        this._chronicleBodyEl = null;
        this._chronicleFetchSeq = 0;
        this._currentBiographyIdentityKey = null;
        this._detailFetchSeq = 0;
        this._directorFeedSectionEl = null;
        this._narrationSectionEl = null;
        this._narrationBodyEl = null;
        this._directorFeedBodyEl = null;
        this._directorFeed = [];
        this._directorFeedIds = new Set();
        this._relationshipsSectionEl = null;
        this._relationshipsBodyEl = null;
        this._messageEdgesSectionEl = null;
        this._hasTranscriptMessages = false;
        this._hasMessageEdges = false;
        this._messageEdgesBodyEl = null;
        this._executionTreeSectionEl = null;
        this._executionTreeBodyEl = null;
        this._causalWaterfallSectionEl = null;
        this._causalWaterfallSummaryEl = null;
        this._causalWaterfallBodyEl = null;
        this._causalWaterfallRows = [];
        this._causalWaterfallToolHistory = [];
        this._causalWaterfallElapsedUnsubscribers = [];
        this._promptPlanSectionEl = null;
        this._promptPlanTitleEl = null;
        this._promptPlanBodyEl = null;
        this._tabsEl = null;
        this._tabListEl = null;
        this._tabButtons = {};
        this._tabPanels = {};
        this._tabEmptyEls = {};
        this._bodyEl = null;
        this._ledgerDetailsEl = null;
        this._contextTicksEl = null;
        this._activeTab = this._loadActiveTab();
        this._pinStripEl = null;
        this._pinToggleBtn = null;
        this._openHobotnicaBtn = null;
        this._pinFetchSeq = 0;
        const rendererPinnedIds = this._getRenderer()?.getPinnedAgentIds?.() || [];
        this._pinned = new Set(rendererPinnedIds.length ? rendererPinnedIds : this._loadPinnedAgentIds());
        this._pinnedDetails = new Map();
        this._pinIdentities = new Map();
        this._pinCompareDirty = true;
        this._agentSections = [];
        this._viewMode = document.getElementById('dashboardMode')?.style.display === '' ? 'dashboard' : 'character';
        this._workingDirectoryRowEl = null;
        this._workingDirectoryValueEl = null;
        this._workingDirectoryCopyBtn = null;
        this._finalMessage = null;
        this._finalMessageStamp = null;
        this._detailTurns = new WeakMap();
        this._heldDepartedId = null;
        this._heldDepartedAt = null;
        this._resumeCommand = null;
        this._originalShellSections = [...(this.panelEl?.querySelectorAll?.('[data-section]') || [])]
            .filter(node => node?.parentNode)
            .map(node => ({ node, parent: node.parentNode }));
        this._ensurePinCompare();
        this._ensureOpenExternalAction();
        this._ensureWorkingDirectoryAction();
        this._ensureResumeAction();
        this._ensureTabFolio();
        this._ensureCostLedgerDisclosure();
        this._mountExistingSections();
        this._ensureFinalMessageSection();
        this._ensurePromptPlanSection();
        this._ensureExecutionTreeSection();
        this._ensureCausalWaterfallSection();
        // 4.5 — the bench section was declared in SECTION_ORDER and built by
        // _ensureWorkingSetSection, but never mounted: the working set has been
        // invisible in the panel. Mount it beside the other agent sections.
        this._ensureWorkingSetSection();
        this._ensureJourneySection();
        this._ensureNarrationSection();
        this._ensureHarborLogSection();
        this._ensureChronicleSection();
        this._ensureDirectorFeedSection();
        this._ensureRelationshipsSection();
        this._ensureMessageEdgesSection();
        this._applyActiveTab();
        // Sections that belong to agent mode and must be hidden when a building is selected.
        for (const node of this.panelEl?.querySelectorAll('.activity-panel__meta, .activity-panel__section') || []) {
            this._registerAgentSection(node);
        }
        // Building-mode content container is created on demand and inserted after the header.
        this._buildingContentEl = null;
        this._buildingRenderer = new BuildingPanelRenderer({ getWorld: () => this._getWorld() });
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
        eventBus.emit(EVENTS.AGENTS_PINS_CHANGED, {
            pinnedAgentIds: [...this._pinned].slice(0, PIN_COMPARE_LIMIT),
        });
    }

    _bind() {
        this._onCloseClick = () => this.hide();
        this._onPinToggleClick = () => {
            if (this._mode === 'agent' && this.currentAgent) {
                this._togglePinnedAgent(this.currentAgent);
            }
        };
        this._onOpenHobotnicaClick = () => {
            if (this._mode === 'agent' && this.currentAgent?.hobotnica?.threadId) {
                this._onFocusExternal?.(this.currentAgent);
            }
        };
        this._onWorkingDirectoryCopyClick = () => this._copyWorkingDirectory();
        this._onResumeCopyClick = () => this._copyText(this._resumeCommand, 'resume command');
        this._onFinalMessageCopyClick = () => this._copyText(this._finalMessage?.text, 'final message');
        this._onPinStripClick = (event) => {
            const cell = event.target?.closest?.('.activity-panel__pin-cell');
            const id = cell?.dataset?.agentId;
            if (!id || !this._pinStripEl?.contains(cell)) return;
            const agent = this._getWorld()?.agents?.get?.(id);
            if (agent) emitAgentSelected(agent);
        };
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
                popoverOpen: hasOpenPopover(document),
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
            this._scheduleBuildingRefresh();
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
                this._refreshPinCompare({ fetch: true });
            }
            if (this._mode === 'agent' && agent?.id && agent.id === this.currentAgent?.id) {
                // Keep every dialogue entry and retire a stale answer even during a burst.
                this._ingestNarration(agent);
                if (this._finalMessage) this._renderClosedTurn(agent);
            }
            this._requestAgentRefresh(agent);
        };
        this._onAgentRemoved = (agent) => {
            this._scheduleBuildingRefresh();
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
            if (this._pinned.has(fromId)) {
                const nextPinned = new Set();
                for (const id of this._pinned) {
                    nextPinned.add(id === fromId ? toId : id);
                }
                this._pinned = nextPinned;
                this._pinnedDetails.delete(fromId);
                this._pinIdentities.delete(fromId);
                this._persistPinnedAgentIds();
                eventBus.emit(EVENTS.AGENTS_PINS_CHANGED, {
                    pinnedAgentIds: [...this._pinned].slice(0, PIN_COMPARE_LIMIT),
                });
                this._refreshPinCompare({ fetch: true });
            }
            if (agent && this.currentAgent?.id === fromId) {
                if (this._mode === 'agent') {
                    this._heldDepartedId = null;
                    this.show(agent);
                } else {
                    this.currentAgent = agent;
                }
            }
        };
        this._onBuildingSelected = (building) => {
            if (building) this.showBuilding(building);
        };
        this._onBuildingDeselected = () => {
            if (this._mode === 'building') this.hide();
        };
        this._onBuildingPresence = () => this._scheduleBuildingRefresh();
        this._onBuildingSignal = (payload) => {
            this._cacheBuildingPayload(payload, this._buildingSignalByType);
            this._scheduleBuildingRefresh();
        };
        // Each building reading refreshes only the building that shows it.
        // Event readings carry their arrival time: a fresh snapshot reading
        // wins, and a cached one expires after BUILDING_EVENT_READING_TTL_MS.
        this._onMineAssay = (assay) => {
            this._mineAssay = assay && typeof assay === 'object' ? { value: assay, observedAt: Date.now() } : null;
            if (this._selectedBuildingType() === 'mine') this._scheduleBuildingRefresh();
        };
        this._onForgeWorkload = (workload) => {
            this._forgeWorkload = workload && typeof workload === 'object' ? { value: workload, observedAt: Date.now() } : null;
            if (this._selectedBuildingType() === 'forge') this._scheduleBuildingRefresh();
        };
        this._onVillageState = (state) => {
            this._latestVillageState = state && typeof state === 'object' ? state : null;
            if (this._selectedBuildingType() === 'watchtower') this._scheduleBuildingRefresh();
        };
        this._onAgentRoster = (agent) => {
            if (agent?.id && agent.id === this._heldDepartedId && agent.id === this.currentAgent?.id) {
                this._onAgentUpdated(agent);
            } else {
                this._scheduleBuildingRefresh();
                this._requestAgentRefresh(agent);
            }
        };
        this._onVillageDirector = (payload) => {
            this._cacheVillageDirectorPayload(payload);
            // #47 — fold the snapshot's narrative scenes into the bounded feed
            // regardless of mode, so the chronicle ribbon carries history once
            // an agent is opened.
            this._accumulateDirectorFeed(payload);
            if (this._mode === 'agent') {
                this._renderDirectorFeed();
            }
            this._scheduleBuildingRefresh();
        };
        this._onMoodChanged = ({ agent } = {}) => {
            if (agent?.id && this._pinned.has(agent.id)) this._refreshPinCompare();
            if (this._mode === 'agent' && !this._heldDepartedId && this.currentAgent && agent?.id === this.currentAgent.id) {
                this.currentAgent = agent;
                this._updateInfo(agent);
            }
        };
        this._onBiographyUpdated = ({ identityKey, biography } = {}) => {
            if (this._mode !== 'agent' || !this.currentAgent) return;
            if (identityKey !== this._biographyIdentityKey(this.currentAgent)) return;
            this._renderChronicleBody(biography);
        };
        this._onAffinityChanged = ({ affinity } = {}) => {
            if (this._mode !== 'agent' || !this.currentAgent) return;
            const identityKey = this._biographyIdentityKey(this.currentAgent);
            if (!affinity || affinity.involves?.(identityKey)) this._renderRelationships(this.currentAgent);
        };
        this._onAffinityReady = ({ service } = {}) => {
            if (this._mode !== 'agent' || !this.currentAgent) return;
            if (service && service !== this._getAffinityService()) return;
            this._renderRelationships(this.currentAgent);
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
        this._listeners.listen(this._pinStripEl, 'click', this._onPinStripClick);
        this._listeners.listen(this._pinToggleBtn, 'click', this._onPinToggleClick);
        this._listeners.listen(this._openHobotnicaBtn, 'click', this._onOpenHobotnicaClick);
        this._listeners.listen(this._workingDirectoryCopyBtn, 'click', this._onWorkingDirectoryCopyClick);
        this._listeners.listen(this._resumeCopyBtn, 'click', this._onResumeCopyClick);
        this._listeners.listen(this._finalMessageCopyBtn, 'click', this._onFinalMessageCopyClick);
        this._listeners.listen(document, 'click', this._onInteractionClick, true);
        this._listeners.listen(document, 'keydown', this._onInteractionKeydown, true);
        this._listeners.add(eventBus.on(EVENTS.AGENT_SELECTED, this._onAgentSelected));
        // #9 — a ship departing or docking changes the Harbor Log's labels
        // without touching the agent's events.
        this._onHarborUpdated = () => {
            if (this._mode === 'agent' && this.currentAgent) this._updateHarborLog(this.currentAgent);
            const type = this._selectedBuildingType();
            if (type === 'harbor' || type === 'watchtower') this._scheduleBuildingRefresh();
        };
        this._listeners.add(eventBus.on(EVENTS.HARBOR_UPDATED, this._onHarborUpdated));
        eventBus.on(EVENTS.AGENT_DESELECTED, this._onAgentDeselected);
        this._listeners.add(() => {
            eventBus.off(EVENTS.AGENT_DESELECTED, this._onAgentDeselected);
        });
        this._listeners.add(eventBus.on(EVENTS.AGENT_UPDATED, this._onAgentUpdated));
        this._listeners.add(eventBus.on(EVENTS.AGENT_REMOVED, this._onAgentRemoved));
        this._listeners.add(eventBus.on(EVENTS.AGENT_SUPERSEDED, this._onAgentSuperseded));
        this._listeners.add(eventBus.on(EVENTS.BUILDING_SELECTED, this._onBuildingSelected));
        this._listeners.add(eventBus.on(EVENTS.BUILDING_DESELECTED, this._onBuildingDeselected));
        this._listeners.add(eventBus.on(EVENTS.BUILDING_ACTIVE_AGENTS, this._onBuildingPresence));
        this._listeners.add(eventBus.on(EVENTS.VILLAGE_BUILDING_SIGNAL, this._onBuildingSignal));
        this._listeners.add(eventBus.on(EVENTS.VILLAGE_DIRECTOR, this._onVillageDirector));
        this._listeners.add(eventBus.on(EVENTS.BUILDING_MINE_ASSAY, this._onMineAssay));
        this._listeners.add(eventBus.on(EVENTS.BUILDING_FORGE_WORKLOAD, this._onForgeWorkload));
        this._listeners.add(eventBus.on(EVENTS.VILLAGE_STATE, this._onVillageState));
        this._listeners.add(eventBus.on(EVENTS.AGENT_ADDED, this._onAgentRoster));
        this._listeners.add(eventBus.on(EVENTS.MOOD_CHANGED, this._onMoodChanged));
        this._listeners.add(eventBus.on(EVENTS.BIOGRAPHY_UPDATED, this._onBiographyUpdated));
        this._listeners.add(eventBus.on(EVENTS.AFFINITY_CHANGED, this._onAffinityChanged));
        this._listeners.add(eventBus.on(EVENTS.AFFINITY_READY, this._onAffinityReady));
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
        this._updateExecutionViews(agent);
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
                    return !this.dom?.panelNoUsage || this.dom.panelNoUsage.style?.display === 'none';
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

    _loadPinnedAgentIds() {
        try {
            const parsed = JSON.parse(globalThis.localStorage?.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]');
            if (!Array.isArray(parsed)) return [];
            return parsed
                .map(id => String(id || '').trim())
                .filter(Boolean)
                .slice(0, PIN_COMPARE_LIMIT);
        } catch {
            return [];
        }
    }

    _persistPinnedAgentIds() {
        try {
            globalThis.localStorage?.setItem(PINNED_AGENTS_STORAGE_KEY, JSON.stringify([...this._pinned].slice(0, PIN_COMPARE_LIMIT)));
        } catch { /* ignore */ }
    }

    _ensurePinCompare() {
        if (this._pinStripEl && this._pinToggleBtn) return;
        const header = this.panelEl?.querySelector('.activity-panel__header');
        if (!this._pinStripEl) {
            const strip = el('div', {
                className: 'activity-panel__pin-strip',
                style: { display: 'none' },
            });
            if (header) this.panelEl.insertBefore(strip, header);
            else this.panelEl?.appendChild(strip);
            this._pinStripEl = strip;
        }
        if (!this._pinToggleBtn && this.closeBtn?.parentNode) {
            const button = el('button', {
                className: ['activity-panel__icon-btn', 'activity-panel__pin-toggle'],
                title: 'Pin agent for comparison',
                ariaLabel: 'Pin agent for comparison',
                style: { display: 'none' },
            }, [chromeIcon(PIN_ICON_PATH)]);
            button.type = 'button';
            button.setAttribute('aria-pressed', 'false');
            this.closeBtn.parentNode.insertBefore(button, this.closeBtn);
            this._pinToggleBtn = button;
        }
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
        const visible = this._mode === 'agent' && Boolean(agent?.hobotnica?.threadId);
        this._openHobotnicaBtn.style.display = visible ? '' : 'none';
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

    // The provider's own way back into this session, under Workdir. The detail
    // carries it; a session no CLI can resume shows no row.
    _ensureResumeAction() {
        if (this._resumeRowEl || !this._workingDirectoryRowEl) return;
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
            el('span', { className: 'activity-panel__label', text: 'Resume' }),
            value,
            button,
        ]);
        this._workingDirectoryRowEl.after?.(row);
        this._resumeRowEl = row;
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
            this._resumeRowEl.style.display = command ? '' : 'none';
            this._resumeValueEl.textContent = command || '';
            this._resumeValueEl.title = command || '';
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

    _togglePinnedAgent(agent) {
        if (!agent?.id) return;
        if (this._pinned.has(agent.id)) {
            this._pinned.delete(agent.id);
            this._pinnedDetails.delete(agent.id);
        } else {
            while (this._pinned.size >= PIN_COMPARE_LIMIT) {
                const [oldest] = this._pinned;
                this._pinned.delete(oldest);
                this._pinnedDetails.delete(oldest);
            }
            this._pinned.add(agent.id);
        }
        this._persistPinnedAgentIds();
        eventBus.emit(EVENTS.AGENTS_PINS_CHANGED, {
            pinnedAgentIds: [...this._pinned].slice(0, PIN_COMPARE_LIMIT),
        });
        this._refreshPinCompare({ fetch: true });
        if (this._mode !== null) this._updatePinToggle(agent);
    }

    _updatePinToggle(agent) {
        if (!this._pinToggleBtn) return;
        if (this._mode !== 'agent' || !agent?.id) {
            this._pinToggleBtn.style.display = 'none';
            this._pinToggleBtn.setAttribute('aria-pressed', 'false');
            return;
        }
        const pinned = this._pinned.has(agent.id);
        this._pinToggleBtn.style.display = '';
        this._pinToggleBtn.classList.toggle('activity-panel__pin-toggle--active', pinned);
        this._pinToggleBtn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
        const label = pinned
            ? 'Pinned: remove agent from comparison'
            : 'Pin agent for comparison';
        this._pinToggleBtn.title = label;
        this._pinToggleBtn.setAttribute('aria-label', label);
    }

    _refreshPinCompare({ fetch = false } = {}) {
        if (this._destroyed) return;
        const world = this._getWorld();
        let identityChanged = false;
        for (const [id, key] of this._pinIdentities) {
            const agent = this._pinned.has(id) ? world?.agents?.get?.(id) : null;
            if (!agent || sessionDetailsService.getSessionDetailKey(agent) !== key) {
                this._pinIdentities.delete(id);
                this._pinnedDetails.delete(id);
                identityChanged = true;
            }
        }
        for (const id of this._pinned) {
            const agent = world?.agents?.get?.(id);
            if (agent && !this._pinIdentities.has(id)) {
                this._pinIdentities.set(id, sessionDetailsService.getSessionDetailKey(agent));
                identityChanged = true;
            }
        }
        if (identityChanged) this._pinFetchSeq++;
        this._pinCompareDirty = true;
        if (this._mode === null) return;
        this._renderPinCompare();
        if (fetch) this._fetchPinnedDetails();
    }

    _pinDetailsSignature() {
        const world = this._getWorld();
        return JSON.stringify([...this._pinned].map(id => {
            const agent = world?.agents?.get?.(id);
            return [id, agent ? sessionDetailsService.getSessionDetailKey(agent) : null];
        }));
    }

    async _fetchPinnedDetails() {
        if (this._destroyed) return;
        if (this._mode === null || document.hidden) {
            this._pinCompareDirty = true;
            return;
        }
        const seq = ++this._pinFetchSeq;
        const signature = this._pinDetailsSignature();
        const pinnedAgents = [...this._pinned]
            .map(id => this._getWorld()?.agents?.get?.(id))
            .filter(agent => agent && !departed(agent) && agent.id !== this._heldDepartedId);
        if (!pinnedAgents.length) {
            this._renderPinCompare();
            return;
        }
        try {
            const details = await sessionDetailsService.fetchSessionDetailsBatch(pinnedAgents);
            if (this._destroyed || seq !== this._pinFetchSeq || signature !== this._pinDetailsSignature()) return;
            if (this._mode === null) {
                this._pinCompareDirty = true;
                return;
            }
            for (const [agentId, detail] of details) {
                if (this._pinned.has(agentId) && detail) this._pinnedDetails.set(agentId, detail);
            }
            this._renderPinCompare();
        } catch {
            if (!this._destroyed && seq === this._pinFetchSeq && signature === this._pinDetailsSignature()) {
                if (this._mode === null) this._pinCompareDirty = true;
                else this._renderPinCompare();
            }
        }
    }

    _renderPinCompare() {
        if (this._destroyed) return;
        if (this._mode === null) {
            this._pinCompareDirty = true;
            return;
        }
        this._pinCompareDirty = false;
        if (!this._pinStripEl) return;
        const ids = [...this._pinned].slice(0, PIN_COMPARE_LIMIT);
        if (!ids.length) {
            this._pinStripEl.style.display = 'none';
            replaceChildren(this._pinStripEl, []);
            this._renderSignatures.pins = '';
            return;
        }

        const world = this._getWorld();
        const rows = ids.map(id => {
            const agent = world?.agents?.get?.(id) || null;
            const detail = this._pinnedDetails.get(id) || null;
            const tool = currentToolPresentation(agent);
            const status = agent ? { ...statusPresentation(agent.status), label: agentStatusWord(agent) } : null;
            const tokenUsage = this._tokenUsageForPin(agent, detail);
            const maxContext = tokenUsage.contextWindowMax || contextWindowLimitForModel(agent?.model, agent?.provider);
            const contextPct = maxContext ? Math.min(100, (tokenUsage.contextWindow / maxContext) * 100) : 0;
            const cost = sessionCost(agent, tokenUsage);
            // The live tool, or the pending one while it waits on the user;
            // none renders no icon (never a `?`).
            const pinTool = agent
                ? (agent.currentTool || (agent.status === 'waiting_on_user' ? agent.pendingTool : '') || '')
                : '';
            return {
                id,
                agent,
                status,
                tool,
                pinTool,
                contextPct,
                cost,
            };
        });

        const signature = hashRows(rows, [
            row => row.id,
            row => row.agent?.name || '',
            row => row.agent?.status || '',
            row => row.pinTool,
            row => row.tool?.icon || '',
            row => row.tool?.name || '',
            row => Math.round(row.contextPct),
            row => row.cost.usd == null ? 'null' : Number(row.cost.usd).toFixed(6),
            row => row.cost.source || 'estimate',
            row => row.cost.unknownModel,
        ]);
        this._pinStripEl.style.display = '';
        if (signature === this._renderSignatures.pins) return;
        this._renderSignatures.pins = signature;
        replaceChildren(this._pinStripEl, rows.map(row => this._pinCell(row)));
    }

    _tokenUsageForPin(agent, detail) {
        return TokenUsage.normalize(
            detail?.tokenUsage
            || detail?.tokens
            || detail?.usage
            || agent?.tokens
            || null
        );
    }

    _pinCell(row) {
        if (!row.agent) {
            return el('div', {
                className: ['activity-panel__pin-cell', 'activity-panel__pin-cell--missing'],
                title: 'Pinned agent is not loaded',
            }, [
                el('span', { className: 'activity-panel__pin-dot' }),
                el('span', { className: 'activity-panel__pin-name', text: '-' }),
                el('span', { className: 'activity-panel__pin-tool', text: '-' }),
            ]);
        }
        const pct = Math.max(0, Math.min(100, row.contextPct));
        const statusColor = row.status?.color || '#8b8b9e';
        const estimated = row.cost.source !== 'provider';
        const toolName = row.pinTool ? (row.tool?.name || row.pinTool) : '';
        const name = row.agent.name || row.agent.displayName || row.id;
        const costUnavailable = row.cost.usd == null;
        const showDefaultRate = !costUnavailable && row.cost.unknownModel === true;
        const costText = costUnavailable
            ? 'Cost unavailable'
            : `${estimated ? '~' : ''}${formatCost(row.cost.usd)}${row.cost.availability === 'partial' ? ' · partial' : ''}`;
        // A button: a pinned villager opens from any panel mode. The raw name
        // ellipsizes in CSS at the cell's real width; the tool is a 16px
        // pixel icon of its category (none when idle); the status pip is a
        // flat square.
        const cell = el('button', {
            className: 'activity-panel__pin-cell',
            title: name,
            ariaLabel: [
                `Select ${name}`,
                row.status?.label || '',
                toolName,
                row.cost.usd == null ? 'cost unavailable' : `cost ${costText}`,
            ].filter(Boolean).join(' · '),
        }, [
            el('span', {
                className: 'activity-panel__pin-dot',
                style: { background: statusColor },
            }),
            el('span', { className: 'activity-panel__pin-name', text: name }),
            el('span', { className: 'activity-panel__pin-tool', title: toolName || null }, [
                row.pinTool ? pixelIcon(toolCategory(row.pinTool)) : null,
            ]),
            el('span', {
                className: 'activity-panel__pin-cost',
                title: costSourceTitle(row.cost),
            }, [
                costText,
                showDefaultRate ? ' ' : null,
                showDefaultRate ? el('span', { className: 'activity-panel__cost-source', text: 'default rate' }) : null,
            ]),
            el('span', { className: 'activity-panel__pin-context' }, [
                el('span', {
                    className: 'activity-panel__pin-context-fill',
                    style: { width: `${pct}%` },
                }),
            ]),
        ]);
        cell.type = 'button';
        // Clicks reach `_onPinStripClick`, one listener on the strip.
        cell.dataset.agentId = String(row.id);
        return cell;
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
            this._stopBuildingPolling();
            this._teardownBuildingView();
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
        this._revealPanel();
        this.panelEl.scrollTop = 0;
        if (this._bodyEl) this._bodyEl.scrollTop = 0;
        document.body.classList.add('cv-panel-open');
        this._startPanelKeyboardHandling();
        this._mountHeroPortrait(agent);
        this._updateInfo(agent);
        this._updateCurrentTool(agent);
        this._updatePromptPlan(agent);
        if (held || departed(agent)) this._holdDepartedRecord(agent);
        else this._updateExecutionViews(agent);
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
        // Another building: its sections, handles and pending frame go first.
        if (this._mode === 'building' && this._buildingKey(this._selectedBuilding) !== this._buildingKey(building)) {
            this._cancelBuildingRefresh();
            this._buildingRenderer?.clear();
        }
        this._mode = 'building';
        this._selectedBuilding = building;
        if (this.panelEl?.dataset) this.panelEl.dataset.mode = 'building';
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
        this._updateWorkingDirectory(null);
        this._renderClosedTurn(null);
        this._refreshPinCompare({ fetch: this._pinCompareDirty });
        this._ensureBuildingContentEl();
        this._revealPanel();
        this.panelEl.scrollTop = 0;
        if (this._bodyEl) this._bodyEl.scrollTop = 0;
        document.body.classList.add('cv-panel-open');
        this._startPanelKeyboardHandling();
        // A hidden tab defers the first paint to the visibility resume
        // (`_syncPollingForVisibility`), which paints the selected building.
        if (!document.hidden) this._renderBuildingView();
        this._startBuildingPolling();
    }

    _close({ origin = 'panel' } = {}) {
        if (this._destroyed) return;
        this._cancelAgentRefresh();
        if (origin !== 'mode') this._heldDepartedId = null;
        this._clearCausalWaterfallSubscriptions();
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
            this._updateWorkingDirectory(retainedAgent);
            if (wasBuilding) this._teardownBuildingView();
            if (this._mode === null && this.panelEl?.dataset) delete this.panelEl.dataset.mode;
        });
        // The building's handles and pending frame stop with the panel, not
        // after its exit has played.
        if (wasBuilding) {
            this._cancelBuildingRefresh();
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
            this._stopBuildingPolling();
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

    // `· 13s` after the status label: time in state, painted on open and on
    // UI-13 — the selected villager left the World: its record stays open,
    // read-only, until the operator closes it or selects another.
    _holdDepartedRecord(agent) {
        if (this._heldDepartedId !== agent.id) {
            this._heldDepartedAt = Number(agent.departedAt || agent.sessionEndedAt) || Date.now();
        }
        this._heldDepartedId = agent.id;
        this._stopPolling();
        this._detailFetchSeq++;
        this._clearCausalWaterfallSubscriptions();
        if (this._mode !== 'agent') return;
        this._updateCallCard(null);
        this._cancelAgentRefresh();
        this._updateExecutionViews(agent);
        this.dom.panelAgentStatus.textContent = DEPARTED_WORD;
        this._statusElapsedEl.textContent = this._statusAgeText();
        if (this._detailFreshnessEl) {
            this._detailFreshnessEl.textContent = `${DEPARTED_WORD} · this record no longer updates`;
            this._detailFreshnessEl.hidden = false;
        }
    }

    // the shared 1 Hz tick; blank while the signal is stale.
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
        return this._titleize(type);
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

    _updateCurrentTool(agent) {
        const container = this.dom.panelCurrentTool;
        const iconEl = this._toolEls.icon;
        const nameEl = this._toolEls.name;
        const inputEl = this._toolEls.input;
        const tool = currentToolPresentation(agent);

        container.closest('[data-section]')?.style.setProperty('display', tool.isIdle ? 'none' : '');
        container.classList.toggle('activity-panel__current-tool--idle', tool.isIdle);
        iconEl.replaceChildren(pixelIcon(toolCategory(agent.currentTool)));
        nameEl.textContent = tool.name;
        replaceDetailRows(inputEl, tool.detail ? [inspectableText(tool.detail, { summary: formatToolDetail(tool.detail, { max: 45 }), key: 'current-tool' })] : []);
    }

    _ensureExecutionTreeSection() {
        if (this._executionTreeSectionEl && this._executionTreeBodyEl) return;
        const body = el('div', { className: 'activity-panel__execution-tree' });
        const section = el('div', {
            className: 'activity-panel__section',
            style: { display: 'none' },
        }, [
            el('div', { className: 'activity-panel__section-title', text: 'Execution tree' }),
            body,
        ]);
        this._mountSection('execution-tree', section);
        this._executionTreeSectionEl = section;
        this._executionTreeBodyEl = body;
        this._registerAgentSection(section);
    }

    _executionTreeNode(node) {
        if (!node || typeof node !== 'object') return null;
        const kind = String(node.kind || node.type || 'node')
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '-');
        if (kind === 'task') {
            return el('div', {
                className: ['activity-panel__execution-node', 'activity-panel__execution-node--task'],
            }, [
                el('span', {
                    className: `activity-panel__execution-status activity-panel__execution-status--${String(node.status || 'unknown')}`,
                    text: String(node.status || 'unknown').replace(/_/g, ' ').toUpperCase(),
                }),
                el('span', {
                    className: 'activity-panel__execution-label',
                    text: String(node.subject || node.label || 'Untitled task'),
                }),
            ]);
        }

        const children = Array.isArray(node.children)
            ? node.children.map(child => this._executionTreeNode(child)).filter(Boolean)
            : [];
        const label = String(node.label || node.name || node.id || 'Execution node');
        const status = kind === 'subagent' ? String(node.status || 'unknown') : '';
        const heading = kind === 'workflow'
            ? `WORKFLOW · ${label}`
            : [status.replace(/_/g, ' ').toUpperCase(), mcpJobLabel(node), label].filter(Boolean).join(' · ');
        return el('div', {
            className: [
                'activity-panel__execution-node',
                `activity-panel__execution-node--${kind || 'node'}`,
            ],
        }, [
            el('div', { className: 'activity-panel__execution-heading', text: heading }),
            children.length
                ? el('div', { className: 'activity-panel__execution-children' }, children)
                : null,
        ]);
    }

    _updateExecutionViews(agent) {
        if (!this._executionTreeSectionEl && !this._causalWaterfallSectionEl) return;
        const id = String(agent.id);
        const childrenByParent = new Map();
        const indexChild = (parent, child) => {
            if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
            childrenByParent.get(parent).push(child);
        };
        this._executionMemberIds.clear();
        for (const child of this._getWorld()?.agents?.values?.() || []) {
            if (!child || String(child.id) === id) continue;
            const parent = String(child.parentSessionId || '');
            const root = String(child.rootSessionId || parent);
            if (parent !== id && root !== id) continue;
            // Remember membership so reparenting also invalidates the old lead.
            this._executionMemberIds.add(child.id);
            if (parent) indexChild(parent, child);
            if (root && root !== parent) indexChild(root, child);
        }
        // The tree resolves rootSessionId in roster order. Detail polls can
        // reuse the direct children until a roster or agent event refreshes them.
        const crew = childrenByParent.get(id) || [];
        this._waterfallChildren = crew.filter(child => String(child.parentSessionId || '') === id);
        this._updateExecutionTree(agent, crew);
        this._updateCausalWaterfall(agent);
    }

    _updateExecutionTree(agent, crew) {
        if (!this._executionTreeSectionEl || !this._executionTreeBodyEl || !agent) return;
        const tree = buildExecutionTree(agent, crew);

        const signature = tree.hasChildren ? JSON.stringify([tree.progress, tree.children]) : '';
        if (signature === this._renderSignatures.executionTree) return;
        this._renderSignatures.executionTree = signature;
        if (!tree.hasChildren) {
            this._executionTreeSectionEl.style.display = 'none';
            if (this._executionTreeBodyEl.childNodes.length) replaceChildren(this._executionTreeBodyEl, []);
            return;
        }

        this._executionTreeSectionEl.style.display = '';
        const progress = tree.progress || { done: 0, total: 0, source: 'inferred', unknown: 0 };
        const source = progress.source === 'exact' ? 'EXACT' : 'INFERRED';
        const summary = el('div', { className: 'activity-panel__execution-summary' }, [
            el('span', {
                className: 'activity-panel__execution-progress',
                text: `${Number(progress.done) || 0}/${Number(progress.total) || 0} children done${progress.failed ? ` · ${progress.failed} failed` : ''}`,
            }),
            el('span', {
                className: [
                    'activity-panel__execution-provenance',
                    `activity-panel__execution-provenance--${progress.source === 'exact' ? 'exact' : 'inferred'}`,
                ],
                text: source,
                title: childProgressTitle(progress),
            }),
        ]);
        const nodes = tree.kind === 'counts'
            ? []
            : tree.children.map(child => this._executionTreeNode(child)).filter(Boolean);
        replaceChildren(this._executionTreeBodyEl, [summary, ...nodes]);
    }

    _ensureCausalWaterfallSection() {
        if (this._causalWaterfallSectionEl && this._causalWaterfallBodyEl) return;
        const summary = el('summary', {
            className: 'activity-panel__waterfall-summary',
            text: 'CAUSAL WATERFALL',
        });
        const body = el('div', { className: 'activity-panel__waterfall-body' });
        const section = el('details', {
            className: [
                'activity-panel__section',
                'activity-panel__waterfall-details',
            ],
            style: { display: 'none' },
        }, [summary, body]);
        section.open = false;
        this._mountSection('causal-waterfall', section);
        this._causalWaterfallSectionEl = section;
        this._causalWaterfallSummaryEl = summary;
        this._causalWaterfallBodyEl = body;
        this._registerAgentSection(section);
    }

    _clearCausalWaterfallSubscriptions() {
        for (const unsubscribe of this._causalWaterfallElapsedUnsubscribers) {
            unsubscribe?.();
        }
        this._causalWaterfallElapsedUnsubscribers = [];
    }

    _causalWaterfallSignature(rows) {
        return JSON.stringify(rows.map(row => [
            row.id,
            row.kind,
            row.at,
            row.ongoing ? '' : row.endAt,
            row.ongoing ? '' : row.durationMs,
            row.ongoing,
            row.label,
            row.detail,
            row.toolExitCode ?? '',
            row.provenance,
            row.childId || '',
        ]));
    }

    _causalWaterfallDuration(row, now = Date.now()) {
        const current = causalTimestamp(now) || Date.now();
        return row?.ongoing
            ? Math.max(0, current - Number(row.at || current))
            : Math.max(0, Number(row?.durationMs) || 0);
    }

    _causalWaterfallRow(row) {
        const provenance = row.provenance === 'exact' ? 'exact' : 'inferred';
        const durationEl = el('span', {
            className: 'activity-panel__waterfall-duration',
            text: row.durationMs === null ? '—' : formatElapsed(this._causalWaterfallDuration(row)),
        });
        if (row.ongoing) {
            this._causalWaterfallElapsedUnsubscribers.push(
                subscribeElapsedText(durationEl, now => (
                    formatElapsed(this._causalWaterfallDuration(row, now))
                )),
            );
        }
        const provenanceEl = el('span', {
            className: [
                'activity-panel__execution-provenance',
                `activity-panel__execution-provenance--${provenance}`,
            ],
            text: provenance.toUpperCase(),
            title: row.durationMs === null ? 'Duration unavailable' : row.derived
                ? 'Elapsed time inferred from adjacent session timestamps'
                : 'Timing reported by the provider',
        });
        const bar = el('span', {
            className: [
                'activity-panel__waterfall-bar',
                `activity-panel__waterfall-bar--${row.kind}`,
            ],
            style: { width: `${Math.max(row.widthPercent || 0, 1)}%` },
        });
        const track = el('span', {
            className: 'activity-panel__waterfall-track',
        }, [bar]);
        const exit = Number.isFinite(Number(row.toolExitCode))
            ? el('span', {
                className: 'activity-panel__waterfall-exit',
                text: `exit ${Number(row.toolExitCode)}`,
            })
            : null;
        const heading = el('div', {
            className: 'activity-panel__waterfall-heading',
        }, [
            el('span', {
                className: 'activity-panel__waterfall-label',
                text: row.label,
            }),
            el('span', {
                className: 'activity-panel__waterfall-detail',
                text: row.detail,
            }),
            provenanceEl,
            exit,
            durationEl,
        ]);
        return el('div', {
            className: [
                'activity-panel__waterfall-row',
                `activity-panel__waterfall-row--${row.kind}`,
            ],
            title: `${row.label} · ${formatRelative(row.at) || 'just now'}`,
        }, [heading, track]);
    }

    _updateCausalWaterfall(agent, now = Date.now()) {
        if (!this._causalWaterfallSectionEl || !this._causalWaterfallBodyEl) return;
        const session = agent && this._heldDepartedId === agent.id ? { ...agent, isDeparted: true } : agent;
        const rows = this._mode === 'agent' && session ? buildCausalWaterfall(session, {
            now,
            toolHistory: this._causalWaterfallToolHistory.length
                ? this._causalWaterfallToolHistory
                : undefined,
            children: this._waterfallChildren,
        }) : [];
        const signature = this._causalWaterfallSignature(rows);
        if (signature === this._renderSignatures.causalWaterfall) return;
        this._renderSignatures.causalWaterfall = signature;
        this._causalWaterfallRows = rows;
        this._causalWaterfallSectionEl.style.display = rows.length ? '' : 'none';
        this._clearCausalWaterfallSubscriptions();
        if (!rows.length) {
            if (this._causalWaterfallBodyEl.childNodes.length) replaceChildren(this._causalWaterfallBodyEl, []);
            return;
        }
        this._causalWaterfallSummaryEl.textContent =
            `CAUSAL WATERFALL · ${rows.length} EVENT${rows.length === 1 ? '' : 'S'}`;
        replaceChildren(this._causalWaterfallBodyEl, rows.map(row => this._causalWaterfallRow(row)));
    }

    _ensurePromptPlanSection() {
        if (this._promptPlanSectionEl && this._promptPlanBodyEl) return;
        const title = el('div', { className: 'activity-panel__section-title', text: 'Prompt & Plan' });
        const body = el('div', { className: 'activity-panel__prompt-plan' });
        const section = el('div', {
            className: 'activity-panel__section',
            style: { display: 'none' },
        }, [title, body]);
        this._mountSection('prompt-plan', section);
        this._promptPlanSectionEl = section;
        this._promptPlanTitleEl = title;
        this._promptPlanBodyEl = body;
        this._registerAgentSection(section);
    }

    _updatePromptPlan(agent) {
        if (!this._promptPlanSectionEl || !this._promptPlanTitleEl || !this._promptPlanBodyEl) return;
        const prompt = truncateText(String(agent?.lastPrompt || '').trim(), PROMPT_DETAIL_MAX_LENGTH);
        const todos = (Array.isArray(agent?.todos) ? agent.todos : [])
            .slice(0, 64)
            .flatMap((todo) => {
                const subject = String(todo?.subject || '').trim();
                if (!subject) return [];
                return [{
                    subject: truncateText(subject, 120),
                    status: String(todo?.status || 'pending').trim().toLowerCase(),
                    phase: typeof todo?.phase === 'string' && todo.phase.trim()
                        ? truncateText(todo.phase.trim(), 80)
                        : null,
                }];
            });
        if (!prompt && !todos.length) {
            this._promptPlanSectionEl.style.display = 'none';
            this._promptPlanTitleEl.textContent = 'Prompt & Plan';
            this._renderSignatures.promptPlan = '';
            replaceChildren(this._promptPlanBodyEl, []);
            return;
        }

        const done = todos.filter(todo => todo.status === 'completed').length;
        const signature = `${prompt}|${todos.map(todo => `${todo.phase}:${todo.status}:${todo.subject}`).join('|')}`;
        this._promptPlanSectionEl.style.display = '';
        this._promptPlanTitleEl.textContent = todos.length
            ? `Prompt & Plan · ${done}/${todos.length}`
            : 'Prompt & Plan';
        if (signature === this._renderSignatures.promptPlan) return;
        this._renderSignatures.promptPlan = signature;

        const nodes = [];
        if (prompt) {
            nodes.push(el('div', { className: 'activity-panel__prompt', text: prompt }));
        }
        if (todos.length) {
            const groups = groupTodosByPhase(todos);
            const hasNamedPhase = groups.some(group => group.phase !== null);
            if (!hasNamedPhase) {
                nodes.push(el('div', { className: 'activity-panel__todo-list' }, todos.map(promptPlanTodoNode)));
            } else {
                let activeIndex = groups.findIndex(group => group.done < group.total);
                if (activeIndex < 0) activeIndex = groups.length - 1;
                let phaseNumber = 0;
                const groupNodes = groups.map((group, index) => {
                    if (group.phase === null) {
                        return index === activeIndex
                            ? el('div', { className: 'activity-panel__todo-list' }, group.items.map(promptPlanTodoNode))
                            : null;
                    }
                    phaseNumber += 1;
                    const details = el('details', {
                        className: 'activity-panel__todo-phase',
                        dataset: {
                            detailKey: JSON.stringify([agent.id, group.phase, phaseNumber, index === activeIndex]),
                            detailSignature: JSON.stringify(group.items),
                        },
                    }, [
                        el('summary', {
                            className: 'activity-panel__todo-phase-summary',
                            text: `${phaseHeading(group.phase, phaseNumber)} · ${group.done}/${group.total}`,
                        }),
                        el('div', {
                            className: ['activity-panel__todo-list', 'activity-panel__todo-phase-items'],
                        }, group.items.map(promptPlanTodoNode)),
                    ]);
                    details.open = index === activeIndex;
                    return details;
                });
                nodes.push(el('div', { className: 'activity-panel__todo-groups' }, groupNodes));
            }
        }
        replaceDetailRows(this._promptPlanBodyEl, nodes);
    }

    _ensureWorkingSetSection() {
        if (this._workingSetSectionEl && this._workingSetBodyEl) return;
        const body = el('div', { className: 'activity-panel__token-usage' });
        const section = el('div', { className: 'activity-panel__section' }, [
            el('div', { className: 'activity-panel__section-title', text: 'Working set' }),
            body,
        ]);
        this._mountSection('working-set', section);
        this._workingSetSectionEl = section;
        this._workingSetBodyEl = body;
        this._registerAgentSection(section);
    }

    // 4.5 — the working-set bench. At most four stepped file tiles, each with
    // its operation mark, a relative path, and the full path in a native
    // disclosure; every remaining observed path lives behind one `+N files`
    // row. An overlap is named on the tile of the path it actually affects and
    // is called an overlap, never a conflict: it is observation evidence.
    _updateWorkingSet(agent) {
        if (!this._workingSetSectionEl || !this._workingSetBodyEl) return;
        const workingSet = workingSetForAgent(agent);
        const collisions = collisionsForAgent(agent);
        const signature = JSON.stringify([workingSet, collisions]);
        if (signature === this._renderSignatures.workingSet) return;
        this._renderSignatures.workingSet = signature;

        if (!workingSet.length) {
            replaceChildren(this._workingSetBodyEl, [this._emptyState('no file activity recorded')]);
            return;
        }

        const overlapByPath = new Map();
        for (const collision of collisions) {
            const path = typeof collision?.path === 'string' ? collision.path : '';
            if (path && (!overlapByPath.has(path) || collision.kind === 'write-write')) overlapByPath.set(path, collision);
        }

        const entries = [];
        const byPath = new Map();
        for (const item of workingSet) {
            const path = typeof item?.path === 'string' ? item.path : '';
            if (!path) continue;
            const known = byPath.get(path);
            if (known) {
                if (item.op === 'write') known.op = 'write';
                continue;
            }
            const entry = {
                path,
                op: item.op === 'write' ? 'write' : 'read',
                overlap: overlapByPath.get(path) || null,
            };
            byPath.set(path, entry);
            entries.push(entry);
        }
        // Provider recency order, except that a path someone else is also on is
        // the reason to look at the bench at all, so those tiles come first.
        const ordered = entries
            .map((entry, index) => ({ entry, index }))
            .sort((a, b) => (Number(Boolean(b.entry.overlap)) - Number(Boolean(a.entry.overlap)))
                || (a.index - b.index))
            .map(item => item.entry);

        const nodes = ordered.slice(0, WORKING_SET_TILE_LIMIT)
            .map(entry => this._workingSetTile(entry, agent));
        const rest = ordered.slice(WORKING_SET_TILE_LIMIT);
        if (rest.length) nodes.push(this._workingSetOverflow(rest, agent));
        replaceDetailRows(this._workingSetBodyEl, nodes);
    }

    _workingSetOverlap(collision, agent) {
        const others = (Array.isArray(collision?.agents) ? collision.agents : [])
            .filter(id => String(id) !== String(agent?.id))
            .map(id => this._getWorld()?.agents?.get?.(String(id))?.name || String(id));
        const observations = Array.isArray(collision?.observations) ? collision.observations : [];
        const writers = observations.length
            ? observations.filter(entry => entry?.op === 'write').length
            : null;
        const atMerge = collision?.kind === 'write-write-worktree';
        const parts = [atMerge ? 'meets at merge' : 'overlap'];
        if (writers === null) parts.push(`${(collision?.agents || []).length} agents`);
        else if (atMerge || collision.kind === 'write-write') parts.push(`${writers} writers`);
        else parts.push(`${writers} writer`);
        if (others.length) {
            parts.push(others.length > 2
                ? `${others.slice(0, 2).join(', ')} +${others.length - 2}`
                : others.join(', '));
        }
        return {
            text: parts.join(' · '),
            // Overlapping working sets prove a shared file, not simultaneous
            // editing. Only matching observation times inside one minute do.
            note: atMerge ? 'same file, different worktrees'
                : collision?.overlapKind === 'concurrent' ? 'both observed within 60s' : 'recent shared file',
            kind: collision?.kind === 'write-write' ? 'write-write' : 'read-write',
        };
    }

    _workingSetTile(entry, agent) {
        const projectPath = agent?.projectPath || '';
        const overlap = entry.overlap ? this._workingSetOverlap(entry.overlap, agent) : null;
        const head = el('div', { className: 'activity-panel__bench-head' }, [
            pixelIcon('file'),
            el('span', { className: 'activity-panel__bench-op', text: entry.op.toUpperCase() }),
            el('span', {
                className: 'activity-panel__bench-path',
                text: formatToolDetail(entry.path, { max: 34, projectPath }) || entry.path,
            }),
        ]);
        const overlapRow = overlap
            ? el('div', { className: 'activity-panel__bench-overlap' }, [
                el('span', { className: 'activity-panel__bench-overlap-mark', text: overlap.text }),
                el('span', { className: 'activity-panel__bench-overlap-note', text: overlap.note }),
            ])
            : null;
        return el('details', {
            className: `activity-panel__bench-tile cv-inspection${overlap ? ` activity-panel__bench-tile--${overlap.kind}` : ''}`,
            dataset: {
                detailKey: `bench:${entry.path}`,
                detailSignature: JSON.stringify([entry.op, overlap?.text || '', overlap?.note || '']),
            },
        }, [
            el('summary', {}, [head, overlapRow]),
            el('pre', { className: 'cv-inspection__text', text: entry.path }),
        ]);
    }

    _workingSetOverflow(rest, agent) {
        const projectPath = agent?.projectPath || '';
        const rows = rest.map(entry => {
            const overlap = entry.overlap ? this._workingSetOverlap(entry.overlap, agent) : null;
            return el('div', { className: 'activity-panel__tool-item', title: entry.path }, [
                el('span', { className: 'activity-panel__tool-item-name', text: entry.op.toUpperCase() }),
                el('span', {
                    className: 'activity-panel__tool-item-detail',
                    text: formatToolDetail(entry.path, { max: 44, projectPath }) || entry.path,
                }),
                overlap ? el('span', { className: 'activity-panel__bench-overlap-mark', text: overlap.text }) : null,
            ]);
        });
        return el('details', {
            className: 'activity-panel__bench-more cv-inspection',
            dataset: {
                detailKey: 'bench:overflow',
                detailSignature: JSON.stringify(rest.map(entry => [entry.path, entry.op, Boolean(entry.overlap)])),
            },
        }, [
            el('summary', { text: `+${rest.length} ${rest.length === 1 ? 'file' : 'files'}` }),
            el('div', { className: 'activity-panel__bench-list' }, rows),
        ]);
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

    _startBuildingPolling() {
        this._stopBuildingPolling();
        if (document.hidden || this._mode !== 'building') return;
        this._buildingPollTimer = setInterval(() => {
            if (this._mode !== 'building') return;
            this._renderBuildingSignal();
            this._fetchPinnedDetails();
        }, BUILDING_SIGNAL_REFRESH_INTERVAL);
    }

    _stopBuildingPolling() {
        if (this._buildingPollTimer) {
            clearInterval(this._buildingPollTimer);
            this._buildingPollTimer = null;
        }
    }

    _syncPollingForVisibility() {
        if (document.hidden) {
            this._pinFetchSeq++;
            this._stopPolling();
            this._stopBuildingPolling();
            this._cancelBuildingRefresh();
            return;
        }
        if (this._mode === 'agent') {
            this._startPolling();
        } else if (this._mode === 'building') {
            this._renderBuildingSignal();
            this._fetchPinnedDetails();
            this._startBuildingPolling();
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
        // A failed refresh can return the previous snapshot from cache.
        const stamp = cache?.entry?.stamp;
        if (!this._detailTurns.has(data)) this._detailTurns.set(data, turnStamp);
        this._setClosedTurnDetail(data, stamp != null && stamp !== snapshot ? null : this._detailTurns.get(data));
        this._renderTokenUsage(data.tokenUsage || data.tokens || data.usage);
        if (Object.prototype.hasOwnProperty.call(data, 'lastPrompt')
            || Object.prototype.hasOwnProperty.call(data, 'todos')) {
            this._updatePromptPlan({
                ...agent,
                lastPrompt: data.lastPrompt ?? agent.lastPrompt,
                todos: Array.isArray(data.todos) ? data.todos : agent.todos,
            });
        }
        this._syncTabEmptyStates();
    }

    // ─── Rendering ─────────────────────────────────────

    _renderToolHistory(tools) {
        const limited = (tools || []).slice(-PANEL_TOOL_LIMIT);
        const baseSignature = toolHistorySignature(limited, {
            limit: PANEL_TOOL_LIMIT,
            detailLength: 45,
        });
        // Exit codes can arrive after the tool row itself (Codex completion
        // events), so fold them into the signature to force a re-render.
        const exitSignature = limited
            .map(row => (Number.isFinite(Number(row?.toolExitCode)) ? row.toolExitCode : ''))
            .join(',');
        const signature = `${baseSignature}|${exitSignature}`;
        if (signature === this._renderSignatures.toolHistory) return;
        this._renderSignatures.toolHistory = signature;

        const container = this.dom.panelToolHistory;
        container.closest('[data-section]')?.style.setProperty('display', limited.length ? '' : 'none');
        const nodes = toolHistoryNodes(limited, {
            limit: PANEL_TOOL_LIMIT,
            detailLength: 45,
            emptyText: 'No tool usage',
            emptyClass: 'activity-panel__empty',
            itemClass: 'activity-panel__tool-item',
            iconClass: 'activity-panel__tool-item-icon',
            nameClass: 'activity-panel__tool-item-name',
            detailClass: 'activity-panel__tool-item-detail',
            formatDetail: detail => formatToolDetail(detail, {
                max: 45,
                projectPath: this.currentAgent?.projectPath || '',
            }),
        });
        if (limited.length) {
            // Nodes mirror `limited` in reverse order (newest first).
            const reversed = [...limited].reverse();
            nodes.forEach((node, index) => {
                const entry = reversed[index];
                const summary = node.querySelector('summary');
                const chip = toolExitChip(entry, 'activity-panel__tool', TOOL_EXIT_STYLE);
                if (chip) summary?.appendChild(chip);
            });
        }
        // W4.4 (§4.8) — no nested scrollbox: show newest N directly and fold
        // earlier calls behind one native disclosure.
        if (nodes.length <= PANEL_TOOL_VISIBLE) {
            replaceDetailRows(container, nodes);
            annotateMendBrackets(container, [...container.children], limited, {
                agentId: this.currentAgent?.id || 'agent',
                provider: this.currentAgent?.provider || '',
                classPrefix: 'activity-panel__tool',
            });
            return;
        }
        const visibleNodes = nodes.slice(0, PANEL_TOOL_VISIBLE);
        const earlierNodes = nodes.slice(PANEL_TOOL_VISIBLE);
        const earlierBody = el('div', { className: 'activity-panel__list-more-body' }, earlierNodes);
        const disclosure = el('details', {
            className: 'activity-panel__list-more cv-inspection',
            dataset: {
                detailKey: 'tool-history:more',
                detailSignature: `${earlierNodes.length}:${signature}`,
            },
        }, [
            el('summary', {
                className: 'activity-panel__list-more-summary',
                text: `Show ${earlierNodes.length} earlier ${earlierNodes.length === 1 ? 'call' : 'calls'}`,
            }),
            earlierBody,
        ]);
        replaceDetailRows(container, [...visibleNodes, disclosure]);
        const mountedVisible = [...container.children].slice(0, visibleNodes.length);
        annotateMendBrackets(container, mountedVisible, limited, {
            agentId: this.currentAgent?.id || 'agent',
            provider: this.currentAgent?.provider || '',
            classPrefix: 'activity-panel__tool',
            offset: 0,
        });
        const mountedEarlier = container.querySelector('.activity-panel__list-more-body');
        if (mountedEarlier) {
            annotateMendBrackets(mountedEarlier, [...mountedEarlier.children], limited, {
                agentId: this.currentAgent?.id || 'agent',
                provider: this.currentAgent?.provider || '',
                classPrefix: 'activity-panel__tool',
                offset: PANEL_TOOL_VISIBLE,
            });
        }
    }

    _renderMessages(messages) {
        const limited = (messages || []).slice(-PANEL_MESSAGE_LIMIT);
        const signature = `${limited.length}|${hashRows(limited, [
            row => row?.ts || 0,
            row => row?.role || '',
            row => row?.text || '',
        ])}`;
        if (signature === this._renderSignatures.messages) return;
        this._renderSignatures.messages = signature;

        const container = this.dom.panelMessages;
        this._hasTranscriptMessages = limited.length > 0;
        this._syncMessagesSectionVisibility();
        if (!limited.length) {
            replaceChildren(container, [
                this._emptyState('No messages'),
            ]);
            return;
        }
        const reversed = [...limited].reverse();
        const nodes = reversed.map((m, index) => {
            const role = String(m.role || 'Message').toLowerCase();
            const shape = role === 'user' ? 'task-slip' : (m.truncated || m.textTruncated ? 'read-page' : 'message-scroll');
            const summaryText = `${m.role || 'Message'} excerpt · ${truncateText(m.text || '', 80)}`;
            const node = inspectableText(m.text || '', {
                summary: summaryText,
                key: String(m.id || `${m.ts || index}:${m.role || ''}`),
                truncated: m.truncated === true || m.textTruncated === true,
            });
            node.classList.add('activity-panel__msg');
            const summary = node.querySelector('summary');
            if (summary) {
                summary.replaceChildren(
                    marginaliaGlyph(shape, `${m.role || 'Message'} transcript`),
                    el('span', { className: 'activity-panel__msg-summary', text: summaryText }),
                );
            }
            return node;
        });
        if (nodes.length <= PANEL_MESSAGE_VISIBLE) {
            replaceDetailRows(container, nodes);
            return;
        }
        const visibleNodes = nodes.slice(0, PANEL_MESSAGE_VISIBLE);
        const earlierNodes = nodes.slice(PANEL_MESSAGE_VISIBLE);
        const disclosure = el('details', {
            className: 'activity-panel__list-more cv-inspection',
            dataset: {
                detailKey: 'messages:more',
                detailSignature: `${earlierNodes.length}:${signature}`,
            },
        }, [
            el('summary', {
                className: 'activity-panel__list-more-summary',
                text: `Show ${earlierNodes.length} earlier ${earlierNodes.length === 1 ? 'message' : 'messages'}`,
            }),
            el('div', { className: 'activity-panel__list-more-body' }, earlierNodes),
        ]);
        replaceDetailRows(container, [...visibleNodes, disclosure]);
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

    _syncMessagesSectionVisibility() {
        const container = this.dom?.panelMessages;
        const section = container?.closest?.('[data-section]');
        if (!section) return;
        const isAgent = this._mode !== 'building';
        const showTranscript = isAgent && this._hasTranscriptMessages === true;
        const showEdges = isAgent && Boolean(this._messageEdgesSectionEl) && this._hasMessageEdges === true;
        if (this._messageEdgesSectionEl) {
            this._messageEdgesSectionEl.style.display = showEdges ? '' : 'none';
        }
        const firstChild = section.firstElementChild || section.children?.[0] || null;
        const title = firstChild?.classList?.contains?.('activity-panel__section-title') ? firstChild : null;
        if (title) title.style.display = showTranscript ? '' : 'none';
        container.style.display = showTranscript ? '' : 'none';
        section.style.display = (showTranscript || showEdges) ? '' : 'none';
    }

    _setDetailState(activityText, usageText) {
        // One notice for the whole detail: Tool History carries it while the
        // transcript part of Messages folds away (keeping live Team Messages
        // visible whenever present).
        this.dom.panelToolHistory.closest('[data-section]')?.style.setProperty('display', '');
        this._hasTranscriptMessages = false;
        this._syncMessagesSectionVisibility();
        this._renderSignatures.toolHistory = `state:${activityText}`;
        this._renderSignatures.messages = `state:${activityText}`;
        replaceChildren(this.dom.panelToolHistory, [this._emptyState(activityText)]);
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

    _emptyState(text) {
        return el('div', { className: 'activity-panel__empty', text });
    }

    // ─── Agent enrichment sections ──────────────────────

    _ensureHarborLogSection() {
        if (this._harborLogSectionEl && this._harborLogBodyEl) return;
        const body = el('div', { className: 'activity-panel__token-usage' });
        const details = el('details', { className: 'activity-panel__journey-details' }, [
            el('summary', { className: 'activity-panel__journey-summary', text: 'Recent shipments' }),
            body,
        ]);
        const section = el('div', {
            className: 'activity-panel__section',
            style: { display: 'none' },
        }, [
            el('div', { className: 'activity-panel__section-title', text: 'Harbor Log' }),
            details,
        ]);
        this._mountSection('harbor-log', section);
        this._harborLogSectionEl = section;
        this._harborLogBodyEl = body;
        this._registerAgentSection(section);
    }

    _updateHarborLog(agent) {
        if (!this._harborLogSectionEl || !this._harborLogBodyEl) return;
        if (this._mode !== 'agent' || !agent) {
            this._harborLogSectionEl.style.display = 'none';
            return;
        }
        const events = (Array.isArray(agent.gitEvents) ? agent.gitEvents : [])
            .map((event, index) => normalizeHarborPanelEvent(event, agent, index, {
                maxLabelChars: 42,
                ellipsis: '...',
                subjectBeforeMessage: true,
            }))
            .filter(Boolean)
            .sort((a, b) => (b.timestamp - a.timestamp) || b.id.localeCompare(a.id))
            .slice(0, PANEL_GIT_EVENT_LIMIT);
        if (!events.length) {
            this._harborLogSectionEl.style.display = 'none';
            this._renderSignatures.harborLog = '';
            return;
        }
        // #9 — the cargo state (docked / sailed / published) is part of what
        // a row says, so it is part of the signature: a departure, or the
        // harbor's publication evidence landing, re-renders the rows. PR and
        // checks rows re-render on their action, outcome and number.
        const cargo = this._harborCargoStatus(events);
        const signature = hashRows(events, [
            event => event.id,
            event => event.type,
            event => event.status,
            event => event.label,
            event => event.sha,
            event => event.force,
            event => event.inferred,
            event => event.action || '',
            event => event.outcome || '',
            event => event.pr ?? '',
            event => event.url || '',
            event => event.title || '',
            event => cargo.get(event.id) || '',
        ]);
        this._harborLogSectionEl.style.display = '';
        if (signature === this._renderSignatures.harborLog) return;
        this._renderSignatures.harborLog = signature;
        replaceChildren(this._harborLogBodyEl, events.map(event => this._harborLogRow(event, cargo)));
    }

    // U-P5 — a commit is `unpushed` while its ship is docked and `pushed` once
    // it has sailed; the dock is the truth while a hull lives. Phase 3 — the
    // `pushed` state is sticky: after the hull retires (or never animated,
    // under reduced motion) the harbor's publication evidence (published
    // shas/ids, else the commit's own lane replay floor) keeps it.
    _harborCargoStatus(events = []) {
        const state = this._getHarborTraffic()?.state || null;
        const live = new Map();
        for (const ship of state?.ships?.values?.() || []) {
            const status = ship.status === 'docked' ? 'unpushed' : ship.status === 'departing' ? 'pushed' : '';
            if (!status) continue;
            for (const id of ship.eventIds || [ship.id]) live.set(id, status);
        }
        const byEventId = new Map(live);
        for (const event of events) {
            if (event?.type !== 'commit' || byEventId.has(event.id)) continue;
            const status = harborCommitCargo(event, live, state);
            if (status) byEventId.set(event.id, status);
        }
        return byEventId;
    }

    _harborLogRow(event, cargo = new Map()) {
        if (event?.type === 'pr' || event?.type === 'checks') return this._harborForgeRow(event);
        const status = this._gitEventStatus(event, cargo);
        const shortSha = event.sha ? event.sha.slice(0, 7) : '';
        const branch = normalizeRepoBranch(event.branch);
        // Real labels: `commit 4aa1b2c · main`, `push origin main → rejected`.
        const label = event.type === 'push'
            ? `push ${event.remote || 'origin'} ${branch || 'HEAD'} → ${status.label}`
            : [event.type, shortSha, branch].filter(Boolean).join(' · ').replace(/^(\w+) · /, '$1 ');
        const subject = event.type === 'push'
            ? (event.reason || (status.label === 'landed' ? 'sent to sea' : ''))
            : (event.label || shortSha || '');
        const row = el('div', {
            className: 'activity-panel__token-row activity-panel__harbor-row',
            title: [event.repoRoot || event.project, status.title].filter(Boolean).join(' - '),
            style: event.inferred ? { opacity: '0.68' } : undefined,
        }, [
            el('span', { className: 'activity-panel__token-label' }, [
                marginaliaGlyph(status.label === 'failed' || status.label === 'rejected' ? 'incident-bracket' : 'anchor', status.title || label),
                el('span', {
                    className: 'activity-panel__harbor-dot',
                    style: { background: status.color },
                }),
                el('span', { text: label }),
            ]),
            el('span', { className: 'activity-panel__token-value activity-panel__harbor-subject' }, [
                el('span', { text: subject }),
            ]),
        ]);
        if (event.type === 'commit' && status.chip) {
            row.querySelector('.activity-panel__harbor-subject')?.appendChild(
                el('span', { className: ['activity-panel__harbor-chip', `activity-panel__harbor-chip--${status.chip}`], text: status.chip }),
            );
        }
        if (event.force) {
            row.querySelector('.activity-panel__harbor-subject')?.appendChild(
                el('span', { className: 'activity-panel__harbor-chip', text: 'force' }),
            );
        }
        return row;
    }

    // Phase 3 — panel-only PR and checks rows: `PR #N opened|merged` and
    // `Checks passed|failed|pending`, a badge naming the state, the PR title
    // (or the checks' source) as the subject, and an http(s) link when known.
    _harborForgeRow(event) {
        const tone = this._harborForgeTone(event);
        const subject = event.type === 'pr'
            ? (event.title || (event.branch ? normalizeRepoBranch(event.branch) : ''))
            : [event.pr ? `PR #${event.pr}` : '', event.source === 'run' ? 'workflow run' : 'PR checks', event.watch ? 'watched' : '']
                .filter(Boolean).join(' · ');
        const subjectEl = el('span', { className: 'activity-panel__token-value activity-panel__harbor-subject' }, [
            event.url ? this._harborExternalLink(event.url, subject || event.url) : el('span', { text: subject }),
            el('span', {
                className: ['activity-panel__harbor-chip', `activity-panel__harbor-chip--${event.type}-${tone.chip}`],
                style: { color: tone.color, borderColor: tone.color },
                text: tone.chip,
            }),
        ]);
        return el('div', {
            className: ['activity-panel__token-row', 'activity-panel__harbor-row', `activity-panel__harbor-row--${event.type}`],
            title: [event.repoRoot || event.project, tone.title].filter(Boolean).join(' - '),
            style: event.inferred && event.type !== 'pr' ? { opacity: '0.68' } : undefined,
        }, [
            el('span', { className: 'activity-panel__token-label' }, [
                marginaliaGlyph(tone.chip === 'failed' ? 'incident-bracket' : 'anchor', tone.title),
                el('span', { className: 'activity-panel__harbor-dot', style: { background: tone.color } }),
                el('span', { text: event.label }),
            ]),
            subjectEl,
        ]);
    }

    // `url` is already http(s)-only (safeExternalUrl).
    _harborExternalLink(url, text) {
        const link = el('a', { className: 'activity-panel__harbor-link', text, title: url });
        link.setAttribute('href', url);
        link.setAttribute('target', '_blank');
        link.setAttribute('rel', 'noopener noreferrer');
        return link;
    }

    _harborForgeTone(event) {
        if (event.type === 'checks') {
            if (event.outcome === 'pass') return { chip: 'passed', color: 'var(--cv-green-soft)', title: 'checks passed' };
            if (event.outcome === 'fail') return { chip: 'failed', color: 'var(--cv-status-errored)', title: 'checks failed' };
            if (event.outcome === 'pending') return { chip: 'pending', color: 'var(--cv-gold)', title: 'checks still running' };
            return { chip: 'unknown', color: 'var(--ink-3)', title: 'checks ran, outcome not reported' };
        }
        if (event.status === 'failed') return { chip: 'failed', color: 'var(--cv-status-errored)', title: `pull request ${event.action} failed` };
        if (event.status === 'cancelled') return { chip: 'cancelled', color: 'var(--cv-status-waiting)', title: `pull request ${event.action} cancelled` };
        if (event.status !== 'success') return { chip: 'sent', color: 'var(--cv-status-waiting)', title: 'pull request command sent, no outcome yet' };
        return event.action === 'merge'
            ? { chip: 'merged', color: 'var(--cv-green-soft)', title: 'pull request merged' }
            : { chip: 'open', color: 'var(--cv-gold)', title: 'pull request opened' };
    }

    _gitEventStatus(event, cargo = new Map()) {
        if (event?.type === 'commit') {
            const state = cargo.get(event.id);
            if (state === 'unpushed') return { label: 'unpushed', chip: 'unpushed', color: 'var(--cv-gold)', title: 'docked in the harbor, not pushed yet' };
            if (state === 'pushed') return { label: 'pushed', chip: 'pushed', color: 'var(--cv-green-soft)', title: 'sailed: pushed to the remote' };
            return { label: 'committed', color: 'var(--ink-3)', title: 'not in the harbor (pushed, or older than its window)' };
        }
        const status = String(event?.status || '').toLowerCase();
        if (status === 'failed' || status === 'rejected') {
            return { label: status, color: 'var(--cv-status-errored)' };
        }
        if (status === 'cancelled' || status === 'canceled') {
            return { label: 'cancelled', color: 'var(--cv-status-waiting)' };
        }
        if (status === 'unknown') return { label: 'sent', color: 'var(--cv-status-waiting)' };
        if (event?.type === 'push') return { label: 'landed', color: 'var(--cv-green-soft)' };
        return { label: 'ok', color: 'var(--cv-green-soft)' };
    }
    _ensureNarrationSection() {
        if (this._narrationSectionEl && this._narrationBodyEl) return;
        const body = el('div', { className: 'activity-panel__narration-list' });
        const section = el('div', {
            className: 'activity-panel__section',
            style: { display: 'none' },
        }, [
            el('div', { className: 'activity-panel__section-title', text: 'Narration' }),
            body,
        ]);
        this._mountSection('narration', section);
        this._narrationSectionEl = section;
        this._narrationBodyEl = body;
        this._registerAgentSection(section);
    }

    _resetNarration(agentId = null) {
        this._narrationAgentId = agentId;
        this._narrationEntries = [];
        if (this._renderSignatures) this._renderSignatures.narration = '';
    }

    _narrationEntryKey(entry) {
        const actionId = entry?.actionId === null || entry?.actionId === undefined
            ? ''
            : String(entry.actionId).trim();
        if (actionId) return `action:${actionId}`;
        return `fallback:${String(entry?.source || '')}|${String(entry?.text || '')}|${Number(entry?.observedAt)}`;
    }

    _pruneNarrationEntries(now = Date.now()) {
        const current = Number.isFinite(Number(now)) ? Number(now) : Date.now();
        this._narrationEntries = (this._narrationEntries || [])
            .filter((entry) => {
                const observedAt = Number(entry?.observedAt);
                return Number.isFinite(observedAt) && current - observedAt <= NARRATION_RETENTION_MS;
            })
            .sort((a, b) => Number(b.observedAt) - Number(a.observedAt))
            .slice(0, NARRATION_ENTRY_LIMIT);
    }

    _ingestNarration(agent, now = Date.now()) {
        const agentId = agent?.id ?? null;
        if (agentId === null) return;
        if (agentId !== this._narrationAgentId) this._resetNarration(agentId);
        this._pruneNarrationEntries(now);

        const dialogue = agent?.dialogue;
        if (!dialogue || typeof dialogue !== 'object') return;
        const text = typeof dialogue.text === 'string' ? dialogue.text : '';
        if (!text.trim()) return;
        const observedAt = Number(dialogue.observedAt);
        if (!Number.isFinite(observedAt)) return;

        const actionId = dialogue.actionId === null || dialogue.actionId === undefined
            ? ''
            : String(dialogue.actionId).trim();
        const entry = {
            text,
            full: typeof dialogue.full === 'string' && dialogue.full ? dialogue.full : null,
            kind: dialogue.kind || 'assistant',
            source: String(dialogue.source || ''),
            fidelity: dialogue.fidelity || null,
            redacted: dialogue.redacted === true,
            observedAt,
            actionId: actionId || null,
        };
        const key = this._narrationEntryKey(entry);
        if (this._narrationEntries.some(existing => this._narrationEntryKey(existing) === key)) return;
        this._narrationEntries.push(entry);
        this._pruneNarrationEntries(now);
    }

    _renderNarration(agent, now = Date.now()) {
        if (!this._narrationSectionEl || !this._narrationBodyEl) return;
        if (this._mode !== 'agent' || !agent) {
            this._narrationSectionEl.style.display = 'none';
            this._renderSignatures.narration = '';
            return;
        }

        this._pruneNarrationEntries(now);
        const ordered = [...this._narrationEntries];
        if (!ordered.length) {
            this._narrationSectionEl.style.display = 'none';
            this._renderSignatures.narration = '';
            replaceChildren(this._narrationBodyEl, []);
            return;
        }
        const signature = hashRows(ordered, [
            entry => entry.actionId || '',
            entry => entry.text || '',
            entry => entry.full || '',
            entry => entry.kind || '',
            entry => entry.source || '',
            entry => entry.fidelity || '',
            entry => entry.redacted,
            entry => entry.observedAt,
            entry => formatRelative(entry.observedAt, now) || '',
        ]);
        this._narrationSectionEl.style.display = '';
        if (signature === this._renderSignatures.narration) return;
        this._renderSignatures.narration = signature;
        const rows = ordered.map(entry => this._narrationRow(entry, now));
        if (rows.length <= PANEL_NARRATION_VISIBLE) {
            replaceChildren(this._narrationBodyEl, rows);
            return;
        }
        const wasOpen = this._narrationBodyEl.querySelector('.activity-panel__list-more')?.open || false;
        const visibleRows = rows.slice(0, PANEL_NARRATION_VISIBLE);
        const earlierRows = rows.slice(PANEL_NARRATION_VISIBLE);
        const disclosure = el('details', {
            className: 'activity-panel__list-more cv-inspection',
        }, [
            el('summary', {
                className: 'activity-panel__list-more-summary',
                text: `Show ${earlierRows.length} earlier ${earlierRows.length === 1 ? 'entry' : 'entries'}`,
            }),
            el('div', { className: 'activity-panel__list-more-body' }, earlierRows),
        ]);
        disclosure.open = wasOpen;
        replaceChildren(this._narrationBodyEl, [...visibleRows, disclosure]);
    }

    _narrationRow(entry, now = Date.now()) {
        const shape = dialogueShape(entry.kind);
        const text = entry.full || entry.text;
        const flags = [];
        if (entry.fidelity === 'excerpt') {
            flags.push(el('span', {
                className: 'activity-panel__narration-flag',
                text: 'excerpt',
            }));
        }
        if (entry.redacted) {
            flags.push(el('span', {
                className: 'activity-panel__narration-flag',
                text: 'redacted',
            }));
        }
        const provenanceLabel = dialogueSourceLabel(entry);
        const footer = [
            el('span', {
                className: 'activity-panel__narration-provenance',
                text: provenanceLabel,
            }),
            ...flags,
            el('span', {
                className: 'activity-panel__narration-time',
                text: formatRelative(Number(entry.observedAt), now) || 'just now',
            }),
        ];
        return el('div', {
            className: [
                'activity-panel__narration-row',
                `activity-panel__narration-row--${shape}`,
            ],
        }, [
            marginaliaGlyph(narrationMarginaliaShape(entry), provenanceLabel),
            el('div', { className: 'activity-panel__narration-content' }, [
                el('div', { className: 'activity-panel__narration-text', text }),
                el('div', { className: 'activity-panel__narration-footer' }, footer),
            ]),
        ]);
    }


    _ensureChronicleSection() {
        if (this._chronicleSectionEl && this._chronicleBodyEl) return;
        const body = el('div', { className: 'activity-panel__chronicle-body' });
        const details = el('details', { className: 'activity-panel__journey-details' }, [
            el('summary', { className: 'activity-panel__journey-summary', text: 'Lifetime dossier' }),
            body,
        ]);
        const section = el('div', {
            className: 'activity-panel__section',
            style: { display: 'none' },
        }, [
            el('div', { className: 'activity-panel__section-title', text: 'Chronicle' }),
            details,
        ]);
        this._mountSection('chronicle', section);
        this._chronicleSectionEl = section;
        this._chronicleBodyEl = body;
        this._registerAgentSection(section);
    }

    async _fetchAndRenderChronicle(agent) {
        if (!this._chronicleSectionEl || !agent || this._destroyed) return;
        const service = this._getBiographyService();
        const identityKey = this._biographyIdentityKey(agent);
        if (!service || !identityKey) {
            this._chronicleSectionEl.style.display = 'none';
            return;
        }
        const seq = ++this._chronicleFetchSeq;
        try {
            const biography = await service.getBiography(identityKey);
            if (
                seq !== this._chronicleFetchSeq
                || this._destroyed
                || this._mode !== 'agent'
                || !this.currentAgent
                || this.currentAgent.id !== agent.id
                || identityKey !== this._currentBiographyIdentityKey
            ) return;
            this._renderChronicleBody(biography);
            this._syncTabEmptyStates();
        } catch {
            if (
                !this._destroyed
                && seq === this._chronicleFetchSeq
                && identityKey === this._currentBiographyIdentityKey
            ) {
                this._setChronicleState('Biography unavailable');
            }
        }
    }

    _setChronicleState(text) {
        if (!this._chronicleSectionEl || !this._chronicleBodyEl) return;
        this._renderSignatures.chronicle = `state:${text}`;
        this._chronicleSectionEl.style.display = '';
        replaceChildren(this._chronicleBodyEl, [this._emptyState(text)]);
    }

    _renderChronicleBody(biography) {
        if (!this._chronicleSectionEl || !this._chronicleBodyEl) return;
        if (!this._hasBiographyContent(biography)) {
            this._chronicleSectionEl.style.display = 'none';
            this._renderSignatures.chronicle = '';
            return;
        }
        const book = buildBookOfLivesViewModel(biography);
        const signature = [
            biography.identityKey,
            biography.nickname || '',
            biography.sessionsCompleted,
            biography.lifetimeTokens,
            biography.commitsPushed,
            biography.errorsRecovered,
            book.firstSeenAt,
            book.lastSeenAt,
            book.milestones.map(milestone => `${milestone.at}:${milestone.label}`).join(','),
            [...book.archivedChapters, ...book.visibleChapters]
                .map(chapter => `${chapter.at}:${chapter.kind}:${chapter.project}`).join(','),
        ].join('|');
        this._chronicleSectionEl.style.display = '';
        if (signature === this._renderSignatures.chronicle) return;
        this._renderSignatures.chronicle = signature;

        const nodes = [];
        if (biography.nickname) {
            nodes.push(el('div', { className: 'activity-panel__chronicle-nickname', text: biography.nickname }));
        }
        nodes.push(el('div', { className: 'activity-panel__token-grid' }, [
            this._tokenCell('Sessions', biography.sessionsCompleted.toLocaleString()),
            this._tokenCell('Tokens', formatTokens(biography.lifetimeTokens)),
            this._tokenCell('Pushes', biography.commitsPushed.toLocaleString()),
            this._tokenCell('Recovered', biography.errorsRecovered.toLocaleString()),
        ]));
        if (book.milestones.length) {
            nodes.push(el('div', { className: 'activity-panel__life-milestones' }, [
                el('div', { className: 'activity-panel__life-subtitle', text: 'Milestones' }),
                ...book.milestones.map(milestone => el('div', {
                    className: 'activity-panel__life-milestone',
                    text: milestone.label,
                })),
            ]));
        }
        nodes.push(this._bookOfLivesNode(book));
        replaceChildren(this._chronicleBodyEl, nodes);
    }

    _bookOfLivesNode(book) {
        const chapterNodes = book.visibleChapters.map(chapter => this._bookOfLivesChapterNode(chapter));
        if (!chapterNodes.length) {
            chapterNodes.push(el('div', { className: 'activity-panel__life-empty', text: book.emptyLabel }));
        }
        if (book.archivedChapters.length) {
            chapterNodes.unshift(el('details', { className: 'activity-panel__life-archive' }, [
                el('summary', {
                    className: 'activity-panel__life-archive-summary',
                    text: `${book.archivedChapters.length} earlier ${book.archivedChapters.length === 1 ? 'chapter' : 'chapters'}`,
                }),
                el('div', { className: 'activity-panel__life-chapters' },
                    book.archivedChapters.map(chapter => this._bookOfLivesChapterNode(chapter))),
            ]));
        }
        return el('section', {
            className: 'activity-panel__book-of-lives',
            ariaLabel: 'Book of Lives',
        }, [
            el('div', { className: 'activity-panel__life-title', text: 'Book of Lives' }),
            el('div', { className: 'activity-panel__life-scope', text: book.scopeLabel }),
            el('div', { className: 'activity-panel__life-seen' }, [
                this._buildingRow('First seen', book.firstSeenLabel),
                this._buildingRow('Last returned', book.lastReturnedLabel),
            ]),
            el('div', { className: 'activity-panel__life-chapters' }, chapterNodes),
            el('div', { className: 'activity-panel__life-summary-note', text: book.summaryLabel }),
        ]);
    }

    _bookOfLivesChapterNode(chapter) {
        return el('div', { className: 'activity-panel__life-chapter' }, [
            marginaliaGlyph(chapterMarginaliaShape(chapter.kind), chapter.label || chapter.kind),
            el('span', {
                className: `activity-panel__life-mark activity-panel__life-mark--${chapter.kind}`,
            }),
            el('span', { className: 'activity-panel__life-copy', text: chapter.copy }),
            el('time', { className: 'activity-panel__life-date', text: chapter.dateLabel }),
        ]);
    }

    _hasBiographyContent(biography) {
        if (!biography) return false;
        const statTotal = (
            Number(biography.sessionsCompleted) ||
            Number(biography.lifetimeTokens) ||
            Number(biography.commitsPushed) ||
            Number(biography.errorsRecovered)
        );
        const episodes = biography?.extensions?.lifeEpisodes;
        return !!(
            statTotal
            || biography.nickname
            || Number(biography.firstSeenAt)
            || (Array.isArray(biography.milestones) && biography.milestones.length)
            || (Array.isArray(episodes) && episodes.length)
        );
    }

    // ─── Director scene-log narrative ribbon (#47) ──────
    // A live Chronicle feed consuming the `village:director` snapshot. Entries
    // ("Handoff — Aria → Bren", "Parade — v0.16.0 sets sail") carry a
    // kind-colored tick and a relative timestamp. No motion; the disclosure
    // scrolls. Buffered as a bounded ring across snapshots, deduped by scene id.

    _ensureDirectorFeedSection() {
        if (this._directorFeedSectionEl && this._directorFeedBodyEl) return;
        const body = el('div', { className: 'activity-panel__director-feed' });
        const details = el('details', { className: 'activity-panel__journey-details' }, [
            el('summary', { className: 'activity-panel__journey-summary', text: 'Village chronicle' }),
            body,
        ]);
        const section = el('div', {
            className: 'activity-panel__section',
            style: { display: 'none' },
        }, [
            el('div', { className: 'activity-panel__section-title', text: 'Scene Log' }),
            details,
        ]);
        this._mountSection('scene-log', section);
        this._directorFeedSectionEl = section;
        this._directorFeedBodyEl = body;
        this._registerAgentSection(section);
    }

    _accumulateDirectorFeed(payload) {
        const entries = narrativeFeedEntries(payload);
        if (!entries.length) return;
        for (const entry of entries) {
            if (!entry?.id || this._directorFeedIds.has(entry.id)) continue;
            this._directorFeedIds.add(entry.id);
            this._directorFeed.push(entry);
        }
        if (this._directorFeed.length > DIRECTOR_FEED_LIMIT) {
            const dropped = this._directorFeed.splice(0, this._directorFeed.length - DIRECTOR_FEED_LIMIT);
            for (const entry of dropped) this._directorFeedIds.delete(entry.id);
        }
    }

    _renderDirectorFeed() {
        if (!this._directorFeedSectionEl || !this._directorFeedBodyEl) return;
        if (this._mode !== 'agent') {
            this._directorFeedSectionEl.style.display = 'none';
            return;
        }
        if (!this._directorFeed.length) {
            this._directorFeedSectionEl.style.display = 'none';
            this._renderSignatures.directorFeed = '';
            return;
        }
        // Newest first. Timestamps fold into the signature so the relative
        // labels refresh as scenes age.
        const ordered = [...this._directorFeed].sort((a, b) => (b.ts || 0) - (a.ts || 0));
        const now = Date.now();
        const signature = ordered.map(entry => `${entry.id}:${formatRelative(entry.ts, now) || ''}`).join('|');
        this._directorFeedSectionEl.style.display = '';
        if (signature === this._renderSignatures.directorFeed) return;
        this._renderSignatures.directorFeed = signature;
        const rows = ordered.map(entry => this._directorFeedRow(entry, now));
        if (rows.length <= PANEL_DIRECTOR_FEED_VISIBLE) {
            replaceChildren(this._directorFeedBodyEl, rows);
            this._syncTabEmptyStates();
            return;
        }
        const wasOpen = this._directorFeedBodyEl.querySelector('.activity-panel__list-more')?.open || false;
        const visibleRows = rows.slice(0, PANEL_DIRECTOR_FEED_VISIBLE);
        const earlierRows = rows.slice(PANEL_DIRECTOR_FEED_VISIBLE);
        const disclosure = el('details', {
            className: 'activity-panel__list-more cv-inspection',
        }, [
            el('summary', {
                className: 'activity-panel__list-more-summary',
                text: `Show ${earlierRows.length} earlier ${earlierRows.length === 1 ? 'scene' : 'scenes'}`,
            }),
            el('div', { className: 'activity-panel__list-more-body' }, earlierRows),
        ]);
        disclosure.open = wasOpen;
        replaceChildren(this._directorFeedBodyEl, [...visibleRows, disclosure]);
        this._syncTabEmptyStates();
    }

    _directorFeedRow(entry, now = Date.now()) {
        const ago = formatRelative(entry.ts, now) || 'just now';
        return el('div', { className: ['activity-panel__feed-row', `activity-panel__feed-row--${entry.kind}`] }, [
            marginaliaGlyph(sceneMarginaliaShape(entry.kind), `${entry.kind || 'scene'} scene`),
            el('span', { className: `activity-panel__feed-tick activity-panel__feed-tick--${entry.kind}` }),
            el('span', { className: 'activity-panel__feed-label', text: entry.label }),
            el('span', { className: 'activity-panel__feed-time', text: ago }),
        ]);
    }

    _ensureRelationshipsSection() {
        if (this._relationshipsSectionEl && this._relationshipsBodyEl) return;
        const body = el('div', { className: 'activity-panel__rel-list' });
        const section = el('div', {
            className: 'activity-panel__section',
            style: { display: 'none' },
        }, [
            el('div', {
                className: 'activity-panel__section-title',
                text: 'Village Bonds',
                title: 'Bond warmth halves every 48 hours without a new meeting, message, or shared commit.',
            }),
            body,
        ]);
        this._mountSection('village-bonds', section);
        this._relationshipsSectionEl = section;
        this._relationshipsBodyEl = body;
        this._registerAgentSection(section);
    }

    /**
     * Surface the affinity the village already tracks. The service owns tier,
     * decay, and ranking semantics; this layer adds names and village voice.
     */
    _renderRelationships(agent) {
        if (!this._relationshipsSectionEl || !this._relationshipsBodyEl || !agent) return;
        const service = this._getAffinityService();
        const identityKey = this._biographyIdentityKey(agent);
        if (!identityKey) {
            this._relationshipsSectionEl.style.display = '';
            this._renderSignatures.relationships = 'empty';
            replaceChildren(this._relationshipsBodyEl, [this._emptyState('No shared work yet.')]);
            return;
        }
        const now = Date.now();
        const bonds = (service?.collaboratorsFor?.(identityKey, now) || [])
            .filter(bond => bond?.tier !== 'strangers' || Number(bond?.sharedCommits) > 0);
        this._relationshipsSectionEl.style.display = '';
        if (!bonds.length) {
            const signature = 'empty';
            if (signature === this._renderSignatures.relationships) return;
            this._renderSignatures.relationships = signature;
            replaceChildren(this._relationshipsBodyEl, [this._emptyState('No shared work yet.')]);
            return;
        }
        const shown = bonds.slice(0, PANEL_RELATIONSHIP_LIMIT);
        const nameByKey = this._identityDisplayNameMap();
        for (const bond of shown) {
            bond.name = nameByKey.get(bond.identityKey) || this._identityKeyDisplayName(bond.identityKey);
        }
        const overflow = bonds.length - shown.length;
        const signature = shown
            .map(b => `${b.identityKey}:${b.tier}:${b.warmth}:${b.sharedCommits}:${formatRelative(b.lastInteractionAt, now)}`)
            .join('|') + `+${overflow}`;
        if (signature === this._renderSignatures.relationships) return;
        this._renderSignatures.relationships = signature;
        const rows = shown.map(bond => this._relationshipRow(bond, now));
        if (overflow > 0) {
            rows.push(el('div', {
                className: 'activity-panel__rel-more',
                text: `+${overflow} more ${overflow === 1 ? 'name' : 'names'} in the village annals`,
            }));
        }
        replaceChildren(this._relationshipsBodyEl, rows);
    }

    _relationshipRow(bond, now = Date.now()) {
        const tier = bond?.tier === 'allies' || bond?.tier === 'acquaintances'
            ? bond.tier
            : 'strangers';
        const tierLabel = {
            allies: 'ally',
            acquaintances: 'acquaintance',
            strangers: 'stranger',
        }[tier];
        return el('div', { className: ['activity-panel__rel-row', `activity-panel__rel-row--${tier}`] }, [
            el('div', { className: 'activity-panel__rel-head' }, [
                el('span', { className: `activity-panel__rel-dot activity-panel__rel-dot--${tier}` }),
                el('span', { className: 'activity-panel__rel-name', text: bond.name }),
                el('span', { className: `activity-panel__rel-tier activity-panel__rel-tier--${tier}`, text: tierLabel }),
            ]),
            el('div', {
                className: 'activity-panel__rel-meta',
                text: relationshipLoreLine({ ...bond, tier }, now),
            }),
        ]);
    }

    /** Map live agents' biography identity keys to a display name, to resolve the other party. */
    _identityDisplayNameMap() {
        const map = new Map();
        const agents = this._getWorld()?.agents;
        if (agents?.values) {
            for (const agent of agents.values()) {
                const key = this._biographyIdentityKey(agent);
                if (!key || map.has(key)) continue;
                const name = agent.agentName || agent.name || agent.displayName || agent.id;
                if (name) map.set(key, String(name));
            }
        }
        return map;
    }

    /** Fallback display name parsed from an identity key (`named:provider:slug`). */
    _identityKeyDisplayName(identityKey) {
        const slug = String(identityKey || '').split(':').at(-1) || 'someone';
        return slug.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    }

    _ensureMessageEdgesSection() {
        if (this._messageEdgesSectionEl && this._messageEdgesBodyEl) return;
        const body = el('div', { className: 'activity-panel__messages' });
        const details = el('details', { className: 'activity-panel__journey-details' }, [
            el('summary', { className: 'activity-panel__journey-summary', text: 'Outgoing edges' }),
            body,
        ]);
        const section = el('div', {
            className: 'activity-panel__message-edges',
            style: { display: 'none' },
        }, [
            el('div', { className: 'activity-panel__section-title', text: 'Team Messages' }),
            details,
        ]);
        const messagesSection = this.dom.panelMessages?.closest?.('[data-section="messages"]');
        messagesSection?.appendChild(section);
        this._messageEdgesSectionEl = section;
        this._messageEdgesBodyEl = body;
        this._registerAgentSection(section);
    }

    _updateMessageEdges(agent) {
        if (!this._messageEdgesSectionEl || !this._messageEdgesBodyEl) return;
        if (this._mode !== 'agent' || !agent) {
            this._hasMessageEdges = false;
            this._syncMessagesSectionVisibility();
            return;
        }
        const messages = (Array.isArray(agent.sendMessages) ? agent.sendMessages : [])
            .slice(-PANEL_INTER_AGENT_MESSAGE_LIMIT);
        if (!messages.length) {
            this._hasMessageEdges = false;
            this._renderSignatures.messageEdges = '';
            this._syncMessagesSectionVisibility();
            return;
        }
        const signature = hashRows(messages, [
            row => row?.ts || 0,
            row => row?.recipient || row?.to || row?.recipientName || row?.recipient_name || row?.target || row?.targetAgentId || '',
            row => row?.summary || row?.text || row?.message || '',
        ]);
        this._hasMessageEdges = true;
        this._syncMessagesSectionVisibility();
        if (signature === this._renderSignatures.messageEdges) return;
        this._renderSignatures.messageEdges = signature;
        replaceChildren(this._messageEdgesBodyEl, [...messages].reverse().map(message => this._messageEdgeRow(message)));
    }

    _messageEdgeRow(message) {
        const target = this._messageTargetName(message);
        const text = message?.summary || message?.text || message?.message || message?.messageType || 'message';
        return el('div', { className: ['activity-panel__msg', 'activity-panel__msg--assistant'] }, [
            el('div', { className: 'activity-panel__msg-role', text: target }),
            el('div', { text: truncateText(text, 70) }),
        ]);
    }

    _messageTargetName(message) {
        const raw = String(
            message?.recipient
            || message?.to
            || message?.recipientName
            || message?.recipient_name
            || message?.target
            || message?.targetAgentId
            || message?.target_agent_id
            || ''
        ).trim();
        if (!raw) return 'Unknown';
        const normalized = raw.toLowerCase();
        const world = this._getWorld();
        for (const agent of world?.agents?.values?.() || []) {
            const candidates = [
                agent.id,
                agent.agentId,
                agent.agentName,
                agent.name,
                agent.displayName,
            ].map(value => String(value || '').trim().toLowerCase()).filter(Boolean);
            if (candidates.includes(normalized)) return agent.name || raw;
        }
        return raw;
    }

    _tokenCell(label, value) {
        return el('div', { className: 'activity-panel__token-cell' }, [
            el('span', { className: 'activity-panel__token-cell-label', text: label }),
            el('span', { className: 'activity-panel__token-cell-value', text: String(value) }),
        ]);
    }

    // ─── Selected-agent journey ────────────────────────

    _ensureJourneySection() {
        if (this._journeySectionEl && this._journeyBodyEl) return;
        // Always-visible headline sentence.
        const whyEl = el('div', { className: 'activity-panel__journey-why' });
        // Secondary rows live in a closed-by-default native disclosure.
        const detailsBody = el('div', { className: ['activity-panel__token-usage', 'activity-panel__journey'] });
        const details = el('details', { className: 'activity-panel__journey-details' }, [
            el('summary', { className: 'activity-panel__journey-summary', text: 'More detail' }),
            detailsBody,
        ]);
        const body = el('div', { className: 'activity-panel__journey-body' }, [
            whyEl,
            details,
        ]);
        const section = el('div', {
            className: 'activity-panel__section',
            style: { display: 'none' },
        }, [
            el('div', { className: 'activity-panel__section-title', text: 'Journey' }),
            body,
        ]);
        this._mountSection('journey', section);
        this._journeySectionEl = section;
        this._journeyBodyEl = body;
        this._journeyWhyEl = whyEl;
        this._journeyDetailsEl = details;
        this._journeyDetailsBodyEl = detailsBody;
        this._registerAgentSection(section);
    }

    _updateJourney(agent) {
        if (!this._journeySectionEl || !this._journeyBodyEl) return;
        if (this._mode !== 'agent' || !agent) {
            this._journeySectionEl.style.display = 'none';
            return;
        }

        const snapshot = this._getAgentBehaviorSnapshot(agent);
        const { why, rows } = this._agentJourneyRows(agent, snapshot);
        const signature = `${why}|${hashRows(rows, [
            row => row.label,
            row => row.value,
        ])}`;
        if (!why && !rows.length) {
            this._journeySectionEl.style.display = 'none';
            this._renderSignatures.journey = '';
            return;
        }
        this._journeySectionEl.style.display = '';
        if (signature === this._renderSignatures.journey) return;
        this._renderSignatures.journey = signature;

        // Headline sentence stays outside the disclosure, always visible.
        this._journeyWhyEl.textContent = why || '';
        this._journeyWhyEl.style.display = why ? '' : 'none';

        // Secondary rows live inside the closed-by-default disclosure.
        if (rows.length) {
            this._journeyDetailsEl.style.display = '';
            replaceChildren(this._journeyDetailsBodyEl, rows.map(row => this._journeyRow(row.label, row.value)));
        } else {
            this._journeyDetailsEl.style.display = 'none';
            replaceChildren(this._journeyDetailsBodyEl, []);
        }
    }

    _agentJourneyRows(agent, snapshot) {
        if (!snapshot) return { why: '', rows: [] };
        const behavior = snapshot.behavior || {};
        const currentIntent = behavior.currentIntent || {};
        const buildingType = behavior.building
            || snapshot.building
            || currentIntent.building
            || agent.lastKnownBuildingType
            || null;
        const buildingLabel = this._buildingLabel(buildingType);
        const state = snapshot.behaviorState || behavior.state || null;
        const phase = behavior.currentPhase || currentIntent.phase || null;
        const reason = this._formatReasonLabel(
            currentIntent.label
                || behavior.reason
                || snapshot.behaviorReason
                || currentIntent.reason
                || currentIntent.source
                || '',
        );
        const targetTile = behavior.targetTile || snapshot.targetTile || currentIntent.targetTile || null;
        const reservation = this._getVisitReservation(agent, snapshot);
        const breadcrumb = this._formatBreadcrumb(behavior.recentBuildings || snapshot.recentBuildings);
        const goal = this._formatGoalLabel(
            behavior.currentGoal
                || currentIntent.goal
                || snapshot.goal
                || snapshot.routeIntent?.goal,
        );
        const itinerary = this._formatItinerary(
            behavior.currentItinerary
                || currentIntent.itinerary
                || snapshot.itinerary
                || snapshot.routeIntent?.itinerary,
        );
        // #13 — an agent that needs action is waiting on the operator, not
        // running an errand: the headline never narrates a trip under the
        // call card. At rest it says where it waits; on the move it is hidden.
        const actionNeeded = isActionableStatus(agent.status);
        const stopped = !snapshot.moving && String(state || '').toLowerCase() !== 'traveling';
        const why = actionNeeded
            ? (stopped && buildingLabel ? `Waiting at ${buildingLabel}` : '')
            : this._journeyExplanation({
                state,
                moving: snapshot.moving,
                buildingLabel,
                phase,
                reason,
            });

        // The Why sentence is the always-visible headline; everything else is
        // secondary detail. Drop rows the sentence already conveys.
        const rows = [];
        if (goal) rows.push({ label: 'Goal', value: goal });
        // Only surface the standalone Building row when Why does not already name it.
        const whyNamesBuilding = !!(buildingLabel && why && why.includes(buildingLabel));
        if (buildingLabel && !whyNamesBuilding) rows.push({ label: 'Building', value: buildingLabel });

        // Reservation owns the target tile; suppress it in Route to avoid printing
        // the same tile twice.
        const reservationText = this._formatReservation(reservation, snapshot);
        const route = this._formatRoute({
            state,
            moving: snapshot.moving,
            targetTile: reservationText ? null : targetTile,
            waypointCount: snapshot.waypointCount,
        });
        if (route) rows.push({ label: 'Route', value: route });
        if (itinerary) rows.push({ label: 'Itinerary', value: itinerary });
        if (reason) rows.push({ label: 'Reason', value: reason });
        if (reservationText) rows.push({ label: 'Reservation', value: reservationText });
        if (breadcrumb) rows.push({ label: 'Breadcrumb', value: breadcrumb });
        return { why, rows };
    }

    _journeyExplanation({ state, moving, buildingLabel, phase, reason }) {
        const action = this._formatBehaviorAction(state, moving);
        const phaseLabel = this._formatPhaseLabel(phase);
        const destination = buildingLabel ? ` ${buildingLabel}` : '';
        const purpose = phaseLabel && phaseLabel !== 'Waiting' ? phaseLabel : reason;
        if (action && destination && purpose) return `${action}${destination} for ${purpose.toLowerCase()}`;
        if (action && destination) return `${action}${destination}`;
        if (action && purpose) return `${action} for ${purpose.toLowerCase()}`;
        return '';
    }

    _formatBehaviorAction(state, moving) {
        const normalized = String(state || '').toLowerCase();
        if (moving || normalized === 'traveling') return 'Moving to';
        if (normalized === 'performing') return 'Visiting';
        if (normalized === 'blocked') return 'Blocked near';
        if (normalized === 'cooldown') return 'Leaving';
        if (normalized === 'wandering' || normalized === 'roaming') return 'Roaming near';
        return '';
    }

    _formatRoute({ state, moving, targetTile, waypointCount }) {
        const parts = [];
        const stateLabel = BEHAVIOR_STATE_LABELS[String(state || '').toLowerCase()] || '';
        if (stateLabel) parts.push(stateLabel);
        else if (moving) parts.push('Moving');
        const tile = this._formatTile(targetTile);
        if (tile) parts.push(`target ${tile}`);
        const stops = Number(waypointCount);
        if (Number.isFinite(stops) && stops > 0) parts.push(`${stops} waypoint${stops === 1 ? '' : 's'}`);
        return parts.join(', ');
    }

    _formatReservation(reservation, snapshot) {
        if (!reservation && !snapshot?.reservationId) return '';
        const parts = [];
        const slot = reservation?.slotId || snapshot?.visitSlotId || '';
        if (slot) parts.push(`slot ${this._titleize(String(slot).replace(/[:/]+/g, ' ')).toLowerCase()}`);
        const tile = this._formatTile(reservation || snapshot?.targetTile);
        if (tile) parts.push(tile);
        const queueIndex = Number(reservation?.queueIndex);
        const queueDepth = Number(reservation?.queueDepth);
        if (Number.isFinite(queueIndex) && queueIndex > 0) {
            const position = queueIndex + 1;
            const total = Number.isFinite(queueDepth) && queueDepth >= 0
                ? Math.max(position, queueDepth + 1)
                : null;
            parts.push(Number.isFinite(queueDepth) && queueDepth > 0
                ? `queue ${position}/${total}`
                : `queue ${position}`);
        }
        if (reservation?.overflow || reservation?.queueOverflow) parts.push('overflow');
        if (!parts.length && snapshot?.reservationId) parts.push(String(snapshot.reservationId));
        return parts.join(', ');
    }

    _formatBreadcrumb(buildings) {
        const list = Array.isArray(buildings) ? buildings : [];
        const labels = list
            .slice(-JOURNEY_BREADCRUMB_LIMIT)
            .map(type => this._buildingLabel(type))
            .filter(Boolean);
        // Collapse consecutive duplicates (PORTAL > PORTAL > MINE > MINE → PORTAL > MINE).
        const deduped = labels.filter((label, index) => label !== labels[index - 1]);
        return deduped.join(' > ');
    }

    _formatGoalLabel(goal) {
        const key = String(goal || '')
            .trim()
            .replace(/([a-z])([A-Z])/g, '$1-$2')
            .replace(/[_\s]+/g, '-')
            .toLowerCase();
        return AGENT_GOAL_LABELS[key] || '';
    }

    _formatItinerary(itinerary) {
        const route = Array.isArray(itinerary?.route)
            ? itinerary.route
            : (Array.isArray(itinerary?.stops) ? itinerary.stops : []);
        if (route.length < 2) return '';
        const currentIndex = Number(itinerary?.currentIndex);
        return route
            .map((stop, index) => {
                const label = this._buildingLabel(
                    typeof stop === 'string'
                        ? stop
                        : (stop?.building || stop?.buildingType || stop?.type || stop?.id),
                );
                if (!label) return '';
                return Number.isFinite(currentIndex) && Math.round(currentIndex) === index
                    ? `${label} (now)`
                    : label;
            })
            .filter(Boolean)
            .join(' > ');
    }

    _formatTile(value) {
        const x = Number(value?.tileX);
        const y = Number(value?.tileY);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return '';
        return `tile ${Math.round(x)},${Math.round(y)}`;
    }

    _formatPhaseLabel(phase) {
        const key = String(phase || '').trim().toLowerCase();
        return BEHAVIOR_PHASE_LABELS[key] || this._titleize(key);
    }

    _formatReasonLabel(value) {
        const raw = String(value || '').trim();
        if (!raw) return '';
        const reasonKey = raw.toLowerCase().replace(/[_\s]+/g, '-');
        if (REASON_LABELS[reasonKey]) return REASON_LABELS[reasonKey];
        // Suppress raw/unmapped numeric codes (+135490, bare numbers, +/- digits).
        if (/^[+-]?\d+$/.test(raw)) return '';
        const normalized = raw.toLowerCase().replace(/[\/_-]+/g, ' ');
        const pushMatch = normalized.match(/\bpush\s+(failed|rejected|cancelled|canceled)\b/)
            || normalized.match(/\b(failed|rejected|cancelled|canceled)\s+push\b/);
        if (pushMatch) return PUSH_STATUS_LABELS[pushMatch[1]] || raw;
        return this._titleize(normalized);
    }

    _titleize(value) {
        return String(value || '')
            .replace(/[\/_-]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/\b\w/g, char => char.toUpperCase());
    }

    _buildingLabel(type) {
        const key = String(type || '').trim();
        if (!key) return '';
        const building = this._getBuildingByType(key);
        return building?.shortLabel || building?.label || this._titleize(key.replace(/^ambient:/, ''));
    }

    _getBuildingByType(type) {
        const world = this._getWorld();
        if (!world?.buildings) return null;
        if (typeof world.buildings.get === 'function') return world.buildings.get(type) || null;
        if (Array.isArray(world.buildings)) return world.buildings.find(building => building?.type === type) || null;
        return null;
    }

    _getAgentBehaviorSnapshot(agent) {
        const sprite = this._getAgentSprite(agent);
        if (!sprite || typeof sprite.getBehaviorDebugSnapshot !== 'function') return null;
        try {
            return sprite.getBehaviorDebugSnapshot() || null;
        } catch {
            return null;
        }
    }

    _getAgentSprite(agent) {
        if (!agent?.id) return null;
        return this._getRenderer()?.agentSprites?.get?.(agent.id) || null;
    }

    _getVisitReservation(agent, snapshot) {
        const allocator = this._getRenderer()?.visitTileAllocator;
        if (!allocator || typeof allocator.snapshot !== 'function') return null;
        let reservations = [];
        try {
            reservations = allocator.snapshot?.()?.reservations || [];
        } catch {
            reservations = [];
        }
        if (!Array.isArray(reservations) || !reservations.length) return null;
        const reservationId = snapshot?.reservationId;
        return reservations.find(reservation => (
            (reservationId && reservation.id === reservationId)
            || (agent?.id && reservation.agentId === agent.id)
        )) || null;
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
        this._syncMessagesSectionVisibility();
        this._applyActiveTab();
    }

    _ensureBuildingContentEl() {
        if (this._buildingContentEl && this._buildingContentEl.isConnected) return;
        const container = el('div', { className: 'activity-panel__building' });
        // Mount inside `.activity-panel__body` (the sole scroller) when present.
        if (this._bodyEl) {
            this._bodyEl.appendChild(container);
        } else {
            const header = this.panelEl.querySelector('.activity-panel__header');
            if (header && header.nextSibling) {
                this.panelEl.insertBefore(container, header.nextSibling);
            } else {
                this.panelEl.appendChild(container);
            }
        }
        this._buildingContentEl = container;
    }

    _teardownBuildingView() {
        this._cancelBuildingRefresh();
        this._buildingRenderer?.clear();
        this._buildingRenderer?.teardownCrest();
        if (this._buildingContentEl && this._buildingContentEl.parentNode) {
            this._buildingContentEl.parentNode.removeChild(this._buildingContentEl);
        }
        this._buildingContentEl = null;
        this._selectedBuilding = null;
        this._showAgentSections();
    }

    _renderBuildingView() {
        if (!this._selectedBuilding) return;
        this._renderBuildingSignal();
    }

    // One Building Sheet paint: read every source now (renderer snapshot,
    // Harbor, spend ledger, village state), build the model, let the renderer
    // reconcile. Also the 5 s fallback tick and the visibility resume.
    _renderBuildingSignal() {
        if (this._destroyed || this._mode !== 'building' || !this._buildingContentEl || !this._selectedBuilding) return;
        const model = buildBuildingPanelModel(this._buildingPanelInput(this._selectedBuilding, Date.now()));
        this._buildingRenderer?.renderHeader(model, {
            dom: this.dom,
            panelEl: this.panelEl,
            statusElapsedEl: this._statusElapsedEl,
        });
        this._buildingRenderer?.render(this._buildingContentEl, model);
    }

    _selectedBuildingType() {
        return this._mode === 'building' ? this._buildingKey(this._selectedBuilding) : '';
    }

    // Coalesce every synchronous building event (director + building signal +
    // presence + agent updates) into at most one paint per animation frame;
    // nothing while the tab is hidden (the visibility resume paints once).
    _scheduleBuildingRefresh() {
        if (this._destroyed || this._mode !== 'building' || document.hidden) return;
        if (this._buildingRefreshFrame !== null && this._buildingRefreshFrame !== undefined) return;
        const generation = ++this._buildingRefreshGeneration;
        const callback = () => {
            if (generation !== this._buildingRefreshGeneration) return;
            this._buildingRefreshFrame = null;
            if (this._destroyed || this._mode !== 'building' || document.hidden) return;
            this._renderBuildingSignal();
        };
        if (typeof requestAnimationFrame !== 'function') {
            // Browsers targeted by ClaudeVille provide rAF; a non-browser
            // harness paints at once instead of adding a timer.
            callback();
            return;
        }
        this._buildingRefreshFrame = requestAnimationFrame(callback);
    }

    _cancelBuildingRefresh() {
        this._buildingRefreshGeneration = (this._buildingRefreshGeneration || 0) + 1;
        const frame = this._buildingRefreshFrame;
        this._buildingRefreshFrame = null;
        if (frame !== null && frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    }

    _buildingPanelInput(building, now) {
        const type = this._buildingKey(building);
        const world = this._getWorld();
        let snapshot = null;
        try {
            snapshot = this._getRenderer()?.getBuildingPanelSnapshot?.(type, now) || null;
        } catch {
            snapshot = null;
        }
        const harbor = this._getHarborTraffic();
        const readsHarbor = type === 'harbor' || type === 'watchtower';
        // Pending commits and failed pushes fail independently.
        let harborPendingAvailable = typeof harbor?.getPendingRepoSummaries === 'function';
        let harborFailedAvailable = typeof harbor?.getFailedPushState === 'function';
        let harborRepos = [];
        let failedPushState = null;
        if (readsHarbor && harborPendingAvailable) {
            try {
                harborRepos = harbor.getPendingRepoSummaries() || [];
            } catch {
                harborRepos = [];
                harborPendingAvailable = false;
            }
        }
        if (readsHarbor && harborFailedAvailable) {
            try {
                failedPushState = harbor.getFailedPushState(now) || null;
            } catch {
                failedPushState = null;
                harborFailedAvailable = false;
            }
        }
        const harborAvailable = harborPendingAvailable && harborFailedAvailable;
        return {
            building,
            now,
            agents: world?.agents || [],
            repositorySources: readsHarbor ? world?.repositoryGitSources : null,
            occupants: snapshot ? snapshot.occupants : this._buildingOccupants(building),
            routeAgents: snapshot?.routeAgents || [],
            reservations: snapshot?.reservations || [],
            behaviorByAgentId: snapshot?.behaviorByAgentId || null,
            squads: snapshot?.squads || [],
            tavernPatrons: snapshot?.tavernPatrons || null,
            todosUpdatedAt: snapshot?.todosUpdatedAt || null,
            forgeWorkload: snapshot?.forgeWorkload || this._cachedBuildingReading(this._forgeWorkload, now),
            mineAssay: snapshot?.mineAssay || this._cachedBuildingReading(this._mineAssay, now),
            external: this._buildingExternalData(type),
            harborAvailable,
            harborPendingAvailable,
            harborFailedAvailable,
            harborRepos,
            failedPushState,
            harborCargo: type === 'harbor' && harborPendingAvailable ? this._harborCargoStatus([]) : null,
            harborState: type === 'harbor' ? (harbor?.state || null) : null,
            spend: type === 'mine' ? this._getSpendLedger() : null,
            villageState: type === 'watchtower' ? this._getVillageState() : null,
        };
    }

    // A cached event reading while it is at most a minute old; then unavailable.
    _cachedBuildingReading(reading, now) {
        if (!reading?.value) return null;
        const age = now - (reading.observedAt || 0);
        return age >= 0 && age <= BUILDING_EVENT_READING_TTL_MS ? reading.value : null;
    }

    _buildingOccupants(building) {
        const occupants = [];
        const world = this._getWorld();
        if (!building || !world?.agents?.values || typeof building.isAgentVisiting !== 'function') return occupants;
        for (const agent of world.agents.values()) {
            if (building.isAgentVisiting(agent)) occupants.push(agent);
        }
        return occupants;
    }

    _buildingExternalData(type) {
        const director = this._villageDirectorByType.get(type) || null;
        const signal = this._buildingSignalByType.get(type) || null;
        if (!director && !signal) return null;
        return this._mergeBuildingPayload(director || {}, signal || {});
    }

    _buildingKey(value) {
        const raw = value && typeof value === 'object'
            ? (value.type || value.buildingType || value.building || value.id || value.key)
            : value;
        return normalizeBuildingType(String(raw || '').trim().toLowerCase()) || '';
    }

    _isConfiguredBuildingKey(value) {
        const key = this._buildingKey(value);
        return !!key && (CONFIGURED_BUILDING_TYPES.has(key) || !!this._getBuildingByType(key));
    }

    _cacheBuildingPayload(payload, targetMap) {
        if (!targetMap) return;
        for (const [type, value] of this._buildingPayloadEntries(payload)) {
            const key = this._buildingKey(type);
            if (!this._isConfiguredBuildingKey(key) || !value || typeof value !== 'object') continue;
            const projected = this._projectBuildingPayload(value);
            if (Object.keys(projected).length) targetMap.set(key, projected);
            else targetMap.delete(key);
        }
    }

    // Each director snapshot is whole: a building it no longer names drops
    // out instead of keeping its last reading forever.
    // A per-building overlay older than the snapshot gives way to it (kept
    // only when its own `updatedAt` is newer than the snapshot's).
    _cacheVillageDirectorPayload(payload) {
        const next = new Map();
        this._cacheBuildingPayload(payload, next);
        this._villageDirectorByType = next;
        for (const [key, snapshot] of next) {
            const overlay = this._buildingSignalByType?.get(key);
            if (!overlay) continue;
            const overlayAt = Number(overlay.updatedAt) || 0;
            const snapshotAt = Number(snapshot.updatedAt) || 0;
            if (!(overlayAt > snapshotAt)) this._buildingSignalByType.delete(key);
        }
    }

    _buildingPayloadEntries(payload, depth = 0, budget = null) {
        const remaining = budget || { scanned: 0, entries: 0 };
        if (
            !payload
            || depth > 3
            || remaining.scanned >= BUILDING_PAYLOAD_SCAN_LIMIT
            || remaining.entries >= BUILDING_PAYLOAD_ENTRY_LIMIT
        ) return [];
        if (Array.isArray(payload)) {
            const entries = [];
            for (const item of payload) {
                if (
                    remaining.scanned >= BUILDING_PAYLOAD_SCAN_LIMIT
                    || remaining.entries >= BUILDING_PAYLOAD_ENTRY_LIMIT
                ) break;
                remaining.scanned++;
                entries.push(...this._buildingPayloadEntries(item, depth + 1, remaining));
            }
            return entries;
        }
        if (typeof payload !== 'object') return [];

        const directKey = this._payloadBuildingKey(payload);
        if (directKey) {
            remaining.entries++;
            return [[directKey, payload]];
        }

        const entries = [];
        const containerKeys = [
            'buildings',
            'buildingSignals',
            'building_signals',
            'signals',
            'selectedBuildingSignal',
            'directives',
            'director',
            'payload',
            'data',
        ];
        for (const containerKey of containerKeys) {
            const container = payload[containerKey];
            if (!container || typeof container !== 'object') continue;
            const directContainerKey = this._payloadBuildingKey(container);
            if (directContainerKey) {
                entries.push([directContainerKey, container]);
                remaining.entries++;
                continue;
            }
            if (Array.isArray(container)) {
                for (const item of container) {
                    if (
                        remaining.scanned >= BUILDING_PAYLOAD_SCAN_LIMIT
                        || remaining.entries >= BUILDING_PAYLOAD_ENTRY_LIMIT
                    ) break;
                    remaining.scanned++;
                    entries.push(...this._buildingPayloadEntries(item, depth + 1, remaining));
                }
                continue;
            }
            const directConfiguredKeys = new Set();
            for (const configuredType of CONFIGURED_BUILDING_TYPES) {
                if (
                    remaining.entries >= BUILDING_PAYLOAD_ENTRY_LIMIT
                    || !Object.prototype.hasOwnProperty.call(container, configuredType)
                ) continue;
                const configuredValue = container[configuredType];
                if (!configuredValue || typeof configuredValue !== 'object') continue;
                entries.push([configuredType, configuredValue]);
                directConfiguredKeys.add(configuredType);
                remaining.entries++;
            }
            for (const key in container) {
                if (!Object.prototype.hasOwnProperty.call(container, key)) continue;
                if (directConfiguredKeys.has(key)) continue;
                if (
                    remaining.scanned >= BUILDING_PAYLOAD_SCAN_LIMIT
                    || remaining.entries >= BUILDING_PAYLOAD_ENTRY_LIMIT
                ) break;
                remaining.scanned++;
                const value = container[key];
                if (value && typeof value === 'object') {
                    const mapKey = this._buildingKey(key);
                    if (this._isConfiguredBuildingKey(mapKey)) {
                        entries.push([mapKey, value]);
                        remaining.entries++;
                    } else {
                        entries.push(...this._buildingPayloadEntries(value, depth + 1, remaining));
                    }
                }
            }
        }
        if (entries.length) return entries;

        for (const key in payload) {
            if (!Object.prototype.hasOwnProperty.call(payload, key)) continue;
            if (
                remaining.scanned >= BUILDING_PAYLOAD_SCAN_LIMIT
                || remaining.entries >= BUILDING_PAYLOAD_ENTRY_LIMIT
            ) break;
            remaining.scanned++;
            const value = payload[key];
            if (this._looksLikeBuildingPayloadMapEntry(key, value)) {
                entries.push([this._buildingKey(key), value]);
                remaining.entries++;
            }
        }
        return entries;
    }

    _payloadBuildingKey(payload) {
        for (const key of ['building', 'buildingType', 'targetBuilding', 'targetBuildingType']) {
            const value = payload?.[key];
            if (value) return this._buildingKey(value);
        }
        for (const key of ['type', 'id', 'key']) {
            const value = payload?.[key];
            const buildingKey = this._buildingKey(value);
            if (buildingKey && (this._getBuildingByType(buildingKey) || this._buildingKey(this._selectedBuilding) === buildingKey)) {
                return buildingKey;
            }
        }
        return '';
    }

    _looksLikeBuildingPayloadMapEntry(key, value) {
        const buildingKey = this._buildingKey(key);
        if (!buildingKey || !value || typeof value !== 'object' || Array.isArray(value)) return false;
        if (!this._isConfiguredBuildingKey(buildingKey)) return false;
        if (this._getBuildingByType(buildingKey) || this._buildingKey(this._selectedBuilding) === buildingKey) return true;
        return this._hasAnyKey(value, [
            'count',
            'tier',
            'recencyScore',
            'headline',
            'summary',
            'message',
            'signal',
            'queue',
            'queued',
            'routes',
            'recentWork',
            'status',
            'state',
        ]);
    }

    _projectBuildingPayload(value, depth = 0, budget = null) {
        const remaining = budget || { nodes: 0, fields: 0, characters: 0 };
        if (
            depth > BUILDING_PAYLOAD_DEPTH_LIMIT
            || value === null
            || value === undefined
            || remaining.nodes >= BUILDING_PAYLOAD_NODE_LIMIT
        ) return {};
        if (typeof value !== 'object' || Array.isArray(value)) return {};
        remaining.nodes++;
        const projected = {};
        // The director's own building `type` rides at the top level only.
        if (depth === 0 && typeof value.type === 'string' && value.type.trim()) {
            projected.type = truncateText(value.type.trim(), 32);
        }
        for (const [key, fieldValue] of Object.entries(value)) {
            if (!BUILDING_PAYLOAD_FIELDS.has(key)) continue;
            if (remaining.fields >= BUILDING_PAYLOAD_FIELD_LIMIT) break;
            remaining.fields++;
            if (typeof fieldValue === 'string') {
                const available = BUILDING_PAYLOAD_CHARACTER_LIMIT - remaining.characters;
                if (available <= 0) continue;
                projected[key] = truncateText(
                    fieldValue.trim(),
                    Math.min(BUILDING_PAYLOAD_STRING_LIMIT, available),
                );
                remaining.characters += projected[key].length;
            } else if (typeof fieldValue === 'number') {
                if (Number.isFinite(fieldValue)) projected[key] = fieldValue;
            } else if (typeof fieldValue === 'boolean') {
                projected[key] = fieldValue;
            } else if (Array.isArray(fieldValue)) {
                const items = (BUILDING_PAYLOAD_TAIL_FIELDS.has(key)
                    ? fieldValue.slice(-BUILDING_PAYLOAD_TOOL_LIMIT)
                    : fieldValue.slice(0, BUILDING_PAYLOAD_ARRAY_LIMIT))
                    .map(item => {
                        if (typeof item === 'string') {
                            const available = BUILDING_PAYLOAD_CHARACTER_LIMIT - remaining.characters;
                            if (available <= 0) return null;
                            const projectedItem = truncateText(
                                item.trim(),
                                Math.min(BUILDING_PAYLOAD_STRING_LIMIT, available),
                            );
                            remaining.characters += projectedItem.length;
                            return projectedItem;
                        }
                        if (typeof item === 'number') return Number.isFinite(item) ? item : null;
                        if (typeof item === 'boolean') return item;
                        if (item && typeof item === 'object') {
                            const nested = this._projectBuildingPayload(item, depth + 1, remaining);
                            return Object.keys(nested).length ? nested : null;
                        }
                        return null;
                    })
                    .filter(item => item !== null);
                if (items.length) projected[key] = items;
            } else if (fieldValue && typeof fieldValue === 'object') {
                const nested = this._projectBuildingPayload(fieldValue, depth + 1, remaining);
                if (Object.keys(nested).length) projected[key] = nested;
            }
        }
        return projected;
    }

    _mergeBuildingPayload(base, overlay) {
        const merged = { ...(base || {}), ...(overlay || {}) };
        for (const key of ['signal', 'status', 'state', 'queue', 'route', 'routes', 'recent', 'recentWork', 'activity']) {
            const left = base?.[key];
            const right = overlay?.[key];
            if (left && right && typeof left === 'object' && typeof right === 'object' && !Array.isArray(left) && !Array.isArray(right)) {
                merged[key] = { ...left, ...right };
            }
        }
        return merged;
    }

    _hasAnyKey(source, keys) {
        if (!source || typeof source !== 'object') return false;
        return keys.some(key => this._hasOwn(source, key));
    }

    _hasOwn(source, key) {
        return Object.prototype.hasOwnProperty.call(source, key);
    }

    _buildingRow(label, value) {
        return el('div', { className: 'activity-panel__token-row' }, [
            el('span', { className: 'activity-panel__token-label', text: label }),
            el('span', { className: 'activity-panel__token-value', text: String(value) }),
        ]);
    }

    _journeyRow(label, value) {
        return el('div', { className: 'activity-panel__journey-row' }, [
            el('div', { className: 'activity-panel__journey-label', text: label }),
            el('div', { className: 'activity-panel__journey-value', text: String(value) }),
        ]);
    }

    _getWorld() {
        return this._dependencies.world?.() || null;
    }

    _getRenderer() {
        return this._dependencies.renderer?.() || null;
    }

    _getHarborTraffic() {
        return this._dependencies.harborTraffic?.() || this._getRenderer()?.harborTraffic || null;
    }

    _getSpendLedger() {
        return this._dependencies?.spendLedger?.() || null;
    }

    // The App's reduced state, else the latest `village:state` broadcast.
    _getVillageState() {
        return this._dependencies?.villageState?.() || this._latestVillageState || null;
    }

    _getBiographyService() {
        return this._dependencies.biographyService?.() || null;
    }

    _getAffinityService() {
        return this._dependencies.affinityService?.() || null;
    }

    _biographyIdentityKey(agent) {
        return this._getBiographyService()?.identityKeyFor?.(agent) || AgentBiography.identityKeyFor(agent);
    }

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
            () => this._stopPolling(),
            () => this._stopBuildingPolling(),
            () => this._cancelBuildingRefresh(),
            () => this._stopPanelKeyboardHandling(),
            () => this._flushExitCleanup(),
            () => this._teardownHeroPortrait(),
            () => this._teardownBuildingView(),
            () => this._buildingRenderer?.destroy(),
            () => { this._buildingRenderer = null; },
            () => this._elapsedUnsubscribe?.(),
            () => { this._elapsedUnsubscribe = null; },
            () => this._callAgeUnsubscribe?.(),
            () => { this._callAgeUnsubscribe = null; },
            () => this._clearCausalWaterfallSubscriptions(),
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
        this._buildingSignalByType.clear();
        this._villageDirectorByType.clear();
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
        this._hasTranscriptMessages = false;
        this._hasMessageEdges = false;
        this._messageEdgesBodyEl = null;
        this._executionTreeSectionEl = null;
        this._executionTreeBodyEl = null;
        this._causalWaterfallSectionEl = null;
        this._causalWaterfallSummaryEl = null;
        this._causalWaterfallBodyEl = null;
        this._causalWaterfallRows = [];
        this._causalWaterfallToolHistory = [];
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
