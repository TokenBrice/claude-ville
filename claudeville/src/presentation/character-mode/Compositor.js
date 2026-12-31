import { ART_RAMPS } from '../../config/artPalette.js';
import {
    applyPaletteSwap, paletteSwapColors, parseTrimColor, robeShifts, robeTurn, robeVariant, sourceList, trimIndex, variantIndex,
} from '../../domain/utils/PaletteSwap.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import { DEFAULT_CELL, DIRECTIONS, WALK_FRAMES, IDLE_FRAMES } from './SpriteSheet.js';
import { defaultSpriteIdForProvider } from '../shared/ModelVisualIdentity.js';

export {
    agentPaletteVariant, robeHueTurn, robeVariant, shiftRobeColor, sourceList,
    ROBE_HUE_LIMIT_DEG, ROBE_VALUE_RANGE, ROBE_VARIANT_COUNT,
} from '../../domain/utils/PaletteSwap.js';

// Compositor produces per-agent character bitmaps by:
// 1. selecting a model/provider base sheet,
// 2. recolouring provider trim from manifest.yaml's `palettes` block (plan 2.6: provider hue lives
//    in trim) and giving the authored robe the agent's crowd variant: a value
//    step plus a hue rotation bounded to ±ROBE_HUE_LIMIT_DEG (W2.3),
// 3. compositing an allowed runtime effort/accessory overlay over the head pixels,
// 4. optionally baking the shared 1-texel warm rim (plan 2.4) that both the
//    Canvas and resident WebGL bodies sample.
// Result is cached per (base sprite, resolved variant, runtimeAccessory, outline) tuple.
// halfScaleSheet() bakes the 0.5x crowd LOD copy of any composed sheet (plan 2.7).

const CACHE_ENTRY_LIMIT = 24;
const CACHE_PIXEL_LIMIT = 12_500_000;
// Reuse still-live outputs across compositor registration/LRU misses without
// owning a second set of backing stores. Metadata has the same entry bound.
const LIVE_COMPOSED_SHEETS = new WeakMap();

function liveComposedSheets(assets) {
    let sheets = LIVE_COMPOSED_SHEETS.get(assets);
    if (!sheets) {
        sheets = new Map();
        LIVE_COMPOSED_SHEETS.set(assets, sheets);
    }
    return sheets;
}

// Monotonic generation per source image object. The reuse check below keeps
// a canvas only when the very same base and overlay objects were drawn, so a
// replaced image is a new source generation even when assetVersion did not
// move. Freshly committed sheets carry that pair as __cvSourceGeneration so
// consumers (AgentSprite's shared sheet metadata) can key off the pixels'
// real provenance instead of the version string alone.
const SOURCE_GENERATIONS = new WeakMap();
let sourceGenerationSeq = 0;
export function sourceGeneration(img) {
    if (!img) return 0;
    let generation = SOURCE_GENERATIONS.get(img);
    if (generation == null) {
        generation = ++sourceGenerationSeq;
        SOURCE_GENERATIONS.set(img, generation);
    }
    return generation;
}

// Direction columns that show the back of the head — face-side accessory
// detail (goggle lenses, veil openings) must not appear here.
const BACK_DIRECTIONS = new Set(['n', 'ne', 'nw']);
// Small downward nudge so the stamp sits onto the crown, not hovering above it.
const ACCESSORY_TOP_INSET = 1;
const DEFAULT_BACK_CROP = 0.6;
// Per-accessory back-facing crop fraction: how much of the overlay's top rows
// to keep when drawing the back of the head. Face-side detail lives in the
// lower rows, so crop harder for lenses/veils: the circlet's band and front
// gem sit at brow height, so from behind it is not drawn at all. Hoods keep
// their full drape from behind (their face opening is filled, see below).
const ACCESSORY_BACK_CROP = Object.freeze({
    circlet: 0.3,
    hoodUp: 1,
    pinnedHood: 1,
});
// Hoods frame the face through a transparent opening. From behind that
// opening is the back of the hood, so the back stamp fills each row's span
// between the hood's outer pixels with the hood's own cloth colour.
const ACCESSORY_BACK_FILL = new Set(['hoodUp', 'pinnedHood']);

// Bodies whose held staff head rises level with the hood: their head apex is
// scanned only inside these cell-local columns around the 46px feet anchor,
// or the crest centroid drifts onto the staff (Mythos's ouroboros ring).
export const HEAD_APEX_COLUMNS = Object.freeze({
    'agent.claude.mythos': [37, 54],
});
// Action strips whose poses raise a hand, a staff or a gauntlet above the
// head (wait, strike) or drop the head onto a seat (sit, drink): their crest
// follows the head itself, found by matching the base sheet's idle head
// (row 6, same facing) inside each strip cell, not the cell's topmost pixels,
// and their crest is kept whole inside every cell (sheet and strip).
export const STRIP_HEAD_MATCHED = new Set([
    'agent.claude.mythos', 'agent.claude.fable.b', 'agent.codex.gpt6astra.b',
]);
const HEAD_TEMPLATE_H = 8;

// Opaque bounds of an overlay's pixels (alpha >= 16), or null when empty.
export function overlayOpaqueBounds(data, w, h) {
    let top = h;
    let bottom = -1;
    let left = w;
    let right = -1;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            if (data[(y * w + x) * 4 + 3] < 16) continue;
            if (y < top) top = y;
            bottom = y;
            if (x < left) left = x;
            if (x > right) right = x;
        }
    }
    return right < 0 ? null : { top, bottom, left, right };
}
const HEAD_TEMPLATE_HALF_W = 7;
const HEAD_MATCH_DX = 5;
const HEAD_MATCH_DY = [-4, 16];
const HEAD_MATCH_DISTANCE_COST = 0.75;

