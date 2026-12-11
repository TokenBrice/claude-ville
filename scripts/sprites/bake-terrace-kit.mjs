#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { encodePng, readPng } from './lib/png.mjs';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { materialClassId } from '../../claudeville/src/presentation/character-mode/MaterialRegistry.js';
import { TERRACE_ANCHORS, wallCourseStop } from '../../claudeville/src/presentation/character-mode/TerraceWallPattern.js';
import { encodeSurface, SURFACE_FACE } from './bake-surface-channel.mjs';

export const TERRACE_KIT_SPEC = {
    stair: { width: 64, height: 48, anchor: TERRACE_ANCHORS.stair, risePx: 8, steps: 8, riserPx: 1, directions: ['ne', 'nw', 'se', 'sw'] },
    corner: { width: 32, height: 32, anchor: TERRACE_ANCHORS.corner, wallHeightPx: 8, variants: ['inner', 'outer'] },
};

// v0.76 Phase 2-B — NB3 weathering masters. Each tracked
// `scripts/sprites/sources/nb3-terrace-*.png` is a Nano Banana 3 remaster of
// the procedural sprite, silhouette-locked and resampled onto its exact pixel
// grid. The bakers keep their own geometry, stop structure and ink; the
// master only lends its high-pass detail (chisel tooling, pitting, worn
// arrises) as a zero-mean +-1 ashlar stop nudge, and its moss as joint
// colour, so `--check` stays byte-exact from tracked inputs alone.
const SOURCES = new URL('./sources/', import.meta.url);
const DETAIL_SIGMA = 1.2;

function hash2(x, y, salt) {
    let n = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(salt, 1103515245);
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

export function nb3Detail(name, { radius = 2, sigma = DETAIL_SIGMA } = {}) {
    const png = readPng(new URL(name, SOURCES));
    const { width, height, data } = png;
    const n = width * height;
    const luma = new Float32Array(n);
    const green = new Float32Array(n);
    const opaque = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
        const o = i * 4;
        opaque[i] = data[o + 3] >= 128 ? 1 : 0;
        luma[i] = 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
        green[i] = data[o + 1] - (data[o] + data[o + 2]) / 2;
    }
    // High-pass: luma minus the opaque local mean, in units of its own deviation.
    const residual = new Float32Array(n);
    let sq = 0, count = 0;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (!opaque[i]) continue;
        let sum = 0, k = 0;
        for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
            const xx = x + dx, yy = y + dy;
            if (xx < 0 || yy < 0 || xx >= width || yy >= height || !opaque[yy * width + xx]) continue;
            sum += luma[yy * width + xx];
            k++;
        }
        residual[i] = luma[i] - sum / k;
        sq += residual[i] * residual[i];
        count++;
    }
    const sd = Math.sqrt(sq / Math.max(1, count)) || 1;
    const at = (x, y) => (x < 0 || y < 0 || x >= width || y >= height ? -1 : y * width + x);
    return {
        width, height,
        // Zero-mean stop nudge: +1 on the master's raised/lit grain, -1 in its pits.
        delta(x, y) {
            const i = at(x, y);
            if (i < 0 || !opaque[i]) return 0;
            const z = residual[i] / sd;
            return z > sigma ? 1 : z < -sigma ? -1 : 0;
        },
        // Moss: the master's own green, else a sparse deterministic tuft in its darkest pits.
        moss(x, y, salt = 0) {
            const i = at(x, y);
            if (i < 0 || !opaque[i]) return false;
            return green[i] > 8 || (residual[i] / sd < -1.1 && hash2(x, y, salt) < 0.35);
        },
    };
}

export const MOSS = Object.freeze([ART_RAMPS.foliage[2], ART_RAMPS.grass[1], ART_RAMPS.foliage[3]]);
export const mossColor = (x, y) => MOSS[Math.floor(hash2(x, y, 7) * MOSS.length)];

// One weathered ashlar texel: joints (stops 1-2) keep their depth or take
// moss, dressed faces (3-8) take the master's +-1 grain, ink never moves.
export function weathered(nb3, x, y, stop, { mx = x, my = y } = {}) {
    if (stop <= 0) return ART_RAMPS.ashlar[0];
    if (stop <= 2) return nb3.moss(mx, my, stop) ? mossColor(x, y) : ART_RAMPS.ashlar[stop];
    return ART_RAMPS.ashlar[Math.max(2, Math.min(8, stop + nb3.delta(mx, my)))];
}

