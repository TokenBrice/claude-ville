#!/usr/bin/env node
// Deterministic post-processor and canvas-prep baker for Nano Banana 3 assets.
//
// Nano Banana 3 outputs high-res 1024x1024 RGBA PNGs (often on an exact 4x,
// 8x, or 16x macro-pixel grid when the target divides 1024). Raw outputs carry
// diffusion softness (tens of thousands of colours and 1-10% semi-alpha fringe)
// and never pass `npm run art:gate` directly. This baker turns them into crisp,
// 1x1-lattice, palette-locked ClaudeVille assets:
//
//   --mode=sprite        Unzoom -> binary alpha -> ART_RAMPS quantize -> ink
//   --mode=overlay       Verify (0,0) registration against --base, diff-extract
//                        connected dressing/edit components onto byte-exact base
//   --mode=portrait      Unzoom/fit to 64x64 RPG bust, snap to character sheet
//                        palette (0 new colours), bottom-align cleanly
//   --mode=action-strip  Slice 2x2 or 1x4 character strip into 92x92 cells,
//                        lock feet to idle row 6, quantize to sheet palette
//   --prepare-canvas     Pad & integer-upscale a base sprite or character cell
//                        onto a pixel-locked 1024x1024 canvas for NB3 input
//
// Usage examples:
//   node scripts/sprites/finish-nb3.mjs --mode=sprite --in=raw.png --out=out.png --palette=building --outline
//   node scripts/sprites/finish-nb3.mjs --mode=overlay --in=raw.png --base=base.png --pad-y=12 --out=layer.png
//   node scripts/sprites/finish-nb3.mjs --mode=portrait --in=raw.png --character=agent.claude.fable --out=portrait.png
//   node scripts/sprites/finish-nb3.mjs --mode=action-strip --in=raw.png --character=agent.claude.opus --dir=e --out=stage.png
//   node scripts/sprites/finish-nb3.mjs --prepare-canvas=edit --in=base.png --out=canvas_4x.png

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { apertureCutContains } from '../../claudeville/src/presentation/character-mode/BuildingApertureModel.js';
import {
    ARCHIVE_CUTAWAY_PROFILE,
    COMMAND_CUTAWAY_PROFILE,
    HARBOR_CUTAWAY_PROFILE,
    MINE_CUTAWAY_PROFILE,
    WATCHTOWER_CUTAWAY_PROFILE,
} from '../../claudeville/src/presentation/character-mode/BuildingCutaways.js';
import { isCanopyPixel } from '../../claudeville/src/presentation/character-mode/FoliageRenderer.js';
import { measureGrainDensity } from './art-analyze.mjs';
import { hexToRgb, luminance, rgbKey, rgbToHsv, rgbToOklab } from './lib/color.mjs';
import { blankPng, clonePng, readPng, writePngWithParents } from './lib/png.mjs';
import { spritesRoot } from './manifest-utils.mjs';

const INK_RGB = Object.freeze([6, 4, 2]);
const CHARACTER_CELL = 92;
const CHARACTER_IDLE_ROW = 6;
const DIRECTION_INDEX = Object.freeze({
    s: 0,
    south: 0,
    se: 1,
    'south-east': 1,
    e: 2,
    east: 2,
    ne: 3,
    'north-east': 3,
    n: 4,
    north: 4,
    nw: 5,
    'north-west': 5,
    w: 6,
    west: 6,
    sw: 7,
    'south-west': 7,
});

const CUTAWAY_PROFILES_BY_BUILDING = Object.freeze({
    command: COMMAND_CUTAWAY_PROFILE,
    archive: ARCHIVE_CUTAWAY_PROFILE,
    harbor: HARBOR_CUTAWAY_PROFILE,
    watchtower: WATCHTOWER_CUTAWAY_PROFILE,
    mine: MINE_CUTAWAY_PROFILE,
});

const UI_CHROME_HEXES = Object.freeze([
    '#060402', '#0b0908', '#15100d', '#1c1510', '#241911', '#2a1f16',
    '#351f19', '#372f17', '#381e2f', '#3a291c', '#4a3524', '#5a4330',
    '#6e533a', '#8a6949', '#b8893f', '#d4984e', '#ebb754', '#fae174',
    '#eadfc8', '#c9a04a', '#a4463f', '#732a31',
]);

const PALETTE_PRESET_KEYS = Object.freeze({
    building: [
        'ashlar', 'stone', 'roofSlate', 'domeSlate', 'slate', 'timber',
        'clothCrimson', 'clothOchre', 'sand', 'plaza', 'plazaCool',
        'trimGold', 'foliage', 'emissive',
    ],
    prop: [
        'ashlar', 'stone', 'roofSlate', 'slate', 'timber', 'clothCrimson',
        'clothOchre', 'sand', 'plaza', 'trimGold', 'foliage', 'dirt', 'cliff', 'emissive',
    ],
    vegetation: ['foliage', 'foliageDeep', 'foliageSun', 'timber', 'dirt', 'stone'],
    'vegetation-leafy': ['foliage', 'foliageDeep', 'foliageSun', 'timber', 'dirt'],
    'vegetation-birch': ['foliageSun', 'foliage', 'ashlar', 'timber'],
    'vegetation-pine': ['foliageDeep', 'foliage', 'timber'],
    'vegetation-pine-snow': ['foliageDeep', 'foliage', 'timber', 'snow'],
    'vegetation-bare': ['timber', 'ashlar', 'stone'],
    fauna: ['timber', 'dirt', 'sand', 'plaza', 'ashlar', 'stone', 'clothCrimson', 'clothOchre'],
    cutaway: Object.keys(ART_RAMPS),
    medallion: [
        'ashlar', 'stone', 'roofSlate', 'domeSlate', 'slate', 'timber',
        'clothCrimson', 'clothOchre', 'sand', 'plaza', 'trimGold',
        'foliage', 'deepWater', 'shallowWater', 'emissive',
    ],
    'all-ramps': Object.keys(ART_RAMPS),
});

let cachedTavernGrain = null;
function tavernGrainDensity() {
    if (cachedTavernGrain !== null) return cachedTavernGrain;
    const p = join(spritesRoot, 'buildings', 'building.tavern', 'base.png');
    if (!existsSync(p)) return null;
    cachedTavernGrain = measureGrainDensity(readPng(p)).densityPer32x32;
    return cachedTavernGrain;
}

export function alphaBounds(png, alphaThreshold = 128) {
    const { width: w, height: h, data } = png;
    let minX = w;
    let maxX = -1;
    let minY = h;
    let maxY = -1;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            if (data[(y * w + x) * 4 + 3] >= alphaThreshold) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
        }
    }
    if (maxX < 0) return null;
    return { minX, maxX, minY, maxY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

export function isTierAColor(r, g, b) {
    const lum = luminance(r, g, b);
    const { s, v } = rgbToHsv(r, g, b);
    return lum > 0.70 || (s > 0.65 && v >= 0.50);
}

/**
 * Estimate the integer macro-pixel pitch `k` and phase `(ox, oy)` of an
 * upscaled pixel-art image using edge autocorrelation and intra-block L1 error.
 */
export function detectPixelGrid(png, {
    minScale = 2,
    maxScale = 20,
    forceScale = null,
    forcePhase = null,
    alphaThreshold = 128,
} = {}) {
    const { width: w, height: h, data } = png;
    const bb = alphaBounds(png, alphaThreshold);
    if (!bb) return { scale: forceScale || 1, ox: 0, oy: 0, rCol: 0, rRow: 0, meanCorr: 0, avgDev: 0 };

    const colE = new Float64Array(w);
    const rowE = new Float64Array(h);
    for (let y = bb.minY; y < bb.maxY; y++) {
        for (let x = bb.minX; x < bb.maxX; x++) {
            const i = (y * w + x) * 4;
            const ir = i + 4;
            const id = i + w * 4;
            if (data[i + 3] >= alphaThreshold && data[ir + 3] >= alphaThreshold) {
                colE[x] += Math.abs(data[i] - data[ir])
                    + Math.abs(data[i + 1] - data[ir + 1])
                    + Math.abs(data[i + 2] - data[ir + 2]);
            }
            if (data[i + 3] >= alphaThreshold && data[id + 3] >= alphaThreshold) {
                rowE[y] += Math.abs(data[i] - data[id])
                    + Math.abs(data[i + 1] - data[id + 1])
                    + Math.abs(data[i + 2] - data[id + 2]);
            }
        }
    }

    const autocorr = (arr, start, end, lag) => {
        let s = 0;
        let norm = 0;
        for (let i = start; i <= end; i++) norm += arr[i] * arr[i];
        if (!norm) return 0;
        for (let i = start; i <= end - lag; i++) s += arr[i] * arr[i + lag];
        return s / norm;
    };

    let chosen;
    if (Number.isInteger(forceScale) && forceScale >= 1) {
        const rCol = forceScale >= 2 ? autocorr(colE, bb.minX, bb.maxX, forceScale) : 1;
        const rRow = forceScale >= 2 ? autocorr(rowE, bb.minY, bb.maxY, forceScale) : 1;
        chosen = { k: forceScale, rCol, rRow, mean: (rCol + rRow) / 2 };
    } else {
        const lags = [];
        const hi = Math.min(maxScale, Math.floor(Math.min(bb.width, bb.height) / 3));
        for (let k = minScale; k <= hi; k++) {
            const rCol = autocorr(colE, bb.minX, bb.maxX, k);
            const rRow = autocorr(rowE, bb.minY, bb.maxY, k);
            lags.push({ k, rCol, rRow, mean: (rCol + rRow) / 2 });
        }
        chosen = lags[0] || { k: 1, rCol: 1, rRow: 1, mean: 1 };
        for (const item of lags) {
            if (item.mean > chosen.mean + 0.03) chosen = item;
        }
        // Prefer fundamental divisor when it carries >= 85% of the harmonic score.
        for (const item of lags) {
            if (item.k < chosen.k && chosen.k % item.k === 0 && item.mean >= chosen.mean * 0.85) {
                chosen = item;
                break;
            }
        }
    }

    const k = chosen.k;
    if (k <= 1) {
        return { scale: 1, ox: 0, oy: 0, rCol: 1, rRow: 1, meanCorr: 1, avgDev: 0 };
    }

    const phaseCandidates = [];
    if (Array.isArray(forcePhase) && forcePhase.length === 2) {
        phaseCandidates.push([((forcePhase[0] % k) + k) % k, ((forcePhase[1] % k) + k) % k]);
    } else {
        for (let oy = 0; oy < k; oy++) {
            for (let ox = 0; ox < k; ox++) phaseCandidates.push([ox, oy]);
        }
    }

    let bestPhase = { ox: 0, oy: 0, avgDev: Infinity };
    const nCell = k * k;
    // Subsample cells when k is large so phase search stays fast even on 1024px canvases.
    const cellStride = k >= 8 ? 2 : 1;
    const step = k * cellStride;
    for (const [ox, oy] of phaseCandidates) {
        let varSum = 0;
        let cnt = 0;
        for (let y = oy; y + k - 1 < h; y += step) {
            for (let x = ox; x + k - 1 < w; x += step) {
                let mr = 0;
                let mg = 0;
                let mb = 0;
                let ma = 0;
                for (let dy = 0; dy < k; dy++) {
                    for (let dx = 0; dx < k; dx++) {
                        const i = ((y + dy) * w + (x + dx)) * 4;
                        mr += data[i];
                        mg += data[i + 1];
                        mb += data[i + 2];
                        ma += data[i + 3];
                    }
                }
                ma /= nCell;
                if (ma < 10) continue;
                mr /= nCell;
                mg /= nCell;
                mb /= nCell;
                for (let dy = 0; dy < k; dy++) {
                    for (let dx = 0; dx < k; dx++) {
                        const i = ((y + dy) * w + (x + dx)) * 4;
                        varSum += Math.abs(data[i] - mr)
                            + Math.abs(data[i + 1] - mg)
                            + Math.abs(data[i + 2] - mb)
                            + Math.abs(data[i + 3] - ma);
                    }
                }
                cnt++;
            }
        }
        const avgDev = cnt ? varSum / (cnt * nCell) : Infinity;
        if (avgDev < bestPhase.avgDev) bestPhase = { ox, oy, avgDev };
    }

    return {
        scale: k,
        ox: bestPhase.ox,
        oy: bestPhase.oy,
        rCol: +chosen.rCol.toFixed(4),
        rRow: +chosen.rRow.toFixed(4),
        meanCorr: +chosen.mean.toFixed(4),
        avgDev: Number.isFinite(bestPhase.avgDev) ? +bestPhase.avgDev.toFixed(2) : 0,
    };
}

/**
 * Downscale an upscaled pixel-art PNG by integer factor `scale` using the
 * interior core of each macro-pixel block to avoid 1-px diffusion seam bleed.
 */
export function unzoomPng(png, { scale, ox = 0, oy = 0, alphaThreshold = 128 } = {}) {
    if (!Number.isInteger(scale) || scale < 1) {
        throw new RangeError(`scale must be a positive integer (got ${scale})`);
    }
    if (scale === 1 && ox === 0 && oy === 0) {
        const copy = clonePng(png);
        for (let i = 0; i < copy.data.length; i += 4) {
            if (copy.data[i + 3] >= alphaThreshold) copy.data[i + 3] = 255;
            else copy.data[i] = copy.data[i + 1] = copy.data[i + 2] = copy.data[i + 3] = 0;
        }
        return copy;
    }

    const { width: w, height: h, data } = png;
    const gw = Math.floor((w - ox) / scale);
    const gh = Math.floor((h - oy) / scale);
    const out = blankPng(gw, gh);
    const margin = scale >= 4 ? Math.max(1, Math.floor(scale / 4)) : 0;
    const lo = margin;
    const hi = scale - 1 - margin;
    const span = (hi - lo + 1) * (hi - lo + 1);

    for (let gy = 0; gy < gh; gy++) {
        for (let gx = 0; gx < gw; gx++) {
            let r = 0;
            let g = 0;
            let b = 0;
            let a = 0;
            let opq = 0;
            for (let dy = lo; dy <= hi; dy++) {
                for (let dx = lo; dx <= hi; dx++) {
                    const i = ((oy + gy * scale + dy) * w + (ox + gx * scale + dx)) * 4;
                    const pa = data[i + 3];
                    a += pa;
                    if (pa >= alphaThreshold) {
                        r += data[i];
                        g += data[i + 1];
                        b += data[i + 2];
                        opq++;
                    }
                }
            }
            if (a / span >= alphaThreshold && opq > 0) {
                const o = (gy * gw + gx) * 4;
                out.data[o] = Math.round(r / opq);
                out.data[o + 1] = Math.round(g / opq);
                out.data[o + 2] = Math.round(b / opq);
                out.data[o + 3] = 255;
            }
        }
    }
    return out;
}

/**
 * Sample a PNG on a possibly fractional pitch grid `(pitchX, pitchY)` from
 * `(originX, originY)` into `targetWidth x targetHeight` with binary alpha.
 */
export function resampleGrid(png, {
    targetWidth,
    targetHeight,
    originX = 0,
    originY = 0,
    pitchX,
    pitchY = pitchX,
    alphaThreshold = 128,
} = {}) {
    const out = blankPng(targetWidth, targetHeight);
    const { width: w, height: h, data } = png;
    for (let y = 0; y < targetHeight; y++) {
        const sy = Math.round(originY + (y + 0.5) * pitchY);
        if (sy < 0 || sy >= h) continue;
        for (let x = 0; x < targetWidth; x++) {
            const sx = Math.round(originX + (x + 0.5) * pitchX);
            if (sx < 0 || sx >= w) continue;
            const si = (sy * w + sx) * 4;
            if (data[si + 3] < alphaThreshold) continue;
            const di = (y * targetWidth + x) * 4;
            out.data[di] = data[si];
            out.data[di + 1] = data[si + 1];
            out.data[di + 2] = data[si + 2];
            out.data[di + 3] = 255;
        }
    }
    return out;
}

export function paletteFromHexList(hexes) {
    const seen = new Set();
    const list = [];
    for (const hex of hexes) {
        const rgb = hexToRgb(hex);
        const key = rgbKey(rgb[0], rgb[1], rgb[2]);
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({
            rgb,
            lab: rgbToOklab(rgb[0], rgb[1], rgb[2]),
            tierA: isTierAColor(rgb[0], rgb[1], rgb[2]),
        });
    }
    return list;
}

export function paletteFromPng(png, { alphaThreshold = 128, excludeTierA = false } = {}) {
    const seen = new Set();
    const list = [];
    const { data } = png;
    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < alphaThreshold) continue;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const key = rgbKey(r, g, b);
        if (seen.has(key)) continue;
        seen.add(key);
        const tierA = isTierAColor(r, g, b);
        if (excludeTierA && tierA) continue;
        list.push({ rgb: [r, g, b], lab: rgbToOklab(r, g, b), tierA });
    }
    return list;
}

