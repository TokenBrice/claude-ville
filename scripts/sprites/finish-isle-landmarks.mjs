#!/usr/bin/env node
// Living Isle W8.5b (AD-P10): finish the non-semantic landmark props from
// their PixelLab candidates, and bake the windmill's sail strip.
//
// Inputs are the raw downloads cached under output/landmarks/ (the manifest
// `provenance` names each job). The windmill (`create_map_object`, <id>.a.raw):
//   1. Strip the baked ground plate (docs/building-style-contract.md,
//      Grounding): below the plate's top row, every texel outside an authored
//      keep polygon (the structure's own footing and steps) is
//      cleared, and grass inside it too. Islands under
//      6 texels go, and a column whose foot lost a plate texel under it takes
//      that texel two stops darker, so no wall ends in a raw cut.
//   2. Snap the warm cream/white masonry and the pale stone onto the landmark
//      family's `ashlar` ramp by luminance (the Command/Archive masonry).
//   3. Mirror: the candidates were keyed from the upper right; the family's
//      key light is upper-left.
//
// Afterwards: harmonize-roofs.mjs (the roofs onto roofSlate), then
// outline-landmarks.mjs (MB-2: the 1px ink line).
//
// `--sails` bakes the sail strip alone and leaves the props as they are;
// `--id=<id>[,<id>…]` finishes only those props (no sails).
//
// Usage: node scripts/sprites/finish-isle-landmarks.mjs [--sails | --id=<ids>] [--preview=<dir>]
//        node scripts/sprites/finish-isle-landmarks.mjs --check  (sails only)

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { hexToRgb as hex } from './lib/color.mjs';
import { inPolygon, readPng, writePng } from './lib/png.mjs';
import { bakeSails, checkSails } from './bake-windmill-sails.mjs';
import { repoRoot } from './manifest-utils.mjs';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';

const args = process.argv.slice(2);
const previewArg = args.find((arg) => arg.startsWith('--preview='));
const previewDir = previewArg ? previewArg.slice('--preview='.length) : null;
if (args.includes('--preview') || previewDir === '') throw new Error('Use --preview=<dir>');
const sailsOnly = args.includes('--sails');
const onlyIds = args.find((arg) => arg.startsWith('--id='))?.slice('--id='.length).split(',').filter(Boolean) || null;
const RAW = join(repoRoot, 'output', 'landmarks');
const PROPS = join(repoRoot, 'claudeville', 'assets', 'sprites', 'props');

const luma = ([r, g, b]) => 0.299 * r + 0.587 * g + 0.114 * b;
const ASHLAR = ART_RAMPS.ashlar.slice(3).map(hex);

function hsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return [0, 0, l];
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0));
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return [h * 60, s, l];
}

// The stop of `ramp` whose luma is nearest the texel's.
function snap(ramp, rgb) {
    const y = luma(rgb);
    let best = ramp[0];
    for (const stop of ramp) if (Math.abs(luma(stop) - y) < Math.abs(luma(best) - y)) best = stop;
    return best;
}

// Keep polygons and plate rows in the raw (unmirrored) candidate's texels.
const ASSETS = [
    { id: 'prop.windmill', band: 152,
        keep: [[26, 140], [100, 140], [100, 178], [95, 186], [76, 188], [68, 181], [52, 180], [38, 176], [27, 170]] },
];

function readRaw(id) {
    return readPng(join(RAW, `${id}.a.raw`));
}

function finish(asset) {
    const png = readRaw(asset.id);
    const { width: w, height: h, data } = png;
    const src = Buffer.from(data);
    const at = (x, y) => (y * w + x) * 4;
    // 1. plate strip
    for (let y = asset.band; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = at(x, y);
            if (data[p + 3] === 0) continue;
            const [hue, s] = hsl(data[p], data[p + 1], data[p + 2]);
            const green = hue >= 65 && hue <= 160 && s > 0.2;
            if (!inPolygon(asset.keep, x + 0.5, y + 0.5) || green) data[p + 3] = 0;
        }
    }
    // islands under 6 texels
    const seen = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) {
        if (seen[i] || data[i * 4 + 3] === 0) continue;
        const stack = [i];
        const group = [];
        seen[i] = 1;
        while (stack.length) {
            const k = stack.pop();
            group.push(k);
            const x = k % w;
            const y = (k - x) / w;
            for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
                const n = ny * w + nx;
                if (seen[n] || data[n * 4 + 3] === 0) continue;
                seen[n] = 1;
                stack.push(n);
            }
        }
        if (group.length < 6) for (const k of group) data[k * 4 + 3] = 0;
    }
    // contact row
    for (let x = 0; x < w; x++) {
        for (let y = h - 2; y >= asset.band - 1; y--) {
            const p = at(x, y);
            if (data[p + 3] === 0) continue;
            if (src[at(x, y + 1) + 3] > 0 && data[at(x, y + 1) + 3] === 0) {
                for (let c = 0; c < 3; c++) data[p + c] = Math.round(data[p + c] * 0.5);
            }
            break;
        }
    }
    // 2. ashlar snap
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = at(x, y);
            if (data[p + 3] === 0) continue;
            data[p + 3] = 255;
            const rgb = [data[p], data[p + 1], data[p + 2]];
            const [hue, s, l] = hsl(...rgb);
            if ((s < 0.18 && l > 0.38) || (s < 0.36 && l > 0.42 && hue >= 15 && hue <= 75)) {
                [data[p], data[p + 1], data[p + 2]] = snap(ASHLAR, rgb);
            }
        }
    }
    // 3. mirror
    const mirrored = new PNG({ width: w, height: h });
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) data.copy(mirrored.data, at(w - 1 - x, y), at(x, y), at(x, y) + 4);
    }
    return mirrored;
}

if (args.includes('--check')) {
    if (onlyIds || previewDir) throw new Error('--check only verifies sails and cannot be combined with --id or --preview');
    checkSails();
    process.exit(0);
}
const props = ASSETS.map((asset) => [asset.id, () => finish(asset)]);
const unknown = (onlyIds || []).filter((id) => !props.some(([pid]) => pid === id));
if (unknown.length) throw new Error(`[finish-isle-landmarks] unknown --id: ${unknown.join(', ')}`);
const outputs = sailsOnly ? [] : props.filter(([id]) => !onlyIds || onlyIds.includes(id)).map(([id, run]) => [id, run()]);
if (!onlyIds) outputs.push(['prop.windmillSails', bakeSails()]);
const destination = previewDir || PROPS;
mkdirSync(destination, { recursive: true });
for (const [id, png] of outputs) {
    writePng(join(destination, `${id}.png`), png);
    console.log(`${id}: ${png.width}x${png.height}`);
}
