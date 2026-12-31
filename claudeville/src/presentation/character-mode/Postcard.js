import { releaseCanvasBackingStore } from './CanvasBudget.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { WORLD_BODY_FONT } from '../../config/theme.js';
import { UI_FRAME_PATHS, getCachedUiImage, loadUiImage } from '../shared/UiAssets.js';

// XP-5 — Postcards. `P` strikes one frame of the World as a PNG: the
// village with its weather, light and marks, and no chrome, speech, villager
// names, repo or project labels, or model words. Safe to share by
// construction, on two locks:
//   1. the postcard frame flag (`postcardFrame()`): WorldFrameRenderer drops
//      every label tier and each text-drawing site in the World stands down
//      (the per-site table and its static check: scripts/tests/postcard.test.mjs);
//   2. the text guard: while the frame draws, every 2D `fillText` /
//      `strokeText` is counted and dropped, so a text site the flag missed
//      paints nothing. The count is the test's evidence (it must stay 0).
// The frame is drawn and composited in one task (WebGL2 and WebGPU read back
// only inside the frame that drew them), then the live frame is drawn again
// in the same task, so the screen never shows the bare frame: no flash.

let active = false;
let livingPostcardHoldDepth = 0;

/** Hide live world labels for still captures and throughout a living postcard. */
export function postcardFrame() {
    return active || livingPostcardHoldDepth > 0;
}

const TEXT_METHODS = ['fillText', 'strokeText'];

function textPrototypes() {
    return [globalThis.CanvasRenderingContext2D, globalThis.OffscreenCanvasRenderingContext2D]
        .map(type => type?.prototype)
        .filter(Boolean);
}

/**
 * Run `draw` as a postcard frame: the flag is up and every 2D text call is
 * dropped and counted. `trace` (tests) also keeps each dropped call's
 * caller frame. Returns `{ result, textCalls, textSites }`.
 */
