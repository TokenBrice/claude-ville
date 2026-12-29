import { DisposerRegistry } from './DisposerRegistry.js';

export function focusWithoutScroll(element) {
    if (!element?.focus) return;
    try { element.focus({ preventScroll: true }); } catch { element.focus(); }
}

// Local wall-clock `HH:MM`.
export function clockLabel(ts) {
    const date = new Date(ts);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

// DOM writes only when the value changed (no writes while nothing moved).
export function setText(node, text) {
    if (node && node.textContent !== text) node.textContent = text;
}

export function setAttr(node, name, value) {
    if (node && node.getAttribute(name) !== value) node.setAttribute(name, value);
}

export function setHidden(node, hidden) {
    if (node && node.hidden !== hidden) node.hidden = hidden;
}

export function setStyleProperty(node, name, value) {
    const style = node?.style;
    if (style && style.getPropertyValue(name) !== value) style.setProperty(name, value);
}

// Drop panels hang from the bar's bottom edge (never inside it), clamp to
// the viewport and, in the World, drop below the dock they would cover.
function positionTopbarPopover(panel, triggerEl, { rootEl = null, width, align = 'left', gap = 8, avoidDock = true } = {}) {
    const doc = typeof document !== 'undefined' ? document : null;
    const triggerRect = triggerEl.getBoundingClientRect();
    const barRect = (rootEl || doc?.getElementById?.('topbar'))?.getBoundingClientRect?.();
    const anchorBottom = barRect && barRect.height > 0 ? barRect.bottom : triggerRect.bottom;
    const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
    const effectiveWidth = Math.min(width, Math.max(200, vw - 16));
    const preferred = align === 'right' ? triggerRect.right - effectiveWidth : triggerRect.left;
    const left = Math.min(Math.max(8, preferred), Math.max(8, vw - effectiveWidth - 8));
    let top = anchorBottom + gap;
    if (avoidDock) {
        const dock = doc?.getElementById?.('worldDock');
        const dockRect = dock?.getBoundingClientRect?.();
        if (
            dockRect && dockRect.width > 0 && dockRect.height > 0
            && (dock.checkVisibility ? dock.checkVisibility() : true)
            && left < dockRect.right && left + effectiveWidth > dockRect.left
            && top < dockRect.bottom + 8
            // Keep the bar-anchored fallback if dropping below the dock
            // leaves insufficient height in a very short landscape window.
            && vh - (dockRect.bottom + 8) - 8 >= 96
        ) {
            top = dockRect.bottom + 8;
        }
    }
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
    panel.style.maxHeight = `${Math.max(0, Math.floor(vh - Math.round(top) - 8))}px`;
}

function isNativePopoverOpen(node) {
    if (typeof node?.hidePopover !== 'function') return false;
    if (typeof node.matches !== 'function') return false;
    try {
        return node.matches(':popover-open') === true;
    } catch {
        return false;
    }
}

// Shared dismissal wiring for top-bar popovers: Escape, focusout outside the
// trigger/panel pair, outside pointerdown, and viewport resize.
export function bindPopoverDismiss({
    trigger,
    containsTarget,
    isOpen,
    onClose,
    onTriggerKeydown = null,
    onPanelKeydown = null,
    bindTriggerFocusOut = true,
    listeners = new DisposerRegistry('TopBar popover'),
} = {}) {
    const onFocusOut = (event) => {
        if (!isOpen()) return;
        const next = event.relatedTarget;
        if (next && containsTarget(next)) return;
        // Focus that left for elsewhere dismisses the panel without
        // pulling focus back.
        onClose({ restoreFocus: false });
    };
    const onOutside = (event) => {
        if (!isOpen()) return;
        if (!containsTarget(event.target)) onClose({ restoreFocus: false });
    };
    const onResize = () => onClose({ restoreFocus: false });
    const handleTriggerKeydown = onTriggerKeydown || ((event) => {
        if (event.key !== 'Escape' || !isOpen()) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
    });
    const handlePanelKeydown = onPanelKeydown || ((event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
    });

    if (trigger) {
        listeners.listen(trigger, 'keydown', handleTriggerKeydown);
        if (bindTriggerFocusOut) listeners.listen(trigger, 'focusout', onFocusOut);
    }
    if (typeof document !== 'undefined') listeners.listen(document, 'pointerdown', onOutside);
    if (typeof window !== 'undefined') listeners.listen(window, 'resize', onResize);

    return {
        listeners,
        attachPanel(panel) {
            if (!panel) return;
            listeners.listen(panel, 'keydown', handlePanelKeydown);
            listeners.listen(panel, 'focusout', onFocusOut);
        },
    };
}

// One floating surface at a time: Sound, Spend, and Connection are mutually
// exclusive, and none stays open under the World controls card, the chrome
// tip, or a modal (Modal.open dispatches cv:modal-open).
export class TopBarPopoverController {
    constructor(host) {
        this.host = host;
        this.onModalOpen = null;
        this._worldGrammarEl = null;
        this._onWorldGrammarToggle = null;
    }

    init() {
        this.onModalOpen = () => this.closeAll({ restoreFocus: false });
        document.addEventListener?.('cv:modal-open', this.onModalOpen);
        this._worldGrammarEl = document.getElementById?.('worldGrammar') || null;
        this._onWorldGrammarToggle = (event) => {
            if (event.newState === 'open') this.closeAll({ except: 'worldGrammar' });
        };
        this._worldGrammarEl?.addEventListener('toggle', this._onWorldGrammarToggle);
    }

    position(panel, triggerEl, options = {}) {
        positionTopbarPopover(panel, triggerEl, { ...options, rootEl: this.host?.els?.root });
    }

    worldGrammarOpen() {
        const doc = typeof document !== 'undefined' ? document : null;
        return isNativePopoverOpen(doc?.getElementById?.('worldGrammar'));
    }

    dismissOpenPanel() {
        const panel = [
            this.host?._soundEls?.panel,
            this.host?._spendPanelEl,
            this.host?._connectionPanelEl,
        ].find(node => node?.getAttribute?.('data-popover-open') === 'true');
        if (!panel) return false;
        // A hover-opened panel must leave focus where it was.
        this.closeAll({ restoreFocus: panel.contains(document.activeElement) });
        return true;
    }

    closeAll({ except = null, restoreFocus = false } = {}) {
        if (except !== 'sound') this.host?._hideSoundPanel?.({ restoreFocus });
        if (except !== 'spend') this.host?._hideSpendPanel?.({ restoreFocus });
        if (except !== 'connection') this.host?._hideConnectionDetails?.({ restoreFocus });
        const doc = typeof document !== 'undefined' ? document : null;
        for (const id of ['worldGrammar', 'cvTip']) {
            if (id === except) continue;
            const node = doc?.getElementById?.(id);
            if (isNativePopoverOpen(node)) node.hidePopover();
        }
        if (except && typeof CustomEvent === 'function') {
            doc?.dispatchEvent?.(new CustomEvent('cv:popover-open', { detail: { owner: except } }));
        }
    }

    destroy() {
        if (this.onModalOpen) {
            document.removeEventListener?.('cv:modal-open', this.onModalOpen);
            this.onModalOpen = null;
        }
        if (this._worldGrammarEl && this._onWorldGrammarToggle) {
            this._worldGrammarEl.removeEventListener('toggle', this._onWorldGrammarToggle);
        }
        this._worldGrammarEl = null;
        this._onWorldGrammarToggle = null;
    }
}
