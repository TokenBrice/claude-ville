import { eventBus } from '../domain/events/DomainEvent.js';
import { attentionQueue } from '../domain/services/SignalLedger.js';
import { shortcutBlocked } from './shared/ShortcutGuard.js';
import { emitAgentSelected } from './shared/AgentSelection.js';
import { installChromeTooltip } from './shared/ChromeTooltip.js';
import { publishReservedBox, publishReservedRect } from './shared/ReservedRects.js';
import { isKeyboardEditTarget } from './dashboard-mode/DashboardKeyboardNavigation.js';

// FREE | AUTO | AMBIENT (9.1 / 4.4): the Auto-camera preference (shared with
// SET and the renderer) and Ambient's standing choice.
const AUTO_CAMERA_STORAGE_KEY = 'cv-auto-camera';
const AMBIENT_STANDING_STORAGE_KEY = 'cv-ambient-standing';

// `A` in the World: urgent agents first, then the leads whose next move is
// yours, oldest first. Several urgent ones are framed together; the next
// presses, like the first one otherwise, select one at a time.
export function frameAttention({
    world,
    modeManager,
    attentionService,
    renderer,
    getStripAttentionId,
    setStripAttentionId,
}) {
    if (modeManager?.getCurrentMode() === 'dashboard') return false;
    const queue = attentionQueue(world);
    if (!renderer || !queue.length) return false;
    if (renderer.stripProfile) {
        // Framing on the strip does not select an agent or open a panel.
        const previous = queue.findIndex(agent => agent.id === getStripAttentionId?.());
        const next = queue[(previous + 1) % queue.length];
        if (!renderer.frameWorldAgent(next.id)) return false;
        setStripAttentionId?.(next.id);
        return true;
    }
    if (renderer.theatreMode) return renderer.frameWorldAgent(queue[0].id);
    const at = queue.findIndex(agent => agent.id === renderer.selectedAgent?.id);
    const director = renderer.cameraDirector;
    if (attentionService.list().length > 1 && at < 0 && !director?.attentionFrame
        && director?.frameAttention(renderer.agentSprites)) return true;
    emitAgentSelected(queue[(at + 1) % queue.length]);
    return true;
}

export function initReadControl({ getRenderer }) {
    const button = document.getElementById('worldRead');
    if (!button) return null;
    let pressed = false;
    const set = on => {
        if (pressed === on) return;
        pressed = on;
        getRenderer?.()?.setReadMode(on);
        button.setAttribute('aria-pressed', String(on));
    };
    const down = event => {
        if (event.type === 'keydown' && ![' ', 'Enter'].includes(event.key)) return;
        if (event.type === 'pointerdown' && event.button !== 0) return;
        event.preventDefault();
        set(true);
    };
    const up = () => set(false);
    const bindings = [
        [button, 'pointerdown', down], [button, 'keydown', down],
        [button, 'keyup', up], [button, 'pointerup', up],
        [button, 'pointerleave', up], [button, 'pointercancel', up],
        [button, 'blur', up], [window, 'pointerup', up], [window, 'blur', up],
    ];
    for (const [target, name, handler] of bindings) target.addEventListener(name, handler);
    const offMode = eventBus.on('mode:changed', up);
    return () => {
        up();
        offMode();
        for (const [target, name, handler] of bindings) target.removeEventListener(name, handler);
    };
}

