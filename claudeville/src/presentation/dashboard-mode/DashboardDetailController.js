import { isClaudeSubagent } from '../../application/SpendLedger.js';
import { SESSION_DETAIL_REFRESH_INTERVAL } from '../../config/constants.js';
import { i18n } from '../../config/i18n.js';
import { normalizeCostSource, sessionCost, TokenUsage } from '../../domain/value-objects/TokenUsage.js';
import { detailFreshnessLabel, replaceDetailRows, toolHistoryNodes, toolHistorySignature } from '../shared/AgentPresentation.js';
import { replaceChildren } from '../shared/DomSafe.js';
import { collisionsForAgent, costSourceTitle, formatCost, formatTokens, formatToolDetail, workingSetForAgent } from '../shared/Formatters.js';
import { isDetailStale, sessionDetailsService } from '../shared/SessionDetailsService.js';
import { annotateMendBrackets, toolExitChip } from '../shared/ToolHistoryView.js';
import { leadIdFor } from './DashboardObservers.js';
import { paintSessionStrip, STRIP_HEIGHT, STRIP_WIDTH } from './ObservedCallTape.js';

const DASHBOARD_TOOL_HISTORY_LIMIT = 12;

export function ownCost(agent, usage) {
    const cost = sessionCost(agent, usage);
    const source = normalizeCostSource(cost.source);
    if (cost.usd === null) return { usd: null, source, unknownModel: false, short: '—', title: 'Cost unavailable' };
    return {
        usd: cost.usd,
        source,
        unknownModel: cost.unknownModel === true,
        short: `${source === 'provider' ? '' : '≈'}${formatCost(cost.usd)}`,
        title: costSourceTitle(cost, agent.provider || 'provider'),
    };
}

// Index each relationship once per batch. The cost rollup follows the same
// bounded ancestry as the session figures, even for cyclic provider data.
export function indexCrew(agents, roster = agents?.values() || [], changed = null) {
    const direct = new Map();
    const folded = new Map();
    const descendants = new Map();
    const add = (map, id, member) => {
        if (!map.has(id)) map.set(id, []);
        map.get(id).push(member);
    };
    for (const member of roster) {
        const id = String(member.id);
        const refreshLeads = changed?.has(id);
        const parent = String(member.parentSessionId || '');
        if (parent && parent !== id) {
            add(direct, parent, member);
            if (refreshLeads) changed.add(parent);
        }
        const lead = leadIdFor(member);
        if (!lead) continue;
        add(folded, lead, member);
        let above = lead;
        const seen = new Set([id]);
        while (above && !seen.has(above) && seen.size <= 9) {
            seen.add(above);
            add(descendants, above, member);
            if (refreshLeads) changed.add(above);
            above = leadIdFor(agents.get(above));
        }
    }
    return { direct, folded, descendants };
}

// A Claude session's own total, or its `crewCost`, holds every subagent that ran
// inside it, but no MCP job or delegate.
function inSessionFigure(agent, agents) {
    let one = agent;
    for (let depth = 0; one && isClaudeSubagent(one) && depth < 8; depth++) {
        one = agents.get(leadIdFor(one));
        if (one?.cost?.includesSubagents || one?.crewCost) return true;
    }
    return false;
}

/**
 * What a lead's crew cost beyond the lead's own figure, helpers of helpers
 * included: the server's figure for its own subagents, those that left included
 * (`agent.crewCost`), else the listed ones, unless the lead's total covers them,
 * plus every listed job and delegate. Null without a priced helper to add.
 */
function crewCost(lead, agents, index = indexCrew(agents)) {
    if (!agents) return null;
    const leadId = String(lead?.id || '');
    const crew = { usd: 0, helpers: 0, unpriced: 0, estimated: false, partial: false };
    const addServed = ({ usd, agents: helpers, availability }) => {
        crew.usd += usd;
        crew.helpers += helpers;
        crew.estimated = true;
        crew.partial ||= availability === 'partial';
    };
    if (lead?.crewCost && !lead.cost?.includesSubagents) addServed(lead.crewCost);
    for (const member of index.descendants.get(leadId) || []) {
        if (inSessionFigure(member, agents)) continue;
        const cost = sessionCost(member);
        if (cost.usd === null) {
            crew.unpriced++;
            continue;
        }
        crew.helpers++;
        crew.estimated ||= cost.source !== 'provider';
        if (member.crewCost && !cost.includesSubagents) {
            crew.usd += ownShare(member, cost.usd);
            addServed(member.crewCost);
        } else crew.usd += cost.usd;
    }
    return crew.helpers ? crew : null;
}

