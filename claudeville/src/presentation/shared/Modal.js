function hideNativePopover(node) {
    if (typeof node?.hidePopover !== 'function') return;
    if (typeof node.matches === 'function') {
        try {
            if (!node.matches(':popover-open')) return;
        } catch {
            return;
        }
    }
    node.hidePopover();
}

export class Modal {
    constructor() {
        this.overlay = document.getElementById('modalOverlay');
        this.box = this.overlay.querySelector('.modal');
        this.titleEl = document.getElementById('modalTitle');
        this.contentEl = document.getElementById('modalContent');
        this.closeBtn = document.getElementById('modalClose');

        this._onCloseClick = () => this.close();
        this._onClose = null;
        this._onKeydown = (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                this.close();
            } else if (e.key === 'Tab') {
                this._trapFocus(e);
            }
        };
        this._onOverlayClick = (e) => {
            if (e.target === this.overlay) this.close();
        };
        this._destroyed = false;
        this._isOpen = false;
        this._exitSeq = 0;
        this._requestVersion = 0;
        this._inertRecords = [];
        this._owner = null;
        this._liveEl = null;
        // Element that had focus before the dialog opened; restored on close.
        this._previousFocus = null;
        this._onModalToast = (event) => {
            if (!this._isOpen || this._destroyed) return;
            const live = this._ensureLiveRegion();
            if (live) live.textContent = String(event?.detail?.message || '');
        };