// W8.2a (AD-P1b) — cosmetic head overlays. A villager whose sheet shows a
// bare head and who carries no effort crest wears one of these, picked by a
// hash of the agent id: same-model crowds stop being a clone army without any
// state behind the choice. Cosmetic overlays keep their own material colour
// (no provider-trim pre-tint; that harmonization is for the crests).
export const COSMETIC_HEAD_ACCESSORIES = Object.freeze([
    'hoodUp', 'flatCap', 'strawHat', 'bandana', 'biretta', 'circlet', 'laurelCrown',
    'hornedHelm', 'featherCap', 'wingedHelm', 'turban', 'pinnedHood',
]);
// Hair reads as a wig over authored hair: only shaved (`headBare`) sheets.
export const HAIR_TUFT_ACCESSORIES = Object.freeze(['hairTuftLight', 'hairTuftDark']);
const COSMETIC_SET = new Set([...COSMETIC_HEAD_ACCESSORIES, ...HAIR_TUFT_ACCESSORIES]);
const BARE_HEAD_ACCESSORIES = Object.freeze([...COSMETIC_HEAD_ACCESSORIES, ...HAIR_TUFT_ACCESSORIES]);

// The head accessory a villager composites. The effort crest always wins
// (its semantics are untouched); a sheet flagged `headCovered` (authored
// hat, helm, hood or crown) takes none; otherwise a deterministic cosmetic.
export function resolveHeadAccessory({ effortAccessory = null, allowEffort = true, agentId = null, headCovered = false, headBare = false } = {}) {
    if (allowEffort !== false && effortAccessory) return effortAccessory;
    if (headCovered || agentId == null || agentId === '') return null;
    const pool = headBare ? BARE_HEAD_ACCESSORIES : COSMETIC_HEAD_ACCESSORIES;
    return pool[cosmeticHash(String(agentId)) % pool.length];
}

// FNV-1a + fmix32 over `hat:<id>`: decorrelated from the robe variant hash so
// hat and robe hue vary independently across a crowd.
function cosmeticHash(id) {
    let h = 0x811c9dc5;
    const text = `hat:${id}`;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return h >>> 0;
}

// Plan 2.4 — one baked rim for both backends: 4-neighbour, 1 texel, warm
// near-black tagged at half alpha in the composed sheet so GPU light passes
// and LOD voting skip it; GPU shaders and Canvas cells lift it to
// DAY_RIM_ALPHA (~0.96) by day (relaxed 2026-11-23, operator decision).
const OUTLINE_RGB = [28, 20, 16];
export const OUTLINE_ALPHA = 128;
export const DAY_RIM_ALPHA = 245;
const OPAQUE_ALPHA = 16;

// Plan 2.7 — LOD downsample: pixels at or above this alpha vote; the baked
// rim (OUTLINE_ALPHA) never does, and is re-baked at half resolution with
// LOD_OUTLINE_ALPHA (116/255 ≈ 0.455: softer by day than 128 while sitting
// safely inside the shader `bakedRim` window (0.4, 0.6) so night pools never
// bleed through a crowd body's rim).
const LOD_VOTE_ALPHA = 160;
const LOD_DARK_LUMA = 70;
const LOD_INK_FLOOR_LUMA = 26;
export const LOD_OUTLINE_ALPHA = 116;
const LOD_CACHE = new WeakMap();
export class Compositor {
    // 1.7 — the world's compositor registers itself here so DOM-side consumers
    // (dashboard AvatarCanvas) can request the exact composited bitmap the
    // world draws (variant + accessory + team trim) and share its cache,
    // instead of re-loading raw sheet frames. Last-created wins; dispose()
    // releases the slot.
    static shared() {
        return Compositor._shared || null;
    }

    // Fires immediately when a shared compositor already exists, otherwise on
    // registration. Used by avatars created before the world renderer boots.
    static onSharedAvailable(cb) {
        if (typeof cb !== 'function') return () => {};
        if (Compositor._shared) {
            cb(Compositor._shared);
            return () => {};
        }
        Compositor._sharedListeners.push(cb);
        return () => {
            const index = Compositor._sharedListeners.indexOf(cb);
            if (index >= 0) Compositor._sharedListeners.splice(index, 1);
        };
    }

    constructor(assetManager) {
        this.assets = assetManager;
        this.cache = new Map();
        this.cachePixels = 0;
        // Hat stamps by source, palette and facing: private to this compositor
        // and only borrowed while a head layer bakes.
        this._hatImages = new Map();
        // One-byte alpha masks of the base sheets strips match heads against.
        this._baseAlphaCache = new Map();
        Compositor._shared = this;
        for (const cb of Compositor._sharedListeners.splice(0)) cb(this);
    }

