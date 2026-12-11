#!/usr/bin/env node
// Photometric stereo solver for ClaudeVille WebGPU `surface-v1` relief masters.
//
// Consumes a canonical 1x sprite (`base.png`) plus four Nano Banana 3 cardinal
// clay-relight renders (`--left`, `--right`, `--top`, `--bottom`), aligns each
// render to `base.png`'s exact alpha silhouette, solves albedo-invariant
// directional gradients (gx, gy) and 4-light crevice AO, and emits a compact
// tracked 1x relief master (`<id>.relief.png`) plus optional baked
// `surface-v1` output and an RGB normal-map preview (`--preview-normal`).
//
// Encoding of `<id>.relief.png` (exact `base.png` dimensions, RGBA8):
//   R = round(clamp(gx * 0.5 + 0.5, 0, 1) * 255)   (+X East / right-facing)
//   G = round(clamp(gy * 0.5 + 0.5, 0, 1) * 255)   (+Y screen-down / underside)
//   B = round(clamp(photoAo, 0, 1) * 255)          (0 exposed .. 255 deep crevice)
//   A = 255 where base.png is opaque, 0 where transparent
//
// Zero runtime dependencies — pure deterministic Node.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { encodePng, readPng } from './lib/png.mjs';
import {
    CURVATURE_CLASS,
    OCT_64_NORMALS,
    encodeOctNormalId,
    packSurfaceV1Texel,
    validateSurfaceV1Buffer,
} from './bake-depth-channels.mjs';

const EPSILON = 0.08;
const INK_LUMA_THRESHOLD = 0.13;

function clamp(value, lo, hi) {
    return value < lo ? lo : value > hi ? hi : value;
}

function normalize3(x, y, z) {
    const len = Math.hypot(x, y, z);
    if (!(len > 0)) return [0, 0, 1];
    return [x / len, y / len, z / len];
}

/**
 * Detect whether an RGB pixel matches a flat `#FF00FF` magenta backdrop.
 * Uses a generous chroma-key margin so NB3 clay highlights/shadows (near-grey
 * low saturation) are never mistakenly keyed out.
 */
export function isMagentaBackdropPixel(r, g, b, a = 255) {
    if (a < 128) return true;
    // Strong magenta: high red + blue relative to green, and clearly chromatic.
    const rbMin = Math.min(r, b);
    const rbDiff = Math.abs(r - b);
    const greenGap = rbMin - g;
    if (rbMin >= 145 && greenGap >= 58 && rbDiff <= 80) return true;
    // Slightly darkened fringe near edges (purple-magenta halo).
    if (rbMin >= 90 && greenGap >= 42 && g <= 115 && rbDiff <= 55) return true;
    return false;
}

/**
 * Flood-fill outer magenta background from image borders so any rare interior
 * artifact is preserved, then trim 1px magenta halo fringe.
 */
export function extractForegroundMask(png) {
    const { width, height, data } = png;
    const total = width * height;
    const bg = new Uint8Array(total);
    const queue = new Int32Array(total);
    let head = 0;
    let tail = 0;

    const trySeed = (x, y) => {
        const idx = y * width + x;
        if (bg[idx]) return;
        const o = idx * 4;
        if (!isMagentaBackdropPixel(data[o], data[o + 1], data[o + 2], data[o + 3])) return;
        bg[idx] = 1;
        queue[tail++] = idx;
    };

    for (let x = 0; x < width; x++) {
        trySeed(x, 0);
        trySeed(x, height - 1);
    }
    for (let y = 1; y < height - 1; y++) {
        trySeed(0, y);
        trySeed(width - 1, y);
    }

    while (head < tail) {
        const idx = queue[head++];
        const x = idx % width;
        const y = (idx - x) / width;
        if (x > 0) trySeed(x - 1, y);
        if (x + 1 < width) trySeed(x + 1, y);
        if (y > 0) trySeed(x, y - 1);
        if (y + 1 < height) trySeed(x, y + 1);
    }

    // Also mark any strongly magenta enclosed interior cutouts (e.g. arch gaps).
    const mask = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
        if (bg[i]) continue;
        const o = i * 4;
        if (data[o + 3] < 128) continue;
        const r = data[o], g = data[o + 1], b = data[o + 2];
        const rbMin = Math.min(r, b);
        if (rbMin >= 180 && rbMin - g >= 95 && Math.abs(r - b) <= 65) continue;
        mask[i] = 1;
    }

    return mask;
}