// A `partial` total holds an unknown part of what the crew spent: only what the
// session's own tokens cost is surely its own.
function ownShare(agent, usd) {
    if (agent.cost?.availability !== 'partial') return usd;
    return Math.min(usd, TokenUsage.estimateCost(agent.tokens, agent.model, agent.provider).usd ?? usd);
}

/**
 * UI-4 — the row's TOKENS cell: new tokens first (input, output and cache
 * writes, the top bar's measure), cache reads second, so scanning rows for
 * "who is burning" ranks by work, not by context size times turns.
 */
export function rowTokenCells(rawUsage) {
    const usage = TokenUsage.normalize(rawUsage);
    if (usage.availability === 'unavailable') return { newShort: '—', cacheShort: '', title: 'Usage unavailable' };
    const fresh = formatTokens(TokenUsage.newTokens(usage));
    const cache = usage.cacheRead > 0 ? formatTokens(usage.cacheRead) : '';
    return {
        newShort: fresh,
        cacheShort: cache ? `+${cache}` : '',
        title: `${fresh} new tokens (input, output, cache writes)${cache ? ` · ${cache} cache reads` : ''}${usage.availability === 'partial' ? ' · partial' : ''}`,
    };
}

export function usageFooterFor(agent, detailUsage, agents, crewIndex) {
    const usage = TokenUsage.normalize(detailUsage || agent?.tokens || null);
    const cells = rowTokenCells(usage);
    const own = ownCost(agent, usage);
    const crew = crewCost(agent, agents, crewIndex);
    const total = crew ? Math.max(own.usd || 0, ownShare(agent, own.usd || 0) + crew.usd) : own.usd;
    const approximate = own.source !== 'provider' || crew?.estimated === true;
    const served = Boolean(agent?.crewCost || agent?.cost?.includesSubagents);
    const crewTitle = crew
        ? `${agent.cost?.availability === 'partial' ? `≈${formatCost(total - crew.usd)}` : own.short} for this session + ${crew.estimated ? '≈' : ''}${formatCost(crew.usd)} for ${crew.helpers} ${served ? '' : 'listed '}${crew.helpers === 1 ? 'helper' : 'helpers'}${crew.unpriced ? ` (${crew.unpriced} more without a cost)` : ''}; ${served ? 'subagents that have left are counted' : 'helpers that have left are not counted'}${crew.partial ? ', but some are not read yet' : ''} · `
        : '';
    return {
        tokens: cells.title,
        cost: total === null ? 'Cost unavailable' : `${approximate ? '~' : ''}${formatCost(total)}`,
        tokensShort: cells.newShort,
        cacheShort: cells.cacheShort,
        partial: usage.availability === 'partial',
        costShort: total === null ? '—' : `${approximate ? '≈' : ''}${formatCost(total)}`,
        crewShort: !crew ? '' : crew.partial ? 'some crew' : 'with crew',
        ownCostShort: own.short,
        costTitle: `${crewTitle}${own.title}`,
        source: total === null ? 'unavailable' : own.source,
        unknownModel: own.unknownModel,
        sortValues: {
            tokens: usage.availability === 'unavailable' ? null : TokenUsage.newTokens(usage),
            cost: total,
        },
    };
}

// Two agents editing one file in one checkout. A lead's file read by its
// helper, or one file edited in two worktrees, is routine and stays muted.
export function isEditClash(collision) {
    return collision?.kind === 'write-write';
}

function setText(el, value) {
    const next = value == null ? '' : String(value);
    if (el && el.textContent !== next) el.textContent = next;
}

function setStyle(el, prop, value) {
    if (el && el.style[prop] !== value) el.style[prop] = value;
}

// Poll only the selected session. Keep transcript observations after the
// service evicts a cache entry so a failed refresh can still show its age.
export class DashboardDetailController {
    constructor({ world, cards, tapes, usage, isActive, candidates, syncInlineChips, renderUsage, paintTape }) {
        this.world = world;
        this.cards = cards;
        this._tapes = tapes;
        this.detailUsage = usage;
        this.isActive = isActive;
        this.candidates = candidates;
        this.syncInlineChips = syncInlineChips;
        this.renderUsage = renderUsage;
        this.paintTape = paintTape;
        this.toolHistories = new Map();
        this._detailObservations = new Map();
        this.toolHistoryRenderSignatures = new Map();
        this._generation = 0;
        this._fetchingGeneration = null;
        this._timer = null;
    }

