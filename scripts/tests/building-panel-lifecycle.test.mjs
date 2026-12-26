// Building Sheet DOM and lifecycle: the renderer paints every building from
// its model, overflow rows wait for their disclosure, elapsed tickers are
// released on every exit path, building events coalesce into one frame and
// respect visibility and relevance, the Dashboard wins a lazy-load race, the
// pin strip is a row of buttons, and destroy() hands back the original shell.

import assert from 'node:assert/strict';
import test from 'node:test';

import { eventBus, BUILDING_EVENTS } from '../../claudeville/src/domain/events/DomainEvent.js';
import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { BUILDING_ACCENTS } from '../../claudeville/src/config/theme.js';
import { HARBOR_FOCUS_FLEET_EVENT } from '../../claudeville/src/presentation/shared/HarborLedger.js';
import { Agent } from '../../claudeville/src/domain/entities/Agent.js';
import { ActivityPanel } from '../../claudeville/src/presentation/shared/ActivityPanel.js';
import { buildBuildingPanelModel } from '../../claudeville/src/presentation/shared/BuildingPanelModel.js';
import { BuildingPanelRenderer } from '../../claudeville/src/presentation/shared/BuildingPanelRenderer.js';

// ── a small connected DOM ────────────────────────────────────────────────

class MiniClassList {
    constructor(node) { this._node = node; }
    _set() { return new Set(String(this._node.className || '').split(/\s+/).filter(Boolean)); }
    _write(set) { this._node.className = [...set].join(' '); }
    add(...names) { const set = this._set(); for (const name of names) if (name) set.add(name); this._write(set); }
    remove(...names) { const set = this._set(); for (const name of names) set.delete(name); this._write(set); }
    contains(name) { return this._set().has(name); }
    toggle(name, force) {
        const set = this._set();
        const next = force === undefined ? !set.has(name) : Boolean(force);
        if (next) set.add(name); else set.delete(name);
        this._write(set);
        return next;
    }
}

class MiniStyle {
    constructor() {
        this._props = new Map();
        return new Proxy(this, {
            get(target, prop) {
                if (prop in target) return target[prop];
                return target._props.get(prop) ?? '';
            },
            set(target, prop, value) {
                if (prop in target) { target[prop] = value; return true; }
                target._props.set(prop, value == null ? '' : String(value));
                return true;
            },
        });
    }
    setProperty(name, value) { this._props.set(name, value == null ? '' : String(value)); }
    getPropertyValue(name) { return this._props.get(name) ?? ''; }
    removeProperty(name) { this._props.delete(name); }
}

function matches(node, selector) {
    if (!node || node.nodeType !== 1) return false;
    const trimmed = selector.trim();
    if (trimmed.includes(',')) return trimmed.split(',').some(part => matches(node, part));
    const attr = /^\[([a-z0-9_-]+)(?:="([^"]*)")?\]$/i.exec(trimmed);
    if (attr) {
        const [, name, expected] = attr;
        const value = name.startsWith('data-')
            ? node.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())]
            : node.getAttribute(name);
        return expected === undefined ? value != null : String(value) === expected;
    }
    if (trimmed.startsWith('.')) return trimmed.slice(1).split('.').every(name => node.classList.contains(name));
    if (trimmed.startsWith('#')) return node.id === trimmed.slice(1);
    return node.tagName === trimmed.toUpperCase();
}

let activeDocument = null;

class MiniElement {
    constructor(tag = 'div') {
        this.nodeType = 1;
        this.tagName = String(tag).toUpperCase();
        this.id = '';
        this.className = '';
        this.classList = new MiniClassList(this);
        this.dataset = {};
        this.style = new MiniStyle();
        this.attributes = new Map();
        this.children = [];
        this.parentNode = null;
        this.hidden = false;
        this.open = false;
        this.tabIndex = 0;
        this.scrollTop = 0;
        this._text = '';
        this._listeners = new Map();
    }
    get childNodes() { return this.children; }
    get parentElement() { return this.parentNode; }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() {
        if (!this.parentNode) return null;
        const index = this.parentNode.children.indexOf(this);
        return index >= 0 ? (this.parentNode.children[index + 1] || null) : null;
    }
    get isConnected() {
        for (let cur = this; cur; cur = cur.parentNode) if (cur.tagName === 'BODY') return true;
        return false;
    }
    get textContent() {
        if (!this.children.length) return this._text;
        return this.children.map(child => child.textContent ?? '').join('');
    }
    set textContent(value) {
        for (const child of this.children) if (child) child.parentNode = null;
        this.children = [];
        this._text = value == null ? '' : String(value);
    }
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
    getClientRects() { return []; }
    setAttribute(name, value) {
        this.attributes.set(name, String(value));
        if (name === 'class') this.className = String(value);
        if (name === 'id') this.id = String(value);
    }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    hasAttribute(name) { return this.attributes.has(name); }
    removeAttribute(name) { this.attributes.delete(name); }
    toggleAttribute(name, force) {
        const next = force === undefined ? !this.attributes.has(name) : Boolean(force);
        if (next) this.attributes.set(name, ''); else this.attributes.delete(name);
    }
    appendChild(child) {
        if (!child) return child;
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.children.push(child);
        return child;
    }
    insertBefore(node, ref) {
        if (!ref) return this.appendChild(node);
        if (node.parentNode) node.parentNode.removeChild(node);
        const index = this.children.indexOf(ref);
        node.parentNode = this;
        if (index < 0) this.children.push(node); else this.children.splice(index, 0, node);
        return node;
    }
    append(...nodes) {
        for (const node of nodes) {
            if (typeof node === 'string') this.appendChild(textNode(node));
            else if (node) this.appendChild(node);
        }
    }
    after(...nodes) {
        const parent = this.parentNode;
        if (!parent) return;
        const ref = this.nextSibling;
        for (const node of nodes) parent.insertBefore(node, ref);
    }
    replaceChildren(...nodes) {
        for (const child of this.children) if (child) child.parentNode = null;
        this.children = [];
        this._text = '';
        this.append(...nodes);
    }
    remove() { this.parentNode?.removeChild(this); }
    removeChild(child) {
        const index = this.children.indexOf(child);
        if (index >= 0) this.children.splice(index, 1);
        if (child) child.parentNode = null;
        return child;
    }
    contains(node) {
        for (let cur = node; cur; cur = cur.parentNode) if (cur === this) return true;
        return false;
    }
    closest(selector) {
        for (let cur = this; cur; cur = cur.parentNode) if (matches(cur, selector)) return cur;
        return null;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    querySelectorAll(selector) {
        const out = [];
        const walk = (node) => {
            for (const child of node.children || []) {
                if (child.nodeType !== 1) continue;
                if (matches(child, selector)) out.push(child);
                walk(child);
            }
        };
        walk(this);
        return out;
    }
    addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, new Set());
        this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); }
    listenerCount(type) { return this._listeners.get(type)?.size || 0; }
    dispatchEvent(event) {
        if (!event.target) event.target = this;
        for (const fn of this._listeners.get(event.type) || []) fn(event);
        if (event.bubbles && this.parentNode?.dispatchEvent) this.parentNode.dispatchEvent(event);
        return true;
    }
    click() { this.dispatchEvent({ type: 'click', target: this, bubbles: true, detail: 1 }); }
    focus() { if (activeDocument) activeDocument.activeElement = this; }
    blur() { if (activeDocument?.activeElement === this) activeDocument.activeElement = activeDocument.body; }
}