export function withPostcardFrame(draw, { trace = false } = {}) {
    const restore = [];
    const guard = { textCalls: 0, textSites: trace ? [] : null };
    for (const proto of textPrototypes()) {
        for (const method of TEXT_METHODS) {
            const original = proto[method];
            restore.push(() => { proto[method] = original; });
            proto[method] = function postcardTextGuard() {
                guard.textCalls += 1;
                if (guard.textSites) guard.textSites.push(String(new Error().stack).split('\n')[2]?.trim() || '?');
            };
        }
    }
    const previous = active;
    active = true;
    try {
        const result = draw();
        return { result, textCalls: guard.textCalls, textSites: guard.textSites };
    } finally {
        active = previous;
        for (const undo of restore) undo();
    }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = n => String(n).padStart(2, '0');

/** `ClaudeVille · 19 Nov · 15:25 dusk · 10 villagers` (local time). */
export function postcardCaption({ date, phase = null, villagers = 0 } = {}) {
    const parts = ['ClaudeVille'];
    if (date instanceof Date && !Number.isNaN(date.getTime())) {
        parts.push(`${date.getDate()} ${MONTHS[date.getMonth()]}`);
        parts.push(`${pad2(date.getHours())}:${pad2(date.getMinutes())}${phase ? ` ${phase}` : ''}`);
    }
    const count = Math.max(0, Math.floor(Number(villagers) || 0));
    parts.push(`${count} ${count === 1 ? 'villager' : 'villagers'}`);
    return parts.join(' · ');
}

/** `claudeville-2026-11-19-1525.png` (local time). */
export function postcardFileName(date = new Date()) {
    return `claudeville-${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}.png`;
}

export const POSTCARD_ASPECTS = Object.freeze(['full', '16:9', '4:3', '1:1']);
export const POSTCARD_BORDERS = Object.freeze(['clean', 'woodcut', 'parchment', 'brass']);
export const WOODCUT_MAT_PX = 8;
export const LIVING_POSTCARD_DURATION_MS = 6000;
export const LIVING_POSTCARD_FPS = 30;

const ASPECT_RATIO_PAIRS = Object.freeze({
    '16:9': Object.freeze([16, 9]),
    '4:3': Object.freeze([4, 3]),
    '1:1': Object.freeze([1, 1]),
});

const LIVING_MIME_CANDIDATES = Object.freeze([
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
    'video/mp4',
]);

/** `claudeville-2026-11-19-1525.webm` (local time). */
export function livingPostcardFileName(date = new Date(), mimeType = 'video/webm') {
    const ext = /mp4/i.test(String(mimeType || '')) ? 'mp4' : 'webm';
    return `claudeville-${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}.${ext}`;
}

/**
 * Centered integer pixel-snapped crop rect inside `width` x `height` for
 * `FULL` ('full'), '16:9', '4:3', or '1:1'.
 */
export function computePostcardCropRect(width, height, aspect = 'full') {
    const w = Math.max(0, Math.floor(Number(width) || 0));
    const h = Math.max(0, Math.floor(Number(height) || 0));
    const normalized = POSTCARD_ASPECTS.includes(aspect) ? aspect : 'full';
    if (!w || !h || normalized === 'full') {
        return { x: 0, y: 0, width: w, height: h, aspect: 'full' };
    }
    const [rw, rh] = ASPECT_RATIO_PAIRS[normalized];
    let cropW;
    let cropH;
    if (w * rh >= h * rw) {
        cropH = h;
        cropW = Math.min(w, Math.max(1, Math.round((h * rw) / rh)));
    } else {
        cropW = w;
        cropH = Math.min(h, Math.max(1, Math.round((w * rh) / rw)));
    }
    const x = Math.floor((w - cropW) / 2);
    const y = Math.floor((h - cropH) / 2);
    return { x, y, width: cropW, height: cropH, aspect: normalized };
}

// The caption band, in device pixels per whole `unit` (the backing scale,
// rounded): walnut under a 1 px brass rule, the caption in the World's body
// face. The band sits under the frame, so no world pixel is covered.
const BAND = Object.freeze({ height: 22, padX: 8, baseline: 15, font: 11 });
const BAND_INK = Object.freeze({ plate: '#1d1712', rule: '#b48a4a', text: '#eadfc8', mark: '#f6c85f' });
const MAT_THEMES = Object.freeze({
    woodcut: Object.freeze({
        seam: '#0b0908',
        lit: '#6e533a',
        rail: '#3a291c',
        groove: '#2c1f15',
        shade: '#241911',
        innerLip: '#5a4330',
        nailWell: '#15100d',
        nailBody: '#b8893f',
        nailGlint: '#f2c75c',
        cornerKey: 'woodcutCorner',
        plate: '#1d1712',
        rule: '#b48a4a',
        text: '#eadfc8',
        mark: '#f6c85f',
    }),
    parchment: Object.freeze({
        seam: '#241911',
        lit: '#dcc9a1',
        rail: '#c5b086',
        groove: '#987638',
        shade: '#8a6337',
        innerLip: '#a4463f',
        nailWell: '#732a31',
        nailBody: '#d4984e',
        nailGlint: '#fae174',
        cornerKey: 'parchmentCorner',
        plate: '#281f17',
        rule: '#c9a04a',
        text: '#eadfc8',
        mark: '#a4463f',
    }),
    brass: Object.freeze({
        seam: '#0b0908',
        lit: '#ebb754',
        rail: '#8a5a28',
        groove: '#45301f',
        shade: '#2a1c14',
        innerLip: '#d4984e',
        nailWell: '#15100d',
        nailBody: '#d4984e',
        nailGlint: '#fae174',
        cornerKey: 'brassCorner',
        plate: '#1a1510',
        rule: '#ebb754',
        text: '#eadfc8',
        mark: '#ebb754',
    }),
});

async function loadPostcardFrameAssets() {
    const [woodcutCorner, parchmentCorner, brassCorner, waxSeal] = await Promise.all([
        loadUiImage(UI_FRAME_PATHS.woodcutCorner),
        loadUiImage(UI_FRAME_PATHS.parchmentCorner),
        loadUiImage(UI_FRAME_PATHS.brassCorner),
        loadUiImage(UI_FRAME_PATHS.waxSeal),
    ]);
    return { woodcutCorner, parchmentCorner, brassCorner, waxSeal };
}

function resolvePostcardFrameAssets(frameAssets) {
    if (frameAssets) return frameAssets;
    return {
        woodcutCorner: getCachedUiImage(UI_FRAME_PATHS.woodcutCorner),
        parchmentCorner: getCachedUiImage(UI_FRAME_PATHS.parchmentCorner),
        brassCorner: getCachedUiImage(UI_FRAME_PATHS.brassCorner),
        waxSeal: getCachedUiImage(UI_FRAME_PATHS.waxSeal),
    };
}

function stampPostcardCorner(ctx, image, x, y, size, flipX, flipY) {
    if (!image || !image.width || !image.height || typeof ctx.translate !== 'function' || typeof ctx.scale !== 'function') {
        return false;
    }
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.translate(flipX ? x + size : x, flipY ? y + size : y);
    ctx.scale(flipX ? -1 : 1, flipY ? -1 : 1);
    ctx.drawImage(image, 0, 0, image.width, image.height, 0, 0, size, size);
    ctx.restore();
    return true;
}

export function postcardBandHeight(unit = 1) {
    return BAND.height * Math.max(1, Math.round(unit));
}

export function postcardMatThickness(unit = 1) {
    return WOODCUT_MAT_PX * Math.max(1, Math.round(unit));
}

// 8 px carved 9-slice frame with upper-left lighting, woodgrain/rope detail,
// and pixel corner studs for `woodcut`, `parchment`, and `brass` presets.
function drawFramedMatBase(ctx, totalW, totalH, k, theme) {
    const mat = WOODCUT_MAT_PX * k;
    // Outer mat rail body
    ctx.fillStyle = theme.rail;
    ctx.fillRect(0, 0, totalW, mat);
    ctx.fillRect(0, totalH - mat, totalW, mat);
    ctx.fillRect(0, mat, mat, totalH - mat * 2);
    ctx.fillRect(totalW - mat, mat, mat, totalH - mat * 2);

    // Outer 1px seam
    ctx.fillStyle = theme.seam;
    ctx.fillRect(0, 0, totalW, k);
    ctx.fillRect(0, totalH - k, totalW, k);
    ctx.fillRect(0, 0, k, totalH);
    ctx.fillRect(totalW - k, 0, k, totalH);

    // Outer 1px lit bevel (top/left) and shade (bottom/right)
    ctx.fillStyle = theme.lit;
    ctx.fillRect(k, k, totalW - k * 2, k);
    ctx.fillRect(k, k, k, totalH - k * 2);
    ctx.fillStyle = theme.shade;
    ctx.fillRect(k, totalH - k * 2, totalW - k * 2, k);
    ctx.fillRect(totalW - k * 2, k, k, totalH - k * 2);

    // Recessed mid-rail groove (4 px in)
    ctx.fillStyle = theme.groove;
    ctx.fillRect(4 * k, 4 * k, totalW - 8 * k, k);
    ctx.fillRect(4 * k, totalH - 5 * k, totalW - 8 * k, k);
    ctx.fillRect(4 * k, 4 * k, k, totalH - 8 * k);
    ctx.fillRect(totalW - 5 * k, 4 * k, k, totalH - 8 * k);

    // Inner recessed bevel around the picture window
    ctx.fillStyle = theme.shade;
    ctx.fillRect(mat - 2 * k, mat - 2 * k, totalW - (mat - 2 * k) * 2, k);
    ctx.fillRect(mat - 2 * k, mat - 2 * k, k, totalH - (mat - 2 * k) * 2);
    ctx.fillStyle = theme.innerLip;
    ctx.fillRect(mat - 2 * k, totalH - mat + k, totalW - (mat - 2 * k) * 2, k);
    ctx.fillRect(totalW - mat + k, mat - 2 * k, k, totalH - (mat - 2 * k) * 2);

    // Inner 1px seam framing the picture + caption window
    ctx.fillStyle = theme.seam;
    ctx.fillRect(mat - k, mat - k, totalW - (mat - k) * 2, k);
    ctx.fillRect(mat - k, totalH - mat, totalW - (mat - k) * 2, k);
    ctx.fillRect(mat - k, mat - k, k, totalH - (mat - k) * 2);
    ctx.fillRect(totalW - mat, mat - k, k, totalH - (mat - k) * 2);

    // Four pixel corner studs centered in each 8x8 corner block (fallback when PNG corners not loaded)
    const corners = [
        [3 * k, 3 * k],
        [totalW - 5 * k, 3 * k],
        [3 * k, totalH - 5 * k],
        [totalW - 5 * k, totalH - 5 * k],
    ];
    for (const [nx, ny] of corners) {
        ctx.fillStyle = theme.nailWell;
        ctx.fillRect(nx - k, ny - k, 4 * k, 4 * k);
        ctx.fillStyle = theme.nailBody;
        ctx.fillRect(nx, ny, 2 * k, 2 * k);
        ctx.fillStyle = theme.nailGlint;
        ctx.fillRect(nx, ny, k, k);
    }
}

function drawFramedMatOrnaments(ctx, totalW, totalH, bandY, bandH, k, theme, frameAssets) {
    const assets = resolvePostcardFrameAssets(frameAssets);
    const mat = WOODCUT_MAT_PX * k;
    const cornerImg = assets?.[theme.cornerKey] || null;
    const cornerSize = Math.min(32 * k, Math.floor(Math.min(totalW, totalH) / 4));
    if (cornerImg && cornerSize >= 16) {
        // Clip corner stamps strictly to the outer mat ring so decorative
        // filigree never intrudes into the world picture or caption band.
        const canClip = typeof ctx.beginPath === 'function'
            && typeof ctx.rect === 'function'
            && typeof ctx.clip === 'function'
            && typeof ctx.save === 'function'
            && typeof ctx.restore === 'function';
        if (canClip) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(0, 0, totalW, totalH);
            ctx.rect(mat, mat, Math.max(0, totalW - mat * 2), Math.max(0, totalH - mat * 2));
            ctx.clip('evenodd');
        }
        stampPostcardCorner(ctx, cornerImg, 0, 0, cornerSize, false, false);
        stampPostcardCorner(ctx, cornerImg, totalW - cornerSize, 0, cornerSize, true, false);
        stampPostcardCorner(ctx, cornerImg, 0, totalH - cornerSize, cornerSize, false, true);
        stampPostcardCorner(ctx, cornerImg, totalW - cornerSize, totalH - cornerSize, cornerSize, true, true);
        if (canClip) ctx.restore();
    }
    const waxSeal = assets?.waxSeal || null;
    // Exact 16*k (1:2 integer divisor of 32x32) inside the 22*k caption band.
    const sealSize = 16 * k <= bandH - 2 * k ? 16 * k : 0;
    if (waxSeal && waxSeal.width && waxSeal.height && sealSize >= 16) {
        ctx.imageSmoothingEnabled = false;
        const sx = totalW - mat - sealSize - 6 * k;
        const sy = bandY + Math.floor((bandH - sealSize) / 2);
        ctx.drawImage(waxSeal, 0, 0, waxSeal.width, waxSeal.height, sx, sy, sealSize, sealSize);
    }
}

