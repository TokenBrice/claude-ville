// The old limestone workings. The walk is a flat inlay on production row.
// Everything with relief stands beyond the walk grid, on the sea side of
// the Portal or below the west curtain. All coordinates are world pixels.
import { ramp, snowCovers } from './WorldPixelStamp.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import { StaticPropSprite } from './StaticPropDrawables.js';
import { VILLAGE_TERRAIN_REVISION } from './SurfaceProjection.js';
import { latticeHash } from './TerrainTileset.js';

const lime = ramp('ashlar'), rock = ramp('cliff'), wet = ramp('tideline'), slate = ramp('slate');
const snow = ramp('snow'), dormant = ramp('grassDormant');
const flags = ramp('plaza'), road = ramp('road'), oak = ramp('timber'), sand = ramp('sand');
const leaf = ramp('foliageDeep'), flowers = ramp('blossomIvory'), sea = ramp('shallowWater');
const ink = lime[1];

function canvasFor(bytes, width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    const image = ctx.createImageData(width, height);
    image.data.set(bytes);
    ctx.putImageData(image, 0, 0);
    return canvas;
}

// The same write sets the visible texel and its receiver height and face,
// using the curtain wall's surface code (top 0, sun 1, shade 2).
function raster(left, top, width, height, relief = false) {
    const pixels = new Uint32Array(width * height);
    const surface = relief ? new Uint8ClampedArray(pixels.byteLength) : null;
    function dot(x, y, color, h = 0, face = 0) {
        const i = x - left, j = y - top;
        if (i < 0 || i >= width || j < 0 || j >= height) return;
        const k = j * width + i;
        pixels[k] = color;
        if (surface) {
            const z = Math.max(0, h);
            surface[k * 4] = z;
            surface[k * 4 + 1] = 148;
            surface[k * 4 + 2] = face * 64 + Math.round(z / 4);
            surface[k * 4 + 3] = 255;
        }
    }
    return { left, top, width, height, pixels, surface, dot };
}

// A and B measure the two tile axes in 32nds. The path bends at (6,34)
// and (8,35), following the road through the ore yard. The Portal's steps
// open onto a fan of shell limestone, its rings interrupted by lost flags.
function paving(p, first, last) {
    // At a fixed row, the two axes sum to 2y. Each sample covers two
    // adjacent columns, exactly one stair on a 2:1 diagonal.
    for (let y = first; y < last; y++) for (let a = Math.max(20, 2 * y - 1168); a <= Math.min(494, 2 * y - 1052); a++) {
        const b = 2 * y - a, x = a - b;
        const bend = Math.min(32, Math.max(0, (a - 192) >> 1));
        const offset = b - 1088 - bend;
        const radius = a < 206 ? Math.round(Math.sqrt((a - 128) ** 2 + (b - 1050) ** 2)) : 78;
        const fan = radius < 78;
        const yard = a >= 304 && b < 1168 && b > 1075;
        const side = Math.abs(offset);
        if (!fan && !yard && side > 19) continue;
        const row = (b - bend) >> 3;
        const u = a + (row & 1) * 8, v = (b - bend) & 7;
        const patch = latticeHash(u >> 4, row, 44);
        const fleck = latticeHash(x >> 1, y, 71);
        let c;
        if (yard) {
            // Gravel, parallel saw cuts and partly buried bench edges.
            const edge = Math.min(a - 304, 494 - a, b - 1075, 1168 - b);
            const track = a > 368 && a < 408 && b >= 1084 && b < 1160;
            if (!track && edge < 4 + patch * 12 && fleck > 0.15) continue;
            c = road[patch > 0.68 ? 3 : 2];
            if (fleck < 0.06) c = rock[fleck < 0.025 ? 2 : 5];
            if (!track && side > 19) {
                if (patch < 0.32) continue;
                c = rock[!v || !(u & 15) ? 2 : v === 1 ? 5 : 3 + (patch > 0.72)];
            } else if (side === 9 || side === 10) c = road[side === 9 ? 1 : 3];
        } else {
            if (!fan && (side > 13 + patch * 6 || a < 32 + patch * 14)) continue;
            if (a > 292 && fleck > (304 - a) / 12) continue;
            const r = fan ? radius % 12 : v;
            const angle = fan ? Math.atan2(a - 128, b - 1050) : 0;
            const spoke = Math.round(angle * 12);
            const joint = Math.round(angle * (radius - r + 6)) + 128 + 7 * Math.floor(radius / 12);
            const seam = fan ? !r || !(joint & 15) : !v || !(u & 15);
            c = flags[seam ? 1 : r === 1 ? 4 : patch < 0.3 ? 2 : 3];
            if (fan && radius >= 68) {
                if (patch < 0.16 && radius > 72) continue;
                c = radius === 68 || radius === 77 ? lime[3] : radius === 69 ? lime[8]
                    : (spoke & 3) === 0 ? sand[2] : lime[5];
            } else if (!fan && side >= 12) c = side === 12 ? rock[2] : side === 13 ? lime[7] : rock[4];
        }
        if (snowCovers(p.snow, x, y) && (fan || side > 6 || yard)) {
            c = snow[!v ? 1 : v === 1 ? 4 : patch < 0.3 ? 2 : 3];
        }
        p.dot(x, y, c);
        p.dot(x + 1, y, c);
    }
}