    spriteFor(baseSpriteId, paletteKey, paletteVariant, runtimeAccessory, teamTrim = null, { outline = false, envoy = false, sovereign = false } = {}) {
        const baseId = baseSpriteId?.startsWith('agent.')
            ? baseSpriteId
            : defaultSpriteIdForProvider(baseSpriteId || 'claude');
        const palette = paletteKey || baseId.split('.')[1] || 'claude';
        // 4.14: include team trim accent in cache key so team-sashed sprites
        // cache independently from solo agents using the same palette variant.
        const teamHash = teamTrim ? String(teamTrim).toLowerCase() : '_';
        const variantKey = this._resolvedVariantKey(palette, paletteVariant, teamTrim, baseId);
        const key = `${baseId}|${palette}|${variantKey}|${runtimeAccessory ?? '_'}|${teamHash}|${outline ? 'rim' : '_'}${sovereign ? '|sovereign' : envoy ? '|envoy' : ''}`;
        if (this.cache.has(key) && this.cache.get(key)?.width > 0 && this.cache.get(key)?.height > 0) {
            const cached = this.cache.get(key);
            this.cache.delete(key);
            this.cache.set(key, cached);
            this._trimCache();
            return cached;
        }

        const baseImg = this.assets.get(baseId);
        if (!baseImg) return null;
        const overlayId = runtimeAccessory
            ? runtimeAccessory.startsWith('overlay.') ? runtimeAccessory : `overlay.accessory.${runtimeAccessory}`
            : null;
        const overlayImg = overlayId ? this.assets.get(overlayId) : null;
        const live = liveComposedSheets(this.assets);
        const generationKey = `${key}|${this.assets.assetVersion || ''}`;
        const previous = live.get(generationKey);
        const reused = previous?.baseImg === baseImg && previous?.overlayImg === overlayImg
            ? previous.canvas.deref()
            : null;
        if (reused?.width > 0 && reused?.height > 0) {
            live.delete(generationKey);
            live.set(generationKey, previous);
            this.cache.set(key, reused);
            this.cachePixels += reused.width * reused.height;
            this._trimCache();
            return reused;
        }
        const dims = this.assets.getDims(baseId);
        // 0.5 — per-sheet sampled swap sources (manifest `paletteSource`) so
        // variants and team sashes recolor sheets whose generated garment hues
        // diverge from the palette family's first ramp color.
        const sheetSource = this.assets.getEntry?.(baseId)?.paletteSource || null;
        const canvas = document.createElement('canvas');
        canvas.width = dims.w;
        canvas.height = dims.h;
        // Composite-time pixel scans (palette swap, apex anchoring, contact
        // shadow) read this canvas back several times before caching.
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.imageSmoothingEnabled = false;

        ctx.drawImage(baseImg, 0, 0);
        this._applyPaletteSwap(ctx, canvas.width, canvas.height, palette, paletteVariant, teamTrim, sheetSource, { envoy, sovereign });
        if (runtimeAccessory) this._compositeAccessory(ctx, baseId, runtimeAccessory, palette);
        if (outline) bakeSpriteOutline(ctx, canvas.width, canvas.height, dims.w / DIRECTIONS.length || DEFAULT_CELL);
        canvas.__cvSourceGeneration = `${sourceGeneration(baseImg)}|${sourceGeneration(overlayImg)}`;
        live.delete(generationKey);
        live.set(generationKey, { baseImg, overlayImg, canvas: new WeakRef(canvas) });
        while (live.size > CACHE_ENTRY_LIMIT) live.delete(live.keys().next().value);
        this.cache.set(key, canvas);
        this.cachePixels += canvas.width * canvas.height;
        this._trimCache();
        return canvas;
    }

    // C2 action strips are authored in the character's base colours, so they
    // must pass through the same palette swap and head accessory as the base
    // sheet: an agent that starts reading keeps its robe, its team sash, and
    // its effort crest. Cached beside the base sheets under the same limits.
    stripFor(stripKey, stripImage, {
        baseSpriteId,
        paletteKey,
        paletteVariant,
        runtimeAccessory = null,
        teamTrim = null,
        cellSize = DEFAULT_CELL,
        outline = false,
        envoy = false,
        sovereign = false,
    } = {}) {
        if (!stripImage) return null;
        const baseId = baseSpriteId?.startsWith('agent.') ? baseSpriteId : defaultSpriteIdForProvider(baseSpriteId || 'claude');
        const palette = paletteKey || baseId.split('.')[1] || 'claude';
        const teamHash = teamTrim ? String(teamTrim).toLowerCase() : '_';
        const variantKey = this._resolvedVariantKey(palette, paletteVariant, teamTrim, baseId);
        const key = `strip|${stripKey}|${palette}|${variantKey}|${runtimeAccessory ?? '_'}|${teamHash}|${outline ? 'rim' : '_'}${sovereign ? '|sovereign' : envoy ? '|envoy' : ''}`;
        if (this.cache.has(key)) {
            const cached = this.cache.get(key);
            this.cache.delete(key);
            this.cache.set(key, cached);
            this._trimCache();
            return cached;
        }
        const width = stripImage.naturalWidth || stripImage.width || 0;
        const height = stripImage.naturalHeight || stripImage.height || 0;
        if (!width || !height) return null;
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(stripImage, 0, 0);
        const sheetSource = this.assets.getEntry?.(baseId)?.paletteSource || null;
        this._applyPaletteSwap(ctx, width, height, palette, paletteVariant, teamTrim, sheetSource, { envoy, sovereign });
        if (runtimeAccessory) {
            this._compositeAccessory(ctx, baseId, runtimeAccessory, palette, {
                dims: { w: width, h: height },
                rows: Math.floor(height / (cellSize || DEFAULT_CELL)),
                cellSize: cellSize || DEFAULT_CELL,
            });
        }
        if (outline) bakeSpriteOutline(ctx, width, height, cellSize || DEFAULT_CELL);
        this.cache.set(key, canvas);
        this.cachePixels += width * height;
        this._trimCache();
        return canvas;
    }

    // The pixels a variant actually changes on this sheet: a role the sheet
    // declares no source for contributes nothing, so its variants share one
    // composite (and one live canvas) instead of twelve identical copies.
    _resolvedVariantKey(paletteKey, variant, teamTrim, baseId) {
        const index = variantIndex(variant);
        const robe = robeVariant(index);
        const sheetSource = this.assets.getEntry?.(baseId)?.paletteSource || null;
        const hueKey = robeTurn(index, sheetSource?.robeTurns) ?? robe.hue;
        const robeKey = sourceList(sheetSource?.robe).length ? `${robe.value},${hueKey}` : '_';
        const trimRamp = this.assets.palettes?.[paletteKey]?.trim || [];
        const trim = !sourceList(sheetSource?.trim).length
            ? '_'
            : parseTrimColor(teamTrim)
                ? String(teamTrim).toLowerCase()
                : (trimRamp[trimIndex(index, trimRamp.length)] || '_');
        return `${robeKey},${trim}`;
    }

    _trimCache() {
        while (this.cache.size > CACHE_ENTRY_LIMIT || this.cachePixels > CACHE_PIXEL_LIMIT) {
            const oldestKey = this.cache.keys().next().value;
            const oldest = this.cache.get(oldestKey);
            this.cache.delete(oldestKey);
            this.cachePixels -= (oldest?.width || 0) * (oldest?.height || 0);
        }
        this.cachePixels = Math.max(0, this.cachePixels);
    }

