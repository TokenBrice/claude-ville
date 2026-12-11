#!/usr/bin/env node
// W1-D 1.6 — the Tavern's oak trestle beer garden, baked from RestSeats.js.
//
// The bench and table are authored in `tavernTableArt` (RestSeats.js): one
// 64×48 cell per facing and slice, anchor [32, 30] on the seat point, every
// texel a stop of ART_RAMPS (timber oak, slate iron, trimGold wax) under the
// selective #060402 outline. This script writes those pixels out as the
// manifest sprites, so the PNG and the renderer's own fallback (drawn from
// the same function until the sheet loads) are one image:
//
//   prop.tavernTable.{sw,se}.back.png            the bench's seat boards
//   prop.tavernTable.{sw,se}.front.png           apron, legs, the table, candle
//   prop.tavernTable.{sw,se}.front.emissive.png  the candle's wick and wax pool
//                                                (ART_RAMPS.emissive, alpha 160,
//                                                lit on the village lamp clock)
//
// v0.76 Phase 2 (2A) — NB3 master: scripts/sprites/sources/nb3-civic-
// tavern-table-{sw,se}.png hold a Nano Banana 3 repaint of the composed back
// + front cell (64x48, the union of the two slices' alpha), registered back
// onto the art grid with the procedural plank seams, shaded oak and leg
// shadow kept and the grain detail laid only on lit boards, every texel an
// ART_RAMPS stop of the procedural texel's family. The slices still split
// on `tavernTableArt`'s own masks (the leg-occlusion split never moves),
// and the candle (wax and wick, every texel with emissive light or a
// trimGold / emissive ramp colour) stays the procedural texel, so the
// 2-px emissive registration holds. The runtime fallback keeps drawing
// `tavernTableArt` until the sheet loads.
//
// The seeded table dressing (foam tankard, folded parchment, trencher) is a
// per-seat stamp drawn over the front slice at runtime (`tableDressingFor`),
// so it is not part of these sheets.
//
// Usage:
//   node scripts/sprites/bake-rest-seats.mjs            write the PNGs
//   node scripts/sprites/bake-rest-seats.mjs --check    exit 1 if a PNG is stale
//   node scripts/sprites/bake-rest-seats.mjs --preview <dir>   8x previews

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng, readPng, resizeNearest } from './lib/png.mjs';
import { ART_RAMPS, EFFECT_COLORS } from '../../claudeville/src/config/artPalette.js';
import {
    TAVERN_DRESSINGS,
    TAVERN_TABLE,
    tableDressingStamp,
    tavernTableArt,
} from '../../claudeville/src/presentation/character-mode/RestSeats.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
const PROPS = join(repoRoot, 'claudeville/assets/sprites/props');
const SOURCES = join(repoRoot, 'scripts/sprites/sources');
const CANDLE = new Set([...ART_RAMPS.trimGold, ...ART_RAMPS.emissive, ...EFFECT_COLORS.work].map((h) => h.toLowerCase()));
const { width: W, height: H } = TAVERN_TABLE;

function png(data, width = W, height = H) {
    return encodePng({ data, width, height }, { colorType: 6 });
}

const hexAt = (data, i) => `#${[0, 1, 2].map((c) => data[i + c].toString(16).padStart(2, '0')).join('')}`;

// One slice under the master: the slice's own alpha, the master's RGB on
// every texel but the candle's.
function remaster(slice, emissive, master, file) {
    const out = Uint8ClampedArray.from(slice);
    for (let i = 0; i < out.length; i += 4) {
        if (!slice[i + 3]) continue;
        if (!master.data[i + 3]) throw new Error(`${file}: no master texel under the slice at ${(i / 4) % W},${Math.floor(i / 4 / W)}`);
        if (emissive[i + 3] || CANDLE.has(hexAt(slice, i))) continue;
        out[i] = master.data[i];
        out[i + 1] = master.data[i + 1];
        out[i + 2] = master.data[i + 2];
    }
    return out;
}

// The baked slices for a facing: `tavernTableArt` under its NB3 master.
function bakedArt(facing) {
    const key = facing === 'south-east' ? 'se' : 'sw';
    const art = tavernTableArt(facing);
    const file = `nb3-civic-tavern-table-${key}.png`;
    const master = readPng(join(SOURCES, file));
    if (master.width !== W || master.height !== H) throw new Error(`${file}: ${master.width}x${master.height}, expected ${W}x${H}`);
    for (let i = 0; i < master.data.length; i += 4) {
        if ((master.data[i + 3] > 0) !== (art.back[i + 3] > 0 || art.front[i + 3] > 0)) throw new Error(`${file}: silhouette differs at ${(i / 4) % W},${Math.floor(i / 4 / W)}`);
    }
    return {
        back: remaster(art.back, art.emissive, master, file),
        front: remaster(art.front, art.emissive, master, file),
        emissive: art.emissive,
    };
}

