import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { ART_RAMPS } from '../../config/artPalette.js';
import { classifyTool } from '../../domain/services/ToolIdentity.js';
import { clearEventShapeCache } from '../shared/EventShapes.js';
import { clearAgentSignatureCache } from '../shared/ModelVisualIdentity.js';
import { IMPOSTOR_BOX, validSpriteSource } from './AgentDrawPhases.js';
import { releaseGroundMarkCaches } from './AgentGroundMarks.js';
import { clearLayerCaches, layerCacheStats } from './AgentLayerRecords.js';
import { clearActionStripRefusal } from './AgentMotionController.js';
import {
    RESOURCE_OWNERSHIP,
    releaseCanvasBackingStore,
    shouldEvictAtHighWater,
    unpinnedCacheKeys,
} from './CanvasBudget.js';
import { clearClaudeHaloStampCache } from './ClaudeEffortHalo.js';
import { Compositor, bakeSpriteOutline, sourceGeneration } from './Compositor.js';
import { clearNeonPrismStampCache } from './NeonEffortPrism.js';
import { releasePennantCaches } from './PixelPennant.js';
import { clearProviderEffortRegaliaCache } from './ProviderEffortRegalia.js';
import { DEFAULT_CELL, DIRECTIONS } from './SpriteSheet.js';
import { packGeometryPixels } from './gpu/GpuSceneBuilder.js';

// Impostor token (plan 2.1/2.7 retune): a whole-pixel provider diamond sized
// against the 1:1 body (48–75 world px) — about a third of its height, as the
// old kite was of the 82–120 px bodies. Half-widths per row from the apex
// (y = -16) to the toe (y = 2); the feet anchor is y = 0.
export const IMPOSTOR_TOP = -16;
export const IMPOSTOR_HALF_WIDTHS = Object.freeze([1, 2, 3, 3, 4, 5, 5, 6, 6, 7, 7, 6, 6, 5, 4, 3, 3, 2, 1]);
export const IMPOSTOR_OUTLINE = '#070a0c';

// W3-D — body marks (rain shoulders, mended hem, salt cuff) are body
// pixels: only a texel at least this opaque is body (the compositor's baked
// rim is OUTLINE_ALPHA 128, so it never counts), and every mark keeps one
// texel in from its run's ends, off the silhouette's own outline.
export const BODY_MARK_ALPHA_MIN = 200;

const XRAY_SILHOUETTE_CACHE_MAX = 192;
const XRAY_MASKED_CACHE_MAX = 160;
// Both LRUs at 92px need 11.4 MiB. Larger cells share the same allowance.
const XRAY_CACHE_BYTES = 12 * 1024 * 1024;
const XRAY_SILHOUETTES = new Map();
const XRAY_MASKED = new Map();
const XRAY_POSE_BY_CANVAS = new WeakMap();
let xrayCacheBytes = 0;
let xrayMaskScratch = null;
let xrayMaskContext = null;
let budgetImpostorMaskCanvas = null;

function parseHexRgb(value) {
    const raw = String(value || '#ffffff').replace('#', '');
    return Object.freeze([
        parseInt(raw.slice(0, 2), 16) || 0,
        parseInt(raw.slice(2, 4), 16) || 0,
        parseInt(raw.slice(4, 6), 16) || 0,
    ]);
}

export const XRAY_PALETTES = Object.freeze({
    working: Object.freeze({
        rim: parseHexRgb(ART_RAMPS.snow[0]),
        rimAlpha: 148,
        fill: parseHexRgb(ART_RAMPS.slate[1]),
        fillAlpha: 88,
        dither: true,
    }),
    selected: Object.freeze({
        rim: parseHexRgb(ART_RAMPS.trimGold[3]),
        rimAlpha: 245,
        fill: parseHexRgb(ART_RAMPS.trimGold[1]),
        fillAlpha: 108,
        dither: false,
    }),
});

// Numeric keys share the lifetime of the string-keyed cell measurements.
// The profile commit and resource release already clear this map.
export function facingGeometry(sprite, direction) {
    const cache = sprite._cellBoundsCache;
    const version = sprite.assets?.assetVersion;
    const generation = sprite.spriteCanvas.__cvSourceGeneration;
    const sheet = sprite.spriteSheet;
    let stable = cache.get(direction);
    if (!stable || stable.sheet !== sheet || stable.version !== version || stable.generation !== generation) {
        stable = { sheet, version, generation, width: null };
        cache.set(direction, stable);
    }
    return stable;
}

function canvasEstimateBytes(canvas) {
    return Math.max(0, Number(canvas?.width) || 0) * Math.max(0, Number(canvas?.height) || 0) * 4;
}

// Committed sheets and strips are replaced by identity. Include explicit
// revision stamps too, for sources repainted on the same backing store.
function xraySourceKey(source) {
    const revision = source.__cvGeneration == null && source.__cvSourceGeneration == null
        ? '' : JSON.stringify([source.__cvGeneration, source.__cvSourceGeneration]);
    return `${sourceGeneration(source)},${source.width},${source.height},${revision}`;
}

function touchXray(cache, key) {
    const entry = cache.get(key);
    if (entry) {
        cache.delete(key);
        cache.set(key, entry);
    }
    return entry;
}

function evictXray(cache, key) {
    const entry = cache.get(key);
    cache.delete(key);
    if (entry.pose) {
        entry.pose.masks.delete(key);
    } else {
        // No future draw can reuse a mask once its silhouette ID retires.
        for (const maskKey of entry.masks) evictXray(XRAY_MASKED, maskKey);
        for (const owner of entry.owners) owner.delete(key);
        XRAY_POSE_BY_CANVAS.delete(entry.canvas);
    }
    xrayCacheBytes -= canvasEstimateBytes(entry.canvas);
    releaseCanvasBackingStore(entry.canvas);
}

function cacheXray(key, canvas, pose = null) {
    const cache = pose ? XRAY_MASKED : XRAY_SILHOUETTES;
    const limit = pose ? XRAY_MASKED_CACHE_MAX : XRAY_SILHOUETTE_CACHE_MAX;
    const bytes = canvasEstimateBytes(canvas);
    if (bytes * (pose ? 2 : 1) > XRAY_CACHE_BYTES) return null;
    if (cache.size >= limit) evictXray(cache, cache.keys().next().value);
    while (xrayCacheBytes + bytes > XRAY_CACHE_BYTES) {
        const oldest = XRAY_MASKED.size ? XRAY_MASKED : XRAY_SILHOUETTES;
        evictXray(oldest, oldest.keys().next().value);
    }
    const entry = pose ? { canvas, pose } : { canvas, owners: new Set(), masks: new Set() };
    if (pose) pose.masks.add(key);
    else XRAY_POSE_BY_CANVAS.set(canvas, entry);
    cache.set(key, entry);
    xrayCacheBytes += bytes;
    return entry;
}

// The profile-swap hook clears this index like the former private cache.
// Only keys live here, so it can never resize another sprite's canvas.
class XrayPoseRefs extends Map {
    retain(key, entry) {
        this.delete(key);
        this.set(key, null);
        entry.owners.add(this);
        if (this.size > 16) this.release(this.keys().next().value);
    }

    release(key) {
        const entry = XRAY_SILHOUETTES.get(key);
        this.delete(key);
        entry.owners.delete(this);
        if (!entry.owners.size) evictXray(XRAY_SILHOUETTES, key);
    }

    clear() {
        for (const key of this.keys()) this.release(key);
    }
}