export function resolvePalette(spec) {
    if (!spec || spec === 'none') return null;
    if (Array.isArray(spec)) return spec;
    if (typeof spec === 'string' && spec.startsWith('character:')) {
        const id = spec.slice('character:'.length).trim();
        const sheetPath = join(spritesRoot, 'characters', id, 'sheet.png');
        if (!existsSync(sheetPath)) throw new Error(`Character sheet not found for palette: ${sheetPath}`);
        return paletteFromPng(readPng(sheetPath));
    }
    if (spec === 'ui-chrome') {
        return paletteFromHexList(UI_CHROME_HEXES);
    }
    if (typeof spec === 'string' && PALETTE_PRESET_KEYS[spec]) {
        const hexes = ['#060402'];
        for (const key of PALETTE_PRESET_KEYS[spec]) {
            if (Array.isArray(ART_RAMPS[key])) hexes.push(...ART_RAMPS[key]);
        }
        return paletteFromHexList(hexes);
    }
    if (typeof spec === 'string' && existsSync(spec)) {
        return paletteFromPng(readPng(spec));
    }
    throw new Error(
        `Unknown palette spec "${spec}" (use ${[...Object.keys(PALETTE_PRESET_KEYS), 'ui-chrome'].join(', ')}, character:<id>, or a PNG path)`,
    );
}

function nearestPaletteColor(lab, palette) {
    let best = palette[0];
    let bestD = Infinity;
    for (let i = 0; i < palette.length; i++) {
        const c = palette[i];
        const dl = lab[0] - c.lab[0];
        const da = lab[1] - c.lab[1];
        const db = lab[2] - c.lab[2];
        const d = dl * dl + da * da + db * db;
        if (d < bestD) {
            bestD = d;
            best = c;
        }
    }
    return { color: best, deltaE: Math.sqrt(bestD) };
}

/**
 * Snap every opaque pixel to the nearest OKLab colour in `palette`.
 * Optionally clamps Tier-A pixel share to `maxTierAShare` by remapping the
 * least-bright excess Tier-A pixels onto non-Tier-A palette entries.
 */
export function quantizePng(png, palette, { maxTierAShare = null, offRampThreshold = 0.04 } = {}) {
    if (!palette || palette.length === 0) {
        return { png: clonePng(png), meanDeltaE: 0, offRampShare: 0 };
    }
    const out = blankPng(png.width, png.height);
    const { data } = png;
    const labCache = new Map();
    const lookupLab = (r, g, b) => {
        const k = rgbKey(r, g, b);
        let hit = labCache.get(k);
        if (!hit) {
            hit = rgbToOklab(r, g, b);
            if (labCache.size < 65536) labCache.set(k, hit);
        }
        return hit;
    };

    let vis = 0;
    let dESum = 0;
    let offRamp = 0;
    const tierAPixels = [];

    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 128) continue;
        vis++;
        const lab = lookupLab(data[i], data[i + 1], data[i + 2]);
        const { color, deltaE } = nearestPaletteColor(lab, palette);
        dESum += deltaE;
        if (deltaE > offRampThreshold) offRamp++;
        out.data[i] = color.rgb[0];
        out.data[i + 1] = color.rgb[1];
        out.data[i + 2] = color.rgb[2];
        out.data[i + 3] = 255;
        if (color.tierA) tierAPixels.push({ offset: i, lab });
    }

    if (maxTierAShare !== null && vis > 0) {
        const allowed = Math.floor(vis * maxTierAShare);
        if (tierAPixels.length > allowed) {
            const nonTierA = palette.filter((c) => !c.tierA);
            if (nonTierA.length > 0) {
                // Demote lowest-luminance Tier-A pixels first so brightest highlights stay intact.
                tierAPixels.sort((a, b) => a.lab[0] - b.lab[0]);
                const excess = tierAPixels.length - allowed;
                for (let idx = 0; idx < excess; idx++) {
                    const { offset, lab } = tierAPixels[idx];
                    const { color } = nearestPaletteColor(lab, nonTierA);
                    out.data[offset] = color.rgb[0];
                    out.data[offset + 1] = color.rgb[1];
                    out.data[offset + 2] = color.rgb[2];
                }
            }
        }
    }

    return {
        png: out,
        meanDeltaE: vis ? +(dESum / vis).toFixed(4) : 0,
        offRampShare: vis ? +(offRamp / vis).toFixed(4) : 0,
    };
}

export function cleanIsolatedIslands(png, { minSize = 3, alphaThreshold = 128 } = {}) {
    const out = clonePng(png);
    const { width: w, height: h, data } = out;
    const seen = new Uint8Array(w * h);
    for (let idx = 0; idx < w * h; idx++) {
        if (seen[idx] || data[idx * 4 + 3] < alphaThreshold) continue;
        const stack = [idx];
        const comp = [];
        seen[idx] = 1;
        while (stack.length) {
            const k = stack.pop();
            comp.push(k);
            const x = k % w;
            const y = (k - x) / w;
            for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
                const n = ny * w + nx;
                if (seen[n] || data[n * 4 + 3] < alphaThreshold) continue;
                seen[n] = 1;
                stack.push(n);
            }
        }
        if (comp.length < minSize) {
            for (const k of comp) {
                const i = k * 4;
                data[i] = data[i + 1] = data[i + 2] = data[i + 3] = 0;
            }
        }
    }
    return out;
}

export function applySelectiveInk(png, { ink = INK_RGB, lumaThreshold = 30 } = {}) {
    const out = clonePng(png);
    const { width: w, height: h, data: src } = png;
    const dst = out.data;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            if (src[i + 3] < 128) continue;
            const isExt = x === 0 || y === 0 || x === w - 1 || y === h - 1
                || src[(y * w + x - 1) * 4 + 3] < 128
                || src[(y * w + x + 1) * 4 + 3] < 128
                || src[((y - 1) * w + x) * 4 + 3] < 128
                || src[((y + 1) * w + x) * 4 + 3] < 128;
            if (!isExt) continue;
            const l601 = 0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2];
            if (l601 >= lumaThreshold) {
                dst[i] = ink[0];
                dst[i + 1] = ink[1];
                dst[i + 2] = ink[2];
                dst[i + 3] = 255;
            }
        }
    }
    return out;
}

export function cropPng(png, x0, y0, width, height) {
    const out = blankPng(width, height);
    for (let y = 0; y < height; y++) {
        const sy = y0 + y;
        if (sy < 0 || sy >= png.height) continue;
        for (let x = 0; x < width; x++) {
            const sx = x0 + x;
            if (sx < 0 || sx >= png.width) continue;
            const si = (sy * png.width + sx) * 4;
            const di = (y * width + x) * 4;
            out.data[di] = png.data[si];
            out.data[di + 1] = png.data[si + 1];
            out.data[di + 2] = png.data[si + 2];
            out.data[di + 3] = png.data[si + 3];
        }
    }
    return out;
}