    cacheStats() {
        return {
            entries: this.cache.size,
            pixels: this.cachePixels,
            entryLimit: CACHE_ENTRY_LIMIT,
            pixelLimit: CACHE_PIXEL_LIMIT,
        };
    }

    releaseCache() {
        // Bodies, avatars and a replacement compositor can still sample the
        // same output. Drop ownership; never invalidate their backing stores.
        this.cache.clear();
        this.cachePixels = 0;
        // Hat stamps never leave this compositor, so theirs can go at once.
        for (const stamp of this._hatImages?.values() || []) releaseCanvasBackingStore(stamp.image);
        this._hatImages?.clear();
        this._baseAlphaCache?.clear();
    }

    dispose() {
        this.releaseCache();
        if (Compositor._shared === this) Compositor._shared = null;
    }

    // Plan 2.6 — provider hue lives in trim. The sheet's declared trim source
    // (manifest `paletteSource.trim`) takes the provider trim ramp or a team
    // sash; declared robe sources take the agent's crowd variant (W2.3: value
    // step + hue rotation clamped to ±ROBE_HUE_LIMIT_DEG) so twelve family
    // members stay distinguishable. Sheets that declare no source for a role
    // are left exactly as authored — there is no guessed fallback colour that
    // could catch skin or hair.
    _applyPaletteSwap(ctx, w, h, provider, variant, teamTrim = null, sheetSource = null, { envoy = false, sovereign = false } = {}) {
        const livery = envoy || sovereign;
        const index = variantIndex(variant);
        const paletteSource = robeShifts(index, sheetSource?.robeTurns)
            ? sheetSource
            : { trim: sheetSource?.trim };
        const explicitTrim = parseTrimColor(teamTrim);
        const colors = paletteSwapColors(paletteSource, livery ? null : this.assets.palettes?.[provider]?.trim, index, explicitTrim ? teamTrim : null);
        if (!livery && !colors.robe.length && !colors.trim.length) return;
        const img = ctx.getImageData(0, 0, w, h);
        applyPaletteSwap(img.data, index, colors, { envoy, sovereign, width: w });
        ctx.putImageData(img, 0, 0);
    }

    // `grid` lets an action strip reuse the same head-apex anchoring on its own
    // row count; the base sheet passes nothing and keeps the 10-row layout.
    accessoryImage(accessory, paletteKey, backFacing) {
        const id = accessory.startsWith('overlay.') ? accessory : 'overlay.accessory.' + accessory;
        const image = this.assets.get(id);
        if (!image) return null;
        const name = id.slice('overlay.accessory.'.length);
        const dims = this.assets.getDims(id);
        const palette = this.assets.palettes?.[paletteKey];
        const key = [sourceGeneration(image), paletteKey, name, backFacing, palette?.trim].join('|');
        this._hatImages ??= new Map();
        if (this._hatImages.has(key)) return this._hatImages.get(key);
        const pair = this._harmonizeOverlay(image, dims, palette, {
            tint: !COSMETIC_SET.has(name), fillBack: ACCESSORY_BACK_FILL.has(name),
        });
        // The stamp keeps one facing; the other has its own key and bake.
        releaseCanvasBackingStore(backFacing ? pair.front : pair.back);
        const height = backFacing ? Math.max(1, Math.round(dims.h * (ACCESSORY_BACK_CROP[name] ?? DEFAULT_BACK_CROP))) : dims.h;
        const stamp = { key, image: backFacing ? pair.back : pair.front, bounds: pair.opaque, height, anchor: this.assets.getAnchor(id) };
        if (this._hatImages.size >= 128) {
            const [oldestKey, oldest] = this._hatImages.entries().next().value;
            releaseCanvasBackingStore(oldest.image);
            this._hatImages.delete(oldestKey);
        }
        this._hatImages.set(key, stamp);
        return stamp;
    }

