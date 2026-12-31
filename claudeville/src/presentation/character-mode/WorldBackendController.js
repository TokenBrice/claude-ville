import { eventBus } from '../../domain/events/DomainEvent.js';
import { EVENTS } from '../../domain/events/eventNames.js';
import { overlayContextAttributes } from '../shared/DisplaySettings.js';
import { installP3OverlayInks } from './DisplayColor.js';
import { SpriteRenderer } from './SpriteRenderer.js';
import { createPostFx } from './postfx/PostFx.js';
import { createPostFxFeed } from './postfx/PostFxFeed.js';
import { probeWebgl2Raster } from './gpu/WebglProbe.js';
import {
    classifyWebGpuFailure,
    defaultFrontier,
    forcedGpuWorldRendererMode,
    isChromiumBrowser,
    isRecentGpuCrash,
    resolveGpuWorldRendererMode,
    shouldProbeWebGpu,
    webGpuOutcomeSkipsProbe,
} from './gpu/GpuWorldPolicy.js';
import {
    armDirectWebGpuBoot,
    clearDirectWebGpuBoot,
    clearWebGpuOutcome,
    clearWebGpuReady,
    directWebGpuBootArmed,
    gpuCrashReloadAt,
    markWebGpuReady,
    readWebGpuOutcome,
    storeNoWebGpuAdapter,
    webGpuEverReady,
} from './gpu/WebGpuOutcomeStore.js';
import { isMobileProfile, isStripProfile } from '../shared/ProfileMode.js';
import { canvasDpr, resolveFxView } from './CanvasBudget.js';
import { showWorldCanvas } from './WorldFrameRenderer.js';
import { terrainSceneBuild } from './TerrainSceneBuild.js';

// The longest a fallback may go without progress. Progress restarts it, so a
// slow host never loses a WebGL2 world to the wall clock.
const WORLD_FALLBACK_STALL_MS = 5000;

// A device the browser lost (reason 'unknown') is rebuilt after these waits,
// one per loss within the window; the next loss takes WebGL2. A rebuild that
// fails, or never settles, takes it at once.
const DEVICE_REBUILD_BACKOFF_MS = Object.freeze([1000, 4000, 12000]);
const DEVICE_LOSS_WINDOW_MS = 2 * 60 * 1000;
// Only for a rebuild that hangs: a starved host took about 19 s to compile.
const DEVICE_REBUILD_TIMEOUT_MS = 45000;

// WebGPU start, recovery and hand-over waits (ms). `renderer._webGpuTiming`
// (or `prewarmBackend`'s second argument) overrides any of them.
const WEBGPU_TIMING = Object.freeze({
    // A start that fails in passing tries a fresh adapter after each of these.
    startRetryMs: Object.freeze([250, 1000, 3000]),
    // On WebGL2 after a failure: background tries; the last wait repeats.
    reprobeMs: Object.freeze([60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000]),
    // A direct boot waits this long for WebGPU before it mounts WebGL2.
    directBootMs: 4000,
    // A background try that has not settled by then is dropped.
    recoveryTimeoutMs: DEVICE_REBUILD_TIMEOUT_MS,
    // The longest a recovered world waits for the terrain it will upload.
    terrainMs: 2 * 60 * 1000,
    // A replaced WebGL2 world's disposal: never sooner, never later.
    retireMinMs: 1000,
    retireMaxMs: 5000,
});
const RETIRE_AFTER_FRAMES = 3;
// This many WebGPU worlds failing at runtime inside the window end the tries.
const RUNTIME_FAILURE_LIMIT = 3;
const RUNTIME_FAILURE_WINDOW_MS = 30 * 60 * 1000;

const webGpuTiming = renderer => ({ ...WEBGPU_TIMING, ...renderer._webGpuTiming });

// Stage B (webgpu contract §8.1) — the default WebGPU world (module, hardware
// adapter, device, every pipeline) resolves as soon as App loads the renderer
// (`IsometricRenderer.prewarmBackend`, beside the asset fetch),
// so on a warm shader cache it is ready by the mount. One still compiling at
// the mount (a cold cache: the first boot after a WGSL, browser or driver
// change) never delays the first frame: the World mounts WebGL2 and switches
// to WebGPU once it is ready and the reveal is done (`_queueWebGpuSwitch`).
// `?renderer=webgpu` waits for it instead, and so does a direct boot
// (`takesDirectBoot`), for a bounded time.
let earlyWebGpu = null;

// Keep GLSL off the ready WebGPU boot path. The ordinary WebGL mount still
// constructs synchronously after resolveBackend has loaded its factory.
let createGpuWorldRenderer = null;
async function loadWebglRenderer() {
    const module = await import('./gpu/GpuWorldRenderer.js');
    createGpuWorldRenderer = module.createGpuWorldRenderer;
    return createGpuWorldRenderer;
}

// Warm the fallback once per page, after WebGPU can present without it.
let webglPreloadScheduled = false;
function preloadWebglRenderer() {
    webglPreloadScheduled = true;
    const load = () => loadWebglRenderer().catch(() => {});
    if (typeof requestIdleCallback === 'function') requestIdleCallback(load, { timeout: 1000 });
    else setTimeout(load, 0);
}

function canMountWorld(renderer, current, generation) {
    const { _worldModeActive: active = true } = renderer;
    return current && renderer.fxCanvas === current
        && renderer._worldResourceGeneration === generation
        && !renderer._disposed && renderer.running && active
        && !renderer._worldResourcesSuspended && !renderer._contextLost;
}

function worldOnScreen(renderer) {
    return canMountWorld(renderer, renderer.fxCanvas, renderer._worldResourceGeneration)
        && !renderer._visibilityPaused
        && !(typeof document !== 'undefined' && document.visibilityState === 'hidden');
}

const rasterNote = raster => (raster.webgl2 ? (raster.softwareRaster ? 'software' : 'hardware') : 'none');

// A direct boot never probed WebGL2 (`takesDirectBoot`). Probe before the
// first fallback onto it: by default a software rasterizer takes Canvas.
function webglCanStandIn(renderer) {
    const selection = renderer._backendSelection;
    if (!selection || selection.forced) return true;
    if (selection.webglNote === 'not probed') selection.webglNote = rasterNote(probeWebgl2Raster());
    return selection.webglNote !== 'software' && selection.webglNote !== 'none';
}

function replaceWorldSwap(renderer, swap) {
    renderer._worldSwap?.gpuWorld?.dispose?.();
    renderer._worldSwap = swap;
}

// A failed WebGPU startup, slow import or direct show may mount Canvas first.
function queueWebglMount(renderer, note) {
    const current = renderer.fxCanvas;
    const generation = renderer._worldResourceGeneration;
    loadWebglRenderer().then(create => {
        if (!canMountWorld(renderer, current, generation) || renderer.gpuWorld
            || renderer._worldSwap || renderer._backendSessionNote) return;
        const canvas = cloneNativeFx(renderer);
        const next = create({ canvas, enabled: true });
        if (!next?.isActive?.()) {
            next?.dispose?.();
            return;
        }
        // WebGPU's outcome may have changed during the import.
        replaceWorldSwap(renderer, { gpuWorld: next, canvas, previous: null, note: renderer.worldBackendNotes?.webgpu ?? note });
        renderer._invalidateIdleFrame();
    }).catch(error => console.warn('[IsometricRenderer] WebGL2 mount failed:', error));
}

// WebGPU presented a frame in this browser build, now or on an earlier boot.
// The page remembers it even where storage is blocked or the marker dropped.
let webGpuWorkedThisPage = false;
const webGpuWorked = () => webGpuWorkedThisPage || webGpuEverReady();
const webGpuAdapterExpected = () => webGpuWorked() || isRecentGpuCrash(gpuCrashReloadAt());

// FP-9 — the last WebGPU resolution's outcome on this browser build
// (`webGpuOutcomeSkipsProbe`): a found adapter clears it.
function knownNoWebGpuAdapter() {
    return webGpuOutcomeSkipsProbe(readWebGpuOutcome(), {
        ua: globalThis.navigator?.userAgent,
        everReady: webGpuWorked(),
        crashReloadAt: gpuCrashReloadAt(),
    });
}

// Direct boot — where WebGPU presented before, the page skips the WebGL2
// raster probe and the interim WebGL2 world, so its GPU process never holds
// both contexts while the shaders compile. The sentinel stays set until a
// WebGPU frame is on screen, the World falls back or the page unloads; one
// found at the next boot means the page died on the way there, and this
// browser takes the ordinary path until WebGPU presents again.
let directBootArmed = false;
// Holds for this page even where storage refuses to drop the marker.
let directBootRefused = false;

