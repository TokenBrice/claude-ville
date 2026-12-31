import palettes from '../../../assets/sprites/characters/roster-palettes.json' with { type: 'json' };
import anchors from '../../../assets/sprites/characters/anchors.json' with { type: 'json' };
import {
    applyEnvoyLivery, applySovereignEmissive, applySovereignLivery, parseTrimColor, robeShifts, robeTurn,
    shiftEnvoyLiveryRgb, shiftRobeColor, shiftSovereignLiveryRgb, shiftTrimColor, trimIndex,
} from '../../domain/utils/PaletteSwap.js';
import {
    bakeSpriteOutline, DAY_RIM_ALPHA, downsampleMajorityWithChannels, LOD_OUTLINE_ALPHA, OUTLINE_ALPHA,
    STRIP_HEAD_MATCHED, overlayOpaqueBounds, sourceGeneration,
} from './Compositor.js';
import { bodyNightPreimage } from './CanvasGrade.js';
import { DEFAULT_CELL, DIRECTIONS, WALK_FRAMES } from './SpriteSheet.js';
import { wristAnchor } from './CodexWeaponPose.js';

export const PALETTE_LUT_WIDTH = 64;
// Rows 0-2 hold the firelight ramp and row 3 is spare: 1,020 identity rows.
export const PALETTE_LUT_HEIGHT = 1024;
// A livery re-dresses the whole body: `sovereign` (Global Chief of Staff) wins
// over `envoy` (remote peer). Neither takes the provider's own trim ramp.
export function paletteIdentity(model, variant, teamTrim, ramp = [], { envoy = false, sovereign = false } = {}) {
    const isSovereign = Boolean(sovereign);
    const isEnvoy = Boolean(envoy);
    const livery = isSovereign ? 'sovereign' : isEnvoy ? 'envoy' : null;
    const trim = palettes.models[model]?.trimAnchors.length
        ? parseTrimColor(teamTrim) || (livery ? null : parseTrimColor(ramp[trimIndex(variant, ramp.length)]))
        : null;
    const key = (livery ? [model, variant, trim, livery] : [model, variant, trim]).join('|');
    return { model, variant, trim, envoy: isEnvoy, sovereign: isSovereign, key };
}

export function writePaletteRow(row, { model, variant, trim, envoy = false, sovereign = false }) {
    const palette = palettes.models[model];
    row.fill(0);
    if (!palette) return;
    const shiftLivery = sovereign ? shiftSovereignLiveryRgb : envoy ? shiftEnvoyLiveryRgb : null;
    // Alpha 254 marks a slot an authored turn (or a livery) moved: the shaders
    // then light an emissive texel of it in the turned colour, not the
    // authored sidecar's.
    const turn = robeTurn(variant, palette.robeTurns);
    const alpha = shiftLivery || (turn && (turn[0] !== 0 || turn[1] !== 1)) ? 254 : 255;
    palette.robeColors.forEach(([r, g, b, robeAnchor, trimAnchor], i) => {
        let rgb = [r, g, b];
        if (shiftLivery) {
            rgb = shiftLivery(rgb);
        } else if (robeShifts(variant, palette.robeTurns)) {
            rgb = shiftRobeColor(rgb, variant, palette.robeAnchors[robeAnchor], palette.robeTurns);
        } else if (trimAnchor >= 0 && trim) {
            rgb = shiftTrimColor(r, g, b, palette.trimAnchors[trimAnchor], trim);
        }
        row.set([...rgb, alpha], 4 * (1 + i));
    });
    palette.trimAnchors.forEach((rgb, i) => {
        const anchor = shiftLivery ? shiftLivery(rgb) : rgb;
        row.set([...anchor, 255], 4 * (32 + i));
    });
    if (trim) row.set([...trim, 255], 35 * 4);
}

export class AgentPaletteLutTable {
    constructor() {
        this.width = PALETTE_LUT_WIDTH;
        this.height = PALETTE_LUT_HEIGHT;
        this.format = 'rgba8';
        this.data = new Uint8Array(this.width * this.height * 4);
        for (let y = 0; y < 3; y++) {
            this.data.set(palettes.firelight.slice(y * 44, (y + 1) * 44), y * this.width * 4);
        }
        this.revision = 0;
        this.rows = new Map();
        this.used = new Set();
    }

    rowFor(identity) {
        let row = this.rows.get(identity.key);
        if (row !== undefined) {
            this.rows.delete(identity.key);
        } else {
            row = this.rows.size + 4;
            if (row >= this.height) {
                const oldest = this.rows.keys().next().value;
                if (this.used.has(oldest)) return 0;
                row = this.rows.get(oldest);
                this.rows.delete(oldest);
            }
            const offset = row * this.width * 4;
            writePaletteRow(this.data.subarray(offset, offset + this.width * 4), identity);
            this.revision++;
        }
        this.rows.set(identity.key, row);
        this.used.add(identity.key);
        return row;
    }
}
export const agentPaletteLut = new AgentPaletteLutTable();

