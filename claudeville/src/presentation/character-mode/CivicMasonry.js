// The Masterwork. These are world pixels, shared by the three renderers.
// Paint from the back to the front, once per terrain build. Ground coordinates
// use the same 2:1 lattice as the walk surface. No screen-space paths.
import { grain, ramp, stamp } from './WorldPixelStamp.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import { hangingGarden } from './CoastalGardens.js';
import { E2_SCULPTED_SITES, VILLAGE_TERRAIN_REVISION } from './SurfaceProjection.js';

export function hasCivicMasonry(registry) {
    return registry?.revision === VILLAGE_TERRAIN_REVISION;
}

const stone = ramp('ashlar'), slate = ramp('slate'), warm = ramp('plaza'), cool = ramp('plazaCool');
const brass = ramp('trimGold'), green = ramp('foliageDeep'), bloom = ramp('blossom');
const oak = ramp('timber'), pool = ramp('shallowWater'), deep = ramp('deepWater');
const crimson = ramp('clothCrimson'), sand = ramp('sand'), ink = stone[1];
const archive = E2_SCULPTED_SITES.archiveTerrace.elevationPx;
const command = E2_SCULPTED_SITES.commandKeepRise.elevationPx;

// Shift each course, alternate block lengths and put the wear on the nosing.
// A and B run *along* the two ground axes, in projected horizontal pixels.
function paving(a, b, shade = false) {
    const row = b >> 3;
    const length = [19, 13, 16, 22, 14][row % 5];
    const u = a + (row * 7) % 19;
    const seam = u % length, v = b & 7;
    const patch = grain(Math.floor(u / length), row);
    const stops = shade ? cool : warm;
    const body = 3 + (patch < 37 ? -1 : patch > 207 ? 1 : 0);
    if (v === 0 || seam === 0) return stops[shade ? 1 : 2];
    if (v === 1 && seam < length - 2 && (patch + seam) % 9) return shade ? cool[3] : stone[8];
    if (v === 7 && patch < 75) return stops[2];
    return stops[body];
}

// A mosaic on the promenade. Three woven streams turn into each other
// between pairs of border stones. The low contrast keeps silhouettes clear.
function frieze(a, b) {
    const cross = b - 681;
    if (Math.abs(cross) === 9) return stone[3];
    if (Math.abs(cross) === 8) return stone[8];
    const phase = a % 32;
    const bend = Math.round((Math.abs(phase - 16) - 8) * 0.65);
    if (cross === bend || cross === bend + 1) return cool[2];
    if (cross === -bend) return sand[2];
    return (a + b) % 7 === 0 ? stone[5] : warm[2];
}

// A three-leaf wave in lapis and ochre tesserae. Use the coordinates along
// the two rows of stones so the circular inlay lies flat in the pavement.
function inlay(a, b, color) {
    const dx = a - 315, dy = b - 642;
    const rr = dx * dx + dy * dy;
    if (rr > 33 * 33) return color;
    const r = Math.sqrt(rr);
    if (r > 32 || (r > 27 && r < 28)) return cool[1];
    if (r > 31 || (r > 26 && r < 27)) return sand[4];
    const turn = Math.atan2(dy, dx);
    if (r > 27) return Math.cos(18 * turn) > 0 ? cool[2] : sand[1];
    if (r <= 3) return r < 2 ? warm[1] : sand[4];
    const phase = Math.cos(3 * turn - r * 0.16);
    const seam = (a % 3 === 0 && b % 3 === 1);
    if (phase > 0.89 || phase < -0.94) return sand[seam ? 1 : 4];
    if (phase > 0) return r < 21 ? cool[seam ? 2 : 1] : warm[2];
    return sand[seam ? 1 : 2];
}

// Snow gathers against obstacles and in the corners of the terrace.
// Leave thin, meandering paths of worn stone across and down the court.
function drift(a, b, reach, bucket, dry) {
    const relief = grain(a >> 3, b >> 3) / 38 + grain(a >> 1, b >> 1) / 63;
    const depth = reach + 7 * bucket - 29 + relief;
    if (depth < 0) return dry;
    if (depth < 2) return snow[0];
    return snow[Math.min(4, Math.floor(depth / 7) + 1)];
}

