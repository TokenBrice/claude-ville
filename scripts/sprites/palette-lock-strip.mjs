#!/usr/bin/env node
// Deterministic OKLab palette-lock & quantization helper for PixelLab strips.
//
// Snaps every opaque pixel onto a reference sprite's palette (0 new colours,
// 0% semi-alpha, optional #060402 warm-ink outer contour clamping), preserving
// ClaudeVille's v0.76 paletteSource bands and passing `npm run art:gate`.
// Also supports `--quantize=<N>` (median-cut / k-means OKLab clustering) when
// establishing a brand-new character's 40-54 colour palette.
//
// Usage:
//   node scripts/sprites/palette-lock-strip.mjs --in=<src.png> --ref=<sheet.png> --out=<dst.png>
//       [--alpha-thresh=128] [--ink=#060402] [--ink-max-luma=0.06] [--no-ink-clamp]
//       [--cell=92] [--no-keyout] [--check]
//   node scripts/sprites/palette-lock-strip.mjs --in=<src.png> --quantize=48 --out=<dst.png>
//       [--ink=#060402] [--no-keyout] [--art-ramps]

import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hexToRgb, luminance, rgbKey, rgbToOklab } from './lib/color.mjs';
import { clonePng, readPng, writePng } from './lib/png.mjs';
import { keyOutEdgeBackground } from './pixellab-rest.mjs';

export function extractPalette(png, alphaThresh = 128) {
    const seen = new Map();
    const { data, width, height } = png;
    for (let i = 0; i < width * height * 4; i += 4) {
        if (data[i + 3] < alphaThresh) continue;
        const r = data[i]; const g = data[i + 1]; const b = data[i + 2];
        const key = rgbKey(r, g, b);
        if (!seen.has(key)) seen.set(key, { rgb: [r, g, b], lab: rgbToOklab(r, g, b), count: 0 });
        seen.get(key).count++;
    }
    return [...seen.values()];
}

function labDistSq(a, b) {
    const dl = a[0] - b[0];
    const da = a[1] - b[1];
    const db = a[2] - b[2];
    // Slightly emphasize luminance to keep value ramps and keylines crisp.
    return dl * dl * 1.35 + da * da + db * db;
}

export function buildQuantizedPalette(png, maxColors = 48, { alphaThresh = 128, inkRgb = [6, 4, 2] } = {}) {
    const entries = extractPalette(png, alphaThresh);
    const target = Math.max(2, maxColors - (inkRgb ? 1 : 0));
    if (entries.length <= target) {
        const out = entries.map((e) => e.rgb);
        if (inkRgb && !out.some((c) => c[0] === inkRgb[0] && c[1] === inkRgb[1] && c[2] === inkRgb[2])) out.unshift(inkRgb);
        return out.map((rgb) => ({ rgb, lab: rgbToOklab(rgb[0], rgb[1], rgb[2]) }));
    }
    // Weighted median-cut in OKLab with frequency-weighted splitting.
    const buckets = [entries];
    while (buckets.length < target) {
        let bestIdx = -1;
        let bestScore = -1;
        let bestAxis = 0;
        for (let i = 0; i < buckets.length; i++) {
            const b = buckets[i];
            if (b.length <= 1) continue;
            let weight = 0;
            const mins = [Infinity, Infinity, Infinity];
            const maxs = [-Infinity, -Infinity, -Infinity];
            for (const e of b) {
                weight += e.count;
                for (let a = 0; a < 3; a++) {
                    if (e.lab[a] < mins[a]) mins[a] = e.lab[a];
                    if (e.lab[a] > maxs[a]) maxs[a] = e.lab[a];
                }
            }
            const ranges = [maxs[0] - mins[0], maxs[1] - mins[1], maxs[2] - mins[2]];
            const axis = ranges[0] >= ranges[1] && ranges[0] >= ranges[2] ? 0 : (ranges[1] >= ranges[2] ? 1 : 2);
            const score = ranges[axis] * Math.sqrt(weight);
            if (score > bestScore) { bestScore = score; bestIdx = i; bestAxis = axis; }
        }
        if (bestIdx < 0) break;
        const bucket = buckets.splice(bestIdx, 1)[0];
        bucket.sort((a, b) => a.lab[bestAxis] - b.lab[bestAxis]);
        const total = bucket.reduce((s, e) => s + e.count, 0);
        let acc = 0;
        let split = 1;
        for (let i = 0; i < bucket.length - 1; i++) {
            acc += bucket[i].count;
            split = i + 1;
            if (acc >= total / 2) break;
        }
        buckets.push(bucket.slice(0, split), bucket.slice(split));
    }
    // Snap each bucket to its weighted-mean nearest actual RGB color (avoids muddy averages).
    const palette = buckets.map((b) => {
        let w = 0; let sl = 0; let sa = 0; let sb = 0;
        for (const e of b) { w += e.count; sl += e.lab[0] * e.count; sa += e.lab[1] * e.count; sb += e.lab[2] * e.count; }
        const mean = [sl / w, sa / w, sb / w];
        let best = b[0]; let bestD = Infinity;
        for (const e of b) {
            const d = labDistSq(e.lab, mean);
            if (d < bestD) { bestD = d; best = e; }
        }
        return { rgb: best.rgb, lab: best.lab };
    });
    // Replace darkest near-black cluster with canonical ink or prepend it.
    if (inkRgb) {
        const inkKey = rgbKey(inkRgb[0], inkRgb[1], inkRgb[2]);
        if (!palette.some((p) => rgbKey(p.rgb[0], p.rgb[1], p.rgb[2]) === inkKey)) {
            palette.unshift({ rgb: inkRgb, lab: rgbToOklab(inkRgb[0], inkRgb[1], inkRgb[2]) });
        }
    }
    return palette;
}