function takesDirectBoot(params) {
    if (!directBootArmed && directWebGpuBootArmed()) {
        directBootRefused = true;
        webGpuWorkedThisPage ||= webGpuEverReady();
        clearWebGpuReady();
        clearDirectWebGpuBoot();
    }
    return !directBootRefused && !forcedGpuWorldRendererMode(params) && params.get('postfx') !== '0'
        && isChromiumBrowser(globalThis.navigator) && Boolean(globalThis.navigator?.gpu)
        && webGpuEverReady();
}

// Without a sentinel a crash would repeat unseen: then boot the usual way. Its
// own unload listener covers the wait before the app holds a renderer.
function beginDirectBoot() {
    if (directBootArmed) return true;
    if (!armDirectWebGpuBoot()) return false;
    directBootArmed = true;
    globalThis.addEventListener?.('pagehide', endDirectBoot);
    return true;
}

function endDirectBoot() {
    if (!directBootArmed) return;
    directBootArmed = false;
    globalThis.removeEventListener?.('pagehide', endDirectBoot);
    clearDirectWebGpuBoot();
}

function wantsWebGpu(params) {
    const softwareRaster = !forcedGpuWorldRendererMode(params) && probeWebgl2Raster().softwareRaster;
    return shouldProbeWebGpu(params, {
        chromium: isChromiumBrowser(globalThis.navigator),
        gpu: Boolean(globalThis.navigator?.gpu),
        softwareRaster,
        knownNoAdapter: knownNoWebGpuAdapter(),
    });
}

// One WebGPU world being prepared. A start that fails in passing is retried
// with a fresh adapter; `releaseWebGpuWorld` ends the retries, and a cancelled
// entry stores no outcome and destroys a device that still arrives.
function resolveWebGpuWorld({ startRetryMs } = WEBGPU_TIMING) {
    const entry = { settled: false, value: null, promise: null, cancelled: false, cancelWait: null };
    entry.promise = prepareWithRetries(entry, startRetryMs).then((prepared) => {
        let value = prepared;
        if (entry.cancelled) {
            prepared.device?.destroy?.();
            value = { available: false, device: null, reason: 'cancelled' };
        } else if (value.available) clearWebGpuOutcome();
        else if (value.reason === 'no-adapter' && !webGpuAdapterExpected()) storeNoWebGpuAdapter();
        entry.settled = true;
        entry.value = value;
        return value;
    });
    return entry;
}

async function prepareWithRetries(entry, delays) {
    for (let attempt = 0; ; attempt++) {
        let value;
        try {
            const module = await import('./gpu/GpuWorldRendererWebGPU.js');
            value = { ...(await module.prepareGpuWorldWebGPU()), create: module.createGpuWorldRendererWebGPU };
        } catch (error) {
            value = { available: false, reason: String(error?.message || error) };
        }
        if (value.available || entry.cancelled || attempt >= delays.length
            || classifyWebGpuFailure(value.reason, { adapterExpected: webGpuAdapterExpected() }) !== 'transient') return value;
        await new Promise((resolve) => {
            const timer = setTimeout(resolve, delays[attempt]);
            entry.cancelWait = () => { clearTimeout(timer); resolve(); };
        });
        entry.cancelWait = null;
        if (entry.cancelled) return value;
    }
}

function releaseWebGpuWorld(entry) {
    if (!entry || entry.cancelled) return;
    entry.cancelled = true;
    clearTimeout(entry.timeoutId);
    entry.cancelWait?.();
    entry.openGate?.();
    entry.promise.then(value => value?.device?.destroy?.());
}

// Recovery — the World is on WebGL2 (or a Canvas world without a crash lock)
// because a WebGPU world failed to start, failed at runtime, or was ready for
// a World that had moved on ('stale'). `renderer._webGpuRecovery`:
//   dueAt     when the next try may start (performance.now ms; null: none)
//   timerId   wakes an idle page at `dueAt`; the loop re-arms a cleared one
//   entry     the try being compiled
//   failed    WebGPU failed since it last presented (the fallback badge)
//   stopped   no further tries on this page
function recoveryOf(renderer) {
    return renderer._webGpuRecovery ||= {
        attempt: 0, dueAt: null, timerId: null, entry: null, failed: false, stopped: false, runtimeFailures: [],
    };
}

function clearRecoveryTimer(renderer) {
    const recovery = renderer._webGpuRecovery;
    if (!recovery) return;
    clearTimeout(recovery.timerId);
    recovery.timerId = null;
}

function cancelRecovery(renderer) {
    const recovery = renderer._webGpuRecovery;
    if (!recovery) return;
    clearRecoveryTimer(renderer);
    recovery.dueAt = null;
    releaseWebGpuWorld(recovery.entry);
    recovery.entry = null;
}

function canReprobe(renderer) {
    return worldOnScreen(renderer)
        && renderer.worldRendererMode !== 'webgpu'
        && !renderer._worldSwap && !renderer._pendingWebGpu && !renderer._fallbackPrep
        && !renderer._firstFrameReason && !renderer._backendSessionNote
        && Boolean(renderer._backendSelection?.recoverable);
}

// Every loop tick (never while hidden or on Dashboard), so a try that came due
// meanwhile starts with the first frame back.
function stepRecovery(renderer, now) {
    const pending = renderer._pendingWebGpu;
    if (pending?.openGate && (pending.generation !== renderer._worldResourceGeneration || terrainLanded(renderer))) pending.openGate();
    const recovery = renderer._webGpuRecovery;
    if (!recovery || recovery.dueAt === null || recovery.timerId !== null || recovery.entry) return;
    if (recovery.dueAt <= now) reprobeWebGpu(renderer);
    else armReprobe(renderer, recovery.dueAt - now);
}

function armReprobe(renderer, delayMs) {
    const recovery = renderer._webGpuRecovery;
    recovery.timerId = setTimeout(() => {
        recovery.timerId = null;
        recovery.dueAt = 0;
        reprobeWebGpu(renderer);
    }, delayMs);
}

// Prepare the whole WebGPU world before `_pendingWebGpu` names it: a pending
// world re-keys the terrain bake, which a failed try would do for nothing.
function reprobeWebGpu(renderer) {
    const recovery = renderer._webGpuRecovery;
    if (recovery.entry || !canReprobe(renderer)) return;
    recovery.dueAt = null;
    const generation = renderer._worldResourceGeneration;
    const timing = webGpuTiming(renderer);
    const entry = recovery.entry = resolveWebGpuWorld(timing);
    const failed = (reason) => {
        renderer._scheduleWebGpuReprobe('startup', reason);
        renderer._noteWorldBackend(`unavailable: ${reason}`);
    };
    entry.timeoutId = setTimeout(() => {
        if (recovery.entry !== entry) return;
        releaseWebGpuWorld(entry);
        recovery.entry = null;
        failed('timed out');
    }, timing.recoveryTimeoutMs);
    entry.promise.then((prepared) => {
        clearTimeout(entry.timeoutId);
        if (recovery.entry !== entry) return; // cancelled: its device is released
        recovery.entry = null;
        if (!prepared.available) failed(prepared.reason);
        else if (generation !== renderer._worldResourceGeneration || !canReprobe(renderer)) {
            prepared.device?.destroy?.();
            renderer._scheduleWebGpuReprobe('stale');
        } else {
            renderer._queueWebGpuSwitch(gateOnTerrain(renderer, prepared));
            renderer._invalidateIdleFrame();
        }
    }).catch(error => console.warn('[IsometricRenderer] WebGPU recovery failed:', error));
}

// Queued, the prepared world re-keys the terrain to its own substrate, which
// bakes off the frame; the switch waits for that bake, so the swap frame only
// uploads it. A World that moved on opens the gate too, and
// `_queueWebGpuSwitch` then drops the device.
function gateOnTerrain(renderer, prepared) {
    const entry = { settled: false, value: prepared, generation: renderer._worldResourceGeneration, note: 'ready (recovered)' };
    entry.promise = new Promise((resolve) => {
        const timer = setTimeout(() => entry.openGate(), webGpuTiming(renderer).terrainMs);
        entry.openGate = () => {
            clearTimeout(timer);
            entry.settled = true;
            entry.openGate = null;
            resolve(prepared);
        };
    });
    return entry;
}