function court(p, first, last, bucket) {
    // A fan of concentric limestone bands opens out from the entrance.
    // Leave the fountain's compass and the existing tidal cut intact.
    for (let y = first; y < last; y++) for (let x = -594; x < 110; x++) {
        const a = y + (x >> 1), b = y - (x >> 1);
        if (a < 80 || a >= 640 || b < 464 || b >= 720) continue;
        const shore = a < 112 ? 683 : a < 496 ? 715 : a < 560 ? 655 : 704;
        if (b >= shore) continue;
        const fanX = a - 480, fanY = b - 565;
        const radius2 = fanX * fanX + fanY * fanY;
        const walk = a >= 240 && a < 496 && b >= 512;
        const yard = a < 299 && b >= 584 && b < 694 && a > 112;
        if (!walk && !yard && radius2 > 146 * 146) continue;
        const r = Math.floor(Math.sqrt(radius2));
        const edge = Math.min(b - 510, shore - b);
        let color = paving(a, b, b < 618 && (a < 292 || a > 400));
        if (r <= 146 && r > 48) {
            const ring = (r + 5) % 37;
            if (ring === 0 || ring === 6 || ring === 36) color = stone[3];
            else if (ring === 1 || ring === 5) color = stone[8];
            else if (ring < 5) color = grain(a >> 3, b >> 3) > 215 ? sand[2] : sand[0];
            else if (ring === 7 || ring === 8) color = stone[5];
        }
        if (edge <= 3 || (a < 240 && b >= 689)) color = edge === 1 ? stone[3] : stone[7];
        // Cool contact shadows at the foot of each arcade.
        const fromWall = Math.min(a >= 80 && a <= 272 ? b - 592 : Infinity,
            a >= 400 && a < 594 ? b - 624 : Infinity);
        if (fromWall >= 0 && fromWall < 18) {
            color = fromWall < 3 ? stone[2] : fromWall < 8 ? cool[1] : cool[2];
        } else if (a < 280 && b < 632 && (b & 7) > 1) color = cool[2];
        if (a >= 265 && a < 430 && Math.abs(b - 681) <= 9) color = frieze(a, b);
        if (a > 281 && a < 349 && b > 608 && b < 676) color = inlay(a, b, color);
        if (bucket) {
            const trampled = Math.min(Math.abs(b - 648 + Math.sin(a / 33) * 5),
                Math.abs(a - 315 + Math.sin(b / 28) * 4), Math.abs(a - 460 + Math.sin(b / 36) * 5));
            const reach = Math.max(16 - (shore - b), 14 - Math.abs(fromWall), Math.min(14, trampled - 22));
            color = drift(a, b, reach, bucket, color);
        }
        if ((a - 480) ** 2 + (b - 672) ** 2 >= 23 ** 2) p.dot(x, y, color);
    }
}

// Top of a tile rectangle, plus the two faces toward the viewer.
function landing(p, u, v, across, along, h, bucket = 0) {
    for (let dx = -along; dx < across; dx++) {
        const x = u - v + dx;
        const back = ((u + v + Math.abs(dx)) >> 1) - h;
        const front = ((u + v + Math.min(2 * across - dx, 2 * along + dx)) >> 1) - h;
        for (let y = back; y < front; y++) {
            const edge = front - y;
            let color = paving(y + h + (x >> 1), y + h - (x >> 1), true);
            if (edge === 1) color = stone[8];
            if (edge === 2 || edge === 5) color = stone[5];
            if (edge === 3 || edge === 4) color = stone[7];
            if (bucket) color = drift(x >> 1, y, 12 - Math.min(edge, y - back), bucket, color);
            p.dot(x, y, color);
        }
    }
}