export function spriteChannels(width, height) {
    const image = () => new PNG({ width, height, colorType: 6 });
    const png = image(), material = image(), occluder = image();
    function pixel(x, y, color, kind, face, h) {
        const at = 4 * (y * width + x);
        png.data.writeUInt32BE(parseInt(color.slice(1), 16) * 256 + 255, at);
        material.data.set([materialClassId(kind), 0, 0, 255], at);
        const { r, b } = encodeSurface(face, h);
        occluder.data.set([r, 255, b, 255], at);
    }
    return { png, material, occluder, pixel };
}

function stair(direction) {
    const { width, height, anchor } = TERRACE_KIT_SPEC.stair;
    const art = spriteChannels(width, height);
    const nb3 = nb3Detail('nb3-terrace-stair-' + direction + '.png');
    const alongU = direction === 'se' || direction === 'nw';
    const forward = direction === 'se' || direction === 'sw';
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const q = (x + 0.5 - anchor[0]) / 32;
        // Back-project the eight horizontal treads and their vertical risers.
        for (let h = 0; h <= 8; h++) {
            const sum = (y + 0.5 - anchor[1] - 4 + h) / 16;
            const u = (sum + q + 1) / 2, v = (sum - q + 1) / 2;
            const along = alongU ? u : v, across = alongU ? v : u;
            if (along < 0 || along >= 1 || across < 0.125 || across >= 0.875) continue;
            const step = (forward ? along : 1 - along) * 8;
            const tread = Math.floor(step);
            const cheek = across < 0.22 || across >= 0.78;
            const top = tread + Number(cheek || step - tread >= 0.75);
            if (h > top) continue;
            const row = top - h;
            let stop = wallCourseStop(x, row, top + 1, q > 0);
            if (!cheek && row === 0) {
                const seam = (Math.floor(across * 32) + (tread & 1) * 4) & 7;
                stop = step - tread >= 0.75 ? 6 : seam === 0 ? 1 : 3;
            }
            const edge = across < 0.15 || across > 0.85;
            const color = edge && h === 0 ? '#060402' : weathered(nb3, x, y, stop);
            art.pixel(x, y, color, 'stone', row ? SURFACE_FACE.right : SURFACE_FACE.up, h);
        }
    }
    return art;
}

function corner(variant) {
    const { width, height, anchor } = TERRACE_KIT_SPEC.corner;
    const art = spriteChannels(width, height);
    const nb3 = nb3Detail('nb3-terrace-corner-' + variant + '.png');
    for (let x = 0; x < width; x++) {
        const dx = x + 0.5 - anchor[0];
        const lip = anchor[1] + Math.floor((variant === 'outer' ? -1 : 1) * Math.abs(dx) / 2);
        for (let row = 0; row < 8; row++) {
            const east = (dx > 0) === (variant === 'outer');
            const stop = wallCourseStop(x, row, 8, east);
            const color = row === 7 && Math.abs(dx) > 14 ? '#060402' : weathered(nb3, x, lip + row, stop);
            art.pixel(x, lip + row, color, 'stone', east ? SURFACE_FACE.right : SURFACE_FACE.left, 8 - row);
        }
    }
    return art;
}

export const bakeTerraceStairPng = dir => stair(dir).png;
export const bakeTerraceCornerPng = variant => corner(variant).png;

export function buildAllTerraceKitPngs() {
    return [...TERRACE_KIT_SPEC.stair.directions.map(dir => ({ rel: 'prop.terraceStair.' + dir + '.png', anchor: TERRACE_ANCHORS.stair, ...stair(dir) })),
        ...TERRACE_KIT_SPEC.corner.variants.map(v => ({ rel: 'prop.terraceCorner.' + v + '.png', anchor: TERRACE_ANCHORS.corner, ...corner(v) }))];
}

export function writeSpriteChannels(outputs, args) {
    if (args.includes('--help') || args.includes('-h')) {
        console.log('Write deterministic albedo, material and occluder PNGs. Use --check to verify all three.');
        return;
    }
    for (const { rel, png, material, occluder } of outputs) {
        for (const [suffix, image] of [['', png], ['.material', material], ['.occluder', occluder]]) {
            const name = rel.replace(/\.png$/, suffix + '.png');
            const file = new URL('../../claudeville/assets/sprites/props/' + name, import.meta.url);
            const bytes = encodePng(image);
            if (args.includes('--check')) {
                if (!existsSync(file) || !readFileSync(file).equals(bytes)) throw Error('Stale or missing ' + name);
                console.log('ok: ' + name);
            } else writeFileSync(file, bytes);
        }
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeSpriteChannels(buildAllTerraceKitPngs(), process.argv.slice(2));
