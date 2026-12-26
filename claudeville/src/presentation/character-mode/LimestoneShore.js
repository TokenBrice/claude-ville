// The exposed beds of the north capes, the southern tide steps and the
// wind-carved arch offshore. All coordinates are integer world pixels.
import { ART_RAMPS } from '../../config/artPalette.js';
import { snowCovers } from './WorldPixelStamp.js';

const ramp = name => ART_RAMPS[name].map(hex => {
    const n = parseInt(hex.slice(1), 16);
    return [n >> 16, n >> 8 & 255, n & 255];
});
const rock = ramp('cliff'), lime = ramp('ashlar'), wet = ramp('tideline');
const slate = ramp('slate'), pine = ramp('foliageDeep'), sand = ramp('sand');
const snow = ramp('snow'), dormant = ramp('grassDormant');

function grain(x, y) {
    let h = Math.imul(x, 214013) ^ Math.imul(y, 2531011);
    h = Math.imul(h ^ (h >>> 13), 0x45d9f3b);
    return (h ^ (h >>> 16)) & 255;
}

// Shore-normal offsets in tiles. Each pair of horns encloses an arc of
// sheltered sand. The existing guarded coves remain between the spits.
const west = [[0, 0], [2.6, 1.9], [4.1, 1.3], [6.4, 0.27], [8, 0.46],
    [9.8, 1.64], [10.5, 1.52], [12, 0], [15, 0], [17, 1.15], [19, 0]];
const east = [[0, 0], [1.8, 0.3], [4.5, 1.48], [6, 1.2], [7.8, 0],
    [10, 0], [12.5, 0.75], [14.7, 1.65], [16, 0]];

function profile(points, x) {
    for (let i = 1; i < points.length; i++) {
        const b = points[i];
        if (x > b[0]) continue;
        const a = points[i - 1];
        return a[1] + (b[1] - a[1]) * ((x - a[0]) / (b[0] - a[0]));
    }
    return 0;
}

export function capeReach(along, westFacing) {
    const points = westFacing ? west : east;
    return along <= 0 || along >= points[points.length - 1][0] ? 0 : profile(points, along);
}

// A broken prism. The crown follows the two ground axes. Separate bedding
// planes and inclined joints break the faces into warm and cool facets.
function crag(dot, cx, foot, radius, rise, lean, distant = false, bucket = 0) {
    const shape = grain(cx, rise);
    const top = Math.floor(radius * (0.45 + (shape & 7) * 0.05));
    const nose = Math.floor((shape / 255 - 0.5) * top);
    const turf = !distant && rise > 16 && (shape & 2);
    const shade = distant ? slate : rock;
    for (let dx = -radius; dx <= radius; dx++) {
        const edge = Math.abs(dx);
        const cut = Math.max(0, edge - top);
        const base = foot - (edge >> 2) - (grain(dx >> 2, foot) >> 7);
        const breakAt = (shape & 1) ? dx > top / 2 : dx < -top / 2;
        const shoulder = breakAt ? rise >> 2 : 0;
        const drop = Math.max(0, rise - shoulder - radius * 0.31);
        const head = foot - rise + shoulder + Math.round(cut * drop / (radius - top))
            - (Math.min(Math.abs(dx - nose), top) >> 1) + (grain(dx >> 2, cx) >> 7);
        const cap = Math.max(0, Math.min(top - edge, Math.floor(rise * 0.24)));
        const seam = Math.floor(rise * 0.47) + (grain(dx >> 3, foot) >> 6);
        const facet = grain(Math.floor((dx + radius) / 7), cx) > 145 ? 1 : 0;
        for (let y = head - cap; y <= base; y++) {
            const k = y - head;
            const f = (foot - y) / rise;
            const x = cx + dx + Math.floor(lean * f);
            const grit = grain(x >> 1, y);
            const joint = (dx + radius + (y >> 3)) % 9;
            let color;
            if (y >= base - 1) color = wet[grit < 45 ? 2 : 0];
            else if (k < 0 && turf && !breakAt) color = pine[grit < 80 ? 6 : 4];
            else if (k < 0) color = distant ? rock[grit < 66 ? 3 : 4] : lime[grit < 48 ? 6 : 8];
            else if (k === 0 && !cut) color = distant ? rock[5] : sand[4];
            else if (edge === radius || k === seam || (joint === 0 && k > 3 && k < seam + 5)) color = shade[0];
            else {
                const lit = dx + (k >> 3) < nose + 1;
                const tone = (lit ? 3 : 1) + facet - (k > seam || cut > 2 ? 1 : 0);
                color = shade[Math.min(shade.length - 1, tone)];
                if (joint === 1 && grit < 155 && lit) color = rock[distant ? 3 : 5];
                if (k === seam + 1 && grit > 72) color = rock[lit ? 4 : 2];
                if (turf && k < 3 && grit < 67) color = pine[4];
            }
            // Snow lies on the crown's plane and the lit lip below it; grass
            // still showing under it has gone dormant.
            if (y < base - 1) {
                if (k < 0 && snowCovers(bucket, x, y)) color = snow[y === head - cap ? 2 : k === -1 ? 4 : 3];
                else if (k >= 0 && k < bucket >> 1 && snowCovers(bucket, x, y - k)) color = snow[k ? 2 : 4];
                else if (bucket && turf && (color === pine[6] || color === pine[4])) color = dormant[color === pine[6] ? 3 : 1];
            }
            dot(x, y, color);
        }
    }
}