export function lockToPalette(src, palette, {
    alphaThresh = 128,
    inkRgb = [6, 4, 2],
    inkMaxLuma = 0.055,
    inkClamp = true,
    clampAllNearBlack = false,
} = {}) {
    const out = clonePng(src);
    const { data, width, height } = out;
    const cache = new Map();
    const nearest = (r, g, b) => {
        const key = rgbKey(r, g, b);
        const hit = cache.get(key);
        if (hit) return hit;
        const lab = rgbToOklab(r, g, b);
        let best = palette[0].rgb;
        let bestD = Infinity;
        for (let i = 0; i < palette.length; i++) {
            const d = labDistSq(lab, palette[i].lab);
            if (d < bestD) { bestD = d; best = palette[i].rgb; if (d === 0) break; }
        }
        cache.set(key, best);
        return best;
    };

    // Binary alpha pass first.
    const opaque = new Uint8Array(width * height);
    for (let p = 0; p < width * height; p++) {
        const i = p << 2;
        if (data[i + 3] >= alphaThresh) {
            opaque[p] = 1;
            data[i + 3] = 255;
        } else {
            data[i] = 0; data[i + 1] = 0; data[i + 2] = 0; data[i + 3] = 0;
        }
    }

    const inkInPalette = inkRgb && palette.some((e) => e.rgb[0] === inkRgb[0] && e.rgb[1] === inkRgb[1] && e.rgb[2] === inkRgb[2]);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const p = y * width + x;
            if (!opaque[p]) continue;
            const i = p << 2;
            const r = data[i]; const g = data[i + 1]; const b = data[i + 2];
            if (inkClamp && inkInPalette) {
                const lum = luminance(r, g, b);
                if (lum <= inkMaxLuma) {
                    const onEdge = clampAllNearBlack
                        || x === 0 || y === 0 || x === width - 1 || y === height - 1
                        || !opaque[p - 1] || !opaque[p + 1] || !opaque[p - width] || !opaque[p + width];
                    if (onEdge) {
                        data[i] = inkRgb[0]; data[i + 1] = inkRgb[1]; data[i + 2] = inkRgb[2];
                        continue;
                    }
                }
            }
            const rgb = nearest(r, g, b);
            data[i] = rgb[0]; data[i + 1] = rgb[1]; data[i + 2] = rgb[2];
        }
    }
    return out;
}

export function auditAgainstPalette(png, palette) {
    const allowed = new Set(palette.map((e) => rgbKey(e.rgb[0], e.rgb[1], e.rgb[2])));
    let outOfPalette = 0;
    let semiAlpha = 0;
    const { data, width, height } = png;
    for (let i = 0; i < width * height * 4; i += 4) {
        const a = data[i + 3];
        if (a === 0) continue;
        if (a < 255) semiAlpha++;
        if (!allowed.has(rgbKey(data[i], data[i + 1], data[i + 2]))) outOfPalette++;
    }
    return { outOfPalette, semiAlpha };
}

function argValue(name, fallback = null) {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
}

function main() {
    const flags = new Set(process.argv.slice(2));
    const inPath = argValue('in');
    const refPath = argValue('ref');
    const outPath = argValue('out');
    const quantize = argValue('quantize');
    const alphaThresh = Number(argValue('alpha-thresh', '128'));
    const inkHex = argValue('ink', '#060402');
    const inkMaxLuma = Number(argValue('ink-max-luma', '0.055'));
    const inkClamp = !flags.has('--no-ink-clamp');
    const clampAllNearBlack = flags.has('--clamp-all-dark');
    const keyout = !flags.has('--no-keyout');
    const checkOnly = flags.has('--check');

    if (!inPath) { console.error('Missing --in=<src.png>'); process.exit(1); }
    if (!refPath && !quantize) { console.error('Supply --ref=<sheet.png> or --quantize=<N>'); process.exit(1); }
    if (!checkOnly && !outPath) { console.error('Missing --out=<dst.png>'); process.exit(1); }

    let src = readPng(inPath);
    if (keyout) src = keyOutEdgeBackground(src);
    const inkRgb = inkClamp && inkHex ? hexToRgb(inkHex) : null;

    const palette = refPath
        ? extractPalette(readPng(refPath), 255)
        : buildQuantizedPalette(src, Number(quantize), { alphaThresh, inkRgb });
    if (palette.length === 0) throw new Error('Empty target palette');

    if (checkOnly) {
        const res = auditAgainstPalette(src, palette);
        console.log(JSON.stringify({ inPath, paletteSize: palette.length, ...res }));
        process.exitCode = (res.outOfPalette === 0 && res.semiAlpha === 0) ? 0 : 1;
        return;
    }

    const locked = lockToPalette(src, palette, { alphaThresh, inkRgb, inkMaxLuma, inkClamp, clampAllNearBlack });
    const used = extractPalette(locked, 255).length;
    mkdirSync(dirname(outPath), { recursive: true });
    writePng(outPath, locked);
    console.log(`[palette-lock] ${inPath} -> ${outPath} (${used}/${palette.length} colours, binary alpha)`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main();
}