// Continue the two actual rail tips on building.mine/base.png to a flush
// timber stop. The cart, lantern and ore workers remain on their own layers.
function tramway(p) {
    for (let b = 1084; b <= 1160; b++) for (let a = 371; a <= 405; a++) {
        const tie = (b - 1084) % 10;
        const rail = Math.min(Math.abs(a - 378), Math.abs(a - 398));
        let c;
        if (tie < 5 && a >= 372 && a < 405) c = oak[tie === 0 || tie === 4 ? 0 : tie === 1 ? 3 : 2];
        if (rail <= 1) c = rail === 0 ? lime[7] : slate[0];
        if (tie === 2 && rail === 2) c = sand[1];
        if (b >= 1155) c = oak[b === 1156 ? 3 : b > 1158 ? 0 : 1];
        if (c) {
            const x = a - b, y = (a + b) >> 1;
            p.dot(x, y, c);
            p.dot(x - 1, y, c);
        }
    }
}

export function quarryCoastSteps(registry, blit, bucket = 0) {
    if (registry?.revision !== VILLAGE_TERRAIN_REVISION) return [];
    let roadbed;
    return [
        () => {
            roadbed = raster(-1120, 528, 544, 312);
            roadbed.snow = bucket;
            paving(roadbed, 528, 616);
        },
        () => paving(roadbed, 616, 696),
        () => {
            paving(roadbed, 696, 840);
            tramway(roadbed);
            blit(roadbed);
            roadbed = null;
        },
    ];
}

export function drawQuarryRoad(ctx, roadbed) {
    const { pixels, width, height, left, top } = roadbed;
    const canvas = canvasFor(new Uint8ClampedArray(pixels.buffer), width, height);
    ctx.drawImage(canvas, left, top);
    releaseCanvasBackingStore(canvas);
}

// Stepped leaves on trailing stems. Use small, dark masses under the lit
// tips so a single strand still reads against the pale voussoirs.
function thrift(p, x, y, h, length) {
    for (let strand = -2; strand <= 2; strand++) {
        const drop = Math.round(length * (1 - Math.abs(strand) * 0.31));
        for (let j = drop; j >= -3; j -= 2) {
            const n = latticeHash(x + strand, j, 12);
            const u = x + strand * 4 + (j >> 3) + Math.floor(n * 4) - 2;
            const v = y + j + Math.abs(strand);
            // Snow caps the head of the strand, a leaf course per two buckets.
            const capped = p.snow && j < 2 * p.snow - 3;
            for (let dx = -2; dx <= 2; dx++) {
                const tip = v + (Math.abs(dx) >> 1);
                p.dot(u + dx, tip + 2, leaf[1], h - j, 2);
                p.dot(u + dx, tip + 1, capped ? snow[2] : leaf[3 + (n > 0.6)], h - j, 2);
                p.dot(u + dx, tip, capped ? snow[dx < 1 ? 4 : 3] : leaf[dx < 1 ? 5 + (n > 0.4) : 3], h - j, 2);
            }
            if (n < 0.22 && !p.snow) {
                p.dot(u, v, flowers[3], h - j);
                p.dot(u + 1, v, flowers[1], h - j);
            }
        }
    }
}