// The occlusion pass pools and mutates hits and ranges every frame. Record
// only their normalized numbers for the synchronous miss path, never images.
// Each command is [occluder index, dx, dy, top, left, right].
const XRAY_CLIPS = [];
function xrayOcclusionKey(occluders, dstX, dstY, dstW, dstH) {
    XRAY_CLIPS.length = 0;
    let key = '';
    let hasImage = false;
    for (let i = 0; i < occluders.length; i++) {
        const occ = occluders[i];
        if (!occ?.image) continue;
        hasImage = true;
        const top = occ.rowStart > 0 ? Math.max(0, Math.floor(occ.dy + occ.rowStart - dstY)) : 0;
        if (top >= dstH) continue;
        const dx = Math.round(occ.dx - dstX);
        const dy = Math.round(occ.dy - dstY);
        let ranges = '';
        if (Array.isArray(occ.clipRanges)) {
            for (const [x0, x1] of occ.clipRanges) {
                const left = Math.max(0, Math.floor(x0 - dstX));
                const right = Math.min(dstW, Math.ceil(x1 - dstX));
                if (right <= left) continue;
                ranges += `:${left},${right}`;
                XRAY_CLIPS.push(i, dx, dy, top, left, right);
            }
            if (!ranges) continue;
        } else {
            XRAY_CLIPS.push(i, dx, dy, top, 0, top ? dstW : 0);
        }
        key += `|${xraySourceKey(occ.image)},${dx},${dy},${top}${ranges}`;
    }
    // No image means the direct silhouette fallback. An empty intersection
    // with real occluders instead means there is nothing to paint.
    return hasImage ? key : null;
}

function paintMaskedXray(ctx, silhouette, occluders, dstH) {
    ctx.imageSmoothingEnabled = false;
    ctx.globalCompositeOperation = 'source-over';
    try {
        for (let i = 0; i < XRAY_CLIPS.length; i += 6) {
            const image = occluders[XRAY_CLIPS[i]].image;
            const top = XRAY_CLIPS[i + 3];
            const left = XRAY_CLIPS[i + 4];
            const right = XRAY_CLIPS[i + 5];
            if (right) {
                ctx.save();
                ctx.beginPath();
                ctx.rect(left, top, right - left, dstH - top);
                ctx.clip();
                try {
                    ctx.drawImage(image, XRAY_CLIPS[i + 1], XRAY_CLIPS[i + 2]);
                } finally {
                    ctx.restore();
                }
            } else {
                ctx.drawImage(image, XRAY_CLIPS[i + 1], XRAY_CLIPS[i + 2]);
            }
        }
        ctx.globalCompositeOperation = 'source-in';
        ctx.drawImage(silhouette, 0, 0);
    } finally {
        ctx.globalCompositeOperation = 'source-over';
    }
}

function buildMaskedXray(key, silhouette, occluders, dstW, dstH) {
    const canvas = document.createElement('canvas');
    canvas.width = dstW;
    canvas.height = dstH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    paintMaskedXray(ctx, silhouette, occluders, dstH);
    const pose = XRAY_POSE_BY_CANVAS.get(silhouette);
    if (pose) cacheXray(key, canvas, pose);
    return canvas;
}

// Walker offsets usually last one frame. Keep their masks out of the pose LRU.
function buildMaskedXrayIntoScratch(silhouette, occluders, dstW, dstH) {
    const canvas = xrayMaskScratch ||= document.createElement('canvas');
    if (!xrayMaskContext || canvas.width < dstW) canvas.width = dstW;
    if (!xrayMaskContext || canvas.height < dstH) canvas.height = dstH;
    const ctx = xrayMaskContext ||= canvas.getContext('2d');
    if (!ctx) return null;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, dstW, dstH);
    paintMaskedXray(ctx, silhouette, occluders, dstH);
    return canvas;
}

export function getXraySilhouetteCanvas(sprite, body, dstW, dstH, mode) {
    if (typeof document === 'undefined') return null;
    const key = `${xraySourceKey(body.canvas)}|${mode}|${body.sx},${body.sy},${body.sw},${body.sh}|${dstW},${dstH}`;
    const refs = sprite._xraySilhouetteCache instanceof XrayPoseRefs
        ? sprite._xraySilhouetteCache : (sprite._xraySilhouetteCache = new XrayPoseRefs());
    const existing = touchXray(XRAY_SILHOUETTES, key);
    if (existing) {
        refs.retain(key, existing);
        return existing.canvas;
    }
    const canvas = document.createElement('canvas');
    canvas.width = dstW;
    canvas.height = dstH;
    const sctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!sctx) return null;
    sctx.imageSmoothingEnabled = false;
    sctx.clearRect(0, 0, dstW, dstH);
    sctx.drawImage(body.canvas, body.sx, body.sy, body.sw, body.sh, 0, 0, dstW, dstH);
    const imgData = sctx.getImageData(0, 0, dstW, dstH);
    const data = imgData.data;
    const opaque = new Uint8Array(dstW * dstH);
    for (let i = 0, p = 3; i < opaque.length; i++, p += 4) {
        if (data[p] > 24) opaque[i] = 1;
    }
    const { rim, rimAlpha, fill, fillAlpha, dither } = sprite._xrayPalette(mode);
    for (let y = 0; y < dstH; y++) {
        const row = y * dstW;
        for (let x = 0; x < dstW; x++) {
            const idx = row + x;
            const p = idx * 4;
            if (!opaque[idx]) {
                data[p + 3] = 0;
                continue;
            }
            const isRim = x === 0 || y === 0 || x === dstW - 1 || y === dstH - 1
                || !opaque[idx - 1] || !opaque[idx + 1]
                || !opaque[idx - dstW] || !opaque[idx + dstW];
            if (isRim) {
                data[p] = rim[0];
                data[p + 1] = rim[1];
                data[p + 2] = rim[2];
                data[p + 3] = rimAlpha;
            } else if (!dither || (((x + y) & 1) === 0)) {
                data[p] = fill[0];
                data[p + 1] = fill[1];
                data[p + 2] = fill[2];
                data[p + 3] = fillAlpha;
            } else {
                data[p + 3] = 0;
            }
        }
    }
    sctx.putImageData(imgData, 0, 0);
    const entry = cacheXray(key, canvas);
    if (entry) refs.retain(key, entry);
    return canvas;
}

export function getBudgetImpostorPoseCell(sprite) {
    if (typeof document === 'undefined') return null;
    let canvas = budgetImpostorMaskCanvas;
    if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.width = IMPOSTOR_BOX.width;
        canvas.height = IMPOSTOR_BOX.height;
        const ictx = canvas.getContext('2d');
        if (!ictx) return null;
        ictx.imageSmoothingEnabled = false;
        ictx.translate(-IMPOSTOR_BOX.left, -IMPOSTOR_BOX.top);
        ictx.fillStyle = IMPOSTOR_OUTLINE;
        ictx.fillRect(-1, IMPOSTOR_TOP - 1, 2, 1);
        IMPOSTOR_HALF_WIDTHS.forEach((half, index) => {
            ictx.fillRect(-half - 1, IMPOSTOR_TOP + index, (half + 1) * 2, 1);
        });
        ictx.fillRect(-1, IMPOSTOR_TOP + IMPOSTOR_HALF_WIDTHS.length, 2, 1);
        ictx.fillRect(-3, IMPOSTOR_TOP - 5, 6, 6);
        budgetImpostorMaskCanvas = canvas;
    }
    return {
        canvas,
        sx: 0,
        sy: 0,
        sw: IMPOSTOR_BOX.width,
        sh: IMPOSTOR_BOX.height,
        dx: sprite._placeX + IMPOSTOR_BOX.left,
        dy: sprite._placeY + IMPOSTOR_BOX.top,
        drawScale: 1,
    };
}

