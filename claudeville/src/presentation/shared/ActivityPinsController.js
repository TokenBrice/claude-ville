import { eventBus } from '../../domain/events/DomainEvent.js';
import { EVENTS } from '../../domain/events/eventNames.js';
import { sessionCost, TokenUsage } from '../../domain/value-objects/TokenUsage.js';
import { isDetailStale, sessionDetailsService } from './SessionDetailsService.js';
import { el, replaceChildren } from './DomSafe.js';
import { formatCost, costSourceTitle, hashRows } from './Formatters.js';
import { emitAgentSelected } from './AgentSelection.js';
import { toolCategory } from '../../domain/services/ToolIdentity.js';
import { agentStatusWord, currentToolPresentation, pixelIcon, statusPresentation } from './AgentPresentation.js';
import { contextWindowLimitForModel } from './ModelVisualIdentity.js';
import { departed, chromeIcon } from './ActivityPanelShared.js';

const PIN_COMPARE_REFRESH_INTERVAL = 200;
const PIN_COMPARE_LIMIT = 2;
const PINNED_AGENTS_STORAGE_KEY = 'claudeville.pinnedAgents';
const PIN_ICON_PATH = 'M2 0h4v1H2zM3 1h2v2H3zM1 3h6v1H1zM3 4h2v2H3zM3 6h1v2H3z';

export function initializePins(panel) {
    panel._pinRefreshTimer = null;
    panel._pinRefreshAt = -Infinity;
    panel._pinRefreshFetchPending = false;
    panel._pinStripEl = null;
    panel._pinToggleBtn = null;
    panel._pinFetchSeq = 0;
    const rendererPinnedIds = panel._getRenderer()?.getPinnedAgentIds?.() || [];
    panel._pinned = new Set(rendererPinnedIds.length ? rendererPinnedIds : loadPinnedAgentIds());
    panel._pinnedDetails = new Map();
    panel._pinIdentities = new Map();
    panel._pinCompareDirty = true;
}

export function bindPinActions(panel) {
    panel._onPinToggleClick = () => {
        if (panel._mode === 'agent' && panel.currentAgent) {
            panel._togglePinnedAgent(panel.currentAgent);
        }
    };
    panel._onPinStripClick = (event) => {
        const cell = event.target?.closest?.('.activity-panel__pin-cell');
        const id = cell?.dataset?.agentId;
        if (!id || !panel._pinStripEl?.contains(cell)) return;
        const agent = panel._getWorld()?.agents?.get?.(id);
        if (agent) emitAgentSelected(agent);
    };
    panel._listeners.listen(panel._pinStripEl, 'click', panel._onPinStripClick);
    panel._listeners.listen(panel._pinToggleBtn, 'click', panel._onPinToggleClick);
}

export function publishPinnedAgents(panel) {
    eventBus.emit(EVENTS.AGENTS_PINS_CHANGED, {
        pinnedAgentIds: [...panel._pinned].slice(0, PIN_COMPARE_LIMIT),
    });
}

export function replacePinnedAgent(panel, fromId, toId) {
    if (!panel._pinned.has(fromId)) return;
    const nextPinned = new Set();
    for (const id of panel._pinned) {
        nextPinned.add(id === fromId ? toId : id);
    }
    panel._pinned = nextPinned;
    panel._pinnedDetails.delete(fromId);
    panel._pinIdentities.delete(fromId);
    persistPinnedAgentIds(panel);
    publishPinnedAgents(panel);
    panel._refreshPinCompare({ fetch: true });
}