// 9.1 / 4.4 (M14, M8) — FREE | AUTO | AMBIENT: one segmented control for
// who moves the World camera, exactly one segment pressed. FREE and AUTO
// are the persisted Auto-camera preference (`cv-auto-camera`, also in
// SET); AMBIENT is the explicit broadcast claim (C6), the only way into
// Ambient. Choosing it is a standing choice (`cv-ambient-standing`): it is
// reclaimed once the boot opening glide has settled and on every return
// from Dashboard, and only picking FREE or AUTO clears it. A genuine input
// still revokes the claim at once; AMBIENT then wears the resume pip and
// waits to be asked again (a reload or a Dashboard trip asks again for the
// operator, because the choice stands). Nothing here runs on a timer.
export function initCameraModeControl({ getRenderer }) {
    const group = document.querySelector('.world-dock__camera');
    const ambientButton = document.getElementById('worldAmbient');
    if (!group || !ambientButton) return null;
    const segments = [...group.querySelectorAll('[data-camera-mode]')];
    const ambientTip = ambientButton.dataset.tip;
    const storage = () => { try { return window.localStorage || null; } catch { return null; } };
    const readAuto = () => storage()?.getItem(AUTO_CAMERA_STORAGE_KEY) !== '0';
    const standing = () => storage()?.getItem(AMBIENT_STANDING_STORAGE_KEY) === '1';
    const setStanding = on => {
        try { storage()?.setItem(AMBIENT_STANDING_STORAGE_KEY, on ? '1' : '0'); } catch { /* persistence is optional */ }
    };
    const state = { auto: readAuto(), ambient: false, resume: false };
    let settleHandle = null;
    const render = () => {
        const mode = state.ambient ? 'ambient' : state.auto ? 'auto' : 'free';
        for (const segment of segments) {
            segment.setAttribute('aria-pressed', String(segment.dataset.cameraMode === mode));
        }
        ambientButton.dataset.state = state.ambient ? 'on' : state.resume ? 'resume' : 'off';
        if (state.resume) {
            ambientButton.setAttribute('aria-label', 'Resume Ambient camera');
            ambientButton.dataset.tip = 'Ambient handed the frame back to you · click to resume the broadcast';
        } else {
            ambientButton.removeAttribute('aria-label');
            ambientButton.dataset.tip = ambientTip;
        }
    };
    const claim = () => {
        const director = getRenderer?.()?.cameraDirector;
        if (!director?.setAmbient) return false;
        // `camera:owner` renders the claim; a refused claim changes nothing.
        return director.setAmbient(true);
    };
    const cancelSettle = () => {
        if (settleHandle !== null) cancelAnimationFrame(settleHandle);
        settleHandle = null;
    };
    // Boot: the opening glide is the establishing shot, never cut short.
    // Once it has settled the standing choice claims the frame, unless
    // the operator already took the camera, which is a revocation.
    const claimAfterOpening = () => {
        cancelSettle();
        const camera = getRenderer?.()?.camera;
        const epoch = camera?.inputEpoch;
        const poll = () => {
            settleHandle = null;
            if (getRenderer?.()?.camera !== camera || !standing() || state.ambient) return;
            if (camera?.isDirectorGliding?.()) {
                settleHandle = requestAnimationFrame(poll);
                return;
            }
            if (camera?.inputEpoch !== epoch) {
                state.resume = true;
                render();
                return;
            }
            claim();
        };
        settleHandle = requestAnimationFrame(poll);
    };
    const onClick = event => {
        const mode = event.target.closest('[data-camera-mode]')?.dataset.cameraMode;
        if (!mode) return;
        if (mode === 'ambient') {
            if (!state.ambient && claim()) setStanding(true);
            return;
        }
        // FREE or AUTO is the operator saying "not Ambient": it ends a
        // broadcast and clears the standing choice and its resume pip.
        cancelSettle();
        setStanding(false);
        state.resume = false;
        if (state.ambient) getRenderer?.()?.cameraDirector?.setAmbient?.(false);
        const auto = mode === 'auto';
        if (auto !== state.auto) {
            try { storage()?.setItem(AUTO_CAMERA_STORAGE_KEY, auto ? '1' : '0'); } catch { /* persistence is optional */ }
            eventBus.emit('camera:auto-camera', { enabled: auto });
        }
        render();
    };
    group.addEventListener('click', onClick);
    const unsubscribers = [
        eventBus.on('camera:owner', payload => {
            if (payload?.owner === 'ambient') {
                state.ambient = true;
                state.resume = false;
            } else if (payload?.previous === 'ambient') {
                state.ambient = false;
                state.resume = payload.reason !== 'release';
            } else {
                return;
            }
            render();
        }),
        eventBus.on('camera:auto-camera', payload => {
            state.auto = payload?.enabled !== false;
            render();
        }),
        eventBus.on('mode:changed', mode => {
            if (mode !== 'dashboard') return;
            // The World stops while Dashboard is up; a broadcast cannot run
            // behind a hidden canvas, so the claim is dropped, not parked.
            // The standing choice survives and reclaims on the way back.
            cancelSettle();
            getRenderer?.()?.cameraDirector?.setAmbient?.(false);
            state.ambient = false;
            state.resume = false;
            render();
        }),
        eventBus.on('world:first-frame', (payload = {}) => {
            if (!standing() || state.ambient) return;
            if (payload.reason === 'return') claim();
            else if (payload.reason === 'boot') claimAfterOpening();
        }),
    ];
    render();
    return () => {
        cancelSettle();
        group.removeEventListener('click', onClick);
        for (const off of unsubscribers.splice(0)) off();
    };
}

