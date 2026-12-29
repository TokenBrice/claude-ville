import assert from 'node:assert/strict';
import test from 'node:test';
import { initialVillageState } from '../../claudeville/src/application/VillageState.js';
import { installChromeTooltip } from '../../claudeville/src/presentation/shared/ChromeTooltip.js';
import { Modal } from '../../claudeville/src/presentation/shared/Modal.js';
import { Toast } from '../../claudeville/src/presentation/shared/Toast.js';
import { TopBar } from '../../claudeville/src/presentation/shared/TopBar.js';
import { FolioLayoutElement, installFolioGlobals, MiniElement } from './support/dashboard-folio-dom.mjs';

function rect(left, top, width, height) {
    return { left, top, width, height, right: left + width, bottom: top + height };
}

function nativePopover(id) {
    const node = new MiniElement();
    node.id = id;
    node.popoverOpen = true;
    node.matches = selector => selector === ':popover-open' && node.popoverOpen;
    node.hidePopover = () => { node.popoverOpen = false; };
    return node;
}

function installDom(t, { dock = rect(900, 52, 316, 36) } = {}) {
    const body = new MiniElement('body');
    const nodes = new Map();
    const worldDock = new FolioLayoutElement();
    worldDock.rect = dock;
    nodes.set('worldDock', worldDock);
    for (const id of ['worldGrammar', 'cvTip']) nodes.set(id, nativePopover(id));
    const doc = Object.assign(new EventTarget(), {
        body, activeElement: body,
        getElementById: id => nodes.get(id) || null,
        createElement: tag => new MiniElement(tag),
        createTextNode: textContent => Object.assign(new MiniElement(), { nodeType: 3, textContent }),
    });
    installFolioGlobals(t, {
        Node: MiniElement,
        document: doc,
        window: Object.assign(new EventTarget(), { innerWidth: 1280, innerHeight: 800 }),
        location: { pathname: '/' },
    });
    return { body, nodes };
}

function topbarRoot() {
    const root = new FolioLayoutElement();
    root.rect = rect(0, 0, 1280, 44);
    return root;
}

test('TopBar forwards simulation mode to the lazy audio controller options', t => {
    installDom(t);
    document.querySelector = () => null;
    document.createElementNS = (_, tag) => new MiniElement(tag);
    t.mock.method(TopBar.prototype, 'render', () => {});
    t.mock.method(TopBar.prototype, '_startTimer', () => {});
    for (const simulation of [true, false]) {
        const bar = new TopBar({ agents: new Map() }, { simulation });
        try {
            assert.equal(bar._audioOptions.simulation, simulation);
        } finally {
            bar.destroy();
        }
    }
});

test('Spend Map marks default rates on the repository rollup or the standalone project', t => {
    installDom(t);
    const agent = { projectPath: '/repo/worktree', repoRoot: '/repo', cost: { unknownModel: true } };
    const bar = Object.assign(Object.create(TopBar.prototype), { world: { agents: new Map([['a', agent]]) } });
    const rows = [agent.repoRoot, agent.projectPath].map(key => ({ key, tokens: 42, cost: 1 }));
    const badges = () => bar._spendSection('Projects', rows, true).children.slice(1)
        .map(row => row.textContent.includes('default rate'));
    assert.deepEqual(badges(), [true, false]);
    agent.repoRoot = null;
    assert.deepEqual(badges(), [false, true]);
});