/**
 * Composite `surfaces` (bottom first, each drawn 1:1 at the backing size) and
 * the caption band into one canvas `width` x (`height` + band), optionally
 * cropped to `crop` ('full' | '16:9' | '4:3' | '1:1') and framed with
 * `border` ('clean' | 'woodcut' | 'parchment' | 'brass'). Integer scale: no
 * surface is resampled.
 */
export function composePostcard({
    surfaces,
    width,
    height,
    caption,
    unit = 1,
    crop = 'full',
    border = 'clean',
    frameAssets = null,
    targetCanvas = null,
    documentRef = globalThis.document,
}) {
    const k = Math.max(1, Math.round(unit));
    const band = caption === '' ? 0 : postcardBandHeight(k);
    const cropRect = computePostcardCropRect(width, height, crop);
    const matTheme = MAT_THEMES[border] || null;
    const isFramed = Boolean(matTheme);
    const mat = isFramed ? postcardMatThickness(k) : 0;
    const totalW = cropRect.width + mat * 2;
    const totalH = cropRect.height + band + mat * 2;
    const canvas = targetCanvas || documentRef.createElement('canvas');
    if (canvas.width !== totalW) canvas.width = totalW;
    if (canvas.height !== totalH) canvas.height = totalH;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect?.(0, 0, totalW, totalH);
    if (isFramed) {
        drawFramedMatBase(ctx, totalW, totalH, k, matTheme);
    }
    for (const surface of surfaces) {
        if (surface?.width && surface?.height) {
            ctx.drawImage(
                surface,
                cropRect.x,
                cropRect.y,
                cropRect.width,
                cropRect.height,
                mat,
                mat,
                cropRect.width,
                cropRect.height,
            );
        }
    }
    const bandY = mat + cropRect.height;
    if (band) {
        const bandInk = matTheme || BAND_INK;
        ctx.fillStyle = bandInk.plate;
        ctx.fillRect(mat, bandY, cropRect.width, band);
        ctx.fillStyle = bandInk.rule;
        ctx.fillRect(mat, bandY, cropRect.width, k);
        ctx.fillStyle = bandInk.mark;
        ctx.fillRect(mat + BAND.padX * k, bandY + 7 * k, 2 * k, 8 * k);
        ctx.font = `${BAND.font * k}px ${WORLD_BODY_FONT}`;
        ctx.textBaseline = 'alphabetic';
        ctx.textAlign = 'left';
        ctx.fillStyle = bandInk.text;
        ctx.fillText(caption, mat + (BAND.padX + 6) * k, bandY + BAND.baseline * k);
    }
    if (isFramed) {
        drawFramedMatOrnaments(ctx, totalW, totalH, bandY, band, k, matTheme, frameAssets);
    }
    return canvas;
}

