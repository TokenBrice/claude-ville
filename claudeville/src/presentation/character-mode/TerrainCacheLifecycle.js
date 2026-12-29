import { DISTRICT_PROPS } from '../../config/scenery.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import { releaseReplacedCoastLayers } from './CoastMood.js';
import { terrainSubstrateRevision } from './CoastBake.js';
import { groundWeatherWanted } from './GroundBake.js';
import { snowBucketOf, frostQuarterOf, frostRisingOf } from './GroundState.js';
import { tileToWorldElevated } from './Projection.js';
import { phenologyForAtmosphere } from './SeasonalAmbience.js';
import { SpriteRenderer } from './SpriteRenderer.js';
import {
    terrainArtifactInputsSettled, terrainArtifactKey, terrainContentHash, terrainArtifactConfiguration,
    TerrainArtifactStore, winterPreviewMatches, restoreTerrainArtifact, captureTerrainArtifact,
    captureTerrainArtifactFields, terrainArtifactManifest,
} from './TerrainArtifactStore.js';
import { groundStateForAtmosphere } from './WorldFrameRenderer.js';

// A terrain bake whose sprite layers did not land is shown but never stored,
// and the terrain rebakes after this delay (`_terrainSpritesLanded`).
const TERRAIN_BAKE_RETRY_MS = 30000;

// The opaque texel nearest a sprite's centre and its colour, once per image:
// the probe `_terrainSpritesLanded` reads back from the terrain bake.
const CENTRE_TEXELS = new WeakMap();

function opaqueCentreTexel(img) {
    if (CENTRE_TEXELS.has(img)) return CENTRE_TEXELS.get(img);
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    let texel = null;
    if (w && h && typeof document !== 'undefined') {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        const data = ctx.getImageData(0, 0, w, h).data;
        let best = Infinity;
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const o = (y * w + x) * 4;
                const d = (x - w / 2) ** 2 + (y - h / 2) ** 2;
                if (data[o + 3] !== 255 || d >= best) continue;
                best = d;
                texel = { x, y, rgb: [data[o], data[o + 1], data[o + 2]] };
            }
        }
        releaseCanvasBackingStore(canvas);
    }
    CENTRE_TEXELS.set(img, texel);
    return texel;
}

// Work kept off the frame (a WebGPU failure's WebGL2 build and terrain
// re-bake): an idle task, or the next task where idle callbacks are missing.
// EY-5 — the renderer fields the terrain bake passes write (GroundBake's
// ground field and puddle mask, CoastBake's field, bake and its water fields):
// a restage keeps them private until its canvas publishes.
const TERRAIN_STAGED_FIELDS = Object.freeze(['groundField', 'groundPuddleMask', 'groundBakeMs', 'groundWinterBakeMs',
    '_coastField', 'coastField', '_coastBake', '_coastMoodLayer', '_mirrorAccentLayers', '_tideOverlay']);
const TERRAIN_SETTLE_MS = 64;

// A cold bake holds presentation, so how much of each frame it takes depends
// on what else that frame owes: before the first World frame nothing is on
// screen to animate, afterwards the page is in use. The later slice leaves
// 5 ms for a last full band inside its 9 ms target.
const COLD_SLICE_FIRST_FRAME_MS = 30;
const COLD_SLICE_MS = 3.5;
const COLD_SLICE_BANDS = 12;

function whenIdle(callback) {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => callback(), { timeout: 100 });
    else setTimeout(callback, 0);
}

// Use spare time between first-reveal frames only for private preparation.
// Never publish an image off-frame. A cache hit, teardown or new season can
// supersede this job at any point, and a busy browser can skip idle entirely.
function prepareBetweenFrames(renderer, job) {
    if (typeof requestIdleCallback !== 'function' || job.idlePending || job.preparationError || job.steps?.length === 0) return;
    job.idlePending = true;
    requestIdleCallback(deadline => {
        job.idlePending = false;
        if (renderer._terrainRestage !== job || renderer._disposed || renderer._terrainArtifactRead?.ready) return;
        try {
            const stop = performance.now() + 7;
            for (let i = 0; i < COLD_SLICE_BANDS; i++) {
                if (deadline.timeRemaining() < 5 && !(i === 0 && deadline.didTimeout)) break;
                job.freshSlice = false;
                terrainCacheLifecycle._stepTerrainRestage.call(renderer, job, true);
                if (renderer._terrainRestage !== job || renderer._disposed || job.steps?.length === 0) return;
                if (job.freshSlice || performance.now() >= stop) break;
            }
        } catch (error) {
            // Hand failures to the renderer's normal frame-recovery path.
            job.preparationError = error;
        }
    }, { timeout: 50 });
}