// Rock teeth on either side of the beaches. The last two runs skirt the
// eastern spring and the windmill. The inlet and the river mouth stay open.
export function paintCapeRocks(dot, bucket = 0) {
    for (const stone of [
        [-145, 24, 16, 32, 3], [-126, 27, 23, 48, 6], [-104, 35, 14, 18, 2],
        [-150, 35, 9, 10, 0], [-178, 53, 6, 8, 1],
        [-385, 136, 12, 14, 1], [-364, 140, 22, 33, -4], [-343, 141, 14, 17, -1],
        [-583, 265, 18, 20, 2], [-562, 270, 9, 10, 1],
        [165, 46, 17, 25, 2], [189, 53, 23, 37, -4], [208, 64, 15, 15, 0],
        [491, 206, 14, 22, 1], [515, 212, 18, 42, -6], [529, 214, 9, 16, -1],
    ]) crag(dot, ...stone, false, bucket);
}

// Distances from the cliff lip, in projected vertical pixels. Flat incisions
// alternate with long 2:1 runs. Leave a deep notch between the two shelves.
const shelves = [
    [[-657, 26], [-640, 49], [-616, 49], [-602, 64], [-578, 64], [-564, 78],
        [-523, 78], [-502, 57], [-483, 57], [-453, 27]],
    [[-398, 27], [-388, 47], [-361, 47], [-338, 70], [-296, 70], [-281, 55],
        [-258, 55], [-231, 27]],
];

function pool(dot, water, x, y, rx, ry, bucket) {
    for (let i = -rx; i <= rx; i++) {
        const d = Math.round(ry * Math.sqrt(1 - (i / rx) ** 2));
        const cy = y + (i >> 2) + (grain(i >> 2, x) >> 7);
        dot(x + i, cy - d - 1, wet[0]);
        dot(x + i, cy + d + 1, snowCovers(bucket, x + i, cy + d + 1) ? snow[4] : lime[8]);
        for (let j = -d; j <= d; j++) {
            const stop = j < 1 - d ? 4 : j <= 0 ? 2 : j < d - 1 ? 1 : 0;
            water(x + i, cy + j, j === 1 && (i >> 2) === -2 ? -1 : stop);
        }
    }
}

// Painted before the collar and mirror. The caller advances the actual
// cliff foot to each shelf's new seaward edge.
export function paintTideSteps(edgeAt, dot, water, bucket = 0) {
    for (const ledge of shelves) {
        for (let x = ledge[0][0]; x <= ledge[ledge.length - 1][0]; x++) {
            const edge = edgeAt(x);
            const end = Math.round(profile(ledge, x)) + (grain(x >> 2, edge >> 3) >> 6);
            const thickness = 6 + (grain(x >> 4, 53) >> 6);
            const rim = end - thickness;
            for (let k = 27; k < end; k++) {
                const grit = grain(x >> 1, edge + k);
                let color;
                if (k >= end - 2) color = wet[grit > 196 ? 2 : 0];
                else if (k > rim) color = rock[k === end - 4 || (x + (k >> 2)) % 13 === 0 ? 0 : 2];
                else if (k === rim) color = lime[8];
                else if (k <= 31 + (grain(x >> 3, 45) >> 6)) color = wet[grit > 148 ? 3 : 1];
                else {
                    const joint = (x + k) % 23 === 0 && grain(x >> 4, k >> 3) > 82;
                    const patch = grain((x + k) >> 4, k >> 3);
                    color = joint ? rock[2] : grit < 15 ? lime[7] : rock[patch < 96 ? 3 : patch < 192 ? 4 : 5];
                }
                if (k > 34 && k <= rim && snowCovers(bucket, x, edge + k)) {
                    color = snow[k === rim ? 4 : grit < 64 ? 2 : 3];
                }
                dot(x, edge + k, color);
            }
        }
    }
    pool(dot, water, -544, edgeAt(-544) + 53, 24, 9, bucket);
    pool(dot, water, -593, edgeAt(-593) + 46, 11, 4, bucket);
    pool(dot, water, -319, edgeAt(-319) + 49, 19, 7, bucket);
    for (const [x, depth, radius, height, lean] of [
        [-628, 44, 15, 25, 2], [-611, 48, 10, 17, -1], [-574, 53, 8, 11, 0],
        [-507, 53, 12, 19, 3], [-492, 49, 17, 35, 6], [-471, 40, 11, 14, 1],
        [-373, 40, 9, 12, 2], [-352, 50, 16, 27, -2], [-285, 44, 9, 17, 1],
    ]) crag(dot, x, edgeAt(x) + depth, radius, height, lean, false, bucket);
}

