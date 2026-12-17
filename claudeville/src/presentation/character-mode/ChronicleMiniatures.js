import { chronicleDateKey } from '../../application/ChronicleLog.js';
import { agentPaletteVariant, applyPaletteSwap, paletteSwapColors, parseTrimColor } from '../../domain/utils/PaletteSwap.js';
import { defaultSpriteIdForProvider, getModelVisualIdentity, providerPaletteKey } from '../shared/ModelVisualIdentity.js';
import { Compositor, resolveHeadAccessory, sourceGeneration } from './Compositor.js';
import { avatarIdleCell } from './AgentLayerRecords.js';
import { DIRECTIONS, WALK_FRAMES } from './SpriteSheet.js';
import { withPostcardFrame } from './Postcard.js';
import {
    LOOM_GRID,
    LOOM_PANEL_HEIGHT,
    LOOM_PANEL_WIDTH,
    drawLoomToCanvas,
    renderLoomPanel,
    selectArchiveLoomPanel,
    weaveDay,
} from '../shared/ChronicleLoom.js';

const LOOM_MINIATURE_CACHE_LIMIT = 256;

function readIdleSouthCellRgba(source, { alreadyComposited = false, documentRef = globalThis.document } = {}) {
    const srcW = Math.floor(Number(source?.naturalWidth || source?.width) || 0);
    const srcH = Math.floor(Number(source?.naturalHeight || source?.height) || 0);
    if (!(srcW > 0 && srcH > 0)) return null;

    let cellX = 0;
    let cellY = 0;
    let cellW = srcW;
    let cellH = srcH;
    if (!alreadyComposited && srcW !== srcH) {
        const cellSize = Math.floor(srcW / DIRECTIONS.length);
        if (!(cellSize > 0)) return null;
        cellX = 0;
        cellY = srcH >= (WALK_FRAMES + 1) * cellSize ? WALK_FRAMES * cellSize : 0;
        cellW = cellSize;
        cellH = Math.min(cellSize, srcH - cellY);
    }

    if (source?.data && source.data.length >= srcW * srcH * 4) {
        const out = new Uint8ClampedArray(cellW * cellH * 4);
        for (let y = 0; y < cellH; y++) {
            const srcRow = ((cellY + y) * srcW + cellX) * 4;
            out.set(source.data.subarray(srcRow, srcRow + cellW * 4), y * cellW * 4);
        }
        return { width: cellW, height: cellH, data: out };
    }

    if (typeof source?.getContext === 'function') {
        try {
            const ctx = source.getContext('2d', { willReadFrequently: true }) || source.getContext('2d');
            if (typeof ctx?.getImageData === 'function') {
                const img = ctx.getImageData(cellX, cellY, cellW, cellH);
                if (img?.data?.length >= cellW * cellH * 4) {
                    return { width: cellW, height: cellH, data: new Uint8ClampedArray(img.data) };
                }
            }
        } catch { /* fall through to scratch canvas */ }
    }

    let scratch = null;
    if (documentRef && typeof documentRef.createElement === 'function') {
        scratch = documentRef.createElement('canvas');
        scratch.width = cellW;
        scratch.height = cellH;
    } else if (typeof globalThis.OffscreenCanvas === 'function') {
        scratch = new globalThis.OffscreenCanvas(cellW, cellH);
    }
    const sctx = scratch?.getContext?.('2d', { willReadFrequently: true }) || scratch?.getContext?.('2d');
    if (!sctx || typeof sctx.drawImage !== 'function' || typeof sctx.getImageData !== 'function') return null;
    try {
        sctx.imageSmoothingEnabled = false;
        sctx.drawImage(source, cellX, cellY, cellW, cellH, 0, 0, cellW, cellH);
        const img = sctx.getImageData(0, 0, cellW, cellH);
        if (!img?.data || img.data.length < cellW * cellH * 4) return null;
        return { width: cellW, height: cellH, data: new Uint8ClampedArray(img.data) };
    } catch {
        return null;
    }
}

