// The Archive's stone pines lean inland. Beneath the ash, the slate runs
// into the lagoon in the same direction as the roots. Build both once per
// season from small, binary stamps so the silhouette survives survey zoom.
import { WORLD_TREE } from '../../config/scenery.js';
import { grain, ramp, stamp } from './WorldPixelStamp.js';

const leaf = ramp('foliageDeep'), tip = ramp('foliageSun'), gold = ramp('willowGold');
const rock = ramp('cliff'), bark = ramp('timber'), sand = ramp('sand'), snow = ramp('snow');
const pink = ramp('blossom'), pearl = ramp('blossomIvory'), pool = ramp('shallowWater');
const moss = ramp('tideline'), barkLight = ramp('leafMarcescent');

// Tapered limbs, with a rim of sun on the elbow and interrupted heartwood.
// Traverse from the root to the tip so the knuckles overlap at the forks.
function limb(p, path, seed) {
    for (let j = 1; j < path.length; j++) {
        const [x0, y0, r0] = path[j - 1], [x1, y1, r1] = path[j];
        const dx = x1 - x0, dy = y1 - y0;
        const span = Math.max(Math.abs(dx), Math.abs(dy));
        const steep = Math.abs(dy) > Math.abs(dx);
        for (let i = 0; i <= span; i++) {
            const t = i / span;
            const x = Math.round(x0 + dx * t), y = Math.round(y0 + dy * t);
            const w = Math.round(r0 + (r1 - r0) * t);
            const ridge = Math.round(Math.sin((i + seed) * 0.31));
            for (let k = -w; k <= w; k++) {
                const r = grain(k + seed, (i + seed) >> 2);
                const light = k < ridge - 1;
                const tone = Math.abs(k) === w ? bark[0] : k === 1 + ridge || r < 22 ? bark[1]
                    : light && k === 1 - w ? barkLight[r > 120 ? 4 : 3]
                    : light ? bark[2 + (r >> 7)] : bark[1 + (r >> 7)];
                p.dot(steep ? x + k : x, steep ? y : y + k, tone);
            }
        }
    }
}

// One flattened spray. The small broken lobes have their own light edge,
// but get darker under neighbouring branches. Same leaf profile in snow.
function spray(p, cx, cy, w, h, seed, shade, bucket) {
    for (let x = -w; x <= w; x++) {
        const u = x / w;
        const core = Math.sqrt(1 - u * u);
        const cut = grain((x + seed) >> 2, seed + 9);
        const rag = grain(x, seed);
        const rise = Math.round(h * core * 0.72 + (cut >> 6) - 1.5 - u * 1.2);
        const foot = Math.round(h * core * 0.42 + (rag >> 6) - 1);
        const cap = bucket ? Math.round((cut % 5 + 1) * bucket / 5) : 0;
        for (let y = -rise; y <= foot; y++) {
            const line = y + rise, base = foot - y;
            const noise = grain((x + y) >> 1, seed + (y >> 1));
            const split = grain(x, y + seed);
            if ((base === 0 || line === 0) && split < 56) continue;
            const edge = line < 2 || (noise > 189 && line < h / 2);
            const tone = 4 + (noise >> 6) - Math.floor(line * 5 / h + u + 0.5) - shade;
            let c = leaf[Math.min(7, Math.max(0, tone))];
            if (base === 0 && !edge) c = leaf[0];
            if (edge && tone >= 4) c = tip[Math.min(7, tone + (split > 191 ? 1 : 0))];
            if (line < cap && base > 0) c = snow[line === 0 ? 3 : noise > 160 ? 2 : 1];
            p.dot(cx + x, cy + y, c);
        }
        if (rag > 208) p.block(cx + x, cy - rise - 2, 2, 1, cap ? snow[2] : tip[6 - shade]);
    }
}

function cloud(p, x, y, w, h, seed, shade, bucket) {
    spray(p, x, y, w, h, seed, shade + 1, bucket);
    for (let i = 0; i < 9; i++) {
        const r = grain(i, seed);
        const dx = Math.round((i - 4) * w * 0.2);
        const dy = Math.round((r / 255 - 0.74) * h - (4 - Math.abs(i - 4)) * 0.6);
        spray(p, x + dx, y + dy, Math.round(w * (0.19 + (r & 3) * 0.049)), Math.round(h * 0.57),
            seed + i * 13, shade + (dy > 0 ? 1 : 0), bucket);
    }
}

// Each foot is on a non-walk tile. The broadest crown grows out over water,
// behind the stair and its visitors, clear of the Archive's roofline.
export const STONE_PINES = Object.freeze([
    { tileX: 9.69, tileY: 12.18, mirror: false },
    { tileX: 1.26, tileY: 16.83, mirror: true },
]);
export const PINE_BOUNDS = Object.freeze({ left: -110, right: 110, top: -147, bottom: 10 });