export function drawXraySilhouetteAtScreenPosition(sprite, ctx, mode = 'selected', occluders = null, contextReady = false) {
    if (sprite._lowZoomImpostor || (!sprite.selected && sprite._zoom < 1)) return;
    const body = sprite._budgetImpostorXray ? sprite._getBudgetImpostorPoseCell() : sprite._poseCell;
    if ((!sprite._budgetImpostorXray && !sprite.spriteCanvas) || !body?.canvas || !(body.sw > 0) || !(body.sh > 0)) return;
    const drawScale = body.drawScale || 1;
    const dstW = Math.max(1, Math.round(body.sw * drawScale));
    const dstH = Math.max(1, Math.round(body.sh * drawScale));
    const dstX = Math.round(body.dx);
    const dstY = Math.round(body.dy);
    const mask = Array.isArray(occluders) && typeof document !== 'undefined'
        ? xrayOcclusionKey(occluders, dstX, dstY, dstW, dstH) : null;
    if (mask === '') return;
    const silhouette = sprite._getXraySilhouetteCanvas(body, dstW, dstH, mode);
    if (!silhouette) return;

    let bitmap = silhouette;
    if (mask) {
        const key = `${sourceGeneration(silhouette)}|${mode}|${dstW},${dstH}${mask}`;
        bitmap = touchXray(XRAY_MASKED, key)?.canvas
            || (sprite.moving
                ? buildMaskedXrayIntoScratch(silhouette, occluders, dstW, dstH)
                : buildMaskedXray(key, silhouette, occluders, dstW, dstH))
            || silhouette;
    }
    if (!contextReady) {
        ctx.save();
        ctx.imageSmoothingEnabled = false;
        ctx.globalAlpha = 1;
    }
    if (bitmap === xrayMaskScratch) {
        ctx.drawImage(bitmap, 0, 0, dstW, dstH, dstX, dstY, dstW, dstH);
    } else {
        ctx.drawImage(bitmap, dstX, dstY);
    }
    if (!contextReady) ctx.restore();
}

// Immutable composed sheets share alpha archaeology, not body placement.
// PF-3 — every sheet is indexed twice: by canvas identity (the live sheet's
// own measurements, never evicted while the canvas lives) and by content
// generation (the committed profile key plus the asset version it baked
// against; the profile key already encodes sprite, palette, variant,
// accessory, equipment, weapon-scrub class and team trim). A re-baked sheet
// — a cache eviction behind identical pixels, fresh canvas object — inherits
// its measured cells through the generation index instead of re-scanning
// them. The generation index is bounded, least-recently-used first and never
// smaller than the live profile set; a miss there only costs the measure the
// identity index always cost.
const SHEET_CONTENT_METADATA = new Map();
const SHEET_CANVAS_METADATA = new WeakMap();
export const ACTIVE_PROFILE_REFS = new Map();
export const GPU_AGENT_CHANNEL_ATLAS_RECORDS = new Map();

function sheetMetadataEntryLimit() {
    return Math.max(48, ACTIVE_PROFILE_REFS.size);
}

function sheetContentMetadata(contentKey) {
    let metadata = SHEET_CONTENT_METADATA.get(contentKey);
    if (metadata) {
        SHEET_CONTENT_METADATA.delete(contentKey);
        SHEET_CONTENT_METADATA.set(contentKey, metadata);
        return metadata;
    }
    metadata = new Map();
    SHEET_CONTENT_METADATA.set(contentKey, metadata);
    while (SHEET_CONTENT_METADATA.size > sheetMetadataEntryLimit()) {
        SHEET_CONTENT_METADATA.delete(SHEET_CONTENT_METADATA.keys().next().value);
    }
    return metadata;
}

// V7 — foot anchors: one row of eight facings per sheet content (the sprite
// id with its head and source generation), shared by every body that wears it.
// A sprite keeps its row while its sheet stands, so a frame reads one slot.
const FOOT_ANCHORS = new Map();

export function footAnchorRow(sprite) {
    const sheet = sprite.spriteSheet;
    const version = sprite.assets?.assetVersion;
    const generation = sprite.spriteCanvas.__cvSourceGeneration;
    const held = sprite._footAnchors;
    if (held && held.sheet === sheet && held.version === version && held.generation === generation) return held.row;
    const contentKey = sprite._sheetContentKey();
    let row = FOOT_ANCHORS.get(contentKey);
    if (row) FOOT_ANCHORS.delete(contentKey);
    else row = new Array(DIRECTIONS.length).fill(null);
    FOOT_ANCHORS.set(contentKey, row);
    while (FOOT_ANCHORS.size > sheetMetadataEntryLimit()) FOOT_ANCHORS.delete(FOOT_ANCHORS.keys().next().value);
    sprite._footAnchors = { sheet, version, generation, row };
    return row;
}

function sheetCanvasMetadata(source) {
    let metadata = SHEET_CANVAS_METADATA.get(source);
    if (!metadata) {
        metadata = new Map();
        SHEET_CANVAS_METADATA.set(source, metadata);
    }
    return metadata;
}

// One metadata entry under `key`, shared across a sheet's re-bakes: the
// canvas-identity index answers first, the content generation inherits, and
// only a miss under both computes (once) and writes both.
export function sheetMetadataEntry(source, contentKey, key, compute) {
    const byCanvas = sheetCanvasMetadata(source);
    let value = byCanvas.get(key);
    if (value) return value;
    const shared = contentKey != null ? sheetContentMetadata(contentKey) : null;
    if (shared) {
        value = shared.get(key);
        if (value) {
            byCanvas.set(key, value);
            return value;
        }
    }
    value = compute();
    byCanvas.set(key, value);
    if (shared) shared.set(key, value);
    return value;
}

export function fallbackCellContentBounds(cell) {
    return { minX: 24, minY: 12, maxX: cell.sw - 24, maxY: cell.sh - 18 };
}

// Opaque content bounds of one cell inside an immutable composed sheet.
export function measureCellContentBounds(source, cell, contentKey = null) {
    if (!validSpriteSource(source)) return fallbackCellContentBounds(cell);
    const key = `${cell.sx},${cell.sy},${cell.sw},${cell.sh}`;
    return sheetMetadataEntry(source, contentKey, key, () => {
        const scratch = document.createElement('canvas');
        scratch.width = cell.sw;
        scratch.height = cell.sh;
        const scratchCtx = scratch.getContext('2d', { willReadFrequently: true });
        scratchCtx.imageSmoothingEnabled = false;
        scratchCtx.drawImage(source, cell.sx, cell.sy, cell.sw, cell.sh, 0, 0, cell.sw, cell.sh);
        const data = scratchCtx.getImageData(0, 0, cell.sw, cell.sh).data;
        let minX = cell.sw;
        let minY = cell.sh;
        let maxX = 0;
        let maxY = 0;
        for (let y = 0; y < cell.sh; y++) {
            for (let x = 0; x < cell.sw; x++) {
                if (data[(y * cell.sw + x) * 4 + 3] < 16) continue;
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
            }
        }
        return maxX > minX && maxY > minY
            ? { minX, minY, maxX, maxY }
            : fallbackCellContentBounds(cell);
    });
}

/**
 * Per-row opaque runs of one RGBA cell: `rows[y]` is a flat list of
 * inclusive `[x0, x1, x0, x1, ...]` spans of texels whose alpha is at least
 * `alphaMin`, left to right; an empty list for a clear row.
 */