function wall(p, x0, y0, width, height, east, bays = 0) {
    const slope = east ? -1 : 1;
    for (let i = 0; i < width; i++) {
        const x = x0 + i, y = y0 + ((i * slope) >> 1);
        const u = bays ? (i + 0.5) % (width / bays) - width / bays / 2 : 0;
        const radius = Math.min(18, Math.floor(width / bays / 2) - 5);
        for (let j = 0; j < height; j++) {
            const row = Math.floor((j + 3) / 7);
            const size = [16, 13, 19, 16][row & 3], offset = i + 7 * row;
            const variation = grain(Math.floor(offset / size), row);
            const tone = (east ? 4 : 5) + (variation < 55 ? -1 : variation > 212 ? 1 : 0);
            const joint = (j + 3) % 7 === 0 || offset % size === 0;
            let color = stone[joint ? tone - 1 : tone];
            if (j === 0 || j === height - 1) color = ink;
            else if (j === 1 || j === height - 6) color = stone[east ? 5 : 7];
            else if (j < 4 || j === height - 5) color = stone[east ? 3 : 5];
            else if (j < 7 || j > height - 5) color = stone[east ? 2 : 3];
            if (bays && j > 5) {
                // Voussoirs over a recessed opening, then a return in shadow.
                const rise = Math.max(0, 29 - j), dist = Math.sqrt(u * u + rise * rise);
                if (dist < radius + 5) {
                    const radial = rise ? Math.floor(Math.atan2(u, rise) * 30 + 55) % 9 : (j + 2) % 8;
                    color = dist < radius ? ink : radial === 0 ? stone[2] : stone[u < 0 ? 5 : 7];
                    if (dist < radius - 1) {
                        const inset = Math.abs(u - (east ? 3 : -3));
                        color = inset > radius - 3 ? stone[2] : slate[0];
                        if (j > 22 && j < height - 2 && inset < radius - 6) {
                            // Bound volumes on two oak shelves. Leave the middle
                            // vault open as a deep, cool passage.
                            const book = grain(Math.floor((u + 21) / 3), j > 34 ? 2 : 1);
                            const shelf = j > 34 ? 42 : 33;
                            if (Math.floor(i / (width / bays)) % 3 !== 1) {
                                if (shelf - j <= 4 + book % 4 && j < shelf) {
                                    color = book < 60 ? oak[2] : book < 116 ? stone[3] : book < 170 ? slate[2] : oak[1];
                                    if (book > 205 && j === shelf - 2) color = brass[0];
                                }
                                if (j === shelf) color = oak[3];
                            }
                        }
                    }
                    if (dist >= radius + 4) color = stone[3];
                    if (j === 28 && Math.abs(u) >= radius - 1) color = stone[8];
                }
            }
            p.dot(x, y + j, color);
        }
    }
}

// Evergreen: snow caps the strand's head, two leaf courses per snow bucket.
function ivy(p, x, y, length, bucket) {
    for (let i = 0; i < length; i++) {
        const h = grain(i, x);
        const dx = x + ((h & 7) - 3) + (i >> 3);
        p.block(dx - 1, y + i, 4, 3, green[1]);
        p.block(dx, y + i, 3, 2, green[3 + (h >> 6)]);
        p.dot(dx, y + i, green[7]);
        if (i < bucket * 2) {
            p.block(dx, y + i, 3, 1, snow[i ? 2 : 3]);
        } else if (!bucket && h % 6 === 1) {
            p.block(dx + 1, y + i, 2, 2, bloom[0]);
            p.dot(dx + 1, y + i, bloom[3]);
        }
    }
}

// Stair treads project along the plan edge. The small flare opens the
// entrance toward the court. Each flight gains exactly one 24 px level.
function stairs(p, x0, y0, width, height, bucket, east = false) {
    const sign = east ? -1 : 1;
    const count = height / 4;
    for (let step = 0; step < count; step++) {
        const start = Math.round(step * 32 / 6), end = Math.round((step + 1) * 32 / 6);
        const flare = Math.floor(step * 0.65);
        for (let i = -flare; i < width + flare; i++) {
            const x = x0 + sign * i, y = y0 + (i >> 1) + step * 4;
            const side = i < 3 - flare || i >= width - 3 + flare;
            const seam = ((i + 54 + (step % 3) * 5) % 16) === 0;
            const wear = Math.min(i + flare, width + flare - 1 - i);
            const tread = side ? stone[5] : seam ? stone[6] : stone[7];
            const surface = bucket ? drift(i, start, 12 - wear, bucket, tread) : tread;
            for (let d = start; d < end; d++) {
                p.block(x - sign * d, y + (d >> 1), 1, 2, surface);
            }
            for (let j = 0; j <= 4; j++) {
                const shade = east ? 1 : 0;
                let color = j === 0 ? stone[8] : j === 4 ? stone[2] : stone[(seam ? 3 : 4) - shade];
                if (side) color = j === 0 ? sand[3] : stone[4 - shade];
                if (surface !== tread && !j) color = snow[1];
                p.dot(x - sign * end, y + (end >> 1) + j, color);
            }
        }
    }
}

