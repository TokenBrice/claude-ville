// Living Isle W8.5b (AD-P10) + v0.69 E2 — the isle landmarks: the windmill and
// the modular N-provider Runic Tide-Terrace (DISTRICT_PROPS `landmark`).
//
// They are not places: no occupancy, label, gate or session reading of any
// kind (V3). Each standing landmark is a sorted StaticPropSprite (tall, among
// the trees) whose placement carries `walkBlock`, so no body ever stands on or
// behind one. The windmill is scenery and moves from the environment only; the
// Runic Tide-Terrace is the multi-provider account quota monument and reads
// `/api/usage` alone:
//
// - The windmill's sails (`prop.windmillSails`, 8 frames of the cross turned
//   11.25° a step, MB-7) advance one frame per 125 ms (8 fps in gusts) or
//   300 ms (~3.3 fps in steady breeze) only while wind crosses the mill; calm
//   air holds the frame they stopped on, and reduced motion (`motionScale <= 0`)
//   holds frame 0.
// - The Runic Tide-Terrace (v0.69 E2, standing on its own offshore tide-island
//   northeast of the village) sets a rocky tide-island & weathered ashlar
//   sundial terrace base (`prop.quotaTerraceApron`, `layer: 'sorted'`,
//   `terraceBase: true`, `walkBlock: false`) beneath
//   one modular `prop.quotaPillar` per provider in `QUOTA_TERRACE_PROVIDERS`
//   (Claude, Codex, GLM, Antigravity). Each pillar stamps its own cell from
//   `prop.quotaPillarStrip` into its recessed 5-course runic gauge channel via
//   an offscreen composite cached in-place (`_gpuCacheRevision` bumps with
//   zero GPU `textureKey` churn):
//   - `l0`–`l5`: 5 bold runic crystal courses showing weekly quota left
//   - `unknown`: draped woven linen shroud veil
//   - `limit`: calm lavender wax-seal ribbon
//   - `peak`: C4 cream weekly-reset refill flash (150 ms) followed by 150 ms/step
//     climb up to the new level (`medium` band; instant under reduced motion)
//   - MB-5 (`slow` band): while a provider's spend rose within the last 10 min
//     (`quotaDraining`), its pillar cycles 3 baked trickle/shimmer phases at
//     2 fps (500 ms); reduced motion keeps the static cell.
// - W1-D 1.10 — both keep a light in at night, on the village lamp clock only
//   (`villageLampsLit`; never occupancy or quota): the windmill's doorway and
//   windows, and each quota pillar's stone lantern-crown soffit (strictly off
//   the gauge channel) carry `.emissive.png` sidecars gated by `emitterGate`.

import { StaticPropSprite } from './StaticPropDrawables.js';
import { SpriteRenderer } from './SpriteRenderer.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import { baseWindX, windAt } from './Wind.js';
import { DISTRICT_PROPS, QUOTA_TERRACE_CENTER, QUOTA_TERRACE_PROVIDERS } from '../../config/scenery.js';
import { tileToWorld } from './Projection.js';
import {
    QUOTA_PILLAR_STATES,
    QUOTA_PILLAR_STREAM_PHASES,
    QUOTA_PILLAR_STRIP_FRAME,
    QUOTA_PILLAR_STRIP_ORIGIN,
    quotaDrainStep,
    quotaDraining,
    quotaPillarKey,
    quotaPillarReadings,
    quotaPillarStateCell,
    quotaPillarStreamCell,
    quotaPillarTooltip,
} from './QuotaTerrace.js';

const WINDMILL_SAIL_HUB = Object.freeze([50, 86]); // windmill base-local px
export const QUOTA_PILLAR_ID = 'prop.quotaPillar';
export const QUOTA_PILLAR_STRIP_ID = 'prop.quotaPillarStrip';
export const QUOTA_TERRACE_APRON_ID = 'prop.quotaTerraceApron';
// Summit deck elevation (sprite px above sea level) baked into
// `prop.quotaTerraceApron.occluder.png` and `manifest.yaml` (`elevation.top`).
// Standing pillars inherit this as `supportH` so WebGPU Frontier `depth32float`
// and `ShadeField` place them on top of the rocky island rather than at h = 0.
export const QUOTA_TERRACE_DECK_HEIGHT = 58;
export {
    QUOTA_PILLAR_STATES,
    QUOTA_PILLAR_STREAM_PHASES,
    QUOTA_PILLAR_STRIP_FRAME,
    QUOTA_PILLAR_STRIP_ORIGIN,
    quotaPillarStateCell,
    quotaPillarStreamCell,
};

const PILLAR_PEAK_MS = 150;
const PILLAR_STEP_MS = 150;
const PILLAR_STREAM_STEP_MS = 500; // 2 fps
const SAIL_FRAMES = 8;
const SAIL_FRAME_PX = 112;
const SAIL_STEP_MS = 125; // 8 fps in gusts
const SAIL_BREEZE_STEP_MS = 300; // ~3.3 fps in steady breeze (2–4 fps, relaxed 2026-11-23)
const SAIL_CALM = 0.15; // knot wind below this is still air (pennants rest too)