/**
 * Diff-extract surgical additions/edits from an unzoomed edited PNG onto a
 * byte-exact base sprite. Measures `(dx, dy)` registration shift and filters
 * out sub-component outline noise below `minComponentPx`.
 */
export function extractSurgicalOverlay(editedPng, basePng, {
    deltaEThreshold = 0.05,
    minComponentPx = 25,
    maxShift = 2,
    palette = null,
} = {}) {
    if (editedPng.width !== basePng.width || editedPng.height !== basePng.height) {
        throw new Error(
            `Overlay extraction requires matching dimensions (edited=${editedPng.width}x${editedPng.height}, base=${basePng.width}x${basePng.height})`,
        );
    }
    const { width: w, height: h } = basePng;

    let bestShift = null;
    for (let dy = -maxShift; dy <= maxShift; dy++) {
        for (let dx = -maxShift; dx <= maxShift; dx++) {
            let total = 0;
            let close = 0;
            let alphaMismatch = 0;
            for (let y = 0; y < h; y++) {
                const ey = y + dy;
                if (ey < 0 || ey >= h) continue;
                for (let x = 0; x < w; x++) {
                    const ex = x + dx;
                    if (ex < 0 || ex >= w) continue;
                    const bi = (y * w + x) * 4;
                    const ei = (ey * w + ex) * 4;
                    const a1 = basePng.data[bi + 3] >= 128;
                    const a2 = editedPng.data[ei + 3] >= 128;
                    if (!a1 && !a2) continue;
                    total++;
                    if (a1 !== a2) {
                        alphaMismatch++;
                        continue;
                    }
                    const l1 = rgbToOklab(basePng.data[bi], basePng.data[bi + 1], basePng.data[bi + 2]);
                    const l2 = rgbToOklab(editedPng.data[ei], editedPng.data[ei + 1], editedPng.data[ei + 2]);
                    if (Math.hypot(l1[0] - l2[0], l1[1] - l2[1], l1[2] - l2[2]) <= 0.03) close++;
                }
            }
            const score = total ? close / total : 0;
            if (!bestShift || score > bestShift.score) {
                bestShift = { dx, dy, total, close, alphaMismatch, score };
            }
        }
    }

    const diffMask = new Uint8Array(w * h);
    let unchanged = 0;
    let changed = 0;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const idx = y * w + x;
            const i = idx * 4;
            const a1 = basePng.data[i + 3] >= 128;
            const a2 = editedPng.data[i + 3] >= 128;
            if (!a1 && !a2) continue;
            let isDiff = false;
            if (a1 !== a2) {
                isDiff = true;
            } else {
                const l1 = rgbToOklab(basePng.data[i], basePng.data[i + 1], basePng.data[i + 2]);
                const l2 = rgbToOklab(editedPng.data[i], editedPng.data[i + 1], editedPng.data[i + 2]);
                if (Math.hypot(l1[0] - l2[0], l1[1] - l2[1], l1[2] - l2[2]) > deltaEThreshold) isDiff = true;
            }
            if (isDiff) {
                changed++;
                if (a2) diffMask[idx] = 1;
            } else {
                unchanged++;
            }
        }
    }

    const seen = new Uint8Array(w * h);
    let overlayPng = blankPng(w, h);
    const componentSizes = [];
    for (let idx = 0; idx < w * h; idx++) {
        if (!diffMask[idx] || seen[idx]) continue;
        const stack = [idx];
        const comp = [];
        seen[idx] = 1;
        while (stack.length) {
            const k = stack.pop();
            comp.push(k);
            const cx = k % w;
            const cy = (k - cx) / w;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    const nx = cx + dx;
                    const ny = cy + dy;
                    if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
                    const ni = ny * w + nx;
                    if (diffMask[ni] && !seen[ni]) {
                        seen[ni] = 1;
                        stack.push(ni);
                    }
                }
            }
        }
        if (comp.length >= minComponentPx) {
            componentSizes.push(comp.length);
            for (const k of comp) {
                const i = k * 4;
                overlayPng.data[i] = editedPng.data[i];
                overlayPng.data[i + 1] = editedPng.data[i + 1];
                overlayPng.data[i + 2] = editedPng.data[i + 2];
                overlayPng.data[i + 3] = 255;
            }
        }
    }

    if (palette) {
        overlayPng = quantizePng(overlayPng, palette).png;
    }

    const compositePng = clonePng(basePng);
    for (let i = 0; i < w * h * 4; i += 4) {
        if (overlayPng.data[i + 3] >= 128) {
            compositePng.data[i] = overlayPng.data[i];
            compositePng.data[i + 1] = overlayPng.data[i + 1];
            compositePng.data[i + 2] = overlayPng.data[i + 2];
            compositePng.data[i + 3] = 255;
        }
    }

    const totalCompare = unchanged + changed;
    return {
        overlayPng,
        compositePng,
        shift: { dx: bestShift?.dx ?? 0, dy: bestShift?.dy ?? 0 },
        alphaMismatchCount: bestShift?.alphaMismatch ?? 0,
        unchangedShare: totalCompare ? +(unchanged / totalCompare).toFixed(4) : 1,
        changedShare: totalCompare ? +(changed / totalCompare).toFixed(4) : 0,
        componentSizes: componentSizes.sort((a, b) => b - a),
    };
}

/**
 * Finish a Nano Banana 3 RPG bust portrait to an exact square pixel-art canvas
 * (default 64x64 for AvatarCanvas `sheet`, `nicheRoomy`, and `hero` slots).
 */
export function finishPortrait(rawPng, {
    targetSize = 64,
    scale = null,
    phase = null,
    palette = null,
    outline = false,
    maxTierAShare = null,
    bottomAlign = true,
    minIslandSize = 2,
} = {}) {
    const forceScale = scale ?? (rawPng.width === 1024 && rawPng.height === 1024 && targetSize === 64 ? null : null);
    const grid = detectPixelGrid(rawPng, {
        minScale: 2,
        maxScale: Math.min(24, Math.floor(rawPng.width / 32)),
        forceScale,
        forcePhase: phase,
    });

    let working = unzoomPng(rawPng, { scale: grid.scale, ox: grid.ox, oy: grid.oy });

    // If the detected native grid is a clean integer multiple of targetSize
    // (e.g. 128x128 -> 64x64), center-sample down by that integer factor.
    if (working.width > targetSize && working.width === working.height) {
        const bb = alphaBounds(working);
        if (bb) {
            const fitScale = Math.max(bb.width, bb.height) / (targetSize - 2);
            if (fitScale > 1) {
                const pitch = working.width / targetSize;
                working = resampleGrid(working, {
                    targetWidth: targetSize,
                    targetHeight: targetSize,
                    originX: 0,
                    originY: 0,
                    pitchX: pitch,
                    pitchY: pitch,
                });
            }
        }
    }

    working = cleanIsolatedIslands(working, { minSize: minIslandSize });

    // Fit cleanly into targetSize x targetSize (horizontally centered, bust
    // anchored cleanly to the bottom edge if bottomAlign is true).
    const bb = alphaBounds(working);
    let framed = blankPng(targetSize, targetSize);
    if (bb) {
        let fitted = working;
        if (bb.width > targetSize || bb.height > targetSize) {
            const scaleDown = Math.max(bb.width / targetSize, bb.height / targetSize);
            const nw = Math.max(1, Math.min(targetSize, Math.round(bb.width / scaleDown)));
            const nh = Math.max(1, Math.min(targetSize, Math.round(bb.height / scaleDown)));
            fitted = resampleGrid(working, {
                targetWidth: nw,
                targetHeight: nh,
                originX: bb.minX,
                originY: bb.minY,
                pitchX: bb.width / nw,
                pitchY: bb.height / nh,
            });
            const fbb = alphaBounds(fitted) || { minX: 0, maxX: nw - 1, minY: 0, maxY: nh - 1, width: nw, height: nh };
            const dx = Math.floor((targetSize - fbb.width) / 2) - fbb.minX;
            const dy = bottomAlign
                ? targetSize - fbb.maxY - 1
                : Math.floor((targetSize - fbb.height) / 2) - fbb.minY;
            for (let y = fbb.minY; y <= fbb.maxY; y++) {
                for (let x = fbb.minX; x <= fbb.maxX; x++) {
                    const si = (y * fitted.width + x) * 4;
                    if (fitted.data[si + 3] < 128) continue;
                    const tx = x + dx;
                    const ty = y + dy;
                    if (tx < 0 || ty < 0 || tx >= targetSize || ty >= targetSize) continue;
                    const di = (ty * targetSize + tx) * 4;
                    framed.data[di] = fitted.data[si];
                    framed.data[di + 1] = fitted.data[si + 1];
                    framed.data[di + 2] = fitted.data[si + 2];
                    framed.data[di + 3] = 255;
                }
            }
        } else {
            const dx = Math.floor((targetSize - bb.width) / 2) - bb.minX;
            const dy = bottomAlign
                ? targetSize - bb.maxY - 1
                : Math.floor((targetSize - bb.height) / 2) - bb.minY;
            for (let y = bb.minY; y <= bb.maxY; y++) {
                for (let x = bb.minX; x <= bb.maxX; x++) {
                    const si = (y * working.width + x) * 4;
                    if (working.data[si + 3] < 128) continue;
                    const tx = x + dx;
                    const ty = y + dy;
                    if (tx < 0 || ty < 0 || tx >= targetSize || ty >= targetSize) continue;
                    const di = (ty * targetSize + tx) * 4;
                    framed.data[di] = working.data[si];
                    framed.data[di + 1] = working.data[si + 1];
                    framed.data[di + 2] = working.data[si + 2];
                    framed.data[di + 3] = 255;
                }
            }
        }
    }

    let meanDeltaE = 0;
    let offRampShare = 0;
    if (palette) {
        const q = quantizePng(framed, palette, { maxTierAShare });
        framed = q.png;
        meanDeltaE = q.meanDeltaE;
        offRampShare = q.offRampShare;
    }
    if (outline) framed = applySelectiveInk(framed);

    return {
        png: framed,
        grid,
        meanDeltaE,
        offRampShare,
        stats: inspectArtGateMetrics(framed),
    };
}

/**
 * Prepare a pixel-locked 1024x1024 input canvas for Nano Banana 3 editing or
 * 2x2 animation sheet generation.
 */
