import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { BUILDING_EVENTS, eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { EVENTS } from '../../claudeville/src/domain/events/eventNames.js';
import { sessionDetailsService } from '../../claudeville/src/presentation/shared/SessionDetailsService.js';
import { FolioLayoutElement as MiniElement, installFolioGlobals, raster } from './support/dashboard-folio-dom.mjs';

import {
    ActivityPanel,
    resolveClose,
    shouldFocusActivityPanel,
    shouldHandleActivityPanelEscape,
} from '../../claudeville/src/presentation/shared/ActivityPanel.js';

function createActivityPanelFixture(t, { renderer, biographyService } = {}) {
    const body = new MiniElement('body');
    const idOf = (el, id) => { el.id = id; return el; };

    const panelEl = idOf(new MiniElement('aside'), 'activityPanel');
    const header = new MiniElement('div');
    header.className = 'activity-panel__header';
    const agentInfo = new MiniElement('div');
    agentInfo.className = 'activity-panel__agent-info';
    const closeBtn = idOf(new MiniElement('button'), 'panelClose');
    const actions = new MiniElement('span');
    actions.appendChild(closeBtn);
    const statusLine = new MiniElement('div');
    statusLine.appendChild(idOf(new MiniElement('span'), 'panelAgentStatus'));
    agentInfo.append(
        idOf(new MiniElement('span'), 'panelAgentName'),
        actions,
        statusLine,
        idOf(new MiniElement('div'), 'panelProvenance'),
    );
    header.appendChild(agentInfo);

    const meta = new MiniElement('div');
    meta.className = 'activity-panel__meta';
    for (const [rowId, valId] of [
        ['panelLevelRow', 'panelLevel'],
        ['panelTeamRow', 'panelTeam'],
        ['panelMoodRow', 'panelMood'],
        ['panelLastActiveRow', 'panelLastActive'],
        ['panelModeRow', 'panelMode'],
    ]) {
        const row = idOf(new MiniElement('div'), rowId);
        row.appendChild(idOf(new MiniElement('span'), valId));
        meta.appendChild(row);
    }

    const costSec = new MiniElement('div');
    costSec.className = 'activity-panel__section';
    costSec.dataset.section = 'cost-tokens';
    const tokenUsage = idOf(new MiniElement('div'), 'panelTokenUsage');
    const barWrap = new MiniElement('div');
    barWrap.className = 'activity-panel__context-bar-wrap';
    barWrap.appendChild(idOf(new MiniElement('div'), 'panelContextBar'));
    const tokenGrid = idOf(new MiniElement('div'), 'panelTokenGrid');
    for (const id of ['panelInputTokens', 'panelOutputTokens', 'panelCacheRead', 'panelCacheCreate', 'panelCacheHit', 'panelTurnCount']) {
        tokenGrid.appendChild(idOf(new MiniElement('span'), id));
    }
    const statWrap = new MiniElement('div');
    statWrap.append(idOf(new MiniElement('span'), 'panelContextNumeral'), idOf(new MiniElement('span'), 'panelContextSize'));
    const costRow = idOf(new MiniElement('div'), 'panelCostRow');
    costRow.append(idOf(new MiniElement('span'), 'panelEstCost'), idOf(new MiniElement('span'), 'panelCostLabel'));
    tokenUsage.append(statWrap, costRow, barWrap, tokenGrid, idOf(new MiniElement('div'), 'panelNoUsage'));
    costSec.appendChild(tokenUsage);

    const curSec = new MiniElement('div');
    curSec.className = 'activity-panel__section';
    curSec.dataset.section = 'current-tool';
    const curTool = idOf(new MiniElement('div'), 'panelCurrentTool');
    for (const cls of ['activity-panel__tool-icon', 'activity-panel__tool-name', 'activity-panel__tool-input']) {
        const span = new MiniElement('span');
        span.className = cls;
        curTool.appendChild(span);
    }
    curSec.appendChild(curTool);

    const histSec = new MiniElement('div');
    histSec.className = 'activity-panel__section';
    histSec.dataset.section = 'tool-history';
    histSec.appendChild(idOf(new MiniElement('div'), 'panelToolHistory'));

    const msgSec = new MiniElement('div');
    msgSec.className = 'activity-panel__section';
    msgSec.dataset.section = 'messages';
    msgSec.appendChild(idOf(new MiniElement('div'), 'panelMessages'));

    const triggerBtn = new MiniElement('button');
    let triggerFocusCalls = 0;
    triggerBtn.focus = () => { triggerFocusCalls += 1; };

    panelEl.append(header, meta, costSec, curSec, histSec, msgSec);
    body.append(panelEl, triggerBtn);

    const findById = (root, targetId) => {
        if (!root || root.nodeType !== 1) return null;
        if (root.id === targetId) return root;
        for (const child of root.children || []) {
            const hit = findById(child, targetId);
            if (hit) return hit;
        }
        return null;
    };

    const doc = Object.assign(new EventTarget(), {
        body,
        activeElement: triggerBtn,
        hidden: true,
        getElementById: (id) => findById(body, id),
        createElement: (tag) => {
            const el = new MiniElement(tag);
            if (tag === 'canvas') {
                const { ctx } = raster(64, 64, { record: true });
                el.getContext = () => ctx;
            }
            return el;
        },
        createElementNS: (_ns, tag) => new MiniElement(tag),
        createTextNode: (textContent) => ({ nodeType: 3, textContent, remove() {} }),
        querySelectorAll: () => [],
    });

    let panel;
    installFolioGlobals(t, {
        Node: MiniElement,
        Image: class {},
        window: new EventTarget(),
        document: doc,
    }, () => panel?.destroy());

    const agent = {
        id: 'villager-1',
        name: 'Oak',
        provider: 'claude',
        status: 'working',
        turnState: 'working',
        turnStartedAt: Date.now() - 1000,
        appearance: { pants: '#3b4252', shirt: '#5e81ac', skin: '#e8c4a0', hair: '#4c3a2d' },
    };
    const world = { agents: new Map([[agent.id, agent]]) };
    panel = new ActivityPanel({ world, renderer, biographyService, toast: { show() {} } });
    return { panel, world, agent, doc, triggerBtn, getTriggerFocusCalls: () => triggerFocusCalls };
}

test('activity panel requests focus only for keyboard-origin selection', () => {
    assert.equal(shouldFocusActivityPanel('pointer'), false);
    assert.equal(shouldFocusActivityPanel('keyboard'), true);
});

test('activity panel Escape yields to a modal', () => {
    assert.equal(shouldHandleActivityPanelEscape({
        panelOpen: true,
        modalOpen: true,
        popoverOpen: false,
    }), false);
    assert.equal(shouldHandleActivityPanelEscape({
        panelOpen: true,
        modalOpen: false,
        popoverOpen: false,
    }), true);
    assert.equal(shouldHandleActivityPanelEscape({
        panelOpen: true,
        modalOpen: false,
        popoverOpen: true,
    }), false);
});

test('activity panel closes on agent deselection without re-emitting or moving focus', (t) => {
    const { panel, agent, getTriggerFocusCalls } = createActivityPanelFixture(t);
    assert.deepEqual(resolveClose({ origin: 'event' }), {
        emit: false,
        stopPolling: true,
        moveFocus: false,
    });
    assert.equal(EVENTS.AGENT_DESELECTED, 'agent:deselected');

    panel.show(agent);
    assert.equal(panel._mode, 'agent');
    assert.equal(panel.currentAgent, agent);

    let deselectedCount = 0;
    const off = eventBus.on(EVENTS.AGENT_DESELECTED, () => { deselectedCount += 1; });
    t.after(off);

    eventBus.emit(EVENTS.AGENT_DESELECTED);
    assert.equal(deselectedCount, 1, 'event-origin close does not re-emit agent:deselected');
    assert.equal(panel._mode, null);
    assert.equal(panel.currentAgent, null);
    assert.equal(panel._pollTimer, null);
    assert.equal(getTriggerFocusCalls(), 0, 'event-origin close does not move focus');

    // After destroy, the panel is detached from the event bus.
    panel.destroy();
    eventBus.emit(EVENTS.AGENT_DESELECTED);
    assert.equal(deselectedCount, 2);
});

test('agent selection reads journey and execution sections from the current renderer and roster', (t) => {
    const renderer = { agentSprites: new Map() };
    const { panel, world, agent } = createActivityPanelFixture(t, { renderer });
    world.agents.set('child', { id: 'child', name: 'Ash', parentSessionId: agent.id, status: 'working' });
    renderer.agentSprites.set(agent.id, {
        getBehaviorDebugSnapshot: () => ({
            behavior: { building: 'forge', state: 'performing', currentPhase: 'editing' },
            itinerary: { route: ['forge', 'mine'], currentIndex: 0 },
        }),
    });
    panel.show(agent);
    assert.equal(panel._journeyWhyEl.textContent, 'Visiting Forge for editing');
    assert.match(panel._journeyDetailsBodyEl.textContent, /Forge \(now\) > Mine/);
    assert.match(panel._executionTreeBodyEl.textContent, /Ash/);

    panel.showBuilding({ type: 'forge' });
    renderer.agentSprites.clear();
    world.agents.delete('child');
    panel.show(agent);
    assert.equal(panel._journeySectionEl.style.display, 'none');
    assert.equal(panel._executionTreeSectionEl.style.display, 'none');
});

test('reopening the same agent rejects late detail, pin and biography results from before a building visit', async (t) => {
    const detail = Promise.withResolvers();
    const pins = Promise.withResolvers();
    const biography = Promise.withResolvers();
    const biographyService = {
        identityKeyFor: agent => agent.id,
        getBiography: () => biography.promise,
    };
    const { panel, agent, doc } = createActivityPanelFixture(t, { biographyService });
    t.mock.method(sessionDetailsService, 'fetchSessionDetail', () => detail.promise);
    t.mock.method(sessionDetailsService, 'fetchSessionDetailsBatch', () => pins.promise);
    panel._pinned.add(agent.id);
    panel.show(agent);
    const pendingDetail = panel._fetchDetail();
    doc.hidden = false;
    const pendingPins = panel._fetchPinnedDetails();
    doc.hidden = true;
    panel.showBuilding({ type: 'mine' });
    panel.hide();
    biographyService.getBiography = async () => null;
    panel.show(agent);

    detail.resolve({ messages: [{ role: 'assistant', text: 'Old reply' }] });
    pins.resolve(new Map([[agent.id, { tokens: { input: 100 } }]]));
    biography.resolve({ nickname: 'Old name', sessionsCompleted: 1, lifetimeTokens: 1, commitsPushed: 0, errorsRecovered: 0 });
    await Promise.all([pendingDetail, pendingPins]);
    assert.doesNotMatch(panel.dom.panelMessages.textContent, /Old reply/);
    assert.equal(panel._pinnedDetails.has(agent.id), false);
    assert.equal(panel._chronicleSectionEl.style.display, 'none');
});

test('a late agent exit cannot tear down a building during its own exit', async (t) => {
    const { panel, agent } = createActivityPanelFixture(t);
    const agentExit = Promise.withResolvers();
    const buildingExit = Promise.withResolvers();
    panel.show(agent);
    panel.panelEl.getAnimations = () => [{ finished: agentExit.promise }];
    panel.hide();

    panel.showBuilding({ type: 'mine' });
    const content = panel._buildingContentEl;
    assert.ok(content);
    panel.panelEl.getAnimations = () => [{ finished: buildingExit.promise }];
    panel.hide();
    agentExit.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(panel._buildingContentEl, content);
    buildingExit.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(panel._buildingContentEl, null);
});

test('dashboard mode switches retain selection but dashboard deselection clears it', (t) => {
    const { panel, agent } = createActivityPanelFixture(t);
    assert.deepEqual(resolveClose({ origin: 'mode' }), {
        emit: false,
        stopPolling: true,
        moveFocus: false,
    });

    panel.show(agent);
    let deselectedCount = 0;
    const off = eventBus.on(EVENTS.AGENT_DESELECTED, () => { deselectedCount += 1; });
    t.after(off);

    eventBus.emit(EVENTS.MODE_CHANGED, 'dashboard');
    assert.equal(panel._mode, null);
    assert.equal(panel.currentAgent, agent, 'switching to dashboard retains currentAgent');
    assert.equal(deselectedCount, 0, 'mode-origin close does not emit agent:deselected');

    eventBus.emit(EVENTS.MODE_CHANGED, 'character');
    assert.equal(panel._mode, 'agent', 'returning to character mode reopens retained agent');
    assert.equal(panel.currentAgent, agent);

    eventBus.emit(EVENTS.MODE_CHANGED, 'dashboard');
    eventBus.emit(EVENTS.AGENT_DESELECTED);
    assert.equal(panel.currentAgent, null, 'deselecting in dashboard clears retained agent');
    eventBus.emit(EVENTS.MODE_CHANGED, 'character');
    assert.equal(panel._mode, null, 'returning to character mode stays closed after dashboard deselection');
});

test('activity panel close initiated by the panel emits once and restores focus after stopping polling', (t) => {
    const { panel, agent, getTriggerFocusCalls } = createActivityPanelFixture(t);
    assert.deepEqual(resolveClose({ origin: 'panel' }), {
        emit: true,
        stopPolling: true,
        moveFocus: true,
    });

    panel.show(agent);
    assert.equal(panel._mode, 'agent');

    let deselectedCount = 0;
    const off = eventBus.on(EVENTS.AGENT_DESELECTED, () => { deselectedCount += 1; });
    t.after(off);

    panel.hide();
    assert.equal(deselectedCount, 1, 'panel-origin close emits agent:deselected once');
    assert.equal(panel._mode, null);
    assert.equal(panel.currentAgent, null);
    assert.equal(panel._pollTimer, null);
    assert.equal(getTriggerFocusCalls(), 1, 'panel-origin close restores focus to trigger');
});

test('lazy Activity opens only the latest selection still valid when it loads', async (t) => {
    globalThis.window = Object.assign(new EventTarget(), {
        location: { origin: 'http://fixture.invalid' },
        __claudeVillePerf: {},
    });
    globalThis.document = Object.assign(new EventTarget(), { getElementById: () => null });
    t.after(() => {
        delete globalThis.window;
        delete globalThis.document;
    });
    const { App } = await import('../../claudeville/src/presentation/App.js');
    const agent = { id: 'a' };
    const building = { id: 'forge' };
    for (const scenario of [
        ['agent deselected', () => eventBus.emit('agent:deselected'), []],
        ['agent removed', () => eventBus.emit('agent:removed', { id: agent.id }), []],
        ['another agent removed', () => eventBus.emit('agent:removed', { id: 'b' }), ['a']],
        ['agent superseded by agent', () => eventBus.emit('agent:selected', { id: 'b' }), ['b']],
        ['agent superseded by building', () => eventBus.emit(BUILDING_EVENTS.SELECTED, building), ['forge']],
        ['building deselected', () => {
            eventBus.emit(BUILDING_EVENTS.SELECTED, building);
            eventBus.emit(BUILDING_EVENTS.DESELECTED);
        }, []],
        ['app torn down', app => app.destroy(), []],
    ]) {
        const [name, changeSelection, expected] = scenario;
        await t.test(name, async () => {
            const app = new App();
            const loaded = Promise.withResolvers();
            const shown = [];
            app._loadActivityPanel = () => loaded.promise;
            app._bindDeferredActivityPanel();
            try {
                eventBus.emit('agent:selected', agent);
                await changeSelection(app);
                loaded.resolve({
                    show: value => shown.push(value.id),
                    showBuilding: value => shown.push(value.id),
                });
                await loaded.promise;
                assert.deepEqual(shown, expected);
            } finally {
                await app.destroy();
            }
        });
    }
});

test('every animated sidebar status dot is stilled under reduced motion, with no viewport media queries', async () => {
    const css = await readFile(new URL('../../claudeville/css/sidebar.css', import.meta.url), 'utf8');
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
    // Split into top-level chunks: `@media (prefers-reduced-motion: reduce) { … }` bodies
    // versus everything else, by walking brace depth.
    const reducedBodies = [];
    let base = '';
    for (let i = 0; i < stripped.length;) {
        const media = /^@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/.exec(stripped.slice(i));
        if (!media) { base += stripped[i++]; continue; }
        let depth = 1;
        let j = i + media[0].length;
        const start = j;
        while (depth > 0 && j < stripped.length) {
            if (stripped[j] === '{') depth++;
            else if (stripped[j] === '}') depth--;
            j++;
        }
        reducedBodies.push(stripped.slice(start, j - 1));
        i = j;
    }
    const selectorsWithDecl = (text, declPattern) => [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
        .filter(([, , body]) => declPattern.test(body))
        .flatMap(([, selectors]) => selectors.split(',').map(s => s.trim()));

    const animatedDots = selectorsWithDecl(base, /animation\s*:\s*(?!none\b)[^;]*infinite/)
        .filter(selector => selector.includes('sidebar__agent-dot'));
    const stilled = new Set(reducedBodies.flatMap(body => selectorsWithDecl(body, /animation\s*:\s*none\b/)));
    assert.ok(animatedDots.length > 0, 'expected the attention dots to declare their blink in sidebar.css');
    for (const selector of animatedDots) {
        assert.ok(stilled.has(selector), `${selector} animates but is not stilled under prefers-reduced-motion`);
    }
    assert.doesNotMatch(css, /@media[^\{]*\b(?:width|min-width|max-width)\b/i);
});


test('collapsed sidebar count tracks population while row rendering is suspended', async () => {
    const { Sidebar } = await import('../../claudeville/src/presentation/shared/Sidebar.js');
    const countEl = { textContent: '0' };
    const sidebar = {
        world: { agents: new Map([['one', { id: 'one' }], ['two', { id: 'two' }]]) },
        searchIndex: { has: () => true, search: () => [] },
        _publishSharedFilter() {},
        _isRenderHidden: () => true,
        _setText: (node, value) => { node.textContent = String(value); },
        countEl,
    };
    Sidebar.prototype.render.call(sidebar);
    assert.equal(countEl.textContent, '2');
    sidebar.world.agents.delete('one');
    Sidebar.prototype.render.call(sidebar);
    assert.equal(countEl.textContent, '1');
});

test('the attention shelf renders exceptions while rows are suspended and hides at zero', async () => {
    const { Sidebar } = await import('../../claudeville/src/presentation/shared/Sidebar.js');
    class FakeNode {
        constructor() {
            this.children = [];
            this.classList = { add() {}, remove() {}, toggle() {} };
            this.dataset = {};
            this.style = {};
            this.hidden = false;
            this.textContent = '';
            this.parent = null;
        }
        append(...kids) {
            for (const kid of kids) {
                const at = this.children.indexOf(kid);
                if (at >= 0) this.children.splice(at, 1);
                this.children.push(kid);
                kid.parent = this;
            }
        }
        remove() {
            this.parent?.children.splice(this.parent.children.indexOf(this), 1);
            this.parent = null;
        }
        replaceChildren() { this.children = []; }
        setAttribute() {}
        contains() { return false; }
    }
    const makeNode = () => new FakeNode();
    const previousDocument = globalThis.document;
    const previousNode = globalThis.Node;
    globalThis.Node = FakeNode;
    globalThis.document = { createElement: makeNode, createTextNode: value => value, activeElement: null };
    try {
        const shelfEl = makeNode();
        const agents = new Map([
            ['one', { id: 'one', name: 'One', status: 'waiting_on_user', awaitingSince: 1 }],
            ['two', { id: 'two', name: 'Two', status: 'errored', awaitingSince: 2 }],
        ]);
        const sidebar = Object.assign(Object.create(Sidebar.prototype), {
            world: { agents },
            shelfEl,
            _shelfRows: new Map(),
            _shelfExpanded: false,
            searchIndex: { has: () => true, search: () => [] },
            _publishSharedFilter() {},
            // Rows are suspended; the shelf must still speak.
            _isRenderHidden: () => true,
            countEl: { textContent: '0' },
        });

        Sidebar.prototype.render.call(sidebar);
        assert.equal(shelfEl.hidden, false);
        const [heading, list] = shelfEl.children;
        assert.equal(heading.children.map(part => part.textContent).join(''), '1 NEEDS YOU · 1 ERROR');
        assert.deepEqual(list.children.map(row => row.children[0].textContent), ['One', 'Two']);

        agents.clear();
        Sidebar.prototype.render.call(sidebar);
        assert.equal(shelfEl.hidden, true);
        assert.equal(list.children.length, 0);
    } finally {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousNode === undefined) delete globalThis.Node;
        else globalThis.Node = previousNode;
    }
});