// A record can still sample an evicted canvas until this frame is submitted.
let frameEpoch = 0;
let lastLodBakeEpoch = -1;
const activeCellModels = new Map();
// Retain cell preference across brief pauses, pose-group switches, and pan
// away/back so a demoted model does not immediately re-upload a multi-MiB full
// sheet only to be evicted again.
const CELL_PREFERENCE_TTL_FRAMES = 300;
const MAX_ACTIVE_CELL_MODELS = 256;
// While GPU texture trims have recently demoted full sheets under byte
// pressure, admit newly encountered models directly as cells instead of
// uploading full sheets that will be evicted post-submit on frame 1.
const SHEET_PRESSURE_HOLD_FRAMES = 240;
let sheetPressureUntil = -1;

function markImmutable(canvas) {
    if (canvas) canvas.__cvImmutable = true;
    return canvas;
}

// A sheet reclaimed after submission would otherwise be uploaded in full on
// every frame. Keep sampling cells until this pose leaves the working set.
export function preferAgentModelCells(textureKey, { pressure = false } = {}) {
    const key = textureKey.replace(/^(?:material:|emissive:|occluder:)?(?:agent-model:)?/, '');
    if (key.startsWith('agent.') && key.includes('|') && !key.includes('|cell:')) {
        const prev = activeCellModels.get(key);
        if (prev) activeCellModels.delete(key);
        else if (activeCellModels.size >= MAX_ACTIVE_CELL_MODELS) {
            activeCellModels.delete(activeCellModels.keys().next().value);
        }
        activeCellModels.set(key, {
            seen: frameEpoch,
            pressure: Boolean(prev?.pressure || pressure),
            count: Boolean(prev?.count || !pressure),
        });
        if (pressure) sheetPressureUntil = Math.max(sheetPressureUntil, frameEpoch + SHEET_PRESSURE_HOLD_FRAMES);
    }
}

// Once the minimum hold expires and the cache has 20% headroom, allow
// even continuously visible models to use sheets again. Count-only
// evictions retain their separate pose lifetime.
export function releaseAgentSheetPressure() {
    if (sheetPressureUntil < 0 || frameEpoch <= sheetPressureUntil) return;
    sheetPressureUntil = -1;
    for (const [key, model] of activeCellModels) {
        if (!model.pressure) continue;
        model.pressure = false;
        if (!model.count) activeCellModels.delete(key);
    }
}

export function finishAgentLayerFrame() {
    for (const [key, { seen }] of activeCellModels) {
        if (seen < frameEpoch - CELL_PREFERENCE_TTL_FRAMES) activeCellModels.delete(key);
    }
    frameEpoch++;
}

class RasterCache {
    constructor(limit, pixels, onInsert = null) {
        this.limit = limit;
        this.maxPixels = pixels;
        this.onInsert = onInsert;
        this.entries = new Map();
        this.pixels = 0;
    }
    canAdmitSheet(pixels) {
        let total = this.pixels + pixels;
        let count = this.entries.size + 1;
        for (const entry of this.entries.values()) {
            if (total <= this.maxPixels && count <= this.limit) break;
            if (entry.epoch >= frameEpoch - 1) return false;
            total -= entry.pixels;
            count--;
        }
        return total <= this.maxPixels && count <= this.limit;
    }

    trim(maxPixels) {
        while (this.entries.size && (this.entries.size > this.limit || this.pixels > maxPixels)) {
            const first = this.entries.keys().next().value;
            this.pixels -= this.entries.get(first).pixels;
            this.entries.delete(first);
        }
    }

    get(key, pixels, build) {
        const entry = this.entries.get(key);
        if (entry) {
            this.entries.delete(key);
            entry.epoch = frameEpoch;
            this.entries.set(key, entry);
            return entry.value;
        }
        const value = build();
        if (typeof pixels === 'function') pixels = pixels(value);
        if (pixels > this.maxPixels) return value;
        this.pixels += pixels;
        this.entries.set(key, { pixels, value, epoch: frameEpoch });
        this.trim(this.maxPixels);
        this.onInsert?.();
        return value;
    }
}
const MODEL_BASE_CACHE = new RasterCache(56, 36_000_000, trimModelTiles);
const MODEL_TILE_CACHE = new RasterCache(1024, 18_000_000, trimModelTiles);
const MODEL_GROUP_STRIP_CACHE = new RasterCache(48, 12_000_000, trimModelTiles);
const MODEL_LOD_CACHE = new RasterCache(64, 18_000_000, trimModelTiles);
export const CANVAS_CELL_CACHE = new RasterCache(512, 16.5 * 1024 * 1024 / 4);
const HAT_CACHE = new RasterCache(192, 524_288);
const GEAR_CACHE = new RasterCache(640, 4_000_000);