export function stonePine(mirror, bucket) {
    const { left, top, right, bottom } = PINE_BOUNDS;
    const layer = stamp(left, top, right - left, bottom - top);
    // A second, smaller silhouette leans in the other direction.
    const p = mirror ? {
        dot(x, y, c) { layer.dot(Math.round(-x * 0.78), Math.round(y * 0.84), c); },
        block(x, y, w, h, c) { layer.block(Math.round(-x * 0.78), Math.round(y * 0.84), w, h, c); },
    } : layer;
    for (let x = -17; x < 18; x++) {
        const h = Math.round(4 * (1 - x * x / 300));
        p.block(x, -h, 1, h * 2, leaf[1]);
    }
    const boughs = [
        [[0,-2,9],[-6,-16,7],[-7,-35,6],[-16,-53,6],[-19,-71,5],[-31,-90,4],[-35,-114,2]],
        [[-8,-31,5],[-22,-50,4],[-45,-56,3],[-64,-70,2],[-68,-88,1]],
        [[-29,-52,3],[-42,-67,2],[-47,-85,2],[-57,-95,1]],
        [[-17,-60,5],[-2,-74,4],[19,-81,3],[29,-97,1]],
        [[-12,-63,3],[-3,-82,2],[-9,-106,1]],
        [[-26,-82,3],[-43,-92,2],[-54,-114,1]],
        [[12,-79,2],[33,-81,2],[46,-92,1]],
        [[-11,-39,4],[-2,-55,2],[-2,-66,1]],
        [[-3,-8,4],[-14,-2,2],[-25,1,0]], [[0,-6,4],[10,0,3],[18,4,0]], [[0,-5,4],[-3,4,2],[-8,7,0]],
    ];
    for (const [i, limbPath] of boughs.entries()) limb(p, limbPath, 17 * i + 91);
    // Dark lower tables are separated by small windows through the canopy.
    const tiers = [
        [-64,-79,29,12,1],[-23,-88,27,14,2],[40,-94,23,11,1],
        [-51,-94,32,14,1],[10,-99,35,15,0],[-38,-110,42,17,0],
        [-11,-116,26,12,0],[-69,-87,26,10,0],[20,-83,17,9,1],[-10,-68,16,8,2],
    ];
    for (const [i, [x, y, w, h, shade]] of tiers.entries()) {
        if (mirror && i === 7) continue;
        cloud(p, x, y, w, h, i * 119 + (mirror ? 33 : 1), shade, bucket);
    }
    return layer;
}

// Tumbling alyssum, pink saxifrage and darker plants on the reverse face.
// In winter only the evergreen runners and their snow caps remain.
export function hangingGarden(p, cx, cy, width, drop, season, bucket) {
    const petals = season === 'autumn' ? gold : season === 'spring' ? pearl : pink;
    for (let i = -width; i <= width; i += 3) {
        const r = grain(cx + i, cy);
        const length = Math.round(drop * (1 - Math.abs(i) / (width + 1)) * (0.25 + r / 340));
        for (let j = length; j >= 0; j--) {
            const v = grain(cx + i, cy + j);
            const x = cx + i + Math.round(Math.sin(j * 0.42 + i) * 2) + (v & 1);
            const y = cy + j - (v >> 7) + Math.floor(i * 0.5);
            p.block(x, y, 3, 3, leaf[1]);
            p.block(x - 1, y, 3, 2, leaf[3 + ((v >> 5) % 3)]);
            if ((r + j) % 4) p.dot(x - 1, y, tip[6]);
            if (bucket && j < bucket) p.block(x - 1, y - 1, 3, 2, snow[2 + (r & 1)]);
            else if (season !== 'winter' && j < length - 1 && v < 96) {
                const k = season === 'autumn' ? 3 : 0;
                p.block(x, y - 1, 3, 3, petals[k]);
                p.block(x - 1, y - 1, 2, 2, petals[k + 2]);
                p.dot(x, y - 2, petals[k + 3]);
            }
        }
    }
    // Sunlit clusters gather in the soil on the coping. Space their centres
    // unevenly to avoid stripes and keep the trailing shoots mostly green.
    if (season === 'winter' || bucket) return;
    for (let n = -width + 1; n <= width; n += 3) {
        const x = cx + n, y = cy + (n >> 1) - 1 - (grain(cx, n) % 4);
        const k = season === 'autumn' ? 3 : 0;
        p.block(x - 1, y + 1, 5, 4, leaf[2]);
        p.block(x - 2, y, 5, 3, tip[4]);
        if (grain(n, cy) < 58) continue;
        p.block(x, y, 3, 3, petals[k]);
        p.block(x + 1, y - 1, 3, 2, petals[k + 1]);
        p.block(x - 1, y - 1, 2, 2, petals[k + 2]);
        p.dot(x, y - 2, petals[k + 3]);
    }
}