// A limestone bed in section. The tip of the prow is (x,y) at high tide.
// Split faces taper independently, the bedding planes continue across the
// joints, and a second set of fractures runs obliquely through the beds.
function ledge(p, x, y, left, right, rise, lean, turf = false) {
    for (let i = -left; i <= right; i++) {
        const side = i < 0 ? left : right;
        const d = Math.abs(i);
        const notch = Math.floor(latticeHash((x + i) >> 2, y, 34) * 3);
        const foot = y - (d >> 1) + (notch >> 1);
        const height = rise - Math.floor(d * rise / (side * 5)) - notch;
        const depth = Math.min(side - d, (side >> 1) + 1);
        const top = foot - height;
        const chip = latticeHash((i + x) >> 2, y, 73);
        // The rim is lit in short broken runs, the far edge chipped away.
        for (let j = 0; j <= depth; j++) {
            const v = top - j;
            const u = x + i + Math.round(lean * (y - v) / rise);
            const grain = latticeHash(u, v >> 1, 37) * 0.45 + latticeHash(u >> 2, v >> 1, 38) * 0.55;
            // Tone by 2:1 patches on the two ground axes, not by column.
            const patch = latticeHash((u + 2 * v) >> 4, (u - 2 * v) >> 4, 73);
            const grass = turf && grain + patch * 0.25 > 0.31;
            let c = rock[patch < 0.35 || grain < 0.16 ? 4 : 5];
            if (grass) c = p.snow ? dormant[2 + (grain > 0.5)] : leaf[5 + (grain > 0.5) + (grain > 0.85)];
            if (j === 0) c = chip < 0.25 ? rock[3] : lime[7];
            if (j === depth) c = rock[0];
            if (snowCovers(p.snow, u, v)) c = snow[j === depth ? 1 : j === 0 ? 4 : 3];
            p.dot(u, v, c, height);
        }
        for (let j = 1; j <= height; j++) {
            const v = top + j;
            const u = x + i + Math.round(lean * (y - v) / rise);
            const bed = (j + ((i + 64) >> 3) + notch) % 14;
            const crack = (i + left + ((j + (i > 0 ? 4 : 0)) >> 2)) % 19;
            const facet = crack < 6 ? 1 : 0;
            const tone = i < 0 ? 3 + facet : 1 + facet;
            let c = rock[tone];
            if (bed === 0 || bed === 1) c = rock[tone - 1];
            if (bed === 2 && chip > 0.24) c = rock[tone + 1];
            if (crack === 0 && bed > 4) c = rock[0];
            if (crack === 1 && bed > 4) c = rock[tone + 1];
            // A deep sloping cleft through the main face, widening at
            // a soft seam before it pinches out into the next stratum.
            const rift = i + (left >> 1) - (j >> 2) + ((bed + 3) >> 3);
            if (rise > 22 && j < rise - 7) {
                if (rift >= 0 && rift <= (bed >> 2)) c = rock[rift ? 1 : 0];
                if (rift === -1 && bed < 11) c = rock[5];
                if (j > 13 && chip < 0.21 && crack > 11) c = rock[tone - 1];
                if (bed === 3 && crack < 7 && chip > 0.48) c = rock[tone + 1];
            }
            if (j < 4 && turf && chip > 0.38) c = p.snow ? dormant[j === 1 ? 2 : 1] : leaf[j === 1 ? 4 : 2];
            if (j <= p.snow >> 1 && snowCovers(p.snow, u, top)) c = snow[i < 0 ? 3 : 2];
            if (j >= height - 4) c = wet[chip > 0.6 ? 2 : 1];
            if (j === height || d === side) c = slate[0];
            p.dot(u, v, c, height - j, i < 0 ? 1 : 2);
        }
        const toe = x + i + Math.round(lean * (y - foot) / rise);
        if (chip > 0.17) p.dot(toe, foot + 1, sea[chip > 0.48 ? 2 : 1]);
        if (chip > 0.66) p.dot(toe - 2, foot + 3, sea[1]);
    }
}

