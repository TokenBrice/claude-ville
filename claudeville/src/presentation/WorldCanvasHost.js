import { eventBus } from '../domain/events/DomainEvent.js';
import { DisposerRegistry } from './shared/DisposerRegistry.js';
import { overlayContextAttributes } from './shared/DisplaySettings.js';
import { invalidateRefresh } from './character-mode/FramePacing.js';
import { effectiveCanvasDpr } from './character-mode/CanvasBudget.js';
import { claimGpuCrashReload, clearWebGpuReady, directWebGpuBootArmed } from './character-mode/gpu/WebGpuOutcomeStore.js';
import { paintRevealBands } from './character-mode/RevealBands.js';

// 0.5/0.3 — the World surface never shows a black, stale-pose or pale
// frame. The world canvases stay transparent over `#characterMode` until
// the renderer reports a presented frame (`world:first-frame`), then fade
// in with a compositor-only CSS transition: 360 ms on boot, 220 ms on the
// way back from Dashboard (none under reduced motion). The container
// underneath holds the frame's own colour: before any renderer, the
// opening frame as index.html predicts it (local-clock sky down to the
// opening's horizon, its sea and the island's grass core; character.css);
// from the boot frame on, four stepped bands of that frame's materials,
// seamed on the sea horizon; across a Dashboard trip, eight bands of the
// last World frame (RevealBands). A Dashboard trip keeps the camera pose
// it left with.
export function initWorldReveal({
    getRenderer,
    getTopBar,
    getWorldCanvas,
    paintBands,
}) {
    let root = document.getElementById('characterMode');
    if (!root) return null;
    let active = true;
    let returnPose = null;
    let holdPainted = false;

    const paint = (payload = {}) => {
        if (typeof paintBands === 'function') return paintBands(payload);
        const { bands = null, cell = 1 } = payload;
        return paintRevealBands(root, bands, {
            heightPx: getWorldCanvas?.()?._claudeVilleCssHeight || root?.clientHeight || 0,
            cell,
        });
    };

    const offFirstFrame = eventBus.on('world:first-frame', (payload = {}) => {
        // The bounded readback can finish after a Dashboard trip. Never
        // re-open hidden World canvases with that obsolete activation.
        if (!active || !root) return;
        returnPose = null;
        // A Dashboard hold is this frame's own colour already; anything
        // else (the boot sky, a trip the World never drew for) repaints.
        if (!holdPainted) paint(payload);
        holdPainted = false;
        root.dataset.worldReady = payload.reason === 'return' ? 'return' : 'boot';
    });

    const offMode = eventBus.on('mode:changed', mode => {
        const renderer = getRenderer?.();
        active = mode !== 'dashboard';
        if (mode === 'dashboard') {
            returnPose = renderer?.camera?.capturePose?.() || null;
            // Measured before the renderer suspends its surfaces (its own
            // listener registers after this one). If it cannot draw, the
            // container keeps the bands it already shows.
            const hold = renderer?.captureFrameBands?.(8) || null;
            renderer?.camera?.setPresented?.(false);
            if (root) delete root.dataset.worldReady;
            if (hold) holdPainted = paint(hold);
            return;
        }
        if (!renderer) return;
        renderer.setVisualBeat?.(getTopBar?.()?.audio?.getVisualBeat?.() ?? null);
        renderer.armFirstFrameSignal?.('return');
    });

    return {
        getRoot: () => root,
        consumeReturnPose: () => {
            const pose = returnPose;
            returnPose = null;
            return pose;
        },
        paintBands: (payload = {}) => {
            const { bands = null, cell = 1 } = payload;
            return paintRevealBands(root, bands, {
                heightPx: getWorldCanvas?.()?._claudeVilleCssHeight || root?.clientHeight || 0,
                cell,
            });
        },
        dispose: () => {
            offFirstFrame();
            offMode();
            root = null;
            returnPose = null;
            holdPainted = false;
            active = false;
        },
    };
}

