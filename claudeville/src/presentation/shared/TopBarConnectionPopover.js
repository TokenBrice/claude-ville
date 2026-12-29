import {
    isStale,
    LinkState,
    linkDown,
    linkStatusText,
    snapshotAgeMs,
    staleDeadline,
    VillagePhase,
} from '../../application/VillageState.js';
import { el, replaceChildren } from './DomSafe.js';
import { DisposerRegistry } from './DisposerRegistry.js';
import { bindPopoverDismiss, focusWithoutScroll, setText } from './TopBarPopoverController.js';

const CONNECTION_LEAVE_GRACE_MS = 150;

const CONNECTION_REASON_COPY = Object.freeze({
    'connection-refused': 'The local session link refused the connection.',
    'econnrefused': 'The local session link refused the connection.',
    'connection-reset': 'The local session link was reset.',
    'econnreset': 'The local session link was reset.',
    'socket-closed': 'The local session link closed unexpectedly.',
    'socket-error': 'The local session link reported a transport problem.',
    'websocket-closed': 'The local session link closed unexpectedly.',
    'initial-sync-failed': 'The initial local session sync did not complete.',
    'message-invalid': 'A session update could not be understood.',
    'delta-baseline-mismatch': 'A session update did not match the last snapshot.',
    'patch-failed': 'A session update could not be applied safely.',
    'watcher-unavailable': 'The local session watcher is unavailable.',
    'watcher-failed': 'The local session watcher could not read session updates.',
    'poll-timeout': 'The local session poll took too long.',
    'session-poll-failed': 'The local session watcher could not refresh sessions.',
    'poll-failed': 'The local session watcher could not complete a refresh.',
    'source-failed': 'A local session source could not be read.',
    'link-silent': 'The local server stopped answering the session link.',
    'resync-timeout': 'A session resync never completed, so the link restarted.',
    'snapshot-unavailable': 'The local server could not send a session snapshot.',
    'timeout': 'The local session link timed out.',
    'timed-out': 'The local session link timed out.',
});

