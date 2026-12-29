import { sourceEnergyFor } from './AtmosphereState.js';
import { lampsLitAt } from './BuildingSprite.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import { canvasGradeMultiply, paintVignetteCells } from './CanvasGrade.js';
import { poolReceiverMask } from './CanvasPoolMask.js';
import { localLightPhaseForLighting } from './gpu/GpuWorldPolicy.js';
import { NEUTRAL_GRADE } from './GradeEvaluator.js';
import { fireBreath, HEARTH_TONE } from './LightSourceRegistry.js';

// Viewport-size gates for the cheap sky/atmosphere/prop paths. CSS pixels, not
// backing pixels: a sharper display is not a bigger scene.
const FAST_ATMOSPHERE_CSS_PIXELS = 800_000;

// C2 — the Canvas fallback grades with the same evaluated grade as the
// resident and hybrid paths. A multiply overlay carries the ambient (exposure
// x gain, with the split tone folded to its mid-weight), the stepped edge and
// the vignette; `_drawAtmosphere` adds the desaturation and lift fills.
export function canvasGradeFor(atmosphere = null) {
    const grade = atmosphere?.lightGrade || NEUTRAL_GRADE;
    const base = canvasGradeMultiply(grade);
    return { grade, base };
}

// The overlay is rebuilt only when its visible colours move a 1/64 step.
function canvasGradeOverlayKey(atmosphere = null) {
    const { grade, base } = canvasGradeFor(atmosphere);
    return [...base, ...grade.vignetteEdge, grade.vignetteAlpha].map(value => Math.round(value * 64)).join(',');
}

export function initializeCanvasPoolLights(renderer) {
    renderer.atmosphereVignetteCache = null;
    renderer.atmosphereVignetteCacheKey = '';
    renderer._fastVignetteStamp = null;
    renderer._fastVignetteStampKey = '';
    renderer._poolLayer = null;
    renderer._poolShadeLayer = null;
    renderer._poolLayerRect = null;
}

export function releaseCanvasPoolLights(renderer) {
    releaseCanvasBackingStore(renderer.atmosphereVignetteCache);
    renderer.atmosphereVignetteCache = null;
    renderer.atmosphereVignetteCacheKey = '';
    releaseCanvasBackingStore(renderer._fastVignetteStamp);
    renderer._fastVignetteStamp = null;
    renderer._fastVignetteStampKey = '';
    releaseCanvasBackingStore(renderer._poolLayer);
    releaseCanvasBackingStore(renderer._poolShadeLayer);
    renderer._poolLayer = null;
    renderer._poolShadeLayer = null;
    renderer._poolLayerRect = null;
}