// 9.1 / 9.4 — the World dock publishes its screen rect for plates,
// moments and director framing (V8), and the chrome's `[data-tip]`
// controls share the one pixel tooltip.
export function initWorldDock() {
    const dock = document.getElementById('worldDock');
    const unpublish = dock
        ? publishReservedRect('world-dock', dock, { frame: document.getElementById('characterMode') })
        : () => {};
    const uninstallTooltip = installChromeTooltip(document);
    return () => {
        unpublish();
        uninstallTooltip();
    };
}

export function bindGlobalKeyboardNavigation({
    getModal,
    getTopBar,
    getSidebar,
    getRenderer,
    isStripProfile,
}) {
    const handler = (event) => {
        if (event.defaultPrevented) return;
        if (event.key === 'Escape') {
            if (getModal?.()?.isOpen()) return;
            const dismissed = getTopBar?.()?.dismissOpenPanel();
            if (!dismissed && shortcutBlocked(event)) return;
            if (dismissed || getSidebar?.()?.clearFilter()) {
                event.preventDefault();
                event.stopImmediatePropagation();
                return;
            }
        }
        if (isKeyboardEditTarget(event.target)) return;
        const searchShortcut = (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey)
            || (event.key.toLowerCase() === 'k'
                && (event.ctrlKey || event.metaKey)
                && !event.altKey);
        const sidebar = getSidebar?.();
        if (searchShortcut && sidebar && !isStripProfile?.()) {
            // UI-11: never behind the modal or a popover (focusing search
            // would un-collapse the sidebar under it), never on a repeat.
            if (shortcutBlocked(event)) return;
            event.preventDefault();
            sidebar.focusSearch();
            return;
        }
        const renderer = getRenderer?.();
        if (event.key === 'Escape' && (renderer?.postcardStudio?.isOpen() || renderer?.focusedSquadIds || renderer?._readLocked)) {
            renderer._handleWorldKeyboardCommand(event);
            if (event.defaultPrevented) event.stopImmediatePropagation();
        }
    };
    window.addEventListener('keydown', handler, { capture: true });
    return {
        handler,
        dispose: () => {
            if (typeof window !== 'undefined') window.removeEventListener?.('keydown', handler, { capture: true });
        },
    };
}

// Recorded git batches are incremental. A rewind must forget even the
// departure tombstones and replay floors before the first batch replays.
export function resetRetoldHarbor(renderer, HarborTraffic) {
    const previous = renderer.harborTraffic;
    if (!previous) return;
    // The simulator resets the current Harbor in its rewind callback.
    // Only a renderer without in-place reset needs a replacement here.
    if (typeof previous.reset !== 'function') {
        previous.dispose();
        const harbor = new HarborTraffic({ sprites: renderer.sprites });
        renderer.harborTraffic = harbor;
        harbor.setMotionScale(previous.motionScale);
        harbor.setTheatreMode(renderer.theatreMode);
        harbor.setWaterMask(renderer.waterTiles, renderer.bridgeTiles);
        harbor.setMetaStore(renderer.chronicleStore);
        harbor.setActiveBannerProbe(() => renderer.chronicleMonuments?._activeBanners || null);
        if (renderer.chronicleMonuments) renderer.chronicleMonuments.harbor = harbor;
    }
    renderer._harborPendingSignature = '';
    renderer._harborFailedPushState = null;
    renderer.villageDirector?.setHarborState?.(null);
    renderer.buildingRenderer?.setHarborStatus?.({ failedPushActive: false, activeWorkingCount: 0 });
    eventBus.emit('harbor:updated', []);
}