export function cellOpaqueRowRuns(data, width, height, alphaMin = BODY_MARK_ALPHA_MIN) {
    const rows = new Array(height);
    for (let y = 0; y < height; y++) {
        const runs = [];
        let start = -1;
        for (let x = 0; x < width; x++) {
            const opaque = data[(y * width + x) * 4 + 3] >= alphaMin;
            if (opaque && start < 0) start = x;
            if (!opaque && start >= 0) {
                runs.push(start, x - 1);
                start = -1;
            }
        }
        if (start >= 0) runs.push(start, width - 1);
        rows[y] = runs;
    }
    return rows;
}

// Opaque row runs of one cell inside an immutable composed sheet or strip,
// cached beside its content bounds.
export function measureCellRowRuns(source, cell, contentKey = null) {
    if (!validSpriteSource(source) || typeof document === 'undefined') return null;
    const key = `runs|${cell.sx},${cell.sy},${cell.sw},${cell.sh}`;
    return sheetMetadataEntry(source, contentKey, key, () => {
        const scratch = document.createElement('canvas');
        scratch.width = cell.sw;
        scratch.height = cell.sh;
        const scratchCtx = scratch.getContext('2d', { willReadFrequently: true });
        if (!scratchCtx) return null;
        scratchCtx.imageSmoothingEnabled = false;
        scratchCtx.drawImage(source, cell.sx, cell.sy, cell.sw, cell.sh, 0, 0, cell.sw, cell.sh);
        return cellOpaqueRowRuns(scratchCtx.getImageData(0, 0, cell.sw, cell.sh).data, cell.sw, cell.sh);
    });
}

// The runs of row `y` shrunk one texel at each end (empty where a run is
// under three texels wide), as `[x0, x1]` pairs.
function insetRuns(rows, y) {
    const runs = rows[y] || [];
    const out = [];
    for (let i = 0; i + 1 < runs.length; i += 2) {
        const a = runs[i] + 1;
        const b = runs[i + 1] - 1;
        if (b >= a) out.push([a, b]);
    }
    return out;
}

/**
 * W3-D — where one drawn body cell's marks land, in cell texels, read off its
 * own opaque row runs (`cellOpaqueRowRuns`) so no mark texel is ever off the
 * body:
 * - `shoulders`: the rain glaze, two rows at ~39 % of the body's height (the
 *   shoulder line, under the head and hat brim), every inset run of each row;
 * - `stitches`: 1..4 single texels two apart, centred in the widest inset run
 *   3 rows above the lowest body row (4 rows when that row has no room);
 * - `cuff`: 2 single texels 1 row above the lowest body row (2 rows when that
 *   row has no room), one per leg when the row shows two;
 * - `mouth`: the face's outer texel on the facing side at ~24 % of the body's
 *   height, where a breath puff starts (the puff itself is air, off the body).
 * Each list is empty (`mouth` null) when not asked for or with no room.
 */
export function bodyMarkPixels(rows, {
    shoulders = false,
    stitches = 0,
    saltCuff = false,
    breath = false,
    west = false,
} = {}) {
    const out = { shoulders: [], stitches: [], cuff: [], mouth: null, top: -1, bottom: -1 };
    if (!Array.isArray(rows)) return out;
    let top = -1;
    let bottom = -1;
    for (let y = 0; y < rows.length; y++) {
        if (!rows[y]?.length) continue;
        if (top < 0) top = y;
        bottom = y;
    }
    out.top = top;
    out.bottom = bottom;
    if (top < 0 || bottom - top < 8) return out;
    const height = bottom - top;
    if (shoulders) {
        const y0 = top + Math.round(height * 0.39);
        for (const y of [y0, y0 + 1]) {
            for (const [a, b] of insetRuns(rows, y)) out.shoulders.push({ x: a, y, w: b - a + 1 });
        }
    }
    const count = Math.max(0, Math.min(4, Math.trunc(Number(stitches) || 0)));
    if (count > 0) {
        for (const y of [bottom - 3, bottom - 4]) {
            let widest = null;
            for (const run of insetRuns(rows, y)) {
                if (!widest || run[1] - run[0] > widest[1] - widest[0]) widest = run;
            }
            if (!widest) continue;
            const span = widest[1] - widest[0] + 1;
            const n = Math.min(count, span);
            const gap = n > 1 && span >= 2 * n - 1 ? 2 : 1;
            const used = (n - 1) * gap + 1;
            const start = widest[0] + Math.floor((span - used) / 2);
            for (let i = 0; i < n; i++) out.stitches.push({ x: start + i * gap, y });
            break;
        }
    }
    if (saltCuff) {
        for (const y of [bottom - 1, bottom - 2]) {
            const runs = insetRuns(rows, y);
            if (!runs.length) continue;
            if (runs.length >= 2) {
                const first = runs[0];
                const last = runs[runs.length - 1];
                out.cuff = [
                    { x: (first[0] + first[1]) >> 1, y },
                    { x: (last[0] + last[1]) >> 1, y },
                ];
                break;
            }
            const [a, b] = runs[0];
            if (b - a < 2) continue;
            const third = Math.max(1, Math.floor((b - a + 1) / 3));
            out.cuff = [{ x: a + third - 1, y }, { x: b - third + 1, y }];
            break;
        }
    }
    if (breath) {
        const y = top + Math.round(height * 0.24);
        const runs = rows[y] || [];
        if (runs.length) out.mouth = { x: west ? runs[0] : runs[runs.length - 1], y };
    }
    return out;
}

const TOOL_CLASSIFICATION_CACHE_LIMIT = 160;
const TOOL_CLASSIFICATION_CACHE = new Map();
const PROCESSED_SPRITE_CACHE = new Map();
const PROCESSED_SPRITE_CACHE_ENTRY_LIMIT = 24;
const PROCESSED_SPRITE_CACHE_PIXEL_LIMIT = 12_500_000;
let processedSpriteCachePixels = 0;
const SHARED_DERIVED_HIGH_WATER_ESTIMATE_BYTES = 192 * 1024 * 1024;
// B.2 — V9 packed geometry (flag 32): one canvas per authored material +
// occluder sidecar pair, R material id (255 = none), G height, B strength
// (0 = none), A presence. It replaces the separate occluder companion, so the
// agent atlas carries one geometry channel instead of two. Keyed by both
// source identities (including null); regenerated art has new source objects.
// A frame crop packs inline; a sheet-size pair packs inline at most once per
// CHANNEL_WORK_GAP_MS, and otherwise waits for the derived-art queue (one job
// per idle tick, even when every tick arrives through its timeout under a busy crowd).
const PACKED_GEOMETRY_CACHE = new Map();
const PACKED_GEOMETRY_CACHE_PIXEL_LIMIT = 16_000_000;
const PACKED_GEOMETRY_INLINE_PIXELS = 65_536;
let packedGeometryCachePixels = 0;
// Emissive sources proven all-transparent carry no authored emission and are
// dropped from the agent atlas (a zero emissive map shades exactly like none).
const AUTHORED_EMISSION = new WeakMap();
const CHANNEL_SOURCE_IDS = new WeakMap();
let channelSourceSerial = 0;

function channelSourceId(source) {
    let id = CHANNEL_SOURCE_IDS.get(source);
    if (!id) {
        id = ++channelSourceSerial;
        CHANNEL_SOURCE_IDS.set(source, id);
    }
    return id;
}