export const terrainCacheLifecycle = {
    // B.2 — `allowResident` (the resident GPU path): once the GPU holds this
    // bake's texture the CPU canvas is released (`releaseTerrainCanvas`) and a
    // same-size GPU-resident stand-in answers instead. The Canvas path, a lost
    // context or an evicted texture re-bakes the canvas synchronously (the
    // coast passes dominate; ~285 ms was measured on a loaded host), so the
    // canvas stays while a WebGPU switch is pending (`releaseTerrainCanvas`).
    _getTerrainCache({ allowResident = false, prepareCold = false, held = false, idleAssist = true } = {}) {
        const bounds = this._terrainCacheBounds();
        const meta = this._getTerrainCacheMeta(bounds);
        if (!meta.singleSurfaceWithinBudget) {
            this._releaseTerrainArtifactWork();
            releaseCanvasBackingStore(this.terrainCache);
            this.terrainCache = null;
            this.terrainCacheKey = '';
            this._cancelTerrainRestage();
            this._emitTerrainCacheLimitWarning(meta);
            return null;
        }
        const dpr = 1;
        // C1 — a season token keyed into the cache so the ground decals rebake
        // only when the season actually changes (four discrete values), never
        // per frame. Stored for the GroundBake decals to branch on; the tree
        // canopies (5.1) drop their images once when it changes.
        const season = this._currentSeasonToken();
        this._terrainSeason = season;
        // BI-2 — the weekly stage keys the bake (the water reflections mirror
        // the canopies, GroundBake's litter reads it), and the canopies
        // rebuild once when it changes.
        this._terrainPhenology = this._currentPhenology();
        this.foliageRenderer.setSeason(season, this._terrainPhenology);
        const key = this._terrainBakeKey(bounds, dpr, season);
        // EY-5 — a restage for another key (the clock scrubbed back to the
        // shown stage) never outlives the return to it.
        if (this._terrainRestage && this._terrainRestage.key !== key) this._cancelTerrainRestage();
        if (this.terrainCache && this.terrainCacheKey === key) {
            if (this._terrainArtifactRead || this._terrainArtifactPrefetch) this._discardTerrainArtifactRead();
            return { canvas: this.terrainCache, bounds };
        }
        if (allowResident && this._terrainResident?.key === key) {
            if (this._terrainArtifactRead || this._terrainArtifactPrefetch) this._discardTerrainArtifactRead();
            return { canvas: this._terrainResident, bounds, resident: true };
        }
        // A forced frame (a resize) keeps showing the old terrain while its
        // restage runs; finishing it here would hold the page for seconds.
        const staged = !prepareCold && (!this._forceFreshGpuOutput || this._terrainRestage)
            && this._stageTerrainOffFrame(key, bounds, dpr, season, allowResident);
        if (staged) return staged;
        this._terrainResident = null;
        const ready = this._terrainArtifactRead?.ready;
        if (ready?.key && ready.key === this._persistedTerrainKey(bounds, dpr, season)) {
            this._cancelTerrainRestage();
            this._discardTerrainArtifactWrite();
            releaseCanvasBackingStore(this.terrainCache);
            Object.assign(this, ready.host);
            this.terrainCache = ready.canvas;
            this.terrainCacheBounds = bounds;
            this.terrainCacheKey = ready.preview ? key + '|winter-preview' : key;
            this.terrainCacheBaseKey = this._terrainBakeKey(bounds, dpr, season, false);
            this._terrainArtifactRead = ready.preview ? { key: ready.key, settled: true, waitEligible: false } : null;
            this._terrainArtifactPrefetch = null;
            this._bakedSceneryRevision = this._terrainSceneryRevision || 0;
            this._terrainArtifactStats.hits++;
            this._terrainArtifactStats.state = ready.preview ? 'winter-preview' : 'hit';
            if (ready.preview) this._stageTerrainOffFrame(key, bounds, dpr, season, allowResident);
            return { canvas: this.terrainCache, bounds };
        }
        if (prepareCold) {
            const job = this._terrainRestage ||= { key, bounds, dpr, season, fields: {}, cold: true };
            // A generator can yield in a few microseconds at a material or
            // layer boundary. Coalesce those bands only during first reveal.
            // Recheck ownership after each step (including cancellation).
            if (job.preparationError) {
                this._cancelTerrainRestage();
                throw job.preparationError;
            }
            // A held frame (`_stepHeldTerrainBake`) owes the task nothing else:
            // the short budget alone bounds it, not the band count.
            const presented = held || this._worldFramePresented;
            const deadline = performance.now() + (presented ? COLD_SLICE_MS : COLD_SLICE_FIRST_FRAME_MS);
            for (let band = 0; held || !presented || band < COLD_SLICE_BANDS; band++) {
                job.freshSlice = false;
                this._stepTerrainRestage(job);
                if (this._terrainRestage !== job || this._disposed || job.freshSlice || performance.now() >= deadline) break;
            }
            if (idleAssist && this._terrainRestage === job) prepareBetweenFrames(this, job);
            return this.terrainCache && this.terrainCacheKey === key ? { canvas: this.terrainCache, bounds } : null;
        }
        // Capture and recovery callers need a complete canvas before returning.
        this._discardTerrainArtifactRead();
        this._discardTerrainArtifactWrite();
        this._cancelTerrainRestage();

        releaseCanvasBackingStore(this.terrainCache);

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bounds.w * dpr));
        canvas.height = Math.max(1, Math.round(bounds.h * dpr));
        const cacheCtx = canvas.getContext('2d');
        SpriteRenderer.disableSmoothing(cacheCtx);
        cacheCtx.setTransform(dpr, 0, 0, dpr, -bounds.x * dpr, -bounds.y * dpr);

        this._drawStaticTerrainSurface(cacheCtx);

        this.terrainCache = canvas;
        this.terrainCacheBounds = bounds;
        this.terrainCacheKey = key;
        this.terrainCacheBaseKey = this._terrainBakeKey(bounds, dpr, season, false);
        this._landTerrainBake(cacheCtx, canvas, bounds, dpr, season);
        return { canvas, bounds };
    },

    // One short slice (COLD_SLICE_MS plus at most one band) of the terrain a
    // held frame's next GPU world will upload. `substrateRevision`: the
    // substrate that world reads when it is not the current world's (WebGL2
    // taking over from WebGPU), so the swap frame finds its own key instead of
    // baking the whole surface again in one task. `progressed` is false while
    // the wanted key keeps changing and restarts the bake.
    _stepHeldTerrainBake({ substrateRevision = null } = {}) {
        const job = this._terrainRestage;
        if (job && !job.cold) {
            // This caller steps the restage now; its own idle chain ends.
            clearTimeout(job.settleTimer);
            job.cold = true;
        }
        const override = substrateRevision !== null && this.substrateRevision === undefined;
        if (override) this.substrateRevision = substrateRevision;
        try {
            // An idle slice would run without the override and drop the job.
            const cached = this._getTerrainCache({ prepareCold: true, held: true, idleAssist: !override });
            // A surface over the budget is never cached: nothing to wait for.
            const ready = Boolean(cached)
                || (!this._terrainRestage && !this._getTerrainCacheMeta().singleSurfaceWithinBudget);
            return { ready, progressed: ready || (job ? this._terrainRestage === job : Boolean(this._terrainRestage)) };
        } finally {
            if (override) delete this.substrateRevision;
        }
    },

    _landTerrainBake(cacheCtx, canvas, bounds, dpr, season) {
        this._bakedSceneryRevision = this._terrainSceneryRevision || 0;
        this._terrainArtifactStats.bakes++;
        this._terrainArtifactStats.misses++;
        this._terrainArtifactStats.state = 'baked';
        if (this._terrainSpritesLanded(cacheCtx, bounds)) {
            this._queueTerrainArtifactWrite(canvas, bounds, dpr, season);
        } else {
            this._terrainArtifactStats.state = 'unlanded';
            this._retryTerrainBake();
        }
    },

    // A presented surface can bridge late sheet/reflection arrivals as
    // well as winter changes. A rebuilt scenery layout has different static
    // geometry and must replace the old surface with its first frame.
    _stageTerrainOffFrame(key, bounds, dpr, season, allowResident) {
        const presented = this.terrainCache ? { canvas: this.terrainCache, bounds: this.terrainCacheBounds || bounds }
            : allowResident && this._terrainResident ? { canvas: this._terrainResident, bounds, resident: true } : null;
        if (!presented || (!this._worldFramePresented && !this.terrainCacheKey?.endsWith('|winter-preview'))
            || this._terrainArtifactRead?.ready
            || (this._bakedSceneryRevision != null && this._bakedSceneryRevision !== (this._terrainSceneryRevision || 0))) {
            this._cancelTerrainRestage();
            return null;
        }
        if (this._terrainRestageRetries?.get(key) != null) return presented;
        if (this._terrainRestage?.key !== key) {
            this._cancelTerrainRestage();
            const job = { key, bounds: { ...bounds }, dpr, season, prepare: null, steps: null, canvas: null, ctx: null, fields: {} };
            this._terrainRestage = job;
            const schedule = () => whenIdle(() => this._stepTerrainRestage(job));
            // Debounce only base changes. A new key cancels the timer before
            // any buffers are allocated, while winter steps start immediately.
            if (this.terrainCacheBaseKey !== this._terrainBakeKey(bounds, dpr, season, false)) {
                job.settleTimer = setTimeout(schedule, TERRAIN_SETTLE_MS);
            } else schedule();
        } else if (this._terrainRestage.cold) {
            // A held-frame cold bake was handed back to normal presentation:
            // re-arm its idle chain so it finishes instead of stalling.
            const job = this._terrainRestage;
            job.cold = false;
            whenIdle(() => this._stepTerrainRestage(job));
        }
        return presented;
    },

    _cancelTerrainRestage() {
        const job = this._terrainRestage;
        if (!job) return;
        this._terrainRestage = null;
        clearTimeout(job.settleTimer);
        releaseCanvasBackingStore(job.canvas);
    },

    // One idle slice of a restage: one prepare band or one surface step. The
    // passes' renderer fields (TERRAIN_STAGED_FIELDS) stay the job's own
    // between slices and publish with its canvas, so frames in between draw
    // the shown terrain with its own water and ground fields. A slice first
    // checks the job still matches the wanted terrain.
    _stepTerrainRestage(job, privateOnly = false) {
        if (this._terrainRestage !== job || this._disposed) return;
        if ((!job.cold && this._terrainArtifactRead?.ready)
            || this._terrainBakeKey(job.bounds, job.dpr, this._currentSeasonToken()) !== job.key) {
            this._cancelTerrainRestage();
            this._invalidateIdleFrame?.();
            return;
        }
        const previousMotionScale = this.motionScale;
        const live = {};
        for (const field of TERRAIN_STAGED_FIELDS) {
            live[field] = this[field];
            if (!(field in job.fields)) job.fields[field] = live[field];
            this[field] = job.fields[field];
        }
        try {
            this.motionScale = 0;
            if (!job.prepare) {
                // GroundBake reads the distance field even while resolving
                // its prepare key. Finish shared inputs before those calls.
                const passes = this._terrainBakePasses || [];
                job.inputs ||= passes.map(pass => pass.prepareInputs?.(this)).filter(Boolean);
                if (job.inputs.length) {
                    if (job.inputs[0]()) job.inputs.shift();
                } else {
                    job.prepare = passes.filter(pass => !pass.onSurface).map(pass => pass.prepare?.(this)).filter(Boolean);
                }
            } else if (job.prepare.length) {
                if (job.prepare[0]()) job.prepare.shift();
            } else if (!job.steps) {
                const { bounds, dpr } = job;
                job.canvas = document.createElement('canvas');
                job.canvas.width = Math.max(1, Math.round(bounds.w * dpr));
                job.canvas.height = Math.max(1, Math.round(bounds.h * dpr));
                job.ctx = job.canvas.getContext('2d', { willReadFrequently: true });
                SpriteRenderer.disableSmoothing(job.ctx);
                job.ctx.setTransform(dpr, 0, 0, dpr, -bounds.x * dpr, -bounds.y * dpr);
                job.steps = this._terrainSurfaceSteps(job.ctx);
            } else if (job.steps.length) {
                const step = job.steps[0];
                if (typeof step === 'function') {
                    step();
                    job.steps.shift();
                } else if (step.advance(job.ctx)) job.steps.shift();
                else if (step.advance?.freshSlice) job.freshSlice = true;
            }
        } catch (error) {
            if (privateOnly) throw error;
            this._cancelTerrainRestage();
            this._invalidateIdleFrame?.();
            if (job.cold) throw error;
            const retries = this._terrainRestageRetries ||= new Map();
            if (!retries.has(job.key)) console.warn('[IsometricRenderer] terrain restage failed', job.key, error);
            // Keep the warning suppressed until this key succeeds, and wake
            // the frame loop even if there was no activity during backoff.
            const key = job.key;
            retries.set(key, setTimeout(() => {
                retries.set(key, null);
                if (!this._disposed) this._invalidateIdleFrame?.();
            }, TERRAIN_BAKE_RETRY_MS));
            return;
        } finally {
            this.motionScale = previousMotionScale;
            for (const field of TERRAIN_STAGED_FIELDS) {
                job.fields[field] = this[field];
                this[field] = live[field];
            }
        }
        if (privateOnly) return;
        if (!job.steps || job.steps.length) {
            if (!job.cold) whenIdle(() => this._stepTerrainRestage(job));
            return;
        }
        this._terrainRestage = null;
        if ((!job.cold && this._terrainArtifactRead?.ready)
            || this._terrainBakeKey(job.bounds, job.dpr, this._currentSeasonToken()) !== job.key) {
            releaseCanvasBackingStore(job.canvas);
            this._invalidateIdleFrame?.();
            return;
        }
        clearTimeout(this._terrainRestageRetries?.get(job.key));
        this._terrainRestageRetries?.delete(job.key);
        releaseReplacedCoastLayers(this, job.fields);
        Object.assign(this, job.fields);
        this._discardTerrainArtifactRead();
        this._discardTerrainArtifactWrite();
        releaseCanvasBackingStore(this.terrainCache);
        this._terrainResident = null;
        this.terrainCache = job.canvas;
        this.terrainCacheBounds = job.bounds;
        this.terrainCacheKey = job.key;
        this.terrainCacheBaseKey = this._terrainBakeKey(job.bounds, job.dpr, job.season, false);
        if (!job.cold) this._terrainRestages = (this._terrainRestages || 0) + 1;
        this._landTerrainBake(job.ctx, job.canvas, job.bounds, job.dpr, job.season);
        this._invalidateIdleFrame?.();
    },

    // Did the bake's sprite layers land? Each landmark bridge and baked
    // district prop (the farm among them) must read back its opaque centre
    // texel as drawn. A failed bake lost all of them at once (CoastBake
    // `paintCoast`), so half the probes passing is enough: a later sprite or
    // contact shadow may cover an earlier one's texel. Nothing to probe
    // passes. The bake is one texel per world pixel.
    _terrainSpritesLanded(ctx, bounds) {
        const sprites = [];
        for (const span of this.bridgeSpans || []) {
            const placement = this._bridgeSpritePlacement(span);
            if (placement) sprites.push(placement);
        }
        for (const prop of DISTRICT_PROPS) {
            if (prop.layer !== 'cache') continue;
            const img = this.propWinter?.image(prop.id) || this.assets?.get?.(prop.id);
            if (!img) continue;
            const [anchorX, anchorY] = this.assets.getAnchor(prop.id);
            const { x, y } = tileToWorldElevated(prop.tileX, prop.tileY);
            sprites.push({
                img, x: Math.round(x - anchorX), y: Math.round(y - anchorY),
            });
        }
        let probed = 0;
        let landed = 0;
        for (const { img, x, y } of sprites) {
            const texel = opaqueCentreTexel(img);
            if (!texel) continue;
            probed++;
            const [r, g, b] = ctx.getImageData(x + texel.x - bounds.x, y + texel.y - bounds.y, 1, 1).data;
            if (Math.abs(r - texel.rgb[0]) + Math.abs(g - texel.rgb[1]) + Math.abs(b - texel.rgb[2]) <= 12) landed++;
        }
        return landed * 2 >= probed;
    },

    // Rebake once TERRAIN_BAKE_RETRY_MS has passed: the retry count keys the
    // bake (`_terrainBakeKey`), so the next frame bakes and re-uploads it.
    _retryTerrainBake() {
        console.warn(`[IsometricRenderer] terrain bake lost its sprite layers; not stored, rebaking in ${TERRAIN_BAKE_RETRY_MS / 1000} s`);
        clearTimeout(this._terrainBakeRetryTimer);
        this._terrainBakeRetryTimer = setTimeout(() => {
            if (this._disposed) return;
            this._terrainBakeRetry = (this._terrainBakeRetry || 0) + 1;
            this._invalidateIdleFrame();
        }, TERRAIN_BAKE_RETRY_MS);
    },

    // B.2 — drop the terrain bake's CPU canvas once the GPU holds its upload.
    // Not while a WebGPU switch is compiling or armed: the new world starts
    // without the texture and would re-bake in the swap frame (a visible
    // freeze and a camera step mid-glide); it uploads the kept canvas instead,
    // and the first frame after the swap releases it.
    releaseTerrainCanvas() {
        const canvas = this.terrainCache;
        if (!canvas || this._pendingWebGpu || this._worldSwap) return;
        this._terrainResident = { width: canvas.width, height: canvas.height, gpuResident: true, key: this.terrainCacheKey };
        if (this._terrainArtifactWrite?.canvas === canvas) this._terrainArtifactWrite.ownsCanvas = true;
        else releaseCanvasBackingStore(canvas);
        this.terrainCache = null;
    },

    _persistedTerrainInputs(bounds, dpr, season) {
        const atmosphere = this._lastAtmosphere ?? this.atmosphereState?.snapshot?.();
        const ground = this._groundState ?? groundStateForAtmosphere(atmosphere);
        return { assetVersion: this.assets?.assetVersion, bounds, dpr, season,
            elevationRevision: this.surfaceRegistry?.revision,
            sceneryRevision: this._terrainSceneryRevision || 0,
            substrateRevision: terrainSubstrateRevision(this),
            snowBucket: snowBucketOf(ground?.snowCover), frost: frostQuarterOf(ground),
            frostRising: frostRisingOf(ground),
            phenology: phenologyForAtmosphere(atmosphere).id,
            // GW — 'weather' in the key exactly when this backend's bake holds the field.
            groundWeather: groundWeatherWanted(this, frostQuarterOf(ground)) };
    },

    _persistedTerrainKey(bounds, dpr, season) {
        if (!this._terrainArtifactConfigHash || !terrainArtifactInputsSettled(this)) return null;
        return terrainArtifactKey({ ...this._persistedTerrainInputs(bounds, dpr, season), configHash: this._terrainArtifactConfigHash });
    },

    _prepareTerrainArtifactRead() {
        this._terrainArtifactStats ||= { reads: 0, hits: 0, misses: 0, bakes: 0, writes: 0, state: 'unavailable' };
        if (this._disposed || !globalThis.indexedDB || !globalThis.crypto?.subtle) return;
        this._terrainArtifactNeedsRead = false;
        const generation = this._terrainArtifactGeneration || 0;
        this._terrainArtifactConfigPromise ||= Promise.resolve()
            .then(() => terrainContentHash(terrainArtifactConfiguration(this), true)).catch(() => null);
        const boot = this._terrainArtifactBoot;
        this._terrainArtifactBoot = null;
        this._terrainArtifactPrefetch = undefined;
        this._terrainArtifactPreparationPending = true;
        this._terrainArtifactStats.state = 'prefetching';
        const candidate = Promise.resolve(boot).then(early => {
            this._terrainArtifactStore ||= early?.store || new TerrainArtifactStore();
            return early ? early.prefetched : this._terrainArtifactStore.prefetchLatest();
        }).catch(() => null);
        this._terrainArtifactPreparation = Promise.all([this._terrainArtifactConfigPromise, candidate]).then(([configHash, prefetched]) => {
            if (generation !== (this._terrainArtifactGeneration || 0) || this._disposed) return;
            this._terrainArtifactConfigHash = configHash;
            this._terrainArtifactPrefetch = prefetched;
            this._terrainArtifactPreparationPending = false;
            // Later releases already have settled configuration and atmosphere
            // inputs. Verify their candidate while decoded sources reload;
            // publication still requires the frame's settled-source/key gate.
            // Boot has no frame atmosphere yet and never keys on defaults.
            if (this._lastAtmosphere && !this.terrainCache && !this._terrainResident) {
                const bounds = this._terrainCacheBounds();
                const key = terrainArtifactKey({ ...this._persistedTerrainInputs(bounds, 1, this._currentSeasonToken()), configHash });
                if (key && this._getTerrainCacheMeta(bounds).singleSurfaceWithinBudget) this._readTerrainArtifact(key, bounds);
            }
        });
    },

    _readTerrainArtifact(key, bounds) {
        if (!this._terrainArtifactStore || this._terrainArtifactRead?.key === key) return;
        const prefetched = this._terrainArtifactPrefetch;
        const hadRead = Boolean(this._terrainArtifactRead);
        this._discardTerrainArtifactRead();
        const waitEligible = !hadRead && prefetched !== null
            && (prefetched === undefined || prefetched.key === key || winterPreviewMatches(key, prefetched.key));
        const read = this._terrainArtifactRead = { key, ready: null, settled: false, waitEligible };
        this._terrainArtifactStats.reads++;
        this._terrainArtifactStats.state = 'reading';
        this._terrainArtifactReadPromise = this._terrainArtifactStore.get(key, prefetched).then(async artifact => {
            let preview = false;
            if (!artifact && !this._worldFramePresented && !this.terrainCache && !this._terrainResident
                && this._terrainArtifactRead === read && !this._disposed && this._currentSeasonToken() === 'winter') {
                // The newest entry might belong to a different viewport or backend.
                const candidate = winterPreviewMatches(key, prefetched?.key) ? prefetched
                    : await this._terrainArtifactStore.prefetchLatest?.(key);
                if (this._terrainArtifactRead !== read || this._disposed) return;
                if (winterPreviewMatches(key, candidate?.key)) {
                    artifact = await this._terrainArtifactStore.get(candidate.key, candidate);
                    preview = true;
                }
            }
            if (this._terrainArtifactRead !== read || this._disposed) return;
            read.settled = true;
            if (!artifact) { this._terrainArtifactStats.state = 'miss'; return; }
            const current = terrainArtifactKey({ ...this._persistedTerrainInputs(bounds, 1, this._currentSeasonToken()),
                configHash: this._terrainArtifactConfigHash });
            if (current !== key) { this._terrainArtifactStats.state = 'miss'; return; }
            if (artifact.dpr !== 1 || ['x', 'y', 'w', 'h'].some(k => artifact.bounds[k] !== bounds[k])) {
                this._terrainArtifactStats.state = 'miss';
                return;
            }
            const host = { world: this.world };
            try {
                read.ready = { key, preview, host, canvas: restoreTerrainArtifact(host, artifact) };
                this._terrainArtifactStats.state = 'ready';
            } catch {
                this._terrainArtifactStats.state = 'miss';
            }
        }).catch(() => {
            if (this._terrainArtifactRead !== read) return;
            read.settled = true;
            this._terrainArtifactStats.state = 'miss';
        });
    },

    _prepareTerrainArtifactFrame(allowWait = false) {
        if (!this._terrainArtifactReadAllowsBake(allowWait)) return false;
        // Hold presentation while the live loop advances a time-bounded group of cold-bake bands.
        // Explicit renderNow captures can still finish the surface in their own task.
        if (!this.terrainCache && !this._terrainResident && !this._forceFreshGpuOutput
            && typeof requestAnimationFrame === 'function') {
            if (!this._getTerrainCacheMeta().singleSurfaceWithinBudget) return true;
            return Boolean(this._getTerrainCache({ prepareCold: true }));
        }
        return true;
    },

    _terrainArtifactReadAllowsBake(allowWait) {
        if (this._disposed || !globalThis.indexedDB || !globalThis.crypto?.subtle) return true;
        const bounds = this._terrainCacheBounds();
        if (!this._getTerrainCacheMeta(bounds).singleSurfaceWithinBudget) return true;
        const season = this._currentSeasonToken();
        const bakeKey = this._terrainBakeKey(bounds, 1, season);
        // The terrain on hand answers almost every frame: test it before the
        // walk over every manifest entry.
        if ((this.terrainCache && this.terrainCacheKey === bakeKey) || this._terrainResident?.key === bakeKey) {
            if (this._terrainArtifactRead || this._terrainArtifactPrefetch) this._discardTerrainArtifactRead();
            return true;
        }
        if (!terrainArtifactInputsSettled(this)) return true;
        if (this._terrainArtifactNeedsRead) this._prepareTerrainArtifactRead();
        const key = this._persistedTerrainKey(bounds, 1, season);
        const existingRead = this._terrainArtifactRead;
        const candidate = this._terrainArtifactPrefetch;
        const lookupEligible = existingRead
            ? (existingRead.key === key && existingRead.waitEligible !== false)
            : (candidate !== null && (!key || candidate === undefined || candidate.key === key || winterPreviewMatches(key, candidate.key)));
        // A known empty/mismatching early lookup never postpones a frame.
        const canWait = allowWait && !this._worldFramePresented && lookupEligible;
        if (key && !this._terrainArtifactPreparationPending) this._readTerrainArtifact(key, bounds);
        const read = this._terrainArtifactRead;
        if (read?.ready || read?.settled || (!read && !this._terrainArtifactPreparationPending)
            || (!key && !this._terrainArtifactPreparationPending) || !canWait || read?.waitEligible === false) return true;
        const now = performance.now();
        // Lifetime deadline: changing inputs or restarting a lookup cannot
        // extend the first-frame hold. A timeout bakes in this same frame.
        this._terrainArtifactWaitDeadline ??= now + 250;
        return now >= this._terrainArtifactWaitDeadline;
    },

    _queueTerrainArtifactWrite(canvas, bounds, dpr, season) {
        if (!this._terrainArtifactStore || !terrainArtifactInputsSettled(this)) return;
        // A bake made while a seasonal overlay sheet still decodes is not the
        // season's terrain: the late sheet restages it, and that bake persists.
        if (this.propWinter?.overlaysSettled === false) return;
        // The arrays are immutable once this bake completes. Keep references to
        // this bake, so a later season/revision cannot change the idle snapshot.
        const host = { world: this.world, groundField: this.groundField, groundPuddleMask: this.groundPuddleMask,
            groundBakeMs: this.groundBakeMs, groundWinterBakeMs: this.groundWinterBakeMs,
            _coastField: this._coastField, _coastBake: this._coastBake };
        this._terrainArtifactWrite = { canvas, host, bounds: { ...bounds }, dpr,
            inputs: this._persistedTerrainInputs(bounds, dpr, season), config: this._terrainArtifactConfigPromise,
            ownsCanvas: false, cancelled: false, scheduled: false, artifact: null };
        this._scheduleTerrainArtifactWrite();
    },

    _canPersistTerrainArtifact(write) {
        return this._terrainArtifactWrite === write && !write.cancelled && !this._disposed
            && this._worldModeActive && !this._worldResourcesSuspended
            && !this._firstFrameReason && !this._revealSnapshotPending;
    },

    _scheduleTerrainArtifactWrite() {
        const write = this._terrainArtifactWrite;
        if (!write || write.scheduled || !this._canPersistTerrainArtifact(write)) return;
        write.scheduled = true;
        whenIdle(async () => {
            try {
                if (this._canPersistTerrainArtifact(write)) {
                    this._terrainArtifactWritePromise = this._persistTerrainArtifact(write);
                    await this._terrainArtifactWritePromise;
                }
            } finally {
                write.scheduled = false;
                this._scheduleTerrainArtifactWrite();
            }
        });
    },

    async _persistTerrainArtifact(write) {
        try {
            if (!this._canPersistTerrainArtifact(write)) return false;
            if (!write.artifact) {
                try {
                    // The reveal has published before this idle readback. Keep
                    // extraction separate from hashing/IDB in the next slice.
                    write.artifact = captureTerrainArtifact(write.canvas, write.bounds, write.dpr, captureTerrainArtifactFields(write.host), terrainArtifactManifest(write.inputs));
                } finally {
                    if (write.ownsCanvas) releaseCanvasBackingStore(write.canvas);
                    write.canvas = null;
                    write.host = null;
                }
                if (!write.artifact) this._discardTerrainArtifactWrite();
                return false;
            }
            const configHash = await write.config;
            if (!this._canPersistTerrainArtifact(write)) return false;
            const key = terrainArtifactKey({ ...write.inputs, configHash });
            const saved = key && await this._terrainArtifactStore.put(key, write.artifact,
                () => this._canPersistTerrainArtifact(write));
            if (!this._canPersistTerrainArtifact(write)) return false;
            if (saved) {
                this._terrainArtifactStats.writes++;
                this._terrainArtifactStats.lastWriteRefusal = null;
            } else {
                this._terrainArtifactStats.lastWriteRefusal = key
                    ? (this._terrainArtifactStore.lastWriteRefusal || 'refused')
                    : 'missing-key';
            }
            this._discardTerrainArtifactWrite();
            return Boolean(saved);
        } catch {
            if (this._terrainArtifactWrite === write) this._discardTerrainArtifactWrite();
            return false;
        }
    },

    _discardTerrainArtifactRead() {
        releaseCanvasBackingStore(this._terrainArtifactRead?.ready?.canvas);
        this._terrainArtifactRead = null;
        this._terrainArtifactReadPromise = null;
        this._terrainArtifactPrefetch = null;
    },

    _discardTerrainArtifactWrite() {
        const write = this._terrainArtifactWrite;
        if (!write) return;
        write.cancelled = true;
        if (write.ownsCanvas) releaseCanvasBackingStore(write.canvas);
        write.canvas = null;
        write.host = null;
        write.artifact = null;
        this._terrainArtifactWrite = null;
    },

    _releaseTerrainArtifactWork() {
        this._terrainArtifactGeneration = (this._terrainArtifactGeneration || 0) + 1;
        clearTimeout(this._terrainBakeRetryTimer);
        this._terrainBakeRetryTimer = null;
        for (const timer of this._terrainRestageRetries?.values() || []) clearTimeout(timer);
        this._terrainRestageRetries?.clear();
        releaseCanvasBackingStore(this._perspectiveTile);
        this._perspectiveTile = null;
        for (const sprite of this._staticPropSprites || []) sprite?.releaseCache?.();
        this._discardTerrainArtifactRead();
        this._discardTerrainArtifactWrite();
        this._terrainArtifactPrefetch = undefined;
        this._terrainArtifactPreparationPending = false;
        this._terrainArtifactNeedsRead = true;
    },

    // B.2 — the resident stand-in no longer has a texture behind it (context
    // loss, eviction): the next terrain request re-bakes the canvas.
    dropTerrainResident() {
        this._terrainResident = null;
        this._discardTerrainArtifactRead();
        this._prepareTerrainArtifactRead();
    },
};