// The conduit ran parallel to the west shore. One tall bay survives. The
// next has lost its crown and exposes the dark return of each springer.
// Extrude the broken profile back along the other 2:1 axis, including the
// trough and both chipped coping rails.
function aqueduct(p) {
    const columns = [];
    for (let i = -34; i <= 224; i++) {
        const d = Math.abs(i - 104 * Math.round(i / 104));
        const u = i - 52 - 104 * Math.floor(i / 104);
        const chipped = Math.floor(latticeHash(i >> 2, 0, 72) * 3);
        let crown = 94;
        if (i < 0) crown -= Math.max(0, Math.ceil((-i - 4) / 8)) * 8 + chipped;
        if (i > 109) crown -= Math.max(0, Math.ceil((i - 114) / 7)) * 5 + chipped;
        if (i >= 144 && i < 183) continue;
        if (i >= 183) crown = 71 - Math.max(0, Math.ceil((d - 5) / 7)) * 5 - chipped;
        const low = d <= 11 ? -4 : 38 + Math.round(Math.sqrt(41 ** 2 - u ** 2));
        if (low <= crown) columns.push({ x: -1236 + i, y: 514 - (i >> 1), i, d, u, low, crown });
    }
    // Paint whole sections rear to front. This keeps the arch open and
    // makes its intrados recede continuously behind the radial stones.
    for (let depth = 15; depth > 0; depth--) {
        const trim = depth < 4 || depth >= 12;
        for (let k = 0; k < columns.length; k++) {
            const { x, y, i, d, low, crown } = columns[k];
            const prev = columns[k - 1];
            const rear = x - depth, base = y - (depth >> 1);
            const cap = crown - (trim ? 0 : 3);
            const left = d < 12;
            // Skip stone hidden by the next section, keeping only the
            // exposed cheek, soffit and trough.
            const skip = prev?.i === i - 1;
            const from = skip ? Math.max(low + 2, prev.low + 2) : cap + 1;
            const to = skip ? Math.min(cap - 5, prev.crown - 5) : cap;
            for (let j = low; j <= cap; j++) {
                if (j === from && to > from) j = to;
                const seam = !(j & 7) || (depth + 7 * (j >> 3)) % 14 === 0;
                let c = left ? lime[seam ? 4 : depth < 8 ? 7 : 6] : slate[1];
                if (j === cap) c = p.snow > 1 && trim ? snow[4] : snowCovers(p.snow, rear, base - j) ? snow[2] : trim ? lime[8] : lime[3];
                else if (j > cap - 3) c = trim ? lime[6] : lime[4];
                else if (j === low || depth === 15) c = ink;
                else if (d > 11 && (depth < 4 || (i + 52) % 9 === 0)) c = lime[2];
                p.dot(rear, base - j, c, j + 34, j === cap ? 0 : left ? 1 : 2);
            }
        }
    }
    for (const { x, y, i, d, u, low, crown } of columns) {
        for (let j = low; j <= crown; j++) {
            const course = (j + 8) >> 3;
            const bond = i + 64 + 7 * course;
            const variation = latticeHash(bond >> 4, course, 32);
            const tone = 4 + (variation > 0.57);
            const joint = !(j & 7) || !(bond & 15);
            let color = lime[joint ? tone - 1 : tone];
            const radial = j >= 38 ? Math.sqrt(u * u + (j - 38) ** 2) : 50;
            if (radial <= 49) {
                const wedge = Math.round(Math.atan2(u, j - 38) * 26);
                const key = Math.abs(wedge) < 3;
                color = radial >= 48 || (wedge + 45) % 6 === 0 ? lime[2]
                    : key ? sand[2] : lime[radial < 43 ? 7 : 6];
            }
            if (d <= 14 && (j <= 6 || (j >= 33 && j <= 38))) {
                color = j === 38 || j === 6 ? lime[8] : j === 33 || j === 0 ? ink : lime[5];
            }
            if (j > 86) color = j === 87 || j === 89 ? lime[2] : j === 90 ? sand[1] : lime[5];
            if (d < 7 && j > 8 && j < 27 - (d >> 1)) {
                color = d === 6 || j === 9 ? lime[6] : d === 5 || j > 23 - (d >> 1) ? lime[2] : lime[3];
                if (d + Math.abs(j - 17) === 4) color = sand[1];
            }
            if (variation < 0.22 && (j & 7) === 1 && (bond & 15) < 7) color = lime[3];
            if (d > 7 && j < 28 && (j & 7) === 7) color = lime[6];
            if (j > 40 && j < crown && i === 207 + ((j - 43) >> 2) - ((j >> 3) & 1) * 3) color = lime[2];
            if (j === crown) color = p.snow > 1 ? snow[d < 12 ? 4 : 3] : lime[8];
            if (j === low || (d === 11 && j < 38) || i === 224) color = ink;
            p.dot(x, y - j, color, j + 34, 2);
        }
    }
    for (const [x, y, length] of [[-1234, 423, 24], [-1223, 420, 10], [-1142, 374, 17],
        [-1128, 369, 30], [-1029, 342, 13]]) {
        thrift(p, x, y, 548 - ((x + 1236) >> 1) - y, length);
    }
}