test('topbar popovers hang from the bar and drop below a visible, overlapping World dock', t => {
    const { nodes } = installDom(t);
    const bar = Object.assign(Object.create(TopBar.prototype), { els: { root: topbarRoot() } });
    const trigger = new FolioLayoutElement();
    const panel = new MiniElement();

    trigger.rect = rect(1216, 6, 24, 32);
    bar._positionTopbarPopover(panel, trigger, { width: 308, align: 'right', gap: 8, avoidDock: true });
    assert.deepEqual([panel.style.left, panel.style.top, panel.style.maxHeight], ['932px', '96px', '696px']);

    trigger.rect = rect(300, 6, 120, 32);
    bar._positionTopbarPopover(panel, trigger, { width: 500, align: 'left', gap: 8, avoidDock: true });
    assert.deepEqual([panel.style.left, panel.style.top], ['300px', '52px'], 'disjoint from the dock');

    trigger.rect = rect(80, 6, 90, 32);
    bar._positionTopbarPopover(panel, trigger, { width: 320, align: 'left', gap: 0, avoidDock: true });
    assert.deepEqual([panel.style.left, panel.style.top], ['80px', '44px'], 'flush with the bar on desktop (disjoint from dock)');

    nodes.get('worldDock').rect = rect(0, 0, 0, 0);
    trigger.rect = rect(1216, 6, 24, 32);
    bar._positionTopbarPopover(panel, trigger, { width: 308, align: 'right', gap: 8, avoidDock: true });
    assert.equal(panel.style.top, '52px', 'a hidden (Dashboard) dock does not push');

    // Narrow mobile viewport: Connection clears an overlapping dock when enough
    // vertical room remains, and falls back to the bar edge on ultra-short viewports.
    window.innerWidth = 390;
    window.innerHeight = 400;
    const mobileBar = new FolioLayoutElement();
    mobileBar.rect = rect(0, 0, 390, 96);
    bar.els.root = mobileBar;
    nodes.get('worldDock').rect = rect(82, 96, 300, 48);
    trigger.rect = rect(12, 32, 80, 16);
    bar._positionTopbarPopover(panel, trigger, { width: 320, align: 'left', gap: 0, avoidDock: true });
    assert.deepEqual([panel.style.left, panel.style.top, panel.style.maxHeight], ['12px', '152px', '240px']);

    window.innerHeight = 160;
    bar._positionTopbarPopover(panel, trigger, { width: 320, align: 'left', gap: 0, avoidDock: true });
    assert.deepEqual([panel.style.left, panel.style.top, panel.style.maxHeight], ['12px', '96px', '56px']);
});

test('connection hover then click pins, a second click closes, and the hover leave has a grace', t => {
    const { body, nodes } = installDom(t);
    nodes.get('worldGrammar').popoverOpen = false;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const chip = new FolioLayoutElement();
    body.append(chip);
    chip.insertAdjacentElement = (_, node) => chip.after(node);
    const bar = Object.assign(Object.create(TopBar.prototype), {
        els: { connection: chip, root: topbarRoot() },
        _villageState: { ...initialVillageState(), source: 'simulator' },
    });
    bar._initConnectionInstrument();
    t.after(() => bar._clearConnectionLeaveTimer());
    const click = () => chip.dispatchEvent({ type: 'click', target: chip, stopPropagation() {} });
    const isOpen = () => bar._connectionPanelEl.style.display !== 'none';

    chip.dispatchEvent({ type: 'mouseenter' });
    const panel = bar._connectionPanelEl;
    assert.equal(isOpen(), true);
    assert.equal(panel.style.top, '44px');
    assert.equal(panel.getAttribute('data-popover-open'), 'true');

    chip.dispatchEvent({ type: 'mouseleave', relatedTarget: body });
    assert.equal(isOpen(), true, 'still open while the pointer crosses the gap');
    panel.dispatchEvent({ type: 'mouseenter' });
    t.mock.timers.tick(200);
    assert.equal(isOpen(), true, 'entering the panel cancels the grace');
    panel.dispatchEvent({ type: 'mouseleave', relatedTarget: body });
    t.mock.timers.tick(150);
    assert.equal(isOpen(), false, 'leaving both closes after the grace');
    assert.equal(panel.getAttribute('data-popover-open'), null);

    chip.dispatchEvent({ type: 'mouseenter' });
    click();
    assert.equal(isOpen(), true, 'a click on a hover-opened panel pins it');
    assert.equal(document.activeElement, panel);
    document.activeElement = body;
    chip.dispatchEvent({ type: 'mouseleave', relatedTarget: body });
    t.mock.timers.tick(500);
    assert.equal(isOpen(), true, 'a pinned panel ignores mouseleave');
    click();
    assert.equal(isOpen(), false, 'a second click closes it');
    assert.equal(chip.getAttribute('aria-expanded'), 'false');
});

