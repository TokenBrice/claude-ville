import assert from 'node:assert/strict';
import test from 'node:test';

import { AttentionService } from '../../claudeville/src/application/AttentionService.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { EVENTS } from '../../claudeville/src/domain/events/eventNames.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { Sidebar } from '../../claudeville/src/presentation/shared/Sidebar.js';
import { TopBar } from '../../claudeville/src/presentation/shared/TopBar.js';
import { waitState } from '../../claudeville/src/presentation/shared/audio/AudibleWorld.js';
import { DashboardRenderer } from '../../claudeville/src/presentation/dashboard-mode/DashboardRenderer.js';
import { ObservedCallTapeStore, ProjectHoursLedger } from '../../claudeville/src/presentation/dashboard-mode/ObservedCallTape.js';
import { MiniElement, installFolioGlobals } from './support/dashboard-folio-dom.mjs';

function village(size) {
    const world = new World();
    for (let i = 0; i < size; i++) {
        const id = 'agent-' + i;
        world.agents.set(id, { id, name: id, projectPath: '/repo', status: 'working' });
    }
    return world;
}

test('a cached sidebar row updates its status and MCP label without a status change', t => {
    installFolioGlobals(t, {
        Node: MiniElement,
        document: {
            createElement: tag => new MiniElement(tag),
            createTextNode: nodeValue => Object.assign(new MiniElement(), { nodeType: 3, nodeValue }),
        },
    });
    const sidebar = Object.assign(Object.create(Sidebar.prototype), {
        _agentRows: new Map(), _startRowClock() {}, _syncBust() {}, selection: { isSelected: () => false },
    });
    const agent = { id: 'lead', name: 'Ada', status: 'completed', turnState: 'awaiting_input' };
    const render = () => sidebar._getAgentRow(agent, {})._sidebarRefs;
    const refs = render();
    assert.equal(refs.state.textContent, 'your move');
    agent.settledAt = Date.now();
    assert.equal(render(), refs);
    assert.equal(refs.state.textContent, 'idle');
    assert.doesNotMatch(refs.select.getAttribute('aria-label'), /your move/);
    agent.subagentKind = 'mcp';
    assert.match(render().modelText.nodeValue, /MCP job/);
    agent.subagentKind = null;
    assert.doesNotMatch(render().select.getAttribute('aria-label'), /MCP job/);
});

