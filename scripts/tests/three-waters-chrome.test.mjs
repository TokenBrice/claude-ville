import assert from 'node:assert/strict';
import test from 'node:test';
import { ModeManager } from '../../claudeville/src/application/ModeManager.js';
import { initialVillageState } from '../../claudeville/src/application/VillageState.js';
import { Sidebar } from '../../claudeville/src/presentation/shared/Sidebar.js';
import { TopBar } from '../../claudeville/src/presentation/shared/TopBar.js';
import { FolioLayoutElement, installFolioGlobals, MiniElement } from './support/dashboard-folio-dom.mjs';

function installChrome(t) {
    const body = new MiniElement('body');
    installFolioGlobals(t, {
        Node: MiniElement,
        document: Object.assign(new EventTarget(), {
            body, activeElement: body,
            createElement: tag => new MiniElement(tag),
            createTextNode: textContent => Object.assign(new MiniElement(), { nodeType: 3, textContent }),
        }),
        location: { pathname: '/' },
    });
    return body;
}

test('World and Dashboard announce the same mode that is visibly selected', () => {
    const modes = Object.assign(Object.create(ModeManager.prototype), {
        btnCharacter: new MiniElement('button'), btnDashboard: new MiniElement('button'),
        characterEl: new MiniElement(), dashboardEl: new MiniElement(),
    });
    for (const mode of ['character', 'dashboard', 'character']) {
        modes._applyMode(mode);
        for (const [key, button, panel] of [
            ['character', modes.btnCharacter, modes.characterEl],
            ['dashboard', modes.btnDashboard, modes.dashboardEl],
        ]) {
            assert.equal(button.getAttribute('aria-pressed'), String(mode === key));
            assert.equal(button.classList.contains('topbar__mode-btn--active'), mode === key);
            assert.equal(panel.style.display !== 'none', mode === key);
        }
    }
});

test('keyboard focus survives a connection poll and the return link owns Enter', t => {
    const body = installChrome(t);
    const chip = new FolioLayoutElement();
    body.append(chip);
    chip.insertAdjacentElement = (_, node) => chip.after(node);
    const bar = Object.assign(Object.create(TopBar.prototype), {
        els: { connection: chip },
        _villageState: { ...initialVillageState(), source: 'simulator' },
    });
    bar._initConnectionInstrument();
    const key = (target, key) => ({
        type: 'keydown', target, key, defaultPrevented: false,
        stopPropagation() {}, preventDefault() { this.defaultPrevented = true; },
    });
    chip.dispatchEvent({ type: 'mouseenter' });
    assert.equal(document.activeElement, body);
    chip.dispatchEvent(key(chip, 'Enter'));
    const panel = bar._connectionPanelEl;
    assert.equal(document.activeElement, panel);
    const back = panel.querySelector('a');
    back.focus();
    bar._renderConnectionDetails();
    assert.equal(panel.querySelector('a'), back);
    panel.dispatchEvent({ type: 'mouseleave', relatedTarget: body });
    const activate = key(back, 'Enter');
    panel.dispatchEvent(activate);
    assert.equal(activate.defaultPrevented, false);
    assert.equal(chip.getAttribute('aria-expanded'), 'true');
    panel.dispatchEvent(key(back, 'Escape'));
    assert.equal(chip.getAttribute('aria-expanded'), 'false');
    assert.equal(document.activeElement, chip);
});

test('the Spend Map trigger names the rate, observation start and partial coverage', () => {
    const els = Object.fromEntries(['tokens', 'tokensLabel', 'rateWrap', 'rate'].map(key => [key, new MiniElement()]));
    const since = new Date(2026, 2, 5, 18, 45).getTime();
    const bar = Object.assign(Object.create(TopBar.prototype), {
        els,
        world: { agents: new Map([['a', { tokens: { availability: 'unavailable' } }]]) },
        spendLedger: {
            current: () => ({ tokens: 234_000_000 }),
            coverage: () => ({ since, dayStart: since - 120_000 }),
            burnRate: () => ({ tokensPerHour: 98_700, costPerHour: 2 }),
        },
    });
    bar._renderSpend(false);
    assert.equal(els.tokens.textContent, '234.0M');
    assert.equal(els.rate.textContent, '98.7K/h\npartial');
    assert.match(els.rateWrap.getAttribute('aria-label'), /234.0M TOKENS SINCE 18:45 98.7K\/h, partial.*Open Spend Map/);
    assert.match(els.rateWrap.dataset.tip, /while ClaudeVille was open in this browser, since 18:45/);
    bar.spendLedger.coverage = () => ({ since, dayStart: since - 120_000, fromServer: true });
    bar._renderSpend(false);
    assert.match(els.rateWrap.dataset.tip, /counted by the ClaudeVille server whether or not a page was open, since 18:45/);
    bar._renderSpend(true);
    assert.equal(els.rate.textContent, '');
    assert.doesNotMatch(els.rateWrap.getAttribute('aria-label'), /234|98.7/);
});