function textNode(text) {
    return { nodeType: 3, textContent: String(text), parentNode: null, remove() { this.parentNode?.removeChild(this); } };
}

function canvasContext() {
    const noop = () => {};
    return new Proxy({}, {
        get(target, prop) {
            if (prop in target) return target[prop];
            if (prop === 'getImageData' || prop === 'createImageData') return (x, y, w = 1, h = 1) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h });
            if (prop === 'measureText') return () => ({ width: 0 });
            return noop;
        },
        set(target, prop, value) { target[prop] = value; return true; },
    });
}

function buildShell() {
    const body = new MiniElement('body');
    const byId = (node, id) => { node.id = id; return node; };
    const panelEl = byId(new MiniElement('aside'), 'activityPanel');
    const header = new MiniElement('div');
    header.className = 'activity-panel__header';
    const agentInfo = new MiniElement('div');
    agentInfo.className = 'activity-panel__agent-info';
    const ident = new MiniElement('div');
    ident.className = 'activity-panel__ident';
    const nameRow = new MiniElement('div');
    nameRow.className = 'activity-panel__name-row';
    const actions = new MiniElement('span');
    actions.appendChild(byId(new MiniElement('button'), 'panelClose'));
    nameRow.append(byId(new MiniElement('span'), 'panelAgentName'), actions);
    const statusLine = new MiniElement('div');
    statusLine.className = 'activity-panel__status-line';
    statusLine.appendChild(byId(new MiniElement('span'), 'panelAgentStatus'));
    ident.append(nameRow, statusLine, byId(new MiniElement('div'), 'panelProvenance'));
    agentInfo.appendChild(ident);
    header.appendChild(agentInfo);

    const meta = new MiniElement('div');
    meta.className = 'activity-panel__meta';
    for (const [rowId, valueId] of [
        ['panelLevelRow', 'panelLevel'], ['panelTeamRow', 'panelTeam'], ['panelMoodRow', 'panelMood'],
        ['panelLastActiveRow', 'panelLastActive'], ['panelModeRow', 'panelMode'],
    ]) {
        const row = byId(new MiniElement('div'), rowId);
        row.appendChild(byId(new MiniElement('span'), valueId));
        meta.appendChild(row);
    }
    const costSec = new MiniElement('div');
    costSec.className = 'activity-panel__section';
    costSec.dataset.section = 'cost-tokens';
    const tokenUsage = byId(new MiniElement('div'), 'panelTokenUsage');
    const tokenGrid = byId(new MiniElement('div'), 'panelTokenGrid');
    for (const id of ['panelInputTokens', 'panelOutputTokens', 'panelCacheRead', 'panelCacheCreate', 'panelCacheHit', 'panelTurnCount']) {
        tokenGrid.appendChild(byId(new MiniElement('span'), id));
    }
    const costRow = byId(new MiniElement('div'), 'panelCostRow');
    costRow.append(byId(new MiniElement('span'), 'panelEstCost'), byId(new MiniElement('span'), 'panelCostLabel'));
    tokenUsage.append(
        byId(new MiniElement('span'), 'panelContextNumeral'),
        byId(new MiniElement('span'), 'panelContextSize'),
        costRow,
        byId(new MiniElement('div'), 'panelContextBar'),
        tokenGrid,
        byId(new MiniElement('div'), 'panelNoUsage'),
    );
    costSec.appendChild(tokenUsage);
    const curSec = new MiniElement('div');
    curSec.className = 'activity-panel__section';
    curSec.dataset.section = 'current-tool';
    const curTool = byId(new MiniElement('div'), 'panelCurrentTool');
    for (const cls of ['activity-panel__tool-icon', 'activity-panel__tool-name', 'activity-panel__tool-input']) {
        const span = new MiniElement('span');
        span.className = cls;
        curTool.appendChild(span);
    }
    curSec.appendChild(curTool);
    const histSec = new MiniElement('div');
    histSec.className = 'activity-panel__section';
    histSec.dataset.section = 'tool-history';
    histSec.appendChild(byId(new MiniElement('div'), 'panelToolHistory'));
    const msgSec = new MiniElement('div');
    msgSec.className = 'activity-panel__section';
    msgSec.dataset.section = 'messages';
    msgSec.appendChild(byId(new MiniElement('div'), 'panelMessages'));
    panelEl.append(header, meta, costSec, curSec, histSec, msgSec);
    body.appendChild(panelEl);

    const find = (root, id) => {
        if (!root || root.nodeType !== 1) return null;
        if (root.id === id) return root;
        for (const child of root.children || []) {
            const hit = find(child, id);
            if (hit) return hit;
        }
        return null;
    };
    let hidden = false;
    const doc = Object.assign(new EventTarget(), {
        body,
        activeElement: body,
        getElementById: id => find(body, id),
        createElement: (tag) => {
            const node = new MiniElement(tag);
            if (tag === 'canvas') node.getContext = () => canvasContext();
            return node;
        },
        createElementNS: (_ns, tag) => new MiniElement(tag),
        createTextNode: text => textNode(text),
        querySelectorAll: () => [],
    });
    Object.defineProperty(doc, 'hidden', { get: () => hidden, configurable: true });
    return {
        body,
        doc,
        panelEl,
        agentInfo,
        ident,
        statusLine,
        shellChildren: [...panelEl.children],
        setHidden(value) { hidden = Boolean(value); },
    };
}

// A manual animation-frame queue.
function frameQueue() {
    let next = 1;
    const frames = new Map();
    return {
        frames,
        cancelled: [],
        request(callback) { const id = next++; frames.set(id, callback); return id; },
        cancel(id) { this.cancelled.push(id); frames.delete(id); },
        flush() {
            const pending = [...frames.entries()];
            frames.clear();
            for (const [, callback] of pending) callback(Date.now());
            return pending.length;
        },
    };
}

const NOW = Date.now();
const def = type => BUILDING_DEFS.find(entry => entry.type === type);

function agent(id, patch = {}) {
    return {
        id,
        name: `agent-${id}`,
        status: 'working',
        provider: 'claude',
        projectPath: '/repo/claude-ville',
        statusSince: NOW - 30_000,
        appearance: { pants: '#3b4252', shirt: '#5e81ac', skin: '#e8c4a0', hair: '#4c3a2d' },
        ...patch,
    };
}

function installDom(t, { withFrames = true } = {}) {
    const shell = buildShell();
    const frames = frameQueue();
    activeDocument = shell.doc;
    globalThis.Node = MiniElement;
    globalThis.Image = class { set src(_) {} };
    globalThis.window = new EventTarget();
    globalThis.document = shell.doc;
    if (withFrames) {
        globalThis.requestAnimationFrame = callback => frames.request(callback);
        globalThis.cancelAnimationFrame = id => frames.cancel(id);
    }
    const cleanups = [];
    t.after(() => {
        // Panels and apps first (they still need the DOM), then the globals.
        for (const cleanup of cleanups.splice(0).reverse()) cleanup();
        delete globalThis.document;
        delete globalThis.window;
        delete globalThis.Image;
        delete globalThis.Node;
        delete globalThis.requestAnimationFrame;
        delete globalThis.cancelAnimationFrame;
        activeDocument = null;
    });
    return { ...shell, frames, onCleanup: fn => cleanups.push(fn) };
}