// The sea arch is one small, reusable cutout. Negative space under the
// bridge of stone looks directly onto the renderer's moving open water.
const ridge = [[31, 98], [44, 70], [58, 65], [67, 43], [87, 39], [105, 46],
    [112, 51], [126, 52], [138, 57], [155, 55], [164, 49], [174, 51], [184, 76], [201, 97]];
const opening = [[104, 111], [108, 93], [110, 83], [118, 74], [128, 71],
    [139, 76], [146, 85], [148, 103], [152, 112]];

function umbrellaPine(dot, bucket) {
    for (let i = 0; i <= 22; i++) dot(86 + i, 30 - (i >> 2), slate[0]);
    for (let y = 14; y <= 42; y++) {
        const trunk = 84 + Math.floor((42 - y) * 0.28) - (y > 31 ? 0 : 3);
        for (let dx = -2; dx <= 2; dx++) dot(trunk + dx, y, dx === -2 ? rock[3] : slate[0]);
        if (y < 29) for (const sign of [-1, 1]) {
            const x = trunk + sign * (29 - y);
            dot(x, y, slate[0]);
            dot(x + 1, y, slate[0]);
        }
    }
    // Overlapping sprays with the lower branches blown to the right.
    for (const [x, y, rx, ry] of [[73, 16, 10, 6], [109, 24, 15, 5], [103, 14, 13, 7],
        [87, 12, 18, 9], [79, 18, 11, 5], [96, 18, 10, 4]]) {
        for (let dx = -rx; dx <= rx; dx++) {
            const h = Math.round(ry * Math.sqrt(1 - (dx / rx) ** 2));
            const top = -h + (grain(dx >> 1, y) >> 7);
            for (let k = top; k <= (h >> 1) + (grain(dx >> 1, x) >> 7); k++) {
                const tone = k === top && dx < rx / 2 ? 6 : k < top + 3 ? 5 : k < 0 ? 3 : 1;
                dot(x + dx, y + k, k < top + bucket ? snow[k === top ? 4 : dx < rx / 2 ? 3 : 2] : pine[tone]);
            }
        }
    }
}

export function paintSeaArch(dot, bucket = 0) {
    crag(dot, 33, 104, 13, 51, -6, true, bucket);
    crag(dot, 195, 106, 15, 40, -3, true, bucket);
    for (let x = 31; x <= 201; x++) {
        const top = Math.round(profile(ridge, x)) + (grain(x >> 1, 10) >> 7);
        const hollow = x >= 104 && x <= 152;
        const base = hollow ? Math.round(profile(opening, x)) : 109 - (Math.abs(x - 100) >> 4);
        const joint = Math.floor((x + 4) / 11);
        const seam = 65 + (x >> 3) + (grain(joint, 17) >> 6);
        const turf = (x > 52 && x < 108) || (x > 153 && x < 174);
        for (let y = top; y < base; y++) {
            const crack = (x + (y >> 3)) % 11;
            const grit = grain(x >> 1, y);
            let color;
            if (hollow && y >= base - 5) color = slate[y >= base - 2 ? 0 : 1];
            else if (y >= 102) color = wet[grit > 150 ? 1 : 0];
            else if (y < top + bucket + Number(bucket > 0)) color = snow[y === top ? 4 : x < 100 ? 3 : 2];
            else if (y <= top + 3) color = turf ? (bucket ? dormant[2] : pine[y === top ? 6 : 4]) : rock[4];
            else if (y <= top + 5) color = rock[5];
            else if (crack === 0 || y === seam) color = slate[0];
            else {
                const light = x < 85 || (x > 144 && x < 163);
                const chip = (grain(joint, y >> 4) >> 7) + (crack < 3 && grit > 63 ? 1 : 0);
                const tone = (light ? 3 : 1) + chip - (y > seam ? 1 : 0);
                color = light ? rock[tone] : slate[tone];
            }
            dot(x, y, color);
        }
    }
    umbrellaPine(dot, bucket);
    for (const stone of [
        [49, 107, 19, 42, 4], [67, 108, 16, 31, -3], [96, 110, 14, 28, 1],
        [176, 108, 19, 36, -5], [13, 108, 10, 9, 0], [39, 112, 22, 18, 0],
        [71, 115, 27, 13, 2], [94, 113, 12, 9, -2], [154, 111, 11, 13, 1],
        [173, 114, 19, 12, 2], [198, 110, 16, 17, 1], [222, 107, 7, 8, -1],
    ]) crag(dot, ...stone, true, bucket);
}