export function maskBounds(mask, width, height) {
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
            if (!mask[row + x]) continue;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
    }
    if (maxX < minX) return null;
    return {
        minX,
        minY,
        maxX,
        maxY,
        width: maxX - minX + 1,
        height: maxY - minY + 1,
    };
}

export function alphaMaskFromPng(png) {
    const { width, height, data } = png;
    const mask = new Uint8Array(width * height);
    for (let i = 0; i < mask.length; i++) {
        mask[i] = data[i * 4 + 3] >= 128 ? 1 : 0;
    }
    return mask;
}

/**
 * Sample a keyed relight PNG into `base.png`'s exact grid by aligning its
 * opaque bounding box onto `baseBox`, then searching small integer shifts
 * `dx, dy in [-searchRadius, searchRadius]` to maximize silhouette IoU.
 */
export function alignRelightToBase(relightPng, baseMask, baseBox, { searchRadius = 3 } = {}) {
    const bw = baseMask.width;
    const bh = baseMask.height;
    const relMask = extractForegroundMask(relightPng);
    const relBox = maskBounds(relMask, relightPng.width, relightPng.height);
    if (!relBox) {
        throw new Error('Relight PNG contains no foreground pixels after chroma-key');
    }

    const sx = relBox.width / baseBox.width;
    const sy = relBox.height / baseBox.height;

    const sampleAtShift = (shiftX, shiftY) => {
        const luma = new Float32Array(bw * bh);
        const valid = new Uint8Array(bw * bh);
        let inter = 0;
        let union = 0;

        const rData = relightPng.data;
        const rw = relightPng.width;
        const rh = relightPng.height;
        const radX = Math.max(0.45, sx * 0.48);
        const radY = Math.max(0.45, sy * 0.48);

        for (let y = 0; y < bh; y++) {
            const ryCenter = relBox.minY + (y - baseBox.minY + 0.5 + shiftY) * sy;
            const ry0 = Math.max(0, Math.floor(ryCenter - radY));
            const ry1 = Math.min(rh - 1, Math.floor(ryCenter + radY - 1e-6));
            for (let x = 0; x < bw; x++) {
                const idx = y * bw + x;
                const inBase = baseMask.data[idx] === 1;
                const rxCenter = relBox.minX + (x - baseBox.minX + 0.5 + shiftX) * sx;
                const rx0 = Math.max(0, Math.floor(rxCenter - radX));
                const rx1 = Math.min(rw - 1, Math.floor(rxCenter + radX - 1e-6));

                let sumL = 0;
                let fgCount = 0;
                let totalCount = 0;
                for (let ry = ry0; ry <= ry1; ry++) {
                    const row = ry * rw;
                    for (let rx = rx0; rx <= rx1; rx++) {
                        totalCount++;
                        const rIdx = row + rx;
                        if (!relMask[rIdx]) continue;
                        const ro = rIdx * 4;
                        // Reject faint residual magenta-tinted edge pixels from averaging.
                        const r = rData[ro], g = rData[ro + 1], b = rData[ro + 2];
                        if (Math.min(r, b) - g > 36) continue;
                        fgCount++;
                        sumL += (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
                    }
                }

                const hasRel = totalCount > 0 && fgCount * 2 >= totalCount;
                if (inBase && hasRel) inter++;
                if (inBase || hasRel) union++;
                if (fgCount > 0) {
                    luma[idx] = sumL / fgCount;
                    valid[idx] = 1;
                }
            }
        }
        return { luma, valid, iou: union > 0 ? inter / union : 0, shiftX, shiftY };
    };

    let best = sampleAtShift(0, 0);
    for (let dy = -searchRadius; dy <= searchRadius; dy++) {
        for (let dx = -searchRadius; dx <= searchRadius; dx++) {
            if (dx === 0 && dy === 0) continue;
            const candidate = sampleAtShift(dx, dy);
            if (candidate.iou > best.iou + 1e-6) {
                best = candidate;
            }
        }
    }

    // Inpaint any base-opaque edge texels missed by slight silhouette rounding.
    const luma = new Float32Array(best.luma);
    const valid = new Uint8Array(best.valid);
    for (let pass = 0; pass < 4; pass++) {
        let filled = 0;
        const nextLuma = new Float32Array(luma);
        const nextValid = new Uint8Array(valid);
        for (let y = 0; y < bh; y++) {
            for (let x = 0; x < bw; x++) {
                const idx = y * bw + x;
                if (!baseMask.data[idx] || valid[idx]) continue;
                let sum = 0;
                let cnt = 0;
                for (let oy = -1; oy <= 1; oy++) {
                    const ny = y + oy;
                    if (ny < 0 || ny >= bh) continue;
                    for (let ox = -1; ox <= 1; ox++) {
                        const nx = x + ox;
                        if (nx < 0 || nx >= bw) continue;
                        const nIdx = ny * bw + nx;
                        if (valid[nIdx]) {
                            sum += luma[nIdx];
                            cnt++;
                        }
                    }
                }
                if (cnt > 0) {
                    nextLuma[idx] = sum / cnt;
                    nextValid[idx] = 1;
                    filled++;
                }
            }
        }
        luma.set(nextLuma);
        valid.set(nextValid);
        if (filled === 0) break;
    }

    return {
        luma,
        valid,
        iou: best.iou,
        shiftX: best.shiftX,
        shiftY: best.shiftY,
        relBox,
    };
}

function percentile(values, p) {
    if (!values.length) return 0;
    const sorted = Float32Array.from(values).sort();
    const idx = clamp(Math.floor(p * (sorted.length - 1)), 0, sorted.length - 1);
    return sorted[idx];
}

/**
 * Solve compact 1x relief master (`R=gx, G=gy, B=photoAo, A=mask`) from four
 * cardinal NB3 relight renders (`left`, `right`, `top`, `bottom`) locked to
 * `basePng`.
 */
export function solvePhotometricRelief({ basePng, leftPng, rightPng, topPng, bottomPng, searchRadius = 3 }) {
    const width = basePng.width;
    const height = basePng.height;
    const rawMask = alphaMaskFromPng(basePng);
    const baseBox = maskBounds(rawMask, width, height);
    if (!baseBox) {
        throw new Error('Base sprite has no opaque pixels');
    }
    const baseMask = { width, height, data: rawMask };

    const dirs = {
        left: alignRelightToBase(leftPng, baseMask, baseBox, { searchRadius }),
        right: alignRelightToBase(rightPng, baseMask, baseBox, { searchRadius }),
        top: alignRelightToBase(topPng, baseMask, baseBox, { searchRadius }),
        bottom: alignRelightToBase(bottomPng, baseMask, baseBox, { searchRadius }),
    };

    // Equalize exposure across the four directions by aligning their 75th-percentile
    // bright-face irradiance so no single slightly darker/brighter render biases gx/gy.
    const refVals = {};
    let refSum = 0;
    for (const [name, dir] of Object.entries(dirs)) {
        const samples = [];
        for (let i = 0; i < rawMask.length; i++) {
            if (rawMask[i] && dir.valid[i]) samples.push(dir.luma[i]);
        }
        const p75 = Math.max(0.12, percentile(samples, 0.75));
        refVals[name] = p75;
        refSum += p75;
    }
    const targetP75 = refSum / 4;
    const gain = {};
    for (const name of Object.keys(dirs)) {
        gain[name] = clamp(targetP75 / refVals[name], 0.5, 2.0);
    }

    const total = width * height;
    const gxArr = new Float32Array(total);
    const gyArr = new Float32Array(total);
    const maxLArr = new Float32Array(total);
    const maxLSamples = [];

    for (let i = 0; i < total; i++) {
        if (!rawMask[i]) continue;
        const lL = clamp(dirs.left.luma[i] * gain.left, 0, 1.5);
        const lR = clamp(dirs.right.luma[i] * gain.right, 0, 1.5);
        const lT = clamp(dirs.top.luma[i] * gain.top, 0, 1.5);
        const lB = clamp(dirs.bottom.luma[i] * gain.bottom, 0, 1.5);

        // Albedo-invariant signed directional gradients in [-1, 1].
        gxArr[i] = clamp((lR - lL) / (lR + lL + EPSILON), -1, 1);
        gyArr[i] = clamp((lB - lT) / (lB + lT + EPSILON), -1, 1);

        // Max irradiance across all 4 lights isolates true multi-directional crevices
        // (dark from every side) from ordinary faces pointing away from one light.
        const maxL = Math.max(lL, lR, lT, lB);
        maxLArr[i] = maxL;
        maxLSamples.push(maxL);
    }

    const p08 = percentile(maxLSamples, 0.08);
    const p88 = Math.max(p08 + 0.15, percentile(maxLSamples, 0.88));

    const reliefData = new Uint8ClampedArray(total * 4);
    for (let i = 0; i < total; i++) {
        if (!rawMask[i]) continue;
        const o = i * 4;
        const exposed = clamp((maxLArr[i] - p08) / (p88 - p08), 0, 1);
        const photoAo = clamp(1 - exposed, 0, 1);
        reliefData[o] = Math.round(clamp(gxArr[i] * 0.5 + 0.5, 0, 1) * 255);
        reliefData[o + 1] = Math.round(clamp(gyArr[i] * 0.5 + 0.5, 0, 1) * 255);
        reliefData[o + 2] = Math.round(photoAo * 255);
        reliefData[o + 3] = 255;
    }

    return {
        relief: { width, height, data: reliefData },
        metrics: {
            iou: {
                left: +dirs.left.iou.toFixed(4),
                right: +dirs.right.iou.toFixed(4),
                top: +dirs.top.iou.toFixed(4),
                bottom: +dirs.bottom.iou.toFixed(4),
            },
            shifts: {
                left: [dirs.left.shiftX, dirs.left.shiftY],
                right: [dirs.right.shiftX, dirs.right.shiftY],
                top: [dirs.top.shiftX, dirs.top.shiftY],
                bottom: [dirs.bottom.shiftX, dirs.bottom.shiftY],
            },
            gain: {
                left: +gain.left.toFixed(3),
                right: +gain.right.toFixed(3),
                top: +gain.top.toFixed(3),
                bottom: +gain.bottom.toFixed(3),
            },
            aoRange: { p08: +p08.toFixed(3), p88: +p88.toFixed(3) },
        },
    };
}

/**
 * Bake `surface-v1` RGBA8 directly for standing scenery/landmark sprites.
 *
 * When a sprite ships an authored `surfaceCode: true` `.occluder.png` (e.g.
 * `prop.quotaTerraceApron`, `prop.quotaPillar`, `prop.villageGate`,
 * `prop.villageWallSeaTower`, `prop.plazaFountain`, `bridge.landmark.farm.ew`),
 * pass `occluder` so `heightPx` reads the exact authored per-pixel height in
 * `occluder.R` (preventing terrace decks / road aprons from inflating depth and
 * occluding actors or pillars standing on them). Otherwise `heightPx` descends
 * to `footY` (defaulting to the lowest opaque row).
 */
export function bakeStandingSurfaceV1({ albedo, relief, footY = null, occluder = null }) {
    const { width, height, data: albedoData } = albedo;
    if (!relief || relief.width !== width || relief.height !== height) {
        throw new Error(`Relief master dimensions mismatch albedo (${width}x${height})`);
    }
    const occData = occluder && occluder.width === width && occluder.height === height ? occluder.data : null;
    const relData = relief.data;
    const total = width * height;
    let resolvedFootY = Number.isFinite(footY) ? footY : 0;
    if (!Number.isFinite(footY)) {
        for (let y = height - 1; y >= 0; y--) {
            let found = false;
            for (let x = 0; x < width; x++) {
                if (albedoData[(y * width + x) * 4 + 3] >= 128) {
                    resolvedFootY = y;
                    found = true;
                    break;
                }
            }
            if (found) break;
        }
    }

    const surfaceData = new Uint8ClampedArray(total * 4);
    const gxBuf = new Float32Array(total);
    const gyBuf = new Float32Array(total);
    for (let i = 0; i < total; i++) {
        const o = i * 4;
        if (albedoData[o + 3] === 0) continue;
        gxBuf[i] = (relData[o] / 255) * 2 - 1;
        gyBuf[i] = (relData[o + 1] / 255) * 2 - 1;
    }

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const p = y * width + x;
            const o = p * 4;
            if (albedoData[o + 3] === 0) continue;

            const maxCh = Math.max(albedoData[o], albedoData[o + 1], albedoData[o + 2]) / 255;
            const isSilhouetteEdge = x === 0 || y === 0 || x + 1 === width || y + 1 === height
                || albedoData[(p - 1) * 4 + 3] === 0 || albedoData[(p + 1) * 4 + 3] === 0
                || albedoData[(p - width) * 4 + 3] === 0 || albedoData[(p + width) * 4 + 3] === 0;
            // True ink outlines (#060402 / #050302) or dark silhouette borders only — never mask
            // interior dark foliage (#121e19) or shadowed rock planes from normal relief.
            const protectInk = maxCh < 0.075 || (isSilhouetteEdge && maxCh < INK_LUMA_THRESHOLD);
            const heightPx = occData && occData[o + 3] > 0
                ? occData[o]
                : Math.max(0, resolvedFootY - y);

            const gx = gxBuf[p];
            const gy = gyBuf[p];
            // Map screen-space photometric gradient into isometric world normal (+X east, +Y south, +Z up).
            const [nx, ny, nz] = normalize3(
                gx * 0.9,
                clamp(0.32 + gy * 0.55, -0.85, 0.95),
                clamp(0.78 - gy * 0.65, 0.15, 1.0),
            );
            const normalId = encodeOctNormalId(nx, ny, nz);

            // Photometric divergence for curvature (tuned for foliage clusters & rock ridges).
            const gxL = x > 0 && albedoData[(p - 1) * 4 + 3] > 0 ? gxBuf[p - 1] : gx;
            const gxR = x + 1 < width && albedoData[(p + 1) * 4 + 3] > 0 ? gxBuf[p + 1] : gx;
            const gyU = y > 0 && albedoData[(p - width) * 4 + 3] > 0 ? gyBuf[p - width] : gy;
            const gyD = y + 1 < height && albedoData[(p + width) * 4 + 3] > 0 ? gyBuf[p + width] : gy;
            const div = (gxR - gxL) * 0.5 + (gyD - gyU) * 0.5;
            let curvature = CURVATURE_CLASS.flat;
            if (div > 0.18) curvature = CURVATURE_CLASS.convex;
            else if (div < -0.18) curvature = protectInk ? CURVATURE_CLASS.crease : CURVATURE_CLASS.concave;

            const photoAo = relData[o + 2] / 255;
            const groundContact = heightPx <= 3 ? 0.18 : 0;
            const ao = clamp(Math.round(clamp(photoAo * 0.85 + groundContact + (protectInk ? 0.1 : 0), 0, 1) * 15), 0, 15);

            const packed = packSurfaceV1Texel({
                heightPx,
                normalId,
                valid: true,
                protectInk,
                curvature,
                ao,
            });
            surfaceData[o] = packed.r;
            surfaceData[o + 1] = packed.g;
            surfaceData[o + 2] = packed.b;
            surfaceData[o + 3] = packed.a;
        }
    }

    const validation = validateSurfaceV1Buffer(surfaceData, albedoData, width, height);
    return { width, height, surfaceData, validation };
}

