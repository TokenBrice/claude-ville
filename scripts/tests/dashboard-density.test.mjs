import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { installFolioGlobals, MiniElement } from './support/dashboard-folio-dom.mjs';
import { DashboardRenderer } from '../../claudeville/src/presentation/dashboard-mode/DashboardRenderer.js';
import { modelPresentation, providerPresentation } from '../../claudeville/src/presentation/shared/AgentPresentation.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { sessionDetailsService } from '../../claudeville/src/presentation/shared/SessionDetailsService.js';
import { EVENTS } from '../../claudeville/src/domain/events/eventNames.js';

const dashboardCss = new URL('../../claudeville/css/dashboard.css', import.meta.url);
const sidebarCss = new URL('../../claudeville/css/sidebar.css', import.meta.url);

class Element extends MiniElement {
    prepend(child) { this.insertBefore(child, this.firstChild); }
    scrollIntoView() { this.scrolled = true; }
    querySelectorAll(selector) {
        return super.querySelectorAll(selector === '.dash-card[data-agent-id]' ? '.dash-card' : selector);
    }
}

function dashboard(t, agents) {
    const nodes = new Map(['dashboardGrid', 'dashboardAttentionQueue', 'dashboardEmpty', 'agentList']
        .map(key => [key, new Element()]));
    let dash;
    installFolioGlobals(t, {
        Node: Element,
        window: new EventTarget(),
        document: Object.assign(new EventTarget(), {
            body: new Element('body'), hidden: true,
            documentElement: { dataset: { cvProfile: '' } },
            getElementById: id => nodes.get(id),
            createElement: tag => new Element(tag),
            createElementNS: (_, tag) => new Element(tag),
            createTextNode: textContent => ({ nodeType: 3, textContent }),
            querySelectorAll: () => [],
        }),
    }, () => dash?.destroy());

    const world = { agents: new Map(agents.map(a => [a.id, a])) };
    dash = new DashboardRenderer(world);
    dash.active = true;
    dash._motionQuery = { matches: true };
    dash.quotaRail.render = () => {};
    dash._mountHero = () => {};
    // The references normally parsed from the card HTML.
    const fields = names => Object.fromEntries(names.split(' ').map(name => [name, new Element()]));
    dash._createCard = agent => {
        const card = new Element();
        card.dataset.agentId = agent.id;
        const select = new Element('button');
        select.className = 'dash-card__select';
        card.appendChild(select);
        card._elements = {
            ...fields('branch model workflowBadge signalSource detailStatus currentTool toolIcon toolDetail now nowIcon message detail children childrenSource'),
            select,
            call: {
                ...fields('meta quote gauge gaugeLabel usage first exception prov'),
                crew: Object.assign(new Element('button'), { hidden: true }),
                parent: Object.assign(new Element('button'), { hidden: true }),
            },
        };
        return card;
    };
    return dash;
}

const laneCards = dash => [...dash._bellEl.children];
const featuredIds = dash => laneCards(dash).filter(card => card.dataset.featured === 'true').map(card => card.dataset.agentId);
const answerFirstIds = dash => laneCards(dash).filter(card => !card._elements.call.first.hidden).map(card => card.dataset.agentId);

test('a finished lead ranks after the alarms and before live work, longest wait first', t => {
    const agents = [
        { id: 'idle', status: 'idle' },
        { id: 'work', status: 'working' },
        { id: 'new', status: 'completed', turnState: 'awaiting_input', awaitingSince: 90 },
        { id: 'old', status: 'completed', turnState: 'awaiting_input', awaitingSince: 10 },
        { id: 'ask', status: 'waiting_on_user', awaitingSince: 50 },
    ];
    const dash = dashboard(t, agents);
    dash._sortRows(agents);
    assert.deepEqual(agents.map(agent => agent.id), ['ask', 'old', 'new', 'work', 'idle']);
    const card = dash._createCard(agents[1]);
    dash._updateCard(card, agents[1]);
    assert.equal(card.classList.contains('dash-card--your-move'), true);
    assert.equal(card._elements.detailStatus.textContent, 'Your move');
});

