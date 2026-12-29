import { eventBus } from '../../domain/events/DomainEvent.js';
import { EVENTS } from '../../domain/events/eventNames.js';
import { normalizeBuildingType } from '../../config/buildings.js';
import { el, replaceChildren } from './DomSafe.js';
import { hashRows } from './Formatters.js';
import { normalizeRepoBranch } from './GitEventIdentity.js';
import { harborCommitCargo, normalizeHarborPanelEvent } from './HarborPanelEvents.js';
import { buildBuildingPanelModel } from './BuildingPanelModel.js';
import { BuildingPanelRenderer } from './BuildingPanelRenderer.js';
import { marginaliaGlyph } from './ActivityPanelShared.js';

const PANEL_GIT_EVENT_LIMIT = 6;
const BUILDING_SIGNAL_REFRESH_INTERVAL = 5000;
// A cached `building:mine-assay` / `building:forge-workload` reading.
const BUILDING_EVENT_READING_TTL_MS = 60_000;

export function initializeBuildingHost(panel) {
    panel._selectedBuilding = null;
    // Building Sheet: the latest event-pushed readings (fallbacks for the
    // renderer snapshot and the App getters) and one pending refresh frame.
    panel._mineAssay = null;
    panel._forgeWorkload = null;
    panel._latestVillageState = null;
    panel._buildingRefreshFrame = null;
    panel._buildingRefreshGeneration = 0;
    panel._buildingPollTimer = null;
    // Building-mode content container is created on demand and inserted after the header.
    panel._buildingContentEl = null;
    panel._buildingRenderer = new BuildingPanelRenderer({ getWorld: () => panel._getWorld() });
}

export function bindBuildingEvents(panel, onVillageDirector) {
    panel._onBuildingSelected = (building) => {
        if (building) panel.showBuilding(building);
    };
    panel._onBuildingDeselected = () => {
        if (panel._mode === 'building') panel.hide();
    };
    panel._onBuildingPresence = () => scheduleBuildingRefresh(panel);
    // Each building reading refreshes only the building that shows it.
    // Event readings carry their arrival time: a fresh snapshot reading
    // wins, and a cached one expires after BUILDING_EVENT_READING_TTL_MS.
    panel._onMineAssay = (assay) => {
        panel._mineAssay = assay && typeof assay === 'object' ? { value: assay, observedAt: Date.now() } : null;
        if (panel._selectedBuildingType() === 'mine') scheduleBuildingRefresh(panel);
    };
    panel._onForgeWorkload = (workload) => {
        panel._forgeWorkload = workload && typeof workload === 'object' ? { value: workload, observedAt: Date.now() } : null;
        if (panel._selectedBuildingType() === 'forge') scheduleBuildingRefresh(panel);
    };
    panel._onVillageState = (state) => {
        panel._latestVillageState = state && typeof state === 'object' ? state : null;
        if (panel._selectedBuildingType() === 'watchtower') scheduleBuildingRefresh(panel);
    };
    panel._listeners.add(eventBus.on(EVENTS.BUILDING_SELECTED, panel._onBuildingSelected));
    panel._listeners.add(eventBus.on(EVENTS.BUILDING_DESELECTED, panel._onBuildingDeselected));
    panel._listeners.add(eventBus.on(EVENTS.BUILDING_ACTIVE_AGENTS, panel._onBuildingPresence));
    panel._listeners.add(eventBus.on(EVENTS.VILLAGE_DIRECTOR, onVillageDirector));
    panel._listeners.add(eventBus.on(EVENTS.BUILDING_MINE_ASSAY, panel._onMineAssay));
    panel._listeners.add(eventBus.on(EVENTS.BUILDING_FORGE_WORKLOAD, panel._onForgeWorkload));
    panel._listeners.add(eventBus.on(EVENTS.VILLAGE_STATE, panel._onVillageState));
}

export function bindHarborEvents(panel) {
    // #9 — a ship departing or docking changes the Harbor Log's labels
    // without touching the agent's events.
    panel._onHarborUpdated = () => {
        if (panel._mode === 'agent' && panel.currentAgent) panel._updateHarborLog(panel.currentAgent);
        const type = panel._selectedBuildingType();
        if (type === 'harbor' || type === 'watchtower') scheduleBuildingRefresh(panel);
    };
    panel._listeners.add(eventBus.on(EVENTS.HARBOR_UPDATED, panel._onHarborUpdated));
}

export function selectBuilding(panel, building) {
    // Another building: its sections, handles and pending frame go first.
    if (panel._mode === 'building' && buildingKey(panel._selectedBuilding) !== buildingKey(building)) {
        cancelBuildingRefresh(panel);
        panel._buildingRenderer?.clear();
    }
    panel._mode = 'building';
    panel._selectedBuilding = building;
    if (panel.panelEl?.dataset) panel.panelEl.dataset.mode = 'building';
}