function sconce(p, x, y) {
    p.block(x - 1, y - 8, 3, 8, ink);
    p.block(x - 4, y - 2, 9, 3, ink);
    p.block(x - 3, y, 7, 9, ink);
    p.block(x - 2, y, 5, 7, brass[0]);
    p.block(x - 1, y + 1, 3, 5, brass[2]);
    p.dot(x, y - 3, brass[1]);
}

// Shared by the cut-stone recesses and the night-light collector.
const QUAY_LAMPS = [-395, -286].map(x => ({ x, y: 466 + ((x + 444) >> 1), height: 26 }));
export const CIVIC_LAMPS = Object.freeze([
    { x: -488, y: 322 }, { x: -392, y: 370 }, { x: -200, y: 410 }, ...QUAY_LAMPS,
]);

// The water mask uses the same stepped diamonds as the masonry. Test
// against the finished stamp as later spill cheeks and ivy can cross a lip.
export function forEachSpringPool(visit) {
    for (let n = 0; n < 3; n++) {
        const x = -576 - 32 * n, y = 270 + 33 * n, height = 50 - n * 17;
        visit(x, y, height, n);
    }
}

function spring(p, bucket) {
    // Cut-water buttresses descend with the three sluices. Leave the middle
    // of the spill faces free for the animated water and its wet cheeks.
    landing(p, 16, 560, 32, 32, 50);
    wall(p, -544, 270, 32, 50, true);
    forEachSpringPool((x, y, height, n) => {
        wall(p, x, y + 16, 32, height, true);
        for (let dx = -32; dx < 32; dx++) {
            const reach = 16 - (Math.abs(dx) >> 1);
            for (let dy = -reach; dy < reach; dy++) {
                const a = dy + (dx >> 1), b = dy - (dx >> 1);
                const lip = Math.abs(a);
                let color = pool[grain((x + dx) >> 2, dy) < 30 ? 2 : 1];
                if (b < -8 || lip >= 8) color = pool[0];
                if (b <= -9 && Math.abs(a) < 8) {
                    color = grain(dx >> 1, n) < 114 ? pool[2] : deep[2];
                } else if (Math.abs(a) < 6 && (a + b + n) % 7 === 0) color = pool[2];
                if (lip === 10) color = deep[1];
                if (lip > 10) color = lip === 15 ? stone[4] : stone[7];
                p.dot(x + dx, y + dy, color);
            }
        }
    });
    // Wet stone along the sluice. Echo the spill lips in the masonry
    // instead of leaving three disconnected, identical rectangles.
    for (let i = 0; i < 3; i++) {
        const x = -576 - 32 * i, y = 286 + 33 * i;
        for (let q = 1; q < 32; q++) {
            const top = y - (q >> 1);
            const height = 50 - 17 * i;
            p.dot(x + q, top, stone[2]);
            p.dot(x + q, top + 2, stone[6]);
            p.dot(x + q, top + height - 2, deep[1]);
            if (q > 6 && q < 25 && i < 2) {
                const end = height - 6;
                const curve = Math.floor(Math.sqrt(81 - (q - 16) ** 2));
                for (let h = end - curve - 6; h < end; h++) {
                    const arch = h === end - curve - 6 || q === 7 || q === 24;
                    p.dot(x + q, top + h, arch ? stone[6] : q < 12 ? stone[2] : slate[1]);
                }
            }
        }
        ivy(p, x + 7, y - 6, 13 + i, bucket);
    }
    ivy(p, -554, 271, 22, bucket);
    ivy(p, -578, 304, 12, bucket);
}

function embankment(p) {
    // Walkway along the canal. A broken, two-pixel foam line picks up each
    // projecting pier, leaving the open channel for the water simulation.
    for (let i = 0; i < 223; i++) {
        const x = -444 + i, y = 495 + (i >> 1);
        const pier = i % 54 < 8;
        const cap = pier ? -18 : -12;
        for (let j = cap; j < -3; j++) {
            const edge = j === cap || j === -4;
            let color = edge ? stone[2] : j === cap + 1 ? stone[8] : stone[5];
            if (!pier && j > cap + 3 && i % 9 > 3) continue;
            if (pier && j > cap + 4) color = (i % 54) < 4 ? stone[6] : stone[4];
            p.dot(x, y + j, color);
        }
        for (let j = -3; j < 9; j++) {
            let color = stone[j < -1 ? 7 : j === -1 ? 8 : j === 0 ? 2 : j < 5 ? 5 : 3];
            if (j >= 0 && (i + 5) % 13 === 0) color = stone[3];
            if (pier) color = j < -1 ? stone[8] : j < 5 ? stone[6] : stone[4];
            if (j >= 7) color = grain(i >> 2, j) < 100 ? pool[1] : deep[1];
            p.dot(x, y + j, color);
        }
    }
}