// Leave 14 MiB inside the base + tile cap for six poses of 35 tiled models.
// The 46 half-size sheets alone need ~59.4 MiB, but their tiles are smaller.
// They can use up to 72 MiB of the overall 80 MiB budget.
const MODEL_SHEET_CACHES = [MODEL_GROUP_STRIP_CACHE, MODEL_LOD_CACHE, MODEL_BASE_CACHE];
const MODEL_BASE_TILE_PIXELS = 72 * 1024 * 1024 / 4;
const FULL_SHEET_PIXELS = MODEL_BASE_TILE_PIXELS - 14 * 1024 * 1024 / 4;
const MODEL_TOTAL_PIXELS = 80 * 1024 * 1024 / 4;
const LOD_SHEET_PIXELS = MODEL_TOTAL_PIXELS - 8 * 1024 * 1024 / 4;

function trimModelTiles() {
    const sheets = MODEL_SHEET_CACHES.reduce((sum, store) => sum + store.pixels, 0);
    MODEL_TILE_CACHE.trim(Math.min(MODEL_TOTAL_PIXELS - sheets, MODEL_BASE_TILE_PIXELS - MODEL_BASE_CACHE.pixels));
}

function admitModelSheet(cache, pixels, activeCell) {
    if (activeCell && !cache.canAdmitSheet(pixels)) return false;
    const limit = cache === MODEL_LOD_CACHE ? LOD_SHEET_PIXELS : FULL_SHEET_PIXELS;
    let excess = MODEL_SHEET_CACHES.reduce((sum, store) => sum + store.pixels, pixels) - limit;
    for (const store of MODEL_SHEET_CACHES) {
        if (excess <= 0) break;
        for (const [oldest, entry] of store.entries) {
            if (activeCell && entry.epoch >= frameEpoch - 1) break;
            store.entries.delete(oldest);
            store.pixels -= entry.pixels;
            excess -= entry.pixels;
            if (excess <= 0) break;
        }
    }
    return excess <= 0;
}

function surface(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    return ctx;
}

function slice(source, y, width, height, x = 0) {
    const ctx = surface(width, height);
    ctx.drawImage(source, x, y, width, height, 0, 0, width, height);
    return ctx;
}

// The optional material pack may still be loading on first draw. Recover its
// exact index from the authored dictionary until the registered sidecar lands.
const fallbackCodes = new Map();
function colorCode(model, r, g, b) {
    const key = (r << 16) | (g << 8) | b;
    let codes = fallbackCodes.get(model);
    if (!codes) {
        codes = new Map();
        palettes.models[model]?.robeColors.forEach(([r,g,b], i) => codes.set((r<<16)|(g<<8)|b, i+1));
        fallbackCodes.set(model, codes);
    }
    if (codes.has(key)) return codes.get(key);
    const trim = palettes.models[model]?.trimAnchors.findIndex(a =>
        Math.abs(r-a[0]) <= 12 && Math.abs(g-a[1]) <= 12 && Math.abs(b-a[2]) <= 12) ?? -1;
    const code = trim < 0 ? 0 : 32 + trim;
    codes.set(key, code);
    return code;
}