        this.closeBtn.addEventListener('click', this._onCloseClick);
        this.overlay.addEventListener('click', this._onOverlayClick);
    }

    beginRequest() {
        if (this._destroyed) return null;
        return ++this._requestVersion;
    }

    isRequestCurrent(request) {
        return !this._destroyed && request !== null && request === this._requestVersion;
    }

    invalidateRequest(request = null) {
        if (request === null || request === this._requestVersion) {
            this._requestVersion++;
        }
    }

    // Node-based dialog entry point. Shared UI panels build DOM via DomSafe.el
    // and never inject HTML strings into the modal body.
    openContent(title, content = null, { wide = false, request = null, owner = null, onClose = null } = {}) {
        if (this._destroyed) return false;
        const requestOwner = request ?? this.beginRequest();
        if (!this.isRequestCurrent(requestOwner)) return false;
        // The dialog owns the top layer: native popovers (World controls, the
        // chrome tip) close, and the top bar closes its drop panels.
        for (const id of ['worldGrammar', 'cvTip']) {
            hideNativePopover(document.getElementById?.(id));
        }
        if (typeof CustomEvent === 'function') document.dispatchEvent?.(new CustomEvent('cv:modal-open'));
        if (this._isOpen) {
            this._invokeOnClose();
        }
        this._onClose = typeof onClose === 'function' ? onClose : null;
        this.titleEl.textContent = title;
        if (content === null || content === undefined || content === '') {
            this.contentEl.replaceChildren();
        } else if (Array.isArray(content)) {
            this.contentEl.replaceChildren(...content.filter(item => item !== null && item !== undefined));
        } else {
            this.contentEl.replaceChildren(content);
        }
        this.box.classList.toggle('modal--wide', wide);
        if (!this._isOpen) {
            this._previousFocus = document.activeElement;
            this._setBackgroundInert(true);
            this._ensureLiveRegion();
            if (this._onModalToast) document.addEventListener?.('cv:modal-toast', this._onModalToast);
        }
        this._isOpen = true;
        this._owner = owner;
        this.overlay.setAttribute('aria-hidden', 'false');
        this.overlay.style.display = 'flex';
        document.addEventListener('keydown', this._onKeydown);
        // Move focus inside the dialog (role="dialog" + aria-modal in markup).
        this.closeBtn.focus();
        return true;
    }

    // DOM-safe compatibility alias for openContent(); strings render as plain
    // text nodes, never parsed as HTML.
    open(title, content = null, options = {}) {
        return this.openContent(title, content, options);
    }

    isOpen(owner = null) {
        return this._isOpen && (owner === null || owner === this._owner);
    }

    _invokeOnClose() {
        const callback = this._onClose;
        this._onClose = null;
        if (typeof callback === 'function') {
            try {
                callback();
            } catch {
                // A close callback failure must never break modal teardown.
            }
        }
    }

    close() {
        if (!this.overlay) {
            this._invokeOnClose();
            return;
        }
        this.invalidateRequest();
        const wasOpen = this._isOpen;
        this._isOpen = false;
        this._owner = null;
        this._invokeOnClose();
        this.overlay.style.display = 'none';
        this.overlay.setAttribute('aria-hidden', 'true');
        this._clearAfterExit();
        document.removeEventListener('keydown', this._onKeydown);
        if (this._onModalToast) document.removeEventListener?.('cv:modal-toast', this._onModalToast);
        if (this._liveEl) this._liveEl.textContent = '';
        this._setBackgroundInert(false);
        const previous = this._previousFocus;
        this._previousFocus = null;
        if (wasOpen && previous && previous.isConnected && typeof previous.focus === 'function') {
            previous.focus();
        }
    }

    // 9.6 — the dialog steps out as it was: title, content and width clear
    // once the exit transition has played (at once when there is none, or on
    // destroy). A reopen in the meantime keeps its own content.
    _clearAfterExit() {
        const seq = ++this._exitSeq;
        const clear = () => {
            if (seq !== this._exitSeq || this._isOpen || !this.box) return;
            this.titleEl.textContent = '';
            this.contentEl.replaceChildren();
            this.box.classList.remove('modal--wide');
        };
        const exit = this._destroyed ? [] : (this.overlay.getAnimations?.({ subtree: true }) || []);
        if (!exit.length) {
            clear();
            return;
        }
        Promise.allSettled(exit.map(animation => animation.finished)).then(clear);
    }

    _trapFocus(event) {
        if (!this._isOpen || !this.box) return;
        const focusable = [...this.box.querySelectorAll([
            'a[href]',
            'summary:not([tabindex="-1"])',
            'button:not([disabled])',
            'input:not([disabled])',
            'select:not([disabled])',
            'textarea:not([disabled])',
            '[tabindex]:not([tabindex="-1"])',
        ].join(','))].filter(node => node.getClientRects().length > 0);
        if (focusable.length === 0) {
            event.preventDefault();
            this.box.tabIndex = -1;
            this.box.focus();
            return;
        }
        const first = focusable[0];
        const last = focusable.at(-1);
        const active = document.activeElement;
        if (event.shiftKey && (active === first || !this.box.contains(active))) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && (active === last || !this.box.contains(active))) {
            event.preventDefault();
            first.focus();
        }
    }

    _setBackgroundInert(inert) {
        if (inert) {
            this._inertRecords = [...document.body.children]
                .filter(node => node !== this.overlay)
                .map(node => ({ node, wasInert: node.inert }));
            for (const { node } of this._inertRecords) node.inert = true;
            return;
        }
        for (const { node, wasInert } of this._inertRecords) {
            if (node.isConnected) node.inert = wasInert;
        }
        this._inertRecords = [];
    }

    // Text-only live region inside the aria-modal dialog so modal-scoped
    // notices announce (including the very first warning) while `#toastContainer`
    // stays inert behind the overlay.
    _ensureLiveRegion() {
        const host = this.box || this.overlay;
        if (this._liveEl || !host || !document.createElement) return this._liveEl;
        const live = document.createElement('div');
        live.className = 'visually-hidden';
        live.setAttribute('role', 'status');
        live.setAttribute('aria-live', 'polite');
        live.setAttribute('aria-atomic', 'true');
        host.appendChild?.(live);
        this._liveEl = live;
        return live;
    }

    // Public lifecycle hook for callers that mount/unmount shared UI primitives.
    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        this.close();
        this.closeBtn?.removeEventListener('click', this._onCloseClick);
        this.overlay?.removeEventListener('click', this._onOverlayClick);
        if (this._onModalToast) document.removeEventListener?.('cv:modal-toast', this._onModalToast);
        this._liveEl?.remove?.();
        this._liveEl = null;
        this.overlay = null;
        this.box = null;
        this.titleEl = null;
        this.contentEl = null;
        this.closeBtn = null;
    }
}
