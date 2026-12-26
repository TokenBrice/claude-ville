// The Building Sheet's DOM renderer: paints one BuildingPanelModel.js model
// into the Activity Panel's building container and owns every lifecycle
// handle that painting creates.
//
//   - Header: the clean building label (a level-2 heading), the tagline in
//     the status slot and a 70px walnut crest (the 8x8 district shape at 4x)
//     ahead of the ident.
//   - KPI strip (`<dl>` of `div > dt + dd`, gated on `model.kpiSignature`),
//     then one `<section>` per model section, in model order.
//   - Per-section signature gating: an unchanged section keeps its DOM, so
//     keyboard focus and open `<details>` survive a refresh. A changed
//     section is rebuilt with its open disclosures re-opened and its focused
//     control re-focused by `data-focus-key`; a focused overflow row that is
//     gone hands focus to its surviving `<summary>`.
//   - Overflow lists sit behind a native `<details>`; their rows are built
//     only when the disclosure opens and are dropped (tickers included) when
//     it closes.
//   - Every `subscribeElapsedText` handle is tracked in a scope tree (one
//     scope per section, one child scope per open disclosure) and disposed
//     before that scope's DOM is replaced, and all of them on `clear()`.
//
// Static only: nothing here animates; the lit beacon is a still frame.

import { eventBus } from '../../domain/events/DomainEvent.js';
import { el, replaceChildren } from './DomSafe.js';
import { formatElapsed, formatTokens, formatWaitAge, subscribeElapsedText } from './Formatters.js';
import { pixelIcon } from './AgentPresentation.js';
import { emitAgentSelected } from './AgentSelection.js';
import { eventShapeSvgPath, eventShapeSvgViewBox } from './EventShapes.js';
import { HARBOR_FOCUS_FLEET_EVENT, ledgerFailureText } from './HarborLedger.js';
import { safeExternalUrl } from './HarborPanelEvents.js';

const KPI_SECTION_KEY = 'kpis';
const UNAVAILABLE = '—';
const NBSP = ' ';
const KPI_STATUS_TONES = new Set(['needs-you', 'error', 'limit']);
const URGENT_BUCKETS = new Set(['needsYou', 'errors', 'quota']);
// Shipments older than this read in whole minutes / hours.
const COMPACT_AGE_MS = 600_000;

const CAPACITY_TITLES = Object.freeze({
    standard: 'Physical visits of visit capacity · working assignments of work capacity · walkers inbound',
    tavern: 'Patrons at the bar and garden seats · standing in the room · walking in',
});

function plural(count, word, many = `${word}s`) {
    return `${count} ${count === 1 ? word : many}`;
}

function titleCase(text) {
    const value = String(text || '');
    return value ? value.charAt(0).toUpperCase() + value.slice(1) : '';
}

function ageText(anchor, now) {
    return anchor ? formatElapsed(Math.max(0, now - anchor)) : '';
}

function compactAgeText(anchor, now) {
    if (!anchor) return '';
    const ms = Math.max(0, now - anchor);
    return ms >= COMPACT_AGE_MS ? formatWaitAge(ms) : formatElapsed(ms);
}

function button(className, children = [], { title, focusKey, ariaLabel } = {}) {
    const node = el('button', { className, title, ariaLabel, dataset: { focusKey } }, children);
    node.type = 'button';
    return node;
}

function quiet(text) {
    return el('div', { className: 'activity-panel__building-quiet', text });
}

function truth(content, { title } = {}) {
    const children = Array.isArray(content) ? content : null;
    return el('div', {
        className: 'activity-panel__building-truth',
        text: children ? undefined : content,
        title,
    }, children || []);
}

function setVar(node, name, value) {
    if (value) node.style.setProperty(name, value);
    return node;
}

function hidden(node) {
    node.setAttribute('aria-hidden', 'true');
    return node;
}

function list(className, items) {
    const node = el('ul', { className }, items);
    // `list-style: none` drops list semantics in some engines; say it.
    node.setAttribute('role', 'list');
    return node;
}

// An EventShapes motif as a 16px pixel icon (the overlap pencils).
function shapeIcon(shape) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', eventShapeSvgViewBox(shape));
    svg.setAttribute('class', 'cv-pixel-icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('fill-rule', 'evenodd');
    path.setAttribute('d', eventShapeSvgPath(shape) || eventShapeSvgPath('tool-unknown'));
    svg.appendChild(path);
    return svg;
}

// ─── handle scopes ──────────────────────────────────────────────────────

function newScope() {
    return { handles: [], children: [] };
}

function scopeCount(scope) {
    let count = scope.handles.length;
    for (const child of scope.children) count += scopeCount(child);
    return count;
}

function disposeScope(scope) {
    for (const unsubscribe of scope.handles.splice(0)) {
        try {
            unsubscribe();
        } catch {
            // A stale handle must never stop the rest from releasing.
        }
    }
    for (const child of scope.children.splice(0)) disposeScope(child);
}

// `track(handle)` keeps a handle in `scope`; `track.child()` opens a nested
// scope (one per disclosure) disposed with, or before, its parent.
function scopeTracker(scope) {
    const track = (unsubscribe) => {
        if (typeof unsubscribe === 'function') scope.handles.push(unsubscribe);
    };
    track.child = () => {
        const child = newScope();
        scope.children.push(child);
        return child;
    };
    return track;
}

// ─── focus and disclosure memory ────────────────────────────────────────

// The open disclosure keys inside a section, so a rebuild can re-open them.
function openDetailKeys(root) {
    const keys = new Set();
    for (const node of root?.querySelectorAll?.('details') || []) {
        if (node.open && node.dataset?.moreKey) keys.add(node.dataset.moreKey);
    }
    return keys;
}

function summaryKeyOf(details) {
    for (const child of details?.children || []) {
        if (child.tagName === 'SUMMARY') return child.dataset?.focusKey || '';
    }
    return '';
}

// The focused control's key and, when it sits inside a disclosure, that
// disclosure's summary key (the fallback when the control is gone).
function focusedKeys(root) {
    const active = globalThis.document?.activeElement;
    if (!active || !root?.contains?.(active)) return { key: '', fallback: '' };
    const key = active.dataset?.focusKey || '';
    let fallback = '';
    for (let node = active.parentNode; node && node !== root; node = node.parentNode) {
        if (node.tagName === 'DETAILS') {
            fallback = summaryKeyOf(node);
            break;
        }
    }
    const index = Array.from(root.querySelectorAll('[data-focus-key]')).indexOf(active);
    return { key, index, fallback: fallback === key ? '' : fallback };
}

