import { TokenUsage } from '../../domain/value-objects/TokenUsage.js';
import { formatCost, formatNumber, shortProjectName } from './Formatters.js';
import { el, replaceChildren } from './DomSafe.js';
import { DisposerRegistry } from './DisposerRegistry.js';
import { emitAgentSelected } from './AgentSelection.js';
import { providerPresentation } from './AgentPresentation.js';
import {
    bindPopoverDismiss,
    clockLabel,
    focusWithoutScroll,
    setAttr,
    setText,
} from './TopBarPopoverController.js';

export function usageCoverage(agents = []) {
    const counts = { observed: 0, partial: 0, unavailable: 0 };
    for (const agent of agents) {
        const availability = TokenUsage.normalize(agent?.tokens).availability;
        counts[availability]++;
    }
    return counts;
}

function unpriced(total) {
    return total?.unpricedTokens > 0 || total?.costState === 'unavailable' || total?.costState === 'partial';
}

function spendLabel(total, day = null) {
    const hourly = Boolean(day);
    const cost = hourly ? total.costPerHour : total.cost;
    const partial = unpriced(total) || (!total.costState && unpriced(day));
    if (partial && !(cost > 0)) return '— unpriced';
    return `~${formatCost(cost)}${hourly ? '/h' : ''}${partial ? ' (partly unpriced)' : ''}`;
}

function providerLabel(provider) {
    if (!provider || String(provider).toLowerCase() === 'unknown') return 'Unknown';
    return providerPresentation(provider).badge.label;
}

function projectLabels(rows) {
    const names = new Map();
    const counts = new Map();
    for (const row of rows || []) {
        const name = row.key === 'unattributed' ? 'Unattributed' : shortProjectName(row.key, 'Unattributed');
        names.set(row.key, name);
        counts.set(name, (counts.get(name) || 0) + 1);
    }
    for (const row of rows || []) {
        const name = names.get(row.key);
        if ((counts.get(name) || 0) < 2 || row.key === 'unattributed') continue;
        const parts = String(row.key).replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
        names.set(row.key, parts.slice(-2).join('/'));
    }
    return names;
}

// The project and provider rows with a live agent priced at the default
// rate, gathered in one pass over the roster.
export function defaultRatedKeys(world) {
    const projects = new Set();
    const providers = new Set();
    for (const agent of world?.agents?.values?.() || []) {
        if (agent.cost?.unknownModel !== true) continue;
        projects.add(String(agent.repoRoot || agent.projectPath || '').trim() || 'unattributed');
        providers.add(String(agent.provider || '').trim().toLowerCase() || 'unknown');
    }
    return { projects, providers };
}

export function buildSpendSection(title, rows, projects, defaultRated) {
    const section = el('section', {
        className: `topbar__spend-section topbar__spend-section--${projects ? 'projects' : 'providers'}`,
    });
    section.appendChild(el('div', {
        text: title,
        className: 'topbar__spend-section-heading',
    }));

    const visible = (rows || []).slice(0, 5);
    const labels = projects ? projectLabels(rows) : null;
    if (visible.length === 0) {
        section.appendChild(el('div', {
            text: 'No sessions observed',
            className: 'topbar__spend-empty',
        }));
        return section;
    }

    for (const row of visible) {
        const name = projects
            ? labels.get(row.key)
            : providerLabel(row.key);
        const burning = row.burnRate && row.burnRate.tokensPerHour > 0;
        const activeNoSpend = row.activeSessions > 0 && row.tokens === 0 && row.cost === 0 && !unpriced(row);
        const unknownRate = defaultRated[projects ? 'projects' : 'providers'].has(row.key);
        const primary = burning
            ? `${formatNumber(Math.round(row.burnRate.tokensPerHour))}/h · ${spendLabel(row.burnRate, row)}`
            : activeNoSpend ? 'WATCHING · no spend observed' : 'QUIET';
        const detail = `${formatNumber(row.tokens)} tokens · ${spendLabel(row)}`;
        section.appendChild(el('div', {
            dataset: { tip: `${projects ? row.key : `${name} provider`} · ${detail} · estimated API rates · revision ${TokenUsage.rateRevision}` },
            className: 'topbar__spend-row',
        }, [
            el('div', {
                text: `${row.activeSessions > 0 ? '◆' : '·'} ${name}`,
                className: `topbar__spend-name${row.activeSessions > 0 ? ' topbar__spend-name--active' : ''}`,
            }),
            el('div', {}, [
                el('div', {
                    text: primary,
                    className: `topbar__spend-primary${burning ? ' topbar__spend-primary--burning' : ''}`,
                }),
                el('div', {
                    text: detail,
                    className: 'topbar__spend-detail',
                }),
                unknownRate ? ' ' : null,
                unknownRate ? el('span', { className: 'dash-card__provider-badge', text: 'default rate' }) : null,
            ]),
        ]));
    }
    if (rows.length > visible.length) {
        section.appendChild(el('div', {
            text: `+${rows.length - visible.length} quieter ${projects ? 'projects' : 'providers'}`,
            className: 'topbar__spend-more',
        }));
    }
    return section;
}