for (const size of [103, 150]) {
    test(`collapsed sidebar counts ${size} agents without enumerating them, then expands synchronously`, t => {
        t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100_000 });
        const world = village(size);
        world.agents.get('agent-0').statusSince = 90_000;
        const sidebarIncident = Object.assign(new MiniElement('button'), { hidden: true });
        const incidentCount = Object.assign(new MiniElement('span'), { className: 'sidebar__incident-count', textContent: '0' });
        sidebarIncident.append(incidentCount);
        const elements = {
            sidebar: new MiniElement(), agentList: new MiniElement(), agentCount: new MiniElement(),
            attentionShelf: new MiniElement(), sidebarToggle: new MiniElement('button'),
            sidebarIncident,
        };
        elements.sidebar.append(elements.agentList);
        const document = Object.assign(new MiniElement(), {
            createElement: tag => new MiniElement(tag),
            createTextNode: text => Object.assign(new MiniElement(), { nodeType: 3, nodeValue: text }),
            getElementById: id => elements[id] || null,
        });
        const frames = [];
        let sidebar;
        installFolioGlobals(t, {
            document, Node: MiniElement,
            window: { localStorage: { getItem: () => 'true', setItem() {} } },
            requestAnimationFrame: callback => frames.push(callback),
        }, () => sidebar?.destroy());
        const reads = t.mock.method(world.agents, 'values');
        sidebar = new Sidebar(world);
        sidebar._syncBust = () => {};
        const search = t.mock.method(sidebar.searchIndex, 'search');
        const upsert = t.mock.method(sidebar.searchIndex, 'upsert');
        const shelf = t.mock.method(sidebar, '_renderAttentionShelf');
        for (const [, agent] of world.agents) sidebar._handleAgentUpdate(agent);
        world.removeAgent('agent-1');
        assert.equal(elements.agentCount.textContent, String(size - 1));
        world.addAgent({ id: 'new', name: 'Newest', status: 'errored', projectPath: '/repo' });
        sidebar.render();
        assert.equal(elements.agentCount.textContent, String(size));
        assert.equal(elements.sidebarIncident.hidden, false);
        assert.equal(incidentCount.textContent, '1');
        assert.equal(reads.mock.callCount(), 0);
        assert.equal(search.mock.callCount(), 0);
        assert.equal(shelf.mock.callCount(), 0);
        assert.equal(frames.length, 0);
        elements.sidebarToggle.click();
        assert.equal(shelf.mock.callCount(), 1);
        assert.equal(search.mock.callCount(), 0, 'expanding with no filter skips search');
        assert.equal(sidebar._agentRows.size, size);
        assert.equal(sidebar._shelfRows.get('new').name.textContent, 'Newest');
        assert.equal(sidebar.searchIndex.has('agent-1'), false);

        const agent = world.agents.get('new');
        agent.name = 'Renamed';
        sidebar._handleAgentUpdate(agent);
        elements.sidebarToggle.click();
        assert.equal(sidebar._agentRows.get('new')._elapsedUnsubscribe, null);
        agent.status = 'working';
        sidebar._handleAgentUpdate(agent);
        elements.sidebarToggle.click();
        assert.equal(sidebar._shelfRows.size, 0);
        assert.equal(upsert.mock.callCount(), 0, 'unfiltered changes never traverse nested tool inputs');
        assert.equal(typeof sidebar._agentRows.get('new')._elapsedUnsubscribe, 'function');
        frames[0]();
        assert.equal(shelf.mock.callCount(), 2, 'cancelled frame cannot repaint');
        sidebar._handleFilterInput({ target: { value: 'renamed' } });
        assert.ok(sidebar.searchIndex.match('new', 'renamed'));
        assert.equal(upsert.mock.callCount(), size);
        elements.sidebarToggle.click();
        agent.name = 'Latest';
        sidebar._handleAgentUpdate(agent);
        assert.equal(search.mock.callCount(), 1, 'World mode leaves a folded query alone');
        sidebar._onModeChanged('dashboard');
        assert.equal(sidebar.searchIndex.match('new', 'renamed'), null);
        assert.equal(shelf.mock.callCount(), 3, 'Dashboard search does not touch the folded shelf');
        const row = sidebar._agentRows.get('agent-0');
        elements.sidebarToggle.click();
        assert.equal(row._elapsedUnsubscribe, null);
        t.mock.timers.tick(2_000);
        sidebar.clearFilter();
        assert.equal(row._sidebarRefs.age.textContent, '12s');
        t.mock.timers.tick(1_000);
        assert.equal(row._sidebarRefs.age.textContent, '13s');
    });

    test(`audio uses the refreshed attention IDs for ${size} agents and preserves unheard waits and ties`, t => {
        const world = village(size);
        const attention = new AttentionService(world);
        t.after(() => attention.destroy());
        const audio = TopBar.prototype._audioWorld.call({ world, attention });
        attention.refresh();
        const reads = t.mock.method(world.agents, 'values');
        assert.deepEqual(waitState(audio), { waiting: 0, unheard: 0, family: null });
        assert.equal(reads.mock.callCount(), 0);
        Object.assign(world.agents.get('agent-0'), { status: 'errored', signalStale: true });
        Object.assign(world.agents.get('agent-2'), { status: 'waiting_on_user', awaitingSince: 50 });
        Object.assign(world.agents.get('agent-1'), { status: 'rate_limited', awaitingSince: 50 });
        attention.refresh();
        reads.mock.resetCalls();
        assert.deepEqual(waitState(audio), { waiting: 2, unheard: 1, family: 'quota' });
        assert.equal(reads.mock.callCount(), 0);
        assert.deepEqual(waitState(world), waitState(audio));
    });
}

test('unknown pricing is sticky for a local day, with one deferred write per burst', async t => {
    let now = new Date(2026, 4, 1, 23, 59).getTime();
    t.mock.method(Date, 'now', () => now);
    const writes = [];
    const storage = { getItem: t.mock.fn(() => null), setItem: (_key, value) => writes.push(value) };
    installFolioGlobals(t, { window: { localStorage: storage } });
    const world = village(150);
    const bar = Object.assign(Object.create(TopBar.prototype), { world });
    const reads = t.mock.method(world.agents, 'values');
    assert.equal(bar._unknownModelSeenToday(), false);
    for (const [, agent] of world.agents) {
        agent.cost = { unknownModel: true };
        assert.equal(bar._unknownModelSeenToday(agent), true);
        agent.cost = null;
        assert.equal(bar._unknownModelSeenToday(), true);
    }
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(storage.getItem.mock.callCount(), 1);
    assert.deepEqual(writes, []);
    await Promise.resolve();
    assert.deepEqual(writes, ['2026-05-01']);
    now += 60_000;
    assert.equal(bar._unknownModelSeenToday(), false);
    assert.equal(storage.getItem.mock.callCount(), 2);
});