function findFocusKey(root, key) {
    if (!key) return null;
    for (const node of root?.querySelectorAll?.('[data-focus-key]') || []) {
        if (node.dataset?.focusKey === key) return node;
    }
    return null;
}

// Locate the focused control in the new model before building the section.
// Only its enclosing disclosures should create rows and elapsed tickers.
function revealFocusedOverflow(section, key, openKeys) {
    const agent = row => key === `agent:${row.agentId}`;
    const lane = row => key === `lane:${row.key}`;
    const chip = (agents, scope) => agents?.some(ref => key === `chip:${scope}:${ref.agentId}`);
    const rows = section.overflow || [];
    switch (section.key) {
    case 'roster':
    case 'longest-waiting':
        if (rows.some(agent)) openKeys.add(section.key);
        break;
    case 'crews':
        if (rows.some(row => row.targetAgentId && key === `squad:${row.parentId}`)) openKeys.add(section.key);
        break;
    case 'taskboard-plans':
        if (rows.some(row => key === `plan:${row.agentId}`
            || (row.phases?.length && key === `phases:${row.agentId}`))) openKeys.add('plans');
        break;
    case 'forge-anvil':
    case 'archive-files': {
        const field = section.key === 'forge-anvil' ? 'writers' : 'readers';
        if (rows.some(row => chip(row[field] || row.agents, row.key || row.path))) openKeys.add(section.key);
        break;
    }
    case 'portal-hosts':
        if (rows.some(row => chip(row.agents, row.key || row.host))) openKeys.add('hosts');
        break;
    case 'mine-sessions':
        if (rows.some(row => row.targetAgentId && key === `session:${row.key}`)) openKeys.add('sessions');
        break;
    case 'archive-compactions':
        if (rows.some(row => key === `compaction:${row.agentId}`)) openKeys.add('compactions');
        break;
    case 'beacon':
        if (section.overflowDistressed?.some(agent)) openKeys.add('beacon-distressed');
        if (section.overflowFailedLanes?.some(lane)) openKeys.add('beacon-lanes');
        break;
    case 'harbor-quay': {
        const containsFocus = group => {
            const disclosure = `harbor:${group.key || group.name}`;
            if (group.overflowLanes?.some(lane)) {
                openKeys.add(disclosure);
                return true;
            }
            return group.lanes?.some(lane) || (group.hiddenLaneCount > 0 && key === `more:${disclosure}`);
        };
        if (!section.groups?.some(containsFocus) && section.overflowGroups?.some(containsFocus)) openKeys.add('repos');
        break;
    }
    }
}

/** Signature of a section as painted: the model's own plus what the renderer adds. */
function buildingSectionSignature(section, model) {
    if (section?.key === 'roster') return `${section.signature}|${JSON.stringify(model?.capacitySummary || null)}`;
    return String(section?.signature ?? JSON.stringify(section ?? null));
}

function kpiSignature(model) {
    return model?.kpiSignature ?? JSON.stringify([model?.kpiColumns, model?.kpis || []]);
}

export class BuildingPanelRenderer {
    constructor({ getWorld = () => null } = {}) {
        this._getWorld = typeof getWorld === 'function' ? getWorld : () => null;
        this._sections = new Map();
        this._type = '';
        this._crestEl = null;
        this._crestType = '';
        this._heading = null;
        this._destroyed = false;
    }

    // ─── header ─────────────────────────────────────────────────────────

    /** The header shows the building: label, tagline, crest; no agent residue. */
    renderHeader(model, { dom, panelEl, statusElapsedEl } = {}) {
        if (this._destroyed || !model) return;
        const nameEl = dom?.panelAgentName;
        if (nameEl) {
            if (nameEl.textContent !== model.label) nameEl.textContent = model.label;
            this._markHeading(nameEl);
        }
        const statusEl = dom?.panelAgentStatus;
        if (statusEl) {
            if (statusEl.textContent !== model.tagline) statusEl.textContent = model.tagline;
            statusEl.title = '';
            const statusLine = statusEl.parentElement || statusEl;
            statusLine.style.color = '';
            if (statusLine.dataset) delete statusLine.dataset.status;
            if (statusLine !== statusEl) statusLine.title = '';
        }
        if (statusElapsedEl) statusElapsedEl.textContent = '';
        if (dom?.panelProvenance) {
            dom.panelProvenance.textContent = '';
            dom.panelProvenance.removeAttribute('title');
        }
        this.mountCrest(model, panelEl);
    }

    // The building label is the sheet's level-2 heading; attributes the
    // element did not carry before are handed back on exit.
    _markHeading(nameEl) {
        if (this._heading?.el === nameEl) return;
        this._restoreHeading();
        this._heading = {
            el: nameEl,
            role: nameEl.getAttribute?.('role') ?? null,
            level: nameEl.getAttribute?.('aria-level') ?? null,
        };
        nameEl.setAttribute('role', 'heading');
        nameEl.setAttribute('aria-level', '2');
    }

    _restoreHeading() {
        const heading = this._heading;
        this._heading = null;
        if (!heading?.el) return;
        if (heading.role === null) heading.el.removeAttribute('role');
        else heading.el.setAttribute('role', heading.role);
        if (heading.level === null) heading.el.removeAttribute('aria-level');
        else heading.el.setAttribute('aria-level', heading.level);
    }

    mountCrest(model, panelEl) {
        const info = panelEl?.querySelector?.('.activity-panel__agent-info');
        if (!info || !model?.type) return;
        if (this._crestEl && this._crestType === model.type && this._crestEl.parentNode === info) return;
        this._removeCrest();
        const fallback = pixelIcon(model.type);
        const assetVersion = this._getWorld?.()?.assetManager?.assetVersion || '';
        const query = assetVersion ? `?v=${encodeURIComponent(assetVersion)}` : '';
        const img = el('img', {
            className: 'activity-panel__crest-portrait',
        });
        img.setAttribute('src', `assets/sprites/buildings/building.${model.type}/portrait.png${query}`);
        img.setAttribute('width', '64');
        img.setAttribute('height', '64');
        img.setAttribute('alt', '');
        img.setAttribute('decoding', 'async');
        const crest = el('div', {
            className: ['activity-panel__hero-portrait', 'activity-panel__crest', 'cv-frame', 'cv-frame--walnut', 'cv-frame--ornate'],
            title: model.district ? `${titleCase(model.district)} district` : null,
        }, [fallback, img]);
        img.onload = () => crest.classList.add('activity-panel__crest--portrait');
        img.onerror = () => img.remove();
        if (img.complete && img.naturalWidth > 0) crest.classList.add('activity-panel__crest--portrait');
        hidden(crest);
        setVar(crest, '--cv-building-accent', model.accent);
        const ident = info.querySelector('.activity-panel__ident');
        info.insertBefore(crest, ident && ident.parentNode === info ? ident : info.firstChild);
        this._crestEl = crest;
        this._crestType = model.type;
    }