export function modelLayerSheet(assets, model, strip, group, scrub, pack, activeCell = null, lod = false, { envoy = false, sovereign = false } = {}) {
    const image = strip?.image || assets.get(model);
    if (!image?.width) return null;
    const isSovereign = Boolean(sovereign);
    const isEnvoy = Boolean(envoy) && !isSovereign;
    const croppedGroup = strip && assets.actionGroupChannels?.(model, strip, group);
    const channelY = croppedGroup?.y || 0;
    const channel = name => strip ? (croppedGroup?.channels || strip.channels)?.[name] : assets.getSidecar?.(model, name);
    const material = channel('material'), occluder = channel('occluder'), emission = channel('emissive');
    const cell = image.width / DIRECTIONS.length;
    const [first, last] = strip?.meta.groups[group].rows || [0, image.height / cell - 1];
    let x = 0, y = first * cell, width = image.width, height = (last - first + 1) * cell;
    let cache = lod ? MODEL_LOD_CACHE : strip ? MODEL_GROUP_STRIP_CACHE : MODEL_BASE_CACHE;
    let key = [model, group, !!scrub, ...[image, material, occluder, emission].map(sourceGeneration), lod].join('|');
    if (isSovereign) key += '|sovereign';
    else if (isEnvoy) key += '|envoy';
    // The sovereign's re-lit sidecar is a canvas of its own, cropped or not.
    const planes = lod ? 0.5 : (emission && (strip || isSovereign) ? 3 : 2);
    // Only a trim of this specific texture can demote a resident sheet.
    // Until a cold LOD sheet gets its turn, vote just the visible pose at
    // the same half scale. Standalone requests without a pose stay synchronous.
    const preference = activeCell && activeCellModels.get(key);
    const cold = !cache.entries.has(key);
    const defer = activeCell && (frameEpoch <= sheetPressureUntil || (lod && lastLodBakeEpoch === frameEpoch));
    if (preference || (cold && (defer || !admitModelSheet(cache, width * height * planes, activeCell)))) {
        if (preference) preference.seen = frameEpoch;
        if (!activeCell) return null;
        x = activeCell.sx;
        y = activeCell.sy;
        width = height = cell;
        key += '|cell:' + x + ',' + y;
        cache = MODEL_TILE_CACHE;
    } else if (activeCell && lod && cold) {
        lastLodBakeEpoch = frameEpoch;
    }
    const cropped = width !== image.width || height !== image.height;
    const pixels = width * height * (lod ? 0.5 : emission && (cropped || isSovereign) ? 3 : 2);
    return cache.get(key, pixels, () => {
        const ctx = slice(image, y, width, height, x);
        if (scrub) scrub(ctx, width, height, x, y, cell);
        const bodyImage = ctx.getImageData(0, 0, width, height);
        const body = bodyImage.data;
        const read = source => source && slice(source, y - channelY, width, height, x).getImageData(0, 0, width, height).data;
        const packed = pack(read(material), read(occluder), width * height, true);
        for (let i = 0; i < body.length; i += 4) {
            if (body[i + 3] < 16) {
                if (packed[i + 3]) packed.fill(0, i, i + 4);
            } else if (!material) {
                packed[i] = 255;
                packed[i + 2] |= colorCode(model, body[i], body[i + 1], body[i + 2]) << 1;
                packed[i + 3] = 255;
            }
        }
        // Apply a livery after material/fallback code tagging so LUT codes
        // still reference authored robes, and before outline baking or LOD
        // voting so the warm-black rim and 0.5x crowd sheet stay native.
        if (isSovereign) applySovereignBody(body, width, packed);
        else if (isEnvoy) applyEnvoyLivery(body);
        if ((isSovereign || isEnvoy) && !lod) ctx.putImageData(bodyImage, 0, 0);
        if (lod) {
            const half = surface(width / 2, height / 2), geo = surface(width / 2, height / 2);
            const color = half.createImageData(width / 2, height / 2), codes = geo.createImageData(width / 2, height / 2);
            downsampleMajorityWithChannels(body, width, color.data, width / 2, height / 2, cell, packed, codes.data);
            half.putImageData(color, 0, 0);
            geo.putImageData(codes, 0, 0);
            bakeSpriteOutline(half, width / 2, height / 2, cell / 2, LOD_OUTLINE_ALPHA);
            return { source: markImmutable(half.canvas), geometry: markImmutable(geo.canvas), emission: null, key, x, y };
        }
        const geo = surface(width, height);
        geo.putImageData(new ImageData(packed, width, height), 0, 0);
        bakeSpriteOutline(ctx, width, height, cell);
        let light = emission || null;
        if (emission && (cropped || isSovereign)) {
            const lit = slice(emission, y - channelY, width, height, x);
            if (isSovereign) {
                const image = lit.getImageData(0, 0, width, height);
                applySovereignEmissive(image.data);
                lit.putImageData(image, 0, 0);
            }
            light = markImmutable(lit.canvas);
        }
        return { source: markImmutable(ctx.canvas), geometry: markImmutable(geo.canvas), key, x, y, emission: light };
    });
}

// The livery leaves an iris or a brow in its authored slate, which is also a
// robe swatch: drop its LUT code, or the palette row would paint it ivory.
function applySovereignBody(body, width, packed) {
    const authored = new Uint8ClampedArray(body);
    applySovereignLivery(body, width);
    for (let i = 0; i < body.length; i += 4) {
        const code = (packed[i + 2] >> 1) & 63;
        if (code && code < 32 && body[i] === authored[i] && body[i + 1] === authored[i + 1] && body[i + 2] === authored[i + 2]) {
            packed[i + 2] &= ~126;
        }
    }
}

export function recolorCellBytes(data, packed, row, day, material = null, model = null) {
    for (let i = 0; i < data.length; i += 4) {
        const alpha = data[i+3];
        const rim = alpha > 102 && alpha < 153 && Math.max(data[i],data[i+1],data[i+2]) <= 40;
        const code = packed ? (packed[i+2] >> 1) & 63 : alpha < 16 || rim ? 0 :
            material ? material[i+1] & 63 : colorCode(model, data[i], data[i+1], data[i+2]);
        if (code && code < 32) {
            const j = code * 4;
            data[i] = row[j];
            data[i+1] = row[j+1];
            data[i+2] = row[j+2];
        } else if (code >= 32 && code <= 34 && row[143]) {
            for (let c = 0; c < 3; c++) data[i+c] = Math.min(255, Math.max(0, data[i+c] + row[140+c] - row[code*4+c]));
        }
        if (day && rim) data[i+3] = DAY_RIM_ALPHA;
    }
}

function canvasBodyCell(sheet, cell, identity, day = true) {
    const {sx, sy, sw, sh} = cell;
    const key = [sheet.key, identity.key, sx, sy, sw, sh, day].join('|');
    return CANVAS_CELL_CACHE.get(key, sw*sh, () => {
        const image = sheet.source.getContext('2d').getImageData(sx, sy, sw, sh);
        const packed = sheet.geometry.getContext('2d').getImageData(sx, sy, sw, sh).data;
        const row = new Uint8Array(256);
        writePaletteRow(row, identity);
        recolorCellBytes(image.data, packed, row, day);
        const ctx = surface(sw, sh);
        ctx.putImageData(image, 0, 0);
        return markImmutable(ctx.canvas);
    });
}

