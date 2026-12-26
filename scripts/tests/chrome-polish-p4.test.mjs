// Phase 4 chrome polish: top bar, sidebar, right panel and shared primitives.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { installFolioGlobals, MiniElement } from './support/dashboard-folio-dom.mjs';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { Sidebar } from '../../claudeville/src/presentation/shared/Sidebar.js';
import { ActivityPanel } from '../../claudeville/src/presentation/shared/ActivityPanel.js';
import { BuildingPanelRenderer } from '../../claudeville/src/presentation/shared/BuildingPanelRenderer.js';
import { decorateCloseButton } from '../../claudeville/src/presentation/shared/UiAssets.js';

const read = (rel) => readFile(new URL(`../../${rel}`, import.meta.url), 'utf8');

function installDom(t) {
    const document = {
        activeElement: null,
        createElement: tag => new MiniElement(tag),
        createElementNS: (_ns, tag) => new MiniElement(tag),
        createTextNode: text => ({ nodeType: 3, textContent: String(text), remove() {} }),
    };
    installFolioGlobals(t, { document, Node: MiniElement });
    return document;
}

/** Body of the first rule whose selector list contains `selector` exactly. */
function rule(css, selector) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = css.match(new RegExp(`(?:^|[\\s,}])${escaped}\\s*(?:,[^{}]*)?\\{([^}]*)\\}`));
    assert.ok(match, `${selector} rule missing`);
    return match[1];
}

test('attention shelf heading: one nowrap phrase span per bucket, readable text', (t) => {
    installDom(t);
    const shelfEl = new MiniElement('section');
    const agents = new Map([
        ['a', { id: 'a', name: 'A', status: 'waiting_on_user', awaitingSince: 1 }],
        ['b', { id: 'b', name: 'B', status: 'waiting_on_user', awaitingSince: 2 }],
        ['c', { id: 'c', name: 'C', status: 'errored', awaitingSince: 3 }],
    ]);
    const sidebar = Object.assign(Object.create(Sidebar.prototype), {
        world: { agents }, shelfEl, _shelfRows: new Map(), _shelfExpanded: false,
    });
    sidebar._renderAttentionShelf([...agents.values()]);
    t.after(() => { for (const row of sidebar._shelfRows.values()) row.unsubscribe?.(); });
    const heading = shelfEl.querySelector('.attention-shelf__heading');
    const phrases = heading.querySelectorAll('.attention-shelf__phrase');
    assert.deepEqual(phrases.map(p => [p.dataset.bucket, p.textContent]), [['needsYou', '2 NEEDS YOU'], ['errors', '1 ERROR']]);
    assert.equal(heading.textContent, '2 NEEDS YOU · 1 ERROR');
});