test('TOKENS and COST heads cycle most, least, default; unknown sorts last and the choice is kept', t => {
    const saved = new Map();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
        getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key),
    } });
    t.after(() => { if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous); else delete globalThis.sessionStorage; });
    const agent = (id, input, usd) => ({
        id, status: 'working', provider: 'claude', tokens: { input, output: 0, availability: input === null ? 'unavailable' : 'complete' },
        cost: { usd, source: 'provider' },
    });
    const agents = [agent('mid', 200, 9), agent('none', null, null), agent('low', 100, 5), agent('high', 300, 1)];
    const dash = dashboard(t, agents);
    dash.render = () => {};
    const order = () => { const rows = [...agents]; dash._sortRows(rows); return rows.map(row => row.id); };
    const standing = order();
    dash._cycleColumnSort('tokens');
    assert.deepEqual(order(), ['high', 'mid', 'low', 'none']);
    assert.equal(saved.get('claudeville.dashboard.columnSort'), 'tokens:descending');
    dash._cycleColumnSort('tokens');
    assert.deepEqual(order(), ['low', 'mid', 'high', 'none']);
    dash._cycleColumnSort('cost');
    assert.deepEqual(order(), ['mid', 'low', 'high', 'none']);
    assert.deepEqual(new DashboardRenderer({ agents: new Map() })._columnSort, { key: 'cost', direction: 'descending' });
    dash._cycleColumnSort('cost');
    dash._cycleColumnSort('cost');
    assert.deepEqual(order(), standing);
    assert.equal(saved.size, 0);
});

test('lane provider label stays in meta ink and its hue moves to a 2x6 pip', t => {
    const agent = { id: 'moss', name: 'Moss', status: 'waiting_on_user', provider: 'codex', awaitingSince: 10 };
    const dash = dashboard(t, [agent]);
    dash.render();
    const [providerEl] = dash.cards.get('moss')._elements.call.meta.children;
    assert.equal(providerEl.className, 'dash-card__call-provider');
    assert.equal(providerEl.style.color, '', 'no inline provider hue on the label');
    const [pip, label] = providerEl.children;
    const expected = providerPresentation(agent.provider, modelPresentation(agent).identity).badge;
    assert.equal(pip.className, 'dash-card__call-provider-pip');
    assert.equal(pip.getAttribute('aria-hidden'), 'true');
    assert.equal(pip.style.background, expected.color);
    assert.equal(label.textContent, expected.label);
});

test('four lane cards compact the lane around a featured card without moving ANSWER FIRST', t => {
    const agents = [
        { id: 'old', status: 'rate_limited', provider: 'codex', awaitingSince: 10 },
        { id: 'one', status: 'errored', provider: 'claude', awaitingSince: 20 },
        { id: 'two', status: 'errored', provider: 'claude', awaitingSince: 30 },
        { id: 'three', status: 'waiting_on_user', provider: 'claude', awaitingSince: 40 },
        { id: 'four', status: 'waiting_on_user', provider: 'claude', awaitingSince: 50 },
    ];
    const dash = dashboard(t, agents.slice(0, 3));
    dash.render();
    assert.equal(dash._bellEl.classList.contains('dashboard__bell--compact'), false);
    assert.deepEqual(featuredIds(dash), []);

    dash.world.agents.set('three', agents[3]);
    dash.render();
    assert.equal(dash._bellEl.classList.contains('dashboard__bell--compact'), true);
    assert.deepEqual(featuredIds(dash), ['old']);
    assert.deepEqual(answerFirstIds(dash), ['old']);

    // A class rewrite in _updateCard keeps the attribute.
    const featured = dash.cards.get('old');
    const before = featured.className;
    agents[0].name = 'Renamed';
    dash.world.agents.get('old').status = 'errored';
    dash._updateCard(featured, dash.world.agents.get('old'));
    assert.notEqual(featured.className, before);
    assert.equal(featured.dataset.featured, 'true');
    dash.world.agents.get('old').status = 'rate_limited';

    // Filters hide the fleet leader: the lane's first card is featured, and
    // ANSWER FIRST is never reassigned to the filtered subset.
    dash.world.agents.set('four', agents[4]);
    dash._providerFilters.add('claude');
    dash.render();
    assert.equal(dash.cards.has('old'), false);
    assert.equal(dash._bellEl.classList.contains('dashboard__bell--compact'), true);
    assert.deepEqual(featuredIds(dash), [laneCards(dash)[0].dataset.agentId]);
    assert.deepEqual(answerFirstIds(dash), []);

    dash.world.agents.delete('four');
    dash.render();
    assert.equal(dash._bellEl.classList.contains('dashboard__bell--compact'), false);
    assert.deepEqual(featuredIds(dash), []);
    for (const card of dash.cards.values()) assert.equal(card.dataset.featured, undefined);
});