export function prepareCanvas(srcPng, { mode = 'edit', targetSize = 1024, cellPad = 128 } = {}) {
    if (mode === 'edit') {
        const maxDim = Math.max(srcPng.width, srcPng.height);
        const logicalSize = maxDim <= 256 ? 256 : (maxDim <= 512 ? 512 : maxDim);
        const scale = Math.max(1, Math.floor(targetSize / logicalSize));
        const canvasSize = logicalSize * scale;
        const padX = Math.floor((logicalSize - srcPng.width) / 2);
        const padY = Math.floor((logicalSize - srcPng.height) / 2);
        const out = blankPng(canvasSize, canvasSize);
        for (let y = 0; y < srcPng.height; y++) {
            for (let x = 0; x < srcPng.width; x++) {
                const si = (y * srcPng.width + x) * 4;
                if (srcPng.data[si + 3] < 128) continue;
                for (let dy = 0; dy < scale; dy++) {
                    for (let dx = 0; dx < scale; dx++) {
                        const di = (((y + padY) * scale + dy) * canvasSize + ((x + padX) * scale + dx)) * 4;
                        out.data[di] = srcPng.data[si];
                        out.data[di + 1] = srcPng.data[si + 1];
                        out.data[di + 2] = srcPng.data[si + 2];
                        out.data[di + 3] = 255;
                    }
                }
            }
        }
        return { png: out, scale, logicalSize, padX, padY };
    }

    if (mode === 'quad-sheet') {
        const quadPx = Math.floor(targetSize / 2);
        const scale = Math.floor(quadPx / cellPad);
        if (scale < 1) throw new RangeError(`cellPad=${cellPad} exceeds half of targetSize=${targetSize}`);
        const padX = Math.floor((cellPad - srcPng.width) / 2);
        const padY = Math.floor((cellPad - srcPng.height) / 2);
        const out = blankPng(quadPx * 2, quadPx * 2);
        for (let y = 0; y < srcPng.height; y++) {
            for (let x = 0; x < srcPng.width; x++) {
                const si = (y * srcPng.width + x) * 4;
                if (srcPng.data[si + 3] < 128) continue;
                for (let dy = 0; dy < scale; dy++) {
                    for (let dx = 0; dx < scale; dx++) {
                        const di = (((y + padY) * scale + dy) * out.width + ((x + padX) * scale + dx)) * 4;
                        out.data[di] = srcPng.data[si];
                        out.data[di + 1] = srcPng.data[si + 1];
                        out.data[di + 2] = srcPng.data[si + 2];
                        out.data[di + 3] = 255;
                    }
                }
            }
        }
        return { png: out, scale, cellPad, padX, padY };
    }

    throw new Error(`Unknown prepare-canvas mode "${mode}" (use edit or quad-sheet)`);
}

function footMetrics(png, alphaThreshold = 128) {
    const bb = alphaBounds(png, alphaThreshold);
    if (!bb) return null;
    let sumX = 0;
    let cnt = 0;
    for (let y = Math.max(bb.minY, bb.maxY - 2); y <= bb.maxY; y++) {
        for (let x = bb.minX; x <= bb.maxX; x++) {
            if (png.data[(y * png.width + x) * 4 + 3] >= alphaThreshold) {
                sumX += x;
                cnt++;
            }
        }
    }
    return { ...bb, footY: bb.maxY, footCX: cnt ? sumX / cnt : (bb.minX + bb.maxX) / 2 };
}

/**
 * Slice a 2x2 (or cols x rows) Nano Banana 3 character animation sheet into
 * 92x92 ClaudeVille cells aligned to `refCellPng`'s exact foot baseline.
 */
export function extractActionStripFrames(sheetPng, refCellPng, {
    cols = 2,
    rows = 2,
    cellSize = CHARACTER_CELL,
    palette = null,
    prePaddedCell = null,
    maxTierAShare = null,
} = {}) {
    const quadW = Math.floor(sheetPng.width / cols);
    const quadH = Math.floor(sheetPng.height / rows);
    const refFoot = footMetrics(refCellPng);
    if (!refFoot) throw new Error('Reference character cell is empty');

    const rawQuads = [];
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            rawQuads.push(cropPng(sheetPng, c * quadW, r * quadH, quadW, quadH));
        }
    }

    let pitch;
    let originX;
    let originY;

    if (Number.isInteger(prePaddedCell) && prePaddedCell >= cellSize && quadW % prePaddedCell === 0) {
        pitch = quadW / prePaddedCell;
        const padX = Math.floor((prePaddedCell - cellSize) / 2);
        const padY = Math.floor((prePaddedCell - cellSize) / 2);
        originX = padX * pitch;
        originY = padY * pitch;
    } else {
        const f0 = footMetrics(rawQuads[0]);
        if (!f0) throw new Error('First quadrant of action sheet is empty');
        pitch = f0.height / refFoot.height;
        const baseOX = f0.footCX - (refFoot.footCX + 0.5) * pitch;
        const baseOY = f0.footY - (refFoot.footY + 0.5) * pitch;
        // Refine sub-cell alignment on the lower body against refCellPng.
        let best = { odx: 0, ody: 0, score: -1 };
        const lowerStart = Math.max(0, Math.floor((refFoot.minY + refFoot.maxY) / 2));
        for (let ody = -6; ody <= 6; ody++) {
            for (let odx = -8; odx <= 8; odx++) {
                let tot = 0;
                let mat = 0;
                for (let y = lowerStart; y <= refFoot.footY; y++) {
                    const sy = Math.round(baseOY + ody + (y + 0.5) * pitch);
                    for (let x = refFoot.minX; x <= refFoot.maxX; x++) {
                        const sx = Math.round(baseOX + odx + (x + 0.5) * pitch);
                        const ri = (y * cellSize + x) * 4;
                        const a1 = refCellPng.data[ri + 3] >= 128;
                        const a2 = sx >= 0 && sx < quadW && sy >= 0 && sy < quadH
                            && rawQuads[0].data[(sy * quadW + sx) * 4 + 3] >= 128;
                        if (!a1 && !a2) continue;
                        tot++;
                        if (a1 && a2) {
                            const si = (sy * quadW + sx) * 4;
                            const l1 = rgbToOklab(refCellPng.data[ri], refCellPng.data[ri + 1], refCellPng.data[ri + 2]);
                            const l2 = rgbToOklab(rawQuads[0].data[si], rawQuads[0].data[si + 1], rawQuads[0].data[si + 2]);
                            if (Math.hypot(l1[0] - l2[0], l1[1] - l2[1], l1[2] - l2[2]) <= 0.14) mat++;
                        }
                    }
                }
                const score = tot ? mat / tot : 0;
                if (score > best.score) best = { odx, ody, score };
            }
        }
        originX = baseOX + best.odx;
        originY = baseOY + best.ody;
    }

    const frames = [];
    const metrics = [];
    const lowerStart = Math.max(0, Math.floor((refFoot.minY + refFoot.maxY) / 2));

    for (let idx = 0; idx < rawQuads.length; idx++) {
        let cell = resampleGrid(rawQuads[idx], {
            targetWidth: cellSize,
            targetHeight: cellSize,
            originX,
            originY,
            pitchX: pitch,
            pitchY: pitch,
        });
        cell = cleanIsolatedIslands(cell, { minSize: 2 });
        if (palette) cell = quantizePng(cell, palette, { maxTierAShare }).png;

        const fm = footMetrics(cell);
        let lowerTot = 0;
        let lowerSil = 0;
        for (let y = lowerStart; y <= refFoot.footY; y++) {
            for (let x = 0; x < cellSize; x++) {
                const ri = (y * cellSize + x) * 4;
                const a1 = refCellPng.data[ri + 3] >= 128;
                const a2 = cell.data[ri + 3] >= 128;
                if (!a1 && !a2) continue;
                lowerTot++;
                if (a1 && a2) lowerSil++;
            }
        }
        frames.push(cell);
        metrics.push({
            frame: idx,
            footY: fm ? fm.footY : null,
            dy: fm ? fm.footY - refFoot.footY : null,
            dx: fm ? +(fm.footCX - refFoot.footCX).toFixed(2) : null,
            lowerSilhouetteIoU: lowerTot ? +(lowerSil / lowerTot).toFixed(4) : 0,
        });
    }

    return { frames, metrics, pitch: +pitch.toFixed(4), originX: +originX.toFixed(2), originY: +originY.toFixed(2) };
}

export function extractCharacterCell(sheetPng, direction, row = CHARACTER_IDLE_ROW, cellSize = CHARACTER_CELL) {
    const col = DIRECTION_INDEX[String(direction || 's').toLowerCase()];
    if (col === undefined) throw new Error(`Unknown character direction "${direction}"`);
    return cropPng(sheetPng, col * cellSize, row * cellSize, cellSize, cellSize);
}

/**
 * Parse a cutaway spec either from a named building (`command`, `archive`,
 * `harbor`, `watchtower`, `mine`) or an explicit `"x0,x1,top,bottom,slope"`
 * string / `{ x0, x1, top, bottom, slope }` object.
 */
export function resolveCutawaySpec(spec) {
    if (!spec) throw new Error('Cutaway spec is required (--building=<name> or --cut=x0,x1,top,bottom,slope)');
    if (typeof spec === 'object') {
        const { x0, x1, top, bottom, slope } = spec;
        if (![x0, x1, top, bottom, slope].every(Number.isFinite)) {
            throw new RangeError('Cutaway spec requires finite x0, x1, top, bottom, slope');
        }
        return { x0, x1, top, bottom, slope };
    }
    const key = String(spec).trim().toLowerCase().replace(/^building\./, '');
    if (CUTAWAY_PROFILES_BY_BUILDING[key]) {
        return { ...CUTAWAY_PROFILES_BY_BUILDING[key].cut };
    }
    const parts = String(spec).split(',').map(Number);
    if (parts.length !== 5 || !parts.every(Number.isFinite)) {
        throw new Error(`Invalid cutaway spec "${spec}" (use command|archive|harbor|watchtower|mine or x0,x1,top,bottom,slope)`);
    }
    return { x0: parts[0], x1: parts[1], top: parts[2], bottom: parts[3], slope: parts[4] };
}

function buildCutawayMask(cut, basePng) {
    const { width: w, height: h, data } = basePng;
    const mask = new Uint8Array(w * h);
    let count = 0;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const idx = y * w + x;
            if (data[idx * 4 + 3] >= 128 && apertureCutContains(cut, x + 0.5, y + 0.5)) {
                mask[idx] = 1;
                count++;
            }
        }
    }
    return { mask, count };
}

/**
 * Prepare a 1024x1024 pixel-locked edit canvas for a lifted-roof cutaway:
 * upscales `basePng` via `prepareCanvas('edit')` and highlights the exact
 * 1-logical-px border immediately outside `cutawayMask(cut, basePng)` in gold
 * so NB3 paints richly inside the window while keeping surrounding walls intact.
 */
export function prepareCutawayCanvas(basePng, cutSpec, {
    targetSize = 1024,
    guideColor = [235, 183, 84],
    clearInterior = false,
} = {}) {
    const cut = resolveCutawaySpec(cutSpec);
    const prep = prepareCanvas(basePng, { mode: 'edit', targetSize });
    const { mask, count } = buildCutawayMask(cut, basePng);
    const { width: bw, height: bh } = basePng;
    const { png: out, scale, padX, padY } = prep;

    for (let y = 0; y < bh; y++) {
        for (let x = 0; x < bw; x++) {
            const idx = y * bw + x;
            if (clearInterior && mask[idx]) {
                for (let dy = 0; dy < scale; dy++) {
                    for (let dx = 0; dx < scale; dx++) {
                        const di = (((y + padY) * scale + dy) * out.width + ((x + padX) * scale + dx)) * 4;
                        out.data[di] = 28;
                        out.data[di + 1] = 20;
                        out.data[di + 2] = 14;
                        out.data[di + 3] = 255;
                    }
                }
                continue;
            }
            if (mask[idx]) continue;
            const touchesCut = (x > 0 && mask[idx - 1])
                || (x + 1 < bw && mask[idx + 1])
                || (y > 0 && mask[idx - bw])
                || (y + 1 < bh && mask[idx + bw]);
            if (!touchesCut) continue;
            for (let dy = 0; dy < scale; dy++) {
                for (let dx = 0; dx < scale; dx++) {
                    const di = (((y + padY) * scale + dy) * out.width + ((x + padX) * scale + dx)) * 4;
                    out.data[di] = guideColor[0];
                    out.data[di + 1] = guideColor[1];
                    out.data[di + 2] = guideColor[2];
                    out.data[di + 3] = 255;
                }
            }
        }
    }

    return { ...prep, cut, maskCount: count };
}

/**
 * Extract and finish a Nano Banana 3 cutaway interior source strictly inside
 * `cutawayMask(cut, basePng)`, locked to `ART_RAMPS` + `#060402` binary alpha.
 */