    _removeCrest() {
        this._crestEl?.remove?.();
        this._crestEl = null;
        this._crestType = '';
    }

    /** Leave the header to the Agent Sheet: crest gone, heading attributes restored. */
    teardownCrest() {
        this._removeCrest();
        this._restoreHeading();
    }

    // ─── body ───────────────────────────────────────────────────────────

    // A native click needs its original target through pointerup. Coalesce
    // live models during the press, including releases outside the panel.
    _watchPress(container) {
        this._container = container;
        this._onPress = event => {
            if (event.button > 0 || event.isPrimary === false || !event.target?.closest?.('[data-focus-key]')) return;
            this._endPress();
            const host = container.ownerDocument?.defaultView || container;
            const release = end => {
                if (end.pointerId != null && end.pointerId !== event.pointerId) return;
                // Run after the click and the summary's default toggle.
                this._pressTimer ??= setTimeout(() => {
                    const pending = this._pendingModel;
                    this._endPress();
                    if (pending) this.render(container, pending);
                }, 0);
            };
            const events = ['pointerup', 'pointercancel', 'blur'];
            for (const type of events) host.addEventListener(type, release, type !== 'blur');
            this._removePressListeners = () => {
                for (const type of events) host.removeEventListener(type, release, type !== 'blur');
            };
        };
        container.addEventListener('pointerdown', this._onPress);
    }

    _endPress() {
        this._removePressListeners?.();
        this._removePressListeners = null;
        clearTimeout(this._pressTimer);
        this._pressTimer = null;
        this._pendingModel = null;
    }

    render(container, model) {
        if (this._destroyed || !container || !model) return;
        if (model.type !== this._type || this._container !== container) {
            this.clear();
            this._type = model.type;
            this._watchPress(container);
        }
        if (this._removePressListeners) {
            this._pendingModel = model;
            return;
        }
        const active = globalThis.document?.activeElement;
        let focus;
        if (container.contains(active)) {
            for (const [key, state] of this._sections) {
                if (state.el.contains(active)) {
                    focus = { ...focusedKeys(state.el), section: key };
                    break;
                }
            }
        }
        const specs = [{
            key: KPI_SECTION_KEY,
            signature: kpiSignature(model),
            build: track => this._kpiStrip(model, track),
        }];
        for (const section of model.sections || []) {
            if (!section?.key || section.key === KPI_SECTION_KEY) continue;
            specs.push({
                key: section.key,
                signature: buildingSectionSignature(section, model),
                section,
                build: (track, openKeys) => this._section(section, model, track, openKeys),
            });
        }
        const keep = new Set(specs.map(spec => spec.key));
        for (const [key, state] of this._sections) {
            if (keep.has(key)) continue;
            disposeScope(state.scope);
            state.el?.remove?.();
            this._sections.delete(key);
        }
        specs.forEach((spec, index) => {
            let state = this._sections.get(spec.key);
            if (!state || state.signature !== spec.signature || state.el?.parentNode !== container) {
                state = this._rebuild(container, spec, state, focus);
            }
            const atIndex = container.children[index] || null;
            if (atIndex !== state.el) container.insertBefore(state.el, atIndex);
        });
        // Moving a section with insertBefore can blur even an unchanged node.
        // Restore only after the final order and disclosure contents are in place.
        if (focus?.key && (!container.contains(active) || globalThis.document.activeElement !== active)) {
            const root = this._sections.get(focus.section)?.el;
            const controls = root?.querySelectorAll('[data-focus-key]') || [];
            const target = findFocusKey(root, focus.key) || findFocusKey(root, focus.fallback)
                || controls[Math.min(focus.index, controls.length - 1)]
                || findFocusKey(container, focus.key) || container.querySelector('[data-focus-key]');
            target?.focus?.({ preventScroll: true });
        }
    }

    _rebuild(container, spec, previous, focus) {
        const openKeys = previous ? openDetailKeys(previous.el) : new Set();
        if (spec.section && focus?.section === spec.key && focus.key) {
            revealFocusedOverflow(spec.section, focus.key, openKeys);
        }
        // The old handles stop before the new ones start.
        if (previous) disposeScope(previous.scope);
        const next = { el: null, signature: spec.signature, scope: newScope() };
        next.el = spec.build(scopeTracker(next.scope), openKeys);
        if (previous) {
            if (previous.el?.parentNode === container) container.insertBefore(next.el, previous.el);
            previous.el?.remove?.();
        }
        if (!next.el.parentNode) container.appendChild(next.el);
        this._sections.set(spec.key, next);
        return next;
    }

    /** Live elapsed-text handles held by the sheet (for lifecycle tests). */
    get elapsedSubscriptionCount() {
        let count = 0;
        for (const state of this._sections.values()) count += scopeCount(state.scope);
        return count;
    }

    /** Stop every ticker but keep the painted DOM (a panel on its way out). */
    releaseElapsed() {
        this._endPress();
        for (const state of this._sections.values()) {
            disposeScope(state.scope);
            state.signature = '';
        }
    }

    /** Dispose every handle and forget every section; the DOM goes with it. */
    clear() {
        this._endPress();
        this._container?.removeEventListener('pointerdown', this._onPress);
        this._container = null;
        this._onPress = null;
        for (const state of this._sections.values()) {
            disposeScope(state.scope);
            state.el?.remove?.();
        }
        this._sections.clear();
        this._type = '';
    }

    destroy() {
        if (this._destroyed) return;
        this.clear();
        this.teardownCrest();
        this._destroyed = true;
        this._getWorld = () => null;
    }

    // ─── interactions ───────────────────────────────────────────────────

    _selectAgent(agentId) {
        if (!agentId) return;
        const agent = this._getWorld()?.agents?.get?.(agentId);
        if (agent) emitAgentSelected(agent);
    }

    _focusHarbor(project, branch) {
        if (!project) return;
        eventBus.emit(HARBOR_FOCUS_FLEET_EVENT, { project, branch: branch || '' });
    }

    // ─── shared pieces ──────────────────────────────────────────────────

    _shell(section, children, { className = '', meta = section.meta } = {}) {
        return el('section', {
            className: ['activity-panel__section', 'activity-panel__building-section', className],
            dataset: { buildingSection: section.key },
        }, [this._head(section, meta), ...children]);
    }