test('ultrawide multicol needs two real columns, and its CSS is gated on the lanes class', async t => {
    const dash = dashboard(t, []);
    const classes = new Set();
    const props = new Map();
    const grid = {
        clientWidth: 2152,
        style: { display: '', getPropertyValue: key => props.get(key) || '', setProperty: (key, value) => props.set(key, value) },
        classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)), contains: name => classes.has(name) },
        parentElement: { clientHeight: 1200, scrollTop: 0, getBoundingClientRect: () => ({ top: 0 }) },
        getBoundingClientRect: () => ({ bottom: 400 }),
    };
    dash.gridEl = grid;
    dash._ultrawideQuery = { matches: true };
    dash._syncUltrawide();
    assert.equal(classes.has('dashboard__grid--lanes'), false, 'one 1100 px column at 2152 px');
    grid.clientWidth = 2216;
    dash._syncUltrawide();
    assert.equal(classes.has('dashboard__grid--lanes'), true);
    grid.clientWidth = 2152;
    dash._syncUltrawide();
    assert.equal(classes.has('dashboard__grid--lanes'), false);
    dash.gridEl = null;

    const css = await readFile(dashboardCss, 'utf8');
    const start = css.indexOf('@media (min-width: 2400px) {');
    const media = css.slice(start + '@media (min-width: 2400px) {'.length, css.indexOf('\n}\n', start));
    const rules = [...media.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => [selector.trim(), body]);
    for (const [selector, body] of rules) {
        if (/column-width|position:\s*static|display:\s*block/.test(body)) {
            assert.match(selector, /dashboard__grid--lanes/, `${selector} is gated on two columns`);
        }
    }
    assert.match(css, /\.dashboard__bell\s*\{[^}]*minmax\(380px, 1fr\)/);
    assert.match(css, /\.dash-card__call-gauge\s*\{[^}]*flex-wrap:\s*wrap/);
    assert.match(css, /\.dash-card__strip-axis\s*\{[^}]*color:\s*var\(--ink-3\)/);
    assert.match(css, /\.dashboard__bell--compact > \.dash-card--call:not\(\[data-featured="true"\]\)/);
    const sidebar = await readFile(sidebarCss, 'utf8');
    assert.match(sidebar, /body:has\(#btnModeDashboard\.topbar__mode-btn--active\) \.attention-shelf\s*\{\s*display:\s*none;/);
});