const LANDMARK_PROPS = Object.freeze(DISTRICT_PROPS.filter((prop) => prop.landmark));
const TERRACE_BASE_PROP = DISTRICT_PROPS.find((prop) => prop.terraceBase) || null;

// W1-D 1.10 — night pools on the village lamp clock (`lamps` fixtures).
// Windmill casts from its doorway; the Runic Tide-Terrace casts a wide warm
// lantern wash across its full crescent apron from the front sundial axis so
// all four pillars (including Claude and Antigravity on the wings) read cleanly.
const LANDMARK_LIGHT_RADIUS = 36;
const LANDMARK_LIGHTS = Object.freeze({
    'prop.windmill': Object.freeze({ foot: Object.freeze([-0.25, 0.5]), height: 16, intensity: 0.62 }),
    'prop.quotaTerraceApron': Object.freeze({ foot: Object.freeze([0.22, 0.22]), height: 44, radius: 74, intensity: 0.50 }),
});
const LANDMARK_LIGHT_COLOR = '#ffc95e';

function lampsLit(host) {
    return host?.villageLampsLit?.() === true;
}

function glowKey(host, id) {
    return host?.assets?.getCompanion?.(id, 'emissive') ? '1' : '0';
}

function companionKey(host, id, channel) {
    return host?.assets?.getCompanion?.(id, channel) ? '1' : '0';
}

function boundsFor(assets, id, extraLeft = 0) {
    const dims = assets?.getDims?.(id) || { w: 64, h: 64 };
    const [ax, ay] = assets?.getAnchor?.(id) || [dims.w / 2, dims.h];
    return {
        left: -ax - extraLeft,
        right: dims.w - ax,
        top: -ay,
        bottom: dims.h - ay,
        splitY: -16,
    };
}

class WindmillSprite extends StaticPropSprite {
    constructor(host, prop) {
        super({
            tileX: prop.tileX,
            tileY: prop.tileY,
            id: prop.id,
            bounds: boundsFor(host.assets, prop.id, 8),
            splitForOcclusion: false,
            materialClass: 'stone',
            drawFn: (ctx, x, y) => this._paint(ctx, x, y, this._paintFrame),
            channels: { emissive: (ctx, x, y) => this._paintGlow(ctx, x, y, this._paintFrame) },
        });
        this.host = host;
        this.emitterGate = () => (lampsLit(host) ? 1 : 0);
        this._glowKey = '';
        this._paintFrame = 0;
        this._sailFrame = 0;
        this._sailStepAt = -Infinity;
        this._wind = { x: 0, gust: 0 };
        this._frames = new Array(SAIL_FRAMES).fill(null);
        this._snowKey = '';
        // Surface-v1: the tower's relief page with each sail frame's texels
        // cleared (`surfacePageFor`), per (page, frame).
        this._sailSurfacePages = new Array(SAIL_FRAMES).fill(null);
        this._sailSurfaceSource = null;
    }

    /** The sail frame now: steady-breeze + gust-accelerated, calm-held, frame 0 under reduced motion. */
    sailFrame() {
        const host = this.host;
        if (!((host.motionScale ?? 1) > 0)) return 0;
        const weather = host._lastAtmosphere?.weather;
        if (Math.abs(baseWindX(weather)) < SAIL_CALM) return this._sailFrame;
        const t = host.motionTimeMs || 0;
        if (t < this._sailStepAt) this._sailStepAt = -Infinity; // clock reset
        const gust = windAt(this.x, this.y, t, weather, this._wind).gust;
        const stepMs = gust > 0 ? SAIL_STEP_MS : SAIL_BREEZE_STEP_MS;
        if (t - this._sailStepAt >= stepMs) {
            this._sailFrame = (this._sailFrame + 1) % SAIL_FRAMES;
            this._sailStepAt = t;
        }
        return this._sailFrame;
    }

    draw(ctx) {
        const frame = this._getCachedCanvas();
        if (!frame) {
            this._paint(ctx, this.x, this.y, this.sailFrame());
            return;
        }
        ctx.save();
        SpriteRenderer.disableSmoothing(ctx);
        ctx.drawImage(frame.canvas, frame.x, frame.y);
        ctx.restore();
    }

    _getCachedCanvas(zoom) {
        const snowKey = this.host.propWinter?.key || '0';
        const glow = glowKey(this.host, this.id);
        if (snowKey !== this._snowKey || glow !== this._glowKey) {
            this._snowKey = snowKey;
            this._glowKey = glow;
            this._releaseFrames();
            this._gpuCacheRevision++;
        }
        const f = this.sailFrame();
        if (this._frames[f]) return this._frames[f];
        if (!this.host.assets?.get?.('prop.windmillSails')) return null;
        this._paintFrame = f;
        this._cacheCanvas = null;
        const cached = super._getCachedCanvas(zoom);
        this._cacheCanvas = null;
        if (!cached) return null;
        cached.textureKey = `prop.windmill:${this.tileX},${this.tileY}:sails${f}`;
        cached.sailFrame = f;
        this._frames[f] = cached;
        return cached;
    }

