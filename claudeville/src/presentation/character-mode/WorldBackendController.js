import { releaseOcclusionFrame } from './DrawablePass.js';
import { releaseWorldFrameCaches } from './WorldFrameRenderer.js';
import { overlayContextAttributes } from '../shared/DisplaySettings.js';
import { installP3OverlayInks } from './DisplayColor.js';
import { AgentSprite } from './AgentSprite.js';
import { SpriteRenderer } from './SpriteRenderer.js';
import { releaseFrameShade } from './RakingLight.js';
import { releaseShadeField } from './ShadeField.js';
import { releaseOuterOcean } from './OuterOcean.js';
import { releaseCanvasWaterLayers } from './CanvasWaterState.js';
import { createPostFx } from './postfx/PostFx.js';
import { createPostFxFeed } from './postfx/PostFxFeed.js';
import { probeWebgl2Raster } from './gpu/WebglProbe.js';
import {
    defaultFrontier,
    forcedGpuWorldRendererMode,
    isChromiumBrowser,
    resolveGpuWorldRendererMode,
    shouldProbeWebGpu,
    webGpuOutcomeSkipsProbe,
} from './gpu/GpuWorldPolicy.js';
import { releasePoolReceiverMask } from './CanvasPoolMask.js';
import { releaseEmitterCutsBacking } from './EmitterCuts.js';
import { canvasDpr, releaseCanvasBackingStore, releaseCanvasMap } from './CanvasBudget.js';
import { terrainSceneBuild } from './TerrainSceneBuild.js';

// Keep the field through a quick return so midday shade is already in the first frame.
const SHADE_SUSPEND_GRACE_MS = 2000;

// A tab switch keeps the World's caches (the terrain above all: a re-bake can
// take seconds); only a tab hidden this long gives them back.
const HIDDEN_RELEASE_GRACE_MS = 5 * 60 * 1000;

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

// Stage B (webgpu contract §8.1) — the default WebGPU world (module, hardware
// adapter, device, every pipeline) resolves as soon as App loads the renderer
// (`IsometricRenderer.prewarmBackend`, beside the asset fetch),
// so on a warm shader cache it is ready by the mount. One still compiling at
// the mount (a cold cache: the first boot after a WGSL, browser or driver
// change) never delays the first frame: the World mounts WebGL2 and switches
// to WebGPU once it is ready and the reveal is done (`_queueWebGpuSwitch`).
// `?renderer=webgpu` waits for it instead.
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
        const canvas = current.cloneNode(false);
        const next = create({ canvas, enabled: true });
        if (!next?.isActive?.()) {
            next?.dispose?.();
            return;
        }
        replaceWorldSwap(renderer, { gpuWorld: next, canvas, previous: null, note });
        renderer._invalidateIdleFrame();
    }).catch(error => console.warn('[IsometricRenderer] WebGL2 mount failed:', error));
}