/**
 * Render a human-inspectable tangent-space-style RGB normal preview PNG
 * (`R=Nx, G=Ny, B=Nz`) + optional side-by-side AO preview from a `surface-v1` buffer.
 */
export function renderSurfacePreviewPng(surfaceData, width, height) {
    const outW = width * 2;
    const out = new Uint8ClampedArray(outW * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const o = (y * width + x) * 4;
            const a = surfaceData[o + 3];
            if (!(a & 128)) continue;
            const normalId = surfaceData[o + 2] & 63;
            const [nx, ny, nz] = OCT_64_NORMALS[normalId];
            const ao = (a & 15) / 15;
            const protectInk = Boolean(a & 64);

            // Left half: RGB normal map.
            const lo = (y * outW + x) * 4;
            out[lo] = Math.round(clamp(nx * 0.5 + 0.5, 0, 1) * 255);
            out[lo + 1] = Math.round(clamp(ny * 0.5 + 0.5, 0, 1) * 255);
            out[lo + 2] = Math.round(clamp(nz * 0.5 + 0.5, 0, 1) * 255);
            out[lo + 3] = 255;

            // Right half: AO & ink protection preview (warm gold tint on protectInk).
            const ro = (y * outW + width + x) * 4;
            const shade = Math.round((1 - ao) * 255);
            out[ro] = protectInk ? Math.round(shade * 0.4) : shade;
            out[ro + 1] = protectInk ? Math.round(shade * 0.35) : shade;
            out[ro + 2] = protectInk ? Math.round(shade * 0.15) : shade;
            out[ro + 3] = 255;
        }
    }
    return { width: outW, height, data: out };
}