// Canvas and Dashboard read one active cell, including when the optional
// material sidecar has not arrived. Source generations invalidate lazy loads.
export function canvasPoseCell(assets, identity, source, cell, strip = null, scrub = null) {
    const model = identity.model;
    if (!source) return null;
    const material = strip ? strip.channels?.material : assets.getSidecar?.(model, 'material');
    const { sx, sy, sw, sh } = cell;
    const size = source.width / DIRECTIONS.length;
    const key = [sourceGeneration(source), sourceGeneration(material), identity.key, sx, sy, sw, sh, !!scrub].join('|');
    return CANVAS_CELL_CACHE.get(key, sw*sh, () => {
        const ctx = surface(sw, sh);
        // Outline the whole cell before clipping a sitter at the seat line.
        const raw = sh < size ? surface(size, size) : ctx;
        raw.drawImage(source, sx, sy, size, size, 0, 0, size, size);
        if (scrub) scrub(raw, size, size, sx, sy, size);
        let fallbackCodes = null;
        const livery = identity.sovereign || identity.envoy;
        if (livery) {
            const rawImg = raw.getImageData(0, 0, size, size);
            if (!material && identity.trim) {
                fallbackCodes = new Uint8ClampedArray(sw * sh * 4);
                for (let py = 0; py < sh; py++) {
                    for (let px = 0; px < sw; px++) {
                        const p = (py * size + px) * 4;
                        if (rawImg.data[p + 3] < 16) continue;
                        const code = colorCode(model, rawImg.data[p], rawImg.data[p + 1], rawImg.data[p + 2]);
                        if (code >= 32 && code <= 34) fallbackCodes[(py * sw + px) * 4 + 1] = code;
                    }
                }
            }
            if (identity.sovereign) applySovereignLivery(rawImg.data, size);
            else applyEnvoyLivery(rawImg.data);
            raw.putImageData(rawImg, 0, 0);
        }
        bakeSpriteOutline(raw, size, size, size);
        if (raw !== ctx) ctx.drawImage(raw.canvas, 0, 0);
        let codes = fallbackCodes;
        if (material && (!livery || identity.trim)) {
            const m = surface(sw,sh);
            m.drawImage(material,sx,sy,sw,sh,0,0,sw,sh);
            codes = m.getImageData(0,0,sw,sh).data;
        }
        const image = ctx.getImageData(0,0,sw,sh);
        if (livery && !identity.trim) {
            const data = image.data;
            for (let i = 0; i < data.length; i += 4) {
                const alpha = data[i + 3];
                if (alpha > 102 && alpha < 153 && Math.max(data[i], data[i + 1], data[i + 2]) <= 40) {
                    data[i + 3] = DAY_RIM_ALPHA;
                }
            }
        } else {
            const row = new Uint8Array(256);
            writePaletteRow(row, identity);
            recolorCellBytes(image.data, null, row, true, codes, model);
        }
        ctx.putImageData(image, 0, 0);
        return markImmutable(ctx.canvas);
    });
}

// The padded input leaves room for the side rim and two contact-shadow rows.
export function outlineHat(data, w, h, rimAlpha = OUTLINE_ALPHA) {
    const bottoms = new Int16Array(w).fill(-1);
    const opaque = new Uint8Array(w*h);
    for (let i = 0; i < opaque.length; i++) if (data[4*i+3] >= 16) {
        opaque[i] = 1;
        bottoms[i%w] = Math.floor(i/w);
    }
    const bounds = overlayOpaqueBounds(data, w, h);
    if (!bounds) return;
    // The stamp has a transparent padded perimeter. Four-way reachability
    // keeps the visor, wreath and other enclosed openings clear.
    const exterior = new Uint8Array(w*h);
    const queue = [];
    function visit(i) {
        if (!opaque[i] && !exterior[i]) {
            exterior[i] = 1;
            queue.push(i);
        }
    }
    for (let x = 0; x < w; x++) { visit(x); visit((h-1)*w+x); }
    for (let y = 1; y < h-1; y++) { visit(y*w); visit(y*w+w-1); }
    for (let next = 0; next < queue.length; next++) {
        const i = queue[next];
        if (i % w) visit(i-1);
        if (i % w < w-1) visit(i+1);
        if (i >= w) visit(i-w);
        if (i+w < exterior.length) visit(i+w);
    }
    const inset = Math.floor((bounds.right-bounds.left+1)*0.15);
    for (let x = 0; x < w; x++) {
        const bottom = bottoms[x];
        const side = Math.max(bottoms[x-1] ?? -1, bottoms[x+1] ?? -1);
        for (let y = 0; y < h; y++) {
            const i = y*w+x;
            if (!exterior[i]) continue;
            if (bottom >= 0 && x >= bounds.left+inset && x <= bounds.right-inset && y > bottom && y <= bottom+2) {
                data.set([0,0,0,56], 4*i);
            } else if (y <= (bottom < 0 ? side : bottom) && (opaque[i+w] || opaque[i-w] || (x && opaque[i-1]) || (x+1 < w && opaque[i+1]))) {
                data.set([28,20,16,rimAlpha], 4*i);
            }
        }
    }
}