test('sidebar.css: shelf phrases never break, expand sits flush, roster reserves its gutter', async () => {
    const css = await read('claudeville/css/sidebar.css');
    assert.match(rule(css, '.attention-shelf__phrase'), /white-space:\s*nowrap/);
    assert.match(rule(css, '.attention-shelf__expand'), /padding:\s*0 4px 0 0;/);
    assert.match(rule(css, ':root:not([data-cv-profile]) .sidebar__body'), /scrollbar-gutter:\s*stable/);
    assert.match(css, /\.attention-shelf\[data-lead="needsYou"\] \.attention-shelf__phrase\[data-bucket="errors"\][^{]*\{\s*color: color-mix\(in srgb, var\(--cv-status-errored\) 84%, var\(--ink-1\)\)/);
});

test('collapsed rail incident pip shows incrementally in O(1), transfers focus, and clears on destroy', async (t) => {
    const button = Object.assign(new MiniElement('button'), { hidden: true });
    const count = new MiniElement('span');
    count.className = 'sidebar__incident-count';
    button.appendChild(count);
    const toggle = new MiniElement('button');
    let focused = null;
    toggle.focus = () => { focused = toggle; };
    const sidebarEl = new MiniElement('aside');
    const listEl = new MiniElement('div');
    const countEl = new MiniElement('span');
    const shelfEl = new MiniElement('section');
    const nodes = { sidebar: sidebarEl, agentList: listEl, agentCount: countEl, attentionShelf: shelfEl, sidebarToggle: toggle, sidebarIncident: button };
    const doc = Object.assign(new MiniElement(), {
        activeElement: null,
        createElement: tag => new MiniElement(tag),
        createElementNS: (_ns, tag) => new MiniElement(tag),
        createTextNode: text => ({ nodeType: 3, textContent: String(text), remove() {} }),
        getElementById: id => nodes[id] || null,
    });
    let sidebar;
    installFolioGlobals(t, { document: doc, Node: MiniElement, window: { localStorage: { getItem: () => 'true', setItem() {} } } }, () => sidebar?.destroy());
    const agents = new Map();
    const world = { agents };
    sidebar = new Sidebar(world);

    const a = { id: 'a', name: 'A', status: 'errored' };
    const b = { id: 'b', name: 'B', status: 'rate_limited' };
    const c = { id: 'c', name: 'C', status: 'working' };
    agents.set('a', a); sidebar._handleAgentUpdate(a);
    agents.set('b', b); sidebar._handleAgentUpdate(b);
    agents.set('c', c); sidebar._handleAgentUpdate(c);
    assert.equal(button.hidden, false);
    assert.equal(count.textContent, '2');
    assert.equal(button.dataset.lead, 'errors');
    assert.match(button.getAttribute('aria-label'), /^1 Error · 1 Limit\. Expand agent sidebar$/);
    assert.match(button.dataset.tip, /expand sidebar$/);

    // Clearing the last incident while focused moves focus to the toggle.
    doc.activeElement = button;
    a.status = 'working'; sidebar._handleAgentUpdate(a);
    agents.delete('b'); sidebar._handleAgentRemoved(b);
    assert.equal(button.hidden, true);
    assert.equal(focused, toggle);

    // Expanding via the incident button in Dashboard mode (shelf hidden) focuses toggle.
    a.status = 'waiting_on_user'; sidebar._handleAgentUpdate(a);
    assert.equal(button.hidden, false);
    sidebar._dashboardActive = true;
    sidebar._renderExpanded = () => {};
    focused = null;
    doc.activeElement = button;
    button.click();
    assert.equal(sidebar.isCollapsed, false);
    assert.equal(button.hidden, true);
    assert.equal(focused, toggle);

    // Destroy clears and hides the incident button even when collapsed.
    sidebar.isCollapsed = true;
    sidebar._renderRailIncident();
    assert.equal(button.hidden, false);
    sidebar.destroy();
    assert.equal(button.hidden, true);
    assert.equal(count.textContent, '0');
    assert.equal(button.dataset.lead, undefined);

    const html = await read('claudeville/index.html');
    assert.match(html, /<button id="sidebarIncident" class="sidebar__incident" type="button" hidden>/);
    const css = await read('claudeville/css/sidebar.css');
    assert.match(css, /\.sidebar__incident \{\s*display: none;/);
    assert.match(css, /:root:not\(\[data-cv-profile\]\) \.sidebar--collapsed \.sidebar__incident:not\(\[hidden\]\) \{/);
});

test('the Harbor list says it is checking until the World has published a first state', async (t) => {
    const nodes = Object.fromEntries(['sidebar', 'agentList', 'agentCount', 'sidebarToggle', 'harborList', 'harborCount'].map(id => [id, new MiniElement('div')]));
    const doc = Object.assign(new MiniElement(), {
        createElement: tag => new MiniElement(tag),
        createElementNS: (_ns, tag) => new MiniElement(tag),
        createTextNode: text => ({ nodeType: 3, textContent: String(text), remove() {} }),
        getElementById: id => nodes[id] || null,
    });
    let sidebar;
    installFolioGlobals(t, { document: doc, Node: MiniElement, window: { localStorage: { getItem: () => null, setItem() {} } } }, () => sidebar?.destroy());
    sidebar = new Sidebar({ agents: new Map() });
    assert.equal(nodes.agentCount.textContent, '–');
    eventBus.emit('village:state', { phase: 'ready-empty', agentCount: 0 });
    assert.equal(nodes.agentCount.textContent, '0');
    const shown = () => [nodes.harborCount.textContent, nodes.harborList.textContent];
    assert.deepEqual(shown(), ['–', 'Checking for commits…']);
    const html = await read('claudeville/index.html');
    for (const [text, id] of [[shown()[0], 'harborCount'], [shown()[1], 'harborList']]) {
        assert.match(html, new RegExp(`id="${id}"[^>]*>(?:\\s*<div class="sidebar__harbor-empty">)?${text}<`), 'the shell opens with the same words');
    }
    eventBus.emit('harbor:updated', []);
    assert.deepEqual(shown().map(String), ['0', 'No pending commits']);
    eventBus.emit('harbor:updated', [{ project: '/w/cv', branch: 'main', pendingCommits: 2 }]);
    assert.equal(String(shown()[0]), '2');
});

test('the spend caption leaves its tip to the trigger, which knows who counts', async () => {
    assert.match(await read('claudeville/index.html'), /<span class="topbar__stat-label">TOKENS SEEN TODAY</);
});

test('LIVE tool history keeps the category icon without a duplicate marginalia glyph', (t) => {
    installDom(t);
    const container = new MiniElement('div');
    const section = new MiniElement('div');
    section.dataset.section = 'tools';
    section.appendChild(container);
    const panel = Object.assign(Object.create(ActivityPanel.prototype), {
        dom: { panelToolHistory: container },
        _renderSignatures: {},
        currentAgent: { id: 'agent-1', provider: 'claude', projectPath: '/repo' },
    });
    panel._renderToolHistory([{ tool: 'Read', detail: 'a.js', ts: 1 }, { tool: 'Bash', detail: 'ls', ts: 2, toolExitCode: 1 }]);
    const items = container.querySelectorAll('.activity-panel__tool-item');
    assert.equal(items.length, 2);
    for (const item of items) {
        assert.ok(item.querySelector('.activity-panel__tool-item-icon'), 'category icon stays');
        assert.equal(item.querySelector('.activity-panel__marginalia'), null, 'no second glyph');
    }
});

test('plan task status reads IN PROGRESS while its class keeps the raw key', (t) => {
    installDom(t);
    const panel = Object.create(ActivityPanel.prototype);
    const node = panel._executionTreeNode({ kind: 'task', status: 'IN_PROGRESS', subject: 'Ship it' });
    const status = node.querySelector('.activity-panel__execution-status');
    assert.equal(status.textContent, 'IN PROGRESS');
    assert.ok(status.classList.contains('activity-panel__execution-status--IN_PROGRESS'));
});

test('an unavailable detail shows one notice, not one per section', (t) => {
    installDom(t);
    const tools = new MiniElement('div');
    const toolsSection = new MiniElement('div');
    toolsSection.dataset.section = 'tools';
    toolsSection.appendChild(tools);
    const messages = new MiniElement('div');
    const messagesSection = new MiniElement('div');
    messagesSection.dataset.section = 'messages';
    messagesSection.appendChild(messages);
    let usage = null;
    const panel = Object.assign(Object.create(ActivityPanel.prototype), {
        dom: { panelToolHistory: tools, panelMessages: messages },
        _renderSignatures: {},
        _clearTokenUsage(label) { usage = label; },
    });
    panel._setDetailState('Activity unavailable', 'Usage unavailable');
    assert.equal(tools.textContent, 'Activity unavailable');
    assert.equal(messages.children.length, 0);
    assert.equal(messagesSection.style.display, 'none');
    assert.equal(toolsSection.style.display, '');
    assert.equal(usage, 'Usage unavailable');
    assert.equal((toolsSection.textContent + messagesSection.textContent).split('Activity unavailable').length - 1, 1);
});

test('Mine truncation reads as static "Showing X of Y", not a disclosure', (t) => {
    installDom(t);
    const renderer = Object.create(BuildingPanelRenderer.prototype);
    renderer._shell = (_section, children) => {
        const shell = new MiniElement('section');
        shell.append(...children);
        return shell;
    };
    renderer._spendRows = rows => rows.map(() => new MiniElement('div'));
    const shell = renderer._mineBreakdown({
        available: true,
        coverageText: '',
        projects: [{ name: 'a' }, { name: 'b' }],
        hiddenProjects: 3,
        providers: [{ name: 'claude' }],
        hiddenProviders: 1,
    });
    const quiet = shell.querySelectorAll('.activity-panel__building-quiet').map(n => n.textContent);
    assert.deepEqual(quiet, ['Showing 2 of 5 projects', 'Showing 1 of 2 providers']);
});

test('decorateCloseButton dresses JS-built closes with the shared pixel ×', (t) => {
    installDom(t);
    const button = new MiniElement('button');
    button.textContent = '×';
    decorateCloseButton(button);
    assert.ok(button.classList.contains('cv-close-btn'));
    const svg = button.querySelector('svg');
    assert.ok(svg);
    assert.equal(svg.getAttribute('shape-rendering'), 'crispEdges');
    assert.equal(svg.getAttribute('aria-hidden'), 'true');
    assert.equal(button.textContent, '');
});

test('CSS contracts: top bar caption, tier-2 plates, offsets, crest, focus rings', async () => {
    const [topbar, activity, modal, layout, character, sidebar, reset] = await Promise.all([
        'topbar', 'activity-panel', 'modal', 'layout', 'character', 'sidebar', 'reset',
    ].map(name => read(`claudeville/css/${name}.css`)));

    assert.match(rule(topbar, ':root:not([data-cv-profile]) :is(.topbar__kpi-cap, .topbar__stat-label)'), /font: var\(--fs-body\)\/12px var\(--font-body\);/);
    assert.match(rule(topbar, ':root:not([data-cv-profile]) .topbar__seg--attention'), /height: 40px;/);
    assert.match(topbar, /\.topbar__attn-part--error:not\(\.topbar__attn-part--age\)/, 'OLDEST excluded from mini-well');
    assert.match(topbar, /\.topbar__attn-part--limit:not\(\.topbar__attn-part--age\)/, 'OLDEST excluded from mini-well');
    assert.match(rule(topbar, ':root:not([data-cv-profile]) .topbar'), /grid-template-columns: minmax\(max-content, 1fr\) minmax\(0, auto\) minmax\(max-content, 1fr\);/);

    const tabs = rule(activity, '.topbar__well > .activity-panel__tab.topbar__mode-btn--active');
    assert.match(tabs, /color: var\(--gold-hi\);/);
    assert.match(tabs, /border-image: none;/);
    assert.match(tabs, /background: var\(--bg-3\);/);
    assert.match(tabs, /box-shadow: inset 0 -2px 0 var\(--gold\);/);
    const camera = rule(topbar, '.world-camera[aria-pressed="true"]');
    assert.match(camera, /background: var\(--bg-3\);/);
    assert.match(camera, /box-shadow: inset 0 -2px 0 var\(--gold\);/);
    const chronicle = rule(modal, '.chronicle__tab--active');
    assert.match(chronicle, /color: var\(--gold-hi\);/);
    assert.match(chronicle, /background: var\(--bg-3\);/);
    assert.match(chronicle, /box-shadow: inset 0 -2px 0 var\(--gold\);/);
    assert.match(topbar, /\.world-ambient\[data-state="resume"\]::after/, 'armed pip remains');

    const grammar = rule(character, '.world-grammar');
    assert.match(grammar, /max-height: calc\(100vh - 100px\);/);
    assert.match(grammar, /overflow-y: auto;/);
    assert.match(character, /:root:not\(\[data-cv-profile\]\) \.world-grammar__close\s*\{/);

    assert.match(rule(topbar, '.world-dock'), /right: 8px;/);
    assert.match(rule(layout, '.toast-container'), /right: 8px;/);
    assert.match(rule(layout, 'body.cv-panel-open .toast-container'), /right: calc\(321px \+ 8px\);/);

    const crest = rule(activity, '.activity-panel__crest');
    assert.match(crest, /box-sizing: content-box;/);
    assert.match(crest, /width: 64px;/);
    assert.match(crest, /height: 64px;/);
    assert.match(rule(activity, '.activity-panel[data-mode="building"] .activity-panel__agent-info'), /grid-template-columns: 74px/);
    assert.match(rule(activity, '.activity-panel__context-bar-wrap'), /width: calc\(\(100% - 16px\) \/ 2\);/);

    for (const [name, css] of [['sidebar', sidebar], ['activity-panel', activity], ['character', character]]) {
        assert.doesNotMatch(css, /outline: 1px/, `${name}.css has no 1px focus ring`);
    }

    assert.match(rule(reset, '.cv-close-btn'), /min-width: 24px;[\s\S]*min-height: 24px;/);
    assert.match(rule(modal, '.modal__content'), /local,[\s\S]*scroll;/, 'CSS-only scroll cue');
});

test('World controls: grouped <kbd> rows keep every shortcut; closes share the pixel ×', async () => {
    const html = await read('claudeville/index.html');
    const grammar = html.slice(html.indexOf('<div id="worldGrammar"'), html.indexOf('<div id="worldSemanticSummary"'));
    for (const title of ['NAVIGATE', 'CAMERA', 'INSPECT', 'TOUCH', 'CAMERA MODES']) {
        assert.ok(grammar.includes(`class="world-grammar__group-title">${title}<`), title);
    }
    for (const key of ['/', 'Ctrl/Cmd+K', '↑', '↓', 'Home', 'End', 'Enter', 'Esc', 'M', 'arrows', '+', '-', 'A', 'F', 'R', 'P', 'Shift+P', 'B', 'Shift+B', 'H', 'G', 'C']) {
        assert.ok(grammar.includes(`<kbd>${key}</kbd>`), `<kbd>${key}</kbd>`);
    }
    for (const phrase of ['search agents', 'select and follow', 'clear search / close panel', 'sound on/off', 'frame attention',
        'frame village', 'replay', 'postcard (a PNG of this view with no names, speech or labels)', 'Postcard Studio',
        'Hold <kbd>B</kbd> / READ', 'reveal work labels', 'lock READ', 'Theatre', 'Hold <kbd>G</kbd>', 'inspect with The Glass',
        'Council Focus', 'pinch', 'long-press', 'FREE', 'AUTO', 'AMBIENT', 'hands Ambient straight back']) {
        assert.ok(grammar.includes(phrase), phrase);
    }
    assert.doesNotMatch(grammar, /<b>/, 'no run-on bold prose');

    const glyph = 'd="M1 1h1v1H1zM2 2h1v1H2zM3 3h2v2H3zM5 2h1v1H5zM6 1h1v1H6zM2 5h1v1H2zM1 6h1v1H1zM5 5h1v1H5zM6 6h1v1H6z"';
    for (const pattern of [
        /<button id="modalClose" class="modal__close cv-close-btn"[^>]*>(<svg[\s\S]*?<\/svg>)<\/button>/,
        /<button class="world-grammar__close cv-close-btn"[^>]*>(<svg[\s\S]*?<\/svg>)<\/button>/,
        /<button id="firstRunHintDismiss" class="first-run-hint__dismiss cv-close-btn"[^>]*>(<svg[\s\S]*?<\/svg>)<\/button>/,
    ]) {
        const svg = html.match(pattern)?.[1];
        assert.ok(svg, String(pattern));
        assert.ok(svg.includes(glyph));
        assert.ok(svg.includes('shape-rendering="crispEdges"'));
        assert.ok(svg.includes('aria-hidden="true"'));
    }
});

test('ActivityPanel keeps live Team Messages visible on loading/failure/empty transcript without a blank Messages heading', (t) => {
    installDom(t);
    const liveTab = new MiniElement('div');
    const toolSection = new MiniElement('div');
    toolSection.dataset.section = 'tool-history';
    const panelToolHistory = new MiniElement('div');
    panelToolHistory.closest = () => toolSection;
    toolSection.appendChild(panelToolHistory);

    const msgSection = new MiniElement('div');
    msgSection.dataset.section = 'messages';
    const msgTitle = Object.assign(new MiniElement('div'), { className: 'activity-panel__section-title', textContent: 'Messages' });
    const panelMessages = new MiniElement('div');
    panelMessages.closest = () => msgSection;
    const edgesSection = Object.assign(new MiniElement('div'), { className: 'activity-panel__message-edges' });
    edgesSection.style.display = 'none';
    const edgesBody = new MiniElement('div');
    edgesSection.appendChild(edgesBody);
    msgSection.append(msgTitle, panelMessages, edgesSection);
    liveTab.append(toolSection, msgSection);
    liveTab.querySelectorAll = sel => (sel === '[data-section]' ? [toolSection, msgSection] : []);
    const liveBtn = new MiniElement('button');

    const panel = Object.assign(Object.create(ActivityPanel.prototype), {
        _mode: 'agent',
        _activeTab: 'live',
        _agentSections: [toolSection, msgSection, edgesSection],
        _tabPanels: { live: liveTab, work: new MiniElement('div'), life: new MiniElement('div') },
        _tabButtons: { live: liveBtn, work: new MiniElement('button'), life: new MiniElement('button') },
        _tabEmptyEls: {},
        _renderSignatures: { toolHistory: '', messages: '', messageEdges: '', tokenUsage: '' },
        _messageEdgesSectionEl: edgesSection,
        _messageEdgesBodyEl: edgesBody,
        _hasTranscriptMessages: false,
        _hasMessageEdges: false,
        _clearTokenUsage() {},
        _messageEdgeRow: m => Object.assign(new MiniElement('div'), { textContent: m.text }),
        dom: { panelToolHistory, panelMessages },
    });

    // Loading with no team messages: section stays hidden even after _showAgentSections().
    panel._setDetailState('Loading activity…', 'Loading usage…');
    panel._showAgentSections();
    assert.equal(msgSection.style.display, 'none');
    assert.equal(edgesSection.style.display, 'none');

    // Live Team Messages arrive while detail fetch fails: section + edges show, blank Messages title stays hidden, LIVE tab has content.
    panel._updateMessageEdges({ id: 'a', sendMessages: [{ ts: 1, text: 'ping' }] });
    panel._setDetailState('Activity unavailable', 'Usage unavailable');
    assert.equal(msgSection.style.display, '');
    assert.equal(edgesSection.style.display, '');
    assert.equal(msgTitle.style.display, 'none');
    assert.equal(panelMessages.style.display, 'none');
    assert.equal(liveBtn.classList.contains('activity-panel__tab--empty'), false);

    // Empty transcript keeps Team Messages visible, hides blank Messages title, and LIVE tab stays populated even with hidden .activity-panel__empty.
    panel._renderMessages([]);
    panel._syncTabEmptyStates();
    assert.equal(msgSection.style.display, '');
    assert.equal(msgTitle.style.display, 'none');
    assert.equal(liveBtn.classList.contains('activity-panel__tab--empty'), false);

    // Recovery: transcript messages arrive -> both show.
    panel._renderMessages([{ role: 'assistant', text: 'hello' }]);
    assert.equal(msgTitle.style.display, '');
    assert.equal(panelMessages.style.display, '');

    // Switch via show() (without manually resetting _hasMessageEdges) with stubbed side effects: entire section hides.
    panel.panelEl = Object.assign(new MiniElement('aside'), { scrollTop: 0 });
    Object.assign(panel, {
        _destroyed: false,
        _detailFetchSeq: 0,
        _chronicleFetchSeq: 0,
        _narrationAgentId: null,
        _currentBiographyIdentityKey: '',
        _flushExitCleanup() {}, _preparePanelFocus() {}, _resetNarration() {},
        _biographyIdentityKey: () => 'b',
        _emptyRenderSignatures: () => ({ toolHistory: '', messages: '', messageEdges: '', tokenUsage: '' }),
        _setChronicleState() {}, _ingestNarration() {}, _renderNarration() {}, _revealPanel() {},
        _startPanelKeyboardHandling() {}, _mountHeroPortrait() {}, _updateInfo() {}, _updateCurrentTool() {},
        _updatePromptPlan() {}, _updateExecutionTree() {}, _updateCausalWaterfall() {}, _updateWorkingSet() {},
        _updateJourney() {}, _updateHarborLog() {}, _fetchAndRenderChronicle() {}, _renderDirectorFeed() {},
        _renderRelationships() {}, _updatePinToggle() {}, _updateOpenExternalBtn() {},
        _refreshPinCompare() {}, _startPolling() {},
    });
    document.body = new MiniElement('body');
    panel.show({ id: 'b', name: 'B', sendMessages: [] });
    assert.equal(panel._hasMessageEdges, false);
    assert.equal(msgSection.style.display, 'none');
    assert.equal(edgesSection.style.display, 'none');
});

test('Harbor ages tick without events, keep button focus through reorder and follow the latest branch', t => {
    const doc = installDom(t);
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100_000 });
    const sidebar = Object.assign(Object.create(Sidebar.prototype), {
        harborListEl: new MiniElement(), harborCountEl: new MiniElement(), _harborRows: new Map(),
        _isRenderHidden: () => false,
    });
    t.after(() => sidebar._clearHarborRows());
    const first = { project: '/w/first', branch: 'main', pendingCommits: 1, oldestCommitTime: 41_000 };
    const other = { project: '/w/other', branch: 'dev', pendingCommits: 1, oldestCommitTime: 42_000 };
    sidebar.harborRepos = [first, other];
    sidebar.renderHarbor();
    const button = sidebar.harborListEl.querySelector('button');
    button.focus();
    assert.match(button.textContent, /oldest just now/);
    t.mock.timers.tick(1_000);
    assert.match(button.textContent, /oldest 1m ago/);
    sidebar.harborRepos = [first, { ...other, failedPushes: 1, latestFailureAt: 90_000 }];
    sidebar.renderHarbor();
    assert.equal(sidebar.harborListEl.children[1].firstChild, button);
    assert.equal(doc.activeElement, button);
    t.mock.timers.tick(1_000);
    assert.match(sidebar.harborListEl.textContent, /push failed 12s/);
    sidebar.harborRepos = [{ ...first, branch: 'new', pendingCommits: 3 }];
    sidebar.renderHarbor();
    const focus = t.mock.fn();
    t.after(eventBus.on('harbor:focus-fleet', focus));
    button.click();
    assert.deepEqual(focus.mock.calls[0].arguments[0], { project: first.project, branch: 'new' });
    assert.equal(sidebar._harborRows.size, 1);
});

test('desktop bitmap labels, framed artwork, clock and reduced motion respect the pixel grid', async () => {
    const [html, top, sidebar, modal, dashboard, layout, character] = await Promise.all([
        read('claudeville/index.html'), ...['topbar', 'sidebar', 'modal', 'dashboard', 'layout', 'character']
            .map(name => read('claudeville/css/' + name + '.css')),
    ]);
    for (const css of [sidebar, modal, dashboard, layout, character]) {
        assert.doesNotMatch(css, /letter-spacing:\s*\d*\.\d/);
    }
    assert.match(sidebar, /sidebar-content-in var\(--cv-step-in\)/);
    assert.match(sidebar, /\.sidebar__agent--nested:not\(\.sidebar__agent--selected\)/);
    assert.doesNotMatch(rule(modal, '.chronicle__illuminator'), /background:/);
    assert.match(rule(top, ':root:not([data-cv-profile]) .topbar__clock'), /grid-area: 1 \/ 2/);
    assert.match(html, /world-empty__crest cv-frame cv-frame--walnut[^>]*>\s*<img src="assets\/ui\/empty-village.png"[^>]*width="160" height="96"/);
    assert.ok(html.indexOf('claudeville.motion.reduce') < html.indexOf('<body'));
    assert.match(html, /classList.contains\('cv-reduced-motion-override'\)/);
    assert.match(top, /\.cv-reduced-motion-override \.cv-reconnect-sweep .topbar::after \{[^}]*animation: none/);
    const js = await read('claudeville/src/presentation/shared/TopBar.js');
    for (const size of ['width', 'height']) {
        assert.ok(js.includes("emblem.setAttribute('" + size + "', '32')"));
        assert.ok(rule(top, '.topbar__sound-emblem').includes(size + ': 32px'));
    }
});