    _compositeAccessory(ctx, baseId, accessory, paletteKey, grid = null) {
        const overlayId = accessory.startsWith?.('overlay.')
            ? accessory
            : `overlay.accessory.${accessory}`;
        const overlayImg = this.assets.get(overlayId);
        if (!overlayImg) return;
        const dims = grid?.dims || this.assets.getDims(baseId);
        const cellSize = grid?.cellSize || (dims.w / DIRECTIONS.length || DEFAULT_CELL);
        const rows = grid?.rows ?? (WALK_FRAMES + IDLE_FRAMES);
        const cols = DIRECTIONS.length;
        if (!Number.isInteger(cellSize) || !Number.isInteger(rows) || rows <= 0 || dims.h < rows * cellSize) return;

        const overlayDims = this.assets.getDims(overlayId);
        const [ax, ay] = this.assets.getAnchor(overlayId);
        const palette = this.assets.palettes?.[paletteKey];
        const name = overlayId.slice('overlay.accessory.'.length);
        const { front, back, colBottom, opaque } = this._harmonizeOverlay(overlayImg, overlayDims, palette, {
            tint: !COSMETIC_SET.has(name),
            fillBack: ACCESSORY_BACK_FILL.has(name),
        });
        try {
            const cropFrac = ACCESSORY_BACK_CROP[name] ?? DEFAULT_BACK_CROP;

            // Single composite-time read of the palette-swapped, accessory-free
            // sheet: locates each cell's head apex (D1) and paints the contact
            // shadow (D4) before the overlay is stamped on top.
            const sheet = ctx.getImageData(0, 0, dims.w, dims.h);
            const sdata = sheet.data;
            const width = dims.w;
            const stamps = [];
            const apexColumns = HEAD_APEX_COLUMNS[baseId] || null;
            const keepWhole = STRIP_HEAD_MATCHED.has(baseId);
            const headTemplates = grid && STRIP_HEAD_MATCHED.has(baseId)
                ? this._headTemplates(this._baseSheetAlpha(baseId), cellSize, apexColumns)
                : null;

            for (let r = 0; r < rows; r++) {
                for (let c = 0; c < cols; c++) {
                    const cellX = c * cellSize;
                    const cellY = r * cellSize;
                    const isBack = BACK_DIRECTIONS.has(DIRECTIONS[c]);
                    const template = headTemplates?.[c];
                    const apex = template
                        ? this._matchHead(sdata, width, cellX, cellY, cellSize, template)
                        : this._cellHeadApex(sdata, width, cellX, cellY, cellSize, apexColumns);

                    const anchorX = apex.found ? apex.centroidX : cellX + Math.floor(cellSize / 2);
                    const anchorY = apex.found ? apex.topY + ACCESSORY_TOP_INSET : cellY + Math.floor(cellSize * 0.22);
                    let stampX = Math.round(anchorX - ax);
                    let stampY = Math.round(anchorY - ay);
                    // A head near the cell top (Astra B's plume, a raised pose)
                    // would lose the crest's top to the cell clip: keep it whole,
                    // nudged down onto the head, and inside the cell's sides.
                    if (keepWhole && opaque) {
                        stampY = Math.max(stampY, cellY - opaque.top);
                        stampX = Math.min(Math.max(stampX, cellX - opaque.left), cellX + cellSize - 1 - opaque.right);
                    }
                    const cropH = isBack ? Math.max(1, Math.round(overlayDims.h * cropFrac)) : overlayDims.h;
                    stamps.push({ cellX, cellY, stampX, stampY, isBack, cropH });

                    // Contact shadow: multiply the ~2 body pixels beneath the
                    // overlay's opaque bottom edge (per column) so the hat reads as
                    // seated on the crown, not a floating sticker.
                    const shadowShift = isBack ? 1 : 0;
                    for (let ox = 0; ox < overlayDims.w; ox++) {
                        let bottom = colBottom[ox];
                        if (bottom < 0) continue;
                        if (isBack) bottom = Math.min(bottom, cropH - 1);
                        const px = stampX + ox;
                        if (px < cellX || px >= cellX + cellSize) continue;
                        const edgeY = stampY + bottom + shadowShift;
                        for (let k = 1; k <= 2; k++) {
                            const py = edgeY + k;
                            if (py < cellY || py >= cellY + cellSize) continue;
                            const idx = (py * width + px) * 4;
                            if (sdata[idx + 3] < 16) continue;
                            sdata[idx] = Math.round(sdata[idx] * 0.78);
                            sdata[idx + 1] = Math.round(sdata[idx + 1] * 0.78);
                            sdata[idx + 2] = Math.round(sdata[idx + 2] * 0.78);
                        }
                    }
                }
            }
            ctx.putImageData(sheet, 0, 0);

            for (const s of stamps) {
                // Accessories may extend above their owner's cell. Clip each stamp
                // so those pixels cannot become the preceding frame's false feet.
                ctx.save();
                ctx.beginPath();
                ctx.rect(s.cellX, s.cellY, cellSize, cellSize);
                ctx.clip();
                if (s.isBack) {
                    // Back of the head: top slice only, nudged +1px down and using
                    // the darkened overlay so face-side detail stops showing (D5).
                    ctx.drawImage(back, 0, 0, overlayDims.w, s.cropH, s.stampX, s.stampY + 1, overlayDims.w, s.cropH);
                } else {
                    ctx.drawImage(front, s.stampX, s.stampY, overlayDims.w, overlayDims.h);
                }
                ctx.restore();
            }
        } finally {
            releaseCanvasBackingStore(front);
            releaseCanvasBackingStore(back);
        }
    }

    // The base sheet's alpha, read once per sprite for strip head matching:
    // `{ data, width, channels: 1 }`, one byte a texel instead of RGBA's four.
    _baseSheetAlpha(baseId) {
        this._baseAlphaCache ??= new Map();
        if (this._baseAlphaCache.has(baseId)) return this._baseAlphaCache.get(baseId);
        const img = this.assets.get(baseId);
        const dims = this.assets.getDims(baseId);
        let sheet = null;
        if (img && dims?.w && dims?.h) {
            const canvas = document.createElement('canvas');
            canvas.width = dims.w;
            canvas.height = dims.h;
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(img, 0, 0);
            const rgba = ctx.getImageData(0, 0, dims.w, dims.h).data;
            const data = new Uint8Array(dims.w * dims.h);
            for (let i = 0; i < data.length; i++) data[i] = rgba[i * 4 + 3];
            releaseCanvasBackingStore(canvas);
            sheet = { data, width: dims.w, channels: 1 };
        }
        this._baseAlphaCache.set(baseId, sheet);
        return sheet;
    }

    // One head template per facing, from the idle row-6 cell: the apex
    // centroid and top, plus the alpha mask of the head's top rows. `sheet`
    // is an alpha mask (`channels: 1`) or RGBA pixels (no `channels`).
    _headTemplates(sheet, cellSize, columns) {
        if (!sheet) return null;
        const idleY = WALK_FRAMES * cellSize;
        const channels = sheet.channels || 4;
        return DIRECTIONS.map((_, c) => {
            const cellX = c * cellSize;
            const apex = this._cellHeadApex(sheet.data, sheet.width, cellX, idleY, cellSize, columns, channels);
            if (!apex.found) return null;
            const cx = apex.centroidX - cellX;
            const top = apex.topY - idleY;
            const x0 = Math.round(cx) - HEAD_TEMPLATE_HALF_W;
            const w = HEAD_TEMPLATE_HALF_W * 2 + 1;
            const mask = new Uint8Array(w * HEAD_TEMPLATE_H);
            for (let y = 0; y < HEAD_TEMPLATE_H; y++) {
                for (let x = 0; x < w; x++) {
                    const lx = x0 + x;
                    const ly = top + y;
                    if (lx < 0 || lx >= cellSize || ly >= cellSize) continue;
                    mask[y * w + x] = sheet.data[((idleY + ly) * sheet.width + cellX + lx + 1) * channels - 1] >= 16 ? 1 : 0;
                }
            }
            return { cx, top, x0, w, mask };
        });
    }

