// 9.4 — the one chrome tooltip. Every `[data-tip]` control inside the top
// bar, the World dock, the sidebar and the Activity Panel shares a single
// `#cvTip` manual popover instead of the OS `title` bubble: 400 ms after the
// pointer settles or keyboard focus lands (0 ms while another tip closed
// less than 300 ms ago), no animation, Escape hides. Position is CSS anchor
// positioning where available, with a viewport-clamped fallback.
// `data-tip-key="B"` appends the shortcut as a <kbd>.

const SHOW_DELAY_MS = 400;
const WARM_WINDOW_MS = 300;
const SCOPE = '#topbar, .world-dock, #sidebar, #activityPanel, #spendBreakdownPanel';
const ANCHOR = '--cv-tip';

export function installChromeTooltip(doc = document) {
    const tip = doc.getElementById('cvTip');
    if (!tip?.showPopover) return () => {};
    let anchor = null;
    let priorInlineAnchorName = '';
    let priorInlineAnchorPriority = '';
    let pending = null;
    let timer = 0;
    let closedAt = -Infinity;
    const tipText = doc.createTextNode('');
    const view = doc.defaultView || globalThis.window;
    const nativeAnchor = view?.CSS?.supports?.('position-area: bottom span-right')
        && view.CSS.supports('position-anchor: --cv-tip');
    const position = () => {
        if (!anchor || nativeAnchor || !anchor.getBoundingClientRect || !tip.getBoundingClientRect) return;
        const rect = anchor.getBoundingClientRect();
        const { width, height } = tip.getBoundingClientRect();
        const left = rect.left + width <= view.innerWidth ? rect.left : rect.right - width;
        const top = rect.bottom + 4 + height <= view.innerHeight ? rect.bottom + 4 : rect.top - height - 4;
        tip.style.left = `${Math.max(0, Math.min(Math.round(left), Math.floor(view.innerWidth - width)))}px`;
        tip.style.top = `${Math.max(0, Math.min(Math.round(top), Math.floor(view.innerHeight - height)))}px`;
    };
    const liveTip = new MutationObserver(() => {
        if (!anchor) return;
        if (!anchor.isConnected || !anchor.dataset.tip) return hide();
        if (tipText.data !== anchor.dataset.tip) {
            tipText.data = anchor.dataset.tip;
            position();
        }
    });

    const targetOf = node => {
        const target = node?.closest?.('[data-tip]');
        return target?.dataset.tip && target.closest(SCOPE) ? target : null;
    };
    const hide = () => {
        clearTimeout(timer);
        pending = null;
        if (!anchor) return;
        liveTip.disconnect();
        if (nativeAnchor) {
            if (priorInlineAnchorName) {
                anchor.style.setProperty('anchor-name', priorInlineAnchorName, priorInlineAnchorPriority);
            } else {
                anchor.style.removeProperty('anchor-name');
            }
            priorInlineAnchorName = '';
            priorInlineAnchorPriority = '';
        } else {
            doc.removeEventListener('scroll', position, true);
            view?.removeEventListener?.('resize', position);
        }
        anchor = null;
        if (tip.matches(':popover-open')) tip.hidePopover();
        closedAt = performance.now();
    };
    const hasBlockingSurface = target => {
        if (doc.querySelector?.('.modal-overlay[aria-hidden="false"]')) return true;
        const panel = doc.querySelector?.('[data-popover-open="true"]');
        if (panel && !panel.contains(target)) return true;
        const grammar = doc.getElementById?.('worldGrammar');
        if (typeof grammar?.hidePopover === 'function' && typeof grammar.matches === 'function') {
            try {
                if (grammar.matches(':popover-open')) return true;
            } catch {
                // Ignore unsupported :popover-open selector.
            }
        }
        return false;
    };
    const show = target => {
        pending = null;
        if (!target.isConnected || !target.dataset.tip || hasBlockingSurface(target)) return;
        if (anchor) hide();
        if (nativeAnchor) {
            priorInlineAnchorName = typeof target.style.getPropertyValue === 'function'
                ? (target.style.getPropertyValue('anchor-name') || '')
                : '';
            priorInlineAnchorPriority = typeof target.style.getPropertyPriority === 'function'
                ? (target.style.getPropertyPriority('anchor-name') || '')
                : '';
            const names = getComputedStyle(target).anchorName;
            const nameList = names && names !== 'none'
                ? names.split(',').map(part => part.trim()).filter(Boolean)
                : [];
            const nextAnchor = nameList.includes(ANCHOR)
                ? nameList.join(', ')
                : (nameList.length ? `${nameList.join(', ')}, ${ANCHOR}` : ANCHOR);
            target.style.setProperty('anchor-name', nextAnchor);
        } else {
            doc.addEventListener('scroll', position, true);
            view?.addEventListener?.('resize', position);
        }
        tipText.data = target.dataset.tip;
        tip.replaceChildren(tipText);
        if (target.dataset.tipKey) {
            const key = doc.createElement('kbd');
            key.textContent = target.dataset.tipKey;
            tip.append(key);
        }
        anchor = target;
        liveTip.observe(target, { attributeFilter: ['data-tip'] });
        const scopeRoot = target.closest?.(SCOPE) || target.parentNode || doc.body;
        if (scopeRoot) liveTip.observe(scopeRoot, { childList: true, subtree: true });
        if (scopeRoot && scopeRoot !== doc.body && scopeRoot.parentNode) {
            liveTip.observe(scopeRoot.parentNode, { childList: true });
        }
        tip.showPopover();
        position();
    };
    const request = target => {
        if (!target || target === anchor || target === pending) return;
        const warm = Boolean(anchor) || performance.now() - closedAt < WARM_WINDOW_MS;
        hide();
        pending = target;
        if (warm) show(target);
        else timer = setTimeout(() => show(target), SHOW_DELAY_MS);
    };
    const leave = (event, target) => {
        if (target && (target === anchor || target === pending) && !target.contains(event.relatedTarget)) hide();
    };

    const onTipToggle = event => { if (event.newState === 'closed') hide(); };
    const handlers = {
        pointerover: event => { if (event.pointerType !== 'touch') request(targetOf(event.target)); },
        pointerout: event => leave(event, targetOf(event.target)),
        focusin: event => {
            const target = targetOf(event.target);
            const focus = event.target?.matches?.('#villageClock .topbar__clock-source') ? event.target : target;
            if (focus?.matches(':focus-visible')) request(target);
        },
        focusout: event => leave(event, targetOf(event.target)),
        pointerdown: hide,
        keydown: event => { if (event.key === 'Escape') hide(); },
        'cv:modal-open': hide,
        'cv:popover-open': hide,
    };
    tip.addEventListener?.('toggle', onTipToggle);
    for (const [type, handler] of Object.entries(handlers)) doc.addEventListener(type, handler, true);
    return () => {
        hide();
        tip.removeEventListener?.('toggle', onTipToggle);
        for (const [type, handler] of Object.entries(handlers)) doc.removeEventListener(type, handler, true);
    };
}