test('Escape dismisses a hovered Connection panel in capture before search or World selection', async t => {
    const { body, nodes } = installDom(t);
    window.location = new URL('http://localhost/');
    const { App } = await import('../../claudeville/src/presentation/App.js');
    nodes.get('worldGrammar').popoverOpen = false;
    const chip = new FolioLayoutElement();
    body.append(chip);
    chip.insertAdjacentElement = (_, node) => chip.after(node);
    const bar = Object.assign(Object.create(TopBar.prototype), {
        els: { root: topbarRoot(), connection: chip },
        _villageState: { ...initialVillageState(), source: 'simulator' },
    });
    bar._initConnectionInstrument();
    const app = Object.assign(Object.create(App.prototype), {
        topBar: bar, sidebar: { clearFilter: t.mock.fn(() => false) },
    });
    app._bindGlobalKeyboardNavigation();
    const world = t.mock.fn();
    window.addEventListener('keydown', world);
    const escape = () => window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }));
    chip.dispatchEvent({ type: 'mouseenter' });
    assert.equal(document.activeElement, body);
    assert.equal(escape(), false);
    assert.equal(chip.getAttribute('aria-expanded'), 'false');
    assert.equal(bar._connectionPanelEl.getAttribute('data-popover-open'), null);
    assert.equal(document.activeElement, body);
    assert.equal(app.sidebar.clearFilter.mock.callCount(), 0);
    assert.equal(world.mock.callCount(), 0);
    bar._showConnectionDetails({ focus: true });
    assert.equal(escape(), false);
    assert.equal(document.activeElement, chip);
    assert.equal(escape(), true);
    assert.equal(world.mock.callCount(), 1);
});

test('Sound and Spend exclude each other; World controls and cv:modal-open close them', t => {
    const { body, nodes } = installDom(t);
    const soundMenu = new FolioLayoutElement();
    soundMenu.rect = rect(1216, 6, 24, 32);
    const rateWrap = new FolioLayoutElement();
    rateWrap.rect = rect(300, 6, 120, 32);
    const soundPanel = new MiniElement();
    soundPanel.hidden = true;
    body.append(soundMenu, rateWrap, soundPanel);
    const bar = Object.assign(Object.create(TopBar.prototype), {
        els: { root: topbarRoot(), soundMenu, rateWrap },
        _soundEls: { panel: soundPanel, radios: {} },
        _soundView: { preset: 'signals' },
        _renderSoundPanel() {},
        _renderSpendPanel() {},
    });
    bar._initPopoverCoordination();
    const doc = document;
    t.after(() => doc.removeEventListener('cv:modal-open', bar._onModalOpen));
    const spendOpen = () => bar._spendPanelEl.style.display !== 'none';

    bar._showSoundPanel();
    assert.equal(bar._soundPanelOpen(), true);
    assert.equal(nodes.get('worldGrammar').popoverOpen, false, 'opening Sound closes World controls');
    assert.equal(nodes.get('cvTip').popoverOpen, false);
    assert.equal(soundPanel.getAttribute('data-popover-open'), 'true');

    bar._showSpendPanel();
    assert.equal(spendOpen(), true);
    assert.equal(bar._spendPanelEl.className, 'topbar__spend-panel cv-frame cv-frame--bg2');
    assert.equal(bar._soundPanelOpen(), false, 'Spend closes Sound');
    assert.equal(soundPanel.getAttribute('data-popover-open'), null);

    bar._showSoundPanel();
    assert.equal(spendOpen(), false, 'Sound closes Spend');

    const grammar = nodes.get('worldGrammar');
    grammar.popoverOpen = true;
    grammar.dispatchEvent({ type: 'toggle', newState: 'open' });
    assert.equal(bar._soundPanelOpen(), false, 'opening World controls closes Sound');
    assert.equal(grammar.popoverOpen, true, 'and leaves World controls open');

    bar._showSpendPanel();
    document.dispatchEvent(new CustomEvent('cv:modal-open'));
    assert.equal(spendOpen(), false, 'a modal closes Spend');
});