    // Finds the template head in one strip cell: the offset whose alpha
    // agrees best (opaque head pixels found, empty ones kept empty), nearest
    // offset on a tie. Returns the same shape as _cellHeadApex.
    _matchHead(data, width, cellX, cellY, cellSize, t) {
        let best = null;
        for (let dy = HEAD_MATCH_DY[0]; dy <= HEAD_MATCH_DY[1]; dy++) {
            for (let dx = -HEAD_MATCH_DX; dx <= HEAD_MATCH_DX; dx++) {
                let score = 0;
                for (let y = 0; y < HEAD_TEMPLATE_H; y++) {
                    const ly = t.top + dy + y;
                    for (let x = 0; x < t.w; x++) {
                        const lx = t.x0 + dx + x;
                        const opaque = lx >= 0 && lx < cellSize && ly >= 0 && ly < cellSize
                            && data[((cellY + ly) * width + cellX + lx) * 4 + 3] >= 16;
                        if (t.mask[y * t.w + x]) score += opaque ? 1 : -1;
                        else if (opaque) score -= 0.5;
                    }
                }
                const dist = Math.abs(dx) + Math.abs(dy);
                // Poses move the head little; a far match must earn it.
                score -= HEAD_MATCH_DISTANCE_COST * dist;
                if (!best || score > best.score || (score === best.score && dist < best.dist)) best = { score, dist, dx, dy };
            }
        }
        return { found: true, topY: cellY + t.top + best.dy, centroidX: cellX + t.cx + best.dx };
    }

    // Scans one cell of the accessory-free sheet: topmost opaque row and the
    // alpha-weighted centroid X of the top ~6 opaque rows (the head apex the
    // overlay anchors to). `columns` limits the scan to [x0, x1] in the cell;
    // alpha is the last of `channels` bytes per texel (4: RGBA, 1: a mask).
    _cellHeadApex(data, width, cellX, cellY, cellSize, columns = null, channels = 4) {
        const x0 = columns ? columns[0] : 0;
        const x1 = columns ? columns[1] + 1 : cellSize;
        let topY = -1;
        let minX = cellSize;
        let minY = cellSize;
        let maxX = 0;
        let maxY = 0;
        let found = false;
        for (let y = 0; y < cellSize; y++) {
            let rowHas = false;
            const base = ((cellY + y) * width + cellX + 1) * channels - 1;
            for (let x = x0; x < x1; x++) {
                if (data[base + x * channels] < 16) continue;
                rowHas = true;
                found = true;
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
            if (rowHas && topY < 0) topY = y;
        }
        if (!found) return { found: false };
        let sumA = 0;
        let sumAX = 0;
        const bandEnd = Math.min(cellSize, topY + 6);
        for (let y = topY; y < bandEnd; y++) {
            const base = ((cellY + y) * width + cellX + 1) * channels - 1;
            for (let x = x0; x < x1; x++) {
                const a = data[base + x * channels];
                if (a < 16) continue;
                sumA += a;
                sumAX += a * x;
            }
        }
        const localCx = sumA > 0 ? sumAX / sumA : (minX + maxX) / 2;
        return {
            found: true,
            topY: cellY + topY,
            centroidX: cellX + localCx,
        };
    }

    // Builds the front and back (darkened) overlay canvases once per palette:
    // effort crests pre-tint ~0.25 toward the palette trim so they harmonize
    // with the body (D4; cosmetic hats keep their own material, `tint`
    // false), and returns each column's opaque bottom row so the caller can
    // seat the contact shadow. `fillBack` closes a hood's face opening on the
    // back canvas with the hood's dominant cloth colour.
    _harmonizeOverlay(overlayImg, dims, palette, { tint = true, fillBack = false } = {}) {
        const front = document.createElement('canvas');
        front.width = dims.w;
        front.height = dims.h;
        const fctx = front.getContext('2d', { willReadFrequently: true });
        fctx.imageSmoothingEnabled = false;
        fctx.drawImage(overlayImg, 0, 0);
        const trim = tint ? palette?.trim?.[0] : null;
        if (trim) {
            fctx.globalCompositeOperation = 'color';
            fctx.globalAlpha = 0.25;
            fctx.fillStyle = trim;
            fctx.fillRect(0, 0, dims.w, dims.h);
            fctx.globalAlpha = 1;
            fctx.globalCompositeOperation = 'destination-in';
            fctx.drawImage(overlayImg, 0, 0);
            fctx.globalCompositeOperation = 'source-over';
        }

        const fdata = fctx.getImageData(0, 0, dims.w, dims.h).data;
        const back = document.createElement('canvas');
        back.width = dims.w;
        back.height = dims.h;
        const bctx = back.getContext('2d', { willReadFrequently: true });
        bctx.imageSmoothingEnabled = false;
        if (fillBack) {
            const filled = bctx.createImageData(dims.w, dims.h);
            filled.data.set(fdata);
            fillOverlayGaps(filled.data, dims.w, dims.h);
            bctx.putImageData(filled, 0, 0);
        } else {
            bctx.drawImage(front, 0, 0);
        }
        bctx.globalCompositeOperation = 'source-atop';
        bctx.fillStyle = 'rgba(0, 0, 0, 0.12)';
        bctx.fillRect(0, 0, dims.w, dims.h);
        bctx.globalCompositeOperation = 'source-over';

        const colBottom = new Int16Array(dims.w).fill(-1);
        for (let x = 0; x < dims.w; x++) {
            for (let y = dims.h - 1; y >= 0; y--) {
                if (fdata[(y * dims.w + x) * 4 + 3] >= 16) {
                    colBottom[x] = y;
                    break;
                }
            }
        }
        return { front, back, colBottom, opaque: overlayOpaqueBounds(fdata, dims.w, dims.h) };
    }

    // Plan 2.7 / C-04 — the 0.5x crowd LOD copy of a composed sheet, baked once
    // per source canvas. Each 2x2 block votes among opaque interior non-ink
    // pixels (luma >= LOD_INK_FLOOR_LUMA) whenever present so outline ink never
    // crushes interior garments; all ties take the pixel nearest the block mean,
    // and attached 1-px bright tips survive within their cell while detached
    // specks drop. The rim is then re-baked at half resolution with
    // LOD_OUTLINE_ALPHA instead of being averaged away. Drawn at world scale 1,
    // the LOD body sits on the same texel grid as everything else.
    halfScaleSheet(source, cellSize = DEFAULT_CELL) {
        if (!source?.width || !source?.height || typeof document === 'undefined') return null;
        const cell = Math.round(Number(cellSize) || DEFAULT_CELL);
        if (cell % 2 !== 0) return null;
        let bySize = LOD_CACHE.get(source);
        const cached = bySize?.get(cell);
        if (cached && cached.width === Math.floor(source.width / 2)) return cached;
        const canvas = document.createElement('canvas');
        const width = Math.floor(source.width / 2);
        const height = Math.floor(source.height / 2);
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.imageSmoothingEnabled = false;
        const src = source.getContext?.('2d', { willReadFrequently: true })
            ?.getImageData(0, 0, width * 2, height * 2);
        if (!src) return null;
        const out = ctx.createImageData(width, height);
        downsampleMajority(src.data, width * 2, out.data, width, height, cell);
        ctx.putImageData(out, 0, 0);
        bakeSpriteOutline(ctx, width, height, cell / 2, LOD_OUTLINE_ALPHA);
        if (!bySize) {
            bySize = new Map();
            LOD_CACHE.set(source, bySize);
        }
        bySize.set(cell, canvas);
        return canvas;
    }
}

Compositor._shared = null;
Compositor._sharedListeners = [];

// W8.2a — closes the transparent gaps inside each row of an overlay (a hood's
// face opening) with the overlay's dominant cloth colour: the most frequent
// opaque colour among texels at or above the 25th luma percentile, so the
// dark outline never becomes the fill. Rows with fewer than two opaque
// texels stay as they are. RGBA in place.
export function fillOverlayGaps(data, width, height) {
    const lumas = [];
    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] >= OPAQUE_ALPHA) lumas.push(data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114);
    }
    if (!lumas.length) return data;
    lumas.sort((a, b) => a - b);
    const floor = lumas[Math.floor(lumas.length * 0.25)];
    const counts = new Map();
    let fill = 0;
    let best = 0;
    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < OPAQUE_ALPHA) continue;
        if (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114 < floor) continue;
        const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
        const n = (counts.get(key) || 0) + 1;
        counts.set(key, n);
        if (n > best) { best = n; fill = key; }
    }
    for (let y = 0; y < height; y++) {
        let first = -1;
        let last = -1;
        for (let x = 0; x < width; x++) {
            if (data[(y * width + x) * 4 + 3] < OPAQUE_ALPHA) continue;
            if (first < 0) first = x;
            last = x;
        }
        for (let x = first + 1; first >= 0 && x < last; x++) {
            const i = (y * width + x) * 4;
            if (data[i + 3] >= OPAQUE_ALPHA) continue;
            data[i] = (fill >> 16) & 255;
            data[i + 1] = (fill >> 8) & 255;
            data[i + 2] = fill & 255;
            data[i + 3] = 255;
        }
    }
    return data;
}

