import assert from 'node:assert/strict';
import test from 'node:test';
import { installFolioGlobals, MiniElement } from './support/dashboard-folio-dom.mjs';
import { DashboardRenderer } from '../../claudeville/src/presentation/dashboard-mode/DashboardRenderer.js';
import { Sidebar } from '../../claudeville/src/presentation/shared/Sidebar.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { EVENTS } from '../../claudeville/src/domain/events/eventNames.js';

class Element extends MiniElement {
    prepend(child) { this.insertBefore(child, this.firstChild); }
    scrollIntoView() { this.scrolled = true; }
    querySelectorAll(selector) {
        return super.querySelectorAll(selector === '.dash-card[data-agent-id]' ? '.dash-card' : selector);
    }
    appendChild(child) {
        // appendChild detaches an existing card and blurs its focused button.
        if (child?.parentNode && child.contains?.(document.activeElement)) document.activeElement = document.body;
        return super.appendChild(child);
    }
}

function dashboard(t, { mobile = false } = {}) {
    const nodes = new Map(['dashboardGrid', 'dashboardAttentionQueue', 'dashboardEmpty', 'agentList']
        .map(key => [key, new Element()]));
    let dash, sidebar;
    installFolioGlobals(t, {
        Node: Element,
        window: new EventTarget(),
        document: Object.assign(new EventTarget(), {
            body: new Element('body'), hidden: true,
            documentElement: { dataset: { cvProfile: mobile ? 'mobile' : '' } },
            getElementById: id => nodes.get(id),
            createElement: tag => new Element(tag),
            createElementNS: (_, tag) => new Element(tag),
            createTextNode: textContent => ({ nodeType: 3, textContent }),
            querySelectorAll: () => [],
        }),
    }, () => { dash?.destroy(); sidebar?.destroy(); });

    const agents = [
        { id: 'old', status: 'rate_limited', provider: 'codex', awaitingSince: 10 },
        { id: 'one', status: 'errored', provider: 'claude', awaitingSince: 20 },
        { id: 'two', status: 'errored', provider: 'claude', awaitingSince: 30 },
    ];
    const world = { agents: new Map(agents.map(a => [a.id, a])) };
    if (mobile) sidebar = new Sidebar(world);
    dash = new DashboardRenderer(world);
    dash.active = true;
    dash._motionQuery = { matches: true };
    dash._renderQuotaRail = () => {};
    dash._mountHero = () => {};
    // Provide the references normally parsed from the card HTML.
    const fields = names => Object.fromEntries(names.split(' ').map(name => [name, new Element()]));
    dash._createCard = agent => {
        const card = new Element();
        card.dataset.agentId = agent.id;
        const select = new Element('button');
        select.className = 'dash-card__select';
        card.appendChild(select);
        card._elements = {
            ...fields('branch model workflowBadge signalSource detailStatus currentTool toolIcon toolDetail now nowIcon message detail'),
            select,
            call: fields('meta quote gauge gaugeLabel usage first exception prov'),
        };
        return card;
    };
    return { dash, sidebar };
}

function pressA(dash, selectedByTopBar) {
    if (selectedByTopBar) eventBus.emit(EVENTS.AGENT_SELECTED, dash.world.agents.get(selectedByTopBar));
    const event = { key: 'a', code: 'KeyA', defaultPrevented: !!selectedByTopBar,
        preventDefault() { this.defaultPrevented = true; } };
    dash._handleDashboardKeyboardCommand(event);
    assert.equal(event.defaultPrevented, true);
}

test('fleet A reveals just the selected exception and never reassigns ANSWER FIRST to a filtered subset', async t => {
    const { dash } = dashboard(t);
    dash._statusFilters.add('errors');
    dash._providerFilters.add('claude');
    dash._onSharedFilterChanged({ query: 'project', matches: [{ agentId: 'one' }, { agentId: 'two' }] });
    await Promise.resolve();
    assert.equal(dash.cards.size, 2);
    for (const card of dash.cards.values()) assert.ok(card._elements.call.first.hidden);

    pressA(dash, 'old');
    const { call, select, detail } = dash.cards.get('old')._elements;
    assert.equal(document.activeElement, select);
    assert.equal(select.tabIndex, 0);
    assert.ok(select.scrolled);
    assert.equal(select.getAttribute('aria-pressed'), 'true');
    assert.equal(detail.getAttribute('aria-hidden'), 'false');
    assert.match(select.getAttribute('aria-label'), /outside filters/i);
    assert.equal(call.exception.hidden, false);
    assert.equal(call.first.hidden, false);

    pressA(dash, 'one');
    await Promise.resolve();
    assert.equal(dash.cards.has('old'), false);
    assert.equal(document.activeElement, dash.cards.get('one')._elements.select);
    assert.equal(dash._searchQuery, 'project');
    assert.deepEqual([...dash._providerFilters], ['claude']);
    assert.deepEqual([...dash._statusFilters], ['errors']);
});

test('standalone A reaches an empty filtered lane and drops the exception on deselection', async t => {
    const { dash } = dashboard(t);
    dash._statusFilters.add('working');
    dash.render();
    assert.equal(dash._filteredEmptyEl.hidden, false);
    pressA(dash);
    assert.equal(dash._selectedAgentId, 'old');
    assert.equal(dash._filteredEmptyEl.hidden, true);
    pressA(dash);
    assert.equal(dash._selectedAgentId, 'one');
    assert.equal(dash.cards.size, 1);
    eventBus.emit(EVENTS.AGENT_DESELECTED);
    await Promise.resolve();
    assert.equal(dash.cards.size, 0);
    assert.equal(dash._filteredEmptyEl.hidden, false);
});

test('a revealed card loses its label when it matches and disappears when the wait resolves outside filters', t => {
    const { dash } = dashboard(t);
    dash._statusFilters.add('errors');
    dash.render();
    pressA(dash, 'old');
    const card = dash.cards.get('old');
    dash._statusFilters.add('quota');
    dash.render();
    assert.equal(card._elements.call.exception.hidden, true);
    assert.doesNotMatch(card._elements.select.getAttribute('aria-label'), /outside filters/i);
    dash._statusFilters.delete('quota');
    dash.render();
    assert.equal(dash.cards.has('old'), false);
    pressA(dash, 'old');
    dash.world.agents.get('old').status = 'working';
    dash.render();
    assert.equal(dash.cards.has('old'), false);
});

test('reordering a lane restores the same keyboard control without moving selection', t => {
    const { dash } = dashboard(t);
    dash.render();
    pressA(dash, 'one');
    dash._focusCard('two');
    const button = document.activeElement;
    dash.world.agents.get('two').awaitingSince = 5;
    dash.render();
    assert.equal(dash._bellEl.firstChild.dataset.agentId, 'two');
    assert.equal(document.activeElement, button);
    assert.equal(button.tabIndex, 0);
    assert.equal(dash._selectedAgentId, 'one');
});

test('mobile Dashboard clears the inherited sidebar query while retaining provider filters', async t => {
    const { dash, sidebar } = dashboard(t, { mobile: true });
    dash._providerFilters.add('codex');
    sidebar.filterEl.value = 'missing';
    sidebar._handleFilterInput({ target: sidebar.filterEl });
    await Promise.resolve();
    assert.equal(dash.cards.size, 0);
    dash.attentionEl.querySelector('[data-filter-key="clear-search"]').click();
    await Promise.resolve();
    assert.equal(sidebar.filterEl.value, '');
    assert.equal(dash._searchQuery, '');
    assert.deepEqual([...dash.cards.keys()], ['old']);
});