test('World mode records transient calls and waits but only builds the tape when Dashboard opens', t => {
    let dash;
    installFolioGlobals(t, {
        window: new EventTarget(),
        document: Object.assign(new EventTarget(), { getElementById: () => null }),
    }, () => dash?.destroy());
    const world = village(103);
    dash = new DashboardRenderer(world);
    const cells = t.mock.method(dash._tapes, 'cells');
    const hours = t.mock.method(dash._hours, 'hoursFor');
    const agent = world.agents.get('agent-1');
    const project = dash._projectKeyFor(agent);
    const now = new Date(2026, 4, 1, 12, 0).getTime();
    t.mock.method(Date, 'now', () => now);
    dash._tapes.openedAt = now;
    const render = t.mock.method(dash, 'render', () => {
        assert.equal(dash._tapes.cells(agent.id).at(-1).status, 'errors');
        assert.equal(dash._hours.hoursFor(project)[12].act, 1);
    });
    dash._startDetailFetching = () => {};
    eventBus.emit(EVENTS.AGENT_UPDATED, { ...agent, currentTool: 'Edit', status: 'errored' });
    eventBus.emit(EVENTS.AGENT_UPDATED, agent);
    assert.equal(render.mock.callCount(), 0);
    assert.equal(cells.mock.callCount(), 0);
    assert.equal(hours.mock.callCount(), 0);
    dash._onModeChanged('dashboard');
    assert.equal(render.mock.callCount(), 1);
});

test('unchanged tape inputs skip work, including cloned outcomes and in-place settlements', t => {
    const start = new Date(2026, 4, 1, 22, 10).getTime();
    const hour = 3_600_000;
    const ledger = new ProjectHoursLedger({ now: () => start });
    const tape = new ObservedCallTapeStore({ now: () => start });
    const agent = { id: 'a', status: 'working', currentTool: 'Edit', gitEvents: [
        { type: 'commit', sha: 'one', success: true, ts: start },
        { type: 'push', id: 'two', ts: start, status: 'failed' },
        { type: 'commit', id: 'three', success: true, ts: start + hour },
    ] };
    assert.ok(tape.observe(agent));
    assert.ok(ledger.observeAgent('p', agent));
    const signature = ledger.signature('p');
    const seen = t.mock.method(ledger._seenOutcomes, 'has');
    const dates = t.mock.method(globalThis, 'Date');
    for (let i = 0; i < 150; i++) {
        agent.gitEvents = agent.gitEvents.map(event => ({ ...event }));
        assert.equal(ledger.observeAgent('p', agent, start + i), false);
        assert.equal(tape.observe(agent, start + i), false);
        assert.equal(ledger.signature('p'), signature);
    }
    assert.equal(dates.mock.callCount(), 0);
    assert.equal(seen.mock.callCount(), 0);
    dates.mock.restore();
    agent.gitEvents[1].status = 'success';
    assert.ok(ledger.observeAgent('p', agent));
    assert.equal(ledger.recordOutcome('p', 'push', start, 'two'), false);
    assert.deepEqual(ledger.hoursFor('p')[22], { hour: 22, covered: true, act: 1, look: 0, commits: 1, pushes: 1 });
    assert.ok(ledger.observeAgent('p', agent, start + hour));
    assert.equal(ledger.hoursFor('p', start + hour)[23].commits, 1);
    agent.gitEvents[0].ts = start + 2 * hour;
    assert.ok(ledger.observeAgent('p', agent, start + 2 * hour));
    assert.equal(ledger.hoursFor('p', start + 2 * hour)[0].commits, 1);
    assert.equal(ledger.hoursFor('p', start + 2 * hour)[22].covered, false);
    tape.observe({ id: 'a', status: 'errored' }, start + 1_000);
    tape.observe(agent, start + 2_000);
    const cell = tape.cells('a', start + 2_000).at(-1);
    assert.equal(cell.act, 2);
    assert.equal(cell.status, 'errors');
});