// LampSilhouette samples alpha >= 0.3. Thresholding each attachment first
// makes their union exactly the threshold of max(body, hat, weapons).
function lampCoverage(image, width, height, x = 0, y = 0) {
    let soft = false;
    for (let i = 3; i < image.data.length; i += 4) {
        if (image.data[i] > 0 && image.data[i] < 77) {
            image.data[i] = 0;
            soft = true;
        }
    }
    if (!soft) return null;
    const ctx = surface(width, height);
    ctx.putImageData(image, -x, -y);
    return markImmutable(ctx.canvas);
}

export function headLayer(compositor, model, accessory, palette, group, frame, dir, scale = 1, day = false) {
    if (!accessory || !compositor.accessoryImage) return null;
    const direction = DIRECTIONS[dir];
    const apex = anchors.models[model]?.headApex[group]?.[direction]?.[frame];
    if (!apex) return null;
    const back = ['n','ne','nw'].includes(direction);
    const stamp = compositor.accessoryImage(accessory, palette, back);
    if (!stamp) return null;
    const key = [stamp.key, scale, day].join('|');
    const w = Math.ceil(stamp.image.width * scale), h = Math.ceil(stamp.height * scale);
    const width = w + 2, height = h + 3;
    const source = HAT_CACHE.get(key, canvas => width * height * (canvas.__cvLampCoverage ? 2 : 1), () => {
        const ctx = surface(width, height);
        if (scale === 0.5) {
            const raw = surface(w * 2, h * 2);
            raw.drawImage(stamp.image, 0, 0, stamp.image.width, stamp.height, 0, 0, stamp.image.width, stamp.height);
            const dst = ctx.createImageData(w, h);
            downsampleMajorityWithChannels(raw.getImageData(0, 0, w * 2, h * 2).data, w * 2, dst.data, w, h, Math.max(w, h) * 2);
            ctx.putImageData(dst, 1, 1);
        } else ctx.drawImage(stamp.image, 0, 0, stamp.image.width, stamp.height, 1, 1, w, h);
        const pixels = ctx.getImageData(0, 0, width, height);
        outlineHat(pixels.data, width, height, day ? DAY_RIM_ALPHA : scale === 1 ? OUTLINE_ALPHA : LOD_OUTLINE_ALPHA);
        ctx.putImageData(pixels, 0, 0);
        // Include the rim and skip transparent padding. Measure once per stamp.
        let top = 0;
        while (top < width * height && !pixels.data[top * 4 + 3]) top++;
        ctx.canvas.__cvHatTop = Math.floor(top / width);
        if (!day) ctx.canvas.__cvLampCoverage = lampCoverage(pixels, width, height);
        return markImmutable(ctx.canvas);
    });
    const size = DEFAULT_CELL * scale;
    let x = Math.round((apex[0] - stamp.anchor[0]) * scale) - 1;
    let y = Math.round((apex[1] + 1 + Number(back) - stamp.anchor[1]) * scale) - 1;
    if (STRIP_HEAD_MATCHED.has(model) && stamp.bounds) {
        x = Math.min(Math.max(x, -1 - Math.floor(stamp.bounds.left * scale)), size - 2 - Math.floor(stamp.bounds.right * scale));
        y = Math.max(y, -1 - Math.floor(stamp.bounds.top * scale));
    }
    const sx = Math.max(0, -x), sy = Math.max(0, -y);
    const sw = Math.min(width - sx, size - Math.max(0, x));
    const sh = Math.min(height - sy, size - Math.max(0, y));
    const opaqueTop = Math.max(0, y + source.__cvHatTop);
    return sw > 0 && sh > 0 ? { source, key, sx, sy, sw, sh, x: Math.max(0, x), y: Math.max(0, y), opaqueTop } : null;
}

function halfWeaponStamp(full, wrist, key) {
    if (!full) return null;
    // Retain the measured wrist as the pixel-grid origin during the LOD vote.
    const [wx, wy] = wrist || [0, 0];
    const left = Math.floor((full.x - wx) / 2);
    const top = Math.floor((full.y - wy) / 2);
    const w = Math.ceil((full.x - wx + full.source.width) / 2) - left;
    const h = Math.ceil((full.y - wy + full.source.height) / 2) - top;
    const raw = surface(2 * w, 2 * h);
    raw.drawImage(full.source, full.x - wx - 2 * left, full.y - wy - 2 * top);
    const ctx = surface(w, h);
    const dst = ctx.createImageData(w, h);
    const pixels = raw.getImageData(0, 0, 2 * w, 2 * h).data;
    downsampleMajorityWithChannels(pixels, 2 * w, dst.data, w, h, 2 * Math.max(w, h));
    ctx.putImageData(dst, 0, 0);
    ctx.canvas.__cvLampCoverage = lampCoverage(dst, w, h);
    return { source: markImmutable(ctx.canvas), key, x: Math.round(wx / 2) + left, y: Math.round(wy / 2) + top };
}