// UI-12: today's spend per job, a lead with its whole crew, costliest first,
// then by new tokens. A live lead's row is a button that selects it; one
// that left keeps its banked row, read-only, under the name it last wore.
export function buildSpendJobsSection(rows, world) {
    const section = el('section', {
        className: 'topbar__spend-section topbar__spend-section--sessions',
    });
    section.appendChild(el('div', {
        text: 'JOBS',
        className: 'topbar__spend-section-heading',
    }));
    const visible = rows.slice(0, 5);
    if (visible.length === 0) {
        section.appendChild(el('div', {
            text: 'No job spend observed',
            className: 'topbar__spend-empty',
        }));
        return section;
    }
    for (const row of visible) {
        const agent = row.live ? world?.agents?.get?.(row.key) || null : null;
        const name = agent?.displayName || row.name || 'Unnamed session';
        const project = row.project === 'unattributed' ? 'Unattributed' : shortProjectName(row.project, 'Unattributed');
        const where = `${project} · ${providerLabel(row.provider)}${row.crew > 0 ? ` · crew of ${row.crew}` : ''}`;
        const children = [
            el('span', {
                text: `${agent ? '◆' : '·'} ${name}`,
                className: `topbar__spend-name${agent ? ' topbar__spend-name--active' : ''}`,
            }),
            el('span', { text: where, className: 'topbar__spend-detail' }),
            el('span', {
                text: `${spendLabel(row)} · ${formatNumber(row.tokens)} tokens`,
                className: 'topbar__spend-figures',
            }),
        ];
        const tip = `${name} · ${where} · today ${formatNumber(row.tokens)} new tokens, `
            + `+${formatNumber(row.cacheRead)} cache reads, ${spendLabel(row)} at estimated API rates `
            + `(revision ${TokenUsage.rateRevision})`
            + (row.crew > 0 && !unpriced(row) ? `, of which the crew ~${formatCost(row.crewCost)}` : '')
            + ` · ${agent ? 'click to select' : 'left the village'}`;
        const node = el(agent ? 'button' : 'div', {
            className: 'topbar__spend-session',
            dataset: { tip, agentId: agent ? row.key : undefined },
        }, children);
        if (agent) node.type = 'button';
        section.appendChild(node);
    }
    if (rows.length > visible.length) {
        section.appendChild(el('div', {
            text: `+${rows.length - visible.length} quieter jobs`,
            className: 'topbar__spend-more',
        }));
    }
    return section;
}

export function isSpendPanelOpen(host) {
    return Boolean(host?._spendPanelEl && host._spendPanelEl.style.display !== 'none');
}

// UI-12: the open popover follows the ledger but holds still under the
// pointer or a focused row, so a ranked session row is never replaced or
// reordered between the press and the click.
function isSpendPanelHeld(panel) {
    if (!panel) return false;
    const active = document.activeElement;
    return panel.matches?.(':hover') === true || Boolean(active && active !== panel && panel.contains(active));
}