// Straight (non-premultiplied) RGBA of a channel source through a
// software-backed scratch canvas; authored channel alpha is 0 or 255.
function readChannelPixels(source, width, height) {
    if (!source) return null;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0);
    const data = ctx.getImageData(0, 0, width, height).data;
    canvas.width = 0;
    canvas.height = 0;
    return data;
}

function packGeometryChannels(material, occluder) {
    const base = material || occluder;
    const width = base?.width || 0;
    const height = base?.height || 0;
    if (!width || !height || typeof document === 'undefined') return null;
    if (material && occluder && (occluder.width !== width || occluder.height !== height)) return null;
    const pixels = packGeometryPixels(
        readChannelPixels(material, width, height),
        readChannelPixels(occluder, width, height),
        width * height,
    );
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    // CPU-backed: it only feeds the CPU agent atlas, and a GPU-backed canvas
    // kept a GPU upload of every sheet-size put (2.6 MB each).
    canvas.getContext('2d', { willReadFrequently: true })?.putImageData(new ImageData(pixels, width, height), 0, 0);
    return canvas;
}

// Evicted canvases are only dropped from the cache (never released): a record
// built this frame may still sample one, and the GC frees it afterwards.
function trimPackedGeometryCache() {
    for (const [key, entry] of PACKED_GEOMETRY_CACHE) {
        if (packedGeometryCachePixels <= PACKED_GEOMETRY_CACHE_PIXEL_LIMIT) break;
        if (!entry.canvas) continue;
        PACKED_GEOMETRY_CACHE.delete(key);
        packedGeometryCachePixels -= entry.canvas.width * entry.canvas.height;
    }
}

const CHANNEL_WORK_GAP_MS = 32;
let lastChannelWorkAt = -Infinity;

function runChannelWork(pixels, key, assets, build) {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (pixels <= PACKED_GEOMETRY_INLINE_PIXELS || now - lastChannelWorkAt >= CHANNEL_WORK_GAP_MS) {
        if (pixels > PACKED_GEOMETRY_INLINE_PIXELS) lastChannelWorkAt = now;
        build();
        return;
    }
    assets?.enqueueDerivedArt?.({ key, kind: 'agent', onScreen: true, build });
}

// The packed geometry canvas for one sidecar pair, or null while it is being
// packed (the body then takes its record defaults, like a pending crop).
export function packedGeometrySource(material, occluder, assets) {
    const base = material || occluder;
    if (!validSpriteSource(base)) return null;
    const key = `${material ? channelSourceId(material) : 0}:${occluder ? channelSourceId(occluder) : 0}:${base.width}x${base.height}`;
    let entry = PACKED_GEOMETRY_CACHE.get(key);
    if (entry?.canvas) {
        PACKED_GEOMETRY_CACHE.delete(key);
        PACKED_GEOMETRY_CACHE.set(key, entry);
        return entry.canvas;
    }
    if (!entry) {
        entry = { canvas: null };
        PACKED_GEOMETRY_CACHE.set(key, entry);
    }
    const pending = entry;
    const build = () => {
        if (PACKED_GEOMETRY_CACHE.get(key) !== pending || pending.canvas) {
            material = null;
            occluder = null;
            return;
        }
        pending.canvas = packGeometryChannels(material, occluder);
        material = null;
        occluder = null;
        if (!pending.canvas) {
            PACKED_GEOMETRY_CACHE.delete(key);
            return;
        }
        packedGeometryCachePixels += pending.canvas.width * pending.canvas.height;
        trimPackedGeometryCache();
    };
    runChannelWork(base.width * base.height, `packed-geometry:${key}`, assets, build);
    return pending.canvas;
}

// The emissive source when it carries authored emission; null once a scan
// proves it transparent. Unscanned sources pass through (identical shading).
export function authoredEmissionSource(emissive, assets) {
    if (!emissive) return null;
    const known = AUTHORED_EMISSION.get(emissive);
    if (known === true) return emissive;
    if (known === false) return null;
    runChannelWork((emissive.width || 0) * (emissive.height || 0), `authored-emission:${channelSourceId(emissive)}`, assets, () => {
        if (AUTHORED_EMISSION.has(emissive)) return;
        const data = readChannelPixels(emissive, emissive.width || 0, emissive.height || 0);
        let authored = false;
        for (let i = 3; data && i < data.length; i += 4) {
            if (data[i] > 0) {
                authored = true;
                break;
            }
        }
        AUTHORED_EMISSION.set(emissive, authored);
    });
    return AUTHORED_EMISSION.get(emissive) === false ? null : emissive;
}

// VQ-9 / EF-6 — the frost tint and snow course cells of every body, in one
// LRU: rate-limited crowds of one model share their cells instead of keeping a
// private set each. The entry cap also bounds the empty snow courses, which
// carry no pixels.
const WEATHER_CELL_CACHE_BYTES = 16 * 1024 * 1024;
const WEATHER_CELL_CACHE_MAX = 2048;
const WEATHER_CELLS = new Map(); // key -> { canvas (null: no level top), epoch }
let weatherCellBytes = 0;
let weatherCellEpoch = 0; // counts insertions
let retiredWeatherCells = [];

function zeroRetiredWeatherCells() {
    const retired = retiredWeatherCells;
    retiredWeatherCells = [];
    for (const canvas of retired) releaseCanvasBackingStore(canvas);
}

// A record laid out earlier this frame may still sample an evicted cell, and
// a frame records, uploads and submits in one task: zero it in the next.
function evictWeatherCell(key) {
    const { canvas } = WEATHER_CELLS.get(key);
    WEATHER_CELLS.delete(key);
    if (!canvas) return;
    weatherCellBytes -= canvasEstimateBytes(canvas);
    if (!retiredWeatherCells.length) setTimeout(zeroRetiredWeatherCells, 0);
    retiredWeatherCells.push(canvas);
}

// Undefined on a miss. Recency only decides an eviction, so a hit moves to the
// back once per insertion: a warm crowd reorders nothing.
export function touchWeatherCell(key) {
    const entry = WEATHER_CELLS.get(key);
    if (!entry) return undefined;
    if (entry.epoch !== weatherCellEpoch) {
        entry.epoch = weatherCellEpoch;
        WEATHER_CELLS.delete(key);
        WEATHER_CELLS.set(key, entry);
    }
    return entry.canvas;
}

export function cacheWeatherCell(key, canvas) {
    const bytes = canvasEstimateBytes(canvas);
    while (WEATHER_CELLS.size && (weatherCellBytes + bytes > WEATHER_CELL_CACHE_BYTES
        || WEATHER_CELLS.size >= WEATHER_CELL_CACHE_MAX)) evictWeatherCell(WEATHER_CELLS.keys().next().value);
    WEATHER_CELLS.set(key, { canvas, epoch: ++weatherCellEpoch });
    weatherCellBytes += bytes;
    return canvas;
}

// The key names every pixel input. Frost is a flat silhouette, so palette
// variants share it; the snow course picks its shades from the painted colours,
// and a gear cut-out belongs to one whole profile. A held pose compares scalars
// and builds no string.
export function weatherCellKey(sprite, kind, cell, source, gear) {
    const sheet = source?.__cvDressedKey || sourceGeneration(source || sprite.spriteCanvas);
    const profile = sprite._layerProfile || null;
    const memos = sprite._weatherCellKeys || (sprite._weatherCellKeys = {});
    const memo = memos[kind] || (memos[kind] = {});
    if (memo.key && memo.sheet === sheet && memo.profile === profile && memo.profileKey === sprite._spriteProfileKey
        && memo.gear === Boolean(gear) && memo.sx === cell.sx && memo.sy === cell.sy
        && memo.sw === cell.sw && memo.sh === cell.sh) return memo.key;
    const scope = gear ? `${sprite._spriteProfileKey}:gear`
        : profile ? `${profile.identity?.modelClass || ''}${kind === 'snow' ? `:${profile.palette?.key || ''}` : ''}` : '';
    memo.sheet = sheet;
    memo.profile = profile;
    memo.profileKey = sprite._spriteProfileKey;
    memo.gear = Boolean(gear);
    memo.sx = cell.sx;
    memo.sy = cell.sy;
    memo.sw = cell.sw;
    memo.sh = cell.sh;
    memo.key = `${kind}:${scope}|${sheet}:${cell.sx},${cell.sy},${cell.sw},${cell.sh}`;
    return memo.key;
}