function archiveTerrace(p, bucket) {
    embankment(p);
    for (const { x, y } of QUAY_LAMPS) {
        p.block(x - 2, y + 4, 5, 12, ink);
        ivy(p, x + 6, y + 19, 10, bucket);
    }
    spring(p, bucket);
    landing(p, 80, 464, 192, 128, archive, bucket);
    landing(p, 272, 464, 64, 96, archive, bucket);
    wall(p, -512, 336 - archive, 192, archive, false, 4);
    wall(p, -320, 432 - archive, 32, archive, true);
    wall(p, -224, 448 - archive, 96, archive, true, 2);
    stairs(p, -288, 416 - archive, 64, archive, bucket);
    for (const lamp of CIVIC_LAMPS) sconce(p, lamp.x, lamp.y);
    for (const [x, length] of [[-509, 25], [-502, 12], [-464, 18], [-457, 9], [-418, 30], [-369, 14], [-326, 18]]) {
        ivy(p, x, 332 - archive + ((x + 512) >> 1), length, bucket);
    }
}

// Plant the arcade piers, keeping the lamps and stair openings clear.
const GARDENS = [
    [-504,286,12,31], [-463,306,12,28], [-414,331,14,35], [-365,356,8,23],
    [-325,376,13,28], [-101,543,8,14], [-41,573,12,18],
    [-604,315,8,15], [-549,264,12,21], [-422,492,9,17], [-317,543,13,16],
];

// The gardens once more, each as an image of its own, for the lamplit redraw
// (`_terrainSurfaceOverlays`): blooms painted into the paving take a lamp's
// pool as paving and lose their colour. One set is kept per season and snow.
let gardenSet = null;
export function civicGardenImages(registry, season = 'summer', bucket = 0) {
    if (!hasCivicMasonry(registry) || typeof document === 'undefined') return [];
    const key = season + bucket;
    if (gardenSet?.key !== key) {
        for (const item of gardenSet?.images || []) releaseCanvasBackingStore(item?.image);
        gardenSet = { key, images: GARDENS.map(([x, y, w, d]) => {
            const layer = stamp(x - w - 6, y - w - 6, 2 * w + 14, 2 * w + d + 14);
            hangingGarden(layer, x, y, w, d, season, bucket);
            const image = document.createElement('canvas');
            image.width = layer.width;
            image.height = layer.height;
            layer.draw(image.getContext('2d'), -layer.left, -layer.top);
            return { image, x: layer.left, y: layer.top, footY: y + d };
        }) };
    }
    return gardenSet.images;
}

function commandTerrace(p, season, bucket) {
    landing(p, 400, 432, 192, 192, command, bucket);
    wall(p, -224, 512 - command, 192, command, false);
    wall(p, -32, 608 - command, 192, command, true);
    stairs(p, -224, 512 - command, 96, command, bucket);
    stairs(p, 0, 592 - command, 32, command, bucket, true);
    for (const [x, y, w, d] of GARDENS) hangingGarden(p, x, y, w, d, season, bucket);
}

// The maintenance bake takes one operation per idle turn. A cold build and
// deterministic tests consume the same steps synchronously.
export function civicMasonrySteps(registry, blit, season = 'summer', bucket = 0) {
    if (!hasCivicMasonry(registry)) return [];
    let layer;
    const steps = [() => { layer = stamp(-672, 156, 838, 540); }];
    for (let row = 312; row < 666; row += 48) {
        steps.push(() => court(layer, row, Math.min(row + 48, 666), bucket));
    }
    return [...steps, () => archiveTerrace(layer, bucket), () => commandTerrace(layer, season, bucket), () => {
        blit(layer);
        layer = null;
    }];
}

// Preserve the authored abutments, four flame anchors and walk profile.
// Both the terrain and the depth-sliced foreground take the very same span.
const spanCache = new WeakMap();
const vaultMasks = new WeakMap();

export function civicVaultMask(image) {
    return vaultMasks.get(image);
}