function promontory(p) {
    // Stacks reach the three pier feet. Keep open water between them.
    ledge(p, -1024, 451, 33, 30, 35, -7, true);
    ledge(p, -1134, 505, 36, 42, 41, 4, true);
    ledge(p, -1234, 558, 46, 38, 42, -3, true);
    aqueduct(p);
    ledge(p, -1001, 461, 22, 33, 25, -8);
    ledge(p, -1043, 460, 17, 23, 17, 2);
    ledge(p, -1054, 467, 9, 12, 9, -1);
    ledge(p, -1069, 482, 11, 16, 11, -2);
    ledge(p, -1117, 521, 29, 19, 27, -6);
    ledge(p, -1153, 534, 33, 27, 23, 8, true);
    ledge(p, -1118, 534, 17, 12, 10, -2);
    ledge(p, -1258, 571, 50, 35, 55, -5);
    ledge(p, -1218, 579, 33, 41, 44, -9, true);
    ledge(p, -1197, 590, 33, 23, 21, 2);
    thrift(p, -1234, 530, 43, 21);
    thrift(p, -1147, 509, 20, 13);
    thrift(p, -1006, 430, 29, 9);
}

// A salt-pruned pine grows out over the cleft at the cape. The two
// lowest boughs follow the prevailing wind, away from the wall.
function pine(p, x, y) {
    for (let h = 0; h < 42; h++) {
        const u = x - (h >> 2) + Math.min(0, 21 - h);
        const radius = h < 6 ? 5 - (h >> 1) : h < 29 ? 2 : 1;
        for (let dx = -radius; dx <= radius; dx++) {
            p.dot(u + dx, y - h, oak[dx === -1 ? 3 : dx < 0 ? 1 : 0], 68 + h, 1);
        }
        if (h < 22) {
            p.dot(x - 8 - h, y - 17 - (h >> 1), oak[0], 85 + (h >> 1), 1);
            p.dot(x - 12 + h, y - 22 - h, oak[1], 90 + h, 1);
        }
    }
    for (const [dx, dy, radius] of [[-34, 27, 17], [7, 42, 14], [-6, 36, 18],
        [-45, 39, 14], [-27, 44, 23], [-16, 50, 14]]) {
        for (let i = -radius; i <= radius; i++) {
            const n = latticeHash((i + radius) >> 1, dx, 29);
            const crown = Math.floor(Math.sqrt(radius * radius - i * i) * 0.43 + 3 * n);
            const low = -Math.floor(n * 4) - (Math.abs(i) < radius - 3 ? 2 : 0);
            for (let j = low; j < crown; j++) {
                const rim = crown - j;
                const clump = latticeHash(i >> 2, (j + dx) >> 1, dy);
                const tone = j <= low + 1 ? 0 : j < 0 ? 1 : rim < 3 ? (i < 2 ? 6 : 4) : i < -2 ? 4 : 2;
                const capped = rim <= p.snow + Number(p.snow > 0);
                p.dot(x + dx + i, y - dy - j, capped ? snow[rim < 3 ? (i < 2 ? 4 : 3) : 2]
                    : leaf[tone + (clump > 0.48)], 68 + dy + j);
            }
        }
    }
}

function cape(p) {
    // A tall detached fin outside the corner turret. The rock falls away
    // rapidly on the return, leaving the intervening wall foot exposed.
    ledge(p, -1285, 649, 58, 46, 69, -12, true);
    ledge(p, -1343, 656, 30, 31, 39, 7);
    ledge(p, -1313, 678, 49, 35, 53, -3);
    ledge(p, -1261, 676, 47, 38, 52, -8, true);
    ledge(p, -1205, 698, 39, 42, 35, -4);
    ledge(p, -1267, 704, 25, 57, 31, 9);
    ledge(p, -1169, 703, 31, 21, 13, -4);
    ledge(p, -1320, 707, 20, 19, 17, -3);
    ledge(p, -1283, 697, 15, 30, 24, -2);
    ledge(p, -1219, 691, 15, 14, 14, -2);
    ledge(p, -1298, 706, 8, 11, 9, 1);
    pine(p, -1303, 570);
    thrift(p, -1299, 572, 68, 29);
    thrift(p, -1260, 625, 47, 16);
    thrift(p, -1249, 622, 42, 9);
}