function makePanel(env, { agents = [], occupants = {}, harbor = true, spend = true, villageState = true } = {}) {
    const world = { agents: new Map(agents.map(entry => [entry.id, entry])), buildings: new Map() };
    const renderer = {
        getPinnedAgentIds: () => [],
        getBuildingPanelSnapshot(type) {
            const here = (occupants[type] || []).map(id => world.agents.get(id)).filter(Boolean);
            return {
                occupants: type === 'tavern' ? [] : here,
                routeAgents: [],
                reservations: [],
                behaviorByAgentId: new Map(),
                squads: type === 'command' ? [{ parentId: agents[0]?.id, out: 2, returned: 1 }] : [],
                tavernPatrons: type === 'tavern'
                    ? { seatCapacity: 8, seated: here.map(entry => ({ agentId: entry.id, seatKind: 'bar' })), standing: [], inbound: [] }
                    : null,
                forgeWorkload: type === 'forge' ? { editCalls: 3, banked: false } : null,
                mineAssay: type === 'mine'
                    ? { sessions: 2, tokens: { covered: 2, input: 1200, cacheRead: 9000 }, cost: { usd: 0.12, covered: 2, missing: 0 } }
                    : null,
            };
        },
    };
    const harborTraffic = harbor && typeof harbor === 'object' ? harbor : harbor ? {
        state: null,
        getPendingRepoSummaries: () => [
            { project: '/repo/claude-ville', branch: 'main', pendingCommits: 2, oldestCommitTime: NOW - 60_000 },
            { project: '/repo/claude-ville', branch: 'feat/building-sheet', pendingCommits: 0, failedPushes: 1, failureStatus: 'rejected', latestFailureAt: NOW - 5_000, failureReason: 'non-fast-forward' },
        ],
        getFailedPushState: () => ({ hasFailedPush: false, repos: [] }),
    } : null;
    const spendLedger = spend ? {
        current: () => ({ tokens: 120_000, cacheRead: 900_000, cost: 4.2 }),
        burnRate: () => ({ costPerHour: 1.25 }),
        rollups: () => ({
            projects: [{ key: '/repo/claude-ville', cost: 4.2, tokens: 120_000, cacheRead: 900_000 }],
            providers: [{ key: 'claude', cost: 4.2, tokens: 120_000 }],
            sessions: agents.slice(0, 6).map((entry, index) => ({ key: entry.id, live: true, cost: 1 + index, tokens: 1000 * (index + 1) })),
        }),
        coverage: () => ({ since: NOW - 3_600_000 }),
    } : null;
    const state = villageState ? {
        phase: 'live',
        link: { state: 'open', stale: false, lastMessageAt: NOW - 1000 },
        providers: [{ id: 'claude', name: 'Claude', health: 'healthy', sessions: agents.length }],
    } : null;
    const panel = new ActivityPanel({
        world: () => world,
        renderer: () => renderer,
        harborTraffic: () => harborTraffic,
        spendLedger: () => spendLedger,
        villageState: () => state,
        toast: { show() {}, destroy() {} },
    });
    env.onCleanup(() => panel.destroy());
    return { panel, world, renderer };
}

function sectionEl(panel, key) {
    return panel._buildingContentEl?.querySelector(`[data-building-section="${key}"]`) || null;
}

// ── 1. every building paints ─────────────────────────────────────────────

test('all nine buildings paint a crest, a clean title, the tagline, a KPI strip and every model section', (t) => {
    const env = installDom(t);
    const { panelEl, agentInfo, ident, statusLine } = env;
    const agents = [
        agent('w1', { currentTool: 'Edit', currentToolInput: { file_path: '/repo/claude-ville/src/app.js' } }),
        agent('w2', { status: 'errored', statusSince: NOW - 90_000 }),
        agent('w3', { status: 'waiting_on_user', awaitingSince: NOW - 120_000 }),
        agent('w4', { status: 'idle', statusSince: NOW - 600_000 }),
    ];
    const occupants = Object.fromEntries(BUILDING_DEFS.map(entry => [entry.type, ['w1', 'w4']]));
    const { panel } = makePanel(env, { agents, occupants });

    for (const building of BUILDING_DEFS) {
        panel.showBuilding(building);
        const type = building.type;
        assert.equal(panelEl.dataset.mode, 'building', type);
        assert.equal(panel.dom.panelAgentName.textContent, building.label, `${type}: full label, no letter prefix`);
        assert.equal(panel.dom.panelAgentStatus.textContent, building.description, `${type}: tagline`);
        assert.equal(statusLine.dataset.status, undefined);
        assert.equal(panel._statusElapsedEl.textContent, '');
        assert.equal(panel.dom.panelProvenance.textContent, '');

        const crests = agentInfo.querySelectorAll('.activity-panel__crest');
        assert.equal(crests.length, 1, `${type}: one crest`);
        const crest = crests[0];
        assert.equal(agentInfo.children.indexOf(crest), agentInfo.children.indexOf(ident) - 1, `${type}: crest sits ahead of the ident`);
        assert.ok(crest.classList.contains('cv-frame') && crest.classList.contains('cv-frame--walnut'));
        assert.equal(crest.getAttribute('aria-hidden'), 'true');
        assert.equal(crest.style.getPropertyValue('--cv-building-accent'), BUILDING_ACCENTS[type]);
        assert.ok(crest.querySelector('svg'), `${type}: district icon fallback`);
        const portraitImg = crest.querySelector('.activity-panel__crest-portrait');
        assert.ok(portraitImg, `${type}: 64px building portrait img`);
        assert.match(portraitImg.getAttribute('src') || '', new RegExp(`assets/sprites/buildings/building\\.${type}/portrait\\.png`));

        const strip = panel._buildingContentEl.querySelector('dl');
        assert.ok(strip?.classList.contains('activity-panel__kpi-strip') && strip.classList.contains('cv-frame--well'), `${type}: KPI strip`);
        assert.equal(strip.classList.contains('activity-panel__kpi-strip--2'), type === 'mine');
        assert.equal(strip.querySelectorAll('dt').length, type === 'mine' ? 2 : 3);

        const model = buildBuildingPanelModel(panel._buildingPanelInput(building, Date.now()));
        for (const section of model.sections) {
            const node = sectionEl(panel, section.key);
            assert.ok(node, `${type}: section ${section.key} is painted`);
            assert.equal(node.querySelector('h3')?.textContent, section.title, `${type}: ${section.key} eyebrow`);
        }
        const keys = panel._buildingContentEl.children.map(node => node.dataset.buildingSection);
        assert.deepEqual(keys, ['kpis', ...model.sections.map(section => section.key)], `${type}: model order`);
    }

    // The lit beacon is a still frame.
    panel.showBuilding(def('watchtower'));
    const beacon = sectionEl(panel, 'beacon').querySelector('.activity-panel__beacon');
    assert.ok(beacon.classList.contains('activity-panel__beacon--lit'));
    assert.ok(beacon.classList.contains('cv-frame--attn-error'));
    assert.equal([...beacon.classList._set()].some(name => /blink|pulse|anim/.test(name)), false);
    // Harbor's failed lane shows up on the beacon and in the quay.
    assert.ok(beacon.querySelector('.activity-panel__harbor-lane--failed'));
    panel.showBuilding(def('harbor'));
    assert.equal(sectionEl(panel, 'harbor-quay').querySelectorAll('.activity-panel__harbor-lane').length, 2);
});