function terrainLanded(renderer) {
    const bounds = renderer._terrainCacheBounds();
    if (!renderer._getTerrainCacheMeta(bounds).singleSurfaceWithinBudget) return true;
    const key = renderer._terrainBakeKey(bounds, 1, renderer._currentSeasonToken());
    if (renderer.terrainCache) return renderer.terrainCacheKey === key;
    // A world that shares WebGL2's substrate (Frontier off) finds its key on
    // the resident stand-in, a WebGL2 texture it cannot read: bake the canvas
    // again, one short slice per frame.
    if (renderer._terrainResident?.key === key) stepResidentRebake(renderer);
    return Boolean(renderer.terrainCache) && renderer.terrainCacheKey === key;
}

// The held bake drops the stand-in. Frames still draw from it until the canvas
// lands; without it they would bake the whole surface in one task.
function stepResidentRebake(renderer) {
    const resident = renderer._terrainResident;
    try {
        terrainSceneBuild._stepHeldTerrainBake.call(renderer);
    } catch (error) {
        // WebGL2 is healthy: give up this try, not the frame loop.
        console.warn('[IsometricRenderer] terrain for the recovered WebGPU world failed:', error);
        releaseWebGpuWorld(renderer._pendingWebGpu);
        renderer._pendingWebGpu = null;
        renderer._scheduleWebGpuReprobe('startup');
        renderer._noteWorldBackend('unavailable: terrain bake failed');
    } finally {
        if (!renderer.terrainCache) renderer._terrainResident = resident;
    }
}

// A WebGL2 world the WebGPU one replaced leaves only after the new world is
// settled on the GPU: RETIRE_AFTER_FRAMES presented frames and the queue
// drained, within the time bounds. Losing a context beside a device's first
// frames is what the GPU process may not survive.
function retireWorld(renderer, world, next) {
    disposeRetiredWorld(renderer);
    const { retireMinMs, retireMaxMs } = webGpuTiming(renderer);
    const retired = { world, next, frames: 0, seen: 0, drained: false, minElapsed: false };
    retired.minTimer = setTimeout(() => {
        retired.minElapsed = true;
        settleRetiredWorld(renderer, retired);
    }, retireMinMs);
    retired.maxTimer = setTimeout(() => {
        if (renderer._retiredWorld === retired) disposeRetiredWorld(renderer);
    }, retireMaxMs);
    renderer._retiredWorld = retired;
}

function settleRetiredWorld(renderer, retired) {
    if (renderer._retiredWorld === retired && retired.drained && retired.minElapsed) disposeRetiredWorld(renderer);
}

function disposeRetiredWorld(renderer) {
    const retired = renderer._retiredWorld;
    if (!retired) return;
    renderer._retiredWorld = null;
    clearTimeout(retired.minTimer);
    clearTimeout(retired.maxTimer);
    retired.world.dispose?.();
}

// `settle(true)` only when the device that took the work finished it and the
// world still runs on it; a rejection or a lost device settles false.
function afterGpuWork(world, settle) {
    const { device } = world;
    const done = device?.queue?.onSubmittedWorkDone?.();
    if (!done) return settle(true);
    done.then(() => settle(world.device === device && Boolean(world.isActive?.())), () => settle(false));
}

function forgetPresentedWorld(renderer) {
    renderer._presentedWebGpuWorld = null;
    renderer._presentedWebGpuPending = null;
}

// After every painted frame: a new submitted WebGPU frame counts toward the
// retired world, and a world's first one, once the GPU finished it, marks this
// browser build ready and ends the direct boot and any recovery. A fence that
// fails, or that a suspend or fallback overtakes, leaves that to a later frame.
function notePresentedWebGpuFrame(renderer) {
    const world = renderer.gpuWorld;
    if (renderer.worldRendererMode !== 'webgpu' || !(world?.frames > 0) || world.lastFrameHeld || world.failure) return;
    if (renderer._presentedWebGpuWorld !== world && renderer._presentedWebGpuPending?.world !== world) {
        const pending = renderer._presentedWebGpuPending = { world };
        afterGpuWork(world, (finished) => {
            if (renderer._presentedWebGpuPending !== pending) return;
            renderer._presentedWebGpuPending = null;
            if (!finished || renderer.gpuWorld !== world) return;
            renderer._presentedWebGpuWorld = world;
            webGpuWorkedThisPage = true;
            markWebGpuReady();
            endDirectBoot();
            if (renderer._webGpuRecovery) renderer._webGpuRecovery.failed = false;
        });
    }
    const retired = renderer._retiredWorld;
    if (retired?.next !== world || world.frames === retired.seen) return;
    retired.seen = world.frames;
    if (++retired.frames !== RETIRE_AFTER_FRAMES) return;
    afterGpuWork(world, (finished) => {
        if (!finished) return; // the deadline disposes it
        retired.drained = true;
        settleRetiredWorld(renderer, retired);
    });
}

function createPreparedWebGpuWorld(renderer, prepared, canvas) {
    let world;
    try {
        world = prepared.create({ canvas, enabled: true, device: prepared.device, adapter: prepared.adapter, pipelines: prepared.pipelines });
        boundDeviceRebuilds(renderer, world);
        return world;
    } finally {
        if (!world) prepared.device?.destroy?.();
    }
}

// The WebGPU world rebuilds a browser-lost device by calling its own
// `_rebuildDevice()` 250 ms after the loss, however often that happens. Pace
// and bound those calls here; `false` makes the world fail (`_fail`), so the
// loop takes WebGL2. Any other rebuild (healthy or already failed) is explicit
// and passes straight through.
function boundDeviceRebuilds(renderer, world) {
    if (typeof world?._rebuildDevice !== 'function') return;
    const rebuild = world._rebuildDevice.bind(world);
    let pending = null;
    world._rebuildDevice = () => {
        if (!isDeviceLost(world)) return rebuild();
        pending ||= rebuildLostDevice(renderer, world, rebuild).finally(() => { pending = null; });
        return pending;
    };
}

function isDeviceLost(world) {
    return Boolean(world?.deviceLost && !world.contextHealthy && !world.failure && !world.disposed);
}

async function rebuildLostDevice(renderer, world, rebuild) {
    const lostAt = world.deviceLost.atMs;
    const losses = (renderer._deviceLosses || []).filter(at => lostAt - at < DEVICE_LOSS_WINDOW_MS);
    renderer._deviceLosses = losses;
    const attempts = DEVICE_REBUILD_BACKOFF_MS.length;
    if (losses.length >= attempts) {
        world.deviceRebuildError = `${attempts} tries in 2 min`;
        return false;
    }
    const delay = DEVICE_REBUILD_BACKOFF_MS[losses.length];
    losses.push(lostAt);
    const attempt = `${losses.length}/${attempts}`;
    const current = () => renderer.gpuWorld === world && !renderer._disposed;
    if (current()) renderer._noteWorldBackend(`device lost; rebuild ${attempt} in ${delay / 1000} s`);
    let timer;
    let rebuilt;
    const cancelled = new Promise(resolve => { world._cancelDeviceRebuild = () => resolve(false); });
    try {
        await Promise.race([
            cancelled,
            new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, lostAt + delay - performance.now())); }),
        ]);
        if (!isDeviceLost(world)) return Boolean(world.contextHealthy && !world.disposed);
        rebuilt = await Promise.race([
            cancelled,
            rebuild(),
            new Promise(resolve => { timer = setTimeout(() => resolve(null), DEVICE_REBUILD_TIMEOUT_MS); }),
        ]);
    } finally {
        clearTimeout(timer);
        world._cancelDeviceRebuild = null;
    }
    if (rebuilt === null) world.deviceRebuildError = 'timed out';
    if (rebuilt && current()) {
        renderer._noteWorldBackend(`ready (device rebuilt, ${attempt})`);
        renderer._lastFrameTime = null;
        renderer._invalidateIdleFrame();
        // The reconfigured canvas is blank: draw before the page presents it.
        // Without its terrain the loop bakes that in slices instead.
        if (renderer.terrainCache) renderer.renderNow();
    }
    return Boolean(rebuilt);
}

// Staged WebGPU fallback recovery runs outside the hot rAF frame so the last
// good frame stays visible on screen, while using a next-task timer instead of
// low-priority `requestIdleCallback` (which can defer up to its 100 ms timeout
// per stage under host or GPU-process contention).
function scheduleFallbackStep(callback) {
    return setTimeout(callback, 0);
}

const FX_SETTLE_MS = 150;