function canvasToBlob(canvas, mimeType = 'image/png') {
    return new Promise((resolve) => {
        if (typeof canvas?.toBlob !== 'function') {
            resolve(null);
            return;
        }
        canvas.toBlob((blob) => resolve(blob || null), mimeType);
    });
}

function saveBlob(blob, fileName, documentRef) {
    if (!blob || !documentRef?.createElement) return false;
    const url = URL.createObjectURL(blob);
    const link = documentRef.createElement('a');
    link.href = url;
    link.download = fileName;
    link.rel = 'noopener';
    if (link.style) link.style.display = 'none';
    documentRef.body?.appendChild?.(link);
    link.click?.();
    link.remove?.();
    const timer = setTimeout(() => URL.revokeObjectURL(url), 1000);
    timer?.unref?.();
    return true;
}

function saveCanvas(canvas, fileName, documentRef) {
    return canvasToBlob(canvas, 'image/png').then(blob => saveBlob(blob, fileName, documentRef));
}

/**
 * Copy a composed postcard canvas to the system clipboard as `image/png`.
 * Automatically falls back to saving the PNG on clipboard refusal or absence.
 */
export async function copyPostcardToClipboard(canvas, {
    clipboardRef = globalThis.navigator?.clipboard,
    ClipboardItemCtor = globalThis.ClipboardItem,
    fileName = postcardFileName(new Date()),
    documentRef = globalThis.document,
} = {}) {
    const blob = await canvasToBlob(canvas, 'image/png');
    if (!blob) {
        return {
            ok: false,
            method: 'error',
            reason: 'encode',
            fileName,
            message: 'Postcard unavailable · the image could not be encoded',
        };
    }
    const canClipboard = typeof clipboardRef?.write === 'function' && typeof ClipboardItemCtor === 'function';
    if (canClipboard) {
        try {
            const item = new ClipboardItemCtor({ 'image/png': blob });
            await clipboardRef.write([item]);
            return {
                ok: true,
                method: 'clipboard',
                fileName,
                message: 'Postcard copied to clipboard',
            };
        } catch {
            // Fall through to PNG save fallback.
        }
    }
    const saved = saveBlob(blob, fileName, documentRef);
    if (!saved) {
        return {
            ok: false,
            method: 'save-fallback',
            reason: 'save-failed',
            fileName,
            message: 'Clipboard unavailable and PNG download failed',
        };
    }
    return {
        ok: true,
        method: 'save-fallback',
        reason: canClipboard ? 'clipboard-denied' : 'clipboard-unsupported',
        fileName,
        message: `Clipboard unavailable · saved ${fileName} instead`,
    };
}

/** Choose the first supported MediaRecorder MIME type for a 6s Living Postcard. */
export function selectLivingPostcardMimeType(MediaRecorderCtor = globalThis.MediaRecorder) {
    if (typeof MediaRecorderCtor !== 'function') return null;
    if (typeof MediaRecorderCtor.isTypeSupported !== 'function') return 'video/webm';
    for (const mime of LIVING_MIME_CANDIDATES) {
        try {
            if (MediaRecorderCtor.isTypeSupported(mime)) return mime;
        } catch { /* ignore probe failure */ }
    }
    return null;
}