// Plan 2.4 — bakes the shared 1-texel warm rim into every cell of a sheet in
// place: each transparent texel with an opaque 4-neighbour in the same cell
// becomes OUTLINE_RGB at outlineAlpha (default OUTLINE_ALPHA). Cell edges are
// respected so a rim can never become a neighbouring frame's false feet.
export function bakeSpriteOutline(ctx, width, height, cellSize = DEFAULT_CELL, outlineAlpha = OUTLINE_ALPHA) {
    const cell = Math.max(1, Math.round(Number(cellSize) || DEFAULT_CELL));
    const rimAlpha = Math.max(0, Math.min(255, Math.round(Number(outlineAlpha) || OUTLINE_ALPHA)));
    const image = ctx.getImageData(0, 0, width, height);
    const data = image.data;
    const solid = new Uint8Array(width * height);
    for (let i = 0; i < solid.length; i++) solid[i] = data[i * 4 + 3] >= OPAQUE_ALPHA ? 1 : 0;
    for (let y = 0; y < height; y++) {
        const cellTop = y - (y % cell);
        for (let x = 0; x < width; x++) {
            const index = y * width + x;
            if (solid[index]) continue;
            const cellLeft = x - (x % cell);
            const touches = (x > cellLeft && solid[index - 1])
                || (x + 1 < cellLeft + cell && x + 1 < width && solid[index + 1])
                || (y > cellTop && solid[index - width])
                || (y + 1 < cellTop + cell && y + 1 < height && solid[index + width]);
            if (!touches) continue;
            const offset = index * 4;
            data[offset] = OUTLINE_RGB[0];
            data[offset + 1] = OUTLINE_RGB[1];
            data[offset + 2] = OUTLINE_RGB[2];
            data[offset + 3] = rimAlpha;
        }
    }
    ctx.putImageData(image, 0, 0);
}