function positionFxCanvas(surface, view = null) {
    if (!surface?.style) return;
    const dpr = canvasDpr(surface);
    surface.style.left = view ? `${-view.padX / dpr}px` : '';
    surface.style.top = view ? `${-view.padY / dpr}px` : '';
    if (view || surface._claudeVilleCssWidth) {
        surface.style.width = `${view ? view.width * view.divisor / dpr : surface._claudeVilleCssWidth}px`;
        surface.style.height = `${view ? view.height * view.divisor / dpr : surface._claudeVilleCssHeight}px`;
    }
}

// Cloning copies a scaled backing and its inline CSS, but no DPR metadata.
// Restore native dimensions before the candidate allocates any GPU targets.
function cloneNativeFx(renderer) {
    const surface = renderer.fxCanvas.cloneNode(false);
    const main = renderer.canvas;
    if (main) {
        if (surface.width !== main.width) surface.width = main.width;
        if (surface.height !== main.height) surface.height = main.height;
        surface._claudeVilleDpr = canvasDpr(main);
        surface._claudeVilleCssWidth = main._claudeVilleCssWidth;
        surface._claudeVilleCssHeight = main._claudeVilleCssHeight;
        positionFxCanvas(surface);
    }
    return surface;
}

function applyFxView(world, surface, view, width, height) {
    world.fxView = view;
    positionFxCanvas(surface, view);
    world.lastFrameReused = false;
    world._frameReuse?.invalidate();
    if (world.width === width && world.height === height && surface?.width === width && surface.height === height) return;
    try {
        world.resize(width, height, { fxChange: true });
    } catch (error) {
        // Follow the same fatal WebGPU / inactive GL rescue as a failed draw.
        if (world._fail) world._fail('resize', error);
        else {
            world.contextHealthy = false;
            console.warn('[WorldBackendController] FX resize failed:', error);
        }
    }
}