function snapshotSurface(surface, width, height, documentRef) {
    const canvas = documentRef.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(surface, 0, 0, width, height, 0, 0, width, height);
    return canvas;
}

// The WebGPU world's presented texture as a canvas, from the RGBA texels
// `debugCaptureTargets` copied out in the frame's task (premultiplied, the
// canvas's alpha mode; an HDR target as floats, clamped to SDR as its
// readout surface is).
function canvasFromTexels(texels, width, height, colorSpace, documentRef) {
    const float = texels instanceof Float32Array;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < data.length; i += 4) {
        const a = float ? Math.min(1, Math.max(0, texels[i + 3])) : texels[i + 3] / 255;
        if (!(a > 0)) continue;
        for (let c = 0; c < 3; c++) {
            const v = float ? texels[i + c] : texels[i + c] / 255;
            data[i + c] = Math.round(Math.min(1, Math.max(0, v / a)) * 255);
        }
        data[i + 3] = Math.round(a * 255);
    }
    const canvas = documentRef.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const space = colorSpace === 'display-p3' ? 'display-p3' : 'srgb';
    canvas.getContext('2d', { colorSpace: space }).putImageData(new ImageData(data, width, height, { colorSpace: space }), 0, 0);
    return canvas;
}

function releasePostcardLayers(layers) {
    for (const surface of layers?.surfaces || []) releaseCanvasBackingStore(surface);
}

async function capturePostcardFrameLayers(renderer, { trace = false, restoreLive = true, documentRef = globalThis.document } = {}) {
    const world = renderer?.canvas;
    const width = world?.width || 0;
    const height = world?.height || 0;
    let layers = null;
    let textCalls = 0;
    let textSites = null;
    // Holding the latch pins both renders to native FX coverage, including
    // the live restore after the postcard flag clears. A moving GPU view
    // keeps its latched offset instead of snapping to the rounded one.
    const camera = renderer?.camera || null;
    if (camera) camera.gpuLatchHeld = true;
    try {
        if (width && height && typeof renderer.renderNow === 'function') {
            ({ result: layers, textCalls, textSites } = withPostcardFrame(() => {
                if (!renderer.renderNow() || renderer.gpuWorld?.lastFrameHeld || renderer.gpuWorld?.fxView) return null;
                // The caption reads the frame just drawn, before any await: a
                // replay tick or a session update may land before the readback.
                const atmosphere = renderer._lastAtmosphere || null;
                const caption = postcardCaption({
                    date: atmosphere?.effectiveDate || new Date(renderer._atmosphereClockMs ?? Date.now()),
                    phase: atmosphere?.phase || null,
                    villagers: renderer.agentSprites?.size || 0,
                });
                // In the frame's task: the WebGL2 drawing buffer is still
                // readable through drawImage; the WebGPU canvas texture is
                // copied out to a buffer here (a 2D drawImage of a WebGPU
                // canvas can read blank, headless always does) and mapped later.
                const gpu = renderer.gpuWorld;
                let fx = null;
                if (renderer.fxCanvas && renderer.fxCanvas.style?.display !== 'none') {
                    fx = gpu?.isActive?.() && typeof gpu.debugCaptureTargets === 'function'
                        ? gpu.debugCaptureTargets({ compositeOnly: true })
                        : snapshotSurface(renderer.fxCanvas, width, height, documentRef);
                }
                return {
                    world: snapshotSurface(world, width, height, documentRef),
                    fx,
                    overlay: renderer.overlayCanvas ? snapshotSurface(renderer.overlayCanvas, width, height, documentRef) : null,
                    colorSpace: gpu?.canvasColorSpace || 'srgb',
                    caption,
                };
            }, { trace }));
        }
        // The live frame, in the same task: labels and chrome are back before the
        // screen presents anything.
        if (restoreLive && width && height) renderer.renderNow?.();
    } finally {
        if (camera) camera.gpuLatchHeld = false;
    }
    let fx = layers?.fx || null;
    if (fx && typeof fx.then === 'function') {
        const targets = await fx.catch(() => null);
        fx = targets?.composite && targets.width === width && targets.height === height
            ? canvasFromTexels(targets.composite, width, height, layers.colorSpace, documentRef)
            : null;
        if (!fx) {
            releaseCanvasBackingStore(layers.world);
            releaseCanvasBackingStore(layers.overlay);
            layers = null;
        }
    }
    if (!layers) return { layers: null, width, height, textCalls, textSites };
    return {
        layers: { surfaces: [layers.world, fx, layers.overlay], caption: layers.caption },
        width,
        height,
        unit: world._claudeVilleDpr || globalThis.devicePixelRatio || 1,
        textCalls,
        textSites,
    };
}

/**
 * Strike a postcard of `renderer`'s current view. Draws the postcard frame
 * and snapshots the three World canvases in the same task, redraws the live
 * frame (still the same task: the screen only ever presents that one), then
 * composites, saves the PNG (unless `save` is false) and confirms once with
 * a static toast. Resolves `{ ok, reason?, canvas?, caption?, fileName?,
 * textCalls, textSites }`.
 */