// ── 2. bounded DOM at 100 agents ─────────────────────────────────────────

test('100 agents paint six roster rows; overflow rows are built only when the disclosure opens and survive refreshes', (t) => {
    const env = installDom(t);
    const agents = Array.from({ length: 100 }, (_, index) => agent(`a${index}`, { currentTool: 'Edit', currentToolInput: `src/file-${index}.js` }));
    const { panel, world } = makePanel(env, { agents, occupants: { forge: agents.map(entry => entry.id) } });
    panel.showBuilding(def('forge'));
    const roster = sectionEl(panel, 'roster');
    assert.equal(roster.querySelectorAll('.activity-panel__roster-row').length, 6);
    const details = roster.querySelector('details');
    assert.ok(details.classList.contains('activity-panel__list-more'));
    assert.equal(details.querySelector('summary').textContent, '+94 more');
    const body = details.querySelector('.activity-panel__list-more-body');
    assert.equal(body.children.length, 0, 'closed overflow builds no rows');
    for (const row of roster.querySelectorAll('.activity-panel__roster-row')) {
        assert.equal(row.tagName, 'BUTTON');
        assert.equal(row.getAttribute('aria-label'), null, 'visible text is the accessible name');
    }

    details.open = true;
    details.dispatchEvent({ type: 'toggle' });
    assert.equal(body.querySelectorAll('.activity-panel__roster-row').length, 94);

    // Same signature: the same nodes, the disclosure still open.
    panel._renderBuildingSignal();
    assert.equal(sectionEl(panel, 'roster'), roster);
    assert.equal(details.open, true);

    // A changed roster rebuilds the section, re-opens and re-fills the disclosure.
    const extra = agent('a100', { currentTool: 'Edit', currentToolInput: 'src/extra.js' });
    world.agents.set(extra.id, extra);
    panel._renderBuildingSignal();
    const rebuilt = sectionEl(panel, 'roster');
    assert.notEqual(rebuilt, roster);
    const reopened = rebuilt.querySelector('details');
    assert.equal(reopened.open, true);
    assert.ok(reopened.querySelectorAll('.activity-panel__roster-row').length >= 94);
});

test('keyboard focus survives a refresh that rebuilds its section', (t) => {
    const env = installDom(t);
    const { doc } = env;
    const agents = [agent('f1', { currentTool: 'Edit', currentToolInput: 'a.js' }), agent('f2', { currentTool: 'Edit', currentToolInput: 'b.js' })];
    const { panel, world } = makePanel(env, { agents, occupants: { forge: ['f1', 'f2'] } });
    panel.showBuilding(def('forge'));
    const row = sectionEl(panel, 'roster').querySelector('[data-focus-key="agent:f2"]');
    row.focus();
    world.agents.get('f1').status = 'waiting_on_user';
    panel._renderBuildingSignal();
    assert.notEqual(doc.activeElement, row, 'the old row is gone');
    assert.equal(doc.activeElement?.dataset.focusKey, 'agent:f2');
    assert.ok(panel._buildingContentEl.contains(doc.activeElement));
});

// ── 3. elapsed tickers ───────────────────────────────────────────────────

test('elapsed tickers are released on building switch, agent mode, close, and destroy', (t) => {
    const env = installDom(t);
    const agents = [agent('e1', { currentTool: 'Edit', currentToolInput: 'a.js' }), agent('e2', { status: 'errored', statusSince: NOW - 9000 })];
    const { panel } = makePanel(env, { agents, occupants: { forge: ['e1', 'e2'], command: ['e1'] } });
    const renderer = panel._buildingRenderer;

    panel.showBuilding(def('forge'));
    const forgeCount = renderer.elapsedSubscriptionCount;
    assert.ok(forgeCount > 0, 'roster ages tick');
    panel._renderBuildingSignal();
    assert.equal(renderer.elapsedSubscriptionCount, forgeCount, 'an unchanged refresh adds no handle');

    panel.showBuilding(def('command'));
    const commandRows = panel._buildingContentEl.querySelectorAll('.activity-panel__roster-age').length;
    assert.ok(renderer.elapsedSubscriptionCount <= commandRows + 1, 'forge handles were released on switch');
    assert.equal(sectionEl(panel, 'forge-anvil'), null);

    panel.show(agents[0]);
    assert.equal(renderer.elapsedSubscriptionCount, 0, 'agent mode keeps no building handle');
    assert.equal(panel.panelEl.dataset.mode, undefined);
    assert.equal(panel.panelEl.querySelector('.activity-panel__crest'), null);

    panel.showBuilding(def('watchtower'));
    assert.ok(renderer.elapsedSubscriptionCount > 0);
    panel.hide();
    assert.equal(renderer.elapsedSubscriptionCount, 0, 'close releases every handle');

    panel.showBuilding(def('harbor'));
    assert.ok(renderer.elapsedSubscriptionCount > 0);
    panel.destroy();
    assert.equal(renderer.elapsedSubscriptionCount, 0, 'destroy releases every handle');
});

// ── 4. coalescing, visibility and relevance ──────────────────────────────

test('paired building events coalesce into one frame; nothing paints while hidden; teardown cancels the frame', (t) => {
    const env = installDom(t);
    const agents = [agent('c1', { currentTool: 'Edit', currentToolInput: 'a.js' })];
    const { panel } = makePanel(env, { agents, occupants: { forge: ['c1'] } });
    panel.showBuilding(def('forge'));
    let paints = 0;
    const paint = panel._renderBuildingSignal;
    panel._renderBuildingSignal = function counted() { paints++; return paint.call(this); };

    eventBus.emit('village:director', { buildingSignals: [{ type: 'forge', counts: { working: 1 } }] });
    eventBus.emit('village:building-signal', { type: 'forge', counts: { working: 1 }, recentTools: [] });
    eventBus.emit(BUILDING_EVENTS.ACTIVE_AGENTS, { forge: {} });
    eventBus.emit('agent:updated', agents[0]);
    assert.equal(env.frames.frames.size, 1, 'one frame for four events');
    assert.equal(paints, 0, 'nothing paints synchronously');
    env.frames.flush();
    assert.equal(paints, 1);

    env.setHidden(true);
    eventBus.emit('agent:updated', agents[0]);
    assert.equal(env.frames.frames.size, 0, 'a hidden tab queues no frame');

    env.setHidden(false);
    eventBus.emit('agent:added', agent('c2'));
    assert.equal(env.frames.frames.size, 1);
    env.setHidden(true);
    panel._syncPollingForVisibility();
    assert.equal(env.frames.frames.size, 0, 'hiding cancels the pending frame');
    assert.equal(env.frames.cancelled.length, 1);

    env.setHidden(false);
    eventBus.emit('agent:removed', agents[0]);
    const stale = [...env.frames.frames.values()][0];
    panel.hide();
    assert.equal(env.frames.frames.size, 0, 'close cancels the pending frame');
    stale();
    assert.equal(paints, 1, 'a cancelled frame never paints');
    eventBus.emit('agent:updated', agents[0]);
    assert.equal(env.frames.frames.size, 0, 'a closed panel schedules nothing');
});