// Today's observed spend and the live burn rate — the numbers that answer
// "am I burning tokens?" (quota headroom stands in the World, on the
// Runic Tide-Terrace).
export function renderSpendSummary(host, pending) {
    const now = Date.now();
    const today = host.spendLedger?.current?.(now) || { tokens: 0, cacheRead: 0, cost: 0 };
    const coverage = usageCoverage(host.world?.agents?.values?.() || []);
    const incomplete = coverage.partial + coverage.unavailable;
    host._coverageNote = [
        incomplete ? `Partial coverage: ${coverage.partial} partial, ${coverage.unavailable} unavailable among current sessions.` : '',
        unpriced(today) ? 'Some observed tokens have no price.' : '',
    ].filter(Boolean).join(' ');
    setText(host.els?.tokens, pending ? '–' : formatNumber(today.tokens));
    host.els?.rateWrap?.classList.toggle('topbar__seg-stat--zero', !pending && !(today.tokens > 0));

    // Two 11px lines beside the total keep partial coverage visible even
    // with all three incident buckets and a known oldest wait.
    const rate = host.spendLedger?.burnRate?.(now);
    const spendPanelOpen = isSpendPanelOpen(host);
    const rateText = rate ? `${formatNumber(Math.round(rate.tokensPerHour))}/h` : '';
    setText(host.els?.rate, pending ? '' : [rateText, unpriced(today) ? 'unpriced' : incomplete ? 'partial' : ''].filter(Boolean).join('\n'));
    // UI-15: a day whose count began late says when (`TOKENS SINCE 18:45`),
    // and the tooltip who counted: the server, page open or not, or without
    // it this browser alone.
    const observed = host.spendLedger?.coverage?.(now);
    const since = Number(observed?.since);
    const sinceText = Number.isFinite(since) && since > (Number(observed?.dayStart) || 0) + 60_000
        ? clockLabel(since) : '';
    setText(host.els?.tokensLabel, sinceText ? `TOKENS SINCE ${sinceText}` : 'TOKENS SEEN TODAY');
    if (host.els?.rateWrap) {
        const counted = observed?.fromServer
            ? 'New tokens today (cache reads excluded), counted by the ClaudeVille server whether or not a page was open'
            : 'New tokens seen today (cache reads excluded) while ClaudeVille was open in this browser';
        const seen = `${counted}${sinceText ? `, since ${sinceText}` : ''}`;
        host.els.rateWrap.dataset.tip = rate
            ? `${seen}, current cost ${spendLabel(rate, today)} at estimated API rates (revision ${TokenUsage.rateRevision}). Click for project, provider and session detail.`
            : `${seen}. A burn rate appears after a couple of minutes of activity. Click for project, provider and session detail.`;
    }
    if (host.els?.rateWrap && host._coverageNote) host.els.rateWrap.dataset.tip += ` ${host._coverageNote}`;
    if (host.els?.rateWrap && host.spendLedger) {
        const values = [host.els.tokens?.textContent, host.els.tokensLabel?.textContent, host.els.rate?.textContent?.replace('\n', ', ')];
        setAttr(host.els.rateWrap, 'aria-label', `${values.filter(Boolean).join(' ')}. Open Spend Map`);
    }
    if (spendPanelOpen && !isSpendPanelHeld(host._spendPanelEl)) host._renderSpendPanel(now);
}

export function renderSpendPanelContent(host, now = Date.now()) {
    const panel = host._spendPanelEl;
    if (!panel) return;
    const rollups = host.spendLedger?.rollups?.(now) || host._spendRollups || { projects: [], providers: [] };
    host._spendRollups = rollups;
    const heading = el('div', {
        text: 'SPEND MAP',
        className: 'topbar__spend-heading',
    });
    const defaultRated = host._defaultRatedKeys();
    const hasUnknownModel = defaultRated.projects.size > 0;
    const note = el('div', {
        className: 'topbar__spend-note',
        dataset: { tip: `Estimated API pricing where available · revision ${TokenUsage.rateRevision}` },
    }, [
        `5-minute burn rate first · today observed totals · estimated API pricing, revision ${TokenUsage.rateRevision}. ${host._coverageNote || ''}`,
        hasUnknownModel ? ' ' : null,
        hasUnknownModel ? el('span', { className: 'dash-card__provider-badge', text: 'default rate' }) : null,
    ]);
    const columns = el('div', {
        className: 'topbar__spend-columns',
    }, [
        host._spendSection('PROJECTS', rollups.projects, true, defaultRated),
        host._spendSection('PROVIDERS', rollups.providers, false, defaultRated),
        host._spendJobsSection(rollups.jobs || []),
    ]);
    replaceChildren(panel, [heading, note, columns]);
}