// The quarry face below the old cart road. The squared-off benches carry
// alternating rows of wedge holes where the last blocks were split away.
function quarry(p) {
    ledge(p, -1062, 776, 44, 60, 34, -4, true);
    ledge(p, -1003, 812, 50, 49, 39, -5);
    for (const [x, y, width, height] of [[-1077, 786, 65, 30], [-1058, 812, 78, 33], [-1037, 831, 65, 23]]) {
        for (let i = 0; i < width + 15; i++) {
            const base = y + (i >> 1) - Math.max(0, i - width);
            const front = base - height;
            const back = front - Math.min(15, i, width + 15 - i);
            const cut = i % 23;
            for (let j = back; j <= base; j++) {
                const notch = j === front + 4 && (i & 3) < 2;
                let c = rock[cut === 0 || notch ? 1 : cut === 1 ? 5 : j < base - 7 ? 4 : 2];
                if (i >= width) c = rock[i === width ? 0 : 2];
                if (j <= front) c = j === back ? rock[1] : j === front ? lime[8] : cut === 0 ? rock[3] : rock[5];
                if (j <= front && snowCovers(p.snow, x + i, j)) c = snow[j === back ? 1 : j === front ? 4 : 3];
                if (j > front && i < width && (cut === 6 || cut === 8) && j < front + 13) c = rock[3];
                if (j >= base - 3) c = wet[1];
                p.dot(x + i, j, c, Math.min(height, base - j), j <= front ? 0 : i >= width ? 2 : 1);
            }
        }
    }
    ledge(p, -1096, 784, 33, 34, 37, -2);
    ledge(p, -1059, 812, 28, 19, 21, 5);
    ledge(p, -1037, 828, 22, 24, 15, 1);
    ledge(p, -950, 841, 25, 38, 31, 5, true);
    ledge(p, -977, 857, 20, 30, 16, 0);
    ledge(p, -1009, 856, 15, 13, 12, -2);
    ledge(p, -1003, 863, 9, 13, 7, 1);
    thrift(p, -1082, 743, 34, 15);
    thrift(p, -948, 808, 30, 9);
}

// Each outcrop shares its cached albedo and surface with the GPU records,
// contact reflection reader and ordinary Canvas pass. No per-frame raster.
class Outcrop extends StaticPropSprite {
    constructor(id, tileX, tileY, left, top, width, height, paint) {
        super({ id, tileX, tileY, materialClass: 'stone',
            bounds: { left, top, right: left + width, bottom: top + height } });
        this.paint = paint;
    }

    _getCachedCanvas() {
        if (this._cacheCanvas) return this._cacheCanvas;
        if (typeof document === 'undefined') return null;
        const { left, top, right, bottom } = this.bounds;
        const x = this.x + left, y = this.y + top;
        const width = right - left, height = bottom - top;
        const p = raster(x, y, width, height, true);
        p.snow = this.snowBucket();
        this.paint(p);
        this._cacheCanvas = {
            x, y, canvas: canvasFor(new Uint8ClampedArray(p.pixels.buffer), width, height),
            occluder: canvasFor(p.surface, width, height),
        };
        return this._cacheCanvas;
    }

    releaseCache() {
        releaseCanvasBackingStore(this._cacheCanvas?.occluder);
        super.releaseCache();
    }

    draw(ctx) {
        const cached = this._getCachedCanvas();
        if (cached) ctx.drawImage(cached.canvas, cached.x, cached.y);
    }
}

export function buildQuarryCoastSprites(registry, snowBucket = () => 0) {
    if (registry?.revision !== VILLAGE_TERRAIN_REVISION) return [];
    const outcrops = [
        new Outcrop('quarry.aqueduct', -2.25, 34, -164, -190, 364, 282, promontory),
        new Outcrop('quarry.cape', 0.5, 41, -90, -164, 254, 218, cape),
        new Outcrop('quarry.benches', 10, 41.75, -122, -145, 250, 198, quarry),
    ];
    for (const outcrop of outcrops) outcrop.snowBucket = snowBucket;
    return outcrops;
}