export async function strikePostcard(renderer, {
    save = true,
    trace = false,
    crop = 'full',
    border = 'clean',
    documentRef = globalThis.document,
} = {}) {
    const captured = await capturePostcardFrameLayers(renderer, { trace, restoreLive: true, documentRef });
    const { layers, width, height, unit, textCalls, textSites } = captured;
    if (!layers) {
        eventBus.emit('postcard:status', { ok: false, message: 'Postcard unavailable · the World is not drawing' });
        return { ok: false, reason: 'not-drawn', textCalls, textSites };
    }
    const caption = layers.caption;
    let canvas;
    try {
        const frameAssets = border !== 'clean' ? await loadPostcardFrameAssets() : null;
        canvas = composePostcard({
            surfaces: layers.surfaces,
            width,
            height,
            caption,
            unit,
            crop,
            border,
            frameAssets,
            documentRef,
        });
    } finally {
        releasePostcardLayers(layers);
    }
    if (textCalls > 0) console.warn(`[Postcard] ${textCalls} text call(s) reached the postcard frame and were dropped`);
    const fileName = postcardFileName(new Date());
    if (save && !(await saveCanvas(canvas, fileName, documentRef))) {
        eventBus.emit('postcard:status', { ok: false, message: 'Postcard unavailable · the image could not be encoded' });
        return { ok: false, reason: 'encode', textCalls, textSites };
    }
    if (save) eventBus.emit('postcard:status', { ok: true, message: `Postcard saved · ${fileName}` });
    return { ok: true, canvas, caption, fileName, textCalls, textSites };
}

/**
 * Record a 6-second Living Postcard onto a dedicated compose canvas (never
 * capturing the live GPU canvas directly). Every frame draws inside
 * `withPostcardFrame` (asserting 0 text calls per frame), and the recording
 * aborts immediately if `hasActionNeeded?.()` returns true or an attention
 * event fires, cleaning up MediaRecorder and stream tracks.
 */