    _head(section, meta) {
        return el('div', { className: 'activity-panel__building-head' }, [
            el('h3', { className: 'activity-panel__section-title', text: section.title || '' }),
            meta ? el('span', { className: 'activity-panel__building-meta', text: meta }) : null,
        ]);
    }

    // A native disclosure whose rows are built on open and dropped on close:
    // a collapsed overflow holds no row and no ticker. Its summary focuses by
    // `more:${key}`.
    _more({ key, summary, build, track, openKeys, className = '' }) {
        const body = el('div', { className: 'activity-panel__list-more-body' });
        const details = el('details', {
            className: ['activity-panel__list-more', className],
            dataset: { moreKey: key },
        }, [
            el('summary', { className: 'activity-panel__list-more-summary', text: summary, dataset: { focusKey: `more:${key}` } }),
            body,
        ]);
        const scope = track.child();
        let built = false;
        const materialize = () => {
            if (built) return;
            built = true;
            replaceChildren(body, build(scopeTracker(scope)));
        };
        const collapse = () => {
            if (!built) return;
            built = false;
            disposeScope(scope);
            replaceChildren(body, []);
        };
        details.addEventListener('toggle', () => {
            if (details.open) materialize();
            else collapse();
        });
        if (openKeys?.has(key)) {
            details.open = true;
            materialize();
        }
        return details;
    }

    _agentRow({ agentId, name, status, tag = '', urgent = false, detail = '', category = null, anchor = null }, track) {
        const ageEl = el('span', { className: 'activity-panel__roster-age' });
        const row = button('activity-panel__roster-row', [
            hidden(el('span', { className: ['activity-panel__roster-pip', `activity-panel__roster-pip--${status || 'idle'}`] })),
            el('span', { className: 'activity-panel__roster-name', text: name }),
            el('span', {
                className: [
                    'activity-panel__roster-tag',
                    urgent ? 'activity-panel__roster-tag--urgent' : '',
                    urgent ? `activity-panel__roster-tag--${status}` : '',
                ],
                text: tag,
            }),
            detail || anchor
                ? el('span', { className: 'activity-panel__roster-detail' }, [
                    // A blank 16px spacer keeps tool-less rows on the same
                    // column as tool rows; never a `?` glyph.
                    category ? pixelIcon(category) : hidden(el('span', { className: 'activity-panel__roster-glyph' })),
                    el('span', { className: 'activity-panel__roster-detail-text', text: detail }),
                    ageEl,
                ])
                : null,
        ], { focusKey: `agent:${agentId}` });
        if (anchor) track(subscribeElapsedText(ageEl, now => ageText(anchor, now)));
        row.addEventListener('click', () => this._selectAgent(agentId));
        return el('li', { className: 'activity-panel__roster-item' }, [row]);
    }

    _rosterList(rows, track) {
        return list('activity-panel__roster', rows.map(row => this._agentRow(row, track)));
    }

    // A key/value row; a button when `onClick` is given.
    _kvRow({ label, value = '', sub = null, onClick = null, focusKey, accent = null, swatch = null, muted = false, valueTone = '', title } = {}, track) {
        const children = [
            el('span', { className: ['activity-panel__kv-label', muted ? 'activity-panel__kv-label--muted' : ''] }, [
                swatch ? setVar(hidden(el('span', { className: 'activity-panel__kv-swatch' })), '--cv-row-accent', swatch) : null,
                el('span', { className: 'activity-panel__kv-text', text: label }),
            ]),
            value instanceof Function
                ? value(track)
                : el('span', { className: ['activity-panel__kv-value', valueTone ? `activity-panel__kv-value--${valueTone}` : ''], text: value }),
            sub ? el('span', { className: 'activity-panel__kv-sub' }, Array.isArray(sub) ? sub : [sub]) : null,
        ];
        const classes = ['activity-panel__kv-row', accent ? 'activity-panel__kv-row--accent' : ''];
        let row;
        if (onClick) {
            row = button([...classes, 'activity-panel__kv-row--interactive'], children, { focusKey, title });
            row.addEventListener('click', onClick);
        } else {
            row = el('div', { className: classes, title }, children);
        }
        return setVar(row, '--cv-row-accent', accent);
    }

    _ageValue(anchor, { tone = '', format = ageText } = {}) {
        return (track) => {
            const node = el('span', { className: ['activity-panel__kv-value', tone ? `activity-panel__kv-value--${tone}` : ''] });
            if (anchor) track(subscribeElapsedText(node, now => format(anchor, now)));
            return node;
        };
    }

    // Agent chips focus by `chip:${scopeKey}:${agentId}` (one file or host).
    _agentChips(agents = [], scopeKey = '') {
        if (!agents.length) return null;
        return el('span', { className: 'activity-panel__bench-writers' }, agents.map((ref) => {
            const chip = button('activity-panel__bench-writer', [ref.name], { focusKey: `chip:${scopeKey}:${ref.agentId}` });
            chip.addEventListener('click', () => this._selectAgent(ref.agentId));
            return chip;
        }));
    }

    _externalLink(url, text, focusKey) {
        const href = safeExternalUrl(url);
        if (!href) return null;
        const link = el('a', { text, title: href, dataset: { focusKey } });
        link.setAttribute('href', href);
        link.setAttribute('target', '_blank');
        link.setAttribute('rel', 'noopener noreferrer');
        return link;
    }

    // ─── KPI strip ──────────────────────────────────────────────────────

    _kpiStrip(model, track) {
        const strip = el('dl', {
            className: [
                'activity-panel__kpi-strip',
                'cv-frame',
                'cv-frame--well',
                model.kpiColumns === 2 ? 'activity-panel__kpi-strip--2' : '',
            ],
        }, (model.kpis || []).map(kpi => this._kpiCell(kpi, track)));
        return el('div', {
            className: ['activity-panel__section', 'activity-panel__building-kpis'],
            dataset: { buildingSection: KPI_SECTION_KEY },
        }, [strip]);
    }