export function finishCutaway(rawPng, basePng, cutSpec, {
    scale = null,
    phase = [0, 0],
    padX = null,
    padY = null,
    palette = null,
    maxTierAShare = 0.05,
    minIslandSize = 2,
    fillUnpainted = false,
} = {}) {
    const cut = resolveCutawaySpec(cutSpec);
    const maxDim = Math.max(basePng.width, basePng.height);
    const logicalSize = maxDim <= 256 ? 256 : (maxDim <= 512 ? 512 : maxDim);
    const expectedScale = scale ?? Math.max(1, Math.floor(rawPng.width / logicalSize));
    const expectedPadX = padX ?? Math.floor((logicalSize - basePng.width) / 2);
    const expectedPadY = padY ?? Math.floor((logicalSize - basePng.height) / 2);

    const grid = detectPixelGrid(rawPng, { forceScale: expectedScale, forcePhase: phase });
    let working = unzoomPng(rawPng, { scale: grid.scale, ox: grid.ox, oy: grid.oy });
    if (working.width !== basePng.width || working.height !== basePng.height) {
        working = cropPng(working, expectedPadX, expectedPadY, basePng.width, basePng.height);
    }

    const { mask, count } = buildCutawayMask(cut, basePng);
    const clipped = blankPng(basePng.width, basePng.height);
    let painted = 0;
    for (let y = 0; y < basePng.height; y++) {
        for (let x = 0; x < basePng.width; x++) {
            const idx = y * basePng.width + x;
            if (!mask[idx]) continue;
            const i = idx * 4;
            if (working.data[i + 3] >= 128) {
                clipped.data[i] = working.data[i];
                clipped.data[i + 1] = working.data[i + 1];
                clipped.data[i + 2] = working.data[i + 2];
                clipped.data[i + 3] = 255;
                painted++;
            } else if (fillUnpainted) {
                clipped.data[i] = 42;
                clipped.data[i + 1] = 28;
                clipped.data[i + 2] = 20;
                clipped.data[i + 3] = 255;
                painted++;
            }
        }
    }

    let cleaned = minIslandSize > 1 ? cleanIsolatedIslands(clipped, { minSize: minIslandSize }) : clipped;
    const pal = palette || resolvePalette('cutaway');
    const q = quantizePng(cleaned, pal, { maxTierAShare });
    cleaned = q.png;

    return {
        png: cleaned,
        grid,
        cut,
        maskCount: count,
        paintedCount: painted,
        coveragePct: count ? +(painted / count * 100).toFixed(2) : 0,
        meanDeltaE: q.meanDeltaE,
        offRampShare: q.offRampShare,
        stats: inspectArtGateMetrics(cleaned),
    };
}

/**
 * Finish a Nano Banana 3 tree or vegetation sprite to exact `targetWidth x targetHeight`
 * dimensions: fits cleanly, seats the lowest root pixel flush on `targetHeight - 1`,
 * locks pixels onto species `ART_RAMPS`, applies `#060402` selective ink, optionally
 * locks the lower trunk rows onto a paired leafy sheet (`pairTrunkPng`), and reports
 * canopy/bark classification matching `FoliageRenderer.isCanopyPixel`.
 */
export function finishVegetation(rawPng, {
    targetWidth = null,
    targetHeight = null,
    scale = null,
    phase = null,
    palette = null,
    outline = true,
    maxTierAShare = 0.05,
    minIslandSize = 3,
    pairTrunkPng = null,
    pairTrunkFrac = 0.24,
} = {}) {
    const grid = detectPixelGrid(rawPng, {
        minScale: 2,
        maxScale: Math.min(24, Math.floor(Math.max(rawPng.width, rawPng.height) / 16)),
        forceScale: scale,
        forcePhase: phase,
    });

    let working = unzoomPng(rawPng, { scale: grid.scale, ox: grid.ox, oy: grid.oy });
    working = cleanIsolatedIslands(working, { minSize: minIslandSize });

    const outW = targetWidth || working.width;
    const outH = targetHeight || working.height;
    const bb = alphaBounds(working);
    let framed = blankPng(outW, outH);

    if (bb) {
        let fitted = working;
        const maxFitW = Math.max(1, outW - (outline ? 2 : 0));
        const maxFitH = Math.max(1, outH - (outline ? 1 : 0));
        if (bb.width > maxFitW || bb.height > maxFitH) {
            const factor = Math.max(bb.width / maxFitW, bb.height / maxFitH);
            const nw = Math.max(1, Math.min(outW, Math.round(bb.width / factor)));
            const nh = Math.max(1, Math.min(outH, Math.round(bb.height / factor)));
            fitted = resampleGrid(working, {
                targetWidth: nw,
                targetHeight: nh,
                originX: bb.minX,
                originY: bb.minY,
                pitchX: bb.width / nw,
                pitchY: bb.height / nh,
            });
            fitted = cleanIsolatedIslands(fitted, { minSize: Math.min(2, minIslandSize) });
        }
        const fbb = alphaBounds(fitted);
        if (fbb) {
            // Horizontally center on the lower-root band (bottom 15%) when non-empty
            // so leaning trees stay anchored over their roots rather than canopy centroid.
            let rootMinX = fbb.maxX;
            let rootMaxX = fbb.minX;
            const rootTop = Math.max(fbb.minY, fbb.maxY - Math.max(2, Math.floor(fbb.height * 0.15)));
            for (let y = rootTop; y <= fbb.maxY; y++) {
                for (let x = fbb.minX; x <= fbb.maxX; x++) {
                    if (fitted.data[(y * fitted.width + x) * 4 + 3] >= 128) {
                        if (x < rootMinX) rootMinX = x;
                        if (x > rootMaxX) rootMaxX = x;
                    }
                }
            }
            let dx = rootMaxX >= rootMinX
                ? Math.floor(outW / 2 - (rootMinX + rootMaxX) / 2)
                : Math.floor((outW - fbb.width) / 2) - fbb.minX;
            // Clamp so the full silhouette stays cleanly inside [0, outW - 1].
            const minDx = -fbb.minX;
            const maxDx = (outW - 1) - fbb.maxX;
            if (minDx <= maxDx) dx = Math.max(minDx, Math.min(maxDx, dx));
            const dy = (outH - 1) - fbb.maxY;
            for (let y = fbb.minY; y <= fbb.maxY; y++) {
                for (let x = fbb.minX; x <= fbb.maxX; x++) {
                    const si = (y * fitted.width + x) * 4;
                    if (fitted.data[si + 3] < 128) continue;
                    const tx = x + dx;
                    const ty = y + dy;
                    if (tx < 0 || ty < 0 || tx >= outW || ty >= outH) continue;
                    const di = (ty * outW + tx) * 4;
                    framed.data[di] = fitted.data[si];
                    framed.data[di + 1] = fitted.data[si + 1];
                    framed.data[di + 2] = fitted.data[si + 2];
                    framed.data[di + 3] = 255;
                }
            }
        }
    }

    const pal = palette || resolvePalette('vegetation-leafy');
    const q = quantizePng(framed, pal, { maxTierAShare });
    framed = q.png;

    // Optional byte-exact lower trunk pairing for `.bare` / `.snow` winter twins:
    // clear mismatched bare-trunk pixels in the trunk band first, stamp the leafy
    // twin's non-canopy trunk/roots, and run selective ink AFTER pairing so no
    // double-trunk or un-inked seam survives.
    if (pairTrunkPng && pairTrunkPng.width === outW && pairTrunkPng.height === outH) {
        const trunkTop = Math.floor(outH * (1 - pairTrunkFrac));
        for (let y = trunkTop; y < outH; y++) {
            for (let x = 0; x < outW; x++) {
                const i = (y * outW + x) * 4;
                const refOpaque = pairTrunkPng.data[i + 3] >= 128;
                const refIsCanopy = refOpaque && isCanopyPixel(pairTrunkPng.data, i, y, outH);
                if (refOpaque && !refIsCanopy) {
                    framed.data[i] = pairTrunkPng.data[i];
                    framed.data[i + 1] = pairTrunkPng.data[i + 1];
                    framed.data[i + 2] = pairTrunkPng.data[i + 2];
                    framed.data[i + 3] = 255;
                } else if (!refOpaque) {
                    framed.data[i] = framed.data[i + 1] = framed.data[i + 2] = framed.data[i + 3] = 0;
                }
            }
        }
    }
    if (outline) framed = applySelectiveInk(framed);

    let canopyPx = 0;
    let barkPx = 0;
    for (let y = 0; y < outH; y++) {
        for (let x = 0; x < outW; x++) {
            const i = (y * outW + x) * 4;
            if (framed.data[i + 3] < 128) continue;
            if (isCanopyPixel(framed.data, i, y, outH)) canopyPx++;
            else barkPx++;
        }
    }

    return {
        png: framed,
        grid,
        canopyPx,
        barkPx,
        meanDeltaE: q.meanDeltaE,
        offRampShare: q.offRampShare,
        stats: inspectArtGateMetrics(framed),
    };
}

/**
 * Slice a `cols x rows` Nano Banana 3 fauna sprite sheet into uniform
 * `cellWidth x cellHeight` cells with consistent scale across all frames,
 * row-locked feet, selective `#060402` ink, and Tier-A capped `fauna` ramp.
 */