    _paint(ctx, x, y, frame) {
        const host = this.host;
        host._drawPropContactShadow?.(ctx, x, y, this.id, this.tileX, this.tileY);
        const winter = host.propWinter?.image?.(this.id) || null;
        host.sprites?.drawSprite(ctx, this.id, x, y, winter ? { image: winter } : undefined);
        const sails = host.assets?.get?.('prop.windmillSails');
        if (!sails) return;
        const [ax, ay] = host.assets.getAnchor(this.id);
        const ox = Math.round(x) - ax + WINDMILL_SAIL_HUB[0] - SAIL_FRAME_PX / 2;
        const oy = Math.round(y) - ay + WINDMILL_SAIL_HUB[1] - SAIL_FRAME_PX / 2;
        ctx.drawImage(sails, frame * SAIL_FRAME_PX, 0, SAIL_FRAME_PX, SAIL_FRAME_PX, ox, oy, SAIL_FRAME_PX, SAIL_FRAME_PX);
    }

    /**
     * Surface-v1 — the tower's static `prop.windmill.surface.png` describes
     * the masonry only; the sails turn over it. The resident pass reads, for
     * the cached frame `cached.sailFrame`, a copy of that page whose texels
     * under the frame's opaque sail texels are cleared (no relief, no AO), so
     * the sails keep their own flat light while the tower keeps its normals.
     * `dx`, `dy`: the sprite origin inside the page. Returns `{ page, key }`
     * (a distinct key per frame, so each uploads its own texture) or null.
     */
    surfacePageFor(page, dx = 0, dy = 0, cached = null) {
        const frame = cached?.sailFrame;
        const sails = this.host.assets?.get?.('prop.windmillSails');
        if (!Number.isInteger(frame) || !sails || !page || typeof document === 'undefined') return null;
        if (this._sailSurfaceSource !== page) {
            this._releaseSurfacePages();
            this._sailSurfaceSource = page;
        }
        if (this._sailSurfacePages[frame]) return this._sailSurfacePages[frame];
        const w = page.naturalWidth || page.width || 0;
        const h = page.naturalHeight || page.height || 0;
        if (!(w > 0) || !(h > 0)) return null;
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
            releaseCanvasBackingStore(canvas);
            return null;
        }
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(page, 0, 0);
        // The sail frame alone, at its sprite-local placement (`_paint`).
        const mask = document.createElement('canvas');
        mask.width = SAIL_FRAME_PX;
        mask.height = SAIL_FRAME_PX;
        let sail;
        try {
            const mctx = mask.getContext('2d', { willReadFrequently: true });
            if (!mctx) return null;
            mctx.imageSmoothingEnabled = false;
            mctx.drawImage(sails, frame * SAIL_FRAME_PX, 0, SAIL_FRAME_PX, SAIL_FRAME_PX, 0, 0, SAIL_FRAME_PX, SAIL_FRAME_PX);
            sail = mctx.getImageData(0, 0, SAIL_FRAME_PX, SAIL_FRAME_PX).data;
        } finally {
            releaseCanvasBackingStore(mask);
            if (!sail) releaseCanvasBackingStore(canvas);
        }
        const image = ctx.getImageData(0, 0, w, h);
        const data = image.data;
        const ox = WINDMILL_SAIL_HUB[0] - SAIL_FRAME_PX / 2 + dx;
        const oy = WINDMILL_SAIL_HUB[1] - SAIL_FRAME_PX / 2 + dy;
        for (let v = 0; v < SAIL_FRAME_PX; v++) {
            const py = oy + v;
            if (py < 0 || py >= h) continue;
            for (let u = 0; u < SAIL_FRAME_PX; u++) {
                const px = ox + u;
                if (px < 0 || px >= w || sail[(v * SAIL_FRAME_PX + u) * 4 + 3] === 0) continue;
                const at = (py * w + px) * 4;
                data[at] = 0;
                data[at + 1] = 0;
                data[at + 2] = 0;
                data[at + 3] = 0;
            }
        }
        ctx.putImageData(image, 0, 0);
        const out = { page: canvas, key: `prop.windmill#sails${frame}` };
        this._sailSurfacePages[frame] = out;
        return out;
    }

    _paintGlow(ctx, x, y, frame) {
        const host = this.host;
        if (!host.sprites?.drawCompanion?.(ctx, this.id, 'emissive', x, y)) return;
        const sails = host.assets?.get?.('prop.windmillSails');
        if (!sails) return;
        const [ax, ay] = host.assets.getAnchor(this.id);
        const ox = Math.round(x) - ax + WINDMILL_SAIL_HUB[0] - SAIL_FRAME_PX / 2;
        const oy = Math.round(y) - ay + WINDMILL_SAIL_HUB[1] - SAIL_FRAME_PX / 2;
        ctx.save();
        ctx.globalCompositeOperation = 'destination-out';
        ctx.drawImage(sails, frame * SAIL_FRAME_PX, 0, SAIL_FRAME_PX, SAIL_FRAME_PX, ox, oy, SAIL_FRAME_PX, SAIL_FRAME_PX);
        ctx.restore();
    }

    _releaseFrames() {
        for (const frame of this._frames) {
            releaseCanvasBackingStore(frame?.canvas);
            releaseCanvasBackingStore(frame?.emissive);
        }
        this._frames.fill(null);
        this._alphaMask = null;
    }

    _releaseSurfacePages() {
        for (const entry of this._sailSurfacePages) releaseCanvasBackingStore(entry?.page);
        this._sailSurfacePages.fill(null);
        this._sailSurfaceSource = null;
    }

    releaseCache() {
        super.releaseCache();
        this._releaseFrames();
        this._releaseSurfacePages();
    }
}