export const worldBackendController = {
    _fxScaleEligible() {
        const { camera, gpuWorld: world } = this;
        const dpr = canvasDpr(this.canvas);
        const motion = camera.motionState?.();
        return !this._fxScaleDisabled && !isMobileProfile() && !isStripProfile()
            && (this.worldRendererMode === 'webgpu' || this.worldRendererMode === 'webgl')
            && !world._display && !world._p3 && !this._worldSwap && !this._fallbackPrep
            && !this._webGpuRecovery?.entry && !this._contextLost
            && Number.isInteger(dpr) && dpr >= 1 && Number.isInteger(camera.zoom) && camera.zoom >= 2
            && !camera._touchGesture && !camera.gpuLatchHeld && !camera._gpuLatch?.subPixel
            && (motion?.settled || Boolean(camera._idleDrift && !motion?.moving && !camera.followTarget));
    },

    _resetFxView(width, height) {
        this._fxPose = null;
        if (this.gpuWorld) applyFxView(this.gpuWorld, this.fxCanvas, null, width, height);
        else positionFxCanvas(this.fxCanvas);
    },

    // `?fxScale=duty` leaves the native backing to the GPU-duty controller's
    // `zoomScale` lever; everywhere else an eligible view always scales.
    _fxScaleWanted() {
        return this._fxScaleEligible() && (!this._fxScaleByDuty || this.gpuWorld.dutyState?.zoomScale === true);
    },

    // Only the frame that latched the camera can commit a change. While a
    // candidate renders off-document, leave the previous canvas untouched.
    // Returns 'submit' when only the phase of the FX grid moved: the same
    // backing needs a new frame, but not an exact one.
    _syncFxView(flight, postcard, now = performance.now()) {
        const { camera, canvas, gpuWorld: world } = this;
        const previous = world.fxView ?? null;
        let view = null;
        const eligible = !flight && !postcard && this._fxScaleEligible();
        // Offered to the duty controller only where it owns the scale: the
        // automatic one lands after its dwell, whatever the duty.
        world.fxScaleEligible = Boolean(eligible && this._fxScaleByDuty);
        if (!eligible) {
            this._fxPose = null;
        } else {
            const pose = this._fxPose;
            const { x, y, zoom } = camera;
            // An in-place device/context rebuild also advances the backing
            // generation. Keep the last presented image until its first redraw.
            const generation = world._canvasGeneration;
            if (!pose || pose.world !== world || pose.generation !== generation
                || pose.zoom !== zoom || (!camera._idleDrift && (pose.x !== x || pose.y !== y))) {
                this._fxPose = { world, generation, x, y, zoom, since: now };
            }
            const byDuty = world.dutyState?.zoomScale === true;
            if (byDuty || (!this._fxScaleByDuty && now - this._fxPose.since >= FX_SETTLE_MS)) {
                // Idle drift shares the resting camera's dwell. Keep the live
                // pose for capture and change only the phase of the FX grid.
                this._fxPose.x = x;
                this._fxPose.y = y;
                view = resolveFxView({
                    width: canvas.width, height: canvas.height, dpr: canvasDpr(canvas), zoom,
                    offsetX: camera.renderOffsetGpuX, offsetY: camera.renderOffsetGpuY, eligible: true,
                }, previous);
            }
        }
        if (view === previous) return false;
        applyFxView(world, world.canvas || this.fxCanvas, view, view?.width ?? canvas.width, view?.height ?? canvas.height);
        if (this._fxPose) this._fxPose.generation = world._canvasGeneration;
        return previous && view?.divisor === previous.divisor && view.nativeWidth === previous.nativeWidth
            && view.nativeHeight === previous.nativeHeight ? 'submit' : true;
    },

    initializeWorldBackend(canvas) {
        this.canvas = canvas;
        this.fxCanvas = canvas.parentElement?.querySelector?.('#worldFxCanvas') || null;
        this.overlayCanvas = canvas.parentElement?.querySelector?.('#worldOverlayCanvas') || null;
        // alpha:false matches App.js resize; the sky pass repaints the full
        // viewport opaquely every frame (context attributes are fixed by the
        // first getContext call, so every main-canvas site must agree).
        this.ctx = canvas.getContext('2d', { alpha: false });
        if (!this.ctx) {
            console.warn('[IsometricRenderer] show skipped: failed to get 2d context');
            return false;
        }
        this._resizeAuxiliaryBackingStores(canvas.width, canvas.height);
        if (!this.overlayCtx) {
            console.warn('[IsometricRenderer] show skipped: failed to get overlay 2d context');
            return false;
        }
        // The parity, lifecycle, memory, and reference-hardware gates promote
        // the GPU-resident diorama to the default on a hardware rasterizer; a
        // software one (SwiftShader, llvmpipe) takes the Canvas world.
        // Stage B: a Chromium browser takes WebGPU when `resolveBackend` had
        // its adapter, device and pipelines (still compiling: WebGL2 now, and
        // the switch once ready); Safari and Firefox take WebGL2.
        // `?renderer=canvas` keeps the production fallback, `?renderer=webgl`
        // forces WebGL2 and `?renderer=webgpu` WebGPU (only these skip the
        // probe; an empty or unknown value probes like no parameter), and
        // `?postfx=0` is the allocation-free escape. Any WebGPU failure
        // before or at this synchronous mount lands on WebGL2 first.
        const params = new URLSearchParams(window.location.search);
        this._fxScaleDisabled = params.get('fxScale') === 'native';
        this._fxScaleByDuty = params.get('fxScale') === 'duty';
        const postFxEnabled = params.get('postfx') !== '0';
        const forced = forcedGpuWorldRendererMode(params);
        const chromium = isChromiumBrowser(globalThis.navigator);
        const webgpu = this._resolvedBackend;
        const pendingWebGpu = this._pendingWebGpu;
        const direct = this._directWebGpuBoot === true && webgpu?.available === true;
        this._resolvedBackend = null;
        this._pendingWebGpu = null;
        this._directWebGpuBoot = false;
        let raster = forced || direct ? { webgl2: true, softwareRaster: false } : probeWebgl2Raster();
        const requestedMode = resolveGpuWorldRendererMode(params, {
            ...raster,
            webgpu: webgpu?.available === true,
            webgpuSoftware: webgpu?.isFallbackAdapter === true,
            chromium,
        });
        this.gpuWorld = null;
        let webgpuStartFailed = false;
        if (postFxEnabled && requestedMode === 'webgpu' && this.fxCanvas) {
            const world = createPreparedWebGpuWorld(this, webgpu, this.fxCanvas);
            if (this._disposed) {
                world?.dispose?.();
                releaseWebGpuWorld(pendingWebGpu);
                return false;
            }
            this.gpuWorld = world;
            if (!this.gpuWorld?.isActive?.()) {
                // The canvas already holds a WebGPU context: WebGL2 needs a
                // fresh element in its place.
                console.warn('[IsometricRenderer] WebGPU world failed to start; falling back to WebGL2');
                webgpuStartFailed = true;
                this.gpuWorld?.dispose?.();
                this.gpuWorld = null;
                this._replaceFxCanvas(cloneNativeFx(this));
                if (direct) {
                    endDirectBoot();
                    raster = probeWebgl2Raster();
                }
            }
        } else {
            webgpu?.device?.destroy?.();
        }
        let mountWebglLater = false;
        if (!this.gpuWorld && postFxEnabled && (requestedMode === 'webgl' || requestedMode === 'webgpu') && this.fxCanvas
            && !(direct && (!raster.webgl2 || raster.softwareRaster))) {
            if (createGpuWorldRenderer) this.gpuWorld = createGpuWorldRenderer({ canvas: this.fxCanvas, enabled: true });
            else mountWebglLater = true;
        }
        this.worldRendererMode = this.gpuWorld?.isActive?.() ? (this.gpuWorld.backend || 'webgl') : 'canvas';
        if (this.worldRendererMode !== 'webgpu') endDirectBoot();
        const switchLater = Boolean(pendingWebGpu && postFxEnabled && this.fxCanvas && !forced && !raster.softwareRaster);
        if (pendingWebGpu && !switchLater) releaseWebGpuWorld(pendingWebGpu);
        // §8.1 — one console line naming the backend and why (field reports).
        let webgpuNote = chromium ? 'not requested' : 'not requested (not Chromium)';
        if (chromium && !forced && !raster.softwareRaster && knownNoWebGpuAdapter()) webgpuNote = 'not requested (no adapter on a recent boot)';
        if (webgpuStartFailed) webgpuNote = 'failed to start';
        else if (switchLater) webgpuNote = 'compiling (switches when ready)';
        else if (webgpu) webgpuNote = webgpu.available ? 'ready' : `unavailable: ${webgpu.reason}`;
        if (mountWebglLater) queueWebglMount(this, webgpuNote);
        this._backendSelection = {
            forced,
            postFxEnabled,
            webglNote: forced || (direct && !webgpuStartFailed) ? 'not probed' : rasterNote(raster),
            // Whether a failed WebGPU world may be tried again on this page.
            recoverable: postFxEnabled && !raster.softwareRaster && Boolean(this.fxCanvas && globalThis.navigator?.gpu)
                && (forced ? forced === 'webgpu' : chromium),
        };
        if (webgpuStartFailed) this._scheduleWebGpuReprobe('startup');
        else if (webgpu && !webgpu.available) this._scheduleWebGpuReprobe('startup', webgpu.reason);
        this._noteWorldBackend(webgpuNote);
        if (switchLater) this._queueWebGpuSwitch(pendingWebGpu);
        this._applyDisplayColor();
        // A software rasterizer would run every full-screen pass on the CPU:
        // the plain Canvas world draws its own grade instead.
        this.postFx = (!this.gpuWorld && postFxEnabled && !raster.softwareRaster && this.fxCanvas)
            ? createPostFx({ canvas: this.fxCanvas, enabled: true })
            : null;
        this.postFxFeed = createPostFxFeed();
        this.postFx?.resize?.(canvas.width, canvas.height);
        this.gpuWorld?.resize?.(canvas.width, canvas.height);
        for (const sprite of this.agentSprites.values()) {
            sprite.setGpuWorldEnabled?.(this.gpuWorld?.isActive?.() === true);
        }
        this._postFxCanvasVisible = null;
        this._setPostFxCanvasVisible(
            this.gpuWorld?.isActive?.() === true || this.postFx?.isActive?.() === true,
        );
    },

    disposeWorldBackend() {
        clearTimeout(this._hiddenReleaseTimer);
        this._hiddenReleaseTimer = null;
        showWorldCanvas(this);
        this.postFx?.dispose?.();
        this.postFx = null;
        this.gpuWorld?.dispose?.();
        this._fxPose = null;
        positionFxCanvas(this.fxCanvas);
        this.gpuWorld = null;
        this.worldRendererMode = 'canvas';
        this.worldBackendReason = null;
        this.worldBackendNotes = null;
        this.releaseResolvedBackend();
        endDirectBoot();
        forgetPresentedWorld(this);
        disposeRetiredWorld(this);
        this._cancelFallbackPrep();
        replaceWorldSwap(this, null);
        this.postFxFeed?.dispose?.();
        this.postFxFeed = null;
        this._setPostFxCanvasVisible(false);
    },

    shouldHoldFallbackFrame(now) {
        this._fallBackFromWebGpu();
        stepRecovery(this, now);
        const prep = this._fallbackPrep;
        if (prep) {
            // Frames still run but the step's own task has not: a busy host
            // starved it, so this frame takes the step.
            if (now - prep.progressAt >= WORLD_FALLBACK_STALL_MS) this._stepFallbackPrep({ prep });
            return true;
        }
        // A lost device waiting for its rebuild: the last good frame stays on
        // screen, and the terrain the new device must upload bakes meanwhile.
        // Surfaces cleared since that frame hold nothing; those draw on Canvas.
        if (this.worldRendererMode !== 'webgpu' || !this._surfacesPainted || !isDeviceLost(this.gpuWorld)) return false;
        if (!this.terrainCache) {
            if (this._terrainResident) this.dropTerrainResident();
            terrainSceneBuild._stepHeldTerrainBake.call(this);
        }
        return true;
    },

    releasePrewarmedBackend() {
        if (!earlyWebGpu) return;
        releaseWebGpuWorld(earlyWebGpu.entry);
        earlyWebGpu = null;
        endDirectBoot();
    },

    prewarmBackend(search = globalThis.location?.search || '', timing = null) {
        const key = String(search || '');
        if (earlyWebGpu?.search === key) return true;
        worldBackendController.releasePrewarmedBackend();
        const params = new URLSearchParams(key);
        const direct = takesDirectBoot(params) && beginDirectBoot();
        if (!direct && !wantsWebGpu(params)) return false;
        const entry = resolveWebGpuWorld({ ...WEBGPU_TIMING, ...timing });
        entry.direct = direct;
        earlyWebGpu = { search: key, entry };
        return true;
    },

    async resolveBackend(Renderer, search = window.location.search) {
        this.releaseResolvedBackend();
        if (this._disposed) return null;
        const key = String(search || '');
        Renderer.prewarmBackend(key, this._webGpuTiming);
        const entry = earlyWebGpu?.search === key ? earlyWebGpu.entry : null;
        earlyWebGpu = null;
        const params = new URLSearchParams(key);
        const forced = forcedGpuWorldRendererMode(params);
        this._pendingWebGpu = entry;
        if (entry && forced === 'webgpu') await entry.promise;
        else if (entry?.direct) {
            let timer;
            await Promise.race([
                entry.promise,
                new Promise(resolve => { timer = setTimeout(resolve, webGpuTiming(this).directBootMs); }),
            ]);
            clearTimeout(timer);
            // Late or failed: the ordinary boot from here on. A late or missing
            // adapter also makes the next boot ordinary, until WebGPU presents;
            // this page still knows that it worked here.
            if (this._pendingWebGpu === entry && !entry.value?.available) {
                if (!entry.settled || entry.value.reason === 'no-adapter') {
                    webGpuWorkedThisPage = true;
                    clearWebGpuReady();
                }
                endDirectBoot();
            }
        }
        if (this._pendingWebGpu !== entry) return null;
        if (!createGpuWorldRenderer && params.get('postfx') !== '0' && !entry?.value?.available) {
            const raster = forced ? { webgl2: true } : probeWebgl2Raster();
            if (resolveGpuWorldRendererMode(params, { ...raster, webgpuSoftware: entry?.value?.isFallbackAdapter }) === 'webgl') {
                // A stalled fallback must not hold a ready WebGPU world or
                // prevent Canvas from mounting while both imports are pending.
                let timer;
                try {
                    const loading = loadWebglRenderer();
                    const candidates = [
                        loading,
                        new Promise(resolve => { timer = setTimeout(resolve, WORLD_FALLBACK_STALL_MS); }),
                    ];
                    if (entry) candidates.push(entry.promise.then(value => value.available ? value : loading));
                    await Promise.race(candidates);
                } catch (error) {
                    console.warn('[IsometricRenderer] WebGL2 import failed:', error);
                } finally {
                    clearTimeout(timer);
                }
            }
        }
        if (!entry) return null;
        if (this._pendingWebGpu !== entry) return null;
        if (entry.settled) {
            this._pendingWebGpu = null;
            this._directWebGpuBoot = entry.direct === true && directBootArmed;
            this._resolvedBackend = entry.value;
            return entry.value;
        }
        return { available: false, pending: true, reason: 'compiling' };
    },

    releaseResolvedBackend() {
        this._resolvedBackend?.device?.destroy?.();
        this._resolvedBackend = null;
        this._directWebGpuBoot = false;
        releaseWebGpuWorld(this._pendingWebGpu);
        this._pendingWebGpu = null;
        cancelRecovery(this);
    },

    // The World lost its context or left the screen: no timer runs meanwhile
    // (the loop re-arms a pending one), a try in flight ends and starts over
    // with the next visible frame, and a retired world goes at once.
    pauseBackendRecovery() {
        clearRecoveryTimer(this);
        this._presentedWebGpuPending = null;
        disposeRetiredWorld(this);
        const recovery = this._webGpuRecovery;
        if (!recovery?.entry) return;
        releaseWebGpuWorld(recovery.entry);
        recovery.entry = null;
        this._scheduleWebGpuReprobe('stale');
    },

    // Try WebGPU again later, in place. 'startup' (`failure`: the reason) and
    // 'runtime' back off; 'stale' (a ready world its World had moved on from)
    // runs with the next visible World frame. Returns whether a try is due.
    _scheduleWebGpuReprobe(reason, failure = '') {
        if (this._disposed || this._backendSessionNote || !this._backendSelection?.recoverable) return false;
        const recovery = recoveryOf(this);
        clearRecoveryTimer(this);
        if (recovery.stopped) return false;
        if (reason === 'stale') {
            recovery.dueAt = 0;
            return true;
        }
        const now = performance.now();
        recovery.failed = true;
        recovery.dueAt = null;
        if (reason === 'runtime') {
            recovery.runtimeFailures = recovery.runtimeFailures.filter(at => now - at < RUNTIME_FAILURE_WINDOW_MS);
            if (!recovery.runtimeFailures.length) recovery.attempt = 0;
            recovery.runtimeFailures.push(now);
        }
        recovery.stopped = recovery.runtimeFailures.length >= RUNTIME_FAILURE_LIMIT
            || classifyWebGpuFailure(failure) === 'permanent';
        if (recovery.stopped) return false;
        const { reprobeMs } = webGpuTiming(this);
        const delay = reprobeMs[Math.min(recovery.attempt++, reprobeMs.length - 1)];
        recovery.dueAt = now + delay;
        // Off screen no timer runs: the first frame back arms it (`stepRecovery`).
        if (worldOnScreen(this)) armReprobe(this, delay);
        return true;
    },

    // §8.1 — `worldBackendReason` (Shift-D, diagnostics) and one console line
    // naming the World backend and why, so a field report is diagnosable;
    // `worldBackendNotes` holds the same parts for Shift-D's rows. A session
    // note (`_backendSessionNote`: the GPU-crash Canvas policy) belongs to the
    // selection, not to either backend's outcome.
    _noteWorldBackend(webgpuNote) {
        const { forced = null, postFxEnabled = true, webglNote = 'not probed' } = this._backendSelection || {};
        const selection = `${forced ? `?renderer=${forced}` : 'default'}${postFxEnabled ? '' : ' ?postfx=0'}`;
        const session = this._backendSessionNote || null;
        this.worldBackendNotes = { selection, session, webgpu: String(webgpuNote), webgl2: webglNote };
        this.worldBackendReason = `${selection}${session ? ` (${session})` : ''} · webgpu ${webgpuNote} · webgl2 ${webglNote}`;
        console.info(`[IsometricRenderer] world backend: ${this.worldRendererMode} (${this.worldBackendReason})`);
        const code = backendDegradation(this);
        eventBus.emit(EVENTS.WORLD_BACKEND, { mode: this.worldRendererMode, degraded: code !== null, code });
    },

    // Stage B — the WebGPU world finished compiling after a WebGL2 mount:
    // build it on a fresh fx canvas (off the document) and hand it to the
    // loop, which swaps it in at a frame boundary (`_beginWorldSwap`).
    // Until then WebGL2 bakes the substrate that world will read
    // (`terrainSubstrateRevision`), so the switch keeps the terrain.
    _queueWebGpuSwitch(entry) {
        const current = this.fxCanvas;
        const generation = this._worldResourceGeneration;
        entry.substrateRevision = defaultFrontier(current) ? 1 : 0;
        this._pendingWebGpu = entry;
        return entry.promise.then((prepared) => {
            if (this._pendingWebGpu !== entry) return;
            this._pendingWebGpu = null;
            const available = prepared?.available === true;
            const canPromote = this.worldRendererMode === 'webgl'
                || (this.worldRendererMode === 'canvas' && !this._backendSessionNote);
            if (!available || !canMountWorld(this, current, generation) || !canPromote) {
                prepared?.device?.destroy?.();
                if (this.worldRendererMode === 'webgpu') return;
                if (available) {
                    // The World moved on; WebGPU itself did not fail.
                    this._scheduleWebGpuReprobe('stale');
                    return;
                }
                this._scheduleWebGpuReprobe('startup', prepared?.reason);
                if (this.running) this._noteWorldBackend(`unavailable: ${prepared?.reason || 'unknown'}`);
                return;
            }
            const canvas = cloneNativeFx(this);
            const next = createPreparedWebGpuWorld(this, prepared, canvas);
            if (this._disposed || !next?.isActive?.()) {
                next?.dispose?.();
                if (!this._disposed) {
                    this._scheduleWebGpuReprobe('startup');
                    this._noteWorldBackend('failed to start');
                }
                return;
            }
            replaceWorldSwap(this, { gpuWorld: next, canvas, previous: null, note: entry.note });
            this._invalidateIdleFrame();
        });
    },

    // A healthy WebGL2 frame finishes its reveal first. A failed WebGL2
    // context cannot present that frame, so let the ready WebGPU world try.
    // Keep the current quality and override through either direction.
    // A fallback swap (`_fallBackFromWebGpu`) runs the other way, from a
    // failed (inactive) WebGPU world to a fresh WebGL2 one, and runs on an
    // armed first frame too: that frame's reveal then samples the WebGL2
    // canvas it drew, never a Canvas-world frame of the failed one.
    _beginWorldSwap() {
        const swap = this._worldSwap;
        if (!swap || (!this.gpuWorld && (swap.fallback || this.worldRendererMode !== 'canvas'))) return null;
        if (this._firstFrameReason && !swap.fallback && this.gpuWorld?.isActive?.()) return null;
        disposeRetiredWorld(this);
        swap.previous = this.gpuWorld;
        swap.previousMode = this.worldRendererMode;
        try {
            // A Canvas-only World released its fx canvas to 0x0.
            this._fxPose = null;
            swap.gpuWorld.fxView = null;
            swap.gpuWorld.resize?.(
                this.canvas?.width || swap.previous?.width || this.fxCanvas?.width,
                this.canvas?.height || swap.previous?.height || this.fxCanvas?.height,
            );
            if (swap.gpuWorld.isActive?.() === false) throw new Error('candidate resize failed');
            // Both backends keep the same fall history even if the swap frame is retried.
            if (swap.previous?._rain && swap.gpuWorld._rain) swap.gpuWorld._rain.motion = swap.previous._rain.motion;
            if (swap.previous?._seaState && swap.gpuWorld._seaState) swap.gpuWorld._seaState = swap.previous._seaState;
            const ladder = swap.previous?.qualityLadder?.getState?.();
            if (ladder && swap.gpuWorld.qualityLadder) {
                swap.gpuWorld.qualityLadder.reset(ladder.level);
                if (ladder.override != null) swap.gpuWorld.qualityLadder.setOverride(ladder.override);
            }
            if (swap.previous?.surfaceReliefMode != null) {
                swap.gpuWorld.setSurfaceRelief?.(swap.previous.surfaceReliefMode);
            }
            if (swap.previousMode === 'canvas') {
                for (const sprite of this.agentSprites?.values() || []) sprite.setGpuWorldEnabled?.(true);
            }
            this.gpuWorld = swap.gpuWorld;
            this.worldRendererMode = swap.gpuWorld.backend || 'webgl';
            this._applyDisplayColor();
        } catch (error) {
            this.gpuWorld = swap.previous;
            this.worldRendererMode = swap.previousMode;
            const note = String(error?.message || error);
            if (swap.fallback) {
                // dropToCanvasWorld owns both the failed world and its candidate.
                dropToCanvasWorld(this, swap.fallback + ' · ' + note);
            } else {
                this._worldSwap = null;
                swap.gpuWorld.dispose?.();
                if (swap.previousMode === 'canvas') {
                    for (const sprite of this.agentSprites?.values() || []) sprite.setGpuWorldEnabled?.(false);
                }
                if (swap.gpuWorld.backend === 'webgpu') this._scheduleWebGpuReprobe('startup');
                this._noteWorldBackend('failed to start: ' + note);
            }
            return null;
        }
        this._worldSwap = null;
        return swap;
    },

    _endWorldSwap(swap) {
        const next = swap.gpuWorld;
        if (this.gpuWorld === next && next.isActive?.() && next.frames > 0) {
            // The frame drew on the new canvas in this task: it replaces the
            // old canvas before the page presents, so no frame is skipped.
            this._replaceFxCanvas(swap.canvas);
            this._postFxCanvasVisible = null;
            this._setPostFxCanvasVisible(true);
            if (next.backend === 'webgpu' && swap.previousMode === 'webgl' && swap.previous?.isActive?.()) {
                retireWorld(this, swap.previous, next);
            } else swap.previous?.dispose?.();
            if (swap.previousMode === 'canvas') {
                this.postFx?.dispose?.();
                this.postFx = null;
            }
            if (swap.fallback) {
                endDirectBoot();
                this._scheduleWebGpuReprobe('runtime');
            }
            this._noteWorldBackend(swap.fallback || swap.note || 'ready (switched after compiling)');
            return;
        }
        // Not drawn (a Canvas-required frame, or a failure): this frame's
        // Canvas fallback stands and the previous world resumes (a failed
        // WebGPU one stays inactive, so Canvas draws); a healthy next world
        // retries on the next frame.
        if (this.gpuWorld === next) {
            this.gpuWorld = swap.previous;
            this.worldRendererMode = swap.previousMode || swap.previous?.backend || 'webgl';
            if (swap.previousMode === 'canvas') {
                for (const sprite of this.agentSprites?.values() || []) sprite.setGpuWorldEnabled?.(false);
            }
            this._applyDisplayColor();
        }
        if (next.isActive?.() && this.running && this.gpuWorld === swap.previous) {
            replaceWorldSwap(this, { gpuWorld: next, canvas: swap.canvas, previous: null, fallback: swap.fallback, note: swap.note });
            return;
        }
        next.dispose?.();
        if (!this.running) return;
        if (swap.fallback && this.gpuWorld === swap.previous) dropToCanvasWorld(this, `${swap.fallback} · WebGL2 fallback failed`);
        else if (!swap.fallback) {
            if (next.backend === 'webgpu') this._scheduleWebGpuReprobe('startup');
            this._noteWorldBackend('failed to start');
        }
    },

    // An unrecoverable WebGPU world (its `failure`: a frame exception, a
    // validation or out-of-memory error in its frame scope, a destroyed
    // device, a failed rebuild) swaps in reverse to a fresh WebGL2 world on
    // a cloned fx canvas (without hardware WebGL2, the Canvas world).
    // An asynchronous failure, found at a frame's start, left the last good
    // frame presented: the loop holds it (draws nothing) while idle tasks
    // build the WebGL2 world, re-bake the terrain canvas and draw the swap
    // frame (`_stepFallbackPrep`, through `renderNow`), so no loop frame
    // carries that work and the camera resumes with an ordinary step. A frame
    // exception (`inFrame`) left a broken frame in this task: the fallback
    // resolves now and `_loop` renders that frame again in the same task.
    _fallBackFromWebGpu({ inFrame = false } = {}) {
        const failure = this.gpuWorld?.failure;
        if (!failure || this.worldRendererMode !== 'webgpu' || this._worldSwap || this._fallbackPrep || !this.fxCanvas) return;
        forgetPresentedWorld(this);
        disposeRetiredWorld(this);
        const prep = {
            note: `failed in frame: ${failure.summary}`,
            failed: this.gpuWorld,
            stage: 'build',
            progressAt: performance.now(),
            canvas: null,
            next: null,
            timerId: null,
        };
        this._fallbackPrep = prep;
        try {
            if (inFrame) this._stepFallbackPrep({ now: true });
            else prep.timerId = scheduleFallbackStep(() => {
                prep.timerId = null;
                this._stepFallbackPrep({ prep });
            });
        } catch (error) {
            failFallbackPrep(this, prep, error);
        }
    },

    // One staged task of the pending fallback: build the WebGL2 world; bake
    // the terrain canvas it uploads, one short slice per task; arm the swap and
    // draw it (`renderNow`). A late task still does its work: only a bake that
    // keeps restarting for WORLD_FALLBACK_STALL_MS stops, and the finished
    // WebGL2 world then swaps in and bakes in its own frame.
    // `now` (a frame exception, or `renderNow` drawing during the hold) builds
    // and arms in this task and leaves the bake to the frame about to draw.
    // A World that stopped, left for Dashboard or changed world meanwhile
    // drops the pending fallback; the next frame starts it again.
    _stepFallbackPrep({ now = false, prep = this._fallbackPrep } = {}) {
        if (!prep || prep !== this._fallbackPrep) return;
        if (prep.timerId != null) {
            clearTimeout(prep.timerId);
            prep.timerId = null;
        }
        try {
            if (
                !this.running
                || this._disposed
                || !this._worldModeActive
                || this._worldResourcesSuspended
                || this._contextLost
                || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
                || this.gpuWorld !== prep.failed
            ) {
                this._cancelFallbackPrep();
                return;
            }
            const scheduleNext = () => {
                prep.timerId = scheduleFallbackStep(() => {
                    prep.timerId = null;
                    this._stepFallbackPrep({ prep });
                });
            };
            if (prep.stage === 'load') {
                if (performance.now() - prep.progressAt >= WORLD_FALLBACK_STALL_MS) {
                    throw new Error('WebGL2 module load timed out');
                }
                return;
            }
            if (prep.stage === 'build' && !webglCanStandIn(this)) {
                prep.stage = 'swap'; // no world to build: the Canvas drop below
            } else if (prep.stage === 'build') {
                prep.canvas ||= cloneNativeFx(this);
                if (!createGpuWorldRenderer) {
                    // Start the fetch in the scheduled build task. A cancelled
                    // hold must never publish a late module or resume the loop.
                    prep.stage = 'load';
                    prep.progressAt = performance.now();
                    loadWebglRenderer().then(() => {
                        if (this._fallbackPrep !== prep) return;
                        prep.stage = 'build';
                        this._stepFallbackPrep({ prep });
                    }).catch(error => {
                        if (this._fallbackPrep === prep) failFallbackPrep(this, prep, error);
                    });
                    return;
                }
                prep.next = createGpuWorldRenderer({ canvas: prep.canvas, enabled: true });
                prep.stage = 'bake';
                prep.progressAt = performance.now();
                if (!now) {
                    scheduleNext();
                    return;
                }
            } else if (prep.stage === 'bake' && !now) {
                const { ready, progressed } = terrainSceneBuild._stepHeldTerrainBake.call(this, {
                    substrateRevision: prep.next?.substrateRevision ?? 0,
                });
                const at = performance.now();
                if (progressed) prep.progressAt = at;
                if (ready || at - prep.progressAt >= WORLD_FALLBACK_STALL_MS) prep.stage = 'swap';
                scheduleNext();
                return;
            }
            if (prep.next?.isActive?.()) {
                replaceWorldSwap(this, { gpuWorld: prep.next, canvas: prep.canvas, previous: null, fallback: prep.note });
                this._fallbackPrep = null;
            } else {
                this._cancelFallbackPrep();
                dropToCanvasWorld(this, `${prep.note} · WebGL2 unavailable`);
            }
            this._invalidateIdleFrame();
            if (now) return;
            // A hold is not a motion interval; resume with an ordinary step.
            this._lastFrameTime = null;
            this.renderNow();
        } catch (error) {
            failFallbackPrep(this, prep, error);
        }
    },

    _cancelFallbackPrep() {
        const prep = this._fallbackPrep;
        this._fallbackPrep = null;
        if (prep?.timerId != null) {
            clearTimeout(prep.timerId);
            prep.timerId = null;
        }
        const next = prep?.next;
        if (prep) prep.next = null;
        next?.dispose?.();
    },

    // The World suspends (Dashboard, a context restore, teardown). A WebGPU
    // world still waiting for its swap frame is tried again on the return.
    _clearWorldSwap() {
        const stale = this._worldSwap?.gpuWorld?.backend === 'webgpu';
        replaceWorldSwap(this, null);
        this.pauseBackendRecovery();
        this._pendingWebGpu?.openGate?.();
        if (stale) this._scheduleWebGpuReprobe('stale');
    },

    _dropToCanvasWorld(note) {
        dropToCanvasWorld(this, note);
    },

    // Every #worldFxCanvas replacement goes through here: the new element
    // takes the live one's CSS box and App's resize bookkeeping (a resize
    // since the clone would otherwise leave it at a stale box), and App's
    // resize resolves the surfaces from the DOM, so later resizes reach it.
    _replaceFxCanvas(next) {
        const current = this.fxCanvas;
        if (!current || !next || current === next) return;
        this._fxPose = null;
        next._claudeVilleDpr = current._claudeVilleDpr;
        next._claudeVilleCssWidth = current._claudeVilleCssWidth;
        next._claudeVilleCssHeight = current._claudeVilleCssHeight;
        positionFxCanvas(next);
        current.replaceWith(next);
        this.fxCanvas = next;
    },

    _resizeAuxiliaryBackingStores(width, height) {
        const backingWidth = Math.max(0, Math.round(Number(width) || 0));
        const backingHeight = Math.max(0, Math.round(Number(height) || 0));
        for (const surface of [this.fxCanvas, this.overlayCanvas]) {
            if (!surface) continue;
            if (surface.width !== backingWidth) surface.width = backingWidth;
            if (surface.height !== backingHeight) surface.height = backingHeight;
            surface._claudeVilleDpr = canvasDpr(this.canvas);
            surface._claudeVilleCssWidth = this.canvas?._claudeVilleCssWidth || this.canvas?.clientWidth || 0;
            surface._claudeVilleCssHeight = this.canvas?._claudeVilleCssHeight || this.canvas?.clientHeight || 0;
        }
        // 10.3 — on a P3 screen the overlay is display-p3 from its first
        // getContext (App's resize or here; attributes never change later),
        // and its reserved status and C4 hues draw as their P3 variants.
        this.overlayCtx = this.overlayCanvas?.getContext?.('2d', overlayContextAttributes()) || null;
        if (this.overlayCtx) installP3OverlayInks(this.overlayCtx);
        if (this.overlayCtx) SpriteRenderer.disableSmoothing(this.overlayCtx);
        if (backingWidth > 0 && backingHeight > 0) {
            this.gpuWorld?.resetGpuDuty?.('resize');
            this.postFx?.resize?.(backingWidth, backingHeight);
            this._resetFxView(backingWidth, backingHeight);
        }
    },

    _setPostFxCanvasVisible(active) {
        const visible = Boolean(active);
        if (this._postFxCanvasVisible === visible) return;
        this._postFxCanvasVisible = visible;
        if (this.fxCanvas) this.fxCanvas.style.display = visible ? 'block' : 'none';
    },

    _renderWithFallback(dt, allowTerrainArtifactWait, worldSwap) {
        const deferWebGpuFailureFallback = !worldSwap
            && this.worldRendererMode === 'webgpu'
            && !this._fallbackPrep
            && Boolean(this.fxCanvas);
        let painted;
        try {
            painted = this._render(
                dt,
                allowTerrainArtifactWait,
                deferWebGpuFailureFallback ? { deferWebGpuFailureFallback: true } : null,
            );
        } finally {
            if (worldSwap) this._endWorldSwap(worldSwap);
        }
        // A WebGPU frame that failed mid-render left no presented resident
        // output: resolve its WebGL2 (or Canvas) fallback in this task and
        // render again without deferring Canvas rescue, so even a failing
        // WebGL2 fallback still lands a complete Canvas frame.
        if (painted !== false && !worldSwap && this.worldRendererMode === 'webgpu' && this.gpuWorld?.failure) {
            this._fallBackFromWebGpu({ inFrame: true });
            const fallbackSwap = this._beginWorldSwap();
            if (fallbackSwap) {
                try {
                    painted = this._render(0);
                } finally {
                    this._endWorldSwap(fallbackSwap);
                }
            } else if (this.worldRendererMode === 'canvas') {
                painted = this._render(0);
            } else if (deferWebGpuFailureFallback) {
                painted = this._render(0, false, { forceCanvas: true });
            }
        }
        if (painted !== false) {
            this._surfacesPainted = true;
            notePresentedWebGpuFrame(this);
            if (!webglPreloadScheduled && !createGpuWorldRenderer && this.worldRendererMode === 'webgpu'
                && this.gpuWorld?.frames > 0 && !this.gpuWorld.lastFrameHeld && !this.gpuWorld.failure) {
                preloadWebglRenderer();
            }
        }
        return painted;
    },
};