// The foreground parapet replays these rows after the water pass. Lift the
// flat shadow out of the shared image and let the coast paint the return.
function openVault(canvas, ctx) {
    if (!ctx.getImageData) return;
    const w = 85, h = 54;
    const image = ctx.getImageData(114, 110, w, h);
    const data = image.data;
    // The same ink outlines individual stones. Only the largest connected
    // patch is the underside of the arch.
    const ink = new Uint8Array(w * h);
    for (let i = 0; i < ink.length; i++) {
        const o = i * 4;
        if (data[o] === 25 && data[o + 1] === 23 && data[o + 2] === 34 && data[o + 3]) ink[i] = 1;
    }
    let vault = [];
    for (let i = 0; i < ink.length; i++) {
        if (!ink[i]) continue;
        const patch = [i];
        ink[i] = 0;
        const visit = n => {
            if (!ink[n]) return;
            ink[n] = 0;
            patch.push(n);
        };
        for (let k = 0; k < patch.length; k++) {
            const at = patch[k];
            if (at % w) visit(at - 1);
            if (at % w < w - 1) visit(at + 1);
            visit(at - w);
            visit(at + w);
        }
        if (patch.length > vault.length) vault = patch;
    }
    const mask = new Uint8Array(canvas.width * canvas.height);
    for (const at of vault) {
        mask[(Math.floor(at / w) + 110) * canvas.width + at % w + 114] = 1;
        data[at * 4 + 3] = 0;
    }
    vaultMasks.set(canvas, mask);
    ctx.putImageData(image, 114, 110);
}

const snow = ramp('snow');