function keyLevel(key) {
    if (key === 'limit') return 0;
    return /^l\d$/.test(key) ? Number(key.slice(1)) : null;
}

class QuotaPillarSprite extends StaticPropSprite {
    constructor(host, prop, reading) {
        super({
            tileX: prop.tileX,
            tileY: prop.tileY,
            id: prop.id,
            bounds: boundsFor(host.assets, prop.id),
            splitForOcclusion: false,
            materialClass: 'stone',
            drawFn: (ctx, x, y) => this._paint(ctx, x, y),
            channels: {
                emissive: (ctx, x, y) => this._paintEmissive(ctx, x, y),
                material: (ctx, x, y) => host.sprites?.drawCompanion?.(ctx, prop.id, 'material', x, y),
                occluder: (ctx, x, y) => host.sprites?.drawCompanion?.(ctx, prop.id, 'occluder', x, y),
            },
        });
        this.host = host;
        this.provider = prop.provider;
        const apronTop = host?.assets?.getEntry?.(QUOTA_TERRACE_APRON_ID)?.elevation?.top;
        this.supportH = Number.isFinite(apronTop) ? apronTop : QUOTA_TERRACE_DECK_HEIGHT;
        this.emitterGate = () => (lampsLit(host) ? 1 : 0);
        this._shownGlow = '';
        this._shownStripGlow = '';
        this._shownMaterial = '';
        this._shownOccluder = '';
        this._shownLamps = false;
        this._shownSnow = '';
        this._target = 'unknown';
        this._moment = null;
        this._shown = 'unknown';
        this._shownPhase = null;
        this._drain = null;
        this.setReading(reading);
    }

    /** MB-5 — the drain record (`quotaDrainStep`) the trickle shimmer runs on. */
    setDrain(drain) {
        this._drain = drain || null;
    }

    /**
     * MB-5 — this pillar's running spend phase now, or null: its provider
     * drains, quota remains (`l1`–`l5`, no reset moment playing) and motion is on.
     */
    streamPhase(now = Date.now()) {
        if (!((this.host.motionScale ?? 1) > 0) || this._moment) return null;
        if (!(keyLevel(this._target) > 0) || !quotaDraining(this._drain, this.provider, now)) return null;
        return Math.floor((this.host.motionTimeMs || 0) / PILLAR_STREAM_STEP_MS) % QUOTA_PILLAR_STREAM_PHASES;
    }

    /** Update reading; returns true when the target strip state changed. */
    setReading(reading) {
        const motion = (this.host.motionScale ?? 1) > 0;
        const key = quotaPillarKey(reading);
        if (key === this._target) return false;
        const from = keyLevel(this._target);
        const to = keyLevel(key);
        this._moment = motion && from !== null && to !== null && to > from
            ? { from, to, at: this.host.motionTimeMs || 0 }
            : null;
        this._target = key;
        return true;
    }

    /** Current drawn strip state key: steady reading, or the active reset-refill step. */
    pillarKey() {
        const moment = this._moment;
        if (!moment) return this._target;
        const t = (this.host.motionTimeMs || 0) - moment.at;
        const level = moment.from + 1 + Math.floor((t - PILLAR_PEAK_MS) / PILLAR_STEP_MS);
        if (!((this.host.motionScale ?? 1) > 0) || t < 0 || level >= moment.to) {
            this._moment = null;
            return this._target;
        }
        return t < PILLAR_PEAK_MS ? 'peak' : `l${level}`;
    }

    draw(ctx) {
        const cached = this._getCachedCanvas();
        if (!cached) {
            this._paint(ctx, this.x, this.y);
            return;
        }
        ctx.save();
        SpriteRenderer.disableSmoothing(ctx);
        ctx.drawImage(cached.canvas, cached.x, cached.y);
        ctx.restore();
    }