// Canvas atmosphere vignette stamps and multiplicative light-pool layers
// installed onto IsometricRenderer.prototype.
export const canvasPoolLights = {
    // 1.2 — the light pools, extracted so both the full atmosphere path and
    // the fast-atmosphere wash stamp them. Each pool is a cached `color-dodge`
    // stamp in three dithered art-pixel courses: it multiplies the graded
    // surface in the light's hue (texture shows through) instead of pasting a
    // screen-blended disc. `maxCount` bounds the stamp count; the fast path
    // pre-selects the nearest lights and passes them in. `ctx` is the pool
    // layer from `_beginPoolLayer`.
    _drawLightGlowStamps(ctx, canvas, atmosphere = null, ambientLightSources = null, maxCount = Infinity) {
        if (!this.buildingRenderer) return;
        // `localLightPhase` stays the admission gate (no lamps at noon); 3.1's
        // exposure envelope spill share is the pool energy, as on the GPU.
        // Action-needed lights stay outside the envelope (their own stepped,
        // capped course), as on the GPU.
        const localLightPhase = localLightPhaseForLighting(atmosphere?.lighting);
        if (localLightPhase <= 0.04) return;
        const spill = sourceEnergyFor(atmosphere?.lighting).spill;
        let drawn = 0;
        for (const light of ambientLightSources || this._ambientLightSources(atmosphere)) {
            if (drawn >= maxCount) break;
            if (light.kind && !['point', 'spark', 'orbit'].includes(light.kind)) continue;
            // V5 — Canvas parity is the ground courses only: the stamp lands
            // on the light's foot with the same height term and aperture lobe
            // as the resident loop (no facing, rim or occlusion here).
            const foot = light.ground || light;
            const p = this.camera.worldToScreen(foot.x, foot.y);
            if (p.x < -120 || p.y < -120 || p.x > canvas.width + 120 || p.y > canvas.height + 120) continue;
            const radius = light.radius * this.camera.zoom;
            const energy = (light.attention ? 1 : spill) * (light.intensity || 1);
            const stamp = this._getLightGlowStamp(light, radius, energy, atmosphere);
            this._stampPool(ctx, stamp, p.x, p.y);
            drawn++;
        }
    },

    // 1.2 — Canvas pools land like the resident sum-then-cap: every stamp's
    // dodge block is drawn into one pool layer with `lighten` (the strongest
    // course wins, so overlapping lamps never compound into a bleached white
    // disc) and its multiply block, when it has one, into a white shade
    // layer with `darken`. The shade lands with `multiply`, then the pools
    // with `color-dodge`. Stamped integer rectangles are decomposed into
    // pairwise-disjoint rects so clearing, masking, and landing never scan
    // empty space inside the union bounding box or touch an unused shade layer.
    _poolLayerCanvas(key, canvas, fill) {
        let layer = this[key];
        if (layer && layer.width === canvas.width && layer.height === canvas.height) return layer;
        releaseCanvasBackingStore(layer);
        layer = document.createElement('canvas');
        layer.width = canvas.width;
        layer.height = canvas.height;
        if (fill) {
            const layerCtx = layer.getContext('2d');
            layerCtx.fillStyle = fill;
            layerCtx.fillRect(0, 0, layer.width, layer.height);
        }
        this[key] = layer;
        if (key === '_poolLayer') {
            this._poolLayerRect = null;
            this._poolDirtyDodgeRects = null;
        } else if (key === '_poolShadeLayer') {
            this._poolShadeRect = null;
            this._poolDirtyShadeRects = null;
        } else {
            this._poolLayerRect = null;
        }
        return layer;
    },

    _beginPoolLayer(ctx, canvas) {
        const prevDodgeRects = this._poolDirtyDodgeRects;
        const prevShadeRects = this._poolDirtyShadeRects;
        const prevDodgeBbox = this._poolLayerRect;
        const prevShadeBbox = this._poolShadeRect;
        const prevShadeUsed = this._poolShadeUsed;
        const prevDodgeCanvas = this._poolLayer;
        const dodgeCanvas = this._poolLayerCanvas('_poolLayer', canvas, null);
        const dodge = dodgeCanvas.getContext('2d');
        const transform = ctx.getTransform();

        dodge.setTransform(1, 0, 0, 1, 0, 0);
        dodge.globalCompositeOperation = 'source-over';
        if (dodgeCanvas === prevDodgeCanvas) {
            if (prevDodgeRects && prevDodgeRects.length) {
                for (let i = 0; i < prevDodgeRects.length; i++) {
                    const r = prevDodgeRects[i];
                    dodge.clearRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
                }
            } else if (prevDodgeBbox) {
                dodge.clearRect(
                    prevDodgeBbox.x0,
                    prevDodgeBbox.y0,
                    prevDodgeBbox.x1 - prevDodgeBbox.x0,
                    prevDodgeBbox.y1 - prevDodgeBbox.y0,
                );
            }
        }
        dodge.setTransform(transform);
        dodge.imageSmoothingEnabled = false;
        dodge.globalCompositeOperation = 'lighten';

        let shade = null;
        const existingShade = this._poolShadeLayer;
        if (existingShade) {
            if (existingShade.width !== canvas.width || existingShade.height !== canvas.height) {
                releaseCanvasBackingStore(existingShade);
                this._poolShadeLayer = null;
            } else {
                shade = existingShade.getContext('2d');
                if (prevShadeRects && prevShadeRects.length) {
                    shade.setTransform(1, 0, 0, 1, 0, 0);
                    shade.globalCompositeOperation = 'source-over';
                    shade.fillStyle = '#ffffff';
                    for (let i = 0; i < prevShadeRects.length; i++) {
                        const r = prevShadeRects[i];
                        shade.fillRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
                    }
                } else if (prevShadeUsed && (prevShadeBbox || prevDodgeBbox)) {
                    const s = prevShadeBbox || prevDodgeBbox;
                    shade.setTransform(1, 0, 0, 1, 0, 0);
                    shade.globalCompositeOperation = 'source-over';
                    shade.fillStyle = '#ffffff';
                    shade.fillRect(s.x0, s.y0, s.x1 - s.x0, s.y1 - s.y0);
                }
            }
        }

        this._poolLayerRect = null;
        this._poolShadeRect = null;
        this._poolDirtyDodgeRects = null;
        this._poolDirtyShadeRects = null;
        this._poolShadeUsed = false;
        this._poolShadeReady = false;
        this._poolTransform = transform;
        this._poolDodgeOp = 'lighten';
        this._poolShadeOp = 'darken';
        if (this._poolDodgeStamps) this._poolDodgeStamps.length = 0;
        else this._poolDodgeStamps = [];
        if (this._poolShadeStamps) this._poolShadeStamps.length = 0;
        else this._poolShadeStamps = [];
        this._lightStampFrame = (this._lightStampFrame || 0) + 1;
        this._frameUncachedPoolKeys?.clear?.();
        this._poolFrameGrade = null;
        this._poolFrameReceiver = null;
        const pools = this._poolLayerContexts || (this._poolLayerContexts = {});
        pools.dodge = dodge;
        pools.shade = shade;
        return pools;
    },

    _stampPool(pools, stamp, x, y) {
        const cells = stamp._poolCells || stamp.width;
        const rows = stamp._poolRows || stamp.height;
        const width = cells * stamp._poolCellPx;
        const height = rows * stamp._poolCellPx;
        const left = Math.round(x - width / 2);
        const top = Math.round(y - height / 2);
        const m = this._poolTransform || pools.dodge.getTransform();
        const x0 = Math.max(0, Math.floor(left * m.a + m.e));
        const y0 = Math.max(0, Math.floor(top * m.d + m.f));
        const x1 = Math.min(pools.dodge.canvas.width, Math.ceil((left + width) * m.a + m.e));
        const y1 = Math.min(pools.dodge.canvas.height, Math.ceil((top + height) * m.d + m.f));
        if (x1 <= x0 || y1 <= y0) return;

        // On transparent dodge or opaque-white shade, `source-over` is
        // algebraically identical to `lighten`/`darken` when no earlier stamp
        // touched the rect, avoiding blend math on isolated lamps.
        const axisAligned = m.a > 0 && m.d > 0 && !m.b && !m.c;
        const dodgeStamps = this._poolDodgeStamps || (this._poolDodgeStamps = []);
        let dodgeOp = 'lighten';
        if (axisAligned) {
            let overlaps = false;
            for (let i = 0; i < dodgeStamps.length; i++) {
                const prev = dodgeStamps[i];
                if (x0 < prev.x1 && x1 > prev.x0 && y0 < prev.y1 && y1 > prev.y0) {
                    overlaps = true;
                    break;
                }
            }
            dodgeOp = overlaps ? 'lighten' : 'source-over';
        }
        if (this._poolDodgeOp !== dodgeOp) {
            pools.dodge.globalCompositeOperation = dodgeOp;
            this._poolDodgeOp = dodgeOp;
        }
        pools.dodge.drawImage(stamp, 0, 0, cells, rows, left, top, width, height);

        const bounds = { x0, y0, x1, y1 };
        dodgeStamps.push(bounds);
        const rect = this._poolLayerRect;
        this._poolLayerRect = rect
            ? { x0: Math.min(rect.x0, x0), y0: Math.min(rect.y0, y0), x1: Math.max(rect.x1, x1), y1: Math.max(rect.y1, y1) }
            : { x0, y0, x1, y1 };

        if (stamp._poolShade) {
            if (!this._poolShadeReady) {
                const shade = pools.shade || this._poolLayerCanvas(
                    '_poolShadeLayer',
                    this._poolLayer || pools.dodge.canvas,
                    '#ffffff',
                ).getContext('2d');
                shade.setTransform(m);
                shade.imageSmoothingEnabled = false;
                shade.globalCompositeOperation = 'darken';
                this._poolShadeOp = 'darken';
                pools.shade = shade;
                this._poolShadeReady = true;
            }
            const shadeStamps = this._poolShadeStamps || (this._poolShadeStamps = []);
            let shadeOp = 'darken';
            if (axisAligned) {
                let overlaps = false;
                for (let i = 0; i < shadeStamps.length; i++) {
                    const prev = shadeStamps[i];
                    if (x0 < prev.x1 && x1 > prev.x0 && y0 < prev.y1 && y1 > prev.y0) {
                        overlaps = true;
                        break;
                    }
                }
                shadeOp = overlaps ? 'darken' : 'source-over';
            }
            if (this._poolShadeOp !== shadeOp) {
                pools.shade.globalCompositeOperation = shadeOp;
                this._poolShadeOp = shadeOp;
            }
            pools.shade.drawImage(stamp, cells, 0, cells, rows, left, top, width, height);
            this._poolShadeUsed = true;
            shadeStamps.push(bounds);
            const shadeRect = this._poolShadeRect;
            this._poolShadeRect = shadeRect
                ? { x0: Math.min(shadeRect.x0, x0), y0: Math.min(shadeRect.y0, y0), x1: Math.max(shadeRect.x1, x1), y1: Math.max(shadeRect.y1, y1) }
                : { x0, y0, x1, y1 };
        }
    },

    // Partition the stamped area so blended pixels are landed exactly once.
    _disjointPoolRects(stamps, fallbackRect) {
        if (!stamps || !stamps.length) return fallbackRect ? [fallbackRect] : [];
        const n = stamps.length;
        if (n === 1) {
            const r = stamps[0];
            return [{ x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 }];
        }
        let ys = this._poolSweepYs;
        if (!ys || ys.length < n * 2) {
            ys = new Int32Array(Math.max(64, n * 2));
            this._poolSweepYs = ys;
        }
        const ySlice = ys.subarray(0, n * 2);
        for (let i = 0; i < n; i++) {
            ySlice[i * 2] = stamps[i].y0;
            ySlice[i * 2 + 1] = stamps[i].y1;
        }
        ySlice.sort();
        let yLen = 0;
        for (let i = 0; i < n * 2; i++) {
            if (i === 0 || ySlice[i] !== ySlice[i - 1]) ySlice[yLen++] = ySlice[i];
        }
        const sorted = stamps.slice().sort((a, b) => a.x0 - b.x0);
        const out = [];
        let prevBand = [];
        for (let yi = 0; yi + 1 < yLen; yi++) {
            const y0 = ySlice[yi];
            const y1 = ySlice[yi + 1];
            if (y1 <= y0) continue;
            const curBand = [];
            let cx0 = 0;
            let cx1 = -1;
            for (let i = 0; i < n; i++) {
                const r = sorted[i];
                if (r.y0 > y0 || r.y1 <= y0) continue;
                if (cx1 < 0) {
                    cx0 = r.x0;
                    cx1 = r.x1;
                } else if (r.x0 <= cx1) {
                    if (r.x1 > cx1) cx1 = r.x1;
                } else {
                    curBand.push({ x0: cx0, y0, x1: cx1, y1 });
                    cx0 = r.x0;
                    cx1 = r.x1;
                }
            }
            if (cx1 >= 0) curBand.push({ x0: cx0, y0, x1: cx1, y1 });
            let pIdx = 0;
            const nextPrev = [];
            for (let cIdx = 0; cIdx < curBand.length; cIdx++) {
                const cur = curBand[cIdx];
                while (pIdx < prevBand.length && prevBand[pIdx].x0 < cur.x0) pIdx++;
                if (
                    pIdx < prevBand.length
                    && prevBand[pIdx].x0 === cur.x0
                    && prevBand[pIdx].x1 === cur.x1
                    && prevBand[pIdx].y1 === cur.y0
                ) {
                    prevBand[pIdx].y1 = cur.y1;
                    nextPrev.push(prevBand[pIdx]);
                    pIdx++;
                } else {
                    out.push(cur);
                    nextPrev.push(cur);
                }
            }
            prevBand = nextPrev;
        }
        return out;
    },

    _landPoolLayer(ctx) {
        const rect = this._poolLayerRect;
        if (!rect || !this._poolLayer) return;

        const dodgeRects = this._disjointPoolRects(this._poolDodgeStamps, rect);
        const shadeRects = this._poolShadeUsed
            ? this._disjointPoolRects(this._poolShadeStamps, this._poolShadeRect || rect)
            : null;
        this._poolDirtyDodgeRects = dodgeRects;
        this._poolDirtyShadeRects = shadeRects;

        this._maskPoolLayers(rect, dodgeRects, shadeRects);
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.imageSmoothingEnabled = false;
        if (this._poolShadeUsed && this._poolShadeLayer && shadeRects && shadeRects.length) {
            ctx.globalCompositeOperation = 'multiply';
            for (let i = 0; i < shadeRects.length; i++) {
                const r = shadeRects[i];
                const rw = r.x1 - r.x0;
                const rh = r.y1 - r.y0;
                ctx.drawImage(this._poolShadeLayer, r.x0, r.y0, rw, rh, r.x0, r.y0, rw, rh);
            }
        }
        ctx.globalCompositeOperation = 'color-dodge';
        for (let i = 0; i < dodgeRects.length; i++) {
            const r = dodgeRects[i];
            const rw = r.x1 - r.x0;
            const rh = r.y1 - r.y0;
            ctx.drawImage(this._poolLayer, r.x0, r.y0, rw, rh, r.x0, r.y0, rw, rh);
        }
        ctx.restore();
    },

    // V5 — both pool layers keep only the frame's ground receivers
    // (`poolReceiverMask`: open water, wall faces, roofs and static props
    // drop out; villagers lay their own bodies back in), as the resident
    // light loop's receivers do. The mask is one texel per world px — the
    // pools' own art-pixel grid. Each disjoint stamped integer rectangle is
    // clipped individually so `destination-in` only touches stamped pixels and
    // never scans the full viewport or an unused shade layer.
    _maskPoolLayers(rect, dodgeRects = null, shadeRects = null) {
        const pools = this._poolLayerContexts;
        if (!pools?.dodge) return;
        const dpr = this._screenDpr?.() || 1;
        const topLeft = this.camera.screenToWorld(rect.x0 / dpr, rect.y0 / dpr);
        const bottomRight = this.camera.screenToWorld(rect.x1 / dpr, rect.y1 / dpr);
        const mask = poolReceiverMask(this, {
            x0: Math.min(topLeft.x, bottomRight.x),
            y0: Math.min(topLeft.y, bottomRight.y),
            x1: Math.max(topLeft.x, bottomRight.x),
            y1: Math.max(topLeft.y, bottomRight.y),
        });
        if (!mask) return;
        const maskLayer = (layerCtx, rects) => {
            if (!layerCtx || !rects || !rects.length) return;
            layerCtx.save();
            layerCtx.setTransform(1, 0, 0, 1, 0, 0);
            layerCtx.imageSmoothingEnabled = false;
            layerCtx.globalCompositeOperation = 'destination-in';
            for (let i = 0; i < rects.length; i++) {
                const r = rects[i];
                layerCtx.save();
                layerCtx.beginPath();
                layerCtx.rect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
                layerCtx.clip();
                this.camera.applyTransform(layerCtx);
                layerCtx.drawImage(mask.canvas, mask.x, mask.y);
                layerCtx.restore();
            }
            layerCtx.restore();
        };
        maskLayer(pools.dodge, dodgeRects || [rect]);
        if (this._poolShadeUsed && pools.shade) {
            maskLayer(pools.shade, shadeRects || [rect]);
        }
    },

    // C3 — torchlight at the baked lantern/brazier props, as the same stepped
    // multiplicative pools as every other emitter (1.2). Energy tracks the
    // beacon (night) factor x the envelope spill; braziers breathe in the 2.6
    // fire quanta (the same beat and id as their light record), lanterns hold
    // steady, and reduced motion holds every one at 1.
    // Only runs in the full atmosphere path (the fast path drops them by
    // design — that's E3's territory). `ctx` is the pool layer.
    _drawLanternGlows(ctx, canvas, atmosphere = null) {
        if (!lampsLitAt(atmosphere || this._lastAtmosphere)) return;
        const nightFactor = this._lanternNightFactor(atmosphere);
        if (nightFactor <= 0.05) return;
        const spill = sourceEnergyFor(atmosphere?.lighting).spill;
        const sources = this._litLanternGlowSources();
        if (!sources.length) return;

        const zoom = this.camera?.zoom || 1;
        const radius = Math.max(9, Math.round(14 * zoom));
        const motionTimeMs = this.motionTimeMs;
        const light = this._lanternPoolLight || (this._lanternPoolLight = {
            id: 'prop-lantern', kind: 'point', color: '#ffd56a', radius: 14,
        });

        for (const src of sources) {
            const p = this.camera.worldToScreen(src.x, src.y);
            if (p.x < -radius || p.y < -radius || p.x > canvas.width + radius || p.y > canvas.height + radius) continue;
            const breath = src.fixture === 'brazier'
                ? fireBreath(motionTimeMs, `village.brazier.${src.tileX}.${src.tileY}`, this.motionScale)
                : 1;
            const stamp = this._getLightGlowStamp(light, radius, nightFactor * spill * breath, atmosphere);
            this._stampPool(ctx, stamp, p.x, p.y);
        }
        // The hearths' smaller, dimmer pools (never breathing: no fire here
        // but the bonfire, which holds its static frame).
        const hearthRadius = Math.max(7, Math.round(10 * zoom));
        const hearthLight = this._hearthPoolLight || (this._hearthPoolLight = {
            id: 'prop-hearth', kind: 'point', color: HEARTH_TONE, radius: 10,
        });
        for (const src of this._hearthLightSources(atmosphere?.lighting)) {
            const p = this.camera.worldToScreen(src.ground.x, src.ground.y);
            if (p.x < -hearthRadius || p.y < -hearthRadius || p.x > canvas.width + hearthRadius || p.y > canvas.height + hearthRadius) continue;
            const stamp = this._getLightGlowStamp(hearthLight, hearthRadius, nightFactor * spill * 0.6, atmosphere);
            this._stampPool(ctx, stamp, p.x, p.y);
        }
    },

    _shouldUseFastAtmosphere() {
        const cssPixels = this._screenWidth() * this._screenHeight();
        return cssPixels >= FAST_ATMOSPHERE_CSS_PIXELS && (this.camera?.zoom || 1) >= 1.5;
    },

    // 5.1 — quarter-size cached multiply overlay for the fast atmosphere path.
    // The base grade times the resident vignette's dithered courses, a texel per
    // vignette cell; _getAtmosphereVignette is its full-size copy.
    _getFastVignetteStamp(canvas, atmosphere = null) {
        const width = Math.max(1, Math.round(canvas.width / 4));
        const height = Math.max(1, Math.round(canvas.height / 4));
        const cacheKey = `${width}x${height}|${canvasGradeOverlayKey(atmosphere)}`;
        if (this._fastVignetteStamp && this._fastVignetteStampKey === cacheKey) {
            return this._fastVignetteStamp;
        }

        releaseCanvasBackingStore(this._fastVignetteStamp);
        const stamp = document.createElement('canvas');
        stamp.width = width;
        stamp.height = height;
        const { grade, base } = canvasGradeFor(atmosphere);
        paintVignetteCells(stamp.getContext('2d'), canvas.width, canvas.height, grade, base);

        this._fastVignetteStamp = stamp;
        this._fastVignetteStampKey = cacheKey;
        return stamp;
    },

    // E3 — pick the nearest visible lights to the viewport centre (after
    // culling) and stamp them via the shared additive helper. No new cache
    // surfaces; reuses _getLightGlowStamp.
    _drawFastPathLightGlows(ctx, canvas, atmosphere = null, ambientLightSources = null) {
        if (!this.buildingRenderer) return;
        const sources = ambientLightSources || this._ambientLightSources(atmosphere);
        const cx = canvas.width / 2;
        const cy = canvas.height / 2;
        const visible = [];
        for (const light of sources) {
            if (light.kind && !['point', 'spark', 'orbit'].includes(light.kind)) continue;
            const p = this.camera.worldToScreen(light.x, light.y);
            if (p.x < -120 || p.y < -120 || p.x > canvas.width + 120 || p.y > canvas.height + 120) continue;
            visible.push({ light, d2: (p.x - cx) ** 2 + (p.y - cy) ** 2 });
        }
        if (!visible.length) return;
        visible.sort((a, b) => (
            Number(Boolean(b.light.attention)) - Number(Boolean(a.light.attention))
            || (Number(b.light.priority) || 0) - (Number(a.light.priority) || 0)
            || a.d2 - b.d2
        ));
        let protectedCount = 0;
        while (protectedCount < visible.length && visible[protectedCount].light.attention) protectedCount++;
        const nearest = visible.slice(0, Math.max(12, protectedCount)).map(v => v.light);
        const pools = this._beginPoolLayer(ctx, canvas);
        this._drawLightGlowStamps(pools, canvas, atmosphere, nearest);
        this._landPoolLayer(ctx);
    },

    _getAtmosphereVignette(canvas, atmosphere = null) {
        const dpr = this._screenDpr();
        const cacheKey = `${canvas.width}x${canvas.height}@${dpr}|${canvasGradeOverlayKey(atmosphere)}`;
        if (this.atmosphereVignetteCache && this.atmosphereVignetteCacheKey === cacheKey) {
            return this.atmosphereVignetteCache;
        }

        releaseCanvasBackingStore(this.atmosphereVignetteCache);
        const overlay = document.createElement('canvas');
        overlay.width = Math.max(1, Math.round(canvas.width * dpr));
        overlay.height = Math.max(1, Math.round(canvas.height * dpr));
        const overlayCtx = overlay.getContext('2d');
        overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

        // E1 — the overlay is a brightness *multiplier*, blitted with a
        // `multiply` composite in _drawAtmosphere. Every pixel is an opaque
        // multiplier colour: near-white leaves the scene untouched, darker/warm
        // values grade it, darkening toward the edges (the vignette).
        overlayCtx.imageSmoothingEnabled = false;
        overlayCtx.drawImage(this._getFastVignetteStamp(canvas, atmosphere), 0, 0, canvas.width, canvas.height);

        this.atmosphereVignetteCache = overlay;
        this.atmosphereVignetteCacheKey = cacheKey;
        return overlay;
    },
};