function entryProfileKey(entry) {
    return entry?.profileKey || entry?.__cvProfileKey || '';
}

function entryIsPinned(entry, profiles) {
    if (profiles.has(entryProfileKey(entry))) return true;
    for (const key of entry?.__cvProfileKeys || []) {
        if (profiles.has(key)) return true;
    }
    return false;
}

function activeProfilePins() {
    return new Set(ACTIVE_PROFILE_REFS.keys());
}

export function releaseSharedEntry(entry) {
    for (const canvas of [entry?.canvas, entry?.albedo, entry?.lod, entry]) {
        if (typeof canvas?.getContext === 'function') releaseCanvasBackingStore(canvas);
    }
}

// FP-8 — the processed-sprite LRU holds at least every live distinct
// identity (live profiles are pinned anyway), so a departed identity is not
// evicted the moment the roster passes 24; the pixel cap still bounds memory.
function processedSpriteEntryLimit() {
    return Math.max(PROCESSED_SPRITE_CACHE_ENTRY_LIMIT, ACTIVE_PROFILE_REFS.size);
}

export function oldestUnpinnedCacheKey(map) {
    const profiles = activeProfilePins();
    for (const [key, entry] of map) {
        if (!entryIsPinned(entry, profiles)) return key;
    }
    return null;
}

export function prepareProcessedSpriteCanvas(baseCanvas, identity, profileKey, clearSidearm) {
    const cacheKey = `${profileKey}|${sourceGeneration(baseCanvas)}`;
    if (PROCESSED_SPRITE_CACHE.has(cacheKey)) {
        const cached = PROCESSED_SPRITE_CACHE.get(cacheKey);
        PROCESSED_SPRITE_CACHE.delete(cacheKey);
        PROCESSED_SPRITE_CACHE.set(cacheKey, cached);
        return cached;
    }

    const canvas = document.createElement('canvas');
    canvas.width = baseCanvas.width;
    canvas.height = baseCanvas.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(baseCanvas, 0, 0);
    clearSidearm(ctx, canvas.width, canvas.height, identity.modelClass);
    // Plan 2.4 — the rim follows the scrub so it traces only what remains.
    bakeSpriteOutline(ctx, canvas.width, canvas.height, Math.round(canvas.width / DIRECTIONS.length) || DEFAULT_CELL);
    PROCESSED_SPRITE_CACHE.set(cacheKey, canvas);
    canvas.__cvProfileKey = profileKey;
    // The scrub derives from the composed sheet, so it inherits its
    // source generation: its pixels moved when the composed sheet's did.
    canvas.__cvSourceGeneration = baseCanvas.__cvSourceGeneration;
    processedSpriteCachePixels += canvas.width * canvas.height;
    while (
        PROCESSED_SPRITE_CACHE.size > processedSpriteEntryLimit()
        || processedSpriteCachePixels > PROCESSED_SPRITE_CACHE_PIXEL_LIMIT
    ) {
        const oldestKey = oldestUnpinnedCacheKey(PROCESSED_SPRITE_CACHE);
        // The new generation is pinned only after preparation succeeds.
        if (oldestKey == null || oldestKey === cacheKey) break;
        const oldest = PROCESSED_SPRITE_CACHE.get(oldestKey);
        PROCESSED_SPRITE_CACHE.delete(oldestKey);
        processedSpriteCachePixels -= (oldest?.width || 0) * (oldest?.height || 0);
        releaseSharedEntry(oldest);
    }
    processedSpriteCachePixels = Math.max(0, processedSpriteCachePixels);
    return canvas;
}

export function syncProfileOwnership(sprite, profileKey, assetIds) {
    if (sprite._ownedProfileKey && sprite._ownedProfileKey !== profileKey) {
        releaseProfileOwnership(sprite);
    }
    let refs = ACTIVE_PROFILE_REFS.get(profileKey);
    if (!refs) {
        refs = {
            owners: new Map(),
            selectedOwners: new Set(),
            primaryOwners: new Set(),
            assetIds: new Set(),
            assets: sprite.assets,
            baseCanvas: null,
        };
        ACTIVE_PROFILE_REFS.set(profileKey, refs);
    }
    const primary = sprite.selected
        || sprite.agent?.status === AgentStatus.ERRORED
        || sprite.agent?.status === AgentStatus.WAITING_ON_USER;
    // A steady frame has no new pins. Suspension clears the manager's
    // pins and advances its load generation, so a resumed World re-pins.
    const owner = refs.owners.get(sprite._resourceOwnerKey);
    const generation = refs.assets?._loadGeneration;
    if (!assetIds.length && owner && owner.selected === sprite.selected
        && owner.primary === primary && owner.generation === generation) return;
    refs.owners.set(sprite._resourceOwnerKey, { selected: sprite.selected, primary, generation });
    if (sprite.selected) refs.selectedOwners.add(sprite._resourceOwnerKey);
    else refs.selectedOwners.delete(sprite._resourceOwnerKey);
    if (primary) refs.primaryOwners.add(sprite._resourceOwnerKey);
    else refs.primaryOwners.delete(sprite._resourceOwnerKey);
    for (const id of assetIds) {
        if (id) refs.assetIds.add(id);
    }
    if ((sprite.selected && !owner?.selected) || (primary && !owner?.primary)) {
        for (const id of refs.assetIds) clearActionStripRefusal(refs.assets, id);
    }
    refs.assets?.retainProfileAssets?.(profileKey, [...refs.assetIds], {
        selected: refs.selectedOwners.size > 0,
        primary: refs.primaryOwners.size > 0,
    });
    sprite._ownedProfileKey = profileKey;
}

export function releaseProfileOwnership(sprite) {
    const profileKey = sprite._ownedProfileKey;
    if (!profileKey) return;
    const refs = ACTIVE_PROFILE_REFS.get(profileKey);
    if (refs) {
        refs.owners.delete(sprite._resourceOwnerKey);
        refs.selectedOwners.delete(sprite._resourceOwnerKey);
        refs.primaryOwners.delete(sprite._resourceOwnerKey);
        if (refs.owners.size === 0) {
            refs.assets?.releaseProfileAssets?.(profileKey);
            ACTIVE_PROFILE_REFS.delete(profileKey);
        } else {
            refs.assets?.retainProfileAssets?.(profileKey, [...refs.assetIds], {
                selected: refs.selectedOwners.size > 0,
                primary: refs.primaryOwners.size > 0,
            });
        }
    }
    sprite._ownedProfileKey = '';
}

function toolInputCacheKey(input) {
    if (input == null) return '';
    if (typeof input === 'string') return input;
    if (typeof input === 'number' || typeof input === 'boolean') return String(input);
    try {
        return JSON.stringify(input);
    } catch {
        return String(input);
    }
}