export function finishFaunaSheet(rawPng, {
    cols = 5,
    rows = 4,
    cellWidth,
    cellHeight,
    palette = null,
    outline = true,
    maxTierAShare = 0.05,
    minIslandSize = 2,
    bottomMargin = 1,
} = {}) {
    if (!Number.isInteger(cellWidth) || !Number.isInteger(cellHeight) || cellWidth <= 0 || cellHeight <= 0) {
        throw new RangeError('finishFaunaSheet requires positive integer cellWidth and cellHeight');
    }
    const rawCells = [];
    const widths = [];
    const heights = [];

    for (let r = 0; r < rows; r++) {
        const y0 = Math.round((r * rawPng.height) / rows);
        const y1 = Math.round(((r + 1) * rawPng.height) / rows);
        for (let c = 0; c < cols; c++) {
            const x0 = Math.round((c * rawPng.width) / cols);
            const x1 = Math.round(((c + 1) * rawPng.width) / cols);
            const cell = cropPng(rawPng, x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
            const bb = alphaBounds(cell);
            rawCells.push({ r, c, cell, bb });
            if (bb) {
                widths.push(bb.width);
                heights.push(bb.height);
            }
        }
    }

    const maxFitW = Math.max(1, cellWidth - (outline ? 2 : 0));
    const maxFitH = Math.max(1, cellHeight - bottomMargin - (outline ? 2 : 0));
    const maxRawW = widths.length ? Math.max(...widths) : Math.floor(rawPng.width / cols);
    const maxRawH = heights.length ? Math.max(...heights) : Math.floor(rawPng.height / rows);
    const sharedPitch = Math.max(maxRawW / maxFitW, maxRawH / maxFitH, 1);

    const out = blankPng(cols * cellWidth, rows * cellHeight);
    const pal = palette || resolvePalette('fauna');
    const cellMetrics = [];

    for (const item of rawCells) {
        let cellOut = blankPng(cellWidth, cellHeight);
        if (item.bb) {
            const tw = Math.max(1, Math.min(cellWidth, Math.round(item.bb.width / sharedPitch)));
            const th = Math.max(1, Math.min(cellHeight - bottomMargin, Math.round(item.bb.height / sharedPitch)));
            let sampled = resampleGrid(item.cell, {
                targetWidth: tw,
                targetHeight: th,
                originX: item.bb.minX,
                originY: item.bb.minY,
                pitchX: item.bb.width / tw,
                pitchY: item.bb.height / th,
            });
            sampled = cleanIsolatedIslands(sampled, { minSize: minIslandSize });
            const sbb = alphaBounds(sampled);
            if (sbb) {
                const dx = Math.floor((cellWidth - sbb.width) / 2) - sbb.minX;
                const dy = (cellHeight - 1 - bottomMargin) - sbb.maxY;
                for (let y = sbb.minY; y <= sbb.maxY; y++) {
                    for (let x = sbb.minX; x <= sbb.maxX; x++) {
                        const si = (y * sampled.width + x) * 4;
                        if (sampled.data[si + 3] < 128) continue;
                        const tx = x + dx;
                        const ty = y + dy;
                        if (tx < 0 || ty < 0 || tx >= cellWidth || ty >= cellHeight) continue;
                        const di = (ty * cellWidth + tx) * 4;
                        cellOut.data[di] = sampled.data[si];
                        cellOut.data[di + 1] = sampled.data[si + 1];
                        cellOut.data[di + 2] = sampled.data[si + 2];
                        cellOut.data[di + 3] = 255;
                    }
                }
            }
            if (pal) cellOut = quantizePng(cellOut, pal, { maxTierAShare }).png;
            if (outline) cellOut = applySelectiveInk(cellOut);
        }

        const fm = footMetrics(cellOut);
        cellMetrics.push({
            row: item.r,
            col: item.c,
            width: fm ? fm.width : 0,
            height: fm ? fm.height : 0,
            footY: fm ? fm.footY : null,
        });

        for (let y = 0; y < cellHeight; y++) {
            const si = y * cellWidth * 4;
            const di = ((item.r * cellHeight + y) * out.width + item.c * cellWidth) * 4;
            cellOut.data.copy(out.data, di, si, si + cellWidth * 4);
        }
    }

    return {
        png: out,
        sharedPitch: +sharedPitch.toFixed(4),
        cellMetrics,
        stats: inspectArtGateMetrics(out),
    };
}

/**
 * Finish a centered pixel-art UI medallion / emblem (Harbor ship crests,
 * provider guild seals, Chronicle milestone medallions).
 */
export function finishMedallion(rawPng, {
    targetSize = 64,
    scale = null,
    phase = null,
    palette = null,
    outline = true,
    maxTierAShare = 0.05,
    bottomAlign = false,
} = {}) {
    return finishPortrait(rawPng, {
        targetSize,
        scale,
        phase,
        palette: palette || resolvePalette('medallion'),
        outline,
        maxTierAShare,
        bottomAlign,
    });
}

/**
 * Finish and validate a square CSS `border-image` 9-slice UI chrome tile.
 * Enforces exact `targetSize x targetSize`, binary alpha, and symmetric outer
 * slice bounds so every frame pixel blits 1:1 on DPR 1.
 */
export function finishNineSlice(rawPng, {
    targetSize = 15,
    slice = 5,
    scale = null,
    phase = null,
    palette = null,
    maxTierAShare = 0.05,
} = {}) {
    if (!Number.isInteger(targetSize) || targetSize < 3 || !Number.isInteger(slice) || slice < 1 || slice * 2 >= targetSize) {
        throw new RangeError(`Invalid 9-slice geometry: size=${targetSize}, slice=${slice}`);
    }
    const grid = detectPixelGrid(rawPng, {
        minScale: 2,
        maxScale: Math.min(64, Math.floor(rawPng.width / targetSize) || 2),
        forceScale: scale,
        forcePhase: phase,
    });
    let working = unzoomPng(rawPng, { scale: grid.scale, ox: grid.ox, oy: grid.oy });
    if (working.width !== targetSize || working.height !== targetSize) {
        working = resampleGrid(working, {
            targetWidth: targetSize,
            targetHeight: targetSize,
            originX: 0,
            originY: 0,
            pitchX: working.width / targetSize,
            pitchY: working.height / targetSize,
        });
    }
    const pal = palette || resolvePalette('ui-chrome');
    const q = quantizePng(working, pal, { maxTierAShare });
    const out = q.png;

    let centerOpaque = 0;
    const centerSpan = targetSize - slice * 2;
    for (let y = slice; y < targetSize - slice; y++) {
        for (let x = slice; x < targetSize - slice; x++) {
            if (out.data[(y * targetSize + x) * 4 + 3] === 255) centerOpaque++;
        }
    }

    let symmetricAlpha = true;
    for (let y = 0; y < targetSize && symmetricAlpha; y++) {
        for (let x = 0; x < targetSize; x++) {
            const a = out.data[(y * targetSize + x) * 4 + 3] === 255;
            const ah = out.data[(y * targetSize + (targetSize - 1 - x)) * 4 + 3] === 255;
            const av = out.data[((targetSize - 1 - y) * targetSize + x) * 4 + 3] === 255;
            if (a !== ah || a !== av) {
                symmetricAlpha = false;
                break;
            }
        }
    }

    return {
        png: out,
        grid,
        slice,
        centerFillPct: +(centerOpaque / (centerSpan * centerSpan) * 100).toFixed(1),
        symmetricAlpha,
        meanDeltaE: q.meanDeltaE,
        offRampShare: q.offRampShare,
        stats: inspectArtGateMetrics(out),
    };
}

/**
 * Finish a Nano Banana 3 panoramic horizon ridge or cloud-bank strip for
 * `SkyRenderer.js`: chroma-keys magenta/sky backdrop, resamples cleanly to
 * `targetWidth x targetHeight`, enforces seamless horizontal tiling across the
 * x=0 / x=w-1 seam, and quantizes opaque pixels to `courses` stepped neutral
 * luminance bands so `SkyRenderer` can re-tone dynamically across all 24h &
 * weather palettes with exact C2 preimage fidelity.
 */
export function finishHorizonBand(rawPng, {
    targetWidth = 512,
    targetHeight = 64,
    courses = 3,
    seamless = true,
    anchorBottom = true,
    wrapCols = null,
    chromaKey = true,
} = {}) {
    if (!Number.isInteger(targetWidth) || targetWidth < 16 || !Number.isInteger(targetHeight) || targetHeight < 8) {
        throw new RangeError(`Invalid horizon-band dimensions: ${targetWidth}x${targetHeight}`);
    }
    if (!Number.isInteger(courses) || courses < 2 || courses > 4) {
        throw new RangeError(`horizon-band courses must be 2, 3, or 4 (got ${courses})`);
    }
    const COURSE_LEVELS = {
        2: [112, 232],
        3: [64, 154, 255],
        4: [48, 112, 184, 255],
    }[courses];

    const keyed = chromaKey ? chromaKeyMagentaHorizon(rawPng) : rawPng;
    const bb = alphaBounds(keyed);
    const out = blankPng(targetWidth, targetHeight);
    if (!bb) {
        return {
            png: out,
            courses,
            seamless,
            seamDiffPx: 0,
            opaquePixels: 0,
            stats: inspectArtGateMetrics(out),
        };
    }

    const srcMinY = anchorBottom ? bb.minY : 0;
    const srcSpanY = anchorBottom ? Math.max(1, bb.maxY - bb.minY + 1) : keyed.height;
    const srcSpanX = keyed.width;
    const luma = new Float32Array(targetWidth * targetHeight);
    const alpha = new Float32Array(targetWidth * targetHeight);

    const sx = srcSpanX / targetWidth;
    const sy = srcSpanY / targetHeight;
    for (let y = 0; y < targetHeight; y++) {
        const y0 = Math.max(0, Math.floor(srcMinY + y * sy));
        const y1 = Math.min(keyed.height - 1, Math.max(y0, Math.ceil(srcMinY + (y + 1) * sy) - 1));
        for (let x = 0; x < targetWidth; x++) {
            const x0 = Math.max(0, Math.floor(x * sx));
            const x1 = Math.min(keyed.width - 1, Math.max(x0, Math.ceil((x + 1) * sx) - 1));
            let sumL = 0;
            let fg = 0;
            let tot = 0;
            for (let ry = y0; ry <= y1; ry++) {
                for (let rx = x0; rx <= x1; rx++) {
                    tot++;
                    const si = (ry * keyed.width + rx) * 4;
                    if (keyed.data[si + 3] < 128) continue;
                    fg++;
                    sumL += (0.2126 * keyed.data[si] + 0.7152 * keyed.data[si + 1] + 0.0722 * keyed.data[si + 2]) / 255;
                }
            }
            const idx = y * targetWidth + x;
            alpha[idx] = tot > 0 ? fg / tot : 0;
            luma[idx] = fg > 0 ? sumL / fg : 0;
        }
    }

    if (seamless) {
        const blendW = Math.min(
            Math.floor(targetWidth / 4),
            Math.max(4, Number.isInteger(wrapCols) ? wrapCols : Math.round(targetWidth / 12)),
        );
        const origA = Float32Array.from(alpha);
        const origL = Float32Array.from(luma);
        for (let y = 0; y < targetHeight; y++) {
            const row = y * targetWidth;
            for (let k = 0; k < blendW; k++) {
                // Smoothly cross-fade left edge [0..blendW-1] with wrapped tail [w-blendW..w-1]
                // without duplicating columns: u goes 0.5 -> 1.0 across blendW.
                const t = 0.5 + 0.5 * Math.sin((((k + 0.5) / blendW) * Math.PI) / 2);
                const leftIdx = row + k;
                const rightIdx = row + (targetWidth - 1 - k);
                const partnerLeft = row + (targetWidth - blendW + k);
                const partnerRight = row + (blendW - 1 - k);

                const aL = origA[leftIdx] * t + origA[partnerLeft] * (1 - t);
                const aR = origA[rightIdx] * t + origA[partnerRight] * (1 - t);
                alpha[leftIdx] = aL;
                alpha[rightIdx] = aR;

                if (aL > 0) {
                    const w1 = origA[leftIdx] * t;
                    const w2 = origA[partnerLeft] * (1 - t);
                    luma[leftIdx] = (w1 + w2) > 0 ? (origL[leftIdx] * w1 + origL[partnerLeft] * w2) / (w1 + w2) : 0;
                }
                if (aR > 0) {
                    const w1 = origA[rightIdx] * t;
                    const w2 = origA[partnerRight] * (1 - t);
                    luma[rightIdx] = (w1 + w2) > 0 ? (origL[rightIdx] * w1 + origL[partnerRight] * w2) / (w1 + w2) : 0;
                }
            }
        }
    }

    const fgLumas = [];
    for (let i = 0; i < alpha.length; i++) {
        if (alpha[i] >= 0.5) fgLumas.push(luma[i]);
    }
    fgLumas.sort((a, b) => a - b);
    const thresholds = [];
    for (let c = 1; c < courses; c++) {
        const q = Math.min(fgLumas.length - 1, Math.floor((c / courses) * fgLumas.length));
        thresholds.push(fgLumas.length ? fgLumas[q] : c / courses);
    }

    let opaquePixels = 0;
    for (let y = 0; y < targetHeight; y++) {
        for (let x = 0; x < targetWidth; x++) {
            const idx = y * targetWidth + x;
            if (alpha[idx] < 0.5) continue;
            opaquePixels++;
            let band = 0;
            while (band < thresholds.length && luma[idx] > thresholds[band]) band++;
            const v = COURSE_LEVELS[band];
            const o = idx * 4;
            out.data[o] = v;
            out.data[o + 1] = v;
            out.data[o + 2] = v;
            out.data[o + 3] = 255;
        }
    }

    // Measure genuine wrap continuity (col w-1 -> col 0) vs interior adjacent columns.
    const colDiff = (xA, xB) => {
        let diff = 0;
        for (let y = 0; y < targetHeight; y++) {
            const aO = (y * targetWidth + xA) * 4;
            const bO = (y * targetWidth + xB) * 4;
            if (out.data[aO + 3] !== out.data[bO + 3] || out.data[aO] !== out.data[bO]) diff++;
        }
        return diff;
    };
    const seamDiffPx = colDiff(targetWidth - 1, 0);
    const interiorDiffs = [];
    for (let x = 0; x < targetWidth - 1; x++) interiorDiffs.push(colDiff(x, x + 1));
    interiorDiffs.sort((a, b) => a - b);
    const interiorP95 = interiorDiffs.length ? interiorDiffs[Math.floor(0.95 * (interiorDiffs.length - 1))] : 0;

    return {
        png: out,
        courses,
        seamless,
        seamDiffPx,
        interiorP95,
        seamSmooth: seamDiffPx <= Math.max(interiorP95 + 2, Math.ceil(targetHeight * 0.15)),
        opaquePixels,
        stats: inspectArtGateMetrics(out),
    };
}

function chromaKeyMagentaHorizon(png) {
    const out = blankPng(png.width, png.height);
    const d = png.data;
    for (let i = 0; i < d.length; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2], a = d[i + 3];
        if (a < 128) continue;
        const rbMin = Math.min(r, b);
        if (rbMin >= 145 && rbMin - g >= 58 && Math.abs(r - b) <= 80) continue;
        if (rbMin >= 90 && rbMin - g >= 42 && g <= 115 && Math.abs(r - b) <= 55) continue;
        out.data[i] = r;
        out.data[i + 1] = g;
        out.data[i + 2] = b;
        out.data[i + 3] = 255;
    }
    return out;
}