    // Zero-alloc in-place repaint: retains the color, emissive, material, and
    // occluder canvases across shimmer ticks, level changes, snow buckets, and
    // night transitions. Shimmer ticks (2 fps) repaint ONLY the color canvas in
    // place; emissive rebuilds only when level/state/lampsLit/companion changes,
    // and material/occluder stay static once their companions are loaded.
    _repaintChannelCanvas(canvas, paintFn) {
        if (!canvas || typeof paintFn !== 'function') return;
        const ctx = canvas.getContext?.('2d', { willReadFrequently: true });
        if (!ctx) return;
        const originX = -(this.x + this.bounds.left - 8);
        const originY = -(this.y + this.bounds.top - 8);
        ctx.save?.();
        ctx.setTransform?.(1, 0, 0, 1, 0, 0);
        ctx.clearRect?.(0, 0, canvas.width, canvas.height);
        SpriteRenderer.disableSmoothing(ctx);
        ctx.translate?.(originX, originY);
        paintFn(ctx, this.x, this.y);
        ctx.restore?.();
    }

    _getCachedCanvas(zoom) {
        if (!this.host.assets?.get?.(QUOTA_PILLAR_STRIP_ID)) return null;
        const snowKey = this.host.propWinter?.key || '0';
        const glow = glowKey(this.host, this.id);
        const stripGlow = glowKey(this.host, QUOTA_PILLAR_STRIP_ID);
        const matKey = companionKey(this.host, this.id, 'material');
        const occKey = companionKey(this.host, this.id, 'occluder');
        const lampsNow = lampsLit(this.host);
        const key = this.pillarKey();
        const phase = this.streamPhase();

        if (!this._cacheCanvas) {
            this._shownSnow = snowKey;
            this._shownGlow = glow;
            this._shownStripGlow = stripGlow;
            this._shownMaterial = matKey;
            this._shownOccluder = occKey;
            this._shownLamps = lampsNow;
            this._shown = key;
            this._shownPhase = phase;
            return super._getCachedCanvas(zoom);
        }

        const colorDirty = snowKey !== this._shownSnow || key !== this._shown || phase !== this._shownPhase;
        const emissiveDirty = glow !== this._shownGlow || stripGlow !== this._shownStripGlow
            || key !== this._shown || lampsNow !== this._shownLamps;
        const materialDirty = matKey !== this._shownMaterial;
        const occluderDirty = occKey !== this._shownOccluder;

        if (!colorDirty && !emissiveDirty && !materialDirty && !occluderDirty) {
            return this._cacheCanvas;
        }

        this._shownSnow = snowKey;
        this._shownGlow = glow;
        this._shownStripGlow = stripGlow;
        this._shownMaterial = matKey;
        this._shownOccluder = occKey;
        this._shownLamps = lampsNow;
        this._shown = key;
        this._shownPhase = phase;

        if (colorDirty) {
            this._repaintChannelCanvas(this._cacheCanvas.canvas, (ctx, x, y) => this._paint(ctx, x, y));
            this._alphaMask = null;
        }
        if (emissiveDirty && this._cacheCanvas.emissive) {
            this._repaintChannelCanvas(this._cacheCanvas.emissive, (ctx, x, y) => this._paintEmissive(ctx, x, y));
        }
        if (materialDirty && this._cacheCanvas.material) {
            this._repaintChannelCanvas(
                this._cacheCanvas.material,
                (ctx, x, y) => this.host.sprites?.drawCompanion?.(ctx, this.id, 'material', x, y),
            );
        }
        if (occluderDirty && this._cacheCanvas.occluder) {
            this._repaintChannelCanvas(
                this._cacheCanvas.occluder,
                (ctx, x, y) => this.host.sprites?.drawCompanion?.(ctx, this.id, 'occluder', x, y),
            );
        }
        this._gpuCacheRevision++;
        return this._cacheCanvas;
    }

    _paint(ctx, x, y) {
        const host = this.host;
        host._drawPropContactShadow?.(ctx, x, y, this.id, this.tileX, this.tileY);
        const winter = host.propWinter?.image?.(this.id) || null;
        host.sprites?.drawSprite(ctx, this.id, x, y, winter ? { image: winter } : undefined);
        const strip = host.assets?.get?.(QUOTA_PILLAR_STRIP_ID);
        if (!strip) return;
        const [ax, ay] = host.assets.getAnchor(this.id);
        const [fw, fh] = QUOTA_PILLAR_STRIP_FRAME;
        const [ox, oy] = QUOTA_PILLAR_STRIP_ORIGIN;
        const phase = this._shownPhase;
        const level = keyLevel(this._shown);
        const cell = phase !== null && level > 0
            ? quotaPillarStreamCell(this.provider, level, phase)
            : quotaPillarStateCell(this.provider, this._shown);
        ctx.drawImage(strip, cell * fw, 0, fw, fh, Math.round(x) - ax + ox, Math.round(y) - ay + oy, fw, fh);
    }