test('shelf identifies each incident, keeps two visible while focused and recovers focus on resolution', t => {
    const body = installChrome(t);
    const shelf = new MiniElement();
    const toggle = new MiniElement('button');
    body.append(toggle, shelf);
    const sidebar = Object.assign(Object.create(Sidebar.prototype), {
        shelfEl: shelf, toggleEl: toggle, _shelfRows: new Map(), _shelfExpanded: false,
    });
    t.after(() => { for (const row of sidebar._shelfRows.values()) row.unsubscribe(); });
    const agents = ['waiting_on_user', 'errored', 'rate_limited'].map((status, i) => ({ id: String(i), status }));
    sidebar._renderAttentionShelf(agents.slice(0, 2));
    const error = sidebar._shelfRows.get('1').button;
    error.focus();
    sidebar._renderAttentionShelf(agents);
    const rows = sidebar._shelfList.children;
    assert.deepEqual(rows.map(r => r.querySelector('.attention-shelf__signal').textContent), ['Needs you', 'Error', 'Limit']);
    assert.deepEqual(rows.map(r => r.hidden), [false, false, true]);
    assert.equal(document.activeElement, error);
    sidebar._renderAttentionShelf([agents[2]]);
    assert.equal(document.activeElement, sidebar._shelfRows.get('2').button);
    assert.equal(document.activeElement.hidden, false);
    sidebar._renderAttentionShelf([]);
    assert.equal(document.activeElement, toggle);
});

test('the shelf says why an agent waits, and finished leads get their own list, oldest first', t => {
    const body = installChrome(t);
    const [shelf, moves, toggle] = [new MiniElement(), new MiniElement(), new MiniElement('button')];
    body.append(toggle, shelf, moves);
    const sidebar = Object.assign(Object.create(Sidebar.prototype), {
        shelfEl: shelf, toggleEl: toggle, _shelfRows: new Map(), _shelfExpanded: false,
        _yourMoveShelf: {
            el: moves, rows: new Map(), expanded: false, visible: 4, fewerLabel: 'Show first four',
            lineOf: agent => agent.projectPath, tipOf: () => 'Your move',
        },
    });
    t.after(() => {
        for (const rows of [sidebar._shelfRows, sidebar._yourMoveShelf.rows]) for (const row of rows.values()) row.unsubscribe();
    });
    const lead = (id, awaitingSince) => ({ id, name: id, status: 'completed', turnState: 'awaiting_input', projectPath: `/work/${id}`, awaitingSince });
    const ask = { id: 'ask', name: 'Juniper', status: 'waiting_on_user', waitReason: 'question', awaitingSince: 30 };
    sidebar._renderAttentionShelf([lead('new', 20), ask, lead('old', 10), { ...lead('kid', 5), isSubagent: true }]);
    const signals = el => el.querySelectorAll('.attention-shelf__signal').map(node => node.textContent);
    assert.deepEqual(signals(shelf), ['Asked you a question']);
    assert.deepEqual(signals(moves), ['/work/old', '/work/new']);
    assert.equal(moves.hidden, false);
    sidebar._renderAttentionShelf([ask]);
    assert.equal(moves.hidden, true);
});

test('a tool-only change refreshes the accessible row without replacing the button', t => {
    installChrome(t);
    const agent = { id: 'a', name: 'Rowan', status: 'working', currentTool: 'Read' };
    const sidebar = Object.assign(Object.create(Sidebar.prototype), {
        _agentRows: new Map(), world: { agents: new Map([['a', agent]]) },
        selection: { isSelected: () => false }, _syncBust() {},
    });
    const render = () => sidebar._getAgentRow(agent, { accent: '#abcdef' });
    const row = render();
    t.after(() => { row._elapsedUnsubscribe(); row._silentUnsubscribe(); });
    const select = row._sidebarRefs.select;
    assert.match(select.getAttribute('aria-label'), /Rowan, working, Read/);
    agent.currentTool = 'Edit';
    assert.equal(render()._sidebarRefs.select, select);
    assert.match(select.getAttribute('aria-label'), /Rowan, working, Edit/);
    assert.equal(row._sidebarRefs.state.textContent, 'Edit');
});