// FP-9 — the last WebGPU resolution's outcome on this browser build
// (`webGpuOutcomeSkipsProbe`): a found adapter clears it.
const WEBGPU_OUTCOME_KEY = 'cv-webgpu-outcome';
function knownNoWebGpuAdapter() {
    try {
        const record = JSON.parse(globalThis.localStorage?.getItem(WEBGPU_OUTCOME_KEY) || 'null');
        return webGpuOutcomeSkipsProbe(record, { userAgent: globalThis.navigator?.userAgent });
    } catch (_) {
        return false;
    }
}
function storeWebGpuOutcome(value) {
    try {
        if (value?.available) globalThis.localStorage?.removeItem(WEBGPU_OUTCOME_KEY);
        else if (value?.reason === 'no-adapter') {
            globalThis.localStorage?.setItem(WEBGPU_OUTCOME_KEY, JSON.stringify({ webgpu: 'no-adapter', ua: String(globalThis.navigator?.userAgent || ''), at: Date.now() }));
        }
    } catch (_) { /* storage unavailable */ }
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

function resolveWebGpuWorld() {
    const entry = { settled: false, value: null, promise: null };
    entry.promise = import('./gpu/GpuWorldRendererWebGPU.js')
        .then(async module => ({ ...(await module.prepareGpuWorldWebGPU()), create: module.createGpuWorldRendererWebGPU }))
        .catch(error => ({ available: false, reason: String(error?.message || error) }))
        .then((value) => {
            entry.settled = true;
            entry.value = value;
            storeWebGpuOutcome(value);
            return value;
        });
    return entry;
}

function releaseWebGpuWorld(entry) {
    entry?.promise.then(value => value?.device?.destroy?.());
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

export const worldBackendController = {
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
        const postFxEnabled = params.get('postfx') !== '0';
        const forced = forcedGpuWorldRendererMode(params);
        const chromium = isChromiumBrowser(globalThis.navigator);
        const webgpu = this._resolvedBackend;
        const pendingWebGpu = this._pendingWebGpu;
        this._resolvedBackend = null;
        this._pendingWebGpu = null;
        const raster = forced ? { webgl2: true, softwareRaster: false } : probeWebgl2Raster();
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
                this._replaceFxCanvas(this.fxCanvas.cloneNode(false));
            }
        } else {
            webgpu?.device?.destroy?.();
        }
        if (!this.gpuWorld && postFxEnabled && (requestedMode === 'webgl' || requestedMode === 'webgpu') && this.fxCanvas) {
            if (createGpuWorldRenderer) this.gpuWorld = createGpuWorldRenderer({ canvas: this.fxCanvas, enabled: true });
            else queueWebglMount(this, webgpuStartFailed ? 'failed to start' : 'not requested');
        }
        this.worldRendererMode = this.gpuWorld?.isActive?.() ? (this.gpuWorld.backend || 'webgl') : 'canvas';
        const switchLater = Boolean(pendingWebGpu && postFxEnabled && this.fxCanvas && !forced && !raster.softwareRaster);
        if (pendingWebGpu && !switchLater) releaseWebGpuWorld(pendingWebGpu);
        // §8.1 — one console line naming the backend and why (field reports).
        let webgpuNote = chromium ? 'not requested' : 'not requested (not Chromium)';
        if (chromium && !forced && !raster.softwareRaster && knownNoWebGpuAdapter()) webgpuNote = 'not requested (no adapter on a recent boot)';
        if (webgpuStartFailed) webgpuNote = 'failed to start';
        else if (switchLater) webgpuNote = 'compiling (switches when ready)';
        else if (webgpu) webgpuNote = webgpu.available ? 'ready' : `unavailable: ${webgpu.reason}`;
        this._backendSelection = {
            forced,
            postFxEnabled,
            webglNote: forced ? 'not probed' : (raster.webgl2 ? (raster.softwareRaster ? 'software' : 'hardware') : 'none'),
        };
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
        cancelHiddenRelease(this);
        this.postFx?.dispose?.();
        this.postFx = null;
        this.gpuWorld?.dispose?.();
        this.gpuWorld = null;
        this.worldRendererMode = 'canvas';
        this.worldBackendReason = null;
        this.worldBackendNotes = null;
        this.releaseResolvedBackend();
        this._cancelFallbackPrep();
        replaceWorldSwap(this, null);
        this.postFxFeed?.dispose?.();
        this.postFxFeed = null;
        this._setPostFxCanvasVisible(false);
    },

    shouldHoldFallbackFrame(now) {
        this._fallBackFromWebGpu();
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
        releaseWebGpuWorld(earlyWebGpu?.entry);
        earlyWebGpu = null;
    },

    prewarmBackend(search = globalThis.location?.search || '') {
        const key = String(search || '');
        if (earlyWebGpu?.search === key) return true;
        worldBackendController.releasePrewarmedBackend();
        if (!wantsWebGpu(new URLSearchParams(key))) return false;
        earlyWebGpu = { search: key, entry: resolveWebGpuWorld() };
        return true;
    },

    async resolveBackend(Renderer, search = window.location.search) {
        this.releaseResolvedBackend();
        if (this._disposed) return null;
        const key = String(search || '');
        Renderer.prewarmBackend(key);
        const entry = earlyWebGpu?.search === key ? earlyWebGpu.entry : null;
        earlyWebGpu = null;
        const params = new URLSearchParams(key);
        const forced = forcedGpuWorldRendererMode(params);
        this._pendingWebGpu = entry;
        if (entry && forced === 'webgpu') await entry.promise;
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
            this._resolvedBackend = entry.value;
            return entry.value;
        }
        return { available: false, pending: true, reason: 'compiling' };
    },

    releaseResolvedBackend() {
        this._resolvedBackend?.device?.destroy?.();
        this._resolvedBackend = null;
        releaseWebGpuWorld(this._pendingWebGpu);
        this._pendingWebGpu = null;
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
            const canPromote = this.worldRendererMode === 'webgl'
                || (this.worldRendererMode === 'canvas' && !this._backendSessionNote);
            if (!prepared?.available || !canMountWorld(this, current, generation) || !canPromote) {
                prepared?.device?.destroy?.();
                if (this.running && this.worldRendererMode === 'webgl') this._noteWorldBackend(`unavailable: ${prepared?.reason || 'renderer changed'}`);
                return;
            }
            const canvas = current.cloneNode(false);
            const next = createPreparedWebGpuWorld(this, prepared, canvas);
            if (this._disposed || !next?.isActive?.()) {
                next?.dispose?.();
                if (!this._disposed) this._noteWorldBackend('failed to start');
                return;
            }
            replaceWorldSwap(this, { gpuWorld: next, canvas, previous: null });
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
        swap.previous = this.gpuWorld;
        swap.previousMode = this.worldRendererMode;
        try {
            swap.gpuWorld.resize?.(swap.previous?.width ?? this.fxCanvas.width, swap.previous?.height ?? this.fxCanvas.height);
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
            swap.previous?.dispose?.();
            if (swap.previousMode === 'canvas') {
                this.postFx?.dispose?.();
                this.postFx = null;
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
        else if (!swap.fallback) this._noteWorldBackend('failed to start');
    },

    // An unrecoverable WebGPU world (its `failure`: a frame exception, a
    // validation or out-of-memory error in its frame scope, a destroyed
    // device, a failed rebuild) swaps in reverse to a fresh WebGL2 world on
    // a cloned fx canvas (without WebGL2, the Canvas world for the session).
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
            if (prep.stage === 'build') {
                prep.canvas ||= this.fxCanvas.cloneNode(false);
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

    // Every #worldFxCanvas replacement goes through here: the new element
    // takes the live one's CSS box and App's resize bookkeeping (a resize
    // since the clone would otherwise leave it at a stale box), and App's
    // resize resolves the surfaces from the DOM, so later resizes reach it.
    _replaceFxCanvas(next) {
        const current = this.fxCanvas;
        if (!current || !next || current === next) return;
        next.style.width = current.style.width;
        next.style.height = current.style.height;
        next._claudeVilleDpr = current._claudeVilleDpr;
        next._claudeVilleCssWidth = current._claudeVilleCssWidth;
        next._claudeVilleCssHeight = current._claudeVilleCssHeight;
        current.replaceWith(next);
        this.fxCanvas = next;
    },

    pauseForVisibility() {
        this._visibilityPaused = true;
        this._worldResourceGeneration++;
        this._stopLoop();
        if (this._worldResourcesSuspended) this.assets?.suspend?.();
        this.trailRenderer?.pause?.();
        // Nothing costly on hand (Dashboard, or no terrain yet): no grace.
        if (!this.terrainCache && !this._terrainResident && !this._terrainRestage && !this._shadeFieldState) {
            this.releaseVolatileCaches();
            return;
        }
        this._hiddenReleaseTimer ??= setTimeout(() => {
            this._hiddenReleaseTimer = null;
            if (this._visibilityPaused && !this._disposed) this.releaseVolatileCaches();
        }, HIDDEN_RELEASE_GRACE_MS);
    },

    resumeFromVisibility({ active = true } = {}) {
        cancelHiddenRelease(this);
        this._visibilityPaused = false;
        this._worldModeActive = Boolean(active);
        this._lastFrameTime = performance.now();
        if (this._worldModeActive) {
            void this._beginWorldModeResume();
        } else {
            this._worldResourceGeneration++;
            this._stopLoop();
            this._suspendWorldModeResources();
        }
    },

    // A lost 2D World context. App reloads the page on a real GPU-process
    // crash (it blanks every accelerated canvas, module caches included);
    // this in-place path serves a crash App may not reload for
    // (`canvasFallback`: a second one within its window, which also drops the
    // GPU world for the Canvas world) and a synthetic loss. The loss only
    // stops the loop (resizing a DOM canvas to zero here would stop the
    // browser restoring it); the restore runs a Dashboard trip: drop every
    // World resource, rebuild them all.
    handleContextLost() {
        this._contextLost = true;
        this._surfacesPainted = false;
        this._worldResourceGeneration++;
        this._stopLoop();
        this.releaseVolatileCaches();
    },

    handleContextRestored({ canvasFallback = false } = {}) {
        this._contextLost = false;
        this._resumeFrameFailures();
        this._lastFrameTime = performance.now();
        if (canvasFallback) {
            // Canvas can still be waiting for WebGPU when WebGL2 failed to
            // start. Cancel the compile or drop its already queued world.
            this._backendSessionNote = 'GPU process crashed twice in 2 min: Canvas world, no reload';
            this.releaseResolvedBackend();
            dropToCanvasWorld(this, this.worldBackendNotes?.webgpu ?? 'not probed');
        }
        if (!this._worldModeActive) return Promise.resolve(false);
        this._suspendWorldModeResources({ keepSurfaces: true });
        return this._beginWorldModeResume();
    },

    releaseVolatileCaches({ deferShade = false } = {}) {
        cancelHiddenRelease(this);
        if (deferShade && this._shadeFieldState?.ready) {
            this._shadeReleaseTimer ??= setTimeout(() => releaseWorldShade(this), SHADE_SUSPEND_GRACE_MS);
        } else {
            releaseWorldShade(this);
        }
        this._releaseTerrainArtifactWork();
        for (const pass of this._terrainBakePasses || []) pass.release?.();
        for (const entry of this._wallPaintCache?.values?.() || []) {
            releaseCanvasBackingStore(entry?.albedo);
            releaseCanvasBackingStore(entry?.surface);
        }
        this._wallPaintCache?.clear?.();
        releaseCanvasBackingStore(this.terrainCache);
        this.terrainCache = null;
        this._terrainResident = null;
        this.terrainCacheKey = '';
        this._cancelTerrainRestage();
        this.terrainCacheBounds = null;
        this.terrainCacheMeta = null;
        releaseCanvasBackingStore(this.atmosphereVignetteCache);
        this.atmosphereVignetteCache = null;
        this.atmosphereVignetteCacheKey = '';
        releaseCanvasBackingStore(this._fastVignetteStamp);
        this._fastVignetteStamp = null;
        this._fastVignetteStampKey = '';
        releaseCanvasBackingStore(this._poolLayer);
        releaseCanvasBackingStore(this._poolShadeLayer);
        this._poolLayer = null;
        this._poolShadeLayer = null;
        this._poolLayerRect = null;
        releasePoolReceiverMask(this);
        releaseEmitterCutsBacking(this);
        releaseCanvasWaterLayers(this._canvasWater);
        releaseOuterOcean(this);
        releaseCanvasMap(this.lightGradientCache);
        this.lightFadeColorCache?.clear?.();
        this.lightColorRgbCache?.clear?.();
        releaseOcclusionFrame(this.sprites);
        releaseWorldFrameCaches(this);
        this._thoughtCrowns?.clear();
        this._attentionState = this._attentionLayout = null;
        if (this.skyRenderer?.dispose) this.skyRenderer.dispose();
        else this.skyRenderer?.releaseCache?.();
        this.propWinter?.release?.();
        this.buildingRenderer?.roofWeather?.release?.();
        (this.coastBake ?? this._coastBake)?.release?.();
        this.wildlifeRenderer?.releaseCache?.();
        this.trailRenderer?.pause?.();
        this.weatherRenderer?.dispose?.();
        // The water mask is a viewport-sized volatile surface like the rest of
        // this list; `fillWater` rebuilds it on the next frame. Without this it
        // survived context loss, which the lifecycle smoke reports as leaked
        // volatile pixels.
        this.postFxFeed?.dispose?.();
        releaseCanvasBackingStore(this._semanticGroundCanvas);
        this._semanticGroundCanvas = null;
        this._semanticGroundKey = null;
        // 0.2 — the ground-cue stamp atlas (and the pooled records that point
        // at it) rebuilds from the first painted cue after release.
        releaseCanvasBackingStore(this._groundCueRecorder?.atlas?.canvas);
        this._groundCueRecorder = null;
        this._groundCueRecords = null;
        releaseCanvasBackingStore(this._gpuAgentFrameAtlas);
        this._gpuAgentFrameAtlas = null;
        releaseCanvasBackingStore(this._gpuAgentMaterialAtlas);
        this._gpuAgentMaterialAtlas = null;
        releaseCanvasBackingStore(this._gpuAgentEmissiveAtlas);
        this._gpuAgentEmissiveAtlas = null;
        this._gpuAgentMaterialAtlasState = null;
        this._gpuAgentEmissiveAtlasState = null;
        this._gpuAgentAlbedoTextureUpdates = [];
        this._gpuAgentMaterialTextureUpdates = [];
        this._gpuAgentEmissiveTextureUpdates = [];
        this._gpuAgentFrameAtlasSignature = '';
        this._gpuAgentFrameAtlasRevision = 0;
        this._gpuAgentAtlasSlots?.clear?.();
        this._gpuAgentAtlasFreeSlots = null;
        this._gpuAgentAtlasFrameKeys?.clear?.();
        this._gpuAgentAtlasPoses?.clear?.();
        this._gpuAgentAtlasNextSlot = 0;
        this._gpuAgentAtlasRosterSignature = '';
        this._gpuAgentAtlasUpdatedAt = 0;
        for (const entry of this._gpuPackedMaterialSidecars?.values?.() || []) {
            releaseCanvasBackingStore(entry?.canvas);
        }
        this._gpuPackedMaterialSidecars?.clear?.();
        releaseCanvasBackingStore(this._gpuTerrainMaterialSidecar?.canvas);
        this._gpuTerrainMaterialSidecar = null;
    },

    // `keepSurfaces` (a context restore): the viewport canvases stay sized, so
    // the page's loading bands show through the cleared surfaces while the
    // resources rebuild, never a black 0x0 opaque canvas.
    _suspendWorldModeResources({ keepSurfaces = false, deferShade = false } = {}) {
        this._cancelFrameFailureRecovery();
        this._cancelFallbackPrep();
        replaceWorldSwap(this, null);
        // Always forward suspension so an in-flight decoded-asset reload is
        // aborted even when the renderer already released its own surfaces.
        this.assets?.suspend?.();
        if (this._worldResourcesSuspended) return;
        this.releaseVolatileCaches({ deferShade });
        for (const sprite of this.agentSprites.values()) sprite?.releaseRenderResources?.();
        AgentSprite.releaseSharedCaches?.();
        this.compositor?.releaseCache?.();
        this.foliageRenderer?.releaseCache?.();
        this.councilRibbon?.releaseCache?.();
        this._atmosphereEffectSpriteCache.clear();
        const staticSprites = new Set(
            this._staticPropDrawables.map(drawable => drawable?.payload?.sprite).filter(Boolean),
        );
        for (const sprite of staticSprites) sprite.releaseCache?.();
        this.postFxFeed?.dispose?.();
        this.postFx?.suspend?.();
        this.gpuWorld?.suspend?.();
        this._surfacesPainted = false;
        if (!keepSurfaces) {
            releaseCanvasBackingStore(this.fxCanvas);
            releaseCanvasBackingStore(this.canvas);
            // The UI surface is as volatile as the world backing store; keeping it
            // alive in Dashboard mode would retain a full-screen alpha canvas.
            releaseCanvasBackingStore(this.overlayCanvas);
        }
        this._worldResourcesSuspended = true;
    },

    _beginWorldModeResume() {
        if (
            this._disposed
            || !this.running
            || !this._worldModeActive
            || this._contextLost
            || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
        ) return Promise.resolve(false);

        clearTimeout(this._shadeReleaseTimer);
        this._shadeReleaseTimer = null;
        const generation = this._worldResourceGeneration;
        if (this._worldResumePromise && this._worldResumeGeneration === generation) {
            return this._worldResumePromise;
        }
        if (this._worldResourcesSuspended) this._stopLoop();
        const operation = Promise.resolve()
            .then(() => this._resumeWorldModeResources(generation))
            .then((ready) => {
                if (
                    !ready
                    || this._disposed
                    || !this.running
                    || !this._worldModeActive
                    || generation !== this._worldResourceGeneration
                    || this._contextLost
                    || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
                ) return false;
                this._resumeFrameFailures();
                if (this._worldSpritesDirty) this._reconcileSpritesWithWorld();
                this.invalidateViewportCaches();
                this._startLoop();
                return this.frameId !== null;
            })
            .catch((err) => {
                if (
                    !this._disposed
                    && this._worldModeActive
                    && generation === this._worldResourceGeneration
                ) {
                    this._worldResumeFailures++;
                    console.error('[IsometricRenderer] World asset resume failed:', err);
                }
                return false;
            });
        const wrapped = operation.finally(() => {
            if (this._worldResumePromise === wrapped) {
                this._worldResumePromise = null;
                this._worldResumeGeneration = null;
            }
            if (generation === this._worldResourceGeneration && this.frameId === null) {
                this._startLoop();
            }
        });
        this._worldResumePromise = wrapped;
        this._worldResumeGeneration = generation;
        return wrapped;
    },

    async _resumeWorldModeResources(generation = this._worldResourceGeneration) {
        if (this._disposed || !this.running || !this._worldModeActive) return false;
        if (!this._worldResourcesSuspended) {
            this.trailRenderer?.resume?.();
            if (!this.terrainCache && !this._terrainResident && this._terrainArtifactNeedsRead) {
                this._prepareTerrainArtifactRead();
                const prep = this._terrainArtifactPreparation;
                if (prep) {
                    let timer = null;
                    await Promise.race([
                        prep.then(() => (this._terrainArtifactRead ? this._terrainArtifactReadPromise : null)),
                        new Promise((resolve) => { timer = setTimeout(resolve, 250); }),
                    ]);
                    clearTimeout(timer);
                }
                if (
                    this._disposed
                    || !this.running
                    || !this._worldModeActive
                    || this._contextLost
                    || generation !== this._worldResourceGeneration
                ) return false;
            }
            return true;
        }
        if (this.assets?.resume) {
            const assetsReadyPromise = this.assets.resume();
            this._prepareTerrainArtifactRead();
            const assetsReady = await assetsReadyPromise;
            if (!assetsReady) return false;
        }
        if (
            this._disposed
            || !this.running
            || !this._worldModeActive
            || this._contextLost
            || generation !== this._worldResourceGeneration
        ) return false;
        if (!this._worldResourcesSuspended) return true;
        const width = Math.round(
            (this.canvas?._claudeVilleCssWidth || this.canvas?.clientWidth || 0)
            * (canvasDpr(this.canvas)),
        );
        const height = Math.round(
            (this.canvas?._claudeVilleCssHeight || this.canvas?.clientHeight || 0)
            * (canvasDpr(this.canvas)),
        );
        if (this.canvas && width > 0 && height > 0) {
            this.canvas.width = width;
            this.canvas.height = height;
            this.ctx = this.canvas.getContext('2d', { alpha: false });
            if (this.ctx) SpriteRenderer.disableSmoothing(this.ctx);
            this._resizeAuxiliaryBackingStores(width, height);
        }
        this.postFx?.resume?.();
        this.gpuWorld?.resume?.();
        for (const sprite of this.agentSprites.values()) {
            sprite.setGpuWorldEnabled?.(this.gpuWorld?.isActive?.() === true);
        }
        this.trailRenderer?.resume?.();
        this._worldResourcesSuspended = false;
        this.camera?.onViewportResize?.();
        return true;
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
            this.postFx?.resize?.(backingWidth, backingHeight);
            this.gpuWorld?.resize?.(backingWidth, backingHeight);
        }
    },

    _setPostFxCanvasVisible(active) {
        const visible = Boolean(active);
        if (this._postFxCanvasVisible === visible) return;
        this._postFxCanvasVisible = visible;
        if (this.fxCanvas) this.fxCanvas.style.display = visible ? 'block' : 'none';
    },

    // 0.3 (b) — draw one frame synchronously, outside the loop. The resize
    // closure calls it after reallocating the canvases (which clears them), so
    // a cleared backing store never presents. Nothing draws before the loop's
    // first frame (which runs the first update), nor while the World is still
    // covered and its terrain is not on hand: no cleared canvas can show then,
    // and drawing would finish the loop's sliced cold bake in this one task.
    // Returns whether it drew.
    // A failed WebGPU world's pending fallback resolves here and the frame
    // draws on it, never on the failed world's Canvas stand-in.
    renderNow() {
        // The caller may have cleared the canvases; only a new frame counts.
        this._surfacesPainted = false;
        if (
            !this.running
            || this._disposed
            || !this._worldModeActive
            || this._worldResourcesSuspended
            || this._visibilityPaused
            || this._contextLost
            || this._frameFailureStats.paused
            || !this.camera
            || !this._lastAtmosphere
            || (this._firstFrameReason && !this.terrainCache && !this._terrainResident)
        ) return false;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
        const previousFreshOutput = this._forceFreshGpuOutput;
        this._forceFreshGpuOutput = true;
        try {
            if (!this._fallbackPrep && !this._worldSwap && this.worldRendererMode === 'webgpu' && this.gpuWorld?.failure) {
                this._fallBackFromWebGpu({ inFrame: true });
            } else {
                this._stepFallbackPrep({ now: true });
            }
            const swap = this._worldSwap?.fallback ? this._beginWorldSwap() : null;
            const painted = this._renderWithFallback(0, false, swap);
            if (painted === false || this.gpuWorld?.lastFrameHeld) {
                this._recordFrameSuccess();
                return false;
            }
            this._recordIdleRenderState();
            this.presentGeneration += 1;
            this._signalFirstFrame();
            this._recordFrameSuccess();
        } catch (error) {
            this._reportFrameFailure(error, 'render');
            return false;
        } finally {
            this._forceFreshGpuOutput = previousFreshOutput;
        }
        return true;
    },

    _requiresFreshGpuOutput() {
        return Boolean(
            this._forceFreshGpuOutput
            || this._firstFrameReason
            || this._revealSnapshotPending
            || this._idleFrameDirty
            || this._worldSwap
            || this._contextLost
            || this.gpuWorld?.hasPendingGpuQueries?.()
            || this.gpuWorld?._readbackPending
        );
    },

    _pendingIdleResourceWork() {
        const assets = this.assets;
        const pending = Boolean(
            this._worldResumePromise
            || this._chronicleUpdatePromise
            || assets?._loadPromise
            || assets?._materialLoadPromise
            || assets?._characterLoads?.size
            || assets?._derivedArtQueue?.size
            || this.foliageRenderer?.hasPendingWork?.()
            || this.buildingRenderer?.roofWeather?.hasPendingWork
            || this.gpuWorld?.hasPendingGpuQueries?.()
            || this._firstFrameReason
            || this._revealSnapshotPending
        );
        if (pending) {
            this._idleResourceWorkObserved = true;
            return true;
        }
        // Resource completion can change drawable pixels without a domain
        // event. Force exactly one post-completion frame before becoming idle.
        if (this._idleResourceWorkObserved) {
            this._idleResourceWorkObserved = false;
            return true;
        }
        return false;
    },

    _resetContextAfterFrameFailure() {
        // A painter can throw with saves and a clip still on either canvas.
        for (const ctx of [this.ctx, this.overlayCtx]) {
            if (!ctx) continue;
            try {
                if (typeof ctx.reset === 'function') ctx.reset();
                else if (ctx.canvas) ctx.canvas.width = ctx.canvas.width;
                if (ctx === this.overlayCtx) this._resetScreenTransform(ctx);
            } catch { /* context recovery is best-effort */ }
        }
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
            if (!webglPreloadScheduled && !createGpuWorldRenderer && this.worldRendererMode === 'webgpu'
                && this.gpuWorld?.frames > 0 && !this.gpuWorld.lastFrameHeld && !this.gpuWorld.failure) {
                preloadWebglRenderer();
            }
        }
        return painted;
    },
};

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

// The Canvas world for the rest of the session (no GPU world at all).
function dropToCanvasWorld(renderer, note) {
    const prep = renderer._fallbackPrep;
    const swap = renderer._worldSwap;
    const previous = renderer.gpuWorld;
    renderer._fallbackPrep = null;
    if (prep?.timerId != null) {
        clearTimeout(prep.timerId);
        prep.timerId = null;
    }
    renderer._worldSwap = null;
    renderer.gpuWorld = null;
    renderer.worldRendererMode = 'canvas';
    renderer._postFxCanvasVisible = null;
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

function cancelHiddenRelease(renderer) {
    clearTimeout(renderer._hiddenReleaseTimer);
    renderer._hiddenReleaseTimer = null;
}

function releaseWorldShade(renderer) {
    clearTimeout(renderer._shadeReleaseTimer);
    renderer._shadeReleaseTimer = null;
    releaseFrameShade(renderer);
    releaseShadeField(renderer);
}