function crossing(p, season, bucket) {
    // Deck crown measured at the five post pairs. The rear coping and the
    // near balustrade share the walk's changing slope up to the keystone.
    const heights = [130, 109, 88, 72, 59];
    const pier = [0, 29, 60, 89, 118];
    const crown = i => {
        const k = i < 29 ? 0 : i < 60 ? 1 : i < 89 ? 2 : 3;
        return Math.round(heights[k] + (heights[k + 1] - heights[k]) * (i - pier[k]) / (pier[k + 1] - pier[k]));
    };
    for (let i = 0; i <= 126; i++) {
        const x = i + 54, y = crown(i);
        for (let j = 0; j <= 40; j++) {
            const tile = Math.floor((i + ((j >> 3) & 1) * 6) / 12);
            const joint = (i + ((j >> 3) & 1) * 6) % 12 === 0;
            const weathered = grain(tile, j >> 3);
            let color = stone[weathered < 70 ? 6 : 7];
            if (!(j & 7) || joint) color = stone[4];
            else if ((j & 7) === 1) color = stone[8];
            if (j < 8 || j > 34) color = stone[j < 2 || j > 37 ? 2 : 4];
            if (j === 8 || j === 33) color = brass[0];
            if (j === 9 || j === 32) color = sand[2];
            if (i > 117) color = (i % 4 === 0) ? stone[3] : stone[6];
            if (bucket) color = drift(i, j, 8 - Math.min(j, 40 - j), bucket, color);
            p.block(x + j, y + (j >> 1), 1, 2, color);
        }
        if (i > 118) continue;
        for (let d = 1; d <= 27; d++) {
            const notch = i % 8;
            let color = d <= 2 || notch === 0 ? stone[2] : notch === 1 ? stone[7] : stone[4];
            if (d > 6 && d < 20 && notch < 4) color = slate[1];
            if (d === 5 || d === 20) color = stone[7];
            if (d >= 21) color = d === 21 || d === 27 ? ink : d >= 25 ? stone[8] : stone[5];
            if (bucket && d === 26) color = snow[3];
            p.dot(x, y - d, color);
        }
    }
    for (let i = 0; i < 25; i++) for (let j = 0; j < 39; j++) {
        const x = 55 - i + j, y = 129 + (j >> 1) + (i >> 1) + 4 * Math.floor(i / 5);
        const top = i % 5 === 4;
        const seam = (j + 5 * Math.floor(i / 5)) % 13 === 0;
        p.block(x, y, 1, top ? 6 : 2, top ? stone[4] : seam ? stone[5] : stone[7]);
        if (top) {
            p.dot(x, y, stone[8]);
            p.dot(x, y + 4, ink);
        }
        if (j === 0 || j === 38) p.block(x, y, 1, top ? 6 : 2, stone[2]);
    }
    // Cut stones radiate from the arch opening. Its inner return catches
    // a broken line of reflected blue just below the keystone.
    for (let i = 0; i <= 118; i++) {
        const x = i + 94, y = crown(i) + 20;
        const u = (x - 156) / 43;
        const soffit = Math.round(146 - (x - 156) * 0.5 - 32 * Math.sqrt(Math.max(0, 1 - u * u)));
        const base = Math.abs(u) < 1 ? soffit + 2 : y + 9;
        for (let j = y - 4; j <= base; j++) {
            const d = soffit - j, row = j + (i >> 1);
            const joint = (i + 4 * (row >> 2)) % 11 === 0;
            let color = stone[joint || !(row % 5) ? 2 : (row & 1) ? 4 : 3];
            if (d < 9 && Math.abs(u) < 1) color = d < 0 ? slate[1] : d === 0 || d === 8 ? ink
                : (i + Math.round(d * u)) % 8 === 0 ? stone[3] : d < 3 ? stone[4] : stone[6];
            if (j <= y - 2) color = j === y - 4 ? stone[7] : stone[2];
            if (j === base) color = ink;
            p.dot(x, j, color);
        }
        for (let j = 0; j <= 22; j++) {
            const b = i % 7;
            let color = (b === 0 || j === 4) ? stone[2] : b === 1 ? stone[6] : stone[4];
            if (j > 5 && j < 16 && b <= 3) color = stone[b === 3 ? 2 : 1];
            if (j > 15) color = j === 16 || j === 22 ? ink : j >= 20 ? stone[8] : stone[4];
            if (j === 18) color = brass[0];
            if (bucket && j === 21) color = snow[3];
            p.dot(x, y - j, color);
        }
    }
    for (const offset of [0, 40]) for (const i of pier) {
        const x = 54 + i + offset, y = crown(i) + offset / 2;
        const large = i === 0 || i === 118, half = large ? 7 : 4;
        const top = large ? (i === 0 ? 103 : 35) + offset / 2 : y - (offset ? 24 : 29);
        for (let dx = -half; dx <= half; dx++) {
            const cap = Math.abs(dx) >> 1;
            const side = Math.abs(dx) === half;
            const tone = dx < 0 ? 6 : 4;
            const high = top + cap, bottom = y + (large ? 5 : 1) - cap;
            for (let j = high; j <= bottom; j++) {
                let color = stone[tone];
                if (j === high || j === bottom || side) color = ink;
                else if (j < high + 3) color = bucket ? snow[3] : stone[8];
                else if (j === high + 4 || j === bottom - 4) color = stone[2];
                else if (j === high + 5 || j === bottom - 3) color = brass[0];
                else if (dx === 0) color = stone[7];
                else if (large && j >= high + 9 && j < bottom - 6 && Math.abs(dx) >= 3) color = stone[tone - 1];
                p.dot(x + dx, j, color);
            }
        }
        if (large) {
            p.block(x - 3, top - 1, 7, 3, ink);
            p.block(x - 2, top - 1, 5, 2, brass[0]);
        } else {
            p.block(x - 2, top - 3, 5, 4, stone[2]);
            p.block(x - 1, top - 3, 3, 3, brass[1]);
            p.dot(x - 1, top - 3, sand[4]);
        }
    }
    // Keep the original flame and its matching emission mask above the
    // near stone post. This one burns against the deck, not open sky.
    for (let j = 0; j < 14; j++) {
        const lo = j < 5 ? 91 : 90;
        p.block(lo, 108 + j, j < 5 ? 4 : 9, 1, 0);
    }
    hangingGarden(p, 104, 131, 8, 23, season, bucket);
    hangingGarden(p, 202, 78, 7, 18, season, bucket);
}

export function civicSpanImage(source, season = 'summer', bucket = season === 'winter' ? 2 : 0) {
    if (!source || source.width !== 256 || source.height !== 208 || typeof document === 'undefined') return source;
    const entry = spanCache.get(source);
    if (entry?.season === season && entry.bucket === bucket) return entry.canvas;
    const canvas = document.createElement('canvas');
    canvas.width = source.width;
    canvas.height = source.height;
    const ctx = canvas.getContext('2d');
    if (!ctx?.createImageData) return source;
    ctx.drawImage(source, 0, 0);
    const layer = stamp(0, 0, 256, 208);
    crossing(layer, season, bucket);
    layer.draw(ctx);
    openVault(canvas, ctx);
    releaseCanvasBackingStore(entry?.canvas);
    spanCache.set(source, { season, bucket, canvas });
    return canvas;
}