/**
 * Extract a crisp `14x16` RGBA Loom miniature from an idle south-facing model
 * sheet or composited cell (zero smoothing, tight opaque crop, bottom-aligned
 * majority-mode pixel sampling that preserves exact palette colors).
 */
function extractLoomMiniatureRgba(source, {
    width = LOOM_GRID.actorWidth,
    height = LOOM_GRID.actorHeight,
    paletteSource = null,
    trimRamp = null,
    paletteVariant = 0,
    teamTrim = null,
    alreadyComposited = false,
    documentRef = globalThis.document,
} = {}) {
    const cell = readIdleSouthCellRgba(source, { alreadyComposited, documentRef });
    if (!cell) return null;

    if (!alreadyComposited) {
        applyPaletteSwap(cell.data, paletteVariant, paletteSwapColors(paletteSource, trimRamp, paletteVariant, teamTrim));
    }

    const { width: cw, height: ch, data } = cell;
    let minX = cw;
    let minY = ch;
    let maxX = -1;
    let maxY = -1;
    for (let threshold of [128, 16]) {
        for (let y = 0; y < ch; y++) {
            const rowBase = y * cw * 4;
            for (let x = 0; x < cw; x++) {
                if (data[rowBase + x * 4 + 3] < threshold) continue;
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
        }
        if (maxX >= minX) break;
    }
    if (maxX < minX || maxY < minY) return null;

    const dstW = Math.max(1, Math.trunc(Number(width) || LOOM_GRID.actorWidth));
    const dstH = Math.max(1, Math.trunc(Number(height) || LOOM_GRID.actorHeight));
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    const scale = Math.min(dstW / bw, dstH / bh);
    const drawW = Math.max(1, Math.min(dstW, Math.round(bw * scale)));
    const drawH = Math.max(1, Math.min(dstH, Math.round(bh * scale)));
    const padX = Math.floor((dstW - drawW) / 2);
    const padY = dstH - drawH;
    const out = new Uint8ClampedArray(dstW * dstH * 4);
    const votes = new Map();

    for (let dy = 0; dy < drawH; dy++) {
        const sy0 = minY + Math.floor((dy * bh) / drawH);
        const sy1 = Math.max(sy0 + 1, Math.min(maxY + 1, minY + Math.floor(((dy + 1) * bh) / drawH)));
        for (let dx = 0; dx < drawW; dx++) {
            const sx0 = minX + Math.floor((dx * bw) / drawW);
            const sx1 = Math.max(sx0 + 1, Math.min(maxX + 1, minX + Math.floor(((dx + 1) * bw) / drawW)));
            votes.clear();
            let opaque = 0;
            let bestNonInkKey = -1;
            let bestNonInkCount = 0;
            let bestAnyKey = -1;
            let bestAnyCount = 0;
            const area = (sx1 - sx0) * (sy1 - sy0);

            for (let sy = sy0; sy < sy1; sy++) {
                const rowBase = sy * cw * 4;
                for (let sx = sx0; sx < sx1; sx++) {
                    const o = rowBase + sx * 4;
                    if (data[o + 3] < 128) continue;
                    opaque += 1;
                    const r = data[o];
                    const g = data[o + 1];
                    const b = data[o + 2];
                    const key = (r << 16) | (g << 8) | b;
                    const count = (votes.get(key) || 0) + 1;
                    votes.set(key, count);
                    if (count > bestAnyCount) {
                        bestAnyCount = count;
                        bestAnyKey = key;
                    }
                    const luma = r * 299 + g * 587 + b * 114;
                    if (luma >= 32000 && count > bestNonInkCount) {
                        bestNonInkCount = count;
                        bestNonInkKey = key;
                    }
                }
            }
            if (opaque === 0 || (area >= 4 && opaque * 4 < area)) continue;
            const chosen = bestNonInkKey >= 0 ? bestNonInkKey : bestAnyKey;
            const doff = ((padY + dy) * dstW + (padX + dx)) * 4;
            out[doff] = (chosen >> 16) & 255;
            out[doff + 1] = (chosen >> 8) & 255;
            out[doff + 2] = chosen & 255;
            out[doff + 3] = 255;
        }
    }

    return Object.freeze({ width: dstW, height: dstH, data: out });
}

/**
 * Create ONE cached `14x16` RGBA model miniature resolver backed by
 * `AssetManager` model sheets and `Compositor` identity palette swaps.
 * Returns `null` ONLY when no model sheet is resident/loadable so
 * `ChronicleLoom` falls back to the plain slate pawn per Spec §5.4.
 */
export function createLoomMiniatureResolver({
    getAssets = () => null,
    getCompositor = () => Compositor.shared(),
    getWorld = () => null,
    onAssetLoaded = null,
    documentRef = globalThis.document,
    maxEntries = LOOM_MINIATURE_CACHE_LIMIT,
} = {}) {
    const cache = new Map();
    const pendingLoads = new Set();

    function resolve(actor, dims = {}) {
        const assets = getAssets?.();
        if (!assets) return null;

        const worldAgent = actor?.agentId ? getWorld?.()?.agents?.get?.(actor.agentId) : null;
        const provider = actor?.provider || worldAgent?.provider || '';
        const model = actor?.model || worldAgent?.model || null;
        const effort = actor?.effort || worldAgent?.effort || null;
        const agentId = actor?.agentId || worldAgent?.id || null;

        const identity = getModelVisualIdentity(model, effort, provider, agentId);
        const providerKey = providerPaletteKey({ provider, model });
        const paletteKey = actor?.paletteKey
            || identity?.paletteKey
            || (providerKey !== 'default' ? providerKey : 'claude');
        const primarySpriteId = actor?.spriteId || identity?.spriteId || null;
        const fallbackBaseId = providerKey && providerKey !== 'default'
            ? defaultSpriteIdForProvider(providerKey)
            : null;

        const readSheet = (id) => {
            if (!id || typeof assets.get !== 'function') return null;
            if (assets.missing?.has?.(id)) return null;
            return assets.get(id, { request: false }) || null;
        };

        let spriteId = primarySpriteId;
        let sheet = readSheet(spriteId);
        if (!sheet && primarySpriteId?.startsWith('agent.') && typeof assets.requestCharacterAssets === 'function') {
            if (!pendingLoads.has(primarySpriteId)) {
                pendingLoads.add(primarySpriteId);
                Promise.resolve(assets.requestCharacterAssets(primarySpriteId))
                    .then((loaded) => {
                        pendingLoads.delete(primarySpriteId);
                        if (loaded) onAssetLoaded?.(primarySpriteId);
                    })
                    .catch(() => {
                        pendingLoads.delete(primarySpriteId);
                    });
            }
        }
        if (!sheet && fallbackBaseId && fallbackBaseId !== primarySpriteId) {
            sheet = readSheet(fallbackBaseId);
            if (sheet) spriteId = fallbackBaseId;
        }
        if (!sheet) return null;

        const variant = agentPaletteVariant(agentId || actor?.identityKey || '', model || '', paletteKey);
        const teamTrim = parseTrimColor(actor?.trim) ? String(actor.trim).toLowerCase() : null;
        const entry = assets.getEntry?.(spriteId) || null;
        const accessory = resolveHeadAccessory({
            effortAccessory: identity?.effortAccessory || null,
            allowEffort: identity?.allowRuntimeEffortAccessory !== false,
            agentId,
            headCovered: entry?.headCovered === true,
            headBare: entry?.headBare === true,
        });

        const width = Math.max(1, Math.trunc(Number(dims?.width) || LOOM_GRID.actorWidth));
        const height = Math.max(1, Math.trunc(Number(dims?.height) || LOOM_GRID.actorHeight));
        const compositor = getCompositor?.() || null;
        const useCompositor = Boolean(
            compositor
            && typeof compositor.assets?.get === 'function'
            && !sheet.data
            && (documentRef?.createElement || typeof globalThis.OffscreenCanvas === 'function'),
        );
        const cacheKey = [
            spriteId,
            sourceGeneration(sheet),
            paletteKey,
            variant,
            teamTrim || '_',
            accessory || '_',
            useCompositor ? 'c' : 'r',
            `${width}x${height}`,
        ].join('|');

        if (cache.has(cacheKey)) {
            const hit = cache.get(cacheKey);
            cache.delete(cacheKey);
            cache.set(cacheKey, hit);
            return hit;
        }

        let miniature = null;
        if (useCompositor) {
            try {
                const idleCell = avatarIdleCell(compositor, spriteId, paletteKey, variant, accessory, teamTrim);
                if (idleCell) {
                    miniature = extractLoomMiniatureRgba(idleCell, {
                        width,
                        height,
                        alreadyComposited: true,
                        documentRef,
                    });
                }
            } catch {
                miniature = null;
            }
        }
        if (!miniature) {
            miniature = extractLoomMiniatureRgba(sheet, {
                width,
                height,
                paletteSource: entry?.paletteSource || null,
                trimRamp: assets.palettes?.[paletteKey]?.trim || null,
                paletteVariant: variant,
                teamTrim,
                alreadyComposited: false,
                documentRef,
            });
        }
        if (!miniature) return null;

        while (cache.size >= maxEntries) {
            cache.delete(cache.keys().next().value);
        }
        cache.set(cacheKey, miniature);
        return miniature;
    }

    resolve.clearCache = () => {
        cache.clear();
        pendingLoads.clear();
    };
    resolve.cacheSize = () => cache.size;
    return resolve;
}

/**
 * Weave and rasterize today's latest active (or covered) 96x72 Loom of Days
 * panel for the Archive cutaway's rear-wall frame (§5.2 / §5.4). Returns
 * `canvas: null` when the day has neither observed coverage nor recorded events
 * so the rear wall stays bare instead of drawing a placeholder.
 */
export function buildArchiveLoomPanelCanvas({
    events = [],
    coverage = null,
    sky = null,
    dateKey = chronicleDateKey(),
    hour = null,
    closed = false,
    endTs = null,
    resolveMiniature = null,
    documentRef = globalThis.document,
} = {}) {
    const dayModel = weaveDay(Array.isArray(events) ? events : [], coverage ?? null, sky ?? null, {
        dateKey,
        ...(endTs != null ? { endTs } : {}),
    });
    const panel = selectArchiveLoomPanel(dayModel, { hour });
    if (!panel) {
        return {
            canvas: null,
            panel: null,
            dayModel,
            rgba: null,
            hour: null,
            dateKey,
            closed: Boolean(closed),
            textCalls: 0,
        };
    }

    const { result, textCalls } = withPostcardFrame(() => {
        const rgba = renderLoomPanel(panel, {
            closed: Boolean(closed),
            ...(typeof resolveMiniature === 'function' ? { resolveMiniature } : {}),
        });
        let canvas = null;
        if (documentRef && typeof documentRef.createElement === 'function') {
            canvas = documentRef.createElement('canvas');
            canvas.width = LOOM_PANEL_WIDTH;
            canvas.height = LOOM_PANEL_HEIGHT;
        } else if (typeof globalThis.OffscreenCanvas === 'function') {
            canvas = new globalThis.OffscreenCanvas(LOOM_PANEL_WIDTH, LOOM_PANEL_HEIGHT);
        }
        const ctx = typeof canvas?.getContext === 'function' ? canvas.getContext('2d') : null;
        if (ctx && typeof ctx.fillRect === 'function') {
            drawLoomToCanvas(ctx, rgba, { layout: 'single-panel' });
            canvas._loomRgba = rgba;
        } else {
            canvas = null;
        }
        return { rgba, canvas };
    }, { trace: true });

    if (textCalls !== 0) {
        throw new Error(`Archive Loom panel violated zero-text guard (${textCalls} text call(s))`);
    }

    return {
        canvas: result.canvas,
        panel,
        dayModel,
        rgba: result.rgba,
        hour: panel.hour,
        dateKey,
        closed: Boolean(closed),
        textCalls,
    };
}