function loadPinnedAgentIds() {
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

function persistPinnedAgentIds(panel) {
    try {
        globalThis.localStorage?.setItem(PINNED_AGENTS_STORAGE_KEY, JSON.stringify([...panel._pinned].slice(0, PIN_COMPARE_LIMIT)));
    } catch { /* ignore */ }
}

export function ensurePinCompare(panel) {
    if (panel._pinStripEl && panel._pinToggleBtn) return;
    const header = panel.panelEl?.querySelector('.activity-panel__header');
    if (!panel._pinStripEl) {
        const strip = el('div', {
            className: 'activity-panel__pin-strip',
            style: { display: 'none' },
        });
        if (header) panel.panelEl.insertBefore(strip, header);
        else panel.panelEl?.appendChild(strip);
        panel._pinStripEl = strip;
    }
    if (!panel._pinToggleBtn && panel.closeBtn?.parentNode) {
        const button = el('button', {
            className: ['activity-panel__icon-btn', 'activity-panel__pin-toggle'],
            title: 'Pin agent for comparison',
            ariaLabel: 'Pin agent for comparison',
            style: { display: 'none' },
        }, [chromeIcon(PIN_ICON_PATH)]);
        button.type = 'button';
        button.setAttribute('aria-pressed', 'false');
        panel.closeBtn.parentNode.insertBefore(button, panel.closeBtn);
        panel._pinToggleBtn = button;
    }
}

export function togglePinnedAgent(panel, agent) {
    if (!agent?.id) return;
    if (panel._pinned.has(agent.id)) {
        panel._pinned.delete(agent.id);
        panel._pinnedDetails.delete(agent.id);
    } else {
        while (panel._pinned.size >= PIN_COMPARE_LIMIT) {
            const [oldest] = panel._pinned;
            panel._pinned.delete(oldest);
            panel._pinnedDetails.delete(oldest);
        }
        panel._pinned.add(agent.id);
    }
    persistPinnedAgentIds(panel);
    publishPinnedAgents(panel);
    panel._refreshPinCompare({ fetch: true });
    if (panel._mode !== null) panel._updatePinToggle(agent);
}

export function updatePinToggle(panel, agent) {
    if (!panel._pinToggleBtn) return;
    if (panel._mode !== 'agent' || !agent?.id) {
        panel._pinToggleBtn.style.display = 'none';
        panel._pinToggleBtn.setAttribute('aria-pressed', 'false');
        return;
    }
    const pinned = panel._pinned.has(agent.id);
    panel._pinToggleBtn.style.display = '';
    panel._pinToggleBtn.classList.toggle('activity-panel__pin-toggle--active', pinned);
    panel._pinToggleBtn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
    const label = pinned
        ? 'Pinned: remove agent from comparison'
        : 'Pin agent for comparison';
    panel._pinToggleBtn.title = label;
    panel._pinToggleBtn.setAttribute('aria-label', label);
}

export function schedulePinCompareRefresh(panel, { fetch = false } = {}) {
    if (panel._destroyed) return;
    if (fetch) panel._pinRefreshFetchPending = true;
    const now = Date.now();
    const elapsed = now - panel._pinRefreshAt;
    if (elapsed >= PIN_COMPARE_REFRESH_INTERVAL && !panel._pinRefreshTimer) {
        panel._pinRefreshAt = now;
        const shouldFetch = panel._pinRefreshFetchPending;
        panel._pinRefreshFetchPending = false;
        panel._refreshPinCompare({ fetch: shouldFetch });
        return;
    }
    if (panel._pinRefreshTimer) return;
    const delay = Math.max(0, PIN_COMPARE_REFRESH_INTERVAL - elapsed);
    panel._pinRefreshTimer = setTimeout(() => {
        panel._pinRefreshTimer = null;
        if (panel._destroyed) return;
        panel._pinRefreshAt = Date.now();
        const shouldFetch = panel._pinRefreshFetchPending;
        panel._pinRefreshFetchPending = false;
        panel._refreshPinCompare({ fetch: shouldFetch });
    }, delay);
}

export function cancelPinCompareRefresh(panel) {
    if (panel._pinRefreshTimer) {
        clearTimeout(panel._pinRefreshTimer);
        panel._pinRefreshTimer = null;
    }
    panel._pinRefreshFetchPending = false;
}

export function refreshPinCompare(panel, { fetch = false } = {}) {
    if (panel._destroyed) return;
    panel._pinRefreshAt = Date.now();
    if (fetch) panel._cancelPinCompareRefresh();
    const world = panel._getWorld();
    let identityChanged = false;
    for (const [id, key] of panel._pinIdentities) {
        const agent = panel._pinned.has(id) ? world?.agents?.get?.(id) : null;
        if (!agent || sessionDetailsService.getSessionDetailKey(agent) !== key) {
            panel._pinIdentities.delete(id);
            panel._pinnedDetails.delete(id);
            identityChanged = true;
        }
    }
    for (const id of panel._pinned) {
        const agent = world?.agents?.get?.(id);
        if (agent && !panel._pinIdentities.has(id)) {
            panel._pinIdentities.set(id, sessionDetailsService.getSessionDetailKey(agent));
            identityChanged = true;
        }
    }
    if (identityChanged) panel._pinFetchSeq++;
    panel._pinCompareDirty = true;
    if (panel._mode === null) return;
    panel._renderPinCompare();
    if (fetch) panel._fetchPinnedDetails();
}

function pinDetailsSignature(panel) {
    const world = panel._getWorld();
    return JSON.stringify([...panel._pinned].map(id => {
        const agent = world?.agents?.get?.(id);
        return [id, agent ? sessionDetailsService.getSessionDetailKey(agent) : null];
    }));
}

export async function fetchPinnedDetails(panel) {
    if (panel._destroyed) return;
    if (panel._mode === null || document.hidden) {
        panel._pinCompareDirty = true;
        return;
    }
    const seq = ++panel._pinFetchSeq;
    const signature = pinDetailsSignature(panel);
    const pinnedAgents = [...panel._pinned]
        .map(id => panel._getWorld()?.agents?.get?.(id))
        .filter(agent => agent && !departed(agent) && agent.id !== panel._heldDepartedId);
    if (!pinnedAgents.length) {
        panel._renderPinCompare();
        return;
    }
    try {
        const details = await sessionDetailsService.fetchSessionDetailsBatch(pinnedAgents);
        if (panel._destroyed || seq !== panel._pinFetchSeq || signature !== pinDetailsSignature(panel)) return;
        if (panel._mode === null) {
            panel._pinCompareDirty = true;
            return;
        }
        for (const [agentId, detail] of details) {
            if (panel._pinned.has(agentId) && detail) panel._pinnedDetails.set(agentId, detail);
        }
        panel._renderPinCompare();
    } catch {
        if (!panel._destroyed && seq === panel._pinFetchSeq && signature === pinDetailsSignature(panel)) {
            if (panel._mode === null) panel._pinCompareDirty = true;
            else panel._renderPinCompare();
        }
    }
}

export function renderPinCompare(panel) {
    if (panel._destroyed) return;
    if (panel._mode === null) {
        panel._pinCompareDirty = true;
        return;
    }
    panel._pinCompareDirty = false;
    if (!panel._pinStripEl) return;
    const ids = [...panel._pinned].slice(0, PIN_COMPARE_LIMIT);
    if (!ids.length) {
        panel._pinStripEl.style.display = 'none';
        replaceChildren(panel._pinStripEl, []);
        panel._renderSignatures.pins = '';
        return;
    }

    const world = panel._getWorld();
    const rows = ids.map(id => {
        const agent = world?.agents?.get?.(id) || null;
        const detail = panel._pinnedDetails.get(id) || null;
        const tool = currentToolPresentation(agent);
        const status = agent ? { ...statusPresentation(agent.status), label: agentStatusWord(agent) } : null;
        const tokenUsage = panel._tokenUsageForPin(agent, detail);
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
    panel._pinStripEl.style.display = '';
    if (signature === panel._renderSignatures.pins) return;
    panel._renderSignatures.pins = signature;
    replaceChildren(panel._pinStripEl, rows.map(row => panel._pinCell(row)));
}

export function tokenUsageForPin(agent, detail) {
    const detailUsage = isDetailStale(detail)
        ? null
        : (detail?.tokenUsage || detail?.tokens || detail?.usage);
    return TokenUsage.normalize(
        detailUsage
        || agent?.tokens
        || null
    );
}

export function pinCell(row) {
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