export function memoizedToolClassification(tool, input) {
    const key = `${String(tool || '')}\u0000${toolInputCacheKey(input)}`;
    if (TOOL_CLASSIFICATION_CACHE.has(key)) return TOOL_CLASSIFICATION_CACHE.get(key);
    let classified = null;
    try {
        classified = classifyTool(tool, input) || null;
    } catch {
        classified = null;
    }
    TOOL_CLASSIFICATION_CACHE.set(key, classified);
    if (TOOL_CLASSIFICATION_CACHE.size > TOOL_CLASSIFICATION_CACHE_LIMIT) {
        TOOL_CLASSIFICATION_CACHE.delete(TOOL_CLASSIFICATION_CACHE.keys().next().value);
    }
    return classified;
}

const overlayStampCache = new Map();
let overlayStampPixels = 0;
let overlayStampFontsReady = false;

export function clearOverlayStampCache() {
    for (const stamp of overlayStampCache.values()) {
        stamp.canvas.width = 0;
        stamp.canvas.height = 0;
    }
    overlayStampCache.clear();
    overlayStampPixels = 0;
}

export function drawOverlayStamp(ctx, identity, left, top, width, height, paint) {
    // A flattened stamp composites translucent overlaps differently from
    // the original source-over sequence; fading plaques keep vector paint.
    if (ctx.globalAlpha !== 1) {
        paint(ctx);
        return;
    }
    if (!overlayStampFontsReady && document.fonts) {
        overlayStampFontsReady = true;
        document.fonts.ready.then(() => clearOverlayStampCache());
    }
    const transform = ctx.getTransform();
    // Plaques cancel camera zoom before this call: retain the resulting
    // device scale, not a coarse zoom bucket that would blur their text.
    const scaleX = Math.round(transform.a * 1e6) / 1e6;
    const scaleY = Math.round(transform.d * 1e6) / 1e6;
    const pixelLeft = Math.floor(left * scaleX);
    const pixelTop = Math.floor(top * scaleY);
    const pixelWidth = Math.ceil((left + width) * scaleX) - pixelLeft;
    const pixelHeight = Math.ceil((top + height) * scaleY) - pixelTop;
    const key = `${identity}|${scaleX}|${scaleY}|${ctx.font}`;
    let stamp = overlayStampCache.get(key);
    if (stamp) {
        overlayStampCache.delete(key);
        overlayStampCache.set(key, stamp);
    } else {
        const canvas = document.createElement('canvas');
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
        const stampCtx = canvas.getContext('2d');
        stampCtx.setTransform(scaleX, 0, 0, scaleY, -pixelLeft, -pixelTop);
        stampCtx.globalAlpha = 1;
        stampCtx.font = ctx.font;
        stampCtx.direction = ctx.direction;
        stampCtx.shadowColor = ctx.shadowColor;
        stampCtx.shadowBlur = ctx.shadowBlur;
        stampCtx.shadowOffsetX = ctx.shadowOffsetX;
        stampCtx.shadowOffsetY = ctx.shadowOffsetY;
        paint(stampCtx);
        stamp = { canvas, pixels: pixelWidth * pixelHeight };
        if (stamp.pixels <= 4 * 1024 * 1024) {
            while (overlayStampCache.size && (overlayStampCache.size >= 240 ||
                overlayStampPixels + stamp.pixels > 4 * 1024 * 1024)) {
                const oldestKey = overlayStampCache.keys().next().value;
                const oldest = overlayStampCache.get(oldestKey);
                overlayStampPixels -= oldest.pixels;
                oldest.canvas.width = 0;
                oldest.canvas.height = 0;
                overlayStampCache.delete(oldestKey);
            }
            overlayStampCache.set(key, stamp);
            overlayStampPixels += stamp.pixels;
        }
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    ctx.drawImage(stamp.canvas, Math.round(transform.e) + pixelLeft, Math.round(transform.f) + pixelTop);
    ctx.restore();
    if (stamp.pixels > 4 * 1024 * 1024) {
        stamp.canvas.width = 0;
        stamp.canvas.height = 0;
    }
}

export function sharedAgentCacheStats(codexEquipmentCache) {
    // Canvas implementations do not expose allocation sizes. All byte
    // values below estimate RGBA backing from dimensions; cache entries
    // are counted once here regardless of how many sprites reference them.
    const privateDerivedEstimateBytes = weatherCellBytes;
    const activeSpriteCount = [...ACTIVE_PROFILE_REFS.values()]
        .reduce((sum, refs) => sum + refs.owners.size, 0);
    let gpuAgentChannelCellSize = 1;
    let hasGpuAgentMaterialAtlas = false;
    let hasGpuAgentEmissiveAtlas = false;
    for (const record of GPU_AGENT_CHANNEL_ATLAS_RECORDS.values()) {
        const cell = Math.max(1, Math.ceil(Math.max(record.sw || 1, record.sh || 1)));
        gpuAgentChannelCellSize = Math.max(gpuAgentChannelCellSize, cell);
        hasGpuAgentMaterialAtlas ||= record.material;
        hasGpuAgentEmissiveAtlas ||= record.emissive;
    }
    const gpuAgentAtlasCapacity = Math.max(activeSpriteCount, GPU_AGENT_CHANNEL_ATLAS_RECORDS.size, 1);
    const gpuAgentAtlasColumns = Math.max(1, Math.ceil(Math.sqrt(gpuAgentAtlasCapacity)));
    const gpuAgentAtlasRows = Math.max(1, Math.ceil(gpuAgentAtlasCapacity / gpuAgentAtlasColumns));
    const gpuAgentChannelAtlasEstimateBytes = gpuAgentAtlasColumns
        * gpuAgentChannelCellSize
        * gpuAgentAtlasRows
        * gpuAgentChannelCellSize
        * 4;
    // The material atlas is the packed geometry atlas (material + occluder).
    const gpuAgentMaterialAtlasEstimateBytes = hasGpuAgentMaterialAtlas
        ? gpuAgentChannelAtlasEstimateBytes
        : 0;
    const gpuAgentEmissiveAtlasEstimateBytes = hasGpuAgentEmissiveAtlas
        ? gpuAgentChannelAtlasEstimateBytes
        : 0;
    const packedGeometryEstimateBytes = packedGeometryCachePixels * 4;
    const compositorCanvases = new Set(Compositor.shared()?.cache?.values?.() || []);
    for (const refs of ACTIVE_PROFILE_REFS.values()) {
        if (refs.baseCanvas) compositorCanvases.add(refs.baseCanvas);
    }
    const processedSpriteEstimateBytes = processedSpriteCachePixels * 4;
    const compositorEstimateBytes = [...compositorCanvases]
        .reduce((sum, canvas) => sum + canvasEstimateBytes(canvas), 0);
    const codexEquipmentEstimateBytes = codexEquipmentCache.pixels * 4;
    // Despite the cache name, these are Canvas source backings. Their GL
    // uploads remain separate GPU-owned leaves in the renderer ledger.
    const layerStats = layerCacheStats();
    const xrayEstimateBytes = xrayCacheBytes + canvasEstimateBytes(budgetImpostorMaskCanvas)
        + canvasEstimateBytes(xrayMaskScratch);
    const cpuDerivedEstimateBytes = compositorEstimateBytes
        + xrayEstimateBytes
        + processedSpriteEstimateBytes
        + codexEquipmentEstimateBytes
        + layerStats.layerCacheBytes
        + packedGeometryEstimateBytes
        + privateDerivedEstimateBytes
        + gpuAgentMaterialAtlasEstimateBytes
        + gpuAgentEmissiveAtlasEstimateBytes;
    return {
        processedSpriteSheets: PROCESSED_SPRITE_CACHE.size,
        processedSpritePixels: processedSpriteCachePixels,
        processedSpriteEntryLimit: processedSpriteEntryLimit(),
        processedSpritePixelLimit: PROCESSED_SPRITE_CACHE_PIXEL_LIMIT,
        codexEquipmentAssets: codexEquipmentCache.frames.size,
        codexEquipmentPixels: codexEquipmentCache.pixels,
        codexEquipmentEstimateBytes,
        ...layerStats,
        gpuEquippedSheetPixelLimit: 0,
        gpuEquippedSheets: 0,
        gpuEquippedSheetEstimateBytes: 0,
        gpuEquippedMaxComposeMs: 0,
        packedGeometrySheets: PACKED_GEOMETRY_CACHE.size,
        packedGeometryEstimateBytes,
        processedSpriteEstimateBytes,
        compositorEstimateBytes,
        privateDerivedEstimateBytes,
        weatherCells: WEATHER_CELLS.size,
        weatherCellByteLimit: WEATHER_CELL_CACHE_BYTES,
        xraySilhouettes: XRAY_SILHOUETTES.size,
        xrayMasked: XRAY_MASKED.size,
        xrayEstimateBytes,
        gpuAgentMaterialAtlasEstimateBytes,
        gpuAgentEmissiveAtlasEstimateBytes,
        cpuDerivedEstimateBytes,
        ownership: {
            compositorSpriteSheets: {
                ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                estimateBytes: compositorEstimateBytes,
            },
            processedSpriteSheets: {
                ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                estimateBytes: processedSpriteEstimateBytes,
            },
            codexEquipmentCanvases: {
                ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                estimateBytes: codexEquipmentEstimateBytes,
            },
            agentLayerSheets: {
                ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                estimateBytes: layerStats.layerCacheBytes,
            },
            packedGeometrySheets: {
                ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                estimateBytes: packedGeometryEstimateBytes,
            },
            xrayCanvases: {
                ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                estimateBytes: xrayEstimateBytes,
            },
            perSpriteEffectCells: {
                ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                estimateBytes: privateDerivedEstimateBytes,
            },
            gpuAgentMaterialAtlas: {
                ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                estimateBytes: gpuAgentMaterialAtlasEstimateBytes,
            },
            gpuAgentEmissiveAtlas: {
                ownershipClass: RESOURCE_OWNERSHIP.CPU_DERIVED,
                estimateBytes: gpuAgentEmissiveAtlasEstimateBytes,
            },
        },
        activeProfileKeys: [...ACTIVE_PROFILE_REFS.keys()].sort(),
        selectedProfilePins: [...ACTIVE_PROFILE_REFS]
            .filter(([, refs]) => refs.selectedOwners.size > 0)
            .map(([key]) => key)
            .sort(),
        primaryProfilePins: [...ACTIVE_PROFILE_REFS]
            .filter(([, refs]) => refs.primaryOwners.size > 0)
            .map(([key]) => key)
            .sort(),
        sharedDerivedHighWaterEstimateBytes: SHARED_DERIVED_HIGH_WATER_ESTIMATE_BYTES,
        toolClassifications: TOOL_CLASSIFICATION_CACHE.size,
    };
}

export function recountSharedAgentCachePixels(codexEquipmentCache) {
    processedSpriteCachePixels = [...PROCESSED_SPRITE_CACHE.values()]
        .reduce((sum, canvas) => sum + canvasEstimateBytes(canvas) / 4, 0);
    codexEquipmentCache.pixels = [...codexEquipmentCache.frames.values()]
        .reduce((sum, entry) => sum + canvasEstimateBytes(entry.canvas) / 4, 0);
}

export function evictUnpinnedAgentCaches(codexEquipmentCache, {
    highWaterEstimateBytes = SHARED_DERIVED_HIGH_WATER_ESTIMATE_BYTES,
} = {}) {
    const candidates = [];
    const compositor = Compositor.shared();
    for (const [key, canvas] of compositor?.cache || []) {
        candidates.push({ key: `compositor:${key}`, cacheKey: key, cache: compositor.cache, entry: canvas, estimateBytes: canvasEstimateBytes(canvas) });
    }
    for (const [key, canvas] of PROCESSED_SPRITE_CACHE) {
        candidates.push({ key: `processed:${key}`, cacheKey: key, cache: PROCESSED_SPRITE_CACHE, entry: canvas, estimateBytes: canvasEstimateBytes(canvas) });
    }
    for (const [key, entry] of codexEquipmentCache.frames) {
        candidates.push({ key: `equipment:${key}`, cacheKey: key, cache: codexEquipmentCache.frames, entry, estimateBytes: canvasEstimateBytes(entry.canvas) });
    }
    let residentEstimateBytes = candidates.reduce((sum, entry) => sum + entry.estimateBytes, 0);
    if (!shouldEvictAtHighWater(residentEstimateBytes, highWaterEstimateBytes)) {
        return { evicted: [], residentEstimateBytes };
    }
    const profiles = activeProfilePins();
    const pinnedKeys = new Set(candidates
        .filter((candidate) => entryIsPinned(candidate.entry, profiles))
        .map((candidate) => candidate.key));
    const evictable = new Set(unpinnedCacheKeys(candidates, pinnedKeys));
    const evicted = [];
    for (const candidate of candidates) {
        if (!evictable.has(candidate.key)) continue;
        candidate.cache.delete(candidate.cacheKey);
        releaseSharedEntry(candidate.entry);
        evicted.push(candidate.key);
        residentEstimateBytes -= candidate.estimateBytes;
        if (!shouldEvictAtHighWater(residentEstimateBytes, highWaterEstimateBytes)) break;
    }
    recountSharedAgentCachePixels(codexEquipmentCache);
    if (compositor) {
        compositor.cachePixels = [...compositor.cache.values()]
            .reduce((sum, canvas) => sum + canvasEstimateBytes(canvas) / 4, 0);
    }
    return { evicted, residentEstimateBytes: Math.max(0, residentEstimateBytes) };
}

export function releaseSharedAgentCaches(codexEquipmentCache) {
    // X-ray bitmaps are only borrowed synchronously during a draw.
    for (const key of XRAY_SILHOUETTES.keys()) evictXray(XRAY_SILHOUETTES, key);
    // Every body asks for its weather cell again on each draw.
    for (const key of WEATHER_CELLS.keys()) evictWeatherCell(key);
    releaseCanvasBackingStore(xrayMaskScratch);
    xrayMaskScratch = xrayMaskContext = null;
    releaseCanvasBackingStore(budgetImpostorMaskCanvas);
    budgetImpostorMaskCanvas = null;
    // Drop cache ownership without mutating backing stores. A renderer
    // replacement can overlap briefly with the previous renderer, and the
    // incoming sprites may already reference one of these shared canvases.
    PROCESSED_SPRITE_CACHE.clear();
    codexEquipmentCache.frames.clear();
    clearLayerCaches();
    PACKED_GEOMETRY_CACHE.clear();
    TOOL_CLASSIFICATION_CACHE.clear();
    SHEET_CONTENT_METADATA.clear();
    FOOT_ANCHORS.clear();
    clearOverlayStampCache();
    releaseGroundMarkCaches();
    clearAgentSignatureCache();
    clearClaudeHaloStampCache();
    clearNeonPrismStampCache();
    releasePennantCaches();
    clearProviderEffortRegaliaCache();
    clearEventShapeCache();
    processedSpriteCachePixels = 0;
    codexEquipmentCache.pixels = 0;
    packedGeometryCachePixels = 0;
}
