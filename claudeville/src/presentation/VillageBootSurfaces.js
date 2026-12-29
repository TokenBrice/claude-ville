import { eventBus } from '../domain/events/DomainEvent.js';
import {
    VillagePhase,
    initialVillageState,
    bootStatusText,
    isRetryable,
} from '../application/VillageState.js';
import { villageDoorHref } from './shared/TopBar.js';
import { isMobileProfile } from './shared/ProfileMode.js';
import { el } from './shared/DomSafe.js';
import { DisposerRegistry } from './shared/DisposerRegistry.js';
import { HARBOR_FOCUS_FLEET_EVENT } from './shared/HarborLedger.js';
import { publishReservedRect } from './shared/ReservedRects.js';

const FIRST_RUN_HINT_STORAGE_KEY = 'claudeville.firstRunHint.worldControls.v1';

const USABLE_VILLAGE_PHASES = new Set([
    VillagePhase.READY_LIVE,
    VillagePhase.READY_EMPTY,
    VillagePhase.READY_NO_PROVIDERS,
    VillagePhase.DEGRADED,
]);

const EMPTY_SURFACE_COPY = Object.freeze({
    [VillagePhase.STARTING]: Object.freeze({
        title: 'OPENING THE VILLAGE',
        copy: 'Preparing the local watchtowers.',
        next: 'The first snapshot has not arrived yet.',
    }),
    [VillagePhase.SYNCING]: Object.freeze({
        title: 'LISTENING FOR LOCAL SESSIONS',
        copy: 'Still syncing with this machine.',
        next: 'Wait here — agents appear when a session is read.',
    }),
    [VillagePhase.READY_NO_PROVIDERS]: Object.freeze({
        title: 'NO PROVIDERS FOUND',
        copy: 'No supported coding CLI is installed on this machine.',
        next: 'Install Claude, Codex, Antigravity, Gemini, OpenCode, or Kimi, then try again.',
    }),
    [VillagePhase.READY_EMPTY]: Object.freeze({
        title: 'PROVIDERS FOUND / NOTHING ACTIVE',
        copy: 'A watchtower is ready, but no coding session is running.',
        next: 'Start a coding CLI session to see agents here.',
        legend: Object.freeze([
            Object.freeze({ label: 'Forge', value: 'Code work' }),
            Object.freeze({ label: 'Archive', value: 'Reading and search' }),
            Object.freeze({ label: 'Harbor', value: 'Commit ships' }),
            Object.freeze({ label: 'Mine', value: 'Token usage' }),
        ]),
    }),
    [VillagePhase.NO_RECORDED_SAMPLES]: Object.freeze({
        title: 'NO RECORDED TRAIL SAMPLES',
        copy: 'The village kept no trails for this day, so there is nothing to retell.',
        next: 'Trails are kept for 24 hours, and only while ClaudeVille is open.',
    }),
    [VillagePhase.DEGRADED]: Object.freeze({
        title: 'A WATCHTOWER IS UNREADABLE',
        copy: 'The village cannot read one or more local session sources.',
        next: 'Try again to re-read local sessions.',
    }),
    [VillagePhase.FAILED]: Object.freeze({
        title: 'THE VILLAGE DID NOT OPEN',
        copy: 'The village shell is still here. A step failed while opening.',
        next: 'Try again to re-run the failed step.',
    }),
});

// XP-6 — the door each empty card offers: a newcomer with no provider can
// visit the simulated village; a recorded day with no trails goes back home.
const EMPTY_SURFACE_DOORS = Object.freeze({
    [VillagePhase.READY_NO_PROVIDERS]: Object.freeze({ text: 'VISIT A SIMULATED VILLAGE', simulated: true }),
    [VillagePhase.NO_RECORDED_SAMPLES]: Object.freeze({ text: 'RETURN TO YOUR VILLAGE', simulated: false }),
});

