#!/usr/bin/env node
// Usage: node scripts/sprites/bake-windmill-sails.mjs [--check | --preview=<dir>]
// The sails (prop.windmillSails, 8 frames of 112 x 112, hub at the frame
// centre) are rasterised texel by texel on the sail plane, which faces the
// lower-left like the windshaft: u = (0.8, 0.4) per plane unit (the iso
// ground axis), v = straight up. Frame k is the cross turned 11.25 deg * k, so
// the 8-frame loop is one 90-degree period of the four-fold sail cross (MB-7;
// the even frames are the old 4-frame strip's).
//

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { PNG } from 'pngjs';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { hexToRgb as hex } from './lib/color.mjs';
import { applyIndexedArt } from './lib/indexed-art.mjs';
import { readPng, samePixels, writePngWithParents } from './lib/png.mjs';
import { spritesRoot } from './manifest-utils.mjs';

const TIMBER = ART_RAMPS.timber.map(hex);
const GOLD = ART_RAMPS.trimGold.map(hex);
const INK = hex('#060402');
const FRAME = 112;
const FRAMES = 8;
const HUB = FRAME / 2;
const U = [0.8, 0.4];
const SPAR_R = 51;
const SAIL_IN = 13;
const SAIL_OUT = 49;
const SAIL_W = 11;

// One texel of the sail plane at (a, b) plane units: 0 empty, else a colour.
function sailTexel(a, b, theta) {
    const r = Math.hypot(a, b);
    if (r <= 4.6) return r <= 1.8 ? GOLD[2] : r <= 2.9 ? GOLD[1] : TIMBER[1];
    for (let k = 0; k < 4; k++) {
        const t = theta + (k * Math.PI) / 2;
        const along = a * Math.cos(t) + b * Math.sin(t);
        const across = -a * Math.sin(t) + b * Math.cos(t);
        if (along < 0 || along > SPAR_R) continue;
        if (Math.abs(across) <= 1.05) return across < 0 ? TIMBER[3] : TIMBER[2];
        if (along < SAIL_IN || along > SAIL_OUT || across < 1.05 || across > SAIL_W) continue;
        const edge = across > SAIL_W - 1.25 || along > SAIL_OUT - 1.25 || along < SAIL_IN + 1.1;
        const bar = ((along - SAIL_IN) % 6) < 1.15;
        if (edge || bar) return TIMBER[2];
        return across < 3.2 ? hex(ART_RAMPS.ashlar[5]) : hex(ART_RAMPS.ashlar[8]);
    }
    return null;
}

export function bakeSails() {
    const png = new PNG({ width: FRAME * FRAMES, height: FRAME });
    for (let f = 0; f < FRAMES; f++) {
        const theta = Math.PI / 4 + (f * Math.PI) / (2 * FRAMES);
        const cell = new Array(FRAME * FRAME).fill(null);
        for (let y = 0; y < FRAME; y++) {
            for (let x = 0; x < FRAME; x++) {
                const sx = x + 0.5 - HUB;
                const sy = y + 0.5 - HUB;
                const a = sx / U[0];
                const b = -(sy - a * U[1]);
                cell[y * FRAME + x] = sailTexel(a, b, theta);
            }
        }
        for (let y = 0; y < FRAME; y++) {
            for (let x = 0; x < FRAME; x++) {
                let rgb = cell[y * FRAME + x];
                if (!rgb) {
                    const touches = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => {
                        const nx = x + dx;
                        const ny = y + dy;
                        return nx >= 0 && ny >= 0 && nx < FRAME && ny < FRAME && cell[ny * FRAME + nx];
                    });
                    if (!touches) continue;
                    rgb = INK;
                }
                const p = (y * FRAME * FRAMES + f * FRAME + x) * 4;
                png.data[p] = rgb[0];
                png.data[p + 1] = rgb[1];
                png.data[p + 2] = rgb[2];
                png.data[p + 3] = 255;
            }
        }
    }
    // The v0.75 NB3 pass (a8e571e7) retouched the cloth, spars, and ink.
    // Keep geometry procedural and apply the reviewed changes in strip order.
    return applyIndexedArt(png, 'nb3-civic-windmill-sails', { coveredOnly: true });
}

export function checkSails() {
    const path = join(spritesRoot, 'props', 'prop.windmillSails.png');
    if (!existsSync(path) || !samePixels(readPng(path), bakeSails())) throw new Error('Stale or missing prop.windmillSails.png');
    console.log('[bake-windmill-sails] prop.windmillSails.png current');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const { values } = parseArgs({ options: { check: { type: 'boolean' }, preview: { type: 'string' } } });
    if (values.preview === '' || (values.check && values.preview)) throw new Error('Use --check or --preview=<dir>');
    if (values.check) checkSails();
    else writePngWithParents(join(values.preview ?? join(spritesRoot, 'props'), 'prop.windmillSails.png'), bakeSails());
}