test('building readings refresh only the building that shows them; usage no longer touches the Mine', (t) => {
    const env = installDom(t);
    const { panel } = makePanel(env, { agents: [agent('r1')] });
    const queued = () => { const count = env.frames.frames.size; env.frames.flush(); return count; };

    panel.showBuilding(def('forge'));
    queued();
    eventBus.emit('building:mine-assay', { sessions: 1 });
    assert.equal(queued(), 0, 'Mine assay is not Forge news');
    eventBus.emit('building:forge-workload', { editCalls: 9 });
    assert.equal(queued(), 1);
    assert.deepEqual(panel._forgeWorkload.value, { editCalls: 9 });
    assert.equal(typeof panel._forgeWorkload.observedAt, 'number');
    eventBus.emit('harbor:updated', {});
    assert.equal(queued(), 0, 'Harbor is not Forge news');

    panel.showBuilding(def('mine'));
    queued();
    eventBus.emit('usage:updated', { quota: { fiveHour: 0.5 } });
    assert.equal(queued(), 0, 'quotas belong to the Tide-Terrace');
    eventBus.emit('building:mine-assay', { sessions: 1 });
    assert.equal(queued(), 1);

    panel.showBuilding(def('harbor'));
    queued();
    eventBus.emit('harbor:updated', {});
    assert.equal(queued(), 1, 'harbor:updated refreshes the Harbor sheet');
    eventBus.emit('village:state', { phase: 'live' });
    assert.equal(queued(), 0);

    panel.showBuilding(def('watchtower'));
    queued();
    eventBus.emit('harbor:updated', {});
    assert.equal(queued(), 1, 'harbor:updated refreshes the Lighthouse');
    eventBus.emit('village:state', { phase: 'degraded' });
    assert.equal(queued(), 1);
    assert.deepEqual(panel._latestVillageState, { phase: 'degraded' });
});

test('the first paint reads every getter at once, with no event or timer', (t) => {
    const env = installDom(t);
    const agents = [agent('m1'), agent('m2')];
    const { panel } = makePanel(env, { agents });
    panel.showBuilding(def('mine'));
    const strip = panel._buildingContentEl.querySelector('dl');
    assert.match(strip.textContent, /~\$4\.20/);
    assert.match(sectionEl(panel, 'mine-assay').textContent, /Input1\.2K/);
    assert.match(sectionEl(panel, 'mine-assay').textContent, /Cache read9\.0K/);
    assert.match(sectionEl(panel, 'mine-breakdown').textContent, /observed since/);
    assert.equal(/quota/i.test(panel._buildingContentEl.textContent), false, 'the Mine shows no quota');
    panel.showBuilding(def('watchtower'));
    assert.match(sectionEl(panel, 'watchtowers').textContent, /Link open/);
});

// ── 5. Dashboard race ────────────────────────────────────────────────────

test('a building selection never opens the panel over the Dashboard', async (t) => {
    const env = installDom(t);
    const { panelEl } = env;
    const { panel } = makePanel(env);
    eventBus.emit('mode:changed', 'dashboard');
    panel.showBuilding(def('harbor'));
    assert.equal(panel._mode, null);
    assert.equal(panelEl.dataset.mode, undefined);
    assert.equal(panel._buildingPollTimer, null);
    assert.equal(panel._buildingContentEl, null);
    eventBus.emit('mode:changed', 'character');

    // The App drops a pending building once the Dashboard takes over.
    globalThis.window.location = { origin: 'http://fixture.invalid' };
    globalThis.window.__claudeVillePerf = {};
    const { App } = await import('../../claudeville/src/presentation/App.js');
    const app = new App();
    const loaded = Promise.withResolvers();
    const shown = [];
    app._loadActivityPanel = () => loaded.promise;
    app._bindDeferredActivityPanel();
    try {
        eventBus.emit(BUILDING_EVENTS.SELECTED, def('forge'));
        eventBus.emit('mode:changed', 'dashboard');
        loaded.resolve({ show: value => shown.push(value.id), showBuilding: value => shown.push(value.type) });
        await loaded.promise;
        await Promise.resolve();
        assert.deepEqual(shown, []);
    } finally {
        await app.destroy();
        eventBus.emit('mode:changed', 'character');
    }
});

// ── 6. interactions ──────────────────────────────────────────────────────

test('rows select agents, lanes focus the fleet, and only http(s) links open', (t) => {
    const env = installDom(t);
    const agents = [agent('i1', { status: 'waiting_on_user', awaitingSince: NOW - 60_000 }), agent('i2')];
    const { panel, world } = makePanel(env, { agents, occupants: { command: ['i2'] } });
    const selected = [];
    const focused = [];
    const offSelected = eventBus.on('agent:selected', value => selected.push(value));
    const offFocus = eventBus.on(HARBOR_FOCUS_FLEET_EVENT, value => focused.push(value));
    t.after(() => { offSelected(); offFocus(); });

    panel.showBuilding(def('command'));
    const kpiButton = panel._buildingContentEl.querySelector('.activity-panel__kpi-hit');
    assert.equal(kpiButton.tagName, 'BUTTON');
    assert.equal(kpiButton.parentNode.tagName, 'DD');
    kpiButton.click();
    assert.equal(selected.at(-1), world.agents.get('i1'));
    assert.equal(panel._mode, 'agent', 'the selection opens the agent sheet');
    panel.showBuilding(def('command'));
    sectionEl(panel, 'roster').querySelector('.activity-panel__roster-row').click();
    assert.equal(selected.at(-1), world.agents.get('i2'));

    panel.showBuilding(def('harbor'));
    const lane = sectionEl(panel, 'harbor-quay').querySelector('.activity-panel__harbor-lane--failed');
    lane.click();
    assert.deepEqual(focused.at(-1), { project: '/repo/claude-ville', branch: 'feat/building-sheet' });
    assert.ok(lane.querySelector('.activity-panel__harbor-lane-meta').textContent.includes('rejected'));
    // Failed lanes lead; each count is one unbroken `N pending` cell.
    const counts = sectionEl(panel, 'harbor-quay').querySelectorAll('.activity-panel__harbor-count').map(node => node.textContent);
    assert.deepEqual(counts, ['0 pending', '2 pending']);

    const renderer = new BuildingPanelRenderer({ getWorld: () => world });
    const container = new MiniElement('div');
    renderer.render(container, {
        type: 'harbor',
        kpis: [],
        kpiColumns: 3,
        sections: [{
            key: 'harbor-events',
            title: 'RECENT SHIPMENTS',
            signature: 'fixture',
            entries: [
                { id: 'bad', type: 'pr', label: 'bad', pr: 1, url: 'javascript:alert(1)', timestamp: NOW },
                { id: 'good', type: 'pr', label: 'good', pr: 3, url: 'https://github.com/a/b/pull/3', timestamp: NOW },
            ],
        }],
    });
    const links = container.querySelectorAll('a');
    assert.equal(links.length, 1);
    assert.equal(links[0].getAttribute('href'), 'https://github.com/a/b/pull/3');
    assert.equal(links[0].getAttribute('target'), '_blank');
    assert.equal(links[0].getAttribute('rel'), 'noopener noreferrer');
    renderer.destroy();
    assert.equal(renderer.elapsedSubscriptionCount, 0);
    assert.equal(container.children.length, 0);
});