    invalidate() {
        this._generation++;
        this.detailUsage.clear();
    }

    clear() {
        this.invalidate();
        this.toolHistories.clear();
        this._detailObservations.clear();
        this.toolHistoryRenderSignatures.clear();
    }

    remove(id) {
        this.toolHistories.delete(id);
        this._detailObservations.delete(id);
        this.detailUsage.delete(id);
        this.toolHistoryRenderSignatures.delete(id);
    }

    start() {
        this.stop();
        void this.refresh();
        this._timer = setInterval(() => this.refresh(), SESSION_DETAIL_REFRESH_INTERVAL);
    }

    stop() {
        clearInterval(this._timer);
        this._timer = null;
        this._generation++;
    }

    async refresh() {
        const generation = this._generation;
        if (!this.isActive() || this._fetchingGeneration === generation || document.hidden) return;
        this._fetchingGeneration = generation;
        try {
            const [selected] = this.candidates();
            if (!selected) return;
            const id = selected.id;
            const requestedStamp = sessionDetailsService.detailStamp(selected);
            let details;
            try {
                details = await sessionDetailsService.fetchSessionDetailsBatch([selected]);
            } catch {
                // A failed refresh leaves the previous observation visible.
            }
            if (!this.isActive() || generation !== this._generation) return;
            const agent = this.world.agents.get(id);
            if (!agent) return;
            const data = details?.get(id);
            const card = this.cards.get(id);
            if (!data) {
                const observed = this._detailObservations.get(id);
                if (observed) observed.failed = true;
                if (card && !this.toolHistories.has(id)) this._renderDetailError(card, id);
                if (card) this.updateStaleBadge(card, agent);
                return;
            }
            const cache = sessionDetailsService.detailCacheState(agent);
            const stale = isDetailStale(data) || cache?.serverStale === true;
            const stamp = stale ? null : (cache?.entry?.stamp ?? requestedStamp);
            this._detailObservations.set(id, {
                at: cache?.entry?.at ?? Date.now(),
                freshness: data.freshness,
                stale,
                stamp,
            });
            const usage = data.tokenUsage || data.tokens || data.usage || null;
            if (stale) this.detailUsage.delete(id);
            else this.detailUsage.set(id, { stamp, usage, stale: false });
            if (card) this.renderUsage(card, agent);

            // The strip places every fetched call. The list shows the newest.
            const history = Array.isArray(data.toolHistory) ? data.toolHistory : [];
            this.toolHistories.set(id, history);
            if (card) {
                this.renderToolHistory(card, id, history);
                this.updateStaleBadge(card, agent);
                this.paintTape(card);
                this.paintStrip(card, id);
            }
        } finally {
            if (this._fetchingGeneration === generation) this._fetchingGeneration = null;
        }
    }

    render(card, agent) {
        const history = this.toolHistories.get(agent.id);
        if (history) this.renderToolHistory(card, agent.id, history);
        this.renderUsage(card, agent);
        this.updateStaleBadge(card, agent);
    }

    currentUsage(agent) {
        // A live update can supersede an accepted detail between polls, and a
        // server-declared stale fallback must never replace live WS telemetry.
        const detail = this.detailUsage.get(agent.id);
        const current = detail
            && !detail.stale
            && !isDetailStale(detail.usage)
            && detail.stamp === sessionDetailsService.detailStamp(agent);
        return current ? detail.usage : null;
    }

    cachedToolHistory(agentId) {
        const local = this.toolHistories.get(agentId);
        if (Array.isArray(local)) return local;
        const agent = this.world?.agents?.get?.(agentId);
        const cached = agent ? sessionDetailsService.detailCacheState(agent)?.value?.toolHistory : null;
        return Array.isArray(cached) ? cached : null;
    }