    // `div > dt + dd` (the label first in DOM order; CSS shows the value on
    // top). A clickable KPI is a button inside its `<dd>` whose hit area
    // covers the whole cell.
    _kpiCell(kpi, track) {
        const unavailable = kpi.unavailable === true || kpi.value === UNAVAILABLE;
        const quietValue = !unavailable && (kpi.tone === 'quiet' || kpi.value === '0');
        const tone = unavailable ? 'unavailable' : quietValue ? 'quiet' : KPI_STATUS_TONES.has(kpi.tone) ? kpi.tone : '';
        const valueText = el('span', { text: kpi.value });
        if (!unavailable && kpi.anchor) {
            track(subscribeElapsedText(valueText, now => formatWaitAge(Math.max(0, now - kpi.anchor))));
        }
        const cap = !unavailable && kpi.cap !== null && kpi.cap !== undefined ? `/${kpi.cap}` : '';
        const valueChildren = [
            valueText,
            cap ? el('span', { className: 'activity-panel__kpi-cap', text: cap }) : null,
        ];
        let valueContent = valueChildren;
        if (kpi.targetAgentId) {
            const target = kpi.targetName || 'agent';
            const ariaLabel = kpi.key === 'needs-you'
                ? `${kpi.value} need you — select ${target} (waiting longest)`
                : `${kpi.label}: ${kpi.value}${cap} — select ${target}`;
            const hit = button('activity-panel__kpi-hit', valueChildren, { focusKey: `kpi:${kpi.key}`, ariaLabel });
            hit.addEventListener('click', () => this._selectAgent(kpi.targetAgentId));
            valueContent = [hit];
        }
        const title = [kpi.title, kpi.subtitle].filter(Boolean).join(' · ') || null;
        return el('div', {
            className: ['activity-panel__kpi-cell', kpi.targetAgentId ? 'activity-panel__kpi-cell--interactive' : ''],
            title,
        }, [
            el('dt', { className: 'activity-panel__kpi-label', text: kpi.label }),
            el('dd', { className: ['activity-panel__kpi-value', tone ? `activity-panel__kpi-value--${tone}` : ''] }, valueContent),
        ]);
    }

    // ─── sections ───────────────────────────────────────────────────────

    _section(section, model, track, openKeys) {
        switch (section.key) {
        case 'roster': return this._roster(section, model, track, openKeys);
        case 'longest-waiting': return this._longestWaiting(section, track, openKeys);
        case 'crews': return this._crews(section, track, openKeys);
        case 'harbor-quay': return this._harborQuay(section, track, openKeys);
        case 'harbor-events': return this._harborEvents(section, track);
        case 'forge-anvil': return this._fileBench(section, track, openKeys, { kind: 'write', moreWord: 'file' });
        case 'forge-outcomes': return this._forgeOutcomes(section);
        case 'taskboard-plans': return this._plans(section, track, openKeys);
        case 'mine-assay': return this._mineAssay(section);
        case 'mine-breakdown': return this._mineBreakdown(section);
        case 'mine-sessions': return this._mineSessions(section, track, openKeys);
        case 'portal-hosts': return this._portalHosts(section, track, openKeys);
        case 'archive-files': return this._fileBench(section, track, openKeys, { kind: 'read', moreWord: 'file' });
        case 'archive-compactions': return this._compactions(section, track, openKeys);
        case 'beacon': return this._beacon(section, track, openKeys);
        case 'watchtowers': return this._watchtowers(section);
        default: return this._shell(section, [quiet(section.emptyText || '')]);
        }
    }

    // The capacity line; over the work cap only `(cap N)` takes the brass.
    _capacityLine(summary) {
        const title = CAPACITY_TITLES[summary.kind];
        if (summary.kind !== 'standard' || !summary.presentText) return truth(summary.text, { title });
        const parts = [summary.presentText, ' · ', summary.workingText];
        if (summary.capText) {
            parts.push(' ', el('span', { className: 'activity-panel__building-truth-cap', text: summary.capText }));
        }
        parts.push(' · ', summary.inboundText);
        return truth(parts, { title });
    }

    _rosterRows(entries) {
        return entries.map(entry => ({
            agentId: entry.agentId,
            name: entry.name,
            status: entry.status,
            tag: entry.badge || entry.tag || '',
            urgent: URGENT_BUCKETS.has(entry.bucket),
            detail: entry.detail,
            category: entry.category,
            anchor: entry.anchor,
        }));
    }

    _roster(section, model, track, openKeys) {
        const summary = model.capacitySummary;
        const children = [
            summary?.text ? this._capacityLine(summary) : null,
            section.note ? quiet(section.note) : null,
        ];
        const visible = section.visible || [];
        if (!visible.length) {
            children.push(quiet(section.emptyText || ''));
        } else {
            children.push(this._rosterList(this._rosterRows(visible), track));
        }
        if (section.hiddenCount > 0) {
            children.push(this._more({
                key: section.key,
                summary: `+${section.hiddenCount} more`,
                track,
                openKeys,
                build: t => [this._rosterList(this._rosterRows(section.overflow || []), t)],
            }));
        }
        return this._shell(section, children);
    }

    _waitingRows(entries) {
        return entries.map(entry => ({
            agentId: entry.agentId,
            name: entry.name,
            status: entry.status,
            tag: entry.badge || '',
            urgent: true,
            detail: entry.reason,
            category: entry.category || null,
            anchor: entry.waitAnchor,
        }));
    }

    _longestWaiting(section, track, openKeys) {
        const visible = section.visible || [];
        const children = visible.length
            ? [this._rosterList(this._waitingRows(visible), track)]
            : [quiet(section.emptyText || '')];
        if (section.hiddenCount > 0) {
            children.push(this._more({
                key: section.key,
                summary: `+${section.hiddenCount} more waiting`,
                track,
                openKeys,
                build: t => [this._rosterList(this._waitingRows(section.overflow || []), t)],
            }));
        }
        return this._shell(section, children);
    }

    _crewRows(items) {
        return items.map(item => (item.kind === 'team'
            ? this._kvRow({
                label: item.teamName,
                value: `${item.count}${NBSP}(${item.working}${NBSP}working)`,
            })
            : this._kvRow({
                label: item.name,
                value: `${item.out}${NBSP}out · ${item.returned}${NBSP}back`,
                focusKey: `squad:${item.parentId}`,
                onClick: item.targetAgentId ? () => this._selectAgent(item.targetAgentId) : null,
            })));
    }

    _crews(section, track, openKeys) {
        const visible = section.visible || [...(section.squads || []), ...(section.teams || [])];
        if (!visible.length) return this._shell(section, [quiet(section.emptyText || '')]);
        const children = [el('div', { className: 'activity-panel__kv-list' }, this._crewRows(visible))];
        if (section.hiddenCount > 0) {
            children.push(this._more({
                key: section.key,
                summary: `+${section.hiddenCount} more`,
                track,
                openKeys,
                build: () => [el('div', { className: 'activity-panel__kv-list' }, this._crewRows(section.overflow || []))],
            }));
        }
        return this._shell(section, children);
    }