test('the anvil words a file written in two worktrees as meeting at merge', (t) => {
    installDom(t);
    const renderer = new BuildingPanelRenderer({ getWorld: () => null });
    const tile = kind => renderer._benchTile({ key: kind, displayPath: 'src/a.js', writers: [], overlap: { path: 'src/a.js', kind, overlapKind: 'recent' } }, 'write');
    const row = node => [node.className, node.querySelector('.activity-panel__bench-overlap').textContent];
    assert.deepEqual(row(tile('write-write-worktree')),
        ['activity-panel__bench-tile activity-panel__bench-tile--read-write', 'meets at mergesame file, different worktrees']);
    assert.deepEqual(row(tile('write-write')), ['activity-panel__bench-tile activity-panel__bench-tile--write-write', 'write-writerecent']);
    renderer.destroy();
});

// ── 7. pin strip ─────────────────────────────────────────────────────────

test('pin cells are buttons with a pixel tool icon, a flat pip and a full name', (t) => {
    const env = installDom(t);
    const pinned = agent('p1', { name: 'hobotnica-very-long-name', currentTool: 'Read' });
    const { panel, world } = makePanel(env, { agents: [pinned] });
    panel._pinned.add('p1');
    panel.showBuilding(def('forge'));
    panel._renderPinCompare();
    const cell = panel._pinStripEl.querySelector('.activity-panel__pin-cell');
    assert.equal(cell.tagName, 'BUTTON');
    assert.equal(cell.type, 'button');
    assert.equal(cell.querySelector('.activity-panel__pin-name').textContent, 'hobotnica-very-long-name');
    assert.ok(cell.querySelector('.activity-panel__pin-tool').querySelector('svg')?.classList.contains('cv-pixel-icon'));
    const dot = cell.querySelector('.activity-panel__pin-dot');
    assert.equal(dot.style.boxShadow, '');
    assert.notEqual(dot.style.background, '');

    const selected = [];
    const off = eventBus.on('agent:selected', value => selected.push(value));
    t.after(off);
    cell.querySelector('.activity-panel__pin-name').click();
    assert.deepEqual(selected, [world.agents.get('p1')]);
});

// ── 8. destroy ───────────────────────────────────────────────────────────

test('destroy() restores the shell and releases every building listener', (t) => {
    const env = installDom(t);
    const { panelEl, agentInfo, ident, shellChildren } = env;
    const watched = ['building:mine-assay', 'building:forge-workload', 'village:state', 'agent:added', 'harbor:updated', 'village:director', 'usage:updated'];
    const baseline = Object.fromEntries(watched.map(name => [name, eventBus.listeners.get(name)?.size || 0]));
    const { panel } = makePanel(env, { agents: [agent('d1')] });
    assert.ok((eventBus.listeners.get('building:mine-assay')?.size || 0) > baseline['building:mine-assay']);
    panel.showBuilding(def('tavern'));
    assert.ok(agentInfo.querySelector('.activity-panel__crest'));
    panel.destroy();

    assert.deepEqual(panelEl.children, shellChildren);
    assert.deepEqual(agentInfo.children, [ident]);
    assert.equal(panelEl.querySelector('.activity-panel__building'), null);
    assert.equal(panelEl.querySelector('.activity-panel__crest'), null);
    assert.equal(panelEl.dataset.mode, undefined);
    for (const name of watched) {
        assert.equal(eventBus.listeners.get(name)?.size || 0, baseline[name], `${name} listener released`);
    }
    assert.equal(panel._buildingRenderer, null);
});

// ── 9. Wave 4B: focus, disclosures, clocks, visibility, telemetry ────────

test('a focused summary survives a rebuild; a vanished overflow row hands focus to its summary', (t) => {
    const env = installDom(t);
    const { doc } = env;
    const agents = Array.from({ length: 10 }, (_, index) => agent(`s${index}`, { currentTool: 'Edit', currentToolInput: `src/s${index}.js` }));
    const { panel, world } = makePanel(env, { agents, occupants: { forge: agents.map(entry => entry.id) } });
    panel.showBuilding(def('forge'));
    const summary = sectionEl(panel, 'roster').querySelector('summary');
    assert.equal(summary.dataset.focusKey, 'more:roster');
    summary.focus();
    world.agents.get('s0').status = 'waiting_on_user';
    panel._renderBuildingSignal();
    assert.notEqual(doc.activeElement, summary, 'the section was rebuilt');
    assert.equal(doc.activeElement?.dataset.focusKey, 'more:roster');
    assert.ok(panel._buildingContentEl.contains(doc.activeElement));

    const details = sectionEl(panel, 'roster').querySelector('details');
    details.open = true;
    details.dispatchEvent({ type: 'toggle' });
    const overflowRows = details.querySelectorAll('.activity-panel__roster-row');
    const doomed = overflowRows.at(-1);
    const doomedId = doomed.dataset.focusKey.slice('agent:'.length);
    doomed.focus();
    world.agents.delete(doomedId);
    panel._renderBuildingSignal();
    assert.equal(findByFocus(panel, `agent:${doomedId}`), null, 'the row is gone');
    assert.equal(doc.activeElement?.dataset.focusKey, 'more:roster', 'focus falls back to the surviving summary');
    assert.ok(panel._buildingContentEl.contains(doc.activeElement));
    assert.equal(doc.activeElement.parentNode.open, true, 'the disclosure stays open');
});

function findByFocus(panel, key) {
    return panel._buildingContentEl.querySelectorAll('[data-focus-key]').find(node => node.dataset.focusKey === key) || null;
}

test('collapsing an overflow disposes its tickers and rows', (t) => {
    const env = installDom(t);
    const agents = Array.from({ length: 10 }, (_, index) => agent(`o${index}`, { currentTool: 'Edit', currentToolInput: `src/o${index}.js` }));
    const { panel } = makePanel(env, { agents, occupants: { forge: agents.map(entry => entry.id) } });
    panel.showBuilding(def('forge'));
    const renderer = panel._buildingRenderer;
    const collapsed = renderer.elapsedSubscriptionCount;
    const details = sectionEl(panel, 'roster').querySelector('details');
    const body = details.querySelector('.activity-panel__list-more-body');
    details.open = true;
    details.dispatchEvent({ type: 'toggle' });
    assert.equal(body.querySelectorAll('.activity-panel__roster-row').length, 4);
    assert.equal(renderer.elapsedSubscriptionCount, collapsed + 4, 'open overflow rows tick');
    details.open = false;
    details.dispatchEvent({ type: 'toggle' });
    assert.equal(renderer.elapsedSubscriptionCount, collapsed, 'collapsed overflow rows never tick');
    assert.equal(body.children.length, 0);
    details.open = true;
    details.dispatchEvent({ type: 'toggle' });
    assert.equal(renderer.elapsedSubscriptionCount, collapsed + 4, 'reopening rebuilds once');
});