export function ensureSpendPanel(host) {
    if (host._spendPanelEl || !document.body) return null;
    const panel = el('div', {
        className: 'topbar__spend-panel cv-frame cv-frame--bg2',
        ariaLabel: 'Spend by project, provider and session',
        style: { display: 'none' },
    });
    panel.id = 'spendBreakdownPanel';
    panel.setAttribute('role', 'dialog');
    panel.tabIndex = -1;
    host._spendPanelEl = panel;
    document.body.appendChild(panel);
    return panel;
}

export function showSpendPanel(host) {
    if (host._destroyed || !host.els?.rateWrap) return;
    host._closeSettings?.();
    host._closeAllPopovers({ except: 'spend' });
    host._ensureSpendPanel();
    host._renderSpendPanel();
    const panel = host._spendPanelEl;
    if (!panel) return;
    host._positionTopbarPopover(panel, host.els.rateWrap, { width: 500, align: 'left', gap: 8, avoidDock: true });
    panel.style.display = 'block';
    panel.setAttribute?.('data-popover-open', 'true');
    host.els.rateWrap.setAttribute('aria-expanded', 'true');
    focusWithoutScroll(panel);
}

export function hideSpendPanel(host, { restoreFocus = true } = {}) {
    const wasOpen = isSpendPanelOpen(host);
    if (host._spendPanelEl) {
        host._spendPanelEl.style.display = 'none';
        host._spendPanelEl.removeAttribute?.('data-popover-open');
    }
    host.els?.rateWrap?.setAttribute('aria-expanded', 'false');
    if (restoreFocus && wasOpen) focusWithoutScroll(host.els?.rateWrap);
}

// Keep the thin topbar as the glance surface; its TODAY cell opens a
// stable, inspectable spend map rather than trying to squeeze project names
// between status badges. Click (rather than hover) also gives keyboard
// users and operators chasing a spike time to read the rows.
export class TopBarSpendPopover {
    constructor(host) {
        this.host = host;
        this._listeners = null;
        this._dismiss = null;
    }

    init() {
        const { host } = this;
        const trigger = host.els?.rateWrap;
        if (!trigger || !host.spendLedger) return;
        trigger.tabIndex = 0;
        trigger.setAttribute('role', 'button');
        trigger.setAttribute('aria-haspopup', 'dialog');
        trigger.setAttribute('aria-controls', 'spendBreakdownPanel');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.dataset.tip = 'Open project and provider spend map';

        const listeners = this._listeners = new DisposerRegistry('TopBar spend popover');
        this._dismiss = bindPopoverDismiss({
            trigger,
            containsTarget: (node) => Boolean(host._spendPanelEl?.contains?.(node) || trigger.contains?.(node)),
            isOpen: () => host._spendPanelOpen(),
            onClose: (opts) => host._hideSpendPanel(opts),
            onTriggerKeydown: (event) => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    host._hideSpendPanel();
                } else if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    this.toggle();
                }
            },
            listeners,
        });
        listeners.listen(trigger, 'click', (event) => {
            event.stopPropagation();
            this.toggle();
        });
    }

    ensurePanel() {
        const panel = ensureSpendPanel(this.host);
        if (!panel || !this._listeners) return;
        this._dismiss?.attachPanel(panel);
        this._listeners.listen(panel, 'click', (event) => {
            const id = event.target?.closest?.('[data-agent-id]')?.dataset.agentId;
            const agent = id ? this.host.world?.agents?.get?.(id) : null;
            if (!agent) return;
            this.host._hideSpendPanel({ restoreFocus: false });
            emitAgentSelected(agent);
        });
    }

    toggle() {
        this.host._ensureSpendPanel();
        if (!this.host._spendPanelEl) return;
        if (this.host._spendPanelEl.style.display === 'none') this.host._showSpendPanel();
        else this.host._hideSpendPanel();
    }

    destroy() {
        this._listeners?.dispose();
        this._listeners = null;
        this._dismiss = null;
        this.host._spendPanelEl?.remove?.();
        this.host._spendPanelEl = null;
    }
}