export function startBuildingPolling(panel) {
    stopBuildingPolling(panel);
    if (document.hidden || panel._mode !== 'building') return;
    panel._buildingPollTimer = setInterval(() => {
        if (panel._mode !== 'building') return;
        panel._renderBuildingSignal();
        panel._fetchPinnedDetails();
    }, BUILDING_SIGNAL_REFRESH_INTERVAL);
}

export function stopBuildingPolling(panel) {
    if (panel._buildingPollTimer) {
        clearInterval(panel._buildingPollTimer);
        panel._buildingPollTimer = null;
    }
}

export function ensureBuildingContentEl(panel) {
    if (panel._buildingContentEl && panel._buildingContentEl.isConnected) return;
    const container = el('div', { className: 'activity-panel__building' });
    // Mount inside `.activity-panel__body` (the sole scroller) when present.
    if (panel._bodyEl) {
        panel._bodyEl.appendChild(container);
    } else {
        const header = panel.panelEl.querySelector('.activity-panel__header');
        if (header && header.nextSibling) {
            panel.panelEl.insertBefore(container, header.nextSibling);
        } else {
            panel.panelEl.appendChild(container);
        }
    }
    panel._buildingContentEl = container;
}

export function teardownBuildingView(panel) {
    cancelBuildingRefresh(panel);
    panel._buildingRenderer?.clear();
    panel._buildingRenderer?.teardownCrest();
    if (panel._buildingContentEl && panel._buildingContentEl.parentNode) {
        panel._buildingContentEl.parentNode.removeChild(panel._buildingContentEl);
    }
    panel._buildingContentEl = null;
    panel._selectedBuilding = null;
    panel._showAgentSections();
}

export function renderBuildingView(panel) {
    if (!panel._selectedBuilding) return;
    panel._renderBuildingSignal();
}

// One Building Sheet paint: read every source now (renderer snapshot,
// Harbor, spend ledger, village state), build the model, let the renderer
// reconcile. Also the 5 s fallback tick and the visibility resume.
export function renderBuildingSignal(panel) {
    if (panel._destroyed || panel._mode !== 'building' || !panel._buildingContentEl || !panel._selectedBuilding) return;
    const model = buildBuildingPanelModel(panel._buildingPanelInput(panel._selectedBuilding, Date.now()));
    panel._buildingRenderer?.renderHeader(model, {
        dom: panel.dom,
        panelEl: panel.panelEl,
        statusElapsedEl: panel._statusElapsedEl,
    });
    panel._buildingRenderer?.render(panel._buildingContentEl, model);
}

export function selectedBuildingType(panel) {
    return panel._mode === 'building' ? buildingKey(panel._selectedBuilding) : '';
}

// Coalesce every synchronous building event (director + building signal +
// presence + agent updates) into at most one paint per animation frame;
// nothing while the tab is hidden (the visibility resume paints once).
export function scheduleBuildingRefresh(panel) {
    if (panel._destroyed || panel._mode !== 'building' || document.hidden) return;
    if (panel._buildingRefreshFrame !== null && panel._buildingRefreshFrame !== undefined) return;
    const generation = ++panel._buildingRefreshGeneration;
    const callback = () => {
        if (generation !== panel._buildingRefreshGeneration) return;
        panel._buildingRefreshFrame = null;
        if (panel._destroyed || panel._mode !== 'building' || document.hidden) return;
        panel._renderBuildingSignal();
    };
    if (typeof requestAnimationFrame !== 'function') {
        // Browsers targeted by ClaudeVille provide rAF; a non-browser
        // harness paints at once instead of adding a timer.
        callback();
        return;
    }
    panel._buildingRefreshFrame = requestAnimationFrame(callback);
}

export function cancelBuildingRefresh(panel) {
    panel._buildingRefreshGeneration = (panel._buildingRefreshGeneration || 0) + 1;
    const frame = panel._buildingRefreshFrame;
    panel._buildingRefreshFrame = null;
    if (frame !== null && frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
}

export function buildingPanelInput(panel, building, now) {
    const type = buildingKey(building);
    const world = panel._getWorld();
    let snapshot = null;
    try {
        snapshot = panel._getRenderer()?.getBuildingPanelSnapshot?.(type, now) || null;
    } catch {
        snapshot = null;
    }
    const harbor = getHarborTraffic(panel);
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
        occupants: snapshot ? snapshot.occupants : buildingOccupants(panel, building),
        routeAgents: snapshot?.routeAgents || [],
        reservations: snapshot?.reservations || [],
        behaviorByAgentId: snapshot?.behaviorByAgentId || null,
        squads: snapshot?.squads || [],
        tavernPatrons: snapshot?.tavernPatrons || null,
        todosUpdatedAt: snapshot?.todosUpdatedAt || null,
        forgeWorkload: snapshot?.forgeWorkload || cachedBuildingReading(panel._forgeWorkload, now),
        mineAssay: snapshot?.mineAssay || cachedBuildingReading(panel._mineAssay, now),
        harborAvailable,
        harborPendingAvailable,
        harborFailedAvailable,
        harborRepos,
        failedPushState,
        harborCargo: type === 'harbor' && harborPendingAvailable ? harborCargoStatus(panel, []) : null,
        harborState: type === 'harbor' ? (harbor?.state || null) : null,
        spend: type === 'mine' ? getSpendLedger(panel) : null,
        villageState: type === 'watchtower' ? getVillageState(panel) : null,
    };
}