// EF-6 — snow on the still (AgentSprite._snowCapCell): the one course of snow
// a body holds after standing still while snow lies in the village. Down each
// column the first texel under the silhouette's ink edge takes it (the baked
// rim and the authored outline keep their line, as on a roof's cap), kept
// only where the top lies level: a texel beside a same-row neighbour, in a
// run of at least SNOW_CAP_MIN_RUN such columns stepping at most one row. So
// it rests on brims, hoods, crowns and pauldrons, never on a staff tip, a
// mote, a spike or a 45° stick. The lighter half of the course (by the
// texel's own luma) takes the top `snow` stop and the rest the next stop
// down, so the line keeps the body's own light. Pure: the RGBA `data` of one
// width × height cell in, [x, y, colour] texels out.
export const SNOW_CAP_MIN_RUN = 3;
const SNOW_INK_MAX = 48;
const SNOW_CAP_LIT = ART_RAMPS.snow[4];
const SNOW_CAP_SHADE = ART_RAMPS.snow[3];
export function snowCapTexels(data, width, height) {
    const solid = (p) => data[p * 4 + 3] >= 128;
    const ink = (p) => Math.max(data[p * 4], data[p * 4 + 1], data[p * 4 + 2]) < SNOW_INK_MAX;
    const cap = new Int16Array(width).fill(-1);
    for (let x = 0; x < width; x++) {
        let y = 0;
        while (y < height && data[(y * width + x) * 4 + 3] < OPAQUE_ALPHA) y++;
        for (let edge = 0; edge < 2 && y < height && solid(y * width + x) && ink(y * width + x); edge++) y++;
        if (y < height && solid(y * width + x) && !ink(y * width + x)) cap[x] = y;
    }
    const level = (x) => cap[x] >= 0
        && ((x > 0 && cap[x - 1] === cap[x]) || (x + 1 < width && cap[x + 1] === cap[x]));
    const course = [];
    for (let x = 0; x < width;) {
        if (!level(x)) {
            x++;
            continue;
        }
        let end = x;
        while (end + 1 < width && level(end + 1) && Math.abs(cap[end + 1] - cap[end]) <= 1) end++;
        if (end - x + 1 >= SNOW_CAP_MIN_RUN) for (let k = x; k <= end; k++) course.push(k);
        x = end + 1;
    }
    const luma = course.map(x => lodLuma(data, (cap[x] * width + x) * 4));
    const mid = (Math.min(...luma) + Math.max(...luma)) / 2;
    return course.map((x, i) => [x, cap[x], luma[i] >= mid ? SNOW_CAP_LIT : SNOW_CAP_SHADE]);
}

function lodLuma(data, offset) {
    return data[offset] * 0.299 + data[offset + 1] * 0.587 + data[offset + 2] * 0.114;
}

export function downsampleMajority(src, srcWidth, dst, width, height, srcCellSize = DEFAULT_CELL) {
    return downsampleMajorityWithChannels(src, srcWidth, dst, width, height, srcCellSize);
}

export function downsampleMajorityWithChannels(src, srcWidth, dst, width, height, srcCellSize, packed, dstPacked) {
    const srcHeight = height * 2;
    const cell = Math.max(2, Math.round(Number(srcCellSize) || DEFAULT_CELL));
    const picks = [0, 0, 0, 0];
    const nonInk = [0, 0, 0, 0];
    for (let y = 0; y < height; y++) {
        const sy = y * 2;
        const cellTop = sy - (sy % cell);
        const cellBottom = Math.min(srcHeight, cellTop + cell);
        for (let x = 0; x < width; x++) {
            const sx = x * 2;
            const cellLeft = sx - (sx % cell);
            const cellRight = Math.min(srcWidth, cellLeft + cell);
            const base = (sy * srcWidth + sx) * 4;
            const block = [base, base + 4, base + srcWidth * 4, base + srcWidth * 4 + 4];
            let count = 0;
            for (let k = 0; k < 4; k++) {
                if (src[block[k] + 3] >= LOD_VOTE_ALPHA) picks[count++] = block[k];
            }
            const out = (y * width + x) * 4;
            if (count === 0) continue;
            if (count === 1 && lodLuma(src, picks[0]) >= LOD_DARK_LUMA) {
                let attached = false;
                const nx0 = Math.max(cellLeft, sx - 1);
                const nx1 = Math.min(cellRight - 1, sx + 2);
                const ny0 = Math.max(cellTop, sy - 1);
                const ny1 = Math.min(cellBottom - 1, sy + 2);
                for (let ny = ny0; ny <= ny1 && !attached; ny++) {
                    for (let nx = nx0; nx <= nx1; nx++) {
                        if (nx >= sx && nx <= sx + 1 && ny >= sy && ny <= sy + 1) continue;
                        if (src[(ny * srcWidth + nx) * 4 + 3] >= LOD_VOTE_ALPHA) {
                            attached = true;
                            break;
                        }
                    }
                }
                if (!attached) continue;
            }
            let nonInkCount = 0;
            if (count >= 2) {
                for (let k = 0; k < count; k++) {
                    if (lodLuma(src, picks[k]) >= LOD_INK_FLOOR_LUMA) nonInk[nonInkCount++] = picks[k];
                }
            }
            const pool = nonInkCount > 0 ? nonInk : picks;
            const poolCount = nonInkCount > 0 ? nonInkCount : count;
            let best = pool[0];
            let bestVotes = 0;
            let tied = false;
            for (let a = 0; a < poolCount; a++) {
                let votes = 0;
                for (let b = 0; b < poolCount; b++) {
                    if (src[pool[a]] === src[pool[b]] && src[pool[a] + 1] === src[pool[b] + 1]
                        && src[pool[a] + 2] === src[pool[b] + 2]) votes++;
                }
                if (votes > bestVotes) {
                    bestVotes = votes;
                    best = pool[a];
                    tied = false;
                } else if (votes === bestVotes && !(src[pool[a]] === src[best]
                    && src[pool[a] + 1] === src[best + 1] && src[pool[a] + 2] === src[best + 2])) {
                    tied = true;
                }
            }
            if (tied) {
                let mr = 0, mg = 0, mb = 0;
                for (let a = 0; a < poolCount; a++) {
                    mr += src[pool[a]];
                    mg += src[pool[a] + 1];
                    mb += src[pool[a] + 2];
                }
                mr /= poolCount;
                mg /= poolCount;
                mb /= poolCount;
                let bestDistance = Infinity;
                for (let a = 0; a < poolCount; a++) {
                    const dr = src[pool[a]] - mr;
                    const dg = src[pool[a] + 1] - mg;
                    const db = src[pool[a] + 2] - mb;
                    const distance = dr * dr + dg * dg + db * db;
                    if (distance < bestDistance) {
                        bestDistance = distance;
                        best = pool[a];
                    }
                }
            }
            dst[out] = src[best];
            dst[out + 1] = src[best + 1];
            dst[out + 2] = src[best + 2];
            dst[out + 3] = 255;
            if (dstPacked) dstPacked.set(packed.subarray(best, best + 4), out);
        }
    }
    return dst;
}