test('a lane lead states its crew in the footer and a lane child names its parent', async t => {
    const lead = { id: 'lead', name: 'Prime', status: 'waiting_on_user', provider: 'claude', awaitingSince: 10, projectPath: '/repo/a' };
    const kidA = { id: 'kid-a', name: 'Scout', status: 'errored', provider: 'claude', awaitingSince: 20, parentSessionId: 'lead', projectPath: '/repo/a' };
    const kidB = { id: 'kid-b', name: 'Review', status: 'working', provider: 'claude', parentSessionId: 'lead', projectPath: '/repo/a' };
    const dash = dashboard(t, [lead, kidA, kidB]);
    dash.render();

    const leadCall = dash.cards.get('lead')._elements.call;
    assert.equal(leadCall.crew.hidden, false);
    assert.equal(leadCall.crew.textContent, '+2 crew (1 error)');
    assert.equal(leadCall.parent.hidden, true);
    const kidCall = dash.cards.get('kid-a')._elements.call;
    assert.equal(kidCall.parent.hidden, false);
    assert.equal(kidCall.parent.textContent, 'child of Prime');
    assert.equal(kidCall.parent.dataset.parentId, 'lead');
    assert.equal(kidCall.crew.hidden, true);

    // The summary is one click from the folded crew: it selects the lead
    // (real footer buttons from _ensureCallBlock, outside the select button).
    const selected = [];
    const off = eventBus.on(EVENTS.AGENT_SELECTED, agent => selected.push(agent?.id));
    t.after(off);
    const card = new Element();
    card.dataset.agentId = 'lead';
    const select = new Element('button');
    card.appendChild(select);
    card._elements = { select, call: null };
    const refs = dash._ensureCallBlock(card);
    assert.equal(select.contains(refs.crew), false);
    assert.equal(refs.footer.children.indexOf(refs.crew), 0, 'crew summary sits left of the actions');
    refs.crew.click();
    assert.deepEqual(selected, ['lead']);
    refs.parent.dataset.parentId = 'lead';
    refs.parent.click();
    assert.deepEqual(selected, ['lead', 'lead']);

    // Off the lane the cross-references go away.
    const leadCard = dash.cards.get('lead');
    leadCard.remove();
    dash._updateCallCrossRefs(leadCard, lead, [kidA, kidB]);
    assert.equal(leadCall.crew.hidden, true);
    assert.equal(leadCall.crew.textContent, '');

    const css = await readFile(dashboardCss, 'utf8');
    assert.match(css, /\.dash-card--call:not\(\.dash-card--selected\) > \.dash-card__kids\s*\{\s*display:\s*none;/);
    assert.match(css, /\.dash-card--call\.dash-card--selected \.dash-card__call-crew\s*\{\s*display:\s*none;/);
});

test('Phase 3 edge cases: hero sizing, render order, ultrawide compact slots, cleanup, focus, and cross-ref updates', async t => {
    const mobileCss = new URL('../../claudeville/css/mobile.css', import.meta.url);
    const agents = [
        { id: 'a1', name: 'One', status: 'waiting_on_user', provider: 'claude', awaitingSince: 40 },
        { id: 'a2', name: 'Two', status: 'waiting_on_user', provider: 'claude', awaitingSince: 30 },
        { id: 'a3', name: 'Three', status: 'waiting_on_user', provider: 'claude', awaitingSince: 20 },
        { id: 'a4', name: 'Four', status: 'rate_limited', provider: 'codex', awaitingSince: 10 },
    ];
    const dash = dashboard(t, agents);

    // 1. render() runs _syncAnswerFirst before _syncUltrawide and _finishLaneFlip.
    const order = [];
    const origSync = dash._syncAnswerFirst.bind(dash);
    const origUltra = dash._syncUltrawide.bind(dash);
    const origFlip = dash._finishLaneFlip.bind(dash);
    dash._syncAnswerFirst = () => { order.push('answerFirst'); origSync(); };
    dash._syncUltrawide = () => { order.push('ultrawide'); origUltra(); };
    dash._finishLaneFlip = (flip) => { order.push('flip'); origFlip(flip); };
    dash.render();
    assert.deepEqual(order, ['answerFirst', 'ultrawide', 'flip']);
    dash._syncAnswerFirst = origSync;
    dash._syncUltrawide = origUltra;
    dash._finishLaneFlip = origFlip;

    // 2. Ultrawide compact promotes a middle/late featured hero to firstChild
    //    (single featured attr, aligned DOM/visual order) and balances (laneCards - 1).
    assert.deepEqual(featuredIds(dash), ['a4']);
    assert.equal(dash._bellEl.firstChild.dataset.agentId, 'a4', 'featured hero moves to index 0');
    const props = new Map();
    const classes = new Set();
    dash.gridEl = {
        clientWidth: 2216,
        style: { display: '', getPropertyValue: k => props.get(k) || '', setProperty: (k, v) => props.set(k, v) },
        classList: { toggle: (n, on) => (on ? classes.add(n) : classes.delete(n)), contains: n => classes.has(n) },
        parentElement: { clientHeight: 1200, scrollTop: 0, getBoundingClientRect: () => ({ top: 0 }) },
        getBoundingClientRect: () => ({ bottom: 400 }),
    };
    dash._ultrawideQuery = { matches: true };
    // 4 cards (1 featured + 3 compact) in 4 slots -> 3 balanced columns.
    dash._syncUltrawide();
    assert.equal(props.get('--dash-lane-cols'), '3');
    // 5 cards -> 4 columns; 6 cards -> 3 columns (3 + 2).
    dash._bellEl.appendChild(new Element());
    dash._syncUltrawide();
    assert.equal(props.get('--dash-lane-cols'), '4');
    dash._bellEl.appendChild(new Element());
    dash._syncUltrawide();
    assert.equal(props.get('--dash-lane-cols'), '3');
    dash.gridEl = document.getElementById('dashboardGrid');

    // 3. _heroCanvasFor strips inline width/height so CSS controls 64px vs 32px.
    const appearance = new Proxy({}, { get: () => '#111' });
    const doc = document;
    const origCreate = doc.createElement;
    const origImage = globalThis.Image;
    globalThis.Image = class { set src(v) { this._src = v; } };
    const noopCtx = new Proxy({}, { get: () => () => {} });
    doc.createElement = tag => {
        const node = origCreate(tag);
        if (tag === 'canvas') {
            node.getContext = () => noopCtx;
            node.removeAttribute = attr => { if (attr === 'style') { node.style.width = ''; node.style.height = ''; } };
        }
        return node;
    };
    t.after(() => {
        doc.createElement = origCreate;
        globalThis.Image = origImage;
    });
    const heroCard = new Element();
    const hero = dash._heroCanvasFor(heroCard, { ...agents[0], appearance });
    assert.equal(hero.canvas.style.width, '');
    assert.equal(hero.canvas.style.height, '');
    hero.destroy?.();

    // 4. Empty fleet (4 -> 0) and _removeCard clear _featuredCardEl and compact class.
    const prevFeatured = dash._featuredCardEl;
    assert.ok(prevFeatured);
    dash._removeCard(prevFeatured.dataset.agentId);
    assert.equal(dash._featuredCardEl, null);
    assert.equal(prevFeatured.dataset.featured, undefined);
    dash.world.agents.clear();
    dash.render();
    assert.equal(dash._featuredCardEl, null);
    assert.equal(dash._bellEl.classList.contains('dashboard__bell--compact'), false);

    // 5. Cross-ref: self-parent guard (parent AND crew), lead rename, reparenting, and focus transfer.
    const lead = { id: 'lead', name: 'Alpha', status: 'waiting_on_user', provider: 'claude', awaitingSince: 10, projectPath: '/p' };
    const lead2 = { id: 'lead2', name: 'Gamma', status: 'waiting_on_user', provider: 'claude', awaitingSince: 12, projectPath: '/p' };
    const selfLoop = { id: 'loop', name: 'Loop', status: 'errored', provider: 'claude', awaitingSince: 15, parentSessionId: 'loop', projectPath: '/p' };
    const child = { id: 'kid', name: 'Beta', status: 'errored', provider: 'codex', awaitingSince: 20, parentSessionId: 'lead', projectPath: '/p' };
    const quietKid = { id: 'qkid', name: 'Quiet', status: 'working', provider: 'codex', parentSessionId: 'lead', projectPath: '/p', appearance };
    dash.world.agents.set('lead', lead);
    dash.world.agents.set('lead2', lead2);
    dash.world.agents.set('loop', selfLoop);
    dash.world.agents.set('kid', child);
    dash.world.agents.set('qkid', quietKid);
    dash.render();
    assert.equal(dash.cards.get('loop')._elements.call.parent.hidden, true, 'self-parent hides parent');
    assert.equal(dash.cards.get('loop')._elements.call.crew.hidden, true, 'self-parent hides crew');
    assert.equal(dash.cards.get('kid')._elements.call.parent.textContent, 'child of Alpha');
    lead.name = 'Omega';
    dash._onAgentUpdated(lead);
    await Promise.resolve();
    assert.equal(dash.cards.get('kid')._elements.call.parent.textContent, 'child of Omega');

    // Reparenting within one project queues a full render so both old & new leads refresh.
    child.parentSessionId = 'lead2';
    dash._onAgentUpdated(child);
    assert.equal(dash._flushRender, true);
    await Promise.resolve();
    assert.equal(dash.cards.get('lead')._elements.call.crew.textContent, '+1 crew');
    assert.equal(dash.cards.get('lead2')._elements.call.crew.textContent, '+1 crew (1 error)');

    // Crew click focuses first kid button when present.
    let focusedEl = null;
    const leadCard = dash.cards.get('lead');
    const kidBtn = new Element('button');
    kidBtn.focus = () => { focusedEl = kidBtn; };
    const kidsWrap = new Element('div');
    kidsWrap.className = 'dash-card__kids';
    kidsWrap.hidden = false;
    kidsWrap.appendChild(kidBtn);
    leadCard.appendChild(kidsWrap);
    leadCard._elements.kids = kidsWrap;
    leadCard._elements.select.focus = () => { focusedEl = leadCard._elements.select; };
    dash._flushQueued = false;
    dash._focusAgentAfterFlush('lead', { preferKid: true });
    assert.equal(focusedEl, kidBtn);

    // Real kid click on a filtered-out non-actionable kid falls back to owning lead after queued render.
    dash._providerFilters.add('claude');
    dash.render();
    assert.equal(dash.cards.has('qkid'), false);
    const realKidRow = kidsWrap.children.find(el => el.dataset?.childId === 'qkid');
    assert.ok(realKidRow, 'kid row rendered in lead strip');
    focusedEl = null;
    dash.cards.get('lead')._elements.select.focus = () => { focusedEl = dash.cards.get('lead')._elements.select; };
    realKidRow.click();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(focusedEl, dash.cards.get('lead')._elements.select);

    // Escape from inside a lane card's kid strip restores focus to the owning card.
    focusedEl = null;
    const ownerCard = dash.cards.get('lead');
    kidBtn.closest = sel => (sel === '.dash-card--call .dash-card__kids' ? kidsWrap : sel === '.dash-card--call' ? ownerCard : null);
    ownerCard.appendChild(kidsWrap);
    document.activeElement = kidBtn;
    document.querySelector = () => null;
    const origContains = dash.gridEl.contains.bind(dash.gridEl);
    dash.gridEl.contains = node => node === kidBtn || origContains(node);
    dash._handleDashboardKeyboardCommand({ code: 'Escape', preventDefault() {}, ctrlKey: false, metaKey: false, altKey: false });
    await Promise.resolve();
    assert.equal(focusedEl, ownerCard._elements.select);

    // Filtered-out actionable parent is revealed and focused when requested.
    dash.world.agents.delete('qkid');
    dash._providerFilters.clear();
    dash._providerFilters.add('codex');
    dash.render();
    assert.equal(dash.cards.has('lead'), false);
    dash._focusAgentAfterFlush('lead', { revealActionable: true });
    assert.equal(dash.cards.has('lead'), true);

    // 6. CSS assertions for selected compact cards, wrapping, focus outlines, ultrawide hero, and /m/ footer.
    const css = await readFile(dashboardCss, 'utf8');
    assert.match(css, /#dashboardGrid\.dashboard__grid--lanes > \.dashboard__bell--compact\s*\{[^}]*align-items:\s*start/);
    assert.match(css, /#dashboardGrid\.dashboard__grid--lanes > \.dashboard__bell--compact > \[data-featured="true"\]\s*\{[^}]*grid-column:\s*1 \/ -1/);
    assert.match(css, /\.dash-card__call-hero canvas\s*\{[^}]*width:\s*100%[^}]*height:\s*100%/);
    assert.match(css, /\.dash-card__call-hero\s*\{[^}]*overflow:\s*hidden/);
    assert.match(css, /\.dash-card__call-blocker-text\s*\{[^}]*overflow-wrap:\s*anywhere/);
    assert.match(css, /\.dash-card__call-crew:focus-visible,[\s\S]*?outline:\s*2px solid var\(--cv-focus\)/);
    assert.match(css, /:not\(\[data-featured="true"\]\):not\(\.dash-card--selected\) :is\(\.dash-card__call-quote/);
    const mCss = await readFile(mobileCss, 'utf8');
    assert.match(mCss, /:root\[data-cv-profile="mobile"\] \.dashboard__bell--compact > \.dash-card--call:not\(\[data-featured="true"\]\) > \.dash-card__call-footer\s*\{[^}]*flex:\s*1 0 100%[^}]*padding:\s*0 12px 8px 16px/);
});

test('a folded crew batch refreshes one lead without layout, then promotes an actionable helper', async t => {
    const lead = { id: 'lead', status: 'waiting_on_user', awaitingSince: 5 };
    const kids = Array.from({ length: 100 }, (_, index) => ({
        id: 'kid-' + index, parentSessionId: lead.id, status: 'working', isSubagent: true,
    }));
    const dash = dashboard(t, [lead, ...kids]);
    dash.render();
    const render = t.mock.method(dash, 'render');
    const paints = t.mock.method(dash, '_updateCard');
    const layout = t.mock.method(dash, '_syncAttentionLayout');
    const scans = t.mock.method(dash.world.agents, 'values');
    for (const child of kids) dash._onAgentUpdated(child);
    await Promise.resolve();
    assert.equal(render.mock.callCount(), 0);
    assert.equal(paints.mock.callCount(), 1);
    assert.equal(layout.mock.callCount(), 0);
    assert.equal(scans.mock.callCount(), 1);
    assert.equal(dash._crewSize(lead.id), 100);
    kids[0].status = 'errored';
    dash._onAgentUpdated(kids[0]);
    await Promise.resolve();
    assert.equal(render.mock.callCount(), 1);
    assert.ok(dash.cards.has(kids[0].id));

    dash._providerFilters.add('codex');
    dash.render();
    render.mock.resetCalls();
    dash._onAgentUpdated(lead);
    await Promise.resolve();
    assert.equal(render.mock.callCount(), 0, 'filtered rows stay hidden without relayout');
    const filter = { query: 'missing', matches: [] };
    dash._onSharedFilterChanged(filter);
    await Promise.resolve();
    render.mock.resetCalls();
    dash._onSharedFilterChanged(filter);
    await Promise.resolve();
    assert.equal(render.mock.callCount(), 0, 'unchanged sidebar results need no new layout');
});

test('working rows and projects hold their order as pending calls change', t => {
    const agents = ['a', 'b'].map((id, i) => ({ id, status: 'working', projectPath: '/' + id, pendingSince: i + 1 }));
    const dash = dashboard(t, agents);
    dash._rememberStableOrder(agents);
    agents[0].pendingSince = 20;
    const groups = [...dash._groupAgentsByProject(agents)];
    dash._sortProjectGroups(groups);
    dash._sortRows(agents);
    assert.deepEqual(groups.map(([path]) => path), ['/a', '/b']);
    assert.deepEqual(agents.map(agent => agent.id), ['a', 'b']);
});

test('compact lane stays in wait order and reactive portraits refresh both canvases', async t => {
    const agents = ['waiting_on_user', 'errored', 'waiting_on_user', 'rate_limited']
        .map((status, i) => ({ id: String(i), status, awaitingSince: 4 - i }));
    const dash = dashboard(t, agents);
    dash.render();
    const move = t.mock.method(dash._bellEl, 'appendChild');
    dash.render();
    assert.equal(move.mock.callCount(), 0);
    assert.deepEqual(laneCards(dash).map(card => card.dataset.agentId), ['3', '2', '1', '0']);
    const card = dash.cards.get('3');
    card._avatarCanvas = { destroy() {} };
    card._heroCanvas = { destroy() {} };
    const draws = t.mock.method(dash, '_scheduleAvatarDraw', () => {});
    for (const patch of [{ portraitExpression: 'alert' }, { portraitExpression: 'celebrate' }, { agentColor: 'orange' }]) {
        Object.assign(agents[3], patch);
        dash._updateCard(card, agents[3]);
        dash._updateCard(card, agents[3]);
    }
    assert.equal(draws.mock.callCount(), 3);
    delete agents[3].portraitExpression;
    agents[3].mood = { type: 'proud' };
    eventBus.emit(EVENTS.MOOD_CHANGED, { agent: agents[3] });
    await Promise.resolve();
    assert.equal(draws.mock.callCount(), 3, 'already celebrating');
    agents[3].mood = null;
    eventBus.emit(EVENTS.MOOD_CHANGED, { agent: agents[3] });
    await Promise.resolve();
    assert.equal(draws.mock.callCount(), 4);
    assert.equal(card._heroCanvas.agent, agents[3]);
    assert.equal(card._avatarCanvas.agent, agents[3]);
});

test('selection supersedes an in-flight request and uses live tokens until its own result', async t => {
    const agents = [{ id: 'a' }, { id: 'b' }];
    const dash = dashboard(t, agents);
    document.hidden = false;
    const pending = new Map();
    t.mock.method(sessionDetailsService, 'fetchSessionDetailsBatch', ([agent]) =>
        new Promise(resolve => pending.set(agent.id, resolve)));
    eventBus.emit(EVENTS.AGENT_SELECTED, agents[0]);
    dash.detailUsage.set('b', { stamp: sessionDetailsService.detailStamp(agents[1]), usage: { input: 999 } });
    eventBus.emit(EVENTS.AGENT_SELECTED, agents[1]);
    assert.equal(dash.detailUsage.has('b'), false);
    pending.get('b')(new Map([['b', { tokens: { input: 100 } }]]));
    await Promise.resolve();
    pending.get('a')(new Map([['a', { tokens: { input: 50 } }]]));
    await Promise.resolve();
    assert.deepEqual([...dash.detailUsage.keys()], ['b']);
    assert.equal(dash._currentUsageFooter(agents[1]).sortValues.tokens, 100);
});

test('destroy cancels the selected detail poll and ignores its pending response', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const agent = { id: 'lead', status: 'working' };
    const dash = dashboard(t, [agent]);
    eventBus.emit(EVENTS.AGENT_SELECTED, agent);
    document.hidden = false;
    const pending = Promise.withResolvers();
    const fetch = t.mock.method(sessionDetailsService, 'fetchSessionDetailsBatch', () => pending.promise);
    dash._startDetailFetching();
    assert.equal(fetch.mock.callCount(), 1);
    dash.destroy();
    pending.resolve(new Map([[agent.id, { tokens: { input: 100 }, toolHistory: [] }]]));
    await pending.promise;
    t.mock.timers.tick(30_000);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(dash.detailUsage.size, 0);
    assert.equal(dash._details.toolHistories.size, 0);
});

test('a newer token snapshot supersedes accepted detail in the selected row and column sort', async t => {
    const agent = { id: 'lead', status: 'working', tokens: { input: 10, output: 0 } };
    const dash = dashboard(t, [agent]);
    const card = dash._createCard(agent);
    dash.cards.set(agent.id, card);
    const refs = card._elements;
    for (const key of ['usageTokens', 'usageNew', 'usageCost', 'tools', 'toolList']) refs[key] = new Element();
    dash._columnSort = { key: 'tokens', direction: 'descending' };
    eventBus.emit(EVENTS.AGENT_SELECTED, agent);
    document.hidden = false;
    t.mock.method(sessionDetailsService, 'fetchSessionDetailsBatch', async () =>
        new Map([[agent.id, { tokenUsage: { input: 20, output: 0 } }]]));
    await dash._fetchAllDetails();
    assert.equal(refs.usageNew.textContent, '20');
    assert.equal(dash._columnSortValue(agent), 20);
    agent.tokens.input = 30;
    dash._updateCard(card, agent);
    assert.equal(refs.usageNew.textContent, '30');
    assert.equal(dash._columnSortValue(agent), 30);
    dash._syncSelectionControls(agent.id, null);
    assert.equal(refs.usageNew.textContent, '30');
});

test('hidden calls and project outcomes are observed but all three canvases wait for visibility', async t => {
    const agent = { id: 'lead', status: 'working', projectPath: '/repo' };
    const dash = dashboard(t, [agent]);
    dash._tapes.openedAt -= 20_000; // Allow the initial 15 s observation bucket to pass.
    const card = dash._createCard(agent);
    dash.cards.set(agent.id, card);
    const canvas = () => ({ getContext: t.mock.fn(() => null) });
    const tapeCanvas = canvas(), stripCanvas = canvas(), hoursCanvas = canvas();
    Object.assign(card._elements, { tapeCanvas, stripCanvas, strip: new Element() });
    const section = new Element();
    section._sectionRefs = { hoursCanvas };
    dash._sectionEls.set(dash._projectKeyFor(agent), section);
    dash._updateCard(card, agent);
    eventBus.emit(EVENTS.AGENT_SELECTED, agent);
    agent.currentTool = 'Read';
    eventBus.emit(EVENTS.AGENT_UPDATED, agent);
    eventBus.emit(EVENTS.OUTCOME_VERIFIED, { kind: 'commit', agentId: agent.id, at: Date.now() });
    await Promise.resolve();
    const paints = () => [tapeCanvas, stripCanvas, hoursCanvas].map(c => c.getContext.mock.callCount());
    assert.deepEqual(paints(), [0, 0, 0]);
    t.mock.method(dash, '_fetchAllDetails', async () => {});
    document.hidden = false;
    dash._onVisibilityChange();
    assert.deepEqual(paints(), [1, 1, 1]);
    assert.equal(card._elements.strip.hidden, false);
    assert.match(hoursCanvas.title, /1 observed call · 1 verified commit/);
});

test('hidden dashboard pauses tape paints and arrows leave open sound controls alone', t => {
    const dash = dashboard(t, []);
    dash._startTapeClock();
    assert.equal(dash._tapeTimer, null);
    document.hidden = false;
    dash._onVisibilityChange();
    assert.ok(dash._tapeTimer);
    document.hidden = true;
    dash._onVisibilityChange();
    assert.equal(dash._tapeTimer, null);
    const panel = new Element();
    document.getElementById = id => id === 'soundPanel' ? panel : null;
    dash._cardIdsInVisualOrder = () => ['a'];
    const focus = t.mock.method(dash, '_focusCard', () => false);
    dash._handleDashboardKeyboardCommand({ code: 'ArrowRight' });
    assert.equal(focus.mock.callCount(), 0);
    panel.hidden = true;
    dash._handleDashboardKeyboardCommand({ code: 'ArrowRight' });
    assert.equal(focus.mock.callCount(), 1);
});

test('a failed refresh after cache eviction keeps the local detail visibly stale', async t => {
    const agent = { id: 'lead', status: 'working' };
    const dash = dashboard(t, [agent]);
    const card = dash._createCard(agent);
    dash.cards.set(agent.id, card);
    for (const key of ['staleBadge', 'tools', 'toolList']) card._elements[key] = new Element();
    eventBus.emit(EVENTS.AGENT_SELECTED, agent);
    document.hidden = false;
    let available = true;
    t.mock.method(sessionDetailsService, 'detailCacheState', () => available
        ? { entry: { at: Date.now() - 60_000 }, hasEntry: true, isFresh: true } : { hasEntry: false });
    t.mock.method(sessionDetailsService, 'fetchSessionDetailsBatch', async () => {
        if (!available) throw new Error('offline');
        return new Map([[agent.id, { toolHistory: [] }]]);
    });
    await dash._fetchAllDetails();
    assert.equal(card._elements.staleBadge.textContent, '');
    available = false;
    await dash._fetchAllDetails();
    assert.match(card._elements.staleBadge.textContent, /Cached/);
});

test('Dashboard Escape respects handled keys and connection details, ignoring manual tooltips', t => {
    const dash = dashboard(t, []);
    const button = new Element('button');
    dash.gridEl.appendChild(button);
    button.focus();
    const preventDefault = t.mock.fn();
    const key = { key: 'Escape', preventDefault };
    dash._handleDashboardKeyboardCommand({ ...key, defaultPrevented: true });
    document.querySelector = selector => selector === '[data-popover-open="true"]' ? button : null;
    dash._handleDashboardKeyboardCommand(key);
    assert.equal(preventDefault.mock.callCount(), 0);
    document.querySelector = selector => selector.includes(':popover-open') && !selector.includes('manual') ? button : null;
    dash._handleDashboardKeyboardCommand(key);
    assert.equal(preventDefault.mock.callCount(), 1);
});