    _paintEmissive(ctx, x, y) {
        const host = this.host;
        // Crown lantern soffit glass (gated by emitterGate at night; daytime glass reflection).
        host.sprites?.drawCompanion?.(ctx, this.id, 'emissive', x, y);
        // Lit crystal courses / peak / LIMIT seal glow softly ONLY at night when
        // village lamps are lit (keeping daytime crystal albedo free of unlit-glass
        // sky tinting, and keeping l0 & unknown completely dark).
        if (!lampsLit(host)) return;
        const stripEmissive = host.assets?.getCompanion?.(QUOTA_PILLAR_STRIP_ID, 'emissive');
        if (!stripEmissive) return;
        const [ax, ay] = host.assets.getAnchor(this.id);
        const [fw, fh] = QUOTA_PILLAR_STRIP_FRAME;
        const [ox, oy] = QUOTA_PILLAR_STRIP_ORIGIN;
        const cell = quotaPillarStateCell(this.provider, this._shown);
        ctx.drawImage(stripEmissive, cell * fw, 0, fw, fh, Math.round(x) - ax + ox, Math.round(y) - ay + oy, fw, fh);
    }
}

function plainSprite(host, prop) {
    return new StaticPropSprite({
        tileX: prop.tileX,
        tileY: prop.tileY,
        id: prop.id,
        bounds: boundsFor(host.assets, prop.id),
        splitForOcclusion: false,
        materialClass: 'stone',
        drawFn: (ctx, x, y) => {
            host._drawPropContactShadow?.(ctx, x, y, prop.id, prop.tileX, prop.tileY);
            const winter = host.propWinter?.image?.(prop.id) || null;
            host.sprites?.drawSprite(ctx, prop.id, x, y, winter ? { image: winter } : undefined);
        },
    });
}

// Offshore Runic Tide-Island base (`prop.quotaTerraceApron`): renders as a
// sorted sprite strictly behind the four quota pillars (so open-sea waves and
// sun paths never overpaint the rocky island) with full material/occluder
// channels and in-place PropWinter invalidation (zero GPU textureKey churn).
class QuotaTerraceApronSprite extends StaticPropSprite {
    constructor(host, prop) {
        const center = tileToWorld(prop.tileX, prop.tileY);
        super({
            tileX: prop.tileX,
            tileY: prop.tileY,
            id: prop.id,
            sortY: Math.round(center.y) - 16,
            bounds: boundsFor(host.assets, prop.id),
            splitForOcclusion: false,
            materialClass: 'stone',
            drawFn: (ctx, x, y) => this._paint(ctx, x, y),
            channels: {
                material: (ctx, x, y) => host.sprites?.drawCompanion?.(ctx, prop.id, 'material', x, y),
                occluder: (ctx, x, y) => host.sprites?.drawCompanion?.(ctx, prop.id, 'occluder', x, y),
            },
        });
        this.host = host;
        this._shownSnow = '';
        this._shownMaterial = '';
        this._shownOccluder = '';
    }

    draw(ctx) {
        const cached = this._getCachedCanvas();
        if (!cached) {
            this._paint(ctx, this.x, this.y);
            return;
        }
        ctx.save();
        SpriteRenderer.disableSmoothing(ctx);
        ctx.drawImage(cached.canvas, cached.x, cached.y);
        ctx.restore();
    }

    _repaintChannelCanvas(canvas, paintFn) {
        if (!canvas || typeof paintFn !== 'function') return;
        const ctx = canvas.getContext?.('2d', { willReadFrequently: true });
        if (!ctx) return;
        const originX = -(this.x + this.bounds.left - 8);
        const originY = -(this.y + this.bounds.top - 8);
        ctx.save?.();
        ctx.setTransform?.(1, 0, 0, 1, 0, 0);
        ctx.clearRect?.(0, 0, canvas.width, canvas.height);
        SpriteRenderer.disableSmoothing(ctx);
        ctx.translate?.(originX, originY);
        paintFn(ctx, this.x, this.y);
        ctx.restore?.();
    }