export function equipmentLayer(sprite, identity, geometry, layer) {
    const equipment = sprite._runtimeCodexEquipment(identity);
    if (!equipment) return null;
    const model = identity.spriteId;
    const { cell, poseGroup, poseFrame, drawScale } = geometry;
    const image = sprite._equipmentAssetId && sprite.assets?.get?.(sprite._equipmentAssetId);
    const key = [model, equipment, sprite.assets?.assetVersion, sourceGeneration(image),
        sprite.direction, cell.sx, cell.sy, poseGroup, poseFrame, drawScale, layer].join('|');
    const stampPixels = stamp => stamp ? (stamp.source.__cvLampCoverage ? 2 : 1) * stamp.source.width * stamp.source.height : 0;
    return GEAR_CACHE.get(key, stampPixels, () => {
        if (drawScale === 0.5) {
            const full = equipmentLayer(sprite, identity, { ...geometry, drawScale: 1 }, layer);
            const pose = poseGroup ? { group: poseGroup, frame: poseFrame } : headPose(cell);
            const wrist = wristAnchor(model, pose.group, DIRECTIONS[sprite.direction], pose.frame);
            return halfWeaponStamp(full, wrist, key);
        }
        const pad = Math.ceil(32 * drawScale);
        const size = Math.ceil(DEFAULT_CELL * drawScale) + 2 * pad;
        const ctx = surface(size, size);
        sprite._drawCodexEquipment(ctx, identity, { ...geometry, dx: pad, dy: pad }, layer);
        const pixels = ctx.getImageData(0, 0, size, size);
        const bounds = overlayOpaqueBounds(pixels.data, size, size);
        if (!bounds) return null;
        const width = bounds.right - bounds.left + 1;
        const height = bounds.bottom - bounds.top + 1;
        const cropped = slice(ctx.canvas, bounds.top, width, height, bounds.left);
        cropped.canvas.__cvLampCoverage = lampCoverage(pixels, width, height, bounds.left, bounds.top);
        return { source: markImmutable(cropped.canvas), key, x: bounds.left - pad, y: bounds.top - pad };
    });
}

export function layerRecord(body, stamp, name, g) {
    if (!stamp) return null;
    const {source} = stamp;
    return { id: body.id+'-'+name, stableKey: body.stableKey, textureKey: name+'|'+stamp.key,
        source, sx: stamp.sx || 0, sy: stamp.sy || 0, sw: stamp.sw || source.width, sh: stamp.sh || source.height,
        width: stamp.sw || source.width, height: stamp.sh || source.height,
        x: g.dx+stamp.x, y: g.dy+stamp.y, alpha: body.alpha, material: body.material,
        elevation: body.elevation, shadeExempt: body.shadeExempt, sharedLayer: true };
}

// One depth slot per agent, in paint order; the Canvas body pass
// (AgentSprite._drawAtScreenPosition) strikes the same marks in this order.
// Layer 5 rides the front gear (the carried artifact in the trailing hand,
// the workflow ribbon at the shoulder); layer 6 stands on the ground beside
// the feet (seat front, queue candle, set-down lantern, tankard, and the
// lead's Report Cairn, Spec 04 §2.4 depth).
export const LAYER_ORDER = Object.freeze([
    ['seatBack', 0], ['weaponBack', 1], ['body', 2], ['hat', 3], ['frost', 4], ['snow', 4],
    ['weaponFront', 5], ['artifact', 5], ['ribbon', 5],
    ['seatFront', 6], ['candle', 6], ['lantern', 6], ['tankard', 6], ['cairn', 6],
].map(entry => Object.freeze(entry)));

export function agentLayerRecords(sources) {
    const records = [];
    for (const [name, layer] of LAYER_ORDER) {
        const entry = sources[name];
        if (!entry) continue;
        if (Array.isArray(entry)) {
            for (const record of entry) {
                if (!record) continue;
                record.layer = layer;
                records.push(record);
            }
        } else {
            entry.layer = layer;
            records.push(entry);
        }
    }
    return records;
}

export function headPose(cell, group, first = 0) {
    const row = Math.floor(cell.sy / DEFAULT_CELL);
    return { group: group || (row < WALK_FRAMES ? 'walk' : 'idle'), frame: group ? row-first : row < WALK_FRAMES ? row : row-WALK_FRAMES };
}