// The light shears along misaligned joints, leaving small black clefts.
// A tide stain and a broken rim follow the same foot as each rock face.
function ledge(p, x, y, w, h, seed, bucket) {
    const ridge = 0.22 + (seed % 5) / 10;
    for (let i = -w; i <= w; i++) {
        const u = i / w, f = (u + 1) / 2, edge = Math.abs(u);
        const crest = Math.min(1, f / ridge, (1 - f) / (1 - ridge));
        const r = grain((i >> 2), seed);
        const belly = Math.round(y + h * (0.22 - edge * 0.32) + (r >> 7));
        const shoulder = Math.min(1, (1 - edge) * 4);
        const height = Math.round(h * (0.1 + 0.27 * shoulder + 0.62 * crest) + (r >> 6));
        const roof = Math.round(height * (0.12 + 0.24 * crest));
        const bright = f < ridge + (r - 127) / 1400;
        for (let j = 0; j <= height; j++) {
            const streak = grain((i + (j >> 1)) >> 2, seed);
            const fleck = grain(i, j + seed);
            const cut = streak < 43 || fleck < 18 ? 1 : 0;
            let c = rock[(bright ? 3 : 2) - cut];
            if (j === 0 || edge === 1) c = rock[0];
            else if (j < 3 || j * 5 < height) c = moss[1 + (streak >> 7)];
            else if (height - j <= roof) {
                c = rock[(bright ? 5 : 4) - cut];
                if (height - j === roof && bright) c = sand[3];
                if ((r > 173 && crest > 0.31) || (r > 88 && height === j)) c = leaf[4 + (streak >> 6)];
                if (height - j < bucket) c = snow[bright ? 3 : 1];
            } else if (streak < 14 || j === height - roof - 1) c = rock[1];
            else if (j === height - roof - 2 && i % 4) c = rock[bright ? 4 : 3];
            if (j === height && bucket === 0) c = rock[0];
            if (j === height - 1 && bucket === 0 && bright && fleck > 37) c = sand[3];
            if (j > 0 && j < height - roof && Math.abs(f - ridge) < 0.04 && fleck > 60) c = rock[4];
            if (j === 3 && grain(i >> 2, y) < 125) c = moss[3];
            p.dot(x + i, belly - j, c);
        }
        if (seed % 3 && grain(i >> 1, seed) < 105) p.dot(x + i + 1, belly + 1, pool[2]);
    }
}

export function ashSkerry(season, bucket) {
    const { centerX, centerY } = WORLD_TREE.islet;
    const p = stamp(-151, -84, 302, 176);
    // The green turf reaches the shore on the open south-east sandbar.
    const ledges = [
        [-39,-47,33,15],[26,-49,47,16],[68,-37,37,30],[100,-25,14,17],
        [-106,-24,23,25],[-77,-17,29,38],[-119,0,20,20],[-90,8,27,25],
        [-106,17,11,12],[-75,37,17,18],[-55,41,20,11],[94,11,24,28],
        [115,17,18,12],[79,29,14,12],[65,36,10,7],[103,42,9,6],
        [-46,54,20,16],[-25,57,17,11],[-9,68,19,9],[-27,70,6,5],
        [-139,-10,6,8],[123,-14,7,8],[139,-16,4,5],[50,61,7,4],
    ];
    for (const [i, [x, y, w, h]] of ledges.entries()) ledge(p, x, y, w, h, i + 13, bucket);
    const roots = [
        [[-7,0,7],[-35,8,5],[-52,23,3],[-77,27,2],[-85,32,0]],
        [[-32,2,7],[-56,7,6],[-71,-2,4],[-84,-1,2],[-96,6,0]],
        [[10,6,6],[40,20,4],[56,16,2],[76,23,0]],
        [[45,9,4],[64,2,3],[81,7,1],[88,6,0]],
        [[2,15,6],[-8,29,4],[-28,39,3],[-33,48,2],[-46,54,0]],
        [[-7,28,3],[0,36,3],[-5,47,1],[-1,53,0]],
        [[15,15,6],[23,31,4],[45,37,2],[50,46,0]],
    ];
    for (const [i, path] of roots.entries()) limb(p, path, i + 4);
    for (const [x, y, w] of [[-80,-12,17],[79,-11,18],[64,12,10],[-57,17,13],[-27,43,10]]) {
        spray(p, x, y, w, 9, x, 1, bucket);
        hangingGarden(p, x - 4, y, w - 4, 12, season, bucket);
    }
    return { layer: p, x: centerX, y: centerY };
}