export function initWorldFrameRecovery({ getToast }) {
    let notified = false;
    let notice = null;
    const offError = eventBus.on('world:frame-error', (detail = {}) => {
        if (!detail.paused || !detail.retrying || notified) return;
        notified = true;
        notice = getToast?.()?.show(
            `World ${detail.stage || 'render'} failed: ${detail.message || 'unknown error'}. Retrying automatically.`,
            'warning',
            { dismissMs: null },
        ) || null;
    });
    const offRecovered = eventBus.on('world:frame-recovered', () => {
        notified = false;
        if (notice) getToast?.()?._remove?.(notice);
        notice = null;
    });
    return () => {
        offError();
        offRecovered();
        notified = false;
        notice = null;
    };
}

export function bindWorldCanvasHost({
    getRenderer,
    getModeManager,
    isDestroyed,
    consumeReturnPose,
}) {
    const canvas = document.getElementById('worldCanvas');
    const container = canvas?.parentElement;
    if (!canvas || !container) return null;

    // Resolved on every resize: the renderer replaces #worldFxCanvas (the
    // live WebGL2→WebGPU switch, a WebGPU start failure, a GPU-failure
    // fallback), and a surface captured once would leave the new one at
    // its old CSS box while its backing follows the viewport.
    const canvasSurfaces = () => [
        canvas,
        container.querySelector('#worldFxCanvas'),
        container.querySelector('#worldOverlayCanvas'),
    ].filter(Boolean);

    let resizeHandle = null;
    let dprQuery = null;

    const resize = ({ force = false } = {}) => {
        const w = container.clientWidth;
        const h = container.clientHeight;

        if (w === 0 || h === 0) {
            if (!resizeHandle && getModeManager?.()?.getCurrentMode() !== 'dashboard') {
                resizeHandle = requestAnimationFrame(() => {
                    resizeHandle = null;
                    if (isDestroyed?.()) return;
                    resize();
                });
            }
            return;
        }

        resizeHandle = null;

        const cssWidth = Math.round(w);
        const cssHeight = Math.round(h);
        const dpr = effectiveCanvasDpr(cssWidth, cssHeight, window.devicePixelRatio || 1);
        const newW = Math.round(cssWidth * dpr);
        const newH = Math.round(cssHeight * dpr);
        const surfaces = canvasSurfaces();
        const renderer = getRenderer?.();
        const view = renderer?.gpuWorld?.fxView;
        const fx = surfaces.find(surface => surface.id === 'worldFxCanvas');
        if (fx && !view) {
            fx.style.left = '';
            fx.style.top = '';
        }
        if (
            !force &&
            surfaces.every(surface => (
                surface.width === (surface === fx && view ? view.width : newW) &&
                surface.height === (surface === fx && view ? view.height : newH) &&
                surface._claudeVilleDpr === dpr &&
                surface._claudeVilleCssWidth === cssWidth &&
                surface._claudeVilleCssHeight === cssHeight
            ))
        ) return;
        invalidateRefresh(renderer?._framePacing);
        // 0.3 — the screen-centre world point before the canvases change
        // (the camera still reads the old viewport here). Opening or
        // closing the activity panel must not jump the world sideways.
        const heldCenter = renderer?.camera && canvas._claudeVilleCssWidth > 0
            ? renderer.camera.currentCenterWorld()
            : null;
        for (const surface of surfaces) {
            if (force || surface.width !== newW) surface.width = newW;
            if (force || surface.height !== newH) surface.height = newH;
            surface._claudeVilleDpr = dpr;
            surface._claudeVilleCssWidth = cssWidth;
            surface._claudeVilleCssHeight = cssHeight;
            surface.style.width = `${cssWidth}px`;
            surface.style.height = `${cssHeight}px`;
        }
        // alpha:false — the sky pass paints the full viewport opaquely
        // every frame, so an opaque backing store lets the compositor
        // skip per-frame alpha blending of the whole canvas layer.
        const ctx = canvas.getContext('2d', { alpha: false });
        if (ctx) {
            ctx.imageSmoothingEnabled = false;
            ctx.mozImageSmoothingEnabled = false;
            ctx.webkitImageSmoothingEnabled = false;
        }
        // 10.3 — display-p3 on a P3 screen; the renderer passes the same.
        const overlayCanvas = surfaces.find(surface => surface.id === 'worldOverlayCanvas');
        const overlayCtx = overlayCanvas?.getContext?.('2d', overlayContextAttributes());
        if (overlayCtx) {
            overlayCtx.imageSmoothingEnabled = false;
            overlayCtx.mozImageSmoothingEnabled = false;
            overlayCtx.webkitImageSmoothingEnabled = false;
        }
        renderer?.postFx?.resize?.(newW, newH);
        if (renderer?._resetFxView) renderer._resetFxView(newW, newH);
        else renderer?.gpuWorld?.resize?.(newW, newH);
        if (renderer?.invalidateViewportCaches) {
            renderer.invalidateViewportCaches();
        }
        if (renderer?.camera) {
            const cam = renderer.camera;
            cam.onViewportResize();
            if (heldCenter) cam.holdCenter(heldCenter);
            // 0.5 — the relayout a Dashboard→World switch causes restores
            // the pose the World was left in; it is not a reason to re-frame.
            const returnPose = consumeReturnPose?.() || null;
            if (returnPose) {
                cam.resumeViewPose(returnPose);
            } else if (!cam._userAdjusted && !cam.followTarget && typeof renderer.frameContent === 'function') {
                // Re-frame to the live village on relayout, unless the user has
                // taken manual control of the camera or is following an agent.
                renderer.frameContent();
            }
        }
        // 0.3 — reallocating the canvases cleared them. Draw the frame now,
        // inside the ResizeObserver callback (after layout, before paint), so
        // a cleared backing store never reaches the screen. A World that is
        // suspended, hidden or not yet drawn skips this.
        renderer?.renderNow?.();
    };

    const disposers = new DisposerRegistry('WorldCanvasHost');
    disposers.add(() => {
        if (resizeHandle) {
            cancelAnimationFrame(resizeHandle);
            resizeHandle = null;
        }
    });

    const dispose = () => {
        disposers.dispose();
        resizeHandle = null;
        dprQuery = null;
    };

    try {
        // Use ResizeObserver to detect container size changes (including footer open/close)
        const resizeObserver = new ResizeObserver(() => resize());
        disposers.add(() => resizeObserver.disconnect?.());
        resizeObserver.observe(container);

        // Moving between monitors can leave the CSS and backing sizes unchanged.
        const onWindowResize = () => {
            invalidateRefresh(getRenderer?.()?._framePacing);
            resize();
        };
        const win = window;
        win.addEventListener('resize', onWindowResize);
        disposers.add(() => win?.removeEventListener?.('resize', onWindowResize));

        // A DPR change without a layout change never fires `resize` — dragging
        // the window from a Retina laptop panel to a 1x external display is the
        // common case. Without this the backing store keeps the old ratio and
        // the browser rescales it by a fraction, which shreds pixel text.
        const onDevicePixelRatioChange = () => {
            watchDevicePixelRatio();
            onWindowResize();
        };
        const watchDevicePixelRatio = () => {
            dprQuery?.removeEventListener?.('change', onDevicePixelRatioChange);
            dprQuery = window.matchMedia?.(`(resolution: ${window.devicePixelRatio || 1}dppx)`) || null;
            dprQuery?.addEventListener?.('change', onDevicePixelRatioChange);
        };
        disposers.add(() => {
            dprQuery?.removeEventListener?.('change', onDevicePixelRatioChange);
            dprQuery = null;
        });
        watchDevicePixelRatio();

        // A real 2D context loss (a GPU-process crash) blanks every
        // accelerated canvas in the page, including the module-level sprite,
        // bake and avatar caches no World path rebuilds; the state is
        // server-driven, so the complete recovery is a reload. A second crash
        // within two minutes, or one session storage cannot record, does not
        // reload (`claimGpuCrashReload`: no reload loop): the World rebuilds
        // in place on the Canvas world and the Shift-D backend row says so.
        // A synthetic or GPU-world-only loss
        // keeps the in-place resume. Never cancel the 2D `contextlost`: for a
        // 2D canvas that tells the browser NOT to restore the context.
        let canvasFallback = false;
        const onWorldContextLost = () => {
            canvasFallback = false;
            const renderer = getRenderer?.();
            if (renderer?.ctx?.isContextLost?.() === true) {
                if (claimGpuCrashReload()) {
                    // The unload clears a direct boot's sentinel, so drop the
                    // marker now: the reload must not boot directly again.
                    if (directWebGpuBootArmed()) clearWebGpuReady();
                    window.location.reload();
                    return;
                }
                canvasFallback = true;
            }
            renderer?.pauseBackendRecovery?.();
            renderer?.handleContextLost?.();
        };
        const onWorldContextRestored = () => {
            resize({ force: true });
            getRenderer?.()?.handleContextRestored?.({ canvasFallback });
            canvasFallback = false;
        };
        canvas.addEventListener('contextlost', onWorldContextLost, false);
        disposers.add(() => canvas.removeEventListener?.('contextlost', onWorldContextLost, false));
        canvas.addEventListener('contextrestored', onWorldContextRestored, false);
        disposers.add(() => canvas.removeEventListener?.('contextrestored', onWorldContextRestored, false));

        const onVisibilityChange = () => {
            const renderer = getRenderer?.();
            if (document.visibilityState === 'hidden') {
                renderer?.pauseBackendRecovery?.();
                renderer?.pauseForVisibility?.();
                return;
            }
            resize({ force: false });
            const worldVisible = getModeManager?.()?.getCurrentMode?.() !== 'dashboard';
            renderer?.resumeFromVisibility?.({ active: worldVisible });
        };
        const doc = document;
        doc.addEventListener('visibilitychange', onVisibilityChange);
        disposers.add(() => doc?.removeEventListener?.('visibilitychange', onVisibilityChange));

        resize();
    } catch (error) {
        dispose();
        throw error;
    }

    return {
        resize,
        getCanvas: () => canvas,
        dispose,
    };
}