/** Safe operator copy from a normalized code; raw diagnostic text never passes through. */
export function connectionReasonText(code) {
    const normalized = String(code || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
    return CONNECTION_REASON_COPY[normalized] || 'Connection interrupted; ClaudeVille will keep retrying locally.';
}

// XP-6 — the doors between the operator's own village and a simulated one:
// the showcase day with its time-lapse, and the plain page back.
export const SIMULATED_VILLAGE_SEARCH = '?sim=1&scenario=readme-showcase&timelapse=1';

export function villageDoorHref(pathname, { simulated = false } = {}) {
    return `${pathname || '/'}${simulated ? SIMULATED_VILLAGE_SEARCH : ''}`;
}

/**
 * The connection chip follows the village phase: it never says LIVE (or
 * lights green) while the village is still syncing, and says DEGRADED while
 * the world says a watchtower is unreadable. A lost or silent link (EN-1)
 * outranks DEGRADED: an outage reads RECONNECTING n or STALE, never as a
 * provider that cannot be read.
 */
export function connectionChip(state, now = Date.now()) {
    // XP-2 — RETOLD sits where SIMULATED does, from the first frame.
    if (state?.retold) return { label: 'RETOLD', state: LinkState.LIVE, stale: false };
    const phase = state?.phase;
    if (phase === VillagePhase.STARTING || phase === VillagePhase.SYNCING) {
        return { label: 'SYNCING', state: LinkState.SYNCING, stale: false };
    }
    if (phase === VillagePhase.DEGRADED && !linkDown(state, now)) {
        return { label: 'DEGRADED', state: LinkState.RECONNECTING, stale: false };
    }
    const stale = isStale(state, now);
    return {
        label: linkStatusText(state, now),
        state: stale ? LinkState.STALE
            : state?.source === 'simulator' ? LinkState.LIVE : state?.link?.state,
        stale,
    };
}

export class TopBarConnectionPopover {
    constructor(host) {
        this.host = host;
        this._listeners = null;
        this._dismiss = null;
        this._pinned = false;
        this._leaveTimer = null;
        host._connectionLeaveTimer = null;
        this._sweepTimer = null;
        this._recoverySweepPending = false;
        this._recoveryBaselineSnapshotAt = null;
        this._lastSweptSnapshotAt = null;
    }

    init() {
        const { host } = this;
        const chip = host.els?.connection;
        if (!chip) return;
        chip.tabIndex = 0;
        chip.setAttribute('role', 'button');
        chip.setAttribute('aria-haspopup', 'dialog');
        chip.setAttribute('aria-controls', 'topbarConnectionDetails');
        chip.setAttribute('aria-expanded', 'false');
        // No data-tip: hover and focus open the connection panel itself.
        host._connectionLiveEl = el('span', {
            className: 'topbar__connection-live',
        });
        host._connectionLiveEl.setAttribute('aria-live', 'polite');
        chip.insertAdjacentElement('afterend', host._connectionLiveEl);
        this._pinned = false;
        this._leaveTimer = null;
        host._connectionLeaveTimer = null;

        const listeners = this._listeners = new DisposerRegistry('TopBar connection popover');
        this._dismiss = bindPopoverDismiss({
            trigger: chip,
            containsTarget: (node) => Boolean(host._connectionPanelEl?.contains?.(node) || chip.contains?.(node)),
            isOpen: () => Boolean(host._connectionPanelEl && host._connectionPanelEl.style.display !== 'none'),
            onClose: (opts) => host._hideConnectionDetails(opts),
            onTriggerKeydown: (event) => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    host._hideConnectionDetails();
                } else if (event.target === chip && (event.key === 'Enter' || event.key === ' ')) {
                    event.preventDefault();
                    // A pointer hover may have opened the panel without focusing it.
                    this._pinned = true;
                    host._showConnectionDetails();
                }
            },
            bindTriggerFocusOut: false,
            listeners,
        });

        // A hover-opened panel is pinned by a click (not dismissed); a pinned
        // panel toggles closed on the next click.
        listeners.listen(chip, 'click', (event) => {
            event.stopPropagation();
            this.ensurePanel();
            const open = host._connectionPanelEl && host._connectionPanelEl.style.display !== 'none';
            if (open && this._pinned) {
                host._hideConnectionDetails();
                return;
            }
            this._pinned = true;
            host._showConnectionDetails({ focus: true });
        });
        listeners.listen(chip, 'mouseenter', () => {
            this.clearLeaveTimer();
            // Do not dismiss an explicitly opened popover merely by brushing the chip.
            if (host._soundPanelOpen() || host._spendPanelOpen() || host._worldGrammarOpen()) return;
            host._showConnectionDetails({ focus: false });
        });
        listeners.listen(chip, 'mouseleave', (event) => {
            if (this._pinned) return;
            if (host._connectionPanelEl?.contains(document.activeElement)) return;
            if (host._connectionPanelEl?.contains(event.relatedTarget)) return;
            this._scheduleLeave();
        });

        host._renderConnection();
    }

    ensurePanel() {
        const { host } = this;
        if (host._connectionPanelEl || !document.body) return;
        const panel = el('div', {
            className: 'topbar__connection-panel cv-frame cv-frame--bg2',
            ariaLabel: 'Connection details',
            style: { display: 'none' },
        });
        panel.id = 'topbarConnectionDetails';
        panel.setAttribute('role', 'dialog');
        panel.tabIndex = -1;
        host._connectionPanelEl = panel;
        document.body.appendChild(panel);

        if (!this._listeners) return;
        this._dismiss?.attachPanel(panel);
        this._listeners.listen(panel, 'mouseenter', () => this.clearLeaveTimer());
        this._listeners.listen(panel, 'mouseleave', (event) => {
            if (this._pinned) return;
            if (panel.contains(document.activeElement)) return;
            if (host.els?.connection?.contains(event.relatedTarget)) return;
            this._scheduleLeave();
        });
    }

    show({ focus = true } = {}) {
        const { host } = this;
        if (host._destroyed || !host.els?.connection) return;
        this.ensurePanel();
        const panel = host._connectionPanelEl;
        if (!panel) return;
        this.clearLeaveTimer();
        host._closeAllPopovers({ except: 'connection' });
        host._renderConnectionDetails(Date.now(), { force: true });
        host._positionTopbarPopover(panel, host.els.connection, { width: 320, align: 'left', gap: 0, avoidDock: true });
        panel.style.display = 'grid';
        panel.setAttribute?.('data-popover-open', 'true');
        host.els.connection.setAttribute('aria-expanded', 'true');
        if (focus) focusWithoutScroll(panel);
    }

    hide({ restoreFocus = true } = {}) {
        const { host } = this;
        this.clearLeaveTimer();
        this._pinned = false;
        const wasOpen = Boolean(host._connectionPanelEl && host._connectionPanelEl.style.display !== 'none');
        if (host._connectionPanelEl) {
            host._connectionPanelEl.style.display = 'none';
            host._connectionPanelEl.removeAttribute?.('data-popover-open');
        }
        host.els?.connection?.setAttribute('aria-expanded', 'false');
        if (restoreFocus && wasOpen) focusWithoutScroll(host.els?.connection);
    }

    // The panel sits flush at the bar's bottom (44px); a short grace lets the pointer cross
    // the 6px gap from chip to panel without the hover closing it.
    _scheduleLeave() {
        this.clearLeaveTimer();
        this._leaveTimer = setTimeout(() => {
            this._leaveTimer = null;
            this.host._connectionLeaveTimer = null;
            this.host._hideConnectionDetails({ restoreFocus: false });
        }, CONNECTION_LEAVE_GRACE_MS);
        this.host._connectionLeaveTimer = this._leaveTimer;
    }

    clearLeaveTimer() {
        if (this._leaveTimer !== null && this._leaveTimer !== undefined) {
            clearTimeout(this._leaveTimer);
            this._leaveTimer = null;
        }
        this.host._connectionLeaveTimer = null;
    }

    renderConnection(now = Date.now()) {
        const { host } = this;
        const chip = host.els?.connection;
        if (!chip) return;
        const { label, state, stale } = connectionChip(host._villageState, now);
        setText(chip, label);
        if (host.stripProfile) {
            const live = document.getElementById('stripLive');
            if (live) {
                setText(live, label);
                live.parentElement.className = `strip-rail__live strip-rail__live--${stale ? 'stale' : state}`;
            }
        }
        chip.classList.toggle('topbar__conn--connected', state === LinkState.LIVE);
        chip.classList.toggle('topbar__conn--disconnected', state === LinkState.RECONNECTING);
        chip.classList.toggle('topbar__conn--syncing', state === LinkState.SYNCING);
        chip.classList.toggle('topbar__conn--polling', state === LinkState.POLLING);
        chip.classList.toggle('topbar__conn--reconnecting', state === LinkState.RECONNECTING);
        chip.classList.toggle('topbar__conn--stale', stale);
        const announcementKey = stale ? LinkState.STALE : state;
        if (announcementKey !== host._connectionAnnouncementKey) {
            host._connectionAnnouncementKey = announcementKey;
            setText(host._connectionLiveEl, `Connection ${label}`);
        }
        host._renderConnectionDetails(now);
        if (stale) {
            this._scheduleStaleTick(1000, now);
        } else {
            const deadline = staleDeadline(host._villageState);
            if (deadline > now) this._scheduleStaleTick(deadline - now, now);
            else this.stopStaleTick();
        }
    }

    _scheduleStaleTick(delayMs = 1000, now = Date.now()) {
        const { host } = this;
        if (host._destroyed) return;
        const waitMs = Math.max(1, Math.ceil(delayMs));
        const dueAt = now + waitMs;
        if (host._staleTimer && host._staleTimerDueAt > 0 && host._staleTimerDueAt <= dueAt) return;
        this.stopStaleTick();
        host._staleTimerDueAt = dueAt;
        host._staleTimer = setTimeout(() => {
            host._staleTimer = null;
            host._staleTimerDueAt = 0;
            if (!host._destroyed) host._renderConnection();
        }, waitMs);
    }

    stopStaleTick() {
        const { host } = this;
        if (!host._staleTimer) return;
        clearTimeout(host._staleTimer);
        host._staleTimer = null;
        host._staleTimerDueAt = 0;
    }

    renderDetails(now = Date.now(), { force = false } = {}) {
        const { host } = this;
        const panel = host._connectionPanelEl;
        if (!panel || (!force && panel.style.display === 'none')) return;
        // Polls must not detach the focused return link between Tab and Enter.
        if (document.activeElement !== panel && panel.contains(document.activeElement)) return;
        const link = host._villageState.link;
        const age = snapshotAgeMs(host._villageState, now);
        const snapshot = age === null
            ? 'Last successful snapshot: not received yet'
            : `Last successful snapshot: ${Math.round(age / 1000)}s ago`;
        const rows = [el('div', { text: snapshot })];
        if (link.state === LinkState.RECONNECTING && link.nextRetryAt) {
            const retryMs = Math.max(0, link.nextRetryAt - now);
            rows.push(el('div', { text: `Next retry: in ${Math.ceil(retryMs / 1000)}s` }));
        }
        const code = link.lastErrorCode || host._villageState.failureCode;
        if (code) rows.push(el('div', { text: `Reason: ${connectionReasonText(code)}` }));
        if (host._villageState.retold || host._villageState.source === 'simulator') {
            const back = el('a', { className: 'topbar__connection-return', text: 'RETURN TO YOUR VILLAGE' });
            back.href = villageDoorHref(location.pathname);
            rows.push(back);
        }
        replaceChildren(panel, rows);
    }

    // Connection-loss as a felt chrome event: while offline the whole app
    // desaturates and dashboard cards freeze to a muted, shimmering opacity.
    // On reconnect a single warm gold sweep washes color back across the
    // chrome. The sweep waits for a new successful snapshot and its class is
    // cleared by a fallback timer, including when reduced motion is enabled.
    applyConnectionChrome(connected) {
        const body = document.body;
        if (!body) return;
        const state = this.host._villageState;
        if (!connected && !this._recoverySweepPending) {
            this._recoverySweepPending = true;
            this._recoveryBaselineSnapshotAt = state.link.lastSnapshotAt;
        }
        body.classList.toggle('cv-offline', !connected);
        const snapshotAt = state.link.lastSnapshotAt;
        if (connected
            && this._recoverySweepPending
            && snapshotAt
            && snapshotAt !== this._recoveryBaselineSnapshotAt
            && snapshotAt !== this._lastSweptSnapshotAt) {
            this._recoverySweepPending = false;
            this._recoveryBaselineSnapshotAt = snapshotAt;
            this._lastSweptSnapshotAt = snapshotAt;
            this._fireRecoverySweep(body);
        }
    }

    _fireRecoverySweep(body) {
        if (this._sweepTimer) clearTimeout(this._sweepTimer);
        body.classList.remove('cv-reconnect-sweep');
        // Force reflow so re-adding the class restarts the animation.
        void body.offsetWidth;
        body.classList.add('cv-reconnect-sweep');
        this._sweepTimer = setTimeout(() => {
            body.classList.remove('cv-reconnect-sweep');
            this._sweepTimer = null;
        }, 1100);
    }

    destroy() {
        this._listeners?.dispose();
        this._listeners = null;
        this._dismiss = null;
        this.clearLeaveTimer();
        this.stopStaleTick();
        if (this._sweepTimer) {
            clearTimeout(this._sweepTimer);
            this._sweepTimer = null;
        }
        this.host._connectionPanelEl?.remove?.();
        this.host._connectionLiveEl?.remove?.();
        this.host._connectionPanelEl = null;
        this.host._connectionLiveEl = null;
        document.body?.classList.remove('cv-offline', 'cv-reconnect-sweep');
    }
}