    _getCachedCanvas(zoom) {
        if (!this.host.assets?.get?.(this.id)) return null;
        const snowKey = this.host.propWinter?.key || '0';
        const matKey = companionKey(this.host, this.id, 'material');
        const occKey = companionKey(this.host, this.id, 'occluder');
        if (!this._cacheCanvas) {
            this._shownSnow = snowKey;
            this._shownMaterial = matKey;
            this._shownOccluder = occKey;
            return super._getCachedCanvas(zoom);
        }
        const colorDirty = snowKey !== this._shownSnow;
        const materialDirty = matKey !== this._shownMaterial;
        const occluderDirty = occKey !== this._shownOccluder;
        if (!colorDirty && !materialDirty && !occluderDirty) return this._cacheCanvas;
        this._shownSnow = snowKey;
        this._shownMaterial = matKey;
        this._shownOccluder = occKey;
        if (colorDirty) {
            this._repaintChannelCanvas(this._cacheCanvas.canvas, (ctx, x, y) => this._paint(ctx, x, y));
            this._alphaMask = null;
        }
        if (materialDirty && this._cacheCanvas.material) {
            this._repaintChannelCanvas(
                this._cacheCanvas.material,
                (ctx, x, y) => this.host.sprites?.drawCompanion?.(ctx, this.id, 'material', x, y),
            );
        }
        if (occluderDirty && this._cacheCanvas.occluder) {
            this._repaintChannelCanvas(
                this._cacheCanvas.occluder,
                (ctx, x, y) => this.host.sprites?.drawCompanion?.(ctx, this.id, 'occluder', x, y),
            );
        }
        this._gpuCacheRevision++;
        return this._cacheCanvas;
    }

    _paint(ctx, x, y) {
        const host = this.host;
        const winter = host.propWinter?.image?.(this.id) || null;
        host.sprites?.drawSprite(ctx, this.id, x, y, winter ? { image: winter } : undefined);
    }
}

export class IsleLandmarks {
    constructor(host) {
        this.host = host;
        this._terrace = {
            apron: null,
            pillars: [],
            pillarsByProvider: new Map(),
            usage: null,
            readings: quotaPillarReadings(null),
            drain: null,
            opaque: null,
            version: 0,
        };
    }

    /** One sorted sprite per landmark placement (plus the offshore tide-island base). */
    buildSprites() {
        const out = [];
        this._terrace.apron = null;
        this._terrace.pillars = [];
        this._terrace.pillarsByProvider.clear();
        if (TERRACE_BASE_PROP) {
            const apron = new QuotaTerraceApronSprite(this.host, TERRACE_BASE_PROP);
            this._terrace.apron = apron;
            out.push(apron);
        }
        for (const prop of LANDMARK_PROPS) {
            if (prop.id === 'prop.windmill') {
                out.push(new WindmillSprite(this.host, prop));
            } else if (prop.id === QUOTA_PILLAR_ID && prop.provider) {
                const sprite = new QuotaPillarSprite(this.host, prop, this._terrace.readings[prop.provider]);
                sprite.setDrain(this._terrace.drain);
                this._terrace.pillars.push(sprite);
                this._terrace.pillarsByProvider.set(prop.provider, sprite);
                out.push(sprite);
            } else {
                out.push(plainSprite(this.host, prop));
            }
        }
        return out;
    }

    /**
     * W1-D 1.10 — night pools while the village lamps are lit (else none).
     * Clock and geography only; never gated on quota or occupancy.
     */
    lightFixtures() {
        if (!lampsLit(this.host)) return [];
        const out = [];
        const windmill = LANDMARK_PROPS.find((prop) => prop.id === 'prop.windmill');
        if (windmill) {
            const light = LANDMARK_LIGHTS['prop.windmill'];
            out.push({
                id: 'landmark.prop.windmill',
                tileX: windmill.tileX + light.foot[0],
                tileY: windmill.tileY + light.foot[1],
                height: light.height,
                radius: LANDMARK_LIGHT_RADIUS,
                intensity: light.intensity,
                color: LANDMARK_LIGHT_COLOR,
            });
        }
        const terraceLight = LANDMARK_LIGHTS[QUOTA_TERRACE_APRON_ID];
        if (terraceLight && this._terrace.pillars.length > 0) {
            out.push({
                id: `landmark.${QUOTA_TERRACE_APRON_ID}`,
                tileX: QUOTA_TERRACE_CENTER.tileX + terraceLight.foot[0],
                tileY: QUOTA_TERRACE_CENTER.tileY + terraceLight.foot[1],
                height: terraceLight.height,
                radius: terraceLight.radius ?? LANDMARK_LIGHT_RADIUS,
                intensity: terraceLight.intensity,
                color: LANDMARK_LIGHT_COLOR,
            });
        }
        return out;
    }

    /** The account quota from `/api/usage` (IsometricRenderer.setQuotaState), received at `now`. */
    setUsage(usage, now = Date.now()) {
        const terrace = this._terrace;
        terrace.usage = usage || null;
        terrace.version++;
        terrace.readings = quotaPillarReadings(terrace.usage, now, QUOTA_TERRACE_PROVIDERS);
        terrace.drain = quotaDrainStep(terrace.drain, terrace.readings, now, QUOTA_TERRACE_PROVIDERS);
        let anyChanged = false;
        for (const sprite of terrace.pillars) {
            sprite.setDrain(terrace.drain);
            if (sprite.setReading(terrace.readings[sprite.provider])) anyChanged = true;
        }
        if (anyChanged) this.host._invalidateIdleFrame?.();
    }

    getQuotaPillars() {
        return this._terrace.pillars;
    }