    // 9.11 — the selected row's session strip: built the first time the row
    // is selected (never for every row), repainted on the tape clock, on a
    // tape change and when a transcript fetch lands.
    paintStrip(cardEl, id, now = Date.now()) {
        if (document.hidden) return;
        const refs = cardEl?._elements;
        if (!refs?.strip || !this._tapes) return;
        if (!refs.stripCanvas) {
            const canvas = document.createElement('canvas');
            canvas.width = STRIP_WIDTH;
            canvas.height = STRIP_HEIGHT;
            canvas.className = 'dash-card__strip-canvas';
            canvas.setAttribute('aria-hidden', 'true');
            refs.strip.insertBefore(canvas, refs.stripAxis);
            refs.stripCanvas = canvas;
        }
        const history = this.toolHistories.get(id) || null;
        const hasObserved = this._tapes.hasObservedActivity([id], now);
        const signature = [
            this._tapes.signature(id, now),
            hasObserved ? '1' : '0',
            history ? toolHistorySignature(history, { limit: history.length, detailLength: 0 }) : 'pending',
        ].join('|');
        if (refs.stripCanvas._stripSignature === signature) return;
        refs.stripCanvas._stripSignature = signature;
        const { drawn, coveredFrom } = paintSessionStrip(refs.stripCanvas, this._tapes.cells(id, now), history || [], now);
        refs.strip.hidden = coveredFrom === null && !hasObserved;
        // The fetch returns a contiguous tail of the transcript: the count is
        // exact only when that tail reaches back past the 10-minute window.
        let count = 'loading';
        if (history && coveredFrom === null) count = 'no calls fetched';
        else if (history) count = coveredFrom === 0 ? `${drawn} in 10 min` : `last ${drawn} fetched`;
        setText(refs.stripCount, count);
        refs.strip.title = 'Ticks: tool calls from the fetched transcript at their own times; the rail marks the span it covers. Blocks: calls this tab observed, 15 s per column.';
    }

    renderWorkingSet(cardEl, agent) {
        const container = cardEl._elements?.workingSet;
        if (!container) return;
        const workingSet = workingSetForAgent(agent);
        const collisions = collisionsForAgent(agent);
        container.hidden = !workingSet.length && !collisions.length;
        const summary = cardEl._elements?.workSummary;
        const writes = workingSet.filter(item => item.op === 'write').length;
        const reads = workingSet.filter(item => item.op === 'read').length;
        // The row names its loudest kind: an edit clash, a shared file, then
        // one that only meets at merge.
        const clashes = collisions.filter(isEditClash);
        const shared = collisions.filter(collision => collision.kind !== 'write-write-worktree');
        const loudest = [clashes, shared, collisions].find(group => group.length) || [];
        const overlapText = !loudest.length ? '' : `${loudest.length} ${shared.length ? 'overlap' : 'at merge'}`;
        const leadPath = loudest[0]?.path || workingSet[0]?.path || '';
        const counts = [writes ? `${writes} write` : '', reads ? `${reads} read` : ''].filter(Boolean);
        const prefix = overlapText || counts.join(' · ');
        const summaryText = leadPath
            ? `${prefix}${prefix ? ' · ' : ''}${formatToolDetail(leadPath, { max: 38, projectPath: agent.projectPath || '' })}`
            : '—';
        setText(summary, summaryText);
        if (summary) summary.title = leadPath;
        summary?.parentElement?.classList.toggle('dash-card__work-cell--collision', clashes.length > 0);
        // W4.4 (F4/R11) — compact inline chip in NOW whenever the wide WORKING SET
        // column is below the 30 % grid allocation threshold.
        const uniqueFiles = new Set(workingSet.map(item => item?.path).filter(Boolean)).size;
        const inlineWork = uniqueFiles > 0
            ? `${uniqueFiles} ${uniqueFiles === 1 ? 'file' : 'files'}`
            : overlapText;
        cardEl._inlineWorkText = inlineWork;
        cardEl._inlineWorkCollision = clashes.length > 0;
        cardEl._inlineWorkTitle = summaryText;
        this.syncInlineChips(cardEl);
        const signature = JSON.stringify([workingSet, collisions]);
        if (container._workingSetSignature === signature) return;
        container._workingSetSignature = signature;

        const title = document.createElement('div');
        title.className = 'dash-card__tools-title';
        title.textContent = 'WORKING SET';
        const rows = document.createElement('div');
        rows.className = 'dash-card__tool-list';
        if (!workingSet.length) {
            const empty = document.createElement('div');
            empty.className = 'dash-card__tool-detail';
            empty.textContent = 'no file activity recorded';
            rows.appendChild(empty);
        } else {
            for (const item of workingSet) {
                const row = document.createElement('div');
                row.className = 'dash-card__tool-detail';
                row.textContent = `${String(item.op).toUpperCase()} · ${item.path}`;
                row.title = item.path;
                rows.appendChild(row);
            }
        }
        for (const collision of collisions) {
            const others = collision.agents
                .filter(id => String(id) !== String(agent.id))
                .map(id => this.world.agents.get(String(id))?.name || String(id));
            const row = document.createElement('div');
            row.className = 'dash-card__tool-detail';
            row.textContent = collision.kind === 'write-write-worktree'
                ? `MEETS AT MERGE: ${collision.path} with ${others.join(', ')} in another worktree`
                : `OVERLAP: ${collision.path} with ${others.join(', ')}`;
            row.style.color = isEditClash(collision)
                ? 'var(--cv-status-errored, #e06c5b)'
                : 'var(--cv-text-muted, #8b8b9e)';
            rows.appendChild(row);
        }
        replaceChildren(container, [title, rows]);
    }