function files() {
    const out = [];
    for (const [facing, key] of [['south-west', 'sw'], ['south-east', 'se']]) {
        const art = bakedArt(facing);
        out.push([`prop.tavernTable.${key}.back.png`, png(art.back)]);
        out.push([`prop.tavernTable.${key}.front.png`, png(art.front)]);
        out.push([`prop.tavernTable.${key}.front.emissive.png`, png(art.emissive)]);
    }
    return out;
}

// A preview of both facings with every dressing laid on, `scale`x, on a
// grass-green ground, the back slice under the front.
function preview(scale = 8) {
    const pad = 4;
    const cols = TAVERN_DRESSINGS.length;
    const width = (W + pad) * cols;
    const height = (H + pad) * 2;
    const base = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) base.set([92, 118, 74, 255], i * 4);
    const blit = (src, ox, oy) => {
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
            const s = (y * W + x) * 4;
            if (!src[s + 3]) continue;
            base.set(src.subarray(s, s + 4), ((oy + y) * width + ox + x) * 4);
        }
    };
    [['south-west', 0], ['south-east', 1]].forEach(([facing, row]) => {
        const art = bakedArt(facing);
        TAVERN_DRESSINGS.forEach((kind, col) => {
            const ox = col * (W + pad);
            const oy = row * (H + pad);
            blit(art.back, ox, oy);
            blit(art.front, ox, oy);
            const stamp = tableDressingStamp(kind, facing);
            const se = facing === 'south-east';
            const { along, across } = TAVERN_TABLE.dressing;
            const [u, v] = se ? [across, along] : [along, across];
            const dx = Math.floor((u - v) * 32) - Math.floor(stamp.width / 2) + TAVERN_TABLE.anchor[0];
            const dy = Math.floor((u + v) * 16 - TAVERN_TABLE.table.height) - stamp.height + 1 + TAVERN_TABLE.anchor[1];
            stamp.rows.forEach((cells, y) => cells.forEach((hex, x) => {
                if (!hex) return;
                const n = parseInt(hex.slice(1), 16);
                base.set([(n >> 16) & 255, (n >> 8) & 255, n & 255, 255], ((oy + dy + y) * width + ox + dx + x) * 4);
            }));
        });
    });
    return encodePng(resizeNearest({ data: base, width, height }, width * scale, height * scale));
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: node scripts/sprites/bake-rest-seats.mjs [--check | --preview <dir> | --help]

  (default)        Write the 6 prop.tavernTable.{sw,se}.{back,front,front.emissive}.png sheets
  --check          Exit 1 if any baked PNG differs from tavernTableArt()
  --preview <dir>  Write an 8x preview sheet (tavern-tables-8x.png) into <dir>
  --help, -h       Show this help and exit without writing files`);
    process.exit(0);
}
const check = args.includes('--check');
const previewAt = args.indexOf('--preview');
const list = files();
if (previewAt >= 0) {
    const dir = args[previewAt + 1];
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'tavern-tables-8x.png'), preview());
    console.log(`[bake-rest-seats] preview written to ${dir}`);
} else if (check) {
    let stale = 0;
    for (const [name, bytes] of list) {
        const path = join(PROPS, name);
        if (!existsSync(path) || !readFileSync(path).equals(bytes)) {
            console.error(`[bake-rest-seats] stale: ${name}`);
            stale++;
        }
    }
    if (stale) {
        console.error(`[bake-rest-seats] ${stale} PNG(s) stale; run node scripts/sprites/bake-rest-seats.mjs`);
        process.exit(1);
    }
    console.log(`[bake-rest-seats] ${list.length} PNGs current (${W}x${H}, anchor [${TAVERN_TABLE.anchor}])`);
} else {
    for (const [name, bytes] of list) writeFileSync(join(PROPS, name), bytes);
    console.log(`[bake-rest-seats] wrote ${list.length} PNGs to ${PROPS} (${W}x${H}, anchor [${TAVERN_TABLE.anchor}])`);
}