    _laneButton(lane, track, { name = '', groupName = '' } = {}) {
        const meta = el('span', { className: 'activity-panel__harbor-lane-meta' });
        const staticMeta = [name, lane.worktreeName].filter(Boolean).join(' · ');
        if (lane.failed) {
            const failure = { status: lane.failureStatus || 'failed', at: lane.failureAt || 0, reason: lane.failureReason || '' };
            track(subscribeElapsedText(meta, now => (
                [staticMeta, ledgerFailureText(failure, now, { reasonChars: 28 })].filter(Boolean).join(' · ')
            )));
        } else {
            meta.textContent = staticMeta;
        }
        const count = lane.countText || '';
        const branchText = lane.branchText || lane.branch || 'detached';
        const statusText = [count, lane.failed ? `push ${lane.failureStatus || 'failed'}` : ''].filter(Boolean).join(' · ');
        const node = button(['activity-panel__harbor-lane', lane.failed ? 'activity-panel__harbor-lane--failed' : ''], [
            el('span', { className: 'activity-panel__harbor-branch', text: branchText }),
            el('span', { className: 'activity-panel__harbor-count', text: count }),
            lane.failed || staticMeta ? meta : null,
        ], {
            title: `${lane.project}${lane.branch ? ` (${lane.branch})` : ''} · show fleet`,
            ariaLabel: [groupName || name, branchText, statusText, 'show fleet'].filter(Boolean).join(' · '),
            focusKey: `lane:${lane.key}`,
        });
        node.addEventListener('click', () => this._focusHarbor(lane.project, lane.branch));
        return node;
    }

    _harborGroup(group, track, openKeys) {
        const groupKey = group.key || group.name;
        const children = [
            el('div', { className: 'activity-panel__harbor-repo' }, [
                setVar(hidden(el('span', { className: 'activity-panel__kv-swatch' })), '--cv-row-accent', group.accent),
                el('span', { className: 'activity-panel__harbor-repo-name', text: group.name, title: group.project }),
                el('span', { className: 'activity-panel__harbor-repo-total', text: group.countText }),
            ]),
            ...(group.lanes || []).map(lane => this._laneButton(lane, track, { groupName: group.name })),
        ];
        if (group.hiddenLaneCount > 0) {
            children.push(this._more({
                key: `harbor:${groupKey}`,
                summary: `+${plural(group.hiddenLaneCount, 'more branch', 'more branches')}`,
                track,
                openKeys,
                build: t => (group.overflowLanes || []).map(lane => this._laneButton(lane, t, { groupName: group.name })),
            }));
        }
        return setVar(el('div', { className: 'activity-panel__harbor-group' }, children), '--cv-repo-color', group.accent);
    }

    _harborQuay(section, track, openKeys) {
        if (!section.available) return this._shell(section, [quiet(section.emptyText || 'Harbor telemetry unavailable.')]);
        const groups = section.groups || [];
        const failedNote = section.failedAvailable === false ? truth('Failed pushes unavailable — Harbor telemetry missing.') : null;
        if (!groups.length) return this._shell(section, [quiet(section.emptyText || ''), failedNote]);
        const children = [failedNote, el('div', { className: 'activity-panel__harbor-groups' }, groups.map(group => this._harborGroup(group, track, openKeys)))];
        if (section.hiddenGroupCount > 0) {
            children.push(this._more({
                key: 'repos',
                summary: `+${plural(section.hiddenGroupCount, 'more repo')} · ${section.hiddenCommits}${NBSP}docked`,
                track,
                openKeys,
                build: t => [el('div', { className: 'activity-panel__harbor-groups' }, (section.overflowGroups || []).map(group => this._harborGroup(group, t, openKeys)))],
            }));
        }
        return this._shell(section, children);
    }

    // A shipment's own words: a commit subject or the PR / checks label,
    // never doubled with its type.
    _shipmentLabel(event) {
        if (event.type === 'commit' || event.type === 'pr' || event.type === 'checks') return event.label || event.type;
        return [event.type, event.label].filter(Boolean).join(' ');
    }

    _harborEvents(section, track) {
        const entries = section.entries || [];
        if (!entries.length) return this._shell(section, [quiet(section.emptyText || '')]);
        const rows = entries.map((event) => {
            const failed = event.outcome === 'fail' || event.status === 'failed' || event.status === 'rejected';
            const linkText = event.type === 'checks' ? 'checks' : event.pr ? `PR #${event.pr}` : 'link';
            const link = event.url ? this._externalLink(event.url, linkText, `link:event:${event.id}`) : null;
            const facts = [event.cargo, event.branch].filter(Boolean).join(' · ');
            return this._kvRow({
                label: this._shipmentLabel(event),
                value: this._ageValue(event.timestamp, { tone: failed ? 'error' : '', format: compactAgeText }),
                swatch: event.accent,
                title: [event.name, event.label].filter(Boolean).join(' · ') || null,
                sub: link ? [facts, facts ? ' · ' : '', link] : facts || null,
            }, track);
        });
        return this._shell(section, [el('div', { className: 'activity-panel__kv-list' }, rows)]);
    }

    _benchTile(entry, kind) {
        const overlap = entry.overlap;
        const atMerge = overlap?.kind === 'write-write-worktree';
        const agents = kind === 'write' ? (entry.writers || entry.agents || []) : (entry.readers || entry.agents || []);
        const icon = kind === 'write' && overlap
            ? shapeIcon(overlap.kind === 'write-write' ? 'pencil-double' : 'pencil-single')
            : pixelIcon('file');
        const project = entry.disambiguateProject && entry.projectName ? entry.projectName : '';
        return el('div', {
            className: ['activity-panel__bench-tile', overlap ? `activity-panel__bench-tile--${atMerge ? 'read-write' : overlap.kind}` : ''],
            title: project ? `${project} · ${entry.displayPath}` : entry.displayPath,
        }, [
            el('div', { className: 'activity-panel__bench-head' }, [
                icon,
                el('span', { className: 'activity-panel__bench-path', text: entry.displayPath }),
                kind === 'read' && entry.readerCount > 1
                    ? el('span', { className: 'activity-panel__bench-op', text: `×${entry.readerCount}` })
                    : null,
            ]),
            project ? el('div', { className: 'activity-panel__bench-project', text: project }) : null,
            overlap ? el('div', { className: 'activity-panel__bench-overlap' }, [
                el('span', { className: 'activity-panel__bench-overlap-mark', text: atMerge ? 'meets at merge' : overlap.kind }),
                el('span', { className: 'activity-panel__bench-overlap-note', text: atMerge ? 'same file, different worktrees' : overlap.overlapKind }),
            ]) : null,
            this._agentChips(agents, entry.key || entry.path),
        ]);
    }