// A small slanted lectern beneath the Archive and a broad dispatch chest at
// Command. Both draw as separate depth-sorted props, like the original stalls.
export const CIVIC_FURNITURE = Object.freeze([
    ['lectern', 4.73, 18.81], ['lectern', 7.76, 18.81], ['lectern', 10.25, 16.65],
    ['dispatch', 17.35, 19.18],
    ['cypress', 2.64, 18.08], ['cypress', 8.24, 18.23], ['cypress', 18.17, 19.14],
]);

function topiary(p) {
    for (let dx = -9; dx <= 9; dx++) {
        const cap = Math.abs(dx) >> 1;
        for (let j = 0; j <= 14; j++) {
            const edge = j === 1 || j === 11 || j === 14;
            const shade = dx < 0 ? 6 : 4;
            const color = edge || Math.abs(dx) === 9 ? ink : stone[j === 12 || j === 2 ? shade + 1 : shade];
            p.dot(dx, -j - cap, color);
        }
        if (Math.abs(dx) < 7) p.block(dx, -16, 1, 3, oak[0]);
    }
    for (let j = 0; j < 38; j++) {
        const w = Math.min(7, Math.floor((38 - j) * 0.24), j + 2);
        for (let i = -w; i <= w; i++) {
            const k = grain(i, j >> 1);
            const side = Math.abs(i) === w;
            if (side && j < 31 && k < 66) continue;
            const tone = 2 + (i < 1 ? 2 : 0) + (k >> 7) + ((j + i) % 5 === 0 ? 1 : 0);
            p.dot(i, -17 - j, green[side ? 0 : tone]);
        }
    }
}

function table(p, dispatch) {
    const size = dispatch ? 16 : 11, rise = dispatch ? 15 : 13;
    for (let i = -size; i <= size; i++) {
        const depth = (Math.abs(i) >> 1);
        const side = Math.abs(i) === size;
        const tilt = dispatch ? 0 : (i >> 2);
        const top = -rise + tilt - size + depth;
        for (let y = top; y <= -depth; y++) {
            const front = -depth - rise + tilt;
            if (y <= front) {
                const color = y === top ? ink : y === front ? brass[0] : oak[(i & 3) === 0 ? 2 : 3];
                p.dot(i, y, color);
            } else if (dispatch || Math.abs(i) >= size - 2 || Math.abs(i) < 2 || y < front + 4) {
                const trim = y === front + 3 || y === -depth - 2;
                p.dot(i, y, side || y === -depth ? ink : trim ? brass[0] : oak[i < 0 ? 2 : 1]);
            }
        }
    }
    if (dispatch) {
        p.block(-2, -13, 5, 6, ink);
        p.block(-1, -12, 3, 4, brass[1]);
        p.block(-9, -25, 18, 6, oak[1]);
        p.block(-8, -26, 16, 5, sand[3]);
        for (let i = 0; i < 5; i++) {
            p.dot(-7 + i, -26 + i, oak[2]);
            p.dot(6 - i, -26 + i, oak[2]);
        }
        p.block(-2, -24, 4, 3, crimson[1]);
    } else {
        // Raised spine, two leaves, a ribbon, fine lines of ink.
        for (let x = -8; x <= 8; x++) {
            const y = -24 + (x >> 2) + (Math.abs(x) >> 2);
            p.block(x, y, 1, 7, x === 0 ? oak[1] : sand[4]);
            if (Math.abs(x) > 1 && Math.abs(x) < 7) {
                p.dot(x, y + 2, oak[2]);
                p.dot(x, y + 4, oak[2]);
            }
        }
        p.block(1, -19, 1, 6, crimson[1]);
    }
}

export function drawCivicFurniture(ctx, x, y, kind) {
    const p = stamp(-18, -56, 37, 60);
    for (let i = -13; i <= 13; i++) {
        const half = Math.floor((14 - Math.abs(i)) / 2);
        p.block(i, -3 - half, 1, half * 2, stone[2]);
    }
    if (kind === 'cypress') topiary(p);
    else table(p, kind === 'dispatch');
    p.draw(ctx, Math.round(x), Math.round(y));
}