// Why the running backend stands in for WebGPU (`EVENTS.WORLD_BACKEND`'s
// code), or null: only a WebGPU that worked here before, or was forced, and
// the Canvas lock after a GPU crash. Never a compile, a browser that would not
// run the World on WebGPU (`recoverable`), `?postfx=0`, or a forced WebGL2 or
// Canvas world.
function backendDegradation(renderer) {
    const { forced = null, postFxEnabled = true, recoverable = true } = renderer._backendSelection || {};
    if (!postFxEnabled || !recoverable || (forced && forced !== 'webgpu')) return null;
    if (renderer.worldRendererMode === 'webgpu') return null;
    if (renderer.worldRendererMode === 'canvas' && renderer._backendSessionNote) return 'canvas-crash-lock';
    const recovery = renderer._webGpuRecovery;
    if (!recovery?.failed || !(forced || webGpuWorked())) return null;
    return recovery.stopped ? 'stopped' : 'retrying';
}

function failFallbackPrep(renderer, prep, error) {
    if (prep?.timerId != null) {
        clearTimeout(prep.timerId);
        prep.timerId = null;
    }
    if (renderer._fallbackPrep === prep) renderer._fallbackPrep = null;
    if (renderer._worldSwap?.gpuWorld === prep.next) renderer._worldSwap = null;
    try {
        prep.next?.dispose?.();
    } catch (disposeError) {
        renderer._reportFrameFailure(disposeError, 'fallback-dispose');
    }
    prep.next = null;
    renderer._reportFrameFailure(error, `fallback-${prep.stage}`);
    try {
        dropToCanvasWorld(renderer, `${prep.note} · ${error?.message || error} · Canvas recovery`);
    } catch (recoveryError) {
        renderer._reportFrameFailure(recoveryError, 'fallback-canvas');
    } finally {
        renderer._lastFrameTime = null;
        renderer._invalidateIdleFrame();
        renderer._startLoop();
    }
}