export function inspectArtGateMetrics(png) {
    const { width: w, height: h, data } = png;
    const cols = new Set();
    let vis = 0;
    let trans = 0;
    let semi = 0;
    let tierA = 0;
    let border = 0;
    let inked = 0;

    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            const a = data[i + 3];
            if (a === 0) {
                trans++;
                continue;
            }
            vis++;
            if (a < 255) semi++;
            cols.add(rgbKey(data[i], data[i + 1], data[i + 2]));
            if (isTierAColor(data[i], data[i + 1], data[i + 2])) tierA++;
            const isExt = x === 0 || y === 0 || x === w - 1 || y === h - 1
                || data[(y * w + x - 1) * 4 + 3] === 0
                || data[(y * w + x + 1) * 4 + 3] === 0
                || data[((y - 1) * w + x) * 4 + 3] === 0
                || data[((y + 1) * w + x) * 4 + 3] === 0;
            if (isExt) {
                border++;
                const l601 = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
                if (l601 < 35) inked++;
            }
        }
    }

    const grain = measureGrainDensity(png).densityPer32x32;
    const tGrain = tavernGrainDensity();
    return {
        size: `${w}x${h}`,
        transparentBgPct: +(trans / (w * h) * 100).toFixed(1),
        visiblePx: vis,
        uniqueColors: cols.size,
        semiAlphaPct: vis ? +(semi / vis * 100).toFixed(2) : 0,
        tierAPct: vis ? +(tierA / vis * 100).toFixed(2) : 0,
        inkCoveragePct: border ? +(inked / border * 100).toFixed(1) : 0,
        grainRatioVsTavern: grain !== null && tGrain ? +(grain / tGrain).toFixed(3) : null,
    };
}

// ---------------------------------------------------------------------- CLI

function parseArgs(argv) {
    const opts = {
        mode: 'sprite',
        prepareCanvas: null,
        inPath: null,
        outPath: null,
        basePath: null,
        compositePath: null,
        pairTrunkPath: null,
        building: null,
        cut: null,
        character: null,
        dir: 's',
        palette: null,
        scale: null,
        phase: null,
        targetSize: 64,
        width: null,
        height: null,
        cellWidth: null,
        cellHeight: null,
        slice: 5,
        padX: null,
        padY: null,
        cellPad: 128,
        cols: null,
        rows: null,
        prePaddedCell: null,
        deltaE: 0.05,
        minComponent: 25,
        maxTierA: null,
        outline: false,
        crop: false,
        clearInterior: false,
        dryRun: false,
        help: false,
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const nextVal = () => (arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i]);
        if (arg === '--help' || arg === '-h') opts.help = true;
        else if (arg === '--outline') opts.outline = true;
        else if (arg === '--crop') opts.crop = true;
        else if (arg === '--clear-interior') opts.clearInterior = true;
        else if (arg === '--dry-run') opts.dryRun = true;
        else if (arg === '--mode' || arg.startsWith('--mode=')) opts.mode = nextVal();
        else if (arg === '--prepare-canvas' || arg.startsWith('--prepare-canvas=')) opts.prepareCanvas = nextVal();
        else if (arg === '--in' || arg.startsWith('--in=')) opts.inPath = resolve(nextVal());
        else if (arg === '--out' || arg.startsWith('--out=')) opts.outPath = resolve(nextVal());
        else if (arg === '--base' || arg.startsWith('--base=')) opts.basePath = resolve(nextVal());
        else if (arg === '--composite' || arg.startsWith('--composite=')) opts.compositePath = resolve(nextVal());
        else if (arg === '--pair-trunk' || arg.startsWith('--pair-trunk=')) opts.pairTrunkPath = resolve(nextVal());
        else if (arg === '--building' || arg.startsWith('--building=')) opts.building = nextVal();
        else if (arg === '--cut' || arg.startsWith('--cut=')) opts.cut = nextVal();
        else if (arg === '--character' || arg.startsWith('--character=')) opts.character = nextVal();
        else if (arg === '--dir' || arg.startsWith('--dir=')) opts.dir = nextVal();
        else if (arg === '--palette' || arg.startsWith('--palette=')) opts.palette = nextVal();
        else if (arg === '--scale' || arg.startsWith('--scale=')) opts.scale = Number(nextVal());
        else if (arg === '--phase' || arg.startsWith('--phase=')) opts.phase = nextVal().split(',').map(Number);
        else if (arg === '--size' || arg.startsWith('--size=')) opts.targetSize = Number(nextVal());
        else if (arg === '--width' || arg.startsWith('--width=')) opts.width = Number(nextVal());
        else if (arg === '--height' || arg.startsWith('--height=')) opts.height = Number(nextVal());
        else if (arg === '--cell-w' || arg.startsWith('--cell-w=')) opts.cellWidth = Number(nextVal());
        else if (arg === '--cell-h' || arg.startsWith('--cell-h=')) opts.cellHeight = Number(nextVal());
        else if (arg === '--slice' || arg.startsWith('--slice=')) opts.slice = Number(nextVal());
        else if (arg === '--pad-x' || arg.startsWith('--pad-x=')) opts.padX = Number(nextVal());
        else if (arg === '--pad-y' || arg.startsWith('--pad-y=')) opts.padY = Number(nextVal());
        else if (arg === '--cell-pad' || arg.startsWith('--cell-pad=')) opts.cellPad = Number(nextVal());
        else if (arg === '--cols' || arg.startsWith('--cols=')) opts.cols = Number(nextVal());
        else if (arg === '--rows' || arg.startsWith('--rows=')) opts.rows = Number(nextVal());
        else if (arg === '--pre-padded-cell' || arg.startsWith('--pre-padded-cell=')) opts.prePaddedCell = Number(nextVal());
        else if (arg === '--delta-e' || arg.startsWith('--delta-e=')) opts.deltaE = Number(nextVal());
        else if (arg === '--min-component' || arg.startsWith('--min-component=')) opts.minComponent = Number(nextVal());
        else if (arg === '--max-tier-a' || arg.startsWith('--max-tier-a=')) opts.maxTierA = Number(nextVal());
        else if (arg === '--courses' || arg.startsWith('--courses=')) opts.courses = Number(nextVal());
        else if (arg === '--no-seamless') opts.seamless = false;
        else throw new Error(`Unknown option: ${arg}`);
    }
    return opts;
}

function printHelp() {
    console.log(`ClaudeVille Nano Banana 3 post-processor & canvas-prep baker

Usage:
  node scripts/sprites/finish-nb3.mjs --mode=sprite --in=<raw.png> [--out=<out.png>]
      [--palette=building|prop|vegetation|all-ramps|character:<id>|<png>]
      [--scale=<k>] [--phase=<ox,oy>] [--outline] [--crop] [--max-tier-a=<0..1>]

  node scripts/sprites/finish-nb3.mjs --mode=overlay --in=<raw.png> --base=<base.png>
      [--out=<overlay.png>] [--composite=<comp.png>] [--scale=4]
      [--pad-x=<px>] [--pad-y=<px>] [--delta-e=0.05] [--min-component=25] [--palette=building]

  node scripts/sprites/finish-nb3.mjs --mode=portrait --in=<raw.png> [--character=<id>]
      [--out=<portrait.png>] [--size=64] [--scale=<k>] [--max-tier-a=<0..1>] [--outline]

  node scripts/sprites/finish-nb3.mjs --mode=action-strip --in=<sheet.png> --character=<id>
      --dir=<s|se|e|ne|n|nw|w|sw> [--cols=2] [--rows=2] [--pre-padded-cell=128] [--out=<strip.png>]

  node scripts/sprites/finish-nb3.mjs --mode=cutaway --in=<raw.png> --base=<base.png>
      (--building=command|archive|harbor|watchtower|mine | --cut=x0,x1,top,bottom,slope)
      [--out=<source.png>] [--scale=<k>] [--pad-x=<px>] [--pad-y=<px>] [--max-tier-a=0.05]

  node scripts/sprites/finish-nb3.mjs --mode=vegetation --in=<raw.png> --width=<w> --height=<h>
      [--palette=vegetation-leafy|vegetation-birch|vegetation-pine|vegetation-pine-snow|vegetation-bare]
      [--pair-trunk=<leafy.png>] [--outline] [--max-tier-a=0.05] [--out=<out.png>]

  node scripts/sprites/finish-nb3.mjs --mode=fauna-sheet --in=<raw.png> --cols=5 --rows=4
      --cell-w=<w> --cell-h=<h> [--palette=fauna] [--outline] [--max-tier-a=0.05] [--out=<out.png>]

  node scripts/sprites/finish-nb3.mjs --mode=medallion --in=<raw.png> [--size=64]
      [--palette=medallion] [--outline] [--max-tier-a=0.05] [--out=<out.png>]

  node scripts/sprites/finish-nb3.mjs --mode=nine-slice --in=<raw.png> --size=15 --slice=5
      [--palette=ui-chrome] [--out=<out.png>]

  node scripts/sprites/finish-nb3.mjs --mode=horizon-band --in=<raw.png> --width=512 --height=64
      [--courses=3] [--no-seamless] [--out=<out.png>]

  node scripts/sprites/finish-nb3.mjs --prepare-canvas=edit|quad-sheet|cutaway --in=<src.png>
      [--character=<id> --dir=<facing>] [--building=<name>|--cut=<spec>] [--clear-interior]
      --out=<canvas.png> [--cell-pad=128]
`);
}