// A cached event reading while it is at most a minute old; then unavailable.
function cachedBuildingReading(reading, now) {
    if (!reading?.value) return null;
    const age = now - (reading.observedAt || 0);
    return age >= 0 && age <= BUILDING_EVENT_READING_TTL_MS ? reading.value : null;
}

function buildingOccupants(panel, building) {
    const occupants = [];
    const world = panel._getWorld();
    if (!building || !world?.agents?.values || typeof building.isAgentVisiting !== 'function') return occupants;
    for (const agent of world.agents.values()) {
        if (building.isAgentVisiting(agent)) occupants.push(agent);
    }
    return occupants;
}

function buildingKey(value) {
    const raw = value && typeof value === 'object'
        ? (value.type || value.buildingType || value.building || value.id || value.key)
        : value;
    return normalizeBuildingType(String(raw || '').trim().toLowerCase()) || '';
}

function getHarborTraffic(panel) {
    return panel._dependencies.harborTraffic?.() || panel._getRenderer()?.harborTraffic || null;
}

function getSpendLedger(panel) {
    return panel._dependencies?.spendLedger?.() || null;
}

// The App's reduced state, else the latest `village:state` broadcast.
function getVillageState(panel) {
    return panel._dependencies?.villageState?.() || panel._latestVillageState || null;
}

export function ensureHarborLogSection(panel) {
    if (panel._harborLogSectionEl && panel._harborLogBodyEl) return;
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
    panel._mountSection('harbor-log', section);
    panel._harborLogSectionEl = section;
    panel._harborLogBodyEl = body;
    panel._registerAgentSection(section);
}

export function updateHarborLog(panel, agent) {
    if (!panel._harborLogSectionEl || !panel._harborLogBodyEl) return;
    if (panel._mode !== 'agent' || !agent) {
        panel._harborLogSectionEl.style.display = 'none';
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
        panel._harborLogSectionEl.style.display = 'none';
        panel._renderSignatures.harborLog = '';
        return;
    }
    // #9 — the cargo state (docked / sailed / published) is part of what
    // a row says, so it is part of the signature: a departure, or the
    // harbor's publication evidence landing, re-renders the rows. PR and
    // checks rows re-render on their action, outcome and number.
    const cargo = harborCargoStatus(panel, events);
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
    panel._harborLogSectionEl.style.display = '';
    if (signature === panel._renderSignatures.harborLog) return;
    panel._renderSignatures.harborLog = signature;
    replaceChildren(panel._harborLogBodyEl, events.map(event => harborLogRow(event, cargo)));
}

// U-P5 — a commit is `unpushed` while its ship is docked and `pushed` once
// it has sailed; the dock is the truth while a hull lives. Phase 3 — the
// `pushed` state is sticky: after the hull retires (or never animated,
// under reduced motion) the harbor's publication evidence (published
// shas/ids, else the commit's own lane replay floor) keeps it.
function harborCargoStatus(panel, events = []) {
    const state = getHarborTraffic(panel)?.state || null;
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

function harborLogRow(event, cargo = new Map()) {
    if (event?.type === 'pr' || event?.type === 'checks') return harborForgeRow(event);
    const status = gitEventStatus(event, cargo);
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
function harborForgeRow(event) {
    const tone = harborForgeTone(event);
    const subject = event.type === 'pr'
        ? (event.title || (event.branch ? normalizeRepoBranch(event.branch) : ''))
        : [event.pr ? `PR #${event.pr}` : '', event.source === 'run' ? 'workflow run' : 'PR checks', event.watch ? 'watched' : '']
            .filter(Boolean).join(' · ');
    const subjectEl = el('span', { className: 'activity-panel__token-value activity-panel__harbor-subject' }, [
        event.url ? harborExternalLink(event.url, subject || event.url) : el('span', { text: subject }),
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
function harborExternalLink(url, text) {
    const link = el('a', { className: 'activity-panel__harbor-link', text, title: url });
    link.setAttribute('href', url);
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
    return link;
}

function harborForgeTone(event) {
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

function gitEventStatus(event, cargo = new Map()) {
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