export async function recordLivingPostcard(renderer, {
    durationMs = LIVING_POSTCARD_DURATION_MS,
    fps = LIVING_POSTCARD_FPS,
    crop = 'full',
    border = 'clean',
    frameAssets: providedFrameAssets = null,
    loadFrameAssets = loadPostcardFrameAssets,
    hasActionNeeded = null,
    onStatus = null,
    save = true,
    trace = false,
    documentRef = globalThis.document,
    MediaRecorderCtor = globalThis.MediaRecorder,
    eventTarget = eventBus,
    now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
    scheduleFrame = null,
    cancelFrame = null,
    signal = null,
} = {}) {
    const targetDurationMs = Math.max(100, Number(durationMs) || LIVING_POSTCARD_DURATION_MS);
    const targetFps = Math.max(1, Math.min(60, Math.round(Number(fps) || LIVING_POSTCARD_FPS)));
    const frameIntervalMs = 1000 / targetFps;

    const emitStatus = (payload) => {
        try { onStatus?.(payload); } catch { /* status callback must not break cleanup */ }
    };

    if (hasActionNeeded?.()) {
        const message = 'Living postcard aborted · an agent needs attention';
        emitStatus({ state: 'aborted', reason: 'attention-needed', frames: 0, textCalls: 0, message });
        eventBus.emit('postcard:status', { ok: false, message });
        return { ok: false, aborted: true, reason: 'attention-needed', frames: 0, textCalls: 0, message };
    }

    if (signal?.aborted) {
        const message = 'Living postcard cancelled';
        emitStatus({ state: 'aborted', reason: 'cancelled', frames: 0, textCalls: 0, message });
        return { ok: false, aborted: true, reason: 'cancelled', frames: 0, textCalls: 0, message };
    }

    const mimeType = selectLivingPostcardMimeType(MediaRecorderCtor);
    if (!mimeType) {
        const message = 'Living postcard unavailable · MediaRecorder codec unsupported';
        emitStatus({ state: 'error', reason: 'unsupported-recorder', frames: 0, textCalls: 0, message });
        eventBus.emit('postcard:status', { ok: false, message });
        return { ok: false, aborted: false, reason: 'unsupported-recorder', frames: 0, textCalls: 0, message };
    }

    let composeCanvas;
    let frames = 0;
    let totalTextCalls = 0;
    const perFrameTextCalls = [];
    let aborted = false;
    let abortReason = null;
    let settleLoop;
    const loopDone = new Promise((resolve, reject) => {
        settleLoop = (error) => error ? reject(error) : resolve();
    });
    let pendingHandle = null;
    let recorder = null;
    let stream = null;
    const chunks = [];

    const stopTracks = () => {
        if (!stream) return;
        const activeStream = stream;
        stream = null;
        const tracks = typeof activeStream.getTracks === 'function' ? activeStream.getTracks() : [];
        for (const track of tracks) {
            try { track?.stop?.(); } catch { /* ignore */ }
        }
    };

    const scheduleNext = (cb) => {
        if (typeof scheduleFrame === 'function') return scheduleFrame(cb, frameIntervalMs);
        const id = setTimeout(cb, frameIntervalMs);
        id?.unref?.();
        return id;
    };

    const clearScheduled = (handle) => {
        if (handle === null || handle === undefined) return;
        if (typeof cancelFrame === 'function') {
            cancelFrame(handle);
        } else {
            clearTimeout(handle);
        }
    };

    let recorderFailed = false;
    let wakeStop = null;
    const stopRecorderSafely = () => {
        if (!recorder) return;
        try {
            if (recorder.state !== 'inactive') recorder.stop();
        } catch { /* ignore already-stopped recorder */ }
    };

    const triggerAbort = (reason) => {
        if (aborted) return;
        aborted = true;
        abortReason = reason;
        settleLoop();
        clearScheduled(pendingHandle);
        pendingHandle = null;
        stopRecorderSafely();
        stopTracks();
        wakeStop?.();
    };

    const onAttentionEvent = () => triggerAbort('attention-needed');
    const onAbortSignal = () => triggerAbort('cancelled');

    const unsubAttention = typeof eventTarget?.on === 'function'
        ? eventTarget.on('attention:raised', onAttentionEvent)
        : null;
    const unsubDistress = typeof eventTarget?.on === 'function'
        ? eventTarget.on('distress:watchtower', onAttentionEvent)
        : null;
    signal?.addEventListener?.('abort', onAbortSignal, { once: true });

    const cleanupListeners = () => {
        if (typeof unsubAttention === 'function') unsubAttention();
        else eventTarget?.off?.('attention:raised', onAttentionEvent);
        if (typeof unsubDistress === 'function') unsubDistress();
        else eventTarget?.off?.('distress:watchtower', onAttentionEvent);
        signal?.removeEventListener?.('abort', onAbortSignal);
    };

    const abortResult = () => {
        const message = abortReason === 'attention-needed'
            ? 'Living postcard aborted · an agent needs attention'
            : abortReason === 'resized'
                ? 'Living postcard cancelled · World size changed'
                : 'Living postcard cancelled';
        emitStatus({ state: 'aborted', reason: abortReason, frames, textCalls: totalTextCalls, message });
        eventBus.emit('postcard:status', { ok: false, message });
        return {
            ok: false,
            aborted: true,
            reason: abortReason,
            frames,
            textCalls: totalTextCalls,
            perFrameTextCalls,
            mimeType,
            fileName: null,
            message,
        };
    };

    livingPostcardHoldDepth++;
    try {
        const frameAssets = border !== 'clean'
            ? (providedFrameAssets || await Promise.race([
                Promise.resolve(loadFrameAssets()).catch(() => null),
                loopDone.then(() => null),
            ]))
            : null;
        if (aborted) return abortResult();
        const first = await Promise.race([
            capturePostcardFrameLayers(renderer, { trace, restoreLive: false, documentRef }).then(frame => {
                if (aborted) releasePostcardLayers(frame.layers);
                return frame;
            }),
            loopDone,
        ]);
        if (aborted) return abortResult();
        if (!first.layers) {
            const message = 'Living postcard unavailable · the World is not drawing';
            emitStatus({ state: 'error', reason: 'not-drawn', frames: 0, textCalls: first.textCalls, message });
            eventBus.emit('postcard:status', { ok: false, message });
            return { ok: false, aborted: false, reason: 'not-drawn', frames: 0, textCalls: first.textCalls, message };
        }

        const resized = () => renderer.canvas?.width !== first.width
            || renderer.canvas?.height !== first.height
            || (renderer.canvas._claudeVilleDpr || globalThis.devicePixelRatio || 1) !== first.unit;
        try {
            if (resized()) {
                triggerAbort('resized');
                return abortResult();
            }

            // Dedicated compose canvas — NEVER the live GPU/world canvas.
            composeCanvas = composePostcard({
                surfaces: first.layers.surfaces,
                width: first.width,
                height: first.height,
                caption: first.layers.caption,
                unit: first.unit,
                crop,
                border,
                frameAssets,
                documentRef,
            });
        } finally {
            releasePostcardLayers(first.layers);
        }

        if (typeof composeCanvas?.captureStream !== 'function') {
            const message = 'Living postcard unavailable · canvas captureStream unsupported';
            emitStatus({ state: 'error', reason: 'capture-stream-unsupported', frames: 1, textCalls: first.textCalls, message });
            eventBus.emit('postcard:status', { ok: false, message });
            return { ok: false, aborted: false, reason: 'capture-stream-unsupported', frames: 1, textCalls: first.textCalls, message };
        }
        frames = 1;
        totalTextCalls = first.textCalls;
        perFrameTextCalls.push(first.textCalls);
        if (hasActionNeeded?.()) {
            triggerAbort('attention-needed');
        } else {
            stream = composeCanvas.captureStream(targetFps);
            recorder = new MediaRecorderCtor(stream, { mimeType });
            const stoppedPromise = new Promise((resolve) => {
                let settled = false;
                const finish = () => {
                    if (settled) return;
                    settled = true;
                    resolve();
                };
                wakeStop = finish;
                const fail = () => {
                    recorderFailed = true;
                    settleLoop();
                    finish();
                };
                const handleData = (event) => {
                    if (event?.data && event.data.size !== 0) chunks.push(event.data);
                };
                if (typeof recorder.addEventListener === 'function') {
                    recorder.addEventListener('dataavailable', handleData);
                    recorder.addEventListener('stop', finish);
                    recorder.addEventListener('error', fail);
                } else {
                    recorder.ondataavailable = handleData;
                    recorder.onstop = finish;
                    recorder.onerror = fail;
                }
            });

            recorder.start?.();
            const startedAt = now();
            emitStatus({
                state: 'recording',
                elapsedMs: 0,
                durationMs: targetDurationMs,
                progress: 0,
                frames,
                message: `Recording living postcard… 0.0s / ${(targetDurationMs / 1000).toFixed(1)}s`,
            });

            const tick = async () => {
                pendingHandle = null;
                if (aborted) return;
                if (hasActionNeeded?.()) {
                    triggerAbort('attention-needed');
                    return;
                }
                if (resized()) return triggerAbort('resized');
                const elapsedMs = Math.max(0, now() - startedAt);
                if (elapsedMs >= targetDurationMs) {
                    settleLoop();
                    return;
                }
                const frame = await capturePostcardFrameLayers(renderer, { trace, restoreLive: false, documentRef });
                try {
                    if (aborted || hasActionNeeded?.()) {
                        if (!aborted) triggerAbort('attention-needed');
                        return;
                    }
                    if (recorderFailed) return;
                    if (resized()) return triggerAbort('resized');
                    if (frame.layers) {
                        frames += 1;
                        totalTextCalls += frame.textCalls;
                        perFrameTextCalls.push(frame.textCalls);
                        composePostcard({
                            surfaces: frame.layers.surfaces,
                            width: frame.width,
                            height: frame.height,
                            caption: frame.layers.caption,
                            unit: frame.unit,
                            crop,
                            border,
                            frameAssets,
                            targetCanvas: composeCanvas,
                            documentRef,
                        });
                    }
                } finally {
                    releasePostcardLayers(frame.layers);
                }
                const afterElapsed = Math.max(0, now() - startedAt);
                emitStatus({
                    state: 'recording',
                    elapsedMs: afterElapsed,
                    durationMs: targetDurationMs,
                    progress: Math.min(1, afterElapsed / targetDurationMs),
                    frames,
                    message: `Recording living postcard… ${(Math.min(afterElapsed, targetDurationMs) / 1000).toFixed(1)}s / ${(targetDurationMs / 1000).toFixed(1)}s`,
                });
                if (afterElapsed >= targetDurationMs) {
                    settleLoop();
                    return;
                }
                if (!aborted) pendingHandle = scheduleNext(runTick);
            };
            const runTick = () => tick().catch(settleLoop);
            if (!aborted) pendingHandle = scheduleNext(runTick);
            await loopDone;

            if (!aborted && hasActionNeeded?.()) {
                triggerAbort('attention-needed');
            }

            if (!aborted) {
                if (recorder.state !== 'inactive') recorder.stop();
                await stoppedPromise;
            }
        }
    } catch (error) {
        console.warn('[Postcard] Living postcard recording failed', error);
        const message = 'Living postcard unavailable · recording failed';
        emitStatus({ state: 'error', reason: 'recording-failed', frames, textCalls: totalTextCalls, message });
        eventBus.emit('postcard:status', { ok: false, message });
        return { ok: false, aborted: false, reason: 'recording-failed', frames, textCalls: totalTextCalls, message };
    } finally {
        livingPostcardHoldDepth--;
        clearScheduled(pendingHandle);
        pendingHandle = null;
        stopRecorderSafely();
        stopTracks();
        cleanupListeners();
        // Always restore the live view immediately after the loop ends or aborts.
        renderer?.renderNow?.();
    }

    if (aborted) return abortResult();

    if (totalTextCalls > 0) {
        console.warn(`[Postcard] ${totalTextCalls} text call(s) reached the living postcard frames and were dropped`);
    }
    const resolvedMime = recorder?.mimeType || mimeType;
    const blob = new Blob(chunks, { type: resolvedMime });
    if (recorderFailed || !blob.size) {
        const reason = recorderFailed ? 'recording-failed' : 'empty-recording';
        const message = recorderFailed
            ? 'Living postcard unavailable · recording failed'
            : 'Living postcard unavailable · recorder produced no video';
        emitStatus({ state: 'error', reason, frames, textCalls: totalTextCalls, message });
        eventBus.emit('postcard:status', { ok: false, message });
        return { ok: false, aborted: false, reason, frames, textCalls: totalTextCalls, message };
    }
    const fileName = livingPostcardFileName(new Date(), resolvedMime);
    if (save && !saveBlob(blob, fileName, documentRef)) {
        const message = 'Living postcard unavailable · could not save video';
        emitStatus({ state: 'error', reason: 'save-failed', frames, textCalls: totalTextCalls, message });
        eventBus.emit('postcard:status', { ok: false, message });
        return {
            ok: false,
            aborted: false,
            reason: 'save-failed',
            frames,
            textCalls: totalTextCalls,
            perFrameTextCalls,
            mimeType: resolvedMime,
            fileName,
            message,
        };
    }
    const message = save ? `Living postcard saved · ${fileName}` : `Living postcard recorded · ${frames} frames`;
    emitStatus({ state: 'done', fileName, frames, textCalls: totalTextCalls, message });
    if (save) eventBus.emit('postcard:status', { ok: true, message });
    return {
        ok: true,
        aborted: false,
        blob,
        canvas: composeCanvas,
        mimeType: resolvedMime,
        fileName,
        frames,
        textCalls: totalTextCalls,
        perFrameTextCalls,
        durationMs: targetDurationMs,
        message,
    };
}