export function layerCacheStats() {
    return {
        canvasCellBytes: CANVAS_CELL_CACHE.pixels * 4,
        canvasCells: CANVAS_CELL_CACHE.entries.size,
        modelSheetBytes: MODEL_SHEET_CACHES.reduce((sum, store) => sum + store.pixels * 4, 0),
        modelBaseBytes: (MODEL_BASE_CACHE.pixels + MODEL_TILE_CACHE.pixels) * 4,
        layerCacheBytes: [MODEL_BASE_CACHE, MODEL_TILE_CACHE, MODEL_GROUP_STRIP_CACHE, MODEL_LOD_CACHE, CANVAS_CELL_CACHE, HAT_CACHE, GEAR_CACHE]
            .reduce((sum, store) => sum + store.pixels * 4, 0),
        activeCellModels: activeCellModels.size,
        sheetPressureActive: frameEpoch <= sheetPressureUntil,
    };
}

export function clearLayerCaches() {
    activeCellModels.clear();
    sheetPressureUntil = -1;
    lastLodBakeEpoch = -1;
    for (const store of [MODEL_BASE_CACHE, MODEL_TILE_CACHE, MODEL_GROUP_STRIP_CACHE, MODEL_LOD_CACHE, CANVAS_CELL_CACHE, HAT_CACHE, GEAR_CACHE]) {
        store.entries.clear();
        store.pixels = 0;
    }
}

export function avatarIdleCell(compositor, model, palette, variant, accessory, teamTrim, { envoy = false, sovereign = false } = {}) {
    const source = compositor.assets.get(model);
    if (!source?.width) return null;
    const size = source.width / DIRECTIONS.length;
    const identity = paletteIdentity(model, variant, teamTrim, compositor.assets.palettes?.[palette]?.trim, { envoy, sovereign });
    const body = canvasPoseCell(compositor.assets, identity, source, { sx: 0, sy: WALK_FRAMES*size, sw: size, sh: size });
    const hat = headLayer(compositor, model, accessory, palette, 'idle', 0, 0, 1, true);
    return bodyWithHead(body, hat);
}

export function bodyWithHead(body, hat) {
    if (!hat) return body;
    const key = [sourceGeneration(body), hat.key, hat.x, hat.y].join('|');
    return CANVAS_CELL_CACHE.get(key, body.width*body.height, () => {
        const ctx = surface(body.width, body.height);
        ctx.drawImage(body,0,0);
        ctx.drawImage(hat.source, hat.sx, hat.sy, hat.sw, hat.sh, hat.x, hat.y, hat.sw, hat.sh);
        return markImmutable(ctx.canvas);
    });
}

// Canvas bodies at night: the cell repainted so the frame grade over the
// finished 2D frame leaves the costume its own hue (`bodyNightPreimage`), as
// the resident scene pass does. The colour memo lasts one grade key.
const nightColors = { key: '', map: new Map() };
export function nightBodyCell(source, bodyNight, { sx, sy, sw, sh } = { sx: 0, sy: 0, sw: source.width, sh: source.height }) {
    const key = ['night', sourceGeneration(source), sx, sy, sw, sh, bodyNight.key].join('|');
    return CANVAS_CELL_CACHE.get(key, sw * sh, () => {
        if (nightColors.key !== bodyNight.key) {
            nightColors.key = bodyNight.key;
            nightColors.map.clear();
        }
        const ctx = slice(source, sy, sw, sh, sx);
        const image = ctx.getImageData(0, 0, sw, sh);
        const { data } = image;
        for (let i = 0; i < data.length; i += 4) {
            if (!data[i + 3]) continue;
            const packed = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
            let rgb = nightColors.map.get(packed);
            if (!rgb) {
                rgb = bodyNightPreimage([data[i] / 255, data[i + 1] / 255, data[i + 2] / 255], bodyNight).map(c => Math.round(c * 255));
                nightColors.map.set(packed, rgb);
            }
            data.set(rgb, i);
        }
        ctx.putImageData(image, 0, 0);
        return markImmutable(ctx.canvas);
    });
}

// Palette overflow keeps the current frame's admitted rows intact. Recode
// geometry to the legacy strength byte once for the CPU-resolved cell.
export function canvasOverflowRecord(record) {
    const { sx, sy, sw, sh, materialSource, emissiveSource, textureKey, paletteIdentity } = record;
    const sheet = { source: record.source, geometry: materialSource, key: textureKey };
    record.source = canvasBodyCell(sheet, record, paletteIdentity, false);
    const key = [textureKey, 'overflow', sx, sy, sw, sh].join('|');
    const channels = MODEL_TILE_CACHE.get(key, sw * sh * (emissiveSource ? 2 : 1), () => {
        const ctx = slice(materialSource, sy, sw, sh, sx);
        const image = ctx.getImageData(0, 0, sw, sh);
        for (let i = 2; i < image.data.length; i += 4) image.data[i] = (image.data[i] & 1) * 255;
        ctx.putImageData(image, 0, 0);
        return { materialSource: markImmutable(ctx.canvas), emissiveSource: emissiveSource && markImmutable(slice(emissiveSource, sy, sw, sh, sx).canvas) };
    });
    Object.assign(record, channels, { sx: 0, sy: 0, sourceWidth: sw, sourceHeight: sh,
        textureKey: key + '|' + paletteIdentity.key, sidecarKey: key });
}