    _fileBench(section, track, openKeys, { kind, moreWord }) {
        const visible = section.visible || [];
        if (!visible.length) return this._shell(section, [quiet(section.emptyText || '')]);
        const children = [el('div', { className: 'activity-panel__bench-list' }, visible.map(entry => this._benchTile(entry, kind)))];
        if (section.hiddenCount > 0) {
            children.push(this._more({
                key: section.key,
                summary: `+${plural(section.hiddenCount, moreWord)}`,
                track,
                openKeys,
                build: () => [el('div', { className: 'activity-panel__bench-list' }, (section.overflow || []).map(entry => this._benchTile(entry, kind)))],
            }));
        }
        return this._shell(section, children);
    }

    _forgeOutcomes(section) {
        const rows = (section.entries || []).map(outcome => this._kvRow({
            label: outcome.name,
            value: outcome.text,
            valueTone: 'error',
            focusKey: `outcome:${outcome.id}`,
            onClick: () => this._selectAgent(outcome.agentId),
        }));
        return this._shell(section, [el('div', { className: 'activity-panel__kv-list' }, rows)]);
    }

    _planCard(plan) {
        const owner = button('activity-panel__plan-owner', [plan.project ? `${plan.project} · ${plan.name}` : plan.name], {
            focusKey: `plan:${plan.agentId}`,
        });
        owner.addEventListener('click', () => this._selectAgent(plan.agentId));
        const gauge = hidden(el('span', { className: 'activity-panel__seg-gauge' }, Array.from(
            { length: plan.segmentCount || 0 },
            (_, index) => el('span', { className: index < plan.segments ? 'on' : '' }),
        )));
        const phases = plan.phases || [];
        const card = el('div', { className: 'activity-panel__plan-card' }, [
            el('div', { className: 'activity-panel__plan-head' }, [
                owner,
                el('span', { className: 'activity-panel__plan-count', text: plan.ratioText }),
            ]),
            el('div', { className: 'activity-panel__plan-bar-row' }, [gauge]),
            plan.activeSubject ? el('div', { className: 'activity-panel__plan-now', text: plan.activeSubject, title: plan.activeSubject }) : null,
            phases.length ? el('details', {
                className: ['activity-panel__list-more', 'activity-panel__plan-details'],
                dataset: { moreKey: `phases:${plan.agentId}` },
            }, [
                el('summary', {
                    className: 'activity-panel__list-more-summary',
                    text: plural(phases.length, 'phase'),
                    dataset: { focusKey: `phases:${plan.agentId}` },
                }),
                el('div', { className: 'activity-panel__plan-phases' }, phases.map(phase => this._kvRow({
                    label: phase.phase,
                    value: `${phase.done}/${phase.total}`,
                }))),
            ]) : null,
        ]);
        return setVar(card, '--cv-repo-color', plan.accent);
    }

    _plans(section, track, openKeys) {
        const visible = section.visible || [];
        if (!visible.length) return this._shell(section, [quiet(section.emptyText || '')]);
        const children = [el('div', { className: 'activity-panel__plan-list' }, visible.map(plan => this._planCard(plan)))];
        if (section.hiddenCount > 0) {
            children.push(this._more({
                key: 'plans',
                summary: `+${plural(section.hiddenCount, 'more plan')}`,
                track,
                openKeys,
                build: () => [el('div', { className: 'activity-panel__plan-list' }, (section.overflow || []).map(plan => this._planCard(plan)))],
            }));
        }
        // A plan's phases stay open across a rebuild like any other disclosure.
        const shell = this._shell(section, children);
        for (const details of shell.querySelectorAll('details')) {
            if (openKeys?.has(details.dataset?.moreKey) && !details.open) details.open = true;
        }
        return shell;
    }

    _mineAssay(section) {
        const meta = section.project ? `${section.project} · ${section.meta || 'last 60s'}` : section.meta;
        if (!section.available || section.empty) return this._shell(section, [quiet(section.emptyText || '')], { meta });
        const tokenValue = value => (value === null || value === undefined ? UNAVAILABLE : formatTokens(value));
        const tone = value => (value === null || value === undefined ? 'unavailable' : '');
        const rows = [
            this._kvRow({ label: 'Input', value: tokenValue(section.input), valueTone: tone(section.input) }),
            this._kvRow({ label: 'Cache read', value: tokenValue(section.cacheRead), valueTone: tone(section.cacheRead) }),
            this._kvRow({ label: 'Cost', value: section.costText, valueTone: section.usd === null ? 'unavailable' : '' }),
        ];
        return this._shell(section, [
            el('div', { className: 'activity-panel__kv-list' }, rows),
            truth([section.coverageText, section.note].filter(Boolean).join(' · ')),
        ], { meta });
    }

    _spendRows(rows, { swatch = false } = {}) {
        return rows.map(row => this._kvRow({
            label: row.name,
            value: row.costText,
            valueTone: row.unavailable ? 'unavailable' : '',
            swatch: swatch ? (row.accent || null) : null,
            sub: [row.tokensText, row.cacheText, row.rateText].filter(Boolean).join(' · '),
        }));
    }

    _mineBreakdown(section) {
        const today = section.todaySummary;
        const volume = today ? [today.tokensText, today.cacheText].filter(Boolean).join(' · ') : '';
        const children = [truth([section.coverageText, volume].filter(Boolean).join(' · '))];
        const projects = section.projects || [];
        const providers = section.providers || [];
        if (!section.available || (!projects.length && !providers.length)) {
            children.push(quiet(section.emptyText || ''));
            return this._shell(section, children);
        }
        if (projects.length) {
            children.push(truth('By project'), el('div', { className: 'activity-panel__kv-list' }, this._spendRows(projects, { swatch: true })));
            if (section.hiddenProjects > 0) children.push(quiet(`Showing ${projects.length} of ${plural(projects.length + section.hiddenProjects, 'project')}`));
        }
        if (providers.length) {
            children.push(truth('By provider'), el('div', { className: 'activity-panel__kv-list' }, this._spendRows(providers)));
            if (section.hiddenProviders > 0) children.push(quiet(`Showing ${providers.length} of ${plural(providers.length + section.hiddenProviders, 'provider')}`));
        }
        return this._shell(section, children);
    }

    _sessionRows(entries) {
        return entries.map(row => this._kvRow({
            label: row.name,
            value: row.costText,
            valueTone: row.unavailable ? 'unavailable' : '',
            muted: !row.live,
            focusKey: `session:${row.key}`,
            onClick: row.targetAgentId ? () => this._selectAgent(row.targetAgentId) : null,
            sub: [row.tokensText, row.cacheText, row.project, row.provider, row.live ? '' : 'departed'].filter(Boolean).join(' · '),
        }));
    }