export async function mountWorldTools(renderer, {
    getRenderer,
    getWorld,
    getModal,
    getToast,
    getRetoldDay,
    getAgentSimulator,
    isDestroyed,
    ensureStylesheet,
    onResetRetoldHarbor,
}) {
    const frame = document.getElementById('characterMode');
    let studioLoad;
    renderer.togglePostcardStudio = () => {
        if (renderer.postcardStudio) return renderer.postcardStudio.toggle();
        studioLoad ??= Promise.all([import('./shared/PostcardStudio.js'), ensureStylesheet('modal')])
            .then(([{ PostcardStudio }]) => {
                if (getRenderer?.() !== renderer || !renderer._worldModeActive || isDestroyed?.()) return;
                renderer.postcardStudio = new PostcardStudio({
                    container: frame, getRenderer: () => renderer,
                    hasActionNeeded: () => Boolean(getWorld?.().getStats().attention),
                });
                renderer.postcardStudio.open();
            }).catch(() => getToast?.()?.show('Postcard Studio could not open.', 'error'))
            .finally(() => { studioLoad = null; });
        return studioLoad;
    };
    if (renderer._worldModeActive && new URLSearchParams(location.search).get('theatre') === '1') {
        renderer.setTheatreMode(true);
    }
    const day = getRetoldDay?.();
    if (!day) return;
    const [{ RetoldScrubber }, { RETOLD_SCRUBBER_RESERVED_NAME }, { HarborTraffic }] = await Promise.all([
        import('./shared/RetoldScrubber.js'), import('./character-mode/CouncilRibbon.js'),
        import('./character-mode/HarborTraffic.js'), ensureStylesheet('modal'),
    ]);
    if (getRenderer?.() !== renderer || isDestroyed?.()) return;
    const replay = getAgentSimulator?.();
    const clock = replay.replayClock;
    const worldFocus = node => node === document.body || node === renderer.canvas
        || node === renderer.retoldScrubber?._handleEl;
    renderer.retoldScrubber = new RetoldScrubber({
        container: frame, dateKey: day.dateKey, lower: day.lower, upper: day.upper,
        chapters: day.chapters, pins: day.pins, theatreMode: renderer.theatreMode,
        isShortcutBlocked: event => event.defaultPrevented || shortcutBlocked(event)
            || !renderer._worldModeActive || getModal?.()?.isOpen()
            || !worldFocus(document.activeElement) || !worldFocus(event.target || document.activeElement),
        onSeek: ({ progress }) => {
            const elapsed = progress * clock.duration;
            if (elapsed < clock.elapsed) {
                replay.stop();
                (onResetRetoldHarbor || resetRetoldHarbor)(renderer, HarborTraffic);
                replay.start();
            }
            replay.advanceReplay(elapsed - clock.elapsed, false);
            renderer._invalidateIdleFrame();
        },
        onReserveRect: rect => publishReservedBox(RETOLD_SCRUBBER_RESERVED_NAME, rect),
    });
}

// 8.3 — the opening shot. A scenario that authors a camera pose opens on
// the island and settles on that pose (metadata `camera.opening: false`
// keeps a deterministic first frame); otherwise it settles on live work.
// 0.3 — only then may a presented frame report `world:first-frame`.
export function openWorld(renderer, scenarioMetadata = null) {
    if (renderer.stripProfile) {
        renderer.cameraDirector.setAmbient(true);
        return;
    }
    const cameraMeta = scenarioMetadata?.camera || null;
    if (cameraMeta) {
        if (cameraMeta.opening !== false) {
            renderer.playOpeningShot?.({ targetPose: renderer.camera.capturePose() });
        }
    } else if (typeof renderer.frameContent === 'function') {
        renderer.frameContent();
    } else {
        renderer.camera.centerOnMap();
    }
}