// The Canvas world (no GPU world at all): for the rest of the page after the
// GPU-crash lock, else until a background try brings a failed WebGPU back.
function dropToCanvasWorld(renderer, note) {
    // A covered GPU frame may have hidden the canvas this world now lives on.
    showWorldCanvas(renderer);
    const prep = renderer._fallbackPrep;
    const swap = renderer._worldSwap;
    const previous = renderer.gpuWorld;
    const webGpuFailed = renderer.worldRendererMode === 'webgpu' && Boolean(previous?.failure);
    renderer._fallbackPrep = null;
    if (prep?.timerId != null) {
        clearTimeout(prep.timerId);
        prep.timerId = null;
    }
    renderer._worldSwap = null;
    cancelRecovery(renderer);
    endDirectBoot();
    forgetPresentedWorld(renderer);
    disposeRetiredWorld(renderer);
    renderer._fxPose = null;
    positionFxCanvas(renderer.fxCanvas);
    renderer.gpuWorld = null;
    renderer.worldRendererMode = 'canvas';
    renderer._postFxCanvasVisible = null;
    if (webGpuFailed) renderer._scheduleWebGpuReprobe('runtime');
    try {
        renderer._setPostFxCanvasVisible(false);
        renderer._applyDisplayColor();
        renderer._noteWorldBackend(note);
    } finally {
        try {
            prep?.next?.dispose?.();
        } finally {
            try {
                swap?.gpuWorld?.dispose?.();
            } finally {
                previous?.dispose?.();
            }
        }
    }
}