function runCli(argv = process.argv.slice(2)) {
    const opts = parseArgs(argv);
    if (opts.help) {
        printHelp();
        return 0;
    }

    if (opts.prepareCanvas) {
        if (opts.prepareCanvas === 'cutaway') {
            const cutSpec = opts.cut || opts.building;
            const basePath = opts.inPath || (opts.building
                ? join(spritesRoot, 'buildings', `building.${opts.building.replace(/^building\./, '')}`, 'base.png')
                : null);
            if (!basePath) throw new Error('--in or --building is required for --prepare-canvas=cutaway');
            const src = readPng(basePath);
            const prepared = prepareCutawayCanvas(src, cutSpec, { clearInterior: opts.clearInterior });
            if (!opts.dryRun && opts.outPath) writePngWithParents(opts.outPath, prepared.png);
            console.log('[finish-nb3] prepared cutaway canvas:', {
                size: `${prepared.png.width}x${prepared.png.height}`,
                scale: prepared.scale,
                padX: prepared.padX,
                padY: prepared.padY,
                maskCount: prepared.maskCount,
                out: opts.dryRun ? '(dry-run)' : opts.outPath,
            });
            return 0;
        }
        let src;
        if (opts.character && opts.prepareCanvas === 'quad-sheet') {
            const sheet = readPng(join(spritesRoot, 'characters', opts.character, 'sheet.png'));
            src = extractCharacterCell(sheet, opts.dir);
        } else {
            if (!opts.inPath) throw new Error('--in is required for --prepare-canvas');
            src = readPng(opts.inPath);
        }
        const prepared = prepareCanvas(src, { mode: opts.prepareCanvas, cellPad: opts.cellPad });
        if (!opts.dryRun && opts.outPath) writePngWithParents(opts.outPath, prepared.png);
        console.log('[finish-nb3] prepared canvas:', {
            mode: opts.prepareCanvas,
            size: `${prepared.png.width}x${prepared.png.height}`,
            scale: prepared.scale,
            padX: prepared.padX,
            padY: prepared.padY,
            out: opts.dryRun ? '(dry-run)' : opts.outPath,
        });
        return 0;
    }

    if (!opts.inPath) throw new Error('--in=<raw.png> is required (pass --help for usage)');
    const raw = readPng(opts.inPath);

    if (opts.mode === 'sprite') {
        const grid = detectPixelGrid(raw, { forceScale: opts.scale, forcePhase: opts.phase });
        let out = unzoomPng(raw, { scale: grid.scale, ox: grid.ox, oy: grid.oy });
        out = cleanIsolatedIslands(out, { minSize: 2 });
        const pal = resolvePalette(opts.palette);
        const q = pal ? quantizePng(out, pal, { maxTierAShare: opts.maxTierA }) : { png: out, meanDeltaE: 0, offRampShare: 0 };
        out = q.png;
        if (opts.outline) out = applySelectiveInk(out);
        if (opts.crop) {
            const bb = alphaBounds(out);
            if (bb) out = cropPng(out, bb.minX, bb.minY, bb.width, bb.height);
        }
        if (!opts.dryRun && opts.outPath) writePngWithParents(opts.outPath, out);
        console.log('[finish-nb3] sprite:', {
            grid,
            meanDeltaE: q.meanDeltaE,
            offRampPct: +(q.offRampShare * 100).toFixed(2),
            metrics: inspectArtGateMetrics(out),
            out: opts.dryRun ? '(dry-run)' : opts.outPath,
        });
        return 0;
    }

    if (opts.mode === 'overlay') {
        if (!opts.basePath) throw new Error('--base=<base.png> is required for --mode=overlay');
        const base = readPng(opts.basePath);
        const grid = detectPixelGrid(raw, { forceScale: opts.scale || 4, forcePhase: opts.phase || [0, 0] });
        let edited = unzoomPng(raw, { scale: grid.scale, ox: grid.ox, oy: grid.oy });
        if (edited.width !== base.width || edited.height !== base.height) {
            edited = cropPng(edited, opts.padX ?? 0, opts.padY ?? 0, base.width, base.height);
        }
        const pal = resolvePalette(opts.palette || 'building');
        const res = extractSurgicalOverlay(edited, base, {
            deltaEThreshold: opts.deltaE,
            minComponentPx: opts.minComponent,
            palette: pal,
        });
        if (!opts.dryRun && opts.outPath) writePngWithParents(opts.outPath, res.overlayPng);
        if (!opts.dryRun && opts.compositePath) writePngWithParents(opts.compositePath, res.compositePng);
        console.log('[finish-nb3] overlay:', {
            grid,
            shift: res.shift,
            alphaMismatchCount: res.alphaMismatchCount,
            unchangedPct: +(res.unchangedShare * 100).toFixed(2),
            changedPct: +(res.changedShare * 100).toFixed(2),
            componentSizes: res.componentSizes,
            overlayMetrics: inspectArtGateMetrics(res.overlayPng),
            compositeMetrics: inspectArtGateMetrics(res.compositePng),
            out: opts.dryRun ? '(dry-run)' : opts.outPath,
        });
        return 0;
    }

    if (opts.mode === 'portrait') {
        const palSpec = opts.palette || (opts.character ? `character:${opts.character}` : null);
        const pal = resolvePalette(palSpec);
        const res = finishPortrait(raw, {
            targetSize: opts.targetSize,
            scale: opts.scale,
            phase: opts.phase,
            palette: pal,
            outline: opts.outline,
            maxTierAShare: opts.maxTierA,
        });
        if (!opts.dryRun && opts.outPath) writePngWithParents(opts.outPath, res.png);
        console.log('[finish-nb3] portrait:', {
            character: opts.character,
            grid: res.grid,
            meanDeltaE: res.meanDeltaE,
            offRampPct: +(res.offRampShare * 100).toFixed(2),
            metrics: res.stats,
            out: opts.dryRun ? '(dry-run)' : opts.outPath,
        });
        return 0;
    }

    if (opts.mode === 'action-strip') {
        if (!opts.character) throw new Error('--character=<id> is required for --mode=action-strip');
        const sheet = readPng(join(spritesRoot, 'characters', opts.character, 'sheet.png'));
        const refCell = extractCharacterCell(sheet, opts.dir);
        const pal = resolvePalette(opts.palette || `character:${opts.character}`);
        const res = extractActionStripFrames(raw, refCell, {
            cols: opts.cols ?? 2,
            rows: opts.rows ?? 2,
            palette: pal,
            prePaddedCell: opts.prePaddedCell,
            maxTierAShare: opts.maxTierA,
        });
        // Stack extracted cells vertically into a single-column (92 x 92*N) review/stage strip.
        const stacked = blankPng(CHARACTER_CELL, CHARACTER_CELL * res.frames.length);
        for (let f = 0; f < res.frames.length; f++) {
            const cell = res.frames[f];
            for (let y = 0; y < CHARACTER_CELL; y++) {
                const si = y * CHARACTER_CELL * 4;
                const di = (f * CHARACTER_CELL + y) * CHARACTER_CELL * 4;
                cell.data.copy(stacked.data, di, si, si + CHARACTER_CELL * 4);
            }
        }
        if (!opts.dryRun && opts.outPath) writePngWithParents(opts.outPath, stacked);
        console.log('[finish-nb3] action-strip:', {
            character: opts.character,
            dir: opts.dir,
            pitch: res.pitch,
            frames: res.metrics,
            out: opts.dryRun ? '(dry-run)' : opts.outPath,
        });
        return 0;
    }

    if (opts.mode === 'cutaway') {
        const cutSpec = opts.cut || opts.building;
        const basePath = opts.basePath || (opts.building
            ? join(spritesRoot, 'buildings', `building.${opts.building.replace(/^building\./, '')}`, 'base.png')
            : null);
        if (!basePath) throw new Error('--base or --building is required for --mode=cutaway');
        const base = readPng(basePath);
        const pal = opts.palette ? resolvePalette(opts.palette) : resolvePalette('cutaway');
        const res = finishCutaway(raw, base, cutSpec, {
            scale: opts.scale,
            phase: opts.phase || [0, 0],
            padX: opts.padX,
            padY: opts.padY,
            palette: pal,
            maxTierAShare: opts.maxTierA ?? 0.05,
        });
        if (!opts.dryRun && opts.outPath) writePngWithParents(opts.outPath, res.png);
        console.log('[finish-nb3] cutaway:', {
            grid: res.grid,
            maskCount: res.maskCount,
            paintedCount: res.paintedCount,
            coveragePct: res.coveragePct,
            meanDeltaE: res.meanDeltaE,
            metrics: res.stats,
            out: opts.dryRun ? '(dry-run)' : opts.outPath,
        });
        return 0;
    }

    if (opts.mode === 'vegetation') {
        const pal = resolvePalette(opts.palette || 'vegetation-leafy');
        const pairTrunk = opts.pairTrunkPath ? readPng(opts.pairTrunkPath) : null;
        const res = finishVegetation(raw, {
            targetWidth: opts.width,
            targetHeight: opts.height,
            scale: opts.scale,
            phase: opts.phase,
            palette: pal,
            outline: opts.outline,
            maxTierAShare: opts.maxTierA ?? 0.05,
            pairTrunkPng: pairTrunk,
        });
        if (!opts.dryRun && opts.outPath) writePngWithParents(opts.outPath, res.png);
        console.log('[finish-nb3] vegetation:', {
            grid: res.grid,
            canopyPx: res.canopyPx,
            barkPx: res.barkPx,
            meanDeltaE: res.meanDeltaE,
            metrics: res.stats,
            out: opts.dryRun ? '(dry-run)' : opts.outPath,
        });
        return 0;
    }

    if (opts.mode === 'fauna-sheet') {
        const pal = resolvePalette(opts.palette || 'fauna');
        const res = finishFaunaSheet(raw, {
            cols: opts.cols ?? 5,
            rows: opts.rows ?? 4,
            cellWidth: opts.cellWidth,
            cellHeight: opts.cellHeight,
            palette: pal,
            outline: opts.outline,
            maxTierAShare: opts.maxTierA ?? 0.05,
        });
        if (!opts.dryRun && opts.outPath) writePngWithParents(opts.outPath, res.png);
        console.log('[finish-nb3] fauna-sheet:', {
            sharedPitch: res.sharedPitch,
            cells: res.cellMetrics.length,
            metrics: res.stats,
            out: opts.dryRun ? '(dry-run)' : opts.outPath,
        });
        return 0;
    }

    if (opts.mode === 'medallion') {
        const pal = resolvePalette(opts.palette || 'medallion');
        const res = finishMedallion(raw, {
            targetSize: opts.targetSize,
            scale: opts.scale,
            phase: opts.phase,
            palette: pal,
            outline: opts.outline,
            maxTierAShare: opts.maxTierA ?? 0.05,
        });
        if (!opts.dryRun && opts.outPath) writePngWithParents(opts.outPath, res.png);
        console.log('[finish-nb3] medallion:', {
            grid: res.grid,
            meanDeltaE: res.meanDeltaE,
            metrics: res.stats,
            out: opts.dryRun ? '(dry-run)' : opts.outPath,
        });
        return 0;
    }

    if (opts.mode === 'nine-slice') {
        const pal = resolvePalette(opts.palette || 'ui-chrome');
        const res = finishNineSlice(raw, {
            targetSize: opts.targetSize,
            slice: opts.slice,
            scale: opts.scale,
            phase: opts.phase,
            palette: pal,
            maxTierAShare: opts.maxTierA ?? 0.05,
        });
        if (!opts.dryRun && opts.outPath) writePngWithParents(opts.outPath, res.png);
        console.log('[finish-nb3] nine-slice:', {
            grid: res.grid,
            slice: res.slice,
            centerFillPct: res.centerFillPct,
            metrics: res.stats,
            out: opts.dryRun ? '(dry-run)' : opts.outPath,
        });
        return 0;
    }

    if (opts.mode === 'horizon-band') {
        const res = finishHorizonBand(raw, {
            targetWidth: opts.width || 512,
            targetHeight: opts.height || 64,
            courses: opts.courses || 3,
            seamless: opts.seamless !== false,
        });
        if (!opts.dryRun && opts.outPath) writePngWithParents(opts.outPath, res.png);
        console.log('[finish-nb3] horizon-band:', {
            size: `${res.png.width}x${res.png.height}`,
            courses: res.courses,
            seamless: res.seamless,
            seamDiffPx: res.seamDiffPx,
            opaquePixels: res.opaquePixels,
            metrics: res.stats,
            out: opts.dryRun ? '(dry-run)' : opts.outPath,
        });
        return 0;
    }

    throw new Error(
        `Unknown --mode="${opts.mode}" (use sprite, overlay, portrait, action-strip, cutaway, vegetation, fauna-sheet, medallion, nine-slice, or horizon-band)`,
    );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        process.exitCode = runCli();
    } catch (err) {
        console.error(`[finish-nb3] ${err.message}`);
        process.exitCode = 1;
    }
}