test('the Tavern KPI strip keeps its DOM while LONGEST ticks across minutes', (t) => {
    installDom(t);
    const agents = [agent('bar', { status: 'idle', statusSince: NOW - 5_000 })];
    const patrons = { seatCapacity: 8, seated: [{ agentId: 'bar', seatKind: 'bar' }], standing: [], inbound: [] };
    const at = now => buildBuildingPanelModel({ building: def('tavern'), now, agents, tavernPatrons: patrons });
    const first = at(NOW);
    const later = at(NOW + 180_000);
    assert.notEqual(first.kpis.find(kpi => kpi.key === 'longest').value, later.kpis.find(kpi => kpi.key === 'longest').value, 'the clock text moved');
    assert.equal(first.kpiSignature, later.kpiSignature, 'the anchored KPI keys on its anchor');
    const renderer = new BuildingPanelRenderer({ getWorld: () => null });
    const container = new MiniElement('div');
    renderer.render(container, first);
    const strip = container.querySelector('dl');
    renderer.render(container, later);
    assert.equal(container.querySelector('dl'), strip, 'no KPI rebuild on a clock tick');
    renderer.destroy();
});

test('a building chosen on a hidden tab paints when the tab returns', (t) => {
    const env = installDom(t);
    const agents = [agent('h1', { currentTool: 'Edit', currentToolInput: 'a.js' })];
    const { panel } = makePanel(env, { agents, occupants: { forge: ['h1'] } });
    env.setHidden(true);
    panel.showBuilding(def('forge'));
    assert.equal(panel._mode, 'building');
    assert.equal(panel._selectedBuildingType(), 'forge');
    assert.equal(panel._buildingContentEl.children.length, 0, 'nothing paints while hidden');
    assert.equal(panel._buildingPollTimer, null);
    env.setHidden(false);
    env.doc.dispatchEvent(new Event('visibilitychange'));
    assert.ok(sectionEl(panel, 'roster'), 'the resume paints the sheet');
    assert.equal(panel.dom.panelAgentName.textContent, def('forge').label);
    assert.notEqual(panel._buildingPollTimer, null);
});

test('a failing failed-push reader leaves the quay lanes and marks only failed pushes unavailable', (t) => {
    const env = installDom(t);
    const harbor = {
        state: null,
        getPendingRepoSummaries: () => [{ project: '/repo/claude-ville', branch: 'main', pendingCommits: 2, oldestCommitTime: NOW - 60_000 }],
        getFailedPushState: () => { throw new Error('ledger offline'); },
    };
    const { panel } = makePanel(env, { agents: [agent('q1')], harbor });
    const input = panel._buildingPanelInput(def('harbor'), Date.now());
    assert.equal(input.harborPendingAvailable, true);
    assert.equal(input.harborFailedAvailable, false);
    assert.equal(input.harborAvailable, false);
    panel.showBuilding(def('harbor'));
    const quay = sectionEl(panel, 'harbor-quay');
    assert.equal(quay.querySelectorAll('.activity-panel__harbor-lane').length, 1, 'pending lanes still render');
    assert.match(quay.textContent, /Failed pushes unavailable/);
    const cells = panel._buildingContentEl.querySelector('dl').children;
    assert.deepEqual(cells.map(cell => cell.querySelector('dd').textContent), ['2', '1', '—']);
    assert.ok(cells[2].querySelector('dd').classList.contains('activity-panel__kpi-value--unavailable'));
    panel.showBuilding(def('watchtower'));
    assert.equal(panel._buildingContentEl.querySelector('dl').children[1].querySelector('dd').textContent, '—');
});

test('cached Mine and Forge event readings expire after a minute without a snapshot getter', (t) => {
    const env = installDom(t);
    const { panel, renderer } = makePanel(env, { agents: [agent('x1')] });
    renderer.getBuildingPanelSnapshot = undefined;
    eventBus.emit('building:forge-workload', { editCalls: 7 });
    eventBus.emit('building:mine-assay', { sessions: 1, tokens: { covered: 1, input: 10, cacheRead: 0 }, cost: { usd: 0.01, covered: 1 } });
    const now = Date.now();
    assert.deepEqual(panel._buildingPanelInput(def('forge'), now).forgeWorkload, { editCalls: 7 });
    assert.equal(panel._buildingPanelInput(def('mine'), now).mineAssay.sessions, 1);
    assert.equal(panel._buildingPanelInput(def('forge'), now + 61_000).forgeWorkload, null);
    assert.equal(panel._buildingPanelInput(def('mine'), now + 61_000).mineAssay, null);
    const forge = buildBuildingPanelModel(panel._buildingPanelInput(def('forge'), now + 61_000));
    assert.equal(forge.kpis.find(kpi => kpi.key === 'edits-60s').value, '—');
    // A fresh snapshot reading always wins over the cache.
    renderer.getBuildingPanelSnapshot = () => ({ forgeWorkload: { editCalls: 2 } });
    assert.deepEqual(panel._buildingPanelInput(def('forge'), now).forgeWorkload, { editCalls: 2 });
});

test('a real Agent pins under its full name and an idle pin shows no tool icon', (t) => {
    const env = installDom(t);
    const pinned = new Agent({ id: 'p2', name: 'hobotnica-very-long-name', status: 'idle', provider: 'claude', model: 'claude-opus-5-5' });
    assert.notEqual(pinned.displayName, pinned.name, 'displayName pre-truncates');
    const { panel } = makePanel(env, { agents: [pinned] });
    panel._pinned.add('p2');
    panel.showBuilding(def('forge'));
    panel._renderPinCompare();
    const cell = panel._pinStripEl.querySelector('.activity-panel__pin-cell');
    assert.equal(cell.querySelector('.activity-panel__pin-name').textContent, 'hobotnica-very-long-name');
    assert.equal(cell.querySelector('.activity-panel__pin-tool').querySelector('svg'), null, 'no `?` icon when idle');
    assert.match(cell.getAttribute('aria-label'), /hobotnica-very-long-name/);
    assert.match(cell.getAttribute('aria-label'), /cost/);
});

test('100 distressed sessions mount at most six Beacon tickers while collapsed', (t) => {
    const env = installDom(t);
    const agents = Array.from({ length: 100 }, (_, index) => agent(`z${index}`, { status: 'errored', statusSince: NOW - index * 1000 }));
    const { panel } = makePanel(env, { agents });
    panel.showBuilding(def('watchtower'));
    const beacon = sectionEl(panel, 'beacon');
    assert.equal(beacon.querySelectorAll('.activity-panel__roster-row').length, 6);
    const summaries = beacon.querySelectorAll('summary').map(node => node.dataset.focusKey);
    assert.deepEqual(summaries, ['more:beacon-distressed']);
    // Six distress ages plus the one failed Harbor lane.
    assert.ok(panel._buildingRenderer.elapsedSubscriptionCount <= 7, `${panel._buildingRenderer.elapsedSubscriptionCount} tickers`);
    assert.equal(beacon.querySelector('.activity-panel__building-meta'), null, 'no lit/dark subtitle');
    assert.equal(beacon.querySelector('ul').getAttribute('role'), 'list');
});