test('Modal.open hides open native popovers and announces cv:modal-open', t => {
    const { body, nodes } = installDom(t);
    const overlay = new MiniElement();
    const closeBtn = new MiniElement('button');
    body.append(overlay);
    const modal = Object.assign(Object.create(Modal.prototype), {
        overlay, box: new MiniElement(), titleEl: new MiniElement(), contentEl: new MiniElement(), closeBtn,
        _destroyed: false, _isOpen: false, _requestVersion: 0, _inertRecords: [], _owner: null, _onClose: null,
        _onKeydown() {},
    });
    let announced = 0;
    document.addEventListener('cv:modal-open', () => { announced++; });
    assert.equal(modal.open('Settings', ''), true);
    assert.equal(announced, 1);
    assert.equal(nodes.get('worldGrammar').popoverOpen, false);
    assert.equal(nodes.get('cvTip').popoverOpen, false);
});

test('passive connection hover respects open popovers; explicit click replaces; resize/destroy/unopened hide are clean', t => {
    const { body, nodes } = installDom(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const chip = new FolioLayoutElement();
    chip.rect = rect(80, 22, 80, 16);
    const soundMenu = new FolioLayoutElement();
    soundMenu.rect = rect(1216, 6, 24, 32);
    const rateWrap = new FolioLayoutElement();
    rateWrap.rect = rect(300, 6, 120, 32);
    const soundPanel = new MiniElement();
    soundPanel.hidden = true;
    body.append(chip, soundMenu, rateWrap, soundPanel);
    chip.insertAdjacentElement = (_, node) => chip.after(node);
    const bar = Object.assign(Object.create(TopBar.prototype), {
        els: { connection: chip, root: topbarRoot(), soundMenu, rateWrap },
        _soundEls: { panel: soundPanel, radios: {} },
        _soundView: { preset: 'signals' },
        _villageState: { ...initialVillageState(), source: 'simulator' },
        _renderSoundPanel() {},
        _renderSpendPanel() {},
    });
    bar._initPopoverCoordination();
    bar._initConnectionInstrument();

    // Closing unopened panels must never steal focus (wasOpen guard).
    document.activeElement = body;
    bar._hideConnectionDetails({ restoreFocus: true });
    bar._hideSpendPanel({ restoreFocus: true });
    assert.equal(document.activeElement, body);

    // Passive hover over LIVE must not clobber an open Sound panel.
    nodes.get('worldGrammar').popoverOpen = false;
    bar._showSoundPanel();
    let popoverEvents = 0;
    document.addEventListener('cv:popover-open', () => { popoverEvents++; });
    chip.dispatchEvent({ type: 'mouseenter' });
    assert.equal(bar._soundPanelOpen(), true);
    assert.equal(bar._connectionPanelEl, undefined);

    // Explicit click replaces Sound, emits cv:popover-open, and pins Connection.
    chip.dispatchEvent({ type: 'click', target: chip, stopPropagation() {} });
    assert.equal(bar._soundPanelOpen(), false);
    assert.equal(bar._connectionPanelEl.style.display, 'grid');
    assert.equal(popoverEvents >= 1, true);

    // Window resize closes Connection.
    window.dispatchEvent(new Event('resize'));
    assert.equal(bar._connectionPanelEl.style.display, 'none');

    // Unsupported :popover-open selector does not throw in TopBar or Modal.
    const legacy = new MiniElement();
    legacy.matches = () => { throw new SyntaxError('unsupported'); };
    nodes.set('worldGrammar', legacy);
    assert.doesNotThrow(() => bar._closeAllPopovers());
    const overlay = new MiniElement();
    const box = new MiniElement();
    const titleEl = new MiniElement();
    const contentEl = new MiniElement();
    const closeBtn = new MiniElement('button');
    overlay.querySelector = () => box;
    nodes.set('modalOverlay', overlay);
    nodes.set('modalTitle', titleEl);
    nodes.set('modalContent', contentEl);
    nodes.set('modalClose', closeBtn);
    body.append(overlay);
    const modal = new Modal();
    assert.doesNotThrow(() => modal.open('Chronicle', ''));
    assert.equal(modal.isOpen(), true);
    assert.equal(box.contains(modal._liveEl), true, 'live region mounts inside aria-modal box on open');
    assert.equal(modal._liveEl.textContent, '');

    // Modal-scoped toast tags data-toast-scope, bypasses a full primary stack,
    // and mirrors into Modal's live region.
    const toastHost = new FolioLayoutElement();
    toastHost.id = 'toastContainer';
    toastHost.getClientRects = () => [toastHost.rect];
    nodes.set('toastContainer', toastHost);
    body.append(toastHost);
    const toast = new Toast({
        documentRef: document,
        eventTarget: { on() {}, off() {}, emit() {} },
        invite: null,
        storage: { getItem() { return null; }, setItem() {} },
    });
    for (let i = 0; i < 6; i++) toast.show(`Primary ${i}`, 'info', { dismissMs: null });
    toast.show('Export failed.', 'warning', { scope: 'modal' });
    const modalToast = toastHost.children.at(-1);
    assert.equal(modalToast.dataset.toastScope, 'modal');
    assert.equal(modal._liveEl.textContent, 'Export failed.');

    // Inert container blocks spending the sound invite.
    let offeredVisible = null;
    toast._invite = { offer: (_p, opts) => { offeredVisible = opts.visible; return null; } };
    toastHost.inert = true;
    toast._offerInvite({ el: new MiniElement(), invite: null }, { agentId: 'a' });
    assert.equal(offeredVisible, false);

    // MORE IN SETTINGS restores focus to soundMenu before Modal.open snapshots it.
    modal.close();
    bar.modal = modal;
    bar._buildSettingsContent = () => new MiniElement();
    bar._showSoundPanel();
    bar._openSettings({ section: 'sound' });
    assert.equal(modal._previousFocus, soundMenu);

    // Cleanup: destroy removes resize/modal listeners and pending leave timer.
    modal.close();
    chip.dispatchEvent({ type: 'mouseenter' });
    chip.dispatchEvent({ type: 'mouseleave', relatedTarget: body });
    assert.ok(bar._connectionLeaveTimer !== null);
    bar.destroy();
    assert.equal(bar._connectionLeaveTimer, null);
    toast.destroy();
    modal.destroy();
});

test('ChromeTooltip cancels pending tips on cv:modal-open/cv:popover-open, syncs on toggle close, and skips open worldGrammar', t => {
    const { body, nodes } = installDom(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const tip = nodes.get('cvTip');
    tip.popoverOpen = false;
    tip.showPopover = () => { tip.popoverOpen = true; };
    const grammar = nodes.get('worldGrammar');
    grammar.popoverOpen = false;
    const prevMO = globalThis.MutationObserver;
    const prevCS = globalThis.getComputedStyle;
    globalThis.MutationObserver = class { observe() {} disconnect() {} };
    globalThis.getComputedStyle = () => ({ anchorName: 'none' });
    document.querySelector = () => null;
    t.after(() => {
        globalThis.MutationObserver = prevMO;
        globalThis.getComputedStyle = prevCS;
    });
    const btn = new MiniElement('button');
    btn.dataset.tip = 'Settings';
    btn.closest = () => btn;
    body.append(btn);
    const uninstall = installChromeTooltip(document);

    const pointerOver = target => Object.defineProperty(
        Object.assign(new Event('pointerover'), { pointerType: 'mouse' }),
        'target',
        { value: target },
    );

    // Pending hover timer cancelled by cv:popover-open.
    document.dispatchEvent(pointerOver(btn));
    document.dispatchEvent(new CustomEvent('cv:popover-open'));
    t.mock.timers.tick(500);
    assert.equal(tip.popoverOpen, false);

    // Open tooltip hides and clears anchor on cv:modal-open.
    document.dispatchEvent(pointerOver(btn));
    t.mock.timers.tick(400);
    assert.equal(tip.popoverOpen, true);
    document.dispatchEvent(new CustomEvent('cv:modal-open'));
    assert.equal(tip.popoverOpen, false);
    assert.equal(btn.style.getPropertyValue?.('anchor-name') || '', '');

    // Toggle-close syncs internal anchor state; open worldGrammar blocks subsequent show.
    document.dispatchEvent(pointerOver(btn));
    t.mock.timers.tick(400);
    tip.popoverOpen = false;
    tip.dispatchEvent({ type: 'toggle', newState: 'closed' });
    grammar.popoverOpen = true;
    document.dispatchEvent(pointerOver(btn));
    t.mock.timers.tick(500);
    assert.equal(tip.popoverOpen, false);

    uninstall();
});

test('a Spend Map tip flips at the viewport edges, follows scroll and closes on detachment', t => {
    const { nodes, body } = installDom(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const tip = nodes.get('cvTip');
    tip.popoverOpen = nodes.get('worldGrammar').popoverOpen = false;
    tip.showPopover = () => { tip.popoverOpen = true; };
    tip.getBoundingClientRect = () => rect(0, 0, 160, 32);
    const panel = new MiniElement();
    panel.id = 'spendBreakdownPanel';
    const button = new MiniElement('button');
    button.dataset.tip = 'Unpriced job';
    button.getBoundingClientRect = () => rect(1200, 770, 64, 20);
    panel.append(button);
    body.append(panel);
    document.querySelector = selector => selector.includes('data-popover-open') ? panel : null;
    let notify;
    installFolioGlobals(t, { MutationObserver: class {
        constructor(fn) { notify = fn; }
        observe() {}
        disconnect() {}
    } });
    const uninstall = installChromeTooltip(document);
    t.after(uninstall);
    document.dispatchEvent(Object.defineProperty(new Event('pointerover'), 'target', { value: button }));
    t.mock.timers.tick(400);
    assert.equal(tip.popoverOpen, true);
    assert.deepEqual([tip.style.left, tip.style.top], ['1104px', '734px']);
    button.getBoundingClientRect = () => rect(-5, 10, 64, 20);
    document.dispatchEvent(new Event('scroll'));
    assert.deepEqual([tip.style.left, tip.style.top], ['0px', '34px']);
    button.remove();
    notify();
    assert.equal(tip.popoverOpen, false);
});

test('a modal disclosure is reachable as the final tab stop', t => {
    installDom(t);
    const box = new MiniElement();
    const first = new MiniElement('button');
    const last = new MiniElement('summary');
    for (const item of [first, last]) item.getClientRects = () => [{}];
    box.append(first, last);
    box.querySelectorAll = selector => selector.includes('summary') ? [first, last] : [first];
    document.activeElement = first;
    Modal.prototype._trapFocus.call({ box, _isOpen: true }, { shiftKey: true, preventDefault() {} });
    assert.equal(document.activeElement, last);
});

test('ChromeTooltip restores prior inline anchor-name and narrows its MutationObserver off doc.body', t => {
    const { body, nodes } = installDom(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    window.CSS = { supports: () => true };
    const tip = nodes.get('cvTip');
    tip.popoverOpen = nodes.get('worldGrammar').popoverOpen = false;
    tip.showPopover = () => { tip.popoverOpen = true; };
    const observed = [];
    const prevMO = globalThis.MutationObserver;
    const prevCS = globalThis.getComputedStyle;
    globalThis.MutationObserver = class {
        observe(target, opts) { observed.push({ target, opts }); }
        disconnect() {}
    };
    globalThis.getComputedStyle = () => ({ anchorName: '--existing-anchor' });
    document.querySelector = () => null;
    t.after(() => {
        globalThis.MutationObserver = prevMO;
        globalThis.getComputedStyle = prevCS;
    });
    const topbar = new MiniElement('header');
    topbar.id = 'topbar';
    const btn = new MiniElement('button');
    btn.dataset.tip = 'Anchor test';
    btn.style.setProperty('anchor-name', '--existing-anchor');
    topbar.append(btn);
    body.append(topbar);

    const uninstall = installChromeTooltip(document);
    t.after(uninstall);
    const pointerOver = Object.defineProperty(
        Object.assign(new Event('pointerover'), { pointerType: 'mouse' }),
        'target',
        { value: btn },
    );
    document.dispatchEvent(pointerOver);
    t.mock.timers.tick(400);
    assert.equal(tip.popoverOpen, true);
    assert.equal(btn.style.getPropertyValue('anchor-name'), '--existing-anchor, --cv-tip');
    assert.equal(
        observed.some(entry => entry.target === body && entry.opts?.subtree === true),
        false,
        'MutationObserver must not observe doc.body with subtree: true',
    );
    assert.equal(
        observed.some(entry => entry.target === topbar && entry.opts?.subtree === true),
        true,
        'MutationObserver scopes subtree watching to the chrome container',
    );

    document.dispatchEvent(new CustomEvent('cv:modal-open'));
    assert.equal(tip.popoverOpen, false);
    assert.equal(btn.style.getPropertyValue('anchor-name'), '--existing-anchor', 'prior inline anchor-name is restored');
});

test('Toast._syncReservedRect skips redundant re-publishes while non-empty', t => {
    const { body, nodes } = installDom(t);
    const toastHost = new FolioLayoutElement();
    toastHost.id = 'toastContainer';
    toastHost.rect = rect(900, 700, 300, 48);
    toastHost.getClientRects = () => [toastHost.rect];
    nodes.set('toastContainer', toastHost);
    body.append(toastHost);
    let observerCreations = 0;
    const prevRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
        constructor() { observerCreations++; }
        observe() {}
        disconnect() {}
    };
    t.after(() => { globalThis.ResizeObserver = prevRO; });
    const toast = new Toast({
        documentRef: document,
        eventTarget: { on() {}, off() {}, emit() {} },
        invite: null,
        storage: { getItem() { return null; }, setItem() {} },
    });
    t.after(() => toast.destroy());
    toast.show('First notice', 'info', { dismissMs: null });
    assert.equal(observerCreations, 1);
    toast.show('Second notice', 'info', { dismissMs: null });
    assert.equal(observerCreations, 1, 'second toast reuses active reserved-rect registration');
});

test('ActivityPanel Escape respects [data-popover-open="true"] including #topbarConnectionDetails', async t => {
    const { body, nodes } = installDom(t);
    document.createElementNS = (_ns, tag) => new MiniElement(tag);
    const panelEl = new MiniElement('aside');
    panelEl.id = 'activityPanel';
    panelEl.getClientRects = () => [];
    const header = new MiniElement('div');
    header.className = 'activity-panel__header';
    const closeBtn = new MiniElement('button');
    closeBtn.id = 'panelClose';
    header.append(closeBtn);
    panelEl.append(header);
    nodes.set('activityPanel', panelEl);
    nodes.set('panelClose', closeBtn);
    const connPanel = new MiniElement('div');
    connPanel.id = 'topbarConnectionDetails';
    connPanel.setAttribute('data-popover-open', 'true');
    nodes.set('topbarConnectionDetails', connPanel);
    body.append(panelEl, connPanel);
    document.querySelector = selector => (
        selector === '[data-popover-open="true"]' && connPanel.getAttribute('data-popover-open') === 'true'
            ? connPanel
            : null
    );
    document.querySelectorAll = () => [];

    const { ActivityPanel } = await import('../../claudeville/src/presentation/shared/ActivityPanel.js');
    const panel = new ActivityPanel({
        world: () => ({ agents: new Map(), buildings: new Map() }),
        toast: { show() {}, destroy() {} },
    });
    try {
        panel._mode = 'agent';
        panelEl.style.display = 'flex';
        let hides = 0;
        panel.hide = () => { hides++; };
        panel._startPanelKeyboardHandling();

        document.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
        assert.equal(hides, 0, 'open connection popover blocks ActivityPanel Escape');

        connPanel.removeAttribute('data-popover-open');
        connPanel.style.display = 'none';
        document.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
        assert.equal(hides, 1, 'closing popover lets ActivityPanel Escape close the panel');
    } finally {
        panel.destroy();
    }
});