    _mineSessions(section, track, openKeys) {
        const visible = section.visible || [];
        if (!visible.length) return this._shell(section, [quiet(section.emptyText || '')]);
        const children = [el('div', { className: 'activity-panel__kv-list' }, this._sessionRows(visible))];
        if (section.hiddenCount > 0) {
            children.push(this._more({
                key: 'sessions',
                summary: `+${plural(section.hiddenCount, 'more session')}`,
                track,
                openKeys,
                build: () => [el('div', { className: 'activity-panel__kv-list' }, this._sessionRows(section.overflow || []))],
            }));
        }
        return this._shell(section, children);
    }

    _hostRows(entries) {
        return entries.map(host => this._kvRow({
            label: host.host,
            value: plural(host.count, 'call').replace(' ', NBSP),
            muted: host.unknown === true,
            sub: this._agentChips(host.agents || [], host.key || host.host),
        }));
    }

    _portalHosts(section, track, openKeys) {
        const visible = section.visible || [];
        if (!visible.length) return this._shell(section, [quiet(section.emptyText || '')]);
        const children = [el('div', { className: 'activity-panel__kv-list' }, this._hostRows(visible))];
        if (section.hiddenCount > 0) {
            children.push(this._more({
                key: 'hosts',
                summary: `+${plural(section.hiddenCount, 'more host')}`,
                track,
                openKeys,
                build: () => [el('div', { className: 'activity-panel__kv-list' }, this._hostRows(section.overflow || []))],
            }));
        }
        return this._shell(section, children);
    }

    _compactionRows(entries, track) {
        return entries.map(entry => this._kvRow({
            label: entry.name,
            value: entry.label,
            focusKey: `compaction:${entry.agentId}`,
            onClick: () => this._selectAgent(entry.agentId),
            sub: plural(entry.count, 'compaction'),
        }, track));
    }

    _compactions(section, track, openKeys) {
        const children = [el('div', { className: 'activity-panel__kv-list' }, this._compactionRows(section.visible || [], track))];
        if (section.hiddenCount > 0) {
            children.push(this._more({
                key: 'compactions',
                summary: `+${section.hiddenCount} more`,
                track,
                openKeys,
                build: t => [el('div', { className: 'activity-panel__kv-list' }, this._compactionRows(section.overflow || [], t))],
            }));
        }
        return this._shell(section, children);
    }

    _distressRows(entries) {
        return entries.map(entry => ({
            agentId: entry.agentId,
            name: entry.name,
            status: entry.status,
            tag: entry.reason,
            urgent: true,
            anchor: entry.anchor,
        }));
    }

    _beacon(section, track, openKeys) {
        // The frame says lit or dark; the header carries no meta.
        const children = [this._head(section, null)];
        if (!section.lit) children.push(quiet(section.emptyText || ''));
        const distressed = section.visibleDistressed || section.distressed || [];
        if (distressed.length) children.push(this._rosterList(this._distressRows(distressed), track));
        if (section.hiddenDistressed > 0) {
            children.push(this._more({
                key: 'beacon-distressed',
                summary: `+${section.hiddenDistressed} more in distress`,
                track,
                openKeys,
                build: t => [this._rosterList(this._distressRows(section.overflowDistressed || []), t)],
            }));
        }
        const laneButton = (lane, t) => this._laneButton({ ...lane, countText: lane.countText || '' }, t, { name: lane.name });
        for (const lane of section.visibleFailedLanes || section.failedLanes || []) children.push(laneButton(lane, track));
        if (section.hiddenFailedLanes > 0) {
            children.push(this._more({
                key: 'beacon-lanes',
                summary: `+${plural(section.hiddenFailedLanes, 'more failed lane')}`,
                track,
                openKeys,
                build: t => (section.overflowFailedLanes || []).map(lane => laneButton(lane, t)),
            }));
        }
        if (!section.failedPushesAvailable) children.push(truth('Failed pushes unavailable — Harbor telemetry missing.'));
        const checks = section.failedChecks || [];
        if (checks.length) {
            children.push(el('div', { className: 'activity-panel__kv-list' }, checks.map((check) => {
                const link = this._externalLink(check.url, check.pr ? `PR #${check.pr}` : 'checks', `link:check:${check.id || check.url}`);
                const facts = [check.name, check.branch, 'checks failed'].filter(Boolean).join(' · ');
                return this._kvRow({
                    label: check.label || facts,
                    value: this._ageValue(check.timestamp, { tone: 'error', format: compactAgeText }),
                    sub: link ? [facts, ' · ', link] : facts,
                }, track);
            })));
            if (section.hiddenChecks > 0) children.push(quiet(`+${plural(section.hiddenChecks, 'more failed check')}`));
        }
        const frame = el('div', {
            className: section.lit
                ? ['activity-panel__beacon', 'activity-panel__beacon--lit', 'cv-frame', 'cv-frame--attn-error']
                : ['activity-panel__beacon', 'activity-panel__beacon--dark'],
        }, children);
        return el('section', {
            className: ['activity-panel__section', 'activity-panel__building-section'],
            dataset: { buildingSection: section.key },
        }, [frame]);
    }

    _watchtowers(section) {
        if (!section.available) return this._shell(section, [quiet(section.emptyText || '')]);
        const link = section.link;
        const children = [
            truth([
                link ? `Link ${link.state}${link.stale ? ' · stale' : ''}` : 'Link unknown',
                section.phase ? `phase ${section.phase}` : '',
            ].filter(Boolean).join(' · ')),
        ];
        // Before the first provider report there is nothing to count.
        if (section.providersKnown === false) {
            children.push(quiet(section.emptyText || ''));
            return this._shell(section, children);
        }
        const counts = section.healthCounts || {};
        children.push(truth([
            `${counts.healthy || 0}${NBSP}healthy`,
            `${counts.empty || 0}${NBSP}empty`,
            `${counts.degraded || 0}${NBSP}degraded`,
            `${counts.unavailable || 0}${NBSP}unavailable`,
        ].join(' · ')));
        const providers = section.providers || [];
        if (!providers.length) {
            children.push(quiet(section.emptyText || ''));
        } else {
            children.push(el('div', { className: 'activity-panel__kv-list' }, providers.map(provider => this._kvRow({
                label: provider.name,
                value: plural(provider.sessions, 'session').replace(' ', NBSP),
                valueTone: provider.health === 'degraded' ? 'error' : '',
                sub: [provider.health, provider.skippedLines ? plural(provider.skippedLines, 'skipped line') : ''].filter(Boolean).join(' · '),
            }))));
        }
        return this._shell(section, children);
    }
}