export function installPerfDebugHelpers({ getRenderer, getClientPerfMetrics }) {
    if (typeof window === 'undefined') return () => {};
    const existing = window.__claudeVillePerf || {};
    const clientHelpers = getClientPerfMetrics?.()?.getDebugHelpers?.() || {};
    const worldHelpers = {
        canvasBudget: () => getRenderer?.()?.getCanvasBudget?.() || null,
        startFrameProfile: () => getRenderer?.()?.startPerformanceProfile?.() || false,
        stopFrameProfile: () => getRenderer?.()?.stopPerformanceProfile?.() || null,
        frameProfile: () => getRenderer?.()?.getPerformanceProfile?.() || null,
        behavior: () => getRenderer?.()?.behaviorTelemetry?.metrics || null,
        ambient: () => getRenderer?.()?.ambientDiagnostics?.() || null,
    };
    const allHelpers = { ...clientHelpers, ...worldHelpers };
    const cameraSet = (pose = {}) => getRenderer?.()?.setCameraPose?.(pose) || false;
    window.__claudeVillePerf = { ...existing, ...allHelpers };
    window.cameraSet = cameraSet;
    return () => {
        if (typeof window === 'undefined') return;
        if (window.cameraSet === cameraSet) delete window.cameraSet;
        for (const [name, fn] of Object.entries(allHelpers)) {
            if (window.__claudeVillePerf?.[name] === fn) delete window.__claudeVillePerf[name];
        }
    };
}