    getQuotaPillar(provider) {
        return this._terrace.pillarsByProvider.get(provider) || null;
    }

    usageSnapshot() {
        return { usage: this._terrace.usage, version: this._terrace.version };
    }

    /** Front-most quota pillar whose opaque texel contains world point (x, y), else null. */
    hitTestQuotaPillar(worldX, worldY) {
        const pillars = this._terrace.pillars;
        const assets = this.host.assets;
        const image = assets?.get?.(QUOTA_PILLAR_ID);
        if (!pillars.length || !image) return null;
        const [ax, ay] = assets.getAnchor(QUOTA_PILLAR_ID);
        const opaque = this._pillarOpaque(image);
        // Check front-most pillars first (larger world Y wins).
        const ordered = pillars.length > 1
            ? [...pillars].sort((a, b) => (b.y - a.y) || (a.x - b.x))
            : pillars;
        for (const sprite of ordered) {
            const lx = Math.floor(worldX - (Math.round(sprite.x) - ax));
            const ly = Math.floor(worldY - (Math.round(sprite.y) - ay));
            if (lx < 0 || ly < 0 || lx >= image.width || ly >= image.height) continue;
            if (!opaque || opaque[ly * image.width + lx]) return sprite;
        }
        return null;
    }

    /** XP-4 — the hovered pillar's drawn world rect, for the hover plate to keep clear of. */
    quotaPillarWorldBounds(pillar) {
        const sprite = typeof pillar === 'string' ? this.getQuotaPillar(pillar) : pillar;
        const assets = this.host.assets;
        const image = assets?.get?.(QUOTA_PILLAR_ID);
        if (!sprite || !image) return null;
        const [ax, ay] = assets.getAnchor(QUOTA_PILLAR_ID);
        const left = Math.round(sprite.x) - ax;
        const top = Math.round(sprite.y) - ay;
        return { left, top, right: left + image.width, bottom: top + image.height };
    }

    /** Full world bounding rect covering the terrace apron and all four quota pillars. */
    quotaTerraceWorldBounds() {
        const assets = this.host?.assets;
        const center = tileToWorld(QUOTA_TERRACE_CENTER.tileX, QUOTA_TERRACE_CENTER.tileY);
        const apronDims = assets?.getDims?.(QUOTA_TERRACE_APRON_ID) || { w: 276, h: 164 };
        const [apronAx, apronAy] = assets?.getAnchor?.(QUOTA_TERRACE_APRON_ID) || [138, 46];
        let left = Math.round(center.x) - apronAx;
        let top = Math.round(center.y) - apronAy;
        let right = left + apronDims.w;
        let bottom = top + apronDims.h;
        for (const sprite of this._terrace.pillars) {
            const b = this.quotaPillarWorldBounds(sprite);
            if (!b) continue;
            if (b.left < left) left = b.left;
            if (b.top < top) top = b.top;
            if (b.right > right) right = b.right;
            if (b.bottom > bottom) bottom = b.bottom;
        }
        return { left, top, right, bottom };
    }

    /**
     * World anchor `{ x, y }` for positioning the Quota Ledger card beside the
     * full 4-pillar terrace (never over the other 3 pillars when opened from Claude).
     */
    quotaTerraceAnchor(_pillar = null) {
        const bounds = this.quotaTerraceWorldBounds();
        const midY = Math.round((bounds.top + bounds.bottom) / 2);
        const w2s = this.host?.camera?.worldToScreen;
        if (typeof w2s === 'function') {
            const tl = w2s.call(this.host.camera, bounds.left, bounds.top);
            const br = w2s.call(this.host.camera, bounds.right, bounds.bottom);
            if (tl && br) {
                this.host?._quotaLedgerCard?.setAvoidBounds?.({
                    left: Math.min(tl.x, br.x),
                    top: Math.min(tl.y, br.y),
                    right: Math.max(tl.x, br.x),
                    bottom: Math.max(tl.y, br.y),
                });
            }
        }
        return { x: bounds.right, y: midY };
    }

    /** Crisp 2-line hover text for one specific pillar at `now`. */
    quotaPillarTooltip(pillar, now = Date.now()) {
        const provider = typeof pillar === 'string' ? pillar : pillar?.provider;
        if (!provider) return '';
        return quotaPillarTooltip(provider, this._terrace.usage, now);
    }

    _pillarOpaque(image) {
        const terrace = this._terrace;
        if (terrace.opaque || typeof document === 'undefined') return terrace.opaque;
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        let data;
        try {
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            if (!ctx) return null;
            ctx.drawImage(image, 0, 0);
            data = ctx.getImageData(0, 0, image.width, image.height).data;
        } finally {
            releaseCanvasBackingStore(canvas);
        }
        terrace.opaque = new Uint8Array(image.width * image.height);
        for (let i = 0; i < terrace.opaque.length; i++) terrace.opaque[i] = data[i * 4 + 3] > 0 ? 1 : 0;
        return terrace.opaque;
    }
}