function parseArg(argv, flag) {
    const prefix = `${flag}=`;
    const found = argv.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length).trim() : null;
}

async function runCli(argv = process.argv.slice(2)) {
    if (argv.includes('--help') || argv.includes('-h')) {
        console.log([
            'Usage: node scripts/sprites/bake-photometric-surface.mjs [options]',
            '',
            'Solves a tracked 1x photometric relief master (<id>.relief.png) from four',
            'cardinal NB3 clay relights, and optionally bakes surface-v1 + preview PNG.',
            '',
            'Options:',
            '  --base=<path>           Canonical 1x sprite albedo PNG',
            '  --left=<path>           NB3 left-lit clay relight PNG',
            '  --right=<path>          NB3 right-lit clay relight PNG',
            '  --top=<path>            NB3 top-lit clay relight PNG',
            '  --bottom=<path>         NB3 bottom-lit clay relight PNG',
            '  --out-relief=<path>     Output path for compact tracked relief master PNG',
            '  --occluder=<path>       Optional building base.occluder.png',
            '  --material=<path>       Optional building base.material.png',
            '  --out-surface=<path>    Optional output path for baked surface-v1 PNG',
            '  --preview=<path>        Optional side-by-side Normal+AO inspection PNG',
        ].join('\n'));
        return 0;
    }

    const basePath = parseArg(argv, '--base');
    const leftPath = parseArg(argv, '--left');
    const rightPath = parseArg(argv, '--right');
    const topPath = parseArg(argv, '--top');
    const bottomPath = parseArg(argv, '--bottom');
    const outRelief = parseArg(argv, '--out-relief');
    const occluderPath = parseArg(argv, '--occluder');
    const materialPath = parseArg(argv, '--material');
    const outSurface = parseArg(argv, '--out-surface');
    const previewPath = parseArg(argv, '--preview');

    if (!basePath || !leftPath || !rightPath || !topPath || !bottomPath || !outRelief) {
        console.error('[photometric] Required: --base, --left, --right, --top, --bottom, --out-relief');
        return 1;
    }

    const basePng = readPng(basePath);
    const solved = solvePhotometricRelief({
        basePng,
        leftPng: readPng(leftPath),
        rightPng: readPng(rightPath),
        topPng: readPng(topPath),
        bottomPng: readPng(bottomPath),
    });

    mkdirSync(dirname(outRelief), { recursive: true });
    writeFileSync(outRelief, encodePng(solved.relief, { colorType: 6 }));
    console.log(`[photometric] WROTE relief master: ${outRelief}`);
    console.log(`[photometric] metrics: ${JSON.stringify(solved.metrics)}`);

    const minIou = Math.min(...Object.values(solved.metrics.iou));
    if (minIou < 0.82) {
        console.warn(`[photometric] WARNING: minimum silhouette IoU is ${minIou.toFixed(3)} (< 0.82) — inspect relight alignment!`);
    }

    if (outSurface || previewPath) {
        let baked;
        if (occluderPath && existsSync(occluderPath)) {
            const { bakeBuildingSurfaceV1 } = await import('./bake-depth-channels.mjs');
            baked = bakeBuildingSurfaceV1({
                albedo: basePng,
                occluder: readPng(occluderPath),
                material: materialPath && existsSync(materialPath) ? readPng(materialPath) : null,
                relief: solved.relief,
            });
        } else {
            baked = bakeStandingSurfaceV1({ albedo: basePng, relief: solved.relief });
        }
        if (!baked.validation.ok) {
            console.error(`[photometric] INVALID surface-v1: ${baked.validation.errors.join('; ')}`);
            return 1;
        }
        if (outSurface) {
            mkdirSync(dirname(outSurface), { recursive: true });
            writeFileSync(outSurface, encodePng({ width: baked.width, height: baked.height, data: baked.surfaceData }, { colorType: 6 }));
            console.log(`[photometric] WROTE surface-v1: ${outSurface} (opaque=${baked.validation.stats.opaquePixels})`);
        }
        if (previewPath) {
            mkdirSync(dirname(previewPath), { recursive: true });
            const prev = renderSurfacePreviewPng(baked.surfaceData, baked.width, baked.height);
            writeFileSync(previewPath, encodePng(prev, { colorType: 6 }));
            console.log(`[photometric] WROTE preview: ${previewPath}`);
        }
    }

    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runCli().then((code) => process.exit(code));
}