test('the KPI strip is a valid <dl> and a clickable KPI names its target', (t) => {
    const env = installDom(t);
    const agents = [agent('k1', { name: 'Rowan', status: 'waiting_on_user', awaitingSince: NOW - 60_000 }), agent('k2')];
    const { panel } = makePanel(env, { agents });
    panel.showBuilding(def('command'));
    const strip = panel._buildingContentEl.querySelector('dl');
    for (const cell of strip.children) {
        assert.equal(cell.tagName, 'DIV');
        assert.deepEqual(cell.children.map(child => child.tagName), ['DT', 'DD'], 'dt precedes dd');
        assert.equal(cell.getAttribute('aria-label'), null, 'no aria-label on a cell');
    }
    const hit = strip.querySelector('.activity-panel__kpi-hit');
    assert.equal(hit.parentNode.tagName, 'DD');
    assert.equal(hit.dataset.focusKey, 'kpi:needs-you');
    assert.equal(hit.getAttribute('aria-label'), '1 need you — select Rowan (waiting longest)');
    assert.equal(panel.dom.panelAgentName.getAttribute('role'), 'heading');
    assert.equal(panel.dom.panelAgentName.getAttribute('aria-level'), '2');
});

test('the director cache keeps four recent tools and its type; a newer snapshot beats an older overlay', (t) => {
    const env = installDom(t);
    const { panel } = makePanel(env, { agents: [agent('d1')] });
    panel.showBuilding(def('forge'));
    const tools = Array.from({ length: 6 }, (_, index) => ({ agentId: `a${index}`, label: `tool ${index}`, ts: NOW - 1000 + index }));
    eventBus.emit('village:building-signal', { type: 'forge', updatedAt: NOW - 10_000, counts: { working: 1 }, recentTools: tools });
    const overlay = panel._buildingSignalByType.get('forge');
    assert.equal(overlay.type, 'forge');
    assert.deepEqual(overlay.recentTools.map(entry => entry.agentId), ['a2', 'a3', 'a4', 'a5'], 'the newest four');
    eventBus.emit('village:director', { buildingSignals: [{ type: 'forge', updatedAt: NOW, counts: { working: 5 } }] });
    assert.equal(panel._buildingSignalByType.has('forge'), false, 'the older overlay gives way');
    assert.equal(panel._buildingExternalData('forge').counts.working, 5);
    eventBus.emit('village:building-signal', { type: 'forge', updatedAt: NOW + 1000, counts: { working: 2 } });
    assert.equal(panel._buildingExternalData('forge').counts.working, 2, 'a newer overlay still wins');
    eventBus.emit('village:director', { buildingSignals: [{ type: 'forge', updatedAt: NOW + 500, counts: { working: 9 } }] });
    assert.equal(panel._buildingExternalData('forge').counts.working, 2, 'an overlay newer than the snapshot stays');
});

test('a held pointer keeps the same target through click and applies the latest live model afterwards', async t => {
    const env = installDom(t);
    const agents = [agent('a'), agent('b')];
    const { panel, world } = makePanel(env, { agents, occupants: { forge: ['a', 'b'] } });
    panel.showBuilding(def('forge'));
    const row = findByFocus(panel, 'agent:a');
    row.dispatchEvent({ type: 'pointerdown', pointerId: 4, bubbles: true });
    world.agents.get('b').status = 'waiting_on_user';
    panel._renderBuildingSignal();
    assert.equal(findByFocus(panel, 'agent:a'), row);
    world.agents.delete('b');
    panel._renderBuildingSignal();
    row.dispatchEvent({ type: 'pointerup', pointerId: 4, bubbles: true });
    assert.equal(findByFocus(panel, 'agent:a'), row);
    let received = false;
    row.addEventListener('click', () => { received = row.isConnected; });
    panel._buildingRenderer._selectAgent = () => {};
    row.click();
    assert.equal(received, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(findByFocus(panel, 'agent:b'), null);
});

test('interactive rows moving into closed overflow keep focus by key', t => {
    const env = installDom(t);
    const root = env.doc.createElement('div');
    env.body.append(root);
    const renderer = new BuildingPanelRenderer();
    t.after(() => renderer.destroy());
    const row = id => ({
        key: id, agentId: id, name: id, parentId: id, targetAgentId: id,
        phases: [{ phase: 'Work', done: 0, total: 1 }], agents: [{ agentId: id, name: id }],
    });
    const a = row('a'), b = row('b');
    for (const [key, focusKey, disclosure] of [
        ['roster', 'agent:a', 'roster'],
        ['longest-waiting', 'agent:a', 'longest-waiting'],
        ['crews', 'squad:a', 'crews'],
        ['taskboard-plans', 'plan:a', 'plans'],
        ['taskboard-plans', 'phases:a', 'plans'],
        ['forge-anvil', 'chip:a:a', 'forge-anvil'],
        ['archive-files', 'chip:a:a', 'archive-files'],
        ['portal-hosts', 'chip:a:a', 'hosts'],
        ['mine-sessions', 'session:a', 'sessions'],
        ['archive-compactions', 'compaction:a', 'compactions'],
    ]) {
        renderer.clear();
        const draw = (first, second) => renderer.render(root, {
            type: 'forge', kpis: [],
            sections: [{ key, signature: first.agentId, visible: [first], overflow: [second], hiddenCount: 1 }],
        });
        const details = () => root.querySelector(`[data-more-key="${disclosure}"]`);
        const control = () => root.querySelector(`[data-focus-key="${focusKey}"]`);
        draw(a, b);
        assert.equal(details().open, false);
        control().focus();
        draw(b, a);
        assert.equal(details().open, true, key);
        assert.ok(details().contains(control()), focusKey);
        assert.equal(env.doc.activeElement, control(), focusKey);
    }
});

test('focus reveals only the matching beacon disclosure and follows nested Harbor lanes', t => {
    const env = installDom(t);
    const root = env.doc.createElement('div');
    env.body.append(root);
    const renderer = new BuildingPanelRenderer();
    t.after(() => renderer.destroy());
    const a = { key: 'a', agentId: 'a' }, b = { key: 'b', agentId: 'b' };
    const draw = section => renderer.render(root, { type: 'watchtower', kpis: [], sections: [section] });
    const open = () => root.querySelectorAll('details').filter(node => node.open).map(node => node.dataset.moreKey);
    const focus = key => root.querySelector(`[data-focus-key="${key}"]`).focus();
    const beacon = (first, second) => draw({
        key: 'beacon', lit: true,
        visibleDistressed: [first], overflowDistressed: [second], hiddenDistressed: 1,
        visibleFailedLanes: [first], overflowFailedLanes: [second], hiddenFailedLanes: 1,
    });
    for (const [key, disclosure] of [['agent:a', 'beacon-distressed'], ['lane:a', 'beacon-lanes']]) {
        renderer.clear();
        beacon(a, b);
        focus(key);
        beacon(b, a);
        assert.deepEqual(open(), [disclosure]);
        assert.equal(env.doc.activeElement.dataset.focusKey, key);
    }
    const group = { key: 'repo', lanes: [a], overflowLanes: [b], hiddenLaneCount: 1 };
    draw({ key: 'harbor-quay', available: true, groups: [group] });
    focus('lane:a');
    draw({
        key: 'harbor-quay', available: true, groups: [{ key: 'other', lanes: [] }],
        overflowGroups: [{ ...group, lanes: [b], overflowLanes: [a] }], hiddenGroupCount: 1,
    });
    assert.deepEqual(open(), ['repos', 'harbor:repo']);
    assert.equal(env.doc.activeElement, root.querySelector('[data-focus-key="lane:a"]'));
});