    _renderDetailError(cardEl, agentId) {
        delete cardEl.dataset.loading;
        if (this.toolHistoryRenderSignatures.get(agentId) === '__error__') return;
        this.toolHistoryRenderSignatures.set(agentId, '__error__');
        // 4.1 — the error notice needs its container back if an earlier empty
        // history collapsed it.
        setStyle(cardEl._elements.tools, 'display', '');
        const errorEl = document.createElement('div');
        errorEl.className = 'dash-card__tool-error';
        errorEl.textContent = 'Session details unavailable';
        replaceChildren(cardEl._elements.toolList, [errorEl]);
    }

    updateStaleBadge(cardEl, agent) {
        const badge = cardEl._elements?.staleBadge;
        if (!badge) return;
        const hasDetail = this.toolHistories.has(agent.id) || this.detailUsage.has(agent.id);
        let cacheState = hasDetail ? sessionDetailsService.detailCacheState(agent) : null;
        const observed = this._detailObservations.get(agent.id);
        if (hasDetail && observed && (!cacheState?.hasEntry || observed.failed || observed.stale || observed.stamp !== sessionDetailsService.detailStamp(agent))) {
            cacheState = {
                hasEntry: true,
                isFresh: false,
                serverStale: observed.stale === true,
                matchesSnapshot: false,
                entry: observed,
                value: { freshness: observed.freshness, stale: observed.stale === true },
            };
        }
        const label = detailFreshnessLabel(agent, cacheState);
        setText(badge, label);
        setStyle(badge, 'display', label ? '' : 'none');
    }

    renderToolHistory(cardEl, agentId, tools) {
        const refs = cardEl._elements;
        if (!refs?.toolList) return;
        delete cardEl.dataset.loading;
        const listEl = refs.toolList;
        const limited = (tools || []).slice(-DASHBOARD_TOOL_HISTORY_LIMIT);

        const signature = toolHistorySignature(limited, {
            limit: DASHBOARD_TOOL_HISTORY_LIMIT,
            detailLength: 60,
        });
        const exitSignature = limited
            .map(row => (Number.isFinite(Number(row?.toolExitCode)) ? row.toolExitCode : ''))
            .join(',');
        const historySignature = `${signature}|${exitSignature}`;

        if (this.toolHistoryRenderSignatures.get(agentId) === historySignature) return;
        this.toolHistoryRenderSignatures.set(agentId, historySignature);

        // 4.1 — no tool history: collapse the whole tools block (skeleton and
        // "No tool usage" copy included) so cards stay compact. The block
        // returns as soon as real history or an error notice arrives.
        if (limited.length === 0) {
            setStyle(refs.tools, 'display', 'none');
            replaceChildren(listEl, []);
            return;
        }
        setStyle(refs.tools, 'display', '');

        const nodes = toolHistoryNodes(limited, {
            limit: DASHBOARD_TOOL_HISTORY_LIMIT,
            detailLength: 60,
            emptyText: i18n.t('noToolUsage'),
            emptyClass: 'dash-card__loading',
            itemClass: 'dash-card__tool-item',
            iconClass: 'dash-card__tool-item-icon',
            nameClass: 'dash-card__tool-item-name',
            detailClass: 'dash-card__tool-item-detail',
            timeClass: 'dash-card__tool-item-time',
            includeCategoryClasses: true,
            formatDetail: detail => formatToolDetail(detail, {
                max: 60,
                projectPath: this.world.agents.get(agentId)?.projectPath || '',
            }),
        });
        const newestFirst = [...limited].reverse();
        nodes.forEach((node, index) => {
            const chip = toolExitChip(newestFirst[index], 'dash-card__tool');
            if (chip) node.querySelector('summary')?.appendChild(chip);
        });
        replaceDetailRows(listEl, nodes);
        const agent = this.world?.agents?.get?.(agentId);
        annotateMendBrackets(listEl, [...listEl.children], limited, {
            agentId,
            provider: agent?.provider || '',
            classPrefix: 'dash-card__tool',
        });
    }
}