const BOOT_FAILURE_COPY = Object.freeze({
    'network-failed': 'Could not reach the local village server.',
    'server-error': 'The village server returned an error.',
    'request-failed': 'The village server refused a request.',
    'session-read-failed': 'Could not read local sessions.',
    'providers-failed': 'Could not read installed providers.',
    'assets-failed': 'Village art failed to load.',
    'retold-date-invalid': 'Choose a valid Chronicle date in YYYY-MM-DD format.',
    'retold-read-failed': 'The recorded village history could not be read.',
    'renderer-failed': 'The world renderer failed to open.',
    'aborted': 'Opening the village was interrupted.',
    'boot-failed': 'The village did not finish opening.',
});

export function bootFailureCode(err, fallback = 'boot-failed') {
    if (!err) return fallback;
    if (Object.hasOwn(BOOT_FAILURE_COPY, err.code)) return err.code;
    if (err.name === 'AbortError') return 'aborted';
    const message = String(err.message || '');
    if (/failed to fetch|networkerror|net::/i.test(message)) return 'network-failed';
    if (/HTTP 5\d\d/.test(message)) return 'server-error';
    if (/HTTP 4\d\d/.test(message)) return 'request-failed';
    if (/asset|sprite|yaml/i.test(message)) return 'assets-failed';
    if (/renderer/i.test(message)) return 'renderer-failed';
    return fallback;
}

function bootFailureCopy(code) {
    return BOOT_FAILURE_COPY[code] || BOOT_FAILURE_COPY['boot-failed'];
}

function setTextIfChanged(node, text) {
    if (!node) return;
    const next = text == null ? '' : String(text);
    if (node.textContent !== next) node.textContent = next;
}

function hasFirstRunHintBeenSeen() {
    try {
        return window.localStorage?.getItem(FIRST_RUN_HINT_STORAGE_KEY) === '1';
    } catch {
        return false;
    }
}

function markFirstRunHintSeen() {
    try {
        window.localStorage?.setItem(FIRST_RUN_HINT_STORAGE_KEY, '1');
    } catch {
        // Storage may be disabled; the hint remains dismissible for this page.
    }
}

export function createVillageBootSurfaces({
    getState,
    getWorld,
    getMode,
    switchMode,
    getSimulator,
    isStripProfile,
    isDestroyed,
    isRetrying,
    onRetry,
    onDispatchSnapshot,
    onScheduleRender,
    onRenderRequested,
}) {
    let bootStatusWrap = null;
    let bootStatusEl = null;
    let bootAnnouncementEl = null;
    let bootFailureEl = null;
    let bootActionEl = null;
    let onBootRetry = null;
    let surfacesBound = false;
    let lastSurfaceKey = null;
    let firstRunHintRevealed = false;
    let onFirstRunHintDismiss = null;
    let unpublishFirstRunHint = null;
    const cleanups = [];

    const paintEmptySurface = (root, { titleSel, copySel, nextClass, legendSel, copy, show, useHidden, visibleClass }) => {
        if (!root) return;
        if (!show) {
            if (useHidden && !root.hidden) root.hidden = true;
            if (visibleClass && root.classList.contains(visibleClass)) root.classList.remove(visibleClass);
            return;
        }
        const state = getState?.();
        const phase = state?.phase || VillagePhase.SYNCING;
        if (root.dataset.phase !== phase) root.dataset.phase = phase;
        const quietWorld = root.id === 'worldEmpty' && copy === EMPTY_SURFACE_COPY[VillagePhase.READY_EMPTY];
        const title = root.querySelector(titleSel);
        const body = root.querySelector(copySel);
        let next = root.querySelector(`.${nextClass}`);
        if (!next) {
            next = el('span', { className: nextClass });
            root.appendChild(next);
        }
        setTextIfChanged(title, quietWorld ? 'VILLAGE READY' : copy.title);
        setTextIfChanged(body, quietWorld ? 'Start a coding CLI session to see agents here.' : copy.copy);
        setTextIfChanged(next, copy.next);
        const legend = legendSel ? root.querySelector(legendSel) : null;
        if (legend) {
            const rows = copy.legend || [];
            if (legend._renderedCopy !== copy) {
                legend._renderedCopy = copy;
                legend.replaceChildren(...rows.flatMap(({ label, value }) => {
                    const term = document.createElement('dt');
                    const description = document.createElement('dd');
                    term.textContent = label;
                    description.textContent = value;
                    return [term, description];
                }));
            }
            const hideLegend = rows.length === 0;
            if (legend.hidden !== hideLegend) legend.hidden = hideLegend;
        }
        if (useHidden && root.hidden) root.hidden = false;
        if (visibleClass && !root.classList.contains(visibleClass)) root.classList.add(visibleClass);
        const hints = root.querySelector('.dashboard__empty-hints');
        if (hints) {
            const hideHints = copy !== EMPTY_SURFACE_COPY[VillagePhase.READY_EMPTY];
            if (hints.hidden !== hideHints) hints.hidden = hideHints;
        }
        const doorSpec = EMPTY_SURFACE_DOORS[state?.phase] || null;
        let door = root.querySelector('.empty-door');
        if (!door && doorSpec) {
            door = el('a', { className: 'empty-door' });
            root.appendChild(door);
        }
        if (door) {
            if (doorSpec) {
                setTextIfChanged(door, doorSpec.text);
                const href = villageDoorHref(location.pathname, { simulated: doorSpec.simulated });
                if (door.getAttribute('href') !== href) door.setAttribute('href', href);
                // After TRY AGAIN, which the card adopts once it shows.
                if (root.lastElementChild !== door) root.appendChild(door);
            }
            const hideDoor = !doorSpec;
            if (door.hidden !== hideDoor) door.hidden = hideDoor;
        }
    };

    const syncFirstRunHint = () => {
        if (isStripProfile?.() || isMobileProfile()) return;
        const hint = document.getElementById('firstRunHint');
        if (!hint || firstRunHintRevealed) return;
        if (getMode?.() === 'dashboard') return;
        if (!USABLE_VILLAGE_PHASES.has(getState?.()?.phase)) return;
        if (hasFirstRunHintBeenSeen()) return;
        hint.hidden = false;
        firstRunHintRevealed = true;
        markFirstRunHintSeen();
        unpublishFirstRunHint?.();
        unpublishFirstRunHint = publishReservedRect('first-run-hint', hint, {
            frame: document.getElementById('characterMode'),
        });
    };

    const ensureBootStatus = () => {
        if (bootStatusEl?.isConnected) return;
        // The banner speaks only while no empty-state card does, and it is
        // centred on the world area (the content column), not the viewport.
        const host = document.querySelector('.main__body > .content');
        const state = getState?.() || initialVillageState();
        const wrap = el('div', {
            className: 'boot-status-wrap',
            style: {
                position: host ? 'absolute' : 'fixed',
                top: host ? '16px' : '64px',
                left: '50%',
                transform: 'translateX(-50%)',
                zIndex: '90',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: '8px',
                pointerEvents: 'none',
                maxWidth: '520px',
                textAlign: 'center',
            },
        });
        wrap.id = 'bootStatusWrap';

        const status = el('div', {
            className: 'boot-status',
            text: bootStatusText(state),
        });
        status.id = 'bootStatus';
        status.setAttribute('aria-hidden', 'true');

        const announcement = el('div', {
            className: 'visually-hidden',
            text: bootStatusText(state),
        });
        announcement.id = 'bootStatusAnnouncement';
        announcement.setAttribute('role', 'status');
        announcement.setAttribute('aria-live', 'polite');
        announcement.setAttribute('aria-atomic', 'true');

        const failure = el('div', { className: 'boot-failure' });
        failure.id = 'bootFailureCopy';

        const action = document.createElement('button');
        action.id = 'bootAction';
        action.type = 'button';
        action.className = 'boot-action';
        action.textContent = 'TRY AGAIN';
        action.setAttribute('aria-label', 'Try again');
        Object.assign(action.style, {
            pointerEvents: 'auto',
            cursor: 'pointer',
            display: 'none',
        });
        onBootRetry = () => { onRetry?.(); };
        action.addEventListener('click', onBootRetry);

        wrap.append(status, failure, action);
        (host || document.body).append(wrap);
        document.body.append(announcement);
        // The visible card depends on the mode, so the failure detail and the
        // retry button follow a mode switch.
        cleanups.push(eventBus.on('mode:changed', () => onRenderRequested?.()));
        // U-P3 — a Harbor ledger row shows its fleet in the World.
        cleanups.push(eventBus.on(HARBOR_FOCUS_FLEET_EVENT, () => switchMode?.('character')));
        bootStatusWrap = wrap;
        bootStatusEl = status;
        bootAnnouncementEl = announcement;
        bootFailureEl = failure;
        bootActionEl = action;
        lastSurfaceKey = null;
    };

    const render = () => {
        if (isDestroyed?.()) return;
        const state = getState?.() || initialVillageState();
        const phase = state.phase;
        let status = bootStatusText(state);
        if (state.storage?.chronicle === 'degraded') {
            status = `${status} · CHRONICLE HISTORY UNAVAILABLE`;
        }

        const retryable = isRetryable(state);
        const failureCode = state.failureCode || (phase === VillagePhase.DEGRADED ? state.link?.lastErrorCode : null);
        const copy = EMPTY_SURFACE_COPY[phase] || EMPTY_SURFACE_COPY[VillagePhase.SYNCING];
        const world = getWorld?.();
        const occupied = (state.agentCount || 0) > 0 || (world?.agents?.size || 0) > 0;
        const playingDay = state.retold && phase === VillagePhase.READY_EMPTY;
        const showEmpty = !playingDay && phase !== VillagePhase.READY_LIVE && !occupied;
        const settled = phase === VillagePhase.READY_LIVE
            || phase === VillagePhase.READY_EMPTY
            || phase === VillagePhase.READY_NO_PROVIDERS;
        const mode = getMode?.() || 'character';
        const retrying = Boolean(isRetrying?.());
        const surfaceKey = [
            phase,
            status,
            retryable ? '1' : '0',
            failureCode || '',
            retrying ? '1' : '0',
            showEmpty ? '1' : '0',
            settled ? '1' : '0',
            state.storage?.chronicle || '',
            mode,
            firstRunHintRevealed ? '1' : '0',
        ].join('|');
        if (surfaceKey === lastSurfaceKey) return;
        lastSurfaceKey = surfaceKey;

        setTextIfChanged(bootStatusEl, status);
        setTextIfChanged(bootAnnouncementEl, status);

        if (bootFailureEl) {
            if (phase === VillagePhase.FAILED) {
                setTextIfChanged(bootFailureEl, bootFailureCopy(failureCode));
                bootFailureEl.style.display = '';
            } else {
                bootFailureEl.style.display = 'none';
            }
        }
        if (bootActionEl) {
            bootActionEl.style.display = retryable ? '' : 'none';
            bootActionEl.disabled = retrying;
        }

        // One voice: while an empty-state card is up it carries the words, the
        // failure detail and the retry button; the banner only speaks when no
        // card does (a degraded source behind a populated village, or a
        // degraded chronicle). The live region announces either way.
        const card = showEmpty
            ? document.getElementById(mode === 'dashboard' ? 'dashboardEmpty' : 'worldEmpty')
            : null;
        const tailHost = card || bootStatusWrap;
        if (tailHost) {
            for (const node of [bootFailureEl, bootActionEl]) {
                if (node && node.parentElement !== tailHost) tailHost.append(node);
            }
        }
        if (bootStatusWrap) {
            const hideWrap = Boolean(card) || (settled && state.storage?.chronicle !== 'degraded');
            if (bootStatusWrap.hidden !== hideWrap) bootStatusWrap.hidden = hideWrap;
        }
        paintEmptySurface(document.getElementById('worldEmpty'), {
            titleSel: '.world-empty__title',
            copySel: '.world-empty__copy',
            nextClass: 'world-empty__next',
            legendSel: '.world-empty__legend',
            copy,
            show: showEmpty,
            useHidden: true,
        });
        paintEmptySurface(document.getElementById('dashboardEmpty'), {
            titleSel: '.dashboard__empty-text',
            copySel: '.dashboard__empty-sub',
            nextClass: 'dashboard__empty-next',
            copy,
            show: showEmpty,
            visibleClass: 'dashboard__empty--visible',
        });

        syncFirstRunHint();
    };

    const bindWorldEmptyState = () => {
        if (surfacesBound) return;
        surfacesBound = true;
        const sync = ({ coalesce = false } = {}) => {
            const state = getState?.();
            if (getSimulator?.()?.recorded && state?.source === 'simulator') {
                onDispatchSnapshot?.(getWorld?.()?.agents?.size || 0, { coalesce });
            } else if (coalesce) {
                onScheduleRender?.();
            } else {
                onRenderRequested?.();
            }
        };
        const onRosterChange = () => sync({ coalesce: true });
        cleanups.push(eventBus.on('agent:added', onRosterChange));
        cleanups.push(eventBus.on('agent:removed', onRosterChange));
        sync();
        cleanups.push(eventBus.on('mode:changed', mode => {
            if (mode !== 'dashboard') return;
            const hint = document.getElementById('firstRunHint');
            if (hint && !hint.hidden) onFirstRunHintDismiss?.();
        }));
    };

    const initFirstRunHint = () => {
        if (isStripProfile?.() || isMobileProfile()) return;
        const hint = document.getElementById('firstRunHint');
        const dismiss = document.getElementById('firstRunHintDismiss');
        if (!hint || !dismiss || onFirstRunHintDismiss) return;

        onFirstRunHintDismiss = () => {
            hint.hidden = true;
            unpublishFirstRunHint?.();
            unpublishFirstRunHint = null;
            dismiss.removeEventListener('click', onFirstRunHintDismiss);
            onFirstRunHintDismiss = null;
            markFirstRunHintSeen();
        };
        dismiss.addEventListener('click', onFirstRunHintDismiss);
        // Opening the compass is what the hint asks for: once the controls are
        // open it has done its job. (While a modal, the controls or an agent
        // panel is open, character.css keeps it folded away.)
        const grammar = document.getElementById('worldGrammar');
        if (grammar) {
            const onGrammarToggle = (event) => {
                if (event.newState === 'open' && !hint.hidden) onFirstRunHintDismiss?.();
            };
            grammar.addEventListener('toggle', onGrammarToggle);
            cleanups.push(() => grammar.removeEventListener('toggle', onGrammarToggle));
        }
    };

    const setRetryDisabled = (disabled) => {
        if (bootActionEl) bootActionEl.disabled = Boolean(disabled);
    };

    const dispose = () => {
        const doc = typeof document !== 'undefined' ? document : null;
        new DisposerRegistry('VillageBootSurfaces').add(
            ...cleanups.splice(0),
            () => doc?.getElementById?.('firstRunHintDismiss')?.removeEventListener?.('click', onFirstRunHintDismiss),
            () => unpublishFirstRunHint?.(),
            () => bootActionEl?.removeEventListener?.('click', onBootRetry),
            () => bootFailureEl?.remove?.(),
            () => bootActionEl?.remove?.(),
            () => bootStatusWrap?.remove?.(),
            () => bootAnnouncementEl?.remove?.(),
        ).dispose();
        onFirstRunHintDismiss = null;
        unpublishFirstRunHint = null;
        bootStatusWrap = null;
        bootStatusEl = null;
        bootAnnouncementEl = null;
        bootFailureEl = null;
        bootActionEl = null;
        onBootRetry = null;
        surfacesBound = false;
        lastSurfaceKey = null;
        firstRunHintRevealed = false;
    };

    return {
        ensureBootStatus,
        render,
        bindWorldEmptyState,
        initFirstRunHint,
        setRetryDisabled,
        dispose,
    };
}
